import './helpers/require-fenced-data-dir.js';
import { readIndependentCapacityLedger } from './helpers/execution-capacity-sql-reader.js';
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
const external = vi.hoisted(() => ({ spawn: vi.fn(), probe: vi.fn(), failCapacityWrite: 0,
  failWrite: undefined as ((row: any) => boolean) | undefined,
  failCapacityChange: undefined as ((state: any) => boolean) | undefined, down: false }));
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
// Session rows really go to SQLite; a case can make one write fail.
vi.mock('../src/services/session-store.js', async original => {
  const actual = await original<typeof import('../src/services/session-store.js')>();
  return { ...actual, updateSession: (...args: Parameters<typeof actual.updateSession>) => {
    if (external.down) throw new Error('database is locked');
    if (external.failWrite?.(args[0])) { external.failWrite = undefined; throw new Error('database is locked'); }
    return actual.updateSession(...args);
  }, mutateExecutionCapacity: (...args: Parameters<typeof actual.mutateExecutionCapacity>) => {
    if (external.down || external.failCapacityWrite > 0 && --external.failCapacityWrite === 0) throw new Error('database is locked');
    const [bot, change, ...rest] = args;
    return actual.mutateExecutionCapacity(bot, (state, rows) => {
      const result = change(state, rows);
      if (external.failCapacityChange?.(state)) { external.failCapacityChange = undefined; throw new Error('database is locked'); }
      return result;
    }, ...rest);
  }, mutateExecutionCapacityWithSession: (...args: Parameters<typeof actual.mutateExecutionCapacityWithSession>) => {
    if (external.down || external.failCapacityWrite > 0 && --external.failCapacityWrite === 0) throw new Error('database is locked');
    const [bot, sessionId, change] = args;
    return actual.mutateExecutionCapacityWithSession(bot, sessionId, (state, rows, row) => {
      const result = change(state, rows, row);
      if (external.failWrite?.(row)) { external.failWrite = undefined; throw new Error('database is locked'); }
      if (external.failCapacityChange?.(state)) { external.failCapacityChange = undefined; throw new Error('database is locked'); }
      return result;
    });
  } };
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
import { getBot, registerBot } from '../src/bot-registry.js';
import { readGlobalConfig, invalidateGlobalConfigCache } from '../src/global-config.js';
import { logger } from '../src/utils/logger.js';
import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import * as pool from '../src/core/worker-pool.js';
import { startCodexAppThreadSession, startResumeImportSession } from '../src/core/command-handler.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { readWorkerProcessStart } from '../src/core/session-worker-identity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { checkWorkerAdmission, tierWorkerAdmission, type WorkerAdmissionDecision } from '../src/core/worker-budget.js';
import { readPersistedExecutionContract } from '../src/core/session-controller.js';
import { acquireDeviceIsolationFreeze, releaseDeviceIsolationFreeze, resetDeviceIsolationActivationForTest } from '../src/core/device-isolation-activation.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';

const APP = 'ordinary_ordinary_real_sql';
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
  return readIndependentCapacityLedger(observer).records[ds.session.sessionId];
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
  external.failWrite = undefined; external.failCapacityChange = undefined; external.down = false;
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
    store.__testOnly_setBeforeExecutionCapacityCommit(undefined);
    invalidateGlobalConfigCache(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
  }
});

describe('ordinary capacity: real SQLite and native controller', () => {
  it('keeps saturated timer ledger reads bounded as the waiting population grows', async () => {
    const running = make('read-cost-running');
    expect(pool.forkWorker(running, 'original running input', 'read-cost-running')).toBe(true);
    await start(running, 'read-cost-running');
    const enqueue = (from: number, count: number) => {
      for (let i = from; i < from + count; i++) {
        const ds = make(`read-cost-waiter-${i}`);
        expect(pool.forkWorker(ds, `original input ${i}: ${'排队内容'.repeat(1024)}`, `read-cost-${i}`)).toBe(true);
      }
    };
    const measure = async () => {
      // Let the real first tick establish the fair-queue initiator inventory.
      await vi.advanceTimersByTimeAsync(1000);
      const before = state();
      const readSpy = vi.spyOn(store, 'readExecutionCapacityState');
      const mutateSpy = vi.spyOn(store, 'mutateExecutionCapacity');
      let ledgerReads = 0;
      try {
        await vi.advanceTimersByTimeAsync(1000);
        ledgerReads = readSpy.mock.calls.length + mutateSpy.mock.calls.length;
      } finally { readSpy.mockRestore(); mutateSpy.mockRestore(); }
      expect(state()).toEqual(before);
      expect(held()).toHaveLength(1);
      expect(external.spawn).toHaveBeenCalledTimes(1);
      return ledgerReads;
    };
    enqueue(0, 3);
    const small = await measure();
    enqueue(3, 24);
    const large = await measure();
    expect(small).toBeGreaterThan(0);
    expect(large, 'more waiting owners must not cause more whole-ledger reads per unchanged tick').toBeLessThanOrEqual(small + 1);
    expect(Object.values(state().records).filter(r => r.phase === 'waiting_for_capacity')).toHaveLength(27);
  });

  it('keeps an eight-slot queue replenishing across multiple completion waves and new arrivals', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex',
      executionConcurrency: { enabled: true, totalPerBot: 8, defaultPerInitiator: 8, maxWaitMs: 600000 } });
    const tasks: Array<{ ds: DaemonSession; turnId: string; started: boolean; completed: boolean }> = [];
    const enqueueTask = (i: number) => {
      const ds = make(`continuous-${i}`), turnId = `continuous-turn-${i}`;
      expect(pool.forkWorker(ds, `original-input-${i}`, { resume: false, turnId })).toBe(true);
      tasks.push({ ds, turnId, started: false, completed: false });
      expect(held().length).toBeLessThanOrEqual(8);
    };
    const startAdmitted = async () => {
      for (const task of tasks.filter(task => task.ds.worker && !task.started)) {
        await start(task.ds, task.turnId); task.started = true;
      }
    };
    for (let i = 0; i < 24; i++) enqueueTask(i);
    await startAdmitted();
    expect(tasks.filter(task => task.started)).toHaveLength(8);
    expect(tasks.filter(task => record(task.ds).phase === 'waiting_for_capacity')).toHaveLength(16);
    let waves = 0;
    while (tasks.some(task => !task.completed)) {
      const current = tasks.filter(task => task.started && !task.completed).slice(0, 4);
      expect(current.length).toBeGreaterThan(0);
      for (const task of current) {
        await terminal(task.ds, task.turnId); task.completed = true;
        expect(held().length).toBeLessThanOrEqual(8);
      }
      // Use the production timer and terminal callbacks. No manual drain/resume.
      await vi.advanceTimersByTimeAsync(1000);
      await startAdmitted();
      if (++waves === 2) {
        enqueueTask(24); enqueueTask(25);
        expect(tasks.slice(-2).every(task => task.ds.worker === null)).toBe(true);
        expect(tasks.slice(-2).every(task => record(task.ds).phase === 'waiting_for_capacity')).toBe(true);
      }
      const remaining = tasks.filter(task => !task.completed).length;
      expect(held()).toHaveLength(Math.min(8, remaining));
      expect(tasks.filter(task => task.started && !task.completed)).toHaveLength(Math.min(8, remaining));
    }
    expect(waves).toBeGreaterThanOrEqual(6);
    expect(external.spawn).toHaveBeenCalledTimes(tasks.length);
    expect(workers.every(worker => worker.messages.filter(message => message.type === 'init').length === 1)).toBe(true);
    for (const task of tasks) {
      expect(record(task.ds)).toMatchObject({ phase: 'idle', pending: [], inFlight: [] });
      expect(record(task.ds).history.filter(input => input.turnId === task.turnId)).toHaveLength(1);
    }
  });

  for (const delivery of ['ready', 'timeout'] as const) for (const armed of [false, true]) {
    it(`spawned prepared failure ${delivery} ${armed ? 'must retain' : 'unarmed control'}`, async () => {
      const a = make('physical-original'), w = await liveWorker(); external.spawn.mockImplementationOnce(() => w);
      expect(pool.forkWorker(a, 'exact original prepared opening', { resume: false, turnId: 'original-prepared' })).toBe(true);
      const b = queuedAfter(a), before = committed(a), token = before.token;
      expect(a.worker).toBe(w); expect(w.exitCode).toBeNull(); expect(w.signalCode).toBeNull(); expect(w.killed).toBe(false);
      expect(before).toMatchObject({ spawnAttempted: true, workerPid: w.pid, workerProcStart: readWorkerProcessStart(w.pid) });
      expect(before.inFlight).toHaveLength(1); expect(before.inFlight[0].state).toBe('prepared');
      expect(w.messages.filter(m => m.type === 'init')).toEqual([]); expect(external.probe).not.toHaveBeenCalled();
      note('failure-boundary-valid', { armed, delivery, before, aliveBirth: readWorkerProcessStart(w.pid) });
      if (armed) capacity.failExecutionCapacityStart(APP, a.session.sessionId, token, 'post-spawn prepared setup failure', before.ownerEpoch);
      pool.drainExecutionCapacityQueue(); await microtasks();
      const after = committed(a);
      note('after-failure-and-dequeue', { after, waiter: committed(b), spawns: external.spawn.mock.calls.length, aliveBirth: readWorkerProcessStart(w.pid) });
      expect.soft(after.token, 'a live born worker plus prepared input is not never-started proof').toBe(token);
      expect.soft(after.inFlight).toEqual(before.inFlight); expect.soft(after.history).toEqual(before.history);
      expect.soft(after.phase).toBe(armed ? 'reconciliation_required' : 'reserved');
      expect.soft(b.worker, 'successor cannot dequeue while original worker is alive').toBeNull();
      expect.soft(external.spawn).toHaveBeenCalledTimes(1);
      expect(w.exitCode).toBeNull(); expect(w.killed).toBe(false); expect(readWorkerProcessStart(w.pid)).toBe(before.workerProcStart);
      if (armed) {
        if (delivery === 'ready') w.emit('message', { type: 'worker_ipc_ready' }); else await vi.advanceTimersByTimeAsync(30000);
        await microtasks(); expect(w.messages.filter(m => m.type === 'init')).toEqual([]);
      } else {
        await ready(a, delivery); await start(a, 'original-prepared', true); await terminal(a, 'original-prepared');
        pool.drainExecutionCapacityQueue(); await microtasks(); expect(record(a).token).toBeUndefined(); expect(b.worker).not.toBeNull();
      }
    });
  }
  for (const generation of [undefined, 7]) it(`never-attempted failure releases g${generation ?? 'undefined'}`, () => {
    const a = make('never-attempted');
    const input: CapacityRequest = { id: 'never', kind: 'fork', payload: { content: 'exact never-started input' }, turnId: 'never', state: 'prepared', admittedAt: Date.now() };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: a.session.sessionId, request: input, policy, bootId: pool.getDaemonBootId() });
    if (grant.kind !== 'dispatch') throw new Error('fixture must reserve before failure');
    store.mutateExecutionCapacity(APP, s => { s.records[a.session.sessionId].workerGeneration = generation; });
    const b = queuedAfter(a), before = committed(a); expect(before.spawnAttempted).toBe(false); expect(external.spawn).not.toHaveBeenCalled();
    capacity.failExecutionCapacityStart(APP, a.session.sessionId, grant.token, 'explicit no-spawn fixture failure', grant.ownerEpoch);
    pool.drainExecutionCapacityQueue(); note('never-started-control', { before, after: committed(a), waiter: committed(b) });
    expect(record(a).token).toBeUndefined(); expect(record(a).history[0]).toMatchObject({ ...input, outcome: 'not_started' });
    expect(b.worker).not.toBeNull(); expect(external.spawn).toHaveBeenCalledTimes(1);
  });
  for (const stage of ['attempted', 'submitted'] as const) it(`${stage} failure retains exact token and blocks waiter`, async () => {
    const a = make(stage); expect(pool.forkWorker(a, 'exact attempted input', { resume: false, turnId: 'known-input' })).toBe(true);
    const w = await ready(a); if (stage === 'submitted') await start(a, 'known-input', true);
    expect(record(a).inFlight[0].state).toBe(stage); const b = queuedAfter(a), before = committed(a);
    capacity.failExecutionCapacityStart(APP, a.session.sessionId, before.token, 'native startup result unknown', before.ownerEpoch);
    pool.drainExecutionCapacityQueue(); note('attempted-control', { before, after: committed(a), waiter: committed(b), init: w.initial });
    expect(record(a)).toMatchObject({ token: before.token, phase: 'reconciliation_required' });
    expect(record(a).inFlight).toEqual(before.inFlight); expect(record(a).history).toEqual(before.history); expect(b.worker).toBeNull();
    expect(external.spawn).toHaveBeenCalledTimes(1);
  });
  it('stale owner and stale stop proof refuse release while real born worker stays alive', async () => {
    const a = make('stale-proof'), w = await liveWorker(); external.spawn.mockImplementationOnce(() => w);
    expect(pool.forkWorker(a, 'exact stale-proof input', { resume: false, turnId: 'stale-proof' })).toBe(true);
    const b = queuedAfter(a), old = capacity.executionCapacityRecoveryReceipt(record(a), store.getOwnedSession(a.session.sessionId));
    const fresh = capacity.beginExecutionCapacityRecovery(APP, a.session.sessionId, old, 'ordinary-new-owner')!;
    const fenced = committed(a); expect(fresh.ownerEpoch).not.toBe(old.ownerEpoch);
    capacity.failExecutionCapacityStart(APP, a.session.sessionId, old.token, 'late old owner failure', old.ownerEpoch);
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, a.session.sessionId, old.workerGeneration, old.token, old)).toBe(false);
    capacity.reconcileExecutionCapacity(APP, a.session.sessionId, 'absent', 'ordinary-new-owner', old.token, { receipt: old, kind: 'backing_absent' });
    pool.drainExecutionCapacityQueue(); note('stale-proof-control', { old, fresh, fenced, after: committed(a), aliveBirth: readWorkerProcessStart(w.pid) });
    expect(committed(a)).toEqual(fenced); expect(b.worker).toBeNull(); expect(external.spawn).toHaveBeenCalledTimes(1);
    expect(w.exitCode).toBeNull(); expect(readWorkerProcessStart(w.pid)).toBe(old.workerProcStart);
  });
  it('original physical exit plus exact backing absence releases once, not an accounting reset', async () => {
    const a = make('real-stop'), w = await liveWorker(); external.spawn.mockImplementationOnce(() => w);
    a.session.backendType = 'tmux'; a.session.persistentBackendTarget = { backendType: 'tmux', sessionName: 'ordinary-original', socketName: 'ordinary-owned-only' };
    store.updateSession(a.session);
    expect(pool.forkWorker(a, 'exact pre-init input', { resume: false, turnId: 'exact-stop' })).toBe(true);
    const b = queuedAfter(a), before = committed(a);
    // Fence before joining: the ordinary exit callback cannot manufacture proof.
    const old = capacity.executionCapacityRecoveryReceipt(record(a), store.getOwnedSession(a.session.sessionId));
    capacity.beginExecutionCapacityRecovery(APP, a.session.sessionId, old, pool.getDaemonBootId());
    await joinOwned(w); expect(readWorkerProcessStart(w.pid)).toBeUndefined();
    external.probe.mockReturnValue('missing'); pool.reconcileExecutionCapacityBeforeRestore(store.listSessions());
    pool.reconcileExecutionCapacityBeforeRestore(store.listSessions());
    const released = committed(a);
    expect(released.token).toBeUndefined(); expect(released.pending[0]).toEqual(before.inFlight[0]);
    // The proven pre-init input is replayable; explicitly cancel that waiter,
    // rather than silently dropping it to manufacture the next session's wake.
    expect(capacity.cancelWaitingExecutionCapacity(APP, a.session.sessionId)).toBe(true);
    pool.resumeExecutionCapacityQueue(); await microtasks();
    note('exact-original-stop-control', { before, released, after: committed(a), waiter: committed(b), backingProbe: external.probe.mock.calls });
    expect(external.probe).toHaveBeenCalledTimes(1); expect(record(a).token).toBeUndefined();
    expect(external.spawn).toHaveBeenCalledTimes(2); expect(b.worker).not.toBeNull(); expect(held()).toHaveLength(1);
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, a.session.sessionId, old.workerGeneration, old.token, old)).toBe(false);
  });
  for (const resume of [false, true]) it(`queued boolean resume=${resume} retains generated durable turn through native terminal`, async () => {
    const a = make('holding'), b = make('callerless', resume);
    expect(pool.forkWorker(a, 'holding input', { resume: false, turnId: 'hold-turn' })).toBe(true); await start(a, 'hold-turn');
    // Deliberately omit caller turnId. The durable admission must mint it once.
    expect(pool.forkWorker(b, 'exact callerless queued input', resume)).toBe(true);
    const queued = committed(b), input = queued.pending[0]; expect(input.resume).toBe(resume); expect(input.turnId).toMatch(/^capacity-turn-/);
    expect(b.worker).toBeNull(); await terminal(a, 'hold-turn'); pool.drainExecutionCapacityQueue(); await microtasks();
    expect(b.worker).not.toBeNull(); const w = await ready(b);
    note('generated-turn-native-init', { queued, afterSpawn: committed(b), init: w.initial });
    expect.soft(w.initial.turnId, 'boolean resume must not discard the durable generated turnId').toBe(input.turnId);
    expect.soft(w.initial.sessionCommand?.execution, 'real execution authority is required for settlement').toBeDefined();
    const wireTurnId: string | undefined = w.initial.turnId;
    await start(b, wireTurnId, true); await terminal(b, wireTurnId); pool.drainExecutionCapacityQueue(); await microtasks();
    note('generated-turn-terminal-result', { after: committed(b), init: w.initial, wireTurnId,
      nativeTerminalEmitted: wireTurnId !== undefined, spawns: external.spawn.mock.calls.length });
    expect.soft(wireTurnId, 'native completion must echo the turn actually carried by init, never recover one from SQL').toBe(input.turnId);
    expect.soft(record(b).token, 'the same generated turn must be settleable, not a permanent receipt').toBeUndefined();
    expect.soft(record(b).history.map(r => r.turnId)).toEqual([input.turnId]);
    expect(w.initial.prompt).toBe(input.payload.content); expect(w.initial.resume).toBe(resume);
  });
  for (const resume of [false, true]) it(`ordinary object resume=${resume} keeps explicit durable turn and dispatch attempt`, async () => {
    const a = make('holding'), b = make('explicit', resume);
    expect(pool.forkWorker(a, 'holding input', { resume: false, turnId: 'hold-turn' })).toBe(true); await start(a, 'hold-turn');
    expect(pool.forkWorker(b, 'exact explicit queued input', { resume, turnId: 'explicit-turn', dispatchAttempt: 7 })).toBe(true);
    const queued = committed(b); expect(queued.phase).toBe('waiting_for_capacity'); await terminal(a, 'hold-turn');
    const w = await ready(b); expect(w.initial).toMatchObject({ turnId: 'explicit-turn', dispatchAttempt: 7, resume, prompt: queued.pending[0].payload.content });
    scoped(w, { type: 'turn_input_committed', turnId: 'explicit-turn', dispatchAttempt: 7 }); await microtasks();
    scoped(w, { type: 'turn_execution_started', turnId: 'explicit-turn', dispatchAttempt: 7 }); await microtasks();
    scoped(w, { type: 'native_input_consumed', turnId: 'explicit-turn', dispatchAttempt: 7 }); await microtasks();
    scoped(w, { type: 'turn_terminal', sessionId: b.session.sessionId, turnId: 'explicit-turn', dispatchAttempt: 7, status: 'completed' }); await microtasks();
    scoped(w, { type: 'screen_update', turnId: 'explicit-turn', content: 'idle', status: 'idle', backgroundTasks: 0 }); await microtasks();
    note('object-turn-control', { queued, init: w.initial, after: committed(b) });
    expect(record(b).token).toBeUndefined(); expect(record(b).history[0]).toMatchObject({ turnId: 'explicit-turn', dispatchAttempt: 7, state: 'terminal' });
  });
  for (const resume of [false, true]) it(`immediate callerless boolean resume=${resume} mints one settleable native turn`, async () => {
    const a = make('immediate-callerless', resume);
    expect(pool.forkWorker(a, 'exact immediate callerless input', resume)).toBe(true);
    const admitted = committed(a), input = admitted.inFlight[0]; expect(input.turnId).toMatch(/^capacity-turn-/);
    const w = await ready(a); expect(w.initial).toMatchObject({ turnId: input.turnId, prompt: input.payload.content, resume });
    expect(w.initial.sessionCommand.execution.turnId).toBe(input.turnId);
    await start(a, w.initial.turnId, true); await terminal(a, w.initial.turnId);
    note('immediate-boolean-control', { admitted, init: w.initial, after: committed(a) });
    expect(record(a).token).toBeUndefined(); expect(record(a).history[0].turnId).toBe(input.turnId);
    expect(external.spawn).toHaveBeenCalledTimes(1);
  });
  // The current quarantine guard treats a promotion flag with no retained tail
  // as cleanly drained. Arm a genuine tail-only owner for the false branch;
  // changing fork/capacity ordering to satisfy an empty-tail fixture would weaken
  // the master invariant rather than test it.
  for (const mode of ['false', 'callback'] as const) for (const queued of [false, true]) {
    it(`${mode} rejection ${queued ? 'after queued must release' : 'immediate ordinary control'}`, async () => {
      let a: DaemonSession | undefined;
      if (queued) { a = make('holding'); expect(pool.forkWorker(a, 'holding input', { resume: false, turnId: 'hold-turn' })).toBe(true); await start(a, 'hold-turn'); }
      const b = make(`rejected-${mode}`), notices: string[] = [], decisions: WorkerAdmissionDecision[] = [];
      let c: DaemonSession | undefined;
      if (!queued) { if (mode === 'false') { b.quarantinedActivationTailPromotion = true; b.session.queuedActivationTail = [{ id:'old-quarantined-tail', order:1, userPrompt:'old head', cliInput:{content:'old head'}, turnId:'old-tail' }]; store.updateSession(b.session); } else writeConfig(true); }
      const opts = { onAdmission: (admission: pool.WorkerForkAdmission) => { notices.push(admission); note('admission-callback', { admission, record: state().records[b.session.sessionId] }); },
        onAdmissionBlocked: () => { decisions.push(checkWorkerAdmission(readGlobalConfig().worker)); } };
      const accepted = pool.forkWorker(b, 'exact rejected queued input', { resume: false, turnId: 'reject-turn' }, opts);
      if (queued) {
        expect(accepted).toBe(true); expect(notices).toEqual(['deferred']); expect(committed(b).phase).toBe('waiting_for_capacity'); expect(b.worker).toBeNull();
        c = queuedAfter(a!, 'next-after-rejection');
        note('rejection-armed-only-after-queued', { before: committed(b), successorBefore: committed(c), mode });
        if (mode === 'false') { b.quarantinedActivationTailPromotion = true; b.session.queuedActivationTail = [{ id:'old-quarantined-tail', order:1, userPrompt:'old head', cliInput:{content:'old head'}, turnId:'old-tail' }]; store.updateSession(b.session); }
        else { writeConfig(true); const decision = checkWorkerAdmission(readGlobalConfig().worker); expect(decision.allowed).toBe(false); expect(tierWorkerAdmission(decision)).toBe('hard'); note('real-memory-refusal', { decision }); }
        // The native terminal already drains the old head. Do not attempt
        // the successor a second time while the injected hard refusal is armed.
        await terminal(a!, 'hold-turn'); await microtasks();
      }
      if (mode === 'callback') {
        expect(notices).toEqual(queued ? ['deferred', 'deferred'] : ['deferred']);
        const deferred = committed(b);
        expect(deferred).toMatchObject({ phase: 'waiting_for_capacity', reason: 'host_memory', inFlight: [], history: [] });
        expect(deferred.token).toBeUndefined();
        expect(deferred.pending[0]).toMatchObject({ turnId: 'reject-turn', state: 'prepared', payload: { content: 'exact rejected queued input' } });
        const deadline = deferred.pending[0].admittedAt;
        writeConfig(false);
        pool.drainExecutionCapacityQueue(); await microtasks();
        expect(b.worker).toBeNull();
        // Other queued work may consume the released reservation during backoff.
        if (c?.worker) { await start(c, 'turn-next-after-rejection'); await terminal(c, 'turn-next-after-rejection'); }
        vi.setSystemTime(deferred.retryNotBefore);
        pool.drainExecutionCapacityQueue(); await microtasks();
        expect(b.worker).not.toBeNull();
        expect(record(b).inFlight[0].admittedAt).toBe(deadline);
        expect(notices.at(-1)).toBe('accepted');
        expect(notices.filter(value => value === 'accepted')).toHaveLength(1);
        await start(b, 'reject-turn'); await terminal(b, 'reject-turn');
        expect(record(b).history[0]).toMatchObject({ turnId: 'reject-turn', state: 'terminal' });
        expect(held()).toHaveLength(0);
        return;
      }
      expect(notices).toEqual(queued ? ['deferred', 'rejected'] : ['rejected']);
      if (!queued) expect(accepted).toBe(mode !== 'false');
      if (mode === 'callback') { expect(decisions).toHaveLength(1); expect(decisions[0].allowed).toBe(false); }
      const after = committed(b); note('rejection-final', { accepted, notices, decisions, after, spawns: external.spawn.mock.calls.length });
      expect(b.worker).toBeNull(); expect(after.spawnAttempted).toBe(false);
      expect.soft(after.token, 'a never-spawned queued fork rejection must settle its owned receipt').toBeUndefined();
      expect.soft(after.history[0]).toMatchObject({ turnId: 'reject-turn', payload: { content: 'exact rejected queued input' }, outcome: 'not_started' });
      expect.soft(after.inFlight).toEqual([]);
      if (queued) {
        b.quarantinedActivationTailPromotion = false; b.session.queuedActivationTail = undefined; store.updateSession(b.session); writeConfig(false);
        pool.drainExecutionCapacityQueue(); await microtasks();
        note('rejection-successor', { rejected: committed(b), successor: committed(c!), spawns: external.spawn.mock.calls.length });
        expect.soft(c!.worker, 'the next FIFO waiter must not be blocked by a rejected no-spawn receipt').not.toBeNull();
      }
    });
  }
  it('memory retry keeps the original deadline and stops after manual cancellation', async () => {
    writeConfig(true);
    const ds = make('memory-cancel'); const failed = vi.fn(); const admissions: string[] = [];
    expect(pool.forkWorker(ds, 'retained exact payload', 'memory-cancel-turn', {
      onAdmission: value => admissions.push(value), onDeferredLaunchFailed: failed,
    })).toBe(true);
    const first = committed(ds); expect(first.pending).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(admissions).toEqual(['deferred']); expect(external.spawn).not.toHaveBeenCalled();
    vi.setSystemTime(first.retryNotBefore); pool.drainExecutionCapacityQueue(); await microtasks();
    expect(admissions).toEqual(['deferred', 'deferred']);
    const retried = committed(ds);
    expect(retried.queuedAt).toBe(first.queuedAt);
    expect(retried.pending).toEqual(first.pending);
    expect(retried.retryNotBefore).toBeGreaterThan(first.retryNotBefore);
    expect(failed).not.toHaveBeenCalled();
    ds.session.status = 'closed'; store.updateSession(ds.session); writeConfig(false);
    vi.setSystemTime(retried.retryNotBefore); pool.drainExecutionCapacityQueue(); await microtasks();
    expect(external.spawn).not.toHaveBeenCalled();
    expect(record(ds)).toMatchObject({ phase: 'cancelled', pending: [], inFlight: [] });
    expect(record(ds).history[0]).toMatchObject({ turnId: 'memory-cancel-turn', outcome: 'cancelled', terminalReason: 'session_closed' });
  });

  it('memory retry rejects stale ownership and never requeues an attempted spawn', () => {
    const ds = make('memory-proof');
    const request: CapacityRequest = { id: 'proof-request', kind: 'fork', turnId: 'proof-turn', admittedAt: Date.now(), state: 'prepared', payload: { content: 'unchanged' } };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, request, policy, bootId: 'proof' });
    if (grant.kind !== 'dispatch') throw new Error('expected reservation');
    const receipt = { token: grant.token, ownerEpoch: grant.ownerEpoch, requestId: request.id };
    const initial = committed(ds);
    expect(capacity.deferExecutionCapacityStart(APP, ds.session.sessionId, { ...receipt, ownerEpoch: 'stale' }, Date.now(), 100)).toBe(false);
    expect(committed(ds)).toEqual(initial);
    capacity.markExecutionCapacitySpawn(APP, ds.session.sessionId, grant.token, 1, grant.ownerEpoch);
    const attempted = committed(ds);
    expect(capacity.deferExecutionCapacityStart(APP, ds.session.sessionId, receipt, Date.now(), 100)).toBe(false);
    expect(committed(ds)).toEqual(attempted);
    expect(held()).toHaveLength(1);
  });

  it('queued attempted-start callback fault retains owned receipt and blocks successor', async () => {
    const a = make('holding'), b = make('attempted-queue'), notices: string[] = []; let faults = 0;
    expect(pool.forkWorker(a, 'holding input', { resume: false, turnId: 'hold-turn' })).toBe(true); await start(a, 'hold-turn');
    expect(pool.forkWorker(b, 'exact attempted queued input', { resume: false, turnId: 'attempted-queue-turn' }, {
      onAdmission: value => {
        notices.push(value);
        if (value !== 'accepted') return;
        const w = b.worker as ExternalWorker;
        w.emit('message', { type: 'worker_ipc_ready' });
        expect(record(b).inFlight[0].state).toBe('attempted'); expect(w.initial.sessionContract.version).toBe(2);
        faults++; note('queued-attempted-fault-hit', { beforeFault: committed(b), init: w.initial });
        throw new Error('ordinary-owned-callback-fault-after-native-init');
      },
    })).toBe(true);
    const queued = committed(b); expect(queued.phase).toBe('waiting_for_capacity'); const c = queuedAfter(a, 'after-attempted');
    await terminal(a, 'hold-turn'); pool.drainExecutionCapacityQueue(); await microtasks();
    const after = committed(b); note('queued-attempted-control', { queued, faults, notices, after, waiter: committed(c) });
    expect(faults).toBe(1); expect(notices).toEqual(['deferred', 'accepted']);
    expect(after).toMatchObject({ phase: 'reconciliation_required', spawnAttempted: true });
    expect(after.token).toBeDefined(); expect(after.inFlight[0]).toMatchObject({ turnId: 'attempted-queue-turn', state: 'attempted' });
    expect(after.history).toEqual([]); expect(c.worker).toBeNull(); expect(external.spawn).toHaveBeenCalledTimes(2);
    expect(vi.mocked(logger.error).mock.calls.some(call => String(call).includes('ordinary-owned-callback-fault-after-native-init'))).toBe(true);
  });
  it('queued defer is not rejection: exact reservation stays held until existing replay starts and settles', async () => {
    const a = make('holding'), b = make('deferred'), notices: string[] = [];
    expect(pool.forkWorker(a, 'holding input', { resume: false, turnId: 'hold-turn' })).toBe(true); await start(a, 'hold-turn');
    expect(pool.forkWorker(b, 'exact deferred input', { resume: false, turnId: 'deferred-turn' }, { onAdmission: value => notices.push(value) })).toBe(true);
    expect(notices).toEqual(['deferred']); expect(committed(b).phase).toBe('waiting_for_capacity');
    const lease = acquireDeviceIsolationFreeze({ nonce: 'ordinary-private', inventoryGeneration: 'test-only-no-device-write' });
    if (!lease.ok) throw new Error('fixture in-memory freeze must acquire');
    await terminal(a, 'hold-turn'); pool.drainExecutionCapacityQueue(); await microtasks();
    const deferred = committed(b); note('queued-defer-held-control', { deferred, notices });
    expect(notices).toEqual(['deferred', 'deferred']); expect(deferred.token).toBeDefined(); expect(deferred.spawnAttempted).toBe(false); expect(b.worker).toBeNull();
    expect(deferred.inFlight[0]).toMatchObject({ turnId: 'deferred-turn', state: 'prepared', payload: { content: 'exact deferred input' } });
    expect(releaseDeviceIsolationFreeze(lease.lease)).toBe(true); await microtasks(); expect(b.worker).not.toBeNull();
    await start(b, 'deferred-turn'); await terminal(b, 'deferred-turn'); note('queued-defer-settled-control', { after: committed(b), notices });
    expect(record(b).token).toBeUndefined(); expect(record(b).history[0].turnId).toBe('deferred-turn');
  });
});

describe('a slot taken for an input its CLI gets later, or already has', () => {
  /** A question for a person's stand-in, from a chat the Bot is not in: it is
   * saved with the session before the CLI gets it. */
  function savedFirst(ds: DaemonSession, turnId: string): void {
    ds.session.replyTargets = { ...ds.session.replyTargets, [turnId]: {
      rootMessageId: turnId, updatedAt: new Date().toISOString(), substituteOwnerDelivery: true,
      substituteOwnerPolicy: { personal: true, transport: 'platform', personalBridge: {
        providerChatId: ds.chatId, source: { chatType: 'p2p', messageId: turnId, nativeP2p: true },
      } },
    } };
  }
  /** The same message each time its source delivers it; only when it arrived differs. */
  const arriving = (content: string, second: number) => ({ content, rerouteEnvelope: {
    turnId: `om_${content}`, text: content, userPrompt: content, createdAt: new Date(second * 1000).toISOString() } });
  const port = (ds: DaemonSession) => ds.worker as ExternalWorker;
  const delivered = (ds: DaemonSession) => port(ds).messages
    .filter(message => message.type === 'init' || message.type === 'message')
    .filter(message => message.prompt || message.content).map(message => message.turnId);
  async function accepted(ds: DaemonSession, turnId: string) {
    scoped(port(ds), { type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: ds.session.queuedActivationToken, turnId }); await microtasks();
  }
  /** The write that puts the input into the session before its CLI gets it. */
  const saves = (turnId: string) => (row: DaemonSession['session']) =>
    !!row.queuedActivationTail?.some(entry => entry.turnId === turnId);
  async function exit(ds: DaemonSession) {
    const w = port(ds);
    Object.assign(w, { exitCode: 1, connected: false }); w.emit('exit', 1, null); await microtasks();
  }
  /** A session whose CLI answered its first input, and holds no slot. */
  async function idleSession(label: string) {
    const ds = make(label);
    expect(pool.forkWorker(ds, 'first', { resume: false, turnId: 'om_first' })).toBe(true);
    await start(ds, 'om_first'); await terminal(ds, 'om_first');
    expect(held()).toEqual([]);
    return ds;
  }
  async function othersCanStart() {
    const other = make('other');
    expect(pool.forkWorker(other, 'other', { resume: false, turnId: 'om_other' })).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(other.worker).not.toBeNull();
  }
  let workingDir: string | undefined;
  beforeEach(() => {
    workingDir = undefined;
    external.probe.mockReturnValue('missing');
    pool.initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => workingDir ?? dataDir,
      getActiveCount: () => [...sessions.values()].filter(ds => ds.worker).length,
      onQueuedActivationSubmitted: async ds => pool.promoteQueuedActivationTail(ds),
      closeSession: () => {}, sessionReply: async () => 'om_ordinary_no_transport' });
    pool.resumeExecutionCapacityQueue();
  });

  for (const reports of ['every step', 'acceptance and the end', 'only the end']) {
    it(`gives the slot back after every such input when the CLI reports ${reports}`, async () => {
      const a = await idleSession('saved-first');
      for (const turnId of ['om_second', 'om_third']) {
        savedFirst(a, turnId);
        expect(pool.sendWorkerInput(a, turnId, turnId)).toBe(true);
        expect(record(a).token).toBeDefined();
        if (reports === 'every step') await start(a, turnId, true);
        if (reports !== 'only the end') await accepted(a, turnId);
        await terminal(a, turnId);
        if (reports === 'only the end') {
          expect(record(a).inFlight).toEqual([]);
          await accepted(a, turnId); await terminal(a, undefined);
        }
        expect(held()).toEqual([]);
      }
      expect(delivered(a)).toEqual(['om_first', 'om_second', 'om_third']);
      await othersCanStart();
    });
  }

  it('hands over the next input once the CLI accepted the one before it', async () => {
    const a = await idleSession('accepted');
    for (const turnId of ['om_second', 'om_third']) {
      savedFirst(a, turnId);
      expect(pool.sendWorkerInput(a, turnId, turnId)).toBe(true);
    }
    expect(delivered(a)).toEqual(['om_first', 'om_second']);
    await accepted(a, 'om_second');
    expect(record(a).phase).toBe('executing');
    await vi.advanceTimersByTimeAsync(1000);
    expect(delivered(a)).toEqual(['om_first', 'om_second', 'om_third']);
    await accepted(a, 'om_third'); await terminal(a, 'om_second'); await terminal(a, 'om_third');
    expect(held()).toEqual([]);
  });

  it('replays the input once when the CLI exits before accepting it', async () => {
    const a = await idleSession('exit-early');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    const old = a.worker;
    await exit(a); await vi.advanceTimersByTimeAsync(1000);
    expect(a.worker).not.toBe(old);
    await ready(a);
    expect(delivered(a)).toEqual(['om_second']);
    await start(a, 'om_second', true); await accepted(a, 'om_second'); await terminal(a, 'om_second');
    await vi.advanceTimersByTimeAsync(5000);
    expect(delivered(a)).toEqual(['om_second']); expect(held()).toEqual([]);
  });

  it('does not run an input again once the CLI accepted it, and frees the slot when that CLI exits', async () => {
    const a = await idleSession('exit-late');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    await accepted(a, 'om_second');
    const spawned = external.spawn.mock.calls.length;
    await exit(a); await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length).toBe(spawned); expect(held()).toEqual([]);
    await othersCanStart();
  });

  it('gives the slot back when the input cannot be saved, and takes it when it comes again', async () => {
    const a = await idleSession('save-fails');
    savedFirst(a, 'om_second');
    external.failWrite = saves('om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(false);
    expect(held()).toEqual([]); expect(delivered(a)).toEqual(['om_first']);
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    await start(a, 'om_second', true); await accepted(a, 'om_second'); await terminal(a, 'om_second');
    expect(delivered(a)).toEqual(['om_first', 'om_second']); expect(held()).toEqual([]);
  });

  for (const again of ['later', 'at once']) {
    it(`gives the slot back even when that cannot be saved at first, and takes the input when it comes again ${again}`, async () => {
      const a = await idleSession('give-back-fails');
      savedFirst(a, 'om_second');
      external.failWrite = row => { external.down = saves('om_second')(row); return external.down; };
      expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(false);
      expect(held()).toHaveLength(1);
      external.down = false;
      if (again === 'later') { await vi.advanceTimersByTimeAsync(1000); expect(held()).toEqual([]); }
      expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
      await start(a, 'om_second', true); await accepted(a, 'om_second'); await terminal(a, 'om_second');
      expect(delivered(a)).toEqual(['om_first', 'om_second']); expect(held()).toEqual([]);
    });
  }

  it('takes an input that could not be saved when it comes again while the CLI is still busy', async () => {
    const a = await idleSession('busy-again');
    savedFirst(a, 'om_second'); savedFirst(a, 'om_third');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    await accepted(a, 'om_second'); await start(a, 'om_second', true);
    external.failWrite = saves('om_third');
    expect(pool.sendWorkerInput(a, arriving('third', 1), 'om_third')).toBe(false);
    expect(pool.sendWorkerInput(a, arriving('third', 2), 'om_third')).toBe(true);
    await terminal(a, 'om_second'); await vi.advanceTimersByTimeAsync(1000);
    await start(a, 'om_third', true); await accepted(a, 'om_third'); await terminal(a, 'om_third');
    expect(delivered(a)).toEqual(['om_first', 'om_second', 'om_third']); expect(held()).toEqual([]);
    // It has run by now, so coming a third time it is a repeat.
    pool.sendWorkerInput(a, arriving('third', 2), 'om_third'); await vi.advanceTimersByTimeAsync(1000);
    expect(delivered(a)).toEqual(['om_first', 'om_second', 'om_third']);
  });

  it('an input that could not be saved and then has to wait is sent once, when its turn comes', async () => {
    const a = await idleSession('waits-again');
    external.failWrite = saves('om_second');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, arriving('second', 1), 'om_second')).toBe(false);
    const b = make('busy');
    expect(pool.forkWorker(b, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(b, 'om_busy');
    expect(pool.sendWorkerInput(a, arriving('second', 2), 'om_second')).toBe(true);
    await terminal(b, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await accepted(a, 'om_second'); await terminal(a, 'om_second');
    expect(port(a).messages.filter(message => message.type === 'message').map(message => message.content)).toEqual(['second']);
    expect(held()).toEqual([]);
  });

  it('a saved input runs in its slot even when its caller failed right after saving it', async () => {
    const a = await idleSession('caller-fails');
    savedFirst(a, 'om_second');
    external.failCapacityWrite = 2;
    try { pool.sendWorkerInput(a, 'second', 'om_second', { onDeferred: () => { throw new Error('caller failed'); } }); } catch { /* the caller's own */ }
    expect(external.failCapacityWrite).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(delivered(a)).toEqual(['om_first', 'om_second']); expect(held()).toHaveLength(1);
    await accepted(a, 'om_second'); await terminal(a, 'om_second');
    expect(held()).toEqual([]);
  });

  it.each(['the cancelled compaction retry', 'the Codex App dispatch'])('gives the slot back when %s cannot be saved', async what => {
    if (what === 'the Codex App dispatch') getBot(APP).config.cliId = 'codex-app';
    const a = await idleSession('not-sent');
    if (what === 'the cancelled compaction retry') {
      a.session.idleAutoCompact = { enabled: true, retry: { stretch: 900_000, at: 1e12, attempts: 1 } } as DaemonSession['session']['idleAutoCompact'];
    }
    external.failWrite = () => true;
    let sent: boolean | undefined;
    try { sent = pool.sendWorkerInput(a, 'second', 'om_second'); } catch { sent = false; }
    expect(sent).toBe(false); expect(external.failWrite).toBeUndefined();
    expect(held()).toEqual([]);
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    await start(a, 'om_second', true); await terminal(a, 'om_second');
    expect(delivered(a)).toEqual(['om_first', 'om_second']); expect(held()).toEqual([]);
  });

  it('sends a saved input once writes work again', async () => {
    const a = await idleSession('outage');
    savedFirst(a, 'om_second');
    external.failWrite = row => { external.down = saves('om_second')(row); return false; };
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    external.failWrite = undefined;
    await vi.advanceTimersByTimeAsync(5000);
    expect(delivered(a)).toEqual(['om_first']);
    external.down = false;
    await vi.advanceTimersByTimeAsync(1000);
    await start(a, 'om_second', true); await accepted(a, 'om_second'); await terminal(a, 'om_second');
    await vi.advanceTimersByTimeAsync(5000);
    expect(delivered(a)).toEqual(['om_first', 'om_second']); expect(held()).toEqual([]);
  });

  it('sends the input only once its worker is on record, so that its end frees the slot', async () => {
    const a = await idleSession('record-fails');
    savedFirst(a, 'om_second');
    external.failCapacityWrite = 2;
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    expect(external.failCapacityWrite).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    await start(a, 'om_second', true); await accepted(a, 'om_second'); await terminal(a, 'om_second');
    expect(delivered(a)).toEqual(['om_first', 'om_second']); expect(held()).toEqual([]);
  });

  it.each<[string, string, (row: ReturnType<typeof record>) => void]>([
    ['holds another input', 'om_other', () => {}],
    ['may still belong to a lost CLI', 'om_second', row => { row.phase = 'reconciliation_required'; }],
    ['belongs to another daemon', 'om_second', row => { row.ownerEpoch = 'another'; }],
  ])('does not hand a slot to the CLI of a saved input when it %s', async (_why, turnId, change) => {
    const a = await idleSession('not-its-slot');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    const { ownerEpoch } = record(a);
    store.mutateExecutionCapacity(APP, rows => { change(rows.records[a.session.sessionId]!); });
    const before = record(a);
    capacity.bindExecutionCapacitySavedInput(APP, a.session.sessionId, turnId, undefined, 99, { pid: 1, ownerEpoch });
    expect(record(a)).toEqual(before);
  });

  for (const write of ['its reply target', 'the input']) {
    it(`a waiting input whose ${write} cannot be saved leaves the CLI its slot and its running input`, async () => {
      const a = make('busy'); const b = make('waits');
      expect(pool.forkWorker(a, 'first', { resume: false, turnId: 'om_first' })).toBe(true);
      await start(a, 'om_first');
      for (const turnId of ['om_ask', 'om_lost', 'om_next']) {
        savedFirst(b, turnId);
        expect(pool.forkWorker(b, turnId, { resume: true, turnId })).toBe(true);
      }
      await terminal(a, 'om_first'); await vi.advanceTimersByTimeAsync(1000);
      await ready(b);
      if (write === 'the input') for (const input of record(b).pending) expect(input.replyContext).toBeDefined();
      external.failWrite = write === 'the input' ? saves('om_lost') : row => !!row.turnReplyContexts?.om_lost;
      await vi.advanceTimersByTimeAsync(5000);
      expect(external.failWrite).toBeUndefined();
      await accepted(b, 'om_ask');
      await start(b, 'om_ask', true); await terminal(b, 'om_ask');
      await vi.advanceTimersByTimeAsync(5000);
      expect(delivered(b)).toEqual(['om_ask', 'om_next']);
      await accepted(b, 'om_next'); await terminal(b, 'om_next');
      expect(held()).toEqual([]);
      await othersCanStart();
    });
  }

  for (const running of [false, true]) {
    it(`a waiting input an idle CLI cannot get ${running ? 'keeps the slot for the one it is running' : 'gives the slot back'}`, async () => {
      const b = await idleSession('idle'); const a = make('busy');
      expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
      await start(a, 'om_busy');
      for (const turnId of running ? ['om_ask', 'om_lost'] : ['om_lost']) {
        savedFirst(b, turnId);
        expect(pool.sendWorkerInput(b, turnId, turnId)).toBe(true);
      }
      external.failWrite = saves('om_lost');
      await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
      if (running) {
        await accepted(b, 'om_ask'); await vi.advanceTimersByTimeAsync(1000);
        expect(held()).toHaveLength(1);
        await terminal(b, 'om_ask');
      }
      expect(external.failWrite).toBeUndefined();
      expect(delivered(b)).toEqual(running ? ['om_first', 'om_ask'] : ['om_first']); expect(held()).toEqual([]);
      // Nobody is waiting for the answer to a queued input: the session shows it was dropped.
      if (!running) expect(b.session.executionCapacity).toMatchObject({ phase: 'rejected', reason: expect.any(String) });
      await othersCanStart();
    });
  }

  it('a waiting input that an outage kept from its CLI gives the slot back once writes work again', async () => {
    const b = await idleSession('idle'); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    savedFirst(b, 'om_lost');
    expect(pool.sendWorkerInput(b, 'lost', 'om_lost')).toBe(true);
    external.failWrite = row => { external.down = saves('om_lost')(row); return external.down; };
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    expect(external.down).toBe(true); expect(held()).toHaveLength(1);
    external.down = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(delivered(b)).toEqual(['om_first']); expect(held()).toEqual([]);
    await othersCanStart();
  });

  it('a waiting input that cannot be saved does not lock a CLI that was started without one', async () => {
    external.probe.mockReturnValue('exists');
    const a = make('busy'); const b = make('starting', true);
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.forkWorker(b, '', true)).toBe(true);
    for (const turnId of ['om_lost', 'om_next']) {
      savedFirst(b, turnId);
      expect(pool.forkWorker(b, turnId, { resume: true, turnId })).toBe(true);
    }
    external.failWrite = saves('om_lost');
    await terminal(a, 'om_busy'); await microtasks();
    await ready(b); await vi.advanceTimersByTimeAsync(5000);
    expect(external.failWrite).toBeUndefined();
    expect(delivered(b)).toEqual(['om_next']);
    await accepted(b, 'om_next'); await terminal(b, 'om_next');
    expect(held()).toEqual([]);
    await othersCanStart();
  });

  it('an input that cannot be saved does not take the slot from a CLI whose background work goes on', async () => {
    const a = make('background');
    expect(pool.forkWorker(a, 'first', { resume: false, turnId: 'om_first' })).toBe(true);
    await start(a, 'om_first');
    scoped(port(a), { type: 'turn_terminal', sessionId: a.session.sessionId, turnId: 'om_first', status: 'completed', backgroundTasks: 1 });
    await microtasks();
    savedFirst(a, 'om_lost');
    external.failWrite = saves('om_lost');
    expect(pool.sendWorkerInput(a, 'lost', 'om_lost')).toBe(false);
    expect(held()).toHaveLength(1);
    await terminal(a, undefined); await vi.advanceTimersByTimeAsync(10_000);
    expect(held()).toEqual([]);
  });

  it('does not take back an input that was handed over', async () => {
    const a = make('handed-over');
    expect(pool.forkWorker(a, 'ask', { resume: false, turnId: 'om_ask' })).toBe(true);
    const before = record(a);
    expect(before.inFlight.map(input => input.state)).toEqual(['attempted']);
    expect(capacity.rollbackExecutionCapacityPreparedInput(APP, a.session.sessionId, before.token!, before.inFlight[0].id, 'test', before.ownerEpoch)).toBe(false);
    expect(record(a)).toEqual(before);
  });

  it('a waiting start that breaks off once its process may exist waits for proof that it does not', async () => {
    const a = make('busy'); const b = make('launching');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.forkWorker(b, 'ask', { resume: false, turnId: 'om_ask' })).toBe(true);
    external.spawn.mockImplementationOnce(() => { external.failWrite = () => true; return fakeWorker(); });
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    expect(external.failWrite).toBeUndefined();
    expect(record(b)).toMatchObject({ phase: 'reconciliation_required', inFlight: [{ turnId: 'om_ask', state: 'prepared' }] });
    expect(held()).toHaveLength(1);
  });

  for (const [order, trouble] of [['start,start,ask'], ['start,ask,start'], ['ask,start,ask2'],
    ['start,ask,start', 'the ledger'], ['start,ask,start', 'the caller']]) {
    it(`a waiting start with nothing to say leaves the running CLI alone (${order}${trouble ? `, ${trouble} fails` : ''})`, async () => {
      external.probe.mockReturnValue('exists');
      const a = make('busy'); const b = make('woken', true);
      expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
      await start(a, 'om_busy');
      const admissions: string[] = [];
      for (const step of order.split(',')) {
        expect(step === 'start' ? pool.forkWorker(b, '', true, { onAdmission: value => {
          admissions.push(value);
          if (trouble === 'the caller' && value === 'accepted' && admissions.filter(seen => seen === value).length === 2) throw new Error('caller failed');
        } }) : pool.forkWorker(b, step, { resume: true, turnId: step })).toBe(true);
      }
      if (trouble === 'the ledger') {
        external.failCapacityChange = rows => rows.records[b.session.sessionId].history.some((input: CapacityRequest) => input.outcome === 'not_started' || input.outcome === 'superseded');
      }
      await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
      const cli = await ready(b);
      await vi.advanceTimersByTimeAsync(5000);
      const asks = order.split(',').filter(step => step !== 'start');
      expect(external.failCapacityChange).toBeUndefined();
      expect(b.worker).toBe(cli); expect(delivered(b)).toEqual(asks);
      expect(admissions.filter(value => value !== 'deferred')).toEqual(order.split(',').filter(step => step === 'start').map(() => 'accepted'));
      for (const turnId of asks) { await start(b, turnId, true); await terminal(b, turnId); }
      expect(held()).toEqual([]);
      await othersCanStart();
    });
  }

  it('a waiting input whose CLI hung up while it was being sent keeps the slot until that CLI is gone', async () => {
    const b = await idleSession('breaks-off'); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.sendWorkerInput(b, 'ask', 'om_ask')).toBe(true);
    const cli = port(b);
    external.failCapacityChange = rows => {
      if (rows.records[b.session.sessionId].inFlight.some((input: CapacityRequest) => input.state === 'attempted')) cli.connected = false;
      return false;
    };
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    expect(record(b)).toMatchObject({ phase: 'reconciliation_required', inFlight: [{ turnId: 'om_ask', state: 'attempted' }] });
    await exit(b); await vi.advanceTimersByTimeAsync(120_000);
    expect(held()).toEqual([]);
    await othersCanStart();
  });

  it('a waiting input its CLI got is not undone by a caller that fails on the news', async () => {
    const a = make('busy'); const b = make('waits');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.forkWorker(b, 'ask', { resume: false, turnId: 'om_ask' })).toBe(true);
    expect(pool.forkWorker(b, 'next', { resume: true, turnId: 'om_next' }, {
      onAdmission: value => { if (value === 'accepted') throw new Error('caller failed'); } })).toBe(true);
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await start(b, 'om_ask'); await terminal(b, 'om_ask'); await vi.advanceTimersByTimeAsync(1000);
    expect(delivered(b)).toEqual(['om_ask', 'om_next']); expect(record(b).phase).toBe('executing');
    await start(b, 'om_next', true); await terminal(b, 'om_next');
    expect(held()).toEqual([]);
  });

  it('a waiting start that cannot be looked at is refused, and the running CLI keeps its slot', async () => {
    external.probe.mockReturnValue('exists');
    const a = make('busy'); const b = make('woken', true);
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    const admissions: string[] = [];
    savedFirst(b, 'om_start');
    expect(pool.forkWorker(b, 'ask', { resume: true, turnId: 'om_ask' })).toBe(true);
    expect(pool.forkWorker(b, '', { resume: true, turnId: 'om_start' }, { onAdmission: value => admissions.push(value) })).toBe(true);
    external.failWrite = row => !!row.turnReplyContexts?.om_start;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await start(b, 'om_ask'); await vi.advanceTimersByTimeAsync(5000);
    expect(external.failWrite).toBeUndefined();
    expect(admissions).toEqual(['deferred', 'rejected']); expect(held()).toHaveLength(1);
    await terminal(b, 'om_ask');
    expect(held()).toEqual([]);
    await othersCanStart();
  });

  for (const conversation of ['a CLI conversation', 'a Codex App conversation']) {
    it(`${conversation} continued while every slot is taken gets its own CLI once one is free`, async () => {
      const b = await idleSession('continues'); const a = make('busy');
      const before = b.worker;
      expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
      await start(a, 'om_busy');
      const target = '11111111-2222-4333-8444-555555555555';
      const deps = { activeSessions: sessions, getActiveCount: () => sessions.size, lastRepoScan: new Map(),
        sessionReply: async () => 'om_reply' } as unknown as Parameters<typeof startResumeImportSession>[2];
      const run = conversation === 'a CLI conversation'
        ? startResumeImportSession({ cliId: 'codex', cliSessionId: target, cwd: dataDir, title: 'Earlier', lastActivityAt: 1 } as never, b, deps, APP)
        : startCodexAppThreadSession({ threadId: target, cwd: dataDir, name: 'Earlier', preview: 'x' } as never, b, deps, APP);
      await vi.advanceTimersByTimeAsync(10); await run;
      expect(b.worker).toBe(before);
      await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
      expect(b.worker).not.toBe(before); expect(b.session.cliSessionId).toBe(target);
    });
  }

  it('two waiting switches start one CLI between them', async () => {
    const b = await idleSession('switches'); const a = make('busy');
    const before = b.worker;
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    const admissions: string[] = [];
    for (let i = 0; i < 2; i++) expect(pool.forkWorker(b, '', true, { onAdmission: value => admissions.push(value) })).toBe(true);
    const started = external.spawn.mock.calls.length;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b); await vi.advanceTimersByTimeAsync(5000);
    expect(b.worker).not.toBe(before); expect(external.spawn.mock.calls.length - started).toBe(1);
    expect(admissions.filter(value => value !== 'deferred')).toEqual(['accepted', 'accepted']);
  });

  it('a waiting switch that is refused leaves the running CLI its slot and the question it is on', async () => {
    const b = await idleSession('switch-refused'); const a = make('busy');
    const cli = b.worker;
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    const admissions: string[] = [];
    expect(pool.sendWorkerInput(b, 'ask', 'om_ask')).toBe(true);
    expect(pool.forkWorker(b, '', true, { onAdmission: value => admissions.push(value) })).toBe(true);
    workingDir = `${dataDir}/gone`;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    expect(admissions).toEqual(['deferred', 'rejected']); expect(b.worker).toBe(cli);
    expect(delivered(b)).toEqual(['om_first', 'om_ask']); expect(held()).toHaveLength(1);
    await start(b, 'om_ask', true); await terminal(b, 'om_ask');
    expect(held()).toEqual([]);
    workingDir = undefined;
    await othersCanStart();
  });

  it('a waiting adoption attaches to its pane even when the session already has a worker', async () => {
    getBot(APP).config.apiOnly = false;
    const a = make('busy'); const b = make('adopted', true);
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    for (const pane of ['first', 'second']) {
      b.adoptedFrom = { source: 'tmux', cliId: 'codex', tmuxTarget: `test:${pane}`, cwd: dataDir, sessionId: `native-${pane}` } as DaemonSession['adoptedFrom'];
      b.session.adoptedFrom = b.adoptedFrom; store.updateSession(b.session);
      expect(pool.forkAdoptWorker(b)).toBe('accepted');
    }
    expect(b.worker).toBeNull();
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    const attached = b.worker;
    expect(attached).not.toBeNull();
    await ready(b); await vi.advanceTimersByTimeAsync(1000);
    expect(b.worker).not.toBe(attached);
  });

  it('a legacy queued empty start without a generation still replaces the original CLI', async () => {
    const b = await idleSession('legacy-switch'); const a = make('busy');
    const before = b.worker;
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    const admissions: string[] = [];
    expect(pool.forkWorker(b, '', false, { onAdmission: value => admissions.push(value) })).toBe(true);
    store.mutateExecutionCapacity(APP, rows => {
      const request = rows.records[b.session.sessionId].pending.at(-1);
      expect(request?.payload.content).toBe('');
      expect(request?.replacesGeneration).toBeDefined();
      delete request!.replacesGeneration;
    });
    const started = external.spawn.mock.calls.length;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    expect(external.spawn.mock.calls.length - started).toBe(1);
    expect(b.worker).not.toBe(before);
    await ready(b);
    expect(admissions).toEqual(['deferred', 'accepted']);
  });

  it('a queued empty start from before coalescing markers still executes', async () => {
    const b = make('previous-version-start', true); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.forkWorker(b, 'ask', { resume: true, turnId: 'om_ask' })).toBe(true);
    expect(pool.forkWorker(b, '', { resume: true, turnId: 'om_switch' })).toBe(true);
    store.mutateExecutionCapacity(APP, rows => {
      const request = rows.records[b.session.sessionId].pending.find(input => input.turnId === 'om_switch');
      expect(request?.replacesGeneration).toBeDefined();
      delete request!.coalesceEmptyStart;
    });
    const started = external.spawn.mock.calls.length;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b);
    const first = b.worker;
    await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length - started).toBe(2);
    expect(b.worker).not.toBe(first);
  });

  it('does not coalesce different queued remote lifecycle intents', async () => {
    const b = await idleSession('remote-intents'); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    const admissions: string[] = [];
    expect(pool.forkWorker(b, '', { resume: true, turnId: 'om_orphan' }, {
      remoteResumeMode: 'orphan-reconcile', onAdmission: value => admissions.push(`orphan:${value}`),
    })).toBe(true);
    expect(pool.forkWorker(b, '', { resume: true, turnId: 'om_reattach' }, {
      remoteResumeMode: 'reattach', onAdmission: value => admissions.push(`reattach:${value}`),
    })).toBe(true);
    const started = external.spawn.mock.calls.length;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b); await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length - started).toBe(2);
    expect(b.initConfig?.remoteResumeMode).toBe('reattach');
    expect(admissions.filter(value => value.endsWith(':accepted'))).toEqual(['orphan:accepted', 'reattach:accepted']);
  });

  it('does not coalesce an ordinary start into a following remote lifecycle start', async () => {
    const b = await idleSession('ordinary-then-remote'); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.forkWorker(b, '', true)).toBe(true);
    expect(pool.forkWorker(b, '', { resume: true, turnId: 'om_orphan' }, {
      remoteResumeMode: 'orphan-reconcile',
    })).toBe(true);
    const started = external.spawn.mock.calls.length;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b); await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length - started).toBe(2);
    expect(b.initConfig?.remoteResumeMode).toBe('orphan-reconcile');
  });

  it('keeps a queued remote lifecycle intent after its in-memory waiter is lost', async () => {
    const b = await idleSession('remote-persisted'); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.forkWorker(b, '', { resume: true, turnId: 'om_orphan' }, {
      remoteResumeMode: 'orphan-reconcile',
    })).toBe(true);
    // Reinitialization models the callback-bearing waiter map being lost while
    // the durable capacity request survives.
    pool.initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => workingDir ?? dataDir,
      getActiveCount: () => [...sessions.values()].filter(ds => ds.worker).length,
      onQueuedActivationSubmitted: async ds => pool.promoteQueuedActivationTail(ds),
      closeSession: () => {}, sessionReply: async () => 'om_ordinary_no_transport' });
    pool.resumeExecutionCapacityQueue();
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b);
    expect(b.initConfig?.remoteResumeMode).toBe('orphan-reconcile');
  });

  it('does not coalesce ordinary empty starts with opposite resume directions', async () => {
    const b = await idleSession('resume-directions'); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    const admissions: string[] = [];
    expect(pool.forkWorker(b, '', false, { onAdmission: value => admissions.push(value) })).toBe(true);
    expect(pool.forkWorker(b, '', true, { onAdmission: value => admissions.push(value) })).toBe(true);
    const started = external.spawn.mock.calls.length;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b); await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length - started).toBe(2);
    expect(b.initConfig?.resume).toBe(true);
    expect(admissions.filter(value => value === 'accepted')).toHaveLength(2);
  });

  it('does not coalesce distinct ordinary restart attempts', async () => {
    const b = await idleSession('restart-attempts'); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.forkWorker(b, '', { resume: true, restartAttemptId: 'restart-one' })).toBe(true);
    expect(pool.forkWorker(b, '', { resume: true, restartAttemptId: 'restart-two' })).toBe(true);
    const started = external.spawn.mock.calls.length;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b); await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length - started).toBe(2);
    expect(b.initConfig?.restartAttemptId).toBe('restart-two');
  });

  it('does not redeliver an already accepted coalesced start', async () => {
    const b = make('coalesced-redelivery', true); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.forkWorker(b, 'ask', { resume: true, turnId: 'om_ask' })).toBe(true);
    const admissions: string[] = [];
    expect(pool.forkWorker(b, '', { resume: true, turnId: 'om_switch' }, {
      onAdmission: value => admissions.push(value),
    })).toBe(true);
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b); await vi.advanceTimersByTimeAsync(5000);
    await start(b, 'om_ask', true); await terminal(b, 'om_ask'); await vi.advanceTimersByTimeAsync(1000);
    const before = b.worker;
    const started = external.spawn.mock.calls.length;
    expect(pool.forkWorker(b, '', { resume: true, turnId: 'om_switch' }, {
      onAdmission: value => admissions.push(`redelivery:${value}`),
    })).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(external.spawn.mock.calls.length - started).toBe(0);
    expect(b.worker).toBe(before);
    expect(record(b).history.find(request => request.turnId === 'om_switch')).toMatchObject({
      state: 'terminal', outcome: 'superseded',
    });
    expect(held()).toEqual([]);
    await othersCanStart();
  });

  it('records raw reconcile ACK from production prompt_ready before a worker exit', async () => {
    const a = await idleSession('raw-production-ack');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    scoped(port(a), { type: 'turn_input_committed', turnId: 'om_second' }); await microtasks();
    scoped(port(a), { type: 'turn_execution_started', turnId: 'om_second' }); await microtasks();
    scoped(port(a), { type: 'native_input_consumed', turnId: 'om_second' }); await microtasks();
    expect(readPersistedExecutionContract(a, 'om_second').phase).toBe('accepted');
    store.mutateExecutionCapacity(APP, rows => {
      const request = rows.records[a.session.sessionId].inFlight.find(input => input.turnId === 'om_second');
      if (request) request.state = 'prepared';
    });
    a.pendingRawInput = '/clear'; a.pendingRawTurnId = 'om_second';
    scoped(port(a), { type: 'prompt_ready' }); await microtasks();
    const started = external.spawn.mock.calls.length;
    await exit(a); await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length - started).toBe(0);
    expect(held()).toEqual([]);
    await othersCanStart();
  });

  it('records Codex settlement ACK from production final_output before a worker exit', async () => {
    const a = await idleSession('codex-settlement-production-ack');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    a.session.codexAppGenerationCommits = [{ generation: 'gen-capacity', committedThrough: 1 }];
    a.session.codexAppDispatchLedger = [];
    store.updateSession(a.session);
    scoped(port(a), { type: 'final_output', sessionId: a.session.sessionId, turnId: 'om_second',
      content: '', lastUuid: 'uuid-second', suppressDelivery: true,
      codexAppSettlement: { requestId: 'req-second', generation: 'gen-capacity', seq: 1, dispatchId: 'dispatch-second' } });
    await microtasks();
    const started = external.spawn.mock.calls.length;
    await exit(a); await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length - started).toBe(0);
    expect(held()).toEqual([]);
    await othersCanStart();
  });

  it('rolls back the activation journal and capacity acceptance in the same ACK transaction', async () => {
    const a = await idleSession('atomic-ack');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    store.__testOnly_setBeforeExecutionCapacityCommit(() => { throw new Error('injected ACK commit failure'); });
    const accepted = await pool.handleQueuedActivationSubmittedAck({
      ds: a, msg: { sessionId: a.session.sessionId, activationToken: a.session.queuedActivationToken! }, tag: 'atomic-ack-probe',
      ownsLifecycleMutation: () => true, workerGeneration: a.workerGeneration ?? 0,
      updateSession: session => store.updateSession(session),
      onQueuedActivationSubmitted: async ds => pool.promoteQueuedActivationTail(ds),
    });
    expect(accepted).toBe(false);
    store.__testOnly_setBeforeExecutionCapacityCommit(undefined);
    expect(store.readSessionRowFromDisk(a.session.sessionId, APP)?.queuedActivationPending).toBe(true);
    expect(record(a).inFlight).toMatchObject([{ turnId: 'om_second', state: 'prepared' }]);
    pool.initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => workingDir ?? dataDir,
      getActiveCount: () => [...sessions.values()].filter(ds => ds.worker).length,
      onQueuedActivationSubmitted: async ds => pool.promoteQueuedActivationTail(ds),
      closeSession: () => {}, sessionReply: async () => 'om_ordinary_no_transport' });
    pool.resumeExecutionCapacityQueue();
    expect(store.readSessionRowFromDisk(a.session.sessionId, APP)?.queuedActivationPending).toBe(true);
    expect(record(a).inFlight).toMatchObject([{ turnId: 'om_second', state: 'prepared' }]);
  });

  it('rejects a stale epoch ACK without clearing the journal before exact recovery', async () => {
    const a = await idleSession('stale-epoch-ack');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    const old = capacity.executionCapacityRecoveryReceipt(record(a), store.getOwnedSession(a.session.sessionId));
    const fresh = capacity.beginExecutionCapacityRecovery(APP, a.session.sessionId, old, pool.getDaemonBootId())!;
    const onAcceptedInput = vi.fn();
    const accepted = await pool.handleQueuedActivationSubmittedAck({
      ds: a, msg: { sessionId: a.session.sessionId, activationToken: a.session.queuedActivationToken! }, tag: 'stale-epoch-probe',
      ownsLifecycleMutation: () => true, workerGeneration: a.workerGeneration ?? 0,
      updateSession: session => store.updateSession(session), onAcceptedInput,
      onQueuedActivationSubmitted: async ds => pool.promoteQueuedActivationTail(ds),
    });
    expect(accepted).toBe(false);
    expect(onAcceptedInput).not.toHaveBeenCalled();
    store.updateSession(a.session);
    expect(store.readSessionRowFromDisk(a.session.sessionId, APP)?.queuedActivationPending).toBe(true);
    expect(record(a).inFlight).toMatchObject([{ turnId: 'om_second', state: 'prepared' }]);
    capacity.reconcileExecutionCapacity(APP, a.session.sessionId, 'absent', pool.getDaemonBootId(), undefined,
      { receipt: fresh, kind: 'backing_absent' });
    expect(record(a).pending.map(request => request.turnId)).toContain('om_second');
    expect(store.readSessionRowFromDisk(a.session.sessionId, APP)?.queuedActivationPending).toBe(true);
  });

  for (const mismatch of ['generation', 'dispatchAttempt'] as const) {
    it(`rejects an ACK whose ${mismatch} does not match the capacity input`, async () => {
      const a = await idleSession(`mismatch-${mismatch}`);
      savedFirst(a, 'om_second');
      expect(pool.sendWorkerInput(a, 'second', 'om_second', { dispatchAttempt: 1 })).toBe(true);
      if (mismatch === 'dispatchAttempt') {
        a.session.queuedActivationDispatchAttempt = 2;
        store.updateSession(a.session);
      }
      const onAcceptedInput = vi.fn();
      const accepted = await pool.handleQueuedActivationSubmittedAck({
        ds: a, msg: { sessionId: a.session.sessionId, activationToken: a.session.queuedActivationToken! }, tag: 'mismatch-probe',
        ownsLifecycleMutation: () => true,
        workerGeneration: mismatch === 'generation' ? (a.workerGeneration ?? 0) + 1 : a.workerGeneration ?? 0,
        updateSession: session => store.updateSession(session), onAcceptedInput,
        onQueuedActivationSubmitted: async ds => pool.promoteQueuedActivationTail(ds),
      });
      expect(accepted).toBe(false);
      expect(onAcceptedInput).not.toHaveBeenCalled();
      expect(store.readSessionRowFromDisk(a.session.sessionId, APP)?.queuedActivationPending).toBe(true);
      expect(record(a).inFlight).toMatchObject([{ turnId: 'om_second', state: 'prepared' }]);
    });
  }

  it('keeps terminal background evidence when a late ACK is only an idempotent cleanup', async () => {
    const a = await idleSession('late-ack-background');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    scoped(port(a), { type: 'turn_terminal', sessionId: a.session.sessionId, turnId: 'om_second',
      status: 'completed', backgroundTasks: 1 });
    await microtasks();
    await accepted(a, 'om_second');
    expect(a.session.queuedActivationPending).toBeUndefined();
    expect(store.readSessionRowFromDisk(a.session.sessionId, APP)?.queuedActivationPending).toBeUndefined();
    expect(record(a).backgroundTasks).toBe(1);
    expect(record(a).history.find(request => request.turnId === 'om_second')?.state).toBe('terminal');
  });

  it('persists the Session ACK even when the capacity projection does not change', async () => {
    const a = await idleSession('projection-unchanged-ack');
    savedFirst(a, 'om_second');
    expect(pool.sendWorkerInput(a, 'second', 'om_second')).toBe(true);
    await accepted(a, 'om_second');
    savedFirst(a, 'om_third');
    expect(pool.sendWorkerInput(a, 'third', 'om_third')).toBe(true);
    const before = JSON.stringify(a.session.executionCapacity);
    await accepted(a, 'om_third');
    expect(JSON.stringify(a.session.executionCapacity)).toBe(before);
    expect(a.session.queuedActivationPending).toBeUndefined();
    expect(store.readSessionRowFromDisk(a.session.sessionId, APP)?.queuedActivationPending).toBeUndefined();
    expect(record(a).inFlight.find(request => request.turnId === 'om_third')?.state).toBe('submitted');
  });

  it('executes a queued Codex App import after a reattach', async () => {
    const b = await idleSession('reattach-then-import'); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    expect(pool.forkWorker(b, '', { resume: true, turnId: 'om_reattach' }, { reattachLiveBackend: true })).toBe(true);
    const target = '11111111-2222-4333-8444-555555555555';
    const deps = { activeSessions: sessions, getActiveCount: () => sessions.size, lastRepoScan: new Map(),
      sessionReply: async () => 'om_reply' } as unknown as Parameters<typeof startCodexAppThreadSession>[2];
    const run = startCodexAppThreadSession({ threadId: target, cwd: dataDir, name: 'Imported', preview: 'x' } as never, b, deps, APP);
    await vi.advanceTimersByTimeAsync(10); await run;
    const started = external.spawn.mock.calls.length;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b); await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length - started).toBe(2);
    expect(b.initConfig?.cliSessionId).toBe(target);
  });

  it('executes two different queued Codex App imports', async () => {
    const b = await idleSession('two-imports'); const a = make('busy');
    expect(pool.forkWorker(a, 'busy', { resume: false, turnId: 'om_busy' })).toBe(true);
    await start(a, 'om_busy');
    const deps = { activeSessions: sessions, getActiveCount: () => sessions.size, lastRepoScan: new Map(),
      sessionReply: async () => 'om_reply' } as unknown as Parameters<typeof startCodexAppThreadSession>[2];
    const targets = ['11111111-2222-4333-8444-555555555555', '66666666-7777-4333-8444-888888888888'];
    for (const threadId of targets) {
      const run = startCodexAppThreadSession({ threadId, cwd: dataDir, name: `Import ${threadId}`, preview: 'x' } as never, b, deps, APP);
      await vi.advanceTimersByTimeAsync(10); await run;
    }
    const started = external.spawn.mock.calls.length;
    await terminal(a, 'om_busy'); await vi.advanceTimersByTimeAsync(1000);
    await ready(b); await vi.advanceTimersByTimeAsync(5000);
    expect(external.spawn.mock.calls.length - started).toBe(2);
    expect(b.initConfig?.cliSessionId).toBe(targets[1]);
  });

  it('preserves detached background when a synchronous spawn never creates a worker', async () => {
    const a = make('unspawned-background');
    expect(pool.forkWorker(a, 'first', { resume: false, turnId: 'om_first' })).toBe(true);
    await start(a, 'om_first');
    scoped(port(a), { type: 'screen_update', turnId: 'om_first', content: 'idle', status: 'idle', backgroundTasks: 1 });
    await microtasks();
    capacity.settleExecutionCapacityTurnWithOutcome(APP, a.session.sessionId, 'om_first', a.workerGeneration!, undefined,
      record(a).ownerEpoch, { status: 'completed', deliveredFinal: { messageId: 'om_final' }, backgroundTasks: 1, releaseOnDeliveredFinal: true });
    const input: CapacityRequest = { id: 'unspawned', kind: 'fork', payload: { content: '' }, turnId: 'om_unspawned', state: 'prepared', admittedAt: Date.now(), resume: true };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: a.session.sessionId, request: input, policy, bootId: pool.getDaemonBootId() });
    if (grant.kind !== 'dispatch') throw new Error('fixture must reserve the replacement');
    capacity.markExecutionCapacitySpawn(APP, a.session.sessionId, grant.token, 2, grant.ownerEpoch);
    expect(capacity.rollbackExecutionCapacityUnspawnedStart({ botId: APP, sessionId: a.session.sessionId,
      token: grant.token, ownerEpoch: grant.ownerEpoch, bootId: pool.getDaemonBootId(), reason: 'fixture_spawn_never_created' })).toBe(true);
    expect(record(a)).toMatchObject({ backgroundTasks: 1, detachedBackgroundTasks: 1 });
    expect(a.session.executionCapacity?.detachedBackgroundTasks).toBe(1);
    expect(capacity.queryExecutionCapacity(APP).find(item => item.subject.subjectId === a.session.sessionId)?.detachedBackgroundTasks).toBe(1);
    expect(capacity.summarizeExecutionCapacity(APP).detachedBackgroundTasksTotal).toBe(1);
  });

  it('restores detached background ownership when a new input cannot be saved', async () => {
    const a = make('detached-background');
    expect(pool.forkWorker(a, 'first', { resume: false, turnId: 'om_first' })).toBe(true);
    await start(a, 'om_first');
    scoped(port(a), { type: 'screen_update', turnId: 'om_first', content: 'idle', status: 'idle', backgroundTasks: 1 });
    await microtasks();
    capacity.settleExecutionCapacityTurnWithOutcome(APP, a.session.sessionId, 'om_first', a.workerGeneration!, undefined,
      record(a).ownerEpoch, { status: 'completed', deliveredFinal: { messageId: 'om_final' }, backgroundTasks: 1, releaseOnDeliveredFinal: true });
    await microtasks();
    expect(held()).toEqual([]);
    expect(record(a)).toMatchObject({ backgroundTasks: 1, detachedBackgroundTasks: 1 });
    savedFirst(a, 'om_lost');
    external.failWrite = saves('om_lost');
    expect(pool.sendWorkerInput(a, 'lost', 'om_lost')).toBe(false);
    expect(held()).toEqual([]);
    expect(record(a)).toMatchObject({ phase: 'idle', backgroundTasks: 1, detachedBackgroundTasks: 1 });
    expect(record(a).history.find(request => request.turnId === 'om_lost')).toMatchObject({ outcome: 'not_started' });
    expect(pool.sendWorkerInput(a, 'lost', 'om_lost')).toBe(true);
    await accepted(a, 'om_lost');
    expect(record(a).backgroundTasks).toBeUndefined();
    expect(record(a).detachedBackgroundTasks).toBeUndefined();
    await terminal(a, 'om_lost');
    await vi.advanceTimersByTimeAsync(1000);
    expect(record(a)).toMatchObject({ backgroundTasks: 0 });
    expect(record(a).detachedBackgroundTasks).toBeUndefined();
  });
});
