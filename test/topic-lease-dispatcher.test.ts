import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedLarkHandlers: Array<Record<string, Function>> = [];

vi.mock('@larksuiteoapi/node-sdk', () => {
  class MockEventDispatcher {
    register(handlers: Record<string, Function>) {
      capturedLarkHandlers.push(handlers);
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
import { writeGroupCollaborationMode } from '../src/services/group-collaboration-mode-store.js';
import { resolveGroupMentionMode } from '../src/services/chat-reply-mode-store.js';
import {
  __resetSubtopicHandoffCacheForTest,
  findLiveMentionlessSubtopicOwner,
  ORCHESTRATE_DISPATCH_STORE_FILE,
  resolveManagedSubtopicMentionlessHandoff,
  type ResolveSubtopicHandoffDeps,
  type SubtopicSessionSnapshot,
} from '../src/services/subtopic-mentionless-handoff.js';
import {
  __resetTopicLeaseStoreForTest,
  initTopicLeaseStoreForDaemon,
  isTopicLeaseActive,
  type SqliteTopicLeaseStore,
} from '../src/services/topic-lease-store.js';
import { writeFileSync } from 'node:fs';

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

async function dispatch(
  event: ReturnType<typeof makeGroupMessage>,
  handlerOverride?: Function,
): Promise<void> {
  const handler = handlerOverride ?? capturedLarkHandlers[capturedLarkHandlers.length - 1]?.['im.message.receive_v1'];
  expect(handler).toBeTypeOf('function');
  await handler!(event);
  await flushDispatch();
}

function startBotDispatcher(appId: string, handlers: Record<string, unknown>): Function {
  const idxBefore = capturedLarkHandlers.length;
  startLarkEventDispatcher(appId, 'test-secret', handlers as any);
  const registered = capturedLarkHandlers[idxBefore]?.['im.message.receive_v1'];
  expect(registered).toBeTypeOf('function');
  return registered!;
}

beforeEach(() => {
  vi.useRealTimers();
  capturedLarkHandlers.length = 0;
  dir = mkdtempSync(join(tmpdir(), 'botmux-topic-lease-disp-'));
  process.env.SESSION_DATA_DIR = dir;
  __testOnly_resetBotRegistry();
  __resetEventClaimsForTest();
  __resetChatStatsForTest();
  __resetTopicLeaseStoreForTest();
  __resetSubtopicHandoffCacheForTest();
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
  __resetTopicLeaseStoreForTest();
  __resetSubtopicHandoffCacheForTest();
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

  it('fails closed in BOTMUX_COORDINATION_MODE=primary even if local grants.sqlite has an unexpired lease', async () => {
    const prevMode = process.env.BOTMUX_COORDINATION_MODE;
    try {
      const handlers = makeHandlers(new Set([LEASED_ROOT]));
      const handleA = startBotDispatcher(APP_ID, handlers);

      leaseStore.grant({
        appId: APP_ID,
        chatId: CHAT_ID,
        rootId: LEASED_ROOT,
        durationMs: 3_600_000,
        createdBy: OWNER_OPEN_ID,
      });

      process.env.BOTMUX_COORDINATION_MODE = 'primary';
      await dispatch(makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_leased' }), handleA);
      expect(handlers.handleThreadReply).not.toHaveBeenCalled();
    } finally {
      if (prevMode === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
      else process.env.BOTMUX_COORDINATION_MODE = prevMode;
    }
  });
});

describe('event-dispatcher cross-bot managed subtopic arbitration with topic_leases', () => {
  const BOT_A = APP_ID; // 'cli_topic_lease_disp'
  const BOT_B = 'cli_topic_lease_peer_b';
  const BOT_B_OPEN_ID = OTHER_BOT_OPEN_ID;
  const COORD_BOT = 'cli_topic_lease_coord';

  function registerPeerBot(appId: string, openId: string, regularGroupMentionMode: 'always' | 'topic'): void {
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER_OPEN_ID],
      chatGrants: { [CHAT_ID]: [ALLOWED_USER] },
      regularGroupMentionMode,
      soloGroupMentionBypass: false,
    });
    setBotOpenId(appId, openId);
    attachFakeLarkClient(appId);
  }

  function makeRootAwareHandoffDeps(
    getSessionsForObserver: (observerAppId: string) => SubtopicSessionSnapshot[],
  ): (observerAppId: string) => ResolveSubtopicHandoffDeps {
    return (observerAppId: string) => ({
      dataDir: dir,
      getLiveThreadSessionsAtRoot: (rootId, chatId) =>
        getSessionsForObserver(observerAppId).filter(s => s.rootMessageId === rootId && s.chatId === chatId),
      findActiveSessionsByRoot: () => [],
      doesBotAnswerTopicWithoutMention: (targetAppId, chatId, _obs, rootId) => {
        if (rootId && isTopicLeaseActive(targetAppId, chatId, rootId)) return true;
        return resolveGroupMentionMode(targetAppId, chatId) !== 'always';
      },
    });
  }

  it('arbitrates A=(always+lease) vs B=(topic) at the same managed root so only A delivers, then restores B after revoke/expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const baseTime = 1_760_000_000_000;
    vi.setSystemTime(baseTime);
    leaseStore = initTopicLeaseStoreForDaemon({ dataDir: dir, sweepIntervalMs: 24 * 60 * 60 * 1000 })!;

    registerPeerBot(BOT_B, BOT_B_OPEN_ID, 'topic');

    // Non-project group imported subtopic owned by both A (imported) and B (same root).
    const sessions: SubtopicSessionSnapshot[] = [
      {
        sessionId: 'sess-a-imported',
        larkAppId: BOT_A,
        chatId: CHAT_ID,
        scope: 'thread',
        rootMessageId: LEASED_ROOT,
        status: 'active',
        projectImportSource: 'relay',
      },
      {
        sessionId: 'sess-b-topic',
        larkAppId: BOT_B,
        chatId: CHAT_ID,
        scope: 'thread',
        rootMessageId: LEASED_ROOT,
        status: 'active',
      },
    ];
    const depsFor = makeRootAwareHandoffDeps(() => sessions);

    const handlersA = {
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async () => {}),
      isSessionOwner: vi.fn((anchor: string, appId: string) => appId === BOT_A && anchor === LEASED_ROOT),
      resolveSubtopicMentionlessHandoff: (r: string, c: string, a: string) =>
        resolveManagedSubtopicMentionlessHandoff(depsFor(a), r, c, a),
    };
    const handlersB = {
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async () => {}),
      isSessionOwner: vi.fn((anchor: string, appId: string) => appId === BOT_B && anchor === LEASED_ROOT),
      resolveSubtopicMentionlessHandoff: (r: string, c: string, a: string) =>
        resolveManagedSubtopicMentionlessHandoff(depsFor(a), r, c, a),
    };

    const dispatchA = startBotDispatcher(BOT_A, handlersA);
    const dispatchB = startBotDispatcher(BOT_B, handlersB);

    // Grant A an active single-topic lease at LEASED_ROOT.
    leaseStore.grant({
      appId: BOT_A,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 60_000,
      createdBy: OWNER_OPEN_ID,
      now: baseTime,
    });
    expect(findLiveMentionlessSubtopicOwner(depsFor(BOT_B), LEASED_ROOT, CHAT_ID, BOT_B)).toBe(BOT_A);

    // Single unmentioned reply sent to BOTH dispatchers: only A answers (total deliveries === 1).
    const ev1 = makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_managed' });
    await dispatch(ev1, dispatchA);
    await dispatch(ev1, dispatchB);
    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(0);

    // After A's lease expires lazily, A stops answering and B (topic) resumes normal delivery.
    vi.setSystemTime(baseTime + 60_000);
    expect(findLiveMentionlessSubtopicOwner(depsFor(BOT_B), LEASED_ROOT, CHAT_ID, BOT_B)).toBeUndefined();
    const ev2 = makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_managed' });
    await dispatch(ev2, dispatchA);
    await dispatch(ev2, dispatchB);
    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(1);

    // Re-grant A and verify revoke immediately hands back to B.
    leaseStore.grant({
      appId: BOT_A,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 60_000,
      createdBy: OWNER_OPEN_ID,
      now: baseTime + 60_000,
    });
    const ev3 = makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_managed' });
    await dispatch(ev3, dispatchA);
    await dispatch(ev3, dispatchB);
    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(2);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(1);

    leaseStore.revoke(BOT_A, CHAT_ID, LEASED_ROOT, baseTime + 61_000);
    const ev4 = makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_managed' });
    await dispatch(ev4, dispatchA);
    await dispatch(ev4, dispatchB);
    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(2);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(2);
  });

  it('arbitrates two (always+lease) bots at the same managed root to a single winner even with reversed local-vs-disk session order', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const baseTime = 1_760_000_000_000;
    vi.setSystemTime(baseTime);
    leaseStore = initTopicLeaseStoreForDaemon({ dataDir: dir, sweepIntervalMs: 24 * 60 * 60 * 1000 })!;

    registerPeerBot(BOT_B, BOT_B_OPEN_ID, 'always');
    await writeGroupCollaborationMode(dir, {
      chatId: CHAT_ID,
      mode: 'project',
      coordinatorAppId: COORD_BOT,
    });
    writeFileSync(join(dir, ORCHESTRATE_DISPATCH_STORE_FILE), JSON.stringify({
      [LEASED_ROOT]: {
        orchChatId: CHAT_ID,
        targetChatId: CHAT_ID,
        orchAppId: COORD_BOT,
        title: 'Dual-leased managed subtopic',
      },
    }));

    const sessA: SubtopicSessionSnapshot = {
      sessionId: 'sess-a-worker',
      larkAppId: BOT_A,
      chatId: CHAT_ID,
      scope: 'thread',
      rootMessageId: LEASED_ROOT,
      status: 'active',
    };
    const sessB: SubtopicSessionSnapshot = {
      sessionId: 'sess-b-worker',
      larkAppId: BOT_B,
      chatId: CHAT_ID,
      scope: 'thread',
      rootMessageId: LEASED_ROOT,
      status: 'active',
    };

    // Simulate separate daemon processes where each process sees its own live session first
    // and the peer's session second; deterministic arbitration must pick the exact same winner.
    const depsFor = makeRootAwareHandoffDeps(observer => (observer === BOT_A ? [sessA, sessB] : [sessB, sessA]));

    const handlersA = {
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async () => {}),
      isSessionOwner: vi.fn((anchor: string, appId: string) => appId === BOT_A && anchor === LEASED_ROOT),
      resolveSubtopicMentionlessHandoff: (r: string, c: string, a: string) =>
        resolveManagedSubtopicMentionlessHandoff(depsFor(a), r, c, a),
    };
    const handlersB = {
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async () => {}),
      isSessionOwner: vi.fn((anchor: string, appId: string) => appId === BOT_B && anchor === LEASED_ROOT),
      resolveSubtopicMentionlessHandoff: (r: string, c: string, a: string) =>
        resolveManagedSubtopicMentionlessHandoff(depsFor(a), r, c, a),
    };

    const dispatchA = startBotDispatcher(BOT_A, handlersA);
    const dispatchB = startBotDispatcher(BOT_B, handlersB);

    // Grant BOTH A and B active leases at the exact same (CHAT_ID, LEASED_ROOT).
    leaseStore.grant({
      appId: BOT_A,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 60_000,
      createdBy: OWNER_OPEN_ID,
      now: baseTime,
    });
    leaseStore.grant({
      appId: BOT_B,
      chatId: CHAT_ID,
      rootId: LEASED_ROOT,
      durationMs: 120_000,
      createdBy: OWNER_OPEN_ID,
      now: baseTime,
    });

    // Exactly ONE bot delivers (BOT_A < BOT_B lexicographically); BOT_B yields.
    const ev1 = makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_dual' });
    await dispatch(ev1, dispatchA);
    await dispatch(ev1, dispatchB);
    expect(handlersA.handleThreadReply.mock.calls.length + handlersB.handleThreadReply.mock.calls.length).toBe(1);
    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(0);

    // Once A's lease expires (t = +60s) while B's lease is still active (expires at +120s),
    // B automatically becomes the sole responder.
    vi.setSystemTime(baseTime + 60_000);
    const ev2 = makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_dual' });
    await dispatch(ev2, dispatchA);
    await dispatch(ev2, dispatchB);
    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(1);

    // Once B's lease is revoked, both revert to default 'always' (0 additional deliveries).
    leaseStore.revoke(BOT_B, CHAT_ID, LEASED_ROOT, baseTime + 61_000);
    const ev3 = makeGroupMessage({ rootId: LEASED_ROOT, threadId: 'omt_dual' });
    await dispatch(ev3, dispatchA);
    await dispatch(ev3, dispatchB);
    expect(handlersA.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handlersB.handleThreadReply).toHaveBeenCalledTimes(1);
  });
});
