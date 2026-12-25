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
  drainExecutionCapacityQueue } from '../src/core/worker-pool.js';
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
  vi.mocked(logger.error).mockClear(); vi.mocked(logger.warn).mockClear();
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
const policy = (extra = {}) => resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8, maxWaitMs: 100000, ...extra });
function request(i: number): capacity.CapacityRequest { return { id: `request-${i}`, kind: 'fork', turnId: `turn-${i}`, admittedAt: Date.now(), state: 'prepared', payload: { content: `input-${i}` } }; }
function reopen() {
  sessions.clear(); store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
}
function evidence(label: string, value: unknown) { console.log('ADVERSARIAL_EVIDENCE', JSON.stringify({ label, now: Date.now(), value }, (key, current) => ['creatorBirth', 'initiator', 'queueNotice', 'priorQueueNotices'].includes(key) ? undefined : key === 'history' && Array.isArray(current) && current.length > 10 ? { length: current.length, first: current[0], last: current.at(-1) } : current)); }


import * as asyncTriggers from '../src/services/async-trigger-store.js';
import { setLarkAppId, startIpcServer } from '../src/core/dashboard-ipc-server.js';
async function withPoll(run: (poll: (ds: DaemonSession, turnId?: string) => Promise<{ status: number; body: any }>) => Promise<void>) {
  setLarkAppId(APP);
  const server = await startIpcServer({ port: 0, host: '127.0.0.1' });
  try { await run(async (ds, turnId) => {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${ds.session.sessionId}/trigger-result${turnId ? '?triggerId=' + encodeURIComponent(turnId) : ''}`);
    return { status: response.status, body: await response.json() };
  }); } finally { await server.close(); store.init(APP); }
}
function pending(ds: DaemonSession, turnId: string) {
  asyncTriggers.recordPending(ds.session.sessionId, turnId, Date.now(), APP);
  ds.latestAsyncTriggerId = turnId;
  (ds.asyncTriggerResults ??= new Map()).set(turnId, { status: 'pending', createdAt: Date.now() });
}
async function expired() {
  configure({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8, maxWaitMs: 1000 });
  await restoreActiveSessions(sessions);
  const a = await start(1), b = enqueue(2); pending(b, 'turn-2');
  await vi.advanceTimersByTimeAsync(1000);
  expect(record(b).reason).toBe('capacity_wait_expired');
  return { a, b };
}


import * as atomicIo from '../src/utils/atomic-write.js';
import { readFileSync, writeFileSync } from 'node:fs';
function churnRejected(b: DaemonSession, count = 140, startAt = 1000) {
  const p = policy({ maxWaitMs: 1000 });
  for (let i = 0; i < count; i++) {
    const req = request(startAt + i);
    expect(capacity.admitExecutionCapacity({ botId: APP, sessionId: b.session.sessionId, request: req, policy: p, bootId: 'current-fixture' }).kind).toBe('waiting');
    capacity.dequeueExecutionCapacity({ botId: APP, policy: p, bootId: 'current-fixture', now: Date.now() + 1000,
      allowed: () => true, registered: () => true, canSendFollowup: () => false });
    drainExecutionCapacityQueue();
  }
}
function asyncFile(b: DaemonSession) { return join(dataDir, 'async-triggers', `${b.session.sessionId}.json`); }
async function armed() {
  configure({ enabled: true, totalPerBot: 1, defaultPerInitiator: 8, maxWaitMs: 1000 });
  await restoreActiveSessions(sessions);
  const a = await start(1), b = enqueue(2); pending(b, 'turn-2');
  return { a, b };
}

describe('independent exact async terminal adversarial controls', () => {
  it('ADV-ASYNC-TURNS: old expiry cannot fail the new turn and cold reopen retains the old exact result', async () => {
    const { b } = await expired();
    expect(forkWorker(b, 'new queued input', 'turn-new')).toBe(true); pending(b, 'turn-new');
    await withPoll(async poll => {
      const old = await poll(b, 'turn-2'), fresh = await poll(b, 'turn-new'), latest = await poll(b), unknown = await poll(b, 'no-such-turn');
      expect(old.body).toMatchObject({ state: 'failed', triggerId: 'turn-2', terminalErrorCode: 'capacity_wait_expired' });
      expect(fresh.body).toMatchObject({ state: 'running', triggerId: 'turn-new' }); expect(latest.body).toMatchObject({ state: 'running', triggerId: 'turn-new' });
      expect(unknown.body).toMatchObject({ ok: false, errorCode: 'bad_request' });
      reopen();
      const coldOld = await poll(b, 'turn-2'), coldNew = await poll(b, 'turn-new');
      expect(coldOld.body).toMatchObject({ state: 'failed', triggerId: 'turn-2', terminalErrorCode: 'capacity_wait_expired' });
      expect(coldNew.body).toMatchObject({ state: 'running', triggerId: 'turn-new' });
      evidence('ADV-ASYNC-TURNS', { old, fresh, latest, unknown, coldOld, coldNew });
    });
  });

  it('ADV-ASYNC-FOREIGN: foreign bot cannot observe retained terminal evidence', async () => {
    const { b } = await expired();
    await withPoll(async poll => {
      sessions.clear(); store.init('capacity_other_receiver'); setLarkAppId('capacity_other_receiver');
      const foreign = await poll(b, 'turn-2');
      expect(foreign.body).toMatchObject({ state: 'not_found' });
      expect(foreign.body.terminalErrorCode).toBeUndefined();
      evidence('ADV-ASYNC-FOREIGN', foreign);
    });
  });

  for (const previouslyPolled of [false, true]) it(`ADV-ASYNC-HISTORY-TRIM-${previouslyPolled ? 'polled' : 'never-polled'}: old terminal survives history eviction`, async () => {
    const { b } = await expired();
    await withPoll(async poll => {
      const before = previouslyPolled ? await poll(b, 'turn-2') : undefined;
      if (before) expect(before.body.state).toBe('failed');
      churnRejected(b);
      const after = await poll(b, 'turn-2');
      expect(after.body).toMatchObject({ state: 'failed', triggerId: 'turn-2', terminalErrorCode: 'capacity_wait_expired' });
      expect(asyncTriggers.lookup(b.session.sessionId, 'turn-2')?.result.status).toBe('failed');
      evidence('ADV-ASYNC-HISTORY-TRIM', { previouslyPolled, before, after, historyLength: record(b).history.length, oldHistoryRetained: record(b).history.some(r => r.turnId === 'turn-2'), asyncRecord: asyncTriggers.lookup(b.session.sessionId, 'turn-2') });
    });
  });

  it('ADV-ASYNC-COMMIT-ROLLBACK: an uncommitted timeout snapshot never reaches the async result file', async () => {
    const { b } = await armed(); const before = readFileSync(asyncFile(b), 'utf8');
    const { openDatabaseSyncOrThrow } = await import('../src/services/sqlite-compat.js');
    native = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    native.exec("CREATE TRIGGER adversarial_timeout_commit_fault BEFORE UPDATE ON execution_capacity_records BEGIN SELECT RAISE(ABORT, 'ADV_TIMEOUT_COMMIT_FAILURE'); END");
    await vi.advanceTimersByTimeAsync(1000);
    expect(record(b).phase).toBe('waiting_for_capacity');
    expect(readFileSync(asyncFile(b), 'utf8')).toBe(before);
    expect(asyncTriggers.lookup(b.session.sessionId, 'turn-2')?.result.status).toBe('pending');
    native.exec('DROP TRIGGER adversarial_timeout_commit_fault');
    await vi.advanceTimersByTimeAsync(1000);
    expect(asyncTriggers.lookup(b.session.sessionId, 'turn-2')?.result).toMatchObject({ status: 'failed', terminalErrorCode: 'capacity_wait_expired' });
    evidence('ADV-ASYNC-COMMIT-ROLLBACK', { record: record(b), asyncRecord: asyncTriggers.lookup(b.session.sessionId, 'turn-2') });
  });

  it('ADV-ASYNC-OUTBOX-WRITE-FAIL: failed file writes retain unique terminal across history churn and restart', async () => {
    const { b } = await armed(); const target = asyncFile(b); let faults = 0;
    const actualWrite = atomicIo.atomicWriteFileSync;
    const writeSpy = vi.spyOn(atomicIo, 'atomicWriteFileSync').mockImplementation((...args) => {
      if (args[0] === target) { faults++; throw new Error('ADV_OUTBOX_WRITE_FAILURE'); }
      return actualWrite(...args);
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(faults).toBeGreaterThan(0); expect(asyncTriggers.lookup(b.session.sessionId, 'turn-2')?.result.status).toBe('pending');
    churnRejected(b);
    expect(capacity.executionCapacityTerminalForTurn(APP, b.session.sessionId, 'turn-2')?.reason).toBe('capacity_wait_expired');
    expect(record(b).history.some(r => r.turnId === 'turn-2')).toBe(true);
    await withPoll(async poll => {
      expect((await poll(b, 'turn-2')).body.state).toBe('failed');
      const before = record(b).history.find(r => r.turnId === 'turn-2');
      reopen(); writeSpy.mockRestore(); await restoreActiveSessions(sessions); await vi.advanceTimersByTimeAsync(1000);
      const after = asyncTriggers.lookup(b.session.sessionId, 'turn-2');
      expect(after?.result).toMatchObject({ status: 'failed', terminalErrorCode: 'capacity_wait_expired' });
      expect((await poll(b, 'turn-2')).body.state).toBe('failed');
      evidence('ADV-ASYNC-OUTBOX-WRITE-FAIL', { faults, before, after });
    });
  });

  it('ADV-ASYNC-OUTBOX-BATCH-PARTIAL: equal request ids in two sessions only acknowledge the successful file write', async () => {
    const { b } = await armed(); const c = make(3);
    expect(forkWorker(c, 'other session same turn id', 'turn-2')).toBe(true); pending(c, 'turn-2');
    expect(record(b).pending[0].id).toBe(record(c).pending[0].id);
    const target = asyncFile(b), actualWrite = atomicIo.atomicWriteFileSync;
    const writeSpy = vi.spyOn(atomicIo, 'atomicWriteFileSync').mockImplementation((...args) => {
      if (args[0] === target) throw new Error('ADV_OUTBOX_PARTIAL_BATCH_FAILURE');
      return actualWrite(...args);
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(asyncTriggers.lookup(b.session.sessionId, 'turn-2')?.result.status).toBe('pending');
    expect(asyncTriggers.lookup(c.session.sessionId, 'turn-2')?.result.status).toBe('failed');
    expect(record(b).history.find(r => r.turnId === 'turn-2')?.terminalAcknowledged).not.toBe(true);
    expect(record(c).history.find(r => r.turnId === 'turn-2')?.terminalAcknowledged).toBe(true);
    const completedPeer = readFileSync(asyncFile(c), 'utf8');
    writeSpy.mockRestore(); await vi.advanceTimersByTimeAsync(1000);
    expect(asyncTriggers.lookup(b.session.sessionId, 'turn-2')?.result.status).toBe('failed');
    expect(record(b).history.find(r => r.turnId === 'turn-2')?.terminalAcknowledged).toBe(true);
    expect(readFileSync(asyncFile(c), 'utf8')).toBe(completedPeer); expect(spawned).toHaveBeenCalledTimes(1);
    evidence('ADV-ASYNC-OUTBOX-BATCH-PARTIAL', { a: asyncTriggers.lookup(b.session.sessionId, 'turn-2'), b: asyncTriggers.lookup(c.session.sessionId, 'turn-2') });
  });

  it('ADV-ASYNC-OUTBOX-DISABLE: hot disabling after all executions settle still retries pending terminal handoff', async () => {
    const { a, b } = await armed(); const target = asyncFile(b);
    const actualWrite = atomicIo.atomicWriteFileSync;
    const writeSpy = vi.spyOn(atomicIo, 'atomicWriteFileSync').mockImplementation((...args) => {
      if (args[0] === target) throw new Error('ADV_OUTBOX_DISABLED_WRITE_FAILURE');
      return actualWrite(...args);
    });
    await vi.advanceTimersByTimeAsync(1000); await finish(a, 1);
    expect(asyncTriggers.lookup(b.session.sessionId, 'turn-2')?.result.status).toBe('pending');
    getBot(APP).config.executionConcurrency = { enabled: false };
    writeSpy.mockRestore(); await vi.advanceTimersByTimeAsync(2000);
    const afterDisabledTicks = asyncTriggers.lookup(b.session.sessionId, 'turn-2');
    reopen(); await restoreActiveSessions(sessions); await vi.advanceTimersByTimeAsync(1000);
    const afterDisabledRestart = asyncTriggers.lookup(b.session.sessionId, 'turn-2');
    evidence('ADV-ASYNC-OUTBOX-DISABLE', { afterDisabledTicks, afterDisabledRestart, ledger: record(b) });
    expect(afterDisabledTicks?.result.status).toBe('failed'); expect(afterDisabledRestart?.result.status).toBe('failed');
  });

  it('ADV-ASYNC-OUTBOX-ACK-FAIL: durable file success before SQLite ack failure is idempotent across restart', async () => {
    const { b } = await armed(); const target = asyncFile(b); let writes = 0, armedFailure = false;
    const { openDatabaseSyncOrThrow } = await import('../src/services/sqlite-compat.js');
    native = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    const actualWrite = atomicIo.atomicWriteFileSync;
    const writeSpy = vi.spyOn(atomicIo, 'atomicWriteFileSync').mockImplementation((...args) => {
      const result = actualWrite(...args);
      if (args[0] === target) {
        writes++;
        if (!armedFailure) { armedFailure = true; native!.exec("CREATE TRIGGER adversarial_ack_fault BEFORE UPDATE ON execution_capacity_records BEGIN SELECT RAISE(ABORT, 'ADV_OUTBOX_ACK_FAILURE'); END"); }
      }
      return result;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(armedFailure).toBe(true); expect(writes).toBe(1);
    expect(asyncTriggers.lookup(b.session.sessionId, 'turn-2')?.result.status).toBe('failed');
    const before = readFileSync(target, 'utf8');
    expect(record(b).history.some(r => r.turnId === 'turn-2')).toBe(true);
    await vi.advanceTimersByTimeAsync(2000); expect(writes).toBe(1);
    expect(record(b).history.find(r => r.turnId === 'turn-2')?.terminalAcknowledged).not.toBe(true);
    native.exec('DROP TRIGGER adversarial_ack_fault');
    reopen(); await restoreActiveSessions(sessions); await vi.advanceTimersByTimeAsync(1000);
    expect(readFileSync(target, 'utf8')).toBe(before); expect(writes).toBe(1); writeSpy.mockRestore();
    evidence('ADV-ASYNC-OUTBOX-ACK-FAIL', { writes, asyncRecord: asyncTriggers.lookup(b.session.sessionId, 'turn-2'), history: record(b).history });
  });

  for (const stronger of ['completed', 'interrupted', 'worker-failed', 'foreign-owner', 'ownerless', 'foreign-owner-absent'] as const) {
    it(`ADV-ASYNC-OUTBOX-STRONGER-${stronger}: capacity rejection cannot overwrite existing exact authority`, async () => {
      const { b } = await armed();
      if (stronger === 'completed') asyncTriggers.recordCompletedStrict(b.session.sessionId, 'turn-2', 'authoritative completion', Date.now(), APP);
      else if (stronger === 'interrupted') asyncTriggers.recordInterruptedStrict(b.session.sessionId, 'turn-2', Date.now(), APP);
      else if (stronger === 'worker-failed') asyncTriggers.recordTerminalFailureStrict(b.session.sessionId, 'turn-2', Date.now(), APP, 'provider_authentication_failed');
      else if (stronger === 'ownerless') {
        // Independent branch test for guard2 (missing owner on an existing pending trigger):
        // removing guard2 would overwrite turn-2 as failed.
        const ownerlessPath = asyncFile(b);
        const ownerlessFile = JSON.parse(readFileSync(ownerlessPath, 'utf8')) as { ownerLarkAppId?: string };
        delete ownerlessFile.ownerLarkAppId;
        writeFileSync(ownerlessPath, JSON.stringify(ownerlessFile, null, 2));
      } else if (stronger === 'foreign-owner-absent') {
        // Independent branch test for guard1 (foreign owner when triggerId is absent):
        // removing guard1 would silently return on `prev === undefined` and falsely ACK the capacity terminal.
        const foreignPath = asyncFile(b);
        const foreignFile = JSON.parse(readFileSync(foreignPath, 'utf8')) as {
          ownerLarkAppId?: string;
          results: Record<string, unknown>;
        };
        foreignFile.ownerLarkAppId = 'different-owner';
        delete foreignFile.results['turn-2'];
        writeFileSync(foreignPath, JSON.stringify(foreignFile, null, 2));
      } else {
        // recordPending now rejects a mismatched owner instead of re-stamping
        // the file, so seed the foreign-owned authority directly to keep
        // covering the capacity writer's own owner-mismatch guard.
        const foreignPath = asyncFile(b);
        const foreignFile = JSON.parse(readFileSync(foreignPath, 'utf8')) as { ownerLarkAppId?: string };
        foreignFile.ownerLarkAppId = 'different-owner';
        writeFileSync(foreignPath, JSON.stringify(foreignFile, null, 2));
      }
      const before = readFileSync(asyncFile(b), 'utf8');
      await vi.advanceTimersByTimeAsync(2000);
      expect(readFileSync(asyncFile(b), 'utf8')).toBe(before);
      if (stronger === 'foreign-owner' || stronger === 'ownerless' || stronger === 'foreign-owner-absent') {
        expect(record(b).history.find(r => r.turnId === 'turn-2')?.terminalAcknowledged).not.toBe(true);
        churnRejected(b);
        expect(capacity.executionCapacityTerminalForTurn(APP, b.session.sessionId, 'turn-2')).toBeDefined();
        expect(readFileSync(asyncFile(b), 'utf8')).toBe(before);
      }
      evidence(`ADV-ASYNC-OUTBOX-STRONGER-${stronger}`, { result: asyncTriggers.lookup(b.session.sessionId, 'turn-2'), capacity: record(b) });
    });
  }

  it('ADV-ASYNC-READ-FAULT: completed authority bypasses capacity reads and pending read failure stays retryable', async () => {
    const { b } = await expired();
    asyncTriggers.recordCompleted(b.session.sessionId, 'turn-2', 'authoritative completed output', Date.now(), APP);
    b.asyncTriggerResults!.set('turn-2', { status: 'completed', content: 'authoritative completed output', completedAt: Date.now() });
    await withPoll(async poll => {
      const before = await poll(b, 'turn-2'); expect(before.body.state).toBe('completed');
      const readSpy = vi.spyOn(store, 'readExecutionCapacityRecord').mockImplementationOnce(() => { throw new Error('ADV_CAPACITY_LOOKUP_READ_FAILURE'); });
      const during = await poll(b, 'turn-2'); expect(readSpy).not.toHaveBeenCalled(); readSpy.mockRestore();
      const after = await poll(b, 'turn-2');
      expect(during.body.state).toBe('completed'); expect(after.body.state).toBe('completed');
      // A distinct durable pending turn still requires a successful capacity read.
      pending(b, 'turn-read-fault');
      const pendingReadSpy = vi.spyOn(store, 'readExecutionCapacityRecord').mockImplementationOnce(() => { throw new Error('ADV_CAPACITY_LOOKUP_READ_FAILURE'); });
      const pendingDuring = await poll(b, 'turn-read-fault'); pendingReadSpy.mockRestore();
      const pendingAfter = await poll(b, 'turn-read-fault');
      expect(pendingDuring.status).toBe(500); expect(pendingAfter.body.state).toBe('running');
      evidence('ADV-ASYNC-READ-FAULT', { before, during, after, pendingDuring, pendingAfter });
    });
  });

  it('ADV-ASYNC-TEARDOWN-SUBMITTED: post-dispatch teardown never seals a late real completion', () => {
    const ds = make(40);
    const sid = ds.session.sessionId;
    const turnId = 'turn-teardown-submitted';
    const req: capacity.CapacityRequest = { id: 'req-teardown-submitted', kind: 'input', turnId, admittedAt: 1000, state: 'prepared', payload: { content: 'late output turn' } };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: sid, request: req, policy: policy(), bootId: 'boot-old' });
    if (grant.kind !== 'dispatch') throw new Error('fixture admission failed');
    capacity.markExecutionCapacityDispatch(APP, sid, grant.token, req.id, 7, grant.ownerEpoch ? { ownerEpoch: grant.ownerEpoch } : undefined);
    capacity.observeExecutionCapacityInput(APP, sid, turnId, 7);
    const record = store.readExecutionCapacityState(APP)!.records[sid];
    expect(record.inFlight[0].state).toBe('submitted');
    asyncTriggers.recordPending(sid, turnId, 1000, APP);

    const row = store.getOwnedSession(sid)!;
    const original = capacity.executionCapacityRecoveryReceipt(record, row);
    const refreshed = capacity.refreshExecutionCapacityCloseReceipt(record, row, original)!;
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, sid, original.workerGeneration, original.token, refreshed)).toBe(true);
    capacity.flushExecutionCapacityTerminals(APP);

    // A submitted turn already reached a worker: the strict result stays pending
    // (no non-overridable turn_terminal) and the read-side fallback does not upgrade it.
    expect(asyncTriggers.lookup(sid, turnId)?.result.status).toBe('pending');
    expect(capacity.executionCapacityTerminalForTurn(APP, sid, turnId)).toBeUndefined();
    // The actual final output captured after teardown still becomes the authority.
    const outcome = asyncTriggers.recordCompletedStrict(sid, turnId, 'ACTUAL FINAL OUTPUT', Date.now(), APP);
    expect(outcome).toBe('completed');
    expect(asyncTriggers.lookup(sid, turnId)?.result).toMatchObject({ status: 'completed', content: 'ACTUAL FINAL OUTPUT' });
  });

  it('ADV-ASYNC-TEARDOWN-PREPARED: a prepared in-flight teardown is provably pre-dispatch and hands off', () => {
    const ds = make(41);
    const sid = ds.session.sessionId;
    const turnId = 'turn-teardown-prepared';
    const req: capacity.CapacityRequest = { id: 'req-teardown-prepared', kind: 'input', turnId, admittedAt: 1000, state: 'prepared', payload: { content: 'never dispatched' } };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: sid, request: req, policy: policy(), bootId: 'boot-old' });
    if (grant.kind !== 'dispatch') throw new Error('fixture admission failed');
    // Deliberately do NOT markDispatch/observeInput: the reservation is still `prepared`.
    const record = store.readExecutionCapacityState(APP)!.records[sid];
    expect(record.inFlight[0].state).toBe('prepared');
    asyncTriggers.recordPending(sid, turnId, 1000, APP);

    const row = store.getOwnedSession(sid)!;
    const original = capacity.executionCapacityRecoveryReceipt(record, row);
    const refreshed = capacity.refreshExecutionCapacityCloseReceipt(record, row, original)!;
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, sid, original.workerGeneration, original.token, refreshed)).toBe(true);
    capacity.flushExecutionCapacityTerminals(APP);

    expect(asyncTriggers.lookup(sid, turnId)?.result).toMatchObject({
      status: 'failed', reason: 'turn_terminal', terminalErrorCode: 'execution_teardown_confirmed',
    });
    expect(capacity.executionCapacityTerminalForTurn(APP, sid, turnId)?.reason).toBe('execution_teardown_confirmed');
    // A genuine pre-dispatch cancel is a strong terminal that completion cannot override.
    expect(asyncTriggers.recordCompletedStrict(sid, turnId, 'late?', Date.now(), APP)).toBe('terminal');
  });
});
