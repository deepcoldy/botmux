/**
 * End-to-end / integration tests for Issue #5021:
 *   话题群里 chat.get 超时时，getChatMode 回退为 'group'，未 @ 的新帖被静默忽略
 *
 * Exercises REAL `src/im/lark/client.ts` (`getChatMode`, `getChatModeWithFallback`,
 * `getChatModeStrict`, `createChatModeEventAttempt`) wired into REAL
 * `src/im/lark/event-dispatcher.ts` (`decideRouting`, `startLarkEventDispatcher`
 * `im.message.receive_v1` handler) with ONLY the transport boundary (`larkGet`)
 * and SDK WS client stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockLarkGet = vi.fn();
const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  isDebug: vi.fn(() => false),
};
let capturedHandlers: Record<string, Function> = {};
let botState: any = null;

vi.mock('../src/im/lark/lark-get.js', () => ({
  larkGet: (...args: any[]) => mockLarkGet(...args),
  larkRequestDeadline: () => undefined,
  LarkCallTimeoutError: class LarkCallTimeoutError extends Error {
    constructor(label: string, readonly timeoutMs: number) {
      super(`${label} timed out after ${timeoutMs}ms`);
      this.name = 'LarkCallTimeoutError';
    }
  },
  withLarkCallTimeout: <T>(p: Promise<T>) => p,
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: {
    info: (...args: any[]) => mockLogger.info(...args),
    warn: (...args: any[]) => mockLogger.warn(...args),
    error: (...args: any[]) => mockLogger.error(...args),
    debug: (...args: any[]) => mockLogger.debug(...args),
    isDebug: () => mockLogger.isDebug(),
  },
}));

vi.mock('../src/bot-registry.js', () => ({
  getBotClient: vi.fn(() => ({ request: (...args: any[]) => mockLarkGet(...args) })),
  getBotUploadClient: vi.fn(() => ({})),
  createDetachedLarkClient: vi.fn(() => ({})),
  getBot: vi.fn(() => botState),
  getAllBots: vi.fn(() => (botState ? [botState] : [])),
  getBotOpenId: vi.fn(() => botState?.botOpenId),
  getOwnerOpenId: vi.fn(() => botState?.resolvedAllowedUsers?.[0]),
  getStrictOwnerOpenId: vi.fn(() => undefined),
  getConfiguredOwnerOpenId: vi.fn(() => botState?.resolvedAllowedUsers?.[0]),
  getDashboardAdminOpenIds: vi.fn(() => botState?.resolvedAllowedUsers ?? []),
  findOncallChat: vi.fn(() => undefined),
  loadBotConfigs: vi.fn(() => []),
  loadBotConfigsCached: vi.fn(() => []),
  registerLarkDomainConnection: vi.fn(() => () => {}),
  vcMeetingAgentConfigActive: vi.fn(() => false),
  formatLarkError: (err: unknown) => String(err),
  LarkTransportDisabledError: class LarkTransportDisabledError extends Error {},
  LARK_REQUEST_TIMEOUT_MS: 15000,
}));

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class MockEventDispatcher {
    register(handlers: Record<string, Function>) {
      capturedHandlers = handlers;
      return this;
    }
  }
  class MockWSClient {
    start = vi.fn(async () => {});
    close = vi.fn();
    getConnectionStatus = vi.fn(() => ({ state: 'connected', reconnectAttempts: 0 }));
  }
  return {
    Client: class FakeClient {},
    EventDispatcher: MockEventDispatcher,
    WSClient: MockWSClient,
    LoggerLevel: { info: 2 },
  };
});

vi.mock('../src/im/lark/transport/resilient-ws-client.js', () => ({
  createResilientWsClient: () => ({
    start: vi.fn(async () => {}),
    close: vi.fn(),
    getConnectionStatus: vi.fn(() => ({ state: 'connected', reconnectAttempts: 0 })),
  }),
}));

import { config } from '../src/config.js';
import {
  createChatModeEventAttempt,
  getCachedChatMode,
  getCachedChatModeStrict,
  getChatMode,
  getChatModeStrict,
  getChatModeWithFallback,
} from '../src/im/lark/client.js';
import {
  __resetEventClaimsForTest,
  decideRouting,
  startLarkEventDispatcher,
} from '../src/im/lark/event-dispatcher.js';
import { __resetAnchorQueues } from '../src/utils/anchor-serializer.js';

const APP_ID = 'cli_chat_mode_fallback_test';
const BOT_OPEN_ID = 'ou_bot_fallback_test';
const USER_OPEN_ID = 'ou_user_fallback_test';
const OTHER_BOT_OPEN_ID = 'ou_other_bot_fallback_test';
const TTL_MS = 5 * 60 * 1000;

function makeHandlers() {
  return {
    handleNewTopic: vi.fn(async () => {}),
    handleThreadReply: vi.fn(async () => {}),
    handleCommand: vi.fn(async () => {}),
    handleCardAction: vi.fn(async () => undefined),
    isSessionOwner: vi.fn(() => false),
    isActiveSession: vi.fn(() => false),
    onBotAdded: vi.fn(async () => {}),
    onChatModeConverted: vi.fn(async () => {}),
  };
}

function makeGroupMessageEvent(opts: {
  chatId: string;
  messageId: string;
  text: string;
  senderType?: 'user' | 'app';
  senderOpenId?: string;
  threadId?: string;
  rootId?: string;
}) {
  return {
    sender: {
      sender_id: { open_id: opts.senderOpenId ?? USER_OPEN_ID },
      sender_type: opts.senderType ?? 'user',
    },
    message: {
      message_id: opts.messageId,
      chat_id: opts.chatId,
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: opts.text }),
      create_time: String(Date.now()),
      ...(opts.threadId ? { thread_id: opts.threadId } : {}),
      ...(opts.rootId ? { root_id: opts.rootId } : {}),
    },
  };
}

async function flushEventWork(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('Lark chat mode timeout fallback + event-dispatcher E2E (#5021)', () => {
  let now: number;
  let dateNowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    now = new Date('2026-12-13T00:00:00Z').getTime();
    dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    config.daemon.forwardFollowupWaitMs = 0;
    mockLarkGet.mockReset();
    mockLogger.info.mockReset();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockLogger.debug.mockReset();
    capturedHandlers = {};
    __resetAnchorQueues();
    __resetEventClaimsForTest();
    botState = {
      config: {
        larkAppId: APP_ID,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        allowedUsers: [USER_OPEN_ID, OTHER_BOT_OPEN_ID],
        autoStartOnNewTopic: true,
        groupMentionMode: 'always',
        soloGroupMentionBypass: false,
      },
      botOpenId: BOT_OPEN_ID,
      botName: 'TestBot',
      resolvedAllowedUsers: [USER_OPEN_ID, OTHER_BOT_OPEN_ID],
    };
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
  });

  it('reuses expired strict topic on ETIMEDOUT, auto-starts unmentioned new topic, and re-queries chat.get on next call', async () => {
    const chatId = 'oc_e2e_stale_topic_etimedout';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    // 1. Confirm strict topic mode (converted topic group: group_message_type='thread').
    mockLarkGet.mockResolvedValueOnce({
      code: 0,
      data: { chat_mode: 'group', group_message_type: 'thread' },
    });
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
    });
    expect(getCachedChatModeStrict(APP_ID, chatId)).toBe('topic');

    // 2. Expire the 5-minute TTL cache.
    now += TTL_MS + 1;
    expect(getCachedChatMode(APP_ID, chatId)).toBeUndefined();

    // 3. chat.get times out with ETIMEDOUT -> getChatModeWithFallback reuses stale 'topic'.
    const etimedout = Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ETIMEDOUT' });
    mockLarkGet.mockRejectedValueOnce(etimedout);
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
      stale: true,
    });
    // Must NOT refresh the expired strict entry into a fresh 5-minute cache.
    expect(getCachedChatMode(APP_ID, chatId)).toBeUndefined();

    // 4. Full event-dispatcher flow: unmentioned new topic arrives while chat.get still times out.
    mockLarkGet.mockRejectedValueOnce(etimedout);
    const event = makeGroupMessageEvent({
      chatId,
      messageId: 'om_stale_topic_autostart_1',
      text: 'new topic without mention during timeout',
    });
    await capturedHandlers['im.message.receive_v1'](event);
    await flushEventWork();

    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(1);
    expect(handlers.handleNewTopic).toHaveBeenCalledWith(
      event,
      expect.objectContaining({
        chatId,
        scope: 'thread',
        anchor: 'om_stale_topic_autostart_1',
      }),
    );
    // Only 1 chat.get call for this event (no redundant forceRefresh timeout amplification).
    expect(mockLarkGet).toHaveBeenCalledTimes(3);

    // 5. Next call still re-queries chat.get once network recovers.
    mockLarkGet.mockResolvedValueOnce({
      code: 0,
      data: { chat_mode: 'topic' },
    });
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
    });
    expect(mockLarkGet).toHaveBeenCalledTimes(4);
    expect(getCachedChatModeStrict(APP_ID, chatId)).toBe('topic');
  });

  it('treats thrown HTTP 5xx as transient transport failure (reuses stale topic) but not HTTP 4xx', async () => {
    const chatId = 'oc_e2e_stale_topic_http5xx';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await expect(getChatModeStrict(APP_ID, chatId)).resolves.toBe('topic');

    now += TTL_MS + 1;
    const http503 = Object.assign(new Error('Request failed with status code 503'), {
      code: 'ERR_BAD_RESPONSE',
      response: { status: 503 },
    });
    mockLarkGet.mockRejectedValueOnce(http503);
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
      stale: true,
    });

    const http403 = Object.assign(new Error('Request failed with status code 403'), {
      code: 'ERR_BAD_REQUEST',
      response: { status: 403 },
    });
    mockLarkGet.mockRejectedValueOnce(http403);
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'group',
      fallback: true,
    });
  });

  it('returns fallback=true on cold cache ETIMEDOUT, does not poison cache, logs info with chatId & messageId, and recovers immediately', async () => {
    const chatId = 'oc_e2e_cold_cache_etimedout';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    const etimedout = Object.assign(new Error('ETIMEDOUT: connection timed out'), { code: 'ETIMEDOUT' });
    mockLarkGet.mockRejectedValueOnce(etimedout);

    // Direct helper check on cold cache.
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'group',
      fallback: true,
    });
    expect(getCachedChatMode(APP_ID, chatId)).toBeUndefined();

    // Dispatcher receives unmentioned human message during cold-cache timeout.
    mockLarkGet.mockRejectedValueOnce(etimedout);
    const ignoredMsgId = 'om_cold_cache_ignored_msg';
    await capturedHandlers['im.message.receive_v1'](makeGroupMessageEvent({
      chatId,
      messageId: ignoredMsgId,
      text: 'unmentioned new topic during cold-cache timeout',
    }));
    await flushEventWork();

    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
    expect(getCachedChatMode(APP_ID, chatId)).toBeUndefined();
    const infoLogs = mockLogger.info.mock.calls.map(args => String(args[0]));
    expect(infoLogs.some(line =>
      line.includes('[chat-mode-fallback]') && line.includes(chatId) && line.includes(ignoredMsgId),
    )).toBe(true);

    // Immediately (same timestamp, no TTL advance) network recovers: next message succeeds as 'topic'.
    mockLarkGet.mockResolvedValueOnce({
      code: 0,
      data: { chat_mode: 'topic' },
    });
    const recoveredMsgId = 'om_cold_cache_recovered_msg';
    const recoveredEvent = makeGroupMessageEvent({
      chatId,
      messageId: recoveredMsgId,
      text: 'unmentioned new topic after recovery',
      threadId: 'omt_recovered_1',
    });
    await capturedHandlers['im.message.receive_v1'](recoveredEvent);
    await flushEventWork();

    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(1);
    expect(handlers.handleNewTopic).toHaveBeenCalledWith(
      recoveredEvent,
      expect.objectContaining({
        chatId,
        scope: 'thread',
        anchor: recoveredMsgId,
      }),
    );
  });

  it('logs info with chatId & messageId when an unmentioned bot message is ignored due to chatMode fallback', async () => {
    const chatId = 'oc_e2e_bot_sender_cold_timeout';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    mockLarkGet.mockRejectedValueOnce(
      Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' }),
    );
    const botMsgId = 'om_bot_sender_fallback_msg';
    await capturedHandlers['im.message.receive_v1'](makeGroupMessageEvent({
      chatId,
      messageId: botMsgId,
      text: 'bot-posted new topic during timeout',
      senderType: 'app',
      senderOpenId: OTHER_BOT_OPEN_ID,
    }));
    await flushEventWork();

    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
    expect(getCachedChatMode(APP_ID, chatId)).toBeUndefined();
    const infoLogs = mockLogger.info.mock.calls.map(args => String(args[0]));
    expect(infoLogs.some(line =>
      line.includes('[chat-mode-fallback]') && line.includes(chatId) && line.includes(botMsgId),
    )).toBe(true);
  });

  it('updates expired strict topic to group when API explicitly returns group (does not stick to stale topic)', async () => {
    const chatId = 'oc_e2e_topic_converted_to_group';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await expect(getChatMode(APP_ID, chatId)).resolves.toBe('topic');

    now += TTL_MS + 1;
    mockLarkGet.mockResolvedValueOnce({
      code: 0,
      data: { chat_mode: 'group', group_message_type: 'chat' },
    });
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'group',
      fallback: false,
    });
    expect(getCachedChatModeStrict(APP_ID, chatId)).toBe('group');

    await expect(decideRouting(APP_ID, {
      message_id: 'om_now_flat_group_1',
      chat_id: chatId,
      chat_type: 'group',
    })).resolves.toEqual({ scope: 'chat', anchor: chatId });

    // Confirmed flat group ignores unmentioned message at debug level (not fallback info).
    await capturedHandlers['im.message.receive_v1'](makeGroupMessageEvent({
      chatId,
      messageId: 'om_now_flat_group_2',
      text: 'flat group chatter',
    }));
    await flushEventWork();

    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
    const infoLogs = mockLogger.info.mock.calls.map(args => String(args[0]));
    expect(infoLogs.some(line => line.includes('[chat-mode-fallback]'))).toBe(false);
    const debugLogs = mockLogger.debug.mock.calls.map(args => String(args[0]));
    expect(debugLogs.some(line => line.includes('om_now_flat_group_2'))).toBe(true);
  });

  it('falls back to unconfirmed group on unrecognized chat_mode without reusing stale topic or poisoning cache', async () => {
    const chatId = 'oc_e2e_unrecognized_mode';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await expect(getChatModeStrict(APP_ID, chatId)).resolves.toBe('topic');

    now += TTL_MS + 1;
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'weird' } });
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'group',
      fallback: true,
    });
    expect(getCachedChatMode(APP_ID, chatId)).toBeUndefined();

    // Dispatcher logs fallback info when ignoring unmentioned message on unrecognized chat_mode.
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'weird' } });
    const weirdMsgId = 'om_unrecognized_mode_msg';
    await capturedHandlers['im.message.receive_v1'](makeGroupMessageEvent({
      chatId,
      messageId: weirdMsgId,
      text: 'message during unrecognized mode',
    }));
    await flushEventWork();

    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
    const infoLogs = mockLogger.info.mock.calls.map(args => String(args[0]));
    expect(infoLogs.some(line =>
      line.includes('[chat-mode-fallback]') && line.includes(chatId) && line.includes(weirdMsgId),
    )).toBe(true);

    // Next call re-queries immediately (no 5-min poison) and recovers.
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
    });
  });

  it('caches normal strict topic, group, and p2p responses for CHAT_MODE_TTL_MS', async () => {
    const cases: Array<{ chatId: string; response: any; expected: 'topic' | 'group' | 'p2p' }> = [
      { chatId: 'oc_e2e_cache_topic', response: { code: 0, data: { chat_mode: 'topic' } }, expected: 'topic' },
      { chatId: 'oc_e2e_cache_group', response: { code: 0, data: { chat_mode: 'group' } }, expected: 'group' },
      { chatId: 'oc_e2e_cache_p2p', response: { code: 0, data: { chat_mode: 'p2p' } }, expected: 'p2p' },
    ];

    for (const c of cases) {
      mockLarkGet.mockClear();
      mockLarkGet.mockResolvedValueOnce(c.response);
      await expect(getChatModeWithFallback(APP_ID, c.chatId)).resolves.toEqual({
        mode: c.expected,
        fallback: false,
      });

      // Within TTL: served from cache without hitting chat.get again.
      now += TTL_MS - 10;
      await expect(getChatModeWithFallback(APP_ID, c.chatId)).resolves.toEqual({
        mode: c.expected,
        fallback: false,
      });
      await expect(getChatMode(APP_ID, c.chatId)).resolves.toBe(c.expected);
      expect(mockLarkGet).toHaveBeenCalledTimes(1);

      // Past TTL: re-queries chat.get.
      now += 20;
      mockLarkGet.mockResolvedValueOnce(c.response);
      await expect(getChatModeWithFallback(APP_ID, c.chatId)).resolves.toEqual({
        mode: c.expected,
        fallback: false,
      });
      expect(mockLarkGet).toHaveBeenCalledTimes(2);
    }
  });

  it('ChatModeEventAttempt.resolveLenientWithFallback shares one chat.get and reports fallback/stale accurately', async () => {
    // Cold cache + timeout -> fallback: true, shared with resolveStrict().
    const coldChat = 'oc_e2e_attempt_cold';
    mockLarkGet.mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    const coldAttempt = createChatModeEventAttempt(APP_ID, coldChat);
    await expect(coldAttempt.resolveStrict()).resolves.toBe('unknown');
    await expect(coldAttempt.resolveLenientWithFallback!()).resolves.toEqual({
      mode: 'group',
      fallback: true,
    });
    expect(mockLarkGet).toHaveBeenCalledTimes(1);

    // Expired strict topic + timeout -> stale: true, fallback: false, shared with resolveStrict().
    const staleChat = 'oc_e2e_attempt_stale';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP_ID, staleChat);
    now += TTL_MS + 1;

    mockLarkGet.mockRejectedValueOnce(new Error('timeout of 15000ms exceeded'));
    const staleAttempt = createChatModeEventAttempt(APP_ID, staleChat);
    await expect(staleAttempt.resolveStrict()).resolves.toBe('unknown');
    await expect(staleAttempt.resolveLenientWithFallback!()).resolves.toEqual({
      mode: 'topic',
      fallback: false,
      stale: true,
    });
    expect(mockLarkGet).toHaveBeenCalledTimes(3);
  });

  it('classifies a bare TimeoutError name and a socket-disconnected message as transient transport errors', async () => {
    // The name branch must fire even when the message carries no timeout token.
    const timeoutNameChat = 'oc_e2e_classify_timeout_name';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP_ID, timeoutNameChat);
    now += TTL_MS + 1;
    mockLarkGet.mockRejectedValueOnce(
      Object.assign(new Error('request aborted by transport'), { name: 'TimeoutError' }),
    );
    await expect(getChatModeWithFallback(APP_ID, timeoutNameChat)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
      stale: true,
    });

    // The message token covers the undici/TLS wording that has no code/name.
    const socketChat = 'oc_e2e_classify_socket_disconnected';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP_ID, socketChat);
    now += TTL_MS + 1;
    mockLarkGet.mockRejectedValueOnce(
      new Error('Client network socket disconnected before secure TLS connection was established'),
    );
    await expect(getChatModeWithFallback(APP_ID, socketChat)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
      stale: true,
    });
  });

  it('auto-starts a bot sender on stale strict topic without a redundant forceRefresh chat.get', async () => {
    const chatId = 'oc_e2e_bot_stale_topic';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeWithFallback(APP_ID, chatId);
    now += TTL_MS + 1;

    const etimedout = Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ETIMEDOUT' });
    mockLarkGet.mockRejectedValueOnce(etimedout);
    const botMsgId = 'om_bot_stale_autostart_1';
    const event = makeGroupMessageEvent({
      chatId,
      messageId: botMsgId,
      text: 'bot-opened new topic during timeout',
      senderType: 'app',
      senderOpenId: OTHER_BOT_OPEN_ID,
    });
    await capturedHandlers['im.message.receive_v1'](event);
    await flushEventWork();

    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(1);
    expect(handlers.handleNewTopic).toHaveBeenCalledWith(
      event,
      expect.objectContaining({ chatId, scope: 'thread', anchor: botMsgId }),
    );
    // One setup call + one event call; the stale guard must skip the second forceRefresh.
    expect(mockLarkGet).toHaveBeenCalledTimes(2);
    const infoLogs = mockLogger.info.mock.calls.map(args => String(args[0]));
    expect(infoLogs.some(line => line.includes('[chat-mode-converted]'))).toBe(false);
  });

  it('logs fallback (not false conversion) when the human forceRefresh itself gets a non-transport rejection', async () => {
    const chatId = 'oc_e2e_human_forcerefresh_4xx';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeWithFallback(APP_ID, chatId);

    const http403 = Object.assign(new Error('Request failed with status code 403'), {
      code: 'ERR_BAD_REQUEST',
      response: { status: 403 },
    });
    mockLarkGet.mockRejectedValueOnce(http403);
    const msgId = 'om_human_fr_4xx_1';
    await capturedHandlers['im.message.receive_v1'](makeGroupMessageEvent({
      chatId,
      messageId: msgId,
      text: 'top-level post while forceRefresh is denied',
    }));
    await flushEventWork();

    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
    const warnLogs = mockLogger.warn.mock.calls.map(args => String(args[0]));
    expect(warnLogs.some(line =>
      line.includes('[chat-mode-fallback]')
      && line.includes('forceRefresh fell back')
      && line.includes('rerouting')
      && line.includes('as chat-scope'),
    )).toBe(true);
    const infoLogs = mockLogger.info.mock.calls.map(args => String(args[0]));
    expect(infoLogs.some(line => line.includes('[chat-mode-fallback]') && line.includes(msgId))).toBe(true);
    expect(infoLogs.some(line => line.includes('[chat-mode-converted]'))).toBe(false);
  });

  it('uses keeping-routing wording for fallback group when new-topic shape is unchanged (#6783)', async () => {
    const chatId = 'oc_e2e_human_forcerefresh_4xx_newtopic';
    botState.config.regularGroupReplyMode = 'new-topic';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeWithFallback(APP_ID, chatId);

    const http403 = Object.assign(new Error('Request failed with status code 403'), {
      code: 'ERR_BAD_REQUEST',
      response: { status: 403 },
    });
    mockLarkGet.mockRejectedValueOnce(http403);
    const msgId = 'om_human_fr_4xx_newtopic_1';
    await capturedHandlers['im.message.receive_v1'](makeGroupMessageEvent({
      chatId,
      messageId: msgId,
      text: 'top-level post while forceRefresh is denied',
    }));
    await flushEventWork();

    const warnLogs = mockLogger.warn.mock.calls.map(args => String(args[0]));
    expect(warnLogs.some(line =>
      line.includes('[chat-mode-fallback]')
      && line.includes('forceRefresh fell back')
      && line.includes('keeping thread-scope routing'),
    )).toBe(true);
    expect(warnLogs.some(line => line.includes('rerouting msg=') && line.includes('as thread-scope'))).toBe(false);
    const infoLogs = mockLogger.info.mock.calls.map(args => String(args[0]));
    expect(infoLogs.some(line => line.includes('[chat-mode-converted]'))).toBe(false);
  });

  it('marks bot seed fallback when the bot-branch forceRefresh gets a non-transport rejection', async () => {
    const chatId = 'oc_e2e_bot_forcerefresh_4xx';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeWithFallback(APP_ID, chatId);

    const http403 = Object.assign(new Error('Request failed with status code 403'), {
      code: 'ERR_BAD_REQUEST',
      response: { status: 403 },
    });
    mockLarkGet.mockRejectedValueOnce(http403);
    const botMsgId = 'om_bot_fr_4xx_1';
    await capturedHandlers['im.message.receive_v1'](makeGroupMessageEvent({
      chatId,
      messageId: botMsgId,
      text: 'bot-opened topic while forceRefresh is denied',
      senderType: 'app',
      senderOpenId: OTHER_BOT_OPEN_ID,
    }));
    await flushEventWork();

    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
    const infoLogs = mockLogger.info.mock.calls.map(args => String(args[0]));
    expect(infoLogs.some(line =>
      line.includes('[chat-mode-fallback]') && line.includes(chatId) && line.includes(botMsgId),
    )).toBe(true);
    expect(infoLogs.some(line => line.includes('[chat-mode-converted]'))).toBe(false);
  });

  it('does not let an outer HTTP 4xx mask an inner cause 5xx (wrapped transport failure)', async () => {
    const chatId = 'oc_e2e_wrapped_outer400_inner503';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP_ID, chatId);
    now += TTL_MS + 1;

    const wrapped = Object.assign(new Error('Request failed with status code 400'), {
      status: 400,
      response: { status: 400 },
      cause: { response: { status: 503 }, status: 503 },
    });
    mockLarkGet.mockRejectedValueOnce(wrapped);
    await expect(getChatModeWithFallback(APP_ID, chatId)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
      stale: true,
    });
  });

  it('inspects timeout name and disconnect message on wrapped cause layers', async () => {
    const nameChat = 'oc_e2e_cause_timeout_name';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP_ID, nameChat);
    now += TTL_MS + 1;
    mockLarkGet.mockRejectedValueOnce(
      Object.assign(new Error('request failed'), { cause: { name: 'TimeoutError', message: 'deadline' } }),
    );
    await expect(getChatModeWithFallback(APP_ID, nameChat)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
      stale: true,
    });

    const msgChat = 'oc_e2e_cause_socket_disconnected';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP_ID, msgChat);
    now += TTL_MS + 1;
    mockLarkGet.mockRejectedValueOnce(
      Object.assign(new Error('request failed'), {
        cause: { message: 'Client network socket disconnected before secure TLS connection was established' },
      }),
    );
    await expect(getChatModeWithFallback(APP_ID, msgChat)).resolves.toEqual({
      mode: 'topic',
      fallback: false,
      stale: true,
    });
  });

  it('propagates stale through regular-group new-topic routing so no second forceRefresh is issued', async () => {
    const chatId = 'oc_e2e_newtopic_stale_group';
    botState.config.regularGroupReplyMode = 'new-topic';
    const handlers = makeHandlers();
    startLarkEventDispatcher(APP_ID, 'secret', handlers as any);

    // Last strict confirmation was a flat regular group.
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'group' } });
    await getChatModeWithFallback(APP_ID, chatId);
    now += TTL_MS + 1;

    const etimedout = Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ETIMEDOUT' });
    // Only ONE failure is queued for the event: the stale guard must skip the
    // redundant forceRefresh, otherwise the second chat.get consumes a default
    // undefined response and the call count becomes 3.
    mockLarkGet.mockRejectedValueOnce(etimedout);
    const msgId = 'om_newtopic_stale_1';
    await capturedHandlers['im.message.receive_v1'](makeGroupMessageEvent({
      chatId,
      messageId: msgId,
      text: 'top-level post in new-topic regular group during timeout',
    }));
    await flushEventWork();

    expect(mockLarkGet).toHaveBeenCalledTimes(2);
  });
});
