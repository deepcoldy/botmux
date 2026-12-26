/**
 * Bot-level topicStartConfirm switch: default off, sparse persistence, hot
 * in-memory updates, and identical Dashboard / `/botconfig` semantics.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import * as botConfigStore from '../src/services/bot-config-store.js';
import * as store from '../src/services/card-prefs-store.js';

async function freshModules() {
  registry.__testOnly_resetBotRegistry();
  return { registry, botConfigStore, store };
}

describe('topicStartConfirm bot configuration', () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    registry.__testOnly_resetBotRegistry();
    dir = mkdtempSync(join(tmpdir(), 'botmux-topic-start-confirm-'));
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

  function load() {
    registry.loadBotConfigs().forEach(config => registry.registerBot(config));
  }

  it.each([{}, { topicStartConfirm: false }, { topicStartConfirm: 'yes' }])(
    'only an explicit boolean true enables the setting: %j',
    async entry => {
      writeConfig(entry);
      await freshModules();
      load();

      expect(registry.getBot('app_default').config.topicStartConfirm).toBeUndefined();
      expect(store.getBotCardPrefs('app_default').topicStartConfirm).toBe(false);
    },
  );

  it('reloads a persisted true through the real bots.json parser', async () => {
    writeConfig({ topicStartConfirm: true });
    await freshModules();
    load();

    expect(registry.getBot('app_default').config.topicStartConfirm).toBe(true);
    expect(store.getBotCardPrefs('app_default').topicStartConfirm).toBe(true);
  });

  it('Dashboard writes true, updates the live bot, and removes the key when switched off', async () => {
    writeConfig();
    await freshModules();
    load();

    const on = await store.updateBotCardPrefs('app_default', { topicStartConfirm: true });
    expect(on.ok).toBe(true);
    if (on.ok) expect(on.prefs.topicStartConfirm).toBe(true);
    expect(readConfig().topicStartConfirm).toBe(true);
    expect(registry.getBot('app_default').config.topicStartConfirm).toBe(true);

    const off = await store.updateBotCardPrefs('app_default', { topicStartConfirm: false });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.prefs.topicStartConfirm).toBe(false);
    expect('topicStartConfirm' in readConfig()).toBe(false);
    expect(registry.getBot('app_default').config.topicStartConfirm).toBeUndefined();
  });

  it('/botconfig exposes an immediate default-off boolean with the same persistence', async () => {
    writeConfig();
    const { botConfigStore } = await freshModules();
    load();

    const spec = botConfigStore.findConfigField('topicStartConfirm')!;
    expect(spec).toMatchObject({ kind: 'boolean', effect: 'immediate', clearable: false });
    expect(spec.defaultOn).toBeFalsy();
    expect(botConfigStore.configBooleanOn(spec, undefined)).toBe(false);
    const snapshot = botConfigStore.getConfigSnapshot('app_default');
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      expect(snapshot.rows.find(row => row.key === 'topicStartConfirm'))
        .toMatchObject({ value: 'off', effect: 'immediate' });
    }
    expect(botConfigStore.getConfigCardData('app_default')?.booleans
      .find(field => field.key === 'topicStartConfirm')?.on).toBe(false);

    expect((await botConfigStore.applyConfigField('app_default', spec, true)).ok).toBe(true);
    expect(readConfig().topicStartConfirm).toBe(true);
    expect(registry.getBot('app_default').config.topicStartConfirm).toBe(true);
    const enabledSnapshot = botConfigStore.getConfigSnapshot('app_default');
    expect(enabledSnapshot.ok).toBe(true);
    if (enabledSnapshot.ok) {
      expect(enabledSnapshot.rows.find(row => row.key === 'topicStartConfirm')?.value).toBe('on');
    }

    expect((await botConfigStore.applyConfigField('app_default', spec, false)).ok).toBe(true);
    expect('topicStartConfirm' in readConfig()).toBe(false);
    expect(registry.getBot('app_default').config.topicStartConfirm).toBeUndefined();
  });
});
