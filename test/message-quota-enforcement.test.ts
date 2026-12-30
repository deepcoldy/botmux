/**
 * Message quota enforcement wiring.
 * Run: pnpm vitest run test/message-quota-enforcement.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  consumeQuota: vi.fn(),
  removeChatGrant: vi.fn(),
  removeGlobalGrant: vi.fn(),
  getGrantExpiresAt: vi.fn(),
  removeExpiredGrant: vi.fn(),
  beginCharge: vi.fn(),
  commitCharge: vi.fn(),
  abortCharge: vi.fn(),
  buildQuotaExhaustedCard: vi.fn(),
  replyMessage: vi.fn(),
  sendMessage: vi.fn(),
  // 路由级用例（p2pMode='group' 建群前扣费点）用：建群这一外部副作用换成 spy，
  // 既能断言「扣费在建群之前」，又不把整条新会话链路拖进这个配额单测。
  maybeBirthSessionGroup: vi.fn(),
  resolveSender: vi.fn(),
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/services/grant-store.js', () => ({
  chatQuotaKey: (chatId: string, openId: string) => `chat:${chatId}:${openId}`,
  globalQuotaKey: (openId: string) => `global:${openId}`,
  getGrantExpiresAt: mocks.getGrantExpiresAt,
  addAllowedChatGroup: vi.fn(),
  addChatGrant: vi.fn(),
  addGlobalGrant: vi.fn(),
  consumeQuota: mocks.consumeQuota,
  removeAllowedChatGroup: vi.fn(),
  removeChatGrant: mocks.removeChatGrant,
  removeGlobalGrant: mocks.removeGlobalGrant,
  removeExpiredGrant: mocks.removeExpiredGrant,
  revokeGrant: vi.fn(),
}));

vi.mock('../src/services/quota-dedup.js', () => ({
  abortCharge: mocks.abortCharge,
  commitCharge: mocks.commitCharge,
  beginCharge: mocks.beginCharge,
}));

vi.mock('../src/im/lark/card-builder.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/card-builder.js');
  return { ...actual, buildQuotaExhaustedCard: mocks.buildQuotaExhaustedCard };
});

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    getChatInfo: vi.fn(async () => ({ userCount: 1, botCount: 1 })),
    getChatMode: vi.fn(async () => 'group'),
    listChatBotMembers: vi.fn(async () => []),
    replyMessage: mocks.replyMessage,
    resolveAllowedUsersWithMap: vi.fn(async (_appId: string, users: string[]) => ({ resolved: users, map: new Map() })),
    sendMessage: mocks.sendMessage,
    sendUserMessage: vi.fn(async () => 'om_dm'),
    updateMessage: vi.fn(async () => undefined),
  };
});

// 建群副作用替身。斜杠命令判定谓词
// （declinesSessionGroupBirthAsSlashCommand）保持真身——它正是被测对象之一：
// daemon 与 birth 必须用同一个谓词，才不会一边扣费一边拒绝建群。
vi.mock('../src/core/session-group-birth.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-group-birth.js');
  return { ...actual, maybeBirthSessionGroup: (...args: any[]) => mocks.maybeBirthSessionGroup(...args) };
});

// 私聊路径会解析发送者显示名；这里不做联系人 API 调用。
vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: (...args: any[]) => mocks.resolveSender(...args) };
});

// 团队拉群（bot 免 /grant 的信任根）。只把 oc_team_group 登记成旧版联邦团队群
//（无 platform: 前缀，按群放行），其余不变。
vi.mock('../src/services/team-groups-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/team-groups-store.js');
  const bindings = [{ teamId: 'legacy-team', chatId: 'oc_team_group', createdAt: 0 }];
  return {
    ...actual,
    listTeamGroups: (_dataDir: string, teamId?: string) => bindings.filter(b => teamId === undefined || b.teamId === teamId),
  };
});

import { registerBot, getBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { applyPlatformTeamSync } from '../src/services/platform-team-store.js';
import * as sessionStore from '../src/services/session-store.js';
import { parseSlashCommandInvocation } from '../src/core/command-handler.js';
import {
  enforceMessageQuotaForCliInput,
  __resetQuotaExhaustedNoticesForTest,
  grantRestrictedCommandText,
  grantRestrictedSlashCommandText,
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleNewTopic as handleNewTopic,
} from '../src/daemon.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';
import { resolveCardClickTurnQuota } from '../src/services/card-click-turn-runtime.js';

function registerQuotaBot() {
  const bot = registerBot({
    larkAppId: 'quota_app',
    larkAppSecret: 's',
    cliId: 'claude-code',
    allowedUsers: ['ou_owner'],
  });
  bot.resolvedAllowedUsers = ['ou_owner'];
  bot.config.chatGrants = { oc_1: ['ou_chat', 'ou_both'] };
  bot.config.globalGrants = ['ou_global', 'ou_both'];
}

describe('message quota enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetQuotaExhaustedNoticesForTest();
    mocks.beginCharge.mockReturnValue('fresh');
    mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: true });
    mocks.removeChatGrant.mockResolvedValue({ ok: true, removed: true });
    mocks.removeGlobalGrant.mockResolvedValue({ ok: true, removed: true });
    mocks.getGrantExpiresAt.mockReturnValue(undefined);
    mocks.removeExpiredGrant.mockResolvedValue({ ok: true, removed: true });
    mocks.buildQuotaExhaustedCard.mockReturnValue('quota-card');
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_send');
    registerQuotaBot();
  });

  // bot-cross-auth：不限额全局授权优先于有额度的本群授权——走真实的 bot 发送方准入链路，
  // 断言计费落在哪个 key：(a) 只扣全局 key（无额度行 → untracked，放行且本群计数不动）；
  // (b1)/(b2) 全局授权有额度或有效期时，仍扣本群 key。
  it('bot sender: unmetered global grant is admitted without charging the exhausted chat grant', async () => {
    mocks.consumeQuota.mockImplementation(async (_app: string, key: string) =>
      key === 'chat:oc_1:ou_both' ? { tracked: true, allow: false, used: 3, limit: 3 } : { tracked: false });
    await expect(enforceMessageQuotaForCliInput(
      'quota_app', 'oc_1', 'ou_both', 'om_prec_a', 'om_anchor', undefined, undefined, 'group', true,
    )).resolves.toBe(true);
    expect(mocks.consumeQuota).toHaveBeenCalledTimes(1);
    expect(mocks.consumeQuota).toHaveBeenCalledWith('quota_app', 'global:ou_both', undefined, undefined);
    expect(mocks.removeChatGrant).not.toHaveBeenCalled();
  });

  it('bot sender: quota-only global grant still charges the chat grant', async () => {
    getBot('quota_app').config.quotaState = { 'global:ou_both': { limit: 5, used: 0 } };
    await expect(enforceMessageQuotaForCliInput(
      'quota_app', 'oc_1', 'ou_both', 'om_prec_b1', 'om_anchor', undefined, undefined, 'group', true,
    )).resolves.toBe(true);
    expect(mocks.consumeQuota).toHaveBeenCalledWith('quota_app', 'chat:oc_1:ou_both', undefined, undefined);
  });

  it('bot sender: expiry-only global grant still charges the chat grant', async () => {
    mocks.getGrantExpiresAt.mockImplementation((_app: string, key: string) =>
      key === 'global:ou_both' ? Date.now() + 3_600_000 : undefined);
    await expect(enforceMessageQuotaForCliInput(
      'quota_app', 'oc_1', 'ou_both', 'om_prec_b2', 'om_anchor', undefined, undefined, 'group', true,
    )).resolves.toBe(true);
    expect(mocks.consumeQuota).toHaveBeenCalledWith('quota_app', 'chat:oc_1:ou_both', undefined, undefined);
  });

  it('does not charge exempt allowedUsers', async () => {
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_owner', 'om_1', 'om_anchor'))
      .resolves.toBe(true);
    expect(mocks.beginCharge).not.toHaveBeenCalled();
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
  });

  it('checks talk permission but does not charge a setup-only message', async () => {
    await expect(enforceMessageQuotaForCliInput(
      'quota_app', 'oc_1', 'ou_chat', 'om_setup', 'om_anchor',
      undefined, undefined, 'group', false, { skipCharge: true },
    )).resolves.toBe(true);
    expect(mocks.beginCharge).not.toHaveBeenCalled();
    expect(mocks.consumeQuota).not.toHaveBeenCalled();

    await expect(enforceMessageQuotaForCliInput(
      'quota_app', 'oc_1', 'ou_stranger', 'om_setup_denied', 'om_anchor',
      undefined, undefined, 'group', false, { skipCharge: true },
    )).resolves.toBe(false);
    expect(mocks.beginCharge).not.toHaveBeenCalled();
  });

  it('bot 发送方走 evaluateBotTalk：团队拉群里没带 union_id 也不被这道复查丢掉', async () => {
    // 端到端断点（#332 同款的最后一截）：dispatcher 外层用 evaluateBotTalk 放行了
    // 「团队拉群 + sender 没带 union_id」的 bot，这里若仍用 evaluateTalk 就会静默丢弃
    // ——比弹授权卡更糟，owner 以为放行了、消息凭空消失。两道闸必须同一个谓词。
    await expect(
      enforceMessageQuotaForCliInput(
        'quota_app', 'oc_team_group', 'ou_foreign_bot', 'om_bot_no_union', 'om_anchor',
        undefined, undefined, 'group', true,
      ),
    ).resolves.toBe(true);
  });

  it('external roster bot 在 quota 复查仍需 union + appId 配对', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-quota-external-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = dir;
    applyPlatformTeamSync(dir, { rev: 'r-ext', teams: [{
      teamId: 't1', teamName: 'T1', groupChatIds: [],
      bots: [{ appId: 'quota_app', unionId: 'on_quota' }, { appId: 'cli_ext', unionId: 'on_ext', external: true }],
      memberUnionIds: [],
    }] });
    try {
      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_public', 'ou_ext', 'om_ext_pair', 'om_anchor', 'on_ext', undefined, 'group', true,
        { skipCharge: true, senderAppId: 'cli_ext' },
      )).resolves.toBe(true);
      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_public', 'ou_ext', 'om_ext_mismatch', 'om_anchor', 'on_ext', undefined, 'group', true,
        { skipCharge: true, senderAppId: 'cli_other' },
      )).resolves.toBe(false);
      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_public', 'ou_ext', 'om_ext_missing', 'om_anchor', 'on_ext', undefined, 'group', true,
        { skipCharge: true },
      )).resolves.toBe(false);
    } finally {
      config.session.dataDir = previousDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('同一条消息不标 bot（人的路径）仍按 evaluateTalk 拦下——团队拉群不放行真人', async () => {
    // 反向锁：证明放行来自 botSender 这一腿，而不是把闸门整体放宽了。
    // 团队拉群对真人不是 talk 来源（真人走 teamMember 腿，要 union 在团队成员名单里）。
    await expect(
      enforceMessageQuotaForCliInput(
        'quota_app', 'oc_team_group', 'ou_human', 'om_human_no_union', 'om_anchor',
        undefined, undefined, 'group',
      ),
    ).resolves.toBe(false);
  });

  it('renders grant restriction text only for restricted per-user grantees', () => {
    expect(grantRestrictedCommandText('quota_app', 'oc_1', 'ou_chat', '/clear')).toBeUndefined();
    registerBot({
      larkAppId: 'quota_restrict',
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      restrictGrantCommands: true,
    }).config.chatGrants = { oc_1: ['ou_chat'] };
    expect(grantRestrictedCommandText('quota_restrict', 'oc_1', 'ou_chat', '/clear')).toContain('/clear');
    expect(grantRestrictedCommandText('quota_restrict', 'oc_1', 'ou_owner', '/clear')).toBeUndefined();
  });

  it('blocks recognized slash-command shapes for restricted grantees only', () => {
    const bot = registerBot({
      larkAppId: 'quota_slash_restrict',
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      allowedChatGroups: ['oc_team'],
      oncallChats: [{ chatId: 'oc_oncall', workingDir: '/tmp' }],
      restrictGrantCommands: true,
    });
    bot.resolvedAllowedUsers = ['ou_owner'];
    bot.config.chatGrants = {
      oc_1: ['ou_chat'],
      oc_team: ['ou_team'],
      oc_oncall: ['ou_oncall'],
    };

    // 含 `/foo:bar`（冒号）、`/1cmd`（首位数字）以及被禁用/排除的 `/usage` —— 与
    // customPassthroughCommands / disabledPassthroughCommands 共用 SLASH_COMMAND_SHAPE，
    // 受限成员发这些命令仍先命中 grant 限制闸，不能借禁用/自定义形状绕过。
    bot.config.disabledPassthroughCommands = ['/usage', '/foo:bar', '/1cmd'];
    for (const content of ['/clear', '/usage', '/btw note', '/somecliskill arg', '/foo:bar x', '/1cmd y']) {
      const invocation = parseSlashCommandInvocation(content);
      expect(invocation).not.toBeNull();
      expect(grantRestrictedSlashCommandText('quota_slash_restrict', 'oc_1', 'ou_chat', invocation!.cmd)).toContain(invocation!.cmd);
    }
    const pathInvocation = parseSlashCommandInvocation('/etc/hosts 坏了');
    expect(pathInvocation).not.toBeNull();
    expect(grantRestrictedSlashCommandText('quota_slash_restrict', 'oc_1', 'ou_chat', pathInvocation!.cmd)).toBeUndefined();
    expect(grantRestrictedSlashCommandText('quota_slash_restrict', 'oc_1', 'ou_chat', '/路径')).toBeUndefined();
    expect(grantRestrictedSlashCommandText('quota_slash_restrict', 'oc_1', 'ou_chat', '/*note*/')).toBeUndefined();
    expect(grantRestrictedSlashCommandText('quota_slash_restrict', 'oc_1', 'ou_owner', '/clear')).toBeUndefined();
    expect(grantRestrictedSlashCommandText('quota_slash_restrict', 'oc_team', 'ou_team', '/clear')).toBeUndefined();
    expect(grantRestrictedSlashCommandText('quota_slash_restrict', 'oc_oncall', 'ou_oncall', '/clear')).toBeUndefined();
  });

  it('drops non-allowed senders when a caller bypassed dispatcher canTalk', async () => {
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_stranger', 'om_nope', 'om_anchor'))
      .resolves.toBe(false);
    expect(mocks.beginCharge).not.toHaveBeenCalled();
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
  });

  it('rejects an expired grant before quota charging and schedules conditional cleanup', async () => {
    const expiredAt = Date.now() - 1;
    mocks.getGrantExpiresAt.mockReturnValue(expiredAt);
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_expired', 'om_anchor'))
      .resolves.toBe(false);
    expect(mocks.beginCharge).not.toHaveBeenCalled();
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
    expect(mocks.removeExpiredGrant).toHaveBeenCalledWith(
      'quota_app',
      'chat',
      'oc_1',
      'ou_chat',
      expiredAt,
    );
  });

  it('allows a sender already authorized by a message listener match', async () => {
    await expect(enforceMessageQuotaForCliInput(
      'quota_app',
      'oc_1',
      undefined,
      'om_listener',
      'om_anchor',
      undefined,
      undefined,
      'group',
      undefined,
      { listenerAuthorized: true },
    )).resolves.toBe(true);
    expect(mocks.beginCharge).not.toHaveBeenCalled();
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
  });

  describe('cross-chat followed-thread quota', () => {
    const run = (senderOpenId = 'ou_chat', messageId = 'om_cross') => enforceMessageQuotaForCliInput(
      'quota_app', 'oc_origin', senderOpenId, messageId, 'om_anchor',
      undefined, undefined, 'group', false,
      { crossChatFollowedThreadAuthorized: true, crossChatFollowedChatId: 'oc_1',
        crossChatFollowedRootMessageId: 'om_followed_root', promptContent: 'hello' },
    );

    it('charges a finite grant in the followed chat and commits the exact message', async () => {
      await expect(run()).resolves.toBe(true);
      expect(mocks.beginCharge).toHaveBeenCalledWith('quota_app', 'om_cross');
      expect(mocks.consumeQuota).toHaveBeenCalledWith('quota_app', 'chat:oc_1:ou_chat', undefined, undefined);
      expect(mocks.commitCharge).toHaveBeenCalledWith('quota_app', 'om_cross');
    });

    it('rejects an exhausted followed-chat grant and aborts rather than commits', async () => {
      mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: false, used: 5, limit: 5 });
      await expect(run()).resolves.toBe(false);
      expect(mocks.abortCharge).toHaveBeenCalledWith('quota_app', 'om_cross');
      expect(mocks.commitCharge).not.toHaveBeenCalled();
      // Revoking the grant would make replay and later cross-chat messages
      // degrade into the unmetered stranger exemption.
      expect(mocks.removeChatGrant).not.toHaveBeenCalled();
      expect(mocks.replyMessage.mock.calls[0]?.[1]).toBe('om_followed_root');
    });

    it('keeps an exhausted global grant as the durable cross-chat denial', async () => {
      mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: false, used: 5, limit: 5 });
      await expect(run('ou_global', 'om_cross_global')).resolves.toBe(false);
      expect(mocks.removeGlobalGrant).not.toHaveBeenCalled();
      expect(mocks.abortCharge).toHaveBeenCalledWith('quota_app', 'om_cross_global');
    });

    it('deduplicates only the exhaustion notice while every over-limit message stays denied', async () => {
      mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: false, used: 5, limit: 5 });
      await expect(run()).resolves.toBe(false);
      await expect(run()).resolves.toBe(false);
      await expect(run('ou_chat', 'om_next_after_exhaustion')).resolves.toBe(false);
      expect(mocks.consumeQuota).toHaveBeenCalledTimes(3);
      expect(mocks.replyMessage).toHaveBeenCalledTimes(1);
    });

    it('notifies again after a successful refill is exhausted a second time', async () => {
      mocks.consumeQuota
        .mockResolvedValueOnce({ tracked: true, allow: false, used: 5, limit: 5 })
        .mockResolvedValueOnce({ tracked: true, allow: true, used: 1, limit: 5 })
        .mockResolvedValueOnce({ tracked: true, allow: false, used: 5, limit: 5 });
      await expect(run()).resolves.toBe(false);
      await expect(run('ou_chat', 'om_refilled')).resolves.toBe(true);
      await expect(run('ou_chat', 'om_exhausted_again')).resolves.toBe(false);
      expect(mocks.replyMessage).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['done', true], ['pending', false],
    ])('preserves %s dedup semantics without consuming twice', async (state, expected) => {
      mocks.beginCharge.mockReturnValue(state);
      await expect(run()).resolves.toBe(expected);
      expect(mocks.consumeQuota).not.toHaveBeenCalled();
      expect(mocks.commitCharge).not.toHaveBeenCalled();
    });

    it('fails closed and aborts when followed-chat quota storage fails', async () => {
      mocks.consumeQuota.mockRejectedValue(new Error('lock timeout'));
      await expect(run()).resolves.toBe(false);
      expect(mocks.abortCharge).toHaveBeenCalledWith('quota_app', 'om_cross');
      expect(mocks.commitCharge).not.toHaveBeenCalled();
    });

    it('keeps the allowlist exemption unmetered when the sender has no quotaKey', async () => {
      await expect(run('ou_stranger')).resolves.toBe(true);
      expect(mocks.beginCharge).not.toHaveBeenCalled();
      expect(mocks.consumeQuota).not.toHaveBeenCalled();
    });
  });

  it('allows the exhausting chat-grant message but defers revoke/notify to the next message', async () => {
    // exhausted=true 表示「本条刚好用完额度」——依旧放行给 AI 处理，但不在此时 revoke/notify
    // （避免给用户「本条已被拒绝」的错觉）；revoke + 通知推迟到下一条被 allow=false 拦截时再做。
    mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: true, exhausted: true, used: 5, limit: 5 });
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_2', 'om_anchor'))
      .resolves.toBe(true);
    expect(mocks.consumeQuota).toHaveBeenCalledWith('quota_app', 'chat:oc_1:ou_chat', undefined, undefined);
    expect(mocks.commitCharge).toHaveBeenCalledWith('quota_app', 'om_2');
    // 延迟通知：耗尽这一条不再立即 revoke / 发卡 / 通知
    expect(mocks.removeChatGrant).not.toHaveBeenCalled();
    expect(mocks.removeGlobalGrant).not.toHaveBeenCalled();
    expect(mocks.buildQuotaExhaustedCard).not.toHaveBeenCalled();
    expect(mocks.replyMessage).not.toHaveBeenCalled();
  });

  it('drops already-exhausted global-grant messages and self-heals the grant', async () => {
    mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: false, used: 5, limit: 5 });
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_9', 'ou_global', 'om_3', 'om_anchor'))
      .resolves.toBe(false);
    expect(mocks.consumeQuota).toHaveBeenCalledWith('quota_app', 'global:ou_global', undefined, undefined);
    expect(mocks.removeGlobalGrant).toHaveBeenCalledWith('quota_app', 'ou_global');
    expect(mocks.replyMessage).toHaveBeenCalled();
  });

  it('exhausted notice wording: default asks for /grant; grantRequestToOwnerDm says the next message re-applies', async () => {
    mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: false, used: 5, limit: 5 });
    await enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_ex_default', 'om_anchor');
    expect(mocks.buildQuotaExhaustedCard).toHaveBeenLastCalledWith('ou_chat', 5, expect.anything(), false);

    getBot('quota_app').config.grantRequestToOwnerDm = true;
    await enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_both', 'om_ex_reapply', 'om_anchor');
    expect(mocks.buildQuotaExhaustedCard).toHaveBeenLastCalledWith('ou_both', 5, expect.anything(), true);

    // autoGrantRequestCards=false 时下一条不会弹卡，文案不能承诺自动申请
    getBot('quota_app').config.autoGrantRequestCards = false;
    await enforceMessageQuotaForCliInput('quota_app', 'oc_9', 'ou_global', 'om_ex_nocards', 'om_anchor');
    expect(mocks.buildQuotaExhaustedCard).toHaveBeenLastCalledWith('ou_global', 5, expect.anything(), false);
  });

  it('P1: explicit-unlimited grant is NOT re-capped by messageQuota.defaultLimit', async () => {
    // 复现 codex 抓的回归：配了默认额度时，卡片选「不限」/裸 /grant 授的授权在磁盘上无
    // quota 记录（= 显式不限）。enforce 绝不能把 defaultLimit 传给 consumeQuota，否则首条
    // 消息会 lazy-init 出 {limit:def} 把「不限」静默限成 def 条。断言：grant 路径下 def=undefined。
    getBot('quota_app').config.messageQuota = { defaultLimit: 7 };
    mocks.consumeQuota.mockResolvedValue({ tracked: false, allow: true }); // 无记录 → 不限放行
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_unlim', 'om_anchor'))
      .resolves.toBe(true);
    // 关键断言：即便配了 defaultLimit=7，grant 路径仍传 undefined（不 lazy-init）
    expect(mocks.consumeQuota).toHaveBeenCalledWith('quota_app', 'chat:oc_1:ou_chat', undefined, undefined);
  });

  it('oncall is UNMETERED: defaultLimit is a grantee quota and oncall must not read it', async () => {
    // 语义边界（本次修复）：messageQuota.defaultLimit 只管「授权卡/自助申请放进来的访客」。
    // oncall 群恒不限额 —— 历史上它读过这个值（见 oncallTalk 的病史注释），导致同团队 bot
    // 被访客额度连带计量、耗尽后每条消息重发一张「额度已用尽」卡，而裸 /grant 又清不掉计数器。
    // 断言：oncall 命中时压根不进扣费（无 quotaKey → enforce 提前返回），consumeQuota 不被调用。
    const oncall = registerBot({
      larkAppId: 'oncall_app',
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      oncallChats: [{ chatId: 'oc_oncall', workingDir: '/tmp' }],
      messageQuota: { defaultLimit: 7 },
    });
    oncall.resolvedAllowedUsers = ['ou_owner'];
    await expect(enforceMessageQuotaForCliInput('oncall_app', 'oc_oncall', 'ou_visitor', 'om_oncall', 'om_anchor'))
      .resolves.toBe(true);
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
    expect(mocks.beginCharge).not.toHaveBeenCalled();
  });

  it('oncall ∩ chatGrant: the oncall chat stays unmetered even for a grant holder', async () => {
    // 原「P1 交集」用例的新语义。过去 oncall 与 chatGrant 共用同一把 chat quotaKey，交集要靠
    // explicitGrantOverride 才不把「显式不限」套回 default；现在 oncall 直接不计量，交集消失。
    // 群成员在 oncall 群里的额度不再由这条 chatGrant 决定——该 grant 只在**非 oncall** 群生效。
    const bot = registerBot({
      larkAppId: 'isect_app',
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      oncallChats: [{ chatId: 'oc_isect', workingDir: '/tmp' }],
      messageQuota: { defaultLimit: 7 },
    });
    bot.resolvedAllowedUsers = ['ou_owner'];
    bot.config.chatGrants = { oc_isect: ['ou_x'] };
    await expect(enforceMessageQuotaForCliInput('isect_app', 'oc_isect', 'ou_x', 'om_isect', 'om_anchor'))
      .resolves.toBe(true);
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
  });

  it('oncall ∩ EXPIRED chatGrant: still unmetered, and no cleanup descriptor is produced', async () => {
    // 过期交集的清理曾收口进 consumeQuota 的同一把锁（expiredGrantCleanup 描述符）。oncall 不再
    // 计量后这条路径不再产生描述符：该群不读 quotaState，那条陈旧记录成为孤儿（不影响判定）。
    // **非 oncall 群的过期授权仍照旧拒发 + 条件式清理** —— 由上面
    // 'rejects an expired grant before quota charging and schedules conditional cleanup' 覆盖。
    const bot = registerBot({
      larkAppId: 'exp_app',
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      oncallChats: [{ chatId: 'oc_exp', workingDir: '/tmp' }],
      messageQuota: { defaultLimit: 7 },
    });
    bot.resolvedAllowedUsers = ['ou_owner'];
    bot.config.chatGrants = { oc_exp: ['ou_x'] };
    mocks.getGrantExpiresAt.mockReturnValue(Date.now() - 1);

    await expect(enforceMessageQuotaForCliInput('exp_app', 'oc_exp', 'ou_x', 'om_exp', 'om_anchor'))
      .resolves.toBe(true);
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
    expect(mocks.removeExpiredGrant).not.toHaveBeenCalled();
  });

  it('P1 fail-closed: consumeQuota throwing (RMW failure) drops the message + aborts charge', async () => {
    // codex delta round-5：扣费 RMW 失败会 throw；enforce 必须 catch→abortCharge→false（fail-closed），
    // 绝不因基础设施失败继续放行。用**非 oncall** 的 chatGrant 群触发（oncall 已不计量，进不到扣费）。
    const bot = registerBot({
      larkAppId: 'fc_app',
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      messageQuota: { defaultLimit: 7 },
    });
    bot.resolvedAllowedUsers = ['ou_owner'];
    bot.config.chatGrants = { oc_fc: ['ou_x'] };
    mocks.getGrantExpiresAt.mockReturnValue(undefined);        // grant live
    mocks.consumeQuota.mockRejectedValue(new Error('RMW failed'));
    await expect(enforceMessageQuotaForCliInput('fc_app', 'oc_fc', 'ou_x', 'om_fc', 'om_anchor'))
      .resolves.toBe(false);
    expect(mocks.abortCharge).toHaveBeenCalledWith('fc_app', 'om_fc');
  });

  // Regression (codex round-2 blocker): a denied (allow=false) message must ABORT the dedup
  // entry, never commit it to `done`. Committing a denied id would let a redelivery skip the
  // quota check and slip into the CLI when self-heal revoke fails/races → hard-cap bypass.
  it('a denied message aborts the dedup entry instead of committing it to done', async () => {
    mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: false, used: 5, limit: 5 });
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_denied', 'om_anchor'))
      .resolves.toBe(false);
    expect(mocks.abortCharge).toHaveBeenCalledWith('quota_app', 'om_denied');
    expect(mocks.commitCharge).not.toHaveBeenCalled();
  });

  it('allows a done-deduped redelivery without re-charging (same message already charged)', async () => {
    mocks.beginCharge.mockReturnValue('done');
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_dup', 'om_anchor'))
      .resolves.toBe(true);
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
  });

  // Regression (codex round-2): a redelivery that races an in-flight charge (pending) must be
  // dropped fail-closed — NOT allowed through uncharged before the first charge settles.
  it('drops a pending-dedup redelivery fail-closed without consuming or committing', async () => {
    mocks.beginCharge.mockReturnValue('pending');
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_inflight', 'om_anchor'))
      .resolves.toBe(false);
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
    expect(mocks.commitCharge).not.toHaveBeenCalled();
    expect(mocks.abortCharge).not.toHaveBeenCalled();
  });

  it('fails closed when consume throws', async () => {
    mocks.consumeQuota.mockRejectedValue(new Error('lock timeout'));
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_4', 'om_anchor'))
      .resolves.toBe(false);
    expect(mocks.abortCharge).toHaveBeenCalledWith('quota_app', 'om_4');
    expect(mocks.commitCharge).not.toHaveBeenCalled();
  });

  it('aborts pending dedup on consume failure so a retry can charge again', async () => {
    mocks.consumeQuota
      .mockRejectedValueOnce(new Error('lock timeout'))
      .mockResolvedValueOnce({ tracked: true, allow: true, exhausted: false, used: 1, limit: 2 });

    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_retry', 'om_anchor'))
      .resolves.toBe(false);
    await expect(enforceMessageQuotaForCliInput('quota_app', 'oc_1', 'ou_chat', 'om_retry', 'om_anchor'))
      .resolves.toBe(true);

    expect(mocks.beginCharge).toHaveBeenCalledTimes(2);
    expect(mocks.consumeQuota).toHaveBeenCalledTimes(2);
    expect(mocks.abortCharge).toHaveBeenCalledWith('quota_app', 'om_retry');
    expect(mocks.commitCharge).toHaveBeenCalledWith('quota_app', 'om_retry');
  });
});

/**
 * 路由级回归：p2pMode='group' 的「建群前扣费点」必须在**识别斜杠命令之后**才扣。
 *
 * 这个扣费点的存在理由是「扣费被拒必须零外部副作用」——所以它刻意排在
 * createGroupWithBots 之前，也就远在路由自己的 parseSlashCommandInvocation 之前。
 * 于是私聊 group 模式下 /help、/login、/close 这类**根本不进 CLI**的 daemon 命令
 * 会被白扣一次额度；额度耗尽时更糟：这道闸直接 return，命令连执行都执行不到
 * （p2pMode='thread' 默认模式没有这个问题，它的扣费点本来就在命令分支之后）。
 *
 * 修法是把 birth 自己的「斜杠命令不建群」判定提到扣费之前（同一个谓词，
 * declinesSessionGroupBirthAsSlashCommand），命令因此既不扣费也不受额度拦截；
 * 真正会注入 CLI 的消息扣费行为一字不变。
 */
describe("p2pMode='group' 建群前扣费点：命令判定必须早于扣费", () => {
  const APP = 'quota_p2p_group_app';
  const DM_CHAT = 'oc_dm_quota';
  const GRANTEE = 'ou_grantee';

  function dmEvent(text: string, messageId: string): any {
    return {
      sender: { sender_id: { open_id: GRANTEE }, sender_type: 'user' },
      message: {
        message_id: messageId,
        chat_id: DM_CHAT,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
        create_time: String(Date.now()),
      },
    };
  }

  /** 建群种子形状：顶层新私聊消息（thread scope 且 anchor === messageId、无 thread_id）。 */
  function dmCtx(messageId: string): RoutingContext {
    return {
      chatId: DM_CHAT,
      messageId,
      chatType: 'p2p',
      scope: 'thread',
      anchor: messageId,
      larkAppId: APP,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SESSION_DATA_DIR = mkdtempSync(join(tmpdir(), 'botmux-quota-p2p-'));
    sessionStore.init(APP);
    mocks.beginCharge.mockReturnValue('fresh');
    mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: true, exhausted: false, used: 1, limit: 3 });
    mocks.getGrantExpiresAt.mockReturnValue(undefined);
    mocks.buildQuotaExhaustedCard.mockReturnValue('quota-card');
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_send');
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      p2pMode: 'group',
    } as any);
    bot.resolvedAllowedUsers = ['ou_owner'];
    // 全局对话授权 → 有 quotaKey（allowedUsers 是免额度的，测不到扣费）。
    bot.config.globalGrants = [GRANTEE];
    // 把 /help 降到 canTalk，否则 grant-only 用户会先被 canRunDaemonCommand 拦掉，
    // 「额度耗尽仍能执行命令」这一半就测不出来。
    bot.config.canTalkDaemonCommands = ['/help'];
    activeSessions.clear();
    mocks.maybeBirthSessionGroup.mockResolvedValue(null);
    mocks.resolveSender.mockImplementation(async (_appId: string, openId?: string) => (
      openId ? { openId, type: 'user' as const } : undefined
    ));
  });

  it('建群前扣费点也把正文交给同步校验闸（出生轮不得内容双盲）', async () => {
    // Review 发现的阻断项：建群前扣费点调 enforceMessageQuotaForCliInput 时
    // 不传 opts，而改写后的那一轮带 alreadyAuthorizedAndCharged 提前 return，
    // 于是 p2pMode='group' 下**每个会话群的第一条消息**（正是开场 prompt）
    // 闸只拿到元信息 —— sender 级规则仍在，内容级规则全盲。
    const dir = mkdtempSync(join(tmpdir(), 'birth-gate-'));
    const seen = join(dir, 'seen.json');
    const script = join(dir, 'gate.js');
    writeFileSync(script, `
      import { writeFileSync } from 'node:fs';
      let input = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', c => { input += c; });
      process.stdin.on('end', () => {
        const p = JSON.parse(input);
        writeFileSync(${JSON.stringify(seen)}, JSON.stringify({
          hasContent: typeof p.content === 'string' && p.content.length > 0,
          content: p.content ?? null,
        }));
        console.log(JSON.stringify({ decision: 'allow' }));
      });
    `);
    process.env.BOTMUX_HOOKS_JSON = JSON.stringify([{
      event: 'prompt.submit',
      mode: 'sync',
      command: `${process.execPath} ${script}`,
      timeoutMs: 5000,
    }]);

    try {
      // handleNewTopic 会一路走到 forkWorker（本套件没有初始化 WorkerPool），
      // 那发生在闸之后 —— 我们只关心闸看到了什么，所以吞掉这个下游错误。
      await handleNewTopic(dmEvent('帮我 SENTINEL_BIRTH 一下', 'om_birth_gate'), dmCtx('om_birth_gate'))
        .catch((err: any) => {
          if (!/WorkerPool not initialised/.test(String(err?.message ?? err))) throw err;
        });
      expect(JSON.parse(readFileSync(seen, 'utf-8'))).toMatchObject({
        hasContent: true,
        content: expect.stringContaining('SENTINEL_BIRTH'),
      });
    } finally {
      delete process.env.BOTMUX_HOOKS_JSON;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/help 不扣额度、也不触发建群（命令本来不进 CLI）', async () => {
    await handleNewTopic(dmEvent('/help', 'om_help'), dmCtx('om_help'));

    expect(mocks.beginCharge).not.toHaveBeenCalled();
    expect(mocks.consumeQuota).not.toHaveBeenCalled();
    expect(mocks.maybeBirthSessionGroup).not.toHaveBeenCalled();
    // 命令确实被执行了（回了帮助文本），不是被静默吞掉。
    expect(mocks.replyMessage).toHaveBeenCalled();
  });

  it('额度耗尽时 /help 依然可执行，不被这道闸拦掉', async () => {
    mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: false, exhausted: true, used: 3, limit: 3 });

    await handleNewTopic(dmEvent('/help', 'om_help_exhausted'), dmCtx('om_help_exhausted'));

    expect(mocks.consumeQuota).not.toHaveBeenCalled();
    // 没有弹「额度已用完」卡 → 说明命令没被当成 CLI 输入拦下。
    expect(mocks.buildQuotaExhaustedCard).not.toHaveBeenCalled();
    expect(mocks.replyMessage).toHaveBeenCalled();
  });

  it('普通消息照常扣费，且扣费仍排在建群这个外部副作用之前', async () => {
    // 建群之后是整条新会话链路（repo 卡 / spawn），不是本用例的被测对象：
    // 让替身在扣费点之后立刻断流，用例只盯「扣了费、且扣在建群前」。
    mocks.maybeBirthSessionGroup.mockRejectedValue(new Error('stop-after-charge'));

    await expect(handleNewTopic(dmEvent('帮我看下这个报错', 'om_plain'), dmCtx('om_plain')))
      .rejects.toThrow('stop-after-charge');

    expect(mocks.beginCharge).toHaveBeenCalledTimes(1);
    expect(mocks.consumeQuota).toHaveBeenCalledTimes(1);
    expect(mocks.consumeQuota.mock.calls[0][1]).toBe(`global:${GRANTEE}`);
    expect(mocks.maybeBirthSessionGroup).toHaveBeenCalledTimes(1);
    expect(mocks.consumeQuota.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.maybeBirthSessionGroup.mock.invocationCallOrder[0]);
  });

  it('普通消息额度耗尽 → 拦下且不建群（扣费被拒零外部副作用）', async () => {
    mocks.consumeQuota.mockResolvedValue({ tracked: true, allow: false, exhausted: true, used: 3, limit: 3 });

    await handleNewTopic(dmEvent('继续', 'om_plain_exhausted'), dmCtx('om_plain_exhausted'));

    expect(mocks.consumeQuota).toHaveBeenCalledTimes(1);
    expect(mocks.maybeBirthSessionGroup).not.toHaveBeenCalled();
    expect(mocks.buildQuotaExhaustedCard).toHaveBeenCalled();
  });

  // ─── prompt.submit 同步前置校验闸接进这道闸的接线 ─────────────────────────
  //
  // 这里不 mock hook-runner：跑真的 evaluatePromptGate + 真的子进程，
  // 才能证明「daemon 这一侧确实会问闸、并按裁决动作」。
  describe('prompt.submit sync gate wiring', () => {
    let gateDir = '';

    beforeEach(() => {
      gateDir = mkdtempSync(join(tmpdir(), 'quota-gate-'));
    });

    afterEach(() => {
      delete process.env.BOTMUX_HOOKS_JSON;
      if (gateDir) rmSync(gateDir, { recursive: true, force: true });
      gateDir = '';
    });

    function installGate(body: string, extra: Record<string, unknown> = {}): void {
      const script = join(gateDir, 'gate.js');
      writeFileSync(script, body);
      process.env.BOTMUX_HOOKS_JSON = JSON.stringify([{
        event: 'prompt.submit',
        mode: 'sync',
        command: `${process.execPath} ${script}`,
        timeoutMs: 5000,
        ...extra,
      }]);
    }

    it('denies the message WITHOUT spending a quota unit', async () => {
      installGate(`console.log(JSON.stringify({ decision: 'deny', reason: 'nope' }));`);

      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_deny', 'om_anchor',
        undefined, undefined, 'group', false, { promptContent: 'hello' },
      )).resolves.toBe(false);

      // 「扣了费就不能丢任务」的另一半：丢了任务就绝不能扣费。
      expect(mocks.beginCharge).not.toHaveBeenCalled();
      expect(mocks.consumeQuota).not.toHaveBeenCalled();
    });

    it('tells the sender when the gate denies', async () => {
      installGate(`console.log(JSON.stringify({ decision: 'deny', reason: 'nope' }));`);

      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_notice', 'om_anchor',
        undefined, undefined, 'group', false, { promptContent: 'hello' },
      )).resolves.toBe(false);

      expect(JSON.stringify([...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls])).toContain('nope');
    });

    it('stays quiet and spends nothing when the gate says it already handled the message', async () => {
      installGate(`console.log(JSON.stringify({ decision: 'deny', handled: true, reason: 'forwarded' }));`);

      await expect(resolveCardClickTurnQuota(onHandled => enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_handled', 'om_anchor',
        undefined, undefined, 'group', false, { promptContent: 'hello', onPromptGateHandled: onHandled },
      ))).resolves.toEqual({ outcome: 'handled' });

      expect(mocks.replyMessage).not.toHaveBeenCalled();
      expect(mocks.sendMessage).not.toHaveBeenCalled();
      expect(mocks.beginCharge).not.toHaveBeenCalled();
      expect(mocks.consumeQuota).not.toHaveBeenCalled();
    });

    it('keeps the denial notice when a handled verdict is followed by a signal crash', async () => {
      installGate(`
        process.stdout.write(JSON.stringify({ decision: 'deny', handled: true, reason: 'forwarded' }) + '\\n',
          () => process.kill(process.pid, 'SIGKILL'));
      `, { onError: 'deny' });

      await expect(resolveCardClickTurnQuota(onHandled => enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_handled_crash', 'om_anchor',
        undefined, undefined, 'group', false, { promptContent: 'hello', onPromptGateHandled: onHandled },
      ))).resolves.toEqual({ outcome: 'denied' });

      expect(JSON.stringify([...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls])).toContain('forwarded');
      expect(mocks.beginCharge).not.toHaveBeenCalled();
      expect(mocks.consumeQuota).not.toHaveBeenCalled();
    });

    it('allows the message and charges normally when the gate allows', async () => {
      installGate(`console.log(JSON.stringify({ decision: 'allow' }));`);

      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_allow', 'om_anchor',
        undefined, undefined, 'group', false, { promptContent: 'hello' },
      )).resolves.toBe(true);

      expect(mocks.consumeQuota).toHaveBeenCalledTimes(1);
    });

    it('passes the prompt text and sender to the gate', async () => {
      const seen = join(gateDir, 'seen.json');
      installGate(`
        import { writeFileSync } from 'node:fs';
        let input = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', c => { input += c; });
        process.stdin.on('end', () => {
          writeFileSync(${JSON.stringify(seen)}, input);
          console.log(JSON.stringify({ decision: 'allow' }));
        });
      `);

      await enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_payload', 'om_anchor',
        undefined, undefined, 'group', false, { promptContent: 'deploy to prod' },
      );

      expect(JSON.parse(readFileSync(seen, 'utf-8'))).toMatchObject({
        event: 'prompt.submit',
        content: 'deploy to prod',
        senderOpenId: 'ou_chat',
        chatId: 'oc_1',
      });
    });

    it('resolves an indirect prompt only after talk authorization', async () => {
      const resolvePrompt = vi.fn(async () => ({
        promptContent: 'quoted task',
        promptAttachments: [{ type: 'file', name: 'prod.env' }],
      }));

      await expect(enforceMessageQuotaForCliInput(
        APP, DM_CHAT, 'ou_stranger', 'om_gate_unauthorized_resolver', 'om_anchor',
        undefined, undefined, 'group', false, { resolvePrompt },
      )).resolves.toBe(false);

      expect(resolvePrompt).not.toHaveBeenCalled();
      expect(mocks.beginCharge).not.toHaveBeenCalled();
      expect(mocks.consumeQuota).not.toHaveBeenCalled();
    });

    it('adjudicates resolved text and attachment metadata before charging', async () => {
      const seen = join(gateDir, 'seen-resolved.json');
      installGate(`
        import { writeFileSync } from 'node:fs';
        let input = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', c => { input += c; });
        process.stdin.on('end', () => {
          const p = JSON.parse(input);
          writeFileSync(${JSON.stringify(seen)}, JSON.stringify(p));
          const denied = String(p.content ?? '').includes('机密')
            || (p.attachments ?? []).some(a => a.name.endsWith('.env'));
          console.log(JSON.stringify(denied
            ? { decision: 'deny', reason: 'resolved task rejected' }
            : { decision: 'allow' }));
        });
      `);
      const resolvePrompt = vi.fn(async () => ({
        promptContent: '机密任务',
        promptAttachments: [{ type: 'file', name: 'prod.env' }],
      }));

      await expect(enforceMessageQuotaForCliInput(
        APP, DM_CHAT, GRANTEE, 'om_gate_resolved_deny', 'om_anchor',
        undefined, undefined, 'group', false, { resolvePrompt },
      )).resolves.toBe(false);

      expect(resolvePrompt).toHaveBeenCalledTimes(1);
      expect(JSON.parse(readFileSync(seen, 'utf-8'))).toMatchObject({
        content: '机密任务',
        attachments: [{ type: 'file', name: 'prod.env' }],
      });
      expect(mocks.beginCharge).not.toHaveBeenCalled();
      expect(mocks.consumeQuota).not.toHaveBeenCalled();
    });

    it('sees attachment metadata even though the files are not downloaded yet', async () => {
      // The gate runs BEFORE downloadResources (downloading must stay behind
      // authorization, or an unauthorized sender could make the bot fetch
      // files). So a gate cannot inspect file CONTENT — but it must at least
      // see what is arriving, so "no .env uploads" style policy is writable.
      const seen = join(gateDir, 'seen-attachments.json');
      installGate(`
        import { writeFileSync } from 'node:fs';
        let input = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', c => { input += c; });
        process.stdin.on('end', () => {
          const p = JSON.parse(input);
          writeFileSync(${JSON.stringify(seen)}, JSON.stringify(p.attachments ?? null));
          const bad = (p.attachments ?? []).some(a => a.name.endsWith('.env'));
          console.log(JSON.stringify(bad
            ? { decision: 'deny', reason: 'secrets file rejected' }
            : { decision: 'allow' }));
        });
      `);

      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_attach', 'om_anchor',
        undefined, undefined, 'group', false,
        {
          promptContent: 'have a look',
          promptAttachments: [{ type: 'file', name: 'prod.env' }],
        },
      )).resolves.toBe(false);

      expect(JSON.parse(readFileSync(seen, 'utf-8'))).toEqual([
        { type: 'file', name: 'prod.env' },
      ]);
    });

    it('cannot loosen the built-in permission model', async () => {
      installGate(`console.log(JSON.stringify({ decision: 'allow' }));`);

      // 内置闸拒掉的陌生人，hook 说 allow 也不能放进来。
      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_stranger', 'om_gate_no_widen', 'om_anchor',
        undefined, undefined, 'group', false, { promptContent: 'let me in' },
      )).resolves.toBe(false);
    });

    it('is not consulted for skipCharge control paths that never reach a CLI', async () => {
      const ran = join(gateDir, 'ran');
      installGate(`
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(ran)}, 'x');
        console.log(JSON.stringify({ decision: 'deny' }));
      `);

      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_setup', 'om_anchor',
        undefined, undefined, 'group', false, { skipCharge: true },
      )).resolves.toBe(true);
      expect(existsSync(ran)).toBe(false);
    });

    it('adjudicates message-listener traffic too (third-party content still reaches a CLI)', async () => {
      installGate(`console.log(JSON.stringify({ decision: 'deny', reason: 'listener content rejected' }));`);

      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_listener_deny', 'om_anchor',
        undefined, undefined, 'group', false,
        { listenerAuthorized: true, promptContent: 'alert: rm -rf /' },
      )).resolves.toBe(false);

      // Listener path never charges, so a denial must not have touched quota.
      expect(mocks.beginCharge).not.toHaveBeenCalled();
      expect(mocks.consumeQuota).not.toHaveBeenCalled();
    });

    it('still lets listener traffic through when the gate allows', async () => {
      installGate(`console.log(JSON.stringify({ decision: 'allow' }));`);

      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_listener_allow', 'om_anchor',
        undefined, undefined, 'group', false,
        { listenerAuthorized: true, promptContent: 'alert: disk 90%' },
      )).resolves.toBe(true);
      expect(mocks.consumeQuota).not.toHaveBeenCalled();
    });

    it('fails open when the gate hook is broken, and closed when onError is deny', async () => {
      installGate(`process.exit(0);`, { command: join(gateDir, 'missing-binary') });
      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_broken_open', 'om_anchor',
        undefined, undefined, 'group', false, { promptContent: 'x' },
      )).resolves.toBe(true);

      process.env.BOTMUX_HOOKS_JSON = JSON.stringify([{
        event: 'prompt.submit',
        mode: 'sync',
        command: join(gateDir, 'missing-binary'),
        onError: 'deny',
      }]);
      await expect(enforceMessageQuotaForCliInput(
        'quota_app', 'oc_1', 'ou_chat', 'om_gate_broken_closed', 'om_anchor',
        undefined, undefined, 'group', false, { promptContent: 'x' },
      )).resolves.toBe(false);
    });
  });
});
