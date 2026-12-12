import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  antigravityLiveBinaryIsOnDisk,
  antigravityLiveBinaryIsOnDiskReady,
  isStablePermissionError,
  isTransientFsError,
  sameFileIdentity,
  scanAntigravityLiveBinary,
} from '../src/services/antigravity-live-binary.js';

// A fake procfs: /proc/<pid>/exe is a symlink to the executable (stat follows
// it to that inode, as the kernel's magic link does), task/<tid>/children
// lists child pids.
let root: string;
let proc: string;
let bin: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agy-live-bin-'));
  proc = join(root, 'proc');
  mkdirSync(join(root, 'bin'));
  bin = join(root, 'bin', 'agy');
  writeFileSync(bin, 'agy 1.5.12');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function processAt(pid: number, exe: string, children: number[] = []): void {
  mkdirSync(join(proc, String(pid), 'task', String(pid)), { recursive: true });
  symlinkSync(exe, join(proc, String(pid), 'exe'));
  writeFileSync(join(proc, String(pid), 'task', String(pid), 'children'), children.join(' '));
}

describe('antigravityLiveBinaryIsOnDisk', () => {
  it('proves a pane whose agy process runs the installed binary (through its launcher shell)', () => {
    processAt(10, '/bin/bash', [11]);
    processAt(11, bin, [12]);
    processAt(12, bin);
    expect(antigravityLiveBinaryIsOnDisk(10, bin, proc)).toBe(true);
  });

  it('refuses a process still running a binary that was replaced on disk', () => {
    const old = join(root, 'bin', 'agy.old');
    copyFileSync(bin, old);
    processAt(10, '/bin/bash', [11]);
    // The kernel keeps the replaced inode; same name, different file.
    processAt(11, join(root, 'old', 'agy'), []);
    mkdirSync(join(root, 'old'));
    copyFileSync(old, join(root, 'old', 'agy'));
    expect(antigravityLiveBinaryIsOnDisk(10, bin, proc)).toBe(false);
  });

  it('refuses a deleted executable', () => {
    processAt(11, `${join(root, 'gone', 'agy')} (deleted)`);
    expect(antigravityLiveBinaryIsOnDisk(11, bin, proc)).toBe(false);
  });

  it('refuses when one agy in the tree matches and another does not', () => {
    mkdirSync(join(root, 'other'));
    copyFileSync(bin, join(root, 'other', 'agy'));
    processAt(10, bin, [11]);
    processAt(11, join(root, 'other', 'agy'));
    expect(antigravityLiveBinaryIsOnDisk(10, bin, proc)).toBe(false);
  });

  it('gives no proof without any agy process, pid, or binary', () => {
    processAt(10, '/bin/bash');
    expect(antigravityLiveBinaryIsOnDisk(10, bin, proc)).toBe(false);
    expect(antigravityLiveBinaryIsOnDisk(undefined, bin, proc)).toBe(false);
    expect(antigravityLiveBinaryIsOnDisk(99, bin, proc)).toBe(false);
    expect(antigravityLiveBinaryIsOnDisk(10, join(root, 'bin', 'missing'), proc)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('refuses when a process in the tree cannot be inspected', () => {
    processAt(10, bin, [11]);
    processAt(11, bin);
    // Make the child's exe link unreadable (EACCES), as for a foreign process.
    chmodSync(join(proc, '11'), 0o000);
    try {
      expect(antigravityLiveBinaryIsOnDisk(10, bin, proc)).toBe(false);
    } finally {
      chmodSync(join(proc, '11'), 0o755);
    }
  });

  it('follows a symlinked install path to the same file', () => {
    const link = join(root, 'bin', 'agy-link');
    symlinkSync(bin, link);
    processAt(11, bin);
    expect(antigravityLiveBinaryIsOnDisk(11, link, proc)).toBe(true);
  });

  it('compares 64-bit dev/inode identities exactly instead of Number rounding', () => {
    // Two distinct inodes just above Number.MAX_SAFE_INTEGER round to the same
    // Number; the bigint comparison must still distinguish them (R2 P2-5).
    const base = { dev: 1n, ino: BigInt(Number.MAX_SAFE_INTEGER) + 1n };
    const adjacent = { dev: 1n, ino: BigInt(Number.MAX_SAFE_INTEGER) + 2n };
    expect(Number(base.ino)).toBe(Number(adjacent.ino)); // the rounding trap
    expect(sameFileIdentity(base, base)).toBe(true);
    expect(sameFileIdentity(base, adjacent)).toBe(false);
    expect(sameFileIdentity({ dev: 2n, ino: base.ino }, base)).toBe(false);
  });
});

describe('antigravityLiveBinaryIsOnDiskReady bounded retry (#4915)', () => {
  // Deterministic clock/sleep: `now` advances `stepMs` per wait and `sleep` is
  // the injection point that mutates the fake procfs between scans.
  function clock(start = 0, stepMs = 10) {
    let t = start;
    return {
      now: () => t,
      advance: () => { t += stepMs; },
    };
  }

  function exeLink(pid: number) {
    return join(proc, String(pid), 'exe');
  }

  it('retries the fork→exec window: the one-shot scan is false until exe switches to the binary', async () => {
    // Before execve completes, /proc/<pid>/exe still names the parent runtime.
    const runner = join(root, 'runner');
    writeFileSync(runner, 'bun');
    processAt(10, runner);
    // The frozen one-shot answer is exactly the CI failure shape (lines path).
    expect(antigravityLiveBinaryIsOnDisk(10, bin, proc)).toBe(false);

    const c = clock();
    const ready = antigravityLiveBinaryIsOnDiskReady(10, bin, {
      procRoot: proc, timeoutMs: 1000, intervalMs: 10, now: c.now,
      sleep: async () => {
        c.advance();
        rmSync(exeLink(10), { force: true });
        symlinkSync(bin, exeLink(10));
      },
    });
    await expect(ready).resolves.toBe(true);
    // After the switch the plain one-shot proof also succeeds.
    expect(antigravityLiveBinaryIsOnDisk(10, bin, proc)).toBe(true);
  });

  it('retries a momentarily unreadable /proc/<pid>/exe (ENOENT) until it appears', async () => {
    mkdirSync(join(proc, '10', 'task', '10'), { recursive: true });
    writeFileSync(join(proc, '10', 'task', '10', 'children'), '');
    // No exe link yet: readlink fails ENOENT, as in the CI "<unreadable>" shape.
    expect(antigravityLiveBinaryIsOnDisk(10, bin, proc)).toBe(false);

    const c = clock();
    const ready = antigravityLiveBinaryIsOnDiskReady(10, bin, {
      procRoot: proc, timeoutMs: 1000, intervalMs: 10, now: c.now,
      sleep: async () => {
        c.advance();
        symlinkSync(bin, exeLink(10));
      },
    });
    await expect(ready).resolves.toBe(true);
  });

  it('returns false on the deadline without hanging when the binary never appears', async () => {
    const runner = join(root, 'runner');
    writeFileSync(runner, 'bun');
    processAt(10, runner);
    const c = clock(0, 100);
    const sleeps: number[] = [];
    const result = await antigravityLiveBinaryIsOnDiskReady(10, bin, {
      procRoot: proc, timeoutMs: 150, intervalMs: 10, now: c.now,
      sleep: async (ms) => { sleeps.push(ms); c.advance(); },
    });
    expect(result).toBe(false);
    // Bounded: the virtual clock crosses the deadline after a couple of scans.
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps.every(ms => ms === 10)).toBe(true);
  });

  it('never retries a definitive same-name/different-inode contradiction', async () => {
    mkdirSync(join(root, 'other'));
    const other = join(root, 'other', 'agy');
    copyFileSync(bin, other);
    processAt(10, other);
    let slept = 0;
    const result = await antigravityLiveBinaryIsOnDiskReady(10, bin, {
      procRoot: proc, timeoutMs: 1000, intervalMs: 10,
      sleep: async () => { slept += 1; },
    });
    expect(result).toBe(false);
    expect(slept).toBe(0); // immediate fail-closed, no window to flip a negative
  });

  it('stays false for invalid arguments without waiting', async () => {
    let sleeps = 0;
    const result = await antigravityLiveBinaryIsOnDiskReady(undefined, bin, {
      procRoot: proc, timeoutMs: 1000, sleep: async () => { sleeps += 1; },
    });
    expect(result).toBe(false);
    expect(sleeps).toBe(0);
  });

  // A hard (non-ENOENT, non-permission) procfs read failure on ANY tree process
  // must veto an otherwise positive match: the original one-shot returned false
  // immediately on such an error. The unified scanner records oneShotReject and
  // the Ready path may re-scan (the error can be transient under host load), but
  // a clean positive proof must never be returned while the tree is incomplete.
  it('vetoes a positive match when another tree process hits a hard readlink error', async () => {
    processAt(10, bin, [11]);
    mkdirSync(join(proc, '11', 'task', '11'), { recursive: true });
    writeFileSync(join(proc, '11', 'task', '11', 'children'), '');
    // A regular file at .../exe makes readlink(2) fail EINVAL deterministically
    // (neither ENOENT nor EACCES/EPERM), independent of uid.
    writeFileSync(join(proc, '11', 'exe'), 'not-a-symlink');

    expect(antigravityLiveBinaryIsOnDisk(10, bin, proc)).toBe(false);
    expect(scanAntigravityLiveBinary(10, bin, proc)).toEqual({ matched: false, retryable: true });

    const c = clock(0, 100);
    const result = await antigravityLiveBinaryIsOnDiskReady(10, bin, {
      procRoot: proc, timeoutMs: 150, intervalMs: 10, now: c.now,
      sleep: async () => { c.advance(); },
    });
    expect(result).toBe(false);
  });

  // P2-1: a stable permission refusal is definitive and must not be retried.
  // Root bypasses mode bits, so this integration case only runs non-root (CI).
  it.skipIf(process.getuid?.() === 0)('does not retry a stable EACCES on a tree process', async () => {
    processAt(10, bin, [11]);
    processAt(11, bin);
    chmodSync(join(proc, '11'), 0o000);
    let slept = 0;
    try {
      const result = await antigravityLiveBinaryIsOnDiskReady(10, bin, {
        procRoot: proc, timeoutMs: 1000, intervalMs: 10,
        sleep: async () => { slept += 1; },
      });
      expect(result).toBe(false);
      expect(slept).toBe(0);
    } finally {
      chmodSync(join(proc, '11'), 0o755);
    }
  });

  // The outer binary stat can itself hit a transient resource error under load.
  // The classifier table alone does not prove the catch wires it to retryable;
  // inject a one-shot EMFILE failure and assert Ready re-scans to a positive.
  it('retries a transient outer binary stat (EMFILE) until the identity is readable', async () => {
    processAt(10, bin);
    const realStat = statSync;
    let calls = 0;
    const statBinary = (p: string, options: { bigint: true }) => {
      calls += 1;
      if (calls === 1) {
        const error = new Error('too many open files') as NodeJS.ErrnoException;
        error.code = 'EMFILE';
        throw error;
      }
      return realStat(p, options);
    };
    const c = clock();
    await expect(antigravityLiveBinaryIsOnDiskReady(10, bin, {
      procRoot: proc, timeoutMs: 1000, intervalMs: 10, now: c.now,
      sleep: async () => { c.advance(); },
      fsHooks: { statBinary },
    })).resolves.toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

describe('procfs error classification (#4915 defense branches)', () => {
  it('classifies EACCES/EPERM as stable negatives', () => {
    expect(isStablePermissionError(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe(true);
    expect(isStablePermissionError(Object.assign(new Error('x'), { code: 'EPERM' }))).toBe(true);
    expect(isStablePermissionError(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe(false);
    expect(isStablePermissionError(null)).toBe(false);
  });

  it('classifies resource/IO errnos as transient but ENOENT/EACCES as stable', () => {
    for (const code of ['EAGAIN', 'EWOULDBLOCK', 'EINTR', 'EMFILE', 'ENFILE', 'ENOMEM', 'EIO']) {
      expect(isTransientFsError(Object.assign(new Error('x'), { code }))).toBe(true);
    }
    for (const code of ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP']) {
      expect(isTransientFsError(Object.assign(new Error('x'), { code }))).toBe(false);
    }
    expect(isTransientFsError(undefined)).toBe(false);
  });
});
