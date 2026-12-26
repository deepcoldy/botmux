/**
 * 申请卡节流期间给真人申请人的一次性提示（maybeSendGrantRequestCard 的 notifyThrottledRequester）：
 * 卡已送达、还在等管理员处理 / 刚被拒绝的 10 分钟里，同一个人再找 bot 不再发卡，回一句原因；
 * 同一张卡 / 同一次拒绝只回一次。bot 发送方（不传该选项）、黑名单、关了 autoGrantRequestCards
 * （文档写明的静默拦截）仍然不回话。
 *
 * Run: bunx vitest run test/grant-request-throttle-notice.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let tempDir: string;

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
    replyMessage: vi.fn(async () => 'om_reply'),
    sendUserMessage: vi.fn(async () => 'om_dm'),
    getUserProfile: vi.fn(async () => ({ name: '访客甲' })),
    listChatMemberOpenIds: vi.fn(async () => [] as string[]),
    getChatName: vi.fn(async () => '值班群' as string | null),
  };
});

import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { maybeSendGrantRequestCard } from '../src/im/lark/event-dispatcher.js';
import {
  isThrottled,
  claimPendingGrant,
  markDenied,
  markPendingDelivered,
  openPending,
  openPendingMulti,
  clearPending,
  claimThrottleNotice,
  MAX_HELD_GRANT_MESSAGES,
  _resetForTest as _resetGrantPending,
  _simulateRestartForTest,
} from '../src/im/lark/grant-pending.js';
import { clearChatMemberCache } from '../src/im/lark/grant-owner.js';
import { replyMessage, sendUserMessage, listChatMemberOpenIds } from '../src/im/lark/client.js';
import { localeForBot, t } from '../src/i18n/index.js';
import { logger } from '../src/utils/logger.js';

const APP = 'throttle_notice_app';
const OWNER = 'ou_owner';
const REQUESTER = 'ou_requester';
const GROUP = 'oc_group_chat';
const P2P = 'oc_p2p_chat';

function registerRestrictedBot(extra: Record<string, unknown> = {}) {
  const bot = registerBot({
    larkAppId: APP,
    larkAppSecret: 's',
    cliId: 'claude-code',
    allowedUsers: [OWNER],
    ...extra,
  });
  bot.resolvedAllowedUsers = [OWNER];
  bot.resolvedBlockedUsers = [];
  return bot;
}

const groupMsg = (id: string) => ({ message_id: id, chat_type: 'group' });
const p2pMsg = (id: string) => ({ message_id: id, chat_type: 'p2p' });
const asHuman = { notifyThrottledRequester: true };
const pendingText = () => t('card.grant.request_still_pending', undefined, localeForBot(APP));
const deniedText = () => t('card.grant.request_recently_denied', undefined, localeForBot(APP));
const replies = () => vi.mocked(replyMessage).mock.calls as any[][];

describe('maybeSendGrantRequestCard — notice while the request is throttled', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-grant-throttle-notice-'));
    __testOnly_resetBotRegistry();
    _resetGrantPending();
    clearChatMemberCache();
    vi.mocked(replyMessage).mockReset().mockResolvedValue('om_reply');
    vi.mocked(sendUserMessage).mockReset().mockResolvedValue('om_dm');
    vi.mocked(listChatMemberOpenIds).mockReset().mockResolvedValue([OWNER, REQUESTER]);
  });
  afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

  it('group: the card replies to the requester and is the only answer while it is pending', async () => {
    registerRestrictedBot();
    await maybeSendGrantRequestCard(APP, groupMsg('om_1'), GROUP, REQUESTER, undefined, asHuman);
    expect(replies()).toHaveLength(1);
    expect(replies()[0]!.slice(1, 2)).toEqual(['om_1']);
    expect(replies()[0]![3]).toBe('interactive');

    // The requester can see that card, which already says it waits for an
    // admin: no extra "still pending" text on their next messages.
    await maybeSendGrantRequestCard(APP, groupMsg('om_2'), GROUP, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, groupMsg('om_3'), GROUP, REQUESTER, undefined, asHuman);
    expect(replies()).toHaveLength(1);
    expect(isThrottled(APP, GROUP, REQUESTER)).toBe(true);
  });

  it('group: a card visible to the requester stays the only answer across a daemon restart', async () => {
    registerRestrictedBot();
    await maybeSendGrantRequestCard(APP, groupMsg('om_v1'), GROUP, REQUESTER, undefined, asHuman);
    _simulateRestartForTest();
    await maybeSendGrantRequestCard(APP, groupMsg('om_v2'), GROUP, REQUESTER, undefined, asHuman);
    expect(replies().map(c => [c[1], c[3] ?? 'text'])).toEqual([['om_v1', 'interactive']]);
    expect(isThrottled(APP, GROUP, REQUESTER)).toBe(true);
  });

  it('an owner /grant card the requester did not ask for still gets one reminder', async () => {
    registerRestrictedBot();
    markPendingDelivered(APP, GROUP, [REQUESTER], openPendingMulti(APP, GROUP, [REQUESTER], 3, undefined, 60_000));
    await maybeSendGrantRequestCard(APP, groupMsg('om_o1'), GROUP, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, groupMsg('om_o2'), GROUP, REQUESTER, undefined, asHuman);
    expect(replies().map(c => [c[1], c[2]])).toEqual([['om_o1', pendingText()]]);
  });

  it('callers without the option (bot senders) stay silent while throttled', async () => {
    registerRestrictedBot();
    await maybeSendGrantRequestCard(APP, groupMsg('om_b1'), GROUP, REQUESTER);
    await maybeSendGrantRequestCard(APP, groupMsg('om_b2'), GROUP, REQUESTER);
    expect(replies()).toHaveLength(1);
    expect(replies()[0]![3]).toBe('interactive');
  });

  it('denied: one "not approved" reply per denial', async () => {
    registerRestrictedBot();
    await maybeSendGrantRequestCard(APP, groupMsg('om_d1'), GROUP, REQUESTER, undefined, asHuman);
    expect(markDenied(APP, GROUP, REQUESTER)).toBe(true);

    await maybeSendGrantRequestCard(APP, groupMsg('om_d2'), GROUP, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, groupMsg('om_d3'), GROUP, REQUESTER, undefined, asHuman);
    expect(replies()).toHaveLength(2);
    expect(replies()[1]!.slice(0, 3)).toEqual([APP, 'om_d2', deniedText()]);
  });

  it('a later card forwarded to the admin gets its own reminder', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: true });
    await maybeSendGrantRequestCard(APP, p2pMsg('om_n1'), P2P, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, p2pMsg('om_n2'), P2P, REQUESTER, undefined, asHuman);
    // 授权后额度用尽被收回 / 管理员处置后重新申请：pending 清掉，下一条消息发新卡。
    clearPending(APP, P2P, REQUESTER);
    await maybeSendGrantRequestCard(APP, p2pMsg('om_n3'), P2P, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, p2pMsg('om_n4'), P2P, REQUESTER, undefined, asHuman);
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
    expect(replies().map(c => [c[1], c[2] === pendingText() ? 'pending' : 'ack'])).toEqual([
      ['om_n1', 'ack'],
      ['om_n2', 'pending'],
      ['om_n3', 'ack'],
      ['om_n4', 'pending'],
    ]);
  });

  it('card not yet confirmed delivered → no reminder (it may still fail and be withdrawn)', async () => {
    registerRestrictedBot();
    openPending(APP, GROUP, REQUESTER, 3, undefined, 60_000);
    await maybeSendGrantRequestCard(APP, groupMsg('om_inflight'), GROUP, REQUESTER, undefined, asHuman);
    expect(replies()).toHaveLength(0);
  });

  it('a failed reminder is not counted, the next message retries it', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: true });
    await maybeSendGrantRequestCard(APP, p2pMsg('om_f1'), P2P, REQUESTER, undefined, asHuman);
    vi.mocked(replyMessage).mockRejectedValueOnce(new Error('send failed'));
    await maybeSendGrantRequestCard(APP, p2pMsg('om_f2'), P2P, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, p2pMsg('om_f3'), P2P, REQUESTER, undefined, asHuman);
    expect(replies().map(c => c[1])).toEqual(['om_f1', 'om_f2', 'om_f3']);
    expect(replies()[2]![2]).toBe(pendingText());
  });

  it('a late failure of an older reminder does not erase the mark of a newer card', () => {
    registerRestrictedBot();
    markPendingDelivered(APP, GROUP, [REQUESTER], openPending(APP, GROUP, REQUESTER, 3, undefined, 60_000));
    const older = claimThrottleNotice(APP, GROUP, REQUESTER);
    expect(older?.reason).toBe('pending');
    clearPending(APP, GROUP, REQUESTER);
    markPendingDelivered(APP, GROUP, [REQUESTER], openPending(APP, GROUP, REQUESTER, 3, undefined, 60_000));
    const newer = claimThrottleNotice(APP, GROUP, REQUESTER);
    expect(newer?.reason).toBe('pending');

    older!.release();
    expect(claimThrottleNotice(APP, GROUP, REQUESTER)).toBeNull();
    newer!.release();
    expect(claimThrottleNotice(APP, GROUP, REQUESTER)?.reason).toBe('pending');
  });

  it('autoGrantRequestCards=false stays silent, even with a delivered owner /grant card pending', async () => {
    registerRestrictedBot({ autoGrantRequestCards: false });
    const nonce = openPendingMulti(APP, GROUP, [REQUESTER], 3, undefined, 60_000);
    markPendingDelivered(APP, GROUP, [REQUESTER], nonce);
    await maybeSendGrantRequestCard(APP, groupMsg('om_off'), GROUP, REQUESTER, undefined, asHuman);
    expect(replies()).toHaveLength(0);
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it('blocked requester stays silent', async () => {
    const bot = registerRestrictedBot();
    await maybeSendGrantRequestCard(APP, groupMsg('om_k1'), GROUP, REQUESTER, undefined, asHuman);
    bot.resolvedBlockedUsers = [REQUESTER];
    await maybeSendGrantRequestCard(APP, groupMsg('om_k2'), GROUP, REQUESTER, undefined, asHuman);
    expect(replies()).toHaveLength(1);
  });

  it('p2p with owner-DM forwarding: ack on the first message, reminder on the next', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: true });
    await maybeSendGrantRequestCard(APP, p2pMsg('om_p1'), P2P, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, p2pMsg('om_p2'), P2P, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, p2pMsg('om_p3'), P2P, REQUESTER, undefined, asHuman);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replies().map(c => c[1])).toEqual(['om_p1', 'om_p2']);
    expect(replies()[1]![2]).toBe(pendingText());
  });

  it('after a daemon restart a forwarded card still throttles and reminds at most once more', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: true });
    await maybeSendGrantRequestCard(APP, p2pMsg('om_r1'), P2P, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, p2pMsg('om_r2'), P2P, REQUESTER, undefined, asHuman);
    _simulateRestartForTest();
    await maybeSendGrantRequestCard(APP, p2pMsg('om_r3'), P2P, REQUESTER, undefined, asHuman);
    await maybeSendGrantRequestCard(APP, p2pMsg('om_r4'), P2P, REQUESTER, undefined, asHuman);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replies().map(c => [c[1], c[2] === pendingText() ? 'pending' : 'ack'])).toEqual([
      ['om_r1', 'ack'],
      ['om_r2', 'pending'],
      ['om_r3', 'pending'],
    ]);
  });
});

/**
 * 机器人发送方（调用方不传 notifyThrottledRequester）在申请卡待批期间的后续消息：不回话（免得两个 bot
 * 互相回话），但挂到 pending 上等批准后重放；挂不上的要留日志，不能静默丢。
 */
describe('maybeSendGrantRequestCard — bot sender while the request is throttled', () => {
  const BOT = 'ou_foreign_bot';
  const botEvent = (id: string) => ({
    message: { message_id: id, chat_id: GROUP, chat_type: 'group', content: `{"text":"task ${id}"}` },
    sender: { sender_id: { open_id: BOT }, sender_type: 'bot' },
  });

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-grant-bot-hold-'));
    __testOnly_resetBotRegistry();
    _resetGrantPending();
    clearChatMemberCache();
    vi.mocked(replyMessage).mockReset().mockResolvedValue('om_reply');
    vi.mocked(sendUserMessage).mockReset().mockResolvedValue('om_dm');
    vi.mocked(listChatMemberOpenIds).mockReset().mockResolvedValue([OWNER, BOT]);
  });
  afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

  it('the 2nd and 3rd message are held in arrival order for the approval, and the bot gets no answer', async () => {
    registerRestrictedBot();
    await maybeSendGrantRequestCard(APP, groupMsg('om_b1'), GROUP, BOT, botEvent('om_b1'));
    await maybeSendGrantRequestCard(APP, groupMsg('om_b2'), GROUP, BOT, botEvent('om_b2'));
    await maybeSendGrantRequestCard(APP, groupMsg('om_b3'), GROUP, BOT, botEvent('om_b3'));
    expect(replies().map(c => [c[1], c[3]])).toEqual([['om_b1', 'interactive']]);
    expect(sendUserMessage).not.toHaveBeenCalled();
    const nonce = String(replies()[0]![2]).match(/nonce[^0-9a-z]{1,12}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1];
    const claim = claimPendingGrant(APP, GROUP, [BOT], nonce ?? '');
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.messageData?.message?.message_id).toBe('om_b1');
    expect((claim.heldMessages ?? []).map(m => m.message.message_id)).toEqual(['om_b2', 'om_b3']);
  });

  it('a human sender follow-up while pending is held in arrival order and replayed on approval (no misleading drop notice)', async () => {
    registerRestrictedBot();
    const humanEvent = (id: string) => ({
      message: { message_id: id, chat_id: GROUP, chat_type: 'group', content: `{"text":"follow-up ${id}"}` },
      sender: { sender_id: { open_id: REQUESTER }, sender_type: 'user' },
    });

    // Case 1: in-group self-request card (shownToRequester: true) — follow-up messages
    // must be held instead of silently dropped while waiting for owner approval.
    const firstOutcome = await maybeSendGrantRequestCard(APP, groupMsg('om_h1'), GROUP, REQUESTER, humanEvent('om_h1'), asHuman);
    expect(firstOutcome).toBe('card_sent');
    const secondOutcome = await maybeSendGrantRequestCard(APP, groupMsg('om_h2'), GROUP, REQUESTER, humanEvent('om_h2'), asHuman);
    const dupOutcome = await maybeSendGrantRequestCard(APP, groupMsg('om_h2'), GROUP, REQUESTER, humanEvent('om_h2'), asHuman);
    const thirdOutcome = await maybeSendGrantRequestCard(APP, groupMsg('om_h3'), GROUP, REQUESTER, humanEvent('om_h3'), asHuman);
    expect(secondOutcome).toBe('held');
    expect(dupOutcome).toBe('held');
    expect(thirdOutcome).toBe('held');
    expect(replies().map(c => [c[1], c[3]])).toEqual([['om_h1', 'interactive']]);

    // Survives a daemon restart and replays trigger + follow-ups in arrival order.
    const nonce = String(replies()[0]![2]).match(/nonce[^0-9a-z]{1,12}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1];
    _simulateRestartForTest();
    const claim = claimPendingGrant(APP, GROUP, [REQUESTER], nonce ?? '');
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.messageData?.message?.message_id).toBe('om_h1');
    expect((claim.heldMessages ?? []).map(m => m.message.message_id)).toEqual(['om_h2', 'om_h3']);
  });

  it('an edited held message re-entering the gate is replaced in place and stays silent (no throttle notice)', async () => {
    registerRestrictedBot();
    const eventWith = (id: string, text: string) => ({
      message: { message_id: id, chat_id: GROUP, chat_type: 'group', content: `{"text":"${text}"}` },
      sender: { sender_id: { open_id: REQUESTER }, sender_type: 'user' },
    });

    const first = await maybeSendGrantRequestCard(APP, groupMsg('om_e1'), GROUP, REQUESTER, eventWith('om_e1', 'before edit'), asHuman);
    expect(first).toBe('card_sent');
    // 编辑后的同一消息经 updated_v1 回读重入：判定为 updated 并按 held 收口，不发提示。
    const edited = await maybeSendGrantRequestCard(APP, groupMsg('om_e1'), GROUP, REQUESTER, eventWith('om_e1', 'after edit'), asHuman);
    expect(edited).toBe('held');
    expect(replies()).toHaveLength(1);

    const nonce = String(replies()[0]![2]).match(/nonce[^0-9a-z]{1,12}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1];
    const claim = claimPendingGrant(APP, GROUP, [REQUESTER], nonce ?? '');
    expect(claim.ok).toBe(true);
    if (claim.ok) expect(claim.messageData.message.content).toContain('after edit');
  });

  it('human follow-up on an owner /grant card or DM-forwarded request is held; falls back to notice only when full or denied', async () => {
    registerRestrictedBot();
    const humanEvent = (id: string) => ({
      message: { message_id: id, chat_id: GROUP, chat_type: 'group', content: `{"text":"msg ${id}"}` },
      sender: { sender_id: { open_id: REQUESTER }, sender_type: 'user' },
    });
    const nonce = openPendingMulti(APP, GROUP, [REQUESTER], 3, undefined, 60_000);
    markPendingDelivered(APP, GROUP, [REQUESTER], nonce);

    // Up to MAX_HELD_GRANT_MESSAGES follow-ups are held without sending the misleading "won't process" notice.
    for (let i = 0; i < MAX_HELD_GRANT_MESSAGES; i++) {
      const outcome = await maybeSendGrantRequestCard(APP, groupMsg(`om_hf_${i}`), GROUP, REQUESTER, humanEvent(`om_hf_${i}`), asHuman);
      expect(outcome).toBe('held');
    }
    expect(replies()).toHaveLength(0);

    // Once the hold queue is full, fall back to the one-time throttle notice for humans.
    const overflow = await maybeSendGrantRequestCard(APP, groupMsg('om_hf_over1'), GROUP, REQUESTER, humanEvent('om_hf_over1'), asHuman);
    expect(overflow).toBe('throttle_notice_sent');
    expect(replies().map(c => [c[1], c[2]])).toEqual([['om_hf_over1', pendingText()]]);
    const overflow2 = await maybeSendGrantRequestCard(APP, groupMsg('om_hf_over2'), GROUP, REQUESTER, humanEvent('om_hf_over2'), asHuman);
    expect(overflow2).toBe('throttled_silent');

    // Held messages are still intact until claimed or denied.
    const claim = claimPendingGrant(APP, GROUP, [REQUESTER], nonce);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.heldMessages).toHaveLength(MAX_HELD_GRANT_MESSAGES);

    // After denial, follow-ups with messageData are NOT held and get the one-time denied notice.
    markDenied(APP, GROUP, REQUESTER);
    const deniedOutcome = await maybeSendGrantRequestCard(APP, groupMsg('om_hd_1'), GROUP, REQUESTER, humanEvent('om_hd_1'), asHuman);
    expect(deniedOutcome).toBe('throttle_notice_sent');
    expect(replies().at(-1)?.slice(0, 3)).toEqual([APP, 'om_hd_1', deniedText()]);
  });

  it('a bot message that cannot be held (request just denied) is logged instead of vanishing', async () => {
    registerRestrictedBot();
    markPendingDelivered(APP, GROUP, [BOT], openPending(APP, GROUP, BOT, 3, botEvent('om_d1'), 60_000));
    markDenied(APP, GROUP, BOT);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await maybeSendGrantRequestCard(APP, groupMsg('om_d2'), GROUP, BOT, botEvent('om_d2'));
      expect(replies()).toHaveLength(0);
      expect(info.mock.calls.some(c => String(c[0]).includes(BOT.substring(0, 12)))).toBe(true);
    } finally {
      info.mockRestore();
    }
  });
});
