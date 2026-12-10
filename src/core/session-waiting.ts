import type { DaemonSession } from './types.js';
import { sessionExecutionActivity } from './session-execution-activity.js';
import type { SessionWaitReason, SessionWaiting } from './session-wait-state.js';
import { classifyPreviousTurnDispatch } from './wait-dispatch.js';
import { liveTypeAheadTurnIds } from './type-ahead-prompt-queue.js';
import { hasStartingCardNativeAcceptance } from './starting-card-health.js';
import { hasReportedCliInputBacklog } from './cli-input-backlog.js';
export type { SessionWaiting } from './session-wait-state.js';

const observed = new WeakMap<DaemonSession, { scope: string; reason: SessionWaitReason; sinceMs: number }>();
const memory = new WeakMap<DaemonSession, { turnId: string; generation?: number; sinceMs: number }>();

/** Presentation evidence only; never changes admission, retries or Session persistence. */
export function recordMemoryWaiting(ds: DaemonSession, turnId: string | undefined, nowMs = Date.now()): void {
  if (!turnId || !Number.isFinite(nowMs) || nowMs < 0) return;
  const previous = memory.get(ds);
  if (previous?.turnId === turnId && previous.generation === ds.workerGeneration) return;
  memory.set(ds, { turnId, generation: ds.workerGeneration, sinceMs: nowMs });
}

export function clearMemoryWaiting(ds: DaemonSession): void {
  memory.delete(ds);
}

export function sessionWaiting(ds: DaemonSession, nowMs = Date.now()): SessionWaiting | undefined {
  if (!Number.isFinite(nowMs) || nowMs < 0 || ds.session.status !== 'active') {
    observed.delete(ds);
    return undefined;
  }
  const target = ds.streamCardDisplayTarget;
  const turnId = (target?.mode === 'waiting-exact-turn' ? target.turnId : undefined) ?? ds.currentTurnId ?? ds.currentReplyTarget?.turnId ?? ds.session.rootMessageId;
  const highWater = ds.turnDispatchAttemptHighWater;
  const scope = JSON.stringify([turnId, ds.workerGeneration, highWater && highWater.turnId === turnId ? highWater.dispatchAttempt : null]);
  const blocked = memory.get(ds);
  const liveWorker = !!ds.worker && !ds.worker.killed;
  const activity = sessionExecutionActivity(ds, nowMs);
  const capture = ds.captureIdentity?.workerGeneration === ds.workerGeneration ? ds.captureIdentity : undefined;
  let reason: SessionWaitReason | undefined;
  let sinceMs: number | undefined;
  if (blocked && blocked.turnId === turnId && blocked.generation === ds.workerGeneration && !liveWorker) {
    reason = 'host_memory'; sinceMs = blocked.sinceMs;
  } else if (ds.session.queued) reason = 'activation';
  else if (ds.worktreeCreating || ds.pendingRepoCommitInFlight) reason = 'workspace';
  else if (ds.pendingRepo) reason = 'repository';
  else if (ds.tuiPromptCardId) reason = 'user_input';
  else if (liveWorker && ds.lastScreenStatus === 'idle' && hasReportedCliInputBacklog(ds)) reason = 'cli_input';
  else if (liveWorker && target?.mode === 'waiting-exact-turn' && capture?.turnId
    && capture.turnId !== target.turnId && ds.lastScreenStatus === 'working'
    && !((ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId) === 'antigravity'
      && !!target.turnId && hasStartingCardNativeAcceptance(ds, target.turnId))) reason = 'previous_turn';
  else if (liveWorker && ds.lastScreenStatus === 'limited' && !ds.usageLimit?.retryReady) reason = 'model_limit';
  else if (liveWorker && !ds.cliReady
    && (ds.lastScreenStatus === 'starting' || (!ds.lastScreenStatus && !ds.workerReady))) reason = 'cli_start';
  else if (activity?.phase === 'tool') reason = 'tool';
  else if (activity?.phase === 'model_queue') reason = 'model_capacity';
  if (!reason) { observed.delete(ds); return undefined; }
  const previous = observed.get(ds);
  sinceMs ??= previous?.scope === scope && previous.reason === reason ? previous.sinceMs : nowMs;
  // A backwards wall clock never creates a negative or invented duration.
  sinceMs = Math.min(sinceMs, nowMs);
  observed.set(ds, { scope, reason, sinceMs });
  const waiting: SessionWaiting = {
    reason,
    sinceMs,
    observedAtMs: nowMs,
    elapsedSeconds: Math.floor((nowMs - sinceMs) / 1000),
  };
  if (reason === 'previous_turn') {
    // Pure presentation projection over the worker's completed-write receipt;
    // the pre-write queue observation only scopes the target turn. This never
    // feeds admission or dispatch and never infers transport from codexRpcInput.
    const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
    const targetTurnId = target?.mode === 'waiting-exact-turn' ? target.turnId : turnId;
    waiting.dispatch = {
      state: classifyPreviousTurnDispatch({
        targetTurnId,
        queuedTurnIds: liveTypeAheadTurnIds(ds),
        delivery: targetTurnId ? ds.typeAheadDeliveryByTurnId?.get(targetTurnId) : undefined,
        cliId,
      }),
      ...(cliId ? { cliId } : {}),
    };
  }
  return waiting;
}
