import { mkdirSync, chmodSync, statSync, openSync, closeSync, constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { openDatabaseSyncOrThrow, sqliteTransactionIsOpen, type DatabaseSyncLike } from './sqlite-compat.js';
import { withChatSessionCreationFenceSync, withChatSessionCreationTransactionSync } from './chat-deletion-guard.js';
import { isOutputJournalAppId } from './universal-output-handoff.js';
import type { TurnResultBinding, TurnResult, TurnDeliveryReceipt } from './turn-result.js';
import {
  reduceSessionContract, reusableRuntimeIdentity, sameRuntime, sameWorker, sameExecution, samePhysicalRuntimeIdentity, canSupersedeControlOperation,
  type ContractSessionRef, type SessionContract, type RuntimeContract, type RuntimeIdentity, type RuntimeRef,
  type ExecutionContract, type ExecutionRef, type ControlOperation, type ControlKind, type ContractEvent,
  type ContractTransition, type ContractTransitionInput, type WorkerRef, type RuntimeExecutionContinuation, type RuntimeExecutionContinuationResult,
  type RuntimeExecutionContinuationFailure,
} from './session-contract.js';

export class SessionContractConflict extends Error {
  constructor(readonly currentRevision: number) { super('session_contract_revision_conflict'); }
}
/** An empty legacy bookkeeping execution observed the same native user as an
 * already admitted input. This is identity convergence, never task completion. */
export interface ExecutionObservationAlias {
  alias: ExecutionContract;
  canonical: ExecutionRef;
  runtime: RuntimeRef;
  identity: RuntimeIdentity;
  nativeUser: { uuid: string; timestampMs: number; transcriptOffset: number };
  inputDigest: string;
  transcriptPath: string;
  transcriptFileIdentity: string;
}
interface PlannedExecutionContinuation extends RuntimeExecutionContinuation {
  target: RuntimeRef;
  executionRuntime: RuntimeRef;
  worker: WorkerRef;
  status: 'planned' | 'approved' | 'rejected';
  consumed?: true;
}
export interface SessionContractSnapshot {
  version: 2;
  session: SessionContract;
  tables: Record<string, Array<Record<string, unknown>>>;
}
const snapshotTables = ['entities', 'events', 'runtime_bindings', 'runtime_producers', 'deferred_events', 'observation_watermarks'] as const;
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function tightenMode(path: string, mode: number, ignoreMissing = false): void {
  try {
    chmodSync(path, mode);
  } catch (error) {
    if (ignoreMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
function statDatabaseIdentity(filename: string): { device: bigint; inode: bigint } | undefined {
  try {
    const identity = statSync(filename, { bigint: true });
    return { device: identity.dev, inode: identity.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
function sessionKey(ref: ContractSessionRef): string {
  if (!isOutputJournalAppId(ref.appId) || !ref.sessionId || /[\0\r\n]/.test(ref.sessionId)) throw new Error('invalid_contract_session');
  return JSON.stringify([ref.appId, ref.sessionId]);
}
function eventExecution(event: ContractEvent): ExecutionRef | undefined {
  if (event.type === 'execution_admitted') return event.execution.ref;
  if (event.type === 'execution_phase' || event.type === 'execution_continued' || event.type === 'execution_reattached' || event.type === 'execution_terminal' || event.type === 'execution_output') return event.execution;
  if (event.type === 'control_requested') return event.operation.targetExecution;
  return undefined;
}
function eventRuntime(event: ContractEvent): RuntimeRef | undefined {
  if (event.type === 'runtime_reserved' || event.type === 'runtime_bound') return event.runtime.ref;
  if ('runtime' in event && event.runtime) return event.runtime;
  if (event.type === 'control_requested') return event.operation.targetRuntime;
  return undefined;
}
function terminalPhase(phase: string): boolean { return ['succeeded', 'failed', 'cancelled'].includes(phase); }
/** Any execution ever bound here, including a settled newer turn. An opening
 *  argv turn is deliberately absent until a runtime first binds it. */
function hasBoundWork(executions: readonly ExecutionContract[], runtime: RuntimeRef): boolean {
  return executions.some(execution => !!execution.runtime && sameRuntime(execution.runtime, runtime));
}
// Recovery replays these records to prove a runtime interval; never pruned.
const structuralEvents = ['runtime_bound', 'runtime_reserved'];
const retention = { events: 1024, executions: 256, results: 256, operations: 128, interval: 128 };
function eventRecord(event: ContractEvent, json = JSON.stringify(event)): string {
  return structuralEvents.includes(event.type) ? json : `sha256:${createHash('sha256').update(json).digest('hex')}`;
}

const contractSchema = `
      CREATE TABLE IF NOT EXISTS contracts(session_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entities(session_key TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,phase TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(session_key,kind,id));
      CREATE INDEX IF NOT EXISTS contract_entities_phase ON entities(session_key,kind,phase);
      CREATE INDEX IF NOT EXISTS contract_execution_turns ON entities(session_key,kind,json_extract(value,'$.ref.turnId'));
      CREATE TABLE IF NOT EXISTS deferred_events(session_key TEXT NOT NULL,binding_id TEXT NOT NULL,event_id TEXT NOT NULL,sequence INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(session_key,event_id));
      CREATE TABLE IF NOT EXISTS observation_watermarks(session_key TEXT NOT NULL,producer TEXT NOT NULL,runtime_id TEXT NOT NULL,sequence INTEGER NOT NULL,PRIMARY KEY(session_key,producer,runtime_id));
      CREATE TABLE IF NOT EXISTS events(session_key TEXT NOT NULL,event_id TEXT NOT NULL,type TEXT NOT NULL,decision TEXT NOT NULL,value TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(session_key,event_id));
      CREATE TABLE IF NOT EXISTS runtime_bindings(session_key TEXT NOT NULL,binding_id TEXT NOT NULL,runtime_id TEXT NOT NULL,worker_id TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(session_key,binding_id));
      CREATE TABLE IF NOT EXISTS runtime_producers(session_key TEXT NOT NULL,runtime_id TEXT NOT NULL,worker_id TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(session_key,runtime_id,worker_id,generation));`;

/** Positive format recognition for abandoned contract-only probe databases.
 * Compare with the real creation schema so partial session migrations, extra
 * backup tables, missing columns and unknown formats cannot be ignored. */
export function isContractOnlyDatabase(db: DatabaseSyncLike): boolean {
  const normalize = (sql: string) => sql.replace(/\bIF\s+NOT\s+EXISTS\b/gi, '').replace(/\s+/g, '').replace(/;$/, '');
  const expected = new Map([...contractSchema.matchAll(/CREATE (?:TABLE|INDEX) IF NOT EXISTS ([a-z_]+)[^;]+;/g)]
    .map(match => [match[1]!, normalize(match[0])]));
  const objects = db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").all() as { name: string; sql: string | null }[];
  const names = new Set(objects.map(object => object.name));
  // Older complete contract stores predate this expression index. Its absence
  // affects lookup speed, not the store format; all tables/columns and the
  // other index must still match, and no additional user object is allowed.
  return [...expected.keys()].every(name => name === 'contract_execution_turns' || names.has(name))
    && objects.every(object => object.sql !== null && expected.get(object.name) === normalize(object.sql));
}

/** One transaction commits identity/state facts and the compatible read model.
 * Historic entities remain separate from the current runtime selection. */
export class SessionContractStore {
  readonly filename: string;
  private readonly dataDir: string;
  private connection: DatabaseSyncLike;
  private readonly ownedDatabase: DatabaseSyncLike;
  private databaseIdentity?: { device: bigint; inode: bigint };
  private closed = false;
  private readonly epochFloors = new Map<string, number>();
  private readonly writesSincePrune = new Map<string, number>();
  private pendingTransaction?: {
    epochFloors: Map<string, number>;
    writesSincePrune: Map<string, number>;
  };
  private get db(): DatabaseSyncLike {
    if (this.closed) throw new Error('session_contract_store_closed');
    if (this.connection === this.ownedDatabase && this.databaseIdentity && !this.isCurrentDatabase()) {
      throw new Error('session_contract_database_replaced');
    }
    return this.connection;
  }
  private set db(value: DatabaseSyncLike) { this.connection = value; }
  private transactionDepth = 0;
  constructor(dataDir: string, readonly appId: string) {
    sessionKey({ appId, sessionId: 'check' });
    this.dataDir = resolve(dataDir);
    const dir = join(this.dataDir, 'session-stores', appId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tightenMode(dir, 0o700);
    this.filename = join(dir, 'sessions.db');
    const opened = this.openVerifiedDatabase();
    this.connection = this.ownedDatabase = opened.db;
    this.databaseIdentity = opened.identity;
  }
  private openVerifiedDatabase(): { db: DatabaseSyncLike; identity: { device: bigint; inode: bigint } } {
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let before = statDatabaseIdentity(this.filename);
      if (!before) {
        const fd = openSync(this.filename, constants.O_CREAT | constants.O_RDWR, 0o600);
        try {
          before = statDatabaseIdentity(this.filename);
        } finally {
          closeSync(fd);
        }
        if (!before) continue;
      }
      const db = openDatabaseSyncOrThrow(this.filename);
      let after: { device: bigint; inode: bigint } | undefined;
      try {
        db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
        db.exec(contractSchema);
        tightenMode(this.filename, 0o600);
        tightenMode(`${this.filename}-wal`, 0o600, true);
        tightenMode(`${this.filename}-shm`, 0o600, true);
        after = statDatabaseIdentity(this.filename);
      } catch (error) {
        try { db.close(); } catch { /* preserve initialization error */ }
        const current = statDatabaseIdentity(this.filename);
        const replaced = !current || current.device !== before.device || current.inode !== before.inode;
        if (replaced || (error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (attempt + 1 < maxAttempts) continue;
          throw new Error('session_contract_database_replaced');
        }
        throw error;
      }
      if (after && before.device === after.device && before.inode === after.inode) {
        return { db, identity: after };
      }
      try { db.close(); } catch { /* retry against replacement */ }
    }
    throw new Error('session_contract_database_replaced');
  }
  isCurrentDatabase(): boolean {
    if (this.closed || !this.databaseIdentity) return false;
    try {
      const current = statSync(this.filename, { bigint: true });
      return current.dev === this.databaseIdentity.device && current.ino === this.databaseIdentity.inode;
    } catch { return false; }
  }
  close(): void { if (!this.closed) { this.closed = true; this.ownedDatabase.close(); } }
  knownEpochFloors(): ReadonlyMap<string, number> { return new Map(this.epochFloors); }
  private epochFloor(key: string): number {
    if (this.connection !== this.ownedDatabase) return 0;
    return Math.max(this.epochFloors.get(key) ?? 0, this.pendingTransaction?.epochFloors.get(key) ?? 0);
  }
  private rememberEpoch(ref: ContractSessionRef, epoch: number): void {
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('invalid_contract_epoch');
    const key = sessionKey(ref);
    if (this.connection !== this.ownedDatabase) return;
    const target = this.pendingTransaction?.epochFloors ?? this.epochFloors;
    target.set(key, Math.max(epoch, this.epochFloor(key)));
  }
  retainEpochFloors(floors: ReadonlyMap<string, number>): void {
    // Carry allocator knowledge only, never an old worker, binding or attempt.
    this.transaction(() => {
      for (const [key, epoch] of floors) {
        const [appId, sessionId] = JSON.parse(key) as [string, string];
        if (appId !== this.appId) throw new Error('contract_app_mismatch');
        const ref = { appId, sessionId }; this.rememberEpoch(ref, epoch);
        const state = this.read(ref);
        const floor = Math.max(epoch, this.epochFloor(key));
        if (state && state.runtimeEpoch < floor) this.apply(ref, { type: 'runtime_epoch_floor', epoch: floor });
      }
    });
  }
  /** Borrow the owned Session transaction so row, event, revision and intent
   * commit together. The callback is synchronous and never crosses an await. */
  usingDatabase<T>(db: DatabaseSyncLike, work: () => T): T {
    const previous = this.db;
    const previousDepth = this.transactionDepth;
    const previousPending = this.pendingTransaction;
    this.db = db;
    this.transactionDepth = sqliteTransactionIsOpen(db) ? 1 : 0;
    this.pendingTransaction = undefined;
    // A borrowed Session connection may have been recreated. Schema creation
    // participates in the caller's transaction and is retried after rollback.
    try { this.db.exec(contractSchema); return work(); }
    finally {
      this.pendingTransaction = previousPending;
      this.transactionDepth = previousDepth;
      this.db = previous;
    }
  }
  atomic<T>(work: () => T): T { return this.transaction(work); }
  snapshot(ref: ContractSessionRef): SessionContractSnapshot {
    return this.transaction(() => {
      const session = this.read(ref); if (!session) throw new Error('contract_session_missing');
      const tables = Object.fromEntries(snapshotTables.map(table => [table,
        this.db.prepare(`SELECT * FROM ${table} WHERE session_key=? ORDER BY rowid`).all(sessionKey(ref)) as Array<Record<string, unknown>>]));
      return structuredClone({ version: 2, session, tables });
    });
  }
  restore(snapshot: SessionContractSnapshot): void {
    if (!isPlainObject(snapshot) || snapshot.version !== 2
      || !isPlainObject(snapshot.session) || !isPlainObject(snapshot.session.ref)
      || !isPlainObject(snapshot.tables)) {
      throw new Error('invalid_contract_checkpoint');
    }
    const session = snapshot.session as unknown as SessionContract;
    const ref = session.ref;
    if (typeof ref.appId !== 'string' || typeof ref.sessionId !== 'string') {
      throw new Error('invalid_contract_checkpoint');
    }
    const key = sessionKey(ref);
    if (ref.appId !== this.appId
      || !Number.isSafeInteger(session.revision) || session.revision < 0
      || !Number.isSafeInteger(session.runtimeEpoch) || session.runtimeEpoch < 0) {
      throw new Error('invalid_contract_checkpoint');
    }
    const validatedRows = new Map<typeof snapshotTables[number], Array<{ columns: string[]; values: unknown[] }>>();
    for (const table of snapshotTables) {
      if (!Object.prototype.hasOwnProperty.call(snapshot.tables, table) || !Array.isArray(snapshot.tables[table])) {
        throw new Error('invalid_contract_checkpoint');
      }
      const rows: Array<{ columns: string[]; values: unknown[] }> = [];
      for (const row of snapshot.tables[table] as unknown[]) {
        if (!isPlainObject(row)) throw new Error('invalid_contract_checkpoint');
        const columns = Object.keys(row);
        if (columns.length === 0) throw new Error('invalid_contract_checkpoint');
        if (row.session_key !== key) throw new Error('contract_checkpoint_scope_mismatch');
        if (columns.some(column => !/^[a-z_]+$/.test(column))) throw new Error('invalid_checkpoint_column');
        rows.push({ columns, values: columns.map(column => row[column]) });
      }
      validatedRows.set(table, rows);
    }
    this.transaction(() => {
      const allocatedEpoch = Math.max(this.read(ref)?.runtimeEpoch ?? 0, this.epochFloor(key));
      for (const table of snapshotTables) {
        this.db.prepare(`DELETE FROM ${table} WHERE session_key=?`).run(key);
        for (const { columns, values } of validatedRows.get(table)!) {
          this.db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...values);
        }
      }
      const restored: SessionContract = { ...session, runtimeEpoch: Math.max(allocatedEpoch, session.runtimeEpoch) };
      this.db.prepare('INSERT INTO contracts VALUES(?,?,?) ON CONFLICT(session_key) DO UPDATE SET revision=excluded.revision,value=excluded.value').run(key, restored.revision, JSON.stringify(restored));
      this.projectSession(ref, restored);
      this.rememberEpoch(ref, restored.runtimeEpoch);
    });
  }
  resultRevision(ref: ContractSessionRef, turnId: string, dispatchAttempt: number | undefined, value: unknown): number {
    return this.transaction(() => {
      const id = JSON.stringify([turnId, dispatchAttempt ?? null]);
      const signature = createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const previous = this.entity<{ signature: string; revision: number }>(ref, 'result_revision', id);
      if (previous?.signature === signature) return previous.revision;
      const revision = (previous?.revision ?? 0) + 1;
      this.saveEntity(ref, 'result_revision', id, 'snapshot', { signature, revision }); return revision;
    });
  }
  private transaction<T>(work: () => T): T {
    if (this.transactionDepth) return work();
    return withChatSessionCreationTransactionSync(() => {
      const conn = this.db;
      const owned = conn === this.ownedDatabase;
      conn.exec('BEGIN IMMEDIATE');
      this.transactionDepth++;
      const pending = owned
        ? { epochFloors: new Map<string, number>(), writesSincePrune: new Map<string, number>() }
        : undefined;
      if (pending) this.pendingTransaction = pending;
      try {
        const result = work();
        conn.exec('COMMIT');
        if (pending) {
          for (const [key, epoch] of pending.epochFloors) {
            this.epochFloors.set(key, Math.max(epoch, this.epochFloors.get(key) ?? 0));
          }
          for (const [key, writes] of pending.writesSincePrune) {
            this.writesSincePrune.set(key, writes);
          }
        }
        return result;
      } catch (error) {
        if (sqliteTransactionIsOpen(conn)) {
          try { conn.exec('ROLLBACK'); } catch { /* preserve original error */ }
        }
        throw error;
      } finally {
        if (pending) this.pendingTransaction = undefined;
        this.transactionDepth--;
      }
    });
  }
  read(ref: ContractSessionRef): SessionContract | undefined {
    const row = this.db.prepare('SELECT value,revision FROM contracts WHERE session_key=?').get(sessionKey(ref)) as { value: string; revision: number } | undefined;
    if (!row) return undefined;
    const value = { ...JSON.parse(row.value), revision: Number(row.revision) } as SessionContract;
    this.rememberEpoch(ref, value.runtimeEpoch); return value;
  }
  ensure(ref: ContractSessionRef, legacy?: { closed?: boolean; suspended?: boolean; readinessSequence?: number }): SessionContract {
    if (ref.appId !== this.appId) throw new Error('contract_app_mismatch');
    return this.transaction(() => {
      const current = this.read(ref); if (current) return current;
      const state: SessionContract = { ref, revision: 0, lifecycle: legacy?.closed ? 'closed' : legacy?.suspended ? 'suspended' : 'active', workerOnline: false, runtimeEpoch: this.epochFloor(sessionKey(ref)), readinessSequence: legacy?.readinessSequence ?? 0 };
      this.db.prepare('INSERT INTO contracts(session_key,revision,value) VALUES(?,?,?)').run(sessionKey(ref), 0, JSON.stringify(state)); return state;
    });
  }
  private entity<T>(ref: ContractSessionRef, kind: string, id?: string): T | undefined {
    if (!id) return undefined;
    const row = this.db.prepare('SELECT value FROM entities WHERE session_key=? AND kind=? AND id=?').get(sessionKey(ref), kind, id) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : undefined;
  }
  runtime(ref: ContractSessionRef, runtimeId?: string): RuntimeContract | undefined { return this.entity(ref, 'runtime', runtimeId ?? this.read(ref)?.activeRuntime?.runtimeId); }
  /** Immutable binding evidence survives same-process runtime reuse, which
   * updates the current entity's worker to the successor generation. */
  runtimeBindingHistory(ref: ContractSessionRef, generation: number): RuntimeContract[] {
    return (this.db.prepare("SELECT value FROM events WHERE session_key=? AND type='runtime_bound'").all(sessionKey(ref)) as Array<{ value: string }>)
      .map(row => (JSON.parse(row.value) as Extract<ContractEvent, { type: 'runtime_bound' }>).runtime)
      .filter(runtime => runtime.worker.generation === generation);
  }
  physicalRuntimes(ref: ContractSessionRef, origin: RuntimeRef): RuntimeContract[] {
    const source = this.runtime(ref, origin.runtimeId);
    if (!source?.identity) return [];
    return (this.db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='runtime'").all(sessionKey(ref)) as Array<{ value: string }>)
      .map(row => JSON.parse(row.value) as RuntimeContract).filter(runtime => samePhysicalRuntimeIdentity(runtime.identity, source.identity)
        && (source.identity!.proof !== 'opaque' || runtime.worker.workerId === source.worker.workerId));
  }
  hasPendingRuntimeStart(ref: ContractSessionRef, afterEpoch?: number): boolean {
    const worker = this.read(ref)?.worker;
    if (!worker) return false;
    const rows = this.db.prepare("SELECT e.value FROM runtime_bindings b JOIN entities e ON e.session_key=b.session_key AND e.id=b.runtime_id AND e.kind='runtime' WHERE b.session_key=? AND b.worker_id=? AND b.generation=? AND e.phase='starting'")
      .all(sessionKey(ref), worker.workerId, worker.generation) as Array<{ value: string }>;
    return rows.some(row => {
      const runtime = JSON.parse(row.value) as RuntimeContract;
      return afterEpoch === undefined || runtime.ref.epoch > afterEpoch;
    });
  }
  hasPendingRuntimeReplacement(ref: ContractSessionRef, origin: RuntimeRef): boolean {
    const worker = this.read(ref)?.worker;
    if (!worker) return false;
    // Check bindings still owned by the selected worker. Allocator high water
    // and orphaned reservation entities survive a successful identity reuse.
    const rows = this.db.prepare("SELECT e.value FROM runtime_bindings b JOIN entities e ON e.session_key=b.session_key AND e.id=b.runtime_id AND e.kind='runtime' WHERE b.session_key=? AND b.worker_id=? AND b.generation=? AND e.phase='starting'")
      .all(sessionKey(ref), worker.workerId, worker.generation) as Array<{ value: string }>;
    return rows.some(row => {
      const runtime = JSON.parse(row.value) as RuntimeContract;
      return !runtime.identity && runtime.ref.epoch > origin.epoch;
    });
  }
  execution(ref: ContractSessionRef, executionId: string): ExecutionContract | undefined { return this.entity(ref, 'execution', executionId); }
  executionObservationAliases(ref: ContractSessionRef): ExecutionObservationAlias[] {
    return (this.db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='execution_observation_alias'").all(sessionKey(ref)) as Array<{ value: string }>)
      .map(row => JSON.parse(row.value) as ExecutionObservationAlias);
  }
  /** Preserve the complete old record and explicit canonical proof atomically.
   * An execution with any independent runtime/result/cancel fact is ineligible. */
  convergeExecutionObservationAlias(ref: ContractSessionRef, proof: ExecutionObservationAlias): void {
    this.transaction(() => {
      const state = this.read(ref);
      const archived = this.entity<ExecutionObservationAlias>(ref, 'execution_observation_alias', proof.alias.ref.executionId);
      if (archived) {
        if (JSON.stringify(archived) !== JSON.stringify(proof)) throw new Error('execution_observation_alias_conflict');
        return;
      }
      if (this.executionObservationAliases(ref).some(value => sameExecution(value.canonical, proof.canonical)
        || value.nativeUser.uuid === proof.nativeUser.uuid)) throw new Error('execution_observation_alias_ambiguous');
      const alias = this.execution(ref, proof.alias.ref.executionId);
      const canonical = this.execution(ref, proof.canonical.executionId);
      const original = this.runtime(ref, proof.runtime.runtimeId);
      if (!state || state.lifecycle !== 'active' || state.activeOperationId || !alias || !canonical
        || JSON.stringify(alias) !== JSON.stringify(proof.alias) || alias.phase !== 'queued' || alias.revision !== 0
        || alias.runtime || alias.terminal || alias.output || alias.deliveries.length || alias.cancelRequested
        || alias.ref.turnId !== `local-${proof.nativeUser.uuid}` || alias.ref.dispatchAttempt !== canonical.ref.dispatchAttempt
        || !sameExecution(canonical.ref, proof.canonical) || canonical.ref.turnId.startsWith('local-')
        || !original || !sameRuntime(original.ref, proof.runtime) || !reusableRuntimeIdentity(original.identity, proof.identity)
        || !canonical.runtime || (!sameRuntime(canonical.runtime, proof.runtime)
          && !this.executionReattachedFrom(ref, canonical.ref, proof.runtime, canonical.runtime))
        || !Number.isFinite(proof.nativeUser.timestampMs) || !Number.isSafeInteger(proof.nativeUser.transcriptOffset)
        || proof.nativeUser.transcriptOffset < 0 || !/^[a-f0-9]{64}$/.test(proof.inputDigest)) {
        throw new Error('execution_observation_alias_unproven');
      }
      this.saveVersionedEntity(ref, 'execution_observation_alias', alias.ref.executionId, 'canonical', proof);
      this.db.prepare("DELETE FROM entities WHERE session_key=? AND kind='execution' AND id=?")
        .run(sessionKey(ref), alias.ref.executionId);
    });
  }
  operation(ref: ContractSessionRef, operationId?: string): ControlOperation | undefined { return this.entity(ref, 'operation', operationId ?? this.read(ref)?.activeOperationId); }
  latestCancel(ref: ContractSessionRef, executionId: string): ControlOperation | undefined {
    return (this.db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='operation'").all(sessionKey(ref)) as Array<{ value: string }>)
      .map(row => JSON.parse(row.value) as ControlOperation).filter(operation => operation.kind === 'cancel' && operation.targetExecution?.executionId === executionId)
      .sort((left, right) => right.expectedRevision - left.expectedRevision)[0];
  }
  rememberResultBinding(ref: ContractSessionRef, binding: TurnResultBinding): void {
    this.transaction(() => {
      const id = JSON.stringify([binding.ref.turnId, binding.ref.dispatchAttempt ?? null]);
      if (!this.entity(ref, 'result_binding', id)) this.saveEntity(ref, 'result_binding', id, 'bound', binding);
    });
  }
  resultBinding(ref: ContractSessionRef, turnId: string, dispatchAttempt?: number): TurnResultBinding | undefined {
    return this.entity(ref, 'result_binding', JSON.stringify([turnId, dispatchAttempt ?? null]));
  }
  rememberResultDelivery(ref: ContractSessionRef, turnId: string, dispatchAttempt: number | undefined,
    output: TurnResult['output'], receipt: TurnDeliveryReceipt): void {
    this.transaction(() => {
      const id = JSON.stringify([turnId, dispatchAttempt ?? null]);
      const previous = this.entity<{ output: TurnResult['output']; receipt: TurnDeliveryReceipt }>(ref, 'result_delivery', id);
      if (previous?.receipt.status === 'delivered') return;
      this.saveEntity(ref, 'result_delivery', id, receipt.status, { output, receipt });
      const execution = this.executions(ref, turnId, dispatchAttempt)[0];
      if (execution) this.applyInside(ref, { type: 'execution_output', execution: execution.ref,
        output: { availability: output.status, ...(output.content !== undefined ? { content: output.content } : {}), completeness: execution.terminal?.status === 'succeeded' ? 'final' : 'partial' },
        delivery: { outputId: `result:${id}`, status: receipt.status, ...(receipt.messages[0] ? { messageId: receipt.messages[0].messageId } : {}) } }, randomUUID());
    });
  }
  resultDelivery(ref: ContractSessionRef, turnId: string, dispatchAttempt?: number): { output: TurnResult['output']; receipt: TurnDeliveryReceipt } | undefined {
    return this.entity(ref, 'result_delivery', JSON.stringify([turnId, dispatchAttempt ?? null]));
  }
  executionsForTurn(ref: ContractSessionRef, turnId: string): ExecutionContract[] {
    const rows = this.db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='execution' AND json_extract(value,'$.ref.turnId')=?")
      .all(sessionKey(ref), turnId) as Array<{ value: string }>;
    return rows.map(row => JSON.parse(row.value) as ExecutionContract);
  }
  executions(ref: ContractSessionRef, turnId?: string, dispatchAttempt?: number): ExecutionContract[] {
    if (turnId !== undefined) return this.executionsForTurn(ref, turnId).filter(value => value.ref.dispatchAttempt === dispatchAttempt);
    const rows = this.db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='execution'")
      .all(sessionKey(ref)) as Array<{ value: string }>;
    return rows.map(row => JSON.parse(row.value) as ExecutionContract);
  }
  pendingOperations(ref: ContractSessionRef): ControlOperation[] {
    return (this.db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='operation' AND phase IN ('planned','applying','uncertain')").all(sessionKey(ref)) as Array<{ value: string }>).map(row => JSON.parse(row.value));
  }
  private saveEntity(ref: ContractSessionRef, kind: string, id: string, phase: string, value: unknown): void {
    this.db.prepare('INSERT INTO entities(session_key,kind,id,phase,value) VALUES(?,?,?,?,?) ON CONFLICT(session_key,kind,id) DO UPDATE SET phase=excluded.phase,value=excluded.value').run(sessionKey(ref), kind, id, phase, JSON.stringify(value));
  }
  /** Continuation decisions are checkpointed authority, not an auxiliary
   * cache. Advance the version in the same transaction as the entity write. */
  private saveExecutionContinuation(ref: ContractSessionRef, bindingId: string, value: PlannedExecutionContinuation): void {
    this.saveVersionedEntity(ref, 'execution_continuation', bindingId, value.status, value);
  }
  private saveVersionedEntity(ref: ContractSessionRef, kind: string, id: string, phase: string, value: unknown): void {
    this.transaction(() => {
      const previous = this.entity<unknown>(ref, kind, id);
      if (JSON.stringify(previous) === JSON.stringify(value)) return;
      const state = this.read(ref); if (!state) throw new Error('contract_session_missing');
      this.saveEntity(ref, kind, id, phase, value);
      const updated = { ...state, revision: state.revision + 1 };
      const changed = this.db.prepare('UPDATE contracts SET revision=?,value=? WHERE session_key=? AND revision=?')
        .run(updated.revision, JSON.stringify(updated), sessionKey(ref), state.revision);
      if (Number(changed.changes) !== 1) throw new SessionContractConflict(state.revision);
      this.projectSession(ref, updated);
    });
  }
  private projectSession(ref: ContractSessionRef, state: SessionContract): void {
    if (!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get()) return;
    const hit = this.db.prepare('SELECT row FROM sessions WHERE session_id=?').get(ref.sessionId) as { row: string } | undefined;
    if (!hit) return;
    const row = JSON.parse(hit.row);
    const wasActive = row.status === 'active';
    row.sessionContractRevision = state.revision;
    row.sessionLifecycle = state.lifecycle;
    row.status = state.lifecycle === 'closed' ? 'closed' : 'active';
    if (row.status === 'closed') row.closedAt ??= new Date().toISOString();
    const write = () => {
      this.db.prepare('UPDATE sessions SET status=?,row=? WHERE session_id=?').run(row.status, JSON.stringify(row), ref.sessionId);
    };
    if (row.status === 'active' && !wasActive) {
      withChatSessionCreationFenceSync(this.dataDir, row.chatId, sqliteTransactionIsOpen(this.db), write);
      return;
    }
    write();
  }
  apply(ref: ContractSessionRef, event: ContractEvent, eventId: string = randomUUID(), expectedRevision?: number): ContractTransition {
    return this.transaction(() => this.applyInside(ref, event, eventId, expectedRevision));
  }
  private applyInside(ref: ContractSessionRef, event: ContractEvent, eventId: string, expectedRevision?: number): ContractTransition {
    const session = this.read(ref); if (!session) throw new Error('contract_session_missing');
    const seen = this.db.prepare('SELECT value FROM events WHERE session_key=? AND event_id=?').get(sessionKey(ref), eventId) as { value: string } | undefined;
    const json = JSON.stringify(event);
    if (seen) {
      if (seen.value !== json && seen.value !== eventRecord(event, json)) throw new Error('contract_event_conflict');
      return { session, decision: 'duplicate' };
    }
    if (expectedRevision !== undefined && session.revision !== expectedRevision) throw new SessionContractConflict(session.revision);
    const runtimeRef = eventRuntime(event); const executionRef = eventExecution(event);
    const operationId = event.type === 'control_requested' ? event.operation.operationId : 'operationId' in event ? event.operationId : undefined;
    const input: ContractTransitionInput = { session,
      runtime: this.runtime(ref, runtimeRef?.runtimeId),
      execution: executionRef ? this.execution(ref, executionRef.executionId) : undefined,
      operation: event.type === 'control_requested' || event.type === 'runtime_ready' || event.type === 'runtime_busy' || event.type === 'execution_terminal' ? this.operation(ref) : this.operation(ref, operationId),
    };
    const result = reduceSessionContract(input, event);
    const changed = result.decision === 'applied' || result.decision === 'historical';
    if (changed) {
      result.session.revision = session.revision + 1;
      const updated = this.db.prepare('UPDATE contracts SET revision=?,value=? WHERE session_key=? AND revision=?')
        .run(result.session.revision, JSON.stringify(result.session), sessionKey(ref), session.revision);
      if (Number(updated.changes) !== 1) throw new SessionContractConflict(session.revision);
      if (result.runtime) this.saveEntity(ref, 'runtime', result.runtime.ref.runtimeId, result.runtime.phase, result.runtime);
      if (result.execution) this.saveEntity(ref, 'execution', result.execution.ref.executionId, result.execution.phase, result.execution);
      if (result.retiredOperation) this.saveEntity(ref, 'operation', result.retiredOperation.operationId, result.retiredOperation.phase, result.retiredOperation);
      if (result.operation) this.saveEntity(ref, 'operation', result.operation.operationId, result.operation.phase, result.operation);
      // Session is the compatible projection of this contract. Metadata writers
      // use the same database and preserve the terminal lifecycle/revision.
      this.projectSession(ref, result.session);
    }
    // Observation sequences are already watermarked; an unchanged readiness
    // sample needs no dedup record.
    if (!changed && (event.type === 'runtime_busy' || event.type === 'runtime_ready')) return result;
    this.db.prepare('INSERT INTO events(session_key,event_id,type,decision,value,revision) VALUES(?,?,?,?,?,?)').run(sessionKey(ref), eventId, event.type, result.decision, eventRecord(event, json), result.session.revision);
    this.rememberEpoch(ref, result.session.runtimeEpoch);
    if (this.connection === this.ownedDatabase) {
      const key = sessionKey(ref);
      const currentWrites = this.pendingTransaction?.writesSincePrune.get(key) ?? this.writesSincePrune.get(key) ?? 0;
      const writes = currentWrites + 1;
      const target = this.pendingTransaction?.writesSincePrune ?? this.writesSincePrune;
      target.set(key, writes % retention.interval);
      if (writes >= retention.interval) this.prune(ref);
    }
    return result;
  }
  /** Bounded history: recent dedup records, recent settled attempts and their
   * result facts. Recovery records and unsettled work are retained. */
  prune(ref: ContractSessionRef): void {
    this.transaction(() => {
      const key = sessionKey(ref); const structural = structuralEvents.map(type => `'${type}'`).join(',');
      this.db.prepare(`DELETE FROM events WHERE session_key=? AND type NOT IN (${structural}) AND rowid NOT IN (SELECT rowid FROM events WHERE session_key=? AND type NOT IN (${structural}) ORDER BY rowid DESC LIMIT ?)`)
        .run(key, key, retention.events);
      const older = (kind: string, keep: number, phases: string[]) => this.db.prepare(`DELETE FROM entities WHERE session_key=? AND kind=? AND phase IN (${phases.map(() => '?').join(',')}) AND rowid NOT IN (SELECT rowid FROM entities WHERE session_key=? AND kind=? ORDER BY rowid DESC LIMIT ?)`)
        .run(key, kind, ...phases, key, kind, keep);
      older('execution', retention.executions, ['succeeded', 'failed', 'cancelled']);
      older('continuation_failure_delivery', retention.executions, ['delivered']);
      older('operation', retention.operations, ['confirmed', 'failed_before_effect', 'rejected']);
      for (const kind of ['execution_observer', 'execution_reattachment']) {
        this.db.prepare(`DELETE FROM entities WHERE session_key=? AND kind=?
          AND NOT EXISTS (SELECT 1 FROM entities x WHERE x.session_key=entities.session_key AND x.kind='execution'
            AND x.id=json_extract(entities.value,'$.execution.executionId'))`).run(key, kind);
      }
      // A turn whose attempt is still unsettled may yet deliver its result.
      for (const kind of ['result_binding', 'result_delivery', 'result_revision']) {
        this.db.prepare(`DELETE FROM entities WHERE session_key=? AND kind=? AND rowid NOT IN (SELECT rowid FROM entities WHERE session_key=? AND kind=? ORDER BY rowid DESC LIMIT ?)
          AND NOT EXISTS (SELECT 1 FROM entities x WHERE x.session_key=entities.session_key AND x.kind='execution' AND x.phase NOT IN ('succeeded','failed','cancelled')
            AND json_extract(x.value,'$.ref.turnId')=json_extract(entities.id,'$[0]'))`).run(key, kind, key, kind, retention.results);
      }
    });
  }
  bindWorker(ref: ContractSessionRef, worker: WorkerRef): SessionContract {
    return this.transaction(() => {
      this.ensure(ref);
      return this.apply(ref, { type: 'worker_bound', worker }).session;
    });
  }
  acceptObservation(ref: ContractSessionRef, worker: WorkerRef, runtime: RuntimeRef, sequence: number): boolean {
    return this.transaction(() => {
      const producer = JSON.stringify(worker);
      const hit = this.db.prepare('SELECT sequence FROM observation_watermarks WHERE session_key=? AND producer=? AND runtime_id=?').get(sessionKey(ref), producer, runtime.runtimeId) as { sequence: number } | undefined;
      if (hit && hit.sequence >= sequence) return false;
      this.db.prepare('INSERT INTO observation_watermarks VALUES(?,?,?,?) ON CONFLICT(session_key,producer,runtime_id) DO UPDATE SET sequence=excluded.sequence').run(sessionKey(ref), producer, runtime.runtimeId, sequence);
      return true;
    });
  }
  /** Freeze the one ordinary execution before its replacement is bound. A
   * runtime reservation alone never authorizes another execution submission. */
  planExecutionContinuation(ref: ContractSessionRef, bindingId: string, target: RuntimeRef,
    worker: WorkerRef, request: RuntimeExecutionContinuation): void {
    this.transaction(() => {
      const prior = this.entity<PlannedExecutionContinuation>(ref, 'execution_continuation', bindingId);
      if (prior) {
        if (!sameWorker(prior.worker, worker) || !sameRuntime(prior.target, target)
          || !sameRuntime(prior.from, request.from) || !sameExecution(prior.execution, request.execution)
          || prior.nativeSessionId !== request.nativeSessionId) throw new Error('execution_continuation_conflict');
        return;
      }
      const state = this.read(ref);
      const source = request.from && this.runtime(ref, request.from.runtimeId);
      const proposed = this.runtime(ref, target.runtimeId);
      const execution = request.execution && this.execution(ref, request.execution.executionId);
      const belongsHere = (value: ExecutionContract): boolean => sameRuntime(value.runtime, request.from)
        || (!!value.runtime && this.continuedExecution(ref, value.runtime, worker, value.ref));
      const running = this.executions(ref).filter(value => belongsHere(value)
        && !terminalPhase(value.phase) && value.phase !== 'queued');
      if (request.reason !== 'traex-auto-model' || !request.nativeSessionId
        || request.execution?.dispatchAttempt !== undefined
        || !state || state.lifecycle !== 'active' || state.activeOperationId || !sameWorker(state.worker, worker)
        || !sameRuntime(state.activeRuntime, request.from) || !source || !sameWorker(source.worker, worker)
        || source.identity?.proof !== 'process_start' || source.identity.nativeSessionId !== request.nativeSessionId
        || !proposed || !sameRuntime(proposed.ref, target) || proposed.phase !== 'starting'
        || !sameWorker(proposed.worker, worker) || target.epoch <= source.ref.epoch
        || !execution || !sameExecution(execution.ref, request.execution) || !execution.runtime || !belongsHere(execution)
        || !['submitting', 'accepted', 'running'].includes(execution.phase) || execution.cancelRequested || execution.terminal
        || running.length !== 1 || !sameExecution(running[0]!.ref, request.execution)) {
        throw new Error('execution_continuation_unproven');
      }
      this.saveExecutionContinuation(ref, bindingId, {
        ...structuredClone(request), target, executionRuntime: execution.runtime, worker, status: 'planned',
      } satisfies PlannedExecutionContinuation);
    });
  }
  /** Commit only after the new process proves the exact native conversation.
   * Its old execution identity is retained, but old-runtime events cannot
   * mutate the newly bound attempt. Retries never reset an approved attempt. */
  commitExecutionContinuation(ref: ContractSessionRef, bindingId: string, worker: WorkerRef): void {
    this.transaction(() => {
      const plan = this.entity<PlannedExecutionContinuation>(ref, 'execution_continuation', bindingId);
      if (!plan || plan.status !== 'planned') return;
      const state = this.read(ref);
      const target = this.binding(ref, bindingId);
      const source = this.runtime(ref, plan.from.runtimeId);
      const execution = this.execution(ref, plan.execution.executionId);
      const reject = (): void => this.saveExecutionContinuation(ref, bindingId, { ...plan, status: 'rejected' });
      if (!state || state.lifecycle !== 'active' || state.activeOperationId || !sameWorker(state.worker, worker)
        || !sameWorker(plan.worker, worker) || !target || !sameRuntime(target.ref, plan.target)
        || !sameRuntime(state.activeRuntime, target.ref) || !sameWorker(target.worker, worker)
        || !['starting', 'ready'].includes(target.phase) || !source || !sameWorker(source.worker, worker)
        || !execution || !sameExecution(execution.ref, plan.execution) || !sameRuntime(execution.runtime, plan.executionRuntime)
        || !['submitting', 'accepted', 'running'].includes(execution.phase) || execution.cancelRequested || execution.terminal) { reject(); return; }
      // PID/native identity may be learned after the first registration. Keep
      // the intent and the worker's pending input until that proof arrives.
      if (!target.identity || target.identity.proof === 'opaque' || !target.identity.nativeSessionId) return;
      if (target.identity.proof !== 'process_start' || target.identity.backend !== source.identity?.backend
        || target.identity.physicalId === source.identity?.physicalId
        || target.identity.nativeSessionId !== plan.nativeSessionId) { reject(); return; }
      const result = this.applyInside(ref, { type: 'execution_continued', execution: execution.ref,
        from: plan.executionRuntime, runtime: target.ref }, `continuation:${bindingId}`);
      if (result.decision !== 'applied') { reject(); return; }
      this.saveExecutionContinuation(ref, bindingId, { ...plan, status: 'approved' });
    });
  }
  /** A launcher/native-id enrichment keeps the physical CLI. Preserve an
   * unconsumed permit without granting it to a different native conversation. */
  inheritExecutionContinuation(ref: ContractSessionRef, fromBindingId: string, bindingId: string, worker: WorkerRef): void {
    this.transaction(() => {
      const plan = this.entity<PlannedExecutionContinuation>(ref, 'execution_continuation', fromBindingId);
      const target = this.binding(ref, bindingId);
      if (!plan || plan.status === 'rejected' || !target || !sameWorker(plan.worker, worker)
        || this.entity(ref, 'execution_continuation', bindingId)) return;
      const execution = this.execution(ref, plan.execution.executionId);
      if (plan.status === 'approved' && (plan.consumed || execution?.phase !== 'accepted')) return;
      const rejected = target.identity?.nativeSessionId !== plan.nativeSessionId || !!execution?.terminal || !!execution?.cancelRequested;
      this.saveExecutionContinuation(ref, bindingId, {
        ...plan, ...(plan.status === 'planned' ? { target: target.ref } : {}), status: rejected ? 'rejected' : plan.status,
      });
    });
  }
  rejectExecutionContinuation(ref: ContractSessionRef, bindingId: string): void {
    this.transaction(() => {
      const plan = this.entity<PlannedExecutionContinuation>(ref, 'execution_continuation', bindingId);
      const execution = plan && this.execution(ref, plan.execution.executionId);
      if (!plan || plan.status === 'rejected' || (plan.status === 'approved' && execution?.phase !== 'accepted' && !execution?.terminal)) return;
      this.saveExecutionContinuation(ref, bindingId, { ...plan, status: 'rejected' });
    });
  }
  consumeExecutionContinuation(ref: ContractSessionRef, worker: WorkerRef, execution: ExecutionRef, runtime: RuntimeRef): void {
    this.transaction(() => {
      const rows = this.db.prepare("SELECT id,value FROM entities WHERE session_key=? AND kind='execution_continuation' AND phase='approved' AND json_extract(value,'$.execution.executionId')=?")
        .all(sessionKey(ref), execution.executionId) as Array<{ id: string; value: string }>;
      for (const row of rows) {
        const plan = JSON.parse(row.value) as PlannedExecutionContinuation;
        if (plan.consumed || !sameWorker(plan.worker, worker) || !sameExecution(plan.execution, execution)
          || !sameRuntime(plan.target, runtime)) continue;
        this.saveExecutionContinuation(ref, row.id, { ...plan, consumed: true });
      }
    });
  }
  executionContinuationFailureRuntime(ref: ContractSessionRef, worker: WorkerRef,
    failure: RuntimeExecutionContinuationFailure, origin: RuntimeRef, errorCode: string): RuntimeRef | undefined {
    const request = failure?.continuation;
    if (typeof failure?.bindingId !== 'string' || !failure.bindingId || request?.reason !== 'traex-auto-model'
      || !request.execution?.executionId || request.execution.dispatchAttempt !== undefined || !request.from?.runtimeId) return;
    const state = this.read(ref);
    const source = this.runtime(ref, request.from.runtimeId);
    const execution = this.execution(ref, request.execution.executionId);
    if (!sameWorker(state?.worker, worker) || !source || !sameWorker(source.worker, worker)
      || !sameRuntime(source.ref, request.from) || source.identity?.proof !== 'process_start'
      || !request.nativeSessionId || source.identity.nativeSessionId !== request.nativeSessionId
      || !execution?.runtime || !sameExecution(execution.ref, request.execution)
      || !this.authorizedProducer(ref, origin, worker)
      || (execution.terminal && (execution.phase !== 'failed' || execution.terminal.errorCode !== errorCode))) return;
    const plan = this.entity<PlannedExecutionContinuation>(ref, 'execution_continuation', failure.bindingId);
    if (plan) {
      if (plan.consumed || !this.bindingProducer(ref, failure.bindingId, worker) || !sameWorker(plan.worker, worker)
        || !sameRuntime(plan.from, request.from) || !sameExecution(plan.execution, request.execution)
        || plan.nativeSessionId !== request.nativeSessionId || !sameRuntime(origin, plan.executionRuntime)) return;
      if (!sameRuntime(execution.runtime, plan.executionRuntime)
        && (!sameRuntime(execution.runtime, plan.target)
          || (!execution.terminal && (plan.status !== 'approved' || execution.phase !== 'accepted')))) return;
    } else if (this.binding(ref, failure.bindingId) || !sameRuntime(execution.runtime, origin)
      || (!sameRuntime(origin, request.from) && !this.continuedExecution(ref, origin, worker, execution.ref))) return;
    return execution.runtime;
  }
  continuationFailureDelivered(ref: ContractSessionRef, execution: ExecutionRef, errorCode: string): boolean {
    const receipt = this.entity<{ execution: ExecutionRef; errorCode: string }>(ref, 'continuation_failure_delivery', execution.executionId);
    return !!receipt && sameExecution(receipt.execution, execution) && receipt.errorCode === errorCode;
  }
  confirmContinuationFailureDelivery(ref: ContractSessionRef, execution: ExecutionRef, errorCode: string): void {
    this.transaction(() => {
      const current = this.execution(ref, execution.executionId);
      if (!sameExecution(current?.ref, execution) || current?.terminal?.status !== 'failed' || current.terminal.errorCode !== errorCode) {
        throw new Error('execution_continuation_failure_unproven');
      }
      this.saveVersionedEntity(ref, 'continuation_failure_delivery', execution.executionId, 'delivered', { execution, errorCode });
    });
  }
  executionContinuation(ref: ContractSessionRef, bindingId: string): RuntimeExecutionContinuationResult | undefined {
    const plan = this.entity<PlannedExecutionContinuation>(ref, 'execution_continuation', bindingId);
    if (!plan || plan.status === 'planned') return;
    const execution = this.execution(ref, plan.execution.executionId);
    const rejected = !execution || !!execution.terminal || execution.cancelRequested
      || ['reconciling', 'blocked', 'waiting_input'].includes(execution.phase);
    return { execution: plan.execution, status: rejected ? 'rejected' : plan.status };
  }
  reserveRuntime(ref: ContractSessionRef, worker: WorkerRef, bindingId?: string): RuntimeRef {
    return this.transaction(() => {
      const bound = bindingId ? this.binding(ref, bindingId) : undefined;
      if (bound) return bound.ref;
      const state = this.read(ref); if (!state) throw new Error('contract_session_missing');
      const epoch = Math.max(state.runtimeEpoch, this.epochFloor(sessionKey(ref))) + 1;
      const runtime: RuntimeContract = { ref: { runtimeId: randomUUID(), epoch }, worker, phase: 'starting', promptReady: false, promptReadySequence: 0 };
      const result = this.applyInside(ref, { type: 'runtime_reserved', runtime }, randomUUID(), state.revision);
      if (result.decision !== 'applied') throw new Error('runtime_reservation_failed');
      if (bindingId) this.db.prepare('INSERT INTO runtime_bindings(session_key,binding_id,runtime_id,worker_id,generation) VALUES(?,?,?,?,?)').run(sessionKey(ref), bindingId, runtime.ref.runtimeId, worker.workerId, worker.generation);
      return runtime.ref;
    });
  }
  bindRuntime(ref: ContractSessionRef, proposed: RuntimeRef, worker: WorkerRef, identity: RuntimeIdentity, operationId?: string, continued?: RuntimeRef): RuntimeContract {
    return this.transaction(() => {
      const previous = this.runtime(ref);
      const reserved = this.runtime(ref, proposed.runtimeId);
      if (!reserved || !sameRuntime(reserved.ref, proposed)) throw new Error('runtime_reservation_missing');
      if (!reserved.identity && ['stopped', 'retiring'].includes(reserved.phase)) throw new Error('runtime_reservation_abandoned');
      if (reserved.identity && reusableRuntimeIdentity(reserved.identity, identity) && reserved.worker.workerId === worker.workerId) return reserved;
      if (reserved.identity && reserved.worker.workerId === worker.workerId && reserved.identity.proof !== 'opaque') {
        const old = reserved.identity;
        if (old.backend !== identity.backend || old.physicalId !== identity.physicalId || old.proof !== identity.proof
          || (old.nativeSessionId !== undefined && old.nativeSessionId !== identity.nativeSessionId)
          || (old.nativeGeneration !== undefined && old.nativeGeneration !== identity.nativeGeneration)) throw new Error('runtime_identity_changed');
      }
      const enriching = !!reserved.identity && reserved.worker.workerId === worker.workerId;
      let reuse = previous && !['retiring', 'stopped'].includes(previous.phase) && reusableRuntimeIdentity(previous.identity, identity) ? previous : undefined;
      const sameBarePhysical = !!previous?.identity && samePhysicalRuntimeIdentity(previous.identity, identity);
      const continuedBareLauncher = !!previous?.identity && !!continued && sameWorker(previous.worker, worker)
        && this.runtimeContinues(ref, previous.ref, continued, worker)
        && previous.identity.proof === 'process_start' && previous.identity.nativeGeneration === undefined;
      if (!reuse && !reserved.identity && identity.proof === 'process_start' && identity.nativeSessionId
        && previous?.identity && previous.identity.nativeSessionId === undefined
        && (sameBarePhysical || continuedBareLauncher)) {
        // Repair an unbound/bare intermediate observation only on a NEW binding.
        // Proven transitions or outstanding work in that interval prevent reuse.
        const history = (this.db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='runtime'").all(sessionKey(ref)) as Array<{ value: string }>).map(row => JSON.parse(row.value) as RuntimeContract);
        const executions = this.executions(ref);
        const previousHasBoundWork = hasBoundWork(executions, previous.ref);
        if (previousHasBoundWork && sameBarePhysical) {
          // Work already bound to the selected bare observation keeps the older
          // runtime out of reach, even after that newer work settled. The
          // complete identity is that same live process, so it completes the
          // selected runtime: refusing the binding would leave a re-attached
          // worker, and that work, with no runtime.
          if (['retiring', 'stopped'].includes(previous.phase)) throw new Error('runtime_recovery_has_active_execution');
          reuse = previous;
        }
        const records = (this.db.prepare("SELECT value FROM events WHERE session_key=? AND type IN ('runtime_bound','runtime_reserved')").all(sessionKey(ref)) as Array<{ value: string }>).map(row => JSON.parse(row.value) as Extract<ContractEvent, { type: 'runtime_bound' | 'runtime_reserved' }>);
        const candidates = reuse || previousHasBoundWork ? [] : history.filter(runtime => runtime.phase === 'unresolved'
          && runtime.ref.epoch < previous.ref.epoch && reusableRuntimeIdentity(runtime.identity, identity));
        if (candidates.length === 1) {
          const candidate = candidates[0];
          const interval = history.filter(runtime => runtime.ref.epoch > candidate.ref.epoch
            && runtime.ref.epoch < proposed.epoch);
          const proven = records.filter(event => event.type === 'runtime_bound').map(event => event.runtime)
            .filter(runtime => runtime.ref.epoch > candidate.ref.epoch && runtime.ref.epoch < proposed.epoch);
          const isContinuedBareLauncher = (runtime: RuntimeContract): boolean => !!continued
            && sameWorker(runtime.worker, worker)
            && this.runtimeContinues(ref, runtime.ref, continued, worker)
            && runtime.identity?.proof === 'process_start'
            && runtime.identity.nativeSessionId === undefined
            && runtime.identity.nativeGeneration === undefined;
          const uncertainOnly = [...interval, ...proven].every(runtime => !runtime.identity || ((samePhysicalRuntimeIdentity(runtime.identity, identity)
            && runtime.identity.nativeSessionId === undefined && runtime.identity.nativeGeneration === undefined)
            || isContinuedBareLauncher(runtime)));
          const intervalRuntimesWithWork = interval.filter(runtime => hasBoundWork(executions, runtime.ref));
          if (intervalRuntimesWithWork.some(runtime => !isContinuedBareLauncher(runtime))) {
            throw new Error('runtime_recovery_has_active_execution');
          }
          const candidateProofs = records.filter(event => event.type === 'runtime_bound' && sameRuntime(event.runtime.ref, candidate.ref));
          const complete = intervalRuntimesWithWork.length === 0
            && interval.length === proposed.epoch - candidate.ref.epoch - 1
            && new Set(interval.map(runtime => runtime.ref.epoch)).size === interval.length
            && interval.every(runtime => Number.isSafeInteger(runtime.ref.epoch)
              && records.some(event => event.type === 'runtime_reserved' && sameRuntime(event.runtime.ref, runtime.ref)))
            && candidateProofs.some(event => reusableRuntimeIdentity(event.runtime.identity, identity))
            && candidateProofs.every(event => !event.runtime.identity || event.runtime.identity.proof === 'opaque'
              || (samePhysicalRuntimeIdentity(event.runtime.identity, identity)
                && (event.runtime.identity.nativeSessionId === undefined || event.runtime.identity.nativeSessionId === identity.nativeSessionId)
                && (event.runtime.identity.nativeGeneration === undefined || event.runtime.identity.nativeGeneration === identity.nativeGeneration)));
          if (uncertainOnly && complete) reuse = candidate;
        }
      }
      const runtime: RuntimeContract = { ...(reuse ?? reserved), worker, identity,
        ...(!enriching ? { phase: 'starting' as const, promptReady: false } : {}) };
      const result = this.applyInside(ref, { type: 'runtime_bound', runtime, ...(operationId ? { operationId } : {}) }, randomUUID());
      if (!['applied', 'historical'].includes(result.decision)) throw new Error(`runtime_binding_${result.decision}`);
      if (result.decision === 'applied' && previous && !sameRuntime(previous.ref, runtime.ref) && !['stopped', 'unresolved'].includes(previous.phase)) {
        this.saveEntity(ref, 'runtime', previous.ref.runtimeId, 'retiring', { ...previous, phase: 'retiring', promptReady: false });
      }
      this.db.prepare('UPDATE runtime_bindings SET runtime_id=? WHERE session_key=? AND runtime_id=? AND worker_id=? AND generation=?').run(runtime.ref.runtimeId, sessionKey(ref), proposed.runtimeId, worker.workerId, worker.generation);
      this.db.prepare('INSERT OR IGNORE INTO runtime_producers(session_key,runtime_id,worker_id,generation) VALUES(?,?,?,?)').run(sessionKey(ref), runtime.ref.runtimeId, worker.workerId, worker.generation);
      return result.runtime ?? runtime;
    });
  }
  deferEvent(ref: ContractSessionRef, bindingId: string, eventId: string, sequence: number, message: unknown): void {
    this.db.prepare('INSERT OR IGNORE INTO deferred_events(session_key,binding_id,event_id,sequence,value) VALUES(?,?,?,?,?)').run(sessionKey(ref), bindingId, eventId, sequence, JSON.stringify(message));
  }
  deferredEvents<T>(ref: ContractSessionRef, bindingId: string): T[] {
    return (this.db.prepare('SELECT value FROM deferred_events WHERE session_key=? AND binding_id=? ORDER BY sequence,event_id').all(sessionKey(ref), bindingId) as Array<{ value: string }>).map(row => JSON.parse(row.value));
  }
  /** Physical exits retained while a replacement decides whether their legacy
   * lifecycle notification may run. Other deferred event types stay scoped to
   * their own binding and never join this replay path. */
  deferredPhysicalExits<T>(ref: ContractSessionRef): T[] {
    return (this.db.prepare("SELECT value FROM deferred_events WHERE session_key=? AND json_extract(value,'$.type')='claude_exit' ORDER BY sequence,event_id").all(sessionKey(ref)) as Array<{ value: string }>).map(row => JSON.parse(row.value));
  }
  /** Claim the legacy notification separately from contract event dedup. The
   * same daemon owner cannot notify twice concurrently; a new owner may only
   * reclaim an unfinished notification after a process restart. */
  claimPhysicalExitNotification(ref: ContractSessionRef, eventId: string, owner: string): 'claimed' | 'already_notifying' | 'settled' {
    return this.transaction(() => {
      const current = this.entity<{ state: string; owner: string }>(ref, 'physical_exit_notification', eventId);
      if (current?.state === 'settled') return 'settled';
      if (current?.state === 'notifying' && current.owner === owner) return 'already_notifying';
      if (current && !['pending', 'notifying'].includes(current.state)) return 'already_notifying';
      this.saveEntity(ref, 'physical_exit_notification', eventId, 'notifying', { state: 'notifying', owner });
      return 'claimed';
    });
  }
  settlePhysicalExitNotification(ref: ContractSessionRef, eventId: string, owner: string): void {
    this.transaction(() => {
      const current = this.entity<{ state: string; owner: string }>(ref, 'physical_exit_notification', eventId);
      if (current?.state === 'settled') return;
      // A stale owner must not settle a newer owner's in-flight claim.
      if (current?.state === 'notifying' && current.owner !== owner) return;
      this.saveEntity(ref, 'physical_exit_notification', eventId, 'settled', { state: 'settled', owner });
    });
  }
  releasePhysicalExitNotification(ref: ContractSessionRef, eventId: string, owner: string): void {
    this.transaction(() => {
      const current = this.entity<{ state: string; owner: string }>(ref, 'physical_exit_notification', eventId);
      if (current?.state !== 'notifying' || current.owner !== owner) return;
      this.saveEntity(ref, 'physical_exit_notification', eventId, 'pending', { state: 'pending', owner });
    });
  }
  discardDeferred(ref: ContractSessionRef, bindingId: string): void {
    this.db.prepare('DELETE FROM deferred_events WHERE session_key=? AND binding_id=?').run(sessionKey(ref), bindingId);
  }
  acknowledgeDeferred(ref: ContractSessionRef, eventId: string, rejectedMessage?: unknown): void {
    if (rejectedMessage !== undefined) {
      this.db.prepare('DELETE FROM deferred_events WHERE session_key=? AND event_id=? AND value=?').run(sessionKey(ref), eventId, JSON.stringify(rejectedMessage));
    } else this.db.prepare('DELETE FROM deferred_events WHERE session_key=? AND event_id=?').run(sessionKey(ref), eventId);
  }
  binding(ref: ContractSessionRef, bindingId: string): RuntimeContract | undefined {
    const row = this.db.prepare('SELECT runtime_id FROM runtime_bindings WHERE session_key=? AND binding_id=?').get(sessionKey(ref), bindingId) as { runtime_id: string } | undefined;
    return row ? this.runtime(ref, row.runtime_id) : undefined;
  }
  /** Latest usable runtime binding owned by the current worker. Opening turns
   * can close before activeRuntime exists, but the starting binding still
   * identifies the exact process that must be retired. */
  latestUsableBindingForWorker(ref: ContractSessionRef, worker: WorkerRef): RuntimeContract | undefined {
    const rows = this.db.prepare('SELECT binding_id FROM runtime_bindings WHERE session_key=? AND worker_id=? AND generation=? ORDER BY rowid DESC').all(sessionKey(ref), worker.workerId, worker.generation) as Array<{ binding_id: string }>;
    for (const row of rows) {
      const runtime = this.binding(ref, row.binding_id);
      if (runtime && runtime.phase !== 'unresolved') return runtime;
    }
    return undefined;
  }
  bindingProducer(ref: ContractSessionRef, bindingId: string, worker: WorkerRef): boolean {
    return !!this.db.prepare('SELECT binding_id FROM runtime_bindings WHERE session_key=? AND binding_id=? AND worker_id=? AND generation=?').get(sessionKey(ref), bindingId, worker.workerId, worker.generation);
  }
  authorizedProducer(ref: ContractSessionRef, runtime: RuntimeRef, worker: WorkerRef): boolean {
    const known = this.runtime(ref, runtime.runtimeId);
    return sameRuntime(known?.ref, runtime) && !!this.db.prepare('SELECT worker_id FROM runtime_producers WHERE session_key=? AND runtime_id=? AND worker_id=? AND generation=?').get(sessionKey(ref), runtime.runtimeId, worker.workerId, worker.generation);
  }
  executionObserverSource(ref: ContractSessionRef, worker: WorkerRef, execution: ExecutionRef) {
    const state = this.read(ref); const current = this.runtime(ref);
    const attempt = this.execution(ref, execution.executionId);
    const source = attempt?.runtime && this.runtime(ref, attempt.runtime.runtimeId);
    const lineage = source ? [source.ref, ...this.continuedRuntimes(ref, source.ref, source.worker)] : [];
    const survivor = lineage.length ? this.runtime(ref, lineage.at(-1)!.runtimeId) : undefined;
    if (!state || state.lifecycle !== 'active' || state.activeOperationId || !sameWorker(state.worker, worker)
        || !current || !sameWorker(current.worker, worker) || !['starting', 'ready'].includes(current.phase)
        || !sameExecution(attempt?.ref, execution) || !['submitting', 'accepted', 'reconciling'].includes(attempt!.phase) || attempt?.terminal
        || !source || !sameRuntime(attempt.runtime, source.ref) || sameWorker(source.worker, worker)
        || !survivor || (survivor.phase !== 'unresolved' && !sameRuntime(survivor.ref, current.ref)) || sameRuntime(source.ref, current.ref)
        || !current.identity?.nativeSessionId || !reusableRuntimeIdentity(survivor.identity, current.identity)) return undefined;
    return { source, state };
  }
  authorizeExecutionObserver(ref: ContractSessionRef, worker: WorkerRef, execution: ExecutionRef): boolean {
    return this.transaction(() => {
      const eligible = this.executionObserverSource(ref, worker, execution);
      if (!eligible) return false;
      const { source, state } = eligible;
      if (this.authorizedExecutionObserver(ref, source.ref, worker, execution)) return true;
      this.saveEntity(ref, 'execution_observer', JSON.stringify([worker.workerId, worker.generation, execution.executionId]),
        'authorized', { worker, execution, runtime: source.ref });
      // Observer grants are part of the revision-gated primary snapshot.
      const updated = { ...state, revision: state.revision + 1 };
      const changed = this.db.prepare('UPDATE contracts SET revision=?,value=? WHERE session_key=? AND revision=?')
        .run(updated.revision, JSON.stringify(updated), sessionKey(ref), state.revision);
      if (Number(changed.changes) !== 1) throw new SessionContractConflict(state.revision);
      this.projectSession(ref, updated);
      return true;
    });
  }
  authorizedExecutionObserver(ref: ContractSessionRef, runtime: RuntimeRef, worker: WorkerRef, execution?: ExecutionRef): boolean {
    if (!execution) return false;
    const value = this.entity<{ worker: WorkerRef; execution: ExecutionRef; runtime: RuntimeRef }>(ref,
      'execution_observer', JSON.stringify([worker.workerId, worker.generation, execution.executionId]));
    return !!value && sameWorker(value.worker, worker) && sameExecution(value.execution, execution)
      && sameRuntime(value.runtime, runtime) && sameRuntime(this.execution(ref, execution.executionId)?.runtime, runtime);
  }
  /** The live CLI of `from` became `to` without restarting. Attempts already
   * bound to `from` keep running in that process and stay on their runtime. */
  continueRuntime(ref: ContractSessionRef, from: RuntimeRef, to: RuntimeRef, worker: WorkerRef, checkpoint = false): void {
    if (checkpoint) this.saveVersionedEntity(ref, 'runtime_continuation', from.runtimeId, 'active', { from, to, worker });
    else this.saveEntity(ref, 'runtime_continuation', from.runtimeId, 'active', { from, to, worker });
  }
  /** Runtimes the live CLI of `from` became through `worker`'s in-process continuations, in order. */
  continuedRuntimes(ref: ContractSessionRef, from: RuntimeRef, worker: WorkerRef): RuntimeRef[] {
    const chain: RuntimeRef[] = [];
    let current = from;
    for (let hops = 0; hops < 16; hops++) {
      const link = this.entity<{ from: RuntimeRef; to: RuntimeRef; worker: WorkerRef }>(ref, 'runtime_continuation', current.runtimeId);
      if (!link || !sameRuntime(link.from, current) || !sameWorker(link.worker, worker)) break;
      chain.push(link.to); current = link.to;
    }
    return chain;
  }
  /** A physical exit stops the whole in-process lineage, even when reported
   * under its newest binding. This is NOT execution/observation authority. */
  runtimeExitLineage(ref: ContractSessionRef, origin: RuntimeRef, worker: WorkerRef): RuntimeRef[] {
    const neighbors = new Map<string, RuntimeRef[]>();
    const key = (runtime: RuntimeRef): string => JSON.stringify([runtime.runtimeId, runtime.epoch]);
    const link = (from: RuntimeRef, to: RuntimeRef): void => {
      const adjacent = neighbors.get(key(from)) ?? [];
      adjacent.push(to); neighbors.set(key(from), adjacent);
    };
    const rows = this.db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='runtime_continuation'")
      .all(sessionKey(ref)) as Array<{ value: string }>;
    for (const row of rows) {
      const edge = JSON.parse(row.value) as { from: RuntimeRef; to: RuntimeRef; worker: WorkerRef };
      if (!sameWorker(edge.worker, worker)) continue;
      link(edge.from, edge.to); link(edge.to, edge.from);
    }
    const lineage = [origin]; const visited = new Set([key(origin)]);
    for (const runtime of lineage) {
      for (const adjacent of neighbors.get(key(runtime)) ?? []) {
        if (visited.has(key(adjacent))) continue;
        visited.add(key(adjacent)); lineage.push(adjacent);
      }
    }
    return lineage;
  }
  /** `from` is `to`, or became it through `worker`'s in-process continuations. */
  runtimeContinues(ref: ContractSessionRef, from: RuntimeRef, to: RuntimeRef, worker: WorkerRef): boolean {
    return sameRuntime(from, to) || this.continuedRuntimes(ref, from, worker).some(runtime => sameRuntime(runtime, to));
  }
  /** An attempt bound to a runtime its own worker continued into the active one. */
  continuedExecution(ref: ContractSessionRef, runtime: RuntimeRef, worker: WorkerRef, execution?: ExecutionRef): boolean {
    const active = this.read(ref)?.activeRuntime;
    const attempt = execution ? this.execution(ref, execution.executionId) : undefined;
    if (!active || !attempt || !sameExecution(attempt.ref, execution) || !sameRuntime(attempt.runtime, runtime)) return false;
    return !sameRuntime(runtime, active) && this.runtimeContinues(ref, runtime, active, worker);
  }
  admitExecution(ref: ContractSessionRef, turnId: string, dispatchAttempt?: number, admissionId?: string): ExecutionContract {
    return this.transaction(() => {
      const session = this.read(ref); if (!session) throw new Error('contract_session_missing');
      const executionId = createHash('sha256').update(JSON.stringify([ref, admissionId ?? turnId, dispatchAttempt ?? null])).digest('hex');
      if (this.executionObservationAliases(ref).some(value => value.alias.ref.turnId === turnId
        && value.alias.ref.dispatchAttempt === dispatchAttempt)) throw new Error('execution_is_observation_alias');
      const existing = this.execution(ref, executionId); if (existing) return existing;
      const execution: ExecutionContract = { ref: { executionId, turnId, ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}) }, phase: 'queued', deliveries: [], cancelRequested: false, revision: 0 };
      const result = this.applyInside(ref, { type: 'execution_admitted', execution }, `admission:${executionId}`);
      if (result.decision !== 'applied') throw new Error('execution_admission_failed'); return execution;
    });
  }
  bindQueuedExecution(ref: ContractSessionRef, execution: ExecutionRef, runtime: RuntimeRef): ExecutionContract {
    return this.transaction(() => {
      const value = this.execution(ref, execution.executionId); if (!value) throw new Error('execution_missing');
      if (value.ref.turnId !== execution.turnId || value.ref.dispatchAttempt !== execution.dispatchAttempt || !sameRuntime(this.runtime(ref, runtime.runtimeId)?.ref, runtime)) throw new Error('execution_binding_unproven');
      if (value.runtime && !sameRuntime(value.runtime, runtime)) throw new Error('execution_runtime_conflict');
      value.runtime = runtime; this.saveEntity(ref, 'execution', value.ref.executionId, value.phase, value); return value;
    });
  }
  beginOperation(ref: ContractSessionRef, kind: ControlKind, options: { operationId?: string; runtime?: RuntimeRef; execution?: ExecutionRef; proposedRuntime?: RuntimeRef } = {}): { operation: ControlOperation; joined: boolean } {
    return this.transaction(() => {
      const session = this.read(ref); if (!session) throw new Error('contract_session_missing');
      const active = this.operation(ref);
      const supersedes = !!active && canSupersedeControlOperation(active, kind);
      if (active && !supersedes) {
        if (active.kind !== kind || (options.execution && active.targetExecution?.executionId !== options.execution.executionId)) throw new Error('control_operation_in_progress');
        return { operation: active, joined: true };
      }
      if (active?.kind === 'close' && kind === 'close') return { operation: active, joined: true };
      const operation: ControlOperation = { operationId: options.operationId ?? randomUUID(), kind, phase: 'planned', targetRuntime: options.runtime ?? session.activeRuntime, targetExecution: options.execution, proposedRuntime: options.proposedRuntime, expectedRevision: session.revision, previousLifecycle: supersedes && kind === 'restart' ? active!.previousLifecycle ?? 'active' : session.lifecycle };
      const result = this.applyInside(ref, { type: 'control_requested', operation }, `operation:${operation.operationId}`, session.revision);
      if (result.decision !== 'applied') throw new Error(`control_request_${result.decision}`); return { operation, joined: false };
    });
  }
  /** `execution` was moved by re-attachment from `from`, possibly over several
   *  restarts, and now runs on `to`. */
  executionReattachedFrom(ref: ContractSessionRef, execution: ExecutionRef, from: RuntimeRef, to: RuntimeRef): boolean {
    let current = from;
    for (let hops = 0; hops < 16; hops++) {
      const link = this.entity<{ execution: ExecutionRef; from: RuntimeRef; to: RuntimeRef }>(ref, 'execution_reattachment',
        JSON.stringify([execution.executionId, current.runtimeId]));
      if (!link || !sameExecution(link.execution, execution) || !sameRuntime(link.from, current)) return false;
      if (sameRuntime(link.to, to)) return true;
      current = link.to;
    }
    return false;
  }
  /**
   * A successor worker re-attached the CLI process an older worker generation
   * left running with attempts in flight (a daemon restart keeps the pane and
   * its CLI). When the live runtime's identity is that same process — same
   * backend, pid and kernel start time — in the same native conversation, those
   * attempts are still running in it; they move onto the live runtime, keeping
   * their phase, and nothing is re-submitted.
   *
   * A successor normally proves this on its first binding and simply reuses the
   * old runtime, or completes its bare first observation through a new binding.
   * A CLI whose native conversation id only arrives after that binding, enriching
   * it in place (Antigravity reads it from the process's open files once
   * re-attached), got a new runtime first and kept it: its running attempt stayed
   * on the lost one, and every later report of it, its final reply included, was
   * refused as `execution_scope_unproven`.
   *
   * Fail closed, on the same evidence a reuse needs: only an older worker's
   * runtime whose loss was recorded (`unresolved`); a live runtime with no
   * attempt of its own yet; the same process and conversation in every binding
   * the two runtimes ever had; and between them nothing but bare re-observations
   * of that process (or this worker's own launcher continued into it) that ran
   * no work. A lifecycle operation keeps every attempt where it is.
   */
  reattachPredecessorExecutions(ref: ContractSessionRef, live: RuntimeRef, worker: WorkerRef): ExecutionRef[] {
    return this.transaction(() => {
      const state = this.read(ref);
      const current = this.runtime(ref, live.runtimeId);
      const identity = current?.identity;
      if (!state || state.lifecycle !== 'active' || state.activeOperationId || !sameWorker(state.worker, worker)
        || !current || !sameRuntime(current.ref, live) || !sameRuntime(state.activeRuntime, live)
        || !sameWorker(current.worker, worker) || !['starting', 'ready'].includes(current.phase)
        || identity?.proof !== 'process_start' || !identity.nativeSessionId) return [];
      const executions = this.executions(ref);
      // Any input already run here means the CLI moved on since, even after
      // that newer attempt settled; a late older reply must not follow it.
      if (hasBoundWork(executions, live)) return [];
      const open = executions.filter(execution => execution.runtime && !execution.terminal && !terminalPhase(execution.phase));
      if (!open.length) return [];
      const history = (this.db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='runtime'").all(sessionKey(ref)) as Array<{ value: string }>)
        .map(row => JSON.parse(row.value) as RuntimeContract);
      const records = (this.db.prepare("SELECT value FROM events WHERE session_key=? AND type IN ('runtime_bound','runtime_reserved')").all(sessionKey(ref)) as Array<{ value: string }>)
        .map(row => JSON.parse(row.value) as Extract<ContractEvent, { type: 'runtime_bound' | 'runtime_reserved' }>);
      const bound = records.flatMap(event => event.type === 'runtime_bound' ? [event.runtime] : []);
      const sameConversation = (other?: RuntimeIdentity): boolean => !!other && samePhysicalRuntimeIdentity(other, identity)
        && (other.nativeSessionId === undefined || other.nativeSessionId === identity.nativeSessionId)
        && (other.nativeGeneration === undefined || other.nativeGeneration === identity.nativeGeneration);
      if (!bound.filter(runtime => sameRuntime(runtime.ref, live)).every(runtime => !runtime.identity || sameConversation(runtime.identity))) return [];
      const continuedBareLauncher = (runtime: RuntimeContract): boolean => sameWorker(runtime.worker, worker)
        && this.runtimeContinues(ref, runtime.ref, live, worker)
        && runtime.identity?.proof === 'process_start'
        && runtime.identity.nativeSessionId === undefined && runtime.identity.nativeGeneration === undefined;
      const moved: ExecutionRef[] = [];
      for (const execution of open) {
        const source = this.runtime(ref, execution.runtime!.runtimeId);
        if (!source || !sameRuntime(source.ref, execution.runtime)) continue;
        // This worker already observes it there under a host grant (Codex);
        // moving it would void the grant its in-flight reports carry.
        if (this.authorizedExecutionObserver(ref, source.ref, worker, execution.ref)) continue;
        // In-process continuations keep an attempt on the runtime it was
        // submitted under; its process is the last runtime of that lineage.
        const lineage = [source.ref, ...this.continuedRuntimes(ref, source.ref, source.worker)];
        const survivor = this.runtime(ref, lineage.at(-1)!.runtimeId);
        if (!survivor || sameWorker(survivor.worker, worker) || survivor.worker.generation >= worker.generation
          || survivor.phase !== 'unresolved' || survivor.ref.epoch >= live.epoch
          || !reusableRuntimeIdentity(survivor.identity, identity)) continue;
        // The survivor was only ever bound to this process and conversation.
        if (!bound.filter(runtime => sameRuntime(runtime.ref, survivor.ref))
          .every(runtime => !runtime.identity || runtime.identity.proof === 'opaque' || sameConversation(runtime.identity))) continue;
        // Every epoch between them is accounted for, and in every binding it
        // ever had only re-observes this process without contradicting the
        // conversation, or is this worker's own bare launcher whose CLI became
        // the live runtime; none ran work.
        const between = (runtime: RuntimeContract): boolean => runtime.ref.epoch > survivor.ref.epoch && runtime.ref.epoch < live.epoch;
        const interval = history.filter(between);
        const complete = interval.length === live.epoch - survivor.ref.epoch - 1
          && new Set(interval.map(runtime => runtime.ref.epoch)).size === interval.length
          && interval.every(runtime => records.some(event => event.type === 'runtime_reserved' && sameRuntime(event.runtime.ref, runtime.ref)));
        const uncertainOnly = [...interval, ...bound.filter(between)]
          .every(runtime => !runtime.identity || sameConversation(runtime.identity) || continuedBareLauncher(runtime))
          && interval.every(runtime => !hasBoundWork(executions, runtime.ref));
        if (!complete || !uncertainOnly) continue;
        const result = this.applyInside(ref, { type: 'execution_reattached', execution: execution.ref, from: execution.runtime!, runtime: live },
          `reattach:${execution.ref.executionId}:${live.runtimeId}:${live.epoch}`);
        if (result.decision !== 'applied') continue;
        // Output frozen under the runtime it moved from (a durable handoff)
        // still names that runtime; keep the link that proves where it went.
        this.saveEntity(ref, 'execution_reattachment', JSON.stringify([execution.ref.executionId, execution.runtime!.runtimeId]),
          'active', { execution: execution.ref, from: execution.runtime, to: live });
        moved.push(execution.ref);
      }
      return moved;
    });
  }
  markUnresolvedExecutions(ref: ContractSessionRef, runtime: RuntimeRef): void {
    this.transaction(() => {
      for (const execution of this.executions(ref).filter(e => sameRuntime(e.runtime, runtime) && !terminalPhase(e.phase))) {
        this.apply(ref, { type: 'execution_terminal', execution: execution.ref, runtime, status: 'reconciling', evidence: 'observer_loss' });
      }
    });
  }
}
const stores = new Map<string, SessionContractStore>();
export function sessionContractStore(dataDir: string, appId: string): SessionContractStore {
  const normalizedDataDir = resolve(dataDir);
  const key = `${normalizedDataDir}:${appId}`;
  const previous = stores.get(key);
  if (previous?.isCurrentDatabase()) return previous;
  const floors = previous?.knownEpochFloors();
  previous?.close();
  const store = new SessionContractStore(normalizedDataDir, appId);
  try {
    if (floors) store.retainEpochFloors(floors);
  } catch (error) {
    try { store.close(); } catch { /* preserve the failed refresh cause */ }
    // Keep the closed predecessor's allocator knowledge for the next retry.
    throw error;
  }
  stores.set(key, store);
  return store;
}
