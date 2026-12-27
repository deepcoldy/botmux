import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __testOnly_setFileLockHooks,
  acquireFileLockSync,
  FileLockTimeoutError,
  type FileLockLease,
  withFileLock,
  withFileLockSync,
} from '../src/utils/file-lock.js';

function staleClaimPathFor(lockPath: string): string {
  const observed = lstatSync(lockPath);
  const generation = createHash('sha256')
    .update([
      String(observed.dev),
      String(observed.ino),
      String(observed.birthtimeMs),
    ].join('\0'))
    .digest('hex')
    .slice(0, 24);
  return join(dirname(lockPath), `.botmux-stale-claim-${generation}`);
}

function makeFifo(fifoPath: string): boolean {
  if (process.platform === 'win32') return false;
  const res = spawnSync('mkfifo', [fifoPath], { stdio: 'ignore' });
  return res.status === 0;
}

describe('file-lock hardening', () => {
  let dir: string;
  let target: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-file-lock-hardening-'));
    target = join(dir, 'state.json');
    writeFileSync(target, '{}', 'utf8');
  });

  afterEach(() => {
    __testOnly_setFileLockHooks();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('FIFO, non-regular files, oversized files, and symlink races', () => {
    it('fails fast without blocking when lockPath is a FIFO (async and sync)', async () => {
      const lockPath = target + '.lock';
      if (!makeFifo(lockPath)) return;

      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(new Error('FIFO blocked async open')), 5_000);
      try {
        await expect(
          withFileLock(target, async () => 'unreachable', {
            maxWaitMs: 500,
            signal: controller.signal,
          }),
        ).rejects.toThrow('file-lock target is not a regular file');
      } finally {
        clearTimeout(abortTimer);
      }
      expect(controller.signal.aborted).toBe(false);

      expect(() => acquireFileLockSync(target, { maxWaitMs: 500 }))
        .toThrow('file-lock target is not a regular file');
    });

    it('fails fast without blocking when a stale-claim owner file is a FIFO (async and sync)', async () => {
      const lockPath = target + '.lock';
      writeFileSync(lockPath, '99999999', 'utf8');
      const old = new Date(Date.now() - 5_000);
      utimesSync(lockPath, old, old);
      const claimPath = staleClaimPathFor(lockPath);
      linkSync(lockPath, claimPath);
      const owner0 = `${claimPath}.owner-000000000000`;
      if (!makeFifo(owner0)) return;

      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(new Error('FIFO owner blocked async open')), 5_000);
      try {
        await expect(
          withFileLock(target, async () => 'unreachable', {
            minStaleAgeMs: 0,
            maxWaitMs: 500,
            signal: controller.signal,
          }),
        ).rejects.toThrow('file-lock target is not a regular file');
      } finally {
        clearTimeout(abortTimer);
      }
      expect(controller.signal.aborted).toBe(false);

      expect(() => acquireFileLockSync(target, { minStaleAgeMs: 0, maxWaitMs: 500 }))
        .toThrow('file-lock target is not a regular file');
    });

    it('fails fast instead of spinning when lockPath is a directory (async and sync)', async () => {
      mkdirSync(target + '.lock');

      await expect(
        withFileLock(target, async () => 'unreachable', { maxWaitMs: 200 }),
      ).rejects.toThrow('file-lock target is not a regular file');

      expect(() => acquireFileLockSync(target, { maxWaitMs: 200 }))
        .toThrow('file-lock target is not a regular file');
    });

    it('recovers an aged oversized lock file without reading unbounded bytes (async and sync)', async () => {
      const lockPath = target + '.lock';
      const payload = Buffer.alloc(2 * 1024 * 1024, 0x41);
      const old = new Date(Date.now() - 5_000);

      writeFileSync(lockPath, payload);
      utimesSync(lockPath, old, old);
      await expect(
        withFileLock(target, async () => 'recovered-oversized-async', { minStaleAgeMs: 0 }),
      ).resolves.toBe('recovered-oversized-async');
      expect(existsSync(lockPath)).toBe(false);

      writeFileSync(lockPath, payload);
      utimesSync(lockPath, old, old);
      expect(withFileLockSync(target, () => 'recovered-oversized-sync', { minStaleAgeMs: 0 }))
        .toBe('recovered-oversized-sync');
      expect(existsSync(lockPath)).toBe(false);
    });

    it('respects invalid-holder grace period for a freshly-written oversized lock file', async () => {
      const lockPath = target + '.lock';
      writeFileSync(lockPath, Buffer.alloc(64 * 1024, 0x42));

      await expect(
        withFileLock(target, async () => 'unreachable', { minStaleAgeMs: 0, maxWaitMs: 60 }),
      ).rejects.toBeInstanceOf(FileLockTimeoutError);
      expect(existsSync(lockPath)).toBe(true);
    });

    it('cleans up stale-claim artifact and preserves external target when lockPath becomes a symlink before async link(2)', async () => {
      const lockPath = target + '.lock';
      const externalFile = join(dir, 'external-secret.txt');
      writeFileSync(externalFile, 'do-not-touch', 'utf8');
      writeFileSync(lockPath, '99999999', 'utf8');
      const old = new Date(Date.now() - 5_000);
      utimesSync(lockPath, old, old);

      let swapped = false;
      __testOnly_setFileLockHooks({
        beforeStaleClaimLink: path => {
          if (swapped) return;
          swapped = true;
          unlinkSync(path);
          symlinkSync(externalFile, path);
        },
      });

      await expect(
        withFileLock(target, async () => 'unreachable', { minStaleAgeMs: 0, maxWaitMs: 200 }),
      ).rejects.toThrow();

      expect(swapped).toBe(true);
      expect(readFileSync(externalFile, 'utf8')).toBe('do-not-touch');
      expect(statSync(externalFile).nlink).toBe(1);
      expect(readdirSync(dir).filter(name => name.startsWith('.botmux-stale-claim-'))).toEqual([]);
    });

    it('cleans up stale-claim artifact and preserves external target when lockPath becomes a symlink before sync link(2)', () => {
      const lockPath = target + '.lock';
      const externalFile = join(dir, 'external-secret-sync.txt');
      writeFileSync(externalFile, 'do-not-touch-sync', 'utf8');
      writeFileSync(lockPath, '99999999', 'utf8');
      const old = new Date(Date.now() - 5_000);
      utimesSync(lockPath, old, old);

      let swapped = false;
      __testOnly_setFileLockHooks({
        beforeStaleClaimLinkSync: path => {
          if (swapped) return;
          swapped = true;
          unlinkSync(path);
          symlinkSync(externalFile, path);
        },
      });

      expect(() =>
        withFileLockSync(target, () => 'unreachable', { minStaleAgeMs: 0, maxWaitMs: 200 }),
      ).toThrow();

      expect(swapped).toBe(true);
      expect(readFileSync(externalFile, 'utf8')).toBe('do-not-touch-sync');
      expect(statSync(externalFile).nlink).toBe(1);
      expect(readdirSync(dir).filter(name => name.startsWith('.botmux-stale-claim-'))).toEqual([]);
    });
  });

  describe('stale-claim epoch safety and cleanup boundaries', () => {
    it('does not delete a concurrent breaker active owner/candidate when async withdrawal cleans up', async () => {
      const lockPath = target + '.lock';
      writeFileSync(lockPath, '99999999', 'utf8');
      const old = new Date(Date.now() - 5_000);
      utimesSync(lockPath, old, old);

      let concurrentOwnerPath = '';
      let concurrentCandidatePath = '';
      let concurrentOwnerIno = 0;
      let concurrentCandidateIno = 0;
      let recreated = false;

      __testOnly_setFileLockHooks({
        beforeStalePublicLockUnlink: path => {
          // Force withdrawal path where lockPath stays alive and claimPath is released.
          writeFileSync(path, String(process.pid), 'utf8');
        },
        beforeStaleClaimOwnershipClean: (claimPath, ownerPath) => {
          if (recreated) return;
          recreated = true;
          // Simulate concurrent breaker B recreating the same claimPath and publishing live leases.
          linkSync(lockPath, claimPath);
          concurrentOwnerPath = ownerPath;
          writeFileSync(concurrentOwnerPath, String(process.pid), 'utf8');
          concurrentOwnerIno = lstatSync(concurrentOwnerPath).ino;
          concurrentCandidatePath =
            `${ownerPath}.candidate-${process.pid}-11111111-2222-4333-8444-555555555555`;
          writeFileSync(concurrentCandidatePath, String(process.pid), 'utf8');
          concurrentCandidateIno = lstatSync(concurrentCandidatePath).ino;
        },
      });

      await expect(
        withFileLock(target, async () => 'unreachable', { minStaleAgeMs: 0, maxWaitMs: 120 }),
      ).rejects.toBeInstanceOf(FileLockTimeoutError);

      expect(recreated).toBe(true);
      expect(existsSync(concurrentOwnerPath)).toBe(true);
      expect(lstatSync(concurrentOwnerPath).ino).toBe(concurrentOwnerIno);
      expect(existsSync(concurrentCandidatePath)).toBe(true);
      expect(lstatSync(concurrentCandidatePath).ino).toBe(concurrentCandidateIno);
    });

    it('does not delete a concurrent breaker active owner/candidate when sync withdrawal cleans up', () => {
      const lockPath = target + '.lock';
      writeFileSync(lockPath, '99999999', 'utf8');
      const old = new Date(Date.now() - 5_000);
      utimesSync(lockPath, old, old);

      let concurrentOwnerPath = '';
      let concurrentCandidatePath = '';
      let concurrentOwnerIno = 0;
      let concurrentCandidateIno = 0;
      let recreated = false;

      __testOnly_setFileLockHooks({
        beforeStalePublicLockUnlinkSync: path => {
          writeFileSync(path, String(process.pid), 'utf8');
        },
        beforeStaleClaimOwnershipCleanSync: (claimPath, ownerPath) => {
          if (recreated) return;
          recreated = true;
          linkSync(lockPath, claimPath);
          concurrentOwnerPath = ownerPath;
          writeFileSync(concurrentOwnerPath, String(process.pid), 'utf8');
          concurrentOwnerIno = lstatSync(concurrentOwnerPath).ino;
          concurrentCandidatePath =
            `${ownerPath}.candidate-${process.pid}-11111111-2222-4333-8444-666666666666`;
          writeFileSync(concurrentCandidatePath, String(process.pid), 'utf8');
          concurrentCandidateIno = lstatSync(concurrentCandidatePath).ino;
        },
      });

      expect(() =>
        withFileLockSync(target, () => 'unreachable', { minStaleAgeMs: 0, maxWaitMs: 120 }),
      ).toThrow(FileLockTimeoutError);

      expect(recreated).toBe(true);
      expect(existsSync(concurrentOwnerPath)).toBe(true);
      expect(lstatSync(concurrentOwnerPath).ino).toBe(concurrentOwnerIno);
      expect(existsSync(concurrentCandidatePath)).toBe(true);
      expect(lstatSync(concurrentCandidatePath).ino).toBe(concurrentCandidateIno);
    });

    it('cleans dead older epochs while preserving live candidates and higher epochs when claimPath is absent', async () => {
      const lockPath = target + '.lock';
      writeFileSync(lockPath, '99999999', 'utf8');
      const old = new Date(Date.now() - 5_000);
      utimesSync(lockPath, old, old);
      const claimPath = staleClaimPathFor(lockPath);
      linkSync(lockPath, claimPath);
      const deadOwner0 = `${claimPath}.owner-000000000000`;
      writeFileSync(deadOwner0, '99999998', 'utf8');
      utimesSync(deadOwner0, old, old);

      const liveHigherOwner = `${claimPath}.owner-000000000002`;
      const liveCandidate =
        `${claimPath}.owner-000000000002.candidate-${process.pid}-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`;
      let planted = false;

      __testOnly_setFileLockHooks({
        beforeStaleClaimOwnershipClean: () => {
          if (planted) return;
          planted = true;
          writeFileSync(liveHigherOwner, String(process.pid), 'utf8');
          writeFileSync(liveCandidate, String(process.pid), 'utf8');
        },
      });

      await expect(
        withFileLock(target, async () => 'ok', { minStaleAgeMs: 0 }),
      ).resolves.toBe('ok');

      expect(planted).toBe(true);
      expect(existsSync(deadOwner0)).toBe(false);
      expect(existsSync(liveHigherOwner)).toBe(true);
      expect(existsSync(liveCandidate)).toBe(true);
    });

    it('abandons delayed lower-epoch owner publication when a higher epoch already exists (async and sync)', async () => {
      const lockPath = target + '.lock';
      writeFileSync(lockPath, '99999999', 'utf8');
      const old = new Date(Date.now() - 5_000);
      utimesSync(lockPath, old, old);
      const claimPath = staleClaimPathFor(lockPath);
      const higherOwner = `${claimPath}.owner-000000000001`;
      let plantedHigher = false;
      let enteredResumeAfterPublish = false;

      __testOnly_setFileLockHooks({
        beforeStaleClaimOwnerPublish: () => {
          if (plantedHigher) return;
          plantedHigher = true;
          writeFileSync(higherOwner, String(process.pid), 'utf8');
        },
        beforeStaleClaimLstat: () => {
          enteredResumeAfterPublish = true;
        },
      });

      await expect(
        withFileLock(target, async () => 'stolen', { minStaleAgeMs: 0, maxWaitMs: 100 }),
      ).rejects.toBeInstanceOf(FileLockTimeoutError);

      expect(plantedHigher).toBe(true);
      expect(enteredResumeAfterPublish).toBe(false);
      expect(existsSync(lockPath)).toBe(true);
      expect(existsSync(higherOwner)).toBe(true);
      expect(existsSync(`${claimPath}.owner-000000000000`)).toBe(false);

      // Reset for sync path
      __testOnly_setFileLockHooks();
      rmSync(higherOwner, { force: true });
      rmSync(claimPath, { force: true });
      let plantedHigherSync = false;
      let enteredResumeAfterPublishSync = false;

      __testOnly_setFileLockHooks({
        beforeStaleClaimOwnerPublishSync: () => {
          if (plantedHigherSync) return;
          plantedHigherSync = true;
          writeFileSync(higherOwner, String(process.pid), 'utf8');
        },
        beforeStaleClaimLstatSync: () => {
          enteredResumeAfterPublishSync = true;
        },
      });

      expect(() =>
        withFileLockSync(target, () => 'stolen-sync', { minStaleAgeMs: 0, maxWaitMs: 100 }),
      ).toThrow(FileLockTimeoutError);

      expect(plantedHigherSync).toBe(true);
      expect(enteredResumeAfterPublishSync).toBe(false);
      expect(existsSync(lockPath)).toBe(true);
      expect(existsSync(higherOwner)).toBe(true);
      expect(existsSync(`${claimPath}.owner-000000000000`)).toBe(false);
    });

    it('refuses to unlink public lock or claim if superseded by a higher epoch right before unlink (async and sync)', async () => {
      const lockPath = target + '.lock';
      writeFileSync(lockPath, '99999999', 'utf8');
      const old = new Date(Date.now() - 5_000);
      utimesSync(lockPath, old, old);
      const claimPath = staleClaimPathFor(lockPath);
      const higherOwner = `${claimPath}.owner-000000000001`;
      let superseded = false;

      __testOnly_setFileLockHooks({
        beforeStalePublicLockUnlink: () => {
          if (superseded) return;
          superseded = true;
          writeFileSync(higherOwner, String(process.pid), 'utf8');
        },
      });

      await expect(
        withFileLock(target, async () => 'stolen', { minStaleAgeMs: 0, maxWaitMs: 100 }),
      ).rejects.toBeInstanceOf(FileLockTimeoutError);

      expect(superseded).toBe(true);
      expect(existsSync(lockPath)).toBe(true);
      expect(existsSync(claimPath)).toBe(true);
      expect(existsSync(higherOwner)).toBe(true);

      // Sync variant
      __testOnly_setFileLockHooks();
      rmSync(higherOwner, { force: true });
      rmSync(claimPath, { force: true });
      let supersededSync = false;

      __testOnly_setFileLockHooks({
        beforeStalePublicLockUnlinkSync: () => {
          if (supersededSync) return;
          supersededSync = true;
          writeFileSync(higherOwner, String(process.pid), 'utf8');
        },
      });

      expect(() =>
        withFileLockSync(target, () => 'stolen-sync', { minStaleAgeMs: 0, maxWaitMs: 100 }),
      ).toThrow(FileLockTimeoutError);

      expect(supersededSync).toBe(true);
      expect(existsSync(lockPath)).toBe(true);
      expect(existsSync(claimPath)).toBe(true);
      expect(existsSync(higherOwner)).toBe(true);
    });

    it('handles concurrent claimPath ENOENT in resumeStaleBreak cleanly without crashing (async and sync)', async () => {
      const lockPath = target + '.lock';
      const old = new Date(Date.now() - 5_000);
      writeFileSync(lockPath, '99999999', 'utf8');
      utimesSync(lockPath, old, old);

      let removedAsync = false;
      __testOnly_setFileLockHooks({
        beforeStaleClaimLstat: claimPath => {
          if (removedAsync) return;
          removedAsync = true;
          unlinkSync(claimPath);
          unlinkSync(lockPath);
        },
      });

      await expect(
        withFileLock(target, async () => 'recovered-after-enoent-async', { minStaleAgeMs: 0 }),
      ).resolves.toBe('recovered-after-enoent-async');
      expect(removedAsync).toBe(true);

      writeFileSync(lockPath, '99999999', 'utf8');
      utimesSync(lockPath, old, old);
      let removedSync = false;
      __testOnly_setFileLockHooks({
        beforeStaleClaimLstatSync: claimPath => {
          if (removedSync) return;
          removedSync = true;
          unlinkSync(claimPath);
          unlinkSync(lockPath);
        },
      });

      expect(
        withFileLockSync(target, () => 'recovered-after-enoent-sync', { minStaleAgeMs: 0 }),
      ).toBe('recovered-after-enoent-sync');
      expect(removedSync).toBe(true);
    });

    it('cleans up its own claimPath when readPinnedHolder(lockPath) throws a non-ENOENT error (async and sync)', async () => {
      const lockPath = target + '.lock';
      const old = new Date(Date.now() - 5_000);
      writeFileSync(lockPath, '99999999', 'utf8');
      utimesSync(lockPath, old, old);

      let tamperedAsync = false;
      __testOnly_setFileLockHooks({
        afterPinnedHolderFirstStat: path => {
          if (path !== lockPath || tamperedAsync) return;
          tamperedAsync = true;
          writeFileSync(lockPath, '88888888', 'utf8');
        },
      });

      await expect(
        withFileLock(target, async () => 'unreachable', { minStaleAgeMs: 0 }),
      ).rejects.toThrow('file-lock stale-claim owner changed while reading');
      expect(tamperedAsync).toBe(true);
      expect(readdirSync(dir).filter(name => name.startsWith('.botmux-stale-claim-'))).toEqual([]);

      // Sync variant
      writeFileSync(lockPath, '99999999', 'utf8');
      utimesSync(lockPath, old, old);
      let tamperedSync = false;
      __testOnly_setFileLockHooks({
        afterPinnedHolderFirstStatSync: path => {
          if (path !== lockPath || tamperedSync) return;
          tamperedSync = true;
          writeFileSync(lockPath, '88888888', 'utf8');
        },
      });

      expect(() =>
        withFileLockSync(target, () => 'unreachable-sync', { minStaleAgeMs: 0 }),
      ).toThrow('file-lock stale-claim owner changed while reading');
      expect(tamperedSync).toBe(true);
      expect(readdirSync(dir).filter(name => name.startsWith('.botmux-stale-claim-'))).toEqual([]);
    });
  });

  describe('lock-write cleanup, wait-loop timeout bounds, and lendToChild safety', () => {
    it('removes the newly created lock file when writing holder payload fails (async and sync)', async () => {
      const enospc = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });

      __testOnly_setFileLockHooks({
        beforeLockHolderWrite: () => {
          throw enospc;
        },
      });
      await expect(withFileLock(target, async () => 'unreachable')).rejects.toBe(enospc);
      expect(existsSync(target + '.lock')).toBe(false);

      __testOnly_setFileLockHooks({
        beforeLockHolderWriteSync: () => {
          throw enospc;
        },
      });
      expect(() => acquireFileLockSync(target)).toThrow(enospc);
      expect(existsSync(target + '.lock')).toBe(false);

      // Subsequent acquisition succeeds immediately with zero stale-wait penalty.
      __testOnly_setFileLockHooks();
      await expect(withFileLock(target, async () => 'clean-followup', { maxWaitMs: 0 }))
        .resolves.toBe('clean-followup');
    });

    it('enforces maxWaitMs and backoff during continuous lock metadata jitter (async and sync)', async () => {
      const lockPath = target + '.lock';
      writeFileSync(lockPath, String(process.pid), 'utf8');

      let asyncAttempts = 0;
      __testOnly_setFileLockHooks({
        afterObservedLockFirstStat: path => {
          asyncAttempts++;
          if (asyncAttempts > 200) {
            throw new Error('async wait loop spun past iteration cap without timing out');
          }
          writeFileSync(path, asyncAttempts % 2 === 0 ? `${process.pid}` : `${process.pid}\n`, 'utf8');
        },
      });

      await expect(
        withFileLock(target, async () => 'unreachable', { maxWaitMs: 80 }),
      ).rejects.toBeInstanceOf(FileLockTimeoutError);
      expect(asyncAttempts).toBeLessThan(80);

      let syncAttempts = 0;
      __testOnly_setFileLockHooks({
        afterObservedLockFirstStatSync: path => {
          syncAttempts++;
          if (syncAttempts > 200) {
            throw new Error('sync wait loop spun past iteration cap without timing out');
          }
          writeFileSync(path, syncAttempts % 2 === 0 ? `${process.pid}` : `${process.pid}\n`, 'utf8');
        },
      });

      expect(() => acquireFileLockSync(target, { maxWaitMs: 80 }))
        .toThrow(FileLockTimeoutError);
      expect(syncAttempts).toBeLessThan(80);
    });

    it('does not sleep before timing out an async zero-wait lock attempt', async () => {
      writeFileSync(target + '.lock', String(process.pid), 'utf8');
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      try {
        await expect(
          withFileLock(target, async () => 'unreachable', { maxWaitMs: 0 }),
        ).rejects.toBeInstanceOf(FileLockTimeoutError);
        expect(setTimeoutSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
        now.mockRestore();
      }
    });

    it('allows lendToChild while lock is held and rejects calls after release', async () => {
      let leakedLease: FileLockLease | undefined;

      await withFileLock(target, async lease => {
        leakedLease = lease;
        lease.lendToChild(process.pid);
        const raw = JSON.parse(readFileSync(target + '.lock', 'utf8')) as {
          pid: number;
          parent?: { pid: number };
        };
        expect(raw.pid).toBe(process.pid);
        expect(raw.parent?.pid).toBe(process.pid);
      });

      expect(leakedLease).toBeDefined();
      expect(() => leakedLease!.lendToChild(process.pid))
        .toThrow('Cannot lend released file lock');
    });
  });
});
