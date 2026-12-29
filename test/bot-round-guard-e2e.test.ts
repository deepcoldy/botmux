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
  failRemaining: 0,
  alwaysFail: false,
  returnEmptyNext: false,
  returnEmptyRemaining: 0,
  callCount: 0,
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
      replyControl.callCount += 1;
      if (replyControl.alwaysFail) {
        throw new Error('simulated_feishu_persistent_error');
      }
      if (replyControl.failRemaining > 0) {
        replyControl.failRemaining -= 1;
        throw new Error('simulated_feishu_network_error');
      }
      if (replyControl.failNext) {
        replyControl.failNext = false;
        throw new Error('simulated_feishu_network_error');
      }
      if (replyControl.returnEmptyRemaining > 0) {
        replyControl.returnEmptyRemaining -= 1;
        return undefined;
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
import {
  BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS,
  BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS,
  computeBotRoundOnlineRetryDelayMs,
  drainDeferredBotRoundInFlight,
  getBotRoundOnlineRetryPendingCountForTest,
  recoverApprovedBotRoundHeldMessages,
  recoverPendingBotRoundStateOnStartup,
  stopBotRoundOnlineRecovery,
} from '../src/im/lark/bot-round-recovery.js';
import {
  BOT_ROUND_CONTINUE_ACTION,
  BOT_ROUND_EXEMPT_ACTION,
  BOT_ROUND_STOP_ACTION,
} from '../src/im/lark/bot-round-confirm-card.js';
import {
  BOT_ROUND_GUARD_DB_FILENAME,
  BOT_ROUND_MAX_HELD_MESSAGES,
  BOT_ROUND_MAX_HELD_PAYLOAD_BYTES,
  __resetBotRoundGuardStoresForTest,
  getBotRoundGuardStore,
} from '../src/services/bot-round-guard.js';
import { adminListFingerprint, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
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
    replyControl.failRemaining = 0;
    replyControl.alwaysFail = false;
    replyControl.returnEmptyNext = false;
    replyControl.returnEmptyRemaining = 0;
    replyControl.callCount = 0;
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
          return await handlers.resumeBotRoundMessage(payload, meta);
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
        return { kind: 'admitted' as const };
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
        resumeBotRoundMessage: async (payload: any) => { replayedIds.push(payload.message.message_id); return { kind: 'admitted' as const }; },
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

  it('Review 6521950345 Item 1 E2E: drops already-leased approved replay when authorized human intervenes before final admission across standalone, durable-primary inbox, concurrency, restart, and paired A<->B bots while preserving positive & unauthorized controls', async () => {
    const setupPair = (appA: string, appB: string) => {
      setupBot(appA, {
        allowedUsers: ['ou_admin_a'],
        groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
      });
      setupBot(appB, {
        allowedUsers: ['ou_admin_b'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
      });
      getBot(appA).botOpenId = `ou_self_${appA}`;
      getBot(appB).botOpenId = `ou_self_${appB}`;
      writeBotAdminUnions(tempDir, appA, {
        fingerprint: adminListFingerprint(['ou_admin_a']),
        admins: ['on_admin'],
        exact: true,
      });
      writeBotAdminUnions(tempDir, appB, {
        fingerprint: adminListFingerprint(['ou_admin_b']),
        admins: ['on_admin'],
        exact: true,
      });
    };
    setupPair('cli_e2e_i1a', 'cli_e2e_i1b');

    const makeBotPayload = (targetApp: string, senderOpenId: string, senderAppId: string, chatId: string, rootId: string, messageId: string, ts: number) => ({
      sender: { sender_type: 'app', sender_id: { open_id: senderOpenId, app_id: senderAppId } },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: 'group',
        root_id: rootId,
        thread_id: `omt_${rootId}`,
        message_type: 'text',
        content: JSON.stringify({ text: `@_user_1 trigger ${messageId}` }),
        mentions: [{ key: '@_user_1', id: { open_id: `ou_self_${targetApp}` }, name: targetApp }],
        create_time: String(ts),
      },
    });

    const dispatched: Array<{ appId: string; messageId: string }> = [];
    const primaryQueue: Array<{ appId: string; eventId: string; partitionKey: string; data: any }> = [];

    const makeRuntime = (appId: string, primaryMode: boolean) => {
      const handlers: any = {
        handleNewTopic: async () => {},
        handleThreadReply: async (data: any, ctx: any) => {
          if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: true };
          dispatched.push({ appId, messageId: String(data?.message?.message_id ?? '') });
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
          sessionId: `sess_${appId}`, larkAppId: appId, chatId: ctx?.chatId ?? 'oc_i1', anchor: ctx?.anchor ?? 'om_root', scope: 'thread', status: 'active',
        }),
      };
      const runtime = createLarkEventDispatcherRuntime(
        appId,
        'sec',
        handlers,
        'feishu',
        undefined,
        primaryMode ? {
          enqueuePrimary: async item => {
            primaryQueue.push({ appId, eventId: item.eventId, partitionKey: item.partitionKey, data: item.data });
            return true;
          },
        } : {},
      );
      return { runtime, handlers };
    };

    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const chatId = 'oc_e2e_i1';
    const seedApprovedHeld = (appId: string, peerAppId: string, senderOpenId: string, rootId: string, prefix: string, baseTs: number) => {
      const store = getBotRoundGuardStore(tempDir);
      store.evaluateInboundBotTrigger({ appId, chatId, rootId, peerKey: peerAppId, peerAppId, messageId: `${prefix}_r1`, policy: p1, now: baseTs });
      store.recordEffectiveReply({ appId, triggerMessageId: `${prefix}_r1`, replyMessageId: `${prefix}_rep1`, now: baseTs + 1 });
      const payload = makeBotPayload(appId, senderOpenId, peerAppId, chatId, rootId, `${prefix}_r2`, baseTs + 2);
      const ev = store.evaluateInboundBotTrigger({ appId, chatId, rootId, peerKey: peerAppId, peerAppId, messageId: `${prefix}_r2`, policy: p1, payload, now: baseTs + 2 });
      if (ev.decision !== 'confirm_new') throw new Error(`expected confirm_new, got ${ev.decision}`);
      store.attachPendingCardMessageId(appId, chatId, ev.topicKey, ev.peerKey, ev.nonce, `${prefix}_card`);
      store.resolveConfirmAction({
        appId, chatId, topicKey: ev.topicKey, peerKey: ev.peerKey, nonce: ev.nonce,
        action: 'continue', cardMessageId: `${prefix}_card`, currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1,
        operatorUnionId: 'on_admin', now: baseTs + 3,
      });
      return { nonce: ev.nonce, payload, messageId: `${prefix}_r2` };
    };

    // 1) Standalone recovery callback gap (same millisecond reset) -> dispatched = 0, replayed = 0, new-cycle msg succeeds!
    const rtStd = makeRuntime('cli_e2e_i1a', false);
    const rtPri = makeRuntime('cli_e2e_i1a', true);
    const rtB = makeRuntime('cli_e2e_i1b', false);
    try {
      const s1 = seedApprovedHeld('cli_e2e_i1a', 'cli_e2e_i1b', 'ou_b_in_a', 'om_t_std', 'om_std', 10_000);
      const recStd = await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_i1a',
        dataDir: tempDir,
        nonce: s1.nonce,
        isReady: () => true,
        now: 10_003,
        replayMessageEvent: async (payload, meta) => {
          // Human intervenes at exact same millisecond AFTER row was leased, BEFORE standalone final admission!
          getBotRoundGuardStore(tempDir).resetTopicOnHumanMessage({
            appId: 'cli_e2e_i1a', chatId, rootId: 'om_t_std', humanUnionId: 'on_admin', now: 10_003,
          });
          return await rtStd.handlers.resumeBotRoundMessage(payload, meta);
        },
      });
      expect(recStd).toEqual({ ready: true, claimed: 1, replayed: 0, failed: 0 });
      expect(dispatched.filter(d => d.messageId === s1.messageId)).toHaveLength(0);
      expect(getBotRoundGuardStore(tempDir).countInFlightTurns('cli_e2e_i1a', chatId, 'om_t_std', 'cli_e2e_i1b')).toBe(0);
      // Fresh new-cycle message runs normally as Round 1!
      const freshStd = makeBotPayload('cli_e2e_i1a', 'ou_b_in_a', 'cli_e2e_i1b', chatId, 'om_t_std', 'om_std_new1', 10_004);
      await rtStd.handlers.resumeBotRoundMessage(freshStd, { larkAppId: 'cli_e2e_i1a', messageId: 'om_std_new1' });
      expect(dispatched.filter(d => d.messageId === 'om_std_new1')).toHaveLength(1);

      // 2) Durable-primary inbox path + SQLite restart between enqueuePrimary and processDurableMessage!
      const s2 = seedApprovedHeld('cli_e2e_i1a', 'cli_e2e_i1b', 'ou_b_in_a', 'om_t_pri', 'om_pri', 20_000);
      const recPri = await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_i1a',
        dataDir: tempDir,
        nonce: s2.nonce,
        isReady: () => true,
        now: 20_003,
        replayMessageEvent: async (payload, meta) => {
          return await rtPri.handlers.resumeBotRoundMessage(payload, meta);
        },
      });
      expect(recPri.replayed).toBe(1);
      expect(primaryQueue).toHaveLength(1);
      // Human speaks while the event sits queued in Durable Inbox, then simulate process restart (invalidate store)!
      getBotRoundGuardStore(tempDir).resetTopicOnHumanMessage({
        appId: 'cli_e2e_i1a', chatId, rootId: 'om_t_pri', humanUnionId: 'on_admin', now: 20_003,
      });
      __resetBotRoundGuardStoresForTest();
      const queued = primaryQueue.shift()!;
      const priRes = await rtPri.runtime.processDurableMessage(
        { larkAppId: queued.appId, eventId: queued.eventId, eventType: 'lark.im.message.receive_v1', partitionKey: queued.partitionKey, data: queued.data },
        { claim: { event: { eventId: queued.eventId, partitionKey: queued.partitionKey, createdAt: 20_003 }, attempts: 1 } as any, signal: new AbortController().signal } as any,
      );
      expect(priRes).toEqual({ kind: 'ignored', reason: 'bot_round_stale_after_human_reset' });
      expect(dispatched.filter(d => d.messageId === s2.messageId)).toHaveLength(0);
      expect(getBotRoundGuardStore(tempDir).countInFlightTurns('cli_e2e_i1a', chatId, 'om_t_pri', 'cli_e2e_i1b')).toBe(0);

      // 3) Co-hosted pair BOTH sides + unauthorized human control:
      //    - B holds A's msg -> unauthorized guest speaks on A -> B STILL dispatches once!
      const sUnauth = seedApprovedHeld('cli_e2e_i1b', 'cli_e2e_i1a', 'ou_a_in_b', 'om_t_unauth', 'om_unauth', 30_000);
      await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_i1b',
        dataDir: tempDir,
        nonce: sUnauth.nonce,
        isReady: () => true,
        now: 30_003,
        replayMessageEvent: async (payload, meta) => {
          getBotRoundGuardStore(tempDir).resetTopicOnHumanMessage({
            appId: 'cli_e2e_i1a', chatId, rootId: 'om_t_unauth', humanUnionId: 'on_guest_not_on_b', now: 30_003,
          });
          return await rtB.handlers.resumeBotRoundMessage(payload, meta);
        },
      });
      expect(dispatched.filter(d => d.messageId === sUnauth.messageId)).toHaveLength(1);

      //    - B holds A's msg -> authorized admin speaks on A during callback gap -> B drops with 0 dispatches!
      const sPairB = seedApprovedHeld('cli_e2e_i1b', 'cli_e2e_i1a', 'ou_a_in_b', 'om_t_pair_b', 'om_pair_b', 40_000);
      const recPairB = await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_i1b',
        dataDir: tempDir,
        nonce: sPairB.nonce,
        isReady: () => true,
        now: 40_003,
        replayMessageEvent: async (payload, meta) => {
          getBotRoundGuardStore(tempDir).resetTopicOnHumanMessage({
            appId: 'cli_e2e_i1a', chatId, rootId: 'om_t_pair_b', humanUnionId: 'on_admin', now: 40_003,
          });
          return await rtB.handlers.resumeBotRoundMessage(payload, meta);
        },
      });
      expect(recPairB.replayed).toBe(0);
      expect(dispatched.filter(d => d.messageId === sPairB.messageId)).toHaveLength(0);

      //    - A holds B's msg -> authorized admin speaks on B during callback gap -> A drops with 0 dispatches!
      const sPairA = seedApprovedHeld('cli_e2e_i1a', 'cli_e2e_i1b', 'ou_b_in_a', 'om_t_pair_a', 'om_pair_a', 50_000);
      const recPairA = await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_i1a',
        dataDir: tempDir,
        nonce: sPairA.nonce,
        isReady: () => true,
        now: 50_003,
        replayMessageEvent: async (payload, meta) => {
          getBotRoundGuardStore(tempDir).resetTopicOnHumanMessage({
            appId: 'cli_e2e_i1b', chatId, rootId: 'om_t_pair_a', humanUnionId: 'on_admin', now: 50_003,
          });
          return await rtStd.handlers.resumeBotRoundMessage(payload, meta);
        },
      });
      expect(recPairA.replayed).toBe(0);
      expect(dispatched.filter(d => d.messageId === sPairA.messageId)).toHaveLength(0);

      // 4) Positive control (no human intervention) + idempotency & permission preservation:
      const sPos = seedApprovedHeld('cli_e2e_i1a', 'cli_e2e_i1b', 'ou_b_in_a', 'om_t_pos', 'om_pos', 60_000);
      const recPos = await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_i1a',
        dataDir: tempDir,
        nonce: sPos.nonce,
        isReady: () => true,
        now: 60_003,
        replayMessageEvent: (payload, meta) => rtStd.handlers.resumeBotRoundMessage(payload, meta),
      });
      expect(recPos.replayed).toBe(1);
      expect(dispatched.filter(d => d.messageId === sPos.messageId)).toHaveLength(1);
      // Concurrent race between reset & recovery never crashes or leaves inconsistent in-flight slots
      const sConc = seedApprovedHeld('cli_e2e_i1a', 'cli_e2e_i1b', 'ou_b_in_a', 'om_t_conc', 'om_conc', 70_000);
      await Promise.all([
        recoverApprovedBotRoundHeldMessages({
          appId: 'cli_e2e_i1a', dataDir: tempDir, nonce: sConc.nonce, isReady: () => true, now: 70_003,
          replayMessageEvent: async (payload, meta) => {
            await Promise.resolve();
            return await rtStd.handlers.resumeBotRoundMessage(payload, meta);
          },
        }),
        Promise.resolve().then(() => getBotRoundGuardStore(tempDir).resetTopicOnHumanMessage({
          appId: 'cli_e2e_i1a', chatId, rootId: 'om_t_conc', humanUnionId: 'on_admin', now: 70_003,
        })),
      ]);
      expect(getBotRoundGuardStore(tempDir).countInFlightTurns('cli_e2e_i1a', chatId, 'om_t_conc', 'cli_e2e_i1b')).toBe(0);
    } finally {
      rtStd.runtime.close();
      rtPri.runtime.close();
      rtB.runtime.close();
    }
  });

  it('Review 6521950345 Item 2 E2E: historical ingress-gap backfill preserves live deferred queue, confirm entry, and pause semantics across confirm & pause modes, concurrency, restart, and isolation while keeping within-budget history working', async () => {
    setupBot('cli_e2e_ig_c', {
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    setupBot('cli_e2e_ig_p', {
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'pause', maxRounds: 1 } },
    });
    setupBot('cli_e2e_ig_w', {
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 2 } },
    });
    for (const id of ['cli_e2e_ig_c', 'cli_e2e_ig_p', 'cli_e2e_ig_w']) {
      getBot(id).botOpenId = `ou_self_${id}`;
    }

    const chatId = 'oc_e2e_ig';
    const rootC = 'om_root_ig_c';
    const rootOther = 'om_root_ig_other';
    const rootP = 'om_root_ig_p';
    const rootW = 'om_root_ig_w';
    const peer = 'cli_peer_ig';
    const makeEv = (messageId: string, rootId: string, ingressGap = false) => ({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_ig', app_id: peer } },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: 'group',
        root_id: rootId,
        thread_id: `omt_${rootId}`,
        message_type: 'text',
        content: JSON.stringify({ text: `@_user_1 ${messageId}` }),
      },
      ...(ingressGap ? { __durableRecovery: { source: 'lark-history', ingressGap: true } } : {}),
    });

    // ── Confirm mode: M1 in-flight -> M2, M2b deferred -> M1 completes -> historical M3 arrives (concurrently too!) ──
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_c', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_igc_m1', data: makeEv('om_igc_m1', rootC), primary: false, replyInThread: true,
    })).toBe(true);
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_c', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_igc_m2', data: makeEv('om_igc_m2', rootC), primary: false, replyInThread: true,
    })).toBe(false);
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_c', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_igc_m2b', data: makeEv('om_igc_m2b', rootC), primary: false, replyInThread: true,
    })).toBe(false);

    // Sibling topic isolation setup
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_c', chatId, chatType: 'group', rootId: rootOther, peerKey: peer,
      messageId: 'om_other_m1', data: makeEv('om_other_m1', rootOther), primary: false, replyInThread: true,
    })).toBe(true);

    // M1 completes -> live M2 & M2b remain deferred!
    getBotRoundGuardStore(tempDir).recordEffectiveReply({
      appId: 'cli_e2e_ig_c', triggerMessageId: 'om_igc_m1', replyMessageId: 'om_igc_rep1',
    });

    // Historical M3 arrives concurrently with another historical M3b -> ZERO cards, ZERO deletions!
    const histOutcomes: unknown[] = [];
    await Promise.all([
      admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_ig_c', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
        messageId: 'om_igc_m3_hist', data: makeEv('om_igc_m3_hist', rootC, true), primary: false, replyInThread: true,
        onOutcome: o => histOutcomes.push(o),
      }),
      admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_ig_c', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
        messageId: 'om_igc_m3b_hist', data: makeEv('om_igc_m3b_hist', rootC, true), primary: false, replyInThread: true,
        onOutcome: o => histOutcomes.push(o),
      }),
    ]);
    expect(histOutcomes).toEqual([
      { kind: 'held', reason: 'bot_round_ingress_gap_suppressed' },
      { kind: 'held', reason: 'bot_round_ingress_gap_suppressed' },
    ]);
    expect(sentReplies).toHaveLength(0);
    expect(getBotRoundGuardStore(tempDir).countHeldMessages('cli_e2e_ig_c', `deferred:${rootC}:${peer}`)).toBe(2);
    expect(getBotRoundGuardStore(tempDir).inspectBucket('cli_e2e_ig_c', chatId, rootC, peer)?.pendingNonce).toBeNull();

    // Restart SQLite & drain deferred queue -> confirm card targets LIVE om_igc_m2 (NOT historical M3)!
    __resetBotRoundGuardStoresForTest();
    const drainedC = await drainDeferredBotRoundInFlight({
      appId: 'cli_e2e_ig_c', dataDir: tempDir, chatId, topicKey: rootC, peerKey: peer,
      isReady: () => true, replayMessageEvent: async () => {},
    });
    expect(drainedC.notificationsSent).toBe(1);
    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0]!.msgType).toBe('interactive');
    expect(sentReplies[0]!.messageId).toBe('om_igc_m2');

    // Subsequent live M4 appends after M2b -> clicking Exempt replays exact FIFO [M2, M2b, M4]!
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_c', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_igc_m4_live', data: makeEv('om_igc_m4_live', rootC), primary: false, replyInThread: true,
    })).toBe(false);
    // Historical M5 arriving while live card is open MUST NOT disturb live card or queue!
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_c', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_igc_m5_hist', data: makeEv('om_igc_m5_hist', rootC, true), primary: false, replyInThread: true,
    })).toBe(false);

    const card = JSON.parse(sentReplies[0]!.content);
    const exemptBtn = card.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_EXEMPT_ACTION);
    const replayedIds: string[] = [];
    const cardDeps = {
      activeSessions: new Map(),
      sessionReply: async () => 'om_unused',
      lastRepoScan: new Map(),
      canReplayLocally: () => true,
      resumeBotRoundMessage: async (payload: any) => { replayedIds.push(payload.message.message_id); return { kind: 'admitted' as const }; },
    } as unknown as CardHandlerDeps;
    await handleCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: chatId, open_message_id: 'om_sent_card_1' },
      open_message_id: 'om_sent_card_1',
      action: { value: exemptBtn.value },
    }, cardDeps, 'cli_e2e_ig_c');
    expect(replayedIds).toEqual(['om_igc_m2', 'om_igc_m2b', 'om_igc_m4_live']);
    // Sibling topic untouched!
    expect(getBotRoundGuardStore(tempDir).countInFlightTurns('cli_e2e_ig_c', chatId, rootOther, peer)).toBe(1);

    // ── Pause mode: M1 in-flight -> M2 live deferred -> M1 completes -> historical M3 arrives -> NOT paused, M2 intact! ──
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_p', chatId, chatType: 'group', rootId: rootP, peerKey: peer,
      messageId: 'om_igp_m1', data: makeEv('om_igp_m1', rootP), primary: false, replyInThread: true,
    })).toBe(true);
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_p', chatId, chatType: 'group', rootId: rootP, peerKey: peer,
      messageId: 'om_igp_m2', data: makeEv('om_igp_m2', rootP), primary: false, replyInThread: true,
    })).toBe(false);
    getBotRoundGuardStore(tempDir).recordEffectiveReply({
      appId: 'cli_e2e_ig_p', triggerMessageId: 'om_igp_m1', replyMessageId: 'om_igp_rep1',
    });
    let pauseHistOut: unknown;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_p', chatId, chatType: 'group', rootId: rootP, peerKey: peer,
      messageId: 'om_igp_m3_hist', data: makeEv('om_igp_m3_hist', rootP, true), primary: false, replyInThread: true,
      onOutcome: o => { pauseHistOut = o; },
    })).toBe(false);
    expect(pauseHistOut).toEqual({ kind: 'held', reason: 'bot_round_ingress_gap_suppressed' });
    expect(getBotRoundGuardStore(tempDir).inspectBucket('cli_e2e_ig_p', chatId, rootP, peer)?.stoppedUntilHuman).toBe(false);
    expect(getBotRoundGuardStore(tempDir).countHeldMessages('cli_e2e_ig_p', `deferred:${rootP}:${peer}`)).toBe(1);
    expect(sentReplies).toHaveLength(1); // Still only confirm card from confirm test above!

    // Draining live deferred M2 cleanly pauses and sends pause notice targeting LIVE om_igp_m2 (NOT historical M3)!
    const drainedP = await drainDeferredBotRoundInFlight({
      appId: 'cli_e2e_ig_p', dataDir: tempDir, chatId, topicKey: rootP, peerKey: peer,
      isReady: () => true, replayMessageEvent: async () => {},
    });
    expect(drainedP.notificationsSent).toBe(1);
    expect(sentReplies).toHaveLength(2);
    expect(sentReplies[1]!.msgType).toBe('text');
    expect(sentReplies[1]!.messageId).toBe('om_igp_m2');
    expect(getBotRoundGuardStore(tempDir).inspectBucket('cli_e2e_ig_p', chatId, rootP, peer)?.stoppedUntilHuman).toBe(true);

    // ── Within-budget historical backfill still allowed normally ──
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_ig_w', chatId, chatType: 'group', rootId: rootW, peerKey: peer,
      messageId: 'om_igw_hist_1', data: makeEv('om_igw_hist_1', rootW, true), primary: false, replyInThread: true,
    })).toBe(true);
  });

  it('Review 6521922156 Item 3 E2E: standalone emits deduplicated, leak-free, mention-free visible topic notices for 6th confirm, 6th in-flight, and >64 KiB (exact 65536/65537 boundary) without affecting primary retry or FIFO replay', async () => {
    setupBot('cli_e2e_std3', {
      allowedUsers: ['ou_admin'],
      lang: 'zh',
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    setupBot('cli_e2e_std3_en', {
      allowedUsers: ['ou_admin'],
      lang: 'en',
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    getBot('cli_e2e_std3').botOpenId = 'ou_self_std3';
    getBot('cli_e2e_std3_en').botOpenId = 'ou_self_std3_en';

    const chatId = 'oc_e2e_std3';
    const peer = 'cli_peer_std3';
    const secretCanary = 'SECRET_CANARY_TOKEN_987654_DO_NOT_ECHO';

    const makeSizedPayload = (messageId: string, rootId: string | undefined, targetBytes: number) => {
      const base: any = {
        sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_std3', app_id: peer } },
        message: {
          message_id: messageId,
          chat_id: chatId,
          chat_type: 'group',
          ...(rootId ? { root_id: rootId, thread_id: `omt_${rootId}` } : {}),
          message_type: 'text',
          content: JSON.stringify({ text: `${secretCanary} ` }),
        },
      };
      const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8');
      const pad = Math.max(0, targetBytes - baseBytes);
      base.message.content = JSON.stringify({ text: `${secretCanary} ${'a'.repeat(pad)}` });
      const actual = Buffer.byteLength(JSON.stringify(base), 'utf8');
      if (actual !== targetBytes) throw new Error(`expected exact ${targetBytes} bytes, got ${actual}`);
      return base;
    };

    const store = getBotRoundGuardStore(tempDir);

    // 1) Confirm queue 5 vs 6 + duplicate event + 7th burst + restart dedup + FIFO replay preserved
    const rootC = 'om_root_std3_c';
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_s3c_r1', data: { id: 'r1' }, primary: false, replyInThread: true,
    })).toBe(true);
    store.recordEffectiveReply({ appId: 'cli_e2e_std3', triggerMessageId: 'om_s3c_r1', replyMessageId: 'om_s3c_rep1' });

    // Messages 1..5 -> 1 confirm card, 0 reject notices!
    for (let i = 1; i <= BOT_ROUND_MAX_HELD_MESSAGES; i++) {
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
        messageId: `om_s3c_h${i}`,
        data: {
          sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_std3', app_id: peer } },
          message: {
            message_id: `om_s3c_h${i}`,
            chat_id: chatId,
            chat_type: 'group',
            root_id: rootC,
            thread_id: `omt_${rootC}`,
            message_type: 'text',
            content: JSON.stringify({ text: `${secretCanary} item ${i}` }),
          },
        },
        primary: false, replyInThread: true,
      })).toBe(false);
    }
    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0]!.msgType).toBe('interactive');

    // Primary mode control on 6th message -> returns retry with ZERO extra notices!
    let priOut6: unknown;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_s3c_h6_pri', data: { text: secretCanary }, primary: true, replyInThread: true,
      onOutcome: o => { priOut6 = o; },
    })).toBe(false);
    expect(priOut6).toEqual({ kind: 'retry', reason: 'bot_round_confirm_queue_full' });
    expect(sentReplies).toHaveLength(1);

    // Standalone 6th message -> 1 visible notice replying to om_s3c_h6 in same topic!
    let stdOut6: unknown;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_s3c_h6', data: { text: secretCanary }, primary: false, replyInThread: true,
      onOutcome: o => { stdOut6 = o; },
    })).toBe(false);
    expect(stdOut6).toEqual({ kind: 'rejected', reason: 'bot_round_confirm_queue_full' });
    expect(sentReplies).toHaveLength(2);
    const confirmRejectNotice = sentReplies[1]!;
    expect(confirmRejectNotice).toMatchObject({
      appId: 'cli_e2e_std3',
      messageId: 'om_s3c_h6',
      msgType: 'text',
      replyInThread: true,
    });
    expect(confirmRejectNotice.content).toContain('5');
    expect(confirmRejectNotice.content).toContain('未被保存');
    expect(confirmRejectNotice.content).toContain('重新发送');
    expect(confirmRejectNotice.content).not.toContain(secretCanary);
    expect(confirmRejectNotice.content).not.toContain('<at');
    expect(confirmRejectNotice.content).not.toContain('@');

    // Duplicate webhook of 6th, 7th burst message, AND restart duplicate -> ZERO duplicate notices!
    await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_s3c_h6', data: { text: secretCanary }, primary: false, replyInThread: true,
    });
    await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_s3c_h7', data: { text: secretCanary }, primary: false, replyInThread: true,
    });
    __resetBotRoundGuardStoresForTest();
    await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootC, peerKey: peer,
      messageId: 'om_s3c_h8', data: { text: secretCanary }, primary: false, replyInThread: true,
    });
    expect(sentReplies).toHaveLength(2);

    // Original first 5 messages still replay in exact FIFO order on Exempt!
    const card = JSON.parse(sentReplies[0]!.content);
    const exemptBtn = card.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_EXEMPT_ACTION);
    const replayed: string[] = [];
    await handleCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: chatId, open_message_id: 'om_sent_card_1' },
      open_message_id: 'om_sent_card_1',
      action: { value: exemptBtn.value },
    }, {
      activeSessions: new Map(),
      sessionReply: async () => 'om_unused',
      lastRepoScan: new Map(),
      canReplayLocally: () => true,
      resumeBotRoundMessage: async (payload: any) => { replayed.push(payload.message.message_id); return { kind: 'admitted' as const }; },
    } as unknown as CardHandlerDeps, 'cli_e2e_std3');
    expect(replayed).toEqual(['om_s3c_h1', 'om_s3c_h2', 'om_s3c_h3', 'om_s3c_h4', 'om_s3c_h5']);

    // 2) In-flight waiting queue 5 vs 6 (with transient Feishu failure releasing claim so retry delivers once!)
    const rootF = 'om_root_std3_f';
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootF, peerKey: peer,
      messageId: 'om_s3f_m1', data: { id: 'f_m1' }, primary: false, replyInThread: true,
    })).toBe(true);
    for (let i = 1; i <= BOT_ROUND_MAX_HELD_MESSAGES; i++) {
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootF, peerKey: peer,
        messageId: `om_s3f_d${i}`, data: { message: { message_id: `om_s3f_d${i}` } },
        primary: false, replyInThread: true,
      })).toBe(false);
    }
    expect(sentReplies).toHaveLength(2);
    // Transient Feishu error releases claim; next attempt delivers exactly once!
    replyControl.failNext = true;
    await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootF, peerKey: peer,
      messageId: 'om_s3f_d6', data: { text: secretCanary }, primary: false, replyInThread: true,
    });
    expect(sentReplies).toHaveLength(2);
    let stdInFlightOut6: unknown;
    await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootF, peerKey: peer,
      messageId: 'om_s3f_d6', data: { text: secretCanary }, primary: false, replyInThread: true,
      onOutcome: o => { stdInFlightOut6 = o; },
    });
    expect(stdInFlightOut6).toEqual({ kind: 'rejected', reason: 'bot_round_in_flight_queue_full' });
    expect(sentReplies).toHaveLength(3);
    expect(sentReplies[2]!).toMatchObject({
      appId: 'cli_e2e_std3',
      messageId: 'om_s3f_d6',
      msgType: 'text',
      replyInThread: true,
    });
    expect(sentReplies[2]!.content).toContain('5');
    expect(sentReplies[2]!.content).toContain('未被保存');
    expect(sentReplies[2]!.content).not.toContain(secretCanary);
    expect(sentReplies[2]!.content).not.toContain('@');

    // Also test confirm_new + overflow (5 absorbed in-flight rows + 6th live trigger after M1 completes!)
    getBotRoundGuardStore(tempDir).recordEffectiveReply({
      appId: 'cli_e2e_std3', triggerMessageId: 'om_s3f_m1', replyMessageId: 'om_s3f_rep1',
    });
    let confirmNewOverflowOut: unknown;
    await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3', chatId, chatType: 'group', rootId: rootF, peerKey: peer,
      messageId: 'om_s3f_6th_after_complete', data: { text: secretCanary }, primary: false, replyInThread: true,
      onOutcome: o => { confirmNewOverflowOut = o; },
    });
    expect(confirmNewOverflowOut).toEqual({ kind: 'rejected', reason: 'bot_round_confirm_queue_full' });
    // Emitted BOTH the confirm card (targeting om_s3f_d1) AND the standalone rejection notice (targeting om_s3f_6th_after_complete)!
    expect(sentReplies).toHaveLength(5);
    expect(sentReplies[3]!).toMatchObject({ msgType: 'interactive', messageId: 'om_s3f_d1', replyInThread: true });
    expect(sentReplies[4]!).toMatchObject({ msgType: 'text', messageId: 'om_s3f_6th_after_complete', replyInThread: true });

    // 3) Exact byte boundary 65536 (persisted, 0 reject notices) vs 65537 (rejected with 1 visible notice, NO 0-held card!)
    //    Tested on regular group main timeline (`replyInThread: false`) in English locale (`cli_e2e_std3_en`)!
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3_en', chatId, chatType: 'group', rootId: undefined, peerKey: peer,
      messageId: 'om_s3b_r1', data: { id: 'b_r1' }, primary: false, replyInThread: false,
    })).toBe(true);
    getBotRoundGuardStore(tempDir).recordEffectiveReply({
      appId: 'cli_e2e_std3_en', triggerMessageId: 'om_s3b_r1', replyMessageId: 'om_s3b_rep1',
    });
    const over64kPayload = makeSizedPayload('om_s3b_65537', undefined, BOT_ROUND_MAX_HELD_PAYLOAD_BYTES + 1);
    const exact64kPayload = makeSizedPayload('om_s3b_65536', undefined, BOT_ROUND_MAX_HELD_PAYLOAD_BYTES);

    // 65537 bytes as sole trigger -> reject_unpersisted, 0 cards, 1 visible EN notice on main timeline (`replyInThread: false`)!
    let overOut: unknown;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3_en', chatId, chatType: 'group', rootId: undefined, peerKey: peer,
      messageId: 'om_s3b_65537', data: over64kPayload, primary: false, replyInThread: false,
      onOutcome: o => { overOut = o; },
    })).toBe(false);
    expect(overOut).toEqual({ kind: 'rejected', reason: 'bot_round_payload_too_large' });
    expect(sentReplies).toHaveLength(6);
    expect(sentReplies[5]!).toMatchObject({
      appId: 'cli_e2e_std3_en',
      messageId: 'om_s3b_65537',
      msgType: 'text',
      replyInThread: false,
    });
    expect(sentReplies[5]!.content).toContain('64 KiB');
    expect(sentReplies[5]!.content).toContain('not saved');
    expect(sentReplies[5]!.content).toContain('resend');
    expect(sentReplies[5]!.content).not.toContain(secretCanary);
    expect(sentReplies[5]!.content).not.toContain('<at');
    expect(sentReplies[5]!.content).not.toContain('@');
    expect(getBotRoundGuardStore(tempDir).inspectBucket('cli_e2e_std3_en', chatId, undefined, peer)?.pendingNonce).toBeNull();
    // Duplicate webhook of 65537 -> 0 duplicate notices!
    await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3_en', chatId, chatType: 'group', rootId: undefined, peerKey: peer,
      messageId: 'om_s3b_65537', data: over64kPayload, primary: false, replyInThread: false,
    });
    expect(sentReplies).toHaveLength(6);

    // 65536 bytes exact -> persisted cleanly on confirm card with ZERO reject notices!
    let exactOut: unknown;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_std3_en', chatId, chatType: 'group', rootId: undefined, peerKey: peer,
      messageId: 'om_s3b_65536', data: exact64kPayload, primary: false, replyInThread: false,
      onOutcome: o => { exactOut = o; },
    })).toBe(false);
    expect(exactOut).toEqual({ kind: 'held', reason: 'bot_round_held_pending_confirmation' });
    expect(sentReplies).toHaveLength(7);
    expect(sentReplies[6]!).toMatchObject({
      appId: 'cli_e2e_std3_en',
      messageId: 'om_s3b_65536',
      msgType: 'interactive',
      replyInThread: false,
    });

    // 4) Non-recursion proof: feeding emitted standalone reject notice back into processMessageEvent
    //    as BOTH self-echo AND peer-bot message causes ZERO dispatches and ZERO further replies!
    const recursiveDispatches: string[] = [];
    const rtCheck = createLarkEventDispatcherRuntime('cli_e2e_std3', 'sec', {
      handleNewTopic: async (d: any) => { recursiveDispatches.push(String(d?.message?.message_id)); },
      handleThreadReply: async (d: any) => { recursiveDispatches.push(String(d?.message?.message_id)); },
      handleReaction: async () => {},
      handleCardAction: async () => ({}),
      handleBotAddedToChat: async () => {},
      handleChatDisbanded: async () => {},
      handleMessageRecalled: async () => {},
      handleMessageUpdated: async () => {},
      isSessionOwner: () => false,
      getSessionChatId: () => undefined,
      resolveDurableSession: () => ({ sessionId: 's_rec', larkAppId: 'cli_e2e_std3', chatId, anchor: rootC, scope: 'thread', status: 'active' }),
    } as any);
    try {
      const repliesBeforeEcho = sentReplies.length;
      for (const [msgId, senderOpenId, senderAppId] of [
        ['om_echo_self', 'ou_self_std3', 'cli_e2e_std3'],
        ['om_echo_peer', 'ou_peer_std3', peer],
      ] as const) {
        await rtCheck.processDurableMessage(
          {
            larkAppId: 'cli_e2e_std3',
            eventId: `ev:${msgId}`,
            eventType: 'lark.im.message.receive_v1',
            partitionKey: `thread:${chatId}:${rootC}`,
            data: {
              sender: { sender_type: 'app', sender_id: { open_id: senderOpenId, app_id: senderAppId } },
              message: {
                message_id: msgId,
                chat_id: chatId,
                chat_type: 'group',
                root_id: rootC,
                thread_id: `omt_${rootC}`,
                message_type: 'text',
                content: JSON.stringify({ text: confirmRejectNotice.content }),
                create_time: String(Date.now()),
              },
            },
          },
          { claim: { event: { eventId: `ev:${msgId}`, partitionKey: `thread:${chatId}:${rootC}`, createdAt: Date.now() }, attempts: 1 } as any, signal: new AbortController().signal } as any,
        );
      }
      expect(recursiveDispatches).toEqual([]);
      expect(sentReplies).toHaveLength(repliesBeforeEcho);
    } finally {
      rtCheck.close();
    }
  });

  it('Review 6525994533 Item 1 E2E: standalone replay never ACKs/deletes on storage failure, explicit non-admission, unknown outcome, or throw; recovers strictly once and rejects expired/revoked/stopped/human-reset', async () => {
    setupBot('cli_e2e_6525_1', {
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    getBot('cli_e2e_6525_1').botOpenId = 'ou_self_6525_1';

    const chatId = 'oc_e2e_6525_1';
    const peer = 'cli_peer_6525_1';
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const makePayload = (rootId: string, msgId: string, ts: number) => ({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_6525_1', app_id: peer } },
      message: {
        message_id: msgId, chat_id: chatId, chat_type: 'group', root_id: rootId, thread_id: `omt_${rootId}`,
        message_type: 'text', content: JSON.stringify({ text: `@_user_1 ${msgId}` }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_self_6525_1' }, name: 'cli_e2e_6525_1' }],
        create_time: String(ts),
      },
    });
    const seedApproved = (rootId: string, prefix: string) => {
      const now = Date.now();
      const s = getBotRoundGuardStore(tempDir);
      s.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_1', chatId, rootId, peerKey: peer, peerAppId: peer, messageId: `${prefix}_m1`, policy: p1, now: now - 100 });
      s.recordEffectiveReply({ appId: 'cli_e2e_6525_1', triggerMessageId: `${prefix}_m1`, replyMessageId: `${prefix}_r1`, now: now - 90 });
      const payload = makePayload(rootId, `${prefix}_m2`, now - 80);
      const ev = s.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_1', chatId, rootId, peerKey: peer, peerAppId: peer, messageId: `${prefix}_m2`, policy: p1, payload, now: now - 80 });
      if (ev.decision !== 'confirm_new') throw new Error(`unexpected ${ev.decision}`);
      s.attachPendingCardMessageId('cli_e2e_6525_1', chatId, ev.topicKey, ev.peerKey, ev.nonce, `${prefix}_card`);
      s.resolveConfirmAction({
        appId: 'cli_e2e_6525_1', chatId, topicKey: ev.topicKey, peerKey: ev.peerKey, nonce: ev.nonce,
        action: 'continue', cardMessageId: `${prefix}_card`, currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1,
        operatorUnionId: 'on_admin', now: now - 70,
      });
      return { nonce: ev.nonce, messageId: `${prefix}_m2` };
    };

    let handlerBehavior: 'admit' | 'non_admit' | 'unknown' | 'throw' = 'admit';
    const dispatched: string[] = [];
    const handlers: any = {
      handleNewTopic: async () => {},
      handleThreadReply: async (data: any, ctx: any) => {
        if (handlerBehavior === 'throw') throw new Error('simulated_worker_dispatch_error');
        if (handlerBehavior === 'non_admit') {
          if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: false };
          return;
        }
        if (handlerBehavior === 'unknown') return;
        if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: true };
        dispatched.push(String(data?.message?.message_id ?? ''));
      },
      handleReaction: async () => {},
      handleCardAction: async () => ({}),
      handleBotAddedToChat: async () => {},
      handleChatDisbanded: async () => {},
      handleMessageRecalled: async () => {},
      handleMessageUpdated: async () => {},
      isSessionOwner: () => false,
      getSessionChatId: () => undefined,
    };
    const rt = createLarkEventDispatcherRuntime('cli_e2e_6525_1', 'sec', handlers, 'feishu');
    try {
      // 1) Storage open failure during standalone admission -> retained, 0 dispatches -> heals & dispatches ONCE!
      const sStorage = seedApproved('om_t_st', 'om_st');
      const badDir = join(tempDir, 'bad_db_dir');
      mkdirSync(join(badDir, BOT_ROUND_GUARD_DB_FILENAME), { recursive: true });
      const origDir = tempDir;
      const recStorageFail = await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_6525_1', dataDir: origDir, nonce: sStorage.nonce,
        isReady: () => true, suppressOnlineRetrySchedule: true,
        replayMessageEvent: async (payload, meta) => {
          tempDir = badDir;
          try {
            return await handlers.resumeBotRoundMessage(payload, meta);
          } finally {
            tempDir = origDir;
          }
        },
      });
      expect(recStorageFail).toEqual({ ready: true, claimed: 1, replayed: 0, failed: 1 });
      expect(dispatched).toEqual([]);
      expect(getBotRoundGuardStore(tempDir).countHeldMessages('cli_e2e_6525_1', sStorage.nonce)).toBe(1);

      // Simulate restart after storage recovers -> dispatches strictly ONCE!
      __resetBotRoundGuardStoresForTest();
      const recStorageHealed = await recoverPendingBotRoundStateOnStartup({
        appId: 'cli_e2e_6525_1', dataDir: tempDir,
        isReady: () => true, suppressOnlineRetrySchedule: true,
        replayMessageEvent: (payload, meta) => handlers.resumeBotRoundMessage(payload, meta),
      });
      expect(recStorageHealed.replayed).toBe(1);
      expect(dispatched).toEqual([sStorage.messageId]);
      expect(getBotRoundGuardStore(tempDir).countHeldMessages('cli_e2e_6525_1', sStorage.nonce)).toBe(0);

      // 2) Explicit non-admission, unknown return, and thrown handler error ALL retain row & release in-flight slot!
      const sRetry = seedApproved('om_t_rt', 'om_rt');
      for (const beh of ['non_admit', 'unknown', 'throw'] as const) {
        handlerBehavior = beh;
        const r = await recoverApprovedBotRoundHeldMessages({
          appId: 'cli_e2e_6525_1', dataDir: tempDir, nonce: sRetry.nonce,
          isReady: () => true, suppressOnlineRetrySchedule: true,
          replayMessageEvent: (payload, meta) => handlers.resumeBotRoundMessage(payload, meta),
        });
        expect(r).toEqual({ ready: true, claimed: 1, replayed: 0, failed: 1 });
        expect(getBotRoundGuardStore(tempDir).countHeldMessages('cli_e2e_6525_1', sRetry.nonce)).toBe(1);
        expect(getBotRoundGuardStore(tempDir).countInFlightTurns('cli_e2e_6525_1', chatId, 'om_t_rt', peer)).toBe(0);
      }
      handlerBehavior = 'admit';
      const rOk = await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_6525_1', dataDir: tempDir, nonce: sRetry.nonce,
        isReady: () => true, suppressOnlineRetrySchedule: true,
        replayMessageEvent: (payload, meta) => handlers.resumeBotRoundMessage(payload, meta),
      });
      expect(rOk).toEqual({ ready: true, claimed: 1, replayed: 1, failed: 0 });
      expect(dispatched.filter(id => id === sRetry.messageId)).toHaveLength(1);
      expect(getBotRoundGuardStore(tempDir).countHeldMessages('cli_e2e_6525_1', sRetry.nonce)).toBe(0);

      // 3) Negative controls: revoked sender, human reset, and stopped topic MUST NOT dispatch!
      const sHuman = seedApproved('om_t_hr', 'om_hr');
      getBotRoundGuardStore(tempDir).resetTopicOnHumanMessage({
        appId: 'cli_e2e_6525_1', chatId, rootId: 'om_t_hr', humanUnionId: 'on_admin',
      });
      const rHr = await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_6525_1', dataDir: tempDir, nonce: sHuman.nonce,
        isReady: () => true, suppressOnlineRetrySchedule: true,
        replayMessageEvent: (payload, meta) => handlers.resumeBotRoundMessage(payload, meta),
      });
      expect(rHr.replayed).toBe(0);
      expect(dispatched.filter(id => id === sHuman.messageId)).toHaveLength(0);

      const sRevoked = seedApproved('om_t_rv', 'om_rv');
      getBot('cli_e2e_6525_1').config.blockedUsers = ['ou_peer_6525_1'];
      getBot('cli_e2e_6525_1').resolvedBlockedUsers = ['ou_peer_6525_1'];
      const rRv = await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_6525_1', dataDir: tempDir, nonce: sRevoked.nonce,
        isReady: () => true, suppressOnlineRetrySchedule: true,
        replayMessageEvent: (payload, meta) => handlers.resumeBotRoundMessage(payload, meta),
      });
      expect(rRv).toEqual({ ready: true, claimed: 0, replayed: 0, failed: 0 });
      expect(dispatched.filter(id => id === sRevoked.messageId)).toHaveLength(0);
      expect(getBotRoundGuardStore(tempDir).countHeldMessages('cli_e2e_6525_1', sRevoked.nonce)).toBe(0);
    } finally {
      rt.close();
    }
  });

  it('Review 6525994533 Item 2 E2E: under-budget confirm_overflow after unanswered turn release or restart immediately gets explicit confirm card with zero new traffic, FIFO order, no budget inflation, and duplicate-click safety', async () => {
    setupBot('cli_e2e_6525_2', {
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 2 } },
    });
    getBot('cli_e2e_6525_2').botOpenId = 'ou_self_6525_2';

    const chatId = 'oc_e2e_6525_2';
    const rootId = 'om_root_6525_2';
    const peer = 'cli_peer_6525_2';
    const makeEv = (msgId: string) => ({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_6525_2', app_id: peer } },
      message: {
        message_id: msgId, chat_id: chatId, chat_type: 'group', root_id: rootId, thread_id: `omt_${rootId}`,
        message_type: 'text', content: JSON.stringify({ text: `@_user_1 ${msgId}` }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_self_6525_2' }, name: 'cli_e2e_6525_2' }],
      },
    });
    const store = getBotRoundGuardStore(tempDir);

    // Reach 2/2 limit
    for (let i = 1; i <= 2; i++) {
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_2', chatId, chatType: 'group', rootId, peerKey: peer,
        messageId: `om_i2_r${i}`, data: makeEv(`om_i2_r${i}`), primary: false, replyInThread: true,
      })).toBe(true);
      store.recordEffectiveReply({ appId: 'cli_e2e_6525_2', triggerMessageId: `om_i2_r${i}`, replyMessageId: `om_i2_rep${i}` });
    }
    // Hold 4 messages [M3, M4, M5, M6] -> emits Card #1
    for (const id of ['om_i2_m3', 'om_i2_m4', 'om_i2_m5', 'om_i2_m6']) {
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_2', chatId, chatType: 'group', rootId, peerKey: peer,
        messageId: id, data: makeEv(id), primary: false, replyInThread: true,
      })).toBe(false);
    }
    expect(sentReplies).toHaveLength(1);
    const card1 = JSON.parse(sentReplies[0]!.content);
    const card1Continue = card1.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_CONTINUE_ACTION);

    const replayed: string[] = [];
    const replayAndAdmit = async (payload: any) => {
      const msgId = String(payload?.message?.message_id ?? '');
      replayed.push(msgId);
      const ok = await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_2', chatId, chatType: 'group', rootId, peerKey: peer,
        messageId: msgId, data: payload, primary: false, replyInThread: true,
      });
      return ok ? { kind: 'admitted' as const } : { kind: 'retry' as const, reason: 'not_admitted' };
    };
    const cardDeps = {
      activeSessions: new Map(),
      sessionReply: async () => 'om_unused',
      lastRepoScan: new Map(),
      canReplayLocally: () => true,
      resumeBotRoundMessage: replayAndAdmit,
    } as unknown as CardHandlerDeps;

    // Click Continue (+2) on Card #1 -> approves & admits ONLY M3, M4; preserves [M5, M6] in confirm_overflow; NO premature Card #2 while in-flight!
    const click1 = await handleCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: chatId, open_message_id: 'om_sent_card_1' },
      open_message_id: 'om_sent_card_1',
      action: { value: card1Continue.value },
    }, cardDeps, 'cli_e2e_6525_2');
    expect(click1.header.template).toBe('green');
    expect(replayed).toEqual(['om_i2_m3', 'om_i2_m4']);
    expect(sentReplies).toHaveLength(1);

    // M3 completes (`3/4`), M4 releases without reply -> remaining budget 1, ZERO new traffic!
    store.recordEffectiveReply({ appId: 'cli_e2e_6525_2', triggerMessageId: 'om_i2_m3', replyMessageId: 'om_i2_rep3' });
    const rel4 = store.releaseAdmittedTurn({ appId: 'cli_e2e_6525_2', triggerMessageId: 'om_i2_m4' });
    expect(rel4.hasDeferredInFlight).toBe(true);

    // Drain immediately emits Confirm Card #2 targeting M5 (FIFO!) with zero auto-replay!
    const d2 = await drainDeferredBotRoundInFlight({
      appId: 'cli_e2e_6525_2', dataDir: tempDir, chatId, topicKey: rootId, peerKey: peer,
      isReady: () => true, replayMessageEvent: replayAndAdmit,
    });
    expect(d2).toEqual({ replayed: 0, notificationsSent: 1 });
    expect(sentReplies).toHaveLength(2);
    expect(sentReplies[1]!.messageId).toBe('om_i2_m5');
    expect(replayed).toEqual(['om_i2_m3', 'om_i2_m4']); // M5 & M6 NOT auto-dispatched!

    // Clicking Continue on Card #2 -> approves ONLY M5 (remaining budget 1, NO budget inflation!), keeps M6 in confirm_overflow!
    const card2 = JSON.parse(sentReplies[1]!.content);
    const card2Continue = card2.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_CONTINUE_ACTION);
    const click2 = await handleCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: chatId, open_message_id: 'om_sent_card_2' },
      open_message_id: 'om_sent_card_2',
      action: { value: card2Continue.value },
    }, cardDeps, 'cli_e2e_6525_2');
    expect(click2.header.template).toBe('green');
    expect(replayed).toEqual(['om_i2_m3', 'om_i2_m4', 'om_i2_m5']);
    expect(store.inspectBucket('cli_e2e_6525_2', chatId, rootId, peer)?.budgetRounds).toBe(4);
    // Duplicate click on Card #2 -> error toast, zero duplicate replay!
    const dupClick2 = await handleCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: chatId, open_message_id: 'om_sent_card_2' },
      open_message_id: 'om_sent_card_2',
      action: { value: card2Continue.value },
    }, cardDeps, 'cli_e2e_6525_2');
    expect(dupClick2).toMatchObject({ toast: { type: 'error' } });
    expect(replayed).toEqual(['om_i2_m3', 'om_i2_m4', 'om_i2_m5']);

    // Restart with M5 released without reply & ZERO new traffic -> startup recovery surfaces Card #3 for M6!
    store.releaseAdmittedTurn({ appId: 'cli_e2e_6525_2', triggerMessageId: 'om_i2_m5' });
    __resetBotRoundGuardStoresForTest();
    const boot = await recoverPendingBotRoundStateOnStartup({
      appId: 'cli_e2e_6525_2', dataDir: tempDir,
      isReady: () => true, replayMessageEvent: replayAndAdmit,
    });
    expect(boot.notificationsSent).toBe(1);
    expect(sentReplies).toHaveLength(3);
    expect(sentReplies[2]!.messageId).toBe('om_i2_m6');
  });

  it('Review 6525994533 Item 3 E2E: standalone confirm card, pause notice, and replay transient failures retry online with bounded backoff and zero new traffic, respect invalidation/close/primary/peer isolation', async () => {
    vi.useFakeTimers();
    try {
      setupBot('cli_e2e_6525_3c', {
        allowedUsers: ['ou_admin'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
      });
      setupBot('cli_e2e_6525_3p', {
        allowedUsers: ['ou_admin'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'pause', maxRounds: 1 } },
      });
      setupBot('cli_e2e_6525_3r', {
        allowedUsers: ['ou_admin'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
      });
      setupBot('cli_e2e_6525_3pri', {
        allowedUsers: ['ou_admin'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
      });
      for (const id of ['cli_e2e_6525_3c', 'cli_e2e_6525_3p', 'cli_e2e_6525_3r', 'cli_e2e_6525_3pri']) {
        getBot(id).botOpenId = `ou_self_${id}`;
      }

      const chatId = 'oc_e2e_6525_3';
      const peer = 'cli_peer_6525_3';
      const makeEv = (appId: string, rootId: string, msgId: string) => ({
        sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer_6525_3', app_id: peer } },
        message: {
          message_id: msgId, chat_id: chatId, chat_type: 'group', root_id: rootId, thread_id: `omt_${rootId}`,
          message_type: 'text', content: JSON.stringify({ text: `@_user_1 ${msgId}` }),
          mentions: [{ key: '@_user_1', id: { open_id: `ou_self_${appId}` }, name: appId }],
        },
      });
      const store = getBotRoundGuardStore(tempDir);

      // 1) Standalone confirm card transient failure -> recovers strictly ONCE at +2s with ZERO new messages!
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_3c', chatId, chatType: 'group', rootId: 'om_t3c', peerKey: peer,
        messageId: 'om_3c_1', data: makeEv('cli_e2e_6525_3c', 'om_t3c', 'om_3c_1'), primary: false, replyInThread: true,
      })).toBe(true);
      store.recordEffectiveReply({ appId: 'cli_e2e_6525_3c', triggerMessageId: 'om_3c_1', replyMessageId: 'om_3c_r1' });
      replyControl.failRemaining = 1;
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_3c', chatId, chatType: 'group', rootId: 'om_t3c', peerKey: peer,
        messageId: 'om_3c_2', data: makeEv('cli_e2e_6525_3c', 'om_t3c', 'om_3c_2'), primary: false, replyInThread: true,
      })).toBe(false);
      expect(sentReplies).toHaveLength(0);
      expect(store.inspectBucket('cli_e2e_6525_3c', chatId, 'om_t3c', peer)?.pendingCardState).toBe('pending');
      expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3c', tempDir)).toBe(1);

      await vi.advanceTimersByTimeAsync(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS - 1);
      expect(sentReplies).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(sentReplies).toHaveLength(1);
      expect(sentReplies[0]!.msgType).toBe('interactive');
      expect(sentReplies[0]!.messageId).toBe('om_3c_2');
      expect(store.inspectBucket('cli_e2e_6525_3c', chatId, 'om_t3c', peer)?.pendingCardState).toBe('sent');
      expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3c', tempDir)).toBe(0);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(sentReplies).toHaveLength(1); // strictly ONCE!

      // 2) Standalone pause notice empty-receipt + throw -> recovers strictly ONCE at +2s + +4s with ZERO new messages!
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_3p', chatId, chatType: 'group', rootId: 'om_t3p', peerKey: peer,
        messageId: 'om_3p_1', data: makeEv('cli_e2e_6525_3p', 'om_t3p', 'om_3p_1'), primary: false, replyInThread: true,
      })).toBe(true);
      store.recordEffectiveReply({ appId: 'cli_e2e_6525_3p', triggerMessageId: 'om_3p_1', replyMessageId: 'om_3p_r1' });
      replyControl.returnEmptyRemaining = 1;
      replyControl.failRemaining = 1;
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_3p', chatId, chatType: 'group', rootId: 'om_t3p', peerKey: peer,
        messageId: 'om_3p_2', data: makeEv('cli_e2e_6525_3p', 'om_t3p', 'om_3p_2'), primary: false, replyInThread: true,
      })).toBe(false);
      expect(sentReplies).toHaveLength(1);
      expect(store.inspectBucket('cli_e2e_6525_3p', chatId, 'om_t3p', peer)?.pauseNoticeState).toBe('pending');
      await vi.advanceTimersByTimeAsync(computeBotRoundOnlineRetryDelayMs(0)); // retry 1 -> empty receipt
      expect(sentReplies).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(computeBotRoundOnlineRetryDelayMs(1)); // retry 2 -> succeeds!
      expect(sentReplies).toHaveLength(2);
      expect(sentReplies[1]!.msgType).toBe('text');
      expect(sentReplies[1]!.messageId).toBe('om_3p_2');
      expect(store.inspectBucket('cli_e2e_6525_3p', chatId, 'om_t3p', peer)?.pauseNoticeState).toBe('sent');
      expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3p', tempDir)).toBe(0);

      // 3) Standalone approved replay transient failure -> recovers strictly ONCE at +2s with ZERO new messages!
      let failOnce = true;
      const replayedOnline: string[] = [];
      const h3r: any = {
        handleNewTopic: async () => {},
        handleThreadReply: async (data: any, ctx: any) => {
          if (failOnce) {
            failOnce = false;
            if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: false };
            return;
          }
          if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: true };
          replayedOnline.push(String(data?.message?.message_id ?? ''));
        },
        handleReaction: async () => {}, handleCardAction: async () => ({}),
        handleBotAddedToChat: async () => {}, handleChatDisbanded: async () => {},
        handleMessageRecalled: async () => {}, handleMessageUpdated: async () => {},
        isSessionOwner: () => false, getSessionChatId: () => undefined,
      };
      const rt3r = createLarkEventDispatcherRuntime('cli_e2e_6525_3r', 'sec', h3r, 'feishu');
      try {
        const p1 = { mode: 'confirm' as const, maxRounds: 1 };
        store.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_3r', chatId, rootId: 'om_t3r', peerKey: peer, peerAppId: peer, messageId: 'om_3r_1', policy: p1 });
        store.recordEffectiveReply({ appId: 'cli_e2e_6525_3r', triggerMessageId: 'om_3r_1', replyMessageId: 'om_3r_rep1' });
        const ev3r = store.evaluateInboundBotTrigger({
          appId: 'cli_e2e_6525_3r', chatId, rootId: 'om_t3r', peerKey: peer, peerAppId: peer,
          messageId: 'om_3r_2', policy: p1, payload: makeEv('cli_e2e_6525_3r', 'om_t3r', 'om_3r_2'),
        });
        if (ev3r.decision !== 'confirm_new') throw new Error('expected confirm_new');
        store.attachPendingCardMessageId('cli_e2e_6525_3r', chatId, ev3r.topicKey, ev3r.peerKey, ev3r.nonce, 'om_card_3r');
        store.resolveConfirmAction({
          appId: 'cli_e2e_6525_3r', chatId, topicKey: ev3r.topicKey, peerKey: ev3r.peerKey, nonce: ev3r.nonce,
          action: 'continue', cardMessageId: 'om_card_3r', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1,
          operatorUnionId: 'on_admin',
        });
        const recFail = await recoverApprovedBotRoundHeldMessages({
          appId: 'cli_e2e_6525_3r', dataDir: tempDir, nonce: ev3r.nonce,
          isReady: () => true,
          replayMessageEvent: (payload, meta) => h3r.resumeBotRoundMessage(payload, meta),
        });
        expect(recFail).toEqual({ ready: true, claimed: 1, replayed: 0, failed: 1 });
        expect(replayedOnline).toEqual([]);
        await vi.advanceTimersByTimeAsync(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
        expect(replayedOnline).toEqual(['om_3r_2']);
        expect(store.countHeldMessages('cli_e2e_6525_3r', ev3r.nonce)).toBe(0);
        expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3r', tempDir)).toBe(0);

        // 4) Close / human-reset cancellation: MUST send ZERO cards after human reset or runtime.close()!
        store.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_3r', chatId, rootId: 'om_t3_hr', peerKey: peer, peerAppId: peer, messageId: 'om_3hr_1', policy: p1 });
        store.recordEffectiveReply({ appId: 'cli_e2e_6525_3r', triggerMessageId: 'om_3hr_1', replyMessageId: 'om_3hr_rep1' });
        replyControl.failRemaining = 1;
        await admitBotRoundGuardIfNeeded({
          larkAppId: 'cli_e2e_6525_3r', chatId, chatType: 'group', rootId: 'om_t3_hr', peerKey: peer,
          messageId: 'om_3hr_2', data: makeEv('cli_e2e_6525_3r', 'om_t3_hr', 'om_3hr_2'), primary: false, replyInThread: true,
        });
        store.resetTopicOnHumanMessage({ appId: 'cli_e2e_6525_3r', chatId, rootId: 'om_t3_hr', humanUnionId: 'on_admin' });
        const repliesBeforeResetTick = sentReplies.length;
        await vi.advanceTimersByTimeAsync(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
        expect(sentReplies).toHaveLength(repliesBeforeResetTick); // 0 sends after human reset!

        // runtime.close() cancels scheduled retry timer immediately!
        store.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_3r', chatId, rootId: 'om_t3_cl', peerKey: peer, peerAppId: peer, messageId: 'om_3cl_1', policy: p1 });
        store.recordEffectiveReply({ appId: 'cli_e2e_6525_3r', triggerMessageId: 'om_3cl_1', replyMessageId: 'om_3cl_rep1' });
        replyControl.failRemaining = 1;
        await admitBotRoundGuardIfNeeded({
          larkAppId: 'cli_e2e_6525_3r', chatId, chatType: 'group', rootId: 'om_t3_cl', peerKey: peer,
          messageId: 'om_3cl_2', data: makeEv('cli_e2e_6525_3r', 'om_t3_cl', 'om_3cl_2'), primary: false, replyInThread: true,
        });
        expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3r', tempDir)).toBe(1);
        rt3r.close();
        expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3r', tempDir)).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(sentReplies).toHaveLength(repliesBeforeResetTick); // 0 sends after close!
      } finally {
        rt3r.close();
      }

      // 5) Persistent failure on standalone confirm card -> bounded at MAX_ATTEMPTS with ZERO busy-loop!
      store.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_3c', chatId, rootId: 'om_t3_persist', peerKey: peer, peerAppId: peer, messageId: 'om_3ps_1', policy: { mode: 'confirm', maxRounds: 1 } });
      store.recordEffectiveReply({ appId: 'cli_e2e_6525_3c', triggerMessageId: 'om_3ps_1', replyMessageId: 'om_3ps_r1' });
      replyControl.alwaysFail = true;
      const callsBeforePersist = replyControl.callCount;
      await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_3c', chatId, chatType: 'group', rootId: 'om_t3_persist', peerKey: peer,
        messageId: 'om_3ps_2', data: makeEv('cli_e2e_6525_3c', 'om_t3_persist', 'om_3ps_2'), primary: false, replyInThread: true,
      });
      for (let i = 0; i < BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS; i++) {
        await vi.advanceTimersByTimeAsync(computeBotRoundOnlineRetryDelayMs(i));
      }
      expect(replyControl.callCount - callsBeforePersist).toBe(1 + BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS);
      expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3c', tempDir)).toBe(0);
      await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
      expect(replyControl.callCount - callsBeforePersist).toBe(1 + BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS);
      replyControl.alwaysFail = false;

      // 6) Primary mode isolation: primary failure returns retry to Durable Inbox and schedules ZERO standalone timers!
      store.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_3pri', chatId, rootId: 'om_t3_pri', peerKey: peer, peerAppId: peer, messageId: 'om_3pri_1', policy: { mode: 'confirm', maxRounds: 1 } });
      store.recordEffectiveReply({ appId: 'cli_e2e_6525_3pri', triggerMessageId: 'om_3pri_1', replyMessageId: 'om_3pri_r1' });
      replyControl.failRemaining = 1;
      let priOut: unknown;
      await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_3pri', chatId, chatType: 'group', rootId: 'om_t3_pri', peerKey: peer,
        messageId: 'om_3pri_2', data: makeEv('cli_e2e_6525_3pri', 'om_t3_pri', 'om_3pri_2'), primary: true, replyInThread: true,
        onOutcome: o => { priOut = o; },
      });
      expect(priOut).toEqual({ kind: 'retry', reason: 'bot_round_confirm_card_send_failed' });
      expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3pri', tempDir)).toBe(0);

      // 7) Co-hosted peer coalescing & per-bot isolation + sender revocation before replay retry:
      //    - Bot A fails to send confirm card for pair (A <-> B) on topic om_t3_peer, then Bot B sends an active card
      //      BEFORE Bot A's +2s timer fires -> Bot A transitions to 'coalesced' and sends ZERO duplicate cards!
      //    - Stopping Bot A's scheduler does NOT cancel Bot B's independent retry timer on another topic!
      setupBot('cli_e2e_6525_3a', {
        allowedUsers: ['ou_admin'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
      });
      setupBot('cli_e2e_6525_3b', {
        allowedUsers: ['ou_admin'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
      });
      getBot('cli_e2e_6525_3a').botOpenId = 'ou_self_3a';
      getBot('cli_e2e_6525_3b').botOpenId = 'ou_self_3b';

      const p1Pair = { mode: 'confirm' as const, maxRounds: 1 };
      store.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_3a', chatId, rootId: 'om_t3_peer', peerKey: 'cli_e2e_6525_3b', peerAppId: 'cli_e2e_6525_3b', messageId: 'om_3pa_1', policy: p1Pair });
      store.recordEffectiveReply({ appId: 'cli_e2e_6525_3a', triggerMessageId: 'om_3pa_1', replyMessageId: 'om_3pa_r1' });
      replyControl.failRemaining = 1;
      await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_3a', chatId, chatType: 'group', rootId: 'om_t3_peer',
        peerKey: 'cli_e2e_6525_3b', peerAppId: 'cli_e2e_6525_3b',
        messageId: 'om_3pa_2', data: makeEv('cli_e2e_6525_3a', 'om_t3_peer', 'om_3pa_2'), primary: false, replyInThread: true,
      });
      expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3a', tempDir)).toBe(1);

      // Co-hosted peer B now completes 1/1 and sends its own active confirm card for (B <-> A) on the SAME topic!
      store.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_3b', chatId, rootId: 'om_t3_peer', peerKey: 'cli_e2e_6525_3a', peerAppId: 'cli_e2e_6525_3a', messageId: 'om_3pb_1', policy: p1Pair });
      store.recordEffectiveReply({ appId: 'cli_e2e_6525_3b', triggerMessageId: 'om_3pb_1', replyMessageId: 'om_3pb_r1' });
      await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_3b', chatId, chatType: 'group', rootId: 'om_t3_peer',
        peerKey: 'cli_e2e_6525_3a', peerAppId: 'cli_e2e_6525_3a',
        messageId: 'om_3pb_2', data: makeEv('cli_e2e_6525_3b', 'om_t3_peer', 'om_3pb_2'), primary: false, replyInThread: true,
      });
      const repliesAfterPeerBCard = sentReplies.length;
      // Bot A's retry fires at +2s -> sees peer B's active sent card -> coalesces with ZERO duplicate card!
      await vi.advanceTimersByTimeAsync(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
      expect(sentReplies).toHaveLength(repliesAfterPeerBCard);
      expect(store.inspectBucket('cli_e2e_6525_3a', chatId, 'om_t3_peer', 'cli_e2e_6525_3b')?.pendingCardState).toBe('coalesced');

      // Per-bot scheduler isolation: Bot B fails on another topic; stopping Bot A MUST NOT cancel Bot B's retry!
      store.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_3b', chatId, rootId: 'om_t3_iso', peerKey: peer, peerAppId: peer, messageId: 'om_3iso_1', policy: p1Pair });
      store.recordEffectiveReply({ appId: 'cli_e2e_6525_3b', triggerMessageId: 'om_3iso_1', replyMessageId: 'om_3iso_r1' });
      replyControl.failRemaining = 1;
      await admitBotRoundGuardIfNeeded({
        larkAppId: 'cli_e2e_6525_3b', chatId, chatType: 'group', rootId: 'om_t3_iso', peerKey: peer,
        messageId: 'om_3iso_2', data: makeEv('cli_e2e_6525_3b', 'om_t3_iso', 'om_3iso_2'), primary: false, replyInThread: true,
      });
      stopBotRoundOnlineRecovery('cli_e2e_6525_3a', tempDir);
      expect(getBotRoundOnlineRetryPendingCountForTest('cli_e2e_6525_3b', tempDir)).toBe(1);
      await vi.advanceTimersByTimeAsync(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
      expect(sentReplies).toHaveLength(repliesAfterPeerBCard + 1);
      expect(sentReplies.at(-1)!.appId).toBe('cli_e2e_6525_3b');
      expect(sentReplies.at(-1)!.messageId).toBe('om_3iso_2');

      // Sender revocation before replay backoff fires -> timer fires with ZERO dispatches and purges row!
      store.evaluateInboundBotTrigger({ appId: 'cli_e2e_6525_3b', chatId, rootId: 'om_t3_rev', peerKey: peer, peerAppId: peer, messageId: 'om_3rev_1', policy: p1Pair });
      store.recordEffectiveReply({ appId: 'cli_e2e_6525_3b', triggerMessageId: 'om_3rev_1', replyMessageId: 'om_3rev_r1' });
      const evRev = store.evaluateInboundBotTrigger({
        appId: 'cli_e2e_6525_3b', chatId, rootId: 'om_t3_rev', peerKey: peer, peerAppId: peer,
        messageId: 'om_3rev_2', policy: p1Pair, payload: makeEv('cli_e2e_6525_3b', 'om_t3_rev', 'om_3rev_2'),
      });
      if (evRev.decision !== 'confirm_new') throw new Error('expected confirm_new');
      store.attachPendingCardMessageId('cli_e2e_6525_3b', chatId, evRev.topicKey, evRev.peerKey, evRev.nonce, 'om_card_3rev');
      store.resolveConfirmAction({
        appId: 'cli_e2e_6525_3b', chatId, topicKey: evRev.topicKey, peerKey: evRev.peerKey, nonce: evRev.nonce,
        action: 'continue', cardMessageId: 'om_card_3rev', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1,
        operatorUnionId: 'on_admin',
      });
      let revDispatches = 0;
      await recoverApprovedBotRoundHeldMessages({
        appId: 'cli_e2e_6525_3b', dataDir: tempDir, nonce: evRev.nonce,
        isReady: () => true,
        replayMessageEvent: async () => {
          revDispatches += 1;
          return revDispatches === 1 ? { kind: 'retry', reason: 'transient' } : { kind: 'admitted' };
        },
      });
      expect(revDispatches).toBe(1);
      // Revoke sender BEFORE the +2s retry tick fires!
      getBot('cli_e2e_6525_3b').config.blockedUsers = ['ou_peer_6525_3'];
      getBot('cli_e2e_6525_3b').resolvedBlockedUsers = ['ou_peer_6525_3'];
      await vi.advanceTimersByTimeAsync(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
      expect(revDispatches).toBe(1); // ZERO dispatches after revocation!
      expect(store.countHeldMessages('cli_e2e_6525_3b', evRev.nonce)).toBe(0);
      stopBotRoundOnlineRecovery('cli_e2e_6525_3c', tempDir);
      stopBotRoundOnlineRecovery('cli_e2e_6525_3b', tempDir);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Review 6528000622 Item 2 (E2E): public confirm card flow enforces min(oldCardStep, liveMaxRounds) on hot raise & lower across local and paired co-hosted peer while preserving permissions, overflow, and idempotency', async () => {
    const appA = 'cli_e2e_6528_a';
    const appB = 'cli_e2e_6528_b';
    const appUnrelated = 'cli_e2e_6528_c';
    const chatId = 'oc_e2e_6528';
    const rootRaise = 'om_e2e_6528_raise';
    const rootLower = 'om_e2e_6528_lower';

    setupBot(appA, {
      allowedUsers: ['ou_admin_6528_a'],
      blockedUsers: ['ou_blocked_6528'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } },
    });
    setupBot(appB, {
      allowedUsers: ['ou_admin_6528_b'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } },
    });
    setupBot(appUnrelated, {
      allowedUsers: ['ou_admin_6528_c'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } },
    });
    writeBotAdminUnions(tempDir, appB, {
      fingerprint: adminListFingerprint(['ou_admin_6528_b']),
      admins: ['on_shared_admin_6528'],
      exact: true,
      updatedAt: Date.now(),
    });
    writeBotAdminUnions(tempDir, appUnrelated, {
      fingerprint: adminListFingerprint(['ou_admin_6528_c']),
      admins: ['on_shared_admin_6528'],
      exact: true,
      updatedAt: Date.now(),
    });

    const store = getBotRoundGuardStore(tempDir);
    const p10 = { mode: 'confirm' as const, maxRounds: 10 };
    const p20 = { mode: 'confirm' as const, maxRounds: 20 };
    const makePayload = (senderApp: string, rootId: string, mid: string) => ({
      sender: { sender_type: 'app', sender_id: { open_id: `ou_of_${senderApp}` }, app_id: senderApp },
      message: { message_id: mid, chat_id: chatId, chat_type: 'group', root_id: rootId, content: `{"text":"${mid}"}` },
    });

    // 1) Reach 20/20 on both A & B with maxRounds=10 (first 10 + Continue(+10) + next 10)
    for (let i = 1; i <= 10; i++) {
      store.evaluateInboundBotTrigger({ appId: appA, chatId, rootId: rootRaise, peerKey: appB, peerAppId: appB, messageId: `om_e2e_r_a_${i}`, policy: p10 });
      store.recordEffectiveReply({ appId: appA, triggerMessageId: `om_e2e_r_a_${i}`, replyMessageId: `om_e2e_r_ra_${i}` });
      store.evaluateInboundBotTrigger({ appId: appB, chatId, rootId: rootRaise, peerKey: appA, peerAppId: appA, messageId: `om_e2e_r_b_${i}`, policy: p10 });
      store.recordEffectiveReply({ appId: appB, triggerMessageId: `om_e2e_r_b_${i}`, replyMessageId: `om_e2e_r_rb_${i}` });
    }
    const initCard = store.evaluateInboundBotTrigger({ appId: appA, chatId, rootId: rootRaise, peerKey: appB, peerAppId: appB, messageId: 'om_e2e_r_init', policy: p10, payload: makePayload(appB, rootRaise, 'om_e2e_r_init') });
    if (initCard.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId(appA, chatId, rootRaise, appB, initCard.nonce, 'om_card_6528_init');
    store.resolveConfirmAction({
      appId: appA, chatId, topicKey: rootRaise, peerKey: appB, nonce: initCard.nonce,
      action: 'continue', cardMessageId: 'om_card_6528_init', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 10,
      coHostedPeers: [{ appId: appB, mode: 'confirm', maxRounds: 10 }],
    });
    for (let i = 11; i <= 20; i++) {
      store.evaluateInboundBotTrigger({ appId: appA, chatId, rootId: rootRaise, peerKey: appB, peerAppId: appB, messageId: `om_e2e_r_a_${i}`, policy: p10 });
      store.recordEffectiveReply({ appId: appA, triggerMessageId: `om_e2e_r_a_${i}`, replyMessageId: `om_e2e_r_ra_${i}` });
      store.evaluateInboundBotTrigger({ appId: appB, chatId, rootId: rootRaise, peerKey: appA, peerAppId: appA, messageId: `om_e2e_r_b_${i}`, policy: p10 });
      store.recordEffectiveReply({ appId: appB, triggerMessageId: `om_e2e_r_b_${i}`, replyMessageId: `om_e2e_r_rb_${i}` });
    }
    // Unrelated bot C also active in same chat/topic (isolation control)
    store.evaluateInboundBotTrigger({ appId: appUnrelated, chatId, rootId: rootRaise, peerKey: appA, peerAppId: appA, messageId: 'om_e2e_c_1', policy: p10 });
    store.recordEffectiveReply({ appId: appUnrelated, triggerMessageId: 'om_e2e_c_1', replyMessageId: 'om_e2e_c_r1' });

    // Trigger 21 via public admitBotRoundGuardIfNeeded -> sends real confirm card (+10); B coalesces
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: appA, chatId, chatType: 'group', rootId: rootRaise, peerKey: appB, peerAppId: appB, peerName: 'BotB',
      messageId: 'om_e2e_r_a_21', data: makePayload(appB, rootRaise, 'om_e2e_r_a_21'), primary: false, replyInThread: true,
    })).toBe(false);
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: appB, chatId, chatType: 'group', rootId: rootRaise, peerKey: appA, peerAppId: appA, peerName: 'BotA',
      messageId: 'om_e2e_r_b_21', data: makePayload(appA, rootRaise, 'om_e2e_r_b_21'), primary: false, replyInThread: true,
    })).toBe(false);
    expect(sentReplies).toHaveLength(1);
    const cardA = JSON.parse(sentReplies[0].content);
    const btnContinue = cardA.elements[1].actions.find((a: any) => a.value?.action === BOT_ROUND_CONTINUE_ACTION);
    expect(btnContinue).toBeDefined();
    const cardMsgId = store.inspectBucket(appA, chatId, rootRaise, appB)?.pendingCardMessageId;
    expect(cardMsgId).toBeTruthy();

    // Hot-raise live maxRounds 10 -> 20 on BOTH A and B BEFORE clicking Continue!
    getBot(appA).config.groupChatPolicy = { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 20 } };
    getBot(appB).config.groupChatPolicy = { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 20 } };

    const replayed: Array<{ appId: string; msgId: string }> = [];
    let admitReplayedInFlight = false;
    const deps = {
      activeSessions: new Map(),
      sessionReply: vi.fn(async () => 'om_x'),
      lastRepoScan: new Map(),
      canReplayLocally: () => true,
      resumeBotRoundMessage: async (_payload: unknown, meta: { larkAppId: string; messageId: string }) => {
        replayed.push({ appId: meta.larkAppId, msgId: meta.messageId });
        if (admitReplayedInFlight) {
          const peer = meta.larkAppId === appA ? appB : appA;
          const liveMax = meta.larkAppId === appA ? 2 : 20;
          store.evaluateInboundBotTrigger({
            appId: meta.larkAppId, chatId, rootId: rootLower, peerKey: peer, peerAppId: peer,
            messageId: meta.messageId, policy: { mode: 'confirm', maxRounds: liveMax },
          });
        }
        return { kind: 'admitted' as const };
      },
    } as unknown as CardHandlerDeps;

    // Unauthorized / blocked human rejected with zero budget mutation!
    const blockedRes = await handleCardAction({
      operator: { open_id: 'ou_blocked_6528', union_id: 'on_blocked_6528' },
      context: { open_chat_id: chatId, open_message_id: cardMsgId! },
      open_message_id: cardMsgId!,
      action: { value: btnContinue.value },
    }, deps, appA);
    expect(blockedRes).toMatchObject({ toast: { type: 'error' } });
    expect(replayed).toHaveLength(0);
    expect(store.inspectBucket(appA, chatId, rootRaise, appB)?.budgetRounds).toBe(20);

    // Authorized shared admin clicks Continue -> BOTH A and B receive +10 => budget=30 (NOT 40!), unrelated C untouched!
    const okRes = await handleCardAction({
      operator: { open_id: 'ou_admin_6528_a', union_id: 'on_shared_admin_6528' },
      context: { open_chat_id: chatId, open_message_id: cardMsgId! },
      open_message_id: cardMsgId!,
      action: { value: btnContinue.value },
    }, deps, appA);
    expect(okRes?.toast).toBeUndefined();
    expect(store.inspectBucket(appA, chatId, rootRaise, appB)).toMatchObject({ budgetRounds: 30, budgetPolicyMaxRounds: 20 });
    expect(store.inspectBucket(appB, chatId, rootRaise, appA)).toMatchObject({ budgetRounds: 30, budgetPolicyMaxRounds: 20 });
    expect(store.inspectBucket(appUnrelated, chatId, rootRaise, appA)?.budgetRounds).toBeNull();
    expect(replayed).toEqual([
      { appId: appA, msgId: 'om_e2e_r_a_21' },
      { appId: appB, msgId: 'om_e2e_r_b_21' },
    ]);

    // Duplicate click -> rejected, zero budget drift, zero extra replay!
    const dupRes = await handleCardAction({
      operator: { open_id: 'ou_admin_6528_a', union_id: 'on_shared_admin_6528' },
      context: { open_chat_id: chatId, open_message_id: cardMsgId! },
      open_message_id: cardMsgId!,
      action: { value: btnContinue.value },
    }, deps, appA);
    expect(dupRes).toMatchObject({ toast: { type: 'error' } });
    expect(store.inspectBucket(appA, chatId, rootRaise, appB)?.budgetRounds).toBe(30);
    expect(replayed).toHaveLength(2);

    // Runtime check: rounds 21..30 admitted under live maxRounds=20, round 31 triggers a fresh card!
    for (let i = 21; i <= 30; i++) {
      const mid = `om_e2e_r_a_${i}`;
      expect(await admitBotRoundGuardIfNeeded({
        larkAppId: appA, chatId, chatType: 'group', rootId: rootRaise, peerKey: appB, peerAppId: appB,
        messageId: mid, data: makePayload(appB, rootRaise, mid), primary: false, replyInThread: true,
      })).toBe(true);
      store.recordEffectiveReply({ appId: appA, triggerMessageId: mid, replyMessageId: `om_e2e_r_ra_${i}` });
    }
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: appA, chatId, chatType: 'group', rootId: rootRaise, peerKey: appB, peerAppId: appB,
      messageId: 'om_e2e_r_a_31', data: makePayload(appB, rootRaise, 'om_e2e_r_a_31'), primary: false, replyInThread: true,
    })).toBe(false);
    expect(sentReplies).toHaveLength(2);
    expect(store.inspectBucket(appA, chatId, rootRaise, appB)?.pendingMaxRounds).toBe(20);

    // 2) Hot-lowering local A (20 -> 2) while peer B stays 20 (each holds 4 msgs):
    //    BOTH A and B approve ONLY 2 msgs (budget=22, NOT 40 on B!) and preserve 2 overflow msgs each!
    for (let i = 1; i <= 20; i++) {
      store.evaluateInboundBotTrigger({ appId: appA, chatId, rootId: rootLower, peerKey: appB, peerAppId: appB, messageId: `om_e2e_l_a_${i}`, policy: p20 });
      store.recordEffectiveReply({ appId: appA, triggerMessageId: `om_e2e_l_a_${i}`, replyMessageId: `om_e2e_l_ra_${i}` });
      store.evaluateInboundBotTrigger({ appId: appB, chatId, rootId: rootLower, peerKey: appA, peerAppId: appA, messageId: `om_e2e_l_b_${i}`, policy: p20 });
      store.recordEffectiveReply({ appId: appB, triggerMessageId: `om_e2e_l_b_${i}`, replyMessageId: `om_e2e_l_rb_${i}` });
    }
    for (let k = 1; k <= 4; k++) {
      await admitBotRoundGuardIfNeeded({
        larkAppId: appA, chatId, chatType: 'group', rootId: rootLower, peerKey: appB, peerAppId: appB,
        messageId: `om_e2e_lh_a_${k}`, data: makePayload(appB, rootLower, `om_e2e_lh_a_${k}`), primary: false, replyInThread: true,
      });
      await admitBotRoundGuardIfNeeded({
        larkAppId: appB, chatId, chatType: 'group', rootId: rootLower, peerKey: appA, peerAppId: appA,
        messageId: `om_e2e_lh_b_${k}`, data: makePayload(appA, rootLower, `om_e2e_lh_b_${k}`), primary: false, replyInThread: true,
      });
    }
    const lowCardMsgId = store.inspectBucket(appA, chatId, rootLower, appB)?.pendingCardMessageId!;
    const lowCardNonce = store.inspectBucket(appA, chatId, rootLower, appB)?.pendingNonce!;
    // Lower A ONLY from 20 -> 2; keep B at 20!
    getBot(appA).config.groupChatPolicy = { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 2 } };
    replayed.length = 0;
    admitReplayedInFlight = true;

    const lowRes = await handleCardAction({
      operator: { open_id: 'ou_admin_6528_a', union_id: 'on_shared_admin_6528' },
      context: { open_chat_id: chatId, open_message_id: lowCardMsgId },
      open_message_id: lowCardMsgId,
      action: {
        value: {
          action: BOT_ROUND_CONTINUE_ACTION,
          app_id: appA,
          chat_id: chatId,
          topic_key: rootLower,
          peer_key: appB,
          nonce: lowCardNonce,
        },
      },
    }, deps, appA);
    expect(lowRes?.toast).toBeUndefined();
    expect(store.inspectBucket(appA, chatId, rootLower, appB)).toMatchObject({ budgetRounds: 22, budgetPolicyMaxRounds: 2 });
    expect(store.inspectBucket(appB, chatId, rootLower, appA)).toMatchObject({ budgetRounds: 22, budgetPolicyMaxRounds: 20 });
    expect(replayed).toEqual([
      { appId: appA, msgId: 'om_e2e_lh_a_1' },
      { appId: appA, msgId: 'om_e2e_lh_a_2' },
      { appId: appB, msgId: 'om_e2e_lh_b_1' },
      { appId: appB, msgId: 'om_e2e_lh_b_2' },
    ]);
    expect(store.countConfirmOverflowMessages(appA, chatId, rootLower, appB)).toBe(2);
    expect(store.countConfirmOverflowMessages(appB, chatId, rootLower, appA)).toBe(2);
  });

  it('Review 6528000622 Item 2 (E2E durable-primary): retries transiently failed Continue enqueuePrimary online with zero new traffic, delivers strictly once, preserves overflow, and respects revocation, human reset, and runtime close', async () => {
    vi.useFakeTimers();
    try {
      const appId = 'cli_e2e_6528_pri';
      const chatId = 'oc_e2e_6528_pri';
      const peer = 'cli_peer_pri';
      const p1 = { mode: 'confirm' as const, maxRounds: 1 };
      setupBot(appId, {
        allowedUsers: ['ou_admin_pri'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: p1 },
      });
      const store = getBotRoundGuardStore(tempDir);
      const makeEv = (rootId: string, mid: string, senderOpenId = 'ou_peer_pri') => ({
        sender: { sender_type: 'app', sender_id: { open_id: senderOpenId }, app_id: peer },
        message: { message_id: mid, chat_id: chatId, chat_type: 'group', root_id: rootId, content: `{"text":"${mid}"}` },
      });

      const enqueuedEvents: Array<{ eventId: string; msgId: string }> = [];
      let failAttemptsRemaining = 2; // 1st fails with false (click), 2nd throws (+2s), 3rd succeeds (+4s)!
      const handlersObj: any = {
        onMessage: async () => {},
        onCardAction: async () => undefined,
      };
      const rt = createLarkEventDispatcherRuntime(appId, 'sec', handlersObj, 'feishu', undefined, {
        enqueuePrimary: async (entry: { eventId: string; data: any }) => {
          if (failAttemptsRemaining > 0) {
            failAttemptsRemaining -= 1;
            if (failAttemptsRemaining === 0) throw new Error('simulated_primary_inbox_busy');
            return false;
          }
          enqueuedEvents.push({ eventId: entry.eventId, msgId: entry.data?.message?.message_id });
          return true;
        },
      });
      const cardDeps = {
        activeSessions: new Map(),
        sessionReply: vi.fn(async () => 'om_x'),
        lastRepoScan: new Map(),
        resumeBotRoundMessage: handlersObj.resumeBotRoundMessage,
      } as unknown as CardHandlerDeps;

      try {
        // 1) Transient primary enqueue failure on Continue (+1) with [M1, M2] held:
        //    recovers online with zero new traffic, enqueues M1 strictly once with deterministic eventId,
        //    preserves M2 in confirm_overflow (no premature Card #2!), and cleans up timers.
        const rootOk = 'om_pri_t_ok';
        const now0 = Date.now();
        store.evaluateInboundBotTrigger({ appId, chatId, rootId: rootOk, peerKey: peer, peerAppId: peer, messageId: 'om_p_r1', policy: p1, now: now0 });
        store.recordEffectiveReply({ appId, triggerMessageId: 'om_p_r1', replyMessageId: 'om_p_rep1', now: now0 + 1 });
        const cOk = store.evaluateInboundBotTrigger({ appId, chatId, rootId: rootOk, peerKey: peer, peerAppId: peer, messageId: 'om_p_m1', policy: p1, payload: makeEv(rootOk, 'om_p_m1'), now: now0 + 2 });
        if (cOk.decision !== 'confirm_new') throw new Error('expected confirm_new');
        store.attachPendingCardMessageId(appId, chatId, rootOk, peer, cOk.nonce, 'om_card_pri_ok');
        store.evaluateInboundBotTrigger({ appId, chatId, rootId: rootOk, peerKey: peer, peerAppId: peer, messageId: 'om_p_m2', policy: p1, payload: makeEv(rootOk, 'om_p_m2'), now: now0 + 3 });

        await handleCardAction({
          operator: { open_id: 'ou_admin_pri', union_id: 'on_admin_pri' },
          context: { open_chat_id: chatId, open_message_id: 'om_card_pri_ok' },
          open_message_id: 'om_card_pri_ok',
          action: { value: { action: BOT_ROUND_CONTINUE_ACTION, app_id: appId, chat_id: chatId, topic_key: rootOk, peer_key: peer, nonce: cOk.nonce } },
        }, cardDeps, appId);

        expect(enqueuedEvents).toHaveLength(0);
        expect(store.countHeldMessages(appId, cOk.nonce)).toBe(1);
        expect(store.countConfirmOverflowMessages(appId, chatId, rootOk, peer)).toBe(1);
        expect(getBotRoundOnlineRetryPendingCountForTest(appId, tempDir)).toBe(1);

        // Retry #1 (+2s): throws -> retained for next backoff
        await vi.advanceTimersByTimeAsync(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
        expect(enqueuedEvents).toHaveLength(0);
        expect(store.countHeldMessages(appId, cOk.nonce)).toBe(1);
        expect(getBotRoundOnlineRetryPendingCountForTest(appId, tempDir)).toBe(1);

        // Retry #2 (+4s): succeeds strictly once! M1 ACKed, M2 stays in confirm_overflow (no premature Card #2!), timer cleared!
        const repliesBefore = sentReplies.length;
        await vi.advanceTimersByTimeAsync(computeBotRoundOnlineRetryDelayMs(1));
        expect(enqueuedEvents).toEqual([{
          eventId: `im.message.receive_v1:bot-round-resume:${appId}:om_p_m1`,
          msgId: 'om_p_m1',
        }]);
        expect(store.countHeldMessages(appId, cOk.nonce)).toBe(0);
        expect(store.countConfirmOverflowMessages(appId, chatId, rootOk, peer)).toBe(1);
        expect(sentReplies).toHaveLength(repliesBefore); // no premature Card #2 before primary inbox consumes M1!
        expect(getBotRoundOnlineRetryPendingCountForTest(appId, tempDir)).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(enqueuedEvents).toHaveLength(1);

        // 2) Human reset BEFORE primary retry fires -> drops stale row with ZERO enqueuePrimary calls!
        const rootReset = 'om_pri_t_reset';
        const now1 = Date.now();
        store.evaluateInboundBotTrigger({ appId, chatId, rootId: rootReset, peerKey: peer, peerAppId: peer, messageId: 'om_pr_r1', policy: p1, now: now1 });
        store.recordEffectiveReply({ appId, triggerMessageId: 'om_pr_r1', replyMessageId: 'om_pr_rep1', now: now1 + 1 });
        const cReset = store.evaluateInboundBotTrigger({ appId, chatId, rootId: rootReset, peerKey: peer, peerAppId: peer, messageId: 'om_pr_m1', policy: p1, payload: makeEv(rootReset, 'om_pr_m1'), now: now1 + 2 });
        if (cReset.decision !== 'confirm_new') throw new Error('expected confirm_new');
        store.attachPendingCardMessageId(appId, chatId, rootReset, peer, cReset.nonce, 'om_card_pri_reset');
        failAttemptsRemaining = 1;
        await handleCardAction({
          operator: { open_id: 'ou_admin_pri', union_id: 'on_admin_pri' },
          context: { open_chat_id: chatId, open_message_id: 'om_card_pri_reset' },
          open_message_id: 'om_card_pri_reset',
          action: { value: { action: BOT_ROUND_CONTINUE_ACTION, app_id: appId, chat_id: chatId, topic_key: rootReset, peer_key: peer, nonce: cReset.nonce } },
        }, cardDeps, appId);
        expect(getBotRoundOnlineRetryPendingCountForTest(appId, tempDir)).toBe(1);
        // Authorized human speaks in topic BEFORE +2s retry fires!
        store.resetTopicOnHumanMessage({ appId, chatId, rootId: rootReset, humanUnionId: 'on_admin_pri', now: Date.now() + 50 });
        await vi.advanceTimersByTimeAsync(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
        expect(enqueuedEvents).toHaveLength(1); // ZERO new enqueues!
        expect(store.countHeldMessages(appId, cReset.nonce)).toBe(0);
        expect(getBotRoundOnlineRetryPendingCountForTest(appId, tempDir)).toBe(0);

        // 3) Sender revocation/blocklist BEFORE primary retry fires -> drops row with ZERO enqueuePrimary calls!
        const rootRev = 'om_pri_t_rev';
        const now2 = Date.now();
        store.evaluateInboundBotTrigger({ appId, chatId, rootId: rootRev, peerKey: peer, peerAppId: peer, messageId: 'om_pv_r1', policy: p1, now: now2 });
        store.recordEffectiveReply({ appId, triggerMessageId: 'om_pv_r1', replyMessageId: 'om_pv_rep1', now: now2 + 1 });
        const cRev = store.evaluateInboundBotTrigger({ appId, chatId, rootId: rootRev, peerKey: peer, peerAppId: peer, messageId: 'om_pv_m1', policy: p1, payload: makeEv(rootRev, 'om_pv_m1', 'ou_peer_pri_blk'), now: now2 + 2 });
        if (cRev.decision !== 'confirm_new') throw new Error('expected confirm_new');
        store.attachPendingCardMessageId(appId, chatId, rootRev, peer, cRev.nonce, 'om_card_pri_rev');
        failAttemptsRemaining = 1;
        await handleCardAction({
          operator: { open_id: 'ou_admin_pri', union_id: 'on_admin_pri' },
          context: { open_chat_id: chatId, open_message_id: 'om_card_pri_rev' },
          open_message_id: 'om_card_pri_rev',
          action: { value: { action: BOT_ROUND_CONTINUE_ACTION, app_id: appId, chat_id: chatId, topic_key: rootRev, peer_key: peer, nonce: cRev.nonce } },
        }, cardDeps, appId);
        // Block sender BEFORE +2s retry fires!
        getBot(appId).config.blockedUsers = ['ou_peer_pri_blk'];
        getBot(appId).resolvedBlockedUsers = ['ou_peer_pri_blk'];
        await vi.advanceTimersByTimeAsync(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
        expect(enqueuedEvents).toHaveLength(1); // ZERO new enqueues!
        expect(store.countHeldMessages(appId, cRev.nonce)).toBe(0);
        getBot(appId).config.blockedUsers = [];
        getBot(appId).resolvedBlockedUsers = [];

        // 4) Runtime close() BEFORE primary retry fires -> immediately cancels timer, ZERO enqueues after close!
        const rootClose = 'om_pri_t_close';
        const now3 = Date.now();
        store.evaluateInboundBotTrigger({ appId, chatId, rootId: rootClose, peerKey: peer, peerAppId: peer, messageId: 'om_pc_r1', policy: p1, now: now3 });
        store.recordEffectiveReply({ appId, triggerMessageId: 'om_pc_r1', replyMessageId: 'om_pc_rep1', now: now3 + 1 });
        const cClose = store.evaluateInboundBotTrigger({ appId, chatId, rootId: rootClose, peerKey: peer, peerAppId: peer, messageId: 'om_pc_m1', policy: p1, payload: makeEv(rootClose, 'om_pc_m1'), now: now3 + 2 });
        if (cClose.decision !== 'confirm_new') throw new Error('expected confirm_new');
        store.attachPendingCardMessageId(appId, chatId, rootClose, peer, cClose.nonce, 'om_card_pri_close');
        failAttemptsRemaining = 1;
        await handleCardAction({
          operator: { open_id: 'ou_admin_pri', union_id: 'on_admin_pri' },
          context: { open_chat_id: chatId, open_message_id: 'om_card_pri_close' },
          open_message_id: 'om_card_pri_close',
          action: { value: { action: BOT_ROUND_CONTINUE_ACTION, app_id: appId, chat_id: chatId, topic_key: rootClose, peer_key: peer, nonce: cClose.nonce } },
        }, cardDeps, appId);
        expect(getBotRoundOnlineRetryPendingCountForTest(appId, tempDir)).toBe(1);
        rt.close();
        expect(getBotRoundOnlineRetryPendingCountForTest(appId, tempDir)).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(enqueuedEvents).toHaveLength(1);
      } finally {
        rt.close();
        stopBotRoundOnlineRecovery(appId, tempDir);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
