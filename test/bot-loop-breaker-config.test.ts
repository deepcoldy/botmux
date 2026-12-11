import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { globalConfigPath, invalidateGlobalConfigCache, readGlobalConfig } from '../src/global-config.js';
import { applyConfigField, coerceConfigValue, findConfigField } from '../src/services/bot-config-store.js';
import { sparseOverridesFromRawBotConfig, botDefaultsPayload } from '../src/dashboard/bot-payload.js';
import { applySettingsWrite, defaultSettingsWriteApplierDeps } from '../src/dashboard/settings-write-applier.js';
import {
  buildBotLoopBreakerPatch,
  botLoopBreakerChoiceFromOverride,
  normalizeBotLoopBreakerConfig,
  resolveBotLoopBreaker,
  strictNormalizeBotLoopBreakerConfig,
} from '../src/core/bot-loop-breaker-config.js';

describe('bot↔bot loop breaker config — resolver, global applier, per-bot field, payload', () => {
  let home: string;
  let botsPath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-loop-cfg-'));
    botsPath = join(home, '.botmux', 'bots.json');
    vi.stubEnv('HOME', home);
    vi.stubEnv('BOTS_CONFIG', botsPath);
    mkdirSync(dirname(globalConfigPath()), { recursive: true });
    invalidateGlobalConfigCache();
    __testOnly_resetBotRegistry();
  });

  afterEach(() => {
    __testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  function seedBotsJson(entryOverrides: Record<string, unknown> = {}) {
    writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli_loop_bot', larkAppSecret: 'sec', cliId: 'codex', ...entryOverrides }], null, 2));
    for (const cfg of loadBotConfigs()) registerBot(cfg);
  }

  it('resolves default ON/100 and layers bot > global > env > default', () => {
    expect(resolveBotLoopBreaker({})).toEqual({ enabled: true, limit: 100 });
    expect(resolveBotLoopBreaker({ env: { BOTMUX_BOT_LOOP_LIMIT: '25' } })).toEqual({ enabled: true, limit: 25 });
    expect(resolveBotLoopBreaker({ global: { limit: 200 }, env: { BOTMUX_BOT_LOOP_LIMIT: '25' } })).toEqual({ enabled: true, limit: 200 });
    expect(resolveBotLoopBreaker({ global: { enabled: false }, bot: { limit: 9 } })).toEqual({ enabled: false, limit: 9 });
    // limit=0 is never "off"; enabled stays independent.
    expect(resolveBotLoopBreaker({ bot: { enabled: false, limit: 0 } })).toEqual({ enabled: false, limit: 100 });
  });

  it('lenient normalizer drops bad values; strict normalizer rejects them', () => {
    expect(normalizeBotLoopBreakerConfig({ enabled: 'yes', limit: 50 })).toEqual({ limit: 50 });
    expect(normalizeBotLoopBreakerConfig({ limit: 0 })).toBeUndefined();
    expect(strictNormalizeBotLoopBreakerConfig({ enabled: false, limit: 120 })).toEqual({ enabled: false, limit: 120 });
    expect(() => strictNormalizeBotLoopBreakerConfig({ enabled: 'yes' })).toThrow(/enabled/);
    expect(() => strictNormalizeBotLoopBreakerConfig({ limit: 10001 })).toThrow(/limit/);
    expect(strictNormalizeBotLoopBreakerConfig(null)).toBeUndefined();
  });

  it('validates and persists the global block through PUT /api/settings, with clear + partial merge', async () => {
    const deps = defaultSettingsWriteApplierDeps(() => ({}) as any);

    expect(await applySettingsWrite({ botLoopBreaker: { enabled: 'yes' } }, deps))
      .toEqual({ ok: false, error: 'invalid_botLoopBreaker_enabled' });
    expect(await applySettingsWrite({ botLoopBreaker: { limit: 0 } }, deps))
      .toEqual({ ok: false, error: 'invalid_botLoopBreaker_limit' });
    expect(await applySettingsWrite({ botLoopBreaker: { limit: 10001 } }, deps))
      .toEqual({ ok: false, error: 'invalid_botLoopBreaker_limit' });
    expect(await applySettingsWrite({ botLoopBreaker: 'nope' }, deps))
      .toEqual({ ok: false, error: 'invalid_botLoopBreaker' });

    const ok = await applySettingsWrite({ botLoopBreaker: { enabled: false, limit: 250 } }, deps);
    expect(ok.ok).toBe(true);
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().botLoopBreaker).toEqual({ enabled: false, limit: 250 });

    // Partial patch merges over the stored block.
    const partial = await applySettingsWrite({ botLoopBreaker: { limit: 80 } }, deps);
    expect(partial.ok).toBe(true);
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().botLoopBreaker).toEqual({ enabled: false, limit: 80 });

    // null clears the machine block.
    const cleared = await applySettingsWrite({ botLoopBreaker: null }, deps);
    expect(cleared.ok).toBe(true);
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().botLoopBreaker).toBeUndefined();
  });

  it('stores a per-bot override via CONFIG_FIELDS, rejects bad values, projects payload, and unsets', async () => {
    seedBotsJson();
    const spec = findConfigField('botLoopBreaker')!;
    expect(spec).toMatchObject({ kind: 'json', effect: 'immediate', clearable: true });

    const value = { enabled: true, limit: 42 };
    const coerced = coerceConfigValue(spec, JSON.stringify(value));
    expect(coerced).toEqual({ ok: true, value });
    if (!coerced.ok) throw new Error(coerced.reason);

    expect(await applyConfigField('cli_loop_bot', spec, coerced.value)).toMatchObject({ ok: true });
    expect(getBot('cli_loop_bot').config.botLoopBreaker).toEqual(value);
    expect(sparseOverridesFromRawBotConfig(getBot('cli_loop_bot').config as any).botLoopBreaker).toEqual(value);

    const bad = coerceConfigValue(spec, JSON.stringify({ limit: 99999 }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/^invalid_bot_loop_breaker: /);

    expect(await applyConfigField('cli_loop_bot', spec, null)).toMatchObject({ ok: true });
    expect(getBot('cli_loop_bot').config.botLoopBreaker).toBeUndefined();
  });

  it('builds partial per-bot patches: inherit/empty omit fields; both inherit clears', () => {
    expect(botLoopBreakerChoiceFromOverride(undefined)).toBe('inherit');
    expect(botLoopBreakerChoiceFromOverride(true)).toBe('on');
    expect(botLoopBreakerChoiceFromOverride(false)).toBe('off');

    // 全继承 → null（清除整个覆盖），不会把硬编码的 100/true 写进去。
    expect(buildBotLoopBreakerPatch('inherit', '')).toBeNull();
    expect(buildBotLoopBreakerPatch('inherit', '   ')).toBeNull();
    // 只强制关闭（上限留空=继承）→ 仅 enabled。
    expect(buildBotLoopBreakerPatch('off', '')).toEqual({ enabled: false });
    // 只设上限（enabled 继承）→ 仅 limit。
    expect(buildBotLoopBreakerPatch('inherit', '250')).toEqual({ limit: 250 });
    // 两者都显式。
    expect(buildBotLoopBreakerPatch('on', '80')).toEqual({ enabled: true, limit: 80 });
    // 非法上限被忽略，不污染块。
    expect(buildBotLoopBreakerPatch('on', '0')).toEqual({ enabled: true });
    expect(buildBotLoopBreakerPatch('on', '10001')).toEqual({ enabled: true });
  });

  it('projects the resolved global default onto each bot row for the inherit display', () => {
    writeFileSync(join(home, '.botmux', 'config.json'), JSON.stringify({ botLoopBreaker: { enabled: false, limit: 250 } }));
    invalidateGlobalConfigCache();
    const row = botDefaultsPayload({ larkAppId: 'cli_loop_bot' } as any, {} as any);
    expect(row.botLoopBreakerDefault).toEqual({ enabled: false, limit: 250 });
    // 无 override 时稀疏投影为 null（跟随全局）。
    expect(sparseOverridesFromRawBotConfig({}).botLoopBreaker).toBeNull();
    expect(sparseOverridesFromRawBotConfig({ botLoopBreaker: { limit: 9 } }).botLoopBreaker).toEqual({ limit: 9 });
  });
});
