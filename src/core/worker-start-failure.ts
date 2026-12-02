/**
 * Classification and user-facing messaging for Remote Runner worker startup
 * failures.
 *
 * The generic startup failure asks the user to check backend settings and
 * resend. A Remote Runner whose persisted remote state disagrees with the
 * Session record, or whose retained state/workspace was permanently purged,
 * cannot be fixed by resending; point the user at closing or opening a new
 * conversation instead.
 */
const REMOTE_STATE_FORK_RE = /does not match (?:durable state|orphan control state)/;

/**
 * A Remote Runner reports that this Session's state was purged after its
 * retention period. The provider rejects every later resume with the same
 * code, so the user is told plainly — without leaking the internal code —
 * that it cannot come back and to open a new topic.
 */
export const REMOTE_RUNNER_STATE_PURGED = 'session_state_purged';

/**
 * The same refusal when the Session's workspace or conversation history is
 * gone (snapshot expired or remote runtime storage was reclaimed). The Runner
 * keeps the `session_state_purged` code so older Hosts still treat it as
 * permanent, and marks the message with this token; the Host then explains
 * that the history was cleaned up instead of blaming the retention period.
 */
export const REMOTE_RUNNER_WORKSPACE_UNAVAILABLE_MARKER = 'native_workspace_unavailable';

/** Resume refusal code for that case, as reported to the resume card. */
export const RESUME_REFUSED_HISTORY_GONE = 'session_history_gone';

function isHistoryGone(reason: string): boolean {
  return remoteRunnerStartupFailureCode(reason) === REMOTE_RUNNER_STATE_PURGED
    && reason.includes(REMOTE_RUNNER_WORKSPACE_UNAVAILABLE_MARKER);
}

/** The provider failure code a startup failure reason starts with
 * (`<code>: <message>`, see RemoteRunnerRequestError), when it is one the
 * Host handles specially. */
export function remoteRunnerStartupFailureCode(reason: string): typeof REMOTE_RUNNER_STATE_PURGED | undefined {
  return reason.startsWith(`${REMOTE_RUNNER_STATE_PURGED}:`) ? REMOTE_RUNNER_STATE_PURGED : undefined;
}

export function workerStartFailedMessageKey(
  reason: string,
): 'worker.start_failed' | 'worker.start_failed_state_mismatch' | 'worker.start_failed_state_purged' | 'worker.start_failed_history_gone' {
  if (isHistoryGone(reason)) return 'worker.start_failed_history_gone';
  if (remoteRunnerStartupFailureCode(reason) === REMOTE_RUNNER_STATE_PURGED) return 'worker.start_failed_state_purged';
  return REMOTE_STATE_FORK_RE.test(reason) ? 'worker.start_failed_state_mismatch' : 'worker.start_failed';
}

const RECENT_FAILURE_MAX_AGE_MS = 10 * 60_000;
const RECENT_FAILURE_LIMIT = 1_000;
const recentStartupFailures = new Map<string, { code: typeof REMOTE_RUNNER_STATE_PURGED; historyGone: boolean; at: number }>();

/** Remember a specially handled provider failure for this Session, so the
 * resume rollback that follows the worker's exit can say why. */
export function noteRemoteRunnerStartupFailure(sessionId: string, reason: string, now = Date.now()): void {
  const code = remoteRunnerStartupFailureCode(reason);
  if (!code) return;
  recentStartupFailures.delete(sessionId);
  recentStartupFailures.set(sessionId, { code, historyGone: isHistoryGone(reason), at: now });
  for (const key of recentStartupFailures.keys()) {
    if (recentStartupFailures.size <= RECENT_FAILURE_LIMIT) break;
    recentStartupFailures.delete(key);
  }
}

export function recentRemoteRunnerStartupFailure(
  sessionId: string,
  now = Date.now(),
): typeof REMOTE_RUNNER_STATE_PURGED | undefined {
  const entry = recentStartupFailures.get(sessionId);
  if (!entry) return undefined;
  if (now - entry.at > RECENT_FAILURE_MAX_AGE_MS) {
    recentStartupFailures.delete(sessionId);
    return undefined;
  }
  return entry.code;
}

/** Why the provider refused this Session's latest resume, for the resume card:
 * the recognized code, or {@link RESUME_REFUSED_HISTORY_GONE} when the
 * workspace or conversation history is gone. */
export function recentRemoteRunnerResumeRefusal(
  sessionId: string,
  now = Date.now(),
): string | undefined {
  const code = recentRemoteRunnerStartupFailure(sessionId, now);
  if (code === undefined) return undefined;
  return recentStartupFailures.get(sessionId)?.historyGone ? RESUME_REFUSED_HISTORY_GONE : code;
}

/**
 * Whether the provider will refuse every later start and takeover of this
 * Session the same way. Kept active, such a Session would route later messages
 * into repeated silent takeover failures until the Inbox exhausts retries.
 * The Host closes it instead so a subsequent message opens a fresh Session.
 */
export function isPermanentRemoteRunnerStartupFailure(reason: string): boolean {
  return remoteRunnerStartupFailureCode(reason) === REMOTE_RUNNER_STATE_PURGED;
}

/** Trusted-host close of a Session whose provider failure is permanent. A burst
 * of failures within one minute enqueues it once; a failure after an earlier
 * close attempt already settled enqueues a fresh one. Closing an already-closed
 * Session is a no-op. */
export function permanentStartupFailureCloseOperationId(
  larkAppId: string,
  sessionId: string,
  now = Date.now(),
): string {
  return `trusted-host.permanent-start-failure-close:${larkAppId}:${sessionId}:m${Math.floor(now / 60_000)}`;
}

/**
 * Two sessions resolved to the same logical remote session and the second
 * runner could not acquire the session lock. The turn stopped before execution
 * began. Matches both structured failure codes and standard lock diagnostics.
 */
const LOGICAL_SESSION_BUSY_RE = /^(?:logical_session_busy|session_owned_elsewhere):|logical (?:[a-z0-9_-]+ )?session is already owned by another runner/i;

export function isLogicalSessionOwnedElsewhere(reason: string): boolean {
  return LOGICAL_SESSION_BUSY_RE.test(reason);
}

/**
 * Classify a Remote Runner startup failure into a concise user-facing i18n key
 * and a stable provider-neutral error code. Raw provider diagnostics stay in
 * host logs.
 */
export function remoteRunnerStartFailedNotice(
  reason: string,
  /** Group-scope conversations have a single session per chat, so mentioning
   * the bot again starts fresh without opening a new topic. */
  opts: { chatScope?: boolean } = {},
): {
  key:
    | 'worker.remote_start_failed_busy'
    | 'worker.remote_start_failed_state_mismatch'
    | 'worker.start_failed_history_gone'
    | 'worker.start_failed_state_purged'
    | 'worker.start_failed_history_gone_chat'
    | 'worker.remote_start_failed';
  code: string;
} {
  if (isLogicalSessionOwnedElsewhere(reason)) {
    return { key: 'worker.remote_start_failed_busy', code: 'REMOTE_SESSION_BUSY' };
  }
  const known = workerStartFailedMessageKey(reason);
  if (known === 'worker.start_failed_history_gone') {
    return { key: opts.chatScope ? 'worker.start_failed_history_gone_chat' : known, code: 'REMOTE_SESSION_HISTORY_GONE' };
  }
  if (known === 'worker.start_failed_state_purged') {
    return { key: opts.chatScope ? 'worker.start_failed_history_gone_chat' : known, code: 'REMOTE_SESSION_STATE_PURGED' };
  }
  if (known === 'worker.start_failed_state_mismatch') {
    return { key: 'worker.remote_start_failed_state_mismatch', code: 'REMOTE_SESSION_STATE_MISMATCH' };
  }
  return { key: 'worker.remote_start_failed', code: 'REMOTE_SESSION_START_FAILED' };
}

/**
 * True on the first observation that this runner generation started from an
 * empty workspace after prior history was cleaned up (`providerState.historyReset`).
 */
export function isHistoryResetStart(
  state: { providerState?: Record<string, unknown> },
  prior: { providerState?: Record<string, unknown> } | undefined,
): boolean {
  return state.providerState?.historyReset === true && prior?.providerState?.historyReset !== true;
}

/** Test-only helper to clear remembered startup failures between test cases. */
export function resetRemoteRunnerStartupFailuresForTest(): void {
  recentStartupFailures.clear();
}
