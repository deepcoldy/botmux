import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TriggerRequest } from '../src/services/trigger-types.js';
import { sessionKey, sessionAnchorId, type DaemonSession } from '../src/core/types.js';
import { config } from '../src/config.js';
import {
  __testOnly_resetBotRegistry,
  registerBot,
  type BotConfig,
} from '../src/bot-registry.js';

const mockGetMessageChatId = vi.fn();
const mockGetChatMode = vi.fn(async () => 'topic');
const mockSendMessage = vi.fn(async () => 'om_seeded_topic');
const mockReplyMessage = vi.fn(async () => 'om_card_reply');
const mockUpdateMessage = vi.fn(async () => ({}));
const mockDeleteMessage = vi.fn(async () => true);
const mockUploadFile = vi.fn(async () => 'file_overflow');
const mockGetMessageDetail = vi.fn(async () => ({ items: [] }));
const mockResolveUnionIdStrict = vi.fn();

vi.mock('../src/im/lark/client.js', () => ({
  resolveUnionIdFromOpenIdStrict: (...args: any[]) => mockResolveUnionIdStrict(...args),
  getMessageChatId: (...args: any[]) => mockGetMessageChatId(...args),
  getChatMode: (...args: any[]) => mockGetChatMode(...args),
  sendMessage: (...args: any[]) => mockSendMessage(...args),
  replyMessage: (...args: any[]) => mockReplyMessage(...args),
  updateMessage: (...args: any[]) => mockUpdateMessage(...args),
  deleteMessage: (...args: any[]) => mockDeleteMessage(...args),
  uploadFile: (...args: any[]) => mockUploadFile(...args),
  getMessageDetail: (...args: any[]) => mockGetMessageDetail(...args),
  listChatBotMembers: vi.fn(async () => []),
  MessageWithdrawnError: class extends Error {},
}));

const mockIsInChat = vi.fn(async () => true);
vi.mock('../src/services/groups-store.js', () => ({
  botInChat: (...args: any[]) => mockIsInChat(...args),
}));

vi.mock('../src/services/oncall-store.js', () => ({
  getOncallStatus: vi.fn(() => undefined),
  registerOncallTraceSettingsCoordinator: vi.fn(),
}));

const mockCreateNativeOncallLink = vi.fn(async () => 'https://native.example/link');
vi.mock('../src/services/oncall-platform.js', () => ({
  createNativeOncallLink: (...args: any[]) => mockCreateNativeOncallLink(...args),
}));
vi.mock('../src/services/oncall-deployment-config.js', () => ({
  readOncallDeploymentEnv: () => ({ ONCALL_SERVICE_SECRET: 'test-secret', ONCALL_GROUP_ENDPOINT: 'https://oncall.example.invalid' }),
}));
vi.mock('../src/im/lark/oncall-context.js', () => ({
  loadRouteTarget: () => ({ tenantId: 'tenant-1', endpoint: 'https://oncall.example.invalid' }),
}));

vi.mock('../src/core/assistant-spawn.js', () => ({
  resolveAssistantSpawn: () => ({ kind: 'off' }),
  assistantMultiUserGroupsOff: () => false,
}));

const mockCreateSession = vi.fn();
const mockUpdateSession = vi.fn();
const mockCloseSession = vi.fn();
vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  createSession: (...args: any[]) => mockCreateSession(...args),
  updateSession: (...args: any[]) => mockUpdateSession(...args),
  closeSession: (...args: any[]) => mockCloseSession(...args),
  getSession: vi.fn(() => undefined),
  getOwnedSession: vi.fn(() => undefined),
}));

vi.mock('../src/services/message-queue.js', () => ({
  ensureQueue: vi.fn(),
}));

const mockForkWorker = vi.fn();
vi.mock('../src/core/worker-pool.js', () => ({
  forkWorker: (...args: any[]) => mockForkWorker(...args),
  sendWorkerInput: (ds: any, payload: any, turnId?: string) => {
    if (!ds.worker || ds.worker.killed) return false;
    ds.worker.send({ type: 'message', content: typeof payload === 'string' ? payload : payload.content, turnId });
    return true;
  },
  hasQueuedActivationAdmissionGate: () => false,
  getCurrentCliVersion: vi.fn(() => 'test-cli-version'),
  withActiveSessionKeyLock: async (_map: unknown, _key: string, fn: () => any) => fn(),
  setActiveSessionIfActive: (map: Map<string, any>, key: string, ds: any) => {
    if (map.has(key) && map.get(key) !== ds) return false;
    map.set(key, ds);
    return true;
  },
  closeSessionForBackgroundCleanup: vi.fn(async () => {}),
  getDaemonBootId: () => 'test-boot-id',
}));

vi.mock('../src/core/session-manager.js', () => ({
  buildFollowUpCliInput: vi.fn((prompt: string) => ({ content: `follow:${prompt}` })),
  buildNewTopicCliInput: vi.fn((prompt: string) => ({ content: `new:${prompt}` })),
  ensureSessionWhiteboard: vi.fn(),
  getAvailableBots: vi.fn(async () => []),
  rememberLastCliInput: vi.fn(),
}));

vi.mock('../src/services/default-worktree.js', () => ({
  botAutoWorktreeEnabled: vi.fn(() => false),
}));

vi.mock('../src/im/lark/identity-cache.js', () => ({
  resolveSender: vi.fn(async (_app: string, openId: string) => ({ openId, type: 'user', name: 'Human User' })),
}));

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })),
}));

vi.mock('../src/services/group-context-runtime.js', () => ({
  observePublishedGroupMessage: vi.fn(),
}));

import { triggerSessionTurn } from '../src/core/trigger-session.js';
import {
  __testOnly_resetTriggerTurns,
  isHumanReplyCardTriggerTurn,
} from '../src/core/turn-origin.js';
import {
  resolveReplyCardTargetMessageId,
  resolveSessionReplyTarget,
} from '../src/core/reply-target.js';
import {
  isEligibleHumanTriggerReplyCardTurn,
  replyCardModeFor,
  settleTurnReplyCardTerminal,
  sweepInterruptedReplyCards,
  updateTurnReplyCard,
  type ReplyCardSender,
} from '../src/core/turn-reply-card.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { prepareNativeOncallCard } from '../src/im/lark/oncall-card-button.js';
import { findConfigField } from '../src/services/bot-config-store.js';

const APP = 'app_unified_trg';
const CHAT = 'oc_unified_chat';
const ROOT = 'om_human_root_msg';

function registerTestBot(overrides: Partial<BotConfig> = {}): void {
  __testOnly_resetBotRegistry();
  const botCfg: BotConfig = {
    larkAppId: APP,
    larkAppSecret: 'test-secret',
    cliId: 'claude-code',
    workingDir: '/tmp',
    replyCardMode: 'unified',
    ownerOpenId: 'ou_owner',
    allowedUsers: ['ou_owner'],
    ...overrides,
  };
  const state = registerBot(botCfg);
  state.botOpenId = 'ou_bot';
  state.botName = 'TestBot';
}

function makeExistingDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  const scope = overrides.scope ?? 'thread';
  const rootMessageId = scope === 'chat' ? CHAT : ROOT;
  const session: any = {
    sessionId: 'sess_existing',
    chatId: CHAT,
    rootMessageId,
    scope,
    status: 'active',
    cliId: 'claude-code',
    backendType: 'tmux',
    workerGeneration: 1,
    createdAt: '2026-06-01T00:00:00.000Z',
    ...(overrides.session ?? {}),
  };
  return {
    session,
    worker: { killed: false, send: vi.fn() } as any,
    workerPort: null,
    workerToken: null,
    larkAppId: APP,
    chatId: CHAT,
    chatType: 'group',
    scope,
    spawnedAt: 1,
    cliVersion: 'test-cli-version',
    lastMessageAt: 1,
    hasHistory: true,
    ...overrides,
    session,
  } as DaemonSession;
}

/** Realistic Lark delivery callback mirroring daemon.ts sessionReply routing:
 *  uses resolveSessionReplyTarget(ds, turnId) for chat-scope and sessionAnchorId(ds)
 *  for thread-scope, so every Lark reply call must target a real om_ message_id. */
function makeSessionReplySender(ds: DaemonSession, turnId: string): ReplyCardSender {
  return async (content, msgType, uuid) => {
    const anchor = sessionAnchorId(ds);
    if (ds.scope === 'chat' || anchor.startsWith('oc_')) {
      const target = resolveSessionReplyTarget(ds, turnId);
      if (target.mode === 'thread' || target.mode === 'quote') {
        return mockReplyMessage(ds.larkAppId, target.rootMessageId, content, msgType, target.mode === 'thread', uuid);
      }
      return mockSendMessage(ds.larkAppId, target.chatId, content, msgType, uuid);
    }
    return mockReplyMessage(ds.larkAppId, anchor, content, msgType, true, uuid);
  };
}

describe('human-triggered trg_ turns in unified reply card mode (#4830)', () => {
  let dir: string;
  const prevDataDir = config.session.dataDir;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('BOTMUX_SANDBOX', undefined);
    __testOnly_resetTriggerTurns();
    dir = mkdtempSync(join(tmpdir(), 'botmux-human-trg-card-'));
    config.session.dataDir = dir;

    registerTestBot();
    mockIsInChat.mockResolvedValue(true);
    mockGetMessageChatId.mockResolvedValue(CHAT);
    mockGetChatMode.mockResolvedValue('topic');
    mockSendMessage.mockResolvedValue('om_seeded_topic');
    mockReplyMessage.mockResolvedValue('om_card_reply');
    mockUpdateMessage.mockResolvedValue({});
    mockDeleteMessage.mockResolvedValue(true);
    mockUploadFile.mockResolvedValue('file_overflow');
    mockGetMessageDetail.mockResolvedValue({ items: [] });

    let sessionSeq = 0;
    mockCreateSession.mockImplementation((chatId: string, rootMessageId: string, title: string, chatType: 'group' | 'p2p') => ({
      sessionId: `sess_new_${++sessionSeq}`,
      chatId,
      rootMessageId,
      title,
      chatType,
      status: 'active',
      cliId: 'claude-code',
      backendType: 'tmux',
      workerGeneration: 1,
      createdAt: '2026-06-01T00:00:00.000Z',
    }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __testOnly_resetTriggerTurns();
    __testOnly_resetBotRegistry();
    config.session.dataDir = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  describe('E2E admission and Lark delivery for human-triggered trg_ turns', () => {
    it('admits a human /ai UI trg_ turn with valid oc_ chat + om_ rootMessageId and anchors all Lark calls to om_ (never trg_)', async () => {
      const activeSessions = new Map<string, DaemonSession>();
      const req: TriggerRequest = {
        source: { type: 'ui', connectorId: 'ai-dispatch', requestId: 'ai-req-1' },
        target: { kind: 'turn', botId: APP, chatId: CHAT, rootMessageId: ROOT },
        instruction: 'Inspect the repo and report findings',
        envelope: { format: 'text', sourceName: '/ai', trusted: false, rawText: 'Inspect the repo' },
      };

      const res = await triggerSessionTurn(req, { larkAppId: APP, activeSessions, externalRequest: true });
      expect(res.ok).toBe(true);
      const triggerId = res.triggerId!;
      expect(triggerId).toMatch(/^trg_/);
      expect(isHumanReplyCardTriggerTurn(triggerId)).toBe(true);

      const ds = activeSessions.get(sessionKey(ROOT, APP))!;
      expect(ds).toBeDefined();
      expect(resolveReplyCardTargetMessageId(ds, triggerId)).toBe(ROOT);
      expect(replyCardModeFor(ds, triggerId)).toBe('unified');

      const send = makeSessionReplySender(ds, triggerId);
      await updateTurnReplyCard(ds, triggerId, { kind: 'start' }, send);
      await updateTurnReplyCard(ds, triggerId, {
        kind: 'final',
        text: 'Inspection complete',
        source: 'bridge',
        card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'Inspection complete' }] } }),
      }, send);
      await settleTurnReplyCardTerminal(ds, { turnId: triggerId, status: 'completed', durationMs: 1200 }, send, () => true);

      // First POST must reply against the real om_ rootMessageId, NEVER trg_...
      expect(mockReplyMessage).toHaveBeenCalledTimes(1);
      expect(mockReplyMessage.mock.calls[0]![1]).toBe(ROOT);
      expect(mockReplyMessage.mock.calls.every(call => String(call[1]).startsWith('om_'))).toBe(true);
      expect(mockReplyMessage.mock.calls.some(call => String(call[1]).startsWith('trg_'))).toBe(false);

      // Subsequent updates must PATCH the returned card message ID.
      expect(mockUpdateMessage).toHaveBeenCalled();
      expect(mockUpdateMessage.mock.calls.every(call => call[1] === 'om_card_reply')).toBe(true);

      // Store record is cleanly keyed by the trg_ turnId and settled.
      const record = new TurnReplyCardStore(dir).read({ larkAppId: APP, sessionId: ds.session.sessionId, turnId: triggerId });
      expect(record).toMatchObject({
        turnId: triggerId,
        mode: 'unified',
        chatId: CHAT,
        rootId: ROOT,
        messageId: 'om_card_reply',
        phase: 'completed',
        finalDelivered: true,
        finalText: 'Inspection complete',
      });
    });

    it('admits a host runAs human UI trg_runas_ turn and posts against its real om_ target', async () => {
      const activeSessions = new Map<string, DaemonSession>();
      const req: TriggerRequest = {
        runAs: 'ou_alice',
        source: { type: 'ui', connectorId: 'ai-dispatch', requestId: 'ai-runas-1' },
        target: { kind: 'turn', botId: APP, chatId: CHAT, rootMessageId: ROOT },
        instruction: 'Run diagnostics as Alice',
        envelope: { format: 'text', sourceName: '/ai', trusted: false },
      };

      const res = await triggerSessionTurn(req, {
        larkAppId: APP,
        activeSessions,
        externalRequest: true,
        resolveRunAs: async () => ({ ok: true, openId: 'ou_alice', unionId: 'on_alice' }),
      });
      expect(res.ok).toBe(true);
      const triggerId = res.triggerId!;
      expect(triggerId).toMatch(/^trg_runas_/);

      const ds = activeSessions.get(sessionKey(ROOT, APP))!;
      expect(replyCardModeFor(ds, triggerId)).toBe('unified');

      const send = makeSessionReplySender(ds, triggerId);
      await updateTurnReplyCard(ds, triggerId, { kind: 'start' }, send);
      expect(mockReplyMessage).toHaveBeenCalledTimes(1);
      expect(mockReplyMessage.mock.calls[0]![1]).toBe(ROOT);
    });

    it('admits an owner-actor human UI trg_owner_ turn on an existing thread session', async () => {
      const ds = makeExistingDs({ scope: 'thread' });
      const activeSessions = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), ds]]);
      const req: TriggerRequest = {
        actor: 'owner',
        source: { type: 'ui', connectorId: 'dashboard', requestId: 'owner-ui-1' },
        target: { kind: 'turn', botId: APP, sessionId: ds.session.sessionId },
        instruction: 'Continue the task',
        envelope: { format: 'text', sourceName: 'Dashboard', trusted: false },
      };

      const res = await triggerSessionTurn(req, { larkAppId: APP, activeSessions, externalRequest: true });
      expect(res.ok).toBe(true);
      const triggerId = res.triggerId!;
      expect(triggerId).toMatch(/^trg_owner_/);
      expect(replyCardModeFor(ds, triggerId)).toBe('unified');

      const send = makeSessionReplySender(ds, triggerId);
      await updateTurnReplyCard(ds, triggerId, { kind: 'start' }, send);
      expect(mockReplyMessage).toHaveBeenCalledTimes(1);
      expect(mockReplyMessage.mock.calls[0]![1]).toBe(ROOT);
    });

    it('admits a chat-scope shared-topic human UI trg_ turn and anchors card replies to the seeded om_ topic', async () => {
      mockGetChatMode.mockResolvedValue('group');
      registerTestBot({ regularGroupReplyMode: 'shared' });
      mockSendMessage.mockResolvedValueOnce('om_shared_seed');

      const ds = makeExistingDs({ scope: 'chat' });
      const activeSessions = new Map<string, DaemonSession>([[sessionKey(CHAT, APP), ds]]);
      const req: TriggerRequest = {
        source: { type: 'ui', connectorId: 'ai-dispatch', requestId: 'ai-shared-1' },
        target: { kind: 'turn', botId: APP, chatId: CHAT },
        instruction: 'Handle this in a shared topic',
        presentation: { topicMessage: '新派活话题' },
        envelope: { format: 'text', sourceName: '/ai', trusted: false, rawText: 'task' },
      };

      const res = await triggerSessionTurn(req, { larkAppId: APP, activeSessions, externalRequest: true });
      expect(res.ok).toBe(true);
      const triggerId = res.triggerId!;
      expect(triggerId).toMatch(/^trg_/);
      expect(resolveReplyCardTargetMessageId(ds, triggerId)).toBe('om_shared_seed');
      expect(replyCardModeFor(ds, triggerId)).toBe('unified');

      const send = makeSessionReplySender(ds, triggerId);
      await updateTurnReplyCard(ds, triggerId, { kind: 'start' }, send);
      expect(mockReplyMessage).toHaveBeenCalledTimes(1);
      expect(mockReplyMessage.mock.calls[0]![1]).toBe('om_shared_seed');
    });

    it('preserves unified mode across daemon restart for an already-persisted human trg_ card', async () => {
      const activeSessions = new Map<string, DaemonSession>();
      const req: TriggerRequest = {
        source: { type: 'ui', connectorId: 'ai-dispatch', requestId: 'ai-restart-1' },
        target: { kind: 'turn', botId: APP, chatId: CHAT, rootMessageId: ROOT },
        instruction: 'Long running task',
        envelope: { format: 'text', sourceName: '/ai', trusted: false, rawText: 'run' },
      };
      const res = await triggerSessionTurn(req, { larkAppId: APP, activeSessions, externalRequest: true });
      const triggerId = res.triggerId!;
      const ds = activeSessions.get(sessionKey(ROOT, APP))!;
      const send = makeSessionReplySender(ds, triggerId);
      await updateTurnReplyCard(ds, triggerId, { kind: 'start' }, send);

      // Simulate daemon restart: in-memory trigger origin registry & mode cache are cleared.
      __testOnly_resetTriggerTurns();
      const restoredDs = makeExistingDs({
        scope: 'thread',
        session: { ...ds.session },
      });
      expect(replyCardModeFor(restoredDs, triggerId)).toBe('unified');

      await settleTurnReplyCardTerminal(restoredDs, { turnId: triggerId, status: 'completed' }, makeSessionReplySender(restoredDs, triggerId), () => true);
      expect(mockUpdateMessage).toHaveBeenCalled();
      expect(new TurnReplyCardStore(dir).read({ larkAppId: APP, sessionId: ds.session.sessionId, turnId: triggerId })?.phase).toBe('completed');
    });

    it('never queries Lark message detail for a trg_ turnId, while a real om_ id reaches the API', async () => {
      registerTestBot({
        oncallGroup: { enabled: true, chatIds: [CHAT], flowMode: 'classify', formDisplay: 'native' } as any,
      });
      mockGetMessageDetail.mockClear();
      mockCreateNativeOncallLink.mockClear();

      // Negative: a synthetic trg_ id must be rejected before any Lark read.
      const trgHref = await prepareNativeOncallCard(APP, CHAT, 'trg_never_query_lark', 'sess_1');
      expect(trgHref).toBeUndefined();
      expect(mockGetMessageDetail).not.toHaveBeenCalled();

      // Positive control: with the same reachable deployment/route setup a real
      // om_ id DOES reach getMessageDetail, so the negative above is not vacuous.
      mockGetMessageDetail.mockResolvedValueOnce({ items: [{ message_id: ROOT }] });
      await prepareNativeOncallCard(APP, CHAT, ROOT, 'sess_1');
      expect(mockGetMessageDetail).toHaveBeenCalledWith(APP, ROOT);
    });

    it('never passes a non-om_ rootId to replyMessage during startup overflow recovery', async () => {
      const store = new TurnReplyCardStore(dir);
      const key = { larkAppId: APP, sessionId: 'sess_recover', turnId: 'trg_recover_overflow' };
      await store.prepare(key, { mode: 'unified', chatId: CHAT, rootId: 'trg_invalid_root' });
      const io = {
        render: () => JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'working' }] } }),
        beforeEffect: vi.fn(),
        isWithdrawn: () => false,
        send: vi.fn(async () => 'om_recovered_card'),
        patch: vi.fn(async () => {}),
        sendOverflow: vi.fn(async () => { throw new Error('upload failed'); }),
      };
      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'progress', text: 'Long progress '.repeat(600) }, io);
      await expect(store.update(key, { kind: 'terminal', phase: 'completed' }, io)).rejects.toThrow('upload failed');

      const persisted = store.read(key)!;
      persisted.createdAtMs = persisted.updatedAtMs = 1;
      writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(persisted));

      mockReplyMessage.mockClear();
      mockSendMessage.mockClear();
      await sweepInterruptedReplyCards(APP);
      expect(mockReplyMessage).not.toHaveBeenCalled();
      expect(mockSendMessage).toHaveBeenCalledWith(
        APP, CHAT, JSON.stringify({ file_key: 'file_overflow' }), 'file', expect.any(String), undefined, expect.any(Object),
      );
    });
  });

  describe('fail-closed downgrades to legacy for non-human and ineligible trg_ turns', () => {
    it.each([
      { label: 'scheduled source', source: { type: 'schedule' as const, connectorId: 'sched-1' } },
      { label: 'ordinary webhook', source: { type: 'webhook' as const, connectorId: 'alerts' } },
      { label: 'workflow wake', source: { type: 'workflow' as const, connectorId: 'botmux-workflow-wake' } },
      { label: 'internal parent wake', source: { type: 'workflow' as const, connectorId: 'botmux-internal-parent' } },
      { label: 'botmux-report relay', source: { type: 'ui' as const, connectorId: 'botmux-report' } },
      { label: 'ask-continuation recovery', source: { type: 'ui' as const, connectorId: 'ask-continuation' } },
      { label: 'project-import notice', source: { type: 'ui' as const, connectorId: 'project-import' } },
      { label: 'duty-sessions private guidance', source: { type: 'ui' as const, connectorId: 'duty-sessions' } },
      { label: 'message-listener-preview', source: { type: 'ui' as const, connectorId: 'message-listener-preview' } },
    ])('downgrades $label trg_ turn to legacy', async ({ source }) => {
      const ds = makeExistingDs({ scope: 'thread' });
      const activeSessions = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), ds]]);
      const req: TriggerRequest = {
        source,
        target: { kind: 'turn', botId: APP, sessionId: ds.session.sessionId },
        instruction: 'automated event',
        envelope: { format: 'text', sourceName: source.connectorId, trusted: false, rawText: 'event' },
      };

      const res = await triggerSessionTurn(req, { larkAppId: APP, activeSessions });
      expect(res.ok).toBe(true);
      const triggerId = res.triggerId!;
      expect(triggerId).toMatch(/^trg_/);
      expect(isHumanReplyCardTriggerTurn(triggerId)).toBe(false);
      expect(replyCardModeFor(ds, triggerId)).toBe('legacy');
      expect(existsSync(new TurnReplyCardStore(dir).directory)).toBe(false);
    });

    it('uses unified reply card for a host-attested ask-continuation turn with a real reply target', async () => {
      const ds = makeExistingDs({ scope: 'thread' });
      const activeSessions = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), ds]]);
      const req: TriggerRequest = {
        source: { type: 'ui', connectorId: 'ask-continuation', requestId: 'ask-1' },
        target: { kind: 'turn', botId: APP, sessionId: ds.session.sessionId },
        instruction: 'continue after verified human answer',
        envelope: { format: 'json', sourceName: 'Ask result recovery', trusted: false, payload: { ok: true } },
        options: { asyncReturnSessionId: true, suppressFinalOutput: true },
      };

      const res = await triggerSessionTurn(req, {
        larkAppId: APP,
        activeSessions,
        verifiedAskContinuationAnswer: true,
      });
      expect(res.ok).toBe(true);
      const triggerId = res.triggerId!;
      expect(triggerId).toMatch(/^trg_/);
      expect(isHumanReplyCardTriggerTurn(triggerId)).toBe(true);
      expect(replyCardModeFor(ds, triggerId)).toBe('unified');
      expect(ds.asyncTriggerResults?.get(triggerId)?.verifiedAskContinuation).toBe(true);
      const { lookup } = await import('../src/services/async-trigger-store.js');
      expect(lookup(ds.session.sessionId, triggerId)?.result.verifiedAskContinuation).toBe(true);
    });

    it('still downgrades non-ask-continuation async UI turns even if verifiedAskContinuationAnswer is set', async () => {
      const ds = makeExistingDs({ scope: 'thread' });
      const activeSessions = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), ds]]);
      const req: TriggerRequest = {
        source: { type: 'ui', connectorId: 'other-ui' },
        target: { kind: 'turn', botId: APP, sessionId: ds.session.sessionId },
        instruction: 'async ui call',
        envelope: { format: 'text', sourceName: 'other-ui', trusted: false, rawText: 'x' },
        options: { asyncReturnSessionId: true, suppressFinalOutput: true },
      };

      const res = await triggerSessionTurn(req, {
        larkAppId: APP,
        activeSessions,
        verifiedAskContinuationAnswer: true,
      });
      expect(res.ok).toBe(true);
      const triggerId = res.triggerId!;
      expect(isHumanReplyCardTriggerTurn(triggerId)).toBe(false);
      expect(replyCardModeFor(ds, triggerId)).toBe('legacy');
      expect(ds.asyncTriggerResults?.get(triggerId)?.verifiedAskContinuation).not.toBe(true);
    });

    it('downgrades verified-user webhook (runAs + verifiedUserWebhook) to legacy', async () => {
      const ds = makeExistingDs({ scope: 'thread' });
      const activeSessions = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), ds]]);
      const req: TriggerRequest = {
        runAs: 'alice@example.com',
        source: { type: 'webhook', connectorId: 'ci-hook' },
        target: { kind: 'turn', botId: APP, sessionId: ds.session.sessionId },
        envelope: { format: 'botmux.webhook.v1', sourceName: 'CI', trusted: false, payload: { build: 1 } },
      };

      const res = await triggerSessionTurn(req, {
        larkAppId: APP,
        activeSessions,
        verifiedUserWebhook: true,
        resolveRunAs: async () => ({ ok: true, openId: 'ou_alice', unionId: 'on_alice' }),
      });
      expect(res.ok).toBe(true);
      expect(replyCardModeFor(ds, res.triggerId!)).toBe('legacy');
    });

    it('downgrades HTTP response-mode (asyncReturnSessionId), suppressFinalOutput, and liveCard=on-start UI triggers to legacy', async () => {
      for (const variant of [
        { options: { asyncReturnSessionId: true } },
        { options: { suppressFinalOutput: true } },
        { presentation: { liveCard: 'on-start' as const } },
      ]) {
        const ds = makeExistingDs({ scope: 'thread' });
        const activeSessions = new Map<string, DaemonSession>([[sessionKey(ROOT, APP), ds]]);
        const req: TriggerRequest = {
          source: { type: 'ui', connectorId: 'ai-dispatch' },
          target: { kind: 'turn', botId: APP, sessionId: ds.session.sessionId },
          instruction: 'test',
          envelope: { format: 'text', sourceName: '/ai', trusted: false, rawText: 'test' },
          ...variant,
        };
        const res = await triggerSessionTurn(req, { larkAppId: APP, activeSessions, externalRequest: true });
        expect(res.ok).toBe(true);
        expect(replyCardModeFor(ds, res.triggerId!)).toBe('legacy');
      }
    });

    it('downgrades a human UI trg_ turn with NO valid om_ reply target (flat chat-scope without reply anchor) to legacy', async () => {
      mockGetChatMode.mockResolvedValue('group');
      const ds = makeExistingDs({ scope: 'chat' });
      const activeSessions = new Map<string, DaemonSession>([[sessionKey(CHAT, APP), ds]]);
      const req: TriggerRequest = {
        source: { type: 'ui', connectorId: 'ai-dispatch' },
        target: { kind: 'turn', botId: APP, sessionId: ds.session.sessionId },
        instruction: 'flat chat dispatch without om_ reply target',
        presentation: { topicMessage: null },
        envelope: { format: 'text', sourceName: '/ai', trusted: false, rawText: 'flat' },
      };

      const res = await triggerSessionTurn(req, { larkAppId: APP, activeSessions, externalRequest: true });
      expect(res.ok).toBe(true);
      expect(resolveReplyCardTargetMessageId(ds, res.triggerId!)).toBeUndefined();
      expect(replyCardModeFor(ds, res.triggerId!)).toBe('legacy');
    });

    it('downgrades synthetic/unregistered trg_, duty trg_, internal-parent trg_, and recovery continuation trg_ turns to legacy', () => {
      const ds = makeExistingDs({ scope: 'thread' });
      expect(replyCardModeFor(ds, 'trg_unregistered_synthetic')).toBe('legacy');
      expect(replyCardModeFor(ds, 'trg_duty_1234')).toBe('legacy');
      expect(replyCardModeFor(ds, 'trg_owner_duty_1234')).toBe('legacy');
      expect(replyCardModeFor(ds, 'trg_runas_internal_deadbeef')).toBe('legacy');
      expect(replyCardModeFor(ds, 'trg_runas_webhook_1234')).toBe('legacy');

      const recoveryDs = makeExistingDs({
        scope: 'thread',
        session: {
          ordinaryTurnRecovery: { logicalTurnId: 'om_orig', currentTurnId: 'trg_recovery_clone' },
        } as any,
      });
      expect(isEligibleHumanTriggerReplyCardTurn(recoveryDs, 'trg_recovery_clone', true)).toBe(false);
      expect(replyCardModeFor(recoveryDs, 'trg_recovery_clone')).toBe('legacy');
    });

    it('rejects a frozen thread/quote target whose root is not a real om_ message id', () => {
      // A caller-supplied rootMessageId is only shape-checked as a non-empty
      // string at the trigger boundary, and the frozen target builder accepts
      // any non-oc_ value. The om_ prefix is the last guard that keeps a
      // synthetic trg_/arbitrary root out of the Lark reply API.
      for (const bogusRoot of ['trg_forged_root', 'oc_unexpected_chat', 'not-a-message-id']) {
        const ds = makeExistingDs({
          scope: 'thread',
          session: {
            turnReplyContexts: {
              trg_bogus_root: { target: { mode: 'thread', rootMessageId: bogusRoot } },
            },
          } as any,
        });
        expect(resolveReplyCardTargetMessageId(ds, 'trg_bogus_root')).toBeUndefined();
        // Persisted-record bypass skips the in-memory marker; the target guard
        // must still reject the turn.
        expect(isEligibleHumanTriggerReplyCardTurn(ds, 'trg_bogus_root', true)).toBe(false);
        expect(replyCardModeFor(ds, 'trg_bogus_root')).toBe('legacy');
      }
    });

    it.each([
      'sandbox',
      'headless',
      'adopted',
      'doc-comment',
      'vc',
      'remote-riff',
      'api-only',
      'unsupported-cli',
      'substitute',
    ] as const)('still downgrades an otherwise-human UI trg_ turn when gate %s fails', async gate => {
      if (gate === 'api-only') registerTestBot({ apiOnly: true });
      const ds = makeExistingDs({
        scope: gate === 'substitute' ? 'chat' : 'thread',
        ...(gate === 'substitute'
          ? { currentReplyTarget: { rootMessageId: ROOT, turnId: 'om_prev', updatedAt: '2026-06-01T00:00:00.000Z', substitute: true } }
          : {}),
      });
      if (gate === 'substitute') ds.session.currentReplyTarget = ds.currentReplyTarget;
      if (gate === 'sandbox') ds.session.sandbox = true;
      if (gate === 'headless') ds.session.headless = { id: 'h1', createdAt: '2026-06-01T00:00:00.000Z', source: 'cli' };
      if (gate === 'adopted') ds.session.adoptedFrom = {} as any;
      if (gate === 'vc') ds.session.vcMeetingReceiver = { listenerAppId: APP, meetingId: 'm1', memberId: 'u1', memberEpoch: 1 };
      if (gate === 'remote-riff') ds.session.backendType = 'riff';
      if (gate === 'unsupported-cli') ds.session.cliId = 'opencode';

      const activeSessions = new Map<string, DaemonSession>([[sessionKey(gate === 'substitute' ? CHAT : ROOT, APP), ds]]);
      const req: TriggerRequest = {
        source: { type: 'ui', connectorId: 'ai-dispatch' },
        target: { kind: 'turn', botId: APP, sessionId: ds.session.sessionId },
        instruction: 'test gate',
        envelope: { format: 'text', sourceName: '/ai', trusted: false, rawText: 'test' },
      };

      if (gate === 'api-only') {
        expect(replyCardModeFor(ds, 'trg_api_only')).toBe('legacy');
        return;
      }
      const res = await triggerSessionTurn(req, { larkAppId: APP, activeSessions, externalRequest: true });
      expect(res.ok).toBe(true);
      const triggerId = res.triggerId!;
      if (gate === 'doc-comment') ds.docCommentTurns = new Set([triggerId]);
      expect(replyCardModeFor(ds, triggerId)).toBe('legacy');
      expect(existsSync(new TurnReplyCardStore(dir).directory)).toBe(false);
    });
  });

  describe('normal om_ turns and /botconfig hint remain intact', () => {
    it('keeps normal thread-scope and flat chat-scope om_ turns on unified, and chat-scope substitute om_ turns on legacy', () => {
      const threadDs = makeExistingDs({ scope: 'thread' });
      expect(replyCardModeFor(threadDs, 'om_normal_thread')).toBe('unified');

      const flatChatDs = makeExistingDs({ scope: 'chat' });
      expect(replyCardModeFor(flatChatDs, 'om_normal_chat')).toBe('unified');

      const substituteChatDs = makeExistingDs({
        scope: 'chat',
        currentReplyTarget: { rootMessageId: ROOT, turnId: 'om_sub_turn', updatedAt: '2026-06-01T00:00:00.000Z', substitute: true },
      });
      expect(replyCardModeFor(substituteChatDs, 'om_sub_turn')).toBe('legacy');
    });

    it('documents human-triggered dispatch admission and legacy-only entry points in /botconfig replyCardMode hint', () => {
      const spec = findConfigField('replyCardMode');
      expect(spec?.hint).toContain('人工触发');
      expect(spec?.hint).toContain('定时任务');
      expect(spec?.hint).toContain('Webhook');
      expect(spec?.hint).toContain('替身');
    });
  });
});
