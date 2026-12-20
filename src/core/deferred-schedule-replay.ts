import { config } from '../config.js';
import type { DaemonSession } from './types.js';
import { readDeferredTopicBinding, withDeferredTopicBindingLock } from './deferred-topic-binding.js';
import { scheduledSessionRun } from './scheduled-send.js';

/** Advance materialization ownership after prepareScheduledRecoveryRun has bound
 * the next replay/continuation turn. The binding lock spans the read-check-write
 * so a slow original publisher either finishes first (and is reused) or observes
 * the new owner before it may publish. The caller persists the session before
 * releasing that lock; a failed write restores both in-memory fields. */
export async function advanceDeferredScheduleReplay(
  ds: DaemonSession,
  turnId: string,
  persist: () => void,
): Promise<boolean> {
  const replay = ds.session.failedTurnRecovery;
  if (!replay?.scheduleReplay) return false;
  const nextRun = scheduledSessionRun(ds.session, turnId);
  if (!nextRun || nextRun.recoveryOfTurnId !== replay.originalTurnId) return false;
  const candidate = ds.session.deferredScheduleRun;
  if (!candidate || candidate.taskId !== nextRun.taskId) return false;

  return withDeferredTopicBindingLock(config.session.dataDir, ds.session.sessionId, async () => {
    const current = ds.session.deferredScheduleRun;
    if (!current || current.taskId !== nextRun.taskId) return false;
    if (readDeferredTopicBinding(config.session.dataDir, ds.session.sessionId)) return false;
    const currentRun = scheduledSessionRun(ds.session, current.turnId);
    if (!currentRun || currentRun.taskId !== nextRun.taskId
      || (current.turnId !== replay.originalTurnId && currentRun.recoveryOfTurnId !== replay.originalTurnId)) {
      return false;
    }

    const previousUnconfirmed = ds.deferredScheduleUnconfirmedTurnId;
    if (current.turnId !== turnId) {
      ds.session.deferredScheduleRun = { ...current, turnId, runId: nextRun.runId };
    }
    ds.deferredScheduleUnconfirmedTurnId = turnId;
    try {
      persist();
    } catch (error) {
      ds.session.deferredScheduleRun = current;
      ds.deferredScheduleUnconfirmedTurnId = previousUnconfirmed;
      throw error;
    }
    return true;
  });
}
