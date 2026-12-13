import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/hook-runner.js', () => ({ emitHookEvent: vi.fn() }));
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
  getCliDisplayName: vi.fn(() => 'Claude'),
}));
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_queue', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'QueueBot',
  })),
  getAllBots: vi.fn(() => []),
}));
vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'tmux', cliId: 'claude-code' },
  },
}));
vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  updateSessionPid: vi.fn(),
}));
vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));
vi.mock('../src/core/session-manager.js', () => ({
  prepareFollowUpReforkInput: (_ds: unknown, input: unknown) => input,
  ensureSessionWhiteboard: vi.fn(),
  persistStreamCardState: vi.fn(),
}));
vi.mock('../src/core/dashboard-events.js', () => ({ dashboardEventBus: { publish: vi.fn() } }));
vi.mock('../src/core/dashboard-rows.js', () => ({ composeRowFromActive: vi.fn(() => ({ tokenUsage: null })) }));
vi.mock('../src/skills/installer.js', () => ({ ensureSkills: vi.fn() }));
vi.mock('../src/adapters/cli/registry.js', () => ({ createCliAdapterSync: vi.fn() }));
vi.mock('../src/adapters/cli/claude-code.js', () => ({ claudeJsonlPathForSession: vi.fn() }));
vi.mock('../src/adapters/backend/tmux-backend.js', () => ({
  TmuxBackend: class { static sessionName(sessionId: string) { return `bmx-${sessionId.slice(0, 8)}`; } },
}));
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
  admitQueuedActivationTail,
  promoteQueuedActivationTail,
  initWorkerPool,
  __testOnly_setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import {
  composeSessionQueueState,
  getReportedWorkerQueueState,
} from '../src/core/session-queue-state.js';
import type { DaemonSession } from '../src/core/types.js';

function makeFakeWorker() {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.send = vi.fn();
  worker.kill = vi.fn(() => { worker.killed = true; });
  worker.once = vi.fn();
  worker.pid = 7070;
  worker.exitCode = null;
  worker.signalCode = null;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  return worker;
}

function makeDs(worker: any): DaemonSession {
  const now = 1_700_010_000_000;
  return {
    session: {
      sessionId: 'sess_wp_queue',
      rootMessageId: 'om_root_wp',
      chatId: 'oc_wp',
      title: 'wp queue',
      status: 'active',
      createdAt: new Date(now - 60_000).toISOString(),
      chatType: 'group',
      cliId: 'claude-code',
      workingDir: '/repo',
      cliSessionId: 'native-wp',
      lastMessageAt: new Date(now).toISOString(),
    },
    worker,
    workerPort: 9999,
    workerToken: 'tok',
    workerReady: true,
    larkAppId: 'app_queue',
    chatId: 'oc_wp',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: now,
    lastMessageAt: now,
    hasHistory: true,
    workingDir: '/repo',
    displayMode: 'hidden',
    lastScreenContent: '',
    lastScreenStatus: 'idle',
    initConfig: { backendType: 'tmux' },
  } as unknown as DaemonSession;
}

describe('worker-pool worker_queue_state IPC and queuedActivationTail enqueuedAt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records worker_queue_state via setupWorkerHandlers, stamps queuedActivationTail enqueuedAt, and clears state on worker exit', () => {
    vi.useFakeTimers();
    const tTail = 1_700_010_002_000;
    const tWorker = 1_700_010_005_000;
    vi.setSystemTime(tTail);

    const worker = makeFakeWorker();
    const ds = makeDs(worker);
    __testOnly_setupWorkerHandlers(ds, worker);

    // Before the worker reports queue state, composeSessionQueueState returns undefined (-> unknown, not 0).
    expect(getReportedWorkerQueueState(ds)).toBeUndefined();
    expect(composeSessionQueueState(ds)).toBeUndefined();

    // Admit a queuedActivationTail entry -> stamps deterministic enqueuedAt.
    const admitted = admitQueuedActivationTail(ds, {
      userPrompt: 'tail turn',
      turnId: 'om_tail_wp',
      cliInput: { content: 'tail turn' },
    });
    expect(admitted?.enqueuedAt).toBe(tTail);

    // Still unavailable until the live worker reports its own queue state.
    expect(composeSessionQueueState(ds)).toBeUndefined();

    // Live worker reports 1 pending entry at tWorker -> combined count=2, oldest=tTail.
    worker.emit('message', {
      type: 'worker_queue_state',
      pendingCount: 1,
      oldestEnqueuedAt: tWorker,
    });
    expect(getReportedWorkerQueueState(ds)).toEqual({ pendingCount: 1, oldestEnqueuedAt: tWorker });
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known',
      pendingCount: 2,
      oldestEnqueuedAt: tTail,
    });

    // Live worker drains its queue and tail is cleared -> known 0 / null.
    ds.session.queuedActivationTail = undefined;
    worker.emit('message', {
      type: 'worker_queue_state',
      pendingCount: 0,
      oldestEnqueuedAt: null,
    });
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known',
      pendingCount: 0,
      oldestEnqueuedAt: null,
    });

    // Worker exit clears telemetry -> undefined (-> unknown, never stale 0).
    worker.emit('exit', 0, null);
    expect(getReportedWorkerQueueState(ds)).toBeUndefined();
    expect(composeSessionQueueState(ds)).toBeUndefined();

    // The WeakMap entry itself must be deleted, not merely masked by ds.worker
    // being nulled: a natural exit leaves child.killed=false until GC, and a
    // fresh row still referencing the retired process must not read stale state.
    worker.killed = false;
    expect(getReportedWorkerQueueState(makeDs(worker))).toBeUndefined();
  });

  it('carries enqueuedAt into the durable queuedActivationInput journal on promotion for init recovery', () => {
    vi.useFakeTimers();
    const tTail = 1_700_010_002_000;
    vi.setSystemTime(tTail);

    const worker = makeFakeWorker();
    const ds = makeDs(worker);
    __testOnly_setupWorkerHandlers(ds, worker);

    const admitted = admitQueuedActivationTail(ds, {
      userPrompt: 'tail turn',
      turnId: 'om_tail_journal',
      cliInput: { content: 'tail turn' },
    });
    expect(admitted?.enqueuedAt).toBe(tTail);

    // send:false runs the same durable journal transition used by worker-detach
    // reconciliation and daemon restart recovery without a live IPC send.
    expect(promoteQueuedActivationTail(ds, { send: false })).toBe(true);
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.enqueuedAt).toBe(tTail);
    expect(ds.session.queuedActivationTail).toBeUndefined();

    // The stamp survives a JSON persistence round-trip (SQLite/JSON journal).
    const restored = JSON.parse(JSON.stringify(ds.session));
    expect(restored.queuedActivationInput.enqueuedAt).toBe(tTail);
  });
});
