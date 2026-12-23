import {validInternalHostUsageSummary,type InternalHostUsageSummary} from '../services/internal-task-usage-summary.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import { EXECUTION_IDLE_MS, heartbeatTime, internalTaskEventKey, isInternalTaskEnvelope, isInternalTaskId, type InternalTaskEnvelope } from '../services/internal-task-protocol.js';
import { createInternalTaskState, transitionInternalTask, validateInternalTaskResult, type InternalAction, type InternalTaskEvent, type InternalTaskState, type InternalTask, type TaskResult } from './internal-task-state.js';

interface ResultFact { eventKey: string; fingerprint: string; digest: string; outcome: 'completed' | 'failed'; result: TaskResult }
interface ExecutionRecord {
  usage?:InternalHostUsageSummary;
  taskId: string; operationId: string; producerId: string; revision: number; attempt: number;
  inputDigest: string; contractDigest: string;
  route?: { chatId: string; rootId: string };
  facts: ResultFact[];
  /** Host reception clock; worker timestamps never extend a lease. */
  stoppedAt?:number;
  offeredAt?: number; attemptedAt?: number; dispatchStartedAt?: number; lastActivityAt?: number; timedOutAt?: number;
}
interface OperationRecord { status: 'inflight' | 'none' | 'confirmed' | 'unknown' | 'conflict'; executions: string[] }
interface RuntimeDocument {
  format: 2;
  readyEpoch: number;
  state: InternalTaskState;
  outbox: Array<{ action: InternalAction; delivered: boolean; payload?: Record<string, unknown> }>;
  inbound: Record<string, string>;
  eventExecutions?: Record<string,string>;
  unattributedConflicts?:Record<string,{eventKey:string;fingerprint:string;sourceAppId:string;reason:string}>;
  executions: Record<string, ExecutionRecord>;
  operations: Record<string, OperationRecord>;
  observations: Record<string, { seq: number; kind: string }>;
  resolutions?: Array<{eventId: string; taskId: string; operationId: string; factDigest: string; evidence: string[]; factsDigest: string}>;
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
    value.eventExecutions = nullProtoRecord<string>(value.eventExecutions??{});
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
  /** Explicit main-agent acceptance of an EXISTING successful execution fact.
   * No claimed 'none' can erase an unknown write or authorize another attempt.
   * expectedVersion protects replan/late-fact races; evidence is retained for audit. */
  resolveCompletedFact(parentTaskId: string, taskId: string, expectedVersion: number, factDigest: string,
    evidence: string[], requestId: string): InternalTaskState {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || !/^[a-f0-9]{64}$/.test(factDigest)
      || !Array.isArray(evidence) || !evidence.length || Object.keys(evidence).length !== evidence.length
      || evidence.some(e => typeof e !== 'string' || !e.trim()) || typeof requestId !== 'string' || !requestId.trim()) throw new Error('invalid result reconciliation');
    const state = withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId), eventId = `accept-fact:${requestId}`;
      if (!document) throw new Error('unknown internal parent');
      const replay = document.resolutions?.find(r => r.eventId === eventId);
      if (replay) {
        if (replay.taskId !== taskId || replay.factDigest !== factDigest || canonicalJson(replay.evidence) !== canonicalJson(evidence)) throw new Error('conflicting reconciliation replay');
        return structuredClone(document.state);
      }
      if (document.state.version !== expectedVersion || document.state.phase === 'cancelled') throw new Error('stale result reconciliation');
      const task = own(document.state.tasks, taskId);
      if (!task) throw new Error('unknown internal task');
      // A late success is evidence to reconcile, never permission to undo the
      // requester's cancellation (reconcile may already have marked it failed).
      if (task.status === 'cancelled' || [document.state.planRevision, task.executionRevision].some(revision =>
        document.state.cancellationTombstones.includes(JSON.stringify([revision, taskId]))
        || document.state.cancellationTombstones.includes(JSON.stringify([revision, null])))) throw new Error('cancelled result reconciliation');
      const execution = own(document.executions, executionKey(taskId, task.executionRevision, task.attempt));
      const fact = execution?.facts.find(f => f.digest === factDigest);
      if (!execution || !fact || fact.outcome !== 'completed' || fact.result.sideEffect === 'unknown'
        || task.inputDigest !== execution.inputDigest || task.contractDigest !== execution.contractDigest
        || task.dependencies.some(id => document.state.tasks[id]?.resultIdentity !== task.dependencyResults[id])) throw new Error('no reusable successful fact');
      this.apply(document, {kind:'resolve_result', eventId, parentTaskId, planRevision:task.executionRevision,
        taskId, attempt:task.attempt, result:fact.result});
      (document.resolutions ??= []).push({eventId,taskId,operationId:task.operationId,factDigest,evidence:structuredClone(evidence),
        factsDigest:digest(canonicalJson(execution.facts))});
      document.readyEpoch++; this.write(document); return structuredClone(document.state);
    });
    this.ready(parentTaskId); return state;
  }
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
  /** Nearest program deadline; completed history has no high-frequency work. */
  nextMaintenanceAt(parentTaskId:string,now=Date.now(),idleTimeoutMs=EXECUTION_IDLE_MS):number|undefined {
    if(this.pendingActions(parentTaskId).length)return now;
    const document=this.read(parentTaskId);if(!document||document.state.phase==='cancelled')return;
    let deadline:number|undefined;
    for(const task of Object.values(document.state.tasks)){
      if(!['offered','running'].includes(task.status)||Object.keys(task.blocks??{}).length)continue;
      const e=own(document.executions,executionKey(task.taskId,task.executionRevision,task.attempt));
      const activity=e&&(e.lastActivityAt??e.offeredAt??e.attemptedAt??e.dispatchStartedAt);
      if(!e||e.timedOutAt!==undefined||activity===undefined)continue;
      const at=activity+idleTimeoutMs;deadline=deadline===undefined?at:Math.min(deadline,at);
    }
    return deadline;
  }
  /** Local preparation started; distinct from attempting any external OFFER. */
  markDispatchStarted(parentTaskId: string, actionId: string): void {
    withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId), row = document?.outbox.find(r => r.action.id === actionId);
      if (!document || !row || row.action.kind !== 'offer' || !this.pendingActions(parentTaskId).some(a => a.id === actionId)) throw new Error('stale dispatch preparation');
      const execution = own(document.executions, executionKey(row.action.taskId!, row.action.planRevision, row.action.attempt!));
      if (!execution) throw new Error('unknown dispatch execution');
      execution.dispatchStartedAt ??= Date.now(); this.write(document);
    });
  }
  markOfferAttempted(parentTaskId:string,actionId:string):void {
    withFileLockSync(this.path(parentTaskId),()=>{
      const document=this.read(parentTaskId),row=document?.outbox.find(r=>r.action.id===actionId);
      if(!document||!row||row.action.kind!=='offer'||!this.pendingActions(parentTaskId).some(a=>a.id===actionId))throw new Error('stale offer attempt');
      const execution=own(document.executions,executionKey(row.action.taskId!,row.action.planRevision,row.action.attempt!));
      if(!execution)throw new Error('unknown offer execution');execution.attemptedAt??=Date.now();this.write(document);
    });
  }
  markActionDelivered(parentTaskId: string, actionId: string): void {
    withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId), row = document?.outbox.find(entry => entry.action.id === actionId);
      if (!document || !row) throw new Error('unknown internal action');
      if (!row.delivered) {
        row.delivered = true;
        if (row.action.kind === 'offer') {
          const execution = own(document.executions, executionKey(row.action.taskId!, row.action.planRevision, row.action.attempt!));
          if (execution) execution.offeredAt ??= Date.now();
        }
        this.write(document);
      }
    });
  }
  actionPayload(parentTaskId: string, actionId: string): Record<string, unknown> | undefined {
    const payload = this.read(parentTaskId)?.outbox.find(row => row.action.id === actionId)?.payload;
    return payload ? structuredClone(payload) : undefined;
  }
  /** Freeze before the first external write. A retry must not mint a new
   * authority/artifact reference under the same provider idempotency key. */
  freezeActionPayload(parentTaskId: string, actionId: string, payload: Record<string, unknown>): Record<string, unknown> {
    if (!isInternalTaskEnvelope({ version: 1, eventId: 'validate', kind: 'OFFER', taskId: 'validate', parentTaskId: 'validate',
      attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'source', targetAppId: 'target', executionChatId: 'chat', executionRootId: 'root', payload })) throw new Error('invalid internal action payload');
    return withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId), row = document?.outbox.find(entry => entry.action.id === actionId);
      if (!document || !row || row.action.kind !== 'offer') throw new Error('unknown internal offer');
      if (!row.payload) { row.payload = structuredClone(payload); this.write(document); }
      return structuredClone(row.payload);
    });
  }
  /** Cross-parent business-operation fence, taken BEFORE an external OFFER.
   * Naming a different parent/task/producer does not make a write new. A retry
   * within the same revision needs failed/no-effect facts; a newly admitted plan
   * may recompute completed/no-effect facts. Cross-parent reuse remains blocked. */
  claimOperation(action: InternalAction): void { this.operationClaim(action,true); }
  /** Detect existing conflicts before capacity wait, without reserving new business work. */
  checkOperationClaim(action: InternalAction):void { this.operationClaim(action,false); }
  private operationClaim(action:InternalAction,reserve:boolean):void {
    if (action.kind !== 'offer' || !action.taskId || !action.attempt) throw new Error('invalid operation claim');
    const taskId=action.taskId,attempt=action.attempt;
    withFileLockSync(this.path(action.parentTaskId),()=>{
    const document = this.read(action.parentTaskId);
    const execution = document && own(document.executions, executionKey(taskId, action.planRevision, attempt));
    if (!document || !execution || !this.pendingActions(action.parentTaskId).some(a => a.id === action.id)) throw new Error('stale operation claim');
    const directory = join(this.directory, 'operations');
    if(!reserve&&!existsSync(directory))return;
    if(reserve)mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${digest(execution.operationId)}.json`);
    const binding = { parentTaskId: action.parentTaskId, taskId, revision: action.planRevision, attempt, producerId: execution.producerId };
    withFileLockSync(path, () => {
      let claims: Array<typeof binding> = [];
      if (existsSync(path)) {
        const record = JSON.parse(readFileSync(path, 'utf8')) as { format: number; operationId: string; claims: Array<typeof binding> };
        if (record.format !== 1 || record.operationId !== execution.operationId || !Array.isArray(record.claims) || !record.claims.length) throw new Error('corrupt operation authority');
        claims = record.claims;
        if (claims.some(old => canonicalJson(old) === canonicalJson(binding))) return;
        for (const old of claims) {
          const oldExecution = own(document.executions, executionKey(old.taskId, old.revision, old.attempt));
          // A host-admitted new plan may recompute a settled no-effect task
          // under the SAME original parent/task/operation. This is not a model
          // 'readonly' declaration: every prior accepted execution fact must
          // carry no-effect evidence. Completed results never authorize a retry
          // in their own revision, nor a different parent/task claiming the key.
          const revisedPlan=binding.revision>old.revision;
          if (old.parentTaskId !== binding.parentTaskId || old.taskId !== binding.taskId || !oldExecution?.facts.length
            || oldExecution.operationId!==execution.operationId || oldExecution.producerId!==old.producerId
            || oldExecution.facts.some(f => (f.outcome !== 'failed' && !(revisedPlan && f.outcome==='completed'))
              || f.result.sideEffect !== 'none' || !f.result.evidence.length)) {
            throw new Error('operation_reconciliation_required');
          }
        }
      }
      if(!reserve)return;
      atomicWriteFileSync(path, `${JSON.stringify({ format: 1, operationId: execution.operationId, claims: [...claims, binding] })}\n`,
        { durable: true, mode: 0o600, followTargetSymlink: false });
    });
    });
  }
  /** Program-only watchdog. Expiry proves loss of liveness, NOT no side effect.
   * Retain a host observation, cancel the original execution and wake for
   * reconciliation. Late worker facts still pass through normal conflict audit. */
  expireExecutions(parentTaskId: string, now = Date.now(), idleTimeoutMs = EXECUTION_IDLE_MS): number {
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1) throw new Error('invalid execution timeout');
    const expired = withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId); if (!document || document.state.phase === 'cancelled') return 0;
      let count = 0;
      for (const task of Object.values(document.state.tasks)) {
        if ((task.status !== 'offered' && task.status !== 'running') || Object.keys(task.blocks ?? {}).length > 0) continue;
        const key = executionKey(task.taskId, task.executionRevision, task.attempt), execution = own(document.executions, key);
        const activity = execution && (execution.lastActivityAt ?? execution.offeredAt ?? execution.attemptedAt ?? execution.dispatchStartedAt);
        if (!execution || execution.timedOutAt !== undefined || activity === undefined || now - activity < idleTimeoutMs) continue;
        execution.timedOutAt = now;
        const eventId = `host-timeout:${key}`;
        const result: TaskResult = { evidence: [`Host observed no new authenticated activity since ${activity}`],
          output: { reason: execution.attemptedAt === undefined && execution.offeredAt === undefined
            ? 'dispatch_preparation_liveness_unknown' : 'execution_liveness_unknown', observedAt: now, lastActivityAt: activity }, sideEffect: 'unknown' };
        const fingerprint = digest(canonicalJson(result));
        execution.facts.push({ eventKey: eventId, fingerprint, digest: digest(canonicalJson({outcome:'failed',result})), outcome: 'failed', result });
        document.operations[execution.operationId].status = 'unknown';
        for (const action of this.reconcile(document, execution.operationId, 'execution liveness expired; effects unknown', eventId)) {
          if (!document.outbox.some(row => row.action.id === action.id)) document.outbox.push({ action, delivered: false });
        }
        count++;
      }
      if (count) { document.readyEpoch++; this.write(document); }
      return count;
    });
    if (expired) this.ready(parentTaskId);
    return expired;
  }
  /** Original event ownership wins even when the conflicting body names another
   * valid execution. All reports (including PROGRESS) retain this compact link. */
  private findExecutionByEvent(document:RuntimeDocument,key:string):ExecutionRecord|undefined {
    const id=document.eventExecutions && own(document.eventExecutions,key);
    return id ? own(document.executions,id) : Object.values(document.executions).find(e=>e.facts.some(f=>f.eventKey===key));
  }
  hasProcessedReport(envelope:InternalTaskEnvelope,fingerprint:string,options:ReportAttribution={}):boolean {
    if(!isInternalTaskEnvelope(envelope)||envelope.targetAppId!==this.receiverAppId||!/^[a-f0-9]{64}$/.test(fingerprint))return false;
    const document=this.read(options.originalIdentity?.parentTaskId??options.originalParentTaskId??envelope.parentTaskId);if(!document)return false;
    const key=internalTaskEventKey(envelope);
    if(options.originalEventKey && options.originalEventKey!==key)return false;
    if(options.originalEventKey && own(document.unattributedConflicts??{},digest(canonicalJson([key,fingerprint]))))return true;
    const id=options.originalIdentity;
    if(id&&(!options.originalEventKey||id.sourceAppId!==envelope.sourceAppId))return false;
    const execution=id?own(document.executions,executionKey(id.taskId,id.planRevision,id.attempt)):options.originalEventKey?this.findExecutionByEvent(document,options.originalEventKey):own(document.executions,executionKey(envelope.taskId,envelope.planRevision,envelope.attempt));
    if(!execution||execution.producerId!==envelope.sourceAppId||!execution.route)return false;
    if(id&&(execution.route.chatId!==id.chatId||execution.route.rootId!==id.rootId))return false;
    if(!options.originalEventKey&&(execution.route.chatId!==envelope.executionChatId||execution.route.rootId!==envelope.executionRootId))return false;
    return own(document.inbound,key)===fingerprint||execution.facts.some(f=>f.eventKey===key&&f.fingerprint===fingerprint);
  }
  acceptReport(envelope: InternalTaskEnvelope, fingerprint: string, options:ReportAttribution={}): 'processed' | 'duplicate' | 'deferred' | 'rejected' {
    if (!isInternalTaskEnvelope(envelope) || envelope.targetAppId !== this.receiverAppId || !/^[a-f0-9]{64}$/.test(fingerprint)) return 'rejected';
    if (!['ACK', 'STARTED', 'HEARTBEAT', 'PROGRESS', 'RESULT', 'BLOCKED', 'RESUMED', 'USAGE', 'STOPPED'].includes(envelope.kind)) return 'deferred';
    if(envelope.kind==='STOPPED'){
      const p=envelope.payload;
      if(options.originalEventKey||Object.keys(p).length!==3||Object.keys(p).some(k=>!['reason','workerGeneration','turnId'].includes(k))
        ||!['native_terminal','native_close','never_started'].includes(p.reason as string)
        ||(p.reason==='never_started' ? p.workerGeneration!==null||p.turnId!==null
          : !Number.isSafeInteger(p.workerGeneration)||Number(p.workerGeneration)<1||!isInternalTaskId(p.turnId)))return 'rejected';
    }
    if(envelope.kind==='USAGE'&&!validInternalHostUsageSummary(envelope.payload))return 'rejected';
    if (envelope.kind === 'BLOCKED' || envelope.kind === 'RESUMED') {
      const p = envelope.payload;
      if (typeof p.blockId !== 'string' || !/^[a-f0-9]{64}$/.test(p.blockId)
        || Object.keys(p).some(k=>!(envelope.kind==='BLOCKED'?['blockId','reason','request']:['blockId']).includes(k))) return 'rejected';
      if (envelope.kind==='BLOCKED') {
        const r=p.request;
        if (!['credential_needed','confirmation_needed'].includes(p.reason as string) || !r || typeof r!=='object' || Array.isArray(r)) return 'rejected';
        const request=r as Record<string,unknown>;
        if (Object.keys(request).some(k=>!['kind','provider','scopes','tenant','question'].includes(k))
          || request.kind !== (p.reason==='credential_needed'?'authentication':'confirmation')
          || request.provider !== undefined && !['lark-cli','bytedcli','meego','codebase','bitscli'].includes(request.provider as string)
          || request.scopes !== undefined && (!Array.isArray(request.scopes) || !request.scopes.every(s=>typeof s==='string' && s.trim()))
          || request.tenant !== undefined && (typeof request.tenant!=='string' || !request.tenant.trim())
          || request.question !== undefined && (typeof request.question!=='string' || !request.question.trim())) return 'rejected';
      }
    }
    let result: TaskResult | undefined;
    let resultOutcome: 'completed'|'failed'|undefined;
    if (envelope.kind === 'RESULT') {
      const p=envelope.payload;
      try {
        if(Object.keys(p).some(k=>!['outcome','evidence','output','sideEffect'].includes(k))||(p.outcome!=='completed'&&p.outcome!=='failed'))throw new Error('invalid result');
        const candidate={evidence:p.evidence,output:p.output,sideEffect:p.sideEffect};
        validateInternalTaskResult(candidate,p.outcome);result=candidate;resultOutcome=p.outcome;
      } catch {
        if(!options.originalEventKey)return 'rejected';
        // Never fetch an attacker-rewritten artifact route just to establish a
        // fingerprint conflict. Preserve an explicit unknown fact on its owner.
        result={evidence:['Conflicting report payload retained in durable inbox'],output:null,sideEffect:'unknown'};resultOutcome='failed';
      }
    }
    const id=options.originalIdentity;
    if(id&&(!options.originalEventKey||id.sourceAppId!==envelope.sourceAppId))return 'rejected';
    const parentTaskId=id?.parentTaskId??options.originalParentTaskId??envelope.parentTaskId;
    if(options.originalEventKey && options.originalEventKey!==internalTaskEventKey(envelope))return 'rejected';
    let changed = false;
    const outcome = withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId);
      if (!document) return 'deferred';
      const originalExecution=this.findExecutionByEvent(document,options.originalEventKey??internalTaskEventKey(envelope));
      const execution = id?own(document.executions,executionKey(id.taskId,id.planRevision,id.attempt)):originalExecution??(options.originalEventKey?undefined:own(document.executions,executionKey(envelope.taskId,envelope.planRevision,envelope.attempt)));
      if(!execution && options.originalEventKey && own(document.inbound,options.originalEventKey)){
        // Legacy compact PROGRESS may retain its event+parent but no execution
        // link. Never let the altered body choose an operation, and never keep
        // advancing this parent while silently suspending the conflict.
        const conflictId=digest(canonicalJson([options.originalEventKey,fingerprint]));
        if(own(document.unattributedConflicts??{},conflictId))return 'duplicate';
        document.unattributedConflicts??=Object.create(null);
        document.unattributedConflicts![conflictId]={eventKey:options.originalEventKey,fingerprint,sourceAppId:envelope.sourceAppId,
          reason:'legacy_event_execution_unproven_parent_frozen'};
        for(const operationId of new Set(Object.values(document.state.tasks).map(t=>t.operationId))){
          const actions=this.reconcile(document,operationId,'unattributed conflicting report: original execution proof unavailable',`unattributed:${conflictId}:${operationId}`);
          for(const action of actions)if(!document.outbox.some(r=>r.action.id===action.id))document.outbox.push({action,delivered:false});
        }
        document.readyEpoch++;changed=true;this.write(document);return 'processed';
      }
      if (!execution) return options.originalEventKey?'deferred':'rejected';
      const key=executionKey(execution.taskId,execution.revision,execution.attempt);
      if (execution.producerId !== envelope.sourceAppId) return 'rejected';
      if (!execution.route) return 'deferred';
      if (!options.originalEventKey && !originalExecution && (execution.route.chatId !== envelope.executionChatId || execution.route.rootId !== envelope.executionRootId)) return 'rejected';
      if(id&&(execution.route.chatId!==id.chatId||execution.route.rootId!==id.rootId))return 'rejected';
      if(options.originalEventKey && !id && !own(document.inbound,options.originalEventKey))return 'deferred';
      const eventKey = internalTaskEventKey(envelope), seen = own(document.inbound, eventKey);
      if (seen === fingerprint) return 'duplicate';
      if (seen && !result) return 'rejected';
      if(envelope.kind==='STOPPED'){
        if(execution.route.chatId!==envelope.executionChatId||execution.route.rootId!==envelope.executionRootId)return 'rejected';
        execution.stoppedAt??=Date.now();document.inbound[eventKey]=fingerprint;
        (document.eventExecutions??=Object.create(null))[eventKey]=key;document.readyEpoch++;changed=true;this.write(document);return 'processed' as const;
      }
      if(envelope.kind==='USAGE'){
        const summary=envelope.payload as unknown as InternalHostUsageSummary;
        if(execution.usage && (execution.usage.sessionId!==summary.sessionId || execution.usage.hostId!==summary.hostId))return 'rejected';
        if(execution.usage?.snapshotAt===summary.snapshotAt && canonicalJson(execution.usage)!==canonicalJson(summary))return 'rejected';
        if(!execution.usage||(execution.usage.snapshotAt<summary.snapshotAt&&(summary.observed!==null||execution.usage.observed===null)))execution.usage=structuredClone(summary);
        document.inbound[eventKey]=fingerprint;(document.eventExecutions??=Object.create(null))[eventKey]=key;this.write(document);return 'processed' as const;
      }
      const task = own(document.state.tasks, execution.taskId);
      const activeExecution = task?.executionRevision === execution.revision && task.attempt === execution.attempt
        && task.operationId === execution.operationId && task.producerId === execution.producerId
        && task.status !== 'cancelled' && document.state.phase !== 'cancelled';
      const previousVersion = document.state.version, previousOutbox = document.outbox.length;
      const identity = { eventId: eventKey, parentTaskId, planRevision: execution.revision, taskId: execution.taskId, attempt: execution.attempt };
      if (result) {
        const outcome = resultOutcome!;
        const factDigest = digest(canonicalJson({ outcome, result }));
        const sameSemanticFact = execution.facts.some(f => f.digest === factDigest);
        const conflict = !!options.originalEventKey || execution.facts.some(f => f.digest !== factDigest) || !!seen;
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
        let reconciledNow = false;
        if (conflict || lateUnsafe || operation.status === 'conflict') {
          const actions = this.reconcile(document, execution.operationId, 'conflicting or late execution fact requires reconciliation', `fact:${eventKey}:${fingerprint}`);
          for (const action of actions) if (!document.outbox.some(r => r.action.id === action.id)) document.outbox.push({ action, delivered: false });
          reconciledNow = true;
        } else if (activeExecution && execution.facts.length === 1) {
          this.apply(document, { ...identity, kind: outcome === 'completed' ? 'result' : 'failed', result });
        }
        // F2 repair: the operation ledger proves EVERY execution is terminally
        // side-effect-free (status 'none' excludes confirmed/unknown/conflict and
        // any in-flight execution without a terminal fact) and this fact did not
        // trigger reconciliation. If the current task was wedged failed-unknown
        // by an in-flight contract change + replay barrier, release the barrier
        // and recompute the current contract. Never fire on a single old none
        // fact, a reconciled operation, or while any attempt is live.
        if (!reconciledNow && !conflict && !lateUnsafe && operation.status === 'none'
          && !document.state.reconciledOperations.includes(execution.operationId)) {
          const wedgeTask = own(document.state.tasks, execution.taskId);
          if (wedgeTask && wedgeTask.operationId === execution.operationId
            && wedgeTask.status === 'failed' && wedgeTask.result?.sideEffect === 'unknown'
            && document.state.replayBarriers.includes(execution.taskId)) {
            this.apply(document, {
              kind: 'release_no_effect', eventId: `release-no-effect:${execution.operationId}:${fingerprint}`,
              parentTaskId, planRevision: document.state.planRevision, taskId: execution.taskId,
              reason: 'all executions proven terminally side-effect-free',
            } as InternalTaskEvent);
          }
        }
      } else if (envelope.kind === 'STARTED' && activeExecution) this.apply(document, { ...identity, kind: 'started' });
      else if ((envelope.kind === 'BLOCKED' || envelope.kind === 'RESUMED') && activeExecution) {
        const p=envelope.payload;
        this.apply(document,envelope.kind==='BLOCKED' ? {...identity,kind:'block',blockId:p.blockId as string,
          reason:p.reason as 'credential_needed'|'confirmation_needed', request:p.request as Record<string,unknown>, receivedAt:Date.now()}
          : {...identity,kind:'resume_block',blockId:p.blockId as string});
      }
      const observed = own(document.observations, key);
      const now = Date.now();
      const activity = envelope.kind === 'HEARTBEAT' ? heartbeatTime(envelope, now) : now;
      if (activity !== undefined && (!observed || envelope.seq > observed.seq)) {
        document.observations[key] = { seq: envelope.seq, kind: envelope.kind };
        execution.lastActivityAt = Math.max(activity, execution.lastActivityAt ?? execution.offeredAt
          ?? execution.attemptedAt ?? execution.dispatchStartedAt ?? 0);
      }
      if (!seen) document.inbound[eventKey] = fingerprint;
      (document.eventExecutions??=Object.create(null))[eventKey]??=key;
      changed = !!result || document.state.version !== previousVersion || document.outbox.length !== previousOutbox;
      if (changed) document.readyEpoch++;
      this.write(document); return 'processed' as const;
    });
    // Listener work may re-read the store, so never invoke it under its lock.
    if (changed) this.ready(parentTaskId);
    return outcome;
  }
}

import type { InternalInboxClaim, InternalTaskInboxStore,InternalEventIdentity } from './internal-task-inbox-store.js';
interface ReportAttribution {originalEventKey?:string;originalParentTaskId?:string;originalIdentity?:InternalEventIdentity}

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
      try { recorded = runtime.hasProcessedReport(envelope, fingerprint,{originalEventKey:claim?.conflictOriginalKey,originalParentTaskId:claim?.conflictOriginalParentId,originalIdentity:claim?.originalIdentity}); }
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
    try { outcome = runtime.acceptReport(envelope, fingerprint,{originalEventKey:claim?.conflictOriginalKey,originalParentTaskId:claim?.conflictOriginalParentId,originalIdentity:claim?.originalIdentity}); }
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
