import { sessionAnchorId, type DaemonSession } from './types.js';
import { traexCapacityQueueVisible } from '../adapters/cli/traex-footer.js';
import { projectExecutionActivity } from './execution-activity.js';
import type { CodexAppDispatchLedgerEntry, WorkerToDaemon } from '../types.js';

type Binding = Extract<WorkerToDaemon, { type: 'codex_app_progress_binding' }>;
type Observation = NonNullable<DaemonSession['replyExecutionStarts']> extends Map<string, infer T> ? T : never;
type RecoveredProgress = Binding & Omit<Observation, 'startedAtMs'> & { chatId: string; anchor: string; cardId?: string };
// Never insert these observations into replyExecutionStarts: delivery, reminders
// and execution accounting require a real write observed by this worker.
const restored = new WeakMap<DaemonSession, RecoveredProgress>();

function prepared(entries: readonly CodexAppDispatchLedgerEntry[] | undefined, owner: Binding) {
  let match: CodexAppDispatchLedgerEntry | undefined;
  for (const entry of entries ?? []) {
    if (entry.turnId !== owner.turnId || entry.state !== 'prepared') continue;
    if (match) return false;
    match = entry;
  }
  return match?.dispatchId === owner.dispatchId && match.dispatchAttempt === owner.dispatchAttempt
    && !match.crossChatOrigin && (!match.deliverySink || match.deliverySink === 'lark');
}

export function bindRecoveredAppProgress(ds: DaemonSession, msg: Binding, generation: number) {
  if (generation !== ds.workerGeneration || generation !== ds.session.workerGeneration
    || !msg.turnId || !msg.dispatchId || !prepared(ds.initConfig?.codexAppRecoveredDispatches, msg)
    || !prepared(ds.session.codexAppDispatchLedger, msg)) return;
  const prior = restored.get(ds);
  if (prior?.workerGeneration === generation && prior.dispatchId === msg.dispatchId) return;
  const start = msg.startedAtMs;
  restored.set(ds, { ...msg, workerGeneration: generation, chatId: ds.chatId, anchor: sessionAnchorId(ds), cardId: ds.streamCardId,
    startedAtMs: start && Number.isSafeInteger(start) && start > 0 && start <= Date.now() ? start : undefined });
}

export function recoveredAppProgress(ds: DaemonSession) {
  const p = restored.get(ds);
  if (!p || ds.session.status !== 'active' || ds.workerGeneration !== p.workerGeneration
    || ds.session.workerGeneration !== p.workerGeneration || ds.chatId !== p.chatId || sessionAnchorId(ds) !== p.anchor
    || ds.streamCardId !== p.cardId || (ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId) !== 'codex-app'
    || !prepared(ds.session.codexAppDispatchLedger, p)) return;
  const key = JSON.stringify([p.turnId, p.dispatchAttempt ?? null]);
  const previous = ds.replyExecutionStarts?.get(key);
  const terminals = ds.replyExecutionTerminals;
  if (previous?.workerGeneration === p.workerGeneration || previous?.completed
    || terminals?.has(JSON.stringify([p.workerGeneration, p.turnId, p.dispatchAttempt ?? null]))
    || terminals?.has(JSON.stringify([p.workerGeneration, p.turnId, null]))
    || ds.replyExecutionAttemptlessSupersessions?.has(JSON.stringify([p.workerGeneration, p.turnId]))) return;
  const turnId = explicitDisplayTurn(ds);
  const high = ds.turnDispatchAttemptHighWater;
  const source = ds.captureIdentity?.workerGeneration === ds.workerGeneration ? ds.captureIdentity : ds.managedTurnOrigin;
  if ((turnId && turnId !== p.turnId) || (source?.turnId && (source.turnId !== p.turnId
    || source.dispatchAttempt !== p.dispatchAttempt)) || (high?.turnId === p.turnId && high.dispatchAttempt !== p.dispatchAttempt)) return;
  return p;
}

export function displayExecution(ds: DaemonSession, turnId: string, attempt?: number) {
  const p = recoveredAppProgress(ds);
  if (p && p.turnId === turnId && p.dispatchAttempt === attempt) return p;
  return ds.replyExecutionStarts?.get(JSON.stringify([turnId, attempt ?? null]));
}

export function sessionExecutionSource(ds: DaemonSession) {
  const capture = ds.captureIdentity?.workerGeneration === ds.workerGeneration ? ds.captureIdentity : undefined;
  return recoveredAppProgress(ds) ?? capture ?? ds.managedTurnOrigin;
}

function explicitDisplayTurn(ds: DaemonSession) {
  // Mirror live pending turns and the queued/raw resolver before the retained
  // survivor. The survivor must already name the actual dispatch fallback when
  // a mixed-caller fold revokes the live pointer, so it remains valid after ACK.
  return ds.currentTurnId ?? ds.currentReplyTarget?.turnId
    ?? ds.session.queuedActivationRawTurnId
    ?? ds.pendingTurnId ?? ds.pendingRawTurnId ?? ds.session.queuedActivationTurnId
    ?? ds.session.pendingRepoSetup?.turnId ?? ds.openingDisplayTurnId;
}

export function executionDisplayTurnId(ds: DaemonSession) {
  return explicitDisplayTurn(ds) ?? recoveredAppProgress(ds)?.turnId ?? ds.session.rootMessageId;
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
  const observed = validSource && source.turnId ? displayExecution(ds, source.turnId, source.dispatchAttempt) : undefined;
  // Older runners can still supply new notes but cannot establish elapsed time.
  const execution = observed?.startedAtMs === undefined ? undefined : {
    startedAtMs: observed.startedAtMs, workerGeneration: observed.workerGeneration,
    completed: observed.completed, stage: observed.stage, lastProgressAtMs: observed.lastProgressAtMs,
  };
  return projectExecutionActivity({ status, workerGeneration: ds.workerGeneration, nowMs, execution,
    capacityQueued: validSource && (ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId) === 'traex'
      ? traexCapacityQueueVisible(ds.lastScreenContent ?? '') : false });
}
