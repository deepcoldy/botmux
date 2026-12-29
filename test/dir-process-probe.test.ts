/**
 * findProcessesWithCwdUnder: detection only. Every process here is spawned by
 * the test itself and reaped through its own ChildProcess handle.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  deniedReadRequiresIncompleteProof,
  findLiveProcessReferences,
  findProcessesWithCwdUnder,
  parseLsofCwdOutput,
  procEntryOwnership,
} from '../src/utils/dir-process-probe.js';

const isLinuxNonRoot = process.platform === 'linux' && (process.getuid?.() ?? 0) !== 0;
const itLinuxNonRoot = isLinuxNonRoot ? it : it.skip;

/** EACCES/EPERM on a proc evidence read means the evidence is denied. */
function isDeniedErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

/**
 * Whether `/proc/1` is a live uid-0 process whose evidence read is denied to
 * this non-root scanner. PID 1 is the fixture on purpose: it is immortal, so
 * selecting it at collection time cannot race with test execution (a short
 * lived scanned root pid could exit in between). The premise is CHECKED rather
 * than assumed: inside a user/PID namespace (`unshare --user --map-user=…
 * --pid --mount-proc`) the namespace init is mapped to the scanner's own uid,
 * so this returns false and the real-kernel test is statically skipped on both
 * Vitest and Bun (runtime `ctx.skip()` is unavailable under Bun). The
 * deterministic synthetic test below still covers the same wiring there
 * (#5058 review P2/P3).
 */
function pid1HasRootDenial(): boolean {
  if (!isLinuxNonRoot) return false;
  let ownership: ReturnType<typeof procEntryOwnership>;
  try { ownership = procEntryOwnership('/proc', '1'); } catch { return false; }
  if (!ownership.exists || ownership.uid !== 0) return false;
  try { readFileSync('/proc/1/environ'); }
  catch (error) { if (isDeniedErrno(error)) return true; }
  try { readlinkSync('/proc/1/cwd'); }
  catch (error) { if (isDeniedErrno(error)) return true; }
  return false;
}

const itRealRootDenial = pid1HasRootDenial() ? it : it.skip;

const children: ChildProcess[] = [];
const dirs: string[] = [];

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dir-process-probe-')));
  dirs.push(dir);
  return dir;
}

const READY_TOKEN = 'botmux-sleeper-ready';

/**
 * Long-lived sleeper whose cwd/env are already in place when it resolves.
 * The ready line is printed by the child shell AFTER the parent's chdir/exec
 * setup, so waiting for it is a deterministic barrier that /proc/<pid>/cwd
 * and environ are populated; the bare 'spawn' event can precede chdir/execve
 * under heavy parallel load (#5044 hazard B). `sh` then `exec sleep`, so the
 * tracked pid is the sleeper's pid.
 */
async function sleeper(cwd: string, env?: Record<string, string>): Promise<ChildProcess> {
  const child = spawn('sh', ['-c', `printf '%s\\n' '${READY_TOKEN}'; exec sleep 30`], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('sleeper did not become ready within 5s')), 5_000);
    let output = '';
    child.stdout?.on('data', (chunk: Buffer | string) => {
      output += String(chunk);
      if (output.includes(READY_TOKEN)) {
        clearTimeout(timer);
        child.stdout?.destroy();
        resolve();
      }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
  });
  return child;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('findProcessesWithCwdUnder', () => {
  it.runIf(process.platform === 'linux')('finds a process whose cwd is the directory or below it, and only that one', async () => {
    const root = tempDir();
    const inside = join(root, 'wt');
    mkdirSync(join(inside, 'pkg'), { recursive: true });
    const elsewhere = join(root, 'wt-other');
    mkdirSync(elsewhere);
    const child = await sleeper(join(inside, 'pkg'));
    const sibling = await sleeper(elsewhere);

    const probe = await findProcessesWithCwdUnder(inside);
    expect(probe.status).toBe('ok');
    if (probe.status !== 'ok') return;
    expect(probe.pids).toContain(child.pid);
    expect(probe.pids).not.toContain(sibling.pid);
  });

  it.runIf(process.platform === 'linux')('stops reporting the process once it exits', async () => {
    const dir = tempDir();
    const child = await sleeper(dir);
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;

    expect(await findProcessesWithCwdUnder(dir)).toEqual({ status: 'ok', pids: [] });
  });

  it('answers unknown when procfs cannot be listed', async () => {
    const probe = await findProcessesWithCwdUnder('/x', { platform: 'linux', procRoot: join(tmpdir(), 'no-such-proc-root') });
    expect(probe.status).toBe('unknown');
  });

  it('uses lsof off Linux and answers unknown when it is unavailable', async () => {
    expect(await findProcessesWithCwdUnder('/work/wt', {
      platform: 'darwin',
      runLsof: async () => 'p10\nfcwd\nn/work/wt/src\np11\nfcwd\nn/work/wt-other\n',
    })).toEqual({ status: 'ok', pids: [10] });
    const probe = await findProcessesWithCwdUnder('/work/wt', {
      platform: 'darwin',
      runLsof: async () => { throw new Error('spawn lsof ENOENT'); },
    });
    expect(probe).toEqual({ status: 'unknown', error: 'spawn lsof ENOENT' });
  });
});

describe('parseLsofCwdOutput', () => {
  it('matches the directory itself and descendants, not same-prefix siblings', () => {
    const out = ['p1', 'fcwd', 'n/work/wt', 'p2', 'fcwd', 'n/work/wt/a/b', 'p3', 'fcwd', 'n/work/wtx', 'p4', 'fcwd', 'n/'].join('\n');
    expect(parseLsofCwdOutput(out, '/work/wt').sort()).toEqual([1, 2]);
  });
});

/** A fake /proc entry: the probe only reads cmdline, environ and cwd. */
function fakeProcess(proc: string, pid: string, entry: { argv?: string[]; env?: string[]; cwd?: string }): void {
  const dir = join(proc, pid);
  mkdirSync(dir, { recursive: true });
  if (entry.argv) writeFileSync(join(dir, 'cmdline'), `${entry.argv.join('\0')}\0`);
  if (entry.env) writeFileSync(join(dir, 'environ'), `${entry.env.join('\0')}\0`);
  if (entry.cwd) symlinkSync(entry.cwd, join(dir, 'cwd'));
}

describe('findLiveProcessReferences', () => {
  it('finds a path in argv, in the start environment, or as cwd', async () => {
    const proc = tempDir();
    fakeProcess(proc, '101', { argv: ['bwrap', '--ro-bind', '/tmp/bmcp-0-aaaa', '/run/botmux-mcp'] });
    fakeProcess(proc, '102', { argv: ['claude'], env: ['TMPDIR=/scratch/p/k1', 'HOME=/root'] });
    fakeProcess(proc, '103', { argv: ['sh'], cwd: '/scratch/p/k2/build' });
    fakeProcess(proc, '104', { argv: ['sh'], cwd: '/scratch/p/k3x' });
    fakeProcess(proc, '105', {});
    mkdirSync(join(proc, '105', 'fd'));
    symlinkSync('/scratch/p/fifo/input', join(proc, '105', 'fd', '9'));
    mkdirSync(join(proc, 'self'));

    const found = await findLiveProcessReferences(
      ['bmcp-0-aaaa', '/scratch/p/k1', '/scratch/p/k2', '/scratch/p/k3', '/scratch/p/fifo', '/scratch/p/unused'],
      { platform: 'linux', procRoot: proc },
    );

    expect([...(found ?? [])].sort()).toEqual(['/scratch/p/fifo', '/scratch/p/k1', '/scratch/p/k2', 'bmcp-0-aaaa']);
  });

  it('matches large prefixed needle sets, overlapping prefixes, deleted fds, and yields to the event loop', async () => {
    const proc = tempDir();
    for (let i = 1; i <= 40; i++) {
      fakeProcess(proc, String(1000 + i), { argv: ['worker', `--id=${i}`], env: ['PATH=/usr/bin'] });
    }
    fakeProcess(proc, '2001', {
      // Truly overlapping prefix: `/a/a/` starts at offset 0 AND offset 2 (< prefix.length = 5).
      argv: ['sh', '/a/a/a/b'],
      env: ['TMPDIR=/scratch/p/hit-env-1234567890'],
    });
    fakeProcess(proc, '2002', {});
    mkdirSync(join(proc, '2002', 'fd'));
    symlinkSync('/scratch/p/hit-deleted/sub/file (deleted)', join(proc, '2002', 'fd', '3'));
    // Direct deleted-needle fd: only matches when trailing " (deleted)" is stripped.
    symlinkSync('/scratch/p/hit-deleted-exact (deleted)', join(proc, '2002', 'fd', '5'));
    symlinkSync('socket:[99999]', join(proc, '2002', 'fd', '4'));
    fakeProcess(proc, '2003', { argv: ['cat'], cwd: '/scratch/p/trailing/' });

    const needles = [
      '/a/a/b',
      '/scratch/p/hit-env-1234567890',
      '/scratch/p/hit-deleted',
      '/scratch/p/hit-deleted-exact',
      '/scratch/p/trailing/',
      '/scratch/p/miss',
      ...Array.from({ length: 500 }, (_, i) => `/scratch/p/bulk-${String(i).padStart(4, '0')}`),
    ];

    let timerFiredDuringProbe = false;
    let probeDone = false;
    const probePromise = findLiveProcessReferences(needles, { platform: 'linux', procRoot: proc })
      .finally(() => { probeDone = true; });
    const timer = setTimeout(() => {
      if (!probeDone) timerFiredDuringProbe = true;
    }, 0);
    const found = await probePromise;
    clearTimeout(timer);

    expect([...(found ?? [])].sort()).toEqual([
      '/a/a/b',
      '/scratch/p/hit-deleted',
      '/scratch/p/hit-deleted-exact',
      '/scratch/p/hit-env-1234567890',
      '/scratch/p/trailing/',
    ]);
    expect(timerFiredDuringProbe).toBe(true);
  });

  it('answers "cannot tell" when there is no process table to read', async () => {
    expect(await findLiveProcessReferences(['/x'], { platform: 'linux', procRoot: join(tempDir(), 'missing') })).toBeNull();
  });

  it('answers "cannot tell" when no per-process evidence is readable', async () => {
    const proc = tempDir();
    fakeProcess(proc, '101', {});
    expect(await findLiveProcessReferences(['/x'], { platform: 'linux', procRoot: proc })).toBeNull();
  });

  itLinuxNonRoot('returns unknown when a same-user process denies evidence reads', async () => {
    // PR_SET_DUMPABLE=0 / missing CAP_SYS_PTRACE makes cwd/environ/fd EACCES
    // even for the process owner. A global "some process was observed" flag
    // must not turn that incomplete proof into a proven-empty reference set.
    // Root bypasses DAC, so this test is explicitly skipped under uid 0 via
    // itLinuxNonRoot instead of silently passing with an early return (#5058).
    const proc = tempDir();
    // Positive control: a fully readable sibling makes observedAnyProcess=true,
    // so the null below can only come from the same-user denial flag rather
    // than the "no process evidence at all" fallback. Otherwise disconnecting
    // the denial wiring would still leave this test green via that fallback.
    fakeProcess(proc, '101', { argv: ['readable-sibling'] });
    const pidDir = join(proc, '777');
    mkdirSync(pidDir, { recursive: true });
    writeFileSync(join(pidDir, 'cmdline'), 'cli\0');
    chmodSync(pidDir, 0o000);
    try {
      await expect(findLiveProcessReferences(['/scratch/p/k'], { platform: 'linux', procRoot: proc }))
        .resolves.toBeNull();
    } finally {
      chmodSync(pidDir, 0o700);
    }
  });

  it('reads one ps listing with start environments off Linux, and cannot tell when ps fails', async () => {
    const listing = [
      '  101 /usr/local/bin/node daemon.js PATH=/usr/bin:/bin HOME=/Users/u',
      '  202 /usr/local/bin/claude --print TMPDIR=/Users/u/.cache/botmux/session-tmp/p/k1 HOME=/Users/u',
      '  303 /bin/zsh -l HOME=/Users/u',
    ].join('\n');
    const found = await findLiveProcessReferences(
      ['/Users/u/.cache/botmux/session-tmp/p/k1', '/Users/u/.cache/botmux/session-tmp/p/k2'],
      { platform: 'darwin', runPs: async () => listing, selfPid: 101, runLsof: async () => '' },
    );
    expect([...(found ?? [])]).toEqual(['/Users/u/.cache/botmux/session-tmp/p/k1']);
    expect(await findLiveProcessReferences(['/x'], {
      platform: 'darwin', runPs: async () => { throw new Error('ps: not found'); }, selfPid: 101,
    })).toBeNull();
  });

  it('uses lsof open-path evidence off Linux and fails closed without it', async () => {
    const listing = '  101 /usr/local/bin/node daemon.js PATH=/usr/bin:/bin HOME=/Users/u';
    const found = await findLiveProcessReferences(['/scratch/p/fifo'], {
      platform: 'darwin', runPs: async () => listing, selfPid: 101,
      runLsof: async () => 'p202\nn/scratch/p/fifo/input\n',
    });
    expect([...(found ?? [])]).toEqual(['/scratch/p/fifo']);
    expect(await findLiveProcessReferences(['/x'], {
      platform: 'darwin', runPs: async () => listing, selfPid: 101,
      runLsof: async () => { throw new Error('lsof unavailable'); },
    })).toBeNull();
  });

  it('rejects partial exit-1 lsof output for destructive probes but keeps cwd-only leniency', async () => {
    const bin = tempDir();
    const executable = join(bin, 'lsof');
    writeFileSync(executable, '#!/bin/sh\nprintf "p202\\nn/scratch/p/k1\\n"\nexit 1\n');
    chmodSync(executable, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      expect(await findProcessesWithCwdUnder('/scratch', { platform: 'darwin' })).toEqual({ status: 'ok', pids: [202] });
      expect(await findLiveProcessReferences(['/scratch/p/k1'], {
        platform: 'darwin',
        runPs: async () => '  101 /usr/local/bin/node daemon.js PATH=/usr/bin:/bin',
        selfPid: 101,
      })).toBeNull();
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it('cannot tell when ps runs but shows no start environments', async () => {
    const listing = [
      '  101 /usr/local/bin/node daemon.js',
      '  202 /usr/local/bin/claude --print',
    ].join('\n');
    expect(await findLiveProcessReferences(['/Users/u/.cache/botmux/session-tmp/p/k1'], {
      platform: 'darwin', runPs: async () => listing, selfPid: 101,
    })).toBeNull();
  });

  it.runIf(process.platform === 'linux')('sees a real process that runs with TMPDIR and cwd in the directory', async () => {
    const scratch = tempDir();
    const other = tempDir();
    const child = await sleeper(scratch, { TMPDIR: scratch });

    // The default global /proc scan is deliberately fail-closed: an unrelated
    // same-user PR_SET_DUMPABLE=0 process (a parallel shard's sandbox or lock
    // holder) denies environ/cwd/fd reads and correctly forces null even when
    // this child is fully visible. That noise says nothing about the needles.
    // Give the probe an isolated proc root containing ONLY this child's real
    // /proc entry via a symlink farm: the kernel evidence is unchanged, but
    // unrelated processes cannot poison the completeness proof (#5044).
    const procRoot = tempDir();
    symlinkSync(`/proc/${child.pid}`, join(procRoot, String(child.pid)));

    const found = await findLiveProcessReferences([scratch, other], { procRoot });
    expect(found).not.toBeNull();
    expect(found?.has(scratch)).toBe(true);
    expect(found?.has(other)).toBe(false);
  });

  itRealRootDenial('returns a live reference set for a non-root scan even when PID 1 (uid=0) denies /proc reads (#5058)', async () => {
    // Registered only when pid1HasRootDenial() verified PID 1 is a live uid-0
    // denier at collection; PID 1 is immortal so that premise stays valid. An
    // isolated symlink-farm proc root keeps unrelated same-user
    // PR_SET_DUMPABLE=0 host processes from poisoning the completeness proof.
    expect(procEntryOwnership('/proc', '1')).toEqual({ exists: true, uid: 0 });

    const scratch = tempDir();
    const other = tempDir();
    const child = await sleeper(scratch, { TMPDIR: scratch });
    const procRoot = tempDir();
    symlinkSync('/proc/1', join(procRoot, '1'));
    symlinkSync(`/proc/${child.pid}`, join(procRoot, String(child.pid)));

    const found = await findLiveProcessReferences([scratch, other], { procRoot });
    expect(found).not.toBeNull();
    expect(found?.has(scratch)).toBe(true);
    expect(found?.has(other)).toBe(false);
  });

  itLinuxNonRoot('tolerates a synthetic uid=0 denial regardless of PID namespace topology (#5058)', async () => {
    // Deterministic counterpart to the real-host test above: status declares
    // Uid 0 while environ is mode 000, so a non-root scanner receives EACCES
    // (an owner without CAP_DAC_OVERRIDE cannot read it). This exercises the
    // full probe -> ownership -> classification wiring even when the namespace
    // has no real uid=0 process at all.
    const scratch = tempDir();
    const other = tempDir();
    // Create the real sleeper FIRST and pick the fake root pid just above its
    // pid: a fixed pid (e.g. 3001) could equal the sleeper's pid and make the
    // later child symlink hit EEXIST (#5058 review R2 P2).
    const child = await sleeper(scratch, { TMPDIR: scratch });
    const rootPid = String(child.pid + 1);
    const procRoot = tempDir();
    const rootDir = join(procRoot, rootPid);
    mkdirSync(rootDir, { recursive: true });
    const environPath = join(rootDir, 'environ');
    writeFileSync(join(rootDir, 'status'), 'Name:\trootd\nUid:\t0\t0\t0\t0\n');
    writeFileSync(join(rootDir, 'cmdline'), 'root-daemon\0');
    writeFileSync(environPath, 'PATH=/usr/bin\0', { mode: 0o000 });
    try {
      symlinkSync(`/proc/${child.pid}`, join(procRoot, String(child.pid)));

      const found = await findLiveProcessReferences([scratch, other], { procRoot });
      expect(found).not.toBeNull();
      expect(found?.has(scratch)).toBe(true);
      expect(found?.has(other)).toBe(false);
    } finally {
      // The parent dir stays writable so recursive cleanup can unlink the
      // mode-000 file anyway; restore the mode for tidy manual inspection.
      try { chmodSync(environPath, 0o644); } catch { /* already gone */ }
    }
  });
});

describe('denied-read completeness classification (#5044)', () => {
  const deniedError = Object.assign(new Error('EACCES'), { code: 'EACCES' });
  const missingError = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

  it('ignores a denied read from a pid that already raced away', () => {
    // The uid lookup landing on a vanished entry used to be read as "same
    // user, incomplete", returning null for a scan whose denied process was
    // already dead. A dead pid cannot reference any directory.
    expect(deniedReadRequiresIncompleteProof(deniedError, { exists: false }, 1000)).toBe(false);
  });

  it('keeps the fail-closed proof for a live same-user denial', () => {
    expect(deniedReadRequiresIncompleteProof(deniedError, { exists: true, uid: 1000 }, 1000)).toBe(true);
  });

  it('tolerates a live denial from another user, including uid=0 system daemons for non-root scanners (#5058)', () => {
    expect(deniedReadRequiresIncompleteProof(deniedError, { exists: true, uid: 2000 }, 1000)).toBe(false);
    expect(deniedReadRequiresIncompleteProof(deniedError, { exists: true, uid: 0 }, 1000)).toBe(false);
  });

  it('fails closed when ownership or scanner uid is unknown on a live entry', () => {
    expect(deniedReadRequiresIncompleteProof(deniedError, { exists: true, uid: undefined }, 1000)).toBe(true);
    expect(deniedReadRequiresIncompleteProof(deniedError, { exists: true, uid: 1000 }, undefined)).toBe(true);
  });

  it('does not treat a non-denied (racing-away) error as incomplete', () => {
    expect(deniedReadRequiresIncompleteProof(missingError, { exists: true, uid: 1000 }, 1000)).toBe(false);
  });

  it('reads ownership from a fake proc entry and reports a missing entry as gone', () => {
    const proc = tempDir();
    expect(procEntryOwnership(proc, '99999999')).toEqual({ exists: false });
    fakeProcess(proc, '4242', { argv: ['sleep', '30'] });
    const ownership = procEntryOwnership(proc, '4242');
    expect(ownership.exists).toBe(true);
    if (ownership.exists) expect(typeof ownership.uid).toBe('number');
  });

  it('preserves statusUid when stat fails with a non-missing error like EACCES (#5058)', () => {
    const proc = tempDir();
    const pidDir = join(proc, '4242');
    mkdirSync(pidDir, { recursive: true });
    writeFileSync(join(pidDir, 'status'), 'Name:\tdaemon\nUid:\t2000\t2000\t2000\t2000\n');

    const ownership = procEntryOwnership(proc, '4242', {
      statEntry: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
    });
    expect(ownership).toEqual({ exists: true, uid: 2000 });
    expect(deniedReadRequiresIncompleteProof(deniedError, ownership, 1000)).toBe(false);

    // Missing proc entry errors must still report exists: false even after status was read.
    for (const code of ['ENOENT', 'ESRCH'] as const) {
      expect(procEntryOwnership(proc, '4242', {
        statEntry: () => { throw Object.assign(new Error(code), { code }); },
      })).toEqual({ exists: false });
    }

    // Without a readable status UID, a non-missing stat error still fails closed with uid: undefined.
    const noStatusDir = join(proc, '4243');
    mkdirSync(noStatusDir, { recursive: true });
    expect(procEntryOwnership(proc, '4243', {
      statEntry: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
    })).toEqual({ exists: true, uid: undefined });
  });
});
