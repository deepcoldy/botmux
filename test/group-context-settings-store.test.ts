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
  combinedGroupContextReadState,
  groupContextConfiguredAppIds,
  getGroupContextSettings,
  groupContextReadPolicy,
  groupContextSharingStatus,
  installGroupContextSettingsReadSnapshot,
  listEnabledGroupContextChatIds,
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
        expect(groupContextReadPolicy('app', chatId, dir)).toBe('on-demand');
      }
      expect(groupContextReadPolicy('app', 'oc_progress', dir)).toBe('strict');
      expect(getGroupContextSettings('app', 'oc_off', dir).enabled).toBe(false);
      expect(JSON.stringify(configs)).toBe(before);
      await expect(setGroupContextSettings('app_one', 'oc_history', { mode: 'history' }, dir)).rejects.toThrow();
    } finally { dispose(); }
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

  it('keeps a legacy group-wide setting for each bot until that bot changes its own', async () => {
    const dir = dataDir();
    const path = join(dir, 'group-context-settings.json');
    const legacy = { enabled: true, mode: 'progress', allowHistoryLookup: true, maxContextChars: 8000, retentionDays: 7, maxMessages: 500 };
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, configs: { oc_group: legacy } }));

    await setGroupContextSettings('app_one', 'oc_group', { enabled: false }, dir);

    expect(getGroupContextSettings('app_one', 'oc_group', dir)).toMatchObject({ enabled: false, maxMessages: 500 });
    expect(getGroupContextSettings('app_two', 'oc_group', dir)).toEqual(legacy);
    expect(listEnabledGroupContextChatIds('app_one', dir)).toEqual([]);
    expect(listEnabledGroupContextChatIds('app_two', dir)).toEqual(['oc_group']);
    // An older process only reads `configs`; it must still find what it wrote.
    expect(JSON.parse(readFileSync(path, 'utf8')).configs).toEqual({ oc_group: legacy });
  });

  it('reports the per-bot status shown on cards', async () => {
    const dir = dataDir();
    await setGroupContextSettings('app_one', 'oc_group', { enabled: true, allowHistoryLookup: true }, dir);
    await setGroupContextSettings('app_two', 'oc_group', { enabled: true, allowHistoryLookup: false }, dir);
    expect(groupContextSharingStatus('app_one', 'oc_group', dir)).toBe('on');
    expect(groupContextSharingStatus('app_two', 'oc_group', dir)).toBe('strict');
    expect(groupContextSharingStatus('app_three', 'oc_group', dir)).toBe('off');
    expect(groupContextSharingStatus('app_one', 'api:virtual', dir)).toBeUndefined();
  });

  it('shows no status while unreadable settings block lookups', () => {
    const dir = dataDir();
    writeFileSync(join(dir, 'group-context-settings.json'), '{not-json');
    expect(groupContextReadPolicy('app_one', 'oc_group', dir)).toBe('strict');
    expect(groupContextSharingStatus('app_one', 'oc_group', dir)).toBeUndefined();
    expect(groupContextConfiguredAppIds('oc_group', dir)).toEqual([]);
  });

  it('lists only bots with their own setting in that group', async () => {
    const dir = dataDir();
    await setGroupContextSettings('app_one', 'oc_group', { enabled: true }, dir);
    await setGroupContextSettings('app_two', 'oc_other', { enabled: true }, dir);
    expect(groupContextConfiguredAppIds('oc_group', dir)).toEqual(['app_one']);
  });

  it('lets no bot borrow a more permissive peer policy, and notices either side changing', async () => {
    const dir = dataDir();
    await setGroupContextSettings('app_open', 'oc_group', { enabled: true, allowHistoryLookup: true }, dir);
    await setGroupContextSettings('app_strict', 'oc_group', { enabled: true, allowHistoryLookup: false }, dir);
    const state = (...apps: string[]) => combinedGroupContextReadState(apps, 'oc_group', dir);
    expect(state('app_open').policy).toBe('on-demand');
    expect(state('app_open', 'app_strict').policy).toBe('strict');
    expect(state('app_off', 'app_open').policy).toBe('on-demand');
    expect(state('app_off', 'app_unset').policy).toBe('normal');

    const before = state('app_open', 'app_off');
    await setGroupContextSettings('app_open', 'oc_group', { enabled: false }, dir);
    await setGroupContextSettings('app_open', 'oc_group', { enabled: true }, dir);
    expect(state('app_open', 'app_off').policy).toBe(before.policy);
    expect(state('app_open', 'app_off').generation).not.toBe(before.generation);
  });

  it('rejects unusable app IDs on write and ignores prototype keys on read', async () => {
    const dir = dataDir();
    await setGroupContextSettings('app_one', 'oc_group', { enabled: true }, dir);
    await expect(setGroupContextSettings('__proto__', 'oc_group', { enabled: true }, dir)).rejects.toThrow('invalid app ID');
    for (const app of ['__proto__', 'constructor', '']) {
      expect(getGroupContextSettings(app, 'oc_group', dir).enabled).toBe(false);
    }
  });

  it('persists one setting per bot and group across module reloads', async () => {
    const dir = dataDir();

    await expect(setGroupContextSettings('app_one', 'oc_group', { enabled: true }, dir)).resolves.toEqual({
      enabled: true,
      mode: 'progress',
      maxContextChars: 24_000,
      retentionDays: 30,
      maxMessages: 10_000,
    });
    expect(getGroupContextSettings('app_one', 'oc_group', dir).enabled).toBe(true);
    expect(getGroupContextSettings('app_two', 'oc_group', dir).enabled).toBe(false);

    const path = join(dir, 'group-context-settings.json');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      schemaVersion: 1,
      configs: {},
      botConfigs: {
        app_one: {
          oc_group: {
            enabled: true,
            mode: 'progress',
            maxContextChars: 24_000,
            retentionDays: 30,
            maxMessages: 10_000,
          },
        },
      },
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const child = spawnSyncTsEvalWithRepoImports(`
      import { getGroupContextSettings } from './src/services/group-context-settings-store.js';
      const dir = process.env.GROUP_CONTEXT_TEST_DIR;
      process.stdout.write(JSON.stringify(getGroupContextSettings('app_one', 'oc_group', dir)));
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

    await setGroupContextSettings('app_one', 'oc_group', { enabled: true }, firstDir);

    expect(getGroupContextSettings('app_one', 'oc_group', secondDir).enabled).toBe(true);
    expect(JSON.parse(readFileSync(sharedPath, 'utf8')).botConfigs.app_one.oc_group.enabled).toBe(true);
  });

  it('requires the durable coordinator for primary shared-setting writes', async () => {
    const dir = dataDir();
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    vi.stubEnv(GROUP_CONTEXT_SETTINGS_FILE_ENV, join(dir, 'canonical-group-context.json'));

    await expect(setGroupContextSettings('app_one', 'oc_group', { enabled: true }, dir))
      .rejects.toThrow('durable_config_coordinator_unavailable');
  });

  it('fails closed when primary mode has no shared canonical path', async () => {
    const dir = dataDir();
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(getGroupContextSettings('app_one', 'oc_group', dir).enabled).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${GROUP_CONTEXT_SETTINGS_FILE_ENV} is required`));
    await expect(setGroupContextSettings('app_one', 'oc_group', { enabled: true }, dir))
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

    await setGroupContextSettings('app_one', 'oc_group', { enabled: true }, dir);

    expect(getGroupContextSettings('app_one', 'oc_group', dir).enabled).toBe(true);
    expect(await store.readAuxiliaryState('auxiliary::config-cas::group-context'))
      .toMatchObject({
        revision: 2,
        value: {
          phase: 'committed',
          audit: [expect.objectContaining({
            changedPaths: ['botConfigs.app_one.oc_group.enabled', 'botConfigs.app_one.oc_group.maxContextChars',
              'botConfigs.app_one.oc_group.maxMessages', 'botConfigs.app_one.oc_group.mode', 'botConfigs.app_one.oc_group.retentionDays'],
          })],
        },
      });
    await store.close();
  });

  it('accepts each inclusive numeric boundary', async () => {
    const dir = dataDir();

    await expect(setGroupContextSettings('app_one', 'oc_bounds', {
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
    await expect(setGroupContextSettings('app_one', 'oc_bounds', {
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
      'app_one',
      chatId,
      patch as unknown as Parameters<typeof setGroupContextSettings>[2],
      dir,
    )).rejects.toThrow();
  });

  it('serializes concurrent updates without losing fields or other groups', async () => {
    const dir = dataDir();

    await Promise.all([
      setGroupContextSettings('app_one', 'oc_alpha', { enabled: true }, dir),
      setGroupContextSettings('app_one', 'oc_beta', { maxMessages: 444 }, dir),
    ]);
    await Promise.all([
      setGroupContextSettings('app_one', 'oc_alpha', { maxContextChars: 8_000 }, dir),
      setGroupContextSettings('app_one', 'oc_alpha', { retentionDays: 7 }, dir),
    ]);

    expect(getGroupContextSettings('app_one', 'oc_alpha', dir)).toEqual({
      enabled: true,
      mode: 'progress',
      maxContextChars: 8_000,
      retentionDays: 7,
      maxMessages: 10_000,
    });
    expect(getGroupContextSettings('app_one', 'oc_beta', dir)).toEqual({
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

    await expect(setGroupContextSettings('app_one', 'oc_group', { enabled: true }, dir)).rejects.toThrow();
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

    await setGroupContextSettings('app_one', 'oc_group', { enabled: true }, dir);

    expect(readFileSync(victim, 'utf8')).toBe(victimContents);
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    expect(getGroupContextSettings('app_one', 'oc_group', dir).enabled).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
