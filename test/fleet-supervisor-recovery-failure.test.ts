import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetSupervisor, pidAlive, type FleetBotSpec } from '../src/core/fleet-supervisor.js';
import { waitFleetOnline } from '../src/core/fleet-runtime.js';
import { freshProc, type FleetState } from '../src/core/fleet-supervisor-policy.js';
import { readFleetState, writeFleetState } from '../src/core/fleet-state-store.js';
import { readFleetDurableProcessIdentity } from '../src/utils/process-identity.js';
import { fleetProcessIdentityRuntime, readFleetProcessCommandLine } from '../src/core/fleet-process-identity.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const fault = vi.hoisted(() => ({
  path: '', pid: 0, otherPid: 0, transition: '', failed: false,
  calls: 0, failOnCall: 0, capture: false, captured: [] as string[],
}));
// Inject one write failure at the real store's atomic-write boundary. The rest
// of locking, persistence, process identity and supervision remains real.
vi.mock('../src/utils/atomic-write.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/utils/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      if (args[0] === fault.path && !fault.failed) {
        fault.calls += 1;
        if (fault.capture) fault.captured.push(String(args[1]));
        if (fault.transition === 'stop-last' && fault.failOnCall > 0 && fault.calls >= fault.failOnCall) {
          fault.failed = true;
          throw Object.assign(new Error('injected final stop write failure'), { code: 'ENOSPC' });
        }
        // Capture-only mode: record payloads but never inject a fault.
        if (fault.transition === 'p3-capture') return actual.atomicWriteFileSync(...args);
        const state = JSON.parse(String(args[1])) as FleetState;
        const launched = state.procs.find(p => p.name === 'fixture-member' && p.status === 'online' && p.pid > 1);
        if (launched && fault.transition.startsWith('spawn-')) {
          fault.pid = launched.pid;
          fault.failed = true;
          if (fault.transition === 'spawn-after') actual.atomicWriteFileSync(...args);
          if (fault.transition === 'spawn-foreign') {
            launched.pid = fault.otherPid;
            launched.processStart = readFleetDurableProcessIdentity(fault.otherPid);
            actual.atomicWriteFileSync(args[0], JSON.stringify(state), args[2]);
          }
          throw Object.assign(new Error('injected spawn state failure'), { code: 'ENOSPC' });
        }
        if (fault.transition === 'retire-drop'
          ? state.procs.length === 0
          : state.procs.some(p => fault.transition === 'admission'
            ? p.pid === fault.pid && p.status === 'launching'
            // The completion write clears the old pid. A configured member is
            // kept 'launching' (respawn pending) after #4865; accept both so the
            // fault still binds to this pid-0 completion write.
            : p.name === 'botmux-old' && p.pid === 0 && (p.status === 'stopped' || p.status === 'launching'))) {
          fault.failed = true;
          throw Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' });
        }
      }
      return actual.atomicWriteFileSync(...args);
    },
  };
});

describe('fleet orphan retirement with a failed durable write', () => {
  it('retains a removed online daemon when the first retirement write fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-removed-write-failure-'));
    const statePath = join(root, 'fleet.json');
    const distDir = join(root, 'dist'); mkdirSync(distDir);
    const script = join(distDir, 'index-daemon.js');
    writeFileSync(script, "process.on('SIGTERM', () => process.exit(90)); setInterval(() => {}, 1000); console.log('ready');");
    const orphan = spawnTsScript(script, [], { stdio: ['ignore', 'pipe', 'pipe'] });
    const sup = new FleetSupervisor({ statePath, distDir, cwd: root, daemonEnv: {}, log: () => {} });
    try {
      let output = '';
      for await (const data of orphan.stdout!) {
        output += data.toString();
        if (output.includes('ready')) break;
      }
      expect(output).toContain('ready');
      writeFleetState(statePath, { supervisorPid: 999_999, supervisorStartedAt: 'prior',
        procs: [freshProc('botmux-removed', 'cli_a', orphan.pid!, 'T')] });
      Object.assign(fault, { path: statePath, pid: orphan.pid!, transition: 'admission', failed: false });
      vi.useFakeTimers();
      sup.start([]);
      await vi.advanceTimersByTimeAsync(500);
      expect(fault.failed).toBe(true);
      expect(readFleetState(statePath)!.procs).toMatchObject([{ pid: orphan.pid, status: 'launching' }]);
      expect(pidAlive(orphan.pid!)).toBe(true);
      sup.start([]);
      if (orphan.exitCode === null && orphan.signalCode === null) await once(orphan, 'exit');
      await vi.advanceTimersByTimeAsync(500);
      expect(readFleetState(statePath)!.procs).toEqual([]);
    } finally {
      fault.path = '';
      if (orphan.exitCode === null && orphan.signalCode === null) {
        const exited = once(orphan, 'exit'); orphan.kill('SIGKILL'); await exited;
      }
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(2000);
      vi.useRealTimers();
      await sup.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['admission', 'completion'])('recovers after one %s write fails without reporting an orphan healthy', async transition => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-write-failure-'));
    const statePath = join(root, 'fleet.json');
    const distDir = join(root, 'dist'); mkdirSync(distDir);
    const script = join(distDir, 'index-daemon.js');
    writeFileSync(script, "process.on('SIGTERM', () => process.exit(90)); setInterval(() => {}, 1000); console.log('ready');");
    const orphan = spawnTsScript(script, [], { stdio: ['ignore', 'pipe', 'pipe'] });
    const sup = new FleetSupervisor({ statePath, distDir, cwd: root, daemonEnv: {}, log: () => {} });
    const spec = { name: 'botmux-renamed', appId: 'cli_a', botIndex: 0 };
    try {
      let output = '';
      for await (const data of orphan.stdout!) {
        output += data.toString();
        if (output.includes('ready')) break;
      }
      expect(output).toContain('ready');
      writeFleetState(statePath, { supervisorPid: 999_999, supervisorStartedAt: 'prior',
        procs: [freshProc('botmux-old', 'cli_a', orphan.pid!, 'T')] });
      Object.assign(fault, { path: statePath, pid: orphan.pid!, transition, failed: false });
      vi.useFakeTimers();
      sup.start([spec]);
      if (transition === 'admission') {
        await vi.advanceTimersByTimeAsync(500);
        expect(fault.failed).toBe(true);
        expect(waitFleetOnline([spec], 0, statePath).healthy).toBe(false);
        expect(readFleetState(statePath)!.procs[0].pid).toBe(orphan.pid);
        expect(pidAlive(orphan.pid!)).toBe(true);
        sup.start([spec]);
      }
      if (orphan.exitCode === null && orphan.signalCode === null) await once(orphan, 'exit');
      await vi.advanceTimersByTimeAsync(500);
      expect(fault.failed).toBe(true);
      expect(waitFleetOnline([spec], 0, statePath).healthy).toBe(true);
      expect(readFleetState(statePath)!.procs[0].pid).not.toBe(orphan.pid);
    } finally {
      fault.path = '';
      if (orphan.exitCode === null && orphan.signalCode === null) {
        const exited = once(orphan, 'exit'); orphan.kill('SIGKILL'); await exited;
      }
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(2000);
      vi.useRealTimers();
      await sup.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function waitForChildExitAndReap(
    child: ReturnType<typeof spawnTsScript>,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    if (child.exitCode === null && child.signalCode === null) {
      const remaining = Math.max(0, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          once(child, 'exit').catch(() => {}),
          new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (child.exitCode === null && child.signalCode === null) return false;
    while (child.pid && pidAlive(child.pid) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    return !child.pid || !pidAlive(child.pid);
  }

  it('keeps an explicit stop terminal as stopped when the final re-assert write fails (#4996 R2)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-stop-final-write-'));
    const statePath = join(root, 'fleet.json');
    const distDir = join(root, 'dist'); mkdirSync(distDir);
    const script = join(distDir, 'hold.js');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    const orphan = spawnTsScript(script, [], { stdio: 'ignore' });
    const name = 'botmux-stop-final';
    const spec: FleetBotSpec = {
      name, appId: '', botIndex: -1,
      external: { command: process.execPath, args: [script] },
    };
    const sup = new FleetSupervisor({ statePath, distDir, cwd: root, daemonEnv: {}, log: () => {} });
    try {
      // bun 的 spawn 在子进程 exec 完成前就返回，此时 /proc/<pid>/cmdline 为空。这一行没有
      // processStart，只能靠命令行认人；读到空值会被当成 pid 复用，不发 SIGTERM（#5084）。
      const commandReady = () => readFleetProcessCommandLine(orphan.pid!)?.includes(script) === true;
      const deadline = Date.now() + 3000;
      while (!commandReady() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
      expect(commandReady()).toBe(true);
      writeFleetState(statePath, {
        supervisorPid: 999_999, supervisorStartedAt: 'prior',
        procs: [freshProc(name, '', orphan.pid!, 'T')],
      });
      // Register the spec without running start() so the live pid is an untracked
      // orphan that stopOneBot retires directly.
      (sup as unknown as { knownSpecs: Map<string, FleetBotSpec> }).knownSpecs.set(name, spec);

      // The explicit-stop path writes state three times: retire first (launching,
      // pid kept), retire completion (terminal), stopOneBot re-assert (stopped).
      // Fail the LAST write: retire's completion must already be 'stopped'.
      Object.assign(fault, { path: statePath, transition: 'stop-last', failed: false, calls: 0, failOnCall: 3 });
      await expect(sup.stopOneBot(name)).rejects.toThrow('injected final stop write failure');

      const row = readFleetState(statePath)!.procs.find(p => p.name === name);
      expect(row?.status).toBe('stopped');
      expect(row?.pid ?? 0).toBe(0);
      // Wait for ChildProcess exit + OS reap rather than polling kill(pid, 0) for
      // a fixed 5s: under heavy Bun shard load a terminated child can stay in
      // zombie state until waitpid runs, causing pidAlive() to return true (#5849).
      const gone = await waitForChildExitAndReap(orphan, 15_000);
      expect(gone).toBe(true);
    } finally {
      fault.path = '';
      if (orphan.pid && pidAlive(orphan.pid)) { try { process.kill(orphan.pid, 'SIGKILL'); } catch { /* gone */ } }
      orphan.kill('SIGKILL');
      await sup.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);

  it('shares a later explicit-stop intent with an in-flight start retirement so completion is stopped even if the final write fails (#4996 R3)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-dedup-intent-'));
    const statePath = join(root, 'fleet.json');
    const distDir = join(root, 'dist'); mkdirSync(distDir);
    // SIGTERM-trapped orphan: the start-path retirement stays in its poll loop
    // until the test SIGKILLs it after stopOneBot has joined the shared promise.
    const script = join(distDir, 'trap.js');
    const readyFile = join(root, 'trap.ready');
    writeFileSync(script, `const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(${JSON.stringify(readyFile)}, '1'); setInterval(() => {}, 1000);\n`);
    const name = 'botmux-dedup-intent';
    const spec: FleetBotSpec = {
      name, appId: '', botIndex: -1,
      external: { command: process.execPath, args: [script], killTimeoutMs: 60_000 },
    };
    const orphan = spawnTsScript(script, [], { stdio: 'ignore' });
    const orphanPid = orphan.pid!;
    const sup = new FleetSupervisor({
      statePath, distDir, cwd: root, daemonEnv: {}, log: () => {}, killTimeoutMs: 60_000,
    });
    try {
      const aliveDeadline = Date.now() + 10_000;
      while (Date.now() < aliveDeadline && !existsSync(readyFile)) {
        await new Promise(r => setTimeout(r, 20));
      }
      expect(existsSync(readyFile)).toBe(true);
      writeFleetState(statePath, {
        supervisorPid: 0, supervisorStartedAt: 'prior',
        procs: [freshProc(name, '', orphanPid, 'T')],
      });
      // Writes after this arming point: claim(1), retire first(2), reconcile(3),
      // retire completion(4), stopOneBot re-assert(5). Fail the last one.
      Object.assign(fault, {
        path: statePath, transition: 'stop-last', failed: false, calls: 0, failOnCall: 5,
        capture: false, captured: [],
      });
      sup.start([spec]);
      // Joins the in-flight start-intent retirement and records explicit intent.
      const stopP = sup.stopOneBot(name);
      await Promise.resolve();
      try { process.kill(orphanPid, 'SIGKILL'); } catch { /* already gone */ }
      await expect(stopP).rejects.toThrow('injected final stop write failure');

      // The shared retirement's completion write must already be 'stopped'
      // thanks to the joined explicit-stop intent, so the failed re-assert does
      // not leave a false 'launching' with no pending timer.
      const row = readFleetState(statePath)!.procs.find(p => p.name === name);
      expect(row?.status).toBe('stopped');
      expect(row?.pid ?? 0).toBe(0);
    } finally {
      fault.path = '';
      if (orphan.pid && pidAlive(orphan.pid)) { try { process.kill(orphan.pid, 'SIGKILL'); } catch { /* gone */ } }
      orphan.kill('SIGKILL');
      await sup.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it('pins the reconcile dead-PID call site to launching for a configured row (#4996 P3)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-reconcile-write-'));
    const statePath = join(root, 'fleet.json');
    const distDir = join(root, 'dist'); mkdirSync(distDir);
    const script = join(distDir, 'hold.js');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    const name = 'botmux-p3-reconcile';
    const targetPid = 999_997; // nonexistent, but the runtime lies on the first probe
    const spec: FleetBotSpec = {
      name, appId: 'cli_p3', botIndex: 0,
      external: { command: process.execPath, args: [script] },
    };
    writeFleetState(statePath, {
      supervisorPid: 0, supervisorStartedAt: 'prior',
      procs: [freshProc(name, 'cli_p3', targetPid, 'T')],
    });
    let targetCalls = 0;
    const runtime = {
      ...fleetProcessIdentityRuntime,
      pidExists: (pid: number) => {
        if (pid === targetPid) {
          targetCalls += 1;
          // Retire's inspection probes first: report present-but-unverifiable so
          // it aborts before its terminal write. The reconcile liveness probe is
          // the second call and sees the pid gone, exercising line 431 itself.
          return targetCalls === 1;
        }
        return fleetProcessIdentityRuntime.pidExists(pid);
      },
    };
    const sup = new FleetSupervisor({
      statePath, distDir, cwd: root, daemonEnv: {}, log: () => {}, processIdentityRuntime: runtime,
    });
    Object.assign(fault, {
      path: statePath, transition: 'p3-capture', failed: false, calls: 0, failOnCall: 0,
      capture: true, captured: [] as string[],
    });
    try {
      sup.start([spec]);
      const reconcileWrite = fault.captured
        .map((raw) => JSON.parse(raw) as FleetState)
        .map((s) => s.procs.find((p) => p.name === name))
        .find((p) => p && p.pid === 0);
      expect(reconcileWrite).toBeDefined();
      expect(reconcileWrite?.status).toBe('launching');
    } finally {
      fault.path = '';
      fault.capture = false;
      fault.captured = [];
      await sup.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('drops an unconfigured recycled pid row in start() filter when retireUnowned completion write fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-recycled-filter-'));
    const statePath = join(root, 'fleet.json');
    const distDir = join(root, 'dist'); mkdirSync(distDir);
    const script = join(distDir, 'unrelated.js');
    writeFileSync(script, "setInterval(() => {}, 1000); console.log('ready');");
    const unrelated = spawnTsScript(script, [], { stdio: ['ignore', 'pipe', 'pipe'] });
    const sup = new FleetSupervisor({ statePath, distDir, cwd: root, daemonEnv: {}, log: () => {} });
    try {
      let output = '';
      for await (const data of unrelated.stdout!) {
        output += data.toString();
        if (output.includes('ready')) break;
      }
      const currentIdentity = readFleetDurableProcessIdentity(unrelated.pid!);
      if (!currentIdentity) throw new Error('cannot read unrelated fixture identity');
      writeFleetState(statePath, {
        supervisorPid: 0, supervisorStartedAt: 'prior',
        procs: [{
          ...freshProc('botmux-plugin-recycled', '', unrelated.pid!, 'T'),
          processStart: `${currentIdentity}:recycled`,
        }],
      });
      Object.assign(fault, { path: statePath, pid: unrelated.pid!, transition: 'retire-drop', failed: false });
      sup.start([]);
      expect(fault.failed).toBe(true);
      expect(readFleetState(statePath)!.procs).toEqual([]);
      expect(pidAlive(unrelated.pid!)).toBe(true);
    } finally {
      fault.path = '';
      if (unrelated.exitCode === null && unrelated.signalCode === null) {
        const exited = once(unrelated, 'exit'); unrelated.kill('SIGKILL'); await exited;
      }
      await sup.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
});


describe('fleet member startup with a failed durable write', () => {
  it.each(['before', 'after'])('reconciles a write error %s publishing the spawned generation', async when => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-spawn-commit-'));
    const statePath = join(root, 'fleet.json');
    // Each fixture exits on its own when the test removes its directory, even if
    // an unfixed supervisor loses the child handle from the failed write.
    const spec = {
      name: 'fixture-member', appId: '', botIndex: -1,
      external: { command: process.execPath, args: ['-e',
        "setInterval(() => { if (!require('node:fs').existsSync(process.argv[1])) process.exit(0); }, 20)", root],
        autorestart: false },
    };
    const sup = new FleetSupervisor({ statePath, distDir: root, cwd: root, daemonEnv: {}, log: () => {} });
    try {
      sup.start([]);
      const initial = readFleetState(statePath)!;
      const previous = { ...freshProc(spec.name, spec.appId, 0, 'old'), generation: 4, status: 'stopped' as const };
      writeFleetState(statePath, { ...initial, procs: [previous] });
      Object.assign(fault, { path: statePath, pid: 0, transition: 'spawn-' + when, failed: false });
      if (when === 'before') {
        await expect(sup.upsertExternal(spec)).rejects.toThrow('injected spawn state failure');
        expect(() => sup.startOneBot(spec)).toThrow(/waiting for unrecorded child/);
        const deadline = Date.now() + 10_000;
        while (pidAlive(fault.pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
        expect(pidAlive(fault.pid)).toBe(false);
        expect(readFleetState(statePath)?.procs).toEqual([previous]);
      } else {
        await sup.upsertExternal(spec);
        expect(pidAlive(fault.pid)).toBe(true);
      }
      expect(fault.failed).toBe(true);
      await sup.upsertExternal(spec);
      const row = readFleetState(statePath)?.procs.find(p => p.name === spec.name);
      expect(row?.status).toBe('online');
      expect(row?.generation).toBe(5);
      expect(row?.pid === fault.pid).toBe(when === 'after');
      expect(pidAlive(row!.pid)).toBe(true);
      await sup.stopOneBot(spec.name);
      expect(pidAlive(row!.pid)).toBe(false);
    } finally {
      fault.path = '';
      await sup.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a live foreign row of the same name when stopping during admission rollback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-failed-start-foreign-'));
    const statePath = join(root, 'fleet.json');
    const script = join(root, 'child.cjs');
    writeFileSync(script, "setInterval(() => { if (!require('node:fs').existsSync(__filename)) process.exit(0); }, 20);");
    const other = spawnTsScript(script, [], { stdio: 'ignore' });
    const spec = { name: 'fixture-member', appId: '', botIndex: -1,
      external: { command: process.execPath, args: [script], autorestart: false } };
    const sup = new FleetSupervisor({ statePath, distDir: root, cwd: root, daemonEnv: {}, log: () => {} });
    try {
      await once(other, 'spawn');
      sup.start([]);
      Object.assign(fault, { path: statePath, otherPid: other.pid!, transition: 'spawn-foreign', failed: false });
      expect(() => sup.startOneBot(spec)).toThrow('injected spawn state failure');
      await sup.stopAll();
      expect(pidAlive(other.pid!)).toBe(true);
      expect(readFleetState(statePath)?.procs).toMatchObject([{ pid: other.pid, status: 'online', generation: 1 }]);
    } finally {
      fault.path = '';
      if (other.exitCode === null && other.signalCode === null) {
        const exited = once(other, 'exit'); other.kill('SIGKILL'); await exited;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks a renamed retry of the same bot until exit, while allowing an unrelated bot to start', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-spawn-retry-'));
    const statePath = join(root, 'fleet.json');
    writeFileSync(join(root, 'index-daemon.js'), "setInterval(() => { if (!require('node:fs').existsSync(__filename)) process.exit(0); }, 20);");
    const spec = { name: 'fixture-member', appId: 'cli_one', botIndex: 0 };
    const renamed = { ...spec, name: 'fixture-renamed' };
    const sibling = { name: 'other-member', appId: 'cli_two', botIndex: 1 };
    const sup = new FleetSupervisor({ statePath, distDir: root, cwd: root, daemonEnv: {}, log: () => {} });
    try {
      sup.start([]);
      Object.assign(fault, { path: statePath, transition: 'spawn-before', failed: false });
      expect(() => sup.startOneBot(spec)).toThrow('injected spawn state failure');
      expect(() => sup.startOneBot(renamed)).toThrow(/waiting for unrecorded child/);
      sup.startOneBot(sibling);
      const siblingRow = readFleetState(statePath)!.procs.find(p => p.name === sibling.name)!;
      expect(pidAlive(siblingRow.pid)).toBe(true);
      const deadline = Date.now() + 10_000;
      while (pidAlive(fault.pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      expect(pidAlive(fault.pid)).toBe(false);
      sup.startOneBot(renamed);
      const rows = readFleetState(statePath)!.procs;
      expect(rows).toHaveLength(2);
      expect(rows.find(p => p.name === sibling.name)).toEqual(siblingRow);
      expect(rows.find(p => p.name === renamed.name)?.status).toBe('online');
    } finally {
      fault.path = '';
      await sup.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('contains an uncommitted crash-restart inside its timer and lets an explicit retry recover', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-scheduled-admission-'));
    const statePath = join(root, 'fleet.json');
    const script = join(root, 'member.cjs');
    writeFileSync(script, `
      const fs = require('node:fs');
      setInterval(() => {
        if (!fs.existsSync(__filename)) process.exit(0);
        if (fs.existsSync(process.argv[2])) { fs.unlinkSync(process.argv[2]); process.exit(1); }
      }, 20);
    `);
    const member = { name: 'fixture-member', appId: '', botIndex: -1,
      external: { command: process.execPath, args: [script, join(root, 'crash')], autorestart: true } };
    const sibling = { ...member, name: 'healthy', external: { ...member.external, args: [script, join(root, 'unused')] } };
    const log = vi.fn();
    const sup = new FleetSupervisor({ statePath, distDir: root, cwd: root, daemonEnv: {}, log,
      policy: { maxRestarts: 3, restartDelayMs: 50 } });
    try {
      sup.start([]);
      await sup.upsertExternal(member);
      await sup.upsertExternal(sibling);
      const healthy = readFleetState(statePath)!.procs.find(p => p.name === sibling.name)!;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      writeFileSync(join(root, 'crash'), '');
      const deadline = Date.now() + 3_000;
      while (readFleetState(statePath)?.procs.find(p => p.name === member.name)?.status !== 'launching' && Date.now() < deadline) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(readFleetState(statePath)!.procs.find(p => p.name === member.name)?.status).toBe('launching');
      Object.assign(fault, { path: statePath, transition: 'spawn-before', failed: false, pid: 0 });
      await vi.advanceTimersByTimeAsync(50);
      expect(fault.failed).toBe(true);
      expect(log.mock.calls.some(([message]) => String(message).includes('injected spawn state failure'))).toBe(true);
      vi.useRealTimers();
      await vi.waitFor(() => expect(pidAlive(fault.pid)).toBe(false), { timeout: 10_000, interval: 50 });
      await sup.upsertExternal(member);
      const rows = readFleetState(statePath)!.procs;
      expect(rows.find(p => p.name === member.name)).toMatchObject({ status: 'online', generation: 2 });
      expect(rows.find(p => p.name === sibling.name)).toEqual(healthy);
      expect(pidAlive(healthy.pid)).toBe(true);
    } finally {
      if (vi.isFakeTimers()) vi.useRealTimers();
      fault.path = '';
      await sup.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
