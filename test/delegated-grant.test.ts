/**
 * delegated-grant：同一 owner 的同机 Bot @ 本 bot 时，同条消息被点名的人自动获得本群 talk 授权。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

const replyMock = vi.fn(async (..._args: any[]) => 'om_reply');
// 默认所有目标都判为真人；以 bot 结尾的 id 判为 bot（验证结果卡不用 <at> 唤醒 bot）。
const isHumanMock = vi.fn(async (_larkAppId: string, openId: string) => !openId.endsWith('bot'));
vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    replyMessage: (...a: any[]) => replyMock(...a),
    isHumanOpenId: (...a: any[]) => isHumanMock(...(a as [string, string])),
  };
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyDelegatedGrants, resolveGrantDelegator } from '../src/im/lark/delegated-grant.js';
import { registerBot, getBot, loadBotConfigs } from '../src/bot-registry.js';
import { canTalk, canOperate, evaluateBotTalk } from '../src/im/lark/event-dispatcher.js';
import { applyPlatformTeamSync } from '../src/services/platform-team-store.js';
import { recordTeamGroup } from '../src/services/team-groups-store.js';
import { DEFAULT_GRANT_QUOTA } from '../src/services/grant-policy.js';
import * as grantStore from '../src/services/grant-store.js';
import { computeBotAdminUnions, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import { recordTeamBot } from '../src/services/team-bots-store.js';

const RECV = 'bd';
const SIB_OPEN = 'ou_sib_bot';
const SIB_UNION = 'on_sib_bot';
const OTHER_OPEN = 'ou_other_bot';
const OTHER_UNION = 'on_other_bot';
const SIB = { senderIds: [SIB_OPEN, 'cli_sib'], senderUnionId: SIB_UNION };
const OTHER_OWNER_SIB = { senderIds: [OTHER_OPEN, 'cli_other'], senderUnionId: OTHER_UNION };

/** 兄弟 bot 的开场卡：interactive 内容里的 at 只是 @_user_N 占位，真实身份在 mentions[]。 */
function kickoffCard(extraMentions: Array<{ open_id: string; name: string }> = [{ open_id: 'ou_req', name: '提需求的人' }]) {
  return {
    message_id: 'om_kickoff', chat_id: 'oc_room', message_type: 'interactive',
    content: JSON.stringify({ title: '开工', elements: [[{ tag: 'at', user_id: '@_user_1' }]] }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'ou_self_bot' }, name: 'crossdev' },
      ...extraMentions.map((m, i) => ({ key: `@_user_${i + 2}`, id: { open_id: m.open_id }, name: m.name })),
    ],
  };
}

async function publishAdmins(dir: string, appId: string, raw: string[], unionOf: Record<string, string>): Promise<void> {
  const { snapshot } = await computeBotAdminUnions(raw, new Map(raw.map(r => [r, `ou_${r}`])), async ou => unionOf[ou.slice(3)]);
  writeBotAdminUnions(dir, appId, snapshot);
}

let dir: string;
beforeEach(async () => {
  replyMock.mockClear();
  isHumanMock.mockClear();
  // mockResolvedValue/mockImplementation 会跨用例保留，这里统一还原默认判定，避免污染后续用例。
  isHumanMock.mockImplementation(async (_larkAppId: string, openId: string) => !openId.endsWith('bot'));
  dir = mkdtempSync(join(tmpdir(), 'botmux-delegated-grant-'));
  process.env.BOTS_CONFIG = join(dir, 'bots.json');
  process.env.SESSION_DATA_DIR = dir;
  writeFileSync(process.env.BOTS_CONFIG, JSON.stringify([
    { larkAppId: RECV, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['owner@example.com'] },
    { larkAppId: 'cli_sib', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['on_owner'] },
    { larkAppId: 'cli_other', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['on_someone'] },
  ], null, 2), 'utf-8');
  writeFileSync(join(dir, 'bot-union-ids.json'), JSON.stringify({
    cli_sib: { unionId: SIB_UNION, learnedAt: 1 },
    cli_other: { unionId: OTHER_UNION, learnedAt: 1 },
  }));
  await publishAdmins(dir, RECV, ['owner@example.com'], { 'owner@example.com': 'on_owner' });
  await publishAdmins(dir, 'cli_sib', ['on_owner'], {});
  await publishAdmins(dir, 'cli_other', ['on_someone'], {});
  registerBot(loadBotConfigs().find(c => c.larkAppId === RECV)!);
  const bot = getBot(RECV);
  bot.botOpenId = 'ou_self_bot';
  bot.resolvedAllowedUsers = ['ou_owner'];
});
afterEach(() => {
  delete process.env.BOTS_CONFIG;
  delete process.env.SESSION_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe('resolveGrantDelegator', () => {
  it('only a same-owner sibling bot delegates; another owner\'s sibling, team peers and strangers do not', () => {
    expect(resolveGrantDelegator(RECV, SIB)).toBe('sameOwnerBot');
    expect(resolveGrantDelegator(RECV, OTHER_OWNER_SIB)).toBeUndefined();
    recordTeamBot(dir, { unionId: 'on_team_bot' });
    expect(resolveGrantDelegator(RECV, { senderIds: ['ou_team_bot'], senderUnionId: 'on_team_bot' })).toBeUndefined();
    expect(resolveGrantDelegator(RECV, { senderIds: ['ou_stranger_bot'] })).toBeUndefined();
  });

  it('trustSameOwnerBots=false turns delegation off', () => {
    getBot(RECV).config.trustSameOwnerBots = false;
    expect(resolveGrantDelegator(RECV, SIB)).toBeUndefined();
  });
});

describe('applyDelegatedGrants', () => {
  it('grants the person the sibling @-mentioned: talk only, this chat only, default limits, result card replied', async () => {
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(false);

    const granted = await applyDelegatedGrants(RECV, kickoffCard(), { chatType: 'group', ...SIB });

    expect(granted).toEqual(['ou_req']);
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(true);
    expect(canTalk(RECV, 'oc_other', 'ou_req')).toBe(false);
    expect(canOperate(RECV, 'oc_room', 'ou_req')).toBe(false);
    expect(getBot(RECV).config.quotaState?.['chat:oc_room:ou_req']?.limit).toBe(DEFAULT_GRANT_QUOTA);

    expect(replyMock).toHaveBeenCalledTimes(1);
    const [, messageId, content, msgType] = replyMock.mock.calls[0]!;
    expect(messageId).toBe('om_kickoff');
    expect(msgType).toBe('interactive');
    expect(content).toContain('<at id=ou_req></at>');
  });

  it('通讯录不可见且 mention 无名的目标保持改动前原生 <at> 兜底，不渲染 masked 占位 id', async () => {
    isHumanMock.mockResolvedValue(false); // 41050/瞬时失败：无法确认是人还是 bot
    const msg = kickoffCard([{ open_id: 'ou_unknown_x', name: '' } as unknown as { open_id: string; name: string }]);

    const granted = await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB });

    expect(granted).toEqual(['ou_unknown_x']);
    const content = replyMock.mock.calls[0]![2] as string;
    expect(content).toContain('<at id=ou_unknown_x></at>');
    expect(content).not.toContain('…');
  });

  it("uses the bot owner's configured /grant defaults", async () => {
    getBot(RECV).config.messageQuota = { defaultLimit: 50 };
    getBot(RECV).config.grantDefaultDurationMs = 24 * 60 * 60 * 1000;
    const before = Date.now();

    await applyDelegatedGrants(RECV, kickoffCard(), { chatType: 'group', ...SIB });

    expect(getBot(RECV).config.quotaState?.['chat:oc_room:ou_req']?.limit).toBe(50);
    const expiresAt = getBot(RECV).config.grantExpiryState?.['chat:oc_room:ou_req']?.expiresAt ?? 0;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
  });

  it("another owner's sibling grants nothing", async () => {
    const granted = await applyDelegatedGrants(RECV, kickoffCard(), { chatType: 'group', ...OTHER_OWNER_SIB });
    expect(granted).toEqual([]);
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(false);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('switch off → nothing granted', async () => {
    getBot(RECV).config.trustSameOwnerBots = false;
    const granted = await applyDelegatedGrants(RECV, kickoffCard(), { chatType: 'group', ...SIB });
    expect(granted).toEqual([]);
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(false);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('does nothing when the message does not @ this bot (checked in the function, not only at the call site)', async () => {
    const msg = { ...kickoffCard(), mentions: kickoffCard().mentions.filter(m => m.id.open_id !== 'ou_self_bot') };
    const granted = await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB });
    expect(granted).toEqual([]);
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(false);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('does nothing outside group chats', async () => {
    const granted = await applyDelegatedGrants(RECV, kickoffCard(), { chatType: 'p2p', ...SIB });
    expect(granted).toEqual([]);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('skips people who can already talk, the sender itself and @all — no write, no reply', async () => {
    const msg = kickoffCard([
      { open_id: 'ou_owner', name: 'owner' },
      { open_id: SIB_OPEN, name: '兄弟 bot 自己' },
      { open_id: 'all', name: '所有人' },
    ]);
    const granted = await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB });
    expect(granted).toEqual([]);
    expect(getBot(RECV).config.chatGrants?.['oc_room']).toBeUndefined();
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('skips a learned teammate even when the mention has no app_id: no grant or card', async () => {
    recordTeamBot(dir, { unionId: 'on_team_bot' });
    const msg = kickoffCard([]);
    const id = { open_id: 'ou_team_bot', union_id: 'on_team_bot' };
    msg.mentions.push({ key: '@_user_2', id, name: 'Peer' });
    expect(evaluateBotTalk(RECV, msg.chat_id, id.open_id, id.union_id).reason).toBe('teamBot');

    expect(await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB })).toEqual([]);
    expect(canTalk(RECV, msg.chat_id, id.open_id)).toBe(false);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('skips only the matched external roster pair, not an unverified union or a mismatched app', async () => {
    applyPlatformTeamSync(dir, { rev: 'r1', teams: [{
      teamId: 't1', teamName: 'Team', groupChatIds: [], memberUnionIds: [],
      bots: [{ appId: RECV }, { appId: 'cli_ext', unionId: 'on_ext', external: true }],
    }] });
    const msg = kickoffCard([]);
    const id = { open_id: 'ou_ext_bot', union_id: 'on_ext', app_id: 'cli_ext' };
    msg.mentions.push({ key: '@_user_2', id, name: 'External' });
    expect(evaluateBotTalk(RECV, msg.chat_id, id.open_id, id.union_id, id.app_id).reason).toBe('teamBot');
    expect(await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB })).toEqual([]);
    expect(replyMock).not.toHaveBeenCalled();

    const unpaired = kickoffCard([]);
    const missing = { open_id: 'ou_unverified', union_id: 'on_ext' };
    const mismatch = { ...id, open_id: 'ou_other_app_bot', app_id: 'cli_different' };
    unpaired.mentions.push({ key: '@_user_2', id: missing, name: 'External' },
      { key: '@_user_3', id: mismatch, name: 'External' });
    expect(await applyDelegatedGrants(RECV, unpaired, { chatType: 'group', ...SIB }))
      .toEqual([missing.open_id, mismatch.open_id]);
  });

  it('checks each mention independently, including a later complete top-level app_id', async () => {
    applyPlatformTeamSync(dir, { rev: 'r1', teams: [{
      teamId: 't1', teamName: 'Team', groupChatIds: [], memberUnionIds: [],
      bots: [{ appId: RECV }, { appId: 'cli_ext', unionId: 'on_ext', external: true }],
    }] });
    const msg = kickoffCard([{ open_id: 'ou_ext_bot', name: 'External' }]);
    const full = { key: '@_user_3', id: { open_id: 'ou_ext_bot', union_id: 'on_ext' }, app_id: 'cli_ext', name: 'External' };
    const split = { key: '@_user_4', id: { open_id: 'ou_split_bot', union_id: 'on_ext' }, name: 'Other' };
    const appOnly = { key: '@_user_5', id: { open_id: 'ou_split_bot' }, app_id: 'cli_ext', name: 'Other' };
    msg.mentions.push(full, split, appOnly);
    expect(await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB })).toEqual(['ou_split_bot']);
    expect(canTalk(RECV, msg.chat_id, 'ou_ext_bot')).toBe(false);
  });

  describe.each(['sameOwnerBot', 'configuredExternalBot'] as const)('%s write-time checks', source => {
    it.each(['disabled', 'sender blocked', 'target blocked', 'concurrent grant', 'concurrent global grant', 'joined team'])(
      'does not grant the second mention after the first write: %s', async change => {
        const external = source === 'configuredExternalBot';
        const sender = external ? { senderIds: ['ou_ext_bot', 'cli_ext'] } : SIB;
        if (external) getBot(RECV).config.grantDelegateBots = ['cli_ext'];
        const msg = kickoffCard();
        const id = { open_id: 'ou_second', union_id: 'on_second' };
        msg.mentions.push({ key: '@_user_3', id, name: 'Second' });
        const add = grantStore.addChatGrant;
        const independentExpiry = Date.now() + 3600_000;
        const first = vi.spyOn(grantStore, 'addChatGrant').mockImplementationOnce(async (...args) => {
          const result = await add(...args);
          const bot = getBot(RECV);
          if (change === 'disabled') {
            if (external) bot.config.grantDelegateBots = [];
            else bot.config.trustSameOwnerBots = false;
          } else if (change === 'sender blocked') bot.resolvedBlockedUsers = [sender.senderIds[0]!];
          else if (change === 'target blocked') bot.resolvedBlockedUsers = [id.open_id];
          else if (change === 'concurrent grant') {
            await add(RECV, msg.chat_id, id.open_id, 7, independentExpiry);
          } else if (change === 'concurrent global grant') {
            await grantStore.addGlobalGrant(RECV, id.open_id, 7, independentExpiry);
          } else {
            applyPlatformTeamSync(dir, { rev: 'r2', teams: [{
              teamId: 'receiving', teamName: 'Receiving', groupChatIds: [],
              memberUnionIds: [id.union_id], bots: [{ appId: RECV }],
            }] });
          }
          return result;
        });
        try {
          const granted = await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...sender });
          expect(granted).toEqual(['ou_req']);
          expect(replyMock).toHaveBeenCalledTimes(1);
          expect(replyMock.mock.calls[0]![2]).not.toContain('ou_second');
          const cfg = getBot(RECV).config;
          if (change === 'concurrent grant') {
            const key = grantStore.chatQuotaKey(msg.chat_id, id.open_id);
            expect(cfg.quotaState?.[key]?.limit).toBe(7);
            expect(cfg.grantExpiryState?.[key]?.expiresAt).toBe(independentExpiry);
          } else {
            expect(cfg.chatGrants?.[msg.chat_id]).toEqual(['ou_req']);
            if (change === 'concurrent global grant') {
              expect(cfg.quotaState?.[grantStore.globalQuotaKey(id.open_id)]?.limit).toBe(7);
            }
          }
        } finally {
          first.mockRestore();
        }
      },
    );
  });

  it.each([
    ['sameOwnerBot to configuredExternalBot', true],
    ['configuredExternalBot to sameOwnerBot', false],
  ])('keeps granting when another independent delegator source remains: %s', async (_label, initialSameOwnerTrust) => {
    const bot = getBot(RECV);
    bot.config.grantDelegateBots = ['cli_sib'];
    bot.config.trustSameOwnerBots = initialSameOwnerTrust;
    const msg = kickoffCard();
    const id = { open_id: 'ou_second', union_id: 'on_second' };
    msg.mentions.push({ key: '@_user_3', id, name: 'Second' });
    const add = grantStore.addChatGrant;
    const first = vi.spyOn(grantStore, 'addChatGrant').mockImplementationOnce(async (...args) => {
      const result = await add(...args);
      bot.config.trustSameOwnerBots = !initialSameOwnerTrust;
      return result;
    });
    try {
      expect(await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB }))
        .toEqual(['ou_req', 'ou_second']);
      expect(replyMock).toHaveBeenCalledTimes(1);
      expect(bot.config.chatGrants?.[msg.chat_id]).toEqual(['ou_req', 'ou_second']);
    } finally {
      first.mockRestore();
    }
  });

  it('skips a human in the receiving team without a grant or notification, not a different team', async () => {
    applyPlatformTeamSync(dir, { rev: 'r1', teams: [
      { teamId: 'a', teamName: 'A', groupChatIds: [], memberUnionIds: ['on_member'], bots: [{ appId: RECV }] },
      { teamId: 'b', teamName: 'B', groupChatIds: [], memberUnionIds: ['on_other'], bots: [{ appId: 'cli_other' }] },
    ] });
    const msg = kickoffCard([]);
    const member = { open_id: 'ou_member', union_id: 'on_member' };
    msg.mentions.push({ key: '@_user_2', id: member, name: 'Member' });
    expect(await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB })).toEqual([]);
    expect(getBot(RECV).config.chatGrants?.[msg.chat_id]).toBeUndefined();
    expect(replyMock).not.toHaveBeenCalled();
    const other = { open_id: 'ou_other', union_id: 'on_other' };
    msg.mentions.push({ key: '@_user_3', id: other, name: 'Other' });
    expect(await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB })).toEqual(['ou_other']);
  });

  it('rechecks team trust when the roster changes during a multi-target grant', async () => {
    const msg = kickoffCard();
    const id = { open_id: 'ou_peer_bot', union_id: 'on_peer' };
    msg.mentions.push({ key: '@_user_3', id, name: 'Peer' });
    const add = grantStore.addChatGrant;
    const first = vi.spyOn(grantStore, 'addChatGrant').mockImplementationOnce(async (...args) => {
      const result = await add(...args);
      recordTeamBot(dir, { unionId: id.union_id });
      return result;
    });
    try {
      expect(await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB })).toEqual(['ou_req']);
      expect(canTalk(RECV, msg.chat_id, id.open_id)).toBe(false);
    } finally {
      first.mockRestore();
    }
  });

  it('team group trust skips a confirmed bot only; still grants and notifies the person', async () => {
    const msg = kickoffCard();
    Object.assign(msg.mentions[1]!.id, { union_id: 'on_person' });
    recordTeamGroup(dir, 'legacy', msg.chat_id);
    const id = { open_id: 'ou_fresh_bot', app_id: 'cli_fresh' };
    msg.mentions.push({ key: '@_user_3', id, name: 'Fresh' });
    expect(evaluateBotTalk(RECV, msg.chat_id, id.open_id, undefined, id.app_id).reason).toBe('teamBot');
    expect(await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB })).toEqual(['ou_req']);
    expect(canTalk(RECV, msg.chat_id, id.open_id)).toBe(false);
    expect(replyMock).toHaveBeenCalledTimes(1);
    expect(replyMock.mock.calls[0]![2]).not.toContain('Fresh');
  });

  it('grants every other mentioned person in one go and replies once', async () => {
    const msg = kickoffCard([
      { open_id: 'ou_req', name: '提需求的人' },
      { open_id: 'ou_trigger', name: '触发人' },
    ]);
    const granted = await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB });
    expect(granted).toEqual(['ou_req', 'ou_trigger']);
    expect(replyMock).toHaveBeenCalledTimes(1);
  });

  it('a blocked sibling cannot open the door for others', async () => {
    getBot(RECV).resolvedBlockedUsers = [SIB_OPEN];
    const granted = await applyDelegatedGrants(RECV, kickoffCard(), { chatType: 'group', ...SIB });
    expect(granted).toEqual([]);
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(false);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('never grants blocked mention targets and stays silent', async () => {
    getBot(RECV).resolvedBlockedUsers = ['ou_blocked'];
    const msg = kickoffCard([{ open_id: 'ou_blocked', name: '黑名单' }]);
    const granted = await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB });
    expect(granted).toEqual([]);
    expect(getBot(RECV).config.chatGrants?.['oc_room']).toBeUndefined();
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('mentioned bots get talk-only too but are rendered as plain text (no @ wake)', async () => {
    const msg = kickoffCard([
      { open_id: 'ou_needhuman', name: '提需求的人' },
      { open_id: 'ou_third_bot', name: 'ThirdBot' },
    ]);
    const granted = await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB });
    expect(granted.sort()).toEqual(['ou_needhuman', 'ou_third_bot']);
    expect(canOperate(RECV, 'oc_room', 'ou_third_bot')).toBe(false);
    const content = replyMock.mock.calls[0]![2] as string;
    expect(content).toContain('<at id=ou_needhuman></at>');
    expect(content).not.toContain('<at id=ou_third_bot>');
    expect(content).toContain('ThirdBot');
  });

  it('re-grants and re-notifies after an earlier delegated grant expired', async () => {
    const card = kickoffCard();
    expect(await applyDelegatedGrants(RECV, card, { chatType: 'group', ...SIB })).toEqual(['ou_req']);
    // Expire the stored grant, not just the in-memory replica used by canTalk.
    expect(await grantStore.addChatGrant(RECV, card.chat_id, 'ou_req', 7, 1)).toMatchObject({ ok: true });
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(false);

    replyMock.mockClear();
    expect(await applyDelegatedGrants(RECV, card, { chatType: 'group', ...SIB })).toEqual(['ou_req']);
    expect(replyMock).toHaveBeenCalledTimes(1);
    expect(getBot(RECV).config.grantExpiryState?.['chat:oc_room:ou_req']?.expiresAt ?? 0).toBeGreaterThan(Date.now());
  });

  it('mentions are position-free: a /grant token in the text does not hide earlier mentions', async () => {
    const msg = {
      message_id: 'om_text', chat_id: 'oc_room', message_type: 'text',
      content: JSON.stringify({ text: '@_user_2 你看下，@_user_1 可用 /grant 自行加人' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_self_bot' }, name: 'crossdev' },
        { key: '@_user_2', id: { open_id: 'ou_req' }, name: '提需求的人' },
      ],
    };
    const granted = await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...SIB });
    expect(granted).toEqual(['ou_req']);
  });
});

/** 第二条委托来源：owner 显式列出的外部 bot 名单（grantDelegateBots）。 */
describe('configured external delegate bots (grantDelegateBots)', () => {
  const EXT = { senderIds: ['ou_ext_bot', 'cli_ext'] };

  it('matches by open_id or app_id; unlisted bots and the empty default stay out', () => {
    expect(resolveGrantDelegator(RECV, EXT)).toBeUndefined();

    getBot(RECV).config.grantDelegateBots = ['ou_ext_bot'];
    expect(resolveGrantDelegator(RECV, EXT)).toBe('configuredExternalBot');

    getBot(RECV).config.grantDelegateBots = ['cli_ext'];
    expect(resolveGrantDelegator(RECV, EXT)).toBe('configuredExternalBot');

    getBot(RECV).config.grantDelegateBots = ['ou_someone_else'];
    expect(resolveGrantDelegator(RECV, EXT)).toBeUndefined();
  });

  it('the two legs are independent: the list works with trustSameOwnerBots off, and does not admit siblings', () => {
    getBot(RECV).config.trustSameOwnerBots = false;
    getBot(RECV).config.grantDelegateBots = ['ou_ext_bot'];
    expect(resolveGrantDelegator(RECV, EXT)).toBe('configuredExternalBot');
    expect(resolveGrantDelegator(RECV, SIB)).toBeUndefined();
  });

  it('coexists with the sameOwnerBot leg: the sibling keeps its own kind while the list admits the external bot', () => {
    getBot(RECV).config.grantDelegateBots = ['cli_ext'];
    expect(resolveGrantDelegator(RECV, SIB)).toBe('sameOwnerBot');
    expect(resolveGrantDelegator(RECV, EXT)).toBe('configuredExternalBot');
  });

  it('a listed external bot grants end to end: talk only, this chat only, result card replied', async () => {
    getBot(RECV).config.grantDelegateBots = ['ou_ext_bot'];
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(false);

    const granted = await applyDelegatedGrants(RECV, kickoffCard(), { chatType: 'group', ...EXT });

    expect(granted).toEqual(['ou_req']);
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(true);
    expect(canTalk(RECV, 'oc_other', 'ou_req')).toBe(false);
    expect(canOperate(RECV, 'oc_room', 'ou_req')).toBe(false);
    expect(replyMock).toHaveBeenCalledTimes(1);
  });

  it('a mentioned bot this bot already trusts as same-owner needs no grant: nothing written, no card', async () => {
    getBot(RECV).config.grantDelegateBots = ['ou_ext_bot'];
    const msg = kickoffCard([]);
    msg.mentions.push({ key: '@_user_2', id: { open_id: SIB_OPEN, union_id: SIB_UNION }, name: 'Sibling' } as never);

    const granted = await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...EXT });

    expect(granted).toEqual([]);
    expect(canTalk(RECV, 'oc_room', SIB_OPEN)).toBe(false);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('a mentioned bot of another owner still gets the delegated grant', async () => {
    getBot(RECV).config.grantDelegateBots = ['ou_ext_bot'];
    const msg = kickoffCard([]);
    msg.mentions.push({ key: '@_user_2', id: { open_id: OTHER_OPEN, union_id: OTHER_UNION }, name: 'Other' } as never);

    expect(await applyDelegatedGrants(RECV, msg, { chatType: 'group', ...EXT })).toEqual([OTHER_OPEN]);
  });

  it('without the list the same external bot grants nothing (zero behavior change by default)', async () => {
    const granted = await applyDelegatedGrants(RECV, kickoffCard(), { chatType: 'group', ...EXT });
    expect(granted).toEqual([]);
    expect(canTalk(RECV, 'oc_room', 'ou_req')).toBe(false);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('a blocked listed bot cannot open the door for others (open_id and app_id forms both veto)', async () => {
    getBot(RECV).config.grantDelegateBots = ['ou_ext_bot'];
    getBot(RECV).resolvedBlockedUsers = ['cli_ext'];
    const granted = await applyDelegatedGrants(RECV, kickoffCard(), { chatType: 'group', ...EXT });
    expect(granted).toEqual([]);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('bots.json normalization: entries trimmed, blank entries dropped, empty list → undefined', () => {
    writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([
      { larkAppId: 'norm1', larkAppSecret: 's', cliId: 'claude-code', grantDelegateBots: [' ou_ext_bot ', '', '   ', 'cli_ext', 'ou_ext_bot'] },
      { larkAppId: 'norm2', larkAppSecret: 's', cliId: 'claude-code', grantDelegateBots: [] },
    ], null, 2), 'utf-8');
    const configs = loadBotConfigs();
    expect(configs.find(c => c.larkAppId === 'norm1')!.grantDelegateBots).toEqual(['ou_ext_bot', 'cli_ext']);
    expect(configs.find(c => c.larkAppId === 'norm2')!.grantDelegateBots).toBeUndefined();
  });
});
