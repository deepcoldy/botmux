/**
 * Crash-safe, zero-TOCTOU POSIX directory lease lock shared by session scratch
 * `.claim-lock` and cross-daemon `.runtime-sweep.lock`.
 *
 * Why a unique `lease-<token>` + atomic `rename(lease, reaping)` instead of
 * `rmSync(lock, { recursive: true })`:
 *
 *  A stale reclaimer that checks `isStale(lock)` and then calls `rmSync(lock)`
 *  has a classic TOCTOU race with a normal holder releasing `lock` and a fresh
 *  successor immediately creating a new `lock` at the same path — `rmSync` then
 *  wipes the successor's live lock and lets a third party enter the critical
 *  section concurrently.
 *
 *  Every acquisition places BOTH `owner` (exact owner string for diagnostics /
 *  compatibility) and a globally unique `lease-<safeToken>` inside `lock`.
 *  Both normal release and stale reclamation MUST win an atomic
 *  `renameSync(lease-<token>, reaping-<pid>-<rand>)` before touching `owner` or
 *  `rmdirSync(lock)`:
 *   - At most ONE caller (either the live holder OR one reclaimer) can ever win
 *     that `rename`; every loser receives `ENOENT` and aborts immediately
 *     without touching any successor's `owner` or `lock`.
 *   - While `reaping-*` sits inside `lock`, `lock` stays non-empty so no
 *     successor can `mkdir(lock)` until the winner finishes `unlink(owner)` →
 *     `unlink(reaping-*)` → non-recursive `rmdirSync(lock)`.
 *   - On Linux, every teardown read/rename/unlink additionally runs through an
 *     `O_DIRECTORY | O_NOFOLLOW` pinned `/proc/self/fd/<fd>` handle so even
 *     legacy/synthetic locks lacking `lease-*` cannot touch a successor inode.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const DIR_LEASE_OWNER_FILE = 'owner';
const LEASE_PREFIX = 'lease-';
const REAPING_PREFIX = 'reaping-';
const REAPING_NAME_RE = /^reaping-(\d+)-[0-9a-f]{16}$/;
const DEFAULT_REAP_STALE_MS = 30_000;

export interface DirLeaseStaleOptions {
  nowMs: number;
  staleMs: number;
  /** Parse a PID from `owner` content; undefined means non-PID / unparseable. */
  parsePid: (owner: string) => number | undefined;
  isPidAlive?: (pid: number) => boolean;
  /** When set, missing/unparseable `owner` is considered stale past this grace
   *  window (both past and future). When omitted, such locks wait for `staleMs`. */
  initGraceMs?: number;
  /** Reclaim locks whose mtime sits further than `staleMs` in the future
   *  (appropriate when live holders heartbeat mtime back to `now()`). */
  reclaimFutureMtime?: boolean;
  /** Stale window for an abandoned `reaping-*` file after a crashed reaper. */
  reapStaleMs?: number;
}

export interface DirLeaseReclaimOptions extends DirLeaseStaleOptions {
  /** Test seam invoked AFTER the final stale recheck succeeds and BEFORE any
   *  teardown syscall runs (to test normal release + successor acquire races). */
  onBeforeStaleTeardown?: () => void;
}

export interface AcquiredDirLease {
  readonly lockPath: string;
  readonly ownerValue: string;
  readonly inode: number | undefined;
  stillOwned(): boolean;
  heartbeat(nowMs: number): boolean;
  release(): void;
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function safeLeaseFileName(ownerValue: string): string {
  return `${LEASE_PREFIX}${ownerValue.replace(/[^A-Za-z0-9._-]/g, '_')}`;
}

function makeReapingName(): string {
  return `${REAPING_PREFIX}${process.pid}-${randomBytes(8).toString('hex')}`;
}

export function readDirLeaseOwner(lockDirBase: string): string | undefined {
  try { return readFileSync(join(lockDirBase, DIR_LEASE_OWNER_FILE), 'utf8').trim(); }
  catch { return undefined; }
}

interface PinnedLockDir {
  base: string;
  inode: number;
  mtimeMs: number;
  pinnedByFd: boolean;
  close(): void;
}

/** Open `lockPath` as a real non-symlink directory, pinning its inode via
 *  `/proc/self/fd/<fd>` where Linux procfs permits. Returns undefined if absent,
 *  a symlink, or not a directory. */
function openPinnedLockDir(lockPath: string): PinnedLockDir | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(lockPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isDirectory()) {
      closeSync(fd);
      return undefined;
    }
    const viaFd = `/proc/self/fd/${fd}`;
    let pinnedByFd = false;
    try {
      const viaStat = statSync(viaFd);
      pinnedByFd = viaStat.dev === st.dev && viaStat.ino === st.ino;
    } catch { /* non-Linux or no procfs */ }
    if (pinnedByFd) {
      let closed = false;
      const handle = fd;
      return {
        base: viaFd,
        inode: st.ino,
        mtimeMs: st.mtimeMs,
        pinnedByFd: true,
        close: () => {
          if (closed) return;
          closed = true;
          try { closeSync(handle); } catch { /* ignore */ }
        },
      };
    }
    closeSync(fd);
    fd = undefined;
    return {
      base: lockPath,
      inode: st.ino,
      mtimeMs: st.mtimeMs,
      pinnedByFd: false,
      close: () => {},
    };
  } catch {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    return undefined;
  }
}

function isReapingEntryStale(
  base: string,
  name: string,
  nowMs: number,
  reapStaleMs: number,
  isPidAlive: (pid: number) => boolean,
): boolean {
  let st;
  try { st = lstatSync(join(base, name)); } catch { return false; }
  const ageMs = nowMs - st.mtimeMs;
  if (ageMs > reapStaleMs || ageMs < -reapStaleMs) return true;
  const match = REAPING_NAME_RE.exec(name);
  if (!match) return ageMs > reapStaleMs;
  const pid = Number.parseInt(match[1]!, 10);
  return !isPidAlive(pid);
}

function checkStaleFromPinned(pinned: PinnedLockDir, opts: DirLeaseStaleOptions): boolean {
  const isPidAlive = opts.isPidAlive ?? defaultIsProcessAlive;
  const reapStaleMs = opts.reapStaleMs ?? DEFAULT_REAP_STALE_MS;
  let entries: string[];
  try { entries = readdirSync(pinned.base); } catch { return false; }

  const reapingEntries = entries.filter(name => name.startsWith(REAPING_PREFIX));
  if (reapingEntries.length > 0) {
    // Teardown is already in flight. Only reclaim if every reaping sentinel
    // belongs to a dead or timed-out reaper.
    return reapingEntries.every(name => isReapingEntryStale(pinned.base, name, opts.nowMs, reapStaleMs, isPidAlive));
  }

  const ageMs = opts.nowMs - pinned.mtimeMs;
  if (ageMs > opts.staleMs) return true;
  if (opts.reclaimFutureMtime && ageMs < -opts.staleMs) return true;

  let owner = readDirLeaseOwner(pinned.base);
  if (!owner) {
    // If the creator crashed between writing `lease-*` and `owner`, its owner
    // value is already recorded inside the `lease-*` file.
    const leaseFile = entries.find(name => name.startsWith(LEASE_PREFIX));
    if (leaseFile) {
      try { owner = readFileSync(join(pinned.base, leaseFile), 'utf8').trim() || undefined; } catch { /* ignore */ }
    }
  }
  if (!owner) {
    if (opts.initGraceMs !== undefined) {
      return ageMs > opts.initGraceMs || ageMs < -opts.initGraceMs;
    }
    return false;
  }
  const pid = opts.parsePid(owner);
  if (pid === undefined) {
    if (opts.initGraceMs !== undefined) {
      return ageMs > opts.initGraceMs || ageMs < -opts.initGraceMs;
    }
    return false;
  }
  return !isPidAlive(pid);
}

export function isDirLeaseLockStale(lockPath: string, opts: DirLeaseStaleOptions): boolean {
  const pinned = openPinnedLockDir(lockPath);
  if (!pinned) return false;
  try { return checkStaleFromPinned(pinned, opts); }
  finally { pinned.close(); }
}

/** Attempt a single non-blocking acquisition of `lockPath`. Returns `undefined`
 *  on contention (`EEXIST` or transient `ENOENT` on the race window); rethrows
 *  other filesystem errors (such as missing parent directory `ENOENT` on `mkdir`). */
export function tryAcquireDirLeaseLockOnce(
  lockPath: string,
  ownerValue: string,
  initialMtimeMs?: number,
): AcquiredDirLease | undefined {
  try {
    mkdirSync(lockPath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw error;
  }

  const leaseName = safeLeaseFileName(ownerValue);
  const leasePath = join(lockPath, leaseName);
  const ownerPath = join(lockPath, DIR_LEASE_OWNER_FILE);
  try {
    writeFileSync(leasePath, ownerValue, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    try { rmdirSync(lockPath); } catch { /* non-empty or already replaced */ }
    if (code === 'EEXIST' || code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    writeFileSync(ownerPath, ownerValue, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    try { unlinkSync(leasePath); } catch { /* already gone */ }
    try { rmdirSync(lockPath); } catch { /* non-empty or already replaced */ }
    if (code === 'EEXIST' || code === 'ENOENT') return undefined;
    throw error;
  }

  if (initialMtimeMs !== undefined) {
    const t = new Date(initialMtimeMs);
    try { utimesSync(lockPath, t, t); } catch { /* best-effort */ }
  }

  let inode: number | undefined;
  try {
    const st = lstatSync(lockPath);
    if (st.isDirectory() && !st.isSymbolicLink()) inode = st.ino;
  } catch { /* vanished */ }

  const stillOwned = (): boolean => {
    try {
      const st = lstatSync(lockPath);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
      if (inode !== undefined && st.ino !== inode) return false;
    } catch { return false; }
    return existsSync(leasePath) && readDirLeaseOwner(lockPath) === ownerValue;
  };

  return {
    lockPath,
    ownerValue,
    inode,
    stillOwned,
    heartbeat: (nowMs: number): boolean => {
      if (!stillOwned()) return false;
      const t = new Date(nowMs);
      try { utimesSync(lockPath, t, t); } catch { /* best-effort */ }
      return true;
    },
    release: (): void => {
      const pinned = openPinnedLockDir(lockPath);
      if (!pinned) return;
      let won = false;
      const myReaping = makeReapingName();
      try {
        if (inode !== undefined && pinned.inode !== inode) return;
        // Single-winner gate: only the caller whose rename of our unique
        // `lease-<token>` succeeds may unlink `owner` and `rmdir(lockPath)`.
        try {
          renameSync(join(pinned.base, leaseName), join(pinned.base, myReaping));
          won = true;
        } catch {
          return;
        }
        if (readDirLeaseOwner(pinned.base) === ownerValue) {
          try { unlinkSync(join(pinned.base, DIR_LEASE_OWNER_FILE)); } catch { /* already gone */ }
        }
        try { unlinkSync(join(pinned.base, myReaping)); } catch { /* already gone */ }
      } finally {
        pinned.close();
      }
      if (won) {
        try { rmdirSync(lockPath); } catch { /* non-empty or already removed */ }
      }
    },
  };
}

/**
 * Reclaim a stale directory lease lock without any TOCTOU window that could
 * delete a normal successor's fresh lock.
 *
 * Returns `true` only when the stale lock directory was actually removed.
 */
export function tryReclaimStaleDirLeaseLock(lockPath: string, opts: DirLeaseReclaimOptions): boolean {
  const pinned = openPinnedLockDir(lockPath);
  if (!pinned) return false;
  let shouldRmdir = false;
  try {
    if (!checkStaleFromPinned(pinned, opts)) return false;
    const entries = (() => {
      try { return readdirSync(pinned.base); } catch { return undefined; }
    })();
    if (!entries) return false;
    const staleOwner = readDirLeaseOwner(pinned.base);

    // Deterministic interleaving seam for tests (runs after stale recheck,
    // immediately before any teardown syscall).
    opts.onBeforeStaleTeardown?.();

    const myReaping = makeReapingName();
    const reapingEntries = entries.filter(name => name.startsWith(REAPING_PREFIX));
    if (reapingEntries.length > 0) {
      // Take over an abandoned reaping sentinel atomically.
      const target = reapingEntries[0]!;
      try {
        renameSync(join(pinned.base, target), join(pinned.base, myReaping));
      } catch {
        return false;
      }
      for (const name of readdirSync(pinned.base)) {
        if (name === myReaping) continue;
        try { unlinkSync(join(pinned.base, name)); } catch { /* best-effort */ }
      }
      try { unlinkSync(join(pinned.base, myReaping)); } catch { /* already gone */ }
      shouldRmdir = true;
    } else {
      const leaseEntries = entries.filter(name => name.startsWith(LEASE_PREFIX));
      if (leaseEntries.length > 0) {
        // Real lease lock: atomically claim teardown of this unique lease file.
        // If the old holder released it and a successor created a fresh lock
        // before this line, `renameSync` fails with ENOENT and aborts without
        // touching the successor's `owner` or `lockPath`.
        const target = (staleOwner ? leaseEntries.find(name => name === safeLeaseFileName(staleOwner)) : undefined)
          ?? leaseEntries[0]!;
        try {
          renameSync(join(pinned.base, target), join(pinned.base, myReaping));
        } catch {
          return false;
        }
        if (staleOwner === undefined || readDirLeaseOwner(pinned.base) === staleOwner) {
          try { unlinkSync(join(pinned.base, DIR_LEASE_OWNER_FILE)); } catch { /* already gone */ }
        }
        try { unlinkSync(join(pinned.base, myReaping)); } catch { /* already gone */ }
        shouldRmdir = true;
      } else if (pinned.pinnedByFd) {
        // Legacy/synthetic lock directory (no `lease-*` file) on Linux: every
        // unlink targets ONLY the fd-pinned stale inode, never a successor.
        if (staleOwner !== undefined && readDirLeaseOwner(pinned.base) !== staleOwner) return false;
        for (const name of entries) {
          try { unlinkSync(join(pinned.base, name)); } catch { /* best-effort */ }
        }
        shouldRmdir = true;
      } else {
        // Legacy/synthetic lock directory off Linux (no `/proc/self/fd`): never
        // touch a directory that now holds a real `lease-*` or `reaping-*`.
        let currentEntries: string[];
        try { currentEntries = readdirSync(lockPath); } catch { return false; }
        if (currentEntries.some(name => name.startsWith(LEASE_PREFIX) || name.startsWith(REAPING_PREFIX))) {
          return false;
        }
        if (staleOwner !== undefined) {
          if (readDirLeaseOwner(lockPath) !== staleOwner) return false;
          try {
            renameSync(join(lockPath, DIR_LEASE_OWNER_FILE), join(lockPath, myReaping));
          } catch {
            return false;
          }
          try { unlinkSync(join(lockPath, myReaping)); } catch { /* already gone */ }
        }
        shouldRmdir = true;
      }
    }
  } finally {
    pinned.close();
  }

  if (!shouldRmdir) return false;
  try {
    rmdirSync(lockPath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
