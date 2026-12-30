/**
 * Unit tests for the reply-card overflow action menu (reply_card_menu):
 *   - live toggle re-check (menu + close confirm), session-gone handling
 *   - terminal option → private writable-link card delivery
 *   - close option → two-step confirm card; confirm button rides the native
 *     `close` action and re-checks the toggle
 *   - model option → model picker card; reply_model_pick applies the pin via
 *     managed restart for Codex/OnlyLoops/TraeX and injects `/model <slug>`
 *     for the remaining raw-passthrough CLIs, with whitelist + idle gating
 *
 * Mock surface follows card-handler-stop-compact.test.ts.
 */
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { describe, it, expect, beforeEach, vi } from 'vitest';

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
}));

const platformTerminalBaseUrlMock = vi.fn(() => null as string | null);
vi.mock('../src/platform/binding.js', () => ({
  platformTerminalBaseUrl: () => platformTerminalBaseUrlMock(),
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
  createSession: vi.fn(),
  getSession: vi.fn(),
}));

const readableTerminalUrlMock = vi.fn(() => 'https://example.com/term');
const liveReadableTerminalUrlMock = vi.fn(() => 'https://example.com/term');
const topicReasoningControlMock = vi.fn((..._a: any[]) => undefined as any);
const setTopicReasoningEffortMock = vi.fn((..._a: any[]) => 'saved');
const sessionReasoningControlMock = vi.fn<(ds: DaemonSession) => any>(() => undefined);
const setSessionReasoningEffortMock = vi.fn((..._a: any[]) => 'saved');
const isSessionRestartInFlightMock = vi.fn((..._a: any[]) => false);
const effectiveRpcInputMock = vi.fn((..._a: any[]) => false);
const latestModelForRespawnMock = vi.fn(() => 'sonnet');
const requestSessionRestartMock = vi.fn((..._a: any[]) => ({ attemptId: 'topic-restart', joined: false }));
const isSessionTransferringMock = vi.fn(() => false);
const sessionAcceptsDirectCommandMock = vi.fn(() => true);
const closeSessionMock = vi.fn(async () => ({ ok: true, outcome: 'closed', alreadyClosed: false }));
const deliverWriteLinkCardMock = vi.fn();
const deliverEphemeralOrReplyMock = vi.fn<typeof import('../src/core/worker-pool.js').deliverEphemeralOrReply>(async () => {});

const onlyLoopsConfig = vi.fn(async (_ds: DaemonSession) => ({ status: 'applied' }));
const writeSessionModelPinMock = vi.fn((ds: any, pin: any) => { ds.session.modelPin = pin; return true; });
vi.mock('../src/core/worker-pool.js', () => ({
  updateOnlyLoopsRuntimeConfig: (ds: any) => onlyLoopsConfig(ds),
  writeSessionModelPin: (ds: any, pin: any) => writeSessionModelPinMock(ds, pin),
  topicReasoningControl: (...a: any[]) => topicReasoningControlMock(...a),
  setTopicReasoningEffort: (...a: any[]) => setTopicReasoningEffortMock(...a),
  sessionUsesClaudeCode: (ds: DaemonSession) => ds.session.cliId === 'claude-code',
  supportsClaudeSessionSettings: (ds: DaemonSession) => ds.session.cliId === 'claude-code' && !ds.session.wrapperCli,
  canSaveClaudeSessionSettings: (ds: DaemonSession) => (ds.session.suspendedColdResume || !!ds.worker && !ds.worker.killed)
    && !isSessionTransferringMock() && sessionAcceptsDirectCommandMock(),
  sessionReasoningControl: (ds: DaemonSession) => sessionReasoningControlMock(ds),
  isSessionRestartInFlight: (...a: any[]) => isSessionRestartInFlightMock(...a),
  isEffectiveCodexRpcInputForRestart: (...a: any[]) => effectiveRpcInputMock(...a),
  latestModelForRespawn: (...a: any[]) => latestModelForRespawnMock(...a),
  setSessionReasoningEffort: (...a: any[]) => setSessionReasoningEffortMock(...a),
  forkWorker: vi.fn(),
  sendWorkerInput: vi.fn(),
  sendWorkerSessionInput: vi.fn(),
  killWorker: vi.fn(),
  closeSession: (...args: any[]) => closeSessionMock(...args),
  teardownAuthoritativePersistentBackingBeforeClose: vi.fn(),
  scheduleCardPatch: vi.fn(),
  parkStreamCard: vi.fn(),
  clearUsageLimitState: vi.fn(),
  cardUsageLimit: vi.fn(() => undefined),
  writableTerminalLinkFor: vi.fn(() => undefined),
  workerHasInitialized: vi.fn(() => true),
  sessionSupportsWebTerminal: vi.fn(() => true),
  readableTerminalUrlFor: (...args: any[]) => readableTerminalUrlMock(...args),
  liveReadableTerminalUrlFor: (...args: any[]) => liveReadableTerminalUrlMock(...args),
  resolvePrivateCardAudience: vi.fn(() => []),
  deliverWriteLinkCard: (...args: any[]) => deliverWriteLinkCardMock(...args),
  deliverEphemeralOrReply: (...args: Parameters<typeof deliverEphemeralOrReplyMock>) => deliverEphemeralOrReplyMock(...args),
  CARD_POSTING_SENTINEL: '__posting__',
  requestSessionRestart: (...a: any[]) => requestSessionRestartMock(...a),
  isSessionTransferring: (...args: any[]) => isSessionTransferringMock(...args),
  sessionAcceptsDirectCommand: (...args: any[]) => sessionAcceptsDirectCommandMock(...args),
  getDaemonStreamingCardUsageSnapshot: vi.fn(() => undefined),
  // sessionCloseBusyNow reads the same live-evidence helpers when the menu /
  // write-link card attaches its native busy confirm. The explicit mock must
  // provide them (Bun and Vitest both reject a missing named mock export).
  hasPendingOrdinaryImInput: vi.fn(() => false),
  hasUnsettledAcceptedInput: vi.fn(() => false),
  rawInputSettled: vi.fn(() => true),
  sessionHasLiveWorkAfterTerminal: vi.fn(() => false),
  withActiveSessionKeyLock: vi.fn(async (_m: any, _k: string, action: () => any) => action()),
  buildStreamingCardJson: vi.fn(() => '{"elements":[]}'),
  substituteCardControlFor: vi.fn(() => undefined),
  idleCardLabel: vi.fn(() => undefined),
  dshRuntimeForSession: vi.fn(() => undefined),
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

const remoteAccessEnabledMock = vi.fn(() => false);
vi.mock('../src/global-config.js', () => {
  const mock = {
  readGlobalConfig: vi.fn(() => ({})),
  isRemoteAccessEnabled: () => remoteAccessEnabledMock(),
  // Model probes compose the session env overlay (no global layer here).
  readRawGlobalSessionEnv: () => undefined,
  };
  return { ...mock, readGlobalConfigBestEffort: () => mock.readGlobalConfig() };
});

const staticModelChoicesMock = vi.fn(() => ['fable', 'opus', 'sonnet', 'haiku']);
const detectModelsMock = vi.fn(async () => null);
// R16：写路径轻量 settings 快照严格目录判定（card-handler 直接 import 的适配器 helper）。
const readClaudeReplaceCatalogueMock = vi.fn(() => null);
// R17：共享 probe 上下文（canProbe/configDir/probeEnv 分层），默认模拟原生可探测。
const modelCatalogProbeContextMock = vi.fn();
// R13：模拟 Claude settings replaceBuiltInOptions 的同源严格标记。
let catalogReplaceBuiltIn = false;
// R2 P2-1 回归：模拟 detectModelCatalog 返回的 capabilities（含 live displayName）。
const catalogCapabilitiesMock = vi.fn<() => readonly { slug: string; displayName?: string }[] | undefined>(() => undefined);
const readTraexModelLoadsMock = vi.fn(async (..._args: any[]) => null as Map<string, number> | null);
vi.mock('../src/services/traex-model-load.js', () => ({
  readTraexModelLoads: (...args: any[]) => readTraexModelLoadsMock(...args),
}));
vi.mock('../src/services/model-catalog.js', () => ({
  staticModelChoices: (...args: any[]) => staticModelChoicesMock(...args),
  detectModels: (...args: any[]) => detectModelsMock(...args),
  // 真实服务的 detectModelCatalog 返回与 models 同源的目录元数据；委托
  // detectModelsMock 列表并按测试开关附加 replace 严格标记。
  // Promise.resolve 兼容把 detectModelsMock 实现成同步返回值的用例。
  detectModelCatalog: (...args: any[]) => Promise.resolve(detectModelsMock(...args)).then((models: any) => ({
    models: Array.isArray(models) ? models : [],
    ...(catalogReplaceBuiltIn ? { claudePickerReplace: true } : {}),
    ...(catalogCapabilitiesMock() ? { modelCapabilities: catalogCapabilitiesMock() } : {}),
  })),
  // Mirror the real helper: a non-empty live catalogue wins; static is only
  // the fallback when live probing returns null/empty.
  mergeModelChoices: (stat: string[], live: string[] | null) => ({ models: live && live.length ? [...live] : [...stat] }),
  runtimeExecutableForBotSelection: () => undefined,
}));
vi.mock('../src/adapters/cli/claude-model-catalog.js', () => ({
  readClaudeReplaceCatalogue: (...args: any[]) => readClaudeReplaceCatalogueMock(...args),
}));
vi.mock('../src/dashboard/model-catalog-request.js', () => ({
  modelCatalogProbeContext: (...args: any[]) => modelCatalogProbeContextMock(...args),
}));

import { buildDefaultModelPickerCard, buildSessionModelPickerCard, claudeSettingsPickerVersion, showSessionModelPicker } from '../src/im/lark/session-model-picker.js';
import { handleCommand } from '../src/core/command-handler.js';
import * as botMutation from '../src/core/bot-turn-mutation-gate.js';
import { deferred } from './helpers/feedback-deferred.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { deleteEphemeralCard, sendEphemeralCard } from '../src/im/lark/client.js';
import { setTerminalProxyPort, resetTerminalProxy } from '../src/core/terminal-url.js';
import { canOperate } from '../src/im/lark/event-dispatcher.js';
import { getBot } from '../src/bot-registry.js';
import { findConfigField, applyConfigField, coerceConfigValue } from '../src/services/bot-config-store.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';

const LARK_APP_ID = 'cli_app_1';
const OWNER = 'ou_owner_user';
const ROOT = 'om_root_menu';
const SID = 'sess-menu-1';

function makeDs(overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {}): DaemonSession {
  const { sessionOverrides, ...dsOverrides } = overrides;
  const session: Session = {
    sessionId: SID,
    chatId: 'oc_chat',
    rootMessageId: ROOT,
    title: 'menu task',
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
    lastScreenStatus: 'idle',
    workerReady: true,
    ...dsOverrides,
  } as DaemonSession;
}

function menuData(option: string, extraValue: Record<string, unknown> = {}): any {
  return {
    operator: { open_id: OWNER },
    action: {
      value: { action: 'reply_card_menu', root_id: ROOT, session_id: SID, lark_app_id: LARK_APP_ID, chat_id: 'oc_chat', ...extraValue },
      option,
    },
    context: { open_message_id: 'om_reply_card' },
  };
}

function pickData(
  slug: string, ds?: DaemonSession, origin: 'reply_model_pick' | 'session_model_pick' = 'reply_model_pick',
): any {
  return {
    operator: { open_id: OWNER },
    action: {
      value: { action: origin, root_id: ROOT, session_id: SID, lark_app_id: LARK_APP_ID, chat_id: 'oc_chat',
        ...(ds ? { claude_settings_version: claudeSettingsPickerVersion(ds), picker_action: origin } : {}) },
      option: slug,
    },
    context: { open_message_id: 'om_picker_card' },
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

function enableMenu(cliId = 'claude-code') {
  vi.mocked(getBot).mockReturnValue({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId, replyCardActions: true },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  } as any);
}

beforeEach(() => {
  writeSessionModelPinMock.mockReset().mockImplementation((ds: any, pin: any) => { ds.session.modelPin = pin; return true; });
  topicReasoningControlMock.mockReset().mockReturnValue(undefined);
  setTopicReasoningEffortMock.mockReset().mockReturnValue('saved');
  sessionReasoningControlMock.mockReset().mockReturnValue(undefined);
  setSessionReasoningEffortMock.mockReset().mockReturnValue('saved');
  isSessionRestartInFlightMock.mockReset().mockReturnValue(false);
  effectiveRpcInputMock.mockReset().mockReturnValue(false);
  requestSessionRestartMock.mockClear();
  latestModelForRespawnMock.mockClear();

  vi.mocked(canOperate).mockReset().mockReturnValue(true);
  vi.mocked(getBot).mockReset().mockReturnValue({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  } as any);
  vi.mocked(findConfigField).mockReset();
  vi.mocked(applyConfigField).mockReset();
  vi.mocked(coerceConfigValue).mockReset();
  isSessionTransferringMock.mockReset().mockReturnValue(false);
  readableTerminalUrlMock.mockReset().mockReturnValue('https://example.com/term');
  liveReadableTerminalUrlMock.mockReset().mockReturnValue('https://example.com/term');
  sessionAcceptsDirectCommandMock.mockReset().mockReturnValue(true);
  closeSessionMock.mockClear();
  deliverWriteLinkCardMock.mockClear();
  deliverEphemeralOrReplyMock.mockClear();
  staticModelChoicesMock.mockReset().mockImplementation(() => ['fable', 'opus', 'sonnet', 'haiku']);
  detectModelsMock.mockReset().mockResolvedValue(null);
  catalogReplaceBuiltIn = false;
  catalogCapabilitiesMock.mockReset().mockReturnValue(undefined);
  readClaudeReplaceCatalogueMock.mockReset().mockReturnValue(null);
  modelCatalogProbeContextMock.mockReset().mockImplementation((_key: string, botConfig: any, baseEnv: NodeJS.ProcessEnv) => ({
    cliId: 'claude-code',
    runtimeExecutable: undefined,
    // 非空 runtimeContext：pickerLoad 对 traex 等 CLI 据此继续加载负载元数据。
    runtimeContext: 'mock-probe-runtime-context',
    probeEnv: baseEnv,
    probeSettingsEnv: {},
    fingerprint: undefined,
    configDir: botConfig?.cliConfigDir,
    canProbe: true,
    wrapperCli: botConfig?.wrapperCli,
  }));
  readTraexModelLoadsMock.mockReset().mockResolvedValue(null);
  remoteAccessEnabledMock.mockReset().mockReturnValue(false);
  platformTerminalBaseUrlMock.mockReset().mockReturnValue(null);
  resetTerminalProxy();
});

// ─── toggle gate ──────────────────────────────────────────────────────────

it('routes a Secretary review callback with its original operator and DM envelope', async () => {
  const value = { action: 'secretary_review', choice: 'send', requestId: 'a'.repeat(24), proof: 'b'.repeat(16) };
  const context = { open_message_id: 'om_review', open_chat_id: 'oc_dm' };
  const operator = { open_id: 'ou_owner', union_id: 'on_owner' };
  const secretaryReviewAction = vi.fn(async () => ({ toast: { type: 'info' } }));
  await handleCardAction({ context, operator, action: { value } }, { ...depsWith(undefined), secretaryReviewAction }, LARK_APP_ID);
  expect(secretaryReviewAction).toHaveBeenCalledWith(expect.objectContaining({
    context: expect.objectContaining(context), operator: expect.objectContaining(operator), action: expect.objectContaining({ value }),
  }), LARK_APP_ID);
});

describe('reply_card_menu toggle gate', () => {
  it.each(['terminal', 'model', 'close'])('refuses option %s with a toast when the toggle is off', async (option) => {
    const ds = makeDs();
    const result = await handleCardAction(menuData(option), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('菜单已关闭');
    expect(deliverWriteLinkCardMock).not.toHaveBeenCalled();
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
  });

  it('reports session gone when the session no longer exists', async () => {
    enableMenu();
    const result = await handleCardAction(menuData('terminal'), depsWith(undefined), LARK_APP_ID);
    expect(result.toast.content).toContain('会话已结束');
  });

  it('is blocked for non-operators behind the sensitive gate', async () => {
    enableMenu();
    vi.mocked(canOperate).mockReturnValue(false);
    const ds = makeDs();
    const result = await handleCardAction(menuData('terminal'), depsWith(ds), LARK_APP_ID);
    expect(result).toBeUndefined();
    expect(deliverWriteLinkCardMock).not.toHaveBeenCalled();
  });
});

// ─── terminal ─────────────────────────────────────────────────────────────

describe('reply_card_menu terminal option', () => {
  it('privately delivers the writable terminal card and returns a toast', async () => {
    enableMenu();
    const ds = makeDs({ workerPort: 9000, workerToken: 'tok' } as any);
    const result = await handleCardAction(menuData('terminal'), depsWith(ds), LARK_APP_ID);
    expect(deliverWriteLinkCardMock).toHaveBeenCalledTimes(1);
    const [gotDs, who, cardJson] = deliverWriteLinkCardMock.mock.calls[0];
    expect(gotDs).toBe(ds);
    expect(who).toBe(OWNER);
    expect(cardJson).toContain('http://localhost:9000?token=tok');
    const close = JSON.parse(cardJson).elements.find((e: any) => e.tag === 'action').actions
      .find((b: any) => b.value?.action === 'close');
    expect(close.value.visibility).toBe('private');
    expect(result.toast.type).toBe('success');
  });

  it('sends an unsupported notice when the backend has no web terminal', async () => {
    enableMenu();
    const ds = makeDs();
    const { sessionSupportsWebTerminal } = await import('../src/core/worker-pool.js');
    vi.mocked(sessionSupportsWebTerminal).mockReturnValueOnce(false);
    const result = await handleCardAction(menuData('terminal'), depsWith(ds), LARK_APP_ID);
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledTimes(1);
    expect(deliverWriteLinkCardMock).not.toHaveBeenCalled();
    expect(result.toast).toBeUndefined();
  });
});

// ─── close two-step confirm ───────────────────────────────────────────────

describe('reply_card_menu close option', () => {
  it('sends a confirm card whose confirm button is a native close action carrying the binding', async () => {
    enableMenu();
    const ds = makeDs();
    const result = await handleCardAction(menuData('close'), depsWith(ds), LARK_APP_ID);
    expect(result.toast).toBeUndefined();
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    const buttons = sent.elements.find((e: any) => e.tag === 'action').actions;
    const confirm = buttons.find((b: any) => b.value?.action === 'close');
    expect(confirm.type).toBe('danger');
    expect(confirm.value.menu_reply_card).toBe('1');
    expect(confirm.value.session_id).toBe(SID);
    expect(confirm.value.root_id).toBe(ROOT);
    const cancel = buttons.find((b: any) => b.value?.action === 'reply_menu_cancel');
    expect(cancel).toBeTruthy();
  });

  it('refuses the confirm button when the toggle was turned off meanwhile', async () => {
    const ds = makeDs();
    // toggle stays OFF (default getBot mock)
    const data = {
      operator: { open_id: OWNER },
      action: { value: { action: 'close', menu_reply_card: '1', root_id: ROOT, session_id: SID, lark_app_id: LARK_APP_ID } },
      context: { open_message_id: 'om_confirm_card' },
    };
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('菜单已关闭');
    expect(closeSessionMock).not.toHaveBeenCalled();
  });
});

// ─── model picker ─────────────────────────────────────────────────────────

describe('reply_card_menu model option', () => {
  it('hot-switches from the inline OnlyLoops model dropdown and rejects stale status cards', async () => {
    const models = ['group/astra', 'group/neon'];
    getBot(LARK_APP_ID).config.cliId = 'onlyloops';
    detectModelsMock.mockResolvedValue(models);
    sessionReasoningControlMock.mockReturnValue({ onlyloops: { modelPicker: true, currentModel: models[0] } });
    const ds = makeDs({ activeModel: models[0], streamCardNonce: 'nonce', streamCardId: 'om_reply_card', sessionOverrides: { cliId: 'onlyloops', backendType: 'pty' } });
    const deps = depsWith(ds);
    const pick = menuData(models[1], { action: 'session_model_pick', stream_card_version: '1', card_nonce: 'nonce', expected_model: models[0] });
    sessionAcceptsDirectCommandMock.mockReturnValue(false);
    expect(await handleCardAction(pick, deps, LARK_APP_ID)).toMatchObject({ toast: { type: 'warning' }, card: { type: 'raw' } });
    expect(writeSessionModelPinMock).not.toHaveBeenCalled();
    sessionAcceptsDirectCommandMock.mockReturnValue(true);
    const switched = await handleCardAction(pick, deps, LARK_APP_ID);
    expect(switched.toast.type).toBe('success');
    expect(onlyLoopsConfig).toHaveBeenCalledWith(ds);
    expect(ds.session.modelPin?.model).toBe('group/neon');
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    ds.streamCardNonce = 'new';
    expect((await handleCardAction(pick, deps, LARK_APP_ID)).toast.type).toBe('warning');
    ds.streamCardNonce = 'nonce';
    pick.action.value.expected_model = 'old';
    expect((await handleCardAction(pick, deps, LARK_APP_ID)).toast.type).toBe('warning');
    expect(onlyLoopsConfig).toHaveBeenCalledOnce();
  });

  it('posts a model picker card after ACK with the current model initialised', async () => {
    enableMenu();
    const ds = makeDs({ activeModel: 'sonnet' } as any);
    const result = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
    expect(typeof result.afterAck).toBe('function');
    expect(result.toast.content).toContain('读取可用模型');
    await result.afterAck();
    const sent = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    const select = sent.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.tag).toBe('select_static');
    expect(select.value.action).toBe('reply_model_pick');
    expect(select.value.session_id).toBe(SID);
    expect(select.initial_option).toBeUndefined();
    expect(select.options).toContainEqual(expect.objectContaining({ value: 'sonnet' }));
    const values = select.options.map((o: any) => o.value);
    expect(values).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    expect(select.options.find((o: any) => o.value === 'sonnet').text.content).toContain('当前');
  });

  it('prefers a non-empty live catalogue over the curated list', async () => {
    enableMenu();
    detectModelsMock.mockResolvedValue(['claude-sonnet-5', 'custom-x']);
    const ds = makeDs();
    const result = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
    await result.afterAck();
    const select = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2])
      .elements.find((e: any) => e.tag === 'action').actions[0];
    // Live non-empty is authoritative; static curated entries are the fallback only.
    expect(select.options.map((o: any) => o.value)).toEqual(['claude-sonnet-5', 'custom-x']);
  });

  it('posts an empty-catalogue notice when the CLI has no enumerated models', async () => {
    enableMenu();
    staticModelChoicesMock.mockReturnValue([]);
    const ds = makeDs();
    const result = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
    await result.afterAck();
    const sent = deliverEphemeralOrReplyMock.mock.calls[0][2];
    expect(sent).toContain('没有可用的模型枚举');
  });
});

describe('shared Codex model picker', () => {
  async function setup() {
    enableMenu('codex');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const endpoint = 'ws://127.0.0.1:' + (server.address() as { port: number }).port;
    const ds = makeDs({ activeModel: 'outdated', sessionOverrides: {
      cliId: 'codex', cliSessionId: 'thread-a', existingAppServerEndpoint: endpoint,
    } });
    const state = {
      status: 'idle', provider: 'example', model: 'example-a' as string | null,
      fail: '', cursor: 'next', onList: () => {}, invalidResult: false,
      userAgent: 'botmux-shared-thread/0.180.0 (test)' as string | undefined,
      ignoreModelProvider: false,
    };
    const writes: unknown[] = [];
    server.on('connection', socket => socket.on('message', data => {
      const { method, id, params } = JSON.parse(String(data));
      if (method === 'initialized') return;
      if (method === 'thread/settings/update') writes.push(params);
      if (method === state.fail) { socket.close(); return; }
      let result: unknown = method === 'thread/settings/update' && state.invalidResult ? null : {};
      if (method === 'initialize') {
        result = state.userAgent === undefined ? {} : { userAgent: state.userAgent };
      } else if (method === 'thread/read') {
        result = { thread: { id: 'thread-a', modelProvider: state.provider, model: state.model, status: { type: state.status } } };
      } else if (method === 'model/list') {
        state.onList();
        if (state.fail === 'missing cursor') result = { data: [{ model: 'example-a' }] };
        else if (state.ignoreModelProvider) result = { data: [{ model: 'openai-a' }], nextCursor: null };
        else result = params.modelProvider !== 'example' || params.includeHidden ? { data: [] }
          : params.cursor ? { nextCursor: state.cursor === 'loop' ? 'loop' : null, data: [{ model: 'example-b' }, { model: 'example-a' }] }
          : { data: [{ model: 'example-a' }, { model: 'hidden', hidden: true }, { model: 'bad slug' }], nextCursor: state.cursor };
      }
      socket.send(JSON.stringify({ id, result }));
    }));
    const deps = depsWith(ds, vi.fn());
    const open = async (origin = 'reply_model_pick') => {
      if (origin === 'session_model_pick') {
        await showSessionModelPicker(ds, ROOT, OWNER, undefined, vi.fn(), 'zh');
      } else {
        const result = await handleCardAction(menuData('model'), deps, LARK_APP_ID);
        await result.afterAck();
      }
      return JSON.parse(deliverEphemeralOrReplyMock.mock.calls.at(-1)![2]);
    };
    const pick = async (card: any, slug = 'example-b') => {
      const select = card.elements.flatMap((e: any) => e.actions ?? [])[0];
      const event = pickData(slug);
      event.action.value = select.value;
      return handleCardAction(event, deps, LARK_APP_ID);
    };
    const close = () => new Promise<void>(resolve => server.close(() => resolve()));
    return { ds, state, writes, open, pick, close, endpoint };
  }

  it.each(['reply_model_pick', 'session_model_pick'] as const)(
    '%s lists only the thread provider and changes the shared thread without pinning or restarting', async origin => {
      const { open, pick, writes, close, endpoint } = await setup();
      try {
        const card = await open(origin);
        const select = card.elements.flatMap((e: any) => e.actions ?? [])[0];
        expect(select.value.action).toBe(origin);
        expect(select.options.map((o: any) => o.value)).toEqual(['example-a', 'example-b']);
        expect(select.initial_option).toBe('example-a');
        expect(JSON.stringify(card)).not.toContain(endpoint);
        expect(writes).toEqual([]);
        expect((await pick(card)).toast.type).toBe('success');
        expect(writes).toEqual([{ threadId: 'thread-a', model: 'example-b' }]);
        expect(requestSessionRestartMock).not.toHaveBeenCalled();
        expect(writeSessionModelPinMock).not.toHaveBeenCalled();
      } finally { await close(); }
    });

  it.each(['model/list', 'loop', 'missing model', 'missing cursor', 'missing UA', 'invalid UA'])(
    'never substitutes built-ins on catalogue failure (%s)', async failure => {
      const { state, open, close } = await setup();
      try {
        if (failure === 'loop') state.cursor = 'loop';
        else if (failure === 'missing model') state.model = null;
        else if (failure === 'missing UA') state.userAgent = undefined;
        else if (failure === 'invalid UA') state.userAgent = 'botmux-shared-thread/not-a-version';
        else state.fail = failure;
        const card = await open();
        expect(card.elements.flatMap((e: any) => e.actions ?? [])).toEqual([]);
      } finally { await close(); }
    },
  );

  it('accepts a provider-filtered catalogue at the minimum supported version', async () => {
    const { state, open, close } = await setup();
    try {
      state.userAgent = 'botmux-shared-thread/0.169.0 (minimum)';
      const card = await open();
      const select = card.elements.flatMap((e: any) => e.actions ?? [])[0];
      expect(select.options.map((o: any) => o.value)).toEqual(['example-a', 'example-b']);
    } finally { await close(); }
  });

  it('withholds the default-provider catalogue from a pre-0.169 server', async () => {
    const { state, open, writes, close } = await setup();
    try {
      state.userAgent = 'botmux-shared-thread/0.168.0 (legacy)';
      state.ignoreModelProvider = true;
      const card = await open();
      expect(card.elements.flatMap((e: any) => e.actions ?? [])).toEqual([]);
      expect(writes).toEqual([]);
    } finally { await close(); }
  });

  it('does not write through a modern card after the shared server downgrades', async () => {
    const { state, open, pick, writes, close } = await setup();
    try {
      const modernCard = await open();
      state.userAgent = 'botmux-shared-thread/0.168.0 (legacy)';
      state.ignoreModelProvider = true;
      const result = await pick(modernCard, 'openai-a');
      expect(result.toast.type).not.toBe('success');
      expect(writes).toEqual([]);
    } finally { await close(); }
  });

  it.each([
    'foreign', 'busy', 'rebound', 'revoked', 'disconnect', 'invalid result',
    'desktop turn', 'desktop model', 'desktop provider', 'isolation', 'stale card',
  ])('fails closed on %s', async reason => {
    const { ds, state, open, pick, writes, close } = await setup();
    try {
      const card = await open();
      if (reason === 'isolation') getBot(LARK_APP_ID).config.readIsolation = true;
      if (reason === 'stale card') state.model = 'example-c';
      if (reason === 'desktop turn') state.onList = () => { state.status = 'active'; };
      if (reason === 'desktop model') state.onList = () => { state.model = 'example-c'; };
      if (reason === 'desktop provider') state.onList = () => { state.provider = 'other'; };
      if (reason === 'invalid result') state.invalidResult = true;
      if (reason === 'busy') state.status = 'active';
      if (reason === 'rebound') ds.session.cliSessionId = 'thread-b';
      if (reason === 'revoked') state.onList = () => { getBot(LARK_APP_ID).config.replyCardActions = false; };
      if (reason === 'disconnect') state.fail = 'thread/settings/update';
      const result = await pick(card, reason === 'foreign' ? 'hidden' : 'example-b');
      expect(result.toast.type).not.toBe('success');
      expect(writes).toHaveLength(reason === 'disconnect' || reason === 'invalid result' ? 1 : 0);
      expect(requestSessionRestartMock).not.toHaveBeenCalled();
      expect(writeSessionModelPinMock).not.toHaveBeenCalled();
    } finally { await close(); }
  });
});

describe('reply_model_pick action', () => {
  it.each(['session_model_pick', 'reply_model_pick'] as const)(
    '%s shows model and effort together and saves the next-launch effort',
    async origin => {
      enableMenu();
      const ds = makeDs({ activeModel: 'opus', activeReasoningEffort: 'high',
        sessionOverrides: { suspendedColdResume: true, reasoningEffort: 'high' }, worker: null });
      sessionReasoningControlMock.mockImplementation(current => ({
        choices: ['low', 'medium', 'high'], selected: current.session.reasoningEffort,
        claude: { model: 'opus' },
      }));
      setSessionReasoningEffortMock.mockImplementation((current: DaemonSession, effort) => {
        current.session.reasoningEffort = effort;
        return 'saved';
      });
      const parseControls = (card: any) => card.elements.flatMap((element: any) => element.actions ?? []);
      const card = JSON.parse(buildSessionModelPickerCard(ds, ROOT, ['opus', 'sonnet'], 'opus', 'en', origin));
      const controls = parseControls(card);
      expect(controls.map((control: any) => control.value.action)).toEqual([origin, 'session_effort_pick']);
      const callback = { ...pickData('medium'), action: { value: controls[1].value, option: 'medium' } };
      const deliver = vi.fn();
      const deps = depsWith(ds, deliver);
      const result = await handleCardAction(callback, deps, LARK_APP_ID);
      expect(result.toast.type).toBe('success');
      expect(parseControls(result.card.data)[1].initial_option).toBe('medium');
      expect(ds.activeReasoningEffort).toBe('high');
      expect(deliver).not.toHaveBeenCalled();
      expect(requestSessionRestartMock).not.toHaveBeenCalled();
      const replay = await handleCardAction(callback, deps, LARK_APP_ID);
      expect(replay.toast.type).toBe('warning');
      expect(setSessionReasoningEffortMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['session_model_pick', 'reply_model_pick'] as const)(
    '%s applies repeated Codex model pins by restart without competing raw input', async origin => {
      enableMenu('codex');
      const ds = makeDs({ sessionOverrides: { cliId: 'codex' } });
      const deliver = vi.fn();
      const deps = depsWith(ds, deliver);
      for (const model of ['sonnet', 'opus', 'sonnet']) {
        const result = await handleCardAction(pickData(model, undefined, origin), deps, LARK_APP_ID);
        expect(result.toast.type).toBe('success');
        expect(ds.session.modelPin).toMatchObject({ model, source: 'card', setBy: OWNER });
      }
      expect(requestSessionRestartMock).toHaveBeenCalledTimes(3);
      expect(requestSessionRestartMock).toHaveBeenCalledWith(ds, expect.objectContaining({ source: 'card' }), { applyModelPinNow: true });
      expect(deliver).not.toHaveBeenCalled();
    },
  );

  it('does not require raw passthrough transport for a managed Codex model restart', async () => {
    enableMenu('codex');
    const ds = makeDs({ sessionOverrides: { cliId: 'codex' } });
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(ds.session.modelPin?.model).toBe('sonnet');
    expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
  });

  it('reports a rejected restart without falling back to ambiguous raw input', async () => {
    enableMenu('codex');
    const ds = makeDs({ sessionOverrides: { cliId: 'codex' } });
    requestSessionRestartMock.mockReturnValueOnce(undefined as any);
    const deliver = vi.fn();
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(ds.session.modelPin?.model).toBe('sonnet');
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each(['antigravity', 'traex'] as const)(
    'refuses the %s reply-card model pick before pin/delivery/restart when /model is disabled (R2 blocker 2)',
    async cliId => {
    enableMenu(cliId);
    vi.mocked(getBot).mockReturnValue({
      config: {
        larkAppId: 'app_test', larkAppSecret: 'secret', cliId, replyCardActions: true,
        disabledPassthroughCommands: ['/model'],
      },
      resolvedAllowedUsers: [],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    } as any);
    const ds = makeDs({ sessionOverrides: { cliId } });
    // The delivery seam would itself reject (R1 fix); the card handler must
    // not reach it or write the pin / request the restart either — including
    // restart-only CLIs whose delivery seam is never called.
    const deliver = vi.fn(async () => false);
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('禁用');
    expect(writeSessionModelPinMock).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(ds.session.modelPin).toBeUndefined();
  });

  it('reports a timed-out restart after saving the model pin', async () => {
    enableMenu('codex');
    const ds = makeDs({ sessionOverrides: { cliId: 'codex' } });
    const deps = depsWith(ds, vi.fn());
    const result = await handleCardAction(pickData('sonnet'), deps, LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    const observer = requestSessionRestartMock.mock.calls[0][1];
    await observer.notify('timed_out');
    expect(deps.sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.session.modelPin?.model).toBe('sonnet');
    expect(deps.deliverPassthroughCommand).not.toHaveBeenCalled();
  });

  it.each(['session_model_pick', 'reply_model_pick'] as const)(
    'traex %s applies the pin through the managed restart with no raw /model write',
    async origin => {
      enableMenu('traex');
      const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
      const deliver = vi.fn();
      const deps = depsWith(ds, deliver);
      const result = await handleCardAction(pickData('sonnet', undefined, origin), deps, LARK_APP_ID);
      expect(result.toast.type).toBe('success');
      expect(ds.session.modelPin).toMatchObject({ model: 'sonnet', source: 'card', setBy: OWNER });
      // The raw write into the generation being torn down is the source of
      // the false raw_input_write_failed notice; it must never be attempted.
      expect(deliver).not.toHaveBeenCalled();
      expect(deps.sessionReply).not.toHaveBeenCalled();
      expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
      expect(latestModelForRespawnMock).toHaveBeenCalledWith(ds, { record: false });
      expect(requestSessionRestartMock).toHaveBeenCalledWith(
        ds, expect.objectContaining({ source: 'card' }), { applyModelPinNow: true, codexRpcInput: false, model: 'sonnet' },
      );
      // Pin persistence precedes the restart request.
      expect(writeSessionModelPinMock.mock.invocationCallOrder[0])
        .toBeLessThan(requestSessionRestartMock.mock.invocationCallOrder[0]);
    },
  );

  it('traex reports a restart start failure while retaining the pin and skipping delivery', async () => {
    enableMenu('traex');
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    requestSessionRestartMock.mockReturnValueOnce({ startFailure: { error: new Error('ipc closed') } } as any);
    const deliver = vi.fn();
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).toContain('CLI 应用失败');
    expect(ds.session.modelPin?.model).toBe('sonnet');
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each(['failed', 'timed_out'] as const)(
    'traex notifies a %s restart after saving the pin without sending /model',
    async status => {
      enableMenu('traex');
      const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
      const deps = depsWith(ds, vi.fn());
      const result = await handleCardAction(pickData('sonnet'), deps, LARK_APP_ID);
      expect(result.toast.type).toBe('success');
      const observer = requestSessionRestartMock.mock.calls[0][1];
      await observer.notify(status);
      expect(deps.sessionReply).toHaveBeenCalledTimes(1);
      expect(String(deps.sessionReply.mock.calls[0][1])).toContain('/restart');
      expect(ds.session.modelPin?.model).toBe('sonnet');
      expect(deps.deliverPassthroughCommand).not.toHaveBeenCalled();
    },
  );

  it('traex hybrid RPC sessions keep the native /model write because remote resume omits --model', async () => {
    enableMenu('traex');
    effectiveRpcInputMock.mockReturnValue(true);
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    const deliver = vi.fn(() => true);
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(effectiveRpcInputMock).toHaveBeenCalledWith(ds);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1]).toBe('/model sonnet');
    // Legacy path: no applyModelPinNow intent (the restart argv cannot carry it),
    // but the post-pin hybrid mode is frozen into the IPC for this restart.
    expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
    expect(requestSessionRestartMock.mock.calls[0][2]).toEqual({ codexRpcInput: true, model: 'sonnet' });
  });

  it('re-resolves RPC mode after model discovery so a mid-discovery toggle is honored', async () => {
    enableMenu('traex');
    // Guard resolves terminal (no seam needed), but the bot toggles RPC on while
    // model discovery is awaited; the branch must re-resolve and keep the write.
    effectiveRpcInputMock
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    const deliver = vi.fn(() => true);
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1]).toBe('/model sonnet');
    expect(requestSessionRestartMock.mock.calls[0][2]).toEqual({ codexRpcInput: true, model: 'sonnet' });
  });

  it('rolls back the pin when a terminal→hybrid toggle leaves no passthrough seam', async () => {
    enableMenu('traex');
    // The guard saw terminal mode and skipped the seam requirement; RPC flips
    // on during discovery. The post-write recheck finds hybrid without a seam,
    // so the just-written pin is rolled back and no restart is requested.
    effectiveRpcInputMock
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(writeSessionModelPinMock).toHaveBeenCalledTimes(2);
    expect(writeSessionModelPinMock.mock.calls[1][1]).toBeUndefined();
    expect(ds.session.modelPin).toBeUndefined();
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
  });

  it('resolves the mode after the pin write so Auto→concrete keeps the native write', async () => {
    enableMenu('traex');
    // The real resolver reports terminal while the virtual `auto` choice is
    // active and hybrid after a concrete pin is written. A stateful mock
    // mirrors that post-pin transition: the decision must not be frozen from
    // the pre-pin Auto state, and the hybrid mode is frozen into the IPC.
    effectiveRpcInputMock.mockImplementation((sessionDs: any) => Boolean(sessionDs.session.modelPin));
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    const deliver = vi.fn(() => true);
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1]).toBe('/model sonnet');
    // The authoritative mode resolution must happen after the pin write (the
    // first call is the pre-await guard; the second is the post-pin decision).
    expect(writeSessionModelPinMock.mock.invocationCallOrder[0])
      .toBeLessThan(effectiveRpcInputMock.mock.invocationCallOrder[1]);
    expect(requestSessionRestartMock).toHaveBeenCalledWith(
      ds, expect.objectContaining({ source: 'card' }), { codexRpcInput: true, model: 'sonnet' },
    );
  });

  it('honors a hybrid→terminal toggle after discovery and uses the restart-only path', async () => {
    enableMenu('traex');
    // Guard saw hybrid (seam required); RPC flips off during discovery, so the
    // pre-write recheck selects the argv restart and no `/model` write is sent.
    effectiveRpcInputMock
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    const deliver = vi.fn(() => true);
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(deliver).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
    expect(requestSessionRestartMock).toHaveBeenCalledWith(
      ds, expect.objectContaining({ source: 'card' }), { applyModelPinNow: true, codexRpcInput: false, model: 'sonnet' },
    );
  });

  it('does not require the raw passthrough seam for a terminal traex restart', async () => {
    enableMenu('traex');
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(ds.session.modelPin?.model).toBe('sonnet');
    expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
  });

  it('rejects a hybrid RPC traex pick without the passthrough seam before any side effect', async () => {
    enableMenu('traex');
    effectiveRpcInputMock.mockReturnValue(true);
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(writeSessionModelPinMock).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
  });

  it.each(['permission', 'busy', 'replacement', 'dead', 'transfer', 'generation'])(
    'does not save or restart a Codex model after %s changes during discovery', async reason => {
      enableMenu('codex');
      let resolve!: (models: string[] | null) => void;
      detectModelsMock.mockImplementation(() => new Promise(r => { resolve = r; }));
      const ds = makeDs({ sessionOverrides: { cliId: 'codex' } });
      const deps = depsWith(ds, vi.fn());
      const pending = handleCardAction(pickData('sonnet'), deps, LARK_APP_ID);
      if (reason === 'permission') vi.mocked(canOperate).mockReturnValue(false);
      if (reason === 'busy') sessionAcceptsDirectCommandMock.mockReturnValue(false);
      if (reason === 'replacement') deps.activeSessions.set(sessionKey(ROOT, LARK_APP_ID), makeDs({ sessionOverrides: { sessionId: 'replacement', cliId: 'codex' } }));
      if (reason === 'dead') ds.worker = { killed: true } as any;
      if (reason === 'transfer') isSessionTransferringMock.mockReturnValue(true);
      if (reason === 'generation') ds.workerGeneration = 2;
      resolve(null);
      const result = await pending;
      expect(result.toast.type).toBe('warning');
      expect(writeSessionModelPinMock).not.toHaveBeenCalled();
      expect(requestSessionRestartMock).not.toHaveBeenCalled();
      expect(deps.deliverPassthroughCommand).not.toHaveBeenCalled();
    },
  );


  it('rejects a Claude picker callback after a session switches runtimes', async () => {
    const ds = makeDs();
    const callback = pickData('sonnet', ds, 'session_model_pick');
    ds.session.cliId = 'codex';
    enableMenu('codex');
    const deliver = vi.fn();
    const result = await handleCardAction(callback, depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(writeSessionModelPinMock).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each([true, false])('refreshes a flat-group private picker with delivery success=%s', async canSend => {
    enableMenu();
    const ds = makeDs({ scope: 'chat', sessionOverrides: { scope: 'chat' } });
    const render = () => JSON.parse(buildSessionModelPickerCard(ds, ds.chatId, ['sonnet', 'opus'], undefined,
      'en', 'reply_model_pick', undefined, OWNER));
    const model = render().elements.find((element: any) => element.tag === 'action').actions[0];
    const data = { ...pickData('sonnet'), action: { value: model.value, option: 'sonnet' } };
    vi.mocked(sendEphemeralCard).mockClear();
    vi.mocked(deleteEphemeralCard).mockClear();
    if (!canSend) vi.mocked(sendEphemeralCard).mockRejectedValueOnce(new Error('Feishu unavailable'));
    const saved = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(saved.toast.type).toBe('success');
    expect(saved.card).toBeUndefined();
    expect(ds.session.modelPin?.model).toBe('sonnet');
    expect(sendEphemeralCard).not.toHaveBeenCalled();
    if (!canSend) {
      await expect(saved.afterAck()).rejects.toThrow('Feishu unavailable');
      expect(deleteEphemeralCard).not.toHaveBeenCalled();
    } else {
      await saved.afterAck();
      expect(sendEphemeralCard).toHaveBeenCalledWith(LARK_APP_ID, ds.chatId, OWNER, expect.any(String));
      expect(deleteEphemeralCard).toHaveBeenCalledWith(LARK_APP_ID, 'om_picker_card', { acceptWithdrawn: true });
      expect(vi.mocked(sendEphemeralCard).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(deleteEphemeralCard).mock.invocationCallOrder[0]);
    }
  });

  it('does not pin an old account model if the provider changes while the Claude callback waits to write', async () => {
    enableMenu();
    const bot = getBot(LARK_APP_ID);
    const firstGateway = 'https://first.example.com';
    const secondGateway = 'https://second.example.com';
    bot.config.env = { ANTHROPIC_BASE_URL: firstGateway };
    // 合并后 model-catalog-request 在本文件被 mock：让 probe 模拟真实上下文，
    // 把 Bot env 叠进 probeEnv，并用 env 内容作 fingerprint 身份（真实实现是
    // 规范化 env 的 sha256），快照键才能感知等锁期间的网关切换。
    modelCatalogProbeContextMock.mockImplementation((_key: string, botConfig: any) => ({
      cliId: 'claude-code',
      runtimeExecutable: undefined,
      runtimeContext: 'mock-probe-runtime-context',
      probeEnv: { ...(botConfig?.env ?? {}) },
      probeSettingsEnv: {},
      fingerprint: JSON.stringify(botConfig?.env ?? {}),
      configDir: botConfig?.cliConfigDir,
      canProbe: true,
    }));
    detectModelsMock.mockImplementation(async (_key, opts) => {
      const gateway = opts?.probeEnv?.ANTHROPIC_BASE_URL;
      if (gateway === firstGateway) return ['model-first'];
      if (gateway === secondGateway) return ['model-second'];
      return [];
    });
    const ds = makeDs();

    const entered = deferred<void>();
    const switchAccount = deferred<void>();
    const configWrite = botMutation.withBotTurnMutation(LARK_APP_ID, async () => {
      entered.resolve();
      await switchAccount.promise;
      bot.config.env = { ANTHROPIC_BASE_URL: secondGateway };
    });
    await entered.promise;
    const acquire = botMutation.tryWithBotTurnMutation;
    const waiting = vi.spyOn(botMutation, 'tryWithBotTurnMutation').mockImplementationOnce((appId, timeout, action) => {
      const pending = acquire(appId, timeout, action);
      switchAccount.resolve();
      return pending;
    });
    try {
      const result = await handleCardAction(pickData('model-first', ds), depsWith(ds), LARK_APP_ID);
      expect(ds.session.modelPin).toBeUndefined();
      expect(result.toast.type).toBe('warning');
    } finally {
      switchAccount.resolve();
      await configWrite;
      waiting.mockRestore();
    }
    const fresh = await handleCardAction(pickData('model-second', ds), depsWith(ds), LARK_APP_ID);
    expect(fresh.toast.type).toBe('success');
    expect(ds.session.modelPin?.model).toBe('model-second');
  });

  it('does not replace a private picker with options removed between save and acknowledgement', async () => {
    enableMenu();
    const bot = getBot(LARK_APP_ID);
    bot.config.customModelsOnly = true;
    bot.config.customModels = ['old-model', 'selected-model'];
    const ds = makeDs({ scope: 'chat', sessionOverrides: { scope: 'chat' } });
    const card = JSON.parse(buildSessionModelPickerCard(ds, ds.chatId, bot.config.customModels, undefined,
      'en', 'reply_model_pick', undefined, OWNER));
    const select = card.elements.find((element: any) => element.tag === 'action').actions[0];
    const data = { ...pickData('selected-model'), action: { value: select.value, option: 'selected-model' } };
    vi.mocked(sendEphemeralCard).mockClear();
    vi.mocked(deleteEphemeralCard).mockClear();
    const saved = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(saved.toast.type).toBe('success');
    expect(ds.session.modelPin?.model).toBe('selected-model');

    bot.config.customModels = ['selected-model'];
    await saved.afterAck();
    // Suppressing the stale refresh and rebuilding from the new list are both valid.
    const replacements = vi.mocked(sendEphemeralCard).mock.calls;
    for (const [, , , payload] of replacements) {
      const actions = JSON.parse(payload).elements.flatMap((element: any) => element.actions ?? []);
      const select = actions.find((action: any) => action.value?.action === 'reply_model_pick');
      expect(select.options.map((option: any) => option.value)).not.toContain('old-model');
    }
    if (!replacements.length) expect(deleteEphemeralCard).not.toHaveBeenCalled();
  });

  it('renders a configured gateway model once and accepts that same model on callback', async () => {
    enableMenu();
    const bot = getBot(LARK_APP_ID);
    const gateway = 'gateway/custom_model-v2:1.0';
    bot.config.customModels = [gateway, 'opus'];
    bot.config.model = 'gateway/default-model';
    detectModelsMock.mockResolvedValue(['opus', gateway, 'other-model']);
    const ds = makeDs({ activeModel: 'gateway/current-model' });
    const deliver = vi.fn();
    const opened = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
    await opened.afterAck();
    const select = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2])
      .elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.options.map((option: any) => option.value)).toEqual([
      gateway, 'opus', 'gateway/default-model', 'gateway/current-model', 'other-model',
    ]);
    expect(select.initial_option).toBe('gateway/default-model');
    const saved = await handleCardAction({
      ...pickData(gateway), action: { value: select.value, option: gateway },
    }, depsWith(ds, deliver), LARK_APP_ID);
    expect(saved.toast.type).toBe('success');
    expect(ds.session.modelPin?.model).toBe(gateway);
    expect(deliver).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
    const updated = saved.card.data.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(updated.initial_option).toBe(gateway);
    expect(updated.value.claude_settings_version).not.toBe(select.value.claude_settings_version);
  });

  it('rejects a custom model removed before discovery finishes', async () => {
    enableMenu();
    const bot = getBot(LARK_APP_ID);
    bot.config.customModels = ['gateway/removed-model'];
    detectModelsMock.mockImplementationOnce(async () => {
      delete bot.config.customModels;
      return null;
    });
    const deliver = vi.fn();
    const ds = makeDs();
    const result = await handleCardAction(pickData('gateway/removed-model', ds), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('refuses a slug missing from the catalogue even if character-legal', async () => {
    enableMenu();
    const ds = makeDs();
    const deliver = vi.fn();
    const result = await handleCardAction(pickData('not-a-real-model', ds), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(result.toast.type).toBe('warning');
  });

  it('refuses a malformed slug with a warning (PTY injection defence)', async () => {
    enableMenu();
    const ds = makeDs();
    const deliver = vi.fn();
    const result = await handleCardAction(pickData('sonnet\nrm -rf /', ds), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('keeps refusing #variant slugs on the PTY-injected session picker', async () => {
    enableMenu();
    const ds = makeDs();
    const deliver = vi.fn();
    // Even when the catalogue advertises it, the injected command stays strict.
    detectModelsMock.mockResolvedValue(['sonnet', 'sonnet#thinking']);
    const result = await handleCardAction(pickData('sonnet#thinking', ds), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('refuses while the session is busy', async () => {
    enableMenu();
    sessionAcceptsDirectCommandMock.mockReturnValue(false);
    const ds = makeDs();
    const deliver = vi.fn();
    const result = await handleCardAction(pickData('sonnet', ds), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(result.toast.type).toBe('warning');
  });

  it('refuses for CLIs without a raw passthrough surface', async () => {
    enableMenu('codex-app');
    const ds = makeDs({ sessionOverrides: { cliId: 'codex-app' } as any });
    const deliver = vi.fn();
    const result = await handleCardAction(pickData('gpt-5.6-sol'), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(result.toast.content).toContain('终端内使用 /model');
  });

  it('refuses when the worker is dead', async () => {
    enableMenu();
    const ds = makeDs({ worker: { killed: true } as any });
    const result = await handleCardAction(pickData('sonnet', ds), depsWith(ds, vi.fn()), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
  });

  it('respects the canOperate gate', async () => {
    enableMenu();
    vi.mocked(canOperate).mockReturnValue(false);
    const ds = makeDs();
    const deliver = vi.fn();
    const result = await handleCardAction(pickData('sonnet'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result).toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe('/models shortcut', () => {
  it('annotates every native model without changing the switch payload or losing zero and overload', async () => {
    enableMenu('traex');
    const models = ['GPT-5.4', 'GPT-6.1-Sol', 'Seed-Code'];
    detectModelsMock.mockResolvedValue(models);
    readTraexModelLoadsMock.mockResolvedValue(new Map([['gpt-5.4', 0], ['gpt-6.1-sol', 123]]));
    const ds = makeDs({ activeModel: models[0], sessionOverrides: { cliId: 'traex' } });
    await showSessionModelPicker(ds, ROOT, OWNER, undefined, vi.fn(async () => 'om_reply'), 'zh');
    const card = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    const select = card.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.options.map((o: any) => o.value)).toEqual(models);
    expect(select.options[0].text.content).toMatch(/\b0%/);
    expect(select.options[1].text.content).toMatch(/\b123%/);
    expect(select.options[2].text.content).not.toMatch(/\d+%/);
    expect(select.initial_option).toBe(models[0]);
    expect(readTraexModelLoadsMock).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/tmp/proj', env: expect.any(Object) }));
    expect(ds.activeModel).toBe(models[0]);
    const deliver = vi.fn();
    const data = pickData(models[1]);
    data.action.value.action = 'session_model_pick';
    const result = await handleCardAction(data, depsWith(ds, deliver), LARK_APP_ID);
    // TraeX applies the pin through the managed restart's --model launch arg;
    // the pre-restart raw `/model` write is removed to avoid the teardown race.
    expect(result.toast.type).toBe('success');
    expect(deliver).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
    expect(requestSessionRestartMock).toHaveBeenCalledWith(
      ds, expect.objectContaining({ source: 'card' }), { applyModelPinNow: true, codexRpcInput: false, model: 'sonnet' },
    );
  });

  it.each(['null', 'error'])('keeps all models selectable when the load query returns %s', async failure => {
    enableMenu('traex');
    detectModelsMock.mockResolvedValue(['GPT-5.4', 'Seed-Code']);
    if (failure === 'error') readTraexModelLoadsMock.mockRejectedValue(new Error('offline'));
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    await showSessionModelPicker(ds, ROOT, OWNER, undefined, vi.fn(async () => 'om_reply'), 'en');
    const card = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    const select = card.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.options.map((o: any) => o.value)).toEqual(['GPT-5.4', 'Seed-Code']);
    expect(select.options.every((o: any) => !/\d+%/.test(o.text.content))).toBe(true);
  });

  it.each(['other-cli', 'wrapper', 'remote', 'changed-default'])('does not probe a host TraeX account for %s', async kind => {
    enableMenu(kind === 'changed-default' ? 'claude-code' : 'traex');
    const ds = makeDs({ sessionOverrides: { cliId: kind === 'other-cli' ? 'claude-code' : 'traex',
      ...(kind === 'wrapper' ? { wrapperCli: 'ttadk' } : {}),
      ...(kind === 'remote' ? { backendType: 'remote-runner' } : {}) } });
    await showSessionModelPicker(ds, ROOT, OWNER, undefined, vi.fn(async () => 'om_reply'), 'zh');
    expect(readTraexModelLoadsMock.mock.calls.length).toBe(0);
  });

  it('does not probe a traex helper for a native non-traex bot shape', async () => {
    // Bot and session consistently native non-traex: the downstream
    // runtimeContext gate cannot save this, so the `key !== 'traex'` gate is
    // the only thing preventing a traex-protocol app-server per render.
    enableMenu('coco');
    const ds = makeDs({ sessionOverrides: { cliId: 'coco' } });
    await showSessionModelPicker(ds, ROOT, OWNER, undefined, vi.fn(async () => 'om_reply'), 'zh');
    expect(readTraexModelLoadsMock.mock.calls.length).toBe(0);
  });

  it.each(['permission', 'worker', 'transfer', 'killed'])('does not deliver a picker after %s changes during the load query', async change => {
    enableMenu('traex');
    let finish!: (loads: Map<string, number> | null) => void;
    readTraexModelLoadsMock.mockImplementation(() => new Promise(r => { finish = r; }));
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    const pending = showSessionModelPicker(ds, ROOT, OWNER, undefined, vi.fn(async () => 'om_reply'), 'zh');
    if (change === 'permission') vi.mocked(canOperate).mockReturnValue(false);
    else if (change === 'worker') ds.workerGeneration = 42;
    else if (change === 'transfer') isSessionTransferringMock.mockReturnValue(true);
    else (ds.worker as any).killed = true;
    finish(new Map([['gpt-5.4', 0]]));
    await pending;
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
  });

  it('includes load metadata in the reply menu after the acknowledgement', async () => {
    enableMenu('traex');
    detectModelsMock.mockResolvedValue(['GPT-5.4']);
    readTraexModelLoadsMock.mockResolvedValue(new Map([['gpt-5.4', 67]]));
    const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
    const result = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
    await result.afterAck();
    const card = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    const select = card.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.options[0].value).toBe('GPT-5.4');
    expect(select.options[0].text.content).toMatch(/\b67%/);
  });

  it('keeps a removed strict model out of the public reply after private delivery fails', async () => {
    const bot = getBot(LARK_APP_ID);
    bot.config.customModelsOnly = true;
    bot.config.customModels = ['retired-model', 'remaining-model'];
    const ds = makeDs({ scope: 'chat', sessionOverrides: { scope: 'chat' } });
    const transport = await vi.importActual<typeof import('../src/core/worker-pool.js')>('../src/core/worker-pool.js');
    deliverEphemeralOrReplyMock.mockImplementationOnce(transport.deliverEphemeralOrReply);
    const attempted = deferred<string>();
    const failDelivery = deferred<void>();
    vi.mocked(sendEphemeralCard).mockImplementationOnce(async (_app, _chat, _user, card) => {
      attempted.resolve(card);
      await failDelivery.promise;
      throw new Error('Private card delivery failed');
    });
    const reply = vi.fn(async (_root: string, _content: string, _type?: string) => 'om_public');
    const pending = showSessionModelPicker(ds, ds.chatId, OWNER, undefined, reply, 'en');
    expect(await attempted.promise).toContain('retired-model');
    bot.config.customModels = ['remaining-model'];
    failDelivery.resolve();
    await pending;

    expect(reply).toHaveBeenCalledTimes(1);
    const [root, content] = reply.mock.calls[0];
    expect(root).toBe(ds.chatId);
    expect(content.trim()).not.toBe('');
    expect(content).not.toContain('retired-model');
  });

  it.each(['permission', 'worker-generation', 'transfer', 'worker-killed'])(
    'does not deliver the reply-menu model card when %s changes during the load query',
    async change => {
      enableMenu('traex');
      detectModelsMock.mockResolvedValue(['GPT-5.4']);
      const ds = makeDs({ sessionOverrides: { cliId: 'traex' } });
      const result = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
      expect(typeof result.afterAck).toBe('function');
      if (change === 'permission') vi.mocked(canOperate).mockReturnValue(false);
      else if (change === 'worker-generation') ds.workerGeneration = 42;
      else if (change === 'transfer') isSessionTransferringMock.mockReturnValue(true);
      else (ds.worker as any).killed = true;
      await result.afterAck();
      expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    },
  );

  it('opens a session-bound picker through the real command handler while reply menus are disabled', async () => {
    const ds = makeDs({ activeModel: 'sonnet' });
    const deps = depsWith(ds);
    await handleCommand('/models', ROOT, { messageId: 'om_models', senderId: OWNER, content: '/models' } as any, deps, LARK_APP_ID);
    const card = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    const select = card.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.value).toMatchObject({ action: 'session_model_pick', session_id: SID, lark_app_id: LARK_APP_ID, root_id: ROOT, chat_id: 'oc_chat' });
    expect(select.initial_option).toBeUndefined();
    expect(select.options).toContainEqual(expect.objectContaining({ value: 'sonnet' }));
    expect(select.options.map((o: any) => o.value)).toContain('sonnet');
    expect(ds.activeModel).toBe('sonnet');
  });

  it('does not create or start a session when no session exists', async () => {
    const deps = depsWith(undefined);
    await handleCommand('/models', ROOT, { messageId: 'om_models', senderId: OWNER, content: '/models' } as any, deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledTimes(1);
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    expect(deps.activeSessions.size).toBe(0);
  });

  it('rechecks operator permission before probing models', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const reply = vi.fn(async () => 'om_reply');
    await showSessionModelPicker(makeDs(), ROOT, OWNER, undefined, reply, 'zh');
    expect(reply).toHaveBeenCalled();
    expect(detectModelsMock).not.toHaveBeenCalled();
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
  });

  it.each(['codex-app', 'minimax', 'mira'])('does not offer a raw model picker for %s', async cliId => {
    const reply = vi.fn(async () => 'om_reply');
    await showSessionModelPicker(makeDs({ sessionOverrides: { cliId } as any }), ROOT, OWNER, undefined, reply, 'zh');
    expect(reply).toHaveBeenCalled();
    expect(detectModelsMock).not.toHaveBeenCalled();
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
  });

  it('uses the session CLI after the bot defaults change', async () => {
    enableMenu('codex-app');
    const ds = makeDs();
    await showSessionModelPicker(ds, ROOT, OWNER, undefined, vi.fn(async () => 'om_reply'), 'zh');
    expect(detectModelsMock).toHaveBeenCalledWith('claude-code', expect.anything());
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledTimes(1);
  });

  it.each(['shortcut', 'reply-menu'] as const)('keeps unpin available through the %s entry when the strict catalogue is empty', async entry => {
    const cliId = entry === 'shortcut' ? 'claude-code' : 'codex';
    enableMenu(cliId);
    const bot = getBot(LARK_APP_ID);
    bot.config.customModelsOnly = true;
    bot.config.customModels = undefined;
    const pin = { model: 'previous-model', source: 'command', setBy: OWNER, setAt: '2026-11-30T00:00:00Z' } as const;
    const ds = makeDs({ activeModel: pin.model, sessionOverrides: { cliId, model: pin.model, modelPin: pin } as any });
    if (entry === 'shortcut') {
      await showSessionModelPicker(ds, ROOT, OWNER, undefined, vi.fn(async () => 'om_reply'), 'zh');
    } else {
      const opened = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
      await opened.afterAck();
    }

    const card = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    const actions = card.elements.flatMap((element: any) => element.actions ?? []);
    const pickerAction = entry === 'shortcut' ? 'session_model_pick' : 'reply_model_pick';
    expect(actions.some((action: any) => action.value?.action === pickerAction)).toBe(false);
    expect(actions.find((action: any) => action.value?.action === 'session_model_unpin')?.value)
      .toMatchObject({ expected_pin_set_at: pin.setAt });
  });

  it('shows a notice instead of an empty select when no usable model slugs exist', async () => {
    detectModelsMock.mockResolvedValue(['bad model', 'bad\nmodel']);
    await showSessionModelPicker(makeDs(), ROOT, OWNER, undefined, vi.fn(async () => 'om_reply'), 'zh');
    const card = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    expect(card.elements.some((e: any) => e.tag === 'action')).toBe(false);
  });

  function shortcutPick(slug: string, ds?: DaemonSession) {
    return pickData(slug, ds, 'session_model_pick');
  }

  function codexDirectModelSession() {
    enableMenu('codex');
    return makeDs({ sessionOverrides: { cliId: 'codex' } });
  }

  it('saves a Claude model from /models when reply menus are disabled', async () => {
    const ds = makeDs();
    const deliver = vi.fn();
    const result = await handleCardAction(shortcutPick('sonnet', ds), depsWith(ds, deliver), LARK_APP_ID);
    expect(ds.session.modelPin?.model).toBe('sonnet');
    expect(deliver).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
    expect(result.toast.type).toBe('success');
  });

  it.each(['permission', 'busy', 'replacement', 'dead', 'transfer', 'generation'])('revalidates after model discovery: %s', async reason => {
    let resolve!: (models: string[] | null) => void;
    detectModelsMock.mockImplementation(() => new Promise<string[] | null>(r => { resolve = r; }));
    const ds = makeDs();
    const deliver = vi.fn();
    const deps = depsWith(ds, deliver);
    const pending = handleCardAction(shortcutPick('sonnet', ds), deps, LARK_APP_ID);
    // Detection is reached synchronously before the handler's first await.
    if (reason === 'permission') vi.mocked(canOperate).mockReturnValue(false);
    if (reason === 'busy') sessionAcceptsDirectCommandMock.mockReturnValue(false);
    if (reason === 'replacement') deps.activeSessions.set(sessionKey(ROOT, LARK_APP_ID), makeDs({ sessionOverrides: { sessionId: 'replacement' } }));
    if (reason === 'dead') ds.worker = { killed: true } as any;
    if (reason === 'transfer') isSessionTransferringMock.mockReturnValue(true);
    if (reason === 'generation') ds.workerGeneration = 2;
    resolve(null);
    const result = await pending;
    expect(deliver).not.toHaveBeenCalled();
    expect(result.toast.type).toBe('warning');
  });

  it('refuses a second concurrent Claude model choice from the superseded card', async () => {
    let resolve!: (models: string[] | null) => void;
    const probe = new Promise<string[] | null>(r => { resolve = r; });
    detectModelsMock.mockImplementation(() => probe);
    const ds = makeDs();
    const deliver = vi.fn();
    const deps = depsWith(ds, deliver);
    const first = handleCardAction(shortcutPick('sonnet', ds), deps, LARK_APP_ID);
    const second = handleCardAction(shortcutPick('opus', ds), deps, LARK_APP_ID);
    resolve(null);
    const results = await Promise.all([first, second]);
    expect(deliver).not.toHaveBeenCalled();
    expect(results.map(r => r.toast.type).sort()).toEqual(['success', 'warning']);
    expect(writeSessionModelPinMock).toHaveBeenCalledTimes(1);
  });

  it('gives legacy passthrough selections from the same card distinct turn identifiers', async () => {
    // TraeX/Codex/OnlyLoops use the restart-only path; a CLI that still relies
    // on the native `/model` write keeps per-click turn ids on the raw IPC.
    enableMenu('antigravity');
    const ds = makeDs({ sessionOverrides: { cliId: 'antigravity' } });
    const deliver = vi.fn(() => true);
    const deps = depsWith(ds, deliver);
    await handleCardAction(shortcutPick('sonnet'), deps, LARK_APP_ID);
    await handleCardAction(shortcutPick('opus'), deps, LARK_APP_ID);
    const ids = deliver.mock.calls.map((c: any) => c[2].turnId);
    expect(new Set(ids).size).toBe(2);
    expect(deliver.mock.calls.map((c: any) => c[2].messageId)).toEqual(['om_picker_card', 'om_picker_card']);
  });

  it('does not enqueue raw commands when applying a Codex model', async () => {
    const deliver = vi.fn(() => false);
    const result = await handleCardAction(shortcutPick('sonnet'), depsWith(codexDirectModelSession(), deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    expect(deliver).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
  });

  it('does not invite a retry when bookkeeping throws after the worker accepted the command', async () => {
    const deliver = vi.fn((_ds: any, _cmd: string, opts: any) => { opts.onDelivered(); throw new Error('bookkeeping failed'); });
    const result = await handleCardAction(shortcutPick('sonnet'), depsWith(codexDirectModelSession(), deliver), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
  });

  it('does not pass a chat id as the reply message when switching in a flat group session', async () => {
    enableMenu('codex');
    const ds = makeDs({ scope: 'chat', sessionOverrides: { scope: 'chat', cliId: 'codex' } });
    const deliver = vi.fn();
    const data = shortcutPick('sonnet');
    data.action.value.root_id = 'oc_chat';
    await handleCardAction(data, depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
  });

  it.each(['busy', 'permission', 'invalid', 'unsupported', 'dead', 'transfer'])('retains the existing model switch guard: %s', async reason => {
    const ds = makeDs();
    if (reason === 'busy') sessionAcceptsDirectCommandMock.mockReturnValue(false);
    if (reason === 'permission') vi.mocked(canOperate).mockReturnValue(false);
    if (reason === 'unsupported') ds.session.cliId = 'codex-app';
    if (reason === 'dead') ds.worker = { killed: true } as any;
    if (reason === 'transfer') isSessionTransferringMock.mockReturnValue(true);
    const deliver = vi.fn();
    await handleCardAction(shortcutPick(reason === 'invalid' ? 'sonnet\n/clear' : 'sonnet', ds), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe('/models bot defaults at top level', () => {
  function adminBot() {
    const bot = getBot(LARK_APP_ID) as any;
    bot.resolvedAllowedUsers = [OWNER];
    bot.config.model = 'opus';
    return bot;
  }
  function defaultPick(model = 'haiku', extra = {}) {
    return { operator: { open_id: OWNER },
      action: { value: { action: 'models_default_pick', lark_app_id: LARK_APP_ID, selection_key: 'claude-code', ...extra }, option: model },
      context: { open_message_id: 'om_defaults' } };
  }
  const modelSpec = { key: 'model', kind: 'string', configKey: 'model', clearable: true } as any;

  it('loads all top-level model labels and keeps the CLI default entry separate', async () => {
    const bot = adminBot();
    bot.config.cliId = 'traex';
    bot.config.model = 'GPT-5.4';
    detectModelsMock.mockResolvedValue(['GPT-5.4', 'Seed-Code']);
    readTraexModelLoadsMock.mockResolvedValue(new Map([['gpt-5.4', 48]]));
    const deps = depsWith(undefined);
    deps.invocationContext = 'new-topic';
    await handleCommand('/models', ROOT, { messageId: 'om_top', senderId: OWNER, content: '/models' } as any, deps, LARK_APP_ID);
    const card = JSON.parse(deps.sessionReply.mock.calls[0][1]);
    const select = card.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.options.map((o: any) => o.value)).toEqual(['__unset__', 'GPT-5.4', 'Seed-Code']);
    expect(select.options[0].text.content).not.toMatch(/\d+%/);
    expect(select.options[1].text.content).toMatch(/\b48%/);
    expect(select.options[2].text.content).not.toMatch(/\d+%/);
    expect(select.initial_option).toBe('GPT-5.4');
  });

  it('retains model load annotations after saving the default model', async () => {
    const bot = adminBot();
    bot.config.cliId = 'traex';
    detectModelsMock.mockResolvedValue(['GPT-5.4']);
    readTraexModelLoadsMock.mockResolvedValue(new Map([['gpt-5.4', 31]]));
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'GPT-5.4' } as any);
    vi.mocked(applyConfigField).mockImplementation(async (_app, _spec, value) => {
      bot.config.model = value;
      return { ok: true, newText: 'GPT-5.4' } as any;
    });
    const result = await handleCardAction(defaultPick('GPT-5.4', { selection_key: 'traex' }), depsWith(undefined), LARK_APP_ID);
    const select = result.card.data.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.initial_option).toBe('GPT-5.4');
    expect(select.options[1].text.content).toMatch(/\b31%/);
    expect(result.toast.type).toBe('success');
  });

  it('passes live modelLabels through the post-save default-picker rebuild (R2 P2-1)', async () => {
    const bot = adminBot();
    bot.config.cliId = 'qodercli';
    detectModelsMock.mockResolvedValue(['byok/o3']);
    catalogCapabilitiesMock.mockReturnValue([
      { slug: 'byok/o3', displayName: 'OpenAI o3', serviceTiers: [] },
    ]);
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'byok/o3' } as any);
    vi.mocked(applyConfigField).mockResolvedValue({ ok: true, newText: 'byok/o3' } as any);
    const result = await handleCardAction(
      defaultPick('byok/o3', { selection_key: 'qodercli' }),
      depsWith(undefined),
      LARK_APP_ID,
    );
    expect(result.toast.type).toBe('success');
    const select = result.card.data.elements.find((e: any) => e.tag === 'action').actions[0];
    const option = select.options.find((o: any) => o.value === 'byok/o3');
    expect(option).toBeDefined();
    // 重建卡片必须带上 live capabilities 的友好名，而不是退回原始 modelId。
    expect(option.text.content).toContain('OpenAI o3');
  });

  it('rejects a default model pick whose cliConfigDir generation changed after the card was rendered', async () => {
    const bot = adminBot();
    bot.config.cliConfigDir = '/profiles/b';
    vi.mocked(applyConfigField).mockClear();
    const result = await handleCardAction(
      defaultPick('a-only-model', { cli_config_dir: '/profiles/a' }),
      depsWith(undefined),
      LARK_APP_ID,
    );
    expect(result.toast.type).toBe('warning');
    expect(applyConfigField).not.toHaveBeenCalled();
  });

  it('R13: replace 目录开启后，replace 前发出的旧卡仍选内置 opus 时按当前严格目录拒绝落盘', async () => {
    const bot = adminBot();
    bot.config.cliConfigDir = '/profiles/replace';
    // 当前 settings 代际为 replace=true，轻量快照守卫返回权威目录只有 custom-model。
    readClaudeReplaceCatalogueMock.mockReturnValue({ models: ['custom-model'], identity: 'gen-replace-a' });
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'opus' } as any);
    vi.mocked(applyConfigField).mockClear();

    // 旧卡片的 action 值仍携带渲染时的目录代际（与当前目录一致），但选项里有
    // replace 开启前的内置模型 opus——目录代际守卫放行，严格目录守卫必须拦下。
    const result = await handleCardAction(
      defaultPick('opus', { cli_config_dir: '/profiles/replace' }),
      depsWith(undefined),
      LARK_APP_ID,
    );
    expect(result.toast.type).toBe('warning');
    expect(applyConfigField).not.toHaveBeenCalled();
  });

  it('R13: replace 严格目录内的声明模型正常落盘，并把严格名单与代际身份传入写锁前置条件', async () => {
    const bot = adminBot();
    bot.config.cliConfigDir = '/profiles/replace';
    // 写路径轻量快照 seam。
    readClaudeReplaceCatalogueMock.mockReturnValue({ models: ['custom-model'], identity: 'gen-replace-a' });
    // 保存后重建卡片仍走 picker 数据 seam（服务 mock 的 replace 标记驱动严格卡片）。
    catalogReplaceBuiltIn = true;
    detectModelsMock.mockResolvedValue(['custom-model']);
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'custom-model' } as any);
    vi.mocked(applyConfigField).mockImplementation(async (_app, _spec, value) => {
      bot.config.model = value;
      return { ok: true, newText: 'custom-model' } as any;
    });

    const result = await handleCardAction(
      defaultPick('custom-model', { cli_config_dir: '/profiles/replace' }),
      depsWith(undefined),
      LARK_APP_ID,
    );
    expect(result.toast.type).toBe('success');
    expect(applyConfigField).toHaveBeenCalledWith(
      LARK_APP_ID, modelSpec, 'custom-model',
      expect.objectContaining({
        selectionKey: 'claude-code',
        cliConfigDir: '/profiles/replace',
        strictPickerModels: ['custom-model'],
        strictConfigIdentity: 'gen-replace-a',
      }),
    );
    // 保存后重建的响应卡片同样是严格目录：只有清除项与声明模型。
    const refreshedSelect = result.card.data.elements.flatMap((e: any) => e.actions ?? [])
      .find((action: any) => action.value?.action === 'models_default_pick');
    expect(refreshedSelect.options.map((option: any) => option.value)).toEqual(['__unset__', 'custom-model']);
    // R17：轻量 helper 必须复用共享 probe 上下文解析出的 configDir/env 分层。
    expect(readClaudeReplaceCatalogueMock).toHaveBeenCalledWith(
      expect.objectContaining({ configDir: '/profiles/replace' }),
    );
  });

  it('R17: readIsolation 使 probe 上下文 canProbe=false 时不读源 profile 严格名单，按普通前置落盘', async () => {
    const bot = adminBot();
    bot.config.cliConfigDir = '/profiles/source-profile';
    bot.config.readIsolation = true;
    // 即使 helper seam 返回严格名单，canProbe=false 时也不得调用它。
    readClaudeReplaceCatalogueMock.mockReturnValue({ models: ['source-only-model'], identity: 'source-gen' });
    modelCatalogProbeContextMock.mockReturnValue({
      cliId: 'claude-code', canProbe: false, configDir: '/profiles/isolated-redirect',
      probeEnv: {}, probeSettingsEnv: {},
    });
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'custom-model' } as any);
    vi.mocked(applyConfigField).mockImplementation(async (_app, _spec, value) => {
      bot.config.model = value;
      return { ok: true, newText: 'custom-model' } as any;
    });

    const result = await handleCardAction(
      defaultPick('custom-model', { cli_config_dir: '/profiles/source-profile' }),
      depsWith(undefined),
      LARK_APP_ID,
    );
    expect(result.toast.type).toBe('success');
    expect(readClaudeReplaceCatalogueMock).not.toHaveBeenCalled();
    expect(applyConfigField).toHaveBeenCalledWith(
      LARK_APP_ID, modelSpec, 'custom-model',
      expect.objectContaining({ selectionKey: 'claude-code' }),
    );
    const precondition = vi.mocked(applyConfigField).mock.calls[0][3] as Record<string, unknown>;
    expect(precondition).not.toHaveProperty('strictPickerModels');
    expect(precondition).not.toHaveProperty('strictConfigIdentity');
  });

  it('R16: 点击 __unset__ 清除时不调用 replace 快照探测，直接落盘 null 且不带严格前置', async () => {
    const bot = adminBot();
    bot.config.cliConfigDir = '/profiles/replace';
    // 即使当前确实处于 replace 严格代际，清除动作也不需要目录校验。
    readClaudeReplaceCatalogueMock.mockReturnValue({ models: ['custom-model'], identity: 'gen-replace-a' });
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(applyConfigField).mockImplementation(async (_app, _spec, value) => {
      bot.config.model = value ?? undefined;
      return { ok: true, newText: 'cleared' } as any;
    });

    const result = await handleCardAction(
      defaultPick('__unset__', { cli_config_dir: '/profiles/replace' }),
      depsWith(undefined),
      LARK_APP_ID,
    );
    expect(result.toast.type).toBe('success');
    expect(readClaudeReplaceCatalogueMock).not.toHaveBeenCalled();
    expect(applyConfigField).toHaveBeenCalledWith(
      LARK_APP_ID, modelSpec, null,
      expect.objectContaining({ selectionKey: 'claude-code', cliConfigDir: '/profiles/replace' }),
    );
    const precondition = vi.mocked(applyConfigField).mock.calls[0][3] as Record<string, unknown>;
    expect(precondition).not.toHaveProperty('strictPickerModels');
    expect(precondition).not.toHaveProperty('strictConfigIdentity');
  });

  it('R16: 非 Claude 选择（codex 有效卡片）跳过 replace 快照守卫，按普通前置落盘', async () => {
    const bot = adminBot();
    bot.config.cliId = 'codex';
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'gpt-5' } as any);
    vi.mocked(applyConfigField).mockImplementation(async (_app, _spec, value) => {
      bot.config.model = value;
      return { ok: true, newText: 'gpt-5' } as any;
    });

    const result = await handleCardAction(
      defaultPick('gpt-5', { selection_key: 'codex' }),
      depsWith(undefined),
      LARK_APP_ID,
    );
    expect(result.toast.type).toBe('success');
    expect(readClaudeReplaceCatalogueMock).not.toHaveBeenCalled();
    expect(applyConfigField).toHaveBeenCalledWith(
      LARK_APP_ID, modelSpec, 'gpt-5',
      expect.objectContaining({ selectionKey: 'codex' }),
    );
    const precondition = vi.mocked(applyConfigField).mock.calls[0][3] as Record<string, unknown>;
    expect(precondition).not.toHaveProperty('strictPickerModels');
    expect(precondition).not.toHaveProperty('strictConfigIdentity');
  });

  it('R18: customModelsOnly 独占时跳过 settings replace 守卫，Bot custom 名单内选择正常落盘', async () => {
    const bot = adminBot();
    bot.config.customModelsOnly = true;
    bot.config.customModels = ['team-model'];
    bot.config.cliConfigDir = '/profiles/replace';
    // settings replace 名单与 Bot custom 名单冲突：若错误套用 settings 守卫，team-model 会被拒。
    readClaudeReplaceCatalogueMock.mockReturnValue({ models: ['settings-model'], identity: 'gen-settings' });
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'team-model' } as any);
    vi.mocked(applyConfigField).mockImplementation(async (_app, _spec, value) => {
      bot.config.model = value;
      return { ok: true, newText: 'team-model' } as any;
    });

    const result = await handleCardAction(
      defaultPick('team-model', { cli_config_dir: '/profiles/replace' }),
      depsWith(undefined),
      LARK_APP_ID,
    );
    expect(result.toast.type).toBe('success');
    // customModelsOnly 优先级更高：settings replace 快照守卫整条不进入。
    expect(readClaudeReplaceCatalogueMock).not.toHaveBeenCalled();
    expect(applyConfigField).toHaveBeenCalledWith(
      LARK_APP_ID, modelSpec, 'team-model',
      expect.objectContaining({ selectionKey: 'claude-code' }),
    );
    const precondition = vi.mocked(applyConfigField).mock.calls[0][3] as Record<string, unknown>;
    expect(precondition).not.toHaveProperty('strictPickerModels');
    expect(precondition).not.toHaveProperty('strictConfigIdentity');
  });

  it.each([false, true])('top-level /models shows bot defaults with an existing flat session: %s', async existing => {
    adminBot();
    const ds = makeDs({ scope: 'chat', sessionOverrides: { model: 'session-model' } });
    const deps = depsWith(existing ? ds : undefined);
    deps.invocationContext = 'new-topic';
    await handleCommand('/models', ROOT, { messageId: 'om_top', chatId: 'oc_chat', senderId: OWNER, content: '/models' } as any, deps, LARK_APP_ID);
    const card = JSON.parse(deps.sessionReply.mock.calls[0][1]);
    const select = card.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.value).toMatchObject({ action: 'models_default_pick', lark_app_id: LARK_APP_ID, selection_key: 'claude-code' });
    expect(select.initial_option).toBe('opus');
    expect(select.value.session_id).toBeUndefined();
    expect(ds.session.model).toBe('session-model');
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
  });

  it('topic replies keep selecting the session model', async () => {
    adminBot();
    const deps = depsWith(makeDs());
    deps.invocationContext = 'thread';
    await handleCommand('/models', ROOT, { messageId: 'om_in_topic', senderId: OWNER, content: '/models' } as any, deps, LARK_APP_ID);
    const card = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    expect(card.elements.find((e: any) => e.tag === 'action').actions[0].value.action).toBe('session_model_pick');
  });

  it('chat-level operate permission does not allow opening bot defaults', async () => {
    vi.mocked(canOperate).mockReturnValue(true);
    const deps = depsWith(undefined);
    deps.invocationContext = 'new-topic';
    await handleCommand('/models', ROOT, { messageId: 'om_top', senderId: OWNER, content: '/models' } as any, deps, LARK_APP_ID);
    expect(detectModelsMock).not.toHaveBeenCalled();
    expect(deps.sessionReply.mock.calls[0][2]).not.toBe('interactive');
  });

  it('updates only this bot model default through the existing config store', async () => {
    const bot = adminBot();
    const ds = makeDs({ activeModel: 'session-model', sessionOverrides: { model: 'session-model' } });
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'haiku' } as any);
    vi.mocked(applyConfigField).mockImplementation(async (_app, _spec, model) => {
      bot.config.model = model;
      return { ok: true, newText: 'haiku', effect: 'next-session' } as any;
    });
    const result = await handleCardAction(defaultPick('haiku', { field: 'cli' }), depsWith(ds), LARK_APP_ID);
    expect(applyConfigField).toHaveBeenCalledWith(LARK_APP_ID, modelSpec, 'haiku', {
      selectionKey: 'claude-code', requireLaunchModelSupport: true, requirePickerModelChoice: true, actorOpenId: OWNER, cliConfigDir: '',
    });
    expect(bot.config.model).toBe('haiku');
    expect(ds.session.model).toBe('session-model');
    expect(ds.activeModel).toBe('session-model');
    expect(result.toast.type).toBe('success');
    expect(result.card.data.elements.find((e: any) => e.tag === 'action').actions[0].initial_option).toBe('haiku');
  });

  it.each(['permission', 'wrong-app', 'changed-cli', 'bad-model', 'unsupported'])('rejects a default model selection: %s', async reason => {
    const bot = adminBot();
    const data = defaultPick();
    if (reason === 'permission') bot.resolvedAllowedUsers = [];
    if (reason === 'wrong-app') data.action.value.lark_app_id = 'other-app';
    if (reason === 'changed-cli') bot.config.cliId = 'codex';
    if (reason === 'bad-model') data.action.option = 'haiku\n/clear';
    if (reason === 'unsupported') bot.config.backendType = 'riff';
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    const result = await handleCardAction(data, depsWith(makeDs()), LARK_APP_ID);
    expect(applyConfigField).not.toHaveBeenCalled();
    expect(result.toast.type).not.toBe('success');
  });

  it('refreshes an old default-model card after the custom catalogue rejects its selection', async () => {
    const bot = adminBot();
    bot.config.customModelsOnly = true;
    bot.config.customModels = ['gateway/allowed'];
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'haiku' } as any);
    vi.mocked(applyConfigField).mockResolvedValue({ ok: false, reason: 'model_not_in_custom_picker' });

    const result = await handleCardAction(defaultPick('haiku'), depsWith(undefined), LARK_APP_ID);
    const select = result.card.data.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(result.toast.type).toBe('warning');
    expect(select.options.map((o: any) => o.value)).toEqual(['__unset__', 'gateway/allowed']);
    expect(select.placeholder.content).toBe('opus');
    expect(select.initial_option).toBeUndefined();
  });

  it.each(['cli', 'backend'])('does not stamp old model choices with changed defaults after saving: %s', async change => {
    const bot = adminBot();
    let resolveDetection!: (models: string[] | null) => void;
    let markStarted!: () => void;
    const detectionStarted = new Promise<void>(r => { markStarted = r; });
    // R13 后点击链路在写前严格目录解析与写后卡片重建各读一次目录；真实服务层
    // 有 in-flight 去重与 TTL 缓存，这里让所有调用共享同一个受控探测结果。
    const detection = new Promise<(string[] | null)>(resolve => { resolveDetection = resolve; });
    let firstDetectionCall = true;
    detectModelsMock.mockImplementation(() => {
      if (firstDetectionCall) { firstDetectionCall = false; markStarted(); }
      return detection;
    });
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'haiku' } as any);
    vi.mocked(applyConfigField).mockImplementation(async () => { bot.config.model = 'haiku'; return { ok: true, newText: 'haiku', effect: 'next-session' } as any; });
    const pending = handleCardAction(defaultPick(), depsWith(undefined), LARK_APP_ID);
    await detectionStarted;
    if (change === 'cli') bot.config.cliId = 'codex';
    else bot.config.backendType = 'riff';
    resolveDetection(['opus', 'sonnet']);
    const result = await pending;
    expect(result.toast.type).toBe('success');
    expect(result.card).toBeUndefined();
    expect(bot.config.model).toBe('haiku');
  });

  it.each([
    ['traex', 'GPT-6.1-Sol', ['low', 'medium', 'high', 'xhigh']],
    ['claude-code', 'sonnet', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['claude-code', 'haiku', []],
  ])('offers model-supported effort choices for %s / %s', (cliId, model, expected) => {
    const card = JSON.parse(buildDefaultModelPickerCard(LARK_APP_ID, [model as string], model as string, 'zh', cliId as string, { cliId: cliId as string, effort: 'high' }));
    const select = card.elements.filter((e: any) => e.tag === 'action')[1].actions[0];
    expect(select.value).toMatchObject({ action: 'models_default_effort_pick', expected_model: model, selection_key: cliId });
    expect(select.options.map((o: any) => o.value)).toEqual(['__unset__', ...expected as string[]]);
    expect(select.initial_option).toBe((expected as string[]).includes('high') ? 'high' : '__unset__');
  });

  function effortPick(effort = 'high', model = 'opus') {
    const data = defaultPick(effort, { field: 'model' });
    data.action.value.action = 'models_default_effort_pick';
    (data.action.value as any).expected_model = model;
    return data;
  }
  const effortSpec = { key: 'reasoningEffort', kind: 'enum', configKey: 'reasoningEffort', clearable: true } as any;

  it('writes default effort with a model precondition and keeps active session effort', async () => {
    const bot = adminBot();
    const ds = makeDs({ sessionOverrides: { reasoningEffort: 'low' } });
    vi.mocked(findConfigField).mockReturnValue(effortSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'high' } as any);
    vi.mocked(applyConfigField).mockImplementation(async (_app, _spec, effort) => {
      bot.config.reasoningEffort = effort;
      return { ok: true, newText: 'high', effect: 'next-session' } as any;
    });
    const result = await handleCardAction(effortPick(), depsWith(ds), LARK_APP_ID);
    expect(applyConfigField).toHaveBeenCalledWith(LARK_APP_ID, effortSpec, 'high', { selectionKey: 'claude-code', model: 'opus', requireLaunchModelSupport: true, actorOpenId: OWNER, cliConfigDir: '' });
    expect(ds.session.reasoningEffort).toBe('low');
    const select = result.card.data.elements.filter((e: any) => e.tag === 'action')[1].actions[0];
    expect(select.initial_option).toBe('high');
  });

  it('clears default effort without changing the model', async () => {
    const bot = adminBot();
    bot.config.reasoningEffort = 'high';
    vi.mocked(findConfigField).mockReturnValue(effortSpec);
    vi.mocked(applyConfigField).mockImplementation(async () => { bot.config.reasoningEffort = undefined; return { ok: true, newText: 'default' } as any; });
    const result = await handleCardAction(effortPick('__unset__'), depsWith(undefined), LARK_APP_ID);
    expect(applyConfigField).toHaveBeenCalledWith(LARK_APP_ID, effortSpec, null, { selectionKey: 'claude-code', model: 'opus', requireLaunchModelSupport: true, actorOpenId: OWNER, cliConfigDir: '' });
    expect(bot.config.model).toBe('opus');
    expect(result.toast.type).toBe('success');
  });

  it('rejects an effort card after the default model changed', async () => {
    const bot = adminBot();
    bot.config.model = 'sonnet';
    const result = await handleCardAction(effortPick('high', 'opus'), depsWith(undefined), LARK_APP_ID);
    expect(applyConfigField).not.toHaveBeenCalled();
    expect(result.toast.type).toBe('warning');
  });

  it('turns a locked selection conflict into a refresh prompt without a success card', async () => {
    adminBot();
    vi.mocked(findConfigField).mockReturnValue(effortSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'high' } as any);
    vi.mocked(applyConfigField).mockResolvedValue({ ok: false, reason: 'config_selection_changed' } as any);
    const result = await handleCardAction(effortPick(), depsWith(undefined), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(result.card).toBeUndefined();
  });

  it('keeps the old model and exposes an effort reset when a model pairing is incompatible', async () => {
    const bot = adminBot();
    bot.config.reasoningEffort = 'max';
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'haiku' } as any);
    vi.mocked(applyConfigField).mockResolvedValue({ ok: false, reason: 'reasoning_effort_not_supported_by_model' } as any);
    const result = await handleCardAction(defaultPick(), depsWith(undefined), LARK_APP_ID);
    expect(result.toast.type).toBe('warning');
    expect(bot.config.model).toBe('opus');
    const effort = result.card.data.elements.filter((e: any) => e.tag === 'action')[1].actions[0];
    expect(effort.options[0].value).toBe('__unset__');
  });

  it('keeps the current default selectable when the catalogue exceeds the Lark option limit', () => {
    const models = Array.from({ length: 75 }, (_, i) => `model-${i}`);
    const card = JSON.parse(buildDefaultModelPickerCard(LARK_APP_ID, models, 'model-74', 'zh', 'claude-code'));
    const select = card.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.options.length).toBeLessThanOrEqual(50);
    expect(select.initial_option).toBe('model-74');
    expect(select.options.map((o: any) => o.value)).toContain('model-74');
  });

  it('shows a stored #variant default as selected and lets it be re-submitted', async () => {
    const stored = 'minimax/MiniMax-M3.1-Flash#thinking';
    const card = JSON.parse(buildDefaultModelPickerCard(LARK_APP_ID, ['minimax/MiniMax-M3'], stored, 'zh', 'minimax', { cliId: 'minimax', effort: 'xhigh' }));
    const [modelSelect, effortSelect] = card.elements.filter((e: any) => e.tag === 'action').map((e: any) => e.actions[0]);
    expect(modelSelect.initial_option).toBe(stored);
    expect(modelSelect.options.map((o: any) => o.value)).toContain(stored);
    expect(effortSelect.initial_option).toBe('xhigh');

    adminBot();
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: stored } as any);
    vi.mocked(applyConfigField).mockResolvedValue({ ok: true, newText: stored, effect: 'next-session' } as any);
    await handleCardAction(defaultPick(stored), depsWith(undefined), LARK_APP_ID);
    expect(applyConfigField).toHaveBeenCalledWith(LARK_APP_ID, modelSpec, stored, expect.objectContaining({ requireLaunchModelSupport: true }));
  });

  it.each(['opus#', 'opus#a b', 'opus#x\n/clear', 'opus#a#b'])('still rejects a malformed default model value: %j', async model => {
    adminBot();
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    const result = await handleCardAction(defaultPick(model), depsWith(undefined), LARK_APP_ID);
    expect(applyConfigField).not.toHaveBeenCalled();
    expect(result.toast.type).not.toBe('success');
  });

  it('clears the default through the same model field', async () => {
    const bot = adminBot();
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(applyConfigField).mockImplementation(async (_app, _spec, model) => {
      bot.config.model = model ?? undefined;
      return { ok: true, newText: 'default', effect: 'next-session' } as any;
    });
    const result = await handleCardAction(defaultPick('__unset__'), depsWith(undefined), LARK_APP_ID);
    expect(applyConfigField).toHaveBeenCalledWith(LARK_APP_ID, modelSpec, null, {
      selectionKey: 'claude-code', requireLaunchModelSupport: true, requirePickerModelChoice: true, actorOpenId: OWNER, cliConfigDir: '',
    });
    expect(result.toast.type).toBe('success');
  });

  it('reports default persistence failure without changing the active session', async () => {
    adminBot();
    const ds = makeDs({ sessionOverrides: { model: 'session-model' } });
    vi.mocked(findConfigField).mockReturnValue(modelSpec);
    vi.mocked(coerceConfigValue).mockReturnValue({ ok: true, value: 'haiku' } as any);
    vi.mocked(applyConfigField).mockResolvedValue({ ok: false, reason: 'disk full' } as any);
    const result = await handleCardAction(defaultPick(), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('error');
    expect(ds.session.model).toBe('session-model');
  });
});

describe('/models topic reasoning effort', () => {
  function setup() {
    const ds = makeDs({ activeModel: 'sonnet', activeReasoningEffort: 'high', sessionOverrides: { cliId: 'traex', cliSessionId: 'native-topic' } });
    topicReasoningControlMock.mockImplementation(() => ({ model: 'sonnet', choices: ['low', 'medium', 'high'],
      selected: ds.session.topicReasoningEffort?.effort ?? 'high', active: 'high',
      pending: !!ds.session.topicReasoningEffort && ds.session.topicReasoningEffort.effort !== 'high' }));
    setTopicReasoningEffortMock.mockImplementation((_ds: any, effort: any) => {
      ds.session.topicReasoningEffort = { model: 'sonnet', effort }; return 'saved';
    });
    return ds;
  }
  async function panel(ds: DaemonSession) {
    const deps = depsWith(ds);
    await handleCommand('/models', ROOT, { messageId: 'om_topic_models', senderId: OWNER, content: '/models' } as any, deps, LARK_APP_ID);
    return JSON.parse(deliverEphemeralOrReplyMock.mock.calls.at(-1)![2]);
  }
  function action(value: any, option?: string) {
    return { operator: { open_id: OWNER }, action: { value, ...(option ? { option } : {}) }, context: { open_message_id: 'om_topic_panel' } };
  }
  it('renders effort choices in a topic and saves its preference without restarting or changing bot defaults', async () => {
    const ds = setup(); const card = await panel(ds);
    const effort = card.elements.filter((e: any) => e.tag === 'action')[1].actions[0];
    expect(effort.value).toMatchObject({ action: 'session_effort_pick', session_id: SID, expected_model: 'sonnet' });
    expect(effort.options.map((o: any) => o.value)).toEqual(['low', 'medium', 'high']);
    const result = await handleCardAction(action(effort.value, 'low'), depsWith(ds), LARK_APP_ID);
    expect(setTopicReasoningEffortMock).toHaveBeenCalledWith(ds, 'low', { source: 'card', setBy: OWNER });
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
    expect(applyConfigField).not.toHaveBeenCalled();
    expect(result.card.data.elements.some((e: any) => e.tag === 'action' && e.actions.some((a: any) => a.value?.action === 'session_effort_apply'))).toBe(true);
  });
  it('keeps live model labels on the model card rebuilt after an effort choice (R2 P2-1)', async () => {
    const ds = setup();
    detectModelsMock.mockResolvedValue(['sonnet']);
    catalogCapabilitiesMock.mockReturnValue([
      { slug: 'sonnet', displayName: 'Sonnet Live Name', serviceTiers: [] },
    ]);
    const card = await panel(ds);
    const effort = card.elements.filter((e: any) => e.tag === 'action')[1].actions[0];
    const result = await handleCardAction(action(effort.value, 'low'), depsWith(ds), LARK_APP_ID);
    expect(result.toast.type).toBe('success');
    const modelSelect = result.card.data.elements
      .flatMap((e: any) => e.actions ?? [])
      .find((a: any) => a.tag === 'select_static' && a.value?.action === 'session_model_pick');
    expect(modelSelect).toBeDefined();
    const option = modelSelect.options.find((o: any) => o.value === 'sonnet');
    expect(option).toBeDefined();
    expect(option.text.content).toContain('Sonnet Live Name');
  });
  it('only applies the saved effort after the explicit reload button', async () => {
    const ds = setup(); ds.session.topicReasoningEffort = { model: 'sonnet', effort: 'low' };
    const card = await panel(ds); const button = card.elements.find((e: any) => e.tag === 'action' && e.actions[0].value?.action === 'session_effort_apply').actions[0];
    const result = await handleCardAction(action(button.value), depsWith(ds), LARK_APP_ID);
    expect(requestSessionRestartMock).toHaveBeenCalledWith(ds, expect.objectContaining({ source: 'card' }), {
      topicEffort: { model: 'sonnet', effort: 'low', nativeSessionId: 'native-topic' },
    });
    expect(result.toast.type).toBe('info');
  });
  it.each(['model', 'chat', 'worker-generation', 'cli-generation', 'preference', 'permission'])('rejects a stale topic effort card: %s', async kind => {
    const ds = setup(); const card = await panel(ds); const value = card.elements.filter((e: any) => e.tag === 'action')[1].actions[0].value;
    if (kind === 'model') topicReasoningControlMock.mockReturnValue({ model: 'other-model', choices: ['low'] });
    if (kind === 'chat') value.chat_id = 'other-chat';
    if (kind === 'worker-generation') ds.workerGeneration = 2;
    if (kind === 'cli-generation') ds.cliReadyGeneration = 2;
    if (kind === 'preference') ds.session.topicReasoningEffort = { model: 'sonnet', effort: 'medium' };
    if (kind === 'permission') vi.mocked(canOperate).mockReturnValue(false);
    await handleCardAction(action(value, 'low'), depsWith(ds), LARK_APP_ID);
    expect(setTopicReasoningEffortMock).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
  });
  it('does not reload while business input owns the session', async () => {
    const ds = setup(); ds.session.topicReasoningEffort = { model: 'sonnet', effort: 'low' };
    const card = await panel(ds); const button = card.elements.find((e: any) => e.tag === 'action' && e.actions[0].value?.action === 'session_effort_apply').actions[0];
    sessionAcceptsDirectCommandMock.mockReturnValue(false);
    await handleCardAction(action(button.value), depsWith(ds), LARK_APP_ID);
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
  });
});

describe('reply menu misc', () => {
  it('cancel button is an empty ACK with no side effects', async () => {
    enableMenu();
    const ds = makeDs();
    const data = {
      operator: { open_id: OWNER },
      action: { value: { action: 'reply_menu_cancel', root_id: ROOT, session_id: SID } },
      context: { open_message_id: 'om_confirm_card' },
    };
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(result).toEqual({});
    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
  });

});

// ─── durable-primary close fencing ────────────────────────────────────────

describe('reply_card_menu under durable-primary coordination', () => {
  it('guides the user to /close instead of sending a doomed confirm card', async () => {
    enableMenu();
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    try {
      const ds = makeDs();
      const result = await handleCardAction(menuData('close'), depsWith(ds), LARK_APP_ID);
      expect(result.toast.type).toBe('warning');
      expect(result.toast.content).toContain('/close');
      expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// ─── CLI without raw passthrough: model entry precheck ────────────────────

describe('model option precheck', () => {
  it('posts an unsupported notice instead of a picker for codex-app', async () => {
    enableMenu('codex-app');
    const ds = makeDs({ sessionOverrides: { cliId: 'codex-app' } as any });
    const result = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
    expect(result.toast).toBeUndefined();
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledTimes(1);
    expect(deliverEphemeralOrReplyMock.mock.calls[0][2]).toContain('终端内使用 /model');
  });
});

describe('model picker option sanitisation', () => {
  it('keeps the active session option when configured models fill the dropdown', async () => {
    enableMenu();
    const models = Array.from({ length: 75 }, (_, i) => `gateway/model-${i}`);
    getBot(LARK_APP_ID).config.customModels = models;
    const ds = makeDs({ activeModel: 'gateway/active' });
    const result = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
    await result.afterAck();
    const select = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2])
      .elements.find((e: any) => e.tag === 'action').actions[0];
    expect(select.options.map((o: any) => o.value)).toEqual([...models.slice(0, 49), 'gateway/active']);
    expect(select.options[49].text.content).toContain('（当前）');
  });

  it('drops live-detected slugs that fail the inject pattern', async () => {
    enableMenu();
    detectModelsMock.mockResolvedValue(['good-model', 'has space', '../evil', 'x'.repeat(130)]);
    const ds = makeDs();
    const result = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
    await result.afterAck();
    const select = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2])
      .elements.find((e: any) => e.tag === 'action').actions[0];
    const values = select.options.map((o: any) => o.value);
    expect(values).toContain('good-model');
    expect(values).not.toContain('has space');
    expect(values).not.toContain('../evil');
    expect(values).not.toContain('x'.repeat(130));
  });
});

// ─── P2-b: model catalogue key must carry wrapper/launch mode ─────────────

describe('model catalogue selection key', () => {
  it('keeps the saved pin and active model when the session has a different Claude profile', async () => {
    enableMenu();
    const bot = getBot(LARK_APP_ID);
    bot.config.cliConfigDir = '/profiles/new';
    bot.config.customModels = ['new-profile/custom'];
    bot.config.model = 'new-profile/default';
    const ds = makeDs({ activeModel: 'old-profile/active', sessionOverrides: {
      agentFrozen: true,
      cliConfigDir: '/profiles/old',
      modelPin: { model: 'old-profile/saved', source: 'command', setBy: OWNER, setAt: '2026-11-24T00:00:00Z' },
    } });
    const { sessionModelChoices } = await import('../src/im/lark/session-model-picker.js');

    expect(await sessionModelChoices(ds)).toEqual(['old-profile/active', 'old-profile/saved', 'fable', 'opus', 'sonnet', 'haiku']);
    expect(detectModelsMock).not.toHaveBeenCalled();
  });

  it('does not expose current bot choices to a session frozen on a different gateway wrapper', async () => {
    enableMenu();
    const bot = getBot(LARK_APP_ID);
    bot.config.wrapperCli = 'new-gateway claude';
    bot.config.customModels = ['new-gateway/custom'];
    bot.config.model = 'new-gateway/default';
    const ds = makeDs({ activeModel: 'old-gateway/active', sessionOverrides: { wrapperCli: 'old-gateway claude' } });
    const { sessionModelChoices } = await import('../src/im/lark/session-model-picker.js');
    const choices = await sessionModelChoices(ds);
    expect(choices).toContain('old-gateway/active');
    const deliver = vi.fn();
    for (const model of ['new-gateway/custom', 'new-gateway/default']) {
      expect(choices).not.toContain(model);
      expect(await handleCardAction(pickData(model), depsWith(ds, deliver), LARK_APP_ID)).toMatchObject({ toast: { type: 'warning' } });
    }
    expect(deliver).not.toHaveBeenCalled();
  });

  it('probes with the wrapper-composed key, not the bare frozen cliId', async () => {
    enableMenu();
    const seenKeys: string[] = [];
    staticModelChoicesMock.mockImplementation((key: string) => { seenKeys.push(key); return ['glm-5.1']; });
    detectModelsMock.mockResolvedValue([]);
    const ds = makeDs({ sessionOverrides: { cliId: 'codex', wrapperCli: 'ttadk codex' } as any });
    const result = await handleCardAction(menuData('model'), depsWith(ds), LARK_APP_ID);
    await result.afterAck();
    expect(seenKeys.length).toBeGreaterThan(0);
    expect(seenKeys.every(k => k === 'ttadk-x-codex')).toBe(true);
  });

  it('submission whitelist uses the same wrapper-composed key', async () => {
    enableMenu();
    const seenKeys: string[] = [];
    staticModelChoicesMock.mockImplementation((key: string) => { seenKeys.push(key); return ['glm-5.1']; });
    detectModelsMock.mockResolvedValue([]);
    const ds = makeDs({ sessionOverrides: { cliId: 'codex', wrapperCli: 'ttadk codex' } as any });
    const deliver = vi.fn();
    // A native-codex slug must NOT pass for a gateway session.
    await handleCardAction(pickData('gpt-5.6-sol'), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    // The gateway slug passes and is applied through its managed restart.
    const deliver2 = vi.fn();
    const ok = await handleCardAction(pickData('glm-5.1'), depsWith(ds, deliver2), LARK_APP_ID);
    expect(deliver2).not.toHaveBeenCalled();
    expect(ds.session.modelPin?.model).toBe('glm-5.1');
    expect(requestSessionRestartMock).toHaveBeenCalledTimes(1);
    expect(ok.toast.type).toBe('success');
    expect(seenKeys.every(k => k === 'ttadk-x-codex')).toBe(true);
  });
});

// ─── P2-c: bound-to-platform deployments get the read-only front door ──────

describe('reply_card_menu terminal option under a bound platform', () => {
  it('offers the session recovery link from the menu when there is no live worker', async () => {
    enableMenu();
    remoteAccessEnabledMock.mockReturnValue(true);
    platformTerminalBaseUrlMock.mockReturnValue('https://t-m1.example.com');
    setTerminalProxyPort(9100);
    const ds = makeDs({ worker: null, workerReady: false, workerPort: null,
      sessionOverrides: { webPort: 9000 } });
    const recoveryUrl = 'https://t-m1.example.com/s/sess-menu-1?viewToken=recovery-view';
    readableTerminalUrlMock.mockReturnValue(recoveryUrl);
    liveReadableTerminalUrlMock.mockReturnValue('');
    const result = await handleCardAction(menuData('terminal'), depsWith(ds), LARK_APP_ID);
    expect(deliverWriteLinkCardMock).not.toHaveBeenCalled();
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledTimes(1);
    const card = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    const open = card.elements.find((e: any) => e.tag === 'action').actions.find((b: any) => b.multi_url);
    expect(open.multi_url.url).toBe(recoveryUrl);
    expect(result.toast).toBeUndefined();
  });

  it('delivers a read-only card (no write token, manage buttons off) and no write-link toast', async () => {
    enableMenu();
    remoteAccessEnabledMock.mockReturnValue(true);
    platformTerminalBaseUrlMock.mockReturnValue('https://t-m1.example.com');
    setTerminalProxyPort(9100);
    const ds = makeDs({ workerPort: 9000, workerToken: 'write-tok', workerViewToken: 'view-tok' } as any);
    readableTerminalUrlMock.mockReturnValue('https://t-m1.example.com/s/sess-menu-1?viewToken=view-tok');
    const result = await handleCardAction(menuData('terminal'), depsWith(ds), LARK_APP_ID);
    expect(deliverWriteLinkCardMock).not.toHaveBeenCalled();
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledTimes(1);
    const card = JSON.parse(deliverEphemeralOrReplyMock.mock.calls[0][2]);
    const buttons = card.elements.find((e: any) => e.tag === 'action').actions;
    const open = buttons.find((b: any) => b.multi_url);
    expect(JSON.stringify(open.multi_url)).toContain('viewToken=view-tok');
    expect(JSON.stringify(open.multi_url)).not.toContain('write-tok');
    expect(JSON.stringify(open.multi_url)).toContain('t-m1.example.com');
    // Explicit write-link fallback survives as a gated callback button.
    expect(buttons.some((b: any) => b.value?.action === 'get_write_link')).toBe(true);
    expect(buttons.some((b: any) => b.value?.action === 'close')).toBe(true);
    expect(buttons.some((b: any) => b.value?.action === 'restart')).toBe(false);
    // No "write link sent" toast on the read-only path.
    expect(result.toast).toBeUndefined();
  });

  it('keeps close feedback on the visible reply channel when a read-only menu card falls back publicly', async () => {
    enableMenu();
    remoteAccessEnabledMock.mockReturnValue(true);
    platformTerminalBaseUrlMock.mockReturnValue('https://t-m1.example.com');
    setTerminalProxyPort(9100);
    const ds = makeDs({ workerPort: 9000, workerToken: 'write-tok', workerViewToken: 'view-tok' } as any);
    readableTerminalUrlMock.mockReturnValue('https://t-m1.example.com/s/sess-menu-1?viewToken=view-tok');
    const deps = depsWith(ds);
    const visibleReply = async (_ds: any, _who: any, _card: any, _type: any, reply: () => Promise<unknown>) => { await reply(); };
    deliverEphemeralOrReplyMock
      .mockImplementationOnce(visibleReply)
      .mockImplementationOnce(visibleReply);

    await handleCardAction(menuData('terminal'), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledOnce();
    const publicCard = JSON.parse(deps.sessionReply.mock.calls[0][1]);
    const close = publicCard.elements.find((e: any) => e.tag === 'action').actions
      .find((b: any) => b.value?.action === 'close');
    expect(close.value.visibility).toBeUndefined();
    expect(close.value.auxiliary_card).toBe('1');

    await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: close.value },
      context: { open_message_id: 'om_public_menu_fallback' },
    }, deps, LARK_APP_ID);

    expect(closeSessionMock).toHaveBeenCalledOnce();
    expect(deliverEphemeralOrReplyMock).toHaveBeenCalledTimes(2);
    expect(deps.sessionReply).toHaveBeenCalledTimes(2);
    expect(deps.sessionReply.mock.calls[1][1]).not.toBe(deps.sessionReply.mock.calls[0][1]);
  });

  it('keeps the private write-link path on riff sessions even when platform-bound', async () => {
    enableMenu();
    remoteAccessEnabledMock.mockReturnValue(true);
    platformTerminalBaseUrlMock.mockReturnValue('https://t-m1.example.com');
    const ds = makeDs({ riffAccessUrl: 'https://aio.example/x', workerPort: null, workerToken: null } as any);
    const result = await handleCardAction(menuData('terminal'), depsWith(ds), LARK_APP_ID);
    expect(deliverWriteLinkCardMock).toHaveBeenCalledTimes(1);
    expect(deliverEphemeralOrReplyMock).not.toHaveBeenCalled();
    const cardJson = deliverWriteLinkCardMock.mock.calls[0][2];
    expect(cardJson).toContain('https://aio.example/x');
    expect(result.toast.type).toBe('success');
  });

  it('keeps the private write-link path when the machine is not platform-bound', async () => {
    enableMenu();
    // remote access off / no binding: mocks reset to false/null in beforeEach.
    const ds = makeDs({ workerPort: 9000, workerToken: 'tok' } as any);
    const result = await handleCardAction(menuData('terminal'), depsWith(ds), LARK_APP_ID);
    expect(deliverWriteLinkCardMock).toHaveBeenCalledTimes(1);
    expect(result.toast.type).toBe('success');
  });

  it('does not claim the platform read entry when the terminal proxy is not up', async () => {
    enableMenu();
    remoteAccessEnabledMock.mockReturnValue(true);
    platformTerminalBaseUrlMock.mockReturnValue('https://t-m1.example.com');
    resetTerminalProxy(); // bound + remote access on, but no proxy → not a real platform front door
    const ds = makeDs({ workerPort: 9000, workerToken: 'tok' } as any);
    const result = await handleCardAction(menuData('terminal'), depsWith(ds), LARK_APP_ID);
    // Falls back to the original private write-link path, never a fake read card.
    expect(deliverWriteLinkCardMock).toHaveBeenCalledTimes(1);
    expect(result.toast.type).toBe('success');
  });
});

describe('explicit model pin owner surfaces', () => {
  it('sets command provenance and clears via --follow-bot without forwarding a native /model command', async () => {
    const ds = makeDs(); const deps = depsWith(ds);
    await handleCommand('/modelpin', ROOT, { messageId: 'om_pin', senderId: OWNER, content: '/modelpin sonnet high' } as any, deps, LARK_APP_ID);
    expect(ds.session.modelPin).toMatchObject({ model: 'sonnet', effort: 'high', source: 'command', setBy: OWNER });
    await handleCommand('/modelpin', ROOT, { messageId: 'om_unpin', senderId: OWNER, content: '/modelpin --follow-bot' } as any, deps, LARK_APP_ID);
    expect(ds.session.modelPin).toBeUndefined();
  });
  it.each(['command', 'card'])('a non-operator cannot clear a pin via %s', async kind => {
    const ds = makeDs(); ds.session.modelPin = { model: 'sonnet', source: 'command', setBy: OWNER, setAt: 'now' };
    vi.mocked(canOperate).mockReturnValue(false);
    if (kind === 'command') await handleCommand('/modelpin', ROOT, { senderId: 'other', content: '/modelpin --follow-bot' } as any, depsWith(ds), LARK_APP_ID);
    else { const data = pickData('sonnet'); data.action.value.action = 'session_model_unpin'; await handleCardAction(data, depsWith(ds), LARK_APP_ID); }
    expect(ds.session.modelPin.model).toBe('sonnet');
  });
});

describe('pin clear card freshness', () => {
  it('an old pin card cannot clear a newer explicit selection', async () => {
    const ds = makeDs(); ds.session.modelPin = { model: 'sonnet', source: 'command', setBy: OWNER, setAt: 'new' };
    const data = pickData('sonnet'); data.action.value.action = 'session_model_unpin'; data.action.value.expected_pin_set_at = 'old';
    expect((await handleCardAction(data, depsWith(ds), LARK_APP_ID)).toast.type).toBe('warning');
    expect(ds.session.modelPin.setAt).toBe('new');
  });
  it('the current owner-bound pin card clears the matching selection', async () => {
    const ds = makeDs(); ds.session.modelPin = { model: 'sonnet', source: 'command', setBy: OWNER, setAt: 'current' };
    const data = pickData('sonnet', ds, 'session_model_pick');
    data.action.value.action = 'session_model_unpin'; data.action.value.expected_pin_set_at = 'current';
    expect((await handleCardAction(data, depsWith(ds), LARK_APP_ID)).toast.type).toBe('success');
    expect(ds.session.modelPin).toBeUndefined();
  });
});

describe('model pin explicit entry semantics', () => {
  async function useRealWriter() {
    const actual = await vi.importActual<typeof import('../src/core/worker-pool.js')>('../src/core/worker-pool.js');
    actual.__testOnly_resetRestartCoordinator();
    writeSessionModelPinMock.mockImplementation(actual.writeSessionModelPin);
    return actual;
  }
  it('unpinning an unpinned topic through the command is a side-effect-free no-op', async () => {
    const pool = await useRealWriter(); const ds = makeDs();
    const storage = await import('../src/services/session-store.js'); vi.mocked(storage.updateSession).mockClear();
    const { dashboardEventBus } = await import('../src/core/dashboard-events.js'); const publish = vi.spyOn(dashboardEventBus, 'publish');
    const before = pool.latestPinEffortForRespawn(ds);
    await handleCommand('/modelpin', ROOT, { senderId: OWNER, content: '/modelpin --follow-bot' } as any, depsWith(ds), LARK_APP_ID);
    expect(storage.updateSession).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled(); publish.mockRestore();
    expect(requestSessionRestartMock).not.toHaveBeenCalled(); expect(ds.modelPinCleared).toBeUndefined();
    expect(pool.latestPinEffortForRespawn(ds)).toEqual(before);
  });
  it.each(['command', 'card'])('%s shows a saved but shadowed pin without restarting or clearing the override', async kind => {
    await useRealWriter(); enableMenu('claude-code'); const ds = makeDs({ spawnModelOverride: 'opus' });
    const deliver = vi.fn(); const deps = depsWith(ds, deliver);
    if (kind === 'command') await handleCommand('/modelpin', ROOT, { senderId: OWNER, content: '/modelpin sonnet high' } as any, deps, LARK_APP_ID);
    else {
      const data = pickData('sonnet', ds); const result = await handleCardAction(data, deps, LARK_APP_ID);
      expect(result.toast.type).toBe('warning');
      expect(result.card.data.elements.some((element: any) => element.text?.content?.includes('opus'))).toBe(true);
      expect(deliver).not.toHaveBeenCalled();
    }
    expect(ds.session.modelPin?.model).toBe('sonnet'); expect(ds.spawnModelOverride).toBe('opus');
    expect(requestSessionRestartMock).not.toHaveBeenCalled();
    if (kind === 'command') expect(JSON.stringify(vi.mocked(deps.sessionReply).mock.calls)).toContain('spawn-override');
  });
  it('applies a card model after a settled temporary capacity downgrade', async () => {
    const pool = await useRealWriter(); enableMenu('codex');
    detectModelsMock.mockResolvedValue(['gpt-6.2-sol']);
    const ds = makeDs({ activeModel: 'gpt-6-astra', spawnModelOverride: 'gpt-6-astra',
      codexCapacityOverride: { model: 'gpt-6-astra' },
      sessionOverrides: { cliId: 'codex', backendType: 'pty' } } as any);
    const deliver = vi.fn(() => true);
    const result = await handleCardAction(pickData('gpt-6.2-sol'), depsWith(ds, deliver), LARK_APP_ID);
    expect(result.toast.type, JSON.stringify(result)).toBe('success');
    expect(ds.session.modelPin?.model).toBe('gpt-6.2-sol');
    expect(ds.spawnModelOverride).toBeUndefined();
    expect(ds.codexCapacityOverride).toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
    expect(requestSessionRestartMock).toHaveBeenCalledWith(ds, expect.objectContaining({ source: 'card' }), { applyModelPinNow: true });
    expect(pool.latestModelForRespawn(ds)).toBe('gpt-6.2-sol');
  });
  it.each(['command', 'card'])('%s retains omitted effort only for the same pinned model', async kind => {
    await useRealWriter(); enableMenu('claude-code'); detectModelsMock.mockResolvedValue(['sonnet', 'opus']); const ds = makeDs();
    ds.session.modelPin = { model: 'sonnet', effort: 'high', source: 'topic-header', setBy: OWNER, setAt: 'old' };
    const deps = depsWith(ds, vi.fn(() => true));
    if (kind === 'command') await handleCommand('/modelpin', ROOT, { senderId: OWNER, content: '/modelpin sonnet' } as any, deps, LARK_APP_ID);
    else await handleCardAction(pickData('sonnet', ds), deps, LARK_APP_ID);
    expect(ds.session.modelPin.effort).toBe('high');
    if (kind === 'command') await handleCommand('/modelpin', ROOT, { senderId: OWNER, content: '/modelpin opus' } as any, deps, LARK_APP_ID);
    else { const res = await handleCardAction(pickData('opus', ds), deps, LARK_APP_ID); expect(res.toast.type, res.toast.content).toBe('success'); }
    expect(ds.session.modelPin.model).toBe('opus'); expect(ds.session.modelPin.effort).toBeUndefined();
  });
  it('retains supported Codex pin effort for the explicit managed restart', async () => {
    await useRealWriter(); enableMenu('codex'); detectModelsMock.mockResolvedValue(['gpt-6.1-terra']);
    const ds = makeDs({ activeModel: 'gpt-6.1-terra', activeReasoningEffort: 'high',
      sessionOverrides: { cliId: 'codex', backendType: 'pty' } });
    ds.session.modelPin = { model: 'gpt-6.1-terra', effort: 'low', source: 'topic-header', setBy: OWNER, setAt: 'old' };
    const deliver = vi.fn(() => true);
    await handleCardAction(pickData('gpt-6.1-terra'), depsWith(ds, deliver), LARK_APP_ID);
    expect(deliver).not.toHaveBeenCalled();
    expect(ds.session.modelPin.effort).toBe('low');
    expect(requestSessionRestartMock).toHaveBeenCalledWith(ds, expect.objectContaining({ source: 'card' }), { applyModelPinNow: true });
  });

});

it.each([true, false])('allows operator selection of an extra Codex model (dormant=%s)', async dormant => {
  enableMenu('codex');
  const bot = getBot(LARK_APP_ID);
  const model = 'extra/model';
  Object.assign(bot.config, {
    larkAppId: LARK_APP_ID, codexRpcInput: false, customModelsOnly: true, customModels: ['base/example'],
    codexModelRoute: { model, provider: 'primary', port: 9123, defaultChats: [], defaultTasks: [], excludeChats: [], excludeKeywords: [] },
  });
  bot.resolvedAllowedUsers = [OWNER];
  const ds = makeDs({
    chatType: 'group', ...(dormant ? { worker: null } : {}),
    sessionOverrides: { suspendedColdResume: dormant, cliId: 'codex', chatType: 'group', creationSource: 'ordinary-feishu' },
  });
  const deps = depsWith(ds);
  const action = pickData(model, undefined, 'session_model_pick');
  const result = await handleCardAction(action, deps, LARK_APP_ID);
  expect(result.toast.type).toBe('success');
  expect(ds.session.modelPin).toMatchObject({ model, setBy: OWNER, source: 'card' });
  expect(requestSessionRestartMock).toHaveBeenCalledTimes(dormant ? 0 : 1);
  writeSessionModelPinMock.mockClear();
  ds.session.title = 'restricted';
  bot.config.codexModelRoute!.excludeKeywords = ['restricted'];
  await handleCardAction(action, deps, LARK_APP_ID);
  expect(writeSessionModelPinMock).not.toHaveBeenCalled();
  vi.mocked(canOperate).mockReturnValue(false);
  await handleCardAction(pickData('base/example'), deps, LARK_APP_ID);
  expect(writeSessionModelPinMock).not.toHaveBeenCalled();
});
