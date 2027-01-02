/**
 * worker-pool event & timer tests (consolidated shared 17-mock harness):
 *  - cli_install_changed suspend queuing & owner diagnostic
 *  - workflow main-topic handoff turn IPC lifecycle
 *  - CLI no-progress notice timer & generation fencing
 */
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const emitHookEventMock = vi.fn();
const policy = { enabled: true, cliEnabled: true };
const progressConfig = { cotEnabled: true, taskProgressInCard: true, followUpReply: true };
const asks: any[] = [];

vi.mock('../src/core/ask-broker.js', () => ({ listPendingAsks: () => asks }));

vi.mock('../src/services/hook-runner.js', () => ({
  emitHookEvent: (...args: unknown[]) => emitHookEventMock(...args),
}));

vi.mock('../src/im/lark/client.js', () => {
  class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  }
  return {
    updateMessage: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => {}),
    MessageWithdrawnError,
    MessageUpdateExpiredError: class extends Error {},
  };
});

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{"type":"streaming"}'),
  buildSessionCard: vi.fn(() => '{"type":"session"}'),
  buildTuiPromptCard: vi.fn(() => '{"type":"tui"}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{"type":"tui-resolved"}'),
  // terminal 回执用 sentinel 精确标识身份：断言只放行这张回执，不能按「interactive +
  // 灰色文本」放行——普通回复卡也能带灰色页脚（R3 复审差分变异）。
  buildTurnTerminalReceiptCard: vi.fn((kind: string) => `__TERMINAL_RECEIPT_SENTINEL__:${kind}`),
  getCliDisplayName: vi.fn(() => 'Claude'),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBotBrand: () => 'feishu',
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'codex', noProgressNotify: policy, ...progressConfig },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
  getBotClient: vi.fn(),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'tmux', cliId: 'codex', get noProgressNotify() { return policy; } },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn(),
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

vi.mock('../src/adapters/cli/registry.js', () => ({
  createCliAdapterSync: vi.fn((id: string) => ['seed', 'relay', 'genius'].includes(id)
    ? { claudeDataDir: `/nonexistent-botmux-test/${id}` } : undefined),
}));

vi.mock('../src/adapters/cli/claude-code.js', () => ({
  claudeJsonlPathForSession: vi.fn(),
}));

vi.mock('../src/adapters/backend/tmux-backend.js', () => ({
  TmuxBackend: class {},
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
  __testOnly_setSuspendBackingVerifier,
  __testOnly_setupWorkerHandlers,
  getDaemonStreamingCardUsageSnapshot as detailsSnapshot,
  setActiveSessionsRegistry,
  refreshElapsedCards, refreshStreamingCardUsage,
  scheduleCardPatch,
  postTurnStartingCard,
  initWorkerPool,
  getDaemonStreamingCardUsageSnapshot,
  notePublicCommentary,
  streamCardLabel,
} from '../src/core/worker-pool.js';
import { beginDelivery } from '../src/core/message-delivery.js';
import { attestSessionProcessLoopbackPeer } from '../src/core/current-actor-attestation.js';
import { logger } from '../src/utils/logger.js';
import { createWorkflowNodeDaemon, type WorkflowNodeDaemonDeps } from '../src/core/workflow-node-daemon.js';
import { createWorkflowHandoffBinding, recordWorkflowHandoffBinding, revokeWorkflowHandoff } from '../src/core/workflow-handoff-binding.js';
import { updateSession } from '../src/services/session-store.js';
import { TurnReplyCardStore, type TurnReplyCardRecord } from '../src/services/turn-reply-card.js';
import { MessageUpdateExpiredError, MessageWithdrawnError, updateMessage } from '../src/im/lark/client.js';
import { getBotClient } from '../src/bot-registry.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { trackStartingCardPublication } from '../src/core/starting-card-publication.js';
import { openCodexAppDetails } from '../src/im/lark/cot-message.js';
import { sessionExecutionActivity } from '../src/core/session-execution-activity.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { foldToolProgressUpdates } from '../src/services/task-progress-activity.js';
import type { WorkflowNodeSessionMarker } from '../src/types.js';

describe('cli_install_changed', () => {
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

  function makeDs(worker: any, status: 'idle' | 'working'): DaemonSession {
    return {
      session: {
        sessionId: 'sid-install', rootMessageId: 'om_root', chatId: 'oc_chat', title: 'Upgrade',
        status: 'active', createdAt: new Date('2026-10-20T06:00:00.000Z').toISOString(), chatType: 'group',
        cliId: 'pi', workingDir: '/repo', cliSessionId: 'native-known',
      },
      worker, workerPort: 9999, workerToken: 'tok', larkAppId: 'app_test', chatId: 'oc_chat', chatType: 'group',
      scope: 'thread', spawnedAt: 1, cliVersion: '1.1.0', lastMessageAt: 2, hasHistory: true, workingDir: '/repo',
      displayMode: 'hidden', lastScreenContent: '', lastScreenStatus: status,
      initConfig: { backendType: 'tmux' },
    } as unknown as DaemonSession;
  }

  const REPORT = { type: 'cli_install_changed', runningVersion: '1.1.0', installedVersion: '1.3.0' };
  const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

  let sessionReply: ReturnType<typeof vi.fn>;
  let ownerDiagnostic: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    __testOnly_setSuspendBackingVerifier(() => true);
    sessionReply = vi.fn(async () => 'om_notice');
    ownerDiagnostic = vi.fn();
    initWorkerPool({ sessionReply, onOwnerDiagnostic: ownerDiagnostic, getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn() } as any);
  });

  afterEach(() => __testOnly_setSuspendBackingVerifier());

  it('suspends an idle session and reports the install change to its owner', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs(worker, 'idle');
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', REPORT);
    await flush();

    expect(worker.send).toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.worker).toBe(null);
    expect(ds.session.suspendedColdResume).toBe(true);
    expect(ds.pendingSuspendReason).toBeUndefined();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ownerDiagnostic).toHaveBeenCalledWith(ds, expect.objectContaining({
      kind: 'cli_install_changed', runningVersion: '1.1.0', installedVersion: '1.3.0',
    }));
  });

  it('waits for the running turn: the suspend is queued for this generation, not done', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs(worker, 'working');
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', REPORT);
    await flush();

    expect(worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.worker).toBe(worker);
    expect(ds.pendingSuspendReason).toBe('cli_install_changed');
    expect(ds.pendingSuspendGeneration).toBe(ds.workerGeneration);
  });

  it('leaves a manual suspend already queued for this generation in charge', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs(worker, 'working');
    __testOnly_setupWorkerHandlers(ds, worker);
    ds.pendingSuspendReason = 'manual_suspend';
    ds.pendingSuspendGeneration = ds.workerGeneration;

    worker.emit('message', REPORT);
    await flush();

    expect(ds.pendingSuspendReason).toBe('manual_suspend');
  });

  it('ignores a report from a worker that was already replaced', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs(worker, 'idle');
    __testOnly_setupWorkerHandlers(ds, worker);
    const replacement = makeFakeWorker();
    ds.worker = replacement;

    worker.emit('message', REPORT);
    await flush();

    expect(replacement.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(ds.pendingSuspendReason).toBeUndefined();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ownerDiagnostic).not.toHaveBeenCalled();
  });
});

describe("a main-topic handoff turn with a person's message folded in (worker IPC seam)", () => {
  const SECRET = 'host-binding-secret';
  const NONCE = 'wfh_aaaaaaaaaaaaaaaaaaaaaaaa';
  const H = 'om_handoff';

  async function world(initialStatus: string | undefined = 'working') {
    const dataDir = join(mkdtempSync(join(tmpdir(), 'wp-main-topic-')), 'data');
    mkdirSync(dataDir, { recursive: true });
    await recordWorkflowHandoffBinding(dataDir, SECRET, createWorkflowHandoffBinding(SECRET, {
      nonce: NONCE, publishRoot: 'om_root', targetLarkAppId: 'app_test', targetChatId: 'oc_chat', sourceLarkAppId: 'cli_main',
      workflow: { runId: 'r', nodeId: 'n', attemptId: 'n/attempts/001', revision: 1 }, placement: 'main',
    }));
    const worker = Object.assign(new EventEmitter(), {
      killed: false, send: vi.fn(), kill: vi.fn(), pid: 4242,
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    const marker: WorkflowNodeSessionMarker = {
      runId: 'r', nodeId: 'n', attemptId: 'n/attempts/001', handoffMessageId: H, nonce: NONCE,
      publishRoot: 'om_root', orchestratorAppId: 'cli_main', registeredAt: new Date().toISOString(), placement: 'main',
    };
    const ds = {
      session: { sessionId: 'sid-main-topic', rootMessageId: 'om_root', chatId: 'oc_chat', status: 'active',
        createdAt: new Date().toISOString(), chatType: 'group', cliId: 'claude-code', workingDir: '/repo', workflowNode: marker },
      worker, workerPort: 9999, workerToken: 'tok', larkAppId: 'app_test', chatId: 'oc_chat', chatType: 'group',
      scope: 'thread', spawnedAt: 1, lastMessageAt: 2, hasHistory: true, workingDir: '/repo',
      displayMode: 'hidden', lastScreenContent: '', lastScreenStatus: initialStatus, workerReady: true,
    } as unknown as DaemonSession;
    const interrupted: string[] = [];
    const deps = {
      selfLarkAppId: () => 'app_test', dataDir: () => dataDir, baseDir: () => dataDir,
      sendCard: async () => 'om_x', replyCard: async () => 'om_x', patchCard: async () => {},
      resolveBotInChat: async () => ({ ok: true, openId: 'ou_x' }), targetOpensTopicSessions: async () => 'yes',
      daemonPort: () => undefined, hostSecret: () => 's', bindingSecret: () => SECRET,
      postDaemon: async () => ({ status: 200, body: { ok: true } }), ensureGrant: async () => {},
      loadSessions: () => [], isProcessAlive: () => true, activeSessions: () => [ds], updateSession: () => {},
      getSessionWorkingDir: () => '/repo', findNodeSession: () => undefined,
      interruptTurn: (session: DaemonSession) => { interrupted.push(session.session.sessionId); return true; },
      proveBotSender: async () => true, deliverSelfTurn: async () => ({ sessionId: 'x' }), prepareTurnIdentity: async () => {},
      attachmentsDir: () => dataDir, loadRun: () => undefined, botWorkingDirConfig: () => ({}),
      daemonAppliesNodeWorkingDir: () => true, daemonReadsNodeProjectDir: () => true, drive: () => {}, botName: (id: string) => id, warn: () => {},
      handoffIdentity: { botTools: () => [], checkSelf: async () => ({ status: 'not_required' }) },
    } as unknown as WorkflowNodeDaemonDeps;
    const nodeDaemon = createWorkflowNodeDaemon(deps);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_notice'), getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn(),
      onWorkflowNodeTurnStarted: (session: DaemonSession, context: { turnId: string; startedAt: number }) => nodeDaemon.onTurnStarted(session, context),
      onWorkflowNodeTurnSettled: (session: DaemonSession, context: { turnId?: string; at: number }) => nodeDaemon.onTurnSettled(session, context),
      onWorkflowNodeInputCommitted: (session: DaemonSession, context: { turnId: string; committedAt: number }) => nodeDaemon.onInputCommitted(session, context),
    } as any);
    __testOnly_setupWorkerHandlers(ds, worker as any);
    const started = (turnId: string) => worker.emit('message', { type: 'turn_execution_started', turnId, startedAtMs: Date.now() });
    const screen = (status: string, turnId?: string) =>
      worker.emit('message', { type: 'screen_update', content: 'x', status, ...(turnId ? { turnId } : {}) });
    return { dataDir, ds, nodeDaemon, interrupted, started, screen };
  }

  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(join(dir, '..'), { recursive: true, force: true }); dir = undefined; });

  it('the stop interrupts the running CLI turn', async () => {
    const w = await world();
    dir = w.dataDir;
    w.started(H);
    expect(w.ds.session.workflowNode).toMatchObject({ handoffStartedAt: expect.any(String) });
    w.started('om_person_merged');
    await revokeWorkflowHandoff(w.dataDir, SECRET, NONCE, 'timeout', Date.now());
    w.nodeDaemon.stopRoute({ nonce: NONCE, sessionId: 'sid-main-topic', reason: 'timeout' });
    expect(w.interrupted).toEqual(['sid-main-topic']);
  });

  it('WP-a: the working → idle edge of the handoff turn settles it', async () => {
    const w = await world();
    dir = w.dataDir;
    w.started(H); w.screen('working', H); w.screen('idle', H);
    expect(w.ds.session.workflowNode).toMatchObject({ handoffSettledAt: expect.any(String) });
  });

  it("WP-c: an idle edge that names no turn (a respawned worker's envelope) settles it too — a later wake is not interrupted", async () => {
    const w = await world();
    dir = w.dataDir;
    w.started(H); w.screen('working'); w.screen('idle');
    expect(w.ds.session.workflowNode).toMatchObject({ handoffSettledAt: expect.any(String) });
    w.started('workflow-event:other:1');
    await revokeWorkflowHandoff(w.dataDir, SECRET, NONCE, 'timeout', Date.now());
    w.nodeDaemon.stopRoute({ nonce: NONCE, sessionId: 'sid-main-topic', reason: 'timeout' });
    expect(w.interrupted).toEqual([]);
  });

  it('WP-b: restored after a restart (no idle edge to see, another worker generation) — a later wake is not interrupted', async () => {
    const w = await world(undefined);
    dir = w.dataDir;
    w.ds.session.workflowNode = {
      ...w.ds.session.workflowNode!, handoffStartedAt: new Date().toISOString(),
      handoffWorkerGeneration: (w.ds.workerGeneration ?? 0) - 1,
    };
    expect(w.ds.session.workflowNode?.handoffSettledAt).toBeUndefined();
    w.started('workflow-event:other:1');
    await revokeWorkflowHandoff(w.dataDir, SECRET, NONCE, 'timeout', Date.now());
    w.nodeDaemon.stopRoute({ nonce: NONCE, sessionId: 'sid-main-topic', reason: 'timeout' });
    expect(w.interrupted).toEqual([]);
  });

  it("before the handoff turn started (only someone else's turn running), nothing is interrupted", async () => {
    const w = await world();
    dir = w.dataDir;
    w.started('om_person_ahead');
    await revokeWorkflowHandoff(w.dataDir, SECRET, NONCE, 'timeout', Date.now());
    w.nodeDaemon.stopRoute({ nonce: NONCE, sessionId: 'sid-main-topic', reason: 'timeout' });
    expect(w.interrupted).toEqual([]);
    w.started(H);
    expect(w.interrupted).toEqual(['sid-main-topic']);
  });
});

describe('CLI progress timer at actual worker IPC seam', () => {
  function setup(chatType = 'p2p', cliId = 'codex', explicit = false, human: boolean | undefined = false, extra: Partial<DaemonSession> = {}) {
    const worker = Object.assign(new EventEmitter(), {
      killed: false, send: vi.fn(), kill: vi.fn(), pid: 4242,
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    const ds = {
      session: { sessionId: 'sid-notice', rootMessageId: 'om_root', chatId: 'oc_chat', status: 'active',
        createdAt: new Date().toISOString(), chatType, cliId, workingDir: '/repo',
        turnReplyContexts: { om_turn: { target: { mode: 'thread', chatId: 'oc_chat', rootMessageId: 'om_original' },
          replyTargetSenderOpenId: 'ou_original', replyTargetSenderIsBot: human } } },
      worker, workerPort: 9999, workerToken: 'tok', larkAppId: 'app_test', chatId: 'oc_chat', chatType,
      scope: 'thread', spawnedAt: 1, lastMessageAt: 2, hasHistory: false, workingDir: '/repo',
      displayMode: 'hidden', lastScreenContent: '', lastScreenStatus: 'working',
      turnExplicitMentions: new Set(explicit ? ['om_turn'] : []),
    } as unknown as DaemonSession;
    Object.assign(ds, extra);
    const reply = vi.fn(async (_root, _content, _type, _app, _turn, opts) => { opts?.beforeWrite?.(); return 'om_notice'; });
    initWorkerPool({ sessionReply: reply, getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn() } as any);
    __testOnly_setupWorkerHandlers(ds, worker as any);
    const start = (turnId = 'om_turn') => worker.emit('message', { type: 'turn_execution_started', turnId, startedAtMs: Date.now() });
    return { ds, worker, reply, start };
  }

  // Step by the 15s poll cadence so async poll microtasks settle between ticks
  // on both Vitest and Bun (Bun's advanceTimersByTime runs ticks synchronously).
  async function advance(ms: number): Promise<void> {
    await Promise.resolve();
    let remaining = ms;
    while (remaining > 0) {
      const step = Math.min(15_000, remaining);
      remaining -= step;
      await vi.advanceTimersByTimeAsync(step);
      await Promise.resolve();
    }
  }

  beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); vi.clearAllMocks(); policy.enabled = true; policy.cliEnabled = true; asks.length = 0; });
  afterEach(() => { progressConfig.cotEnabled = true; vi.clearAllTimers(); vi.useRealTimers(); });

  it('projects a rejected steer on the matching live card without an extra chat reply', async () => {
    const { ds, worker, reply } = setup('p2p', 'codex-app', false, false, {
      streamCardReplyTargetKey: 'thread:om_original',
    });
    beginDelivery(ds, { type: 'message', turnId: 'om_next', content: 'raw prompt',
      codexAppDispatchId: 'd', codexAppSteerable: true }, 'thread:om_original', 'run tests');
    const emit = (event: object) => worker.emit('message', { turnId: 'om_next', ...event });
    emit({ type: 'type_ahead_queued', writeId: 'w' });
    emit({ type: 'type_ahead_delivered', writeId: 'w', delivery: { channel: 'adapter-write' } });
    await advance(1);
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ state: 'written', preview: 'run tests' }] });
    const steer = { type: 'steer_progress', dispatchId: 'd', appTurnId: 'native' };
    emit({ ...steer, phase: 'attempt' });
    emit({ ...steer, phase: 'fallback' });
    await advance(1);
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ state: 'fallback' }] });
    expect(reply).not.toHaveBeenCalled();
    ds.streamCardReplyTargetKey = 'thread:om_elsewhere';
    expect(JSON.stringify(streamCardLabel(ds) ?? {})).not.toContain('run tests');
  });

  it('projects Claude mid-turn absorption on the matching live card without an extra chat reply', async () => {
    const { ds, worker, reply } = setup('p2p', 'claude-code', false, false, {
      streamCardReplyTargetKey: 'thread:om_original',
    });
    beginDelivery(ds, { type: 'message', turnId: 'om_next', content: 'raw prompt' },
      'thread:om_original', 'run tests');
    const emit = (event: object) => worker.emit('message', { turnId: 'om_next', ...event });
    emit({ type: 'type_ahead_queued', writeId: 'w' });
    emit({ type: 'type_ahead_delivered', writeId: 'w', delivery: { channel: 'adapter-write' } });
    await advance(1);
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ state: 'written', preview: 'run tests' }] });
    emit({ type: 'native_input_consumed', proofKind: 'claude_transcript_user_record', absorbedIntoTurnId: 'om_turn' });
    await advance(1);
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ state: 'acceptedInTurn' }] });
    expect(reply).not.toHaveBeenCalled();
  });

  it('keeps delivery rows visible with background tasks', () => {
    const { ds } = setup('p2p', 'codex-app', false, false, {
      streamCardReplyTargetKey: 'thread:om_original', backgroundTaskCount: 1,
    });
    beginDelivery(ds, { type: 'message', turnId: 'om_next', content: 'raw prompt',
      codexAppDispatchId: 'd', codexAppSteerable: true }, 'thread:om_original', 'run tests');
    expect(streamCardLabel(ds)).toMatchObject({ backgroundTasks: 1, deliveries: [{ state: 'pending' }] });
  });

  it('accepts each display batch member with only the head chat acknowledgement', async () => {
    const { ds, worker, reply } = setup('p2p', 'codex-app', false, false, {
      streamCardReplyTargetKey: 'thread:om_original',
    });
    for (const turnId of ['om_B', 'om_C']) beginDelivery(ds, { type: 'message', turnId, content: 'raw prompt',
      codexAppDispatchId: `dispatch-${turnId}`, codexAppSteerable: true }, 'thread:om_original', turnId);
    const emit = (turnId: string, event: object) => worker.emit('message', { turnId, ...event });
    emit('om_B', { type: 'steer_progress', phase: 'attempt', dispatchId: 'dispatch-om_B', appTurnId: 'native' });
    emit('om_B', { type: 'steer_progress', phase: 'accepted', dispatchId: 'dispatch-om_B', appTurnId: 'native' });
    emit('om_C', { type: 'steer_progress', phase: 'attempt', dispatchId: 'dispatch-om_C', appTurnId: 'native' });
    emit('om_C', { type: 'steer_accepted', dispatchId: 'dispatch-om_C', appTurnId: 'native' });
    await advance(1);
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [
      { state: 'acceptedInTurn', preview: 'om_B' }, { state: 'acceptedInTurn', preview: 'om_C' },
    ] });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('rejects a stale-attempt physical write before touching the sidecar or card', async () => {
    const { ds, worker } = setup('p2p', 'codex-app', false, false, {
      streamCardReplyTargetKey: 'thread:om_original',
    });
    beginDelivery(ds, { type: 'message', turnId: 'om_next', content: 'p1', dispatchAttempt: 1,
      codexAppDispatchId: 'd1', codexAppSteerable: true }, 'thread:om_original');
    beginDelivery(ds, { type: 'message', turnId: 'om_next', content: 'p2', dispatchAttempt: 2,
      codexAppDispatchId: 'd2', codexAppSteerable: true }, 'thread:om_original');
    const emit = (event: object) => worker.emit('message', { turnId: 'om_next', ...event });
    // Attempt 1's delayed physical-write observations arrive after attempt 2 is admitted.
    emit({ type: 'type_ahead_queued', writeId: 'w1', dispatchAttempt: 1 });
    emit({ type: 'type_ahead_delivered', writeId: 'w1', delivery: { channel: 'adapter-write' }, dispatchAttempt: 1 });
    await advance(1);
    expect((ds as any).typeAheadWriteIdByTurnId?.get('om_next')).toBeUndefined();
    expect((ds as any).typeAheadDeliveryByTurnId?.get('om_next')).toBeUndefined();
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ state: 'pending' }] });
    // The current attempt's own write still projects.
    emit({ type: 'type_ahead_queued', writeId: 'w2', dispatchAttempt: 2 });
    emit({ type: 'type_ahead_delivered', writeId: 'w2', delivery: { channel: 'adapter-write' }, dispatchAttempt: 2 });
    await advance(1);
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ state: 'written' }] });
  });

  it('applies a dropped receipt only to the exact attempt', async () => {
    const { ds, worker } = setup('p2p', 'codex-app', false, false, {
      streamCardReplyTargetKey: 'thread:om_original',
    });
    beginDelivery(ds, { type: 'message', turnId: 'om_next', content: 'p1', dispatchAttempt: 1,
      codexAppDispatchId: 'd1', codexAppSteerable: true }, 'thread:om_original');
    beginDelivery(ds, { type: 'message', turnId: 'om_next', content: 'p2', dispatchAttempt: 2,
      codexAppDispatchId: 'd2', codexAppSteerable: true }, 'thread:om_original');
    const emit = (event: object) => worker.emit('message', { turnId: 'om_next', ...event });
    emit({ type: 'type_ahead_queued', writeId: 'w2', dispatchAttempt: 2 });
    emit({ type: 'type_ahead_delivered', writeId: 'w2', delivery: { channel: 'adapter-write' }, dispatchAttempt: 2 });
    await advance(1);
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ state: 'written' }] });

    emit({ type: 'type_ahead_turn_dropped', dispatchAttempt: 1 });
    await advance(1);
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ state: 'written' }] });
    expect((ds as any).typeAheadDeliveryByTurnId?.has('om_next')).toBe(true);
    emit({ type: 'type_ahead_turn_dropped', dispatchAttempt: 2 });
    await advance(1);
    expect(streamCardLabel(ds)).toMatchObject({ deliveries: [{ state: 'unknown' }] });
    expect((ds as any).typeAheadDeliveryByTurnId?.has('om_next') ?? false).toBe(false);
  });

  it.each(['codex', 'codex-app'])('uses one quiet window and two notifications for %s', async cliId => {
    policy.cliEnabled = cliId === 'codex';
    const h = setup('p2p', cliId);
    h.start();
    await advance(90_000);
    expect(h.reply).not.toHaveBeenCalled();
    expect(h.ds.session.cliProgressNotices?.[0]?.claimed).toBe(0);
    await advance(210_000);
    expect(h.reply).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.reply.mock.calls[0][1]).header.template).toBe('blue');
    await advance(600_000);
    expect(h.reply).toHaveBeenCalledTimes(2);
    expect(JSON.parse(h.reply.mock.calls[1][1]).header.template).toBe('orange');
    h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage: 'tool_returned' });
    await advance(15_000);
    expect(updateMessage).toHaveBeenCalledTimes(2);
    await advance(915_000);
    expect(h.reply).toHaveBeenCalledTimes(2);
  });

  it.each(['codex-app', 'codex', 'traex', 'claude-code', 'seed', 'relay', 'genius'] as const)('keeps %s activity within the active, visible attempt', cli => {
    const h = setup('p2p', cli, false, false, { currentTurnId: 'om_turn' });
    h.start();
    const snapshot = () => getDaemonStreamingCardUsageSnapshot(h.ds, cli);
    const emit = (stage: string, toolActivity?: string, dispatchAttempt?: number) =>
      h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage, toolActivity, dispatchAttempt });
    emit('tool_started', 'ci');
    expect(snapshot().toolActivity).toBe('ci');
    emit('tool_started', 'build', 42);
    expect(snapshot().toolActivity).toBe('ci');
    h.ds.session.hiddenThinkingTurns = ['om_turn'];
    expect(snapshot().toolActivity).toBeUndefined();
    h.ds.session.hiddenThinkingTurns = [];
    emit('tool_returned', 'ci');
    expect(snapshot().toolActivity).toBeUndefined();
    emit('tool_started', 'untrusted text');
    expect(snapshot().toolActivity).toBeUndefined();
    if (cli === 'traex' || cli === 'claude-code' || cli === 'seed' || cli === 'relay' || cli === 'genius') {
      h.worker.emit('message', { type: 'codex_commentary', turnId: 'om_turn', text: '已确认复现路径' });
      expect(snapshot().commentary).toEqual(['已确认复现路径']);
    }
  });

  function restoredApp(cardId?: string) {
    const entry = { dispatchId: 'd', state: 'prepared' as const, turnId: 'om_turn', dispatchAttempt: 2, content: 'never replay' };
    const h = setup('group', 'codex-app', true, false, { workerGeneration: 3, suppressRecoveryCard: true,
      streamCardId: cardId, streamCardNonce: 'nonce', streamingCardForced: true });
    h.ds.session.workerGeneration = h.ds.workerGeneration;
    h.ds.session.codexAppDispatchLedger = [entry];
    h.ds.initConfig = { codexAppRecoveredDispatches: [{ ...entry }] } as any;
    const emit = (msg: object) => h.worker.emit('message', { turnId: entry.turnId, dispatchAttempt: 2, ...msg });
    const bind = (over = {}) => emit({ type: 'codex_app_progress_binding', dispatchId: 'd', startedAtMs: 900_000, ...over });
    const note = (text: string) => emit({ type: 'codex_commentary', text });
    const snapshot = () => getDaemonStreamingCardUsageSnapshot(h.ds, 'codex-app');
    return { ...h, bind, note, emit, snapshot };
  }

  it('patches the existing App card after restart without input, duplicate notes or a new reminder', async () => {
    const h = restoredApp('om_surviving');
    h.bind();
    h.note('new progress');
    h.bind();
    h.note('new progress');
    await advance(5_000);
    expect(h.snapshot().commentary).toEqual(['new progress']);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(updateMessage).mock.calls[0])).toContain('om_surviving');
    expect(JSON.stringify(vi.mocked(buildStreamingCard).mock.calls.at(-1))).toContain('new progress');
    h.emit({ type: 'turn_progress', stage: 'tool_started', toolActivity: 'ci' });
    expect(h.snapshot().toolActivity).toBe('ci');
    expect(sessionExecutionActivity(h.ds)).toMatchObject({ elapsedSeconds: 105, phase: 'tool', progressAgeSeconds: 0 });
    await advance(915_000);
    expect(h.reply).not.toHaveBeenCalled();
    expect(h.worker.send).not.toHaveBeenCalled();
    expect(h.ds.replyExecutionStarts?.size ?? 0).toBe(0);
    expect(h.ds.suppressRecoveryCard).toBe(true);
  });

  it('repaints only the surviving App card on bounded quiet ticks', async () => {
    const h = restoredApp('om_surviving');
    const sessions = new Map([['session', h.ds]]);
    h.bind();
    h.note('new progress');
    await advance(60_000);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(refreshElapsedCards(sessions)).toBe(1);
    await advance(500);
    expect(updateMessage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(updateMessage).mock.calls[1][1]).toBe('om_surviving');
    expect(JSON.stringify(vi.mocked(buildStreamingCard).mock.calls.at(-1))).toContain('"elapsedSeconds":160');
    expect(refreshElapsedCards(sessions)).toBe(0);
    h.ds.session.codexAppDispatchLedger = [];
    await advance(60_000);
    expect(refreshElapsedCards(sessions)).toBe(0);
    expect(h.reply).not.toHaveBeenCalled();
  });

  it('does not periodically repaint an unchanged old-runner card without a start clock', async () => {
    const h = restoredApp('om_surviving');
    h.bind({ startedAtMs: undefined });
    h.note('still alive');
    await advance(50);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    const before = JSON.stringify(vi.mocked(buildStreamingCard).mock.calls.at(-1));
    const sessions = new Map([['session', h.ds]]);
    expect(refreshElapsedCards(sessions, Date.now() + 30_000)).toBe(0);
    expect(refreshElapsedCards(sessions, Date.now() + 60_000)).toBe(0);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(buildStreamingCard).mock.calls.at(-1))).toBe(before);
    expect(h.reply).not.toHaveBeenCalled();
  });

  it('keeps silent recovery silent when there is no surviving App card or start timestamp', async () => {
    const h = restoredApp();
    h.bind({ startedAtMs: undefined });
    h.note('still alive');
    await advance(60_000);
    expect(h.snapshot().commentary).toEqual(['still alive']);
    expect(sessionExecutionActivity(h.ds)?.elapsedSeconds).toBeUndefined();
    expect(h.reply).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it.each(['attempt', 'receipt', 'terminal', 'replaced', 'closed', 'successor', 'hidden', 'generation', 'settled'])(
    'drops App progress outside its recovered reservation (%s)', async reason => {
      const h = restoredApp('om_surviving');
      if (reason === 'receipt') h.ds.initConfig!.codexAppRecoveredDispatches = [];
      h.bind(reason === 'attempt' ? { dispatchAttempt: 3 } : {});
      if (reason === 'terminal') h.ds.replyExecutionTerminals = new Map([[JSON.stringify([h.ds.workerGeneration, 'om_turn', 2]), Date.now()]]);
      if (reason === 'replaced') h.ds.streamCardId = 'om_replacement';
      if (reason === 'closed') h.ds.session.status = 'closed';
      if (reason === 'successor') h.ds.currentTurnId = 'om_new';
      if (reason === 'hidden') h.ds.session.hiddenThinkingTurns = ['om_turn'];
      if (reason === 'generation') h.ds.workerGeneration = h.ds.workerGeneration! + 1;
      if (reason === 'settled') h.ds.session.codexAppDispatchLedger = [];
      h.note('stale');
      await advance(5000);
      expect(h.snapshot().commentary).toBeUndefined();
      expect(updateMessage).not.toHaveBeenCalled();
      expect(h.reply).not.toHaveBeenCalled();
    });

  it.each(['settled', 'terminal', 'hidden', 'off', 'active'])('rechecks recovered App progress on PATCH retry (%s)', async mode => {
    const h = restoredApp('om_surviving');
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    const writes: string[] = [];
    try {
      vi.mocked(updateMessage).mockImplementationOnce(async (_app, _id, _body, opts) => {
        opts?.beforeWrite?.();
        throw { status: 429 };
      }).mockImplementation(async (_app, id, _body, opts) => {
        opts?.beforeWrite?.();
        writes.push(id);
      });
      h.bind();
      h.note('new progress');
      await advance(50);
      expect(updateMessage).toHaveBeenCalledTimes(1);
      if (mode === 'settled') h.ds.session.codexAppDispatchLedger = [];
      if (mode === 'terminal') h.ds.replyExecutionTerminals = new Map([[JSON.stringify([h.ds.workerGeneration, 'om_turn', 2]), Date.now()]]);
      if (mode === 'off') progressConfig.cotEnabled = false;
      if (mode === 'hidden') h.ds.session.hiddenThinkingTurns = ['om_turn'];
      await advance(61_000);
      expect(writes).toEqual(mode === 'active' ? ['om_surviving'] : []);
      expect(h.reply).not.toHaveBeenCalled();
    } finally {
      setActiveSessionsRegistry(undefined);
      vi.mocked(updateMessage).mockImplementation(async () => {});
    }
  });

  it('tracks structured tool details and bounded recent actions across tool and thinking phases', () => {
    const h = setup('p2p', 'claude-code', false, false, { currentTurnId: 'om_turn' });
    h.start();
    const snapshot = () => getDaemonStreamingCardUsageSnapshot(h.ds, 'claude-code');
    const emit = (msg: Record<string, unknown>) => h.worker.emit('message', { turnId: 'om_turn', ...msg });

    emit({ type: 'turn_progress', stage: 'tool_started', toolActivity: 'edit',
      tools: [{ id: 't1', state: 'started', activity: 'edit', detail: 'session-rewind.ts' }] });
    expect(snapshot()).toMatchObject({
      toolActivity: 'edit', toolDetail: 'session-rewind.ts', activityStage: 'tool_started',
      recentTools: [{ id: 't1', activity: 'edit', detail: 'session-rewind.ts', state: 'running' }],
    });

    emit({ type: 'turn_progress', stage: 'tool_returned', tools: [{ id: 't1', state: 'returned' }] });
    expect(snapshot().toolActivity).toBeUndefined();
    expect(snapshot().toolDetail).toBeUndefined();
    expect(snapshot()).toMatchObject({
      activityStage: 'tool_returned',
      recentTools: [{ id: 't1', activity: 'edit', detail: 'session-rewind.ts', state: 'done' }],
    });

    emit({ type: 'turn_progress', stage: 'tool_started', toolActivity: 'test',
      tools: [{ id: 't2', state: 'started', activity: 'test', detail: 'recall-rewind.test.ts' }] });
    emit({ type: 'turn_progress', stage: 'tool_returned', tools: [{ id: 't2', state: 'returned', failed: true }] });
    emit({ type: 'turn_progress', stage: 'model_output' });
    expect(snapshot().toolActivity).toBeUndefined();
    expect(snapshot()).toMatchObject({
      activityStage: 'model_output',
      recentTools: [
        { activity: 'edit', detail: 'session-rewind.ts', state: 'done' },
        { activity: 'test', detail: 'recall-rewind.test.ts', state: 'failed' },
      ],
    });

    // A returned id with no matching start must not settle a different running tool.
    emit({ type: 'turn_progress', stage: 'tool_started', toolActivity: 'read',
      tools: [{ id: 't3', state: 'started', activity: 'read', detail: 'worker-pool.ts' }] });
    emit({ type: 'turn_progress', stage: 'tool_returned', tools: [{ id: 'unknown', state: 'returned' }] });
    expect(snapshot().recentTools?.at(-1)).toMatchObject({ id: 't3', state: 'running' });

    for (let i = 0; i < 6; i++) {
      emit({ type: 'turn_progress', stage: 'tool_started',
        tools: [{ id: `x${i}`, state: 'started', activity: 'read', detail: `f${i}.ts\n${'x'.repeat(200)}` }] });
    }
    expect(snapshot().recentTools).toHaveLength(4);
    expect(snapshot().recentTools!.at(-1)).toMatchObject({ id: 'x5', activity: 'read', state: 'running' });
    expect(snapshot().recentTools!.at(-1)!.detail!.length).toBeLessThanOrEqual(60);
    expect(snapshot().recentTools!.at(-1)!.detail).not.toContain('\n');
  });

  it('ignores a replayed start for a settled tool fact', () => {
    const h = setup('p2p', 'claude-code', false, false, { currentTurnId: 'om_turn' });
    h.start();
    const snapshot = () => getDaemonStreamingCardUsageSnapshot(h.ds, 'claude-code');
    const emit = (msg: Record<string, unknown>) => h.worker.emit('message', { turnId: 'om_turn', ...msg });

    emit({ type: 'turn_progress', stage: 'tool_started', toolActivity: 'read',
      tools: [{ id: 't1', state: 'started', activity: 'read', detail: 'worker-pool.ts' }] });
    emit({ type: 'turn_progress', stage: 'tool_returned', tools: [{ id: 't1', state: 'returned' }] });
    emit({ type: 'turn_progress', stage: 'tool_started', toolActivity: 'read',
      tools: [{ id: 't1', state: 'started', activity: 'read', detail: 'worker-pool.ts' }] });
    expect(snapshot().toolActivity).toBeUndefined();
    expect(snapshot().toolActivityId).toBeUndefined();
    expect(snapshot().toolDetail).toBeUndefined();
    expect(snapshot().recentTools).toEqual([
      { id: 't1', activity: 'read', detail: 'worker-pool.ts', state: 'done' },
    ]);
  });

  it('does not revive a returned call when the batch ends with an unclassified start', () => {
    const h = setup('p2p', 'claude-code', false, false, { currentTurnId: 'om_turn' });
    h.start();
    const snapshot = () => getDaemonStreamingCardUsageSnapshot(h.ds, 'claude-code');
    const emit = (msg: Record<string, unknown>) => h.worker.emit('message', { turnId: 'om_turn', ...msg });

    emit({ type: 'turn_progress', stage: 'tool_started',
      tools: [
        { id: 't1', state: 'started', activity: 'read', detail: 'worker-pool.ts' },
        { id: 't1', state: 'returned' },
      ] });
    expect(snapshot().toolActivity).toBeUndefined();
    expect(snapshot().toolActivityId).toBeUndefined();
    expect(snapshot().toolDetail).toBeUndefined();
    expect(snapshot().recentTools).toEqual([
      { id: 't1', activity: 'read', detail: 'worker-pool.ts', state: 'done' },
    ]);
  });

  it('keeps a still-running parallel call as current after a sibling returns', () => {
    const h = setup('p2p', 'claude-code', false, false, { currentTurnId: 'om_turn' });
    h.start();
    const snapshot = () => getDaemonStreamingCardUsageSnapshot(h.ds, 'claude-code');
    const emit = (msg: Record<string, unknown>) => h.worker.emit('message', { turnId: 'om_turn', ...msg });

    emit({ type: 'turn_progress', stage: 'tool_returned',
      tools: [
        { id: 'a', state: 'started', activity: 'read', detail: 'a.ts' },
        { id: 'b', state: 'started', activity: 'test', detail: 'b.test.ts' },
        { id: 'a', state: 'returned' },
      ] });
    expect(snapshot()).toMatchObject({
      toolActivity: 'test', toolActivityId: 'b', toolDetail: 'b.test.ts', activityStage: 'tool_returned',
      recentTools: [
        { id: 'a', activity: 'read', detail: 'a.ts', state: 'done' },
        { id: 'b', activity: 'test', detail: 'b.test.ts', state: 'running' },
      ],
    });

    emit({ type: 'turn_progress', stage: 'tool_returned', tools: [{ id: 'b', state: 'returned' }] });
    expect(snapshot().toolActivity).toBeUndefined();
    expect(snapshot().recentTools?.every(fact => fact.state !== 'running')).toBe(true);
  });

  it('settles a running fact when a trimmed lagged batch keeps its returned update', () => {
    const h = setup('p2p', 'claude-code', false, false, { currentTurnId: 'om_turn' });
    h.start();
    const snapshot = () => getDaemonStreamingCardUsageSnapshot(h.ds, 'claude-code');
    const emit = (msg: Record<string, unknown>) => h.worker.emit('message', { turnId: 'om_turn', ...msg });

    emit({ type: 'turn_progress', stage: 'tool_started', tools: [
      { id: 'x', state: 'started', activity: 'read', detail: 'x.ts' },
      { id: 'y', state: 'started', activity: 'test', detail: 'y.test.ts' },
    ] });
    const tools = foldToolProgressUpdates([
      { id: 'x', state: 'returned' },
      ...Array.from({ length: 24 }, (_, i) => ({ id: `orphan-${i}`, state: 'returned' as const })),
    ], new Set(['x', 'y']));
    emit({ type: 'turn_progress', stage: 'tool_returned', tools });
    expect(snapshot().recentTools).toContainEqual({ id: 'x', activity: 'read', detail: 'x.ts', state: 'done' });
    expect(snapshot().toolActivityId).toBe('y');
    expect(snapshot().recentTools?.find(fact => fact.id === 'y')?.state).toBe('running');
  });

  it('projects the latest reasoning heading from the CoT channel while thinking', () => {
    const h = setup('p2p', 'claude-code', false, false, { currentTurnId: 'om_turn' });
    h.start();
    const snapshot = () => getDaemonStreamingCardUsageSnapshot(h.ds, 'claude-code');
    const emit = (msg: Record<string, unknown>) => h.worker.emit('message', { turnId: 'om_turn', ...msg });

    emit({ type: 'turn_progress', stage: 'model_output' });
    expect(snapshot().thought).toBeUndefined();

    emit({ type: 'thinking_update', entries: [{ kind: 'thinking', text: '先看代码\n**Checking tests**: running suite' }],
      heading: 'Checking tests: running suite' });
    expect(snapshot()).toMatchObject({ thought: 'Checking tests: running suite', activityStage: 'model_output' });

    // A follow-up update without a heading keeps the previous reasoning line.
    emit({ type: 'thinking_update', entries: [{ kind: 'tool_call', id: 't', name: 'Read', args: '{}' }] });
    expect(snapshot().thought).toBe('Checking tests: running suite');

    // A new heading replaces it; untrusted text is bounded and flattened.
    emit({ type: 'thinking_update', entries: [], heading: `new thought\n${'x'.repeat(200)}` });
    expect(snapshot().thought!.length).toBeLessThanOrEqual(80);
    expect(snapshot().thought).not.toContain('\n');

    // Another turn's update is never attributed to the displayed turn.
    emit({ type: 'thinking_update', turnId: 'om_other', entries: [], heading: 'other turn' });
    expect(snapshot().thought).toBeUndefined();
    emit({ type: 'thinking_update', entries: [], heading: 'new thought again' });
    expect(snapshot().thought).toBe('new thought again');

    // The bot's thinking-visibility switch hides it from the card snapshot.
    (progressConfig as Record<string, unknown>).cotShowThinking = false;
    try {
      expect(snapshot().thought).toBeUndefined();
    } finally {
      delete (progressConfig as Record<string, unknown>).cotShowThinking;
    }
    expect(snapshot().thought).toBe('new thought again');
  });

  it('projects rich live activity from the CoT channel and scopes it to the live attempt', () => {
    const h = setup('p2p', 'claude-code', false, false, { currentTurnId: 'om_turn' });
    h.start();
    const snapshot = () => getDaemonStreamingCardUsageSnapshot(h.ds, 'claude-code');
    const emit = (msg: Record<string, unknown>) => h.worker.emit('message', { turnId: 'om_turn', ...msg });

    emit({ type: 'thinking_update', entries: [], liveActivity: {
      current: { id: 't1', activity: 'command', detail: 'gh pr checks 7116', state: 'running', hint: 'ignored' },
      recent: [{ id: 't0', activity: 'read', detail: 'worker-pool.ts', state: 'done' }],
      counts: { read: 2, command: 1 }, thoughts: 3,
    } });
    expect(snapshot().liveActivity).toEqual({
      current: { id: 't1', activity: 'command', detail: 'gh pr checks 7116', state: 'running' },
      recent: [{ id: 't0', activity: 'read', detail: 'worker-pool.ts', state: 'done' }],
      counts: { read: 2, command: 1 },
      thoughts: 3,
    });

    // Another attempt's update replaces the cached slot and is never
    // attributed to the displayed attempt.
    emit({ type: 'thinking_update', dispatchAttempt: 9, entries: [], liveActivity: {
      recent: [], counts: { edit: 5 }, thoughts: 0,
    } });
    expect(snapshot().liveActivity).toBeUndefined();

    // Malformed/unknown categories are dropped at the trust boundary; when
    // nothing valid survives the snapshot disappears instead of going stale.
    emit({ type: 'thinking_update', entries: [], liveActivity: {
      current: { activity: 'untrusted', state: 'running' }, recent: [{ activity: 'read', state: 'running' }],
      counts: { bogus: 1 }, thoughts: 0,
    } });
    expect(snapshot().liveActivity).toBeUndefined();

    emit({ type: 'thinking_update', entries: [], liveActivity: {
      current: { id: 't2', activity: 'test', detail: 'recall-rewind.test.ts', state: 'running' },
      recent: [], counts: { test: 1 }, thoughts: 0,
    } });
    // A later update for a different turn never revives the old snapshot.
    emit({ type: 'thinking_update', turnId: 'om_other', entries: [], liveActivity: {
      recent: [], counts: { edit: 9 }, thoughts: 0,
    } });
    expect(snapshot().liveActivity).toBeUndefined();
    emit({ type: 'thinking_update', entries: [], liveActivity: {
      current: { id: 't2', activity: 'test', detail: 'recall-rewind.test.ts', state: 'running' },
      recent: [], counts: { test: 1 }, thoughts: 0,
    } });
    expect(snapshot().liveActivity?.current?.detail).toBe('recall-rewind.test.ts');

    // The bot's thinking-visibility switch hides reasoning headings only; tool
    // activity stays visible on the card.
    (progressConfig as Record<string, unknown>).cotShowThinking = false;
    try {
      expect(snapshot().liveActivity?.current?.id).toBe('t2');
    } finally {
      delete (progressConfig as Record<string, unknown>).cotShowThinking;
    }
  });

  it('repaints the live card only when the CoT channel reports a changed activity snapshot', async () => {
    const turnId = 'om_live_activity';
    const h = setup('p2p', 'claude-code', false, false, {
      currentTurnId: turnId, streamCardNonce: 'nonce', streamCardId: 'om_card', workerReady: true,
    });
    h.start(turnId);
    vi.mocked(buildStreamingCard).mockClear();
    const emit = (msg: Record<string, unknown>) => h.worker.emit('message', { turnId, ...msg });
    const entries = [{ kind: 'thinking', text: 'checking ci' }];
    const liveActivity = {
      current: { id: 'call-1', activity: 'ci', detail: 'gh pr checks 7116', state: 'running' },
      recent: [{ id: 'call-0', activity: 'test', detail: 'a.test.ts', state: 'failed', hint: '1 failed | 2 passed (3)' }],
      counts: { test: 1, ci: 1 }, thoughts: 2,
    };
    emit({ type: 'turn_progress', stage: 'tool_started', toolActivity: 'ci', toolDetail: '#7116',
      tools: [{ id: 'call-1', state: 'started', activity: 'ci', detail: '#7116' }] });
    await advance(1_000);
    const before = vi.mocked(buildStreamingCard).mock.calls.length;

    emit({ type: 'thinking_update', entries, liveActivity });
    await advance(1_000);
    expect(vi.mocked(buildStreamingCard).mock.calls.length).toBeGreaterThan(before);
    const usage = vi.mocked(buildStreamingCard).mock.calls.at(-1)![16] as any;
    expect(usage.liveActivity).toEqual(liveActivity);

    // The same snapshot again is not a state change and must not repaint.
    const settled = vi.mocked(buildStreamingCard).mock.calls.length;
    emit({ type: 'thinking_update', entries, liveActivity });
    await advance(1_000);
    expect(vi.mocked(buildStreamingCard).mock.calls.length).toBe(settled);
  });

  it('never creates a missing execution card on a quiet App screen frame', async () => {
    const h = setup('p2p', 'codex-app', false, false, { streamingCardForced: true, streamCardPending: true,
      streamCardPendingTurnId: 'om_turn', currentTurnId: 'om_turn' });
    h.start();
    h.worker.emit('message', { type: 'screen_update', status: 'stalled', content: '', turnId: 'om_turn' });
    await advance(90_000);
    expect(h.ds.lastScreenStatus).toBe('stalled');
    expect(h.ds.streamCardId).toBeUndefined();
    expect(h.reply).not.toHaveBeenCalled();
  });

  it.each(['codex-app', 'codex'])('shows the latest public %s progress on both reminders, never on recovery', async cliId => {
    const h = setup('p2p', cliId, false, false, { currentTurnId: 'om_turn' });
    h.start();
    expect(notePublicCommentary(h.ds, 'om_turn', undefined, '已确认复现路径')).toBe(true);
    expect(notePublicCommentary(h.ds, 'om_turn', undefined, '正在跑回归测试')).toBe(true);
    await advance(900_000);
    expect(h.reply).toHaveBeenCalledTimes(2);
    for (const call of h.reply.mock.calls) {
      const text = JSON.parse(call[1]).body.elements.find((e: any) => e.tag === 'div')?.text;
      expect(text?.tag).toBe('plain_text');
      expect(text?.content).toBe('正在跑回归测试');
    }
    h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage: 'model_output' });
    await advance(15_000);
    expect(updateMessage).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(updateMessage).mock.calls)).not.toContain('正在跑回归测试');
    expect(JSON.stringify(h.ds.session.cliProgressNotices)).not.toContain('正在跑回归测试');
  });

  it.each([['codex-app', false], ['codex', false], ['codex-app', true], ['codex', true]] as const)(
    'reads a fresh %s rollout plan at each threshold only in its original chat (moved=%s)', async (cliId, moved) => {
    const home = mkdtempSync(join(tmpdir(), 'notice-rollout-'));
    const prior = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      const h = setup('p2p', cliId, false, false, { currentTurnId: 'om_turn' });
      const id = h.ds.session.cliSessionId = 'summary-' + cliId;
      const dir = join(home, 'sessions', '2026', '10', '01');
      mkdirSync(dir, { recursive: true });
      const publish = (step: string) => appendFileSync(join(dir, `rollout-2026-10-01T12-00-00-${id}.jsonl`),
        JSON.stringify({ timestamp: new Date(Date.now()).toISOString(), type: 'response_item', payload: {
          type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ plan: [
            { step: 'confirmed bug', status: 'completed' }, { step, status: 'in_progress' },
            { step: 'submit PR', status: 'pending' },
          ] }),
        } }) + '\n');
      h.start();
      if (!moved) expect(notePublicCommentary(h.ds, 'om_turn', undefined, 'fallback-only')).toBe(true);
      else h.ds.chatId = 'oc_different';
      publish('testing on CLI');
      await advance(300_000);
      publish('validating cards');
      await advance(600_000);
      expect(h.reply).toHaveBeenCalledTimes(2);
      if (moved) {
        expect(JSON.stringify(h.reply.mock.calls)).not.toContain('confirmed bug');
        return;
      }
      expect(h.reply.mock.calls[0][1]).toMatch(/1\/3.*confirmed bug.*testing on CLI.*submit PR/);
      expect(h.reply.mock.calls[1][1]).toContain('validating cards');
      expect(h.reply.mock.calls[1][1]).not.toContain('testing on CLI');
      expect(JSON.stringify(h.reply.mock.calls)).not.toContain('fallback-only');
    } finally {
      if (prior === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prior;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(['published', 'publishing', 'other thread', 'unknown patch'])('only summarizes a %s unified reply if delivered to this turn', async state => {
    const card = {
      mode: 'unified', messageId: 'om_reply', phase: 'waiting', rootId: 'om_root', chatId: 'oc_chat',
      progress: ['reply milestone'], publishPending: state === 'publishing',
      pendingPatch: state === 'unknown patch' ? { content: 'pending' } : undefined,
      deliveredTarget: { mode: 'thread', rootMessageId: state === 'other thread' ? 'om_wrong' : 'om_original' },
    } as TurnReplyCardRecord;
    const read = vi.spyOn(TurnReplyCardStore.prototype, 'read').mockReturnValue(card);
    try {
      const h = setup('p2p', 'codex', false, false, { currentTurnId: 'om_turn' });
      h.start();
      await advance(300_000);
      expect(h.reply).toHaveBeenCalledTimes(1);
      expect(h.reply.mock.calls[0][1].includes('reply milestone')).toBe(state === 'published');
    } finally { read.mockRestore(); }
  });

  it.each(['hidden', 'disabled', 'superseded', 'other chat'])('does not quote %s commentary in a later reminder', async reason => {
    const h = setup('p2p', 'codex-app', false, false, { currentTurnId: 'om_turn' });
    h.start();
    expect(notePublicCommentary(h.ds, 'om_turn', undefined, 'secret milestone')).toBe(true);
    if (reason === 'hidden') h.ds.session.hiddenThinkingTurns = ['om_turn'];
    if (reason === 'disabled') progressConfig.taskProgressInCard = false;
    if (reason === 'superseded') h.ds.currentTurnId = 'om_next';
    if (reason === 'other chat') h.ds.chatId = 'oc_elsewhere';
    try {
      await advance(300_000);
      expect(JSON.stringify(h.reply.mock.calls)).not.toContain('secret milestone');
    } finally { progressConfig.taskProgressInCard = true; }
  });

  it('counts signed App activity without inventing a new tool or model stage', async () => {
    const h = setup('p2p', 'codex-app');
    h.start();
    h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage: 'tool_started' });
    await advance(285_000);
    h.worker.emit('message', { type: 'codex_app_activity', turnId: 'om_turn', event: 'progress' });
    await advance(15_000);
    expect(h.reply).not.toHaveBeenCalled();
    expect(h.ds.session.cliProgressNotices?.[0]).toMatchObject({ progressAt: Date.now() - 15_000, stage: 'tool_started' });
    await advance(285_000);
    expect(h.reply).toHaveBeenCalledTimes(1);
  });

  it('alerts on a confirmed CLI crash without waiting for the silence timer', async () => {
    const h = setup();
    h.start();
    h.worker.emit('message', { type: 'claude_exit', turnId: 'om_turn', code: 42, signal: null });
    await advance(1);
    expect(h.reply).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.reply.mock.calls[0][1]).header.template).toBe('red');
  });

  it('alerts only the affected App attempt on control loss and updates its card after reconnection', async () => {
    const h = setup('p2p', 'codex-app');
    h.start();
    const lost = { type: 'codex_app_activity', event: 'disconnected', turnId: 'om_turn' };
    h.worker.emit('message', { ...lost, dispatchAttempt: 4 });
    await advance(15_000);
    expect(h.reply).not.toHaveBeenCalled();
    h.worker.emit('message', lost);
    h.worker.emit('message', lost);
    await advance(15_000);
    expect(h.reply).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.reply.mock.calls[0][1]).header.template).toBe('red');
    h.worker.emit('message', { ...lost, event: 'reconnected' });
    await advance(15_000);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(h.reply).toHaveBeenCalledTimes(1);
    h.worker.emit('message', lost);
    await advance(1);
    expect(updateMessage).toHaveBeenCalledTimes(2);
    expect(JSON.parse(vi.mocked(updateMessage).mock.calls[1][2]).header.template).toBe('red');
    expect(h.reply).toHaveBeenCalledTimes(1);
  });

  it.each(['codex', 'onlyloops'])('starts monitoring a %s turn opted in after startup', async cliId => {
    policy.cliEnabled = false;
    const h = setup('p2p', cliId);
    policy.cliEnabled = true;
    h.start();
    await advance(300_000);
    expect(h.reply).toHaveBeenCalledOnce();
  });

  it('keeps the timer available for new App turns when unmuted after worker startup', async () => {
    policy.enabled = false;
    const h = setup('p2p', 'codex-app');
    policy.enabled = true;
    h.start();
    await advance(300_000);
    expect(h.reply).toHaveBeenCalledOnce();
  });

  it('unclaims a known pre-transport abort on live mute while retaining ownership', async () => {
    const h = setup('p2p', 'codex-app'); h.start();
    h.reply.mockImplementationOnce(async (_root, _content, _type, _app, _turn, opts) => {
      policy.enabled = false;
      opts?.beforeWrite?.();
      return 'unreachable';
    });
    await advance(300_000);
    expect(h.ds.session.cliProgressNotices![0].deliveryPending).toBe(false);
    policy.enabled = true;
    await advance(15_000);
    expect(h.ds.session.cliProgressNotices![0].messages).toEqual(['om_notice']);
  });

  it('daemon timer alone delivers to the frozen turn and original sender, then patches on progress', async () => {
    const h = setup(); h.start();
    h.ds.session.quoteTargetSenderOpenId = 'ou_later';
    await advance(300_000);
    expect(h.reply).toHaveBeenCalledTimes(1);
    const args = h.reply.mock.calls[0];
    expect(args[1]).toContain('ou_original'); expect(args[1]).not.toContain('ou_later');
    expect(args[4]).toBe('om_turn'); expect(args[5].replyTarget.rootMessageId).toBe('om_original');
    expect(args[5].suppressHook).toBe(true);
    h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage: 'tool_returned' });
    await advance(15_000);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateMessage).mock.calls[0][2]).not.toContain('<at');
    expect(h.reply).toHaveBeenCalledTimes(1);
  });

  it('routes Codex App activity into its current status card without auto-posting the native stream', async () => {
    progressConfig.cotEnabled = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'nonce', streamCardId: 'om_card', workerReady: true,
    });
    h.start();
    vi.mocked(getBotClient).mockClear();
    vi.mocked(buildStreamingCard).mockClear();
    const emit = (n: number) => h.worker.emit('message', {
      type: 'thinking_update', turnId: 'om_turn', sessionId: h.ds.session.sessionId,
      entries: Array.from({ length: n }, (_, i) => ({ kind: 'tool_call', id: String(i), name: 'shell', args: 'private' })),
    });
    emit(1);
    const button = detailsSnapshot(h.ds, 'codex-app').executionDetails;
    expect(button?.count).toBe(1);
    expect(buildStreamingCard).toHaveBeenCalled();
    emit(2);
    expect(detailsSnapshot(h.ds, 'codex-app').executionDetails).toEqual({ token: button!.token, count: 2 });
    expect(detailsSnapshot(h.ds, 'codex').executionDetails).toBeUndefined();
    expect(getBotClient).not.toHaveBeenCalled();
    h.worker.emit('message', { type: 'turn_terminal', sessionId: 'sid-notice', turnId: 'om_turn', status: 'completed' });
    await advance(1_000);
    expect(h.ds.lastThinkingUpdate).toBeUndefined();
    expect(detailsSnapshot(h.ds, 'codex-app').executionDetails?.token).toBe(button!.token);
    const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_visible' } }));
    vi.mocked(getBotClient).mockReturnValue({ request } as any);
    expect(openCodexAppDetails(h.ds, button!.token)).toBe('opening');
    await vi.waitFor(() => expect(JSON.stringify(request.mock.calls)).toContain('RUN_FINISHED'));
  });

  it('does not race an in-flight main card POST with an automatic native bubble', async () => {
    progressConfig.cotEnabled = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: '__posting__', workerReady: true,
    });
    h.start();
    let posted!: () => void;
    const pending = trackStartingCardPublication(h.ds, new Promise<void>(resolve => { posted = resolve; }));
    vi.mocked(getBotClient).mockClear();
    vi.mocked(buildStreamingCard).mockClear();
    h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
      entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' }] });
    h.ds.streamCardId = 'om_ready';
    posted();
    await pending;
    await advance(1_000);
    expect(getBotClient).not.toHaveBeenCalled();
    expect(buildStreamingCard).toHaveBeenCalled();
    expect(detailsSnapshot(h.ds, 'codex-app').executionDetails?.count).toBe(1);
  });

  it('omits the details button after automatic display opened the native bubble', async () => {
    progressConfig.cotEnabled = true;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: '__posting__', workerReady: true,
    });
    h.start();
    const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
    vi.mocked(getBotClient).mockReturnValue({ request } as any);
    let posted!: () => void;
    trackStartingCardPublication(h.ds, new Promise<void>(resolve => { posted = resolve; }));
    h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
      entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' }] });
    h.ds.streamCardId = 'om_ready';
    posted();
    await vi.waitFor(() => expect(JSON.stringify(request.mock.calls)).toContain('TOOL_CALL_START'));
    expect(detailsSnapshot(h.ds, 'codex-app').executionDetails).toBeUndefined();
  });

  it('repaints the details button after an off/on/off toggle across the starting POST', async () => {
    progressConfig.cotEnabled = false;
    progressConfig.taskProgressInCard = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: '__posting__', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      let posted!: () => void;
      trackStartingCardPublication(h.ds, new Promise<void>(resolve => { posted = resolve; }));
      h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' }] });
      const token = detailsSnapshot(h.ds, 'codex-app').executionDetails?.token;
      expect(token).toBeTruthy();
      // Switch on: the next PATCH is built without the button. It must not clear
      // the pending button repaint merely by being scheduled.
      progressConfig.cotEnabled = true;
      h.ds.streamCardId = 'om_ready';
      scheduleCardPatch(h.ds, '{"probe":"cot-on-no-button"}', 'om_turn');
      // Switch back off before the starting POST settles.
      progressConfig.cotEnabled = false;
      posted();
      await advance(1_000);
      h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' }, { kind: 'tool_result', id: 't', result: 'x' }] });
      await advance(1_000);
      const buttonTokensInBuilds = vi.mocked(buildStreamingCard).mock.calls
        .map(c => (c[16] as any)?.executionDetails?.token).filter(Boolean);
      expect(buttonTokensInBuilds).toContain(token);
    } finally {
      progressConfig.taskProgressInCard = true;
      setActiveSessionsRegistry(undefined);
    }
  });

  it('paints the manual button after an immediate automatic open is switched off', async () => {
    progressConfig.cotEnabled = true;
    progressConfig.taskProgressInCard = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'nonce', streamCardId: 'om_card', workerReady: true,
    });
    h.start();
    const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
    vi.mocked(getBotClient).mockReturnValue({ request } as any);
    h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
      entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' }] });
    await vi.waitFor(() => expect(JSON.stringify(request.mock.calls)).toContain('TOOL_CALL_START'));
    // Switch off after the automatic bubble exists; the next cumulative event
    // must repaint the card with the manual entry (no task-progress refresh).
    progressConfig.cotEnabled = false;
    vi.mocked(buildStreamingCard).mockClear();
    h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
      entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' }, { kind: 'tool_result', id: 't', result: 'x' }] });
    await advance(1_000);
    const tokensInBuilds = vi.mocked(buildStreamingCard).mock.calls
      .map(c => (c[16] as any)?.executionDetails?.token).filter(Boolean);
    expect(tokensInBuilds.length).toBeGreaterThan(0);
    progressConfig.taskProgressInCard = true;
  });

  it('keeps the manual button for a retry after the previous attempt terminalized', async () => {
    progressConfig.cotEnabled = false;
    progressConfig.taskProgressInCard = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: '__posting__', workerReady: true,
      lastTurnTerminalTurnId: 'om_turn', lastTurnTerminalStatus: 'completed', lastTurnTerminalDispatchAttempt: 1,
      turnDispatchAttemptHighWater: { turnId: 'om_turn', dispatchAttempt: 2 },
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      let posted!: () => void;
      const pending = trackStartingCardPublication(h.ds, new Promise<void>(resolve => { posted = resolve; }));
      h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn', dispatchAttempt: 2,
        entries: [{ kind: 'tool_call', id: 'retry-tool', name: 'shell', args: '{}' }] });
      const token = detailsSnapshot(h.ds, 'codex-app').executionDetails!.token;
      vi.mocked(buildStreamingCard).mockClear();
      h.ds.streamCardId = 'om_ready';
      posted();
      await pending;
      await advance(1_000);
      const deliveredButton = vi.mocked(buildStreamingCard).mock.calls.some(call =>
        (call[16] as any)?.executionDetails?.token === token);
      expect(request).not.toHaveBeenCalled();
      expect(deliveredButton).toBe(true);
    } finally {
      progressConfig.taskProgressInCard = true;
      setActiveSessionsRegistry(undefined);
    }
  });

  it('repaints the manual button when a queued button PATCH is superseded', async () => {
    progressConfig.cotEnabled = false;
    progressConfig.taskProgressInCard = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: '__posting__', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      let posted!: () => void;
      const pending = trackStartingCardPublication(h.ds, new Promise<void>(resolve => { posted = resolve; }));
      const emit = (n: number) => h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: Array.from({ length: n }, (_, i) => ({ kind: 'tool_call', id: String(i), name: 'shell', args: '{}' })) });
      emit(1);
      const token = detailsSnapshot(h.ds, 'codex-app').executionDetails!.token;
      h.ds.streamCardId = 'om_ready';
      expect(scheduleCardPatch(h.ds, JSON.stringify({ detail_token: token }), 'om_turn')).toBe(true);
      progressConfig.cotEnabled = true;
      expect(scheduleCardPatch(h.ds, '{"type":"buttonless-replacement"}', 'om_turn')).toBe(true);
      progressConfig.cotEnabled = false;
      vi.mocked(buildStreamingCard).mockClear();
      posted();
      await pending;
      await advance(1_000);
      const deliveredButton = vi.mocked(buildStreamingCard).mock.calls.some(call =>
        (call[16] as any)?.executionDetails?.token === token);
      expect(request).not.toHaveBeenCalled();
      expect(deliveredButton).toBe(true);
    } finally {
      progressConfig.taskProgressInCard = true;
      setActiveSessionsRegistry(undefined);
    }
  });

  it('retries an unconfirmed manual button after a transient PATCH failure', async () => {
    progressConfig.cotEnabled = false;
    progressConfig.taskProgressInCard = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: 'om_card', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      vi.mocked(updateMessage).mockImplementationOnce(async (_app, _id, _card, opts) => {
        opts!.beforeWrite!();
        throw new Error('transient button PATCH failure');
      });
      const emit = (n: number) => h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: Array.from({ length: n }, (_, i) => ({ kind: 'tool_call', id: String(i), name: 'shell', args: '{}' })) });
      emit(1);
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      expect(updateMessage).toHaveBeenCalledTimes(1);
      emit(2);
      await advance(1_000);
      expect(request).not.toHaveBeenCalled();
      expect(updateMessage.mock.calls.length).toBeGreaterThan(1);
      const buttons = vi.mocked(buildStreamingCard).mock.calls
        .map(call => (call[16] as any)?.executionDetails).filter(Boolean);
      expect(buttons.at(-1)).toMatchObject({ token: detailsSnapshot(h.ds, 'codex-app').executionDetails!.token, count: 2 });
    } finally {
      progressConfig.taskProgressInCard = true;
      setActiveSessionsRegistry(undefined);
    }
  });

  it('does not repaint an already confirmed manual button for cumulative updates', async () => {
    progressConfig.cotEnabled = false;
    progressConfig.taskProgressInCard = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: 'om_card', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      vi.mocked(buildStreamingCard).mockImplementation((...args: any[]) => JSON.stringify({
        type: 'streaming', executionDetails: (args[16] as any)?.executionDetails,
      }));
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      const emit = (n: number) => h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: Array.from({ length: n }, (_, i) => ({ kind: 'tool_call', id: String(i), name: 'shell', args: '{}' })) });
      emit(1);
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      expect(updateMessage).toHaveBeenCalledTimes(1);
      emit(2);
      await advance(1_000);
      expect(detailsSnapshot(h.ds, 'codex-app').executionDetails?.count).toBe(2);
      expect(request).not.toHaveBeenCalled();
      expect(updateMessage).toHaveBeenCalledTimes(1);
    } finally {
      progressConfig.taskProgressInCard = true;
      setActiveSessionsRegistry(undefined);
      vi.mocked(buildStreamingCard).mockReturnValue('{"type":"streaming"}');
    }
  });

  it('lets a cumulative update replace a newer queued buttonless PATCH', async () => {
    progressConfig.cotEnabled = false;
    progressConfig.taskProgressInCard = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: 'om_card', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      vi.mocked(buildStreamingCard).mockImplementation((...args: any[]) => JSON.stringify({
        type: 'streaming', executionDetails: (args[16] as any)?.executionDetails,
      }));
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      const remote = { json: '' };
      let releaseFirst!: () => void;
      vi.mocked(updateMessage).mockImplementationOnce(async (_app, _id, json, opts) => {
        opts!.beforeWrite!();
        remote.json = json;
        await new Promise<void>(resolve => { releaseFirst = resolve; });
      }).mockImplementation(async (_app, _id, json, opts) => {
        opts!.beforeWrite!();
        remote.json = json;
      });
      const emit = (n: number) => h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: Array.from({ length: n }, (_, i) => ({ kind: 'tool_call', id: String(i), name: 'shell', args: '{}' })) });
      emit(1);
      const token = detailsSnapshot(h.ds, 'codex-app').executionDetails!.token;
      expect(updateMessage).toHaveBeenCalledTimes(1);
      expect(remote.json).toContain(token);
      progressConfig.cotEnabled = true;
      refreshStreamingCardUsage(h.ds, { stateChange: true });
      expect(h.ds.pendingCardJson).not.toContain(token);
      progressConfig.cotEnabled = false;
      emit(2);
      releaseFirst();
      await vi.waitFor(() => {
        expect(updateMessage).toHaveBeenCalledTimes(2);
        expect(h.ds.cardPatchInFlight).toBe(false);
      });
      await advance(1_000);
      expect(request).not.toHaveBeenCalled();
      expect(remote.json).toContain(token);
    } finally {
      progressConfig.taskProgressInCard = true;
      setActiveSessionsRegistry(undefined);
      vi.mocked(buildStreamingCard).mockReturnValue('{"type":"streaming"}');
    }
  });

  it('recovers the manual button after a buttonless PATCH applies but its ACK is lost', async () => {
    progressConfig.cotEnabled = false;
    progressConfig.taskProgressInCard = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: 'om_card', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      vi.mocked(buildStreamingCard).mockImplementation((...args: any[]) => JSON.stringify({
        type: 'streaming', executionDetails: (args[16] as any)?.executionDetails,
      }));
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      const remote = { json: '' };
      vi.mocked(updateMessage).mockImplementation(async (_app, _id, json, opts) => {
        opts!.beforeWrite!();
        remote.json = json;
      });
      const emit = (n: number) => h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: Array.from({ length: n }, (_, i) => ({ kind: 'tool_call', id: String(i), name: 'shell', args: '{}' })) });
      emit(1);
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      const token = detailsSnapshot(h.ds, 'codex-app').executionDetails!.token;
      expect(remote.json).toContain(token);
      progressConfig.cotEnabled = true;
      vi.mocked(updateMessage).mockImplementationOnce(async (_app, _id, json, opts) => {
        opts!.beforeWrite!();
        remote.json = json;
        throw new Error('buttonless PATCH ACK lost');
      });
      refreshStreamingCardUsage(h.ds, { stateChange: true });
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      expect(remote.json).not.toContain(token);
      progressConfig.cotEnabled = false;
      emit(2);
      await advance(1_000);
      expect(request).not.toHaveBeenCalled();
      expect(remote.json).toContain(token);
    } finally {
      progressConfig.taskProgressInCard = true;
      setActiveSessionsRegistry(undefined);
      vi.mocked(buildStreamingCard).mockReturnValue('{"type":"streaming"}');
    }
  });

  it('restores the manual button without reviving work when cot turns off during terminal correction', async () => {
    progressConfig.cotEnabled = false;
    progressConfig.taskProgressInCard = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardPending: true, streamCardPendingTurnId: 'om_turn', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      vi.mocked(buildStreamingCard).mockImplementation((...args: any[]) => JSON.stringify({
        type: 'streaming', status: args[5], executionDetails: (args[16] as any)?.executionDetails,
      }));
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      const remote = { json: '' };
      vi.mocked(updateMessage).mockImplementation(async (_app, _id, json, opts) => {
        opts!.beforeWrite!();
        remote.json = json;
        if (JSON.parse(json).status === 'idle') progressConfig.cotEnabled = false;
      });
      let posted!: (id: string) => void;
      const pending = postTurnStartingCard(h.ds, () => new Promise<string>(resolve => { posted = resolve; }), 'om_turn');
      h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' }] });
      const token = detailsSnapshot(h.ds, 'codex-app').executionDetails!.token;
      progressConfig.cotEnabled = true;
      h.worker.emit('message', { type: 'turn_terminal', sessionId: 'sid-notice', turnId: 'om_turn', status: 'completed' });
      await advance(500);
      posted('om_card');
      await pending;
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      await advance(500);
      expect(remote.json).toContain(token);
      expect(JSON.parse(remote.json).status).toBe('idle');
      expect(request).not.toHaveBeenCalled();
      // The starting-card observer is done. Force a newer idle body without
      // the button so the next event can only recover through the deferred path.
      progressConfig.cotEnabled = true;
      refreshStreamingCardUsage(h.ds, { stateChange: true, statusOverride: 'idle' });
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      expect(remote.json).not.toContain(token);
      expect(JSON.parse(remote.json).status).toBe('idle');
      progressConfig.cotEnabled = false;
      h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' },
          { kind: 'tool_result', id: 't', result: 'late result' }] });
      await advance(1_000);
      expect(request).not.toHaveBeenCalled();
      expect(remote.json).toContain(token);
      expect(JSON.parse(remote.json).status).toBe('idle');
    } finally {
      progressConfig.taskProgressInCard = true;
      setActiveSessionsRegistry(undefined);
      vi.mocked(buildStreamingCard).mockReturnValue('{"type":"streaming"}');
    }
  });

  it.each([
    ['current', 'generic'],
    ['replaced', 'generic'],
    ['hidden', 'generic'],
    ['preflight', 'generic'],
    ['repainted', 'generic'],
    ['current', 'withdrawn'],
    ['current', 'expired'],
    ['repainted', 'expired'],
    ['queued', 'withdrawn'],
    ['queued-stale', 'expired'],
    ['replaced', 'withdrawn'],
    ['hidden', 'expired'],
    ['preflight', 'withdrawn'],
    ['parked', 'expired'],
    ['current', 'topic-blocked'],
  ] as const)('handles a rejected details PATCH with the card %s (%s)', async (state, failure) => {
    progressConfig.cotEnabled = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: 'om_card', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    progressConfig.taskProgressInCard = false;
    try {
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      let rejectPatch!: () => void;
      vi.mocked(updateMessage).mockImplementationOnce(async (_app, _id, _card, opts) => {
        if (state !== 'preflight') opts!.beforeWrite!();
        const error = failure === 'withdrawn' ? new MessageWithdrawnError('om_card')
          : failure === 'expired' ? new MessageUpdateExpiredError('om_card')
          : failure === 'topic-blocked' ? Object.assign(new Error(), { name: 'TopicSendError', code: 'TOPIC_SEND_BLOCKED' })
          : new Error('PATCH failed');
        await new Promise<void>((_, reject) => { rejectPatch = () => reject(error); });
      });
      // The first button can be queued behind an unrelated in-flight PATCH.
      if (state === 'queued' || state === 'queued-stale') refreshStreamingCardUsage(h.ds, { stateChange: true });
      for (const n of [1, 2]) {
        h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
          entries: Array.from({ length: n }, (_, i) => ({ kind: 'tool_call', id: String(i), name: 'shell', args: '{}' })) });
      }
      expect(request).not.toHaveBeenCalled();
      if (state === 'queued-stale') {
        let owns = true;
        expect(scheduleCardPatch(h.ds, h.ds.pendingCardJson!, 'om_turn', { owns: () => owns })).toBe(true);
        owns = false;
      }
      if (state === 'repainted') refreshStreamingCardUsage(h.ds, { stateChange: true });
      if (state === 'current' && failure === 'generic') {
        vi.mocked(updateMessage).mockImplementationOnce(async (_app, _id, _card, opts) => {
          opts!.beforeWrite!();
          throw new Error('PATCH failed again');
        });
        refreshStreamingCardUsage(h.ds, { stateChange: true });
      }
      if (state === 'replaced') h.ds.streamCardId = 'om_other';
      if (state === 'hidden') h.ds.session.hiddenThinkingTurns = ['om_turn'];
      if (state === 'parked') h.ds.parkedStreamCardNonce = h.ds.streamCardNonce;
      rejectPatch();
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      if (state === 'replaced') expect(h.ds.streamCardId).toBe('om_other');
      else if (state === 'parked') expect(h.ds.streamCardId).toBe('om_card');
      else if (failure !== 'generic') expect(h.ds.streamCardId).toBeUndefined();
      expect(request).not.toHaveBeenCalled();
    } finally {
      progressConfig.taskProgressInCard = true;
      setActiveSessionsRegistry(undefined);
    }
  });

  it('keeps the terminal correction when the starting POST completes after the turn', async () => {
    progressConfig.cotEnabled = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardPending: true, streamCardPendingTurnId: 'om_turn', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      vi.mocked(buildStreamingCard).mockImplementation((...args: any[]) => JSON.stringify({
        type: 'streaming', executionDetails: (args[16] as any)?.executionDetails,
      }));
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      let posted!: (id: string) => void;
      const pending = postTurnStartingCard(h.ds, () => new Promise<string>(resolve => { posted = resolve; }), 'om_turn');
      h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' }] });
      h.worker.emit('message', { type: 'turn_terminal', sessionId: 'sid-notice', turnId: 'om_turn', status: 'completed' });
      await advance(500);
      posted('om_card');
      await pending;
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      await advance(500);
      expect(updateMessage).toHaveBeenCalledTimes(1);
      expect(vi.mocked(buildStreamingCard).mock.calls.at(-1)?.[5]).toBe('idle');
      // Once the button was delivered a later unrelated failure is harmless.
      vi.mocked(updateMessage).mockImplementationOnce(async (_app, _id, _card, opts) => {
        opts!.beforeWrite!();
        throw new Error('later repaint failed');
      });
      refreshStreamingCardUsage(h.ds, { stateChange: true });
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      expect(updateMessage).toHaveBeenCalledTimes(2);
      expect(request).not.toHaveBeenCalled();
    } finally {
      setActiveSessionsRegistry(undefined);
      vi.mocked(buildStreamingCard).mockReturnValue('{"type":"streaming"}');
    }
  });

  it('keeps details private until clicked when a newer repaint replaces the queued button PATCH', async () => {
    progressConfig.cotEnabled = false;
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: 'om_card', workerReady: true,
    });
    h.start();
    setActiveSessionsRegistry(new Map([[activeSessionKey(h.ds), h.ds]]));
    try {
      const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
      vi.mocked(getBotClient).mockReturnValue({ request } as any);
      let finish!: () => void;
      vi.mocked(buildStreamingCard).mockReturnValueOnce('{"type":"initial"}');
      vi.mocked(updateMessage).mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { finish = resolve; });
      }).mockImplementationOnce(async (_app, _id, _card, opts) => {
        opts!.beforeWrite!();
        throw new Error('PATCH failed');
      });
      refreshStreamingCardUsage(h.ds, { stateChange: true });
      h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: [{ kind: 'tool_call', id: 't', name: 'shell', args: '{}' }] });
      refreshStreamingCardUsage(h.ds, { stateChange: true });
      expect(request).not.toHaveBeenCalled();
      finish();
      await vi.waitFor(() => expect(h.ds.cardPatchInFlight).toBe(false));
      expect(updateMessage).toHaveBeenCalledTimes(2);
      expect(request).not.toHaveBeenCalled();
    } finally {
      setActiveSessionsRegistry(undefined);
    }
  });

  it.each(['running', 'completed', 'slow'] as const)('keeps native delivery when the starting status card fails to post (%s)', async phase => {
    const h = setup('p2p', 'codex-app', false, false, {
      currentTurnId: 'om_turn', streamCardNonce: 'abc', streamCardId: '__posting__', workerReady: true,
    });
    h.start();
    const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'id', message_id: 'om_native' } }));
    vi.mocked(getBotClient).mockReturnValue({ request } as any);
    let fail!: () => void;
    trackStartingCardPublication(h.ds, new Promise<void>((_, reject) => { fail = () => reject(new Error('POST failed')); }));
    for (const n of [1, 2]) {
      h.worker.emit('message', { type: 'thinking_update', sessionId: 'sid-notice', turnId: 'om_turn',
        entries: Array.from({ length: n }, (_, i) => ({ kind: 'tool_call', id: String(i), name: 'shell', args: '{}' })) });
    }
    const finish = () => h.worker.emit('message', { type: 'turn_terminal', sessionId: 'sid-notice', turnId: 'om_turn', status: 'completed' });
    if (phase !== 'running') {
      finish();
      await vi.waitFor(() => expect(h.ds.lastThinkingUpdate).toBeUndefined());
      if (phase === 'slow') await advance(16_000);
      expect(request).not.toHaveBeenCalled();
    }
    h.ds.streamCardId = undefined;
    fail();
    await vi.waitFor(() => expect(JSON.stringify(request.mock.calls)).toContain('TOOL_CALL_START'));
    if (phase === 'running') finish();
    await vi.waitFor(() => expect(JSON.stringify(request.mock.calls)).toContain('RUN_FINISHED'));
    expect(request.mock.calls.filter((args: any[]) => args[0].method === 'POST')).toHaveLength(1);
  });

  it.each([
    ['group listener', 'group', 'codex', false, false],
    ['bot sender', 'p2p', 'codex', false, true],
    ['App listener', 'group', 'codex-app', false, false],
    ['other CLI', 'p2p', 'claude-code', false, false],
  ])('does not notify for %s', async (_label, chat, cli, explicit, human) => {
    const h = setup(chat as string, cli as string, explicit as boolean, human as boolean); h.start();
    await advance(900_000); expect(h.reply).not.toHaveBeenCalled();
  });

  it('does not infer a missing human identity from session ownership', async () => {
    const h = setup(); delete h.ds.session.turnReplyContexts!.om_turn.replyTargetSenderIsBot; h.start();
    await advance(900_000); expect(h.reply).not.toHaveBeenCalled();
  });

  it('allows an explicitly mentioned group human, but not synthetic scheduler input', async () => {
    const h = setup('group', 'codex', true); h.start('schedule:test');
    await advance(300_000); expect(h.reply).not.toHaveBeenCalled();
    h.start(); await advance(300_000); expect(h.reply).toHaveBeenCalledTimes(1);
  });

  it('leaves disabled bots unchanged', async () => {
    policy.cliEnabled = false; const h = setup(); h.start();
    await advance(900_000); expect(h.reply).not.toHaveBeenCalled();
  });

  it('does not count acceptance/queue waiting as running', async () => {
    const h = setup(); await advance(900_000); expect(h.reply).not.toHaveBeenCalled();
  });

  it('suppresses pending ask and starts a new window after answer', async () => {
    const h = setup(); h.start(); asks.push({ larkAppId: 'app_test', sessionId: 'sid-notice' });
    await advance(900_000); expect(h.reply).not.toHaveBeenCalled();
    asks.length = 0; await advance(15_000);
    await advance(300_000); expect(h.reply).toHaveBeenCalledTimes(1);
  });

  it.each(['agentAttention', 'tuiPromptCardId'])('suppresses %s', async field => {
    const h = setup(); h.start(); (h.ds as any)[field] = field === 'agentAttention' ? { kind: 'blocked' } : 'om_prompt';
    await advance(900_000); expect(h.reply).not.toHaveBeenCalled();
  });

  it('retires the timer when worker ownership changes', async () => {
    const h = setup(); h.start(); h.ds.worker = new EventEmitter() as any;
    await advance(900_000); expect(h.reply).not.toHaveBeenCalled();
    h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage: 'model_output' });
    expect(h.ds.session.cliProgressNotices![0].progressAt).toBe(1_000_000);
  });

  it.each([false, true])('new owner cannot send or patch an old-generation record (dirty=%s)', async dirty => {
    const h = setup(); h.start();
    const record = h.ds.session.cliProgressNotices![0];
    if (dirty) { record.dirty = true; record.messages = ['om_old_notice']; }
    const original = JSON.parse(JSON.stringify(record));
    const next = Object.assign(new EventEmitter(), {
      killed: false, send: vi.fn(), kill: vi.fn(), pid: 4243,
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    h.ds.worker = next as any;
    __testOnly_setupWorkerHandlers(h.ds, next as any);
    expect(h.ds.workerGeneration).toBeGreaterThan(record.generation);
    await advance(915_000);
    expect(h.reply).not.toHaveBeenCalled(); expect(updateMessage).not.toHaveBeenCalled();
    expect(record).toEqual(original);
    h.ds.session.turnReplyContexts!.om_new = h.ds.session.turnReplyContexts!.om_turn;
    next.emit('message', { type: 'turn_execution_started', turnId: 'om_new', startedAtMs: Date.now() });
    await advance(300_000);
    expect(h.reply).toHaveBeenCalledTimes(1); expect(h.reply.mock.calls[0][4]).toBe('om_new');
    expect(updateMessage).not.toHaveBeenCalled(); expect(record).toEqual(original);
  });

  it.each(['schedule:task:fire', 'cross-principal:request'])('rejects hostile synthetic %s even with human context and mention', async turnId => {
    const h = setup('group', 'codex', true);
    h.ds.session.turnReplyContexts![turnId] = h.ds.session.turnReplyContexts!.om_turn;
    h.ds.turnExplicitMentions!.add(turnId);
    h.start(turnId);
    await advance(915_000);
    expect(h.reply).not.toHaveBeenCalled(); expect(updateMessage).not.toHaveBeenCalled();
    h.start(); await advance(300_000);
    expect(h.reply).toHaveBeenCalledTimes(1); expect(h.reply.mock.calls[0][4]).toBe('om_turn');
  });

  it('hot mute pauses pending recovery patches without spending their retry budget', async () => {
    const h = setup(); h.start(); await advance(300_000);
    h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage: 'tool_returned' });
    policy.enabled = false; await advance(60_000);
    expect(updateMessage).not.toHaveBeenCalled();
    expect(h.ds.session.cliProgressNotices![0].patchAttempts).toBe(0);
    policy.enabled = true; await advance(15_000);
    expect(updateMessage).toHaveBeenCalledTimes(1); expect(h.reply).toHaveBeenCalledTimes(1);
  });

  it('an attempt-less start (a workflow wake turn) stays on record past its terminal, marked completed', async () => {
    const h = setup('p2p', 'claude-code');
    const wakeTurn = 'workflow-event:run-1:7';
    const key = JSON.stringify([wakeTurn, null]);
    h.start(wakeTurn);
    expect(h.ds.replyExecutionStarts?.get(key)).toMatchObject({ startedAtMs: 1_000_000 });
    h.worker.emit('message', { type: 'turn_terminal', sessionId: 'sid-notice', turnId: wakeTurn, status: 'completed' });
    await vi.waitFor(() => expect(h.ds.replyExecutionStarts?.get(key)).toMatchObject({ completed: true }));
  });

  it('names a CLI attestation without a start time in the log; it is no process root', () => {
    const h = setup('p2p', 'claude-code');
    h.worker.pid = process.pid;
    const warn = vi.spyOn(logger, 'warn');
    const refusal = (): string | undefined => {
      let why: string | undefined;
      attestSessionProcessLoopbackPeer({ sessionId: 'sid-notice', peer: { pid: 1, procStart: '1' },
        findSession: () => h.ds, onRefusal: reason => { why = reason; } });
      return why;
    };
    const attest = (cli: object) => h.worker.emit('message',
      { type: 'local_process_attestation', backendType: 'tmux', cliSpawnGeneration: 1, ...cli });
    try {
      attest({ cliPid: 777, cliProcStart: '1.000001' });
      expect(refusal()).toContain('cli pid 777 start mismatch');
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('without its start time'));
      attest({ cliPid: 888 });
      expect(refusal()).toBe('no complete cli or engine attestation');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('names pid 888 without its start time (previous pid 777)'));
    } finally { warn.mockRestore(); }
  });

  it('turn_terminal stops future alerts even without a final IM reply', async () => {
    const h = setup(); h.start();
    h.worker.emit('message', { type: 'turn_terminal', sessionId: 'sid-notice', turnId: 'om_turn', status: 'completed' });
    await vi.waitFor(() => expect(h.ds.session.cliProgressNotices![0].settled).toBe(true));
    await advance(915_000);
    expect(h.ds.session.cliProgressNotices![0]).toMatchObject({ settled: true, claimed: 0, messages: [] });
    // 本用例守护「turn_terminal 后不再发无进度提醒、也不泄漏普通回复」：
    //  - 进度提醒走 suppressHook 通道（正向用例对 args[5].suppressHook === true 钉死）；
    //  - 唯一允许的回复是 terminal 回执卡，其身份由 card-builder mock 的 sentinel
    //    精确标识（kind=completed）。合并后的真实 IPC harness 在 Bun 假时钟下会
    //    flush 出这张回执（Vitest 下未 flush，调用数为 0，every 对空数组成立）。
    // 不能只按 interactive/灰色文本判断：普通回复卡同样可以带灰色页脚。
    const postTerminalReplies = h.reply.mock.calls as any[][];
    expect(postTerminalReplies.filter(call => call[5]?.suppressHook === true)).toEqual([]);
    expect(postTerminalReplies.every(call => call[1] === '__TERMINAL_RECEIPT_SENTINEL__:completed')).toBe(true);
  });

  it('settles a red card acknowledged during the exit drain', async () => {
    const h = setup('p2p', 'codex-app'); h.start();
    let ack!: () => void;
    h.reply.mockImplementationOnce(async (_root, _content, _type, _app, _turn, opts) => {
      opts?.beforeWrite?.();
      return new Promise<string>(resolve => { ack = () => resolve('om_late'); });
    });
    h.worker.emit('message', { type: 'codex_app_activity', event: 'disconnected', turnId: 'om_turn' });
    await advance(100);
    h.worker.killed = true; h.worker.emit('exit', 1, null);
    await advance(100); ack(); await advance(100);
    expect(updateMessage).toHaveBeenCalledOnce();
    const call = vi.mocked(updateMessage).mock.calls[0];
    expect(call[1]).toBe('om_late');
    expect(JSON.parse(call[2]).header.template).toBe('grey');
  });

  it('exit drains a terminal card without waiting for the next 15 second tick', async () => {
    const h = setup(); h.start(); await advance(300_000);
    h.worker.emit('message', { type: 'turn_terminal', sessionId: 'sid-notice', turnId: 'om_turn', status: 'completed' });
    vi.mocked(updateMessage).mockImplementationOnce(async (_app, _id, _card, opts) => { opts!.beforeWrite!(); });
    h.worker.killed = true; h.worker.emit('exit', 0, null);
    expect(h.ds.worker).toBeNull();
    await advance(1);
    expect(updateMessage).toHaveBeenCalledOnce();
    const call = vi.mocked(updateMessage).mock.calls[0];
    expect(call[1]).toBe('om_notice'); expect(JSON.parse(call[2]).header.template).toBe('grey');
    expect(call[3]?.beforeWrite).toBeTypeOf('function');
    expect(h.ds.session.cliProgressNotices![0].dirty).toBe(false);
    await advance(915_000); expect(h.reply).toHaveBeenCalledOnce();
  });

  it('exit cleanup is fenced if a replacement takes over before PATCH enters transport', async () => {
    const h = setup(); h.start(); await advance(300_000);
    let guard!: () => void; let ack!: () => void;
    vi.mocked(updateMessage).mockImplementationOnce(async (_app, _id, _card, opts) => {
      guard = opts!.beforeWrite!; return new Promise<void>(resolve => { ack = resolve; });
    });
    h.worker.killed = true; h.worker.emit('exit', 0, null); await Promise.resolve();
    const next = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(), pid: 4243,
      stdout: new EventEmitter(), stderr: new EventEmitter() });
    h.ds.worker = next as any; __testOnly_setupWorkerHandlers(h.ds, next as any);
    expect(() => guard()).toThrow(); ack(); await advance(2_000);
    expect(h.reply).toHaveBeenCalledOnce();
  });

  it.each(['progress', 'waiting'])('scopedReply receives the pre-transport guard for a %s race', async race => {
    const h = setup(); h.start(); const transport = vi.fn();
    h.reply.mockImplementationOnce(async (_root, _content, _type, _app, _turn, opts) => {
      if (race === 'progress') h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage: 'tool_returned' });
      else h.ds.tuiPromptCardId = 'om_prompt';
      opts?.beforeWrite?.(); transport(); return 'om_bad';
    });
    await advance(300_000); expect(transport).not.toHaveBeenCalled();
    expect(h.ds.session.cliProgressNotices![0].deliveryPending).toBe(false);
    h.ds.tuiPromptCardId = undefined;
    await advance(315_000); expect(h.reply).toHaveBeenCalledTimes(2);
    expect(h.ds.session.cliProgressNotices![0].messages).toEqual(['om_notice']);
  });

  it.each(['cliEnabled', 'enabled'] as const)('hot %s gate prevents both admission and delivery', async key => {
    const h = setup(); h.start(); policy[key] = false;
    h.ds.session.turnReplyContexts!.om_new = h.ds.session.turnReplyContexts!.om_turn;
    h.start('om_new');
    expect(h.ds.session.cliProgressNotices!.map(r => r.turnId)).toEqual(['om_turn']);
    await advance(915_000); expect(h.reply).not.toHaveBeenCalled();
    policy[key] = true; await advance(15_000); expect(h.reply).toHaveBeenCalledOnce();
  });

  it.each(['adopted', 'session-adopted', 'meeting', 'doc-native', 'trigger-final'])('rejects %s with otherwise valid human admission', async kind => {
    const h = setup('p2p', 'codex', false, false, kind === 'doc-native' ? { scope: 'chat', chatId: 'doc:test' } : {});
    if (kind === 'adopted') h.ds.adoptedFrom = 'external' as any;
    if (kind === 'session-adopted') h.ds.session.adoptedFrom = 'external' as any;
    if (kind === 'meeting') h.ds.session.vcMeetingReceiver = {} as any;
    if (kind === 'trigger-final') h.ds.suppressedTriggerFinalTurns = new Map([['om_turn', Date.now()]]);
    h.start(); expect(h.ds.session.cliProgressNotices).toBeUndefined();
    await advance(915_000); expect(h.reply).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'disabled'])('does not allocate notice records for %s', async kind => {
    if (kind === 'disabled') policy.cliEnabled = false;
    const h = setup('p2p', kind === 'disabled' ? 'codex' : kind); h.start();
    h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage: 'model_output' });
    h.worker.emit('message', { type: 'turn_terminal', sessionId: 'sid-notice', turnId: 'om_turn', status: 'completed' });
    await advance(915_000);
    expect(h.ds.session.cliProgressNotices).toBeUndefined();
  });

  it('a session-store rollback retires the notifier and never persists its detached array again', async () => {
    const h = setup(); h.start(); const durable = JSON.parse(JSON.stringify(h.ds.session));
    const detached = h.ds.session.cliProgressNotices;
    vi.mocked(updateSession).mockImplementationOnce(session => {
      for (const key of Object.keys(session)) delete (session as any)[key];
      Object.assign(session, JSON.parse(JSON.stringify(durable)));
      throw new Error('rollback');
    });
    await advance(300_000);
    expect(h.ds.session.cliProgressNotices).not.toBe(detached);
    const writes = vi.mocked(updateSession).mock.calls.length;
    h.worker.emit('message', { type: 'turn_progress', turnId: 'om_turn', stage: 'tool_returned' });
    h.start(); await advance(915_000);
    expect(h.reply).not.toHaveBeenCalled(); expect(updateSession).toHaveBeenCalledTimes(writes);
    expect(h.ds.session.cliProgressNotices).toEqual(durable.cliProgressNotices);
  });
});
