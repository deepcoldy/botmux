import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as botRegistry from '../src/bot-registry.js';
import * as workerBudget from '../src/core/worker-budget.js';
import * as workerPool from '../src/core/worker-pool.js';
import { triggerSessionTurn, reconcileIdempotencyLeasesOnBoot } from '../src/core/trigger-session.js';
import * as sessionStore from '../src/services/session-store.js';
import * as asyncStore from '../src/services/async-trigger-store.js';
import type { DaemonSession } from '../src/core/types.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';

const APP = 'trigger-env-capacity';
const ENV = { PROVIDER_API_KEY: 'request-key' };
const activeSessions = new Map<string, DaemonSession>();
const originalDataDir = config.session.dataDir;
let dir: string;
let bot: botRegistry.BotConfig;
const children: any[] = [];
const spawn = vi.fn(() => {
  const child = Object.assign(new EventEmitter(), {
    killed: false, connected: true, exitCode: null, signalCode: null,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    send: vi.fn(() => true), kill: vi.fn(() => true),
  });
  children.push(child);
  return child as any;
});

function post(key: string, keyed = true): Promise<TriggerResponse> {
  const request: TriggerRequest = {
    source: { type: 'webhook' },
    target: { kind: 'turn', botId: APP },
    instruction: 'Run the queued task',
    envelope: { format: 'text', sourceName: 'capacity fixture', trusted: false },
    options: { asyncReturnSessionId: true, ...(keyed ? { idempotencyKey: key } : {}) },
  };
  return triggerSessionTurn(request, { larkAppId: APP, activeSessions, triggerEnv: ENV });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-06T03:00:00Z'));
  dir = mkdtempSync(join(tmpdir(), 'trigger-env-capacity-'));
  config.session.dataDir = dir;
  vi.stubEnv('SESSION_DATA_DIR', dir);
  activeSessions.clear();
  children.length = 0;
  spawn.mockClear();
  bot = {
    apiOnly: true, cliId: 'claude-code', larkAppId: APP, larkAppSecret: '',
    defaultWorkingDir: dir,
    executionConcurrency: { enabled: true, defaultPerInitiator: 2, totalPerBot: 1, maxWaitMs: 20_000 },
  };
  vi.spyOn(botRegistry, 'getBot').mockImplementation(() => ({ config: bot, botName: 'Fixture', botOpenId: 'ou_fixture' } as any));
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockImplementation(() => workerBudget.evaluateWorkerAdmission({
    totalMemoryBytes: 16 * 1024 ** 3, availableMemoryBytes: 8192 * 2 ** 20,
    totalMemorySource: 'host', availableMemorySource: 'host', memoryFullAvg10Source: 'host', warnings: [],
  }));
  sessionStore.init(APP);
  workerPool.initWorkerPool({
    larkAppId: APP, sessionReply: async () => '', getSessionWorkingDir: () => dir,
    getActiveCount: () => 0, closeSession: async () => {}, onWorkerGenerationRetired: async () => {},
  });
  workerPool.setActiveSessionsRegistry(activeSessions);
  workerPool.resumeExecutionCapacityQueue();
  workerPool.__testOnly_setWorkerSpawner(spawn);
});

afterEach(() => {
  for (const child of children) Object.assign(child, { killed: true, connected: false, exitCode: 0 });
  workerPool.__testOnly_setWorkerSpawner();
  workerPool.setActiveSessionsRegistry(undefined);
  workerPool.initWorkerPool({ sessionReply: async () => '', getSessionWorkingDir: () => dir, getActiveCount: () => 0, closeSession: () => {} });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  config.session.dataDir = originalDataDir;
  sessionStore.init(APP);
  rmSync(dir, { recursive: true, force: true });
});

it.each(['credentials', 'missingEnv'] as const)('settles a queued env turn after late launch refusal (%s)', async change => {
  const busy = await post('busy');
  const busySession = [...activeSessions.values()].find(ds => ds.session.sessionId === busy.target?.sessionId)!;
  busySession.worker!.emit('message', { type: 'worker_ipc_ready' });
  expect(spawn).toHaveBeenCalledOnce();

  const queued = await post('waiting');
  const waiting = [...activeSessions.values()].find(ds => ds.session.sessionId === queued.target?.sessionId)!;
  const record = () => sessionStore.readExecutionCapacityState(APP)?.records[waiting.session.sessionId];
  expect(queued.action).toBe('queued');
  expect(record()?.phase).toBe('waiting_for_capacity');

  if (change === 'credentials') bot.credentialsSourceDir = dir;
  else waiting.triggerEnv = undefined;
  bot.executionConcurrency!.totalPerBot = 2;
  workerPool.drainExecutionCapacityQueue();
  await vi.advanceTimersByTimeAsync(0);

  expect(record()?.token).toBeUndefined();
  expect(asyncStore.lookup(waiting.session.sessionId, queued.triggerId!)?.result.status).toBe('failed');
  expect(await post('waiting')).toMatchObject({ ok: false, state: 'failed', idempotent: true, triggerId: queued.triggerId });
  await vi.advanceTimersByTimeAsync(21_000);
  expect(await post('waiting')).toMatchObject({ state: 'failed', idempotent: true });
  expect(spawn).toHaveBeenCalledOnce();
});

it.each([false, true])('settles a queued env refusal after a daemon restart (keyed=%s)', async keyed => {
  const busy = await post('busy-restart', keyed);
  const busySession = [...activeSessions.values()].find(ds => ds.session.sessionId === busy.target?.sessionId)!;
  busySession.worker!.emit('message', { type: 'worker_ipc_ready' });
  const queued = await post('waiting-restart', keyed);
  const waiting = [...activeSessions.values()].find(ds => ds.session.sessionId === queued.target?.sessionId)!;
  const waitingId = waiting.session.sessionId;
  expect(asyncStore.lookup(waitingId, queued.triggerId!)?.result.status).toBe('pending');

  // Rebuild every runtime owner from the real SQLite rows. In particular, the
  // in-memory async map and executionCapacityWaiterOptions must not survive.
  sessionStore.init(APP);
  let restoredEntries = [...activeSessions.entries()].map(([key, ds]) => {
    const session = sessionStore.getSessionFresh(ds.session.sessionId)!;
    const restored = {
      ...ds, session, worker: null, triggerEnv: undefined,
      asyncTriggerResults: undefined, idempotentAsyncTurns: undefined,
    } as DaemonSession;
    return [key, restored] as const;
  });
  activeSessions.clear();
  workerPool.initWorkerPool({
    larkAppId: APP, sessionReply: async () => '', getSessionWorkingDir: () => dir,
    getActiveCount: () => 0, closeSession: async () => {}, onWorkerGenerationRetired: async () => {},
  });
  workerPool.setActiveSessionsRegistry(activeSessions);
  // Match daemon boot order: previous-boot idempotency leases converge before
  // capacity restore. Unkeyed async requests have no lease to converge.
  const quarantined = await reconcileIdempotencyLeasesOnBoot(APP, 'restart-boot');
  restoredEntries = restoredEntries.filter(([, ds]) => !quarantined.has(ds.session.sessionId));
  for (const [key, ds] of restoredEntries) activeSessions.set(key, ds);
  bot.executionConcurrency!.totalPerBot = 2;
  workerPool.reconcileExecutionCapacityBeforeRestore(restoredEntries.map(([, ds]) => ds.session));
  workerPool.resumeExecutionCapacityQueue();
  await vi.advanceTimersByTimeAsync(0);

  if (!keyed) {
    expect(sessionStore.readExecutionCapacityState(APP)?.records[waitingId]).toMatchObject({
      phase: 'rejected', reason: 'capacity_fork_rejected',
    });
  }
  expect(spawn).toHaveBeenCalledOnce();
  expect(asyncStore.lookup(waitingId, queued.triggerId!)?.result.status).toBe('failed');
  if (keyed) {
    expect(await post('waiting-restart')).toMatchObject({ state: 'failed', idempotent: true });
    expect(spawn).toHaveBeenCalledOnce();
  }
});
