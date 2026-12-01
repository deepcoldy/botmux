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
import { describe, it, expect, beforeEach, vi } from 'vitest';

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
  createSession: vi.fn(),
  getSession: vi.fn(),
}));

const sendWorkerSessionInputMock = vi.fn();
const sendKimiCacheExpiryAutoCompactSettingMock = vi.fn(() => true);
const isSessionTransferringMock = vi.fn(() => false);
const sessionAcceptsDirectCommandMock = vi.fn(() => true);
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
  updateCodexCliEffort: vi.fn(async () => ({ status: 'future_only', reason: 'cli_next_turn' })),
  codexAppStopCardTarget: vi.fn(() => undefined),
  interruptCodexAppTurn: (...args: any[]) => interruptCodexAppTurnMock(...(args as [])),
  cancelQueuedWorkerTurn: vi.fn(async () => 'queued_removed'),
  forkWorker: vi.fn(),
  sendWorkerInput: vi.fn(),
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
  isSessionTransferring: (...args: any[]) => isSessionTransferringMock(...args),
  sessionAcceptsDirectCommand: (...args: any[]) => sessionAcceptsDirectCommandMock(...args),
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

vi.mock('../src/global-config.js', () => ({
  readGlobalConfig: vi.fn(() => ({})),
}));

// ─── Imports (after mocks) ────────────────────────────────────────────────

import { handleCardAction } from '../src/im/lark/card-handler.js';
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
  interruptCodexAppTurnMock.mockReset();
  interruptCodexAppTurnMock.mockResolvedValue('stale_turn');
  vi.mocked(codexAppStopCardTarget).mockReset();
  vi.mocked(codexAppStopCardTarget).mockReturnValue(undefined);
  vi.mocked(canOperate).mockReset();
  vi.mocked(canOperate).mockReturnValue(true);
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
      expect(sendWorkerSessionInputMock).toHaveBeenCalledWith(ds, { type: 'term_action', key: 'ctrlc' });
      expect(result.card).toBeUndefined();
      expect(update).toHaveBeenCalled();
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
  // mira/mir 把它当**普通用户消息**发给模型白烧一个 turn。router
  // （resolvePassthroughCommands）对这些 CLI 返回空集，handler 也必须拒——否则
  // 卡片侧闸门一旦再漏，这条路又会被打开（本次缺陷正是这么发生的）。
  it.each(['mira', 'mir', 'dsh', 'ebsd', 'codex-app'])(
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
    vi.mocked(pool.updateCodexCliEffort).mockReset();
    vi.mocked(pool.updateCodexCliEffort).mockResolvedValue({ status: 'future_only', reason: 'cli_next_turn' });
    vi.mocked(pool.setSessionReasoningEffort).mockClear();
    vi.mocked(pool.deliverEphemeralOrReply).mockClear();
    vi.mocked(pool.scheduleCardPatch).mockClear();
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
    for (const cliId of ['gemini', 'codex-app']) {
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
