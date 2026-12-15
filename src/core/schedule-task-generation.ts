import { createHash } from 'node:crypto';
import type { ScheduledTask } from '../types.js';

/**
 * Authorization-generation fingerprint for a scheduled task.
 *
 * The schedule management gate authorizes against a snapshot, but the member
 * list / talk checks are async. Ownership can move (claim card, dashboard
 * creator edit, chat retarget) while that wait is in flight or in the microtask
 * gap before the synchronous mutation. The scheduler mutators compare this
 * fingerprint inside their synchronous read-modify-write transaction so the
 * write can only land on the exact task generation the caller was authorized
 * for (compare-and-set, no schema migration: the fingerprint is derived from
 * existing fields).
 *
 * Deliberately excludes runtime/status fields (enabled, nextRunAt, lastStatus,
 * …) which change on every tick and are not authorization inputs.
 */
export function scheduleTaskAuthorizationFingerprint(task: ScheduledTask): string {
  const claim = task.runAsClaim;
  return JSON.stringify([
    task.chatId ?? '',
    task.chatType ?? '',
    task.larkAppId ?? '',
    task.creatorLarkAppId ?? '',
    task.ownerOpenId ?? '',
    task.ownerUnionId ?? '',
    task.ownerAccess ?? '',
    claim ? [claim.larkAppId, claim.openId, claim.unionId] : null,
  ]);
}

/** Opaque, fixed-size card revision. The raw fingerprint contains user and chat
 * identifiers and must not be copied into a callback value. This digest is a
 * concurrency token, never a substitute for the operator permission check. */
export function scheduleTaskAuthorizationRevision(task: ScheduledTask): string {
  return createHash('sha256').update(scheduleTaskAuthorizationFingerprint(task)).digest('base64url');
}

/** Thrown by a management mutator when the live task generation no longer
 *  matches the fingerprint the gate authorized. The write did not happen. */
export class ScheduleTaskGenerationConflictError extends Error {
  readonly taskId: string;
  constructor(taskId: string) {
    super(`schedule_task_generation_changed:${taskId}`);
    this.name = 'ScheduleTaskGenerationConflictError';
    this.taskId = taskId;
  }
}

/** Shared by the scheduler's early check and each store's atomic write. The
 * store invocation must sit inside its SQLite transaction / file lock. */
export function assertScheduleTaskGeneration(
  task: ScheduledTask,
  expectedFingerprint: string | undefined,
): void {
  if (expectedFingerprint === undefined) return;
  if (scheduleTaskAuthorizationFingerprint(task) !== expectedFingerprint) {
    throw new ScheduleTaskGenerationConflictError(task.id);
  }
}
