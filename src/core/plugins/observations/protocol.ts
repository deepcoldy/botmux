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
const VIEW_TOKEN_QUERY_RE = /[?&#](?:card)?viewToken=/i;
const SECRET_PARAM_RE = /[?&#](?:code|state|access_token|id_token|token)=/gi;
const LOOPBACK_HOST_PREFIX_RE = /(?:^|[^a-z0-9._-])(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i;
const CALLBACK_PATH_RE = /\/(?:oauth|auth|login)\/callback(?:[/?#]|$)/i;
const TERMINAL_SESSION_PATH_RE = /\/s\/[^/?#\s]+(?:[/?#]|$)/i;
// Direct worker terminal write links when the terminal proxy is unavailable
// are root-URL capability links (`http://<host>:<workerPort>?token=...`),
// including LAN/private hosts. Extracted only from an explicit scheme so a
// non-root path such as `https://example.com/api?token=` cannot be mistaken.
const ROOT_CAPABILITY_URL_RE = /https?:\/\/[^\s'"`<>）)】\]]+/i;

function segmentHasRootCapabilityToken(segment: string): boolean {
  const match = ROOT_CAPABILITY_URL_RE.exec(segment);
  if (!match) return false;
  let url: URL;
  try {
    url = new URL(match[0]);
  } catch {
    return false;
  }
  return (url.pathname === '/' || url.pathname === '') && url.searchParams.has('token');
}

/**
 * Strictly O(N) linear scan detecting OAuth callback secrets (`code`/`state`/
 * `access_token`/`id_token`/`token` on loopback or callback paths) and Botmux
 * live terminal capability tokens (`?viewToken=`, `?cardViewToken=`,
 * `/s/<sessionId>?token=` on any host, and root-path `?token=` direct worker
 * links on loopback/LAN/public hosts). Zero catastrophic backtracking.
 */
export function containsSensitiveCallbackSecret(raw: string | undefined): boolean {
  if (typeof raw !== 'string' || !raw) return false;
  if (VIEW_TOKEN_QUERY_RE.test(raw)) return true;
  SECRET_PARAM_RE.lastIndex = 0;
  let checkedTokenEnd = -1;
  let checkedTokenHasTerminalPath = false;
  let checkedTokenHasRootCapability = false;
  let match: RegExpExecArray | null;
  while ((match = SECRET_PARAM_RE.exec(raw)) !== null) {
    const idx = match.index;
    const isTokenParam = match[0].toLowerCase().endsWith('token=');
    if (idx < checkedTokenEnd) {
      // Every whitespace-delimited token is scanned at most once (strict O(N)).
      if (isTokenParam && (checkedTokenHasTerminalPath || checkedTokenHasRootCapability)) return true;
      continue;
    }
    let tokenStart = idx;
    while (tokenStart > 0 && !/\s/.test(raw[tokenStart - 1]!)) tokenStart -= 1;
    let tokenEnd = idx + match[0].length;
    while (tokenEnd < raw.length && !/\s/.test(raw[tokenEnd]!)) tokenEnd += 1;
    checkedTokenEnd = tokenEnd;
    const token = raw.slice(tokenStart, tokenEnd);
    checkedTokenHasTerminalPath = TERMINAL_SESSION_PATH_RE.test(token);
    checkedTokenHasRootCapability = segmentHasRootCapabilityToken(token);
    if (
      LOOPBACK_HOST_PREFIX_RE.test(token)
      || CALLBACK_PATH_RE.test(token)
      || (isTokenParam && (checkedTokenHasTerminalPath || checkedTokenHasRootCapability))
    ) {
      return true;
    }
  }
  return false;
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
