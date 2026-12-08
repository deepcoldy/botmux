import { readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const MAX_TREE_PROCESSES = 256;
const DELETED_SUFFIX = ' (deleted)';

/** Compare kernel device/inode identities. `dev`/`ino` are 64-bit values and
 *  the default Number-backed stats round identities above
 *  Number.MAX_SAFE_INTEGER onto the same number; the live-binary proof must
 *  therefore use bigint stats and compare them exactly. */
export function sameFileIdentity(
  live: { dev: bigint; ino: bigint },
  disk: { dev: bigint; ino: bigint },
): boolean {
  return live.dev === disk.dev && live.ino === disk.ino;
}

function childPids(pid: number, procRoot: string): number[] {
  const children: number[] = [];
  let tasks: string[];
  try {
    tasks = readdirSync(join(procRoot, String(pid), 'task'));
  } catch {
    return children;
  }
  for (const task of tasks) {
    let text: string;
    try {
      text = readFileSync(join(procRoot, String(pid), 'task', task, 'children'), 'utf8');
    } catch {
      continue; // task exited
    }
    for (const token of text.trim().split(/\s+/)) {
      const child = Number(token);
      if (Number.isSafeInteger(child) && child > 0 && !children.includes(child)) children.push(child);
    }
  }
  return children;
}

/**
 * Whether the Antigravity process running in a surviving pane is the binary
 * currently installed at `binPath` — positive evidence only.
 *
 * A reattached pane may predate the persisted launch-version record, so the
 * on-disk `agy --version` is only known to describe the live process when the
 * live executable IS that file. Linux procfs answers this exactly:
 * `/proc/<pid>/exe` stats the inode the process was exec'd from, even after the
 * path was replaced (the link then reads `… (deleted)`). The pane process tree
 * is walked from `pid`; every process whose executable carries the binary's
 * name must be that same inode, and at least one must exist. A replaced or
 * deleted binary, an unreadable process, a non-Linux host (no procfs) or an
 * empty tree all answer false, keeping the caller on its conservative path.
 */
export function antigravityLiveBinaryIsOnDisk(pid: number | undefined, binPath: string, procRoot = '/proc'): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0 || !binPath) return false;
  if (process.platform !== 'linux' && procRoot === '/proc') return false;
  let binary: { dev: bigint; ino: bigint; name: string };
  try {
    const stats = statSync(binPath, { bigint: true });
    if (!stats.isFile()) return false;
    binary = { dev: stats.dev, ino: stats.ino, name: basename(realpathSync(binPath)) };
  } catch {
    return false;
  }
  const queue = [pid];
  const seen = new Set<number>();
  let matched = false;
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (seen.size > MAX_TREE_PROCESSES) return false;
    const exe = join(procRoot, String(current), 'exe');
    let link: string;
    try {
      link = readlinkSync(exe);
    } catch (error) {
      // An exited process is gone; any other failure hides what it runs.
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
      continue;
    }
    const linkName = basename(link.endsWith(DELETED_SUFFIX) ? link.slice(0, -DELETED_SUFFIX.length) : link);
    if (linkName === binary.name) {
      try {
        const live = statSync(exe, { bigint: true });
        if (!sameFileIdentity(live, binary)) return false;
      } catch {
        return false;
      }
      matched = true;
    }
    queue.push(...childPids(current, procRoot));
  }
  return matched;
}
