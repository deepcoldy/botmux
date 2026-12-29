/**
 * Unit tests for the grant-prefs store (dashboard Bot Defaults「授权与额度」section):
 * restrictGrantCommands toggle + messageQuota.defaultLimit round-trip through
 * bots.json and the in-memory registry.
 *
 * Run: pnpm vitest run test/grant-prefs-store.test.ts
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
    }
  }
  return { Client: FakeClient };
});

import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/grant-prefs-store.js';

async function freshModules() {
  registry.__testOnly_resetBotRegistry();
  return { registry, store };
}

describe('grant-prefs store', () => {
  let configPath: string;

  beforeEach(() => {
    registry.__testOnly_resetBotRegistry();
    const dir = mkdtempSync(join(tmpdir(), 'botmux-grantprefs-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
  });

  afterEach(() => {
    registry.__testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
  });

  function writeConfig(entry: Record<string, unknown> = {}) {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app_default',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      ...entry,
    }], null, 2), 'utf-8');
  }

  function readConfig(): any {
    return JSON.parse(readFileSync(configPath, 'utf-8'))[0];
  }

  it('defaults to restrict=false / quota=null / duration=null when unset', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const prefs = store.getBotGrantPrefs('app_default');
    expect(prefs.restrictGrantCommands).toBe(false);
    expect(prefs.messageQuotaDefaultLimit).toBeNull();
    expect(prefs.grantDefaultDurationMs).toBeNull();
  });

  it('persists restrictGrantCommands + defaultLimit + duration and syncs in-memory config', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotGrantPrefs('app_default', {
      restrictGrantCommands: true,
      messageQuotaDefaultLimit: 20,
      grantDefaultDurationMs: 8 * 60 * 60 * 1000,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.prefs.restrictGrantCommands).toBe(true);
      expect(r.prefs.messageQuotaDefaultLimit).toBe(20);
      expect(r.prefs.grantDefaultDurationMs).toBe(8 * 60 * 60 * 1000);
    }

    const disk = readConfig();
    expect(disk.restrictGrantCommands).toBe(true);
    expect(disk.messageQuota).toEqual({ defaultLimit: 20 });
    expect(disk.grantDefaultDurationMs).toBe(8 * 60 * 60 * 1000);

    const cfg = registry.getBot('app_default').config;
    expect(cfg.restrictGrantCommands).toBe(true);
    expect(cfg.messageQuota).toEqual({ defaultLimit: 20 });
    expect(cfg.grantDefaultDurationMs).toBe(8 * 60 * 60 * 1000);
  });

  it('removes restrictGrantCommands key when toggled off (keeps bots.json tidy)', async () => {
    writeConfig({ restrictGrantCommands: true });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    await store.updateBotGrantPrefs('app_default', { restrictGrantCommands: false });

    expect(readConfig().restrictGrantCommands).toBeUndefined();
    expect(registry.getBot('app_default').config.restrictGrantCommands).toBeUndefined();
  });

  it('defaults autoGrantRequestCards to true when unset', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    expect(store.getBotGrantPrefs('app_default').autoGrantRequestCards).toBe(true);
  });

  it('persists autoGrantRequestCards=false and syncs in-memory config', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotGrantPrefs('app_default', { autoGrantRequestCards: false });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.prefs.autoGrantRequestCards).toBe(false);

    expect(readConfig().autoGrantRequestCards).toBe(false);
    expect(registry.getBot('app_default').config.autoGrantRequestCards).toBe(false);
  });

  it('removes autoGrantRequestCards key when toggled back on (default stays tidy)', async () => {
    writeConfig({ autoGrantRequestCards: false });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    // Sanity: explicit false is parsed and surfaced before we flip it back.
    expect(store.getBotGrantPrefs('app_default').autoGrantRequestCards).toBe(false);

    const r = await store.updateBotGrantPrefs('app_default', { autoGrantRequestCards: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.prefs.autoGrantRequestCards).toBe(true);

    // Default-on → key deleted from disk and in-memory config (undefined === on).
    expect(readConfig().autoGrantRequestCards).toBeUndefined();
    expect(registry.getBot('app_default').config.autoGrantRequestCards).toBeUndefined();
  });

  it('partial patch preserves an explicit autoGrantRequestCards=false', async () => {
    writeConfig({ autoGrantRequestCards: false });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    // Flip only restrict; the auto-card opt-out must survive the read-modify-write.
    await store.updateBotGrantPrefs('app_default', { restrictGrantCommands: true });

    const disk = readConfig();
    expect(disk.restrictGrantCommands).toBe(true);
    expect(disk.autoGrantRequestCards).toBe(false);
  });

  it('getBotGrantPrefs catch-fallback returns autoGrantRequestCards=true for an unknown bot', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    // Unregistered bot → getBot throws → safe defaults (auto-card on).
    expect(store.getBotGrantPrefs('app_missing')).toEqual({
      restrictGrantCommands: false,
      autoGrantRequestCards: true,
      p2pOpen: false,
      grantRequestToOwnerDm: false,
      p2pDeniedReply: null,
      messageQuotaDefaultLimit: null,
      grantDefaultDurationMs: null,
      trustSameOwnerBots: true,
      grantDelegateBots: [],
      allowArbitraryMention: false,
      scheduleCreateByTalkers: false,
      workflowAutoApproveHumanGates: false,
      autoApprovePermissionRequests: false,
    });
  });

  it('defaults p2pOpen to false when unset', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    expect(store.getBotGrantPrefs('app_default').p2pOpen).toBe(false);
  });

  it('persists p2pOpen=true and syncs in-memory config (talk gate needs no restart)', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotGrantPrefs('app_default', { p2pOpen: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.prefs.p2pOpen).toBe(true);

    expect(readConfig().p2pOpen).toBe(true);
    // evaluateTalk 读的是内存 config：不同步这里，开关要等 daemon 重启才生效。
    expect(registry.getBot('app_default').config.p2pOpen).toBe(true);
  });

  it('removes the p2pOpen key when toggled off (keeps bots.json tidy)', async () => {
    writeConfig({ p2pOpen: true });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    // Sanity: the explicit opt-in is parsed before we flip it back off.
    expect(store.getBotGrantPrefs('app_default').p2pOpen).toBe(true);

    const r = await store.updateBotGrantPrefs('app_default', { p2pOpen: false });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.prefs.p2pOpen).toBe(false);

    expect(readConfig().p2pOpen).toBeUndefined();
    expect(registry.getBot('app_default').config.p2pOpen).toBeUndefined();
  });

  it('partial patch preserves an explicit p2pOpen=true', async () => {
    writeConfig({ p2pOpen: true });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    // Flip only restrict; the DM opt-in must survive the read-modify-write.
    await store.updateBotGrantPrefs('app_default', { restrictGrantCommands: true });

    const disk = readConfig();
    expect(disk.restrictGrantCommands).toBe(true);
    expect(disk.p2pOpen).toBe(true);
    expect(registry.getBot('app_default').config.p2pOpen).toBe(true);
  });

  it('defaults grantRequestToOwnerDm to false when unset', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    expect(store.getBotGrantPrefs('app_default').grantRequestToOwnerDm).toBe(false);
  });

  it('persists grantRequestToOwnerDm=true and syncs in-memory config', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotGrantPrefs('app_default', { grantRequestToOwnerDm: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.prefs.grantRequestToOwnerDm).toBe(true);

    expect(readConfig().grantRequestToOwnerDm).toBe(true);
    // 申请卡路由逐条读内存 config：不同步这里，开关要等 daemon 重启才生效。
    expect(registry.getBot('app_default').config.grantRequestToOwnerDm).toBe(true);
  });

  it('removes the grantRequestToOwnerDm key when toggled off (keeps bots.json tidy)', async () => {
    writeConfig({ grantRequestToOwnerDm: true });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(store.getBotGrantPrefs('app_default').grantRequestToOwnerDm).toBe(true);

    const r = await store.updateBotGrantPrefs('app_default', { grantRequestToOwnerDm: false });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.prefs.grantRequestToOwnerDm).toBe(false);

    expect(readConfig().grantRequestToOwnerDm).toBeUndefined();
    expect(registry.getBot('app_default').config.grantRequestToOwnerDm).toBeUndefined();
  });

  it('partial patch preserves an explicit grantRequestToOwnerDm=true', async () => {
    writeConfig({ grantRequestToOwnerDm: true });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    await store.updateBotGrantPrefs('app_default', { autoGrantRequestCards: false });

    const disk = readConfig();
    expect(disk.autoGrantRequestCards).toBe(false);
    expect(disk.grantRequestToOwnerDm).toBe(true);
    expect(registry.getBot('app_default').config.grantRequestToOwnerDm).toBe(true);
  });

  it('stores p2pDeniedReply trimmed, syncs memory, clears on blank and rejects over-long text', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(store.getBotGrantPrefs('app_default').p2pDeniedReply).toBeNull();

    expect(await store.updateBotGrantPrefs('app_default', { p2pDeniedReply: '  请到群里 @ 我  ' }))
      .toMatchObject({ ok: true, prefs: { p2pDeniedReply: '请到群里 @ 我' } });
    expect(readConfig().p2pDeniedReply).toBe('请到群里 @ 我');
    expect(registry.getBot('app_default').config.p2pDeniedReply).toBe('请到群里 @ 我');

    expect(await store.updateBotGrantPrefs('app_default', { p2pDeniedReply: 'x'.repeat(501) }))
      .toEqual({ ok: false, reason: 'bad_p2p_denied_reply' });
    expect(readConfig().p2pDeniedReply).toBe('请到群里 @ 我');

    await store.updateBotGrantPrefs('app_default', { p2pDeniedReply: ' ' });
    expect(readConfig()).not.toHaveProperty('p2pDeniedReply');
    expect(registry.getBot('app_default').config.p2pDeniedReply).toBeUndefined();
  });

  it('reads p2pDeniedReply from bots.json and ignores invalid values', async () => {
    for (const [raw, expected] of [['去群里找我', '去群里找我'], [true, null], ['  ', null], ['x'.repeat(501), null]] as const) {
      writeConfig({ p2pDeniedReply: raw });
      const { registry, store } = await freshModules();
      registry.loadBotConfigs().forEach(c => registry.registerBot(c));
      expect(store.getBotGrantPrefs('app_default').p2pDeniedReply).toBe(expected);
    }
  });

  it('defaults trustSameOwnerBots to true when unset (also for an unknown bot)', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    expect(store.getBotGrantPrefs('app_default').trustSameOwnerBots).toBe(true);
    expect(store.getBotGrantPrefs('app_unknown').trustSameOwnerBots).toBe(true);
  });

  it('parses an explicit trustSameOwnerBots=false from bots.json; true is the default and not kept', async () => {
    writeConfig({ trustSameOwnerBots: false });
    let { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(store.getBotGrantPrefs('app_default').trustSameOwnerBots).toBe(false);

    writeConfig({ trustSameOwnerBots: true });
    ({ registry, store } = await freshModules());
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(registry.getBot('app_default').config.trustSameOwnerBots).toBeUndefined();
    expect(store.getBotGrantPrefs('app_default').trustSameOwnerBots).toBe(true);
  });

  it('persists trustSameOwnerBots=false, syncs in-memory config, and drops the key when turned back on', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const off = await store.updateBotGrantPrefs('app_default', { trustSameOwnerBots: false });
    expect(off.ok && off.prefs.trustSameOwnerBots).toBe(false);
    expect(readConfig().trustSameOwnerBots).toBe(false);
    expect(registry.getBot('app_default').config.trustSameOwnerBots).toBe(false);

    // 其它字段的局部修改不能把显式关闭冲掉。
    await store.updateBotGrantPrefs('app_default', { restrictGrantCommands: true });
    expect(readConfig().trustSameOwnerBots).toBe(false);

    const on = await store.updateBotGrantPrefs('app_default', { trustSameOwnerBots: true });
    expect(on.ok && on.prefs.trustSameOwnerBots).toBe(true);
    expect(readConfig().trustSameOwnerBots).toBeUndefined();
    expect(registry.getBot('app_default').config.trustSameOwnerBots).toBeUndefined();
  });

  it('defaults grantDelegateBots to [] when unset (also for an unknown bot)', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    expect(store.getBotGrantPrefs('app_default').grantDelegateBots).toEqual([]);
    expect(store.getBotGrantPrefs('app_unknown').grantDelegateBots).toEqual([]);
  });

  it('persists grantDelegateBots normalized (trim, blank entries dropped, deduped) and syncs in-memory config', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotGrantPrefs('app_default', {
      grantDelegateBots: [' ou_platform_bot ', '', '   ', 'cli_platform', 'ou_platform_bot'],
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.prefs.grantDelegateBots).toEqual(['ou_platform_bot', 'cli_platform']);

    expect(readConfig().grantDelegateBots).toEqual(['ou_platform_bot', 'cli_platform']);
    // resolveGrantDelegator 读的是内存 config：不同步这里，名单要等 daemon 重启才生效。
    expect(registry.getBot('app_default').config.grantDelegateBots).toEqual(['ou_platform_bot', 'cli_platform']);
  });

  it('an empty grantDelegateBots save removes the key (empty list never persisted)', async () => {
    writeConfig({ grantDelegateBots: ['ou_platform_bot'] });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    // Sanity: the configured list is parsed before we clear it.
    expect(store.getBotGrantPrefs('app_default').grantDelegateBots).toEqual(['ou_platform_bot']);

    const r = await store.updateBotGrantPrefs('app_default', { grantDelegateBots: ['  ', ''] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.prefs.grantDelegateBots).toEqual([]);

    expect(readConfig().grantDelegateBots).toBeUndefined();
    expect(registry.getBot('app_default').config.grantDelegateBots).toBeUndefined();

    // 其它字段的局部修改不能把名单冲掉。
    await store.updateBotGrantPrefs('app_default', { grantDelegateBots: ['cli_platform'] });
    await store.updateBotGrantPrefs('app_default', { restrictGrantCommands: true });
    expect(readConfig().grantDelegateBots).toEqual(['cli_platform']);
  });

  it('null defaultLimit deletes messageQuota but preserves quotaState counters', async () => {
    writeConfig({
      messageQuota: { defaultLimit: 5 },
      quotaState: { 'chat:oc_1:ou_a': { limit: 5, used: 2 } },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    await store.updateBotGrantPrefs('app_default', { messageQuotaDefaultLimit: null });

    const disk = readConfig();
    expect(disk.messageQuota).toBeUndefined();
    // Turning the default limit off must NOT wipe existing per-grant counters.
    expect(disk.quotaState).toEqual({ 'chat:oc_1:ou_a': { limit: 5, used: 2 } });
    expect(registry.getBot('app_default').config.messageQuota).toBeUndefined();
  });

  it('rejects non-positive / non-integer quota without writing', async () => {
    writeConfig({ messageQuota: { defaultLimit: 7 } });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    for (const bad of [0, -3, 2.5, 1001]) {
      const r = await store.updateBotGrantPrefs('app_default', { messageQuotaDefaultLimit: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe('bad_quota');
    }
    // Original value untouched.
    expect(readConfig().messageQuota).toEqual({ defaultLimit: 7 });
  });

  it('resets grantDefaultDurationMs to the product default without changing existing grant expiry state', async () => {
    writeConfig({
      grantDefaultDurationMs: 8 * 60 * 60 * 1000,
      grantExpiryState: { 'chat:oc_1:ou_a': { expiresAt: 1_900_000_000_000 } },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotGrantPrefs('app_default', { grantDefaultDurationMs: null });

    expect(r.ok).toBe(true);
    if (r.ok) expect(r.prefs.grantDefaultDurationMs).toBeNull();
    expect(readConfig().grantDefaultDurationMs).toBeUndefined();
    expect(readConfig().grantExpiryState).toEqual({ 'chat:oc_1:ou_a': { expiresAt: 1_900_000_000_000 } });
    expect(registry.getBot('app_default').config.grantDefaultDurationMs).toBeUndefined();
  });

  it('rejects unsupported grant durations without writing', async () => {
    writeConfig({ grantDefaultDurationMs: 8 * 60 * 60 * 1000 });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    for (const bad of [0, -1, 2.5, 2 * 60 * 60 * 1000]) {
      const r = await store.updateBotGrantPrefs('app_default', { grantDefaultDurationMs: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe('bad_duration');
    }
    expect(readConfig().grantDefaultDurationMs).toBe(8 * 60 * 60 * 1000);
    expect(registry.getBot('app_default').config.grantDefaultDurationMs).toBe(8 * 60 * 60 * 1000);
  });

  it('partial patch leaves the untouched field intact', async () => {
    writeConfig({ messageQuota: { defaultLimit: 9 }, grantDefaultDurationMs: 24 * 60 * 60 * 1000 });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    // Only flip restrict; the quota must survive.
    await store.updateBotGrantPrefs('app_default', { restrictGrantCommands: true });

    const disk = readConfig();
    expect(disk.restrictGrantCommands).toBe(true);
    expect(disk.messageQuota).toEqual({ defaultLimit: 9 });
    expect(disk.grantDefaultDurationMs).toBe(24 * 60 * 60 * 1000);
  });

  it('persists autoApprovePermissionRequests sparsely and syncs in-memory config', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    expect(store.getBotGrantPrefs('app_default').autoApprovePermissionRequests).toBe(false);

    const on = await store.updateBotGrantPrefs('app_default', { autoApprovePermissionRequests: true });
    expect(on.ok).toBe(true);
    if (on.ok) expect(on.prefs.autoApprovePermissionRequests).toBe(true);
    expect(readConfig().autoApprovePermissionRequests).toBe(true);
    expect(registry.getBot('app_default').config.autoApprovePermissionRequests).toBe(true);

    const off = await store.updateBotGrantPrefs('app_default', { autoApprovePermissionRequests: false });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.prefs.autoApprovePermissionRequests).toBe(false);
    expect('autoApprovePermissionRequests' in readConfig()).toBe(false);
    expect(registry.getBot('app_default').config.autoApprovePermissionRequests).toBeUndefined();
  });

  it('returns bot_not_registered for an unknown bot', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.updateBotGrantPrefs('app_missing', { restrictGrantCommands: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('bot_not_registered');
  });
});
