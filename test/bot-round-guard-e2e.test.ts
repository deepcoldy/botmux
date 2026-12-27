/**
 * End-to-end simulated runtime test across the real `admitBotRoundGuardIfNeeded`
 * (event-dispatcher), real `BotRoundGuardStore` (SQLite), and real `handleCardAction`
 * (card-handler) — verifying full message hold, Feishu confirm card emission,
 * card-message-id binding, authorized-human vs unauthorized/blocked/bot click
 * verification, single replay callback, send-failure rollback, pause notice,
 * and session-group bypass.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempDir: string;
const sentReplies = vi.hoisted(() => [] as Array<{
  appId: string;
  messageId: string;
  content: string;
  msgType: string;
  replyInThread: boolean;
  uuid?: string;
}>);
const replyControl = vi.hoisted(() => ({
  failNext: false,
  returnEmptyNext: false,
  seq: 0,
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    constructor(public opts: Record<string, unknown>) {}
    request = async () => ({ code: 0, data: { chat_mode: 'topic', name: 'E2E Topic Group' } });
    im = {
      v1: {
        chat: {
          get: async (req: { path: { chat_id: string } }) => ({
            code: 0,
            data: { chat_id: req.path.chat_id, chat_mode: 'topic', name: 'E2E Topic Group' },
          }),
        },
        message: {
          get: async () => ({ code: 0, data: { items: [] } }),
        },
      },
    };
    contact = { v3: { user: { get: async () => ({ code: 0, data: {} }) } } };
  }
  class FakeEventDispatcher {
    constructor(public opts?: Record<string, unknown>) {}
    register() { return this; }
  }
  return { Client: FakeClient, EventDispatcher: FakeEventDispatcher };
});
vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      session: { ...actual.config.session, get dataDir() { return tempDir; } },
    },
  };
});
vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    replyMessage: vi.fn(async (appId: string, messageId: string, content: string, msgType = 'text', replyInThread = false, uuid?: string) => {
      if (replyControl.failNext) {
        replyControl.failNext = false;
        throw new Error('simulated_feishu_network_error');
      }
      sentReplies.push({ appId, messageId, content, msgType, replyInThread, uuid });
      if (replyControl.returnEmptyNext) {
        replyControl.returnEmptyNext = false;
        return undefined;
      }
      return `om_sent_card_${++replyControl.seq}`;
    }),
  };
});

import { getBot, registerBot, type BotConfig } from '../src/bot-registry.js';
import {
  admitBotRoundGuardIfNeeded,
  createLarkEventDispatcherRuntime,
  evaluateBotTalk,
  resolveHumanBotRoundResetTarget,
} from '../src/im/lark/event-dispatcher.js';
import { handleCardAction, type CardHandlerDeps } from '../src/im/lark/card-handler.js';
import { recoverPendingBotRoundStateOnStartup } from '../src/im/lark/bot-round-recovery.js';
import {
  BOT_ROUND_CONTINUE_ACTION,
  BOT_ROUND_EXEMPT_ACTION,
  BOT_ROUND_STOP_ACTION,
} from '../src/im/lark/bot-round-confirm-card.js';
import {
  BOT_ROUND_GUARD_DB_FILENAME,
  BOT_ROUND_MAX_HELD_PAYLOAD_BYTES,
  __resetBotRoundGuardStoresForTest,
  getBotRoundGuardStore,
} from '../src/services/bot-round-guard.js';
import { initSessionGroups, registerSessionGroup, removeSessionGroup } from '../src/services/session-groups-store.js';

function setupBot(appId: string, overrides: Partial<BotConfig> = {}): void {
  const cfg: BotConfig = {
    name: appId,
    larkAppId: appId,
    larkAppSecret: 'sec',
    cliId: 'claude-code',
    allowedUsers: ['ou_admin'],
    ...overrides,
  };
  registerBot(cfg);
  const b = getBot(appId);
  b.config = cfg;
  b.resolvedAllowedUsers = [...(cfg.allowedUsers ?? [])];
  b.resolvedBlockedUsers = [...(cfg.blockedUsers ?? [])];
}

describe('End-to-end runtime integration: event-dispatcher <-> BotRoundGuardStore <-> card-handler', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-round-e2e-'));
    __resetBotRoundGuardStoresForTest();
    sentReplies.length = 0;
    replyControl.failNext = false;
    replyControl.returnEmptyNext = false;
    replyControl.seq = 0;
  });

  afterEach(() => {
    __resetBotRoundGuardStoresForTest();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('drives rounds 1..10 -> emits interactive card before round 11 -> handles card-handler click -> replays held msg once', async () => {
    setupBot('cli_e2e_b', {
      groupChatPolicy: {
        humans: 'restricted',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 10 },
      },
      blockedUsers: ['ou_blocked_human'],
    });
    const store = getBotRoundGuardStore(tempDir);

    // 10 complete rounds
    for (let i = 1; i <= 10; i++) {
      const msgId = `om_e2e_msg_${i}`;
      const ok = await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_b',
        chatId: 'oc_e2e_grp',
        chatType: 'group',
        rootId: 'om_e2e_topic',
        peerKey: 'ou_peer_bot',
        peerName: 'PeerBot',
        messageId: msgId,
        data: { message: { message_id: msgId } },
        primary: false,
        replyInThread: true,
      });
      expect(ok).toBe(true);
      store.recordEffectiveReply({
        appId: 'cli_e2e_b',
        triggerMessageId: msgId,
        replyMessageId: `om_e2e_reply_${i}`,
      });
    }
    expect(sentReplies).toHaveLength(0);

    // 11th message arrives -> blocked from CLI, held, ONE interactive confirm card posted
    const heldPayload = {
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_bot' } },
      message: { message_id: 'om_e2e_msg_11', chat_id: 'oc_e2e_grp', root_id: 'om_e2e_topic', content: '{"text":"round 11"}' },
    };
    const r11 = await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_b',
      chatId: 'oc_e2e_grp',
      chatType: 'group',
      rootId: 'om_e2e_topic',
      peerKey: 'ou_peer_bot',
      peerName: 'PeerBot',
      messageId: 'om_e2e_msg_11',
      data: heldPayload,
      primary: false,
      replyInThread: true,
    });
    expect(r11).toBe(false);
    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0].msgType).toBe('interactive');
    expect(sentReplies[0].replyInThread).toBe(true);
    expect(sentReplies[0].content).not.toContain('<at');

    const card = JSON.parse(sentReplies[0].content);
    const continueBtn = card.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_CONTINUE_ACTION);
    expect(continueBtn).toBeDefined();
    const cardMsgId = 'om_sent_card_1';

    const replayed: Array<{ data: unknown; appId: string }> = [];
    const cardDeps = {
      activeSessions: new Map(),
      sessionReply: vi.fn(async () => 'om_x'),
      lastRepoScan: new Map(),
      replayGrantedMessage: (data: unknown, appId: string) => replayed.push({ data, appId }),
    } as unknown as CardHandlerDeps;

    // 1) Unauthorized stranger clicking card -> rejected
    const unauthRes = await handleCardAction({
      operator: { open_id: 'ou_stranger_human', union_id: 'on_stranger' },
      context: { open_chat_id: 'oc_e2e_grp', open_message_id: cardMsgId },
      open_message_id: cardMsgId,
      action: { value: continueBtn.value },
    }, cardDeps, 'cli_e2e_b');
    expect(unauthRes).toMatchObject({ toast: { type: 'error' } });
    expect(replayed).toHaveLength(0);

    // 2) Blocked human clicking card -> rejected
    const blockedRes = await handleCardAction({
      operator: { open_id: 'ou_blocked_human', union_id: 'on_blocked' },
      context: { open_chat_id: 'oc_e2e_grp', open_message_id: cardMsgId },
      open_message_id: cardMsgId,
      action: { value: continueBtn.value },
    }, cardDeps, 'cli_e2e_b');
    expect(blockedRes).toMatchObject({ toast: { type: 'error' } });
    expect(replayed).toHaveLength(0);

    // 3) Authorized admin clicking Continue +10 -> settles card and replays held msg ONCE
    const okRes = await handleCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: 'oc_e2e_grp', open_message_id: cardMsgId },
      open_message_id: cardMsgId,
      action: { value: continueBtn.value },
    }, cardDeps, 'cli_e2e_b');
    expect(okRes.header.template).toBe('green');
    expect(replayed).toEqual([{ data: heldPayload, appId: 'cli_e2e_b' }]);

    // 4) Duplicate click on same card -> rejected, ZERO extra replay
    const dupRes = await handleCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: 'oc_e2e_grp', open_message_id: cardMsgId },
      open_message_id: cardMsgId,
      action: { value: continueBtn.value },
    }, cardDeps, 'cli_e2e_b');
    expect(dupRes).toMatchObject({ toast: { type: 'error' } });
    expect(replayed).toHaveLength(1);

    // 5) Replayed msg_11 now passes admitBotRoundGuardIfNeeded cleanly (budget is now 20)!
    const replayAdmit = await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_b',
      chatId: 'oc_e2e_grp',
      chatType: 'group',
      rootId: 'om_e2e_topic',
      peerKey: 'ou_peer_bot',
      peerName: 'PeerBot',
      messageId: 'om_e2e_msg_11',
      data: heldPayload,
      primary: false,
      replyInThread: true,
    });
    expect(replayAdmit).toBe(true);
  });

  it('retains pending card and held message on Feishu send failure so next trigger recovers without deadlock or message loss', async () => {
    setupBot('cli_e2e_fail', {
      groupChatPolicy: { bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const store = getBotRoundGuardStore(tempDir);

    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_fail', chatId: 'oc_f', chatType: 'group', rootId: 'om_t',
      peerKey: 'ou_peer', messageId: 'om_f1', data: { f: 1 }, primary: false, replyInThread: true,
    })).toBe(true);
    store.recordEffectiveReply({ appId: 'cli_e2e_fail', triggerMessageId: 'om_f1', replyMessageId: 'om_fr1' });

    // Send fails on round 2 trigger -> kept durably as pending (held msg om_f2 is NOT lost!)
    replyControl.failNext = true;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_fail', chatId: 'oc_f', chatType: 'group', rootId: 'om_t',
      peerKey: 'ou_peer', messageId: 'om_f2', data: { f: 2 }, primary: false, replyInThread: true,
    })).toBe(false);
    expect(sentReplies).toHaveLength(0);
    const pendingBucket = store.inspectBucket('cli_e2e_fail', 'oc_f', 'om_t', 'ou_peer');
    expect(pendingBucket?.pendingNonce).not.toBeNull();
    expect(pendingBucket?.pendingCardState).toBe('pending');
    expect(store.countHeldMessages('cli_e2e_fail', pendingBucket!.pendingNonce!)).toBe(1);

    // Next trigger cleanly re-claims and sends the confirm card while keeping BOTH om_f2 and om_f3 held!
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_fail', chatId: 'oc_f', chatType: 'group', rootId: 'om_t',
      peerKey: 'ou_peer', messageId: 'om_f3', data: { f: 3 }, primary: false, replyInThread: true,
    })).toBe(false);
    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0].uuid).toBe(`bot-round-card:cli_e2e_fail:${pendingBucket!.pendingNonce!}`);
    expect(store.inspectBucket('cli_e2e_fail', 'oc_f', 'om_t', 'ou_peer')?.pendingCardMessageId).toBe('om_sent_card_1');
    expect(store.inspectBucket('cli_e2e_fail', 'oc_f', 'om_t', 'ou_peer')?.pendingCardState).toBe('sent');
    expect(store.countHeldMessages('cli_e2e_fail', pendingBucket!.pendingNonce!)).toBe(2);
  });

  it('sends pause notice once in pause mode and skips round guard on session groups', async () => {
    setupBot('cli_e2e_pause', {
      groupChatPolicy: { bots: 'open', botRounds: { mode: 'pause', maxRounds: 1 } },
    });
    const store = getBotRoundGuardStore(tempDir);

    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_pause', chatId: 'oc_p', chatType: 'group', rootId: 'om_tp',
      peerKey: 'ou_peer', peerName: 'Peer', messageId: 'om_p1', data: {}, primary: false, replyInThread: true,
    })).toBe(true);
    store.recordEffectiveReply({ appId: 'cli_e2e_pause', triggerMessageId: 'om_p1', replyMessageId: 'om_pr1' });

    // Round 2 hits pause -> sends ONE plain text notice
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_pause', chatId: 'oc_p', chatType: 'group', rootId: 'om_tp',
      peerKey: 'ou_peer', peerName: 'Peer', messageId: 'om_p2', data: {}, primary: false, replyInThread: true,
    })).toBe(false);
    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0].msgType).toBe('text');
    expect(sentReplies[0].content).not.toContain('<at');

    // Round 3 drops silently with NO second notice
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_pause', chatId: 'oc_p', chatType: 'group', rootId: 'om_tp',
      peerKey: 'ou_peer', peerName: 'Peer', messageId: 'om_p3', data: {}, primary: false, replyInThread: true,
    })).toBe(false);
    expect(sentReplies).toHaveLength(1);

    // Session group is completely bypassed by group round guard
    initSessionGroups('cli_e2e_pause');
    registerSessionGroup('oc_sg_bypass', { larkAppId: 'cli_e2e_pause', ownerOpenId: 'ou_admin', createdAt: Date.now() });
    try {
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_pause', chatId: 'oc_sg_bypass', chatType: 'group', rootId: 'om_s',
        peerKey: 'ou_peer', messageId: 'om_s1', data: {}, primary: false, replyInThread: true,
      })).toBe(true);
      expect(store.inspectBucket('cli_e2e_pause', 'oc_sg_bypass', 'om_s', 'ou_peer')).toBeUndefined();
    } finally {
      removeSessionGroup('oc_sg_bypass');
    }
  });

  it('allows an authorized non-admin human in a free-talk group to click Stop while rejecting strangers in restricted groups', async () => {
    setupBot('cli_e2e_free_h', {
      groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const store = getBotRoundGuardStore(tempDir);
    await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_free_h', chatId: 'oc_fh', chatType: 'group', rootId: 'om_t',
      peerKey: 'ou_peer', messageId: 'om_1', data: {}, primary: false, replyInThread: true,
    });
    store.recordEffectiveReply({ appId: 'cli_e2e_free_h', triggerMessageId: 'om_1', replyMessageId: 'om_r1' });
    await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_free_h', chatId: 'oc_fh', chatType: 'group', rootId: 'om_t',
      peerKey: 'ou_peer', messageId: 'om_2', data: { msg: 2 }, primary: false, replyInThread: true,
    });
    const card = JSON.parse(sentReplies[0].content);
    const stopBtn = card.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_STOP_ACTION);
    const cardDeps = {
      activeSessions: new Map(),
      sessionReply: vi.fn(async () => 'om_x'),
      lastRepoScan: new Map(),
      replayGrantedMessage: vi.fn(),
    } as unknown as CardHandlerDeps;

    const res = await handleCardAction({
      operator: { open_id: 'ou_regular_group_member', union_id: 'on_member' },
      context: { open_chat_id: 'oc_fh', open_message_id: 'om_sent_card_1' },
      open_message_id: 'om_sent_card_1',
      action: { value: stopBtn.value },
    }, cardDeps, 'cli_e2e_free_h');
    expect(res.header.template).toBe('grey');
    expect(store.inspectBucket('cli_e2e_free_h', 'oc_fh', 'om_t', 'ou_peer')?.stoppedUntilHuman).toBe(true);
  });

  it('enforces confirm & pause safely on durable-primary: never drops N+1/N+2, retries card failure, and resumes via enqueuePrimary with deterministic eventId', async () => {
    setupBot('cli_e2e_pri', {
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const bot = getBot('cli_e2e_pri');
    bot.botOpenId = 'ou_self_pri';
    const store = getBotRoundGuardStore(tempDir);

    const enqueuedPrimary: Array<{ eventId: string; partitionKey: string; data: any }> = [];
    const handledMsgs: string[] = [];
    const handlers: any = {
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async (data: any, ctx: any) => {
        if (ctx?.ingressAdmission) ctx.ingressAdmission.admitted = true;
        const msgId = String(data?.message?.message_id ?? '');
        handledMsgs.push(msgId);
        store.recordEffectiveReply({
          appId: 'cli_e2e_pri',
          triggerMessageId: msgId,
          replyMessageId: `om_pri_rep_${msgId}`,
        });
      }),
      handleReaction: vi.fn(async () => {}),
      handleCardAction: vi.fn(async () => ({})),
      handleBotAddedToChat: vi.fn(async () => {}),
      handleChatDisbanded: vi.fn(async () => {}),
      handleMessageRecalled: vi.fn(async () => {}),
      handleMessageUpdated: vi.fn(async () => {}),
      isSessionOwner: () => false,
      getSessionChatId: () => undefined,
      resolveDurableSession: (ctx: any) => ({
        sessionId: 'sess_pri_1',
        larkAppId: 'cli_e2e_pri',
        chatId: ctx.chatId,
        anchor: ctx.anchor,
        scope: ctx.scope,
        status: 'active',
      }),
    };

    const runtime = createLarkEventDispatcherRuntime('cli_e2e_pri', 'sec', handlers, 'feishu', undefined, {
      enqueuePrimary: async item => {
        if (enqueuedPrimary.some(e => e.eventId === item.eventId)) return false;
        enqueuedPrimary.push(item);
        return true;
      },
    });
    try {
      const makeBotEvt = (messageId: string, rootId = 'om_pri_topic') => ({
        sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_pri', union_id: 'on_peer_pri' } },
        message: {
          message_id: messageId,
          chat_id: 'oc_pri',
          chat_type: 'group',
          root_id: rootId,
          thread_id: `omt_${rootId}`,
          message_type: 'text',
          content: JSON.stringify({ text: `@_user_1 ping ${messageId}` }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_self_pri' }, name: 'cli_e2e_pri' }],
          create_time: String(Date.now()),
        },
      });
      const runPrimary = (eventId: string, data: any) => runtime.processDurableMessage(
        { larkAppId: 'cli_e2e_pri', eventId, eventType: 'lark.im.message.receive_v1', partitionKey: 'thread:oc_pri:om_pri_topic', data },
        { claim: { event: { eventId, partitionKey: 'thread:oc_pri:om_pri_topic', createdAt: Date.now() }, attempts: 1 }, signal: new AbortController().signal } as any,
      );

      // Round 1 admitted & replied
      const r1 = await runPrimary('evt_1', makeBotEvt('om_pri_1'));
      expect(r1.kind).toBe('admitted');
      expect(handledMsgs).toEqual(['om_pri_1']);

      // Round 2 (N+1) when Feishu card send fails transiently -> returns 'retry' AND retains om_pri_2 durably!
      replyControl.failNext = true;
      const r2Fail = await runPrimary('evt_2', makeBotEvt('om_pri_2'));
      expect(r2Fail).toMatchObject({ kind: 'retry', reason: 'bot_round_confirm_card_send_failed' });
      const bAfterFail = store.inspectBucket('cli_e2e_pri', 'oc_pri', 'om_pri_topic', 'ou_peer_pri');
      expect(bAfterFail?.pendingNonce).not.toBeNull();
      expect(bAfterFail?.pendingCardState).toBe('pending');
      expect(store.countHeldMessages('cli_e2e_pri', bAfterFail!.pendingNonce!)).toBe(1);

      // Retry of Round 2 succeeds -> emits 1 confirm card with deterministic UUID and holds om_pri_2
      const r2Retry = await runPrimary('evt_2', makeBotEvt('om_pri_2'));
      expect(r2Retry).toMatchObject({ kind: 'ignored', reason: 'bot_round_held_pending_confirmation' });
      expect(sentReplies).toHaveLength(1);
      expect(sentReplies[0].msgType).toBe('interactive');
      expect(sentReplies[0].uuid).toBe(`bot-round-card:cli_e2e_pri:${bAfterFail!.pendingNonce!}`);

      // Round 3 (N+2) held under same pending card (NO second card, NO drop!)
      const r3 = await runPrimary('evt_3', makeBotEvt('om_pri_3'));
      expect(r3).toMatchObject({ kind: 'ignored', reason: 'bot_round_held_pending_confirmation' });
      expect(sentReplies).toHaveLength(1);
      expect(store.countHeldMessages('cli_e2e_pri', bAfterFail!.pendingNonce!)).toBe(2);

      // Admin clicks Continue -> card-handler routes via resumeBotRoundMessage -> enqueuePrimary with deterministic eventId!
      const card = JSON.parse(sentReplies[0].content);
      const continueBtn = card.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_CONTINUE_ACTION);
      const cardDeps = {
        activeSessions: new Map(),
        sessionReply: vi.fn(async () => 'om_x'),
        lastRepoScan: new Map(),
        resumeBotRoundMessage: async (payload: unknown, meta: { larkAppId: string; messageId: string }) => {
          await handlers.resumeBotRoundMessage(payload, meta);
        },
        replayGrantedMessage: vi.fn(),
      } as unknown as CardHandlerDeps;

      const clickRes = await handleCardAction({
        operator: { open_id: 'ou_admin', union_id: 'on_admin' },
        context: { open_chat_id: 'oc_pri', open_message_id: 'om_sent_card_1' },
        open_message_id: 'om_sent_card_1',
        action: { value: continueBtn.value },
      }, cardDeps, 'cli_e2e_pri');
      expect(clickRes.header.template).toBe('green');
      // Continue step=1 kept om_pri_2 and enqueued it durably into primary inbox!
      expect(enqueuedPrimary).toHaveLength(1);
      expect(enqueuedPrimary[0].eventId).toBe('im.message.receive_v1:bot-round-resume:cli_e2e_pri:om_pri_2');
      // Drain the enqueued resume event through processDurableMessage -> admitted and handled cleanly!
      const resumed = await runPrimary(enqueuedPrimary[0].eventId, enqueuedPrimary[0].data);
      expect(resumed.kind).toBe('admitted');
      expect(handledMsgs).toEqual(['om_pri_1', 'om_pri_2']);

      // Pause mode on durable-primary: sends pause notice once (retries on transient error) and stays stopped!
      getBot('cli_e2e_pri').config = {
        ...getBot('cli_e2e_pri').config,
        chatGroupChatPolicies: { oc_pri_pause: { bots: 'open', botRounds: { mode: 'pause', maxRounds: 1 } } },
      };
      const pauseEvt = (id: string) => ({
        ...makeBotEvt(id, 'om_p_topic'),
        message: { ...makeBotEvt(id, 'om_p_topic').message, chat_id: 'oc_pri_pause' },
      });
      expect((await runPrimary('evt_p1', pauseEvt('om_p1'))).kind).toBe('admitted');
      replyControl.failNext = true;
      expect(await runPrimary('evt_p2', pauseEvt('om_p2'))).toMatchObject({ kind: 'retry', reason: 'bot_round_pause_notice_send_failed' });
      expect(await runPrimary('evt_p2', pauseEvt('om_p2'))).toMatchObject({ kind: 'ignored', reason: 'bot_round_paused_until_human' });
      expect(sentReplies).toHaveLength(2);
      expect(sentReplies[1].msgType).toBe('text');
      expect(await runPrimary('evt_p3', pauseEvt('om_p3'))).toMatchObject({ kind: 'ignored', reason: 'bot_round_stopped_until_human' });
      expect(sentReplies).toHaveLength(2);
    } finally {
      runtime.close();
    }
  });

  it('scopes human bot-round reset accurately for rootless native topics (recovered root vs missing root) without wiping main timeline or sibling topics', async () => {
    // 1) Pure target resolver contract
    expect(resolveHumanBotRoundResetTarget({ chat_id: 'oc_r', thread_id: 'omt_1', root_id: 'om_root_a' }))
      .toEqual({ shouldReset: true, rootId: 'om_root_a' });
    expect(resolveHumanBotRoundResetTarget({ chat_id: 'oc_r', thread_id: 'omt_1' }, () => ({
      scope: 'thread', anchor: 'om_recovered', messageRootId: 'om_recovered',
    }))).toEqual({ shouldReset: true, rootId: 'om_recovered' });
    expect(resolveHumanBotRoundResetTarget({ chat_id: 'oc_r', thread_id: 'omt_missing' }, () => null))
      .toEqual({ shouldReset: false });
    expect(resolveHumanBotRoundResetTarget({ chat_id: 'oc_r', root_id: 'om_quote_no_thread' }))
      .toEqual({ shouldReset: true, rootId: undefined });

    // 2) Full production dispatcher path
    setupBot('cli_e2e_rless', {
      groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 5 } },
    });
    const bot = getBot('cli_e2e_rless');
    bot.botOpenId = 'ou_self_rless';
    const store = getBotRoundGuardStore(tempDir);

    const seedBucket = (rootId: string | undefined, tag: string) => {
      store.evaluateInboundBotTrigger({
        appId: 'cli_e2e_rless', chatId: 'oc_rless', rootId, peerKey: 'ou_peer',
        messageId: `om_seed_${tag}`, policy: { mode: 'confirm', maxRounds: 5 },
      });
      store.recordEffectiveReply({
        appId: 'cli_e2e_rless', triggerMessageId: `om_seed_${tag}`, replyMessageId: `om_rep_${tag}`,
      });
    };
    seedBucket(undefined, 'main');
    seedBucket('om_topic_a', 'topicA');
    seedBucket('om_topic_b', 'topicB');

    let recoveredRoute: { scope: 'thread'; anchor: string; messageRootId: string } | null = null;
    const handlers: any = {
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async () => {}),
      handleReaction: vi.fn(async () => {}),
      handleCardAction: vi.fn(async () => ({})),
      handleBotAddedToChat: vi.fn(async () => {}),
      handleChatDisbanded: vi.fn(async () => {}),
      handleMessageRecalled: vi.fn(async () => {}),
      handleMessageUpdated: vi.fn(async () => {}),
      isSessionOwner: () => false,
      getSessionChatId: () => undefined,
      resolveRootlessTopicReply: () => recoveredRoute,
    };
    const runtime = createLarkEventDispatcherRuntime('cli_e2e_rless', 'sec', handlers, 'feishu');
    try {
      // Branch A: Rootless native topic whose root cannot be recovered -> MUST reset NOTHING!
      recoveredRoute = null;
      handlers.replayMessageEvent({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin' } },
        message: {
          message_id: 'om_h_missing',
          chat_id: 'oc_rless',
          chat_type: 'group',
          thread_id: 'omt_unknown_thread',
          message_type: 'text',
          content: JSON.stringify({ text: 'human interjection without root' }),
          create_time: String(Date.now()),
        },
      });
      await new Promise(r => setTimeout(r, 80));
      expect(store.inspectBucket('cli_e2e_rless', 'oc_rless', undefined, 'ou_peer')?.completedRounds).toBe(1);
      expect(store.inspectBucket('cli_e2e_rless', 'oc_rless', 'om_topic_a', 'ou_peer')?.completedRounds).toBe(1);
      expect(store.inspectBucket('cli_e2e_rless', 'oc_rless', 'om_topic_b', 'ou_peer')?.completedRounds).toBe(1);

      // Branch B: Rootless native topic recovered to om_topic_a -> resets ONLY om_topic_a!
      recoveredRoute = { scope: 'thread', anchor: 'om_topic_a', messageRootId: 'om_topic_a' };
      handlers.replayMessageEvent({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin' } },
        message: {
          message_id: 'om_h_recovered',
          chat_id: 'oc_rless',
          chat_type: 'group',
          thread_id: 'omt_known_thread',
          message_type: 'text',
          content: JSON.stringify({ text: 'human interjection recovered root' }),
          create_time: String(Date.now()),
        },
      });
      await new Promise(r => setTimeout(r, 80));
      expect(store.inspectBucket('cli_e2e_rless', 'oc_rless', undefined, 'ou_peer')?.completedRounds).toBe(1);
      expect(store.inspectBucket('cli_e2e_rless', 'oc_rless', 'om_topic_a', 'ou_peer')?.completedRounds).toBe(0);
      expect(store.inspectBucket('cli_e2e_rless', 'oc_rless', 'om_topic_b', 'ou_peer')?.completedRounds).toBe(1);
    } finally {
      runtime.close();
    }
  });

  it('Item 4 E2E: switching confirm -> unlimited preserves unapproved held rows across new triggers and startup recovery, enforces human auth, and supports explicit Continue (+N) and Stop', async () => {
    setupBot('cli_e2e_hot', {
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const bot = getBot('cli_e2e_hot');
    bot.botOpenId = 'ou_self_hot';
    const store = getBotRoundGuardStore(tempDir);

    const makeBotPayload = (msgId: string) => ({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_hot' } },
      message: {
        message_id: msgId,
        chat_id: 'oc_hot',
        chat_type: 'group',
        root_id: 'om_root_hot',
        thread_id: 'omt_hot',
        message_type: 'text',
        content: JSON.stringify({ text: `@_user_1 ${msgId}` }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_self_hot' }, name: 'cli_e2e_hot' }],
      },
    });

    // Round 1 completes -> hold om_hot_2 and om_hot_3 under Confirm Card #1
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_hot', chatId: 'oc_hot', chatType: 'group', rootId: 'om_root_hot',
      peerKey: 'ou_peer_hot', messageId: 'om_hot_1', data: makeBotPayload('om_hot_1'),
      primary: false, replyInThread: true,
    })).toBe(true);
    store.recordEffectiveReply({ appId: 'cli_e2e_hot', triggerMessageId: 'om_hot_1', replyMessageId: 'om_hot_r1' });

    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_hot', chatId: 'oc_hot', chatType: 'group', rootId: 'om_root_hot',
      peerKey: 'ou_peer_hot', messageId: 'om_hot_2', data: makeBotPayload('om_hot_2'),
      primary: false, replyInThread: true,
    })).toBe(false);
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_hot', chatId: 'oc_hot', chatType: 'group', rootId: 'om_root_hot',
      peerKey: 'ou_peer_hot', messageId: 'om_hot_3', data: makeBotPayload('om_hot_3'),
      primary: false, replyInThread: true,
    })).toBe(false);
    expect(sentReplies).toHaveLength(1);
    const card1 = JSON.parse(sentReplies[0].content);
    const card1Continue = card1.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_CONTINUE_ACTION);

    // Hot-switch policy from confirm -> unlimited!
    bot.config = {
      ...bot.config,
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'unlimited', maxRounds: 10 } },
    };

    // 1) New trigger passes freely under unlimited WITHOUT deleting or auto-replaying om_hot_2/om_hot_3!
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_hot', chatId: 'oc_hot', chatType: 'group', rootId: 'om_root_hot',
      peerKey: 'ou_peer_hot', messageId: 'om_hot_new', data: makeBotPayload('om_hot_new'),
      primary: false, replyInThread: true,
    })).toBe(true);

    // 2) Startup recovery MUST NOT delete or auto-replay unapproved om_hot_2/om_hot_3!
    const replayedIds: string[] = [];
    const rec = await recoverPendingBotRoundStateOnStartup({
      appId: 'cli_e2e_hot',
      dataDir: tempDir,
      isReady: () => true,
      replayMessageEvent: (_payload, meta) => { replayedIds.push(meta.messageId); },
    });
    expect(rec.replayed).toBe(0);
    expect(replayedIds).toEqual([]);
    const bucketAfterBoot = store.inspectBucket('cli_e2e_hot', 'oc_hot', 'om_root_hot', 'ou_peer_hot');
    expect(bucketAfterBoot?.pendingNonce).toBeTruthy();
    expect(store.countHeldMessages('cli_e2e_hot', bucketAfterBoot!.pendingNonce!)).toBe(2);

    const cardDeps = {
      activeSessions: new Map(),
      sessionReply: vi.fn(async () => 'om_x'),
      lastRepoScan: new Map(),
      resumeBotRoundMessage: async (_payload: unknown, meta: { larkAppId: string; messageId: string }) => {
        replayedIds.push(meta.messageId);
      },
      replayGrantedMessage: vi.fn(),
    } as unknown as CardHandlerDeps;

    // 3) Unauthorized human click under unlimited MUST be rejected (still 0 replays, 2 rows kept!)
    const unauthRes = await handleCardAction({
      operator: { open_id: 'ou_stranger', union_id: 'on_stranger' },
      context: { open_chat_id: 'oc_hot', open_message_id: 'om_sent_card_1' },
      open_message_id: 'om_sent_card_1',
      action: { value: card1Continue.value },
    }, cardDeps, 'cli_e2e_hot');
    expect(unauthRes).toMatchObject({ toast: { type: 'error' } });
    expect(replayedIds).toEqual([]);
    expect(store.countHeldMessages('cli_e2e_hot', bucketAfterBoot!.pendingNonce!)).toBe(2);

    // 4) Qualified admin clicks Continue (+1) on Card #1 -> replays ONLY om_hot_2 ONCE and emits Card #2 for om_hot_3!
    const contRes = await handleCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: 'oc_hot', open_message_id: 'om_sent_card_1' },
      open_message_id: 'om_sent_card_1',
      action: { value: card1Continue.value },
    }, cardDeps, 'cli_e2e_hot');
    expect(contRes.header.template).toBe('green');
    expect(replayedIds).toEqual(['om_hot_2']);
    expect(sentReplies).toHaveLength(2);
    const card2 = JSON.parse(sentReplies[1].content);
    const card2Stop = card2.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_STOP_ACTION);

    // 5) Qualified human clicks Stop on Card #2 under unlimited -> clears om_hot_3 AND genuinely stops this topic until a qualified human speaks!
    const stopRes = await handleCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: 'oc_hot', open_message_id: 'om_sent_card_2' },
      open_message_id: 'om_sent_card_2',
      action: { value: card2Stop.value },
    }, cardDeps, 'cli_e2e_hot');
    expect(stopRes.header.template).toBe('grey');
    expect(replayedIds).toEqual(['om_hot_2']);
    expect(store.countConfirmOverflowMessages('cli_e2e_hot', 'oc_hot', 'om_root_hot', 'ou_peer_hot')).toBe(0);
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_hot', chatId: 'oc_hot', chatType: 'group', rootId: 'om_root_hot',
      peerKey: 'ou_peer_hot', messageId: 'om_hot_after_stop', data: makeBotPayload('om_hot_after_stop'),
      primary: false, replyInThread: true,
    })).toBe(false);
    // Qualified human reset restores unlimited flow in this topic!
    store.resetTopicOnHumanMessage({ appId: 'cli_e2e_hot', chatId: 'oc_hot', rootId: 'om_root_hot' });
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_hot', chatId: 'oc_hot', chatType: 'group', rootId: 'om_root_hot',
      peerKey: 'ou_peer_hot', messageId: 'om_hot_after_reset', data: makeBotPayload('om_hot_after_reset'),
      primary: false, replyInThread: true,
    })).toBe(true);
  });

  it('Primary E2E (review 6520896723): releases admitted turn on early non-admitted return or throw, and defers M2 while M1 is in slow preprocessing', async () => {
    setupBot('cli_e2e_prim', {
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const b = getBot('cli_e2e_prim');
    b.botOpenId = 'ou_self_prim';
    const store = getBotRoundGuardStore(tempDir);

    let mode: 'early_return' | 'throw' | 'slow_hold' = 'early_return';
    const processed: string[] = [];

    const runtime = createLarkEventDispatcherRuntime('cli_e2e_prim', 'sec', {
      handleNewTopic: async () => {},
      handleThreadReply: async (data: any, ctx: any) => {
        const msgId = String(ctx?.messageId ?? data?.message?.message_id ?? '');
        if (mode === 'early_return') {
          if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: false };
          return;
        }
        if (mode === 'throw') {
          throw new Error('simulated_preprocess_failure');
        }
        if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: true };
        processed.push(msgId);
        // Intentionally leave M1 in-flight (before recordEffectiveReply & with probe returning 'unknown')!
      },
      handleReaction: async () => {},
      handleCardAction: async () => ({}),
      handleBotAddedToChat: async () => {},
      handleChatDisbanded: async () => {},
      handleMessageRecalled: async () => {},
      handleMessageUpdated: async () => {},
      isSessionOwner: () => false,
      getSessionChatId: () => undefined,
      resolveDurableSession: (ctx: any) => ({
        sessionId: `sess_prim_${ctx?.anchor ?? 'default'}`,
        larkAppId: 'cli_e2e_prim',
        chatId: ctx?.chatId ?? 'oc_prim',
        anchor: ctx?.anchor ?? 'default',
        scope: 'thread',
        status: 'active',
      }),
      isBotRoundTurnActive: () => 'unknown',
    } as any);

    const makeEvent = (messageId: string, rootId: string) => ({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_prim', app_id: 'cli_peer_prim' } },
      message: {
        message_id: messageId,
        chat_id: 'oc_prim',
        chat_type: 'group',
        root_id: rootId,
        thread_id: `omt_${rootId}`,
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 hi' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_self_prim' }, name: 'cli_e2e_prim' }],
        create_time: String(Date.now()),
      },
    });
    const runDurable = (ev: any) => runtime.processDurableMessage(
      { larkAppId: 'cli_e2e_prim', eventId: `ev:${ev.message.message_id}`, eventType: 'lark.im.message.receive_v1', partitionKey: `thread:oc_prim:${ev.message.root_id}`, data: ev },
      { claim: { event: { eventId: `ev:${ev.message.message_id}`, partitionKey: `thread:oc_prim:${ev.message.root_id}`, createdAt: Date.now() }, attempts: 1 } as any, signal: new AbortController().signal } as any,
    );

    try {
      // 1) Early non-admitted return (`admitted = false`) releases slot immediately with completedRounds=0!
      mode = 'early_return';
      await runDurable(makeEvent('om_early_1', 'om_root_early'));
      expect(store.countInFlightTurns('cli_e2e_prim', 'oc_prim', 'om_root_early', 'cli_peer_prim')).toBe(0);
      expect(store.inspectBucket('cli_e2e_prim', 'oc_prim', 'om_root_early', 'cli_peer_prim')?.completedRounds).toBe(0);

      // 2) Thrown preprocessing error ALSO releases slot immediately without deadlock!
      mode = 'throw';
      await runDurable(makeEvent('om_throw_1', 'om_root_early')).catch(() => {});
      expect(store.countInFlightTurns('cli_e2e_prim', 'oc_prim', 'om_root_early', 'cli_peer_prim')).toBe(0);

      // 3) Slow preprocessing (M1 admitted, probe still returns 'unknown' before turnId registration) keeps slot reserved -> M2 deferred!
      mode = 'slow_hold';
      const r1 = await runDurable(makeEvent('om_slow_1', 'om_root_slow'));
      expect(r1).toMatchObject({ kind: 'admitted' });
      expect(processed).toEqual(['om_slow_1']);
      const r2 = await runDurable(makeEvent('om_slow_2', 'om_root_slow'));
      expect(r2).toMatchObject({ kind: 'ignored', reason: 'bot_round_deferred_in_flight' });
      expect(processed).toEqual(['om_slow_1']); // M2 was deferred, NOT dispatched!
      expect(store.countInFlightTurns('cli_e2e_prim', 'oc_prim', 'om_root_slow', 'cli_peer_prim')).toBe(1);
    } finally {
      runtime.close();
    }
  });

  it('Supp 5 E2E (review 6520951393): live pause notice rolls back to pending and returns retry in primary mode when Feishu returns no receipt', async () => {
    setupBot('cli_e2e_p5', {
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'pause', maxRounds: 1 } },
    });
    const store = getBotRoundGuardStore(tempDir);
    store.evaluateInboundBotTrigger({
      appId: 'cli_e2e_p5', chatId: 'oc_p5', rootId: 'om_root_p5', peerKey: 'cli_peer_p5',
      messageId: 'om_p5_1', policy: { mode: 'pause', maxRounds: 1 },
    });
    store.recordEffectiveReply({ appId: 'cli_e2e_p5', triggerMessageId: 'om_p5_1', replyMessageId: 'om_p5_r1' });

    replyControl.returnEmptyNext = true;
    let capturedOutcome: unknown;
    const admitted = await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_p5', chatId: 'oc_p5', chatType: 'group', rootId: 'om_root_p5',
      peerKey: 'cli_peer_p5', messageId: 'om_p5_2', data: { message: { message_id: 'om_p5_2' } },
      primary: true, replyInThread: true,
      onOutcome: o => { capturedOutcome = o; },
    });
    expect(admitted).toBe(false);
    expect(capturedOutcome).toEqual({
      kind: 'retry',
      reason: 'bot_round_pause_notice_missing_receipt',
    });
    expect(store.inspectBucket('cli_e2e_p5', 'oc_p5', 'om_root_p5', 'cli_peer_p5')).toMatchObject({
      stoppedUntilHuman: true,
      pauseNoticeSent: false,
      pauseNoticeState: 'pending',
    });
  });

  it('Supp 6 E2E (review 6520951393): dispatcher unifies open_id+app_id and app_id-only events from the same bot into one round bucket', async () => {
    setupBot('cli_e2e_s6', {
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const b = getBot('cli_e2e_s6');
    b.botOpenId = 'ou_self_s6';
    const store = getBotRoundGuardStore(tempDir);
    const handled: string[] = [];

    const runtime = createLarkEventDispatcherRuntime('cli_e2e_s6', 'sec', {
      handleNewTopic: async () => {},
      handleThreadReply: async (data: any, ctx: any) => {
        const msgId = String(ctx?.messageId ?? data?.message?.message_id ?? '');
        if (ctx?.ingressAdmission) ctx.ingressAdmission.admitted = true;
        handled.push(msgId);
        store.recordEffectiveReply({
          appId: 'cli_e2e_s6', triggerMessageId: msgId, replyMessageId: `om_rep_${msgId}`,
        });
      },
      handleReaction: async () => {},
      handleCardAction: async () => ({}),
      handleBotAddedToChat: async () => {},
      handleChatDisbanded: async () => {},
      handleMessageRecalled: async () => {},
      handleMessageUpdated: async () => {},
      isSessionOwner: () => false,
      getSessionChatId: () => undefined,
      resolveDurableSession: (ctx: any) => ({
        sessionId: `sess_s6_${ctx?.anchor ?? 'default'}`,
        larkAppId: 'cli_e2e_s6',
        chatId: ctx?.chatId ?? 'oc_s6',
        anchor: ctx?.anchor ?? 'default',
        scope: 'thread',
        status: 'active',
      }),
    } as any);

    const runEv = (senderId: Record<string, string>, messageId: string) => runtime.processDurableMessage(
      {
        larkAppId: 'cli_e2e_s6',
        eventId: `ev:${messageId}`,
        eventType: 'lark.im.message.receive_v1',
        partitionKey: 'thread:oc_s6:om_root_s6',
        data: {
          sender: { sender_type: 'app', sender_id: senderId },
          message: {
            message_id: messageId,
            chat_id: 'oc_s6',
            chat_type: 'group',
            root_id: 'om_root_s6',
            thread_id: 'omt_om_root_s6',
            message_type: 'text',
            content: JSON.stringify({ text: '@_user_1 ping' }),
            mentions: [{ key: '@_user_1', id: { open_id: 'ou_self_s6' }, name: 'cli_e2e_s6' }],
            create_time: String(Date.now()),
          },
        },
      },
      { claim: { event: { eventId: `ev:${messageId}`, partitionKey: 'thread:oc_s6:om_root_s6', createdAt: Date.now() }, attempts: 1 } as any, signal: new AbortController().signal } as any,
    );

    try {
      // Round 1 arrives with BOTH open_id and app_id
      await runEv({ open_id: 'ou_sender_bot_6', app_id: 'cli_sender_bot_6' }, 'om_s6_1');
      expect(handled).toEqual(['om_s6_1']);
      expect(sentReplies).toHaveLength(0);

      // Round 2 arrives with app_id ONLY -> MUST unify and emit Confirm Card (1/1) instead of resetting count!
      await runEv({ app_id: 'cli_sender_bot_6' }, 'om_s6_2');
      expect(handled).toEqual(['om_s6_1']);
      expect(sentReplies).toHaveLength(1);
      expect(sentReplies[0].msgType).toBe('interactive');
    } finally {
      runtime.close();
    }
  });

  it('Review 6521356813 Item 1 E2E: storage open/corrupt failures fail closed for confirm & pause (retry on primary, reject on standalone/corrupt), preserve unlimited fast path, and recover cleanly', async () => {
    setupBot('cli_e2e_st_c', { groupChatPolicy: { bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } });
    setupBot('cli_e2e_st_p', { groupChatPolicy: { bots: 'open', botRounds: { mode: 'pause', maxRounds: 1 } } });
    setupBot('cli_e2e_st_u', { groupChatPolicy: { bots: 'open', botRounds: { mode: 'unlimited', maxRounds: 10 } } });

    const dbPath = join(tempDir, BOT_ROUND_GUARD_DB_FILENAME);
    // 1) Simulate SQLite open failure (directory at DB path)
    mkdirSync(dbPath, { recursive: true });
    let outConfirmPrim: unknown;
    let outConfirmStd: unknown;
    let outPausePrim: unknown;
    let outUnlimited: unknown;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_st_c', chatId: 'oc_st', chatType: 'group', rootId: 'om_rst',
      peerKey: 'cli_peer_st', messageId: 'om_st_1', data: { m: 1 }, primary: true, replyInThread: true,
      onOutcome: o => { outConfirmPrim = o; },
    })).toBe(false);
    expect(outConfirmPrim).toEqual({ kind: 'retry', reason: 'bot_round_storage_unavailable' });

    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_st_c', chatId: 'oc_st', chatType: 'group', rootId: 'om_rst',
      peerKey: 'cli_peer_st', messageId: 'om_st_1', data: { m: 1 }, primary: false, replyInThread: true,
      onOutcome: o => { outConfirmStd = o; },
    })).toBe(false);
    expect(outConfirmStd).toEqual({ kind: 'rejected', reason: 'bot_round_storage_unavailable' });

    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_st_p', chatId: 'oc_st', chatType: 'group', rootId: 'om_rst',
      peerKey: 'cli_peer_st', messageId: 'om_st_1', data: { m: 1 }, primary: true, replyInThread: true,
      onOutcome: o => { outPausePrim = o; },
    })).toBe(false);
    expect(outPausePrim).toEqual({ kind: 'retry', reason: 'bot_round_storage_unavailable' });

    // Truly unlimited with no regular DB file still fast-paths allow!
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_st_u', chatId: 'oc_st', chatType: 'group', rootId: 'om_rst',
      peerKey: 'cli_peer_st', messageId: 'om_st_u', data: { m: 1 }, primary: true, replyInThread: true,
      onOutcome: o => { outUnlimited = o; },
    })).toBe(true);
    expect(outUnlimited).toEqual({ kind: 'allowed', reason: 'unlimited' });

    // 2) Corrupt SQLite file -> explicit permanent rejection (no retry loop!) on BOTH primary and standalone!
    rmSync(dbPath, { recursive: true, force: true });
    writeFileSync(dbPath, 'NOT_A_VALID_SQLITE_DATABASE_HEADER_BYTES');
    let outCorruptPrim: unknown;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_st_c', chatId: 'oc_st', chatType: 'group', rootId: 'om_rst',
      peerKey: 'cli_peer_st', messageId: 'om_st_1', data: { m: 1 }, primary: true, replyInThread: true,
      onOutcome: o => { outCorruptPrim = o; },
    })).toBe(false);
    expect(outCorruptPrim).toEqual({ kind: 'rejected', reason: 'bot_round_storage_corrupt' });

    // 3) Fault recovery: remove bad file -> retry succeeds and enforces normal confirm/pause limits!
    rmSync(dbPath, { force: true });
    let outRecovered: unknown;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_st_c', chatId: 'oc_st', chatType: 'group', rootId: 'om_rst',
      peerKey: 'cli_peer_st', messageId: 'om_st_1', data: { m: 1 }, primary: true, replyInThread: true,
      onOutcome: o => { outRecovered = o; },
    })).toBe(true);
    expect(outRecovered).toEqual({ kind: 'allowed', reason: 'within_budget' });
  });

  it('Review 6521356813 Item 2 E2E: primary retries recoverable 6th trigger until space frees, rejects >64 KiB permanently without empty card or infinite retry, and standalone rejects unpersisted without claiming held', async () => {
    setupBot('cli_e2e_q2', {
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const b = getBot('cli_e2e_q2');
    b.botOpenId = 'ou_self_q2';
    const store = getBotRoundGuardStore(tempDir);
    const handled: string[] = [];

    const runtime = createLarkEventDispatcherRuntime('cli_e2e_q2', 'sec', {
      handleNewTopic: async () => {},
      handleThreadReply: async (data: any, ctx: any) => {
        const msgId = String(ctx?.messageId ?? data?.message?.message_id ?? '');
        if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: true };
        handled.push(msgId);
        if (msgId === 'om_q2_r1') {
          store.recordEffectiveReply({ appId: 'cli_e2e_q2', triggerMessageId: msgId, replyMessageId: 'om_rep_q2_1' });
        }
      },
      handleReaction: async () => {},
      handleCardAction: async () => ({}),
      handleBotAddedToChat: async () => {},
      handleChatDisbanded: async () => {},
      handleMessageRecalled: async () => {},
      handleMessageUpdated: async () => {},
      isSessionOwner: () => false,
      getSessionChatId: () => undefined,
      resolveDurableSession: (ctx: any) => ({
        sessionId: `sess_q2_${ctx?.anchor ?? 'default'}`,
        larkAppId: 'cli_e2e_q2',
        chatId: 'oc_q2',
        anchor: ctx?.anchor ?? 'default',
        scope: 'thread',
        status: 'active',
      }),
    } as any);

    const runEv = (messageId: string, rootId: string, text = '@_user_1 ping') => runtime.processDurableMessage(
      {
        larkAppId: 'cli_e2e_q2',
        eventId: `ev:${messageId}`,
        eventType: 'lark.im.message.receive_v1',
        partitionKey: `thread:oc_q2:${rootId}`,
        data: {
          sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_q2', app_id: 'cli_peer_q2' } },
          message: {
            message_id: messageId,
            chat_id: 'oc_q2',
            chat_type: 'group',
            root_id: rootId,
            thread_id: `omt_${rootId}`,
            message_type: 'text',
            content: JSON.stringify({ text }),
            mentions: [{ key: '@_user_1', id: { open_id: 'ou_self_q2' }, name: 'cli_e2e_q2' }],
            create_time: String(Date.now()),
          },
        },
      },
      { claim: { event: { eventId: `ev:${messageId}`, partitionKey: `thread:oc_q2:${rootId}`, createdAt: Date.now() }, attempts: 1 } as any, signal: new AbortController().signal } as any,
    );

    try {
      // Round 1 completes -> fills budget 1/1
      expect(await runEv('om_q2_r1', 'om_root_q2')).toMatchObject({ kind: 'admitted' });
      // Messages 1..5 are persisted on confirm card
      for (let i = 1; i <= 5; i++) {
        expect(await runEv(`om_q2_h${i}`, 'om_root_q2')).toEqual({ kind: 'ignored', reason: 'bot_round_held_pending_confirmation' });
      }
      expect(sentReplies).toHaveLength(1);
      // 6th distinct trigger in primary MUST return retry (NOT ignored / NOT held!)
      expect(await runEv('om_q2_h6', 'om_root_q2')).toEqual({ kind: 'retry', reason: 'bot_round_confirm_queue_full' });
      // Standalone 6th trigger MUST report rejected (NOT held!)
      let stdOut6: unknown;
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_q2', chatId: 'oc_q2', chatType: 'group', rootId: 'om_root_q2',
        peerKey: 'cli_peer_q2', messageId: 'om_q2_h6', data: { i: 6 }, primary: false, replyInThread: true,
        onOutcome: o => { stdOut6 = o; },
      })).toBe(false);
      expect(stdOut6).toEqual({ kind: 'rejected', reason: 'bot_round_confirm_queue_full' });

      // Oversized >64 KiB trigger MUST terminate with explicit rejection (no retry loop!)
      const bigText = '@_user_1 ' + 'x'.repeat(BOT_ROUND_MAX_HELD_PAYLOAD_BYTES);
      expect(await runEv('om_q2_big', 'om_root_q2', bigText)).toEqual({ kind: 'ignored', reason: 'bot_round_payload_too_large' });

      // Exempt card settles original 5 rows in exact FIFO order AND retrying om_q2_h6 now succeeds!
      const card = JSON.parse(sentReplies[0].content);
      const exemptBtn = card.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_EXEMPT_ACTION);
      const replayedIds: string[] = [];
      const cardDeps = {
        activeSessions: new Map(),
        sessionReply: async () => 'om_unused',
        lastRepoScan: new Map(),
        canReplayLocally: () => true,
        resumeBotRoundMessage: async (payload: any) => { replayedIds.push(payload.message.message_id); },
      } as unknown as CardHandlerDeps;
      const res = await handleCardAction({
        operator: { open_id: 'ou_admin', union_id: 'on_admin' },
        context: { open_chat_id: 'oc_q2', open_message_id: 'om_sent_card_1' },
        open_message_id: 'om_sent_card_1',
        action: { value: exemptBtn.value },
      }, cardDeps, 'cli_e2e_q2');
      expect(res.header.template).toBe('green');
      expect(replayedIds).toEqual(['om_q2_h1', 'om_q2_h2', 'om_q2_h3', 'om_q2_h4', 'om_q2_h5']);
      // Now retrying the previously queue-full 6th message succeeds!
      expect(await runEv('om_q2_h6', 'om_root_q2')).toMatchObject({ kind: 'admitted' });

      // In-flight defer path: 6th trigger retries in primary, >64 KiB rejects terminally!
      expect(await runEv('om_q2_inf0', 'om_root_q2_inf')).toMatchObject({ kind: 'admitted' });
      for (let i = 1; i <= 5; i++) {
        expect(await runEv(`om_q2_df${i}`, 'om_root_q2_inf')).toEqual({ kind: 'ignored', reason: 'bot_round_deferred_in_flight' });
      }
      expect(await runEv('om_q2_df6', 'om_root_q2_inf')).toEqual({ kind: 'retry', reason: 'bot_round_in_flight_queue_full' });
      expect(await runEv('om_q2_df_big', 'om_root_q2_inf', bigText)).toEqual({ kind: 'ignored', reason: 'bot_round_payload_too_large' });
    } finally {
      runtime.close();
    }
  });

  it('Review 6521356813 Item 5 E2E: rejects unidentified bot events at both groupFreeTalk auth and round guard without creating shared unknown buckets', async () => {
    setupBot('cli_e2e_u5', {
      allowedUsers: ['ou_admin'],
      allowedChatGroups: ['oc_u5_legacy'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const b = getBot('cli_e2e_u5');
    b.botOpenId = 'ou_self_u5';

    // 1) groupFreeTalk (bots: 'open') refuses anonymous bot with no verifiable ID!
    expect(evaluateBotTalk('cli_e2e_u5', 'oc_u5_open', undefined, undefined, undefined))
      .toEqual({ allowed: false, reason: 'none' });
    expect(evaluateBotTalk('cli_e2e_u5', 'oc_u5_open', 'spoofed_name', undefined, 'cli_e2e_u5'))
      .toEqual({ allowed: false, reason: 'none' });

    // 2) Even if a group is in legacy allowedChatGroups, confirm mode rejects unidentified bots without sharing 'unknown'!
    const handled: string[] = [];
    const runtime = createLarkEventDispatcherRuntime('cli_e2e_u5', 'sec', {
      handleNewTopic: async () => {},
      handleThreadReply: async (data: any) => { handled.push(data.message.message_id); },
      handleReaction: async () => {},
      handleCardAction: async () => ({}),
      handleBotAddedToChat: async () => {},
      handleChatDisbanded: async () => {},
      handleMessageRecalled: async () => {},
      handleMessageUpdated: async () => {},
      isSessionOwner: () => false,
      getSessionChatId: () => undefined,
      resolveDurableSession: () => ({ sessionId: 's5', larkAppId: 'cli_e2e_u5', chatId: 'oc_u5_legacy', anchor: 'om_root_u5', scope: 'thread', status: 'active' }),
    } as any);
    try {
      for (const msgId of ['om_anon_1', 'om_anon_2']) {
        const res = await runtime.processDurableMessage(
          {
            larkAppId: 'cli_e2e_u5',
            eventId: `ev:${msgId}`,
            eventType: 'lark.im.message.receive_v1',
            partitionKey: 'thread:oc_u5_legacy:om_root_u5',
            data: {
              sender: { sender_type: 'app', sender_id: {} },
              message: {
                message_id: msgId,
                chat_id: 'oc_u5_legacy',
                chat_type: 'group',
                root_id: 'om_root_u5',
                thread_id: 'omt_om_root_u5',
                message_type: 'text',
                content: JSON.stringify({ text: '@_user_1 ping' }),
                mentions: [{ key: '@_user_1', id: { open_id: 'ou_self_u5' }, name: 'cli_e2e_u5' }],
                create_time: String(Date.now()),
              },
            },
          },
          { claim: { event: { eventId: `ev:${msgId}`, partitionKey: 'thread:oc_u5_legacy:om_root_u5', createdAt: Date.now() }, attempts: 1 } as any, signal: new AbortController().signal } as any,
        );
        expect(res).toEqual({ kind: 'ignored', reason: 'bot_round_unidentified_sender' });
      }
      expect(handled).toEqual([]);
      expect(sentReplies).toHaveLength(0);
      expect(existsSync(join(tempDir, BOT_ROUND_GUARD_DB_FILENAME))).toBe(false);
    } finally {
      runtime.close();
    }
  });

  it('Review 6521356813 Item 6 E2E: ordinary human group message never creates round-guard SQLite when absent, while still resetting active local buckets and co-hosted offline pairs when DB exists', async () => {
    setupBot('cli_e2e_h6_a', { allowedUsers: ['ou_human_6'] }); // completely unconfigured groupChatPolicy!
    setupBot('cli_e2e_h6_b', {
      allowedUsers: ['ou_human_6'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const dbPath = join(tempDir, BOT_ROUND_GUARD_DB_FILENAME);
    expect(existsSync(dbPath)).toBe(false);

    const runtimeA = createLarkEventDispatcherRuntime('cli_e2e_h6_a', 'sec', {
      handleNewTopic: async () => {},
      handleThreadReply: async () => {},
      handleReaction: async () => {},
      handleCardAction: async () => ({}),
      handleBotAddedToChat: async () => {},
      handleChatDisbanded: async () => {},
      handleMessageRecalled: async () => {},
      handleMessageUpdated: async () => {},
      isSessionOwner: () => false,
      getSessionChatId: () => undefined,
      resolveDurableSession: () => ({ sessionId: 's6a', larkAppId: 'cli_e2e_h6_a', chatId: 'oc_h6', anchor: 'om_root_h6', scope: 'thread', status: 'active' }),
    } as any);
    const sendHumanOnA = (messageId: string, rootId?: string) => runtimeA.processDurableMessage(
      {
        larkAppId: 'cli_e2e_h6_a',
        eventId: `ev:${messageId}`,
        eventType: 'lark.im.message.receive_v1',
        partitionKey: rootId ? `thread:oc_h6:${rootId}` : 'chat:oc_h6',
        data: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_human_6', union_id: 'on_human_6' } },
          message: {
            message_id: messageId,
            chat_id: 'oc_h6',
            chat_type: 'group',
            ...(rootId ? { root_id: rootId, thread_id: `omt_${rootId}` } : {}),
            message_type: 'text',
            content: JSON.stringify({ text: 'plain human message' }),
            create_time: String(Date.now()),
          },
        },
      },
      { claim: { event: { eventId: `ev:${messageId}`, partitionKey: rootId ? `thread:oc_h6:${rootId}` : 'chat:oc_h6', createdAt: Date.now() }, attempts: 1 } as any, signal: new AbortController().signal } as any,
    );

    try {
      // 1) Fresh directory with no round-guard DB -> plain human message MUST NOT create bot-round-guard.sqlite!
      await sendHumanOnA('om_h6_plain_1');
      expect(existsSync(dbPath)).toBe(false);

      // 2) Once co-hosted peer B participates in (oc_h6, om_root_h6) with peerAppId = cli_e2e_h6_a (creating DB),
      //    a human message received by unconfigured Bot A MUST still record the pair-reset for offline Bot B!
      const store = getBotRoundGuardStore(tempDir);
      const p1 = { mode: 'confirm' as const, maxRounds: 1 };
      store.evaluateInboundBotTrigger({
        appId: 'cli_e2e_h6_b', chatId: 'oc_h6', rootId: 'om_root_h6',
        peerKey: 'cli_e2e_h6_a', peerAppId: 'cli_e2e_h6_a', messageId: 'om_b_r1', policy: p1,
      });
      store.recordEffectiveReply({ appId: 'cli_e2e_h6_b', triggerMessageId: 'om_b_r1', replyMessageId: 'om_b_rep1' });
      expect(existsSync(dbPath)).toBe(true);

      await sendHumanOnA('om_h6_reset_pair', 'om_root_h6');
      expect(store.reconcileAuthorizedPairResets({
        appId: 'cli_e2e_h6_b',
        isPairResetAuthorized: r => r.humanUnionId === 'on_human_6',
      })).toBe(1);
      expect(store.inspectBucket('cli_e2e_h6_b', 'oc_h6', 'om_root_h6', 'cli_e2e_h6_a')?.completedRounds).toBe(0);
    } finally {
      runtimeA.close();
    }
  });
});
