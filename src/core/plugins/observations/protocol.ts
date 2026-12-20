import { Buffer } from 'node:buffer';
import {
  COGNITION_CONTRACT_SCHEMA_VERSION,
  PLUGIN_OBSERVATION_SOURCES,
  type PluginObservationBatchEnvelope,
  type PluginObservationEvent,
  type PluginObservationMetaValue,
  type PluginObservationSource,
} from '../../cognition/types.js';
import type { PluginObservationsContribution } from '../types.js';
import { validateStrictPluginHttpPath } from '../webhooks/protocol.js';

export const PLUGIN_OBSERVATIONS_SCHEMA_VERSION = COGNITION_CONTRACT_SCHEMA_VERSION;
export const PLUGIN_OBSERVATIONS_ENDPOINT_ENV = 'BOTMUX_PLUGIN_OBSERVATIONS_ENDPOINT';
export const PLUGIN_OBSERVATIONS_TOKEN_ENV = 'BOTMUX_PLUGIN_OBSERVATIONS_TOKEN';

export const PLUGIN_OBSERVATIONS_MIN_BATCH_SIZE = 1;
export const PLUGIN_OBSERVATIONS_DEFAULT_MAX_BATCH_SIZE = 16;
export const PLUGIN_OBSERVATIONS_MAX_BATCH_SIZE = 32;

export const PLUGIN_OBSERVATIONS_MAX_QUEUE = 256;
export const PLUGIN_OBSERVATIONS_MAX_CONCURRENT_PER_PLUGIN = 2;
export const PLUGIN_OBSERVATIONS_TIMEOUT_MS = 2_000;
export const PLUGIN_OBSERVATIONS_MAX_BODY_BYTES = 64 * 1024;
export const PLUGIN_OBSERVATIONS_MAX_RESPONSE_BYTES = 1_024;
export const PLUGIN_OBSERVATIONS_TEXT_PREVIEW_MAX_CHARS = 512;
export const PLUGIN_OBSERVATIONS_META_MAX_KEYS = 16;
export const PLUGIN_OBSERVATIONS_META_STRING_MAX_CHARS = 256;

export const PLUGIN_OBSERVATIONS_CIRCUIT_FAILURE_THRESHOLD = 3;
export const PLUGIN_OBSERVATIONS_CIRCUIT_BASE_BACKOFF_MS = 5_000;
export const PLUGIN_OBSERVATIONS_CIRCUIT_MAX_BACKOFF_MS = 60_000;
export const PLUGIN_OBSERVATIONS_CIRCUIT_RESTART_PROBE_INTERVAL_MS = 1_000;

const VALID_OBSERVATION_SOURCE_SET = new Set<string>(PLUGIN_OBSERVATION_SOURCES);
const FORBIDDEN_META_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Scheme starts for absolute http(s) URLs. Candidates are extracted with a
// linear index scan below (no backtracking regex), so comma/punctuation-joined
// or adjacent URLs in one fragment are all enumerated without O(N^2).
const SCHEME_START_RE = /https?:\/\//gi;
const TRAILING_WRAPPER_RE = /[)\]}"'’”』）】、，,。；;：:]+$/;
const OAUTH_CALLBACK_MARKERS = ['/oauth/callback', '/auth/callback', '/login/callback'];
// Decoded, lower-cased parameter names that are Botmux capability credentials.
const CAPABILITY_PARAMS = new Set(['token', 'viewtoken', 'cardviewtoken']);
const OAUTH_PARAMS = new Set(['code', 'state', 'access_token', 'id_token']);

function isUrlDelimiterChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
    || ch === '"' || ch === '\'' || ch === '`' || ch === '<' || ch === '>' || ch === '\\';
}

function trimTrailingWrappers(candidate: string): string {
  let result = candidate;
  for (let i = 0; i < 4; i += 1) {
    const trimmed = result.replace(TRAILING_WRAPPER_RE, '');
    if (trimmed === result) break;
    result = trimmed;
  }
  return result;
}

function safeDecodeParamName(raw: string): string {
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

/**
 * OAuth parameters are only sensitive when the run points at a canonical
 * callback path or a loopback/private authority. Capability parameters do not
 * need this context because the worker/Dashboard accept them on any host/path.
 */
function runHasOAuthContext(run: string): boolean {
  const lower = run.toLowerCase();
  for (const marker of OAUTH_CALLBACK_MARKERS) {
    let from = 0;
    let idx = lower.indexOf(marker, from);
    while (idx !== -1) {
      const after = idx + marker.length;
      const next = run[after];
      if (next === undefined || next === '/' || next === '?' || next === '#' || next === '&') {
        return true;
      }
      from = after;
      idx = lower.indexOf(marker, from);
    }
  }
  // Local authorities, with or without an explicit scheme. The leading
  // boundary (mirroring the legacy scanner) prevents matching the host inside a
  // larger token such as `notlocalhost` or `evil127.0.0.1`. The bracket form is
  // restricted to valid IPv6 characters and the 45-char literal maximum so an
  // unclosed `[` cannot make `[^\]]+` scan to the run tail repeatedly (O(N^2)).
  const authorityRe = /(?:^|[^A-Za-z0-9._-])(?:https?:\/\/)?(\[[0-9A-Fa-f:.]{2,45}\]|[A-Za-z0-9][A-Za-z0-9.-]*)(?::\d+)?(?=[/?#]|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = authorityRe.exec(run)) !== null) {
    const authority = match[1]!;
    const host = authority.startsWith('[')
      ? authority.slice(1, authority.indexOf(']'))
      : authority.split(':')[0]!;
    if (isLocalHostname(host)) return true;
  }
  return false;
}

/**
 * Unified linear scan for credential-bearing query/fragment parameters across
 * absolute and root-relative URLs, percent-encoded names, and multiple URLs
 * joined inside one whitespace run (e.g. comma-separated callbacks). It walks
 * each run once and never re-expands spans, so repeated markers stay O(n).
 */
function hasUnifiedCredentialLeak(raw: string): boolean {
  if (!raw.includes('=') || (!raw.includes('?') && !raw.includes('#'))) return false;

  let runStart = 0;
  for (let i = 0; i <= raw.length; i += 1) {
    if (i < raw.length && !/\s/.test(raw[i]!)) continue;
    const run = raw.slice(runStart, i);
    runStart = i + 1;
    if (run.length < 2) continue;
    const oauthContext = runHasOAuthContext(run);

    for (let j = 0; j < run.length; j += 1) {
      const delimiter = run[j]!;
      if (delimiter !== '?' && delimiter !== '&' && delimiter !== '#') continue;
      let k = j + 1;
      let nameRaw = '';
      while (k < run.length) {
        const c = run[k]!;
        if (c === '=' || c === '&' || c === '?' || c === '#') break;
        nameRaw += c;
        k += 1;
      }
      if (run[k] !== '=') {
        j = k - 1;
        continue;
      }
      const name = safeDecodeParamName(nameRaw);
      if (CAPABILITY_PARAMS.has(name)) return true;
      // Dashboard admin token `t` travels in the query only; a fragment
      // `#t=...` is never sent to the server and stays benign.
      if (name === 't' && delimiter !== '#') return true;
      if (OAUTH_PARAMS.has(name) && oauthContext) return true;
      j = k;
    }
  }
  return false;
}

/** Classify an IP-literal host (URL.hostname keeps IPv6 brackets in Bun). */
function isLocalHostname(rawHostname: string): boolean {
  let host = rawHostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host === '::1') return true;

  // IPv4-mapped IPv6 (WHATWG normalizes `[::ffff:192.168.1.5]` to hex groups).
  const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (mappedDotted?.[1]) return isPrivateIpv4(mappedDotted[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex?.[1] && mappedHex?.[2]) {
    const hi = Number.parseInt(mappedHex[1], 16);
    const lo = Number.parseInt(mappedHex[2], 16);
    return isPrivateIpv4([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.'));
  }

  if (host.includes(':')) {
    // Remaining IPv6 literals: link-local fe80::/10 or unique-local fc00::/7.
    const firstGroup = Number.parseInt(host.split(':')[0]!.replace(/^0+/, '') || '0', 16);
    if ((firstGroup & 0xffc0) === 0xfe80) return true;
    if ((firstGroup & 0xfe00) === 0xfc00) return true;
    return false;
  }
  return isPrivateIpv4(host);
}

function isPrivateIpv4(ip: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!parts) return false;
  const octets = [parts[1], parts[2], parts[3], parts[4]].map(Number);
  if (octets.some(n => Number.isNaN(n) || n > 255)) return false;
  const [a, b] = octets;
  if (a === 0 || a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true; // link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  return false;
}

function isCallbackPath(pathname: string): boolean {
  return /^\/(?:oauth|auth|login)\/callback(?:\/|$)/i.test(pathname);
}

/**
 * Decode both the query and the fragment (implicit OAuth flow puts tokens in
 * the fragment) into one parameter map. URLSearchParams percent-decodes names
 * and values, so `%74oken` is recognized as `token`.
 */
function urlParams(url: URL): URLSearchParams {
  const params = new URLSearchParams();
  url.searchParams.forEach((value, key) => params.append(key, value));
  if (url.hash.length > 1) {
    try {
      new URLSearchParams(url.hash.slice(1)).forEach((value, key) => params.append(key, value));
    } catch { /* malformed fragment: query params already considered */ }
  }
  return params;
}

function urlHasSensitiveSecret(url: URL): boolean {
  const local = isLocalHostname(url.hostname);
  const callback = isCallbackPath(url.pathname);
  const params = urlParams(url);

  // Botmux terminal write/read capabilities (`token`, `viewToken`,
  // `cardViewToken`) and Dashboard admin token (`t`) are accepted by the
  // servers on ANY host (worker binds 0.0.0.0; WEB_EXTERNAL_HOST allows
  // public IP/DNS) and ANY pathname. Match server-accepted semantics across
  // all hosts and paths without carving out a public non-root bypass.
  if (params.has('viewToken') || params.has('cardViewToken')) return true;
  if (url.searchParams.has('t') && url.searchParams.getAll('t').some(v => v.length > 0)) return true;
  if (params.has('token') && params.getAll('token').some(v => v.length > 0)) return true;
  // OAuth credentials are only meaningful on local callback flows or the
  // canonical `/oauth|auth|login/callback` paths (never a generic public `?code=`).
  if (
    (params.has('code') || params.has('state') || params.has('access_token') || params.has('id_token'))
    && (local || callback)
  ) {
    return true;
  }
  return false;
}

/**
 * Detect Botmux credential-bearing URLs in arbitrary text. Enumerates every
 * absolute http(s) candidate and parses it with the same URL/URLSearchParams
 * semantics the servers use, so percent-encoded parameter names, bracketed
 * IPv6 literals, non-root capability paths, and multiple URLs per fragment are
 * all covered. A small linear fallback covers path-only callback forms. The
 * scan is O(input) with no catastrophic backtracking.
 */
export function containsSensitiveCallbackSecret(raw: string | undefined): boolean {
  if (typeof raw !== 'string' || !raw) return false;

  // Collect every scheme start in one linear pass, then carve disjoint spans
  // between consecutive starts so each URL is parsed once and joined URLs are
  // not swallowed by a greedy match.
  const starts: number[] = [];
  SCHEME_START_RE.lastIndex = 0;
  let scheme: RegExpExecArray | null;
  while ((scheme = SCHEME_START_RE.exec(raw)) !== null) starts.push(scheme.index);

  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!;
    const hardEnd = i + 1 < starts.length ? starts[i + 1]! : raw.length;
    let end = start;
    while (end < hardEnd && !isUrlDelimiterChar(raw[end]!)) end += 1;
    const candidate = trimTrailingWrappers(raw.slice(start, end));
    // Credentials ride in the query/fragment; skip path-only candidates so the
    // 10k-repetition adversarial inputs stay linear and cheap.
    if (!/[?#]/.test(candidate)) continue;
    try {
      if (urlHasSensitiveSecret(new URL(candidate))) return true;
    } catch {
      // Malformed candidate: keep scanning later URLs.
    }
  }

  return hasUnifiedCredentialLeak(raw);
}

export function isPluginObservationSource(value: unknown): value is PluginObservationSource {
  return typeof value === 'string' && VALID_OBSERVATION_SOURCE_SET.has(value);
}

/**
 * Parse and strictly validate `dist/observations/index.json` (used both at
 * install-time scanning and as a defense-in-depth runtime re-validator before
 * dispatching events).
 */
export function parsePluginObservationsContribution(raw: unknown): PluginObservationsContribution {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_plugin_observations');
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== PLUGIN_OBSERVATIONS_SCHEMA_VERSION) {
    throw new Error('invalid_plugin_observations_schema');
  }
  const endpointError = 'invalid_plugin_observations_endpoint';
  const endpoint = validateStrictPluginHttpPath(record.endpoint, { errorCode: endpointError });
  // Keep the declaration literal so the plugin and the Dashboard's callback
  // reservation agree on the path even if either applies URL decoding.
  if (endpoint.includes('%')) throw new Error(endpointError);

  if (!Array.isArray(record.sources) || record.sources.length === 0) {
    throw new Error('plugin_observations_sources_required');
  }
  const sources: PluginObservationSource[] = [];
  const seen = new Set<string>();
  for (const item of record.sources) {
    if (!isPluginObservationSource(item)) {
      throw new Error('invalid_plugin_observations_source');
    }
    if (seen.has(item)) {
      throw new Error(`duplicate_plugin_observations_source:${item}`);
    }
    seen.add(item);
    sources.push(item);
  }

  let includeTextPreview: boolean | undefined;
  if (record.includeTextPreview !== undefined) {
    if (typeof record.includeTextPreview !== 'boolean') {
      throw new Error('invalid_plugin_observations_include_text_preview');
    }
    includeTextPreview = record.includeTextPreview;
  }

  let maxBatchSize: number | undefined;
  if (record.maxBatchSize !== undefined) {
    if (
      typeof record.maxBatchSize !== 'number'
      || !Number.isInteger(record.maxBatchSize)
      || record.maxBatchSize < PLUGIN_OBSERVATIONS_MIN_BATCH_SIZE
      || record.maxBatchSize > PLUGIN_OBSERVATIONS_MAX_BATCH_SIZE
    ) {
      throw new Error('invalid_plugin_observations_max_batch_size');
    }
    maxBatchSize = record.maxBatchSize;
  }

  return {
    schemaVersion: PLUGIN_OBSERVATIONS_SCHEMA_VERSION,
    endpoint,
    sources,
    ...(includeTextPreview !== undefined ? { includeTextPreview } : {}),
    ...(maxBatchSize !== undefined ? { maxBatchSize } : {}),
  };
}

/**
 * Sanitize optional text previews by stripping C0/C1 control characters,
 * collapsing line breaks/tabs, and hard-truncating by Unicode code points
 * in O(maxChars) time/memory (never splitting surrogate pairs and never
 * scanning multi-MB inputs into full code-point arrays).
 */
export function sanitizeObservationTextPreview(
  raw: string | undefined,
  maxChars = PLUGIN_OBSERVATIONS_TEXT_PREVIEW_MAX_CHARS,
): string | undefined {
  if (typeof raw !== 'string' || maxChars <= 0) return undefined;
  // Bounded single-pass code-point scan: zero array allocation and bounded CPU
  // on multi-MB strings while still surviving large runs of whitespace/control chars.
  const scanLimit = Math.min(raw.length, Math.max(maxChars * 32, 65_536));
  let result = '';
  let count = 0;
  let pendingSpace = false;
  for (let i = 0; i < scanLimit && count < maxChars; ) {
    const codePoint = raw.codePointAt(i)!;
    const step = codePoint > 0xffff ? 2 : 1;
    i += step;
    if (
      (codePoint >= 0x00 && codePoint <= 0x08)
      || codePoint === 0x0b
      || codePoint === 0x0c
      || (codePoint >= 0x0e && codePoint <= 0x1f)
      || (codePoint >= 0x7f && codePoint <= 0x9f)
    ) {
      continue;
    }
    if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d || codePoint === 0x20) {
      if (count > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      if (count + 1 >= maxChars) break;
      result += ' ';
      count += 1;
      pendingSpace = false;
    }
    result += String.fromCodePoint(codePoint);
    count += 1;
  }
  return count > 0 ? result : undefined;
}

/**
 * Sanitize optional primitive metadata map: caps key count, strips control
 * characters and truncates strings, skips prototype keys, and drops
 * non-primitive or non-finite values.
 */
export function sanitizeObservationMeta(
  raw: Record<string, unknown> | undefined,
): Record<string, PluginObservationMetaValue> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, PluginObservationMetaValue> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= PLUGIN_OBSERVATIONS_META_MAX_KEYS) break;
    const cleanKey = sanitizeObservationTextPreview(key, 64);
    if (!cleanKey || FORBIDDEN_META_KEYS.has(cleanKey)) continue;
    if (typeof value === 'string') {
      if (containsSensitiveCallbackSecret(value)) continue;
      const cleanVal = sanitizeObservationTextPreview(value, PLUGIN_OBSERVATIONS_META_STRING_MAX_CHARS);
      if (cleanVal !== undefined) {
        out[cleanKey] = cleanVal;
        count += 1;
      }
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) {
        out[cleanKey] = value;
        count += 1;
      }
    } else if (typeof value === 'boolean') {
      out[cleanKey] = value;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

/**
 * Project a normalized observation event for one subscriber. Fail-closed:
 * `textPreview` is stripped unless `includeTextPreview === true`.
 */
export function projectObservationEventForPlugin(
  event: PluginObservationEvent,
  includeTextPreview: boolean,
): PluginObservationEvent {
  const projected: PluginObservationEvent = {
    eventId: event.eventId,
    ts: event.ts,
    source: event.source,
    channelRef: { ...event.channelRef },
    ...(event.actorRef ? { actorRef: { ...event.actorRef } } : {}),
    kind: event.kind,
    state: event.state,
  };
  if (includeTextPreview === true && !containsSensitiveCallbackSecret(event.textPreview)) {
    const safePreview = sanitizeObservationTextPreview(event.textPreview);
    if (safePreview !== undefined) projected.textPreview = safePreview;
  }
  const safeMeta = sanitizeObservationMeta(event.meta);
  if (safeMeta) projected.meta = safeMeta;
  return projected;
}

export interface BuiltObservationBatchPayload {
  envelope: PluginObservationBatchEnvelope;
  body: string;
  byteLength: number;
  /** Events popped from the batch tail to stay under maxBodyBytes (preserve FIFO). */
  overflowEvents: PluginObservationEvent[];
  /** Number of oversized poison events dropped because even alone they exceed maxBodyBytes. */
  droppedOversizedCount: number;
}

/**
 * Serialize a candidate event batch into a UTF-8 JSON envelope strictly capped
 * at `maxBodyBytes` (default 64 KiB). If a multi-event batch exceeds the cap,
 * trailing events are returned in `overflowEvents` so the caller can re-queue
 * them at the head without loss. If a single event still exceeds the cap after
 * stripping optional `textPreview`/`meta`, it is dropped rather than blocking
 * the queue forever.
 */
export function buildObservationBatchPayload(input: {
  deliveryId: string;
  larkAppId: string;
  sentAt: string;
  droppedSinceLastDelivery: number;
  events: PluginObservationEvent[];
  maxBodyBytes?: number;
}): BuiltObservationBatchPayload | null {
  const maxBodyBytes = input.maxBodyBytes ?? PLUGIN_OBSERVATIONS_MAX_BODY_BYTES;
  const selected = [...input.events];
  const overflowEvents: PluginObservationEvent[] = [];

  const serialize = (events: PluginObservationEvent[], dropped: number) => {
    const envelope: PluginObservationBatchEnvelope = {
      schemaVersion: PLUGIN_OBSERVATIONS_SCHEMA_VERSION,
      deliveryId: input.deliveryId,
      larkAppId: input.larkAppId,
      sentAt: input.sentAt,
      droppedSinceLastDelivery: dropped,
      events,
    };
    const body = JSON.stringify(envelope);
    return { envelope, body, byteLength: Buffer.byteLength(body, 'utf8') };
  };

  while (selected.length > 1) {
    const attempt = serialize(selected, input.droppedSinceLastDelivery);
    if (attempt.byteLength <= maxBodyBytes) {
      return { ...attempt, overflowEvents, droppedOversizedCount: 0 };
    }
    overflowEvents.unshift(selected.pop()!);
  }

  if (selected.length === 0) return null;

  // Single event: try as-is, then strip optional textPreview, then strip optional meta.
  const single = selected[0]!;
  const candidates: PluginObservationEvent[] = [single];
  if (single.textPreview !== undefined) {
    const { textPreview: _omitted, ...withoutPreview } = single;
    candidates.push(withoutPreview);
  }
  if (single.meta !== undefined) {
    const { textPreview: _omittedPreview, meta: _omittedMeta, ...minimal } = single;
    candidates.push(minimal);
  }
  for (const candidate of candidates) {
    const attempt = serialize([candidate], input.droppedSinceLastDelivery);
    if (attempt.byteLength <= maxBodyBytes) {
      return { ...attempt, overflowEvents, droppedOversizedCount: 0 };
    }
  }
  return {
    envelope: {
      schemaVersion: PLUGIN_OBSERVATIONS_SCHEMA_VERSION,
      deliveryId: input.deliveryId,
      larkAppId: input.larkAppId,
      sentAt: input.sentAt,
      droppedSinceLastDelivery: input.droppedSinceLastDelivery + 1,
      events: [],
    },
    body: '',
    byteLength: 0,
    overflowEvents,
    droppedOversizedCount: 1,
  };
}
