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
  isKnownPeerBot,
} from '../src/im/lark/event-dispatcher.js';
import { initSessionGroups, registerSessionGroup, removeSessionGroup } from '../src/services/session-groups-store.js';
import { evaluatePrivateOncallAccess } from '../src/services/oncall-private-access.js';
import {
  beginReplyTargetTurn,
  frozenReplyContextForTurn,
  resolveInboundReplySenderIdentity,
  setFinalOutputOriginRecorder,
} from '../src/core/reply-target.js';
import { parseEventMessage } from '../src/im/lark/message-parser.js';
import { FinalOutputHandoffStore, resolveFinalOutputHandoffActor } from '../src/services/final-output-handoff-store.js';
import { FinalOutputHandoffHost } from '../src/services/final-output-handoff-host.js';
import { finalOutputSnapshot, validateFinalOutputSnapshot, type FinalOutputOffer } from '../src/services/final-output-handoff.js';
import { OutputDeliveryTerminalError } from '../src/services/output-delivery-coordinator.js';
import { OutputDeliveryJournal, type OutputSink } from '../src/services/output-delivery-journal.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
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
    setFinalOutputOriginRecorder(undefined);
    vi.unstubAllEnvs();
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

    // App-id-only bot sender (no open_id, trusted senderIsBot=true) under bots='open' -> ALLOWED!
    beginReplyTargetTurn(dsBotOpen, undefined, 'om_turn_bot_apponly', undefined, {
      senderIsBot: true,
      senderAppId: 'cli_ext_bot_only',
    });
    const appOnlyBot = dsBotOpen.session.turnReplyContexts!['om_turn_bot_apponly']!;
    expect(appOnlyBot).toMatchObject({
      requesterIsBot: true,
      requesterAppId: 'cli_ext_bot_only',
    });
    expect(appOnlyBot.requesterOpenId).toBeUndefined();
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

  it('freezes, persists, hands off, and revokes app-id-only bots from real inbound events without identity mixing', async () => {
    vi.stubEnv('BOTMUX_FINAL_OUTPUT_HANDOFF', '1');
    registerConfiguredBot({
      larkAppId: 'cli_g_apponly_recv',
      allowedUsers: ['ou_admin_a'],
      groupChatPolicy: { humans: 'restricted', bots: 'open' },
    });
    getBot('cli_g_apponly_recv').botOpenId = 'ou_self_recv';

    const journal = new OutputDeliveryJournal(tempDir, 'cli_g_apponly_recv');
    let activeStore = new FinalOutputHandoffStore(tempDir, 'cli_g_apponly_recv');
    const activeById = new Map<string, DaemonSession>();
    const assertFrozenImDeliveryAllowed = loadWorkerPoolFunction<(ds: DaemonSession, sink: Extract<OutputSink, { kind: 'im' }>) => void>(
      'assertFrozenImDeliveryAllowed',
      { evaluateTalk, evaluateBotTalk, OutputDeliveryTerminalError },
    );
    const acceptFinalOutputOffer = loadWorkerPoolFunction<(ds: DaemonSession, offer: FinalOutputOffer) => void>(
      'acceptFinalOutputOffer',
      {
        validateFinalOutputSnapshot,
        finalOutputHandoffSupported: () => true,
        finalOutputHandoffHost: () => ({ store: activeStore, run: vi.fn(async () => {}) }),
      },
    );
    const initPool = loadWorkerPoolFunction<(cb: Record<string, unknown>) => void>('initWorkerPool', {
      lateOwnerNotices: new Map(), executionCapacitySessionOwners: new Map(),
      executionCapacityObservations: new Map(),
      capacityAdministrativeStops: new Map(),
      executionCapacityWaiterOptions: new Map(),
      executionCapacityAdoptWaiters: new Map(),
      executionCapacityReprobeLastAt: new Map(),
      executionCapacityRecoveryReady: false,
      executionCapacityTimer: undefined,
      executionCapacityTimerKey: undefined,
      executionCapacityColdStartTimer: undefined,
      executionCapacityLastColdStartAt: 0,
      callbacks: undefined,
      refreshExecutionCapacityQueueTimer: () => {},
      setFinalOutputOriginRecorder,
      finalOutputHandoffAdmitNew: () => true,
      globalFinalOutputHandoffEnabled: () => true,
      resolveDocCommentTarget: () => undefined,
      isMeetingDrivenTurn: () => false,
      durableImRepliesEnabled: () => false,
      isHumanInboundTurnId: (id: string) => id.startsWith('om_'),
      isSharedAdoptSession: () => false,
      isSilentMessageListenerSession: () => false,
      isStructuredBridgeLifecycleBlockingCli: () => false,
      sessionCliId: () => 'claude-code',
      getBot,
      outputDeliveryJournal: () => journal,
      config: { session: { dataDir: tempDir } },
      TurnSendLedger,
      finalOutputHandoffHost: () => ({ store: activeStore }),
      setTurnResultRuntime: () => {},
      createTurnResultRuntime: () => ({}),
      PersistentTurnResultStore: class { constructor(_d: string) {} },
      turnResultEnabled: () => false,
    });
    initPool({});

    const makeRealHost = (store: FinalOutputHandoffStore, deliverSpy: ReturnType<typeof vi.fn>) => {
      const hostsMap = new Map<string, FinalOutputHandoffHost>();
      const buildHost = loadWorkerPoolFunction<(appId: string) => FinalOutputHandoffHost>('finalOutputHandoffHost', {
        config: { session: { dataDir: tempDir } },
        finalOutputHandoffHosts: hostsMap,
        FinalOutputHandoffStore: class { constructor() { return store; } },
        FinalOutputHandoffHost: class extends FinalOutputHandoffHost {
          constructor(s: FinalOutputHandoffStore, deps: any) {
            super(s, { ...deps, deliver: deliverSpy });
          }
        },
        findActiveBySessionId: (sid: string) => activeById.get(sid),
        sessionStore: { getSession: () => undefined },
        TurnSendLedger,
        readBridgeTurnJournal: () => [],
        publishAttentionPatch: () => {},
        raiseDaemonAttention: () => false,
        FINAL_HANDOFF_WAIT_REASON: 'wait',
        FINAL_HANDOFF_DELIVERY_REASON: 'delivery',
        logger: { warn: () => {} },
        evaluateBotTalk,
        canTalk,
        getBot,
        isSessionTransferring: () => false,
      });
      return buildHost('cli_g_apponly_recv');
    };

    const makeSession = (sessionId: string, chatId = 'oc_grp_apponly', chatType: 'group' | 'p2p' = 'group'): DaemonSession => {
      const ds = {
        larkAppId: 'cli_g_apponly_recv',
        chatId,
        chatType,
        scope: 'chat',
        worker: { send: vi.fn() },
        initConfig: { finalOutputHandoff: { token: 'tok_app', admitNew: true } },
        session: {
          sessionId,
          status: 'active',
          turnReplyContexts: {},
          replyTargets: {},
        },
      } as unknown as DaemonSession;
      activeById.set(sessionId, ds);
      return ds;
    };

    const checkDelivery = (ds: DaemonSession, sink: Extract<OutputSink, { kind: 'im' }>) => {
      try {
        assertFrozenImDeliveryAllowed(ds, sink);
        return { ok: true as const };
      } catch (err) {
        return {
          ok: false as const,
          terminal: err instanceof OutputDeliveryTerminalError,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    };

    try {
      // 1) Real Feishu inbound event for an app-id-only bot (`sender_type: 'app'`, no `open_id`),
      //    even when quoting an allowed admin human (`quoteTargetSenderOpenId: 'ou_admin_a'`).
      const dsAppBot = makeSession('sess_apponly_bot');
      dsAppBot.session.quoteTargetId = 'om_admin_quoted';
      dsAppBot.session.quoteTargetSenderOpenId = 'ou_admin_a';
      dsAppBot.session.quoteTargetSenderIsBot = false;

      const rawAppBotEvent: any = {
        sender: { sender_type: 'app', sender_id: { app_id: 'cli_ext_apponly' } },
        message: {
          message_id: 'om_bot_apponly_1',
          chat_id: 'oc_grp_apponly',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: 'hello from app-id-only bot' }),
        },
      };
      const { parsed: parsedAppBot } = parseEventMessage(rawAppBotEvent);
      expect(parsedAppBot.senderId).toBe('');
      expect(parsedAppBot.senderAppId).toBe('cli_ext_apponly');
      expect(parsedAppBot.senderType).toBe('app');

      const resolvedAppBot = resolveInboundReplySenderIdentity({
        senderType: parsedAppBot.senderType,
        senderOpenId: parsedAppBot.senderId || rawAppBotEvent.sender.sender_id.open_id,
        senderAppId: parsedAppBot.senderAppId,
        senderUnionId: parsedAppBot.senderUnionId,
        knownPeerBot: false,
        selfBotOpenId: 'ou_self_recv',
        selfAppId: 'cli_g_apponly_recv',
      });
      expect(resolvedAppBot).toEqual({
        isBotSenderType: true,
        isForeignBot: true,
        // Resource policy treats stamped app ids as non-human independently of
        // the stricter routing identity above.
        resourceSenderIsBot: true,
        senderIsBot: true,
        senderAppId: 'cli_ext_apponly',
      });

      beginReplyTargetTurn(dsAppBot, undefined, parsedAppBot.messageId, new Date().toISOString(), {
        senderOpenId: resolvedAppBot.senderOpenId,
        senderIsBot: resolvedAppBot.senderIsBot,
        senderAppId: resolvedAppBot.senderAppId,
        senderUnionId: resolvedAppBot.senderUnionId,
        sourceMessageId: parsedAppBot.messageId,
      });

      // Verify both OutputDeliveryJournal sink AND FinalOutputHandoffStore origin persisted!
      const persistedSink = journal.sink(dsAppBot.session.sessionId, parsedAppBot.messageId);
      expect(persistedSink).toMatchObject({
        kind: 'im',
        chatId: 'oc_grp_apponly',
        chatType: 'group',
        context: {
          requesterIsBot: true,
          requesterAppId: 'cli_ext_apponly',
          replyTargetSenderOpenId: 'ou_admin_a',
          replyTargetSenderIsBot: false,
        },
      });
      expect(persistedSink?.kind === 'im' ? persistedSink.context.requesterOpenId : undefined).toBeUndefined();

      const persistedOrigin = activeStore.readOrigin(dsAppBot.session.sessionId, parsedAppBot.messageId);
      expect(persistedOrigin).toMatchObject({
        chatId: 'oc_grp_apponly',
        chatType: 'group',
        actorIsBot: true,
        actorAppId: 'cli_ext_apponly',
      });
      expect(persistedOrigin?.actorOpenId).toBeUndefined();

      // While bots='open': legitimate app-id-only bot CAN deliver AND hand off!
      expect(checkDelivery(dsAppBot, persistedSink as Extract<OutputSink, { kind: 'im' }>)).toEqual({ ok: true });
      const offerSnap1 = finalOutputSnapshot('cli_g_apponly_recv', {
        sessionId: dsAppBot.session.sessionId,
        turnId: parsedAppBot.messageId,
        lastUuid: 'uuid_apponly_1',
        content: 'allowed answer',
      });
      acceptFinalOutputOffer(dsAppBot, { type: 'final_output_offer', version: 1, token: 'tok_app', ...offerSnap1 });
      const deliverOpenSpy = vi.fn(async (_rec, control) => { control.beforeEffect(); return { messageId: 'om_sent_1' }; });
      const hostOpen = makeRealHost(activeStore, deliverOpenSpy);
      await hostOpen.pump();
      expect(deliverOpenSpy).toHaveBeenCalledTimes(1);
      expect(activeStore.read(offerSnap1.intentId)?.state).toBe('delivered');

      // Stage a second turn for the same app-id-only bot, then TIGHTEN bots='restricted' BEFORE delivery & handoff!
      beginReplyTargetTurn(dsAppBot, undefined, 'om_bot_apponly_2', new Date().toISOString(), {
        senderOpenId: resolvedAppBot.senderOpenId,
        senderIsBot: resolvedAppBot.senderIsBot,
        senderAppId: resolvedAppBot.senderAppId,
        sourceMessageId: 'om_bot_apponly_2',
      });
      const offerSnap2 = finalOutputSnapshot('cli_g_apponly_recv', {
        sessionId: dsAppBot.session.sessionId,
        turnId: 'om_bot_apponly_2',
        lastUuid: 'uuid_apponly_2',
        content: 'should be blocked after tightening',
      });
      // Even if bounded turnReplyContexts evicts the turn in memory, persisted origin + sink survive!
      delete dsAppBot.session.turnReplyContexts!['om_bot_apponly_2'];
      acceptFinalOutputOffer(dsAppBot, { type: 'final_output_offer', version: 1, token: 'tok_app', ...offerSnap2 });

      // Tighten policy BEFORE final delivery & handoff pump:
      getBot('cli_g_apponly_recv').config.groupChatPolicy = { humans: 'restricted', bots: 'restricted' };
      const persistedSink2 = journal.sink(dsAppBot.session.sessionId, 'om_bot_apponly_2') as Extract<OutputSink, { kind: 'im' }>;
      expect(checkDelivery(dsAppBot, persistedSink2)).toEqual({
        ok: false,
        terminal: false,
        message: 'output_permission_pending',
      });
      // Reopen store from disk to verify persisted recovery cancels without delivering!
      activeStore.close();
      activeStore = new FinalOutputHandoffStore(tempDir, 'cli_g_apponly_recv');
      const deliverTightenedSpy = vi.fn(async () => ({ messageId: 'om_must_not_send' }));
      const hostTightened = makeRealHost(activeStore, deliverTightenedSpy);
      await hostTightened.pump();
      expect(deliverTightenedSpy).not.toHaveBeenCalled();
      expect(activeStore.read(offerSnap2.intentId)?.state).toBe('cancelled');

      const store2 = activeStore;
      const acceptOffer2 = acceptFinalOutputOffer;
      {

        // 2) Ordinary human event (even carrying a bogus/unrelated app_id) MUST NOT inherit bot app_id
        getBot('cli_g_apponly_recv').config.groupChatPolicy = { humans: 'open', bots: 'restricted' };
        const rawHumanEvent: any = {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_regular_human', app_id: 'cli_ext_apponly', union_id: 'on_h1' } },
          message: {
            message_id: 'om_human_1',
            chat_id: 'oc_grp_apponly',
            chat_type: 'group',
            message_type: 'text',
            content: JSON.stringify({ text: 'human hi' }),
          },
        };
        const { parsed: parsedHuman } = parseEventMessage(rawHumanEvent);
        const resolvedHuman = resolveInboundReplySenderIdentity({
          senderType: parsedHuman.senderType,
          senderOpenId: parsedHuman.senderId,
          senderAppId: parsedHuman.senderAppId,
          senderUnionId: parsedHuman.senderUnionId,
          knownPeerBot: false,
          selfBotOpenId: 'ou_self_recv',
          selfAppId: 'cli_g_apponly_recv',
        });
        expect(resolvedHuman).toEqual({
          isBotSenderType: false,
          isForeignBot: false,
          // Routing identity stays human even with a stray app_id; the
          // resource-download policy treats any stamped app id as non-human
          // for OAuth fallback (defense in depth).
          resourceSenderIsBot: true,
          senderOpenId: 'ou_regular_human',
          senderIsBot: false,
        });
        const dsHuman = makeSession('sess_human_regular');
        beginReplyTargetTurn(dsHuman, undefined, 'om_human_1', new Date().toISOString(), {
          senderOpenId: resolvedHuman.senderOpenId,
          senderIsBot: resolvedHuman.senderIsBot,
          senderAppId: resolvedHuman.senderAppId,
          sourceMessageId: 'om_human_1',
        });
        const humanSink: Extract<OutputSink, { kind: 'im' }> = {
          kind: 'im', chatId: 'oc_grp_apponly', chatType: 'group', privateReply: false,
          context: frozenReplyContextForTurn(dsHuman, 'om_human_1'),
        };
        expect(humanSink.context.requesterAppId).toBeUndefined();
        expect(checkDelivery(dsHuman, humanSink)).toEqual({ ok: true });
        getBot('cli_g_apponly_recv').config.groupChatPolicy = { humans: 'restricted', bots: 'open' };
        expect(checkDelivery(dsHuman, humanSink)).toEqual({
          ok: false, terminal: false, message: 'output_permission_pending',
        });

        // 3) Incomplete bot identity (`sender_type: 'app'`, NO open_id and NO app_id) quoting allowed admin human
        //    MUST fail closed (never borrow admin's permission; handoff offer rejected as unproven).
        const dsIncBot = makeSession('sess_incomplete_bot');
        dsIncBot.session.quoteTargetId = 'om_admin_q2';
        dsIncBot.session.quoteTargetSenderOpenId = 'ou_admin_a';
        dsIncBot.session.quoteTargetSenderIsBot = false;
        const resolvedIncBot = resolveInboundReplySenderIdentity({
          senderType: 'app',
          senderOpenId: '',
          senderAppId: undefined,
          knownPeerBot: false,
          selfBotOpenId: 'ou_self_recv',
          selfAppId: 'cli_g_apponly_recv',
        });
        expect(resolvedIncBot).toEqual({
          isBotSenderType: true,
          isForeignBot: true,
          resourceSenderIsBot: true,
          senderIsBot: true,
        });
        beginReplyTargetTurn(dsIncBot, undefined, 'om_bot_inc_1', new Date().toISOString(), {
          senderOpenId: resolvedIncBot.senderOpenId,
          senderIsBot: resolvedIncBot.senderIsBot,
          senderAppId: resolvedIncBot.senderAppId,
          sourceMessageId: 'om_bot_inc_1',
        });
        const incSink: Extract<OutputSink, { kind: 'im' }> = {
          kind: 'im', chatId: 'oc_grp_apponly', chatType: 'group', privateReply: false,
          context: frozenReplyContextForTurn(dsIncBot, 'om_bot_inc_1'),
        };
        expect(incSink.context.requesterIsBot).toBe(true);
        expect(checkDelivery(dsIncBot, incSink)).toEqual({
          ok: false, terminal: false, message: 'output_permission_pending',
        });
        const incSnap = finalOutputSnapshot('cli_g_apponly_recv', {
          sessionId: dsIncBot.session.sessionId, turnId: 'om_bot_inc_1', lastUuid: 'uuid_inc', content: 'nope',
        });
        expect(() => acceptOffer2(dsIncBot, {
          type: 'final_output_offer', version: 1, token: 'tok_app', ...incSnap,
        })).toThrow('final_output_handoff_origin_unproven');

        // 4) Untrusted / unknown sender_type carrying an app_id (and self-echo app_id, malformed app_id):
        //    MUST NOT promote to bot or persist app_id.
        expect(resolveInboundReplySenderIdentity({
          senderType: undefined,
          senderAppId: 'cli_untrusted_app',
          selfAppId: 'cli_g_apponly_recv',
        })).toEqual({ isBotSenderType: false, isForeignBot: false, resourceSenderIsBot: true });
        expect(resolveInboundReplySenderIdentity({
          senderType: 'app',
          senderAppId: 'cli_g_apponly_recv',
          selfAppId: 'cli_g_apponly_recv',
        })).toEqual({ isBotSenderType: true, isForeignBot: false, resourceSenderIsBot: true, senderIsBot: true });
        expect(resolveInboundReplySenderIdentity({
          senderType: 'app',
          senderAppId: 'not_a_cli_id',
          selfAppId: 'cli_g_apponly_recv',
        })).toEqual({ isBotSenderType: true, isForeignBot: true, resourceSenderIsBot: true, senderIsBot: true });

        const dsUntrusted = makeSession('sess_untrusted_app');
        beginReplyTargetTurn(dsUntrusted, undefined, 'om_untrusted_1', new Date().toISOString(), {
          senderAppId: 'cli_untrusted_app',
          sourceMessageId: 'om_untrusted_1',
        });
        expect(dsUntrusted.session.turnReplyContexts!['om_untrusted_1']!.requesterAppId).toBeUndefined();
        expect(dsUntrusted.session.turnReplyContexts!['om_untrusted_1']!.requesterIsBot).toBeUndefined();
        expect(() => store2.rememberOrigin(
          'sess_untrusted_app', 'om_untrusted_1', { mode: 'plain', chatId: 'oc_grp_apponly' }, undefined, Date.now(),
          { chatId: 'oc_grp_apponly', chatType: 'group', actorIsBot: false, actorAppId: 'cli_untrusted_app' },
        )).toThrow('final_output_origin_invalid');

        // 5) Blocked bot (with open_id + app_id): terminal rejection in delivery & cancelled in handoff even under bots='open'
        getBot('cli_g_apponly_recv').config.groupChatPolicy = { humans: 'restricted', bots: 'open' };
        getBot('cli_g_apponly_recv').config.blockedUsers = ['ou_blocked_bot'];
        getBot('cli_g_apponly_recv').resolvedBlockedUsers = ['ou_blocked_bot'];
        const dsBlockedBot = makeSession('sess_blocked_bot');
        beginReplyTargetTurn(dsBlockedBot, undefined, 'om_bot_blk_1', new Date().toISOString(), {
          senderOpenId: 'ou_blocked_bot',
          senderIsBot: true,
          senderAppId: 'cli_blocked_bot',
          sourceMessageId: 'om_bot_blk_1',
        });
        expect(checkDelivery(dsBlockedBot, {
          kind: 'im', chatId: 'oc_grp_apponly', chatType: 'group', privateReply: false,
          context: frozenReplyContextForTurn(dsBlockedBot, 'om_bot_blk_1'),
        })).toEqual({ ok: false, terminal: true, message: 'output_permission_revoked' });
        const blkSnap = finalOutputSnapshot('cli_g_apponly_recv', {
          sessionId: dsBlockedBot.session.sessionId, turnId: 'om_bot_blk_1', lastUuid: 'uuid_blk', content: 'blocked',
        });
        acceptOffer2(dsBlockedBot, { type: 'final_output_offer', version: 1, token: 'tok_app', ...blkSnap });
        const deliverBlockedSpy = vi.fn();
        const hostBlocked = makeRealHost(store2, deliverBlockedSpy);
        await hostBlocked.pump();
        expect(deliverBlockedSpy).not.toHaveBeenCalled();
        expect(store2.read(blkSnap.intentId)?.state).toBe('cancelled');
      }
    } finally {
      journal.close();
      try { activeStore.close(); } catch { /* ignore */ }
    }
  });

  it('Review 6528000622 Item 4 (legacy handoff actor identity): fails closed when legacy actorIsBot is missing without trusted provenance, and re-authorizes under exact recovered human, bot, app-id-only, revoked, or conflicting identities', async () => {
    const appId = 'cli_g_legacy_ho';
    const chatId = 'oc_grp_legacy_ho';
    registerConfiguredBot({
      larkAppId: appId,
      allowedUsers: ['ou_admin_leg'],
      groupChatPolicy: { humans: 'open', bots: 'restricted' },
    });
    getBot(appId).botOpenId = 'ou_self_leg';

    const store = new FinalOutputHandoffStore(tempDir, appId);
    const activeById = new Map<string, DaemonSession>();
    const hostsMap = new Map<string, FinalOutputHandoffHost>();
    const deliverSpy = vi.fn(async () => ({ messageId: 'om_delivered_leg' }));
    const knownPeers = new Set<string>(['ou_known_peer_bot']);

    const buildHost = loadWorkerPoolFunction<(id: string) => FinalOutputHandoffHost>('finalOutputHandoffHost', {
      config: { session: { dataDir: tempDir } },
      finalOutputHandoffHosts: hostsMap,
      FinalOutputHandoffStore: class { constructor() { return store; } },
      FinalOutputHandoffHost: class extends FinalOutputHandoffHost {
        constructor(s: FinalOutputHandoffStore, deps: any) {
          super(s, { ...deps, deliver: deliverSpy });
        }
      },
      findActiveBySessionId: (sid: string) => activeById.get(sid),
      sessionStore: { getSession: () => undefined },
      TurnSendLedger,
      readBridgeTurnJournal: () => [],
      publishAttentionPatch: () => {},
      raiseDaemonAttention: () => false,
      FINAL_HANDOFF_WAIT_REASON: 'wait',
      FINAL_HANDOFF_DELIVERY_REASON: 'delivery',
      logger: { warn: () => {} },
      evaluateBotTalk,
      canTalk,
      isKnownPeerBot: (_dir: string, _app: string, oid?: string) => Boolean(oid && knownPeers.has(oid)),
      getBot,
      isSessionTransferring: () => false,
    });
    const host = buildHost(appId);

    const makeSess = (sessionId: string, chatType: 'group' | 'p2p' = 'group', turnReplyContexts: Record<string, any> = {}): DaemonSession => {
      const ds = {
        larkAppId: appId,
        chatId,
        chatType,
        scope: 'chat',
        worker: { send: vi.fn() },
        session: { sessionId, status: 'active', turnReplyContexts, replyTargets: {} },
      } as unknown as DaemonSession;
      activeById.set(sessionId, ds);
      return ds;
    };

    try {
      // 1) Legacy pre-upgrade record with ONLY actorOpenId (actorIsBot missing) and NO trusted provenance under humans=open, bots=restricted:
      //    MUST fail closed ('cancelled'), NEVER default to human free-talk!
      makeSess('sess_leg_unknown');
      const snapUnknown = finalOutputSnapshot(appId, { sessionId: 'sess_leg_unknown', turnId: 'om_leg_unk', lastUuid: 'u1', content: 'legacy bot' });
      store.accept(snapUnknown, { mode: 'plain', chatId }, 'ou_ext_bot_leg', Date.now(), { chatId, chatType: 'group' });
      expect(resolveFinalOutputHandoffActor({ record: store.read(snapUnknown.intentId)! })).toEqual({ kind: 'unproven', reason: 'missing_legacy_actor_type' });
      await host.pump();
      expect(deliverSpy).not.toHaveBeenCalled();
      expect(store.read(snapUnknown.intentId)?.state).toBe('cancelled');

      // 2) Legacy record with exact-turn trusted turnReplyContexts proving human (requesterIsBot: false):
      //    allowed while authorized, cancelled when blocked/revoked!
      makeSess('sess_leg_human', 'group', {
        om_leg_hum_ok: { target: { mode: 'plain', chatId }, requesterOpenId: 'ou_hum_ok', requesterIsBot: false },
        om_leg_hum_blk: { target: { mode: 'plain', chatId }, requesterOpenId: 'ou_hum_blk', requesterIsBot: false },
      });
      const snapHumOk = finalOutputSnapshot(appId, { sessionId: 'sess_leg_human', turnId: 'om_leg_hum_ok', lastUuid: 'u2', content: 'human ok' });
      store.accept(snapHumOk, { mode: 'plain', chatId }, 'ou_hum_ok', Date.now(), { chatId, chatType: 'group' });
      await host.pump();
      expect(deliverSpy).toHaveBeenCalledTimes(1);
      expect(store.read(snapHumOk.intentId)?.state).toBe('delivered');

      getBot(appId).config.blockedUsers = ['ou_hum_blk'];
      getBot(appId).resolvedBlockedUsers = ['ou_hum_blk'];
      const snapHumBlk = finalOutputSnapshot(appId, { sessionId: 'sess_leg_human', turnId: 'om_leg_hum_blk', lastUuid: 'u3', content: 'human blocked' });
      store.accept(snapHumBlk, { mode: 'plain', chatId }, 'ou_hum_blk', Date.now(), { chatId, chatType: 'group' });
      await host.pump();
      expect(deliverSpy).toHaveBeenCalledTimes(1);
      expect(store.read(snapHumBlk.intentId)?.state).toBe('cancelled');
      getBot(appId).config.blockedUsers = [];
      getBot(appId).resolvedBlockedUsers = [];

      // 3) Legacy record with exact-turn trusted provenance proving bot (requesterIsBot: true) under humans=open, bots=restricted -> 'cancelled';
      //    switching to bots=open -> 'ready' & delivered!
      makeSess('sess_leg_bot', 'group', {
        om_leg_bot_1: { target: { mode: 'plain', chatId }, requesterOpenId: 'ou_ext_bot_2', requesterIsBot: true, requesterAppId: 'cli_ext_bot_2' },
        om_leg_bot_2: { target: { mode: 'plain', chatId }, requesterOpenId: 'ou_ext_bot_2', requesterIsBot: true, requesterAppId: 'cli_ext_bot_2' },
      });
      const snapBotRestr = finalOutputSnapshot(appId, { sessionId: 'sess_leg_bot', turnId: 'om_leg_bot_1', lastUuid: 'u4', content: 'bot restricted' });
      store.accept(snapBotRestr, { mode: 'plain', chatId }, 'ou_ext_bot_2', Date.now(), { chatId, chatType: 'group' });
      await host.pump();
      expect(deliverSpy).toHaveBeenCalledTimes(1);
      expect(store.read(snapBotRestr.intentId)?.state).toBe('cancelled');

      getBot(appId).config.groupChatPolicy = { humans: 'restricted', bots: 'open' };
      const snapBotOpen = finalOutputSnapshot(appId, { sessionId: 'sess_leg_bot', turnId: 'om_leg_bot_2', lastUuid: 'u5', content: 'bot open' });
      store.accept(snapBotOpen, { mode: 'plain', chatId }, 'ou_ext_bot_2', Date.now(), { chatId, chatType: 'group' });
      await host.pump();
      expect(deliverSpy).toHaveBeenCalledTimes(2);
      expect(store.read(snapBotOpen.intentId)?.state).toBe('delivered');

      // 4) Known peer bot legacy record (no turnContext/origin) in p2p -> fails closed ('cancelled') even though bots='open'!
      makeSess('sess_leg_peer_p2p', 'p2p');
      const snapPeerP2p = finalOutputSnapshot(appId, { sessionId: 'sess_leg_peer_p2p', turnId: 'om_leg_p2p', lastUuid: 'u6', content: 'peer p2p' });
      store.accept(snapPeerP2p, { mode: 'plain', chatId }, 'ou_known_peer_bot', Date.now(), { chatId, chatType: 'p2p' });
      await host.pump();
      expect(deliverSpy).toHaveBeenCalledTimes(2);
      expect(store.read(snapPeerP2p.intentId)?.state).toBe('cancelled');

      // 5) App-id-only bot record: delivered under bots='open', cancelled after tightening to bots='restricted'
      makeSess('sess_leg_apponly', 'group');
      const snapAppOk = finalOutputSnapshot(appId, { sessionId: 'sess_leg_apponly', turnId: 'om_leg_ao_1', lastUuid: 'u7', content: 'app ok' });
      store.accept(snapAppOk, { mode: 'plain', chatId }, undefined, Date.now(), { chatId, chatType: 'group', actorIsBot: true, actorAppId: 'cli_ao_ext' });
      await host.pump();
      expect(deliverSpy).toHaveBeenCalledTimes(3);
      expect(store.read(snapAppOk.intentId)?.state).toBe('delivered');

      getBot(appId).config.groupChatPolicy = { humans: 'open', bots: 'restricted' };
      const snapAppTight = finalOutputSnapshot(appId, { sessionId: 'sess_leg_apponly', turnId: 'om_leg_ao_2', lastUuid: 'u8', content: 'app tightened' });
      store.accept(snapAppTight, { mode: 'plain', chatId }, undefined, Date.now(), { chatId, chatType: 'group', actorIsBot: true, actorAppId: 'cli_ao_ext' });
      await host.pump();
      expect(deliverSpy).toHaveBeenCalledTimes(3);
      expect(store.read(snapAppTight.intentId)?.state).toBe('cancelled');

      // 6) Pure unit checks for cross-actor mismatch, conflicting provenance, and missing identity -> all fail closed!
      expect(resolveFinalOutputHandoffActor({
        record: { actorOpenId: 'ou_ext_bot_leg' },
        origin: { actorOpenId: 'ou_other_human', actorIsBot: false },
      })).toEqual({ kind: 'unproven', reason: 'missing_legacy_actor_type' });
      expect(resolveFinalOutputHandoffActor({
        record: { actorOpenId: 'ou_conflict' },
        origin: { actorOpenId: 'ou_conflict', actorIsBot: false },
        turnContext: { requesterOpenId: 'ou_conflict', requesterIsBot: true },
      })).toEqual({ kind: 'unproven', reason: 'conflicting_actor_type' });
      expect(resolveFinalOutputHandoffActor({
        record: { actorOpenId: 'ou_known_peer_bot', actorIsBot: false },
        knownBotOpenId: true,
      })).toEqual({ kind: 'unproven', reason: 'conflicting_actor_type' });
      expect(resolveFinalOutputHandoffActor({
        record: {},
      })).toEqual({ kind: 'unproven', reason: 'missing_actor_identity' });
    } finally {
      store.close();
    }
  });
});
