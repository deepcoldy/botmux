import {validInternalHostUsageSummary,type InternalHostUsageSummary} from '../services/internal-task-usage-summary.js';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
const MAX_RUNTIME_DOCUMENT_WRITE_BYTES = 16 * 1024 * 1024;
const MAX_RUNTIME_LIFECYCLE_BYTES = 17 * 1024 * 1024;
const MAX_RUNTIME_DOCUMENT_RECOVERY_BYTES = 64 * 1024 * 1024;
const MAX_OPERATION_AUTHORITY_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_OPERATION_AUTHORITY_RECOVERY_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const CORRUPT_RUNTIME_ERROR = 'unsupported/corrupt internal task runtime; refusing authority reset';
const CORRUPT_OPERATION_ERROR = 'corrupt operation authority';
const RUNTIME_RECOVERY_REQUIRED_ERROR = 'internal task runtime exceeds 16 MiB write limit; read-only recovery required before mutations';
const RUNTIME_WRITE_LIMIT_ERROR = 'internal task runtime exceeds 16 MiB write limit; mutation rejected and previous document preserved';
const RUNTIME_LIFECYCLE_WRITE_LIMIT_ERROR = 'internal task runtime exceeds 17 MiB lifecycle limit; delivery/watchdog record rejected and previous document preserved';
const OPERATION_AUTHORITY_WRITE_LIMIT_ERROR = 'operation authority exceeds 2 MiB write limit; claim rejected and previous barrier preserved';
const runtimeDocumentBytes = new WeakMap<RuntimeDocument, number>();
const VALID_PHASES = new Set(['active', 'waiting', 'review', 'cancelled']);
const VALID_TASK_STATUSES = new Set(['pending', 'offered', 'running', 'completed', 'failed', 'cancelled']);
const VALID_ACTION_KINDS = new Set(['offer', 'cancel', 'wake_review']);
const VALID_OPERATION_STATUSES = new Set(['inflight', 'none', 'confirmed', 'unknown', 'conflict']);
const VALID_SIDE_EFFECTS = new Set(['none', 'confirmed', 'unknown']);
const VALID_OUTCOMES = new Set(['completed', 'failed']);

interface OperationClaimBinding {
  parentTaskId: string;
  taskId: string;
  revision: number;
  attempt: number;
  producerId: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function assertSafeDirectory(dirPath: string, allowMissing = false): boolean {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && allowMissing) return false;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error('refusing symlink directory in internal task runtime store');
  if (!stat.isDirectory()) throw new Error('refusing non-directory path in internal task runtime store');
  return true;
}

function ensureSafeDirectory(dirPath: string): void {
  if (!assertSafeDirectory(dirPath, true)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    assertSafeDirectory(dirPath, false);
  }
}

function assertSafeWriteTarget(targetPath: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error('refusing symlink in internal task runtime store');
  if (!stat.isFile()) throw new Error('refusing non-regular file in internal task runtime store');
}

function readRegularFileNoFollowSync(filePath: string, maxBytes: number): string | undefined {
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (lst.isSymbolicLink()) throw new Error('refusing symlink in internal task runtime store');
  if (!lst.isFile()) throw new Error('refusing non-regular file in internal task runtime store');
  const flags = constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW | constants.O_NONBLOCK));
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'EMLINK') throw new Error('refusing symlink in internal task runtime store');
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('refusing non-regular file in internal task runtime store');
    if (st.size > maxBytes) throw new Error('internal task runtime file exceeds maximum size');
    const chunks: Buffer[] = [];
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, maxBytes + 1)));
    let total = 0;
    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw new Error('internal task runtime file exceeds maximum size');
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function assertWriteSize(serialized: string, maxBytes: number, errorMessage: string): void {
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) throw new Error(errorMessage);
}

// JSON.parse yields ordinary objects, but a planner-supplied stable key may be
// "__proto__". Assignment onto a plain object invokes the prototype setter and
// silently drops the ledger row; rebuild the flat record maps as null-prototype
// so reserved keys stay ordinary own entries.
function nullProtoRecord<T>(value: unknown): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      (out as Record<string, unknown>)[key] = value[key];
    }
  }
  return out;
}

function parseValidatedRuntimeDocument(raw: string, expectedParentTaskId: string): RuntimeDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(CORRUPT_RUNTIME_ERROR);
  }
  if (!isPlainObject(parsed)) throw new Error(CORRUPT_RUNTIME_ERROR);
  if (parsed.format !== 2
    || !Number.isSafeInteger(parsed.readyEpoch) || (parsed.readyEpoch as number) < 0
    || !isPlainObject(parsed.state)
    || !Array.isArray(parsed.outbox)
    || !isPlainObject(parsed.inbound)
    || !isPlainObject(parsed.observations)
    || !isPlainObject(parsed.executions)
    || !isPlainObject(parsed.operations)
    || (parsed.eventExecutions !== undefined && !isPlainObject(parsed.eventExecutions))
    || (parsed.unattributedConflicts !== undefined && !isPlainObject(parsed.unattributedConflicts))
    || (parsed.resolutions !== undefined && !Array.isArray(parsed.resolutions))) {
    throw new Error(CORRUPT_RUNTIME_ERROR);
  }
  const state = parsed.state;
  if (state.parentTaskId !== expectedParentTaskId
    || !Number.isSafeInteger(state.version) || (state.version as number) < 0
    || !Number.isSafeInteger(state.planRevision) || (state.planRevision as number) < 0
    || !Number.isSafeInteger(state.reviewGeneration) || (state.reviewGeneration as number) < 0
    || typeof state.phase !== 'string' || !VALID_PHASES.has(state.phase)
    || !isPlainObject(state.tasks)
    || !isStringArray(state.seenEvents)
    || !isStringArray(state.cancellationTombstones)
    || !isStringArray(state.replayBarriers)
    || !isStringArray(state.reconciledOperations)
    || !isStringArray(state.intents)) {
    throw new Error(CORRUPT_RUNTIME_ERROR);
  }
  const tasks = nullProtoRecord<InternalTask>(state.tasks);
  for (const [taskKey, task] of Object.entries(tasks)) {
    if (!isPlainObject(task)
      || typeof task.taskId !== 'string' || !task.taskId
      || task.taskId !== taskKey
      || typeof task.operationId !== 'string' || !task.operationId
      || typeof task.producerId !== 'string' || !task.producerId
      || typeof task.inputDigest !== 'string'
      || typeof task.contractDigest !== 'string'
      || !Number.isSafeInteger(task.executionRevision) || task.executionRevision < 1
      || !Number.isSafeInteger(task.attempt) || task.attempt < 1
      || typeof task.status !== 'string' || !VALID_TASK_STATUSES.has(task.status)
      || !isStringArray(task.dependencies)
      || !isPlainObject(task.dependencyResults)
      || Object.values(task.dependencyResults).some(v => typeof v !== 'string')
      || (task.blocks !== undefined && !isPlainObject(task.blocks))) {
      throw new Error(CORRUPT_RUNTIME_ERROR);
    }
    task.dependencyResults = nullProtoRecord<string>(task.dependencyResults);
    if (task.blocks !== undefined) task.blocks = nullProtoRecord(task.blocks);
  }
  state.tasks = tasks;

  for (const row of parsed.outbox) {
    if (!isPlainObject(row)
      || typeof row.delivered !== 'boolean'
      || !isPlainObject(row.action)
      || typeof row.action.id !== 'string' || !row.action.id
      || typeof row.action.kind !== 'string' || !VALID_ACTION_KINDS.has(row.action.kind)
      || (row.payload !== undefined && !isPlainObject(row.payload))) {
      throw new Error(CORRUPT_RUNTIME_ERROR);
    }
  }

  const inbound = nullProtoRecord<string>(parsed.inbound);
  for (const val of Object.values(inbound)) {
    if (typeof val !== 'string') throw new Error(CORRUPT_RUNTIME_ERROR);
  }

  const eventExecutions = nullProtoRecord<string>(parsed.eventExecutions ?? {});
  for (const val of Object.values(eventExecutions)) {
    if (typeof val !== 'string') throw new Error(CORRUPT_RUNTIME_ERROR);
  }

  let unattributedConflicts: RuntimeDocument['unattributedConflicts'];
  if (parsed.unattributedConflicts !== undefined) {
    unattributedConflicts = nullProtoRecord(parsed.unattributedConflicts);
    for (const entry of Object.values(unattributedConflicts)) {
      if (!isPlainObject(entry)
        || typeof entry.eventKey !== 'string'
        || typeof entry.fingerprint !== 'string'
        || typeof entry.sourceAppId !== 'string'
        || typeof entry.reason !== 'string') {
        throw new Error(CORRUPT_RUNTIME_ERROR);
      }
    }
  }

  const observations = nullProtoRecord<{ seq: number; kind: string }>(parsed.observations);
  for (const entry of Object.values(observations)) {
    if (!isPlainObject(entry) || !Number.isSafeInteger(entry.seq) || typeof entry.kind !== 'string') {
      throw new Error(CORRUPT_RUNTIME_ERROR);
    }
  }

  if (parsed.resolutions !== undefined) {
    for (const entry of parsed.resolutions) {
      if (!isPlainObject(entry)
        || typeof entry.eventId !== 'string'
        || typeof entry.taskId !== 'string'
        || typeof entry.operationId !== 'string'
        || typeof entry.factDigest !== 'string'
        || typeof entry.factsDigest !== 'string'
        || !isStringArray(entry.evidence)) {
        throw new Error(CORRUPT_RUNTIME_ERROR);
      }
    }
  }

  const executions = nullProtoRecord<ExecutionRecord>(parsed.executions);
  for (const [key, exec] of Object.entries(executions)) {
    if (!isPlainObject(exec)
      || typeof exec.taskId !== 'string' || !exec.taskId
      || typeof exec.operationId !== 'string' || !exec.operationId
      || typeof exec.producerId !== 'string' || !exec.producerId
      || !Number.isSafeInteger(exec.revision) || exec.revision < 1
      || !Number.isSafeInteger(exec.attempt) || exec.attempt < 1
      || key !== executionKey(exec.taskId, exec.revision, exec.attempt)
      || typeof exec.inputDigest !== 'string'
      || typeof exec.contractDigest !== 'string'
      || !Array.isArray(exec.facts)) {
      throw new Error(CORRUPT_RUNTIME_ERROR);
    }
    if (exec.route !== undefined) {
      if (!isPlainObject(exec.route)
        || typeof exec.route.chatId !== 'string' || !exec.route.chatId.trim()
        || typeof exec.route.rootId !== 'string' || !exec.route.rootId.trim()) {
        throw new Error(CORRUPT_RUNTIME_ERROR);
      }
    }
    for (const fact of exec.facts) {
      if (!isPlainObject(fact)
        || typeof fact.eventKey !== 'string'
        || typeof fact.fingerprint !== 'string'
        || typeof fact.digest !== 'string'
        || typeof fact.outcome !== 'string' || !VALID_OUTCOMES.has(fact.outcome)
        || !isPlainObject(fact.result)
        || !isStringArray(fact.result.evidence)
        || typeof fact.result.sideEffect !== 'string' || !VALID_SIDE_EFFECTS.has(fact.result.sideEffect)) {
        throw new Error(CORRUPT_RUNTIME_ERROR);
      }
    }
  }

  const operations = nullProtoRecord<OperationRecord>(parsed.operations);
  for (const [opId, op] of Object.entries(operations)) {
    if (!isPlainObject(op)
      || typeof op.status !== 'string' || !VALID_OPERATION_STATUSES.has(op.status)
      || !isStringArray(op.executions)) {
      throw new Error(CORRUPT_RUNTIME_ERROR);
    }
    for (const execKey of op.executions) {
      const exec = own(executions, execKey);
      if (!exec || exec.operationId !== opId) throw new Error(CORRUPT_RUNTIME_ERROR);
    }
  }
  for (const [execKey, exec] of Object.entries(executions)) {
    const op = own(operations, exec.operationId);
    if (!op || !op.executions.includes(execKey)) throw new Error(CORRUPT_RUNTIME_ERROR);
  }

  const doc = parsed as unknown as RuntimeDocument;
  doc.inbound = inbound;
  doc.eventExecutions = eventExecutions;
  if (unattributedConflicts !== undefined) doc.unattributedConflicts = unattributedConflicts;
  doc.observations = observations;
  doc.executions = executions;
  doc.operations = operations;
  return doc;
}

function parseValidatedOperationAuthority(raw: string, expectedOperationId: string): OperationClaimBinding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(CORRUPT_OPERATION_ERROR);
  }
  if (!isPlainObject(parsed)
    || parsed.format !== 1
    || parsed.operationId !== expectedOperationId
    || !Array.isArray(parsed.claims)
    || parsed.claims.length === 0) {
    throw new Error(CORRUPT_OPERATION_ERROR);
  }
  const claims: OperationClaimBinding[] = [];
  for (const claim of parsed.claims) {
    if (!isPlainObject(claim)
      || typeof claim.parentTaskId !== 'string' || !claim.parentTaskId.trim()
      || typeof claim.taskId !== 'string' || !claim.taskId.trim()
      || typeof claim.producerId !== 'string' || !claim.producerId.trim()
      || !Number.isSafeInteger(claim.revision) || (claim.revision as number) < 1
      || !Number.isSafeInteger(claim.attempt) || (claim.attempt as number) < 1) {
      throw new Error(CORRUPT_OPERATION_ERROR);
    }
    claims.push({
      parentTaskId: claim.parentTaskId,
      taskId: claim.taskId,
      revision: claim.revision as number,
      attempt: claim.attempt as number,
      producerId: claim.producerId,
    });
  }
  return claims;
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
    const rootDirectory = join(dataDir, 'internal-task-runtime-v1');
    ensureSafeDirectory(rootDirectory);
    this.directory = join(rootDirectory, digest(receiverAppId));
    ensureSafeDirectory(this.directory);
  }
  private assertStoreDirectories(): void {
    assertSafeDirectory(dirname(this.directory), false);
    assertSafeDirectory(this.directory, false);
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
    this.assertStoreDirectories();
    return join(this.directory, `${digest(parentTaskId)}.json`);
  }
  private read(parentTaskId: string, access: 'mutation' | 'lifecycle' | 'inspect' = 'mutation'): RuntimeDocument | undefined {
    const path = this.path(parentTaskId);
    const raw = readRegularFileNoFollowSync(path, MAX_RUNTIME_DOCUMENT_RECOVERY_BYTES);
    if (raw === undefined) return undefined;
    const bytes = Buffer.byteLength(raw, 'utf8');
    // Legacy writers had no size ceiling. Keep a bounded inspection window for
    // those documents, but never let one drive new dispatch or ordinary writes.
    const limit = access === 'lifecycle' ? MAX_RUNTIME_LIFECYCLE_BYTES : MAX_RUNTIME_DOCUMENT_WRITE_BYTES;
    if (access !== 'inspect' && bytes > limit) throw new Error(RUNTIME_RECOVERY_REQUIRED_ERROR);
    const document = parseValidatedRuntimeDocument(raw, parentTaskId);
    runtimeDocumentBytes.set(document, bytes);
    return document;
  }
  private requiresRecovery(document: RuntimeDocument): boolean {
    return (runtimeDocumentBytes.get(document) ?? 0) > MAX_RUNTIME_DOCUMENT_WRITE_BYTES;
  }
  private write(document: RuntimeDocument, access: 'mutation' | 'lifecycle' = 'mutation'): void {
    const serialized = `${JSON.stringify(document)}\n`;
    // Reject before creating the temp file: the last readable document must
    // survive every oversized mutation, including cumulative small reports.
    const lifecycle = access === 'lifecycle';
    assertWriteSize(serialized, lifecycle ? MAX_RUNTIME_LIFECYCLE_BYTES : MAX_RUNTIME_DOCUMENT_WRITE_BYTES,
      lifecycle ? RUNTIME_LIFECYCLE_WRITE_LIMIT_ERROR : RUNTIME_WRITE_LIMIT_ERROR);
    atomicWriteFileSync(this.path(document.state.parentTaskId), serialized, {
      durable: true,
      mode: 0o600,
      followTargetSymlink: false,
      preRename: assertSafeWriteTarget,
    });
  }
  private reconcile(document: RuntimeDocument, operationId: string, reason: string, eventId: string): InternalAction[] {
    const next = transitionInternalTask(document.state, { kind: 'reconcile', eventId, parentTaskId: document.state.parentTaskId, planRevision: document.state.planRevision, operationId, reason });
    next.state.tasks = nullProtoRecord<InternalTask>(next.state.tasks);
    document.state = next.state;
    return next.actions;
  }
  private apply(document: RuntimeDocument, event: InternalTaskEvent): void {
    const next = transitionInternalTask(document.state, event);
    next.state.tasks = nullProtoRecord<InternalTask>(next.state.tasks);
    document.state = next.state;
    const queue = [...next.actions];
    while (queue.length) {
      const action = queue.shift()!;
      if (action.kind === 'offer') {
        const task = action.taskId ? own(document.state.tasks, action.taskId) : undefined;
        if (!task) throw new Error(CORRUPT_RUNTIME_ERROR);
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
      const initialState = createInternalTaskState(event.parentTaskId);
      initialState.tasks = nullProtoRecord<InternalTask>(initialState.tasks);
      const document = this.read(event.parentTaskId) ?? { format: 2 as const, readyEpoch: 0, state: initialState, outbox: [], inbound: Object.create(null), observations: Object.create(null), executions: Object.create(null), operations: Object.create(null) };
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
  readyEpoch(parentTaskId: string): number { return this.read(parentTaskId, 'inspect')?.readyEpoch ?? 0; }
  listReadyParents(): Array<{ parentTaskId: string; epoch: number }> {
    this.assertStoreDirectories();
    const result: Array<{ parentTaskId: string; epoch: number }> = [];
    for (const file of readdirSync(this.directory).filter(name => name.endsWith('.json'))) {
      // Isolate a corrupt parent; it must not grant a readiness epoch or stop
      // recovery of another task. Its pending reports retain their own errors.
      try {
        const raw = readRegularFileNoFollowSync(join(this.directory, file), MAX_RUNTIME_DOCUMENT_RECOVERY_BYTES);
        if (raw === undefined) continue;
        const value = JSON.parse(raw) as unknown;
        // Every persisted transition/bind bumps readyEpoch from 0, so a
        // format-2 document with epoch 0/negative is semantically corrupt.
        // Skip it rather than feeding inbox.ready() an invalid epoch and
        // aborting the whole receiver's recovery sweep.
        if (isPlainObject(value)
          && value.format === 2
          && isPlainObject(value.state)
          && typeof value.state.parentTaskId === 'string'
          && value.state.parentTaskId.trim().length > 0
          && file === `${digest(value.state.parentTaskId)}.json`
          && Number.isSafeInteger(value.state.version) && (value.state.version as number) >= 0
          && Number.isSafeInteger(value.readyEpoch) && (value.readyEpoch as number) >= 1) {
          result.push({ parentTaskId: value.state.parentTaskId, epoch: value.readyEpoch as number });
        }
      } catch { /* no readiness proof from this document */ }
    }
    return result;
  }
  /** Operational preflight for artifact hydration or transport redelivery. */
  assertWritable(parentTaskId: string): void { this.read(parentTaskId); }
  /** Cancellation may finish only inside the bounded delivery/watchdog band. */
  assertCancellationWritable(parentTaskId: string): void { this.read(parentTaskId, 'lifecycle'); }
  snapshot(parentTaskId: string): InternalTaskState | undefined { return this.read(parentTaskId)?.state; }
  /** Status-only inspection; never accepted as dispatch or identity authority. */
  inspectSnapshot(parentTaskId: string): InternalTaskState | undefined { return this.read(parentTaskId, 'inspect')?.state; }
  /** Read-only host reconciliation evidence; never used as authority from a worker. */
  executionFacts(parentTaskId: string): ExecutionRecord[] { return Object.values(this.read(parentTaskId)?.executions ?? {}); }
  /** Status-only inspection; operational callers must use executionFacts(). */
  inspectExecutionFacts(parentTaskId: string): ExecutionRecord[] { return Object.values(this.read(parentTaskId, 'inspect')?.executions ?? {}); }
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
        || task.operationId !== execution.operationId || task.producerId !== execution.producerId
        || task.inputDigest !== execution.inputDigest || task.contractDigest !== execution.contractDigest
        || task.dependencies.some(id => {
          const dep = own(document.state.tasks, id);
          const expected = own(task.dependencyResults, id);
          return !dep?.resultIdentity || typeof expected !== 'string' || !expected.trim() || dep.resultIdentity !== expected;
        })) throw new Error('no reusable successful fact');
      this.apply(document, {kind:'resolve_result', eventId, parentTaskId, planRevision:task.executionRevision,
        taskId, attempt:task.attempt, result:fact.result});
      (document.resolutions ??= []).push({eventId,taskId,operationId:task.operationId,factDigest,evidence:structuredClone(evidence),
        factsDigest:digest(canonicalJson(execution.facts))});
      document.readyEpoch++; this.write(document); return structuredClone(document.state);
    });
    this.ready(parentTaskId); return state;
  }
  private pendingActionsFromDocument(document: RuntimeDocument): InternalAction[] {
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
  pendingActions(parentTaskId: string): InternalAction[] {
    const document = this.read(parentTaskId);
    return document ? this.pendingActionsFromDocument(document) : [];
  }
  private outboxActionsFromDocument(document: RuntimeDocument): { actions: InternalAction[]; blocked: boolean } {
    const all = this.pendingActionsFromDocument(document);
    if (!this.requiresRecovery(document)) return { actions: all, blocked: false };
    // Recovery never starts new business work. A timeout that has already been
    // committed inside the lifecycle band may still stop its worker and record
    // that cancellation's delivery; all other pending intents remain blocked.
    const actions = all.filter(action => {
      if (action.kind !== 'cancel' || !action.taskId || !action.attempt) return false;
      const execution = own(document.executions, executionKey(action.taskId, action.planRevision, action.attempt));
      return execution?.timedOutAt !== undefined;
    });
    return { actions, blocked: actions.length !== all.length };
  }
  /** Outbox-only view: delivered watchdog work may continue inside the reserved
   * lifecycle band, but a recovery document never starts another external action. */
  pendingOutboxActions(parentTaskId: string): InternalAction[] {
    const document = this.read(parentTaskId, 'lifecycle');
    return document ? this.outboxActionsFromDocument(document).actions : [];
  }
  /** Nearest program deadline; completed history has no high-frequency work. */
  nextMaintenanceAt(parentTaskId:string,now=Date.now(),idleTimeoutMs=EXECUTION_IDLE_MS):number|undefined {
    const document=this.read(parentTaskId, 'lifecycle');if(!document)return;
    const pending=this.outboxActionsFromDocument(document);
    if(pending.actions.length)return now;
    let deadline:number|undefined;
    for(const task of Object.values(document.state.tasks)){
      if(!['offered','running'].includes(task.status)||Object.keys(task.blocks??{}).length)continue;
      const e=own(document.executions,executionKey(task.taskId,task.executionRevision,task.attempt));
      const activity=e&&(e.lastActivityAt??e.offeredAt??e.attemptedAt??e.dispatchStartedAt);
      if(!e||e.timedOutAt!==undefined||activity===undefined)continue;
      const at=activity+idleTimeoutMs;deadline=deadline===undefined?at:Math.min(deadline,at);
    }
    // Blocked new intents must not hide an already-live execution's watchdog.
    // Surface recovery only when no lifecycle deadline remains to be scheduled.
    if(deadline===undefined&&pending.blocked)throw new Error(RUNTIME_RECOVERY_REQUIRED_ERROR);
    return deadline;
  }
  /** Local preparation started; distinct from attempting any external OFFER. */
  markDispatchStarted(parentTaskId: string, actionId: string): void {
    withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId), row = document?.outbox.find(r => r.action.id === actionId);
      if (!document || !row || row.action.kind !== 'offer' || !this.pendingActionsFromDocument(document).some(a => a.id === actionId)) throw new Error('stale dispatch preparation');
      const execution = own(document.executions, executionKey(row.action.taskId!, row.action.planRevision, row.action.attempt!));
      if (!execution) throw new Error('unknown dispatch execution');
      execution.dispatchStartedAt ??= Date.now(); this.write(document);
    });
  }
  markOfferAttempted(parentTaskId:string,actionId:string):void {
    withFileLockSync(this.path(parentTaskId),()=>{
      const document=this.read(parentTaskId),row=document?.outbox.find(r=>r.action.id===actionId);
      if(!document||!row||row.action.kind!=='offer'||!this.pendingActionsFromDocument(document).some(a=>a.id===actionId))throw new Error('stale offer attempt');
      const execution=own(document.executions,executionKey(row.action.taskId!,row.action.planRevision,row.action.attempt!));
      if(!execution)throw new Error('unknown offer execution');execution.attemptedAt??=Date.now();this.write(document);
    });
  }
  markActionDelivered(parentTaskId: string, actionId: string): void {
    withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId, 'lifecycle'), row = document?.outbox.find(entry => entry.action.id === actionId);
      if (!document || !row) throw new Error('unknown internal action');
      if (!row.delivered) {
        row.delivered = true;
        if (row.action.kind === 'offer') {
          const execution = own(document.executions, executionKey(row.action.taskId!, row.action.planRevision, row.action.attempt!));
          if (execution) execution.offeredAt ??= Date.now();
        }
        this.write(document, 'lifecycle');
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
    if (!document || !execution || !this.pendingActionsFromDocument(document).some(a => a.id === action.id)) throw new Error('stale operation claim');
    const directory = join(this.directory, 'operations');
    const dirExists = assertSafeDirectory(directory, true);
    if(!reserve&&!dirExists)return;
    if(reserve&&!dirExists)ensureSafeDirectory(directory);
    const path = join(directory, `${digest(execution.operationId)}.json`);
    const binding: OperationClaimBinding = { parentTaskId: action.parentTaskId, taskId, revision: action.planRevision, attempt, producerId: execution.producerId };
    withFileLockSync(path, () => {
      let claims: OperationClaimBinding[] = [];
      const raw = readRegularFileNoFollowSync(path, MAX_OPERATION_AUTHORITY_RECOVERY_BYTES);
      if (raw !== undefined) {
        claims = parseValidatedOperationAuthority(raw, execution.operationId);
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
      const serialized = `${JSON.stringify({ format: 1, operationId: execution.operationId, claims: [...claims, binding] })}\n`;
      // A read-only precheck must reject an unwritable prospective claim before
      // the outbox consumes capacity or dispatch-preparation liveness state.
      assertWriteSize(serialized, MAX_OPERATION_AUTHORITY_WRITE_BYTES, OPERATION_AUTHORITY_WRITE_LIMIT_ERROR);
      if(!reserve)return;
      atomicWriteFileSync(path, serialized,
        { durable: true, mode: 0o600, followTargetSymlink: false, preRename: assertSafeWriteTarget });
    });
    });
  }
  /** Program-only watchdog. Expiry proves loss of liveness, NOT no side effect.
   * Retain a host observation, cancel the original execution and wake for
   * reconciliation. Late worker facts still pass through normal conflict audit. */
  expireExecutions(parentTaskId: string, now = Date.now(), idleTimeoutMs = EXECUTION_IDLE_MS): number {
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1) throw new Error('invalid execution timeout');
    const expired = withFileLockSync(this.path(parentTaskId), () => {
      const document = this.read(parentTaskId, 'lifecycle'); if (!document || document.state.phase === 'cancelled') return 0;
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
        const opRecord = own(document.operations, execution.operationId);
        if (!opRecord) throw new Error(CORRUPT_RUNTIME_ERROR);
        if (opRecord.status !== 'conflict') opRecord.status = 'unknown';
        const previouslyReconciled = new Set(document.state.reconciledOperations);
        for (const action of this.reconcile(document, execution.operationId, 'execution liveness expired; effects unknown', eventId)) {
          if (!document.outbox.some(row => row.action.id === action.id)) document.outbox.push({ action, delivered: false });
        }
        for (const opId of document.state.reconciledOperations) {
          // Only this timeout's newly cascaded downstream operations advance.
          // Historical entries may have subsequently gained no-effect evidence.
          if (opId === execution.operationId || previouslyReconciled.has(opId)) continue;
          const downstreamOp = own(document.operations, opId);
          if (!downstreamOp) {
            document.operations[opId] = { status: 'unknown', executions: [] };
          } else if (downstreamOp.status !== 'conflict' && downstreamOp.status !== 'confirmed') {
            downstreamOp.status = 'unknown';
          }
        }
        count++;
      }
      if (count) { document.readyEpoch++; this.write(document, 'lifecycle'); }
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
    const document=this.read(options.originalIdentity?.parentTaskId??options.originalParentTaskId??envelope.parentTaskId, 'inspect');if(!document)return false;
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
      // Inspection permits duplicate reconciliation on legacy recovery-band
      // documents; any actual mutation still passes through write()'s hard gate.
      const document = this.read(parentTaskId, 'inspect');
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
        const affectedOperations = new Set<string>([
          ...Object.values(document.state.tasks).map(t => t.operationId),
          ...Object.keys(document.operations),
        ]);
        for(const operationId of affectedOperations){
          const actions=this.reconcile(document,operationId,'unattributed conflicting report: original execution proof unavailable',`unattributed:${conflictId}:${operationId}`);
          for(const action of actions)if(!document.outbox.some(r=>r.action.id===action.id))document.outbox.push({action,delivered:false});
          const op = own(document.operations, operationId);
          if (op) op.status = 'conflict';
          else document.operations[operationId] = { status: 'conflict', executions: [] };
        }
        for (const opId of document.state.reconciledOperations) {
          const op = own(document.operations, opId);
          if (op) op.status = 'conflict';
          else document.operations[opId] = { status: 'conflict', executions: [] };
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
        const operation = own(document.operations, execution.operationId);
        if (!operation) throw new Error(CORRUPT_RUNTIME_ERROR);
        // A later attempt cannot downgrade an older confirmed/unknown/conflicting
        // fact to 'none'. All executions of the same business operation count.
        const facts = operation.executions.flatMap(id => own(document.executions, id)!.facts);
        if (conflict || operation.status === 'conflict') operation.status = 'conflict';
        else if (facts.some(f => f.result.sideEffect === 'unknown')) operation.status = 'unknown';
        else if (facts.some(f => f.result.sideEffect === 'confirmed')) operation.status = 'confirmed';
        else if (operation.executions.some(id => own(document.executions, id)!.facts.length === 0)) operation.status = 'inflight';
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
