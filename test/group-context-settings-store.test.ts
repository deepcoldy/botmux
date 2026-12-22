import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GROUP_CONTEXT_SETTINGS_FILE_ENV,
  getGroupContextSettings,
  groupContextReadPolicy,
  installGroupContextSettingsReadSnapshot,
  listAttributedGroupContextChatIds,
  setGroupContextSettings,
} from '../src/services/group-context-settings-store.js';
import { createDurableConfigCoordinator } from '../src/services/durable-config-coordinator.js';
import { setDurableConfigCoordinator } from '../src/services/durable-config-mutation.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { logger } from '../src/utils/logger.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

const roots: string[] = [];

afterEach(() => {
  setDurableConfigCoordinator(undefined);
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dataDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'botmux-group-context-settings-'));
  roots.push(root);
  return root;
}

describe('group context settings store', () => {
  it('applies the upgrade to shared snapshots without mutating the registry', async () => {
    const dir = dataDir();
    const legacy = { enabled: true, maxContextChars: 24000, retentionDays: 30, maxMessages: 10000 };
    const configs = {
      oc_legacy: legacy,
      oc_history: { ...legacy, mode: 'history' as const },
      oc_progress: { ...legacy, mode: 'progress' as const },
      oc_off: { ...legacy, enabled: false },
    };
    const before = JSON.stringify(configs);
    const dispose = installGroupContextSettingsReadSnapshot({
      path: join(dir, 'group-context-settings.json'), read: () => ({ schemaVersion: 1, configs }),
    });
    try {
      for (const chatId of ['oc_legacy', 'oc_history']) {
        expect(getGroupContextSettings('app', chatId, dir)).toMatchObject({ mode: 'progress' });
        expect(groupContextReadPolicy(chatId, dir)).toBe('on-demand');
      }
      expect(groupContextReadPolicy('oc_progress', dir)).toBe('strict');
      expect(getGroupContextSettings('app', 'oc_off', dir).enabled).toBe(false);
      expect(JSON.stringify(configs)).toBe(before);
      await expect(setGroupContextSettings('oc_history', { mode: 'history' }, dir)).rejects.toThrow();
    } finally { dispose(); }
  });

  it('attributes sessionless enablement to the acting app and scopes reads per app', async () => {
    const dir = dataDir();
    await setGroupContextSettings('oc_team', { enabled: true }, dir, { actingAppId: 'cli_appA' });
    await setGroupContextSettings('oc_team', { allowHistoryLookup: true }, dir, { actingAppId: 'cli_appA' });
    expect(listAttributedGroupContextChatIds('cli_appA', dir)).toEqual(['oc_team']);
    expect(listAttributedGroupContextChatIds('cli_appB', dir)).toEqual([]);
    // Disabling removes the chat from the attributed-enabled read.
    await setGroupContextSettings('oc_team', { enabled: false }, dir, { actingAppId: 'cli_appA' });
    expect(listAttributedGroupContextChatIds('cli_appA', dir)).toEqual([]);
  });

  it('defaults sharing off for every managed bot in an unconfigured group', () => {
    const dir = dataDir();
    const expected = {
      enabled: false,
      maxContextChars: 24_000,
      retentionDays: 30,
      maxMessages: 10_000,
    };

    expect(getGroupContextSettings('app_one', 'oc_group', dir)).toEqual(expected);
    expect(getGroupContextSettings('app_two', 'oc_group', dir)).toEqual(expected);
  });

  it('returns disabled defaults for invalid chat IDs and prototype keys', () => {
    const dir = dataDir();
    const expected = {
      enabled: false,
      maxContextChars: 24_000,
      retentionDays: 30,
      maxMessages: 10_000,
    };

    expect(getGroupContextSettings('app_one', '__proto__', dir)).toEqual(expected);
    expect(getGroupContextSettings('app_one', 'constructor', dir)).toEqual(expected);
  });

  it('persists one group-wide setting across bots and module reloads', async () => {
    const dir = dataDir();

    await expect(setGroupContextSettings('oc_group', { enabled: true }, dir)).resolves.toEqual({
      enabled: true,
      mode: 'progress',
      maxContextChars: 24_000,
      retentionDays: 30,
      maxMessages: 10_000,
    });
    expect(getGroupContextSettings('app_one', 'oc_group', dir).enabled).toBe(true);
    expect(getGroupContextSettings('app_two', 'oc_group', dir).enabled).toBe(true);

    const path = join(dir, 'group-context-settings.json');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      schemaVersion: 1,
      configs: {
        oc_group: {
          enabled: true,
          mode: 'progress',
          maxContextChars: 24_000,
          retentionDays: 30,
          maxMessages: 10_000,
        },
      },
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const child = spawnSyncTsEvalWithRepoImports(`
      import { getGroupContextSettings } from './src/services/group-context-settings-store.js';
      const dir = process.env.GROUP_CONTEXT_TEST_DIR;
      process.stdout.write(JSON.stringify(getGroupContextSettings('app_three', 'oc_group', dir)));
    `, {
      cwd: process.cwd(),
      env: { ...process.env, GROUP_CONTEXT_TEST_DIR: dir },
      encoding: 'utf8',
    });
    expect(child.status, String(child.stderr)).toBe(0);
    expect(JSON.parse(child.stdout).enabled).toBe(true);
  });

  it('uses an explicitly configured shared canonical file across data directories', async () => {
    const firstDir = dataDir();
    const secondDir = dataDir();
    const sharedDir = dataDir();
    const sharedPath = join(sharedDir, 'canonical-group-context.json');
    vi.stubEnv(GROUP_CONTEXT_SETTINGS_FILE_ENV, sharedPath);

    await setGroupContextSettings('oc_group', { enabled: true }, firstDir);

    expect(getGroupContextSettings('app_two', 'oc_group', secondDir).enabled).toBe(true);
    expect(JSON.parse(readFileSync(sharedPath, 'utf8')).configs.oc_group.enabled).toBe(true);
  });

  it('requires the durable coordinator for primary shared-setting writes', async () => {
    const dir = dataDir();
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    vi.stubEnv(GROUP_CONTEXT_SETTINGS_FILE_ENV, join(dir, 'canonical-group-context.json'));

    await expect(setGroupContextSettings('oc_group', { enabled: true }, dir))
      .rejects.toThrow('durable_config_coordinator_unavailable');
  });

  it('fails closed when primary mode has no shared canonical path', async () => {
    const dir = dataDir();
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(getGroupContextSettings('app_one', 'oc_group', dir).enabled).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${GROUP_CONTEXT_SETTINGS_FILE_ENV} is required`));
    await expect(setGroupContextSettings('oc_group', { enabled: true }, dir))
      .rejects.toThrow(`${GROUP_CONTEXT_SETTINGS_FILE_ENV} is required`);
    warn.mockRestore();
  });

  it('records primary shared-setting writes in a separate durable CAS scope', async () => {
    const dir = dataDir();
    const path = join(dir, 'canonical-group-context.json');
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'group-context-test' });
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    vi.stubEnv(GROUP_CONTEXT_SETTINGS_FILE_ENV, path);
    setDurableConfigCoordinator(coordinator);

    await setGroupContextSettings('oc_group', { enabled: true }, dir);

    expect(getGroupContextSettings('app_two', 'oc_group', dir).enabled).toBe(true);
    expect(await store.readAuxiliaryState('auxiliary::config-cas::group-context'))
      .toMatchObject({
        revision: 2,
        value: {
          phase: 'committed',
          audit: [expect.objectContaining({
            changedPaths: ['configs.oc_group.enabled', 'configs.oc_group.maxContextChars',
              'configs.oc_group.maxMessages', 'configs.oc_group.mode', 'configs.oc_group.retentionDays'],
          })],
        },
      });
    await store.close();
  });

  it('accepts each inclusive numeric boundary', async () => {
    const dir = dataDir();

    await expect(setGroupContextSettings('oc_bounds', {
      enabled: true,
      maxContextChars: 1_000,
      retentionDays: 1,
      maxMessages: 100,
    }, dir)).resolves.toEqual({
      enabled: true,
      mode: 'progress',
      maxContextChars: 1_000,
      retentionDays: 1,
      maxMessages: 100,
    });
    await expect(setGroupContextSettings('oc_bounds', {
      maxContextChars: 100_000,
      retentionDays: 365,
      maxMessages: 100_000,
    }, dir)).resolves.toEqual({
      enabled: true,
      mode: 'progress',
      maxContextChars: 100_000,
      retentionDays: 365,
      maxMessages: 100_000,
    });
  });

  it.each([
    ['chat id', 'bad_chat', { enabled: true }],
    ['enabled type', 'oc_group', { enabled: 'true' }],
    ['minimum context', 'oc_group', { maxContextChars: 999 }],
    ['maximum context', 'oc_group', { maxContextChars: 100_001 }],
    ['integer context', 'oc_group', { maxContextChars: 1_000.5 }],
    ['minimum retention', 'oc_group', { retentionDays: 0 }],
    ['maximum retention', 'oc_group', { retentionDays: 366 }],
    ['minimum messages', 'oc_group', { maxMessages: 99 }],
    ['maximum messages', 'oc_group', { maxMessages: 100_001 }],
  ])('rejects an invalid %s', async (_label, chatId, patch) => {
    const dir = dataDir();
    await expect(setGroupContextSettings(
      chatId,
      patch as unknown as Parameters<typeof setGroupContextSettings>[1],
      dir,
    )).rejects.toThrow();
  });

  it('serializes concurrent updates without losing fields or other groups', async () => {
    const dir = dataDir();

    await Promise.all([
      setGroupContextSettings('oc_alpha', { enabled: true }, dir),
      setGroupContextSettings('oc_beta', { maxMessages: 444 }, dir),
    ]);
    await Promise.all([
      setGroupContextSettings('oc_alpha', { maxContextChars: 8_000 }, dir),
      setGroupContextSettings('oc_alpha', { retentionDays: 7 }, dir),
    ]);

    expect(getGroupContextSettings('app_a', 'oc_alpha', dir)).toEqual({
      enabled: true,
      mode: 'progress',
      maxContextChars: 8_000,
      retentionDays: 7,
      maxMessages: 10_000,
    });
    expect(getGroupContextSettings('app_b', 'oc_beta', dir)).toEqual({
      enabled: false,
      maxContextChars: 24_000,
      retentionDays: 30,
      maxMessages: 444,
    });
  });

  it('fails closed with a warning when stored settings are malformed', () => {
    const dir = dataDir();
    writeFileSync(join(dir, 'group-context-settings.json'), JSON.stringify({
      schemaVersion: 1,
      configs: { oc_group: { enabled: true } },
    }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(getGroupContextSettings('app_one', 'oc_group', dir)).toEqual({
      enabled: false,
      maxContextChars: 24_000,
      retentionDays: 30,
      maxMessages: 10_000,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('group-context-settings'));
    warn.mockRestore();
  });

  it('refuses to overwrite a malformed registry', async () => {
    const dir = dataDir();
    const path = join(dir, 'group-context-settings.json');
    const malformed = '{"schemaVersion":1,"configs":';
    writeFileSync(path, malformed);

    await expect(setGroupContextSettings('oc_group', { enabled: true }, dir)).rejects.toThrow();
    expect(readFileSync(path, 'utf8')).toBe(malformed);
  });

  it('replaces a leaf symlink without modifying its target', async () => {
    const dir = dataDir();
    const victimDir = dataDir();
    const victim = join(victimDir, 'victim.json');
    const path = join(dir, 'group-context-settings.json');
    const victimContents = JSON.stringify({ schemaVersion: 1, configs: {} });
    writeFileSync(victim, victimContents);
    symlinkSync(victim, path);

    await setGroupContextSettings('oc_group', { enabled: true }, dir);

    expect(readFileSync(victim, 'utf8')).toBe(victimContents);
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    expect(getGroupContextSettings('app_one', 'oc_group', dir).enabled).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
