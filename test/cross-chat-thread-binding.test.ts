import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

let tempDir: string;
let capturedHandlers: Record<string, (data: any) => Promise<void>> = {};

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    constructor(public opts: Record<string, unknown>) {}
  }
  class MockEventDispatcher {
    register(handlers: Record<string, (data: any) => Promise<void>>) {
      capturedHandlers = handlers;
      return this;
    }
  }
  class MockWSClient {
    close = vi.fn();
    start = vi.fn(async () => {});
    getConnectionStatus = vi.fn(() => ({ state: 'connected', reconnectAttempts: 0 }));
  }
  return {
    Client: FakeClient,
    EventDispatcher: MockEventDispatcher,
    WSClient: MockWSClient,
    LoggerLevel: { info: 2 },
  };
});

vi.mock('../src/im/lark/transport/resilient-ws-client.js', () => ({
  createResilientWsClient: () => ({
    close: vi.fn(),
    start: vi.fn(async () => {}),
    getConnectionStatus: vi.fn(() => ({ state: 'connected', reconnectAttempts: 0 })),
  }),
}));

const mockReplyMessage = vi.fn(async () => 'om_grant_card');
const mockSendMessage = vi.fn(async () => 'om_sent');
const mockSendUserMessage = vi.fn(async () => 'om_dm');
const mockGetChatMode = vi.fn(async () => 'group' as 'group' | 'topic' | 'p2p');

vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    getChatMode: (...args: any[]) => mockGetChatMode(...args),
    getCachedChatMode: () => 'group' as const,
    getChatModeStrict: async () => 'group' as const,
    getCachedChatModeStrict: () => 'group' as const,
    getChatInfo: async () => ({ userCount: 5, botCount: 2 }),
    replyMessage: (...args: any[]) => mockReplyMessage(...args),
    sendMessage: (...args: any[]) => mockSendMessage(...args),
    sendUserMessage: (...args: any[]) => mockSendUserMessage(...args),
    listChatMemberOpenIds: async () => [],
    getUserProfile: async () => null,
    resolveUnionIdFromOpenId: async () => null,
    resolveUnionIdFromOpenIdStrict: async () => ({ status: 'unavailable' as const }),
  };
});

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      session: {
        ...actual.config.session,
        get dataDir() {
          return tempDir;
        },
      },
    },
  };
});

import { registerBot, getBot } from '../src/bot-registry.js';
import {
  crossChatFollowCandidateRoots,
  resolveCrossChatFollowedThread,
  __clearCrossChatFollowBindingCacheForTest,
  type CrossChatCandidateSession,
} from '../src/services/cross-chat-thread-binding.js';
import { larkThreadReply, larkTopicReply, type LarkTopicReply } from '../src/im/lark/thread-placement.js';
import { crossChatFollowThreadPath } from '../src/services/cross-chat-follow-thread-store.js';
import { recordBridgeReplyMarker } from '../src/services/bridge-reply-marker.js';
import { cleanupSessionBridgeSendMarkersNow } from '../src/services/session-store.js';
import { buildInboundMessageLocation, renderCrossChatReplyHint, renderInboundMessageLocation, crossChatOriginForSend, crossChatSenderForSend } from '../src/core/reply-message.js';
import {
  beginReplyTargetTurn,
  pickTurnReplyRequester,
  pickTurnReplyTarget,
  registryEntryProvesHumanSender,
  registryTurnMayAuthenticateHuman,
} from '../src/core/reply-target.js';
import { currentGatewayCallerOpenId } from '../src/core/gateway-turn-caller.js';
import { parseSendInvocation } from '../src/cli/send-invocation.js';
import {
  startLarkEventDispatcher,
  markForwardFollowupsSessionsReady,
  __resetEventClaimsForTest,
  type EventHandlers,
} from '../src/im/lark/event-dispatcher.js';
import { __resetAnchorQueues } from '../src/utils/anchor-serializer.js';
import { _resetForTest as _resetGrantPending } from '../src/im/lark/grant-pending.js';

const APP_ID = 'cli_cross_chat_app';
const BOT_OPEN_ID = 'ou_bot_self';
const OWNER_OPEN_ID = 'ou_owner_a';
const GROUP_A = 'oc_group_a_task';
const GROUP_B = 'oc_group_b_release';
const SENT_ROOT_IN_B = 'om_sent_to_group_b';

function writeTurnSends(sessionId: string, entries: Array<Record<string, unknown>>): void {
  const dir = join(tempDir, 'turn-sends');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${sessionId}.jsonl`),
    entries.map(e => JSON.stringify(e)).join('\n') + '\n',
    'utf-8',
  );
}

function writeHostBindings(sessionId: string, entries: Array<Record<string, unknown>>): void {
  const filePath = crossChatFollowThreadPath(tempDir, sessionId);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, entries.map(e => JSON.stringify({ sessionId, ...e })).join('\n') + '\n', 'utf-8');
}

describe('cross-chat followed thread binding', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-cross-chat-thread-'));
    __clearCrossChatFollowBindingCacheForTest();
    capturedHandlers = {};
    __resetAnchorQueues();
    __resetEventClaimsForTest();
    _resetGrantPending();
    mockReplyMessage.mockClear();
    mockSendMessage.mockClear();
    mockSendUserMessage.mockClear();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('matches top-level and --into detoured sends from host-only bindings and honors --no-follow-thread', () => {
    const sessions: CrossChatCandidateSession[] = [
      {
        sessionId: 'sess-a',
        larkAppId: APP_ID,
        chatId: GROUP_A,
        rootMessageId: GROUP_A,
        scope: 'chat',
        status: 'active',
      },
    ];

    recordBridgeReplyMarker({
      dataDir: tempDir,
      sessionId: 'sess-a',
      sentAtMs: 1000,
      messageId: SENT_ROOT_IN_B,
      deliveryKind: 'detoured_send',
      content: '发车通知',
      targetChatId: GROUP_B,
      crossChatFollowThread: 'at',
      turnId: 'om_origin_human_turn',
    });

    const matchTopLevel = resolveCrossChatFollowedThread({
      dataDir: tempDir,
      larkAppId: APP_ID,
      chatId: GROUP_B,
      candidateRootIds: [SENT_ROOT_IN_B],
      sessions,
    });
    expect(matchTopLevel).toEqual({
      sourceSessionId: 'sess-a',
      sourceTurnId: 'om_origin_human_turn',
      sourceReceiptMessageId: SENT_ROOT_IN_B,
      sourceChatId: GROUP_A,
      scope: 'chat',
      anchor: GROUP_A,
      followedChatId: GROUP_B,
      followedRootMessageId: SENT_ROOT_IN_B,
    });

    // Follow-up sent via `--chat-id GROUP_B --into om_other_thread`
    recordBridgeReplyMarker({
      dataDir: tempDir,
      sessionId: 'sess-a',
      sentAtMs: 2000,
      messageId: 'om_followup_reply',
      deliveryKind: 'detoured_send',
      content: '话题内跟进',
      targetChatId: GROUP_B,
      targetRootMessageId: 'om_other_thread',
      crossChatFollowThread: 'at',
    });

    const matchInto = resolveCrossChatFollowedThread({
      dataDir: tempDir,
      larkAppId: APP_ID,
      chatId: GROUP_B,
      candidateRootIds: ['om_other_thread'],
      sessions,
    });
    expect(matchInto?.followedRootMessageId).toBe('om_other_thread');
    expect(matchInto?.sourceSessionId).toBe('sess-a');

    // Opt-out via --no-follow-thread (`crossChatFollowThread: 'off'`)
    recordBridgeReplyMarker({
      dataDir: tempDir,
      sessionId: 'sess-a',
      sentAtMs: 3000,
      messageId: 'om_opted_out',
      deliveryKind: 'detoured_send',
      content: '纯广播不跟帖',
      targetChatId: GROUP_B,
      crossChatFollowThread: 'off',
    });
    expect(
      resolveCrossChatFollowedThread({
        dataDir: tempDir,
        larkAppId: APP_ID,
        chatId: GROUP_B,
        candidateRootIds: ['om_opted_out'],
        sessions,
      }),
    ).toBeNull();
  });

  it('ignores forged follow markers in the CLI-writable turn-sends journal', () => {
    writeTurnSends('sess-a', [{
      sentAtMs: 1000, sessionId: 'sess-a', messageId: 'om_never_sent', deliveryKind: 'detoured_send',
      targetChatId: GROUP_B, crossChatFollowThread: 'at',
    }]);
    expect(resolveCrossChatFollowedThread({
      dataDir: tempDir, larkAppId: APP_ID, chatId: GROUP_B, candidateRootIds: ['om_never_sent'],
      sessions: [{
        sessionId: 'sess-a', larkAppId: APP_ID, chatId: GROUP_A, rootMessageId: GROUP_A,
        scope: 'chat', status: 'active',
      }],
    })).toBeNull();
  });

  it('cleans the host binding with the bridge marker lifecycle', () => {
    recordBridgeReplyMarker({
      dataDir: tempDir, sessionId: 'sess-a', sentAtMs: 1000, messageId: SENT_ROOT_IN_B,
      deliveryKind: 'detoured_send', content: 'secret preview', targetChatId: GROUP_B, crossChatFollowThread: 'at',
    });
    const bindingPath = crossChatFollowThreadPath(tempDir, 'sess-a');
    expect(existsSync(join(tempDir, 'turn-sends', 'sess-a.jsonl'))).toBe(true);
    expect(existsSync(bindingPath)).toBe(true);
    expect(readFileSync(bindingPath, 'utf-8')).not.toContain('secret preview');
    const resolution = {
      dataDir: tempDir, larkAppId: APP_ID, chatId: GROUP_B, candidateRootIds: [SENT_ROOT_IN_B],
      sessions: [{
        sessionId: 'sess-a', larkAppId: APP_ID, chatId: GROUP_A, rootMessageId: GROUP_A,
        scope: 'chat' as const, status: 'active' as const,
      }],
    };
    expect(resolveCrossChatFollowedThread(resolution)).not.toBeNull();
    cleanupSessionBridgeSendMarkersNow('sess-a');
    expect(existsSync(join(tempDir, 'turn-sends', 'sess-a.jsonl'))).toBe(false);
    expect(existsSync(bindingPath)).toBe(false);
    expect(resolveCrossChatFollowedThread(resolution)).toBeNull();
  });

  it('yields to a local thread session in the target chat and ignores closed/queued sessions', () => {
    writeHostBindings('sess-a', [
      {
        sentAtMs: 1000,
        messageId: SENT_ROOT_IN_B,
        deliveryKind: 'detoured_send',
        targetChatId: GROUP_B,
      },
    ]);

    // When Group B already has its own thread-scope session at SENT_ROOT_IN_B, local wins
    expect(
      resolveCrossChatFollowedThread({
        dataDir: tempDir,
        larkAppId: APP_ID,
        chatId: GROUP_B,
        candidateRootIds: [SENT_ROOT_IN_B],
        sessions: [
          {
            sessionId: 'sess-a',
            larkAppId: APP_ID,
            chatId: GROUP_A,
            rootMessageId: GROUP_A,
            scope: 'chat',
            status: 'active',
          },
          {
            sessionId: 'sess-local-b',
            larkAppId: APP_ID,
            chatId: GROUP_B,
            rootMessageId: SENT_ROOT_IN_B,
            scope: 'thread',
            status: 'active',
          },
        ],
      }),
    ).toBeNull();

    // Closed or queued origin session does not match
    expect(
      resolveCrossChatFollowedThread({
        dataDir: tempDir,
        larkAppId: APP_ID,
        chatId: GROUP_B,
        candidateRootIds: [SENT_ROOT_IN_B],
        sessions: [
          {
            sessionId: 'sess-a',
            larkAppId: APP_ID,
            chatId: GROUP_A,
            rootMessageId: GROUP_A,
            scope: 'chat',
            status: 'closed',
          },
        ],
      }),
    ).toBeNull();
  });

  it('renders cross-chat message_location and reply hint while keeping Group A as default reply target', () => {
    const crossChatOrigin = {
      sourceChatId: GROUP_A,
      followedChatId: GROUP_B,
      followedRootMessageId: SENT_ROOT_IN_B,
    };
    const loc = renderInboundMessageLocation({
      messageId: 'om_reply_in_b',
      rootMessageId: SENT_ROOT_IN_B,
      crossChatOrigin,
    });
    expect(loc).toContain(
      `<message_location message_id="om_reply_in_b" placement="thread" chat_id="${GROUP_B}" root_message_id="${SENT_ROOT_IN_B}" default_reply_chat_id="${GROUP_A}" />`,
    );

    const hint = renderCrossChatReplyHint(crossChatOrigin);
    expect(hint).toContain(`default_reply_chat_id="${GROUP_A}"`);
    expect(hint).toContain(`botmux send --chat-id ${GROUP_B} --into ${SENT_ROOT_IN_B}`);

    // beginReplyTargetTurn must not leak Group B's message id as Group A's quoteTargetId,
    // and must not grant human principal authentication to the cross-chat sender.
    const ds: any = {
      scope: 'chat',
      chatId: GROUP_A,
      session: {
        sessionId: 'sess-a',
        chatId: GROUP_A,
        rootMessageId: GROUP_A,
        scope: 'chat',
        quoteTargetId: 'om_prev_in_a',
      },
    };
    beginReplyTargetTurn(ds, undefined, 'om_reply_in_b', '2026-11-17T12:00:00.000Z', {
      senderOpenId: 'ou_reviewer_b',
      participants: [{ openId: 'ou_reviewer_b', isBot: false }],
      inThread: true,
      sourceMessageId: 'om_reply_in_b',
      crossChatOrigin,
    });
    expect(ds.session.turnReplyContexts['om_reply_in_b'].quoteTargetId).toBeUndefined();
    expect(ds.session.turnReplyContexts['om_reply_in_b'].crossChatOrigin).toEqual(crossChatOrigin);
    expect(ds.session.turnReplyContexts['om_reply_in_b'].replyTargetSenderOpenId).toBe('ou_reviewer_b');
    expect(ds.session.turnReplyContexts['om_reply_in_b']).toMatchObject({
      requesterOpenId: 'ou_reviewer_b', requesterIsBot: false, sourceMessageId: 'om_reply_in_b',
    });
    const picked = pickTurnReplyTarget(ds.session, 'om_reply_in_b');
    expect(picked?.senderOpenId).toBe('ou_reviewer_b');
    expect(registryTurnMayAuthenticateHuman(ds.session, 'om_reply_in_b')).toBe(false);
    expect(registryEntryProvesHumanSender(picked)).toBe(false);
    expect(currentGatewayCallerOpenId(ds, 'om_reply_in_b')).toBeUndefined();
  });

  it('uses durable cross-chat origin and origin-chat sender even after reply indexes are pruned', () => {
    const crossChatOrigin = {
      sourceChatId: GROUP_A, followedChatId: GROUP_B, followedRootMessageId: SENT_ROOT_IN_B,
    };
    expect(crossChatOriginForSend({ frozenTurnDispatch: { crossChatOrigin } })).toBe(crossChatOrigin);
    expect(crossChatSenderForSend({
      crossChatOrigin, sendingToOriginSessionChat: true,
      frozenTurnSender: 'ou_stranger_b', perTurnSender: 'ou_stranger_b', originOwner: 'ou_owner_a',
    })).toBe('ou_owner_a');
    expect(crossChatSenderForSend({
      crossChatOrigin, sendingToOriginSessionChat: true,
      frozenTurnSender: 'ou_stranger_b', perTurnSender: 'ou_stranger_b', originQuoteSender: 'ou_quote_a',
    })).toBe('ou_quote_a');
    expect(crossChatSenderForSend({
      crossChatOrigin, sendingToOriginSessionChat: false,
      frozenTurnSender: 'ou_stranger_b', perTurnSender: 'ou_stranger_b', originOwner: 'ou_owner_a',
    })).toBe('ou_stranger_b');
    expect(crossChatSenderForSend({
      sendingToOriginSessionChat: true, frozenTurnSender: 'ou_local',
    })).toBe('ou_local');
  });

  it('keeps registry and gateway authentication closed when a pinned reply target outlives the context map', () => {
    const crossChatOrigin = {
      sourceChatId: GROUP_A,
      followedChatId: GROUP_B,
      followedRootMessageId: SENT_ROOT_IN_B,
    };
    const ds: any = {
      larkAppId: APP_ID,
      scope: 'chat',
      chatId: GROUP_A,
      session: {
        sessionId: 'sess-a', chatId: GROUP_A, rootMessageId: GROUP_A, scope: 'chat',
        cronTaskReplyAnchors: { task: { turnId: 'om_reply_in_b', createdAtMs: 0 } },
      },
    };
    beginReplyTargetTurn(ds, undefined, 'om_reply_in_b', '2026-11-17T12:00:00.000Z', {
      senderOpenId: 'ou_stranger_b',
      participants: [{ openId: 'ou_stranger_b', isBot: false }],
      crossChatOrigin,
    });
    for (let i = 0; i < 1000 && ds.session.turnReplyContexts.om_reply_in_b; i++) {
      beginReplyTargetTurn(ds, undefined, `om_later_${i}`,
        new Date(Date.parse('2026-11-17T12:00:00.000Z') + (i + 1) * 1000).toISOString());
    }
    expect(ds.session.turnReplyContexts.om_reply_in_b).toBeUndefined();
    expect(pickTurnReplyTarget(ds.session, 'om_reply_in_b')?.crossChatOrigin).toEqual(crossChatOrigin);
    expect(registryTurnMayAuthenticateHuman(ds.session, 'om_reply_in_b')).toBe(false);
    expect(currentGatewayCallerOpenId(ds, 'om_reply_in_b')).toBeUndefined();
  });

  it('keeps registry and recovery fallbacks closed when the short reply index is pruned first', () => {
    const ds: any = {
      larkAppId: APP_ID, scope: 'chat', chatId: GROUP_A,
      session: { sessionId: 'sess-a', chatId: GROUP_A, rootMessageId: GROUP_A, scope: 'chat' },
    };
    beginReplyTargetTurn(ds, undefined, 'om_reply_in_b', '2026-11-17T12:00:00.000Z', {
      senderOpenId: 'ou_stranger_b', participants: [{ openId: 'ou_stranger_b', isBot: false }],
      crossChatOrigin: {
        sourceChatId: GROUP_A, followedChatId: GROUP_B, followedRootMessageId: SENT_ROOT_IN_B,
      },
    });
    for (let i = 0; i < 40; i++) {
      beginReplyTargetTurn(ds, undefined, `om_later_${i}`, `2026-11-17T12:01:${String(i).padStart(2, '0')}.000Z`);
    }
    expect(ds.session.replyTargets.om_reply_in_b).toBeUndefined();
    expect(ds.session.turnReplyContexts.om_reply_in_b.crossChatOrigin).toBeDefined();
    expect(pickTurnReplyRequester(ds.session, 'om_reply_in_b')).toEqual({ openId: 'ou_stranger_b', isBot: false });
    // A restored pre-upgrade row can still prove the sender from the frozen
    // cross-chat fields once the short index is gone.
    delete ds.session.turnReplyContexts.om_reply_in_b.requesterOpenId;
    delete ds.session.turnReplyContexts.om_reply_in_b.requesterIsBot;
    ds.session.turnReplyContexts.om_reply_in_b.sourceMessageId = 'om_reply_in_b';
    expect(pickTurnReplyRequester(ds.session, 'om_reply_in_b')).toEqual({ openId: 'ou_stranger_b', isBot: false });
    expect(registryTurnMayAuthenticateHuman(ds.session, 'om_reply_in_b')).toBe(false);
    ds.session.failedTurnRecovery = {
      turnId: 'om_reply_in_b',
      caller: { requestLarkAppId: APP_ID, requestUserOpenId: 'ou_stranger_b', senderType: 'user' },
    };
    expect(currentGatewayCallerOpenId(ds, 'om_reply_in_b')).toBeUndefined();
  });

  it('parses --follow-thread-at and --no-follow-thread in send invocation', () => {
    const inv1 = parseSendInvocation(['--chat-id', GROUP_B, '--follow-thread-at', '--no-mention', 'hello']);
    expect(inv1.arityErrors).toEqual([]);
    expect(Object.hasOwn(inv1.flags, '--follow-thread-at')).toBe(true);

    const inv2 = parseSendInvocation(['--chat-id', GROUP_B, '--no-follow-thread', '--no-mention', 'hello']);
    expect(inv2.arityErrors).toEqual([]);
    expect(Object.hasOwn(inv2.flags, '--no-follow-thread')).toBe(true);
  });

  it('exempts foreign bots and non-allowlisted humans in Group B followed thread from talk gate and routes to Group A session', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER_OPEN_ID],
      blockedUsers: ['ou_blocked_user'],
      commandTriggers: { enabled: true, commands: [{ cmd: '/solve', prompt: '执行模板 {args}' }] },
    });
    const bot = getBot(APP_ID);
    bot.botOpenId = BOT_OPEN_ID;
    bot.botName = 'zzh-美国豆包';
    bot.resolvedAllowedUsers = [OWNER_OPEN_ID];
    bot.resolvedBlockedUsers = ['ou_blocked_user'];

    writeHostBindings('sess-a', [
      {
        sentAtMs: 1000,
        messageId: SENT_ROOT_IN_B,
        deliveryKind: 'detoured_send',
        targetChatId: GROUP_B,
        crossChatFollowThread: 'at',
      },
    ]);

    const handleThreadReply = vi.fn(async (_data: any, ctx: any) => {
      ctx.ingressAdmission = { admitted: true };
    });
    const handleNewTopic = vi.fn(async () => {});
    const handlers: EventHandlers = {
      handleNewTopic,
      handleThreadReply,
      handleCardAction: vi.fn(async () => ({})),
      isSessionOwner: vi.fn((anchor: string) => anchor === GROUP_A),
      hasAnySessionAtAnchor: vi.fn(() => false),
      resolveCrossChatFollowedThread: vi.fn((threadReply: LarkTopicReply, chatId: string) =>
        resolveCrossChatFollowedThread({
          dataDir: tempDir,
          larkAppId: APP_ID,
          chatId,
          candidateRootIds: crossChatFollowCandidateRoots(threadReply),
          sessions: [
            {
              sessionId: 'sess-a',
              larkAppId: APP_ID,
              chatId: GROUP_A,
              rootMessageId: GROUP_A,
              scope: 'chat',
              status: 'active',
            },
          ],
        }),
      ),
    };

    startLarkEventDispatcher(APP_ID, 'secret', handlers);
    markForwardFollowupsSessionsReady(APP_ID);
    const onMessage = capturedHandlers['im.message.receive_v1'];
    expect(onMessage).toBeTypeOf('function');

    // 1. Foreign bot in Group B replies in thread of SENT_ROOT_IN_B and @mentions this bot
    await onMessage({
      sender: {
        sender_id: { open_id: 'ou_foreign_bot_b', union_id: 'on_foreign_bot_b' },
        sender_type: 'app',
      },
      message: {
        message_id: 'om_bot_reply_1',
        root_id: SENT_ROOT_IN_B,
        parent_id: SENT_ROOT_IN_B,
        thread_id: 'omt_thread_b',
        chat_id: GROUP_B,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 流水线检查通过，可以发车' }),
        mentions: [{ key: '@_user_1', name: 'zzh-美国豆包', id: { open_id: BOT_OPEN_ID } }],
      },
    });
    await new Promise(r => setTimeout(r, 10));

    expect(handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handleThreadReply.mock.calls[0]![1]).toMatchObject({
      chatId: GROUP_A,
      scope: 'chat',
      anchor: GROUP_A,
      larkAppId: APP_ID,
      crossChatThreadFollowUp: {
        sourceSessionId: 'sess-a',
        sourceChatId: GROUP_A,
        followedChatId: GROUP_B,
        followedRootMessageId: SENT_ROOT_IN_B,
      },
    });
    expect(mockReplyMessage).not.toHaveBeenCalled();

    // 2. Non-allowlisted human in Group B replies in thread of SENT_ROOT_IN_B and @mentions this bot
    handleThreadReply.mockClear();
    await onMessage({
      sender: {
        sender_id: { open_id: 'ou_stranger_human_b', union_id: 'on_stranger_human_b' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_human_reply_2',
        root_id: SENT_ROOT_IN_B,
        parent_id: SENT_ROOT_IN_B,
        thread_id: 'omt_thread_b',
        chat_id: GROUP_B,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 请补一下回归测试链接' }),
        mentions: [{ key: '@_user_1', name: 'zzh-美国豆包', id: { open_id: BOT_OPEN_ID } }],
      },
    });
    await new Promise(r => setTimeout(r, 10));

    expect(handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handleThreadReply.mock.calls[0]![1]).toMatchObject({
      chatId: GROUP_A,
      scope: 'chat',
      anchor: GROUP_A,
      larkAppId: APP_ID,
      crossChatThreadFollowUp: {
        sourceSessionId: 'sess-a',
        sourceChatId: GROUP_A,
        followedChatId: GROUP_B,
        followedRootMessageId: SENT_ROOT_IN_B,
      },
    });
    // Must NOT pop a grant request card in Group B!
    expect(mockReplyMessage).not.toHaveBeenCalled();
    expect(mockSendUserMessage).not.toHaveBeenCalled();

    // 3. Un-@-mentioned reply in the same Group B thread is ignored (follow-thread-at requires @)
    handleThreadReply.mockClear();
    await onMessage({
      sender: {
        sender_id: { open_id: 'ou_stranger_human_b', union_id: 'on_stranger_human_b' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_human_unmentioned_3',
        root_id: SENT_ROOT_IN_B,
        parent_id: SENT_ROOT_IN_B,
        thread_id: 'omt_thread_b',
        chat_id: GROUP_B,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '大家看下这个改动' }),
        mentions: [],
      },
    });
    expect(handleThreadReply).not.toHaveBeenCalled();
    expect(handleNewTopic).not.toHaveBeenCalled();

    // 4. Explicitly blocked user is still rejected even when @mentioning in the followed thread
    handleThreadReply.mockClear();
    await onMessage({
      sender: {
        sender_id: { open_id: 'ou_blocked_user', union_id: 'on_blocked_user' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_blocked_reply_4',
        root_id: SENT_ROOT_IN_B,
        parent_id: SENT_ROOT_IN_B,
        thread_id: 'omt_thread_b',
        chat_id: GROUP_B,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 试图触发' }),
        mentions: [{ key: '@_user_1', name: 'zzh-美国豆包', id: { open_id: BOT_OPEN_ID } }],
      },
    });
    expect(handleThreadReply).not.toHaveBeenCalled();
    expect(handleNewTopic).not.toHaveBeenCalled();

    // 5. Non-allowlisted human sending a slash-prefixed message in Group B's followed thread
    // routes to Group A without popping a grant card in Group B
    handleThreadReply.mockClear();
    await onMessage({
      sender: {
        sender_id: { open_id: 'ou_stranger_human_b', union_id: 'on_stranger_human_b' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_human_slash_5',
        root_id: SENT_ROOT_IN_B,
        parent_id: SENT_ROOT_IN_B,
        thread_id: 'omt_thread_b',
        chat_id: GROUP_B,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 /solve 看下进度' }),
        mentions: [{ key: '@_user_1', name: 'zzh-美国豆包', id: { open_id: BOT_OPEN_ID } }],
      },
    });
    await new Promise(r => setTimeout(r, 10));
    expect(handleThreadReply).toHaveBeenCalledTimes(1);
    expect(handleThreadReply.mock.calls[0]![1].commandTrigger).toBeUndefined();
    expect(handleThreadReply.mock.calls[0]![1].promptOverride).toBeUndefined();
    expect(handleThreadReply.mock.calls[0]![1].summaryCommand).toBeUndefined();
    expect(mockReplyMessage).not.toHaveBeenCalled();
    expect(mockSendUserMessage).not.toHaveBeenCalled();
  });

  // 真实事件形态：A 群会话用 --chat-id --top-level 跨群发到 B 群的顶层消息，B 群里有人
  // 在主时间线上引用它回复（root_id=parent_id=那条消息、没有 thread_id）。按飞书位置
  // 这是 B 群的一条顶层消息，必须留在 B 群自己的会话，不能被拉回 A 群会话。
  it('keeps a main-timeline quote reply to a cross-chat top-level send in the followed chat', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER_OPEN_ID, 'ou_sibling_worker_bot'],
    });
    const bot = getBot(APP_ID);
    bot.botOpenId = BOT_OPEN_ID;
    bot.botName = 'zzh-美国豆包';
    bot.resolvedAllowedUsers = [OWNER_OPEN_ID, 'ou_sibling_worker_bot'];

    writeHostBindings('sess-a', [
      {
        sentAtMs: 1000,
        messageId: SENT_ROOT_IN_B,
        deliveryKind: 'detoured_send',
        targetChatId: GROUP_B,
        crossChatFollowThread: 'at',
      },
    ]);
    const sessions: CrossChatCandidateSession[] = [{
      sessionId: 'sess-a', larkAppId: APP_ID, chatId: GROUP_A, rootMessageId: GROUP_A, scope: 'chat', status: 'active',
    }];
    const resolve = vi.fn((threadReply: LarkTopicReply, chatId: string) => resolveCrossChatFollowedThread({
      dataDir: tempDir, larkAppId: APP_ID, chatId, candidateRootIds: crossChatFollowCandidateRoots(threadReply), sessions,
    }));
    const handleThreadReply = vi.fn(async (_data: any, ctx: any) => {
      ctx.ingressAdmission = { admitted: true };
    });
    const handleNewTopic = vi.fn(async (_data: any, ctx: any) => {
      ctx.ingressAdmission = { admitted: true };
    });
    startLarkEventDispatcher(APP_ID, 'secret', {
      handleNewTopic,
      handleThreadReply,
      handleCardAction: vi.fn(async () => ({})),
      isSessionOwner: vi.fn(() => false),
      hasAnySessionAtAnchor: vi.fn(() => false),
      resolveCrossChatFollowedThread: resolve,
    } as EventHandlers);
    markForwardFollowupsSessionsReady(APP_ID);
    const onMessage = capturedHandlers['im.message.receive_v1'];
    const mentions = [{ key: '@_user_1', name: 'zzh-美国豆包', id: { open_id: BOT_OPEN_ID } }];
    const routed = () => [...handleThreadReply.mock.calls, ...handleNewTopic.mock.calls].map(call => call[1]);

    // Bot sender (the worker handing over a Review) quoting the send on B's main timeline.
    await onMessage({
      sender: { sender_id: { open_id: 'ou_sibling_worker_bot' }, sender_type: 'bot' },
      message: {
        message_id: 'om_bot_quote_on_timeline',
        root_id: SENT_ROOT_IN_B,
        parent_id: SENT_ROOT_IN_B,
        chat_id: GROUP_B,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 Review 交接' }),
        mentions,
      },
    });
    await new Promise(r => setTimeout(r, 10));
    expect(routed()).toHaveLength(1);
    expect(routed()[0]).toMatchObject({ scope: 'chat', anchor: GROUP_B, larkAppId: APP_ID });
    expect(routed()[0].chatId ?? GROUP_B).toBe(GROUP_B);
    expect(routed()[0].crossChatThreadFollowUp).toBeUndefined();

    // Human sender, same main-timeline quote shape.
    handleThreadReply.mockClear();
    handleNewTopic.mockClear();
    await onMessage({
      sender: { sender_id: { open_id: OWNER_OPEN_ID }, sender_type: 'user' },
      message: {
        message_id: 'om_human_quote_on_timeline',
        root_id: SENT_ROOT_IN_B,
        parent_id: SENT_ROOT_IN_B,
        chat_id: GROUP_B,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 看下这条' }),
        mentions,
      },
    });
    await new Promise(r => setTimeout(r, 10));
    expect(routed()).toHaveLength(1);
    expect(routed()[0]).toMatchObject({ scope: 'chat', anchor: GROUP_B, larkAppId: APP_ID });
    expect(routed()[0].chatId ?? GROUP_B).toBe(GROUP_B);
    expect(routed()[0].crossChatThreadFollowUp).toBeUndefined();

    // A reply inside the topic opened on that send still follows back to Group A.
    handleThreadReply.mockClear();
    handleNewTopic.mockClear();
    await onMessage({
      sender: { sender_id: { open_id: 'ou_sibling_worker_bot' }, sender_type: 'bot' },
      message: {
        message_id: 'om_bot_reply_in_topic',
        root_id: SENT_ROOT_IN_B,
        parent_id: SENT_ROOT_IN_B,
        thread_id: 'omt_thread_b',
        chat_id: GROUP_B,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 话题里的回复' }),
        mentions,
      },
    });
    await new Promise(r => setTimeout(r, 10));
    expect(routed()).toHaveLength(1);
    expect(routed()[0]).toMatchObject({
      chatId: GROUP_A,
      scope: 'chat',
      anchor: GROUP_A,
      crossChatThreadFollowUp: { sourceSessionId: 'sess-a', followedChatId: GROUP_B, followedRootMessageId: SENT_ROOT_IN_B },
    });
  });

  // 话题根撤回后的真实形态：A 群会话用 --into 跨群发到 B 群既有话题 R 的消息 M 还在，
  // R 已撤回。话题里对 M 的回复只带 thread_id 与 parent_id=M，没有 root_id。它仍是
  // 话题内的回复，必须凭存活的 M 回到 A 群会话。
  it('still follows a reply to a surviving cross-chat message after its topic root is withdrawn', async () => {
    const WITHDRAWN_ROOT = 'om_withdrawn_topic_root_b';
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER_OPEN_ID, 'ou_sibling_worker_bot'],
    });
    const bot = getBot(APP_ID);
    bot.botOpenId = BOT_OPEN_ID;
    bot.botName = 'zzh-美国豆包';
    bot.resolvedAllowedUsers = [OWNER_OPEN_ID, 'ou_sibling_worker_bot'];

    writeHostBindings('sess-a', [
      {
        sentAtMs: 1000,
        messageId: SENT_ROOT_IN_B,
        deliveryKind: 'detoured_send',
        targetChatId: GROUP_B,
        targetRootMessageId: WITHDRAWN_ROOT,
        crossChatFollowThread: 'at',
      },
    ]);
    const sessions: CrossChatCandidateSession[] = [{
      sessionId: 'sess-a', larkAppId: APP_ID, chatId: GROUP_A, rootMessageId: GROUP_A, scope: 'chat', status: 'active',
    }];
    const resolve = vi.fn((topicReply: LarkTopicReply, chatId: string) => resolveCrossChatFollowedThread({
      dataDir: tempDir, larkAppId: APP_ID, chatId, candidateRootIds: crossChatFollowCandidateRoots(topicReply), sessions,
    }));
    const handleThreadReply = vi.fn(async (_data: any, ctx: any) => {
      ctx.ingressAdmission = { admitted: true };
    });
    const handleNewTopic = vi.fn(async (_data: any, ctx: any) => {
      ctx.ingressAdmission = { admitted: true };
    });
    startLarkEventDispatcher(APP_ID, 'secret', {
      handleNewTopic,
      handleThreadReply,
      handleCardAction: vi.fn(async () => ({})),
      isSessionOwner: vi.fn(() => false),
      hasAnySessionAtAnchor: vi.fn(() => false),
      resolveCrossChatFollowedThread: resolve,
    } as EventHandlers);
    markForwardFollowupsSessionsReady(APP_ID);
    const onMessage = capturedHandlers['im.message.receive_v1'];
    const mentions = [{ key: '@_user_1', name: 'zzh-美国豆包', id: { open_id: BOT_OPEN_ID } }];
    const routed = () => [...handleThreadReply.mock.calls, ...handleNewTopic.mock.calls].map(call => call[1]);
    const followsBackToA = {
      chatId: GROUP_A,
      scope: 'chat',
      anchor: GROUP_A,
      crossChatThreadFollowUp: { sourceSessionId: 'sess-a', followedChatId: GROUP_B, followedRootMessageId: WITHDRAWN_ROOT },
    };

    for (const [senderId, senderType, messageId] of [
      ['ou_sibling_worker_bot', 'bot', 'om_bot_reply_after_root_withdrawn'],
      [OWNER_OPEN_ID, 'user', 'om_human_reply_after_root_withdrawn'],
    ] as const) {
      handleThreadReply.mockClear();
      handleNewTopic.mockClear();
      await onMessage({
        sender: { sender_id: { open_id: senderId }, sender_type: senderType },
        message: {
          message_id: messageId,
          parent_id: SENT_ROOT_IN_B,
          thread_id: 'omt_thread_b',
          chat_id: GROUP_B,
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 根撤回后的回复' }),
          mentions,
        },
      });
      await new Promise(r => setTimeout(r, 10));
      expect(routed()).toHaveLength(1);
      expect(routed()[0]).toMatchObject(followsBackToA);
    }
  });

  it('derives the injected location from the same thread placement as routing', () => {
    const crossChatOrigin = { sourceChatId: GROUP_A, followedChatId: GROUP_B, followedRootMessageId: SENT_ROOT_IN_B };
    // Cross-chat follow-up: a real topic reply in Group B.
    const inTopic = larkThreadReply({ root_id: SENT_ROOT_IN_B, parent_id: SENT_ROOT_IN_B, thread_id: 'omt_thread_b' });
    expect(renderInboundMessageLocation(buildInboundMessageLocation({
      messageId: 'om_reply_in_b', threadReply: inTopic, crossChatOrigin,
    }))).toContain(
      `<message_location message_id="om_reply_in_b" placement="thread" chat_id="${GROUP_B}" root_message_id="${SENT_ROOT_IN_B}" default_reply_chat_id="${GROUP_A}" />`,
    );

    // Main-timeline quote reply in a chat-scope session: not a topic message.
    const quote = { root_id: SENT_ROOT_IN_B, parent_id: SENT_ROOT_IN_B };
    expect(larkThreadReply(quote)).toBeUndefined();
    expect(renderInboundMessageLocation(buildInboundMessageLocation({
      messageId: 'om_quote_on_timeline', threadReply: larkThreadReply(quote),
    }))).toBe('<message_location message_id="om_quote_on_timeline" placement="chat" />');

    // Same quote reaching a thread-scope session: labelled with the session's own
    // topic root, never with the quoted message.
    expect(renderInboundMessageLocation(buildInboundMessageLocation({
      messageId: 'om_quote_on_timeline', threadReply: larkThreadReply(quote), sessionTopicRootId: 'om_session_topic_root',
    }))).toBe('<message_location message_id="om_quote_on_timeline" placement="thread" root_message_id="om_session_topic_root" />');

    // Reply after the topic root was withdrawn (thread_id + parent_id, no root_id):
    // still inside a topic, so it may follow; labelled with the followed root.
    const afterRootWithdrawn = { parent_id: SENT_ROOT_IN_B, thread_id: 'omt_thread_b' };
    expect(larkTopicReply(afterRootWithdrawn)).toEqual({ threadId: 'omt_thread_b', parentMessageId: SENT_ROOT_IN_B });
    expect(renderInboundMessageLocation(buildInboundMessageLocation({
      messageId: 'om_reply_after_root_withdrawn', threadReply: larkThreadReply(afterRootWithdrawn), opensTopic: true, crossChatOrigin,
    }))).toContain(
      `<message_location message_id="om_reply_after_root_withdrawn" placement="thread" chat_id="${GROUP_B}" root_message_id="${SENT_ROOT_IN_B}" default_reply_chat_id="${GROUP_A}" />`,
    );

    // Native topic root (thread_id without root_id) is itself the topic root.
    expect(larkThreadReply({ thread_id: 'omt_native' })).toBeUndefined();
    expect(larkTopicReply({ thread_id: 'omt_native' })).toBeUndefined();
    expect(larkTopicReply(quote)).toBeUndefined();
    expect(renderInboundMessageLocation(buildInboundMessageLocation({
      messageId: 'om_native_topic_root', opensTopic: true,
    }))).toBe('<message_location message_id="om_native_topic_root" placement="thread" root_message_id="om_native_topic_root" />');
  });

  it('resolves same-chat topic-group top-level sends with explicit --follow-thread-at back to the origin thread session', async () => {
    const SOURCE_ROOT_IN_A = 'om_source_topic_a';
    const NEW_TOP_LEVEL_IN_A = 'om_new_top_level_in_a';
    const originSession: CrossChatCandidateSession = {
      sessionId: 'sess-topic-a',
      larkAppId: APP_ID,
      chatId: GROUP_A,
      rootMessageId: SOURCE_ROOT_IN_A,
      scope: 'thread',
      status: 'active',
    };

    // Same-chat binding without explicit 'at' is ignored (fail-closed).
    writeHostBindings('sess-topic-a', [
      {
        sentAtMs: 900,
        messageId: NEW_TOP_LEVEL_IN_A,
        deliveryKind: 'detoured_send',
        targetChatId: GROUP_A,
      },
    ]);
    expect(resolveCrossChatFollowedThread({
      dataDir: tempDir,
      larkAppId: APP_ID,
      chatId: GROUP_A,
      candidateRootIds: [NEW_TOP_LEVEL_IN_A],
      sessions: [originSession],
    })).toBeNull();

    // Explicit 'at' binding from a thread-scope session in GROUP_A resolves back to SOURCE_ROOT_IN_A.
    recordBridgeReplyMarker({
      dataDir: tempDir,
      sessionId: 'sess-topic-a',
      sentAtMs: 1000,
      messageId: NEW_TOP_LEVEL_IN_A,
      deliveryKind: 'detoured_send',
      content: '同群新顶层 MR 卡片',
      targetChatId: GROUP_A,
      crossChatFollowThread: 'at',
      turnId: 'om_origin_turn_a',
    });
    expect(resolveCrossChatFollowedThread({
      dataDir: tempDir,
      larkAppId: APP_ID,
      chatId: GROUP_A,
      candidateRootIds: [NEW_TOP_LEVEL_IN_A],
      sessions: [originSession],
    })).toEqual({
      sourceSessionId: 'sess-topic-a',
      sourceTurnId: 'om_origin_turn_a',
      sourceReceiptMessageId: NEW_TOP_LEVEL_IN_A,
      sourceChatId: GROUP_A,
      scope: 'thread',
      anchor: SOURCE_ROOT_IN_A,
      followedChatId: GROUP_A,
      followedRootMessageId: NEW_TOP_LEVEL_IN_A,
    });

    // A chat-scope session in the same chat is excluded.
    expect(resolveCrossChatFollowedThread({
      dataDir: tempDir,
      larkAppId: APP_ID,
      chatId: GROUP_A,
      candidateRootIds: [NEW_TOP_LEVEL_IN_A],
      sessions: [{ ...originSession, scope: 'chat', rootMessageId: GROUP_A }],
    })).toBeNull();

    // A local active thread session anchored at NEW_TOP_LEVEL_IN_A still wins.
    expect(resolveCrossChatFollowedThread({
      dataDir: tempDir,
      larkAppId: APP_ID,
      chatId: GROUP_A,
      candidateRootIds: [NEW_TOP_LEVEL_IN_A],
      sessions: [
        originSession,
        {
          sessionId: 'sess-local-new-topic',
          larkAppId: APP_ID,
          chatId: GROUP_A,
          rootMessageId: NEW_TOP_LEVEL_IN_A,
          scope: 'thread',
          status: 'active',
        },
      ],
    })).toBeNull();

    // Same-chat reply hint tells the model to reply via `--into <root> --mention-back`.
    const sameChatHint = renderCrossChatReplyHint({
      sourceChatId: GROUP_A,
      followedChatId: GROUP_A,
      followedRootMessageId: NEW_TOP_LEVEL_IN_A,
    });
    expect(sameChatHint).toContain(`chat_id="${GROUP_A}" root_message_id="${NEW_TOP_LEVEL_IN_A}" default_reply_chat_id="${GROUP_A}"`);
    expect(sameChatHint).toContain('同群');
    expect(sameChatHint).toContain(`botmux send --into ${NEW_TOP_LEVEL_IN_A} --mention-back`);

    // End-to-end event dispatcher check (both human and bot @mentions in the new top-level topic).
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER_OPEN_ID],
    });
    const bot = getBot(APP_ID);
    bot.botOpenId = BOT_OPEN_ID;
    bot.botName = 'zzh-美国豆包';
    bot.resolvedAllowedUsers = [OWNER_OPEN_ID];

    const handleThreadReply = vi.fn(async (_data: any, ctx: any) => {
      ctx.ingressAdmission = { admitted: true };
    });
    const handleNewTopic = vi.fn(async () => {});
    startLarkEventDispatcher(APP_ID, 'secret', {
      handleNewTopic,
      handleThreadReply,
      handleCardAction: vi.fn(async () => ({})),
      isSessionOwner: vi.fn((anchor: string) => anchor === SOURCE_ROOT_IN_A),
      hasAnySessionAtAnchor: vi.fn(() => false),
      resolveCrossChatFollowedThread: vi.fn((topicReply: LarkTopicReply, chatId: string) =>
        resolveCrossChatFollowedThread({
          dataDir: tempDir,
          larkAppId: APP_ID,
          chatId,
          candidateRootIds: crossChatFollowCandidateRoots(topicReply),
          sessions: [originSession],
        }),
      ),
    });
    markForwardFollowupsSessionsReady(APP_ID);
    const onMessage = capturedHandlers['im.message.receive_v1'];
    const mentions = [{ key: '@_user_1', name: 'zzh-美国豆包', id: { open_id: BOT_OPEN_ID } }];

    for (const [senderId, senderType, messageId] of [
      [OWNER_OPEN_ID, 'user', 'om_same_chat_human_reply'],
      ['ou_peer_bot_in_a', 'app', 'om_same_chat_bot_reply'],
    ] as const) {
      handleThreadReply.mockClear();
      handleNewTopic.mockClear();
      await onMessage({
        sender: { sender_id: { open_id: senderId }, sender_type: senderType },
        message: {
          message_id: messageId,
          root_id: NEW_TOP_LEVEL_IN_A,
          parent_id: NEW_TOP_LEVEL_IN_A,
          thread_id: 'omt_new_topic_in_a',
          chat_id: GROUP_A,
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 请修改这个 MR' }),
          mentions,
        },
      });
      await new Promise(r => setTimeout(r, 10));
      expect(handleThreadReply).toHaveBeenCalledTimes(1);
      expect(handleNewTopic).not.toHaveBeenCalled();
      expect(handleThreadReply.mock.calls[0]![1]).toMatchObject({
        chatId: GROUP_A,
        scope: 'thread',
        anchor: SOURCE_ROOT_IN_A,
        crossChatThreadFollowUp: {
          sourceSessionId: 'sess-topic-a',
          sourceChatId: GROUP_A,
          followedChatId: GROUP_A,
          followedRootMessageId: NEW_TOP_LEVEL_IN_A,
        },
      });
    }

    // Opt-out tombstone ('off') stops same-chat tracking.
    recordBridgeReplyMarker({
      dataDir: tempDir,
      sessionId: 'sess-topic-a',
      sentAtMs: 2000,
      messageId: 'om_unfollow_msg',
      targetRootMessageId: NEW_TOP_LEVEL_IN_A,
      deliveryKind: 'detoured_send',
      content: '停止追踪',
      targetChatId: GROUP_A,
      crossChatFollowThread: 'off',
    });
    expect(resolveCrossChatFollowedThread({
      dataDir: tempDir,
      larkAppId: APP_ID,
      chatId: GROUP_A,
      candidateRootIds: [NEW_TOP_LEVEL_IN_A],
      sessions: [originSession],
    })).toBeNull();
  });

  it('refuses a same-chat marker canonicalizing to the session own root even when the receipt matches', () => {
    const SELF_ROOT = 'om_self_topic_root';
    const CANDIDATE_RECEIPT = 'om_candidate_receipt';
    const selfSession: CrossChatCandidateSession = {
      sessionId: 'sess-self-root',
      larkAppId: APP_ID,
      chatId: GROUP_A,
      rootMessageId: SELF_ROOT,
      scope: 'thread',
      status: 'active',
    };
    // A raw journal row that violates the write-side invariant: its target root
    // is the session's own root while its receipt id matches the inbound
    // candidate. Precedence 1 does not fire because SELF_ROOT is not itself a
    // candidate root; the read-side self-root guard must still reject it.
    writeHostBindings('sess-self-root', [
      {
        sentAtMs: 1000,
        messageId: CANDIDATE_RECEIPT,
        targetRootMessageId: SELF_ROOT,
        deliveryKind: 'detoured_send',
        targetChatId: GROUP_A,
        crossChatFollowThread: 'at',
      },
    ]);
    expect(resolveCrossChatFollowedThread({
      dataDir: tempDir,
      larkAppId: APP_ID,
      chatId: GROUP_A,
      candidateRootIds: [CANDIDATE_RECEIPT],
      sessions: [selfSession],
    })).toBeNull();
  });
});
