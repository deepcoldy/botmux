import * as fs from 'node:fs';
import type { Stats } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readBoundedFileSync } from '../utils/bounded-file.js';

// Darwin's O_NOFOLLOW covers only the leaf; O_NOFOLLOW_ANY atomically rejects
// symlinks in every component. Do not combine the two flags (Darwin returns
// EINVAL). Kept in sync with src/services/qoder-usage.ts.
const O_NOFOLLOW_ANY_DARWIN = 0x20000000;

/** Lazily read POSIX open flags from `node:fs` so partial `vi.mock('node:fs')`
 *  test setups that omit `constants` never crash at module evaluation time. */
function openFlags(): { rdonly: number; nofollow: number; nonblock: number; directory: number } {
  const c = fs.constants;
  return {
    rdonly: c?.O_RDONLY ?? 0,
    nofollow: c?.O_NOFOLLOW ?? 0,
    nonblock: c?.O_NONBLOCK ?? 0,
    directory: c?.O_DIRECTORY ?? 0,
  };
}

/** Lexically prove that `candidate` is strictly below `root` and return every
 *  path component below `root`. Returns `null` on traversal or outside paths. */
export function pathComponentsUnderRoot(root: string, candidate: string): string[] | null {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const suffix = relative(resolvedRoot, resolvedCandidate);
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) return null;
  const parts = suffix.split(sep).filter(Boolean);
  return parts.length > 0 ? parts : null;
}

/** Validate via `lstatSync` that `root` is a real directory and every component
 *  below `root` up to `candidate` is a real directory, with the leaf matching
 *  `expect` ('file' or 'directory'). Returns the leaf `Stats` or `null`. */
export function lstatNoFollowUnderRoot(
  root: string,
  candidate: string,
  expect: 'file' | 'directory' = 'file',
): Stats | null {
  const components = pathComponentsUnderRoot(root, candidate);
  if (!components) return null;
  const resolvedRoot = resolve(root);
  try {
    if (!fs.lstatSync(resolvedRoot).isDirectory()) return null;
  } catch {
    return null;
  }
  let current = resolvedRoot;
  for (let i = 0; i < components.length; i++) {
    current = join(current, components[i]!);
    let st: Stats;
    try {
      st = fs.lstatSync(current);
    } catch {
      return null;
    }
    if (i === components.length - 1) {
      return (expect === 'file' ? st.isFile() : st.isDirectory()) ? st : null;
    }
    if (!st.isDirectory()) return null;
  }
  return null;
}

/** Stat a regular file without following symlinks. When `writableTreeRoot` is
 *  provided, every component below that trusted root must also be a real
 *  directory (no symlinked ancestors or path escapes). */
export function statSafeRegularFile(filePath: string, writableTreeRoot?: string): Stats | null {
  if (writableTreeRoot) {
    return lstatNoFollowUnderRoot(writableTreeRoot, filePath, 'file');
  }
  try {
    const st = fs.lstatSync(filePath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/** Open a regular file under an agent-writable tree root (`BOT_HOME` / scratch)
 *  without following any symlink below `writableTreeRoot` and without blocking
 *  on a FIFO. Linux pins every intermediate directory descriptor and opens via
 *  `/proc/self/fd`; Darwin uses `O_NOFOLLOW_ANY` after canonicalizing only the
 *  host-trusted root; other platforms fall back to `O_NOFOLLOW | O_NONBLOCK`
 *  plus full `lstatSync` chain + inode verification. */
function openUnderWritableRoot(filePath: string, writableTreeRoot: string): number {
  const components = pathComponentsUnderRoot(writableTreeRoot, filePath);
  const resolvedRoot = resolve(writableTreeRoot);
  if (!components) {
    throw new Error(`refusing to open ${filePath}: not strictly under ${writableTreeRoot}`);
  }
  let rootSt: Stats;
  try {
    rootSt = fs.lstatSync(resolvedRoot);
  } catch {
    throw new Error(`refusing to open ${filePath}: writableTreeRoot unavailable`);
  }
  if (!rootSt.isDirectory()) {
    throw new Error(`refusing to open ${filePath}: writableTreeRoot is not a real directory`);
  }

  const flags = openFlags();

  if (process.platform === 'linux') {
    let dirFd = fs.openSync(resolvedRoot, flags.rdonly | flags.directory | flags.nofollow);
    try {
      for (let i = 0; i < components.length - 1; i++) {
        const nextFd = fs.openSync(
          `/proc/self/fd/${dirFd}/${components[i]}`,
          flags.rdonly | flags.directory | flags.nofollow,
        );
        try { fs.closeSync(dirFd); } catch { /* best effort */ }
        dirFd = nextFd;
      }
      return fs.openSync(
        `/proc/self/fd/${dirFd}/${components[components.length - 1]}`,
        flags.rdonly | flags.nofollow | flags.nonblock,
      );
    } finally {
      try { fs.closeSync(dirFd); } catch { /* best effort */ }
    }
  }

  if (process.platform === 'darwin') {
    const canonicalRoot = fs.realpathSync(resolvedRoot);
    return fs.openSync(
      join(canonicalRoot, ...components),
      flags.rdonly | flags.nonblock | O_NOFOLLOW_ANY_DARWIN,
    );
  }

  const fd = fs.openSync(filePath, flags.rdonly | flags.nofollow | flags.nonblock);
  try {
    const leafSt = lstatNoFollowUnderRoot(resolvedRoot, filePath, 'file');
    const openedSt = fs.fstatSync(fd);
    if (!leafSt || !openedSt.isFile() || leafSt.dev !== openedSt.dev || leafSt.ino !== openedSt.ino) {
      throw new Error(`refusing to open ${filePath}: symlink or inode mismatch under ${writableTreeRoot}`);
    }
    return fd;
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* best effort */ }
    throw err;
  }
}

/** Open a regular transcript/metadata file with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`
 *  (and full pinned ancestor verification when `writableTreeRoot` is provided),
 *  then verify `fstatSync(fd).isFile()` on the opened descriptor. Never hangs on
 *  FIFOs and never follows symlinks. Caller owns closing the returned `fd`. */
export function openSafeRegularFileFd(
  filePath: string,
  writableTreeRoot?: string,
): { fd: number; stat: Stats } {
  const flags = openFlags();
  const fd = writableTreeRoot
    ? openUnderWritableRoot(filePath, writableTreeRoot)
    : fs.openSync(filePath, flags.rdonly | flags.nofollow | flags.nonblock);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`refusing to read non-regular file: ${filePath}`);
    }
    return { fd, stat };
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* best effort */ }
    throw err;
  }
}

/** Open and read a regular file up to `maxBytes` using a single non-blocking,
 *  symlink-safe descriptor. Returns `undefined` when the regular file exceeds
 *  `maxBytes` or grows during the read; throws on symlinks, FIFOs, escapes, or
 *  missing/unreadable files. */
export function readSafeBoundedFileSync(
  filePath: string,
  maxBytes: number,
  writableTreeRoot?: string,
): { content: Buffer; stat: Stats } | undefined {
  const { fd, stat } = openSafeRegularFileFd(filePath, writableTreeRoot);
  try {
    const content = readBoundedFileSync(fd, maxBytes);
    return content ? { content, stat } : undefined;
  } finally {
    try { fs.closeSync(fd); } catch { /* best effort */ }
  }
}
