import type { ScheduledTask, Session } from '../types.js';
import type { ScheduleAuthorityRecord } from '../services/schedule-authority-store.js';
import { isManualScheduledTurn, parseScheduledTurnId } from './scheduled-turn-provenance.js';
import { assertScheduledReplayAuthority, scheduledSessionRun, type ScheduledRunTriggerEvidence } from './scheduled-send.js';

export type ScheduledInputAdmission = 'allow' | 'reject' | 'retain';

interface ScheduledReplayInputChecks {
  loadAuthority?: (appId: string, taskId: string) => ScheduleAuthorityRecord | undefined;
  canStart: () => boolean;
}

/** The host ledger binds a queued turn; the authority store decides whether it may still start. */
export function admitScheduledInput(
  session: Session,
  larkAppId: string,
  turnId: string,
  loadTask: ((appId: string, taskId: string) => ScheduledTask | undefined) | undefined,
  loadTrigger?: ScheduledRunTriggerEvidence,
  replayChecks?: ScheduledReplayInputChecks,
): ScheduledInputAdmission {
  const taskId = parseScheduledTurnId(turnId);
  const run = scheduledSessionRun(session, turnId);
  if (!taskId || !run || run.taskId !== taskId || run.turnId !== turnId) return 'reject';
  const recovery = session.failedTurnRecovery;
  const hostReplay = recovery?.scheduleReplay && recovery.turnId === turnId ? recovery : undefined;
  if (hostReplay ? !replayChecks?.loadAuthority : !loadTask) return 'retain';
  const authority = hostReplay ? replayChecks?.loadAuthority?.(larkAppId, taskId) : undefined;
  const task = hostReplay ? authority?.task : loadTask?.(larkAppId, taskId);
  if (!task || authority?.state === 'revoked') return 'reject';
  const recoveryOfTurnId = run.recoveryOfTurnId;
  if (recoveryOfTurnId || hostReplay) {
    if (!recoveryOfTurnId || parseScheduledTurnId(recoveryOfTurnId) !== taskId) return 'reject';
    const ordinary = session.ordinaryTurnRecovery;
    const liveContinuation = (logicalTurnId: string) => ordinary && ordinary.logicalTurnId === logicalTurnId
      && ordinary.currentTurnId === turnId && ['dispatching', 'running'].includes(ordinary.status);
    // A run marked as recovery can never fall back to the ordinary dashboard or
    // scheduler exemptions after its owner settles, moves, or is cancelled.
    if (hostReplay) {
      const original = scheduledSessionRun(session, hostReplay.originalTurnId);
      if (hostReplay.originalTurnId !== recoveryOfTurnId || !session.scheduledRunOutstanding?.[turnId]
        || !original || original.runId !== run.runId
        || run.replayAuthorityKey !== original.replayAuthorityKey) return 'reject';
      try { assertScheduledReplayAuthority(session, turnId, authority); }
      catch { return 'reject'; }
      const firstReplayTurn = hostReplay.recoveryLogicalTurnId ?? turnId;
      if (firstReplayTurn === turnId) {
        const failure = session.lastFailedTurn;
        const claim = failure?.recovery;
        if ((failure?.originalTurnId ?? failure?.turnId) !== recoveryOfTurnId
          || !hostReplay.resultId || claim?.resultId !== hostReplay.resultId
          || claim.mode !== 'retry' || claim.state !== 'accepted'
          || claim.turnId !== turnId || claim.sessionId !== session.sessionId) return 'reject';
      } else if (!liveContinuation(firstReplayTurn)) {
        return 'reject';
      }
      if (!replayChecks?.canStart()) return 'reject';
    } else if (!liveContinuation(recoveryOfTurnId)) {
      return 'reject';
    }
  }
  const trigger = run.trigger ?? loadTrigger?.(taskId, run.runId)
    ?? (isManualScheduledTurn(task, turnId) ? 'dashboard' : undefined);
  // Old rows without host trigger evidence fail closed. Queue policy likewise
  // treats them as non-automatic, so they cannot bypass STOP/quota protection.
  if (!trigger || task.id !== taskId
    // One-off runs (Dashboard run-now, a message trigger) are not tied to the
    // task's latest run: a timed run may claim lastRunId while they still wait.
    || (trigger !== 'dashboard' && trigger !== 'message' && !recoveryOfTurnId && task.lastRunId !== run.runId)
    || (task.larkAppId && task.larkAppId !== larkAppId)
    || task.untilDone?.status === 'done') return 'reject';
  if (task.enabled || isManualScheduledTurn(task, turnId)) return 'allow';
  if (task.lastRunId === run.runId && task.disabledReason === 'once_completed'
    && (!task.untilDone || (task.untilDone.status === 'expired' && task.untilDone.finalRunId === run.runId))) return 'allow';
  return 'reject';
}
