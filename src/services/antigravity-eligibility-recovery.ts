/**
 * Detection and bounded single-session recovery for Antigravity (`agy`)
 * sticky `Eligibility Check` rejections.
 *
 * Root cause observed on `agy` 1.6.x terminal sessions:
 * when cold startup hits a brief transport blip (e.g. proxy EOF on
 * `v1internal:loadCodeAssist`), the CLI rejects the first prompt before it
 * enters `transcript.jsonl` (`Not sending user message: Eligibility check
 * failed: ...`) and caches that failed eligibility state in process memory.
 * Even after background `loadCodeAssist` / `fetchAvailableModels` polling
 * succeeds, every subsequent prompt sent to the same process is immediately
 * rejected on screen with `⚠ Eligibility Check / ⎿ Eligibility check failed:`
 * without emitting another error line to `--log-file` and without writing a
 * `USER_INPUT` record to the transcript — until the single CLI process is
 * restarted (resuming the same conversation ID).
 *  A visible banner alone never authorizes failure settlement or recovery: it
 *  may belong to an earlier turn. Only a native refusal positively correlated
 *  with the current input sequence can authorize automatic replay.
 *
 * This module provides:
 *   1. Strict fail-closed error classification separating recoverable transient
 *      transport/upstream errors from non-transient auth/eligibility/quota
 *      refusals (including narrow-pane line-wrap splitting defense).
 *   2. An incremental, rotation-safe reader for `agy --log-file` with full Go
 *      `%q` decoding, multi-line error continuation, and cascade-dispatch
 *      correlation that guards against delayed prior-turn latency completions.
 *   3. A pure, clock-injectable worker controller (`AntigravityEligibilityRecoveryController`)
 *      with per-turn (origin-turn-keyed) and sliding-window restart budgets,
 *      in-flight write fencing, native-sequence freshness, and late-evidence cancellation.
 *   4. A pure, clock-injectable daemon orchestrator (`AntigravityEligibilityDaemonRecovery`)
 *      that schedules bounded backoff, invokes single-session restart via
 *      `RestartCoordinator`, and replays ordinary IM turns under a fresh
 *      `agy-elig-<uuid>` turn ID (native to SessionContract v2). Authoritative
 *      start/final/terminal cancels replay; superseded/worker-loss exits compensate the original turn.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { antigravitySessionLogPath } from './antigravity-session-fork.js';

const NATIVE_LOG_CHUNK_BYTES = 256 * 1024;
const NATIVE_LOG_FRONTIER_BYTES = 64 * 1024;

const USER_INPUT_FILE_MARKER = 'input_loop.go:';
const USER_INPUT_CALL_MARKER = 'HandleUserInput called with text: ';
const ELIGIBILITY_NOT_SENDING_MARKER = 'Not sending user message: Eligibility check failed:';
const ELIGIBILITY_SEND_FAILED_MARKER = 'SendUserMessage failed:';
const ELIGIBILITY_DETAIL_MARKER = 'Eligibility check failed:';
const CASCADE_DISPATCHED_LATENCY_MARKER = 'SEND_USER_CASCADE_MESSAGE_LATENCY';
const CASCADE_DISPATCHED_STATUS_OK = 'status:OK';
const CASCADE_DISPATCHED_SENDING_MARKER = 'Sending user message to conversation ';
const GLOG_TIMESTAMP_RE = /^([A-Z](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d+))/;
const CASCADE_LATENCY_TOKEN_RE = /SEND_USER_CASCADE_MESSAGE_LATENCY[:\s]+([0-9a-zA-Z.µ]+)/;
const GO_DURATION_PART_RE = /([0-9]+(?:\.[0-9]+)?)(ns|µs|us|ms|s|m|h)/g;
const SENDING_CONVERSATION_ID_RE = /Sending user message to conversation\s+([0-9a-f-]{8,})/i;
const MAX_MULTILINE_ERROR_DETAIL_CHARS = 2048;
/** Extra safety ceiling beyond `delayMs` for the worker's awaiting-daemon-restart hold. */
const AWAITING_DAEMON_RESTART_HOLD_BUFFER_MS = 5_000;

/** Hard cap on automatic single-session restarts for one logical turn. */
export const MAX_ANTIGRAVITY_ELIGIBILITY_RESTARTS_PER_TURN = 2;
/** Hard cap on automatic eligibility restarts per session within the sliding window. */
export const MAX_ANTIGRAVITY_ELIGIBILITY_RESTARTS_PER_WINDOW = 4;
/** Sliding window length (ms) for session-level eligibility restart capping. */
export const ANTIGRAVITY_ELIGIBILITY_RESTART_WINDOW_MS = 10 * 60_000;
/** Per-attempt backoff delays (ms) before respawning the wedged CLI. */
export const ANTIGRAVITY_ELIGIBILITY_RESTART_BACKOFF_MS: readonly number[] = [2_000, 5_000];
const MAX_TRACKED_TURN_KEYS = 64;

export type AntigravityEligibilityErrorCategory =
  | 'transport_eof'
  | 'network_timeout'
  | 'upstream_unavailable'
  | 'authentication'
  | 'ineligible'
  | 'invalid_request'
  | 'unknown';

export interface AntigravityEligibilityClassification {
  readonly transient: boolean;
  readonly category: AntigravityEligibilityErrorCategory;
}

const HTTP_OR_CODE_PREFIX = '(?:http(?:\\/\\d(?:\\.\\d)?)?|http[_\\s-]?status|status(?:[_\\s-]?code|code)?|error[_\\s-]?code|code)';
const CODE_SEP = '[\\s:=]+';

const NON_TRANSIENT_AUTH_RE = new RegExp(
  `\\b(?:${HTTP_OR_CODE_PREFIX}${CODE_SEP}40[17]|407\\s+proxy\\s+authentication\\s+required|proxy\\s+authentication\\s+required|authentication\\s+(?:failed|required|error)|unauthenticated|not\\s+logged\\s+in(?:to)?|invalid[_\\s-]?grant|invalid[_\\s-]?token|token\\s+(?:expired|invalid|revoked)|oauth.*(?:invalid|expired|revoked)|unauthorized)\\b`,
  'i',
);
const NON_TRANSIENT_INELIGIBLE_RE = new RegExp(
  `\\b(?:${HTTP_OR_CODE_PREFIX}${CODE_SEP}403|permission[_\\s-]?denied|forbidden|ineligible|not\\s+eligible|access\\s+denied|unsupported\\s+(?:region|country|location)|region\\s+not\\s+supported|(?:unavailable|not\\s+available)\\s+(?:for\\s+your\\s+account|in\\s+your\\s+(?:country|region|location))|account\\s+(?:suspended|disabled|banned)|terms\\s+of\\s+service)\\b`,
  'i',
);
const NON_TRANSIENT_INVALID_REQUEST_RE = new RegExp(
  `\\b(?:${HTTP_OR_CODE_PREFIX}${CODE_SEP}400|invalid[_\\s-]?argument|failed[_\\s-]?precondition|bad\\s+request)\\b`,
  'i',
);
// Quota / rate-limit errors belong to the quota/account-rotation state machine
// rather than eligibility restart recovery.
const NON_TRANSIENT_QUOTA_RE = new RegExp(
  `\\b(?:${HTTP_OR_CODE_PREFIX}${CODE_SEP}429|resource[_\\s-]?exhausted|too\\s+many\\s+requests|rate[_\\s-]?limit|quota\\s+(?:exceeded|reached|exhausted))\\b`,
  'i',
);

const TRANSIENT_TRANSPORT_EOF_RE = /\b(?:unexpected\s+eof|eof|connection\s+reset(?:\s+by\s+peer)?|broken\s+pipe|connection\s+refused|econnreset|econnrefused|epipe|rst_stream|closed\s+network\s+connection|use\s+of\s+closed\s+network\s+connection)\b/i;
const TRANSIENT_NETWORK_TIMEOUT_RE = /\b(?:i\/o\s+timeout|tls\s+handshake\s+timeout|client\.timeout\s+exceeded|context\s+deadline\s+exceeded|deadline[_\s-]?exceeded|timed?\s*out|no\s+such\s+host|temporary\s+failure\s+in\s+name\s+resolution|network\s+is\s+unreachable|etimedout|ehostunreach|enetunreach)\b/i;
const TRANSIENT_UPSTREAM_UNAVAILABLE_RE = new RegExp(
  `\\b(?:${HTTP_OR_CODE_PREFIX}${CODE_SEP}(?:408|425|5\\d{2})|service\\s+unavailable|temporarily\\s+unavailable|bad\\s+gateway|gateway\\s+timeout|internal\\s+server\\s+error|rpc\\s+error:\\s*code\\s*=\\s*(?:unavailable|aborted|deadlineexceeded))\\b`,
  'i',
);

function matchNonTransientEligibilityError(
  candidate: string,
): AntigravityEligibilityClassification | undefined {
  if (NON_TRANSIENT_AUTH_RE.test(candidate)) {
    return { transient: false, category: 'authentication' };
  }
  if (NON_TRANSIENT_INELIGIBLE_RE.test(candidate)) {
    return { transient: false, category: 'ineligible' };
  }
  if (NON_TRANSIENT_INVALID_REQUEST_RE.test(candidate)) {
    return { transient: false, category: 'invalid_request' };
  }
  if (NON_TRANSIENT_QUOTA_RE.test(candidate)) {
    return { transient: false, category: 'unknown' };
  }
  return undefined;
}

/** Classify an `Eligibility check failed: <detail>` message using a strict
 *  fail-closed allowlist. Unknown errors are always treated as non-transient so
 *  the controller never restart-loops on unrecognised refusals.
 *
 *  When `detail` contains line breaks from a narrow terminal wrap, non-transient
 *  patterns are checked against both space-joined and wrap-collapsed text so a
 *  hard wrap splitting a keyword (e.g. `Unauthen\nticated: EOF`) still fails
 *  closed instead of falling through to a transient transport token. */
export function classifyAntigravityEligibilityError(
  detail: string,
): AntigravityEligibilityClassification {
  const normalized = detail.replace(/\s+/g, ' ').trim();
  if (!normalized) return { transient: false, category: 'unknown' };

  const nonTransient = matchNonTransientEligibilityError(normalized);
  if (nonTransient) return nonTransient;

  if (/[\r\n]/.test(detail)) {
    const dewrapped = detail.replace(/\r?\n[ \t]*/g, '').replace(/\s+/g, ' ').trim();
    if (dewrapped && dewrapped !== normalized) {
      const dewrappedNonTransient = matchNonTransientEligibilityError(dewrapped);
      if (dewrappedNonTransient) return dewrappedNonTransient;
      if (TRANSIENT_TRANSPORT_EOF_RE.test(dewrapped)) {
        return { transient: true, category: 'transport_eof' };
      }
      if (TRANSIENT_NETWORK_TIMEOUT_RE.test(dewrapped)) {
        return { transient: true, category: 'network_timeout' };
      }
      if (TRANSIENT_UPSTREAM_UNAVAILABLE_RE.test(dewrapped)) {
        return { transient: true, category: 'upstream_unavailable' };
      }
    }
  }

  if (TRANSIENT_TRANSPORT_EOF_RE.test(normalized)) {
    return { transient: true, category: 'transport_eof' };
  }
  if (TRANSIENT_NETWORK_TIMEOUT_RE.test(normalized)) {
    return { transient: true, category: 'network_timeout' };
  }
  if (TRANSIENT_UPSTREAM_UNAVAILABLE_RE.test(normalized)) {
    return { transient: true, category: 'upstream_unavailable' };
  }
  return { transient: false, category: 'unknown' };
}

export interface AntigravityEligibilityLogFailure {
  readonly episodeKey: `log:${string}`;
  readonly detail: string;
  readonly classification: AntigravityEligibilityClassification;
  /** Monotonic `HandleUserInput` sequence number observed before this refusal. */
  readonly inputSequence: number;
  readonly occurredAtMs?: number;
}

export interface AntigravityEligibilityLogState {
  inputSequence: number;
  latestInput?: {
    readonly sequence: number;
    readonly text: string;
    readonly occurredAtMs?: number;
  };
  /** Highest `inputSequence` that actually passed Eligibility Check and entered
   *  cascade dispatch (`SEND_USER_CASCADE_MESSAGE_LATENCY ... status:OK` or
   *  `Sending user message to conversation`). */
  sentInputSequence: number;
  /** Highest input already resolved by dispatch or an explicit refusal. A
   *  delayed `Sending ...` line cannot claim the latest input while an earlier
   *  input is still unresolved. */
  resolvedInputSequence?: number;
  eligibilityFailure?: AntigravityEligibilityLogFailure;
  /** True only while the immediately preceding log line opened an Eligibility
   *  Check failure record that may have non-glog continuation lines. */
  awaitingFailureContinuation?: boolean;
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** Decode a Go `%q`-formatted double-quoted string literal (as emitted by
 *  `glog` in `input_loop.go`), including Go-specific escapes (`\a`, `\v`,
 *  `\xNN`, `\UNNNNNNNN`, octal `\000`–`\377`) that `JSON.parse` rejects. */
export function parseGoQuotedString(raw: string): string | undefined {
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return undefined;
  let out = '';
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      if (ch === '"') return undefined;
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length - 1) return undefined;
    const esc = raw[i]!;
    switch (esc) {
      case 'a': out += '\x07'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'v': out += '\v'; break;
      case '\\': out += '\\'; break;
      case '"': out += '"'; break;
      case 'x': {
        const hex = raw.slice(i + 1, i + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 2;
        break;
      }
      case 'u': {
        const hex = raw.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
        break;
      }
      case 'U': {
        const hex = raw.slice(i + 1, i + 9);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) return undefined;
        const cp = parseInt(hex, 16);
        if (cp > 0x10ffff) return undefined;
        out += String.fromCodePoint(cp);
        i += 8;
        break;
      }
      default: {
        if (esc >= '0' && esc <= '7') {
          const oct = raw.slice(i, i + 3);
          if (!/^[0-7]{3}$/.test(oct)) return undefined;
          const byte = parseInt(oct, 8);
          if (byte > 0xff) return undefined;
          out += String.fromCharCode(byte);
          i += 2;
          break;
        }
        return undefined;
      }
    }
  }
  return out;
}

function parseGlogTimestampMs(match: RegExpExecArray, nowMs = Date.now()): number | undefined {
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracStr = (match[7] ?? '').slice(0, 3).padEnd(3, '0');
  const ms = Number(fracStr);
  if (
    month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59 || !Number.isFinite(ms)
  ) {
    return undefined;
  }
  const nowYear = new Date(nowMs).getFullYear();
  let bestMs: number | undefined;
  let bestDelta = Infinity;
  for (const year of [nowYear - 1, nowYear, nowYear + 1]) {
    const candidate = new Date(year, month - 1, day, hour, minute, second, ms);
    if (candidate.getMonth() !== month - 1 || candidate.getDate() !== day) continue;
    const t = candidate.getTime();
    const delta = Math.abs(t - nowMs);
    if (delta < bestDelta) {
      bestDelta = delta;
      bestMs = t;
    }
  }
  return bestMs;
}

function parseNativeUserInput(
  line: string,
  nowMs = Date.now(),
): { readonly text: string; readonly occurredAtMs?: number } | undefined {
  if (!line.includes(USER_INPUT_FILE_MARKER)) return undefined;
  const idx = line.indexOf(USER_INPUT_CALL_MARKER);
  if (idx < 0) return undefined;
  const rawQuoted = line.slice(idx + USER_INPUT_CALL_MARKER.length).trim();
  const text = parseGoQuotedString(rawQuoted);
  if (text === undefined) return undefined;
  const tsMatch = GLOG_TIMESTAMP_RE.exec(line);
  const occurredAtMs = tsMatch ? parseGlogTimestampMs(tsMatch, nowMs) : undefined;
  return { text, ...(occurredAtMs !== undefined ? { occurredAtMs } : {}) };
}

function parseDurationPartMs(value: number, unit: string): number | undefined {
  if (!Number.isFinite(value) || value < 0) return undefined;
  switch (unit) {
    case 'ns': return value / 1_000_000;
    case 'µs':
    case 'us': return value / 1_000;
    case 'ms': return value;
    case 's': return value * 1_000;
    case 'm': return value * 60_000;
    case 'h': return value * 3_600_000;
    default: return undefined;
  }
}

/** Parse a full Go `time.Duration.String()` token (including compound durations
 *  such as `1m5s` or `1h2m3.5s`) into milliseconds. */
export function parseGoDurationMs(token: string): number | undefined {
  if (!token) return undefined;
  GO_DURATION_PART_RE.lastIndex = 0;
  let totalMs = 0;
  let consumed = 0;
  let match: RegExpExecArray | null;
  while ((match = GO_DURATION_PART_RE.exec(token)) !== null) {
    if (match.index !== consumed) return undefined;
    const part = parseDurationPartMs(Number(match[1]), match[2]!);
    if (part === undefined) return undefined;
    totalMs += part;
    consumed = GO_DURATION_PART_RE.lastIndex;
  }
  return consumed === token.length && consumed > 0 ? totalMs : undefined;
}

function parseNativeEligibilityFailure(
  line: string,
  inputSequence: number,
  nowMs = Date.now(),
): AntigravityEligibilityLogFailure | undefined {
  const isNotSending = line.includes(ELIGIBILITY_NOT_SENDING_MARKER);
  const isSendFailed = line.includes(ELIGIBILITY_SEND_FAILED_MARKER)
    && line.includes(ELIGIBILITY_DETAIL_MARKER);
  if (!isNotSending && !isSendFailed) return undefined;
  const tsMatch = GLOG_TIMESTAMP_RE.exec(line);
  if (!tsMatch) return undefined;
  const detailIdx = line.indexOf(ELIGIBILITY_DETAIL_MARKER);
  if (detailIdx < 0) return undefined;
  const detail = line.slice(detailIdx + ELIGIBILITY_DETAIL_MARKER.length).trim();
  const occurredAtMs = parseGlogTimestampMs(tsMatch, nowMs);
  return {
    episodeKey: `log:${tsMatch[1]!}`,
    detail,
    classification: classifyAntigravityEligibilityError(detail),
    inputSequence,
    ...(occurredAtMs !== undefined ? { occurredAtMs } : {}),
  };
}

function isNativeCascadeDispatchedLineForLatestInput(
  line: string,
  state: Readonly<AntigravityEligibilityLogState>,
  nowMs: number,
  expectedConversationId?: string,
): boolean {
  const latestInput = state.latestInput;
  const tsMatch = GLOG_TIMESTAMP_RE.exec(line);
  if (!tsMatch) return false;
  if (line.includes(CASCADE_DISPATCHED_SENDING_MARKER)) {
    if (expectedConversationId) {
      const convMatch = SENDING_CONVERSATION_ID_RE.exec(line);
      if (convMatch && convMatch[1]!.toLowerCase() !== expectedConversationId.toLowerCase()) {
        return false;
      }
    }
    // This record carries neither turn id nor RPC duration. It may be a delayed
    // line from an earlier unresolved input, so sequence freshness is mandatory;
    // when both timestamps exist, also refuse a record older than this input.
    if (state.inputSequence > 1 && (state.resolvedInputSequence ?? 0) < state.inputSequence - 1) {
      return false;
    }
    if (latestInput?.occurredAtMs !== undefined) {
      const occurredAtMs = parseGlogTimestampMs(tsMatch, nowMs);
      if (occurredAtMs === undefined || occurredAtMs < latestInput.occurredAtMs) return false;
    }
    return true;
  }
  if (line.includes(CASCADE_DISPATCHED_LATENCY_MARKER) && line.includes(CASCADE_DISPATCHED_STATUS_OK)) {
    // A latency completion belongs to this input only when its RPC did not start
    // before this input. No time tolerance may grant a prior turn's RPC to the
    // current input sequence.
    if (latestInput?.occurredAtMs !== undefined) {
      const occurredAtMs = parseGlogTimestampMs(tsMatch, nowMs);
      const latMatch = CASCADE_LATENCY_TOKEN_RE.exec(line);
      if (occurredAtMs !== undefined && latMatch) {
        const latencyMs = parseGoDurationMs(latMatch[1]!);
        if (latencyMs !== undefined && occurredAtMs - latencyMs < latestInput.occurredAtMs) {
          return false;
        }
      }
    }
    return true;
  }
  return false;
}

/** Pure line reducer for `agy --log-file` glog lines tracking user inputs,
 *  pre-dispatch `Eligibility check failed` rejections (including multi-line
 *  continuations), and confirmed cascade dispatches. */
export function ingestAntigravityEligibilityLogLine(
  state: AntigravityEligibilityLogState,
  rawLine: string,
  nowMs = Date.now(),
  expectedConversationId?: string,
): void {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (!line) {
    state.awaitingFailureContinuation = false;
    return;
  }

  // Multi-line continuation of an immediately preceding Eligibility Check error
  // line (non-glog lines without a glog timestamp prefix).
  if (
    state.awaitingFailureContinuation
    && state.eligibilityFailure
    && !GLOG_TIMESTAMP_RE.test(line)
  ) {
    const trimmed = line.trim();
    if (trimmed && state.eligibilityFailure.detail.length < MAX_MULTILINE_ERROR_DETAIL_CHARS) {
      const nextDetail = `${state.eligibilityFailure.detail}\n${trimmed}`.slice(0, MAX_MULTILINE_ERROR_DETAIL_CHARS);
      state.eligibilityFailure = {
        ...state.eligibilityFailure,
        detail: nextDetail,
        classification: classifyAntigravityEligibilityError(nextDetail),
      };
    }
    return;
  }
  state.awaitingFailureContinuation = false;

  const userInput = parseNativeUserInput(line, nowMs);
  if (userInput !== undefined) {
    state.inputSequence += 1;
    state.latestInput = {
      sequence: state.inputSequence,
      text: userInput.text,
      ...(userInput.occurredAtMs !== undefined ? { occurredAtMs: userInput.occurredAtMs } : {}),
    };
    state.eligibilityFailure = undefined;
    return;
  }

  if (
    state.inputSequence > 0
    && isNativeCascadeDispatchedLineForLatestInput(line, state, nowMs, expectedConversationId)
  ) {
    state.sentInputSequence = state.inputSequence;
    state.resolvedInputSequence = state.inputSequence;
    state.eligibilityFailure = undefined;
    return;
  }

  if (state.inputSequence > 0 && state.sentInputSequence < state.inputSequence) {
    const failure = parseNativeEligibilityFailure(line, state.inputSequence, nowMs);
    if (failure) {
      // If an earlier input is still unresolved, this refusal can belong to that
      // input even when its timestamp is later than the current input. Without a
      // native turn/request id there is no unique ownership: fail closed rather
      // than assigning it to the current sequence and replaying the wrong turn.
      if (state.inputSequence > 1 && (state.resolvedInputSequence ?? 0) < state.inputSequence - 1) return;
      state.resolvedInputSequence = state.inputSequence;
      state.eligibilityFailure = failure;
      state.awaitingFailureContinuation = true;
    }
  }
}

/** Correlate the latest native `Eligibility check failed` log entry with the
 *  exact worker-written input and sequence boundary. */
export function currentAntigravityNativeEligibilityFailure(
  state: Readonly<AntigravityEligibilityLogState>,
  currentInput?: string,
  minInputSequenceExclusive = 0,
): AntigravityEligibilityLogFailure | undefined {
  const { eligibilityFailure, latestInput, sentInputSequence } = state;
  if (!eligibilityFailure || !latestInput) return undefined;
  if (eligibilityFailure.inputSequence !== latestInput.sequence) return undefined;
  if (latestInput.sequence <= minInputSequenceExclusive) return undefined;
  if (sentInputSequence >= latestInput.sequence) return undefined;
  // glog appends can be observed after a newer HandleUserInput even when the
  // refusal's own timestamp belongs to the previous input. Missing or older
  // timestamps cannot establish current-turn ownership and must fail closed.
  if (latestInput.occurredAtMs === undefined || eligibilityFailure.occurredAtMs === undefined) return undefined;
  if (eligibilityFailure.occurredAtMs < latestInput.occurredAtMs) return undefined;
  if (
    currentInput !== undefined
    && normalizeLineEndings(latestInput.text) !== normalizeLineEndings(currentInput)
  ) {
    return undefined;
  }
  return eligibilityFailure;
}

/** Process-scoped incremental reader for `agy --log-file` eligibility events.
 *  Uses the same inode/size/frontier/mtime rotation guards as
 *  `AntigravityNativeQuotaLog`. */
export class AntigravityNativeEligibilityLog {
  readonly path: string;
  private inode: string | undefined;
  private offset = 0;
  private tail = '';
  private decoder = new StringDecoder('utf8');
  private frontier = Buffer.alloc(0);
  private observedVersion: { mtimeNs: bigint; ctimeNs: bigint } | undefined;
  private state: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };

  constructor(sessionId: string, root?: string) {
    this.path = antigravitySessionLogPath(sessionId, root);
  }

  private restart(inode?: string): void {
    this.inode = inode;
    this.offset = 0;
    this.tail = '';
    this.decoder = new StringDecoder('utf8');
    this.frontier = Buffer.alloc(0);
    this.observedVersion = undefined;
    this.state = { inputSequence: 0, sentInputSequence: 0 };
  }

  reset(): void {
    this.restart();
  }

  private frontierMatches(fd: number): boolean {
    if (this.offset === 0) return this.frontier.length === 0;
    const expected = this.frontier;
    if (expected.length === 0) return false;
    const actual = Buffer.allocUnsafe(expected.length);
    const position = this.offset - expected.length;
    let filled = 0;
    while (filled < expected.length) {
      const n = readSync(fd, actual, filled, expected.length - filled, position + filled);
      if (n <= 0) return false;
      filled += n;
    }
    return actual.equals(expected);
  }

  private rememberFrontier(bytes: Buffer): void {
    if (bytes.length >= NATIVE_LOG_FRONTIER_BYTES) {
      this.frontier = Buffer.from(bytes.subarray(bytes.length - NATIVE_LOG_FRONTIER_BYTES));
      return;
    }
    const combined = Buffer.concat([this.frontier, bytes]);
    this.frontier = combined.length > NATIVE_LOG_FRONTIER_BYTES
      ? Buffer.from(combined.subarray(combined.length - NATIVE_LOG_FRONTIER_BYTES))
      : combined;
  }

  read(nowMs = Date.now(), expectedConversationId?: string): Readonly<AntigravityEligibilityLogState> {
    let fd: number | undefined;
    try {
      fd = openSync(this.path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile()) return this.state;
      const size = Number(stat.size);
      if (!Number.isSafeInteger(size) || size < 0) {
        this.restart(`${stat.dev}:${stat.ino}`);
        return this.state;
      }

      const inode = `${stat.dev}:${stat.ino}`;
      const version = { mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
      const rewrittenWithoutGrowth = size === this.offset && this.offset > 0
        && this.observedVersion !== undefined
        && (version.mtimeNs !== this.observedVersion.mtimeNs
          || version.ctimeNs !== this.observedVersion.ctimeNs);
      if (inode !== this.inode || size < this.offset || rewrittenWithoutGrowth) {
        this.restart(inode);
      } else if (this.offset > 0 && !this.frontierMatches(fd)) {
        this.restart(inode);
      }
      this.observedVersion = version;

      if (size === this.offset) return this.state;

      const chunkBuf = Buffer.allocUnsafe(Math.min(NATIVE_LOG_CHUNK_BYTES, Math.max(1, size - this.offset)));
      while (this.offset < size) {
        const toRead = Math.min(chunkBuf.length, size - this.offset);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, this.offset);
        if (bytesRead <= 0) break;
        const bytes = chunkBuf.subarray(0, bytesRead);
        this.offset += bytesRead;
        this.rememberFrontier(bytes);
        const decoded = this.decoder.write(bytes);
        if (!decoded) continue;
        const lines = (this.tail + decoded).split('\n');
        this.tail = lines.pop() ?? '';
        for (const line of lines) {
          ingestAntigravityEligibilityLogLine(this.state, line, nowMs, expectedConversationId);
        }
      }
    } catch {
      // Log file may not exist yet or may be mid-rotation.
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
    return this.state;
  }
}

export interface AntigravityEligibilityArmedWrite<TItem = unknown> {
  readonly item: TItem;
  readonly turnId?: string;
  /** Original logical turn ID across daemon-minted `agy-elig-*` retries so the
   *  per-turn restart cap holds across fresh SessionContract turn IDs. */
  readonly originTurnId?: string;
  readonly bridgeTurnId?: string;
  readonly dispatchAttempt?: number;
  readonly submittedContent: string;
  readonly cliSpawnGeneration: number;
  readonly webSubmitGen: number;
  readonly rawGen: number;
  readonly interruptGen: number;
  /** Monotonic native log `inputSequence` sampled right before this write. */
  readonly preWriteInputSeq: number;
  readonly writeStartedAtMs: number;
  readonly noReplay: boolean;
  readonly durable: boolean;
  readonly hasQueuedActivationToken: boolean;
}

export interface AntigravityEligibilityEvaluationInput {
  readonly cliSpawnGeneration: number;
  readonly webSubmitGen: number;
  readonly rawGen: number;
  readonly interruptGen: number;
  /** True while `flushPending` / `cliSubmissionInFlight` is still awaiting `writeInput`. */
  readonly submissionInFlight: boolean;
  readonly cliRestartInProgress: boolean;
  readonly closeRequested: boolean;
  readonly fatalWorkerErrorPending: boolean;
  /** True only for local, botmux-owned, non-adopt, non-shared-server terminal sessions. */
  readonly autoRestartEligible: boolean;
  /** True when the session has unsettled queued-activation receipts that must not be restarted mid-flight. */
  readonly hasUnsettledQueuedActivation?: boolean;
  /** True when transcript/bridge already proves this turn started or produced output. */
  readonly transcriptStarted: boolean;
  /** True when a same-turn `botmux send` marker already proved delivery. */
  readonly hasFinalSendEvidence: boolean;
  readonly logState?: Readonly<AntigravityEligibilityLogState>;
  readonly nowMs?: number;
}

export type AntigravityEligibilityDecision<TItem = unknown> =
  | { readonly action: 'none' }
  | {
      readonly action: 'request_recovery';
      readonly source: 'native_log';
      readonly category: AntigravityEligibilityErrorCategory;
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly delayMs: number;
      readonly replayEligible: boolean;
      readonly item: TItem;
      readonly turnId?: string;
      readonly originTurnId?: string;
      readonly bridgeTurnId?: string;
      readonly dispatchAttempt?: number;
      readonly noReplay: boolean;
      readonly durable: boolean;
    }
  | {
      readonly action: 'terminal_failure';
      readonly source: 'native_log';
      readonly reason: 'non_transient' | 'budget_exhausted' | 'restart_ineligible' | 'activation_unsettled';
      readonly category: AntigravityEligibilityErrorCategory;
      readonly attemptsUsed: number;
      readonly item: TItem;
      readonly turnId?: string;
      readonly originTurnId?: string;
      readonly bridgeTurnId?: string;
      readonly dispatchAttempt?: number;
      readonly noReplay: boolean;
      readonly durable: boolean;
      readonly alreadyNotified: boolean;
    };

export interface AntigravityEligibilityRecoveryOptions {
  readonly maxRestartsPerTurn?: number;
  readonly maxRestartsPerWindow?: number;
  readonly restartWindowMs?: number;
  readonly backoffMs?: readonly number[];
  readonly now?: () => number;
}

interface InternalArmedWrite<TItem> extends AntigravityEligibilityArmedWrite<TItem> {
  /** Worker-lifetime unique identity for turn-less writes; content alone is not one. */
  writeSequence: number;
  turnStarted: boolean;
}

function logicalTurnKey(write: {
  originTurnId?: string;
  turnId?: string;
  dispatchAttempt?: number;
  writeSequence?: number;
  submittedContent: string;
}): string {
  const baseTurnId = write.originTurnId ?? write.turnId;
  if (baseTurnId) {
    return write.dispatchAttempt !== undefined
      ? `${baseTurnId}#${write.dispatchAttempt}`
      : baseTurnId;
  }
  const digest = createHash('sha256')
    .update(normalizeLineEndings(write.submittedContent), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `content:${digest}#${write.writeSequence ?? 0}`;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_TRACKED_TURN_KEYS): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function addBoundedSet<T>(set: Set<T>, value: T, limit = MAX_TRACKED_TURN_KEYS): void {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

/** Pure, deterministic worker-side state machine governing Antigravity sticky
 *  `Eligibility Check` failure detection, freshness validation, and bounded
 *  per-turn / sliding-window recovery budgeting. */
export class AntigravityEligibilityRecoveryController<TItem = unknown> {
  private readonly maxRestartsPerTurn: number;
  private readonly maxRestartsPerWindow: number;
  private readonly restartWindowMs: number;
  private readonly backoffMs: readonly number[];
  private readonly now: () => number;

  private armedWrite: InternalArmedWrite<TItem> | undefined;
  private awaitingDaemonRestartUntilMs: number | undefined;
  private awaitingDaemonRestartTurn: { readonly turnId?: string; readonly originTurnId?: string } | undefined;
  private readonly attemptsByTurnKey = new Map<string, number>();
  private readonly notifiedTurnKeys = new Set<string>();
  private nextWriteSequence = 1;
  private windowRestartTimestamps: number[] = [];

  constructor(opts: AntigravityEligibilityRecoveryOptions = {}) {
    this.maxRestartsPerTurn = opts.maxRestartsPerTurn ?? MAX_ANTIGRAVITY_ELIGIBILITY_RESTARTS_PER_TURN;
    this.maxRestartsPerWindow = opts.maxRestartsPerWindow ?? MAX_ANTIGRAVITY_ELIGIBILITY_RESTARTS_PER_WINDOW;
    this.restartWindowMs = opts.restartWindowMs ?? ANTIGRAVITY_ELIGIBILITY_RESTART_WINDOW_MS;
    this.backoffMs = opts.backoffMs ?? ANTIGRAVITY_ELIGIBILITY_RESTART_BACKOFF_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  armWrite(write: AntigravityEligibilityArmedWrite<TItem>): void {
    this.awaitingDaemonRestartUntilMs = undefined;
    this.awaitingDaemonRestartTurn = undefined;
    this.armedWrite = {
      ...write,
      writeSequence: this.nextWriteSequence++,
      turnStarted: false,
    };
  }

  noteTurnStarted(turnId?: string): void {
    const armed = this.armedWrite;
    if (!armed) return;
    if (turnId !== undefined && armed.turnId !== undefined && armed.turnId !== turnId) return;
    armed.turnStarted = true;
    this.armedWrite = undefined;
  }

  armedTurnIdentity(): {
    readonly turnId?: string;
    readonly originTurnId?: string;
    readonly bridgeTurnId?: string;
    readonly dispatchAttempt?: number;
  } | undefined {
    const armed = this.armedWrite;
    if (!armed) return undefined;
    return {
      turnId: armed.turnId,
      originTurnId: armed.originTurnId,
      bridgeTurnId: armed.bridgeTurnId,
      dispatchAttempt: armed.dispatchAttempt,
    };
  }

  clearArmedWrite(): void {
    this.armedWrite = undefined;
  }

  markAwaitingDaemonRestart(
    delayMs = 2_000,
    turn?: { readonly turnId?: string; readonly originTurnId?: string },
    nowMs = this.now(),
  ): void {
    this.awaitingDaemonRestartUntilMs = nowMs + Math.max(0, delayMs) + AWAITING_DAEMON_RESTART_HOLD_BUFFER_MS;
    this.awaitingDaemonRestartTurn = turn;
  }

  awaitingDaemonRestartTurnIdentity(
    nowMs = this.now(),
  ): { readonly turnId?: string; readonly originTurnId?: string } | undefined {
    if (!this.isAwaitingDaemonRestart(nowMs)) return undefined;
    return this.awaitingDaemonRestartTurn;
  }

  isAwaitingDaemonRestart(nowMs = this.now()): boolean {
    if (this.awaitingDaemonRestartUntilMs === undefined) return false;
    if (nowMs >= this.awaitingDaemonRestartUntilMs) {
      this.awaitingDaemonRestartUntilMs = undefined;
      this.awaitingDaemonRestartTurn = undefined;
      return false;
    }
    return true;
  }

  clearAwaitingDaemonRestart(): void {
    this.awaitingDaemonRestartUntilMs = undefined;
    this.awaitingDaemonRestartTurn = undefined;
  }

  /** Reset per-process tracking on CLI teardown/respawn while preserving
   *  per-turn and sliding-window restart budgets so crash-loop caps survive
   *  across restarts. */
  onProcessReset(): void {
    this.armedWrite = undefined;
    this.awaitingDaemonRestartUntilMs = undefined;
    this.awaitingDaemonRestartTurn = undefined;
  }

  /** Full teardown on worker shutdown. */
  dispose(): void {
    this.armedWrite = undefined;
    this.awaitingDaemonRestartUntilMs = undefined;
    this.awaitingDaemonRestartTurn = undefined;
    this.attemptsByTurnKey.clear();
    this.notifiedTurnKeys.clear();
    this.windowRestartTimestamps = [];
  }

  evaluate(obs: AntigravityEligibilityEvaluationInput): AntigravityEligibilityDecision<TItem> {
    const armed = this.armedWrite;
    if (!armed) return { action: 'none' };
    if (this.isAwaitingDaemonRestart(obs.nowMs ?? this.now())) return { action: 'none' };
    // Never race an in-flight adapter write (`waitForHistoryAppend`): wait
    // until `writeInput` settles before inspecting post-submit evidence.
    if (obs.submissionInFlight) return { action: 'none' };
    if (obs.cliRestartInProgress || obs.closeRequested || obs.fatalWorkerErrorPending) {
      return { action: 'none' };
    }
    // Any spawn replacement, Web terminal submit, raw input, or user interrupt
    // invalidates ownership of this armed write (fail closed).
    if (
      obs.cliSpawnGeneration !== armed.cliSpawnGeneration
      || obs.webSubmitGen !== armed.webSubmitGen
      || obs.rawGen !== armed.rawGen
      || obs.interruptGen !== armed.interruptGen
    ) {
      this.armedWrite = undefined;
      return { action: 'none' };
    }
    if (armed.turnStarted || obs.transcriptStarted || obs.hasFinalSendEvidence) {
      this.armedWrite = undefined;
      return { action: 'none' };
    }

    const normalizedSubmitted = normalizeLineEndings(armed.submittedContent);
    const logState = obs.logState;
    const logInputMatched = Boolean(
      logState?.latestInput
      && logState.latestInput.sequence > armed.preWriteInputSeq
      && normalizeLineEndings(logState.latestInput.text) === normalizedSubmitted,
    );
    // If native log already observed cascade dispatch for this exact input,
    // Eligibility Check definitely passed — never misclassify it.
    if (logInputMatched && logState!.sentInputSequence >= logState!.latestInput!.sequence) {
      this.armedWrite = undefined;
      return { action: 'none' };
    }

    const logFailure = logState
      ? currentAntigravityNativeEligibilityFailure(logState, armed.submittedContent, armed.preWriteInputSeq)
      : undefined;
    // A screen banner can be stale from an earlier turn, and input/history proof
    // cannot establish that the banner belongs to this write. Automatic failure
    // or recovery therefore requires the native refusal tied to this exact input
    // sequence; screen-only evidence never settles or replays a user turn.
    if (!logFailure) return { action: 'none' };
    const classification = logFailure.classification;

    const turnKey = logicalTurnKey(armed);
    const originTurnId = armed.originTurnId ?? armed.turnId;
    const attemptsUsed = this.attemptsByTurnKey.get(turnKey) ?? 0;
    const nowMs = obs.nowMs ?? this.now();
    this.windowRestartTimestamps = this.windowRestartTimestamps.filter(
      ts => nowMs - ts < this.restartWindowMs,
    );

    // Clear the armed write immediately before returning an action so overlapping
    // observers (e.g. prompt_ready + pre-start expiry) can never fire twice.
    this.armedWrite = undefined;

    if (!classification.transient) {
      const alreadyNotified = this.notifiedTurnKeys.has(turnKey);
      addBoundedSet(this.notifiedTurnKeys, turnKey);
      return {
        action: 'terminal_failure',
        source: 'native_log',
        reason: 'non_transient',
        category: classification.category,
        attemptsUsed,
        item: armed.item,
        turnId: armed.turnId,
        originTurnId,
        bridgeTurnId: armed.bridgeTurnId,
        dispatchAttempt: armed.dispatchAttempt,
        noReplay: armed.noReplay,
        durable: armed.durable,
        alreadyNotified,
      };
    }

    if (!obs.autoRestartEligible) {
      const alreadyNotified = this.notifiedTurnKeys.has(turnKey);
      addBoundedSet(this.notifiedTurnKeys, turnKey);
      return {
        action: 'terminal_failure',
        source: 'native_log',
        reason: 'restart_ineligible',
        category: classification.category,
        attemptsUsed,
        item: armed.item,
        turnId: armed.turnId,
        originTurnId,
        bridgeTurnId: armed.bridgeTurnId,
        dispatchAttempt: armed.dispatchAttempt,
        noReplay: armed.noReplay,
        durable: armed.durable,
        alreadyNotified,
      };
    }

    if (armed.hasQueuedActivationToken || obs.hasUnsettledQueuedActivation) {
      const alreadyNotified = this.notifiedTurnKeys.has(turnKey);
      addBoundedSet(this.notifiedTurnKeys, turnKey);
      return {
        action: 'terminal_failure',
        source: 'native_log',
        reason: 'activation_unsettled',
        category: classification.category,
        attemptsUsed,
        item: armed.item,
        turnId: armed.turnId,
        originTurnId,
        bridgeTurnId: armed.bridgeTurnId,
        dispatchAttempt: armed.dispatchAttempt,
        noReplay: armed.noReplay,
        durable: armed.durable,
        alreadyNotified,
      };
    }

    if (
      attemptsUsed >= this.maxRestartsPerTurn
      || this.windowRestartTimestamps.length >= this.maxRestartsPerWindow
    ) {
      const alreadyNotified = this.notifiedTurnKeys.has(turnKey);
      addBoundedSet(this.notifiedTurnKeys, turnKey);
      return {
        action: 'terminal_failure',
        source: 'native_log',
        reason: 'budget_exhausted',
        category: classification.category,
        attemptsUsed,
        item: armed.item,
        turnId: armed.turnId,
        originTurnId,
        bridgeTurnId: armed.bridgeTurnId,
        dispatchAttempt: armed.dispatchAttempt,
        noReplay: armed.noReplay,
        durable: armed.durable,
        alreadyNotified,
      };
    }

    const nextAttempt = attemptsUsed + 1;
    setBoundedMap(this.attemptsByTurnKey, turnKey, nextAttempt);
    this.windowRestartTimestamps.push(nowMs);
    const delayMs = this.backoffMs[Math.min(nextAttempt - 1, this.backoffMs.length - 1)] ?? 2_000;

    return {
      action: 'request_recovery',
      source: 'native_log',
      category: classification.category,
      attempt: nextAttempt,
      maxAttempts: this.maxRestartsPerTurn,
      delayMs,
      replayEligible: !armed.noReplay && !armed.durable && Boolean(armed.turnId),
      item: armed.item,
      turnId: armed.turnId,
      originTurnId,
      bridgeTurnId: armed.bridgeTurnId,
      dispatchAttempt: armed.dispatchAttempt,
      noReplay: armed.noReplay,
      durable: armed.durable,
    };
  }
}

export type AntigravityEligibilityRestartSettlement =
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'aborted'
  | 'cancelled'
  | 'in_progress';

export interface AntigravityEligibilityDaemonRecoveryRequest<TPayload = unknown> {
  readonly turnId?: string;
  readonly originTurnId?: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly replayEligible: boolean;
  readonly replayPayload?: TPayload;
  readonly startedAtLastMessageAt: number;
}

export type AntigravityEligibilityRecoveryCancelReason =
  | 'authoritative_evidence'
  | 'superseded'
  | 'unavailable'
  | 'teardown';

export interface AntigravityEligibilityDaemonRecoveryCallbacks<TPayload = unknown> {
  readonly isStillOwned: () => boolean;
  readonly hasManualIntervention: (startedAtLastMessageAt: number, capturedTurnId?: string) => boolean;
  /** Current or logical-origin turn has native start, final or terminal evidence.
   *  The recovery's own `antigravity_eligibility_failed` terminal is excluded by
   *  the caller. Checked at admission, before restart, and again before replay. */
  readonly hasOriginalTurnEvidence?: (turnId?: string, originTurnId?: string) => boolean;
  readonly canStartRestart: () => boolean;
  readonly requestRestart: (
    onSettled: (status: AntigravityEligibilityRestartSettlement) => void,
  ) => { readonly started: boolean; readonly attemptId?: string };
  readonly replayTurn: (payload: TPayload, originTurnId: string) => { readonly accepted: boolean };
  readonly notifyFallbackFailure: (info: {
    readonly turnId?: string;
    readonly attempts: number;
    readonly reason: 'restart_ineligible' | 'exhausted';
  }) => void;
  /** Exact terminal cancellation boundary. Evidence and normal session close do
   *  not compensate; superseded/unavailable must settle the captured turn. */
  readonly onCancelled?: (info: {
    readonly reason: AntigravityEligibilityRecoveryCancelReason;
    readonly turnId?: string;
    readonly originTurnId?: string;
  }) => void;
}

export interface AntigravityEligibilityDaemonRecoveryOptions<TTimer = ReturnType<typeof setTimeout>> {
  readonly setTimeoutFn?: (fn: () => void, ms: number) => TTimer;
  readonly clearTimeoutFn?: (timer: TTimer) => void;
}

interface ActiveDaemonRecovery<TPayload, TTimer> {
  readonly token: number;
  readonly turnId?: string;
  readonly originTurnId?: string;
  readonly attempt: number;
  readonly replayEligible: boolean;
  readonly replayPayload?: TPayload;
  readonly startedAtLastMessageAt: number;
  timer?: TTimer;
  restartAttemptId?: string;
  readonly onCancelled?: (reason: AntigravityEligibilityRecoveryCancelReason) => void;
  cancelled: boolean;
}

/** Pure, clock/timer-injectable daemon orchestrator for Antigravity
 *  Eligibility Check recovery. Runs backoff -> `RestartCoordinator` single-
 *  session restart -> fresh-`turnId` replay (native to SessionContract v2),
 *  cancelling deterministically on any manual intervention or teardown. */
export class AntigravityEligibilityDaemonRecovery<
  TPayload = unknown,
  TTimer = ReturnType<typeof setTimeout>,
> {
  private readonly setTimeoutFn: (fn: () => void, ms: number) => TTimer;
  private readonly clearTimeoutFn: (timer: TTimer) => void;
  private nextToken = 1;
  private active: ActiveDaemonRecovery<TPayload, TTimer> | undefined;

  constructor(opts: AntigravityEligibilityDaemonRecoveryOptions<TTimer> = {}) {
    this.setTimeoutFn = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms) as unknown as TTimer);
    this.clearTimeoutFn = opts.clearTimeoutFn ?? (timer => clearTimeout(timer as unknown as ReturnType<typeof setTimeout>));
  }

  isActive(): boolean {
    return this.active !== undefined && !this.active.cancelled;
  }

  activeTurnId(): string | undefined {
    return this.active && !this.active.cancelled ? this.active.turnId : undefined;
  }

  /** Schedule a bounded backoff + single-session restart + optional fresh-turn
   *  replay. Returns false when refused synchronously (already active or
   *  restart ineligible), invoking `notifyFallbackFailure` when a replayable
   *  turn would otherwise be left without a user-visible explanation. */
  schedule(
    req: AntigravityEligibilityDaemonRecoveryRequest<TPayload>,
    cb: AntigravityEligibilityDaemonRecoveryCallbacks<TPayload>,
  ): boolean {
    // Ownership and authoritative completion outrank every refusal/compensation
    // path. A late recovery for an already settled turn must be a clean no-op,
    // even when another recovery currently owns the single restart slot.
    if (!cb.isStillOwned()) return false;
    if (req.turnId && cb.hasOriginalTurnEvidence?.(req.turnId, req.originTurnId ?? req.turnId)) return false;
    if (this.active && !this.active.cancelled) {
      const sameLogicalTurn = this.active.originTurnId === (req.originTurnId ?? req.turnId);
      // A repeated observation of the same logical turn is already covered by
      // the active episode. A different turn refused here still needs its own
      // compensation; silently returning false would drop it after supersession.
      if (!sameLogicalTurn && req.turnId) {
        cb.notifyFallbackFailure({
          turnId: req.turnId,
          attempts: Math.max(0, req.attempt - 1),
          reason: 'restart_ineligible',
        });
      }
      return false;
    }
    if (!cb.canStartRestart()) {
      if (req.turnId) {
        cb.notifyFallbackFailure({
          turnId: req.turnId,
          attempts: Math.max(0, req.attempt - 1),
          reason: 'restart_ineligible',
        });
      }
      return false;
    }

    const token = this.nextToken++;
    const state: ActiveDaemonRecovery<TPayload, TTimer> = {
      token,
      turnId: req.turnId,
      originTurnId: req.originTurnId ?? req.turnId,
      attempt: req.attempt,
      replayEligible: req.replayEligible && req.replayPayload !== undefined && Boolean(req.originTurnId ?? req.turnId),
      replayPayload: req.replayPayload,
      startedAtLastMessageAt: req.startedAtLastMessageAt,
      onCancelled: reason => cb.onCancelled?.({
        reason,
        turnId: req.turnId,
        originTurnId: req.originTurnId ?? req.turnId,
      }),
      cancelled: false,
    };
    this.active = state;
    const hasEvidence = (): boolean => cb.hasOriginalTurnEvidence?.(state.turnId, state.originTurnId) === true;

    const delay = Math.max(0, req.delayMs);
    const timer = this.setTimeoutFn(() => {
      if (this.active !== state || state.cancelled) return;
      state.timer = undefined;

      if (!cb.isStillOwned()) {
        this.clearIfCurrent(state);
        return;
      }
      if (hasEvidence()) {
        this.cancelState(state, 'authoritative_evidence');
        return;
      }
      if (cb.hasManualIntervention(state.startedAtLastMessageAt, state.turnId)) {
        this.cancelState(state, 'superseded');
        return;
      }
      if (!cb.canStartRestart()) {
        this.clearIfCurrent(state);
        if (state.turnId) {
          cb.notifyFallbackFailure({
            turnId: state.turnId,
            attempts: Math.max(0, state.attempt - 1),
            reason: 'restart_ineligible',
          });
        }
        return;
      }

      const started = cb.requestRestart(status => {
        if (status === 'in_progress') return;
        if (this.active !== state) return;
        if (!cb.isStillOwned()) {
          this.clearIfCurrent(state);
          return;
        }
        if (hasEvidence()) {
          this.cancelState(state, 'authoritative_evidence');
          return;
        }
        if (cb.hasManualIntervention(state.startedAtLastMessageAt, state.turnId)) {
          this.cancelState(state, 'superseded');
          return;
        }
        this.clearIfCurrent(state);
        if (status !== 'succeeded') {
          if (state.turnId) {
            cb.notifyFallbackFailure({
              turnId: state.turnId,
              attempts: state.attempt,
              reason: 'exhausted',
            });
          }
          return;
        }
        if (state.replayEligible && state.replayPayload !== undefined && state.originTurnId) {
          // The settlement callback already checked once; keep a distinct final
          // fence at the actual replay call so no later evidence can cross it.
          if (hasEvidence()) {
            this.cancelState(state, 'authoritative_evidence');
            return;
          }
          const replayed = cb.replayTurn(state.replayPayload, state.originTurnId);
          if (!replayed.accepted) {
            cb.notifyFallbackFailure({
              turnId: state.turnId,
              attempts: state.attempt,
              reason: 'exhausted',
            });
          }
        }
      });

      if (!started.started) {
        const stillActive = this.active === state;
        this.clearIfCurrent(state);
        if (stillActive && state.turnId) {
          cb.notifyFallbackFailure({
            turnId: state.turnId,
            attempts: Math.max(0, state.attempt - 1),
            reason: 'exhausted',
          });
        }
        return;
      }
      state.restartAttemptId = started.attemptId;
    }, delay);

    if (timer && typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
      (timer as unknown as { unref: () => void }).unref();
    }
    state.timer = timer;
    return true;
  }

  /** Cancel any pending backoff timer or suppress replay of an in-flight
   *  recovery restart. The reason determines whether the caller compensates the
   *  captured turn; authoritative evidence never becomes a failure notice. */
  cancel(reason: AntigravityEligibilityRecoveryCancelReason = 'superseded'): boolean {
    const state = this.active;
    if (!state) return false;
    return this.cancelState(state, reason);
  }

  /** Cancel only when the active recovery matches `turnId` (either its current
   *  turn ID or its logical origin turn ID). */
  cancelIfMatchingTurn(
    turnId: string,
    reason: AntigravityEligibilityRecoveryCancelReason = 'superseded',
  ): boolean {
    const state = this.active;
    if (!state || state.cancelled) return false;
    if (state.turnId !== turnId && state.originTurnId !== turnId) return false;
    return this.cancelState(state, reason);
  }

  private cancelState(
    state: ActiveDaemonRecovery<TPayload, TTimer>,
    reason: AntigravityEligibilityRecoveryCancelReason,
  ): boolean {
    if (state.cancelled) return false;
    state.cancelled = true;
    if (state.timer !== undefined) {
      this.clearTimeoutFn(state.timer);
      state.timer = undefined;
    }
    if (this.active === state) this.active = undefined;
    state.onCancelled?.(reason);
    return true;
  }

  private clearIfCurrent(state: ActiveDaemonRecovery<TPayload, TTimer>): void {
    if (this.active === state) {
      this.active = undefined;
    }
  }
}
