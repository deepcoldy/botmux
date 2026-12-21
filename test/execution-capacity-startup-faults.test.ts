import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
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
import { logger } from '../src/utils/logger.js';
import { forkWorker, initWorkerPool, setActiveSessionsRegistry, closeSession,
  drainExecutionCapacityQueue, resumeExecutionCapacityQueue } from '../src/core/worker-pool.js';
const APP = 'capacity_adversarial_review';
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
let native: DatabaseSyncLike | undefined;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  dataDir = mkdtempSync(join(tmpdir(), 'independent-capacity-runtime-'));
  sessions.clear(); children.splice(0); standalone.value = false; spawned.mockReset(); spawned.mockImplementation(fakeWorker);
  vi.mocked(logger.error).mockClear();
  configure(); store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
});
afterEach(async () => {
  vi.restoreAllMocks();
  native?.close(); native = undefined;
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


import * as capacity from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { requestExecutionCapacityQueueWake } from '../src/core/worker-pool.js';
const policy = (extra = {}) => resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8, maxWaitMs: 100000, ...extra });
function request(i: number): capacity.CapacityRequest { return { id: `request-${i}`, kind: 'fork', turnId: `turn-${i}`, admittedAt: Date.now(), state: 'prepared', payload: { content: `input-${i}` } }; }
function reopen() {
  sessions.clear(); store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
}
function evidence(label: string, value: unknown) { console.log('ADVERSARIAL_EVIDENCE', JSON.stringify({ label, now: Date.now(), value }, (key, current) => ['creatorBirth', 'initiator', 'queueNotice', 'priorQueueNotices'].includes(key) ? undefined : key === 'history' && Array.isArray(current) && current.length > 10 ? { length: current.length, first: current[0], last: current.at(-1) } : current)); }
function find(i: number) { return [...sessions.values()].find(d => d.chatId === `oc_probe_${i}`)!; }

describe('independent capacity startup adversarial controls', () => {
  it('ADV-HUMAN-CANCEL: queued close before ready survives later gate and repeated ticks', async () => {
    configure({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8 });
    const a = await start(1), b = enqueue(2), c = enqueue(3);
    await closeSession(b.session.sessionId, { userClosed: true });
    await finish(a, 1);
    expect(c.worker).toBeNull();
    resumeExecutionCapacityQueue();
    await vi.advanceTimersByTimeAsync(3000);
    expect(b.worker).toBeNull(); expect(record(b).pending).toEqual([]); expect(record(b).phase).toBe('cancelled');
    expect(c.worker).not.toBeNull(); expect(spawned).toHaveBeenCalledTimes(2);
    evidence('ADV-HUMAN-CANCEL', { cancelled: record(b), valid: record(c), spawns: spawned.mock.calls.length });
  });

  it('ADV-HUMAN-LOWER: lowering two slots to one does not preempt or refill until below new cap', async () => {
    configure({ enabled: true, totalPerBot: 2, defaultPerInitiator: 8 });
    await restoreActiveSessions(sessions);
    const a = await start(1), b = await start(2), c = enqueue(3);
    getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 1, defaultPerInitiator: 8 };
    await finish(a, 1); await vi.advanceTimersByTimeAsync(2000);
    expect(c.worker).toBeNull(); expect(held()).toHaveLength(1);
    expect(b.worker!.kill).not.toHaveBeenCalled();
    await finish(b, 2); await vi.advanceTimersByTimeAsync(2000);
    expect(c.worker).not.toBeNull(); expect(held()).toHaveLength(1); expect(spawned).toHaveBeenCalledTimes(3);
    evidence('ADV-HUMAN-LOWER', { held: held().map(r => r.sessionId), spawns: spawned.mock.calls.length });
  });

  it('ADV-RESTART-PREPARED: persisted reservation without spawn is replayed once by normal restore', async () => {
    configure({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8 });
    const a = make(1); a.session.creatorBirth = store.freezeLegacySessionCreatorBirth(a.session.sessionId);
    const admitted = capacity.admitExecutionCapacity({ botId: APP, sessionId: a.session.sessionId, request: request(1), policy: policy(), bootId: 'previous-daemon' });
    expect(admitted.kind).toBe('dispatch'); expect(record(a).spawnAttempted).not.toBe(true);
    const oldToken = record(a).token;
    reopen(); await restoreActiveSessions(sessions); await vi.advanceTimersByTimeAsync(2000);
    expect(find(1).worker).not.toBeNull(); expect(spawned).toHaveBeenCalledTimes(1);
    expect(record(a).token).not.toBe(oldToken); expect(record(a).pending).toEqual([]);
    evidence('ADV-RESTART-PREPARED', { oldToken, record: record(a), spawns: spawned.mock.calls.length });
  });

  it('ADV-RESTART-ATTEMPTED: unbound spawn intent stays fenced across disable and ticks', async () => {
    configure({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8 });
    const a = make(1); a.session.creatorBirth = store.freezeLegacySessionCreatorBirth(a.session.sessionId);
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: a.session.sessionId, request: request(1), policy: policy(), bootId: 'previous-daemon' });
    if (grant.kind !== 'dispatch') throw new Error('fixture admission failed');
    capacity.markExecutionCapacitySpawn(APP, a.session.sessionId, grant.token, 1, grant.ownerEpoch);
    reopen(); await restoreActiveSessions(sessions);
    getBot(APP).config.executionConcurrency = { enabled: false };
    await vi.advanceTimersByTimeAsync(3000);
    expect(spawned).not.toHaveBeenCalled(); expect(record(a).token).toBe(grant.token);
    expect(record(a).reason).toBe('backing_process_unreconciled');
    evidence('ADV-RESTART-ATTEMPTED', { record: record(a), spawns: spawned.mock.calls.length });
  });

  it('ADV-INITIAL-DRAIN-ROLLBACK: failed real ledger commit closes startup gate until restart', async () => {
    configure({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8 });
    const a = await start(1), b = enqueue(2); await finish(a, 1);
    const { openDatabaseSyncOrThrow } = await import('../src/services/sqlite-compat.js');
    native = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    native.exec("CREATE TRIGGER adversarial_commit_fault BEFORE UPDATE ON execution_capacity_records BEGIN SELECT RAISE(ABORT, 'ADV_INITIAL_COMMIT_FAILURE'); END");
    expect(() => resumeExecutionCapacityQueue()).toThrow('ADV_INITIAL_COMMIT_FAILURE');
    expect(b.worker).toBeNull(); expect(record(b).phase).toBe('waiting_for_capacity');
    native.exec('DROP TRIGGER adversarial_commit_fault');
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.worker).toBeNull();
    a.session.status = 'closed'; store.updateSession(a.session);
    reopen(); await restoreActiveSessions(sessions); await vi.advanceTimersByTimeAsync(1000);
    expect(find(2).worker).not.toBeNull(); expect(spawned).toHaveBeenCalledTimes(2);
    evidence('ADV-INITIAL-DRAIN-ROLLBACK', { record: record(b), errors: vi.mocked(logger.error).mock.calls });
  });

  it('ADV-POST-COMMIT-READ-FAULT: failed public restore retains prefix behind closed gate and restart recovers once', async () => {
    configure({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8 });
    const a = await start(1), b = enqueue(2); await finish(a, 1);
    a.session.status = 'closed'; store.updateSession(a.session);
    reopen();
    const originalHousekeeping = store.runExecutionCapacityHousekeeping;
    const originalRead = store.readExecutionCapacityRecord;
    let failNextRead = false, injected = false;
    const batchSpy = vi.spyOn(store, 'runExecutionCapacityHousekeeping').mockImplementation((...args) => {
      const result = originalHousekeeping(...args); // real reservation transaction COMMIT completes
      if (!injected) failNextRead = true;
      return result;
    });
    const readSpy = vi.spyOn(store, 'readExecutionCapacityRecord').mockImplementation((...args) => {
      const result = originalRead(...args);
      if (failNextRead) { failNextRead = false; injected = true; throw new Error('ADV_POST_COMMIT_READ_FAILURE'); }
      return result;
    });
    await expect(restoreActiveSessions(sessions)).rejects.toThrow('ADV_POST_COMMIT_READ_FAILURE');
    batchSpy.mockRestore(); readSpy.mockRestore();
    expect(injected).toBe(true);
    const immediately = record(b);
    const c = enqueue(3);
    getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 2, defaultPerInitiator: 8 };
    await vi.advanceTimersByTimeAsync(5000);
    expect(c.worker).toBeNull(); // Spare capacity proves the failed-start gate, rather than capacity fullness, blocks this waiter.
    expect(record(c).phase).toBe('waiting_for_capacity');
    const afterTicks = record(b);
    evidence('ADV-POST-COMMIT-READ-FAULT', { immediately, afterTicks, spareCapacityWaiter: record(c), spawns: spawned.mock.calls.length, errors: vi.mocked(logger.error).mock.calls });
    // Startup must reject and fence ticks until a new restore proves the persisted prefix safe.
    expect(find(2).worker).toBeNull(); expect(afterTicks.phase).toBe('reserved'); expect(afterTicks.spawnAttempted).not.toBe(true);
    expect(afterTicks.token).toBe(immediately.token); expect(spawned).toHaveBeenCalledTimes(1);
    // A real store reopen plus normal restore recovers this proven never-spawned prefix.
    reopen(); await restoreActiveSessions(sessions); await vi.advanceTimersByTimeAsync(1000);
    expect(find(2).worker).not.toBeNull(); expect(find(3).worker).not.toBeNull(); expect(spawned).toHaveBeenCalledTimes(3);
    evidence('ADV-POST-COMMIT-READ-FAULT-RESTART', { record: record(b), waiter: record(c), spawns: spawned.mock.calls.length });
  });

  for (const order of ['completion-first', 'tick-first'] as const) {
    it(`ADV-TICK-EXPIRY-${order}: deadline and terminal at same clock never launch expired request`, async () => {
      configure({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8, maxWaitMs: 1000 });
      await restoreActiveSessions(sessions);
      const a = await start(1), b = enqueue(2);
      vi.setSystemTime(2000);
      if (order === 'completion-first') await finish(a, 1); else { drainExecutionCapacityQueue(); await finish(a, 1); }
      for (let i = 0; i < 8; i++) requestExecutionCapacityQueueWake();
      await vi.advanceTimersByTimeAsync(2000);
      expect(b.worker).toBeNull(); expect(spawned).toHaveBeenCalledTimes(1); expect(held()).toHaveLength(0);
      expect(record(b)).toMatchObject({ phase: 'rejected', reason: 'capacity_wait_expired', pending: [] });
      evidence(`ADV-TICK-EXPIRY-${order}`, { record: record(b), spawns: spawned.mock.calls.length });
    });
  }
});
