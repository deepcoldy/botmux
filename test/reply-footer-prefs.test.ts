/**
 * Unit tests for reply-footer preferences:
 * 仅持久化与各项默认值不同的偏好。
 *
 * Run: bunx vitest run test/reply-footer-prefs.test.ts
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

import { replyFooterPresentation } from '../src/services/reply-card-render.js';
import * as registry from '../src/bot-registry.js';
import * as botConfigStore from '../src/services/bot-config-store.js';
import * as store from '../src/services/card-prefs-store.js';
import * as pinStreamingCardChange from '../src/services/pin-streaming-card-change.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { buildReplyCardFooter, cardUsageRuntimeSegment, type CardUsageSnapshot } from '../src/im/lark/md-card.js';
import { REPLY_FOOTER_KEYS } from '../src/services/reply-footer.js';

async function freshModules() {
  registry.__testOnly_resetBotRegistry();
  return { registry, botConfigStore, store, pinStreamingCardChange };
}

describe('reply footer preference persistence', () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    registry.__testOnly_resetBotRegistry();
    dir = mkdtempSync(join(tmpdir(), 'botmux-cardprefs-replyfooter-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
  });

  afterEach(() => {
    registry.__testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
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

  it('keeps compact layout opt-in through hot updates and registry reloads', async () => {
    writeConfig({ showReplyTiming: true });
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const read = () => store.getBotCardPrefs('app_default');
    expect(read().replyFooterCompact).toBe(false);
    await store.updateBotCardPrefs('app_default', { replyFooterCompact: true });
    expect(read().replyFooterCompact).toBe(true);
    expect(readConfig().replyFooterCompact).toBe(true);
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(registry.resolveReplyFooterPreferences('app_default').replyFooterCompact).toBe(true);
    await store.updateBotCardPrefs('app_default', { replyFooterCompact: false });
    expect(readConfig()).not.toHaveProperty('replyFooterCompact');
    expect(read()).toMatchObject({ replyFooterCompact: false, showReplyTiming: true });
  });

  it('exposes every footer toggle through /botconfig with on/off coercion', () => {
    // 跨入口一致性：页脚策略里的每个开关都必须登记进 CONFIG_FIELDS，
    // 否则 Dashboard 能改的项在 /botconfig set 会被当成未知字段拒绝。
    for (const key of REPLY_FOOTER_KEYS) {
      const spec = botConfigStore.findConfigField(key);
      expect(spec, `${key} is missing from CONFIG_FIELDS`).toBeDefined();
      expect(spec!.kind).toBe('boolean');
      expect(botConfigStore.coerceConfigValue(spec!, 'on')).toEqual({ ok: true, value: true });
      expect(botConfigStore.coerceConfigValue(spec!, 'off')).toEqual({ ok: true, value: false });
    }
  });

  it('shares the source preference between Dashboard, slash config, registry reloads and traditional streaming cards', async () => {
    writeConfig();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const usage: CardUsageSnapshot = { context: null, tokens: null, model: 'gpt-6.1-sol', reasoningEffort: 'high', reasoningEffortSource: 'selected' };
    const render = () => buildStreamingCard('s', 'r', 'https://example.com', 'TITLE', '', 'working', 'codex', 'hidden',
      undefined, undefined, false, false, 'zh', undefined, undefined, false, usage,
      undefined, undefined, undefined, undefined, [], false, undefined, false, undefined, true, undefined, undefined,
      registry.resolveReplyFooterPreferences('app_default'));
    expect(render()).toContain(cardUsageRuntimeSegment(usage, 'zh'));
    await store.updateBotCardPrefs('app_default', { replyFooterEffortSource: false });
    expect(readConfig().replyFooterEffortSource).toBe(false);
    expect(store.getBotCardPrefs('app_default').replyFooterEffortSource).toBe(false);
    expect(render()).toContain(cardUsageRuntimeSegment(usage, 'zh', { showEffortSource: false }));
    expect(render()).not.toContain(cardUsageRuntimeSegment(usage, 'zh'));
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(render()).not.toContain(cardUsageRuntimeSegment(usage, 'zh'));
    await store.updateBotCardPrefs('app_default', { replyFooterEnabled: false, replyFooterModel: false });
    await store.updateBotCardPrefs('app_default', { replyFooterEnabled: true, replyFooterModel: true });
    expect(readConfig().replyFooterEffortSource).toBe(false);
    const spec = botConfigStore.findConfigField('replyFooterEffortSource')!;
    await botConfigStore.applyConfigField('app_default', spec, true);
    expect(readConfig()).not.toHaveProperty('replyFooterEffortSource');
    expect(render()).toContain(cardUsageRuntimeSegment(usage, 'zh'));
    await botConfigStore.applyConfigField('app_default', spec, false);
    expect(render()).not.toContain(cardUsageRuntimeSegment(usage, 'zh'));
    expect(usage.reasoningEffortSource).toBe('selected');
  });

  it('preserves footer blocks and signature through master off, edits, and on', async () => {
    writeConfig({ brandLabel: 'KEEP THIS SIGNATURE', replyFooterModel: false, usageDisplay: 'footer' });
    const { registry, store, botConfigStore } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(registry.resolveReplyFooterPreferences('app_default').replyFooterModel).toBe(false);
    await store.updateBotCardPrefs('app_default', { replyFooterEnabled: false });
    await store.updateBotCardPrefs('app_default', { replyFooterUsage: false, showReplyTiming: true });
    expect(readConfig()).toMatchObject({ replyFooterEnabled: false, replyFooterModel: false, replyFooterUsage: false, brandLabel: 'KEEP THIS SIGNATURE', usageDisplay: 'footer', showReplyTiming: true });
    await store.updateBotCardPrefs('app_default', { replyFooterEnabled: true });
    expect(registry.resolveReplyFooterPreferences('app_default')).toMatchObject({ replyFooterModel: false, replyFooterUsage: false });
    expect(readConfig().replyFooterEnabled).toBeUndefined();
    expect(store.getBotCardPrefs('app_default').showReplyTiming).toBe(true);
    expect(store.getBotCardPrefs('app_default').replyFooterModel).toBe(false);
    const spec = botConfigStore.findConfigField('replyFooterEnabled')!;
    expect(spec.defaultOn).toBe(true);
    await botConfigStore.applyConfigField('app_default', spec, false);
    expect(readConfig().replyFooterEnabled).toBe(false);
    await botConfigStore.applyConfigField('app_default', spec, true);
    expect(readConfig().replyFooterModel).toBe(false);
  });

  it('persists only opted-in session IDs and restores them after the master is re-enabled', async () => {
    writeConfig({ replyFooterSession: 'true' });
    const reload = () => {
      registry.__testOnly_resetBotRegistry();
      registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    };
    const render = () => buildReplyCardFooter({
      brand: '',
      presentation: replyFooterPresentation(registry.resolveReplyFooterPreferences('app_default'), 'a1b2c3d4-5678'),
    });
    reload();
    expect(store.getBotCardPrefs('app_default').replyFooterSession).toBe(false);
    expect(render()).toBeNull();
    await store.updateBotCardPrefs('app_default', { replyFooterSession: true });
    expect(readConfig().replyFooterSession).toBe(true);
    expect(render()?.content).toContain('sid: a1b2c3d4');
    await store.updateBotCardPrefs('app_default', { replyFooterEnabled: false });
    reload();
    expect(store.getBotCardPrefs('app_default').replyFooterSession).toBe(true);
    expect(render()).toBeNull();
    await store.updateBotCardPrefs('app_default', { replyFooterEnabled: true });
    expect(render()?.content).toContain('sid: a1b2c3d4');
    const spec = botConfigStore.findConfigField('replyFooterSession')!;
    await botConfigStore.applyConfigField('app_default', spec, botConfigStore.parseBooleanValue('off'));
    expect(readConfig()).not.toHaveProperty('replyFooterSession');
    expect(render()).toBeNull();
    await botConfigStore.applyConfigField('app_default', spec, botConfigStore.parseBooleanValue('on'));
    expect(readConfig().replyFooterSession).toBe(true);
    expect(render()?.content).toContain('sid: a1b2c3d4');
    const reset = await store.updateBotCardPrefs('app_default', { replyFooterSession: false });
    expect(reset).toMatchObject({ ok: true, prefs: { replyFooterSession: false, replyFooterEnabled: true } });
    expect(readConfig()).not.toHaveProperty('replyFooterSession');
    expect(render()).toBeNull();
  });

  it('shares the console link preference between Dashboard, slash config, registry reloads, and reply footers', async () => {
    writeConfig({ brandLabel: 'MY BOT' });
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const consoleUrl = 'https://m-example.botmux.example/';
    const render = () => buildReplyCardFooter({
      brand: 'MY BOT',
      locale: 'zh',
      presentation: { footerPreferences: registry.resolveReplyFooterPreferences('app_default'), consoleUrl },
    })?.content ?? '';
    expect(render()).toContain('MY BOT');
    expect(render()).toContain(`](${consoleUrl})`);
    await store.updateBotCardPrefs('app_default', { replyFooterConsole: false });
    expect(readConfig().replyFooterConsole).toBe(false);
    expect(store.getBotCardPrefs('app_default').replyFooterConsole).toBe(false);
    expect(render()).toContain('MY BOT');
    expect(render()).not.toContain(consoleUrl);
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(render()).toContain('MY BOT');
    expect(render()).not.toContain(consoleUrl);
    await store.updateBotCardPrefs('app_default', { replyFooterEnabled: false, replyFooterBrand: false });
    await store.updateBotCardPrefs('app_default', { replyFooterEnabled: true, replyFooterBrand: true });
    expect(readConfig().replyFooterConsole).toBe(false);
    const spec = botConfigStore.findConfigField('replyFooterConsole')!;
    await botConfigStore.applyConfigField('app_default', spec, true);
    expect(readConfig()).not.toHaveProperty('replyFooterConsole');
    expect(render()).toContain(`](${consoleUrl})`);
    await botConfigStore.applyConfigField('app_default', spec, false);
    expect(render()).not.toContain(consoleUrl);
  });

  it('persists replyFooterTokens and replyFooterTemplate sparsely across Dashboard, /botconfig, registry reloads and env', async () => {
    writeConfig({ brandLabel: 'MY BOT' });
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(store.getBotCardPrefs('app_default').replyFooterTokens).toBe(false);
    expect(store.getBotCardPrefs('app_default').replyFooterTemplate).toBeUndefined();

    const tpl = '{model} · {cost} · {tokensRaw} (缓存 {cacheHitPct}) · {waiting} · {duration} · {extra}';
    await store.updateBotCardPrefs('app_default', {
      replyFooterTokens: true,
      replyFooterTemplate: tpl,
    });
    expect(readConfig().replyFooterTokens).toBe(true);
    expect(readConfig().replyFooterTemplate).toBe(tpl);
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(registry.resolveReplyFooterPreferences('app_default')).toEqual({
      replyFooterTokens: true,
      replyFooterTemplate: tpl,
    });

    const tplSpec = botConfigStore.findConfigField('replyFooterTemplate')!;
    expect(tplSpec.kind).toBe('string');
    expect(botConfigStore.coerceConfigValue(tplSpec, 'x'.repeat(300))).toEqual({ ok: false, reason: 'invalid_reply_footer_template' });
    expect(botConfigStore.coerceConfigValue(tplSpec, '{model} | {cost}')).toEqual({
      ok: true,
      value: '{model} | {cost}',
    });
    await botConfigStore.applyConfigField('app_default', tplSpec, null);
    expect(readConfig()).not.toHaveProperty('replyFooterTemplate');
    expect(registry.resolveReplyFooterPreferences('app_default').replyFooterTemplate).toBeUndefined();

    await store.updateBotCardPrefs('app_default', { replyFooterTokens: false });
    expect(readConfig()).not.toHaveProperty('replyFooterTokens');
  });

  it('persists replyFooterCost sparsely: non-default preferences kept, default-off deleted', async () => {
    writeConfig({});
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const detailedCny = { enabled: true, mode: 'detailed', currency: 'cny', showSessionTotal: true };
    await store.updateBotCardPrefs('app_default', { replyFooterCost: detailedCny });
    expect(readConfig().replyFooterCost).toEqual(detailedCny);
    expect(store.getBotCardPrefs('app_default').replyFooterCost).toEqual(detailedCny);

    // 关闭但保留非默认展示偏好：仍落盘，下次开启无需重填。
    await store.updateBotCardPrefs('app_default', {
      replyFooterCost: { enabled: false, mode: 'detailed', currency: 'usd', showSessionTotal: false },
    });
    expect(readConfig().replyFooterCost).toMatchObject({ enabled: false, mode: 'detailed' });

    // 回到全默认（默认关 + compact + USD + 无累计）：删键保持稀疏。
    await store.updateBotCardPrefs('app_default', { replyFooterCost: { enabled: false } });
    expect(readConfig()).not.toHaveProperty('replyFooterCost');
    expect(store.getBotCardPrefs('app_default').replyFooterCost).toBeUndefined();
  });

  it('uses own-bot env only when config is unavailable and ignores other bot identities', async () => {
    const { registry } = await freshModules();
    process.env.BOTMUX_LARK_APP_ID = 'own-app';
    writeFileSync(configPath, '{invalid');
    process.env.BOTMUX_REPLY_FOOTER = JSON.stringify({ replyFooterSession: true, replyFooterTokens: true, replyFooterTemplate: '{model} · {cost}', replyFooterEnabled: false, replyFooterConsole: false, replyFooterModel: false, replyFooterEffortSource: false, unexpected: false });
    try {
      expect(registry.resolveReplyFooterPreferences('own-app')).toEqual({ replyFooterSession: true, replyFooterTokens: true, replyFooterTemplate: '{model} · {cost}', replyFooterEnabled: false, replyFooterConsole: false, replyFooterModel: false, replyFooterEffortSource: false });
      expect(registry.resolveReplyFooterPreferences('other-app')).toEqual({});
      process.env.BOTMUX_REPLY_FOOTER = '{invalid';
      expect(registry.resolveReplyFooterPreferences('own-app')).toEqual({});
    } finally {
      delete process.env.BOTMUX_LARK_APP_ID;
      delete process.env.BOTMUX_REPLY_FOOTER;
    }
  });
});
