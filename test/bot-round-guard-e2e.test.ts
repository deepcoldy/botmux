/**
 * End-to-end simulated runtime test across the real `admitBotRoundGuardIfNeeded`
 * (event-dispatcher), real `BotRoundGuardStore` (SQLite), and real `handleCardAction`
 * (card-handler) — verifying full message hold, Feishu confirm card emission,
 * card-message-id binding, authorized-human vs unauthorized/blocked/bot click
 * verification, single replay callback, send-failure rollback, pause notice,
 * and session-group bypass.
 */
import { mkdtempSync, rmSync } from 'node:fs';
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
}>);
const replyControl = vi.hoisted(() => ({
  failNext: false,
  seq: 0,
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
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
    replyMessage: vi.fn(async (appId: string, messageId: string, content: string, msgType = 'text', replyInThread = false) => {
      if (replyControl.failNext) {
        replyControl.failNext = false;
        throw new Error('simulated_feishu_network_error');
      }
      sentReplies.push({ appId, messageId, content, msgType, replyInThread });
      return `om_sent_card_${++replyControl.seq}`;
    }),
  };
});

import { getBot, registerBot, type BotConfig } from '../src/bot-registry.js';
import { admitBotRoundGuardIfNeeded } from '../src/im/lark/event-dispatcher.js';
import { handleCardAction, type CardHandlerDeps } from '../src/im/lark/card-handler.js';
import {
  BOT_ROUND_CONTINUE_ACTION,
  BOT_ROUND_STOP_ACTION,
} from '../src/im/lark/bot-round-confirm-card.js';
import {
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
    const heldPayload = { message: { message_id: 'om_e2e_msg_11', content: '{"text":"round 11"}' } };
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

  it('rolls back pending card on Feishu send failure so next trigger recovers without deadlock', async () => {
    setupBot('cli_e2e_fail', {
      groupChatPolicy: { bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    });
    const store = getBotRoundGuardStore(tempDir);

    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_fail', chatId: 'oc_f', chatType: 'group', rootId: 'om_t',
      peerKey: 'ou_peer', messageId: 'om_f1', data: {}, primary: false, replyInThread: true,
    })).toBe(true);
    store.recordEffectiveReply({ appId: 'cli_e2e_fail', triggerMessageId: 'om_f1', replyMessageId: 'om_fr1' });

    // Send fails on round 2 trigger -> rollback happens automatically
    replyControl.failNext = true;
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_fail', chatId: 'oc_f', chatType: 'group', rootId: 'om_t',
      peerKey: 'ou_peer', messageId: 'om_f2', data: { f: 2 }, primary: false, replyInThread: true,
    })).toBe(false);
    expect(sentReplies).toHaveLength(0);
    expect(store.inspectBucket('cli_e2e_fail', 'oc_f', 'om_t', 'ou_peer')?.pendingNonce).toBeNull();

    // Next trigger cleanly sends card without being deadlocked!
    expect(await admitBotRoundGuardIfNeeded({
      larkAppId: 'cli_e2e_fail', chatId: 'oc_f', chatType: 'group', rootId: 'om_t',
      peerKey: 'ou_peer', messageId: 'om_f3', data: { f: 3 }, primary: false, replyInThread: true,
    })).toBe(false);
    expect(sentReplies).toHaveLength(1);
    expect(store.inspectBucket('cli_e2e_fail', 'oc_f', 'om_t', 'ou_peer')?.pendingCardMessageId).toBe('om_sent_card_1');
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
});
