import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const finalizeCotMessageMock = vi.fn();
const reactionAddMock = vi.fn(async () => {});
const reactionRemoveMock = vi.fn(async () => {});
const botState = {
  cliId: 'antigravity' as string,
  env: undefined as Record<string, string> | undefined,
  dshRuntime: undefined as 'official' | 'tui' | undefined,
};

vi.mock('../src/im/lark/cot-message.js', () => ({
  handleCotThinkingUpdate: vi.fn(),
  handleCotThinkingSuperseded: vi.fn(),
  finalizeCotMessage: (...args: unknown[]) => finalizeCotMessageMock(...args),
  cotMessageFinishStatus: vi.fn(() => undefined),
  abortCotMessage: vi.fn(),
  resumeCotMessage: vi.fn(),
  cotMessageCarriesTurn: vi.fn(() => false),
  hasCotMessageForTurn: vi.fn(() => false),
  prepareCotMessageBeforeReply: vi.fn(),
}));

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
  addReaction: (...args: unknown[]) => reactionAddMock(...args),
  removeReaction: (...args: unknown[]) => reactionRemoveMock(...args),
  MessageWithdrawnError: class extends Error {},
}));

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{"type":"streaming"}'),
  buildSessionCard: vi.fn(() => '{"type":"session"}'),
  buildTuiPromptCard: vi.fn(() => '{"type":"tui"}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{"type":"tui-resolved"}'),
  getCliDisplayName: vi.fn(() => 'Antigravity'),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: {
      larkAppId: 'app_test', larkAppSecret: 'secret', cliId: botState.cliId,
      ...(botState.env ? { env: botState.env } : {}),
      ...(botState.dshRuntime ? { dshRuntime: botState.dshRuntime } : {}),
    },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'Castor',
  })),
  getAllBots: vi.fn(() => []),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'tmux', cliId: 'antigravity' },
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

vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));

vi.mock('../src/core/dashboard-rows.js', () => ({
  composeRowFromActive: vi.fn(() => ({ tokenUsage: null })),
}));

vi.mock('../src/skills/installer.js', () => ({
  ensureSkills: vi.fn(),
}));

vi.mock('../src/adapters/backend/tmux-backend.js', () => ({
  TmuxBackend: class {},
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {},
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

import { __testOnly_setSuspendBackingVerifier, __testOnly_setupWorkerHandlers, initWorkerPool, settleBackgroundStateOnCliLoss, suspendWorker } from '../src/core/worker-pool.js';
import { handleCotThinkingUpdate } from '../src/im/lark/cot-message.js';
import type { DaemonSession } from '../src/core/types.js';

interface SetupOptions {
  cliId?: string;
  promptInjection?: 'default' | 'none';
  adopted?: boolean;
  agyTransport?: 'terminal' | 'acp';
  dshRuntime?: 'official' | 'tui';
  backendType?: 'tmux' | 'remote-runner';
  scratch?: boolean;
  workerGeneration?: number;
  cotMaxSegments?: number;
}

function setup(opts: SetupOptions = {}) {
  const cliId = opts.cliId ?? 'antigravity';
  botState.cliId = cliId;
  botState.env = opts.agyTransport ? { AGY_BOTMUX_TRANSPORT: opts.agyTransport } : undefined;
  botState.dshRuntime = opts.dshRuntime;
  const worker = Object.assign(new EventEmitter(), {
    killed: false, send: vi.fn(), kill: vi.fn(), pid: 4242,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const ds = {
    session: {
      sessionId: 'sid-cot-idle',
      rootMessageId: 'om_root',
      chatId: 'oc_chat',
      status: 'active',
      createdAt: new Date().toISOString(),
      chatType: 'p2p',
      cliId,
      workingDir: '/repo',
      backendType: opts.backendType ?? 'tmux',
      ...(opts.workerGeneration !== undefined ? { workerGeneration: opts.workerGeneration } : {}),
      ...(opts.scratch ? { sandbox: 'scratch' } : {}),
      ...(opts.promptInjection ? { promptInjection: opts.promptInjection } : {}),
      ...(opts.adopted ? { adoptedFrom: { source: 'tmux', paneId: '%1' } } : {}),
    },
    worker,
    ...(opts.workerGeneration !== undefined ? { workerGeneration: opts.workerGeneration } : {}),
    ...(opts.cotMaxSegments !== undefined ? { initConfig: { cotMaxSegments: opts.cotMaxSegments } } : {}),
    workerPort: 9999,
    workerToken: 'tok',
    larkAppId: 'app_test',
    chatId: 'oc_chat',
    chatType: 'p2p',
    scope: 'chat',
    spawnedAt: 1,
    lastMessageAt: 2,
    hasHistory: false,
    workingDir: '/repo',
    displayMode: 'hidden',
    lastScreenContent: 'working',
    lastScreenStatus: 'working',
    activeTurnId: 'om_turn',
    activeDispatchAttempt: 1,
    ...(opts.adopted ? { adoptedFrom: { source: 'tmux', paneId: '%1' } } : {}),
  } as unknown as DaemonSession;
  initWorkerPool({
    sessionReply: vi.fn(async () => 'om_reply'),
    getSessionWorkingDir: () => '/repo',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  } as any);
  __testOnly_setupWorkerHandlers(ds, worker as any, undefined, opts.workerGeneration);
  return { ds, worker };
}

function emitIdle(worker: EventEmitter): void {
  worker.emit('message', {
    type: 'screen_update',
    content: 'ready',
    status: 'idle',
    turnId: 'om_turn',
    dispatchAttempt: 1,
  });
}

describe('screen_update working -> idle CoT finalization (real adapter registry)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each<[string, SetupOptions]>([
    ['kimi', { cliId: 'kimi' }],
    ['dsh-tui without a runner terminal', { cliId: 'dsh', dshRuntime: 'tui' }],
    ['cursor with scratch disabling the host bridge', { cliId: 'cursor', scratch: true }],
    ['opencode2 with scratch disabling the host bridge', { cliId: 'opencode2', scratch: true }],
    ['antigravity with scratch hiding the transcript', { cliId: 'antigravity', scratch: true }],
    ['adopted seed without a spawned Claude-family bridge', { cliId: 'seed', adopted: true }],
  ])('finalizes CoT on working -> idle for %s', (_label, opts) => {
    const { ds, worker } = setup(opts);
    emitIdle(worker);
    expect(finalizeCotMessageMock).toHaveBeenCalledTimes(1);
    expect(finalizeCotMessageMock).toHaveBeenCalledWith(ds, 'om_turn', 'completed', 1);
  });

  it('clears the one-shot CoT force and cached thinking on idle finalization', () => {
    const { ds, worker } = setup({ cliId: 'kimi' });
    ds.cotForced = true;
    ds.lastThinkingUpdate = {
      turnId: 'om_turn', dispatchAttempt: 1, entries: [{ kind: 'thinking', text: 'stale' }],
    };
    emitIdle(worker);
    expect(finalizeCotMessageMock).toHaveBeenCalledTimes(1);
    expect(ds.cotForced).toBeUndefined();
    expect(ds.lastThinkingUpdate).toBeUndefined();
  });

  it('injects the daemon-attested worker generation for rollover-capable CoT', () => {
    const { ds, worker } = setup({ cliId: 'antigravity', workerGeneration: 7, cotMaxSegments: 5 });
    ds.currentTurnId = 'om_turn';
    worker.emit('message', {
      type: 'thinking_update', sessionId: 'sid-cot-idle', turnId: 'om_turn', cotWorkerGeneration: 1,
      entries: [{ kind: 'thinking', text: 'progress' }],
    });
    expect(ds.workerGeneration).toBe(7);
    expect(vi.mocked(handleCotThinkingUpdate).mock.calls).toHaveLength(1);
    expect(vi.mocked(handleCotThinkingUpdate).mock.calls[0][0]).toBe(ds);
    expect(vi.mocked(handleCotThinkingUpdate).mock.calls[0][1]).toMatchObject({
      turnId: 'om_turn', cotWorkerGeneration: 7,
    });
    expect(ds.lastThinkingUpdate).toMatchObject({ turnId: 'om_turn', cotWorkerGeneration: 7, workerGeneration: 7 });
  });

  it('does not add a generation to non-rollover CoT', () => {
    const { ds, worker } = setup({ cliId: 'antigravity', workerGeneration: 8 });
    ds.currentTurnId = 'om_turn';
    worker.emit('message', {
      type: 'thinking_update', sessionId: 'sid-cot-idle', turnId: 'om_turn', cotWorkerGeneration: 1,
      entries: [{ kind: 'thinking', text: 'progress' }],
    });
    expect(vi.mocked(handleCotThinkingUpdate).mock.calls[0][1].cotWorkerGeneration).toBeUndefined();
  });

  it.each<[string, SetupOptions]>([
    ['antigravity with scratch hiding the transcript', { cliId: 'antigravity', scratch: true }],
    ['kimi', { cliId: 'kimi' }],
  ])('holds CoT open on working -> idle while backgroundTasks > 0 and finalizes once drained for %s', (_label, opts) => {
    const { ds, worker } = setup(opts);
    worker.emit('message', {
      type: 'screen_update',
      content: 'ready',
      status: 'idle',
      backgroundTasks: 1,
      turnId: 'om_turn',
      dispatchAttempt: 1,
    });
    expect(ds.backgroundTaskCount).toBe(1);
    expect(finalizeCotMessageMock).not.toHaveBeenCalled();

    // Still running on subsequent idle frame: CoT remains open.
    worker.emit('message', {
      type: 'screen_update',
      content: 'ready',
      status: 'idle',
      backgroundTasks: 1,
      turnId: 'om_turn',
      dispatchAttempt: 1,
    });
    expect(finalizeCotMessageMock).not.toHaveBeenCalled();

    // Background tasks drop to 0: held CoT settles once.
    emitIdle(worker);
    expect(ds.backgroundTaskCount).toBeUndefined();
    expect(finalizeCotMessageMock).toHaveBeenCalledTimes(1);
    expect(finalizeCotMessageMock).toHaveBeenCalledWith(ds, 'om_turn', 'completed', 1);
  });

  it('holds CoT open on working -> idle when cotHoldForBackground is true and finalizes once cleared', () => {
    const { ds, worker } = setup({ cliId: 'kimi' });
    worker.emit('message', {
      type: 'screen_update',
      content: 'ready',
      status: 'idle',
      cotHoldForBackground: true,
      turnId: 'om_turn',
      dispatchAttempt: 1,
    });
    expect(finalizeCotMessageMock).not.toHaveBeenCalled();

    emitIdle(worker);
    expect(finalizeCotMessageMock).toHaveBeenCalledTimes(1);
    expect(finalizeCotMessageMock).toHaveBeenCalledWith(ds, 'om_turn', 'completed', 1);
  });

  it('defers the ack-reaction done swap while background tasks run and settles it once on drain', async () => {
    const { ds, worker } = setup({ cliId: 'kimi' });
    ds.pendingAckReactions = [
      { messageId: 'om_user_ack', reactionId: 'react_received', turnId: 'om_turn' },
    ];
    worker.emit('message', {
      type: 'screen_update',
      content: 'ready',
      status: 'idle',
      backgroundTasks: 1,
      turnId: 'om_turn',
      dispatchAttempt: 1,
    });
    // The working→idle edge with work still running must not swap the
    // received ack reaction to the done emoji yet. The latch snapshots the
    // exact pending batch captured at this edge.
    expect(ds.turnReactionsDeferredForBackground).toMatchObject({ ackMessageIds: ['om_user_ack'] });
    expect(reactionRemoveMock).not.toHaveBeenCalled();
    expect(reactionAddMock).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions).toHaveLength(1);

    // Count drains on the already-idle session: the deferred swap settles once.
    emitIdle(worker);
    expect(ds.backgroundTaskCount).toBeUndefined();
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();
    await vi.waitFor(() => expect(reactionRemoveMock).toHaveBeenCalledTimes(1));
    expect(reactionRemoveMock).toHaveBeenCalledWith('app_test', 'om_user_ack', 'react_received');
    expect(reactionAddMock).toHaveBeenCalledTimes(1);
    expect(reactionAddMock).toHaveBeenCalledWith('app_test', 'om_user_ack', 'DONE');
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('clears the deferred-reaction flag when a new working episode starts and settles on the next idle edge', async () => {
    const { ds, worker } = setup({ cliId: 'kimi' });
    ds.pendingAckReactions = [
      { messageId: 'om_user_ack', reactionId: 'react_received', turnId: 'om_turn' },
    ];
    worker.emit('message', {
      type: 'screen_update',
      content: 'ready',
      status: 'idle',
      backgroundTasks: 1,
      turnId: 'om_turn',
      dispatchAttempt: 1,
    });
    expect(ds.turnReactionsDeferredForBackground).toMatchObject({ ackMessageIds: ['om_user_ack'] });

    // A new turn starts while the old background work is still tracked: the
    // deferral latch is cleared on entering working; the pending ack survives.
    worker.emit('message', {
      type: 'screen_update',
      content: 'working',
      status: 'working',
      turnId: 'om_turn',
      dispatchAttempt: 2,
    });
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();
    expect(reactionAddMock).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions).toHaveLength(1);

    // The next idle edge with no background count performs the swap exactly once.
    worker.emit('message', {
      type: 'screen_update',
      content: 'ready',
      status: 'idle',
      turnId: 'om_turn',
      dispatchAttempt: 2,
    });
    await vi.waitFor(() => expect(reactionAddMock).toHaveBeenCalledTimes(1));
    expect(reactionAddMock).toHaveBeenCalledWith('app_test', 'om_user_ack', 'DONE');
    expect(reactionRemoveMock).toHaveBeenCalledTimes(1);
  });

  it('does not settle deferred reactions on a cotHoldForBackground-only frame; settles on the later real zero', async () => {
    const { ds, worker } = setup({ cliId: 'kimi' });
    ds.pendingAckReactions = [
      { messageId: 'om_user_ack', reactionId: 'react_received', turnId: 'om_turn' },
    ];
    worker.emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle', backgroundTasks: 1,
      turnId: 'om_turn', dispatchAttempt: 1,
    });
    expect(ds.turnReactionsDeferredForBackground).toMatchObject({ ackMessageIds: ['om_user_ack'] });

    // Worker payload with no numeric count but cotHoldForBackground:true means a
    // bounded Monitor is still alive (backgroundWaitPayload shape): not a zero.
    worker.emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle', cotHoldForBackground: true,
      turnId: 'om_turn', dispatchAttempt: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(reactionAddMock).not.toHaveBeenCalledWith('app_test', 'om_user_ack', 'DONE');
    expect(ds.turnReactionsDeferredForBackground).toBeTruthy();
    expect(ds.pendingAckReactions).toHaveLength(1);

    // A later frame carrying neither count nor hold flag is the genuine drain.
    emitIdle(worker);
    await vi.waitFor(() => expect(reactionAddMock).toHaveBeenCalledWith('app_test', 'om_user_ack', 'DONE'));
    expect(reactionRemoveMock).toHaveBeenCalledWith('app_test', 'om_user_ack', 'react_received');
    expect(ds.pendingAckReactions).toEqual([]);
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();
  });

  it('settles deferred reactions across a limited -> idle recovery exactly once', async () => {
    const { ds, worker } = setup({ cliId: 'kimi' });
    ds.pendingAckReactions = [
      { messageId: 'om_user_ack', reactionId: 'react_received', turnId: 'om_turn' },
    ];
    worker.emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle', backgroundTasks: 1,
      turnId: 'om_turn', dispatchAttempt: 1,
    });
    expect(ds.turnReactionsDeferredForBackground).toBeTruthy();

    // Coarse status flips to limited on a status-transition frame; the
    // working/analyzing→idle settlement condition does not apply to it.
    worker.emit('message', {
      type: 'screen_update', content: 'rate limited', status: 'limited',
      turnId: 'om_turn', dispatchAttempt: 1,
    });
    expect(ds.lastScreenStatus).toBe('limited');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(reactionAddMock).not.toHaveBeenCalledWith('app_test', 'om_user_ack', 'DONE');

    // Recovery to idle with the background count gone must still settle the
    // deferred batch exactly once: settlement must not live only in the
    // no-status-change count branch.
    worker.emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle',
      turnId: 'om_turn', dispatchAttempt: 1,
    });
    await vi.waitFor(() => expect(reactionAddMock).toHaveBeenCalledWith('app_test', 'om_user_ack', 'DONE'));
    expect(reactionRemoveMock).toHaveBeenCalledWith('app_test', 'om_user_ack', 'react_received');
    expect(ds.pendingAckReactions).toEqual([]);
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();

    // A repeated idle frame must not settle the same batch a second time.
    emitIdle(worker);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(reactionAddMock).toHaveBeenCalledTimes(1);
  });

  it('defers reactions when the first working -> idle edge is cotHold-only and settles on the real zero', async () => {
    const { ds, worker } = setup({ cliId: 'kimi' });
    ds.pendingAckReactions = [
      { messageId: 'om_user_ack', reactionId: 'react_received', turnId: 'om_turn' },
    ];
    worker.emit('message', {
      type: 'screen_update', content: 'monitor wake', status: 'idle', cotHoldForBackground: true,
      turnId: 'om_turn', dispatchAttempt: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(ds.cotHeldForBackground).toBeDefined();
    expect(reactionAddMock).not.toHaveBeenCalledWith('app_test', 'om_user_ack', 'DONE');
    expect(ds.pendingAckReactions).toHaveLength(1);
    expect(ds.turnReactionsDeferredForBackground).toMatchObject({
      ackMessageIds: ['om_user_ack'], turnId: 'om_turn', dispatchAttempt: 1,
      workerGeneration: ds.workerGeneration,
    });

    emitIdle(worker);
    await vi.waitFor(() => expect(reactionAddMock).toHaveBeenCalledWith('app_test', 'om_user_ack', 'DONE'));
    expect(reactionAddMock).toHaveBeenCalledTimes(1);
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('does not release a deferred reaction batch from the destroyed CLI on cold resume', async () => {
    const { ds, worker } = setup({ cliId: 'kimi' });
    ds.pendingAckReactions = [
      { messageId: 'om_user_ack', reactionId: 'react_received', turnId: 'om_turn' },
    ];
    worker.emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle', backgroundTasks: 1,
      turnId: 'om_turn', dispatchAttempt: 1,
    });
    expect(ds.turnReactionsDeferredForBackground).toBeTruthy();
    ds.initConfig = { backendType: 'tmux' } as DaemonSession['initConfig'];
    __testOnly_setSuspendBackingVerifier(() => true);
    try {
      expect(suspendWorker(ds)).toBe(true);
    } finally {
      __testOnly_setSuspendBackingVerifier();
    }
    expect(ds.lastScreenStatus).toBeUndefined();
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();

    const replacement = Object.assign(new EventEmitter(), {
      killed: false, send: vi.fn(), kill: vi.fn(), pid: 4243,
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    ds.worker = replacement as any;
    ds.workerGeneration = (ds.workerGeneration ?? 1) + 1;
    __testOnly_setupWorkerHandlers(ds, replacement as any);
    replacement.emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle', turnId: 'om_turn', dispatchAttempt: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(reactionAddMock).not.toHaveBeenCalledWith('app_test', 'om_user_ack', 'DONE');
    expect(ds.pendingAckReactions).toHaveLength(1);
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();
  });

  it.each<[string, SetupOptions]>([
    ['ordinary antigravity local terminal', { cliId: 'antigravity' }],
    ['antigravity zero-prompt', { cliId: 'antigravity', promptInjection: 'none' }],
    ['antigravity adopt', { cliId: 'antigravity', adopted: true }],
    ['antigravity ACP', { cliId: 'antigravity', agyTransport: 'acp' }],
    ['codex', { cliId: 'codex' }],
    ['claude-code', { cliId: 'claude-code' }],
    ['claude-code adopt', { cliId: 'claude-code', adopted: true }],
    ['seed', { cliId: 'seed' }],
    ['relay', { cliId: 'relay' }],
    ['genius', { cliId: 'genius' }],
    ['codex-app signed socket', { cliId: 'codex-app' }],
    ['headless dsh OSC', { cliId: 'dsh', dshRuntime: 'official' }],
    ['minimax runner framing', { cliId: 'minimax' }],
    ['ordinary cursor structured bridge', { cliId: 'cursor' }],
    ['opencode2 structured transcript bridge', { cliId: 'opencode2' }],
    ['remote-runner backend', { cliId: 'remote-runner', backendType: 'remote-runner' }],
  ])('does not finalize CoT on idle for %s (uses turn_terminal)', (_label, opts) => {
    const { ds, worker } = setup(opts);
    ds.cotForced = true;
    ds.lastThinkingUpdate = { turnId: 'om_turn', entries: [] };
    emitIdle(worker);
    expect(finalizeCotMessageMock).not.toHaveBeenCalled();
    expect(ds.cotForced).toBe(true);
    expect(ds.lastThinkingUpdate).toBeDefined();
  });
});

describe('cotHoldForBackground mirror lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function emitFrame(worker: EventEmitter, extra: Record<string, unknown>): void {
    worker.emit('message', {
      type: 'screen_update',
      content: 'ready',
      status: 'idle',
      turnId: 'om_turn',
      dispatchAttempt: 1,
      ...extra,
    });
  }

  it('mirrors the hold flag on a frame and clears it on the next frame without it', () => {
    const { ds, worker } = setup({ cliId: 'claude-code' });
    emitFrame(worker, { cotHoldForBackground: true });
    expect(ds.lastScreenCotHoldForBackground).toBe(true);
    // Worker sends the releasing idle frame once the bounded Monitor/wake ends.
    emitFrame(worker, {});
    expect(ds.lastScreenCotHoldForBackground).toBe(false);
  });

  it('resets the hold flag when the worker is suspended', () => {
    const { ds, worker } = setup({ cliId: 'claude-code' });
    emitFrame(worker, { cotHoldForBackground: true });
    expect(ds.lastScreenCotHoldForBackground).toBe(true);
    ds.initConfig = { backendType: 'tmux' } as DaemonSession['initConfig'];
    __testOnly_setSuspendBackingVerifier(() => true);
    try {
      expect(suspendWorker(ds)).toBe(true);
    } finally {
      __testOnly_setSuspendBackingVerifier();
    }
    expect(ds.lastScreenCotHoldForBackground).toBeUndefined();
  });

  it('clears the hold flag with the background projection on CLI loss', () => {
    const ds = {
      backgroundTaskCount: 2,
      lastScreenCotHoldForBackground: true,
      backgroundOnly: true,
    } as unknown as DaemonSession;
    expect(settleBackgroundStateOnCliLoss(ds)).toBe(true);
    expect(ds.backgroundTaskCount).toBeUndefined();
    expect(ds.lastScreenCotHoldForBackground).toBeUndefined();
    expect(ds.backgroundOnly).toBeUndefined();
  });

  it('resets the hold flag in the worker process exit handler', () => {
    const { ds, worker } = setup({ cliId: 'claude-code' });
    emitFrame(worker, { cotHoldForBackground: true });
    expect(ds.lastScreenCotHoldForBackground).toBe(true);
    worker.emit('exit', 0, null);
    expect(ds.lastScreenCotHoldForBackground).toBeUndefined();
    expect(ds.backgroundTaskCount).toBeUndefined();
  });
});
