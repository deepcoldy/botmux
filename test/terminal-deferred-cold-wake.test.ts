// 第一个 import：测试围栏未生效时拒绝加载真实 daemon 组件。
import { isInsideDir } from './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { activeSessionKey } from '../src/core/types.js';
import { checkWorkerAdmission } from '../src/core/worker-budget.js';
import { loadBotConfigs, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import { config } from '../src/config.js';
import {
  __testOnly_resetOrdinaryImDeliveries,
  __testOnly_setSuspendBackingVerifier,
  __testOnly_setWorkerSpawner,
  forkWorker,
  initWorkerPool,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import { ensureTerminalWorkerPort } from '../src/core/session-manager.js';
import { terminalViewerHoldsWorker } from '../src/core/terminal-viewer-presence.js';
import { probePersistentBackendTarget } from '../src/core/persistent-backend.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { sweepIdleWorkers, sweepIdleWorkersAsync } from '../src/core/idle-worker-sweeper.js';
import {
  acquireDeviceIsolationFreeze,
  releaseDeviceIsolationFreeze,
  resetDeviceIsolationActivationForTest,
} from '../src/core/device-isolation-activation.js';

// Keep the module boundary Bun-compatible: no vi.hoisted/importOriginal. Only
// the host admission verdict is replaced; fork/retry/attach/presence/sweep are real.
vi.mock('../src/core/worker-budget.js', () => ({
  checkWorkerAdmission: vi.fn(),
  // worker-pool wraps the live config with this env resolver at both admission
  // call sites; a partial mock must supply it or the fork path throws.
  resolveWorkerAdmissionConfig: (config: unknown) => config,
  tierWorkerAdmission: (decision: { allowed: boolean }) => decision.allowed ? 'allowed' : 'marginal',
  formatMemoryBytes: (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`,
}));

if (!isInsideDir(homedir(), process.env.__TEST_DATA_DIR_FENCE)) {
  throw new Error(`refusing to run outside the test fence: HOME=${homedir()}`);
}

const APP_ID = 'local_terminal_deferred_hold';
const tempDirs: string[] = [];
const previousBotsConfig = process.env.BOTS_CONFIG;

function makeFakeWorker() {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.connected = true;
  worker.send = vi.fn();
  worker.kill = vi.fn();
  worker.pid = 12345;
  worker.exitCode = null;
  worker.signalCode = null;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  return worker;
}

function admission(allowed: boolean) {
  return {
    allowed,
    reasons: allowed ? [] : ['available memory 7.5 GiB is below the reserved 8.0 GiB'],
    pressure: {
      totalMemoryBytes: 32 * 1024 ** 3,
      availableMemoryBytes: allowed ? 16 * 1024 ** 3 : 7.5 * 1024 ** 3,
      memoryFullAvg10: 0,
      warnings: [],
    },
    policy: {
      memoryAdmissionEnabled: true,
      minAvailableMemoryBytes: 8 * 1024 ** 3,
      maxMemoryFullAvg10: 20,
      minAvailableMemorySource: 'default',
      maxMemoryFullAvg10Source: 'default',
    },
  } as const;
}

function setupDeferredColdWake() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-terminal-deferred-hold-'));
  tempDirs.push(root);
  const botsPath = join(root, 'bots.json');
  writeFileSync(botsPath, JSON.stringify([{
    larkAppId: APP_ID,
    apiOnly: true,
    cliId: 'codex',
    backendType: 'tmux',
  }]));
  process.env.BOTS_CONFIG = botsPath;
  for (const config of loadBotConfigs()) registerBot(config);

  sessionStore.init(APP_ID, { owner: true });
  const session = sessionStore.createSession('oc_terminal_hold', 'om_terminal_hold', 'terminal hold', 'group', 'thread');
  session.backendType = 'tmux';
  session.cliSessionId = 'native-terminal-hold';
  session.suspendedColdResume = true;
  session.persistentBackendTarget = {
    backendType: 'tmux',
    sessionName: `bmx-${session.sessionId.slice(0, 8)}`,
    socketName: 'terminal-deferred-hold',
    socketRoot: root,
  };
  session.workingDir = root;
  sessionStore.updateSession(session);
  vi.spyOn(TmuxBackend, 'probeSession').mockReturnValue('missing');
  expect(probePersistentBackendTarget(session.persistentBackendTarget)).toBe('missing');

  const ds = {
    session,
    larkAppId: APP_ID,
    chatId: session.chatId,
    chatType: 'group',
    scope: 'thread',
    workingDir: root,
    worker: null,
    workerPort: null,
    workerToken: null,
    hasHistory: true,
    lastMessageAt: Date.now() - 80_000,
    spawnedAt: Date.now(),
    lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
  const busy = {
    ...ds,
    session: { ...session, sessionId: 'sess-busy-terminal-hold' },
    worker: makeFakeWorker(),
    lastScreenStatus: 'working',
    lastMessageAt: Date.now(),
  } as DaemonSession;
  const sessions = new Map([[activeSessionKey(ds), ds], ['busy', busy]]);
  setActiveSessionsRegistry(sessions);

  const spawner = vi.fn(() => makeFakeWorker());
  __testOnly_setWorkerSpawner(spawner as any);
  __testOnly_setSuspendBackingVerifier(() => true);
  initWorkerPool({
    sessionReply: vi.fn(async () => 'om_reply'),
    getSessionWorkingDir: () => root,
    getActiveCount: () => sessions.size,
    closeSession: vi.fn(),
    loadScheduledTaskForIdentity: () => undefined,
  });
  // No shared-opening probe precedes this terminal wake: first fork is marginal,
  // then the delayed recheck and the re-entered fork are both allowed.
  vi.mocked(checkWorkerAdmission).mockReturnValueOnce(admission(false));
  vi.mocked(checkWorkerAdmission).mockReturnValue(admission(true));
  return { ds, busy, sessions, spawner };
}

async function advanceUntilSpawn(spawner: ReturnType<typeof vi.fn>): Promise<void> {
  for (let elapsed = 0; elapsed <= 2_100 && spawner.mock.calls.length === 0; elapsed += 10) {
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(spawner).toHaveBeenCalledOnce();
}

async function finishTerminalPort(ds: DaemonSession, pending: Promise<number | undefined>): Promise<void> {
  ds.workerPort = 47_111;
  await vi.advanceTimersByTimeAsync(100);
  expect(await pending).toBe(47_111);
}

beforeEach(() => {
  resetDeviceIsolationActivationForTest();
  vi.useFakeTimers();
});

afterEach(() => {
  __testOnly_resetOrdinaryImDeliveries();
  resetDeviceIsolationActivationForTest();
  __testOnly_setWorkerSpawner();
  __testOnly_setSuspendBackingVerifier();
  setActiveSessionsRegistry(undefined);
  sessionStore.init(APP_ID, { owner: false });
  __testOnly_resetBotRegistry();
  if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = previousBotsConfig;
  rmSync(join(config.session.dataDir, 'feedback-maintenance.json'), { force: true });
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('terminal cold wake through deferred memory admission', () => {
  for (const [kind, sweep] of [
    ['sync', sweepIdleWorkers],
    // Inject only the async scheduler: setImmediate and fake-timer advancement
    // are not portable across both runners. Candidate rechecks and kill logic run.
    ['async', (sessions: Map<string, DaemonSession>, opts: { maxLiveWorkers: number; now: number }) =>
      sweepIdleWorkersAsync(sessions, opts, () => Promise.resolve())],
  ] as const) {
    it(`${kind}: holds the actual deferred worker until the handshake expires`, async () => {
      const { ds, sessions, spawner } = setupDeferredColdWake();
      const pendingPort = ensureTerminalWorkerPort(ds);
      await vi.advanceTimersByTimeAsync(0);
      expect(ds.worker).toBeNull();
      expect(checkWorkerAdmission).toHaveBeenCalledOnce();
      expect(spawner).not.toHaveBeenCalled();

      await advanceUntilSpawn(spawner);
      expect(ds.worker).toBeDefined();
      await finishTerminalPort(ds, pendingPort);

      expect(terminalViewerHoldsWorker(ds.worker, Date.now())).toBe(true);
      expect(await sweep(sessions, { maxLiveWorkers: 1, now: Date.now() })).toEqual([]);

      await vi.advanceTimersByTimeAsync(50_001);
      expect(terminalViewerHoldsWorker(ds.worker, Date.now())).toBe(false);
      // The async sweep result carries the suspended worker generation for the
      // daemon's generation-matched auto-compact teardown; the sync sweep keeps
      // the historical two-field result shape.
      const expectedSuspended = kind === 'async'
        ? [{ sessionId: ds.session.sessionId, reason: 'live_worker_cap', workerGeneration: ds.workerGeneration }]
        : [{ sessionId: ds.session.sessionId, reason: 'live_worker_cap' }];
      expect(await sweep(sessions, { maxLiveWorkers: 1, now: Date.now() })).toEqual(expectedSuspended);
    });
  }
});

describe('terminal hold survives an earlier deferred request for the same session', () => {
  it('merges into an ordinary fork queued by device isolation', async () => {
    // This case controls the barrier explicitly and never advances a clock;
    // real short timers avoid runner-specific setImmediate/fake-clock semantics.
    vi.useRealTimers();
    const { ds, sessions, spawner } = setupDeferredColdWake();
    vi.mocked(checkWorkerAdmission).mockReset();
    vi.mocked(checkWorkerAdmission).mockReturnValue(admission(true));
    const acquired = acquireDeviceIsolationFreeze({
      nonce: 'terminal-hold-test', inventoryGeneration: 'inventory-1', now: Date.now(),
    });
    if (!acquired.ok) throw new Error('expected to acquire the device freeze');

    expect(forkWorker(ds, 'first-device-input', { resume: true, turnId: 'om_device_first' })).toBe(true);
    const pendingPort = ensureTerminalWorkerPort(ds);
    expect(ds.worker).toBeNull();
    expect(spawner).not.toHaveBeenCalled();

    expect(releaseDeviceIsolationFreeze({
      nonce: acquired.lease.nonce, leaseId: acquired.lease.leaseId, now: Date.now(),
    })).toBe(true);
    await vi.waitFor(() => expect(spawner).toHaveBeenCalledOnce(), { timeout: 1_000, interval: 10 });
    expect(ds.initConfig?.prompt).toBe('first-device-input');
    ds.workerPort = 47_111;
    expect(await pendingPort).toBe(47_111);

    expect(terminalViewerHoldsWorker(ds.worker, Date.now())).toBe(true);
    expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 1, now: Date.now() })).toEqual([]);
  });

  it('merges into an ordinary fork that wins the shared marginal retry', async () => {
    const { ds, sessions, spawner } = setupDeferredColdWake();
    vi.mocked(checkWorkerAdmission).mockReset();
    // The ordinary fork and the terminal wake both see marginal memory and share
    // one retry; its recheck and the winning re-entry are then allowed.
    vi.mocked(checkWorkerAdmission).mockReturnValueOnce(admission(false));
    vi.mocked(checkWorkerAdmission).mockReturnValueOnce(admission(false));
    vi.mocked(checkWorkerAdmission).mockReturnValue(admission(true));

    expect(forkWorker(ds, 'first-marginal-input', { resume: true, turnId: 'om_marginal_first' })).toBe(true);
    const pendingPort = ensureTerminalWorkerPort(ds);
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.worker).toBeNull();
    expect(spawner).not.toHaveBeenCalled();

    await advanceUntilSpawn(spawner);
    expect(ds.initConfig?.prompt).toBe('first-marginal-input');
    await finishTerminalPort(ds, pendingPort);

    expect(terminalViewerHoldsWorker(ds.worker, Date.now())).toBe(true);
    expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 1, now: Date.now() })).toEqual([]);
  });
});

describe('terminal hold request settlement', () => {
  it('does not protect an ordinary worker after a terminal fork was refused', async () => {
    const { ds, sessions, spawner } = setupDeferredColdWake();
    vi.mocked(checkWorkerAdmission).mockReset();
    vi.mocked(checkWorkerAdmission).mockReturnValue(admission(true));
    const controlPath = join(config.session.dataDir, 'feedback-maintenance.json');
    writeFileSync(controlPath, JSON.stringify({
      migrationId: 'terminal-hold-refusal', state: 'frozen', generation: 1,
    }));

    expect(await ensureTerminalWorkerPort(ds)).toBeUndefined();
    expect(spawner).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();

    rmSync(controlPath, { force: true });
    expect(forkWorker(ds, '', true)).toBe(true);
    expect(spawner).toHaveBeenCalledOnce();
    expect(terminalViewerHoldsWorker(ds.worker, Date.now())).toBe(false);
    expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 1, now: Date.now() })).toEqual([
      { sessionId: ds.session.sessionId, reason: 'live_worker_cap' },
    ]);
  });
});
