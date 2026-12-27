import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import type { SessionProbe } from './types.js';
import { probeTmuxFunctional, scrubTmuxServerGlobalEnv, tmuxEnv, getTmuxVersionCached, tmuxVersionAtLeast } from '../../setup/ensure-tmux.js';
import { ANTIGRAVITY_OSC7501_TRANSPORT_ENV_KEYS, ANTIGRAVITY_FILE_TOKEN_TRANSPORT_ENV_KEYS, ATOMCODE_HOME_TRANSPORT_ENV_KEYS, CLAUDE_ADVISOR_TRANSPORT_ENV_KEYS, QODER_CONFIG_DIR_TRANSPORT_ENV_KEYS, BOTMUX_INJECTED_ENV_KEYS, CA_BUNDLE_ENV_KEYS, GIT_CONFIG_PAIR_ENV_KEY, GIT_CONFIG_PAIR_ENV_SHELL_PATTERN, isCliIdentityPath, PROXY_ENV_KEYS, REDACTED_CHILD_ENV_KEYS, SESSION_TEMP_ENV_KEYS, WORKFLOW_WORKER_ENV_KEYS } from '../../utils/child-env.js';
import { sanitizePerBotEnv } from '../../core/per-bot-env.js';
import { sessionEnvUnsetFlags, trustedSessionEnvUnsetFlags } from '../../core/session-env.js';
import { logger } from '../../utils/logger.js';
import { isExecutable } from '../../utils/executable.js';
import { PROCESS_TABLE_MAX_BUFFER } from '../../utils/exec-limits.js';
import { tmuxSocketArgs } from './tmux-socket.js';
import { resolveTmuxSocketRoot, tmuxSocketPathIn } from './tmux-socket-root.js';
import { createTmuxBootGate } from './tmux-anti-fork.js';

/**
 * `unset KEY KEY ...` clause spliced into the shell wrapper before exec. The
 * new tmux pane inherits the tmux *server's* global environment, which the
 * client env can't override — so if the server was ever started with stale
 * botmux routing/profile values or bare LARK_APP_* creds in scope, those values
 * reach the CLI. Unsetting the complete managed allowlist in the wrapper shell
 * removes them for this pane only before current values are re-injected. Key
 * names are fixed identifiers — no shell-escaping needed.
 */
const PANE_ENV_UNSET_KEYS = [...new Set([
  ...REDACTED_CHILD_ENV_KEYS,
  ...BOTMUX_INJECTED_ENV_KEYS,
])];
// Double quotes, not single: the whole wrapper is embedded by callers inside a
// single-quoted shell word, so an embedded single quote would truncate it.
//
// The ambient numbered pairs are collected at RUNTIME (their indices are not a
// fixed 0..2 — nested CLIs and hooks share GIT_CONFIG_COUNT as an accumulator)
// and unset name by name. The names arrive one per line from sed; they must
// NOT be consumed via an unquoted command substitution because that relies on
// field splitting, which depends on the caller's IFS (set freely in rc files)
// and, under zsh, never happens at all — a non-splitting multi-word argument
// makes zsh's special builtin `unset` abort the wrapper before the CLI starts.
// A here-document feeds `read` line by line in every POSIX shell regardless of
// IFS; the braces group the prelude for use in an && chain. Note the closing
// brace must begin the line after the heredoc delimiter with no leading `;`
// (dash rejects a `;` as the first token after a heredoc).
const GIT_CONFIG_PAIR_ENV_NAMES_SED = `/usr/bin/env | sed -nE "s/^(${GIT_CONFIG_PAIR_ENV_SHELL_PATTERN})=.*/\\1/p"`;
const PANE_ENV_UNSET_CLAUSE = `{ unset ${PANE_ENV_UNSET_KEYS.join(' ')}; while IFS= read -r __botmux_git_cfg_name; do if [ -n "$__botmux_git_cfg_name" ]; then unset "$__botmux_git_cfg_name"; fi; done <<__BOTMUX_GIT_CONFIG__
$(${GIT_CONFIG_PAIR_ENV_NAMES_SED})
__BOTMUX_GIT_CONFIG__
}`;
// Fish splits command-substitution output on $IFS (newline by default, but a
// user rcfile may set IFS to "" / ":"), so force the newline for the
// collection loop and restore the previous value afterwards. The names arrive
// one per line from sed and only ever match [A-Z0-9_], so referencing the
// loop variable is sufficient.
const FISH_PANE_ENV_UNSET_CLAUSE = `set -e ${PANE_ENV_UNSET_KEYS.join(' ')}; set -l __botmux_git_ifs $IFS; set IFS \\n; for __botmux_git_cfg_name in (${GIT_CONFIG_PAIR_ENV_NAMES_SED}); set -e "$__botmux_git_cfg_name"; end; set IFS $__botmux_git_ifs`;

/**
 * Prefix a tmux target session name with `=` for exact matching, preventing
 * tmux's default prefix/fnmatch matching from accidentally hitting sibling
 * sessions. Idempotent and preserves explicit tmux IDs (`$session`, `%pane`,
 * `@window`) or targets that already carry `=`.
 */
export function exactTmuxTarget(target: string): string {
  return /^[=$%@]/.test(target) ? target : `=${target}`;
}

/**
 * Exact session target for tmux commands whose `-t` takes a target-window or
 * target-pane (`set-option`, `display-message`). In tmux's target grammar,
 * `=<name>` without a trailing `:` is parsed as a window name rather than a
 * session name; appending `:` addresses the exact session's active window/pane
 * while still rejecting prefix/fnmatch matches against sibling sessions.
 */
export function exactTmuxPaneTarget(target: string): string {
  if (/^[$%@]/.test(target)) return target;
  const exact = exactTmuxTarget(target);
  return exact.includes(':') ? exact : `${exact}:`;
}

/** Guard so the fallback self-heal runs at most once in this worker process. */
let serverGlobalEnvScrubbed = false;

/**
 * True when a tmux client's stderr reports a CONNECTION-level failure — the
 * client never got an answer from the shared server, so the error proves
 * nothing about any particular session/pane:
 *   - "error connecting to <socket> (Connection refused)" — Linux fails
 *     unix-socket connect() with an INSTANT clean ECONNREFUSED when the
 *     server's accept backlog overflows. A busy-but-alive server (stalled a
 *     couple of seconds under load while hundreds of workers probe it every
 *     second) mass-produces exactly this error.
 *   - "error connecting to <socket> (No such file or directory)" — socket file
 *     missing (server down, or the file was cleaned from /tmp under a live
 *     server).
 *   - "lost server" / "server exited unexpectedly" — the connection died
 *     mid-command.
 *
 * Probes must classify these as 'unknown', NEVER as an authoritative
 * 'missing': on 2026-08-20 a few seconds of backlog overflow on the default
 * server made every worker's liveness probe read clean-exit "error connecting"
 * as "pane gone", and the daemon tore down / force-FRESHed dozens of live
 * sessions across all bots simultaneously.
 *
 * Deliberately NOT matched: "no server running on <socket>" — the client did
 * determine that no server owns the socket, and a not-running server provably
 * has no sessions, so that one stays an authoritative 'missing'.
 */
export function isTmuxServerLevelErrorText(stderrText: string): boolean {
  return /error connecting to|lost server|server exited unexpectedly/i.test(stderrText);
}

export type TmuxCaptureErrorKind = 'server-unreachable' | 'no-server' | 'pane-missing' | 'timeout' | 'unknown';

/** Classify capture failures without turning them into a liveness verdict. The
 * lifecycle watcher makes the actual death decision; capture only gets the same
 * error vocabulary so operators can see which part of the frame pipeline is
 * failing and whether it matches the watcher's last probe. */
export function classifyTmuxCaptureError(err: unknown): { kind: TmuxCaptureErrorKind; detail: string } {
  const anyErr = err as any;
  // execFile({ timeout, killSignal: 'SIGKILL' }) reports code:null on both Node
  // and Bun. Capture never kills its child for any other reason, so this is the
  // asynchronous counterpart of execSync's ETIMEDOUT shape.
  if (isExecTimeoutError(err) || (anyErr?.killed === true && anyErr?.signal === 'SIGKILL')) {
    return { kind: 'timeout', detail: 'capture deadline exceeded' };
  }
  const stderr = String(anyErr?.stderr ?? '').trim();
  if (isTmuxServerLevelErrorText(stderr)) return { kind: 'server-unreachable', detail: stderr || 'tmux connection failed' };
  if (/no server running/i.test(stderr)) return { kind: 'no-server', detail: stderr };
  if (/can't find pane|no such pane|session not found|no such session/i.test(stderr)) {
    return { kind: 'pane-missing', detail: stderr };
  }
  return {
    kind: 'unknown',
    detail: stderr || String(anyErr?.code ?? anyErr?.message ?? 'unknown capture failure'),
  };
}

/**
 * True when the connection failure is specifically "the socket file does not
 * exist" (ENOENT on connect). This is still a server-level error (see
 * {@link isTmuxServerLevelErrorText}) — on its own it cannot tell "no server at
 * all" from "a live server whose socket was cleaned from /tmp" — but it is the
 * ONLY shape a cold machine produces: a reboot wipes /tmp (macOS /private/tmp,
 * Linux tmpfs / boot-time tmpfiles), so before anything has started a server
 * every probe reads exactly this. A server that merely exited leaves its socket
 * file behind and reads "no server running" instead.
 */
export function isTmuxSocketMissingErrorText(stderrText: string): boolean {
  return /error connecting to .*\(No such file or directory\)/i.test(stderrText);
}

/**
 * Evidence that NO tmux process (server or client) of the current user is
 * visible. Used ONLY by {@link TmuxBackend.serverAbsentOnColdMachine} to break the
 * read-isolation cold-start tie; it is a heuristic (a renamed tmux binary or a
 * server in another PID namespace is invisible to it), so it must never feed
 * the general probeSession that kill-verify / close / wake paths consume.
 *
 * Deliberately coarse and fail-closed:
 *   - matches ANY tmux process of this uid (any socket, client or server), so a
 *     live server whose socket was deleted is never missed, whatever its argv
 *     or proctitle looks like on this platform;
 *   - returns false (⇒ caller stays 'unknown') whenever `ps` fails, times out,
 *     prints nothing parseable, or the uid is unavailable.
 * A concurrent sibling probe's short-lived client can make this false — that
 * only keeps today's 'unknown', the safe direction.
 */
export function noTmuxProcessForCurrentUser(): boolean {
  // Both real and effective uid: a setuid launcher must not let a server owned
  // by the other one slip past the comparison.
  const uids = new Set<number>();
  if (typeof process.getuid === 'function') uids.add(process.getuid());
  if (typeof process.geteuid === 'function') uids.add(process.geteuid());
  if (uids.size === 0) return false;
  let out: string;
  try {
    out = execFileSync('ps', ['-A', '-o', 'uid=,comm='], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      maxBuffer: PROCESS_TABLE_MAX_BUFFER,
    });
  } catch {
    return false;
  }
  if (typeof out !== 'string') return false;
  let rows = 0;
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    rows++;
    if (!uids.has(Number(m[1]))) continue;
    // Prefix, not equality: on Linux tmux renames its threads via
    // prctl(PR_SET_NAME) ("tmux: server", "tmux: client"); macOS keeps "tmux"
    // (or the full path). Over-matching only keeps 'unknown'.
    if (basename(m[2]!).startsWith('tmux')) return false;
  }
  // `ps -A` always lists at least this process itself; zero parseable rows
  // means the output format is not what we expect — no evidence either way.
  return rows > 0;
}

/**
 * True when a thrown exec*Sync error represents the caller's own `timeout`
 * deadline firing — regardless of the exit-status shape Node attached.
 *
 * Node reports a spawnSync timeout as `error.code === 'ETIMEDOUT'` while ALSO
 * reporting whatever the child managed to do around the kill. Normally the
 * child dies from the kill signal (`status: null, signal: 'SIGTERM'`), but
 * under heavy load the client can complete and exit cleanly in the same window
 * the deadline fires — the throw then carries `status: 0/1, signal: null` PLUS
 * the ETIMEDOUT error. 2026-08-23: exactly that shape escaped every
 * "clean numeric exit ⇒ the server answered deterministically" classifier
 * during a post-outage mass cold-restart (261 sessions rebuilt in ~40s after
 * the shared server died): `new-session` had actually succeeded server-side,
 * but the launch was classified as a deterministic rejection, not retried, and
 * the worker died user-visibly ("会话启动失败: spawnSync tmux ETIMEDOUT").
 *
 * A deadline is NEVER an authoritative server answer. Every tmux classifier
 * must check this BEFORE any status-shape branch.
 */
export function isExecTimeoutError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null | undefined)?.code === 'ETIMEDOUT';
}

interface TmuxProbeFailure {
  reason: 'timeout' | 'socket-missing' | 'socket-root-unresolved' | 'connection-refused'
    | 'server-exited' | 'server-lost' | 'connection-error' | 'client-error';
  errno?: string;
  status?: number;
  signal?: string;
  elapsedMs: number;
}

interface FrozenTmuxProbeSocket {
  path: string;
  env: NodeJS.ProcessEnv;
  /** The recorded socket's ENOENT cannot authorize a migration decision. */
  socketMissingMustStayUnknown?: boolean;
}

function tmuxProbeFailure(error: unknown, elapsedMs: number): TmuxProbeFailure {
  const failure = error as { code?: unknown; status?: unknown; signal?: unknown; stderr?: Buffer | string } | null;
  const stderr = String(failure?.stderr ?? '');
  let reason: TmuxProbeFailure['reason'] = 'client-error';
  if (isExecTimeoutError(error)) reason = 'timeout';
  else if (isTmuxSocketMissingErrorText(stderr)) reason = 'socket-missing';
  else if (/error connecting to .*\(Connection refused\)/i.test(stderr)) reason = 'connection-refused';
  else if (/server exited unexpectedly/i.test(stderr)) reason = 'server-exited';
  else if (/lost server/i.test(stderr)) reason = 'server-lost';
  else if (isTmuxServerLevelErrorText(stderr)) reason = 'connection-error';
  return {
    reason,
    ...(typeof failure?.code === 'string' && /^E[A-Z0-9]+$/.test(failure.code) ? { errno: failure.code } : {}),
    ...(typeof failure?.status === 'number' ? { status: failure.status } : {}),
    ...(typeof failure?.signal === 'string' && /^SIG[A-Z0-9]+$/.test(failure.signal) ? { signal: failure.signal } : {}),
    elapsedMs,
  };
}

/**
 * Linux reports ENOENT both on a first boot and after a live server's socket
 * was unlinked. Only the identity preflight may use this extra cold-start
 * evidence: an unlinked live socket still owns its pathname in /proc/net/unix.
 * Liveness/restore probes keep their conservative `unknown` classification.
 */
function tmuxMissingSocketPath(stderr: string): string | undefined {
  return /^error connecting to (\/[^\r\n]+) \(No such file or directory\)$/.exec(stderr.trim())?.[1];
}

function coldLinuxTmuxEvidence(err: unknown, expectedSocket?: string): 'absent' | 'appeared' | null {
  if (process.platform !== 'linux' || isExecTimeoutError(err)) return null;
  const failure = err as { status?: number; signal?: string | null; stderr?: Buffer | string } | null;
  if (failure?.status !== 1 || failure.signal) return null;
  const socketPath = tmuxMissingSocketPath(String(failure.stderr ?? ''));
  if (!socketPath || (expectedSocket !== undefined && socketPath !== expectedSocket)) return null;
  const pathIsMissing = (): boolean | null => {
    try { lstatSync(socketPath); return false; }
    catch (error) { return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? true : null; }
  };
  const initiallyMissing = pathIsMissing();
  if (initiallyMissing !== true) return initiallyMissing === false ? 'appeared' : null;
  const bound = linuxTmuxSocketBound(socketPath);
  if (bound === null) return null;
  // A concurrent creator may have bound the path after the first lstat.
  // Re-probe that server normally; its appearance is not permission to use it.
  const stillMissing = pathIsMissing();
  if (stillMissing === false) return 'appeared';
  return stillMissing === true && !bound ? 'absent' : null;
}

function linuxTmuxSocketBound(socketPath: string): boolean | null {
  try {
    const lines = readFileSync('/proc/net/unix', 'utf8').split('\n');
    if (!/^Num\s+RefCount\s+Protocol\s+Flags\s+Type\s+St\s+Inode\s+Path\s*$/.test(lines.shift() ?? '')) return null;
    let bound = false;
    for (const line of lines) {
      if (!line) continue;
      // Preserve spaces in the socket path. Malformed rows are inconclusive.
      const row = /^[\da-f]+:\s+[\da-f]+\s+[\da-f]+\s+[\da-f]+\s+[\da-f]+\s+[\da-f]+\s+\d+(?:\s+(.*))?$/i.exec(line);
      if (!row) return null;
      if (row[1] === socketPath) bound = true;
    }
    return bound;
  } catch { return null; }
}

function exactLinuxTmuxSocketUnbound(socketPath: string): boolean {
  if (process.platform !== 'linux') return false;
  const socketIdentity = (): string | null | undefined => {
    try {
      const entry = lstatSync(socketPath, { bigint: true });
      return entry.isSocket() ? `${entry.dev}:${entry.ino}` : undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : undefined;
    }
  };
  const before = socketIdentity();
  // tmux prints "no server running" for ECONNREFUSED. A daemon that just
  // suspended its last pane can leave a stale socket inode, while an unlinked
  // or stalled live server still has a kernel binding. Trust the census only
  // while the same socket entry (or its absence) holds on both sides of it.
  return before !== undefined && linuxTmuxSocketBound(socketPath) === false && socketIdentity() === before;
}

/**
 * TmuxBackend — static tmux session helpers (naming, probes, kill, diagnostics).
 *
 * This class used to be a pty-under-tmux `SessionBackend` instance (native-attach
 * running `tmux new-session` / `attach-session`). That implementation was
 * superseded by {@link TmuxPipeBackend} (tmux-pipe-backend.ts), which is the only
 * tmux backend `selectSessionBackend` constructs; the unreachable instance
 * surface (constructor, spawn / write / sendText / pasteText / attachToExisting
 * / getAttachInfo …) was removed. What remains is the static helper surface
 * shared by the daemon, worker, persistent-backend bookkeeping and
 * TmuxPipeBackend itself.
 *
 * Naming: tmux sessions are named `bmx-<sessionId.slice(0,8)>`.
 */
export class TmuxBackend {
  // ─── Static helpers ───────────────────────────────────────────────────────

  /**
   * Check if tmux is usable — runs a functional probe (start + kill a
   * disposable server), not just `tmux -V`. Same probe as config.ts so
   * backend selection and runtime guard agree.
   */
  static isAvailable(): boolean {
    return probeTmuxFunctional().ok;
  }

  /** Derive tmux session name from a session UUID. */
  static sessionName(sessionId: string): string {
    return `bmx-${sessionId.slice(0, 8)}`;
  }

  /**
   * Name of the parked crash-diagnostic shell session. DISTINCT from
   * {@link sessionName} on purpose: the diagnostic shell must never collide with
   * the live CLI's backing-session name, or restore/cold-resume/`botmux resume`
   * would reattach the bare shell as if it were the CLI. Stays `bmx-`-prefixed
   * so adopt-discovery still skips it.
   */
  static diagnosticSessionName(sessionId: string): string {
    return `bmx-diag-${sessionId.slice(0, 8)}`;
  }

  /**
   * Check if a named tmux session exists.
   *
   * Every static helper takes the server as an optional trailing `socketName`
   * (`-L <name>`, see tmux-socket.ts). Omitted = the default server, which is
   * where /adopt targets and every pre-isolation bmx-* session live.
   */
  static hasSession(name: string, socketName?: string): boolean {
    return TmuxBackend.probeSession(name, socketName) === 'exists';
  }

  static assertInstanceIdentity(name: string, expected: string, socketName?: string): void {
    // Only an observed cold-start socket appearance permits one extra normal
    // check. Unknown/timeout failures never trigger a general retry or bypass.
    for (let attempt = 0; attempt < 2; attempt++) {
      const probe = TmuxBackend.probeSession(name, socketName);
      if (probe === 'missing') return;
      let actual = '';
      try {
        actual = execFileSync('tmux', [...tmuxSocketArgs(socketName), 'show-environment', '-t', exactTmuxTarget(name), 'BOTMUX_CODEX_INSTANCE_BINDING'],
          { encoding: 'utf8', timeout: 5000, env: tmuxEnv() }).trim();
      } catch (error) {
        if (attempt === 0 && probe === 'unknown') {
          const evidence = coldLinuxTmuxEvidence(error);
          if (evidence === 'absent') return;
          if (evidence === 'appeared') continue;
        }
        // Unknown/missing identity is not permission to attach or update MCP.
      }
      if (actual === `BOTMUX_CODEX_INSTANCE_BINDING=${expected}`) return;
      break;
    }
    throw new Error('Codex instance identity mismatch: existing tmux session preserved; attachment refused');
  }

  /**
   * Tri-state existence probe. `tmux has-session` exits 0 when the session
   * exists and exits 1 (clean status, no signal) when the server answered but
   * the session is absent — including "no server running" (a not-running server
   * provably has no sessions). 'missing' is NOT a destructive signal on restore:
   * whether a single pane died (solo crash) or the whole server is gone (machine
   * reboot), the CLI transcript on disk is still resumable, so restore keeps the
   * session active and cold-resumes it on the next message (see
   * restoreActiveSessions).
   *
   * A clean non-zero exit whose stderr is a CONNECTION-level failure ("error
   * connecting to <socket>", "lost server", …) is 'unknown', not 'missing': the
   * client never reached the server, so it proved nothing about this session.
   * Linux fails unix-socket connect() with instant ECONNREFUSED when the
   * server's accept backlog overflows — a busy-but-alive shared server briefly
   * looks exactly like this, and 2026-08-20 that misread made kill-verify /
   * liveness paths treat dozens of live sessions as gone at once.
   * Anything else — a timeout (signal/killed) or a spawn failure (binary not on
   * PATH → ENOENT, not executable → EACCES; neither carries a numeric exit
   * status) — also means we never got an answer → 'unknown'.
   *
   * Uses execFileSync (NOT a shell string): running tmux directly keeps a
   * missing/unrunnable binary as ENOENT/EACCES. A shell would instead surface
   * those as its own clean exits 127/126, which this classifier would wrongly
   * read as 'missing'.
   */
  static probeSession(name: string, socketName?: string, socketRoot?: string): SessionProbe {
    return TmuxBackend.classifyHasSession(name, false, socketName, false, socketRoot);
  }

  /** Confirm presence or absence on a previously recorded absolute socket. */
  static probeSessionAtSocket(name: string, socketPath: string): SessionProbe {
    return TmuxBackend.classifyHasSession(name, false, undefined, true, undefined, undefined, socketPath);
  }

  /** A strict retry before the read-isolation gate makes any migration decision. */
  static probeSessionForReadIsolation(name: string, options: {
    socketName?: string;
    socketRoot?: string;
    /** A missing-socket verdict must not clear the pane this launch may reattach. */
    reattachSelected?: boolean;
    onUnknown: (failure: TmuxProbeFailure & { attempt: number }) => void;
  }): { probe: SessionProbe; serverAbsentOnColdMachine: () => boolean } {
    const env = tmuxEnv();
    const { socketName, socketRoot, onUnknown } = options;
    const started = performance.now();
    let root: string;
    try {
      root = socketRoot === undefined ? resolveTmuxSocketRoot(env) : realpathSync(socketRoot);
    } catch (error) {
      // Launch and spawn may have selected tmux's /tmp fallback. Once the
      // recorded root cannot be resolved, neither that fallback nor ENOENT
      // on the recorded path proves that the selected pane is gone.
      const failure = tmuxProbeFailure(error, Math.round(performance.now() - started));
      try { onUnknown({ ...failure, reason: 'socket-root-unresolved', attempt: 1 }); }
      catch { /* A diagnostic failure cannot change the probe verdict. */ }
      return { probe: 'unknown', serverAbsentOnColdMachine: () => false };
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    // A reattach was selected BEFORE this probe. The root may have been missing
    // at that launch probe (so tmux used /tmp), then recreated before this call;
    // checking realpath only here cannot prove both sides used one server. Keep
    // socket ENOENT unknown for every explicit-root reattach. The process census
    // cannot override that answer either: it cannot prove a fallback pane died.
    // A fresh cold selection retains dedicated-socket evidence, so unrelated
    // tmux processes do not block its first launch.
    const socketMissingMustStayUnknown = socketRoot !== undefined && options.reattachSelected === true;
    const socket = { path: tmuxSocketPathIn(root, uid, socketName), env, socketMissingMustStayUnknown };
    let attempt = 0;
    const probe = TmuxBackend.probeSessionWithRetry(name, {
      attempts: 2,
      probe: () => {
        attempt++;
        return TmuxBackend.classifyHasSession(name, false, socketName, false, undefined, {
          ...socket, onUnknown: failure => onUnknown({ attempt, ...failure }),
        });
      },
    });
    return {
      probe,
      serverAbsentOnColdMachine: () => !socketMissingMustStayUnknown
        && TmuxBackend.serverAbsentOnColdMachine(socketName, socket),
    };
  }
  /**
   * Launch-selection variant of {@link probeSession} (reattach vs create), used
   * by the worker's backend gate. Identical except for ONE shape: "error
   * connecting to <socket> (No such file or directory)" reads 'missing'. For a
   * launch that is the only honest answer — there is no reachable pane at that
   * socket to reattach (`pipe-pane` would hit the same connect error), and the
   * next `new-session` starts a server there. It is exactly what a clean host
   * / fresh TMUX_TMPDIR reports before any server exists, and treating it as
   * 'unknown' would bias every first launch toward a doomed reattach.
   * Destructive/verification callers (kill-verify, restore, read-isolation)
   * keep {@link probeSession}'s stricter 'unknown' — this is not a liveness
   * verdict, only "nothing here can be attached to".
   */
  static probeSessionForLaunch(name: string, socketName?: string): SessionProbe {
    const probe = TmuxBackend.classifyHasSession(name, true, socketName);
    // A session whose pane is a KEPT CORPSE (a retaining `remain-on-exit` —
    // `failed` on tmux >= 3.2, `on` on older/unknown builds — set by
    // TmuxPipeBackend for status reporting) answers has-session but has no
    // live CLI. For LAUNCH selection — and only there — that must read
    // 'missing', or
    // the next generation would "reattach" to a dead pane. Deliberately not in
    // classifyHasSession: that is the generic existence probe used by dozens of
    // call sites (teardown verification, restore, read isolation), each of
    // which wants a single cheap round-trip and its own verdict on a stall.
    if (probe === 'exists' && TmuxBackend.isPaneDead(name, socketName)) return 'missing';
    return probe;
  }

  /**
   * Strict {@link probeSession}, except that a socket no server has ever
   * bound (Linux kernel evidence, see coldLinuxTmuxEvidence) reads 'missing'
   * on the DEFAULT server too. For teardown verification that must sweep
   * every server a botmux resource may sit on: once managed sessions live on
   * the dedicated socket, a host that never started a default server would
   * otherwise answer 'unknown' there forever and block the sweep. A live server
   * whose socket file was merely unlinked still owns the path and stays
   * 'unknown'.
   */
  static probeSessionForTeardown(name: string, socketName?: string): SessionProbe {
    return TmuxBackend.classifyHasSession(name, false, socketName, true);
  }

  private static classifyHasSession(
    name: string,
    socketMissingIsMissing: boolean,
    socketName?: string,
    coldEvidenceOnDefaultServer = false,
    socketRoot?: string,
    readIsolation?: FrozenTmuxProbeSocket & { onUnknown: (failure: TmuxProbeFailure) => void },
    socketPath?: string,
  ): SessionProbe {
    const started = readIsolation && performance.now();
    try {
      const socketArgs = socketPath !== undefined
        ? ['-u', '-S', socketPath]
        : readIsolation ? ['-S', readIsolation.path]
        : tmuxSocketArgs(socketName, socketRoot);
      execFileSync('tmux', [...socketArgs, 'has-session', '-t', exactTmuxTarget(name)], {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: readIsolation?.env ?? tmuxEnv(),
        timeout: 3000,
      });
      return 'exists';
    } catch (e: any) {
      const unknown = (): SessionProbe => {
        if (readIsolation && started !== undefined) {
          try { readIsolation.onUnknown(tmuxProbeFailure(e, Math.round(performance.now() - started))); }
          catch { /* A diagnostic failure cannot change the probe verdict. */ }
        }
        return 'unknown';
      };
      // Deadline first: a timed-out client can surface a clean numeric exit
      // when its completion races the kill (see isExecTimeoutError) — that is
      // still "no answer", never an authoritative 'missing'.
      if (isExecTimeoutError(e)) return unknown();
      if (e && typeof e.status === 'number' && !e.signal) {
        const stderrText = (e.stderr?.toString?.() ?? '').trim();
        if (isTmuxSocketMissingErrorText(stderrText)) {
          if (socketMissingIsMissing) return 'missing';
          // A dedicated socket has no co-tenant to keep its server up: until
          // botmux's first session there it simply does not exist, which also
          // never satisfies the "no tmux process at all" cold-machine test
          // (the user's own default server is visible). Use the same kernel
          // evidence as the identity preflight (Linux /proc/net/unix): nothing
          // bound to that path ⇒ no server ⇒ provably no session. The default
          // server keeps the historical strict 'unknown' except for teardown
          // verification (probeSessionForTeardown), which takes the same
          // evidence there: independent of socketMissingIsMissing, which skips it.
          // (A missing census, a still-bound unlinked path, or 'appeared' = a
          // server bound the path after this answer: all stay unknown.)
          const evidenceSocket = socketPath ?? readIsolation?.path;
          if ((socketName !== undefined || coldEvidenceOnDefaultServer)
            && !readIsolation?.socketMissingMustStayUnknown
            && coldLinuxTmuxEvidence(e, evidenceSocket) === 'absent') return 'missing';
        }
        if (isTmuxServerLevelErrorText(stderrText)) return unknown();
        if (socketPath !== undefined && !/^can't find session:/i.test(stderrText)) {
          return e.status === 1 && stderrText === `no server running on ${socketPath}` && exactLinuxTmuxSocketUnbound(socketPath)
            ? 'missing' : 'unknown';
        }
        return 'missing';
      }
      return unknown();
    }
  }

  /** True only when tmux explicitly flags the target pane dead. Any
   *  inconclusive answer (probe error, timeout, an option this tmux does not
   *  report) is `false` — a liveness probe must never invent a death. */
  static isPaneDead(name: string, socketName?: string): boolean {
    try {
      const out = String(
        execFileSync(
          'tmux', [...tmuxSocketArgs(socketName), 'display-message', '-p', '-t', exactTmuxPaneTarget(name), '#{pane_dead}'],
          { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], env: tmuxEnv(), timeout: 2000 },
        ) ?? '',
      ).trim();
      return out === '1';
    } catch {
      return false;
    }
  }

  /**
   * Short backoff retry on 'unknown' only. Defaults to {@link probeSessionForLaunch}.
   *
   * `has-session` is ~20ms on a healthy host but still needs a fork+exec; under
   * heavy load the deadline can expire before tmux is ever scheduled. One
   * timeout must not become the verdict for a launch decision, so the worker's
   * backend gate retries it. 'exists' / 'missing' are tmux's authoritative
   * answers and return immediately (no added latency on a cold start). The
   * per-attempt deadline stays the base probe's, so the worst case is
   * bounded at `attempts × 3s` plus the backoff.
   */
  static probeSessionWithRetry(
    name: string,
    opts: {
      attempts?: number;
      baseDelayMs?: number;
      socketName?: string;
      /** Test seams. */
      probe?: (name: string) => SessionProbe;
      sleep?: (ms: number) => void;
    } = {},
  ): SessionProbe {
    const attempts = Math.max(1, Math.floor(opts.attempts ?? 3));
    const baseDelayMs = Math.max(0, Math.floor(opts.baseDelayMs ?? 150));
    const probe = opts.probe ?? ((n: string) => TmuxBackend.probeSessionForLaunch(n, opts.socketName));
    const sleep = opts.sleep ?? ((ms: number) => {
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      } catch { /* SharedArrayBuffer unavailable: retry immediately */ }
    });
    let result = probe(name);
    for (let completed = 1; result === 'unknown' && completed < attempts; completed += 1) {
      const backoff = baseDelayMs * (2 ** (completed - 1));
      const jitter = baseDelayMs > 0 ? Math.floor(Math.random() * baseDelayMs) : 0;
      sleep(backoff + jitter);
      result = probe(name);
    }
    return result;
  }

  /**
   * Cold-machine check for the read-isolation pre-spawn gate ONLY (see
   * resolveReadIsolationPaneProbe). True when the default server's socket file
   * does not exist ("error connecting to <socket> (No such file or directory)")
   * AND no tmux process of this user is visible — the state a reboot leaves
   * (/tmp wiped) before anything has started a server.
   *
   * A server that merely exited leaves its socket behind and reads "no server
   * running" ⇒ probeSession already answers 'missing'. Anything else — a live
   * reply, timeout, spawn failure, ECONNREFUSED, lost server, any visible tmux
   * process, a failing `ps` — is false (stay inconclusive).
   */
  static serverAbsentOnColdMachine(socketName?: string, socket?: FrozenTmuxProbeSocket): boolean {
    try {
      const socketArgs = socket ? ['-S', socket.path] : tmuxSocketArgs(socketName);
      execFileSync('tmux', [...socketArgs, 'list-sessions'], {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: socket?.env ?? tmuxEnv(),
        timeout: 3000,
      });
      return false;
    } catch (e: any) {
      if (isExecTimeoutError(e)) return false;
      if (!e || typeof e.status !== 'number' || e.signal) return false;
      const stderrText = (e.stderr?.toString?.() ?? '').trim();
      if (!isTmuxSocketMissingErrorText(stderrText)) return false;
      if (socket && tmuxMissingSocketPath(stderrText) !== socket.path) return false;
    }
    // ps AFTER tmux: a server started in between has a visible process.
    return noTmuxProcessForCurrentUser();
  }

  /** Kill a named tmux session (no-op if it doesn't exist). */
  static killSession(name: string, socketName?: string, socketRoot?: string): void {
    try {
      // Runtime recovery calls this from many workers. Bound the command so a
      // wedged shared server cannot pin every worker forever; restart jitter
      // keeps the bounded attempts from landing simultaneously.
      execFileSync('tmux', [...tmuxSocketArgs(socketName, socketRoot), 'kill-session', '-t', exactTmuxTarget(name)], {
        stdio: 'ignore',
        timeout: 3000,
        env: tmuxEnv(),
      });
    } catch { /* session doesn't exist */ }
  }

  /** List all botmux tmux sessions (bmx-* prefix) on one server. */
  static listBotmuxSessions(socketName?: string): string[] {
    try {
      const out = execFileSync('tmux', [...tmuxSocketArgs(socketName), 'list-sessions', '-F', '#{session_name}'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        env: tmuxEnv(),
      });
      return out.split('\n').filter(s => s.startsWith('bmx-'));
    } catch {
      return [];
    }
  }

  /**
   * One-time self-heal: strip botmux-managed keys from the tmux SERVER's global
   * environment. A server booted by an upgraded botmux is already clean (tmuxEnv
   * strips the client env before `new-session`), but a server started by an
   * OLDER botmux — or one that has outlived many daemon restarts — still carries
   * a stale BOTMUX_SESSION_ID / BOTMUX_CHAT_ID / SESSION_DATA_DIR / … in its
   * global env. That leaks into every co-tenant session on the socket (the
   * user's own `tmux`), whose Claude Code then misroutes its AskUserQuestion
   * hook to the leaked thread.
   *
   * Scrubbing the global table does NOT touch already-running panes' process
   * environments — only panes created AFTER the scrub inherit the cleaned table
   * — so this is safe to run against a live server with active sessions: no
   * running bmx-* CLI is disturbed, and the user's next new pane comes up clean.
   * The daemon proactively runs the same repair at startup, even when there are
   * no active bmx-* sessions. This worker-local fallback covers standalone
   * backend use and a transient failure during daemon startup.
   */
  static scrubServerGlobalEnvOnce(): void {
    if (serverGlobalEnvScrubbed) return;
    serverGlobalEnvScrubbed = true;
    const result = scrubTmuxServerGlobalEnv();
    if (result.failed.length > 0) {
      logger.warn(`[tmux] failed to scrub server-global keys: ${result.failed.join(', ')}`);
    }
  }

  /**
   * Create a parked diagnostic session after a CLI has exited. The worker uses
   * this only after it has already captured the failed pane's output, so the
   * browser can still attach to `bmx-*` and see the startup error while daemon
   * auto-restart is paused.
   */
  static parkDiagnosticSession(name: string, opts: { cwd: string; cols: number; rows: number; contentPath: string; socketName?: string }): boolean {
    try {
      const socketRoot = resolveTmuxSocketRoot(process.env, opts.cwd);
      TmuxBackend.killSession(name, opts.socketName, socketRoot);
      // Anti-fork gate: prepend -N (tmux >= 3.2) / hold on a bound-but-silent
      // owner rather than booting a competing server (default ON;
      // BOTMUX_DISABLE_TMUX_ANTI_FORK=1 opts out). A blocked boot reads as a
      // failed park (retried later), never as a second tmux server.
      // Ambient process.env on both sides (this exec uses tmuxEnv()); pass it
      // explicitly so the gate's probe/-N/socket-path cannot silently diverge.
      const bootLeading = createTmuxBootGate(opts.socketName, { env: process.env, cwd: opts.cwd }).leadingArgs();
      const shellSpec = resolveUserShell();
      const shellKind = shellKindForPath(shellSpec.shell);
      execFileSync('tmux', [
        ...tmuxSocketArgs(opts.socketName),
        ...bootLeading,
        'new-session',
        '-d',
        '-s', name,
        '-x', String(opts.cols),
        '-y', String(opts.rows),
        '--',
        ...shellCommandArgv(shellSpec, diagnosticShellScript(shellKind), [
          opts.cwd,
          opts.contentPath,
          shellSpec.shell,
        ]),
      ], {
        stdio: 'ignore',
        cwd: opts.cwd,
        env: tmuxEnv(),
        timeout: 5000,
      });
      configureTmuxSessionOptions(name, opts.socketName, opts.cwd, socketRoot);
      return true;
    } catch (err) {
      logger.warn(`[tmux:${name}] failed to park diagnostic session: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  // ─── Type-level instance fields ───────────────────────────────────────────
  //
  // TmuxBackend is never instantiated. These three optional fields exist only
  // so worker.ts's `(backend as TmuxBackend | HcBackend | ZellijBackend | …)`
  // assignments keep type-checking (a property write on a union requires the
  // property on every member). Drop them together with those casts.

  /** Claude Code session JSONL path — set by worker for claude-code sessions so
   *  the claude-code adapter can verify paste+Enter submissions via file growth. */
  claudeJsonlPath?: string;
  /** PID of the spawned Claude Code child — used by the claude-code adapter to
   *  follow Claude's authoritative session id via ~/.claude/sessions/<pid>.json. */
  cliPid?: number;
  /** Working directory the CLI was spawned in — cross-checked against the pid
   *  file's cwd field so a recycled PID can't mislead the resolver. */
  cliCwd?: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Env vars that must be set BEFORE the user's shell rcfile loads, so interactive
 * prompts during rcfile sourcing don't block the shell startup and prevent the
 * CLI from launching. These are injected as `env KEY=VAL shell -i -c '...'` so
 * the rcfile sees them while sourcing. oh-my-zsh's check_for_upgrade.sh reads
 * $DISABLE_AUTO_UPDATE before showing its "Would you like to update Oh My Zsh?
 * [Y/n]" prompt.
 *
 * DISABLE_AUTO_UPDATE=true makes the botmux-managed shell skip the update check
 * altogether. DISABLE_UPDATE_PROMPT is deliberately not used: oh-my-zsh maps it
 * to update_mode=auto, which would modify the user's installation without the
 * confirmation their normal prompt-mode shell requires. GIT_TERMINAL_PROMPT is
 * also deliberately untouched so git commands run by the eventual CLI preserve
 * the user's normal credential behavior.
 *
 * Why here and not in buildBotmuxEnvAssignments: those are injected via
 * `exec /usr/bin/env "$@"` which runs AFTER rcfile load — too late for an
 * oh-my-zsh update prompt that already blocked the shell. These must be in the
 * shell process's own environment when it starts, so they're visible to the
 * rcfile. Applied via `env(1)` prefix in shellLaunchArgv() so they work even
 * when the tmux server was already started by a different client.
 */
export const NON_INTERACTIVE_SHELL_ENV = [
  'DISABLE_AUTO_UPDATE=true',
  'BOTMUX_MANAGED_SHELL=1',
] as const;

/** Remove rcfile-only launch overrides before the managed CLI is exec'd. */
const NON_INTERACTIVE_SHELL_ENV_UNSET_CLAUSE =
  `unset ${NON_INTERACTIVE_SHELL_ENV.map(assignment => assignment.split('=', 1)[0]).join(' ')}`;
const FISH_NON_INTERACTIVE_SHELL_ENV_UNSET_CLAUSE =
  `set -e ${NON_INTERACTIVE_SHELL_ENV.map(assignment => assignment.split('=', 1)[0]).join(' ')}`;

/**
 * Build the argv prefix that launches the user's shell with non-interactive
 * env vars set BEFORE rcfile load. Returns:
 *   ['/usr/bin/env', 'DISABLE_AUTO_UPDATE=true', shell, ...flags]
 *
 * Backends splat this before `-c <SCRIPT> _ <cwd> KEY=VAL... bin args...`:
 *   tmux new-session ... -- /usr/bin/env DISABLE_AUTO_UPDATE=true <shell> <flags> -c <SCRIPT> _ ...
 *
 * The env(1) prefix sets the vars in the shell process's own environment so
 * the rcfile sees them during sourcing; they are NOT in the tmux server global
 * env (so they don't leak to the user's own interactive tmux sessions). The
 * wrapper removes them after rcfile load and before execing the CLI.
 */
export function shellLaunchArgv(shell: string, flags: string[]): string[] {
  return ['/usr/bin/env', ...NON_INTERACTIVE_SHELL_ENV, shell, ...flags];
}

export function shellCommandArgv(shell: ShellSpec, script: string, argv: readonly string[]): string[] {
  const kind = shellKindForPath(shell.shell);
  return [
    ...shellLaunchArgv(shell.shell, shell.flags),
    '-c',
    script,
    ...(kind === 'fish' ? argv : ['_', ...argv]),
  ];
}

/**
 * Build the `KEY=VAL` argv slice passed to `/usr/bin/env`. Only forwards the
 * centralized BOTMUX_INJECTED_ENV_KEYS allowlist and only when the value is
 * defined — `IS_SANDBOX` for instance is only set in sandboxed sessions.
 * Everything else (PATH, HOME, NVM, locale, …) comes from the user's rcfile.
 * Bare LARK_APP_* credentials are deliberately absent and remain redacted.
 */
export function buildBotmuxEnvAssignments(
  env: NodeJS.ProcessEnv | undefined,
  injectEnv?: Record<string, string>,
  unsetEnv?: readonly string[],
  gitConfigPairs?: ReadonlyArray<readonly [string, string]>,
  protectedUnsetEnv?: readonly string[],
): string[] {
  const out: string[] = [];
  if (protectedUnsetEnv?.length) {
    env = env ? { ...env } : undefined;
    injectEnv = injectEnv ? { ...injectEnv } : undefined;
    for (const key of protectedUnsetEnv) {
      if (env) delete env[key];
      if (injectEnv) delete injectEnv[key];
    }
  }
  // env(1) runs AFTER the login shell's rcfiles, so stripping these only from
  // the worker/client env is insufficient: rcfiles can reintroduce them.
  if (env?.BOTMUX_CODEX_INSTANCE_BINDING) {
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) out.push('-u', key);
  }
  // Session env overlay removals and dynamic protected-MCP credential keys:
  // same reason — the pane inherits the tmux server's global env and runs the
  // rcfile before this point. Protected removals are also stripped from the
  // assignment layers above, so they remain authoritative after this prefix.
  out.push(...sessionEnvUnsetFlags(unsetEnv));
  out.push(...trustedSessionEnvUnsetFlags(protectedUnsetEnv));
  if (env) {
    for (const key of BOTMUX_INJECTED_ENV_KEYS) {
      // GIT_CONFIG_COUNT is published below from the turn-authored pairs, never
      // copied from the ambient value: an inherited stale/pushed-up count with
      // no matching pairs makes git abort before reading any repository.
      if (key === 'GIT_CONFIG_COUNT') continue;
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // The git command-line config channel is rebuilt ONLY from the pair
    // carrier the worker filled from this turn's identity (SpawnOpts),
    // renumbered 0..n-1 with COUNT = the carrier length. The environment is not
    // scanned for GIT_CONFIG_KEY_<n>/VALUE_<n>: ambient high-index, gapped,
    // half or forged-name pairs must not reach git in the pane. With no
    // authored pair, an inherited COUNT is zeroed — the pane wrapper has
    // stripped the ambient pairs and count, so publishing COUNT=0 leaves git
    // usable.
    if (gitConfigPairs?.length) {
      out.push(`GIT_CONFIG_COUNT=${gitConfigPairs.length}`);
      gitConfigPairs.forEach(([configKey, configValue], i) => {
        out.push(`GIT_CONFIG_KEY_${i}=${configKey}`);
        out.push(`GIT_CONFIG_VALUE_${i}=${configValue}`);
      });
    } else if (env.GIT_CONFIG_COUNT !== undefined) {
      out.push('GIT_CONFIG_COUNT=0');
    }
    // Proxy vars are not in BOTMUX_INJECTED_ENV_KEYS (which drives tmuxEnv
    // stripping + server-global scrub) — inject them explicitly here so the
    // CLI reaches the API even when the tmux server was started without proxy
    // in its global env, or the shell rcfile doesn't set them.
    for (const key of PROXY_ENV_KEYS) {
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // CA bundle: same treatment as proxy vars (see CA_BUNDLE_ENV_KEYS). Emitted
    // per pane so a value the worker resolved for a sandboxed Codex reaches the
    // CLI and overrides a stale server-global one, while a user's own value on
    // their tmux server survives untouched for every other CLI.
    for (const key of CA_BUNDLE_ENV_KEYS) {
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // Antigravity OSC 7501 knobs: forwarded per pane when present on childEnv
    // (same pattern as CA_BUNDLE_ENV_KEYS) without scrubbing user-owned server
    // globals or rcfile exports on older agy / ACP / non-botmux panes.
    for (const key of ANTIGRAVITY_OSC7501_TRANSPORT_ENV_KEYS) {
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // agy 1.5.30 unified OAuth file-storage switch: same per-pane forwarding.
    for (const key of ANTIGRAVITY_FILE_TOKEN_TRANSPORT_ENV_KEYS) {
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // AtomCode data-root pointer: forwarded per pane when present on childEnv
    // (same pattern as CA_BUNDLE_ENV_KEYS / ANTIGRAVITY_OSC7501_TRANSPORT_ENV_KEYS)
    // without scrubbing user-owned tmux-server or rcfile ATOMCODE_HOME exports.
    for (const key of ATOMCODE_HOME_TRANSPORT_ENV_KEYS) {
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // Qoder data-root pointer: same user-owned ambient boundary as AtomCode.
    // Forward the worker-computed value per pane without deleting rcfile/global
    // values from a shared tmux server.
    for (const key of QODER_CONFIG_DIR_TRANSPORT_ENV_KEYS) {
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // Per-session Advisor off: the same per-pane forwarding, so one session's
    // choice reaches only its own pane.
    for (const key of CLAUDE_ADVISOR_TRANSPORT_ENV_KEYS) {
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // Session scratch must be pane-local. In particular, never rely on the
    // shared tmux server's ambient TMPDIR: one bot can otherwise write into
    // another session's scratch tree (or back into a tmpfs-backed /tmp).
    for (const key of SESSION_TEMP_ENV_KEYS) {
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // Workflow (v3 goal-mode) identity: BOTMUX_WORKFLOW / BOTMUX_GOAL_* etc.
    // These are NOT in BOTMUX_INJECTED_ENV_KEYS (they belong to the ephemeral
    // pool, not general sessions), so like proxy/CA they must be forwarded
    // explicitly here — otherwise a v3 worker on the tmux backend loses its
    // whole workflow env and the CLI can't see the goal (the PTY backend passed
    // the full env, so it never hit this). Emitted only when defined, so
    // non-workflow panes are unaffected.
    for (const key of WORKFLOW_WORKER_ENV_KEYS) {
      const val = env[key];
      if (val === undefined) continue;
      out.push(`${key}=${val}`);
    }
    // Fence marker (scripts/fenced-run.ts): tmuxEnv() strips every BOTMUX* key
    // from the tmux client env and it is not in BOTMUX_INJECTED_ENV_KEYS, so
    // without this per-pane assignment a CLI inside a fenced tmux/zellij/zmx
    // pane loses BOTMUX_FENCED_RUN and userSystemdBusEnv() derives the real
    // /run/user/<uid>/bus again. Like proxy/CA/workflow keys it is published
    // only on the per-pane env(1) prefix (never the shared server global) and
    // only when present, so production (unfenced) panes emit nothing.
    if (env.BOTMUX_FENCED_RUN !== undefined) {
      out.push(`BOTMUX_FENCED_RUN=${env.BOTMUX_FENCED_RUN}`);
    }
    // Interactive-bash identity shim (`<identityBin>/shell/bash`): SHELL is
    // deliberately NOT in BOTMUX_INJECTED_ENV_KEYS (which drives the pane unset
    // clause and would clear the user's own SHELL on non-identity panes). Emit
    // it per pane only when it points to this session's generated shim.
    if (isCliIdentityPath(env.SHELL)) {
      out.push(`SHELL=${env.SHELL}`);
    }
  }
  // Per-bot env (bots.json `env`): appended AFTER the botmux-managed keys so a
  // bot's provider creds win over any same-named leftover, and emitted ONLY
  // here (the per-pane `/usr/bin/env` prefix) — never via the tmux client env —
  // so they don't pollute the shared server global and leak across bots. These
  // are argv items consumed as `"$@"` by the shell wrapper, so values with
  // spaces / quotes / `$` need no escaping. Re-sanitized defensively (the value
  // crossed an IPC boundary from the daemon).
  if (injectEnv) {
    for (const [key, val] of Object.entries(sanitizePerBotEnv(injectEnv))) {
      if (env?.BOTMUX_CODEX_INSTANCE_BINDING && ['CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'BOTMUX_CODEX_INSTANCE_BINDING'].includes(key)) continue;
      // The git command-line config channel is owned by the turn-authored
      // gitConfigPairs carrier: a bots.json `env` entry named
      // GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n is never forwarded
      // (it could push a forged count or pair past the authored set). Such an
      // entry is simply inert, by design.
      if (key === 'GIT_CONFIG_COUNT' || GIT_CONFIG_PAIR_ENV_KEY.test(key)) continue;
      out.push(`${key}=${val}`);
    }
  }
  return out;
}

/**
 * Default wrapper script for `<shell> -c`. Sees argv as:
 *   $0 = '_' (placeholder), $1 = cwd, $2..N = KEY=VAL... bin args...
 *
 * The `cd` step makes the CLI's cwd survive a wayward `cd` in the user's
 * rcfile. The first `unset` step removes stale botmux-owned values the pane
 * inherited from the tmux server's global env; the second removes the
 * rcfile-only launch override before the CLI starts. The PATH prepend puts the
 * daemon-written wrapper dir (~/.botmux/bin, which holds THIS build's `botmux`)
 * ahead of any npm-global botmux the rcfile put earlier in PATH — otherwise the
 * agent's `botmux` could resolve to a stale build. Critical under read isolation:
 * only the wrapper build has the send-cred reader; a shadowing stale build can't
 * read bots.json (Seatbelt-denied) → `botmux send` fails "Bot not registered".
 * The `exec /usr/bin/env` step injects botmux's per-bot/per-session overrides
 * AFTER rcfile load so they can't be shadowed by leftover exports.
 *
 * POSIX-syntax by default (works in bash/zsh/sh). Pass `kind: "fish"` for the
 * fish-native argv/env variant.
 *
 * The wrapper bin dir is baked in as a HOST-RESOLVED LITERAL (codex P1): the pane
 * cannot resolve it at runtime because tmuxEnv + PANE_ENV_UNSET_CLAUSE scrub
 * BOTMUX_CORE_ONLY / SESSION_DATA_DIR BEFORE this script runs (and the argv env
 * assignments only land at the final `exec /usr/bin/env`, too late). So the daemon
 * computes it from opts.env via resolveBotmuxWrapperBinDir and single-quotes it in.
 */
export function shellWrapperScript(binDir: string, kind: ShellKind = 'sh'): string {
  if (kind === 'fish') return fishShellWrapperScript(binDir);
  const q = `'${binDir.replace(/'/g, `'\\''`)}'`;
  return `cd -- "$1" && shift && ${PANE_ENV_UNSET_CLAUSE} && ${NON_INTERACTIVE_SHELL_ENV_UNSET_CLAUSE} && export PATH=${q}:"$PATH" && exec /usr/bin/env "$@"`;
}

function fishShellWrapperScript(binDir: string): string {
  const q = fishSingleQuote(binDir);
  return [
    'cd -- $argv[1]; or exit',
    'set -e argv[1]',
    FISH_PANE_ENV_UNSET_CLAUSE,
    FISH_NON_INTERACTIVE_SHELL_ENV_UNSET_CLAUSE,
    `set -gx PATH ${q} $PATH`,
    'exec /usr/bin/env $argv',
  ].join('; ');
}

export const DIAGNOSTIC_SHELL_SCRIPT = [
  'cd -- "$1" 2>/dev/null || cd "$HOME" 2>/dev/null || cd /',
  PANE_ENV_UNSET_CLAUSE,
  NON_INTERACTIVE_SHELL_ENV_UNSET_CLAUSE,
  'clear',
  `printf '\\033[1;31m[botmux] Agent CLI exited. Auto-restart is paused and the last terminal output is preserved below.\\033[0m\\n\\n'`,
  'cat -- "$2" 2>/dev/null || true',
  `printf '\\n\\033[1;33m[botmux] Fix the startup error, then send a new message to retry. Type exit to close this diagnostic shell.\\033[0m\\n'`,
  'exec "$3" -i',
].join('; ');

export function diagnosticShellScript(kind: ShellKind = 'sh'): string {
  if (kind !== 'fish') return DIAGNOSTIC_SHELL_SCRIPT;
  return [
    'cd -- $argv[1] 2>/dev/null; or cd $HOME 2>/dev/null; or cd /',
    FISH_PANE_ENV_UNSET_CLAUSE,
    FISH_NON_INTERACTIVE_SHELL_ENV_UNSET_CLAUSE,
    'clear',
    `printf '\\033[1;31m[botmux] Agent CLI exited. Auto-restart is paused and the last terminal output is preserved below.\\033[0m\\n\\n'`,
    'cat -- $argv[2] 2>/dev/null; or true',
    `printf '\\n\\033[1;33m[botmux] Fix the startup error, then send a new message to retry. Type exit to close this diagnostic shell.\\033[0m\\n'`,
    'exec $argv[3] -i',
  ].join('; ');
}

/**
 * Debug variant of the wrapper script — same prelude, but the CLI runs as
 * a *child* (no `exec`) and the wrapper hands off to an interactive shell
 * once the CLI exits. Useful for diagnosing missing PATH / NVM / pnpm /
 * mise shims in the user's rcfile: hit Ctrl-C in the web terminal, land
 * in `<shell> -i`, run `echo $PATH` / `which node` / etc.
 *
 * Enabled with `BOTMUX_DEBUG_KEEP_SHELL=1` at daemon-start time.
 *
 * `shellPath` is single-quoted into the script with `'` escaped, so it's
 * safe for paths containing spaces or quotes. Caller has already verified
 * it via accessSync(). `binDir` is the HOST-RESOLVED wrapper bin dir (same
 * literal-baking rationale as shellWrapperScript — pane can't resolve it).
 */
export function buildDebugKeepShellScript(shellPath: string, binDir: string, kind: ShellKind = 'sh'): string {
  if (kind === 'fish') return buildFishDebugKeepShellScript(shellPath, binDir);
  const safeShell = shellPath.replace(/'/g, `'\\''`);
  const qBin = `'${binDir.replace(/'/g, `'\\''`)}'`;
  return [
    'cd -- "$1" || exit',
    'shift',
    // Same managed-env cleanup as shellWrapperScript — so neither the CLI nor
    // the interactive debug shell sees stale server/rcfile-owned values.
    PANE_ENV_UNSET_CLAUSE,
    // The pre-rcfile launch override must not reach the CLI or debug shell.
    NON_INTERACTIVE_SHELL_ENV_UNSET_CLAUSE,
    // Same PATH prepend as shellWrapperScript (wrapper build wins over stale npm-global).
    `export PATH=${qBin}:"$PATH"`,
    '/usr/bin/env "$@"',
    `printf '\\n[botmux debug] CLI exited (status %d) — interactive shell active. Type exit to close the session.\\n' "$?" >&2`,
    `exec '${safeShell}' -i`,
  ].join('; ');
}

function buildFishDebugKeepShellScript(shellPath: string, binDir: string): string {
  const safeShell = fishSingleQuote(shellPath);
  const qBin = fishSingleQuote(binDir);
  return [
    'cd -- $argv[1]; or exit',
    'set -e argv[1]',
    FISH_PANE_ENV_UNSET_CLAUSE,
    FISH_NON_INTERACTIVE_SHELL_ENV_UNSET_CLAUSE,
    `set -gx PATH ${qBin} $PATH`,
    '/usr/bin/env $argv',
    'set -l botmux_cli_status $status',
    `printf '\\n[botmux debug] CLI exited (status %d) — interactive shell active. Type exit to close the session.\\n' $botmux_cli_status >&2`,
    `exec ${safeShell} -i`,
  ].join('; ');
}

function fishSingleQuote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export type ShellKind = 'bash' | 'zsh' | 'sh' | 'fish';

export interface ShellSpec {
  /** Absolute path to the shell binary. */
  shell: string;
  /** Rcfile-loading flags (`-i`, `-l -i`, or empty) — caller appends
 *  `-c <SCRIPT> ... <cwd> KEY=VAL... bin args...` after these. */
  flags: string[];
}

/** Map a shell kind to the right rcfile-loading flags. The choice of flags
 *  is the part that actually differs between bash and zsh:
 *   - bash login shell does NOT auto-source .bashrc; many users only have
 *     nvm/fnm/pnpm hooks in .bashrc; using `-l` here would miss them.
 *     Plain `-i` loads .bashrc, which is what we want.
 *   - zsh interactive shell loads .zshrc; login loads .zprofile + .zlogin.
 *     Combine `-l -i` so installs in either location surface.
 *   - fish interactive shell loads config.fish; use `-i`.
 *   - sh has no rcfile we can rely on portably; skip rcfile flags. */
function specForKind(shell: string, kind: ShellKind): ShellSpec {
  switch (kind) {
    case 'bash':
      return { shell, flags: ['-i'] };
    case 'zsh':
      return { shell, flags: ['-l', '-i'] };
    case 'fish':
      return { shell, flags: ['-i'] };
    case 'sh':
      return { shell, flags: [] };
  }
}

export function configureTmuxSessionOptions(
  sessionName: string,
  socketName: string | undefined,
  cwd: string,
  socketRoot?: string,
): void {
  const target = exactTmuxPaneTarget(sessionName);
  const socketArgs = tmuxSocketArgs(socketName, socketRoot);
  const options = { stdio: 'ignore' as const, env: tmuxEnv(), cwd, timeout: 3000 };
  try {
    // status bar ON — see TmuxPipeBackend.applySessionOptions for the rationale:
    // shows the window list to a user who manually `tmux attach`es, and is a
    // client-level overlay that never enters the pane stream the card / web
    // terminal capture, so it has zero effect on them.
    // set-clipboard is a server option — enable OSC 52 passthrough for web copy.
    execFileSync('tmux', [
      ...socketArgs,
      'set-option', '-t', target, 'status', 'on',
      ';', 'set-option', '-t', target, 'mouse', 'on',
      ';', 'set-option', '-s', 'set-clipboard', 'on',
      ';', 'set-option', '-t', target, 'history-limit', '50000',
    ], options);
  } catch { /* session may not be ready yet — benign */ }
  // Prevent web terminal clients (smaller viewport) from shrinking the
  // tmux window. If a web client at 80x24 causes tmux to resize the window
  // down, reflowed content shifts buffer positions and historical output
  // leaks into the streaming card.
  // window-size largest exists since tmux 3.1; skip on known-older builds.
  // Unknown version: keep trying (best-effort inside its own try/catch so an
  // unsupported option on older tmux never aborts the base options above).
  const version = getTmuxVersionCached();
  if (version === null || tmuxVersionAtLeast(version, 3, 1)) {
    try {
      execFileSync('tmux', [
        ...socketArgs,
        'set-option', '-t', target, 'window-size', 'largest',
      ], options);
    } catch { /* unsupported on older tmux or session gone — benign */ }
  }
}

/** Classify a shell binary path by basename. Returns null for shells whose
 *  syntax we don't support (nu, csh, tcsh, ...). */
function classifyShell(path: string): ShellKind | null {
  const base = basename(path);
  if (base === 'bash') return 'bash';
  if (base === 'zsh') return 'zsh';
  if (base === 'fish') return 'fish';
  if (base === 'sh' || base === 'dash' || base === 'ash') return 'sh';
  return null;
}

export function shellKindForPath(path: string): ShellKind {
  return classifyShell(path) ?? 'sh';
}

/**
 * Resolve a per-bot `launchShell` override (BotConfig.launchShell) to an
 * absolute, executable, classifiable shell path. Accepts either an absolute
 * path (`/usr/bin/zsh`) or a bare name (`zsh`) — the latter is searched in the
 * conventional shell locations. Returns null when the override can't be honored
 * (not found / not executable / unsupported syntax like nu/csh/tcsh), so the caller
 * falls back to the normal `$SHELL` resolution with a warning.
 *
 * The override is the escape hatch for users whose login `$SHELL` (e.g. bash)
 * has an rcfile that `exec`-trampolines into another shell: pinning
 * `launchShell: zsh` makes botmux launch the CLI under zsh directly, sidestepping
 * the bash `.bashrc` `exec zsh` entirely. (Caveat surfaced in docs: PATH/nvm/pnpm
 * must then live in the pinned shell's rcfiles, not the bypassed one.)
 */
export function resolveShellOverride(override: string): ShellSpec | null {
  const raw = override.trim();
  if (!raw) return null;
  const candidates = raw.includes('/')
    ? [raw]
    : [`/bin/${raw}`, `/usr/bin/${raw}`, `/usr/local/bin/${raw}`, `/opt/homebrew/bin/${raw}`];
  for (const candidate of candidates) {
    if (!isExecutable(candidate)) continue;
    const kind = classifyShell(candidate);
    if (!kind) {
      logger.warn(
        `[tmux-backend] launchShell=${override} resolved to ${candidate} which is not bash/zsh/fish/sh; ` +
        `ignoring override (our wrapper would break under it).`,
      );
      return null;
    }
    return specForKind(candidate, kind);
  }
  logger.warn(`[tmux-backend] launchShell=${override} not found/executable; ignoring override.`);
  return null;
}

/**
 * Pick a shell to wrap the CLI launch in, returning the binary path plus the
 * exact argv flags needed for its rcfiles to load. A per-bot `launchShell`
 * override wins when it resolves; otherwise tries `$SHELL` first, then
 * `/bin/zsh` → `/bin/bash` → `/bin/sh`.
 *
 * If `$SHELL` is nu/csh/etc., emits a warning and falls back to a POSIX shell.
 *
 * Always returns a usable ShellSpec — the last-resort `/bin/sh` fallback is
 * close enough to universal that surfacing an error here would do more harm
 * than good. If `/bin/sh` is also missing, tmux's own spawn will fail with
 * a clear message.
 */
export function resolveUserShell(env: NodeJS.ProcessEnv = process.env, override?: string): ShellSpec {
  if (override) {
    const spec = resolveShellOverride(override);
    if (spec) return spec;
    // override unusable (not found / unsupported) → fall through to $SHELL.
  }
  const userShell = env.SHELL;
  if (userShell && isExecutable(userShell)) {
    const kind = classifyShell(userShell);
    if (kind) return specForKind(userShell, kind);
    logger.warn(
      `[tmux-backend] $SHELL=${userShell} is not bash/zsh/fish/sh; ` +
      `falling back to a POSIX shell for the wrapper.`,
    );
  }
  for (const candidate of ['/bin/zsh', '/bin/bash', '/bin/sh'] as const) {
    if (!isExecutable(candidate)) continue;
    const kind = classifyShell(candidate);
    if (!kind) continue;
    return specForKind(candidate, kind);
  }
  // /bin/sh missing too — return it anyway and let tmux surface the error.
  return specForKind('/bin/sh', 'sh');
}
