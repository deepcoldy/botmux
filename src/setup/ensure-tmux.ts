/**
 * Ensure tmux is installed before the daemon starts. Strategy (first one
 * that fits wins):
 *
 *   1. Already installed AND functional → done.
 *   2. brew available → `brew install tmux` (no sudo)
 *   3. conda/mamba available → `conda install -y -c conda-forge tmux` (no sudo)
 *   4. Linux + system pkg manager:
 *        a. NOPASSWD sudo or running as root → run non-interactively
 *        b. Has TTY → run interactively (sudo will prompt for password)
 *        c. No TTY (autostart / pm2 fork) → skip with manual command
 *   5. Otherwise → return failure with manual command.
 *
 * Tmux is a NICE-TO-HAVE (enables /adopt + multi-pane Web terminal), not
 * load-bearing: PTY backend works without it. So this function never throws —
 * the caller inspects `installed` and routes accordingly. Earlier versions
 * threw on failure; that broke users whose tmux binary was present but
 * couldn't actually start a server (corrupt install / restricted /tmp /
 * broken ~/.tmux.conf — see daemon-error logs full of "error connecting to
 * /tmp/tmux-UID/default"), because `tmux -V` would pass but every subsequent
 * tmux command would fail. Functional probe + soft fallback fixes both.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { detectPlatform, type PackageManager, type PlatformInfo } from './detect-platform.js';
import { tmuxSocketArgs } from '../adapters/backend/tmux-socket.js';
import { resolveTmuxSocketRoot, tmuxSocketPathIn } from '../adapters/backend/tmux-socket-root.js';
import {
  managedTmuxBinDir,
  managedTmuxBinDirIfInstalled,
  resetManagedTmuxVerificationForTests,
} from './tmux-managed-path.js';
import {
  isLiveServerTmuxShimDir,
  liveServerTmuxBinDirIfNewer,
  resetLiveServerTmuxPathCache,
} from './tmux-live-server-path.js';
import {
  CORE_ONLY_FROZEN_LOOPBACK_ENV,
  inheritedFromCoreOnlyService,
  isBotmuxManagedTmuxEnvKey,
  isBotmuxManagedTmuxServerGlobalEnvKey,
  isCliIdentityPath,
  cliIdentityOriginalShell,
  scrubTraeGitAttributionEnv,
  TRAE_GIT_ATTRIBUTION_PATH_RE,
} from '../utils/child-env.js';
import { isExecutable } from '../utils/executable.js';

export interface TmuxResult {
  installed: boolean;
  version?: string;
  /** True iff we ran an installer (vs. tmux was already present). */
  freshInstall: boolean;
  /**
   * False only when the version probe authoritatively returns ENOENT. True also
   * covers timeout/EMFILE/EACCES, where presence cannot be disproved and startup
   * must not hard-fail with a misleading PATH diagnosis. Lets the start-gate
   * distinguish "tmux genuinely absent" from "probe got no answer" (see
   * shouldHardFailStartupForMissingTmux). Set on every return.
   */
  binaryPresent?: boolean;
  /** Which strategy actually ran the install. */
  strategy?: PackageManager;
  /** When installed=false: human-readable reason for the caller's warning. */
  reason?: string;
  /** When installed=false: the manual command we'd have run, for the warning. */
  manualCommand?: string;
}

type TmuxVersionProbe =
  | { ok: true; version: string }
  | { ok: false; reason: string; binaryPresent: boolean; retryable: boolean };

export type TmuxFunctionalProbe =
  | { ok: true; version: string }
  | { ok: false; reason: string; binaryPresent: boolean; retryable: boolean; version?: string };

function childFailureReason(command: string, failure: any, timeoutMs: number): string {
  const nested = failure?.error;
  const code = failure?.code ?? nested?.code;
  const signal = failure?.signal ?? nested?.signal;
  const stderr = (failure?.stderr?.toString?.() ?? nested?.stderr?.toString?.() ?? '').trim();
  const rawMessage = nested?.message ?? failure?.message;

  // Seccomp/container sandboxes that block clone3 (without the clone fallback)
  // let the tmux binary exec but kill its first fork with EPERM. The binary is
  // installed — telling the user to install tmux sends them the wrong way.
  if (
    code === 'EPERM'
    || /clone3/i.test(stderr) || /clone3/i.test(rawMessage ?? '')
    || /operation not permitted/i.test(stderr) || /operation not permitted/i.test(rawMessage ?? '')
  ) {
    return `${command} 启动失败：tmux 已安装，但当前运行环境（容器 seccomp/沙箱）禁止进程克隆`
      + '（clone3 返回 EPERM / Operation not permitted），tmux server 无法启动';
  }
  if (code === 'ENOENT') return `${command} 启动失败：找不到 tmux 可执行文件（ENOENT）`;
  if (code === 'EACCES') return `${command} 启动失败：tmux 不可执行（EACCES）`;
  if (code === 'EMFILE' || code === 'ENFILE') return `${command} 启动失败：文件描述符耗尽（${code}）`;
  if (code === 'ETIMEDOUT' || signal || failure?.killed || nested?.killed) {
    const detail = signal ? `，signal=${signal}` : '';
    return `${command} 探测超时（${timeoutMs}ms${detail}）`;
  }
  if (stderr) return `${command} 失败：${stderr}`;
  if (typeof failure?.status === 'number') return `${command} 失败（exit ${failure.status}）`;
  return `${command} 启动/探测失败${rawMessage ? `：${rawMessage}` : ''}`;
}

/** Coarse class of a tmux probe failure reason string, used to pick the
 *  user-facing gate copy. `env-denied` means the binary exists but the daemon's
 *  runtime blocks process cloning (container seccomp clone3 EPERM); `missing`
 *  matches the authoritative ENOENT wording. Anything uncertain stays generic. */
export type TmuxProbeFailureClass = 'missing' | 'env-denied' | 'generic';

export function classifyTmuxProbeFailure(reason: string): TmuxProbeFailureClass {
  const text = String(reason ?? '');
  if (/clone3|EPERM|operation not permitted/i.test(text)) return 'env-denied';
  if (/ENOENT|找不到 tmux/.test(text)) return 'missing';
  return 'generic';
}

export interface TmuxVersion {
  major: number;
  minor: number;
}

/** Parse `tmux -V` output (`tmux 3.3a`, `tmux 2.8`, …). Letter suffixes are
 *  ignored; unparseable input returns null. */
export function parseTmuxVersion(raw: string): TmuxVersion | null {
  const match = /(\d+)\.(\d+)/.exec(String(raw ?? ''));
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

// Successful probes are cached for process lifetime; a failed probe is cached
// only briefly (a resize fires on every viewport change, and a tmux backend
// only reaches these paths once a server is reachable, so a missing -V answer
// is normally transient), after which it is re-probed.
const NULL_VERSION_CACHE_TTL_MS = 10_000;
let cachedTmuxVersion: TmuxVersion | null | undefined;
let cachedTmuxVersionNullAt = 0;

export function resetTmuxVersionCacheForTests(): void {
  cachedTmuxVersion = undefined;
  cachedTmuxVersionNullAt = 0;
}

/** Cached `tmux -V` version. Never throws — any failure returns null. */
export function getTmuxVersionCached(): TmuxVersion | null {
  if (cachedTmuxVersion) return cachedTmuxVersion;
  if (cachedTmuxVersion === null && Date.now() - cachedTmuxVersionNullAt < NULL_VERSION_CACHE_TTL_MS) {
    return null;
  }
  let version: TmuxVersion | null = null;
  try {
    const out = execFileSync('tmux', ['-V'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
      env: tmuxEnv(),
    });
    version = parseTmuxVersion(out);
  } catch {
    version = null;
  }
  if (version) {
    cachedTmuxVersion = version;
  } else {
    cachedTmuxVersion = null;
    cachedTmuxVersionNullAt = Date.now();
  }
  return version;
}

/**
 * Force a fresh `tmux -V` probe, bypassing the short null-result TTL.
 *
 * The cached getter deliberately serves `null` for a few seconds after a failed
 * probe; that is right for hot paths, but session creation is a once-per-session
 * decision — without a re-probe, a single transient `tmux -V` timeout on a
 * modern host would downgrade that ENTIRE session's crash exit-code channel
 * even though the binary is fine (`tmux -V` answers in ~2ms normally). At a
 * session-start boundary it is worth re-asking once. Never throws.
 */
export function refreshTmuxVersion(): TmuxVersion | null {
  cachedTmuxVersion = undefined;
  cachedTmuxVersionNullAt = 0;
  resetLiveServerTmuxPathCache();
  resetManagedTmuxVerificationForTests();
  return getTmuxVersionCached();
}

/** Version comparison: true iff `version` is a known release >= major.minor.
 *  Deliberately false for null (unknown) — callers keep legacy behaviour on an
 *  unknown version rather than silently skipping commands. */
export function tmuxVersionAtLeast(version: TmuxVersion | null, major: number, minor: number): boolean {
  if (!version) return false;
  return version.major > major || (version.major === major && version.minor >= minor);
}

/**
 * Minimum tmux that accepts the `failed` value for the `remain-on-exit` window
 * option. CHANGES (3.1c → 3.2 block): "Add a value for remain-on-exit that
 * only keeps the pane if the program failed". tmux 3.1c and older reject it
 * with `bad value: failed`, which (because we chain it atomically into
 * new-session) makes every new session fail to start — a v3.53.0 regression on
 * Debian's tmux 3.1c.
 */
export const TMUX_REMAIN_ON_EXIT_FAILED: TmuxVersion = { major: 3, minor: 2 };

/** Whether this tmux supports `set-option remain-on-exit failed`. Unknown
 *  version is false on purpose: skipping the option keeps the pre-#2164 default
 *  (sessions always start; crash exit-code semantics just degrade), while
 *  sending it to an old tmux blocks session creation entirely. */
export function tmuxSupportsRemainOnExitFailed(version: TmuxVersion | null): boolean {
  return tmuxVersionAtLeast(version, TMUX_REMAIN_ON_EXIT_FAILED.major, TMUX_REMAIN_ON_EXIT_FAILED.minor);
}

/**
 * Resolve the tmux version for a ONCE-PER-SESSION decision boundary (new-session
 * argv, reattached-session option reapply, the worker startup self-check):
 * serve the process-lifetime cache; when it holds a recent failed probe (null
 * inside its short TTL), force exactly one fresh `tmux -V` before deciding, so a
 * single transient probe timeout on a modern host does not downgrade that whole
 * session's exit-code channel. The guarantee is scoped to THIS call: it does not
 * pin two separate boundaries to the same answer — two consecutive unreadable
 * probes followed by a successful one still let a later boundary decide
 * differently than an earlier one (e.g. the one-shot startup log can read
 * "degraded" while a subsequent session starts with the breaker enabled). A
 * version that is still unreadable after the re-probe stays null and every
 * caller fails closed (see tmuxSupportsRemainOnExitFailed). Never throws.
 */
export function resolveTmuxVersionAtSessionBoundary(): TmuxVersion | null {
  const cached = getTmuxVersionCached();
  return cached === null ? refreshTmuxVersion() : cached;
}

/**
 * Resolve the tmux CLIENT binary version under an explicit environment, WITHOUT
 * the process-global cache. The anti-fork gate must decide whether the binary
 * the pane launch actually spawns (its own PATH/TMUX_TMPDIR — a brew 3.6 vs
 * /usr/bin 3.x skew is possible) supports the `-N` flag; using the daemon's
 * ambient cached version could add -N to an older client or omit it for a new
 * one. Never throws; null ⇒ caller must assume -N unsupported (fail closed).
 */
export function clientTmuxVersionForEnv(env: NodeJS.ProcessEnv): TmuxVersion | null {
  try {
    const out = execFileSync('tmux', ['-V'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TMUX_VERSION_PROBE_TIMEOUT_MS,
      env: tmuxEnv(env),
    });
    return parseTmuxVersion(out);
  } catch {
    return null;
  }
}

function readTmuxServerVersion(socketArgs: readonly string[], timeout: number): string {
  return execFileSync('tmux', [...socketArgs, 'display-message', '-p', '#{version}'], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout,
    env: tmuxEnv(),
  });
}

export interface LiveTmuxServerVersion {
  readonly socketPath: string;
  readonly version: TmuxVersion;
}

function liveTmuxServerSocketPath(socketName?: string): string | undefined {
  const uid = process.getuid?.();
  const root = process.env.TMUX_TMPDIR;
  // The launch resolves a relative TMUX_TMPDIR against the child cwd.
  if (uid === undefined || (root && !isAbsolute(root))) return;
  return tmuxSocketPathIn(resolveTmuxSocketRoot(), uid, socketName);
}

/**
 * Positive evidence for the worker's selected socket, with no client-version
 * fallback. Only a clean reply from a modern running server can replace the
 * disposable startup probe. The actual pane launch still checks ownership
 * and observes real new-session failures.
 */
export function probeLiveTmuxServerVersion(socketName?: string): LiveTmuxServerVersion | null {
  try {
    const socketPath = liveTmuxServerSocketPath(socketName);
    // Skip even the read-only CLI round trip on a genuinely cold socket.
    if (!socketPath || !lstatSync(socketPath).isSocket()) return null;
    // This can only save work. Give a busy server a short chance to answer
    // before proceeding with the full probe and its own existing budgets.
    const reply = readTmuxServerVersion(['-S', socketPath], 200).trim();
    if (!/^\d+\.\d+[a-z]?$/.test(reply)) return null;
    const version = parseTmuxVersion(reply);
    return version && tmuxVersionAtLeast(version, 3, 2) ? { socketPath, version } : null;
  } catch {
    return null;
  }
}

/**
 * Version of the tmux SERVER currently answering `socketArgs` (`[]` = the
 * default server), as reported by `display-message -p '#{version}'`. Commands
 * and option values are parsed by that server, which can be older than the
 * `tmux` binary on PATH: a package upgrade leaves the shared server running the
 * old process until it restarts (a daemon restart only reattaches).
 *
 * When no server is running on the socket, the command FAILS rather than
 * starting one (non-new-session commands carry an implicit -N since tmux 2.5);
 * the next server is spawned from this client binary, so the caller-supplied
 * client version stands in that case.
 *
 * Resolution order on a throwing call:
 *  - a version already present in the error's stdout is rescued and trusted —
 *    a NEWER client vs an OLDER server can print the answer and exit 0 while an
 *    inherited stdout pipe stays open, so execFileSync waits out the timeout
 *    and THROWS (ETIMEDOUT, status 0) despite holding the real version
 *    (reproduced 3.3a client against a 3.1c server);
 *  - a TIMEOUT with nothing readable fails CLOSED (null): the server might be
 *    old, and trusting the newer client would re-send values it rejects
 *    (`remain-on-exit failed`, `new-session -e`) and block session creation;
 *  - only a FAST non-timeout failure (no server on the socket yet) stands down
 *    to the client, since that client is what spawns the next server.
 * Never throws.
 */
export function serverTmuxVersion(socketArgs: readonly string[], clientVersion: TmuxVersion | null): TmuxVersion | null {
  try {
    // Use the full budget when selecting server features. A shorter deadline
    // here could downgrade the 77/127 crash-exit-code channel on a busy server.
    const out = readTmuxServerVersion(socketArgs, TMUX_VERSION_PROBE_TIMEOUT_MS);
    const parsed = parseTmuxVersion(String(out ?? ''));
    return parsed ?? clientVersion;
  } catch (err: any) {
    // Answer already captured despite the throw (version/client pipe mismatch).
    const captured = parseTmuxVersion(String(err?.stdout ?? ''));
    if (captured) return captured;
    // Bounded timeout, nothing readable: the server may be old — fail closed.
    if (err?.code === 'ETIMEDOUT' || err?.signal || err?.killed) return null;
    // Fast failure with no server: the next server comes from this client.
    return clientVersion;
  }
}

/** Reuse a live reply only for the same socket pathname. A native relay can
 * reattach to an absolute socket that differs from its ambient named server. */
export function resolveTmuxStartupServerVersion({
  socketName, exactSocketPath, observed, clientVersion,
}: {
  socketName?: string;
  exactSocketPath?: string;
  observed: LiveTmuxServerVersion | null;
  clientVersion: TmuxVersion | null;
}): TmuxVersion | null {
  if (observed && observed.socketPath === (exactSocketPath ?? liveTmuxServerSocketPath(socketName))) {
    return observed.version;
  }
  const socketArgs = exactSocketPath ? ['-S', exactSocketPath] : tmuxSocketArgs(socketName);
  return serverTmuxVersion(socketArgs, clientVersion);
}

/**
 * Child-process budgets for the worker-gate capability probe.
 *
 * These are fork+exec budgets, not tmux-work budgets: `tmux -V` answers in
 * ~10ms and `new-session -d` well under a second on an idle host — what eats
 * the budget is waiting to be scheduled. Measured `new-session -d` at 0.93–4.45s
 * on a host at load ~4, i.e. already brushing the old 5s budget, and at load ~70
 * `tmux -V` blew a 3s budget outright, turning a healthy tmux into a false
 * "tmux 不可用" hard gate. A slower correct answer beats a fast false negative
 * that refuses the user's session. Kept moderate (not unbounded) because the
 * gate retries the probe and a genuinely hung tmux (restricted /tmp, broken
 * install) must still fail in bounded time. The gate only runs this probe after
 * an AUTHORITATIVE 'missing' existence answer, so these budgets are not on the
 * load-timeout path for live sessions at all.
 */
export const TMUX_VERSION_PROBE_TIMEOUT_MS = 8_000;
export const TMUX_FUNCTIONAL_PROBE_TIMEOUT_MS = 10_000;
export const TMUX_PROBE_CLEANUP_TIMEOUT_MS = 5_000;

function probeTmuxVersion(): TmuxVersionProbe {
  try {
    const out = execFileSync('tmux', ['-V'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TMUX_VERSION_PROBE_TIMEOUT_MS,
      env: tmuxEnv(),
    });
    return { ok: true, version: out.trim() };
  } catch (err: any) {
    const code = err?.code;
    return {
      ok: false,
      reason: childFailureReason('tmux -V', err, TMUX_VERSION_PROBE_TIMEOUT_MS),
      // Only ENOENT proves absence. Timeout/EMFILE/EACCES must not be turned
      // into the old, misleading "not on PATH" diagnosis or a startup hard
      // gate; they prove only that this particular probe got no answer.
      binaryPresent: code !== 'ENOENT',
      retryable: code !== 'ENOENT' && code !== 'EACCES',
    };
  }
}

/**
 * Strip tmux-injected env vars when spawning a tmux child process.
 *
 * If the parent (daemon / worker / cli wrapper) was launched from inside a
 * tmux session, tmux exports `TMUX=<socket-path>,<pid>,<session-id>` and
 * `TMUX_PANE=...` to the environment. Any `tmux` subcommand we run without
 * explicit `-L <socket>` then targets *that* parent server — when the user's
 * terminal tmux is gone (logged out, server killed, /tmp wiped) every
 * subsequent call fails with `error connecting to <stale-socket>`.
 *
 * This affects botmux even when the user's *new* `tmux -V` works fine on the
 * shell, because that test starts from a fresh shell with no stale `TMUX`.
 * The daemon, autostarted via pm2/systemd at login, inherited the original
 * shell's tmux env — `/tmp/tmux-1001/default` in the wild we see — and keeps
 * hammering at it forever.
 *
 * Caller pattern: every execSync / execFileSync / spawnSync / pty.spawn that
 * invokes the `tmux` binary must pass `env: tmuxEnv()` (or `tmuxEnv(opts.env)`
 * when forwarding caller-provided env). TMUX_TMPDIR is intentionally left
 * alone — it just changes the socket directory and is the user's deliberate
 * override if set.
 *
 * tmuxEnv ALSO strips botmux's own session/bot-scoped vars and daemon-side
 * bare creds (isBotmuxManagedTmuxEnvKey): when botmux's first `tmux
 * new-session` boots the server, tmux copies this client env into the server's
 * *global* environment, which then leaks into every co-tenant session on the
 * socket — including the user's own interactive tmux. The pane gets the
 * correct per-session values from the env(1) wrapper injection instead, so
 * this strip is invisible to botmux's own sessions.
 */
const TMUX_PATH_EXTRAS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

function withTmuxSearchPath(pathValue: string | undefined, preferred?: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const part of [...(preferred ? [preferred] : []), ...(pathValue?.split(':') ?? []), ...TMUX_PATH_EXTRAS]) {
    if (!part || seen.has(part)) continue;
    seen.add(part);
    merged.push(part);
  }
  return merged.join(':');
}

/**
 * Environment for inspecting the installed `tmux` binary that NEW servers start
 * from (excludes the temporary `.botmux-server-bin/<pid>` protocol shim, which
 * only exists while an older-vs-newer live server is running).
 */
export function tmuxClientEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned = { ...env };
  // A tmux server snapshots its first client's environment globally. Keep a
  // Trae-started Botmux from seeding the broken attribution hook into every
  // later pane while preserving unrelated user Git config slots.
  scrubTraeGitAttributionEnv(cleaned, () => {});
  // Likewise a core-only service's frozen loopback terminal host: on a shared
  // server every later session, a Feishu one included, would inherit it. Only
  // that exact value and only from such a service — a host a user exported keeps
  // seeding the server as before.
  const frozenHost = CORE_ONLY_FROZEN_LOOPBACK_ENV.WEB_EXTERNAL_HOST;
  if (inheritedFromCoreOnlyService(env) && cleaned.WEB_EXTERNAL_HOST === frozenHost) {
    delete cleaned.WEB_EXTERNAL_HOST;
  }
  // A managed Bash shim is pane-local. The first client otherwise snapshots it
  // into the server's global environment and every co-tenant pane inherits one
  // session's path. Restore the host shell for the client/bootstrap only; the
  // per-pane assignment in buildBotmuxEnvAssignments still supplies the shim.
  if (isCliIdentityPath(cleaned.SHELL)) {
    const original = cliIdentityOriginalShell(cleaned);
    if (original) cleaned.SHELL = original;
    else delete cleaned.SHELL;
  }
  const rest: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(cleaned)) {
    // TMUX/TMUX_PANE would re-target a dead parent server; botmux-managed keys
    // would seed the server's shared global env and leak to co-tenant sessions.
    if (key === 'TMUX' || key === 'TMUX_PANE') continue;
    // The test fence's registry is process-boundary metadata, not a session
    // config value. Private mount/PID-namespace fixtures rely on this exact
    // override reaching the PATH shim; ordinary runs never define it.
    if (key === 'BOTMUX_TMUX_SERVER_LOG' || key === 'BOTMUX_TMUX_FENCE_NAMESPACE_PID') { rest[key] = value; continue; }
    if (isBotmuxManagedTmuxEnvKey(key)) continue;
    rest[key] = value;
  }
  // An earlier tmuxEnv() call may already have prepended botmux's managed
  // tmux dir (workers inherit the daemon's derived PATH). Strip every stale
  // occurrence first, then re-prepend it only when the copy verifies NOW and
  // no fence is active: otherwise a copy that broke after the PATH was first
  // derived (a library removed, a noexec remount), or a fence entered
  // afterwards, would keep shadowing the user's tmux through the inherited
  // PATH entry even though the fresh health check already says not to use it.
  const managedBin = managedTmuxBinDirIfInstalled(undefined, env);
  const inheritedPath = (rest.PATH?.split(':') ?? [])
    .filter(part => part && part !== managedTmuxBinDir() && !isLiveServerTmuxShimDir(part))
    .join(':');
  return {
    ...rest,
    PATH: withTmuxSearchPath(inheritedPath, managedBin),
  };
}

export function tmuxEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clientEnv = tmuxClientEnv(env);
  const candidatePath = clientEnv.PATH ?? '';
  const liveServerBin = liveServerTmuxBinDirIfNewer(candidatePath, env);
  return {
    ...clientEnv,
    // botmux's own prebuilt tmux (installed only by the one-click upgrade on a
    // host whose tmux no package manager owns) wins over whatever else is on
    // PATH, unless an already-running dedicated server is executing an even
    // newer protocol-incompatible tmux binary — so every socket-facing tmux
    // call agrees on a binary that can actually speak to the live server.
    PATH: liveServerBin ? withTmuxSearchPath(candidatePath, liveServerBin) : candidatePath,
  };
}

export interface TmuxGlobalEnvScrubResult {
  /** False means no tmux server answered (or tmux was temporarily unavailable). */
  serverFound: boolean;
  removed: string[];
  /** Existing env keys rewritten, plus repaired server options such as default-shell. */
  updated: string[];
  failed: string[];
}

/** Resolve the user's registered shell without trusting a possibly-shimmed env. */
function defaultShellForTmuxRepair(): string {
  let uid = -1;
  let username = '';
  try { ({ uid, username } = userInfo()); } catch { /* no local account record */ }
  let shell = '';
  if (process.platform === 'darwin' && username) {
    try {
      shell = execFileSync('dscl', ['.', '-read', `/Users/${username}`, 'UserShell'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
      }).match(/UserShell:\s*(\S+)/)?.[1] ?? '';
    } catch { /* try the next local source */ }
  } else if (uid >= 0) {
    try {
      shell = execFileSync('getent', ['passwd', String(uid)], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
      }).trim().split(':')[6]?.trim() ?? '';
    } catch { /* try /etc/passwd below */ }
  }
  if (!shell && uid >= 0) {
    try {
      const line = readFileSync('/etc/passwd', 'utf8').split('\n')
        .find(entry => entry.split(':')[2] === String(uid));
      shell = line?.split(':')[6]?.trim() ?? '';
    } catch { /* no readable passwd file */ }
  }
  // Bun reports $SHELL here rather than getpwuid, which could resurrect the shim.
  if (!shell && !process.versions.bun) {
    try { shell = userInfo().shell?.trim() ?? ''; } catch { /* use /bin/sh */ }
  }
  return shell && isExecutable(shell) ? shell : '/bin/sh';
}

const SAFE_TMUX_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_TMUX_OUTPUT_PATH_RE = /[\x00-\x1f\x7f']/;
const SAFE_TMUX_PROBE_SOCKET_NAME_RE = /^bmx-probe-[A-Za-z0-9_-]+$/;

/**
 * Build the `tmux run-shell` command that reads a server-global environment
 * variable byte-exact into a private file.
 *
 * Security invariants:
 * - Only strict shell-safe variable names are interpolated.
 * - Control characters and single quotes in `outputPath` are rejected so the
 *   single-quoted redirection target cannot break out of shell quoting.
 * - Every `#` in `outputPath` is escaped to `##` because `tmux run-shell`
 *   expands tmux format sequences (`#{...}`, `#(...)`, `#X`) before invoking
 *   `/bin/sh -c`.
 * - `umask 077; set -C;` forces `0600` creation mode and refuses to clobber
 *   any pre-existing file or symlink.
 */
export function buildTmuxExactEnvReadCommand(name: string, outputPath: string): string | undefined {
  if (!SAFE_TMUX_ENV_NAME_RE.test(name)) return undefined;
  if (!outputPath || UNSAFE_TMUX_OUTPUT_PATH_RE.test(outputPath)) return undefined;
  const escapedPath = outputPath.replace(/#/g, '##');
  return `umask 077; set -C; printf %s "$${name}" | base64 | tr -d '\\n' > '${escapedPath}'`;
}

/**
 * Read a regular file without following symlinks on the final path component.
 * Uses `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstatSync(fd).isFile()` + owner
 * uid check so a swapped symlink, directory, FIFO, or foreign file is refused.
 */
export function readRegularFileNoFollow(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    const flags = fsConstants.O_RDONLY
      | (fsConstants.O_NOFOLLOW ?? 0)
      | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const expectedUid = process.geteuid?.() ?? process.getuid?.();
    if (expectedUid !== undefined && stat.uid !== expectedUid) return undefined;
    return readFileSync(fd, 'utf-8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/**
 * Remove botmux-managed values from an already-running tmux server's global
 * environment. This repairs servers started by pre-isolation botmux builds,
 * including a user-owned server that survives while no bmx-* session exists.
 * Running panes keep their process environments; only future panes inherit the
 * cleaned table.
 *
 * socketName exists for isolated tests. Production intentionally targets the
 * default server after tmuxEnv() strips a possibly-stale parent $TMUX pointer.
 */
export function scrubTmuxServerGlobalEnv(socketName?: string): TmuxGlobalEnvScrubResult {
  const socketArgs = socketName ? ['-L', socketName] : [];
  let output: string;
  try {
    output = execFileSync('tmux', [...socketArgs, 'show-environment', '-g'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      env: tmuxEnv(),
    });
  } catch {
    return { serverFound: false, removed: [], updated: [], failed: [] };
  }
  if (typeof output !== 'string') {
    return { serverFound: false, removed: [], updated: [], failed: [] };
  }

  const lines = output.split('\n');
  const names = lines
    // `show-environment -g` prints `NAME=value`, or `-NAME` for an explicitly
    // removed entry. Take the name in both shapes.
    .map(line => (line.startsWith('-') ? line.slice(1) : line.split('=', 1)[0]).trim())
    .filter(name => name.length > 0 && isBotmuxManagedTmuxServerGlobalEnvKey(name));

  // Dynamic Git config cannot be classified by key alone: GIT_CONFIG_COUNT
  // and numbered slots are legitimate user channels. Reconstruct the server
  // table, filter only Trae's commit-attribution entry, then apply the exact
  // key-level delta (unset removed slots, rewrite retained/reindexed slots).
  const serverEnv: NodeJS.ProcessEnv = {};
  for (const line of lines) {
    if (!line || line.startsWith('-')) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    serverEnv[line.slice(0, separator)] = line.slice(separator + 1);
  }
  // A server booted by an affected build may already hold one session's shim.
  // No ORIG_SHELL survives in this shared table, so remove only the value that
  // is recognizably ours; an ordinary user SHELL must remain untouched.
  if (isCliIdentityPath(serverEnv.SHELL)) names.push('SHELL');
  // tmux also captures the boot client's SHELL in default-shell. Check it on
  // every scrub, independently of whether the environment value still exists.
  let managedDefaultShell = false;
  let defaultShellReadFailed = false;
  try {
    const defaultShell = execFileSync('tmux', [...socketArgs, 'show-options', '-gv', 'default-shell'], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, env: tmuxEnv(),
    }).trim();
    managedDefaultShell = isCliIdentityPath(defaultShell);
  } catch {
    defaultShellReadFailed = true;
  }
  // `show-environment` is LOSSY: values render through the CLIENT locale
  // (non-ASCII becomes '_' under C — which is what the fleet daemons actually
  // run with, they carry no LANG/LC_*) and the loop above cuts a multi-line
  // value at its first continuation line. Writing such a value back silently
  // rewrites the user's own git config: a CJK user.name becomes '____', and a
  // multi-line credential.helper is truncated into a script that no longer
  // parses. So the values we are about to filter/reindex are re-read
  // byte-exact out of the server's own environment.
  //
  // `tmux run-shell` executes in the server (synchronously) so the value never
  // passes through the renderer. Each scrub allocates a private `0o700` temp
  // directory with random filenames, enforces `umask 077; set -C;` inside
  // `run-shell`, escapes `#` to block tmux format-expansion injection, reads
  // with `O_NOFOLLOW` + `fstatSync(fd).isFile()`, and destroys the whole
  // directory in `finally` so even a timed-out `run-shell` cannot leave behind
  // a world-readable credential file.
  //
  // Only pay for the byte-exact reads when the rendered table actually names a
  // Trae hook. Without one this function must stay a no-op: a plain `git
  // config` in the user's own tmux server costs zero extra tmux round-trips.
  // The hook path itself is always ASCII, so a rendered match cannot be a
  // locale artifact.
  const maybeTrae = Object.keys(serverEnv).some(key =>
    /^(?:GIT_CONFIG_|TRAE_GIT_ATTRIBUTION_)/.test(key) && TRAE_GIT_ATTRIBUTION_PATH_RE.test(String(serverEnv[key])));
  // Fail CLOSED. A value we could not read byte-exact (run-shell unavailable,
  // base64/tr missing from the server's PATH, timeout) must never be written
  // back from the rendered copy — that is exactly the corruption this block
  // exists to prevent. If any Git-channel value is unreadable, leave the whole
  // Git/attribution group untouched and report it: a stale Trae hook is loud
  // (`fatal: ref updates aborted by hook`) and recoverable, while a silently
  // rewritten credential helper or user.name is neither. The other boundaries
  // (tmuxEnv for a new server, redactChildEnv for CLI children) still clean
  // their own copies in that case.
  let gitValuesUnreadable = false;
  if (maybeTrae) {
    let exactReadDir: string | undefined;
    try {
      exactReadDir = mkdtempSync(join(tmpdir(), 'bmx-tmux-env-'));
      chmodSync(exactReadDir, 0o700);
      const exactValue = (name: string): string | undefined => {
        const tmpFile = join(exactReadDir!, randomBytes(12).toString('hex'));
        const cmd = buildTmuxExactEnvReadCommand(name, tmpFile);
        if (!cmd) return undefined;
        try {
          execFileSync('tmux', [...socketArgs, 'run-shell', cmd], {
            stdio: 'ignore', timeout: 2000, env: tmuxEnv(),
          });
          const raw = readRegularFileNoFollow(tmpFile);
          if (raw === undefined) return undefined;
          const encoded = raw.trim();
          // An empty read cannot be told apart from an absent variable; report
          // "no exact read" so the caller keeps the rendered value instead of
          // blanking a real one.
          return encoded ? Buffer.from(encoded, 'base64').toString('utf-8') : undefined;
        } catch {
          return undefined;
        } finally {
          try { rmSync(tmpFile, { force: true }); } catch { /* best effort */ }
        }
      };

      for (const key of Object.keys(serverEnv)) {
        // TRAE_GIT_ATTRIBUTION_* keys are only ever deleted, so they need no value.
        if (!/^GIT_CONFIG_/.test(key)) continue;
        const exact = exactValue(key);
        if (exact === undefined) gitValuesUnreadable = true;
        else serverEnv[key] = exact;
      }
    } catch {
      gitValuesUnreadable = true;
    } finally {
      if (exactReadDir) {
        try { rmSync(exactReadDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
  }
  const unsafeGitKeys = gitValuesUnreadable
    ? new Set(Object.keys(serverEnv).filter(key => /^(?:GIT_CONFIG_|TRAE_GIT_ATTRIBUTION_)/.test(key)))
    : new Set<string>();
  const cleanedServerEnv = { ...serverEnv };
  const gitScrub = unsafeGitKeys.size > 0
    ? { changedKeys: [] as string[], warnings: [] as string[] }
    : scrubTraeGitAttributionEnv(cleanedServerEnv, () => {});
  const gitChanges = new Map(gitScrub.changedKeys.map(key => [key, cleanedServerEnv[key]]));
  if (gitScrub.changedKeys.length > 0) {
    // GIT_CONFIG_{COUNT,KEY_n,VALUE_n} also belong to Botmux's per-turn
    // identity channel, so the generic server scrub normally removes them all.
    // Once the Trae filter has deliberately preserved/reindexed ordinary slots,
    // promote the complete cleaned structure into the delta; otherwise an
    // unchanged retained slot would be removed by the generic pass while its
    // rewritten COUNT survived, leaving a discontinuous Git config contract.
    for (const key of new Set([...Object.keys(serverEnv), ...Object.keys(cleanedServerEnv)])) {
      if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(key)
        || key.startsWith('TRAE_GIT_ATTRIBUTION_')) {
        // Re-publishing an unchanged key is NOT a no-op: its value may have
        // been read through the lossy renderer, so only COUNT (whose set-vs-
        // unset structure must be republished) and genuinely changed keys are
        // written.
        if (key !== 'GIT_CONFIG_COUNT' && serverEnv[key] === cleanedServerEnv[key]) continue;
        gitChanges.set(key, cleanedServerEnv[key]);
      }
    }
  }

  const removed: string[] = [];
  const updated: string[] = [];
  // Keys deliberately left untouched because their exact value was unreadable.
  // Reported through `failed` (the daemon already logs that) so the degraded
  // condition is observable rather than silent.
  const failed: string[] = [...unsafeGitKeys, ...(defaultShellReadFailed ? ['default-shell'] : [])];
  for (const name of new Set([...names, ...gitChanges.keys()])) {
    if (unsafeGitKeys.has(name)) continue;
    try {
      const replacement = gitChanges.get(name);
      const args = replacement === undefined
        ? [...socketArgs, 'set-environment', '-g', '-u', name]
        : [...socketArgs, 'set-environment', '-g', name, replacement];
      execFileSync('tmux', args, {
        stdio: 'ignore',
        timeout: 2000,
        env: tmuxEnv(),
      });
      if (replacement === undefined) removed.push(name);
      else updated.push(name);
    } catch {
      // Keep the exact failed key observable to callers without exposing its
      // (potentially sensitive) old value in logs.
      failed.push(name);
    }
  }
  if (managedDefaultShell) {
    try {
      execFileSync('tmux', [...socketArgs, 'set-option', '-g', 'default-shell', defaultShellForTmuxRepair()], {
        stdio: 'ignore', timeout: 2000, env: tmuxEnv(),
      });
      updated.push('default-shell');
    } catch {
      failed.push('default-shell');
    }
  }
  return { serverFound: true, removed, updated, failed };
}

/**
 * Safely remove a disposable probe socket created by `probeTmuxFunctional`.
 *
 * Refuses path traversal or non-probe names, refuses a symlinked, foreign-owned,
 * or world-writable `tmux-<uid>` directory, and only unlinks an entry whose own
 * `lstat` proves it is a Unix domain socket owned by the current user (never a
 * symlink, regular file, or directory).
 */
export function cleanupTmuxProbeSocket(sockName: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!SAFE_TMUX_PROBE_SOCKET_NAME_RE.test(sockName)) return false;
  if (typeof process.getuid !== 'function') return false;

  const uid = process.getuid();
  // The probe socket lives where tmux put it: the root tmux itself resolved
  // (a $TMUX_TMPDIR that is not an existing directory falls back to /tmp).
  const root = resolveTmuxSocketRoot(env);
  const socketDir = join(root, `tmux-${uid}`);
  const socketPath = tmuxSocketPathIn(root, uid, sockName);
  if (dirname(socketPath) !== socketDir || basename(socketPath) !== sockName) return false;

  try {
    const dirStat = lstatSync(socketDir);
    if (
      !dirStat.isDirectory()
      || dirStat.isSymbolicLink()
      || dirStat.uid !== uid
      || (dirStat.mode & 0o002) !== 0
    ) {
      return false;
    }
    const sockStat = lstatSync(socketPath);
    if (!sockStat.isSocket() || sockStat.isSymbolicLink() || sockStat.uid !== uid) {
      return false;
    }
    unlinkSync(socketPath);
    return true;
  } catch {
    // Best-effort: some tmux builds unlink the socket themselves.
    return false;
  }
}

/**
 * Functional tmux probe — actually starts a tmux server and tears it down.
 *
 * `tmux -V` only checks the binary, not whether tmux can create a socket and
 * fork a session. Real-world failures we've seen: (1) /tmp owned by another
 * user, (2) broken ~/.tmux.conf, (3) the binary is a libc-mismatched dynamic
 * link, (4) tmux 1.x on minimal images missing libevent. All of those make
 * `tmux -V` succeed but every `new-session` / `attach-session` fail, which
 * floods daemon-error.log and leaves the worker with no working backend.
 *
 * Uses a unique `-L <socket-name>` so the probe never clobbers an existing
 * user tmux server. Stderr is captured (not inherited) so the failure
 * reason can surface in the bootstrap warning without spilling onto the
 * user's terminal.
 */
export function probeTmuxFunctional(): TmuxFunctionalProbe {
  const versionProbe = probeTmuxVersion();
  if (!versionProbe.ok) return versionProbe;
  const version = versionProbe.version;
  const sockName = `bmx-probe-${process.pid}-${randomBytes(8).toString('base64url')}`;
  const probeEnv = tmuxEnv();
  // env: probeEnv — without this, if the daemon inherited TMUX from a tmux
  // session that has since died, this probe would target the dead server
  // (despite the `-L` flag tmux still walks $TMUX in some 2.x paths during
  // startup) and report "ok: false" even on a perfectly healthy install.
  try {
    const run = spawnSync('tmux', ['-L', sockName, 'new-session', '-d', '-s', 'probe', 'true'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: TMUX_FUNCTIONAL_PROBE_TIMEOUT_MS,
      env: probeEnv,
    });
    if (run.status !== 0) {
      return {
        ok: false,
        reason: childFailureReason('tmux new-session', run, TMUX_FUNCTIONAL_PROBE_TIMEOUT_MS),
        binaryPresent: true,
        retryable: (run.error as NodeJS.ErrnoException | undefined)?.code !== 'EACCES',
        version,
      };
    }
    return { ok: true, version };
  } finally {
    // Tear down the probe server and remove the socket file. Some platforms leave
    // bmx-probe-* sockets behind after the server exits; thousands of stale
    // entries make later probe storms slower and easier to time out.
    spawnSync('tmux', ['-L', sockName, 'kill-server'], {
      stdio: 'ignore',
      timeout: TMUX_PROBE_CLEANUP_TIMEOUT_MS,
      env: probeEnv,
    });
    cleanupTmuxProbeSocket(sockName, probeEnv);
  }
}

/**
 * Worker-side gate probe with a short exponential backoff. A daemon restart can
 * wake many worker processes at once; if the host is briefly under fd/process
 * pressure, one failed spawn must not immediately become a user-facing hard
 * gate. The retries stay local to the worker and callers should still stagger
 * their restart path so all workers do not retry in lockstep.
 */
export function probeTmuxFunctionalWithRetry(opts: { attempts?: number; baseDelayMs?: number } = {}): TmuxFunctionalProbe {
  const attempts = Math.max(1, Math.floor(opts.attempts ?? 3));
  const baseDelayMs = Math.max(0, Math.floor(opts.baseDelayMs ?? 150));
  let result = probeTmuxFunctional();
  let completed = 1;

  while (!result.ok && result.retryable && completed < attempts) {
    const backoff = baseDelayMs * (2 ** (completed - 1));
    const jitter = baseDelayMs > 0 ? Math.floor(Math.random() * baseDelayMs) : 0;
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, backoff + jitter);
    } catch { /* SharedArrayBuffer unavailable: retry immediately */ }
    result = probeTmuxFunctional();
    completed += 1;
  }

  if (!result.ok && completed > 1) {
    return { ...result, reason: `${result.reason}（已退避重试 ${completed - 1} 次）` };
  }
  return result;
}

/** Wrap a system command with the appropriate sudo prefix for the current
 *  platform context, or return undefined if we cannot escalate (no
 *  passwordless sudo and no TTY to prompt on). */
function sudoPrefix(cmd: string[], info: PlatformInfo): string[] | undefined {
  if (info.isRoot) return cmd;
  if (info.passwordlessSudo) return ['sudo', '-n', ...cmd];
  if (info.hasTty) return ['sudo', ...cmd];
  return undefined;
}

/** Build the install argv for a given package manager. Pure: returns argv[]
 *  ready for spawnSync, no side effects. Returns undefined if escalation
 *  isn't possible. */
export function buildInstallArgv(pm: PackageManager, pkg: string, info: PlatformInfo): string[] | undefined {
  switch (pm) {
    case 'brew':    return ['brew', 'install', pkg];
    case 'conda':   return ['conda', 'install', '-y', '-c', 'conda-forge', pkg];
    case 'apt':     return sudoPrefix(['apt-get', 'install', '-y', pkg], info);
    case 'dnf':     return sudoPrefix(['dnf', 'install', '-y', pkg], info);
    case 'yum':     return sudoPrefix(['yum', 'install', '-y', pkg], info);
    case 'pacman':  return sudoPrefix(['pacman', '-S', '--noconfirm', pkg], info);
    case 'apk':     return sudoPrefix(['apk', 'add', pkg], info);
    case 'zypper':  return sudoPrefix(['zypper', 'install', '-y', pkg], info);
    case 'unknown': return undefined;
  }
}

/**
 * Wrap a privileged command for a NON-interactive caller (the daemon has no
 * TTY, so a password prompt can never be answered): root runs it as is,
 * NOPASSWD sudo gets `sudo -n`, anything else is undefined (= tell the owner
 * the command instead of running it).
 */
export function nonInteractivePrivilegedArgv(cmd: string[], info: PlatformInfo): string[] | undefined {
  return sudoPrefix(cmd, { ...info, hasTty: false });
}

/**
 * argv that UPGRADES an already-installed tmux with the package manager that
 * owns it. Differs from buildInstallArgv on purpose: `brew install` / `dnf
 * install` are no-ops for an installed package. `aptVersion` pins the exact
 * Debian version the caller selected (it may live in `*-backports`, which
 * apt's default pin never picks on its own). Pure; undefined when the
 * privileged managers cannot run without a password prompt.
 */
export function buildTmuxUpgradeArgv(
  pm: PackageManager,
  info: PlatformInfo,
  opts: { aptVersion?: string; condaPrefix?: string; condaBin?: string; minVersion?: string } = {},
): string[] | undefined {
  switch (pm) {
    case 'brew': return ['brew', 'upgrade', 'tmux'];
    case 'conda': return [
      opts.condaBin ?? 'conda', 'install', '-y',
      ...(opts.condaPrefix ? ['-p', opts.condaPrefix] : []),
      '-c', 'conda-forge',
      opts.minVersion ? `tmux>=${opts.minVersion}` : 'tmux',
    ];
    case 'apt': return nonInteractivePrivilegedArgv(
      ['apt-get', 'install', '-y', '--no-install-recommends', opts.aptVersion ? `tmux=${opts.aptVersion}` : 'tmux'],
      info,
    );
    case 'dnf': return nonInteractivePrivilegedArgv(['dnf', 'upgrade', '-y', 'tmux'], info);
    case 'yum': return nonInteractivePrivilegedArgv(['yum', 'update', '-y', 'tmux'], info);
    case 'pacman': return nonInteractivePrivilegedArgv(['pacman', '-S', '--noconfirm', '--needed', 'tmux'], info);
    case 'apk': return nonInteractivePrivilegedArgv(['apk', 'add', '--upgrade', 'tmux'], info);
    case 'zypper': return nonInteractivePrivilegedArgv(['zypper', '--non-interactive', 'update', 'tmux'], info);
    case 'unknown': return undefined;
  }
}

/** apt-get specifically needs an updated package list on minimal images
 *  before the install will find tmux. This is NOT part of buildInstallArgv
 *  (which is pure) — it runs once just before the apt install attempt.
 *  Failure here is non-fatal; the actual install will fail loudly if it
 *  can't find the package. */
export interface EnsureTmuxOptions {
  /** Suppress stdout logs and child installer stdio inheritance (required for `--json` CLI callers). */
  quiet?: boolean;
  installTimeoutMs?: number;
  aptUpdateTimeoutMs?: number;
}

export function aptUpdateBeforeInstall(
  info: PlatformInfo,
  opts?: { quiet?: boolean; timeoutMs?: number },
): void {
  const argv = sudoPrefix(['apt-get', 'update'], info);
  if (!argv) return;
  try {
    spawnSync(argv[0]!, argv.slice(1), {
      stdio: opts?.quiet ? 'ignore' : 'inherit',
      timeout: opts?.timeoutMs ?? 120_000,
    });
  } catch { /* best-effort */ }
}

/** Suggest the manual command we'd have run, for the failure message. */
export function suggestManualCommand(pm: PackageManager, pkg: string): string {
  switch (pm) {
    case 'brew': return `brew install ${pkg}`;
    case 'conda': return `conda install -y -c conda-forge ${pkg}`;
    case 'apt': return `sudo apt-get update && sudo apt-get install -y ${pkg}`;
    case 'dnf': return `sudo dnf install -y ${pkg}`;
    case 'yum': return `sudo yum install -y ${pkg}`;
    case 'pacman': return `sudo pacman -S --noconfirm ${pkg}`;
    case 'apk': return `sudo apk add ${pkg}`;
    case 'zypper': return `sudo zypper install -y ${pkg}`;
    default: return `(请手动安装 ${pkg})`;
  }
}

export function runInstall(
  argv: string[],
  opts?: { quiet?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv },
): boolean {
  const result = spawnSync(argv[0]!, argv.slice(1), {
    stdio: opts?.quiet ? 'ignore' : 'inherit',
    timeout: opts?.timeoutMs ?? 10 * 60_000, // 10 min — apt-get on slow networks
    ...(opts?.env ? { env: opts.env } : {}),
  });
  return result.status === 0;
}

export async function ensureTmux(info?: PlatformInfo, opts?: EnsureTmuxOptions): Promise<TmuxResult> {
  // Step 1: already installed AND functional?
  // Run BEFORE detectPlatform() so healthy hosts skip command-v / sudo -n probing.
  // `tmux -V` alone is not enough — see probeTmuxFunctional jsdoc for the
  // failure modes (broken /tmp perms / bad ~/.tmux.conf / mismatched libs)
  // that pass -V but fail every actual tmux command.
  const initialProbe = probeTmuxFunctional();
  if (initialProbe.ok) {
    return { installed: true, version: initialProbe.version, freshInstall: false, binaryPresent: true };
  }

  // Only an authoritative ENOENT should enter the installer path. A timeout,
  // EMFILE or permission failure is not evidence that PATH is missing; surface
  // the real probe reason and let the per-session gate retry later.
  if (initialProbe.binaryPresent) {
    return {
      installed: false,
      freshInstall: false,
      binaryPresent: true,
      version: initialProbe.version,
      reason: initialProbe.version
        ? `${initialProbe.version} 已安装但启动 server 失败：${initialProbe.reason}`
        : initialProbe.reason,
      manualCommand: '排查 ~/.tmux.conf / /tmp 权限 / libevent 依赖后再试',
    };
  }

  const platform = info ?? detectPlatform();
  const quiet = opts?.quiet === true;
  if (!quiet) console.log('⚠️  tmux 未检测到，正在安装...');

  // Step 2..4: walk the package-manager preference list.
  const tried: string[] = [];
  for (const pm of platform.packageManagers) {
    if (pm === 'unknown') continue;
    const argv = buildInstallArgv(pm, 'tmux', platform);
    if (!argv) {
      tried.push(`${pm}（跳过：当前用户无 sudo 且无 TTY）`);
      continue;
    }
    if (pm === 'apt') {
      aptUpdateBeforeInstall(platform, { quiet, timeoutMs: opts?.aptUpdateTimeoutMs });
    }
    if (!quiet) console.log(`   尝试 ${pm}: ${argv.join(' ')}`);
    const installEnv = pm === 'brew'
      ? { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1' }
      : undefined;
    if (runInstall(argv, { quiet, timeoutMs: opts?.installTimeoutMs, env: installEnv })) {
      const postInstall = probeTmuxFunctional();
      if (postInstall.ok) {
        if (!quiet) console.log(`✅ tmux ${postInstall.version} 安装完成 (via ${pm})`);
        return { installed: true, version: postInstall.version, freshInstall: true, strategy: pm, binaryPresent: true };
      }
      tried.push(`${pm}（装上了但 server 起不来：${postInstall.reason}）`);
    } else {
      tried.push(`${pm}（命令返回非零）`);
    }
  }

  // Build a useful failure message with the most relevant manual command.
  const preferred = platform.packageManagers.find(p => p !== 'unknown') ?? 'unknown';
  const manual = suggestManualCommand(preferred, 'tmux');
  const reasonLines = [
    '自动安装 tmux 失败',
    '已尝试：',
    ...tried.map(t => `  - ${t}`),
  ];
  if (platform.os === 'darwin' && !platform.packageManagers.includes('brew')) {
    reasonLines.push('macOS 推荐先安装 Homebrew：/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"');
  }
  if (!platform.hasTty && !platform.isRoot && !platform.passwordlessSudo && platform.os === 'linux') {
    reasonLines.push('提示：当前不是交互式 TTY 且 sudo 需要密码，systemd/pm2 自启下无法弹密码 — 先在 shell 跑一次 `botmux start`，或配置 NOPASSWD sudoers。');
  }
  const finalVersionProbe = probeTmuxVersion();
  return {
    installed: false,
    freshInstall: false,
    // An install attempt may have landed the binary even though the server
    // probe still fails — re-check PATH so the start-gate doesn't treat a
    // present-but-broken tmux as "genuinely absent".
    binaryPresent: finalVersionProbe.ok || finalVersionProbe.binaryPresent,
    reason: reasonLines.join('\n'),
    manualCommand: manual,
  };
}
