import { InternalTaskCapacity } from '../services/internal-task-capacity.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import { InternalAgentRegistry, validInternalAgentRequirement, type InternalAgentRequirement } from '../services/internal-agent-registry.js';
import { isInternalTaskEnvelope, isInternalTaskId } from '../services/internal-task-protocol.js';
import { InternalTaskRuntimeStore } from './internal-task-runtime-store.js';
import { createInternalTaskState, transitionInternalTask, type InternalTaskEvent, type TaskContract } from './internal-task-state.js';

export const INTERNAL_TASK_CONTROL_ROUTE = '/api/internal-tasks/control';
/** Created only by the live IPC peer verifier. Never deserialize this from CLI input. */
export interface InternalTaskCaller {
  appId: string; sessionId: string; turnId: string; userOpenId: string;
  userUnionId?: string; verifiedEmail?: string;
  chatId: string; rootId: string; messageId: string;
  replyMode?: 'plain' | 'thread' | 'quote';
  /** Exact host-frozen accepted input; data only, never authority on resume. */
  requestContext?: string;
}
export interface InternalTaskSpec {
  taskId: string; dependencies: string[]; agentAppId?: string;
  requirement: InternalAgentRequirement;
  instruction: string; input: unknown; acceptance: string[];
  /** Stable business intent (resource + action + business key), not task or attempt ID. */
  operationKey: string;
  attachments?: Array<{messageId:string;key:string;type:'image'|'file';name:string;sha256?:string;size?:number}>;
}
type Command = { action: 'agents'; requirement?: InternalAgentRequirement }
  | { action: 'plan'; parentTaskId?: string; revision: number; tasks: InternalTaskSpec[] }
  | { action: 'bind-block-ask'; parentTaskId: string; taskId: string; blockId: string; requestId: string }
  | { action: 'acknowledge-block'; parentTaskId: string; taskId: string; blockId: string; requestId: string }
  | { action: 'accept-result'; parentTaskId: string; taskId: string; expectedVersion: number; factDigest: string; evidence: string[]; requestId: string }
  | { action: 'retry'; parentTaskId: string; taskId: string; attempt: number; requestId: string }
  | { action: 'status'; parentTaskId: string }
  | { action: 'usage'; parentTaskId: string }
  | { action: 'park'; parentTaskId: string }
  | { action: 'cancel'; parentTaskId: string; taskId?: string; requestId: string };
interface ParentRecord {
  format: 1; origin: InternalTaskCaller; parentTaskId: string; acceptedAt?:number;
  revisions: Record<string, { digest: string; specs: InternalTaskSpec[]; contracts: TaskContract[]; acceptedAt?:number; requestContext?: string }>;
  pending?: InternalTaskEvent;
  /** Deterministic pending events that could never apply (e.g. a stale ack for
   * a block already resumed). Quarantined for audit so they cannot wedge every
   * later control command. Transient I/O/lock failures are NOT moved here. */
  deadPending?: Array<{ event: InternalTaskEvent; error: string; at: number }>;
}
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 65_536;
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(k => keys.includes(k));
const strings = (v: unknown): v is string[] => Array.isArray(v) && Object.keys(v).length === v.length && v.every(nonempty);
export function parseInternalTaskCommand(value: unknown): Command {
  if (!object(value)) throw new Error('invalid_internal_command');
  if (value.action === 'agents' && exact(value, ['action', 'requirement'])
    && (value.requirement === undefined || validInternalAgentRequirement(value.requirement))) return value as Command;
  if ((value.action === 'status' || value.action === 'park' || value.action === 'usage') && exact(value, ['action', 'parentTaskId']) && isInternalTaskId(value.parentTaskId)) return value as Command;
  if ((value.action === 'acknowledge-block' || value.action === 'bind-block-ask') && exact(value,['action','parentTaskId','taskId','blockId','requestId'])
    && isInternalTaskId(value.parentTaskId) && isInternalTaskId(value.taskId) && isInternalTaskId(value.requestId)
    && typeof value.blockId === 'string' && /^[a-f0-9]{64}$/.test(value.blockId)) return value as Command;
  if (value.action === 'accept-result' && exact(value,['action','parentTaskId','taskId','expectedVersion','factDigest','evidence','requestId'])
    && isInternalTaskId(value.parentTaskId) && isInternalTaskId(value.taskId) && isInternalTaskId(value.requestId)
    && Number.isSafeInteger(value.expectedVersion) && (value.expectedVersion as number) > 0 && typeof value.factDigest === 'string'
    && /^[a-f0-9]{64}$/.test(value.factDigest) && strings(value.evidence) && value.evidence.length > 0) return value as Command;
  if (value.action === 'retry' && exact(value, ['action', 'parentTaskId', 'taskId', 'attempt', 'requestId'])
    && isInternalTaskId(value.parentTaskId) && isInternalTaskId(value.taskId) && isInternalTaskId(value.requestId)
    && Number.isSafeInteger(value.attempt) && (value.attempt as number) > 0) return value as Command;
  if (value.action === 'cancel' && exact(value, ['action', 'parentTaskId', 'taskId', 'requestId']) && nonempty(value.parentTaskId)
    && nonempty(value.requestId) && (value.taskId === undefined || nonempty(value.taskId))) return value as Command;
  if (value.action !== 'plan' || !exact(value, ['action', 'parentTaskId', 'revision', 'tasks'])
    || (value.parentTaskId !== undefined && !nonempty(value.parentTaskId)) || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1
    || !Array.isArray(value.tasks) || value.tasks.length === 0 || value.tasks.length > 128 || Object.keys(value.tasks).length !== value.tasks.length) throw new Error('invalid_internal_command');
  for (const task of value.tasks) {
    if (!object(task) || !exact(task, ['taskId', 'dependencies', 'agentAppId', 'requirement', 'instruction', 'input', 'acceptance', 'operationKey', 'attachments'])
      || !isInternalTaskId(task.taskId) || !strings(task.dependencies) || !task.dependencies.every(isInternalTaskId) || !nonempty(task.instruction) || !Object.hasOwn(task, 'input')
      || !strings(task.acceptance) || !task.acceptance.length || !nonempty(task.operationKey)
      || !validInternalAgentRequirement(task.requirement) || (task.agentAppId !== undefined && !isInternalTaskId(task.agentAppId))) throw new Error('invalid_internal_task_spec');
    if (task.attachments !== undefined && (!Array.isArray(task.attachments) || task.attachments.length > 32
      || Object.keys(task.attachments).length !== task.attachments.length || !task.attachments.every(a => object(a)
        && exact(a,['messageId','key','type','name','sha256','size']) && isInternalTaskId(a.messageId) && isInternalTaskId(a.key)
        && (a.type === 'image' || a.type === 'file') && nonempty(a.name)
        && (a.sha256===undefined && a.size===undefined || typeof a.sha256==='string' && /^[a-f0-9]{64}$/.test(a.sha256) && Number.isSafeInteger(a.size) && Number(a.size)>=0 && Number(a.size)<=50*1024*1024)))) throw new Error('invalid_internal_task_attachments');
    // Reuse the strict bounded JSON wire validator, including direct callers.
    if (!isInternalTaskEnvelope({ version: 1, eventId: 'validate', kind: 'OFFER', taskId: 'validate', parentTaskId: 'validate',
      attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'source', targetAppId: 'target', executionChatId: 'chat', executionRootId: 'root', payload: task })) throw new Error('invalid_internal_task_json');
  }
  return value as Command;
}

/** User-facing entry gate is the already-admitted exact live human turn, not
 * owner/admin/assign authority. This service never reads those management gates.
 * The durable outbox is consumed separately; a plan reply is not a send receipt. */
export class InternalTaskControl {
  private readonly directory: string;
  readonly capacity:InternalTaskCapacity;
  constructor(dataDir: string, readonly appId: string, readonly registry: InternalAgentRegistry,
    readonly runtime: InternalTaskRuntimeStore) {
    this.capacity=new InternalTaskCapacity(dataDir,registry.hostId);
    this.directory = join(dataDir, 'internal-task-control-v1', hash(appId));
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }
  private path(parentTaskId: string): string { return join(this.directory, `${hash(parentTaskId)}.json`); }
  private read(parentTaskId: string): ParentRecord | undefined {
    const path = this.path(parentTaskId);
    if (!existsSync(path)) return;
    const value = JSON.parse(readFileSync(path, 'utf8')) as ParentRecord;
    if (value.format !== 1 || value.parentTaskId !== parentTaskId || !value.origin || !object(value.revisions)) throw new Error('corrupt_internal_parent');
    return value;
  }
  private write(parent: ParentRecord): void {
    atomicWriteFileSync(this.path(parent.parentTaskId), `${JSON.stringify(parent)}\n`, { durable: true, mode: 0o600, followTargetSymlink: false });
  }
  private recover(parent: ParentRecord): void {
    if (!parent.pending) return;
    try {
      this.runtime.transition(parent.pending);
    } catch (error) {
      // Only quarantine a DETERMINISTIC rejection (the pure reducer rejects the
      // event against the durable snapshot). A lock/I/O failure or an unreadable
      // runtime store is transient and must keep the pending for retry.
      if (this.isDeterministicRejection(parent)) {
        const reason = error instanceof Error ? error.message : String(error);
        parent.deadPending ??= [];
        parent.deadPending.push({ event: structuredClone(parent.pending), error: reason.slice(0, 512), at: Date.now() });
        delete parent.pending;
        this.write(parent);
        return;
      }
      throw error;
    }
    delete parent.pending; this.write(parent);
    this.capacity.syncParent(this.appId,parent.parentTaskId,this.runtime);
  }
  private isDeterministicRejection(parent: ParentRecord): boolean {
    if (!parent.pending) return false;
    let state;
    try {
      state = this.runtime.snapshot(parent.parentTaskId) ?? createInternalTaskState(parent.parentTaskId);
    } catch {
      // Runtime store unavailable/corrupt: the pending is not the cause.
      return false;
    }
    try {
      transitionInternalTask(state, parent.pending);
      return false; // pure reducer accepts it; the locked failure was transient
    } catch {
      return true;
    }
  }
  execute(caller: InternalTaskCaller, value: unknown): unknown {
    if (caller.appId !== this.appId || !['appId', 'sessionId', 'turnId', 'userOpenId', 'chatId', 'rootId', 'messageId'].every(k => nonempty(caller[k as keyof InternalTaskCaller]))) throw new Error('internal_caller_unverified');
    const command = parseInternalTaskCommand(value);
    if (command.action === 'agents') return command.requirement ? this.registry.match(command.requirement) : { agents: this.registry.list() };
    const parentTaskId = command.parentTaskId ?? `it_${hash([caller.appId, caller.sessionId, caller.turnId])}`;
    const run=()=>withFileLockSync(this.path(parentTaskId), () => {
      let parent = this.read(parentTaskId);
      if (!parent) {
        if (command.action !== 'plan' || command.revision !== 1 || command.parentTaskId !== undefined) throw new Error('unknown_internal_parent');
        parent = { format: 1, origin: structuredClone(caller), parentTaskId, acceptedAt:Date.now(), revisions: {} };
      }
      if (parent.origin.userOpenId !== caller.userOpenId || parent.origin.appId !== caller.appId
        || parent.origin.sessionId !== caller.sessionId) throw new Error('internal_parent_owner_mismatch');
      this.recover(parent);
      if (command.action === 'status' || command.action === 'park' || command.action === 'usage') return { parentTaskId, state: this.runtime.inspectSnapshot(parentTaskId), origin: parent.origin, executionFacts: this.runtime.inspectExecutionFacts(parentTaskId), deadPending: parent.deadPending ?? [] };
      if (command.action === 'accept-result') return {parentTaskId, state:this.runtime.resolveCompletedFact(parentTaskId,command.taskId,command.expectedVersion,command.factDigest,command.evidence,command.requestId)};
      if (command.action === 'bind-block-ask') {
        const state=this.runtime.snapshot(parentTaskId),task=state?.tasks[command.taskId],block=task?.blocks?.[command.blockId];
        if (!task || !block || block.reason!=='confirmation_needed' || !['running','offered'].includes(task.status)) throw new Error('unknown_confirmation_block');
        const execution=this.runtime.executionFacts(parentTaskId).find(e=>e.taskId===task.taskId && e.revision===task.executionRevision && e.attempt===task.attempt);
        if(!execution?.route)throw new Error('unbound_confirmation_block');
        return {parentTaskId,origin:structuredClone(parent.origin),task:structuredClone(task),block:structuredClone(block),route:execution.route};
      }
      if (command.action === 'acknowledge-block') {
        const state=this.runtime.snapshot(parentTaskId), task=state?.tasks[command.taskId];
        if (!state || !task) throw new Error('unknown_internal_task');
        parent.pending={kind:'acknowledge_block',parentTaskId,planRevision:task.executionRevision,taskId:task.taskId,
          attempt:task.attempt,blockId:command.blockId,eventId:`ack-block:${hash(command)}`};
      } else if (command.action === 'retry') {
        const state = this.runtime.snapshot(parentTaskId), task = state?.tasks[command.taskId];
        if (state?.seenEvents.includes(`retry:${hash(command)}`)) return { parentTaskId, state, replay: true };
        if (!state || !task || task.status !== 'failed' || task.result?.sideEffect !== 'none' || task.attempt !== command.attempt) throw new Error('internal_retry_requires_verified_no_effect');
        parent.pending = { kind: 'retry', parentTaskId, planRevision: task.executionRevision, taskId: task.taskId,
          attempt: command.attempt, eventId: `retry:${hash(command)}` };
      } else if (command.action === 'cancel') {
        const state = this.runtime.snapshot(parentTaskId);
        if (!state) throw new Error('unknown_internal_parent');
        parent.pending = { kind: 'cancel', parentTaskId, planRevision: state.planRevision, eventId: `cancel:${hash(command)}`,
          ...(command.taskId ? { taskId: command.taskId } : {}) };
      } else {
        const digest = hash(command.tasks), previous = parent.revisions[String(command.revision)];
        if (previous) {
          if (previous.digest !== digest) throw new Error('internal_revision_conflict');
          return { parentTaskId, state: this.runtime.snapshot(parentTaskId), replay: true };
        }
        const state = this.runtime.snapshot(parentTaskId) ?? createInternalTaskState(parentTaskId);
        if (command.revision !== state.planRevision + 1 || state.phase === 'cancelled') throw new Error('internal_revision_conflict');
        // Revisions may change inputs or executor, not the business identity of
        // an existing logical task. Consult all admitted plans so removing and
        // re-adding a task cannot erase an in-flight/settled operation barrier.
        // A genuinely distinct operation gets its own task and business key.
        for (const task of command.tasks) {
          for (const revision of Object.values(parent.revisions)) {
            const original = revision.specs.find(spec => spec.taskId === task.taskId);
            if (original && original.operationKey !== task.operationKey) throw new Error('internal_operation_identity_changed');
          }
        }
        const assigned=this.capacity.loads();
        const contracts = command.tasks.map(task => {
          const operationId = `op_${hash([caller.appId, caller.userOpenId, task.operationKey])}`;
          const inputDigest = hash({input:task.input,attachments:task.attachments??[]}), contractDigest = hash([task.instruction, task.acceptance, task.requirement]);
          const prior = Object.hasOwn(state.tasks, task.taskId) ? state.tasks[task.taskId] : undefined;
          const unchanged = prior && prior.operationId === operationId && prior.inputDigest === inputDigest
            && prior.contractDigest === contractDigest && hash([...prior.dependencies].sort()) === hash([...task.dependencies].sort())
            && (!task.agentAppId || task.agentAppId === prior.producerId);
          // A load/presence fluctuation is not a plan edit. Preserve an unchanged
          // branch's exact execution/result association; timeouts are separate events.
          const match = unchanged ? undefined : this.registry.match(task.requirement,{allowBusy:true});
          match?.eligible.sort((a,b)=> ((assigned.get(a.appId)??0)/(a.effectiveCapacity??a.capacity??1)+(a.load??0))-((assigned.get(b.appId)??0)/(b.effectiveCapacity??b.capacity??1)+(b.load??0)) || a.appId.localeCompare(b.appId));
          const agent = match && (task.agentAppId ? match.eligible.find(a => a.appId === task.agentAppId) : match.eligible[0]);
          const producerId = unchanged ? prior.producerId : agent?.appId;
          if(agent)assigned.set(agent.appId,(assigned.get(agent.appId)??0)+1);
          if (!producerId) throw new Error(`internal_agent_unavailable:${task.taskId}`);
          const identityMode = unchanged ? prior.identityMode : agent?.deployment==='local' ? 'original_local' as const : 'independent_remote' as const;
          if(!identityMode)throw new Error('internal_legacy_identity_contract_unverified');
          return { taskId: task.taskId, dependencies: task.dependencies, producerId, operationId, inputDigest, contractDigest, identityMode };
        });
        const event: InternalTaskEvent = { kind: 'plan', parentTaskId, planRevision: command.revision,
          eventId: `plan:${command.revision}:${digest}`, tasks: contracts };
        // Check DAG and revision before publishing metadata or dispatch intents.
        transitionInternalTask(state, event);
        parent.revisions[String(command.revision)] = { digest, specs: structuredClone(command.tasks), contracts, acceptedAt:Date.now(), ...(caller.requestContext ? { requestContext: caller.requestContext } : {}) };
        parent.pending = event;
      }
      this.write(parent); this.recover(parent);
      return { parentTaskId, state: this.runtime.snapshot(parentTaskId), delivery: 'durable_outbox' };
    });
    return command.action==='plan'?withFileLockSync(this.capacity.planningPath,run):run();
  }
  milestones(parentTaskId:string):{acceptedAt:number|null;revisions:Array<{revision:number;acceptedAt:number|null}>} {
    const parent=this.read(parentTaskId);
    return {acceptedAt:parent?.acceptedAt??null,revisions:Object.entries(parent?.revisions??{}).map(([revision,record])=>({revision:Number(revision),acceptedAt:record.acceptedAt??null}))};
  }
  /** Original caller frozen only by the authenticated host control handler. */
  origin(parentTaskId: string): InternalTaskCaller | undefined {
    const record = this.read(parentTaskId); return record ? structuredClone(record.origin) : undefined;
  }
  /** Host-only descriptor lookup; not an unrestricted user RPC. */
  task(parentTaskId: string, revision: number, taskId: string): { origin: InternalTaskCaller; spec: InternalTaskSpec; contract: TaskContract } | undefined {
    const parent = this.read(parentTaskId), plan = parent?.revisions[String(revision)];
    const spec = plan?.specs.find(t => t.taskId === taskId), contract = plan?.contracts.find(t => t.taskId === taskId);
    return parent && spec && contract ? structuredClone({ origin: parent.origin, spec, contract }) : undefined;
  }
}

/** Read-only recovery context, owned by the original app. Do not rebuild a cold
 * parent from result summaries alone or read another machine's session history. */
export function readInternalTaskRecoveryContext(dataDir: string, appId: string, parentTaskId: string): {
  originalRequest?: string; plan: {revision: number; tasks: InternalTaskSpec[]};
  amendments: Array<{revision: number; requestContext: string}>;
} {
  const path = join(dataDir, 'internal-task-control-v1', hash(appId), `${hash(parentTaskId)}.json`);
  const value = JSON.parse(readFileSync(path, 'utf8')) as ParentRecord;
  if (value.format !== 1 || value.parentTaskId !== parentTaskId || value.origin?.appId !== appId || !object(value.revisions)) throw new Error('internal_recovery_context_unavailable');
  const revisions = Object.entries(value.revisions).sort(([a],[b])=>Number(a)-Number(b));
  if (!revisions.length) throw new Error('internal_recovery_plan_unavailable');
  const [latestRevision, latest] = revisions[revisions.length-1];
  const seen = new Set([value.origin.requestContext]);
  const amendments: Array<{revision:number;requestContext:string}> = [];
  for (const [revision,row] of revisions) if (row.requestContext && !seen.has(row.requestContext)) {
    seen.add(row.requestContext); amendments.push({revision:Number(revision),requestContext:row.requestContext});
  }
  return { ...(value.origin.requestContext ? { originalRequest:value.origin.requestContext } : {}),
    plan:{revision:Number(latestRevision),tasks:latest.specs}, amendments };
}
