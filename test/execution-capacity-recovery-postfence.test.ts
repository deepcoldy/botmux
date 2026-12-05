import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { ContractScope, SessionContractBootstrap, RuntimeRef } from '../src/services/session-contract.js';
import type { CapacityRequest, ExecutionCapacityRecord, ExecutionCapacityRecoveryReceipt } from '../src/services/execution-capacity.js';
import { ExecutionCapacitySqlMeter } from './helpers/execution-capacity-sql-meter.js';

let dataDir: string;
const external = vi.hoisted(() => ({ spawn: vi.fn(), probe: vi.fn(), standalone: { value: true } }));
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Replace only external process creation and persistent-target observations.
// The session controller/contract, store, admission, restore, and callbacks stay real.
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: (...args: unknown[]) => external.spawn(...args), isStandaloneBinary: () => external.standalone.value,
}));
vi.mock('../src/core/persistent-backend.js', async original => ({
  ...await original<typeof import('../src/core/persistent-backend.js')>(),
  probePersistentBackendTarget: (...args: unknown[]) => external.probe(...args),
}));
import { registerBot, getBot } from '../src/bot-registry.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { logger } from '../src/utils/logger.js';
import * as sqlite from '../src/services/sqlite-compat.js';
import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import * as pool from '../src/core/worker-pool.js';
import { persistentBackendTargetForSession } from '../src/core/persistent-backend.js';
import { sessionWorkerProcessRuntime, readWorkerProcessStart } from '../src/core/session-worker-identity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { spawnSyncTsScript, spawnNodeTsScript } from './helpers/ts-runner.js';

const APP = 'recovery_exact_postfence_native';
const childScript = fileURLToPath(new URL('./helpers/execution-capacity-postfence-child.ts', import.meta.url));
const policy = resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 });
const sessions = new Map<string, DaemonSession>();
const workers: FakeWorker[] = [], processes: ChildProcess[] = [];
const originalOpen = sqlite.openDatabaseSyncOrThrow;
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
let meter: ExecutionCapacitySqlMeter, observer: sqlite.DatabaseSyncLike | undefined;
let configBefore: string | undefined, output: string | undefined;
let nextRow = 0;
const faults: sqlite.DatabaseSyncLike[] = [];
const state = () => store.readExecutionCapacityState(APP)!;
const record = (s: Session | DaemonSession) => state().records['session' in s ? s.session.sessionId : s.sessionId];
const held = () => Object.values(state().records).filter(r => r.token !== undefined);
const microtasks = () => vi.advanceTimersByTimeAsync(0);
function request(id: string): CapacityRequest {
  return { id, kind: 'fork', turnId: `turn-${id}`, admittedAt: Date.now(), state: 'prepared',
    payload: { content: `original input ${id}\nretain exact bytes` }, snapshot: { inputRef: `fixture/${id}`, id } };
}
function make(label: string): DaemonSession {
  const n = ++nextRow;
  const s = store.createSession(`oc_recovery_post_${n}`, `om_recovery_post_root_${n}`, label, 'group', 'thread');
  s.larkAppId = APP; s.creatorOpenId = 'ou_recovery_original'; store.updateSession(s);
  s.creatorBirth = store.freezeLegacySessionCreatorBirth(s.sessionId);
  const ds = { session: s, larkAppId: APP, chatId: s.chatId, chatType: 'group', scope: 'thread', worker: null,
    workerPort: null, workerToken: null, hasHistory: false, lastScreenStatus: 'idle', spawnedAt: Date.now(), lastMessageAt: Date.now() } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds); return ds;
}
function admit(ds: DaemonSession, id: string) {
  return capacity.admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, request: request(id), policy, bootId: 'recovery-old-owner' });
}
function fixture(generation: number | undefined = 7) {
  const a = make('original'), b = make('waiter-first'), c = make('waiter-second');
  const grant = admit(a, 'head'); expect(grant.kind).toBe('dispatch');
  if (grant.kind !== 'dispatch') throw new Error('valid fixture reservation required');
  expect(admit(a, 'tail').kind).toBe('waiting');
  expect(admit(b, 'waiter-first').kind).toBe('waiting'); expect(admit(c, 'waiter-second').kind).toBe('waiting');
  store.mutateExecutionCapacity(APP, journal => { journal.records[a.session.sessionId].workerGeneration = generation; });
  return { a, b, c, grant, before: record(a) };
}
type Fixture = ReturnType<typeof fixture>;
function backing(ds: DaemonSession) {
  ds.session.backendType = 'tmux';
  ds.session.persistentBackendTarget = { backendType: 'tmux', sessionName: `botmux-${ds.session.sessionId}`, socketName: 'recovery-owned-only' };
  store.updateSession(ds.session); return ds.session.persistentBackendTarget;
}
function targetKey(s: Session) {
  return JSON.stringify(persistentBackendTargetForSession({ session: s, larkAppId: APP, adoptedFrom: s.adoptedFrom } as DaemonSession) ?? null);
}
function receipt(ds: DaemonSession): ExecutionCapacityRecoveryReceipt {
  return capacity.executionCapacityRecoveryReceipt(record(ds), store.getOwnedSession(ds.session.sessionId), targetKey(ds.session));
}
function committed() {
  observer ??= originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'), { readOnly: true });
  const hit = observer.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as { value: string } | undefined;
  const rows = observer.prepare('SELECT session_id, row FROM sessions').all() as { session_id: string; row: string }[];
  return { state: hit ? JSON.parse(hit.value) : null, rows: Object.fromEntries(rows.map(r => [r.session_id, JSON.parse(r.row)])) };
}
function other(ds: DaemonSession, operation: Record<string, unknown>) {
  expect(meter.activeTransactions(), 'cross-process barriers must be outside every SQLite transaction').toBe(0);
  const token = record(ds).token;
  const child = spawnSyncTsScript(childScript, [JSON.stringify({ botId: APP, sessionId: ds.session.sessionId, token, ...operation })], {
    cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir }, encoding: 'utf8', timeout: 15000,
  });
  expect(child.error, String(child.stderr)).toBeUndefined(); expect(child.status, String(child.stderr)).toBe(0);
  const line = String(child.stdout).split('\n').find(s => s.startsWith('CAPACITY_POSTFENCE_COMMITTED '));
  expect(line, String(child.stdout)).toBeDefined();
  const ack = JSON.parse(line!.slice('CAPACITY_POSTFENCE_COMMITTED '.length));
  const file = realpathSync(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db')), stat = statSync(file);
  expect(ack.pid).not.toBe(process.pid); expect(ack.file).toBe(file); expect([ack.dev, ack.ino]).toEqual([stat.dev, stat.ino]);
  expect(ack.before.token).toBe(token);
  // Fresh reads on BOTH original connections observe the actual child commit.
  expect(record(ds)).toEqual(ack.after); expect(committed().state.records[ds.session.sessionId]).toEqual(ack.after);
  console.log('RECOVERY_POSTFENCE_CHILD_ACK', JSON.stringify(ack)); return ack;
}
function fence(ds: DaemonSession) {
  const snapshot = receipt(ds), ack = other(ds, { mode: 'fence', receipt: snapshot, bootId: pool.getDaemonBootId() });
  expect(ack.result).not.toBeNull(); expect(ack.after.token).toBe(snapshot.token);
  expect(ack.after.ownerEpoch).not.toBe(snapshot.ownerEpoch); expect(ack.after.recoveryFence.bootId).toBe(pool.getDaemonBootId());
  expect(ack.after.revision).toBe(snapshot.revision + 1); return { old: snapshot, stamp: ack.result as ExecutionCapacityRecoveryReceipt, after: ack.after as ExecutionCapacityRecord };
}
function restore() { pool.reconcileExecutionCapacityBeforeRestore(store.listSessions()); }
function retained(f: Fixture, expected: ExecutionCapacityRecord) {
  expect.soft(record(f.a), 'stale proof/callback cannot modify the fenced record').toEqual(expected);
  expect.soft(committed().state.records[f.a.session.sessionId]).toEqual(expected);
  expect.soft(committed().rows[f.a.session.sessionId].executionCapacity?.token).toBe(expected.token);
  pool.resumeExecutionCapacityQueue(); pool.drainExecutionCapacityQueue();
  expect.soft(record(f.a).token).toBe(expected.token); expect.soft(held()).toHaveLength(1);
  expect.soft(record(f.b).pending).toEqual([request('waiter-first')]); expect.soft(record(f.c).pending).toEqual([request('waiter-second')]);
  expect.soft(f.b.worker).toBeNull(); expect.soft(f.c.worker).toBeNull(); expect.soft(external.spawn).not.toHaveBeenCalled();
}
async function liveProcess() {
  const c = spawnNodeTsScript(childScript, [JSON.stringify({ mode: 'hold' })], {
    cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  processes.push(c);
  const identity = await new Promise<{ pid: number; procStart: string }>((resolve, reject) => {
    c.once('error', reject); c.once('exit', (code, signal) => reject(new Error(`owned child exited before identity ${code}/${signal}`)));
    c.on('message', (m: any) => { if (m.type === 'capacity-postfence-alive') resolve(m); });
  });
  expect(identity.pid).toBe(c.pid); expect(identity.procStart).toBe(readWorkerProcessStart(c.pid)); expect(identity.procStart).toBeTruthy();
  return { c, ...identity };
}
async function joinProcess(c: ChildProcess) {
  if (c.exitCode === null && c.signalCode === null) await new Promise<void>(resolve => { c.once('exit', () => resolve()); c.kill('SIGTERM'); });
  console.log('RECOVERY_POSTFENCE_OWNED_JOINED', JSON.stringify({ pid: c.pid, exitCode: c.exitCode, signalCode: c.signalCode, exec: c.spawnfile }));
}
async function boundFixture(stage: 'prepared' | 'attempted' | 'submitted' = 'attempted', gone = true) {
  const f = fixture(), child = await liveProcess(); backing(f.a);
  capacity.markExecutionCapacitySpawn(APP, f.a.session.sessionId, f.grant.token, 7, f.grant.ownerEpoch);
  capacity.bindExecutionCapacityWorker(APP, f.a.session.sessionId, f.grant.token, 7, child, f.grant.ownerEpoch);
  if (stage !== 'prepared') capacity.markExecutionCapacityDispatch(APP, f.a.session.sessionId, f.grant.token, 'head', 7, { ...child, ownerEpoch: f.grant.ownerEpoch });
  if (stage === 'submitted') capacity.observeExecutionCapacityInput(APP, f.a.session.sessionId, 'turn-head', 7, undefined, f.grant.ownerEpoch);
  if (gone) { await joinProcess(child.c); expect(readWorkerProcessStart(child.pid)).toBeUndefined(); }
  return { ...f, child, before: record(f.a) };
}
interface FakeWorker extends ChildProcess {
  messages: any[]; bootstrap?: SessionContractBootstrap; initial?: any; bindingId: string;
  runtime?: RuntimeRef; sequence: number; executions: Map<string, any>;
}
function fakeWorker(): FakeWorker {
  const w = Object.assign(new EventEmitter(), { pid: 900000000 + workers.length, connected: true, killed: false, exitCode: null,
    signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(), messages: [], executions: new Map(),
    bindingId: `recovery-native-binding-${workers.length}`, sequence: 0, kill: vi.fn(() => true) }) as unknown as FakeWorker;
  w.send = vi.fn((message: any, ...args: any[]) => {
    w.messages.push(structuredClone(message));
    if (message.type === 'init') { w.initial = message; w.bootstrap = message.sessionContract; }
    if (message.turnId && message.sessionCommand?.execution) w.executions.set(message.turnId, message.sessionCommand.execution);
    if (message.type === 'runtime_contract_reserved' || message.type === 'runtime_contract_assigned') w.runtime = message.runtime;
    const cb = args.find(a => typeof a === 'function'); cb?.(null); return true;
  }) as ChildProcess['send'];
  workers.push(w); return w;
}
function scoped(w: FakeWorker, message: Record<string, unknown>, workerOnly = false) {
  if (!w.bootstrap) throw new Error('native IPC requires the REAL controller bootstrap, not a fabricated envelope');
  const scope: ContractScope = workerOnly ? {} : { runtime: w.runtime,
    ...(message.turnId ? { execution: w.executions.get(String(message.turnId)) ?? w.initial.sessionCommand?.execution } : {}) };
  const sequence = ++w.sequence;
  w.emit('message', { ...message, sessionContract: { version: 2, session: w.bootstrap.session, producer: w.bootstrap.worker,
    sequence, eventId: `${w.bootstrap.worker.workerId}:${sequence}`, scope,
    ...(!workerOnly || String(message.type).startsWith('runtime_binding') ? { bindingId: w.bindingId } : {}) } });
}
async function ready(ds: DaemonSession) {
  const w = ds.worker as FakeWorker;
  w.emit('message', { type: 'worker_ipc_ready' }); await microtasks();
  expect(w.bootstrap?.version, 'native controller must remain load-bearing').toBe(2);
  scoped(w, { type: 'runtime_binding_started', bindingId: w.bindingId }, true); await microtasks();
  expect(w.messages.find(m => m.type === 'runtime_contract_reserved')?.mayStart).toBe(true);
  scoped(w, { type: 'runtime_binding', bindingId: w.bindingId, identity: { backend: 'pty', physicalId: w.bindingId, proof: 'opaque' } }, true); await microtasks();
  expect(w.messages.find(m => m.type === 'runtime_contract_assigned')?.mayExecute).toBe(true);
  scoped(w, { type: 'ready', port: 1234, token: 'recovery-owned-worker', cliId: 'codex', cliVersion: 'fixture' }, true);
  scoped(w, { type: 'prompt_ready' }); await microtasks(); expect(ds.workerReady).toBe(true); return w;
}
async function startTurn(ds: DaemonSession, turnId: string, alreadyReady = false) {
  const w = alreadyReady ? ds.worker as FakeWorker : await ready(ds);
  scoped(w, { type: 'turn_input_committed', turnId }); await microtasks();
  scoped(w, { type: 'turn_execution_started', turnId }); await microtasks();
  scoped(w, { type: 'screen_update', turnId, content: 'working', status: 'working', backgroundTasks: 0 }); await microtasks();
  scoped(w, { type: 'native_input_consumed', turnId }); await microtasks(); return w;
}
async function complete(w: FakeWorker, ds: DaemonSession, turnId: string) {
  scoped(w, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed' }); await microtasks();
  scoped(w, { type: 'screen_update', turnId, content: 'idle', status: 'idle', backgroundTasks: 0 }); await microtasks();
}
function exited(w: FakeWorker) { Object.assign(w, { exitCode: 0, connected: false }); w.emit('exit', 0, null); }
function fault(sql: string) {
  const db = originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db')); db.exec(sql); faults.push(db); return db;
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000000); nextRow = 0;
  configBefore = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  mkdirSync(process.env.SESSION_DATA_DIR!, { recursive: true }); dataDir = mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'recovery-postfence-'));
  const configPath = join(dataDir, 'supported-private-fixture-config.json');
  writeFileSync(configPath, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = configPath; invalidateGlobalConfigCache();
  output = process.env.POSTFENCE_EVIDENCE;
  sessions.clear(); workers.splice(0); processes.splice(0); external.standalone.value = true;
  external.spawn.mockReset().mockImplementation(fakeWorker); external.probe.mockReset().mockReturnValue('unknown');
  vi.mocked(logger.error).mockClear(); vi.mocked(logger.warn).mockClear();
  meter = new ExecutionCapacitySqlMeter();
  vi.spyOn(sqlite, 'openDatabaseSyncOrThrow').mockImplementation((...args) => {
    const db = originalOpen(...args); return basename(args[0]) === 'sessions.db' ? meter.wrap(db) : db;
  });
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 } });
  store.init(APP); pool.setActiveSessionsRegistry(sessions);
  pool.initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_recovery_private_no_transport', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => [...sessions.values()].filter(ds => ds.worker).length, closeSession: () => {} });
});
afterEach(async context => {
  // Always preserve body-end fixture bytes, including EVERY failed attempt,
  // before cleanup callbacks can alter them. The SQL WAL is copied as well.
  if (output) {
    const name = context.task.name, directory = join(output, 'fixtures', sha(name).slice(0, 16)); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'body-end.json'), JSON.stringify({ name, pid: process.pid, state: store.readExecutionCapacityState(APP) ?? null,
      committed: state() ? committed() : null, frames: meter.frames, activeTransactions: meter.activeTransactions(),
      messages: workers.map(w => ({ pid: w.pid, messages: w.messages })), logs: vi.mocked(logger.error).mock.calls }, null, 2));
    cpSync(dataDir, join(directory, 'native-fixture'), { recursive: true });
  }
  pool.__testOnly_setExecutionCapacityRestoreSnapshotHook(undefined);
  for (const c of processes.splice(0)) await joinProcess(c);
  for (const w of workers) if (w.exitCode === null) { Object.assign(w, { killed: true }); exited(w); }
  await microtasks(); pool.setActiveSessionsRegistry(undefined);
  pool.initWorkerPool({ sessionReply: async () => 'om_recovery_private', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
  observer?.close(); observer = undefined; faults.splice(0).forEach(db => db.close()); meter.closeRemaining();
  vi.restoreAllMocks();
  if (configBefore === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE; else process.env.BOTMUX_GLOBAL_CONFIG_FILE = configBefore;
  invalidateGlobalConfigCache(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

describe('RECOVERY post-fence exact authority on two real stores', () => {
  const fields = [
    ['token', undefined], ['ownerEpoch', undefined], ['revision', undefined],
    ['generation', 8], ['generation', undefined], ['pid', 900000099], ['pid', undefined],
    ['procStart', 'new-native-birth'], ['procStart', undefined],
    ['backendKey', undefined], ['sessionBackend', undefined],
  ] as const;
  for (const [field, value] of fields) it(`exact-stale-${field}-${value ?? 'undefined'}: advancement during a post-commit absent probe never releases or wakes`, async () => {
    const f = await boundFixture(); let advanced: ExecutionCapacityRecord | undefined; let observations = 0;
    external.probe.mockImplementation(() => {
      observations++;
      const committedFence = committed().state.records[f.a.session.sessionId];
      expect(committedFence.recoveryFence.bootId).toBe(pool.getDaemonBootId()); expect(committedFence.ownerEpoch).not.toBe(f.grant.ownerEpoch);
      const ack = other(f.a, { mode: 'advance', field, value }); advanced = ack.after;
      expect(ack.after.inFlight).toEqual(ack.before.inFlight); expect(ack.after.pending).toEqual(ack.before.pending); expect(ack.after.history).toEqual(ack.before.history);
      if (field !== 'sessionBackend') expect(ack.after.revision).toBe(ack.before.revision + 1);
      return 'missing';
    });
    restore(); expect(observations).toBe(1); expect(advanced).toBeDefined(); retained(f, advanced!);
    console.log('RECOVERY_POSTFENCE_STALE_RESULT', JSON.stringify({ field, value, expected: advanced, actual: record(f.a), spawns: external.spawn.mock.calls.length }));
  });
  it('exact-generation-undefined-to-defined: absence stamped at undefined generation cannot release a later generation', () => {
    const f = fixture();
    store.mutateExecutionCapacity(APP, journal => { journal.records[f.a.session.sessionId].workerGeneration = undefined; });
    const guard = fence(f.a); expect(guard.stamp.workerGeneration).toBeUndefined();
    const advanced = other(f.a, { mode: 'advance', field: 'generation', value: 7 }).after;
    capacity.reconcileExecutionCapacity(APP, f.a.session.sessionId, 'absent', pool.getDaemonBootId(), guard.stamp.token, { receipt: guard.stamp, kind: 'never_spawned' });
    retained(f, advanced);
  });
  for (const field of ['token', 'ownerEpoch'] as const) it(`begin-stale-${field}: changed authority refuses the new fence without touching the competing state`, () => {
    const f = fixture(), old = receipt(f.a), advanced = other(f.a, { mode: 'advance', field }).after;
    expect(capacity.beginExecutionCapacityRecovery(APP, f.a.session.sessionId, old, pool.getDaemonBootId())).toBeUndefined(); retained(f, advanced);
  });
  it('begin-stale-revision: same token/epoch but a stale revision fences fresh metadata, first UNKNOWN retains all inputs', () => {
    const f = fixture(), old = receipt(f.a);
    const advanced = other(f.a, { mode: 'advance', field: 'spawnIntent' }).after;
    const stamp = capacity.beginExecutionCapacityRecovery(APP, f.a.session.sessionId, old, pool.getDaemonBootId())!;
    expect(stamp.staleSnapshot).toBe(true); expect(stamp.spawnAttempted).toBe(true); expect(stamp.revision).toBe(advanced.revision + 1);
    capacity.reconcileExecutionCapacity(APP, f.a.session.sessionId, 'unknown', pool.getDaemonBootId(), stamp.token, { receipt: stamp, kind: 'unknown' });
    const after = record(f.a); expect(after.inFlight).toEqual(advanced.inFlight); expect(after.pending).toEqual(advanced.pending); expect(after.history).toEqual(advanced.history);
    retained(f, after);
  });
  for (const op of ['spawn', 'bind', 'dispatch', 'native', 'terminal', 'idle', 'fail', 'teardown'] as const) {
    it(`old-owner-${op}: original frozen receipt is refused after another store commits the fence`, async () => {
      const f = await boundFixture('submitted'); const guard = fence(f.a);
      const ack = other(f.a, { mode: 'old-operation', operation: op, receipt: guard.old, generation: 7, pid: f.child.pid,
        procStart: f.child.procStart, requestId: 'head', turnId: 'turn-head' });
      if (['spawn', 'bind', 'dispatch'].includes(op)) expect(ack.error).toMatch(/reservation lost/);
      if (['terminal', 'idle', 'teardown'].includes(op)) expect(ack.result).toBe(false);
      expect(ack.after).toEqual(guard.after); retained(f, guard.after);
    });
  }
  it('real-successor-token: a reservation from the real dequeuer rejects every old recovery/teardown receipt without extra wake', () => {
    const f = fixture(), old = fence(f.a);
    capacity.reconcileExecutionCapacity(APP, f.a.session.sessionId, 'absent', pool.getDaemonBootId(), old.stamp.token, { receipt: old.stamp, kind: 'never_spawned' });
    const selected = capacity.dequeueExecutionCapacity({ botId: APP, policy, bootId: pool.getDaemonBootId(), now: Date.now(),
      allowed: () => true, registered: () => true, canSendFollowup: () => false })!;
    expect(selected.sessionId).toBe(f.a.session.sessionId); expect(selected.token).not.toBe(old.stamp.token);
    expect(selected.request).toEqual(f.before.inFlight[0]); const successor = record(f.a);
    capacity.reconcileExecutionCapacity(APP, f.a.session.sessionId, 'absent', pool.getDaemonBootId(), old.stamp.token, { receipt: old.stamp, kind: 'never_spawned' });
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, f.a.session.sessionId, successor.workerGeneration, old.stamp.token, old.stamp)).toBe(false);
    expect(record(f.a)).toEqual(successor); retained(f, successor);
  });
  for (const generation of [7, undefined]) it(`stamp-teardown-exact-control-g${generation ?? 'undefined'}: correct no-spawn stamp cancels once and wakes one real waiter`, async () => {
    const f = fixture();
    store.mutateExecutionCapacity(APP, journal => { journal.records[f.a.session.sessionId].workerGeneration = generation; });
    const guard = fence(f.a);
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, f.a.session.sessionId, generation, guard.stamp.token, guard.stamp)).toBe(true);
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, f.a.session.sessionId, generation, guard.stamp.token, guard.stamp)).toBe(false);
    expect(record(f.a).token).toBeUndefined(); expect(record(f.a).history.map(r => r.id)).toEqual(['head', 'tail']);
    pool.resumeExecutionCapacityQueue(); pool.drainExecutionCapacityQueue(); await microtasks();
    expect(external.spawn).toHaveBeenCalledTimes(1); expect(f.b.worker).not.toBeNull(); expect(f.c.worker).toBeNull();
    await ready(f.b); expect(held()).toHaveLength(1);
  });
  for (const op of ['reconcile', 'teardown'] as const) for (const field of ['token', 'ownerEpoch', 'revision', 'workerGeneration', 'workerPid', 'workerProcStart', 'backendKey', 'sessionBackendKey', 'digest'] as const) {
    it(`stamp-${op}-${field}: changing just one exact authority field cannot release the unchanged token`, () => {
      const f = fixture(), guard = fence(f.a);
      const value = field === 'revision' ? guard.stamp.revision + 1 : field === 'workerGeneration' || field === 'workerPid' ? 999 : 'mismatching-proof-only-field';
      const stale = Object.freeze({ ...guard.stamp, [field]: value });
      if (op === 'reconcile') capacity.reconcileExecutionCapacity(APP, f.a.session.sessionId, 'absent', pool.getDaemonBootId(), guard.stamp.token, { receipt: stale, kind: 'never_spawned' });
      else expect.soft(capacity.releaseExecutionCapacityAfterTeardown(APP, f.a.session.sessionId, 7, guard.stamp.token, stale)).toBe(false);
      retained(f, guard.after);
    });
  }
});

function adopt(ds: DaemonSession) {
  // Keep registerBot's no-network client, but exercise actual adopt eligibility.
  getBot(APP).config.apiOnly = false;
  ds.adoptedFrom = { source: 'tmux', cliId: 'codex', tmuxTarget: 'recovery-owned:0', cwd: dataDir, sessionId: 'recovery-native-adopt-fixture' } as any;
  ds.session.adoptedFrom = ds.adoptedFrom; store.updateSession(ds.session);
}
function launch(ds: DaemonSession, kind: 'fork' | 'adopt', callbacks: {
  onWorkerGenerationReserved?: (generation: number) => void; onIpcDispatchAttempted?: () => void;
} = {}) {
  if (kind === 'adopt') { adopt(ds); return pool.forkAdoptWorker(ds, { prompt: 'native original opening', turnId: 'native-head', ...callbacks }); }
  return pool.forkWorker(ds, 'native original opening', { resume: false, turnId: 'native-head', ...callbacks });
}
function waiters() {
  const b = make('native-waiter-first'), c = make('native-waiter-second');
  expect(pool.forkWorker(b, 'native waiting first', 'native-waiter-first')).toBe(true);
  expect(pool.forkWorker(c, 'native waiting second', 'native-waiter-second')).toBe(true); return { b, c };
}
function blockedBy(a: DaemonSession, b: DaemonSession, c: DaemonSession, token: string, expectedSpawns = 1) {
  pool.resumeExecutionCapacityQueue(); pool.drainExecutionCapacityQueue();
  expect.soft(record(a).token).toBe(token); expect.soft(held()).toHaveLength(1);
  expect.soft(b.worker).toBeNull(); expect.soft(c.worker).toBeNull(); expect.soft(external.spawn).toHaveBeenCalledTimes(expectedSpawns);
}

describe('RECOVERY native worker runtime after the durable fence', () => {
  for (const kind of ['fork', 'adopt'] as const) for (const delivery of ['bootstrap-ready', 'bootstrap-timeout'] as const) {
    for (const armed of [false, true]) it(`native-${kind}-${delivery}-${armed ? 'fenced' : 'unarmed-control'}: delayed init never borrows the recovery owner`, async () => {
      const a = make(`delayed-${kind}`); expect(launch(a, kind)).toBe(kind === 'fork' ? true : 'accepted');
      const w = a.worker as FakeWorker, { b, c } = waiters();
      expect(w.messages.filter(m => m.type === 'init')).toHaveLength(0); expect(record(a).spawnAttempted).toBe(true);
      const token = record(a).token!, guard = armed ? fence(a) : undefined;
      if (delivery === 'bootstrap-ready') { w.emit('message', { type: 'worker_ipc_ready' }); await microtasks(); }
      else await vi.advanceTimersByTimeAsync(30000);
      const inits = w.messages.filter(m => m.type === 'init');
      expect.soft(inits).toHaveLength(armed ? 0 : 1);
      if (guard) expect.soft(record(a)).toEqual(guard.after);
      else expect(inits[0]).toMatchObject({ turnId: 'native-head', prompt: 'native original opening', ...(kind === 'adopt' ? { adoptMode: true } : {}) });
      // A duplicate ready/tick cannot replay a refused old bootstrap entry.
      w.emit('message', { type: 'worker_ipc_ready' }); await microtasks(); pool.drainExecutionCapacityQueue();
      expect.soft(w.messages.filter(m => m.type === 'init')).toHaveLength(armed ? 0 : 1);
      expect.soft(w.messages.filter(m => m.type === 'message')).toHaveLength(0); blockedBy(a, b, c, token);
    });
  }
  for (const kind of ['fork', 'adopt'] as const) for (const armed of [false, true]) {
    it(`native-${kind}-dispatch-callback-${armed ? 'fenced' : 'unarmed-control'}: commit between dispatch journal and native init crossing`, async () => {
      const a = make(`callback-${kind}`); let calls = 0, guard: ReturnType<typeof fence> | undefined;
      const order: string[] = [];
      expect(launch(a, kind, { onIpcDispatchAttempted: () => {
        calls++; order.push('native-dispatch-journal-returned');
        expect(record(a).inFlight[0].state).toBe('attempted'); expect(meter.activeTransactions()).toBe(0);
        if (armed) { guard = fence(a); order.push('second-store-fence-committed'); }
      } })).toBe(kind === 'fork' ? true : 'accepted');
      const w = a.worker as FakeWorker, { b, c } = waiters(), token = record(a).token!;
      w.emit('message', { type: 'worker_ipc_ready' }); await microtasks(); order.push('bootstrap-dispatch-returned');
      const inits = w.messages.filter(m => m.type === 'init');
      console.log('RECOVERY_NATIVE_POST_DISPATCH_CALLBACK', JSON.stringify({ kind, armed, order, calls, inits: inits.map(m => ({ type: m.type, turnId: m.turnId, prompt: m.prompt })), record: record(a) }));
      expect(calls).toBe(1); expect.soft(inits, 'an already committed fence forbids the old native init crossing').toHaveLength(armed ? 0 : 1);
      if (guard) expect.soft(record(a)).toEqual(guard.after);
      blockedBy(a, b, c, token);
    });
  }
  for (const kind of ['fork', 'adopt'] as const) for (const armed of [false, true]) {
    it(`native-${kind}-generation-callback-${armed ? 'fenced' : 'unarmed-control'}: old fork and retry cannot start after a committed fence`, () => {
      const a = make(`before-spawn-${kind}`); let calls = 0, guard: ReturnType<typeof fence> | undefined;
      const run = () => launch(a, kind, { onWorkerGenerationReserved: () => { calls++; if (armed) guard = fence(a); } });
      if (armed) expect(run).toThrow(/reservation lost before spawn/); else expect(run()).toBe(kind === 'fork' ? true : 'accepted');
      expect(calls).toBe(1); expect(external.spawn).toHaveBeenCalledTimes(armed ? 0 : 1);
      if (guard) {
        expect(record(a)).toEqual(guard.after);
        const old = { token: guard.old.token, requestId: record(a).inFlight[0].id, ownerEpoch: guard.old.ownerEpoch };
        expect(() => pool.forkWorker(a, 'native original opening', { turnId: 'native-head', resume: false }, { executionCapacityReceipt: old })).toThrow(/reservation lost before spawn/);
        expect(record(a)).toEqual(guard.after); expect(external.spawn).not.toHaveBeenCalled();
      }
    });
  }
  it('native-unbound-intent-before-port-return: old PID is cleared; recovery UNKNOWN cannot free the slot before physical binding', () => {
    const a = make('unbound-port'); let guard: ReturnType<typeof fence> | undefined; let entries = 0;
    external.probe.mockReturnValue('missing');
    external.spawn.mockImplementation(() => {
      entries++; expect(record(a).spawnAttempted).toBe(true); expect(record(a).workerPid).toBeUndefined(); expect(record(a).workerProcStart).toBeUndefined();
      restore(); expect(external.probe).not.toHaveBeenCalled();
      expect(record(a).token).toBeDefined(); expect(record(a).reason).toBe('backing_process_unreconciled');
      guard = { old: receipt(a), stamp: receipt(a), after: record(a) }; return fakeWorker();
    });
    expect(() => launch(a, 'fork', { onWorkerGenerationReserved: () => {
      store.mutateExecutionCapacity(APP, journal => { const r = journal.records[a.session.sessionId]; r.workerPid = 900000999; r.workerProcStart = 'absent-old-native-birth'; });
    } })).toThrow(/reservation lost before worker binding/);
    expect(entries).toBe(1); expect(guard).toBeDefined(); expect(record(a)).toEqual(guard!.after);
    expect(workers.flatMap(w => w.messages).filter(m => m.type === 'init' || m.type === 'message')).toEqual([]);
    const { b, c } = waiters(); blockedBy(a, b, c, guard!.after.token!, 1);
  });
  it('native-live-input-before-IPC: original admission receipt refuses a fence committed while process birth is read', async () => {
    const a = make('live-input'); expect(launch(a, 'fork')).toBe(true);
    const w = await startTurn(a, 'native-head'), { b, c } = waiters();
    expect(record(a).inFlight[0].state).toBe('submitted'); const count = w.messages.filter(m => m.type === 'message').length;
    let guard: ReturnType<typeof fence> | undefined, hits = 0;
    vi.spyOn(sessionWorkerProcessRuntime, 'readIdentity').mockImplementation(pid => {
      expect(pid).toBe(w.pid); hits++; guard = fence(a); return undefined;
    });
    expect(pool.sendWorkerInput(a, 'late exact followup', 'late-followup')).toBe(false);
    expect(hits).toBe(1); expect(guard).toBeDefined(); expect(record(a)).toEqual(guard!.after);
    expect(w.messages.filter(m => m.type === 'message')).toHaveLength(count); blockedBy(a, b, c, guard!.after.token!);
  });
  it('native-delayed-message-bootstrap: queued old input callback refuses the fence without any late native message', async () => {
    const a = make('delayed-message'); expect(launch(a, 'fork')).toBe(true);
    const w = a.worker as FakeWorker, { b, c } = waiters();
    expect(pool.sendWorkerSessionInput(a, { type: 'message', turnId: 'native-head', content: 'native original opening' } as any)).toBe(true);
    const guard = fence(a); w.emit('message', { type: 'worker_ipc_ready' }); await microtasks();
    expect(w.messages.filter(m => m.type === 'message' || m.type === 'init')).toEqual([]); expect(record(a)).toEqual(guard.after);
    blockedBy(a, b, c, guard.after.token!);
  });
  for (const event of ['native', 'terminal', 'idle', 'exit', 'error'] as const) {
    it(`native-old-${event}-callback: current native contract cannot authorize old capacity release after the fence`, async () => {
      const a = make(`late-${event}`); expect(launch(a, 'fork')).toBe(true);
      const w = await startTurn(a, 'native-head'), { b, c } = waiters();
      expect(record(a).inFlight[0].state).toBe('submitted'); const guard = fence(a);
      if (event === 'native') scoped(w, { type: 'native_input_consumed', turnId: 'native-head' });
      if (event === 'terminal') scoped(w, { type: 'turn_terminal', sessionId: a.session.sessionId, turnId: 'native-head', status: 'completed' });
      if (event === 'idle') scoped(w, { type: 'screen_update', turnId: 'native-head', content: 'idle', status: 'idle', backgroundTasks: 0 });
      if (event === 'exit') exited(w);
      if (event === 'error') w.emit('error', new Error('recovery-old-worker-fork-error'));
      await microtasks(); expect.soft(record(a)).toEqual(guard.after); blockedBy(a, b, c, guard.after.token!);
      expect(w.messages.filter(m => m.type === 'message')).toHaveLength(0);
    });
  }
});

describe('RECOVERY real recovery disposition and native FIFO controls', () => {
  it('native-never-spawned-FIFO-once: exact prepared head requeues once and crosses native IPC before its original tail', async () => {
    const f = fixture(), identity = { sessionId: f.a.session.sessionId, rootMessageId: f.a.session.rootMessageId,
      larkAppId: APP, creatorOpenId: f.a.session.creatorOpenId, creatorBirth: f.a.session.creatorBirth };
    let unarmedCalls = 0; pool.__testOnly_setExecutionCapacityRestoreSnapshotHook(() => { unarmedCalls++; });
    pool.__testOnly_setExecutionCapacityRestoreSnapshotHook(undefined); restore(); restore();
    expect(unarmedCalls).toBe(0); expect(external.probe).not.toHaveBeenCalled();
    expect(record(f.a).pending).toEqual([...f.before.inFlight, ...f.before.pending]); expect(record(f.a).inFlight).toEqual([]);
    expect(record(f.a).history).toEqual([]); expect(committed().rows[f.a.session.sessionId]).toMatchObject(identity);
    pool.resumeExecutionCapacityQueue(); pool.drainExecutionCapacityQueue();
    expect(external.spawn).toHaveBeenCalledTimes(1); expect(f.b.worker).toBeNull(); expect(f.c.worker).toBeNull();
    const w = await startTurn(f.a, 'turn-head'); expect(record(f.a).inFlight[0].state).toBe('submitted');
    expect(w.messages.filter(m => m.type === 'init').map(m => [m.turnId, m.prompt])).toEqual([['turn-head', request('head').payload.content]]);
    expect(record(f.a).pending).toEqual(f.before.pending);
    await complete(w, f.a, 'turn-head'); pool.drainExecutionCapacityQueue(); await microtasks();
    const messages = w.messages.filter(m => m.type === 'message');
    expect(messages.map(m => [m.turnId, m.content])).toEqual([['turn-tail', request('tail').payload.content]]);
    expect(record(f.a).inFlight.map(r => r.id)).toEqual(['tail']); expect(record(f.a).history.map(r => r.id)).toEqual(['head']);
    await startTurn(f.a, 'turn-tail', true); await complete(w, f.a, 'turn-tail'); pool.drainExecutionCapacityQueue(); await microtasks();
    expect(external.spawn).toHaveBeenCalledTimes(2); expect(f.b.worker).not.toBeNull(); expect(f.c.worker).toBeNull();
    expect(record(f.a).history.map(r => r.id)).toEqual(['head', 'tail']); expect(new Set(record(f.a).history.map(r => r.id)).size).toBe(2);
    expect(committed().rows[f.a.session.sessionId]).toMatchObject(identity);
  });
  for (const stage of ['attempted', 'submitted'] as const) it(`native-absent-${stage}-quarantine: genuine owned exit plus missing backing never replays, wakes one real waiter`, async () => {
    const f = await boundFixture(stage); external.probe.mockReturnValue('missing'); restore(); restore();
    expect(record(f.a)).toMatchObject({ phase: 'reconciliation_required', reason: 'submission_outcome_unknown' });
    expect(record(f.a).token).toBeUndefined(); expect(record(f.a).inFlight).toEqual(f.before.inFlight); expect(record(f.a).pending).toEqual(f.before.pending);
    expect(record(f.a).history).toEqual(f.before.history);
    pool.resumeExecutionCapacityQueue(); pool.drainExecutionCapacityQueue(); await microtasks();
    expect(external.spawn).toHaveBeenCalledTimes(1); expect(f.a.worker).toBeNull(); expect(f.b.worker).not.toBeNull(); expect(f.c.worker).toBeNull();
    const w = await ready(f.b); expect(w.initial).toMatchObject({ turnId: 'turn-waiter-first', prompt: request('waiter-first').payload.content });
    pool.drainExecutionCapacityQueue(); await microtasks(); expect(external.spawn).toHaveBeenCalledTimes(1);
    expect(workers.flatMap(w => w.messages).filter(m => m.turnId === 'turn-head' || m.turnId === 'turn-tail')).toEqual([]);
    expect(held()).toHaveLength(1);
  });
  it('native-unbound-intent-old-PID-absence: markSpawn clears stale PID/start and UNKNOWN holds despite a missing target', () => {
    const f = fixture(); backing(f.a);
    store.mutateExecutionCapacity(APP, journal => { journal.records[f.a.session.sessionId].workerPid = 900000999; journal.records[f.a.session.sessionId].workerProcStart = 'old-native-birth'; });
    capacity.markExecutionCapacitySpawn(APP, f.a.session.sessionId, f.grant.token, 7, f.grant.ownerEpoch);
    expect(record(f.a).workerPid).toBeUndefined(); expect(record(f.a).workerProcStart).toBeUndefined();
    const identity = vi.spyOn(sessionWorkerProcessRuntime, 'readIdentity').mockReturnValue(undefined); external.probe.mockReturnValue('missing');
    restore(); expect(identity).not.toHaveBeenCalled(); expect(external.probe).not.toHaveBeenCalled();
    const current = record(f.a), stamp = receipt(f.a);
    capacity.reconcileExecutionCapacity(APP, f.a.session.sessionId, 'absent', pool.getDaemonBootId(), stamp.token, { receipt: stamp, kind: 'never_spawned' });
    capacity.reconcileExecutionCapacity(APP, f.a.session.sessionId, 'absent', pool.getDaemonBootId(), stamp.token, { receipt: stamp, kind: 'backing_absent' });
    retained(f, current);
  });
  it('native-live-exact-birth-holds: live fixture-owned Node and missing target cannot free a single reservation', async () => {
    const f = await boundFixture('attempted', false); external.probe.mockReturnValue('missing'); restore();
    expect(f.child.c.exitCode).toBeNull(); expect(external.probe).not.toHaveBeenCalled(); retained(f, record(f.a));
  });
  for (const probe of ['exists', 'unknown'] as const) it(`native-gone-backing-${probe}-holds: actual Node exit alone never proves persistent work absent`, async () => {
    const f = await boundFixture(); external.probe.mockReturnValue(probe); restore(); expect(external.probe).toHaveBeenCalledTimes(1);
    retained(f, record(f.a));
  });
  it('native-EPERM-existing-PID-holds: unreadable birth plus missing target is still UNKNOWN', () => {
    const f = fixture(), pid = 900000999; backing(f.a);
    capacity.markExecutionCapacitySpawn(APP, f.a.session.sessionId, f.grant.token, 7, f.grant.ownerEpoch);
    capacity.bindExecutionCapacityWorker(APP, f.a.session.sessionId, f.grant.token, 7, { pid, procStart: 'unreadable-native-birth' }, f.grant.ownerEpoch);
    capacity.markExecutionCapacityDispatch(APP, f.a.session.sessionId, f.grant.token, 'head', 7, { pid, procStart: 'unreadable-native-birth', ownerEpoch: f.grant.ownerEpoch });
    vi.spyOn(sessionWorkerProcessRuntime, 'readIdentity').mockReturnValue(undefined);
    const kill = vi.spyOn(process, 'kill').mockImplementation((p, signal) => {
      if (p !== pid || signal !== 0) throw new Error('only an existence observation of the fixture PID is permitted');
      throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' });
    });
    external.probe.mockReturnValue('missing'); restore(); expect(kill).toHaveBeenCalledWith(pid, 0);
    expect(record(f.a).reason).toBe('backing_process_unreconciled'); retained(f, record(f.a));
  });
  it('native-same-boot-UNKNOWN-fresh-absent: fresh proof refines once and only one real waiter starts', async () => {
    const f = await boundFixture(); external.probe.mockReturnValue('unknown'); restore();
    expect(record(f.a).token).toBe(f.grant.token); const boot = record(f.a).bootId;
    external.probe.mockReturnValue('missing'); restore(); restore();
    expect(record(f.a).bootId).toBe(boot); expect(record(f.a).token).toBeUndefined(); expect(record(f.a).inFlight).toEqual(f.before.inFlight);
    pool.resumeExecutionCapacityQueue(); pool.drainExecutionCapacityQueue(); await microtasks();
    expect(external.spawn).toHaveBeenCalledTimes(1); expect(f.b.worker).not.toBeNull(); expect(f.c.worker).toBeNull();
    await ready(f.b); expect(held()).toHaveLength(1);
  });
});

const FENCE_FAULT = `CREATE TRIGGER recovery_fence_fault BEFORE UPDATE ON executing_session_capacity
  WHEN EXISTS (SELECT 1 FROM json_each(OLD.value, '$.records') o JOIN json_each(NEW.value, '$.records') n ON n.key=o.key
    WHERE json_extract(o.value, '$.recoveryFence') IS NULL AND json_extract(n.value, '$.recoveryFence') IS NOT NULL)
  BEGIN SELECT RAISE(ABORT, 'recovery-native-fence-abort'); END`;
const RELEASE_FAULT = `CREATE TRIGGER recovery_release_fault BEFORE UPDATE ON executing_session_capacity
  WHEN EXISTS (SELECT 1 FROM json_each(OLD.value, '$.records') o JOIN json_each(NEW.value, '$.records') n ON n.key=o.key
    WHERE json_extract(o.value, '$.token') IS NOT NULL AND json_extract(n.value, '$.token') IS NULL)
  BEGIN SELECT RAISE(ABORT, 'recovery-native-release-abort'); END`;
describe('RECOVERY native SQL recovery commit and rollback boundaries', () => {
  it('SQL-fence-abort: exact native SQL fault rolls back fence and projection and permits no external probe', async () => {
    const f = await boundFixture(), before = committed(), db = fault(FENCE_FAULT);
    const birth = vi.spyOn(sessionWorkerProcessRuntime, 'readIdentity');
    meter.begin('native-fence-abort', 'control'); expect(restore).toThrow(/recovery-native-fence-abort/); const frame = meter.end();
    expect(frame.trace.some(e => String(e.error).includes('recovery-native-fence-abort'))).toBe(true);
    expect(frame.counts.failed).toBeGreaterThan(0); expect(frame.counts.rollbacks).toBe(1); expect(frame.counts.commits).toBe(0);
    expect(birth).not.toHaveBeenCalled(); birth.mockRestore();
    expect(external.probe).not.toHaveBeenCalled(); expect(committed()).toEqual(before); expect(record(f.a)).toEqual(f.before);
    db.exec('DROP TRIGGER recovery_fence_fault'); external.probe.mockReturnValue('missing'); restore();
    expect(external.probe).toHaveBeenCalledTimes(1); expect(record(f.a).token).toBeUndefined();
    pool.resumeExecutionCapacityQueue(); pool.drainExecutionCapacityQueue(); expect(external.spawn).toHaveBeenCalledTimes(1);
  });
  it('SQL-probe-after-commit: independent process and native read-only observer see the fence before first birth/backing probe', async () => {
    const f = await boundFixture(); let calls = 0, probeFence: ExecutionCapacityRecord | undefined;
    const originalReadIdentity = sessionWorkerProcessRuntime.readIdentity;
    const birth = vi.spyOn(sessionWorkerProcessRuntime, 'readIdentity').mockImplementation(pid => {
      expect(pid).toBe(f.child.pid); expect(meter.activeTransactions()).toBe(0);
      const beforeBirth = committed().state.records[f.a.session.sessionId];
      expect(beforeBirth.recoveryFence.bootId).toBe(pool.getDaemonBootId()); expect(beforeBirth.ownerEpoch).not.toBe(f.grant.ownerEpoch);
      expect(beforeBirth.token).toBe(f.grant.token); expect(external.probe).not.toHaveBeenCalled();
      expect(other(f.a, { mode: 'read' }).after).toEqual(beforeBirth); return originalReadIdentity(pid);
    });
    external.probe.mockImplementation(() => {
      calls++; expect(meter.activeTransactions()).toBe(0); probeFence = committed().state.records[f.a.session.sessionId];
      expect(probeFence!.recoveryFence?.bootId).toBe(pool.getDaemonBootId()); expect(probeFence!.token).toBe(f.grant.token);
      expect(probeFence!.ownerEpoch).not.toBe(f.grant.ownerEpoch); expect(other(f.a, { mode: 'read' }).after).toEqual(probeFence);
      return 'missing';
    });
    meter.begin('native-fence-probe-release', 'control'); restore(); const frame = meter.end();
    expect(birth).toHaveBeenCalledTimes(1); birth.mockRestore();
    expect(calls).toBe(1); expect(frame.counts.commits).toBe(2); expect(frame.counts.rollbacks).toBe(0);
    expect(probeFence).toBeDefined(); expect(record(f.a).token).toBeUndefined(); expect(record(f.a).inFlight).toEqual(f.before.inFlight);
  });
  it('SQL-release-abort-fresh-retry: fence stays committed, release/projection rolls back, stale stamp cannot free it; fresh retry wakes exactly once', async () => {
    const f = await boundFixture(), db = fault(RELEASE_FAULT); let probeFence: ExecutionCapacityRecord | undefined;
    external.probe.mockImplementation(() => { probeFence = record(f.a); expect(committed().state.records[f.a.session.sessionId]).toEqual(probeFence); expect(meter.activeTransactions()).toBe(0); return 'missing'; });
    meter.begin('native-release-abort', 'control'); expect(restore).toThrow(/recovery-native-release-abort/); const frame = meter.end();
    expect(frame.trace.some(e => String(e.error).includes('recovery-native-release-abort'))).toBe(true);
    expect(frame.counts.failed).toBeGreaterThan(0); expect(frame.counts.commits).toBe(1); expect(frame.counts.rollbacks).toBe(1);
    expect(probeFence).toBeDefined(); expect(record(f.a)).toEqual(probeFence); expect(record(f.a).token).toBe(f.grant.token);
    expect(committed().rows[f.a.session.sessionId].executionCapacity.token).toBe(f.grant.token);
    pool.resumeExecutionCapacityQueue(); pool.drainExecutionCapacityQueue(); expect(external.spawn).not.toHaveBeenCalled();
    const stale = capacity.executionCapacityRecoveryReceipt(f.before, f.a.session, targetKey(f.a.session));
    db.exec('DROP TRIGGER recovery_release_fault');
    capacity.reconcileExecutionCapacity(APP, f.a.session.sessionId, 'absent', pool.getDaemonBootId(), f.grant.token, { receipt: stale, kind: 'backing_absent' });
    expect(record(f.a)).toEqual(probeFence); expect(external.spawn).not.toHaveBeenCalled();
    restore(); expect(record(f.a).token).toBeUndefined(); pool.drainExecutionCapacityQueue(); await microtasks();
    expect(external.spawn).toHaveBeenCalledTimes(1); expect(f.b.worker).not.toBeNull(); expect(f.c.worker).toBeNull();
    await ready(f.b); pool.drainExecutionCapacityQueue(); await microtasks(); expect(external.spawn).toHaveBeenCalledTimes(1); expect(held()).toHaveLength(1);
    expect(record(f.a).inFlight).toEqual(f.before.inFlight); expect(record(f.a).pending).toEqual(f.before.pending); expect(record(f.a).history).toEqual(f.before.history);
  });
});
