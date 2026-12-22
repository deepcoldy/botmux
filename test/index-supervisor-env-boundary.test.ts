import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_REMEDIATOR_LIMITS,
  emptyRemediationState,
  Remediator,
} from '../src/services/bugfix-bot/remediator.js';
import { RestartNotAllowedError } from '../src/services/bugfix-bot/remediation-policy.js';
import { acquireFileLockSync } from '../src/utils/file-lock.js';
import type { BugfixIncident } from '../src/services/bugfix-bot/protocol.js';

const H5_PREFIX = 'BOTMUX_DASHBOARD_FEISHU_H5_';
const FUTURE_H5_KEY = `${H5_PREFIX}FUTURE_ENTRY_TEST`;
const DOTENV_ONLY_KEY = 'BOTMUX_SUPERVISOR_DOTENV_ONLY_TEST';
const KEEP_KEY = 'BOTMUX_SUPERVISOR_ENTRY_KEEP_TEST';
const RESTART_MARKER = 'BOTMUX_INTERNAL_REFRESH_DAEMON_ENV';
const RESTART_FALLBACK = 'BOTMUX_INTERNAL_RESTART_ENV_FALLBACK';

type RestartBot = (botAppId: string, assertAutoAllowed: () => void) => Promise<void>;

const boundary = vi.hoisted(() => ({
  envAtFleetModuleLoad: undefined as NodeJS.ProcessEnv | undefined,
  envAtFleetStart: undefined as NodeJS.ProcessEnv | undefined,
  fleetBots: [] as { name: string; appId: string; botIndex: number }[],
  queuedCommands: [] as unknown[],
  drainFleetCommandsCalls: 0,
  readFleetCommandsCalls: 0,
  drainCommands: undefined as ((commands: unknown[]) => Promise<void>) | undefined,
  restartBot: undefined as RestartBot | undefined,
}));

// Keep the real supervisor entry and its env scrub. Replace only the live fleet
// machinery below that boundary so importing the entry cannot spawn processes
// or write fleet state.
vi.mock('../src/core/fleet-supervisor.js', () => {
  boundary.envAtFleetModuleLoad = { ...process.env };
  return {
    FleetSupervisor: class {
      async stopAll(): Promise<void> {}
      async drainCommands(commands: unknown[]): Promise<void> {
        await boundary.drainCommands?.(commands);
      }
      async reconcileGroup(): Promise<void> {}
      start(): boolean {
        boundary.envAtFleetStart = { ...process.env };
        return true;
      }
    },
  };
});

vi.mock('../src/core/fleet-runtime.js', () => ({
  fleetStatePath: () => '/unused/fleet-state.json',
  fleetDistDir: () => '/unused/dist',
  fleetLogDir: () => '/unused/logs',
  fleetCommandPath: () => '/unused/fleet-commands.json',
  fleetCommandResultsPath: () => '/unused/fleet-command-results.json',
  resolveFleetBots: () => boundary.fleetBots,
  resolveFleetMembers: () => [],
  resolveFleetDaemonEnv: () => ({ ...process.env }),
  resolveWecomGroup: () => ({ members: [], indeterminate: [], notes: [] }),
  fleetDaemonNodeArgs: () => [],
}));

vi.mock('../src/core/fleet-command-queue.js', () => ({
  drainFleetCommands: () => {
    boundary.drainFleetCommandsCalls += 1;
    return boundary.queuedCommands.splice(0);
  },
  readFleetCommands: () => {
    boundary.readFleetCommandsCalls += 1;
    return [...boundary.queuedCommands];
  },
  recordFleetCommandResult: () => {},
}));

// Capture the real entry's restart callback without starting a watcher, timers,
// IPC, or daemon processes. The tests below drive this callback directly.
vi.mock('../src/services/bugfix-bot/supervisor.js', () => ({
  startSupervisorBugfixWatcher: async (opts: { restartBot?: RestartBot }) => {
    boundary.restartBot = opts.restartBot;
    return { start: () => undefined, stop: async () => undefined };
  },
}));

// Run from inside a bot session, the real one would move this test process
// into a fleet scope of the host's user systemd.
vi.mock('../src/core/fleet-scope.js', () => ({
  moveSupervisorIntoFleetScope: () => ({ action: 'kept', unit: 'test.scope' }),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn() },
}));

vi.mock('../src/utils/stdio-epipe-guard.js', () => ({
  installStdioEpipeGuard: vi.fn(),
}));

const originalSignalListeners = new Map(
  (['SIGTERM', 'SIGINT', 'SIGHUP'] as const).map(signal => [signal, new Set(process.listeners(signal))]),
);

afterEach(() => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    const original = originalSignalListeners.get(signal)!;
    for (const listener of process.listeners(signal)) {
      if (!original.has(listener)) process.removeListener(signal, listener);
    }
  }
  for (const key of [
    'BOTMUX_DASHBOARD_FEISHU_H5_APP_ID',
    'BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET',
    FUTURE_H5_KEY,
    DOTENV_ONLY_KEY,
    KEEP_KEY,
    RESTART_MARKER,
    RESTART_FALLBACK,
  ]) delete process.env[key];
  boundary.fleetBots = [];
  boundary.queuedCommands = [];
  boundary.drainFleetCommandsCalls = 0;
  boundary.readFleetCommandsCalls = 0;
  boundary.drainCommands = undefined;
  boundary.restartBot = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('index-supervisor environment boundary', () => {
  it('holds no H5-prefixed value and does not wholesale-load dotenv before fleet startup', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-supervisor-env-'));
    try {
      const configDir = join(home, '.botmux');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, '.env'), [
        'BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET=file-secret',
        `${FUTURE_H5_KEY}=file-future-secret`,
        `${DOTENV_ONLY_KEY}=loaded-only-by-wholesale-dotenv`,
      ].join('\n'));

      vi.stubEnv('HOME', home);
      vi.stubEnv('PATH', '/custom/cli-identity/old.bin:/usr/bin');
      vi.stubEnv('BOTMUX_IDENTITY_BIN', '/custom/cli-identity/old.bin');
      vi.stubEnv('ZDOTDIR', '/custom/cli-identity/old.bin/shell');
      vi.stubEnv('BYTEDCLI_USER_CLOUD_JWT', 'unrelated-turn');
      vi.stubEnv('BOTMUX_DASHBOARD_FEISHU_H5_APP_ID', 'inherited-app-id');
      vi.stubEnv(FUTURE_H5_KEY, 'inherited-future-secret');
      vi.stubEnv(RESTART_MARKER, '1');
      vi.stubEnv(RESTART_FALLBACK, '{"version":1}');
      vi.stubEnv(KEEP_KEY, 'keep');
      boundary.envAtFleetModuleLoad = undefined;
      boundary.envAtFleetStart = undefined;
      vi.resetModules();

      await import('../src/index-supervisor.js');
      await vi.waitFor(() => expect(boundary.envAtFleetStart).toBeDefined());

      const observed = boundary.envAtFleetModuleLoad!;
      expect(Object.keys(observed).filter(key => key.startsWith(H5_PREFIX))).toEqual([]);
      expect(observed[DOTENV_ONLY_KEY]).toBeUndefined();
      expect(observed[RESTART_MARKER]).toBeUndefined();
      expect(observed[RESTART_FALLBACK]).toBeUndefined();
      expect(observed[KEEP_KEY]).toBe('keep');
      expect(observed.PATH).toBe('/usr/bin');
      expect(observed.BOTMUX_IDENTITY_BIN).toBeUndefined();
      expect(observed.ZDOTDIR).toBeUndefined();
      expect(observed.BYTEDCLI_USER_CLOUD_JWT).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps fleet startup operational and preserves malformed legacy DingTalk config', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-supervisor-dingtalk-migration-'));
    try {
      const connection = join(home, '.botmux', 'dingtalk', 'connections', 'a'.repeat(64));
      mkdirSync(connection, { recursive: true });
      const file = join(connection, 'config.json');
      writeFileSync(file, '{legacy-config');
      vi.stubEnv('HOME', home);
      vi.stubEnv('BOTMUX_TOPIC_SEARCH', '0');
      boundary.envAtFleetStart = undefined;
      vi.resetModules();

      await import('../src/index-supervisor.js');
      await vi.waitFor(() => expect(boundary.envAtFleetStart).toBeDefined());
      const { logger } = await import('../src/utils/logger.js');
      await vi.waitFor(() => expect(vi.mocked(logger.warn)).toHaveBeenCalled());
      const warnings = vi.mocked(logger.warn).mock.calls.flat().join('\n');
      expect(warnings).toContain('botmux plugin install @botmux-ai/plugin-dingtalk');
      expect(readFileSync(file, 'utf8')).toBe('{legacy-config');
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

async function bootRestartCallback(): Promise<RestartBot> {
  vi.stubEnv('BOTMUX_BUGFIX_BOT', '1');
  vi.stubEnv('BOTMUX_TOPIC_SEARCH', '1');
  boundary.fleetBots = [{ name: 'botmux-0', appId: 'cli_stuck', botIndex: 0 }];
  boundary.restartBot = undefined;
  vi.resetModules();
  await import('../src/index-supervisor.js');
  await vi.waitFor(() => expect(boundary.restartBot).toBeTypeOf('function'));
  return boundary.restartBot!;
}

describe('index-supervisor automatic restart serialization', () => {
  it('honors auto off while a restart is waiting behind another fleet operation', async () => {
    const drainCalls: unknown[][] = [];
    let releaseFirst!: () => void;
    const firstDrain = new Promise<void>(resolve => { releaseFirst = resolve; });
    boundary.drainCommands = commands => {
      drainCalls.push(commands);
      return drainCalls.length === 1 ? firstDrain : Promise.resolve();
    };
    const restartBot = await bootRestartCallback();
    let allowed = true;
    const assertAutoAllowed = () => {
      if (!allowed) throw new Error('auto off');
    };

    const first = restartBot('cli_stuck', assertAutoAllowed);
    await vi.waitFor(() => expect(drainCalls).toHaveLength(1));
    const second = restartBot('cli_stuck', assertAutoAllowed);
    const secondOutcome = second.then(
      () => ({ status: 'resolved' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    // The second restart was admitted while enabled. Turning the switch off
    // now must still prevent its stop/start commands when the queue reaches it.
    allowed = false;
    releaseFirst();
    await first;

    expect(await secondOutcome).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: expect.stringContaining('auto off') }),
    });
    expect(drainCalls).toHaveLength(1);
  });

  it('rolls back restart budget for queued actions vetoed before execution', async () => {
    const drainCalls: unknown[][] = [];
    let releaseBlocker!: () => void;
    const blockedDrain = new Promise<void>(resolve => { releaseBlocker = resolve; });
    boundary.drainCommands = commands => {
      drainCalls.push(commands);
      return drainCalls.length === 1 ? blockedDrain : Promise.resolve();
    };
    const restartBot = await bootRestartCallback();
    let allowed = true;
    const assertAutoAllowed = () => {
      if (!allowed) throw new RestartNotAllowedError('auto off');
    };
    // Hold the fleet queue with an operation outside this Remediator, then let
    // two automatic restarts queue behind it and allocate their budget records.
    const blocker = restartBot('cli_stuck', () => undefined);
    await vi.waitFor(() => expect(drainCalls).toHaveLength(1));

    const state = emptyRemediationState();
    let persisted: ReturnType<typeof emptyRemediationState> | undefined;
    const remediator = new Remediator({
      now: () => Date.parse('2026-12-10T09:00:00Z'),
      log: () => undefined,
      restartBot: bot => restartBot(bot, assertAutoAllowed),
      runCodeFix: async () => { throw new Error('not used'); },
      onSettled: () => { persisted = structuredClone(state); },
    }, DEFAULT_REMEDIATOR_LIMITS, new AbortController().signal);
    const incident = (id: string): BugfixIncident => ({
      id, category: 'daemon_stalled', disposition: 'notify', ruleId: 'daemon-stalled',
      source: 'supervisor-liveness', botAppId: 'cli_stuck', firstSeenAt: '2026-12-10T09:00:00Z',
      lastSeenAt: '2026-12-10T09:00:00Z', count: 1, samples: ['stalled'],
    });
    expect(remediator.start(state, { action: 'restart_bot', reason: '' }, incident('stall-00000001'), 'sig-1', Date.parse('2026-12-10T09:00:00Z'))).toEqual({ started: true });
    expect(remediator.start(state, { action: 'restart_bot', reason: '' }, incident('stall-00000002'), 'sig-2', Date.parse('2026-12-10T09:00:00Z'))).toEqual({ started: true });
    expect(state.restarts).toHaveLength(2);

    allowed = false;
    releaseBlocker();
    await blocker;
    await remediator.settle();
    const deniedLedgerLength = state.restarts.length;
    const persistedDeniedLedgerLength = persisted?.restarts.length;
    expect(drainCalls).toHaveLength(1);

    // Re-enable: a fresh incident must not trip the two-per-bot breaker on
    // attempts that never issued any stop/start command.
    allowed = true;
    const third = remediator.start(state, { action: 'restart_bot', reason: '' }, incident('stall-00000003'), 'sig-3', Date.parse('2026-12-10T09:00:00Z'));
    await remediator.settle();
    expect(deniedLedgerLength).toBe(0);
    expect(persistedDeniedLedgerLength).toBe(0);
    expect(third).toEqual({ started: true });
    expect(drainCalls).toHaveLength(2);
  });

  it('does not spend restart budget when the fleet lock is never acquired', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-supervisor-lock-budget-'));
    const fleetLockTarget = join(home, '.botmux', 'pm2-fleet-mutation');
    mkdirSync(join(home, '.botmux'), { recursive: true });
    const drainCalls: unknown[][] = [];
    boundary.drainCommands = commands => { drainCalls.push(commands); return Promise.resolve(); };
    vi.stubEnv('HOME', home);
    const restartBot = await bootRestartCallback();
    const lease = acquireFileLockSync(fleetLockTarget);
    const state = emptyRemediationState();
    const remediator = new Remediator({
      now: () => Date.parse('2026-12-10T09:00:00Z'),
      log: () => undefined,
      restartBot: bot => restartBot(bot, () => undefined),
      runCodeFix: async () => { throw new Error('not used'); },
    }, DEFAULT_REMEDIATOR_LIMITS, new AbortController().signal);
    const incident = (id: string): BugfixIncident => ({
      id, category: 'daemon_stalled', disposition: 'notify', ruleId: 'daemon-stalled',
      source: 'supervisor-liveness', botAppId: 'cli_stuck', firstSeenAt: '2026-12-10T09:00:00Z',
      lastSeenAt: '2026-12-10T09:00:00Z', count: 1, samples: ['stalled'],
    });
    try {
      vi.useFakeTimers();
      expect(remediator.start(state, { action: 'restart_bot', reason: '' }, incident('lock-00000001'), 'sig-lock-1', Date.parse('2026-12-10T09:00:00Z'))).toEqual({ started: true });
      expect(remediator.start(state, { action: 'restart_bot', reason: '' }, incident('lock-00000002'), 'sig-lock-2', Date.parse('2026-12-10T09:00:00Z'))).toEqual({ started: true });
      expect(state.restarts).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(6_000);
      await remediator.settle();
      // Both attempts failed before entering the supervisor queue. Neither may
      // consume the two-per-bot circuit-breaker slots.
      expect(drainCalls).toHaveLength(0);
      expect(state.restarts).toHaveLength(0);

      lease.release();
      const third = remediator.start(state, { action: 'restart_bot', reason: '' }, incident('lock-00000003'), 'sig-lock-3', Date.parse('2026-12-10T09:00:00Z'));
      await remediator.settle();
      expect(third).toEqual({ started: true });
      expect(drainCalls).toHaveLength(1);
      expect(state.restarts).toHaveLength(1);
    } finally {
      lease.release();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not release the fleet queue when only the caller-facing 120s wait times out', async () => {
    const drainCalls: unknown[][] = [];
    let releaseFirst!: () => void;
    const firstDrain = new Promise<void>(resolve => { releaseFirst = resolve; });
    boundary.drainCommands = commands => {
      drainCalls.push(commands);
      return drainCalls.length === 1 ? firstDrain : Promise.resolve();
    };
    const restartBot = await bootRestartCallback();
    vi.useFakeTimers();

    const first = restartBot('cli_stuck', () => undefined);
    const firstOutcome = first.then(
      () => ({ status: 'resolved' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    await vi.waitFor(() => expect(drainCalls).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await firstOutcome).toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: expect.stringContaining('restart timed out') }),
    });

    const second = restartBot('cli_stuck', () => undefined);
    const secondOutcome = second.then(
      () => ({ status: 'resolved' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const callsBeforeRealDrainFinished = drainCalls.length;

    // The timed-out caller no longer waits, but its real drain still owns the
    // queue. Finishing it releases the second restart, which may then proceed.
    releaseFirst();
    await vi.waitFor(() => expect(drainCalls).toHaveLength(2));
    expect(await secondOutcome).toEqual({ status: 'resolved' });
    expect(callsBeforeRealDrainFinished).toBe(1);
  });

  it('SIGHUP peeks commands via readFleetCommands instead of pre-emptying the queue before drainCommands (#5004)', async () => {
    const drainCalls: unknown[][] = [];
    let releaseDrain!: () => void;
    const drainBlocked = new Promise<void>(resolve => { releaseDrain = resolve; });
    boundary.drainCommands = commands => {
      drainCalls.push(commands);
      return drainBlocked;
    };
    await bootRestartCallback();
    const stopCmd = { id: 'hup-stop-1', op: 'stop-bot', name: 'botmux-0', appId: 'cli_stuck', botIndex: 0, at: 'T' };
    boundary.queuedCommands = [stopCmd];

    process.emit('SIGHUP');
    await vi.waitFor(() => expect(drainCalls).toHaveLength(1));
    expect(drainCalls[0]).toEqual([stopCmd]);
    // Queue must NOT be pre-emptied via drainFleetCommands before execution finishes.
    expect(boundary.drainFleetCommandsCalls).toBe(0);
    expect(boundary.readFleetCommandsCalls).toBeGreaterThan(0);
    expect(boundary.queuedCommands).toEqual([stopCmd]);

    releaseDrain();
    await Promise.resolve();
  });
});
