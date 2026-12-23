import './helpers/require-fenced-data-dir.js';
import { configExpect } from './helpers/execution-capacity-config-expect.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { fenceHomeRootedEnv } from './helpers/fence-home-env.js';
import { configChildHome, runConfigChild } from './helpers/execution-capacity-config-child.js';
import { CONFIG_APP, CONFIG_BAD, CONFIG_BOTS, CONFIG_G2, configBotJson, configJson } from './helpers/execution-capacity-config-cases.js';

let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const { spawned } = vi.hoisted(() => ({ spawned: vi.fn() }));
// Only external worker I/O and host-memory admission are fixtures. The global
// reader, Bot parser/resolver, worker admission and SQLite journal stay real.
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker: (...args: unknown[]) => spawned(...args),
}));
vi.mock('../src/core/worker-budget.js', async original => ({
  ...await original<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
vi.mock('../src/core/session-controller.js', async original => ({
  ...await original<typeof import('../src/core/session-controller.js')>(), controllerForSession: () => undefined,
}));
import { registerBot, parseBotConfigsFromText } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { readGlobalConfig, invalidateGlobalConfigCache } from '../src/global-config.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { forkWorker, initWorkerPool, setActiveSessionsRegistry } from '../src/core/worker-pool.js';

const sessions = new Map<string, DaemonSession>();
const children: ChildProcess[] = [];
let home: string;
function fakeWorker(): ChildProcess {
  const worker = Object.assign(new EventEmitter(), { pid: 99999999, killed: false, connected: true, exitCode: null,
    signalCode: null, send: vi.fn(() => true), kill: vi.fn(() => true), stdout: new EventEmitter(), stderr: new EventEmitter() }) as unknown as ChildProcess;
  children.push(worker);
  return worker;
}
function make(): DaemonSession {
  const row = store.createSession('oc_config_probe', 'om_config_birth', 'config invalid global probe', 'group', 'thread');
  row.larkAppId = CONFIG_APP;
  row.creatorOpenId = 'ou_origin';
  store.updateSession(row);
  const ds = { session: row, worker: null, larkAppId: CONFIG_APP, chatId: row.chatId, chatType: 'group', scope: 'thread',
    workerPort: null, workerToken: null, hasHistory: false, lastScreenStatus: 'idle', spawnedAt: 1000, lastMessageAt: 1000 } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds);
  return ds;
}
function observed() {
  const state = store.readExecutionCapacityState(CONFIG_APP);
  return { tokens: Object.values(state?.records ?? {}).filter(row => row.token !== undefined).length,
    spawns: spawned.mock.calls.length, ipc: children.reduce((sum, child) => sum + vi.mocked(child.send).mock.calls.length, 0),
    initIpc: children.flatMap(child => vi.mocked(child.send).mock.calls).filter(args => (args[0] as { type?: string }).type === 'init').length };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  dataDir = mkdtempSync(join(process.env.__TEST_DATA_DIR_FENCE!, 'config-runtime-'));
  home = join(dataDir, 'home');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  fenceHomeRootedEnv(home, env);
  env.BOTMUX_GLOBAL_CONFIG_FILE = join(home, 'config.json');
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
    if (process.env[key] !== env[key]) vi.stubEnv(key, env[key]);
  }
  invalidateGlobalConfigCache();
  sessions.clear(); children.splice(0); spawned.mockReset(); spawned.mockImplementation(fakeWorker);
});
afterEach(async () => {
  // Cleanup only after the assertions/receipts; let exit callbacks read a legal
  // local config rather than turn the intended assertion failure into an afterEach error.
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(CONFIG_G2));
  invalidateGlobalConfigCache();
  for (const worker of children) {
    Object.assign(worker, { killed: true, exitCode: 0, connected: false });
    worker.emit('exit', 0, null);
  }
  await vi.advanceTimersByTimeAsync(0);
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_config_fixture', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
  vi.useRealTimers(); vi.unstubAllEnvs(); invalidateGlobalConfigCache();
  rmSync(dataDir, { recursive: true, force: true });
});
function prepare(global: unknown, bot: (typeof CONFIG_BOTS)[number]['config']): DaemonSession {
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(global));
  const [parsed] = parseBotConfigsFromText(configBotJson(bot));
  registerBot(parsed);
  store.init(CONFIG_APP);
  setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: CONFIG_APP, sessionReply: async () => 'om_config_fixture', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
  return make();
}

describe('invalid global cannot be cancelled by a legal Bot override', () => {
  for (const bot of CONFIG_BOTS) {
    it(`fresh reader refuses named capacity error with Bot ${bot.id}`, () => {
      const owned = configChildHome(`reader-${bot.id}`);
      try {
        writeFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({ executionConcurrency: CONFIG_BAD }));
        writeFileSync(owned.env.BOTS_CONFIG!, configBotJson(bot.config));
        const native = runConfigChild('reader', [owned.env.BOTS_CONFIG!], owned.env, `I-reader-${bot.id}`);
        expect(native.error).toBeUndefined(); expect(native.signal).toBeNull();
        configExpect(native.status, native.stdout + native.stderr).toBe(1);
        configExpect(native.stdout).toMatch(/"phase":"refused"/);
        configExpect(native.stderr).toMatch(/executionConcurrency\.totalPerBot/);
        const line = native.stdout.split('\n').find(row => row.startsWith('CONFIG_FRESH_READER '));
        expect(line, native.stdout).toBeDefined();
        expect(JSON.parse(line!.slice('CONFIG_FRESH_READER '.length)).pid).not.toBe(process.pid);
      } finally { rmSync(owned.root, { recursive: true, force: true }); }
    });
    it(`real fork refuses before token spawn and init IPC with Bot ${bot.id}`, async () => {
      const ds = prepare({ executionConcurrency: CONFIG_BAD }, bot.config);
      let error: unknown;
      try { forkWorker(ds, 'config-original-opening', 'config-opening-turn'); } catch (caught) { error = caught; }
      await vi.advanceTimersByTimeAsync(0);
      const actual = observed();
      console.log('CONFIG_REAL_FORK ' + configJson({ bot: bot.id, error: error instanceof Error ? error.message : error, ...actual }));
      configExpect(error, 'explicit invalid global must throw before Bot precedence or allocation').toBeInstanceOf(Error);
      configExpect(String(error)).toMatch(/executionConcurrency\.totalPerBot/);
      configExpect(actual.tokens).toBe(0); configExpect(actual.spawns).toBe(0);
      configExpect(actual.ipc).toBe(0); configExpect(actual.initIpc).toBe(0);
    });
    it(`legal global and Bot ${bot.id} retain resolver and real fork semantics`, async () => {
      const ds = prepare(CONFIG_G2, bot.config);
      const p = resolveExecutionConcurrencyPolicy(readGlobalConfig().executionConcurrency, bot.config);
      expect(p).toMatchObject({ enabled: bot.enabled, defaultPerInitiator: bot.defaultPerInitiator,
        totalPerBot: bot.totalPerBot, perInitiator: { ou_special: bot.special, ou_global_only: 1 } });
      expect(forkWorker(ds, 'config-legal-opening', 'config-control-turn')).toBe(bot.spawn === 1);
      await vi.advanceTimersByTimeAsync(0);
      const actual = observed();
      console.log('CONFIG_REAL_CONTROL ' + configJson({ bot: bot.id, policy: p, ...actual }));
      expect(actual.tokens).toBe(bot.token); expect(actual.spawns).toBe(bot.spawn);
      expect(actual.initIpc).toBe(bot.spawn);
    });
  }
  for (const [id, global] of [
    ['unset', {}], ['disabled', { executionConcurrency: { enabled: false } }],
    ['global-null', { executionConcurrency: { enabled: true, defaultPerInitiator: null, totalPerBot: null } }],
    ['global-zero', { executionConcurrency: { enabled: true, defaultPerInitiator: 0, totalPerBot: 0 } }],
  ] as const) {
    it(`legal ${id} global keeps legacy or zero unlimited behavior`, async () => {
      const ds = prepare(global, undefined);
      const allowed = id !== 'global-zero';
      expect(forkWorker(ds, 'config-legal-global-opening', 'config-legal-global-turn')).toBe(allowed);
      await vi.advanceTimersByTimeAsync(0);
      expect(observed()).toMatchObject({ tokens: id === 'global-null' ? 1 : 0, spawns: allowed ? 1 : 0, initIpc: allowed ? 1 : 0 });
    });
  }
});
