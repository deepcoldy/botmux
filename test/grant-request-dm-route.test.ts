/**
 * 自助授权申请卡的投递路线（maybeSendGrantRequestCard）：
 * grantRequestToOwnerDm 默认关 → 与改动前完全一致（群内卡、p2p 不发卡）；开启后：会话里有管理员 → 卡片回复在原会话（原行为）；会话里没有管理员（p2p / 群里查不到管理员）
 * → 卡片改投主 owner 私聊 + 给申请人中性回执；私聊投递失败或 owner 维度超限时撤 pending 静默
 * （群里已确认没有管理员，不留没人能点的卡），发送失败退还 owner 维度名额。
 *
 * Run: bunx vitest run test/grant-request-dm-route.test.ts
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
    findChatUserMember: vi.fn(async (): Promise<{ openId: string; name?: string } | null> => null),
    listChatMemberOpenIds: vi.fn(async () => [] as string[]),
    getChatName: vi.fn(async () => '值班群' as string | null),
  };
});

import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { maybeSendGrantRequestCard } from '../src/im/lark/event-dispatcher.js';
import { checkNonce, isThrottled, throttleReason, denyPending, OWNER_DM_MAX_PER_WINDOW, tryReserveOwnerDmSlot, _resetForTest as _resetGrantPending, _simulateRestartForTest } from '../src/im/lark/grant-pending.js';
import { clearChatMemberCache } from '../src/im/lark/grant-owner.js';
import { replyMessage, sendUserMessage, listChatMemberOpenIds, getChatName, getUserProfile, findChatUserMember } from '../src/im/lark/client.js';
import { recordObservedBots } from '../src/services/observed-bots-store.js';

const APP = 'dm_route_app';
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
    grantRequestToOwnerDm: true,
    ...extra,
  });
  bot.resolvedAllowedUsers = [OWNER];
  bot.resolvedBlockedUsers = [];
  return bot;
}

const groupMsg = (id: string) => ({ message_id: id, chat_type: 'group' });
const nonceOf = (card: string) => /"nonce":"([^"]+)"/.exec(card)?.[1] ?? '';
const p2pMsg = (id: string) => ({ message_id: id, chat_type: 'p2p' });
const requestEvent = (message: any, senderType: 'user' | 'app' | 'bot' = 'user') => ({
  message,
  sender: { sender_id: { open_id: REQUESTER }, sender_type: senderType },
});

describe('maybeSendGrantRequestCard — grantRequestToOwnerDm off (default)', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-grant-dm-off-'));
    __testOnly_resetBotRegistry();
    _resetGrantPending();
    clearChatMemberCache();
    vi.mocked(replyMessage).mockClear();
    vi.mocked(sendUserMessage).mockReset().mockResolvedValue('om_dm');
    vi.mocked(listChatMemberOpenIds).mockReset().mockResolvedValue([REQUESTER]);
    vi.mocked(getUserProfile).mockReset().mockResolvedValue({ name: '访客甲' } as any);
    vi.mocked(findChatUserMember).mockReset().mockResolvedValue(null);
  });
  afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

  it('group without any admin → still the in-chat card @owner, no DM, no member lookup for a single admin', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    await maybeSendGrantRequestCard(APP, groupMsg('om_off_g'), GROUP, REQUESTER);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(listChatMemberOpenIds).not.toHaveBeenCalled();
    expect(replyMessage).toHaveBeenCalledTimes(1);
    const [, , card, msgType] = vi.mocked(replyMessage).mock.calls[0] as any[];
    expect(msgType).toBe('interactive');
    expect(card).toContain(`<at id=${OWNER}></at>`);
  });

  it('contact 41050：群内真人自助申请从 /members 补真实姓名并携带 human 事实', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    vi.mocked(getUserProfile).mockResolvedValue(null);
    vi.mocked(findChatUserMember).mockResolvedValue({ openId: REQUESTER, name: '群成员丁' });
    const message = groupMsg('om_off_member_name');

    await maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message));

    const card = vi.mocked(replyMessage).mock.calls[0]![2] as string;
    expect(card).toContain('群成员丁');
    expect(card).toContain('"target_names":["群成员丁"]');
    expect(card).toContain('"target_identities":["human"]');
    expect(card).not.toContain(`<at id=${REQUESTER}>`);
    expect(findChatUserMember).toHaveBeenCalledWith(APP, GROUP, REQUESTER);
  });

  it('外部 bot 自助申请：sender_type=app + observed 名字保持纯文本，不 @ 申请人', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    recordObservedBots(tempDir, APP, GROUP, [{ openId: REQUESTER, name: 'ExternalBot' }]);
    const message = groupMsg('om_off_external_bot');

    await maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));

    const card = vi.mocked(replyMessage).mock.calls[0]![2] as string;
    expect(card).toContain('ExternalBot');
    expect(card).toContain('"target_identities":["bot"]');
    expect(card).not.toContain(`<at id=${REQUESTER}>`);
    expect(getUserProfile).not.toHaveBeenCalled();
    expect(findChatUserMember).not.toHaveBeenCalled();
  });

  it('p2p → no card anywhere, no reply, no pending (old silent behavior)', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    await maybeSendGrantRequestCard(APP, p2pMsg('om_off_p'), P2P, REQUESTER);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
    expect(isThrottled(APP, P2P, REQUESTER)).toBe(false);
  });

  it('较早的慢身份解析晚于新卡拒绝完成时，不重开 pending、不发第二张卡', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let releaseOld!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOld = resolve; }));

    const oldP = maybeSendGrantRequestCard(APP, groupMsg('om_stale_old'), GROUP, REQUESTER, requestEvent(groupMsg('om_stale_old')));
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));

    await maybeSendGrantRequestCard(APP, groupMsg('om_stale_new'), GROUP, REQUESTER, requestEvent(groupMsg('om_stale_new')));
    expect(replyMessage).toHaveBeenCalledTimes(1);
    expect(throttleReason(APP, GROUP, REQUESTER)).toBe('pending');

    // owner 在新卡上拒绝（denyPending 是回调通过 nonce/owner 校验后的同一状态写入）。
    expect(denyPending(APP, GROUP, [REQUESTER])).toBe(true);
    expect(throttleReason(APP, GROUP, REQUESTER)).toBe('denied');

    releaseOld(null);
    await oldP;

    expect(throttleReason(APP, GROUP, REQUESTER)).toBe('denied');
    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
  });

  it('较早的慢解析晚于新卡 pending 时不重复发卡', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let releaseOld!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOld = resolve; }));

    const oldP = maybeSendGrantRequestCard(APP, groupMsg('om_stale_old2'), GROUP, REQUESTER, requestEvent(groupMsg('om_stale_old2')));
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));

    await maybeSendGrantRequestCard(APP, groupMsg('om_stale_new2'), GROUP, REQUESTER, requestEvent(groupMsg('om_stale_new2')));
    expect(replyMessage).toHaveBeenCalledTimes(1);

    releaseOld(null);
    await oldP;

    expect(throttleReason(APP, GROUP, REQUESTER)).toBe('pending');
    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
  });
});

describe('maybeSendGrantRequestCard — grantRequestToOwnerDm on', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-grant-dm-route-'));
    __testOnly_resetBotRegistry();
    _resetGrantPending();
    clearChatMemberCache();
    vi.mocked(replyMessage).mockClear();
    vi.mocked(sendUserMessage).mockReset().mockResolvedValue('om_dm');
    vi.mocked(listChatMemberOpenIds).mockReset().mockResolvedValue([]);
    vi.mocked(getChatName).mockReset().mockResolvedValue('值班群');
    vi.mocked(getUserProfile).mockReset().mockResolvedValue({ name: '访客甲' } as any);
    vi.mocked(findChatUserMember).mockReset().mockResolvedValue(null);
  });
  afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

  it('group with the owner present → in-chat card @owner, no DM (unchanged behavior)', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([OWNER, REQUESTER]);
    await maybeSendGrantRequestCard(APP, groupMsg('om_g1'), GROUP, REQUESTER);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(replyMessage).toHaveBeenCalledTimes(1);
    const [, to, card, msgType] = vi.mocked(replyMessage).mock.calls[0] as any[];
    expect([to, msgType]).toEqual(['om_g1', 'interactive']);
    expect(card).toContain(`<at id=${OWNER}></at>`);
    expect(card).not.toContain('"delivery"');
  });

  // 接线钉：两条投递分支都是卡发出去之后才落盘，daemon 重启后管理员照样能点；发卡失败则不落盘。
  it('in-chat card delivered → survives a daemon restart', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([OWNER, REQUESTER]);
    await maybeSendGrantRequestCard(APP, groupMsg('om_g_persist'), GROUP, REQUESTER, { message: { message_id: 'om_g_persist' } });
    const nonce = nonceOf(vi.mocked(replyMessage).mock.calls[0]![2] as string);
    _simulateRestartForTest();
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(true);
  });

  it('in-chat card send failure → nothing persisted, no throttle after a restart', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([OWNER, REQUESTER]);
    vi.mocked(replyMessage).mockRejectedValueOnce(new Error('send failed'));
    await maybeSendGrantRequestCard(APP, groupMsg('om_g_fail'), GROUP, REQUESTER);
    const nonce = nonceOf(vi.mocked(replyMessage).mock.calls[0]![2] as string);
    _simulateRestartForTest();
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(false);
    expect(isThrottled(APP, GROUP, REQUESTER)).toBe(false);
  });

  it('owner-DM card delivered → survives a daemon restart', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([REQUESTER]);
    await maybeSendGrantRequestCard(APP, groupMsg('om_dm_persist'), GROUP, REQUESTER);
    const nonce = nonceOf(vi.mocked(sendUserMessage).mock.calls[0]![2] as string);
    _simulateRestartForTest();
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(true);
  });

  it('owner-DM card send failure → nothing persisted, no throttle after a restart', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([REQUESTER]);
    vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('send failed'));
    await maybeSendGrantRequestCard(APP, groupMsg('om_dm_fail'), GROUP, REQUESTER);
    const nonce = nonceOf(vi.mocked(sendUserMessage).mock.calls[0]![2] as string);
    _simulateRestartForTest();
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(false);
    expect(isThrottled(APP, GROUP, REQUESTER)).toBe(false);
  });

  it('group without any admin → card to owner DM with chat name, neutral ack in the group', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([REQUESTER]);
    await maybeSendGrantRequestCard(APP, groupMsg('om_g2'), GROUP, REQUESTER);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    const [, to, card, msgType] = vi.mocked(sendUserMessage).mock.calls[0] as any[];
    expect([to, msgType]).toEqual([OWNER, 'interactive']);
    expect(card).toContain('值班群');
    expect(card).toContain('"delivery":"dm_group"');
    expect(card).toContain(`"chat_id":"${GROUP}"`);
    expect(replyMessage).toHaveBeenCalledTimes(1);
    const [, ackTo, ack, ackType] = vi.mocked(replyMessage).mock.calls[0] as any[];
    expect(ackTo).toBe('om_g2');
    expect(ackType ?? 'text').toBe('text');
    expect(ack).not.toContain(OWNER);
    expect(isThrottled(APP, GROUP, REQUESTER)).toBe(true);
  });

  it('dm_group 转投也复用群成员姓名：contact 41050 不向管理员展示 masked open_id', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([REQUESTER]);
    vi.mocked(getUserProfile).mockResolvedValue(null);
    vi.mocked(findChatUserMember).mockResolvedValue({ openId: REQUESTER, name: '群成员戊' });
    const message = groupMsg('om_dm_member_name');

    await maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message));

    const card = vi.mocked(sendUserMessage).mock.calls[0]![2] as string;
    expect(card).toContain('群成员戊');
    expect(card).toContain('"delivery":"dm_group"');
    expect(card).toContain('"target_identities":["human"]');
    expect(card).not.toContain(`${REQUESTER.slice(0, 10)}…${REQUESTER.slice(-4)}`);
  });

  it('group member lookup failure → in-chat card (fails to the old behavior)', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockRejectedValue(new Error('missing scope'));
    await maybeSendGrantRequestCard(APP, groupMsg('om_g3'), GROUP, REQUESTER);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(replyMessage).toHaveBeenCalledTimes(1);
    expect((vi.mocked(replyMessage).mock.calls[0] as any[])[3]).toBe('interactive');
  });

  it('group without admin + DM send failure → no dead in-chat card, pending cleared for a retry', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([REQUESTER]);
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('dm failed'));
    await maybeSendGrantRequestCard(APP, groupMsg('om_g4'), GROUP, REQUESTER);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).not.toHaveBeenCalled();
    expect(isThrottled(APP, GROUP, REQUESTER)).toBe(false);
  });

  it('repeated DM send failures do not burn the owner DM quota for any path', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([REQUESTER]);
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('dm failed'));
    for (let i = 0; i < OWNER_DM_MAX_PER_WINDOW + 5; i++) {
      await maybeSendGrantRequestCard(APP, groupMsg(`om_gf_${i}`), GROUP, REQUESTER);
    }
    expect(sendUserMessage).toHaveBeenCalledTimes(OWNER_DM_MAX_PER_WINDOW + 5);

    // 故障恢复后另一条路径（p2p）立刻能转投：群聊路径的失败没有占着同一 owner 的窗口额度。
    vi.mocked(sendUserMessage).mockReset().mockResolvedValue('om_dm');
    await maybeSendGrantRequestCard(APP, p2pMsg('om_p_after'), P2P, REQUESTER);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).toHaveBeenCalledTimes(1);
  });

  it('p2p → card to owner DM without listing members; ack replies to the requester message', async () => {
    registerRestrictedBot();
    await maybeSendGrantRequestCard(APP, p2pMsg('om_p1'), P2P, REQUESTER);
    expect(listChatMemberOpenIds).not.toHaveBeenCalled();
    expect(getChatName).not.toHaveBeenCalled();
    const [, to, card] = vi.mocked(sendUserMessage).mock.calls[0] as any[];
    expect(to).toBe(OWNER);
    expect(card).toContain('"delivery":"dm_p2p"');
    expect(card).toContain('访客甲');
    expect(replyMessage).toHaveBeenCalledTimes(1);
    expect((vi.mocked(replyMessage).mock.calls[0] as any[])[1]).toBe('om_p1');
  });

  it('dm_p2p + contact 41050：真人申请卡降级为合法原生 <at>，不查群成员、不存 masked 假名', async () => {
    registerRestrictedBot();
    vi.mocked(getUserProfile).mockResolvedValue(null);
    const message = p2pMsg('om_p_native_at');
    const masked = `${REQUESTER.slice(0, 10)}…${REQUESTER.slice(-4)}`;

    await maybeSendGrantRequestCard(APP, message, P2P, REQUESTER, requestEvent(message));

    const card = vi.mocked(sendUserMessage).mock.calls[0]![2] as string;
    expect(card).toContain(`<at id=${REQUESTER}></at>`);
    expect(card).toContain('"target_names":[""]');
    expect(card).toContain('"target_identities":["human"]');
    expect(card).not.toContain('**<at');
    expect(card).not.toContain(masked);
    expect(findChatUserMember).not.toHaveBeenCalled();
  });

  it('p2p DM failure → no reply to the requester, pending cleared for a later retry', async () => {
    registerRestrictedBot();
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('dm failed'));
    await maybeSendGrantRequestCard(APP, p2pMsg('om_p2'), P2P, REQUESTER);
    expect(replyMessage).not.toHaveBeenCalled();
    expect(isThrottled(APP, P2P, REQUESTER)).toBe(false);
  });

  it('owner DM cap reached → p2p and the admin-less group both stay silent (no dead card)', async () => {
    registerRestrictedBot();
    for (let i = 0; i < OWNER_DM_MAX_PER_WINDOW; i++) tryReserveOwnerDmSlot(APP, OWNER);

    await maybeSendGrantRequestCard(APP, p2pMsg('om_p3'), P2P, REQUESTER);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
    expect(isThrottled(APP, P2P, REQUESTER)).toBe(false);

    vi.mocked(listChatMemberOpenIds).mockResolvedValue([REQUESTER]);
    await maybeSendGrantRequestCard(APP, groupMsg('om_g5'), GROUP, REQUESTER);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
    expect(isThrottled(APP, GROUP, REQUESTER)).toBe(false);
  });

  it('chat name lookup miss → DM card still sent with a short chat id placeholder', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([]);
    vi.mocked(getChatName).mockResolvedValue(null);
    await maybeSendGrantRequestCard(APP, groupMsg('om_g6'), GROUP, REQUESTER);
    const [, , card] = vi.mocked(sendUserMessage).mock.calls[0] as any[];
    expect(card).toContain(GROUP.slice(0, 10));
  });
});
