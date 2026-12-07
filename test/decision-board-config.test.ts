/**
 * 管家配置（bots.json `steward`）：加载、/config 写入（等于默认不写盘、非法拒绝），
 * 以及管家群常驻提示只出现在「开了管家的 bot × 它的管家群」。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) { this.opts = opts; }
  }
  return { Client: FakeClient };
});

import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/bot-config-store.js';
import * as sessionManager from '../src/core/session-manager.js';
import * as sessionStore from '../src/services/session-store.js';

let dir: string;
let configPath: string;

beforeEach(() => {
  registry.__testOnly_resetBotRegistry();
  dir = mkdtempSync(join(tmpdir(), 'decision-board-config-'));
  configPath = join(dir, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'config.json'));
});

afterEach(() => {
  registry.__testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function writeBots(entries: Array<Record<string, unknown>>) {
  writeFileSync(configPath, JSON.stringify(entries.map(e => ({
    larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: ['ou_owner'], ...e,
  })), null, 2));
}

async function loaded(entries: Array<Record<string, unknown>>) {
  registry.__testOnly_resetBotRegistry();
  writeBots(entries);
  registry.loadBotConfigs().forEach((c: any) => registry.registerBot(c));
  return { registry, store, sessionManager };
}

describe('bots.json steward', () => {
  it('合法配置原样加载；非法配置按关处理，不阻断 bot 启动', async () => {
    const { registry } = await loaded([
      { larkAppId: 'app_ok', steward: { enabled: true, chatId: 'oc_s', guideText: '只催不合' } },
      { larkAppId: 'app_bad', steward: { enabled: true, chatId: 'not-a-chat' } },
      { larkAppId: 'app_none' },
    ]);
    expect(registry.getBot('app_ok').config.steward).toEqual({ enabled: true, chatId: 'oc_s', guideText: '只催不合' });
    expect(registry.getBot('app_bad').config.steward).toBeUndefined();
    expect(registry.getBot('app_none').config.steward).toBeUndefined();
  });

  it('/config steward：写入合法值；等于默认删掉字段；非法值拒绝且不改盘', async () => {
    const { registry, store } = await loaded([{ larkAppId: 'app_a' }]);
    const spec = store.findConfigField('steward')!;
    const set = async (raw: unknown) => {
      const coerced = store.coerceConfigValue(spec, JSON.stringify(raw));
      if (!coerced.ok) return coerced;
      return store.applyConfigField('app_a', spec, coerced.value);
    };
    expect(await set({ enabled: true, chatId: 'oc_s' })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual({ enabled: true, chatId: 'oc_s' });
    expect(registry.getBot('app_a').config.steward).toEqual({ enabled: true, chatId: 'oc_s' });

    expect(await set({ enabled: true, guideMode: 'replace' })).toMatchObject({ ok: false });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual({ enabled: true, chatId: 'oc_s' });

    expect(await set({ enabled: false })).toMatchObject({ ok: true });
    expect('steward' in JSON.parse(readFileSync(configPath, 'utf8'))[0]).toBe(false);
  });

  it('/config steward persists variables and the opt-in, and rejects invalid changes without altering the file', async () => {
    const { store } = await loaded([{ larkAppId: 'app_a' }]);
    const spec = store.findConfigField('steward')!;
    const set = async (raw: unknown) => {
      const coerced = store.coerceConfigValue(spec, JSON.stringify(raw));
      return coerced.ok ? store.applyConfigField('app_a', spec, coerced.value) : coerced;
    };
    const expected = { enabled: true, taskBoardCard: true, vars: { 群: 'oc_1', owner: 'owner' } };
    expect(await set(expected)).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual(expected);
    expect(await set({ ...expected, vars: { 'bad-key': 'x' } })).toMatchObject({ ok: false });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual(expected);
    expect(await set({ enabled: true, taskBoardCard: false, vars: {} })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual({ enabled: true });
  });

  it('persists dispatch and worker fields and removes them when cleared', async () => {
    const { registry, store } = await loaded([{ larkAppId: 'app_a' }]);
    const spec = store.findConfigField('steward')!;
    const set = async (raw: unknown) => {
      const coerced = store.coerceConfigValue(spec, JSON.stringify(raw));
      return coerced.ok ? store.applyConfigField('app_a', spec, coerced.value) : coerced;
    };
    const cfg = { enabled: true, dispatchChatId: 'oc_dispatch', workerBot: 'cli_external' };
    expect(await set(cfg)).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual(cfg);
    expect(registry.getBot('app_a').config.steward).toEqual(cfg);
    expect(await set({ enabled: true })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual({ enabled: true });
  });

  it('/config steward：拉新群时带上管家默认开不写盘，关掉写 false 并立即生效', async () => {
    const { registry, store } = await loaded([{ larkAppId: 'app_a' }]);
    const spec = store.findConfigField('steward')!;
    const set = async (raw: unknown) => {
      const coerced = store.coerceConfigValue(spec, JSON.stringify(raw));
      if (!coerced.ok) return coerced;
      return store.applyConfigField('app_a', spec, coerced.value);
    };
    expect(await set({ enabled: true, autoJoinNewGroups: true })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual({ enabled: true });
    expect(await set({ enabled: true, autoJoinNewGroups: false })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual({ enabled: true, autoJoinNewGroups: false });
    expect(registry.getBot('app_a').config.steward).toEqual({ enabled: true, autoJoinNewGroups: false });
    expect(await set({ enabled: true, autoJoinNewGroups: 1 })).toMatchObject({ ok: false });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual({ enabled: true, autoJoinNewGroups: false });
    expect(await set({ enabled: true, autoJoinSoloGroups: true })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).toEqual({ enabled: true, autoJoinSoloGroups: true });
  });
});

describe('管家群常驻提示', () => {
  it('Codex follow-up reads current steward configuration even for an existing session', async () => {
    const { sessionManager, store } = await loaded([{ larkAppId: 'app_s' }]);
    const follow = () => sessionManager.buildFollowUpCliInput('继续', 'existing-session', {
      cliId: 'codex', larkAppId: 'app_s', chatId: 'oc_dm', promptInjection: 'default',
    }).content;
    expect(follow()).not.toContain('<botmux_steward');
    const spec = store.findConfigField('steward')!;
    const value = store.coerceConfigValue(spec, JSON.stringify({ enabled: true, chatId: 'oc_dm' }));
    expect(value.ok).toBe(true);
    if (!value.ok) throw new Error(value.error);
    expect(await store.applyConfigField('app_s', spec, value.value)).toMatchObject({ ok: true });
    expect(follow()).toContain('<botmux_steward chat_id="oc_dm">');
    expect(await store.applyConfigField('app_s', spec, null)).toMatchObject({ ok: true });
    expect(follow()).not.toContain('<botmux_steward');
  });

  it('first owner DM gets the one-line hint in the same turn, while other DMs and zero-injection stay unchanged', async () => {
    await loaded([{ larkAppId: 'app_s', steward: { enabled: true, taskBoardCard: true } }]);
    vi.stubEnv('SESSION_DATA_DIR', join(dir, 'sessions'));
    sessionStore.init('app_s');
    const follow = (chatId: string, promptInjection: 'default' | 'none' = 'default') => sessionManager.buildFollowUpCliInput('hello', 'new-session', {
      cliId: 'codex', larkAppId: 'app_s', chatId, promptInjection,
    }).content;
    expect(follow('oc_owner_dm')).not.toContain('<botmux_steward');
    const session = sessionStore.createSession('oc_owner_dm', 'om_first', 'first', 'p2p', 'chat');
    Object.assign(session, { larkAppId: 'app_s', ownerOpenId: 'ou_owner', creatorOpenId: 'ou_owner' });
    sessionStore.updateSession(session);
    const opening = (chatId: string, promptInjection: 'default' | 'none' = 'default') => sessionManager.buildNewTopicCliInput(
      'hello', session.sessionId, 'codex', undefined, undefined, undefined, undefined, undefined, undefined, 'zh', undefined,
      { larkAppId: 'app_s', chatId, promptInjection },
    ).content;
    expect(opening('oc_owner_dm')).toContain('<botmux_steward chat_id="oc_owner_dm">');
    expect(opening('oc_other_dm')).not.toContain('<botmux_steward');
    expect(opening('oc_owner_dm', 'none')).not.toContain('<botmux_steward');
    expect(follow('oc_owner_dm')).toContain('<botmux_steward chat_id="oc_owner_dm">');
    expect(follow('oc_owner_dm')).toContain('botmux board guide');
    expect(follow('oc_other_dm')).not.toContain('<botmux_steward');
    expect(follow('oc_owner_dm', 'none')).not.toContain('<botmux_steward');
    sessionStore.init('test-reset');
  });

  it('prebuilt command first DM (e.g. /status) writes ownerOpenId only and still activates the hint on the next ordinary turn', async () => {
    await loaded([{ larkAppId: 'app_s', steward: { enabled: true, taskBoardCard: true } }]);
    vi.stubEnv('SESSION_DATA_DIR', join(dir, 'sessions-precreate'));
    sessionStore.init('app_s');
    // 复刻 src/daemon.ts 预建命令路径：createSession 后只补 larkAppId/ownerOpenId，
    // 不写遗留字段 creatorOpenId（与普通建会话路径不同）。
    const session = sessionStore.createSession('oc_owner_dm', 'om_status', '/status', 'p2p', 'chat');
    Object.assign(session, { larkAppId: 'app_s', ownerOpenId: 'ou_owner' });
    sessionStore.updateSession(session);
    // 下一条普通消息复用该会话构造 follow-up 输入：解析器必须接受缺 creator 的 owner 私聊。
    const follow = sessionManager.buildFollowUpCliInput('继续', session.sessionId, {
      cliId: 'codex', larkAppId: 'app_s', chatId: 'oc_owner_dm', promptInjection: 'default',
    }).content;
    expect(follow).toContain('<botmux_steward chat_id="oc_owner_dm">');
    expect(follow).toContain('botmux board guide');
    // 别的私聊不受影响。
    const other = sessionManager.buildFollowUpCliInput('继续', 'other-session', {
      cliId: 'codex', larkAppId: 'app_s', chatId: 'oc_other_dm', promptInjection: 'default',
    }).content;
    expect(other).not.toContain('<botmux_steward');
    sessionStore.init('test-reset');
  });

  it('只在开了管家的 bot 的管家群里出现', async () => {
    const { sessionManager } = await loaded([
      { larkAppId: 'app_s', steward: { enabled: true, chatId: 'oc_steward' } },
      { larkAppId: 'app_off', steward: { enabled: false, chatId: 'oc_steward' } },
      { larkAppId: 'app_plain' },
    ]);
    const block = sessionManager.renderStewardContextBlock('app_s', 'oc_steward');
    expect(block).toContain('<botmux_steward chat_id="oc_steward">');
    expect(block).toContain('botmux board guide');
    expect(sessionManager.renderStewardContextBlock('app_s', 'oc_other')).toBe('');
    expect(sessionManager.renderStewardContextBlock('app_off', 'oc_steward')).toBe('');
    expect(sessionManager.renderStewardContextBlock('app_plain', 'oc_steward')).toBe('');
    expect(sessionManager.renderStewardContextBlock('app_unknown', 'oc_steward')).toBe('');
  });
});
