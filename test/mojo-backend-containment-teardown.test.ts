/**
 * Behavioural tests for mojo containment teardown & multi-turn child cleanup:
 *
 *   1. `killCgroupHandle`: writes `cgroup.kill`, respects boot-id-changed / gone,
 *      falls back to verified recursive `cgroupSubtreePids` SIGKILL when unwritable
 *      or when `forceFallback` is requested, and fails closed on unreadable state.
 *   2. `MojoBackend.dischargeContainment`: actively terminates surviving `cgroup`
 *      handles (with bounded settle wait) instead of turning `/close` into a
 *      permanent tombstone, while staying fail-closed for unkillable members and
 *      releasing on `boot-id-changed`.
 *   3. `proveWorkerlessLocalSubtree`: actively terminates surviving `cgroup` and
 *      verified `tree-identity` handles after a worker crash before proving
 *      quiescence, while refusing recycled-pid group kills and unkillable trees.
 *   4. Multi-turn child & stderr/stdout listener cleanup: detaches stdio listeners
 *      immediately upon turn settlement and terminates ALL active turn children on
 *      `kill()` rather than leaking turns 1..N-1.
 *
 * Cross-platform (macOS + Linux): uses temp dirs, synthetic `/proc` fixtures, and
 * real short-lived child processes without any source-text assertions or fs mocks.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cancelMojoSessionById,
  MojoBackend,
  proveWorkerlessLocalSubtree,
} from '../src/adapters/backend/mojo-backend.js';
import {
  containmentHandles,
  killCgroupHandle,
  recordContainmentHandle,
  type StrongContainmentHandle,
  type WeakContainmentHandle,
} from '../src/core/mojo-containment.js';
import { syntheticProcRoot } from './helpers/synthetic-proc.js';

let dataDir: string;
let prevDataDir: string | undefined;
const spawnedChildren: ChildProcess[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'mojo-teardown-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = dataDir;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const child of spawnedChildren.splice(0)) {
    if (typeof child.pid === 'number' && child.pid > 0) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ }
    }
  }
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise<void>(r => setTimeout(r, 20));
  }
  return pred();
}

function spawnTrackedSleeper(): { child: ChildProcess; pid: number } {
  const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore', detached: true });
  spawnedChildren.push(child);
  if (typeof child.pid !== 'number' || child.pid <= 0) {
    throw new Error('failed to spawn sleeper');
  }
  return { child, pid: child.pid };
}

function makeFakeMojo(name: string, body: string): string {
  const bin = join(dataDir, name);
  writeFileSync(bin, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('killCgroupHandle', () => {
  it('writes "1\\n" to <cgroupPath>/cgroup.kill on the primary path', () => {
    const cgDir = mkdtempSync(join(dataDir, 'cg-primary-'));
    writeFileSync(join(cgDir, 'cgroup.procs'), '4242\n');
    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-primary' });
    proc.addProcess({ pid: 4242, state: 'R', startTime: 100 });

    const handle: StrongContainmentHandle = {
      kind: 'cgroup',
      sessionId: 'sess-cg-primary',
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-cg-primary',
      bootId: proc.bootId,
    };

    const killSpy = vi.fn();
    const res = killCgroupHandle(handle, { procRoot: proc.path, kill: killSpy });
    expect(res).toEqual({ method: 'cgroup.kill', signalledPids: [] });
    expect(readFileSync(join(cgDir, 'cgroup.kill'), 'utf8')).toBe('1\n');
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('returns gone when the cgroup directory no longer exists', () => {
    const handle: StrongContainmentHandle = {
      kind: 'cgroup',
      sessionId: 'sess-cg-gone',
      generation: 0,
      cgroupPath: join(dataDir, 'does-not-exist'),
      nonce: 'nonce-cg-gone',
    };
    const killSpy = vi.fn();
    expect(killCgroupHandle(handle, { kill: killSpy })).toEqual({ method: 'gone', signalledPids: [] });
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('returns boot-id-changed without writing cgroup.kill or signalling after a reboot', () => {
    const cgDir = mkdtempSync(join(dataDir, 'cg-reboot-'));
    writeFileSync(join(cgDir, 'cgroup.procs'), '4242\n');
    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-reboot', bootId: 'boot-new-0001' });
    proc.addProcess({ pid: 4242, state: 'R', startTime: 100 });

    const handle: StrongContainmentHandle = {
      kind: 'cgroup',
      sessionId: 'sess-cg-reboot',
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-cg-reboot',
      bootId: 'boot-old-0000',
    };
    const killSpy = vi.fn();
    const res = killCgroupHandle(handle, { procRoot: proc.path, kill: killSpy });
    expect(res).toEqual({ method: 'boot-id-changed', signalledPids: [] });
    expect(existsSync(join(cgDir, 'cgroup.kill'))).toBe(false);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('falls back to recursive subtree enumeration and verified SIGKILL when cgroup.kill is unwritable', () => {
    const cgDir = mkdtempSync(join(dataDir, 'cg-fallback-'));
    // A directory at cgroup.kill forces EISDIR even under root.
    mkdirSync(join(cgDir, 'cgroup.kill'));
    writeFileSync(join(cgDir, 'cgroup.procs'), `4101\n4102\n4103\n${process.pid}\n`);
    mkdirSync(join(cgDir, 'nested'));
    writeFileSync(join(cgDir, 'nested', 'cgroup.procs'), '4104\n4101\n4105\n');

    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-fallback' });
    proc.addProcess({ pid: 4101, state: 'R', startTime: 101 }); // running -> SIGKILL
    proc.addProcess({ pid: 4102, state: 'Z', startTime: 102 }); // zombie -> skip
    // 4103 absent from proc -> gone -> skip
    proc.addProcess({ pid: 4104, state: 'S', startTime: 104 }); // running in nested cgroup -> SIGKILL
    proc.addUnparsableProcess(4105); // unreadable -> skip (fail-closed in prove)
    proc.addProcess({ pid: process.pid, state: 'R', startTime: 1 }); // self -> excluded

    const handle: StrongContainmentHandle = {
      kind: 'cgroup',
      sessionId: 'sess-cg-fallback',
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-cg-fallback',
      bootId: proc.bootId,
    };

    const signalled: Array<{ pid: number; sig: NodeJS.Signals }> = [];
    const res = killCgroupHandle(handle, {
      procRoot: proc.path,
      kill: (pid, sig) => { signalled.push({ pid, sig }); },
    });

    expect(res.method).toBe('fallback-sigkill');
    expect(res.signalledPids.sort((a, b) => a - b)).toEqual([4101, 4104]);
    expect(signalled).toEqual([
      { pid: 4101, sig: 'SIGKILL' },
      { pid: 4104, sig: 'SIGKILL' },
    ]);
  });

  it('returns unreadable when cgroup.kill is unwritable and cgroup.procs cannot be read', () => {
    const cgDir = mkdtempSync(join(dataDir, 'cg-unreadable-'));
    mkdirSync(join(cgDir, 'cgroup.kill'));
    mkdirSync(join(cgDir, 'cgroup.procs')); // EISDIR on readFileSync

    const handle: StrongContainmentHandle = {
      kind: 'cgroup',
      sessionId: 'sess-cg-unreadable',
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-cg-unreadable',
    };
    const res = killCgroupHandle(handle);
    expect(res.method).toBe('unreadable');
    expect(res.signalledPids).toEqual([]);
    expect(res.reason).toBeTruthy();
  });

  it('kills a real child process via forceFallback on synthetic directories', async () => {
    const { pid } = spawnTrackedSleeper();
    const cgDir = mkdtempSync(join(dataDir, 'cg-real-fallback-'));
    writeFileSync(join(cgDir, 'cgroup.procs'), `${pid}\n`);
    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-real-fallback' });
    proc.addProcess({ pid, state: 'S', startTime: 777 });

    const handle: StrongContainmentHandle = {
      kind: 'cgroup',
      sessionId: 'sess-cg-real-fallback',
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-cg-real-fallback',
      bootId: proc.bootId,
    };

    const res = killCgroupHandle(handle, { procRoot: proc.path, forceFallback: true });
    expect(res).toEqual({ method: 'fallback-sigkill', signalledPids: [pid] });
    expect(await waitUntil(() => !isPidAlive(pid))).toBe(true);
  });
});

describe('MojoBackend.dischargeContainment with strong cgroup handles', () => {
  it('actively terminates an inherited active cgroup handle instead of wedging /close as a tombstone', async () => {
    const sessionId = 'sess-discharge-cg-live';
    const { child, pid } = spawnTrackedSleeper();
    const cgDir = mkdtempSync(join(dataDir, 'cg-discharge-live-'));
    writeFileSync(join(cgDir, 'cgroup.procs'), `${pid}\n`);

    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-discharge-live' });
    proc.addProcess({ pid, state: 'S', startTime: 333 });
    // Mirror real kernel behaviour: once the sleeper exits, remove it from synthetic cgroup & /proc.
    child.once('exit', () => {
      try { writeFileSync(join(cgDir, 'cgroup.procs'), ''); } catch { /* cleaned up */ }
      try { rmSync(join(proc.path, String(pid)), { recursive: true, force: true }); } catch { /* cleaned up */ }
    });

    recordContainmentHandle({
      kind: 'cgroup',
      sessionId,
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-discharge-cg',
      bootId: proc.bootId,
    });

    class SynthBackend extends MojoBackend {
      protected override get procRoot(): string { return proc.path; }
      protected override get terminationProofBudgetMs(): number { return 2_000; }
    }

    const backend = new SynthBackend({ model: 'default' } as never, sessionId);
    expect(backend['lastTurnPid']).toBeNull();

    const destroy = await backend.destroySession();
    expect(destroy.ok).toBe(true);
    expect(destroy.residual).toBe('local_subtree_boundary_unproven');
    expect(readFileSync(join(cgDir, 'cgroup.kill'), 'utf8')).toBe('1\n');
    expect(await waitUntil(() => !isPidAlive(pid))).toBe(true);
    // Same-boot cgroup-empty is diagnostic only: the close succeeds with residual
    // and the durable handle stays to preserve the device-isolation blocker.
    expect(containmentHandles(sessionId)).toHaveLength(1);
  });

  it('stays fail-closed and fences admission when a cgroup handle member cannot be killed', async () => {
    const sessionId = 'sess-discharge-cg-unkillable';
    const cgDir = mkdtempSync(join(dataDir, 'cg-discharge-unkillable-'));
    writeFileSync(join(cgDir, 'cgroup.procs'), '5555\n');
    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-discharge-unkillable' });
    proc.addProcess({ pid: 5555, state: 'R', startTime: 888 });

    vi.spyOn(process, 'kill').mockReturnValue(true);

    recordContainmentHandle({
      kind: 'cgroup',
      sessionId,
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-cg-unkillable',
      bootId: proc.bootId,
    });

    class UnkillableCgBackend extends MojoBackend {
      protected override get procRoot(): string { return proc.path; }
      protected override get terminationProofBudgetMs(): number { return 80; }
    }

    const backend = new UnkillableCgBackend({ model: 'default' } as never, sessionId);
    const destroy = await backend.destroySession();
    expect(destroy.ok).toBe(false);
    if (!destroy.ok) {
      expect(destroy.admission).toBe('fenced');
    }
    expect(readFileSync(join(cgDir, 'cgroup.kill'), 'utf8')).toBe('1\n');
    expect(process.kill).toHaveBeenCalledWith(5555, 'SIGKILL');
    expect(containmentHandles(sessionId)).toHaveLength(1);
  });

  it('releases an inherited cgroup handle on boot-id-changed without writing cgroup.kill', async () => {
    const sessionId = 'sess-discharge-cg-reboot';
    const cgDir = mkdtempSync(join(dataDir, 'cg-discharge-reboot-'));
    writeFileSync(join(cgDir, 'cgroup.procs'), '6666\n');
    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-discharge-reboot', bootId: 'boot-after-reboot' });
    proc.addProcess({ pid: 6666, state: 'R', startTime: 1 });

    recordContainmentHandle({
      kind: 'cgroup',
      sessionId,
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-cg-reboot',
      bootId: 'boot-before-reboot',
    });

    class RebootedCgBackend extends MojoBackend {
      protected override get procRoot(): string { return proc.path; }
    }

    const backend = new RebootedCgBackend({ model: 'default' } as never, sessionId);
    const destroy = await backend.destroySession();
    expect(destroy.ok).toBe(true);
    expect(destroy.residual).toBeUndefined();
    expect(existsSync(join(cgDir, 'cgroup.kill'))).toBe(false);
    expect(containmentHandles(sessionId)).toEqual([]);
  });
});

describe('proveWorkerlessLocalSubtree active teardown', () => {
  it('terminates an active cgroup handle left behind by a crashed worker before proving quiescence', async () => {
    const sessionId = 'sess-workerless-cg-live';
    const { child, pid } = spawnTrackedSleeper();
    const cgDir = mkdtempSync(join(dataDir, 'cg-workerless-live-'));
    writeFileSync(join(cgDir, 'cgroup.procs'), `${pid}\n`);

    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-workerless-cg' });
    proc.addProcess({ pid, state: 'S', startTime: 444 });
    child.once('exit', () => {
      try { writeFileSync(join(cgDir, 'cgroup.procs'), ''); } catch { /* cleaned up */ }
      try { rmSync(join(proc.path, String(pid)), { recursive: true, force: true }); } catch { /* cleaned up */ }
    });

    recordContainmentHandle({
      kind: 'cgroup',
      sessionId,
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-workerless-cg',
      bootId: proc.bootId,
    });

    const proof = await proveWorkerlessLocalSubtree(sessionId, {
      procRoot: proc.path,
      settleBudgetMs: 2_000,
    });
    expect(proof).toEqual({ unproven: null, residual: 'local_subtree_boundary_unproven' });
    expect(readFileSync(join(cgDir, 'cgroup.kill'), 'utf8')).toBe('1\n');
    expect(await waitUntil(() => !isPidAlive(pid))).toBe(true);
    expect(containmentHandles(sessionId)).toHaveLength(1);
  });

  it('signals verified weak handle members and proves quiescence once they terminate', async () => {
    const sessionId = 'sess-workerless-weak-live';
    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-workerless-weak' });
    const nonce = 'nonce-workerless-weak';
    proc.addProcess({
      pid: 7100,
      state: 'S',
      pgid: 7100,
      startTime: 500,
      environ: `BOTMUX_MOJO_TREE_NONCE=${nonce}\0`,
    });
    proc.addProcess({
      pid: 7101,
      state: 'S',
      ppid: 1,
      pgid: 7101,
      startTime: 501,
      environ: `BOTMUX_MOJO_TREE_NONCE=${nonce}\0`,
    });

    const killed: number[] = [];
    vi.spyOn(process, 'kill').mockImplementation((target: number) => {
      killed.push(target);
      if (target === -7100) {
        rmSync(join(proc.path, '7100'), { recursive: true, force: true });
      }
      if (target === 7101) {
        rmSync(join(proc.path, '7101'), { recursive: true, force: true });
      }
      return true;
    });

    const handle: WeakContainmentHandle = {
      kind: 'tree-identity',
      sessionId,
      generation: 0,
      rootPid: 7100,
      bootId: proc.bootId,
      startTime: 500,
      nonce,
    };
    recordContainmentHandle(handle);

    const proof = await proveWorkerlessLocalSubtree(sessionId, {
      procRoot: proc.path,
      settleBudgetMs: 500,
    });
    expect(proof).toEqual({ unproven: null, residual: 'local_subtree_boundary_unproven' });
    expect(killed).toContain(-7100);
    expect(killed).toContain(7101);
  });

  it('never sends a negated group kill when workerless weak handle rootPid was recycled', async () => {
    const sessionId = 'sess-workerless-recycled';
    const proc = syntheticProcRoot({ parent: dataDir, name: 'proc-workerless-recycled' });
    const nonce = 'nonce-workerless-recycled';
    // Recorded rootPid 7200 now belongs to a different starttime (recycled!).
    proc.addProcess({ pid: 7200, state: 'S', pgid: 7200, startTime: 9999 });
    // Escaped member still carries our nonce and should be killed individually.
    proc.addProcess({
      pid: 7201,
      state: 'S',
      pgid: 7201,
      startTime: 601,
      environ: `BOTMUX_MOJO_TREE_NONCE=${nonce}\0`,
    });

    const killed: number[] = [];
    vi.spyOn(process, 'kill').mockImplementation((target: number) => {
      killed.push(target);
      if (target === 7201) {
        rmSync(join(proc.path, '7201'), { recursive: true, force: true });
      }
      return true;
    });

    recordContainmentHandle({
      kind: 'tree-identity',
      sessionId,
      generation: 0,
      rootPid: 7200,
      bootId: proc.bootId,
      startTime: 600,
      nonce,
    });

    const proof = await proveWorkerlessLocalSubtree(sessionId, {
      procRoot: proc.path,
      settleBudgetMs: 500,
    });
    expect(proof).toEqual({ unproven: null, residual: 'local_subtree_boundary_unproven' });
    expect(killed.filter(p => p < 0)).toEqual([]);
    expect(killed).toEqual([7201]);
  });

  it('blocks cancelMojoSessionById when an active cgroup handle cannot be read or killed', async () => {
    const sessionId = 'sess-workerless-cg-blocked';
    const cgDir = mkdtempSync(join(dataDir, 'cg-workerless-blocked-'));
    mkdirSync(join(cgDir, 'cgroup.kill'));
    mkdirSync(join(cgDir, 'cgroup.procs')); // unreadable

    const marker = join(dataDir, 'remote-cancel-invoked');
    const bin = makeFakeMojo('mojo-no-cancel', `touch "${marker}"\necho '{"status":"ok"}'`);

    recordContainmentHandle({
      kind: 'cgroup',
      sessionId,
      generation: 0,
      cgroupPath: cgDir,
      nonce: 'nonce-workerless-cg-blocked',
    });

    const outcome = await cancelMojoSessionById({ bin } as never, sessionId);
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') {
      expect(outcome.message).toMatch(/local subtree unproven/);
      expect(outcome.retryable).toBe(true);
    }
    expect(existsSync(marker)).toBe(false);
  });
});

describe('multi-turn child process & stdio listener cleanup', () => {
  it('detaches stdout/stderr listeners on turn settlement and terminates all lingering turn children on kill()', async () => {
    const pidLog = join(dataDir, 'turn-pids.log');
    const bin = makeFakeMojo('mojo-babysitter', [
      `echo "$$" >> "${pidLog}"`,
      `echo '{"type":"system","subtype":"init","session_id":"sid-multiturn"}'`,
      `echo "stderr noise during turn" >&2`,
      `echo '{"type":"result","status":"ok","result":"turn ok","session_id":"sid-multiturn","warnings":[]}'`,
      'exec /bin/sleep 30',
    ].join('\n'));

    const backend = new MojoBackend({ bin } as never, 'sess-multiturn-cleanup');
    // Force weak/unprovable path so this test isolates multi-turn child tracking
    // independent of cgroup delegation on the host.
    (backend as unknown as { strongBoundaryUnusable: boolean }).strongBoundaryUnusable = true;

    let done = 0;
    backend.onTaskDone(() => { done += 1; });
    backend.spawn('', [], {} as never);

    backend.write('turn 1');
    await vi.waitFor(() => expect(done).toBe(1), { timeout: 10_000 });

    const turn1Child = backend['child'] as ChildProcess | null;
    expect(turn1Child).not.toBeNull();
    // Listeners must already be detached once turn 1 settled, so a long-lived
    // babysitter never leaks closure references or buffers stderr unboundedly.
    expect(turn1Child!.stdout!.listenerCount('data')).toBe(0);
    expect(turn1Child!.stderr!.listenerCount('data')).toBe(0);

    backend.write('turn 2');
    await vi.waitFor(() => expect(done).toBe(2), { timeout: 10_000 });

    const turn2Child = backend['child'] as ChildProcess | null;
    expect(turn2Child).not.toBeNull();
    expect(turn2Child!.pid).not.toBe(turn1Child!.pid);
    expect(turn2Child!.stdout!.listenerCount('data')).toBe(0);
    expect(turn2Child!.stderr!.listenerCount('data')).toBe(0);

    const pids = readFileSync(pidLog, 'utf8')
      .trim()
      .split('\n')
      .map(Number)
      .filter(n => Number.isInteger(n) && n > 0);
    expect(pids).toHaveLength(2);
    expect(pids.every(isPidAlive)).toBe(true);

    // kill() must terminate BOTH turn 1 (whose reference used to be overwritten)
    // and turn 2, leaving zero leaked babysitter processes.
    backend.kill();
    expect(await waitUntil(() => pids.every(pid => !isPidAlive(pid)), 2_000)).toBe(true);
    expect((backend as unknown as { activeChildren: Set<ChildProcess> }).activeChildren.size).toBe(0);
  });
});
