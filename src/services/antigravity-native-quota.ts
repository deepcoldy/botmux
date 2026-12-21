import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { antigravitySessionLogPath } from './antigravity-session-fork.js';

const NATIVE_LOG_CHUNK_BYTES = 256 * 1024;
const NATIVE_LOG_FRONTIER_BYTES = 64 * 1024;
const USER_INPUT_FILE_MARKER = 'input_loop.go:';
const USER_INPUT_CALL_MARKER = 'HandleUserInput called with text: ';
const HTTP_HELPERS_FILE_MARKER = 'http_helpers.go:';
const STREAM_GENERATE_MARKER = 'streamGenerateContent';
const RESPONSE_ID_MARKER = 'ResponseID:';
const EXECUTOR_ERROR_MARKER = 'agent executor error:';
const TRANSPORT_EXHAUSTED_MARKER = 'transport error (ResourceExhausted, HTTP 429)';
const RESOURCE_EXHAUSTED_CODE_MARKER = 'RESOURCE_EXHAUSTED (code 429)';
// Match Antigravity's native quota exhaustion messages (e.g. `Individual quota
// reached.` and `Third-party quota reached.`) while rejecting generic 429
// transport errors such as `Resource has been exhausted (e.g. check quota).`.
const QUOTA_TEXT_RE = /\b(?:[A-Za-z][A-Za-z0-9-]*[ \t]+)?quota[ \t]+(?:reached|exceeded)\./i;
const RATE_LIMIT_429_RE = /\b(?:ResourceExhausted|RESOURCE_EXHAUSTED|HTTP\s*429|code\s*429)\b/i;
const CANCELED_ERROR_RE = /\b(?:context canceled|cancell?ed by user)\b|transport error \(\s*Cancell?ed\b|\bCANCELL?ED\s*\(code\s*\d+\)/i;
const UNAUTHENTICATED_ERROR_RE = /\b(?:Unauthenticated|UNAUTHENTICATED|HTTP\s*401|code\s*401)\b|not logged into Antigravity/i;
const PERMISSION_DENIED_ERROR_RE = /\b(?:PermissionDenied|PERMISSION_DENIED|HTTP\s*403|code\s*403)\b/i;
const INVALID_ARGUMENT_ERROR_RE = /\b(?:InvalidArgument|INVALID_ARGUMENT|FailedPrecondition|FAILED_PRECONDITION|HTTP\s*400|code\s*400)\b/i;
const UNEXPECTED_EOF_ERROR_RE = /\b(?:unexpected EOF|EOF|connection reset|broken pipe|stream closed|RST_STREAM|ECONNRESET|ETIMEDOUT)\b/i;
const TRANSIENT_SERVER_ERROR_RE = /\b(?:NotFound|NOT_FOUND|HTTP\s*404|code\s*404|HTTP\s*5\d\d|code\s*5\d\d|HTTP\s*(?:408|425)|code\s*(?:408|425))\b|Requested entity was not found|transport error \(\s*(?:Internal|Unavailable|DeadlineExceeded|Aborted|Unknown)\b|\b(?:INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED|ABORTED)\s*\(code\s*\d+\)/i;
const OTHER_4XX_ERROR_RE = /\b(?:HTTP|code)\s*4\d\d\b/i;
const GENERIC_TRANSPORT_ERROR_RE = /\btransport error \(/i;
const MAX_EXECUTOR_ERROR_SUMMARY_CHARS = 240;
const GLOG_TIMESTAMP_RE = /^([A-Z](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d+))/;

export type AntigravityNativeExecutorErrorCode =
  | 'provider_server_error'
  | 'provider_unexpected_eof'
  | 'provider_authentication_failed'
  | 'provider_permission_denied'
  | 'provider_invalid_request';

export const ANTIGRAVITY_PROVIDER_ERROR_CODES: readonly AntigravityNativeExecutorErrorCode[] = [
  'provider_server_error',
  'provider_unexpected_eof',
  'provider_authentication_failed',
  'provider_permission_denied',
  'provider_invalid_request',
];

const ANTIGRAVITY_PROVIDER_ERROR_CODE_SET: ReadonlySet<string> = new Set(ANTIGRAVITY_PROVIDER_ERROR_CODES);

/** Whether `code` belongs to the closed set of Antigravity provider error codes
 *  owned by Antigravity's `ordinaryTurnRecovery` (`providerRecovery`). */
export function isAntigravityProviderErrorCode(
  code: string | undefined,
): code is AntigravityNativeExecutorErrorCode {
  return code !== undefined && ANTIGRAVITY_PROVIDER_ERROR_CODE_SET.has(code);
}

export interface AntigravityNativeExecutorError {
  readonly nativeEpisodeKey: `log:${string}`;
  readonly errorCode: AntigravityNativeExecutorErrorCode;
  readonly retryable: boolean;
  readonly summary: string;
  /** Monotonic `HandleUserInput` sequence number observed before this error. */
  readonly inputSequence: number;
  /** Epoch milliseconds parsed from the glog timestamp (local time, closest year). */
  readonly occurredAtMs?: number;
  /** Most recent successful `streamGenerateContent` response timestamp before
   *  this failure, used to anchor the provider recovery prompt-cache window. */
  readonly lastSuccessAtMs?: number;
}

export interface AntigravityNativeQuotaRefusal {
  readonly nativeEpisodeKey: `log:${string}`;
  /** Substring starting at the matched quota exhaustion sentence (e.g.
   *  `Individual quota reached.` or `Third-party quota reached.`) for
   *  reset-duration parsing. */
  readonly text: string;
  /** Monotonic `HandleUserInput` sequence number observed before this refusal. */
  readonly inputSequence: number;
  /** Epoch milliseconds parsed from the glog timestamp (local time, closest year). */
  readonly refusalAtMs?: number;
}

export interface AntigravityNativeLogState {
  inputSequence: number;
  latestInput?: { readonly sequence: number; readonly text: string };
  quota?: AntigravityNativeQuotaRefusal;
  executorError?: AntigravityNativeExecutorError;
  lastModelResponseAtMs?: number;
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function parseNativeUserInput(line: string): string | undefined {
  if (!line.includes(USER_INPUT_FILE_MARKER)) return undefined;
  const idx = line.indexOf(USER_INPUT_CALL_MARKER);
  if (idx < 0) return undefined;
  const rawJson = line.slice(idx + USER_INPUT_CALL_MARKER.length).trim();
  if (!rawJson.startsWith('"')) return undefined;
  try {
    const parsed = JSON.parse(rawJson);
    return typeof parsed === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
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

function parseNativeQuotaRefusal(
  line: string,
  inputSequence: number,
  nowMs = Date.now(),
): AntigravityNativeQuotaRefusal | undefined {
  const transportIdx = line.indexOf(TRANSPORT_EXHAUSTED_MARKER);
  if (
    !line.includes(EXECUTOR_ERROR_MARKER)
    || transportIdx < 0
    || !line.includes(RESOURCE_EXHAUSTED_CODE_MARKER)
  ) {
    return undefined;
  }
  // Match anywhere on the line, independent of the wrapping order of the
  // transport/RESOURCE_EXHAUSTED fragments: agy's error chain may place the
  // quota sentence before or after the `transport error ...` prefix. The three
  // structural guards above already confine this to a genuine executor 429.
  const quotaMatch = QUOTA_TEXT_RE.exec(line);
  if (!quotaMatch) return undefined;
  const quotaIdx = quotaMatch.index;
  const tsMatch = GLOG_TIMESTAMP_RE.exec(line);
  if (!tsMatch) return undefined;
  const refusalAtMs = parseGlogTimestampMs(tsMatch, nowMs);
  return {
    nativeEpisodeKey: `log:${tsMatch[1]!}`,
    text: line.slice(quotaIdx).trim(),
    inputSequence,
    ...(refusalAtMs !== undefined ? { refusalAtMs } : {}),
  };
}

/** Classify a non-quota `agent executor error:` payload into botmux's closed
 *  provider error codes and retryability. Returns `undefined` for quota/429
 *  refusals (owned by the quota state machine), user cancellations, and
 *  unrelated local errors without transport/HTTP signatures. */
export function classifyAntigravityExecutorError(
  detail: string,
): { readonly errorCode: AntigravityNativeExecutorErrorCode; readonly retryable: boolean } | undefined {
  if (!detail) return undefined;
  // Quota / 429 paths stay owned by Antigravity's quota rotation & cooldown state machine.
  if (RATE_LIMIT_429_RE.test(detail) || QUOTA_TEXT_RE.test(detail)) return undefined;
  // User Esc / stop cancellation must never trigger automatic provider retry.
  if (CANCELED_ERROR_RE.test(detail)) return undefined;
  if (UNAUTHENTICATED_ERROR_RE.test(detail)) {
    return { errorCode: 'provider_authentication_failed', retryable: false };
  }
  if (PERMISSION_DENIED_ERROR_RE.test(detail)) {
    return { errorCode: 'provider_permission_denied', retryable: false };
  }
  if (INVALID_ARGUMENT_ERROR_RE.test(detail)) {
    return { errorCode: 'provider_invalid_request', retryable: false };
  }
  if (UNEXPECTED_EOF_ERROR_RE.test(detail)) {
    return { errorCode: 'provider_unexpected_eof', retryable: true };
  }
  if (TRANSIENT_SERVER_ERROR_RE.test(detail)) {
    return { errorCode: 'provider_server_error', retryable: true };
  }
  if (OTHER_4XX_ERROR_RE.test(detail)) {
    return { errorCode: 'provider_invalid_request', retryable: false };
  }
  if (GENERIC_TRANSPORT_ERROR_RE.test(detail)) {
    return { errorCode: 'provider_server_error', retryable: true };
  }
  return undefined;
}

function summarizeExecutorErrorDetail(detail: string): string {
  const compact = detail.replace(/\s+/g, ' ').trim();
  if (compact.length <= MAX_EXECUTOR_ERROR_SUMMARY_CHARS) return compact;
  return `${compact.slice(0, MAX_EXECUTOR_ERROR_SUMMARY_CHARS - 1)}…`;
}

function parseNativeExecutorError(
  line: string,
  inputSequence: number,
  lastModelResponseAtMs: number | undefined,
  nowMs = Date.now(),
): AntigravityNativeExecutorError | undefined {
  if (inputSequence <= 0) return undefined;
  const markerIdx = line.indexOf(EXECUTOR_ERROR_MARKER);
  if (markerIdx < 0) return undefined;
  const detail = line.slice(markerIdx + EXECUTOR_ERROR_MARKER.length).trim();
  const classified = classifyAntigravityExecutorError(detail);
  if (!classified) return undefined;
  const tsMatch = GLOG_TIMESTAMP_RE.exec(line);
  if (!tsMatch) return undefined;
  const occurredAtMs = parseGlogTimestampMs(tsMatch, nowMs);
  return {
    nativeEpisodeKey: `log:${tsMatch[1]!}`,
    errorCode: classified.errorCode,
    retryable: classified.retryable,
    summary: summarizeExecutorErrorDetail(detail),
    inputSequence,
    ...(occurredAtMs !== undefined ? { occurredAtMs } : {}),
    ...(lastModelResponseAtMs !== undefined ? { lastSuccessAtMs: lastModelResponseAtMs } : {}),
  };
}

function parseNativeModelResponseAtMs(line: string, nowMs = Date.now()): number | undefined {
  if (
    !line.includes(HTTP_HELPERS_FILE_MARKER)
    || !line.includes(STREAM_GENERATE_MARKER)
    || !line.includes(RESPONSE_ID_MARKER)
  ) {
    return undefined;
  }
  const tsMatch = GLOG_TIMESTAMP_RE.exec(line);
  return tsMatch ? parseGlogTimestampMs(tsMatch, nowMs) : undefined;
}

/** Pure line reducer for `agy --log-file` glog lines. */
export function ingestAntigravityNativeLogLine(
  state: AntigravityNativeLogState,
  rawLine: string,
  nowMs = Date.now(),
): void {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (!line) return;

  const userInput = parseNativeUserInput(line);
  if (userInput !== undefined) {
    state.inputSequence += 1;
    state.latestInput = { sequence: state.inputSequence, text: userInput };
    state.quota = undefined;
    state.executorError = undefined;
    return;
  }

  const responseAtMs = parseNativeModelResponseAtMs(line, nowMs);
  if (responseAtMs !== undefined) {
    state.lastModelResponseAtMs = responseAtMs;
    // A subsequent model stream response proves an earlier executor error on
    // this input was internally retried/recovered by agy.
    state.executorError = undefined;
    return;
  }

  const quota = parseNativeQuotaRefusal(line, state.inputSequence, nowMs);
  if (quota) {
    state.quota = quota;
    state.executorError = undefined;
    return;
  }

  const executorError = parseNativeExecutorError(
    line,
    state.inputSequence,
    state.lastModelResponseAtMs,
    nowMs,
  );
  if (executorError) {
    state.executorError = executorError;
    state.quota = undefined;
    return;
  }

  // A later executor error on this same input that is explicitly owned by
  // another path (user cancellation or generic 429 rate-limiting) supersedes
  // any earlier transient executor error so it cannot linger into quiet ticks.
  if (state.inputSequence > 0 && state.executorError) {
    const markerIdx = line.indexOf(EXECUTOR_ERROR_MARKER);
    if (markerIdx >= 0) {
      const detail = line.slice(markerIdx + EXECUTOR_ERROR_MARKER.length).trim();
      if (CANCELED_ERROR_RE.test(detail) || RATE_LIMIT_429_RE.test(detail) || QUOTA_TEXT_RE.test(detail)) {
        state.executorError = undefined;
      }
    }
  }
}

/** Correlate the latest executor quota refusal with the latest native user input
 *  (and, when known by the worker, the exact CRLF-normalized written input). */
export function currentAntigravityNativeQuota(
  state: Readonly<AntigravityNativeLogState>,
  currentInput?: string,
): AntigravityNativeQuotaRefusal | undefined {
  const { quota, latestInput } = state;
  if (!quota || !latestInput) return undefined;
  if (quota.inputSequence !== latestInput.sequence) return undefined;
  if (
    currentInput !== undefined
    && normalizeLineEndings(latestInput.text) !== normalizeLineEndings(currentInput)
  ) {
    return undefined;
  }
  return quota;
}

/** Correlate the latest non-quota executor error with the latest native user
 *  input (and, when known by the worker, the exact CRLF-normalized written input). */
export function currentAntigravityNativeExecutorError(
  state: Readonly<AntigravityNativeLogState>,
  currentInput?: string,
): AntigravityNativeExecutorError | undefined {
  const { executorError, latestInput } = state;
  if (!executorError || !latestInput) return undefined;
  if (executorError.inputSequence !== latestInput.sequence) return undefined;
  if (
    currentInput !== undefined
    && normalizeLineEndings(latestInput.text) !== normalizeLineEndings(currentInput)
  ) {
    return undefined;
  }
  return executorError;
}

export interface AntigravityExecutorErrorSettlementInput {
  readonly executorError: AntigravityNativeExecutorError | undefined;
  readonly consumedEpisodeKeys: ReadonlySet<string>;
  readonly hasQuotaRefusal: boolean;
  readonly adoptMode: boolean;
  readonly restoredFromJournal: boolean;
  readonly ownerMatchesWrittenTurn: boolean;
  /** Native log `inputSequence` sampled immediately BEFORE writing this turn to
   *  the CLI PTY. Prevents a stale pre-restart error from matching an identical
   *  prompt written after worker reconnect before glog flushes the new input. */
  readonly minInputSequence?: number;
  /** Wall-clock ms when this turn was written to the CLI PTY. */
  readonly writtenAtMs?: number;
  readonly hasProvisionalFinal: boolean;
  readonly hasDeliveredFinalMarker: boolean;
  readonly screenBusy: boolean;
  readonly programStatusBlocked: boolean;
  readonly programStatusHeldWorking: boolean;
  readonly backgroundWorkHolds: boolean;
  readonly idleObserved: boolean;
}

const EXECUTOR_ERROR_WRITE_CLOCK_SKEW_MS = 5_000;

export type AntigravityExecutorErrorSettlementDecision =
  | { readonly settle: 'failed'; readonly error: AntigravityNativeExecutorError }
  | { readonly settle: 'completed_delivered'; readonly error: AntigravityNativeExecutorError }
  | { readonly settle: 'none' };

/** Decide whether a started, unfinalized Antigravity turn should settle from a
 *  correlated native `agent executor error:`. Fails closed on active work,
 *  pending background tasks, quota refusals, journal-restored turns, stale
 *  pre-write log watermarks, or already-consumed episodes. When an explicit
 *  final reply was already delivered before the trailing error, settles as
 *  `completed_delivered` so the turn closes cleanly without re-running work. */
export function evaluateAntigravityExecutorErrorSettlement(
  input: AntigravityExecutorErrorSettlementInput,
): AntigravityExecutorErrorSettlementDecision {
  const { executorError } = input;
  if (!executorError) return { settle: 'none' };
  if (input.consumedEpisodeKeys.has(executorError.nativeEpisodeKey)) return { settle: 'none' };
  if (input.hasQuotaRefusal) return { settle: 'none' };
  if (input.adoptMode || input.restoredFromJournal) return { settle: 'none' };
  if (!input.ownerMatchesWrittenTurn) return { settle: 'none' };
  if (input.minInputSequence !== undefined && executorError.inputSequence <= input.minInputSequence) {
    return { settle: 'none' };
  }
  if (
    input.writtenAtMs !== undefined
    && executorError.occurredAtMs !== undefined
    && executorError.occurredAtMs < input.writtenAtMs - EXECUTOR_ERROR_WRITE_CLOCK_SKEW_MS
  ) {
    return { settle: 'none' };
  }
  if (input.hasProvisionalFinal) return { settle: 'none' };
  if (input.screenBusy || input.programStatusBlocked || input.programStatusHeldWorking) {
    return { settle: 'none' };
  }
  if (input.backgroundWorkHolds) return { settle: 'none' };
  if (!input.idleObserved) return { settle: 'none' };
  if (input.hasDeliveredFinalMarker) {
    return { settle: 'completed_delivered', error: executorError };
  }
  return { settle: 'failed', error: executorError };
}

/** Process-scoped incremental reader for `agy --log-file`.
 *
 *  Starts at byte 0 on initial/reset read and drains to EOF in 256 KiB chunks
 *  using a persistent `StringDecoder('utf8')` so multi-byte characters split
 *  across chunk boundaries never corrupt `HandleUserInput` payloads. Resets
 *  unconditionally on inode change, truncation (`size < offset`), a changed
 *  consumed-byte frontier, or an mtime/ctime generation change at unchanged EOF
 *  (the latter catches same-size rewrites whose tail happens to match), plus
 *  explicit `reset()` on process spawn/kill. */
export class AntigravityNativeQuotaLog {
  readonly path: string;
  private inode: string | undefined;
  private offset = 0;
  private tail = '';
  private decoder = new StringDecoder('utf8');
  private frontier = Buffer.alloc(0);
  private observedVersion: { mtimeNs: bigint; ctimeNs: bigint } | undefined;
  private state: AntigravityNativeLogState = { inputSequence: 0 };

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
    this.state = { inputSequence: 0 };
  }

  reset(): void {
    this.restart();
  }

  /** Verify bytes immediately before the consumed offset on the same opened fd.
   * Size alone cannot detect copytruncate/O_TRUNC followed by rapid regrow. */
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

  read(): Readonly<AntigravityNativeLogState> {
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
          ingestAntigravityNativeLogLine(this.state, line);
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
