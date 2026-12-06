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
    // Field 20 (1-based) = index 19 after `(comm) `.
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
    // Best-effort cleanup of stale PID directories whose server process is gone.
    try {
      for (const entry of readdirSync(shimRoot)) {
        if (entry === pidName || !/^\d+$/.test(entry)) continue;
        if (!existsSync(`/proc/${entry}`)) {
          rmSync(join(shimRoot, entry), { recursive: true, force: true });
        }
      }
    } catch { /* best-effort */ }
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
  if (nowTicks === null) return false;
  if (hit.serverStartTicks !== undefined && hit.serverStartTicks !== null && nowTicks !== hit.serverStartTicks) {
    return false;
  }
  return true;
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
    return undefined;
  }

  const clientReal = firstTmuxOnSearchPath(candidateSearchPath, io);
  const clientKey = statIdentity(clientReal, io);
  const stateKey = `${sockStat.dev}:${sockStat.ino}|${candidateSearchPath}|${clientKey}`;
  const now = io.now();
  const hit = cache.get(socketPath);
  if (hit && hit.key === stateKey && now - hit.at < LIVE_SERVER_CACHE_TTL_MS && serverPidStillMatches(hit, io)) {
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
    cache.set(socketPath, {
      key: stateKey,
      shimDir: undefined,
      serverPid: listener.pid,
      serverStartTicks,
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
