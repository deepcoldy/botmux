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
import { registerBot } from '../src/bot-registry.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { logger } from '../src/utils/logger.js';
import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import * as pool from '../src/core/worker-pool.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { readWorkerProcessStart } from '../src/core/session-worker-identity.js';
import { resetDeviceIsolationActivationForTest } from '../src/core/device-isolation-activation.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';

const APP = 'ordinary_ordinary_real_sql';
const childScript = fileURLToPath(new URL('./helpers/execution-capacity-postfence-child.ts', import.meta.url));
const sessions = new Map<string, DaemonSession>();
const workers: ExternalWorker[] = [], physical: ChildProcess[] = [];
const evidence: Array<Record<string, unknown>> = [];
let observer: DatabaseSyncLike | undefined, configBefore: string | undefined, nextRow = 0;
const microtasks = () => vi.advanceTimersByTimeAsync(0);
const state = () => store.readExecutionCapacityState(APP)!;
const record = (ds: DaemonSession) => state().records[ds.session.sessionId];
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

describe('canonical launch and callback authority', () => {
  for (const part of ['turn', 'attempt'] as const) it(`IC-ENTRY-CANONICAL-${part}: durable request overrides a stale nested resume carrier`, async () => {
    const a = make('holding'), b = make('nested-carrier', true);
    expect(pool.forkWorker(a, 'holding input', { resume: false, turnId: 'hold-turn' })).toBe(true); await start(a, 'hold-turn');
    expect(pool.forkWorker(b, 'exact nested queued input', { resume: true, turnId: 'canonical-turn', dispatchAttempt: 7 })).toBe(true);
    store.mutateExecutionCapacity(APP, s => {
      const input = s.records[b.session.sessionId].pending[0];
      input.resume = { resume: true, turnId: part === 'turn' ? 'stale-nested-turn' : 'canonical-turn', dispatchAttempt: part === 'attempt' ? 999 : 7 };
    });
    const before = committed(b); await terminal(a, 'hold-turn');
    const w = await ready(b);
    note('independent-stale-nested-carrier', { part, before, wire: w.initial, after: committed(b) });
    expect.soft(w.initial.turnId).toBe(before.pending[0].turnId);
    expect.soft(w.initial.dispatchAttempt).toBe(before.pending[0].dispatchAttempt);
    const wireTurn = w.initial.turnId, wireAttempt = w.initial.dispatchAttempt;
    scoped(w, { type: 'turn_input_committed', turnId: wireTurn, dispatchAttempt: wireAttempt }); await microtasks();
    scoped(w, { type: 'turn_execution_started', turnId: wireTurn, dispatchAttempt: wireAttempt }); await microtasks();
    scoped(w, { type: 'native_input_consumed', turnId: wireTurn, dispatchAttempt: wireAttempt }); await microtasks();
    scoped(w, { type: 'turn_terminal', sessionId: b.session.sessionId, turnId: wireTurn, dispatchAttempt: wireAttempt, status: 'completed' }); await microtasks();
    scoped(w, { type: 'screen_update', turnId: wireTurn, content: 'idle', status: 'idle', backgroundTasks: 0 }); await microtasks();
    expect.soft(record(b).token, 'wire identity must settle the unchanged committed receipt').toBeUndefined();
    expect.soft(record(b).history[0]).toMatchObject({ turnId: 'canonical-turn', dispatchAttempt: 7, state: 'terminal' });
  });
  for (const armed of [false, true]) it(`IC-ENTRY-DIRECT-CALLBACK-${armed ? 'fault' : 'control'}: a public accepted callback after native init is uncertainty, not release`, async () => {
    const a = make('direct-accepted-fault'); let hits = 0;
    const fork = () => pool.forkWorker(a, 'exact direct callback input', { resume: false, turnId: 'direct-callback' }, {
      onAdmission: value => {
        if (value !== 'accepted') return;
        const w = a.worker as ExternalWorker; w.emit('message', { type: 'worker_ipc_ready' });
        expect(record(a).inFlight[0].state).toBe('attempted'); expect(w.initial.sessionContract.version).toBe(2);
        hits++; note('independent-direct-accepted-callback', { armed, wire: w.initial, before: committed(a) });
        if (armed) throw new Error('independent-direct-callback-after-native-init');
      },
    });
    if (armed) expect(fork).toThrow('independent-direct-callback-after-native-init'); else expect(fork()).toBe(true);
    expect(hits).toBe(1); const before = committed(a), b = queuedAfter(a, 'after-direct-fault');
    pool.drainExecutionCapacityQueue(); await microtasks();
    expect(record(a)).toMatchObject({ phase: armed ? 'reconciliation_required' : 'executing', token: before.token, spawnAttempted: true });
    expect(record(a).inFlight[0]).toMatchObject({ turnId: 'direct-callback', state: 'attempted' });
    expect(b.worker).toBeNull(); expect(external.spawn).toHaveBeenCalledTimes(1);
  });
  it('IC-ENTRY-FAIL-STALE-TOKEN: failure with a wrong token cannot alter the current original worker receipt', async () => {
    const a = make('wrong-token'), w = await liveWorker(); external.spawn.mockImplementationOnce(() => w);
    expect(pool.forkWorker(a, 'exact wrong-token input', { resume: false, turnId: 'original-token-turn' })).toBe(true);
    const before = committed(a), b = queuedAfter(a, 'wrong-token-successor');
    capacity.failExecutionCapacityStart(APP, a.session.sessionId, 'not-the-current-token', 'stale failure callback', before.ownerEpoch);
    pool.drainExecutionCapacityQueue(); await microtasks();
    expect(committed(a)).toEqual(before); expect(b.worker).toBeNull(); expect(readWorkerProcessStart(w.pid)).toBe(before.workerProcStart);
  });
});

describe('independent ordinary synchronous IPC callback revalidation', () => {
  for (const change of ['generation', 'registry', 'workerPointer'] as const) it(`IC-IPC-CALLBACK-${change}: callbacks cannot change native dispatch ownership between SQL and send`, async () => {
    const a = make(`callback-${change}`); let calls = 0;
    expect(pool.forkWorker(a, 'native callback exact input', { resume: false, turnId: 'callback-turn', onIpcDispatchAttempted: () => {
      calls++;
      if (change === 'generation') a.workerGeneration = (a.workerGeneration ?? 0) + 1;
      else if (change === 'registry') sessions.delete(activeSessionKey(a));
      else a.worker = null;
    } })).toBe(true);
    const w = a.worker as ExternalWorker, before = committed(a), b = queuedAfter(a, 'callback-waiter');
    w.emit('message', { type: 'worker_ipc_ready' }); await microtasks();
    note('independent-native-post-callback', { change, calls, before, after: committed(a), messages: w.messages });
    expect(calls).toBe(1); expect(w.messages.filter(m => m.type === 'init')).toEqual([]);
    expect(record(a).token).toBe(before.token); expect(record(a).inFlight[0].state).toBe('attempted');
    expect(b.worker).toBeNull(); expect(external.spawn).toHaveBeenCalledTimes(1);
  });
});
