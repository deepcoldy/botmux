import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import { internalTaskEventKey, isInternalTaskEnvelope, type InternalTaskEnvelope } from '../services/internal-task-protocol.js';
import { createInternalTaskState, transitionInternalTask, validateInternalTaskResult, type InternalAction, type InternalTaskEvent, type InternalTaskState, type InternalTask, type TaskResult } from './internal-task-state.js';

interface ResultFact { eventKey: string; fingerprint: string; digest: string; outcome: 'completed' | 'failed'; result: TaskResult }
interface ExecutionRecord {
  taskId: string; operationId: string; producerId: string; revision: number; attempt: number;
  inputDigest: string; contractDigest: string;
  route?: { chatId: string; rootId: string };
  facts: ResultFact[];
}
interface OperationRecord { status: 'inflight' | 'none' | 'confirmed' | 'unknown' | 'conflict'; executions: string[] }
interface RuntimeDocument {
  format: 2;
  readyEpoch: number;
  state: InternalTaskState;
  outbox: Array<{ action: InternalAction; delivered: boolean }>;
  inbound: Record<string, string>;
  executions: Record<string, ExecutionRecord>;
  operations: Record<string, OperationRecord>;
  observations: Record<string, { seq: number; kind: string }>;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const executionKey = (taskId: string, revision: number, attempt: number) => JSON.stringify([taskId, revision, attempt]);
const own = <T>(map: Record<string, T>, key: string): T | undefined => Object.hasOwn(map, key) ? map[key] : undefined;
// JSON.parse yields ordinary objects, but a planner-supplied stable key may be
// "__proto__". Assignment onto a plain object invokes the prototype setter and
// silently drops the ledger row; rebuild the flat record maps as null-prototype
// so reserved keys stay ordinary own entries.
function nullProtoRecord<T>(value: unknown): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      (out as Record<string, unknown>)[key] = (value as Record<string, unknown>)[key];
    }
  }
  return out;
}
/** Local durable execution facts and operation barriers. operationId is assigned
 * by the trusted planner from a stable business operation, never by a worker or
 * from an attempt/task/bot ID. A new task name cannot grant permission to replay.
 * Facts, state and outbox commit together. Unknown writes require reconciliation,
 * not a new attempt. No business write or model invocation is performed here. */
export class InternalTaskRuntimeStore {
  private readonly directory: string;
  private readonly readyListeners = new Set<(parentTaskId: string) => void>();
  constructor(dataDir: string, readonly receiverAppId: string) {
    if (!receiverAppId) throw new Error('missing receiver');
    this.directory = join(dataDir, 'internal-task-runtime-v1', digest(receiverAppId));
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }
  onReady(listener: (parentTaskId: string) => void): () => void {
    this.readyListeners.add(listener); return () => this.readyListeners.delete(listener);
  }
  private ready(parentTaskId: string): void {
    // Notification is not part of the successful durable transaction. Consumers
    // also use a background recovery timer, so a lost callback cannot lose work.
    for (const listener of this.readyListeners) { try { listener(parentTaskId); } catch { /* durable pending survives */ } }
  }
  private path(parentTaskId: string): string {
    if (typeof parentTaskId !== 'string' || !parentTaskId.trim()) throw new Error('invalid parent task');
    return join(this.directory, `${digest(parentTaskId)}.json`);
  }
  private read(parentTaskId: string): RuntimeDocument | undefined {
    const path = this.path(parentTaskId);
    if (!existsSync(path)) return undefined;
    const value = JSON.parse(readFileSync(path, 'utf8')) as RuntimeDocument;
    if (value.format !== 2 || value.state?.parentTaskId !== parentTaskId || !Number.isSafeInteger(value.state.version)
      || !Number.isSafeInteger(value.readyEpoch) || !Array.isArray(value.outbox) || !value.inbound || !value.observations || !value.executions || !value.operations) {
      throw new Error('unsupported/corrupt internal task runtime; refusing authority reset');
    }
    value.inbound = nullProtoRecord<string>(value.inbound);
    value.observations = nullProtoRecord<{ seq: number; kind: string }>(value.observations);
    value.executions = nullProtoRecord<ExecutionRecord>(value.executions);
    value.operations = nullProtoRecord<OperationRecord>(value.operations);
    return value;
  }
  private write(document: RuntimeDocument): void {
    atomicWriteFileSync(this.path(document.state.parentTaskId), `${JSON.stringify(document)}\n`, { durable: true, mode: 0o600, followTargetSymlink: false });
  }
  private reconcile(document: RuntimeDocument, operationId: string, reason: string, eventId: string): InternalAction[] {
    const next = transitionInternalTask(document.state, { kind: 'reconcile', eventId, parentTaskId: document.state.parentTaskId, planRevision: document.state.planRevision, operationId, reason });
    document.state = next.state;
    return next.actions;
  }
  private apply(document: RuntimeDocument, event: InternalTaskEvent): void {
    const next = transitionInternalTask(document.state, event);
    document.state = next.state;
    const queue = [...next.actions];
    while (queue.length) {
      const action = queue.shift()!;
      if (action.kind === 'offer') {
        const task = document.state.tasks[action.taskId!] as InternalTask;
        const key = executionKey(task.taskId, task.executionRevision, task.attempt);
        const operation = own(document.operations, task.operationId);
        const existing = own(document.executions, key);
        if ((operation && operation.status !== 'none' && !operation.executions.includes(key))
          || (existing && (existing.operationId !== task.operationId || existing.producerId !== task.producerId
            || existing.inputDigest !== task.inputDigest || existing.contractDigest !== task.contractDigest))) {
          queue.push(...this.reconcile(document, task.operationId, 'operation already executed or unresolved', `operation-block:${action.id}`));
          continue;
        }
        if (!existing) {
          document.executions[key] = { taskId: task.taskId, operationId: task.operationId, producerId: task.producerId,
            revision: task.executionRevision, attempt: task.attempt, inputDigest: task.inputDigest, contractDigest: task.contractDigest, facts: [] };
          document.operations[task.operationId] = { status: 'inflight', executions: [...(operation?.executions ?? []), key] };
        }
      }
      if (!document.outbox.some(row => row.action.id === action.id)) document.outbox.push({ action, delivered: false });
    }
  }
  transition(event: InternalTaskEvent, expectedVersion?: number): InternalTaskState {
    const state = withFileLockSync(this.path(event.parentTaskId), () => {
      const document = this.read(event.parentTaskId) ?? { format: 2 as const, readyEpoch: 0, state: createInternalTaskState(event.parentTaskId), outbox: [], inbound: Object.create(null), observations: Object.create(null), executions: Object.create(null), operations: Object.create(null) };
      if (expectedVersion !== undefined && document.state.version !== expectedVersion) throw new Error('internal task version conflict');
      const version = document.state.version;
      this.apply(document, event);
      if (document.state.version !== version) document.readyEpoch++;
      this.write(document); return structuredClone(document.state);
    });
    this.ready(event.parentTaskId); return state;
  }
  bindExecutionRoute(parentTaskId: string, taskId: string, planRevision: number, attempt: number, route: { producerId: string; chatId: string; rootId: string }): void {
    withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId), task = document && own(document.state.tasks, taskId);
      const record = document && own(document.executions, executionKey(taskId, planRevision, attempt));
      if (!document || !task || !record || task.executionRevision !== planRevision || task.attempt !== attempt
        || record.producerId !== route.producerId || typeof route.chatId !== 'string' || !route.chatId.trim()
        || typeof route.rootId !== 'string' || !route.rootId.trim()) throw new Error('invalid task execution route');
      if (record.route && (record.route.chatId !== route.chatId || record.route.rootId !== route.rootId)) throw new Error('task execution route conflict');
      if (!record.route) document.readyEpoch++;
      record.route = { chatId: route.chatId, rootId: route.rootId }; this.write(document);
    });
    this.ready(parentTaskId);
  }
  readyEpoch(parentTaskId: string): number { return this.read(parentTaskId)?.readyEpoch ?? 0; }
  listReadyParents(): Array<{ parentTaskId: string; epoch: number }> {
    const result: Array<{ parentTaskId: string; epoch: number }> = [];
    for (const file of readdirSync(this.directory).filter(name => name.endsWith('.json'))) {
      // Isolate a corrupt parent; it must not grant a readiness epoch or stop
      // recovery of another task. Its pending reports retain their own errors.
      try {
        const value = JSON.parse(readFileSync(join(this.directory, file), 'utf8')) as RuntimeDocument;
        // Every persisted transition/bind bumps readyEpoch from 0, so a
        // format-2 document with epoch 0/negative is semantically corrupt.
        // Skip it rather than feeding inbox.ready() an invalid epoch and
        // aborting the whole receiver's recovery sweep.
        if (value.format === 2 && typeof value.state?.parentTaskId === 'string'
          && file === `${digest(value.state.parentTaskId)}.json`
          && Number.isSafeInteger(value.readyEpoch) && value.readyEpoch >= 1) {
          result.push({ parentTaskId: value.state.parentTaskId, epoch: value.readyEpoch });
        }
      } catch { /* no readiness proof from this document */ }
    }
    return result;
  }
  snapshot(parentTaskId: string): InternalTaskState | undefined { return this.read(parentTaskId)?.state; }
  /** Read-only host reconciliation evidence; never used as authority from a worker. */
  executionFacts(parentTaskId: string): ExecutionRecord[] { return Object.values(this.read(parentTaskId)?.executions ?? {}); }
  pendingActions(parentTaskId: string): InternalAction[] {
    const document = this.read(parentTaskId);
    if (!document) return [];
    return document.outbox.filter(row => {
      if (row.delivered) return false;
      const action = row.action, state = document.state;
      if (action.kind === 'cancel') return true;
      if (state.phase === 'cancelled') return false;
      if (action.kind === 'wake_review') return action.planRevision === state.planRevision && state.phase === 'review' && action.reviewGeneration === state.reviewGeneration;
      const task = action.taskId ? own(state.tasks, action.taskId) : undefined;
      const operation = task ? own(document.operations, task.operationId) : undefined;
      return task !== undefined && action.planRevision === task.executionRevision && task.attempt === action.attempt
        && task.status === 'offered' && operation?.status === 'inflight';
    }).map(row => row.action);
  }
  markActionDelivered(parentTaskId: string, actionId: string): void {
    withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId), row = document?.outbox.find(entry => entry.action.id === actionId);
      if (!document || !row) throw new Error('unknown internal action');
      if (!row.delivered) { row.delivered = true; this.write(document); }
    });
  }
  /** Find the execution that already recorded an event key. Conflict replays
   * may rewrite taskId/revision/attempt while keeping source/target/eventId;
   * the durable fact list is the surviving event→execution link even after the
   * inbox payload is compacted. */
  private findExecutionByEvent(document: RuntimeDocument, eventKey: string): ExecutionRecord | undefined {
    return Object.values(document.executions).find(execution => execution.facts.some(fact => fact.eventKey === eventKey));
  }
  hasProcessedReport(envelope: InternalTaskEnvelope, fingerprint: string, options: ReportAttribution = {}): boolean {
    if (!isInternalTaskEnvelope(envelope) || envelope.targetAppId !== this.receiverAppId || !/^[a-f0-9]{64}$/.test(fingerprint)) return false;
    const id = options.originalIdentity;
    const parentTaskId = id?.parentTaskId ?? envelope.parentTaskId;
    const document = this.read(parentTaskId);
    if (!document) return false;
    const taskId = id?.taskId ?? envelope.taskId;
    const planRevision = id?.planRevision ?? envelope.planRevision;
    const attempt = id?.attempt ?? envelope.attempt;
    const producerId = id?.sourceAppId ?? envelope.sourceAppId;
    const chatId = id?.chatId ?? envelope.executionChatId;
    const rootId = id?.rootId ?? envelope.executionRootId;
    let execution = own(document.executions, executionKey(taskId, planRevision, attempt));
    if (!execution && options.originalEventKey) execution = this.findExecutionByEvent(document, options.originalEventKey);
    if (!execution || execution.producerId !== producerId
      || execution.route?.chatId !== chatId || execution.route?.rootId !== rootId) return false;
    const key = internalTaskEventKey(envelope);
    return own(document.inbound, key) === fingerprint || execution.facts.some(fact => fact.eventKey === key && fact.fingerprint === fingerprint);
  }
  acceptReport(envelope: InternalTaskEnvelope, fingerprint: string, options: ReportAttribution = {}): 'processed' | 'duplicate' | 'deferred' | 'rejected' {
    if (!isInternalTaskEnvelope(envelope) || envelope.targetAppId !== this.receiverAppId || !/^[a-f0-9]{64}$/.test(fingerprint)) return 'rejected';
    if (!['ACK', 'STARTED', 'HEARTBEAT', 'PROGRESS', 'RESULT'].includes(envelope.kind)) return 'deferred';
    let result: TaskResult | undefined;
    if (envelope.kind === 'RESULT') {
      const p = envelope.payload;
      if (Object.keys(p).some(k => !['outcome', 'evidence', 'output', 'sideEffect'].includes(k)) || (p.outcome !== 'completed' && p.outcome !== 'failed')) return 'rejected';
      const candidate = { evidence: p.evidence, output: p.output, sideEffect: p.sideEffect };
      try { validateInternalTaskResult(candidate, p.outcome); } catch { return 'rejected'; }
      result = candidate;
    }
    const id = options.originalIdentity;
    // A conflict replay may rewrite parent/task/root fields; the immutable
    // intake identity determines the authoritative document and execution.
    const parentTaskId = id?.parentTaskId ?? envelope.parentTaskId;
    return withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId);
      if (!document) return 'deferred';
      const taskId = id?.taskId ?? envelope.taskId;
      const planRevision = id?.planRevision ?? envelope.planRevision;
      const attempt = id?.attempt ?? envelope.attempt;
      const producerId = id?.sourceAppId ?? envelope.sourceAppId;
      const chatId = id?.chatId ?? envelope.executionChatId;
      const rootId = id?.rootId ?? envelope.executionRootId;
      const key = executionKey(taskId, planRevision, attempt);
      let execution = own(document.executions, key);
      if (!execution && options.originalEventKey) {
        // Fallback for rows accepted before the immutable identity table:
        // attribute via durable facts carrying the original event key.
        execution = this.findExecutionByEvent(document, options.originalEventKey);
      }
      if (!execution) return 'rejected';
      if (execution.producerId !== producerId) return 'rejected';
      if (!execution.route) return 'deferred';
      if (execution.route.chatId !== chatId || execution.route.rootId !== rootId) return 'rejected';
      const eventKey = internalTaskEventKey(envelope), seen = own(document.inbound, eventKey);
      if (seen === fingerprint) return 'duplicate';
      if (seen && !result) return 'rejected';
      const task = own(document.state.tasks, taskId);
      const activeExecution = task?.executionRevision === planRevision && task.attempt === attempt
        && task.operationId === execution.operationId && task.producerId === execution.producerId
        && task.status !== 'cancelled' && document.state.phase !== 'cancelled';
      const identity = { eventId: eventKey, parentTaskId, planRevision, taskId, attempt };
      if (result) {
        const outcome = envelope.payload.outcome as 'completed' | 'failed';
        const factDigest = digest(canonicalJson({ outcome, result }));
        const sameSemanticFact = execution.facts.some(f => f.digest === factDigest);
        // The inbox already persisted a fingerprint conflict for this event key
        // (a conflict-row claim carries originalEventKey). That adjudication is
        // authoritative even when the original report has not committed yet and
        // neither inbound nor facts exist: otherwise a conflict RESULT processed
        // first would be applied as a normal completion and the original report
        // later rejected, losing the reconciliation.
        const inboxAdjudicatedConflict = !!options.originalEventKey;
        const conflict = inboxAdjudicatedConflict || execution.facts.some(f => f.digest !== factDigest) || !!seen;
        if (!execution.facts.some(f => f.eventKey === eventKey && f.fingerprint === fingerprint)) execution.facts.push({ eventKey, fingerprint, digest: factDigest, outcome, result: structuredClone(result) });
        const operation = document.operations[execution.operationId];
        // A later attempt cannot downgrade an older confirmed/unknown/conflicting
        // fact to 'none'. All executions of the same business operation count.
        const facts = operation.executions.flatMap(id => document.executions[id].facts);
        if (conflict || operation.status === 'conflict') operation.status = 'conflict';
        else if (facts.some(f => f.result.sideEffect === 'unknown')) operation.status = 'unknown';
        else if (facts.some(f => f.result.sideEffect === 'confirmed')) operation.status = 'confirmed';
        else if (operation.executions.some(id => document.executions[id].facts.length === 0)) operation.status = 'inflight';
        else operation.status = 'none';
        const lateUnsafe = !activeExecution && !sameSemanticFact && (result.sideEffect !== 'none' || outcome === 'completed');
        if (conflict || lateUnsafe || operation.status === 'conflict') {
          const actions = this.reconcile(document, execution.operationId, 'conflicting or late execution fact requires reconciliation', `fact:${eventKey}:${fingerprint}`);
          for (const action of actions) if (!document.outbox.some(r => r.action.id === action.id)) document.outbox.push({ action, delivered: false });
        } else if (activeExecution && execution.facts.length === 1) {
          this.apply(document, { ...identity, kind: outcome === 'completed' ? 'result' : 'failed', result });
        }
      } else if (envelope.kind === 'STARTED' && activeExecution) this.apply(document, { ...identity, kind: 'started' });
      const observed = own(document.observations, key);
      if (!observed || envelope.seq > observed.seq) document.observations[key] = { seq: envelope.seq, kind: envelope.kind };
      if (!seen) document.inbound[eventKey] = fingerprint;
      this.write(document); return 'processed';
    });
  }
}

import type { InternalInboxClaim, InternalTaskInboxStore, InternalEventIdentity } from './internal-task-inbox-store.js';

/** Conflict attribution: the immutable original identity from intake is
 * authoritative; the rewritten envelope fields are audit-only. */
interface ReportAttribution { originalEventKey?: string; originalIdentity?: InternalEventIdentity }

export interface InternalTaskPendingInbox {
  pendingEntries(): Array<{ envelope: InternalTaskEnvelope; fingerprint: string }>;
  markProcessed(envelope: InternalTaskEnvelope, fingerprint: string): void;
  claimDue?: InternalTaskInboxStore['claimDue'];
  settle?: InternalTaskInboxStore['settle'];
}
/** Compatibility single-batch drain. Daemon uses InternalTaskConsumer, not this
 * synchronous helper. Real inboxes claim only due work; legacy test adapters have
 * no durable scheduling API and preserve their explicit marker failure behavior. */
export function drainInternalTaskInbox(inbox: InternalTaskPendingInbox, runtime: InternalTaskRuntimeStore): { processed: number; pending: number; errors?: Array<{ parentTaskId: string; eventId: string; message: string }> } {
  let processed = 0, pending = 0;
  const errors: Array<{ parentTaskId: string; eventId: string; message: string }> = [];
  const entries = inbox.claimDue && inbox.settle ? inbox.claimDue(Date.now(), 128) : inbox.pendingEntries();
  for (const entry of entries) {
    const { envelope, fingerprint } = entry;
    const claim = 'token' in entry ? entry as InternalInboxClaim : undefined;
    if (claim?.reconcileOnly && inbox.settle) {
      let recorded: boolean;
      try { recorded = runtime.hasProcessedReport(envelope, fingerprint); }
      catch (error) {
        const count = claim.reconcileAttempts ?? 1;
        inbox.settle(claim, count >= 8 ? 'suspended' : 'retryable', Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(count - 1, 16)), 'reconciliation_retry');
        errors.push({ parentTaskId: envelope.parentTaskId, eventId: envelope.eventId, message: error instanceof Error ? error.message : String(error) });
        pending++; continue;
      }
      inbox.settle(claim, recorded ? 'processed' : 'suspended', 0, recorded ? undefined : 'execution_not_recorded');
      if (recorded) processed++; else pending++;
      continue;
    }
    let outcome: ReturnType<InternalTaskRuntimeStore['acceptReport']> | 'retryable';
    try { outcome = runtime.acceptReport(envelope, fingerprint); }
    catch (error) {
      outcome = 'retryable';
      errors.push({ parentTaskId: envelope.parentTaskId, eventId: envelope.eventId, message: error instanceof Error ? error.message : String(error) });
    }
    if (outcome === 'processed' || outcome === 'duplicate') {
      if (claim && inbox.settle) inbox.settle(claim, 'processed', 0);
      else inbox.markProcessed(envelope, fingerprint);
      processed++;
    } else {
      if (claim && inbox.settle) inbox.settle(claim, outcome === 'rejected' ? 'quarantined' : claim.attempts >= 8 ? 'suspended' : outcome,
        Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(claim.attempts - 1, 16)), outcome === 'rejected' ? 'runtime_rejected' : outcome);
      if (outcome !== 'rejected') pending++;
    }
  }
  return { processed, pending, ...(errors.length ? { errors } : {}) };
}
