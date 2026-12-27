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
import { evaluatePrivateOncallAccess } from '../src/services/oncall-private-access.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { FinalOutputHandoffStore } from '../src/services/final-output-handoff-store.js';
import { OutputDeliveryTerminalError } from '../src/services/output-delivery-coordinator.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import type { OutputSink } from '../src/services/output-delivery-journal.js';
import type { DaemonSession } from '../src/core/types.js';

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

  it('requires live source-group membership recheck for private-oncall consultations opened via groupFreeTalk even when p2pOpen is enabled', async () => {
    registerConfiguredBot({
      larkAppId: 'cli_g_oncall_free',
      p2pOpen: true,
      oncallGroup: { chatIds: ['oc_src_oncall'] },
      chatGroupChatPolicies: {
        oc_src_oncall: { humans: 'open', bots: 'restricted' },
      },
    });

    const policy = { chatIds: ['oc_src_oncall'] };
    const makeSource = (ownerOpenId: string) => ({
      appId: 'cli_g_oncall_free',
      chatId: 'oc_dm_thread',
      privateIntake: {
        appId: 'cli_g_oncall_free',
        chatId: 'oc_dm_thread',
        rootMessageId: 'om_dm_root',
        groupChatId: 'oc_src_oncall',
        groupMessageId: 'om_grp_root',
        ownerOpenId,
        createdAtMs: Date.now(),
      },
    });
    const evalTalk = (
      appId: string,
      chatId: string,
      openId: string,
      _u: undefined,
      memberUnionId: string | undefined,
      chatType: 'p2p' | 'group',
    ) => evaluateTalk(appId, chatId, openId, undefined, memberUnionId, chatType);

    // 1) User left source group -> DENIED even though p2pOpen allows DM talk!
    const lookupLeft = vi.fn(async () => new Set<string>(['ou_still_member']));
    const leftRes = await evaluatePrivateOncallAccess(
      makeSource('ou_former_member'),
      { openId: 'ou_former_member' },
      { policy, evaluateTalk: evalTalk, findCurrentChatUserMembers: lookupLeft },
    );
    expect(leftRes).toEqual({ allowed: false, reason: 'membership' });
    expect(lookupLeft).toHaveBeenCalledTimes(1);
    expect(lookupLeft).toHaveBeenCalledWith('cli_g_oncall_free', 'oc_src_oncall', ['ou_former_member']);

    // 2) User is still in source group -> ALLOWED after live membership verification
    const lookupMember = vi.fn(async () => new Set<string>(['ou_still_member']));
    const memberRes = await evaluatePrivateOncallAccess(
      makeSource('ou_still_member'),
      { openId: 'ou_still_member' },
      { policy, evaluateTalk: evalTalk, findCurrentChatUserMembers: lookupMember },
    );
    expect(memberRes).toEqual({ allowed: true });
    expect(lookupMember).toHaveBeenCalledTimes(1);

    // 3) Membership API lookup throws -> fail closed (never reuse stale groupFreeTalk access)
    const lookupFail = vi.fn(async (): Promise<Set<string>> => {
      throw new Error('lark_roster_unavailable');
    });
    const failRes = await evaluatePrivateOncallAccess(
      makeSource('ou_still_member'),
      { openId: 'ou_still_member' },
      { policy, evaluateTalk: evalTalk, findCurrentChatUserMembers: lookupFail },
    );
    expect(failRes).toEqual({ allowed: false, reason: 'membership' });
    expect(lookupFail).toHaveBeenCalledTimes(1);
  });

  it('Supp 2 (review 6520951393): frozen IM final delivery and handoff origin consistently enforce bot vs human policy with zero identity mixing', () => {
    registerConfiguredBot({
      larkAppId: 'cli_g_frozen_bopen',
      allowedUsers: ['ou_admin_a'],
      groupChatPolicy: { humans: 'restricted', bots: 'open' },
    });
    registerConfiguredBot({
      larkAppId: 'cli_g_frozen_hopen',
      allowedUsers: ['ou_admin_a'],
      groupChatPolicy: { humans: 'open', bots: 'restricted' },
    });

    const assertFrozenImDeliveryAllowed = loadWorkerPoolFunction<(ds: DaemonSession, sink: Extract<OutputSink, { kind: 'im' }>) => void>(
      'assertFrozenImDeliveryAllowed',
      { evaluateTalk, evaluateBotTalk, OutputDeliveryTerminalError },
    );

    const makeSession = (appId: string, chatId: string, chatType: 'group' | 'p2p' = 'group'): DaemonSession => ({
      larkAppId: appId,
      chatId,
      chatType,
      scope: 'chat',
      session: { sessionId: `sess_${appId}`, status: 'active', turnReplyContexts: {}, replyTargets: {} },
    } as unknown as DaemonSession);

    const checkDelivery = (ds: DaemonSession, context: Extract<OutputSink, { kind: 'im' }>['context']) => {
      try {
        assertFrozenImDeliveryAllowed(ds, {
          kind: 'im',
          chatId: ds.chatId,
          chatType: ds.chatType,
          privateReply: false,
          context,
        });
        return { ok: true as const };
      } catch (err) {
        return {
          ok: false as const,
          terminal: err instanceof OutputDeliveryTerminalError,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    };

    // 1) bots='open' + humans='restricted': external bot trigger freezes requesterIsBot + requesterAppId -> ALLOWED!
    const dsBotOpen = makeSession('cli_g_frozen_bopen', 'oc_grp_f1', 'group');
    beginReplyTargetTurn(dsBotOpen, undefined, 'om_turn_bot_1', undefined, {
      senderOpenId: 'ou_ext_bot_1',
      senderIsBot: true,
      senderAppId: 'cli_ext_bot_1',
      senderUnionId: 'on_ext_bot_1',
    });
    const botFrozen = dsBotOpen.session.turnReplyContexts!['om_turn_bot_1']!;
    expect(botFrozen).toMatchObject({
      requesterOpenId: 'ou_ext_bot_1',
      requesterIsBot: true,
      requesterAppId: 'cli_ext_bot_1',
      requesterUnionId: 'on_ext_bot_1',
    });
    expect(checkDelivery(dsBotOpen, botFrozen)).toEqual({ ok: true });

    // App-id-only bot sender (no open_id) under bots='open' -> ALLOWED!
    beginReplyTargetTurn(dsBotOpen, undefined, 'om_turn_bot_apponly', undefined, {
      senderAppId: 'cli_ext_bot_only',
    });
    const appOnlyBot = dsBotOpen.session.turnReplyContexts!['om_turn_bot_apponly']!;
    expect(appOnlyBot).toMatchObject({
      requesterIsBot: true,
      requesterAppId: 'cli_ext_bot_only',
    });
    expect(checkDelivery(dsBotOpen, appOnlyBot)).toEqual({ ok: true });

    // Zero identity mixing: unauthorized human quoting a bot under bots='open' + humans='restricted' -> DENIED!
    expect(checkDelivery(dsBotOpen, {
      target: { mode: 'quote', rootMessageId: 'om_q1', chatId: 'oc_grp_f1' },
      sourceMessageId: 'om_turn_h_q_b',
      requesterOpenId: 'ou_stranger_h',
      requesterIsBot: false,
      replyTargetSenderOpenId: 'ou_ext_bot_1',
      replyTargetSenderIsBot: true,
    })).toEqual({ ok: false, terminal: false, message: 'output_permission_pending' });

    // Missing bot identity (requesterIsBot=true with neither openId nor appId) -> DENIED!
    expect(checkDelivery(dsBotOpen, {
      target: { mode: 'plain', chatId: 'oc_grp_f1' },
      sourceMessageId: 'om_turn_missing_id',
      requesterIsBot: true,
    })).toEqual({ ok: false, terminal: false, message: 'output_permission_pending' });

    // p2p chatType for bot -> DENIED even under bots='open'!
    const dsBotP2p = makeSession('cli_g_frozen_bopen', 'oc_p2p_1', 'p2p');
    expect(checkDelivery(dsBotP2p, {
      target: { mode: 'plain', chatId: 'oc_p2p_1' },
      sourceMessageId: 'om_turn_p2p',
      requesterOpenId: 'ou_ext_bot_1',
      requesterIsBot: true,
      requesterAppId: 'cli_ext_bot_1',
    })).toEqual({ ok: false, terminal: false, message: 'output_permission_pending' });

    // 2) Reverse config: humans='open' + bots='restricted':
    //    - ordinary human -> ALLOWED
    //    - external bot (even quoting a human!) -> DENIED
    const dsHumanOpen = makeSession('cli_g_frozen_hopen', 'oc_grp_f2', 'group');
    expect(checkDelivery(dsHumanOpen, {
      target: { mode: 'plain', chatId: 'oc_grp_f2' },
      sourceMessageId: 'om_turn_h_open',
      requesterOpenId: 'ou_ordinary_human',
      requesterIsBot: false,
    })).toEqual({ ok: true });
    expect(checkDelivery(dsHumanOpen, {
      target: { mode: 'quote', rootMessageId: 'om_qh', chatId: 'oc_grp_f2' },
      sourceMessageId: 'om_turn_b_q_h',
      requesterOpenId: 'ou_ext_bot_1',
      requesterIsBot: true,
      requesterAppId: 'cli_ext_bot_1',
      replyTargetSenderOpenId: 'ou_ordinary_human',
      replyTargetSenderIsBot: false,
    })).toEqual({ ok: false, terminal: false, message: 'output_permission_pending' });

    // 3) Revoking bots policy mid-turn -> DENIED (`output_permission_pending`)
    getBot('cli_g_frozen_bopen').config.groupChatPolicy = { humans: 'restricted', bots: 'restricted' };
    expect(checkDelivery(dsBotOpen, botFrozen)).toEqual({
      ok: false, terminal: false, message: 'output_permission_pending',
    });

    // 4) Adding bot to blockedUsers -> TERMINAL `output_permission_revoked` (even if bots='open'!)
    getBot('cli_g_frozen_bopen').config.groupChatPolicy = { humans: 'restricted', bots: 'open' };
    getBot('cli_g_frozen_bopen').config.blockedUsers = ['ou_ext_bot_1'];
    getBot('cli_g_frozen_bopen').resolvedBlockedUsers = ['ou_ext_bot_1'];
    expect(checkDelivery(dsBotOpen, botFrozen)).toEqual({
      ok: false, terminal: true, message: 'output_permission_revoked',
    });

    // 5) FinalOutputHandoffStore persists actorIsBot / actorAppId / actorUnionId cleanly,
    //    AND real `finalOutputHandoffHost.available` enforces the exact same bot vs human gates!
    const handoffStore = new FinalOutputHandoffStore(tempDir, 'cli_g_frozen_bopen');
    try {
      handoffStore.rememberOrigin(
        'sess_cli_g_frozen_bopen',
        'om_turn_bot_1',
        { mode: 'thread', rootMessageId: 'om_root_1', chatId: 'oc_grp_f1' },
        'ou_ext_bot_1',
        Date.now(),
        {
          chatId: 'oc_grp_f1',
          chatType: 'group',
          actorIsBot: true,
          actorAppId: 'cli_ext_bot_1',
          actorUnionId: 'on_ext_bot_1',
        },
      );
      expect(handoffStore.readOrigin('sess_cli_g_frozen_bopen', 'om_turn_bot_1')).toMatchObject({
        actorOpenId: 'ou_ext_bot_1',
        actorIsBot: true,
        actorAppId: 'cli_ext_bot_1',
        actorUnionId: 'on_ext_bot_1',
        chatId: 'oc_grp_f1',
        chatType: 'group',
      });
    } finally {
      handoffStore.close();
    }

    // Exercise the real production `finalOutputHandoffHost.available` gate on all combinations!
    const activeById = new Map<string, DaemonSession>([
      [dsBotOpen.session.sessionId, dsBotOpen],
      [dsHumanOpen.session.sessionId, dsHumanOpen],
      [dsBotP2p.session.sessionId, dsBotP2p],
    ]);
    class SpyHandoffHost {
      constructor(public store: FinalOutputHandoffStore, public deps: { available: (rec: any) => string }) {}
    }
    const hostsMap = new Map<string, SpyHandoffHost>();
    const makeHost = loadWorkerPoolFunction<(appId: string) => SpyHandoffHost>('finalOutputHandoffHost', {
      config: { session: { dataDir: tempDir } },
      finalOutputHandoffHosts: hostsMap,
      FinalOutputHandoffStore,
      FinalOutputHandoffHost: SpyHandoffHost,
      findActiveBySessionId: (sid: string) => activeById.get(sid),
      sessionStore: { getSession: () => undefined },
      evaluateBotTalk,
      canTalk,
      getBot,
      isSessionTransferring: () => false,
    });
    const hostBotOpen = makeHost('cli_g_frozen_bopen');
    const hostHumanOpen = makeHost('cli_g_frozen_hopen');
    try {
      // Unblock bot & keep bots='open', humans='restricted'
      getBot('cli_g_frozen_bopen').config.blockedUsers = [];
      getBot('cli_g_frozen_bopen').resolvedBlockedUsers = [];
      getBot('cli_g_frozen_bopen').config.groupChatPolicy = { humans: 'restricted', bots: 'open' };
      expect(hostBotOpen.deps.available({
        output: { sessionId: dsBotOpen.session.sessionId },
        chatId: 'oc_grp_f1', chatType: 'group',
        actorOpenId: 'ou_ext_bot_1', actorIsBot: true, actorAppId: 'cli_ext_bot_1',
      })).toBe('ready');
      // Human actor under bots='open', humans='restricted' -> 'cancelled'
      expect(hostBotOpen.deps.available({
        output: { sessionId: dsBotOpen.session.sessionId },
        chatId: 'oc_grp_f1', chatType: 'group',
        actorOpenId: 'ou_stranger_h', actorIsBot: false,
      })).toBe('cancelled');
      // p2p chatType for bot -> 'cancelled'
      expect(hostBotOpen.deps.available({
        output: { sessionId: dsBotP2p.session.sessionId },
        chatId: 'oc_p2p_1', chatType: 'p2p',
        actorOpenId: 'ou_ext_bot_1', actorIsBot: true, actorAppId: 'cli_ext_bot_1',
      })).toBe('cancelled');
      // Reverse: humans='open', bots='restricted' -> bot 'cancelled', human 'ready'
      expect(hostHumanOpen.deps.available({
        output: { sessionId: dsHumanOpen.session.sessionId },
        chatId: 'oc_grp_f2', chatType: 'group',
        actorOpenId: 'ou_ext_bot_1', actorIsBot: true, actorAppId: 'cli_ext_bot_1',
      })).toBe('cancelled');
      expect(hostHumanOpen.deps.available({
        output: { sessionId: dsHumanOpen.session.sessionId },
        chatId: 'oc_grp_f2', chatType: 'group',
        actorOpenId: 'ou_ordinary_human', actorIsBot: false,
      })).toBe('ready');
      // Blocked bot -> 'cancelled' even under bots='open'
      getBot('cli_g_frozen_bopen').config.blockedUsers = ['ou_ext_bot_1'];
      getBot('cli_g_frozen_bopen').resolvedBlockedUsers = ['ou_ext_bot_1'];
      expect(hostBotOpen.deps.available({
        output: { sessionId: dsBotOpen.session.sessionId },
        chatId: 'oc_grp_f1', chatType: 'group',
        actorOpenId: 'ou_ext_bot_1', actorIsBot: true, actorAppId: 'cli_ext_bot_1',
      })).toBe('cancelled');
    } finally {
      hostBotOpen.store.close();
      hostHumanOpen.store.close();
    }
  });
});
