import { withFileLockSync } from '../utils/file-lock.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { join } from 'node:path';
import { config } from '../config.js';
import { RecoveryOutcomeStore, recoveryStage } from '../services/recovery-outcomes.js';
import type { DaemonSession } from './types.js';
import type { FailedTurnRecord } from '../types.js';
import type { TurnDeliveryReceipt, TurnResult, TurnResultBinding } from '../services/turn-result.js';
import { logger } from '../utils/logger.js';

let archive: RecoveryOutcomeStore | undefined;
export function __testOnly_setRecoveryOutcomeStore(value?: RecoveryOutcomeStore): void { if (pump) clearInterval(pump); pump = undefined; eventCursor = undefined; pendingObservations.clear(); archive = value; }
export function recoveryOutcomeStore(): RecoveryOutcomeStore {
  return archive ??= new RecoveryOutcomeStore(join(config.session.dataDir, '.dashboard-secret.recovery-outcomes'));
}
type RecoveryObservation =
  | { kind: 'terminal'; ref: NonNullable<TurnResultBinding['recoveryResult']>; execution: TurnResult['execution']; empty?: boolean }
  | { kind: 'rejected'; ref: NonNullable<TurnResultBinding['recoveryResult']>; completedAt: string }
  | { kind: 'delivery'; ref: NonNullable<TurnResultBinding['recoveryResult']>; output: TurnResult['output']['status']; receipt: TurnDeliveryReceipt }
  | { kind: 'started'; ref: NonNullable<TurnResultBinding['recoveryResult']>; at: number };
let pump: ReturnType<typeof setInterval> | undefined;
let eventCursor: string | undefined;
const pendingObservations = new Map<string, RecoveryObservation>();
function ensurePump(): void { if (!pump) { pump = setInterval(replayRecoveryObservations, 5000); pump.unref?.(); } }
function eventRoot(): string { return recoveryOutcomeStore().root + '-events'; }
function applyObservation(value: RecoveryObservation): boolean {
  const store = recoveryOutcomeStore();
  const record = store.read(value.ref.id);
  const recoveryTurnId = value.ref.recoveryTurnId ?? value.ref.turnId;
  if (!record || record.appId !== value.ref.appId || record.targetSessionId !== value.ref.sessionId || record.turnId !== recoveryTurnId) return false;
  if (value.kind === 'terminal' || value.kind === 'rejected') {
    const refAttempt = value.ref.recoveryAttempt ?? 0;
    const currentAttempt = record.recoveryAttempt ?? 0;
    // A future continuation terminal waits for its start. An authenticated
    // pre-admission rejection has no start by definition, so its dedicated
    // observation itself advances the attempt to a cancelled terminal.
    if (refAttempt > currentAttempt) {
      if (value.kind !== 'rejected') return false;
    } else {
      if (refAttempt < currentAttempt) return true;
      if (value.kind !== 'rejected' && record.workerGeneration !== undefined
        && value.ref.workerGeneration > record.workerGeneration) return false;
    }
  }
  if (value.kind === 'terminal') store.terminal(value.ref, value.execution, value.empty);
  else if (value.kind === 'rejected') store.terminal(value.ref, {
    status: 'cancelled', completedAt: value.completedAt,
  }, false, true);
  else if (value.kind === 'started') store.started(value.ref, value.at);
  else store.delivery(value.ref, { status: value.output }, value.receipt);
  return true;
}
export function replayRecoveryObservations(): void {
  // Keep the only receipt alive even when both durable targets are temporarily
  // unavailable. These retries persist metadata; they never resend a reply.
  for (const value of [...pendingObservations.values()].slice(0, 128)) {
    try { recordObservation(value); } catch {
      // Unavailable targets must yield to later receipts in the next batch.
      const id = createHash('sha256').update(JSON.stringify(value)).digest('hex');
      pendingObservations.delete(id); pendingObservations.set(id, value);
    }
  }
  let files: string[];
  try { files = readdirSync(eventRoot()).filter(name => /^(?:[0-9]{16}-)?[a-f0-9]{64}\.json$/.test(name)).sort(); } catch { return; }
  let candidates = eventCursor ? files.filter(name => name > eventCursor!) : files;
  if (!candidates.length) { eventCursor = undefined; candidates = files; }
  const batch = candidates.slice(0, 128);
  eventCursor = batch.at(-1);
  for (const name of batch) {
    try {
      const path = join(eventRoot(), name);
      const value = JSON.parse(readFileSync(path, 'utf8')) as RecoveryObservation;
      if (applyObservation(value)) unlinkSync(path);
    } catch { /* Retain the durable observation until the archive can accept it. */ }
  }
}
function recordObservation(value: RecoveryObservation): void {
  const id = createHash('sha256').update(JSON.stringify(value)).digest('hex');
  pendingObservations.set(id, value); ensurePump();
  try { persistRecoveryObservation(value); } catch (error) {
    // A spool-only failure cannot discard an otherwise durable archive receipt.
    if (!applyObservation(value)) throw error;
  }
  pendingObservations.delete(id);
}
function persistRecoveryObservation(value: RecoveryObservation): void {
  mkdirSync(eventRoot(), { recursive: true, mode: 0o700 });
  const id = createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const path = withFileLockSync(join(eventRoot(), '.sequence'), () => {
    let sequence = 0;
    try { sequence = Number(readFileSync(join(eventRoot(), '.sequence-value'), 'utf8')); } catch {}
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('invalid_recovery_event_sequence');
    sequence++;
    atomicWriteFileSync(join(eventRoot(), '.sequence-value'), String(sequence), { mode: 0o600, durable: true });
    const path = join(eventRoot(), `${String(sequence).padStart(16, '0')}-${id}.json`);
    atomicWriteFileSync(path, JSON.stringify(value), { mode: 0o600, durable: true, followTargetSymlink: false });
    return path;
  });
  ensurePump();
  try { if (applyObservation(value)) unlinkSync(path); }
  catch { /* The journal already owns this receipt; replay after archive recovery. */ }
}
export function prepareRecoveryOutcome(ds: DaemonSession, failure: FailedTurnRecord, requestId: string, turnId: string) {
  return recoveryOutcomeStore().prepare({ appId: ds.larkAppId, sourceSessionId: ds.session.sessionId,
    failedTurnId: failure.turnId, failedAt: failure.failedAt, originalTurnId: failure.originalTurnId ?? failure.turnId,
    requestId, turnId, silent: failure.silent === true });
}
/** Bind the next exact provider-continuation turn before IPC can execute it.
 * Returns the previous routing value so a rejected enqueue can restore it. */
export function linkRecoveryOutcomeContinuation(
  session: DaemonSession, logicalTurnId: string, turnId: string, recoveryAttempt: number,
): { previous: DaemonSession['session']['failedTurnRecovery'] } | undefined {
  const previous = session.session.failedTurnRecovery;
  const recoveryLogicalTurnId = previous?.recoveryLogicalTurnId ?? previous?.turnId;
  if (!previous?.resultId || recoveryLogicalTurnId !== logicalTurnId) return;
  recoveryOutcomeStore().linkContinuation(previous.resultId, session.session.sessionId, turnId, recoveryAttempt);
  session.session.failedTurnRecovery = { ...previous, turnId, recoveryLogicalTurnId, recoveryAttempt };
  return { previous };
}
export function recoveryResultBinding(session: DaemonSession, turnId: string, generation: number | undefined): TurnResultBinding | undefined {
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0) return;
  try {
    const source = session.session.failedTurnRecovery;
    const indexed = recoveryOutcomeStore().find(session.larkAppId, session.session.sessionId, turnId, generation);
    const ref = indexed ?? (source?.turnId === turnId && source.resultId ? { id: source.resultId, appId: session.larkAppId,
      sessionId: session.session.sessionId, turnId, workerGeneration: generation,
      ...(source.recoveryAttempt ? { recoveryAttempt: source.recoveryAttempt } : {}) } : undefined);
    if (!ref) return;
    const value = recoveryOutcomeStore().read(ref.id);
    // A source-carried ref must survive a temporarily unreadable archive: the
    // observation can still be durably journaled and replayed after recovery.
    if (value && (value.appId !== session.larkAppId || value.targetSessionId !== session.session.sessionId)) return;
    const recoveryAttempt = ref.recoveryAttempt ?? 0;
    const recoveryTurnId = value?.turnId ?? source?.recoveryLogicalTurnId ?? turnId;
    const boundRef = { ...ref,
      ...(recoveryTurnId !== turnId ? { recoveryTurnId } : {}),
      ...(recoveryAttempt > 0 ? { recoveryAttempt } : {}) };
    return { ref: { botId: session.larkAppId, sessionId: session.session.sessionId, turnId }, workerGeneration: generation,
      source: { kind: 'im', platform: 'lark', chatId: session.chatId, messageId: value?.failedTurnId ?? source?.originalTurnId }, recoveryResult: boundRef };
  } catch { return; }
}
export function observeRecoveryTerminal(binding: TurnResultBinding | undefined, execution: TurnResult['execution'], empty?: boolean): boolean {
  if (!binding?.recoveryResult) return false;
  try { recordObservation({ kind: 'terminal', ref: binding.recoveryResult, execution, empty }); }
  catch (error) { logger.warn(`Recovery execution receipt unavailable: ${String(error)}`); }
  return true;
}

export function observeUnwrittenScheduledReplayRejection(ds: DaemonSession, turnId: string, generation: number): boolean {
  const replay = ds.session.failedTurnRecovery;
  if (!replay?.scheduleReplay || replay.turnId !== turnId) return true;
  const binding = recoveryResultBinding(ds, turnId, generation);
  if (!binding?.recoveryResult) return false;
  const ref = binding.recoveryResult;
  try {
    recordObservation({ kind: 'rejected', ref, completedAt: new Date().toISOString() });
    // The archive or the durable event journal now owns the rejection. Either is
    // sufficient to settle the never-started schedule binding; replay finishes
    // the archive after a temporary write outage without another worker event.
    return true;
  } catch (error) {
    logger.warn(`Recovery rejection receipt unavailable: ${String(error)}`);
  }
  const archived = recoveryOutcomeStore().read(ref.id);
  return (archived?.recoveryAttempt ?? 0) === (ref.recoveryAttempt ?? 0)
    && archived?.execution?.status === 'cancelled';
}
export function observeRecoveryDelivery(binding: TurnResultBinding | undefined, output: TurnResult['output'], receipt: TurnDeliveryReceipt): boolean {
  if (!binding?.recoveryResult) return false;
  try { recordObservation({ kind: 'delivery', ref: binding.recoveryResult, output: output.status,
    receipt: { channel: receipt.channel, status: receipt.status, messages: receipt.messages.map(message => ({ messageId: message.messageId, kind: message.kind })) } }); }
  catch (error) { logger.warn(`Recovery delivery receipt unavailable: ${String(error)}`); }
  return true;
}
export function observeRecoveryStarted(session: DaemonSession, turnId: string, generation: number, at: number): void {
  const binding = recoveryResultBinding(session, turnId, generation);
  if (!binding?.recoveryResult) return;
  try { recordObservation({ kind: 'started', ref: binding.recoveryResult, at }); }
  catch (error) { logger.warn(`Recovery start receipt unavailable: ${String(error)}`); }
}
export function recoveryOutcomeView(failure: FailedTurnRecord, appId: string, sourceSessionId: string) {
  replayRecoveryObservations();
  const id = failure.recovery?.resultId;
  if (!id) return { stage: 'unknown', reason: 'legacy_recovery_untracked' };
  const value = recoveryOutcomeStore().read(id);
  const pending = [...pendingObservations.values()].some(event => event.ref.id === id && event.ref.appId === appId);
  if (!value || value.appId !== appId || value.sourceSessionId !== sourceSessionId || value.failedTurnId !== failure.turnId
    || value.failedAt !== failure.failedAt || value.requestId !== failure.recovery?.requestId) {
    return { stage: pending ? 'needs_review' : 'unknown', reason: pending ? 'receipt_persistence_unavailable' : 'recovery_result_unavailable' };
  }
  const current = { ...value, dispatch: failure.recovery!.state };
  return { stage: pending ? 'needs_review' : recoveryStage(current), ...(pending ? { reason: 'receipt_persistence_unavailable' } : {}), dispatch: current.dispatch, execution: value.execution,
    output: value.output, reply: value.reply, attachments: value.attachments, updatedAt: value.updatedAt };
}
