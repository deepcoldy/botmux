/**
 * 「群负责人接的消息也开话题」bot 级开关 chatManagerSharedTopic：默认关，只在开启时写盘，
 * 关回去即删掉键（等于默认不写盘）。Dashboard（card-prefs）与 /botconfig 两条写入路径同一套语义。
 * 开关对路由的效果由 test/event-dispatcher.test.ts 的「shared + group manager」用例覆盖。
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

import * as registry from '../src/bot-registry.js';
import * as botConfigStore from '../src/services/bot-config-store.js';
import * as store from '../src/services/card-prefs-store.js';

async function freshModules() {
  registry.__testOnly_resetBotRegistry();
  return { registry, botConfigStore, store };
}

describe('card-prefs store — chatManagerSharedTopic', () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    registry.__testOnly_resetBotRegistry();
    dir = mkdtempSync(join(tmpdir(), 'botmux-cardprefs-manager-topic-'));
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

  it('defaults to off for a bot that never set it', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    expect(registry.getBot('app_default').config.chatManagerSharedTopic).toBeUndefined();
    expect(store.getBotCardPrefs('app_default').chatManagerSharedTopic).toBe(false);
  });

  it('a hand-edited non-boolean value stays off', async () => {
    writeConfig({ chatManagerSharedTopic: 'yes' });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    expect(registry.getBot('app_default').config.chatManagerSharedTopic).toBeUndefined();
    expect(store.getBotCardPrefs('app_default').chatManagerSharedTopic).toBe(false);
  });

  it('a persisted true survives a fresh process reload through parseBotConfigsFromText', async () => {
    // 重启链路：bots.json 里的 true 必须被 parseBotConfigsFromText 接回 config，
    // 否则开关会在 daemon 重启后静默失效（写盘测试覆盖不到这一半）。
    writeConfig({ chatManagerSharedTopic: true, chatManagerEnabled: true });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    expect(registry.getBot('app_default').config.chatManagerSharedTopic).toBe(true);
    expect(store.getBotCardPrefs('app_default').chatManagerSharedTopic).toBe(true);
  });

  it('Dashboard: on persists true to disk and memory; off removes the key again', async () => {
    writeConfig();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const on = await store.updateBotCardPrefs('app_default', { chatManagerSharedTopic: true });
    expect(on.ok).toBe(true);
    if (on.ok) expect(on.prefs.chatManagerSharedTopic).toBe(true);
    expect(readConfig().chatManagerSharedTopic).toBe(true);
    expect(registry.getBot('app_default').config.chatManagerSharedTopic).toBe(true);

    const off = await store.updateBotCardPrefs('app_default', { chatManagerSharedTopic: false });
    expect(off.ok).toBe(true);
    expect('chatManagerSharedTopic' in readConfig()).toBe(false);
    expect(registry.getBot('app_default').config.chatManagerSharedTopic).toBeUndefined();
  });

  it('/botconfig field is default-off and writes the same way', async () => {
    writeConfig();
    const { registry, botConfigStore } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const spec = botConfigStore.findConfigField('chatManagerSharedTopic')!;
    expect(spec).toBeDefined();
    expect(spec.kind).toBe('boolean');
    expect(spec.defaultOn).toBeFalsy();
    expect(spec.effect).toBe('immediate');

    expect((await botConfigStore.applyConfigField('app_default', spec, true)).ok).toBe(true);
    expect(readConfig().chatManagerSharedTopic).toBe(true);
    expect(registry.getBot('app_default').config.chatManagerSharedTopic).toBe(true);

    expect((await botConfigStore.applyConfigField('app_default', spec, false)).ok).toBe(true);
    expect('chatManagerSharedTopic' in readConfig()).toBe(false);
    expect(registry.getBot('app_default').config.chatManagerSharedTopic).toBeUndefined();
  });
});
