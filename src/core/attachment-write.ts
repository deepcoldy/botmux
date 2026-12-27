/**
 * Publishing downloaded bytes with containment, inode and exclusive-create
 * checks. Normal host downloads now land in `host-attachments`, which the CLI
 * can only read, eliminating the writable-bucket guard/open race by construction.
 * These checks remain necessary for the legacy shared bucket and relay/custom
 * roots: a path checked once can still be swapped before it is written there.
 * Containment is checked before mkdir, the validated directory's identity is
 * remembered, bytes go to a fresh exclusive staging file, and publication uses
 * rename/link only into that same directory (identity and containment re-checked).
 *
 * Shared by the Feishu resource download (im/lark/client.ts) and the WeCom
 * gateway's inbound media (im/wecom/gateway/media.ts).
 */
import { closeSync, constants as fsConstants, existsSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

/** The directory a download was validated against: same inode at rename time,
 *  and (when confined) still resolving under the attachment root. */
export interface DownloadDirGuard { dev: number; ino: number; root?: string }

export function assertWithinRoot(real: string, root: string, shown: string): void {
  if (real !== root && !real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) {
    throw new Error(`Refusing to download outside ${root}: ${shown}`);
  }
}

/** Prepare a host-private root below an already established data directory.
 * Every component BELOW the canonical anchor must be a real directory. Unlike
 * `realpathSync(root)` alone, this rejects a pre-planted symlink at the root or
 * any of its ancestors instead of accepting the symlink target as authority. */
export function prepareRealAttachmentRoot(rootInput: string, anchorInput: string): string {
  if (!isAbsolute(rootInput) || resolve(rootInput) !== rootInput
    || !isAbsolute(anchorInput) || resolve(anchorInput) !== anchorInput) {
    throw new Error('Attachment root and anchor must be absolute normalized paths');
  }
  const rel = relative(anchorInput, rootInput);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing attachment root outside its trusted anchor: ${rootInput}`);
  }
  const anchor = realpathSync(anchorInput);
  let current = anchor;
  for (const segment of rel.split(sep)) {
    if (!segment || segment === '.' || segment === '..') throw new Error('Attachment root contains an unsafe path segment');
    current = join(current, segment);
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (mkdirError) {
        // Another worker/process can create the same component between the
        // lstat and mkdir; re-validate the winner below instead of failing the
        // whole download.
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      }
      info = lstatSync(current);
    }
    if (info.isSymbolicLink() || !info.isDirectory() || realpathSync(current) !== current) {
      throw new Error(`Refusing symlinked or non-directory attachment root component: ${current}`);
    }
  }
  return current;
}

/** Containment of the deepest EXISTING ancestor of `dir`, so mkdir -p cannot be
 *  steered through a planted symlink higher up (attachments/<appId>). */
export function assertExistingAncestorWithinRoot(dir: string, root: string): void {
  let probe = dir;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  assertWithinRoot(realpathSync(probe), root, dir);
}

/** Re-check the validated directory right before publishing a file into it. */
export function assertDownloadDirUnchanged(dir: string, guard: DownloadDirGuard | undefined): void {
  if (!guard) return;
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== guard.dev || st.ino !== guard.ino) {
    throw new Error(`Download directory changed while writing: ${dir}`);
  }
  if (guard.root) assertWithinRoot(realpathSync(dir), guard.root, dir);
}

/** Write to a fresh sibling descriptor, then rename it over `savePath`: a
 *  symlink already sitting at `savePath` is replaced, never written through.
 *  The descriptor is opened synchronously immediately after the directory
 *  check. If the directory is replaced afterwards, the staging pathname cannot
 *  name an external file created by an attacker, and the final rename fails
 *  closed instead of publishing bytes outside the validated directory. */
export async function writeViaRename(
  savePath: string,
  write: (fd: number) => Promise<void>,
  guard?: DownloadDirGuard,
  options?: {
    /** Publish only if nothing is at `savePath` yet (a hard link, then the
     *  staging name is dropped): two items that resolve to the same entry —
     *  e.g. `a.txt` and `A.txt` on a case-insensitive file system — fail
     *  instead of one silently replacing the other. */
    exclusive?: boolean;
  },
): Promise<void> {
  const dir = dirname(savePath);
  const before = lstatSync(dir);
  if (before.isSymbolicLink() || !before.isDirectory()) throw new Error(`Refusing to download into a non-directory: ${dir}`);
  // Same directory the caller validated before the network wait (a later lstat
  // alone would accept a swapped-in external directory as a fresh baseline).
  const expected: DownloadDirGuard = guard ?? { dev: before.dev, ino: before.ino };
  assertDownloadDirUnchanged(dir, expected);
  // Staging name independent of the destination name: a valid 250-char file
  // name plus a suffix would exceed NAME_MAX. Open NOW, before any await.
  const tmp = join(dir, `.botmux-dl-${process.pid}-${randomBytes(4).toString('hex')}.part`);
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  let renamed = false;
  try {
    // `write` owns no descriptor lifecycle: it must never close `fd`, so this
    // function is its single closer. A WriteStream/pipeline would close the fd
    // on error even with autoClose:false, leaving the finally to close a number
    // another open() may have recycled in between.
    await write(fd);
    // Rename only into that same directory. If an attacker swaps it after this
    // check, `tmp` no longer resolves to the descriptor's original directory,
    // so there is no external staging file for the rename to publish.
    assertDownloadDirUnchanged(dir, expected);
    if (options?.exclusive) {
      linkSync(tmp, savePath);
      renamed = true;
      // Published; the staging name is only a second link to the same bytes.
      try { assertDownloadDirUnchanged(dir, expected); unlinkSync(tmp); } catch { /* */ }
    } else {
      renameSync(tmp, savePath);
      renamed = true;
    }
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
    if (!renamed) {
      // Never unlink through a replacement directory.
      try { assertDownloadDirUnchanged(dir, expected); unlinkSync(tmp); } catch { /* */ }
    }
  }
}
