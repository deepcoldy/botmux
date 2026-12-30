import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({
  active: false,
  beforeCommit: null as Promise<void> | null,
  entered: null as Promise<void> | null,
  release: () => {},
  enteredResolve: () => {},
}));

vi.mock('../src/services/config-store.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/config-store.js')>();
  return {
    ...actual,
    rmwBotEntry: async (appId: string, mutate: any, options: any = {}) => actual.rmwBotEntry(appId, mutate, {
      ...options,
      beforeCommit: async () => {
        await options.beforeCommit?.();
        if (gate.active) {
          gate.enteredResolve();
          await gate.beforeCommit;
        }
      },
    }),
  };
});

import { updateBotGuestToolPolicy } from '../src/services/sandbox-store.js';
import { applySettingsWrite } from '../src/dashboard/settings-write-applier.js';
import { defaultSettingsWriteApplierDeps } from '../src/dashboard/settings-write-applier.js';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { readGlobalConfig } from '../src/global-config.js';

const APP_ID = 'cli_crossfile';

describe('cross-file guest policy confirmation', () => {
  let dir: string;
  let previousBots: string | undefined;
  let previousGlobal: string | undefined;
  let previousData: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-guest-cross-file-'));
    previousBots = process.env.BOTS_CONFIG;
    previousGlobal = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    previousData = process.env.SESSION_DATA_DIR;
    process.env.BOTS_CONFIG = join(dir, 'bots.json');
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dir, 'config.json');
    process.env.SESSION_DATA_DIR = dir;
    writeFileSync(process.env.BOTS_CONFIG, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'fixture', cliId: 'claude-code', model: 'fixture',
    }]));
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({
      personalSubstitute: {
        enabled: false, targetBotAppId: APP_ID, targets: [{ openId: 'ou_owner' }], enableDm: false, readOnlyTools: true,
      },
    }));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    gate.active = true;
    gate.beforeCommit = new Promise<void>(resolve => { gate.release = resolve; });
    gate.entered = new Promise<void>(resolve => { gate.enteredResolve = resolve; });
  });

  afterEach(() => {
    gate.active = false;
    gate.release();
    if (previousBots === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = previousBots;
    if (previousGlobal === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousGlobal;
    if (previousData === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = previousData;
    __testOnly_resetBotRegistry();
    rmSync(dir, { recursive: true, force: true });
  });

  function settingsDeps() {
    const deps = defaultSettingsWriteApplierDeps(() => ({}) as any);
    deps.validatePersonalSubstituteTarget = async () => ({ ok: true as const });
    return deps;
  }

  it('rejects the Bot commit when settings enables unrestricted access first', async () => {
    const pending = updateBotGuestToolPolicy(APP_ID, 'off');
    await gate.entered;

    const settings = await applySettingsWrite({ personalSubstitute: { enabled: true } }, settingsDeps());
    expect(settings.ok).toBe(true);
    gate.release();
    await expect(pending).resolves.toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });

    const bots = JSON.parse(readFileSync(process.env.BOTS_CONFIG!, 'utf8'));
    expect(bots[0].guestToolPolicy).toBeUndefined();
    expect(readGlobalConfig({ fresh: true }).personalSubstitute).toMatchObject({ enabled: true, readOnlyTools: true });
  });

  it('rejects settings when the explicit off Bot committed first', async () => {
    gate.active = false;
    await expect(updateBotGuestToolPolicy(APP_ID, 'off')).resolves.toMatchObject({ ok: true });
    const settings = await applySettingsWrite({ personalSubstitute: { enabled: true } }, settingsDeps());
    expect(settings).toMatchObject({ ok: false, error: 'personalSubstitute_confirm_access_expansion' });
    expect(readGlobalConfig({ fresh: true }).personalSubstitute?.enabled).toBe(false);
    expect(JSON.parse(readFileSync(process.env.BOTS_CONFIG!, 'utf8'))[0].guestToolPolicy).toBe('off');
  });

  it('normalizes a legacy tiered block to readonly and strips the retired key on the next save', async () => {
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({
      personalSubstitute: {
        enabled: true, targetBotAppId: APP_ID, targets: [{ openId: 'ou_owner' }],
        readOnlyTools: false, enableDm: true, tieredAccessEnabled: true,
      },
    }));
    const normalized = readGlobalConfig({ fresh: true, strict: true }).personalSubstitute;
    expect(normalized).toMatchObject({ enabled: true, readOnlyTools: true });
    expect(normalized).not.toHaveProperty('tieredAccessEnabled');

    expect((await applySettingsWrite({
      personalSubstitute: { customPrompt: 'status' },
    }, settingsDeps())).ok).toBe(true);
    const persisted = JSON.parse(readFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, 'utf8')).personalSubstitute;
    expect(persisted).toMatchObject({ readOnlyTools: true, legacyUniqueOwnerRequired: true, customPrompt: 'status' });
    expect(persisted).not.toHaveProperty('tieredAccessEnabled');
    expect(readGlobalConfig({ fresh: true, strict: true }).personalSubstitute)
      .toMatchObject({ readOnlyTools: true, legacyUniqueOwnerRequired: true });
  });
});
