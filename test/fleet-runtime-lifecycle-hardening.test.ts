import { EventEmitter } from 'node:events';
import { fstatSync, mkdtempSync, openSync, closeSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fleetStopWaitMs,
  restartFleet,
  startBotViaSupervisor,
  startFleetViaSupervisor,
  stopBotViaSupervisor,
  stopFleet,
  waitFleetOnline,
  WECOM_FLEET_EXIT_WAIT_MS,
  type FleetStatus,
} from '../src/core/fleet-runtime.js';
import { enqueueFleetCommand, readFleetCommands } from '../src/core/fleet-command-queue.js';
import type { FleetProcessAttestation } from '../src/core/fleet-process-identity.js';
import type { FleetBotSpec } from '../src/core/fleet-supervisor.js';
import { freshProc, type FleetState } from '../src/core/fleet-supervisor-policy.js';
import { wecomFleetMemberName } from '../src/im/wecom/contract/fleet-member.js';
import { LEGACY_DINGTALK_GATEWAY_KILL_TIMEOUT_MS } from '../src/core/legacy-dingtalk-fleet.js';
import { FLEET_DAEMON_EXIT_SLACK_MS, FLEET_SUCCESSOR_SETTLE_MS } from '../src/core/shutdown-budgets.js';

const tmpDirs: string[] = [];
function makeTmpDir(prefix = 'fleet-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ATTESTED_SUPERVISOR: FleetProcessAttestation = {
  pid: 4242,
  processStart: 'boot-1:1000',
  commandLine: '/opt/botmux __supervisor',
};

const SAMPLE_BOT: FleetBotSpec = {
  name: 'botmux-0',
  appId: 'cli_bot_0',
  botIndex: 0,
};

function makeClock(initialMs = 1_000) {
  let current = initialMs;
  const sleeps: number[] = [];
  return {
    nowMs: () => current,
    sleepMs: (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
    elapsedMs: () => current - initialMs,
    sleeps,
  };
}

function makeStatus(overrides: Partial<FleetStatus> = {}): FleetStatus {
  return {
    supervisorPid: ATTESTED_SUPERVISOR.pid,
    supervisorAlive: true,
    supervisorVerification: 'exact',
    supervisorStartedAt: '2026-01-01T00:00:00Z',
    rows: [],
    ...overrides,
  };
}

describe('timeout normalization and monotonic wait guards', () => {
  it('normalizes non-finite and negative requestedMs in fleetStopWaitMs without losing gateway budgets', () => {
    const wecomState: FleetState = {
      supervisorPid: 100,
      supervisorStartedAt: 'T',
      procs: [freshProc(wecomFleetMemberName('a'.repeat(64)), '', process.pid, 'T')],
    };
    const dingtalkState: FleetState = {
      supervisorPid: 100,
      supervisorStartedAt: 'T',
      procs: [freshProc('dingtalk-0123456789ab', '', process.pid, 'T')],
    };
    const expectedDingtalkBudget =
      LEGACY_DINGTALK_GATEWAY_KILL_TIMEOUT_MS + FLEET_SUCCESSOR_SETTLE_MS + FLEET_DAEMON_EXIT_SLACK_MS;

    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -500]) {
      expect(fleetStopWaitMs(invalid, null)).toBe(0);
      expect(fleetStopWaitMs(invalid, wecomState)).toBe(WECOM_FLEET_EXIT_WAIT_MS);
      expect(fleetStopWaitMs(invalid, dingtalkState)).toBe(expectedDingtalkBudget);
    }
    expect(fleetStopWaitMs(12_345, null)).toBe(12_345);
  });

  it('converges finitely in waitFleetOnline for NaN, Infinity, and negative timeouts', () => {
    const unhealthy = makeStatus({ supervisorAlive: false, supervisorVerification: 'stale', rows: [] });

    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const clock = makeClock();
      const res = waitFleetOnline(['botmux-0'], nonFinite, '/unused/state.json', {
        readStatus: () => unhealthy,
        nowMs: clock.nowMs,
        sleepMs: clock.sleepMs,
      });
      expect(res).toEqual({ healthy: false, online: 0, expected: 1, pending: ['botmux-0'] });
      expect(clock.elapsedMs()).toBe(30_000);
      expect(clock.sleeps.length).toBeGreaterThan(0);
    }

    const negClock = makeClock();
    const negRes = waitFleetOnline(['botmux-0'], -1_000, '/unused/state.json', {
      readStatus: () => unhealthy,
      nowMs: negClock.nowMs,
      sleepMs: negClock.sleepMs,
    });
    expect(negRes).toEqual({ healthy: false, online: 0, expected: 1, pending: ['botmux-0'] });
    expect(negClock.elapsedMs()).toBe(0);
    expect(negClock.sleeps).toEqual([]);
  });

  it('keeps the full default graceful wait in stopFleet when timeoutMs is NaN or Infinity', () => {
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const clock = makeClock();
      const signals: NodeJS.Signals[] = [];
      let sigtermWaitElapsed = -1;
      const res = stopFleet(nonFinite, {
        liveTarget: () => ATTESTED_SUPERVISOR,
        readState: () => null,
        signalProcess: (_target, sig) => {
          signals.push(sig);
          if (sig === 'SIGKILL') sigtermWaitElapsed = clock.elapsedMs();
          return true;
        },
        isSupervisorAlive: () => signals.includes('SIGKILL') ? false : true,
        nowMs: clock.nowMs,
        sleepMs: clock.sleepMs,
      });
      expect(res).toEqual({ action: 'stopped', supervisorPid: ATTESTED_SUPERVISOR.pid });
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(sigtermWaitElapsed).toBe(15_000);
    }
  });

  it('converges finitely in startBotViaSupervisor and stopBotViaSupervisor for NaN and Infinity timeouts', () => {
    const dir = makeTmpDir();
    const commandPath = join(dir, 'fleet-commands.json');

    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const startClock = makeClock();
      const startRes = startBotViaSupervisor(SAMPLE_BOT.appId, () => 'cmd-start', () => 'T', nonFinite, {
        deps: {
          commandPath,
          resolveBot: () => SAMPLE_BOT,
          liveTarget: () => ATTESTED_SUPERVISOR,
          readStatusSnapshot: () => ({ kind: 'ready', status: makeStatus({ rows: [] }) }),
          signalProcess: () => true,
          nowMs: startClock.nowMs,
          sleepMs: startClock.sleepMs,
        },
      });
      expect(startRes).toMatchObject({ ok: false, reason: 'timeout', name: SAMPLE_BOT.name });
      expect(startClock.elapsedMs()).toBe(30_000);

      const stopClock = makeClock();
      const stopRes = stopBotViaSupervisor(SAMPLE_BOT.appId, () => 'cmd-stop', () => 'T', nonFinite, {
        commandPath,
        resolveBot: () => SAMPLE_BOT,
        liveTarget: () => ATTESTED_SUPERVISOR,
        readStatusSnapshot: () => ({
          kind: 'ready',
          status: makeStatus({
            rows: [{
              name: SAMPLE_BOT.name,
              appId: SAMPLE_BOT.appId,
              pid: 5555,
              status: 'online',
              alive: true,
              restarts: 0,
              lastExitCode: null,
              startedAt: 'T',
            }],
          }),
        }),
        signalProcess: () => true,
        nowMs: stopClock.nowMs,
        sleepMs: stopClock.sleepMs,
      });
      expect(stopRes).toMatchObject({ ok: false, reason: 'timeout', name: SAMPLE_BOT.name });
      expect(stopClock.elapsedMs()).toBe(15_000);
    }
  });
});

describe('stopFleet SIGKILL settle window and restartFleet timeout guard', () => {
  it('waits across the SIGKILL settle window and reports stopped when the supervisor exits after 2 polls', () => {
    const clock = makeClock();
    const signals: NodeJS.Signals[] = [];
    let checksAfterSigkill = 0;

    const result = stopFleet(200, {
      liveTarget: () => ATTESTED_SUPERVISOR,
      readState: () => null,
      signalProcess: (_target, sig) => {
        signals.push(sig);
        return true;
      },
      isSupervisorAlive: () => {
        if (!signals.includes('SIGKILL')) return true;
        checksAfterSigkill += 1;
        // Still terminating on the immediate check and first settle poll; reaped on check 3.
        return checksAfterSigkill <= 2;
      },
      nowMs: clock.nowMs,
      sleepMs: clock.sleepMs,
    });

    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(result).toEqual({ action: 'stopped', supervisorPid: ATTESTED_SUPERVISOR.pid });
    expect(checksAfterSigkill).toBe(3);
    expect(clock.elapsedMs()).toBe(300); // 200ms SIGTERM window + 2 * 50ms SIGKILL polls
  });

  it('returns stopped immediately when SIGKILL reports the supervisor already exited in the race window', () => {
    const clock = makeClock();
    const signals: NodeJS.Signals[] = [];

    const result = stopFleet(100, {
      liveTarget: () => ATTESTED_SUPERVISOR,
      readState: () => null,
      signalProcess: (_target, sig) => {
        signals.push(sig);
        return sig === 'SIGTERM';
      },
      isSupervisorAlive: () => true,
      nowMs: clock.nowMs,
      sleepMs: clock.sleepMs,
    });

    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(result).toEqual({ action: 'stopped', supervisorPid: ATTESTED_SUPERVISOR.pid });
    expect(clock.elapsedMs()).toBe(100);
  });

  it('reports timeout only after exhausting the SIGKILL settle budget on an unkillable supervisor', () => {
    const clock = makeClock();
    const signals: NodeJS.Signals[] = [];

    const result = stopFleet(100, {
      liveTarget: () => ATTESTED_SUPERVISOR,
      readState: () => null,
      signalProcess: (_target, sig) => {
        signals.push(sig);
        return true;
      },
      isSupervisorAlive: () => true,
      nowMs: clock.nowMs,
      sleepMs: clock.sleepMs,
    });

    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(result).toEqual({ action: 'timeout', supervisorPid: ATTESTED_SUPERVISOR.pid });
    expect(clock.elapsedMs()).toBe(2_100); // 100ms SIGTERM + 2000ms SIGKILL settle
  });

  it('refuses to clear commands or call startFleetViaSupervisor when stopFleet times out', () => {
    const clearPendingCommands = vi.fn(() => 0);
    const startFleet = vi.fn(() => ({ action: 'started' as const, supervisorPid: 9999, botCount: 2 }));

    const result = restartFleet({ timeoutMs: 1_000, refreshPersistedEnv: true }, {
      stopFleet: () => ({ action: 'timeout', supervisorPid: 4242 }),
      clearPendingCommands,
      startFleet,
      resolveBots: () => [SAMPLE_BOT, { name: 'botmux-1', appId: 'cli_bot_1', botIndex: 1 }],
    });

    expect(result).toEqual({
      stop: { action: 'timeout', supervisorPid: 4242 },
      start: { action: 'already-running', supervisorPid: 4242, botCount: 2 },
    });
    expect(clearPendingCommands).not.toHaveBeenCalled();
    expect(startFleet).not.toHaveBeenCalled();
  });

  it('clears pending bot commands and starts a fresh supervisor once stopFleet succeeds', () => {
    const dir = makeTmpDir();
    const commandPath = join(dir, 'fleet-commands.json');
    enqueueFleetCommand(commandPath, {
      id: 'stale-stop',
      op: 'stop-bot',
      name: SAMPLE_BOT.name,
      appId: SAMPLE_BOT.appId,
      botIndex: SAMPLE_BOT.botIndex,
      at: 'T',
    });
    const startFleet = vi.fn(() => ({ action: 'started' as const, supervisorPid: 8888, botCount: 1 }));

    const result = restartFleet({ timeoutMs: 1_000, refreshPersistedEnv: true }, {
      commandPath,
      stopFleet: () => ({ action: 'stopped', supervisorPid: 4242 }),
      startFleet,
    });

    expect(result).toEqual({
      stop: { action: 'stopped', supervisorPid: 4242 },
      start: { action: 'started', supervisorPid: 8888, botCount: 1 },
    });
    expect(readFleetCommands(commandPath)).toEqual([]);
    expect(startFleet).toHaveBeenCalledOnce();
    expect(startFleet).toHaveBeenCalledWith(expect.objectContaining({ refreshPersistedEnv: true }));
  });
});

describe('stopBotViaSupervisor snapshot validation and false-positive elimination', () => {
  it('never short-circuits as already-stopped on unreadable/missing snapshots, unverified supervisor, or stopped-but-alive rows', () => {
    const cases: Array<{ label: string; snapshot: ReturnType<typeof makeSnapshot> }> = [
      { label: 'unreadable snapshot', snapshot: makeSnapshot('unreadable', makeStatus({ supervisorAlive: false, rows: [] })) },
      { label: 'missing snapshot', snapshot: makeSnapshot('missing', makeStatus({ supervisorAlive: false, rows: [] })) },
      { label: 'stale supervisor with empty rows', snapshot: makeSnapshot('ready', makeStatus({ supervisorAlive: false, rows: [] })) },
      {
        label: 'stopped row whose pid is still alive',
        snapshot: makeSnapshot('ready', makeStatus({
          supervisorAlive: true,
          rows: [{
            name: SAMPLE_BOT.name,
            appId: SAMPLE_BOT.appId,
            pid: 5151,
            status: 'stopped',
            alive: true,
            restarts: 0,
            lastExitCode: 0,
            startedAt: 'T',
          }],
        })),
      },
    ];

    for (const testCase of cases) {
      const dir = makeTmpDir();
      const commandPath = join(dir, 'fleet-commands.json');
      const signalProcess = vi.fn(() => true);
      const clock = makeClock();

      const res = stopBotViaSupervisor(SAMPLE_BOT.appId, () => 'stop-1', () => 'T', 300, {
        commandPath,
        resolveBot: () => SAMPLE_BOT,
        liveTarget: () => ATTESTED_SUPERVISOR,
        readStatusSnapshot: () => testCase.snapshot,
        signalProcess,
        nowMs: clock.nowMs,
        sleepMs: clock.sleepMs,
      });

      expect(res, testCase.label).toMatchObject({ ok: false, reason: 'timeout', name: SAMPLE_BOT.name });
      expect(signalProcess, testCase.label).toHaveBeenCalledWith(ATTESTED_SUPERVISOR, 'SIGHUP');
      expect(readFleetCommands(commandPath), testCase.label).toMatchObject([
        { id: 'stop-1', op: 'stop-bot', appId: SAMPLE_BOT.appId },
      ]);
    }
  });

  it('ignores transient corrupt snapshots during polling and succeeds only once a healthy snapshot confirms stopped + !alive', () => {
    const dir = makeTmpDir();
    const commandPath = join(dir, 'fleet-commands.json');
    const clock = makeClock();

    const snapshots = [
      // Entry snapshot: online and alive
      makeSnapshot('ready', makeStatus({
        rows: [{
          name: SAMPLE_BOT.name, appId: SAMPLE_BOT.appId, pid: 7001,
          status: 'online', alive: true, restarts: 0, lastExitCode: null, startedAt: 'T',
        }],
      })),
      // Poll 1: transient corrupt/unreadable fleet-state.json (rows: []) — must NOT false-stop!
      makeSnapshot('unreadable', makeStatus({ supervisorAlive: false, rows: [] })),
      // Poll 2: supervisor temporarily unverifiable — must NOT false-stop!
      makeSnapshot('ready', makeStatus({ supervisorAlive: false, supervisorVerification: 'unverifiable', rows: [] })),
      // Poll 3: marked stopped, but process pid is still alive — must NOT false-stop!
      makeSnapshot('ready', makeStatus({
        rows: [{
          name: SAMPLE_BOT.name, appId: SAMPLE_BOT.appId, pid: 7001,
          status: 'stopped', alive: true, restarts: 0, lastExitCode: 0, startedAt: 'T',
        }],
      })),
      // Poll 4: valid healthy snapshot with stopped + !alive -> confirmed stopped!
      makeSnapshot('ready', makeStatus({
        rows: [{
          name: SAMPLE_BOT.name, appId: SAMPLE_BOT.appId, pid: 0,
          status: 'stopped', alive: false, restarts: 0, lastExitCode: 0, startedAt: 'T',
        }],
      })),
    ];
    let reads = 0;

    const res = stopBotViaSupervisor(SAMPLE_BOT.appId, () => 'stop-2', () => 'T', 1_000, {
      commandPath,
      resolveBot: () => SAMPLE_BOT,
      liveTarget: () => ATTESTED_SUPERVISOR,
      readStatusSnapshot: () => snapshots[Math.min(reads++, snapshots.length - 1)],
      signalProcess: () => true,
      nowMs: clock.nowMs,
      sleepMs: clock.sleepMs,
    });

    expect(res).toEqual({ ok: true, state: 'stopped', name: SAMPLE_BOT.name });
    expect(reads).toBe(5);
    expect(clock.sleeps).toEqual([150, 150, 150]);
  });

  it('still short-circuits as already-stopped when a ready live-supervisor snapshot confirms stopped + !alive', () => {
    const dir = makeTmpDir();
    const commandPath = join(dir, 'fleet-commands.json');
    const signalProcess = vi.fn(() => true);

    const res = stopBotViaSupervisor(SAMPLE_BOT.appId, () => 'stop-3', () => 'T', 500, {
      commandPath,
      resolveBot: () => SAMPLE_BOT,
      liveTarget: () => ATTESTED_SUPERVISOR,
      readStatusSnapshot: () => makeSnapshot('ready', makeStatus({
        rows: [{
          name: SAMPLE_BOT.name, appId: SAMPLE_BOT.appId, pid: 0,
          status: 'stopped', alive: false, restarts: 0, lastExitCode: 0, startedAt: 'T',
        }],
      })),
      signalProcess,
    });

    expect(res).toEqual({ ok: true, state: 'already-stopped', name: SAMPLE_BOT.name });
    expect(signalProcess).not.toHaveBeenCalled();
    expect(readFleetCommands(commandPath)).toEqual([]);
  });
});

describe('startBotViaSupervisor supervisor verification and command withdrawal', () => {
  it('withdraws the queued start-bot command from disk when SIGHUP delivery fails', () => {
    const dir = makeTmpDir();
    const commandPath = join(dir, 'fleet-commands.json');
    // Seed an unrelated bot command to ensure withdrawal only removes our commandId.
    enqueueFleetCommand(commandPath, {
      id: 'other-bot-cmd',
      op: 'stop-bot',
      name: 'botmux-1',
      appId: 'cli_bot_1',
      botIndex: 1,
      at: 'T',
    });

    const res = startBotViaSupervisor(SAMPLE_BOT.appId, () => 'start-fail-cmd', () => 'T', 500, {
      deps: {
        commandPath,
        resolveBot: () => SAMPLE_BOT,
        liveTarget: () => ATTESTED_SUPERVISOR,
        readStatusSnapshot: () => makeSnapshot('ready', makeStatus({ rows: [] })),
        signalProcess: () => false,
      },
    });

    expect(res).toEqual({
      ok: false,
      reason: 'fleet_down',
      message: 'supervisor 已不在运行',
      name: SAMPLE_BOT.name,
    });
    expect(readFleetCommands(commandPath)).toEqual([
      {
        id: 'other-bot-cmd',
        op: 'stop-bot',
        name: 'botmux-1',
        appId: 'cli_bot_1',
        botIndex: 1,
        at: 'T',
      },
    ]);
  });

  it('refuses the already-online short-circuit when supervisorAlive is false', () => {
    const dir = makeTmpDir();
    const commandPath = join(dir, 'fleet-commands.json');
    const signalProcess = vi.fn(() => true);
    const clock = makeClock();

    let reads = 0;
    const snapshots = [
      // Entry snapshot: stale supervisor even though a row claims online + alive
      makeSnapshot('ready', makeStatus({
        supervisorAlive: false,
        supervisorVerification: 'stale',
        rows: [{
          name: SAMPLE_BOT.name, appId: SAMPLE_BOT.appId, pid: 7777,
          status: 'online', alive: true, restarts: 0, lastExitCode: null, startedAt: 'T',
        }],
      })),
      // Poll 1: still stale supervisor -> must keep waiting
      makeSnapshot('ready', makeStatus({
        supervisorAlive: false,
        supervisorVerification: 'stale',
        rows: [{
          name: SAMPLE_BOT.name, appId: SAMPLE_BOT.appId, pid: 7777,
          status: 'online', alive: true, restarts: 0, lastExitCode: null, startedAt: 'T',
        }],
      })),
      // Poll 2: attested live supervisor confirms bot online + alive
      makeSnapshot('ready', makeStatus({
        supervisorAlive: true,
        supervisorVerification: 'exact',
        rows: [{
          name: SAMPLE_BOT.name, appId: SAMPLE_BOT.appId, pid: 7778,
          status: 'online', alive: true, restarts: 0, lastExitCode: null, startedAt: 'T',
        }],
      })),
    ];

    const res = startBotViaSupervisor(SAMPLE_BOT.appId, () => 'start-verify-cmd', () => 'T', 1_000, {
      deps: {
        commandPath,
        resolveBot: () => SAMPLE_BOT,
        liveTarget: () => ATTESTED_SUPERVISOR,
        readStatusSnapshot: () => snapshots[Math.min(reads++, snapshots.length - 1)],
        signalProcess,
        nowMs: clock.nowMs,
        sleepMs: clock.sleepMs,
      },
    });

    expect(res).toEqual({ ok: true, state: 'started', name: SAMPLE_BOT.name });
    expect(signalProcess).toHaveBeenCalledWith(ATTESTED_SUPERVISOR, 'SIGHUP');
    expect(reads).toBe(3);
  });
});

describe('startFleetViaSupervisor FD cleanup, log permissions, and child error listener', () => {
  it('closes real OS log FDs in parent after spawn, creates 0o600 logs, and guards async child error events', () => {
    const root = makeTmpDir();
    const configDir = join(root, 'config');
    const logDir = join(root, 'logs');
    const openedFds: number[] = [];
    const closedFds: number[] = [];
    const callOrder: string[] = [];

    class FakeChild extends EventEmitter {
      pid = 9191;
      unref = vi.fn();
    }
    const fakeChild = new FakeChild();

    const result = startFleetViaSupervisor({ loginShellPath: null }, {
      configDir,
      logDir,
      resolveBots: () => [SAMPLE_BOT],
      liveSupervisorPid: () => undefined,
      resolveEntrySpawn: () => {
        callOrder.push('resolveEntrySpawn');
        return { command: process.execPath, args: ['__supervisor'] };
      },
      resolveDaemonEnv: () => {
        callOrder.push('resolveDaemonEnv');
        return { PATH: '/usr/bin:/bin', SESSION_DATA_DIR: join(root, 'data') };
      },
      openFd: (path, flags, mode) => {
        callOrder.push(`open:${mode.toString(8)}`);
        const fd = openSync(path, flags, mode);
        openedFds.push(fd);
        return fd;
      },
      closeFd: (fd) => {
        closedFds.push(fd);
        closeSync(fd);
      },
      spawnProcess: () => {
        callOrder.push('spawn');
        return fakeChild;
      },
    });

    expect(result).toEqual({ action: 'started', supervisorPid: 9191, botCount: 1 });
    expect(fakeChild.unref).toHaveBeenCalledOnce();
    // Entry/env resolution runs before opening log FDs; both logs opened with 0o600.
    expect(callOrder).toEqual(['resolveEntrySpawn', 'resolveDaemonEnv', 'open:600', 'open:600', 'spawn']);
    // Both parent FDs were closed in finally, and the OS confirms they are no longer open.
    expect(openedFds).toHaveLength(2);
    expect(closedFds).toEqual(openedFds);
    for (const fd of openedFds) {
      expect(() => fstatSync(fd)).toThrow();
    }
    if (process.platform !== 'win32') {
      expect(statSync(join(logDir, 'supervisor-out.log')).mode & 0o777).toBe(0o600);
      expect(statSync(join(logDir, 'supervisor-err.log')).mode & 0o777).toBe(0o600);
    }
    // Emitting an asynchronous spawn error must NOT throw as an uncaught EventEmitter error.
    expect(() => fakeChild.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))).not.toThrow();
  });

  it('closes the first log FD when opening supervisor-err.log throws', () => {
    const root = makeTmpDir();
    const closedFds: number[] = [];
    let openCalls = 0;

    expect(() => startFleetViaSupervisor({ loginShellPath: null }, {
      configDir: join(root, 'config'),
      logDir: join(root, 'logs'),
      resolveBots: () => [],
      liveSupervisorPid: () => undefined,
      resolveEntrySpawn: () => ({ command: process.execPath, args: ['__supervisor'] }),
      resolveDaemonEnv: () => ({ PATH: '/usr/bin:/bin' }),
      openFd: () => {
        openCalls += 1;
        if (openCalls === 1) return 21;
        throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      },
      closeFd: (fd) => closedFds.push(fd),
      spawnProcess: () => { throw new Error('must not reach spawn'); },
    })).toThrow('EMFILE');

    expect(closedFds).toEqual([21]);
  });

  it('closes both log FDs when spawn throws synchronously', () => {
    const root = makeTmpDir();
    const closedFds: number[] = [];
    let nextFd = 31;

    expect(() => startFleetViaSupervisor({ loginShellPath: null }, {
      configDir: join(root, 'config'),
      logDir: join(root, 'logs'),
      resolveBots: () => [],
      liveSupervisorPid: () => undefined,
      resolveEntrySpawn: () => ({ command: process.execPath, args: ['__supervisor'] }),
      resolveDaemonEnv: () => ({ PATH: '/usr/bin:/bin' }),
      openFd: () => nextFd++,
      closeFd: (fd) => closedFds.push(fd),
      spawnProcess: () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    })).toThrow('EACCES');

    expect(closedFds).toEqual([31, 32]);
  });
});

function makeSnapshot(kind: 'ready' | 'missing' | 'unreadable', status: FleetStatus) {
  return { kind, status };
}
