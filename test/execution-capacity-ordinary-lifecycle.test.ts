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
      const originalParse = JSON.parse;
      let ledgerReads = 0;
      // Count without retaining decoded ledgers in mock call/result histories.
      JSON.parse = ((text: string, reviver?: any) => {
        const result = originalParse(text, reviver);
        if (result?.botId === APP && result?.records) ledgerReads++;
        return result;
      }) as typeof JSON.parse;
      try { await vi.advanceTimersByTimeAsync(1000); }
      finally { JSON.parse = originalParse; }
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
