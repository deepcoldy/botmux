import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { withFileLockSync, type FileLockOptions } from '../utils/file-lock.js';

function isOwnedPrivateDirectory(stat: Stats | undefined): stat is Stats {
  return !!stat && stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0
    && (!process.getuid || stat.uid === process.getuid());
}

// Owner r-x without owner-write is an atomic persistent pending marker. Unlike
// sticky + owner-rwx, 0500 survives mkdir(2) on Darwin, which masks mode with
// ACCESSPERMS. The owner-write bit is restored only after the new entry's parent
// barrier completes. An existing marked private directory is an interrupted
// creation and is re-barriered as well.
const PENDING_DIRECTORY_MODE = 0o500;
function isPendingDirectory(stat: Stats): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) {
    return false;
  }
  const mode = stat.mode & 0o7777;
  // mkdir inherits S_ISGID (and potentially other special bits) from a setgid
  // parent, so match on the permission bits rather than the exact mode. The new
  // encoding is private owner r-x with no owner-write and no sticky bit.
  const isNewPending = (mode & 0o077) === 0
    && (mode & 0o700) === PENDING_DIRECTORY_MODE
    && (mode & 0o1000) === 0;
  // 01700 is the legacy marker from the #7079/master builds; it is already
  // durable on Linux and must still be re-barriered and finalized after an
  // upgrade. It may likewise carry an inherited setgid bit (03700).
  const isLegacyPending = (mode & 0o077) === 0
    && (mode & 0o1700) === 0o1700;
  return isNewPending || isLegacyPending;
}

/** A write+execute parent may contain an entry created by an earlier call that
 * was interrupted before its parent fsync. The child's current existence does
 * not prove that barrier completed, so this is separate from privacy checks. */
function callerMayWriteDirectory(stat: Stats): boolean {
  if (!process.getuid) return true;
  if (stat.uid === process.getuid()) return (stat.mode & 0o300) === 0o300;
  const groups = new Set<number>();
  if (process.getgid) groups.add(process.getgid());
  if (process.getgroups) for (const gid of process.getgroups()) groups.add(gid);
  const required = groups.has(stat.gid) ? 0o030 : 0o003;
  return (stat.mode & required) === required;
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
 * Owned private ancestors, caller-writable directories and pending creations
 * stay strict: a failed creation barrier cannot be bypassed by a retry or an
 * overlapping caller that sees the new directory. Caller-writable non-private
 * directories still need only identity validation when they can be opened, not
 * private permissions. Pending creations retain their cross-process marker
 * until the parent barrier completes; the finalized mode is fsynced as well. */
export function ensureBytedcliPrivateDirectory(path: string, sync: (fd: number) => void = fsyncSync,
  openDirectory: typeof openSync = openSync, mkdirDirectory: typeof mkdirSync = mkdirSync): void {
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
      // Never create an unmarked directory: without the pending mode, a crashed
      // retry could not distinguish it from a preexisting private ancestor.
      // Only pending read/execute bits need to survive the caller's umask.
      if ((process.umask() & PENDING_DIRECTORY_MODE) !== 0) throw new Error('unsafe_private_root');
      try { mkdirDirectory(dir, { mode: PENDING_DIRECTORY_MODE }); created.add(dir); } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      }
    }
    const stat = lstatSync(dir);
    assertDirectoryIdentity(stat, stat);
    stats.set(dir, stat);
    const pending = isPendingDirectory(stat);
    if (created.has(dir) && !pending) throw new Error('unsafe_private_root');
    if ((dir === path || created.has(dir)) && !isOwnedPrivateDirectory(stat)) throw new Error('unsafe_private_root');
    // Existence is not proof that a previous mkdir's parent fsync succeeded.
    // Repeat the complete barrier on retry and after daemon reconstruction.
    for (const target of [dir, dirname(dir)]) {
      const expected = stats.get(target)!;
      const requirePrivate = target === path || created.has(target) || pending && target === dir
        || isOwnedPrivateDirectory(expected);
      const mayContainCreatedEntries = pending && target === dirname(dir) || callerMayWriteDirectory(expected);
      let fd: number;
      try { fd = openDirectory(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!requirePrivate && !mayContainCreatedEntries && (code === 'EACCES' || code === 'EPERM')) continue;
        throw error;
      }
      try {
        if (requirePrivate) assertOpenedBytedcliPrivateDirectory(fd, expected);
        else assertOpenedDirectoryIdentity(fd, expected);
        sync(fd);
      } finally { closeSync(fd); }
    }
    if (pending) {
      // Reopen no-follow and verify identity before changing the pending mode.
      // A crash after the parent barrier but before this step simply retries it.
      const fd = openDirectory(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        assertOpenedBytedcliPrivateDirectory(fd, stat);
        fchmodSync(fd, 0o700);
        const finalized = fstatSync(fd);
        if ((finalized.mode & 0o7777) !== 0o700 || !isOwnedPrivateDirectory(finalized)) {
          throw new Error('unsafe_private_root');
        }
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
