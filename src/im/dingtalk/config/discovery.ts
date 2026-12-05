import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Resolve existing parents even before setup has created the private tree.
 * This normalizes host aliases, not authorization; the private subtree is
 * checked separately, without following any of its symlinks. */
function existingRealpath(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    // A dangling symlink is not a missing directory to create through.
    try { lstatSync(path); } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return join(existingRealpath(dirname(path)), basename(path));
      throw statError;
    }
    throw new Error('dingtalk_unsafe_directory');
  }
}
/** Do not dereference the leaf. The root/config itself may not be a symlink. */
export function canonicalDingtalkPath(path: string): string {
  const absolute = resolve(path);
  return join(existingRealpath(dirname(absolute)), basename(absolute));
}

/** No dotenv or application-config import: usable before any runtime is loaded. */
export function dingtalkRoot(env: NodeJS.ProcessEnv = process.env): string {
  return canonicalDingtalkPath(env.BOTMUX_DINGTALK_ROOT ?? join(env.HOME ?? homedir(), '.botmux', 'dingtalk'));
}

export function dingtalkConfigId(file: string): string {
  return createHash('sha256').update(canonicalDingtalkPath(file)).digest('hex');
}

export function dingtalkConfigPath(clientId: string, root = dingtalkRoot()): string {
  if (typeof clientId !== 'string' || !clientId.length) throw new Error('dingtalk_invalid_client_id');
  const folder = createHash('sha256').update(clientId).digest('hex');
  return join(canonicalDingtalkPath(root), 'connections', folder, 'config.json');
}

function owned(stat: Stats): boolean {
  return !process.getuid || stat.uid === process.getuid();
}

/** Strict POSIX durability; Windows has no directory fsync through node:fs. */
export function syncDingtalkDirectory(directory: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(directory, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Newly created host parents need durable directory entries too. Existing
 * parents are neither re-permissioned nor subjected to private-root policy. */
function createMissingParents(directory: string): void {
  try { lstatSync(directory); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const parent = dirname(directory);
  if (parent === directory) throw new Error('dingtalk_unsafe_directory');
  createMissingParents(parent);
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  syncDingtalkDirectory(parent);
}

/**
 * Host mount/HOME ancestors are an operator-controlled trust boundary, not
 * BotMux private storage. Enforce owner/0700/no-symlink on the explicit root
 * and EVERY directory inside it, never chmod/repair an existing unsafe tree.
 * Standalone file-store users default to their immediate private parent.
 */
function privateDirectory(directory: string, create: boolean, boundary = directory): boolean {
  const absolute = resolve(directory);
  const root = canonicalDingtalkPath(boundary);
  if (dirname(root) === root) throw new Error('dingtalk_unsafe_directory');
  // Locate the boundary before normalizing anything beneath it. Comparing
  // only realpath(directory) would hide a symlink inside the private tree.
  let anchor = absolute;
  while (canonicalDingtalkPath(anchor) !== root) {
    const parent = dirname(anchor);
    if (parent === anchor) throw new Error('dingtalk_unsafe_directory');
    anchor = parent;
  }
  const suffix = relative(anchor, absolute);
  if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)) throw new Error('dingtalk_unsafe_directory');
  const parts = suffix ? suffix.split(sep) : [];
  let current = root;
  for (let index = 0; index <= parts.length; index++) {
    if (index > 0) current = join(current, parts[index - 1]!);
    let stat: Stats;
    try { stat = lstatSync(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('dingtalk_unsafe_directory');
      if (!create) return false;
      if (index === 0) createMissingParents(dirname(current));
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('dingtalk_unsafe_directory');
      }
      stat = lstatSync(current);
      syncDingtalkDirectory(dirname(current));
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat) || (stat.mode & 0o777) !== 0o700) {
      throw new Error('dingtalk_unsafe_directory');
    }
  }
  return true;
}

/** Shared only by DingTalk's filesystem leaves. Missing differs from unsafe. */
export function dingtalkPrivateDirectoryExists(directory: string, root = directory): boolean {
  return privateDirectory(directory, false, root);
}

export function ensureDingtalkPrivateDirectory(directory: string, root = directory): void {
  privateDirectory(directory, true, root);
}

/** Bounded, descriptor-only read. No symlink, device, hard-link or public leaf. */
export function readDingtalkPrivateText(file: string, root = dirname(resolve(file))): string | undefined {
  if (!dingtalkPrivateDirectoryExists(dirname(resolve(file)), root)) return undefined;
  // lstat distinguishes a dangling symlink from a truly absent leaf. O_NOFOLLOW
  // below also protects the open if the path changes after this observation.
  try { if (!lstatSync(file).isFile()) throw new Error('dingtalk_file_unreadable'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('dingtalk_file_unreadable');
  }
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('dingtalk_file_unreadable');
  }
  try {
    const stat = fstatSync(fd);
    const limit = 1024 * 1024;
    if (!stat.isFile() || !owned(stat) || stat.nlink !== 1
      || (stat.mode & 0o777) !== 0o600 || stat.size > limit) throw new Error();
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) throw new Error();
    const bytes = buffer.subarray(0, length);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) throw new Error();
    return text;
  } catch { throw new Error('dingtalk_file_unreadable'); }
  finally { closeSync(fd); }
}
