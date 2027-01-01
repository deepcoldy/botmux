/**
 * Unit tests for the `close` streaming-card action's session-owner exception:
 *
 *   The human who opened a thread-scope session (session.ownerOpenId) may close
 *   it from the card with talk-only access. Everyone else without operate
 *   permission stays behind the silent canOperate block, sessions that are not
 *   "their own" (chat-scope sessions shared by the whole group, ownerless
 *   sessions) stay operator-only, and the exception covers no other action.
 *
 * Mocked surface follows card-handler-stop-compact.test.ts.
 *
 * Run: bun run test -- test/card-handler-close.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { withBotTurnAdmission } from '../src/core/bot-turn-mutation-gate.js';
import { t } from '../src/i18n/index.js';

// ─── Mocks (before importing the module under test) ───────────────────────

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
  replyMessage: vi.fn(),
  sendMessage: vi.fn(),
  sendUserMessage: vi.fn(),
  sendEphemeralCard: vi.fn(async () => 'om_eph'),
  deleteEphemeralCard: vi.fn(async () => true),
  getMessageDetail: vi.fn(),
  isHumanOpenId: vi.fn(() => true),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {},
  MessageUpdateExpiredError: class MessageUpdateExpiredError extends Error {},
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'cli_app_1', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  })),
  getAllBots: vi.fn(() => []),
  getOwnerOpenId: vi.fn(() => 'ou_admin'),
  getBotClient: vi.fn(),
}));

vi.mock('../src/services/bot-config-store.js', () => ({
  findConfigField: vi.fn(),
  applyConfigField: vi.fn(),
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
  updateSessionTag: vi.fn((_id: string, mutate: (current: any) => any) => ({ sessionTag: mutate(undefined) })),
  createSession: vi.fn(),
  getSession: vi.fn(),
}));

const closeSessionMock = vi.fn(async () => ({ ok: true, outcome: 'closed', alreadyClosed: false }));
const deliverEphemeralOrReplyMock = vi.fn(async (_ds: any, _who: string, card: string) => card);
const buildStreamingCardJsonMock = vi.fn(() => '{"elements":[]}');
const requestSessionRestartMock = vi.fn();

vi.mock('../src/core/worker-pool.js', () => ({
  forkWorker: vi.fn(),
  killWorker: vi.fn(),
  closeSession: (...args: any[]) => closeSessionMock(...(args as [])),
  hasPendingOrdinaryImInput: vi.fn(() => false),
  hasUnsettledAcceptedInput: vi.fn(() => false),
  rawInputSettled: vi.fn(() => true),
  sessionHasLiveWorkAfterTerminal: vi.fn(() => false),
  teardownAuthoritativePersistentBackingBeforeClose: vi.fn(),
  scheduleCardPatch: vi.fn(),
  parkStreamCard: vi.fn(),
  clearUsageLimitState: vi.fn(),
  cardUsageLimit: vi.fn(() => undefined),
  cachedStreamingCardStatus: vi.fn(() => 'idle'),
  cachedStreamCardLabel: vi.fn(() => undefined),
  streamingCardPresentationImageKey: vi.fn(() => undefined),
  displayableStreamingCardImageKey: vi.fn(() => undefined),
  writableTerminalLinkFor: vi.fn(() => undefined),
  workerHasInitialized: vi.fn(() => true),
  sessionSupportsWebTerminal: vi.fn(() => true),
  readableTerminalUrlFor: vi.fn(() => 'https://example.com/term'),
  liveReadableTerminalUrlFor: vi.fn(() => 'https://example.com/term'),
  resolvePrivateCardAudience: vi.fn(() => []),
  deliverWriteLinkCard: vi.fn(),
  deliverEphemeralOrReply: (...args: any[]) => deliverEphemeralOrReplyMock(...(args as [])),
  CARD_POSTING_SENTINEL: '__posting__',
  // The real lifecycle fence is exercised through the dashboard IPC integration;
  // this harness isolates the card caller's handling of a valid preserved result.
  canCommitStreamingCardPublication: vi.fn(() => true),
  requestSessionRestart: (...args: any[]) => requestSessionRestartMock(...(args as [])),
  isSessionTransferring: vi.fn(() => false),
  getDaemonStreamingCardUsageSnapshot: vi.fn(() => undefined),
  withActiveSessionKeyLock: vi.fn(async (_map: any, _key: string, action: () => any) => action()),
  buildStreamingCardJson: (...args: any[]) => buildStreamingCardJsonMock(...(args as [])),
  substituteCardControlFor: vi.fn(() => undefined),
  streamCardLabel: vi.fn(() => undefined),
  codexAppStopCardTarget: vi.fn(() => undefined),
  sendWorkerSessionInput: vi.fn(),
  dshRuntimeForSession: vi.fn(() => undefined),
  resumeProbeEnvForSession: vi.fn(() => undefined),
}));

vi.mock('../src/core/session-manager.js', () => ({
  getSessionWorkingDir: vi.fn(() => '/tmp'),
  buildNewTopicCliInput: vi.fn(() => ({ content: 'mock-prompt' })),
  getAvailableBots: vi.fn(async () => []),
  persistStreamCardState: vi.fn(),
  resumeSession: vi.fn(),
  rememberLastCliInput: vi.fn(),
  ensureSessionWhiteboard: vi.fn(),
}));

vi.mock('../src/core/terminal-url.js', async importOriginal => ({
  ...await importOriginal(),
  platformTerminalReadEntryActive: vi.fn(() => true),
}));
vi.mock('../src/core/dashboard-url.js', async importOriginal => ({
  ...await importOriginal(),
  buildPlatformDashboardLoginUrl: vi.fn((next: string) => `https://platform.example/open/machine-1?next=${encodeURIComponent(next)}`),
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

const globalConfigState = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('../src/global-config.js', () => ({
  readGlobalConfig: vi.fn(() => globalConfigState.value),
  readGlobalConfigBestEffort: vi.fn(() => globalConfigState.value),
}));

const legacyDelivery = vi.hoisted(() => ({
  deliver: vi.fn(async () => 'delivered' as const),
  schedule: vi.fn(),
}));
vi.mock('../src/core/legacy-tmates-delivery.js', () => ({
  deliverLegacyTMatesNoticeWithFallback: legacyDelivery.deliver,
  scheduleLegacyTMatesRetirementRetry: legacyDelivery.schedule,
}));

// ─── Imports (after mocks) ────────────────────────────────────────────────

import { handleCardAction } from '../src/im/lark/card-handler.js';
import {
  deleteMessage,
  replyMessage,
  sendEphemeralCard,
  sendMessage,
  sendUserMessage,
  updateMessage,
} from '../src/im/lark/client.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { readableTerminalUrlFor, sendWorkerSessionInput } from '../src/core/worker-pool.js';
import { canOperate, canTalk } from '../src/im/lark/event-dispatcher.js';
import { getBot } from '../src/bot-registry.js';
import { createSessionRotation } from '../src/core/session-rotate.js';
import * as sessionStore from '../src/services/session-store.js';
import { legacyTMatesResidualClause } from '../src/core/legacy-tmates.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';

const LARK_APP_ID = 'cli_app_1';
const BOT_CONFIG = { larkAppId: LARK_APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' };
const ADMIN = 'ou_admin_user';
const OWNER = 'ou_owner_user';
const BYSTANDER = 'ou_other_member';
const ROOT = 'om_root_close';
const SID = 'sess-close-1';

function makeDs(overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {}): DaemonSession {
  const { sessionOverrides, ...dsOverrides } = overrides;
  const session: Session = {
    sessionId: SID,
    chatId: 'oc_chat',
    rootMessageId: ROOT,
    title: 'close task',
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
    lastScreenStatus: 'idle',
    workerReady: true,
    workingDir: session.workingDir,
    streamCardId: 'om_stream_card',
    displayMode: 'hidden',
    ...dsOverrides,
  } as DaemonSession;
}

function actionData(action: string, clicker: string, unionId?: string): any {
  return {
    operator: { open_id: clicker, ...(unionId ? { union_id: unionId } : {}) },
    action: { value: { action, root_id: ROOT, session_id: SID } },
    context: { open_message_id: 'om_clicked' },
  };
}

function currentCardCloseData(ds: DaemonSession): any {
  const data = actionData('close', ADMIN);
  data.context.open_message_id = ds.streamCardId;
  return data;
}

function streamingRestartAction(clicker: string): any {
  const card = JSON.parse(buildStreamingCard(
    SID, ROOT, 'https://example.com/term', 'Restart task', '', 'working', 'claude-code',
    'hidden', 'restart-card-nonce', undefined, false, false, 'en',
  ));
  const primary = card.elements.find((element: any) => element.tag === 'action' && element.layout === 'flow');
  const restart = primary?.actions.find((button: any) => button.value?.action === 'restart');
  expect(restart?.value).toMatchObject({
    action: 'restart', root_id: ROOT, session_id: SID, cli_id: 'claude-code',
    stream_card_version: '1', card_nonce: 'restart-card-nonce',
  });
  return { operator: { open_id: clicker }, action: { value: restart.value }, context: { open_message_id: 'om_clicked' } };
}

function depsWith(ds: DaemonSession | undefined) {
  const activeSessions = new Map<string, DaemonSession>();
  if (ds) activeSessions.set(sessionKey(ROOT, LARK_APP_ID), ds);
  return {
    activeSessions,
    sessionReply: vi.fn(async () => 'om_reply'),
    lastRepoScan: new Map(),
  } as any;
}

function mockRefreshedStreamingCard() {
  buildStreamingCardJsonMock.mockImplementation((
    current: DaemonSession,
    _status?: Parameters<typeof buildStreamingCard>[5],
    closeBusy?: Parameters<typeof buildStreamingCard>[30],
  ) => buildStreamingCard(
    SID, ROOT, 'https://example.com/term', 'Busy task', '', current.lastScreenStatus ?? 'idle',
    'claude-code', 'hidden', undefined, undefined, false, false, 'zh', undefined, undefined,
    false, undefined, undefined, undefined, undefined,
    undefined, undefined, false, undefined, false, undefined, true,
    undefined, undefined, undefined, closeBusy,
  ));
}

function returnedCloseButton(result: any): any {
  return result.card.data.elements
    .filter((element: any) => element.tag === 'action')
    .flatMap((element: any) => element.actions ?? [])
    .find((button: any) => button.value?.action === 'close');
}

function expectZeroExtraMessages(deps: any) {
  expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
  expect(deps.sessionReply).not.toHaveBeenCalled();
  for (const mock of [deleteMessage, replyMessage, sendEphemeralCard, sendMessage, sendUserMessage, updateMessage]) {
    expect(vi.mocked(mock)).not.toHaveBeenCalled();
  }
}

function botWith(extraConfig: Record<string, unknown>) {
  vi.mocked(getBot).mockReturnValue({
    config: { ...BOT_CONFIG, ...extraConfig },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  } as any);
}

beforeEach(() => {
  globalConfigState.value = {};
  vi.mocked(sendWorkerSessionInput).mockClear();
  closeSessionMock.mockClear();
  deliverEphemeralOrReplyMock.mockClear();
  for (const mock of [deleteMessage, replyMessage, sendEphemeralCard, sendMessage, sendUserMessage, updateMessage]) {
    vi.mocked(mock).mockClear();
  }
  buildStreamingCardJsonMock.mockReset();
  buildStreamingCardJsonMock.mockReturnValue('{"elements":[]}');
  requestSessionRestartMock.mockClear();
  legacyDelivery.deliver.mockClear();
  legacyDelivery.schedule.mockClear();
  botWith({});
  vi.mocked(canTalk).mockReset();
  vi.mocked(canTalk).mockReturnValue(true);
  vi.mocked(canOperate).mockReset();
  // Only the admin has operate permission; everyone else is talk-only.
  vi.mocked(canOperate).mockImplementation((_app, _chat, openId) => openId === ADMIN);
});

// ─── session tag ───────────────────────────────────────────────────────────

describe('session tag card action', () => {
  it('runs the real nonce/owner state machine through handleCardAction', async () => {
    const ds = makeDs({ sessionOverrides: { sessionTag: {
      nonce: 'nonce-current', messageId: 'om_clicked',
      options: { options: [{ value: 'proj-a', text: 'Core service' }], toggles: [] },
      selection: { path: [], toggles: {} }, seq: 0,
      sentAt: '2026-11-28T00:00:00.000Z',
    } } });
    const data = actionData('session_tag_pick', OWNER);
    data.action.option = 'proj-a';
    data.action.value.nonce = 'nonce-current';
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(ds.session.sessionTag).toMatchObject({
      selection: { path: ['proj-a'] }, seq: 1,
      // The Bot is deliberately not configured in this fixture: the callback
      // records the choice and visibly reports non-delivery, without spawning.
      failedSeq: 1,
    });
    expect(result?.card?.type).toBe('raw');
  });

  it('forwards the Lark-verified operator union_id so a non-owner union-trust leg can operate', async () => {
    const ds = makeDs({ sessionOverrides: { sessionTag: {
      nonce: 'nonce-current', messageId: 'om_clicked',
      options: { options: [{ value: 'proj-a', text: 'Core service' }], toggles: [] },
      selection: { path: [], toggles: {} }, seq: 0,
      sentAt: '2026-11-28T00:00:00.000Z',
    } } });
    const data = actionData('session_tag_pick', BYSTANDER, 'on_trusted_union');
    data.action.option = 'proj-a';
    data.action.value.nonce = 'nonce-current';
    vi.mocked(canOperate).mockImplementation(
      (_app, _chat, openId, unionId) => openId === ADMIN || unionId === 'on_trusted_union',
    );
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(canOperate).toHaveBeenCalledWith(LARK_APP_ID, 'oc_chat', BYSTANDER, 'on_trusted_union');
    expect(ds.session.sessionTag).toMatchObject({ selection: { path: ['proj-a'] }, seq: 1 });
    expect(result?.card?.type).toBe('raw');
  });
});

// ─── close ────────────────────────────────────────────────────────────────

describe('close card action', () => {
  it('returns a warning and lets another topic in while earlier attachment preparation continues', async () => {
    const ds = makeDs();
    const file = Promise.withResolvers<void>();
    const preparing = withBotTurnAdmission(LARK_APP_ID, () => file.promise);
    vi.useFakeTimers();
    const result = vi.fn();
    const close = handleCardAction(actionData('close', ADMIN), depsWith(ds), LARK_APP_ID).then(result);
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(result).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toast: { type: 'warning', content: expect.any(String) } }));
      const nextTopic = vi.fn();
      await withBotTurnAdmission(LARK_APP_ID, nextTopic);
      expect(nextTopic).toHaveBeenCalledOnce();
      expect(closeSessionMock).not.toHaveBeenCalled();
    } finally {
      file.resolve();
      await preparing;
      vi.useRealTimers();
      await close;
    }
    expect(closeSessionMock).not.toHaveBeenCalled();
    await handleCardAction(actionData('close', ADMIN), depsWith(ds), LARK_APP_ID);
    expect(closeSessionMock).toHaveBeenCalledOnce();
  });

  it('bounds the adopt-card disconnect button the same way while preparation holds the gate', async () => {
    const ds = makeDs({ adoptedFrom: 'tmux:botmux-src' });
    const file = Promise.withResolvers<void>();
    const preparing = withBotTurnAdmission(LARK_APP_ID, () => file.promise);
    vi.useFakeTimers();
    const result = vi.fn();
    const disconnect = handleCardAction(actionData('disconnect', ADMIN), depsWith(ds), LARK_APP_ID).then(result);
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(result).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toast: { type: 'warning', content: expect.any(String) } }));
      const nextTopic = vi.fn();
      await withBotTurnAdmission(LARK_APP_ID, nextTopic);
      expect(nextTopic).toHaveBeenCalledOnce();
      expect(closeSessionMock).not.toHaveBeenCalled();
    } finally {
      file.resolve();
      await preparing;
      vi.useRealTimers();
      await disconnect;
    }
    expect(closeSessionMock).not.toHaveBeenCalled();
    await handleCardAction(actionData('disconnect', ADMIN), depsWith(ds), LARK_APP_ID);
    expect(closeSessionMock).toHaveBeenCalledOnce();
  });

  it('closes the session for a talk-only session owner and hands them the closed card', async () => {
    const ds = makeDs();
    const result = await handleCardAction(actionData('close', OWNER), depsWith(ds), LARK_APP_ID);

    expect(closeSessionMock).toHaveBeenCalledTimes(1);
    expect(closeSessionMock.mock.calls[0][0]).toBe(SID);
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledWith(ds, OWNER, expect.any(String), 'interactive', expect.any(Function));
    expect(result).toBeUndefined();
  });

  it('closes the session for an operator who is not the owner', async () => {
    const ds = makeDs();
    await handleCardAction(actionData('close', ADMIN), depsWith(ds), LARK_APP_ID);

    expect(closeSessionMock).toHaveBeenCalledWith(SID, expect.anything());
  });

  it('reconciles the legacy TMates outbox after a card close without treating the toast as an IM ack', async () => {
    closeSessionMock.mockResolvedValueOnce({
      ok: true,
      outcome: 'closed_with_residual',
      alreadyClosed: false,
      residual: { reason: 'legacy_tmates_integration_removed', taskId: '123456' },
    });

    const result = await handleCardAction(actionData('close', ADMIN), depsWith(makeDs()), LARK_APP_ID);

    expect(result).toMatchObject({ toast: { type: 'warning' } });
    expect(legacyDelivery.schedule).toHaveBeenCalledExactlyOnceWith(SID);
    expect(legacyDelivery.deliver).not.toHaveBeenCalled();
  });

  it('lets a direct-message user close the session they opened', async () => {
    const ds = makeDs({
      sessionOverrides: { chatType: 'p2p' },
      chatType: 'p2p',
    });
    await handleCardAction(actionData('close', OWNER), depsWith(ds), LARK_APP_ID);

    expect(closeSessionMock).toHaveBeenCalledWith(SID, expect.anything());
  });

  it('stays operator-only for a direct-message chat shared across the whole conversation', async () => {
    const ds = makeDs({
      sessionOverrides: { chatType: 'p2p', scope: 'chat' },
      chatType: 'p2p',
      scope: 'chat',
    });
    const result = await handleCardAction(actionData('close', OWNER), depsWith(ds), LARK_APP_ID);

    expect(result).toBeUndefined();
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('does not re-check talk permission: an owner who can no longer talk can still close their own session', async () => {
    vi.mocked(canTalk).mockReturnValue(false);
    await handleCardAction(actionData('close', OWNER), depsWith(makeDs()), LARK_APP_ID);

    expect(canTalk).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith(SID, expect.anything());
  });

  it('closes through the reply-card menu confirm button for the session owner', async () => {
    botWith({ replyCardActions: true });
    const data = actionData('close', OWNER);
    data.action.value.menu_reply_card = '1';
    await handleCardAction(data, depsWith(makeDs()), LARK_APP_ID);

    expect(closeSessionMock).toHaveBeenCalledWith(SID, expect.anything());
  });

  it('closes a busy session immediately when the native dialog already confirmed it', async () => {
    const ds = makeDs({ lastScreenStatus: 'working', backgroundTaskCount: 2 });
    const data = actionData('close', ADMIN);
    data.action.value.confirm_busy = '1';
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);

    expect(closeSessionMock).toHaveBeenCalledExactlyOnceWith(SID, expect.anything());
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledOnce();
    expect(deliverEphemeralOrReplyMock.mock.calls[0][2]).not.toContain('确认关闭忙态会话');
  });

  it.each(['idle', 'working'] as const)('treats cancellation on an already-sent legacy card as a no-op while %s', async status => {
    const ds = makeDs({ lastScreenStatus: status });
    const deps = depsWith(ds);
    const data = actionData('close', ADMIN);
    data.action.value.busy_close_cancel = '1';
    await handleCardAction(data, deps, LARK_APP_ID);

    expect(closeSessionMock).not.toHaveBeenCalled();
    expectZeroExtraMessages(deps);
  });

  it('refreshes a stale idle-card click in place with a native-confirm close button and zero extra messages', async () => {
    const ds = makeDs({ lastScreenStatus: 'working' });
    const deps = depsWith(ds);
    mockRefreshedStreamingCard();
    const result = await handleCardAction(currentCardCloseData(ds), deps, LARK_APP_ID);

    expect(closeSessionMock).not.toHaveBeenCalled();
    expectZeroExtraMessages(deps);
    expect(result.toast).toMatchObject({ type: 'warning' });
    expect(result.toast.content).toContain(t('card.close_busy.reason_main', undefined, 'zh'));
    const close = returnedCloseButton(result);
    expect(close.value).toMatchObject({ action: 'close', confirm_busy: '1' });
    expect(close.confirm.text.content).toContain(t('card.close_busy.reason_main', undefined, 'zh'));
  });

  it('refreshes a background-only busy card without sending a confirmation card', async () => {
    const ds = makeDs({ lastScreenStatus: 'idle', backgroundTaskCount: 3 });
    const deps = depsWith(ds);
    mockRefreshedStreamingCard();
    const result = await handleCardAction(currentCardCloseData(ds), deps, LARK_APP_ID);

    expect(closeSessionMock).not.toHaveBeenCalled();
    expectZeroExtraMessages(deps);
    expect(result.toast.content).toContain(t('card.close_busy.reason_background', { count: 3 }, 'zh'));
    const close = returnedCloseButton(result);
    expect(close.value.confirm_busy).toBe('1');
    expect(close.confirm.text.content).toContain(t('card.close_busy.reason_background', { count: 3 }, 'zh'));
    expect(close.confirm.text.content).not.toContain(t('card.close_busy.reason_main', undefined, 'zh'));
  });

  it('carries native confirmation onto the refreshed card when only daemon-queued input makes an idle screen busy', async () => {
    const ds = makeDs({ lastScreenStatus: 'idle', pendingPrompt: 'queued follow-up' });
    const deps = depsWith(ds);
    mockRefreshedStreamingCard();
    const result = await handleCardAction(currentCardCloseData(ds), deps, LARK_APP_ID);

    expect(closeSessionMock).not.toHaveBeenCalled();
    expectZeroExtraMessages(deps);
    const close = returnedCloseButton(result);
    expect(close.value.confirm_busy).toBe('1');
    expect(close.confirm.text.content).toContain(t('card.close_busy.reason_queued', undefined, 'zh'));
  });

  it('closes when the refreshed card is clicked again after native confirmation', async () => {
    const ds = makeDs({ lastScreenStatus: 'working' });
    const deps = depsWith(ds);
    mockRefreshedStreamingCard();
    const first = await handleCardAction(currentCardCloseData(ds), deps, LARK_APP_ID);
    expect(closeSessionMock).not.toHaveBeenCalled();
    expectZeroExtraMessages(deps);
    const close = returnedCloseButton(first);

    await handleCardAction({
      operator: { open_id: ADMIN },
      action: { value: close.value },
      context: { open_message_id: 'om_clicked' },
    }, deps, LARK_APP_ID);

    expect(closeSessionMock).toHaveBeenCalledExactlyOnceWith(SID, expect.anything());
  });

  it('returns only a warning toast for an unconfirmed private snapshot, then honors native confirmation', async () => {
    const ds = makeDs({ lastScreenStatus: 'working' });
    const deps = depsWith(ds);
    const data = actionData('close', ADMIN);
    data.action.value.visibility = 'private';
    const result = await handleCardAction(data, deps, LARK_APP_ID);

    expect(result.toast.type).toBe('warning');
    expect(result.card).toBeUndefined();
    expect(closeSessionMock).not.toHaveBeenCalled();
    expectZeroExtraMessages(deps);

    data.action.value.confirm_busy = '1';
    await handleCardAction(data, deps, LARK_APP_ID);
    expect(closeSessionMock).toHaveBeenCalledExactlyOnceWith(SID, expect.anything());
  });

  it('does not claim to patch an unmarked historical card whose delivery channel is unknown', async () => {
    const ds = makeDs({ lastScreenStatus: 'working' });
    const deps = depsWith(ds);
    const result = await handleCardAction(actionData('close', ADMIN), deps, LARK_APP_ID);

    expect(result.toast.type).toBe('warning');
    expect(result.card).toBeUndefined();
    expect(closeSessionMock).not.toHaveBeenCalled();
    expectZeroExtraMessages(deps);
  });

  it('re-evaluates busy state after waiting for the turn-admission gate', async () => {
    const ds = makeDs();
    const file = Promise.withResolvers<void>();
    const preparing = withBotTurnAdmission(LARK_APP_ID, () => file.promise);
    vi.useFakeTimers();
    const deps = depsWith(ds);
    mockRefreshedStreamingCard();
    const close = handleCardAction(currentCardCloseData(ds), deps, LARK_APP_ID);
    try {
      await vi.advanceTimersByTimeAsync(500);
      ds.lastScreenStatus = 'working';
      file.resolve();
      await preparing;
      await vi.advanceTimersByTimeAsync(0);
      const result = await close;
      expect(result.toast.type).toBe('warning');
      expect(returnedCloseButton(result).value.confirm_busy).toBe('1');
      expect(closeSessionMock).not.toHaveBeenCalled();
      expectZeroExtraMessages(deps);
    } finally {
      file.resolve();
      await preparing;
      vi.useRealTimers();
    }
  });

  it('is silently blocked for a talk-only member who did not open the session', async () => {
    const result = await handleCardAction(actionData('close', BYSTANDER), depsWith(makeDs()), LARK_APP_ID);

    expect(result).toBeUndefined();
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('stays operator-only for a chat-scope session shared by the whole group', async () => {
    const ds = makeDs({
      sessionOverrides: { scope: 'chat' },
      scope: 'chat',
    });
    const result = await handleCardAction(actionData('close', OWNER), depsWith(ds), LARK_APP_ID);

    expect(result).toBeUndefined();
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('stays operator-only when the live session is chat-scope but the stored row still says thread', async () => {
    const ds = makeDs({ scope: 'chat', sessionOverrides: { scope: 'thread' } });
    const result = await handleCardAction(actionData('close', OWNER), depsWith(ds), LARK_APP_ID);

    expect(result).toBeUndefined();
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('falls back to the stored row when the live session carries no scope', async () => {
    const ds = makeDs({ scope: undefined, sessionOverrides: { scope: 'thread' } });
    await handleCardAction(actionData('close', OWNER), depsWith(ds), LARK_APP_ID);

    expect(closeSessionMock).toHaveBeenCalledWith(SID, expect.anything());
  });

  it('stays operator-only for a shared adopt session, where close means disconnecting an external CLI', async () => {
    const ds = makeDs({ adoptedFrom: 'tmux:botmux-src' });
    const result = await handleCardAction(actionData('close', OWNER), depsWith(ds), LARK_APP_ID);

    expect(result).toBeUndefined();
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('stays operator-only for a session without a human owner', async () => {
    const ds = makeDs({ sessionOverrides: { ownerOpenId: undefined } });
    const result = await handleCardAction(actionData('close', OWNER), depsWith(ds), LARK_APP_ID);

    expect(result).toBeUndefined();
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('does not reach the session owner exception through a card whose session is already gone', async () => {
    const result = await handleCardAction(actionData('close', OWNER), depsWith(undefined), LARK_APP_ID);

    expect(result).toBeUndefined();
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('shows the shared migration diagnostic when card resume refuses a legacy TMates row', async () => {
    const { resumeSession } = await import('../src/core/session-manager.js');
    vi.mocked(resumeSession).mockResolvedValueOnce({ ok: false, error: 'legacy_tmates_retirement' });
    const deps = depsWith(makeDs());

    await handleCardAction(actionData('resume', ADMIN), deps, LARK_APP_ID);

    expect(deps.sessionReply).toHaveBeenCalledExactlyOnceWith(ROOT, `⚠️ ${legacyTMatesResidualClause()}`, undefined, LARK_APP_ID);
  });

  it('acknowledges a successful resume while an owner-DM identity conflict preserves the card', async () => {
    const { resumeSession } = await import('../src/core/session-manager.js');
    const ds = makeDs({
      streamCardNonce: 'runtime-conflict-nonce',
      sessionOverrides: {
        ownerDmStreamCard: {
          messageId: 'om_stream_card', turnId: 'om_owner_turn', ownerOpenId: OWNER, nonce: 'persisted-proof-nonce',
        },
      },
    });
    vi.mocked(resumeSession).mockResolvedValueOnce({ ok: true, ds });
    const deps = depsWith(ds);

    const ack = await handleCardAction(actionData('resume', ADMIN), deps, LARK_APP_ID);
    expect(ack).toBeUndefined();
    await vi.waitFor(() => expect(deliverEphemeralOrReplyMock).toHaveBeenCalledTimes(1));

    expect(ds.session.status).toBe('active');
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledWith(
      ds, ADMIN, expect.any(String), 'text', expect.any(Function),
    );
    // The only visible write is the text recovery notice: no public interactive
    // successor, PATCH, or withdrawal of the preserved private predecessor.
    expect(deps.sessionReply).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
    expect(deleteMessage).not.toHaveBeenCalled();
  });

  it('keeps restart operator-only for the session owner', async () => {
    const ds = makeDs();
    const result = await handleCardAction(actionData('restart', OWNER), depsWith(ds), LARK_APP_ID);

    expect(result).toBeUndefined();
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
  });

  it('restarts when an operator clicks the actual streaming-card restart button', async () => {
    const ds = makeDs({ streamCardNonce: 'restart-card-nonce', sessionOverrides: { workingDir: '/tmp' } });
    await handleCardAction(streamingRestartAction(ADMIN), depsWith(ds), LARK_APP_ID);
    expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
    expect(requestSessionRestartMock).toHaveBeenCalledWith(ds, expect.objectContaining({ source: 'card' }), expect.anything());
  });

  it.each([OWNER, BYSTANDER])('does not restart for talk-only clicker %s, including the topic owner', async clicker => {
    const ds = makeDs({ streamCardNonce: 'restart-card-nonce', sessionOverrides: { workingDir: '/tmp' } });
    const result = await handleCardAction(streamingRestartAction(clicker), depsWith(ds), LARK_APP_ID);
    expect(result).toBeUndefined();
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
  });
});

// ─── session rotation ──────────────────────────────────────────────────────

describe('session rotation card', () => {
  function setup(sessionOverrides: Partial<Session> = {}) {
    const ds = makeDs({ sessionOverrides: {
      rotation: { id: 'rot-1', state: 'pending', handoff: 'notes', requestedAt: 1, cardMessageId: 'om_clicked' },
      ...sessionOverrides,
    } });
    const save = vi.fn();
    const send = vi.fn();
    (ds.worker as any).send = send;
    const rotation = createSessionRotation({
      find: () => ds, active: () => [ds], save,
      postCard: vi.fn(), patchCard: vi.fn(), notifyFailure: vi.fn(), notifyResidual: vi.fn(),
      settled: () => true, close: (...args) => closeSessionMock(...(args as [])) as any,
      withMutation: async (_app, action) => ({ acquired: true, value: await action() }),
      log: vi.fn(),
    });
    const click = (action: string, who: string, rotationId = 'rot-1') => {
      const data = actionData(action, who);
      data.action.value.rotation_id = rotationId;
      return handleCardAction(data, { ...depsWith(ds), sessionRotation: rotation }, LARK_APP_ID);
    };
    return { ds, save, send, click };
  }

  it.each([['the session initiator', OWNER], ['an admin', ADMIN]])('%s may confirm; the daemon closes without any input to the CLI', async (_who, openId) => {
    const { ds, click, send } = setup();
    const result = await click('session_rotate_confirm', openId);
    expect(ds.session.rotation).toMatchObject({ state: 'confirmed', confirmedBy: openId });
    expect(JSON.stringify(result.card.data)).not.toContain('session_rotate_confirm');
    await result.afterAck();
    expect(closeSessionMock).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['session_rotate_confirm', 'session_rotate_cancel'])('%s by anyone else is refused and changes nothing', async action => {
    const { ds, save, click } = setup();
    const result = await click(action, BYSTANDER);
    expect(result.toast.type).toBe('warning');
    expect(result.afterAck).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    expect(ds.session.rotation?.state).toBe('pending');
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('a session without a human initiator can only be confirmed by an admin', async () => {
    const { ds, click } = setup({ ownerOpenId: undefined });
    await click('session_rotate_confirm', OWNER);
    expect(ds.session.rotation?.state).toBe('pending');
  });

  it('a repeated click takes effect once', async () => {
    const { save, click } = setup();
    const [first, second] = await Promise.all([click('session_rotate_confirm', OWNER), click('session_rotate_confirm', ADMIN)]);
    const results = [first, second];
    expect(results.filter(result => result.afterAck)).toHaveLength(1);
    expect(results.filter(result => result.toast)).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('a card replaced by a newer request does nothing', async () => {
    const { ds, click } = setup();
    const result = await click('session_rotate_confirm', OWNER, 'rot-older');
    expect(result.toast.type).toBe('warning');
    expect(ds.session.rotation?.state).toBe('pending');
  });

  it('cancelling keeps the session and voids the card', async () => {
    const { ds, click } = setup();
    await click('session_rotate_cancel', OWNER);
    expect(ds.session.rotation).toBeUndefined();
    expect((await click('session_rotate_confirm', OWNER)).toast.type).toBe('warning');
    expect(closeSessionMock).not.toHaveBeenCalled();
  });
});

describe('personal substitute owner-DM streaming card actions', () => {
  const turnId = 'om_personal_owner_card';
  const nonce = 'owner-card-nonce';

  function clickOwnerCard(action: string, clicker: string, mutate?: (ds: DaemonSession, data: any) => void) {
    globalConfigState.value = {
      personalSubstitute: {
        enabled: true,
        targetBotAppId: LARK_APP_ID,
        targets: [{ openId: OWNER }],
      },
    };
    const ds = makeDs({
      currentTurnId: turnId,
      streamCardNonce: nonce,
      sessionOverrides: {
        replyTargets: {
          [turnId]: {
            updatedAt: new Date().toISOString(),
            substituteOwnerPolicy: {
              personal: true,
              personalOwner: { openId: OWNER, unionId: 'on_owner_user' },
              ownerDmCard: { chatType: 'group', chatName: 'Example Group', senderName: 'Example Sender' },
              personalBridge: {
                providerChatId: 'oc_native_owner_source',
                source: { chatType: 'group', messageId: turnId, nativeGroup: true },
              },
            },
          },
        },
      },
    });
    const card = JSON.parse(buildStreamingCard(
      { sessionId: SID, personalSubstituteOwnerDm: { chatType: 'group', chatName: 'Example Group', senderName: 'Example Sender' } },
      ROOT,
      'https://example.com/term',
      'Owner DM task',
      '',
      action === 'stop_turn' ? 'working' : 'idle',
      'claude-code',
      action === 'toggle_keys_panel' || action === 'export_text' ? 'screenshot' : 'hidden',
      nonce,
      action === 'toggle_keys_panel' ? 'img_example' : undefined,
      false,
      false,
      'zh',
    ));
    let buttonValue: any;
    const visit = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      if (node.value?.action === action) buttonValue = node.value;
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      }
    };
    visit(card);
    expect(buttonValue).toMatchObject({
      action,
      root_id: ROOT,
      session_id: SID,
      card_nonce: nonce,
      personal_substitute_owner_dm: '1',
    });
    const data = {
      operator: { open_id: clicker },
      action: { value: structuredClone(buttonValue) },
      context: { open_message_id: ds.streamCardId },
    };
    mutate?.(ds, data);
    return { ds, card, result: handleCardAction(data, depsWith(ds), LARK_APP_ID) };
  }

  function collectButtons(node: unknown, out: any[] = []): any[] {
    if (!node || typeof node !== 'object') return out;
    if ((node as any).tag === 'button') out.push(node);
    for (const value of Object.values(node as Record<string, unknown>)) {
      if (Array.isArray(value)) value.forEach(child => collectButtons(child, out));
      else if (value && typeof value === 'object') collectButtons(value, out);
    }
    return out;
  }

  function bindOpeningOwnerPublication(ds: DaemonSession): void {
    ds.currentTurnId = undefined;
    ds.streamCardDisplayTarget = undefined;
    ds.session.ownerDmStreamCard = {
      messageId: ds.streamCardId!, turnId, ownerOpenId: OWNER, nonce,
    };
  }

  it('authorizes close and a more-panel action on the opening card without currentTurnId', async () => {
    const closed = clickOwnerCard('close', OWNER, bindOpeningOwnerPublication);
    await closed.result;
    expect(closeSessionMock).toHaveBeenCalledTimes(1);

    const more = clickOwnerCard('toggle_display', OWNER, bindOpeningOwnerPublication);
    const result = await more.result;
    expect(result?.toast?.type).not.toBe('warning');
    expect(more.ds.displayMode).toBe('screenshot');
  });

  it('issues the opening card legacy terminal callback through exact published-turn SSO', async () => {
    const allowed = clickOwnerCard('get_write_link', OWNER, ds => {
      bindOpeningOwnerPublication(ds);
      ds.workerPort = 9123;
      ds.workerToken = 'fixture-write-token';
    });
    const result = await allowed.result;
    expect(result.toast.type).toBe('success');
    const cardJson = vi.mocked(sendUserMessage).mock.calls[0][2];
    const terminalCard = JSON.parse(cardJson);
    const href = terminalCard.elements.find((element: any) => element.tag === 'action').actions[0].url;
    expect(new URL(href).searchParams.get('next')).toBe(`/s/${SID}?twinTurn=${turnId}`);
    expect(cardJson).not.toContain('fixture-write-token');
    expect(cardJson).not.toContain('viewToken');
  });

  it.each([
    {
      name: 'non-owner', clicker: ADMIN,
      mutate: (ds: DaemonSession, _data: any) => bindOpeningOwnerPublication(ds),
    },
    {
      name: 'tampered nonce', clicker: OWNER,
      mutate: (ds: DaemonSession, data: any) => {
        bindOpeningOwnerPublication(ds);
        data.action.value.card_nonce = 'tampered-nonce';
      },
    },
    {
      name: 'conflicted nonce with display-turn hint', clicker: OWNER,
      mutate: (ds: DaemonSession, data: any) => {
        bindOpeningOwnerPublication(ds);
        ds.streamCardDisplayTarget = {
          messageId: ds.streamCardId!, publication: 1, mode: 'follow-live', turnId,
        };
        ds.streamCardNonce = 'runtime-conflict-nonce';
        data.action.value.card_nonce = ds.streamCardNonce;
      },
    },
    {
      name: 'conflicted nonce with current-turn hint', clicker: OWNER,
      mutate: (ds: DaemonSession, data: any) => {
        bindOpeningOwnerPublication(ds);
        ds.currentTurnId = turnId;
        ds.streamCardNonce = 'runtime-conflict-nonce';
        data.action.value.card_nonce = ds.streamCardNonce;
      },
    },
    {
      name: 'replaced card', clicker: OWNER,
      mutate: (ds: DaemonSession, data: any) => {
        bindOpeningOwnerPublication(ds);
        ds.streamCardId = 'om_second_turn_card';
        ds.streamCardNonce = 'second-nonce';
        data.action.value.card_nonce = 'second-nonce';
        // Keep the current publication's exact turn policy and nonce valid.
        // Only the callback message id still names the replaced predecessor.
        ds.session.ownerDmStreamCard = {
          messageId: 'om_second_turn_card', turnId, ownerOpenId: OWNER, nonce: 'second-nonce',
        };
      },
    },
    {
      name: 'stale publication proof', clicker: OWNER,
      mutate: (ds: DaemonSession, _data: any) => {
        bindOpeningOwnerPublication(ds);
        ds.session.ownerDmStreamCard!.messageId = 'om_withdrawn_opening_card';
      },
    },
  ])('rejects an opening-card callback with $name', async ({ clicker, mutate }) => {
    const denied = clickOwnerCard('close', clicker, mutate);
    expect((await denied.result).toast.type).toBe('warning');
    expect(closeSessionMock).not.toHaveBeenCalled();
  });

  it('rejects an ordinary operator who is not the personal owner, then routes close for the owner', async () => {
    const denied = clickOwnerCard('close', ADMIN);
    expect((await denied.result).toast.type).toBe('warning');
    expect(closeSessionMock).not.toHaveBeenCalled();

    botWith({ privateCard: true });
    const allowed = clickOwnerCard('close', OWNER);
    await allowed.result;
    expect(closeSessionMock).toHaveBeenCalledTimes(1);
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    expect(sendEphemeralCard).not.toHaveBeenCalled();
  });

  it('delivers close-derived archive notices only after the exact closed row is proven', async () => {
    const allowed = clickOwnerCard('close', OWNER, ds => {
      ds.session.ownerDmStreamCard = {
        messageId: ds.streamCardId,
        turnId,
        ownerOpenId: OWNER,
        nonce,
      };
    });
    await allowed.result;
    const options = closeSessionMock.mock.calls[0][1];
    allowed.ds.session.status = 'closed';
    vi.mocked(sessionStore.getSession).mockReturnValue(allowed.ds.session);
    await options.onArchiveError('fixture archive failure');
    expect(sendUserMessage).toHaveBeenCalledWith(
      LARK_APP_ID,
      OWNER,
      expect.stringContaining('fixture archive failure'),
      'text',
      undefined,
      undefined,
      { beforeWrite: expect.any(Function) },
    );
    const beforeWrite = vi.mocked(sendUserMessage).mock.calls[0][6]!.beforeWrite!;
    await beforeWrite();
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();

    allowed.ds.session.status = 'active';
    await options.onArchiveError('must not leak');
    const staleBeforeWrite = vi.mocked(sendUserMessage).mock.calls[1][6]!.beforeWrite!;
    await expect(() => staleBeforeWrite()).toThrow('closed-session mismatch');
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
  });

  it('checks the same owner boundary for stop and toggle actions', async () => {
    const deniedStop = clickOwnerCard('stop_turn', ADMIN);
    expect((await deniedStop.result).toast.type).toBe('warning');
    expect(sendWorkerSessionInput).not.toHaveBeenCalled();

    const allowedStop = clickOwnerCard('stop_turn', OWNER);
    const stopResult = await allowedStop.result;
    expect(stopResult.toast.type).toBe('success');
    expect(sendWorkerSessionInput).toHaveBeenCalledWith(allowedStop.ds, { type: 'term_action', key: 'ctrlc' });

    const deniedToggle = clickOwnerCard('toggle_keys_panel', ADMIN);
    expect((await deniedToggle.result).toast.type).toBe('warning');
    expect(deniedToggle.ds.keysPanelOpen).not.toBe(true);

    const allowedToggle = clickOwnerCard('toggle_keys_panel', OWNER);
    await allowedToggle.result;
    expect(allowedToggle.ds.keysPanelOpen).toBe(true);
  });

  it('keeps the direct terminal URL button when the display panel re-renders', async () => {
    const { result } = clickOwnerCard('toggle_display', OWNER);
    const rebuilt = await result;
    // scheduleCardPatch is a stub that declines the queue, so the handler
    // returns the rebuilt card JSON directly.
    const card = (rebuilt as any)?.card ?? rebuilt;
    const buttons = collectButtons(card);
    const terminalButtons = buttons.filter(button => button.multi_url);
    expect(terminalButtons).toHaveLength(1);
    const href = terminalButtons[0].multi_url.url;
    const next = new URL(href).searchParams.get('next') ?? href;
    expect(next).toContain(`twinTurn=${turnId}`);
    expect(href).not.toContain('viewToken');
    expect(href).not.toContain('token=');
    expect(terminalButtons[0].value).toBeUndefined();
    // The primary row must not fall back to the get_write_link callback; the
    // explicit callback survives only in the more-actions panel.
    expect(buttons.filter(button => button.value?.action === 'get_write_link')).toHaveLength(1);
    expect(buttons[0].multi_url?.url).toBeTruthy();
  });

  it('delivers write-terminal links only through the owner DM', async () => {
    const allowed = clickOwnerCard('get_write_link', OWNER, ds => {
      ds.workerPort = 9123;
      ds.workerToken = 'fixture-write-token';
    });
    const result = await allowed.result;
    expect(result.toast.type).toBe('success');
    expect(sendUserMessage).toHaveBeenCalledWith(
      LARK_APP_ID,
      OWNER,
      expect.stringContaining('twinTurn'),
      'interactive',
      undefined,
      undefined,
      { beforeWrite: expect.any(Function) },
    );
    const cardJson = vi.mocked(sendUserMessage).mock.calls[0][2];
    expect(cardJson).not.toContain('fixture-write-token');
    expect(cardJson).not.toContain('viewToken');
    expect(cardJson).not.toContain('botmuxSession');
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    const beforeWrite = vi.mocked(sendUserMessage).mock.calls[0][6]!.beforeWrite!;
    globalConfigState.value = {
      personalSubstitute: { enabled: true, targetBotAppId: LARK_APP_ID, targets: [{ openId: ADMIN }] },
    };
    await expect(beforeWrite()).rejects.toThrow('authorization changed');
  });

  it('does not issue an SSO link from a historical card without a recovery route', async () => {
    vi.mocked(readableTerminalUrlFor).mockReturnValueOnce('');
    const allowed = clickOwnerCard('get_write_link', OWNER, ds => {
      ds.workerPort = 9123;
      ds.workerToken = 'fixture-write-token';
    });
    const result = await allowed.result;
    expect(result).toBeUndefined();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    const cardJson = vi.mocked(sendUserMessage).mock.calls[0][2];
    expect(cardJson).not.toContain('twinTurn');
    expect(cardJson).not.toContain('multi_url');
    expect(cardJson).not.toContain('fixture-write-token');
  });

  it('keeps exported terminal text in the owner DM instead of the source chat', async () => {
    const allowed = clickOwnerCard('export_text', OWNER, ds => {
      ds.lastScreenContent = 'private terminal output';
    });
    await allowed.result;
    expect(sendUserMessage).toHaveBeenCalledWith(
      LARK_APP_ID,
      OWNER,
      'private terminal output',
      undefined,
      undefined,
      undefined,
      { beforeWrite: expect.any(Function) },
    );
  });

  it('refuses an owner click with a stale card nonce', async () => {
    const stale = clickOwnerCard('close', OWNER, (_ds, data) => {
      data.action.value.card_nonce = 'stale-nonce';
    });
    expect((await stale.result).toast.type).toBe('warning');
    expect(closeSessionMock).not.toHaveBeenCalled();
  });
});
