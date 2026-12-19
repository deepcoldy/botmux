import { constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { withFileLockSync } from '../utils/file-lock.js';

/** Reject symlinks in every path component. Preexisting authority roots must
 * already be private; this never repairs a caller-supplied unsafe directory. */
export function ensureBytedcliPrivateDirectory(path: string, sync: (fd: number) => void = fsyncSync): void {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error('unsafe_private_root');
  const ancestors: string[] = []; let cursor = path;
  while (cursor !== parse(cursor).root) { ancestors.unshift(cursor); cursor = dirname(cursor); }
  for (const dir of ancestors) {
    try { lstatSync(dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try { mkdirSync(dir, { mode: 0o700 }); } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      }
    }
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe_private_root');
    // Existence is not proof that a previous mkdir's parent fsync succeeded.
    // Repeat the complete barrier on retry and after daemon reconstruction.
    for (const path of [dir, dirname(dir)]) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { sync(fd); } finally { closeSync(fd); }
    }
  }
  const stat = lstatSync(path);
  if ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error('unsafe_private_root');
}

/** This dot-directory is not a session root and is never enumerated as evidence. */
export function bytedcliAuditCommitLockRoot(dataDir: string): string {
  return join(dataDir, 'bytedcli-audit', '.registration');
}
export function bytedcliAuditCommitLockTarget(dataDir: string): string {
  return join(bytedcliAuditCommitLockRoot(dataDir), 'commit');
}

/** All current and future writers share this outer lock, including new roots. */
export function withBytedcliAuditCommitLockSync<T>(dataDir: string, commit: () => T): T {
  // A lexical HOME/dataDir alias is valid on the host; all lock users resolve it
  // to the same physical root before enforcing the no-symlink boundary.
  const canonicalDataDir = realpathSync(dataDir);
  ensureBytedcliPrivateDirectory(bytedcliAuditCommitLockRoot(canonicalDataDir));
  return withFileLockSync(bytedcliAuditCommitLockTarget(canonicalDataDir), commit);
}

/** The per-root lock lives beside `records`, inside the existing sandbox bind. */
export function bytedcliAuditLockTarget(root: string): string {
  return join(root, 'records');
}

/** Acquire independent evidence roots in one canonical order; writers hold one. */
export function withBytedcliAuditLocksSync<T>(roots: readonly string[], commit: () => T): T {
  const targets = [...new Set(roots.map(root => bytedcliAuditLockTarget(root)))].sort();
  const acquire = (index: number): T => index === targets.length
    ? commit()
    : withFileLockSync(targets[index]!, () => acquire(index + 1));
  return acquire(0);
}
