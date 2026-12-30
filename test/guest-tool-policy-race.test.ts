import './helpers/require-fenced-data-dir.js';
import { expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const gate = vi.hoisted(() => ({ wait: undefined as undefined | (() => void), armed: true }));
vi.mock('../src/services/config-store.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/config-store.js')>();
  return {
    ...actual,
    rmwBotEntry: (appId: string, mutate: any, options: any) => actual.rmwBotEntry(appId, async (entry: any, raw: any[]) => {
      const result = await mutate(entry, raw);
      if (appId === 'cli_race' && gate.armed) {
        gate.armed = false;
        await new Promise<void>(resolve => { gate.wait = resolve; });
      }
      return result;
    }, options),
  };
});

it('revalidates a Bot policy write against an AI Twin enabled before its atomic rename', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guest-policy-race-'));
  const botsPath = join(dir, 'bots.json');
  process.env.BOTS_CONFIG = botsPath;
  process.env.SESSION_DATA_DIR = dir;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dir, 'global.json');
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ personalSubstitute: { enabled: false } }));
  writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli_race', larkAppSecret: 'secret', cliId: 'claude-code', model: 'fixture' }]));
  const registry = await import('../src/bot-registry.js');
  registry.loadBotConfigs().forEach(entry => registry.registerBot(entry));
  const store = await import('../src/services/sandbox-store.js');
  const { applySettingsWrite } = await import('../src/dashboard/settings-write-applier.js');
  const { resolveGuestToolPolicy } = await import('../src/core/guest-tool-policy.js');
  const globalState: Record<string, any> = { personalSubstitute: { enabled: false } };
  const deps: any = {
    readGlobalConfig: () => globalState,
    updateGlobalConfigBlock: (_key: string, update: (current: unknown) => unknown) => {
      const next = update(globalState.personalSubstitute);
      globalState.personalSubstitute = next;
      writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(globalState));
      return next;
    },
    resolveGuestToolPolicy: (appId: string, personal: any) => {
      const bot = registry.getBot(appId).config;
      return resolveGuestToolPolicy(bot, personal).mode;
    },
    validatePersonalSubstituteTarget: async () => ({ ok: true }),
    resolveDashboardSettings: () => ({}),
  };

  const botWrite = store.updateBotGuestToolPolicy('cli_race', 'off');
  await vi.waitFor(() => { if (gate.armed) throw new Error('Bot write did not reach pre-commit gate'); });
  const settingsResult = await applySettingsWrite({ personalSubstitute: {
    enabled: true, targetBotAppId: 'cli_race', targets: [{ openId: 'ou_owner' }], readOnlyTools: true,
    // Enabling all-human DMs is an explicit audience expansion. Supply its
    // required consent so this test reaches the Bot-write revalidation race.
    confirmAccessExpansion: true,
  } }, deps);
  gate.wait!();
  const botResult = await botWrite;

  expect(settingsResult).toMatchObject({ ok: true });
  expect(botResult).toEqual({ ok: false, reason: 'guest_tool_policy_confirm_access_expansion' });
  expect(JSON.parse(readFileSync(botsPath, 'utf8'))[0].guestToolPolicy).toBeUndefined();
  expect(registry.getBot('cli_race').config.guestToolPolicy).toBeUndefined();
  expect(JSON.parse(readFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, 'utf8')).personalSubstitute.enabled).toBe(true);
});
