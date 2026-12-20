import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import type { TurnDeliveryReceipt, TurnResult } from './turn-result.js';

export interface RecoveryOutcome {
  id: string;
  appId: string;
  sourceSessionId: string;
  failedTurnId: string;
  failedAt: string;
  originalTurnId: string;
  requestId: string;
  turnId: string;
  silent: boolean;
  targetSessionId?: string;
  workerGeneration?: number;
  /** Zero-based provider continuation currently owning execution evidence. */
  recoveryAttempt?: number;
  dispatch: 'attempting' | 'accepted' | 'cancelled' | 'dispatch_unknown';
  startedAt?: number;
  execution?: TurnResult['execution'];
  output?: TurnResult['output']['status'];
  reply: { status: 'pending' | 'delivered' | 'failed' | 'unknown' | 'suppressed' | 'not_requested'; messageIds: string[] };
  attachments: { status: 'not_requested' | 'pending' | 'delivered' | 'partial' | 'unknown'; messageIds: string[] };
  fullyDelivered?: boolean;
  deliberateSilence?: boolean;
  updatedAt: number;
}
export interface RecoveryResultRef {
  id: string;
  appId: string;
  sessionId: string;
  /** Exact turn that produced this observation (a continuation may differ from the archived turn). */
  turnId: string;
  /** Canonical turnId of the archived recovery request. */
  recoveryTurnId?: string;
  recoveryAttempt?: number;
  workerGeneration: number;
}
export type RecoveryStage = 'queued' | 'running' | 'delivery_pending' | 'delivered' | 'failed' | 'cancelled' | 'needs_review' | 'completed_suppressed';
export function recoveryStage(value: RecoveryOutcome): RecoveryStage {
  if (value.execution?.status === 'failed') return 'failed';
  if (value.execution?.status === 'cancelled') return 'cancelled';
  if (value.execution?.status === 'ambiguous') return 'needs_review';
  if (value.execution?.status === 'completed') {
    if (value.reply.status === 'suppressed') return value.silent || value.deliberateSilence ? 'completed_suppressed' : 'needs_review';
    if (value.fullyDelivered && (value.reply.status === 'delivered' || value.reply.status === 'not_requested')
      && ['not_requested', 'delivered'].includes(value.attachments.status)) return 'delivered';
    if (value.reply.status === 'unknown' || value.attachments.status === 'unknown') return 'needs_review';
    return 'delivery_pending';
  }
  if (value.startedAt !== undefined) return 'running';
  if (value.dispatch === 'cancelled') return 'cancelled';
  if (value.dispatch === 'dispatch_unknown') return 'needs_review';
  return 'queued';
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\r\n\x00]/.test(value);

/** Status/receipt archive only. Never stores reply content or submits model/tool input. */
export class RecoveryOutcomeStore {
  constructor(readonly root: string, private now: () => number = Date.now) {}
  private path(id: string): string {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid_recovery_result_id');
    return join(this.root, id + '.json');
  }
  private index(app: string, session: string, turn: string): string { return join(this.root, 'turn-' + digest([app, session, turn]) + '.json'); }
  read(id: string): RecoveryOutcome | undefined {
    try {
      if (statSync(this.path(id)).size > 256 * 1024) return;
      const value = JSON.parse(readFileSync(this.path(id), 'utf8')) as RecoveryOutcome;
      if (value.id !== id || !validId(value.appId) || !validId(value.sourceSessionId) || !validId(value.failedTurnId)
        || !validId(value.requestId) || !validId(value.turnId) || !Number.isFinite(value.updatedAt)
        || !['attempting', 'accepted', 'cancelled', 'dispatch_unknown'].includes(value.dispatch)
        || typeof value.silent !== 'boolean' || !value.reply || !value.attachments
        || !['pending', 'delivered', 'failed', 'unknown', 'suppressed', 'not_requested'].includes(value.reply.status)
        || !['not_requested', 'pending', 'delivered', 'partial', 'unknown'].includes(value.attachments.status)
        || value.recoveryAttempt !== undefined && (!Number.isSafeInteger(value.recoveryAttempt) || value.recoveryAttempt < 0)
        || !Array.isArray(value.reply.messageIds) || !Array.isArray(value.attachments.messageIds)
        || value.reply.messageIds.some(id => !/^om_[A-Za-z0-9_-]+$/.test(id)) || value.attachments.messageIds.some(id => !/^om_[A-Za-z0-9_-]+$/.test(id))
        || value.execution && !['completed', 'failed', 'cancelled', 'ambiguous'].includes(value.execution.status)) return;
      return value;
    } catch { return; }
  }
  prepare(input: Pick<RecoveryOutcome, 'appId' | 'sourceSessionId' | 'failedTurnId' | 'failedAt' | 'originalTurnId' | 'requestId' | 'turnId' | 'silent'>): RecoveryOutcome {
    if (![input.appId, input.sourceSessionId, input.failedTurnId, input.originalTurnId, input.requestId, input.turnId].every(validId)
      || !Number.isFinite(Date.parse(input.failedAt))) throw new Error('invalid_recovery_result');
    const id = digest([input.appId, input.sourceSessionId, input.failedTurnId, input.failedAt, input.requestId]);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    return withFileLockSync(this.path(id), () => {
      const existing = this.read(id);
      if (!existing && existsSync(this.path(id))) throw new Error('invalid_existing_recovery_result');
      if (existing) {
        for (const field of ['appId', 'sourceSessionId', 'failedTurnId', 'failedAt', 'originalTurnId', 'requestId', 'silent'] as const) {
          if (existing[field] !== input[field]) throw new Error('recovery_result_conflict');
        }
        return existing;
      }
      const value: RecoveryOutcome = { ...input, id, dispatch: 'attempting', reply: { status: 'pending', messageIds: [] },
        attachments: { status: 'not_requested', messageIds: [] }, updatedAt: this.now() };
      atomicWriteFileSync(this.path(id), JSON.stringify(value), { mode: 0o600, durable: true, followTargetSymlink: false });
      return value;
    });
  }
  private update(id: string, use: (value: RecoveryOutcome) => void): RecoveryOutcome | undefined {
    return withFileLockSync(this.path(id), () => {
      const value = this.read(id); if (!value) return;
      use(value); value.updatedAt = this.now();
      atomicWriteFileSync(this.path(id), JSON.stringify(value), { mode: 0o600, durable: true, followTargetSymlink: false });
      return value;
    });
  }
  target(id: string, sessionId: string): void {
    const value = this.update(id, value => {
      if (value.targetSessionId && value.targetSessionId !== sessionId) throw new Error('recovery_target_conflict');
      value.targetSessionId = sessionId;
    });
    if (value) atomicWriteFileSync(this.index(value.appId, sessionId, value.turnId), JSON.stringify({ id, recoveryAttempt: 0 }), { mode: 0o600, durable: true, followTargetSymlink: false });
  }
  /** Add one exact continuation turn without changing the canonical recovery turn. */
  linkContinuation(id: string, sessionId: string, turnId: string, recoveryAttempt: number): void {
    if (!validId(turnId) || !Number.isSafeInteger(recoveryAttempt) || recoveryAttempt <= 0) throw new Error('invalid_recovery_continuation');
    const value = this.read(id);
    if (!value || value.targetSessionId !== sessionId || value.turnId === turnId) throw new Error('recovery_continuation_conflict');
    atomicWriteFileSync(this.index(value.appId, sessionId, turnId), JSON.stringify({ id, recoveryAttempt }), { mode: 0o600, durable: true, followTargetSymlink: false });
  }
  find(app: string, session: string, turn: string, generation: number): RecoveryResultRef | undefined {
    try {
      const index = JSON.parse(readFileSync(this.index(app, session, turn), 'utf8')) as { id?: unknown; recoveryAttempt?: unknown };
      if (typeof index.id !== 'string') return;
      const recoveryAttempt = index.recoveryAttempt ?? 0;
      if (!Number.isSafeInteger(recoveryAttempt) || (recoveryAttempt as number) < 0) return;
      const value = this.read(index.id);
      if (!value || value.appId !== app || value.targetSessionId !== session
        || !Number.isSafeInteger(generation) || generation <= 0) return;
      return { id: value.id, appId: app, sessionId: session, turnId: turn, workerGeneration: generation,
        ...(value.turnId !== turn ? { recoveryTurnId: value.turnId } : {}),
        ...((recoveryAttempt as number) > 0 ? { recoveryAttempt: recoveryAttempt as number } : {}) };
    } catch { return; }
  }
  dispatch(id: string, state: RecoveryOutcome['dispatch']): void { this.update(id, value => { value.dispatch = state; }); }
  private evidence(ref: RecoveryResultRef, use: (value: RecoveryOutcome) => void, start = false): void {
    if (!Number.isSafeInteger(ref.workerGeneration) || ref.workerGeneration <= 0) return;
    this.update(ref.id, value => {
      const recoveryTurnId = ref.recoveryTurnId ?? ref.turnId;
      if (value.appId !== ref.appId || value.targetSessionId !== ref.sessionId || value.turnId !== recoveryTurnId) return;
      const refAttempt = ref.recoveryAttempt ?? 0;
      const currentAttempt = value.recoveryAttempt ?? 0;
      if (refAttempt < currentAttempt || (!start && refAttempt > currentAttempt)) return;
      if (refAttempt > currentAttempt) {
        if (!start) return;
        value.recoveryAttempt = refAttempt;
        value.workerGeneration = undefined;
        value.execution = undefined;
        value.startedAt = undefined;
        value.output = undefined;
        value.deliberateSilence = false;
        // A new provider continuation owns execution from here. Actual provider
        // receipts from earlier attempts remain facts, never execution state.
      } else if (value.workerGeneration !== undefined && ref.workerGeneration !== value.workerGeneration) {
        if (!start || value.execution || ref.workerGeneration < value.workerGeneration) return;
        value.startedAt = undefined; value.output = undefined; value.deliberateSilence = false;
        // Execution can move generations; actual provider receipts remain facts.
      }
      value.workerGeneration = ref.workerGeneration; use(value);
    });
  }
  started(ref: RecoveryResultRef, at: number): void {
    if (!Number.isFinite(at) || at < 0) return;
    this.evidence(ref, value => { if (!value.execution) value.startedAt ??= at; }, true);
  }
  terminal(ref: RecoveryResultRef, execution: TurnResult['execution'], empty = false, beforeAdmission = false): void {
    this.evidence(ref, value => {
      if (value.execution) return;
      value.execution = { ...execution }; if (empty) value.output = 'empty';
      if (empty) value.deliberateSilence = true;
      if ((empty || value.silent) && !value.fullyDelivered && value.reply.messageIds.length === 0
        && value.attachments.messageIds.length === 0 && value.reply.status === 'pending'
        && value.attachments.status === 'not_requested') value.reply.status = 'suppressed';
    }, beforeAdmission);
  }
  delivery(ref: RecoveryResultRef, output: TurnResult['output'], receipt: TurnDeliveryReceipt): void {
    if (!Number.isSafeInteger(ref.workerGeneration) || ref.workerGeneration <= 0) return;
    this.update(ref.id, value => {
      const recoveryTurnId = ref.recoveryTurnId ?? ref.turnId;
      if (value.appId !== ref.appId || value.targetSessionId !== ref.sessionId || value.turnId !== recoveryTurnId) return;
      if (value.fullyDelivered && receipt.status !== 'delivered') return;
      value.output = output.status;
      const primary = receipt.messages.filter(m => m.kind === 'primary' && /^om_[A-Za-z0-9_-]+$/.test(m.messageId)).map(m => m.messageId);
      const attachments = receipt.messages.filter(m => m.kind === 'attachment' && /^om_[A-Za-z0-9_-]+$/.test(m.messageId)).map(m => m.messageId);
      value.reply.messageIds = [...new Set([...value.reply.messageIds, ...primary])].slice(0, 256);
      value.attachments.messageIds = [...new Set([...value.attachments.messageIds, ...attachments])].slice(0, 256);
      if (value.reply.messageIds.length) value.reply.status = 'delivered';
      else if (receipt.status === 'delivered' && attachments.length) value.reply.status = 'not_requested';
      else if (value.reply.status !== 'delivered'
        // Attachment-only/failed evidence cannot resolve an unknown primary.
        && !(value.reply.status === 'unknown' && receipt.status !== 'delivered')) {
        value.reply.status = receipt.status === 'partial' ? 'pending' : receipt.status === 'delivered' ? 'unknown' : receipt.status;
      }
      if (receipt.status === 'delivered' && (primary.length || attachments.length)) value.fullyDelivered = true;
      if (receipt.status === 'delivered') value.attachments.status = value.attachments.messageIds.length ? 'delivered' : 'not_requested';
      else if (value.attachments.status !== 'delivered') {
        if (receipt.status === 'partial' && (attachments.length || value.attachments.status !== 'unknown')) value.attachments.status = 'partial';
        else if (receipt.status === 'unknown') value.attachments.status = 'unknown';
      }
    });
  }
}
