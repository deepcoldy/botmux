import { createHash } from 'node:crypto';
/** Pure internal-delegation reducer. Hosts must atomically persist state and its outbox
 * under a compare-and-swap version/transaction before executing any action. This is
 * not a scheduler, durable store, authorization check, or a model parking API. */
export interface TaskContract {
  taskId: string;
  operationId: string;
  dependencies: string[];
  inputDigest: string;
  contractDigest: string;
  producerId: string;
  identityMode?: 'original_local' | 'independent_remote';
}
export interface TaskResult {
  evidence: string[];
  output: unknown;
  sideEffect: 'none' | 'confirmed' | 'unknown';
}
export interface InternalTask extends TaskContract {
  executionRevision: number;
  dependencyResults: Record<string, string>;
  resultIdentity?: string;
  attempt: number;
  status: 'pending' | 'offered' | 'running' | 'completed' | 'failed' | 'cancelled';
  result?: TaskResult;
  blocks?: Record<string, {reason: 'credential_needed'|'confirmation_needed'; request: Record<string, unknown>; acknowledged: boolean; receivedAt: number; issue?: string}>;
  resumedBlocks?: string[];
}
export interface InternalAction {
  id: string;
  kind: 'offer' | 'cancel' | 'wake_review';
  parentTaskId: string;
  planRevision: number;
  taskId?: string;
  attempt?: number;
  reviewGeneration?: number;
}
export interface InternalTaskState {
  parentTaskId: string;
  planRevision: number;
  version: number;
  reviewGeneration: number;
  phase: 'active' | 'waiting' | 'review' | 'cancelled';
  tasks: Record<string, InternalTask>;
  seenEvents: string[];
  cancellationTombstones: string[];
  /** Task IDs with dispatched or recorded effects not safe to execute again. */
  replayBarriers: string[];
  reconciledOperations: string[];
  /** Durable intent IDs survive replay. Delivery/ack status belongs to host outbox. */
  intents: string[];
}
interface EventIdentity { eventId: string; parentTaskId: string; planRevision: number }
export type InternalTaskEvent = EventIdentity & (
  | { kind: 'plan'; tasks: TaskContract[]; reuse?: Array<{ taskId: string; fromRevision: number; fromAttempt: number }> }
  | { kind: 'block'; taskId: string; attempt: number; blockId: string; reason: 'credential_needed'|'confirmation_needed'; request: Record<string, unknown>; receivedAt: number }
  | { kind: 'block_issue'; taskId: string; attempt: number; blockId: string; issue: string }
  | { kind: 'resume_block'; taskId: string; attempt: number; blockId: string }
  | { kind: 'acknowledge_block'; taskId: string; attempt: number; blockId: string }
  | { kind: 'park' }
  | { kind: 'unpark' }
  | { kind: 'reconcile'; operationId: string; reason: string }
  | { kind: 'resolve_result'; taskId: string; attempt: number; result: TaskResult }
  | { kind: 'cancel'; taskId?: string }
  | { kind: 'started'; taskId: string; attempt: number }
  | { kind: 'result'; taskId: string; attempt: number; result: TaskResult }
  | { kind: 'failed'; taskId: string; attempt: number; result?: TaskResult }
  | { kind: 'retry'; taskId: string; attempt: number }
  /** Host-only repair: the operation ledger proves every execution is
   * terminally side-effect-free, so a barrier-wedged task may recompute. */
  | { kind: 'release_no_effect'; taskId: string; reason: string }
);
export function createInternalTaskState(parentTaskId: string): InternalTaskState {
  return { parentTaskId, planRevision: 0, version: 0, reviewGeneration: 0, phase: 'active', tasks: {}, seenEvents: [], cancellationTombstones: [], replayBarriers: [], reconciledOperations: [], intents: [] };
}
const cancellationKey = (revision: number, taskId?: string) => JSON.stringify([revision, taskId ?? null]);
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function exact(value: Record<string, unknown>, fields: string[]): boolean { return Object.keys(value).every(key => fields.includes(key)); }
function canonical(value: unknown, depth = 0): string {
  if (depth > 32) throw new Error('Invalid result JSON depth');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => canonical(v, depth + 1)).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key], depth + 1)}`).join(',')}}`;
  throw new Error('Invalid result JSON');
}
export function validateInternalTaskResult(value: unknown, outcome: 'completed' | 'failed'): asserts value is TaskResult {
  if (outcome !== 'completed' && outcome !== 'failed') throw new Error('Invalid result outcome');
  if (!isRecord(value) || !exact(value, ['evidence', 'output', 'sideEffect']) || !Array.isArray(value.evidence)
    || !value.evidence.every(nonempty) || typeof value.sideEffect !== 'string'
    || !['none', 'confirmed', 'unknown'].includes(value.sideEffect) || !Object.hasOwn(value, 'output')) throw new Error('Invalid task result');
  canonical(value.output);
  if ((outcome === 'completed' || value.sideEffect !== 'unknown') && value.evidence.length === 0) throw new Error('Task result requires evidence');
}
function validateEvent(event: InternalTaskEvent): void {
  if (!isRecord(event) || !nonempty(event.eventId) || !nonempty(event.parentTaskId)
    || !Number.isSafeInteger(event.planRevision) || event.planRevision < 1) throw new Error('Invalid task event');
  const extra: Record<string, string[]> = { plan: ['tasks', 'reuse'], park: [], unpark: [], cancel: ['taskId'], started: ['taskId', 'attempt'], result: ['taskId', 'attempt', 'result'], failed: ['taskId', 'attempt', 'result'], retry: ['taskId', 'attempt'], reconcile: ['operationId', 'reason'], resolve_result: ['taskId', 'attempt', 'result'], block:['taskId','attempt','blockId','reason','request','receivedAt'], block_issue:['taskId','attempt','blockId','issue'], resume_block:['taskId','attempt','blockId'], acknowledge_block:['taskId','attempt','blockId'] , release_no_effect: ['taskId', 'reason'] };
  if (typeof event.kind !== 'string' || !Object.hasOwn(extra, event.kind) || !exact(event, ['eventId', 'parentTaskId', 'planRevision', 'kind', ...extra[event.kind]])) throw new Error('Invalid task event kind or fields');
  if (event.kind === 'plan') {
    validatePlan(event.tasks);
    if (event.reuse !== undefined && (!Array.isArray(event.reuse) || event.reuse.some(r => !isRecord(r) || !exact(r, ['taskId', 'fromRevision', 'fromAttempt']) || !nonempty(r.taskId) || !Number.isSafeInteger(r.fromRevision) || r.fromRevision < 1 || !Number.isSafeInteger(r.fromAttempt) || r.fromAttempt < 1)
      || new Set(event.reuse.map(r => r.taskId)).size !== event.reuse.length || event.reuse.some(r => !event.tasks.some(t => t.taskId === r.taskId)))) throw new Error('Invalid reuse declaration');
  } else if (event.kind === 'reconcile') {
    if (!nonempty(event.operationId) || !nonempty(event.reason)) throw new Error('Invalid reconciliation');
  } else if (event.kind === 'cancel') {
    if (event.taskId !== undefined && !nonempty(event.taskId)) throw new Error('Invalid cancel task');
  } else if (event.kind === 'release_no_effect') {
    if (!nonempty(event.taskId) || !nonempty(event.reason)) throw new Error('Invalid release_no_effect');
  } else if (event.kind !== 'park' && event.kind !== 'unpark') {
    if (!nonempty(event.taskId) || !Number.isSafeInteger(event.attempt) || event.attempt < 1) throw new Error('Invalid attempt');
    if (event.kind === 'block' || event.kind === 'block_issue' || event.kind === 'resume_block' || event.kind === 'acknowledge_block') {
      if (!nonempty(event.blockId)) throw new Error('invalid block identity');
      if (event.kind === 'block_issue' && !nonempty(event.issue)) throw new Error('invalid block issue');
      if (event.kind === 'block' && (!['credential_needed','confirmation_needed'].includes(event.reason) || !isRecord(event.request) || !Number.isSafeInteger(event.receivedAt) || event.receivedAt < 0)) throw new Error('invalid block');
    }
    if (event.kind === 'result' || event.kind === 'resolve_result' || (event.kind === 'failed' && event.result !== undefined)) {
      validateInternalTaskResult(event.result, event.kind === 'result' || event.kind === 'resolve_result' ? 'completed' : 'failed');
    }
  }
}
function sameContract(a: TaskContract, b: TaskContract): boolean {
  return a.taskId === b.taskId && a.operationId === b.operationId && a.inputDigest === b.inputDigest && a.contractDigest === b.contractDigest && a.producerId === b.producerId && a.identityMode === b.identityMode
    && canonical([...a.dependencies].sort()) === canonical([...b.dependencies].sort());
}
function validatePlan(tasks: TaskContract[]): void {
  if (!Array.isArray(tasks) || tasks.some(t => !isRecord(t) || !exact(t, ['taskId', 'operationId', 'dependencies', 'inputDigest', 'contractDigest', 'producerId', 'identityMode']) || !nonempty(t.taskId) || !nonempty(t.operationId) || !nonempty(t.inputDigest) || !nonempty(t.contractDigest) || !nonempty(t.producerId) || (t.identityMode!==undefined&&!['original_local','independent_remote'].includes(t.identityMode)) || !Array.isArray(t.dependencies) || !t.dependencies.every(nonempty) || new Set(t.dependencies).size !== t.dependencies.length)) throw new Error('Invalid task contract');
  const byId = new Map(tasks.map(task => [task.taskId, task]));
  if (byId.size !== tasks.length || tasks.some(t => !t.taskId || !t.inputDigest || !t.contractDigest || !t.producerId)) throw new Error('Invalid task contract');
  const visited = new Set<string>(), visiting = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error('Cyclic dependency');
    if (visited.has(id)) return;
    const task = byId.get(id);
    if (!task) throw new Error('Missing dependency');
    visiting.add(id); task.dependencies.forEach(visit); visiting.delete(id); visited.add(id);
  };
  tasks.forEach(t => visit(t.taskId));
}
/** Call only after host authentication and event schema validation. Rejected/stale
 * events are harmless; malformed plans throw before producing a new state. */
export function transitionInternalTask(previous: InternalTaskState, event: InternalTaskEvent): { state: InternalTaskState; actions: InternalAction[] } {
  validateEvent(event);
  if (event.parentTaskId !== previous.parentTaskId || previous.seenEvents.includes(event.eventId)) return { state: previous, actions: [] };
  const state = structuredClone(previous), actions: InternalAction[] = [];
  state.seenEvents.push(event.eventId); state.version++;
  const emit = (kind: InternalAction['kind'], task?: InternalTask, revision = task?.executionRevision ?? state.planRevision) => {
    const id = JSON.stringify([state.parentTaskId, revision, kind, task?.taskId ?? null, task?.attempt ?? null, kind === 'wake_review' ? state.reviewGeneration : null]);
    if (state.intents.includes(id)) return;
    state.intents.push(id);
    actions.push({ id, kind, parentTaskId: state.parentTaskId, planRevision: revision, ...(kind === 'wake_review' ? { reviewGeneration: state.reviewGeneration } : {}), ...(task ? { taskId: task.taskId, attempt: task.attempt } : {}) });
  };
  if (event.kind === 'reconcile') {
    if (!state.reconciledOperations.includes(event.operationId)) state.reconciledOperations.push(event.operationId);
    const blocked = new Set(Object.values(state.tasks).filter(t => t.operationId === event.operationId).map(t => t.taskId));
    let changed = true;
    while (changed) { changed = false; for (const t of Object.values(state.tasks)) if (!blocked.has(t.taskId) && t.dependencies.some(id => blocked.has(id))) { blocked.add(t.taskId); changed = true; } }
    for (const taskId of blocked) {
      const task = state.tasks[taskId];
      if (!state.reconciledOperations.includes(task.operationId)) state.reconciledOperations.push(task.operationId);
      if (task.status === 'offered' || task.status === 'running') emit('cancel', task);
      task.status = 'failed'; task.result = { evidence: task.result?.evidence ?? [], output: task.result?.output ?? null, sideEffect: 'unknown' };
      delete task.resultIdentity;
      if (!state.replayBarriers.includes(taskId)) state.replayBarriers.push(taskId);
    }
  } else if (event.kind === 'resolve_result') {
    const task = Object.hasOwn(state.tasks, event.taskId) ? state.tasks[event.taskId] : undefined;
    if (!task || state.phase === 'cancelled' || task.status === 'cancelled' || task.executionRevision !== event.planRevision || task.attempt !== event.attempt
      || [state.planRevision, task.executionRevision].some(revision => state.cancellationTombstones.includes(cancellationKey(revision, task.taskId))
        || state.cancellationTombstones.includes(cancellationKey(revision)))
      || event.result.sideEffect === 'unknown') throw new Error('stale result reconciliation');
    // This selects an already recorded successful fact; it does NOT grant retry
    // or release the operation's write fence. Only the host store can prove it.
    task.status = 'completed'; task.result = structuredClone(event.result);
    task.resultIdentity = createHash('sha256').update(canonical({ taskId: task.taskId, operationId: task.operationId,
      executionRevision: task.executionRevision, attempt: task.attempt, result: task.result })).digest('hex');
    state.reconciledOperations = state.reconciledOperations.filter(id => id !== task.operationId);
    if (state.phase === 'review') { state.reviewGeneration++; state.phase = 'active'; }
  } else if (event.kind === 'release_no_effect') {
    // Host-only repair after the operation ledger proves EVERY execution is
    // terminally side-effect-free. Release the replay barrier and let the wedged
    // current-revision task recompute; the trailing offer loop re-emits OFFER.
    state.replayBarriers = state.replayBarriers.filter(id => id !== event.taskId);
    const releaseTask = Object.hasOwn(state.tasks, event.taskId) ? state.tasks[event.taskId] : undefined;
    if (releaseTask && releaseTask.status === 'failed') {
      releaseTask.status = 'pending';
      delete releaseTask.result;
      delete releaseTask.resultIdentity;
      delete releaseTask.blocks;
      delete releaseTask.resumedBlocks;
    }
  } else if (event.kind === 'cancel') {
    const key = cancellationKey(event.planRevision, event.taskId);
    if (!state.cancellationTombstones.includes(key)) state.cancellationTombstones.push(key);
    if (event.planRevision !== state.planRevision) return { state, actions };
    for (const task of Object.values(state.tasks)) {
      if (event.taskId && event.taskId !== task.taskId) continue;
      if (task.status === 'offered' || task.status === 'running') emit('cancel', task);
      task.status = 'cancelled';
    }
    if (!event.taskId) state.phase = 'cancelled';
  } else if (event.kind === 'plan') {
    if (event.planRevision <= state.planRevision || previous.phase === 'cancelled') return { state, actions };
    validatePlan(event.tasks);
    const contracts = new Map(event.tasks.map(t => [t.taskId, t]));
    const affected = new Set<string>();
    for (const contract of event.tasks) {
      const old = Object.hasOwn(previous.tasks, contract.taskId) ? previous.tasks[contract.taskId] : undefined;
      if (!old || !sameContract(old, contract) || (old.status !== 'pending' && old.dependencies.some(id => !previous.tasks[id]?.resultIdentity || previous.tasks[id].resultIdentity !== old.dependencyResults[id]))) affected.add(contract.taskId);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const task of event.tasks) if (!affected.has(task.taskId) && task.dependencies.some(id => affected.has(id))) { affected.add(task.taskId); changed = true; }
    }
    for (const old of Object.values(state.tasks)) if ((!contracts.has(old.taskId) || affected.has(old.taskId)) && (old.status === 'offered' || old.status === 'running')) emit('cancel', old);
    state.tasks = Object.create(null) as Record<string, InternalTask>;
    state.planRevision = event.planRevision;
    state.phase = previous.phase === 'waiting' ? 'waiting' : 'active';
    const parentCancelled = state.cancellationTombstones.includes(cancellationKey(event.planRevision));
    // Build in dependency order so reuse compares actual preserved producer outputs,
    // never just plan text or model-supplied input digests.
    const build = (taskId: string): InternalTask => {
      if (Object.hasOwn(state.tasks, taskId)) return state.tasks[taskId];
      const contract = contracts.get(taskId)!;
      contract.dependencies.forEach(build);
      const old = Object.hasOwn(previous.tasks, taskId) ? previous.tasks[taskId] : undefined;
      const reuse = event.reuse?.find(r => r.taskId === taskId);
      let task: InternalTask = { ...structuredClone(contract), executionRevision: event.planRevision, dependencyResults: {}, attempt: 1, status: 'pending' };
      if (reuse) {
        if (!old || reuse.fromRevision !== old.executionRevision || reuse.fromAttempt !== old.attempt || old.status !== 'completed' || !old.result || !old.resultIdentity || old.result.sideEffect === 'unknown' || !sameContract(old, contract)
          || affected.has(taskId) || contract.dependencies.some(id => !state.tasks[id].resultIdentity || state.tasks[id].resultIdentity !== old.dependencyResults[id])) throw new Error('Unverified result reuse');
        task = structuredClone(old);
      } else if (old && sameContract(old, contract) && (old.status === 'failed' || old.status === 'cancelled')) {
        // Durable terminal outcomes survive a merely newer plan revision with
        // the same contract: an unrelated plan refresh must not silently
        // re-offer a failed-safe (sideEffect none) or cancelled task. Resuming
        // requires the explicit retry event or a changed/new contract. This is
        // intentionally independent of the dependency-identity `affected`
        // heuristic, which can otherwise mark a pre-offer cancelled task changed
        // once its dependencies settle.
        task = structuredClone(old);
      } else if (old && !affected.has(taskId) && (old.status === 'pending' || old.status === 'offered' || old.status === 'running' || (old.status === 'completed' && old.resultIdentity && old.result?.sideEffect !== 'unknown' && contract.dependencies.every(id => state.tasks[id].resultIdentity === old.dependencyResults[id])))) {
        task = structuredClone(old);
      } else if (previous.replayBarriers.includes(taskId)) {
        task.status = 'failed';
        task.result = old?.result ? structuredClone(old.result) : { evidence: [], output: null, sideEffect: 'unknown' };
      }
      if (state.reconciledOperations.includes(task.operationId) || task.dependencies.some(id => state.tasks[id].result?.sideEffect === 'unknown')) {
        if (task.status === 'offered' || task.status === 'running') emit('cancel', task);
        task.status = 'failed'; task.result = { evidence: task.result?.evidence ?? [], output: task.result?.output ?? null, sideEffect: 'unknown' }; delete task.resultIdentity;
        if (!state.replayBarriers.includes(taskId)) state.replayBarriers.push(taskId);
      }
      if (parentCancelled || state.cancellationTombstones.includes(cancellationKey(event.planRevision, taskId))) {
        if (task.status === 'offered' || task.status === 'running') emit('cancel', task);
        task.status = 'cancelled';
      }
      state.tasks[taskId] = task;
      return task;
    };
    event.tasks.forEach(t => build(t.taskId));
    if (parentCancelled) state.phase = 'cancelled';
  } else {
    if (state.phase === 'cancelled') return { state, actions };
    if (event.kind === 'unpark') {
      if (event.planRevision !== state.planRevision) return { state, actions };
      if (state.phase === 'review') state.reviewGeneration++;
      state.phase = 'active';
    } else if (event.kind === 'park') {
      if (event.planRevision !== state.planRevision) return { state, actions };
      if (state.phase === 'active') state.phase = 'waiting';
    } else {
      const task = Object.hasOwn(state.tasks, event.taskId) ? state.tasks[event.taskId] : undefined;
      if (!task || event.planRevision !== task.executionRevision || task.attempt !== event.attempt || task.status === 'cancelled' || state.reconciledOperations.includes(task.operationId)) return { state, actions };
      if (event.kind === 'block' || event.kind === 'block_issue' || event.kind === 'resume_block' || event.kind === 'acknowledge_block') {
        if (task.status !== 'offered' && task.status !== 'running') return {state,actions};
        if (event.kind === 'block') {
          if (!task.resumedBlocks?.includes(event.blockId)) {
            task.blocks ??= Object.create(null);
            const prior = Object.hasOwn(task.blocks!, event.blockId) ? task.blocks![event.blockId] : undefined;
            if (prior && (prior.reason !== event.reason || canonical(prior.request) !== canonical(event.request))) throw new Error('conflicting block identity');
            if (!prior) task.blocks![event.blockId] = {reason:event.reason,request:structuredClone(event.request),acknowledged:false,receivedAt:event.receivedAt};
          }
        } else if (event.kind === 'block_issue') {
          const block = task.blocks && Object.hasOwn(task.blocks,event.blockId) ? task.blocks[event.blockId] : undefined;
          if (!block || task.resumedBlocks?.includes(event.blockId)) return {state,actions};
          block.issue = event.issue; block.acknowledged = false;
        } else if (event.kind === 'resume_block') {
          if (task.blocks) delete task.blocks[event.blockId];
          task.resumedBlocks ??= []; if (!task.resumedBlocks.includes(event.blockId)) task.resumedBlocks.push(event.blockId);
        } else {
          const block = task.blocks && Object.hasOwn(task.blocks,event.blockId) ? task.blocks[event.blockId] : undefined;
          // A late ack can arrive after a concurrent resume removed the block.
          // Acknowledging an already-resumed block is harmless and idempotent;
          // throwing here would permanently poison the parent's durable pending.
          if (!block) return { state, actions };
          block.acknowledged = true;
          if (state.phase === 'review') { state.reviewGeneration++; state.phase = 'active'; }
        }
      } else if (event.kind === 'retry') {
        // Unknown writes require reconciliation, never blind replay.
        if (task.status !== 'failed' || task.result?.sideEffect !== 'none') return { state, actions };
        if (state.phase === 'review') { state.reviewGeneration++; state.phase = 'active'; }
        task.attempt++; task.executionRevision = state.planRevision; task.status = 'pending'; delete task.result; delete task.resultIdentity; delete task.blocks; delete task.resumedBlocks;
      } else if (event.kind === 'started') {
        if (task.status === 'offered') task.status = 'running';
      } else if (task.status === 'offered' || task.status === 'running') {
        task.status = event.kind === 'result' ? 'completed' : 'failed';
        task.result = event.result ? structuredClone(event.result) : { evidence: [], output: null, sideEffect: 'unknown' }; delete task.blocks;
        if (event.kind === 'result') task.resultIdentity = createHash('sha256').update(canonical({ taskId: task.taskId, operationId: task.operationId, executionRevision: task.executionRevision, attempt: task.attempt, result: task.result })).digest('hex');
        if (task.result.sideEffect === 'none') state.replayBarriers = state.replayBarriers.filter(id => id !== task.taskId);
      }
    }
  }
  if (state.phase === 'cancelled') return { state, actions };
  for (const task of Object.values(state.tasks).sort((a, b) => a.taskId.localeCompare(b.taskId))) {
    if (task.status === 'pending' && task.dependencies.every(id => state.tasks[id]?.status === 'completed' && state.tasks[id]?.result?.sideEffect !== 'unknown')) {
      task.dependencyResults = Object.fromEntries(task.dependencies.map(id => [id, state.tasks[id].resultIdentity!]));
      task.status = 'offered';
      if (!state.replayBarriers.includes(task.taskId)) state.replayBarriers.push(task.taskId);
      emit('offer', task);
    }
  }
  const tasks = Object.values(state.tasks);
  const needsReview = tasks.length > 0 && (tasks.every(t => t.status === 'completed') || tasks.some(t => t.status === 'failed' || t.status === 'cancelled' || t.result?.sideEffect === 'unknown' || Object.values(t.blocks ?? {}).some(b=>!b.acknowledged)));
  if (state.phase === 'waiting' && needsReview) { state.phase = 'review'; emit('wake_review'); }
  return { state, actions };
}
