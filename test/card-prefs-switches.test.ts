import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { getBotCardPrefs, updateBotCardPrefs } from '../src/services/card-prefs-store.js';
import { applyConfigField, coerceConfigValue, findConfigField } from '../src/services/bot-config-store.js';
import {
  broadcastFoldBackgroundUpdatesToWorkers,
  registerFoldBackgroundUpdatesChangeHandler,
} from '../src/services/fold-background-updates-change.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { nextStepIo } from '../src/core/next-step-io.js';
import { turnRecapIo } from '../src/core/turn-recap-io.js';
import { noteRecapCard, noteRecapTurnStarted } from '../src/core/turn-recap-state.js';
import { AwaySummaryFocus, awaySummaryFocusRefusal, FOCUS_OUT } from '../src/services/away-summary-focus.js';
import {
  broadcastStreamingCardAutoTitleChange,
  registerStreamingCardAutoTitleChangeHandler,
} from '../src/services/streaming-card-auto-title-change.js';

const previousBotsConfig = process.env.BOTS_CONFIG;
const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = previousBotsConfig;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createBotsFixture(prefix: string, bots: Record<string, unknown>[]) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const path = join(dir, 'bots.json');
  process.env.BOTS_CONFIG = path;
  writeFileSync(path, JSON.stringify(bots));
  loadBotConfigs().forEach(registerBot);
  return { path, read: () => JSON.parse(readFileSync(path, 'utf8')) };
}

describe('bot-scoped browser approval preferences', () => {
  const browser = { enabled: true, family: 'edge', pluginRoot: '/tmp/example-browser-plugin' };
  const fixture = () => createBotsFixture('site-policy-store-', [
    { larkAppId: 'cli_policy_one', larkAppSecret: 'test', cliId: 'codex-app', codexBrowser: browser },
    { larkAppId: 'cli_policy_two', larkAppSecret: 'test', cliId: 'codex-app', codexBrowser: true },
  ]);

  it('persists through reload, keeps Edge/pluginRoot and isolates another bot', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_policy_one').codexBrowserAutoApproveOrigins).toBe(false);
    expect((await updateBotCardPrefs('cli_policy_one', { codexBrowserAutoApproveOrigins: true })).ok).toBe(true);
    expect(f.read()[0].codexBrowser).toEqual({ ...browser, autoApproveOrigins: true });
    expect(f.read()[1].codexBrowser).toBe(true);
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_policy_one').codexBrowserAutoApproveOrigins).toBe(true);
    expect(getBotCardPrefs('cli_policy_two').codexBrowserAutoApproveOrigins).toBe(false);
    await updateBotCardPrefs('cli_policy_one', { codexBrowserAutoApproveOrigins: false });
    expect(f.read()[0].codexBrowser).toEqual(browser);
    expect(getBot('cli_policy_one').config.codexBrowser).toEqual(browser);
  });

  it('clears delegation when the bridge is disabled and does not revive it on re-enable', async () => {
    fixture();
    await updateBotCardPrefs('cli_policy_one', { codexBrowserAutoApproveOrigins: true });
    await updateBotCardPrefs('cli_policy_one', { codexBrowser: false });
    expect(getBot('cli_policy_one').config.codexBrowser).toBeUndefined();
    expect(getBotCardPrefs('cli_policy_one').codexBrowserAutoApproveOrigins).toBe(false);
    await updateBotCardPrefs('cli_policy_one', { codexBrowser: true });
    expect(getBotCardPrefs('cli_policy_one').codexBrowserAutoApproveOrigins).toBe(false);
  });

  it('rechecks the locked file when another writer disabled the bridge', async () => {
    const f = fixture();
    const raw = f.read();
    delete raw[0].codexBrowser;
    writeFileSync(f.path, JSON.stringify(raw));
    expect(await updateBotCardPrefs('cli_policy_one', { codexBrowserAutoApproveOrigins: true }))
      .toEqual({ ok: false, reason: 'codex_browser_not_enabled' });
    expect(f.read()[0].codexBrowser).toBeUndefined();
    expect(getBotCardPrefs('cli_policy_one').codexBrowserAutoApproveOrigins).toBe(false);
  });
});

describe('foldBackgroundUpdates bot switch persistence and live sync', () => {
  const fixture = () => createBotsFixture('fold-bg-updates-store-', [
    { larkAppId: 'cli_fold_one', larkAppSecret: 'fixture', cliId: 'claude-code' },
    { larkAppId: 'cli_fold_two', larkAppSecret: 'fixture', cliId: 'claude-code', foldBackgroundUpdates: true },
    { larkAppId: 'cli_fold_three', larkAppSecret: 'fixture', cliId: 'claude-code', foldBackgroundUpdates: false },
  ]);

  it('defaults on, reads legacy true and explicit false, persists only false, and stays isolated per bot', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_fold_missing').foldBackgroundUpdates).toBe(true);
    expect(getBotCardPrefs('cli_fold_one').foldBackgroundUpdates).toBe(true);
    expect(getBotCardPrefs('cli_fold_two').foldBackgroundUpdates).toBe(true);
    expect(getBotCardPrefs('cli_fold_three').foldBackgroundUpdates).toBe(false);
    expect(getBot('cli_fold_two').config.foldBackgroundUpdates).toBeUndefined();
    expect(getBot('cli_fold_three').config.foldBackgroundUpdates).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_fold_one' }, getBotCardPrefs('cli_fold_one')).foldBackgroundUpdates).toBe(true);

    expect((await updateBotCardPrefs('cli_fold_one', { foldBackgroundUpdates: false })).ok).toBe(true);
    expect(getBot('cli_fold_one').config.foldBackgroundUpdates).toBe(false);
    expect(f.read()[0].foldBackgroundUpdates).toBe(false);
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_fold_one').foldBackgroundUpdates).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_fold_one' }, getBotCardPrefs('cli_fold_one')).foldBackgroundUpdates).toBe(false);

    expect((await updateBotCardPrefs('cli_fold_two', { foldBackgroundUpdates: true })).ok).toBe(true);
    expect(f.read()[1]).not.toHaveProperty('foldBackgroundUpdates');
    expect(getBot('cli_fold_two').config.foldBackgroundUpdates).toBeUndefined();
    expect(getBotCardPrefs('cli_fold_two').foldBackgroundUpdates).toBe(true);
    expect(f.read()[0].foldBackgroundUpdates).toBe(false);
    expect(f.read()[2].foldBackgroundUpdates).toBe(false);
  });

  it('agrees with /botconfig applyConfigField and notifies live workers after updating in-memory bot.config', async () => {
    const f = fixture();
    const field = findConfigField('foldBackgroundUpdates')!;
    expect(field).toMatchObject({ key: 'foldBackgroundUpdates', kind: 'boolean', effect: 'immediate', defaultOn: true });

    const observed: Array<{ appId: string; enabled: boolean; inMemory: boolean | undefined }> = [];
    const unregister = registerFoldBackgroundUpdatesChangeHandler((appId, enabled) => {
      observed.push({ appId, enabled, inMemory: getBot(appId).config.foldBackgroundUpdates });
    });
    try {
      expect((await applyConfigField('cli_fold_one', field, true)).ok).toBe(true);
      expect(f.read()[0]).not.toHaveProperty('foldBackgroundUpdates');
      expect(getBotCardPrefs('cli_fold_one').foldBackgroundUpdates).toBe(true);
      expect((await updateBotCardPrefs('cli_fold_one', { foldBackgroundUpdates: false })).ok).toBe(true);
      expect(f.read()[0].foldBackgroundUpdates).toBe(false);
      expect((await applyConfigField('cli_fold_one', field, false)).ok).toBe(true);
      expect(f.read()[0].foldBackgroundUpdates).toBe(false);
      expect((await applyConfigField('cli_fold_one', field, true)).ok).toBe(true);
      expect(f.read()[0]).not.toHaveProperty('foldBackgroundUpdates');
    } finally {
      unregister();
    }
    expect(observed).toEqual([
      { appId: 'cli_fold_one', enabled: true, inMemory: undefined },
      { appId: 'cli_fold_one', enabled: false, inMemory: false },
      { appId: 'cli_fold_one', enabled: false, inMemory: false },
      { appId: 'cli_fold_one', enabled: true, inMemory: undefined },
    ]);
  });

  it('broadcasts to deduplicated live workers for the matching bot only', () => {
    const sentOwn: unknown[] = [];
    const sentOther: unknown[] = [];
    const sharedSession = {
      larkAppId: 'app_a',
      worker: { killed: false, connected: true, send: (m: unknown) => { sentOwn.push(m); } },
    };
    const killedSession = {
      larkAppId: 'app_a',
      worker: { killed: true, connected: false, send: (m: unknown) => { sentOwn.push(m); } },
    };
    const disconnectedSession = {
      larkAppId: 'app_a',
      worker: { killed: false, connected: false, send: (m: unknown) => { sentOwn.push(m); } },
    };
    const otherBotSession = {
      larkAppId: 'app_b',
      worker: { killed: false, connected: true, send: (m: unknown) => { sentOther.push(m); } },
    };
    broadcastFoldBackgroundUpdatesToWorkers(
      [sharedSession, sharedSession, killedSession, disconnectedSession, otherBotSession],
      'app_a',
      true,
    );
    expect(sentOwn).toEqual([{ type: 'set_fold_background_updates', enabled: true }]);
    expect(sentOther).toEqual([]);

    const dispatched: Array<{ appId: string; enabled: boolean }> = [];
    broadcastFoldBackgroundUpdatesToWorkers(
      [sharedSession, sharedSession, killedSession, otherBotSession],
      'app_a',
      false,
      (ds, enabled) => { dispatched.push({ appId: ds.larkAppId, enabled }); },
    );
    expect(dispatched).toEqual([{ appId: 'app_a', enabled: false }]);
  });
});

describe('mid-turn reply (followUpReply) dashboard switch', () => {
  const fixture = () => createBotsFixture('follow-up-reply-store-', [
    { larkAppId: 'cli_follow_one', larkAppSecret: 'fixture', cliId: 'codex' },
    { larkAppId: 'cli_follow_two', larkAppSecret: 'fixture', cliId: 'claude-code', followUpReply: true },
  ]);

  it('is off by default, persists only when on, updates the live config the daemon reads, and stays per bot', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_follow_one').followUpReply).toBe(false);
    expect(getBotCardPrefs('cli_follow_two').followUpReply).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_follow_one' }, getBotCardPrefs('cli_follow_one')).followUpReply).toBe(false);
    expect((await updateBotCardPrefs('cli_follow_one', { followUpReply: true })).ok).toBe(true);
    expect(getBot('cli_follow_one').config.followUpReply).toBe(true);
    expect(f.read()[0].followUpReply).toBe(true);
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_follow_one').followUpReply).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_follow_one' }, getBotCardPrefs('cli_follow_one')).followUpReply).toBe(true);
    expect((await updateBotCardPrefs('cli_follow_two', { followUpReply: false })).ok).toBe(true);
    expect(f.read()[1]).not.toHaveProperty('followUpReply');
    expect(getBot('cli_follow_two').config.followUpReply).toBeUndefined();
    expect(f.read()[0].followUpReply).toBe(true);
  });

  it('agrees with /botconfig, which writes the same field', async () => {
    const f = fixture();
    const field = findConfigField('followUpReply')!;
    expect((await applyConfigField('cli_follow_one', field, true)).ok).toBe(true);
    expect(getBotCardPrefs('cli_follow_one').followUpReply).toBe(true);
    expect((await updateBotCardPrefs('cli_follow_one', { followUpReply: false })).ok).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('followUpReply');
  });
});

describe('goal status card bot switch', () => {
  const fixture = () => createBotsFixture('goal-status-card-store-', [
    { larkAppId: 'cli_goal_one', larkAppSecret: 'fixture', cliId: 'codex' },
    { larkAppId: 'cli_goal_two', larkAppSecret: 'fixture', cliId: 'traex' },
  ]);

  it('is off by default, persists only when on, and stays per bot across reloads', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_goal_one').goalStatusCard).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_goal_one' }, getBotCardPrefs('cli_goal_one')).goalStatusCard).toBe(false);
    expect((await updateBotCardPrefs('cli_goal_one', { goalStatusCard: true })).ok).toBe(true);
    expect(getBot('cli_goal_one').config.goalStatusCard).toBe(true);
    expect(f.read()[0].goalStatusCard).toBe(true);
    expect(f.read()[1]).not.toHaveProperty('goalStatusCard');
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_goal_one').goalStatusCard).toBe(true);
    expect(getBotCardPrefs('cli_goal_two').goalStatusCard).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_goal_one' }, getBotCardPrefs('cli_goal_one')).goalStatusCard).toBe(true);
    expect((await updateBotCardPrefs('cli_goal_one', { goalStatusCard: false })).ok).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('goalStatusCard');
    expect(getBot('cli_goal_one').config.goalStatusCard).toBeUndefined();
  });

  it('round-trips through /botconfig without writing the default', async () => {
    const f = fixture();
    const field = findConfigField('goalStatusCard')!;
    expect(field.effect).toBe('next-session');
    expect((await applyConfigField('cli_goal_two', field, true)).ok).toBe(true);
    expect(f.read()[1].goalStatusCard).toBe(true);
    expect(getBotCardPrefs('cli_goal_two').goalStatusCard).toBe(true);
    expect((await applyConfigField('cli_goal_two', field, false)).ok).toBe(true);
    expect(f.read()[1]).not.toHaveProperty('goalStatusCard');
    expect(getBot('cli_goal_two').config.goalStatusCard).toBeUndefined();
  });
});

describe('independent native CoT preference', () => {
  const fixture = () => createBotsFixture('native-cot-store-', [
    { larkAppId: 'cli_native_one', larkAppSecret: 'fixture', cliId: 'codex', replyCardMode: 'unified', cotEnabled: false },
    { larkAppId: 'cli_native_two', larkAppSecret: 'fixture', cliId: 'claude-code' },
  ]);

  it('defaults off, persists across reload and mode switches, and isolates other preferences and bots', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_native_one').replyCardNativeCot).toBe(false);
    expect((await updateBotCardPrefs('cli_native_one', { replyCardNativeCot: true })).ok).toBe(true);
    expect(getBot('cli_native_one').config.replyCardNativeCot).toBe(true);
    expect(f.read()[0]).toMatchObject({ cotEnabled: false, replyCardNativeCot: true });
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_native_one')).toMatchObject({ cotEnabled: false, replyCardNativeCot: true });
    expect(getBotCardPrefs('cli_native_two').replyCardNativeCot).toBe(false);
    await updateBotCardPrefs('cli_native_one', { replyCardMode: 'legacy' });
    expect(f.read()[0].replyCardNativeCot).toBe(true);
    await updateBotCardPrefs('cli_native_one', { replyCardMode: 'unified', replyCardNativeCot: false });
    expect(f.read()[0]).not.toHaveProperty('replyCardNativeCot');
    expect(f.read()[0].cotEnabled).toBe(false);
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_native_one').replyCardNativeCot).toBe(false);
  });

  it('supports the same round trip through /config without resetting card activity', async () => {
    const f = fixture();
    const field = findConfigField('replyCardNativeCot')!;
    expect((await applyConfigField('cli_native_one', field, true)).ok).toBe(true);
    expect(getBotCardPrefs('cli_native_one')).toMatchObject({ cotEnabled: false, replyCardNativeCot: true });
    expect((await applyConfigField('cli_native_one', field, false)).ok).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('replyCardNativeCot');
    expect(getBot('cli_native_one').config.replyCardNativeCot).toBeUndefined();
    expect(getBotCardPrefs('cli_native_one').cotEnabled).toBe(false);
  });
});

describe('replyCardMermaid preference', () => {
  const fixture = () => createBotsFixture('mermaid-store-', [
    { larkAppId: 'cli_mermaid_one', larkAppSecret: 'fixture', cliId: 'codex' },
    { larkAppId: 'cli_mermaid_two', larkAppSecret: 'fixture', cliId: 'claude-code' },
  ]);

  it('defaults off, persists only true, surfaces in the dashboard payload and isolates bots', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_mermaid_one').replyCardMermaid).toBe(false);
    expect(botDefaultsPayload(getBot('cli_mermaid_one'), getBotCardPrefs('cli_mermaid_one')).replyCardMermaid).toBe(false);
    expect((await updateBotCardPrefs('cli_mermaid_one', { replyCardMermaid: true })).ok).toBe(true);
    expect(getBot('cli_mermaid_one').config.replyCardMermaid).toBe(true);
    expect(f.read()[0].replyCardMermaid).toBe(true);
    expect(botDefaultsPayload(getBot('cli_mermaid_one'), getBotCardPrefs('cli_mermaid_one')).replyCardMermaid).toBe(true);
    expect(getBotCardPrefs('cli_mermaid_two').replyCardMermaid).toBe(false);
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_mermaid_one').replyCardMermaid).toBe(true);
    await updateBotCardPrefs('cli_mermaid_one', { replyCardMermaid: false });
    expect(f.read()[0]).not.toHaveProperty('replyCardMermaid');
    expect(getBot('cli_mermaid_one').config.replyCardMermaid).toBeUndefined();
  });

  it.each([
    ['replyCardMermaidMaxDiagrams', 12, 33],
    ['replyCardMermaidTimeoutSeconds', 22, 0],
    ['replyCardMermaidCacheHours', 0, -1],
    ['replyCardMermaidMaxWidth', 0, 1],
    ['replyCardMermaidMaxWidth', 278, 277],
    ['replyCardMermaidMaxWidth', 580, 581],
  ] as const)('validates and saves %s through /botconfig', async (key, value, invalid) => {
    fixture();
    const field = findConfigField(key)!;
    expect(coerceConfigValue(field, String(invalid)).ok).toBe(false);
    expect(coerceConfigValue(field, String(value))).toMatchObject({ ok: true, value });
    expect((await applyConfigField('cli_mermaid_one', field, value)).ok).toBe(true);
    expect(getBotCardPrefs('cli_mermaid_one')[key]).toBe(value);
    expect(getBotCardPrefs('cli_mermaid_two')[key]).not.toBe(value);
  });

  it('supports the /botconfig field spec round trip', async () => {
    fixture();
    const field = findConfigField('replyCardMermaid');
    expect(field?.kind).toBe('boolean');
    expect((await applyConfigField('cli_mermaid_one', field!, true)).ok).toBe(true);
    expect(getBotCardPrefs('cli_mermaid_one').replyCardMermaid).toBe(true);
    expect((await applyConfigField('cli_mermaid_one', field!, false)).ok).toBe(true);
    expect(getBotCardPrefs('cli_mermaid_one').replyCardMermaid).toBe(false);
  });
});

describe('cotShowThinking card preference', () => {
  const fixture = () => createBotsFixture('cot-show-thinking-store-', [
    { larkAppId: 'cli_think_one', larkAppSecret: 'fixture', cliId: 'claude-code' },
    { larkAppId: 'cli_think_two', larkAppSecret: 'fixture', cliId: 'codex', cotShowThinking: false },
  ]);

  it('defaults to on, persists only explicit false, updates live config, and stays per bot', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_think_one').cotShowThinking).toBe(true);
    expect(getBotCardPrefs('cli_think_two').cotShowThinking).toBe(false);

    expect((await updateBotCardPrefs('cli_think_one', { cotShowThinking: false })).ok).toBe(true);
    expect(getBot('cli_think_one').config.cotShowThinking).toBe(false);
    expect(f.read()[0].cotShowThinking).toBe(false);
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_think_one').cotShowThinking).toBe(false);

    // Restoring default (true) strips the key sparsely from bots.json.
    expect((await updateBotCardPrefs('cli_think_one', { cotShowThinking: true })).ok).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('cotShowThinking');
    expect(getBot('cli_think_one').config.cotShowThinking).toBeUndefined();
    expect(getBotCardPrefs('cli_think_one').cotShowThinking).toBe(true);
    // Sibling bot stays unaffected.
    expect(getBotCardPrefs('cli_think_two').cotShowThinking).toBe(false);
  });

  it('supports /config round-trip via findConfigField("cotShowThinking")', async () => {
    const f = fixture();
    const field = findConfigField('cotShowThinking')!;
    expect(field).toBeDefined();
    expect((await applyConfigField('cli_think_one', field, false)).ok).toBe(true);
    expect(f.read()[0].cotShowThinking).toBe(false);
    expect(getBotCardPrefs('cli_think_one').cotShowThinking).toBe(false);

    expect((await applyConfigField('cli_think_one', field, true)).ok).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('cotShowThinking');
    expect(getBot('cli_think_one').config.cotShowThinking).toBeUndefined();
    expect(getBotCardPrefs('cli_think_one').cotShowThinking).toBe(true);
  });
});

describe('showUsageQuota card preference', () => {
  const fixture = () => createBotsFixture('show-usage-quota-store-', [
    { larkAppId: 'cli_quota_on', larkAppSecret: 'fixture', cliId: 'antigravity' },
    { larkAppId: 'cli_quota_off', larkAppSecret: 'fixture', cliId: 'claude-code', showUsageQuota: false },
  ]);

  it('defaults to on, persists only explicit false, updates live config, and stays per bot', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_quota_on').showUsageQuota).toBe(true);
    expect(getBotCardPrefs('cli_quota_off').showUsageQuota).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_quota_on' }, getBotCardPrefs('cli_quota_on')).showUsageQuota).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_quota_off' }, getBotCardPrefs('cli_quota_off')).showUsageQuota).toBe(false);

    expect((await updateBotCardPrefs('cli_quota_on', { showUsageQuota: false })).ok).toBe(true);
    expect(getBot('cli_quota_on').config.showUsageQuota).toBe(false);
    expect(f.read()[0].showUsageQuota).toBe(false);

    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_quota_on').showUsageQuota).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_quota_on' }, getBotCardPrefs('cli_quota_on')).showUsageQuota).toBe(false);

    expect((await updateBotCardPrefs('cli_quota_off', { showUsageQuota: true })).ok).toBe(true);
    expect(f.read()[1]).not.toHaveProperty('showUsageQuota');
    expect(getBot('cli_quota_off').config.showUsageQuota).toBeUndefined();
    expect(f.read()[0].showUsageQuota).toBe(false);
  });

  it('agrees with /botconfig set and unset on the same field', async () => {
    const f = fixture();
    const field = findConfigField('showUsageQuota')!;
    expect(field).toBeTruthy();
    expect(field.effect).toBe('immediate');
    expect(field.defaultOn).toBe(true);

    expect((await applyConfigField('cli_quota_on', field, false)).ok).toBe(true);
    expect(getBotCardPrefs('cli_quota_on').showUsageQuota).toBe(false);
    expect(f.read()[0].showUsageQuota).toBe(false);

    expect((await applyConfigField('cli_quota_on', field, true)).ok).toBe(true);
    expect(getBotCardPrefs('cli_quota_on').showUsageQuota).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('showUsageQuota');

    expect((await applyConfigField('cli_quota_on', field, false)).ok).toBe(true);
    expect((await applyConfigField('cli_quota_on', field, undefined)).ok).toBe(true);
    expect(getBotCardPrefs('cli_quota_on').showUsageQuota).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('showUsageQuota');
  });
});

describe('replyCardNextStep / replyCardRecap default-ON switches', () => {
  const fixture = () => createBotsFixture('reply-card-default-on-', [
    { larkAppId: 'cli_next_default', larkAppSecret: 'fixture', cliId: 'claude-code' },
    { larkAppId: 'cli_next_off', larkAppSecret: 'fixture', cliId: 'claude-code', replyCardNextStep: false },
    { larkAppId: 'cli_recap_default', larkAppSecret: 'fixture', cliId: 'claude-code' },
    { larkAppId: 'cli_recap_off', larkAppSecret: 'fixture', cliId: 'claude-code', replyCardRecap: false },
    { larkAppId: 'cli_both_on', larkAppSecret: 'fixture', cliId: 'claude-code', replyCardNextStep: true, replyCardRecap: true },
    { larkAppId: 'cli_recap_sandbox_default', larkAppSecret: 'fixture', cliId: 'claude-code', sandbox: 'oncall' },
    { larkAppId: 'cli_recap_sandbox_on', larkAppSecret: 'fixture', cliId: 'claude-code', sandbox: 'oncall', replyCardRecap: true },
    { larkAppId: 'cli_recap_credentials_default', larkAppSecret: 'fixture', cliId: 'claude-code', credentialsSourceDir: '/fixture/source' },
    { larkAppId: 'cli_recap_credentials_on', larkAppSecret: 'fixture', cliId: 'claude-code', credentialsSourceDir: '/fixture/source', replyCardRecap: true },
    { larkAppId: 'cli_recap_scratch_default', larkAppSecret: 'fixture', cliId: 'claude-code', sandbox: 'scratch' },
    { larkAppId: 'cli_recap_legacy_credentials_default', larkAppSecret: 'fixture', credentialsSourceDir: '/fixture/source' },
    { larkAppId: 'cli_recap_legacy_credentials_on', larkAppSecret: 'fixture', credentialsSourceDir: '/fixture/source', replyCardRecap: true },
  ]);

  it('resolves the context default while preserving explicit values (prefs + dashboard payload)', () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_next_default').replyCardNextStep).toBe(true);
    expect(getBotCardPrefs('cli_recap_default').replyCardRecap).toBe(true);
    expect(getBotCardPrefs('cli_both_on').replyCardNextStep).toBe(true);
    expect(getBotCardPrefs('cli_both_on').replyCardRecap).toBe(true);
    expect(getBotCardPrefs('cli_next_off').replyCardNextStep).toBe(false);
    expect(getBotCardPrefs('cli_recap_off').replyCardRecap).toBe(false);
    for (const appId of ['cli_recap_sandbox_default', 'cli_recap_credentials_default', 'cli_recap_scratch_default', 'cli_recap_legacy_credentials_default']) {
      expect(getBotCardPrefs(appId)).toMatchObject({ replyCardRecap: false, replyCardRecapDefault: false });
    }
    for (const appId of ['cli_recap_sandbox_on', 'cli_recap_credentials_on', 'cli_recap_legacy_credentials_on']) {
      expect(getBotCardPrefs(appId)).toMatchObject({ replyCardRecap: true, replyCardRecapDefault: false });
    }
    // Explicit true is meaningful for an isolated bot and must survive parsing.
    expect(getBot('cli_recap_sandbox_on').config.replyCardRecap).toBe(true);

    expect(botDefaultsPayload({ larkAppId: 'cli_next_default' }, getBotCardPrefs('cli_next_default')).replyCardNextStep).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_recap_off' }, getBotCardPrefs('cli_recap_off')).replyCardRecap).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_recap_sandbox_default', cliId: 'claude-code' }, getBotCardPrefs('cli_recap_sandbox_default')))
      .toMatchObject({ replyCardRecap: false, replyCardRecapDefault: false });
    expect(botDefaultsPayload({ larkAppId: 'cli_recap_sandbox_on', cliId: 'claude-code' }, getBotCardPrefs('cli_recap_sandbox_on')))
      .toMatchObject({ replyCardRecap: true, replyCardRecapDefault: false });
    // Raw-config projection (including offline Dashboard rows).
    expect(botDefaultsPayload({ larkAppId: 'x' }, {} as any).replyCardNextStep).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'x' }, { replyCardRecap: false } as any).replyCardRecap).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'x', cliId: 'claude-code' }, { cliId: 'claude-code', sandbox: 'oncall' }))
      .toMatchObject({ replyCardRecap: false, replyCardRecapDefault: false });
    expect(botDefaultsPayload({ larkAppId: 'x', cliId: 'claude-code' }, { cliId: 'claude-code', credentialsSourceDir: '/fixture/source' }))
      .toMatchObject({ replyCardRecap: false, replyCardRecapDefault: false });
    expect(botDefaultsPayload({ larkAppId: 'x' }, { credentialsSourceDir: '/fixture/source' }))
      .toMatchObject({ replyCardRecap: false, replyCardRecapDefault: false });
    expect(botDefaultsPayload({ larkAppId: 'x', cliId: 'claude-code' }, sparseOverridesFromRawBotConfig({
      larkAppId: 'x', credentialsSourceDir: '/fixture/source',
    }))).toMatchObject({ replyCardRecap: false, replyCardRecapDefault: false });

    expect(f.read().map(e => e.larkAppId)).toHaveLength(12);
  });

  it('persists explicit false and true across reloads for ordinary and isolated bots', async () => {
    const f = fixture();

    // A fresh bot (no key): turning off writes false and publishes false live.
    expect((await updateBotCardPrefs('cli_next_default', { replyCardNextStep: false })).ok).toBe(true);
    expect(getBot('cli_next_default').config.replyCardNextStep).toBe(false);
    expect(f.read()[0].replyCardNextStep).toBe(false);
    expect(getBotCardPrefs('cli_next_default').replyCardNextStep).toBe(false);

    // The off bot survives a registry reload.
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_next_off').replyCardNextStep).toBe(false);
    expect(getBotCardPrefs('cli_next_default').replyCardNextStep).toBe(false);
    expect(getBot('cli_next_default').config.replyCardNextStep).toBe(false);

    // Switching back on drops the key (absent === default on), matching cotEnabled.
    expect((await updateBotCardPrefs('cli_next_default', { replyCardNextStep: true })).ok).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('replyCardNextStep');
    expect(getBot('cli_next_default').config.replyCardNextStep).toBeUndefined();
    expect(getBotCardPrefs('cli_next_default').replyCardNextStep).toBe(true);

    // Same lifecycle for the recap switch.
    expect((await updateBotCardPrefs('cli_recap_default', { replyCardRecap: false })).ok).toBe(true);
    expect(getBot('cli_recap_default').config.replyCardRecap).toBe(false);
    expect(f.read()[2].replyCardRecap).toBe(false);
    expect(getBotCardPrefs('cli_recap_default').replyCardRecap).toBe(false);

    expect((await updateBotCardPrefs('cli_recap_off', { replyCardRecap: true })).ok).toBe(true);
    expect(f.read()[3].replyCardRecap).toBe(true);
    expect(getBot('cli_recap_off').config.replyCardRecap).toBe(true);
    expect(getBotCardPrefs('cli_recap_off').replyCardRecap).toBe(true);

    // An isolated opt-in must remain explicit on disk and across a reload;
    // deleting this key would silently restore the isolated default OFF.
    expect((await updateBotCardPrefs('cli_recap_sandbox_default', { replyCardRecap: true })).ok).toBe(true);
    expect(f.read()[5].replyCardRecap).toBe(true);
    expect(getBot('cli_recap_sandbox_default').config.replyCardRecap).toBe(true);
    loadBotConfigs().forEach(registerBot);
    expect(getBot('cli_recap_sandbox_default').config.replyCardRecap).toBe(true);
    expect(getBotCardPrefs('cli_recap_sandbox_default').replyCardRecap).toBe(true);
    expect((await updateBotCardPrefs('cli_recap_sandbox_default', { replyCardRecap: false })).ok).toBe(true);
    expect(f.read()[5].replyCardRecap).toBe(false);
    expect(getBot('cli_recap_sandbox_default').config.replyCardRecap).toBe(false);

    // Legacy entries omit cliId; the parser default is claude-code, so the
    // credential-isolated opt-in must use the same explicit-true round trip.
    expect((await updateBotCardPrefs('cli_recap_legacy_credentials_default', { replyCardRecap: true })).ok).toBe(true);
    expect(f.read()[10].replyCardRecap).toBe(true);
    loadBotConfigs().forEach(registerBot);
    expect(getBot('cli_recap_legacy_credentials_default').config).toMatchObject({ cliId: 'claude-code', replyCardRecap: true });
    expect(getBotCardPrefs('cli_recap_legacy_credentials_default').replyCardRecap).toBe(true);
  });

  it('persists /config boolean writes with the same context-dependent semantics', async () => {
    fixture();
    const nextStepField = findConfigField('replyCardNextStep')!;
    const recapField = findConfigField('replyCardRecap')!;

    const f = () => JSON.parse(readFileSync(process.env.BOTS_CONFIG!, 'utf8'));
    await applyConfigField('cli_next_default', nextStepField, false);
    expect(getBotCardPrefs('cli_next_default').replyCardNextStep).toBe(false);
    expect(f()[0].replyCardNextStep).toBe(false);

    await applyConfigField('cli_next_default', nextStepField, true);
    expect(getBotCardPrefs('cli_next_default').replyCardNextStep).toBe(true);
    expect(f()[0]).not.toHaveProperty('replyCardNextStep');

    await applyConfigField('cli_recap_default', recapField, false);
    expect(getBotCardPrefs('cli_recap_default').replyCardRecap).toBe(false);
    expect(f()[2].replyCardRecap).toBe(false);

    await applyConfigField('cli_recap_sandbox_default', recapField, true);
    expect(getBotCardPrefs('cli_recap_sandbox_default').replyCardRecap).toBe(true);
    expect(getBot('cli_recap_sandbox_default').config.replyCardRecap).toBe(true);
    expect(f()[5].replyCardRecap).toBe(true);
    await applyConfigField('cli_recap_sandbox_default', recapField, false);
    expect(getBotCardPrefs('cli_recap_sandbox_default').replyCardRecap).toBe(false);
    expect(f()[5].replyCardRecap).toBe(false);
  });

  it('keeps explicit ON effective for frozen-isolated sessions under an ordinary current bot', async () => {
    const f = fixture();
    const gate = (larkAppId: string) => turnRecapIo.enabled({
      larkAppId, initConfig: { cliId: 'claude-code', sandbox: 'oncall' },
    } as any);
    expect(gate('cli_recap_default')).toBe(false);
    expect(gate('cli_next_default')).toBe(false);

    expect((await updateBotCardPrefs('cli_recap_default', { replyCardRecap: true })).ok).toBe(true);
    expect(f.read()[2].replyCardRecap).toBe(true);
    expect(gate('cli_recap_default')).toBe(true);
    loadBotConfigs().forEach(registerBot);
    expect(gate('cli_recap_default')).toBe(true);

    await applyConfigField('cli_next_default', findConfigField('replyCardRecap')!, true);
    expect(f.read()[0].replyCardRecap).toBe(true);
    expect(gate('cli_next_default')).toBe(true);
    loadBotConfigs().forEach(registerBot);
    expect(gate('cli_next_default')).toBe(true);
  });

  it('real runtime gates use the frozen session isolation and preserve explicit opt-ins', () => {
    fixture();
    const ds = (larkAppId: string) => ({ larkAppId }) as any;
    // The gates the daemon uses when placing rows/panels and requesting focus.
    expect(nextStepIo.enabled(ds('cli_next_default'))).toBe(true);
    expect(nextStepIo.enabled(ds('cli_both_on'))).toBe(true);
    expect(nextStepIo.enabled(ds('cli_next_off'))).toBe(false);
    expect(turnRecapIo.enabled(ds('cli_recap_default'))).toBe(true);
    expect(turnRecapIo.enabled(ds('cli_both_on'))).toBe(true);
    expect(turnRecapIo.enabled(ds('cli_recap_off'))).toBe(false);
    expect(turnRecapIo.enabled(ds('cli_recap_sandbox_default'))).toBe(false);
    expect(turnRecapIo.enabled(ds('cli_recap_sandbox_on'))).toBe(true);
    expect(turnRecapIo.enabled(ds('cli_recap_credentials_default'))).toBe(false);
    expect(turnRecapIo.enabled(ds('cli_recap_credentials_on'))).toBe(true);
    expect(turnRecapIo.enabled(ds('cli_recap_scratch_default'))).toBe(false);
    expect(turnRecapIo.enabled(ds('cli_recap_legacy_credentials_default'))).toBe(false);
    expect(turnRecapIo.enabled(ds('cli_recap_legacy_credentials_on'))).toBe(true);
    // Frozen launch and current bot config are both isolation signals. An
    // incomplete old init message cannot hide the configured isolation, and a
    // later config edit cannot reopen an already isolated pane.
    expect(turnRecapIo.enabled({ larkAppId: 'cli_recap_default', initConfig: { cliId: 'claude-code', sandbox: 'oncall' } } as any)).toBe(false);
    expect(turnRecapIo.enabled({ larkAppId: 'cli_recap_sandbox_default', initConfig: { cliId: 'claude-code' } } as any)).toBe(false);
    expect(turnRecapIo.enabled({ larkAppId: 'cli_recap_credentials_default', initConfig: { cliId: 'claude-code' } } as any)).toBe(false);
    expect(turnRecapIo.enabled({ larkAppId: 'cli_recap_sandbox_default', initConfig: { cliId: 'claude-code', sandbox: false } } as any)).toBe(false);
    vi.stubEnv('BOTMUX_SANDBOX', 'scratch');
    expect(turnRecapIo.enabled(ds('cli_recap_default'))).toBe(false);
    expect(turnRecapIo.enabled(ds('cli_both_on'))).toBe(true);
    // Fail closed when the bot is not registered in this process.
    expect(nextStepIo.enabled(ds('app_not_registered_5209'))).toBe(false);
    expect(turnRecapIo.enabled(ds('app_not_registered_5209'))).toBe(false);
  });

  it('settles cards into real focus IPC only for ordinary or explicitly enabled isolated sessions', () => {
    fixture();
    expect(awaySummaryFocusRefusal({ cliId: 'claude-code', cliVersion: '2.1.325', backendType: 'tmux', adoptMode: false })).toBeUndefined();
    const cases = [
      { appId: 'cli_recap_default', launch: {}, expected: true },
      { appId: 'cli_recap_sandbox_default', launch: { sandbox: 'oncall' }, expected: false },
      { appId: 'cli_recap_sandbox_on', launch: { sandbox: 'oncall' }, expected: true },
      { appId: 'cli_recap_credentials_default', launch: { credentialsSourceDir: '/fixture/source' }, expected: false },
      { appId: 'cli_recap_credentials_on', launch: { credentialsSourceDir: '/fixture/source' }, expected: true },
      { appId: 'cli_recap_legacy_credentials_default', launch: { credentialsSourceDir: '/fixture/source' }, expected: false },
      { appId: 'cli_recap_legacy_credentials_on', launch: { credentialsSourceDir: '/fixture/source' }, expected: true },
      { appId: 'cli_recap_off', launch: {}, expected: false },
    ];
    for (const { appId, launch, expected } of cases) {
      const turnId = `turn_${appId}`;
      const ipc: any[] = [];
      const ds = {
        larkAppId: appId,
        initConfig: { cliId: 'claude-code', ...launch },
        session: { sessionId: `sess_${appId}` },
        currentTurnId: turnId,
        worker: { connected: true, killed: false, send: (msg: any) => ipc.push(msg) },
      } as any;
      noteRecapTurnStarted(ds, turnId);
      noteRecapCard(ds, turnId, { kind: 'legacy', messageId: `card_${appId}` }, turnRecapIo);
      const requests = ipc.filter(msg => msg.type === 'away_summary_focus');
      expect(requests, appId).toHaveLength(expected ? 1 : 0);

      const writes: string[] = [];
      const focus = new AwaySummaryFocus({
        now: () => 0,
        setTimer: () => () => {},
        refusal: () => undefined,
        currentTurnId: () => turnId,
        watched: () => false,
        write: bytes => { writes.push(bytes); return true; },
        log: () => {},
      });
      for (const _request of requests) focus.request(turnId);
      if (requests.length) focus.noteSuggestion(turnId);
      expect(writes, appId).toEqual(expected ? [FOCUS_OUT] : []);
    }
  });
});

describe('streamingCardAutoTitle bot switch persistence and /config alignment', () => {
  const fixture = () => createBotsFixture('streaming-card-auto-title-store-', [
    { larkAppId: 'cli_title_off', larkAppSecret: 'fixture', cliId: 'antigravity' },
    { larkAppId: 'cli_title_on', larkAppSecret: 'fixture', cliId: 'claude-code', streamingCardAutoTitle: true },
  ]);

  it('is off by default, persists only when true, updates live bot.config, and stays isolated per bot', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_title_off').streamingCardAutoTitle).toBe(false);
    expect(getBotCardPrefs('cli_title_on').streamingCardAutoTitle).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_title_off' }, getBotCardPrefs('cli_title_off')).streamingCardAutoTitle).toBe(false);

    expect((await updateBotCardPrefs('cli_title_off', { streamingCardAutoTitle: true })).ok).toBe(true);
    expect(getBot('cli_title_off').config.streamingCardAutoTitle).toBe(true);
    expect(f.read()[0].streamingCardAutoTitle).toBe(true);
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_title_off').streamingCardAutoTitle).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_title_off' }, getBotCardPrefs('cli_title_off')).streamingCardAutoTitle).toBe(true);

    expect((await updateBotCardPrefs('cli_title_on', { streamingCardAutoTitle: false })).ok).toBe(true);
    expect(f.read()[1]).not.toHaveProperty('streamingCardAutoTitle');
    expect(getBot('cli_title_on').config.streamingCardAutoTitle).toBeUndefined();
    expect(f.read()[0].streamingCardAutoTitle).toBe(true);
  });

  it('agrees with /botconfig applyConfigField without requiring restart', async () => {
    const f = fixture();
    const field = findConfigField('streamingCardAutoTitle')!;
    expect(field).toMatchObject({ key: 'streamingCardAutoTitle', kind: 'boolean', effect: 'immediate' });

    expect((await applyConfigField('cli_title_off', field, true)).ok).toBe(true);
    expect(getBotCardPrefs('cli_title_off').streamingCardAutoTitle).toBe(true);
    expect(f.read()[0].streamingCardAutoTitle).toBe(true);

    expect((await applyConfigField('cli_title_off', field, false)).ok).toBe(true);
    expect(getBotCardPrefs('cli_title_off').streamingCardAutoTitle).toBe(false);
    expect(f.read()[0]).not.toHaveProperty('streamingCardAutoTitle');
  });

  it('uses one post-write notification for Dashboard and /botconfig after live config is updated', async () => {
    fixture();
    const observed: Array<{ enabled: boolean; inMemory: boolean | undefined }> = [];
    const unregister = registerStreamingCardAutoTitleChangeHandler((appId, enabled) => {
      expect(appId).toBe('cli_title_off');
      observed.push({ enabled, inMemory: getBot(appId).config.streamingCardAutoTitle });
    });
    try {
      await updateBotCardPrefs('cli_title_off', { streamingCardAutoTitle: true });
      await applyConfigField('cli_title_off', findConfigField('streamingCardAutoTitle')!, false);
      await updateBotCardPrefs('cli_title_off', { goalStatusCard: true });
    } finally {
      unregister();
    }
    expect(observed).toEqual([
      { enabled: true, inMemory: true },
      { enabled: false, inMemory: undefined },
    ]);
  });

  it('triggers and repaints every deduplicated matching session in both directions', () => {
    const own = { larkAppId: 'cli_title_off', cliAutoTitleControl: { trigger: vi.fn() } };
    const workerless = { larkAppId: 'cli_title_off' };
    const other = { larkAppId: 'cli_title_on', cliAutoTitleControl: { trigger: vi.fn() } };
    const repaint = vi.fn();

    broadcastStreamingCardAutoTitleChange([own, own, workerless, other], 'cli_title_off', repaint);
    broadcastStreamingCardAutoTitleChange([own, own, workerless, other], 'cli_title_off', repaint);

    expect(own.cliAutoTitleControl.trigger).toHaveBeenCalledTimes(2);
    expect(other.cliAutoTitleControl.trigger).not.toHaveBeenCalled();
    expect(repaint.mock.calls).toEqual([[own], [workerless], [own], [workerless]]);
  });
});


describe('suppressResumeSuccessNotice quiet resume receipt switch', () => {
  const fixture = () => createBotsFixture('quiet-resume-prefs-', [
    { larkAppId: 'cli_quiet_resume_one', larkAppSecret: 'test', cliId: 'claude-code' },
    { larkAppId: 'cli_quiet_resume_two', larkAppSecret: 'test', cliId: 'claude-code', suppressResumeSuccessNotice: true },
  ]);

  it('defaults off, reads the raw config, and round-trips through card-prefs and the payload', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_quiet_resume_one').suppressResumeSuccessNotice).toBe(false);
    expect(getBotCardPrefs('cli_quiet_resume_two').suppressResumeSuccessNotice).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_quiet_resume_one' } as any, f.read()[0]).suppressResumeSuccessNotice).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_quiet_resume_two' } as any, f.read()[1]).suppressResumeSuccessNotice).toBe(true);

    const on = await updateBotCardPrefs('cli_quiet_resume_one', { suppressResumeSuccessNotice: true });
    expect(on.ok).toBe(true);
    if (on.ok) expect(on.prefs.suppressResumeSuccessNotice).toBe(true);
    expect(f.read()[0].suppressResumeSuccessNotice).toBe(true);
    expect(getBot('cli_quiet_resume_one').config.suppressResumeSuccessNotice).toBe(true);
    expect(getBotCardPrefs('cli_quiet_resume_one').suppressResumeSuccessNotice).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_quiet_resume_one' } as any, f.read()[0]).suppressResumeSuccessNotice).toBe(true);

    const off = await updateBotCardPrefs('cli_quiet_resume_one', { suppressResumeSuccessNotice: false });
    expect(off.ok).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('suppressResumeSuccessNotice');
    expect(getBot('cli_quiet_resume_one').config.suppressResumeSuccessNotice).toBeUndefined();
    expect(getBotCardPrefs('cli_quiet_resume_one').suppressResumeSuccessNotice).toBe(false);
  });

  it('agrees with the /config field spec on and off', async () => {
    const f = fixture();
    const field = findConfigField('suppressResumeSuccessNotice')!;
    expect(field).toBeTruthy();
    expect(field.kind).toBe('boolean');
    expect(field.effect).toBe('immediate');

    expect((await applyConfigField('cli_quiet_resume_one', field, true)).ok).toBe(true);
    expect(getBotCardPrefs('cli_quiet_resume_one').suppressResumeSuccessNotice).toBe(true);
    expect(f.read()[0].suppressResumeSuccessNotice).toBe(true);

    expect((await applyConfigField('cli_quiet_resume_one', field, false)).ok).toBe(true);
    expect(getBotCardPrefs('cli_quiet_resume_one').suppressResumeSuccessNotice).toBe(false);
    expect(f.read()[0]).not.toHaveProperty('suppressResumeSuccessNotice');
  });
});

it('adaptive replies are opt-in, isolated per bot and removable', async () => {
  const id = 'cli_adaptive_a';
  const f = createBotsFixture('adaptive-replies-', [
    { larkAppId: id, larkAppSecret: 'test', cliId: 'codex' },
    { larkAppId: 'cli_adaptive_b', larkAppSecret: 'test', cliId: 'claude-code' },
  ]);
  expect(getBotCardPrefs(id).adaptiveReplies).toBe(false);
  expect(await updateBotCardPrefs(id, { adaptiveReplies: true })).toMatchObject({ ok: true, prefs: { adaptiveReplies: true } });
  expect(getBot(id).config.adaptiveReplies).toBe(true);
  expect(getBotCardPrefs('cli_adaptive_b').adaptiveReplies).toBe(false);
  expect(loadBotConfigs().find(b => b.larkAppId === id)?.adaptiveReplies).toBe(true);
  await updateBotCardPrefs(id, { adaptiveReplies: false });
  expect(f.read()[0]).not.toHaveProperty('adaptiveReplies');
  expect(getBotCardPrefs(id).adaptiveReplies).toBe(false);
});

it('defaults native activity off only for adaptive replies and preserves explicit choices across reloads', async () => {
  const id = 'cli_auto_activity';
  const f = createBotsFixture('adaptive-activity-', [
    { larkAppId: id, larkAppSecret: 'fixture', cliId: 'codex' },
    { larkAppId: 'cli_activity_other', larkAppSecret: 'fixture', cliId: 'claude-code' },
  ]);
  const expectActivity = (enabled: boolean) => {
    expect(getBotCardPrefs(id).cotEnabled).toBe(enabled);
    expect(loadBotConfigs().find(b => b.larkAppId === id)!.cotEnabled !== false).toBe(enabled);
    expect(getBotCardPrefs('cli_activity_other').cotEnabled).toBe(true);
  };
  expectActivity(true);
  const on = await updateBotCardPrefs(id, { adaptiveReplies: true });
  expect(on).toMatchObject({ ok: true, prefs: { cotEnabled: false } });
  expectActivity(false);
  expect(f.read()[0]).not.toHaveProperty('cotEnabled');
  await updateBotCardPrefs(id, { replyCardMode: 'unified' });
  expectActivity(true);
  await applyConfigField(id, findConfigField('replyCardMode')!, 'legacy');
  expectActivity(false);
  await updateBotCardPrefs(id, { adaptiveReplies: false });
  expectActivity(true);
  await updateBotCardPrefs(id, { adaptiveReplies: true, cotEnabled: true });
  expectActivity(true);
  await applyConfigField(id, findConfigField('cotEnabled')!, false);
  expectActivity(false);
  await applyConfigField(id, findConfigField('cotEnabled')!, true);
  expectActivity(true);
  await updateBotCardPrefs(id, { cotEnabled: false });
  await updateBotCardPrefs(id, { adaptiveReplies: false });
  expectActivity(false);
});

describe('silentTurnReceipt explicit-@ silent turn receipt switch', () => {
  const fixture = () => createBotsFixture('silent-turn-receipt-prefs-', [
    { larkAppId: 'cli_receipt_one', larkAppSecret: 'test', cliId: 'claude-code' },
    { larkAppId: 'cli_receipt_two', larkAppSecret: 'test', cliId: 'claude-code', silentTurnReceipt: false },
  ]);

  it('defaults on, reads explicit false, and round-trips through card-prefs and payload', async () => {
    const f = fixture();
    expect(getBotCardPrefs('cli_receipt_one').silentTurnReceipt).toBe(true);
    expect(getBotCardPrefs('cli_receipt_two').silentTurnReceipt).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_receipt_one' } as any, f.read()[0]).silentTurnReceipt).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_receipt_two' } as any, f.read()[1]).silentTurnReceipt).toBe(false);
    expect(sparseOverridesFromRawBotConfig(f.read()[1]).silentTurnReceipt).toBe(false);

    // Turning the receipt off persists the explicit false (default-on field).
    const off = await updateBotCardPrefs('cli_receipt_one', { silentTurnReceipt: false });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.prefs.silentTurnReceipt).toBe(false);
    expect(f.read()[0].silentTurnReceipt).toBe(false);
    expect(getBot('cli_receipt_one').config.silentTurnReceipt).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_receipt_one' } as any, f.read()[0]).silentTurnReceipt).toBe(false);

    // Re-enabling (the default side) removes the key.
    const on = await updateBotCardPrefs('cli_receipt_one', { silentTurnReceipt: true });
    expect(on.ok).toBe(true);
    if (on.ok) expect(on.prefs.silentTurnReceipt).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('silentTurnReceipt');
    expect(getBot('cli_receipt_one').config.silentTurnReceipt).toBeUndefined();
    expect(getBotCardPrefs('cli_receipt_one').silentTurnReceipt).toBe(true);
  });

  it('agrees with the /botconfig field spec on and off', async () => {
    const f = fixture();
    const field = findConfigField('silentTurnReceipt')!;
    expect(field).toBeTruthy();
    expect(field.kind).toBe('boolean');
    expect(field.effect).toBe('immediate');
    expect(field.defaultOn).toBe(true);

    expect((await applyConfigField('cli_receipt_one', field, false)).ok).toBe(true);
    expect(getBotCardPrefs('cli_receipt_one').silentTurnReceipt).toBe(false);
    expect(f.read()[0].silentTurnReceipt).toBe(false);

    expect((await applyConfigField('cli_receipt_one', field, true)).ok).toBe(true);
    expect(getBotCardPrefs('cli_receipt_one').silentTurnReceipt).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('silentTurnReceipt');
  });

  // P2 overlap regression: the Dashboard (card-prefs) and /botconfig
  // (bot-config) entries share the bots.json lock but used to publish memory
  // after unlocking. Holding the older request's continuation until the newer
  // commit finishes must not let it resurrect its stale value.
  function holdFirstLockRelease() {
    const realUnlink = fsp.unlink.bind(fsp);
    let releaseHeld: () => void = () => {};
    const held = new Promise<void>(resolve => { releaseHeld = resolve; });
    let armed = false;
    const spy = vi.spyOn(fsp, 'unlink').mockImplementation((async (path: any, ...rest: any[]) => {
      if (!armed && String(path).endsWith('.lock')) {
        armed = true;
        await realUnlink(path, ...rest); // release so the newer write can acquire
        await held;                    // pause the older post-lock continuation
        return undefined;
      }
      return realUnlink(path, ...rest);
    }) as typeof fsp.unlink);
    return {
      armed: () => armed,
      release: () => releaseHeld(),
      restore: () => spy.mockRestore(),
    };
  }

  it('keeps memory matching disk when a delayed Dashboard off write finishes after /botconfig on', async () => {
    const f = fixture();
    const app = 'cli_receipt_one';
    const field = findConfigField('silentTurnReceipt')!;
    const gate = holdFirstLockRelease();
    try {
      const oldWrite = updateBotCardPrefs(app, { silentTurnReceipt: false });
      await vi.waitFor(() => expect(gate.armed()).toBe(true));

      const newerWrite = await applyConfigField(app, field, true);
      expect(newerWrite.ok).toBe(true);
      expect(f.read()[0]).not.toHaveProperty('silentTurnReceipt');
      expect(getBot(app).config.silentTurnReceipt).toBeUndefined();

      gate.release();
      await oldWrite;

      expect(f.read()[0]).not.toHaveProperty('silentTurnReceipt');
      expect(getBot(app).config.silentTurnReceipt).toBeUndefined();
    } finally {
      gate.release();
      gate.restore();
    }
  });

  it('keeps memory matching disk when a delayed /botconfig off write finishes after Dashboard on', async () => {
    const f = fixture();
    const app = 'cli_receipt_one';
    const field = findConfigField('silentTurnReceipt')!;
    const gate = holdFirstLockRelease();
    try {
      const oldWrite = applyConfigField(app, field, false);
      await vi.waitFor(() => expect(gate.armed()).toBe(true));

      const newerWrite = await updateBotCardPrefs(app, { silentTurnReceipt: true });
      expect(newerWrite.ok).toBe(true);
      expect(f.read()[0]).not.toHaveProperty('silentTurnReceipt');
      expect(getBot(app).config.silentTurnReceipt).toBeUndefined();

      gate.release();
      await oldWrite;

      expect(f.read()[0]).not.toHaveProperty('silentTurnReceipt');
      expect(getBot(app).config.silentTurnReceipt).toBeUndefined();
    } finally {
      gate.release();
      gate.restore();
    }
  });
  it('silentTurnRecheck keeps memory off when a delayed Dashboard on-write finishes after /botconfig off', async () => {
    const f = fixture();
    const app = 'cli_receipt_one';
    const field = findConfigField('silentTurnRecheck')!;
    const gate = holdFirstLockRelease();
    try {
      const oldWrite = updateBotCardPrefs(app, { silentTurnRecheck: true });
      await vi.waitFor(() => expect(gate.armed()).toBe(true));
      const newerWrite = await applyConfigField(app, field, false);
      expect(newerWrite.ok).toBe(true);
      expect(f.read()[0]).not.toHaveProperty('silentTurnRecheck');
      gate.release();
      await oldWrite;
      expect(f.read()[0]).not.toHaveProperty('silentTurnRecheck');
      expect(getBot(app).config.silentTurnRecheck).toBeUndefined();
    } finally {
      gate.release();
      gate.restore();
    }
  });

  it('silentTurnRecheck keeps memory off when a delayed /botconfig on-write finishes after Dashboard off', async () => {
    const f = fixture();
    const app = 'cli_receipt_one';
    const field = findConfigField('silentTurnRecheck')!;
    const gate = holdFirstLockRelease();
    try {
      const oldWrite = applyConfigField(app, field, true);
      await vi.waitFor(() => expect(gate.armed()).toBe(true));
      const newerWrite = await updateBotCardPrefs(app, { silentTurnRecheck: false });
      expect(newerWrite.ok).toBe(true);
      expect(f.read()[0]).not.toHaveProperty('silentTurnRecheck');
      gate.release();
      await oldWrite;
      expect(f.read()[0]).not.toHaveProperty('silentTurnRecheck');
      expect(getBot(app).config.silentTurnRecheck).toBeUndefined();
    } finally {
      gate.release();
      gate.restore();
    }
  });
});

describe('reactionEventTrigger Dashboard preferences', () => {
  const fixture = () => createBotsFixture('reaction-trigger-prefs-', [
    { larkAppId: 'cli_reaction_trigger', larkAppSecret: 'test', cliId: 'claude-code' },
    {
      larkAppId: 'cli_reaction_existing',
      larkAppSecret: 'test',
      cliId: 'claude-code',
      reactionEventTrigger: { enabled: true, emojis: ['OK'] },
    },
  ]);

  it('projects an existing trigger on first read and round-trips payload', () => {
    const f = fixture();
    const existing = 'cli_reaction_existing';
    expect(getBotCardPrefs(existing).reactionEventTrigger).toEqual({ enabled: true, emojis: ['OK'] });
    expect(botDefaultsPayload({ larkAppId: existing } as any, getBotCardPrefs(existing)).reactionEventTrigger)
      .toEqual({ enabled: true, emojis: ['OK'] });
    expect(f.read()[1].reactionEventTrigger).toEqual({ enabled: true, emojis: ['OK'] });
  });

  it('normalizes, persists, hot-applies, and clears the trigger', async () => {
    const f = fixture();
    const app = 'cli_reaction_trigger';

    const on = await updateBotCardPrefs(app, {
      reactionEventTrigger: { enabled: true, emojis: [' OK ', 'OK', 'THUMBSUP'] },
    });
    expect(on.ok).toBe(true);
    if (on.ok) {
      expect(on.prefs.reactionEventTrigger).toEqual({
        enabled: true,
        emojis: ['OK', 'THUMBSUP'],
      });
    }
    expect(f.read()[0].reactionEventTrigger).toEqual({
      enabled: true,
      emojis: ['OK', 'THUMBSUP'],
    });
    expect(getBot(app).config.reactionEventTrigger).toEqual({
      enabled: true,
      emojis: ['OK', 'THUMBSUP'],
    });
    expect(getBotCardPrefs(app).reactionEventTrigger).toEqual({
      enabled: true,
      emojis: ['OK', 'THUMBSUP'],
    });
    expect(botDefaultsPayload({ larkAppId: app } as any, getBotCardPrefs(app)).reactionEventTrigger)
      .toEqual({ enabled: true, emojis: ['OK', 'THUMBSUP'] });

    const malformed = await updateBotCardPrefs(app, {
      reactionEventTrigger: 'OK' as unknown as { enabled: true },
    });
    expect(malformed).toEqual({ ok: false, reason: 'invalid_reaction_event_trigger' });

    const off = await updateBotCardPrefs(app, { reactionEventTrigger: null });
    expect(off.ok).toBe(true);
    expect(f.read()[0]).not.toHaveProperty('reactionEventTrigger');
    expect(getBot(app).config.reactionEventTrigger).toBeUndefined();
    expect(getBotCardPrefs(app).reactionEventTrigger).toBeNull();
  });
});
