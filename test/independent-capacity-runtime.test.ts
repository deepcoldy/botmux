import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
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
import { registerBot, getBot } from '../src/bot-registry.js';
import { logger } from '../src/utils/logger.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import * as store from '../src/services/session-store.js';
import { readWorkerProcessStart } from '../src/core/session-worker-identity.js';
import { beginExecutionCapacityRecovery, executionCapacityRecoveryReceipt, failExecutionCapacityStart, releaseExecutionCapacityAfterTeardown } from '../src/services/execution-capacity.js';
import { forkWorker, sendWorkerInput, initWorkerPool, setActiveSessionsRegistry, closeSession,
  drainExecutionCapacityQueue, reconcileExecutionCapacityBeforeRestore, resumeExecutionCapacityQueue, suspendWorker, getDaemonBootId, __testOnly_setSuspendBackingVerifier } from '../src/core/worker-pool.js';
const APP = 'independent_capacity_runtime';
const sessions = new Map<string, DaemonSession>();
const children: ChildProcess[] = [];
function configure(extra = {}) { registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 1, maxWaitMs: 20000, ...extra } }); }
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
  w.emit('message', { type: 'ready', port: 1234, token: 'fixture', cliId: 'codex', cliVersion: 'fixture' });
}
function screen(w: ChildProcess, turnId: string, status: string, bg: number) { w.emit('message', { type: 'screen_update', content: status, status, turnId, backgroundTasks: bg }); }
function terminal(w: ChildProcess, ds: DaemonSession, id: string) { w.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: id, status: 'completed' }); }
function exited(w: ChildProcess, code = 1) { Object.assign(w, { exitCode: code, connected: false }); w.emit('exit', code, null); }
let native: DatabaseSync | undefined;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  dataDir = mkdtempSync(join(tmpdir(), 'independent-capacity-runtime-'));
  sessions.clear(); children.splice(0); standalone.value = false; spawned.mockReset(); spawned.mockImplementation(fakeWorker);
  configure(); store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
  resumeExecutionCapacityQueue();
});
afterEach(async () => {
  __testOnly_setSuspendBackingVerifier(undefined);
  native?.close(); native = undefined;
  for (const w of children) if (w.exitCode === null) { Object.assign(w, { killed: true }); exited(w, 0); }
  await vi.advanceTimersByTimeAsync(0);
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_fixture', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
  vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});
describe('independent real worker-pool plus native SQLite probes', () => {
  it('control - explicit close cancels a capacity waiter while a long startup remains reserved', async () => {
    const a = make(1), b = make(2);
    expect(forkWorker(a, 'first', 'first')).toBe(true);
    expect(forkWorker(b, 'cancel-me', 'cancel-me')).toBe(true);
    expect(spawned).toHaveBeenCalledTimes(1);
    const result = await closeSession(b.session.sessionId, { awaitWorkerExit: false });
    expect(result.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(spawned).toHaveBeenCalledTimes(1);
    expect(record(b).phase).toBe('cancelled');
    expect(record(b).history[0].payload.content).toBe('cancel-me');
    expect(held()).toHaveLength(1);
  });
  it('control - repeated ticks and limit reduction do not release startup or background; increase wakes FIFO', async () => {
    const a = make(1), b = make(2), c = make(3);
    forkWorker(a, 'first', 'first'); forkWorker(b, 'second', 'second'); forkWorker(c, 'third', 'third');
    await vi.advanceTimersByTimeAsync(2000);
    expect(spawned).toHaveBeenCalledTimes(1);
    const w = a.worker!; ready(w); await vi.advanceTimersByTimeAsync(0);
    screen(w, 'first', 'working', 2); w.emit('message', { type: 'native_input_consumed', turnId: 'first' });
    terminal(w, a, 'first'); screen(w, 'first', 'idle', 2);
    configure({ totalPerBot: 1 }); await vi.advanceTimersByTimeAsync(3000);
    expect(spawned).toHaveBeenCalledTimes(1); expect(held()).toHaveLength(1);
    screen(w, 'first', 'idle', 0); await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveBeenCalledTimes(2); expect(b.worker).not.toBeNull(); expect(c.worker).toBeNull();
    configure({ totalPerBot: 2, defaultPerInitiator: 2 }); await vi.advanceTimersByTimeAsync(1000);
    expect(spawned).toHaveBeenCalledTimes(3);
  });
  it('regression - close during delayed IPC bootstrap must never dispatch the cancelled opening later', async () => {
    standalone.value = true;
    const a = make(1), b = make(2);
    forkWorker(a, 'cancelled-opening', 'opening'); forkWorker(b, 'next', 'next');
    const w = a.worker!;
    const result = await closeSession(a.session.sessionId, { awaitWorkerExit: false });
    expect(result.ok).toBe(true); expect(held()).toHaveLength(1);
    w.emit('message', { type: 'worker_ipc_ready' }); await vi.advanceTimersByTimeAsync(0);
    const messages = vi.mocked(w.send).mock.calls.map(c => c[0] as any);
    console.log('CANCEL_BOOTSTRAP_MESSAGES', JSON.stringify(messages.map(m => ({ type: m.type, prompt: m.prompt, turnId: m.turnId }))));
    expect(messages.filter(m => m.type === 'init')).toHaveLength(0);
    exited(w, 0); await vi.advanceTimersByTimeAsync(0);
    expect(b.worker).not.toBeNull();
  });
  it('regression - restore must not prove absence from prepared input when the worker spawn was attempted', async () => {
    standalone.value = true;
    const a = make(1), b = make(2); forkWorker(a, 'unacknowledged-startup', 'opening'); forkWorker(b, 'queued', 'queued');
    const w = a.worker!;
    expect(record(a).spawnAttempted).toBe(true); expect(record(a).inFlight[0].state).toBe('prepared');
    store.mutateExecutionCapacity(APP, s => { s.records[a.session.sessionId].bootId = 'pre-crash-boot'; });
    // This is the exact durable pre-restart state, with a live but unacknowledged external endpoint.
    reconcileExecutionCapacityBeforeRestore(store.listSessions());
    console.log('RESTORE_SPAWNED_PRE_ACK', JSON.stringify({ connected: w.connected, killed: w.killed, record: record(a) }));
    expect(record(a).token).toBeDefined();
    expect(record(a).phase).not.toBe('waiting_for_capacity');
    drainExecutionCapacityQueue(); expect(spawned).toHaveBeenCalledTimes(1);
  });
  it('regression - a proven pre-IPC startup exit must release capacity and keep its original input retryable', async () => {
    standalone.value = true;
    const owned: ChildProcess[] = [];
    let alive: Promise<void> = Promise.resolve();
    spawned.mockImplementationOnce(() => {
      const c = spawnTsEvalWithRepoImports("process.send({type:'fixture_alive'}); process.on('message', () => {});", {
        cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      owned.push(c);
      alive = new Promise<void>((resolve, reject) => { c.on('error', reject); c.on('message', (m: any) => { if (m.type === 'fixture_alive') resolve(); }); });
      return c;
    });
    try {
      const a = make(1), b = make(2); forkWorker(a, 'failed-startup', 'head'); forkWorker(b, 'queued', 'queued');
      const w = a.worker!; expect(record(a).inFlight[0].state).toBe('prepared');
      await alive;
      const original = structuredClone(record(a));
      expect(original.workerPid).toBe(w.pid); expect(original.workerProcStart).toBe(readWorkerProcessStart(w.pid));
      expect(original.workerProcStart).toBeTruthy();
      // Ruling om_x100b7f0b0486f0acc1fd129b765be07: pre-IPC failure is not
      // worker-stop proof. This negative arm must remain RED on original 238d.
      failExecutionCapacityStart(APP, a.session.sessionId, original.token!, 'worker_exited_before_input', original.ownerEpoch);
      expect(record(a).token).toBe(original.token); expect(b.worker).toBeNull();
      expect(readWorkerProcessStart(w.pid)).toBe(original.workerProcStart);
      const row = store.getOwnedSession(a.session.sessionId)!;
      // No persistent backing was created before IPC in this actual owned
      // Node fixture. Seal that exact original backing key, never bare absence.
      expect(row.persistentBackendTarget).toBeUndefined();
      const backingKey = JSON.stringify([row.backendType ?? 'pty', row.persistentBackendTarget ?? null]);
      const snapshot = executionCapacityRecoveryReceipt(record(a), row, backingKey);
      const proof = beginExecutionCapacityRecovery(APP, a.session.sessionId, snapshot, getDaemonBootId())!;
      expect(proof).toBeDefined();
      await new Promise<void>(resolve => { w.once('exit', () => resolve()); w.kill('SIGTERM'); });
      expect(readWorkerProcessStart(w.pid)).toBeUndefined();
      expect(store.getOwnedSession(a.session.sessionId)!.persistentBackendTarget).toEqual(row.persistentBackendTarget);
      expect(releaseExecutionCapacityAfterTeardown(APP, a.session.sessionId, original.workerGeneration, original.token, proof)).toBe(true);
      drainExecutionCapacityQueue(); await vi.advanceTimersByTimeAsync(2000);
      console.log('PRE_IPC_EXIT', JSON.stringify({ first: record(a), second: record(b), firstWorker: !!a.worker, spawned: spawned.mock.calls.length }));
      expect(b.worker).not.toBeNull();
      expect(record(a).token).toBeUndefined();
      expect([...record(a).inFlight, ...record(a).pending, ...record(a).history].some(i => i.payload.content === 'failed-startup')).toBe(true);
    } finally {
      await Promise.all(owned.map(c => new Promise<void>(resolve => {
        if (c.exitCode !== null || c.signalCode !== null) return resolve();
        c.once('exit', () => resolve()); c.kill('SIGTERM');
      })));
    }
  });
  it('regression - explicit close after worker exit must release the old token despite runtime generation advancement', async () => {
    const a = make(1), b = make(2); forkWorker(a, 'failed-startup', 'head'); forkWorker(b, 'queued', 'queued');
    const w = a.worker!; const oldGeneration = record(a).workerGeneration;
    exited(w, 1); await vi.advanceTimersByTimeAsync(0);
    expect(a.workerGeneration).toBeGreaterThan(oldGeneration!);
    const result = await closeSession(a.session.sessionId, { awaitWorkerExit: false });
    await vi.advanceTimersByTimeAsync(1000);
    console.log('POST_EXIT_CLOSE', JSON.stringify({ result, runtimeGeneration: a.workerGeneration, oldGeneration, first: record(a), second: record(b) }));
    expect(result.ok).toBe(true); expect(record(a).token).toBeUndefined(); expect(b.worker).not.toBeNull();
  });
  it('regression - a transient terminal journal failure must not leak the slot after idle frames and later ticks', async () => {
    const a = make(1), b = make(2); forkWorker(a, 'first', 'first'); forkWorker(b, 'second', 'second');
    const w = a.worker!; ready(w); await vi.advanceTimersByTimeAsync(0);
    screen(w, 'first', 'working', 0); w.emit('message', { type: 'native_input_consumed', turnId: 'first' });
    expect(record(a).inFlight[0].state).toBe('submitted');
    native = new DatabaseSync(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    const beforeFault = structuredClone(record(a));
    vi.mocked(logger.error).mockClear();
    native.exec("CREATE TRIGGER reject_terminal_journal BEFORE UPDATE ON executing_session_capacity BEGIN SELECT RAISE(ABORT, 'independent-terminal-durable-failure'); END");
    terminal(w, a, 'first'); await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(logger.error).mock.calls.some(args => args.some(arg => String(arg).includes('independent-terminal-durable-failure'))),
      'the real journal fault must be observed before enabling recovery').toBe(true);
    expect(record(a)).toEqual(beforeFault);
    expect(record(b).phase).toBe('waiting_for_capacity');
    expect(b.worker).toBeNull();
    native.exec('DROP TRIGGER reject_terminal_journal');
    screen(w, 'first', 'idle', 0); await vi.advanceTimersByTimeAsync(3000);
    console.log('TERMINAL_WRITE_FAILURE', JSON.stringify({ first: record(a), second: record(b), spawned: spawned.mock.calls.length }));
    expect(b.worker).not.toBeNull(); expect(record(a).token).toBeUndefined();
  });
  for (const mode of ['allowed', 'revoked', 'revoked-legacy'] as const) {
    const revoked = mode !== 'allowed';
    it(`rechecks a fork resume-only caller separately from its immutable creator; revoked=${revoked}${mode === 'revoked-legacy' ? '; legacy row' : ''}`, () => {
      const owner = make(1), waiting = make(2);
      const caller = { requestLarkAppId: APP, requestUserOpenId: 'ou_revocable_caller', senderType: 'user' as const };
      expect(forkWorker(owner, 'holding', 'holding')).toBe(true);
      expect(forkWorker(waiting, 'queued-by-caller', { resume: false, turnId: 'caller-turn', trustedCaller: caller })).toBe(true);
      expect(spawned).toHaveBeenCalledTimes(1);
      expect(waiting.session.creatorOpenId).toBe('ou_origin');
      expect(record(waiting).phase).toBe('waiting_for_capacity');
      expect(record(waiting).pending[0].trustedCaller).toEqual(caller);
      expect(record(waiting).pending[0].payload.trustedCaller).toBeUndefined();
      if (mode === 'revoked-legacy') {
        store.mutateExecutionCapacity(APP, state => { delete state.records[waiting.session.sessionId].pending[0].trustedCaller; });
        store.init(APP); // Reopen the real persisted legacy request, not an in-memory options map.
        expect(record(waiting).pending[0].trustedCaller).toBeUndefined();
      }
      if (revoked) getBot(APP).resolvedBlockedUsers.push(caller.requestUserOpenId);
      getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 2, defaultPerInitiator: 2 };
      drainExecutionCapacityQueue();
      expect(spawned).toHaveBeenCalledTimes(revoked ? 1 : 2);
      expect(record(owner).token).toBeDefined();
      expect(owner.worker).not.toBeNull();
      if (revoked) {
        expect(waiting.worker).toBeNull();
        expect(record(waiting)).toMatchObject({ phase: 'rejected', reason: 'permission_revoked' });
        expect(record(waiting).token).toBeUndefined();
        expect(record(waiting).history[0]).toMatchObject({ turnId: 'caller-turn', outcome: 'rejected', payload: { content: 'queued-by-caller' } });
      } else {
        expect(waiting.worker).not.toBeNull();
        expect(record(waiting).token).toBeDefined();
      }
    });
  }
  it('control - native permission revocation during a wait rejects the exact queued input without killing active work', async () => {
    const a = make(1), b = make(2); forkWorker(a, 'first', 'first'); forkWorker(b, 'revoked', 'revoked');
    getBot(APP).resolvedBlockedUsers.push('ou_origin');
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.worker).not.toBeNull(); expect(b.worker).toBeNull();
    expect(record(b).phase).toBe('rejected'); expect(record(b).reason).toBe('permission_revoked');
    expect(record(b).history[0].payload.content).toBe('revoked'); expect(held()).toHaveLength(1);
  });
  it('regression - verified manual suspend and worker exit must not leave an executing token on the dormant session', async () => {
    const a = make(1), b = make(2); forkWorker(a, 'first', 'first'); forkWorker(b, 'second', 'second');
    const w = a.worker!; ready(w); await vi.advanceTimersByTimeAsync(0);
    screen(w, 'first', 'working', 1); w.emit('message', { type: 'native_input_consumed', turnId: 'first' });
    a.initConfig = { ...a.initConfig!, backendType: 'tmux' };
    // Substitute only the external backend absence probe, never the lifecycle mutation.
    __testOnly_setSuspendBackingVerifier(() => true);
    expect(suspendWorker(a, 'manual_suspended')).toBe(true);
    exited(w, 0); await vi.advanceTimersByTimeAsync(2000);
    console.log('SUSPEND_TOKEN', JSON.stringify({ dormant: a.session.suspendedColdResume, record: record(a), queued: record(b) }));
    expect(record(a).token).toBeUndefined(); expect(b.worker).not.toBeNull();
  });
  it('regression - real surviving pre-ACK Node worker must retain its slot during startup reconciliation', async () => {
    vi.useRealTimers(); standalone.value = true;
    const owned: ChildProcess[] = [];
    spawned.mockImplementation(() => {
      const c = spawnTsEvalWithRepoImports("process.send({type:'fixture_alive'}); process.on('message', () => {});", { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      owned.push(c); return c;
    });
    try {
      const a = make(1); forkWorker(a, 'opening', 'opening'); const old = a.worker!;
      await new Promise<void>((resolve, reject) => { old.on('message', (m: any) => { if (m.type === 'fixture_alive') resolve(); }); old.on('error', reject); });
      expect(record(a).inFlight[0].state).toBe('prepared');
      store.mutateExecutionCapacity(APP, s => { s.records[a.session.sessionId].bootId = 'old-real-process-boot'; });
      reconcileExecutionCapacityBeforeRestore(store.listSessions());
      console.log('REAL_PRE_ACK_RECONCILIATION', JSON.stringify({ pid: old.pid, connected: old.connected, exitCode: old.exitCode, durableToken: record(a).token, phase: record(a).phase, spawned: record(a).spawnAttempted }));
      expect(old.exitCode).toBeNull(); expect(old.connected).toBe(true);
      expect(record(a).token).toBeDefined();
    } finally {
      await Promise.all(owned.map(c => new Promise<void>(resolve => { if (c.exitCode !== null || c.signalCode !== null) return resolve(); c.once('exit', () => resolve()); c.kill('SIGTERM'); })));
      console.log('OWNED_NATIVE_WORKERS_JOINED', JSON.stringify(owned.map(c => ({ pid: c.pid, spawnfile: c.spawnfile, spawnargs: c.spawnargs, exitCode: c.exitCode, signalCode: c.signalCode }))));
      vi.useFakeTimers();
    }
  });
});
