import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { BoundedLogFile } from '../src/utils/bounded-log-file.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import type { RuntimeIdentity } from '../src/services/session-contract.js';
import { chmodSync, existsSync, mkdtempSync, truncateSync, statSync, rmSync, writeFileSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { assertNotAssistantModeBot, createEphemeralPool, buildGoalCommand, GOAL_COMMAND, spawnWorkerFactory, v3WorkerBackendType } from '../src/workflows/v3/ephemeral-pool.js';
import { config } from '../src/config.js';
import { GOAL_COMMAND_OBJECTIVE, GOAL_ENV, isBotmuxGoalObjective, V3_NATIVE_GOAL_COMMAND_CLIS, type RunNodeRequest } from '../src/workflows/v3/contract.js';
import { sendWorkerControlMessage, syntheticSessionUuid, type WorkerHandle, type WorkerProcessFactory, type WorkerSpawnOptions } from '../src/workflows/shared/worker-process.js';
import { readV3AttemptWorkerFence } from '../src/workflows/v3/worker-fence.js';
import { botToSnapshot, parseFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { getBot, loadBotConfigsCached, registerBot, __testOnly_resetBotRegistry, type BotConfig } from '../src/bot-registry.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { findV3EphemeralLarkIdentity } from '../src/workflows/v3/ephemeral-lark-identity.js';
import { prepareLarkToolEnv } from '../src/core/lark-tool-binding.js';
import { sessionIdentityBinDir } from '../src/core/cli-identity.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { processLockReason } from '../src/core/overload-process-guard.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { PersistentBackendTarget } from '../src/adapters/backend/types.js';

// The default factory delegates to self-spawn's spawnWorker, which is the only
// path that gets the compiled-binary case right. Mock node:child_process so we
// can observe WHICH primitive it reaches (fork vs spawn) without launching a
// real process; the scripted-worker tests below inject their own factory and
// never touch these mocks.
const childProcessMock = vi.hoisted(() => {
  const makeFakeChild = () => {
    const child: any = new EventEmitter();
    child.pid = 4321;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.send = vi.fn();
    child.kill = vi.fn();
    return child;
  };
  return {
    fork: vi.fn(() => makeFakeChild()),
    spawn: vi.fn(() => makeFakeChild()),
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, fork: childProcessMock.fork, spawn: childProcessMock.spawn };
});


let dir: string;
const originalDataDir = config.session.dataDir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wf-v3-pool-'));
  config.session.dataDir = join(dir, 'data');
  vi.stubEnv('SESSION_DATA_DIR', config.session.dataDir);
  // Default-path nodes come from the run's bots.json, so the node bot that
  // request() names must be configured there (tests may overwrite this file).
  // Its profile differs from request()'s snapshot, so folder-trust seeding
  // stays out of tests that do not exercise it.
  const botsPath = join(dir, 'bots.json');
  writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code',
    cliConfigDir: join(dir, 'fixture-profile') }]));
  vi.stubEnv('BOTS_CONFIG', botsPath);
});

afterEach(() => {
  config.session.dataDir = originalDataDir;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

// A v3 attempt runs on a SYNTHETIC session id with no persistent row, so
// sessionStore.closeSession() never runs for it: the pool must reclaim the
// attempt's skill manifest + runtime-skills snapshot once the worker process
// has really exited — on every outcome — and never earlier.
describe('v3 ephemeral pool reclaims the attempt\'s skill snapshot on worker exit', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = join(dir, 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const plant = (req: RunNodeRequest) => {
    const sid = syntheticSessionUuid(`v3-${req.runId}-${req.attemptId}`);
    const snapshotFile = join(dataDir, 'runtime-skills', sid, 'snapshot', 'deploy', 'SKILL.md');
    const manifest = join(dataDir, 'skill-manifests', `${sid}.json`);
    mkdirSync(dirname(snapshotFile), { recursive: true });
    writeFileSync(snapshotFile, '# Deploy');
    mkdirSync(dirname(manifest), { recursive: true });
    writeFileSync(manifest, '{}');
    return {
      present: () => existsSync(snapshotFile) && existsSync(manifest),
      gone: () => !existsSync(join(dataDir, 'runtime-skills', sid)) && !existsSync(manifest),
    };
  };
  const pool = (worker: WorkerHandle) => createEphemeralPool({
    factory: { spawn: () => worker }, workerPath: '/tmp/worker.js', quiesceMs: 1,
    cancelGraceMs: 10_000, resolveLarkAppSecret: () => 'secret',
  });

  it('ok: kept while the outcome is claimed, removed once the worker exits', async () => {
    const req = request();
    const files = plant(req);
    const worker = new ScriptedWorker();
    const running = pool(worker).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'u', turnId: 't' });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    expect(files.present()).toBe(true); // claimed, but the worker has not exited yet
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'ok' });
    expect(files.gone()).toBe(true);
  });

  it('fail: removed on worker exit', async () => {
    const req = request();
    const files = plant(req);
    const worker = new ScriptedWorker();
    const running = pool(worker).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'claude_exit', code: 1, signal: null });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    expect(files.present()).toBe(true);
    worker.emitExit(1);
    await expect(running).resolves.toMatchObject({ status: 'fail' });
    expect(files.gone()).toBe(true);
  });

  it('cancelled: kept through the cancel request, removed once the worker exits', async () => {
    const req = request();
    const files = plant(req);
    const worker = new ScriptedWorker();
    const ac = new AbortController();
    const running = pool(worker).runNode({ ...req, cancelSignal: ac.signal });
    await worker.waitForInit();
    ac.abort('user-requested');
    await new Promise((resolve) => setImmediate(resolve));
    expect(worker.kills).toContain('SIGINT');
    expect(files.present()).toBe(true);
    worker.emitExit(130);
    await expect(running).resolves.toMatchObject({ status: 'cancelled' });
    expect(files.gone()).toBe(true);
  });

  it('bind failure: removed after the drained outer close', async () => {
    const req = request();
    const files = plant(req);
    const worker = new UnbindableWorker();
    const running = pool(worker).runNode(req);
    await waitFor(() => worker.closeRequested);
    expect(files.present()).toBe(true);
    worker.emit('close', 1);
    await expect(running).rejects.toThrow(/process identity/);
    expect(files.gone()).toBe(true);
  });

  it('only touches its own synthetic session (a sibling attempt\'s snapshot stays)', async () => {
    const req = request();
    const other = plant({ ...req, attemptId: 'research/attempts/002' });
    const files = plant(req);
    const worker = new ScriptedWorker();
    const running = pool(worker).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'claude_exit', code: 0, signal: null });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);
    await running;
    expect(files.gone()).toBe(true);
    expect(other.present()).toBe(true);
  });
});

describe('v3 ephemeral pool broken IPC during teardown (#5515)', () => {
  const epipeError = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });

  it('sendWorkerControlMessage contains a synchronous EPIPE throw', () => {
    const send = vi.fn(() => { throw epipeError(); });
    const worker = { connected: true, send } as unknown as WorkerHandle;
    expect(() => sendWorkerControlMessage(worker, { type: 'close' })).not.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sendWorkerControlMessage passes an error callback so late EPIPE cannot become an unhandled rejection', async () => {
    const send = vi.fn((_message: unknown, callback?: (error?: Error | null) => void) => {
      queueMicrotask(() => callback?.(epipeError()));
    });
    const worker = { connected: true, send } as unknown as WorkerHandle;
    expect(() => sendWorkerControlMessage(worker, { type: 'close' })).not.toThrow();
    expect(send).toHaveBeenCalledWith({ type: 'close' }, expect.any(Function));
    // Let the microtask-delivered failure settle; the callback must swallow it.
    await new Promise((resolve) => setTimeout(resolve, 5));
  });

  it('sendWorkerControlMessage skips the write when the channel is definitively closed', () => {
    const send = vi.fn();
    sendWorkerControlMessage({ connected: false, send } as unknown as WorkerHandle, { type: 'close' });
    expect(send).not.toHaveBeenCalled();
  });

  it('sendWorkerControlMessage still writes when connected is absent (scripted/fake handles)', () => {
    const send = vi.fn();
    sendWorkerControlMessage({ send } as unknown as WorkerHandle, { type: 'close' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([['sync-throw'], ['async-epipe']] as const)(
    'abort still settles cancelled when close IPC fails via %s',
    async (mode) => {
      const req = request();
      const worker = new ScriptedWorker({ closeSendFailure: mode });
      const ac = new AbortController();
      const running = createEphemeralPool({
        factory: { spawn: () => worker }, workerPath: '/tmp/worker.js', quiesceMs: 1,
        cancelGraceMs: 10_000, resolveLarkAppSecret: () => 'secret',
      }).runNode({ ...req, cancelSignal: ac.signal });
      await worker.waitForInit();
      ac.abort('test-cancel');
      await waitFor(() => worker.kills.includes('SIGINT'));
      // The close send must carry an error sink (Node-only behavior without a
      // callback turns a late EPIPE into an unhandled rejection).
      expect(worker.closeRequests).toBeGreaterThanOrEqual(1);
      expect(worker.closeCallbacks).toBe(worker.closeRequests);
      worker.emitExit(130);
      await expect(running).resolves.toMatchObject({ status: 'cancelled' });
    },
  );
});

describe('v3 ephemeral pool contract replies survive a broken IPC channel (#5515)', () => {
  // The #5515 recurrence that motivated the helper escaped through the
  // runtime_contract_reserved / runtime_contract_assigned replies emitted from
  // the message listener, not sendClose. These drive the REAL pool through its
  // init → binding exchange and inject EPIPE at each reply site.
  const runBindingPool = (worker: ScriptedWorker) => {
    const ac = new AbortController();
    const running = createEphemeralPool({
      factory: { spawn: () => worker }, workerPath: '/tmp/worker.js', quiesceMs: 1,
      cancelGraceMs: 10_000, resolveLarkAppSecret: () => 'secret',
    }).runNode({ ...request(), cancelSignal: ac.signal });
    return { ac, running };
  };

  it.each([
    ['reserved', 'sync-throw'],
    ['reserved', 'async-epipe'],
    ['assigned', 'sync-throw'],
    ['assigned', 'async-epipe'],
  ] as const)(
    '%s contract reply %s EPIPE is contained, carries an error sink, and settles via outer close',
    async (target, mode) => {
      const worker = new ScriptedWorker({ contractReplyFailure: { target, mode } });
      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
      process.on('unhandledRejection', onUnhandledRejection);
      const { ac, running } = runBindingPool(worker);
      try {
        // The binding exchange (and thus both replies) happens inside init.
        await Promise.race([
          worker.waitForInit(),
          new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('init/binding did not settle')), 3000)),
        ]);
        const wantedType = target === 'reserved' ? 'runtime_contract_reserved' : 'runtime_contract_assigned';
        const reply = worker.contractReplies.find(r => r.type === wantedType);
        expect(reply, `${wantedType} reply must actually be sent`).toBeDefined();
        // Every contract reply must attach the Node error sink: without it a
        // late EPIPE becomes an unhandled rejection (the #5515 CI failure).
        expect(worker.contractReplies.length).toBeGreaterThanOrEqual(2);
        expect(worker.contractReplies).toEqual(expect.arrayContaining([
          { type: 'runtime_contract_reserved', callback: true },
          { type: 'runtime_contract_assigned', callback: true },
        ]));
        // Drain the microtask-delivered async EPIPE.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandledRejections).toEqual([]);
        // The contained failure must not have settled/rejected the run early.
        await new Promise((resolve) => setImmediate(resolve));
        ac.abort('test-cancel');
        await waitFor(() => worker.kills.includes('SIGINT'));
        worker.emitExit(130);
        await expect(running).resolves.toMatchObject({ status: 'cancelled' });
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
        worker.emitExit(130);
        await running.catch(() => { /* assertion above owns the result */ });
      }
    },
  );
});

describe('v3 ephemeral pool persistent backend target handshake (#6675)', () => {
  it('durably records the effective tmux target before ACK, then completes the goal orchestration', async () => {
    const target = { backendType: 'tmux' as const, sessionName: 'bmx-v3-target', socketName: 'v3-private' };
    // Match worker.ts ordering: this is emitted inside init, after the runtime
    // reservation starts but BEFORE runtime_binding, CLI spawn, and ready.
    const worker = new ScriptedWorker({ targetBeforeBinding: { target, persistId: 'persist-current' } });
    const req = request();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', quiesceMs: 1,
      cancelGraceMs: 10_000, resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();

    expect(worker.targetAcks).toEqual([{ persistId: 'persist-current', callback: true }]);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({
      phase: 'active', persistentBackendTarget: target,
    });
    expect(statSync(join(req.attemptDir, '.worker-fence.json')).mode & 0o777).toBe(0o600);

    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    expect(worker.rawInputs).toHaveLength(1);
    worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'u', turnId: 't' });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'ok' });
  });

  it('deduplicates persistence state on retries, accepts a current-worker update, and rejects an old generation', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    const first: PersistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-current', socketName: 'one' };

    worker.emitMessage({ type: 'persistent_backend_target', target: first, persistId: 'same-request' });
    worker.emitMessage({ type: 'persistent_backend_target', target: first, persistId: 'same-request' });
    expect(worker.targetAcks.map(ack => ack.persistId)).toEqual(['same-request', 'same-request']);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ persistentBackendTarget: first });
    expect(worker.rawInputs).toEqual([]);

    const updated: PersistentBackendTarget = { ...first, socketName: 'two', socketRoot: join(dir, 'tmux') };
    worker.emitMessage({ type: 'persistent_backend_target', target: updated, persistId: 'updated-request' });
    expect(worker.targetAcks.at(-1)?.persistId).toBe('updated-request');
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ persistentBackendTarget: updated });

    const currentScope = worker.contractScope!;
    const staleScope = new WorkerSessionEventScope(currentScope.session, {
      ...currentScope.worker,
      generation: currentScope.worker.generation - 1,
    });
    const staleBinding = staleScope.beginRuntime();
    staleScope.enterRuntime(staleBinding);
    const staleContract = staleScope.envelope({ bindingId: staleBinding.bindingId });
    worker.emit('message', {
      type: 'persistent_backend_target', persistId: 'stale-request',
      target: { backendType: 'tmux', sessionName: 'bmx-stale' },
      sessionContract: {
        ...staleContract,
        // Same workerId, older generation, and a fresh sequence: rejection must
        // be the generation fence rather than workerId or duplicate-event replay.
        sequence: 10_000,
        eventId: `${staleScope.worker.workerId}:10000`,
      },
    });
    expect(worker.targetAcks).toHaveLength(3);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ persistentBackendTarget: updated });
    expect(worker.rawInputs).toEqual([]);

    worker.emitMessage({ type: 'claude_exit', code: 0, signal: null });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'ok' });
  });

  it('does not persist or ACK when scheduler authority has moved to another attempt', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    const ac = new AbortController();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode({
      ...req,
      cancelSignal: ac.signal,
      isExecutionCurrent: () => {
        ac.abort({ kind: 'attemptDrain', drainReason: 'obsoleteAttempt' });
        return false;
      },
    });
    await worker.waitForInit();
    worker.emitMessage({
      type: 'persistent_backend_target', persistId: 'obsolete-attempt',
      target: { backendType: 'tmux', sessionName: 'bmx-obsolete' },
    });

    expect(worker.targetAcks).toEqual([]);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)?.persistentBackendTarget).toBeUndefined();
    expect(worker.rawInputs).toEqual([]);
    await waitFor(() => worker.kills.includes('SIGINT'));
    worker.emitExit(130);
    await expect(running).resolves.toMatchObject({
      status: 'cancelled', cancelReason: { kind: 'attemptDrain', drainReason: 'obsoleteAttempt' },
    });
  });

  it('contains a throwing scheduler authority check and fails the attempt without ACK', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode({
      ...req,
      isExecutionCurrent: () => {
        throw new Error('v3 journal corrupted at line 1');
      },
    });
    await worker.waitForInit();

    expect(() => worker.emitMessage({
      type: 'persistent_backend_target', persistId: 'journal-unavailable',
      target: { backendType: 'tmux', sessionName: 'bmx-journal' },
    })).not.toThrow();
    expect(worker.targetAcks).toEqual([]);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)?.persistentBackendTarget).toBeUndefined();
    expect(worker.rawInputs).toEqual([]);
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(1);
    await expect(running).resolves.toMatchObject({
      status: 'fail',
      error: { code: 'WORKFLOW_BACKEND_TARGET_AUTHORITY_FAILED' },
    });
    expect(readFileSync(join(req.attemptDir, 'stderr.log'), 'utf8'))
      .toContain('WORKFLOW_BACKEND_TARGET_AUTHORITY_FAILED');
  });

  it('does not persist or ACK a late target after cancellation', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    const ac = new AbortController();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode({ ...req, cancelSignal: ac.signal });
    await worker.waitForInit();
    const current: PersistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-before-cancel' };
    worker.emitMessage({ type: 'persistent_backend_target', target: current, persistId: 'before-cancel' });
    ac.abort('operator-cancel');
    await waitFor(() => worker.kills.includes('SIGINT'));

    worker.emitMessage({
      type: 'persistent_backend_target', persistId: 'after-cancel',
      target: { backendType: 'tmux', sessionName: 'bmx-after-cancel' },
    });
    expect(worker.targetAcks.map(ack => ack.persistId)).toEqual(['before-cancel']);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ persistentBackendTarget: current });

    worker.emitExit(130);
    await expect(running).resolves.toMatchObject({ status: 'cancelled', cancelReason: 'operator-cancel' });
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({
      phase: 'closed', persistentBackendTarget: current,
    });
  });

  it('does not let a delayed target overwrite an already-claimed outcome', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    const current: PersistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-settled' };
    worker.emitMessage({ type: 'persistent_backend_target', target: current, persistId: 'before-settled' });
    worker.emitMessage({ type: 'claude_exit', code: 0, signal: null });
    await waitFor(() => worker.kills.includes('SIGTERM'));

    worker.emitMessage({
      type: 'persistent_backend_target', persistId: 'after-settled',
      target: { backendType: 'tmux', sessionName: 'bmx-late' },
    });
    expect(worker.targetAcks.map(ack => ack.persistId)).toEqual(['before-settled']);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ persistentBackendTarget: current });
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'ok' });
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({
      phase: 'closed', persistentBackendTarget: current,
    });
  });

  it('ignores a target delivered after outer close without reading the closed contract store', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    const current: PersistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-before-close' };
    worker.emitMessage({ type: 'persistent_backend_target', target: current, persistId: 'before-close' });
    worker.emitMessage({ type: 'claude_exit', code: 0, signal: null });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'ok' });

    expect(() => worker.emitMessage({
      type: 'persistent_backend_target', persistId: 'after-outer-close',
      target: { backendType: 'tmux', sessionName: 'bmx-after-close' },
    })).not.toThrow();
    expect(worker.targetAcks.map(ack => ack.persistId)).toEqual(['before-close']);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({
      phase: 'closed', persistentBackendTarget: current,
    });
  });

  it('fails closed without ACK when the durable fence write is unsafe', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    const fencePath = join(req.attemptDir, '.worker-fence.json');
    const outside = join(dir, 'outside-fence.json');
    writeFileSync(outside, readFileSync(fencePath));
    rmSync(fencePath);
    symlinkSync(outside, fencePath);

    expect(() => worker.emitMessage({
      type: 'persistent_backend_target', persistId: 'must-not-ack',
      target: { backendType: 'tmux', sessionName: 'bmx-not-durable' },
    })).not.toThrow();
    await waitFor(() => worker.kills.includes('SIGTERM'));
    expect(worker.targetAcks).toEqual([]);
    expect(readFileSync(outside, 'utf8')).not.toContain('bmx-not-durable');
    worker.emitExit(1);
    await expect(running).resolves.toMatchObject({
      status: 'fail', error: { code: 'WORKFLOW_BACKEND_TARGET_PERSIST_FAILED' },
    });
    expect(readFileSync(join(req.attemptDir, 'stderr.log'), 'utf8'))
      .toContain('WORKFLOW_BACKEND_TARGET_PERSIST_FAILED');
  });

  it.each(['sync-throw', 'async-epipe'] as const)('contains %s while acknowledging a worker that already exited', async (mode) => {
    const worker = new ScriptedWorker({ targetAckFailure: mode });
    const req = request();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    let exited = false;
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    try {
      await worker.waitForInit();
      const target: PersistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-epipe' };
      expect(() => worker.emitMessage({ type: 'persistent_backend_target', target, persistId: 'epipe-request' })).not.toThrow();
      expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ persistentBackendTarget: target });
      await sleep(20);
      expect(unhandled).toEqual([]);
      worker.emitExit(1);
      exited = true;
      await expect(running).resolves.toMatchObject({ status: 'fail' });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      if (!exited) {
        worker.emitExit(1);
        await running;
      }
    }
  });
});
describe('v3WorkerBackendType', () => {
  it('follows a tmux daemon and uses hc for every other backend, never inheriting a remote one', () => {
    expect(v3WorkerBackendType('tmux')).toBe('tmux');
    for (const backend of ['pty', 'herdr', 'zellij', 'zmx', 'hc', 'riff', 'mojo', 'remote-runner'] as const) {
      expect(v3WorkerBackendType(backend), backend).toBe('hc');
    }
  });
});

describe('v3 ephemeral pool', () => {
  it.each(['stdout', 'stderr'] as const)('fails on a full %s log even after a claimed success', async (stream) => {
    const worker = Object.assign(new ScriptedWorker(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const req = request();
    const path = join(req.attemptDir, stream + '.log');
    mkdirSync(req.attemptDir, { recursive: true });
    writeFileSync(path, '');
    truncateSync(path, 64_000_000);
    const running = createEphemeralPool({ factory: factoryFor(worker), resolveLarkAppSecret: () => 'secret' }).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'claude_exit', code: 0, signal: null });
    worker[stream].write('more');
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'fail', error: { code: 'WORKFLOW_LOG_LIMIT' } });
    expect(statSync(path).size).toBe(64_000_000);
  });

  it('counts pending stdout and stderr writes together when they share a log file', async () => {
    const worker = Object.assign(new ScriptedWorker(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const req = request();
    const path = join(req.attemptDir, 'combined.log');
    mkdirSync(req.attemptDir, { recursive: true });
    writeFileSync(path, '');
    truncateSync(path, 64_000_000 - 2);
    const pool = createEphemeralPool({ factory: factoryFor(worker), resolveLarkAppSecret: () => 'secret' });
    const running = pool.runNode({ ...req, stdoutPath: path, stderrPath: path });
    await worker.waitForInit();
    worker.stdout.write('ab');
    const closeAfterStdout = worker.closeRequests;
    worker.stderr.write('cd');
    const closeAfterStderr = worker.closeRequests;
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'fail', error: { code: 'WORKFLOW_LOG_LIMIT' } });
    expect(closeAfterStdout).toBe(0);
    expect(closeAfterStderr).toBe(1);
    expect(statSync(path).size).toBe(64_000_000);
  });

  it('rejects a custom diagnostic path that aliases the worker-owned replay before spawning', async () => {
    const req = request();
    mkdirSync(req.attemptDir, { recursive: true });
    const stdoutPath = join(req.attemptDir, 'custom.log');
    symlinkSync('pty.log', stdoutPath);
    const factory = factoryFor(new ScriptedWorker());
    const pool = createEphemeralPool({ factory, resolveLarkAppSecret: () => 'secret' });
    await expect(pool.runNode({ ...req, stdoutPath })).rejects.toThrow(/pty.log/);
    expect(factory.lastOpts).toBeUndefined();
    expect(readV3AttemptWorkerFence(req.attemptDir, req)?.phase).toBe('closed_no_spawn');
  });

  it('requests worker close on oversized final output and preserves a user cancellation during shutdown', async () => {
    const worker = new ScriptedWorker();
    const ac = new AbortController();
    const running = createEphemeralPool({ factory: factoryFor(worker), resolveLarkAppSecret: () => 'secret' })
      .runNode({ ...request(), cancelSignal: ac.signal });
    await worker.waitForInit();
    worker.emitMessage({ type: 'final_output', content: 'x'.repeat(16_000_000), lastUuid: 'u', turnId: 't' });
    const closeRequests = worker.closeRequests;
    ac.abort('operator');
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'cancelled', cancelReason: 'operator' });
    expect(closeRequests).toBe(1);
  });

  it('propagates a terminal replay limit received during worker shutdown', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    const running = createEphemeralPool({ factory: factoryFor(worker), resolveLarkAppSecret: () => 'secret' }).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'claude_exit', code: 0, signal: null });
    const path = join(req.attemptDir, 'pty.log');
    writeFileSync(path, '');
    truncateSync(path, 64_000_000);
    const stamp = loadWorkerFunction('sessionEventMetadata', { workerSessionEventScope: worker.contractScope });
    const append = loadWorkerFunction('appendWorkflowPtyLog', {
      isWorkflowWorker: () => true, process: { env: { BOTMUX_WORKFLOW_PTY_LOG_PATH: path } },
      workflowPtyLogStream: undefined, workflowPtyLogOpenFailed: false, BoundedLogFile, mkdirSync, dirname,
      send: (event: unknown) => worker.emit('message', stamp(event)),
    });
    // PTY callbacks carry their runtime binding even while the worker is closing.
    const scope = worker.contractScope!;
    scope.run(scope.currentBinding()!, () => append('more'));
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'fail', error: { code: 'WORKFLOW_LOG_LIMIT', message: 'pty.log exceeded the disk limit' } });
    expect(statSync(path).size).toBe(64_000_000);
  });

  it('does not inherit machine protected env names even when the workflow bot enables no matching plugin', async () => {
    vi.stubEnv('FIXTURE_SECRET', 'machine-secret');
    vi.stubEnv('FIXTURE_TOKEN', 'machine-token');
    vi.stubEnv('INVALID_RECORD_SECRET', 'invalid-record-machine-secret');
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'current-global.json'));
    vi.stubEnv('BOTMUX_PROTECTED_SECRET_FD', '3');
    try {
      writeFileSync(join(dir, 'current-global.json'), JSON.stringify({ protectedMcpCapabilities: {
        'fixture.secret.v1': {
          enabled: true,
          allowedPluginIds: ['fixture-plugin'],
          secret: { source: 'file', path: '.secrets/mcp-secret' },
          containmentProfile: 'local-stdio-secret-v1',
          isolation: {
            protectedHomePaths: ['.fixture-credential'],
            redactEnv: ['FIXTURE_SECRET', 'FIXTURE_TOKEN'],
          },
        },
        legacy: { secret: { source: 'env', name: 'INVALID_RECORD_SECRET' } },
      } }));
      invalidateGlobalConfigCache();
      const worker = new ScriptedWorker();
      const factory = factoryFor(worker);
      const pool = createEphemeralPool({
        factory,
        workerPath: '/tmp/worker.js',
        quiesceMs: 1,
        resolveLarkAppSecret: () => 'secret',
        resolveBot: () => ({
          env: {
            FIXTURE_SECRET: 'bot-reintroduced-secret',
            FIXTURE_TOKEN: 'bot-reintroduced-token',
            INVALID_RECORD_SECRET: 'bot-reintroduced-invalid-record-secret',
          },
        }),
      });
      const running = pool.runNode(request());
      await worker.waitForInit();
      try {
        expect(factory.lastOpts!.env.FIXTURE_SECRET).toBeUndefined();
        expect(factory.lastOpts!.env.FIXTURE_TOKEN).toBeUndefined();
        expect(factory.lastOpts!.env.INVALID_RECORD_SECRET).toBeUndefined();
        expect(factory.lastOpts!.env.BOTMUX_PROTECTED_SECRET_FD).toBeUndefined();
        expect(worker.init.env.FIXTURE_SECRET).toBeUndefined();
        expect(worker.init.env.FIXTURE_TOKEN).toBeUndefined();
        expect(worker.init.env.INVALID_RECORD_SECRET).toBeUndefined();
        expect(worker.init.protectedMcpPolicy).toEqual({
          capabilities: [],
          protectedHomePaths: ['.secrets/mcp-secret'],
          redactEnv: ['BOTMUX_PROTECTED_SECRET_FD', 'FIXTURE_SECRET', 'FIXTURE_TOKEN', 'INVALID_RECORD_SECRET'],
        });
      } finally {
        worker.emitExit(0);
        await running;
      }
    } finally {
      vi.unstubAllEnvs();
      invalidateGlobalConfigCache();
    }
  });

  it('freezes only strict names, filters worker inheritance and resolves this bot env without persisting credentials', async () => {
    vi.stubEnv('UNLISTED_CLOUD_CREDENTIAL', 'host-sentinel');
    vi.stubEnv('HTTPS_PROXY', 'proxy-sentinel');
    try {
      const bot: BotConfig = { larkAppId: 'cli_app', larkAppSecret: 'secret', cliId: 'codex',
        envPolicy: { mode: 'strict', inherit: ['HTTPS_PROXY'] }, env: { MODEL_AUTH: 'bot-sentinel' } };
      const frozen = botToSnapshot(bot, dir);
      const serialized = JSON.stringify({ '': frozen });
      expect(serialized.includes('bot-sentinel')).toBe(false);
      const restored = parseFrozenBotSnapshots(JSON.parse(serialized)).get('')!;
      bot.envPolicy = { mode: 'inherit' };
      const worker = new ScriptedWorker(); const factory = factoryFor(worker);
      const resolveBot = vi.fn(appId => appId === bot.larkAppId ? bot : undefined);
      const pool = createEphemeralPool({ factory, workerPath: '/tmp/worker.js', quiesceMs: 1,
        resolveLarkAppSecret: () => 'secret', resolveBot });
      const running = pool.runNode({ ...request(), botSnapshot: restored });
      await worker.waitForInit();
      expect(worker.init.envPolicy).toEqual({ mode: 'strict', inherit: ['HTTPS_PROXY'] });
      expect(worker.init.env.MODEL_AUTH === 'bot-sentinel').toBe(true);
      expect(factory.lastOpts!.env.UNLISTED_CLOUD_CREDENTIAL).toBeUndefined();
      expect(factory.lastOpts!.env.HTTPS_PROXY === 'proxy-sentinel').toBe(true);
      expect(resolveBot).toHaveBeenCalledWith('cli_app');
      worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
      worker.emitMessage({ type: 'prompt_ready' });
      worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'u', turnId: 't' });
      await waitFor(() => worker.kills.includes('SIGTERM')); worker.emitExit(0);
      await expect(running).resolves.toMatchObject({ status: 'ok' });
    } finally { vi.unstubAllEnvs(); }
  });

  describe('live bot env resolution', () => {
    beforeEach(() => { __testOnly_resetBotRegistry(); });
    afterEach(() => { __testOnly_resetBotRegistry(); });

    const configureBots = (bots: BotConfig[]) => {
      const botsPath = join(dir, 'bots.json');
      writeFileSync(botsPath, JSON.stringify(bots));
      vi.stubEnv('BOTS_CONFIG', botsPath);
    };

    it('resolves an unregistered node bot from bots.json', async () => {
      const hostBot: BotConfig = { larkAppId: 'cli_host', larkAppSecret: 'test-only', cliId: 'claude-code',
        apiOnly: true, env: { MODEL_AUTH: 'host-sentinel' } };
      registerBot(hostBot);
      configureBots([hostBot, { larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code',
        env: { MODEL_AUTH: 'node-sentinel' }, envUnset: ['WORKFLOW_DROP_ME'] }]);
      expect(() => getBot('cli_app')).toThrow();
      const worker = new ScriptedWorker();
      const running = createEphemeralPool({ factory: factoryFor(worker), workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret' }).runNode(request());
      try {
        await worker.waitForInit();
        expect(worker.init.env?.MODEL_AUTH).toBe('node-sentinel');
        expect(worker.init.envUnset).toContain('WORKFLOW_DROP_ME');
      } finally {
        worker.emitExit(0);
        await running;
      }
    });

    it('keeps the hosted bot config ahead of bots.json', async () => {
      const bot: BotConfig = { larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code',
        apiOnly: true, env: { MODEL_AUTH: 'registered-sentinel' } };
      registerBot(bot);
      configureBots([{ ...bot, env: { MODEL_AUTH: 'file-sentinel' } }]);
      const worker = new ScriptedWorker();
      const running = createEphemeralPool({ factory: factoryFor(worker), workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret' }).runNode(request());
      try {
        await worker.waitForInit();
        expect(worker.init.env?.MODEL_AUTH).toBe('registered-sentinel');
      } finally {
        worker.emitExit(0);
        await running;
      }
    });

    it('refuses an unregistered assistant-mode node bot before spawning', async () => {
      configureBots([{ larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code', assistantMode: true }]);
      const spawn = vi.fn((): WorkerHandle => { throw new Error('unexpected spawn'); });
      await expect(createEphemeralPool({ factory: { spawn }, workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret' }).runNode(request())).rejects.toThrow();
      expect(spawn).not.toHaveBeenCalled();
    });

    it('fails an unregistered node bot with the read error when bots.json turns invalid instead of starting without its env', async () => {
      configureBots([{ larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code',
        env: { MODEL_AUTH: 'node-sentinel' } }]);
      const botsPath = join(dir, 'bots.json');
      // Rewritten mid-run (hand edit, torn write): no longer valid JSON.
      writeFileSync(botsPath, '[{"larkAppId": "cli_app", "env": {');
      const spawn = vi.fn((): WorkerHandle => { throw new Error('unexpected spawn'); });
      const req = request();
      const failure = await createEphemeralPool({ factory: { spawn }, workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret' }).runNode(req).then(() => undefined, (err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('cli_app');
      expect((failure as Error).message).toContain(botsPath);
      expect(spawn).not.toHaveBeenCalled();
      expect(readV3AttemptWorkerFence(req.attemptDir, req)).toBeNull();
    });

    // Real permission bits: POSIX only, and root bypasses them, so the probe
    // would prove nothing there. bot-registry.test.ts covers the errno mapping
    // with mocked fs on every platform.
    const permissionsEnforced = process.platform !== 'win32'
      && typeof process.getuid === 'function' && process.getuid() !== 0;
    const rejectsBeforeSpawn = async (
      resolveLarkAppSecret: (larkAppId: string) => string | undefined = () => 'secret',
    ) => {
      const spawn = vi.fn((): WorkerHandle => { throw new Error('unexpected spawn'); });
      const failure = await createEphemeralPool({ factory: { spawn }, workerPath: '/tmp/worker.js',
        resolveLarkAppSecret }).runNode(request()).then(() => undefined, (err: unknown) => err);
      expect(spawn).not.toHaveBeenCalled();
      expect(failure).toBeInstanceOf(Error);
      return failure as Error;
    };

    it.skipIf(!permissionsEnforced)('fails an unregistered node bot when the default bots.json directory cannot be searched', async () => {
      const home = join(dir, 'home');
      const configDir = join(home, '.botmux');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'bots.json'), JSON.stringify([{ larkAppId: 'cli_app', larkAppSecret: 'test-only',
        cliId: 'claude-code', env: { MODEL_AUTH: 'node-sentinel' } }]));
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('BOTS_CONFIG', '');
      chmodSync(configDir, 0o000);
      try {
        const failure = await rejectsBeforeSpawn();
        expect(failure.message).toContain('cli_app');
        expect(failure.message).toMatch(/EACCES|EPERM/);
      } finally { chmodSync(configDir, 0o700); }
    });

    it.skipIf(!permissionsEnforced)('fails an unregistered node bot when the pinned BOTS_CONFIG parent cannot be searched', async () => {
      const pinnedDir = join(dir, 'pinned');
      mkdirSync(pinnedDir);
      const pinnedPath = join(pinnedDir, 'bots.json');
      writeFileSync(pinnedPath, JSON.stringify([{ larkAppId: 'cli_app', larkAppSecret: 'test-only',
        cliId: 'claude-code', env: { MODEL_AUTH: 'node-sentinel' } }]));
      vi.stubEnv('BOTS_CONFIG', pinnedPath);
      chmodSync(pinnedDir, 0o000);
      try {
        const failure = await rejectsBeforeSpawn();
        expect(failure.message).toContain('cli_app');
        expect(failure.message).toContain(pinnedPath);
        expect(failure.cause).toMatchObject({ reason: 'permission_denied' });
      } finally { chmodSync(pinnedDir, 0o700); }
    });

    it('fails an unregistered node bot when the default bots.json is a dangling symlink', async (ctx) => {
      const home = join(dir, 'home');
      const configDir = join(home, '.botmux');
      mkdirSync(configDir, { recursive: true });
      const linkPath = join(configDir, 'bots.json');
      try { symlinkSync(join(dir, 'moved-away.json'), linkPath); } catch { ctx.skip(); }
      // os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('BOTS_CONFIG', '');
      const failure = await rejectsBeforeSpawn();
      expect(failure.message).toContain('cli_app');
      expect(failure.message).toContain(linkPath);
      expect(failure.cause).toMatchObject({ reason: 'unreadable' });
    });

    it.skipIf(!permissionsEnforced)('fails an unregistered node bot on an unreadable bots.json even under read isolation', async () => {
      configureBots([{ larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code',
        env: { MODEL_AUTH: 'node-sentinel' } }]);
      const botsPath = join(dir, 'bots.json');
      vi.stubEnv('BOTMUX_READ_ISOLATION', '1');
      chmodSync(botsPath, 0o000);
      try {
        // An isolated CLI's ordinary read keeps degrading to "no bots"…
        expect(loadBotConfigsCached()).toEqual([]);
        // …but a workflow node must not read that as "this bot has no env".
        const failure = await rejectsBeforeSpawn();
        expect(failure.message).toContain('cli_app');
        expect(failure.message).toContain(botsPath);
      } finally { chmodSync(botsPath, 0o600); }
    });

    it('never copies another bot entry\'s raw values into the persisted node failure', async () => {
      const secret = 'sk-live-SENTINEL-4f9c';
      const botsPath = join(dir, 'bots.json');
      vi.stubEnv('BOTS_CONFIG', botsPath);
      // The node's own entry is fine; a sibling has a secret pasted into a boolean field.
      writeFileSync(botsPath, JSON.stringify([
        { larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code' },
        { larkAppId: 'cli_other', larkAppSecret: 'test-only', cliId: 'claude-code', sandboxWithholdBotSecret: secret },
      ]));
      const failure = await rejectsBeforeSpawn();
      expect(failure.message).not.toContain(secret);
      expect(failure.message).toContain('cli_app');
      expect(failure.message).toContain(botsPath);
    });

    it('returns cancelled (not a config failure) for an attempt already aborted while bots.json is invalid', async () => {
      configureBots([{ larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code' }]);
      writeFileSync(join(dir, 'bots.json'), '{ not json');
      const factory = factoryFor(new ScriptedWorker());
      const ac = new AbortController();
      ac.abort({ kind: 'run', cancelRequestId: 'cancel-before-config' });
      await expect(createEphemeralPool({ factory, workerPath: '/tmp/worker.js', resolveLarkAppSecret: () => 'secret' })
        .runNode({ ...request(), cancelSignal: ac.signal })).resolves.toMatchObject({
        status: 'cancelled',
        cancelReason: { kind: 'run', cancelRequestId: 'cancel-before-config' },
      });
      expect(readV3AttemptWorkerFence(request().attemptDir, request())).toMatchObject({
        phase: 'closed_no_spawn',
        reason: 'pre_aborted',
      });
      expect(factory.lastOpts).toBeUndefined();
    });

    it('fails an unregistered node bot when HOME itself is a dangling symlink', async (ctx) => {
      const home = join(dir, 'home-link');
      try { symlinkSync(join(dir, 'moved-home'), home); } catch { ctx.skip(); }
      // os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('BOTS_CONFIG', '');
      const failure = await rejectsBeforeSpawn();
      expect(failure.message).toContain('cli_app');
      expect(failure.cause).toMatchObject({ reason: 'unreadable' });
    });

    it('fails an unregistered node bot when the default config directory is a regular file', async () => {
      const home = join(dir, 'home');
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, '.botmux'), 'not a directory');
      // os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('BOTS_CONFIG', '');
      const failure = await rejectsBeforeSpawn();
      expect(failure.message).toContain('cli_app');
      expect(failure.cause).toMatchObject({ reason: 'unreadable' });
    });

    it('fails an unregistered node bot when the default config directory is a dangling symlink', async (ctx) => {
      const home = join(dir, 'home');
      mkdirSync(home, { recursive: true });
      const configDir = join(home, '.botmux');
      try { symlinkSync(join(dir, 'moved-config-dir'), configDir); } catch { ctx.skip(); }
      // os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('BOTS_CONFIG', '');
      const failure = await rejectsBeforeSpawn();
      expect(failure.message).toContain('cli_app');
      expect(failure.cause).toMatchObject({ reason: 'unreadable' });
    });

    it('keeps starting a hosted node bot from the registry while bots.json is invalid', async () => {
      const bot: BotConfig = { larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code',
        apiOnly: true, env: { MODEL_AUTH: 'registered-sentinel' } };
      registerBot(bot);
      configureBots([bot]);
      writeFileSync(join(dir, 'bots.json'), '{ not json');
      const worker = new ScriptedWorker();
      const running = createEphemeralPool({ factory: factoryFor(worker), workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret' }).runNode(request());
      try {
        await worker.waitForInit();
        expect(worker.init.env?.MODEL_AUTH).toBe('registered-sentinel');
      } finally {
        worker.emitExit(0);
        await running;
      }
    });

    it.each(['missing', 'throwing'] as const)('does not override an explicit %s resolver with bots.json', async (behavior) => {
      configureBots([{ larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code',
        env: { MODEL_AUTH: 'file-sentinel' } }]);
      const worker = new ScriptedWorker();
      const resolveBot = vi.fn(() => {
        if (behavior === 'throwing') throw new Error('resolver unavailable');
        return undefined;
      });
      const running = createEphemeralPool({ factory: factoryFor(worker), workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret', resolveBot }).runNode(request());
      try {
        await worker.waitForInit();
        expect(resolveBot).toHaveBeenCalledWith('cli_app');
        expect(worker.init.env?.MODEL_AUTH).toBeUndefined();
      } finally {
        worker.emitExit(0);
        await running;
      }
    });

    // The run pins secrets in memory at start, so a node bot that disappears
    // from bots.json mid-run still resolves a secret. The default path must not
    // read that as "not configured": no env-less worker, no assistant pass.
    const nodeBot: BotConfig = { larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code',
      env: { MODEL_AUTH: 'node-sentinel' } };
    const otherBot: BotConfig = { larkAppId: 'cli_other', larkAppSecret: 'test-only', cliId: 'claude-code',
      env: { MODEL_AUTH: 'other-sentinel' } };

    it('fails before spawn when the node bot is removed from bots.json mid-run', async () => {
      configureBots([nodeBot, otherBot]);
      const secrets = new Map([[nodeBot.larkAppId, nodeBot.larkAppSecret]]);
      configureBots([otherBot]);
      const failure = await rejectsBeforeSpawn(id => secrets.get(id));
      expect(failure.message).toContain('cli_app');
      expect(failure.message).toContain('bots.json');
      expect(failure.message).not.toContain('other-sentinel');
    });

    it('fails before spawn when the default bots.json is deleted mid-run', async () => {
      const home = join(dir, 'home');
      const homeBots = join(home, '.botmux', 'bots.json');
      mkdirSync(dirname(homeBots), { recursive: true });
      writeFileSync(homeBots, JSON.stringify([nodeBot]));
      const secrets = new Map([[nodeBot.larkAppId, nodeBot.larkAppSecret]]);
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('BOTS_CONFIG', '');
      rmSync(homeBots);
      const failure = await rejectsBeforeSpawn(id => secrets.get(id));
      expect(failure.message).toContain('cli_app');
      expect(failure.message).toContain('bots.json');
    });

    it('fails before spawn when the node bot is removed while its secret is being resolved', async () => {
      configureBots([nodeBot, otherBot]);
      const spawn = vi.fn((): WorkerHandle => { throw new Error('unexpected spawn'); });
      const req = request();
      const failure = await createEphemeralPool({ factory: { spawn }, workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: async () => {
          // The entry check already passed; the bot leaves bots.json during the wait.
          configureBots([otherBot]);
          return 'secret';
        } }).runNode(req).then(() => undefined, (err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('cli_app');
      expect((failure as Error).message).not.toContain('other-sentinel');
      expect(spawn).not.toHaveBeenCalled();
      expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ phase: 'closed_no_spawn', reason: 'setup_failed' });
    });

    it('launches with the env from the final pre-spawn read when bots.json changes during the wait', async () => {
      configureBots([nodeBot]);
      const worker = new ScriptedWorker();
      const running = createEphemeralPool({ factory: factoryFor(worker), workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: async () => {
          configureBots([{ ...nodeBot, env: { MODEL_AUTH: 'rotated-sentinel' } }]);
          return 'secret';
        } }).runNode(request());
      try {
        await worker.waitForInit();
        expect(worker.init.env?.MODEL_AUTH).toBe('rotated-sentinel');
      } finally {
        worker.emitExit(0);
        await running;
      }
    });

    it('fails before spawn when assistantMode turns on while its secret is being resolved', async () => {
      configureBots([nodeBot]);
      const spawn = vi.fn((): WorkerHandle => { throw new Error('unexpected spawn'); });
      const req = request();
      const failure = await createEphemeralPool({ factory: { spawn }, workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: async () => {
          // The entry assistant check passed; the flag flips on during the wait,
          // so only the authoritative pre-spawn re-read can refuse it.
          configureBots([{ ...nodeBot, assistantMode: true }]);
          return 'secret';
        } }).runNode(req).then(() => undefined, (err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('assistant');
      expect(spawn).not.toHaveBeenCalled();
      expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ phase: 'closed_no_spawn', reason: 'setup_failed' });
    });

    it('still returns cancelled when the attempt is cancelled during the wait in which its bot left bots.json', async () => {
      configureBots([nodeBot]);
      const factory = factoryFor(new ScriptedWorker());
      const ac = new AbortController();
      const req = request();
      await expect(createEphemeralPool({ factory, workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: async () => {
          configureBots([otherBot]);
          ac.abort('user-requested');
          return 'secret';
        } }).runNode({ ...req, cancelSignal: ac.signal })).resolves.toMatchObject({ status: 'cancelled' });
      expect(factory.lastOpts).toBeUndefined();
      expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ phase: 'closed_no_spawn', reason: 'pre_aborted' });
    });

    it('fails the assistant-mode check closed for a default-path bot missing from bots.json', () => {
      configureBots([otherBot]);
      expect(() => assertNotAssistantModeBot('cli_app', true)).toThrow(/cli_app/);
      // Explicit-resolver callers keep leaving an absent bot to the credential resolver.
      expect(() => assertNotAssistantModeBot('cli_app')).not.toThrow();
    });

    it('still returns cancelled for an attempt aborted on arrival after its bot left bots.json', async () => {
      configureBots([otherBot]);
      const factory = factoryFor(new ScriptedWorker());
      const ac = new AbortController();
      ac.abort('user-requested');
      await expect(createEphemeralPool({ factory, workerPath: '/tmp/worker.js', resolveLarkAppSecret: () => 'secret' })
        .runNode({ ...request(), cancelSignal: ac.signal })).resolves.toMatchObject({ status: 'cancelled' });
      expect(factory.lastOpts).toBeUndefined();
    });

    it('keeps an explicit resolver authoritative when the node bot is absent from bots.json', async () => {
      configureBots([otherBot]);
      const worker = new ScriptedWorker();
      const running = createEphemeralPool({ factory: factoryFor(worker), workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret', resolveBot: appId => appId === nodeBot.larkAppId ? nodeBot : undefined })
        .runNode(request());
      try {
        await worker.waitForInit();
        expect(worker.init.env?.MODEL_AUTH).toBe('node-sentinel');
      } finally {
        worker.emitExit(0);
        await running;
      }
    });
  });

  it('persists the explicit default instance and replays it into the existing PTY worker after config changes', async () => {
    const home = join(dir, 'codex-a');
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fake-token' } }), { mode: 0o600 });
    const bot: BotConfig = { larkAppId: 'cli_app', larkAppSecret: 'not-persisted', cliId: 'codex', backendType: 'tmux',
      codexInstancePool: { enabled: true, scope: 'ordinary-feishu', strategy: 'random', defaultInstanceId: 'a',
        instances: [{ id: 'a', codexHome: home, enabled: false }] } };
    const frozen = botToSnapshot(bot, '/work/repo');
    const path = join(dir, 'bots.snapshot.json');
    writeFileSync(path, JSON.stringify({ '': frozen }));
    bot.codexInstancePool!.instances[0]!.codexHome = '/changed-after-freeze';
    const restored = parseFrozenBotSnapshots(JSON.parse(readFileSync(path, 'utf8'))).get('')!;
    expect(restored.cliInstanceBinding).toMatchObject({ source: 'default', instanceId: 'a', codexHome: realpathSync(home) });
    expect(restored.cliRuntime).toEqual(frozen.cliRuntime);
    expect(readFileSync(path, 'utf8')).not.toContain('not-persisted');
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const req = { ...request(), botSnapshot: restored };
    const pool = createEphemeralPool({ factory, workerPath: '/tmp/worker.js', quiesceMs: 1, resolveLarkAppSecret: () => 'secret' });
    const running = pool.runNode(req);
    await worker.waitForInit();
    expect(worker.init).toMatchObject({ backendType: v3WorkerBackendType(), cliId: 'codex', cliInstanceBinding: restored.cliInstanceBinding, cliRuntime: restored.cliRuntime });
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'u', turnId: 't' });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'ok' });
  });

  it('honors the host-neutral attempt lease before resolving credentials or spawning', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const controller = new AbortController();
    controller.abort('lease-cancelled');
    const req = request();
    req.attemptLease = { attemptId: req.attemptId, signal: controller.signal };
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => {
        throw new Error('must not resolve credentials for an aborted lease');
      },
    });

    await expect(pool.runNode(req)).resolves.toMatchObject({
      status: 'cancelled',
      cancelReason: 'lease-cancelled',
    });
    expect(factory.lastOpts).toBeUndefined();
  });

  it('rejects an attempt lease whose durable id disagrees with the request', async () => {
    const req = request();
    req.attemptLease = {
      attemptId: 'different/attempts/001',
      signal: new AbortController().signal,
    };
    const pool = createEphemeralPool({
      factory: factoryFor(new ScriptedWorker()),
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => 'secret',
    });

    await expect(pool.runNode(req)).rejects.toThrow(/attempt lease .* does not match request/);
  });

  it('spawns a goal-mode worker with frozen bot snapshot and resolves after final_output', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const req = request();
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      quiesceMs: 1,
      resolveLarkAppSecret: (appId) => appId === 'cli_app' ? 'secret' : undefined,
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ phase: 'active' });
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok', viewToken: 'view-tok' });
    expect(worker.rawInputs).toEqual([]);
    worker.emitMessage({ type: 'prompt_ready' });
    expect(worker.rawInputs).toEqual([buildGoalCommand(req)]);
    worker.emitMessage({
      type: 'final_output',
      content: 'done',
      lastUuid: 'u',
      turnId: 't',
    });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);

    const result = await promise;
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({ phase: 'closed' });

    expect(result).toMatchObject({
      status: 'ok',
      manifestPath: join(req.attemptDir, 'manifest.json'),
      sessionInfo: { webPort: 3001, token: 'tok', viewToken: 'view-tok' },
    });
    expect(factory.lastOpts?.cwd).toBe('/work/repo');
    expect(factory.lastOpts?.env[GOAL_ENV.V3_MARKER]).toBe('1');
    expect(factory.lastOpts?.env[GOAL_ENV.OUTPUT_DIR]).toBe(req.outputDir);
    expect(worker.init?.cliId).toBe('claude-code');
    expect(worker.init?.larkAppSecret).toBe('secret');
    expect(worker.init?.prompt).toBe('');
    // Worker init follows the daemon's resolved backend (tmux by default),
    // never the old hardcoded 'pty' which is unusable in the compiled binary.
    expect(worker.init?.backendType).toBe(v3WorkerBackendType(config.daemon.backendType));
    expect(worker.rawInputs).toEqual([buildGoalCommand(req)]);
  });

  it('passes the frozen wrapperCli to worker init', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const req = request();
    req.botSnapshot.cliId = 'codex';
    req.botSnapshot.wrapperCli = 'wrapper codex';
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      quiesceMs: 1,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await worker.waitForInit();
    expect(worker.init?.wrapperCli).toBe('wrapper codex');
    worker.emitExit(0);
    await promise;
  });

  it('passes the frozen claudeCodeIsolation to worker init', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const req = request();
    req.botSnapshot.cliId = 'claude-code';
    req.botSnapshot.claudeCodeIsolation = { strictMcpConfig: true, allowedMcpServers: ['srv'] };
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      quiesceMs: 1,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await worker.waitForInit();
    expect(worker.init?.claudeCodeIsolation).toEqual({ strictMcpConfig: true, allowedMcpServers: ['srv'] });
    worker.emitExit(0);
    await promise;
  });

  it('passes a goal-scoped Codex runtime to worker init and attests the observed runtime', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const req = request();
    req.botSnapshot.cliId = 'codex';
    req.botSnapshot.model = 'gpt-6.1-sol';
    req.botSnapshot.reasoningEffort = 'xhigh';
    req.botSnapshot.cliInstanceBinding = {
      version: 1,
      source: 'goal',
      instanceId: null,
      cliId: 'codex',
      codexHome: '/private/codex-verifier',
      authMode: 'shared',
    };
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      quiesceMs: 1,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await worker.waitForInit();
    expect(worker.init).toMatchObject({
      cliId: 'codex',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'xhigh',
      cliInstanceBinding: { source: 'goal', codexHome: '/private/codex-verifier' },
    });
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'active_runtime', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' });
    worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'u', turnId: 't' });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);

    await expect(promise).resolves.toMatchObject({
      status: 'ok',
      runtime: {
        cliId: 'codex',
        source: 'worker-active-runtime',
        model: 'gpt-6.1-sol',
        reasoningEffort: 'xhigh',
        codexHome: '/private/codex-verifier',
      },
    });
  });

  it('fails a goal-scoped Codex run when the worker reports a different runtime', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    req.botSnapshot.cliId = 'codex';
    req.botSnapshot.model = 'gpt-6.1-sol';
    req.botSnapshot.reasoningEffort = 'high';
    req.botSnapshot.cliInstanceBinding = {
      version: 1,
      source: 'goal',
      instanceId: null,
      cliId: 'codex',
      codexHome: '/private/codex-repairer',
      authMode: 'shared',
    };
    const pool = createEphemeralPool({
      factory: factoryFor(worker),
      workerPath: '/tmp/worker.js',
      quiesceMs: 1,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'active_runtime', model: 'gpt-5.6-sol', reasoningEffort: 'high' });
    worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'u', turnId: 't' });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);

    await expect(promise).resolves.toMatchObject({
      status: 'fail',
      error: { code: 'GOAL_RUNTIME_MISMATCH', message: expect.stringContaining('gpt-5.6-sol/high') },
      runtime: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    });
  });

  function goalBoundRun(worker: ScriptedWorker) {
    const req = request();
    req.botSnapshot.cliId = 'codex';
    req.botSnapshot.model = 'gpt-6.1-sol';
    req.botSnapshot.reasoningEffort = 'xhigh';
    req.botSnapshot.cliInstanceBinding = {
      version: 1,
      source: 'goal',
      instanceId: null,
      cliId: 'codex',
      codexHome: '/private/codex-goal',
      authMode: 'shared',
    };
    const pool = createEphemeralPool({
      factory: factoryFor(worker),
      workerPath: '/tmp/worker.js',
      quiesceMs: 1,
      resolveLarkAppSecret: () => 'secret',
    });
    return pool.runNode(req);
  }

  it('fails an otherwise successful goal-scoped Codex run that never attested its runtime', async () => {
    const worker = new ScriptedWorker();
    const promise = goalBoundRun(worker);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'u', turnId: 't' });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);

    const result = await promise;
    expect(result).toMatchObject({ status: 'fail', error: { code: 'GOAL_RUNTIME_UNVERIFIED' } });
    expect(result.runtime).toBeUndefined();
  });

  it('fails a goal-scoped Codex run whose observed reasoning effort differs', async () => {
    const worker = new ScriptedWorker();
    const promise = goalBoundRun(worker);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'active_runtime', model: 'gpt-6.1-sol', reasoningEffort: 'medium' });
    worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'u', turnId: 't' });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);

    await expect(promise).resolves.toMatchObject({
      status: 'fail',
      error: { code: 'GOAL_RUNTIME_MISMATCH', message: expect.stringContaining('gpt-6.1-sol/medium') },
    });
  });

  it('keeps a goal-scoped worker failure instead of reporting it as an unverified runtime', async () => {
    const worker = new ScriptedWorker();
    const promise = goalBoundRun(worker);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'error', message: 'Codex instance routing does not support sandbox/readIsolation' });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(1);

    const result = await promise;
    expect(result.status).toBe('fail');
    expect(result.error).toBeUndefined();
  });

  it('does not carry the PM2 graceful-exit sentinel into the ephemeral worker env', async () => {
    // The v3 ephemeral worker forks straight from the daemon (not via
    // workerForkEnv), so the daemon's PM2 graceful-exit sentinel would ride
    // process.env into it unless stripped. Harmless today (the worker doesn't
    // read the graceful helper) but the "only daemon/dashboard carry it"
    // invariant must hold — pin it so a refactor can't silently reintroduce it.
    const { PM2_GRACEFUL_EXIT_CODE_ENV } = await import('../src/pm2-graceful-exit.js');
    const prev = process.env[PM2_GRACEFUL_EXIT_CODE_ENV];
    process.env[PM2_GRACEFUL_EXIT_CODE_ENV] = '90';
    try {
      const worker = new ScriptedWorker();
      const factory = factoryFor(worker);
      const pool = createEphemeralPool({
        factory,
        workerPath: '/tmp/worker.js',
        quiesceMs: 1,
        resolveLarkAppSecret: () => 'secret',
      });
      const promise = pool.runNode(request());
      await waitFor(() => factory.lastOpts !== undefined);
      expect(factory.lastOpts?.env[PM2_GRACEFUL_EXIT_CODE_ENV]).toBeUndefined();
      // Teardown so the run promise resolves and doesn't leak a timer.
      await worker.waitForInit();
      worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
      worker.emitMessage({ type: 'prompt_ready' });
      worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'u', turnId: 't' });
      await waitFor(() => worker.kills.includes('SIGTERM'));
      worker.emitExit(0);
      await promise;
    } finally {
      if (prev === undefined) delete process.env[PM2_GRACEFUL_EXIT_CODE_ENV];
      else process.env[PM2_GRACEFUL_EXIT_CODE_ENV] = prev;
    }
  });

  it('threads the run chat binding into worker init so CLI children get real BOTMUX_* identity env', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const req: RunNodeRequest = {
      ...request(),
      chatBinding: {
        larkAppId: 'cli_app',
        chatId: 'oc_real_chat',
        chatType: 'group',
        rootMessageId: 'om_real_root',
        ownerOpenId: 'ou_real_owner',
      },
    };
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      quiesceMs: 1,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();

    expect(worker.init).toMatchObject({
      chatId: 'oc_real_chat',
      chatType: 'group',
      rootMessageId: 'om_real_root',
      ownerOpenId: 'ou_real_owner',
    });

    worker.emitExit(0);
    await promise;
  });

  it('keeps synthetic chat ids and no owner for standalone runs without a chat binding', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const req = request();
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      quiesceMs: 1,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();

    expect(worker.init?.chatId).toBe(`v3-chat-${req.runId}`);
    expect(worker.init?.rootMessageId).toBe(`v3-root-${req.attemptId}`);
    expect('chatType' in worker.init).toBe(false);
    expect('ownerOpenId' in worker.init).toBe(false);

    worker.emitExit(0);
    await promise;
  });

  it('passes frozen sandbox policy to the goal-mode worker init', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const base = request();
    const req = {
      ...base,
      botSnapshot: {
        ...base.botSnapshot,
        sandbox: true,
        sandboxHidePaths: ['~/.ssh'],
        sandboxReadonlyPaths: ['/srv/readonly'],
        sandboxNetwork: false,
      },
    };
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      quiesceMs: 1,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();

    expect(worker.init).toMatchObject({
      sandbox: true,
      sandboxHidePaths: ['~/.ssh'],
      sandboxReadonlyPaths: ['/srv/readonly'],
      sandboxNetwork: false,
    });

    worker.emitExit(0);
    await promise;
  });

  it('notifies session readiness as soon as the worker web terminal is ready', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const readyInfos: unknown[] = [];
    const req = {
      ...request(),
      onSessionReady: (info: unknown) => {
        readyInfos.push(info);
      },
    };
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();
    expect(readyInfos).toEqual([]);

    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok', viewToken: 'view-tok' });
    expect(readyInfos).toEqual([{
      sessionId: expect.any(String),
      webPort: 3001,
      token: 'tok',
      viewToken: 'view-tok',
      ptyLogPath: join(req.attemptDir, 'pty.log'),
    }]);
    expect(factory.lastOpts?.env.BOTMUX_WORKFLOW_PTY_LOG_PATH).toBe(join(req.attemptDir, 'pty.log'));

    worker.emitExit(0);
    await promise;
  });

  it('returns fail without spawning when lark secret is unavailable', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const req = request();
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => undefined,
    });

    await expect(pool.runNode(req)).resolves.toEqual({
      status: 'fail',
      manifestPath: join(req.attemptDir, 'manifest.json'),
      failureDetail: 'no Lark app secret available for cli_app',
    });
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({
      phase: 'closed_no_spawn',
      reason: 'secret_missing',
    });
    expect(factory.lastOpts).toBeUndefined();
  });

  it('starts a hosted local worker without leaking a residual secret through init or env', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const canary = 'hosted-workflow-secret-canary-7f2c1a';
    const snapshot = botToSnapshot({
      larkAppId: 'cli_app', larkAppSecret: canary, cliId: 'claude-code',
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.test' },
    } as BotConfig, dir);
    const req = {
      ...request(),
      botSnapshot: snapshot,
      env: { ...request().env, BOTMUX_LARK_APP_SECRET: canary, LARK_APP_SECRET: canary },
    };
    const pool = createEphemeralPool({
      factory, workerPath: '/tmp/worker.js', resolveLarkAppSecret: () => canary,
    });
    const running = pool.runNode(req);
    await worker.waitForInit();
    expect(worker.init).toMatchObject({ larkAppId: 'cli_app', larkAppSecret: '', larkHosted: true });
    expect(JSON.stringify(worker.init)).not.toContain(canary);
    expect(factory.lastOpts?.env.BOTMUX_LARK_APP_SECRET).toBeUndefined();
    expect(factory.lastOpts?.env.LARK_APP_SECRET).toBeUndefined();
    expect(JSON.stringify(factory.lastOpts?.env)).not.toContain(canary);
    const persisted = parseFrozenBotSnapshots({ '': snapshot });
    expect(persisted.get('')?.larkHosted).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain(canary);
    worker.emitExit(0);
    await running;
  });

  it('maps cancelSignal to SIGINT and resolves cancelled after worker exit', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const ac = new AbortController();
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode({ ...request(), cancelSignal: ac.signal });
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });

    ac.abort('user-requested');
    await new Promise((resolve) => setImmediate(resolve));
    expect(worker.kills).toContain('SIGINT');
    worker.emitExit(130);

    await expect(promise).resolves.toMatchObject({
      status: 'cancelled',
      cancelReason: 'user-requested',
    });
  });

  it('returns cancelled without resolving secrets or spawning when already aborted', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const ac = new AbortController();
    ac.abort({ kind: 'run', cancelRequestId: 'cancel-pre-aborted' });
    let secretResolutions = 0;
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => {
        secretResolutions++;
        return 'secret';
      },
    });

    await expect(pool.runNode({ ...request(), cancelSignal: ac.signal })).resolves.toMatchObject({
      status: 'cancelled',
      cancelReason: { kind: 'run', cancelRequestId: 'cancel-pre-aborted' },
    });
    expect(readV3AttemptWorkerFence(request().attemptDir, request())).toMatchObject({
      phase: 'closed_no_spawn',
      reason: 'pre_aborted',
    });
    expect(secretResolutions).toBe(0);
    expect(factory.lastOpts).toBeUndefined();
  });

  it('records spawn_threw without creating a child', async () => {
    const req = request();
    const pool = createEphemeralPool({
      factory: {
        spawn: () => { throw new Error('fork unavailable'); },
      },
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => 'secret',
    });

    await expect(pool.runNode(req)).rejects.toThrow('fork unavailable');
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toMatchObject({
      phase: 'closed_no_spawn',
      reason: 'spawn_threw',
    });
  });

  it('drains spawn error/bind failure to outer close without an unhandled error event', async () => {
    const req = request();
    const worker = new UnbindableWorker();
    const pool = createEphemeralPool({
      factory: { spawn: () => worker },
      workerPath: '/tmp/worker.js',
      cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    });

    let settled = false;
    const promise = pool.runNode(req);
    promise.then(() => { settled = true; }, () => { settled = true; });
    await waitFor(() => worker.closeRequested);
    expect(settled).toBe(false);
    expect(() => worker.emit('error', new Error('spawn EAGAIN'))).not.toThrow();
    expect(settled).toBe(false);
    worker.emit('close', 1);
    await expect(promise).rejects.toThrow(/process identity/);
    expect(readV3AttemptWorkerFence(req.attemptDir, req)).toBeNull();
  });

  it('does not treat claude_exit as the cancellation fence before the outer worker exits', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const ac = new AbortController();
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      cancelGraceMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode({ ...request(), cancelSignal: ac.signal });
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });

    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    ac.abort('cancel-fence');
    await new Promise((resolve) => setImmediate(resolve));
    worker.emitMessage({ type: 'claude_exit', code: 130, signal: 'SIGINT' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    worker.emitExit(130);
    await expect(promise).resolves.toMatchObject({
      status: 'cancelled',
      cancelReason: 'cancel-fence',
    });
  });

  it('uses raw slash-command passthrough for native /goal', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(request());
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });

    expect(worker.rawInputs).toEqual([]);
    worker.emitMessage({ type: 'prompt_ready' });
    expect(worker.rawInputs).toEqual([buildGoalCommand(request())]);
    expect(worker.rawInputs[0]).toContain('/goal');
    expect(worker.rawInputs[0]).toContain(`$${GOAL_ENV.GOAL_PATH}`);
    expect(worker.rawInputs[0]).toContain(`$${GOAL_ENV.MANIFEST_PATH}`);
    expect(worker.rawInputs[0]).not.toContain(GOAL_ENV.INPUTS_PATH);
    expect(worker.rawInputs[0]).toContain(`$${GOAL_ENV.OUTPUT_DIR}`);
    worker.emitExit(0);
    await promise;
  });

  it.each(['traex', 'relay'] as const)('forwards %s through the same goal env + raw /goal path', async (cliId) => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const base = request();
    const req: RunNodeRequest = {
      ...base,
      botSnapshot: { ...base.botSnapshot, cliId },
    };
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });

    expect(worker.init?.cliId).toBe(cliId);
    expect(worker.init?.disableCliBypass).toBe(false);
    expect(factory.lastOpts?.env[GOAL_ENV.V3_MARKER]).toBe('1');
    expect(factory.lastOpts?.env[GOAL_ENV.MANIFEST_PATH]).toBe(req.env[GOAL_ENV.MANIFEST_PATH]);
    expect(worker.rawInputs).toEqual([buildGoalCommand(req)]);
    expect(worker.rawInputs[0]).toMatch(/^\/goal /);

    worker.emitExit(0);
    await promise;
  });

  it('eagerly sends init so real workers can emit ready from their init handler', async () => {
    const worker = new ScriptedWorker({ autoReadyAfterInit: true });
    const factory = factoryFor(worker);
    const req = request();
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();
    await waitFor(() => worker.readyEmitted);
    expect(worker.rawInputs).toEqual([]);

    worker.emitMessage({ type: 'prompt_ready' });
    expect(worker.rawInputs).toEqual([buildGoalCommand(req)]);

    worker.emitExit(0);
    await promise;
  });

  it('waits for the first prompt_ready before sending /goal and does not resend on later idle events', async () => {
    const worker = new ScriptedWorker();
    const factory = factoryFor(worker);
    const req = request();
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    worker.emitMessage({ type: 'prompt_ready' });
    expect(worker.rawInputs).toEqual([]);

    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    await worker.waitForInit();
    expect(worker.rawInputs).toEqual([]);

    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'prompt_ready' });
    expect(worker.rawInputs).toEqual([buildGoalCommand(req)]);

    worker.emitExit(0);
    await promise;
  });

  it.each([
    { transition: 'relay to its CLI', sameCli: true },
    { transition: 'CLI replacement', sameCli: false },
  ])('handles prompt_ready from the original binding after $transition', async ({ sameCli }) => {
    const worker = new ScriptedWorker({
      initialRuntimeIdentity: { backend: 'tmux', physicalId: '123:relay-start', proof: 'process_start' },
    });
    const req = request();
    const pool = createEphemeralPool({
      factory: factoryFor(worker),
      workerPath: '/tmp/worker.js',
      resolveLarkAppSecret: () => 'secret',
    });
    const running = pool.runNode(req);
    await worker.waitForInit();
    try {
      worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
      const scope = worker.contractScope!;
      const original = scope.currentBinding()!;
      const current = scope.beginRuntime(undefined, sameCli ? original.physicalId : undefined);
      scope.enterRuntime(current);
      worker.emitMessage({ type: 'runtime_binding_started', bindingId: current.bindingId });
      worker.emitMessage({
        type: 'runtime_binding',
        bindingId: current.bindingId,
        identity: { backend: 'tmux', physicalId: '456:cli-start', proof: 'process_start' },
        ...(sameCli ? { continuesBindingId: original.bindingId } : {}),
      });
      expect(current.runtime).toBeDefined();
      expect(current.runtime).not.toEqual(original.runtime);
      expect(worker.rawInputs).toEqual([]);

      // The post-SessionStart readiness callback can still hold the relay's
      // binding after the worker has resolved the real CLI behind it.
      worker.emit('message', {
        type: 'prompt_ready',
        sessionContract: scope.envelope({ bindingId: original.bindingId, runtime: original.runtime }),
      });
      expect(worker.rawInputs).toEqual(sameCli ? [buildGoalCommand(req)] : []);

      worker.emitMessage({ type: 'prompt_ready' });
      expect(worker.rawInputs).toEqual([buildGoalCommand(req)]);
    } finally {
      worker.emitExit(0);
      await running;
    }
  });

  it('buildGoalCommand uses a short native /goal line that points to file-backed instructions', () => {
    const cmd = buildGoalCommand(request());
    expect(cmd.startsWith(`${GOAL_COMMAND} `)).toBe(true);
    expect(cmd).toContain(`$${GOAL_ENV.GOAL_PATH}`);
    expect(cmd).toContain(`$${GOAL_ENV.OUTPUT_DIR}`);
    expect(cmd).toContain(`$${GOAL_ENV.MANIFEST_PATH}`);
    expect(cmd).toContain('manifest paths are relative to output dir');
    expect(cmd).not.toContain(request().env[GOAL_ENV.GOAL_PATH]);
    expect(cmd).not.toContain('schemaVersion');
    expect(cmd).not.toContain('status:"ok"');
    expect(cmd).not.toContain('status:"fail"');
    expect(cmd).not.toContain('\n');
    expect(Buffer.byteLength(cmd, 'utf-8')).toBeLessThanOrEqual(180);
  });

  it('recognises its own /goal line, with or without the command, for session discovery', () => {
    const cmd = buildGoalCommand(request());
    expect(cmd).toBe(`${GOAL_COMMAND} ${GOAL_COMMAND_OBJECTIVE}`);
    expect(isBotmuxGoalObjective(cmd)).toBe(true);
    // TraeX 0.210 goal mode stores only the objective (threads.preview).
    expect(isBotmuxGoalObjective(GOAL_COMMAND_OBJECTIVE)).toBe(true);
    expect(isBotmuxGoalObjective(`  ${GOAL_COMMAND_OBJECTIVE.replace(/ /g, '\n')}  `)).toBe(true);
    expect(isBotmuxGoalObjective(`${GOAL_COMMAND} ship the release notes`)).toBe(false);
    expect(isBotmuxGoalObjective(`Please explain: ${GOAL_COMMAND_OBJECTIVE}`)).toBe(false);
  });

  describe('goal 输入按 CLI 形态区分 /goal 前缀', () => {
    // request() hardcodes one attempt dir; a second runNode in the same test
    // must not re-arm the worker fence there, so give each variant its own.
    const withCli = (
      cliId: RunNodeRequest['botSnapshot']['cliId'],
      suffix = '',
    ): RunNodeRequest => {
      const req = request();
      const oldAttemptDir = req.attemptDir;
      const attemptDir = join(dir, `research${suffix}`, 'attempts', '001');
      const retarget = (path: string): string => path.replace(oldAttemptDir, attemptDir);
      return {
        ...req,
        runId: `run-v3${suffix}`,
        attemptId: `research${suffix}/attempts/001`,
        botSnapshot: { ...req.botSnapshot, cliId },
        attemptDir,
        inputsPath: retarget(req.inputsPath),
        outputDir: retarget(req.outputDir),
        env: Object.fromEntries(
          Object.entries(req.env).map(([key, value]) => [
            key,
            key === GOAL_ENV.V3_MARKER ? value : retarget(value),
          ]),
        ),
      };
    };

    it.each(V3_NATIVE_GOAL_COMMAND_CLIS)('%s 保留原生 /goal 前缀', (cliId) => {
      expect(buildGoalCommand(withCli(cliId))).toBe(`${GOAL_COMMAND} ${GOAL_COMMAND_OBJECTIVE}`);
    });

    it('minimax（ACP runner）收到裸 objective，不含 /goal，且仍是单行', () => {
      const cmd = buildGoalCommand(withCli('minimax'));
      expect(cmd).toBe(GOAL_COMMAND_OBJECTIVE);
      expect(cmd.startsWith(GOAL_COMMAND)).toBe(false);
      expect(cmd).not.toContain('\n');
      expect(isBotmuxGoalObjective(cmd)).toBe(true);
    });

    it('minimax 节点实际投递的 raw_input 就是裸 objective', async () => {
      const worker = new ScriptedWorker();
      const factory = factoryFor(worker);
      const pool = createEphemeralPool({
        factory,
        workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret',
      });
      const promise = pool.runNode(withCli('minimax', '-mmx-input'));
      await worker.waitForInit();
      worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
      worker.emitMessage({ type: 'prompt_ready' });
      expect(worker.rawInputs).toEqual([GOAL_COMMAND_OBJECTIVE]);
      worker.emitExit(0);
      await promise;
    });

    it('minimax init 把内层 turn 超时设到节点硬截止之后，其它 CLI 不带该字段', async () => {
      const minimax = new ScriptedWorker();
      const poolMinimax = createEphemeralPool({
        factory: factoryFor(minimax),
        workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret',
      });
      const mmxRun = poolMinimax.runNode(withCli('minimax', '-mmx-timeout'));
      await minimax.waitForInit();
      expect(typeof minimax.init.turnTimeoutMs).toBe('number');
      expect(minimax.init.turnTimeoutMs).toBeGreaterThan(60_000);
      minimax.emitExit(0);
      await mmxRun;

      const claude = new ScriptedWorker();
      const poolClaude = createEphemeralPool({
        factory: factoryFor(claude),
        workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret',
      });
      const claudeRun = poolClaude.runNode(withCli('claude-code', '-claude-timeout'));
      await claude.waitForInit();
      expect(claude.init.turnTimeoutMs).toBeUndefined();
      claude.emitExit(0);
      await claudeRun;
    });
  });

  it('claims success when the manifest appears but waits for the outer worker exit fence', async () => {
    const worker = new ScriptedWorker({ autoReadyAfterInit: true });
    const factory = factoryFor(worker);
    const req = request();
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      manifestPollMs: 5,
      manifestSettleMs: 15,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();
    await waitFor(() => worker.readyEmitted);
    worker.emitMessage({ type: 'prompt_ready' });

    writeFileSync(req.env[GOAL_ENV.MANIFEST_PATH]!, '{"schemaVersion":1}');
    await sleep(10);
    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    await sleep(30);
    expect(settled).toBe(false);
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);
    await expect(promise).resolves.toMatchObject({
      status: 'ok',
      manifestPath: req.env[GOAL_ENV.MANIFEST_PATH],
    });
  });

  it('waits for a stable manifest before resolving', async () => {
    const worker = new ScriptedWorker({ autoReadyAfterInit: true });
    const factory = factoryFor(worker);
    const req = request();
    const pool = createEphemeralPool({
      factory,
      workerPath: '/tmp/worker.js',
      manifestPollMs: 5,
      manifestSettleMs: 25,
      resolveLarkAppSecret: () => 'secret',
    });

    const promise = pool.runNode(req);
    await waitFor(() => factory.lastOpts !== undefined);
    await worker.waitForInit();
    await waitFor(() => worker.readyEmitted);
    worker.emitMessage({ type: 'prompt_ready' });

    const manifestPath = req.env[GOAL_ENV.MANIFEST_PATH]!;
    writeFileSync(manifestPath, '{"schemaVersion":1');
    await sleep(10);
    writeFileSync(manifestPath, '{"schemaVersion":1}');
    await sleep(15);

    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    await sleep(30);
    expect(settled).toBe(false);
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);
    await expect(promise).resolves.toMatchObject({ status: 'ok' });
  });
});

describe('v3 default worker factory (spawnWorkerFactory) across runtime shapes', () => {
  // isStandaloneBinary() detects a compiled Bun binary by process.argv[1]
  // starting with /$bunfs/. Swap it around each case so we exercise both the
  // Node fork path and the standalone __worker path against the same factory.
  const realArgv1 = process.argv[1];

  beforeEach(() => {
    childProcessMock.fork.mockClear();
    childProcessMock.spawn.mockClear();
  });

  afterEach(() => {
    process.argv[1] = realArgv1;
  });

  it('Node runtime: forks <distDir>/worker.js and never re-execs the binary', () => {
    process.argv[1] = '/Users/dev/botmux/dist/cli.js';
    const distDir = join('/opt', 'botmux', 'dist');

    const handle = spawnWorkerFactory.spawn({
      workerPath: distDir,
      cwd: '/work/repo',
      env: { FOO: 'bar' } as NodeJS.ProcessEnv,
    });

    expect(childProcessMock.fork).toHaveBeenCalledTimes(1);
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
    const [modulePath, args, opts] = childProcessMock.fork.mock.calls[0]!;
    expect(modulePath).toBe(join(distDir, 'worker.js'));
    expect(args).toEqual([]);
    expect(opts).toMatchObject({ cwd: '/work/repo' });
    // The real argv must carry the same explicit marker as ordinary workers:
    // worker.js alone is also used by Vitest/Jest and is not proof of ownership.
    const execArgv = (opts as { execArgv?: string[] }).execArgv ?? [];
    expect(processLockReason({
      pid: 9000, uid: 0, comm: 'node', executable: process.execPath,
      argv: [process.execPath, ...execArgv, modulePath as string],
    }, {
      selfPid: 500, selfUid: 0, ancestors: new Set(), fleetPids: new Set(), pluginPids: new Set(),
    })).toBe('Botmux 会话 worker');
    // The IPC channel the pool talks over must be present.
    expect((opts as { stdio?: unknown[] }).stdio).toContain('ipc');
    // The handle proxies the child so the pool's send/kill/pid all work.
    expect(handle.pid).toBe(4321);
  });

  it('standalone binary: re-execs process.execPath with the hidden __worker subcommand (no /src/worker.ts fork)', () => {
    // A compiled binary reports its entry under the embedded /$bunfs/ root.
    process.argv[1] = '/$bunfs/root/cli.js';

    const handle = spawnWorkerFactory.spawn({
      // In the binary there is no worker.js on disk; workerPath is ignored.
      workerPath: '/$bunfs/root/../..',
      cwd: '/work/repo',
      env: { FOO: 'bar' } as NodeJS.ProcessEnv,
    });

    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    expect(childProcessMock.fork).not.toHaveBeenCalled();
    const [command, args, opts] = childProcessMock.spawn.mock.calls[0]!;
    expect(command).toBe(process.execPath);
    expect(args).toEqual(['__worker']);
    // This is the whole point: it must NOT try to fork a src/worker.ts path,
    // which the worker-fence allowlist rejects (exit 2).
    expect((args as string[]).join(' ')).not.toContain('worker.ts');
    expect((args as string[]).join(' ')).not.toContain('worker.js');
    expect(opts).toMatchObject({ cwd: '/work/repo' });
    expect((opts as { stdio?: unknown[] }).stdio).toContain('ipc');
    expect(handle.pid).toBe(4321);
  });

  it('createEphemeralPool defaults to spawnWorkerFactory (fork under Node) when no factory is injected', async () => {
    process.argv[1] = '/Users/dev/botmux/dist/cli.js';
    const pool = createEphemeralPool({ resolveLarkAppSecret: () => 'secret' });

    const req = request();
    // Fire the run; the default factory will fork our fake child. We only need
    // to prove fork() was reached (not the bogus src/worker.ts path), then let
    // the fake child close so the promise settles.
    const promise = pool.runNode(req);
    await waitFor(() => childProcessMock.fork.mock.calls.length > 0);
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
    const forkedModule = childProcessMock.fork.mock.calls[0]![0] as string;
    // Under vitest the module runs from the source tree, so import.meta.url
    // resolves distDir to <checkout>/src; in a real dist build it is dist/. The
    // invariant that matters either way: it forks worker.js (not the bogus
    // src/worker.ts the old fallback produced, which the fence rejected).
    expect(forkedModule.endsWith('worker.js')).toBe(true);
    expect(forkedModule).not.toContain('worker.ts');

    // Settle: emit close on the fake child so no timer leaks.
    const child = childProcessMock.fork.mock.results[0]!.value as EventEmitter;
    child.emit('close', 0);
    await promise.catch(() => { /* fence teardown on a fake pid may reject; irrelevant here */ });
  });
});

describe('optional scheduler current query preserves the legacy absent-field wire', () => {
  for (const form of ['absent', 'undefined', 'disabled-present'] as const) {
    it(`ACK current-query ${form}: unchanged default init and exact goal bytes without an extra query`, async () => {
      const req = request();
      const query = vi.fn(() => false);
      if (form === 'undefined') Object.assign(req, { isExecutionCurrent: undefined });
      if (form === 'disabled-present') Object.assign(req, { isExecutionCurrent: query });
      expect(req.executionCapacityGrant).toBeUndefined();
      const worker = new ScriptedWorker();
      const pool = createEphemeralPool({ factory: factoryFor(worker), workerPath: '/not-executed-query-worker.js',
        quiesceMs: 1, cancelGraceMs: 10000, resolveLarkAppSecret: () => 'fixture-not-network' });
      const running = pool.runNode(req).then(result => ({ result }), error => ({ error: String(error) }));
      try {
        await Promise.race([worker.waitForInit(), running]);
        expect(worker.init, 'an absent optional callback must not suppress legacy init').toBeDefined();
        const sessionId = syntheticSessionUuid(`v3-${req.runId}-${req.attemptId}`);
        // Read the actual contract independently: workerId is the only volatile
        // field in the captured default wire, never an expected value from init.
        const observer = openDatabaseSyncOrThrow(join(config.session.dataDir, 'session-stores', 'cli_app', 'sessions.db'), { readOnly: true });
        let originalWorkerId: string;
        try {
          const row = observer.prepare('SELECT value FROM contracts WHERE session_key=?').get(JSON.stringify(['cli_app', sessionId])) as { value: string };
          originalWorkerId = JSON.parse(row.value).worker.workerId;
          expect(originalWorkerId).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
        } finally { observer.close(); }
        expect(JSON.parse(JSON.stringify(worker.init))).toEqual({
          type: 'init', sessionId, chatId: `v3-chat-${req.runId}`, rootMessageId: `v3-root-${req.attemptId}`,
          workingDir: '/work/repo', cliId: 'claude-code',
          protectedMcpPolicy: { capabilities: [], protectedHomePaths: [], redactEnv: ['BOTMUX_PROTECTED_SECRET_FD'] },
          disableCliBypass: false, sandboxHidePaths: [], sandboxReadonlyPaths: [], sandboxNetwork: true,
          backendType: config.daemon.backendType === 'tmux' ? 'tmux' : 'pty', prompt: '', resume: false,
          larkAppId: 'cli_app', larkAppSecret: 'fixture-not-network', botName: 'cli_app', locale: 'zh',
          sessionContract: { version: 2, session: { appId: 'cli_app', sessionId }, worker: { workerId: originalWorkerId, generation: 1 },
            executionContinuations: true, executionContinuationFailures: true, executions: [] },
          // master 线协议重构后 sessionCommand.execution 随首轮 input 发送，不再挂在 init 上；
          // 本用例只验证可选 isExecutionCurrent 查询不改变 legacy init/goal 线。
        });
        worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
        worker.emitMessage({ type: 'prompt_ready' });
        await waitFor(() => worker.rawInputs.length === 1);
        expect(Buffer.from(worker.rawInputs[0], 'utf8')).toEqual(Buffer.from(`${GOAL_COMMAND} ${GOAL_COMMAND_OBJECTIVE}`, 'utf8'));
        expect(query).not.toHaveBeenCalled();
        worker.emitMessage({ type: 'final_output', content: 'done', lastUuid: 'query-wire', turnId: req.attemptId });
        await waitFor(() => worker.kills.includes('SIGTERM'));
        worker.emitExit(0);
        expect(await running).toMatchObject({ result: { status: 'ok' } });
      } finally {
        worker.emitExit(0);
        await running;
      }
    });
  }
});

describe('workflow node startup: folder trust and startup blockers', () => {
  afterEach(() => { __testOnly_resetBotRegistry(); });

  it.each(['configured', 'override', 'sandbox', 'different profile'] as const)(
    'prepares the frozen Claude profile only for its configured project: %s', async (scenario) => {
      const req = request();
      const cwd = join(dir, 'repo');
      const alias = join(dir, 'repo-link');
      const profile = join(dir, 'claude-profile');
      mkdirSync(cwd);
      mkdirSync(profile);
      symlinkSync(cwd, alias);
      req.botSnapshot.workingDir = alias;
      req.botSnapshot.cliConfigDir = profile;
      if (scenario === 'sandbox') req.botSnapshot.sandbox = true;
      registerBot({
        larkAppId: req.botSnapshot.larkAppId, larkAppSecret: 'test-only', cliId: 'claude-code', apiOnly: true,
        defaultWorkingDir: scenario === 'override' ? dir : cwd,
        cliConfigDir: scenario === 'different profile' ? dir : profile,
      });
      const stateFile = join(profile, '.claude.json');
      writeFileSync(stateFile, JSON.stringify({ account: 'preserved', projects: { other: { keep: true } } }));
      const worker = new ScriptedWorker();
      let stateAtSpawn: any;
      const running = createEphemeralPool({
        factory: { spawn: () => { stateAtSpawn = JSON.parse(readFileSync(stateFile, 'utf8')); return worker; } },
        workerPath: '/tmp/worker.js',
        resolveLarkAppSecret: () => 'secret',
      }).runNode(req);
      await worker.waitForInit();
      worker.emitExit(1);
      await running;
      // Claude keys trust by realpath(cwd); other keys in its hot state file survive.
      expect(stateAtSpawn).toEqual({ account: 'preserved', projects: {
        other: { keep: true }, ...(scenario === 'configured' ? { [realpathSync(cwd)]: { hasTrustDialogAccepted: true } } : {}),
      } });
    },
  );

  it.each(['folder_trust', 'login', 'api_key', 'update', 'terms', 'permission_mode'] as const)(
    'fails a node blocked on %s at once as retryable, waiting for the real worker close', async (kind) => {
      const req = { ...request(), timeoutMs: 1_800_000 };
      const worker = new ScriptedWorker();
      const running = createEphemeralPool({
        factory: factoryFor(worker), workerPath: '/tmp/worker.js', resolveLarkAppSecret: () => 'secret',
      }).runNode(req);
      await worker.waitForInit();
      worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
      let settled = false;
      void running.then(() => { settled = true; });
      worker.emitMessage({ type: 'user_notify', kind: 'cli_startup_blocked', message: 'startup requires intervention',
        startupBlocker: { kind, rule: `known-${kind}` } });
      // A readiness edge after the claimed failure must never submit the goal.
      worker.emitMessage({ type: 'prompt_ready' });
      await new Promise<void>(resolve => setImmediate(resolve));
      const closeRequests = worker.closeRequests;
      const settledBeforeClose = settled;
      worker.emit('exit', 0);
      await new Promise<void>(resolve => setImmediate(resolve));
      const settledOnExit = settled;
      worker.emit('close', 0);
      const result = await running;
      expect(closeRequests).toBe(1);
      expect(worker.rawInputs).toEqual([]);
      expect(settledBeforeClose).toBe(false);
      expect(settledOnExit).toBe(false);
      expect(result).toMatchObject({ status: 'fail',
        error: { code: `CLI_STARTUP_${kind.toUpperCase()}`, retryable: true, message: expect.stringContaining(kind) } });
    },
  );

  it('names the folder and the bot\'s CLI profile the person has to fix', async () => {
    const req = request();
    req.botSnapshot.cliConfigDir = join(dir, 'claude-profile');
    const worker = new ScriptedWorker();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'user_notify', kind: 'cli_startup_blocked', message: 'trust?',
      startupBlocker: { kind: 'folder_trust', rule: 'claude-folder-trust', folder: '/work/repo' } });
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    const result = await running;
    expect(result.error?.message).toContain('/work/repo');
    expect(result.error?.message).toContain(join(dir, 'claude-profile'));
  });

  it('keeps ordinary notices informational', async () => {
    const req = request();
    req.botSnapshot.cliId = 'codex';
    const worker = new ScriptedWorker();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'user_notify', message: 'ordinary status', kind: 'input_not_submitted' });
    worker.emitMessage({ type: 'user_notify', message: 'no kind at all' });
    expect(worker.closeRequests).toBe(0);
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    expect(worker.rawInputs).toHaveLength(1);
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'ok' });
  });

  it('lets cancellation win over a claimed startup failure', async () => {
    const worker = new ScriptedWorker();
    const ac = new AbortController();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', resolveLarkAppSecret: () => 'secret',
    }).runNode({ ...request(), cancelSignal: ac.signal });
    await worker.waitForInit();
    worker.emitMessage({ type: 'user_notify', kind: 'cli_startup_blocked', message: 'login required',
      startupBlocker: { kind: 'login', rule: 'known-login' } });
    ac.abort('manual-cancel');
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'cancelled', cancelReason: 'manual-cancel' });
    expect(worker.rawInputs).toEqual([]);
  });

  it('does not reclassify a running goal from a late startup notice', async () => {
    const worker = new ScriptedWorker();
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', resolveLarkAppSecret: () => 'secret',
    }).runNode(request());
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'user_notify', kind: 'cli_startup_blocked', message: 'stale startup notice',
      startupBlocker: { kind: 'login', rule: 'known-login' } });
    const closeRequests = worker.closeRequests;
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'ok' });
    expect(closeRequests).toBe(0);
    expect(worker.rawInputs).toHaveLength(1);
  });

  it('keeps a goal-scoped Codex runtime mismatch authoritative over a startup failure', async () => {
    const worker = new ScriptedWorker();
    const req = request();
    req.botSnapshot.cliId = 'codex';
    req.botSnapshot.model = 'gpt-6.1-sol';
    req.botSnapshot.reasoningEffort = 'high';
    req.botSnapshot.cliInstanceBinding = {
      version: 1, source: 'goal', instanceId: null, cliId: 'codex', codexHome: '/private/codex-repairer', authMode: 'shared',
    };
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', quiesceMs: 1, resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'active_runtime', model: 'gpt-5.6-sol', reasoningEffort: 'high' });
    worker.emitMessage({ type: 'user_notify', kind: 'cli_startup_blocked', message: 'login required',
      startupBlocker: { kind: 'login', rule: 'codex-sign-in' } });
    await waitFor(() => worker.kills.includes('SIGTERM'));
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'fail', error: { code: 'GOAL_RUNTIME_MISMATCH' } });
  });
});

describe('workflow node failure detail', () => {
  const pool = (worker: ScriptedWorker) => createEphemeralPool({
    factory: factoryFor(worker), workerPath: '/tmp/worker.js', quiesceMs: 1, resolveLarkAppSecret: () => 'secret',
  });

  it('fails at once on a worker error and keeps its message as the root cause', async () => {
    const worker = new ScriptedWorker();
    const running = pool(worker).runNode({ ...request(), timeoutMs: 1_800_000 });
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'error', message: 'Goal cleared after an unrecoverable error (model unavailable)' });
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({
      status: 'fail', failureDetail: 'Goal cleared after an unrecoverable error (model unavailable)',
    });
  });

  it('names a non-zero CLI exit', async () => {
    const worker = new ScriptedWorker();
    const running = pool(worker).runNode(request());
    await worker.waitForInit();
    worker.emitMessage({ type: 'claude_exit', code: 2, signal: null });
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'fail', failureDetail: 'CLI exited code=2 signal=null' });
  });

  it('names the exit code of a worker that died without a claimed outcome', async () => {
    const worker = new ScriptedWorker();
    const running = pool(worker).runNode(request());
    await worker.waitForInit();
    worker.emitExit(9);
    await expect(running).resolves.toMatchObject({ status: 'fail', failureDetail: 'worker exited code=9' });
  });

  it('names the node deadline when it expires', async () => {
    const worker = new ScriptedWorker();
    const running = pool(worker).runNode({ ...request(), timeoutMs: 20 });
    await worker.waitForInit();
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'fail', failureDetail: 'node timed out after 0s' });
  });

  it('fails at once when Claude clears its goal before any manifest exists', async () => {
    const worker = new ScriptedWorker();
    const running = pool(worker).runNode({ ...request(), timeoutMs: 1_800_000 });
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    worker.emitMessage({ type: 'error', message: 'Goal cleared after an unrecoverable error (authentication failed)', goalAborted: true });
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({
      status: 'fail', failureDetail: 'Goal cleared after an unrecoverable error (authentication failed)',
    });
  });

  it('settles on a manifest the goal already wrote when Claude clears the goal afterwards', async () => {
    const worker = new ScriptedWorker();
    const req = { ...request(), timeoutMs: 1_800_000 };
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', manifestPollMs: 5, manifestSettleMs: 40,
      resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    mkdirSync(dirname(req.env[GOAL_ENV.MANIFEST_PATH]!), { recursive: true });
    writeFileSync(req.env[GOAL_ENV.MANIFEST_PATH]!, '{"schemaVersion":1,"status":"ok"}');
    // Inside the manifest settle window: the closing turn's API call failed.
    worker.emitMessage({ type: 'error', message: 'Goal cleared after an unrecoverable error (context limit reached)', goalAborted: true });
    expect(worker.closeRequests).toBe(0);
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    // Settled on the manifest; the cause stays with it in case the runtime
    // finds that manifest invalid.
    await expect(running).resolves.toMatchObject({
      status: 'ok', failureDetail: 'Goal cleared after an unrecoverable error (context limit reached)',
    });
  });

  it('fails at once with the abort cause when the deferred-to manifest disappears', async () => {
    const worker = new ScriptedWorker();
    const req = { ...request(), timeoutMs: 1_800_000 };
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', manifestPollMs: 5, manifestSettleMs: 10_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    const manifestPath = req.env[GOAL_ENV.MANIFEST_PATH]!;
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, '{"schemaVersion":1');
    worker.emitMessage({ type: 'error', message: 'Goal cleared after an unrecoverable error (authentication failed)', goalAborted: true });
    rmSync(manifestPath);
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({
      status: 'fail', failureDetail: 'Goal cleared after an unrecoverable error (authentication failed)',
    });
  });

  it('keeps the abort cause when the node deadline ends a deferred settle', async () => {
    const worker = new ScriptedWorker();
    const req = { ...request(), timeoutMs: 150 };
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', manifestPollMs: 5, manifestSettleMs: 60_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    const manifestPath = req.env[GOAL_ENV.MANIFEST_PATH]!;
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, '{"schemaVersion":1}');
    worker.emitMessage({ type: 'error', message: 'Goal cleared after an unrecoverable error (billing)', goalAborted: true });
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({
      status: 'fail', failureDetail: 'Goal cleared after an unrecoverable error (billing); node timed out after 0s',
    });
  });

  it('keeps the abort cause when the CLI exits non-zero during a deferred settle', async () => {
    const worker = new ScriptedWorker();
    const req = { ...request(), timeoutMs: 1_800_000 };
    const running = createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', manifestPollMs: 5, manifestSettleMs: 60_000,
      resolveLarkAppSecret: () => 'secret',
    }).runNode(req);
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    const manifestPath = req.env[GOAL_ENV.MANIFEST_PATH]!;
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, '{"schemaVersion":1}');
    worker.emitMessage({ type: 'error', message: 'Goal cleared after an unrecoverable error (billing)', goalAborted: true });
    worker.emitMessage({ type: 'claude_exit', code: 1, signal: null });
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({
      status: 'fail', failureDetail: 'Goal cleared after an unrecoverable error (billing); CLI exited code=1 signal=null',
    });
  });

  it('names the pool\'s own reason when it closed the worker itself', async () => {
    const worker = new ScriptedWorker();
    const send = worker.send.bind(worker);
    worker.send = (msg: unknown) => {
      if ((msg as any)?.type === 'raw_input') throw new Error('ipc closed');
      send(msg);
    };
    const running = pool(worker).runNode(request());
    await worker.waitForInit();
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    await waitFor(() => worker.closeRequests === 1);
    worker.emitExit(0);
    await expect(running).resolves.toMatchObject({ status: 'fail', failureDetail: 'node ended by the pool (goal-send-failed)' });
  });

  it('carries no failure detail on success', async () => {
    const worker = new ScriptedWorker();
    const running = pool(worker).runNode(request());
    await worker.waitForInit();
    worker.emitExit(0);
    const result = await running;
    expect(result.status).toBe('ok');
    expect(result.failureDetail).toBeUndefined();
  });
});

describe('v3 ephemeral daemon-managed lark identity', () => {
  function managedPool(worker: ScriptedWorker, daemonManagedLarkIdentity = true, secret: string | undefined = 'secret') {
    return createEphemeralPool({
      factory: factoryFor(worker), workerPath: '/tmp/worker.js', quiesceMs: 1,
      resolveLarkAppSecret: () => secret, daemonManagedLarkIdentity,
    });
  }

  it('passes live lark facts and the frozen initiator, then revokes a crashed attempt and its files', async () => {
    vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', '7950');
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([{
      larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'traex',
      brand: 'lark', openApiBaseUrl: 'https://open.larksuite.example',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
      clientAssertion: { command: '/bin/true' },
      env: { ZDOTDIR: '/forged-zdotdir', BASH_ENV: '/forged-bash-env' },
    }]));
    const worker = new ScriptedWorker();
    const running = managedPool(worker, true, undefined).runNode({
      ...request(),
      botSnapshot: { larkAppId: 'cli_app', cliId: 'traex', workingDir: '/work/repo' },
      chatBinding: {
        larkAppId: 'cli_app', chatId: 'oc_chat', chatType: 'group', rootMessageId: 'om_root', ownerOpenId: 'ou_initiator',
      },
    });
    await worker.waitForInit();
    expect(worker.init).toMatchObject({
      cliId: 'traex', v3EphemeralLarkIdentity: true, larkToolBinding: true,
      ownerOpenId: 'ou_initiator',
      brand: 'lark', openApiBaseUrl: 'https://open.larksuite.example', larkAppSecret: '',
      larkToolTriggerUserAuth: { enabled: true, tools: ['lark-cli'] },
      larkClientAssertion: { command: '/bin/true' },
    });
    // Only lark is managed in an ephemeral attempt. Other trigger-user tools
    // and the shell lock must not drift away from the worker's spawn decision.
    expect(worker.init.triggerUserAuth).toBeUndefined();
    expect(worker.init.env?.ZDOTDIR).toBeUndefined();
    expect(worker.init.env?.BASH_ENV).toBeUndefined();

    const sid = worker.init.sessionId as string;
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    const procStart = readProcessStartIdentity(process.pid)!;
    worker.emitMessage({
      type: 'local_process_attestation', backendType: 'pty', credentialIsolated: false,
      cliPid: process.pid, cliProcStart: procStart, cliSpawnGeneration: 1,
    });
    worker.emitMessage({ type: 'managed_turn_origin', sessionId: sid, turnId: 'research/attempts/001', capability: 'worker-cap' });
    const origin = findV3EphemeralLarkIdentity(sid)?.managedTurnOrigin;
    expect(origin).toMatchObject({ turnId: 'research/attempts/001', callerOpenId: 'ou_initiator' });
    expect(origin?.preexistingProcessIdentities).toContain(`${process.pid}:${procStart}`);

    prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir: config.session.dataDir, sessionId: sid, appId: 'cli_app' });
    const identityDir = sessionIdentityBinDir(config.session.dataDir, sid);
    expect(existsSync(identityDir)).toBe(true);
    // No claude_exit: this is an outer worker crash, not a normal node result.
    worker.emitExit(1);
    await expect(running).resolves.toMatchObject({ status: 'fail' });
    expect(findV3EphemeralLarkIdentity(sid)).toBeUndefined();
    expect(existsSync(identityDir)).toBe(false);
  });

  it('pins the resolved data dir into the worker env when the daemon lacks SESSION_DATA_DIR', async () => {
    // A daemon launched without SESSION_DATA_DIR still resolves config.session.dataDir
    // via its fallback getter, but the worker's workflowLarkBindingMode gate reads the
    // literal env var. The pool must export the resolved root so both gates agree and
    // the wrapper installs.
    vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', '7950');
    const previous = process.env.SESSION_DATA_DIR;
    delete process.env.SESSION_DATA_DIR;
    try {
      const expectedDataDir = config.session.dataDir;
      expect(isAbsolute(expectedDataDir)).toBe(true);
      const worker = new ScriptedWorker();
      const factory = factoryFor(worker);
      const pool = createEphemeralPool({
        factory, workerPath: '/tmp/worker.js', quiesceMs: 1,
        resolveLarkAppSecret: () => 'secret', daemonManagedLarkIdentity: true,
      });
      const running = pool.runNode({ ...request() });
      await worker.waitForInit();
      expect(factory.lastOpts?.env?.SESSION_DATA_DIR).toBe(expectedDataDir);
      worker.emitExit(0);
      await running;
    } finally {
      if (previous === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previous;
    }
  });

  it('does not propagate a source app owner into a different node app', async () => {
    vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', '7950');
    const worker = new ScriptedWorker();
    const running = managedPool(worker).runNode({
      ...request(),
      chatBinding: {
        larkAppId: 'cli_source', chatId: 'oc_chat', chatType: 'group', rootMessageId: 'om_root', ownerOpenId: 'ou_source_human',
      },
    });
    await worker.waitForInit();
    expect(worker.init.ownerOpenId).toBeUndefined();
    const sid = worker.init.sessionId as string;
    worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
    worker.emitMessage({ type: 'prompt_ready' });
    const procStart = readProcessStartIdentity(process.pid)!;
    worker.emitMessage({
      type: 'local_process_attestation', backendType: 'pty', credentialIsolated: false,
      cliPid: process.pid, cliProcStart: procStart, cliSpawnGeneration: 1,
    });
    worker.emitMessage({ type: 'managed_turn_origin', sessionId: sid, turnId: 'research/attempts/001', capability: 'worker-cap' });
    const origin = findV3EphemeralLarkIdentity(sid)?.managedTurnOrigin;
    expect(origin?.callerOpenId).toBeUndefined();
    expect(origin?.provenanceIncomplete).toBe(true);
    worker.emitExit(0);
    await running;
  });

  it.each(['completed', 'cancelled'] as const)('revokes identity and files on %s teardown', async outcome => {
    vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', '7950');
    const worker = new ScriptedWorker();
    const cancel = new AbortController();
    const running = managedPool(worker).runNode({ ...request(), cancelSignal: cancel.signal });
    await worker.waitForInit();
    const sid = worker.init.sessionId as string;
    prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir: config.session.dataDir, sessionId: sid, appId: 'cli_app' });
    const identityDir = sessionIdentityBinDir(config.session.dataDir, sid);

    if (outcome === 'completed') {
      worker.emitMessage({ type: 'claude_exit', code: 0, signal: null });
      await waitFor(() => !findV3EphemeralLarkIdentity(sid));
      worker.emitExit(0);
    } else {
      cancel.abort('operator');
      await waitFor(() => !findV3EphemeralLarkIdentity(sid));
      worker.emitExit(130);
    }
    await expect(running).resolves.toMatchObject({ status: outcome === 'completed' ? 'ok' : 'cancelled' });
    expect(findV3EphemeralLarkIdentity(sid)).toBeUndefined();
    expect(existsSync(identityDir)).toBe(false);
  });

  it.each([
    { name: 'standalone without daemon opt-in', managed: false, bot: {} },
    { name: 'larkToolBinding=false', managed: true, bot: { larkToolBinding: false } },
    { name: 'apiOnly', managed: true, bot: { apiOnly: true } },
  ])('keeps $name unwrapped with no registration', async ({ managed, bot }) => {
    vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', '7950');
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([{
      larkAppId: 'cli_app', larkAppSecret: 'test-only', cliId: 'claude-code', ...bot,
    }]));
    const worker = new ScriptedWorker();
    const running = managedPool(worker, managed).runNode(request());
    await worker.waitForInit();
    expect(worker.init.v3EphemeralLarkIdentity).toBeUndefined();
    expect(worker.init.larkToolTriggerUserAuth).toBeUndefined();
    expect(findV3EphemeralLarkIdentity(worker.init.sessionId)).toBeUndefined();
    worker.emitExit(0);
    await running;
  });
});

function request(): RunNodeRequest {
  const attemptDir = join(dir, 'research', 'attempts', '001');
  return {
    runId: 'run-v3',
    attemptId: 'research/attempts/001',
    node: {
      id: 'research',
      type: 'goal',
      goal: 'write report',
      bot: 'cli_app',
      depends: [],
      inputs: [],
      humanGate: null,
    },
    botSnapshot: {
      larkAppId: 'cli_app',
      cliId: 'claude-code',
      workingDir: '/work/repo',
    },
    runDir: dir,
    attemptDir,
    inputsPath: join(attemptDir, 'inputs.json'),
    outputDir: join(attemptDir, 'work'),
    env: {
      [GOAL_ENV.GOAL_PATH]: join(attemptDir, 'goal.txt'),
      [GOAL_ENV.INPUTS_PATH]: join(attemptDir, 'inputs.json'),
      [GOAL_ENV.OUTPUT_DIR]: join(attemptDir, 'work'),
      [GOAL_ENV.MANIFEST_PATH]: join(attemptDir, 'manifest.json'),
      [GOAL_ENV.ATTEMPT_DIR]: attemptDir,
      [GOAL_ENV.V3_MARKER]: '1',
    },
    timeoutMs: 60_000,
  };
}

function factoryFor(worker: ScriptedWorker): WorkerProcessFactory & { lastOpts?: WorkerSpawnOptions } {
  const f = {
    lastOpts: undefined as WorkerSpawnOptions | undefined,
    spawn(opts: WorkerSpawnOptions): WorkerHandle {
      f.lastOpts = opts;
      return worker;
    },
  };
  return f;
}

class ScriptedWorker extends EventEmitter implements WorkerHandle {
  readonly pid = process.pid;
  readonly kills: string[] = [];
  readonly rawInputs: string[] = [];
  private lastRawInput: any;
  readonly autoReadyAfterInit: boolean;
  private readonly initialRuntimeIdentity: RuntimeIdentity;
  /** Mimics ChildProcess.connected; tests can flip it to a closed channel. */
  connected = true;
  /** When set, emit the target before runtime_binding and resume only on its ACK. */
  private readonly targetBeforeBinding?: { target: PersistentBackendTarget; persistId: string };
  private pendingTargetBinding?: ReturnType<WorkerSessionEventScope['beginRuntime']>;
  /** When set, the target ACK fails like a worker that exited mid-write. */
  private readonly targetAckFailure?: 'sync-throw' | 'async-epipe';
  /** When set, close IPC fails like a worker that exited mid-write. */
  private readonly closeSendFailure?: 'sync-throw' | 'async-epipe';
  closeRequests = 0;
  /** Number of close sends that carried a Node-style error callback. */
  closeCallbacks = 0;
  /** When set, the contract reply IPC fails like a worker that exited mid-write. */
  private readonly contractReplyFailure?: { target: 'reserved' | 'assigned' | 'both'; mode: 'sync-throw' | 'async-epipe' };
  /** Every persistent_backend_target_ack sent by the pool, with its error sink. */
  targetAcks: Array<{ persistId: string; callback: boolean }> = [];
  /** Every runtime_contract_* reply sent by the pool, with whether it had an error sink. */
  contractReplies: Array<{ type: string; callback: boolean }> = [];
  init: any;
  contractScope?: WorkerSessionEventScope;
  readyEmitted = false;
  private initResolve?: () => void;
  private initPromise = new Promise<void>((resolve) => { this.initResolve = resolve; });

  constructor(opts: {
    autoReadyAfterInit?: boolean;
    initialRuntimeIdentity?: RuntimeIdentity;
    targetBeforeBinding?: { target: PersistentBackendTarget; persistId: string };
    targetAckFailure?: 'sync-throw' | 'async-epipe';
    closeSendFailure?: 'sync-throw' | 'async-epipe';
    contractReplyFailure?: { target: 'reserved' | 'assigned' | 'both'; mode: 'sync-throw' | 'async-epipe' };
  } = {}) {
    super();
    this.autoReadyAfterInit = opts.autoReadyAfterInit ?? false;
    this.initialRuntimeIdentity = opts.initialRuntimeIdentity ?? { backend: 'tmux', physicalId: 'fake-worker', proof: 'opaque' };
    this.targetBeforeBinding = opts.targetBeforeBinding;
    this.targetAckFailure = opts.targetAckFailure;
    this.closeSendFailure = opts.closeSendFailure;
    this.contractReplyFailure = opts.contractReplyFailure;
  }

  send(msg: unknown, callback?: (error?: Error | null) => void): void {
    if ((msg as any)?.type === 'close') {
      this.closeRequests++;
      if (typeof callback === 'function') this.closeCallbacks++;
      if (this.closeSendFailure === 'sync-throw') {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
      }
      if (this.closeSendFailure === 'async-epipe') {
        const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
        // Node delivers late IPC write failures through the send callback.
        queueMicrotask(() => callback?.(epipe));
      }
    }
    const replyType = (msg as any)?.type;
    if (replyType === 'persistent_backend_target_ack') {
      const persistId = (msg as any).persistId;
      this.targetAcks.push({ persistId, callback: typeof callback === 'function' });
      if (this.targetAckFailure === 'sync-throw') {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
      }
      if (this.targetAckFailure === 'async-epipe') {
        const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
        queueMicrotask(() => (typeof callback === 'function' ? callback(epipe) : Promise.reject(epipe)));
      }
      if (this.pendingTargetBinding && this.targetBeforeBinding?.persistId === persistId) {
        const binding = this.pendingTargetBinding;
        this.pendingTargetBinding = undefined;
        this.emitMessage({ type: 'runtime_binding', bindingId: binding.bindingId, identity: this.initialRuntimeIdentity });
      }
    }
    if (replyType === 'runtime_contract_reserved' || replyType === 'runtime_contract_assigned') {
      const kind = replyType === 'runtime_contract_reserved' ? 'reserved' : 'assigned';
      this.contractReplies.push({ type: replyType, callback: typeof callback === 'function' });
      const fail = this.contractReplyFailure;
      if (fail && (fail.target === 'both' || fail.target === kind)) {
        const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
        if (fail.mode === 'sync-throw') throw epipe;
        // With an error sink Node routes the failure to the callback; without one
        // the same late write failure becomes an unhandled rejection.
        queueMicrotask(() => (typeof callback === 'function' ? callback(epipe) : Promise.reject(epipe)));
      }
    }
    if ((msg as any)?.type === 'init' && !this.init) {
      this.init = msg;
      const contract = (msg as any).sessionContract;
      if (contract) {
        this.contractScope = new WorkerSessionEventScope(contract.session, contract.worker);
        const binding = this.contractScope.beginRuntime();
        this.contractScope.enterRuntime(binding);
        this.emitMessage({ type: 'runtime_binding_started', bindingId: binding.bindingId });
        if (this.targetBeforeBinding) {
          this.pendingTargetBinding = binding;
          this.emitMessage({ type: 'persistent_backend_target', ...this.targetBeforeBinding });
        } else {
          this.emitMessage({ type: 'runtime_binding', bindingId: binding.bindingId, identity: this.initialRuntimeIdentity });
        }
      }
      this.initResolve?.();
      if (this.autoReadyAfterInit) {
        setImmediate(() => {
          this.readyEmitted = true;
          this.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
        });
      }
    }
    if ((msg as any)?.type === 'runtime_contract_assigned') this.contractScope?.assign((msg as any).bindingId, (msg as any).runtime);
    if ((msg as any)?.type === 'raw_input') {
      this.lastRawInput = msg;
      this.rawInputs.push((msg as any).content);
    }
  }

  kill(signal?: NodeJS.Signals): void {
    this.kills.push(signal ?? 'SIGTERM');
  }

  waitForInit(): Promise<void> {
    return this.initPromise;
  }

  emitMessage(msg: unknown): void {
    const binding = this.contractScope?.currentBinding();
    // Origin publication belongs to the goal execution admitted at init, just
    // like prompt_ready; contract-managed workers must carry that exact scope.
    const execution = ['managed_turn_origin', 'managed_turn_origin_revoked'].includes((msg as any).type)
      ? this.lastRawInput?.sessionCommand?.execution
      : (msg as any).type === 'prompt_ready' ? this.init?.sessionCommand?.execution : undefined;
    const origin = binding && { bindingId: binding.bindingId, runtime: binding.runtime, execution };
    this.emit('message', this.contractScope && origin ? { ...(msg as any), sessionContract: this.contractScope.envelope(origin) } : msg);
  }

  emitExit(code: number | null): void {
    this.emit('exit', code);
    this.emit('close', code);
  }
}

class UnbindableWorker extends EventEmitter implements WorkerHandle {
  // Valid integer shape, but deliberately not a live process identity.
  readonly pid = 0x7fff_fffe;
  closeRequested = false;

  send(msg: unknown): void {
    if ((msg as { type?: string })?.type === 'close') this.closeRequested = true;
  }

  kill(): void { /* test controls outer close explicitly */ }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition did not become true');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('capacity closure probe: v3 must share the Bot total limit', () => {
  // Scoped receiver fixture: this probe drives the real cli_app SQLite authority.
  // It must NOT be a file-level beforeEach — the minimal registration (no
  // cliConfigDir) would shadow the richer BOTS_CONFIG fixture used by the
  // log-limit tests earlier in this file and change their pre-spawn folder-trust
  // path (a synthetic /work/repo cwd warning would trip the pre-filled 64MB log
  // before the worker is spawned, leaving waitForInit hanging).
  beforeEach(() => {
    registerCapacityFixtureBot({ larkAppId: 'cli_app', larkAppSecret: '', apiOnly: true, cliId: 'claude-code' });
    capacityFixtureStore.init('cli_app');
  });
  it('never spawns a second live ephemeral worker when Bot total is one', async () => {
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'capacity-global.json'));
    writeFileSync(join(dir, 'capacity-global.json'), JSON.stringify({ executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 } }));
    invalidateGlobalConfigCache();
    const workers: ScriptedWorker[] = [];
    const factory: WorkerProcessFactory = { spawn: () => { const worker = new ScriptedWorker(); workers.push(worker); return worker; } };
    const pool = createEphemeralPool({ factory, workerPath: '/not-executed-worker.js', quiesceMs: 1, resolveLarkAppSecret: () => 'fixture-not-network' });
    const controllers = [new AbortController(), new AbortController()];
    const first = request();
    const second = request();
    second.attemptId = 'research/attempts/002';
    second.attemptDir = second.attemptDir.replace(/001$/, '002');
    second.env = Object.fromEntries(Object.entries(second.env).map(([key, value]) => [key, value.replaceAll('/001', '/002')]));
    // Approved direct-pool boundary (om_x100b60ce4b23d8a4dd531179418f4b7):
    // keep the original spawn-count assertion, but supply its durable owner.
    const { runWorkflow } = await import('../src/workflows/v3/runtime.js');
    const { validateDag } = await import('../src/workflows/v3/dag.js');
    const running = [first, second].map((req, index) => runWorkflow(
      validateDag({ runId: `capacity-pool-${index}`, nodes: [{ id: 'research', type: 'goal', goal: 'original pool capacity control' }] }),
      { runNode: pool.runNode, resolveBotSnapshot: () => req.botSnapshot, validateManifest: async () => ({ ok: false }) },
      { baseDir: join(dir, 'managed-runs'), cancelSignal: controllers[index].signal },
    ));
    try {
      await waitFor(() => workers.length >= 1);
      await sleep(100);
      expect(workers).toHaveLength(1);
    } finally {
      for (const controller of controllers) controller.abort('test-cleanup');
      await sleep(5);
      for (const worker of workers) worker.emitExit(130);
      await Promise.allSettled(running);
      invalidateGlobalConfigCache();
    }
  });
});


// External receiver fixture only: native SQLite authority; all original controls
// and the preserved external spawn assertion remain byte-identical. The fixture
// registration is scoped to the capacity closure describe above.
import * as capacityFixtureStore from '../src/services/session-store.js';
import { registerBot as registerCapacityFixtureBot } from '../src/bot-registry.js';
