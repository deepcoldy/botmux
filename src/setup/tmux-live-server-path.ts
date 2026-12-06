/**
 * Live dedicated-socket tmux server binary affinity for `tmuxEnv()`.
 *
 * tmux's wire protocol is backward-compatible (a 3.6a client speaks cleanly to
 * a 3.5a / 3.3a server, allowing `tmux-upgrade` to inspect and switch older
 * servers), but NOT forward-compatible: a 3.3a or 3.5a client connecting to a
 * live 3.6a server is rejected immediately with `server exited unexpectedly`
 * (exit 1) before any command (`list-sessions`, `pipe-pane`, `kill-server`) can
 * run.
 *
 * On multi-tmux hosts (e.g. `/usr/bin/tmux` 3.3a/3.5a from apt alongside
 * `~/miniconda3/bin/tmux` 3.6a from conda-forge), a non-interactive daemon or
 * worker start whose PATH resolves `/usr/bin/tmux` first would otherwise break
 * every pane launch/reattach against an already-running 3.6a `-L botmux` server.
 *
 * When no test fence is active and the active managed dedicated socket has a
 * live listener owned by the current uid whose `tmux` executable is strictly
 * NEWER than the `tmux` currently first on PATH, this module exposes a
 * single-file `tmux` symlink under `<socketRoot>/tmux-<uid>/.botmux-server-bin/<pid>`
 * so socket-facing tmux commands use the compatible binary without adding
 * unrelated executables (such as `python` or `node` in `miniconda3/bin`) to PATH.
 */
import { execFileSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, join } from 'node:path';
import { preferredManagedTmuxSocket } from '../adapters/backend/tmux-socket.js';
import { resolveTmuxSocketRoot, tmuxSocketPathIn } from '../adapters/backend/tmux-socket-root.js';
import { isTmuxReleaseNewer, tmuxReleaseLabel } from './tmux-recommended.js';

export const LIVE_SERVER_TMUX_SHIM_SEGMENT = '/.botmux-server-bin/';

const UNIX_LISTEN_FLAGS = 0x00010000;
const LIVE_SERVER_CACHE_TTL_MS = 30_000;
const VERSION_PROBE_TIMEOUT_MS = 3_000;
const DELETED_SUFFIX = ' (deleted)';

/** Tombstone file inside a stale `<pid>` shim dir: content = first-observed-dead ms. */
export const LIVE_SERVER_SHIM_STALE_MARKER = '.botmux-stale-at';

/**
 * Grace period for a dead generation's shim directory. `tmuxEnv()` builds a
 * PATH containing `<shimRoot>/<serverPid>` and the caller execs tmux from that
 * environment immediately afterwards; a server generation switch (upgrade,
 * restart, advisor switch) can land inside that gap, and the new generation's
 * shim creation used to `rm -rf` the old pid dir at once — the handed-out PATH
 * then fell through to the older PATH client and re-hit the protocol mismatch.
 * Stale dirs hold a single symlink, so retaining them for five minutes (long
 * enough to span a 30s cache re-evaluation cycle plus scheduling slack on a
 * loaded host) is cheap; the sweep removes the dir once the grace elapses.
 */
export const LIVE_SERVER_SHIM_GRACE_MS = 5 * 60_000;

/** Short negative cache for an unreadable `tmux -V` probe (usually transient load). */
const UNKNOWN_SERVER_RELEASE_CACHE_TTL_MS = 5_000;

export function isLiveServerTmuxShimDir(entry: string): boolean {
  const normalized = entry.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.includes(LIVE_SERVER_TMUX_SHIM_SEGMENT) || normalized.endsWith('/.botmux-server-bin');
}

function fenced(env: NodeJS.ProcessEnv): boolean {
  return !!env.BOTMUX_TMUX_FENCE_LOG || env.BOTMUX_FENCED_RUN === '1';
}

export interface LiveServerTmuxPathIo {
  platform: NodeJS.Platform;
  uid(): number | undefined;
  now(): number;
  lstat(path: string): Stats;
  stat(path: string): Stats;
  readlink(path: string): string;
  realpath(path: string): string;
  isExecutableFile(path: string): boolean;
  processStartTicks(pid: number): number | null;
  resolveSocketServerPidAndExe(socketPath: string, tmuxUidDir: string, uid: number): { pid: number; exe: string; startTicks?: number | null } | null;
  readTmuxRelease(binPath: string): string | null;
  ensureShimDir(tmuxUidDir: string, uid: number, serverPid: number, serverExe: string): string | undefined;
}

function isExecutableFileDefault(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readTmuxReleaseDefault(binPath: string): string | null {
  try {
    const out = execFileSync(binPath, ['-V'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: VERSION_PROBE_TIMEOUT_MS,
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });
    return tmuxReleaseLabel(out);
  } catch {
    return null;
  }
}

export function readLinuxProcStartTicks(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen < 0) return null;
    const after = stat.slice(closeParen + 2).split(' ');
    // `/proc/<pid>/stat` field 3 is `state`; after the `(comm) ` suffix the
    // split array starts at field 3 (index 0), so `starttime` (field 22) is
    // index 19.
    const state = after[0];
    if (state === 'Z') return null;
    const starttime = Number(after[19]);
    return Number.isFinite(starttime) ? starttime : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the executable path of a Linux `/proc/<pid>/exe` link even when a
 * package manager replaced the file in place via atomic rename (`"… (deleted)"`).
 *
 * Preference order:
 *  1. Live `realpathSync('/proc/<pid>/exe')` when not deleted.
 *  2. If `/proc/<pid>/exe` ends with `" (deleted)"`, strip the suffix and check
 *     whether a valid `tmux` replacement now sits at that path (preserving
 *     `$ORIGIN/../lib` RUNPATH resolution and package-manager ownership).
 *  3. Otherwise fall back to `/proc/<pid>/exe` itself if runnable (in-memory
 *     unlinked inode).
 */
export function resolveLinuxProcTmuxExe(
  pid: number,
  fsIo: {
    realpath(p: string): string;
    readlink(p: string): string;
    isExecutableFile(p: string): boolean;
  } = {
    realpath: p => realpathSync(p),
    readlink: p => readlinkSync(p),
    isExecutableFile: isExecutableFileDefault,
  },
): string | null {
  const procExe = `/proc/${pid}/exe`;
  try {
    const resolved = fsIo.realpath(procExe);
    if (!resolved.endsWith(DELETED_SUFFIX) && basename(resolved) === 'tmux' && fsIo.isExecutableFile(resolved)) {
      return resolved;
    }
  } catch { /* fall through to readlink `(deleted)` recovery */ }

  let rawLink: string;
  try {
    rawLink = fsIo.readlink(procExe);
  } catch {
    return null;
  }
  const stripped = rawLink.endsWith(DELETED_SUFFIX)
    ? rawLink.slice(0, -DELETED_SUFFIX.length)
    : rawLink;
  if (basename(stripped) !== 'tmux') return null;

  try {
    const diskReal = fsIo.realpath(stripped);
    if (basename(diskReal) === 'tmux' && fsIo.isExecutableFile(diskReal)) {
      return diskReal;
    }
  } catch { /* file was uninstalled rather than replaced */ }

  if (fsIo.isExecutableFile(procExe)) return procExe;
  return null;
}

/**
 * Resolve `{ pid, exe, startTicks }` for the NEWEST live tmux server owned by
 * `uid` listening on `socketPath` via Linux `/proc` (zero child processes).
 *
 * When a displaced orphan server and a newer active server both retain
 * listening sockets for the same pathname in `/proc/net/unix`, picking the
 * highest `startTicks` matches the active socket owner rather than the lowest
 * numeric PID.
 */
export function resolveLinuxListeningTmuxExecutable(
  socketPath: string,
  tmuxUidDir: string,
  uid: number,
): { pid: number; exe: string; startTicks: number | null } | null {
  const spellings = new Set<string>([socketPath]);
  try {
    spellings.add(join(realpathSync(tmuxUidDir), basename(socketPath)));
  } catch { /* given spelling only */ }

  let unixTable: string;
  try {
    unixTable = readFileSync('/proc/net/unix', 'utf8');
  } catch {
    return null;
  }
  const listeningInodes = new Set<string>();
  const lines = unixTable.split('\n');
  for (const line of lines.slice(/^\s*Num\b/.test(lines[0] ?? '') ? 1 : 0)) {
    if (!line) continue;
    const cols = line.trimStart().split(/\s+/);
    const flags = parseInt(cols[3] ?? '', 16);
    const type = cols[4];
    const state = cols[5];
    const inode = cols[6];
    const path = cols.slice(7).join(' ');
    if (!inode || Number.isNaN(flags) || type !== '0001') continue;
    if (state === '01' && (flags & UNIX_LISTEN_FLAGS) === UNIX_LISTEN_FLAGS && spellings.has(path)) {
      listeningInodes.add(inode);
    }
  }
  if (listeningInodes.size === 0) return null;

  let procEntries: string[];
  try {
    procEntries = readdirSync('/proc');
  } catch {
    return null;
  }
  let best: { pid: number; exe: string; startTicks: number | null } | null = null;
  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      if (lstatSync(`/proc/${entry}`).uid !== uid) continue;
    } catch {
      continue;
    }
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${entry}/fd`);
    } catch {
      continue;
    }
    let matched = false;
    for (const fd of fds) {
      let target: string;
      try {
        target = readlinkSync(`/proc/${entry}/fd/${fd}`);
      } catch {
        continue;
      }
      const m = /^socket:\[(\d+)\]$/.exec(target);
      if (m && listeningInodes.has(m[1])) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;
    const exe = resolveLinuxProcTmuxExe(pid);
    if (!exe) continue;
    const startTicks = readLinuxProcStartTicks(pid);
    if (!best) {
      best = { pid, exe, startTicks };
      continue;
    }
    const bestTicks = best.startTicks ?? -1;
    const curTicks = startTicks ?? -1;
    if (curTicks > bestTicks || (curTicks === bestTicks && pid > best.pid)) {
      best = { pid, exe, startTicks };
    }
  }
  return best;
}

/**
 * Reclaim stale `<pid>` shim directories with a grace period. A dead
 * generation's directory is NOT removed on the first observation: a caller may
 * already hold this directory in the PATH returned by `tmuxEnv()` and be about
 * to exec tmux against the replacement server. The first sweep stamps
 * {@link LIVE_SERVER_SHIM_STALE_MARKER} with the observation time; the
 * directory is removed only after {@link LIVE_SERVER_SHIM_GRACE_MS}. The
 * current generation's `currentPid` directory is always kept. Best-effort: fs
 * errors are swallowed so shim maintenance can never break a tmux call.
 *
 * Returns the number of directories removed.
 */
export function sweepStaleLiveServerShimDirs(
  shimRoot: string,
  currentPid: number,
  nowMs: number = Date.now(),
): number {
  let entries: string[];
  try {
    entries = readdirSync(shimRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (entry === String(currentPid) || !/^\d+$/.test(entry)) continue;
    const pidDir = join(shimRoot, entry);
    // A live pid (or a recycled pid) owns the directory for now; leave it.
    if (existsSync(`/proc/${entry}`)) continue;
    const markerPath = join(pidDir, LIVE_SERVER_SHIM_STALE_MARKER);
    let staleSince = 0;
    try {
      staleSince = Number(readFileSync(markerPath, 'utf8')) || 0;
    } catch {
      staleSince = 0;
    }
    if (!staleSince) {
      try { writeFileSync(markerPath, String(nowMs)); } catch { /* best-effort */ }
      continue;
    }
    if (nowMs - staleSince < LIVE_SERVER_SHIM_GRACE_MS) continue;
    try {
      rmSync(pidDir, { recursive: true, force: true });
      removed++;
    } catch { /* best-effort */ }
  }
  return removed;
}

function ensureShimDirDefault(
  tmuxUidDir: string,
  uid: number,
  serverPid: number,
  serverExe: string,
): string | undefined {
  try {
    const dirStat = lstatSync(tmuxUidDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== uid || (dirStat.mode & 0o077) !== 0) {
      return undefined;
    }
    const shimRoot = join(tmuxUidDir, '.botmux-server-bin');
    mkdirSync(shimRoot, { recursive: true, mode: 0o700 });
    const preRootStat = lstatSync(shimRoot);
    if (preRootStat.isSymbolicLink() || !preRootStat.isDirectory() || preRootStat.uid !== uid) {
      return undefined;
    }
    if ((preRootStat.mode & 0o077) !== 0) chmodSync(shimRoot, 0o700);
    const rootStat = lstatSync(shimRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || rootStat.uid !== uid || (rootStat.mode & 0o077) !== 0) {
      return undefined;
    }
    const pidName = String(serverPid);
    const pidDir = join(shimRoot, pidName);
    mkdirSync(pidDir, { recursive: true, mode: 0o700 });
    const pidStat = lstatSync(pidDir);
    if (pidStat.isSymbolicLink() || !pidStat.isDirectory() || pidStat.uid !== uid) {
      return undefined;
    }
    // This pid directory is the CURRENT generation's shim: the listener with
    // this PID is alive right now. A `.botmux-stale-at` left by a previous
    // occupant of the same recycled PID must be cleared, otherwise the next
    // generation's sweep would age the directory from the OLD death timestamp
    // and delete the freshly distributed shim immediately (PID-reuse race).
    try { unlinkSync(join(pidDir, LIVE_SERVER_SHIM_STALE_MARKER)); } catch { /* absent */ }
    const linkPath = join(pidDir, 'tmux');
    let upToDate = false;
    try {
      upToDate = lstatSync(linkPath).isSymbolicLink() && readlinkSync(linkPath) === serverExe && isExecutableFileDefault(linkPath);
    } catch {
      upToDate = false;
    }
    if (!upToDate) {
      const tmpLink = join(pidDir, `.tmux.${process.pid}.${Date.now()}`);
      try { unlinkSync(tmpLink); } catch { /* absent */ }
      symlinkSync(serverExe, tmpLink);
      renameSync(tmpLink, linkPath);
    }
    // Best-effort reclamation of stale PID directories, with a grace window so
    // a PATH already handed to a concurrent caller stays usable across a
    // server generation switch (see sweepStaleLiveServerShimDirs).
    sweepStaleLiveServerShimDirs(shimRoot, serverPid);
    return pidDir;
  } catch {
    return undefined;
  }
}

const defaultIo: LiveServerTmuxPathIo = {
  get platform() { return process.platform; },
  uid: () => (typeof process.getuid === 'function' ? process.getuid() : undefined),
  now: () => Date.now(),
  lstat: path => lstatSync(path),
  stat: path => statSync(path),
  readlink: path => readlinkSync(path),
  realpath: path => realpathSync(path),
  isExecutableFile: isExecutableFileDefault,
  processStartTicks: readLinuxProcStartTicks,
  resolveSocketServerPidAndExe: resolveLinuxListeningTmuxExecutable,
  readTmuxRelease: readTmuxReleaseDefault,
  ensureShimDir: ensureShimDirDefault,
};

interface CachedLiveShim {
  key: string;
  shimDir: string | undefined;
  serverPid?: number;
  serverStartTicks?: number | null;
  serverExe?: string;
  /** Per-entry TTL override (e.g. short negative cache for an unreadable probe). */
  ttlMs?: number;
  at: number;
}

const cache = new Map<string, CachedLiveShim>();

export function resetLiveServerTmuxPathCache(): void {
  cache.clear();
}

export function resetLiveServerTmuxPathCacheForTests(): void {
  cache.clear();
}

function firstTmuxOnSearchPath(searchPath: string, io: LiveServerTmuxPathIo): string | null {
  for (const dir of searchPath.split(':')) {
    if (!dir || isLiveServerTmuxShimDir(dir)) continue;
    const candidate = join(dir, 'tmux');
    if (!io.isExecutableFile(candidate)) continue;
    try {
      return io.realpath(candidate);
    } catch {
      return candidate;
    }
  }
  return null;
}

function statIdentity(path: string | null, io: LiveServerTmuxPathIo): string {
  if (!path) return 'missing';
  try {
    const st = io.stat(path);
    return `${path}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

function serverPidStillMatches(hit: CachedLiveShim, io: LiveServerTmuxPathIo): boolean {
  if (hit.serverPid === undefined) return true;
  const nowTicks = io.processStartTicks(hit.serverPid);
  // Cache-hit identity is strict too: a recycled PID can keep the same numeric
  // pid (and exe path) with a new starttime. Identity is established only when
  // BOTH the cached and current start ticks are known and equal; an unknown
  // tick on either side is a wildcard that must fail closed to a full
  // re-resolve (listener census + tombstone reset) instead of reusing a shim
  // that may belong to the previous generation.
  if (hit.serverStartTicks == null || nowTicks == null) return false;
  return nowTicks === hit.serverStartTicks;
}

/**
 * When a refresh-time `tmux -V` probe fails, keep serving a shim that was
 * already built for the SAME live server identity (pid + starttime + exe) and
 * whose symlink is still valid. The entry is re-cached with a short TTL so the
 * version probe is retried soon instead of downgrading a known-good shim to
 * "no shim" for a full cache window. Returns the shim directory to return, or
 * `undefined` when there is no preservable shim (caller uses a short negative
 * cache for the first-time unreadable-probe case).
 */
function preserveShimOnProbeFailure(
  socketPath: string,
  previous: CachedLiveShim | undefined,
  serverPid: number,
  serverStartTicks: number | null,
  serverExe: string,
  io: LiveServerTmuxPathIo,
  now: number,
  stateKey: string,
): string | undefined {
  // The state key binds the cached decision to the exact search PATH and the
  // client binary identity. A PATH/client change (e.g. the PATH tmux upgraded
  // to a newer release) must re-run the gate; inheriting the old shim would
  // keep serving a decision made for a different client.
  if (!previous || previous.key !== stateKey) return undefined;
  if (!previous.shimDir) return undefined;
  if (previous.serverPid === undefined || previous.serverPid !== serverPid) return undefined;
  // A recycled PID can keep the same numeric pid and exe path while the
  // starttime changes. Identity is established ONLY when both start ticks are
  // known and strictly equal; an unknown tick (null) is a wildcard and must
  // not preserve the old shim (the next sweep could then delete a directory
  // carrying a stale tombstone from the previous occupant).
  if (previous.serverStartTicks == null || serverStartTicks == null
    || previous.serverStartTicks !== serverStartTicks) {
    return undefined;
  }
  if (previous.serverExe && previous.serverExe !== serverExe) return undefined;
  try {
    const linkPath = join(previous.shimDir, 'tmux');
    if (!io.lstat(linkPath).isSymbolicLink()) return undefined;
    if (previous.serverExe && io.readlink(linkPath) !== previous.serverExe) return undefined;
    if (!io.isExecutableFile(linkPath)) return undefined;
  } catch {
    return undefined;
  }
  cache.set(socketPath, {
    ...previous,
    key: stateKey,
    at: now,
    ttlMs: UNKNOWN_SERVER_RELEASE_CACHE_TTL_MS,
  });
  return previous.shimDir;
}

/**
 * Return a single-binary directory exposing the live managed server's `tmux`
 * executable ONLY when that server is strictly newer than the `tmux` resolved
 * on `candidateSearchPath`. Returns `undefined` in all other cases.
 */
export function liveServerTmuxBinDirIfNewer(
  candidateSearchPath: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { io?: Partial<LiveServerTmuxPathIo>; allowInFenceForTests?: boolean },
): string | undefined {
  if (!opts?.allowInFenceForTests && (fenced(env) || fenced(process.env))) return undefined;
  const io: LiveServerTmuxPathIo = opts?.io ? { ...defaultIo, ...opts.io } : defaultIo;
  if (io.platform !== 'linux') return undefined;
  const uid = io.uid();
  if (uid === undefined) return undefined;

  const socketEnv: NodeJS.ProcessEnv = {
    TMUX_TMPDIR: env.TMUX_TMPDIR || process.env.TMUX_TMPDIR,
    BOTMUX_TMUX_SOCKET: env.BOTMUX_TMUX_SOCKET ?? process.env.BOTMUX_TMUX_SOCKET,
  };
  const socketName = preferredManagedTmuxSocket(socketEnv);
  if (!socketName) return undefined;

  const socketRoot = resolveTmuxSocketRoot(socketEnv);
  const tmuxUidDir = join(socketRoot, `tmux-${uid}`);
  const socketPath = tmuxSocketPathIn(socketRoot, uid, socketName);

  let sockStat: Stats;
  try {
    const dirStat = io.lstat(tmuxUidDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== uid || (dirStat.mode & 0o077) !== 0) {
      return undefined;
    }
    sockStat = io.lstat(socketPath);
    if (!sockStat.isSocket() || sockStat.uid !== uid) return undefined;
  } catch {
    // Socket root/path vanished or became unreadable: drop any cached shim for it.
    cache.delete(socketPath);
    return undefined;
  }

  const clientReal = firstTmuxOnSearchPath(candidateSearchPath, io);
  const clientKey = statIdentity(clientReal, io);
  const stateKey = `${sockStat.dev}:${sockStat.ino}|${candidateSearchPath}|${clientKey}`;
  const now = io.now();
  const hit = cache.get(socketPath);
  const hitTtlMs = hit?.ttlMs ?? LIVE_SERVER_CACHE_TTL_MS;
  if (hit && hit.key === stateKey && now - hit.at < hitTtlMs && serverPidStillMatches(hit, io)) {
    if (!hit.shimDir) return undefined;
    try {
      const linkPath = join(hit.shimDir, 'tmux');
      if (io.lstat(linkPath).isSymbolicLink()
        && (!hit.serverExe || io.readlink(linkPath) === hit.serverExe)
        && io.isExecutableFile(linkPath)) {
        return hit.shimDir;
      }
    } catch { /* recreate or re-evaluate below */ }
  }

  const listener = io.resolveSocketServerPidAndExe(socketPath, tmuxUidDir, uid);
  if (!listener) {
    // Do not cache `undefined` without a live server PID: a residual socket file
    // or a socket mid-bind has no owner PID to invalidate against once a new
    // server starts listening on the same path.
    cache.delete(socketPath);
    return undefined;
  }
  const serverStartTicks = listener.startTicks !== undefined ? listener.startTicks : io.processStartTicks(listener.pid);

  if (clientReal && clientReal === listener.exe) {
    cache.set(socketPath, {
      key: stateKey,
      shimDir: undefined,
      serverPid: listener.pid,
      serverStartTicks,
      at: now,
    });
    return undefined;
  }

  const serverRelease = io.readTmuxRelease(listener.exe);
  if (!serverRelease) {
    // A transient `tmux -V` failure on refresh must not revoke a shim that is
    // still valid for this exact live server: keep serving it and retry the
    // version probe after the short TTL. Only when no preservable prior shim
    // exists (e.g. the very first probe is unreadable) do we negative-cache
    // briefly so the next call retries instead of serving no-shim for 30s.
    const preserved = preserveShimOnProbeFailure(
      socketPath, hit, listener.pid, serverStartTicks, listener.exe, io, now, stateKey,
    );
    if (preserved !== undefined) return preserved;
    cache.set(socketPath, {
      key: stateKey,
      shimDir: undefined,
      serverPid: listener.pid,
      serverStartTicks,
      ttlMs: UNKNOWN_SERVER_RELEASE_CACHE_TTL_MS,
      at: now,
    });
    return undefined;
  }
  const clientRelease = clientReal ? io.readTmuxRelease(clientReal) : null;
  if (clientRelease && !isTmuxReleaseNewer(serverRelease, clientRelease)) {
    cache.set(socketPath, {
      key: stateKey,
      shimDir: undefined,
      serverPid: listener.pid,
      serverStartTicks,
      at: now,
    });
    return undefined;
  }

  const shimDir = io.ensureShimDir(tmuxUidDir, uid, listener.pid, listener.exe);
  cache.set(socketPath, {
    key: stateKey,
    shimDir,
    serverPid: listener.pid,
    serverStartTicks,
    serverExe: listener.exe,
    at: now,
  });
  return shimDir;
}
