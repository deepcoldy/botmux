/**
 * PR1 mitigation: reclaim a managed TRAE worker whose executable was replaced
 * on disk, without ever killing work that still belongs to the old generation.
 *
 * Covers the safety predicate matrix, request idempotency, shared-entry
 * detection, late attestation fences, and the final-delivery retry edge.
 *
 * Run: bun x vitest run --project unit test/worker-pool-traex-install-reclaim.test.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promises as fsPromises } from 'node:fs';
import * as snapshotModule from '../src/services/traex-runtime-snapshot.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';

const emitHookEventMock = vi.fn();

vi.mock('../src/services/hook-runner.js', () => ({
  emitHookEvent: (...args: unknown[]) => emitHookEventMock(...args),
}));

vi.mock('../src/im/lark/client.js', () => {
  class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  }
  return { updateMessage: vi.fn(async () => {}), deleteMessage: vi.fn(async () => {}), MessageWithdrawnError };
});

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{"type":"streaming"}'),
  buildSessionCard: vi.fn(() => '{"type":"session"}'),
  buildTuiPromptCard: vi.fn(() => '{"type":"tui"}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{"type":"tui-resolved"}'),
  getCliDisplayName: vi.fn(() => 'TRAE'),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'traex' },
    resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'tmux', cliId: 'traex' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(), updateSession: vi.fn(), updateSessionPid: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()), saveFrozenCards: vi.fn(),
}));

vi.mock('../src/core/session-manager.js', () => ({
  prepareFollowUpReforkInput: (_ds: unknown, input: unknown) => input,
  ensureSessionWhiteboard: vi.fn(), persistStreamCardState: vi.fn(),
}));

vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));

vi.mock('../src/core/dashboard-rows.js', () => ({
  composeRowFromActive: vi.fn(() => ({ tokenUsage: null })),
}));

vi.mock('../src/skills/installer.js', () => ({ ensureSkills: vi.fn() }));
vi.mock('../src/adapters/cli/registry.js', () => ({ createCliAdapterSync: vi.fn() }));
vi.mock('../src/adapters/cli/claude-code.js', () => ({ claudeJsonlPathForSession: vi.fn() }));
vi.mock('../src/adapters/backend/tmux-backend.js', () => ({ TmuxBackend: class {} }));
// This host's shared node_modules is intentionally not fully installed; the
// worker-pool import graph only needs the TOML parser symbol.
vi.mock('smol-toml', () => ({ parse: vi.fn(() => ({})) }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

import {
  initWorkerPool,
  __testOnly_setupWorkerHandlers,
  __testOnly_setSuspendBackingVerifier,
  __testOnly_canSafelyReclaimWorkerForInstallChange,
  __testOnly_runPendingSuspendIfSettled,
  __testOnly_resetOrdinaryImDeliveries,
  requestInstallChangeSuspend,
  sweepTraexInstallChanges,
  suspendWorker,
  sendWorkerInput,
  promoteQueuedActivationTail,
  hasCleanlyDrainedQueuedActivationTail,
  resolveQuarantinedForkPlan,
  reconcileQueuedActivationOnWorkerDetach,
  installReclaimPendingForCurrentGeneration,
  transferQueuedActivationOwnershipToNew,
  hasPendingOrdinaryImInput,
  recordWorkerCliInputBacklog,
} from '../src/core/worker-pool.js';
import { releaseCancelledActivationWork, retryCancelledActivationPersistence, clearTombstonedActivationHeadForRelease, hasRecoverableActivationHead } from '../src/core/deferred-schedule-settlement.js';
import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';
import type { DaemonSession } from '../src/core/types.js';
import type { ExecutableIdentity } from '../src/services/cli-install-identity.js';
import { readRunningExeIdentity, resolveInstallIdentity } from '../src/services/cli-install-identity.js';
import { observeTraexInstall, verifyReattachedTraexSnapshotFresh, __testOnly_resetTraexInstallWatch } from '../src/services/traex-install-watch.js';
import { isTraexProcess } from '../src/core/traex-leaf-pid.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { standaloneSleep } from './helpers/standalone-sleep.js';
import { materializeTraexSnapshot } from '../src/services/traex-runtime-snapshot.js';
import * as sessionStore from '../src/services/session-store.js';
import { t } from '../src/i18n/index.js';
import * as scheduler from '../src/core/scheduler.js';

const dirs: string[] = [];
const children: ChildProcess[] = [];

function tempEntry(content = 'traex-release'): { entry: string; identity: ExecutableIdentity } {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-traex-reclaim-'));
  dirs.push(dir);
  const entry = join(dir, 'traex');
  writeFileSync(entry, content);
  return { entry, identity: resolveInstallIdentity(entry)! };
}

function makeFakeWorker() {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.send = vi.fn();
  worker.kill = vi.fn();
  worker.once = vi.fn();
  worker.pid = 4242;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  return worker;
}

function makeDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: 'sid-traex', rootMessageId: 'om_root', chatId: 'oc_chat', title: 'TRAE',
      status: 'active', createdAt: new Date('2026-11-09T00:00:00.000Z').toISOString(), chatType: 'group',
      cliId: 'traex', workingDir: '/repo', cliSessionId: 'native-known',
    },
    worker: makeFakeWorker(),
    workerReady: true,
    lastScreenStatus: 'idle',
    workerGeneration: 7,
    larkAppId: 'app_test',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: 1,
    lastMessageAt: 2,
    hasHistory: true,
    workingDir: '/repo',
    displayMode: 'hidden',
    lastScreenContent: '',
    initConfig: { backendType: 'tmux', cliId: 'traex' },
    ...overrides,
  } as unknown as DaemonSession;
}

function detail(
  entry: string,
  running: ExecutableIdentity,
  installed: ExecutableIdentity,
  installAtSpawn: ExecutableIdentity = running,
) {
  return { entry, running, installAtSpawn, install: installed };
}

beforeEach(() => {
  vi.clearAllMocks();
  __testOnly_resetTraexInstallWatch();
  __testOnly_setSuspendBackingVerifier(() => true);
  initWorkerPool({
    sessionReply: vi.fn(async () => 'om_notice'),
    getSessionWorkingDir: () => '/repo',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  } as any);
});

afterEach(async () => {
  __testOnly_setSuspendBackingVerifier();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    await new Promise<void>(resolve => {
      child.once('exit', () => resolve());
      child.kill('SIGKILL');
    });
  }
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe('canSafelyReclaimWorkerForInstallChange', () => {
  it('accepts a quiet, fully owned worker even though the reclaim request is queued', () => {
    const ds = makeDs();
    ds.pendingSuspendReason = 'cli_install_changed';
    ds.pendingSuspendGeneration = ds.workerGeneration;
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);
  });

  it('is backend-neutral: a quiet PTY worker is eligible too (retirement path)', () => {
    const ds = makeDs();
    ds.initConfig = { backendType: 'pty', cliId: 'traex' } as any;
    ds.session.backendType = 'pty';
    ds.pendingSuspendReason = 'cli_install_changed';
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);
  });

  it.each([
    ['no worker', (ds: DaemonSession) => { ds.worker = null; }],
    ['dead worker', (ds: DaemonSession) => { (ds.worker as any).killed = true; }],
    ['inactive session', (ds: DaemonSession) => { ds.session.status = 'suspended'; }],
    ['adopted worker', (ds: DaemonSession) => { ds.adoptedFrom = 'legacy'; }],
    ['adopt mode', (ds: DaemonSession) => { ds.initConfig = { ...ds.initConfig!, adoptMode: true } as any; }],
    ['locked by operator', (ds: DaemonSession) => { ds.session.locked = true; }],
    ['worker not ready', (ds: DaemonSession) => { ds.workerReady = false; }],
    ['protected mutation', (ds: DaemonSession) => { ds.session.queued = true; }],
    ['activation pending', (ds: DaemonSession) => { ds.session.queuedActivationPending = true; }],
    ['activation tail', (ds: DaemonSession) => { ds.session.queuedActivationTail = [{ id: 't' } as any]; }],
    ['pending prompt', (ds: DaemonSession) => { ds.pendingPrompt = 'hi'; }],
    ['pending turn id', (ds: DaemonSession) => { ds.pendingTurnId = 'turn'; }],
    ['pending raw input', (ds: DaemonSession) => { ds.pendingRawInput = 'raw'; }],
    ['pending follow-up', (ds: DaemonSession) => { ds.pendingFollowUpInput = 'f'; }],
    ['follow-up queue', (ds: DaemonSession) => { ds.pendingFollowUps = ['a']; }],
    ['cascade in flight', (ds: DaemonSession) => { ds.cascadeInFlight = true; }],
    ['cascade deferred', (ds: DaemonSession) => { ds.cascadeDeferred = ['x']; }],
    ['tui prompt', (ds: DaemonSession) => { ds.tuiPromptCardId = 'card'; }],
    ['agent attention', (ds: DaemonSession) => { ds.agentAttention = true; }],
    ['usage limit', (ds: DaemonSession) => { ds.usageLimit = true; }],
    ['background task', (ds: DaemonSession) => { ds.backgroundTaskCount = 1; }],
    ['final delivery in flight', (ds: DaemonSession) => {
      ds.finalOutputDeliveriesInFlight = new Set([Promise.resolve()]);
    }],
    ['remote close', (ds: DaemonSession) => { ds.remoteCloseState = { state: 'closing' } as any; }],
    ['repo setup', (ds: DaemonSession) => { ds.pendingRepo = { repo: 'r' } as any; }],
    ['initial start', (ds: DaemonSession) => { ds.initialStartPending = true; }],
  ])('rejects when busy: %s', (_label, mutate) => {
    const ds = makeDs();
    ds.pendingSuspendReason = 'cli_install_changed';
    mutate(ds);
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(false);
  });
  it('reclaims with a replacement-owned tail and hands it to the replacement callback', async () => {
    const reclaimed = vi.fn();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_notice'),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onInstallChangeReclaimed: reclaimed,
    } as any);
    const ds = makeDs({
      pendingSuspendReason: 'cli_install_changed',
      pendingSuspendGeneration: 7,
    });
    ds.session.queuedActivationTail = [{ turnId: 'om_new_tail', ownerRuntime: 'new' } as any];
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);

    const worker = ds.worker as any;
    __testOnly_runPendingSuspendIfSettled(ds);
    await Promise.resolve();
    expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
    expect(reclaimed).toHaveBeenCalledWith(ds);
    expect(ds.session.queuedActivationTail?.[0]?.ownerRuntime).toBe('new');

    const oldOwned = makeDs({ pendingSuspendReason: 'cli_install_changed', pendingSuspendGeneration: 7 });
    oldOwned.session.queuedActivationTail = [{ turnId: 'om_old_tail', ownerRuntime: 'old' } as any];
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(oldOwned)).toBe(false);
    expect(suspendWorker(oldOwned, 'cli_install_changed')).toBe(false);
  });

  it('transfers tail ownership atomically and restores it on persistence failure', () => {
    const ds = makeDs();
    ds.session.queuedActivationTail = [
      { turnId: 'om_old', ownerRuntime: 'old' } as any,
      { turnId: 'om_new', ownerRuntime: 'new' } as any,
    ];
    expect(transferQueuedActivationOwnershipToNew(ds)).toBe(true);
    expect(ds.session.queuedActivationTail?.every(entry => entry.ownerRuntime === 'new')).toBe(true);

    const failing = makeDs();
    failing.session.queuedActivationTail = [{ turnId: 'om_old', ownerRuntime: 'old' } as any];
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => { throw new Error('controlled ownership write failure'); });
    expect(transferQueuedActivationOwnershipToNew(failing)).toBe(false);
    expect(failing.session.queuedActivationTail?.[0]?.ownerRuntime).toBe('old');
  });

  it('retires a PTY worker for install change and invokes the replacement callback', async () => {
    const reclaimed = vi.fn();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_notice'), getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1, closeSession: vi.fn(), onInstallChangeReclaimed: reclaimed,
    } as any);
    const ds = makeDs({
      initConfig: { backendType: 'pty', cliId: 'traex' },
      pendingSuspendReason: 'cli_install_changed', pendingSuspendGeneration: 7,
    });
    ds.session.queuedActivationTail = [{ turnId: 'om_pty_tail', ownerRuntime: 'new' } as any];
    const worker = ds.worker as any;
    __testOnly_runPendingSuspendIfSettled(ds);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(reclaimed).toHaveBeenCalledWith(ds);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'close' }));
  });

  it('dedupes runtime-deferred notices and suppresses them for silent scheduled turns', async () => {
    const ds = makeDs();
    const replies: unknown[][] = [];
    initWorkerPool({
      sessionReply: vi.fn(async (...args: unknown[]) => { replies.push(args); return 'om_notice'; }),
      getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    const message = { type: 'traex_runtime_deferred', detail: 'blocked A', blockers: [] };
    worker.emit('message', message);
    worker.emit('message', message);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(1);

    ds.silentScheduledTurns = new Map([['om_silent', Date.now()]]);
    worker.emit('message', { type: 'traex_runtime_deferred', turnId: 'om_silent', detail: 'blocked B', blockers: [] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(1);

    ds.session.vcMeetingReceiver = {} as any;
    worker.emit('message', { type: 'traex_runtime_deferred', turnId: 'om_vc', dispatchAttempt: 2,
      detail: 'blocked durable VC', blockers: [] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(1);
    // A plain human turn on the same receiver remains visible without an
    // attempt/meeting origin; only the durable attempted turn is suppressed.
    worker.emit('message', { type: 'traex_runtime_deferred', turnId: 'om_plain', detail: 'blocked plain VC', blockers: [] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(2);
  });

  it('keeps one blocked notice across a 78 exit and the next worker generation', async () => {
    const ds = makeDs();
    const replies: unknown[][] = [];
    initWorkerPool({
      sessionReply: vi.fn(async (...args: unknown[]) => { replies.push(args); return 'om_notice'; }),
      getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
    const first = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, first);
    const message = { type: 'traex_runtime_deferred', terminal: true, detail: 'cross-generation blocker', blockers: [] };
    first.emit('message', message);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(1);
    first.emit('exit', 78, null);
    await new Promise(resolve => setTimeout(resolve, 20));

    const second = makeFakeWorker();
    ds.worker = second;
    ds.workerGeneration += 1;
    ds.session.workerGeneration = ds.workerGeneration;
    ds.workerReady = true;
    __testOnly_setupWorkerHandlers(ds, second);
    second.emit('message', message);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(1);

    second.emit('message', { ...message, detail: 'cross-generation blocker changed' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(2);
  });

  it.each([78, 77])('retries a failed terminal notice on the next generation instead of caching the rejection (exit %s)', async code => {
    const ds = makeDs();
    let attempts = 0;
    let delivered = 0;
    initWorkerPool({
      sessionReply: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('controlled notice outage');
        delivered += 1;
        return 'om_notice';
      }),
      getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
    const first = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, first);
    const message = {
      type: code === 77 ? 'traex_runtime_post_dispatch' : 'traex_runtime_deferred',
      terminal: true, detail: `retry-after-reject-${code}`, blockers: [],
    };
    first.emit('message', message);
    await vi.waitFor(() => expect(attempts).toBe(1));
    first.emit('exit', code, null);
    await new Promise(resolve => setTimeout(resolve, 20));

    const second = makeFakeWorker();
    ds.worker = second;
    ds.workerGeneration += 1;
    ds.session.workerGeneration = ds.workerGeneration;
    ds.workerReady = true;
    __testOnly_setupWorkerHandlers(ds, second);
    second.emit('message', message);
    await vi.waitFor(() => expect(attempts).toBe(2));
    expect(delivered).toBe(1);
  });

  it('keeps a newer same-millisecond successful notice when the old send rejects late', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const ds = makeDs();
    let attempts = 0;
    let rejectFirst!: (error: Error) => void;
    const firstReply = new Promise<string>((_resolve, reject) => { rejectFirst = reject; });
    initWorkerPool({
      sessionReply: vi.fn(() => {
        attempts += 1;
        return attempts === 1 ? firstReply : Promise.resolve('om_notice');
      }),
      getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
    const message = { type: 'traex_runtime_deferred', terminal: true, detail: 'same-ms-old-reject', blockers: [] };
    const replaceWorker = () => {
      const next = makeFakeWorker();
      ds.worker = next;
      ds.workerGeneration += 1;
      ds.session.workerGeneration = ds.workerGeneration;
      ds.workerReady = true;
      __testOnly_setupWorkerHandlers(ds, next);
      return next;
    };
    try {
      const first = ds.worker as any;
      __testOnly_setupWorkerHandlers(ds, first);
      first.emit('message', message);
      await vi.waitFor(() => expect(attempts).toBe(1));
      // End the old lifecycle without an extra startup-failure reply. Its cache
      // entry is cleared, but its actual Lark send is still pending.
      first.killed = true;
      first.emit('exit', 0, null);
      await new Promise(resolve => setTimeout(resolve, 20));

      const second = replaceWorker();
      second.emit('message', message);
      await vi.waitFor(() => expect(attempts).toBe(2));
      // Second send succeeded in the SAME millisecond. Only now does the old
      // send reject; object identity must keep the second generation's entry.
      rejectFirst(new Error('late first-generation rejection'));
      await new Promise(resolve => setTimeout(resolve, 0));
      second.emit('exit', 78, null);
      await new Promise(resolve => setTimeout(resolve, 20));

      const third = replaceWorker();
      third.emit('message', message);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(attempts).toBe(2);
    } finally {
      rejectFirst?.(new Error('test cleanup'));
      now.mockRestore();
    }
  });

  it('corrects a scheduled run only for pre-dispatch deferral, never for a dispatched RPC opening', async () => {
    const correction = vi.spyOn(scheduler, 'noteWorkerRuntimeDeferred').mockImplementation(() => true);
    const ds = makeDs();
    const turnId = 'schedule:defer001:00000000-0000-0000-0000-000000000000';
    ds.session.scheduledRuns = { [turnId]: { taskId: 'defer001', runId: 'run-rpc', turnId } };
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_notice'), getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    try {
      worker.emit('message', {
        type: 'traex_runtime_deferred', terminal: true, detail: 'scheduled pre-dispatch',
        blockers: [], turnId, dispatchAttempt: 1,
      });
      await vi.waitFor(() => expect(correction).toHaveBeenCalledTimes(1));
      worker.emit('message', {
        type: 'traex_runtime_post_dispatch', terminal: true, detail: 'scheduled post-dispatch',
        blockers: [], turnId, dispatchAttempt: 1,
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(correction).toHaveBeenCalledTimes(1);
    } finally {
      correction.mockRestore();
    }
  });

  it('renders localized suspend commands and does not hide a post-dispatch terminal behind an earlier wait', async () => {
    const ds = makeDs();
    const replies: unknown[][] = [];
    initWorkerPool({
      sessionReply: vi.fn(async (...args: unknown[]) => { replies.push(args); return 'om_notice'; }),
      getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    const blockers = [
      { occupantId: 'occ-a', comboKey: 'a', phase: 'running', sessionId: 'sid-blocker-a' },
      { occupantId: 'occ-b', comboKey: 'b', phase: 'running', sessionId: 'sid-blocker-b' },
    ];
    worker.emit('message', { type: 'traex_runtime_deferred', detail: 'localized blocker', blockers });
    await new Promise(resolve => setTimeout(resolve, 0));
    const suspendHint = `${t('worker.traex_runtime_suspend_sessions', {
      commands: 'botmux suspend sid-blocker-a ; botmux suspend sid-blocker-b',
    }, 'zh')} `;
    expect(replies[0]?.[1]).toBe(t('worker.traex_runtime_deferred', { detail: 'localized blocker', suspendHint }, 'zh'));

    worker.emit('message', {
      type: 'traex_runtime_post_dispatch', terminal: true, detail: 'localized blocker', blockers,
      turnId: 'om_rpc_opening', dispatchAttempt: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(2);
    expect(replies[1]?.[1]).toBe(t('worker.traex_runtime_post_dispatch', { detail: 'localized blocker', suspendHint }, 'zh'));
    expect(ds.initialStartPending).toBe(false);

    worker.emit('message', {
      type: 'traex_runtime_deferred', terminal: true, journalFailed: true,
      detail: 'pre-dispatch preservation failure', blockers,
    });
    worker.emit('message', {
      type: 'traex_runtime_post_dispatch', terminal: true, journalFailed: true,
      detail: 'post-dispatch preservation failure', blockers,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(4);
    expect(replies[2]?.[1]).toBe(t('worker.traex_runtime_deferred_preserve_failed', {
      detail: 'pre-dispatch preservation failure', suspendHint,
    }, 'zh'));
    expect(replies[3]?.[1]).toBe(t('worker.traex_runtime_post_dispatch_preserve_failed', {
      detail: 'post-dispatch preservation failure', suspendHint,
    }, 'zh'));
  });
});

describe('requestInstallChangeSuspend', () => {
  it('queues one request bound to the current generation', () => {
    const { entry, identity } = tempEntry();
    const ds = makeDs();
    const queued = requestInstallChangeSuspend(ds, detail(entry, identity, identity), { tryNow: false });
    expect(queued).toBe(true);
    expect(ds.pendingSuspendReason).toBe('cli_install_changed');
    expect(ds.pendingSuspendGeneration).toBe(ds.workerGeneration);
  });

  it('keeps the existing request and generation when detection repeats', () => {
    const { entry, identity } = tempEntry();
    const ds = makeDs();
    requestInstallChangeSuspend(ds, detail(entry, identity, identity), { tryNow: false });
    const generation = ds.pendingSuspendGeneration;
    expect(requestInstallChangeSuspend(ds, detail(entry, identity, identity), { tryNow: false })).toBe(false);
    expect(ds.pendingSuspendGeneration).toBe(generation);
  });

  it('never overwrites a manual suspend already queued', () => {
    const { entry, identity } = tempEntry();
    const ds = makeDs();
    ds.pendingSuspendReason = 'manual_suspend';
    ds.pendingSuspendGeneration = ds.workerGeneration;
    expect(requestInstallChangeSuspend(ds, detail(entry, identity, identity), { tryNow: false })).toBe(false);
    expect(ds.pendingSuspendReason).toBe('manual_suspend');
  });

  it('does not suspend while the generation still owns a background task, then does after it ends', () => {
    const { entry, identity } = tempEntry('release-new');
    // The worker runs the OLD image; the install entry already names the new
    // one. A claim must carry that exact stale object or the fresh
    // re-validation would (correctly) treat it as reverted.
    const stale = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const ds = makeDs({
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: stale, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
    });
    const worker = ds.worker as any;
    ds.backgroundTaskCount = 1;
    requestInstallChangeSuspend(ds, detail(entry, stale, identity), { tryNow: true });
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBe('cli_install_changed');

    ds.backgroundTaskCount = 0;
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
  });
});

describe('sweepTraexInstallChanges', () => {
  it('queues every stale worker sharing one install entry and leaves current workers alone', () => {
    const { entry, identity } = tempEntry('release-0.213.1');
    const stale = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const attestation = (exe: ExecutableIdentity) => ({
      backendType: 'tmux' as const, credentialIsolated: false, cliExe: exe, cliInstallEntry: entry,
      cliInstallAtSpawn: exe,
    });

    const a = makeDs({ lastScreenStatus: 'working', localProcessAttestation: attestation(stale) });
    const b = makeDs({ lastScreenStatus: 'working', localProcessAttestation: attestation(stale) });
    const c = makeDs({ lastScreenStatus: 'working', localProcessAttestation: attestation(identity) });

    expect(sweepTraexInstallChanges([a, b, c], { cliId: 'traex' }, 1_000)).toBe(2);
    expect(a.pendingSuspendReason).toBe('cli_install_changed');
    expect(b.pendingSuspendReason).toBe('cli_install_changed');
    expect(c.pendingSuspendReason).toBeUndefined();
  });

  it('leaves a worker running a user-pinned old executable alone', () => {
    // A pinned config points the install entry at the very binary the worker
    // launched, so the running inode still matches — no reclaim, no config edit.
    const { entry, identity } = tempEntry('pinned-0.213.1');
    const pinned = makeDs({
      lastScreenStatus: 'idle',
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: identity, cliInstallEntry: entry,
        cliInstallAtSpawn: identity,
      },
    });
    expect(sweepTraexInstallChanges([pinned], { cliId: 'traex' }, 3_000)).toBe(0);
    expect(pinned.pendingSuspendReason).toBeUndefined();
  });

  it('does not touch non-TRAE, unknown, or adopted workers', () => {
    const { entry, identity } = tempEntry();
    const stale = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const unknown = makeDs({ localProcessAttestation: undefined });
    const adopted = makeDs({
      adoptedFrom: 'legacy',
      localProcessAttestation: { backendType: 'tmux', credentialIsolated: false, cliExe: stale, cliInstallEntry: entry },
    });
    const otherCli = makeDs({
      session: { ...makeDs().session, cliId: 'claude-code' },
      localProcessAttestation: { backendType: 'tmux', credentialIsolated: false, cliExe: stale, cliInstallEntry: entry },
    });

    expect(sweepTraexInstallChanges([unknown, adopted, otherCli], { cliId: 'traex' }, 2_000)).toBe(0);
  });
});

describe('attestation fences', () => {
  it('ignores an attestation from a replaced worker generation', async () => {
    const { entry, identity } = tempEntry();
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    __testOnly_setupWorkerHandlers(ds, worker);
    const reserved = ds.workerGeneration!;
    ds.workerGeneration = reserved + 1;

    worker.emit('message', {
      type: 'local_process_attestation', backendType: 'tmux', credentialIsolated: false,
      cliExe: identity, cliInstallEntry: entry, cliSpawnGeneration: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(ds.localProcessAttestation).toBeUndefined();
  });

  it('ignores a late attestation from an older CLI spawn of the same worker', async () => {
    const { entry, identity } = tempEntry();
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    __testOnly_setupWorkerHandlers(ds, worker);
    ds.localProcessAttestation = {
      backendType: 'tmux', credentialIsolated: false, cliExe: identity, cliInstallEntry: entry, cliSpawnGeneration: 3,
    };
    const newer = { ...identity, ino: '999', source: 'linux-proc-exe' as const };

    worker.emit('message', {
      type: 'local_process_attestation', backendType: 'tmux', credentialIsolated: false,
      cliExe: newer, cliInstallEntry: entry, cliSpawnGeneration: 2,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.localProcessAttestation!.cliExe!.ino).toBe(identity.ino);

    worker.emit('message', {
      type: 'local_process_attestation', backendType: 'tmux', credentialIsolated: false,
      cliExe: newer, cliInstallEntry: entry, cliSpawnGeneration: 4,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.localProcessAttestation!.cliExe!.ino).toBe('999');
  });
});

describe('final delivery retry edge', () => {
  it('waits for an in-flight final answer, then reclaims when the delivery settles', () => {
    const { entry, identity } = tempEntry('release-new');
    const stale = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const ds = makeDs({
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: stale, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
    });
    const worker = ds.worker as any;
    // A real claim (not just the reason string): the strict safe-reclaim
    // predicate only applies to install claims, so the final-delivery guard
    // has to be exercised through the same path production uses.
    requestInstallChangeSuspend(ds, detail(entry, stale, identity), { tryNow: false });
    const finish = beginFinalOutputDelivery(ds, 'turn-1');

    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });

    finish();
    expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.worker).toBeNull();
  });
});

describe('independent review regressions', () => {
  it('combines upstream backlog protection with the install-claim settle predicate', async () => {
    const { entry, identity } = tempEntry('release-new');
    const stale = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const ds = makeDs({
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: stale, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
    });
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));

    // #3136 guard: the CLI has not taken the input yet. Even with a real
    // install claim pending, nothing may be retired in this window.
    recordWorkerCliInputBacklog(worker, { pending: true, writingTurnId: 'om_combo' });
    requestInstallChangeSuspend(ds, detail(entry, stale, identity), { tryNow: false });
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });

    // Backlog drained, but the worker queue has accepted the turn: the input
    // exists only inside the CLI now, so it still blocks the reclaim.
    recordWorkerCliInputBacklog(worker, { pending: false });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_combo' });
    await flush();
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });

    // Turn settled, but its final answer is still being delivered.
    const finish = beginFinalOutputDelivery(ds, 'turn-combo');
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_combo', sessionId: ds.session.sessionId });
    await flush();
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });

    // Every obligation is settled: the queued reclaim finally runs.
    finish();
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.worker).toBeNull();
  });

  it('settles an early native receipt together with its later explicit commit', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    // TRAE supports RPC input. worker.ts emits native acceptance immediately
    // after sendTurn(), before the deferred explicit-attempt commit below.
    worker.emit('message', { type: 'native_input_consumed', turnId: 'om_native_first', proofKind: 'codex_rpc_turn_start' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_native_first', dispatchAttempt: 2 });
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_native_first', dispatchAttempt: 2, sessionId: ds.session.sessionId });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);
  });

  it('does not assume an un-attempted native receipt belongs to an older settled attempt', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_native_retry', dispatchAttempt: 1, sessionId: ds.session.sessionId });
    // This can be the new attempt's submit proof before its commit ACK. An
    // attempt-1 terminal alone cannot prove it is an attempt-1 duplicate.
    worker.emit('message', { type: 'native_input_consumed', turnId: 'om_native_retry', proofKind: 'codex_rpc_turn_start' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(false);
  });

  it('keeps automatic reclaim blocked after unresolved obligations exceed the actual cap', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    for (let index = 0; index < 4097; index += 1) {
      worker.emit('message', { type: 'turn_input_committed', turnId: `om_overflow_${index}` });
    }
    expect(ds.acceptedInputOverflow).toBe(true);
    for (let index = 0; index < 4097; index += 1) {
      worker.emit('message', { type: 'turn_terminal', turnId: `om_overflow_${index}`, sessionId: ds.session.sessionId });
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(false);
  });

  it('settles a native receipt carrying the same explicit attempt as commit/terminal', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'native_input_consumed', turnId: 'om_native_exact', dispatchAttempt: 2, proofKind: 'codex_rpc_turn_start' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_native_exact', dispatchAttempt: 2 });
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_native_exact', dispatchAttempt: 2, sessionId: ds.session.sessionId });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);
  });

  it('does not let an older attempt native receipt or terminal release a newer attempt', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_native_late', dispatchAttempt: 2 });
    // A late attempt-1 native proof must not downgrade/duplicate the live
    // attempt-2 obligation, and a late attempt-1 terminal must not settle it.
    worker.emit('message', { type: 'native_input_consumed', turnId: 'om_native_late', dispatchAttempt: 1, proofKind: 'codex_rpc_turn_start' });
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_native_late', dispatchAttempt: 1, sessionId: ds.session.sessionId });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(false);
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_native_late', dispatchAttempt: 2, sessionId: ds.session.sessionId });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);
  });

  it('does not revive completed work when a committed duplicate is re-ACKed', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_done' });
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_done', sessionId: ds.session.sessionId });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);
    // worker.ts explicitly re-ACKs committed duplicates, including ones whose
    // native turn has already terminated; a transport retry is not new work.
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_done' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);
  });

  it('does not release a later attempt on an older attempt terminal', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_retry', dispatchAttempt: 2 });
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_retry', dispatchAttempt: 1, sessionId: ds.session.sessionId });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(false);
  });

  it('keeps an explicit attempt protected when a terminal carries no attempt', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_no_attempt', dispatchAttempt: 2 });
    // An un-attempted receipt cannot prove it is the attempt-2 execution.
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_no_attempt', sessionId: ds.session.sessionId });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(false);
  });

  it('allows a rejected input to be re-accepted under the same identity', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_retryable' });
    worker.emit('message', { type: 'turn_input_rejected', turnId: 'om_retryable', reason: 'worker_busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);
    // The retry is accepted again: it is new work and must be protected.
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_retryable' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(false);
  });

  it('never evicts an unresolved input obligation to bound observation memory', async () => {
    const ds = makeDs();
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_unresolved' });
    for (let index = 0; index < 512; index += 1) {
      worker.emit('message', { type: 'turn_input_committed', turnId: `om_done_${index}` });
    }
    for (let index = 0; index < 512; index += 1) {
      worker.emit('message', { type: 'turn_terminal', turnId: `om_done_${index}`, sessionId: ds.session.sessionId });
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(false);
  });

  it('protects a TRAE turn the worker queue committed before the native PTY write', async () => {
    __testOnly_resetOrdinaryImDeliveries();
    const { entry, identity } = tempEntry('release-new');
    const old = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const ds = makeDs({
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: old, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
    });
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    expect(sendWorkerInput(ds, 'queued native work', 'om_review_queued')).toBe(true);
    expect(hasPendingOrdinaryImInput(ds)).toBe(true);
    // TRAE's commit ACK means the worker QUEUE owns the turn; the asynchronous
    // PTY flush has not run and the screen may still show a cached idle.
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_review_queued' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(hasPendingOrdinaryImInput(ds)).toBe(false);
    expect(ds.lastScreenStatus).toBe('idle');

    requestInstallChangeSuspend(ds, detail(entry, old, identity), { tryNow: true });
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('releases the accepted-input guard only on the exact turn terminal', async () => {
    __testOnly_resetOrdinaryImDeliveries();
    const { entry, identity } = tempEntry('release-new');
    const old = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const ds = makeDs({
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: old, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
    });
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    expect(sendWorkerInput(ds, 'queued native work', 'om_review_queued')).toBe(true);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_review_queued' });
    await new Promise(resolve => setTimeout(resolve, 0));
    requestInstallChangeSuspend(ds, detail(entry, old, identity), { tryNow: false });

    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });

    // The turn finishes: the guard releases and the queued reclaim proceeds.
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_review_queued', sessionId: ds.session.sessionId });
    await new Promise(resolve => setTimeout(resolve, 0));
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('must not suspend a replacement CLI for the old spawn install-change claim', () => {
    const { entry, identity } = tempEntry('release-new');
    const old = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: old, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
    });
    const worker = ds.worker as any;
    requestInstallChangeSuspend(ds, detail(entry, old, identity), { tryNow: true });
    // In-worker restart: the worker generation is unchanged, its CLI becomes current.
    ds.localProcessAttestation = {
      backendType: 'tmux', credentialIsolated: false, cliExe: identity, cliInstallEntry: entry, cliSpawnGeneration: 2,
    };
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('must cancel an install-change claim if the selected install reverts before idle', () => {
    const { entry, identity } = tempEntry('selected-old-release');
    const changed = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'install-stat' as const };
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: identity, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
    });
    const worker = ds.worker as any;
    requestInstallChangeSuspend(ds, detail(entry, identity, changed), { tryNow: true });
    // The selected entry names the old image again before the turn completes.
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });
});

describe('launch provenance', () => {
  async function snapshotUpgrade() {
    const root = mkdtempSync(join(tmpdir(), 'botmux-traex-snapshot-reclaim-'));
    dirs.push(root);
    const releaseA = join(root, 'release-a');
    const releaseB = join(root, 'release-b');
    for (const [dir, value] of [[releaseA, 'a'], [releaseB, 'b']] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'traex'), `traex-${value}`);
      writeFileSync(join(dir, 'traex-code-mode-host'), `helper-${value}`);
      writeFileSync(join(dir, 'trae-installation.json'), JSON.stringify({ version: value }));
    }
    const entry = join(root, 'current-traex');
    const select = (target: string) => {
      try { unlinkSync(entry); } catch { /* first publication */ }
      symlinkSync(target, entry);
    };
    select(join(releaseA, 'traex'));
    const snapshot = await materializeTraexSnapshot({
      releaseDir: releaseA,
      executablePath: join(releaseA, 'traex'),
      snapshotsRoot: join(root, 'snapshots'),
    });
    const installAtSpawn = resolveInstallIdentity(entry)!;
    const launchTargetIdentity = resolveInstallIdentity(snapshot.traexPath)!;
    select(join(releaseB, 'traex'));
    const sourceBackup = join(root, 'release-a-original');
    const upgradeSource = () => {
      renameSync(releaseA, sourceBackup);
      renameSync(releaseB, releaseA);
    };
    const revertSource = () => {
      renameSync(releaseA, releaseB);
      renameSync(sourceBackup, releaseA);
    };
    return {
      entry,
      select,
      upgradeSource,
      revertSource,
      releaseA,
      snapshotPath: snapshot.traexPath,
      sourceSignature: snapshot.manifest.sourceSignature!,
      running: launchTargetIdentity,
      launchTargetIdentity,
      installAtSpawn,
      install: resolveInstallIdentity(entry)!,
    };
  }

  function snapshotClaim(
    fixture: Awaited<ReturnType<typeof snapshotUpgrade>>,
  ): NonNullable<DaemonSession['pendingSuspendInstallClaim']> {
    return {
      entry: fixture.entry,
      running: fixture.running,
      installAtSpawn: fixture.installAtSpawn,
      launchTargetIdentity: fixture.launchTargetIdentity,
      workerGeneration: 7,
      cliSpawnGeneration: 1,
    };
  }

  function snapshotAttestation(fixture: Awaited<ReturnType<typeof snapshotUpgrade>>) {
    return {
      backendType: 'tmux' as const,
      credentialIsolated: false,
      cliExe: fixture.running,
      cliInstallEntry: fixture.entry,
      cliInstallAtSpawn: fixture.installAtSpawn,
      cliLaunchTargetIdentity: fixture.launchTargetIdentity,
      cliSpawnGeneration: 1,
    };
  }

  function legacySnapshotAttestation(fixture: Awaited<ReturnType<typeof snapshotUpgrade>>) {
    return {
      backendType: 'tmux' as const,
      credentialIsolated: false,
      cliExe: fixture.running,
      cliInstallEntry: fixture.snapshotPath,
      cliInstallAtSpawn: fixture.running,
      cliSpawnGeneration: 1,
    };
  }

  // A daemon/worker restart attaches to the still-running A snapshot. Its
  // observation of the mutable entry is already B, and it has no launch-target
  // attestation for the original spawn.
  function reattachedSnapshotAttestation(fixture: Awaited<ReturnType<typeof snapshotUpgrade>>) {
    const { cliLaunchTargetIdentity: _launchTarget, ...attestation } = snapshotAttestation(fixture);
    return { ...attestation, cliInstallAtSpawn: fixture.install };
  }

  async function finishSnapshotContentCheck(ds: DaemonSession) {
    await vi.waitFor(() => expect(observeTraexInstall(ds, 'traex').state).not.toBe('unknown'));
  }

  it('reclaims an idle reattached snapshot after the selected install advances', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({ localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    const worker = ds.worker as any;

    // Content verification is async: an unverified first sweep cannot retire
    // the process, and the following tick uses the completed shared check.
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
    expect(ds.worker).toBe(worker);
    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    // The cash-in checkpoint forces a fresh content hash before suspending.
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }), { timeout: 15_000 });
    expect(ds.worker).toBeNull();
    expect(ds.session.suspendedColdResume).toBe(true);
    expect(ds.session.status).toBe('active');
  });

  it('keeps a reattached snapshot working until its turn and background work settle', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({
      lastScreenStatus: 'working', backgroundTaskCount: 1,
      localProcessAttestation: reattachedSnapshotAttestation(fixture),
    });
    const worker = ds.worker as any;

    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    ds.backgroundTaskCount = 0;
    __testOnly_runPendingSuspendIfSettled(ds);
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }), { timeout: 15_000 });
  });

  it('cancels the reattached reclaim if the operator rolls back before idle', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: reattachedSnapshotAttestation(fixture),
    });
    const worker = ds.worker as any;
    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);

    fixture.select(join(fixture.releaseA, 'traex'));
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(ds.pendingSuspendReason).toBe('cli_install_changed');
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    await finishSnapshotContentCheck(ds);
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  it('rejects a reattached claim whose frozen content key disagrees with the observed manifest', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: reattachedSnapshotAttestation(fixture),
    });
    const worker = ds.worker as any;
    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    const claim = ds.pendingSuspendInstallClaim!;
    const observation = observeTraexInstall(ds, 'traex') as { state: string; snapshotContentKey?: string };
    expect(observation.state).toBe('stale');
    const realKey = observation.snapshotContentKey;
    expect(realKey).toBeTruthy();

    // A claim frozen with a content key that no longer matches the manifest
    // the revalidation reads must fail closed: no suspend, claim retained.
    claim.snapshotContentKey = 'tampered-content-key';
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    // Let the async last-moment proof + re-entrant revalidation settle.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBe('cli_install_changed');
    expect(ds.pendingSuspendInstallClaim).toBe(claim);

    // Positive control: restoring the consistent key lets the same checkpoint
    // retire the worker, proving the negative result came from the key fence.
    claim.snapshotContentKey = realKey!;
    __testOnly_runPendingSuspendIfSettled(ds);
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }), { timeout: 15_000 });
    expect(ds.worker).toBeNull();
  });

  it('re-proves current content at cash-in when a rollback preserves the stat signature', async () => {
    const fixture = await snapshotUpgrade();
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    const selected = [
      ['traex', 'traex-a'],
      ['traex-code-mode-host', 'helper-a'],
      ['trae-installation.json', JSON.stringify({ version: 'a' })],
    ] as const;
    const releaseB = dirname(fixture.install.path);
    // Pin the pre-rewrite timestamps so the stat signature cannot move.
    for (const [name] of selected) utimesSync(join(releaseB, name), fixed, fixed);
    const signatureBefore = snapshotModule.traexReleaseSignature(releaseB, join(releaseB, 'traex'));
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: reattachedSnapshotAttestation(fixture),
    });
    const worker = ds.worker as any;
    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);

    // Rewrite the selected B release with the running snapshot's A bytes while
    // preserving size/inode/mtime: the stat signature stays identical.
    for (const [name, bytes] of selected) {
      const path = join(releaseB, name);
      writeFileSync(path, bytes);
      utimesSync(path, fixed, fixed);
      expect(readFileSync(path, 'utf8')).toBe(readFileSync(join(fixture.releaseA, name), 'utf8'));
    }
    expect(snapshotModule.traexReleaseSignature(releaseB, join(releaseB, 'traex'))).toBe(signatureBefore);

    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    // The last-moment fresh hash proves current content equals the running
    // snapshot: the claim is cancelled and the worker is never suspended.
    await vi.waitFor(() => expect(ds.pendingSuspendReason).toBeUndefined(), { timeout: 15_000 });
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.worker).toBe(worker);
  });

  it('fails closed when a snapshot manifest comboKey is inconsistent with its recorded hashes', async () => {
    const fixture = await snapshotUpgrade();
    fixture.select(join(fixture.releaseA, 'traex'));
    const manifestPath = join(dirname(fixture.snapshotPath), 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const originalKey = manifest.comboKey as string;
    // Tamper only the semantic content key; every runtime-object binding stays.
    manifest.comboKey = '0'.repeat(originalKey.length);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const ds = makeDs({ localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    const worker = ds.worker as any;

    expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
    expect(ds.pendingSuspendReason).toBeUndefined();
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('keeps the reattached claim when a same-generation attestation resend transiently omits cliExe', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: reattachedSnapshotAttestation(fixture),
    });
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    const claim = ds.pendingSuspendInstallClaim!;
    const att = ds.localProcessAttestation!;

    // The worker re-publishes the same spawn's attestation while the /proc exe
    // read momentarily fails: the message omits cliExe and replaces the record.
    worker.emit('message', {
      type: 'local_process_attestation',
      backendType: att.backendType,
      credentialIsolated: att.credentialIsolated,
      cliInstallEntry: att.cliInstallEntry,
      cliInstallAtSpawn: att.cliInstallAtSpawn,
      cliSpawnGeneration: att.cliSpawnGeneration,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.localProcessAttestation?.cliExe).toBeUndefined();

    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(ds.pendingSuspendInstallClaim).toBe(claim);
    expect(ds.pendingSuspendReason).toBe('cli_install_changed');
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });

    // Positive control: a complete identical resend lets the checkpoint settle.
    worker.emit('message', { type: 'local_process_attestation', ...att });
    await new Promise(resolve => setTimeout(resolve, 0));
    __testOnly_runPendingSuspendIfSettled(ds);
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }), { timeout: 15_000 });
  });

  it('treats an unreadable optional release sibling as unknown instead of a content change', async () => {
    const fixture = await snapshotUpgrade();
    fixture.select(join(fixture.releaseA, 'traex'));
    const helper = join(fixture.releaseA, 'traex-code-mode-host');
    unlinkSync(helper);
    symlinkSync('traex-code-mode-host', helper); // self-referential loop → ELOOP on stat
    const ds = makeDs({ localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    const worker = ds.worker as any;

    expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
    expect(ds.pendingSuspendReason).toBeUndefined();
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('keeps a claim through a truncated manifest and settles after the manifest is restored', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: reattachedSnapshotAttestation(fixture),
    });
    const worker = ds.worker as any;
    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    const claim = ds.pendingSuspendInstallClaim!;
    const manifestPath = join(dirname(fixture.snapshotPath), 'manifest.json');
    const validManifest = readFileSync(manifestPath, 'utf8');
    writeFileSync(manifestPath, validManifest.slice(0, Math.floor(validManifest.length / 2)));

    ds.lastScreenStatus = 'idle';
    expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
    __testOnly_runPendingSuspendIfSettled(ds);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendInstallClaim).toBe(claim);

    writeFileSync(manifestPath, validManifest);
    __testOnly_runPendingSuspendIfSettled(ds);
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }), { timeout: 15_000 });
  });

  it('rejects malformed optional manifest hashes even when the combo is recomputed without them', async () => {
    const fixture = await snapshotUpgrade();
    fixture.select(join(fixture.releaseA, 'traex'));
    const manifestPath = join(dirname(fixture.snapshotPath), 'manifest.json');
    const base = JSON.parse(readFileSync(manifestPath, 'utf8')) as any;

    // Strict shape guard at the unit seam.
    expect(snapshotModule.traexManifestComboIsConsistent(base)).toBe(true);
    expect(snapshotModule.traexManifestComboIsConsistent({
      ...base, helper: { ...base.helper, sha256: '' },
    })).toBe(false);
    expect(snapshotModule.traexManifestComboIsConsistent({ ...base, helper: null })).toBe(false);
    expect(snapshotModule.traexManifestComboIsConsistent({
      ...base, installation: { ...base.installation, sha256: 'not-a-hash' },
    })).toBe(false);
    expect(snapshotModule.traexManifestComboIsConsistent({
      ...base, traex: { ...base.traex, sha256: '0'.repeat(63) },
    })).toBe(false);

    // End-to-end bypass attempt: empty helper hash + combo recomputed under the
    // omitted-helper layout must still be rejected as unknown.
    const tampered = JSON.parse(JSON.stringify(base));
    tampered.helper.sha256 = '';
    tampered.comboKey = snapshotModule.comboKeyFromHashes({
      traex: tampered.traex.sha256,
      installation: tampered.installation.sha256,
    });
    writeFileSync(manifestPath, JSON.stringify(tampered));
    const ds = makeDs({ localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    const worker = ds.worker as any;
    expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
    expect(ds.pendingSuspendReason).toBeUndefined();
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });

    // Restoring the valid manifest makes the same observer accept the A content.
    writeFileSync(manifestPath, JSON.stringify(base));
    await finishSnapshotContentCheck(ds);
    expect(observeTraexInstall(ds, 'traex').state).toBe('current');
  });

  it('does not let an older out-of-order fresh proof overwrite a newer rollback proof', async () => {
    const fixture = await snapshotUpgrade();
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    const selected = [
      ['traex', 'traex-a'],
      ['traex-code-mode-host', 'helper-a'],
      ['trae-installation.json', JSON.stringify({ version: 'a' })],
    ] as const;
    const releaseB = dirname(fixture.install.path);
    for (const [name] of selected) utimesSync(join(releaseB, name), fixed, fixed);
    const signatureBefore = snapshotModule.traexReleaseSignature(releaseB, join(releaseB, 'traex'));
    const first = makeDs({ lastScreenStatus: 'working', localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    const second = makeDs({ lastScreenStatus: 'working', localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    const firstWorker = first.worker as any;
    const secondWorker = second.worker as any;
    await finishSnapshotContentCheck(first);
    expect(sweepTraexInstallChanges([first, second], { cliId: 'traex' })).toBe(2);

    const capture = snapshotModule.captureTraexReleaseIdentity;
    let releaseOld!: () => void;
    let capturedOld!: () => void;
    let freshCalls = 0;
    const gate = new Promise<void>(resolve => { releaseOld = resolve; });
    const captured = new Promise<void>(resolve => { capturedOld = resolve; });
    const spy = vi.spyOn(snapshotModule, 'captureTraexReleaseIdentity').mockImplementation(async (...args: any[]) => {
      const content = await capture(...args);
      if (args[2]?.skipCache && ++freshCalls === 1) {
        capturedOld();
        await gate;
      }
      return content;
    });
    try {
      first.lastScreenStatus = 'idle';
      __testOnly_runPendingSuspendIfSettled(first);
      await captured;
      // Stat-preserving rollback B -> A while the first fresh capture is held.
      for (const [name, bytes] of selected) {
        const path = join(releaseB, name);
        writeFileSync(path, bytes);
        utimesSync(path, fixed, fixed);
      }
      expect(snapshotModule.traexReleaseSignature(releaseB, join(releaseB, 'traex'))).toBe(signatureBefore);

      second.lastScreenStatus = 'idle';
      __testOnly_runPendingSuspendIfSettled(second);
      await vi.waitFor(() => expect(second.pendingSuspendReason).toBeUndefined(), { timeout: 15_000 });
      expect(secondWorker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
      expect(freshCalls).toBe(2);

      releaseOld();
      await new Promise(resolve => setTimeout(resolve, 100));
      // The stale first proof must not suspend its worker and its claim survives.
      expect(firstWorker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
      expect(first.worker).toBe(firstWorker);
      expect(first.pendingSuspendReason).toBe('cli_install_changed');

      // Recovery: a fresh proof after the rewrite settled reads A and cancels.
      spy.mockRestore();
      __testOnly_runPendingSuspendIfSettled(first);
      await vi.waitFor(() => expect(first.pendingSuspendReason).toBeUndefined(), { timeout: 15_000 });
      expect(firstWorker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    } finally {
      releaseOld();
      spy.mockRestore();
    }
  });

  it('fails closed when the selected install is rewritten during the fresh capture window', async () => {
    const fixture = await snapshotUpgrade();
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    const selected = [
      ['traex', 'traex-a'],
      ['traex-code-mode-host', 'helper-a'],
      ['trae-installation.json', JSON.stringify({ version: 'a' })],
    ] as const;
    const releaseB = dirname(fixture.install.path);
    for (const [name] of selected) utimesSync(join(releaseB, name), fixed, fixed);
    const signatureBefore = snapshotModule.traexReleaseSignature(releaseB, join(releaseB, 'traex'));
    const stampBefore = snapshotModule.traexReleaseStabilityStamp(releaseB, join(releaseB, 'traex'));
    const ds = makeDs({ lastScreenStatus: 'working', localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    const worker = ds.worker as any;
    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);

    const capture = snapshotModule.captureTraexReleaseIdentity;
    let releaseFresh!: () => void;
    let capturedFresh!: () => void;
    const gate = new Promise<void>(resolve => { releaseFresh = resolve; });
    const captured = new Promise<void>(resolve => { capturedFresh = resolve; });
    let gated = false;
    const spy = vi.spyOn(snapshotModule, 'captureTraexReleaseIdentity').mockImplementation(async (...args: any[]) => {
      const content = await capture(...args);
      if (args[2]?.skipCache && !gated) {
        gated = true;
        capturedFresh();
        await gate;
      }
      return content;
    });
    try {
      ds.lastScreenStatus = 'idle';
      __testOnly_runPendingSuspendIfSettled(ds);
      await captured;
      // Rewrite during the held capture; mtime-only signature stays equal but
      // the ctime-bearing stability stamp must move.
      for (const [name, bytes] of selected) {
        const path = join(releaseB, name);
        writeFileSync(path, bytes);
        utimesSync(path, fixed, fixed);
      }
      expect(snapshotModule.traexReleaseSignature(releaseB, join(releaseB, 'traex'))).toBe(signatureBefore);
      expect(snapshotModule.traexReleaseStabilityStamp(releaseB, join(releaseB, 'traex'))).not.toBe(stampBefore);

      releaseFresh();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
      expect(ds.worker).toBe(worker);
      expect(ds.pendingSuspendReason).toBe('cli_install_changed');

      // Recovery once the rewrite is stable: the next fresh proof reads A and
      // cancels the claim instead of stranding it.
      spy.mockRestore();
      __testOnly_runPendingSuspendIfSettled(ds);
      await vi.waitFor(() => expect(ds.pendingSuspendReason).toBeUndefined(), { timeout: 15_000 });
      expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    } finally {
      releaseFresh();
      spy.mockRestore();
    }
  });

  it('binds concurrent fresh proofs to per-install generations: a stale completion returns unknown', async () => {
    const fixture = await snapshotUpgrade();
    fixture.select(join(fixture.releaseA, 'traex'));
    const capture = snapshotModule.captureTraexReleaseIdentity;
    let releaseOld!: () => void;
    let enteredOld!: () => void;
    const gate = new Promise<void>(resolve => { releaseOld = resolve; });
    const entered = new Promise<void>(resolve => { enteredOld = resolve; });
    let first = true;
    const spy = vi.spyOn(snapshotModule, 'captureTraexReleaseIdentity').mockImplementation(async (...args: any[]) => {
      const content = await capture(...args);
      if (args[2]?.skipCache && first) {
        first = false;
        enteredOld();
        await gate;
      }
      return content;
    });
    try {
      const staleProof = verifyReattachedTraexSnapshotFresh(fixture.running, fixture.entry);
      await entered;
      // A newer proof for the same install completes while the old one is held.
      const newer = await verifyReattachedTraexSnapshotFresh(fixture.running, fixture.entry);
      expect(newer?.state).toBe('current');
      releaseOld();
      const stale = await staleProof;
      expect(stale?.state).toBe('unknown');
    } finally {
      releaseOld();
      spy.mockRestore();
    }
  });

  it('can retire the reattached snapshot even when the updater removed its old source release', async () => {
    const fixture = await snapshotUpgrade();
    rmSync(fixture.releaseA, { recursive: true });
    const ds = makeDs({ localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    const worker = ds.worker as any;
    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }), { timeout: 15_000 });
  });

  it('leaves a reattached snapshot alone when the configured entry is pinned to its original release', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({ localProcessAttestation: {
      ...reattachedSnapshotAttestation(fixture),
      cliInstallEntry: join(fixture.releaseA, 'traex'),
      cliInstallAtSpawn: fixture.installAtSpawn,
    } });
    await finishSnapshotContentCheck(ds);
    expect(observeTraexInstall(ds, 'traex').state).toBe('current');
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
    expect((ds.worker as any).send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });

  it.each(['incomplete', 'wrong-inode', 'missing-mtime', 'rewritten-copy'])(
    'never retires a reattached snapshot with unproven provenance: %s', async corruption => {
      const fixture = await snapshotUpgrade();
      const manifestPath = join(dirname(fixture.snapshotPath), 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (corruption === 'incomplete') unlinkSync(join(dirname(fixture.snapshotPath), '.complete'));
      if (corruption === 'wrong-inode') manifest.traex.devIno = '0:0';
      if (corruption === 'missing-mtime') delete manifest.traex.mtimeNs;
      if (corruption === 'rewritten-copy') writeFileSync(fixture.snapshotPath, 'different runtime bytes');
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const ds = makeDs({ localProcessAttestation: reattachedSnapshotAttestation(fixture) });

      expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
      expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
      expect(ds.pendingSuspendReason).toBeUndefined();
      expect((ds.worker as any).send).not.toHaveBeenCalledWith({ type: 'suspend' });
    },
  );

  it('defers a reattached reclaim until its final answer is delivered', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({ localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    const worker = ds.worker as any;
    const finish = beginFinalOutputDelivery(ds, 'reattached-turn');

    await finishSnapshotContentCheck(ds);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    finish();
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }), { timeout: 15_000 });
    expect(ds.worker).toBeNull();
  });

  it('does not repeatedly reclaim a snapshot reused by a byte-identical reinstall', async () => {
    const fixture = await snapshotUpgrade();
    const releaseB = dirname(fixture.install.path);
    for (const name of ['traex', 'traex-code-mode-host', 'trae-installation.json']) {
      copyFileSync(join(fixture.releaseA, name), join(releaseB, name));
    }
    const reused = await materializeTraexSnapshot({
      releaseDir: releaseB, executablePath: join(releaseB, 'traex'),
      snapshotsRoot: dirname(dirname(fixture.snapshotPath)),
    });
    expect(reused.reused).toBe(true);
    expect(reused.traexPath).toBe(fixture.snapshotPath);
    const ds = makeDs({ localProcessAttestation: reattachedSnapshotAttestation(fixture) });
    await finishSnapshotContentCheck(ds);

    for (let tick = 0; tick < 3; tick++) {
      expect(observeTraexInstall(ds, 'traex').state).toBe('current');
      expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
    }
    expect((ds.worker as any).send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('obsolete async capture cannot overwrite a newer content check on the same selected path', async () => {
    const f = await snapshotUpgrade();
    const ds = makeDs({ lastScreenStatus: 'working', localProcessAttestation: reattachedSnapshotAttestation(f) });
    const worker = ds.worker as any;
    let releaseOld!: () => void;
    let capturedOld!: () => void;
    const gate = new Promise<void>(resolve => { releaseOld = resolve; });
    const captured = new Promise<void>(resolve => { capturedOld = resolve; });
    const capture = snapshotModule.captureTraexReleaseIdentity;
    let first = true;
    const spy = vi.spyOn(snapshotModule, 'captureTraexReleaseIdentity').mockImplementation(async (...args) => {
      const content = await capture(...args);
      if (first) { first = false; capturedOld(); await gate; }
      return content;
    });
    try {
      expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
      await captured;
      for (let n = 0; n < 5; n++) expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1);
      const releaseB = join(f.entry, '..', 'release-b');
      for (const leaf of ['traex', 'traex-code-mode-host', 'trae-installation.json']) copyFileSync(join(f.releaseA, leaf), join(releaseB, leaf));
      expect(observeTraexInstall(ds, 'traex').state).toBe('unknown');
      await finishSnapshotContentCheck(ds);
      expect(observeTraexInstall(ds, 'traex').state).toBe('current');
      expect(spy).toHaveBeenCalledTimes(2);
      releaseOld();
      await new Promise(resolve => setTimeout(resolve, 10));
      for (let n = 0; n < 4; n++) {
        expect(observeTraexInstall(ds, 'traex').state).toBe('current');
        expect(sweepTraexInstallChanges([ds], { cliId: 'traex' }, Date.now() + n * 60000)).toBe(0);
      }
      expect(ds.pendingSuspendReason).toBeUndefined();
      expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    } finally { releaseOld(); spy.mockRestore(); }
  });

  it('transient real filesystem read failure is conservative and retries on later periodic tick', async () => {
    const f = await snapshotUpgrade();
    const ds = makeDs({ lastScreenStatus: 'working', localProcessAttestation: reattachedSnapshotAttestation(f) });
    const worker = ds.worker as any;
    const selectedPath = resolveInstallIdentity(f.entry)!.path;
    const open = fsPromises.open;
    let denied = true;
    let failures = 0;
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: any[]) => {
      if (denied && args[0] === selectedPath) { failures++; throw new Error('EACCES controlled read failure'); }
      return (open as any)(...args);
    });
    try {
      const initial = Date.now();
      expect(observeTraexInstall(ds, 'traex', initial).state).toBe('unknown');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(failures).toBe(1);
      denied = false;
      for (let n = 0; n < 4; n++) expect(sweepTraexInstallChanges([ds], { cliId: 'traex' }, initial + n)).toBe(0);
      expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
      expect(observeTraexInstall(ds, 'traex', initial + 60000).state).toBe('unknown');
      await vi.waitFor(() => expect(observeTraexInstall(ds, 'traex', initial + 60000).state).toBe('stale'));
      expect(sweepTraexInstallChanges([ds], { cliId: 'traex' }, initial + 60000)).toBe(1);
      expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
      ds.lastScreenStatus = 'idle';
      __testOnly_runPendingSuspendIfSettled(ds);
      await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }), { timeout: 15_000 });
    } finally { spy.mockRestore(); }
  });

  it('selected symlink rollback during a pending capture cannot retire the running version', async () => {
    const f = await snapshotUpgrade();
    const ds = makeDs({ localProcessAttestation: reattachedSnapshotAttestation(f) });
    const worker = ds.worker as any;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const capture = snapshotModule.captureTraexReleaseIdentity;
    let first = true;
    const spy = vi.spyOn(snapshotModule, 'captureTraexReleaseIdentity').mockImplementation(async (...args) => {
      if (first) { first = false; await gate; }
      return capture(...args);
    });
    try {
      expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
      f.select(join(f.releaseA, 'traex'));
      await finishSnapshotContentCheck(ds);
      release();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(observeTraexInstall(ds, 'traex').state).toBe('current');
      for (let n = 0; n < 3; n++) expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
      expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    } finally { release(); spy.mockRestore(); }
  });

  it('queues a real snapshot runtime for reclaim when the source install changes', async () => {
    const fixture = await snapshotUpgrade();
    expect(fixture.running.ino).not.toBe(fixture.installAtSpawn.ino);
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: snapshotAttestation(fixture),
    });
    expect(observeTraexInstall(ds, 'traex')).toMatchObject({ state: 'stale' });
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    expect(ds.pendingSuspendInstallClaim?.launchTargetIdentity).toEqual(fixture.launchTargetIdentity);
  });

  it('revalidates and reclaims a queued snapshot claim against its launch target', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({
      lastScreenStatus: 'idle',
      localProcessAttestation: snapshotAttestation(fixture),
      pendingSuspendReason: 'cli_install_changed',
      pendingSuspendGeneration: 7,
      pendingSuspendInstallClaim: snapshotClaim(fixture),
    });
    const worker = ds.worker as any;
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('cancels a snapshot claim when the source entry reverts before idle', async () => {
    const fixture = await snapshotUpgrade();
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: snapshotAttestation(fixture),
      pendingSuspendReason: 'cli_install_changed',
      pendingSuspendGeneration: 7,
      pendingSuspendInstallClaim: snapshotClaim(fixture),
    });
    fixture.select(join(fixture.releaseA, 'traex'));
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect((ds.worker as any).send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  it('reclaims a legacy snapshot attestation after the source release changes', async () => {
    const fixture = await snapshotUpgrade();
    fixture.upgradeSource();
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: legacySnapshotAttestation(fixture),
    });
    const worker = ds.worker as any;
    expect(observeTraexInstall(ds, 'traex')).toMatchObject({ state: 'stale' });
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    expect(ds.pendingSuspendInstallClaim).toMatchObject({
      sourceReleaseDir: fixture.releaseA,
      sourceSignature: fixture.sourceSignature,
    });

    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
  });

  async function versionedSnapshotUpgrade() {
    const root = mkdtempSync(join(tmpdir(), 'botmux-traex-versioned-reclaim-'));
    dirs.push(root);
    const releaseA = join(root, 'releases', '0.218.0');
    const releaseB = join(root, 'releases', '0.219.0');
    for (const [dir, value] of [[releaseA, 'a'], [releaseB, 'b']] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'traex'), 'traex-' + value);
      writeFileSync(join(dir, 'traex-code-mode-host'), 'helper-' + value);
      writeFileSync(join(dir, 'trae-installation.json'), JSON.stringify({ version: value }));
    }
    const entry = join(root, 'current', 'traex');
    const select = (target: string) => {
      try { unlinkSync(join(root, 'current')); } catch { /* first publication */ }
      symlinkSync(target, join(root, 'current'));
    };
    select(releaseA);
    const snapshot = await materializeTraexSnapshot({
      releaseDir: releaseA,
      executablePath: join(releaseA, 'traex'),
      snapshotsRoot: join(root, 'snapshots'),
    });
    const running = resolveInstallIdentity(snapshot.traexPath)!;
    // The session's own configured entry resolves to A at spawn, before the
    // helper flips `current` to B. This is the per-session evidence the fixed
    // observation path anchors on (not the shared snapshot manifest source).
    const spawnEntry = resolveInstallIdentity(entry)!;
    select(releaseB);
    return { root, releaseA, releaseB, entry, select, snapshot, running, spawnEntry };
  }

  // Models the NEW-shape per-session attestation: the worker recorded the
  // session's own configured entry (`<install>/current/traex`), its spawn
  // identity and the exact snapshot object exec'd, so observation takes the
  // preferred launched-from-entry path (not pure-legacy provenance/reattach).
  function versionedPreferredDs(fixture: Awaited<ReturnType<typeof versionedSnapshotUpgrade>>) {
    return makeDs({
      lastScreenStatus: 'working',
      initConfig: { type: 'init', cliId: 'traex', backendType: 'tmux' } as DaemonSession['initConfig'],
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false,
        cliExe: fixture.running,
        cliInstallEntry: fixture.entry,
        cliInstallAtSpawn: fixture.spawnEntry,
        cliLaunchTargetIdentity: fixture.running,
        cliSpawnGeneration: 1,
      },
    });
  }

  it('reclaims every managed snapshot session through its per-session current entry after upgrade and old release removal', async () => {
    const fixture = await versionedSnapshotUpgrade();
    rmSync(fixture.releaseA, { recursive: true });
    const sessions = Array.from({ length: 6 }, () => versionedPreferredDs(fixture));
    expect(sweepTraexInstallChanges(sessions, { cliId: 'traex' }, 1_000)).toBe(6);
    for (const ds of sessions) {
      const worker = ds.worker as any;
      expect(ds.pendingSuspendInstallClaim).toBeDefined();
      expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
      ds.lastScreenStatus = 'idle';
      __testOnly_runPendingSuspendIfSettled(ds);
      expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
    }
  });

  it('cancels a per-session current-entry claim when the entry reverts to the spawn release', async () => {
    const fixture = await versionedSnapshotUpgrade();
    const ds = versionedPreferredDs(fixture);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' }, 1_000)).toBe(1);
    fixture.select(fixture.releaseA);
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect((ds.worker as any).send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  it('does not redirect an explicitly pinned per-session entry through current', async () => {
    const fixture = await versionedSnapshotUpgrade();
    // The operator pinned the exact A release executable; the worker attests
    // that pinned path as the session's configured entry. The shared `current`
    // link already points at B and must not redirect this session's comparison.
    const pinnedEntry = join(fixture.releaseA, 'traex');
    const pinnedIdentity = resolveInstallIdentity(pinnedEntry)!;
    const ds = makeDs({
      lastScreenStatus: 'working',
      initConfig: { type: 'init', cliId: 'traex', backendType: 'tmux', cliPathOverride: pinnedEntry } as DaemonSession['initConfig'],
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false,
        cliExe: fixture.running, cliInstallEntry: pinnedEntry,
        cliInstallAtSpawn: pinnedIdentity, cliLaunchTargetIdentity: fixture.running, cliSpawnGeneration: 1,
      },
    });
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' }, 1_000)).toBe(0);
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  it('keeps the per-session claim pending when its current entry becomes unresolvable before idle', async () => {
    const fixture = await versionedSnapshotUpgrade();
    const ds = versionedPreferredDs(fixture);
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' }, 1_000)).toBe(1);
    unlinkSync(join(fixture.root, 'current'));
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect((ds.worker as any).send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBe('cli_install_changed');
  });

  it('cancels a legacy snapshot claim only when the source signature really reverts', async () => {
    const fixture = await snapshotUpgrade();
    fixture.upgradeSource();
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: legacySnapshotAttestation(fixture),
    });
    const worker = ds.worker as any;
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    fixture.revertSource();
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  it('never queues a claim for a running image the entry did not name at spawn', () => {
    const { entry, identity } = tempEntry('wrapper-script');
    const real = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const ds = makeDs({
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: real, cliInstallEntry: entry,
        cliInstallAtSpawn: identity, cliSpawnGeneration: 1,
      },
    });
    expect(observeTraexInstall(ds, 'traex')).toMatchObject({ state: 'unknown', reason: 'launch-unproven' });
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
    expect(requestInstallChangeSuspend(ds, detail(entry, real, identity, identity), { tryNow: true })).toBe(false);
    expect(ds.pendingSuspendReason).toBeUndefined();
    expect((ds.worker as any).send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('re-validates a queued claim by the same launched-from-entry rule', () => {
    const { entry, identity } = tempEntry('release-new');
    const old = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const ds = makeDs({
      lastScreenStatus: 'working',
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: old, cliInstallEntry: entry,
        cliInstallAtSpawn: old, cliSpawnGeneration: 1,
      },
    });
    const worker = ds.worker as any;
    expect(requestInstallChangeSuspend(ds, detail(entry, old, identity), { tryNow: true })).toBe(true);
    ds.pendingSuspendInstallClaim = { ...ds.pendingSuspendInstallClaim!, installAtSpawn: identity };
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    // Unknown: kept for a later checkpoint, never consumed as a suspend.
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBe('cli_install_changed');
  });

  it('records the spawn-time install identity the worker attested', async () => {
    const { entry, identity } = tempEntry();
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', {
      type: 'local_process_attestation', backendType: 'tmux', credentialIsolated: false,
      cliExe: identity, cliInstallEntry: entry, cliInstallAtSpawn: identity, cliSpawnGeneration: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.localProcessAttestation?.cliInstallAtSpawn).toEqual(identity);
    expect(observeTraexInstall(ds, 'traex').state).toBe('current');
  });
});

function loadDaemonFunction(scope: Record<string, unknown>, name = 'startReplacementRuntimeAfterReclaim'): any {
  const source = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const declaration = source.statements.find(node => ts.isFunctionDeclaration(node)
    && node.name?.text === name);
  if (!declaration) throw new Error(`missing production daemon function ${name}`);
  const code = ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function('scope', `with (scope) { ${code}; return ${name}; }`)(scope);
}

describe('activation tail claim cancellation', () => {
  function tailFor(turnId: string) {
    return {
      id: `tail-${turnId}`, order: 1, userPrompt: `prompt-${turnId}`,
      cliInput: { content: `prompt-${turnId}` }, turnId, ownerRuntime: 'new' as const,
    };
  }

  function cancelledClaim(entry: string, identity: ExecutableIdentity) {
    return {
      entry, running: identity, installAtSpawn: identity,
      workerGeneration: 7, cliSpawnGeneration: 1,
    };
  }

  it('restores replacement-owned entries and promotes the oldest after an install revert', () => {
    const { entry, identity } = tempEntry('selected-old-release');
    const ds = makeDs({
      lastScreenStatus: 'idle',
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false,
        cliExe: identity, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
      pendingSuspendReason: 'cli_install_changed',
      pendingSuspendGeneration: 7,
      pendingSuspendInstallClaim: cancelledClaim(entry, identity),
    });
    ds.session.queuedActivationTail = [tailFor('om_reverted_tail')];
    const worker = ds.worker as any;
    __testOnly_runPendingSuspendIfSettled(ds);

    expect(ds.pendingSuspendReason).toBeUndefined();
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.content).toBe('prompt-om_reverted_tail');
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message', turnId: 'om_reverted_tail',
    }));
  });

  it('keeps a cancelled claim retryable when the promotion write fails after ownership restoration', () => {
    const { entry, identity } = tempEntry('selected-old-release');
    const ds = makeDs({
      lastScreenStatus: 'idle',
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false,
        cliExe: identity, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
      pendingSuspendReason: 'cli_install_changed',
      pendingSuspendGeneration: 7,
      pendingSuspendInstallClaim: cancelledClaim(entry, identity),
    });
    ds.session.queuedActivationTail = [tailFor('om_retry_tail')];
    const update = vi.mocked(sessionStore.updateSession);
    update.mockImplementationOnce(() => {});
    update.mockImplementationOnce(() => { throw new Error('controlled promotion write failure'); });
    __testOnly_runPendingSuspendIfSettled(ds);

    expect(ds.pendingSuspendReason).toBe('cli_install_changed');
    expect(ds.initialStartPending).toBeFalsy();
    expect(ds.session.queuedActivationPending).toBeFalsy();
    expect(ds.session.queuedActivationTail).toHaveLength(1);
    expect(ds.session.queuedActivationTail?.[0]?.ownerRuntime).toBeUndefined();

    update.mockImplementation(() => {});
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(ds.pendingSuspendReason).toBeUndefined();
    expect(ds.session.queuedActivationPending).toBe(true);
    expect((ds.worker as any).send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message', turnId: 'om_retry_tail',
    }));
  });

  it('promotes a transferred tail for cold recovery after the old worker exits', () => {
    const { entry, identity } = tempEntry('selected-old-release');
    const ds = makeDs({
      lastScreenStatus: 'idle',
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false,
        cliExe: identity, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
      pendingSuspendReason: 'cli_install_changed',
      pendingSuspendGeneration: 7,
      pendingSuspendInstallClaim: cancelledClaim(entry, identity),
    });
    ds.session.queuedActivationTail = [tailFor('om_crash_tail')];
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('exit', 1, null);

    expect(ds.worker).toBeNull();
    expect(ds.initialStartPending).toBeFalsy();
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.content).toBe('prompt-om_crash_tail');
  });

  it('starts the promoted replacement journal without waiting for another inbound', async () => {
    const { entry, identity } = tempEntry('selected-old-release');
    const ds = makeDs({
      lastScreenStatus: 'idle',
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false,
        cliExe: identity, cliInstallEntry: entry, cliSpawnGeneration: 1,
      },
      pendingSuspendReason: 'cli_install_changed',
      pendingSuspendGeneration: 7,
      pendingSuspendInstallClaim: cancelledClaim(entry, identity),
    });
    ds.session.queuedActivationTail = [tailFor('om_accepted_tail')];
    const forkWorker = vi.fn(() => {
      ds.worker = makeFakeWorker();
      return true;
    });
    const start = loadDaemonFunction({
      traexReplacementStartInFlight: new Set<string>(),
      findActiveBySessionId: () => ds,
      randomUUID: () => 'replacement-claim',
      runSessionTurn: async (_id: string, action: () => Promise<void>) => action(),
      promoteQueuedActivationTail,
      hasRecoverableActivationHead,
      isCodexAppCliId: () => false,
      getBot: () => ({ config: { cliId: 'traex' } }),
      forkWorker,
      clearInitialStartClaim: vi.fn(),
      logger: { warn: vi.fn() },
      tag: () => 'traex-test',
    });
    const exits: boolean[] = [];
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_notice'),
      getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn(),
      onWorkerExit: (current: DaemonSession, context: { currentWorker: boolean; replacementActivationPending: boolean }) => {
        exits.push(context.replacementActivationPending);
        if (context.currentWorker && context.replacementActivationPending) start(current, true);
      },
    } as any);
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('exit', 1, null);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(exits).toEqual([true]);
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(forkWorker.mock.calls[0][1]).toMatchObject({ content: 'prompt-om_accepted_tail' });
    expect(ds.worker).not.toBeNull();
    expect(ds.session.queuedActivationPending).toBe(true);
  });

  it('keeps a failed replacement promotion quarantined instead of clearing FIFO ownership', async () => {
    const ds = makeDs({ worker: null, initialStartPending: false });
    ds.session.queuedActivationTail = [tailFor('om_quarantine_tail')];
    const forkWorker = vi.fn();
    const start = loadDaemonFunction({
      traexReplacementStartInFlight: new Set<string>(),
      findActiveBySessionId: () => ds,
      randomUUID: () => 'replacement-claim',
      runSessionTurn: async (_id: string, action: () => Promise<void>) => action(),
      promoteQueuedActivationTail: () => false,
      isCodexAppCliId: () => false,
      getBot: () => ({ config: { cliId: 'traex' } }),
      forkWorker,
      clearInitialStartClaim: vi.fn(),
      logger: { warn: vi.fn() },
      tag: () => 'traex-test',
    });
    start(ds);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.quarantinedActivationTailPromotion).toBe(true);
    expect(ds.initialStartPending).toBe(true);
    expect(ds.session.queuedActivationTail).toHaveLength(1);
  });

  it.each(['tombstoned', 'dirty'] as const)('refuses to start a %s promoted journal', async mode => {
    const ds = makeDs({ worker: null, initialStartPending: true });
    Object.assign(ds.session, {
      queuedActivationPending: true,
      queuedActivationToken: `tok-${mode}-journal`,
      queuedActivationInput: { content: `${mode}-journal` },
      queuedActivationTurnId: 'schedule:replacement-journal',
      cancelledActivationTurnIds: mode === 'tombstoned' ? ['schedule:replacement-journal'] : [],
    });
    ds.activationCancellationPending = mode === 'dirty' ? true : undefined;
    const forkWorker = vi.fn();
    const start = loadDaemonFunction({
      traexReplacementStartInFlight: new Set<string>(),
      findActiveBySessionId: () => ds,
      randomUUID: () => `claim-${mode}-journal`,
      runSessionTurn: async (_id: string, action: () => Promise<void>) => action(),
      promoteQueuedActivationTail,
      hasRecoverableActivationHead,
      isCodexAppCliId: () => false,
      getBot: () => ({ config: { cliId: 'traex' } }),
      forkWorker,
      clearInitialStartClaim: vi.fn(),
      logger: { warn: vi.fn() },
      tag: () => 'traex-test',
    });
    start(ds, true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.initialStartClaimToken).toBeUndefined();
  });

  it('rechecks promoted-journal recoverability after the turn-queue wait', async () => {
    const ds = makeDs({ worker: null, initialStartPending: true });
    Object.assign(ds.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'tok-async-recheck',
      queuedActivationInput: { content: 'live until the queue wait' },
      queuedActivationTurnId: 'schedule:async-recheck',
      cancelledActivationTurnIds: [],
    });
    let openTurnQueue!: () => void;
    const turnQueueGate = new Promise<void>(resolve => { openTurnQueue = resolve; });
    const forkWorker = vi.fn();
    const start = loadDaemonFunction({
      traexReplacementStartInFlight: new Set<string>(),
      findActiveBySessionId: () => ds,
      randomUUID: () => 'claim-async-recheck',
      runSessionTurn: async (_id: string, action: () => Promise<void>) => { await turnQueueGate; await action(); },
      promoteQueuedActivationTail,
      hasRecoverableActivationHead,
      isCodexAppCliId: () => false,
      getBot: () => ({ config: { cliId: 'traex' } }),
      forkWorker,
      clearInitialStartClaim: vi.fn(),
      logger: { warn: vi.fn() },
      tag: () => 'traex-test',
    });
    start(ds, true);
    ds.session.cancelledActivationTurnIds = ['schedule:async-recheck'];
    openTurnQueue();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(forkWorker).not.toHaveBeenCalled();
  });

  it('starts a replacement when a late-built replacement tail lands after the old worker is gone', async () => {
    const ds = makeDs({ worker: null, initialStartPending: false });
    ds.session.queuedActivationTail = [tailFor('om_late_build_tail')];
    const forkWorker = vi.fn(() => {
      ds.worker = makeFakeWorker();
      return true;
    });
    const start = loadDaemonFunction({
      traexReplacementStartInFlight: new Set<string>(),
      findActiveBySessionId: () => ds,
      randomUUID: () => 'replacement-claim',
      runSessionTurn: async (_id: string, action: () => Promise<void>) => action(),
      promoteQueuedActivationTail,
      hasRecoverableActivationHead,
      isCodexAppCliId: () => false,
      getBot: () => ({ config: { cliId: 'traex' } }),
      forkWorker,
      clearInitialStartClaim: vi.fn(),
      logger: { warn: vi.fn() },
      tag: () => 'traex-test',
    });
    const release = loadDaemonFunction({
      startReplacementRuntimeAfterReclaim: start,
      promoteQueuedActivationTail,
      installReclaimPendingForCurrentGeneration,
      clearInitialStartBuffers: vi.fn(),
      clearInitialStartClaim: vi.fn(() => { ds.initialStartPending = false; }),
      rememberLastCliInput: vi.fn(),
    }, 'releaseQueuedActivationReservationNow');
    expect(release(ds)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.worker).not.toBeNull();
    expect(ds.session.queuedActivationPending).toBe(true);
  });

  it('never promotes a cancelled turn, including while its tombstone is unwritable', () => {
    const ds = makeDs();
    ds.session.queuedActivationTail = [
      { ...tailFor('om_cancelled'), order: 1 },
      { ...tailFor('om_allowed'), order: 2 },
    ];
    ds.session.cancelledActivationTurnIds = ['om_cancelled'];
    expect(promoteQueuedActivationTail(ds)).toBe(true);
    expect((ds.worker as any).send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message', turnId: 'om_allowed',
    }));
    expect((ds.worker as any).send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'message', turnId: 'om_cancelled',
    }));

    const blocked = makeDs();
    blocked.session.queuedActivationTail = [tailFor('om_still_cancelled')];
    blocked.session.cancelledActivationTurnIds = ['om_still_cancelled'];
    blocked.activationCancellationPending = true;
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => { throw new Error('controlled retry failure'); });
    expect(promoteQueuedActivationTail(blocked)).toBe(false);
    expect(blocked.activationCancellationPending).toBe(true);
    expect((blocked.worker as any).send).not.toHaveBeenCalled();

    blocked.session.queuedActivationTail = [tailFor('om_still_cancelled'), tailFor('om_after_retry')];
    expect(promoteQueuedActivationTail(blocked)).toBe(true);
    expect(blocked.activationCancellationPending).toBeUndefined();
    expect((blocked.worker as any).send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message', turnId: 'om_after_retry',
    }));
  });

  it('clears an all-cancelled tail without quarantining it as a failed promotion', () => {
    const ds = makeDs();
    ds.session.queuedActivationTail = [tailFor('om_cancelled')];
    ds.session.cancelledActivationTurnIds = ['om_cancelled'];
    ds.initialStartPending = true;
    ds.quarantinedActivationTailPromotion = true;
    expect(promoteQueuedActivationTail(ds)).toBe(false);
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.quarantinedActivationTailPromotion).toBeUndefined();
    expect((ds.worker as any).send).not.toHaveBeenCalled();
  });

  it('does not quarantine an all-cancelled tail during worker detach reconciliation', () => {
    const ds = makeDs();
    ds.session.queuedActivationTail = [tailFor('om_cancelled')];
    ds.session.cancelledActivationTurnIds = ['om_cancelled'];
    ds.initialStartPending = true;
    reconcileQueuedActivationOnWorkerDetach(ds);
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.quarantinedActivationTailPromotion).toBeUndefined();
  });

  it.each(['human follow-up', ''])('releases a cleanly drained quarantine at the fork boundary (%s)', prompt => {
    const ds = makeDs({ worker: null, initialStartPending: true });
    ds.session.queuedActivationTail = undefined;
    ds.quarantinedActivationTailPromotion = true;
    ds.initialStartClaimToken = 'claim-drained';
    const plan = resolveQuarantinedForkPlan(ds, prompt, false);
    expect(plan).toEqual({ fork: true, promptInput: prompt, resumeOrTurnId: false });
    expect(ds.quarantinedActivationTailPromotion).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();
  });

  it('releases only live reservation heads and clears an all-cancelled claim', () => {
    const mixed = makeDs();
    mixed.session.queuedActivationTail = [
      { ...tailFor('om_cancelled'), order: 1 },
      { ...tailFor('om_live'), order: 2 },
    ];
    mixed.session.cancelledActivationTurnIds = ['om_cancelled'];
    const rememberLastCliInput = vi.fn();
    const releaseMixed = loadDaemonFunction({
      promoteQueuedActivationTail, hasCleanlyDrainedQueuedActivationTail,
      installReclaimPendingForCurrentGeneration,
      clearInitialStartBuffers: vi.fn(), clearInitialStartClaim: vi.fn(), rememberLastCliInput,
    }, 'releaseQueuedActivationReservationNow');
    expect(releaseMixed(mixed)).toBe(true);
    expect(rememberLastCliInput).toHaveBeenCalledWith(mixed, 'prompt-om_live', expect.anything(), 'om_live', expect.anything());
    expect(JSON.stringify(rememberLastCliInput.mock.calls)).not.toContain('prompt-om_cancelled');

    const drained = makeDs({ worker: null, initialStartPending: true });
    drained.session.queuedActivationTail = [tailFor('om_only_cancelled')];
    drained.session.cancelledActivationTurnIds = ['om_only_cancelled'];
    drained.initialStartClaimToken = 'claim-only-cancelled';
    const rememberDrained = vi.fn();
    const releaseDrained = loadDaemonFunction({
      promoteQueuedActivationTail, hasCleanlyDrainedQueuedActivationTail,
      installReclaimPendingForCurrentGeneration,
      clearInitialStartBuffers: vi.fn(),
      clearInitialStartClaim: vi.fn(() => {
        drained.initialStartPending = false;
        drained.initialStartClaimToken = undefined;
      }),
      rememberLastCliInput: rememberDrained,
    }, 'releaseQueuedActivationReservationNow');
    expect(releaseDrained(drained)).toBe(true);
    expect(drained.session.queuedActivationTail).toBeUndefined();
    expect(drained.initialStartClaimToken).toBeUndefined();
    expect(rememberDrained).not.toHaveBeenCalled();
  });

  it('retains and retries a dirty empty-tail cancellation until its write-ahead state persists', async () => {
    const ds = makeDs({ worker: null, initialStartPending: true });
    ds.session.queuedActivationTail = undefined;
    ds.activationCancellationPending = true;
    ds.initialStartClaimToken = 'claim-dirty-empty-tail';
    const releaseNow = loadDaemonFunction({
      retryCancelledActivationPersistence, clearTombstonedActivationHeadForRelease,
      promoteQueuedActivationTail,
      clearInitialStartBuffers: vi.fn(),
      clearInitialStartClaim: vi.fn(() => {
        ds.initialStartPending = false;
        ds.initialStartClaimToken = undefined;
      }),
    }, 'releaseQueuedActivationReservationNow');
    const releaseDue = loadDaemonFunction({}, 'queuedActivationReleaseDue');
    ds.initialStartPending = false;
    expect(releaseDue(ds)).toBe(true);
    ds.initialStartPending = true;
    const scheduleRetry = vi.fn();
    const startJournal = vi.fn();
    const update = vi.mocked(sessionStore.updateSession);
    update.mockReset().mockImplementation(() => { throw new Error('cancellation still unwritable'); });
    await releaseCancelledActivationWork(ds, {
      release: async () => releaseNow(ds), startJournal, scheduleRetry,
    });
    expect(scheduleRetry).toHaveBeenCalledOnce();
    expect(startJournal).not.toHaveBeenCalled();
    expect(ds.initialStartPending).toBe(true);
    expect(ds.initialStartClaimToken).toBe('claim-dirty-empty-tail');
    expect(ds.activationCancellationPending).toBe(true);

    update.mockReset();
    await releaseCancelledActivationWork(ds, {
      release: async () => releaseNow(ds), startJournal, scheduleRetry,
    });
    expect(ds.activationCancellationPending).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();
    expect(scheduleRetry).toHaveBeenCalledOnce();
    expect(startJournal).not.toHaveBeenCalled();
  });

  it('clears a tombstoned pending head, promotes the human tail, and clears stale quarantine', () => {
    const ds = makeDs({ worker: null, initialStartPending: true });
    Object.assign(ds.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'tok-tombstoned-release',
      queuedActivationInput: { content: 'CANCELLED_PENDING_RELEASE' },
      queuedActivationTurnId: 'schedule:tombstoned-release',
      queuedActivationTail: [tailFor('om_human_pending_release')],
      cancelledActivationTurnIds: ['schedule:tombstoned-release'],
    });
    ds.quarantinedActivationTailPromotion = true;
    const rememberLastCliInput = vi.fn();
    const releaseNow = loadDaemonFunction({
      retryCancelledActivationPersistence, clearTombstonedActivationHeadForRelease,
      startReplacementRuntimeAfterReclaim: vi.fn(),
      promoteQueuedActivationTail, hasCleanlyDrainedQueuedActivationTail,
      installReclaimPendingForCurrentGeneration,
      clearInitialStartBuffers: vi.fn(), clearInitialStartClaim: vi.fn(), rememberLastCliInput,
    }, 'releaseQueuedActivationReservationNow');
    expect(releaseNow(ds)).toBe(true);
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationTurnId).toBe('om_human_pending_release');
    expect(ds.quarantinedActivationTailPromotion).toBeUndefined();
    expect(rememberLastCliInput).toHaveBeenCalledWith(ds, 'prompt-om_human_pending_release', expect.anything(), 'om_human_pending_release', expect.anything());
  });
});

// Fake releases are a sleep renamed to `traex`; uutils' multicall /bin/sleep
// (e.g. Ubuntu 26.04) refuses to run under that name.
const sleepBin = standaloneSleep();
if (process.platform === 'linux' && !sleepBin.path) {
  console.warn(`[traex-install-reclaim] real-process cases will SKIP: ${sleepBin.reason}`);
}

describe.skipIf(process.platform !== 'linux' || !sleepBin.path)('launch provenance with real processes', () => {
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  function comm(pid: number): string | undefined {
    try { return readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch { return undefined; }
  }

  function tempRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-traex-launch-'));
    dirs.push(dir);
    return dir;
  }

  /** A fake TRAE release: a copy of `bin` named `traex`, so comm and exe look real. */
  function release(root: string, name: string, bin = sleepBin.path!): string {
    const dir = join(root, 'releases', name);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'traex');
    copyFileSync(bin, file);
    chmodSync(file, 0o755);
    return file;
  }

  /** Standard versioned layout: `bin/traex -> ../current/traex`, `current -> releases/<name>`. */
  function versionedEntry(root: string, name: string): string {
    symlinkSync(`releases/${name}`, join(root, 'current'));
    mkdirSync(join(root, 'bin'));
    symlinkSync('../current/traex', join(root, 'bin', 'traex'));
    return join(root, 'bin', 'traex');
  }

  function flip(root: string, name: string): void {
    unlinkSync(join(root, 'current'));
    symlinkSync(`releases/${name}`, join(root, 'current'));
    __testOnly_resetTraexInstallWatch();
  }

  /** Launch the way worker.ts does: stat the entry right before spawn, then
   *  attest the TRAE leaf's kernel exe once it is up. */
  async function launch(entry: string, args: string[], cliSpawnGeneration = 1) {
    const cliInstallAtSpawn = resolveInstallIdentity(entry);
    const child = spawn(entry, args, { stdio: 'ignore' });
    children.push(child);
    const pid = child.pid!;
    for (let i = 0; i < 300 && comm(pid) !== 'traex'; i++) await sleep(10);
    const cliProcStart = readProcessStartIdentity(pid);
    const cliExe = isTraexProcess(pid) ? readRunningExeIdentity(pid, cliProcStart) : undefined;
    return {
      child,
      pid,
      attestation: {
        backendType: 'tmux' as const,
        credentialIsolated: false,
        cliPid: pid,
        ...(cliProcStart ? { cliProcStart } : {}),
        ...(cliExe ? { cliExe } : {}),
        cliInstallEntry: entry,
        ...(cliInstallAtSpawn ? { cliInstallAtSpawn } : {}),
        cliSpawnGeneration,
      },
    };
  }

  function exited(child: ChildProcess): Promise<void> {
    return new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill('SIGKILL');
    });
  }

  it('reclaims a process whose versioned entry was flipped to a new release', async () => {
    const root = tempRoot();
    release(root, '1.0.0');
    release(root, '1.1.0');
    const entry = versionedEntry(root, '1.0.0');
    const { attestation } = await launch(entry, ['60']);
    expect(attestation.cliExe).toBeDefined();
    const ds = makeDs({ localProcessAttestation: attestation });
    expect(observeTraexInstall(ds, 'traex').state).toBe('current');

    flip(root, '1.1.0');
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    expect(ds.worker).toBeNull();
  });

  it('reclaims a real reattached snapshot only after proving its selected content changed', async () => {
    const root = tempRoot();
    const original = release(root, '1.0.0');
    release(root, '1.1.0', '/bin/sh');
    const entry = versionedEntry(root, '1.0.0');
    const snapshot = await materializeTraexSnapshot({
      releaseDir: dirname(original), executablePath: original,
      snapshotsRoot: join(root, 'snapshots'),
    });
    const { attestation } = await launch(snapshot.traexPath, ['60']);
    flip(root, '1.1.0');
    const ds = makeDs({ localProcessAttestation: {
      ...attestation, cliInstallEntry: entry, cliInstallAtSpawn: resolveInstallIdentity(entry),
    } });
    const worker = ds.worker as any;
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
    await vi.waitFor(() => expect(observeTraexInstall(ds, 'traex').state).toBe('stale'));
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' }), { timeout: 15_000 });
    expect(ds.worker).toBeNull();
  }, 30_000);

  it('leaves a wrapper-script entry alone: it never names the running image', async () => {
    const root = tempRoot();
    const real = release(root, '1.0.0');
    const wrapper = join(root, 'traex-wrapper.sh');
    writeFileSync(wrapper, `#!/bin/sh\nexec '${real}' "$@"\n`);
    chmodSync(wrapper, 0o755);
    const { attestation } = await launch(wrapper, ['60']);
    expect(attestation.cliExe).toBeDefined();
    const ds = makeDs({ localProcessAttestation: attestation });
    const worker = ds.worker as any;

    expect(observeTraexInstall(ds, 'traex')).toMatchObject({ state: 'unknown', reason: 'launch-unproven' });
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(0);
    expect(ds.pendingSuspendReason).toBeUndefined();
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('does not reclaim a process that re-execs into the new release before the checkpoint', async () => {
    const root = tempRoot();
    release(root, '1.0.0', '/bin/sh');
    const next = release(root, '1.1.0');
    const entry = versionedEntry(root, '1.0.0');
    const { pid, attestation } = await launch(entry, ['-c', `sleep 1.5; exec '${next}' 60`]);
    const ds = makeDs({ lastScreenStatus: 'working', localProcessAttestation: attestation });
    const worker = ds.worker as any;
    flip(root, '1.1.0');
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);

    const install = resolveInstallIdentity(entry)!;
    for (let i = 0; i < 500; i++) {
      const now = readRunningExeIdentity(pid, attestation.cliProcStart);
      if (now?.dev === install.dev && now.ino === install.ino) break;
      await sleep(10);
    }
    expect(readRunningExeIdentity(pid, attestation.cliProcStart)?.ino).toBe(install.ino);

    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBeUndefined();
  }, 15_000);

  it('keeps the claim but never suspends while the attested process cannot be read', async () => {
    const root = tempRoot();
    release(root, '1.0.0');
    release(root, '1.1.0');
    const entry = versionedEntry(root, '1.0.0');
    const first = await launch(entry, ['60']);
    const ds = makeDs({ lastScreenStatus: 'working', localProcessAttestation: first.attestation });
    const worker = ds.worker as any;
    flip(root, '1.1.0');
    expect(sweepTraexInstallChanges([ds], { cliId: 'traex' })).toBe(1);

    // In-worker CLI restart: the old process is gone and its replacement has
    // not attested yet, so the attestation still names the dead pid.
    await exited(first.child);
    ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendInstallClaim).toBeDefined();

    // The replacement's own attestation consumes the old claim instead of
    // applying it to the new process.
    const second = await launch(entry, ['60'], 2);
    ds.localProcessAttestation = second.attestation;
    __testOnly_runPendingSuspendIfSettled(ds);
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBeUndefined();
  });
});

describe('same-turn steer settlement', () => {
  it('settles a steered turn on thinking_superseded so the merged terminal frees the reclaim', async () => {
    const { entry, identity } = tempEntry('release-new');
    const old = { ...identity, ino: `${Number(identity.ino) + 1}`, source: 'linux-proc-exe' as const };
    const ds = makeDs({
      localProcessAttestation: {
        backendType: 'tmux', credentialIsolated: false, cliExe: old, cliInstallEntry: entry,
        cliInstallAtSpawn: old, cliSpawnGeneration: 1,
      },
    });
    const worker = ds.worker as any;
    __testOnly_setupWorkerHandlers(ds, worker);
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));

    // The bridge queue merged t1 into t2: t1 only gets thinking_superseded,
    // and the merged answer is t2's terminal.
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_t1', dispatchAttempt: 1 });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_t2', dispatchAttempt: 1 });
    worker.emit('message', { type: 'thinking_superseded', sessionId: ds.session.sessionId, turnId: 'om_t1', dispatchAttempt: 1 });
    await flush();
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(false);

    // A re-sent commit ACK for the steered attempt is a transport retry, not new work.
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_t1', dispatchAttempt: 1 });
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_t2', dispatchAttempt: 1, sessionId: ds.session.sessionId });
    await flush();
    expect(__testOnly_canSafelyReclaimWorkerForInstallChange(ds)).toBe(true);

    requestInstallChangeSuspend(ds, detail(entry, old, identity), { tryNow: true });
    expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
  });
});

describe('draining worker live-send gate', () => {
  it('holds a new input for replacement instead of sending it to a draining worker', () => {
    const ds = makeDs({ pendingSuspendReason: 'cli_install_changed', pendingSuspendGeneration: 7 });
    const worker = ds.worker as any;
    expect(sendWorkerInput(ds, 'accepted next input', 'om_next_during_handoff')).toBe(true);
    expect(worker.send).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail?.some(entry => entry.turnId === 'om_next_during_handoff' && entry.ownerRuntime === 'new')).toBe(true);
  });
});
