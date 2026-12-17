import type { DaemonSession } from './types.js';
import { traexCapacityQueueVisible } from '../adapters/cli/traex-footer.js';
import { projectExecutionActivity } from './execution-activity.js';

export function sessionExecutionSource(ds: DaemonSession) {
  const capture = ds.captureIdentity?.workerGeneration === ds.workerGeneration ? ds.captureIdentity : undefined;
  return capture ?? ds.managedTurnOrigin;
}

export function executionDisplayTurnId(ds: DaemonSession) {
  return ds.currentTurnId ?? ds.currentReplyTarget?.turnId ?? ds.openingDisplayTurnId ?? ds.session.rootMessageId;
}

/** Shared source selection for the card, Dashboard row, and observe projection. */
export function sessionExecutionActivity(ds: DaemonSession, nowMs = Date.now()) {
  if (ds.session.queued || !ds.worker || ds.worker.killed) return undefined;
  const status = ds.lastScreenStatus ?? (ds.workerReady ? 'working' : 'starting');
  const source = sessionExecutionSource(ds);
  const highWater = ds.turnDispatchAttemptHighWater;
  // Fresh topics bypass beginNewTurn; their exact root/reply turn still binds
  // the execution evidence. A successor's currentTurnId remains authoritative.
  const displayTurnId = executionDisplayTurnId(ds);
  const validSource = source?.turnId === displayTurnId && source?.turnId
    && (highWater?.turnId !== source.turnId || (source.dispatchAttempt !== undefined && source.dispatchAttempt >= highWater.dispatchAttempt));
  const execution = validSource ? ds.replyExecutionStarts?.get(JSON.stringify([source.turnId, source.dispatchAttempt ?? null])) : undefined;
  return projectExecutionActivity({ status, workerGeneration: ds.workerGeneration, nowMs, execution,
    capacityQueued: validSource && (ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId) === 'traex'
      ? traexCapacityQueueVisible(ds.lastScreenContent ?? '') : false });
}
