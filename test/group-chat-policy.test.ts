import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

import {
  BOT_ROUND_DEFAULT_MAX_ROUNDS,
  BOT_ROUND_MAX_MAX_ROUNDS,
  BOT_ROUND_MIN_MAX_ROUNDS,
  applyBotGroupChatPolicyPatch,
  applyChatGroupChatPolicyPatch,
  hasConfiguredGroupFreeTalk,
  normalizeChatGroupChatPolicyMap,
  normalizeGroupChatPolicyConfig,
  resolveGroupChatPolicy,
  strictNormalizeBotGroupChatPolicy,
  strictNormalizeBotRoundPolicy,
} from '../src/core/group-chat-policy.js';
import { botHasConfiguredAllowlist } from '../src/core/bot-allowlist.js';
import { v3RelayScheduleBotHasAllowlist } from '../src/workflows/v3/session-relay.js';
import {
  getBot,
  loadBotConfigs,
  parseBotConfigsFromText,
  registerBot,
  type BotConfig,
} from '../src/bot-registry.js';
import { checkAllowedChatGroupsConfig } from '../src/services/allowed-chat-groups.js';
import { logger } from '../src/utils/logger.js';
import { applyConfigField, coerceConfigValue, findConfigField } from '../src/services/bot-config-store.js';
import { addGlobalGrant, removeGlobalGrant } from '../src/services/grant-store.js';
import { canOperate } from '../src/im/lark/event-dispatcher.js';
import {
  createChatGroupChatPolicyStateContext,
  getBotGroupChatPolicy,
  getChatGroupChatPolicyState,
  updateBotGroupChatPolicy,
  updateChatGroupChatPolicy,
} from '../src/services/group-chat-policy-store.js';
import * as sessionGroupsStore from '../src/services/session-groups-store.js';
import { initSessionGroups, registerSessionGroup, removeSessionGroup } from '../src/services/session-groups-store.js';

describe('group-chat-policy pure model & resolution', () => {
  it('preserves legacy behavior when both bot and chat are unconfigured', () => {
    const resolved = resolveGroupChatPolicy(undefined, 'oc_group_1');
    expect(resolved.humans).toEqual({
      effective: 'restricted',
      source: 'default',
      override: null,
      botDefault: 'restricted',
    });
    expect(resolved.bots).toEqual({
      effective: 'restricted',
      source: 'default',
      override: null,
      botDefault: 'restricted',
    });
    expect(resolved.botRounds).toEqual({
      effective: { mode: 'unlimited', maxRounds: BOT_ROUND_DEFAULT_MAX_ROUNDS },
      source: 'default',
      override: null,
      botDefault: { mode: 'unlimited', maxRounds: BOT_ROUND_DEFAULT_MAX_ROUNDS },
    });
    expect(hasConfiguredGroupFreeTalk(undefined)).toBe(false);
  });

  it('applies bot-level defaults across chats and tracks provenance as bot', () => {
    const botCfg = {
      groupChatPolicy: {
        humans: 'open' as const,
        bots: 'open' as const,
        botRounds: { mode: 'confirm' as const, maxRounds: 10 },
      },
    };
    const resolved = resolveGroupChatPolicy(botCfg, 'oc_any_group');
    expect(resolved.humans.effective).toBe('open');
    expect(resolved.humans.source).toBe('bot');
    expect(resolved.bots.effective).toBe('open');
    expect(resolved.bots.source).toBe('bot');
    expect(resolved.botRounds.effective).toEqual({ mode: 'confirm', maxRounds: 10 });
    expect(resolved.botRounds.source).toBe('bot');
    expect(hasConfiguredGroupFreeTalk(botCfg)).toBe(true);
  });

  it('supports per-chat override, reverse override (open -> restricted), and selective field inheritance', () => {
    const botCfg = {
      groupChatPolicy: {
        humans: 'open' as const,
        bots: 'open' as const,
        botRounds: { mode: 'confirm' as const, maxRounds: 10 },
      },
      chatGroupChatPolicies: {
        oc_strict: {
          humans: 'restricted' as const,
          botRounds: { mode: 'unlimited' as const },
        },
        oc_pause: {
          bots: 'restricted' as const,
          botRounds: { mode: 'pause' as const, maxRounds: 5 },
        },
      },
    };

    const strict = resolveGroupChatPolicy(botCfg, 'oc_strict');
    expect(strict.humans).toEqual({
      effective: 'restricted',
      source: 'chat',
      override: 'restricted',
      botDefault: 'open',
    });
    expect(strict.bots).toEqual({
      effective: 'open',
      source: 'bot',
      override: null,
      botDefault: 'open',
    });
    expect(strict.botRounds).toEqual({
      effective: { mode: 'unlimited', maxRounds: BOT_ROUND_DEFAULT_MAX_ROUNDS },
      source: 'chat',
      override: { mode: 'unlimited' },
      botDefault: { mode: 'confirm', maxRounds: 10 },
    });

    const paused = resolveGroupChatPolicy(botCfg, 'oc_pause');
    expect(paused.humans.effective).toBe('open');
    expect(paused.humans.source).toBe('bot');
    expect(paused.bots.effective).toBe('restricted');
    expect(paused.bots.source).toBe('chat');
    expect(paused.botRounds.effective).toEqual({ mode: 'pause', maxRounds: 5 });
    expect(paused.botRounds.source).toBe('chat');

    const other = resolveGroupChatPolicy(botCfg, 'oc_other');
    expect(other.humans.effective).toBe('open');
    expect(other.bots.effective).toBe('open');
    expect(other.botRounds.effective).toEqual({ mode: 'confirm', maxRounds: 10 });
  });

  it('supports clearing individual fields or entire chat/bot policy to restore inheritance', () => {
    const initial = applyChatGroupChatPolicyPatch(undefined, {
      humans: 'open',
      bots: 'restricted',
      botRounds: { mode: 'confirm', maxRounds: 12 },
    });
    expect(initial).toEqual({
      humans: 'open',
      bots: 'restricted',
      botRounds: { mode: 'confirm', maxRounds: 12 },
    });

    const partialClear = applyChatGroupChatPolicyPatch(initial, { humans: 'inherit' });
    expect(partialClear).toEqual({
      bots: 'restricted',
      botRounds: { mode: 'confirm', maxRounds: 12 },
    });

    expect(applyChatGroupChatPolicyPatch(partialClear, { clear: true })).toBeUndefined();
    expect(applyChatGroupChatPolicyPatch(partialClear, { clearAll: true })).toBeUndefined();

    expect(applyBotGroupChatPolicyPatch(
      { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } },
      { clear: true },
    )).toBeUndefined();
    expect(applyBotGroupChatPolicyPatch(
      { humans: 'open' },
      { reset: true },
    )).toBeUndefined();
  });

  it('validates botRounds mode and maxRounds strictly and defaults maxRounds to 10', () => {
    expect(strictNormalizeBotRoundPolicy({ mode: 'confirm' })).toEqual({
      mode: 'confirm',
      maxRounds: BOT_ROUND_DEFAULT_MAX_ROUNDS,
    });
    expect(strictNormalizeBotRoundPolicy({ mode: 'pause' })).toEqual({
      mode: 'pause',
      maxRounds: BOT_ROUND_DEFAULT_MAX_ROUNDS,
    });
    expect(strictNormalizeBotRoundPolicy({ mode: 'confirm', maxRounds: BOT_ROUND_MIN_MAX_ROUNDS })).toEqual({
      mode: 'confirm',
      maxRounds: 1,
    });
    expect(strictNormalizeBotRoundPolicy({ mode: 'confirm', maxRounds: BOT_ROUND_MAX_MAX_ROUNDS })).toEqual({
      mode: 'confirm',
      maxRounds: 1000,
    });
    expect(strictNormalizeBotRoundPolicy({ mode: 'unlimited' })).toEqual({
      mode: 'unlimited',
    });

    for (const bad of [0, -1, 1001, 1.5, NaN, 'abc']) {
      expect(() => strictNormalizeBotRoundPolicy({ mode: 'confirm', maxRounds: bad })).toThrow();
    }
    expect(() => strictNormalizeBotRoundPolicy({ mode: 'bogus' })).toThrow();
    expect(() => strictNormalizeBotGroupChatPolicy({ humans: 'everyone' })).toThrow();
  });

  it('leniently normalizes persisted config while dropping invalid entries', () => {
    // Valid mode + out-of-range maxRounds falls back to default 10; invalid bots string is dropped
    expect(normalizeGroupChatPolicyConfig({ humans: 'open', bots: 'bad', botRounds: { mode: 'confirm', maxRounds: 0 } }))
      .toEqual({ humans: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } });
    // Completely invalid botRounds mode is dropped
    expect(normalizeGroupChatPolicyConfig({ humans: 'open', botRounds: { mode: 'bogus' } }))
      .toEqual({ humans: 'open' });
    expect(normalizeChatGroupChatPolicyMap({
      oc_valid: { humans: 'restricted', bots: 'open', botRounds: { mode: 'pause', maxRounds: 7 } },
      not_a_chat: { humans: 'open' },
      oc_empty: {},
    })).toEqual({
      oc_valid: { humans: 'restricted', bots: 'open', botRounds: { mode: 'pause', maxRounds: 7 } },
    });
  });

  it('counts free-talk configuration as an allowlist anchor so missing allowedUsers never fails open', () => {
    const botCfg = {
      groupChatPolicy: { humans: 'open' as const },
    };
    expect(botHasConfiguredAllowlist({ config: botCfg as BotConfig })).toBe(true);
    expect(v3RelayScheduleBotHasAllowlist(botCfg)).toBe(true);
    expect(v3RelayScheduleBotHasAllowlist({ groupChatPolicy: { humans: 'restricted' } })).toBe(false);
    expect(botHasConfiguredAllowlist({
      config: { chatGroupChatPolicies: { oc_1: { bots: 'open' } } } as BotConfig,
    })).toBe(true);
    expect(botHasConfiguredAllowlist({
      config: { groupChatPolicy: { humans: 'restricted', bots: 'restricted' } } as BotConfig,
    })).toBe(false);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      checkAllowedChatGroupsConfig({
        config: { larkAppId: 'cli_no_owner', ...botCfg } as BotConfig,
        resolvedAllowedUsers: [],
      } as any);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('allowedUsers'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('integrates with bot-registry JSON parsing and bot-config-store coercion', () => {
    const parsed = parseBotConfigsFromText(JSON.stringify([
      {
        name: 'Alpha',
        larkAppId: 'cli_alpha',
        larkAppSecret: 'sec_alpha',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
        groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } },
        chatGroupChatPolicies: {
          oc_strict: { humans: 'restricted', bots: 'restricted', botRounds: { mode: 'pause', maxRounds: 4 } },
        },
      },
    ]));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].groupChatPolicy).toEqual({
      humans: 'open',
      bots: 'open',
      botRounds: { mode: 'confirm', maxRounds: 10 },
    });
    expect(parsed[0].chatGroupChatPolicies).toEqual({
      oc_strict: { humans: 'restricted', bots: 'restricted', botRounds: { mode: 'pause', maxRounds: 4 } },
    });

    const spec = findConfigField('groupChatPolicy');
    expect(spec).toBeDefined();
    expect(coerceConfigValue(spec!, JSON.stringify({ humans: 'open', botRounds: { mode: 'confirm', maxRounds: 8 } })))
      .toEqual({ ok: true, value: { humans: 'open', botRounds: { mode: 'confirm', maxRounds: 8 } } });
    expect(coerceConfigValue(spec!, JSON.stringify({ botRounds: { mode: 'confirm', maxRounds: 0 } })).ok).toBe(false);
  });
});

describe('group-chat-policy-store persistence & hot updates', () => {
  let botsPath: string;
  let origBotsConfig: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-gcp-store-'));
    botsPath = join(tempDir, 'bots.json');
    origBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = botsPath;

    const initialBots = [
      {
        name: 'Alpha',
        larkAppId: 'cli_store_alpha',
        larkAppSecret: 'sec_a',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner_a'],
        allowedChatGroups: ['oc_legacy'],
      },
      {
        name: 'Beta',
        larkAppId: 'cli_store_beta',
        larkAppSecret: 'sec_b',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner_b'],
      },
    ];
    writeFileSync(botsPath, JSON.stringify(initialBots, null, 2));
    for (const b of loadBotConfigs()) {
      registerBot(b);
      const state = getBot(b.larkAppId);
      state.config = b;
      state.resolvedAllowedUsers = [...(b.allowedUsers ?? [])];
    }
    initSessionGroups('cli_store_alpha');
  });

  afterEach(() => {
    if (origBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = origBotsConfig;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists bot defaults and per-chat overrides for a single bot without modifying legacy records or sibling bots', async () => {
    const botRes = await updateBotGroupChatPolicy('cli_store_alpha', {
      humans: 'open',
      bots: 'open',
      botRounds: { mode: 'confirm', maxRounds: 10 },
    });
    expect(botRes.ok).toBe(true);
    expect(getBotGroupChatPolicy('cli_store_alpha')).toEqual({
      humans: 'open',
      bots: 'open',
      botRounds: { mode: 'confirm', maxRounds: 10 },
    });
    expect(getBotGroupChatPolicy('cli_store_beta')).toBeNull();

    const chatRes = await updateChatGroupChatPolicy('cli_store_alpha', 'oc_strict', {
      humans: 'restricted',
      botRounds: { mode: 'pause', maxRounds: 3 },
    });
    expect(chatRes.ok).toBe(true);
    if (!chatRes.ok) return;
    expect(chatRes.state.resolved.humans.effective).toBe('restricted');
    expect(chatRes.state.resolved.humans.source).toBe('chat');
    expect(chatRes.state.resolved.bots.effective).toBe('open');
    expect(chatRes.state.resolved.bots.source).toBe('bot');
    expect(chatRes.state.resolved.botRounds.effective).toEqual({ mode: 'pause', maxRounds: 3 });

    const legacyState = getChatGroupChatPolicyState('cli_store_alpha', 'oc_legacy');
    expect(legacyState.legacyWholeChatGranted).toBe(true);
    const savedOnDisk = JSON.parse(readFileSync(botsPath, 'utf8'));
    expect(savedOnDisk[0].allowedChatGroups).toEqual(['oc_legacy']);
    expect(savedOnDisk[1].groupChatPolicy).toBeUndefined();

    const cleared = await updateChatGroupChatPolicy('cli_store_alpha', 'oc_strict', { clear: true });
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(cleared.state.override).toBeNull();
    expect(cleared.state.resolved.humans.effective).toBe('open');
    expect(cleared.state.resolved.humans.source).toBe('bot');
    expect(cleared.state.resolved.botRounds.effective).toEqual({ mode: 'confirm', maxRounds: 10 });
  });

  it('keeps every policy field identical when a caller reuses the request-scoped context', async () => {
    await updateBotGroupChatPolicy('cli_store_alpha', {
      humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 12 },
    });
    await updateChatGroupChatPolicy('cli_store_alpha', 'oc_strict', {
      humans: 'restricted', botRounds: { mode: 'pause', maxRounds: 3 },
    });

    const direct = getChatGroupChatPolicyState('cli_store_alpha', 'oc_strict');
    const context = createChatGroupChatPolicyStateContext('cli_store_alpha', {
      botConfig: getBot('cli_store_alpha').config,
    });
    const reused = getChatGroupChatPolicyState('cli_store_alpha', 'oc_strict', {
      context, isSessionGroup: false, oncall: null,
    });
    expect(reused).toEqual(direct);
  });

  it('refuses per-chat policy writes on session groups (p2pMode=group)', async () => {
    registerSessionGroup('oc_session_grp', {
      larkAppId: 'cli_store_alpha',
      ownerOpenId: 'ou_owner_a',
      createdAt: Date.now(),
    });
    try {
      const res = await updateChatGroupChatPolicy('cli_store_alpha', 'oc_session_grp', { humans: 'open' });
      expect(res).toEqual({ ok: false, reason: 'session_group_not_configurable', status: 409 });
      expect(getChatGroupChatPolicyState('cli_store_alpha', 'oc_session_grp').isSessionGroup).toBe(true);
    } finally {
      removeSessionGroup('oc_session_grp');
    }
  });

  it('rejects invalid maxRounds on both bot and chat endpoints without corrupting disk', async () => {
    const r1 = await updateBotGroupChatPolicy('cli_store_alpha', { botRounds: { mode: 'confirm', maxRounds: 0 } });
    expect(r1.ok).toBe(false);
    const r2 = await updateChatGroupChatPolicy('cli_store_alpha', 'oc_1', { botRounds: { mode: 'confirm', maxRounds: 9999 } });
    expect(r2.ok).toBe(false);
    expect(getBotGroupChatPolicy('cli_store_alpha')).toBeNull();
  });

  it('degrades read display safely without double-probing while failing closed on writes when session-group registry throws', async () => {
    const spy = vi.spyOn(sessionGroupsStore, 'isSessionGroup').mockImplementation(() => {
      throw new Error('EACCES: mkdir denied');
    });
    try {
      // Pre-resolved caller (e.g. GET /api/groups per-request circuit) performs 0 extra probes.
      const preResolved = getChatGroupChatPolicyState('cli_store_alpha', 'oc_unknown', { isSessionGroup: false });
      expect(preResolved.isSessionGroup).toBe(false);
      expect(spy).toHaveBeenCalledTimes(0);

      // Direct read probes at most once (never retries inside catch) and degrades safely.
      const direct = getChatGroupChatPolicyState('cli_store_alpha', 'oc_unknown');
      expect(direct.isSessionGroup).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);

      // Even if getBot throws after the probe, catch reuses the probed flag instead of re-probing.
      const missingBot = getChatGroupChatPolicyState('cli_nonexistent', 'oc_unknown');
      expect(missingBot.isSessionGroup).toBe(false);
      expect(missingBot.override).toBeNull();
      expect(spy).toHaveBeenCalledTimes(2);

      // Write path MUST fail closed (503) when session-group status is unknown, leaving disk untouched.
      const writeRes = await updateChatGroupChatPolicy('cli_store_alpha', 'oc_unknown', { humans: 'open' });
      expect(writeRes).toEqual({ ok: false, reason: 'session_group_state_unavailable', status: 503 });
      const savedOnDisk = JSON.parse(readFileSync(botsPath, 'utf8'));
      expect(savedOnDisk[0].chatGroupChatPolicies).toBeUndefined();

      // Clearing a stale override remains allowed even when registry read is unavailable.
      const clearRes = await updateChatGroupChatPolicy('cli_store_alpha', 'oc_unknown', { clear: true });
      expect(clearRes.ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('Supp 1 (review 6520951393): refuses clearing or reverting the last free-talk anchor across bot default, per-chat override, /config applyConfigField, and concurrent global grant removal', async () => {
    // Seed a restricted bot whose ONLY restriction anchor is groupChatPolicy / chatGroupChatPolicies
    // (empty allowedUsers, allowedChatGroups, ownerOpenId, p2pOpen, globalGrants).
    const anchorBots = [
      {
        name: 'AnchorBotDefault',
        larkAppId: 'cli_anchor_bot',
        larkAppSecret: 'sec_1',
        cliId: 'claude-code',
        groupChatPolicy: { humans: 'open', bots: 'restricted' },
      },
      {
        name: 'AnchorChatOnly',
        larkAppId: 'cli_anchor_chat',
        larkAppSecret: 'sec_2',
        cliId: 'claude-code',
        chatGroupChatPolicies: { oc_only: { bots: 'open' } },
      },
      {
        name: 'AnchorTwo',
        larkAppId: 'cli_anchor_two',
        larkAppSecret: 'sec_3',
        cliId: 'claude-code',
        groupChatPolicy: { humans: 'open' },
        chatGroupChatPolicies: { oc_extra: { bots: 'open' } },
      },
      {
        name: 'AnchorConcurrent',
        larkAppId: 'cli_anchor_conc',
        larkAppSecret: 'sec_4',
        cliId: 'claude-code',
        groupChatPolicy: { humans: 'open' },
      },
    ];
    writeFileSync(botsPath, JSON.stringify(anchorBots, null, 2));
    for (const b of loadBotConfigs()) {
      registerBot(b);
      const st = getBot(b.larkAppId);
      st.config = b;
      st.resolvedAllowedUsers = [...(b.allowedUsers ?? [])];
    }

    // Before any edit, strangers CANNOT operate any of these bots!
    expect(canOperate('cli_anchor_bot', 'ou_stranger')).toBe(false);
    expect(canOperate('cli_anchor_chat', 'ou_stranger')).toBe(false);
    expect(canOperate('cli_anchor_two', 'ou_stranger')).toBe(false);
    expect(canOperate('cli_anchor_conc', 'ou_stranger')).toBe(false);

    // 1) Bot-level default: clear AND revert open -> restricted MUST fail closed (409 would_open_bot)
    expect(await updateBotGroupChatPolicy('cli_anchor_bot', { clear: true }))
      .toEqual({ ok: false, reason: 'would_open_bot', status: 409 });
    expect(await updateBotGroupChatPolicy('cli_anchor_bot', { humans: 'restricted' }))
      .toEqual({ ok: false, reason: 'would_open_bot', status: 409 });
    expect(canOperate('cli_anchor_bot', 'ou_stranger')).toBe(false);
    expect(getBotGroupChatPolicy('cli_anchor_bot')).toMatchObject({ humans: 'open' });

    // 2) `/config groupChatPolicy unset` and replacing with restricted via applyConfigField MUST ALSO fail closed!
    const spec = findConfigField('groupChatPolicy');
    expect(spec).toBeDefined();
    expect(await applyConfigField('cli_anchor_bot', spec!, null)).toEqual({ ok: false, reason: 'would_open_bot' });
    expect(await applyConfigField('cli_anchor_bot', spec!, { humans: 'restricted', bots: 'restricted' }))
      .toEqual({ ok: false, reason: 'would_open_bot' });
    expect(canOperate('cli_anchor_bot', 'ou_stranger')).toBe(false);

    // 3) Per-chat override: clear AND revert bots -> restricted / null MUST fail closed (409 would_open_bot)
    expect(await updateChatGroupChatPolicy('cli_anchor_chat', 'oc_only', { clear: true }))
      .toEqual({ ok: false, reason: 'would_open_bot', status: 409 });
    expect(await updateChatGroupChatPolicy('cli_anchor_chat', 'oc_only', { bots: 'restricted' }))
      .toEqual({ ok: false, reason: 'would_open_bot', status: 409 });
    expect(await updateChatGroupChatPolicy('cli_anchor_chat', 'oc_only', { bots: null }))
      .toEqual({ ok: false, reason: 'would_open_bot', status: 409 });
    expect(canOperate('cli_anchor_chat', 'ou_stranger')).toBe(false);
    const savedOnDisk = JSON.parse(readFileSync(botsPath, 'utf8'));
    expect(savedOnDisk[0].groupChatPolicy).toMatchObject({ humans: 'open' });
    expect(savedOnDisk[1].chatGroupChatPolicies).toEqual({ oc_only: { bots: 'open' } });

    // 4) Two anchors: clearing ONE succeeds, then clearing the LAST remaining one fails closed!
    expect((await updateChatGroupChatPolicy('cli_anchor_two', 'oc_extra', { clear: true })).ok).toBe(true);
    expect(canOperate('cli_anchor_two', 'ou_stranger')).toBe(false);
    expect(await updateBotGroupChatPolicy('cli_anchor_two', { clear: true }))
      .toEqual({ ok: false, reason: 'would_open_bot', status: 409 });
    expect(canOperate('cli_anchor_two', 'ou_stranger')).toBe(false);

    // 5) Concurrent removeGlobalGrant + updateBotGroupChatPolicy({ clear: true }) MUST NEVER leave bot all-open!
    expect((await addGlobalGrant('cli_anchor_conc', 'ou_global_1')).ok).toBe(true);
    const [rGrant, rPolicy] = await Promise.all([
      removeGlobalGrant('cli_anchor_conc', 'ou_global_1'),
      updateBotGroupChatPolicy('cli_anchor_conc', { clear: true }),
    ]);
    // Exactly one succeeds and the second sees it would remove the final anchor and fails closed!
    expect(Number(rGrant.ok) + Number(rPolicy.ok)).toBe(1);
    expect(canOperate('cli_anchor_conc', 'ou_stranger')).toBe(false);
    expect(botHasConfiguredAllowlist(getBot('cli_anchor_conc'))).toBe(true);
  });
});
