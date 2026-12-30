/**
 * Failed-turn bookkeeping for the `/retry` command.
 *
 * A turn that ends `failed` or `ambiguous` records its exact CLI input here
 * (persisted on the Session as `lastFailedTurn`) so the user can re-inject it
 * with `/retry` instead of copy-pasting. The daemon verifies the input's exact
 * dispatch turn before invoking this builder; reply routing is not input ownership.
 *
 * Pure functions only — persistence and IPC stay with the daemon/command-handler
 * callers, mirroring the ordinary-turn-recovery split.
 */
import type { CodexAppTurnInput, FailedTurnRecord, LarkAttachment, TrustedCaller } from '../types.js';
import { noteRecoveredRemoteTurnClear } from './durable-primary-turn-admission.js';
import {
  sameAntigravityTranscriptWriteBoundary,
  type CliUsageLimitState,
} from '../utils/cli-usage-limit.js';

/** Cooldown between two `/retry` attempts on the same session. */
export const RETRY_COOLDOWN_MS = 10_000;

/** Clear only the current-orphan-evidence bit, retaining the real failed-turn
 * record for /retry. An exact recovered-turn completion or a newer admitted
 * input proves that the old recovered failure is no longer a stranded runtime. */
export function clearRecoveredRemoteTurnMarker(
  session: Pick<import('../types.js').Session, 'lastFailedTurn'>,
  turnId?: string,
): boolean {
  const record = session.lastFailedTurn;
  if (!record?.recoveredRemoteTurn || (turnId !== undefined && record.turnId !== turnId)) return false;
  noteRecoveredRemoteTurnClear(session);
  const next = { ...record };
  delete next.recoveredRemoteTurn;
  session.lastFailedTurn = next;
  return true;
}

/** Build the persisted record for a failed/interrupted turn. Returns undefined
 *  when there is no CLI input to re-inject (e.g. a turn that died before its
 *  prompt was wrapped). */
export function buildFailedTurnRecord(
  terminal: {
    turnId: string;
    status: 'failed' | 'ambiguous';
    errorCode?: string;
    /** turn_terminal `retryable`, kept for the failed-turn rewind decision. */
    retryable?: boolean;
    /** turn_terminal `directFailure`: nothing but API errors answered it. */
    directFailure?: true;
    traexPromptCheckpoint?: FailedTurnRecord["traexPromptCheckpoint"];
  },
  sources: { userPrompt?: string; cliInput?: string; isFollowUp?: boolean; hookEnvelope?: string; codexAppInput?: CodexAppTurnInput;
    attachments?: LarkAttachment[]; localImages?: string[]; trustedCaller?: TrustedCaller; originalTurnId?: string; silent?: boolean },
  now: Date = new Date(),
): FailedTurnRecord | undefined {
  if (!sources.cliInput) return undefined;
  return {
    turnId: terminal.turnId,
    userPrompt: sources.userPrompt ?? sources.cliInput,
    cliInput: sources.cliInput,
    ...(sources.isFollowUp ? { isFollowUp: true as const } : {}),
    ...(sources.hookEnvelope ? { hookEnvelope: sources.hookEnvelope } : {}),
    ...(sources.codexAppInput ? { codexAppInput: sources.codexAppInput } : {}),
    ...(sources.attachments?.length ? { attachments: structuredClone(sources.attachments) } : {}),
    ...(sources.localImages?.length ? { localImages: [...sources.localImages] } : {}),
    failedAt: now.toISOString(),
    ...(terminal.errorCode ? { errorCode: terminal.errorCode } : {}),
    status: terminal.status,
    ...(terminal.retryable !== undefined ? { retryable: terminal.retryable } : {}),
    ...(terminal.directFailure && terminal.status === 'failed' ? { directFailure: true as const } : {}),
    ...(terminal.directFailure && terminal.traexPromptCheckpoint ? { traexPromptCheckpoint: { ...terminal.traexPromptCheckpoint } } : {}),
    retryCount: 0,
    ...(sources.silent ? { silent: true } : {}),
    ...(sources.trustedCaller ? { trustedCaller: { ...sources.trustedCaller } } : {}),
    ...(sources.originalTurnId ? { originalTurnId: sources.originalTurnId } : {}),
  };
}

/** Whether the persisted provisional proof and its current-turn transcript
 * boundary both match the latest worker evidence. Boundary-only upgrades must
 * be persisted too; directFailure without a boundary remains manual-only. */
export function failedTurnDirectFailureProofMatches(
  record: FailedTurnRecord,
  limit: Pick<CliUsageLimitState, 'directFailure' | 'antigravityWriteBoundary'>,
): boolean {
  const directFailure = limit.directFailure === true ? true : undefined;
  const boundary = directFailure ? limit.antigravityWriteBoundary : undefined;
  return record.directFailure === directFailure
    && sameAntigravityTranscriptWriteBoundary(record.antigravityWriteBoundary, boundary);
}

/** Atomically project directFailure and its boundary into a failed-turn record.
 * Revoking the proof always revokes the boundary as well. */
export function syncFailedTurnDirectFailureProof(
  record: FailedTurnRecord,
  limit: Pick<CliUsageLimitState, 'directFailure' | 'antigravityWriteBoundary'>,
): FailedTurnRecord {
  const next: FailedTurnRecord = { ...record };
  if (limit.directFailure === true) {
    next.directFailure = true;
    if (limit.antigravityWriteBoundary) {
      next.antigravityWriteBoundary = { ...limit.antigravityWriteBoundary };
    } else {
      delete next.antigravityWriteBoundary;
    }
  } else {
    delete next.directFailure;
    delete next.antigravityWriteBoundary;
  }
  return next;
}

/** Remaining cooldown in ms before `/retry` may fire again (0 = ready). */
export function retryCooldownRemaining(
  record: FailedTurnRecord,
  now: Date = new Date(),
  cooldownMs: number = RETRY_COOLDOWN_MS,
): number {
  if (!record.lastRetryAt) return 0;
  const last = new Date(record.lastRetryAt).getTime();
  if (Number.isNaN(last)) return 0;
  return Math.max(0, cooldownMs - (now.getTime() - last));
}

/** What one accepted attempt changed, so an attempt that provably never ran
 *  can give its cooldown back (see refundRetryAttempt). */
export interface RetryAttemptReceipt {
  turnId: string;
  previousRetryCount: number;
  previousRetryAt?: string;
  stampedAt: string;
}

/** Stamp one accepted `/retry` attempt onto the session's record. No-op when
 *  the session has no failed turn recorded. */
export function markRetryAttempt(
  session: { lastFailedTurn?: FailedTurnRecord },
  now: Date = new Date(),
): RetryAttemptReceipt | undefined {
  const record = session.lastFailedTurn;
  if (!record) return undefined;
  const receipt: RetryAttemptReceipt = {
    turnId: record.turnId,
    previousRetryCount: record.retryCount,
    ...(record.lastRetryAt ? { previousRetryAt: record.lastRetryAt } : {}),
    stampedAt: now.toISOString(),
  };
  record.retryCount += 1;
  record.lastRetryAt = receipt.stampedAt;
  return receipt;
}

/** Undo the attempt behind `receipt`. Only while the record is still that
 *  failed turn with that stamp on top: a newer failure or a later attempt
 *  keeps its own cooldown. Returns whether anything changed. */
export function refundRetryAttempt(
  session: { lastFailedTurn?: FailedTurnRecord },
  receipt: RetryAttemptReceipt,
): boolean {
  const record = session.lastFailedTurn;
  if (
    !record
    || record.turnId !== receipt.turnId
    || record.retryCount !== receipt.previousRetryCount + 1
    || record.lastRetryAt !== receipt.stampedAt
  ) return false;
  record.retryCount = receipt.previousRetryCount;
  if (receipt.previousRetryAt) record.lastRetryAt = receipt.previousRetryAt;
  else delete record.lastRetryAt;
  return true;
}
