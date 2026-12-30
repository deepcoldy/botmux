import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { WorkerToDaemon } from '../src/types.js';
import { config } from '../src/config.js';
import { logger } from '../src/utils/logger.js';
import * as botRegistry from '../src/bot-registry.js';
import { registerBot, type BotConfig } from '../src/bot-registry.js';
import * as larkClient from '../src/im/lark/client.js';
import * as workerBudget from '../src/core/worker-budget.js';
import * as persistentBackend from '../src/core/persistent-backend.js';
import * as sessionController from '../src/core/session-controller.js';
import * as sessionStore from '../src/services/session-store.js';
import { t } from '../src/i18n/index.js';
import { bwrapNamespaceDocUrl } from '../src/core/system-bwrap.js';
import { sandboxNamespaceNotice, startupSandboxGuidance } from '../src/core/system-bwrap-notice.js';
import {
  initWorkerPool,
  setActiveSessionsRegistry,
  forkWorker,
  sendWorkerInput,
  requestSessionRestart,
  withStartupSandboxGuidance,
  __testOnly_resetRestartCoordinator,
  resumeExecutionCapacityQueue,
} from '../src/core/worker-pool.js';

const APP_SBX = 'app_startup_sbx_test';

function makeBotConfig(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    larkAppId: APP_SBX,
    larkAppSecret: 'sec',
    cliId: 'claude-code',
    ...overrides,
  } as BotConfig;
}

function makeWorkerChild(): ChildProcess & EventEmitter {
  return Object.assign(new EventEmitter(), {
    killed: false,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn((_msg: unknown, cb?: (err?: Error | null) => void) => {
      cb?.(null);
      return true;
    }),
    kill: vi.fn(() => true),
    pid: 47210,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  }) as unknown as ChildProcess & EventEmitter;
}

async function drainAsync(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('CLI startup circuit bwrap namespace and frozen-sandbox guidance', () => {
  const sessions = new Map<string, DaemonSession>();
  let dataDir: string;
  let originalDataDir: string;
  let prevEnvSandbox: string | undefined;
  let replies: string[];
  let cardPatches: Array<{ messageId: string; content: string }>;
  let warnLogs: string[];

  beforeEach(() => {
    prevEnvSandbox = process.env.BOTMUX_SANDBOX;
    delete process.env.BOTMUX_SANDBOX;
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-startup-sbx-'));
    originalDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    sessions.clear();
    replies = [];
    cardPatches = [];
    warnLogs = [];
    __testOnly_resetRestartCoordinator();
    for (const level of ['info', 'error', 'debug'] as const) {
      vi.spyOn(logger, level).mockImplementation(() => undefined);
    }
    vi.spyOn(logger, 'warn').mockImplementation((...args: unknown[]) => {
      warnLogs.push(args.map(String).join(' '));
    });
    vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue({
      allowed: true,
      reasons: [],
      pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] },
      policy: {},
    } as never);
    vi.spyOn(persistentBackend, 'probePersistentBackendTarget').mockReturnValue('missing' as const);
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(undefined);
    vi.spyOn(larkClient, 'updateMessage').mockImplementation(async (_appId, messageId, content) => {
      cardPatches.push({ messageId, content });
    });
    vi.spyOn(larkClient, 'addReaction').mockResolvedValue('reaction_1');
    vi.spyOn(larkClient, 'removeReaction').mockResolvedValue(undefined);
    vi.spyOn(botRegistry, 'getBotClient').mockReturnValue({
      request: vi.fn(async () => ({ code: 0, data: {} })),
    } as any);

    registerBot(makeBotConfig({ sandbox: 'oncall' }));
    sessionStore.init(APP_SBX);
    initWorkerPool({
      larkAppId: APP_SBX,
      sessionReply: async (_anchor: string, content: string) => {
        replies.push(content);
        return `om_reply_${replies.length}`;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);
    setActiveSessionsRegistry(sessions);
    resumeExecutionCapacityQueue();
  });

  afterEach(() => {
    if (prevEnvSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
    else process.env.BOTMUX_SANDBOX = prevEnvSandbox;
    setActiveSessionsRegistry(undefined);
    __testOnly_resetRestartCoordinator();
    config.session.dataDir = originalDataDir;
    sessionStore.init(APP_SBX);
    rmSync(dataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function createSession(
    sandbox?: boolean | 'off' | 'readonly' | 'oncall' | 'scratch',
    backendType = 'tmux',
  ): DaemonSession {
    const session = sessionStore.createSession('oc_sbx_chat', 'om_sbx_root', 'sandbox startup test', 'group', 'thread');
    session.larkAppId = APP_SBX;
    session.cliId = backendType === 'remote-runner' ? 'remote-runner' : 'claude-code';
    session.backendType = backendType;
    if (sandbox !== undefined) {
      session.sandbox = sandbox;
    }
    sessionStore.updateSession(session);
    const ds = {
      session,
      worker: null,
      larkAppId: APP_SBX,
      chatId: 'oc_sbx_chat',
      chatType: 'group',
      scope: 'thread',
      workerPort: null,
      workerToken: null,
      hasHistory: false,
      streamCardId: 'om_starting_card',
      streamCardNonce: 'nonce_sbx',
      lastScreenStatus: 'starting',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
    } as DaemonSession;
    sessions.set(activeSessionKey(ds), ds);
    return ds;
  }

  it('surfaces bwrap namespace diagnosis, drifted frozen-sandbox guidance, and re-notifies if a parked retry fails via error', async () => {
    const ds = createSession('oncall');
    registerBot(makeBotConfig({ sandbox: 'oncall' }));
    const worker = makeWorkerChild();
    vi.spyOn(await import('../src/core/self-spawn.js'), 'spawnWorker').mockReturnValue(worker);
    forkWorker(ds, 'run task', { turnId: 'om_turn_1' });

    for (let attempt = 1; attempt <= 2; attempt++) {
      worker.emit('message', {
        type: 'claude_exit',
        code: 1,
        startupFailure: true,
        turnId: 'om_turn_1',
        logTail: 'PRIVATE_ENV_TOKEN_DO_NOT_LEAK',
        sandboxNamespace: 'user',
      } satisfies WorkerToDaemon);
      await drainAsync(6);
    }

    await drainAsync(15);

    expect(warnLogs.some(line => line.includes('hint=sandbox_namespace'))).toBe(true);
    expect(ds.cliStartupFailureReason).toContain(sandboxNamespaceNotice('user', 'zh'));
    expect(ds.cliStartupFailureReason).toContain(bwrapNamespaceDocUrl('zh'));
    expect(ds.cliStartupFailureReason).toContain('白名单隔离');
    expect(replies).toHaveLength(1);
    expect(replies[0]).not.toContain('PRIVATE_ENV_TOKEN_DO_NOT_LEAK');
    expect(JSON.stringify(cardPatches)).not.toContain('PRIVATE_ENV_TOKEN_DO_NOT_LEAK');

    // Operator disables sandbox in Dashboard, then retries in the same parked topic;
    // the parked worker's respawn fails synchronously via IPC `error` (<1s bwrap exit).
    registerBot(makeBotConfig({ sandbox: 'off' }));
    expect(sendWorkerInput(ds, 'retry after dashboard toggle', 'om_turn_2')).toBe(true);
    expect(ds.cliStartupFailureReason).toBeUndefined();

    worker.emit('message', {
      type: 'error',
      message: 'sh 执行失败（退出码 1），完整命令只写入本机日志',
      turnId: 'om_turn_2',
      sandboxNamespace: 'user',
    } satisfies WorkerToDaemon);
    await drainAsync(15);

    expect(replies).toHaveLength(2);
    expect(replies[1]).toContain(sandboxNamespaceNotice('user', 'zh'));
    expect(replies[1]).toContain('白名单隔离');
    expect(replies[1]).toContain('关闭');
    expect(replies[1]).toContain('/close');
    expect(ds.cliStartupFailureReason).toContain('关闭');
  });

  it('adds pinned-sandbox guidance on fatal error paths for scratch sessions, and omits local sandbox guidance on remote backends', async () => {
    const ds = createSession('scratch');
    registerBot(makeBotConfig({ sandbox: 'scratch' }));
    const worker = makeWorkerChild();
    vi.spyOn(await import('../src/core/self-spawn.js'), 'spawnWorker').mockReturnValue(worker);
    forkWorker(ds, 'run scratch task', { turnId: 'om_turn_scratch' });

    worker.emit('message', {
      type: 'error',
      message: 'sh 执行失败（退出码 1），完整命令只写入本机日志',
      turnId: 'om_turn_scratch',
      sandboxNamespace: 'pid',
    } satisfies WorkerToDaemon);

    await drainAsync(15);

    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain(sandboxNamespaceNotice('pid', 'zh'));
    expect(replies[0]).toContain('scratch');
    expect(replies[0]).toContain('/close');

    // Off-box remote-runner sessions bypass local bwrap even when botCfg.sandbox is 'oncall'
    replies = [];
    registerBot(makeBotConfig({ cliId: 'remote-runner', backendType: 'remote-runner', sandbox: 'oncall' }));
    const remoteDs = createSession('oncall', 'remote-runner');
    const remoteWorker = makeWorkerChild();
    vi.spyOn(await import('../src/core/self-spawn.js'), 'spawnWorker').mockReturnValue(remoteWorker);
    forkWorker(remoteDs, 'run remote task', { turnId: 'om_turn_remote' });

    remoteWorker.emit('message', {
      type: 'error',
      message: 'remote session does not match durable state',
      turnId: 'om_turn_remote',
    } satisfies WorkerToDaemon);
    await drainAsync(15);

    expect(replies).toHaveLength(1);
    expect(replies[0]).not.toContain('已固定文件沙盒');
  });

  it('reports BOTMUX_SANDBOX env force instead of Dashboard /close advice when BOTMUX_SANDBOX is active', async () => {
    process.env.BOTMUX_SANDBOX = 'scratch';
    expect(
      startupSandboxGuidance({
        frozenSandbox: 'off',
        botCfg: { sandbox: 'off' },
        envSandbox: process.env.BOTMUX_SANDBOX,
        locale: 'zh',
      }),
    ).toContain('BOTMUX_SANDBOX');
    expect(
      startupSandboxGuidance({
        frozenSandbox: 'oncall',
        botCfg: { sandbox: 'off' },
        envSandbox: '1',
        locale: 'en',
      }),
    ).toContain('BOTMUX_SANDBOX');

    registerBot(makeBotConfig({ sandbox: 'off' }));
    const ds = createSession('off');
    const worker = makeWorkerChild();
    vi.spyOn(await import('../src/core/self-spawn.js'), 'spawnWorker').mockReturnValue(worker);
    forkWorker(ds, 'run env forced task', { turnId: 'om_turn_env' });

    for (let attempt = 1; attempt <= 2; attempt++) {
      worker.emit('message', {
        type: 'claude_exit',
        code: 1,
        startupFailure: true,
        turnId: 'om_turn_env',
      } satisfies WorkerToDaemon);
      await drainAsync(5);
    }
    await drainAsync(12);

    expect(ds.cliStartupFailureReason).toContain('BOTMUX_SANDBOX');
    expect(ds.cliStartupFailureReason).toContain('scratch');
  });

  it('keeps unsandboxed or readonly startup circuit notices byte-identical to baseline', async () => {
    registerBot(makeBotConfig({ sandbox: 'off' }));
    for (const mode of [undefined, 'off', 'readonly'] as const) {
      replies = [];
      const ds = createSession(mode);
      const worker = makeWorkerChild();
      vi.spyOn(await import('../src/core/self-spawn.js'), 'spawnWorker').mockReturnValue(worker);
      forkWorker(ds, 'run plain task', { turnId: 'om_turn_plain' });

      for (let attempt = 1; attempt <= 2; attempt++) {
        worker.emit('message', {
          type: 'claude_exit',
          code: 1,
          startupFailure: true,
          turnId: 'om_turn_plain',
        } satisfies WorkerToDaemon);
        await drainAsync(5);
      }
      await drainAsync(12);

      const expectedReason = t('worker.startup_circuit_stopped', { cliName: 'Claude', code: 1 }, 'zh');
      expect(ds.cliStartupFailureReason).toBe(expectedReason);
    }
  });

  it('renders localized English bwrap and drifted frozen-sandbox guidance when bot lang is en', async () => {
    const ds = createSession('oncall');
    registerBot(makeBotConfig({ lang: 'en', sandbox: 'readonly' }));
    const worker = makeWorkerChild();
    vi.spyOn(await import('../src/core/self-spawn.js'), 'spawnWorker').mockReturnValue(worker);
    forkWorker(ds, 'run en task', { turnId: 'om_turn_en' });

    for (let attempt = 1; attempt <= 2; attempt++) {
      worker.emit('message', {
        type: 'claude_exit',
        code: 1,
        startupFailure: true,
        turnId: 'om_turn_en',
        sandboxNamespace: 'pid',
      } satisfies WorkerToDaemon);
      await drainAsync(5);
    }
    await drainAsync(12);

    expect(ds.cliStartupFailureReason).toContain(sandboxNamespaceNotice('pid', 'en'));
    expect(ds.cliStartupFailureReason).toContain('Allowlist isolation');
    expect(ds.cliStartupFailureReason).toContain('Read-only tools');
    expect(ds.cliStartupFailureReason).toContain('/close');
  });

  it('re-notifies after an explicit restart whose respawn fails early via error', async () => {
    const ds = createSession('oncall');
    registerBot(makeBotConfig({ sandbox: 'oncall' }));
    const worker = makeWorkerChild();
    vi.spyOn(await import('../src/core/self-spawn.js'), 'spawnWorker').mockReturnValue(worker);
    forkWorker(ds, 'run task', { turnId: 'om_turn_1' });

    for (let attempt = 1; attempt <= 2; attempt++) {
      worker.emit('message', {
        type: 'claude_exit',
        code: 1,
        startupFailure: true,
        turnId: 'om_turn_1',
        logTail: 'PRIVATE_ENV_TOKEN_DO_NOT_LEAK',
        sandboxNamespace: 'user',
      } satisfies WorkerToDaemon);
      await drainAsync(6);
    }
    await drainAsync(15);
    expect(replies).toHaveLength(1);

    // An explicit /restart or card restart reuses this worker child and must
    // clear the once-only gate for the new generation's early error.
    expect(requestSessionRestart(ds, { source: 'slash' })).toBeDefined();
    expect(ds.cliStartupFailureReason).toBeUndefined();

    worker.emit('message', {
      type: 'error',
      message: 'sh 执行失败（退出码 1），完整命令只写入本机日志',
      turnId: 'om_turn_2',
      sandboxNamespace: 'user',
    } satisfies WorkerToDaemon);
    await drainAsync(15);

    expect(replies).toHaveLength(2);
    expect(replies[1]).toContain(sandboxNamespaceNotice('user', 'zh'));
    expect(replies[1]).toContain('白名单隔离');
    expect(replies[1]).not.toContain('PRIVATE_ENV_TOKEN_DO_NOT_LEAK');
  });

  it('does not give ineffective /close advice when BOTMUX_SANDBOX is invalid, for every frozen mode', () => {
    for (const frozen of ['oncall', 'scratch'] as const) {
      const guidance = startupSandboxGuidance({
        frozenSandbox: frozen,
        botCfg: { sandbox: 'off' },
        envSandbox: 'bogus',
        sandboxNamespace: 'user',
        locale: 'zh',
      });
      expect(guidance).toContain('BOTMUX_SANDBOX');
      expect(guidance).toContain('bogus');
      expect(guidance).toContain(sandboxNamespaceNotice('user', 'zh'));
      // The frozen/close remedy cannot fix a daemon-wide invalid force value.
      expect(guidance).not.toContain('/close');
      expect(guidance).not.toContain('已固定文件沙盒');
    }

    // A remote backend never resolves the local sandbox env force.
    const remote = startupSandboxGuidance({
      frozenSandbox: 'oncall',
      botCfg: { sandbox: 'oncall' },
      envSandbox: 'bogus',
      localSandboxEligible: false,
      locale: 'zh',
    });
    expect(remote).toBeUndefined();
  });

  it('surfaces legacy readIsolation as the active generation mode with its own remedy', () => {
    const guidance = startupSandboxGuidance({
      frozenSandbox: 'off',
      effectiveSandboxMode: 'oncall',
      generationReadIsolation: true,
      botCfg: { readIsolation: true },
      locale: 'zh',
    });
    expect(guidance).toContain('readIsolation');
    expect(guidance).toContain('白名单隔离');
    expect(guidance).toContain('/close');

    // Without an explicit effective mode the legacy flag still implies oncall.
    const fallback = startupSandboxGuidance({
      frozenSandbox: 'off',
      generationReadIsolation: true,
      botCfg: { readIsolation: true },
      locale: 'en',
    });
    expect(fallback).toContain('readIsolation');
    expect(fallback).toContain('Allowlist isolation');
  });

  it('computes mojo local-sandbox eligibility from the failed init snapshot, not live config', () => {
    const ds = {
      larkAppId: APP_SBX,
      session: { sandbox: 'oncall', backendType: 'mojo' },
      initConfig: {
        backendType: 'mojo',
        sandbox: 'oncall',
        readIsolation: false,
        // Unprovable launcher env keeps the generation locally sandboxed even
        // after the live bot config drops mojo.env.PATH.
        backendConfig: { cloud: true, env: { PATH: '/tmp/launch-only' } },
      },
    } as unknown as DaemonSession;
    registerBot(makeBotConfig({ sandbox: 'off', mojo: { cloud: true } } as Partial<BotConfig>));

    const stillLocal = withStartupSandboxGuidance(ds, makeBotConfig({ sandbox: 'off' }), 'start failed', 'zh');
    expect(stillLocal).toContain('白名单隔离');
    expect(stillLocal).toContain('/close');

    // Reverse drift: the init generation was provably remote (no unprovable env),
    // while the live config later adds an env key that would look local.
    const remoteDs = {
      larkAppId: APP_SBX,
      session: { sandbox: 'oncall', backendType: 'mojo' },
      initConfig: {
        backendType: 'mojo',
        sandbox: 'oncall',
        readIsolation: false,
        backendConfig: { cloud: true },
      },
    } as unknown as DaemonSession;
    registerBot(makeBotConfig({ sandbox: 'oncall', mojo: { cloud: true, env: { PATH: '/live-only' } } } as Partial<BotConfig>));

    const remote = withStartupSandboxGuidance(remoteDs, makeBotConfig({ sandbox: 'oncall' }), 'start failed', 'zh');
    expect(remote).toBe('start failed');
  });

  it('keeps mojo wrapperCli proof tied to the init snapshot across live wrapper drift', () => {
    // Init generation was provably remote and had no wrapper; live config adds
    // one later. The diagnosis must stay remote-only (no local sandbox hint).
    const remoteDs = {
      larkAppId: APP_SBX,
      session: { sandbox: 'oncall', backendType: 'mojo' },
      initConfig: {
        backendType: 'mojo',
        sandbox: 'oncall',
        backendConfig: { cloud: true },
        wrapperCli: undefined,
      },
    } as unknown as DaemonSession;
    registerBot(makeBotConfig({
      sandbox: 'oncall',
      wrapperCli: '/tmp/live-wrapper',
      mojo: { cloud: true },
    } as Partial<BotConfig>));

    const remote = withStartupSandboxGuidance(remoteDs, makeBotConfig({ sandbox: 'oncall' }), 'start failed', 'zh');
    expect(remote).toBe('start failed');

    // Reverse: the init generation carried a wrapper (local execution), and the
    // live config later removes it; the hint must still be emitted.
    const localDs = {
      larkAppId: APP_SBX,
      session: { sandbox: 'oncall', backendType: 'mojo' },
      initConfig: {
        backendType: 'mojo',
        sandbox: 'oncall',
        backendConfig: { cloud: true },
        wrapperCli: '/tmp/launch-wrapper',
      },
    } as unknown as DaemonSession;
    registerBot(makeBotConfig({
      sandbox: 'off',
      mojo: { cloud: true },
    } as Partial<BotConfig>));

    const local = withStartupSandboxGuidance(localDs, makeBotConfig({ sandbox: 'off' }), 'start failed', 'zh');
    expect(local).toContain('白名单隔离');
    expect(local).toContain('/close');
  });

  it('resolves legacy readIsolation from the init snapshot even when session.sandbox is off', () => {
    const ds = {
      larkAppId: APP_SBX,
      session: { sandbox: 'off' },
      initConfig: {
        backendType: 'tmux',
        sandbox: undefined,
        readIsolation: true,
      },
    } as unknown as DaemonSession;
    registerBot(makeBotConfig({ readIsolation: true }));

    const guidance = withStartupSandboxGuidance(ds, makeBotConfig({ readIsolation: true }), 'start failed', 'zh');
    expect(guidance).toContain('readIsolation');
    expect(guidance).toContain('白名单隔离');
  });
});
