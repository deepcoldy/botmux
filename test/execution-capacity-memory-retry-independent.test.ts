import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { SessionContractBootstrap, ContractScope, RuntimeRef } from '../src/services/session-contract.js';
import type { CapacityRequest } from '../src/services/execution-capacity.js';

let dataDir: string;
const external = vi.hoisted(() => ({ spawn: vi.fn(), probe: vi.fn() }));
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Only the external process/packaging port and backing observation are replaced.
// Admission, SQLite, SessionController, execution refs and bootstrap stay real.
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: (...args: unknown[]) => external.spawn(...args), isStandaloneBinary: () => true,
}));
vi.mock('../src/core/persistent-backend.js', async original => ({
  ...await original<typeof import('../src/core/persistent-backend.js')>(),
  probePersistentBackendTarget: (...args: unknown[]) => external.probe(...args),
}));
// Keep the real config read + admission evaluation, but make its host probe
// deterministic: CI may hide MemAvailable/cgroup data, which otherwise turns the
// callback-refusal case into a host-dependent fail-open.
vi.mock('../src/core/worker-budget.js', async original => {
  const actual = await original<typeof import('../src/core/worker-budget.js')>();
  return { ...actual, checkWorkerAdmission: (config: Parameters<typeof actual.checkWorkerAdmission>[0]) =>
    actual.checkWorkerAdmission(config, { platform: 'linux', totalMemoryBytes: 1024,
      readFile: (path: string) => path.endsWith('/meminfo') ? 'MemAvailable: 1 kB\n' : 'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n' }) };
});
import { registerBot } from '../src/bot-registry.js';
import { readGlobalConfig, invalidateGlobalConfigCache } from '../src/global-config.js';
import { logger } from '../src/utils/logger.js';
import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import * as pool from '../src/core/worker-pool.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { readWorkerProcessStart } from '../src/core/session-worker-identity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { checkWorkerAdmission, tierWorkerAdmission, type WorkerAdmissionDecision } from '../src/core/worker-budget.js';
import { acquireDeviceIsolationFreeze, releaseDeviceIsolationFreeze, resetDeviceIsolationActivationForTest } from '../src/core/device-isolation-activation.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';

const APP = 'memory_retry_independent_real_sql';
const childScript = fileURLToPath(new URL('./helpers/execution-capacity-postfence-child.ts', import.meta.url));
const policy = resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 });
const sessions = new Map<string, DaemonSession>();
const workers: ExternalWorker[] = [], physical: ChildProcess[] = [];
const evidence: Array<Record<string, unknown>> = [];
let observer: DatabaseSyncLike | undefined, configBefore: string | undefined, nextRow = 0;
const microtasks = () => vi.advanceTimersByTimeAsync(0);
const state = () => store.readExecutionCapacityState(APP)!;
const record = (ds: DaemonSession) => state().records[ds.session.sessionId];
const held = () => Object.values(state().records).filter(r => r.token !== undefined);
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function note(step: string, value: Record<string, unknown>) { evidence.push({ step, ...structuredClone(value) }); }
function committed(ds: DaemonSession) {
  observer ??= openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'), { readOnly: true });
  const hit = observer.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as { value: string };
  return JSON.parse(hit.value).records[ds.session.sessionId];
}
function make(label: string, history = false): DaemonSession {
  const n = ++nextRow;
  const row = store.createSession(`oc_ordinary_${n}`, `om_ordinary_root_${n}`, label, 'group', 'thread');
  row.larkAppId = APP; row.creatorOpenId = 'ou_ordinary_immutable_creator';
  row.ownerOpenId = 'ou_ordinary_distinct_owner'; store.updateSession(row);
  const ds = { session: row, larkAppId: APP, chatId: row.chatId, chatType: 'group', scope: 'thread', worker: null,
    workerPort: null, workerToken: null, hasHistory: history, lastScreenStatus: 'idle',
    spawnedAt: Date.now(), lastMessageAt: Date.now() } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds); return ds;
}
interface ExternalWorker extends ChildProcess {
  messages: any[]; bootstrap?: SessionContractBootstrap; initial?: any; bindingId: string;
  runtime?: RuntimeRef; sequence: number; executions: Map<string, any>;
}
function decorate(w: ChildProcess, physicalPort = false): ExternalWorker {
  const nativeSend = w.send.bind(w);
  const port = Object.assign(w, { messages: [] as any[], bindingId: `ordinary-native-${workers.length}`,
    sequence: 0, executions: new Map<string, any>() }) as ExternalWorker;
  port.send = vi.fn((message: any, ...args: any[]) => {
    port.messages.push(structuredClone(message));
    if (message.type === 'init') { port.initial = message; port.bootstrap = message.sessionContract; }
    if (message.turnId && message.sessionCommand?.execution) port.executions.set(message.turnId, message.sessionCommand.execution);
    if (message.type === 'runtime_contract_reserved' || message.type === 'runtime_contract_assigned') port.runtime = message.runtime;
    if (physicalPort) return (nativeSend as (...a: any[]) => boolean)(message, ...args);
    args.find(arg => typeof arg === 'function')?.(null); return true;
  }) as ChildProcess['send'];
  workers.push(port); return port;
}
function fakeWorker(): ExternalWorker {
  return decorate(Object.assign(new EventEmitter(), { pid: 900100000 + workers.length, connected: true, killed: false,
    exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
    send: () => true, kill: vi.fn(() => true) }) as unknown as ChildProcess);
}
async function liveWorker(): Promise<ExternalWorker> {
  const c = spawnNodeTsScript(childScript, [JSON.stringify({ mode: 'hold' })], {
    cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  physical.push(c);
  const birth = await new Promise<{ pid: number; procStart: string }>((resolve, reject) => {
    c.once('error', reject); c.once('exit', (code, signal) => reject(new Error(`owned child exited before birth ${code}/${signal}`)));
    c.on('message', (m: any) => { if (m.type === 'capacity-postfence-alive') resolve(m); });
  });
  expect(birth.pid).toBe(c.pid); expect(birth.procStart).toBe(readWorkerProcessStart(c.pid));
  expect(birth.procStart).toBeTruthy(); note('physical-worker-born', { ...birth, exitCode: c.exitCode, signalCode: c.signalCode });
  return decorate(c, true);
}
async function joinOwned(c: ChildProcess) {
  if (c.exitCode === null && c.signalCode === null) await new Promise<void>(resolve => {
    c.once('exit', () => resolve()); c.kill('SIGTERM');
  });
  const joined = { pid: c.pid, exitCode: c.exitCode, signalCode: c.signalCode, birthAfter: readWorkerProcessStart(c.pid) };
  note('physical-worker-joined', joined); console.log('ORDINARY_OWNED_CHILD_JOINED', JSON.stringify(joined));
}
function scoped(w: ExternalWorker, message: Record<string, unknown>, workerOnly = false) {
  if (!w.bootstrap) throw new Error('fixture requires real controller v2 bootstrap');
  const scope: ContractScope = workerOnly ? {} : { runtime: w.runtime,
    ...(message.turnId ? { execution: w.executions.get(String(message.turnId)) ?? w.initial.sessionCommand?.execution } : {}) };
  const sequence = ++w.sequence;
  w.emit('message', { ...message, sessionContract: { version: 2, session: w.bootstrap.session, producer: w.bootstrap.worker,
    sequence, eventId: `${w.bootstrap.worker.workerId}:${sequence}`, scope,
    ...(!workerOnly || String(message.type).startsWith('runtime_binding') ? { bindingId: w.bindingId } : {}) } });
}
async function ready(ds: DaemonSession, release: 'ready' | 'timeout' = 'ready') {
  const w = ds.worker as ExternalWorker;
  if (release === 'ready') w.emit('message', { type: 'worker_ipc_ready' });
  else await vi.advanceTimersByTimeAsync(30000);
  await microtasks(); expect(w.bootstrap?.version).toBe(2);
  scoped(w, { type: 'runtime_binding_started', bindingId: w.bindingId }, true); await microtasks();
  expect(w.messages.find(m => m.type === 'runtime_contract_reserved')?.mayStart).toBe(true);
  scoped(w, { type: 'runtime_binding', bindingId: w.bindingId, identity: { backend: 'pty', physicalId: w.bindingId, proof: 'opaque' } }, true);
  await microtasks(); expect(w.messages.find(m => m.type === 'runtime_contract_assigned')?.mayExecute).toBe(true);
  scoped(w, { type: 'ready', port: 1234, token: 'ordinary-owned-port', cliId: 'codex', cliVersion: 'external-fixture' }, true);
  scoped(w, { type: 'prompt_ready' }); await microtasks(); expect(ds.workerReady).toBe(true); return w;
}
async function start(ds: DaemonSession, turnId: string | undefined, alreadyReady = false) {
  const w = alreadyReady ? ds.worker as ExternalWorker : await ready(ds);
  if (turnId) {
    scoped(w, { type: 'turn_input_committed', turnId }); await microtasks();
    scoped(w, { type: 'turn_execution_started', turnId }); await microtasks();
  }
  scoped(w, { type: 'screen_update', turnId, content: 'working', status: 'working', backgroundTasks: 0 }); await microtasks();
  if (turnId) { scoped(w, { type: 'native_input_consumed', turnId }); await microtasks(); }
  return w;
}
async function terminal(ds: DaemonSession, turnId: string | undefined) {
  const w = ds.worker as ExternalWorker;
  // The native worker's emitTurnTerminal and acknowledgeNativeInputConsumed
  // cannot emit keyed receipts without a turnId. Never fill it from SQL here.
  if (turnId) {
    scoped(w, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed' }); await microtasks();
  }
  scoped(w, { type: 'screen_update', turnId, content: 'idle', status: 'idle', backgroundTasks: 0 }); await microtasks();
}
function writeConfig(memoryBlocked: boolean) {
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({ worker: memoryBlocked
    ? { memoryAdmissionEnabled: true, minAvailableMemoryBytes: Number.MAX_SAFE_INTEGER, maxMemoryFullAvg10: 100 }
    : { memoryAdmissionEnabled: false } }));
  invalidateGlobalConfigCache();
}
function queuedAfter(a: DaemonSession, label = 'waiter') {
  const b = make(label); expect(pool.forkWorker(b, `exact ${label}`, { resume: false, turnId: `turn-${label}` })).toBe(true);
  expect(record(b).phase).toBe('waiting_for_capacity'); expect(b.worker).toBeNull();
  expect(record(a).token).toBeDefined(); return b;
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000000); resetDeviceIsolationActivationForTest();
  mkdirSync(process.env.SESSION_DATA_DIR!, { recursive: true }); dataDir = mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'memory-retry-independent-'));
  configBefore = process.env.BOTMUX_GLOBAL_CONFIG_FILE; process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'private-global.json');
  writeConfig(false); sessions.clear(); workers.splice(0); physical.splice(0); evidence.splice(0); nextRow = 0;
  external.spawn.mockReset().mockImplementation(fakeWorker); external.probe.mockReset().mockReturnValue('unknown');
  vi.mocked(logger.error).mockClear(); vi.mocked(logger.warn).mockClear();
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 } });
  store.init(APP); pool.setActiveSessionsRegistry(sessions);
  pool.initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => dataDir,
    getActiveCount: () => [...sessions.values()].filter(ds => ds.worker).length,
    onMemoryAdmissionBlocked: (ds, decision) => note('actual-worker-admission-decision', { sessionId: ds.session.sessionId, decision }),
    closeSession: () => {}, sessionReply: async () => 'om_ordinary_no_transport' });
  pool.resumeExecutionCapacityQueue();
});
afterEach(async context => {
  try {
    const out = process.env.ORDINARY_CAPACITY_EVIDENCE;
    if (out) {
      const directory = join(out, 'fixtures', sha(context.task.name).slice(0, 16)); mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'body-end.json'), JSON.stringify({ name: context.task.name, runtime: process.version,
        execPath: process.execPath, pid: process.pid, dataDir, evidence, state: store.readExecutionCapacityState(APP) ?? null,
        sql: [...sessions.values()].map(ds => ({ sessionId: ds.session.sessionId, record: state()?.records[ds.session.sessionId] ? committed(ds) : null })),
        workerMessages: workers.map(w => ({ pid: w.pid, messages: w.messages })),
        logs: { errors: vi.mocked(logger.error).mock.calls, warnings: vi.mocked(logger.warn).mock.calls } }, null, 2));
      cpSync(dataDir, join(directory, 'native-fixture'), { recursive: true });
    }
  } finally {
    resetDeviceIsolationActivationForTest();
    pool.setActiveSessionsRegistry(undefined);
    pool.initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {}, sessionReply: async () => 'fixture' });
    for (const c of physical.splice(0)) await joinOwned(c);
    for (const w of workers) if (w.exitCode === null && !w.spawnfile) {
      Object.assign(w, { exitCode: 0, connected: false, killed: true }); w.emit('exit', 0, null);
    }
    await microtasks(); observer?.close(); observer = undefined;
    if (configBefore === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE; else process.env.BOTMUX_GLOBAL_CONFIG_FILE = configBefore;
    invalidateGlobalConfigCache(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
  }
});


function reinitializePool() {
  pool.initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => dataDir,
    getActiveCount: () => [...sessions.values()].filter(ds => ds.worker).length,
    closeSession: () => {}, sessionReply: async () => 'memory-retry-independent-no-transport' });
}
function setLimits(maxWaitMs = 600000, allowedUsers?: string[]) {
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', allowedUsers,
    executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs } });
}
function admit(ds: DaemonSession, label: string) {
  const request: CapacityRequest = { id: label, kind: 'fork', turnId: label, admittedAt: Date.now(), state: 'prepared',
    payload: { content: `精确\n${label}\u0000payload` } };
  const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, request, policy, bootId: 'independent-boot' });
  if (grant.kind !== 'dispatch') throw new Error('expected independent grant');
  return { request, receipt: { token: grant.token, ownerEpoch: grant.ownerEpoch, requestId: request.id } };
}

describe('memory retry independent adversarial probes', () => {
  it('uses periodic tick, preserves exact input, and does not restart the maximum waiting budget', async () => {
    setLimits(65000); writeConfig(true);
    const ds = make('retry-deadline'), admissions: string[] = [];
    const payload = { content: '原始 payload\nwith trailing spaces  ', marker: 'opaque-metadata' };
    expect(pool.forkWorker(ds, payload, { resume: false, turnId: 'retry-deadline', dispatchAttempt: 1 },
      { onAdmission: value => admissions.push(value) })).toBe(true);
    const first = committed(ds); const exact = first.pending[0];
    await vi.advanceTimersByTimeAsync(29999);
    expect(admissions).toEqual(['deferred']); expect(external.spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(admissions).toEqual(['deferred', 'deferred']);
    expect(committed(ds).pending[0]).toEqual(exact); expect(committed(ds).queuedAt).toBe(exact.admittedAt);
    await vi.advanceTimersByTimeAsync(30000);
    expect(admissions).toEqual(['deferred', 'deferred', 'deferred']);
    expect(committed(ds).pending[0]).toEqual(exact);
    await vi.advanceTimersByTimeAsync(5000);
    expect(committed(ds)).toMatchObject({ phase: 'rejected', pending: [], inFlight: [] });
    expect(committed(ds).history[0]).toMatchObject({ ...exact, state: 'terminal', outcome: 'rejected', terminalReason: 'capacity_wait_expired' });
    expect(external.spawn).not.toHaveBeenCalled(); expect(held()).toHaveLength(0);
  });

  for (const action of ['cancel', 'permission', 'timeout'] as const) it(`settles deferred callbacks after ${action}`, async () => {
    setLimits(action === 'timeout' ? 20000 : 600000); writeConfig(true);
    const ds = make(`callback-${action}`), admission = vi.fn(), failed = vi.fn();
    expect(pool.forkWorker(ds, 'must settle caller obligation', `callback-${action}`,
      { onAdmission: admission, onDeferredLaunchFailed: failed })).toBe(true);
    const input = committed(ds).pending[0];
    expect(admission.mock.calls).toEqual([['deferred']]);
    if (action === 'cancel') expect(capacity.cancelWaitingExecutionCapacity(APP, ds.session.sessionId)).toBe(true);
    if (action === 'permission') setLimits(600000, ['ou_somebody_else']);
    await vi.advanceTimersByTimeAsync(action === 'timeout' ? 21000 : 1000);
    expect(external.spawn).not.toHaveBeenCalled(); expect(held()).toHaveLength(0);
    expect(committed(ds).history[0].id).toBe(input.id);
    expect(committed(ds).pending).toEqual([]);
    expect(pool.__testOnly_executionCapacityRuntimeMetadata().waiterOptionIds).toEqual([]);
    note(`terminal-callback-${action}`, { admission: admission.mock.calls, deferredFailure: failed.mock.calls, committed: committed(ds) });
    expect(admission.mock.calls).toEqual([['deferred'], ['rejected']]);
    expect(failed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120000);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('permission revocation while in backoff cancels before retry even after memory recovers', async () => {
    writeConfig(true); const ds = make('permission-before-backoff');
    expect(pool.forkWorker(ds, 'secret original', 'permission-before-backoff')).toBe(true);
    const original = committed(ds).pending[0];
    setLimits(600000, ['ou_else']); writeConfig(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(committed(ds)).toMatchObject({ phase: 'rejected', pending: [], inFlight: [] });
    expect(committed(ds).history[0]).toMatchObject({ ...original, state: 'terminal', outcome: 'rejected', terminalReason: 'permission_revoked' });
    await vi.advanceTimersByTimeAsync(120000);
    expect(external.spawn).not.toHaveBeenCalled();
  });

  it('rolls back both ledger and session projection on failed deferral write, then survives owner restart', async () => {
    const ds = make('rollback-restart'); const { receipt, request } = admit(ds, 'rollback-restart');
    const before = committed(ds); const projection = structuredClone(ds.session.executionCapacity);
    const db = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    db.exec(`CREATE TRIGGER independent_refuse_memory_defer BEFORE UPDATE ON executing_session_capacity
      WHEN instr(NEW.value, 'host_memory') > 0 BEGIN SELECT RAISE(ABORT, 'independent deferral write failure'); END`);
    try { expect(() => capacity.deferExecutionCapacityStart(APP, ds.session.sessionId, receipt, Date.now(), 30000)).toThrow('independent deferral write failure'); }
    finally { db.exec('DROP TRIGGER independent_refuse_memory_defer'); db.close(); }
    expect(committed(ds)).toEqual(before); expect(ds.session.executionCapacity).toEqual(projection); expect(held()).toHaveLength(1);
    expect(capacity.deferExecutionCapacityStart(APP, ds.session.sessionId, receipt, Date.now(), 30000)).toBe(true);
    const deferred = committed(ds);
    reinitializePool(); store.init(APP);
    pool.reconcileExecutionCapacityBeforeRestore(store.listSessions()); pool.resumeExecutionCapacityQueue();
    expect(committed(ds).pending).toEqual([request]); expect(external.spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(29999); expect(external.spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(external.spawn).toHaveBeenCalledTimes(1);
    expect(committed(ds).inFlight[0]).toEqual(deferred.pending[0]);
    expect(committed(ds).retryNotBefore).toBeUndefined();
    await start(ds, request.turnId);
    expect((ds.worker as ExternalWorker).initial.prompt).toBe(request.payload.content);
    await terminal(ds, request.turnId); expect(held()).toHaveLength(0);
  });

  it('keeps same-session tail ordered across memory deferral and a long running competing session', async () => {
    writeConfig(true); const a = make('memory-head'), b = make('long-competitor');
    const aAdmission = vi.fn(), tailAdmission = vi.fn(), failed = vi.fn();
    expect(pool.forkWorker(a, 'exact head', 'memory-head', { onAdmission: aAdmission, onDeferredLaunchFailed: failed })).toBe(true);
    const original = committed(a).pending[0];
    expect(pool.forkWorker(a, 'exact tail', 'memory-tail', { onAdmission: tailAdmission })).toBe(true);
    writeConfig(false); expect(pool.forkWorker(b, 'long workload', 'long-workload')).toBe(true);
    await vi.advanceTimersByTimeAsync(1000); await start(b, 'long-workload');
    expect(committed(a).pending.map((r: CapacityRequest) => r.payload.content)).toEqual(['exact head', 'exact tail']);
    await vi.advanceTimersByTimeAsync(120000);
    expect(external.spawn).toHaveBeenCalledTimes(1); expect(held()).toHaveLength(1);
    expect(aAdmission.mock.calls).toEqual([['deferred']]); expect(failed).not.toHaveBeenCalled();
    await terminal(b, 'long-workload'); await vi.advanceTimersByTimeAsync(1000);
    expect(external.spawn).toHaveBeenCalledTimes(2); expect(held()).toHaveLength(1);
    expect(committed(a).inFlight[0]).toEqual(original);
    await start(a, 'memory-head');
    expect(aAdmission.mock.calls).toEqual([['deferred'], ['accepted']]);
    await terminal(a, 'memory-head'); await vi.advanceTimersByTimeAsync(1000);
    expect(external.spawn).toHaveBeenCalledTimes(2);
    expect((a.worker as ExternalWorker).messages.filter(m => m.type === 'message' && m.turnId === 'memory-tail')).toHaveLength(1);
    expect(tailAdmission.mock.calls).toEqual([['deferred'], ['accepted']]);
    await start(a, 'memory-tail', true); await terminal(a, 'memory-tail');
    expect(committed(a).history.map((r: CapacityRequest) => r.turnId)).toEqual(['memory-head', 'memory-tail']);
    expect(held()).toHaveLength(0); expect(failed).not.toHaveBeenCalled();
  });

  it('isolates deferred callback exceptions without losing the retained input or callbacks', async () => {
    writeConfig(true); const ds = make('throw-deferred'), admissions: string[] = [], failed = vi.fn();
    expect(pool.forkWorker(ds, 'exact input with throwing observer', 'throw-deferred', {
      onAdmission: value => { admissions.push(value); if (value === 'deferred') throw new Error('independent deferred observer failed'); },
      onDeferredLaunchFailed: failed,
    })).toBe(true);
    const first = committed(ds).pending[0];
    await vi.advanceTimersByTimeAsync(30000);
    expect(committed(ds).pending).toEqual([first]); expect(admissions).toEqual(['deferred', 'deferred']);
    expect(failed).not.toHaveBeenCalled(); writeConfig(false);
    await vi.advanceTimersByTimeAsync(30000);
    expect(admissions).toEqual(['deferred', 'deferred', 'accepted']); expect(external.spawn).toHaveBeenCalledTimes(1);
    await start(ds, 'throw-deferred'); await terminal(ds, 'throw-deferred');
    expect(failed).not.toHaveBeenCalled(); expect(held()).toHaveLength(0);
  });

  it('isolates terminal callback throws and reentrant admission while respecting committed competing reservations', async () => {
    writeConfig(true); const a = make('throw-terminal'), b = make('pending-competitor'), c = make('callback-created');
    const admissions: string[] = [], failure = vi.fn(() => { pool.drainExecutionCapacityQueue(); throw new Error('independent failure observer failed'); });
    expect(pool.forkWorker(a, 'cancel exact input', 'throw-terminal', {
      onAdmission: value => {
        admissions.push(value);
        if (value === 'rejected') {
          expect(pool.forkWorker(c, 'exact callback input', 'callback-created')).toBe(true);
          pool.drainExecutionCapacityQueue();
          throw new Error('independent rejected observer failed');
        }
      }, onDeferredLaunchFailed: failure,
    })).toBe(true);
    expect(pool.forkWorker(b, 'exact competitor input', 'pending-competitor')).toBe(true);
    expect(capacity.cancelWaitingExecutionCapacity(APP, a.session.sessionId)).toBe(true); writeConfig(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(admissions).toEqual(['deferred', 'rejected']); expect(failure).toHaveBeenCalledTimes(1);
    expect(a.worker).toBeNull(); expect(b.worker).not.toBeNull(); expect(c.worker).toBeNull();
    expect(held()).toHaveLength(1); expect(external.spawn).toHaveBeenCalledTimes(1);
    await start(b, 'pending-competitor'); await terminal(b, 'pending-competitor'); await vi.advanceTimersByTimeAsync(1000);
    expect(c.worker).not.toBeNull(); expect(held()).toHaveLength(1); expect(external.spawn).toHaveBeenCalledTimes(2);
    await start(c, 'callback-created'); await terminal(c, 'callback-created');
    await vi.advanceTimersByTimeAsync(60000); expect(failure).toHaveBeenCalledTimes(1); expect(held()).toHaveLength(0);
  });

  it('counts a long activation deferral toward the original memory retry deadline', async () => {
    setLimits(65000); writeConfig(true);
    const ds = make('freeze-deadline'), admission = vi.fn(), failed = vi.fn();
    expect(pool.forkWorker(ds, 'exact frozen input', 'freeze-deadline', { onAdmission: admission, onDeferredLaunchFailed: failed })).toBe(true);
    const original = committed(ds).pending[0];
    const freeze = acquireDeviceIsolationFreeze({ nonce: 'independent-freeze', inventoryGeneration: 'independent', leaseMs: 90000 });
    if (!freeze.ok) throw new Error('independent freeze failed');
    await vi.advanceTimersByTimeAsync(30000);
    expect(committed(ds).inFlight[0]).toEqual(original);
    await vi.advanceTimersByTimeAsync(44000);
    expect(held()).toHaveLength(1); expect(external.spawn).not.toHaveBeenCalled();
    expect(releaseDeviceIsolationFreeze({ nonce: 'independent-freeze', leaseId: freeze.lease.leaseId })).toBe(true); await microtasks();
    await vi.advanceTimersByTimeAsync(2000);
    expect(committed(ds)).toMatchObject({ phase: 'rejected', pending: [], inFlight: [] });
    expect(committed(ds).history[0]).toMatchObject({ ...original, state: 'terminal', outcome: 'rejected', terminalReason: 'capacity_wait_expired' });
    expect(failed).toHaveBeenCalledTimes(1); expect(external.spawn).not.toHaveBeenCalled(); expect(held()).toHaveLength(0);
  });

  it('keeps callbacks scoped to each session when two retained requests share the same turn id', async () => {
    writeConfig(true);
    const a = make('same-id-a'), b = make('same-id-b'), firstAdmission = vi.fn(), secondAdmission = vi.fn();
    expect(pool.forkWorker(a, 'first exact payload', 'same-id', { onAdmission: firstAdmission })).toBe(true);
    expect(pool.forkWorker(b, 'second exact payload', 'same-id', { onAdmission: secondAdmission })).toBe(true);
    pool.drainExecutionCapacityQueue(); await microtasks();
    expect(committed(a).pending[0].id).toBe(committed(b).pending[0].id);
    expect(committed(a).retryNotBefore).toBe(committed(b).retryNotBefore);
    writeConfig(false); await vi.advanceTimersByTimeAsync(30000);
    expect(a.worker).not.toBeNull(); expect(b.worker).toBeNull(); expect(held()).toHaveLength(1);
    const callbackReceipt = { first: firstAdmission.mock.calls.map(call => call[0]), second: secondAdmission.mock.calls.map(call => call[0]) };
    note('same-id-callback-routing', callbackReceipt);
    expect(callbackReceipt).toEqual({ first: ['deferred', 'accepted'], second: ['deferred', 'deferred'] });
    await start(a, 'same-id'); await terminal(a, 'same-id'); await vi.advanceTimersByTimeAsync(1000);
    expect(b.worker).not.toBeNull(); expect(secondAdmission.mock.calls.at(-1)).toEqual(['accepted']);
    await start(b, 'same-id'); await terminal(b, 'same-id'); expect(held()).toHaveLength(0);
  });

  it('rejects stale receipts and refuses replay after spawn attempt', () => {
    const ds = make('guard'); const { receipt } = admit(ds, 'guard'); const before = committed(ds);
    expect(capacity.deferExecutionCapacityStart(APP, ds.session.sessionId, { ...receipt, ownerEpoch: 'stale' }, Date.now(), 30000)).toBe(false);
    expect(committed(ds)).toEqual(before);
    capacity.markExecutionCapacitySpawn(APP, ds.session.sessionId, receipt.token, 1, receipt.ownerEpoch);
    const attempted = committed(ds);
    expect(capacity.deferExecutionCapacityStart(APP, ds.session.sessionId, receipt, Date.now(), 30000)).toBe(false);
    expect(committed(ds)).toEqual(attempted); expect(held()).toHaveLength(1);
  });
  it.each(['permission_revoked', 'capacity_wait_expired'])('rechecks %s after a reserved retry thaws', async reason => {
    setLimits(65000); writeConfig(true);
    const ds = make('frozen-retry'), admission = vi.fn(), failed = vi.fn();
    expect(pool.forkWorker(ds, 'exact input', 'frozen-retry', { onAdmission: admission, onDeferredLaunchFailed: failed })).toBe(true);
    const freeze = acquireDeviceIsolationFreeze({ nonce: 'retry', inventoryGeneration: 'retry', leaseMs: 90000 });
    if (!freeze.ok) throw new Error('freeze failed');
    await vi.advanceTimersByTimeAsync(30000);
    expect(committed(ds).inFlight).toHaveLength(1);
    writeConfig(false);
    if (reason === 'permission_revoked') setLimits(65000, ['ou_other']);
    await vi.advanceTimersByTimeAsync(reason === 'capacity_wait_expired' ? 44000 : 1000);
    expect(releaseDeviceIsolationFreeze({ nonce: 'retry', leaseId: freeze.lease.leaseId })).toBe(true);
    await microtasks(); await vi.advanceTimersByTimeAsync(2000);
    expect(external.spawn).not.toHaveBeenCalled();
    expect(committed(ds).history[0]).toMatchObject({ outcome: 'rejected', terminalReason: reason, terminalPreDispatch: true });
    expect(failed).toHaveBeenCalledTimes(1);
    expect(held()).toHaveLength(0);
  });

  it('settles cancellation without delaying a new request from the same session', async () => {
    writeConfig(true);
    const a = make('cancelled'), b = make('competitor'), failed = vi.fn();
    expect(pool.forkWorker(a, 'old', 'old', { onDeferredLaunchFailed: failed })).toBe(true);
    expect(capacity.cancelWaitingExecutionCapacity(APP, a.session.sessionId)).toBe(true);
    writeConfig(false);
    expect(pool.forkWorker(b, 'competitor', 'competitor')).toBe(true);
    await start(b, 'competitor');
    expect(pool.forkWorker(a, 'new', 'new')).toBe(true);
    await terminal(b, 'competitor'); await vi.advanceTimersByTimeAsync(2000);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(committed(a).inFlight[0]?.turnId).toBe('new');
  });

  it('respects a zero queue limit when memory admission refuses an initial fork', () => {
    registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex',
      executionConcurrency: { enabled: true, totalPerBot: 1, maxQueuedSessions: 0, maxWaitMs: 65000 } });
    writeConfig(true);
    const ds = make('zero-queue');
    pool.forkWorker(ds, 'exact input', 'zero-queue');
    expect(committed(ds).pending).toHaveLength(0);
    expect(held()).toHaveLength(0);
  });

});
