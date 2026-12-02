import './helpers/require-fenced-data-dir.js';
import { r5Expect } from './helpers/execution-capacity-r5-expect.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { fenceHomeRootedEnv } from './helpers/fence-home-env.js';
import { r5ChildHome, runR5Child } from './helpers/execution-capacity-r5-child.js';
import { R5_APP, R5_BAD, R5_BOTS, R5_G2, r5BotJson, r5Json } from './helpers/execution-capacity-r5-cases.js';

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
  const row = store.createSession('oc_r5_probe', 'om_r5_birth', 'r5 invalid global probe', 'group', 'thread');
  row.larkAppId = R5_APP;
  row.creatorOpenId = 'ou_origin';
  store.updateSession(row);
  const ds = { session: row, worker: null, larkAppId: R5_APP, chatId: row.chatId, chatType: 'group', scope: 'thread',
    workerPort: null, workerToken: null, hasHistory: false, lastScreenStatus: 'idle', spawnedAt: 1000, lastMessageAt: 1000 } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds);
  return ds;
}
function observed() {
  const state = store.readExecutionCapacityState(R5_APP);
  return { tokens: Object.values(state?.records ?? {}).filter(row => row.token !== undefined).length,
    spawns: spawned.mock.calls.length, ipc: children.reduce((sum, child) => sum + vi.mocked(child.send).mock.calls.length, 0),
    initIpc: children.flatMap(child => vi.mocked(child.send).mock.calls).filter(args => (args[0] as { type?: string }).type === 'init').length };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  dataDir = mkdtempSync(join(process.env.__TEST_DATA_DIR_FENCE!, 'r5-runtime-'));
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
  // local config rather than turn the product RED into an afterEach error.
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(R5_G2));
  invalidateGlobalConfigCache();
  for (const worker of children) {
    Object.assign(worker, { killed: true, exitCode: 0, connected: false });
    worker.emit('exit', 0, null);
  }
  await vi.advanceTimersByTimeAsync(0);
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_r5_fixture', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
  vi.useRealTimers(); vi.unstubAllEnvs(); invalidateGlobalConfigCache();
  rmSync(dataDir, { recursive: true, force: true });
});
function prepare(global: unknown, bot: (typeof R5_BOTS)[number]['config']): DaemonSession {
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(global));
  const [parsed] = parseBotConfigsFromText(r5BotJson(bot));
  registerBot(parsed);
  store.init(R5_APP);
  setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: R5_APP, sessionReply: async () => 'om_r5_fixture', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
  return make();
}

describe('R5 invalid global cannot be cancelled by a legal Bot override', () => {
  for (const bot of R5_BOTS) {
    it(`R5 I fresh reader refuses named capacity error with Bot ${bot.id}`, () => {
      const owned = r5ChildHome(`reader-${bot.id}`);
      try {
        writeFileSync(owned.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({ executionConcurrency: R5_BAD }));
        writeFileSync(owned.env.BOTS_CONFIG!, r5BotJson(bot.config));
        const native = runR5Child('reader', [owned.env.BOTS_CONFIG!], owned.env, `I-reader-${bot.id}`);
        expect(native.error).toBeUndefined(); expect(native.signal).toBeNull();
        r5Expect(native.status, native.stdout + native.stderr).toBe(1);
        r5Expect(native.stdout).toMatch(/"phase":"refused"/);
        r5Expect(native.stderr).toMatch(/executionConcurrency\.totalPerBot/);
        const line = native.stdout.split('\n').find(row => row.startsWith('R5_FRESH_READER '));
        expect(line, native.stdout).toBeDefined();
        expect(JSON.parse(line!.slice('R5_FRESH_READER '.length)).pid).not.toBe(process.pid);
      } finally { rmSync(owned.root, { recursive: true, force: true }); }
    });
    it(`R5 I real fork refuses before token spawn and init IPC with Bot ${bot.id}`, async () => {
      const ds = prepare({ executionConcurrency: R5_BAD }, bot.config);
      let error: unknown;
      try { forkWorker(ds, 'r5-original-opening', 'r5-opening-turn'); } catch (caught) { error = caught; }
      await vi.advanceTimersByTimeAsync(0);
      const actual = observed();
      console.log('R5_REAL_FORK ' + r5Json({ bot: bot.id, error: error instanceof Error ? error.message : error, ...actual }));
      r5Expect(error, 'explicit invalid global must throw before Bot precedence or allocation').toBeInstanceOf(Error);
      r5Expect(String(error)).toMatch(/executionConcurrency\.totalPerBot/);
      r5Expect(actual.tokens).toBe(0); r5Expect(actual.spawns).toBe(0);
      r5Expect(actual.ipc).toBe(0); r5Expect(actual.initIpc).toBe(0);
    });
    it(`R5 P legal global and Bot ${bot.id} retain resolver and real fork semantics`, async () => {
      const ds = prepare(R5_G2, bot.config);
      const p = resolveExecutionConcurrencyPolicy(readGlobalConfig().executionConcurrency, bot.config);
      expect(p).toMatchObject({ enabled: bot.enabled, defaultPerInitiator: bot.defaultPerInitiator,
        totalPerBot: bot.totalPerBot, perInitiator: { ou_special: bot.special, ou_global_only: 1 } });
      expect(forkWorker(ds, 'r5-legal-opening', 'r5-control-turn')).toBe(bot.spawn === 1);
      await vi.advanceTimersByTimeAsync(0);
      const actual = observed();
      console.log('R5_REAL_CONTROL ' + r5Json({ bot: bot.id, policy: p, ...actual }));
      expect(actual.tokens).toBe(bot.token); expect(actual.spawns).toBe(bot.spawn);
      expect(actual.initIpc).toBe(bot.spawn);
    });
  }
  for (const [id, global] of [
    ['unset', {}], ['disabled', { executionConcurrency: { enabled: false } }],
    ['global-null', { executionConcurrency: { enabled: true, defaultPerInitiator: null, totalPerBot: null } }],
    ['global-zero', { executionConcurrency: { enabled: true, defaultPerInitiator: 0, totalPerBot: 0 } }],
  ] as const) {
    it(`R5 P legal ${id} global keeps legacy or zero unlimited behavior`, async () => {
      const ds = prepare(global, undefined);
      const allowed = id !== 'global-zero';
      expect(forkWorker(ds, 'r5-legal-global-opening', 'r5-legal-global-turn')).toBe(allowed);
      await vi.advanceTimersByTimeAsync(0);
      expect(observed()).toMatchObject({ tokens: id === 'global-null' ? 1 : 0, spawns: allowed ? 1 : 0, initIpc: allowed ? 1 : 0 });
    });
  }
});
