/**
 * 自助授权申请卡的投递路线（maybeSendGrantRequestCard）：
 * grantRequestToOwnerDm 默认关 → 与改动前完全一致（群内卡、p2p 不发卡）；开启后：会话里有管理员 → 卡片回复在原会话（原行为）；会话里没有管理员（p2p / 群里查不到管理员）
 * → 卡片改投主 owner 私聊 + 给申请人中性回执；私聊投递失败或 owner 维度超限时撤 pending 静默
 * （群里已确认没有管理员，不留没人能点的卡），发送失败退还 owner 维度名额。
 *
 * Run: bunx vitest run test/grant-request-dm-route.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

import { registerBot, getBot, loadBotConfigs, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { maybeSendGrantRequestCard } from '../src/im/lark/event-dispatcher.js';
import { tryHandleGrantCommand } from '../src/im/lark/grant-command.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { requestGrantForAskClicker } from '../src/im/lark/ask-grant-request.js';
import { checkNonce, isThrottled, throttleReason, updatePendingGrantLimits, getPendingGrantLimits, OWNER_DM_MAX_PER_WINDOW, tryReserveOwnerDmSlot, _resetForTest as _resetGrantPending, _simulateRestartForTest } from '../src/im/lark/grant-pending.js';
import { clearChatMemberCache } from '../src/im/lark/grant-owner.js';
import { replyMessage, sendUserMessage, listChatMemberOpenIds, getChatName, getUserProfile, findChatUserMember } from '../src/im/lark/client.js';
import { listObservedBots, recordObservedBots } from '../src/services/observed-bots-store.js';

const APP = 'dm_route_app';
const OWNER = 'ou_owner';
const REQUESTER = 'ou_requester';
const GROUP = 'oc_group_chat';
const P2P = 'oc_p2p_chat';

function registerRestrictedBot(extra: Record<string, unknown> = {}) {
  process.env.BOTS_CONFIG = join(tempDir, 'bots.json');
  writeFileSync(process.env.BOTS_CONFIG, JSON.stringify([{
    larkAppId: APP,
    larkAppSecret: 's',
    cliId: 'claude-code',
    allowedUsers: [OWNER],
    grantRequestToOwnerDm: true,
    ...extra,
  }]));
  loadBotConfigs().forEach(config => registerBot(config));
  const bot = getBot(APP);
  bot.botOpenId = 'ou_self_bot';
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

function grantCommandMessage(id: string, appId?: string) {
  return {
    message_id: id,
    chat_id: GROUP,
    chat_type: 'group',
    content: JSON.stringify({ text: '@_user_1 /grant @_user_2' }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'ou_self_bot' }, name: 'SelfBot' },
      { key: '@_user_2', id: { open_id: REQUESTER, ...(appId ? { app_id: appId } : {}) }, name: 'ExternalBot' },
    ],
  };
}

function findCardValue(card: any, action: string): any {
  if (card?.value?.action === action) return card.value;
  if (Array.isArray(card)) {
    for (const child of card) {
      const found = findCardValue(child, action);
      if (found) return found;
    }
  } else if (card && typeof card === 'object') {
    for (const child of Object.values(card)) {
      const found = findCardValue(child, action);
      if (found) return found;
    }
  }
  return undefined;
}

async function actOnLatestInChatCard(action: 'grant_chat' | 'grant_deny', replayGrantedMessage = vi.fn()) {
  const calls = vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive');
  const value = findCardValue(JSON.parse(calls.at(-1)![2] as string), action);
  const response = await handleCardAction({
    operator: { open_id: OWNER },
    context: { open_message_id: 'om_grant_card' },
    action: { value: { ...value, action } },
  } as any, { activeSessions: new Map(), sessionReply: vi.fn(), lastRepoScan: new Map(), replayGrantedMessage } as any, APP);
  return { response, replayGrantedMessage, value };
}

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
  afterEach(() => { delete process.env.BOTS_CONFIG; rmSync(tempDir, { recursive: true, force: true }); });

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

  it('旧 /grant 身份查询晚于自助新卡被拒绝时，共享代次阻止重开 pending 和旧卡', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let releaseOld!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOld = resolve; }));
    const oldCommand = tryHandleGrantCommand(APP, grantCommandMessage('om_cross_old_grant'), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));

    const message = groupMsg('om_cross_new_request');
    await maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));
    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    await actOnLatestInChatCard('grant_deny');
    expect(throttleReason(APP, GROUP, REQUESTER)).toBe('denied');

    releaseOld(null);
    await oldCommand;

    expect(throttleReason(APP, GROUP, REQUESTER)).toBe('denied');
    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
  });

  it('已有自助卡被批准时，正在身份解析的旧 /grant 不得再开卡', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    const message = groupMsg('om_existing_approved_request');
    await maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));
    let releaseGrant!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseGrant = resolve; }));
    const command = tryHandleGrantCommand(APP, grantCommandMessage('om_grant_during_existing_approval'), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));

    const { response, replayGrantedMessage } = await actOnLatestInChatCard('grant_chat');
    expect(response?.toast).toBeUndefined();
    expect(replayGrantedMessage.mock.calls.map(call => call[0].message.message_id)).toEqual(['om_existing_approved_request']);
    releaseGrant(null);
    await command;

    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    expect(throttleReason(APP, GROUP, REQUESTER)).toBeNull();
    expect(replayGrantedMessage).toHaveBeenCalledTimes(1);
  });

  it('已有自助卡被拒绝时，正在身份解析的旧 /grant 不得覆盖 denied', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    const message = groupMsg('om_existing_denied_request');
    await maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));
    let releaseGrant!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseGrant = resolve; }));
    const command = tryHandleGrantCommand(APP, grantCommandMessage('om_grant_during_existing_denial'), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));

    await actOnLatestInChatCard('grant_deny');
    releaseGrant(null);
    await command;

    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    expect(throttleReason(APP, GROUP, REQUESTER)).toBe('denied');
  });

  it('双 open_id+app_id 的首次 bot 授权保留 open_id 主体并自动登记真实 bot 名', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    vi.mocked(getUserProfile).mockResolvedValue(null);

    await tryHandleGrantCommand(APP, grantCommandMessage('om_first_new_bot', 'cli_first_new_bot'), OWNER);
    const { response, value } = await actOnLatestInChatCard('grant_chat');

    expect(response?.toast).toBeUndefined();
    expect(value.target_open_ids).toEqual([REQUESTER]);
    expect(value.target_identities).toEqual(['bot']);
    expect(listObservedBots(tempDir, APP, GROUP).map(entry => ({ openId: entry.openId, name: entry.name })))
      .toEqual([{ openId: REQUESTER, name: 'ExternalBot' }]);
  });

  it('旧申请发卡失败只按 nonce 清理自己，不撤掉较新的 /grant pending', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let rejectOldSend!: (error: Error) => void;
    vi.mocked(replyMessage).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOldSend = reject; }));
    const message = groupMsg('om_old_send_failure');
    const oldRequest = maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));
    await vi.waitFor(() => expect(replyMessage).toHaveBeenCalledTimes(1));

    await tryHandleGrantCommand(APP, grantCommandMessage('om_newer_grant_before_old_failure'), OWNER);
    const newerNonce = findCardValue(JSON.parse(vi.mocked(replyMessage).mock.calls.at(-1)![2] as string), 'grant_chat').nonce;
    rejectOldSend(new Error('old send failed'));

    await expect(oldRequest).resolves.toBe('send_failed');
    expect(checkNonce(APP, GROUP, REQUESTER, newerNonce)).toBe(true);
  });

  it('旧发送失败发生在较新 /grant 仍在查询时，也不得淘汰该准备或消费命令', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let rejectOldSend!: (error: Error) => void;
    vi.mocked(replyMessage).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOldSend = reject; }));
    const message = groupMsg('om_old_send_failure_during_prepare');
    const oldRequest = maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));
    await vi.waitFor(() => expect(replyMessage).toHaveBeenCalledTimes(1));
    let releaseNewerProfile!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseNewerProfile = resolve; }));
    const newerCommand = tryHandleGrantCommand(APP, grantCommandMessage('om_newer_grant_still_preparing'), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));

    rejectOldSend(new Error('old send failed'));
    await expect(oldRequest).resolves.toBe('send_failed');
    releaseNewerProfile(null);
    await newerCommand;

    const cards = vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive');
    expect(cards).toHaveLength(2); // 第一次是旧发送尝试，第二次才是新命令真正发卡。
    expect(cards[1]![1]).toBe('om_newer_grant_still_preparing');
    const nonce = findCardValue(JSON.parse(cards[1]![2] as string), 'grant_chat').nonce;
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(true);
  });

  it('提前登记后的身份读取异常按 nonce 回滚，修复数据后可立即重试发卡', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    const observedPath = join(tempDir, `observed-bots-${APP}-${GROUP}.json`);
    writeFileSync(observedPath, JSON.stringify({ [REQUESTER]: null }));
    const firstMessage = groupMsg('om_malformed_observed');
    const first = requestEvent(firstMessage, 'app');

    await expect(maybeSendGrantRequestCard(APP, firstMessage, GROUP, REQUESTER, first)).resolves.toBe('send_failed');
    expect(throttleReason(APP, GROUP, REQUESTER)).toBeNull();
    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(0);

    writeFileSync(observedPath, '{}');
    const retryMessage = groupMsg('om_observed_retry');
    await expect(maybeSendGrantRequestCard(APP, retryMessage, GROUP, REQUESTER, requestEvent(retryMessage, 'app')))
      .resolves.toBe('card_sent');
    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
  });

  it.each(['send', 'prepare'] as const)('较新自助 %s 失败回滚后，仍在解析的旧 /grant 恢复为最新存活意图并发卡', async mode => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let releaseOldProfile!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOldProfile = resolve; }));
    const oldCommand = tryHandleGrantCommand(APP, grantCommandMessage(`om_old_grant_before_${mode}_failure`), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));
    if (mode === 'prepare') {
      writeFileSync(join(tempDir, `observed-bots-${APP}-${GROUP}.json`), JSON.stringify({ [REQUESTER]: null }));
    } else {
      vi.mocked(replyMessage).mockRejectedValueOnce(new Error('newer self send failed'));
    }
    const message = groupMsg(`om_newer_self_${mode}_failure`);

    await expect(maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app')))
      .resolves.toBe('send_failed');
    expect(throttleReason(APP, GROUP, REQUESTER)).toBeNull();
    releaseOldProfile(null);
    await oldCommand;

    const cards = vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive');
    expect(cards).toHaveLength(mode === 'send' ? 2 : 1);
    expect(cards.at(-1)![1]).toBe(`om_old_grant_before_${mode}_failure`);
    const nonce = findCardValue(JSON.parse(cards.at(-1)![2] as string), 'grant_chat').nonce;
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(true);
  });

  it.each([
    { action: 'grant_deny' as const, expected: 'denied' as const },
    { action: 'grant_chat' as const, expected: null },
  ])('较新自助卡已 $action 后，发送失败回滚不得恢复旧 /grant 或推翻权威终态', async ({ action, expected }) => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let releaseOldProfile!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOldProfile = resolve; }));
    const oldCommand = tryHandleGrantCommand(APP, grantCommandMessage(`om_old_grant_before_${action}`), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));
    let rejectNewerSend!: (error: Error) => void;
    vi.mocked(replyMessage).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectNewerSend = reject; }));
    const message = groupMsg(`om_newer_self_${action}_before_send_failure`);
    const newerRequest = maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));
    await vi.waitFor(() => expect(replyMessage).toHaveBeenCalledTimes(1));

    const { response } = await actOnLatestInChatCard(action);
    expect(response?.toast).toBeUndefined();
    rejectNewerSend(new Error('response lost after decision'));
    await expect(newerRequest).resolves.toBe('send_failed');
    releaseOldProfile(null);
    await oldCommand;

    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    expect(throttleReason(APP, GROUP, REQUESTER)).toBe(expected);
  });

  it('已送达并被拒绝的高水位之后，另一次失败不得复活冷却前的旧 /grant', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let releaseOldProfile!: (v: null) => void;
    let oldCommand!: Promise<boolean>;
    try {
      vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOldProfile = resolve; }));
      oldCommand = tryHandleGrantCommand(APP, grantCommandMessage('om_retired_before_later_failure'), OWNER);
      await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));
      const deliveredMessage = groupMsg('om_delivered_then_denied');
      await maybeSendGrantRequestCard(APP, deliveredMessage, GROUP, REQUESTER, requestEvent(deliveredMessage, 'app'));
      await actOnLatestInChatCard('grant_deny');
      expect(throttleReason(APP, GROUP, REQUESTER)).toBe('denied');

      now += 11 * 60 * 1000;
      vi.mocked(replyMessage).mockRejectedValueOnce(new Error('later self send failed'));
      const laterMessage = groupMsg('om_later_failure_after_denied_cooldown');
      await expect(maybeSendGrantRequestCard(APP, laterMessage, GROUP, REQUESTER, requestEvent(laterMessage, 'app')))
        .resolves.toBe('send_failed');
      releaseOldProfile(null);
      await oldCommand;

      const cards = vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive');
      expect(cards.map(call => call[1])).toEqual(['om_delivered_then_denied', 'om_later_failure_after_denied_cooldown']);
      expect(throttleReason(APP, GROUP, REQUESTER)).toBeNull();
    } finally {
      if (releaseOldProfile) releaseOldProfile(null);
      await oldCommand;
      clock.mockRestore();
    }
  });

  it('旧 /grant 已解析但仍被新自助发送压制时保留 standby，新卡失败后才补发', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let releaseOldProfile!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOldProfile = resolve; }));
    const oldCommand = tryHandleGrantCommand(APP, grantCommandMessage('om_completed_standby_grant'), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));
    let rejectNewerSend!: (error: Error) => void;
    vi.mocked(replyMessage).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectNewerSend = reject; }));
    const message = groupMsg('om_standby_newer_self');
    const newerRequest = maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));
    await vi.waitFor(() => expect(replyMessage).toHaveBeenCalledTimes(1));

    releaseOldProfile(null);
    await new Promise(resolve => setImmediate(resolve));
    rejectNewerSend(new Error('newer self failed after old command resolved'));
    await expect(newerRequest).resolves.toBe('send_failed');
    await oldCommand;

    const cards = vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive');
    expect(cards).toHaveLength(2);
    expect(cards[1]![1]).toBe('om_completed_standby_grant');
    const nonce = findCardValue(JSON.parse(cards[1]![2] as string), 'grant_chat').nonce;
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(true);
  });

  it('限制变更成功即确认并持久化交付，迟到的发送失败不得删除新卡或恢复旧命令', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let releaseOldProfile!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOldProfile = resolve; }));
    const oldCommand = tryHandleGrantCommand(APP, grantCommandMessage('om_old_grant_before_limit_ack'), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));
    let rejectNewerSend!: (error: Error) => void;
    vi.mocked(replyMessage).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectNewerSend = reject; }));
    const message = groupMsg('om_limit_ack_before_send_failure');
    const newerRequest = maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));
    await vi.waitFor(() => expect(replyMessage).toHaveBeenCalledTimes(1));
    const nonce = findCardValue(JSON.parse(vi.mocked(replyMessage).mock.calls[0]![2] as string), 'grant_chat').nonce;

    expect(updatePendingGrantLimits(APP, GROUP, [REQUESTER], nonce, { quota: 7 })).toBe('ok');
    expect(getPendingGrantLimits(APP, GROUP, REQUESTER)?.quota).toBe(7);
    rejectNewerSend(new Error('late send failure after limit ack'));
    await expect(newerRequest).resolves.toBe('send_failed');
    releaseOldProfile(null);
    await oldCommand;

    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(true);
    _simulateRestartForTest();
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(true);
    expect(getPendingGrantLimits(APP, GROUP, REQUESTER)?.quota).toBe(7);
  });

  it('ask 交付失败也会唤醒已完成解析的旧 /grant standby', async () => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let releaseOldProfile!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOldProfile = resolve; }));
    const oldCommand = tryHandleGrantCommand(APP, grantCommandMessage('om_old_grant_before_ask_failure'), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));
    let rejectAskDelivery!: (error: Error) => void;
    expect(requestGrantForAskClicker({
      larkAppId: APP, chatId: GROUP, cardMessageId: 'om_ask_standby', rootMessageId: null,
    }, REQUESTER, {
      resolveTargetName: async () => undefined,
      resolveGrantApprover: async () => OWNER,
      deliverCard: () => new Promise((_resolve, reject) => { rejectAskDelivery = reject; }),
    })).toBe('sent');

    releaseOldProfile(null);
    await new Promise(resolve => setImmediate(resolve));
    rejectAskDelivery(new Error('ask delivery failed'));
    await oldCommand;

    const cards = vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive');
    expect(cards).toHaveLength(1);
    expect(cards[0]![1]).toBe('om_old_grant_before_ask_failure');
    const nonce = findCardValue(JSON.parse(cards[0]![2] as string), 'grant_chat').nonce;
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(true);
  });

  it.each(['self', 'ask'] as const)('三层 %s 中间层恢复原 nonce，较新 owner 失败不会吞掉全部申请', async mode => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let releaseOldestProfile!: (v: null) => void;
    vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseOldestProfile = resolve; }));
    const oldest = tryHandleGrantCommand(APP, grantCommandMessage(`om_three_layer_oldest_${mode}`), OWNER);
    await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(1));

    let releaseMiddle!: () => void;
    let middle: Promise<unknown>;
    let middleAskDelivered = 0;
    let deliveredAskNonce = '';
    if (mode === 'self') {
      vi.mocked(getUserProfile).mockImplementationOnce(() => new Promise<null>(resolve => { releaseMiddle = () => resolve(null); }));
      const message = groupMsg('om_three_layer_middle_self');
      middle = maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message));
      await vi.waitFor(() => expect(getUserProfile).toHaveBeenCalledTimes(2));
    } else {
      expect(requestGrantForAskClicker({
        larkAppId: APP, chatId: GROUP, cardMessageId: 'om_three_layer_middle_ask', rootMessageId: null,
      }, REQUESTER, {
        resolveTargetName: () => new Promise<string>(resolve => { releaseMiddle = () => resolve('中间层'); }),
        resolveGrantApprover: async () => OWNER,
        deliverCard: async (_target, cardJson) => {
          middleAskDelivered++;
          deliveredAskNonce = findCardValue(JSON.parse(cardJson), 'grant_chat').nonce;
        },
      })).toBe('sent');
      middle = Promise.resolve();
    }

    vi.mocked(replyMessage).mockRejectedValueOnce(new Error('newer owner send failed'));
    const newer = tryHandleGrantCommand(APP, grantCommandMessage(`om_three_layer_newer_${mode}`), OWNER);
    await newer;
    releaseOldestProfile(null);
    await new Promise(resolve => setImmediate(resolve));
    releaseMiddle();
    await Promise.all([oldest, newer, middle]);
    await new Promise(resolve => setTimeout(resolve, 0));

    const cards = vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive');
    expect(cards.some(call => call[1] === `om_three_layer_oldest_${mode}`)).toBe(false);
    expect(cards).toHaveLength(mode === 'self' ? 2 : 1);
    const recoveredNonce = mode === 'self'
      ? findCardValue(JSON.parse(cards.at(-1)![2] as string), 'grant_chat').nonce
      : deliveredAskNonce;
    expect(recoveredNonce).toBeTruthy();
    expect(checkNonce(APP, GROUP, REQUESTER, recoveredNonce)).toBe(true);
    expect(middleAskDelivered).toBe(mode === 'ask' ? 1 : 0);
  });

  it.each([
    { mode: 'self', order: 'newer-fails-first' },
    { mode: 'self', order: 'older-succeeds-first' },
    { mode: 'ask', order: 'newer-fails-first' },
    { mode: 'ask', order: 'older-succeeds-first' },
  ] as const)('在途 $mode 被替换后，新 owner 失败保留原 nonce（$order）', async ({ mode, order }) => {
    registerRestrictedBot({ grantRequestToOwnerDm: undefined });
    let finishOlder!: () => void;
    let older: Promise<unknown>;
    let olderNonce = '';
    if (mode === 'self') {
      vi.mocked(replyMessage).mockImplementationOnce(() => new Promise<string>(resolve => { finishOlder = () => resolve('om_older_self_sent'); }));
      const message = groupMsg(`om_inflight_self_${order}`);
      older = maybeSendGrantRequestCard(APP, message, GROUP, REQUESTER, requestEvent(message, 'app'));
      await vi.waitFor(() => expect(replyMessage).toHaveBeenCalledTimes(1));
      olderNonce = findCardValue(JSON.parse(vi.mocked(replyMessage).mock.calls[0]![2] as string), 'grant_chat').nonce;
    } else {
      let deliveryStarted = false;
      expect(requestGrantForAskClicker({
        larkAppId: APP, chatId: GROUP, cardMessageId: `om_inflight_ask_${order}`, rootMessageId: null,
      }, REQUESTER, {
        resolveTargetName: async () => undefined,
        resolveGrantApprover: async () => OWNER,
        deliverCard: (_target, cardJson) => {
          deliveryStarted = true;
          olderNonce = findCardValue(JSON.parse(cardJson), 'grant_chat').nonce;
          return new Promise<void>(resolve => { finishOlder = resolve; });
        },
      })).toBe('sent');
      older = Promise.resolve();
      await vi.waitFor(() => expect(deliveryStarted).toBe(true));
    }

    let rejectNewer!: (error: Error) => void;
    vi.mocked(replyMessage).mockImplementationOnce(() => new Promise<string>((_resolve, reject) => { rejectNewer = reject; }));
    const newer = tryHandleGrantCommand(APP, grantCommandMessage(`om_inflight_owner_${mode}_${order}`), OWNER);
    await vi.waitFor(() => expect(replyMessage).toHaveBeenCalledTimes(mode === 'self' ? 2 : 1));
    const newerNonce = findCardValue(JSON.parse(vi.mocked(replyMessage).mock.calls.at(-1)![2] as string), 'grant_chat').nonce;

    if (order === 'newer-fails-first') {
      rejectNewer(new Error('newer owner failed first'));
      await newer;
      finishOlder();
      await older;
    } else {
      finishOlder();
      await older;
      await new Promise(resolve => setImmediate(resolve));
      rejectNewer(new Error('newer owner failed after older delivery'));
      await newer;
    }
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(checkNonce(APP, GROUP, REQUESTER, olderNonce)).toBe(true);
    expect(checkNonce(APP, GROUP, REQUESTER, newerNonce)).toBe(false);
    _simulateRestartForTest();
    expect(checkNonce(APP, GROUP, REQUESTER, olderNonce)).toBe(true);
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
  afterEach(() => { delete process.env.BOTS_CONFIG; rmSync(tempDir, { recursive: true, force: true }); });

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

  it('首条慢解析在首个 await 前登记，后续 bot 消息批准后仍按到达序重放', async () => {
    registerRestrictedBot();
    let releaseOldRoute!: (members: string[]) => void;
    vi.mocked(listChatMemberOpenIds).mockImplementationOnce(() => new Promise(resolve => { releaseOldRoute = resolve; }));
    const older = requestEvent(groupMsg('om_ordered_old'), 'app');
    const newer = requestEvent(groupMsg('om_ordered_new'), 'app');

    const oldRequest = maybeSendGrantRequestCard(APP, older.message, GROUP, REQUESTER, older);
    await vi.waitFor(() => expect(listChatMemberOpenIds).toHaveBeenCalledTimes(1));
    await expect(maybeSendGrantRequestCard(APP, newer.message, GROUP, REQUESTER, newer)).resolves.toBe('held');
    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(0);

    releaseOldRoute([OWNER, REQUESTER]);
    await expect(oldRequest).resolves.toBe('card_sent');
    const { response, replayGrantedMessage } = await actOnLatestInChatCard('grant_chat');

    expect(response?.toast).toBeUndefined();
    expect(replayGrantedMessage.mock.calls.map(call => call[0].message.message_id)).toEqual(['om_ordered_old', 'om_ordered_new']);
  });

  it('较新 /grant 已批准并重放旧消息后，旧自助解析恢复不得再开卡或重复重放', async () => {
    registerRestrictedBot();
    let releaseOldRoute!: (members: string[]) => void;
    vi.mocked(listChatMemberOpenIds).mockImplementationOnce(() => new Promise(resolve => { releaseOldRoute = resolve; }));
    const older = requestEvent(groupMsg('om_approved_old'), 'app');
    const oldRequest = maybeSendGrantRequestCard(APP, older.message, GROUP, REQUESTER, older);
    await vi.waitFor(() => expect(listChatMemberOpenIds).toHaveBeenCalledTimes(1));

    await tryHandleGrantCommand(APP, grantCommandMessage('om_newer_approved_grant'), OWNER);
    const { response, replayGrantedMessage } = await actOnLatestInChatCard('grant_chat');
    expect(response?.toast).toBeUndefined();
    expect(replayGrantedMessage.mock.calls.map(call => call[0].message.message_id)).toEqual(['om_approved_old']);
    expect(throttleReason(APP, GROUP, REQUESTER)).toBeNull();

    releaseOldRoute([OWNER, REQUESTER]);
    await expect(oldRequest).resolves.toBe('held');
    expect(vi.mocked(replyMessage).mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    expect(replayGrantedMessage.mock.calls).toHaveLength(1);
    expect(throttleReason(APP, GROUP, REQUESTER)).toBeNull();
  });

  it('ask 卡片无权限点击在 grantRequestToOwnerDm=true 且群内无管理员时转投 owner 私聊（dm_group + 群名）', async () => {
    registerRestrictedBot();
    vi.mocked(listChatMemberOpenIds).mockResolvedValue([REQUESTER]);
    vi.mocked(getChatName).mockResolvedValue('值班群');

    expect(requestGrantForAskClicker({
      larkAppId: APP,
      chatId: GROUP,
      cardMessageId: 'om_ask_dm_route',
      rootMessageId: 'om_ask_root',
    }, REQUESTER)).toBe('sent');

    await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1));
    expect(replyMessage).not.toHaveBeenCalled();
    const [, to, card, msgType] = vi.mocked(sendUserMessage).mock.calls[0] as any[];
    expect([to, msgType]).toEqual([OWNER, 'interactive']);
    expect(card).toContain('"delivery":"dm_group"');
    expect(card).toContain('"chat_name":"值班群"');
    expect(card).toContain('值班群');
    const nonce = nonceOf(card);
    await new Promise(resolve => setTimeout(resolve, 0));
    _simulateRestartForTest();
    expect(checkNonce(APP, GROUP, REQUESTER, nonce)).toBe(true);
  });
});
