import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';

let dataDir: string;
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerBot } from '../src/bot-registry.js';
const { spawnWorkerMock } = vi.hoisted(() => ({ spawnWorkerMock: vi.fn() }));
vi.mock('../src/core/self-spawn.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: (...args: unknown[]) => spawnWorkerMock(...args),
}));
vi.mock('../src/core/worker-budget.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
// These synthetic workers speak the supported legacy/unscoped IPC protocol.
// Contract-envelope validation remains real in session-lifecycle-start controls;
// this fixture substitutes only that external protocol endpoint, not capacity.
vi.mock('../src/core/session-controller.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-controller.js')>(),
  controllerForSession: () => undefined,
}));
import { initWorkerPool, sendWorkerInput, setActiveSessionsRegistry, forkWorker, drainExecutionCapacityQueue } from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';

const sessions = new Map<string, DaemonSession>();
const botConfig = () => ({ larkAppId: 'local_capacity_test', larkAppSecret: '', apiOnly: true, cliId: 'codex' as const });
function makeSession(index: number, creator = 'ou_capacity_creator'): DaemonSession {
  const session = sessionStore.createSession(`oc_capacity_${index}`, `om_root_${index}`, `task-${index}`, 'group', 'thread');
  session.larkAppId = 'local_capacity_test';
  session.creatorOpenId = creator;
  sessionStore.updateSession(session);
  const worker = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(() => true), pid: 12345 }) as unknown as ChildProcess;
  const ds = { session, worker, larkAppId: session.larkAppId, chatId: session.chatId, chatType: 'group', scope: 'thread',
    workerPort: null, workerToken: null, hasHistory: true, lastScreenStatus: 'idle', spawnedAt: 0, lastMessageAt: 0 } as DaemonSession;
  sessions.set(session.sessionId, ds);
  return ds;
}
function sentCount(rows: DaemonSession[]): number {
  return rows.reduce((count, ds) => count + vi.mocked(ds.worker!.send).mock.calls.length, 0);
}
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-execution-capacity-'));
  sessions.clear();
  registerBot(botConfig());
  sessionStore.init('local_capacity_test');
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
});
afterEach(() => { setActiveSessionsRegistry(undefined); rmSync(dataDir, { recursive: true, force: true }); });

describe('executing-session capacity ingress', () => {
  it('keeps legacy idle-worker execution unbounded when the policy is unset', () => {
    const rows = Array.from({ length: 5 }, (_, index) => makeSession(index));
    for (const [index, ds] of rows.entries()) expect(sendWorkerInput(ds, `task-${index}`, `om_capacity_${index}`)).toBe(true);
    expect(sentCount(rows)).toBe(5);
  });
  it('reserves at most three executions for one creator across 100 idle sessions and chats', () => {
    registerBot({ ...botConfig(), executionConcurrency: { enabled: true, defaultPerInitiator: 3, totalPerBot: 3 } } as any);
    const rows = Array.from({ length: 100 }, (_, index) => makeSession(index));
    for (const [index, ds] of rows.entries()) expect(sendWorkerInput(ds, `task-${index}`, `om_capacity_${index}`)).toBe(true);
    expect(sentCount(rows)).toBe(3);
  });
  it('caps 100 synchronous startup reservations before any worker can report ready', () => {
    registerBot({ ...botConfig(), executionConcurrency: { enabled: true, defaultPerInitiator: 3, totalPerBot: 3 } });
    spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
      pid: 99999999, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }));
    const rows = Array.from({ length: 100 }, (_, index) => makeSession(index));
    for (const [index, ds] of rows.entries()) {
      ds.worker = null;
      expect(forkWorker(ds, `startup-${index}`, `om_startup_${index}`)).toBe(true);
    }
    expect(spawnWorkerMock).toHaveBeenCalledTimes(3);
  });
  it('retains capacity through native input ACK and main completion until background work ends', async () => {
    vi.useFakeTimers();
    registerBot({ ...botConfig(), executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 } });
    spawnWorkerMock.mockClear();
    spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
      pid: 99999999, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }));
    const first = makeSession(0);
    const second = makeSession(1);
    first.worker = second.worker = null;
    forkWorker(first, 'first', 'om_first');
    forkWorker(second, 'second', 'om_second');
    const child = first.worker!;
    child.emit('message', { type: 'worker_ipc_ready' });
    child.emit('message', { type: 'ready', port: 1234, token: 'synthetic', cliId: 'codex', cliVersion: 'test' });
    await vi.advanceTimersByTimeAsync(0);
    child.emit('message', { type: 'screen_update', content: 'working', status: 'working', turnId: 'om_first', backgroundTasks: 1 });
    child.emit('message', { type: 'native_input_consumed', turnId: 'om_first' });
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    child.emit('message', { type: 'turn_terminal', sessionId: first.session.sessionId, turnId: 'om_first', status: 'completed' });
    await vi.advanceTimersByTimeAsync(0);
    child.emit('message', { type: 'screen_update', content: 'background', status: 'idle', turnId: 'om_first', backgroundTasks: 1 });
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    child.emit('message', { type: 'screen_update', content: 'done', status: 'idle', turnId: 'om_first', backgroundTasks: 0 });
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    expect(second.session.executionCapacity?.phase).not.toBe('waiting_for_capacity');
    vi.useRealTimers();
  });
});
