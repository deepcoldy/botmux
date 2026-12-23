import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));
const { spawned, standalone } = vi.hoisted(() => ({ spawned: vi.fn(), standalone: { value: false } }));
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker: (...args: unknown[]) => spawned(...args),
  isStandaloneBinary: () => standalone.value,
}));
vi.mock('../src/core/worker-budget.js', async original => ({
  ...await original<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
// The external endpoint speaks the legacy IPC used by the native existing controls.
// No capacity, lifecycle handlers or persistence implementation is substituted.
vi.mock('../src/core/session-controller.js', async original => ({
  ...await original<typeof import('../src/core/session-controller.js')>(), controllerForSession: () => undefined,
}));
import { restoreActiveSessions } from '../src/core/session-manager.js';
import { registerBot, getBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import * as asyncTriggers from '../src/services/async-trigger-store.js';
import { setLarkAppId, startIpcServer } from '../src/core/dashboard-ipc-server.js';
import { forkWorker, initWorkerPool, setActiveSessionsRegistry,
  drainExecutionCapacityQueue, __testOnly_setSuspendBackingVerifier } from '../src/core/worker-pool.js';
const APP = 'capacity_startup_lifecycle';
const sessions = new Map<string, DaemonSession>();
const children: ChildProcess[] = [];
function configure(extra = {}) { registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: false, totalPerBot: 8, ...extra } }); }
function make(i: number, creator = 'ou_origin'): DaemonSession {
  const s = store.createSession(`oc_probe_${i}`, `om_probe_${i}`, `probe-${i}`, 'group', 'thread');
  s.larkAppId = APP; s.creatorOpenId = creator; store.updateSession(s);
  const ds = { session: s, worker: null, larkAppId: APP, chatId: s.chatId, chatType: 'group', scope: 'thread', workerPort: null, workerToken: null,
    hasHistory: false, lastScreenStatus: 'idle', spawnedAt: 1000, lastMessageAt: 1000 } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds); return ds;
}
function fakeWorker() {
  const w = Object.assign(new EventEmitter(), { pid: 99999999, killed: false, connected: true, exitCode: null, signalCode: null,
    send: vi.fn(() => true), kill: vi.fn(() => true), stdout: new EventEmitter(), stderr: new EventEmitter() }) as unknown as ChildProcess;
  children.push(w); return w;
}
function record(ds: DaemonSession) { return store.readExecutionCapacityState(APP)!.records[ds.session.sessionId]; }
function held() { return Object.values(store.readExecutionCapacityState(APP)!.records).filter(r => r.token !== undefined); }
function ready(w: ChildProcess) {
  w.emit('message', { type: 'worker_ipc_ready' });
  w.emit('message', { type: 'ready', port: 1234, token: 'fixture', cliId: 'claude-code', cliVersion: 'fixture' });
}
function screen(w: ChildProcess, turnId: string, status: string, bg: number) { w.emit('message', { type: 'screen_update', content: status, status, turnId, backgroundTasks: bg }); }
function terminal(w: ChildProcess, ds: DaemonSession, id: string) { w.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: id, status: 'completed' }); }
function exited(w: ChildProcess, code = 1) { Object.assign(w, { exitCode: code, connected: false }); w.emit('exit', code, null); }
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  dataDir = mkdtempSync(join(tmpdir(), 'independent-capacity-runtime-'));
  sessions.clear(); children.splice(0); standalone.value = false; spawned.mockReset(); spawned.mockImplementation(fakeWorker);
  configure(); store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
});
afterEach(async () => {
  __testOnly_setSuspendBackingVerifier(undefined);
  vi.restoreAllMocks();
  for (const w of children) if (w.exitCode === null) { Object.assign(w, { killed: true }); exited(w, 0); }
  await vi.advanceTimersByTimeAsync(0);
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_fixture', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
  vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

async function start(i: number) {
  const ds = make(i);
  expect(forkWorker(ds, `input-${i}`, `turn-${i}`)).toBe(true);
  ready(ds.worker!);
  await vi.advanceTimersByTimeAsync(0);
  screen(ds.worker!, `turn-${i}`, 'working', 0);
  return ds;
}
function enqueue(i: number) {
  const ds = make(i);
  expect(forkWorker(ds, `input-${i}`, `turn-${i}`)).toBe(true);
  expect(record(ds).phase).toBe('waiting_for_capacity');
  expect(ds.worker).toBeNull();
  return ds;
}
async function finish(ds: DaemonSession, i: number) {
  terminal(ds.worker!, ds, `turn-${i}`);
  screen(ds.worker!, `turn-${i}`, 'idle', 0);
  await vi.advanceTimersByTimeAsync(0);
}

describe('startup recovery drives the real capacity queue', () => {
  for (const initial of ['empty', 'queued', 'quarantined'] as const) {
    it(`REG-01: ${initial} restore starts dequeue without a manual resume`, async () => {
      configure({ enabled: true, totalPerBot: 1 });
      const excluded = new Set<string>();
      if (initial !== 'empty') {
        const old = make(99);
        if (initial === 'queued') {
          old.session.queued = true;
          old.session.queuedPrompt = 'ordinary todo, not capacity admitted';
          store.updateSession(old.session);
        } else excluded.add(old.session.sessionId);
        sessions.clear();
      }
      await restoreActiveSessions(sessions, excluded);
      const a = await start(1);
      const b = enqueue(2);
      await finish(a, 1);
      expect(b.worker).not.toBeNull();
      expect(record(b).pending).toHaveLength(0);
      expect(held()).toHaveLength(1);
      drainExecutionCapacityQueue();
      await vi.advanceTimersByTimeAsync(1000);
      expect(spawned).toHaveBeenCalledTimes(2);
    });
  }

  it('REG-01: failed restore never enables dequeue through an unconditional finally', async () => {
    configure({ enabled: true, totalPerBot: 1 });
    vi.spyOn(store, 'listSessions').mockImplementationOnce(() => { throw new Error('startup read fault'); });
    await expect(restoreActiveSessions(sessions)).rejects.toThrow('startup read fault');
    const a = await start(1);
    const b = enqueue(2);
    await finish(a, 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(held()).toHaveLength(0);
    expect(b.worker).toBeNull();
    expect(record(b).phase).toBe('waiting_for_capacity');
  });

  it('REG-02: empty cold start then hot enable fills slots freed by legacy work', async () => {
    await restoreActiveSessions(sessions);
    const old = [];
    for (let i = 1; i <= 8; i++) old.push(await start(i));
    expect(store.readExecutionCapacityState(APP)).toBeUndefined();
    getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 8 };
    const b = enqueue(9);
    expect(held()).toHaveLength(8);
    for (let i = 0; i < 6; i++) await finish(old[i], i + 1);
    expect(b.worker).not.toBeNull();
    expect(record(b).pending).toHaveLength(0);
    expect(held()).toHaveLength(3);
    expect(spawned).toHaveBeenCalledTimes(9);
  });

  for (const change of ['increase', 'disable'] as const) {
    it(`REG-02: ${change} wakes an already waiting request on the normal tick`, async () => {
      configure({ enabled: true, totalPerBot: 1 });
      await restoreActiveSessions(sessions);
      await start(1);
      const b = enqueue(2);
      getBot(APP).config.executionConcurrency = change === 'increase'
        ? { enabled: true, totalPerBot: 2 } : { enabled: false };
      await vi.advanceTimersByTimeAsync(1000);
      expect(b.worker).not.toBeNull();
      expect(spawned).toHaveBeenCalledTimes(2);
    });
  }

  it('REG-04: queue timeout runs after empty startup and never launches expired input', async () => {
    configure({ enabled: true, totalPerBot: 1, maxWaitMs: 1000 });
    await restoreActiveSessions(sessions);
    const a = await start(1);
    const b = enqueue(2);
    await vi.advanceTimersByTimeAsync(1100);
    expect(record(b)).toMatchObject({ phase: 'rejected', reason: 'capacity_wait_expired', pending: [] });
    await finish(a, 1);
    expect(b.worker).toBeNull();
    expect(spawned).toHaveBeenCalledTimes(1);
  });

  it('REG-04: expired async input reaches a terminal result through the real HTTP poll route', async () => {
    configure({ enabled: true, totalPerBot: 1, maxWaitMs: 1000 });
    await restoreActiveSessions(sessions);
    await start(1);
    const b = enqueue(2);
    asyncTriggers.recordPending(b.session.sessionId, 'turn-2', Date.now(), APP);
    b.latestAsyncTriggerId = 'turn-2';
    b.asyncTriggerResults = new Map([['turn-2', { status: 'pending', createdAt: Date.now() }]]);
    await vi.advanceTimersByTimeAsync(1100);
    expect(record(b).reason).toBe('capacity_wait_expired');
    setLarkAppId(APP);
    const server = await startIpcServer({ port: 0, host: '127.0.0.1' });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${b.session.sessionId}/trigger-result?triggerId=turn-2`);
      expect(await response.json()).toMatchObject({ state: 'failed', terminalErrorCode: 'capacity_wait_expired' });
    } finally { await server.close(); }
  });
});
