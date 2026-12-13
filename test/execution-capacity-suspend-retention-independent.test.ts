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
  killOwnedPersistentBackendTarget: vi.fn(),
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
import { controllerForSession } from '../src/core/session-controller.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { readWorkerProcessStart } from '../src/core/session-worker-identity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { checkWorkerAdmission, tierWorkerAdmission, type WorkerAdmissionDecision } from '../src/core/worker-budget.js';
import { acquireDeviceIsolationFreeze, releaseDeviceIsolationFreeze, resetDeviceIsolationActivationForTest } from '../src/core/device-isolation-activation.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';

const APP = 'independent_suspend_retention';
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
  mkdirSync(process.env.SESSION_DATA_DIR!, { recursive: true }); dataDir = mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'ordinary-ordinary-'));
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
    const out = process.env.SUSPEND_INDEPENDENT_EVIDENCE;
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
    pool.__testOnly_setSuspendBackingVerifier(undefined);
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


function suspendable(ds: DaemonSession, backend = 'tmux') {
  ds.initConfig = { ...ds.initConfig, backendType: backend } as any;
  ds.session.backendType = backend as any;
  if (backend === 'tmux') ds.session.persistentBackendTarget = { backendType: 'tmux', sessionName: 'private-independent-suspend', socketName: 'private-independent-fixture' };
  store.updateSession(ds.session);
}
function exited(w: ExternalWorker) { Object.assign(w, { exitCode: 0, connected: false, killed: true }); w.emit('exit', 0, null); }
function admission(ds: DaemonSession, id: string) {
  return capacity.admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, request: { id, turnId: id,
    kind: 'input', payload: { content: `retained ${id}` }, state: 'prepared', admittedAt: Date.now() },
    policy, bootId: pool.getDaemonBootId() });
}
async function armed(stage: 'prepared' | 'attempted' | 'submitted' = 'submitted') {
  const a = make('original'); expect(pool.forkWorker(a, 'original exact retained input', { resume: false, turnId: 'original' })).toBe(true);
  const w = a.worker as ExternalWorker;
  if (stage === 'attempted') await ready(a);
  if (stage === 'submitted') await start(a, 'original');
  suspendable(a); const b = queuedAfter(a); const before = committed(a);
  expect(before.inFlight[0].state).toBe(stage);
  pool.__testOnly_setSuspendBackingVerifier(() => true);
  return { a, b, w, before };
}

describe('independent suspend retention through real worker-pool lifecycle', () => {
  it.each(['prepared', 'attempted', 'submitted'] as const)('real suspend exit preserves %s input, wakes another session and never replays', async stage => {
    const f = await armed(stage);
    expect(pool.suspendWorker(f.a, 'suspended_idle')).toBe(true);
    expect(f.a.worker).toBeNull(); expect(record(f.a).token).toBe(f.before.token);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.b.worker).toBeNull(); expect(external.spawn).toHaveBeenCalledTimes(1);
    exited(f.w); await microtasks();
    const after = committed(f.a);
    note('suspend-exit-state', { before: f.before, after, stage });
    expect(after).toMatchObject({ phase: 'reconciliation_required', reason: 'suspended_input_outcome_unknown' });
    expect(after.token).toBeUndefined(); expect(after.inFlight).toEqual(f.before.inFlight); expect(after.history).toEqual(f.before.history);
    expect(f.b.worker).not.toBeNull(); expect(held()).toHaveLength(1); expect(external.spawn).toHaveBeenCalledTimes(2);
    store.init(APP); expect(record(f.a)).toEqual(after);
    await vi.advanceTimersByTimeAsync(700000);
    expect(record(f.a)).toEqual(after); expect(held()).toHaveLength(1); expect(external.spawn).toHaveBeenCalledTimes(2);
    expect(pool.forkWorker(f.a, 'new explicit input', 'new-input')).toBe(false);
    expect(external.spawn).toHaveBeenCalledTimes(2);
  });
  it('owned child physical exit drives the installed suspend callback after exact absence', async () => {
    const a = make('physical-suspend'), w = await liveWorker(); external.spawn.mockImplementationOnce(() => w);
    expect(pool.forkWorker(a, 'physical original input', { resume: false, turnId: 'physical-original' })).toBe(true);
    suspendable(a); const b = queuedAfter(a); const before = committed(a);
    pool.__testOnly_setSuspendBackingVerifier(() => true);
    expect(pool.suspendWorker(a)).toBe(true); expect(record(a).token).toBe(before.token); expect(b.worker).toBeNull();
    await joinOwned(w); await microtasks();
    expect(readWorkerProcessStart(w.pid)).toBeUndefined();
    expect(record(a).token).toBeUndefined(); expect(record(a).inFlight).toEqual(before.inFlight);
    expect(record(a).phase).toBe('reconciliation_required'); expect(b.worker).not.toBeNull(); expect(held()).toHaveLength(1);
  });
  it('no unresolved input becomes idle while a completed background reservation is released', async () => {
    const f = await armed();
    scoped(f.w, { type: 'screen_update', turnId: 'original', content: 'background work', status: 'working', backgroundTasks: 1 });
    scoped(f.w, { type: 'turn_terminal', sessionId: f.a.session.sessionId, turnId: 'original', status: 'completed' });
    await microtasks(); const before = committed(f.a); expect(before.inFlight).toEqual([]); expect(before.token).toBeDefined();
    expect(pool.suspendWorker(f.a)).toBe(true); exited(f.w); await microtasks();
    expect(record(f.a)).toMatchObject({ phase: 'idle', backgroundTasks: 0 }); expect(record(f.a).token).toBeUndefined();
    expect(record(f.a).history).toEqual(before.history); expect(f.b.worker).not.toBeNull(); expect(held()).toHaveLength(1);
  });
  it('preserves both unconfirmed followups and queued payloads across suspend exit', async () => {
    const f = await armed();
    expect(admission(f.a, 'followup-prepared').kind).toBe('dispatch');
    expect(admission(f.a, 'followup-pending').kind).toBe('waiting');
    const before = committed(f.a); expect(before.pending).toHaveLength(1); expect(before.inFlight).toHaveLength(2);
    expect(pool.suspendWorker(f.a)).toBe(true); exited(f.w); await microtasks();
    const after = committed(f.a); expect(after.token).toBeUndefined(); expect(after.inFlight).toEqual(before.inFlight);
    expect(after.pending).toEqual(before.pending); expect(after.history).toEqual(before.history);
    await vi.advanceTimersByTimeAsync(700000); expect(committed(f.a)).toEqual(after); expect(external.spawn).toHaveBeenCalledTimes(2);
  });
  it.each([false, true])('backing absence must precede release, worker exit follows proof=%s', async absent => {
    const f = await armed(); pool.__testOnly_setSuspendBackingVerifier(() => absent);
    expect(pool.suspendWorker(f.a)).toBe(absent);
    if (!absent) { expect(f.a.worker).toBe(f.w); expect(committed(f.a)).toEqual(f.before); }
    else { expect(f.a.worker).toBeNull(); expect(record(f.a).token).toBe(f.before.token); }
    await vi.advanceTimersByTimeAsync(2000); expect(f.b.worker).toBeNull(); expect(held()).toHaveLength(1);
  });
  it('new arrival during external backing verification cannot be erased by stale exit receipt', async () => {
    const f = await armed('attempted'); let advanced: any;
    pool.__testOnly_setSuspendBackingVerifier(() => {
      expect(admission(f.a, 'arrived-during-proof').kind).toBe('dispatch'); advanced = committed(f.a); return true;
    });
    expect(pool.suspendWorker(f.a)).toBe(true); exited(f.w); await microtasks();
    expect(committed(f.a)).toEqual(advanced); expect(f.b.worker).toBeNull(); expect(held()).toHaveLength(1);
    store.init(APP); expect(record(f.a)).toEqual(advanced);
  });
  it('late retired-worker terminal and consumed receipts do not erase unresolved input', async () => {
    const f = await armed(); expect(pool.suspendWorker(f.a)).toBe(true);
    scoped(f.w, { type: 'turn_terminal', sessionId: f.a.session.sessionId, turnId: 'original', status: 'completed' });
    scoped(f.w, { type: 'native_input_consumed', turnId: 'original' });
    scoped(f.w, { type: 'screen_update', turnId: 'original', content: 'idle', status: 'idle', backgroundTasks: 0 });
    await microtasks(); exited(f.w); await microtasks();
    expect(record(f.a).inFlight).toEqual(f.before.inFlight); expect(record(f.a).history).toEqual(f.before.history);
    expect(record(f.a).token).toBeUndefined(); expect(f.b.worker).not.toBeNull(); expect(held()).toHaveLength(1);
  });
  it('human close between suspend and old exit remains closed and cancels exact old slot', async () => {
    const f = await armed(); expect(pool.suspendWorker(f.a)).toBe(true);
    store.closeSession(f.a.session.sessionId);
    exited(f.w); await microtasks(); await vi.advanceTimersByTimeAsync(3000);
    expect(store.getOwnedSession(f.a.session.sessionId)?.status).toBe('closed');
    expect(record(f.a).token).toBeUndefined(); expect(record(f.a)).toMatchObject({ phase: 'cancelled', inFlight: [], pending: [], history: [{ turnId: 'original', outcome: 'cancelled' }] });
    expect(f.a.worker).toBeNull(); expect(external.spawn).toHaveBeenCalledTimes(2);
  });
  it('manual stop after suspend cannot be resumed by old exit or timer', async () => {
    const f = await armed(); expect(pool.suspendWorker(f.a)).toBe(true);
    const controller = controllerForSession(f.a)!;
    const operation = controller.beginControl('cancel').operation;
    controller.controlStarted(operation.operationId); controller.controlResult(operation.operationId, 'confirmed');
    exited(f.w); await microtasks(); await vi.advanceTimersByTimeAsync(700000);
    expect(f.a.worker).toBeNull(); expect(record(f.a).inFlight).toEqual(f.before.inFlight);
    expect(record(f.a).phase).toBe('reconciliation_required'); expect(external.spawn).toHaveBeenCalledTimes(2);
  });
  it('human close during backing verification cannot be overwritten by suspend continuation', async () => {
    const f = await armed();
    pool.__testOnly_setSuspendBackingVerifier(() => { store.closeSession(f.a.session.sessionId); return true; });
    expect(pool.suspendWorker(f.a)).toBe(true); exited(f.w); await microtasks();
    expect(store.getOwnedSession(f.a.session.sessionId)?.status).toBe('closed'); expect(f.a.worker).toBeNull();
    expect(record(f.a)).toMatchObject({ phase: 'cancelled', inFlight: [], pending: [], history: [{ turnId: 'original', outcome: 'cancelled' }] }); expect(record(f.a).token).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000); expect(external.spawn).toHaveBeenCalledTimes(2);
  });
  it.each([false, true])('formal close releases exact capacity when old suspend exit precedes close=%s', async exitFirst => {
    const f = await armed(); expect(pool.suspendWorker(f.a)).toBe(true);
    const probe = vi.spyOn(TmuxBackend, 'probeSessionForTeardown').mockReturnValue('missing');
    try {
      if (exitFirst) { exited(f.w); await microtasks(); }
      const result = await pool.closeSession(f.a.session.sessionId, { userClosed: true, explicitClose: true, archiveCodex: false, awaitWorkerExit: false });
      note('formal-close-return', { exitFirst, result, record: committed(f.a), oldExitCode: f.w.exitCode, waiterWorker: !!f.b.worker });
      expect(result.ok).toBe(true); expect(store.getOwnedSession(f.a.session.sessionId)?.status).toBe('closed');
      if (!exitFirst) { expect(record(f.a).token).toBe(f.before.token); exited(f.w); await microtasks(); }
      await vi.advanceTimersByTimeAsync(5000);
      note('formal-close-after-old-exit', { exitFirst, record: committed(f.a), waiterWorker: !!f.b.worker });
      expect(record(f.a).token).toBeUndefined(); expect(f.b.worker).not.toBeNull(); expect(held()).toHaveLength(1);
      if (!exitFirst) expect(record(f.a)).toMatchObject({ phase: 'cancelled', inFlight: [], pending: [], history: [{ outcome: 'cancelled' }] });
      else expect(record(f.a)).toMatchObject({ phase: 'reconciliation_required', inFlight: f.before.inFlight });
      const closedRecord = committed(f.a); await vi.advanceTimersByTimeAsync(700000);
      expect(committed(f.a)).toEqual(closedRecord); expect(external.spawn).toHaveBeenCalledTimes(2);
      expect(store.getOwnedSession(f.a.session.sessionId)?.status).toBe('closed'); expect(f.a.worker).toBeNull();
    } finally { probe.mockRestore(); }
  });
  it.each(['owner', 'revision', 'generation', 'backend', 'token'] as const)('closed suspend exit cannot borrow a changed %s receipt', async field => {
    const f = await armed(); expect(pool.suspendWorker(f.a)).toBe(true); store.closeSession(f.a.session.sessionId);
    if (field === 'backend') {
      f.a.session.persistentBackendTarget = { backendType: 'tmux', sessionName: 'different-private-backing', socketName: 'private-independent-fixture' };
      store.updateSession(f.a.session);
    } else store.mutateExecutionCapacity(APP, s => {
      const r = s.records[f.a.session.sessionId];
      if (field === 'owner') r.ownerEpoch = 'different-owner';
      if (field === 'revision') r.backgroundTasks = 42;
      if (field === 'generation') r.workerGeneration = (r.workerGeneration ?? 0) + 1;
      if (field === 'token') r.token = 'different-token';
    });
    const advanced = committed(f.a); exited(f.w); await microtasks(); await vi.advanceTimersByTimeAsync(3000);
    expect(committed(f.a)).toEqual(advanced); expect(f.b.worker).toBeNull(); expect(external.spawn).toHaveBeenCalledTimes(1);
    expect(store.getOwnedSession(f.a.session.sessionId)?.status).toBe('closed'); expect(f.a.worker).toBeNull();
  });
  it('explicit teardown wins before late suspend exit and retains cancellation', async () => {
    const f = await armed(); expect(pool.suspendWorker(f.a)).toBe(true);
    const old = record(f.a); const receipt = capacity.executionCapacityRecoveryReceipt(old, store.getOwnedSession(f.a.session.sessionId));
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, f.a.session.sessionId, old.workerGeneration, old.token, receipt)).toBe(true);
    store.closeSession(f.a.session.sessionId);
    const cancelled = committed(f.a); exited(f.w); await microtasks();
    expect(record(f.a)).toEqual(cancelled); expect(cancelled).toMatchObject({ phase: 'cancelled', inFlight: [], pending: [], history: [{ outcome: 'cancelled' }] });
    expect(store.getOwnedSession(f.a.session.sessionId)?.status).toBe('closed');
  });
  it('SQLite second write failure rolls projection and ledger back, timer retries exact exit once', async () => {
    const f = await armed(); expect(pool.suspendWorker(f.a)).toBe(true);
    const db = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    db.exec(`CREATE TRIGGER fail_suspend_capacity BEFORE UPDATE ON executing_session_capacity BEGIN SELECT RAISE(ABORT, 'independent suspend ledger commit failure'); END;`);
    const projection = store.getOwnedSession(f.a.session.sessionId)!.executionCapacity;
    try {
      exited(f.w); await microtasks();
      expect(committed(f.a)).toEqual(f.before); expect(store.getOwnedSession(f.a.session.sessionId)!.executionCapacity).toEqual(projection);
      expect(f.b.worker).toBeNull(); expect(vi.mocked(logger.error).mock.calls.flat().join(' ')).toContain('independent suspend ledger commit failure');
      db.exec('DROP TRIGGER fail_suspend_capacity');
      store.init(APP); expect(record(f.a)).toEqual(f.before);
      await vi.advanceTimersByTimeAsync(2000);
      const after = committed(f.a); expect(after.token).toBeUndefined(); expect(after.inFlight).toEqual(f.before.inFlight);
      expect(after.phase).toBe('reconciliation_required'); expect(f.b.worker).not.toBeNull(); expect(held()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5000); expect(record(f.a)).toEqual(after); expect(external.spawn).toHaveBeenCalledTimes(2);
    } finally { db.close(); }
  });
  it.each(['pty', 'remote'])('unsupported %s backend cannot accidentally enter suspend settlement', async backend => {
    const f = await armed(); suspendable(f.a, backend); const before = committed(f.a);
    const verifier = vi.fn(() => true); pool.__testOnly_setSuspendBackingVerifier(verifier);
    expect(pool.suspendWorker(f.a)).toBe(false); expect(verifier).not.toHaveBeenCalled(); expect(f.a.worker).toBe(f.w);
    expect(committed(f.a)).toEqual(before);
  });
  it('v3 subject with active projection and exact receipt cannot use ordinary suspend release', async () => {
    const f = await armed();
    store.mutateExecutionCapacity(APP, s => {
      s.records[f.a.session.sessionId].stopProof = 'private-v3-owned-stop-proof';
      s.records[f.a.session.sessionId].subject = { kind: 'v3_attempt', subjectId: f.a.session.sessionId, runId: 'private-v3', attemptId: 'goal#001/attempts/001' } as any;
    });
    const before = committed(f.a); const receipt = capacity.executionCapacityRecoveryReceipt(before, store.getOwnedSession(f.a.session.sessionId));
    expect(capacity.releaseExecutionCapacityAfterSuspend(APP, f.a.session.sessionId, before.workerGeneration, before.token, receipt)).toBe(false);
    expect(committed(f.a)).toEqual(before); expect(f.b.worker).toBeNull();
  });
});
