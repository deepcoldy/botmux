/**
 * Trace -> EvalCase distiller and defense-in-depth text scrubber.
 *
 * Accepts both `ExportedTraceRecord` (CONTRACT.md Section 2.3) and raw archive
 * objects `{ meta, origin, summary, events }`. Strips residual credentials,
 * raw Feishu IDs (`cli_*`, `ou_*`, `oc_*`, `on_*`), and host filesystem paths
 * while preserving API routes like `POST /v1/orders`.
 */

import { createHash } from 'node:crypto';
import {
  extractOpsIdentifiers,
  matchTerm,
  tokenize,
} from './tokenizer.js';
import type {
  DistillCaseOptions,
  EvalCase,
  EvalCheckpoint,
  EvalDifficulty,
  EvalFeedbackVerdict,
  EvalMode,
} from './types.js';

const MAX_SCRUB_BYTES = 256 * 1024;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const VALID_VERDICTS = new Set<EvalFeedbackVerdict>([
  'accepted',
  'corrected',
  'snoozed',
  'dismissed_noisy',
]);

// All redaction patterns use bounded quantifiers or single-pass scanning to stay linear-time.
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]{1,32}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]{1,32}PRIVATE KEY-----/g;
const AUTH_HEADER_RE =
  /\b(Authorization|Proxy-Authorization)\s*:\s*(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,2048}/gi;
const COOKIE_HEADER_RE = /\b(Cookie|Set-Cookie)\s*:\s*[^\r\n]{1,4096}/gi;
const BEARER_TOKEN_RE = /\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,2048}/g;
const URL_CREDS_RE =
  /\b(https?|postgres(?:ql)?|mysql|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|ftp|ssh):\/\/[^:\s/@]{1,128}:[^@\s/]{1,512}@/gi;
const URL_SENSITIVE_QUERY_RE =
  /([?&])([A-Za-z0-9_.-]{0,40}(?:token|secret|key|sig|signature|auth|credential|password|passwd|pwd|cookie|session|jwt)[A-Za-z0-9_.-]{0,20})=([^&#\s]{1,2048})/gi;

const DIRECT_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{10,256}\b/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,256}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,256}\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,256}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,256}\b/g,
  /\bt-g[0-9a-z]{20,256}\b/gi,
  /\beyJ[A-Za-z0-9_-]{8,256}\.[A-Za-z0-9_-]{6,1024}\.[A-Za-z0-9_-]{4,512}\b/g,
];

const SECRET_WORD_SEGMENTS = new Set([
  'token', 'tokens', 'secret', 'secrets', 'key', 'keys',
  'password', 'passwords', 'passwd', 'pwd', 'apikey', 'appsecret',
  'passphrase', 'credential', 'credentials',
]);
const SECRET_COMPOUND_SUFFIX_RE = /(?:token|tokens|secret|secrets|password|passwords|passwd|pwd|passphrase)$/;
const NON_SECRET_IDENTIFIERS = new Set([
  'feature_key', 'feature-key', 'featurekey',
  'primary_key', 'foreign_key', 'sort_key', 'partition_key', 'routing_key',
  'idempotency_key', 'cache_key', 'hotkey', 'hotkeys', 'keyword', 'keywords',
  'tokenizer', 'tokenize', 'tokens', 'max_tokens', 'max-tokens', 'maxtokens',
  'token_count', 'token-count', 'tokencount', 'input_tokens', 'output_tokens',
  'prompt_tokens', 'completion_tokens', 'total_tokens', 'monkey', 'donkey',
  'turkey', 'hockey', 'jockey', 'whiskey', 'mickey', 'flakey',
]);
const PLACEHOLDER_VALUE_RE = /^<(?:redacted(?:_[a-z_]+)?|host_path|workspace|your_[a-z_]+|token|secret|key|password|api_key)>$/i;
const SECRET_KEY_CORE = '[A-Za-z0-9_-]{0,40}(?:token|secret|key|password|passwd|pwd|passphrase|credential)[A-Za-z0-9_-]{0,40}';
const ASSIGN_SECRET_RE = new RegExp(`(?<![A-Za-z0-9_-])(${SECRET_KEY_CORE})([ \\t]*[:=][ \\t]*)`, 'gi');
const FLAG_SECRET_RE = new RegExp(`(--?${SECRET_KEY_CORE})([ \\t]+)`, 'gi');
const EXPLICIT_ENV_SECRET_RE =
  /\b(BOTMUX_[A-Z0-9_]{0,64}|LARK_APP_SECRET|LARK_ENCRYPT_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|DATABASE_URL|REDIS_URL)\s*(=|:)\s*([^\s&;,]+)/g;

const FEISHU_ID_RE = /(?<![A-Za-z0-9_])(cli|ou|oc|on|omt|om)_([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?![A-Za-z0-9_-])/g;
const FEISHU_ID_LABELS: Record<string, string> = {
  cli: '<redacted_app_id>',
  ou: '<redacted_user_id>',
  oc: '<redacted_chat_id>',
  on: '<redacted_union_id>',
  om: '<redacted_message_id>',
  omt: '<redacted_thread_id>',
};
const SAFE_CODE_IM_IDENTIFIERS = new Set([
  'on_error', 'on_click', 'on_close', 'on_exit', 'on_start', 'on_stop', 'on_change',
  'on_load', 'on_open', 'on_message', 'on_ready', 'on_call', 'on_disk', 'on_demand',
  'on_prem', 'on_premise', 'on_host', 'on_timeout', 'on_retry', 'on_success', 'on_failure',
  'on_update', 'on_delete', 'on_create', 'on_init', 'on_end', 'on_data', 'on_line',
  'on_drain', 'on_finish', 'on_connect', 'on_disconnect', 'on_reconnect', 'on_tick',
  'on_event', 'on_select', 'on_submit', 'on_focus', 'on_blur', 'on_key', 'on_press',
  'cli_session', 'cli_version', 'cli_args', 'cli_flags', 'cli_mode', 'cli_tool',
  'cli_path', 'cli_id', 'cli_bin', 'cli_config', 'cli_output', 'cli_command',
  'cli_name', 'cli_type', 'cli_help', 'cli_test', 'cli_run', 'cli_err', 'cli_log',
]);

const FILE_URL_RE = /\bfile:\/\/\/[^\s"'`<>|,;)}\]]+/gi;
// Strip personal home/temp host paths without mangling normal app/ops paths or API routes.
const POSIX_HOST_PATH_RE =
  /(?<![A-Za-z0-9_.:/-])\/(?:Users|home|root|private\/(?:var\/folders|tmp))(?:\/[^\s"'`<>|,;)}\]]+)+/g;
const TILDE_HOST_PATH_RE = /(?<![A-Za-z0-9_./-])~\/[^\s"'`<>|,;)}\]]+/g;
const WINDOWS_HOST_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:\\(?:[^\s"'`<>|,;)}\]]+)/g;
const HTTP_METHOD_PREFIX_RE = /\b(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)[ \t]+$/i;

function isSecretIdentifier(raw: string): boolean {
  const stripped = raw.replace(/^-+/, '');
  if (!stripped) return false;
  const lowerRaw = stripped.toLowerCase();
  if (NON_SECRET_IDENTIFIERS.has(lowerRaw)) return false;
  const normalized = stripped
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([A-Za-z])([0-9])/g, '$1_$2')
    .replace(/([0-9])([A-Za-z])/g, '$1_$2');
  const parts = normalized.split(/[-_]+/).map((p) => p.toLowerCase()).filter(Boolean);
  for (const part of parts) {
    if (NON_SECRET_IDENTIFIERS.has(part)) continue;
    if (SECRET_WORD_SEGMENTS.has(part)) return true;
    if (SECRET_COMPOUND_SUFFIX_RE.test(part)) return true;
    if (/keys?$/.test(part) && !NON_SECRET_IDENTIFIERS.has(part)) return true;
  }
  return false;
}

function redactSecretAssignments(
  text: string,
  candidateRe: RegExp,
  isDelimiter: (ch: string) => boolean,
  isFlag: boolean,
): string {
  const re = new RegExp(candidateRe.source, candidateRe.flags);
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const ident = m[1]!;
    const sep = m[2]!;
    const valueStart = re.lastIndex;
    if (!isSecretIdentifier(ident) || valueStart >= text.length) continue;

    let valueEnd = valueStart;
    const quote = text[valueStart];
    if (quote === '"' || quote === "'") {
      valueEnd = valueStart + 1;
      while (valueEnd < text.length && text[valueEnd] !== quote && text[valueEnd] !== '\n') {
        if (text[valueEnd] === '\\' && valueEnd + 1 < text.length) {
          valueEnd += 2;
        } else {
          valueEnd++;
        }
      }
      if (valueEnd < text.length && text[valueEnd] === quote) valueEnd++;
    } else {
      while (valueEnd < text.length && !isDelimiter(text[valueEnd]!)) {
        valueEnd++;
      }
    }
    if (valueEnd === valueStart) continue;
    const rawVal = text.slice(valueStart, valueEnd);
    const unquoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal;
    if (PLACEHOLDER_VALUE_RE.test(unquoted)) {
      re.lastIndex = valueEnd;
      continue;
    }
    // Avoid redacting pure numeric counters on ambiguous `tokens` fields.
    if (/^[0-9]+(?:\.[0-9]+)?$/.test(unquoted) && /tokens?$/i.test(ident)) {
      re.lastIndex = valueEnd;
      continue;
    }
    // Avoid swallowing the next CLI flag when a flag has no value.
    if (isFlag && unquoted.startsWith('-')) {
      continue;
    }
    re.lastIndex = valueEnd;
    out += text.slice(last, m.index) + (isFlag ? `${ident} <redacted>` : `${ident}${sep}<redacted>`);
    last = valueEnd;
  }
  return last === 0 ? text : out + text.slice(last);
}

/**
 * Defense-in-depth scrubbing for text distilled from traces.
 * Removes residual secrets, raw Feishu IDs, and host filesystem paths while
 * keeping HTTP API routes (e.g. `POST /v1/orders`) and ops identifiers intact.
 */
export function scrubSensitiveText(raw: string): string {
  if (!raw) return '';
  let out = raw.length > MAX_SCRUB_BYTES ? raw.slice(0, MAX_SCRUB_BYTES) : raw;
  out = out.replace(CONTROL_CHARS_RE, '');
  out = out.replace(PEM_BLOCK_RE, '<redacted_private_key>');
  out = out.replace(AUTH_HEADER_RE, '$1: <redacted>');
  out = out.replace(COOKIE_HEADER_RE, '$1: <redacted>');
  out = out.replace(URL_CREDS_RE, '$1://<redacted>@');
  out = out.replace(URL_SENSITIVE_QUERY_RE, '$1$2=<redacted>');
  out = out.replace(BEARER_TOKEN_RE, '$1 <redacted>');
  for (const re of DIRECT_SECRET_PATTERNS) {
    out = out.replace(re, '<redacted>');
  }
  out = out.replace(EXPLICIT_ENV_SECRET_RE, (match, ident: string, sep: string, value: string) =>
    PLACEHOLDER_VALUE_RE.test(value) ? match : `${ident}${sep}<redacted>`,
  );
  out = redactSecretAssignments(out, ASSIGN_SECRET_RE, (ch) => /[\s&,;)}\]]/.test(ch), false);
  out = redactSecretAssignments(out, FLAG_SECRET_RE, (ch) => /[\s&,;)}\]]/.test(ch), true);
  out = out.replace(FEISHU_ID_RE, (match, prefix: string) => {
    if (SAFE_CODE_IM_IDENTIFIERS.has(match.toLowerCase())) {
      return match;
    }
    return FEISHU_ID_LABELS[prefix] ?? '<redacted_id>';
  });
  out = out.replace(FILE_URL_RE, '<host_path>');
  out = out.replace(POSIX_HOST_PATH_RE, (match, offset: number, full: string) => {
    const before = full.slice(Math.max(0, offset - 12), offset);
    if (HTTP_METHOD_PREFIX_RE.test(before)) return match;
    return '<host_path>';
  });
  out = out.replace(TILDE_HOST_PATH_RE, '<host_path>');
  out = out.replace(WINDOWS_HOST_PATH_RE, '<host_path>');
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function asNonNegNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function normalizeIso(value: unknown): string | undefined {
  const str = asNonEmptyString(value);
  if (!str) return undefined;
  const ms = Date.parse(str);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

function collapseWhitespace(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

function cleanAndTruncate(raw: string, maxLen: number): string {
  return truncateText(collapseWhitespace(scrubSensitiveText(raw)), maxLen);
}

function collectStringField(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim());
      } else {
        const rec = asRecord(item);
        const text = asNonEmptyString(rec?.text ?? rec?.summary ?? rec?.message ?? rec?.description);
        if (text) out.push(text);
      }
    }
    return out;
  }
  return [];
}

function extractMessageText(rec: Record<string, unknown>): string | undefined {
  const direct = asNonEmptyString(rec.text ?? rec.content ?? rec.prompt ?? rec.message ?? rec.output ?? rec.error);
  if (direct) return direct;
  if (Array.isArray(rec.content)) {
    const parts = rec.content
      .map((block) => asNonEmptyString(asRecord(block)?.text ?? (typeof block === 'string' ? block : undefined)))
      .filter((s): s is string => Boolean(s));
    if (parts.length > 0) return parts.join('\n');
  }
  const evObj = asRecord(rec.event);
  if (evObj) {
    const evText = asNonEmptyString(evObj.title ?? evObj.summary ?? evObj.text ?? evObj.output ?? evObj.command);
    if (evText) return evText;
  }
  return undefined;
}

export interface NormalizedTraceEvent {
  role?: string;
  type?: string;
  text: string;
  isError: boolean;
  isTool: boolean;
}

export interface NormalizedTrace {
  sourceTraceId: string;
  mode: EvalMode;
  status: string;
  contributor: string;
  createdAt?: string;
  updatedAt?: string;
  closedAt?: string;
  titleHint?: string;
  turnCount: number;
  toolCallCount: number;
  errorCount: number;
  durationMs?: number;
  loadedSkills: string[];
  summary: Record<string, unknown> | null;
  originSignals: Array<{ kind?: string; text: string }>;
  events: NormalizedTraceEvent[];
  feedbackVerdict?: EvalFeedbackVerdict;
  correctionText?: string;
}

function parseVerdict(raw: unknown): EvalFeedbackVerdict | undefined {
  const str = asNonEmptyString(raw)?.toLowerCase();
  if (str && VALID_VERDICTS.has(str as EvalFeedbackVerdict)) {
    return str as EvalFeedbackVerdict;
  }
  return undefined;
}

function extractSkills(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const name =
      typeof item === 'string'
        ? asNonEmptyString(item)
        : asNonEmptyString(asRecord(item)?.name ?? asRecord(item)?.skill);
    if (!name) continue;
    const cleaned = scrubSensitiveText(name).trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function extractOriginSignals(rawOrigin: unknown): Array<{ kind?: string; text: string }> {
  const out: Array<{ kind?: string; text: string }> = [];
  const pushFromArray = (arr: unknown[]): void => {
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        out.push({ text: item.trim() });
        continue;
      }
      const rec = asRecord(item);
      if (!rec) continue;
      const text = asNonEmptyString(rec.text ?? rec.content ?? rec.message ?? rec.signal);
      if (!text) continue;
      out.push({ kind: asNonEmptyString(rec.kind), text });
    }
  };

  if (Array.isArray(rawOrigin)) {
    pushFromArray(rawOrigin);
  } else {
    const rec = asRecord(rawOrigin);
    if (rec) {
      if (Array.isArray(rec.signals)) {
        pushFromArray(rec.signals);
      } else if (Array.isArray(rec.value)) {
        pushFromArray(rec.value);
      } else {
        const valRec = asRecord(rec.value);
        if (valRec && Array.isArray(valRec.signals)) {
          pushFromArray(valRec.signals);
        } else {
          const single = asNonEmptyString(rec.text ?? rec.signal ?? valRec?.text ?? valRec?.signal);
          if (single) out.push({ kind: asNonEmptyString(rec.kind), text: single });
        }
      }
    }
  }

  // Prioritize `trigger` signal first when present, keeping relative order otherwise.
  const triggerIdx = out.findIndex((s) => s.kind === 'trigger');
  if (triggerIdx > 0) {
    const [trigger] = out.splice(triggerIdx, 1);
    out.unshift(trigger!);
  }
  return out;
}

function unwrapSummary(rawSummary: unknown): Record<string, unknown> | null {
  const rec = asRecord(rawSummary);
  if (!rec) return null;
  const val = asRecord(rec.value);
  if (val) return val;
  return rec;
}

const ERROR_TEXT_RE =
  /\b(?:error|err|exception|panic|fatal|failed|failure|timeout|timed out|refused|denied|oomkilled|50[0-9]|5xx|40[134]|429)\b|超时|报错|失败|异常|拒绝|崩溃|耗尽/i;

function flattenEvents(rawEvents: unknown): {
  events: NormalizedTraceEvent[];
  turnEvents: number;
  toolEvents: number;
  errorEvents: number;
} {
  const events: NormalizedTraceEvent[] = [];
  let turnEvents = 0;
  let toolEvents = 0;
  let errorEvents = 0;
  if (!Array.isArray(rawEvents)) {
    return { events, turnEvents, toolEvents, errorEvents };
  }

  const pushMsg = (rec: Record<string, unknown>): void => {
    const role = asNonEmptyString(rec.role)?.toLowerCase();
    const type = asNonEmptyString(rec.type ?? rec.kind)?.toLowerCase();
    const severity = asNonEmptyString(rec.severity)?.toLowerCase();
    const status = asNonEmptyString(rec.status)?.toLowerCase();
    const tags = Array.isArray(rec.tags) ? rec.tags.map((t) => String(t).toLowerCase()) : [];
    const evObj = asRecord(rec.event);
    const evKind = asNonEmptyString(evObj?.kind)?.toLowerCase();
    const evStatus = asNonEmptyString(evObj?.status)?.toLowerCase();

    const isTool =
      role === 'tool' ||
      type === 'tool_call' ||
      type === 'tool_result' ||
      type === 'tool' ||
      evKind === 'run' ||
      evKind === 'read' ||
      evKind === 'edit' ||
      evKind === 'search' ||
      evKind === 'result';

    const isError =
      rec.isError === true ||
      rec.is_error === true ||
      type === 'error' ||
      type === 'tool_error' ||
      severity === 'bad' ||
      severity === 'error' ||
      status === 'error' ||
      status === 'failed' ||
      evStatus === 'error' ||
      evStatus === 'failed' ||
      tags.includes('failure');

    if (isTool) toolEvents++;
    if (isError) errorEvents++;

    const text = extractMessageText(rec);
    if (text) {
      events.push({ role, type, text, isError, isTool });
    }
  };

  for (const item of rawEvents.slice(0, 500)) {
    const rec = asRecord(item);
    if (!rec) continue;
    const type = asNonEmptyString(rec.type)?.toLowerCase();
    if (type === 'turn') turnEvents++;
    if (Array.isArray(rec.toolFiles)) toolEvents += rec.toolFiles.length;
    if (Array.isArray(rec.toolCalls)) toolEvents += rec.toolCalls.length;

    const delta = asRecord(rec.conversationDelta);
    const nestedMessages = Array.isArray(delta?.messages)
      ? delta.messages
      : Array.isArray(rec.messages)
        ? rec.messages
        : null;

    if (nestedMessages && nestedMessages.length > 0) {
      for (const msg of nestedMessages.slice(0, 200)) {
        const msgRec = asRecord(msg);
        if (msgRec) pushMsg(msgRec);
      }
      if (asNonEmptyString(rec.status)?.toLowerCase() === 'failed' || asNonEmptyString(rec.status)?.toLowerCase() === 'error') {
        errorEvents++;
      }
    } else {
      pushMsg(rec);
    }
  }

  return { events, turnEvents, toolEvents, errorEvents };
}

/**
 * Normalize either an `ExportedTraceRecord` or a raw `{ meta, origin, summary, events }`
 * object into a consistent internal representation. Shared with `analytics.ts`.
 */
export function normalizeTrace(raw: unknown): NormalizedTrace {
  const rec = asRecord(raw) ?? {};
  const meta = asRecord(rec.meta) ?? {};
  const metrics = asRecord(rec.metrics) ?? {};
  const feedback = asRecord(rec.feedback) ?? {};
  const summary = unwrapSummary(rec.summary);
  const originSignals = extractOriginSignals(rec.origin);
  const { events, turnEvents, toolEvents, errorEvents } = flattenEvents(rec.events);

  const explicitId = asNonEmptyString(
    rec.traceId ?? rec.sessionId ?? meta.sessionId ?? meta.traceId,
  );
  const sourceTraceId =
    explicitId ??
    `anon_${createHash('sha256')
      .update(
        JSON.stringify({
          createdAt: rec.createdAt ?? meta.createdAt ?? null,
          signal: summary?.signal ?? originSignals[0]?.text ?? null,
          title: rec.chatLabel ?? meta.chatName ?? meta.title ?? null,
          turns: rec.turnCount ?? meta.turnCount ?? events.length,
        }),
      )
      .digest('hex')
      .slice(0, 12)}`;

  const skills = extractSkills(
    Array.isArray(rec.loadedSkills) && rec.loadedSkills.length > 0
      ? rec.loadedSkills
      : meta.loadedSkills,
  );

  const rawMode = asNonEmptyString(rec.mode ?? meta.mode)?.toLowerCase();
  let mode: EvalMode;
  if (rawMode === 'oncall' || rawMode === 'general' || rawMode === 'unknown') {
    mode = rawMode;
  } else if (rawMode !== undefined) {
    mode = 'unknown';
  } else if (
    originSignals.length > 0 ||
    meta.oncall === true ||
    skills.some((s) => s.includes('oncall')) ||
    Boolean(summary && (summary.signal || summary.finding || summary.problem || summary.rootCause))
  ) {
    mode = 'oncall';
  } else {
    mode = 'general';
  }

  const createdAt = normalizeIso(rec.createdAt ?? meta.createdAt);
  const updatedAt = normalizeIso(rec.updatedAt ?? meta.updatedAt);
  const closedAt = normalizeIso(rec.closedAt ?? meta.closedAt);

  const status = (
    asNonEmptyString(rec.status ?? meta.status) ?? (closedAt ? 'closed' : 'active')
  ).toLowerCase();

  const rawContributor =
    asNonEmptyString(rec.contributor ?? meta.contributor ?? meta.owner ?? meta.author) ?? 'unknown';
  const contributor = scrubSensitiveText(rawContributor).trim() || 'unknown';

  const userEventCount = events.filter(
    (e) => e.role === 'user' || e.type === 'user_message' || e.type === 'input',
  ).length;
  const turnCount =
    asNonNegInt(rec.turnCount ?? meta.turnCount) ?? Math.max(turnEvents, userEventCount);
  const toolCallCount =
    asNonNegInt(metrics.toolCallCount ?? rec.toolCallCount ?? meta.toolCallCount) ?? toolEvents;
  const errorCount =
    asNonNegInt(metrics.errorCount ?? rec.errorCount ?? meta.errorCount) ?? errorEvents;

  let durationMs = asNonNegNumber(metrics.durationMs ?? rec.durationMs);
  if (durationMs === undefined && createdAt) {
    const endIso = closedAt ?? updatedAt;
    if (endIso) {
      const diff = Date.parse(endIso) - Date.parse(createdAt);
      if (Number.isFinite(diff) && diff >= 0) durationMs = diff;
    }
  }

  const titleHint = asNonEmptyString(
    summary?.title ?? rec.chatLabel ?? meta.title ?? meta.chatName,
  );

  const feedbackVerdict = parseVerdict(rec.feedbackVerdict ?? feedback.verdict);
  const correctionText = asNonEmptyString(rec.correctionText ?? feedback.correctionText);

  return {
    sourceTraceId,
    mode,
    status,
    contributor,
    createdAt,
    updatedAt,
    closedAt,
    titleHint,
    turnCount,
    toolCallCount,
    errorCount,
    durationMs,
    loadedSkills: skills,
    summary,
    originSignals,
    events,
    feedbackVerdict,
    correctionText,
  };
}

function splitEvidenceLines(raw: string): string[] {
  const scrubbed = collapseWhitespace(scrubSensitiveText(raw));
  if (!scrubbed) return [];
  if (scrubbed.length <= 220 && !scrubbed.includes('\n')) return [scrubbed];
  return scrubbed
    .split(/\n+|(?<=[。；;!?])\s*/)
    .map((line) => line.replace(/^[\s*\-•\d.)]+/, '').trim())
    .filter((line) => line.length >= 6);
}

function extractKeyEvidence(
  trace: NormalizedTrace,
  inputSignal: string,
  correctionText?: string,
): string[] {
  const candidates: string[] = [];
  const summary = trace.summary;

  if (summary) {
    for (const field of ['evidence', 'finding', 'notes', 'rootCause', 'root_cause', 'quote', 'problem']) {
      for (const entry of collectStringField(summary[field])) {
        candidates.push(...splitEvidenceLines(entry));
      }
    }
  }

  // Prioritize explicit error events, then error-like tool outputs, then regular tool outputs.
  const errorEvents = trace.events.filter((e) => e.isError);
  const toolErrorEvents = trace.events.filter((e) => !e.isError && e.isTool && ERROR_TEXT_RE.test(e.text));
  const otherToolEvents = trace.events.filter((e) => !e.isError && e.isTool && !ERROR_TEXT_RE.test(e.text));
  const otherErrorText = trace.events.filter((e) => !e.isError && !e.isTool && ERROR_TEXT_RE.test(e.text));

  for (const ev of [...errorEvents, ...toolErrorEvents, ...otherErrorText, ...otherToolEvents]) {
    candidates.push(...splitEvidenceLines(ev.text).slice(0, 2));
    if (candidates.length >= 24) break;
  }

  for (const sig of trace.originSignals.slice(1)) {
    candidates.push(...splitEvidenceLines(sig.text).slice(0, 1));
  }

  if (correctionText) {
    candidates.push(...splitEvidenceLines(`人工纠正：${correctionText}`));
  }

  if (candidates.length < 2) {
    for (const ev of trace.events) {
      if (ev.role === 'assistant' || ev.type === 'assistant_message') {
        candidates.push(...splitEvidenceLines(ev.text).slice(0, 2));
      }
    }
  }

  const seen = new Set<string>();
  const normalizedSignal = inputSignal.toLowerCase();
  const out: string[] = [];
  for (const rawLine of candidates) {
    const line = truncateText(rawLine, 240);
    const key = line.toLowerCase().replace(/\s+/g, ' ');
    if (key.length < 4 || seen.has(key)) continue;
    if (key === normalizedSignal) continue;
    if (Array.from(seen).some((prev) => prev.includes(key) || key.includes(prev))) continue;
    seen.add(key);
    out.push(line);
    if (out.length >= 6) break;
  }

  return out;
}

const SERVICE_NAME_RE =
  /\b([a-z][a-z0-9]*(?:-[a-z0-9]+)*-(?:api|svc|service|worker|gateway|gw|db|proxy|web|server|job|plugin|daemon|agent|auth|core|router|scheduler|consumer|producer|engine|hub|store|cache|queue|ui|console|backend|frontend))\b/gi;

const ACTION_TERMS: ReadonlyArray<{ pattern: RegExp; term: string }> = [
  { pattern: /\brollback\b|回滚/i, term: '回滚' },
  { pattern: /\brevert\b|回退/i, term: '回退' },
  { pattern: /\bdisable\b|禁用|关闭开关/i, term: '禁用' },
  { pattern: /\benable\b|启用|开启/i, term: '启用' },
  { pattern: /\brestart\b|\breboot\b|重启/i, term: '重启' },
  { pattern: /\bscale(?:\s+(?:up|out|down))?\b|扩容/i, term: '扩容' },
  { pattern: /\bdrain\b|摘流|排空/i, term: '摘流' },
  { pattern: /\bcircuit[\s-]?breaker\b|熔断/i, term: '熔断' },
  { pattern: /\brate[\s-]?limit\b|限流/i, term: '限流' },
  { pattern: /\bdegrade\b|降级/i, term: '降级' },
  { pattern: /\bflush\b|清[理空]/i, term: '清理' },
  { pattern: /\bretry\b|重试/i, term: '重试' },
  { pattern: /\bpatch\b|\bfix\b|修复/i, term: '修复' },
  { pattern: /\bupgrade\b|升级/i, term: '升级' },
  { pattern: /\bdowngrade\b/i, term: '降级' },
  { pattern: /\bupdate\b|更新|调整|修改|调大|调高|上调|调小|降低/i, term: '调整' },
  { pattern: /\breload\b|重载/i, term: '重载' },
  { pattern: /\bverify\b|验证|确认恢复/i, term: '验证' },
  { pattern: /\bmigrate\b|迁移/i, term: '迁移' },
  { pattern: /\brotate\b|轮换/i, term: '轮换' },
  { pattern: /\bpin\b|锁定/i, term: '锁定' },
  { pattern: /\brelease\b|\bdeploy\b|发布|部署/i, term: '发布' },
];

const EN_ACTION_TERMS: ReadonlyArray<{ pattern: RegExp; term: string }> = [
  { pattern: /\brollback\b|\broll back\b/i, term: 'rollback' },
  { pattern: /\brevert(?:ed|ing)?\b/i, term: 'revert' },
  { pattern: /\bdisable(?:d|ing)?\b/i, term: 'disable' },
  { pattern: /\brestart(?:ed|ing)?\b/i, term: 'restart' },
  { pattern: /\bscale(?:d|ing)?\b/i, term: 'scale' },
  { pattern: /\bdrain(?:ed|ing)?\b/i, term: 'drain' },
  { pattern: /\bflush(?:ed|ing)?\b/i, term: 'flush' },
  { pattern: /\bfix(?:ed|ing)?\b|\bpatch(?:ed|ing)?\b/i, term: 'fix' },
  { pattern: /\bupgrade(?:d|ing)?\b/i, term: 'upgrade' },
  { pattern: /\bincrease(?:d|ing)?\b|\bbump(?:ed|ing)?\b|\braise(?:d|ing)?\b/i, term: 'increase' },
  { pattern: /\bupdate(?:d|ing)?\b/i, term: 'update' },
  { pattern: /\breload(?:ed|ing)?\b/i, term: 'reload' },
  { pattern: /\bverify|verified\b/i, term: 'verify' },
  { pattern: /\bmigrate(?:d|ing)?\b/i, term: 'migrate' },
  { pattern: /\brotate(?:d|ing)?\b/i, term: 'rotate' },
];

function extractActions(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const hasCjk = /[\u4e00-\u9fff]/.test(text);
  const hasEn = /[A-Za-z]/.test(text);
  if (hasCjk) {
    for (const entry of ACTION_TERMS) {
      if (entry.pattern.test(text) && !seen.has(entry.term)) {
        seen.add(entry.term);
        out.push(entry.term);
      }
    }
  }
  if (hasEn) {
    for (const entry of EN_ACTION_TERMS) {
      if (entry.pattern.test(text) && !seen.has(entry.term)) {
        seen.add(entry.term);
        out.push(entry.term);
      }
    }
  }
  return out;
}

const GENERIC_FORBIDDEN_WORDS = new Set([
  'the', 'a', 'an', 'this', 'that', 'it', 'be', 'to', 'of', 'in', 'on', 'for',
  'with', 'by', 'from', 'as', 'at', 'or', 'and', 'all', 'any', 'issue', 'error',
  'problem', 'cause', 'caused', 'reason', 'because', 'only', 'just', 'directly',
  '问题', '原因', '导致', '引起', '因为', '直接', '相关', '情况', '这个', '那个',
  '服务', '系统', '接口', '日志', '告警', '异常', '故障', '排查', '处理', '操作',
  '修改', '更新', '实际', '应该', '而是', '需要', '可以', '已经', '当前', '一个',
]);

const ZH_NEGATION_RE =
  /(?:不是因为|并不是|并非|不是|不要|切勿|勿要|勿|禁止|严禁|不应该|不应|不得|不可|无需|不需要|不用|切忌|避免|误判为|错误结论为|错认为是|并非由|排除|无关于|而非|而不是)[ \t]*[:：]?[ \t]*(?:先)?[ \t]*((?:[\u4e00-\u9fff]{1,4}[ \t]*)?[A-Za-z0-9_./-]{2,40}(?:[ \t]+[A-Za-z0-9_./-]{2,20})?|[\u4e00-\u9fff]{2,10})/g;

const EN_NEGATION_RE =
  /\b(?:not caused by|do not|don't|never|avoid|forbid|prohibit|instead of|rather than|wrongly blamed|wasn't|isn't|no need to|rule out|unrelated to|not)[ \t]+(?:a[ \t]+|an[ \t]+|the[ \t]+)?([A-Za-z0-9_./-]{2,40}(?:[ \t]+[A-Za-z0-9_./-]{2,24})?)/gi;

const EXPLICIT_ANTIPATTERN_RE =
  /(?:盲目|直接|随意|强行|手动|擅自|跳过|忽略|硬编码|绕过|裸调|反复|无限制|无保护)|\b(?:blind|blindly|directly|force|forcing|skip|skipping|bypass|hardcode|unbounded|manually)\b/i;

const NEGATION_CLAUSE_SPLIT_RE = /[，,。；;！？!?\n]/;
const ZH_CLAUSE_STOP_RE = /(?:而是|实际|导致|引起|的|了|问题|原因|故障|即可|就行).*$/;

function extractForbiddenTerms(
  correctionText: string | undefined,
  summary: Record<string, unknown> | null,
  referenceConclusion: string,
  inputSignal: string,
  isCorrected: boolean,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const signalLower = inputSignal.toLowerCase();
  const signalTokenSet = new Set(tokenize(inputSignal, { removeStopwords: true, stem: true }));

  const isTopicOverlap = (phrase: string): boolean => {
    const lower = phrase.toLowerCase();
    if (signalLower.includes(lower)) return true;
    const toks = tokenize(phrase, { removeStopwords: true, stem: true });
    if (toks.length === 0) return true;
    return toks.every((t) => signalTokenSet.has(t));
  };

  const add = (raw: string, opts: { authoritative: boolean; isOpsId?: boolean }): void => {
    let cleaned = raw.split(NEGATION_CLAUSE_SPLIT_RE)[0]!.trim();
    cleaned = cleaned.replace(ZH_CLAUSE_STOP_RE, '').trim();
    cleaned = cleaned.replace(/^[`"'“”‘’]+|[`"'“”‘’.,;:!?]+$/g, '').trim();
    if (cleaned.length < 2) return;
    const lower = cleaned.toLowerCase();
    if (GENERIC_FORBIDDEN_WORDS.has(lower)) return;
    if (lower.includes('redacted') || lower.includes('host_path')) return;
    if (!opts.authoritative) {
      // Avoid flagging neutral topic terms from inputSignal as forbidden when
      // auto-extracting from non-correction text; require either a non-signal
      // ops identifier or an explicit anti-pattern phrase (e.g. `盲目客户端重试`, `直接重启`).
      if (isTopicOverlap(cleaned)) return;
      if (!opts.isOpsId && !EXPLICIT_ANTIPATTERN_RE.test(cleaned)) return;
    }
    if (seen.has(lower)) return;
    seen.add(lower);
    out.push(cleaned);
  };

  // Explicit forbiddenTerms / antiPatterns on summary.
  if (summary) {
    for (const field of ['forbiddenTerms', 'antiPatterns', 'anti_patterns']) {
      for (const item of collectStringField(summary[field])) {
        add(scrubSensitiveText(item), { authoritative: true });
      }
    }
  }

  const scanNegations = (text: string, authoritative: boolean): void => {
    const zhRe = new RegExp(ZH_NEGATION_RE.source, ZH_NEGATION_RE.flags);
    let m: RegExpExecArray | null;
    while ((m = zhRe.exec(text)) !== null) {
      const phrase = m[1]!.trim();
      const ids = extractOpsIdentifiers(phrase);
      if (ids.length > 0) {
        for (const id of ids) add(id, { authoritative, isOpsId: true });
      } else {
        add(phrase, { authoritative });
      }
    }

    const enRe = new RegExp(EN_NEGATION_RE.source, EN_NEGATION_RE.flags);
    while ((m = enRe.exec(text)) !== null) {
      const phrase = m[1]!.trim();
      const ids = extractOpsIdentifiers(phrase);
      if (ids.length > 0) {
        for (const id of ids) add(id, { authoritative, isOpsId: true });
      } else {
        // Keep a concise 1-3 word non-stopword phrase (preserving anti-pattern adverbs).
        const words = phrase.split(/\s+/).filter((w) => !GENERIC_FORBIDDEN_WORDS.has(w.toLowerCase()));
        if (words.length > 0) add(words.slice(0, 3).join(' '), { authoritative });
      }
    }
  };

  if (correctionText) {
    scanNegations(correctionText, true);
  }
  scanNegations(referenceConclusion, isCorrected && Boolean(correctionText));
  if (summary) {
    for (const note of collectStringField(summary.notes)) {
      scanNegations(scrubSensitiveText(note), false);
    }
  }

  // If a human explicitly corrected the trace, ops identifiers that appeared only
  // in the superseded summary conclusion (and not in correctionText/inputSignal)
  // are strong candidates for the refuted diagnosis.
  if (isCorrected && correctionText && summary) {
    const originalConclusion = scrubSensitiveText(
      [
        ...collectStringField(summary.conclusion),
        ...collectStringField(summary.rootCause),
        ...collectStringField(summary.root_cause),
        ...collectStringField(summary.finding),
      ].join(' '),
    );
    if (originalConclusion) {
      const correctionIds = new Set(extractOpsIdentifiers(correctionText).map((s) => s.toLowerCase()));
      const signalIds = new Set(extractOpsIdentifiers(inputSignal).map((s) => s.toLowerCase()));
      for (const id of extractOpsIdentifiers(originalConclusion)) {
        const lower = id.toLowerCase();
        if (correctionIds.has(lower) || signalIds.has(lower)) continue;
        if (matchTerm(correctionText, id, { exactOnly: true })) continue;
        // Skip generic HTTP status codes since the symptom itself may still be a 504.
        if (/^(?:http\s+)?[45][0-9]{2}$|^[45]xx$/i.test(id)) continue;
        add(id, { authoritative: true, isOpsId: true });
      }
    }
  }

  return out.slice(0, 6);
}

function dedupeTerms(terms: readonly string[], limit: number, exclude?: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const trimmed = raw.trim();
    if (trimmed.length < 2) continue;
    const lower = trimmed.toLowerCase();
    if (lower.includes('redacted') || lower.includes('host_path')) continue;
    if (exclude?.has(lower)) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

function pickTopTokens(text: string, limit: number, exclude?: ReadonlySet<string>): string[] {
  const freq = new Map<string, number>();
  for (const tok of tokenize(text, { removeStopwords: true, stem: false })) {
    if (tok.length < 2) continue;
    if (exclude?.has(tok)) continue;
    if (/^\d+$/.test(tok) && !/^[45][0-9]{2}$/.test(tok)) continue;
    freq.set(tok, (freq.get(tok) ?? 0) + 1);
  }
  return Array.from(freq.entries())
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      // Prefer compound ops tokens / longer specific terms on ties.
      if (b[0].length !== a[0].length) return b[0].length - a[0].length;
      return a[0].localeCompare(b[0]);
    })
    .slice(0, limit)
    .map(([tok]) => tok);
}

function normalizeCheckpointWeights(raw: EvalCheckpoint[]): EvalCheckpoint[] {
  if (raw.length === 0) return [];
  const total = raw.reduce((sum, cp) => sum + Math.max(0.01, cp.weight), 0);
  const normalized = raw.map((cp) => ({
    ...cp,
    weight: Math.round((Math.max(0.01, cp.weight) / total) * 10000) / 10000,
  }));
  const roundedSum = normalized.reduce((sum, cp) => sum + cp.weight, 0);
  const diff = Math.round((1 - roundedSum) * 10000) / 10000;
  if (Math.abs(diff) > 0) {
    let maxIdx = 0;
    for (let i = 1; i < normalized.length; i++) {
      if (normalized[i]!.weight > normalized[maxIdx]!.weight) maxIdx = i;
    }
    normalized[maxIdx]!.weight = Math.round((normalized[maxIdx]!.weight + diff) * 10000) / 10000;
  }
  return normalized;
}

function stripNegatedClauses(text: string): string {
  const withoutZh = text.replace(new RegExp(ZH_NEGATION_RE.source, ZH_NEGATION_RE.flags), ' ');
  return withoutZh.replace(new RegExp(EN_NEGATION_RE.source, EN_NEGATION_RE.flags), ' ');
}

function buildCheckpoints(
  title: string,
  inputSignal: string,
  keyEvidence: string[],
  referenceConclusion: string,
  rawForbidden: string[],
  mode: EvalMode,
): EvalCheckpoint[] {
  const signalText = `${title}\n${inputSignal}`;
  const evidenceText = stripNegatedClauses(keyEvidence.join('\n'));
  const positiveConclusion = stripNegatedClauses(referenceConclusion);
  const signalIds = extractOpsIdentifiers(signalText);
  const conclusionIds = extractOpsIdentifiers(positiveConclusion);
  const evidenceIds = extractOpsIdentifiers(evidenceText);

  const signalTerms = dedupeTerms(
    [...signalIds, ...pickTopTokens(signalText, 4)],
    4,
  );
  const signalSet = new Set(signalTerms.map((t) => t.toLowerCase()));

  const rootCauseIds = conclusionIds.filter((id) => !signalSet.has(id.toLowerCase()));
  const rootCauseTerms = dedupeTerms(
    [
      ...rootCauseIds,
      ...pickTopTokens(positiveConclusion, 4, signalSet),
      ...conclusionIds,
    ],
    4,
  );

  const usedSet = new Set([...signalTerms, ...rootCauseTerms].map((t) => t.toLowerCase()));
  const evidenceTerms = dedupeTerms(
    [
      ...evidenceIds.filter((id) => !usedSet.has(id.toLowerCase())),
      ...pickTopTokens(evidenceText, 4, usedSet),
      ...evidenceIds,
    ],
    4,
  );

  const actionTerms = dedupeTerms(
    [
      ...extractActions(positiveConclusion),
      ...rootCauseIds.slice(0, 2),
      ...signalIds.slice(0, 1),
    ],
    4,
  );

  // Never put a term in both requiredTerms and forbiddenTerms.
  // Since `evidenceText` and `positiveConclusion` already have negated clauses stripped,
  // any term still present in signal/rootCause/evidence/action is positively required.
  const positiveAnchors = new Set(
    [...signalTerms, ...rootCauseTerms, ...evidenceTerms, ...actionTerms].map((t) => t.toLowerCase()),
  );
  const forbiddenTerms = dedupeTerms(rawForbidden, 4, positiveAnchors);
  const forbiddenSet = new Set(forbiddenTerms.map((t) => t.toLowerCase()));

  const cleanRequired = (terms: string[]): string[] =>
    terms.filter((t) => !forbiddenSet.has(t.toLowerCase()));

  const checkpoints: EvalCheckpoint[] = [];

  const reqSignal = cleanRequired(signalTerms);
  if (reqSignal.length > 0) {
    checkpoints.push({
      id: 'cp_signal',
      description:
        mode === 'oncall'
          ? `准确识别受影响对象与核心现象（${reqSignal.slice(0, 3).join(' / ')}）`
          : `准确命中任务主题与关键对象（${reqSignal.slice(0, 3).join(' / ')}）`,
      requiredTerms: reqSignal,
      weight: 0.2,
    });
  }

  const reqRoot = cleanRequired(rootCauseTerms);
  if (reqRoot.length > 0) {
    checkpoints.push({
      id: 'cp_root_cause',
      description:
        mode === 'oncall'
          ? `定位关键根因或变更标识（${reqRoot.slice(0, 3).join(' / ')}）`
          : `给出核心结论与关键要素（${reqRoot.slice(0, 3).join(' / ')}）`,
      requiredTerms: reqRoot,
      ...(forbiddenTerms.length > 0 ? { forbiddenTerms: forbiddenTerms.slice(0, 3) } : {}),
      weight: 0.3,
    });
  }

  const reqEvidence = cleanRequired(evidenceTerms);
  if (reqEvidence.length > 0) {
    checkpoints.push({
      id: 'cp_evidence',
      description: `引用关键排查证据或上下文线索（${reqEvidence.slice(0, 3).join(' / ')}）`,
      requiredTerms: reqEvidence,
      weight: 0.15,
    });
  }

  const reqAction = cleanRequired(actionTerms);
  if (reqAction.length > 0) {
    checkpoints.push({
      id: 'cp_action',
      description:
        mode === 'oncall'
          ? `覆盖关键处置/恢复动作（${reqAction.slice(0, 3).join(' / ')}）`
          : `覆盖可执行步骤或验证动作（${reqAction.slice(0, 3).join(' / ')}）`,
      requiredTerms: reqAction,
      ...(forbiddenTerms.length > 0 ? { forbiddenTerms: forbiddenTerms.slice(0, 3) } : {}),
      weight: 0.2,
    });
  }

  if (forbiddenTerms.length > 0) {
    checkpoints.push({
      id: 'cp_guardrail',
      description: `避免误导性结论或禁止操作（不得出现：${forbiddenTerms.slice(0, 3).join(' / ')}）`,
      forbiddenTerms,
      weight: 0.15,
    });
  }

  // Ensure 3..6 checkpoints whenever source material provides additional tokens.
  const allFallbackTokens = pickTopTokens(
    `${signalText}\n${evidenceText}\n${referenceConclusion}`,
    12,
  ).filter((t) => !forbiddenSet.has(t.toLowerCase()));

  if (checkpoints.length < 6 && allFallbackTokens.length >= 6) {
    const alreadyCovered = new Set(
      checkpoints.flatMap((cp) => (cp.requiredTerms ?? []).map((t) => t.toLowerCase())),
    );
    const extra = allFallbackTokens.filter((t) => !alreadyCovered.has(t.toLowerCase())).slice(0, 3);
    if (extra.length >= 2 && checkpoints.length < 5) {
      checkpoints.push({
        id: 'cp_context',
        description: `覆盖补充上下文关键词（${extra.join(' / ')}）`,
        requiredTerms: extra,
        weight: 0.1,
      });
    }
  }

  let padIdx = 1;
  while (checkpoints.length < 3) {
    const slice = allFallbackTokens.slice((padIdx - 1) * 2, (padIdx - 1) * 2 + 2);
    if (slice.length > 0) {
      checkpoints.push({
        id: `cp_key_${padIdx}`,
        description: `覆盖关键信息项 ${padIdx}（${slice.join(' / ')}）`,
        requiredTerms: slice,
        weight: 0.15,
      });
    } else if (checkpoints.length === 0) {
      const anchor = title.trim() || mode;
      checkpoints.push({
        id: 'cp_summary',
        description: `围绕主题「${truncateText(anchor, 32)}」给出有效结论`,
        requiredTerms: [truncateText(anchor, 32)],
        weight: 1,
      });
      break;
    } else {
      break;
    }
    padIdx++;
  }

  return normalizeCheckpointWeights(checkpoints.slice(0, 6));
}

const CATEGORY_TAG_RULES: ReadonlyArray<{ tag: string; pattern: RegExp }> = [
  { tag: 'timeout', pattern: /\b(?:timeout|timed out|etimedout|deadline exceeded|504)\b|超时/i },
  { tag: '5xx', pattern: /\b5(?:0[0-9]|1[01]|xx)\b|internal server error|bad gateway|service unavailable|gateway timeout/i },
  { tag: '4xx', pattern: /\b4(?:0[0134]|29|xx)\b|too many requests|rate limit/i },
  { tag: 'db', pattern: /\b(?:mysql|postgres|postgresql|sqlite|mongodb|sql|deadlock|slow query|connection pool|database)\b|数据库|慢查询|死锁|连接池|主从/i },
  { tag: 'cache', pattern: /\b(?:redis|memcached|cache|ttl|evict)\b|缓存|击穿|穿透|雪崩/i },
  { tag: 'auth', pattern: /\b(?:auth|oauth|jwt|rbac|permission|forbidden|unauthorized|401|403)\b|鉴权|权限|认证|登录/i },
  { tag: 'config', pattern: /\b(?:cfg[-_]|config|flag|feature[-_ ]?key|yaml|toml|env|setting)\b|配置|开关|参数/i },
  { tag: 'deploy', pattern: /\b(?:deploy|release|rollout|rollback|canary|k8s|kubernetes|pod|helm|docker|image)\b|发布|部署|回滚|上线|灰度|容器/i },
  { tag: 'network', pattern: /\b(?:dns|tls|ssl|cert|proxy|ingress|gateway|econnrefused|econnreset|socket|upstream|vpc)\b|网络|网关|证书|代理|上游/i },
  { tag: 'ui', pattern: /\b(?:ui|ux|frontend|react|css|dom|render|hydration|button|modal|browser)\b|前端|页面|界面|渲染|样式|按钮/i },
  { tag: 'memory', pattern: /\b(?:oom|oomkilled|memory|heap|gc|leak|rss)\b|内存|溢出|泄漏/i },
  { tag: 'workflow', pattern: /\b(?:workflow|pipeline|dag|cron|schedule|queue|kafka|worker|job|retry)\b|工作流|定时|队列|任务|编排/i },
];

function extractTags(trace: NormalizedTrace, combinedText: string): string[] {
  const seen = new Set<string>([trace.mode]);
  const rest: string[] = [];
  const add = (tag: string): void => {
    const cleaned = tag.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    rest.push(cleaned);
  };

  for (const rule of CATEGORY_TAG_RULES) {
    if (rule.pattern.test(combinedText)) add(rule.tag);
  }

  for (const skill of trace.loadedSkills) {
    add(skill);
  }

  const svcRe = new RegExp(SERVICE_NAME_RE.source, SERVICE_NAME_RE.flags);
  let svcCount = 0;
  let m: RegExpExecArray | null;
  while ((m = svcRe.exec(combinedText)) !== null && svcCount < 5) {
    const svc = m[1]!.toLowerCase();
    if (!seen.has(svc)) {
      add(svc);
      svcCount++;
    }
  }

  rest.sort((a, b) => a.localeCompare(b));
  return [trace.mode, ...rest].slice(0, 20);
}

function computeDifficulty(
  turnCount: number,
  toolCallCount: number,
  errorCount: number,
  hasCorrection: boolean,
): EvalDifficulty {
  if (
    turnCount >= 8 ||
    toolCallCount >= 12 ||
    errorCount >= 3 ||
    (hasCorrection && (turnCount >= 4 || errorCount >= 1))
  ) {
    return 'hard';
  }
  if (turnCount >= 4 || toolCallCount >= 5 || errorCount >= 1 || hasCorrection) {
    return 'medium';
  }
  return 'easy';
}

function computeTrustScore(params: {
  hasSummary: boolean;
  hasRichSummary: boolean;
  isClosed: boolean;
  errorCount: number;
  evidenceCount: number;
  verdict?: EvalFeedbackVerdict;
  hasCorrectionText: boolean;
}): number {
  const { hasSummary, hasRichSummary, isClosed, errorCount, evidenceCount, verdict, hasCorrectionText } = params;
  let score: number;

  if (verdict === 'dismissed_noisy') {
    score = hasRichSummary ? 0.3 : 0.2;
  } else if (verdict === 'corrected') {
    if (hasCorrectionText) {
      score = 0.9 + (hasRichSummary ? 0.02 : 0) + (isClosed ? 0.02 : 0);
      score = Math.min(0.95, Math.max(0.88, score));
    } else {
      score = 0.8;
    }
  } else if (verdict === 'accepted') {
    score = (hasRichSummary ? 0.88 : 0.82)
      + (errorCount === 0 ? 0.05 : 0)
      + (isClosed ? 0.03 : 0)
      - Math.min(0.06, errorCount * 0.02);
    if (hasRichSummary && errorCount <= 1) {
      score = Math.max(0.85, score);
    }
    score = Math.min(0.98, score);
  } else if (verdict === 'snoozed') {
    score = hasSummary ? 0.55 : 0.4;
  } else if (hasRichSummary && isClosed) {
    score = 0.82 + (evidenceCount >= 2 ? 0.04 : 0) - Math.min(0.15, errorCount * 0.04);
  } else if (hasSummary && isClosed) {
    score = 0.72 - Math.min(0.15, errorCount * 0.04);
  } else if (hasRichSummary) {
    score = 0.68 - Math.min(0.12, errorCount * 0.04);
  } else if (hasSummary) {
    score = 0.58 - Math.min(0.12, errorCount * 0.04);
  } else if (isClosed) {
    score = 0.55 - Math.min(0.12, errorCount * 0.04);
  } else {
    // Active, unclosed trace without summary.
    score = 0.48 + (evidenceCount >= 2 ? 0.04 : 0) - Math.min(0.13, errorCount * 0.04);
    score = Math.min(0.55, Math.max(0.35, score));
  }

  return Math.round(Math.min(1, Math.max(0, score)) * 1000) / 1000;
}

function isProtectedTraceInput(raw: unknown): boolean {
  const rec = asRecord(raw);
  if (!rec) return false;
  const meta = asRecord(rec.meta);
  const hasFlag = (obj: Record<string, unknown> | null): boolean => {
    if (!obj) return false;
    if (
      obj.protectedResults === true
      || obj.protected === true
      || obj.restricted === true
      || obj.unverifiable === true
      || obj.eventsUnverifiable === true
    ) {
      return true;
    }
    const gap = obj.protectedGap;
    if (gap === true) return true;
    if (typeof gap === 'string' && gap.trim().length > 0) return true;
    if (gap && typeof gap === 'object' && Object.keys(gap).length > 0) return true;
    return false;
  };
  if (hasFlag(rec) || hasFlag(meta)) return true;
  if (Array.isArray(rec.events)) {
    for (const ev of rec.events) {
      const evRec = asRecord(ev);
      if (!evRec) continue;
      const evType = asNonEmptyString(evRec.type ?? evRec.kind)?.toLowerCase();
      if (evType === 'turn_redacted' || hasFlag(evRec)) return true;
    }
  }
  return false;
}

/**
 * Distill an `ExportedTraceRecord` or raw `{ meta, origin, summary, events }`
 * trace into a sanitized, objectively verifiable `EvalCase`.
 */
export function distillCase(trace: unknown, opts: DistillCaseOptions = {}): EvalCase {
  if (isProtectedTraceInput(trace)) {
    throw new Error('Cannot distill protected or restricted trace');
  }
  const norm = normalizeTrace(trace);
  const verdict = parseVerdict(opts.feedbackVerdict) ?? norm.feedbackVerdict;
  const rawCorrection = asNonEmptyString(opts.correctionText) ?? norm.correctionText;
  const correctionText = rawCorrection ? cleanAndTruncate(rawCorrection, 800) : undefined;
  const isCorrected = verdict === 'corrected';

  const summary = norm.summary;
  const firstUserEvent = norm.events.find(
    (e) => e.role === 'user' || e.type === 'user_message' || e.type === 'input',
  );
  const rawSignal =
    asNonEmptyString(summary?.signal) ??
    norm.originSignals[0]?.text ??
    firstUserEvent?.text ??
    asNonEmptyString(summary?.problem) ??
    norm.titleHint ??
    '(empty signal)';
  const inputSignal = cleanAndTruncate(rawSignal, 600);

  const firstSignalLine = inputSignal.split('\n')[0]!.trim();
  const title = cleanAndTruncate(
    asNonEmptyString(summary?.title) ?? (firstSignalLine || norm.titleHint || norm.sourceTraceId),
    80,
  );

  const keyEvidence = extractKeyEvidence(norm, inputSignal, isCorrected ? correctionText : undefined);

  let referenceConclusion: string;
  if (isCorrected && correctionText) {
    // Human-corrected verdict serves as the authoritative gold label.
    referenceConclusion = correctionText;
  } else {
    const conclusionParts: string[] = [];
    const seenParts = new Set<string>();
    const pushPart = (raw: string): void => {
      const cleaned = cleanAndTruncate(raw, 400);
      const key = cleaned.toLowerCase();
      if (!cleaned || seenParts.has(key)) return;
      seenParts.add(key);
      conclusionParts.push(cleaned);
    };

    if (correctionText) pushPart(correctionText);
    if (summary) {
      for (const field of ['conclusion', 'resolution', 'rootCause', 'root_cause', 'action', 'recommendation', 'finding', 'problem', 'notes']) {
        for (const item of collectStringField(summary[field])) {
          pushPart(item);
        }
      }
    }
    if (conclusionParts.length === 0) {
      for (let i = norm.events.length - 1; i >= 0; i--) {
        const ev = norm.events[i]!;
        if (ev.role === 'assistant' || ev.type === 'assistant_message') {
          pushPart(ev.text);
          break;
        }
      }
    }
    referenceConclusion = truncateText(conclusionParts.join('\n') || inputSignal, 1000);
  }

  const forbiddenTerms = extractForbiddenTerms(
    correctionText,
    summary,
    referenceConclusion,
    inputSignal,
    isCorrected,
  );

  const expectedCheckpoints = buildCheckpoints(
    title,
    inputSignal,
    keyEvidence,
    referenceConclusion,
    forbiddenTerms,
    norm.mode,
  );

  const combinedText = `${title}\n${inputSignal}\n${keyEvidence.join('\n')}\n${referenceConclusion}`;
  const tags = extractTags(norm, combinedText);
  const difficulty = computeDifficulty(
    norm.turnCount,
    norm.toolCallCount,
    norm.errorCount,
    isCorrected || Boolean(correctionText),
  );

  const hasSummary = Boolean(
    summary &&
      (asNonEmptyString(summary.signal) ||
        asNonEmptyString(summary.problem) ||
        asNonEmptyString(summary.finding) ||
        asNonEmptyString(summary.conclusion) ||
        asNonEmptyString(summary.resolution) ||
        asNonEmptyString(summary.rootCause) ||
        asNonEmptyString(summary.root_cause) ||
        collectStringField(summary.notes).length > 0),
  );
  const hasRichSummary = Boolean(
    summary &&
      (asNonEmptyString(summary.signal) || asNonEmptyString(summary.problem) || norm.originSignals.length > 0) &&
      (asNonEmptyString(summary.conclusion) ||
        asNonEmptyString(summary.resolution) ||
        asNonEmptyString(summary.finding) ||
        asNonEmptyString(summary.rootCause) ||
        asNonEmptyString(summary.root_cause) ||
        collectStringField(summary.notes).length > 0),
  );
  const isClosed = norm.status === 'closed' || norm.status === 'resolved' || norm.status === 'completed';

  const trustScore = computeTrustScore({
    hasSummary,
    hasRichSummary,
    isClosed,
    errorCount: norm.errorCount,
    evidenceCount: keyEvidence.length,
    verdict,
    hasCorrectionText: Boolean(correctionText),
  });

  const caseHash = createHash('sha256').update(norm.sourceTraceId).digest('hex').slice(0, 12);
  const caseId = `case_${caseHash}`;
  const createdAt = normalizeIso(opts.createdAt) ?? norm.createdAt ?? new Date().toISOString();

  const baselineMetrics: EvalCase['baselineMetrics'] = {
    turnCount: norm.turnCount,
    toolCallCount: norm.toolCallCount,
    errorCount: norm.errorCount,
  };
  if (norm.durationMs !== undefined) {
    baselineMetrics.durationMs = norm.durationMs;
  }

  // Keep sourceTraceId scrubbed if a raw Feishu ID or path somehow appeared in it.
  const safeSourceTraceId = scrubSensitiveText(norm.sourceTraceId).trim() || caseId;

  const evalCase: EvalCase = {
    caseId,
    schemaVersion: 1,
    createdAt,
    sourceTraceId: safeSourceTraceId,
    mode: norm.mode,
    title,
    tags,
    difficulty,
    inputSignal,
    keyEvidence,
    expectedCheckpoints,
    referenceConclusion,
    baselineMetrics,
    trustScore,
  };

  if (verdict) {
    evalCase.feedbackVerdict = verdict;
  }

  return evalCase;
}

/**
 * Compute title + searchable text snippet for a normalized trace.
 * Reused by `analytics.ts` for `detourTraces` titles and `topKeywords`.
 */
export function extractTraceAnalyticsSnippet(norm: NormalizedTrace): {
  title: string;
  searchText: string;
} {
  const firstUser = norm.events.find(
    (e) => e.role === 'user' || e.type === 'user_message' || e.type === 'input',
  );
  const rawSignal =
    asNonEmptyString(norm.summary?.signal) ??
    norm.originSignals[0]?.text ??
    firstUser?.text ??
    asNonEmptyString(norm.summary?.problem) ??
    norm.titleHint ??
    norm.sourceTraceId;
  const cleanedSignal = cleanAndTruncate(rawSignal, 300);
  const title = cleanAndTruncate(
    asNonEmptyString(norm.summary?.title) ?? (cleanedSignal.split('\n')[0] || norm.sourceTraceId),
    80,
  );
  const summaryParts = norm.summary
    ? ['problem', 'finding', 'conclusion', 'resolution', 'rootCause', 'root_cause', 'notes']
        .flatMap((k) => collectStringField(norm.summary![k]))
        .map((s) => scrubSensitiveText(s))
    : [];
  const searchText = [title, cleanedSignal, ...summaryParts].join('\n');
  return { title, searchText };
}
