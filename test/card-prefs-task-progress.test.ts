import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import {
  globalConfigPath,
  invalidateGlobalConfigCache,
  mergeDashboardConfig,
  readGlobalConfig,
} from '../src/global-config.js';
import { applyConfigField, findConfigField, getConfigSnapshot } from '../src/services/bot-config-store.js';
import { getBotCardPrefs, updateBotCardPrefs } from '../src/services/card-prefs-store.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { applySettingsWrite, defaultSettingsWriteApplierDeps } from '../src/dashboard/settings-write-applier.js';
import { isBotTaskProgressEnabled, resolveBotTaskProgressConfig } from '../src/core/task-progress-display.js';

describe('taskProgressInCard & taskProgressMinSteps — global + per-bot tri-state persistence', () => {
  let home: string;
  let botsPath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-task-progress-cfg-'));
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
    writeFileSync(
      botsPath,
      JSON.stringify([
        {
          larkAppId: 'cli_tp_bot',
          larkAppSecret: 'sec_tp',
          cliId: 'codex',
          ...entryOverrides,
        },
      ], null, 2),
    );
    for (const cfg of loadBotConfigs()) registerBot(cfg);
  }

  it('defaults to global OFF and minSteps=3, validates PUT /api/settings bounds, and round-trips global config', async () => {
    expect(readGlobalConfig().dashboard?.taskProgressInCard).toBeUndefined();
    expect(readGlobalConfig().dashboard?.taskProgressMinSteps).toBeUndefined();

    seedBotsJson();
    expect(isBotTaskProgressEnabled('cli_tp_bot')).toBe(false);
    expect(resolveBotTaskProgressConfig('cli_tp_bot')).toEqual({ enabled: false, minSteps: 3 });

    const deps = defaultSettingsWriteApplierDeps(() => ({
      taskProgressInCard: readGlobalConfig().dashboard?.taskProgressInCard === true,
      taskProgressMinSteps: readGlobalConfig().dashboard?.taskProgressMinSteps ?? 3,
    } as any));

    const badBool = await applySettingsWrite({ taskProgressInCard: 'yes' }, deps);
    expect(badBool).toEqual({ ok: false, error: 'invalid_taskProgressInCard' });

    const badStepsLow = await applySettingsWrite({ taskProgressMinSteps: 1 }, deps);
    expect(badStepsLow).toEqual({ ok: false, error: 'invalid_taskProgressMinSteps' });

    const badStepsHigh = await applySettingsWrite({ taskProgressMinSteps: 11 }, deps);
    expect(badStepsHigh).toEqual({ ok: false, error: 'invalid_taskProgressMinSteps' });

    const okRes = await applySettingsWrite({ taskProgressInCard: true, taskProgressMinSteps: 5 }, deps);
    expect(okRes.ok).toBe(true);
    invalidateGlobalConfigCache();
    expect(readGlobalConfig().dashboard?.taskProgressInCard).toBe(true);
    expect(readGlobalConfig().dashboard?.taskProgressMinSteps).toBe(5);

    // Unconfigured bot inherits global ON and minSteps=5 immediately
    expect(isBotTaskProgressEnabled('cli_tp_bot')).toBe(true);
    expect(resolveBotTaskProgressConfig('cli_tp_bot')).toEqual({ enabled: true, minSteps: 5 });
  });

  it('persists tri-state per-bot override (true / false / null=inherit) via card-prefs-store without losing false when global is ON', async () => {
    seedBotsJson();
    mergeDashboardConfig({ taskProgressInCard: true, taskProgressMinSteps: 4 });

    // Initial: null (inherit global)
    expect(getBotCardPrefs('cli_tp_bot').taskProgressInCard).toBeNull();
    expect(getBotCardPrefs('cli_tp_bot').taskProgressMinSteps).toBeNull();
    expect(resolveBotTaskProgressConfig('cli_tp_bot')).toEqual({ enabled: true, minSteps: 4 });

    // Explicitly turn OFF for this bot while global is ON -> must persist `false` in bots.json!
    const offRes = await updateBotCardPrefs('cli_tp_bot', { taskProgressInCard: false, taskProgressMinSteps: 6 });
    expect(offRes).toMatchObject({
      ok: true,
      prefs: { taskProgressInCard: false, taskProgressMinSteps: 6 },
    });
    const rawAfterOff = JSON.parse(readFileSync(botsPath, 'utf-8'));
    expect(rawAfterOff[0].taskProgressInCard).toBe(false);
    expect(rawAfterOff[0].taskProgressMinSteps).toBe(6);
    expect(resolveBotTaskProgressConfig('cli_tp_bot')).toEqual({ enabled: false, minSteps: 6 });

    // Reload bots.json from disk and ensure `false` survives loadBots()
    __testOnly_resetBotRegistry();
    for (const cfg of loadBotConfigs()) registerBot(cfg);
    expect(getBot('cli_tp_bot').config.taskProgressInCard).toBe(false);
    expect(getBot('cli_tp_bot').config.taskProgressMinSteps).toBe(6);

    // Reset back to inherit global (`null`) -> deletes keys from bots.json
    const resetRes = await updateBotCardPrefs('cli_tp_bot', { taskProgressInCard: null, taskProgressMinSteps: null });
    expect(resetRes).toMatchObject({
      ok: true,
      prefs: { taskProgressInCard: null, taskProgressMinSteps: null },
    });
    const rawAfterReset = JSON.parse(readFileSync(botsPath, 'utf-8'));
    expect('taskProgressInCard' in rawAfterReset[0]).toBe(false);
    expect('taskProgressMinSteps' in rawAfterReset[0]).toBe(false);
    expect(resolveBotTaskProgressConfig('cli_tp_bot')).toEqual({ enabled: true, minSteps: 4 });
  });

  it('supports /botconfig set & unset for taskProgressInCard and taskProgressMinSteps', async () => {
    seedBotsJson();
    const specInCard = findConfigField('taskProgressInCard')!;
    const specMinSteps = findConfigField('taskProgressMinSteps')!;
    expect(specInCard).toBeDefined();
    expect(specMinSteps).toBeDefined();

    expect(await applyConfigField('cli_tp_bot', specInCard, false)).toMatchObject({ ok: true, newText: 'off' });
    expect(getBot('cli_tp_bot').config.taskProgressInCard).toBe(false);

    expect(await applyConfigField('cli_tp_bot', specMinSteps, 5)).toMatchObject({ ok: true, newText: '5' });
    expect(getBot('cli_tp_bot').config.taskProgressMinSteps).toBe(5);

    const snap = getConfigSnapshot('cli_tp_bot');
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.rows.find(r => r.key === 'taskProgressInCard')?.value).toBe('off');
      expect(snap.rows.find(r => r.key === 'taskProgressMinSteps')?.value).toBe('5');
    }

    // Clear back to inherit
    expect(await applyConfigField('cli_tp_bot', specInCard, null)).toMatchObject({ ok: true, newText: 'inherit' });
    expect(await applyConfigField('cli_tp_bot', specMinSteps, null)).toMatchObject({ ok: true });
    expect(getBot('cli_tp_bot').config.taskProgressInCard).toBeUndefined();
    expect(getBot('cli_tp_bot').config.taskProgressMinSteps).toBeUndefined();
    const snapAfter = getConfigSnapshot('cli_tp_bot');
    expect(snapAfter.ok && snapAfter.rows.find(r => r.key === 'taskProgressInCard')?.value).toBe('inherit');
  });

  it('exposes tri-state overrides and global defaults in botDefaultsPayload and sparseOverridesFromRawBotConfig', () => {
    mergeDashboardConfig({ taskProgressInCard: true, taskProgressMinSteps: 5 });

    const inherited = botDefaultsPayload({ larkAppId: 'cli_tp_bot' }, {});
    expect(inherited.taskProgressInCard).toBeNull();
    expect(inherited.taskProgressInCardDefault).toBe(true);
    expect(inherited.taskProgressMinSteps).toBeNull();
    expect(inherited.taskProgressMinStepsDefault).toBe(5);

    const offlineRaw = { taskProgressInCard: false, taskProgressMinSteps: 4 };
    const sparse = sparseOverridesFromRawBotConfig(offlineRaw);
    expect(sparse.taskProgressInCard).toBe(false);
    expect(sparse.taskProgressMinSteps).toBe(4);

    const offlineRow = botDefaultsPayload({ larkAppId: 'cli_tp_bot' }, sparse);
    expect(offlineRow.taskProgressInCard).toBe(false);
    expect(offlineRow.taskProgressMinSteps).toBe(4);
  });
});
