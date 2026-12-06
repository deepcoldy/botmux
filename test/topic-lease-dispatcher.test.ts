import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedLarkHandlers = new Map<string, Record<string, Function>>();

vi.mock('@larksuiteoapi/node-sdk', () => {
  class MockEventDispatcher {
    register(handlers: Record<string, Function>) {
      capturedLarkHandlers.set('latest', handlers);
      return this;
    }
  }
  class MockWSClient {
    start = vi.fn(async () => {});
    close = vi.fn();
    getConnectionStatus = vi.fn(() => 'connected');
  }
  class MockClient {
    constructor(public opts: Record<string, unknown>) {}
  }
  return {
    Client: MockClient,
    EventDispatcher: MockEventDispatcher,
    WSClient: MockWSClient,
    LoggerLevel: { warn: 2, info: 3, debug: 4 },
  };
});

import { __testOnly_resetBotRegistry, getBot, registerBot } from '../src/bot-registry.js';
import {
  __resetChatStatsForTest,
  __resetEventClaimsForTest,
  setBotOpenId,
  startLarkEventDispatcher,
} from '../src/im/lark/event-dispatcher.js';
import { _resetCacheForTest as resetSeenMessages } from '../src/services/seen-message-store.js';
import { _resetCacheForTest as resetTriggeredMessages } from '../src/services/triggered-message-store.js';
import {
  __resetTopicLeaseStoreForTest,
  initTopicLeaseStoreForDaemon,
  type SqliteTopicLeaseStore,
} from '../src/services/topic-lease-store.js';

const APP_ID = 'cli_topic_lease_disp';
const BOT_OPEN_ID = 'ou_bot_self';
const OTHER_BOT_OPEN_ID = 'ou_bot_other';
const OWNER_OPEN_ID = 'ou_owner';
const ALLOWED_USER = 'ou_allowed';
const UNAUTHORIZED_USER = 'ou_stranger';
const COLLEAGUE_OPEN_ID = 'ou_colleague';
const OUTSIDE_USER_OPEN_ID = 'ou_outside_chat';
const CHAT_ID = 'oc_lease_group_1';
const LEASED_ROOT = 'om_leased_root';
const OTHER_ROOT = 'om_other_root';

let dir: string;
let leaseStore: SqliteTopicLeaseStore;
let msgSeq = 0;

function attachFakeLarkClient(appId: string, opts?: { chatMode?: 'group' | 'topic' }): void {
  const chatMode = opts?.chatMode ?? 'group';
  const request = vi.fn(async (req: { url?: string }) => {
    const url = req?.url ?? '';
    if (url.includes('/members/bots')) {
      return {
        code: 0,
        data: {
          items: [
            { bot_id: BOT_OPEN_ID, bot_name: 'SelfBot' },
            { bot_id: OTHER_BOT_OPEN_ID, bot_name: 'OtherBot' },
          ],
        },
      };
    }
    if (url.includes('/members')) {
      return {
        code: 0,
        data: {
          has_more: false,
          items: [
            { member_id: OWNER_OPEN_ID, name: 'Owner' },
            { member_id: ALLOWED_USER, name: 'Allowed' },
            { member_id: COLLEAGUE_OPEN_ID, name: 'Colleague' },
          ],
        },
      };
    }
    return { code: 0, data: {} };
  });

  getBot(appId).client = {
    request,
    im: {
      v1: {
        chat: {
          get: vi.fn(async () => ({
            code: 0,
            data: { chat_mode: chatMode, user_count: '5', bot_count: '2', name: 'Test Group' },
          })),
        },
        message: {
          reply: vi.fn(async () => ({ code: 0, data: { message_id: 'om_reply' } })),
          create: vi.fn(async () => ({ code: 0, data: { message_id: 'om_sent' } })),
        },
      },
    },
  } as any;
}

function makeHandlers(ownedAnchors: Set<string>) {
  return {
    handleNewTopic: vi.fn(async () => {}),
    handleThreadReply: vi.fn(async () => {}),
    isSessionOwner: vi.fn((anchor: string, larkAppId: string) => larkAppId === APP_ID && ownedAnchors.has(anchor)),
  };
}

async function flushDispatch(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
}

function makeGroupMessage(opts: {
  senderOpenId?: string;
  chatId?: string;
  rootId?: string;
  threadId?: string;
  text?: string;
  mentions?: Array<{ key: string; name: string; id: { open_id: string } }>;
}) {
  const messageId = `om_msg_${++msgSeq}`;
  return {
    sender: {
      sender_type: 'user',
      sender_id: { open_id: opts.senderOpenId ?? ALLOWED_USER },
    },
    message: {
      message_id: messageId,
      chat_id: opts.chatId ?? CHAT_ID,
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: opts.text ?? 'follow up without mention' }),
      ...(opts.rootId ? { root_id: opts.rootId } : {}),
      ...(opts.threadId ? { thread_id: opts.threadId } : {}),
      ...(opts.mentions ? { mentions: opts.mentions } : {}),
    },
  };
}

async function dispatch(event: ReturnType<typeof makeGroupMessage>): Promise<void> {
  const handler = capturedLarkHandlers.get('latest')?.['im.message.receive_v1'];
  expect(handler).toBeTypeOf('function');
  await handler!(event);
  await flushDispatch();
}

beforeEach(() => {
  vi.useRealTimers();
  capturedLarkHandlers.clear();
  dir = mkdtempSync(join(tmpdir(), 'botmux-topic-lease-disp-'));
  process.env.SESSION_DATA_DIR = dir;
  __testOnly_resetBotRegistry();
  __resetEventClaimsForTest();
  __resetChatStatsForTest();
  __resetTopicLeaseStoreForTest();
  resetSeenMessages();
  resetTriggeredMessages();

  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'test-secret',
    cliId: 'claude-code',
    allowedUsers: [OWNER_OPEN_ID],
    chatGrants: { [CHAT_ID]: [ALLOWED_USER] },
    regularGroupMentionMode: 'always',
    soloGroupMentionBypass: false,
  });
  setBotOpenId(APP_ID, BOT_OPEN_ID);
  attachFakeLarkClient(APP_ID);
  leaseStore = initTopicLeaseStoreForDaemon({ dataDir: dir });
});

afterEach(() => {
  vi.useRealTimers();
  __resetTopicLeaseStoreForTest();
  __testOnly_resetBotRegistry();
  __resetEventClaimsForTest();
  __resetChatStatsForTest();
  resetSeenMessages();
  resetTriggeredMessages();
  rmSync(dir, { recursive: true, force: true });
});

describe('event-dispatcher single-topic mentionless lease gating', () => {
  it('relaxes @mention inside an active leased topic without altering allowedChatGroups or chatMentionModes', async () => {
    const owned = new Set([LEASED_ROOT, OTHER_ROOT, CHAT_ID]);
    const handlers = makeHandlers(owned);
    startLarkEventDispatcher(APP_ID, 'test-secret', handlers as any);

    // Baseline without lease: default 'always' ignores unmentioned thread reply.
    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.handleThreadReply).not.toHaveBeenCalled();

    // Grant 1h lease for LEASED_ROOT only.
    leaseStore.grant({
      appId: APP_ID,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 3_600_000,
      createdBy: OWNER_OPEN_ID,
    });

    // Unmentioned reply inside LEASED_ROOT from allowed sender is dispatched.
    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();

    // Another owned topic in the SAME group remains strictly 'always'.
    await dispatch(makeGroupMessage({ rootId: OTHER_ROOT, threadId: 'omt_other' }));
    expect(handlers.handleThreadReply).toHaveBeenCalledTimes(1);

    // Top-level group message (even with chat-scope session owned) remains strictly 'always'.
    await dispatch(makeGroupMessage({ text: 'top level chatter' }));
    expect(handlers.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();

    // Security boundary: neither allowedChatGroups nor chatMentionModes was mutated.
    const cfg = getBot(APP_ID).config;
    expect(cfg.allowedChatGroups).toBeUndefined();
    expect(cfg.chatMentionModes).toBeUndefined();
    expect(cfg.regularGroupMentionMode).toBe('always');
  });

  it('rejects unauthorized sender even when the topic lease is active', async () => {
    const handlers = makeHandlers(new Set([LEASED_ROOT]));
    startLarkEventDispatcher(APP_ID, 'test-secret', handlers as any);

    leaseStore.grant({
      appId: APP_ID,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 3_600_000,
      createdBy: OWNER_OPEN_ID,
    });

    await dispatch(makeGroupMessage({
      senderOpenId: UNAUTHORIZED_USER,
      rootId: LEASED_ROOT,
      threadId: 'omt_leased',
    }));
    expect(handlers.handleThreadReply).not.toHaveBeenCalled();
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
  });

  it('rejects when bot does not own the thread session even with an active lease', async () => {
    const handlers = makeHandlers(new Set()); // ownsSession === false
    startLarkEventDispatcher(APP_ID, 'test-secret', handlers as any);

    leaseStore.grant({
      appId: APP_ID,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 3_600_000,
      createdBy: OWNER_OPEN_ID,
    });

    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.handleThreadReply).not.toHaveBeenCalled();
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
  });

  it('backs off when message @mentions another in-chat member or bot, while allowing out-of-chat mention', async () => {
    const handlers = makeHandlers(new Set([LEASED_ROOT]));
    startLarkEventDispatcher(APP_ID, 'test-secret', handlers as any);

    leaseStore.grant({
      appId: APP_ID,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 3_600_000,
      createdBy: OWNER_OPEN_ID,
    });

    // @mentions an in-chat human member → yields.
    await dispatch(makeGroupMessage({
      rootId: LEASED_ROOT,
      threadId: 'omt_leased',
      text: '@_user_1 can you check this?',
      mentions: [{ key: '@_user_1', name: 'Colleague', id: { open_id: COLLEAGUE_OPEN_ID } }],
    }));
    expect(handlers.handleThreadReply).not.toHaveBeenCalled();

    // @mentions another in-chat bot → yields.
    await dispatch(makeGroupMessage({
      rootId: LEASED_ROOT,
      threadId: 'omt_leased',
      text: '@_user_1 your turn',
      mentions: [{ key: '@_user_1', name: 'OtherBot', id: { open_id: OTHER_BOT_OPEN_ID } }],
    }));
    expect(handlers.handleThreadReply).not.toHaveBeenCalled();

    // @mentions someone outside the chat → treated as unmentioned, lease admits it.
    await dispatch(makeGroupMessage({
      rootId: LEASED_ROOT,
      threadId: 'omt_leased',
      text: '@_user_1 fyi',
      mentions: [{ key: '@_user_1', name: 'Outsider', id: { open_id: OUTSIDE_USER_OPEN_ID } }],
    }));
    expect(handlers.handleThreadReply).toHaveBeenCalledTimes(1);
  });

  it('automatically falls back to always after lease expiration (lazily before sweep) and after revoke', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const baseTime = 1_760_000_000_000;
    vi.setSystemTime(baseTime);

    // Re-init store with a very long sweep interval so expiry is proven via lazy check.
    leaseStore = initTopicLeaseStoreForDaemon({ dataDir: dir, sweepIntervalMs: 24 * 60 * 60 * 1000 });
    const handlers = makeHandlers(new Set([LEASED_ROOT]));
    startLarkEventDispatcher(APP_ID, 'test-secret', handlers as any);

    leaseStore.grant({
      appId: APP_ID,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 60_000,
      createdBy: OWNER_OPEN_ID,
      now: baseTime,
    });

    // Active before expiry.
    vi.setSystemTime(baseTime + 59_000);
    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.handleThreadReply).toHaveBeenCalledTimes(1);

    // Expired at exact boundary (no sweep yet) → silently ignored, back to 'always'.
    vi.setSystemTime(baseTime + 60_000);
    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.handleThreadReply).toHaveBeenCalledTimes(1);

    // Re-grant and verify immediate revoke fallback.
    leaseStore.grant({
      appId: APP_ID,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 60_000,
      createdBy: OWNER_OPEN_ID,
      now: baseTime + 60_000,
    });
    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.handleThreadReply).toHaveBeenCalledTimes(2);

    leaseStore.revoke(APP_ID, CHAT_ID, LEASED_ROOT, baseTime + 61_000);
    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.handleThreadReply).toHaveBeenCalledTimes(2);
  });
});
