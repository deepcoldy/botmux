import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { maskFailureText } from '../workflows/v3/draft-failure.js';
import { antigravitySessionLogPath } from './antigravity-session-fork.js';

const NATIVE_LOG_CHUNK_BYTES = 256 * 1024;
const NATIVE_LOG_FRONTIER_BYTES = 64 * 1024;
const USER_INPUT_FILE_MARKER = 'input_loop.go:';
const USER_INPUT_CALL_MARKER = 'HandleUserInput called with text: ';
const EXECUTOR_ERROR_MARKER = 'agent executor error:';
const TRANSPORT_EXHAUSTED_MARKER = 'transport error (ResourceExhausted, HTTP 429)';
const RESOURCE_EXHAUSTED_CODE_MARKER = 'RESOURCE_EXHAUSTED (code 429)';
// Match Antigravity's native quota exhaustion messages (e.g. `Individual quota
// reached.` and `Third-party quota reached.`) while rejecting generic 429
// transport errors such as `Resource has been exhausted (e.g. check quota).`.
const QUOTA_TEXT_RE = /\b(?:[A-Za-z][A-Za-z0-9-]*[ \t]+)?quota[ \t]+(?:reached|exceeded)\./i;
const RATE_LIMIT_429_RE = /\b(?:ResourceExhausted|RESOURCE_EXHAUSTED|HTTP\s*429|code\s*429)\b/i;
const CANCELED_ERROR_RE = /\b(?:context cancell?ed|cancell?ed by user)\b|transport error \(\s*Cancell?ed\b|\bCANCELL?ED\s*\(code\s*\d+\)/i;
const LOCAL_TOOL_EXECUTION_ERROR_RE = /\blocal tool execution failed\b/i;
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
  /** `HandleUserInput` ordinal within this reader's current log generation. */
  readonly inputSequence: number;
  /** Incremented whenever the reader restarts after rotation/truncation/reset.
   *  Sequence numbers from different generations are not comparable. */
  readonly logGeneration: number;
  /** glog timestamp of the corresponding HandleUserInput, used as a post-write
   *  fence after a log generation change (not as a unique occurrence id). */
  readonly inputOccurredAtMs?: number;
  /** Epoch milliseconds parsed from the glog timestamp (local time, closest year). */
  readonly occurredAtMs?: number;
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

/** Why an input's ordinary providerRecovery is closed for the remainder of that
 *  input. The fence is monotonic within an inputSequence: a later retryable
 *  classifier result must never re-arm auto-recovery. Reset on HandleUserInput. */
export type AntigravityRecoveryFenceReason =
  | 'cancel'
  | 'quota'
  | 'non_retryable'
  | 'unclassified';

const RECOVERY_FENCE_RANK: Record<AntigravityRecoveryFenceReason, number> = {
  unclassified: 1,
  non_retryable: 2,
  quota: 3,
  cancel: 4,
};

export interface AntigravityNativeLogState {
  inputSequence: number;
  latestInput?: { readonly sequence: number; readonly text: string; readonly occurredAtMs?: number };
  quota?: AntigravityNativeQuotaRefusal;
  executorError?: AntigravityNativeExecutorError;
  /** Monotonic per-input recovery fence. When its sequence matches the current
   *  input, subsequent executor errors stay non-retryable until the next input. */
  recoveryFence?: { readonly sequence: number; readonly reason: AntigravityRecoveryFenceReason };
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function parseNativeUserInput(line: string, nowMs = Date.now()): { text: string; occurredAtMs?: number } | undefined {
  if (!line.includes(USER_INPUT_FILE_MARKER)) return undefined;
  const idx = line.indexOf(USER_INPUT_CALL_MARKER);
  if (idx < 0) return undefined;
  const rawJson = line.slice(idx + USER_INPUT_CALL_MARKER.length).trim();
  if (!rawJson.startsWith('"')) return undefined;
  try {
    const parsed = JSON.parse(rawJson);
    if (typeof parsed !== 'string') return undefined;
    const tsMatch = GLOG_TIMESTAMP_RE.exec(line);
    const occurredAtMs = tsMatch ? parseGlogTimestampMs(tsMatch, nowMs) : undefined;
    return { text: parsed, ...(occurredAtMs !== undefined ? { occurredAtMs } : {}) };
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
 *  local tool execution failures. */
export function classifyAntigravityExecutorError(
  detail: string,
): { readonly errorCode: AntigravityNativeExecutorErrorCode; readonly retryable: boolean } | undefined {
  if (!detail) return undefined;
  // A local tool can fail with EOF/broken pipe or an HTTP status from a local
  // server. Those are not provider transport failures and must not auto-retry.
  if (LOCAL_TOOL_EXECUTION_ERROR_RE.test(detail)) return undefined;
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
  // The summary reaches Channel B final_output as well as turn_terminal. Mask
  // before compacting/clipping so neither path can expose provider credentials.
  const compact = maskFailureText(detail).replace(/\s+/g, ' ').trim();
  if (compact.length <= MAX_EXECUTOR_ERROR_SUMMARY_CHARS) return compact;
  return `${compact.slice(0, MAX_EXECUTOR_ERROR_SUMMARY_CHARS - 1)}…`;
}

function parseNativeExecutorError(
  line: string,
  latestInput: AntigravityNativeLogState['latestInput'],
  logGeneration: number,
  nowMs = Date.now(),
): AntigravityNativeExecutorError | undefined {
  if (!latestInput || latestInput.sequence <= 0) return undefined;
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
    inputSequence: latestInput.sequence,
    logGeneration,
    ...(latestInput.occurredAtMs !== undefined ? { inputOccurredAtMs: latestInput.occurredAtMs } : {}),
    ...(occurredAtMs !== undefined ? { occurredAtMs } : {}),
  };
}

/** Pure line reducer for `agy --log-file` glog lines. */
export function ingestAntigravityNativeLogLine(
  state: AntigravityNativeLogState,
  rawLine: string,
  nowMs = Date.now(),
  logGeneration = 0,
): void {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (!line) return;

  const userInput = parseNativeUserInput(line, nowMs);
  if (userInput !== undefined) {
    state.inputSequence += 1;
    state.latestInput = {
      sequence: state.inputSequence,
      text: userInput.text,
      ...(userInput.occurredAtMs !== undefined ? { occurredAtMs: userInput.occurredAtMs } : {}),
    };
    state.quota = undefined;
    state.executorError = undefined;
    state.recoveryFence = undefined;
    return;
  }

  const markerIdx = line.indexOf(EXECUTOR_ERROR_MARKER);
  const markerDetail = markerIdx >= 0
    ? line.slice(markerIdx + EXECUTOR_ERROR_MARKER.length).trim()
    : undefined;
  const currentSeq = state.inputSequence;
  const fenceForCurrentInput = (reason: AntigravityRecoveryFenceReason): void => {
    if (currentSeq <= 0) return;
    const existing = state.recoveryFence;
    if (existing && existing.sequence === currentSeq
      && RECOVERY_FENCE_RANK[existing.reason] >= RECOVERY_FENCE_RANK[reason]) {
      return;
    }
    state.recoveryFence = { sequence: currentSeq, reason };
  };
  const inputFenced = (sequence: number): boolean =>
    state.recoveryFence?.sequence === sequence;

  // A user cancellation is the strongest stop intent. The classifier excludes
  // cancellations, so detect them directly before the error/quota branches.
  if (markerDetail !== undefined && CANCELED_ERROR_RE.test(markerDetail)) {
    fenceForCurrentInput('cancel');
  }

  const quota = parseNativeQuotaRefusal(line, currentSeq, nowMs);
  if (quota) {
    state.quota = quota;
    fenceForCurrentInput('quota');
    // Quota handling continues independently. Keep any provider diagnostic for
    // the unresolved main owner, but never use it for an automatic continuation.
    if (state.executorError?.retryable) {
      state.executorError = { ...state.executorError, retryable: false };
    }
    return;
  }

  const executorError = parseNativeExecutorError(
    line,
    state.latestInput,
    logGeneration,
    nowMs,
  );
  if (executorError) {
    let nextError = executorError;
    // A classified non-retryable outcome closes recovery authority for this input.
    if (!nextError.retryable) fenceForCurrentInput('non_retryable');
    // Monotonic fence: cancel / quota / an earlier fail-closed result must keep a
    // later retryable error (e.g. 503 after 429/local/401/cancel) non-retryable.
    if (inputFenced(nextError.inputSequence)) {
      nextError = { ...nextError, retryable: false };
    }
    state.executorError = nextError;
    // Do not clear state.quota here: quota owns the policy until the next
    // HandleUserInput. A later non-quota error only supplements the diagnostic.
    return;
  }

  // An unclassified/local/generic-429 executor line is a fail-closed signal even
  // when no prior error exists (local ENOENT -> later 503 must not re-arm).
  if (markerDetail !== undefined) {
    fenceForCurrentInput('unclassified');
    if (state.executorError?.retryable) {
      state.executorError = { ...state.executorError, retryable: false };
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
  // A user cancellation owns the stop: a late quota refusal on the same input
  // must not hand ownership back to the quota cooldown/rotation state machine.
  if (
    state.recoveryFence?.sequence === quota.inputSequence
    && state.recoveryFence.reason === 'cancel'
  ) {
    return undefined;
  }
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
  const episode = currentAntigravityNativeExecutorEpisode(state, currentInput);
  return episode?.exact === true ? episode.error : undefined;
}

/** Like {@link currentAntigravityNativeExecutorError} but separates episode
 *  existence from exact text correlation. In the canonical type-ahead ordering
 *  — turn A's executor error is already in the log while B has been physically
 *  written but B's `HandleUserInput` has not been flushed yet — the latest LOGGED
 *  input is still A and the worker's latest WRITTEN input is B, so strict text
 *  correlation rejects A's episode. Return it with `exact:false` so the caller
 *  can route it to an explicit owner-scoped `ambiguous_unverified` closure
 *  instead of dropping it and wedging the FIFO. The episode is only returned in
 *  that specific newer-written / not-yet-logged-input window. */
export function currentAntigravityNativeExecutorEpisode(
  state: Readonly<AntigravityNativeLogState>,
  currentInput?: string,
): { readonly error: AntigravityNativeExecutorError; readonly exact: boolean } | undefined {
  const { executorError, latestInput } = state;
  if (!executorError || !latestInput) return undefined;
  if (executorError.inputSequence !== latestInput.sequence) return undefined;
  if (currentInput === undefined) return { error: executorError, exact: true };
  if (normalizeLineEndings(latestInput.text) === normalizeLineEndings(currentInput)) {
    return { error: executorError, exact: true };
  }
  return { error: executorError, exact: false };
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
  /** Reader generation at the pre-write sample. Sequence comparison applies
   *  only within this generation; rotation/truncation increments it. */
  readonly minLogGeneration?: number;
  /** Wall-clock ms when this turn was written to the CLI PTY. */
  readonly writtenAtMs?: number;
  /** Wall-clock ms when the log snapshot was observed. Bounds the closest-year
   *  glog timestamp heuristic so a previous-year record cannot map into the
   *  future and pass the cross-generation freshness proof. Defaults to now. */
  readonly observedAtMs?: number;
  readonly hasProvisionalFinal: boolean;
  readonly hasDeliveredFinalMarker: boolean;
  readonly screenBusy: boolean;
  readonly programStatusBlocked: boolean;
  readonly programStatusHeldWorking: boolean;
  readonly backgroundWorkHolds: boolean;
  readonly idleObserved: boolean;
  /** Positive background/subagent activity was observed for this owner at any
   *  point in its open window (a persistent latch that survives the footer
   *  count returning to zero). glog lines carry no turn/task id, so after such
   *  an episode a later executor error cannot be positively attributed to the
   *  main request. The conservative gate then refuses to fail/continue the main
   *  turn from that episode. */
  readonly backgroundActivityObserved?: boolean;
  /** A later type-ahead turn is still open and is the current latest written
   *  input, so the head owner's error is not positively attributable to it. When
   *  all other settlement gates pass, allow an explicit
   *  `ambiguous_unverified` closure to advance the FIFO instead of wedging the
   *  old head forever (the episode is consumed so the successor cannot replay a
   *  possibly-foreign error as its own). */
  readonly newerOpenTurnAhead?: boolean;
}

const EXECUTOR_ERROR_WRITE_CLOCK_SKEW_MS = 5_000;

export type AntigravityExecutorErrorSettlementDecision =
  | { readonly settle: 'failed'; readonly error: AntigravityNativeExecutorError }
  | { readonly settle: 'completed_delivered'; readonly error: AntigravityNativeExecutorError }
  | { readonly settle: 'ambiguous_unverified'; readonly error: AntigravityNativeExecutorError }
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
  // Exact owner attribution is decided after the freshness/safety gates: a
  // type-ahead successor may have become the latest writer, in which case the
  // head owner gets an explicit ambiguous closure rather than a permanent
  // `none` wedge.
  const ownerAttributionExact = input.ownerMatchesWrittenTurn;
  if (input.minLogGeneration !== undefined && executorError.logGeneration !== input.minLogGeneration) {
    // Rotation, truncation and metadata maintenance can replay old bytes under
    // a new generation, including into a previously empty sample. Require the
    // associated input itself to be at/after the physical write. Timestamps are
    // ordering evidence here, never assumed to be unique occurrence ids.
    // glog lines carry no year and closest-year mapping can place a stale
    // previous-year record in the future. Fresh input is always at/before the
    // snapshot read instant (same host clock); reject any future-mapped value
    // rather than tolerating a fixed skew that would admit a replayed old log.
    const observedAtMs = input.observedAtMs ?? Date.now();
    if (
      input.writtenAtMs === undefined
      || executorError.inputOccurredAtMs === undefined
      || executorError.inputOccurredAtMs < input.writtenAtMs
      || executorError.inputOccurredAtMs > observedAtMs
    ) {
      return { settle: 'none' };
    }
  } else if (
    input.minInputSequence !== undefined
    && executorError.inputSequence <= input.minInputSequence
  ) {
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
  // A historical background/subagent episode in this window means the glog
  // episode cannot be proven to belong to the main request (glog has no
  // turn/task id). Never auto-fail or continue the main turn on that
  // attribution — the conservative gate (#1). A delivered final was handled
  // above and closes the turn safely regardless.
  if (input.backgroundActivityObserved) return { settle: 'none' };
  if (!ownerAttributionExact) {
    // The head owner is not the latest writer because a type-ahead successor is
    // open. Close it as outcome-unverified so the FIFO advances instead of
    // wedging; the caller consumes the episode so the successor cannot replay a
    // possibly-foreign error as its own (#2).
    if (input.newerOpenTurnAhead) {
      return { settle: 'ambiguous_unverified', error: executorError };
    }
    return { settle: 'none' };
  }
  return { settle: 'failed', error: executorError };
}

/** Per-open-turn write identity/watermark. The global "latest written input"
 *  only names the most recent write, so in a type-ahead FIFO `[A, B]` the head
 *  owner A loses its own pre-write sequence/clock once B is written. Keeping one
 *  entry per turn lets settlement validate the head owner against ITS OWN write
 *  boundary instead of the successor's (#2). Entries are tiny and bounded. */
export interface AntigravityTurnWriteWatermark {
  readonly turnId: string;
  readonly dispatchAttempt?: number;
  /** Native log inputSequence sampled immediately before this write. */
  readonly preWriteInputSequence?: number;
  /** Reader generation at that sample. */
  readonly preWriteLogGeneration?: number;
  /** Wall-clock ms when this turn was written to the CLI PTY. */
  readonly writtenAtMs: number;
}

export function antigravityTurnWriteKey(turnId: string, dispatchAttempt?: number): string {
  return `${turnId}\u0000${dispatchAttempt ?? 0}`;
}

export class AntigravityTurnWriteWatermarks {
  private readonly entries = new Map<string, AntigravityTurnWriteWatermark>();

  // Generous leak backstop only. In production the worker prunes to the live
  // open queue (pruneToActive) and forgets turns as they settle, so the real
  // bound tracks unresolved turns rather than total writes. A small fixed cap
  // used to evict a still-open head once >64 successors were written.
  constructor(private readonly maxEntries = 4096) {}

  note(entry: AntigravityTurnWriteWatermark): void {
    this.entries.set(antigravityTurnWriteKey(entry.turnId, entry.dispatchAttempt), entry);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  get(turnId: string, dispatchAttempt?: number): AntigravityTurnWriteWatermark | undefined {
    return this.entries.get(antigravityTurnWriteKey(turnId, dispatchAttempt));
  }

  /** Drop one settled attempt. */
  forget(turnId: string, dispatchAttempt?: number): void {
    this.entries.delete(antigravityTurnWriteKey(turnId, dispatchAttempt));
  }

  /** Keep only entries whose key is in `activeKeys` (the live open queue plus
   *  any just-written-but-not-yet-marked identity). Settled turns are pruned so
   *  retention follows unresolved turns, not the cumulative write count. */
  pruneToActive(activeKeys: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) {
      if (!activeKeys.has(key)) this.entries.delete(key);
    }
  }
}

/** Process-scoped incremental reader for `agy --log-file`.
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
  private generation = 0;
  private state: AntigravityNativeLogState = { inputSequence: 0 };

  constructor(sessionId: string, root?: string) {
    this.path = antigravitySessionLogPath(sessionId, root);
  }

  get logGeneration(): number {
    return this.generation;
  }

  private restart(inode?: string): void {
    this.generation += 1;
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
          ingestAntigravityNativeLogLine(this.state, line, Date.now(), this.generation);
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
