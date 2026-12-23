/**
 * Persistence of the two session-env layers: the bot layer lives in the
 * existing bots.json `env` field (= set) plus `envUnset`; the global layer is
 * config.json `sessionEnv`. Untouched configs keep no trace of either field.
 */
import { promises as fsp, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import * as globalConfig from '../src/global-config.js';

async function freshModules() {
  registry.__testOnly_resetBotRegistry();
  return { registry, store, globalConfig };
}

let dir: string;
let configPath: string;
beforeEach(() => {
  registry.__testOnly_resetBotRegistry();
  dir = mkdtempSync(join(tmpdir(), 'session-env-store-'));
  configPath = join(dir, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'config.json'));
});
afterEach(() => {
  registry.__testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function writeBots(entry: Record<string, unknown> = {}) {
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'app_a', larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: ['ou_owner'], ...entry,
  }], null, 2));
}
const readBot = () => JSON.parse(readFileSync(configPath, 'utf8'))[0];

async function loaded(entry: Record<string, unknown> = {}) {
  writeBots(entry);
  const mods = await freshModules();
  mods.registry.loadBotConfigs().forEach((c: any) => mods.registry.registerBot(c));
  return mods;
}

describe('bot layer (bots.json env + envUnset)', () => {
  it('loads a legacy entry unchanged and without envUnset', async () => {
    const { registry } = await loaded({ env: { ANTHROPIC_BASE_URL: 'https://glm', ANTHROPIC_AUTH_TOKEN: 'tok' } });
    const cfg = registry.getBot('app_a').config;
    expect(cfg.env).toEqual({ ANTHROPIC_BASE_URL: 'https://glm', ANTHROPIC_AUTH_TOKEN: 'tok' });
    expect(cfg.envUnset).toBeUndefined();
  });

  it('normalizes a hand-edited envUnset at load', async () => {
    const { registry } = await loaded({ env: { A: '1' }, envUnset: ['A', 'B', 'PATH', 'BOTMUX_CHAT_ID', 'not valid', 'B'] });
    expect(registry.getBot('app_a').config.envUnset).toEqual(['B']);
  });

  it('applies ops inside the file lock and hot-updates the registry', async () => {
    const { registry, store } = await loaded({ env: { KEEP: 'k', OLD: 'o' }, someFutureField: 1 });
    const [r1, r2] = await Promise.all([
      store.applyBotSessionEnvOps('app_a', [{ op: 'set', key: 'HTTPS_PROXY', value: 'http://p' }]),
      store.applyBotSessionEnvOps('app_a', [{ op: 'unset', key: 'BYTECLOUD_AUTH_AS' }, { op: 'reset', key: 'OLD' }]),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    const saved = readBot();
    expect(saved.env).toEqual({ KEEP: 'k', HTTPS_PROXY: 'http://p' });
    expect(saved.envUnset).toEqual(['BYTECLOUD_AUTH_AS']);
    expect(saved.someFutureField).toBe(1);
    const cfg = registry.getBot('app_a').config;
    expect(cfg.env).toEqual(saved.env);
    expect(cfg.envUnset).toEqual(saved.envUnset);
  });

  it('clearing every entry removes both fields from bots.json', async () => {
    const { registry, store } = await loaded({ env: { A: '1' }, envUnset: ['B'] });
    await store.applyBotSessionEnvOps('app_a', [{ op: 'reset', key: 'A' }, { op: 'reset', key: 'B' }]);
    const saved = readBot();
    expect('env' in saved).toBe(false);
    expect('envUnset' in saved).toBe(false);
    expect(registry.getBot('app_a').config.env).toBeUndefined();
    expect(registry.getBot('app_a').config.envUnset).toBeUndefined();
  });

  it('the Dashboard write path validates with this bot\'s identity lock', async () => {
    const { store } = await loaded();
    // lark tool binding is on by default → ZDOTDIR belongs to the wrapper
    expect(await store.applyBotSessionEnvRequest('app_a', [{ op: 'set', key: 'ZDOTDIR', value: '/z' }]))
      .toEqual({ ok: false, reason: 'reserved_key', key: 'ZDOTDIR' });
    expect('env' in readBot()).toBe(false);
    expect(await store.applyBotSessionEnvRequest('app_a', [{ op: 'unset', key: 'PATH' }]))
      .toEqual({ ok: false, reason: 'unset_forbidden', key: 'PATH' });
    const off = await loaded({ larkToolBinding: false });
    expect((await off.store.applyBotSessionEnvRequest('app_a', [{ op: 'set', key: 'ZDOTDIR', value: '/z' }])).ok).toBe(true);
    expect(readBot().env).toEqual({ ZDOTDIR: '/z' });
  });

  it('persists the exact hosted-proxy port range while keeping other BOTMUX keys reserved', async () => {
    const { registry, store } = await loaded();
    const key = 'BOTMUX_LARK_TOOL_PROXY_PORTS';
    const saved = await store.applyBotSessionEnvRequest('app_a', [
      { op: 'set', key, value: '30000-30019' },
    ]);
    expect(saved.ok).toBe(true);
    expect(readBot().env).toEqual({ [key]: '30000-30019' });
    expect(registry.getBot('app_a').config.env).toEqual({ [key]: '30000-30019' });

    const spec = store.findConfigField('env')!;
    expect(store.coerceConfigValue(spec, `{"${key}":"31000-31019"}`))
      .toEqual({ ok: true, value: { [key]: '31000-31019' } });
    for (const reserved of ['BOTMUX_LARK_TOOL_PROXY_PORT', 'BOTMUX_LARK_TOOL_PROXY_PORTS_EXTRA']) {
      expect(store.coerceConfigValue(spec, `{"${reserved}":"30000-30019"}`))
        .toEqual({ ok: false, reason: 'reserved_env' });
    }
  });

  it('refuses a save that would grow the bot layer past the pane-argv budget', async () => {
    const { store } = await loaded({ larkToolBinding: false });
    expect((await store.applyBotSessionEnvRequest('app_a', [{ op: 'set', key: 'A', value: 'x'.repeat(3000) }])).ok).toBe(true);
    expect(await store.applyBotSessionEnvRequest('app_a', [{ op: 'set', key: 'B', value: 'y'.repeat(3000) }]))
      .toEqual({ ok: false, reason: 'layer_too_large' });
    expect(Object.keys(readBot().env)).toEqual(['A']);
  });

  it('the legacy PUT /api/bots/:id/env path enforces the same pane-argv budget', async () => {
    const { store } = await loaded();
    const big = { BIG: 'x'.repeat(16000) };
    const rejected = await store.applyPerBotEnvChange('app_a', { incoming: big, mode: 'replace' });
    expect(rejected).toEqual({ ok: false, reason: 'layer_too_large' });
    expect('env' in readBot()).toBe(false);
    // a merge that stays within the layer lands normally
    expect((await store.applyPerBotEnvChange('app_a', { incoming: { A: 'v' }, mode: 'merge' })).ok).toBe(true);
    // removing keys (shrinking) is always allowed, even when the layer is over budget
    const { store: preloaded } = await loaded({ env: { BIG: 'x'.repeat(16000) } });
    expect(await preloaded.applyPerBotEnvChange('app_a', { incoming: {}, mode: 'replace' }))
      .toMatchObject({ ok: true });
    expect('env' in readBot()).toBe(false);
  });

  it('the /botconfig set env and envUnset fields enforce the budget too', async () => {
    const { store } = await loaded();
    const envSpec = store.findConfigField('env')!;
    const coercedEnv = store.coerceConfigValue(envSpec, JSON.stringify({ BIG: 'x'.repeat(16000) }));
    expect(coercedEnv.ok).toBe(true);
    expect(await store.applyConfigField('app_a', envSpec, coercedEnv.value))
      .toEqual(expect.objectContaining({ ok: false, reason: 'layer_too_large' }));
    expect('env' in readBot()).toBe(false);

    const unsetSpec = store.findConfigField('envUnset')!;
    // 80 names of 50 bytes each (plus list overhead) > 4 KiB layer budget
    const names = Array.from({ length: 80 }, (_, i) => `REMOVED_VAR_NAME_${i}`.padEnd(50, 'Z'));
    const coercedUnset = store.coerceConfigValue(unsetSpec, names.join(' '));
    expect(coercedUnset.ok).toBe(true);
    expect(await store.applyConfigField('app_a', unsetSpec, coercedUnset.value))
      .toEqual(expect.objectContaining({ ok: false, reason: 'layer_too_large' }));
    expect('envUnset' in readBot()).toBe(false);
    // clearing is a shrink and always allowed
    expect((await store.applyConfigField('app_a', envSpec, null)).ok).toBe(true);
  });

  it('/botconfig envUnset keeps only removable names', async () => {
    const { store } = await loaded();
    const spec = store.findConfigField('envUnset')!;
    const coerced = store.coerceConfigValue(spec, 'BYTECLOUD_AUTH_AS, PATH BOTMUX_X  not-valid HTTPS_PROXY');
    expect(coerced).toEqual({ ok: true, value: ['BYTECLOUD_AUTH_AS', 'HTTPS_PROXY'] });
  });

  it.each(['direct', 'merge', 'ops'] as const)('uses the candidate transport for %s env writes', async (path) => {
    const writeAcp = async (store: any) => path === 'direct'
      ? store.applyConfigField('app_a', store.findConfigField('env')!, { DOUBAO_BOTMUX_TRANSPORT: 'acp' })
      : path === 'merge'
        ? store.applyPerBotEnvChange('app_a', { incoming: { DOUBAO_BOTMUX_TRANSPORT: 'acp' }, mode: 'merge' })
        : store.applyBotSessionEnvOps('app_a', [{ op: 'set', key: 'DOUBAO_BOTMUX_TRANSPORT', value: 'acp' }]);

    const scratch = await loaded({ cliId: 'doubao', sandbox: 'scratch', promptInjection: 'none' });
    expect(await writeAcp(scratch.store)).toMatchObject({ ok: true });
    expect(readBot().env).toEqual({ DOUBAO_BOTMUX_TRANSPORT: 'acp' });
    expect(scratch.registry.getBot('app_a').config.env).toEqual({ DOUBAO_BOTMUX_TRANSPORT: 'acp' });

    const zmx = await loaded({ cliId: 'doubao', backendType: 'zmx', promptInjection: 'none' });
    expect(await writeAcp(zmx.store)).toMatchObject({ ok: false, reason: 'zero_prompt_unsupported' });
    expect(readBot().env).toBeUndefined();
    expect(zmx.registry.getBot('app_a').config.env).toBeUndefined();
  });

  it('rejects an envUnset reset that exposes global ACP on zmx', async () => {
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({
      sessionEnv: { set: { DOUBAO_BOTMUX_TRANSPORT: 'acp' } },
    }));
    const { registry, store } = await loaded({
      cliId: 'doubao', backendType: 'zmx', promptInjection: 'none', envUnset: ['DOUBAO_BOTMUX_TRANSPORT'],
    });
    expect(await store.applyBotSessionEnvOps('app_a', [{ op: 'reset', key: 'DOUBAO_BOTMUX_TRANSPORT' }]))
      .toEqual({ ok: false, reason: 'zero_prompt_unsupported' });
    expect(await store.applyConfigField('app_a', store.findConfigField('envUnset')!, null))
      .toMatchObject({ ok: false, reason: 'zero_prompt_unsupported' });
    expect(readBot().envUnset).toEqual(['DOUBAO_BOTMUX_TRANSPORT']);
    expect(registry.getBot('app_a').config.envUnset).toEqual(['DOUBAO_BOTMUX_TRANSPORT']);
  });

  it('allows unrelated legacy edits and an unset that repairs zmx ACP', async () => {
    const { registry, store } = await loaded({
      cliId: 'doubao', backendType: 'zmx', promptInjection: 'none', env: { DOUBAO_BOTMUX_TRANSPORT: 'acp' },
    });
    expect(await store.applyPerBotEnvChange('app_a', { incoming: { OTHER: 'kept' }, mode: 'merge' }))
      .toMatchObject({ ok: true });
    expect(await store.applyBotSessionEnvOps('app_a', [{ op: 'unset', key: 'DOUBAO_BOTMUX_TRANSPORT' }]))
      .toMatchObject({ ok: true });
    expect(readBot()).toMatchObject({ env: { OTHER: 'kept' }, envUnset: ['DOUBAO_BOTMUX_TRANSPORT'] });
    expect(registry.getBot('app_a').config.envUnset).toEqual(['DOUBAO_BOTMUX_TRANSPORT']);
  });

  it.each([
    ['direct', 'ops'], ['merge', 'direct'], ['ops', 'merge'],
  ] as const)('publishes %s → %s in commit order when the older call resumes last', async (first, second) => {
    const { registry, store } = await loaded({ cliId: 'doubao' });
    const write = (kind: 'direct' | 'merge' | 'ops', value: 'terminal' | 'acp') => {
      if (kind === 'direct') return store.applyConfigField('app_a', store.findConfigField('env')!, { DOUBAO_BOTMUX_TRANSPORT: value });
      if (kind === 'merge') return store.applyPerBotEnvChange('app_a', { incoming: { DOUBAO_BOTMUX_TRANSPORT: value }, mode: 'merge' });
      return store.applyBotSessionEnvOps('app_a', [{ op: 'set', key: 'DOUBAO_BOTMUX_TRANSPORT', value }]);
    };
    const liveTransport = () => registry.getBot('app_a').config.env?.DOUBAO_BOTMUX_TRANSPORT;
    const diskTransport = () => readBot().env?.DOUBAO_BOTMUX_TRANSPORT;

    const realUnlink = fsp.unlink;
    let armed = true;
    let announce!: () => void;
    let resume!: () => void;
    const released = new Promise<void>(resolve => { announce = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    (fsp as any).unlink = async (path: any, ...rest: any[]) => {
      const result = await (realUnlink as any)(path, ...rest);
      // The first lock pathname is really gone; only its async completion waits.
      if (armed && String(path) === `${configPath}.lock`) {
        armed = false;
        announce();
        await gate;
      }
      return result;
    };
    try {
      const older = write(first, 'terminal');
      await released;
      expect(await write(second, 'acp')).toMatchObject({ ok: true });
      expect({ disk: diskTransport(), live: liveTransport() }).toEqual({ disk: 'acp', live: 'acp' });
      resume();
      expect(await older).toMatchObject({ ok: true });
      // An older successful return must not overwrite the newer live generation.
      expect({ disk: diskTransport(), live: liveTransport() }).toEqual({ disk: 'acp', live: 'acp' });
    } finally {
      resume();
      (fsp as any).unlink = realUnlink;
    }
  });

  it('does not apply the Doubao transport gate to another CLI', async () => {
    const { store } = await loaded({ cliId: 'opencode', promptInjection: 'none' });
    expect(await store.applyPerBotEnvChange('app_a', { incoming: { OTHER: 'kept' }, mode: 'merge' }))
      .toMatchObject({ ok: true });
    expect(await store.applyBotSessionEnvOps('app_a', [{ op: 'set', key: 'DOUBAO_BOTMUX_TRANSPORT', value: 'acp' }]))
      .toMatchObject({ ok: true });
  });
});

describe('global layer (config.json sessionEnv)', () => {
  it('writes, reads back normalized, and removes the key when emptied', async () => {
    const { globalConfig } = await freshModules();
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({ lang: 'zh', futureKey: { x: 1 } }));
    globalConfig.applyGlobalSessionEnvOps([
      { op: 'set', key: 'HTTPS_PROXY', value: 'http://g' },
      { op: 'unset', key: 'BYTECLOUD_AUTH_AS' },
    ]);
    const raw = () => JSON.parse(readFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, 'utf8'));
    expect(raw().sessionEnv).toEqual({ set: { HTTPS_PROXY: 'http://g' }, unset: ['BYTECLOUD_AUTH_AS'] });
    expect(raw().futureKey).toEqual({ x: 1 });
    expect(globalConfig.readGlobalConfig().sessionEnv).toEqual({ set: { HTTPS_PROXY: 'http://g' }, unset: ['BYTECLOUD_AUTH_AS'] });
    globalConfig.applyGlobalSessionEnvOps([{ op: 'reset', key: 'HTTPS_PROXY' }, { op: 'reset', key: 'BYTECLOUD_AUTH_AS' }]);
    expect('sessionEnv' in raw()).toBe(false);
    expect(raw().lang).toBe('zh');
  });

  it('refuses a save that would grow the global layer past the budget', async () => {
    const { globalConfig } = await freshModules();
    expect(globalConfig.applyGlobalSessionEnvOps([{ op: 'set', key: 'A', value: 'x'.repeat(3000) }]).ok).toBe(true);
    expect(globalConfig.applyGlobalSessionEnvOps([{ op: 'set', key: 'B', value: 'y'.repeat(3000) }]))
      .toEqual({ ok: false, error: 'layer_too_large' });
    expect(globalConfig.readGlobalConfig().sessionEnv?.set).toEqual({ A: 'x'.repeat(3000) });
  });

  it('validates a global ACP transition against every affected Bot', async () => {
    const { globalConfig } = await freshModules();
    const ops = [{ op: 'set' as const, key: 'DOUBAO_BOTMUX_TRANSPORT', value: 'acp' }];
    expect(globalConfig.applyGlobalSessionEnvOps(ops)).toEqual({ ok: false, error: 'bot_context_required' });

    const zmxBot = { larkAppId: 'app_zmx', cliId: 'doubao', backendType: 'zmx', promptInjection: 'none' };
    expect(globalConfig.applyGlobalSessionEnvOps(ops, {
      botsPath: join(dir, 'bots.json'), loadBots: () => [zmxBot], daemonBackendType: 'pty',
    }))
      .toEqual({ ok: false, error: 'zero_prompt_unsupported' });
    expect(globalConfig.readRawGlobalSessionEnv()).toBeUndefined();

    const accepted = globalConfig.applyGlobalSessionEnvOps(ops, {
      botsPath: join(dir, 'bots.json'),
      loadBots: () => [
        { ...zmxBot, envUnset: ['DOUBAO_BOTMUX_TRANSPORT'] },
        { larkAppId: 'app_scratch', cliId: 'doubao', sandbox: 'scratch' as const, promptInjection: 'none' },
        { larkAppId: 'app_other', cliId: 'opencode', promptInjection: 'none' },
      ],
      daemonBackendType: 'pty',
    });
    expect(accepted.ok).toBe(true);
    expect(globalConfig.readRawGlobalSessionEnv()).toMatchObject({ set: { DOUBAO_BOTMUX_TRANSPORT: 'acp' } });
  });
});
