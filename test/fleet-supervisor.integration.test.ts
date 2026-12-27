import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync, realpathSync, unlinkSync } from 'node:fs';
import { spawn, ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
  FleetSupervisor,
  pidAlive,
  shouldMarkFleetProcStoppedAtStart,
  shouldBlockRemovedStaleProcess,
  shouldRetainFleetProcAtStart,
  type FleetBotSpec,
} from '../src/core/fleet-supervisor.js';
import { fleetProcessIdentityRuntime } from '../src/core/fleet-process-identity.js';
import { readFleetDurableProcessIdentity } from '../src/utils/process-identity.js';
import { readFleetState, mutateFleetState } from '../src/core/fleet-state-store.js';
import { resolveTopicIndexSpec, waitFleetOnline } from '../src/core/fleet-runtime.js';
import { sessionTempDir } from '../src/core/session-temp.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { waitForFileContent, waitForJsonFile } from './helpers/wait-for-json-file.js';
import { pathToFileURL } from 'node:url';
import { readTopicStatus } from '../src/services/topic-search/status.js';

const dirs: string[] = [];
const hostProcs: ChildProcess[] = [];
const strayPids: number[] = [];
function tmp(): string { const d = mkdtempSync(join(tmpdir(), 'fleet-sup-')); dirs.push(d); return d; }
/**
 * Queue a pid for SIGKILL at teardown — but ONLY a real one.
 *
 * A stopped/launching proc carries `pid = 0` (fleet-supervisor's markStopped and
 * the reconcile paths all reset it), and several specs read a pid straight out of
 * fleet-state AFTER asserting the bot is stopped. Passing 0 through to
 * `process.kill` is not a harmless no-op: POSIX `kill(0, sig)` signals EVERY
 * process in the CALLER's process group, so the cleanup SIGKILLed vitest itself.
 * That is what made this file die at ~8s with exit 137 (memory flat, no OOM record
 * anywhere — it was never an OOM). Negative pids are worse still: `kill(-N, sig)`
 * targets process GROUP N.
 */
function killLater(pid: number | undefined): void {
  if (typeof pid === 'number' && pid > 0) strayPids.push(pid);
}
afterEach(() => {
  for (const p of hostProcs.splice(0)) { try { p.kill('SIGKILL'); } catch { /* gone */ } }
  // Defence in depth: the guard above is the contract, but a future spec pushing
  // straight into strayPids must not be able to reintroduce the self-kill.
  for (const pid of strayPids.splice(0)) {
    if (pid <= 0) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Build a fake distDir whose index-daemon.js behaves per FLEET_TEST_MODE, so the
 *  supervisor's real `node dist/index-daemon.js` spawn path is exercised. */
function fakeDist(root: string, body: string): string {
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index-daemon.js'), body);
  return dist;
}

const STAY = `
process.on('SIGTERM', () => process.exit(90));
setInterval(() => {}, 1000);
console.log('daemon pid=' + process.pid + ' idx=' + process.env.BOTMUX_BOT_INDEX);
`;

// A PID exists before exec/runtime initialization has finished. In particular,
// sampling a legacy command line that early can see the pre-exec process on
// Linux. Wait for the fixture's post-initialization stdout marker instead.
async function spawnReadyOrphan(args: string[]): Promise<ChildProcess> {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  hostProcs.push(child);
  await new Promise<void>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => finish(new Error('orphan fixture did not become ready')), 5000);
    const onData = (data: Buffer) => {
      output += data.toString();
      if (output.includes('daemon pid=')) finish();
    };
    const onExit = () => finish(new Error('orphan fixture exited before ready'));
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.stdout!.off('data', onData);
      child.off('error', finish);
      child.off('exit', onExit);
      if (error) reject(error); else resolve();
    };
    child.stdout!.on('data', onData);
    child.once('error', finish);
    child.once('exit', onExit);
  });
  return child;
}

function differentStableIdentity(pid: number): string {
  const current = readFleetDurableProcessIdentity(pid);
  if (!current) throw new Error(`cannot read fixture identity for pid ${pid}`);
  return `${current}:recycled`;
}

const bots: FleetBotSpec[] = [
  { name: 'botmux-0', appId: 'cli_a', botIndex: 0 },
  { name: 'botmux-1', appId: 'cli_b', botIndex: 1 },
];

async function waitFor(fn: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (fn()) return true; await delay(50); }
  return fn();
}

describe('FleetSupervisor (live, integration)', () => {
  it('launches the real topic indexer, restarts it after a crash, and stops its child', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json'); const dataDir = join(root, 'data');
    const distDir = fakeDist(root, STAY);
    writeFileSync(join(distDir, 'index-topic-indexer.js'), `import(${JSON.stringify(pathToFileURL(resolve('src/index-topic-indexer.ts')).href)});`);
    const sup = new FleetSupervisor({ statePath, distDir, cwd: process.cwd(), logDir: join(root, 'logs'), daemonNodeArgs: tsRunnerPrefix().prefixArgs,
      daemonEnv: { ...process.env, HOME: root, USERPROFILE: root, SESSION_DATA_DIR: dataDir, BOTMUX_TOPIC_SEARCH: '1' },
      policy: { maxRestarts: 3, restartDelayMs: 20 }, log: () => {} });
    let currentPid = 0;
    try {
      sup.start([resolveTopicIndexSpec()]);
      expect(await waitFor(() => readTopicStatus(dataDir).index.lastSyncAt !== null, 15_000)).toBe(true);
      currentPid = readFleetState(statePath)?.procs[0]?.pid ?? 0; expect(currentPid).toBeGreaterThan(1);
      const original = currentPid; process.kill(original, 'SIGKILL');
      expect(await waitFor(() => {
        const row = readFleetState(statePath)?.procs[0];
        return !!row && row.status === 'online' && row.pid > 1 && row.pid !== original && row.restarts >= 1;
      }, 15_000)).toBe(true);
      currentPid = readFleetState(statePath)?.procs[0]?.pid ?? 0;
    } finally { await sup.stopAll(); }
    expect(await waitFor(() => currentPid > 1 && !pidAlive(currentPid))).toBe(true);
  }, 40_000);

  it('reclaims a legacy topic-index orphan using the topic entry marker', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json'); const distDir = fakeDist(root, STAY);
    writeFileSync(join(distDir, 'index-topic-indexer.js'), STAY);
    const orphan = await spawnReadyOrphan([join(distDir, 'index-topic-indexer.js')]);
    const orphanPid = orphan.pid; if (!orphanPid) throw new Error('orphan failed to spawn');
    mutateFleetState(statePath, () => ({ supervisorPid: 999_999, supervisorStartedAt: 'old', procs: [{
      name: 'topic-index', appId: '', pid: orphanPid, generation: 1, status: 'online', restarts: 0, lastExitCode: null, startedAt: 'old',
    }] }));
    const sup = new FleetSupervisor({ statePath, distDir, daemonEnv: {}, cwd: root, log: () => {} });
    try {
      sup.start([resolveTopicIndexSpec()]);
      expect(await waitFor(() => !pidAlive(orphanPid))).toBe(true);
      expect(await waitFor(() => {
        const row = readFleetState(statePath)?.procs[0];
        return !!row && row.status === 'online' && row.pid > 1 && row.pid !== orphanPid;
      })).toBe(true);
    } finally { await sup.stopAll(); }
  });

  it('retires a removed topic-index orphan when topic search is off', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json'); const distDir = fakeDist(root, STAY);
    writeFileSync(join(distDir, 'index-topic-indexer.js'), STAY);
    const orphan = await spawnReadyOrphan([join(distDir, 'index-topic-indexer.js')]);
    const orphanPid = orphan.pid; if (!orphanPid) throw new Error('orphan failed to spawn');
    mutateFleetState(statePath, () => ({ supervisorPid: 999_999, supervisorStartedAt: 'old', procs: [{
      name: 'topic-index', appId: '', pid: orphanPid, generation: 1, status: 'online', restarts: 0, lastExitCode: null, startedAt: 'old',
    }] }));
    const sup = new FleetSupervisor({ statePath, distDir, daemonEnv: {}, cwd: root, log: () => {} });
    try {
      sup.start([]);
      expect(await waitFor(() => !pidAlive(orphanPid))).toBe(true);
      expect(await waitFor(() => readFleetState(statePath)?.procs.some(row => row.name === 'topic-index') === false)).toBe(true);
    } finally { await sup.stopAll(); }
  });

  it('does not overwrite an unverifiable old App when its process name is reassigned', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const distDir = fakeDist(root, STAY);
    const orphan = await spawnReadyOrphan([join(distDir, 'index-daemon.js')]);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'prior',
      procs: [{ name: 'botmux-shared', appId: 'cli_old', pid: orphan.pid!, generation: 1,
        status: 'online', restarts: 0, lastExitCode: null, startedAt: 'T' }],
    }));
    const spec = { name: 'botmux-shared', appId: 'cli_new', botIndex: 0 };
    const sup = new FleetSupervisor({
      statePath, distDir, daemonEnv: {}, cwd: root, log: () => {},
      processIdentityRuntime: {
        ...fleetProcessIdentityRuntime,
        readIdentity: pid => pid === orphan.pid ? undefined : fleetProcessIdentityRuntime.readIdentity(pid),
      },
    });
    try {
      sup.start([spec]);
      expect(readFleetState(statePath)!.procs).toMatchObject([{ appId: 'cli_old', pid: orphan.pid, status: 'launching' }]);
      expect(waitFleetOnline([spec], 0, statePath).healthy).toBe(false);
      expect(pidAlive(orphan.pid!)).toBe(true);
    } finally { await sup.stopAll(); }
  });

  it.each(['restart', 'stop', 'remove'] as const)('honors %s while a slow orphan retirement overlaps reconcile', async action => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const distDir = fakeDist(root, `
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
console.log('daemon pid=' + process.pid);
`);
    const orphan = await spawnReadyOrphan([join(distDir, 'index-daemon.js')]);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'prior',
      procs: [{ name: 'botmux-old', appId: 'cli_a', pid: orphan.pid!, generation: 1,
        status: 'online', restarts: 0, lastExitCode: null, startedAt: 'T' }],
    }));
    const sup = new FleetSupervisor({ statePath, distDir, daemonEnv: {}, cwd: root, killTimeoutMs: 1000, log: () => {} });
    vi.useFakeTimers();
    try {
      sup.start([{ ...bots[0], name: 'botmux-renamed' }]);
      sup.start([{ ...bots[0], name: 'botmux-renamed-again' }]);
      await vi.advanceTimersByTimeAsync(500);
      expect(waitFleetOnline([{ ...bots[0], name: 'botmux-renamed' }], 0, statePath).healthy).toBe(false);
      expect(readFleetState(statePath)!.procs).toMatchObject([{ pid: orphan.pid, status: 'launching' }]);
      const stopped = action === 'stop'
        ? sup.drainCommands([{ id: 'stop', op: 'stop-bot', name: 'botmux-renamed', appId: 'cli_a', botIndex: 0, at: 'T' }])
        : Promise.resolve();
      if (action === 'remove') sup.start([]);
      const exited = once(orphan, 'exit');
      orphan.kill('SIGKILL');
      await exited;
      await vi.advanceTimersByTimeAsync(2000);
      await stopped;
      const live = readFleetState(statePath)!.procs.filter(p => p.status === 'online' && pidAlive(p.pid));
      expect(live).toHaveLength(action === 'restart' ? 1 : 0);
      if (action === 'restart') expect(live[0].pid).not.toBe(orphan.pid);
    } finally {
      // Flush retirement before dropping fake timers, including assertion
      // failures: otherwise the pending orphan-stop promise cannot settle.
      if (orphan.exitCode === null && orphan.signalCode === null) {
        const exited = once(orphan, 'exit');
        orphan.kill('SIGKILL');
        await exited;
      }
      await vi.advanceTimersByTimeAsync(2000);
      vi.useRealTimers();
      await sup.stopAll();
    }
  });

  it.each(['online', 'launching'] as const)('retires a persisted %s daemon after its config was removed during downtime', async status => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const distDir = fakeDist(root, `
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
console.log('daemon pid=' + process.pid);
`);
    const orphan = await spawnReadyOrphan([join(distDir, 'index-daemon.js')]);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'prior',
      procs: [{ name: 'botmux-removed', appId: 'cli_a', pid: orphan.pid!, generation: 1,
        status, restarts: 0, lastExitCode: null, startedAt: 'T',
        processStart: readFleetDurableProcessIdentity(orphan.pid!) }],
    }));
    const sup = new FleetSupervisor({ statePath, distDir, daemonEnv: {}, cwd: root, killTimeoutMs: 50, log: () => {} });
    try {
      sup.start([]);
      expect(readFleetState(statePath)!.procs).toMatchObject([{ pid: orphan.pid, status: 'launching' }]);
      expect(await waitFor(() => !pidAlive(orphan.pid!))).toBe(true);
      expect(await waitFor(() => (readFleetState(statePath)?.procs.length ?? 0) === 0)).toBe(true);
    } finally { await sup.stopAll(); }
  });

  it.each(['online', 'launching'] as const)('does not signal a removed %s non-daemon member while resuming persisted retirement', async status => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const orphan = await spawnReadyOrphan(['-e', `console.log('daemon pid=' + process.pid); setInterval(() => {}, 1000);`]);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'prior',
      procs: [{ name: 'botmux-plugin-removed', appId: '', pid: orphan.pid!, generation: 1,
        status, restarts: 0, lastExitCode: null, startedAt: 'T',
        processStart: readFleetDurableProcessIdentity(orphan.pid!) }],
    }));
    const sup = new FleetSupervisor({ statePath, distDir: '', daemonEnv: {}, cwd: root, killTimeoutMs: 50, log: () => {} });
    const signals = vi.spyOn(process, 'kill');
    vi.useFakeTimers();
    try {
      sup.start([]);
      await vi.advanceTimersByTimeAsync(150);
      expect(signals.mock.calls.filter(([pid, signal]) => pid === orphan.pid && signal !== 0)).toEqual([]);
      expect(pidAlive(orphan.pid!)).toBe(true);
      expect(readFleetState(statePath)!.procs).toMatchObject([{ name: 'botmux-plugin-removed', status: 'launching', pid: orphan.pid }]);
    } finally { vi.useRealTimers(); signals.mockRestore(); await sup.stopAll(); }
  });

  it.each(['online', 'launching'] as const)('clears a stale %s non-daemon row when its pid was recycled without signaling the unrelated process', async status => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const unrelated = await spawnReadyOrphan(['-e', `console.log('daemon pid=' + process.pid); setInterval(() => {}, 1000);`]);
    mutateFleetState(statePath, () => ({
      supervisorPid: 0, supervisorStartedAt: 'prior',
      procs: [{ name: 'botmux-plugin-recycled', appId: '', pid: unrelated.pid!, generation: 1,
        status, restarts: 0, lastExitCode: null, startedAt: 'T',
        processStart: differentStableIdentity(unrelated.pid!) }],
    }));
    const logs: string[] = [];
    const sup = new FleetSupervisor({ statePath, distDir: '', daemonEnv: {}, cwd: root, killTimeoutMs: 50, log: m => logs.push(m) });
    const signals = vi.spyOn(process, 'kill');
    try {
      sup.start([]);
      expect(await waitFor(() => (readFleetState(statePath)?.procs.length ?? 0) === 0)).toBe(true);
      expect(logs.some(m => m.includes('cannot prove removed'))).toBe(false);
      expect(signals.mock.calls.filter(([pid, signal]) => pid === unrelated.pid && signal !== 0)).toEqual([]);
      expect(pidAlive(unrelated.pid!)).toBe(true);
      await sup.upsertExternal({
        name: 'botmux-plugin-recycled', appId: '', botIndex: -1,
        external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000);'] },
      });
      const row = readFleetState(statePath)!.procs.find(p => p.name === 'botmux-plugin-recycled');
      expect(row?.status).toBe('online');
      expect(row?.pid).toBeGreaterThan(1);
      expect(row?.pid).not.toBe(unrelated.pid);
    } finally { signals.mockRestore(); await sup.stopAll(); }
  });

  it('does not signal a same-birth member whose recorded PID namespace differs', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const unrelated = await spawnReadyOrphan(['-e', `console.log('daemon pid=' + process.pid); setInterval(() => {}, 1000);`, '__daemon']);
    const realKill = process.kill;
    const signals: Array<[number, NodeJS.Signals | number | undefined]> = [];
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 || signal === undefined) return realKill(pid, signal);
      signals.push([pid, signal]);
      return true;
    });
    const logs: string[] = [];
    const sup = new FleetSupervisor({
      statePath, distDir: '', daemonEnv: {}, cwd: root, killTimeoutMs: 50, log: m => logs.push(m),
      processIdentityRuntime: {
        ...fleetProcessIdentityRuntime,
        readPidNamespace: () => 'pid:[current-namespace]',
      },
    });
    try {
      mutateFleetState(statePath, () => ({
        supervisorPid: 0, supervisorStartedAt: 'prior',
        procs: [{
          name: 'botmux-main', appId: 'cli_main', entry: 'daemon', pid: unrelated.pid!, generation: 1,
          status: 'online', restarts: 0, lastExitCode: null, startedAt: 'T',
          processStart: readFleetDurableProcessIdentity(unrelated.pid!),
          pidNamespace: 'pid:[recorded-other-namespace]',
        }],
      }));
      // Same PID and birth identity, but a different recorded namespace. The
      // retirement must reject it as stale rather than signalling the process.
      sup.start([]);
      expect(await waitFor(() => logs.some(m => m.includes('cannot prove removed'))), logs.join('\n')).toBe(true);
      expect(signals.filter(([pid]) => pid === unrelated.pid)).toEqual([]);
      expect(pidAlive(unrelated.pid!)).toBe(true);
    } finally {
      killSpy.mockRestore();
      await sup.stopAll();
      killLater(unrelated.pid!);
    }
  });

  it('keeps a legacy macOS lstart row fail-closed across timezone rendering changes', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const unrelated = await spawnReadyOrphan(['-e', `console.log('daemon pid=' + process.pid); setInterval(() => {}, 1000);`]);
    const recorded = 'Fri Nov 27 20:00:00 2026';
    const afterZoneChange = 'Fri Nov 27 12:00:00 2026';
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const runtime = {
      ...fleetProcessIdentityRuntime,
      readIdentity: (pid: number, recordedProcessStart?: string) => pid === unrelated.pid
        ? afterZoneChange
        : fleetProcessIdentityRuntime.readIdentity(pid, recordedProcessStart),
    };
    mutateFleetState(statePath, () => ({
      supervisorPid: 0, supervisorStartedAt: 'prior',
      procs: [{ name: 'botmux-plugin-legacy-zone', appId: '', pid: unrelated.pid!, generation: 1,
        status: 'online', restarts: 0, lastExitCode: null, startedAt: 'T', processStart: recorded }],
    }));
    const sup = new FleetSupervisor({ statePath, distDir: '', daemonEnv: {}, cwd: root, killTimeoutMs: 20,
      log: () => {}, processIdentityRuntime: runtime });
    const signals = vi.spyOn(process, 'kill');
    try {
      sup.start([]);
      await expect(sup.upsertExternal({
        name: 'botmux-plugin-legacy-zone', appId: '', botIndex: -1,
        external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000);'] },
      })).rejects.toThrow('failed to start');
      expect(readFleetState(statePath)!.procs).toMatchObject([
        { name: 'botmux-plugin-legacy-zone', status: 'launching', pid: unrelated.pid, processStart: recorded },
      ]);
      expect(pidAlive(unrelated.pid!)).toBe(true);
      expect(signals.mock.calls.filter(([pid, signal]) => pid === unrelated.pid && signal !== 0)).toEqual([]);
    } finally {
      signals.mockRestore();
      try { await sup.stopAll(); } finally { platform.mockRestore(); }
    }
  });

  it('pins both synchronous start reconciliation guards independently', () => {
    const proc = { pid: 61, status: 'online' as const, processStart: 'lstart-utc-v1:before' };
    const runtime = {
      readIdentity: () => 'lstart-utc-v1:after',
      readCommandLine: () => undefined,
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };
    expect(shouldRetainFleetProcAtStart(proc, {
      namedSpec: false, matchingSpec: false, ownedOrRetiring: true,
    }, runtime)).toBe(false);
    expect(shouldMarkFleetProcStoppedAtStart(proc, runtime)).toBe(true);

    const sameGeneration = { ...runtime, readIdentity: () => proc.processStart };
    expect(shouldRetainFleetProcAtStart(proc, {
      namedSpec: false, matchingSpec: false, ownedOrRetiring: true,
    }, sameGeneration)).toBe(true);
    expect(shouldMarkFleetProcStoppedAtStart(proc, sameGeneration)).toBe(false);
  });

  it('pins the removed stale-process retirement guard independently', () => {
    const proc = { pid: 61, processStart: 'lstart-utc-v1:before' };
    const recycled = {
      readIdentity: () => 'lstart-utc-v1:after',
      readCommandLine: () => undefined,
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };
    expect(shouldBlockRemovedStaleProcess(proc, { status: 'stale' }, true, recycled)).toBe(false);
    const sameGeneration = { ...recycled, readIdentity: () => proc.processStart };
    expect(shouldBlockRemovedStaleProcess(proc, { status: 'stale' }, true, sameGeneration)).toBe(true);
  });

  it('does not treat a mixed legacy/current identity reading as PID reuse', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      const proc = { pid: 61, status: 'online' as const, processStart: 'lstart-utc-v1:before' };
      const runtime = {
        readIdentity: () => 'Fri Nov 27 12:00:00 2026',
        readCommandLine: () => undefined,
        readPidNamespace: () => undefined,
        pidExists: () => true,
      };
      expect(shouldRetainFleetProcAtStart(proc, {
        namedSpec: false, matchingSpec: false, ownedOrRetiring: true,
      }, runtime)).toBe(true);
      expect(shouldMarkFleetProcStoppedAtStart(proc, runtime)).toBe(false);
    } finally { platform.mockRestore(); }
  });

  it('pins the legacy recorded-identity guard independently of the current format', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      const proc = { pid: 61, status: 'online' as const, processStart: 'Fri Nov 27 20:00:00 2026' };
      const runtime = {
        readIdentity: () => 'lstart-utc-v1:Fri Nov 27 12:00:00 2026',
        readCommandLine: () => undefined,
        readPidNamespace: () => undefined,
        pidExists: () => true,
      };
      expect(shouldRetainFleetProcAtStart(proc, {
        namedSpec: false, matchingSpec: false, ownedOrRetiring: true,
      }, runtime)).toBe(true);
      expect(shouldMarkFleetProcStoppedAtStart(proc, runtime)).toBe(false);
    } finally { platform.mockRestore(); }
  });

  it('starts over a recycled row left by a failed retirement completion write', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const unrelated = await spawnReadyOrphan(['-e', `console.log('daemon pid=' + process.pid); setInterval(() => {}, 1000);`]);
    const sup = new FleetSupervisor({ statePath, distDir: '', daemonEnv: {}, cwd: root, killTimeoutMs: 20, log: () => {} });
    try {
      sup.start([]);
      // Model the durable half-write directly: retirement admission is durable,
      // but its terminal write failed, leaving the old live PID for spawnBot.
      mutateFleetState(statePath, cur => {
        cur.procs.push({ name: 'botmux-plugin-half-write', appId: '', pid: unrelated.pid!, generation: 1,
          status: 'launching', restarts: 0, lastExitCode: null, startedAt: 'T',
          processStart: differentStableIdentity(unrelated.pid!) });
        return cur;
      });
      await sup.upsertExternal({
        name: 'botmux-plugin-half-write', appId: '', botIndex: -1,
        external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000);'] },
      });
      expect(readFleetState(statePath)!.procs).toMatchObject([
        { name: 'botmux-plugin-half-write', status: 'online' },
      ]);
      expect(readFleetState(statePath)!.procs[0].pid).not.toBe(unrelated.pid);
      expect(pidAlive(unrelated.pid!)).toBe(true);
    } finally { await sup.stopAll(); }
  });

  it('does not retain a recycled unowned row across stopAll', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const unrelated = await spawnReadyOrphan(['-e', `console.log('daemon pid=' + process.pid); setInterval(() => {}, 1000);`]);
    const sup = new FleetSupervisor({ statePath, distDir: '', daemonEnv: {}, cwd: root, killTimeoutMs: 20, log: () => {} });
    const signals = vi.spyOn(process, 'kill');
    try {
      sup.start([]);
      mutateFleetState(statePath, cur => {
        cur.procs.push({ name: 'botmux-plugin-shutdown', appId: '', pid: unrelated.pid!, generation: 1,
          status: 'online', restarts: 0, lastExitCode: null, startedAt: 'T',
          processStart: differentStableIdentity(unrelated.pid!) });
        return cur;
      });
      await sup.stopAll();
      expect(readFleetState(statePath)!.procs).toMatchObject([
        { name: 'botmux-plugin-shutdown', status: 'stopped', pid: 0 },
      ]);
      expect(pidAlive(unrelated.pid!)).toBe(true);
      expect(signals.mock.calls.filter(([pid, signal]) => pid === unrelated.pid && signal !== 0)).toEqual([]);
    } finally { signals.mockRestore(); await sup.stopAll(); }
  });

  it('reclaims every live alias after a hard supervisor death and rename', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const distDir = fakeDist(root, STAY);
    const orphans = await Promise.all([
      spawnReadyOrphan([join(distDir, 'index-daemon.js')]),
      spawnReadyOrphan([join(distDir, 'index-daemon.js')]),
    ]);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'prior',
      procs: orphans.map((child, index) => ({
        name: `botmux-old-${index}`, appId: 'cli_a', pid: child.pid!, generation: 1,
        status: 'online', restarts: 0, lastExitCode: null, startedAt: 'T',
      })),
    }));
    const sup = new FleetSupervisor({ statePath, distDir, daemonEnv: {}, cwd: root, log: () => {} });
    try {
      sup.start([{ ...bots[0], name: 'botmux-renamed' }]);
      expect(await waitFor(() => orphans.every(p => !pidAlive(p.pid!)))).toBe(true);
      expect(await waitFor(() => readFleetState(statePath)!.procs.some(p => p.status === 'online' && pidAlive(p.pid)))).toBe(true);
      expect(readFleetState(statePath)!.procs.filter(p => p.status === 'online')).toHaveLength(1);
      await sup.drainCommands([{ id: 'stop', op: 'stop-bot', name: 'botmux-renamed', appId: 'cli_a', botIndex: 0, at: 'T' }]);
      expect(readFleetState(statePath)!.procs.every(p => p.status === 'stopped')).toBe(true);
      expect(orphans.every(p => !pidAlive(p.pid!))).toBe(true);
    } finally { await sup.stopAll(); }
  });

  it('retains an unverifiable duplicate and blocks all starts for its App ID', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const distDir = fakeDist(root, STAY);
    const first = await spawnReadyOrphan([join(distDir, 'index-daemon.js')]);
    const unknown = await spawnReadyOrphan([join(distDir, 'index-daemon.js')]);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'prior',
      procs: [first, unknown].map((child, index) => ({
        name: `botmux-old-${index}`, appId: 'cli_a', pid: child.pid!, generation: 1,
        status: 'online', restarts: 0, lastExitCode: null, startedAt: 'T',
      })),
    }));
    const sup = new FleetSupervisor({
      statePath, distDir, daemonEnv: {}, cwd: root, log: () => {},
      processIdentityRuntime: {
        ...fleetProcessIdentityRuntime,
        readIdentity: pid => pid === unknown.pid ? undefined : fleetProcessIdentityRuntime.readIdentity(pid),
      },
    });
    try {
      sup.start([{ ...bots[0], name: 'botmux-renamed' }, bots[1]]);
      expect(await waitFor(() => !pidAlive(first.pid!))).toBe(true);
      sup.startOneBot({ ...bots[0], name: 'botmux-another-name' });
      expect(readFleetState(statePath)!.procs.filter(p => p.appId === 'cli_a' && p.pid > 1))
        .toMatchObject([{ name: 'botmux-old-1', pid: unknown.pid, status: 'launching' }]);
      expect(readFleetState(statePath)!.procs.find(p => p.appId === 'cli_b')?.status).toBe('online');
      await sup.drainCommands([
        { id: 'stop-a', op: 'stop-bot', name: 'botmux-renamed', appId: 'cli_a', botIndex: 0, at: 'T' },
        { id: 'stop-b', op: 'stop-bot', name: bots[1].name, appId: 'cli_b', botIndex: 1, at: 'T' },
      ]);
      expect(pidAlive(unknown.pid!)).toBe(true);
      expect(readFleetState(statePath)!.procs.find(p => p.appId === 'cli_b')).toMatchObject({ status: 'stopped', pid: 0 });
    } finally { await sup.stopAll(); }
    expect(readFleetState(statePath)!.procs.find(p => p.pid === unknown.pid)?.status).toBe('launching');
  });

  it('replaces the persisted App ID when a stopped process name is reused by a new bot', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {} });
    try {
      sup.start([bots[0]]);
      await sup.stopOneBot(bots[0].name);
      sup.startOneBot({ ...bots[0], appId: 'cli_replacement' });
      expect(readFleetState(statePath)!.procs[0].appId).toBe('cli_replacement');
      sup.startOneBot({ name: 'botmux-renamed', appId: 'cli_replacement', botIndex: 0 });
      expect(readFleetState(statePath)!.procs.filter(p => p.status === 'online')).toHaveLength(1);
    } finally { await sup.stopAll(); }
  });

  it('addresses a renamed bot by App ID even when its requested name belongs to a peer', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {} });
    try {
      sup.start(bots);
      const peerPid = readFleetState(statePath)!.procs.find(p => p.appId === bots[1].appId)!.pid;
      await sup.drainCommands([{ id: 'stop', op: 'stop-bot', name: bots[1].name, appId: bots[0].appId, botIndex: 0, at: 'T' }]);
      expect(readFleetState(statePath)!.procs.find(p => p.appId === bots[0].appId)!.status).toBe('stopped');
      expect(pidAlive(peerPid)).toBe(true);
      sup.startOneBot({ name: bots[1].name, appId: 'cli_copy', botIndex: 2 });
      expect(readFleetState(statePath)!.procs.filter(p => p.status === 'online')).toHaveLength(1);
      expect(pidAlive(peerPid)).toBe(true);
    } finally { await sup.stopAll(); }
  });

  it.each([false, true])('deduplicates maintenance-deferred aliases and honors stop=%s before admission', async (stop) => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const data = join(root, 'data'); mkdirSync(data);
    const marker = join(data, 'feedback-maintenance.json');
    writeFileSync(marker, JSON.stringify({ migrationId: 'test', state: 'frozen', generation: 1, participants: [], blockers: [] }));
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: { SESSION_DATA_DIR: data }, cwd: root, log: () => {} });
    sup.start([]);
    vi.useFakeTimers();
    try {
      sup.startOneBot(bots[0]);
      sup.startOneBot({ ...bots[0], name: 'botmux-renamed' });
      sup.start([{ ...bots[0], name: 'botmux-reconciled' }]);
      expect(vi.getTimerCount()).toBe(1);
      expect(readFleetState(statePath)!.procs).toMatchObject([{ appId: bots[0].appId, status: 'launching', pid: 0 }]);
      if (stop) await sup.drainCommands([{ id: 'stop', op: 'stop-bot', name: 'botmux-renamed', appId: bots[0].appId, botIndex: 0, at: 'T' }]);
      unlinkSync(marker);
      vi.advanceTimersByTime(1000);
      expect(readFleetState(statePath)!.procs.filter(p => p.status === 'online')).toHaveLength(stop ? 0 : 1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); await sup.stopAll(); }
  });

  it('keeps one daemon across a rename, while a copy with a new App ID starts independently', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {} });
    try {
      sup.start([bots[0]]);
      const pid = readFleetState(statePath)!.procs[0].pid;
      await sup.drainCommands([{ id: 'rename', op: 'start-bot', name: 'botmux-renamed', appId: bots[0].appId, botIndex: 0, at: 'T' }]);
      const rows = readFleetState(statePath)!.procs.filter(p => p.status === 'online');
      expect(rows).toHaveLength(1);
      expect(rows[0].pid).toBe(pid);
      sup.startOneBot({ name: 'botmux-copy', appId: 'cli_copy', botIndex: 2 });
      expect(readFleetState(statePath)!.procs.filter(p => p.status === 'online')).toHaveLength(2);
      await sup.drainCommands([{ id: 'stop-renamed', op: 'stop-bot', name: 'botmux-renamed', appId: bots[0].appId, botIndex: 0, at: 'T' }]);
      expect(pidAlive(pid)).toBe(false);
      expect(readFleetState(statePath)!.procs.filter(p => p.status === 'online').map(p => p.appId)).toEqual(['cli_copy']);
    } finally { await sup.stopAll(); }
  });

  it('reconciles changed names and duplicate App IDs without losing the original child', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {} });
    try {
      sup.start([bots[0]]);
      const pid = readFleetState(statePath)!.procs[0].pid;
      sup.start([{ ...bots[0], name: 'botmux-renamed' }, { ...bots[0], name: 'botmux-alias' }]);
      expect(readFleetState(statePath)!.procs.filter(p => p.status === 'online')).toMatchObject([{ pid, appId: bots[0].appId }]);
      expect(readFleetState(statePath)!.procs).toHaveLength(1);
    } finally { await sup.stopAll(); }
  });

  it('renamed start during crash backoff cancels the previous restart timer', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 10, restartDelayMs: 60_000 }, log: () => {} });
    try {
      sup.start([bots[0]]);
      const oldPid = readFleetState(statePath)!.procs[0].pid;
      process.kill(oldPid, 'SIGKILL');
      expect(await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'launching')).toBe(true);
      sup.startOneBot({ ...bots[0], name: 'botmux-renamed' });
      const rows = readFleetState(statePath)!.procs;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ appId: bots[0].appId, status: 'online' });
      expect(rows[0].pid).not.toBe(oldPid);
      await sup.drainCommands([{ id: 'stop', op: 'stop-bot', name: 'botmux-renamed', appId: bots[0].appId, botIndex: 0, at: 'T' }]);
      expect(readFleetState(statePath)!.procs.every(p => p.status === 'stopped')).toBe(true);
    } finally { await sup.stopAll(); }
  });

  it('does not forget a live external member when signalling fails', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const spec: FleetBotSpec = {
      name: 'botmux-plugin-denied-stop', appId: '', botIndex: -1,
      external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], killTimeoutMs: 0 },
    };
    const sup = new FleetSupervisor({ statePath, distDir: '', daemonEnv: {}, cwd: root, log: () => {} });
    sup.start([]);
    await sup.upsertExternal(spec);
    const pid = readFleetState(statePath)!.procs[0].pid;
    killLater(pid);
    const kill = ChildProcess.prototype.kill;
    ChildProcess.prototype.kill = function () {
      this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
      return false;
    };
    try {
      await expect(sup.removeExternal(spec.name)).rejects.toThrow('stop not confirmed');
      expect(pidAlive(pid)).toBe(true);
      expect(readFleetState(statePath)!.procs[0]).toMatchObject({ pid, status: 'online' });
    } finally {
      ChildProcess.prototype.kill = kill;
      await sup.removeExternal(spec.name);
      await sup.stopAll();
    }
  }, 15_000); // includes the real 5-second stop-confirmation deadline

  it('starts all bots online, idempotent re-start is a no-op', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {} });
    sup.start(bots);
    await waitFor(() => (readFleetState(statePath)?.procs.filter((p) => p.status === 'online').length ?? 0) === 2);
    const s1 = readFleetState(statePath)!;
    expect(s1.procs.filter((p) => p.status === 'online')).toHaveLength(2);
    const pids1 = s1.procs.map((p) => p.pid).sort();
    expect(pids1.every((pid) => pidAlive(pid))).toBe(true);

    // idempotent: a second start must NOT respawn (same pids)
    sup.start(bots);
    await delay(300);
    const pids2 = readFleetState(statePath)!.procs.map((p) => p.pid).sort();
    expect(pids2).toEqual(pids1);

    await sup.stopAll();
  });

  it('autorestarts a crashed child (new pid, restart count bumped)', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 10, restartDelayMs: 50 }, log: () => {},
    });
    sup.start([bots[0]]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'online');
    const oldPid = readFleetState(statePath)!.procs[0].pid;

    // Kill the underlying child (simulate crash: SIGKILL → non-graceful)
    process.kill(oldPid, 'SIGKILL');
    // supervisor should observe exit, bump restarts, respawn with a new pid
    const restarted = await waitFor(() => {
      const p = readFleetState(statePath)?.procs[0];
      return !!p && p.status === 'online' && p.pid !== oldPid && p.pid > 1 && p.restarts >= 1;
    });
    expect(restarted).toBe(true);
    expect(pidAlive(readFleetState(statePath)!.procs[0].pid)).toBe(true);

    await sup.stopAll();
  });

  it('restarts a child that exits 90 WITHOUT a supervisor-initiated stop (unsolicited sentinel self-heals)', async () => {
    // Regression: 90 is a PRIVATE graceful handshake, not proof that THIS
    // supervisor requested the stop. A stray signal from outside the
    // supervision tree (observed twice on this box: `pkill -f index-daemon.js`
    // run as unrelated probe cleanup retired all 55 production daemons, each
    // exiting 90 cleanly) must not permanently retire the member — the only
    // sanctioned graceful stops are stopAll and stop-bot, tested separately.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const beats = join(root, 'launches.txt');
    const UNSOLICITED_90 = `require('fs').appendFileSync(${JSON.stringify(beats)}, 'x'); process.exit(90);`;
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, UNSOLICITED_90), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 10, restartDelayMs: 20 }, log: () => {},
    });
    sup.start([bots[0]]);
    // exits 90 right away with no stop request → relaunched at least once more
    const relaunched = await waitFor(() =>
      existsSync(beats) && readFileSync(beats, 'utf-8').length >= 2);
    expect(relaunched).toBe(true);
    expect(await waitFor(() => (readFleetState(statePath)?.procs[0]?.restarts ?? 0) >= 1)).toBe(true);

    await sup.stopAll();
    await delay(100); // let the tight crash-loop settle before the tmp dir is removed
  });

  it('relaunches a live daemon that exits 90 after an EXTERNAL SIGTERM (pkill-like)', async () => {
    // Faithful repro of the recorded incident: an outsider signals the daemon
    // directly (no stopAll, no stop-bot); the daemon's installed SIGTERM
    // handler runs and it exits 90. The supervisor did not request it → the
    // member must come back, not retire itself.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    // The fixture writes this beat immediately AFTER registering its SIGTERM
    // handler, and we wait for THAT rather than for the supervisor's online
    // row. The supervisor persists status=online the instant spawn() returns —
    // before the child executes any JS, hence before its handler is installed.
    // Signalling at that instant lands pre-handler, so the child dies by the
    // default SIGTERM action (code=null, signal=SIGTERM): a shape the OLD code
    // already crash-restarted, which let this test stay green even with the
    // bug restored (it covered nothing of the 90 path). With this ready gate
    // the signal is guaranteed to be handled; measured on both node and bun,
    // the child then exits with code 90 (bun's file bootstrap is just slower).
    const readyBeat = join(root, 'sigterm-handler-ready.txt');
    const SIGTERM_READY = `
process.on('SIGTERM', () => process.exit(90));
require('fs').writeFileSync(${JSON.stringify(readyBeat)}, 'ready');
setInterval(() => {}, 1000);
`;
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, SIGTERM_READY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 10, restartDelayMs: 20 }, log: () => {},
    });
    sup.start([bots[0]]);
    const ready = await waitFor(() => existsSync(readyBeat), 10_000);
    expect(ready).toBe(true);
    const firstPid = readFleetState(statePath)?.procs[0]?.pid ?? 0;
    expect(firstPid).toBeGreaterThan(1);

    process.kill(firstPid, 'SIGTERM'); // exactly what `pkill -f index-daemon.js` does

    // The installed handler ran → code 90 with no supervisor-initiated stop;
    // that unsolicited sentinel must self-heal (a fresh pid, restart counted).
    const healed = await waitFor(() => {
      const p = readFleetState(statePath)?.procs[0];
      return !!p && p.status === 'online' && p.pid !== firstPid && p.pid > 1 && p.restarts >= 1;
    });
    expect(healed).toBe(true);

    await sup.stopAll();
    await delay(100); // let any in-flight crash-loop respawn settle before rmSync
  });

  it('keeps a stop-bot member stopped even though it exits 90 (the sanctioned graceful path)', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 10, restartDelayMs: 20 }, log: () => {},
    });
    sup.start([bots[0]]);
    const online = await waitFor(() => {
      const p = readFleetState(statePath)?.procs[0];
      return !!p && p.status === 'online' && p.pid > 1;
    });
    expect(online).toBe(true);
    const stoppedPid = readFleetState(statePath)!.procs[0].pid;

    // The supervisor itself requests the stop → the 90 sentinel is honoured.
    await sup.stopOneBot('botmux-0');
    const p = readFleetState(statePath)!.procs[0];
    expect(p.status).toBe('stopped');
    expect(p.restarts).toBe(0);
    expect(pidAlive(stoppedPid)).toBe(false);
    await delay(300); // give any (wrong) restart a chance to happen
    const after = readFleetState(statePath)!.procs[0];
    expect(after.status).toBe('stopped');
    expect(after.pid).toBe(0);
    expect(after.restarts).toBe(0);
  });

  it('recovers after an outage outlasts the fast-restart budget', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const available = join(root, 'dependency-available');
    const launches = join(root, 'launches');
    const DEPENDENCY = `
require('fs').appendFileSync(${JSON.stringify(launches)}, 'x');
if (!require('fs').existsSync(${JSON.stringify(available)})) process.exit(1);
${STAY}`;
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, DEPENDENCY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 3, restartDelayMs: 20, restartCooldownMs: 300, resetAfterMs: 60_000 }, log: () => {},
    });
    try {
      sup.start([bots[0]]);
      expect(await waitFor(() => {
        const p = readFleetState(statePath)?.procs[0];
        return existsSync(launches) && readFileSync(launches, 'utf-8').length >= 6
          && p?.status === 'launching';
      })).toBe(true);
      const count = readFileSync(launches, 'utf-8').length;
      expect(readFleetState(statePath)!.procs[0].restarts).toBe(3);
      await delay(100); // no rapid respawn once the budget is exhausted
      expect(readFileSync(launches, 'utf-8').length).toBe(count);

      writeFileSync(available, 'available');
      expect(await waitFor(() => readFileSync(launches, 'utf-8').length > count
        && readFleetState(statePath)?.procs[0]?.status === 'online')).toBe(true);
      const pid = readFleetState(statePath)!.procs[0].pid;
      await delay(400); // recovered child stays online across another cooldown
      expect(readFleetState(statePath)!.procs[0]).toMatchObject({ pid, status: 'online' });
      expect(pidAlive(pid)).toBe(true);
    } finally {
      await sup.stopAll();
    }
  });

  it.each(['stopOneBot', 'stopAll'] as const)('%s cancels an exhausted-budget cooldown', async (stop) => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const launches = join(root, 'launches');
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, `require('fs').appendFileSync(${JSON.stringify(launches)}, 'x'); process.exit(1);`),
      daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 0, restartDelayMs: 20, restartCooldownMs: 300 }, log: () => {},
    });
    try {
      sup.start([bots[0]]);
      expect(await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'launching')).toBe(true);
      if (stop === 'stopOneBot') await sup.stopOneBot(bots[0].name);
      else await sup.stopAll();
      const count = readFileSync(launches, 'utf-8').length;
      await delay(450);
      expect(readFileSync(launches, 'utf-8').length).toBe(count);
      expect(readFleetState(statePath)!.procs[0]).toMatchObject({ status: 'stopped', pid: 0 });
    } finally {
      await sup.stopAll();
    }
  });

  it('a stable run resets the fast-restart budget on the next crash', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 1, restartDelayMs: 20, restartCooldownMs: 1500, resetAfterMs: 200 }, log: () => {},
    });
    try {
      sup.start([bots[0]]);
      const first = readFleetState(statePath)!.procs[0].pid;
      process.kill(first, 'SIGKILL');
      expect(await waitFor(() => {
        const p = readFleetState(statePath)?.procs[0];
        return p?.status === 'online' && p.pid !== first && p.restarts === 1;
      })).toBe(true);
      const second = readFleetState(statePath)!.procs[0].pid;
      await delay(250);
      process.kill(second, 'SIGKILL');
      expect(await waitFor(() => {
        const p = readFleetState(statePath)?.procs[0];
        return p?.status === 'online' && p.pid !== second && p.restarts === 1;
      }, 1000)).toBe(true); // stable uptime restores the fast delay, not 1500ms
    } finally {
      await sup.stopAll();
    }
  });

  it('a fresh operator start resets a crashed proc restart budget (crash respawn preserves it)', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    // First: a crash-looper that reaches the cooldown at restarts=3.
    const crashSup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, `process.exit(1);`), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 3, restartDelayMs: 20 }, log: () => {},
    });
    crashSup.start([bots[0]]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'launching'
      && readFleetState(statePath)?.procs[0]?.restarts === 3, 8000);
    expect(readFleetState(statePath)!.procs[0].restarts).toBe(3);
    await crashSup.stopAll();

    // Now a FRESH operator start (new supervisor, healthy daemon) must give the
    // proc a clean restart budget, rather than inheriting a cooldown.
    // Swap the fake daemon to STAY (stays online).
    writeFileSync(join(root, 'dist', 'index-daemon.js'), STAY);
    const freshSup = new FleetSupervisor({
      statePath, distDir: join(root, 'dist'), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 3, restartDelayMs: 20 }, log: () => {},
    });
    freshSup.start([bots[0]]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'online');
    const p = readFleetState(statePath)!.procs[0];
    expect(p.status).toBe('online');
    expect(p.restarts).toBe(0); // fresh start reset the budget
    await freshSup.stopAll();
  });

  it('stopAll gracefully stops running children', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {}, killTimeoutMs: 2000 });
    sup.start(bots);
    await waitFor(() => (readFleetState(statePath)?.procs.filter((p) => p.status === 'online').length ?? 0) === 2);
    const pids = readFleetState(statePath)!.procs.map((p) => p.pid);

    await sup.stopAll();
    await delay(200);
    // all children gone
    expect(pids.every((pid) => !pidAlive(pid))).toBe(true);
    // state finalized: every proc marked stopped (pid 0), supervisorPid cleared,
    // so a later `status` read after a clean stop never shows stale 'online' rows.
    const after = readFleetState(statePath)!;
    expect(after.supervisorPid).toBe(0);
    expect(after.procs.every((p) => p.status === 'stopped' && p.pid === 0)).toBe(true);
  });

  it('writes per-bot daemon logs to logDir (daemon-<index>-out.log)', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const logDir = join(root, 'logs');
    // STAY prints `daemon pid=<pid> idx=<index>` to stdout on boot.
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, logDir, log: () => {},
    });
    sup.start([bots[0]]); // botIndex 0
    await waitFor(() => existsSync(join(logDir, 'daemon-0-out.log')) &&
      readFileSync(join(logDir, 'daemon-0-out.log'), 'utf-8').includes('idx=0'));
    const out = readFileSync(join(logDir, 'daemon-0-out.log'), 'utf-8');
    expect(out).toContain('idx=0');
    // err file is created even if empty (the child dup'd both fds).
    expect(existsSync(join(logDir, 'daemon-0-err.log'))).toBe(true);
    await sup.stopAll();
  });

  it('startOneBot brings up a single bot; idempotent when already online', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {} });
    sup.start([bots[0]]); // only botmux-0 up
    await waitFor(() => readFleetState(statePath)?.procs.find((p) => p.name === 'botmux-0')?.status === 'online');

    // Bring up botmux-1 without touching botmux-0.
    const pid0 = readFleetState(statePath)!.procs.find((p) => p.name === 'botmux-0')!.pid;
    sup.startOneBot(bots[1]);
    await waitFor(() => readFleetState(statePath)?.procs.find((p) => p.name === 'botmux-1')?.status === 'online');
    const s = readFleetState(statePath)!;
    expect(s.procs.find((p) => p.name === 'botmux-0')!.pid).toBe(pid0); // untouched
    expect(pidAlive(s.procs.find((p) => p.name === 'botmux-1')!.pid)).toBe(true);

    // Idempotent: calling again with botmux-1 already online must not respawn.
    const pid1 = s.procs.find((p) => p.name === 'botmux-1')!.pid;
    sup.startOneBot(bots[1]);
    await delay(200);
    expect(readFleetState(statePath)!.procs.find((p) => p.name === 'botmux-1')!.pid).toBe(pid1);
    await sup.stopAll();
  });

  it('stopOneBot stops exactly one bot and does NOT resurrect it (explicit stop ≠ crash)', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 10, restartDelayMs: 50 }, log: () => {},
    });
    sup.start(bots);
    await waitFor(() => (readFleetState(statePath)?.procs.filter((p) => p.status === 'online').length ?? 0) === 2);
    const pid1 = readFleetState(statePath)!.procs.find((p) => p.name === 'botmux-1')!.pid;

    await sup.stopOneBot('botmux-1');
    // botmux-1 must be stopped, its pid dead, and stay stopped (no crash-restart).
    expect(readFleetState(statePath)!.procs.find((p) => p.name === 'botmux-1')).toMatchObject({ status: 'stopped', pid: 0 });
    expect(pidAlive(pid1)).toBe(false);
    await delay(300); // give a (wrong) restart every chance to fire
    const after = readFleetState(statePath)!.procs.find((p) => p.name === 'botmux-1')!;
    expect(after.status).toBe('stopped');
    expect(after.restarts).toBe(0); // explicit stop is not a crash → no restart bump
    // botmux-0 is untouched and still online.
    expect(readFleetState(statePath)!.procs.find((p) => p.name === 'botmux-0')!.status).toBe('online');
    await sup.stopAll();
  });

  it('drainCommands applies queued start-bot / stop-bot in order', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({ statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {} });
    sup.start([bots[0]]);
    await waitFor(() => readFleetState(statePath)?.procs.find((p) => p.name === 'botmux-0')?.status === 'online');

    // Queue: start botmux-1, then stop botmux-0.
    await sup.drainCommands([
      { id: 'a', op: 'start-bot', name: 'botmux-1', appId: 'cli_b', botIndex: 1, at: 'T', startCommandId: 'a' },
      { id: 'b', op: 'stop-bot', name: 'botmux-0', appId: 'cli_a', botIndex: 0, at: 'T' },
    ]);
    await waitFor(() => readFleetState(statePath)?.procs.find((p) => p.name === 'botmux-1')?.status === 'online');
    await waitFor(() => readFleetState(statePath)?.procs.find((p) => p.name === 'botmux-0')?.status === 'stopped');
    const s = readFleetState(statePath)!;
    expect(s.procs.find((p) => p.name === 'botmux-1')!.status).toBe('online');
    expect(s.procs.find((p) => p.name === 'botmux-1')!.startCommandId).toBe('a');
    expect(s.procs.find((p) => p.name === 'botmux-0')!.status).toBe('stopped');
    await sup.stopAll();
  });

  it('REGRESSION: supervisor survives a crash-loop in its OWN process (restart timer keeps the loop alive)', async () => {
    // The restart backoff timer must be ref'd. If it were unref'd, a single
    // crash-looping bot would let the supervisor's event loop drain and the
    // process would EXIT mid-backoff after the first crash — never restarting.
    // The in-process tests above can't catch this (vitest's own handles keep the
    // loop alive), so we run the supervisor in a DEDICATED subprocess whose only
    // live handle is the supervisor's restart timer, and assert it keeps going.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    // Fake daemon that always crashes (exit 1) → non-graceful → supervisor must
    // keep restarting under the backoff.
    const distDir = fakeDist(root, `process.exit(1);`);
    const host = resolve('test/fixtures/fleet-supervisor-host.ts');
    const child = spawnTsScript(host, [statePath, distDir, root], {
      stdio: 'ignore',
    });
    hostProcs.push(child);

    // Give it time for several crash→backoff→respawn cycles (restartDelayMs=60).
    // If the timer were unref'd, the process would be gone well before this and
    // restarts would be stuck at 1.
    const reachedMany = await waitFor(
      () => (readFleetState(statePath)?.procs[0]?.restarts ?? 0) >= 3,
      6000,
    );
    expect(reachedMany).toBe(true);
    // The host process must still be alive (its loop held by the restart timer).
    expect(child.pid && pidAlive(child.pid)).toBe(true);

    child.kill('SIGKILL');
  });

  it('REGRESSION #1: start-bot during crash-backoff does NOT double-spawn / leak an orphan', async () => {
    // A crashed bot is mid-backoff: status 'launching', pid 0, not in `children`,
    // with a pending restart timer. If startOneBot didn't cancel that timer, it
    // would spawn a fresh child AND the stale timer would later spawn a second —
    // the first becoming an orphan stopAll can never reap (two daemons for one
    // bot). Assert exactly one live child and no orphan survives stopAll.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 10, restartDelayMs: 1500 }, log: () => {}, // wide backoff window
    });
    sup.start([bots[0]]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'online');
    // Force a crash → the bot enters 'launching' with a pending 1.5s restart timer.
    process.kill(readFleetState(statePath)!.procs[0].pid, 'SIGKILL');
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'launching');

    // start-bot lands INSIDE the backoff window.
    sup.startOneBot(bots[0]);
    const startBotPid = readFleetState(statePath)!.procs[0].pid;
    killLater(startBotPid);
    // Wait past the original timer's deadline: a stale timer, if not cancelled,
    // would fire here and spawn a second child (changing the pid).
    await delay(2000);
    const afterPid = readFleetState(statePath)!.procs[0].pid;
    killLater(afterPid);
    // Single owned (re)spawn: the stale timer was cancelled, so no second spawn.
    expect(afterPid).toBe(startBotPid);

    // stopAll reaps the one child; no orphan is left running.
    await sup.stopAll();
    await delay(300);
    expect(pidAlive(startBotPid)).toBe(false);
  });

  it('REGRESSION #3: a new supervisor safely reclaims a legacy live-but-unowned fleet', async () => {
    // A prior supervisor died hard (SIGKILL/OOM) while its daemon kept running.
    // The state still says that proc is 'online' with a live pid. A new supervisor
    // must NOT trust that and skip it — if it spawned nothing it would hold no
    // handles and its event loop would drain (the supervisor exits, leaving the
    // fleet unsupervised). It must reclaim the orphan: kill it, respawn under its
    // own ownership, and end up holding a live child.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    // Orphan daemon from the "previous" supervisor generation (still alive).
    const distDir = fakeDist(root, STAY);
    const orphan = await spawnReadyOrphan([join(distDir, 'index-daemon.js')]);
    // State records it online, under a prior (now-dead) supervisor pid.
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'T-prior',
      procs: [{
        name: 'botmux-0', appId: 'cli_a', pid: orphan.pid!, generation: 1, status: 'online',
        // Deliberately legacy: old releases did not persist processStart. The
        // new supervisor must migrate this row using a stable sampled identity
        // plus the expected daemon command, rather than fail the takeover.
        restarts: 0, lastExitCode: null, startedAt: 'T',
      }],
    }));

    const sup = new FleetSupervisor({ statePath, distDir, daemonEnv: {}, cwd: root, log: () => {} });
    try {
      sup.start([bots[0]]); // takeover
      // The orphan must be reclaimed: a NEW owned child is spawned (different pid),
      // and the supervisor holds a live handle (so its loop won't drain → no self-exit).
      const reclaimed = await waitFor(() => {
        const p = readFleetState(statePath)?.procs[0];
        return !!p && p.status === 'online' && p.pid !== orphan.pid && p.pid > 1 && pidAlive(p.pid);
      });
      expect(reclaimed).toBe(true);
      const newPid = readFleetState(statePath)!.procs[0].pid;
      killLater(newPid);
      expect(newPid).not.toBe(orphan.pid);
      // The initialized fixture handles SIGTERM and exits; it must no longer
      // run unsupervised.
      await waitFor(() => !pidAlive(orphan.pid!));
      expect(pidAlive(orphan.pid!)).toBe(false);
    } finally {
      await sup.stopAll();
    }
  });

  it('REGRESSION: refuses to start while another LIVE supervisor owns the fleet, leaving its daemons alone', async () => {
    // REGRESSION #3's reclaim is only safe because the recorded supervisor is
    // dead. When it is alive (two `botmux start`s overlapped), its daemons are
    // not orphans: SIGTERMing them and overwriting supervisorPid yields two
    // supervisors that each keep resurrecting a daemon for the same bot.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const distDir = fakeDist(root, STAY);
    const owner = await spawnReadyOrphan(['-e', `console.log('daemon pid=' + process.pid); setInterval(() => {}, 1000);`]);
    const ownersDaemon = await spawnReadyOrphan([join(distDir, 'index-daemon.js')]);
    mutateFleetState(statePath, () => ({
      supervisorPid: owner.pid!,
      supervisorStartedAt: 'T-owner',
      supervisorProcessStart: readFleetDurableProcessIdentity(owner.pid!),
      supervisorPidNamespace: fleetProcessIdentityRuntime.readPidNamespace(owner.pid!),
      supervisorCommand: fleetProcessIdentityRuntime.readCommandLine(owner.pid!),
      procs: [{
        name: 'botmux-0', appId: 'cli_a', pid: ownersDaemon.pid!, generation: 1, status: 'online',
        processStart: readFleetDurableProcessIdentity(ownersDaemon.pid!),
        restarts: 0, lastExitCode: null, startedAt: 'T',
      }],
    }));
    const before = readFileSync(statePath, 'utf8');

    const sup = new FleetSupervisor({ statePath, distDir, daemonEnv: {}, cwd: root, log: () => {} });
    try {
      const started = sup.start([bots[0]]);
      await delay(500);
      expect(pidAlive(ownersDaemon.pid!)).toBe(true);
      expect(readFleetState(statePath)!.supervisorPid).toBe(owner.pid);
      expect(readFleetState(statePath)!.procs).toEqual(JSON.parse(before).procs);
      expect(started).toBe(false);
    } finally {
      await sup.stopAll();
    }
  });

  it('REGRESSION: two supervisor processes started together leave exactly one fleet', async () => {
    // Field shape: `botmux autostart enable` arms the 30s watchdog, the first
    // `botmux start` is still booting (font download), the watchdog's start sees
    // no supervisor in fleet-state yet and launches a second one. Two real
    // processes, one state file: the loser must leave and the bot must end up
    // with ONE live daemon — whichever process registers first.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const liveDir = join(root, 'live');
    mkdirSync(liveDir);
    const distDir = fakeDist(root, `
require('fs').writeFileSync(require('path').join(${JSON.stringify(liveDir)}, String(process.pid)), '');
process.on('SIGTERM', () => process.exit(90));
setInterval(() => {}, 1000);
`);
    const host = resolve('test/fixtures/fleet-supervisor-host.ts');
    const hosts = [0, 1].map(() => {
      const child = spawnTsScript(host, [statePath, distDir, root], { stdio: 'ignore' });
      hostProcs.push(child);
      return child;
    });
    const exits = hosts.map(child => new Promise<number | null>(r => child.once('exit', code => r(code))));
    const liveDaemons = () => readdirSync(liveDir).map(Number).filter(pid => pidAlive(pid));
    try {
      expect(await waitFor(() => liveDaemons().length > 0, 15_000)).toBe(true);
      // Let any reclaim → unsolicited-90 → respawn cycle play out.
      await delay(2_000);
      const loser = await Promise.race([...exits, delay(10_000).then(() => 'none' as const)]);
      expect(liveDaemons()).toHaveLength(1);
      expect(hosts.filter(child => child.exitCode === null && child.signalCode === null)).toHaveLength(1);
      expect(loser).toBe(0);
    } finally {
      for (const pid of readdirSync(liveDir).map(Number)) killLater(pid);
    }
  }, 40_000);

  it('reclaims a built-in orphan after switching to another checkout path', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const oldDist = fakeDist(join(root, 'old-checkout'), STAY);
    const newDist = fakeDist(join(root, 'new-checkout'), STAY);
    const orphan = await spawnReadyOrphan([join(oldDist, 'index-daemon.js')]);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'T-prior',
      procs: [{
        name: 'botmux-0', appId: 'cli_a', pid: orphan.pid!, generation: 1, status: 'online',
        restarts: 0, lastExitCode: null, startedAt: 'T',
        processStart: readFleetDurableProcessIdentity(orphan.pid!),
      }],
    }));

    const sup = new FleetSupervisor({ statePath, distDir: newDist, daemonEnv: {}, cwd: root, log: () => {} });
    try {
      sup.start([bots[0]]);
      const reclaimed = await waitFor(() => {
        const p = readFleetState(statePath)?.procs[0];
        return !!p && p.status === 'online' && p.pid !== orphan.pid && p.pid > 1 && pidAlive(p.pid);
      });
      expect(reclaimed).toBe(true);
      expect(await waitFor(() => !pidAlive(orphan.pid!))).toBe(true);
      const reclaimedRow = readFleetState(statePath)!.procs[0];
      expect(reclaimedRow.processStart).toBe(readFleetDurableProcessIdentity(reclaimedRow.pid));
      expect(reclaimedRow.pidNamespace).toBe(fleetProcessIdentityRuntime.readPidNamespace(reclaimedRow.pid));
      killLater(reclaimedRow.pid);
    } finally {
      await sup.stopAll();
    }
  });

  it('trusts a persisted birth identity even when the old command has no current role marker', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const distDir = fakeDist(root, STAY);
    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    killLater(orphan.pid!);
    await waitFor(() => pidAlive(orphan.pid!));
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'T-prior',
      procs: [{
        name: 'botmux-0', appId: 'cli_a', pid: orphan.pid!, generation: 1, status: 'online',
        restarts: 0, lastExitCode: null, startedAt: 'T',
        processStart: readFleetDurableProcessIdentity(orphan.pid!),
      }],
    }));

    const sup = new FleetSupervisor({ statePath, distDir, daemonEnv: {}, cwd: root, log: () => {} });
    sup.start([bots[0]]);
    const reclaimed = await waitFor(() => {
      const p = readFleetState(statePath)?.procs[0];
      return !!p && p.status === 'online' && p.pid !== orphan.pid && p.pid > 1 && pidAlive(p.pid);
    });
    expect(reclaimed).toBe(true);
    expect(await waitFor(() => !pidAlive(orphan.pid!))).toBe(true);
    killLater(readFleetState(statePath)?.procs[0]?.pid);
    await sup.stopAll();
  });

  it('isolates an unverifiable orphan and still starts other fleet members', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const distDir = fakeDist(root, STAY);
    const orphan = spawn(process.execPath, [join(distDir, 'index-daemon.js')], { stdio: 'ignore' });
    killLater(orphan.pid!);
    await waitFor(() => pidAlive(orphan.pid!));
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'T-prior',
      procs: [{
        name: 'botmux-0', appId: 'cli_a', pid: orphan.pid!, generation: 1, status: 'online',
        restarts: 0, lastExitCode: null, startedAt: 'T',
      }],
    }));
    const logs: string[] = [];
    const processIdentityRuntime = {
      ...fleetProcessIdentityRuntime,
      readIdentity: (pid: number) => pid === orphan.pid ? undefined : fleetProcessIdentityRuntime.readIdentity(pid),
      readCommandLine: (pid: number) => pid === orphan.pid ? undefined : fleetProcessIdentityRuntime.readCommandLine(pid),
    };

    const sup = new FleetSupervisor({
      statePath, distDir, daemonEnv: {}, cwd: root, processIdentityRuntime, log: message => logs.push(message),
    });
    sup.start(bots);
    const secondStarted = await waitFor(() => {
      const second = readFleetState(statePath)?.procs.find(p => p.name === 'botmux-1');
      return !!second && second.status === 'online' && second.pid > 1 && pidAlive(second.pid);
    });
    expect(secondStarted).toBe(true);
    expect(readFleetState(statePath)?.procs.find(p => p.name === 'botmux-0')).toMatchObject({
      pid: orphan.pid, status: 'launching',
    });
    expect(pidAlive(orphan.pid!)).toBe(true);
    expect(logs.some(message => message.includes('leaving this member untouched'))).toBe(true);
    killLater(readFleetState(statePath)?.procs.find(p => p.name === 'botmux-1')?.pid);
    await sup.stopAll();
  });

  it('never signals an unrelated live pid from a legacy unowned row', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const distDir = fakeDist(root, STAY);
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    killLater(unrelated.pid!);
    await waitFor(() => pidAlive(unrelated.pid!));
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999, supervisorStartedAt: 'T-prior',
      procs: [{
        name: 'botmux-0', appId: 'cli_a', pid: unrelated.pid!, generation: 1, status: 'online',
        restarts: 0, lastExitCode: null, startedAt: 'T',
      }],
    }));

    const sup = new FleetSupervisor({ statePath, distDir, daemonEnv: {}, cwd: root, log: () => {} });
    sup.start([bots[0]]);
    const replaced = await waitFor(() => {
      const p = readFleetState(statePath)?.procs[0];
      return !!p && p.status === 'online' && p.pid !== unrelated.pid && p.pid > 1 && pidAlive(p.pid);
    });
    expect(replaced).toBe(true);
    expect(pidAlive(unrelated.pid!)).toBe(true);
    killLater(readFleetState(statePath)!.procs[0].pid);

    await sup.stopAll();
  });

  it('REGRESSION #2: stop-bot on a bot mid-crash-backoff cancels the restart and it stays stopped (no revive)', async () => {
    // Backs the fleet-runtime gate fix: `botmux stop-bot` on a crash-looping bot
    // must actually stop it. The gate now enqueues for 'launching' (not just
    // 'online'), and the supervisor's stopOneBot must cancel the pending restart
    // timer so the bot does NOT come back ~restartDelayMs later. We drive the
    // supervisor side directly (what a drained stop-bot command does) while the
    // bot is in its backoff window, then assert it stays stopped.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 10, restartDelayMs: 1500 }, log: () => {}, // wide window
    });
    sup.start([bots[0]]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'online');
    // Crash it → enters 'launching' with a pending 1.5s restart timer.
    process.kill(readFleetState(statePath)!.procs[0].pid, 'SIGKILL');
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'launching');

    // stop-bot lands mid-backoff (via the drainCommands path a SIGHUP triggers).
    await sup.drainCommands([{ id: 's', op: 'stop-bot', name: 'botmux-0', appId: 'cli_a', botIndex: 0, at: 'T' }]);
    // Immediately reflected stopped, and the pending restart timer was cancelled.
    expect(readFleetState(statePath)!.procs[0].status).toBe('stopped');
    // Wait well past the original 1.5s backoff: a leaked timer would revive it.
    await delay(2000);
    const after = readFleetState(statePath)!.procs[0];
    killLater(after.pid);
    expect(after.status).toBe('stopped'); // did NOT come back online
    expect(pidAlive(after.pid)).toBe(false);

    await sup.stopAll();
  });

  // ── External members (plugin services) ──────────────────────────────────────
  // A plugin service is not one of botmux's entry modules, so it cannot be
  // spawned via resolveEntrySpawn. It still needs everything else the supervisor
  // already does for the dashboard (which is also not a bot): crash-restart,
  // graceful stop, state, per-member logs. These specs pin the two things that
  // differ — the command and the env — and, critically, that our OWN members are
  // untouched by the new branch.

  it('runs an external member command and reports it online', async () => {
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const marker = join(root, 'ran.txt');
    const svc: FleetBotSpec = {
      name: 'botmux-plugin-demo', appId: '', botIndex: -1,
      logBaseName: 'plugin-demo',
      external: {
        command: process.execPath,
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));`
          + `process.on('SIGTERM',()=>process.exit(90)); setInterval(()=>{},1000);`],
      },
    };
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {},
    });
    sup.start([svc]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'online');
    const proc = readFleetState(statePath)!.procs[0];
    expect(proc.name).toBe('botmux-plugin-demo');
    expect(pidAlive(proc.pid)).toBe(true);
    killLater(proc.pid);
    // It really executed OUR command (not a botmux entry module).
    const markerBody = await waitForFileContent(marker, String(proc.pid), { timeoutMs: 5_000, intervalMs: 50 });
    expect(markerBody).toBe(String(proc.pid));
    await sup.stopAll();
  });

  it('scrubs session-scoped env before handing it to an external member', async () => {
    // The load-bearing security spec. An external command inherits whatever we
    // give it and never scrubs itself, so these keys must be gone BEFORE exec.
    // Each one has a measured fleet-wide failure mode (a sibling bot's CLI home,
    // the dashboard app secret, one turn's identity) — see scrubExternalMemberEnv.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const dump = join(root, 'env.json');
    const sessionScratch = sessionTempDir(join(root, 'data'), 'sess-1');
    // The manifest pins the child cwd to the platform system-temp parent; the
    // relative TMPDIR is the scratch spelling relative to that cwd, so the child
    // resolves it back to the session scratch while resolving against the
    // supervisor cwd would miss it (the R3 cwd-alignment boundary).
    const manifestCwd = process.platform === 'win32' ? tmpdir() : '/tmp';
    const sessionTmpRelativeToCwd = sessionScratch.startsWith(`${manifestCwd}${sep}`)
      ? sessionScratch.slice(manifestCwd.length + 1)
      : sessionScratch;
    const poisoned: NodeJS.ProcessEnv = {
      CODEX_HOME: '/some/bot/home',                       // sibling CLI home
      CLAUDE_CONFIG_DIR: '/some/bot/claude',
      CLAUDECODE: '1',                                    // claude session marker
      BOTMUX_WORKFLOW: '1',                               // workflow marker
      BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET: 'top-secret', // app secret
      NO_COLOR: '1',                                      // invoker terminal
      BOTMUX_SESSION_ID: 'sess-1',                        // turn identity
      TMPDIR: sessionScratch,                             // ephemeral session scratch
      TMP: sessionScratch,
      TEMP: sessionScratch,
      // resolveFleetDaemonEnv pins this for EVERY supervised member, so a real
      // external member always arrives carrying it. Telling a third-party service
      // that 90 means "clean exit" is exactly what the old pm2 path refused to do.
      BOTMUX_PM2_GRACEFUL_EXIT_CODE: '90',
      KEEP_ME: 'yes',                                     // unrelated: must survive
    };
    const svc: FleetBotSpec = {
      name: 'botmux-plugin-env', appId: '', botIndex: -1, logBaseName: 'plugin-env',
      external: {
        // The manifest pins its own spawn cwd, different from the supervisor's
        // cwd; the relative TMPDIR below must be resolved against THIS cwd.
        cwd: manifestCwd,
        command: process.execPath,
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env));`
          + `process.on('SIGTERM',()=>process.exit(90)); setInterval(()=>{},1000);`],
        // A manifest that TRIES to revive scrubbed keys. The scrub runs after this
        // merge, so it must win: otherwise a plugin could point itself at a
        // sibling bot's CLI home just by naming it here. The TMPDIR value is a
        // RELATIVE session spelling paired with the manifest cwd (R3/R4 probes).
        env: {
          PLUGIN_OWN: 'set-by-manifest',
          CLAUDE_CONFIG_DIR: '/manifest/claude',
          BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET: 'manifest-secret',
          BOTMUX_PM2_GRACEFUL_EXIT_CODE: '90',
          NO_COLOR: '1',
          TMPDIR: sessionTmpRelativeToCwd,
        },
      },
    };
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: poisoned, cwd: root, log: () => {},
    });
    sup.start([svc]);
    const seen = await waitForJsonFile<Record<string, string>>(dump, { timeoutMs: 5_000, intervalMs: 50 });
    killLater(readFleetState(statePath)?.procs[0]?.pid);

    for (const key of [
      'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'BOTMUX_WORKFLOW',
      'BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET', 'NO_COLOR', 'BOTMUX_SESSION_ID',
      'TMPDIR', 'TMP', 'TEMP',
      // The graceful-exit sentinel: our own private handshake, never handed to a
      // third-party program (the pm2 path stripped it too).
      'BOTMUX_PM2_GRACEFUL_EXIT_CODE',
    ]) {
      expect(seen[key], `${key} must be scrubbed`).toBeUndefined();
    }
    // Unrelated env still passes through. The manifest's own env is merged BEFORE
    // the scrub, so a key outside the scrubbed families survives while the four it
    // tried to revive above are still gone — asserted by the loop.
    expect(seen.KEEP_ME).toBe('yes');
    expect(seen.PLUGIN_OWN).toBe('set-by-manifest');
    expect(seen.TERM).toBe('xterm-256color');   // re-pinned, not deleted
    await sup.stopAll();
  });

  it('restarts an external member that exits 90 instead of retiring it', async () => {
    // 90 is OUR private "clean shutdown" sentinel, honoured for the bot daemons
    // and the dashboard. A plugin service has never heard of it and may use 90 as
    // an ordinary failure code, so honouring it there would silently retire the
    // service — with state showing a bland 'stopped' — defeating the crash-restart
    // machinery that is the whole reason it is supervised. Under pm2 this could
    // not happen: plugin apps were never given stop_exit_codes.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const beats = join(root, 'beats');
    const svc: FleetBotSpec = {
      name: 'botmux-plugin-90', appId: '', botIndex: -1, logBaseName: 'plugin-90',
      external: {
        command: process.execPath,
        // Appends one byte per launch, then exits with OUR sentinel code.
        args: ['-e', `require('fs').appendFileSync(${JSON.stringify(beats)}, 'x'); process.exit(90);`],
      },
    };
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 3, restartDelayMs: 40 }, log: () => {},
    });
    sup.start([svc]);
    // It must be relaunched: two separate launches prove 90 was read as a crash.
    const relaunched = await waitFor(() =>
      existsSync(beats) && readFileSync(beats, 'utf-8').length >= 2);
    expect(relaunched).toBe(true);
    // And the restart tally really moved (not just a coincidental double spawn).
    expect(await waitFor(() => (readFleetState(statePath)?.procs[0]?.restarts ?? 0) >= 1)).toBe(true);
    killLater(readFleetState(statePath)?.procs[0]?.pid);
    await sup.stopAll();
  });

  it('leaves bot and dashboard env UNCHANGED (the new branch must not leak)', async () => {
    // The regression guard for this whole change: adding the external branch must
    // not alter what our own members receive. A bot daemon still gets its index
    // and the base env verbatim — including keys the external scrub strips, which
    // bot daemons legitimately still see because they scrub in their own boot.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const dump = join(root, 'bot-env.json');
    const DUMPER = `
      require('fs').writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env));
      process.on('SIGTERM', () => process.exit(90));
      setInterval(() => {}, 1000);
    `;
    const base: NodeJS.ProcessEnv = {
      CODEX_HOME: '/bot/home', NO_COLOR: '1', KEEP_ME: 'yes',
      // A bot daemon MUST keep the sentinel: it is how it reports a clean shutdown
      // as 90 instead of 0. Only external members are denied it, so this key is
      // the sharpest probe for the external scrub leaking onto our own members.
      BOTMUX_PM2_GRACEFUL_EXIT_CODE: '90',
    };
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, DUMPER), daemonEnv: base, cwd: root, log: () => {},
    });
    sup.start([{ name: 'botmux-0', appId: 'cli_a', botIndex: 0 }]);
    const seen = await waitForJsonFile<Record<string, string>>(dump, { timeoutMs: 5_000, intervalMs: 50 });
    killLater(readFleetState(statePath)?.procs[0]?.pid);
    // Passed through untouched — NOT scrubbed. If this ever starts failing, the
    // external scrub has leaked onto our own members.
    expect(seen.CODEX_HOME).toBe('/bot/home');
    expect(seen.NO_COLOR).toBe('1');
    expect(seen.KEEP_ME).toBe('yes');
    expect(seen.BOTMUX_PM2_GRACEFUL_EXIT_CODE).toBe('90');
    expect(seen.BOTMUX_BOT_INDEX).toBe('0');    // bots still get their index
    await sup.stopAll();
  });

  it('gives an external member the same crash-restart machinery as a bot', async () => {
    // The reason to reuse the supervisor at all: a plugin service must be
    // restarted on crash exactly like a bot daemon, with the same restart tally.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const svc: FleetBotSpec = {
      name: 'botmux-plugin-crash', appId: '', botIndex: -1, logBaseName: 'plugin-crash',
      external: { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000);'] },
    };
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root,
      policy: { maxRestarts: 10, restartDelayMs: 50 }, log: () => {},
    });
    sup.start([svc]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'online');
    const oldPid = readFleetState(statePath)!.procs[0].pid;
    process.kill(oldPid, 'SIGKILL');
    const restarted = await waitFor(() => {
      const p = readFleetState(statePath)?.procs[0];
      return !!p && p.status === 'online' && p.pid !== oldPid && p.pid > 1 && p.restarts >= 1;
    });
    expect(restarted).toBe(true);
    killLater(readFleetState(statePath)?.procs[0]?.pid);
    await sup.stopAll();
  });

  it('honours an external member cwd', async () => {
    const root = tmp();
    const workdir = join(root, 'svc-cwd');
    mkdirSync(workdir, { recursive: true });
    const statePath = join(root, 'fleet.json');
    const dump = join(root, 'cwd.txt');
    const svc: FleetBotSpec = {
      name: 'botmux-plugin-cwd', appId: '', botIndex: -1, logBaseName: 'plugin-cwd',
      external: {
        command: process.execPath,
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(dump)}, process.cwd());`
          + `process.on('SIGTERM',()=>process.exit(90)); setInterval(()=>{},1000);`],
        cwd: workdir,
      },
    };
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {},
    });
    sup.start([svc]);
    const seenCwd = await waitForFileContent(dump, realpathSync(workdir), { timeoutMs: 5_000, intervalMs: 50 });
    killLater(readFleetState(statePath)?.procs[0]?.pid);
    expect(seenCwd).toBe(realpathSync(workdir));
    await sup.stopAll();
  });

  it('drainCommands restarts an external member from its SPEC, not the queue payload', async () => {
    // The queue only carries (name, appId, botIndex) — enough to respawn a bot
    // daemon, but it cannot describe an external member's command. Rebuilding the
    // spec from the payload alone would spawn a plugin service through
    // resolveEntrySpawn (i.e. as a bot daemon) AND skip the env scrub, so a queued
    // start-bot must resolve through knownSpecs, which start() populates.
    //
    // NOTE: one supervisor per spec here. `stopAll()` sets `stopping` permanently
    // (by design — it is the shutdown path), so a supervisor that has stopped can
    // never spawn again; reusing one would make this pass for the wrong reason.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const marker = join(root, 'external-ran.txt');
    const svc: FleetBotSpec = {
      name: 'botmux-plugin-drain', appId: '', botIndex: -1, logBaseName: 'plugin-drain',
      external: {
        command: process.execPath,
        // NOTE: build the newline with String.fromCharCode(10), not a `\n` escape.
        // This is a TEMPLATE literal, so `\n` here becomes a REAL newline inside
        // the child's `-e` source — which puts a line break in the middle of a JS
        // string and makes the child die with a parse error (exit 1). That looked
        // exactly like "the supervisor spawned the wrong thing", so it is worth
        // spelling out.
        args: ['-e', `require('fs').appendFileSync(${JSON.stringify(marker)}, 'ran' + String.fromCharCode(10));`
          + `process.on('SIGTERM',()=>process.exit(90)); setInterval(()=>{},1000);`],
      },
    };
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {},
    });
    sup.start([svc]);
    await waitFor(() => existsSync(marker));
    const runsAfterStart = readFileSync(marker, 'utf-8').trim().split('\n').length;

    // stop-bot then start-bot through the QUEUE (the SIGHUP path). No stopAll(),
    // so this supervisor is still live and the restart really goes through
    // drainCommands → knownSpecs.
    await sup.drainCommands([
      { id: 'c1', op: 'stop-bot', name: svc.name, appId: '', botIndex: -1, at: new Date().toISOString() },
    ]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'stopped');
    await sup.drainCommands([
      { id: 'c2', op: 'start-bot', name: svc.name, appId: '', botIndex: -1, at: new Date().toISOString() },
    ]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'online');
    killLater(readFileSync(marker, 'utf-8') ? readFleetState(statePath)?.procs[0]?.pid : undefined);

    // The marker grew → the EXTERNAL command ran again. Had the spec been rebuilt
    // from the payload, the supervisor would have run fakeDist's STAY script
    // instead and never touched the marker.
    const runsAfterRestart = await waitFor(
      () => readFileSync(marker, 'utf-8').trim().split('\n').length > runsAfterStart,
    );
    expect(runsAfterRestart).toBe(true);
    await sup.stopAll();
  });

  it('persists configHash for an external member and clears it for a bot', async () => {
    // The "running from a stale config" signal. pm2 kept it in its own app
    // metadata; fleet-state has to carry it instead, or a definition change can
    // never be detected after the spawn.
    const root = tmp();
    const statePath = join(root, 'fleet.json');
    const sup = new FleetSupervisor({
      statePath, distDir: fakeDist(root, STAY), daemonEnv: {}, cwd: root, log: () => {},
    });
    sup.start([{
      name: 'botmux-plugin-hash', appId: '', botIndex: -1, logBaseName: 'plugin-hash',
      external: { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000);'], configHash: 'h1' },
    }]);
    await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'online');
    killLater(readFleetState(statePath)?.procs[0]?.pid);
    expect(readFleetState(statePath)!.procs[0].configHash).toBe('h1');
    await sup.stopAll();

    // A bot daemon must NOT carry one — the key stays absent so existing state
    // files (and their assertions) are byte-identical.
    const root2 = tmp();
    const statePath2 = join(root2, 'fleet.json');
    const sup2 = new FleetSupervisor({
      statePath: statePath2, distDir: fakeDist(root2, STAY), daemonEnv: {}, cwd: root2, log: () => {},
    });
    sup2.start([{ name: 'botmux-0', appId: 'cli_a', botIndex: 0 }]);
    await waitFor(() => readFleetState(statePath2)?.procs[0]?.status === 'online');
    killLater(readFleetState(statePath2)?.procs[0]?.pid);
    expect(readFleetState(statePath2)!.procs[0]).not.toHaveProperty('configHash');
    await sup2.stopAll();
  });
});
