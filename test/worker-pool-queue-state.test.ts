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
  sendWorkerInput,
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

  it('keeps promoted activation state unknown until the worker acknowledges the exact queue handoff', () => {
    vi.useFakeTimers();
    const tHead = 1_700_010_002_000;
    vi.setSystemTime(tHead);
    const worker = makeFakeWorker();
    worker.connected = true;
    worker.send = vi.fn(() => true);
    const ds = makeDs(worker);
    __testOnly_setupWorkerHandlers(ds, worker);
    admitQueuedActivationTail(ds, {
      userPrompt: 'head', turnId: 'om_handoff_head', cliInput: { content: 'head' },
    });
    vi.setSystemTime(tHead + 5_000);
    admitQueuedActivationTail(ds, {
      userPrompt: 'tail', turnId: 'om_handoff_tail', cliInput: { content: 'tail' },
    });
    worker.emit('message', { type: 'worker_queue_state', pendingCount: 0, oldestEnqueuedAt: null });
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 2, oldestEnqueuedAt: tHead,
    });

    expect(promoteQueuedActivationTail(ds)).toBe(true);
    const handoffId = worker.send.mock.calls.map(([message]: any[]) => message)
      .find(message => message.type === 'message' && message.turnId === 'om_handoff_head')?.queueHandoffId;
    expect(handoffId).toEqual(expect.any(String));
    // The cached 0/null report predates ChildProcess.send().
    expect(composeSessionQueueState(ds)).toBeUndefined();
    worker.emit('message', {
      type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: tHead,
      queueHandoffId: 'stale-or-wrong-handoff',
    });
    expect(composeSessionQueueState(ds)).toBeUndefined();

    worker.emit('message', {
      type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: tHead, queueHandoffId: handoffId,
    });
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 2, oldestEnqueuedAt: tHead,
    });
  });

  it('keeps raw prompt_ready handoff unknown through async preparation and until worker acknowledgement', async () => {
    const tRaw = 1_700_010_010_000;
    let releasePreparation!: () => void;
    let enteredPreparation!: () => void;
    const preparation = new Promise<void>(resolve => { releasePreparation = resolve; });
    const entered = new Promise<void>(resolve => { enteredPreparation = resolve; });
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      prepareRawInputTurn: async () => {
        enteredPreparation();
        await preparation;
      },
    } as any);
    const worker = makeFakeWorker();
    worker.connected = true;
    worker.send = vi.fn(() => true);
    const ds = makeDs(worker);
    ds.pendingRawInput = '/compact';
    ds.pendingRawInputEnqueuedAt = tRaw;
    ds.pendingRawTurnId = 'om_raw_handoff';
    ds.pendingFollowUpInput = {
      userPrompt: 'follow up', cliInput: 'wrapped follow up', enqueuedAt: tRaw + 1_000,
      turnId: 'om_raw_followup_handoff',
    };
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'worker_queue_state', pendingCount: 0, oldestEnqueuedAt: null });
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 2, oldestEnqueuedAt: tRaw,
    });

    worker.emit('message', { type: 'prompt_ready' });
    await entered;
    expect(ds.pendingRawInput).toBeUndefined();
    expect(ds.pendingFollowUpInput).toBeUndefined();
    expect(worker.send).not.toHaveBeenCalled();
    expect(composeSessionQueueState(ds)).toBeUndefined();

    releasePreparation();
    await vi.waitFor(() => {
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'raw_input' }));
    });
    const raw = worker.send.mock.calls.map(([message]: any[]) => message)
      .find(message => message.type === 'raw_input');
    expect(raw.queueHandoffId).toEqual(expect.any(String));
    expect(composeSessionQueueState(ds)).toBeUndefined();
    worker.emit('message', {
      type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: tRaw,
      queueHandoffId: raw.queueHandoffId,
    });
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 1, oldestEnqueuedAt: tRaw,
    });
  });

  it('clears a newer acknowledged handoff before an older raw operation completes', async () => {
    const tRaw = 1_700_010_020_000;
    const tPromoted = tRaw + 5_000;
    let releasePreparation!: () => void;
    let enteredPreparation!: () => void;
    const preparation = new Promise<void>(resolve => { releasePreparation = resolve; });
    const entered = new Promise<void>(resolve => { enteredPreparation = resolve; });
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      prepareRawInputTurn: async () => {
        enteredPreparation();
        await preparation;
      },
    } as any);
    const worker = makeFakeWorker();
    worker.connected = true;
    worker.send = vi.fn(() => true);
    const ds = makeDs(worker);
    ds.pendingRawInput = '/compact';
    ds.pendingRawInputEnqueuedAt = tRaw;
    ds.pendingRawTurnId = 'om_overlap_raw';
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'worker_queue_state', pendingCount: 0, oldestEnqueuedAt: null });
    worker.emit('message', { type: 'prompt_ready' });
    await entered;
    expect(composeSessionQueueState(ds)).toBeUndefined();

    // Promotion B overtakes raw A while A is still awaiting preparation.
    ds.session.queuedActivationTail = [{
      id: 'tail-overlap-b', order: 1, enqueuedAt: tPromoted,
      userPrompt: 'promoted B', cliInput: { content: 'promoted B' }, turnId: 'om_overlap_b',
    }];
    expect(promoteQueuedActivationTail(ds)).toBe(true);
    const promoted = worker.send.mock.calls.map(([message]: any[]) => message)
      .find(message => message.type === 'message' && message.turnId === 'om_overlap_b');
    worker.emit('message', {
      type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: tPromoted,
      queueHandoffId: promoted.queueHandoffId,
    });
    expect(ds.queueHandoff).toBeUndefined();
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 1, oldestEnqueuedAt: tPromoted,
    });

    releasePreparation();
    await vi.waitFor(() => {
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'raw_input' }));
    });
    const raw = worker.send.mock.calls.map(([message]: any[]) => message)
      .find(message => message.type === 'raw_input');
    worker.emit('message', {
      type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: tRaw,
      queueHandoffId: raw.queueHandoffId,
    });
    // A's older id must not be compared with completed B forever.
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 1, oldestEnqueuedAt: tRaw,
    });
  });

  it('preserves enqueuedAt through ordinary Codex App acceptance and live message IPC', () => {
    const enqueuedAt = 1_700_010_001_000;
    const worker = makeFakeWorker();
    worker.connected = true;
    worker.send = vi.fn(() => true);
    const ds = makeDs(worker);
    ds.session.cliId = 'codex-app';
    __testOnly_setupWorkerHandlers(ds, worker);

    expect(sendWorkerInput(ds, {
      content: 'accepted input',
      enqueuedAt,
    }, 'turn_queue_acceptance')).toBe(true);

    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      content: 'accepted input',
      turnId: 'turn_queue_acceptance',
      enqueuedAt,
    }));
    expect(ds.session.codexAppDispatchLedger).toHaveLength(1);
    expect(ds.session.codexAppDispatchLedger?.[0]).toMatchObject({
      state: 'accepted',
      turnId: 'turn_queue_acceptance',
      enqueuedAt,
    });
  });

  it('carries enqueuedAt into the durable activation journal and Codex App accepted ledger on promotion', () => {
    vi.useFakeTimers();
    const tTail = 1_700_010_002_000;
    vi.setSystemTime(tTail);

    const worker = makeFakeWorker();
    const ds = makeDs(worker);
    ds.session.cliId = 'codex-app';
    __testOnly_setupWorkerHandlers(ds, worker);

    const admitted = admitQueuedActivationTail(ds, {
      userPrompt: 'tail turn',
      turnId: 'om_tail_journal',
      cliInput: { content: 'tail turn' },
    });
    expect(admitted?.enqueuedAt).toBe(tTail);
    vi.setSystemTime(tTail + 5_000);
    expect(admitQueuedActivationTail(ds, {
      userPrompt: 'remaining tail',
      turnId: 'om_tail_remaining',
      cliInput: { content: 'remaining tail' },
    })?.enqueuedAt).toBe(tTail + 5_000);

    // send:false runs the same durable journal transition used by worker-detach
    // reconciliation and daemon restart recovery without a live IPC send.
    ds.worker = null;
    expect(promoteQueuedActivationTail(ds, { send: false })).toBe(true);
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.enqueuedAt).toBe(tTail);
    expect(ds.session.queuedActivationTail).toHaveLength(1);
    expect(ds.pendingPromptEnqueuedAt).toBe(tTail);
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 2, oldestEnqueuedAt: tTail,
    });

    // Once a live worker owns the promoted head, pendingPrompt is only its
    // journal mirror: worker head + remaining tail is still two, not three.
    ds.worker = worker;
    worker.emit('message', {
      type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: tTail,
    });
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 2, oldestEnqueuedAt: tTail,
    });

    // The stamp survives a JSON persistence round-trip (SQLite/JSON journal).
    const restored = JSON.parse(JSON.stringify(ds.session));
    expect(restored.queuedActivationInput.enqueuedAt).toBe(tTail);
    expect(restored.codexAppDispatchLedger).toHaveLength(1);
    expect(restored.codexAppDispatchLedger[0]).toMatchObject({
      state: 'accepted',
      turnId: 'om_tail_journal',
      enqueuedAt: tTail,
    });
  });
});
