import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';

type DarwinPrivateEntryKind = 'directory' | 'file' | 'symlink';

function hasPrivateDarwinMetadata(
  path: string,
  kind: DarwinPrivateEntryKind,
  uid: number,
  followSymlinks: boolean,
): boolean {
  try {
    const readStat = () => followSymlinks
      ? statSync(path, { bigint: true })
      : lstatSync(path, { bigint: true });
    const before = readStat();
    const expectedType = kind === 'directory'
      ? before.isDirectory()
      : kind === 'file' ? before.isFile() : before.isSymbolicLink();
    // Symlink permission bits are ignored on Darwin; its owner and ACL still
    // matter here, while the executable destination receives the full mode
    // check below. Regular files and directories always enforce no 0o022.
    const writableSharing = kind !== 'symlink' && (before.mode & 0o022n) !== 0n;
    if (!expectedType || before.uid !== BigInt(uid) || writableSharing) return false;
    // -d avoids listing contents, -e prints any ACL, -b escapes path newlines,
    // and -n avoids name service lookup. An ACL (including inherited/deny
    // entries) is deliberately unsupported rather than guessed from text
    // permissions. Extended attributes (@) do not grant access by themselves.
    const lines = execFileSync('/bin/ls', ['-ldebn', path], {
      encoding: 'utf8', timeout: 1_000, maxBuffer: 64 * 1024,
      env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trimEnd().split('\n');
    const pattern = kind === 'directory'
      ? /^d[rwxstST-]{9}(?:@)?\s/
      : kind === 'file' ? /^-[rwxstST-]{9}(?:@)?\s/ : /^l[rwxstST-]{9}(?:@)?\s/;
    if (lines.length !== 1 || !pattern.test(lines[0])) return false;
    const after = readStat();
    return before.dev === after.dev && before.ino === after.ino
      && before.uid === after.uid && before.mode === after.mode && before.ctimeNs === after.ctimeNs;
  } catch {
    return false;
  }
}

/**
 * The Darwin writer proof is per effective UID, not a whole-machine claim.
 * Refuse another user's directory, writable sharing, and extended ACLs that
 * could grant access beyond the mode bits. Inspect metadata only; no chmod,
 * ACL rewrite or permission elevation. Unknown scope is never "private".
 */
export function isPrivateDarwinRuntimeDirectory(path: string): boolean {
  const uid = process.geteuid?.();
  if (process.platform !== 'darwin' || uid === undefined) return false;
  return hasPrivateDarwinMetadata(path, 'directory', uid, true);
}

/**
 * Apply the same per-eUID boundary to an executable object. A private parent
 * directory does not make another UID's file, a writable shared file, or an
 * ACL-bearing symlink destination visible to PROC_UID_ONLY. Check both the
 * directory entry (including a final symlink) and its canonical destination,
 * then verify that the destination did not change during the inspection.
 */
export function isPrivateDarwinRuntimeFile(path: string): boolean {
  const uid = process.geteuid?.();
  if (process.platform !== 'darwin' || uid === undefined) return false;
  try {
    const entry = lstatSync(path, { bigint: true });
    const entryKind = entry.isSymbolicLink() ? 'symlink' : 'file';
    if (!hasPrivateDarwinMetadata(path, entryKind, uid, false)) return false;
    const canonical = realpathSync(path);
    if (!hasPrivateDarwinMetadata(canonical, 'file', uid, true)) return false;
    return realpathSync(path) === canonical;
  } catch {
    return false;
  }
}
