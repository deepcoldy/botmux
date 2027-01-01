/**
 * Unit tests for the stop_turn / compact_session streaming-card actions:
 *
 *   - stop_turn: forwards term_action ctrlc over the existing worker IPC
 *     (session kept alive) and re-renders the card as the transient
 *     'interrupted' state; refusal branches for gone sessions, RPC-input /
 *     codex-app modes, dead workers, and in-flight transfers.
 *   - compact_session: delegates to deps.deliverPassthroughCommand (daemon
 *     wires it to deliverPassthroughToExistingSession — /compact passthrough).
 *   - both actions sit behind the isSensitive canOperate gate.
 *
 * Mocked surface follows card-handler-repo-select.test.ts.
 *
 * Run: pnpm vitest run test/card-handler-stop-compact.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';

// ─── Mocks (before importing the module under test) ───────────────────────

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
  replyMessage: vi.fn(),
  sendMessage: vi.fn(),
  sendUserMessage: vi.fn(),
  sendEphemeralCard: vi.fn(async () => 'om_eph'),
  getMessageDetail: vi.fn(),
  isHumanOpenId: vi.fn(() => true),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {},
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  })),
  getAllBots: vi.fn(() => []),
  getOwnerOpenId: vi.fn(() => 'ou_owner'),
  getBotClient: vi.fn(),
}));

vi.mock('../src/services/bot-config-store.js', () => ({
  findConfigField: vi.fn(),
  applyConfigField: vi.fn(async () => ({ ok: true, newText: 'on' })),
  coerceConfigValue: vi.fn(),
  getConfigCardData: vi.fn(),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'pty', cliId: 'claude-code' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  setCodexAppFollowUpMode: vi.fn(),
  createSession: vi.fn(),
  getSession: vi.fn(),
}));

const stopActiveWorkerTurnMock = vi.fn();
const sendWorkerSessionInputMock = vi.fn();
const sendKimiCacheExpiryAutoCompactSettingMock = vi.fn(() => true);
const isSessionTransferringMock = vi.fn(() => false);
const sessionAcceptsDirectCommandMock = vi.fn(() => true);
const liveSessionAtTurnBoundaryMock = vi.fn(() => true);
const interruptCodexAppTurnMock = vi.fn(async (): Promise<'delivered' | 'stale_turn' | 'delivery_failed'> => 'stale_turn');

vi.mock('../src/core/worker-pool.js', async () => {
  const { supportsIdleAutoCompact } = await vi.importActual<typeof import('../src/core/idle-auto-compact.js')>('../src/core/idle-auto-compact.js');
  const { supportsKimiCacheExpiryAutoCompact } = await vi.importActual<typeof import('../src/core/kimi-cache-expiry.js')>('../src/core/kimi-cache-expiry.js');
  return {
  // Same projection as the real helper, over the pure support predicate.
  sessionSupportsKimiCacheExpiryAutoCompact: (ds: any) => supportsKimiCacheExpiryAutoCompact({
    cliId: ds.session.cliId ?? 'claude-code',
    backendType: ds.initConfig?.backendType ?? ds.session.backendType,
    adopted: !!ds.adoptedFrom || !!ds.session.adoptedFrom,
    headless: !!ds.session.headless,
    vcMeetingReceiver: !!ds.session.vcMeetingReceiver,
  }),
  sendKimiCacheExpiryAutoCompactSetting: (...args: any[]) => sendKimiCacheExpiryAutoCompactSettingMock(...(args as [])),
  // Same projection as the real helper, over the pure support predicate.
  sessionSupportsIdleAutoCompact: (ds: any) => supportsIdleAutoCompact({
    cliId: ds.session.cliId ?? 'claude-code',
    backendType: ds.initConfig?.backendType ?? ds.session.backendType,
    codexRpcInput: ds.initConfig?.codexRpcInput === true,
    adopted: !!ds.adoptedFrom || !!ds.session.adoptedFrom,
    headless: !!ds.session.headless,
    vcMeetingReceiver: !!ds.session.vcMeetingReceiver,
  }),
  setSessionReasoningEffort: vi.fn(() => 'saved'),
  sessionReasoningControl: vi.fn(() => ({ choices: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] })),
  updateOnlyLoopsEffort: vi.fn(async () => ({ status: 'future_only', reason: 'cli_next_turn' })),
  updateCodexAppEffort: vi.fn(async () => ({ status: 'future_only' })),
  updateCodexCliEffort: vi.fn(async () => ({ status: 'future_only', reason: 'cli_next_turn' })),
  codexAppStopCardTarget: vi.fn(() => undefined),
  interruptCodexAppTurn: (...args: any[]) => interruptCodexAppTurnMock(...(args as [])),
  cancelQueuedWorkerTurn: vi.fn(async () => 'queued_removed'),
  forkWorker: vi.fn(),
  sendWorkerInput: vi.fn(),
  stopActiveWorkerTurn: (...args: unknown[]) => stopActiveWorkerTurnMock(...args),
  sendWorkerSessionInput: (...args: any[]) => sendWorkerSessionInputMock(...args),
  killWorker: vi.fn(),
  closeSession: vi.fn(async () => ({ ok: true, outcome: 'closed', alreadyClosed: false })),
  teardownAuthoritativePersistentBackingBeforeClose: vi.fn(),
  scheduleCardPatch: vi.fn(),
  parkStreamCard: vi.fn(),
  clearUsageLimitState: vi.fn(),
  cardUsageLimit: vi.fn(() => undefined),
  cachedStreamingCardStatus: vi.fn(() => 'idle'),
  cachedStreamCardLabel: vi.fn(() => undefined),
  streamingCardPresentationImageKey: vi.fn(() => undefined),
  writableTerminalLinkFor: vi.fn(() => undefined),
  workerHasInitialized: vi.fn(() => true),
  sessionSupportsWebTerminal: vi.fn(() => true),
  readableTerminalUrlFor: vi.fn(() => 'https://example.com/term'),
  liveReadableTerminalUrlFor: vi.fn(() => 'https://example.com/term'),
  resolvePrivateCardAudience: vi.fn(() => []),
  deliverWriteLinkCard: vi.fn(),
  deliverEphemeralOrReply: vi.fn(),
  CARD_POSTING_SENTINEL: '__posting__',
  requestSessionRestart: vi.fn(),
  isSessionRestartInFlight: vi.fn(() => false),
  isSessionEffortChangeInFlight: vi.fn(() => false),
  isSessionTransferring: (...args: any[]) => isSessionTransferringMock(...args),
  sessionAcceptsDirectCommand: (...args: any[]) => sessionAcceptsDirectCommandMock(...args),
  liveSessionAtTurnBoundary: (...args: any[]) => liveSessionAtTurnBoundaryMock(...args),
  isSessionRestartInFlight: vi.fn(() => false),
  streamingCardCommandButtonsFor: vi.fn(() => undefined),
  scheduleClaudeAdvisorNoteRefresh: vi.fn(),
  claudeAdvisorControl: vi.fn(() => undefined),
  setSessionClaudeAdvisor: vi.fn(() => 'saved'),
  storedSessionCliDisplayName: vi.fn(() => 'Claude Code'),
  getDaemonStreamingCardUsageSnapshot: vi.fn(() => undefined),
  withActiveSessionKeyLock: vi.fn(async (_map: any, _key: string, action: () => any) => action()),
  buildStreamingCardJson: vi.fn(() => '{"elements":[]}'),
  substituteCardControlFor: vi.fn(() => undefined),
  silentIdleCardFlag: vi.fn(() => false),
  idleCardLabel: vi.fn(() => undefined),
  streamCardLabel: vi.fn(() => undefined),
  dshRuntimeForSession: vi.fn(() => undefined),
  };
});

vi.mock('../src/core/session-manager.js', () => ({
  getSessionWorkingDir: vi.fn(() => '/tmp'),
  buildNewTopicCliInput: vi.fn(() => ({ content: 'mock-prompt' })),
  getAvailableBots: vi.fn(async () => []),
  persistStreamCardState: vi.fn(),
  resumeSession: vi.fn(),
  rememberLastCliInput: vi.fn(),
  ensureSessionWhiteboard: vi.fn(),
}));

vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  canOperate: vi.fn(() => true),
  canTalk: vi.fn(() => true),
}));

vi.mock('../src/core/session-activity.js', () => ({
  publishAttentionPatch: vi.fn(),
  publishClosedSessionPatch: vi.fn(),
  announcePendingRepoSession: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

vi.mock('../src/services/local-cli-opener.js', () => ({
  isLocalCliOpenCapable: vi.fn(() => false),
  isLocalCliOpenConfigured: vi.fn(() => false),
  isLocalCliOpenReady: vi.fn(() => false),
  isLocalCliOpenEnabled: vi.fn(() => false),
  localCliOpenMode: vi.fn(),
  openLocalCliInIterm: vi.fn(),
  preflightLocalCliOpen: vi.fn(() => ({ ok: false })),
}));

vi.mock('../src/global-config.js', () => {
  const mock = {
  readGlobalConfig: vi.fn(() => ({})),
  };
  return { ...mock, readGlobalConfigBestEffort: () => mock.readGlobalConfig() };
});

// ─── Imports (after mocks) ────────────────────────────────────────────────

import { handleCardAction } from '../src/im/lark/card-handler.js';
import { codexAppDetailsButton, deferCodexAppDetails, finalizeCotMessage } from '../src/im/lark/cot-message.js';
import { getBotClient } from '../src/bot-registry.js';
import { canOperate } from '../src/im/lark/event-dispatcher.js';
import { getBot } from '../src/bot-registry.js';
import { persistStreamCardState } from '../src/core/session-manager.js';
import { sessionKey, sessionAnchorId, type DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import { sensitiveCardActionMeta } from '../src/im/lark/card-action-routes.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { codexAppStopCardTarget, forkWorker, cancelQueuedWorkerTurn } from '../src/core/worker-pool.js';

const LARK_APP_ID = 'cli_app_1';
const OWNER = 'ou_owner_user';
const ROOT = 'om_root_stop';
const SID = 'sess-stop-1';

function makeDs(overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {}): DaemonSession {
  const { sessionOverrides, ...dsOverrides } = overrides;
  const session: Session = {
    sessionId: SID,
    chatId: 'oc_chat',
    rootMessageId: ROOT,
    title: 'stop task',
    status: 'active',
    createdAt: new Date().toISOString(),
    scope: 'thread',
    chatType: 'group',
    larkAppId: LARK_APP_ID,
    ownerOpenId: OWNER,
    workingDir: '/tmp/proj',
    cliId: 'claude-code',
    ...sessionOverrides,
  } as Session;
  return {
    session,
    worker: { killed: false },
    workerPort: null,
    workerToken: null,
    larkAppId: LARK_APP_ID,
    chatId: session.chatId,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: session.workingDir,
    streamCardId: 'om_stream_card',
    displayMode: 'hidden',
    ...dsOverrides,
  } as DaemonSession;
}

function actionData(action: string): any {
  return {
    operator: { open_id: OWNER },
    action: { value: { action, root_id: ROOT, session_id: SID } },
    context: { open_message_id: 'om_clicked' },
  };
}

function depsWith(ds: DaemonSession | undefined, deliver?: any) {
  const activeSessions = new Map<string, DaemonSession>();
  if (ds) activeSessions.set(sessionKey(ROOT, LARK_APP_ID), ds);
  return {
    activeSessions,
    sessionReply: vi.fn(async () => 'om_reply'),
    lastRepoScan: new Map(),
    ...(deliver ? { deliverPassthroughCommand: deliver } : {}),
  } as any;
}

beforeEach(() => {
  vi.mocked(forkWorker).mockReset();
  vi.mocked(cancelQueuedWorkerTurn).mockReset().mockResolvedValue('queued_removed');
  sendWorkerSessionInputMock.mockReset();
  isSessionTransferringMock.mockReset();
  isSessionTransferringMock.mockReturnValue(false);
  sessionAcceptsDirectCommandMock.mockReset().mockReturnValue(true);
  liveSessionAtTurnBoundaryMock.mockReset().mockReturnValue(true);
  interruptCodexAppTurnMock.mockReset();
  interruptCodexAppTurnMock.mockResolvedValue('stale_turn');
  vi.mocked(codexAppStopCardTarget).mockReset();
  vi.mocked(codexAppStopCardTarget).mockReturnValue(undefined);
  vi.mocked(canOperate).mockReset();
  vi.mocked(canOperate).mockReturnValue(true);
});

describe('default follow-up mode on the live Codex App card', () => {
  const makeLive = () => makeDs({ streamCardNonce: 'live-nonce', sessionOverrides: { cliId: 'codex-app' } });
  const toggle = (ds: DaemonSession, desired: string, revision: unknown = ds.session.codexAppFollowUpMode?.revision ?? 0) => {
    const data = actionData('set_codex_app_follow_up_mode');
    data.context.open_message_id = ds.streamCardId;
    Object.assign(data.action.value, { desired, revision, card_nonce: ds.streamCardNonce });
    return data;
  };

  it('repaints the current card after a save, retry, or stale click without resubmitting inputs', async () => {
    const ds = makeLive();
    const store = await import('../src/services/session-store.js');
    const { scheduleCardPatch } = await import('../src/core/worker-pool.js');
    vi.mocked(scheduleCardPatch).mockClear();
    const save = vi.mocked(store.setCodexAppFollowUpMode).mockReset()
      .mockReturnValueOnce('saved').mockReturnValueOnce('unchanged').mockReturnValueOnce('stale');
    for (const result of ['success', 'success', 'warning']) {
      expect((await handleCardAction(toggle(ds, 'queue', 7), depsWith(ds), LARK_APP_ID)).toast.type).toBe(result);
    }
    expect(save.mock.calls).toEqual(Array.from({ length: 3 }, () => [ds.session, 'queue', 7]));
    expect(scheduleCardPatch).toHaveBeenCalledTimes(3);
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it.each(['nonce', 'card', 'permissions', 'transfer', 'write failure', 'group policy', 'invalid revision'] as const)(
    'leaves the mode unchanged for %s', async reason => {
      const ds = makeLive();
      const data = toggle(ds, 'queue');
      const store = await import('../src/services/session-store.js');
      const save = vi.mocked(store.setCodexAppFollowUpMode).mockReset();
      if (reason === 'nonce') data.action.value.card_nonce = 'old';
      if (reason === 'card') data.context.open_message_id = 'om_old';
      if (reason === 'permissions') vi.mocked(canOperate).mockReturnValue(false);
      if (reason === 'transfer') isSessionTransferringMock.mockReturnValue(true);
      if (reason === 'invalid revision') Object.assign(data.action.value, { revision: '0' });
      if (reason === 'write failure') save.mockImplementationOnce(() => { throw new Error('write failed'); });
      const lookup = vi.mocked(getBot).getMockImplementation()!;
      if (reason === 'group policy') vi.mocked(getBot).mockImplementation((...args) => {
        const bot = lookup(...args);
        return { ...bot, config: { ...bot.config, groupSerialInput: { [ds.chatId]: true } } };
      });
      try {
        expect((await handleCardAction(data, depsWith(ds), LARK_APP_ID)).toast.type).toBe('warning');
        expect(ds.session.codexAppFollowUpMode).toBeUndefined();
        expect(save).toHaveBeenCalledTimes(reason === 'write failure' ? 1 : 0);
      } finally {
        vi.mocked(getBot).mockImplementation(lookup);
      }
    },
  );
});

// ─── stop_turn ────────────────────────────────────────────────────────────

describe('stop_turn card action', () => {
  it('cancels the exact unsubmitted compact turn before sending Ctrl+C', async () => {
    const ds = makeDs({ currentTurnTitle: '/compact', currentTurnId: 'compact-turn' });
    const result = await handleCardAction(actionData('stop_turn'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(cancelQueuedWorkerTurn).toHaveBeenCalledWith(ds, 'compact-turn', 1_000);
    expect(sendWorkerSessionInputMock).toHaveBeenCalledWith(ds, { type: 'term_action', key: 'ctrlc' });
    expect(vi.mocked(cancelQueuedWorkerTurn).mock.invocationCallOrder[0]).toBeLessThan(sendWorkerSessionInputMock.mock.invocationCallOrder[0]);
  });

  it('does not interrupt a newer turn that starts while compact cancellation is acknowledged', async () => {
    const ds = makeDs({ currentTurnTitle: '/compact', currentTurnId: 'compact-turn' });
    vi.mocked(cancelQueuedWorkerTurn).mockImplementationOnce(async () => {
      ds.currentTurnId = 'newer-turn';
      return 'queued_removed';
    });
    const result = await handleCardAction(actionData('stop_turn'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it('reports an unconfirmed compact cancellation instead of claiming Stop succeeded', async () => {
    const ds = makeDs({ currentTurnTitle: '/compact', currentTurnId: 'compact-turn' });
    vi.mocked(cancelQueuedWorkerTurn).mockResolvedValueOnce('timeout');
    const result = await handleCardAction(actionData('stop_turn'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    // This cancel path is shared by every raw-passthrough CLI; the failure
    // wording must not name Codex (the reused codex-app delivery key did).
    expect(result.toast.content).not.toContain('Codex');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it.each(['stop_turn', 'term_action'])('refuses %s while a native Antigravity fork is pending', async action => {
    const ds = makeDs({ sessionOverrides: { cliId: 'antigravity', pendingForkSession: true } });
    const result = await handleCardAction(actionData(action), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('/close');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });
  it('stops the verified reply-card turn without replacing its answer with a terminal card', async () => {
    const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
    const replyCards = await import('../src/core/turn-reply-card.js');
    const ds = makeDs({ replyCardRunningTurnId: 'om_running' });
    const read = vi.spyOn(TurnReplyCardStore.prototype, 'read').mockReturnValue({
      messageId: 'om_clicked', phase: 'working', finalDelivered: false,
    } as any);
    const update = vi.spyOn(replyCards, 'updateTurnReplyCard').mockResolvedValue(undefined);
    try {
      const data = actionData('stop_turn');
      data.action.value.reply_card_turn_id = 'om_running';
      const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
      expect(sendWorkerSessionInputMock).toHaveBeenCalledWith(ds, { type: 'term_action', key: 'ctrlc', stopTurnId: 'om_running' });
      expect(result.card).toBeUndefined();
      expect(update).toHaveBeenCalled();
    } finally { read.mockRestore(); update.mockRestore(); }
  });

  it.each(['unsupported', 'unknown', 'finished', 'stopped'])('uses the provider terminal for remote Stop (%s)', async outcome => {
    const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
    const replyCards = await import('../src/core/turn-reply-card.js');
    const ds = makeDs({ replyCardRunningTurnId: 'om_running', sessionOverrides: { cliId: 'remote-runner' } });
    ds.activeTurnControls = { worker: ds.worker, steer: false, interrupt: outcome !== 'unsupported' };
    const read = vi.spyOn(TurnReplyCardStore.prototype, 'read').mockReturnValue({
      messageId: 'om_clicked', phase: 'working', finalDelivered: false,
    } as any);
    const update = vi.spyOn(replyCards, 'updateTurnReplyCard').mockResolvedValue(undefined);
    stopActiveWorkerTurnMock.mockReset().mockResolvedValue({ outcome, turnId: 'om_running' });
    try {
      const data = actionData('stop_turn');
      data.action.value.reply_card_turn_id = 'om_running';
      data.action.value.reply_card_attempt = 2;
      const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
      expect(result.toast.type).toBe(outcome === 'stopped' ? 'success' : 'warning');
      if (outcome === 'unsupported') expect(stopActiveWorkerTurnMock).not.toHaveBeenCalled();
      else expect(stopActiveWorkerTurnMock).toHaveBeenCalledWith(ds, expect.any(Number), expect.any(Number),
        { turnId: 'om_running', dispatchAttempt: 2 });
      expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally { read.mockRestore(); update.mockRestore(); }
  });

  it('rejects a stale reply-card Stop button while a later turn is running', async () => {
    const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
    const ds = makeDs({ replyCardRunningTurnId: 'om_new_turn' });
    const read = vi.spyOn(TurnReplyCardStore.prototype, 'read').mockReturnValue({
      messageId: 'om_clicked', phase: 'working', finalDelivered: false,
    } as any);
    try {
      const data = actionData('stop_turn');
      data.action.value.reply_card_turn_id = 'om_old_turn';
      const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
      expect(result.toast.type).toBe('warning');
      expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });
  it('sends term_action ctrlc to the worker and re-renders the card as interrupted', async () => {
    const ds = makeDs();
    const result = await handleCardAction(actionData('stop_turn'), depsWith(ds), LARK_APP_ID);

    expect(sendWorkerSessionInputMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerSessionInputMock).toHaveBeenCalledWith(ds, { type: 'term_action', key: 'ctrlc' });
    expect(result.toast.type).toBe('success');
    // 重渲染卡片：橙色 header + 「已中断」transient 状态。
    expect(result.card.type).toBe('raw');
    expect(result.card.data.header.template).toBe('orange');
    expect(result.card.data.header.title.content).toContain('已中断');
  });

  it('refuses with session_gone toast when the session is not active', async () => {
    const result = await handleCardAction(actionData('stop_turn'), depsWith(undefined), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('会话已不在线');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it('refuses codex RPC input mode (^C cannot reach the app-server)', async () => {
    const ds = makeDs({ initConfig: { codexRpcInput: true } as any });
    const result = await handleCardAction(actionData('stop_turn'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('不支持卡片停止');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it('returns a stale-turn toast for codex-app when no interrupt target is captured', async () => {
    const ds = makeDs({ sessionOverrides: { cliId: 'codex-app' } });
    const result = await handleCardAction(actionData('stop_turn'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('当前没有可中断的这一轮');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
    expect(interruptCodexAppTurnMock).not.toHaveBeenCalled();
  });

  it('routes codex-app stop through the native interrupt path for the captured target', async () => {
    interruptCodexAppTurnMock.mockResolvedValue('delivered');
    const ds = makeDs({ sessionOverrides: { cliId: 'codex-app' } });
    ds.codexAppInterruptTarget = { generation: 'gen', turnEpoch: 7, replyTurnId: 'om_running' };
    ds.streamCardNonce = 'nonce-7';
    vi.mocked(codexAppStopCardTarget).mockReturnValue('gen:7');
    const data = actionData('stop_turn');
    data.context.open_message_id = ds.streamCardId;
    data.action.value.card_nonce = 'nonce-7';
    data.action.value.codex_app_stop_target = 'gen:7';
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(interruptCodexAppTurnMock).toHaveBeenCalledWith(ds, ds.codexAppInterruptTarget);
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it('refuses when the worker is dead', async () => {
    const ds = makeDs({ worker: { killed: true } as any });
    const result = await handleCardAction(actionData('stop_turn'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('CLI 未运行');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it('refuses while a session transfer is in flight', async () => {
    isSessionTransferringMock.mockReturnValue(true);
    const ds = makeDs();
    const result = await handleCardAction(actionData('stop_turn'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('接力');
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it('is silently blocked for non-operators (canOperate gate)', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const ds = makeDs();
    const result = await handleCardAction(actionData('stop_turn'), depsWith(ds), LARK_APP_ID);
    // 与 term_action/close 同款：敏感动作对非 operator 静默 block（仅日志）。
    expect(result).toBeUndefined();
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });
});

// ─── compact_session ──────────────────────────────────────────────────────

describe('compact_session card action', () => {
  it.each(['traex', 'claude-code', 'codex'] as const)('wakes a deliberately parked %s with native history before delivering compact', async cliId => {
    const ds = makeDs({ worker: null, sessionOverrides: {
      cliId, backendType: 'tmux', suspendedColdResume: true, cliSessionId: 'native-history',
    } });
    const { forkWorker } = await import('../src/core/worker-pool.js');
    vi.mocked(forkWorker).mockImplementationOnce((target) => {
      expect(target).toBe(ds);
      ds.worker = { killed: false } as any;
      return true;
    });
    const deliver = vi.fn((target: DaemonSession, command: string) => {
      expect(target.worker).not.toBeNull();
      expect(command).toBe('/compact');
      return true;
    });
    const result = await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(forkWorker).toHaveBeenCalledWith(ds, '', true);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('preserves a parked session when its wake is refused and never submits compact', async () => {
    const ds = makeDs({ worker: null, sessionOverrides: {
      cliId: 'traex', backendType: 'tmux', suspendedColdResume: true, cliSessionId: 'native-history',
    } });
    const { forkWorker } = await import('../src/core/worker-pool.js');
    vi.mocked(forkWorker).mockImplementationOnce(target => {
      target.session.suspendedColdResume = undefined;
      return false;
    });
    const deliver = vi.fn();
    const result = await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(deliver).not.toHaveBeenCalled();
    expect(ds.session.suspendedColdResume).toBe(true);
    expect(ds.session.cliSessionId).toBe('native-history');
  });

  it('restores the parked history after a synchronous spawn failure so the next click can retry', async () => {
    const ds = makeDs({ worker: null, sessionOverrides: {
      cliId: 'traex', backendType: 'tmux', suspendedColdResume: true, cliSessionId: 'native-history',
    } });
    vi.mocked(forkWorker).mockImplementationOnce(target => {
      target.session.suspendedColdResume = undefined;
      throw new Error('spawn unavailable');
    });
    const deliver = vi.fn(() => true);
    const deps = depsWith(ds, deliver);
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('warning');
    expect(ds.session.suspendedColdResume).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    vi.mocked(forkWorker).mockImplementationOnce(target => {
      target.worker = { killed: false } as any;
      return true;
    });
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('success');
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('does not restore the parked marker if a human closes the session during a failed wake', async () => {
    const ds = makeDs({ worker: null, sessionOverrides: {
      cliId: 'traex', backendType: 'tmux', suspendedColdResume: true, cliSessionId: 'native-history',
    } });
    vi.mocked(forkWorker).mockImplementationOnce(target => {
      target.session.suspendedColdResume = undefined;
      target.session.status = 'closed';
      throw new Error('wake cancelled');
    });
    const deliver = vi.fn();
    expect((await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID)).toast.type).toBe('warning');
    expect(ds.session.status).toBe('closed');
    expect(ds.session.suspendedColdResume).toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each([
    { backendType: 'mojo' },
    { adoptedFrom: 'observed-pane' },
    { cliSessionId: undefined },
    { suspendedColdResume: false },
    { queuedActivationPending: true },
  ] as const)('does not wake a parked session across an unsupported or owned boundary: %j', async sessionOverrides => {
    const ds = makeDs({ worker: null, sessionOverrides: {
      cliId: 'traex', backendType: 'tmux', suspendedColdResume: true, cliSessionId: 'native-history',
      ...sessionOverrides,
    } as any });
    const { forkWorker } = await import('../src/core/worker-pool.js');
    const deliver = vi.fn();
    const result = await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(forkWorker).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('does not wake a parked session when compact delivery is unavailable', async () => {
    const ds = makeDs({ worker: null, sessionOverrides: {
      cliId: 'traex', backendType: 'tmux', suspendedColdResume: true, cliSessionId: 'native-history',
    } });
    const { forkWorker } = await import('../src/core/worker-pool.js');
    const result = await handleCardAction(actionData('compact_session'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(forkWorker).not.toHaveBeenCalled();
  });

  it('keeps the MiniMax click fence when bookkeeping throws after the delivery receipt', async () => {
    const ds = makeDs({ cliReady: true, sessionOverrides: { cliId: 'minimax' } });
    const deliver = vi.fn((_ds: DaemonSession, _cmd: string, opts: { onDelivered(): void }) => {
      opts.onDelivered(); throw new Error('post-enqueue save failed');
    });
    const deps = depsWith(ds, deliver);
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('success');
    expect(ds.cliReady).toBe(false);
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('warning');
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('fences AtomCode compact clicks and issues a compact turnId', async () => {
    const ds = makeDs({ cliReady: true, sessionOverrides: { cliId: 'atomcode' } });
    const deliver = vi.fn((_ds: DaemonSession, _cmd: string, opts: { turnId?: string; onDelivered(): void }) => {
      opts.onDelivered();
      return true;
    });
    const deps = depsWith(ds, deliver);
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('success');
    expect(ds.cliReady).toBe(false);
    expect(deliver.mock.calls[0]?.[2]?.turnId).toMatch(/^compact-/);
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('warning');
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('leaves MiniMax ready when delivery throws before acceptance', async () => {
    const ds = makeDs({ cliReady: true, sessionOverrides: { cliId: 'minimax' } });
    const deliver = vi.fn(() => { throw new Error('not enqueued'); });
    expect((await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID)).toast.type).toBe('warning');
    expect(ds.cliReady).toBe(true);
  });
  it('delivers MiniMax compact as a distinct turn and holds repeat clicks until the next prompt', async () => {
    const ds = makeDs({ cliReady: true, sessionOverrides: { cliId: 'minimax' } });
    const deliver = vi.fn((_ds: DaemonSession, _command: string, _turn: { turnId: string }) => true);
    const deps = depsWith(ds, deliver);
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('success');
    expect(deliver).toHaveBeenCalledWith(ds, '/compact', expect.objectContaining({ messageId: 'om_clicked', turnId: expect.any(String) }));
    const firstTurn = deliver.mock.calls[0][2].turnId;
    expect(ds.cliReady).toBe(false);
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('warning');
    expect(deliver).toHaveBeenCalledTimes(1);
    ds.cliReady = true;
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('success');
    expect(deliver.mock.calls[1][2].turnId).not.toBe(firstTurn);
  });

  it('refuses MiniMax compact while the ordinary input boundary is busy', async () => {
    const ds = makeDs({ cliReady: true, sessionOverrides: { cliId: 'minimax' } });
    const deliver = vi.fn(() => true);
    sessionAcceptsDirectCommandMock.mockReturnValue(false);
    expect((await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID)).toast.type).toBe('warning');
    expect(deliver).not.toHaveBeenCalled();
    expect(ds.cliReady).toBe(true);
  });

  it('keeps MiniMax ready and reports failure when compact was not accepted', async () => {
    const ds = makeDs({ cliReady: true, sessionOverrides: { cliId: 'minimax' } });
    const deliver = vi.fn(() => false);
    expect((await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID)).toast.type).toBe('warning');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(ds.cliReady).toBe(true);
  });
  it('delivers /compact via the wired passthrough dep with the session anchor', async () => {
    const ds = makeDs();
    const deliver = vi.fn();
    const result = await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID);

    expect(deliver).toHaveBeenCalledTimes(1);
    const [gotDs, cmd, opts] = deliver.mock.calls[0];
    expect(gotDs).toBe(ds);
    expect(cmd).toBe('/compact');
    expect(opts.anchor).toBe(sessionAnchorId(ds));
    expect(opts.senderIsBot).toBe(false);
    expect(typeof opts.messageId).toBe('string');
    expect(result.toast.type).toBe('success');
    expect(result.toast.content).toContain('/compact');
  });

  it('gives repeated non-ACP compact clicks distinct turn IDs on the same stable card', async () => {
    const ds = makeDs();
    const deliver = vi.fn();
    const deps = depsWith(ds, deliver);
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('success');
    expect((await handleCardAction(actionData('compact_session'), deps, LARK_APP_ID)).toast.type).toBe('success');

    const first = deliver.mock.calls[0][2];
    const second = deliver.mock.calls[1][2];
    expect(first.messageId).toBe('om_clicked');
    expect(second.messageId).toBe('om_clicked');
    expect(first.turnId).toMatch(/^compact-/);
    expect(second.turnId).toMatch(/^compact-/);
    expect(second.turnId).not.toBe(first.turnId);
  });

  it('keeps the thread root as the reply root for a thread-scope session', async () => {
    const ds = makeDs();
    const deliver = vi.fn();
    await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver.mock.calls[0][2].replyRootId).toBe(ROOT);
  });

  it('does not pass the chat id as a reply root for a chat-scope session', async () => {
    // Chat-scope cards carry the chat id as root_id; treating it as a thread
    // root froze an unreplyable target for every later rootless post.
    const ds = makeDs({ scope: 'chat', sessionOverrides: { scope: 'chat', rootMessageId: 'om_first' } });
    const deliver = vi.fn();
    const deps = depsWith(undefined, deliver);
    deps.activeSessions.set(sessionKey('oc_chat', LARK_APP_ID), ds);
    const data = actionData('compact_session');
    data.action.value.root_id = 'oc_chat';
    const result = await handleCardAction(data, deps, LARK_APP_ID);

    expect(result.toast.type).toBe('success');
    expect(deliver).toHaveBeenCalledTimes(1);
    const opts = deliver.mock.calls[0][2];
    expect(opts.anchor).toBe('oc_chat');
    expect(opts.replyRootId).toBeUndefined();
  });

  it('falls back to an unsupported toast when the daemon did not wire the dep', async () => {
    const ds = makeDs();
    const result = await handleCardAction(actionData('compact_session'), depsWith(ds, undefined), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('不支持卡片压缩');
  });

  it('refuses when the worker is dead', async () => {
    const ds = makeDs({ worker: { killed: true } as any });
    const deliver = vi.fn();
    const result = await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('无法压缩');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('refuses with session_gone toast when the session is not active', async () => {
    const deliver = vi.fn();
    const result = await handleCardAction(actionData('compact_session'), depsWith(undefined, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('会话已不在线');
    expect(deliver).not.toHaveBeenCalled();
  });

  // ── defense-in-depth: 按钮路径不得重新打开 router 故意关掉的通道 ──────────
  // /compact 走 raw_input 把**字面量**写进 PTY，绕过 runner 的
  // `::botmux-<id>:<base64>` 帧协议：dsh 打 `ignoring non-frame input` 静默丢弃，
  // ebsd 等无 raw 面 CLI 把它当**普通用户消息**发给模型白烧一个 turn。router
  // （resolvePassthroughCommands）对这些 CLI 返回空集，handler 也必须拒——否则
  // 卡片侧闸门一旦再漏，这条路又会被打开（本次缺陷正是这么发生的）。
  it.each(['dsh', 'ebsd'])(
    'refuses for %s (no raw passthrough surface) instead of writing a literal /compact',
    async (cliId) => {
      const ds = makeDs({ sessionOverrides: { cliId } as any });
      const deliver = vi.fn();
      const result = await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID);
      expect(result.toast.type).toBe('warning');
      expect(deliver).not.toHaveBeenCalled();
    },
  );

  // dsh-tui 是 PTY 驱动的交互式 TUI，raw /compact 有效；它靠 bot 级 dshRuntime='tui'
  // 选中（cliId 仍是 'dsh'），所以 handler 必须把运行时一并喂给谓词，不能只看 cliId。
  it('still delivers for a dsh bot running the interactive TUI (dshRuntime=tui)', async () => {
    vi.mocked(getBot).mockReturnValueOnce({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'dsh', dshRuntime: 'tui' },
      resolvedAllowedUsers: [],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    } as any);
    const ds = makeDs({ sessionOverrides: { cliId: 'dsh' } as any });
    const deliver = vi.fn();
    const result = await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(result.toast.type).toBe('success');
  });

  it('is silently blocked for non-operators (canOperate gate)', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const ds = makeDs();
    const deliver = vi.fn();
    const result = await handleCardAction(actionData('compact_session'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result).toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
  });
});

// ─── sensitive-action table lock ───────────────────────────────────────────

describe('stop_turn / compact_session permission gate (table lock)', () => {
  it('both actions are registered in the canOperate gate table', () => {
    // 防止后续重构把两个新 action 误移出权限闸（与 term_action/close 同档）。
    // 清单原先是 card-handler.ts 里 `const isSensitive = …` 的手写数组、靠 grep 源码行锁住；
    // 现在登记在 SENSITIVE_CARD_ACTIONS，直接断言表本身（行为侧的拒绝用例在上面各 describe 里）。
    expect(sensitiveCardActionMeta('stop_turn')).toBeDefined();
    expect(sensitiveCardActionMeta('compact_session')).toBeDefined();
  });
});


describe('reasoning selector card callback', () => {
  function setup() {
    const ds = makeDs({ streamCardId: 'om_clicked', streamCardNonce: 'nonce', lastScreenStatus: 'working',
      sessionOverrides: { cliId: 'codex', reasoningEffort: 'ultra' } });
    const data = actionData('set_reasoning_effort');
    Object.assign(data.action.value, { card_nonce: 'nonce', expected_effort: 'ultra' });
    data.action.option = 'high';
    return { ds, data };
  }

  beforeEach(async () => {
    const pool = await import('../src/core/worker-pool.js');
    vi.mocked(pool.sessionReasoningControl).mockReset().mockReturnValue({ choices: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], pending: false });
    vi.mocked(pool.isSessionEffortChangeInFlight).mockReset().mockReturnValue(false);
    vi.mocked(pool.updateCodexCliEffort).mockReset();
    vi.mocked(pool.updateCodexCliEffort).mockResolvedValue({ status: 'future_only', reason: 'cli_next_turn' });
    vi.mocked(pool.setSessionReasoningEffort).mockClear();
    vi.mocked(pool.deliverEphemeralOrReply).mockClear();
    vi.mocked(pool.scheduleCardPatch).mockClear();
  });

  it.each(['codex-app', 'antigravity'] as const)('routes %s changes only for the rendered model', async cli => {
    const pool = await import('../src/core/worker-pool.js');
    vi.mocked(pool.updateCodexAppEffort).mockClear();
    vi.mocked(pool.setSessionReasoningEffort).mockReturnValue('saved');
    const { ds, data } = setup();
    ds.session.cliId = cli;
    Object.assign(data.action.value, { cli_id: cli, expected_model: 'old', expected_effort: 'low' });
    vi.mocked(pool.sessionReasoningControl).mockReturnValue({
      inline: { cli, model: 'new' }, choices: ['low', 'high'], selected: 'low', pending: false,
    });
    expect((await handleCardAction(data, depsWith(ds), LARK_APP_ID)).toast.type).toBe('warning');
    expect(pool.updateCodexAppEffort).not.toHaveBeenCalled();
    expect(pool.setSessionReasoningEffort).not.toHaveBeenCalled();
    data.action.value.expected_model = 'new';
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.updateCodexAppEffort).toHaveBeenCalledTimes(cli === 'codex-app' ? 1 : 0);
    expect(pool.setSessionReasoningEffort).toHaveBeenCalledTimes(cli === 'antigravity' ? 1 : 0);
    expect(pool.updateCodexCliEffort).not.toHaveBeenCalled();
  });

  it.each(['codex-app', 'antigravity'] as const)('only accepts the latest %s footer and never replaces the answer', async cli => {
    const pool = await import('../src/core/worker-pool.js');
    vi.mocked(pool.updateCodexAppEffort).mockClear();
    vi.mocked(pool.setSessionReasoningEffort).mockReturnValue('saved');
    const { ds, data } = setup();
    ds.session.cliId = cli;
    ds.streamCardId = 'om_work';
    ds.replyEffortTarget = { messageId: 'om_clicked', nonce: 'latest', workerGeneration: ds.workerGeneration,
      nativeId: ds.session.cliSessionId };
    data.action.value = { action: 'set_reasoning_effort', root_id: ROOT, session_id: SID, cli_id: cli,
      reply_effort_nonce: 'old', expected_model: 'm', expected_effort: 'low' };
    vi.mocked(pool.sessionReasoningControl).mockReturnValue({
      inline: { cli, model: 'm' }, choices: ['low', 'high'], selected: 'low', pending: false,
    });
    const click = () => handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect((await click()).toast.type).toBe('warning');
    data.action.value.reply_effort_nonce = 'latest';
    data.context.open_message_id = 'om_forward';
    expect((await click()).toast.type).toBe('warning');
    data.context.open_message_id = 'om_clicked';
    const response = await click();
    expect(response.toast.type).toBe(cli === 'codex-app' ? 'info' : 'success');
    expect(response.card).toBeUndefined();
    expect(pool.updateCodexAppEffort).toHaveBeenCalledTimes(cli === 'codex-app' ? 1 : 0);
    expect(pool.setSessionReasoningEffort).toHaveBeenCalledTimes(cli === 'antigravity' ? 1 : 0);
  });

  it.each(['codex-app', 'antigravity'] as const)('accepts a newer choice on the same latest %s reply without changing its frozen effort', async cli => {
    const pool = await import('../src/core/worker-pool.js');
    const { ds, data } = setup();
    ds.session.cliId = cli;
    ds.streamCardId = 'om_work';
    ds.replyEffortTarget = { messageId: 'om_clicked', nonce: 'latest', workerGeneration: ds.workerGeneration,
      nativeId: ds.session.cliSessionId };
    let selected: 'low' | 'medium' | 'high' = 'medium';
    vi.mocked(pool.sessionReasoningControl).mockImplementation(() => ({
      inline: { cli, model: 'm' }, choices: ['low', 'medium', 'high'], selected, pending: false,
    }));
    vi.mocked(pool.setSessionReasoningEffort).mockReset().mockImplementation((_ds, effort) => {
      selected = effort as typeof selected;
      return 'saved';
    });
    vi.mocked(pool.updateCodexAppEffort).mockReset().mockImplementation(async (_ds, effort) => {
      selected = effort as typeof selected;
      return { status: 'future_only' };
    });
    data.action.value = { action: 'set_reasoning_effort', root_id: ROOT, session_id: SID, cli_id: cli,
      reply_effort_nonce: 'latest', expected_model: 'm', expected_effort: 'medium' };
    data.action.option = 'low';
    expect((await handleCardAction(data, depsWith(ds), LARK_APP_ID)).toast.type)
      .toBe(cli === 'codex-app' ? 'info' : 'success');
    await vi.waitFor(() => expect(selected).toBe('low'));
    data.action.option = 'high';
    expect((await handleCardAction(data, depsWith(ds), LARK_APP_ID)).toast.type)
      .toBe(cli === 'codex-app' ? 'info' : 'success');
    await vi.waitFor(() => expect(selected).toBe('high'));
    expect(pool.updateCodexAppEffort).toHaveBeenCalledTimes(cli === 'codex-app' ? 2 : 0);
    expect(pool.setSessionReasoningEffort).toHaveBeenCalledTimes(cli === 'antigravity' ? 2 : 0);
  });

  it('reports a second Codex App choice as busy until the real in-flight receipt settles', async () => {
    const actual = await vi.importActual<typeof import('../src/core/worker-pool.js')>('../src/core/worker-pool.js');
    const pool = await import('../src/core/worker-pool.js');
    vi.mocked(pool.updateCodexAppEffort).mockReset().mockImplementation(actual.updateCodexAppEffort);
    vi.mocked(pool.isSessionEffortChangeInFlight).mockReset().mockImplementation(actual.isSessionEffortChangeInFlight);
    const { ds, data } = setup();
    const worker = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(), kill: vi.fn() });
    Object.assign(ds, {
      worker, workerReady: true, cliReady: true, workerGeneration: 1,
      activeModel: 'm', activeReasoningEffort: 'medium',
      initConfig: { cliId: 'codex-app', model: 'm', reasoningEffort: 'medium' },
    });
    Object.assign(ds.session, { cliId: 'codex-app', workerGeneration: 1, cliSessionId: 'native' });
    ds.streamCardId = 'om_work';
    ds.replyEffortTarget = { messageId: 'om_clicked', nonce: 'latest', workerGeneration: 1, nativeId: 'native' };
    vi.mocked(pool.sessionReasoningControl).mockReturnValue({
      inline: { cli: 'codex-app', model: 'm' }, choices: ['low', 'medium', 'high'], selected: 'medium', pending: false,
    });
    data.action.value = { action: 'set_reasoning_effort', root_id: ROOT, session_id: SID, cli_id: 'codex-app',
      reply_effort_nonce: 'latest', expected_model: 'm', expected_effort: 'medium' };
    const deps = depsWith(ds);
    data.action.option = 'low';
    expect((await handleCardAction(data, deps, LARK_APP_ID)).toast.type).toBe('info');
    expect(worker.send.mock.calls.map(call => call[0].effort)).toEqual(['low']);
    data.action.option = 'high';
    expect((await handleCardAction(data, deps, LARK_APP_ID)).toast.type).toBe('warning');
    expect(worker.send).toHaveBeenCalledTimes(1);
    const first = worker.send.mock.calls[0][0];
    worker.emit('message', { type: 'codex_app_effort_result', requestId: first.requestId, status: 'future_only' });
    await vi.waitFor(() => expect(ds.codexAppEffortConfirmed).toMatchObject({ effort: 'low' }));
    expect((await handleCardAction(data, deps, LARK_APP_ID)).toast.type).toBe('info');
    expect(worker.send.mock.calls.map(call => call[0].effort)).toEqual(['low', 'high']);
    const second = worker.send.mock.calls[1][0];
    worker.emit('message', { type: 'codex_app_effort_result', requestId: second.requestId, status: 'future_only' });
    await vi.waitFor(() => expect(ds.codexAppEffortConfirmed).toMatchObject({ effort: 'high' }));
    expect(worker.listenerCount('message')).toBe(0);
  });

  it.each([false, true])('rejects an earlier OnlyLoops dropdown after a pin-only change (suspended=%s)', async suspended => {
    const pool = await import('../src/core/worker-pool.js');
    vi.mocked(pool.updateOnlyLoopsEffort).mockClear();
    const { ds, data } = setup();
    ds.session.cliId = 'onlyloops';
    ds.session.reasoningEffort = 'high';
    if (suspended) { ds.worker = null; ds.session.suspendedColdResume = true; }
    data.action.value.expected_effort = 'high';
    data.action.option = 'medium';
    vi.mocked(pool.sessionReasoningControl).mockReturnValue({ choices: ['low', 'medium', 'high'], selected: 'low', pending: suspended, onlyloops: { modelPicker: !suspended } });
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(pool.updateOnlyLoopsEffort).not.toHaveBeenCalled();
    expect(pool.setSessionReasoningEffort).not.toHaveBeenCalled();
  });

  it('routes a running OnlyLoops card through ACP and accepts the first native session id', async () => {
    const pool = await import('../src/core/worker-pool.js');
    const { ds, data } = setup();
    ds.session.cliId = 'onlyloops';
    ds.session.reasoningEffort = 'high';
    data.action.value.expected_effort = 'low';
    vi.mocked(pool.sessionReasoningControl).mockReturnValue({ choices: ['low', 'medium', 'high'], selected: 'low', pending: false, onlyloops: { modelPicker: true } });
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('info');
    expect(pool.updateOnlyLoopsEffort).toHaveBeenCalledWith(ds, 'high', undefined, expect.any(Function), { source: 'card', setBy: OWNER });
    const verify = vi.mocked(pool.updateOnlyLoopsEffort).mock.calls.at(-1)![3]!;
    ds.session.cliSessionId = 'first';
    expect(verify()).toBe(true);
    ds.workerGeneration = 2;
    expect(verify()).toBe(false);
    expect(pool.updateCodexCliEffort).not.toHaveBeenCalled();
    expect(pool.setSessionReasoningEffort).not.toHaveBeenCalled();
  });

  it('keeps the cold-start preference path for suspended sessions', async () => {
    const { setSessionReasoningEffort } = await import('../src/core/worker-pool.js');
    vi.mocked(setSessionReasoningEffort).mockClear();
    const { ds, data } = setup();
    ds.worker = null;
    ds.session.suspendedColdResume = true;
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(setSessionReasoningEffort).toHaveBeenCalledWith(ds, 'high', expect.objectContaining({ source: 'card' }));
    expect(result).toMatchObject({ toast: { type: 'success' }, card: { type: 'raw' } });
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it('acknowledges a running-session selection before the native receipt, releasing the mutation gate', async () => {
    const pool = await import('../src/core/worker-pool.js');
    const { withBotTurnAdmission } = await import('../src/core/bot-turn-mutation-gate.js');
    let confirm!: (result: import('../src/types.js').CodexAppEffortResult) => void;
    vi.mocked(pool.updateCodexCliEffort).mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('info');
    expect(pool.updateCodexCliEffort).toHaveBeenCalledWith(ds, 'high', undefined, expect.any(Function), expect.objectContaining({ source: 'card' }));
    expect(pool.setSessionReasoningEffort).not.toHaveBeenCalled();
    expect(pool.deliverEphemeralOrReply).not.toHaveBeenCalled();
    expect(ds.session.reasoningEffort).toBe('ultra');
    expect(await withBotTurnAdmission(LARK_APP_ID, () => 'admitted')).toBe('admitted');
    confirm({ status: 'future_only', reason: 'cli_next_turn' });
    await vi.waitFor(() => expect(pool.deliverEphemeralOrReply).toHaveBeenCalledOnce());
    expect(pool.scheduleCardPatch).toHaveBeenCalledWith(ds, expect.any(String), undefined, { userInitiated: true });
    expect(sendWorkerSessionInputMock).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'error', 'invalid'] as const)('reports native %s without falling back to a saved preference', async status => {
    const pool = await import('../src/core/worker-pool.js');
    vi.mocked(pool.updateCodexCliEffort).mockResolvedValueOnce({ status });
    const { ds, data } = setup();
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    await vi.waitFor(() => expect(pool.deliverEphemeralOrReply).toHaveBeenCalledOnce());
    expect(pool.setSessionReasoningEffort).not.toHaveBeenCalled();
    expect(ds.session.reasoningEffort).toBe('ultra');
  });

  it('does not publish a delayed receipt onto a replacement worker', async () => {
    const pool = await import('../src/core/worker-pool.js');
    let confirm!: (result: import('../src/types.js').CodexAppEffortResult) => void;
    vi.mocked(pool.updateCodexCliEffort).mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    const { ds, data } = setup();
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    ds.worker = { killed: false } as any;
    confirm({ status: 'future_only', reason: 'cli_next_turn' });
    await Promise.resolve();
    expect(pool.deliverEphemeralOrReply).not.toHaveBeenCalled();
    expect(pool.scheduleCardPatch).not.toHaveBeenCalled();
  });

  function setupClaude() {
    const { ds, data } = setup();
    ds.session.cliId = 'claude-code';
    data.action.value.expected_effort = 'high';
    data.action.value.expected_model = 'opus';
    data.action.option = 'medium';
    return { ds, data };
  }

  it('saves a Claude card preference for restart without starting a Codex operation', async () => {
    const pool = await import('../src/core/worker-pool.js');
    vi.mocked(pool.sessionReasoningControl).mockReturnValueOnce({
      choices: ['high', 'medium'], selected: 'high', pending: false, claude: { model: 'opus' },
    });
    const { ds, data } = setupClaude();
    const deliver = vi.fn();
    const result = await handleCardAction(data, depsWith(ds, deliver), LARK_APP_ID);
    expect(result).toMatchObject({ toast: { type: 'success' }, card: { type: 'raw' } });
    expect(pool.setSessionReasoningEffort).toHaveBeenCalledWith(ds, 'medium', expect.objectContaining({ source: 'card' }));
    expect(pool.updateCodexCliEffort).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each(['model', 'nonce', 'override', 'permission'])('rejects Claude changes after a %s change', async change => {
    const pool = await import('../src/core/worker-pool.js');
    vi.mocked(pool.sessionReasoningControl).mockReturnValueOnce({
      choices: ['high', 'medium'], selected: 'high', pending: false,
      claude: { model: change === 'model' ? 'sonnet' : 'opus', disabledBy: change === 'override' ? 'env' : undefined },
    });
    const { ds, data } = setupClaude();
    if (change === 'nonce') data.action.value.card_nonce = 'old';
    if (change === 'permission') vi.mocked(canOperate).mockReturnValue(false);
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionReasoningEffort).not.toHaveBeenCalled();
    expect(pool.updateCodexCliEffort).not.toHaveBeenCalled();
  });

  it('repairs the clicked Claude card when the preference write fails', async () => {
    const pool = await import('../src/core/worker-pool.js');
    vi.mocked(pool.sessionReasoningControl).mockReturnValueOnce({
      choices: ['high', 'medium'], selected: 'high', pending: false, claude: { model: 'opus' },
    });
    vi.mocked(pool.setSessionReasoningEffort).mockImplementationOnce(() => { throw new Error('storage unavailable'); });
    const { ds, data } = setupClaude();
    expect(await handleCardAction(data, depsWith(ds), LARK_APP_ID))
      .toMatchObject({ toast: { type: 'warning' }, card: { type: 'raw' } });
    expect(ds.session.reasoningEffort).toBe('ultra');
    expect(pool.updateCodexCliEffort).not.toHaveBeenCalled();
  });

  it('rechecks Claude card authority after waiting for a bot admission to drain', async () => {
    const pool = await import('../src/core/worker-pool.js');
    const { withBotTurnAdmission } = await import('../src/core/bot-turn-mutation-gate.js');
    const { ds, data } = setupClaude();
    vi.mocked(pool.sessionReasoningControl).mockReturnValueOnce({
      choices: ['high', 'medium'], selected: 'high', pending: false, claude: { model: 'opus' },
    });
    const admitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const admission = withBotTurnAdmission(LARK_APP_ID, () => {
      admitted.resolve();
      return release.promise;
    });
    await admitted.promise;
    const authorityChecked = Promise.withResolvers<void>();
    vi.mocked(canOperate).mockImplementation(() => {
      authorityChecked.resolve();
      return true;
    });
    const action = handleCardAction(data, depsWith(ds), LARK_APP_ID);
    await authorityChecked.promise;
    vi.mocked(canOperate).mockReturnValue(false);
    release.resolve();
    await admission;
    expect(await action).toMatchObject({ toast: { type: 'warning' } });
    expect(pool.setSessionReasoningEffort).not.toHaveBeenCalled();
  });

  it.each(['nonce', 'session', 'message', 'selection', 'operator'])('rejects stale or unauthorized %s without mutation', async field => {
    const { setSessionReasoningEffort, updateCodexCliEffort } = await import('../src/core/worker-pool.js');
    vi.mocked(setSessionReasoningEffort).mockClear();
    const { ds, data } = setup();
    if (field === 'nonce') data.action.value.card_nonce = 'old';
    if (field === 'session') data.action.value.session_id = 'other';
    if (field === 'message') data.context.open_message_id = 'old';
    if (field === 'selection') data.action.value.expected_effort = 'low';
    if (field === 'operator') vi.mocked(canOperate).mockReturnValue(false);
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(setSessionReasoningEffort).not.toHaveBeenCalled();
    expect(updateCodexCliEffort).not.toHaveBeenCalled();
  });
});

// ─── toggle_idle_compact ──────────────────────────────────────────────────

describe('toggle_idle_compact card action', () => {
  function toggle(desired?: 'on' | 'off', clicked = 'om_clicked'): any {
    const data = actionData('toggle_idle_compact');
    if (desired) data.action.value.desired = desired;
    data.context.open_message_id = clicked;
    return data;
  }

  it('turns the session on, persists it, and re-renders the clicked live card', async () => {
    const store = await import('../src/services/session-store.js');
    vi.mocked(store.updateSession).mockClear();
    const ds = makeDs({ streamCardId: 'om_clicked' });
    const result = await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    expect(ds.session.idleAutoCompact).toEqual({ enabled: true });
    expect(store.updateSession).toHaveBeenCalledWith(ds.session);
    expect(result.toast.type).toBe('success');
    expect(result.toast.content).toContain('55');
    expect(result.card.type).toBe('raw');
  });

  it('turns it off; desired state makes stale-card double clicks idempotent', async () => {
    const ds = makeDs();
    await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    expect(ds.session.idleAutoCompact?.enabled).toBe(true);
    const result = await handleCardAction(toggle('off'), depsWith(ds), LARK_APP_ID);
    expect(ds.session.idleAutoCompact?.enabled).toBe(false);
    expect(result.toast.type).toBe('success');
    // A frozen (non-live) card only gets a toast.
    expect(result.card).toBeUndefined();
  });

  it('only changes the clicked session', async () => {
    const ds = makeDs();
    const other = makeDs({ sessionOverrides: { sessionId: 'sess-other' } });
    await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    expect(other.session.idleAutoCompact).toBeUndefined();
  });

  it('refuses unsupported CLIs without touching the session', async () => {
    for (const cliId of ['gemini', 'riff']) {
      const ds = makeDs({ sessionOverrides: { cliId } as any });
      const result = await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
      expect(result.toast.type, cliId).toBe('warning');
      expect(ds.session.idleAutoCompact, cliId).toBeUndefined();
    }
  });

  it('refuses adopted sessions', async () => {
    const ds = makeDs({ adoptedFrom: { cliId: 'claude-code' } as any });
    const result = await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(ds.session.idleAutoCompact).toBeUndefined();
  });

  it('rolls back the in-memory setting when the save fails', async () => {
    const store = await import('../src/services/session-store.js');
    vi.mocked(store.updateSession).mockImplementationOnce(() => { throw new Error('disk full'); });
    const ds = makeDs();
    const result = await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(ds.session.idleAutoCompact).toBeUndefined();
  });

  it('non-operators are refused with a toast and nothing changes', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const ds = makeDs();
    const result = await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(ds.session.idleAutoCompact).toBeUndefined();
    expect(sensitiveCardActionMeta('toggle_idle_compact')).toBeDefined();
  });
});

// ─── toggle_kimi_expiry_compact ───────────────────────────────────────────

describe('toggle_kimi_expiry_compact card action', () => {
  function toggle(desired?: 'on' | 'off', clicked = 'om_clicked'): any {
    const data = actionData('toggle_kimi_expiry_compact');
    if (desired) data.action.value.desired = desired;
    data.context.open_message_id = clicked;
    return data;
  }
  const kimiDs = (overrides: Parameters<typeof makeDs>[0] = {}) =>
    makeDs({ ...overrides, sessionOverrides: { cliId: 'kimi', ...overrides.sessionOverrides } as any });

  beforeEach(() => { sendKimiCacheExpiryAutoCompactSettingMock.mockClear(); });

  it('turns the session on, persists it, tells the live worker and re-renders the clicked live card', async () => {
    const store = await import('../src/services/session-store.js');
    vi.mocked(store.updateSession).mockClear();
    const ds = kimiDs({ streamCardId: 'om_clicked' });
    const result = await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    expect(ds.session.kimiCacheExpiryAutoCompact).toEqual({ enabled: true });
    expect(store.updateSession).toHaveBeenCalledWith(ds.session);
    expect(sendKimiCacheExpiryAutoCompactSettingMock).toHaveBeenCalledWith(ds, true);
    expect(result.toast.type).toBe('success');
    expect(result.card.type).toBe('raw');
  });

  it('turns it off; desired state makes stale-card double clicks idempotent', async () => {
    const ds = kimiDs();
    await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    expect(ds.session.kimiCacheExpiryAutoCompact).toEqual({ enabled: true });
    const result = await handleCardAction(toggle('off'), depsWith(ds), LARK_APP_ID);
    expect(ds.session.kimiCacheExpiryAutoCompact).toEqual({ enabled: false });
    expect(sendKimiCacheExpiryAutoCompactSettingMock).toHaveBeenLastCalledWith(ds, false);
    expect(result.toast.type).toBe('success');
    expect(result.card).toBeUndefined();
  });

  it('refuses every other CLI, adopted sessions and non-local backends without touching the session', async () => {
    for (const ds of [
      makeDs(),
      makeDs({ sessionOverrides: { cliId: 'codex' } as any }),
      kimiDs({ adoptedFrom: { cliId: 'kimi' } as any }),
      kimiDs({ sessionOverrides: { backendType: 'zmx' } as any }),
    ]) {
      const result = await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
      expect(result.toast.type).toBe('warning');
      expect(ds.session.kimiCacheExpiryAutoCompact).toBeUndefined();
    }
    expect(sendKimiCacheExpiryAutoCompactSettingMock).not.toHaveBeenCalled();
  });

  it('rolls back the in-memory setting and tells the worker nothing when the save fails', async () => {
    const store = await import('../src/services/session-store.js');
    const ds = kimiDs();
    await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    sendKimiCacheExpiryAutoCompactSettingMock.mockClear();
    vi.mocked(store.updateSession).mockImplementationOnce(() => { throw new Error('disk full'); });
    const result = await handleCardAction(toggle('off'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(ds.session.kimiCacheExpiryAutoCompact).toEqual({ enabled: true });
    expect(sendKimiCacheExpiryAutoCompactSettingMock).not.toHaveBeenCalled();
  });

  it('non-operators are refused with a toast and nothing changes', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const ds = kimiDs();
    const result = await handleCardAction(toggle('on'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(ds.session.kimiCacheExpiryAutoCompact).toBeUndefined();
    expect(sendKimiCacheExpiryAutoCompactSettingMock).not.toHaveBeenCalled();
  });
});

// ─── toggle_keys_panel ───────────────────────────────────────────────────

describe('toggle_keys_panel card action', () => {
  beforeEach(() => {
    vi.mocked(persistStreamCardState).mockClear();
  });

  function toggleAction(messageId = 'om_stream_card', nonce = 'nonce_live') {
    const data = actionData('toggle_keys_panel');
    data.context.open_message_id = messageId;
    data.action.value.card_nonce = nonce;
    return data;
  }

  /** The toggle button exactly as the real builder draws it, clicked on the live card. */
  function clickRenderedToggle(drawnOpen: boolean) {
    const card = JSON.parse(buildStreamingCard(
      SID, ROOT, '', 'title', '', 'idle' as never, 'claude-code', 'screenshot', 'nonce_live',
      undefined, false, false, undefined, undefined, undefined, false,
      undefined, undefined, undefined, undefined, undefined, [], false, undefined, drawnOpen,
    ));
    const toggle = card.elements
      .flatMap((element: any) => element.actions ?? [])
      .find((button: any) => button.value?.action === 'toggle_keys_panel');
    return {
      operator: { open_id: OWNER },
      action: { value: { ...toggle.value } },
      context: { open_message_id: 'om_stream_card' },
    };
  }

  function termKeysIn(node: any): string[] {
    if (!node || typeof node !== 'object') return [];
    const own = node.tag === 'button' && node.value?.action === 'term_action' ? [node.value.key] : [];
    return [...own, ...Object.values(node).flatMap(termKeysIn)];
  }

  it('flips the session flag, persists it, and rebuilds the card', async () => {
    const ds = makeDs({ streamCardNonce: 'nonce_live' });
    expect(ds.keysPanelOpen).toBeFalsy();
    const result = await handleCardAction(toggleAction(), depsWith(ds), LARK_APP_ID);
    expect(ds.keysPanelOpen).toBe(true);
    expect(persistStreamCardState).toHaveBeenCalledWith(ds);
    // scheduleCardPatch mock returns falsy → the rebuilt card rides the callback.
    expect(result).toBeDefined();
  });

  it('a double tap on the collapsed card leaves the grid open', async () => {
    const ds = makeDs({ streamCardNonce: 'nonce_live' });
    await handleCardAction(clickRenderedToggle(false), depsWith(ds), LARK_APP_ID);
    await handleCardAction(clickRenderedToggle(false), depsWith(ds), LARK_APP_ID);
    expect(ds.keysPanelOpen).toBe(true);
  });

  it('opens on the first click when the card was drawn collapsed while the session was open', async () => {
    const ds = makeDs({ keysPanelOpen: true, streamCardNonce: 'nonce_live' });
    await handleCardAction(clickRenderedToggle(false), depsWith(ds), LARK_APP_ID);
    expect(ds.keysPanelOpen).toBe(true);
    expect(persistStreamCardState).toHaveBeenCalledWith(ds);
  });

  it('collapses from the expanded card', async () => {
    const ds = makeDs({ keysPanelOpen: true, streamCardNonce: 'nonce_live' });
    await handleCardAction(clickRenderedToggle(true), depsWith(ds), LARK_APP_ID);
    expect(ds.keysPanelOpen).toBe(false);
  });

  it('keeps an open grid on the card re-rendered after a key press', async () => {
    const ds = makeDs({ keysPanelOpen: true, displayMode: 'screenshot', streamCardNonce: 'nonce_live' });
    const data = actionData('term_action');
    data.action.value.key = 'down';
    const card = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(sendWorkerSessionInputMock).toHaveBeenCalledWith(ds, { type: 'term_action', key: 'down' });
    expect(termKeysIn(card)).toHaveLength(11);
  });

  it('flips back on a second click', async () => {
    const ds = makeDs({ keysPanelOpen: true, streamCardNonce: 'nonce_live' });
    await handleCardAction(toggleAction(), depsWith(ds), LARK_APP_ID);
    expect(ds.keysPanelOpen).toBe(false);
  });

  it('refuses on a closed session without mutating state', async () => {
    const ds = makeDs({ sessionOverrides: { status: 'closed' } });
    const result = await handleCardAction(actionData('toggle_keys_panel'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(ds.keysPanelOpen).toBeFalsy();
  });

  it('rejects panel toggles in primary mode without changing local state', async () => {
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    try {
      const ds = makeDs({ streamCardNonce: 'nonce_live' });
      const result = await handleCardAction(toggleAction(), depsWith(ds), LARK_APP_ID);
      expect(result?.toast?.type).toBe('warning');
      expect(ds.keysPanelOpen).toBeFalsy();
      expect(persistStreamCardState).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects panel toggles from a non-operator', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const ds = makeDs({ streamCardNonce: 'nonce_live' });
    await handleCardAction(toggleAction(), depsWith(ds), LARK_APP_ID);
    expect(ds.keysPanelOpen).toBeFalsy();
    expect(persistStreamCardState).not.toHaveBeenCalled();
  });

  it('is registered behind the canOperate gate', () => {
    expect(sensitiveCardActionMeta('toggle_keys_panel')).toBeDefined();
  });

  it('reports a session that is no longer active', async () => {
    const result = await handleCardAction(toggleAction(), depsWith(undefined), LARK_APP_ID);
    expect(result?.toast.type).toBe('warning');
    expect(persistStreamCardState).not.toHaveBeenCalled();
  });

  it.each([
    ['om_old_card', 'nonce_live'],
    ['om_stream_card', 'nonce_old'],
  ])('keeps live state unchanged for stale card identity %s / %s', async (messageId, nonce) => {
    const ds = makeDs({ streamCardNonce: 'nonce_live' });
    const result = await handleCardAction(toggleAction(messageId, nonce), depsWith(ds), LARK_APP_ID);
    // Nothing will happen on this card, so the toast must not claim the click is being processed.
    expect(result?.toast?.type).toBe('warning');
    expect(ds.keysPanelOpen).toBeFalsy();
    expect(persistStreamCardState).not.toHaveBeenCalled();
  });
});

// ─── live-card command buttons (bots.json streamingCardCommandButtons) ───────

import {
  MAX_STREAMING_CARD_COMMAND_BUTTONS,
  claudeAdvisorModelDisplayName,
  normalizeClaudeAdvisorButtonModel,
  normalizeStreamingCardCommandButtons,
  parseStreamingCardCommandButtonsConfig,
  resolveStreamingCardCommandButtons,
  streamingCardCommandDigest,
} from '../src/im/lark/streaming-card-buttons.js';
import { getSessionWorkingDir } from '../src/core/session-manager.js';
import { isLocalCliCommand } from '../src/core/passthrough-commands.js';
import { cancelQueuedCardCommand, drainQueuedCardCommand, hasQueuedCardCommand } from '../src/core/card-command-queue.js';
import { t, localeForBot } from '../src/i18n/index.js';
import * as pool from '../src/core/worker-pool.js';

const ADVISOR = { label: '🧠 Advisor', command: '/advisor fable' };
function botWith(config: Record<string, unknown>) {
  return {
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', ...config },
    resolvedAllowedUsers: [], botName: 'testbot', botOpenId: 'ou_bot',
  } as any;
}

describe('streamingCardCommandButtons config', () => {
  it('bots.json keeps well-formed entries in order and caps the list', () => {
    const many = Array.from({ length: MAX_STREAMING_CARD_COMMAND_BUTTONS + 2 }, (_, i) => ({ label: `B${i}`, command: `/cmd${i}` }));
    const out = normalizeStreamingCardCommandButtons(many)!;
    expect(out).toEqual(many.slice(0, MAX_STREAMING_CARD_COMMAND_BUTTONS));
    expect(normalizeStreamingCardCommandButtons([{ label: ' 🧠 Advisor ', command: ' /advisor fable ' }])).toEqual([ADVISOR]);
  });

  it.each([
    ['not an array', 'x'],
    ['no label', [{ command: '/advisor fable' }]],
    ['label too long', [{ label: 'x'.repeat(25), command: '/advisor' }]],
    ['label with a newline', [{ label: 'a\nb', command: '/advisor' }]],
    ['not a slash command', [{ label: 'a', command: 'advisor fable' }]],
    ['upper-case command name', [{ label: 'a', command: '/Advisor fable' }]],
    ['multi-line command', [{ label: 'a', command: '/advisor fable\n/clear' }]],
    ['carriage return', [{ label: 'a', command: '/advisor fable\rx' }]],
    ['terminal control characters', [{ label: 'a', command: '/advisor fable\u001b[2J\u0003' }]],
    ['overlong command', [{ label: 'a', command: '/advisor ' + 'x'.repeat(200) }]],
  ])('bots.json drops %s; /botconfig refuses it', (_name, value) => {
    expect(normalizeStreamingCardCommandButtons(value)).toBeUndefined();
    expect(parseStreamingCardCommandButtonsConfig(value).ok).toBe(false);
  });

  it('/botconfig refuses a list with any bad entry instead of keeping the rest', () => {
    expect(parseStreamingCardCommandButtonsConfig([ADVISOR, { label: 'x', command: 'rm -rf /' }]).ok).toBe(false);
    const many = Array.from({ length: MAX_STREAMING_CARD_COMMAND_BUTTONS + 1 }, (_, i) => ({ label: `B${i}`, command: `/cmd${i}` }));
    expect(parseStreamingCardCommandButtonsConfig(many).ok).toBe(false);
    expect(parseStreamingCardCommandButtonsConfig([ADVISOR])).toEqual({ ok: true, value: [ADVISOR] });
  });

  it('fingerprints label and command together', () => {
    const d = streamingCardCommandDigest(ADVISOR);
    expect(streamingCardCommandDigest({ ...ADVISOR, command: '/advisor opus' })).not.toBe(d);
    expect(streamingCardCommandDigest({ ...ADVISOR, label: 'Advisor' })).not.toBe(d);
    expect(streamingCardCommandDigest({ ...ADVISOR })).toBe(d);
  });

  it('treats /advisor as a local CLI command (no model request)', () => {
    expect(isLocalCliCommand('/advisor fable')).toBe(true);
    expect(isLocalCliCommand('/advisor')).toBe(true);
  });
});

describe('Advisor picker settings (bots.json claudeAdvisorButton / claudeAdvisorButtonModel)', () => {
  it('the switch adds no command button: only the configured ones are offered', () => {
    for (const claudeAdvisorButton of [undefined, false, true]) {
      const config = { claudeAdvisorButton, claudeAdvisorButtonModel: 'fable', streamingCardCommandButtons: [ADVISOR] };
      expect(resolveStreamingCardCommandButtons(config)).toEqual([ADVISOR]);
    }
    const switchOnly = { claudeAdvisorButton: true, claudeAdvisorButtonModel: 'fable' };
    expect(resolveStreamingCardCommandButtons(switchOnly)).toEqual([]);
  });

  it('takes one model alias or id; nothing that could become another launch flag or command', () => {
    expect(normalizeClaudeAdvisorButtonModel('fable')).toBe('fable');
    expect(normalizeClaudeAdvisorButtonModel(' sonnet ')).toBe('sonnet');
    expect(normalizeClaudeAdvisorButtonModel('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(normalizeClaudeAdvisorButtonModel('opus[1m]')).toBe('opus[1m]');
    for (const bad of ['--dangerously-skip-permissions', '-p', 'fable; /clear', 'fable opus', '/advisor', '', 'x'.repeat(65), 'fable\n/clear', 42]) {
      expect(normalizeClaudeAdvisorButtonModel(bad)).toBeUndefined();
    }
  });

  it('names aliases capitalized and model ids as written', () => {
    expect(claudeAdvisorModelDisplayName('fable')).toBe('Fable');
    expect(claudeAdvisorModelDisplayName('FABLE')).toBe('Fable');
    expect(claudeAdvisorModelDisplayName('opus')).toBe('Opus');
    expect(claudeAdvisorModelDisplayName('sonnet-5-5')).toBe('sonnet-5-5');
    expect(claudeAdvisorModelDisplayName('claude-opus-5-5')).toBe('claude-opus-5-5');
  });
});

describe('Codex App details card action', () => {
  beforeEach(() => { vi.mocked(getBot).mockReturnValue(botWith({ cotEnabled: false })); });
  afterEach(() => { vi.mocked(getBot).mockReturnValue(botWith({})); });
  it('requires a current authorized click and sends only one native bubble after completion', async () => {
    expect(sensitiveCardActionMeta('open_execution_details')).toBeDefined();
    const ds = makeDs({ sessionOverrides: { cliId: 'codex-app' }, currentTurnId: 'om_task', streamCardNonce: 'abc' });
    const request = vi.fn(async () => ({ code: 0, data: { cot_id: 'cot1', message_id: 'om_native' } }));
    vi.mocked(getBotClient).mockReturnValue({ request } as any);
    deferCodexAppDetails(ds, { type: 'thinking_update', turnId: 'om_task', entries: [
      { kind: 'tool_call', id: 't', name: 'shell', args: '{"command":"bun test"}' },
    ] });
    finalizeCotMessage(ds, 'om_task', 'completed');
    ds.currentTurnId = undefined;
    const token = codexAppDetailsButton(ds)!.token;
    const data = actionData('open_execution_details');
    Object.assign(data.action.value, { detail_token: token, card_nonce: 'abc' });
    Object.assign(data.context, { open_chat_id: ds.chatId, open_message_id: ds.streamCardId });
    const click = (payload = data) => handleCardAction(payload, depsWith(ds), LARK_APP_ID);
    vi.mocked(canOperate).mockReturnValue(false);
    await click();
    vi.mocked(canOperate).mockReturnValue(true);
    for (const changes of [{ session_id: 'other' }, { card_nonce: 'other' }, { detail_token: 'other' }]) {
      await click({ ...data, action: { value: { ...data.action.value, ...changes } } });
    }
    for (const changes of [{ open_chat_id: 'other' }, { open_message_id: 'other' }]) {
      await click({ ...data, context: { ...data.context, ...changes } });
    }
    expect(request).not.toHaveBeenCalled();
    await Promise.all([click(), click()]);
    await vi.waitFor(() => expect(JSON.stringify(request.mock.calls)).toContain('RUN_FINISHED'));
    expect(request.mock.calls.filter((args: any[]) => args[0].method === 'POST')).toHaveLength(1);
  });
});

describe('run_card_command card action', () => {
  beforeEach(() => {
    vi.mocked(pool.streamingCardCommandButtonsFor).mockReset()
      .mockReturnValue([{ label: ADVISOR.label, digest: streamingCardCommandDigest(ADVISOR) }]);
    vi.mocked(getBot).mockReturnValue(botWith({ streamingCardCommandButtons: [ADVISOR] }));
  });
  afterEach(() => { vi.mocked(getBot).mockReturnValue(botWith({})); });

  function click(index: string = '0', digest: string = streamingCardCommandDigest(ADVISOR)) {
    const data = actionData('run_card_command');
    Object.assign(data.action.value, { command_index: index, command_digest: digest });
    return data;
  }
  const delivering = () => vi.fn((_ds: any, _cmd: string, opts: any) => { opts.onDelivered?.(); return true; });
  const text = (key: string, vars?: Record<string, string>) => t(key, vars, localeForBot(LARK_APP_ID));

  it('types the configured command through the passthrough path at a turn boundary', async () => {
    const ds = makeDs({ cliReady: true });
    const deliver = delivering();
    const result = await handleCardAction(click(), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![0]).toBe(ds);
    expect(deliver.mock.calls[0]![1]).toBe('/advisor fable');
    expect(deliver.mock.calls[0]![2]).toMatchObject({
      anchor: sessionAnchorId(ds), senderOpenId: OWNER, senderIsBot: false, messageId: 'om_clicked', replyRootId: ROOT,
    });
    expect(deliver.mock.calls[0]![2].turnId).toMatch(/^card-command-/);
    expect(result.toast).toEqual({ type: 'success', content: text('card.action.command_button_sent', { command: '/advisor fable' }) });
  });

  it('reads the command from live config, never from the card value', async () => {
    const ds = makeDs({ cliReady: true });
    const deliver = delivering();
    const data = click();
    data.action.value.command = '/clear';
    await handleCardAction(data, depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver.mock.calls[0]![1]).toBe('/advisor fable');
  });

  it.each([
    ['fingerprint changed', '0', 'deadbeef'],
    ['index out of range', '1', undefined],
    ['negative index', '-1', undefined],
    ['index not a number', 'x', undefined],
  ])('refuses a stale card (%s) without typing or queuing anything', async (_name, index, digest) => {
    liveSessionAtTurnBoundaryMock.mockReturnValue(false);
    const ds = makeDs({ cliReady: true });
    const deliver = delivering();
    const result = await handleCardAction(click(index, digest), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(hasQueuedCardCommand(ds)).toBe(false);
    expect(result.toast).toEqual({ type: 'warning', content: text('card.action.command_button_stale') });
  });

  it('refuses when this session no longer offers the button', async () => {
    vi.mocked(pool.streamingCardCommandButtonsFor).mockReturnValue(undefined);
    const ds = makeDs({ cliReady: true });
    const deliver = delivering();
    const result = await handleCardAction(click(), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'warning', content: text('card.action.command_button_stale') });
  });

  it('queues a click made mid-turn and types nothing into the running turn', async () => {
    liveSessionAtTurnBoundaryMock.mockReturnValue(false);
    const ds = makeDs({ cliReady: true });
    const deliver = delivering();
    const result = await handleCardAction(click(), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(hasQueuedCardCommand(ds)).toBe(true);
    expect(result.toast).toEqual({ type: 'info', content: text('card.action.command_button_queued', { command: '/advisor fable' }) });

    // Once the session is free the click is typed for the same person and card.
    liveSessionAtTurnBoundaryMock.mockReturnValue(true);
    const canOperateAtDrain = vi.fn(() => true);
    expect(drainQueuedCardCommand(ds, { isCurrent: () => true, canOperate: canOperateAtDrain, deliver, notifyDropped: vi.fn() }))
      .toBe('delivered');
    expect(canOperateAtDrain).toHaveBeenCalledWith(expect.objectContaining({ operatorOpenId: OWNER }));
    expect(deliver.mock.calls[0]![1]).toBe('/advisor fable');
    expect(deliver.mock.calls[0]![2]).toMatchObject({ senderOpenId: OWNER, messageId: 'om_clicked', replyRootId: ROOT });
  });

  it('a queued click belongs to the conversation it was made in', async () => {
    liveSessionAtTurnBoundaryMock.mockReturnValue(false);
    const ds = makeDs({ cliReady: true, sessionOverrides: { cliSessionId: 'native-1' } });
    const deliver = delivering();
    await handleCardAction(click(), depsWith(ds, deliver), LARK_APP_ID);
    ds.session.cliSessionId = 'native-2';
    const notifyDropped = vi.fn();
    expect(drainQueuedCardCommand(ds, { isCurrent: () => true, canOperate: () => true, deliver, notifyDropped })).toBe('dropped');
    expect(notifyDropped).toHaveBeenCalledWith(expect.objectContaining({ label: ADVISOR.label }), 'session_changed');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('a click at a turn boundary wins over one still queued', async () => {
    const ds = makeDs({ cliReady: true });
    const deliver = delivering();
    liveSessionAtTurnBoundaryMock.mockReturnValue(false);
    await handleCardAction(click(), depsWith(ds, deliver), LARK_APP_ID);
    expect(hasQueuedCardCommand(ds)).toBe(true);
    liveSessionAtTurnBoundaryMock.mockReturnValue(true);
    await handleCardAction(click(), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(hasQueuedCardCommand(ds)).toBe(false);
  });

  const COMPACT_BUTTON = { label: '🗜 压缩', command: '/compact' };
  function mockTwoButtons() {
    vi.mocked(pool.streamingCardCommandButtonsFor).mockReturnValue([
      { label: ADVISOR.label, digest: streamingCardCommandDigest(ADVISOR) },
      { label: COMPACT_BUTTON.label, digest: streamingCardCommandDigest(COMPACT_BUTTON) },
    ]);
    vi.mocked(getBot).mockReturnValue(botWith({ streamingCardCommandButtons: [ADVISOR, COMPACT_BUTTON] }));
  }
  const supersededText = (label: string) => text('card.action.command_button_queue_superseded', { label });

  it('notices the displaced clicker when a different queued button is replaced while busy', async () => {
    liveSessionAtTurnBoundaryMock.mockReturnValue(false);
    mockTwoButtons();
    const ds = makeDs({ cliReady: true });
    const deliver = delivering();
    const deps = depsWith(ds, deliver);
    await handleCardAction(click('0', streamingCardCommandDigest(ADVISOR)), deps, LARK_APP_ID);
    expect(hasQueuedCardCommand(ds)).toBe(true);
    await handleCardAction(click('1', streamingCardCommandDigest(COMPACT_BUTTON)), deps, LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(hasQueuedCardCommand(ds)).toBe(true);
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT, supersededText(ADVISOR.label), 'text', LARK_APP_ID);
  });

  it('notices the displaced queued click when a different button is delivered at the boundary', async () => {
    mockTwoButtons();
    const ds = makeDs({ cliReady: true });
    const deliver = delivering();
    const deps = depsWith(ds, deliver);
    liveSessionAtTurnBoundaryMock.mockReturnValue(false);
    await handleCardAction(click('0', streamingCardCommandDigest(ADVISOR)), deps, LARK_APP_ID);
    liveSessionAtTurnBoundaryMock.mockReturnValue(true);
    await handleCardAction(click('1', streamingCardCommandDigest(COMPACT_BUTTON)), deps, LARK_APP_ID);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![1]).toBe('/compact');
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT, supersededText(ADVISOR.label), 'text', LARK_APP_ID);
  });

  it('stays silent when the same button re-click replaces or supersedes the queued intent', async () => {
    const ds = makeDs({ cliReady: true });
    const deliver = delivering();
    const deps = depsWith(ds, deliver);
    liveSessionAtTurnBoundaryMock.mockReturnValue(false);
    await handleCardAction(click(), deps, LARK_APP_ID);
    await handleCardAction(click(), deps, LARK_APP_ID);
    expect(deps.sessionReply).not.toHaveBeenCalled();
    liveSessionAtTurnBoundaryMock.mockReturnValue(true);
    await handleCardAction(click(), deps, LARK_APP_ID);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deps.sessionReply).not.toHaveBeenCalled();
  });

  it('refuses without a live worker instead of queuing', async () => {
    liveSessionAtTurnBoundaryMock.mockReturnValue(false);
    const ds = makeDs({ cliReady: true, worker: null as any });
    const deliver = delivering();
    const result = await handleCardAction(click(), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(hasQueuedCardCommand(ds)).toBe(false);
    expect(result.toast).toEqual({ type: 'warning', content: text('card.action.command_button_no_worker') });
  });

  it('refuses during a transfer and for a gone session', async () => {
    isSessionTransferringMock.mockReturnValue(true);
    const deliver = delivering();
    expect((await handleCardAction(click(), depsWith(makeDs({ cliReady: true }), deliver), LARK_APP_ID)).toast.type).toBe('warning');
    isSessionTransferringMock.mockReturnValue(false);
    expect((await handleCardAction(click(), depsWith(undefined, deliver), LARK_APP_ID)).toast.type).toBe('warning');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('reports a refused or throwing delivery', async () => {
    const ds = makeDs({ cliReady: true });
    const failed = { type: 'warning', content: text('card.action.command_button_failed') };
    expect((await handleCardAction(click(), depsWith(ds, vi.fn(() => false)), LARK_APP_ID)).toast).toEqual(failed);
    const throwing = vi.fn(() => { throw new Error('ipc closed'); });
    expect((await handleCardAction(click(), depsWith(ds, throwing), LARK_APP_ID)).toast).toEqual(failed);
  });

  it('reports a delivery that throws after the CLI took the command as sent', async () => {
    const ds = makeDs({ cliReady: true });
    const tookThenThrew = vi.fn((_ds: any, _cmd: string, opts: any) => {
      opts.onDelivered?.();
      throw new Error('session store write failed');
    });
    expect((await handleCardAction(click(), depsWith(ds, tookThenThrew), LARK_APP_ID)).toast)
      .toEqual({ type: 'success', content: text('card.action.command_button_sent', { command: '/advisor fable' }) });
  });

  it('sits behind the canOperate gate', async () => {
    expect(sensitiveCardActionMeta('run_card_command')).toBeDefined();
    vi.mocked(canOperate).mockReturnValue(false);
    const deliver = delivering();
    await handleCardAction(click(), depsWith(makeDs({ cliReady: true }), deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
  });

  describe('Advisor clicks after the picker replaced the Advisor button', () => {
    const COMPACT = { label: 'Compact', command: '/compact' };
    // What the removed switch used to append after the configured buttons.
    const OLD_ADVISOR = { label: '🧠 Advisor · Fable', command: '/advisor fable' };
    function offerFromLiveConfig(config: Record<string, unknown>) {
      vi.mocked(getBot).mockReturnValue(botWith(config));
      // As the real helper does: this session's buttons come from live config.
      vi.mocked(pool.streamingCardCommandButtonsFor).mockImplementation((ds: any) =>
        resolveStreamingCardCommandButtons(getBot(ds.larkAppId).config)
          .map(button => ({ label: button.label, digest: streamingCardCommandDigest(button) })));
    }
    beforeEach(() => { vi.mocked(pool.scheduleClaudeAdvisorNoteRefresh).mockClear(); });

    it('the Advisor button on an old card types nothing, now or later, and says the button is out of date', async () => {
      offerFromLiveConfig({ claudeAdvisorButton: true, claudeAdvisorButtonModel: 'fable', streamingCardCommandButtons: [COMPACT] });
      for (const atBoundary of [true, false]) {
        liveSessionAtTurnBoundaryMock.mockReturnValue(atBoundary);
        const ds = makeDs({ cliReady: true });
        const deliver = delivering();
        const result = await handleCardAction(click('1', streamingCardCommandDigest(OLD_ADVISOR)), depsWith(ds, deliver), LARK_APP_ID);
        expect(deliver).not.toHaveBeenCalled();
        expect(hasQueuedCardCommand(ds)).toBe(false);
        expect(result.toast).toEqual({ type: 'warning', content: text('card.action.command_button_stale') });
      }
    });

    it('a configured /advisor button still types it; the card picks up the result only while the picker is on', async () => {
      offerFromLiveConfig({ claudeAdvisorButton: true, streamingCardCommandButtons: [COMPACT, ADVISOR] });
      const ds = makeDs({ cliReady: true });
      const deliver = delivering();
      const result = await handleCardAction(click('1', streamingCardCommandDigest(ADVISOR)), depsWith(ds, deliver), LARK_APP_ID);
      expect(deliver.mock.calls[0]![1]).toBe('/advisor fable');
      expect(result.toast).toEqual({ type: 'success', content: text('card.action.command_button_sent', { command: '/advisor fable' }) });
      expect(pool.scheduleClaudeAdvisorNoteRefresh).toHaveBeenCalledWith(ds);

      vi.mocked(pool.scheduleClaudeAdvisorNoteRefresh).mockClear();
      // Another command, a refused write, and the picker off: no pickup.
      await handleCardAction(click('0', streamingCardCommandDigest(COMPACT)), depsWith(makeDs({ cliReady: true }), delivering()), LARK_APP_ID);
      await handleCardAction(click('1', streamingCardCommandDigest(ADVISOR)), depsWith(makeDs({ cliReady: true }), vi.fn(() => false)), LARK_APP_ID);
      offerFromLiveConfig({ streamingCardCommandButtons: [COMPACT, ADVISOR] });
      const offDeliver = delivering();
      await handleCardAction(click('1', streamingCardCommandDigest(ADVISOR)), depsWith(makeDs({ cliReady: true }), offDeliver), LARK_APP_ID);
      expect(offDeliver.mock.calls[0]![1]).toBe('/advisor fable');
      expect(pool.scheduleClaudeAdvisorNoteRefresh).not.toHaveBeenCalled();
    });
  });
});

describe('Claude card effort with claudeEffortApplyNow', () => {
  const control = (pending: boolean, applyNow = true) => ({
    choices: ['high', 'medium'], selected: pending ? 'medium' : 'high', pending,
    claude: { model: 'opus', ...(applyNow ? { applyNow: true as const } : {}) },
  });
  const text = (key: string) => t(key, undefined, localeForBot(LARK_APP_ID));

  function setup(overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {}) {
    const ds = makeDs({
      streamCardId: 'om_clicked', streamCardNonce: 'nonce', lastScreenStatus: 'idle', cliReady: true,
      sessionOverrides: { cliId: 'claude-code', reasoningEffort: 'high', cliSessionId: 'native-1' },
      ...overrides,
    } as any);
    const data = actionData('set_reasoning_effort');
    Object.assign(data.action.value, { card_nonce: 'nonce', expected_effort: 'high', expected_model: 'opus' });
    data.action.option = 'medium';
    return { ds, data };
  }

  beforeEach(() => {
    vi.mocked(pool.sessionReasoningControl).mockReset()
      .mockReturnValueOnce(control(false) as any)   // callback gate, before the save
      .mockReturnValue(control(true) as any);       // after the save: the pick is pending
    vi.mocked(pool.setSessionReasoningEffort).mockReset().mockReturnValue('saved');
    vi.mocked(pool.requestSessionRestart).mockReset().mockReturnValue({ attemptId: 'a1', joined: false } as any);
    vi.mocked(pool.isSessionRestartInFlight).mockReset().mockReturnValue(false);
    vi.mocked(pool.updateCodexCliEffort).mockClear();
  });
  afterEach(() => {
    vi.mocked(pool.sessionReasoningControl).mockReset()
      .mockReturnValue({ choices: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] } as any);
  });

  it('saves for this session, then reloads the idle session in place', async () => {
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionReasoningEffort).toHaveBeenCalledWith(ds, 'medium', expect.objectContaining({ source: 'card' }));
    expect(pool.requestSessionRestart).toHaveBeenCalledTimes(1);
    const [target, observer, opts] = vi.mocked(pool.requestSessionRestart).mock.calls[0]!;
    expect(target).toBe(ds);
    expect(observer).toMatchObject({ source: 'card', notify: expect.any(Function) });
    // An effort reload must never replay unconfirmed input.
    expect(opts?.allowUnconfirmedActivationReplay).toBeUndefined();
    // A single-setting reload preserves the running process's Advisor launch
    // even when the Advisor picker switch is off (P2-1).
    expect(opts?.preserveClaudeAdvisor).toBe(true);
    expect(result).toMatchObject({ toast: { type: 'success', content: text('card.effort.claude_restarting') }, card: { type: 'raw' } });
    expect(pool.updateCodexCliEffort).not.toHaveBeenCalled();
  });

  it('keeps the save-only behaviour when the bot has not opted in', async () => {
    vi.mocked(pool.sessionReasoningControl).mockReset().mockReturnValue(control(false, false) as any);
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionReasoningEffort).toHaveBeenCalled();
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast.content).toBe(text('card.effort.claude_saved'));
  });

  it('does not reload while background tasks are running', async () => {
    const { ds, data } = setup({ backgroundTaskCount: 2 } as any);
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast.content).toBe(text('card.effort.claude_saved_background'));
  });

  it('does not reload while a zero-count Monitor hold is reported', async () => {
    const { ds, data } = setup({ lastScreenCotHoldForBackground: true } as any);
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast.content).toBe(text('card.effort.claude_saved_background'));
  });

  it('leaves a suspended session for its next cold resume', async () => {
    const { ds, data } = setup({ worker: null as any });
    ds.session.suspendedColdResume = true;
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionReasoningEffort).toHaveBeenCalled();
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast.content).toBe(text('card.effort.claude_saved'));
  });

  it('does not reload when the session already runs at that effort', async () => {
    vi.mocked(pool.sessionReasoningControl).mockReset().mockReturnValue(control(false) as any);
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast.content).toBe(text('card.effort.claude_unchanged'));
  });

  it.each([
    ['no native session to resume', () => setup({ sessionOverrides: { cliId: 'claude-code', reasoningEffort: 'high' } })],
    ['a restart already in flight', () => { vi.mocked(pool.isSessionRestartInFlight).mockReturnValue(true); return setup(); }],
  ])('falls back to save-only with %s', async (_name, make) => {
    const { ds, data } = make();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast.content).toBe(text('card.effort.claude_saved'));
  });

  it('falls back to save-only when the working directory is gone', async () => {
    vi.mocked(getSessionWorkingDir).mockReturnValue('/nonexistent-botmux-test-dir/xyz');
    try {
      const { ds, data } = setup();
      const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
      expect(pool.requestSessionRestart).not.toHaveBeenCalled();
      expect(result.toast.content).toBe(text('card.effort.claude_saved'));
    } finally { vi.mocked(getSessionWorkingDir).mockReturnValue('/tmp'); }
  });

  it.each([
    ['joined an in-flight attempt', { attemptId: 'a0', joined: true }],
    ['could not start', { attemptId: 'a2', joined: false, startFailure: { error: new Error('ipc') } }],
    ['was refused', undefined],
  ])('reports saved-for-later when the reload %s', async (_name, restart) => {
    vi.mocked(pool.requestSessionRestart).mockReturnValue(restart as any);
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).toHaveBeenCalledTimes(1);
    expect(result.toast.content).toBe(text('card.effort.claude_saved'));
  });

  it('does not reload over a command that has not settled yet', async () => {
    liveSessionAtTurnBoundaryMock.mockReturnValue(false);
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionReasoningEffort).toHaveBeenCalled();
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast.content).toBe(text('card.effort.claude_saved'));
  });

  it('does not reload when the save is refused', async () => {
    vi.mocked(pool.setSessionReasoningEffort).mockReturnValue('busy');
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast.type).toBe('warning');
  });
});

describe('Advisor picker on the live card (set_claude_advisor)', () => {
  const control = (selected: string, pending: boolean, extra: Record<string, unknown> = {}) =>
    ({ choices: ['default', 'on:fable', 'off'], selected, pending, ...extra });
  const text = (key: string) => t(key, undefined, localeForBot(LARK_APP_ID));

  function setup(overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {}) {
    const ds = makeDs({
      streamCardId: 'om_clicked', streamCardNonce: 'nonce', lastScreenStatus: 'idle', cliReady: true,
      sessionOverrides: { cliId: 'claude-code', cliSessionId: 'native-1' },
      ...overrides,
    } as any);
    const data = actionData('set_claude_advisor');
    Object.assign(data.action.value, { card_nonce: 'nonce', expected_advisor: 'default' });
    data.action.option = 'on:fable';
    return { ds, data };
  }

  beforeEach(() => {
    vi.mocked(pool.claudeAdvisorControl).mockReset()
      .mockReturnValueOnce(control('default', false) as any)   // the click's gate, before the save
      .mockReturnValue(control('on:fable', true) as any);      // after the save: the pick is pending
    vi.mocked(pool.setSessionClaudeAdvisor).mockReset().mockReturnValue('saved');
    vi.mocked(pool.requestSessionRestart).mockReset().mockReturnValue({ attemptId: 'a1', joined: false } as any);
    vi.mocked(pool.isSessionRestartInFlight).mockReset().mockReturnValue(false);
  });
  afterEach(() => { vi.mocked(pool.claudeAdvisorControl).mockReset().mockReturnValue(undefined); });

  it('saves the pick for this session, then reloads the idle session in place', async () => {
    const { ds, data } = setup();
    const sessionReply = vi.fn(async () => 'om_restart_card');
    const result = await handleCardAction(data, { ...depsWith(ds), sessionReply }, LARK_APP_ID);
    expect(pool.setSessionClaudeAdvisor).toHaveBeenCalledWith(ds, 'on:fable', { setBy: OWNER });
    expect(pool.requestSessionRestart).toHaveBeenCalledTimes(1);
    const [target, observer, opts] = vi.mocked(pool.requestSessionRestart).mock.calls[0]!;
    expect(target).toBe(ds);
    expect(observer).toMatchObject({ source: 'card', notify: expect.any(Function) });
    // A reload for a setting must never replay unconfirmed input, and is no
    // crash recovery (the worker keeps the conversation if the launch fails).
    expect(opts?.allowUnconfirmedActivationReplay).toBeUndefined();
    expect(opts).toMatchObject({ launchSettingChange: true });
    expect(result).toMatchObject({ toast: { type: 'success', content: text('card.advisor.restarting') }, card: { type: 'raw' } });
    // The reload's progress card goes into this session's thread.
    await (observer as any).notify('in_progress', 'a1');
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]![0]).toBe(ROOT);
    expect(sessionReply.mock.calls[0]![2]).toBe('interactive');
  });

  it.each([
    ['a turn still running', () => { liveSessionAtTurnBoundaryMock.mockReturnValue(false); return setup(); }],
    ['background tasks running', () => setup({ backgroundTaskCount: 1 } as any)],
    ['another restart in flight', () => { vi.mocked(pool.isSessionRestartInFlight).mockReturnValue(true); return setup(); }],
    ['input waiting to be typed', () => setup({ pendingRawInput: 'next message' } as any)],
  ])('keeps the pick and leaves the reload for the next turn boundary with %s', async (_name, make) => {
    const { ds, data } = make();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionClaudeAdvisor).toHaveBeenCalledWith(ds, 'on:fable', { setBy: OWNER });
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'success', content: text('card.advisor.saved_waiting') });
  });

  it('a session with no running process takes the pick at its next start', async () => {
    vi.mocked(pool.claudeAdvisorControl).mockReset()
      .mockReturnValueOnce(control('default', false, { nextStart: true }) as any)
      .mockReturnValue(control('on:fable', true, { nextStart: true }) as any);
    const { ds, data } = setup({ worker: null as any });
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionClaudeAdvisor).toHaveBeenCalled();
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'success', content: text('card.advisor.saved_next_start') });
  });

  it('without a conversation to resume, the pick waits for the next start instead of a reload into a new one', async () => {
    const { ds, data } = setup({ sessionOverrides: { cliId: 'claude-code' } });
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'success', content: text('card.advisor.saved_next_start') });
  });

  it.each([
    ['joined one already running', { attemptId: 'a0', joined: true }, 'card.advisor.saved_waiting'],
    ['was refused', undefined, 'card.advisor.saved_waiting'],
    ['could not start', { attemptId: 'a2', joined: false, startFailure: { error: new Error('ipc') } }, 'card.advisor.saved_next_start'],
  ])('reports the pick as kept when the reload %s', async (_name, restart, key) => {
    vi.mocked(pool.requestSessionRestart).mockReturnValue(restart as any);
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).toHaveBeenCalledTimes(1);
    expect(result.toast).toEqual({ type: 'success', content: text(key) });
  });

  it('picking a model again after its reload did not take asks for a new reload', async () => {
    // Saved state follows the picks; the process never reports carrying one.
    vi.mocked(pool.setSessionClaudeAdvisor).mockImplementation(((target: any, value: string) => {
      target.session.claudeAdvisorPick = value;
      return 'saved';
    }) as any);
    vi.mocked(pool.claudeAdvisorControl).mockReset().mockImplementation(((target: any) => {
      const selected = target.session.claudeAdvisorPick ?? 'default';
      return control(selected, selected !== 'default');
    }) as any);
    const { ds } = setup();
    const pick = async (option: string, expected: string) => {
      const data = actionData('set_claude_advisor');
      Object.assign(data.action.value, { card_nonce: 'nonce', expected_advisor: expected });
      data.action.option = option;
      return (await handleCardAction(data, depsWith(ds), LARK_APP_ID)).toast;
    };
    expect(await pick('on:fable', 'default')).toEqual({ type: 'success', content: text('card.advisor.restarting') });
    expect(await pick('default', 'on:fable')).toEqual({ type: 'success', content: text('card.advisor.unchanged') });
    expect(await pick('on:fable', 'default')).toEqual({ type: 'success', content: text('card.advisor.restarting') });
    expect(pool.requestSessionRestart).toHaveBeenCalledTimes(2);
  });

  it('picking what the process already runs reloads nothing', async () => {
    vi.mocked(pool.claudeAdvisorControl).mockReset()
      .mockReturnValueOnce(control('default', true) as any)
      .mockReturnValue(control('on:fable', false) as any);
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'success', content: text('card.advisor.unchanged') });
  });

  it('picking the pending choice again after its reload did not take asks for a new reload, saving nothing', async () => {
    // The session's real rule: the next start applies a pending choice whose one reload is spent.
    vi.mocked(pool.claudeAdvisorControl).mockReset().mockImplementation(((target: any) =>
      control('off', true, target.claudeAdvisorReloadRequested === 'off' ? { nextStart: true } : {})) as any);
    const { ds, data } = setup({ claudeAdvisorReloadRequested: 'off' } as any);
    Object.assign(data.action.value, { expected_advisor: 'off' });
    data.action.option = 'off';
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionClaudeAdvisor).not.toHaveBeenCalled();
    expect(pool.requestSessionRestart).toHaveBeenCalledTimes(1);
    expect(result.toast).toEqual({ type: 'success', content: text('card.advisor.restarting') });
  });

  it('picking back to what the process runs while a reload is on its way waits for it instead of saying nothing changed', async () => {
    vi.mocked(pool.claudeAdvisorControl).mockReset()
      .mockReturnValueOnce(control('off', true) as any)      // the click's gate: off picked, its reload on its way
      .mockReturnValue(control('default', false) as any);    // after the save: what the old process runs
    vi.mocked(pool.isSessionRestartInFlight).mockReturnValue(true);
    const { ds, data } = setup();
    Object.assign(data.action.value, { expected_advisor: 'off' });
    data.action.option = 'default';
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionClaudeAdvisor).toHaveBeenCalledWith(ds, 'default', { setBy: OWNER });
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'success', content: text('card.advisor.saved_waiting') });
  });

  it.each([
    ['the choice changed since the card was drawn', (data: any) => { data.action.value.expected_advisor = 'off'; }],
    ['a card from before the last repaint', (data: any) => { data.action.value.card_nonce = 'old-nonce'; }],
  ])('refuses a stale click (%s) without saving', async (_name, mutate) => {
    const { ds, data } = setup();
    mutate(data);
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionClaudeAdvisor).not.toHaveBeenCalled();
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'warning', content: text('card.advisor.stale') });
  });

  it('refuses when the session no longer offers the picker', async () => {
    vi.mocked(pool.claudeAdvisorControl).mockReset().mockReturnValue(undefined);
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionClaudeAdvisor).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'warning', content: text('card.advisor.unsupported') });
  });

  it.each(['invalid', 'busy', 'unsupported'] as const)('reports a save that came back %s, without reloading', async outcome => {
    vi.mocked(pool.setSessionClaudeAdvisor).mockReturnValue(outcome);
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'warning', content: text(`card.advisor.${outcome}`) });
  });

  it('reports a save the store refused, without reloading', async () => {
    vi.mocked(pool.setSessionClaudeAdvisor).mockImplementation(() => { throw new Error('session_advisor_changed'); });
    const { ds, data } = setup();
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
    expect(result.toast).toEqual({ type: 'warning', content: text('card.advisor.save_failed') });
  });

  it('sits behind the canOperate gate', async () => {
    expect(sensitiveCardActionMeta('set_claude_advisor')).toBeDefined();
    vi.mocked(canOperate).mockReturnValue(false);
    const { ds, data } = setup();
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(pool.setSessionClaudeAdvisor).not.toHaveBeenCalled();
    expect(pool.requestSessionRestart).not.toHaveBeenCalled();
  });
});

describe('live card rendering of command buttons and the apply-now effort note', () => {
  function build(options: { folded?: boolean; adopt?: boolean; usage?: any; hidden?: any[]; cli?: string } = {}) {
    return JSON.parse(buildStreamingCard(
      SID, ROOT, 'https://terminal.example.test/s/session', 'Task', '', 'idle', (options.cli ?? 'claude-code') as any,
      'hidden', 'nonce', undefined, options.adopt, true, 'zh', undefined, undefined, false, options.usage,
      undefined, undefined, undefined, undefined, options.hidden ?? [], false, undefined, false, undefined, options.folded,
    ));
  }
  function buttons(node: any): any[] {
    if (!node || typeof node !== 'object') return [];
    if (node.tag === 'button') return [node];
    return Object.values(node).flatMap(value => Array.isArray(value) ? value.flatMap(buttons) : buttons(value));
  }
  const usage = (extra: Record<string, unknown> = {}) => ({
    context: null, tokens: null,
    commandButtons: [{ label: ADVISOR.label, digest: streamingCardCommandDigest(ADVISOR) }],
    ...extra,
  });

  it('shows an opaque execution details button on the idle Codex App card only', () => {
    const details = { token: 'opaque', count: 3 };
    const offered = (cli: string, adopt = false) => buttons(build({ cli, adopt, usage: usage({ executionDetails: details }) }))
      .filter(b => b.value?.action === 'open_execution_details');
    for (const cli of ['codex', 'traex', 'claude-code']) expect(offered(cli)).toHaveLength(0);
    expect(offered('codex-app', true)).toHaveLength(0);
    expect(offered('codex-app')).toHaveLength(1);
    expect(offered('codex-app')[0].value).toMatchObject({ detail_token: 'opaque', card_nonce: 'nonce', session_id: SID });
    expect(offered('codex-app')[0].text.content).toContain(String(details.count));
  });
  const HIDDEN = ['output', 'compact', 'stop', 'substitute'];

  it('classic layout: the command button sits before close and carries no command text', () => {
    const card = build({ folded: false, usage: usage(), hidden: HIDDEN });
    const row = card.elements.find((e: any) => e.tag === 'action' && e.actions?.some((a: any) => a.value?.action === 'close'));
    expect(row.actions.map((b: any) => b.value?.action ?? 'terminal'))
      .toEqual(['terminal', 'get_write_link', 'run_card_command', 'restart', 'close']);
    const button = row.actions[2];
    expect(button.text.content).toBe(ADVISOR.label);
    expect(button.value).toMatchObject({ action: 'run_card_command', command_index: '0',
      command_digest: streamingCardCommandDigest(ADVISOR), session_id: SID, root_id: ROOT, card_nonce: 'nonce' });
    expect(JSON.stringify(button.value)).not.toContain('/advisor');
  });

  it('folded layout: the command button sits in the primary row before close', () => {
    const card = build({ folded: true, usage: usage(), hidden: HIDDEN });
    const primary = card.elements.find((e: any) => e.tag === 'action' && e.layout === 'flow');
    expect(primary.actions.map((b: any) => b.value?.action ?? 'terminal')).toEqual(['terminal', 'run_card_command', 'restart', 'close']);
    // The terminal entry is the first primary button and keeps the compact label.
    expect(primary.actions[0].text.content).toBe('🖥️ 终端');
    expect(primary.actions[0].type).toBe('primary');
  });

  it('renders no command button without configured buttons or for an adopted pane', () => {
    const extra = (card: any) => buttons(card).filter(b => b.value?.action === 'run_card_command');
    for (const folded of [false, true]) {
      expect(extra(build({ folded, usage: { context: null, tokens: null } }))).toHaveLength(0);
      expect(extra(build({ folded, usage: usage({ commandButtons: [] }) }))).toHaveLength(0);
    }
    expect(extra(build({ folded: false, usage: usage(), adopt: true }))).toHaveLength(0);
    // A remote CLI has no terminal to type into, whatever the snapshot says.
    for (const cli of ['riff', 'mojo', 'remote-runner']) {
      expect(extra(build({ folded: false, usage: usage(), cli }))).toHaveLength(0);
    }
  });

  it('shows the latest Advisor result right under the row holding the buttons, as plain text', () => {
    const on = usage({ advisorNote: { kind: 'on', name: 'Fable 5.2' } });
    const onNote = { tag: 'note', elements: [{ tag: 'plain_text', content: t('card.advisor.on', { name: 'Fable 5.2' }, 'zh') }] };
    const folded = build({ folded: true, usage: on, hidden: HIDDEN });
    const primaryAt = folded.elements.findIndex((e: any) => e.tag === 'action' && e.layout === 'flow');
    expect(folded.elements[primaryAt + 1]).toEqual(onNote);
    const classic = build({ folded: false, usage: on, hidden: HIDDEN });
    const rowAt = classic.elements.findIndex((e: any) => e.tag === 'action' && e.actions?.some((a: any) => a.value?.action === 'close'));
    expect(classic.elements[rowAt + 1]).toEqual(onNote);

    // The CLI's own words stay literal: no markdown, no mentions.
    const words = 'Advisor set to Fable 5.2 Note: **not** used yet <at id=all></at>';
    for (const layout of [true, false]) {
      const card = build({ folded: layout, usage: usage({ advisorNote: { kind: 'text', text: words } }), hidden: HIDDEN });
      expect(card.elements).toContainEqual({ tag: 'note', elements: [{ tag: 'plain_text', content: t('card.advisor.result', { text: words }, 'zh') }] });
    }
  });

  it('no Advisor line without a result, for an adopted pane or a remote CLI', () => {
    const line = t('card.advisor.on', { name: 'Fable 5.2' }, 'zh');
    const shows = (card: any) => JSON.stringify(card).includes(line);
    const on = usage({ advisorNote: { kind: 'on', name: 'Fable 5.2' } });
    for (const folded of [false, true]) {
      expect(shows(build({ folded, usage: usage() }))).toBe(false);
      expect(shows(build({ folded, usage: on, adopt: true }))).toBe(false);
      expect(shows(build({ folded, usage: on, cli: 'riff' }))).toBe(false);
      expect(shows(build({ folded, usage: on }))).toBe(true);
    }
  });

  it('says a pick applies now only when the bot opted in', () => {
    const effort = (claude: Record<string, unknown>, pending = false) => usage({
      reasoningEffort: 'high',
      reasoningControl: { choices: ['high', 'medium'], selected: 'high', pending, claude: { model: 'opus', ...claude } },
    });
    const json = (card: any) => JSON.stringify(card);
    expect(json(build({ folded: false, usage: effort({ applyNow: true }) }))).toContain(t('card.effort.claude_scope_apply_now', undefined, 'zh'));
    expect(json(build({ folded: false, usage: effort({}) }))).toContain(t('card.effort.claude_scope', undefined, 'zh'));
    expect(json(build({ folded: false, usage: effort({}) }))).not.toContain(t('card.effort.claude_scope_apply_now', undefined, 'zh'));
    expect(json(build({ folded: false, usage: effort({ applyNow: true }, true) }))).toContain(t('card.effort.claude_pending', undefined, 'zh'));
  });

  describe('the Advisor picker', () => {
    const picker = (extra: Record<string, unknown> = {}) => ({
      context: null, tokens: null,
      advisorControl: { choices: ['default', 'on:fable', 'off'], selected: 'default', pending: false, ...extra },
    });
    function advisorSelects(node: any): any[] {
      if (!node || typeof node !== 'object') return [];
      if (node.tag === 'select_static' && node.value?.action === 'set_claude_advisor') return [node];
      return Object.values(node).flatMap(value => Array.isArray(value) ? value.flatMap(advisorSelects) : advisorSelects(value));
    }

    it('offers follow-default / on with the bot model / off and shows the session choice, in both layouts', () => {
      for (const folded of [false, true]) {
        const selects = advisorSelects(build({ folded, usage: picker({ selected: 'on:fable' }), hidden: HIDDEN }));
        expect(selects).toHaveLength(1);
        const [select] = selects;
        expect(select.options.map((o: any) => o.value)).toEqual(['default', 'on:fable', 'off']);
        expect(select.initial_option).toBe('on:fable');
        expect(select.options[1].text.content).toContain('Fable');
        expect(select.value).toMatchObject({
          action: 'set_claude_advisor', session_id: SID, root_id: ROOT, card_nonce: 'nonce', expected_advisor: 'on:fable',
        });
      }
    });

    it('folded layout: the picker opens the more-actions panel even when nothing else is in it', () => {
      const hidden = [...HIDDEN, 'writeLink'];
      const panelOf = (card: any) => card.elements.find((e: any) => e.tag === 'collapsible_panel');
      // The terminal button lives in the primary row, so hiding output/writeLink
      // leaves the panel empty on a card without the advisor picker.
      expect(panelOf(build({ folded: true, usage: { context: null, tokens: null }, hidden }))).toBeUndefined();
      const panel = panelOf(build({ folded: true, usage: picker(), hidden }));
      expect(advisorSelects(panel)).toHaveLength(1);
    });

    it('says when a pick is waiting for a reload or for the next start', () => {
      for (const folded of [false, true]) {
        const json = (u: any) => JSON.stringify(build({ folded, usage: u, hidden: HIDDEN }));
        expect(json(picker())).toContain(t('card.advisor.scope', undefined, 'zh'));
        expect(json(picker({ pending: true }))).toContain(t('card.advisor.pending_reload', undefined, 'zh'));
        expect(json(picker({ pending: true, nextStart: true }))).toContain(t('card.advisor.pending_next_start', undefined, 'zh'));
      }
    });

    it('no picker without the control, for an adopted pane or a remote CLI', () => {
      for (const folded of [false, true]) {
        expect(advisorSelects(build({ folded, usage: { context: null, tokens: null } }))).toHaveLength(0);
        expect(advisorSelects(build({ folded, usage: picker(), adopt: true }))).toHaveLength(0);
        for (const cli of ['riff', 'mojo', 'remote-runner']) {
          expect(advisorSelects(build({ folded, usage: picker(), cli }))).toHaveLength(0);
        }
      }
    });
  });
});
