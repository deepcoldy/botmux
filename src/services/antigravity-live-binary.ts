import { readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const MAX_TREE_PROCESSES = 256;
const DELETED_SUFFIX = ' (deleted)';

/**
 * Bounded retry budget for the live-binary proof. A reattached pane's agy is
 * long-lived, so the common case proves on the first scan. The retry exists for
 * the windows where a single procfs snapshot is inconclusive under heavy host
 * load: the root exe link is momentarily unreadable (ENOENT/EAGAIN) while the
 * process is in execve or being scheduled, or a read/stat fails transiently.
 * The budget is intentionally short: it only absorbs snapshot jitter, never
 * waits for a genuinely absent/different binary (those answer false at once).
 */
export const LIVE_BINARY_PROOF_TIMEOUT_MS = 500;
export const LIVE_BINARY_PROOF_INTERVAL_MS = 10;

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
 * Outcome of ONE procfs scan.
 *
 * `match` is positive proof: at least one process in the tree carries the
 * binary's name AND its exe inode is exactly the on-disk file's identity, with
 * no contradicting same-named process.
 *
 * `retryable: false` is a definitive negative that no later scan can turn into
 * a match without the binary/process changing (invalid arguments, a missing
 * binary, a same-named exe with a different inode — replaced/deleted — a
 * stable permission refusal, or an oversized tree).
 *
 * `retryable: true` means the scan was merely INCONCLUSIVE: the tree did not yet
 * present a positive proof and/or a procfs read failed with a transient code
 * (the process is still in execve, or the host is too loaded for the snapshot
 * to settle). A bounded re-scan may resolve it. Callers must treat the
 * exhausted retry as `false` (fail closed).
 */
export type LiveBinaryScan =
  | { matched: true }
  | { matched: false; retryable: boolean };

export function isStablePermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

/**
 * Resource/IO errnos that can be transient under a heavily oversubscribed host
 * (the #4915 load class) and are worth a bounded re-scan. A missing binary
 * (ENOENT), a permission refusal or a malformed path are stable negatives and
 * must not be retried for the whole budget.
 */
const TRANSIENT_FS_CODES = new Set([
  'EAGAIN',
  'EWOULDBLOCK',
  'EINTR',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'EIO',
]);

export function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && TRANSIENT_FS_CODES.has(code);
}

/**
 * Injectable filesystem hooks for the OUTER binary identity resolution only
 * (the `stat`/`realpath` of `binPath`). The procfs tree walk keeps using the
 * real fs calls. Tests use this to synthesize a transient errno (e.g. EMFILE)
 * that no path manipulation can produce deterministically.
 */
export interface LiveBinaryFsHooks {
  statBinary?: (path: string, options: { bigint: true }) => {
    isFile(): boolean;
    dev: bigint;
    ino: bigint;
  };
  realpathBinary?: (path: string) => string;
}

export function scanAntigravityLiveBinary(
  pid: number | undefined,
  binPath: string,
  procRoot = '/proc',
  fsHooks: LiveBinaryFsHooks = {},
): LiveBinaryScan {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0 || !binPath) {
    return { matched: false, retryable: false };
  }
  if (process.platform !== 'linux' && procRoot === '/proc') {
    return { matched: false, retryable: false };
  }
  const statBinary = fsHooks.statBinary ?? ((path: string, options: { bigint: true }) => statSync(path, options));
  const realpathBinary = fsHooks.realpathBinary ?? ((path: string) => realpathSync(path));
  let binary: { dev: bigint; ino: bigint; name: string };
  try {
    const stats = statBinary(binPath, { bigint: true });
    if (!stats.isFile()) return { matched: false, retryable: false };
    binary = { dev: stats.dev, ino: stats.ino, name: basename(realpathBinary(binPath)) };
  } catch (error) {
    // A transient resource/IO failure (EMFILE/ENOMEM/EIO under load) deserves
    // the same bounded re-scan as a procfs hiccup; a missing/permission binary
    // is a stable negative.
    return { matched: false, retryable: isTransientFsError(error) };
  }
  const queue = [pid];
  const seen = new Set<number>();
  let matched = false;
  // Conditions the one-shot implementation treated as an immediate false even
  // though a later re-scan could succeed: a non-ENOENT readlink failure or a
  // stat failure on a same-named exe. The one-shot boolean must stay false in
  // that case (unchanged semantics); the retrying caller may try again.
  let oneShotReject = false;
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (seen.size > MAX_TREE_PROCESSES) return { matched: false, retryable: false };
    const exe = join(procRoot, String(current), 'exe');
    let link: string;
    try {
      link = readlinkSync(exe);
    } catch (error) {
      // An exited process is gone; ENOENT is also the momentary state while the
      // kernel swaps mm->exe_file during execve. A permission refusal is stable.
      if (isStablePermissionError(error)) return { matched: false, retryable: false };
      // The historical one-shot returned false on any non-ENOENT readlink error.
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') oneShotReject = true;
      continue;
    }
    const linkName = basename(link.endsWith(DELETED_SUFFIX) ? link.slice(0, -DELETED_SUFFIX.length) : link);
    if (linkName === binary.name) {
      try {
        const live = statSync(exe, { bigint: true });
        if (!sameFileIdentity(live, binary)) {
          // Same name, different inode: the running executable is a replaced or
          // otherwise distinct file. This is a definitive security negative.
          return { matched: false, retryable: false };
        }
      } catch (error) {
        // A same-named link we cannot stat may be a transient exec/procfs read
        // failure or a dangling deleted link; the one-shot caller maps it to
        // false. The retrying caller gives it a bounded second chance.
        if (isStablePermissionError(error)) return { matched: false, retryable: false };
        oneShotReject = true;
        continue;
      }
      matched = true;
    }
    queue.push(...childPids(current, procRoot));
  }
  // Preserve the exact one-shot answer: a hard read/stat failure anywhere in the
  // tree vetoes an otherwise positive match, as the original single-pass did.
  if (matched && !oneShotReject) return { matched: true };
  // No positive proof. Even a clean tree that merely lacks a process named like
  // the binary is retriable for a short window: for a freshly forked process the
  // root exe still points at the parent until execve completes.
  return { matched: false, retryable: true };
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
 *
 * This is the ONE-SHOT snapshot: it never waits. Callers that write into a
 * freshly spawned pane and can tolerate a short readiness window should use
 * {@link antigravityLiveBinaryIsOnDiskReady}.
 */
export function antigravityLiveBinaryIsOnDisk(pid: number | undefined, binPath: string, procRoot = '/proc'): boolean {
  return scanAntigravityLiveBinary(pid, binPath, procRoot).matched;
}

export interface LiveBinaryReadyOptions {
  procRoot?: string;
  /** Wall-clock ceiling for re-scanning inconclusive snapshots. */
  timeoutMs?: number;
  /** Delay between scans. */
  intervalMs?: number;
  /** Injectable clock (deterministic tests). Defaults to Date.now. */
  now?: () => number;
  /** Injectable wait (deterministic tests). Defaults to a real setTimeout. */
  sleep?: (ms: number) => Promise<void> | void;
  /** Injectable outer binary fs hooks (deterministic error-class tests). */
  fsHooks?: LiveBinaryFsHooks;
}

/**
 * Bounded, fail-closed retry around the one-shot procfs proof.
 *
 * A definitive negative ({@link LiveBinaryScan.retryable} `false`, e.g. a
 * same-named but different-inode executable) returns false immediately and is
 * never retried into a positive — the security boundary is unchanged. Only
 * inconclusive snapshots are re-scanned until a positive match or the deadline;
 * exhaustion answers false so the caller keeps the conservative line path.
 *
 * `sleep`/`now` are injectable so callers can drive the loop deterministically.
 */
export async function antigravityLiveBinaryIsOnDiskReady(
  pid: number | undefined,
  binPath: string,
  options: LiveBinaryReadyOptions = {},
): Promise<boolean> {
  const procRoot = options.procRoot ?? '/proc';
  const timeoutMs = options.timeoutMs ?? LIVE_BINARY_PROOF_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? LIVE_BINARY_PROOF_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const start = now();
  for (;;) {
    const scan = scanAntigravityLiveBinary(pid, binPath, procRoot, options.fsHooks ?? {});
    if (scan.matched) return true;
    if (!scan.retryable) return false;
    if (now() - start >= timeoutMs) return false;
    await sleep(intervalMs);
  }
}
