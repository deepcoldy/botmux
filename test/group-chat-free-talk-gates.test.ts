import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { getBot, registerBot, type BotConfig } from '../src/bot-registry.js';
import {
  canOperate,
  canRunDaemonCommand,
  canTalk,
  checkGroupMessageAccess,
  evaluateBotTalk,
  evaluateTalk,
  grantCommandRestriction,
  humanCanRunDaemonCommand,
} from '../src/im/lark/event-dispatcher.js';
import { initSessionGroups, registerSessionGroup, removeSessionGroup } from '../src/services/session-groups-store.js';

function registerConfiguredBot(overrides: Partial<BotConfig> = {}): void {
  const cfg: BotConfig = {
    name: 'Alpha',
    larkAppId: 'cli_gates_alpha',
    larkAppSecret: 'sec_a',
    cliId: 'claude-code',
    allowedUsers: ['ou_admin_a'],
    ...overrides,
  };
  registerBot(cfg);
  const bot = getBot(cfg.larkAppId);
  bot.config = cfg;
  bot.resolvedAllowedUsers = [...(cfg.allowedUsers ?? [])];
  bot.resolvedBlockedUsers = [...(cfg.blockedUsers ?? [])];
}

describe('group free-talk permission gates, precedence & security boundaries', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-gcp-gates-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps unconfigured behavior identical: stranger human & external bot rejected, admin allowed', () => {
    registerConfiguredBot({ larkAppId: 'cli_g_unconf' });
    expect(evaluateTalk('cli_g_unconf', 'oc_grp1', 'ou_admin_a', undefined, undefined, 'group'))
      .toEqual({ allowed: true, reason: 'allowedUser' });
    expect(evaluateTalk('cli_g_unconf', 'oc_grp1', 'ou_stranger', undefined, undefined, 'group'))
      .toEqual({ allowed: false, reason: 'none' });
    expect(evaluateBotTalk('cli_g_unconf', 'oc_grp1', 'ou_ext_bot', undefined, 'cli_ext'))
      .toEqual({ allowed: false, reason: 'none' });
  });

  it('separates humans vs other bots at bot default level without leaking to sibling bots', () => {
    registerConfiguredBot({
      larkAppId: 'cli_g_humans_only',
      groupChatPolicy: { humans: 'open', bots: 'restricted' },
    });
    registerConfiguredBot({
      larkAppId: 'cli_g_bots_only',
      groupChatPolicy: { humans: 'restricted', bots: 'open' },
    });
    registerConfiguredBot({
      larkAppId: 'cli_g_sibling_unconf',
    });

    expect(evaluateTalk('cli_g_humans_only', 'oc_g1', 'ou_stranger', undefined, undefined, 'group'))
      .toEqual({ allowed: true, reason: 'groupFreeTalk' });
    expect(evaluateBotTalk('cli_g_humans_only', 'oc_g1', 'ou_ext_bot', undefined, 'cli_ext'))
      .toEqual({ allowed: false, reason: 'none' });

    expect(evaluateTalk('cli_g_bots_only', 'oc_g1', 'ou_stranger', undefined, undefined, 'group'))
      .toEqual({ allowed: false, reason: 'none' });
    expect(evaluateBotTalk('cli_g_bots_only', 'oc_g1', 'ou_ext_bot', undefined, 'cli_ext'))
      .toEqual({ allowed: true, reason: 'groupFreeTalk' });

    expect(evaluateTalk('cli_g_sibling_unconf', 'oc_g1', 'ou_stranger', undefined, undefined, 'group'))
      .toEqual({ allowed: false, reason: 'none' });
    expect(evaluateBotTalk('cli_g_sibling_unconf', 'oc_g1', 'ou_ext_bot', undefined, 'cli_ext'))
      .toEqual({ allowed: false, reason: 'none' });
  });

  it('opens only the target group when configured at chat level; other groups stay restricted', () => {
    registerConfiguredBot({
      larkAppId: 'cli_g_chat_only',
      chatGroupChatPolicies: {
        oc_open: { humans: 'open', bots: 'open' },
      },
    });

    expect(evaluateTalk('cli_g_chat_only', 'oc_open', 'ou_stranger', undefined, undefined, 'group'))
      .toEqual({ allowed: true, reason: 'groupFreeTalk' });
    expect(evaluateBotTalk('cli_g_chat_only', 'oc_open', 'ou_ext_bot', undefined, 'cli_ext'))
      .toEqual({ allowed: true, reason: 'groupFreeTalk' });

    expect(evaluateTalk('cli_g_chat_only', 'oc_other', 'ou_stranger', undefined, undefined, 'group'))
      .toEqual({ allowed: false, reason: 'none' });
    expect(evaluateBotTalk('cli_g_chat_only', 'oc_other', 'ou_ext_bot', undefined, 'cli_ext'))
      .toEqual({ allowed: false, reason: 'none' });
  });

  it('honors reverse override (bot open -> chat restricted) and distinguishes original rules from blocking', () => {
    registerConfiguredBot({
      larkAppId: 'cli_g_reverse',
      groupChatPolicy: { humans: 'open', bots: 'open' },
      chatGroupChatPolicies: {
        oc_strict: { humans: 'restricted', bots: 'restricted' },
      },
      chatGrants: { oc_strict: ['ou_granted_human'] },
    });

    expect(evaluateTalk('cli_g_reverse', 'oc_other', 'ou_stranger', undefined, undefined, 'group'))
      .toEqual({ allowed: true, reason: 'groupFreeTalk' });
    expect(evaluateBotTalk('cli_g_reverse', 'oc_other', 'ou_ext_bot', undefined, 'cli_ext'))
      .toEqual({ allowed: true, reason: 'groupFreeTalk' });

    expect(evaluateTalk('cli_g_reverse', 'oc_strict', 'ou_stranger', undefined, undefined, 'group'))
      .toEqual({ allowed: false, reason: 'none' });
    expect(evaluateBotTalk('cli_g_reverse', 'oc_strict', 'ou_ext_bot', undefined, 'cli_ext'))
      .toEqual({ allowed: false, reason: 'none' });
    expect(evaluateTalk('cli_g_reverse', 'oc_strict', 'ou_granted_human', undefined, undefined, 'group'))
      .toEqual({ allowed: true, reason: 'chatGrant', quotaKey: 'chat:oc_strict:ou_granted_human' });
  });

  it('never expands canOperate / admin commands, enforces blockedUsers veto, and never opens DMs or session groups', async () => {
    registerConfiguredBot({
      larkAppId: 'cli_g_sec',
      groupChatPolicy: { humans: 'open', bots: 'open' },
      chatGroupChatPolicies: {
        oc_session_grp: { humans: 'open', bots: 'open' },
      },
      blockedUsers: ['ou_blocked_human', 'ou_blocked_bot'],
      restrictGrantCommands: true,
    });
    initSessionGroups('cli_g_sec');
    registerSessionGroup('oc_session_grp', {
      larkAppId: 'cli_g_sec',
      ownerOpenId: 'ou_admin_a',
      createdAt: Date.now(),
    });
    try {
      expect(canTalk('cli_g_sec', 'oc_grp', 'ou_stranger', undefined, undefined, 'group')).toBe(true);
      expect(canOperate('cli_g_sec', 'oc_grp', 'ou_stranger')).toBe(false);
      expect(canOperate('cli_g_sec', 'oc_grp', 'ou_ext_bot')).toBe(false);
      expect(canRunDaemonCommand('cli_g_sec', 'oc_grp', 'ou_stranger', undefined, '/restart', undefined, 'group')).toBe(false);
      expect(canRunDaemonCommand('cli_g_sec', 'oc_grp', 'ou_stranger', undefined, '/close', undefined, 'group')).toBe(false);
      expect(humanCanRunDaemonCommand('cli_g_sec', 'oc_grp', 'ou_stranger', undefined, '/cd', 'group')).toBe(false);

      expect(grantCommandRestriction('cli_g_sec', 'oc_grp', 'ou_stranger', 'group', false))
        .toEqual({ blocked: false });

      expect(evaluateTalk('cli_g_sec', 'oc_grp', 'ou_blocked_human', undefined, undefined, 'group'))
        .toEqual({ allowed: false, reason: 'blocked' });
      expect(evaluateBotTalk('cli_g_sec', 'oc_grp', 'ou_blocked_bot', undefined, 'cli_bad'))
        .toEqual({ allowed: false, reason: 'blocked' });
      const botState = getBot('cli_g_sec');
      botState.botOpenId = 'ou_self_bot_sec';
      const unmentionedMsg = { message_type: 'text', content: '{"text":"casual chat"}', mentions: [] };
      const mentionedMsg = {
        message_type: 'text',
        content: '{"text":"@_user_1 hi"}',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_self_bot_sec' }, name: 'Alpha' }],
      };
      const multiMember = { snapshot: { userCount: 5, botCount: 2 } };
      // Free talk does NOT listen to un-@ed normal messages in a multi-member group!
      expect(await checkGroupMessageAccess('cli_g_sec', unmentionedMsg, 'oc_grp', 'ou_stranger', undefined, multiMember))
        .toBe('ignore');
      // Mentioned stranger in free-talk group -> allowed
      expect(await checkGroupMessageAccess('cli_g_sec', mentionedMsg, 'oc_grp', 'ou_stranger', undefined, multiMember))
        .toBe('allowed');
      // Mentioned blocked user -> still rejected despite free talk!
      expect(await checkGroupMessageAccess('cli_g_sec', mentionedMsg, 'oc_grp', 'ou_blocked_human', undefined, multiMember))
        .toBe('not_allowed');

      expect(evaluateTalk('cli_g_sec', 'oc_dm_1', 'ou_stranger', undefined, undefined, 'p2p'))
        .toEqual({ allowed: false, reason: 'none' });

      expect(evaluateTalk('cli_g_sec', 'oc_session_grp', 'ou_stranger', undefined, undefined, 'group'))
        .toEqual({ allowed: false, reason: 'none' });
      expect(evaluateBotTalk('cli_g_sec', 'oc_session_grp', 'ou_ext_bot', undefined, 'cli_ext'))
        .toEqual({ allowed: false, reason: 'none' });
    } finally {
      removeSessionGroup('oc_session_grp');
    }
  });

  it('exempts free-talk group users from personal chatGrant quota without erasing their grant record', () => {
    registerConfiguredBot({
      larkAppId: 'cli_g_quota',
      chatGroupChatPolicies: {
        oc_free: { humans: 'open', bots: 'open' },
      },
      chatGrants: { oc_free: ['ou_guest', 'ou_ext_bot'] },
    });

    const h = evaluateTalk('cli_g_quota', 'oc_free', 'ou_guest', undefined, undefined, 'group');
    expect(h).toEqual({ allowed: true, reason: 'groupFreeTalk' });
    expect(h.quotaKey).toBeUndefined();

    const b = evaluateBotTalk('cli_g_quota', 'oc_free', 'ou_ext_bot', undefined, 'cli_ext');
    expect(b).toEqual({ allowed: true, reason: 'groupFreeTalk' });
    expect(b.quotaKey).toBeUndefined();

    // Under restrictGrantCommands, a chatGrant user in a restricted chat IS command-restricted,
    // whereas in a groupFreeTalk chat they are admitted via groupFreeTalk (not chatGrant).
    registerConfiguredBot({
      larkAppId: 'cli_g_restrict_cmd',
      restrictGrantCommands: true,
      chatGrants: { oc_strict: ['ou_guest'], oc_free: ['ou_guest'] },
      chatGroupChatPolicies: { oc_free: { humans: 'open' } },
    });
    expect(grantCommandRestriction('cli_g_restrict_cmd', 'oc_strict', 'ou_guest', 'group', false).blocked).toBe(true);
    expect(grantCommandRestriction('cli_g_restrict_cmd', 'oc_free', 'ou_guest', 'group', false).blocked).toBe(false);
  });
});
