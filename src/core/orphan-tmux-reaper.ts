/**
 * Reap tmux SERVERS orphaned by a previous daemon generation.
 *
 * ─── Why this exists ────────────────────────────────────────────────────────
 *
 * `reapOrphanWorkers()` (worker-pool.ts) reaps botmux `__worker` processes
 * whose daemon was hard-killed. It does NOT touch the tmux server those
 * workers used — tmux servers survive daemon death by design.
 *
 * Failure mode (measured in production 2026-10-22, botmux 3.48 / tmux 3.6a):
 *   1. daemon dies / is restarted (upgrade, crash, host maintenance). The old
 *      tmux server keeps running with every managed pane in it.
 *   2. the new daemon's tmux traffic fails to reach the old server for any
 *      reason (probe timeout under load, socket path cleaned from /tmp, …)
 *      and a SECOND server is born, rebinding the SAME socket path. The old
 *      server keeps its unlinked socket and is now unreachable: `tmux -L
 *      <name> list-sessions` cannot see it, so botmux can never manage or
 *      kill it again.
 *   3. the new daemon cold-resumes the restored sessions. Each managed CLI
 *      (e.g. codex) is a long-lived process inside the OLD server still
 *      holding its per-session file locks. The fresh resume in the NEW server
 *      cannot acquire the lock and parks on the user-visible
 *      "🔒 This conversation is open in another app — Close it there and
 *      press R" screen. Observed: 19/48 sessions blocked at once; the orphan
 *      tree leaked ~13 GB RSS and a few CLIs kept spinning on forked
 *      sub-threads.
 *
 * ─── Managed sockets (post-#2107) ───────────────────────────────────────────
 *
 * Managed sessions are frozen to a tmux socket name in
 * `persistentBackendTarget.socketName`:
 *   • `undefined` — the host DEFAULT server (`$TMUX_TMPDIR/tmux-<uid>/default`),
 *     where every pre-#2107 record and /adopt live;
 *   • `'botmux'` (DEFAULT_MANAGED_TMUX_SOCKET) — the dedicated, isolated
 *     server (`$TMUX_TMPDIR/tmux-<uid>/botmux`) every NEW managed session
 *     uses.
 * The reaper MUST walk every socket a restored session can live on, not just
 * the default — on a host that has only ever run #2107-or-newer builds the
 * default socket hosts zero managed panes and a default-only census reaps
 * nothing while the actual displaced `-L botmux` server keeps every lock.
 *
 * ─── Identification ────────────────────────────────────────────────────────
 *
 * Because the displaced server is invisible on the socket, it is identified
 * the same way the incident was diagnosed live:
 *   • a kernel census of unix listeners bound to the socket pathname
 *     (/proc/net/unix on Linux, lsof -U on macOS — both keep reporting the
 *     ORIGINAL bound pathname after unlink; verified on Linux 5.15 and macOS
 *     tmux 3.6a);
 *   • `tmux -L <name> display-message -p '#{pid}'` names the reachable owner;
 *     any OTHER tmux process listening on the same pathname is displaced;
 *   • and it is provably botmux-spawned: the server process's booting argv
 *     carries `new-session -s bmx-…` / `bmx-diag-…` / `bmx-reap-bootstrap-…`
 *     (Linux /proc/<pid>/cmdline and macOS `ps` both keep the first client's
 *     argv for the server's whole lifetime). A server whose booting argv is a
 *     user's own interactive session is never reaped even when botmux panes
 *     later attach to it: on a shared socket its user sessions die too, so
 *     the conservative choice is to leave it.
 *
 * ─── Conservatism ──────────────────────────────────────────────────────────
 *
 *   • Census-first: a socket with NO listener in the kernel census is skipped
 *     outright — no probe and, crucially on the default socket, no server is
 *     ever booted just to probe (that would recreate the shared-server
 *     footprint #2107 exists to remove). tmux does not auto-spawn a server on
 *     a missing socket for display/list/has-session (verified: clean ENOENT),
 *     so probing a populated path is side-effect-free; the ONLY place a server
 *     may be booted is the disposable bootstrap, and only when a listener
 *     already exists that no reachable owner answers for.
 *   • Never reaps while the reachable owner cannot be identified (probe
 *     timeout / spawn failure). A busy server's accept backlog can momentarily
 *     answer ECONNREFUSED; "can't tell" never escalates into a kill.
 *   • Never reaps a process without a botmux fingerprint — a user's own
 *     interactive tmux is left strictly alone.
 *   • Cross-daemon safe: several per-bot daemons share the hosts' tmux
 *     sockets; per-pid bootstrap names avoid collisions, and racing peers
 *     simply get ESRCH on the kill.
 *   • Default OFF: daemon.ts invokes this only when the machine-wide
 *     experimental Dashboard switch is enabled. BOTMUX_DISABLE_ORPHAN_TMUX_REAP
 *     =1 remains an emergency kill-switch on top of that.
 *   • SIGTERM is followed by a bounded liveness wait so restore cold-resumes
 *     only after tmux's orderly pane teardown (which releases managed CLIs'
 *     file locks); a server still alive at the deadline is left and reported,
 *     never escalated to SIGKILL (the session-scope teardown on the recovery
 *     path handles stragglers independently).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, readlinkSync, readdirSync, readFileSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import type { ProcSnapshot } from './worker-pool.js';
import { listProcesses } from './worker-pool.js';
import { tmuxEnv } from '../setup/ensure-tmux.js';
import {
  preferredManagedTmuxSocket,
  managedTmuxCandidateSockets,
  normaliseTmuxSocketName,
  tmuxSocketArgs,
} from '../adapters/backend/tmux-socket.js';
import { resolveTmuxSocketRoot, tmuxSocketPathIn } from '../adapters/backend/tmux-socket-root.js';
import { logger } from '../utils/logger.js';
import {
  listeningServersOnPath,
  newestBotmuxListener,
  recoverNewestBotmuxSocket,
  procStartTicks,
  procIsBotmuxListener,
} from './tmux-server-guard.js';

/** A pid holding a unix socket bound to a pathname. */
export interface SocketBinding {
  pid: number;
  /** Bound socket pathname (server listeners only — client ends have none). */
  path: string;
}

/** Minimal lstat result needed to validate socket directory and file safety boundaries. */
export interface SocketBoundaryStat {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  uid: number;
}

type SocketName = string | undefined;

/** Result of a reachable-owner probe against one tmux socket. */
type OwnerProbe =
  | { kind: 'reachable'; pid: number }
  | { kind: 'down' }
  | { kind: 'unknown' };

export interface ReaperSeam {
  /** Live process table. Defaults to the shared {@link listProcesses}. */
  procs?: ProcSnapshot[];
  /** Pid → bound unix-socket pathnames. Defaults: /proc/net/unix, lsof. */
  socketBindings?: SocketBinding[];
  /**
   * Pid of the tmux server answering on the DEFAULT socket, or null when no
   * reachable server can be identified (timeout / spawn failure). Used ONLY by
   * the back-compat single-socket {@link reapOrphanTmuxServers} entry point;
   * the multi-socket orchestrator probes each socket itself.
   */
  reachableServerPid?: number | null;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Liveness probe used for the bounded post-SIGTERM wait. Defaults to kill -0. */
  isAlive?: (pid: number) => boolean;
  /** Wait used by the post-SIGTERM bounded wait. Defaults to a synchronous sleep. */
  sleep?: (ms: number) => void;
  /** Monotonic clock (ms) used to bound the post-SIGTERM wait and guard against clock rollback. Defaults to performance.now(). */
  nowMs?: () => number;
  /** Second owner-pid probe for the TOCTOU guard. Tests inject it; defaults to a
   *  fresh `tmux display-message` probe on the same socket. */
  reProbeReachableServerPid?: (socketName: SocketName) => number | null;
  /** First owner-pid probe. Tests inject it; defaults to a live tmux probe. */
  probeReachableServerPid?: (socketName: SocketName) => number | null;
  /**
   * Final live identity re-verification immediately before SIGTERM. Returning
   * false (or throwing) withholds the signal to prevent PID-reuse mis-kills.
   * When omitted on the real production path (`procs` not injected), the reaper
   * verifies live botmux argv and captured start-time ticks automatically.
   */
  verifyCandidateBeforeKill?: (pid: number) => boolean;
  /**
   * Per-socket reachable-owner probe for the orchestrator: 'reachable' carries
   * the pid; 'down' means tmux authoritatively answered "no server" (a bootstrap
   * may boot one); 'unknown' is a timeout/spawn failure (skip this socket).
   */
  probeOwner?: (socketName: SocketName) => OwnerProbe;
  /** Boot a disposable bootstrap session on the socket to pin a fresh owner. */
  bootstrap?: (socketName: SocketName, sessionName: string) => boolean;
  /** Remove a bootstrap session previously created on the socket. */
  cleanupBootstrap?: (socketName: SocketName, sessionName: string) => void;
  /** Kernel listener census for the owner-down SIGUSR1 recovery branch and the
   *  final pre-SIGTERM socket-binding revalidation. When injected, the latter
   *  is exercised even with an injected `procs` snapshot; production always
   *  re-reads the live census instead of trusting startup socket bindings.
   *  Defaults to the /proc + lsof census in tmux-server-guard. */
  listeningServerPids?: (socketPath: string, platform: NodeJS.Platform) => number[] | null;
  /** Process start-time order used by the recovery branch and pre-kill verification (defaults to procStartTicks). */
  startTicks?: (pid: number) => number | null;
  /**
   * Live botmux-argv fingerprint for the SIGUSR1 recovery branch and pre-kill
   * verification. Defaults to a fresh /proc (Linux) or ps (macOS) read per pid
   * — NOT the startup `procs` snapshot, whose stale argv could be paired with
   * a reused pid's new birth identity. Tests inject it to stay deterministic.
   */
  isBotmuxListener?: (pid: number) => boolean;
  /** Socket-file presence check used by the recovery branch (defaults to lstatSync). */
  socketFilePresent?: () => boolean | null;
  /** SIGUSR1 send used by the recovery branch (defaults to process.kill). */
  recreateSocket?: (pid: number) => void;
  /** Filesystem lstat seam for socket-directory / socket-path symlink & uid ownership checks. Defaults to lstatSync. */
  lstat?: (path: string) => SocketBoundaryStat;
  /** Filesystem realpath seam for resolving the socket root directory only. Defaults to realpathSync. */
  realpath?: (path: string) => string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  platform?: NodeJS.Platform;
}

const BOTMUX_SESSION_NAME_RE = /^(?:bmx(?:-diag)?-[0-9a-f]{8}|bmx-reap-bootstrap-\d+)$/;
const TMUX_GLOBAL_VALUE_FLAGS = new Set(['c', 'f', 'L', 'S', 'T']);
const TMUX_GLOBAL_BOOL_FLAGS = new Set(['2', 'C', 'D', 'l', 'N', 'u', 'V', 'v']);
const TMUX_NEW_SESSION_VALUE_FLAGS = new Set(['c', 'e', 'f', 'F', 'n', 's', 't', 'x', 'y']);
const TMUX_NEW_SESSION_BOOL_FLAGS = new Set(['A', 'd', 'D', 'E', 'P', 'X']);
const TMUX_FORMAT_VAR_RE = /^#\{[A-Za-z0-9_:]+\}$/;

/**
 * Strictly validate a target PID before signalling or recording it from kernel
 * censuses: rejects 0 (current process group), negative PIDs (-1 = all user
 * processes), PID 1 (init/launchd), non-integers, and our own PID.
 */
export function isValidTargetPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid;
}

/**
 * Validate and normalize a tmux socket name for the reaper.
 * - `undefined`, whitespace-only strings, and `'default'` normalize to
 *   `undefined` (the default tmux server).
 * - Other names use the same normalization contract as session creation and
 *   persisted targets: a plain 1–64 character `[A-Za-z0-9_.-]` label, excluding
 *   only `.` and `..`. In particular, leading `-`, leading `.`, and embedded
 *   `..` are valid because the label is passed as a distinct `-L` argv value,
 *   never reparsed as a shell option or path separator.
 * - Invalid names return `null` so callers fail closed and drop them.
 */
export function normalizeReaperSocketName(name: string | undefined): string | undefined | null {
  if (name === undefined) return undefined;
  if (typeof name !== 'string' || /[\0\r\n]/.test(name)) return null;
  try {
    return normaliseTmuxSocketName(name);
  } catch {
    return null;
  }
}

/** argv[0] of a process is the tmux binary (tolerates leading whitespace from ps). */
function isTmuxBinary(cmd: string): boolean {
  const trimmed = cmd.trimStart();
  if (!trimmed) return false;
  let end = 0;
  while (end < trimmed.length && !/\s/.test(trimmed[end]!)) end += 1;
  return basename(trimmed.slice(0, end)) === 'tmux';
}

/** Linear O(n) shell-quote-aware tokenizer for process command lines. */
function tokenizeCommandLine(cmd: string): string[] {
  const tokens: string[] = [];
  const n = cmd.length;
  let i = 0;
  while (i < n) {
    while (i < n && (cmd[i] === ' ' || cmd[i] === '\t' || cmd[i] === '\n' || cmd[i] === '\r' || cmd[i] === '\0')) {
      i += 1;
    }
    if (i >= n) break;
    let token = '';
    let quote: '"' | "'" | null = null;
    while (i < n) {
      const ch = cmd[i]!;
      if (quote !== null) {
        if (ch === quote) {
          quote = null;
          i += 1;
        } else if (quote === '"' && ch === '\\' && i + 1 < n) {
          token += cmd[i + 1]!;
          i += 2;
        } else {
          token += ch;
          i += 1;
        }
      } else {
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\0') {
          break;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          i += 1;
        } else if (ch === '\\' && i + 1 < n) {
          token += cmd[i + 1]!;
          i += 2;
        } else {
          token += ch;
          i += 1;
        }
      }
    }
    tokens.push(token);
  }
  return tokens;
}

/**
 * The booting session of every botmux tmux server is named `bmx-<id>` /
 * `bmx-diag-<id>` (TmuxBackend.sessionName / diagnosticSessionName) and the
 * server inherits the first `tmux new-session -s bmx-…` client's argv on both
 * macOS and Linux for its whole lifetime (Linux only renames the thread COMM;
 * /proc cmdline keeps the original argv). The reaper's own one-shot bootstrap
 * session is included: it can itself boot a fresh server whose argv stays
 * `bmx-reap-bootstrap-<pid>` forever (later real sessions attach, they do not
 * change the server argv), so without this alternative a server the reaper
 * booted would be unreapable after the next socket displacement.
 *
 * The fingerprint is socket-agnostic and parsed with a linear O(n) option
 * scanner that stops at `--` or the first positional shell-command argument so
 * user commands or flag values mentioning `-s bmx-…` can never spoof ownership.
 */
export function argvCarriesBotmuxSession(cmd: string): boolean {
  const tokens = tokenizeCommandLine(cmd);
  if (tokens.length === 0) return false;

  // Locate the `new-session` subcommand after argv[0] and optional tmux global
  // options, or directly at tokens[0] when a caller passes subcommand argv.
  let i = 0;
  if (tokens[0] !== 'new-session') {
    i = 1;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok === 'new-session') break;
      if (tok === '--' || !tok.startsWith('-') || tok.length === 1) return false;
      for (let j = 1; j < tok.length; j += 1) {
        const flag = tok[j]!;
        if (TMUX_GLOBAL_VALUE_FLAGS.has(flag)) {
          if (j === tok.length - 1) {
            i += 1;
            if (i >= tokens.length) return false;
          }
          break;
        }
        if (!TMUX_GLOBAL_BOOL_FLAGS.has(flag)) return false;
      }
      i += 1;
    }
  }
  if (i >= tokens.length || tokens[i] !== 'new-session') return false;
  i += 1;

  let sessionName: string | null = null;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === '--') break;
    if (!tok.startsWith('-') || tok.length === 1 || tok.startsWith('--')) break;

    let unknownFlag = false;
    for (let j = 1; j < tok.length; j += 1) {
      const flag = tok[j]!;
      if (TMUX_NEW_SESSION_VALUE_FLAGS.has(flag)) {
        let value: string;
        if (j < tok.length - 1) {
          value = tok.slice(j + 1);
        } else {
          i += 1;
          if (i >= tokens.length) return false;
          value = tokens[i]!;
        }
        if (flag === 's') {
          if (sessionName !== null) return false;
          sessionName = value;
        } else if (flag === 'F' && j === tok.length - 1) {
          // Flattened /proc/<pid>/cmdline or ps output splits multi-field
          // `-F "#{pid} #{session_id} ..."` into adjacent `#{...}` tokens.
          while (i + 1 < tokens.length && TMUX_FORMAT_VAR_RE.test(tokens[i + 1]!)) {
            i += 1;
          }
        }
        break;
      }
      if (!TMUX_NEW_SESSION_BOOL_FLAGS.has(flag)) {
        unknownFlag = true;
        break;
      }
    }
    if (unknownFlag) break;
    i += 1;
  }

  return sessionName !== null && BOTMUX_SESSION_NAME_RE.test(sessionName);
}

/** Filesystem pathname of a tmux server socket (undefined name = default).
 *  The root follows tmux's own resolution (a $TMUX_TMPDIR that is not an
 *  existing directory falls back to /tmp) so the reaper looks at the socket
 *  the server really listens on. Invalid socket names are rejected. */
export function defaultSocketPath(
  env: NodeJS.ProcessEnv,
  uid: number,
  socketName?: string,
): string {
  const normalized = normalizeReaperSocketName(socketName);
  if (normalized === null) {
    throw new Error(`invalid tmux socket name: ${JSON.stringify(socketName)}`);
  }
  return tmuxSocketPathIn(resolveTmuxSocketRoot(env), uid, normalized);
}

/**
 * Every pathname a listener on `socketPath` (`<root>/tmux-<uid>/<name>`) might
 * be reported under. Only the `socketRoot` layer is canonicalized via
 * `realpath`:
 *   • never follows a symlink at `tmux-<uid>` (prevents symlink hijacking into
 *     another user's or foreign directory);
 *   • still resolves `/tmp` → `/private/tmp` on macOS even when `tmux-<uid>`
 *     itself was cleaned (ENOENT), preventing missed orphan matches.
 */
export function socketPathSpellings(
  socketPath: string,
  resolveRealpath: (path: string) => string = realpathSync,
): Set<string> {
  const out = new Set<string>([socketPath]);
  const socketDir = dirname(socketPath);
  const socketRoot = dirname(socketDir);
  const uidDirName = basename(socketDir);
  const sockBase = basename(socketPath);
  try {
    const realRoot = resolveRealpath(socketRoot);
    out.add(join(realRoot, uidDirName, sockBase));
  } catch {
    // Keep original spelling when root cannot be resolved.
  }
  return out;
}

/**
 * Validate that `<root>/tmux-<uid>` and `<root>/tmux-<uid>/<name>` are safe to
 * operate on: if the per-uid directory exists it must be a real directory
 * (not a symlink) owned by `expectedUid`; if the socket path exists it must
 * not be a symlink and must be owned by `expectedUid`. Missing paths (ENOENT)
 * are allowed so normal ENOENT recovery and synthetic unit tests proceed.
 */
function verifySocketBoundary(
  socketPath: string,
  expectedUid: number,
  lstat: (path: string) => SocketBoundaryStat,
): { ok: true } | { ok: false; reason: string } {
  const socketDir = dirname(socketPath);
  let dirExists = false;
  try {
    const dirStat = lstat(socketDir);
    if (dirStat.isSymbolicLink()) {
      return { ok: false, reason: `socket directory ${socketDir} is a symlink` };
    }
    if (!dirStat.isDirectory()) {
      return { ok: false, reason: `socket directory ${socketDir} is not a directory` };
    }
    if (dirStat.uid !== expectedUid) {
      return { ok: false, reason: `socket directory ${socketDir} uid ${dirStat.uid} does not match expected uid ${expectedUid}` };
    }
    dirExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { ok: false, reason: `failed to lstat socket directory ${socketDir}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (dirExists) {
    try {
      const sockStat = lstat(socketPath);
      if (sockStat.isSymbolicLink()) {
        return { ok: false, reason: `socket path ${socketPath} is a symlink` };
      }
      if (sockStat.uid !== expectedUid) {
        return { ok: false, reason: `socket path ${socketPath} uid ${sockStat.uid} does not match expected uid ${expectedUid}` };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return { ok: false, reason: `failed to lstat socket path ${socketPath}: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
  }

  return { ok: true };
}

const PROC_NET_UNIX_ROW_RE = /^\s*(\S+)\s+(\S+)\s+(\S+)\s+([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+(\d+)[ \t]+(.+)$/;

/**
 * Parse Linux `/proc/net/unix` and return `inode -> absolute socket path` for
 * LISTENING `SOCK_STREAM` sockets only (`Type === 0001`, `Flags === 00010000`,
 * `St === 01`). Preserves spaces in socket paths and strips trailing `\r`.
 */
export function parseProcNetUnixListeningInodes(content: string): Map<string, string> {
  const inodeToPath = new Map<string, string>();
  for (const rawLine of content.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const match = PROC_NET_UNIX_ROW_RE.exec(line);
    if (!match) continue;
    const flags = match[4]!.toUpperCase();
    const type = match[5]!;
    const state = match[6]!;
    const inode = match[7]!;
    const path = match[8]!;
    if (type !== '0001' || flags !== '00010000' || state !== '01') continue;
    if (!path.startsWith('/')) continue;
    inodeToPath.set(inode, path);
  }
  return inodeToPath;
}

/**
 * Linux: map pids to unix socket PATHNAMES they LISTEN on, via
 * /proc/net/unix (inode → pathname) + /proc/<pid>/fd/* (pid → inode).
 * Only LISTENING SOCK_STREAM sockets are included; connected client endpoints
 * are filtered out. A listener whose socket file was unlinked KEEPS its
 * original bound pathname in /proc/net/unix — this is what makes a displaced
 * server visible to the census at all.
 */
function linuxSocketBindings(): SocketBinding[] {
  const inodeToPath = parseProcNetUnixListeningInodes(readFileSync('/proc/net/unix', 'utf8'));
  if (inodeToPath.size === 0) return [];
  const bindings: SocketBinding[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!isValidTargetPid(pid)) continue;
    let fds: string[];
    try { fds = readdirSync(`/proc/${entry}/fd`); } catch { continue; }
    for (const fd of fds) {
      let target: string;
      try { target = readlinkSync(`/proc/${entry}/fd/${fd}`); } catch { continue; }
      const m = /^socket:\[(\d+)\]$/.exec(target);
      if (!m) continue;
      const path = inodeToPath.get(m[1]!);
      if (path) bindings.push({ pid, path });
    }
  }
  return bindings;
}

/**
 * macOS / other Unix: parse one `lsof -U -F pcn` dump. Records are `p<pid>`
 * then per-open-file lines (`f…`, `t…`, `n<name>`). A bound unix server
 * socket renders its absolute pathname; a connected client end renders
 * `->0x…`, which is filtered out. Malformed or non-target PID records reset
 * the active PID to `null` so no subsequent `n` lines can inherit a stale or
 * invalid PID (such as 0, -1, 1, or process.pid).
 */
export function parseLsofSocketBindings(stdout: string): SocketBinding[] {
  const bindings: SocketBinding[] = [];
  let pid: number | null = null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('p')) {
      const pidText = line.slice(1);
      if (/^\d+$/.test(pidText)) {
        const parsed = Number(pidText);
        pid = isValidTargetPid(parsed) ? parsed : null;
      } else {
        pid = null;
      }
    } else if (line.startsWith('n') && pid !== null) {
      const path = line.slice(1);
      if (path.startsWith('/')) bindings.push({ pid, path });
    }
  }
  return bindings;
}

const MAC_LSOF_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function macSocketBindings(): SocketBinding[] {
  // lsof ships at /usr/sbin on macOS and is not present in some minimal Linux
  // images; it is only invoked on darwin here. Bound the call so a wedged
  // lsof can never block daemon startup (fail closed → reap nothing).
  const r = spawnSync('lsof', ['-U', '-F', 'pcn'], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: MAC_LSOF_MAX_BUFFER_BYTES,
  });
  if (r.error || r.status !== 0 || !r.stdout) {
    const detail = r.error
      ? r.error.message
      : `status=${String(r.status)} signal=${String(r.signal)}`;
    logger.warn(`[tmux-reaper] lsof socket census failed, skipping reap: ${detail}`);
    return [];
  }
  return parseLsofSocketBindings(r.stdout);
}

function defaultSocketBindings(platform: NodeJS.Platform): SocketBinding[] {
  try {
    if (platform === 'linux') return linuxSocketBindings();
    if (platform === 'darwin') return macSocketBindings();
  } catch (err) {
    logger.warn(`[tmux-reaper] socket census failed, skipping reap: ${err instanceof Error ? err.message : String(err)}`);
  }
  return [];
}

/**
 * Probe the tmux server currently answering on a socket.
 *
 * Returns a pid on a clean answer; 'down' on tmux's authoritative "no server
 * on this socket" reply (ENOENT / no server running — no server is spawned by
 * display-message on a missing socket, verified on tmux 3.3a and 3.6a);
 * 'unknown' on a deadline or spawn failure — a healthy server's accept
 * backlog can momentarily overflow into ECONNREFUSED, which must never be
 * read as "down".
 */
/**
 * Classify a failed `tmux display-message -p '#{pid}'` invocation for the
 * reaper's owner probe. Only authoritative "no server running" / missing socket
 * file stderr counts as `'down'`; timeouts, signals, and transient connection
 * failures (e.g. ECONNREFUSED when a live server's accept backlog overflows)
 * stay `'unknown'` so the reaper never bootstraps a competing server against a
 * busy live owner.
 */
export function classifyReaperOwnerProbeError(err: unknown): OwnerProbe {
  const e = err as { code?: string; signal?: string; killed?: boolean; status?: unknown; stderr?: unknown } | null;
  if (!e || e.code === 'ETIMEDOUT' || e.signal || e.killed) return { kind: 'unknown' };
  if (typeof e.status !== 'number') return { kind: 'unknown' };
  const stderr = String(e.stderr ?? '').trim();
  // tmux's authoritative "no server" answers have two shapes (measured on
  // tmux 3.3/3.5/3.6):
  //   1. "no server running on <socket-path>" — tmux's own no-server line;
  //   2. "error connecting to <socket-path> (<errno>)" — the kernel errno is
  //      the FINAL parenthesised group.
  // A raw substring match anywhere in stderr is unsafe: the socket path is
  // interpolated into the message and TMUX_TMPDIR may contain words such as
  // "no such file or directory" (or spaces). A real ECONNREFUSED from a busy
  // accept backlog under such a path would otherwise be misread as authoritative
  // absence and drive the bootstrap/reap path against a live server.
  if (/^no server running\b/i.test(stderr)) return { kind: 'down' };
  const trailingErrno = /\(([^()]*)\)\s*$/.exec(stderr)?.[1]?.trim().toLowerCase();
  if (trailingErrno === 'no such file or directory') return { kind: 'down' };
  return { kind: 'unknown' };
}

function probeOwnerOnSocket(socketName: SocketName): OwnerProbe {
  try {
    const out = execFileSync('tmux', [...tmuxSocketArgs(socketName), 'display-message', '-p', '#{pid}'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: tmuxEnv(),
      timeout: 3000,
    });
    const pid = Number(out.trim());
    return isValidTargetPid(pid) ? { kind: 'reachable', pid } : { kind: 'unknown' };
  } catch (e: unknown) {
    return classifyReaperOwnerProbeError(e);
  }
}

/** Back-compat single-socket pid probe (null collapses 'down' and 'unknown'). */
function reachableTmuxServerPid(socketName: SocketName = undefined): number | null {
  const r = probeOwnerOnSocket(socketName);
  return r.kind === 'reachable' ? r.pid : null;
}

/**
 * Daemon-startup gate. The reaper performs automatic process kills, so it runs
 * only for the tmux backend AND the machine-wide experimental Dashboard switch
 * (default OFF). The env kill-switch inside the orchestrator is a separate,
 * independent layer.
 */
export function orphanTmuxReaperEnabled(backendType: string, featureEnabled: boolean): boolean {
  return backendType === 'tmux' && featureEnabled;
}

const BOOTSTRAP_PREFIX = 'bmx-reap-bootstrap-';

/** Create a disposable bootstrap session to pin a fresh reachable owner. */
function bootstrapOwner(socketName: SocketName, sessionName: string): boolean {
  try {
    execFileSync(
      'tmux',
      [...tmuxSocketArgs(socketName), 'new-session', '-d', '-s', sessionName, '-x', '80', '-y', '24'],
      { stdio: ['ignore', 'ignore', 'pipe'], env: tmuxEnv(), timeout: 5000 },
    );
    return true;
  } catch (err) {
    logger.warn(`[tmux-reaper] tmux bootstrap failed on ${socketName ?? 'default'}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function removeBootstrap(socketName: SocketName, sessionName: string): void {
  try {
    execFileSync('tmux', [...tmuxSocketArgs(socketName), 'kill-session', '-t', sessionName], {
      stdio: 'ignore',
      env: tmuxEnv(),
      timeout: 3000,
    });
  } catch { /* server already gone / concurrent cleanup — benign */ }
}

/**
 * Bounded wait after SIGTERM for tmux's orderly shutdown (pane teardown is what
 * releases managed CLIs' per-session file locks). The signal itself returning
 * proves nothing — the server may still be closing panes when restore starts.
 * A server still alive at the deadline is left running and reported; SIGKILL is
 * deliberately not used because recovery's session-scope teardown handles
 * straggler panes independently.
 */
const SERVER_EXIT_WAIT_TIMEOUT_MS = 3000;
const SERVER_EXIT_WAIT_POLL_MS = 100;
const SERVER_EXIT_WAIT_TOTAL_BUDGET_MS = 10_000;

/**
 * Build a live pre-kill identity verifier from start-time ticks captured when
 * the process table was snapshotted. Verifies both that the PID still carries a
 * live botmux argv and that its process start identity has not changed (blocking
 * PID-reuse mis-kills).
 */
export function createLiveCandidateVerifier(
  snapshotStartTicks: ReadonlyMap<number, number | null>,
  isBotmuxListener: (pid: number) => boolean,
  startTicks: (pid: number) => number | null,
): (pid: number) => boolean {
  return (pid: number): boolean => {
    if (!isValidTargetPid(pid)) return false;
    const expectedTicks = snapshotStartTicks.get(pid);
    if (expectedTicks === undefined || expectedTicks === null || !Number.isFinite(expectedTicks)) {
      return false;
    }
    if (!isBotmuxListener(pid)) return false;
    const currentTicks = startTicks(pid);
    return currentTicks !== null && Number.isFinite(currentTicks) && currentTicks === expectedTicks;
  };
}

function buildProductionCandidateVerifier(
  procs: ProcSnapshot[],
  platform: NodeJS.Platform,
  opts: Pick<ReaperSeam, 'startTicks' | 'isBotmuxListener'>,
): (pid: number) => boolean {
  const startTicksFn = opts.startTicks ?? ((pid: number) => procStartTicks(pid, platform));
  const isBotmuxFn = opts.isBotmuxListener ?? ((pid: number) => procIsBotmuxListener(pid, platform));
  const snapshotStartTicks = new Map<number, number | null>();
  for (const proc of procs) {
    if (!isValidTargetPid(proc.pid)) continue;
    if (!isTmuxBinary(proc.cmd) || !argvCarriesBotmuxSession(proc.cmd)) continue;
    try {
      snapshotStartTicks.set(proc.pid, startTicksFn(proc.pid));
    } catch {
      snapshotStartTicks.set(proc.pid, null);
    }
  }
  return createLiveCandidateVerifier(snapshotStartTicks, isBotmuxFn, startTicksFn);
}

/**
 * Revalidate the socket binding after live argv/start-time verification. The
 * startup process table, socket census, and start-time reads are not atomic:
 * without a fresh binding check, a replacement botmux process could inherit
 * the stale candidate PID's new ticks and be killed even though it never held
 * the old socket. An unreadable census fails closed.
 */
function buildLiveSocketBindingVerifier(
  socketPaths: ReadonlySet<string>,
  platform: NodeJS.Platform,
  opts: Pick<ReaperSeam, 'procs' | 'listeningServerPids'>,
): ((pid: number) => boolean) | undefined {
  // Fully synthetic unit tests inject procs without a listener census; retain
  // their existing deterministic path. Supplying a census explicitly opts into
  // the final binding check even with an injected process snapshot.
  if (opts.procs !== undefined && opts.listeningServerPids === undefined) return undefined;
  const census = opts.listeningServerPids ?? listeningServersOnPath;
  return (pid: number): boolean => {
    if (!isValidTargetPid(pid)) return false;
    for (const path of socketPaths) {
      let listeners: number[] | null;
      try {
        listeners = census(path, platform);
      } catch {
        return false;
      }
      if (!Array.isArray(listeners)) return false;
      if (listeners.includes(pid)) return true;
    }
    return false;
  };
}

function safeNowMs(nowMs: () => number): number {
  try {
    return nowMs();
  } catch {
    return Number.NaN;
  }
}

function safeReProbe(reProbe: () => number | null, socketName: SocketName): number | null {
  try {
    return reProbe();
  } catch (err) {
    logger.warn(`[tmux-reaper] owner re-probe failed on ${socketName ?? 'default'}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Core single-socket reap: given the reachable owner pid, terminate every
 * OTHER botmux-fingerprinted tmux process listening on that socket's
 * pathnames. Shared by the multi-socket orchestrator and the back-compat
 * {@link reapOrphanTmuxServers} entry point.
 */
function reapSocketOrphans(opts: {
  socketName: SocketName;
  liveOwnerPid: number;
  socketPaths: Set<string>;
  bindings: SocketBinding[];
  procs: ProcSnapshot[];
  kill: (pid: number, signal: NodeJS.Signals) => void;
  isAlive: (pid: number) => boolean;
  sleep: (ms: number) => void;
  nowMs: () => number;
  waitBudget: { usedMs: number };
  reProbe: () => number | null;
  verifyCandidateBeforeKill?: (pid: number) => boolean;
  verifyCandidateStillListening?: (pid: number) => boolean;
  socketPathForLog: string;
}): number {
  const { socketName, liveOwnerPid, socketPaths, bindings, procs, socketPathForLog, waitBudget } = opts;
  if (!isValidTargetPid(liveOwnerPid)) return 0;

  const procByPid = new Map<number, ProcSnapshot>();
  for (const p of procs) {
    if (isValidTargetPid(p.pid)) procByPid.set(p.pid, p);
  }

  const candidatePids: number[] = [];
  const seenCandidates = new Set<number>();
  for (const b of bindings) {
    if (!socketPaths.has(b.path)) continue;
    if (!isValidTargetPid(b.pid)) continue;
    if (b.pid === liveOwnerPid) continue;
    if (seenCandidates.has(b.pid)) continue;
    const proc = procByPid.get(b.pid);
    if (proc && isTmuxBinary(proc.cmd) && argvCarriesBotmuxSession(proc.cmd)) {
      seenCandidates.add(b.pid);
      candidatePids.push(b.pid);
    }
  }
  if (candidatePids.length === 0) return 0;

  let reaped = 0;
  for (const pid of candidatePids) {
    if (!isValidTargetPid(pid)) continue;

    // Live identity re-verification right before SIGTERM to block PID-reuse mis-kills.
    if (opts.verifyCandidateBeforeKill) {
      let verified = false;
      try {
        verified = Boolean(opts.verifyCandidateBeforeKill(pid));
      } catch (err) {
        logger.warn(`[tmux-reaper] pre-kill identity verification failed for pid=${pid}: ${err instanceof Error ? err.message : String(err)}`);
        verified = false;
      }
      if (!verified) {
        logger.warn(`[tmux-reaper] skipping SIGTERM for pid=${pid} on ${socketName ?? 'default'}: live identity verification failed`);
        continue;
      }
    }

    if (opts.verifyCandidateStillListening) {
      let stillListening = false;
      try {
        stillListening = Boolean(opts.verifyCandidateStillListening(pid));
      } catch (err) {
        logger.warn(`[tmux-reaper] pre-kill listener verification failed for pid=${pid}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!stillListening) {
        logger.warn(`[tmux-reaper] skipping SIGTERM for pid=${pid} on ${socketName ?? 'default'}: live socket-binding verification failed`);
        continue;
      }
    }

    // The identity probes above may block (notably macOS ps/lsof). Do the owner
    // re-probe AFTER them, immediately before SIGTERM: a candidate that became
    // the reachable owner during verification is no longer an orphan. This one
    // check also covers owner changes during a previous candidate's teardown
    // wait, so every candidate gets the same final TOCTOU guard.
    const ownerBeforeSignal = safeReProbe(opts.reProbe, socketName);
    if (ownerBeforeSignal !== liveOwnerPid || ownerBeforeSignal === pid) {
      logger.warn(`[tmux-reaper] reachable server changed during final pre-kill check on ${socketName ?? 'default'} (${liveOwnerPid} → ${ownerBeforeSignal}); aborting remaining candidates`);
      break;
    }

    let signaled: 'term' | 'esrch' | 'error' = 'term';
    try {
      // SIGTERM, not SIGKILL: tmux performs an orderly shutdown and closes its
      // panes itself, which releases the managed CLIs' per-session file locks
      // — cold-resumed sessions then recover immediately. Measured: the
      // incident server (743 descendants) exited within seconds of SIGTERM.
      opts.kill(pid, 'SIGTERM');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ESRCH') {
        signaled = 'esrch';
      } else {
        signaled = 'error';
        logger.warn(`[tmux-reaper] failed to signal orphaned tmux server pid=${pid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (signaled === 'error') continue;
    if (signaled === 'esrch') {
      reaped += 1;
      continue;
    }

    // Bounded wait for the orderly teardown before restore cold-resumes managed
    // CLIs (a pane ignoring SIGHUP can survive its server, in which case the
    // lock is not released here; recovery's session-scope teardown is the
    // independent backstop). Protected by monotonic clock clamping and both a
    // per-candidate timeout and a pass-wide total wait budget.
    const probeAlive = (): { alive: boolean; errored: boolean } => {
      try {
        return { alive: Boolean(opts.isAlive(pid)), errored: false };
      } catch (err) {
        logger.warn(`[tmux-reaper] liveness probe failed for pid=${pid}; treating as alive (fail-closed): ${err instanceof Error ? err.message : String(err)}`);
        return { alive: true, errored: true };
      }
    };

    let check = probeAlive();
    let waited = 0;
    while (
      check.alive
      && !check.errored
      && waited < SERVER_EXIT_WAIT_TIMEOUT_MS
      && waitBudget.usedMs < SERVER_EXIT_WAIT_TOTAL_BUDGET_MS
    ) {
      const remainingCandidate = SERVER_EXIT_WAIT_TIMEOUT_MS - waited;
      const remainingTotal = SERVER_EXIT_WAIT_TOTAL_BUDGET_MS - waitBudget.usedMs;
      const stepMs = Math.min(SERVER_EXIT_WAIT_POLL_MS, remainingCandidate, remainingTotal);
      if (stepMs <= 0) break;

      const before = safeNowMs(opts.nowMs);
      try {
        opts.sleep(stepMs);
      } catch (err) {
        logger.warn(`[tmux-reaper] sleep failed while waiting for pid=${pid} exit: ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
      const after = safeNowMs(opts.nowMs);
      const clockDelta = Number.isFinite(before) && Number.isFinite(after)
        ? Math.max(0, after - before)
        : 0;
      const elapsed = Math.max(stepMs, clockDelta);
      waited += elapsed;
      waitBudget.usedMs += elapsed;
      check = probeAlive();
    }
    if (check.alive) {
      logger.warn(`[tmux-reaper] orphaned tmux server pid=${pid} still alive after bounded post-SIGTERM wait; leaving it for this pass (restore may contend on its CLI locks; session-scope teardown is the backstop)`);
      continue;
    }
    reaped += 1;
    logger.warn(`[tmux-reaper] reaped orphaned tmux server pid=${pid}: unreachable on ${socketPathForLog} (socket ${socketName ?? 'default'}) but still hosting botmux sessions (previous daemon generation gone)`);
  }
  return reaped;
}

/**
 * Back-compat single-socket entry point (DEFAULT socket). Kept for callers and
 * the unit tests that pin one reachable pid via the seam; the daemon uses the
 * multi-socket {@link ensureServerThenReapOrphanTmuxServers}.
 */
export function reapOrphanTmuxServers(opts: ReaperSeam = {}): number {
  const env = opts.env ?? process.env;
  if (env.BOTMUX_DISABLE_ORPHAN_TMUX_REAP === '1') return 0;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'darwin') return 0;
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (uid < 0) return 0;

  try {
    const socketRoot = resolveTmuxSocketRoot(env);
    const socketPath = tmuxSocketPathIn(socketRoot, uid, undefined);
    const expectedDir = join(socketRoot, `tmux-${uid}`);
    if (dirname(socketPath) !== expectedDir || basename(socketPath) !== 'default') {
      logger.warn(`[tmux-reaper] default socket path ${socketPath} escaped expected boundary ${expectedDir}; skipping reap`);
      return 0;
    }

    const lstat = opts.lstat ?? lstatSync;
    const boundary = verifySocketBoundary(socketPath, uid, lstat);
    if (!boundary.ok) {
      logger.warn(`[tmux-reaper] ${boundary.reason}; skipping reap`);
      return 0;
    }

    const liveOwnerPid = opts.reachableServerPid !== undefined
      ? opts.reachableServerPid
      : (opts.probeReachableServerPid ?? reachableTmuxServerPid)(undefined);
    if (liveOwnerPid === null || liveOwnerPid === undefined || !isValidTargetPid(liveOwnerPid)) return 0;

    const bindings = opts.socketBindings ?? defaultSocketBindings(platform);
    if (bindings.length === 0) return 0;
    const procs = opts.procs ?? listProcesses();
    const kill = opts.kill ?? ((pid, signal) => { process.kill(pid, signal); });
    const isAlive = opts.isAlive ?? defaultIsAlive;
    const sleep = opts.sleep ?? defaultSleep;
    const nowMs = opts.nowMs ?? defaultNowMs;
    const realpath = opts.realpath ?? realpathSync;
    const verifyCandidateBeforeKill = opts.verifyCandidateBeforeKill
      ?? (opts.procs === undefined ? buildProductionCandidateVerifier(procs, platform, opts) : undefined);
    const socketPaths = socketPathSpellings(socketPath, realpath);
    const verifyCandidateStillListening = buildLiveSocketBindingVerifier(socketPaths, platform, opts);

    return reapSocketOrphans({
      socketName: undefined,
      liveOwnerPid,
      socketPaths,
      bindings,
      procs,
      kill,
      isAlive,
      sleep,
      nowMs,
      waitBudget: { usedMs: 0 },
      verifyCandidateBeforeKill,
      verifyCandidateStillListening,
      socketPathForLog: socketPath,
      reProbe: () => {
        if (opts.reachableServerPid === undefined || opts.reProbeReachableServerPid !== undefined) {
          return (opts.reProbeReachableServerPid ?? reachableTmuxServerPid)(undefined);
        }
        return liveOwnerPid;
      },
    });
  } catch (err) {
    logger.warn(`[tmux-reaper] single-socket reap failed; skipping to protect daemon startup: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}

function defaultIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (err) {
    // EPERM means alive but not ours to signal — treat as alive (do not reap).
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function defaultSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultNowMs(): number {
  return performance.now();
}

function normalizeAndDedupeSocketNames(
  names: Iterable<string | undefined>,
  sourceLabel: string,
): Array<string | undefined> {
  const out: Array<string | undefined> = [];
  for (const raw of names) {
    const normalized = normalizeReaperSocketName(raw);
    if (normalized === null) {
      logger.warn(`[tmux-reaper] ignoring invalid socket name from ${sourceLabel}: ${JSON.stringify(raw)}`);
      continue;
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * Sockets the daemon walks at startup: every socket a persisted ACTIVE tmux
 * session is frozen to, plus the default socket (legacy / #2107-prior records
 * and /adopt) and the current preferred managed socket (new sessions).
 * Normalizes blank/`'default'` to `undefined`, drops invalid names, and dedupes.
 */
export function reaperCandidateSocketNames(
  recordedSocketNames: Iterable<string | undefined>,
  env: NodeJS.ProcessEnv = process.env,
): Array<string | undefined> {
  const combined: Array<string | undefined> = [];
  for (const name of recordedSocketNames) combined.push(name);
  for (const name of managedTmuxCandidateSockets(undefined, preferredManagedTmuxSocket(env))) {
    combined.push(name);
  }
  return normalizeAndDedupeSocketNames(combined, 'candidate-list');
}

/**
 * Multi-socket daemon-startup entry point.
 *
 * For each candidate socket (default + dedicated + any per-session frozen
 * name):
 *   1. normalize & validate socket name + directory/symlink boundary;
 *   2. kernel census of listeners bound to its pathname — NONE ⇒ skip without
 *      probing or booting anything (census-first, no shared-server churn);
 *   3. probe the reachable owner (`tmux -L <name> display-message`);
 *      • reachable → reap displaced listeners against it;
 *      • tmux-authoritative "down" WITH a listener present ⇒ a displaced,
 *        unreachable server exists: attempt non-forking SIGUSR1 recovery when
 *        generation order is provable, else fail closed on census/ordering
 *        uncertainty, and only fall back to a disposable bootstrap session
 *        when no recoverable generation remains (or SIGUSR1 leaves it down);
 *      • unknown (timeout / spawn failure) ⇒ skip this socket.
 *
 * `socketNames` defaults to the production candidate set; tests inject a seam
 * object for every side-effecting operation. Returns servers reaped.
 */
export function ensureServerThenReapOrphanTmuxServers(
  opts: ReaperSeam & { socketNames?: Array<string | undefined> } = {},
): number {
  const env = opts.env ?? process.env;
  if (env.BOTMUX_DISABLE_ORPHAN_TMUX_REAP === '1') return 0;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'darwin') return 0;
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (uid < 0) return 0;

  let socketNames: Array<string | undefined>;
  let bindings: SocketBinding[];
  let procs: ProcSnapshot[];
  try {
    socketNames = opts.socketNames !== undefined
      ? normalizeAndDedupeSocketNames(opts.socketNames, 'socketNames')
      : reaperCandidateSocketNames([], env);
    bindings = opts.socketBindings ?? defaultSocketBindings(platform);
    procs = opts.procs ?? listProcesses();
  } catch (err) {
    logger.warn(`[tmux-reaper] startup census/process snapshot failed; skipping reap to protect daemon startup: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }

  const probeOwner = opts.probeOwner ?? probeOwnerOnSocket;
  const bootstrap = opts.bootstrap ?? bootstrapOwner;
  const cleanupBootstrap = opts.cleanupBootstrap ?? removeBootstrap;
  const kill = opts.kill ?? ((pid, signal) => { process.kill(pid, signal); });
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const sleep = opts.sleep ?? defaultSleep;
  const nowMs = opts.nowMs ?? defaultNowMs;
  const lstat = opts.lstat ?? lstatSync;
  const realpath = opts.realpath ?? realpathSync;
  const verifyCandidateBeforeKill = opts.verifyCandidateBeforeKill
    ?? (opts.procs === undefined ? buildProductionCandidateVerifier(procs, platform, opts) : undefined);
  const waitBudget = { usedMs: 0 };

  let total = 0;
  for (const socketName of socketNames) {
    // The reaper is a best-effort daemon-startup pass and runs inside daemon
    // startup: any failure for ONE socket (a signal race, a census read error,
    // a seam/probe throw) must be contained here and move to the next socket,
    // never escape to the daemon's top-level catch and exit the process.
    let bootstrappedSession: string | null = null;
    const cleanupBootstrapOnce = (): void => {
      const session = bootstrappedSession;
      if (!session) return;
      bootstrappedSession = null;
      try {
        cleanupBootstrap(socketName, session);
      } catch (cleanupErr) {
        logger.warn(`[tmux-reaper] bootstrap cleanup failed on ${socketName ?? 'default'}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
      }
    };

    try {
      const socketRoot = resolveTmuxSocketRoot(env);
      const socketPath = tmuxSocketPathIn(socketRoot, uid, socketName);
      const expectedDir = join(socketRoot, `tmux-${uid}`);
      if (dirname(socketPath) !== expectedDir || basename(socketPath) !== (socketName ?? 'default')) {
        logger.warn(`[tmux-reaper] socket path ${socketPath} escaped expected boundary ${expectedDir}; skipping this socket`);
        continue;
      }

      const boundary = verifySocketBoundary(socketPath, uid, lstat);
      if (!boundary.ok) {
        logger.warn(`[tmux-reaper] ${boundary.reason}; skipping this socket`);
        continue;
      }

      const socketPaths = socketPathSpellings(socketPath, realpath);
      const listeners = bindings.filter(b => socketPaths.has(b.path) && isValidTargetPid(b.pid));

      // Census-first: nothing bound on this pathname ⇒ no server to identify and
      // no orphan to reap. Never boot a server here — on the default socket that
      // would recreate exactly the shared footprint #2107 removed, and on any
      // socket it would be a boot with nothing to reclaim (restore itself
      // replaces a stale/absent socket the normal way on first new-session).
      if (listeners.length === 0) continue;

      let owner = probeOwner(socketName);
      if (owner.kind === 'unknown') {
        logger.warn(`[tmux-reaper] owner probe inconclusive on ${socketName ?? 'default'}; skipping this socket`);
        continue;
      }
      if (owner.kind === 'down') {
        // A listener exists but no reachable owner answers. Before booting a
        // bootstrap server (which forks yet another generation), try the
        // non-forking recovery first: on Linux and macOS, if the socket FILE is
        // gone (ENOENT) while a botmux server still holds the bound pathname,
        // SIGUSR1 makes it recreate the socket (same pid, sessions survive).
        // Covers the multi-orphan shape: recover the strictly newest botmux
        // listener (Linux monotonic ticks; macOS unique attested candidate);
        // older displaced generations are reaped below against the recovered
        // owner.
        if (platform === 'linux' || platform === 'darwin') {
          const rawCensusPids = opts.listeningServerPids
            ?? (opts.socketBindings !== undefined ? () => listeners.map(b => b.pid) : listeningServersOnPath);
          const normalizedCensusPids = (path: string, plat: NodeJS.Platform): number[] | null => {
            const raw = rawCensusPids(path, plat);
            if (raw === null) return null;
            return [...new Set(raw.filter(isValidTargetPid))];
          };
          const startTicks = opts.startTicks ?? ((pid: number) => procStartTicks(pid, platform));
          const liveListeners = normalizedCensusPids(socketPath, platform);
          // Census failure (`null`) must fail closed and skip this socket — never
          // collapse `null` to `[]` and fall into the destructive bootstrap + reap
          // fallback against live servers.
          if (liveListeners === null) {
            logger.warn(`[tmux-reaper] live listener census unreadable on ${socketName ?? 'default'}; skipping this socket (fail-closed)`);
            continue;
          }
          // Fingerprint the CURRENT process on every recovery check. The
          // `procs` snapshot above is taken once before the socket loop; a pid
          // reused by a non-botmux listener after that snapshot would otherwise
          // pair the stale botmux argv with the new process's birth identity and
          // pass every generation check. Tests inject the seam for determinism.
          const isBotmux = opts.isBotmuxListener
            ?? ((pid: number) => procIsBotmuxListener(pid, platform));
          // Darwin cannot order generations by wall-clock birth ids, and a
          // fingerprint read failure is collapsed to false by the boolean
          // reader, so with more than one RAW listener (after PID dedup) the
          // generation-uniqueness proof is unavailable (one candidate may be an
          // unreadable newer generation). Skip the whole socket this pass — no
          // SIGUSR1, no bootstrap, no reap — rather than recover the wrong
          // generation and let the orphan path SIGTERM the newer one. The
          // worker boot gate independently fails closed to its bounded wait.
          if (platform === 'darwin' && liveListeners.length !== 1) {
            logger.warn(`[tmux-reaper] Darwin socket ${socketName ?? 'default'} census reports ${liveListeners.length} listener(s); generation uniqueness cannot be proven (wall-clock birth ids or unreadable fingerprint); skipping this socket this pass`);
            continue;
          }
          const recoverPid = newestBotmuxListener(liveListeners, isBotmux, startTicks, {
            requireUnique: platform === 'darwin',
          });
          if (platform === 'linux' && recoverPid === null && liveListeners.length >= 2) {
            // Multiple botmux listeners on Linux whose start ticks are missing
            // or tied: generation order is unproven, so fail closed rather than
            // falling through to bootstrap + SIGTERM against the newest server.
            const liveBotmuxCount = liveListeners.filter(pid => {
              try { return isBotmux(pid); } catch { return false; }
            }).length;
            if (liveBotmuxCount >= 2) {
              logger.warn(`[tmux-reaper] Linux socket ${socketName ?? 'default'} has ${liveBotmuxCount} botmux listeners with unproven generation order (missing or tied start ticks); skipping this socket (fail-closed)`);
              continue;
            }
          }
          if (recoverPid !== null) {
            const expectedStartTicks = startTicks(recoverPid);
            const recovered = recoverNewestBotmuxSocket(socketPath, platform, recoverPid, {
              listeningServerPids: normalizedCensusPids,
              socketFilePresent: opts.socketFilePresent,
              isBotmuxListener: isBotmux,
              startTicks,
              expectedStartTicks,
              requireStartTicks: platform === 'darwin',
              recreateSocket: opts.recreateSocket,
            });
            if (recovered) {
              // Give the server a beat to re-bind, then see if it now answers.
              try { sleep(200); } catch { /* best-effort settle wait */ }
              const afterRecovery = probeOwner(socketName);
              if (afterRecovery.kind === 'reachable') {
                owner = afterRecovery;
              } else if (afterRecovery.kind === 'unknown') {
                // The SIGUSR1 recovery was sent but the owner is still
                // inconclusive (a busy accept backlog can answer ECONNREFUSED,
                // or the probe can time out). Leaving the stale pre-recovery
                // `down` in `owner` would fall through to the bootstrap below and
                // then reap the very server the recovery just preserved (the
                // stale census still lists it as a displaced listener). The
                // reaper's standing invariant is "uncertain reachability means no
                // kill": skip this socket for this pass. The worker boot gate
                // retries session spawns on its own bounded cycle, and the next
                // daemon startup runs this reaper again.
                logger.warn(`[tmux-reaper] SIGUSR1 recovery on ${socketName ?? 'default'} left the owner probe inconclusive; skipping this socket instead of bootstrapping against a possibly-live recovered server`);
                continue;
              }
              // `down` is tmux's authoritative absence answer; fall through to
              // the bootstrap fallback below (the original recovery-failed path).
            }
          }
        }
        if (owner.kind === 'down') {
          // Recovery unavailable/failed: pin a fresh owner with a bootstrap
          // session (original behaviour, behind the opt-in reaper switch).
          const candidateBootstrap = `${BOOTSTRAP_PREFIX}${process.pid}`;
          if (!bootstrap(socketName, candidateBootstrap)) continue;
          bootstrappedSession = candidateBootstrap;
          const reProbed = probeOwner(socketName);
          if (reProbed.kind !== 'reachable' || !isValidTargetPid(reProbed.pid)) {
            cleanupBootstrapOnce();
            logger.warn(`[tmux-reaper] fresh owner unreachable after bootstrap on ${socketName ?? 'default'}; skipping this socket`);
            continue;
          }
          owner = reProbed;
        }
      }

      if (!isValidTargetPid(owner.pid)) {
        cleanupBootstrapOnce();
        logger.warn(`[tmux-reaper] reachable owner pid=${owner.pid} on ${socketName ?? 'default'} is invalid; skipping this socket`);
        continue;
      }

      const verifyCandidateStillListening = buildLiveSocketBindingVerifier(socketPaths, platform, opts);
      try {
        total += reapSocketOrphans({
          socketName,
          liveOwnerPid: owner.pid,
          socketPaths,
          bindings: listeners,
          procs,
          kill,
          isAlive,
          sleep,
          nowMs,
          waitBudget,
          verifyCandidateBeforeKill,
          verifyCandidateStillListening,
          socketPathForLog: socketPath,
          reProbe: () => {
            const r = probeOwner(socketName);
            return r.kind === 'reachable' ? r.pid : null;
          },
        });
      } finally {
        cleanupBootstrapOnce();
      }
    } catch (err) {
      logger.warn(`[tmux-reaper] per-socket pass failed on ${socketName ?? 'default'}; skipping this socket to protect daemon startup: ${err instanceof Error ? err.message : String(err)}`);
      cleanupBootstrapOnce();
    }
  }
  if (total > 0) {
    logger.warn(`[tmux-reaper] reaped ${total} orphaned tmux server(s) from a previous daemon generation; managed CLI file locks released before session restore.`);
  }
  return total;
}
