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
import { rmwBotEntry } from '../src/services/config-store.js';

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
  const classicSteward = { enabled: true, chatId: 'oc_s', taskBoardCard: true,
    dispatchChatId: 'oc_dispatch', workerBot: 'cli_worker', guideText: 'Keep my rules',
    guideMode: 'replace' as const, autoJoinNewGroups: false, autoJoinSoloGroups: true,
    decisionCards: false, closeHints: true, taskHints: true, vars: { custom: 'kept' } };

  it.each([undefined, null, {}])('loads default card settings %j without rewriting disk or other steward fields', async boardCard => {
    const steward = boardCard === undefined ? classicSteward : { ...classicSteward, boardCard };
    writeBots([{ larkAppId: 'app_a', steward }]);
    const before = readFileSync(configPath, 'utf8');
    expect(registry.loadBotConfigs()[0]!.steward).toEqual(classicSteward);
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  // 对象行：数组行在 Bun（展开为参数）与 Vitest（混合表按行值传递）下对嵌套空数组的
  // 展开语义不一致（[[]] 在 Bun 收到 []、在 Vitest 收到 [[]]）；统一用 { boardCard }
  // 对象行，两个引擎都把整行作为第一个参数，且保留 boardCard: [] 的空数组覆盖。
  it.each([
    { boardCard: true },
    { boardCard: [] },
    { boardCard: { layout: 'future' } },
    { boardCard: { layout: 'table', foreign: true } },
    { boardCard: { columns: [] } },
  ])('ignores unreadable nested or sibling card settings %j without disabling the steward', async ({ boardCard }) => {
      writeBots([
        { larkAppId: 'app_nested', steward: { ...classicSteward, boardCard } },
        { larkAppId: 'app_sibling', steward: classicSteward, stewardBoardCard: boardCard },
      ]);
      const before = readFileSync(configPath, 'utf8');
      registry.loadBotConfigs().forEach(c => registry.registerBot(c));
      expect(registry.getBot('app_nested').config.steward).toEqual(classicSteward);
      expect(registry.getBot('app_sibling').config.steward).toEqual(classicSteward);
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    },
  );

  it('reads legacy nested settings only when the canonical sibling is absent', async () => {
    const nested = { layout: 'table' };
    const sibling = { layout: 'compact', footerTip: 'Canonical' };
    await loaded([
      { larkAppId: 'app_nested', steward: { ...classicSteward, boardCard: nested } },
      { larkAppId: 'app_both', steward: { ...classicSteward, boardCard: nested }, stewardBoardCard: sibling },
      { larkAppId: 'app_null', steward: { ...classicSteward, boardCard: nested }, stewardBoardCard: null },
      { larkAppId: 'app_invalid', steward: { ...classicSteward, boardCard: nested }, stewardBoardCard: { layout: 'future' } },
    ]);
    expect(registry.getBot('app_nested').config.steward).toEqual({ ...classicSteward, boardCard: nested });
    expect(registry.getBot('app_both').config.steward).toEqual({ ...classicSteward, boardCard: sibling });
    expect(registry.getBot('app_null').config.steward).toEqual(classicSteward);
    expect(registry.getBot('app_invalid').config.steward).toEqual(classicSteward);
  });

  it('canonicalizes card storage only on steward writes and preserves the sibling across shared RMW', async () => {
    const boardCard = { layout: 'table', columns: ['task', 'status'], footerTip: 'Keep me' };
    await loaded([{ larkAppId: 'app_a', steward: { ...classicSteward, boardCard }, displayName: 'Kept' }]);
    expect(await store.applyConfigField('app_a', store.findConfigField('taskProgressInCard')!, true)).toMatchObject({ ok: true });
    const legacy = JSON.parse(readFileSync(configPath, 'utf8'))[0];
    expect(legacy.steward.boardCard).toEqual(boardCard);
    expect(legacy).not.toHaveProperty('stewardBoardCard');

    const expected = { ...classicSteward, decisionCards: true, boardCard };
    expect(await store.applyConfigField('app_a', store.findConfigField('steward')!, expected)).toMatchObject({ ok: true });
    const diskSteward = { ...classicSteward };
    delete (diskSteward as Partial<typeof diskSteward>).decisionCards;
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).toMatchObject({
      steward: diskSteward, stewardBoardCard: boardCard, displayName: 'Kept', taskProgressInCard: true,
    });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].steward).not.toHaveProperty('boardCard');
    expect(registry.loadBotConfigs()[0]!.steward).toEqual({ ...diskSteward, boardCard });
    expect(await rmwBotEntry('app_a', entry => { entry.displayName = 'Changed'; return { write: true, result: null }; })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].stewardBoardCard).toEqual(boardCard);
    expect(registry.loadBotConfigs()[0]!.steward).toEqual({ ...diskSteward, boardCard });
    expect(await store.applyConfigField('app_a', store.findConfigField('steward')!, null)).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('steward');
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('stewardBoardCard');
  });

  it.each([undefined, null, {}])('clears either persisted card format with %j and preserves remaining fields', async boardCard => {
    await loaded([{ larkAppId: 'app_a', steward: { ...classicSteward, boardCard: { layout: 'table' } },
      stewardBoardCard: { layout: 'table', footerTip: 'Saved' }, displayName: 'Kept' }]);
    expect(await store.applyConfigField('app_a', store.findConfigField('steward')!, { ...classicSteward, boardCard })).toMatchObject({ ok: true });
    const entry = JSON.parse(readFileSync(configPath, 'utf8'))[0];
    expect(entry.steward).toEqual(classicSteward);
    expect(entry).not.toHaveProperty('stewardBoardCard');
    expect(entry.displayName).toBe('Kept');
    expect(registry.getBot('app_a').config.steward).toEqual(classicSteward);
    expect(registry.loadBotConfigs()[0]!.steward).toEqual(classicSteward);
  });

  it('keeps explicit steward writes strict even when called without coercion', async () => {
    await loaded([{ larkAppId: 'app_a', steward: classicSteward, stewardBoardCard: { layout: 'table' } }]);
    const before = readFileSync(configPath, 'utf8');
    expect(await store.applyConfigField('app_a', store.findConfigField('steward')!, {
      ...classicSteward, boardCard: { layout: 'table', foreign: true },
    })).toMatchObject({ ok: false, reason: expect.stringContaining('steward.boardCard') });
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(registry.getBot('app_a').config.steward).toEqual({ ...classicSteward, boardCard: { layout: 'table' } });
  });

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

  it('first owner DM gets the one-line hint in the same turn; zero-injection keeps it only in that steward DM', async () => {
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
    // 2026-12-14 产品决定：零注入在管家私聊（按 owner 解析出的 steward chat）也保留
    // 这一行指针，作为绝对零注入的唯一例外；别的私聊仍纯原文。
    expect(opening('oc_owner_dm', 'none')).toContain('<botmux_steward chat_id="oc_owner_dm">');
    expect(opening('oc_other_dm', 'none')).not.toContain('<botmux_steward');
    expect(follow('oc_owner_dm')).toContain('<botmux_steward chat_id="oc_owner_dm">');
    expect(follow('oc_owner_dm')).toContain('botmux board guide');
    expect(follow('oc_other_dm')).not.toContain('<botmux_steward');
    expect(follow('oc_owner_dm', 'none')).toContain('<botmux_steward chat_id="oc_owner_dm">');
    expect(follow('oc_other_dm', 'none')).not.toContain('<botmux_steward');
    sessionStore.init('test-reset');
  });

  it('Codex App 零注入只把 steward 放进 additionalContext，legacy 回退仍完整', async () => {
    await loaded([{ larkAppId: 'app_s', cliId: 'codex-app', steward: { enabled: true, taskBoardCard: true } }]);
    vi.stubEnv('SESSION_DATA_DIR', join(dir, 'sessions-codex-app-zero'));
    sessionStore.init('app_s');
    const session = sessionStore.createSession('oc_owner_dm', 'om_first', 'first', 'p2p', 'chat');
    Object.assign(session, { larkAppId: 'app_s', ownerOpenId: 'ou_owner', creatorOpenId: 'ou_owner' });
    sessionStore.updateSession(session);
    const opening = sessionManager.buildNewTopicCliInput(
      'hello', session.sessionId, 'codex-app', undefined, undefined, undefined, undefined, undefined, undefined, 'zh', undefined,
      { larkAppId: 'app_s', chatId: 'oc_owner_dm', promptInjection: 'none' },
    );
    const followUp = sessionManager.buildFollowUpCliInput('继续', session.sessionId, {
      cliId: 'codex-app', larkAppId: 'app_s', chatId: 'oc_owner_dm', promptInjection: 'none',
    });
    for (const built of [opening, followUp]) {
      expect(built.content).toContain('<botmux_steward chat_id="oc_owner_dm">');
      expect(built.codexAppInput?.text).not.toContain('<botmux_steward');
      expect(built.codexAppInput?.additionalContext?.botmux_role.value).toContain('<botmux_steward chat_id="oc_owner_dm">');
      expect(Object.keys(built.codexAppInput?.additionalContext ?? {})).toEqual(['botmux_role']);
    }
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
