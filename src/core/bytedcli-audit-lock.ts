import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { withFileLockSync, type FileLockOptions } from '../utils/file-lock.js';

function isOwnedPrivateDirectory(stat: Stats | undefined): stat is Stats {
  return !!stat && stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0
    && (!process.getuid || stat.uid === process.getuid());
}

function assertDirectoryIdentity(actual: Stats, expected: Stats): void {
  if (!actual.isDirectory() || actual.isSymbolicLink() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new Error('unsafe_private_root');
  }
}

function revalidateDirectoryChain(stats: ReadonlyMap<string, Stats>): void {
  for (const [path, expected] of stats) assertDirectoryIdentity(lstatSync(path), expected);
}

function assertOpenedDirectoryIdentity(fd: number, expected: Stats): Stats {
  const opened = fstatSync(fd);
  assertDirectoryIdentity(opened, expected);
  return opened;
}

/** Reject symlinks in every path component. Preexisting authority roots must
 * already be private; this never repairs a caller-supplied unsafe directory.
 * Traverse-only ancestors may deny O_RDONLY without denying path traversal;
 * only that open failure on a non-private preexisting ancestor is skippable.
 * Owned private ancestors stay strict so a failed creation barrier cannot be
 * bypassed by a retry or an overlapping caller that sees the new directory. */
export function ensureBytedcliPrivateDirectory(path: string, sync: (fd: number) => void = fsyncSync,
  openDirectory: typeof openSync = openSync): void {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error('unsafe_private_root');
  const ancestors: string[] = []; let cursor = path;
  while (cursor !== parse(cursor).root) { ancestors.unshift(cursor); cursor = dirname(cursor); }
  const created = new Set<string>(), stats = new Map<string, Stats>();
  const root = parse(path).root, rootStat = lstatSync(root);
  assertDirectoryIdentity(rootStat, rootStat);
  stats.set(root, rootStat);
  for (const dir of ancestors) {
    try { lstatSync(dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Do not let an ancestor replaced after its own check redirect mkdir.
      revalidateDirectoryChain(stats);
      try { mkdirSync(dir, { mode: 0o700 }); created.add(dir); } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      }
    }
    const stat = lstatSync(dir);
    assertDirectoryIdentity(stat, stat);
    stats.set(dir, stat);
    if ((dir === path || created.has(dir)) && !isOwnedPrivateDirectory(stat)) throw new Error('unsafe_private_root');
    // Existence is not proof that a previous mkdir's parent fsync succeeded.
    // Repeat the complete barrier on retry and after daemon reconstruction.
    for (const target of [dir, dirname(dir)]) {
      const expected = stats.get(target)!;
      const requirePrivate = target === path || created.has(target) || isOwnedPrivateDirectory(expected);
      let fd: number;
      try { fd = openDirectory(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!requirePrivate && (code === 'EACCES' || code === 'EPERM')) continue;
        throw error;
      }
      try {
        if (requirePrivate) assertOpenedBytedcliPrivateDirectory(fd, expected);
        else assertOpenedDirectoryIdentity(fd, expected);
        sync(fd);
      } finally { closeSync(fd); }
    }
  }
  revalidateDirectoryChain(stats);
  const stat = lstatSync(path);
  if (!isOwnedPrivateDirectory(stat)) throw new Error('unsafe_private_root');
}

/** Re-validate the opened leaf descriptor after the no-follow open. This closes
 * the lstat→open window in which the leaf (or an ancestor that redirects the
 * path) could be replaced; dev/ino must still identify the lstat'ed directory. */
export function assertOpenedBytedcliPrivateDirectory(fd: number, leafStat: Stats): void {
  const opened = assertOpenedDirectoryIdentity(fd, leafStat);
  if ((opened.mode & 0o077) !== 0 || (process.getuid && opened.uid !== process.getuid())) {
    throw new Error('unsafe_private_root');
  }
}

/** Verify a host-precreated private directory without opening ancestor
 * directories for reading. macOS Seatbelt allowlists grant only
 * `file-read-metadata` on ancestors (`lstat` succeeds; `open(O_DIRECTORY)`
 * returns EPERM), while the precreated leaf itself is readable/writable and
 * was already created and parent-fsynced on the host before sandboxing. */
export function verifyExistingBytedcliPrivateDirectory(path: string, sync: (fd: number) => void = fsyncSync): void {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error('unsafe_private_root');
  const ancestors: string[] = []; let cursor = path;
  while (cursor !== parse(cursor).root) { ancestors.unshift(cursor); cursor = dirname(cursor); }
  let leafStat: Stats | undefined;
  for (const dir of ancestors) {
    let stat: Stats;
    try { stat = lstatSync(dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('unsafe_private_root');
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe_private_root');
    if (dir === path) leafStat = stat;
  }
  if (!leafStat || (leafStat.mode & 0o077) !== 0 || (process.getuid && leafStat.uid !== process.getuid())) {
    throw new Error('unsafe_private_root');
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    assertOpenedBytedcliPrivateDirectory(fd, leafStat);
    sync(fd);
  } finally { closeSync(fd); }
}

/** This dot-directory is not a session root and is never enumerated as evidence. */
export function bytedcliAuditCommitLockRoot(dataDir: string): string {
  return join(dataDir, 'bytedcli-audit', '.registration');
}
export function bytedcliAuditCommitLockTarget(dataDir: string): string {
  return join(bytedcliAuditCommitLockRoot(dataDir), 'commit');
}

/**
 * Recover the dataDir from a session audit root laid out as
 * `<dataDir>/bytedcli-audit/<sessionId>`. The governed wrapper may run with a
 * stripped environment that does not carry SESSION_DATA_DIR, so the global
 * commit lock must remain addressable from the root alone. Returns undefined
 * for roots outside that layout (e.g. the host broker authority root).
 */
export function bytedcliAuditDataDirFromRoot(root: string): string | undefined {
  const auditDir = dirname(root);
  if (basename(auditDir) !== 'bytedcli-audit') return undefined;
  return dirname(auditDir);
}

export interface BytedcliAuditCommitLockOptions extends Pick<FileLockOptions, 'maxWaitMs'> {
  /** Verify a host-precreated commit root without opening ancestor directories. */
  readonly requireExistingRoot?: boolean;
}

/** All current and future writers share this outer lock, including new roots. */
export function withBytedcliAuditCommitLockSync<T>(dataDir: string, commit: () => T,
  options: BytedcliAuditCommitLockOptions = {}): T {
  // A lexical HOME/dataDir alias is valid on the host; all lock users resolve it
  // to the same physical root before enforcing the no-symlink boundary.
  const canonicalDataDir = realpathSync(dataDir);
  const commitRoot = bytedcliAuditCommitLockRoot(canonicalDataDir);
  if (options.requireExistingRoot) verifyExistingBytedcliPrivateDirectory(commitRoot);
  else ensureBytedcliPrivateDirectory(commitRoot);
  return withFileLockSync(bytedcliAuditCommitLockTarget(canonicalDataDir), commit, options);
}

/** The per-root lock lives beside `records`, inside the existing sandbox bind. */
export function bytedcliAuditLockTarget(root: string): string {
  return join(root, 'records');
}

/** Acquire independent evidence roots in one canonical order; writers hold one. */
export function withBytedcliAuditLocksSync<T>(roots: readonly string[], commit: () => T,
  options: Pick<FileLockOptions, 'maxWaitMs'> = {}): T {
  const targets = [...new Set(roots.map(root => bytedcliAuditLockTarget(root)))].sort();
  const acquire = (index: number): T => index === targets.length
    ? commit()
    : withFileLockSync(targets[index]!, () => acquire(index + 1), options);
  return acquire(0);
}
