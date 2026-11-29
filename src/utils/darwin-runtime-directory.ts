import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

/**
 * The Darwin writer proof is per effective UID, not a whole-machine claim.
 * Refuse another user's directory, writable sharing, and extended ACLs that
 * could grant access beyond the mode bits. Inspect metadata only; no chmod,
 * ACL rewrite or permission elevation. Unknown scope is never "private".
 */
export function isPrivateDarwinRuntimeDirectory(path: string): boolean {
  const uid = process.geteuid?.();
  if (process.platform !== 'darwin' || uid === undefined) return false;
  try {
    const before = statSync(path, { bigint: true });
    if (!before.isDirectory() || before.uid !== BigInt(uid) || (before.mode & 0o022n) !== 0n) return false;
    // -d avoids listing contents, -e prints any ACL, -b escapes path newlines,
    // -n avoids name service lookup. An ACL (including inherited/deny entries)
    // is deliberately unsupported rather than guessed from text permissions.
    const lines = execFileSync('/bin/ls', ['-ldebn', path], {
      encoding: 'utf8', timeout: 1_000, maxBuffer: 64 * 1024,
      env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trimEnd().split('\n');
    if (lines.length !== 1 || !/^d[rwxstST-]{9}(?:@)?\s/.test(lines[0])) return false;
    const after = statSync(path, { bigint: true });
    return before.dev === after.dev && before.ino === after.ino
      && before.uid === after.uid && before.mode === after.mode && before.ctimeNs === after.ctimeNs;
  } catch {
    return false;
  }
}
