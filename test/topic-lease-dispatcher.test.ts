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
import { peerAnswersTopicWithoutMention } from '../src/services/chat-reply-mode-store.js';
import { writeGroupCollaborationMode } from '../src/services/group-collaboration-mode-store.js';
import { resolveManagedSubtopicMentionlessHandoff } from '../src/services/subtopic-mentionless-handoff.js';
import {
  __resetTopicLeaseStoreForTest,
  initTopicLeaseStoreForDaemon,
  resolveMentionlessAnswerWithTopicLease,
  type SqliteTopicLeaseStore,
} from '../src/services/topic-lease-store.js';

const APP_ID = 'cli_topic_lease_disp';
const APP_B = 'cli_topic_lease_disp_b';
const BOT_OPEN_ID = 'ou_bot_self';
const BOT_B_OPEN_ID = 'ou_bot_b';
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

type ManagedSession = {
  sessionId: string;
  larkAppId: string;
  chatId: string;
  scope: 'thread';
  rootMessageId: string;
  status: 'active';
  projectImportSource?: unknown;
};

function makeManagedHandlers(
  appId: string,
  liveSessions: ManagedSession[],
  unknownPeers: readonly string[] = [],
  onHandoff?: () => void,
) {
  return {
    handleNewTopic: vi.fn(async () => {}),
    handleThreadReply: vi.fn(async () => {}),
    isSessionOwner: vi.fn((anchor: string, candidateAppId: string) =>
      candidateAppId === appId && liveSessions.some(s => s.larkAppId === candidateAppId && s.rootMessageId === anchor)),
    resolveSubtopicMentionlessHandoff: vi.fn((rootId: string, chatId: string, currentAppId: string) => {
      onHandoff?.();
      return resolveManagedSubtopicMentionlessHandoff({
        dataDir: dir,
        // Match the production per-daemon view: local live sessions first,
        // followed by the shared cross-bot store (deduplicated by session id).
        getLiveThreadSessionsAtRoot: () => [
          ...liveSessions.filter(s => s.larkAppId === currentAppId),
          ...liveSessions.filter(s => s.larkAppId !== currentAppId),
        ],
        findActiveSessionsByRoot: () => liveSessions,
        doesBotAnswerTopicWithoutMention: (targetAppId, targetChatId, rootId) => {
          if (unknownPeers.includes(targetAppId)) return 'unknown';
          let policyAnswer: boolean | 'unknown';
          try {
            policyAnswer = peerAnswersTopicWithoutMention(getBot(targetAppId).config, targetChatId);
          } catch {
            policyAnswer = 'unknown';
          }
          return resolveMentionlessAnswerWithTopicLease(policyAnswer, targetAppId, targetChatId, rootId);
        },
      }, rootId, chatId, currentAppId);
    }),
  };
}

async function exerciseManagedLeasePair(options: {
  botBMentionMode: 'topic' | 'always';
  leaseBotB: boolean;
  botAMentionMode?: 'topic' | 'always';
  leaseBotA?: boolean;
  unknownPeersForB?: readonly string[];
  onHandoffB?: () => void;
  reverseOrder?: boolean;
  project?: boolean;
  bothImported?: boolean;
  unmanaged?: boolean;
  betweenDispatch?: () => void;
}) {
  if (options.project) {
    await writeGroupCollaborationMode(dir, {
      chatId: CHAT_ID,
      mode: 'project',
      coordinatorAppId: 'cli_project_coord',
      workerAppIds: [APP_ID, APP_B],
    });
  }
  getBot(APP_ID).config.regularGroupMentionMode = options.botAMentionMode ?? 'always';
  registerBot({
    larkAppId: APP_B,
    larkAppSecret: 'test-secret-b',
    cliId: 'claude-code',
    allowedUsers: [OWNER_OPEN_ID],
    chatGrants: { [CHAT_ID]: [ALLOWED_USER] },
    regularGroupMentionMode: options.botBMentionMode,
    soloGroupMentionBypass: false,
  });
  setBotOpenId(APP_B, BOT_B_OPEN_ID);
  attachFakeLarkClient(APP_B);

  const liveSessions: ManagedSession[] = [
    {
      sessionId: 'sess-a', larkAppId: APP_ID, chatId: CHAT_ID, scope: 'thread',
      rootMessageId: LEASED_ROOT, status: 'active',
      ...(options.unmanaged ? {} : { projectImportSource: { kind: 'test' } }),
    },
    {
      sessionId: 'sess-b', larkAppId: APP_B, chatId: CHAT_ID, scope: 'thread',
      rootMessageId: LEASED_ROOT, status: 'active',
      ...(options.bothImported ? { projectImportSource: { kind: 'test' } } : {}),
    },
  ];
  const handlersA = makeManagedHandlers(APP_ID, liveSessions);
  startLarkEventDispatcher(APP_ID, 'test-secret', handlersA as any);
  const dispatchA = capturedLarkHandlers.get('latest')?.['im.message.receive_v1'];
  expect(dispatchA).toBeTypeOf('function');

  const handlersB = makeManagedHandlers(APP_B, liveSessions, options.unknownPeersForB, options.onHandoffB);
  startLarkEventDispatcher(APP_B, 'test-secret-b', handlersB as any);
  const dispatchB = capturedLarkHandlers.get('latest')?.['im.message.receive_v1'];
  expect(dispatchB).toBeTypeOf('function');

  if (options.leaseBotA !== false) {
    leaseStore.grant({
      appId: APP_ID, chatId: CHAT_ID, rootId: LEASED_ROOT,
      durationMs: 3_600_000, createdBy: OWNER_OPEN_ID,
    });
  }
  if (options.leaseBotB) {
    leaseStore.grant({
      appId: APP_B, chatId: CHAT_ID, rootId: LEASED_ROOT,
      durationMs: 3_600_000, createdBy: OWNER_OPEN_ID,
    });
  }

  const event = makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' });
  if (options.reverseOrder) {
    await dispatchB!(event);
    await flushDispatch();
    options.betweenDispatch?.();
    await dispatchA!(event);
    await flushDispatch();
  } else {
    await dispatchA!(event);
    await flushDispatch();
    options.betweenDispatch?.();
    await dispatchB!(event);
    await flushDispatch();
  }
  return { handlersA, handlersB };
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
  leaseStore = initTopicLeaseStoreForDaemon({ dataDir: dir })!;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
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
    leaseStore = initTopicLeaseStoreForDaemon({ dataDir: dir, sweepIntervalMs: 24 * 60 * 60 * 1000 })!;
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

  it('fails closed in primary coordination mode even when a replica-local active row exists', async () => {
    const handlers = makeHandlers(new Set([LEASED_ROOT]));
    startLarkEventDispatcher(APP_ID, 'test-secret', handlers as any);
    leaseStore.grant({
      appId: APP_ID, chatId: CHAT_ID, rootId: LEASED_ROOT,
      durationMs: 3_600_000, createdBy: OWNER_OPEN_ID,
    });
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');

    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.handleThreadReply).not.toHaveBeenCalled();
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
  });

  it('keeps a leased project coordinator on its owned thread instead of folding to chat scope', async () => {
    await writeGroupCollaborationMode(dir, {
      chatId: CHAT_ID,
      mode: 'project',
      coordinatorAppId: APP_ID,
      workerAppIds: [APP_B],
    });
    registerBot({
      larkAppId: APP_B,
      larkAppSecret: 'test-secret-b',
      cliId: 'claude-code',
      allowedUsers: [OWNER_OPEN_ID],
      chatGrants: { [CHAT_ID]: [ALLOWED_USER] },
      regularGroupMentionMode: 'always',
      soloGroupMentionBypass: false,
    });
    setBotOpenId(APP_B, BOT_B_OPEN_ID);
    attachFakeLarkClient(APP_B);
    const liveSessions: ManagedSession[] = [
      {
        sessionId: 'sess-imported-b', larkAppId: APP_B, chatId: CHAT_ID, scope: 'thread',
        rootMessageId: LEASED_ROOT, status: 'active', projectImportSource: { kind: 'test' },
      },
      {
        sessionId: 'sess-coordinator-a', larkAppId: APP_ID, chatId: CHAT_ID, scope: 'thread',
        rootMessageId: LEASED_ROOT, status: 'active',
      },
    ];
    const handlers = makeManagedHandlers(APP_ID, liveSessions);
    startLarkEventDispatcher(APP_ID, 'test-secret', handlers as any);
    leaseStore.grant({
      appId: APP_ID, chatId: CHAT_ID, rootId: LEASED_ROOT,
      durationMs: 3_600_000, createdBy: OWNER_OPEN_ID,
    });

    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.resolveSubtopicMentionlessHandoff).toHaveBeenCalled();
    expect(handlers.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlers.handleThreadReply.mock.calls[0][1]).toMatchObject({
      scope: 'thread', anchor: LEASED_ROOT,
    });
  });

  it('arbitrates a leased always worker against a topic worker so only the leased worker replies', async () => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botBMentionMode: 'topic', leaseBotB: false,
    });

    expect(handlersA.resolveSubtopicMentionlessHandoff).toHaveBeenCalled();
    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).not.toHaveBeenCalled();
    expect(handlersA.handleNewTopic).not.toHaveBeenCalled();
    expect(handlersB.handleNewTopic).not.toHaveBeenCalled();
  });

  it('arbitrates two leased always workers at a managed root so only one replies', async () => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botBMentionMode: 'always', leaseBotB: true,
    });

    expect(handlersA.resolveSubtopicMentionlessHandoff).toHaveBeenCalled();
    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).not.toHaveBeenCalled();
    expect(handlersA.handleNewTopic).not.toHaveBeenCalled();
    expect(handlersB.handleNewTopic).not.toHaveBeenCalled();
  });

  it('keeps one winner for double-imported project workers with opposite local-first views', async () => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botBMentionMode: 'always', leaseBotB: true, project: true, bothImported: true,
    });

    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).not.toHaveBeenCalled();
    expect(handlersA.handleNewTopic).not.toHaveBeenCalled();
    expect(handlersB.handleNewTopic).not.toHaveBeenCalled();
  });

  it('reuses the first message claim after the leased worker is revoked', async () => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botBMentionMode: 'topic',
      leaseBotB: false,
      betweenDispatch: () => {
        expect(leaseStore.revoke(APP_ID, CHAT_ID, LEASED_ROOT).removed).toBe(true);
      },
    });

    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).not.toHaveBeenCalled();
  });

  it('reuses the first lease claim at an unmanaged root after revoke', async () => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botBMentionMode: 'topic',
      leaseBotB: false,
      unmanaged: true,
      betweenDispatch: () => {
        expect(leaseStore.revoke(APP_ID, CHAT_ID, LEASED_ROOT).removed).toBe(true);
      },
    });

    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).not.toHaveBeenCalled();
  });

  it('reuses the first message claim after lease expiry and sweep', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const baseTime = 1_760_000_000_000;
    vi.setSystemTime(baseTime);
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botBMentionMode: 'topic',
      leaseBotB: false,
      betweenDispatch: () => {
        vi.setSystemTime(baseTime + 3_600_000);
        leaseStore.sweepExpired();
      },
    });

    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).not.toHaveBeenCalled();
  });

  it('does not let a non-owner leased coordinator fold into or create a chat session', async () => {
    await writeGroupCollaborationMode(dir, {
      chatId: CHAT_ID, mode: 'project', coordinatorAppId: APP_ID, workerAppIds: [APP_B],
    });
    registerBot({
      larkAppId: APP_B, larkAppSecret: 'test-secret-b', cliId: 'claude-code',
      allowedUsers: [OWNER_OPEN_ID], chatGrants: { [CHAT_ID]: [ALLOWED_USER] },
      regularGroupMentionMode: 'always', soloGroupMentionBypass: false,
    });
    setBotOpenId(APP_B, BOT_B_OPEN_ID);
    attachFakeLarkClient(APP_B);
    const liveSessions: ManagedSession[] = [{
      sessionId: 'sess-imported-b', larkAppId: APP_B, chatId: CHAT_ID, scope: 'thread',
      rootMessageId: LEASED_ROOT, status: 'active', projectImportSource: { kind: 'test' },
    }];
    const handlers = makeManagedHandlers(APP_ID, liveSessions);
    startLarkEventDispatcher(APP_ID, 'test-secret', handlers as any);
    leaseStore.grant({
      appId: APP_ID, chatId: CHAT_ID, rootId: LEASED_ROOT,
      durationMs: 3_600_000, createdBy: OWNER_OPEN_ID,
    });

    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.handleThreadReply).not.toHaveBeenCalled();
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
  });

  it.each([
    { reverseOrder: false, expectedA: 1, expectedB: 0, order: 'leased first' },
    { reverseOrder: true, expectedA: 0, expectedB: 1, order: 'topic first' },
  ])('claims an unmanaged leased root exactly once with $order', async ({ reverseOrder, expectedA, expectedB }) => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botBMentionMode: 'topic', leaseBotB: false, unmanaged: true, reverseOrder,
    });

    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(expectedA);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(expectedB);
  });

  it.each([
    { reverseOrder: false, order: 'A first' },
    { reverseOrder: true, order: 'B first' },
  ])('preserves legacy per-bot unmanaged topic replies without any lease: $order', async ({ reverseOrder }) => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botAMentionMode: 'topic', leaseBotA: false,
      botBMentionMode: 'topic', leaseBotB: false,
      unmanaged: true, reverseOrder,
    });

    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(1);
  });

  it('re-checks root participation when a peer lease is granted during handoff', async () => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botAMentionMode: 'always', leaseBotA: false,
      botBMentionMode: 'topic', leaseBotB: false,
      unmanaged: true, reverseOrder: true,
      onHandoffB: () => {
        leaseStore.grant({
          appId: APP_ID, chatId: CHAT_ID, rootId: LEASED_ROOT,
          durationMs: 3_600_000, createdBy: OWNER_OPEN_ID,
        });
      },
    });

    expect(handlersA.handleThreadReply).not.toHaveBeenCalled();
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(1);
  });

  it('retains early root participation when a peer lease is revoked and regranted around dispatch', async () => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botAMentionMode: 'always', leaseBotA: true,
      botBMentionMode: 'topic', leaseBotB: false,
      unmanaged: true, reverseOrder: true,
      onHandoffB: () => {
        expect(leaseStore.revoke(APP_ID, CHAT_ID, LEASED_ROOT).removed).toBe(true);
      },
      betweenDispatch: () => {
        leaseStore.grant({
          appId: APP_ID, chatId: CHAT_ID, rootId: LEASED_ROOT,
          durationMs: 3_600_000, createdBy: OWNER_OPEN_ID,
        });
      },
    });

    expect(handlersA.handleThreadReply).not.toHaveBeenCalled();
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(1);
  });

  it.each([
    { reverseOrder: false, expectedA: 1, expectedB: 0, order: 'self-selected topic first' },
    { reverseOrder: true, expectedA: 0, expectedB: 1, order: 'leased peer first' },
  ])('claims a managed self-selected root exactly once with $order and unknown peer config', async ({ reverseOrder, expectedA, expectedB }) => {
    const { handlersA, handlersB } = await exerciseManagedLeasePair({
      botAMentionMode: 'topic', leaseBotA: false,
      botBMentionMode: 'always', leaseBotB: true,
      unknownPeersForB: [APP_ID], reverseOrder,
    });

    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(expectedA);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(expectedB);
  });

  it('rechecks the message claim atomically immediately before dispatch', async () => {
    const liveSessions: ManagedSession[] = [{
      sessionId: 'sess-a', larkAppId: APP_ID, chatId: CHAT_ID, scope: 'thread',
      rootMessageId: LEASED_ROOT, status: 'active', projectImportSource: { kind: 'test' },
    }];
    const handlers = makeManagedHandlers(APP_ID, liveSessions);
    const resolveHandoff = handlers.resolveSubtopicMentionlessHandoff;
    const event = makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' });
    handlers.resolveSubtopicMentionlessHandoff = vi.fn((rootId: string, chatId: string, currentAppId: string) => {
      expect(leaseStore.claimMessage(APP_B, chatId, rootId, event.message.message_id)).toBe(true);
      return resolveHandoff(rootId, chatId, currentAppId);
    });
    startLarkEventDispatcher(APP_ID, 'test-secret', handlers as any);
    leaseStore.grant({
      appId: APP_ID, chatId: CHAT_ID, rootId: LEASED_ROOT,
      durationMs: 3_600_000, createdBy: OWNER_OPEN_ID,
    });

    await dispatch(event);
    expect(handlers.resolveSubtopicMentionlessHandoff).toHaveBeenCalled();
    expect(handlers.handleThreadReply).not.toHaveBeenCalled();
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
  });

  it('yields before arbitration when the message-claim state is unreadable', async () => {
    registerBot({
      larkAppId: APP_B, larkAppSecret: 'test-secret-b', cliId: 'claude-code',
      allowedUsers: [OWNER_OPEN_ID], chatGrants: { [CHAT_ID]: [ALLOWED_USER] },
      regularGroupMentionMode: 'topic', soloGroupMentionBypass: false,
    });
    setBotOpenId(APP_B, BOT_B_OPEN_ID);
    attachFakeLarkClient(APP_B);
    const handlers = {
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async () => {}),
      isSessionOwner: vi.fn((anchor: string, appId: string) => appId === APP_B && anchor === LEASED_ROOT),
      resolveSubtopicMentionlessHandoff: vi.fn(() => ({
        kind: 'imported' as const,
        sourceLarkAppId: APP_ID,
        sourceAnswersWithoutMention: 'unknown' as const,
        hasProjectCoordinator: false,
        isProjectCoordinator: false,
      })),
    };
    startLarkEventDispatcher(APP_B, 'test-secret-b', handlers as any);
    // A closed connection makes the claim read fail closed before handoff.
    leaseStore.close();

    await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }));
    expect(handlers.resolveSubtopicMentionlessHandoff).not.toHaveBeenCalled();
    expect(handlers.handleThreadReply).not.toHaveBeenCalled();
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
  });
});
