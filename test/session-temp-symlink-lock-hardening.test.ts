import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adoptDirectoryOntoCacheRoot,
  cleanupSessionTempDir,
  ensureSessionTempDir,
  mergeIntoCacheRoot,
  scrubSessionTempEnv,
  sessionTempCacheRoot,
  sessionTempDir,
  sweepOrphanSessionTempDirs,
  tryReclaimStaleLock,
  withAdoptionLock,
  withSessionTempClaimLock,
} from '../src/core/session-temp.js';
import { defaultSessionTempCacheRoot } from '../src/core/session-temp-config.js';
import { invalidateGlobalConfigCache, mergeGlobalConfig } from '../src/global-config.js';

const cleanupPaths: string[] = [];

function makeSandbox(prefix = 'botmux-sess-temp-harden-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanupPaths.push(dir);
  return dir;
}

function profileHash8(dataDir: string): string {
  return createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 8);
}

function sessionKey16(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
}

function writeConfig(config: Record<string, unknown>): void {
  const path = join(homedir(), '.botmux', 'config.json');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(config));
  invalidateGlobalConfigCache();
}

beforeEach(() => {
  vi.stubEnv('HOME', makeSandbox('botmux-sess-temp-home-'));
  invalidateGlobalConfigCache();
});

afterEach(() => {
  if (process.getuid) {
    try {
      const alias = dirname(dirname(sessionTempDir('/unused', 'unused')));
      const expected = new Set([resolve(sessionTempCacheRoot()), resolve(defaultSessionTempCacheRoot())]);
      if (lstatSync(alias).isSymbolicLink() && expected.has(readlinkSync(alias))) {
        unlinkSync(alias);
      }
    } catch { /* test did not create an alias */ }
  }
  for (const path of cleanupPaths.splice(0)) {
    try {
      // Repair readonly fixture dirs before final test cleanup.
      const makeWritable = (target: string): void => {
        let stat;
        try { stat = lstatSync(target); } catch { return; }
        if (stat.isSymbolicLink()) return;
        if (stat.isDirectory()) {
          try { chmodSync(target, 0o700); } catch { /* ignore */ }
          for (const child of readdirSync(target)) makeWritable(join(target, child));
        }
      };
      makeWritable(path);
      rmSync(path, { recursive: true, force: true });
    } catch { /* best effort */ }
  }
  vi.unstubAllEnvs();
  invalidateGlobalConfigCache();
});

describe('cleanup and sweep symlink escape protection', () => {
  it('refuses cleanupSessionTempDir when profileDir is a symlink to an external directory', async () => {
    const dataDir = join(makeSandbox(), 'data');
    const sessionId = 'escape-profile';
    const cacheRoot = defaultSessionTempCacheRoot();
    mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });

    const externalVictim = makeSandbox('botmux-external-victim-');
    const key = sessionKey16(sessionId);
    const victimSessionDir = join(externalVictim, key);
    mkdirSync(victimSessionDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(victimSessionDir, 'sentinel.txt'), 'must-survive');

    const profileDir = join(cacheRoot, profileHash8(dataDir));
    symlinkSync(externalVictim, profileDir, 'dir');

    await expect(cleanupSessionTempDir(dataDir, sessionId)).rejects.toThrow(/not a real directory|escapes/i);

    expect(readFileSync(join(victimSessionDir, 'sentinel.txt'), 'utf8')).toBe('must-survive');
    // Must never create a `.claim-lock` inside the external symlink target.
    expect(readdirSync(externalVictim)).toEqual([key]);
  });

  it('refuses cleanupSessionTempDir when the leaf session path is a symlink to an external directory', async () => {
    const dataDir = join(makeSandbox(), 'data');
    const sessionId = 'escape-leaf';
    const cacheRoot = defaultSessionTempCacheRoot();
    const profileDir = join(cacheRoot, profileHash8(dataDir));
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    const externalVictim = makeSandbox('botmux-external-leaf-');
    writeFileSync(join(externalVictim, 'sentinel.txt'), 'leaf-must-survive');

    const leafPath = join(profileDir, sessionKey16(sessionId));
    symlinkSync(externalVictim, leafPath, 'dir');

    await expect(cleanupSessionTempDir(dataDir, sessionId)).rejects.toThrow(/not a real directory|escapes/i);

    expect(readFileSync(join(externalVictim, 'sentinel.txt'), 'utf8')).toBe('leaf-must-survive');
    expect(lstatSync(leafPath).isSymbolicLink()).toBe(true);
  });

  it('re-validates detached .retired-* entries after async liveReferences probe and refuses symlink swap', async () => {
    const root = makeSandbox('botmux-sweep-detached-');
    const dataDir = join(makeSandbox(), 'data');
    const sessionDir = ensureSessionTempDir(dataDir, 'detached-swap', root);
    const detachedPath = `${sessionDir}.retired-9999-0123456789abcdef`;
    rmSync(sessionDir, { recursive: true, force: true });
    mkdirSync(detachedPath, { recursive: true, mode: 0o700 });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(detachedPath, old, old);

    const externalVictim = makeSandbox('botmux-detached-victim-');
    writeFileSync(join(externalVictim, 'sentinel.txt'), 'detached-survives');

    const removed = await sweepOrphanSessionTempDirs(dataDir, new Set(), {
      root,
      now: Date.now() + 10 * 60_000,
      liveReferences: async () => {
        // Swap the detached directory to a symlink pointing outside `root` while the probe runs.
        rmSync(detachedPath, { recursive: true, force: true });
        symlinkSync(externalVictim, detachedPath, 'dir');
        return new Set<string>();
      },
    });

    expect(removed).toEqual([]);
    expect(readFileSync(join(externalVictim, 'sentinel.txt'), 'utf8')).toBe('detached-survives');
    expect(lstatSync(detachedPath).isSymbolicLink()).toBe(true);
  });

  it('re-validates profileDir after async liveReferences probe before removing detached or active trees', async () => {
    const root = makeSandbox('botmux-sweep-profile-swap-');
    const dataDir = join(makeSandbox(), 'data');
    const sessionDir = ensureSessionTempDir(dataDir, 'profile-swap', root);
    const profileDir = dirname(sessionDir);
    const key = sessionKey16('profile-swap');
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(sessionDir, old, old);

    const externalVictim = makeSandbox('botmux-profile-swap-victim-');
    const victimChild = join(externalVictim, key);
    mkdirSync(victimChild, { recursive: true, mode: 0o700 });
    writeFileSync(join(victimChild, 'sentinel.txt'), 'profile-swap-survives');
    utimesSync(victimChild, old, old);

    const removed = await sweepOrphanSessionTempDirs(dataDir, new Set(), {
      root,
      now: Date.now() + 10 * 60_000,
      liveReferences: async () => {
        rmSync(profileDir, { recursive: true, force: true });
        symlinkSync(externalVictim, profileDir, 'dir');
        return new Set<string>();
      },
    });

    expect(removed).toEqual([]);
    expect(readFileSync(join(victimChild, 'sentinel.txt'), 'utf8')).toBe('profile-swap-survives');
    expect(readdirSync(externalVictim)).toEqual([key]);
  });
});

describe('readonly tree repair and external symlink permission safety', () => {
  it.skipIf(process.platform === 'win32')(
    'removes a readonly session tree cleanly without altering permissions of external symlink targets',
    async () => {
      const dataDir = join(makeSandbox(), 'data');
      const sessionDir = ensureSessionTempDir(dataDir, 'readonly-with-links');
      const physical = realpathSync(sessionDir);

      const externalTargetDir = makeSandbox('botmux-ext-ro-dir-');
      const externalRoFile = join(externalTargetDir, 'ext-readonly.txt');
      writeFileSync(externalRoFile, 'external-secret');
      chmodSync(externalRoFile, 0o400);
      const externalRoSubdir = join(externalTargetDir, 'ext-readonly-sub');
      mkdirSync(externalRoSubdir, { mode: 0o500 });

      const nested = join(physical, 'locked', 'inner');
      mkdirSync(nested, { recursive: true, mode: 0o700 });
      const roFile = join(nested, 'artifact.txt');
      writeFileSync(roFile, 'readonly-artifact');
      symlinkSync(externalRoFile, join(nested, 'link-to-file'));
      symlinkSync(externalRoSubdir, join(nested, 'link-to-dir'));

      chmodSync(roFile, 0o444);
      chmodSync(nested, 0o500);
      chmodSync(join(physical, 'locked'), 0o500);

      await cleanupSessionTempDir(dataDir, 'readonly-with-links');

      expect(existsSync(physical)).toBe(false);
      expect(readFileSync(externalRoFile, 'utf8')).toBe('external-secret');
      expect(statSync(externalRoFile).mode & 0o777).toBe(0o400);
      expect(statSync(externalRoSubdir).mode & 0o777).toBe(0o500);
    },
  );
});

describe('adoption merge and cross-device copy safety', () => {
  it('never deletes cache data when alias/source shares the same inode as target cache root', () => {
    const sandbox = makeSandbox('botmux-same-inode-');
    const cacheRoot = join(sandbox, 'cache-root');
    const aliasLink = join(sandbox, 'alias-link');
    mkdirSync(join(cacheRoot, 'prof', 'sess'), { recursive: true, mode: 0o700 });
    writeFileSync(join(cacheRoot, 'prof', 'sess', 'important.txt'), 'do-not-delete');
    writeFileSync(join(cacheRoot, 'top-level.txt'), 'keep-top');

    // Simulate a concurrent process having already replaced alias with a symlink to cacheRoot.
    symlinkSync(cacheRoot, aliasLink, 'dir');

    // Direct call on the symlinked alias and on a descendant whose lexical paths differ
    // while pointing to the exact same underlying inode.
    mergeIntoCacheRoot(aliasLink, cacheRoot);
    mergeIntoCacheRoot(join(aliasLink, 'prof'), join(cacheRoot, 'prof'));

    expect(readFileSync(join(cacheRoot, 'prof', 'sess', 'important.txt'), 'utf8')).toBe('do-not-delete');
    expect(readFileSync(join(cacheRoot, 'top-level.txt'), 'utf8')).toBe('keep-top');
  });

  it('does not follow a dangling symlink in target during EXDEV copy adoption', () => {
    const sandbox = makeSandbox('botmux-dangling-copy-');
    const aliasDir = join(sandbox, 'alias-dir');
    const cacheRoot = join(sandbox, 'cache-root');
    const outsideDir = makeSandbox('botmux-dangling-outside-');
    const outsideNonExistent = join(outsideDir, 'escaped-write.txt');

    mkdirSync(join(aliasDir, 'prof'), { recursive: true, mode: 0o700 });
    writeFileSync(join(aliasDir, 'prof', 'payload.txt'), 'untrusted-payload');
    mkdirSync(join(aliasDir, 'only-in-alias'), { recursive: true, mode: 0o700 });
    writeFileSync(join(aliasDir, 'only-in-alias', 'safe.txt'), 'migrated-ok');

    // Plant a dangling symlink at the exact destination path inside cacheRoot.
    mkdirSync(join(cacheRoot, 'prof'), { recursive: true, mode: 0o700 });
    symlinkSync(outsideNonExistent, join(cacheRoot, 'prof', 'payload.txt'));

    adoptDirectoryOntoCacheRoot(aliasDir, cacheRoot, { forceCopy: true });

    expect(lstatSync(aliasDir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(aliasDir)).toBe(cacheRoot);
    // Dangling symlink must NOT have been followed to create the external file.
    expect(existsSync(outsideNonExistent)).toBe(false);
    expect(lstatSync(join(cacheRoot, 'prof', 'payload.txt')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(cacheRoot, 'only-in-alias', 'safe.txt'), 'utf8')).toBe('migrated-ok');
  });

  it.skipIf(process.platform === 'win32')(
    'migrates readonly 0o500 source subdirectories cleanly across EXDEV copy without EACCES',
    () => {
      const sandbox = makeSandbox('botmux-ro-adopt-');
      const aliasDir = join(sandbox, 'alias-dir');
      const cacheRoot = join(sandbox, 'cache-root');

      const roSubdir = join(aliasDir, 'prof', 'ro-sub');
      mkdirSync(roSubdir, { recursive: true, mode: 0o700 });
      writeFileSync(join(roSubdir, 'data.txt'), 'readonly-subdir-content', { mode: 0o644 });
      chmodSync(roSubdir, 0o500);

      // Also test merging a readonly source dir into an already-existing target dir.
      const sharedRoDir = join(aliasDir, 'shared-ro');
      mkdirSync(sharedRoDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(sharedRoDir, 'extra.txt'), 'merged-from-ro');
      chmodSync(sharedRoDir, 0o500);
      mkdirSync(join(cacheRoot, 'shared-ro'), { recursive: true, mode: 0o700 });
      writeFileSync(join(cacheRoot, 'shared-ro', 'existing.txt'), 'already-in-cache');

      adoptDirectoryOntoCacheRoot(aliasDir, cacheRoot, { forceCopy: true });

      expect(lstatSync(aliasDir).isSymbolicLink()).toBe(true);
      expect(readlinkSync(aliasDir)).toBe(cacheRoot);
      const copiedSubdir = join(cacheRoot, 'prof', 'ro-sub');
      expect(readFileSync(join(copiedSubdir, 'data.txt'), 'utf8')).toBe('readonly-subdir-content');
      // Group/other bits must not leak on copied artifacts.
      expect(statSync(join(copiedSubdir, 'data.txt')).mode & 0o077).toBe(0);
      expect(readFileSync(join(cacheRoot, 'shared-ro', 'extra.txt'), 'utf8')).toBe('merged-from-ro');
      expect(readFileSync(join(cacheRoot, 'shared-ro', 'existing.txt'), 'utf8')).toBe('already-in-cache');
    },
  );
});

describe('concurrent lock stale-eviction and owner safety', () => {
  it('prevents a displaced withAdoptionLock holder from heartbeating or deleting a successor lock', () => {
    const sandbox = makeSandbox('botmux-adopt-lock-owner-');
    const alias = join(sandbox, 'alias');
    const lockPath = `${alias}.adopt-lock`;
    const successorToken = 'successor-adoption-token';

    const outcome = withAdoptionLock(alias, heartbeat => {
      // Simulate stale takeover by a successor while this holder was stalled.
      rmSync(lockPath, { recursive: true, force: true });
      mkdirSync(lockPath, { mode: 0o700 });
      writeFileSync(join(lockPath, 'owner'), successorToken, { mode: 0o600 });

      expect(() => heartbeat()).toThrow(/ownership lost/);
      return 'displaced-completed';
    });

    expect(outcome).toBe('displaced-completed');
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(join(lockPath, 'owner'), 'utf8')).toBe(successorToken);
    rmSync(lockPath, { recursive: true, force: true });
  });

  it('prevents stale lock double-delete when a successor replaced or refreshed the lock before eviction', () => {
    const sandbox = makeSandbox('botmux-double-evict-');
    const lockPath = join(sandbox, 'leaf.claim-lock');

    // Scenario 1: Holder A observed an expired lock, then Holder B evicted it and created a fresh lock.
    mkdirSync(lockPath, { mode: 0o700 });
    writeFileSync(join(lockPath, 'owner'), 'old-dead-owner', { mode: 0o600 });
    const expiredAt = new Date(Date.now() - 10 * 60_000);
    utimesSync(lockPath, expiredAt, expiredAt);
    const observedByA = lstatSync(lockPath);

    // Holder B reclaims the old lock and immediately acquires a fresh lock.
    expect(tryReclaimStaleLock(lockPath, 60_000, Date.now(), {
      dev: observedByA.dev,
      ino: observedByA.ino,
      mtimeMs: observedByA.mtimeMs,
    })).toBe(true);

    mkdirSync(lockPath, { mode: 0o700 });
    writeFileSync(join(lockPath, 'owner'), 'fresh-successor-B', { mode: 0o600 });

    // Holder A's delayed reclaim attempt using its stale observation (even with a future clock)
    // must refuse to delete Holder B's active lock.
    expect(tryReclaimStaleLock(lockPath, 60_000, Date.now() + 20 * 60_000, {
      dev: observedByA.dev,
      ino: observedByA.ino,
      mtimeMs: observedByA.mtimeMs,
    })).toBe(false);
    expect(readFileSync(join(lockPath, 'owner'), 'utf8')).toBe('fresh-successor-B');

    // Scenario 2: Same inode lock was heartbeated (mtime refreshed) before delayed eviction.
    const beforeRefresh = lstatSync(lockPath);
    const refreshedAt = new Date(Date.now() + 5_000);
    utimesSync(lockPath, refreshedAt, refreshedAt);
    expect(tryReclaimStaleLock(lockPath, 60_000, Date.now() + 20 * 60_000, {
      dev: beforeRefresh.dev,
      ino: beforeRefresh.ino,
      mtimeMs: beforeRefresh.mtimeMs,
    })).toBe(false);
    expect(readFileSync(join(lockPath, 'owner'), 'utf8')).toBe('fresh-successor-B');
  });

  it('reclaims a genuinely expired claim lock and releases its own lock cleanly', () => {
    const sandbox = makeSandbox('botmux-claim-reclaim-');
    const target = join(sandbox, 'session-leaf');
    const lockPath = `${target}.claim-lock`;
    mkdirSync(lockPath, { mode: 0o700 });
    writeFileSync(join(lockPath, 'owner'), 'crashed-pid-dead', { mode: 0o600 });
    const old = new Date(Date.now() - 5_000);
    utimesSync(lockPath, old, old);

    let ownerInside = '';
    const res = withSessionTempClaimLock(target, heartbeat => {
      ownerInside = readFileSync(join(lockPath, 'owner'), 'utf8').trim();
      heartbeat();
      return 'acquired';
    }, { staleMs: 50 });

    expect(res).toBe('acquired');
    expect(ownerInside).not.toBe('crashed-pid-dead');
    expect(ownerInside.length).toBeGreaterThan(0);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.evict`)).toBe(false);
  });

  it('sweepOrphanSessionTempDirs preserves an active fresh claim lock while reclaiming expired crash residue', async () => {
    const root = makeSandbox('botmux-sweep-lock-safety-');
    const dataDir = join(makeSandbox(), 'data');
    const activeDir = ensureSessionTempDir(dataDir, 'active-locked', root);
    const staleDir = ensureSessionTempDir(dataDir, 'stale-locked', root);
    rmSync(staleDir, { recursive: true, force: true });

    const activeLock = `${activeDir}.claim-lock`;
    mkdirSync(activeLock, { mode: 0o700 });
    writeFileSync(join(activeLock, 'owner'), 'live-holder', { mode: 0o600 });

    const staleLock = `${staleDir}.claim-lock`;
    const staleEvict = `${staleLock}.evict`;
    mkdirSync(staleLock, { mode: 0o700 });
    mkdirSync(staleEvict, { mode: 0o700 });
    const expired = new Date(Date.now() - 10 * 60_000);
    utimesSync(staleLock, expired, expired);
    utimesSync(staleEvict, expired, expired);

    await sweepOrphanSessionTempDirs(dataDir, new Set(['active-locked']), {
      root,
      liveReferences: async () => new Set<string>(),
    });

    expect(existsSync(activeLock)).toBe(true);
    expect(readFileSync(join(activeLock, 'owner'), 'utf8')).toBe('live-holder');
    expect(existsSync(staleLock)).toBe(false);
    expect(existsSync(staleEvict)).toBe(false);
  });
});

describe('creation-path 0o700 permission tightening and profile symlink rejection', () => {
  it.skipIf(process.platform === 'win32')(
    'tightens pre-existing 0o755 cacheRoot, profileDir, and sessionDir to strict 0o700',
    () => {
      const dataDir = join(makeSandbox(), 'data');
      const sessionId = 'tighten-perms';
      const cacheRoot = defaultSessionTempCacheRoot();
      const profileDir = join(cacheRoot, profileHash8(dataDir));
      const leafDir = join(profileDir, sessionKey16(sessionId));

      mkdirSync(leafDir, { recursive: true, mode: 0o755 });
      chmodSync(cacheRoot, 0o755);
      chmodSync(profileDir, 0o755);
      chmodSync(leafDir, 0o755);

      const created = ensureSessionTempDir(dataDir, sessionId);
      expect(realpathSync(created)).toBe(realpathSync(leafDir));
      expect(lstatSync(cacheRoot).mode & 0o7777).toBe(0o700);
      expect(lstatSync(profileDir).mode & 0o7777).toBe(0o700);
      expect(lstatSync(leafDir).mode & 0o7777).toBe(0o700);
    },
  );

  it('rejects a symlinked profileDir in ensureSessionTempDir without writing into the external target', () => {
    const dataDir = join(makeSandbox(), 'data');
    const cacheRoot = defaultSessionTempCacheRoot();
    mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });

    const externalTarget = makeSandbox('botmux-ensure-profile-escape-');
    const profileDir = join(cacheRoot, profileHash8(dataDir));
    symlinkSync(externalTarget, profileDir, 'dir');

    expect(() => ensureSessionTempDir(dataDir, 'should-reject')).toThrow(/not a real directory|escapes/i);
    expect(readdirSync(externalTarget)).toEqual([]);
  });

  it('rejects a symlinked default cacheRoot in ensureSessionTempDir', () => {
    const dataDir = join(makeSandbox(), 'data');
    const cacheRoot = defaultSessionTempCacheRoot();
    mkdirSync(dirname(cacheRoot), { recursive: true, mode: 0o700 });

    const externalTarget = makeSandbox('botmux-ensure-root-escape-');
    symlinkSync(externalTarget, cacheRoot, 'dir');

    expect(() => ensureSessionTempDir(dataDir, 'should-reject-root')).toThrow(/not a real directory|not a private owned/i);
    expect(readdirSync(externalTarget)).toEqual([]);
  });
});

describe('scrubSessionTempEnv canonical realpath and historical custom root hardening', () => {
  it.skipIf(!process.getuid)(
    'strips short-alias TMPDIR spelled through canonical realpath hub (e.g. /private/tmp on macOS)',
    () => {
      const realTmp = realpathSync('/tmp');
      const canonicalScratch = join(
        realTmp,
        `bm${process.getuid!()}`,
        '01234567',
        '89abcdef',
        '0123456789abcdef',
      );
      const env: NodeJS.ProcessEnv = {
        TMPDIR: canonicalScratch,
        TMP: canonicalScratch,
        TEMP: canonicalScratch,
        KEEP: 'ok',
      };
      scrubSessionTempEnv(env);
      expect(env.TMPDIR).toBeUndefined();
      expect(env.TMP).toBeUndefined();
      expect(env.TEMP).toBeUndefined();
      expect(env.KEEP).toBe('ok');
    },
  );

  it('strips TMPDIR/TMP/TEMP pointing to session scratch via an indirect symlink (even for non-existent children)', () => {
    const dataDir = join(makeSandbox(), 'data');
    const scratch = ensureSessionTempDir(dataDir, 'indirect-link');
    const linkParent = makeSandbox('botmux-scrub-link-');
    const indirectLink = join(linkParent, 'alias-to-scratch');
    symlinkSync(realpathSync(scratch), indirectLink, 'dir');

    const nestedNonExistent = join(indirectLink, 'future-subdir', 'leaf');
    const env: NodeJS.ProcessEnv = {
      TMPDIR: indirectLink,
      TMP: nestedNonExistent,
      TEMP: nestedNonExistent,
      KEEP: 'yes',
    };
    scrubSessionTempEnv(env);
    expect(env.TMPDIR).toBeUndefined();
    expect(env.TMP).toBeUndefined();
    expect(env.TEMP).toBeUndefined();
    expect(env.KEEP).toBe('yes');
  });

  it('strips paths under historical custom roots from sessionTmpRootHistory while preserving unrelated operator dirs', () => {
    const rootA = join(makeSandbox('botmux-hist-a-'), 'disk-a');
    const rootB = join(makeSandbox('botmux-hist-b-'), 'disk-b');
    mkdirSync(rootA, { recursive: true, mode: 0o700 });
    mkdirSync(rootB, { recursive: true, mode: 0o700 });

    mergeGlobalConfig({ sessionTmpRoot: rootA });
    const dataDir = join(makeSandbox(), 'data');
    const scratchInA = ensureSessionTempDir(dataDir, 'hist-session');
    const physicalInA = realpathSync(scratchInA);

    // Switch to rootB so rootA moves into sessionTmpRootHistory.
    mergeGlobalConfig({ sessionTmpRoot: rootB });
    writeConfig({
      sessionTmpRoot: rootB,
      sessionTmpRootHistory: [rootA, rootB],
    });

    for (const candidate of [scratchInA, physicalInA, join(physicalInA, 'nested-missing')]) {
      const env: NodeJS.ProcessEnv = { TMPDIR: candidate, TMP: candidate, TEMP: candidate };
      scrubSessionTempEnv(env);
      expect(env.TMPDIR, `historical root spelling ${candidate} should be scrubbed`).toBeUndefined();
      expect(env.TMP, `historical root spelling ${candidate} should be scrubbed`).toBeUndefined();
      expect(env.TEMP, `historical root spelling ${candidate} should be scrubbed`).toBeUndefined();
    }

    // Unrelated operator directory (and symlink to an unrelated directory) must be preserved.
    const neutralParent = process.platform === 'win32' ? tmpdir() : '/tmp';
    const operatorDir = mkdtempSync(join(neutralParent, 'botmux-op-keep-'));
    cleanupPaths.push(operatorDir);
    const operatorLink = join(operatorDir, 'op-link');
    const operatorTarget = join(operatorDir, 'op-target');
    mkdirSync(operatorTarget, { mode: 0o700 });
    symlinkSync(operatorTarget, operatorLink, 'dir');

    const keepEnv: NodeJS.ProcessEnv = {
      TMPDIR: operatorTarget,
      TMP: operatorLink,
      TEMP: join(operatorLink, 'nonexistent'),
    };
    scrubSessionTempEnv(keepEnv);
    expect(keepEnv).toEqual({
      TMPDIR: operatorTarget,
      TMP: operatorLink,
      TEMP: join(operatorLink, 'nonexistent'),
    });
  });
});
