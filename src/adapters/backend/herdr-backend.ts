import { execFileSync, execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import * as pty from '../../utils/pty.js';
import xtermHeadless from '@xterm/headless';
import type { BackendType, SessionBackend, SpawnOpts, SessionProbe, HerdrBackendConfig, HerdrBackendPlacement } from './types.js';
import { resolveHerdrIdlePollMaxMs } from './types.js';
import { logger } from '../../utils/logger.js';
import { withFileLockSync } from '../../utils/file-lock.js';
import { sessionChildEnvWithInject, sessionEnvUnsetFlags, trustedSessionEnvUnsetFlags } from '../../core/session-env.js';
import { herdrExecutable } from '../../utils/herdr-executable.js';
import { herdrPaneTerminalDevice, readTerminalDeviceGrid } from '../../utils/herdr-pane-grid.js';
import { maskCredentialShapes } from '../../core/stuck-page-catalog.js';
import {
  clampObserveTailLines,
  OBSERVE_TAIL_MAX_BUFFER_BYTES,
  OBSERVE_TAIL_READ_TIMEOUT_MS,
  sanitizeObserveTerminalTail,
} from '../../services/observe-terminal-tail.js';

const { Terminal } = xtermHeadless;

export type PersistentBackendType = Extract<BackendType, 'tmux' | 'herdr' | 'zellij' | 'zmx' | 'hc'>;

export interface HerdrExternalTarget {
  sessionName: string;
  target: string;
  paneId?: string;
}

interface HerdrBackendOptions {
  createSession?: boolean;
  isReattach?: boolean;
  externalTarget?: HerdrExternalTarget;
  /** Managed agent inside a user's existing herdr session. */
  agentName?: string;
  /** Whether /close should stop the whole herdr session. */
  ownsSession?: boolean;
  /** Whether /close should close just the managed pane in a shared session. */
  ownsAgent?: boolean;
  herdrConfig?: HerdrBackendConfig;
  isCustomHost?: boolean;
  /** Cap of the idle poll backoff (bot `herdrIdlePollMaxMs`); see
   *  resolveHerdrIdlePollMaxMs for the accepted range and default. */
  idlePollMaxMs?: number;
}

// Slow output-streaming poll. We deliberately avoid the original 250ms tick:
// herdr exposes status waits, which we use to fire an immediate read on
// every idle/working/blocked transition. The 500ms timer is a fallback for the
// in-the-middle-of-working case where output streams without a status flip.
const POLL_INTERVAL_MS = 500;
// An unchanged pane backs the poll off by doubling up to the idle cap
// (DEFAULT_HERDR_IDLE_POLL_MAX_MS, or the bot's `herdrIdlePollMaxMs`), so
// idle topics stop costing two Herdr CLI processes (list + 10k-line read) every
// 0.5 s. New output, input sent to the pane, or a status transition returns to
// POLL_INTERVAL_MS at once. Exit stays prompt while backed off: the status
// wait returns as soon as the agent process goes away, which wakes the poll.
const IDLE_POLLS_BEFORE_BACKOFF = 6;
const READ_LINES = 10_000;
// An adopted pane is sized by the user's Herdr client and can change at any
// time. getPaneSize() feeds every snapshot render and web-terminal pin, so
// re-read the pane PTY at most this often rather than once per caller.
const EXTERNAL_GRID_TTL_MS = 2_000;
const MAX_AGENT_PROBE_FAILURES = 3;
// While `agent list` keeps failing (keep-alive), re-confirm liveness through
// `session list` at most once per this window. Without it every
// MAX_AGENT_PROBE_FAILURES-th failed poll (1.5s at POLL_INTERVAL_MS=500) fires
// another `session list` — extra load on the very herdr server that is already
// struggling, multiplied by every worker sharing that host.
const SESSION_PROBE_CONFIRM_MIN_INTERVAL_MS = 5_000;
// Inter-attempt sleep while waiting for `herdr server` to come up.
// Synchronous (execFileSync 'sleep') because spawn() must stay sync.
const SERVER_BOOT_POLL_MS = 100;
const SERVER_BOOT_DEADLINE_MS = 5000;
// A status wait blocks until one of the requested statuses, or succeeds
// immediately when one of them is already current. We cap it so a long-stuck
// agent still re-arms the watcher and we never accumulate an
// indefinitely-orphaned subprocess on process teardown.
const STATUS_WAIT_TIMEOUT_MS = 30_000;
// Bound status-wait stdout accumulation so a misbehaving or noisy child cannot
// grow memory unboundedly; a valid Herdr status JSON payload is < 1 KiB.
const STATUS_WAIT_STDOUT_MAX_BYTES = 64 * 1024;
// Escalate SIGTERM to SIGKILL if a stopped status-wait subprocess ignores
// termination, cleared as soon as the child exits.
const STATUS_WAIT_FORCE_KILL_DELAY_MS = 1_000;
// A fully backed-off poll of an unchanged pane may skip its `agent list` exit
// probe while an `agent wait` status watcher is live: that wait already returns
// as soon as the CLI goes away and runs its own `agent list` check. The skip is
// bounded so a stuck watcher can only delay exit detection, never hide it:
// - the watcher counts as live only within one wait timeout (plus grace) of
//   being armed, since it re-arms itself at least that often;
// - `agent list` still runs at least once per IDLE_AGENT_LIST_MAX_SKIP_MS;
// - a skipped poll that sees the screen change runs `agent list` before
//   emitting, the same check a regular poll makes first.
const STATUS_WATCHER_LIVE_GRACE_MS = 15_000;
const IDLE_AGENT_LIST_MAX_SKIP_MS = 60_000;
// Skip-window bookkeeping uses a monotonic clock: a wall-clock jump must not
// stretch (or shrink) the bounds above.
const monotonicNowMs = (): number => performance.now();
// Bound automatic agent detection after explicitly running the launcher in a
// new pane. Input readiness remains gated by the worker's onAgentStatus hook.
// 60s rather than 30s: on a heavily loaded host a cold CLI start
// plus herdr's own detection can exceed 30s, and the failure is terminal for
// a session started by an inbound message (no daemon-side startup auto-retry).
export const PANE_AGENT_START_TIMEOUT_MS = 60_000;
const PANE_AGENT_DETECTION_POLL_MS = 100;
// A launch that Herdr never recognises is usually a one-off stall (observed
// on a loaded macOS host: the same command re-run seconds later starts in
// ~3s, while sibling sessions start normally). The failure is terminal for a
// turn-carrying session — the daemon only auto-retries turn-less startups —
// so a fresh CLI start (SpawnOpts.retryPaneAgentStart) is retried once in a
// FRESH pane before it is reported. Restarts do not opt in: the restart
// coordinator's 40s deadline would expire first and a late success would
// leave the session fenced (see restart-paths-worker-ready.test.ts).
export const PANE_AGENT_START_ATTEMPTS = 2;
// Rows of the stalled pane logged before it is closed, for diagnosis.
const PANE_AGENT_STALL_SNAPSHOT_LINES = 15;

/** Herdr never recognised the launched CLI within the deadline (the only
 *  launch failure worth a fresh-pane retry; wrong kind / herdr errors are not). */
class PaneAgentNotDetectedError extends Error {
  /** Whether the attempt's pane (or the tab/workspace holding it) was closed. */
  closed = false;
  constructor(message: string, readonly paneId: string, readonly snapshot?: string) {
    super(message);
    this.name = 'PaneAgentNotDetectedError';
  }
}
// A started launcher deletes itself. This fallback only reaps one Herdr never
// ran, and is long enough for a macOS Gatekeeper assessment of the exec to end.
const PANE_AGENT_LAUNCHER_FALLBACK_CLEANUP_MS = 60_000;
// Watch the full useful lifecycle, not just settled statuses. Herdr's status
// waits are level-triggered: when the pane is already in X they succeed
// immediately. After one status wins we therefore exclude it
// from the next cohort until another lifecycle status wins. Watching `working`
// is what re-enables `done`/`blocked`/`idle` for the following turn without
// hot-looping on the settled state between turns.
const WATCHED_STATUSES = ['working', 'done', 'blocked', 'idle'] as const;
export type HerdrAgentStatus = typeof WATCHED_STATUSES[number];
type WatchedStatus = HerdrAgentStatus;

type JsonCommandResult = { ok: true; value: any | undefined } | { ok: false };

/** Result of one `herdr --session <host> agent list` (see HerdrBackend.listAgents). */
export type HerdrAgentListing = { ok: true; agents: readonly any[] } | { ok: false };

const PANE_AGENT_KIND_BY_EXECUTABLE: Readonly<Record<string, string>> = {
  pi: 'pi',
  claude: 'claude',
  codex: 'codex',
  'cursor-agent': 'cursor',
  agy: 'agy',
  omp: 'omp',
  opencode: 'opencode',
  opencode2: 'opencode2',
  copilot: 'copilot',
  kimi: 'kimi',
  'kiro-cli': 'kiro',
  grok: 'grok',
  hermes: 'hermes',
};

export interface HerdrWebTerminalSize {
  cols: number;
  rows: number;
}

export interface HerdrWebTerminalCursor {
  col: number;
  row: number;
}

function tryJsonCommand(args: string[], opts?: { timeout?: number; input?: string; env?: NodeJS.ProcessEnv }): JsonCommandResult {
  try {
    const out = execFileSync(herdrExecutable(), args, {
      encoding: 'utf-8',
      input: opts?.input,
      stdio: opts?.input === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      timeout: opts?.timeout ?? 5000,
      maxBuffer: 16 * 1024 * 1024,
      env: opts?.env,
    }).trim();
    return { ok: true, value: out ? JSON.parse(out) : undefined };
  } catch {
    return { ok: false };
  }
}

function jsonCommand(args: string[], opts?: { timeout?: number; input?: string; env?: NodeJS.ProcessEnv }): any | undefined {
  const result = tryJsonCommand(args, opts);
  return result.ok ? result.value : undefined;
}

/** exec failures (errno codes) that waiting will not fix. */
const HERDR_EXEC_PERMANENT_CODES = new Set(['ENOENT', 'EACCES', 'ENOEXEC', 'ENOTDIR']);

/** Required command variant used by multi-step Herdr protocols.
 *
 * `jsonCommand()` intentionally collapses command failures to undefined for
 * best-effort probes. Spawn is different: swallowing stderr turned Herdr
 * 0.7.5's actionable `unknown option: --cwd` into the generic
 * "failed to start agent" message. Keep command arguments (which may contain
 * credentials in --env values) out of the exception while preserving the
 * upstream error code/message. `allowEmpty` accepts successful commands such
 * as `pane run` that do not emit JSON.
 */
function requiredJsonCommand(
  operation: string,
  args: string[],
  opts?: { timeout?: number; input?: string; env?: NodeJS.ProcessEnv; allowEmpty?: boolean },
): any {
  let raw = '';
  try {
    raw = execFileSync(herdrExecutable(), args, {
      encoding: 'utf-8',
      input: opts?.input,
      stdio: opts?.input === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      timeout: opts?.timeout ?? 5000,
      maxBuffer: 16 * 1024 * 1024,
      env: opts?.env,
    }).trim();
  } catch (err: any) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : err?.stderr?.toString?.().trim();
    const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : err?.stdout?.toString?.().trim();
    const rawDetail = stderr || stdout;
    const detail = rawDetail ? maskCredentialShapes(rawDetail) : '';
    // herdr did not answer (our exec deadline hit, the host could not fork, or
    // it exited without output), as opposed to answering with an error. A
    // missing or unusable executable will not get better by waiting.
    const transient = err?.code
      ? !HERDR_EXEC_PERMANENT_CODES.has(err.code)
      : !rawDetail;
    throw Object.assign(new Error(`${operation} failed${detail ? `: ${detail.slice(0, 1000)}` : ''}`),
      transient ? { herdrTransient: true } : {});
  }
  if (!raw) {
    if (opts?.allowEmpty) return undefined;
    throw Object.assign(new Error(`${operation} failed: empty response`), { herdrTransient: true });
  }
  let value: any;
  try {
    value = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error(`${operation} failed: invalid JSON response`), { herdrTransient: true });
  }
  if (value?.error) {
    const code = typeof value.error.code === 'string' ? value.error.code : 'unknown_error';
    const message = typeof value.error.message === 'string'
      ? maskCredentialShapes(value.error.message)
      : 'unknown error';
    throw new Error(`${operation} failed: ${code}: ${message}`);
  }
  return value;
}

function herdrUsesManagedAgentFacade(): boolean {
  try {
    const out = execFileSync(herdrExecutable(), ['--version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    const match = /(?:^|\s)(\d+)\.(\d+)\.(\d+)(?:\D|$)/.exec(out);
    if (!match) return false;
    const [, majorRaw, minorRaw, patchRaw] = match;
    const major = Number(majorRaw);
    const minor = Number(minorRaw);
    const patch = Number(patchRaw);
    return major > 0 || minor > 7 || (minor === 7 && patch >= 5);
  } catch {
    return false;
  }
}

/** Known agent executable name behind `bin` (or `cliId`), resolving wrappers
 *  like claude-botmux to `claude`. */
function knownAgentExecutableFor(bin: string, cliId?: string): string | undefined {
  const base = basename(bin);
  if (PANE_AGENT_KIND_BY_EXECUTABLE[base]) return base;
  // Support wrappers like claude-botmux, claude_wrapper, codex-v2
  for (const key of Object.keys(PANE_AGENT_KIND_BY_EXECUTABLE)) {
    if (base.startsWith(`${key}-`) || base.startsWith(`${key}_`)) return key;
  }
  if (cliId) {
    if (PANE_AGENT_KIND_BY_EXECUTABLE[cliId]) return cliId;
    for (const key of Object.keys(PANE_AGENT_KIND_BY_EXECUTABLE)) {
      if (cliId.startsWith(`${key}-`) || cliId.startsWith(`${key}_`)) return key;
    }
  }
  return undefined;
}

function paneAgentKindForExecutable(bin: string, cliId?: string): string | undefined {
  const key = knownAgentExecutableFor(bin, cliId);
  return key ? PANE_AGENT_KIND_BY_EXECUTABLE[key] : undefined;
}

function environmentForPaneAgent(bin: string, childEnv: Record<string, string> | undefined): Record<string, string> {
  const env = { ...(childEnv ?? {}) };
  if (!isAbsolute(bin)) return env;
  const binDir = dirname(bin);
  const currentPath = env.PATH ?? process.env.PATH ?? '';
  const pathParts = currentPath.split(delimiter).filter(Boolean);
  env.PATH = [binDir, ...pathParts.filter(part => part !== binDir)].join(delimiter);
  return env;
}

function shellSingleQuote(value: string): string {
  if (value.includes('\0')) throw new Error('Herdr launch argument contains NUL');
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** The command Herdr finally executes for the CLI.
 *
 * Herdr starts the CLI from an INTERACTIVE shell, so both kinds of removal must
 * sit on the FINAL exec — after the pane's rcfile ran:
 *   - ordinary `unsetEnv` (session env overlay removals, and a fresh dsh-tui
 *     spawn's launcher resume markers which the rcfile could otherwise re-add),
 *   - protected host-authorized removals (which may name reserved BOTMUX_*
 *     keys), keeping their existing trusted-only validation.
 */
export function buildHerdrFinalCommand(
  bin: string,
  args: string[],
  opts: { unsetEnv?: readonly string[]; protectedUnsetEnv?: readonly string[] },
): string[] {
  const unsetFlags = [
    ...sessionEnvUnsetFlags(opts.unsetEnv),
    ...trustedSessionEnvUnsetFlags(opts.protectedUnsetEnv),
  ];
  return unsetFlags.length > 0 ? ['/usr/bin/env', ...unsetFlags, bin, ...args] : [bin, ...args];
}

const CANONICAL_EXECUTABLE_RE = /^[A-Za-z0-9._-]+$/;

/** Build a short-lived canonical launcher for Herdr's managed-agent facade.
 *
 * Run this script by absolute path so interactive shell rc files cannot
 * shadow it by prepending real CLI directories to PATH. The mode-0700 script
 * restores the launch PATH and execs the full command, including wrappers and
 * multiline prompts. It removes itself before exec; the backend removes it at
 * once when a launch step fails, and only as a delayed fallback after the
 * agent was detected (see startPaneAgent).
 */
export function createPaneAgentLauncher(
  canonicalExecutable: string,
  bin: string,
  args: string[],
  originalPath: string,
  opts: { unsetEnv?: readonly string[]; protectedUnsetEnv?: readonly string[] },
): { dir: string; path: string } {
  if (
    !CANONICAL_EXECUTABLE_RE.test(canonicalExecutable)
    || canonicalExecutable === '.'
    || canonicalExecutable === '..'
    || canonicalExecutable.includes('..')
  ) {
    throw new Error(`Invalid canonical executable name for Herdr launcher: ${JSON.stringify(canonicalExecutable)}`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'botmux-herdr-launch-'));
  const path = join(dir, canonicalExecutable);
  const command = buildHerdrFinalCommand(bin, args, opts).map(shellSingleQuote).join(' ');
  writeFileSync(path, [
    '#!/bin/sh',
    // Minimise the lifetime of the mode-0700 file containing the exact argv.
    // The backend's cleanup is the fallback if Herdr never executes it.
    '/bin/rm -f -- "$0"',
    '/bin/rmdir -- "${0%/*}" 2>/dev/null || true',
    `PATH=${shellSingleQuote(originalPath)}`,
    'export PATH',
    `exec ${command}`,
    '',
  ].join('\n'), { mode: 0o700 });
  return { dir, path };
}

function envCommandArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
}

/** Neutral environment for the machine-wide shared Herdr server.
 *
 * Every managed agent receives its complete sanitized environment explicitly
 * at workspace/agent creation. The long-lived server must therefore not retain
 * whichever bot happened to create it first (provider tokens, BOTMUX_* routing,
 * etc.), or later bots could inherit cross-bot state for variables they omit.
 */
function sharedServerEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const safeKeys = [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL',
    'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM',
  ];
  return Object.fromEntries(
    safeKeys.flatMap(key => source[key] === undefined ? [] : [[key, source[key]]]),
  );
}

function runHerdr(args: string[], opts?: { timeout?: number; input?: string }): boolean {
  try {
    execFileSync(herdrExecutable(), args, {
      input: opts?.input,
      stdio: opts?.input === undefined ? 'ignore' : ['pipe', 'ignore', 'ignore'],
      timeout: opts?.timeout ?? 5000,
    });
    return true;
  } catch {
    return false;
  }
}

function herdrSessionArgs(sessionName: string, args: string[]): string[] {
  return ['--session', sessionName, ...args];
}

/** Linux MAX_ARG_STRLEN caps one argv element at 131072 bytes (32 pages).
 *  Keep the `pane send-text` argument below it with headroom, since execve
 *  rejects the whole call (E2BIG) once any single element reaches the cap. */
const HERDR_SEND_TEXT_MAX_ARG_BYTES = 131072 - 8192;

const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';
const BRACKETED_PASTE_START_8BIT = '\x9b200~';
const BRACKETED_PASTE_END_8BIT = '\x9b201~';
const BRACKETED_PASTE_MAX_MARKER_LEN = BRACKETED_PASTE_START.length;

/** Strip embedded bracketed-paste boundary sequences (7-bit CSI and 8-bit CSI)
 *  and NUL bytes so untrusted paste text cannot prematurely close paste mode
 *  and inject raw keystrokes or break execve argv.
 *
 *  A single left-to-right pass keeps the unconfirmed suffix in a stack: NULs
 *  are dropped as they arrive, and whenever the tail is a complete marker it is
 *  popped. Removing a marker can join the prefix before it with later bytes into
 *  another marker, so the tail is rechecked after each append; every character is
 *  pushed and popped at most once, keeping this linear even for deeply nested
 *  input (a repeated global-replace-to-fixed-point loop was O(n²) there). */
export function sanitizeBracketedPastePayload(text: string): string {
  const chars: string[] = [];
  for (const ch of text) {
    if (ch === '\0') continue;
    chars.push(ch);
    for (;;) {
      const len = chars.length;
      if (len >= BRACKETED_PASTE_MAX_MARKER_LEN) {
        const tail = chars.slice(len - BRACKETED_PASTE_MAX_MARKER_LEN).join('');
        if (tail === BRACKETED_PASTE_START || tail === BRACKETED_PASTE_END) {
          chars.splice(len - BRACKETED_PASTE_MAX_MARKER_LEN, BRACKETED_PASTE_MAX_MARKER_LEN);
          continue;
        }
      }
      if (len >= BRACKETED_PASTE_START_8BIT.length) {
        const tail = chars.slice(len - BRACKETED_PASTE_START_8BIT.length).join('');
        if (tail === BRACKETED_PASTE_START_8BIT || tail === BRACKETED_PASTE_END_8BIT) {
          chars.splice(len - BRACKETED_PASTE_START_8BIT.length, BRACKETED_PASTE_START_8BIT.length);
          continue;
        }
      }
      break;
    }
  }
  return chars.join('');
}

/** Split a string into pieces whose UTF-8 byte length is <= maxBytes, never
 *  cutting through a multi-byte character. Returns one piece for short/empty
 *  input so callers always issue at least one write. */
export function chunkByUtf8Bytes(text: string, maxBytes: number): string[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 4) {
    throw new RangeError('maxBytes must be an integer >= 4');
  }
  const chunks: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (chunk && chunkBytes + charBytes > maxBytes) {
      chunks.push(chunk);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += char;
    chunkBytes += charBytes;
  }
  chunks.push(chunk);
  return chunks;
}

function extractAgent(raw: any): any | undefined {
  return raw?.result?.agent;
}

function extractAgents(raw: any): any[] {
  const agents = raw?.result?.agents;
  return Array.isArray(agents) ? agents : [];
}

/** A workspace/tab/pane list that placement decisions rest on. Unlike the
 *  best-effort `jsonCommand`, a failed or malformed list throws: read as
 *  "nothing there", it would make us create a workspace or tab in the user's
 *  session. */
function requiredHerdrList(operation: string, args: string[], key: 'workspaces' | 'tabs' | 'panes'): any[] {
  const raw = requiredJsonCommand(operation, args);
  const items = raw?.result?.[key] ?? raw?.[key];
  if (!Array.isArray(items)) throw new Error(`${operation} failed: response has no ${key} list`);
  return items;
}

/** The workspace/tab a configured name points to: exact id or label first,
 *  then the label's first word (so "3" picks "3 其他", not "30 …"), then a
 *  label prefix, then a substring. */
function matchHerdrTarget(rows: any[], target: string, idKey: 'workspace_id' | 'tab_id'): any | undefined {
  const label = (row: any): string => (typeof row?.label === 'string' ? row.label : '');
  return rows.find(row => row?.[idKey] === target || label(row) === target)
    ?? rows.find(row => label(row).split(/\s+/)[0] === target)
    ?? rows.find(row => label(row).startsWith(target))
    ?? rows.find(row => label(row).includes(target));
}

// Whether a matched `agent list` row represents an exited CLI. Verified against
// herdr v0.6.6: a live agent carries `agent_status` ('unknown' | 'working' |
// 'idle' | 'blocked' | 'done'); once the underlying process exits, herdr drops
// the row entirely (so absence — handled by the caller — is the primary exit
// signal). We still defensively treat an explicit terminal marker as exited so
// a future herdr that keeps a tombstone row (e.g. agent_status:'exited' or a
// running:false / status fields) doesn't hang the session.
function agentRowExited(agent: any): boolean {
  return agent?.agent_status === 'exited'
    || agent?.status === 'exited'
    || agent?.running === false;
}

let agentWaitSupported: boolean | undefined;

/** Whether this Herdr has `agent wait --until` (probed once per process). */
function supportsAgentWait(): boolean {
  if (agentWaitSupported === undefined) {
    try {
      const help = execFileSync(herdrExecutable(), ['agent', 'wait', '--help'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      });
      agentWaitSupported = typeof help === 'string' && help.includes('--until');
    } catch {
      agentWaitSupported = false;
    }
  }
  return agentWaitSupported;
}

export function __testOnly_resetHerdrAgentWaitProbe(): void {
  agentWaitSupported = undefined;
}

/** The status an `agent wait --until …` call matched, from its JSON stdout. */
function agentWaitStatus(stdout: string, watched: readonly WatchedStatus[]): WatchedStatus | undefined {
  try {
    const status = JSON.parse(stdout.trim())?.result?.agent?.agent_status;
    return watched.find(candidate => candidate === status);
  } catch {
    return undefined;
  }
}

function extractReadText(raw: any): string {
  return typeof raw?.result?.read?.text === 'string' ? raw.result.read.text : '';
}

/** Read terminal text across Herdr CLI output contracts.
 *
 * Herdr 0.6.x wrapped `agent read` in JSON (`result.read.text`), while 0.7.5
 * writes the terminal snapshot directly to stdout even though most other
 * commands remain JSON. Parsing every read via jsonCommand() therefore turned
 * a successful 0.7.5 read into an empty screen. Preserve raw ANSI bytes, but
 * still unwrap the legacy JSON response for older installations.
 */
function readHerdrTextCommand(args: string[]): string {
  try {
    const raw = execFileSync(herdrExecutable(), args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return unwrapHerdrReadText(raw);
  } catch {
    return '';
  }
}

/** Shared Herdr read-output contract: unwrap the legacy 0.6.x JSON envelope
 *  (`result.read.text`); treat anything else as the raw terminal bytes. */
function unwrapHerdrReadText(raw: string): string {
  const candidate = raw.trim();
  if (candidate.startsWith('{')) {
    try {
      const text = extractReadText(JSON.parse(candidate));
      if (text || candidate.includes('"read"')) return text;
    } catch { /* Herdr 0.7.5 raw terminal text may itself begin with `{`. */ }
  }
  return raw;
}

/** Async, bounded twin of readHerdrTextCommand for diagnostic reads: one
 *  execFile under a hard timeout + maxBuffer, SIGKILL on overrun, so a hung
 *  herdr client can never block the Worker event loop. Resolves to '' on any
 *  failure — never rejects. */
function readHerdrTextCommandAsync(
  args: string[],
  timeoutMs: number,
  maxBufferBytes: number,
): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(
        herdrExecutable(),
        args,
        {
          encoding: 'utf8',
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer: maxBufferBytes,
        },
        (error: Error | null, stdout: string) => {
          if (error) {
            resolve('');
            return;
          }
          resolve(unwrapHerdrReadText(String(stdout ?? '')));
        },
      );
    } catch {
      resolve('');
    }
  });
}

function longestSuffixPrefix(previous: string, next: string): number {
  const max = Math.min(previous.length, next.length);
  for (let len = max; len > 0; len--) {
    if (previous.endsWith(next.slice(0, len))) return len;
  }
  return 0;
}

/**
 * The CLI session id a Herdr cold resume must clear stale panes for.
 *
 * Undefined when this is not a resume, and for a `--fork-session` child: a fork
 * only reads the source transcript and writes forward into a fresh CLI-minted
 * id, so the pane still running the source session must stay alive.
 */
export function resolveHerdrResumeCliSessionId(
  effectiveResume: boolean,
  forkSession: boolean | undefined,
  effectiveCliSessionId: string | undefined,
): string | undefined {
  return effectiveResume && forkSession !== true ? effectiveCliSessionId : undefined;
}

/** Serialize cleanup + launch for one native conversation on one Herdr host.
 * The lock lives outside any worker's session data dir so overlapping workers
 * cannot both observe an empty pane set and start a second writer. */
export function herdrResumeLockTarget(sessionName: string, cliSessionId: string): string {
  const key = createHash('sha256')
    .update(process.env.HOME ?? '')
    .update('\0').update(sessionName)
    .update('\0').update(cliSessionId)
    .digest('hex');
  return join(tmpdir(), `botmux-herdr-resume-${key}`);
}

export class HerdrBackend implements SessionBackend {
  private serverProcess: ChildProcess | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollDelayMs = POLL_INTERVAL_MS;
  private unchangedPolls = 0;
  private readonly idlePollMaxMs: number;
  private statusWaitProcesses: ChildProcess[] = [];
  private statusWatcherRetryTimer: NodeJS.Timeout | null = null;
  private readonly dataCbs: Array<(d: string) => void> = [];
  private readonly snapshotCbs: Array<(snapshot: string) => void> = [];
  private readonly paneGridCbs: Array<(grid: HerdrWebTerminalSize) => void> = [];
  private readonly webCursorCbs: Array<(cursor: HerdrWebTerminalCursor) => void> = [];
  private readonly exitCbs: Array<(code: number | null, signal: string | null) => void> = [];
  private readonly agentStatusCbs: Array<(status: HerdrAgentStatus) => void> = [];
  private readonly agentName: string;
  private paneId: string | undefined;
  private lastText = '';
  private exited = false;
  private started = false;
  private actuallyReattached = false;
  private cols = 200;
  private rows = 50;
  /** Last grid read from an adopted pane's PTY (see getPaneSize). */
  private externalGrid: HerdrWebTerminalSize | null = null;
  private externalGridReadAtMs: number | null = null;
  private externalTtyDevice: string | null = null;
  /** Grid seen by the previous poll, to re-emit a frame when only it changed. */
  private polledExternalGrid: HerdrWebTerminalSize | null = null;
  private agentProbeFailures = 0;
  /** Monotonic time of the last successful `agent list` (any caller); null = never. */
  private agentListOkAtMs: number | null = null;
  /** Monotonic time the current status watcher cohort was armed. */
  private statusWatcherArmedAtMs = 0;
  /** Earliest wall-clock time a keep-alive `session list` confirmation may run
   *  again (backoff for sustained `agent list` failures; see
   *  SESSION_PROBE_CONFIRM_MIN_INTERVAL_MS). 0 = probe immediately. */
  private sessionProbeAllowedAfterMs = 0;
  private webAttach: pty.IPty | null = null;
  private webAttachDisposables: pty.IDisposable[] = [];
  private webCursorTerminal: InstanceType<typeof Terminal> | null = null;
  private webCursor: HerdrWebTerminalCursor | null = null;
  private webCursorTimer: NodeJS.Timeout | null = null;
  private webOwner: object | null = null;
  private webSize: HerdrWebTerminalSize | null = null;
  private readonly webViewers = new Map<object, HerdrWebTerminalSize | null>();

  private childEnv: Record<string, string> | undefined;

  private createdWorkspaceId?: string;
  private createdTabId?: string;

  claudeJsonlPath?: string;
  cliPid?: number;
  private cliExecutable?: string;
  /** Real agent executable a wrapper cliBin execs into (e.g. claude for claude-botmux). */
  private cliAgentExecutable?: string;
  private lastKnownStablePanePid: number | null = null;
  cliCwd?: string;

  /** Default managed agent name for a Botmux-launched CLI (the single source of
   *  truth shared by the constructor default and the selector's agent-precise
   *  reattach probe). */
  static defaultAgentName(): string {
    return 'botmux';
  }

  constructor(
    readonly sessionName: string,
    private readonly opts: HerdrBackendOptions = {},
  ) {
    this.agentName = opts.agentName ?? HerdrBackend.defaultAgentName();
    this.idlePollMaxMs = resolveHerdrIdlePollMaxMs(opts.idlePollMaxMs);
    if (opts.externalTarget?.paneId) this.paneId = opts.externalTarget.paneId;
  }

  static isAvailable(): boolean {
    try {
      execFileSync(herdrExecutable(), ['--version'], { stdio: 'ignore', timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  }

  static sessionName(sessionId: string): string {
    return `bmx-${sessionId.slice(0, 8)}`;
  }

  /** Machine-wide host for every agent actively launched by Botmux. */
  static managedSessionName(): string {
    return 'botmux';
  }

  static hasSession(name: string): boolean {
    return HerdrBackend.probeSession(name) === 'exists';
  }

  /**
   * Tri-state existence probe. A failed/timed-out `session list` (tryJsonCommand
   * → {ok:false}) yields 'unknown' rather than collapsing into 'missing', so a
   * transient herdr-server hiccup on restore can't be mistaken for a gone
   * session. A present-but-not-running row is a genuine zombie → 'missing'.
   */
  static probeSession(name: string): SessionProbe {
    const result = tryJsonCommand(['session', 'list', '--json']);
    if (!result.ok) return 'unknown';
    return extractSessions(result.value).some((s: any) => s?.name === name && s?.running === true)
      ? 'exists'
      : 'missing';
  }

  static killSession(name: string): void {
    // stop AND delete. `session stop` alone leaves the session dir + agent
    // metadata on disk (verified on herdr v0.6.6: the session lingers with
    // running:false). When the server is later rebooted for the same name —
    // e.g. the resume:true respawn after a /restart — herdr AUTO-RESTORES the
    // old `botmux` agent row pointing at a DEAD pane. spawn()'s reuse branch
    // would then treat that zombie as a live agent, skip `agent start`, and the
    // new CLI would never run (the pane shows only a shell prompt). Deleting
    // the session clears that metadata so the next spawn starts clean.
    runHerdr(['session', 'stop', name, '--json'], { timeout: 5000 });
    runHerdr(['session', 'delete', name, '--json'], { timeout: 5000 });
  }

  static listBotmuxSessions(): string[] {
    const raw = jsonCommand(['session', 'list', '--json']);
    return extractSessions(raw)
      .map((s: any) => typeof s?.name === 'string' ? s.name : '')
      .filter((name: string) => name.startsWith('bmx-'));
  }

  static hasAgent(sessionName: string, agentName: string): boolean {
    return HerdrBackend.probeAgent(sessionName, agentName) === 'exists';
  }

  /** Tri-state probe for a Botmux-managed agent inside a shared session. */
  static probeAgent(sessionName: string, agentName: string): SessionProbe {
    return HerdrBackend.probeAgentInListing(sessionName, agentName, HerdrBackend.listAgents(sessionName));
  }

  /** probeAgent's verdict given an `agent list` result for `sessionName`. */
  static probeAgentInListing(sessionName: string, agentName: string, listing: HerdrAgentListing): SessionProbe {
    if (!listing.ok) {
      // `agent list` can fail because this specific host session disappeared,
      // not only because the Herdr server is unavailable. Preserve the same
      // missing-vs-unknown distinction as whole-session lifecycle probes.
      return HerdrBackend.probeSession(sessionName) === 'missing' ? 'missing' : 'unknown';
    }
    const agent = listing.agents.find((row: any) => row?.name === agentName);
    return agent && !agentRowExited(agent) ? 'exists' : 'missing';
  }

  /**
   * One `agent list` snapshot of a host session. A failed command stays
   * `{ ok: false }` so probeAgentInListing keeps probeAgent's missing-vs-unknown
   * fallback instead of reading the failure as an empty host.
   */
  static listAgents(sessionName: string): HerdrAgentListing {
    const result = tryJsonCommand(
      herdrSessionArgs(sessionName, ['agent', 'list']),
      { timeout: 5000 },
    );
    return result.ok ? { ok: true, agents: extractAgents(result.value) } : { ok: false };
  }

  /**
   * Close selected managed panes after one agent-list snapshot.
   *
   * Startup cleanup can discover many historical rows for the same shared
   * Herdr host. Listing the host once keeps that sweep proportional to live
   * hosts + live matching panes instead of issuing one probe/list command per
   * persisted row.
   */
  static killAgents(sessionName: string, agentNames: Iterable<string>): void {
    const names = new Set(agentNames);
    if (names.size === 0) return;
    const raw = jsonCommand(
      herdrSessionArgs(sessionName, ['agent', 'list']),
      { timeout: 5000 },
    );
    const paneIds = new Set(
      extractAgents(raw)
        .filter((row: any) =>
          typeof row?.name === 'string'
          && names.has(row.name)
          && !agentRowExited(row),
        )
        .map((row: any) => row?.pane_id)
        .filter((paneId: unknown): paneId is string => typeof paneId === 'string' && paneId.length > 0),
    );
    for (const paneId of paneIds) {
      runHerdr(herdrSessionArgs(sessionName, ['pane', 'close', paneId]), { timeout: 5000 });
    }
  }

  /**
   * Close settled panes that already run `cliSessionId`. With
   * `resume_agents_on_restore`, herdr re-launches every Claude pane as
   * `claude --resume <id>` under a new name Botmux does not track; a cold
   * resume would then add a second writer to the same transcript. Any
   * unresolved activity or Herdr failure aborts the launch instead: cleanup
   * is a safety precondition, not a best-effort sweep.
   */
  static closePanesRunningCliSession(sessionName: string, cliSessionId: string): string[] {
    const listMatches = () => requiredHerdrList(
      `herdr pane list before resuming CLI session ${cliSessionId}`,
      herdrSessionArgs(sessionName, ['pane', 'list']),
      'panes',
    ).filter((pane: any) => {
      const value = pane?.agent_session?.value;
      return typeof value === 'string' && typeof pane?.pane_id === 'string'
        && (value === cliSessionId || value.endsWith(`_${cliSessionId}.jsonl`));
    });
    const requireSettled = (pane: any) => {
      if (pane.agent_status !== 'idle' && pane.agent_status !== 'done') {
        throw new Error(
          `herdr pane ${pane.pane_id} already runs CLI session ${cliSessionId} but is ${pane.agent_status ?? 'unknown'}; `
          + 'refusing to start a second writer',
        );
      }
    };
    const matches = listMatches();
    // Do not partially clean a cohort that is already known to be unresumable.
    for (const pane of matches) requireSettled(pane);
    const closed: string[] = [];
    for (const pane of matches) {
      // Human input can change a pane while another one is being closed. Herdr
      // 0.9.5 has no compare-and-close operation, so re-read immediately before
      // each close; this narrows the race rather than claiming atomicity.
      const current = listMatches().find((candidate: any) => candidate.pane_id === pane.pane_id);
      if (!current) continue; // Already gone, or no longer bound to this CLI session.
      requireSettled(current);
      logger.warn(`[herdr-backend] closing pane ${pane.pane_id}: it already runs CLI session ${cliSessionId} (restored by herdr)`);
      if (!runHerdr(herdrSessionArgs(sessionName, ['pane', 'close', pane.pane_id]), { timeout: 5000 })) {
        throw new Error(
          `herdr pane close ${pane.pane_id} failed while resuming CLI session ${cliSessionId}; `
          + 'refusing to start a second writer',
        );
      }
      closed.push(pane.pane_id);
    }
    return closed;
  }

  /** Close only the managed pane, never the surrounding user-owned session. */
  static killAgent(sessionName: string, agentName: string): void {
    HerdrBackend.killAgents(sessionName, [agentName]);
  }

  get isReattach(): boolean {
    return this.actuallyReattached;
  }

  /** True only when spawn() launched the CLI process itself. Re-attaching to a
   *  surviving agent or adopting an external pane observes a CLI that was
   *  already running, so Herdr's status for it is not a boot-time guess. */
  get launchedNewCli(): boolean {
    return this.started && !this.actuallyReattached && !this.opts.externalTarget;
  }

  spawn(bin: string, args: string[], opts: SpawnOpts): void {
    // Unconditional, ahead of every launch path including the resume-lock
    // failure below: a spawn that never started must not leave the previous
    // generation's stable-pane identity frozen in getStablePanePid().
    this.lastKnownStablePanePid = null;
    const resumeCliSessionId = !this.opts.isReattach && !this.opts.externalTarget
      ? opts.resumeCliSessionId
      : undefined;
    if (!resumeCliSessionId) {
      this.spawnWithResumeExclusion(bin, args, opts);
      return;
    }
    // Cover the whole launch, not just cleanup: a second worker must not see
    // an empty pane set after our close and before our agent start completes.
    withFileLockSync(
      herdrResumeLockTarget(this.sessionName, resumeCliSessionId),
      () => this.spawnWithResumeExclusion(bin, args, opts),
      { maxWaitMs: 0 },
    );
  }

  private spawnWithResumeExclusion(bin: string, args: string[], opts: SpawnOpts): void {
    this.cols = opts.cols;
    this.rows = opts.rows;
    this.cliCwd = opts.cwd;
    this.cliExecutable = basename(opts.cliBin ?? bin);
    this.cliAgentExecutable = knownAgentExecutableFor(opts.cliBin ?? bin, opts.cliId);
    // worker.ts builds opts.env via redactChildEnv() (drops bare LARK_APP_*)
    // and injects BOTMUX_SESSION_ID/CHAT_ID/LARK_APP_ID/ROOT_MESSAGE_ID. We
    // must thread this env into the herdr daemon spawn AND the agent-start
    // call so the CLI inside herdr sees the same env the PTY/tmux backends
    // would have given it. Otherwise:
    //   - botmux send/ask in the CLI see no BOTMUX_* and exit 2
    //   - the worker's bare LARK_APP_SECRET (still in process.env) leaks
    //     into the CLI process via plain process.env inheritance
    // Skip on externalTarget: that's the user's own pre-existing herdr
    // session; we can't (and shouldn't) re-env an already-running CLI.
    //
    // Per-bot env (opts.injectEnv, e.g. provider credentials) is merged into
    // the environment passed explicitly when this agent/workspace is created.
    // The machine-wide server itself gets only sharedServerEnv(), so the first
    // bot to create `botmux` cannot leak its routing or credentials to siblings.
    // Appended last so injected values win over same-named keys in opts.env.
    this.childEnv = this.opts.externalTarget
      ? undefined
      : sessionChildEnvWithInject(opts);
    const protectedUnsetFlags = trustedSessionEnvUnsetFlags(opts.protectedUnsetEnv);
    for (let index = 1; index < protectedUnsetFlags.length; index += 2) {
      delete this.childEnv?.[protectedUnsetFlags[index]!];
    }
    this.ensureServer();

    const external = this.opts.externalTarget;
    if (external) {
      this.actuallyReattached = false;
      this.paneId = external.paneId ?? external.target;
    } else {
      // Reuse an existing `botmux` agent ONLY when we're genuinely re-attaching
      // to a still-alive session (daemon restart while the herdr server kept
      // running). On a fresh start — including the resume:true respawn after a
      // /restart — we must always launch the new CLI. Reusing here is
      // what made /restart silently no-op: herdr can resurrect a dead `botmux`
      // row from persisted metadata, and reuse would skip `agent start` so the
      // new command never ran. killSession() now deletes that metadata, but we
      // also gate reuse on isReattach so a stale row can never be adopted.
      if (!this.opts.isReattach && opts.resumeCliSessionId) {
        HerdrBackend.closePanesRunningCliSession(this.sessionName, opts.resumeCliSessionId);
      }
      const existing = this.opts.isReattach ? this.getAgent() : undefined;
      if (existing) {
        this.actuallyReattached = true;
        this.paneId = existing.pane_id;
      } else if (this.opts.isReattach) {
        // FREEZE the reattach decision (mirrors ZmxBackend: "never turn a stale
        // reattach into a new CLI after the backing session disappeared"). The
        // worker predicted reattach from an earlier probe and therefore SKIPPED
        // the cold-path setup that only runs on !willReattachPersistent — the
        // PENDING generation proof AND the credential-only Seatbelt/bwrap wrapper.
        // If the `botmux` agent vanished between that probe and here, silently
        // launching a fresh CLI would launch it WITHOUT the credential
        // boundary (unsafe on an enrolled host) and leave the old committed marker
        // in place to later reattach it as "isolated". Post-spawn teardown can't
        // undo an already-executed unwrapped CLI, so we must refuse HERE: throw so
        // the worker's next launch takes the cold path (write PENDING + assemble
        // the wrapper BEFORE creating the agent).
        throw new Error(
          `herdr agent ${this.agentName} in ${this.sessionName} disappeared before reattach; `
          + `refusing to silently start a fresh (unwrapped) generation`,
        );
      } else if (herdrUsesManagedAgentFacade()) {
        opts.validateFreshLaunch?.({ bin, args });
        this.paneId = this.startPaneAgent(bin, args, opts);
      } else {
        opts.validateFreshLaunch?.({ bin, args });
        const envArgs = this.opts.ownsSession === false
          ? envCommandArgs(this.childEnv ?? {})
          : [];
        // Ordinary + protected removals both have to survive the pane's shell
        // rcfile, so they belong on the FINAL command (see
        // buildHerdrFinalCommand) — not merely on the env this call forwards.
        const finalCommand = buildHerdrFinalCommand(bin, args, {
          unsetEnv: opts.unsetEnv,
          protectedUnsetEnv: opts.protectedUnsetEnv,
        });
        const started = requiredJsonCommand(
          `herdr agent start ${this.agentName} in ${this.sessionName}`,
          herdrSessionArgs(this.sessionName, [
          'agent', 'start', this.agentName,
          '--cwd', opts.cwd,
          ...envArgs,
          '--', ...finalCommand,
          ]),
          { timeout: 10_000, env: this.childEnv },
        );
        const agent = extractAgent(started);
        if (!agent) throw new Error(`failed to start herdr agent ${this.agentName} in ${this.sessionName}`);
        this.paneId = agent.pane_id;
      }
    }

    this.started = true;
    // Baseline for grid-change detection: the grid getPaneSize() advertises
    // right now, spawn-time fallback included (see externalGridChanged()).
    if (this.opts.externalTarget) this.polledExternalGrid = this.getPaneSize();
    // Baseline policy mirrors the tmux/PTY backends:
    //   - Fresh spawn: lastText='' so the first poll emits everything from
    //     t=0 (matches the PTY contract — listeners see all output even if
    //     the agent echoed before the first read).
    //   - Re-attach / external adopt: snapshot the current screen so we only
    //     stream new deltas. Worker.ts explicitly seeds the initial screen
    //     via captureCurrentScreen() in those paths.
    this.lastText = (this.actuallyReattached || this.opts.externalTarget) ? this.readRecentAnsi() : '';
    this.startPolling();
    this.startStatusWatcher();
  }

  private sendTextChunks(
    data: string,
    opts?: { closeBracketedPasteOnPartialFailure?: boolean },
  ): boolean {
    this.wakePolling();
    if (this.exited) return false;
    const target = this.paneId ?? this.agentName;
    // Linux caps a SINGLE argv element at MAX_ARG_STRLEN (32 pages = 131072
    // bytes), independent of ARG_MAX. A longer `pane send-text` payload dies
    // with E2BIG before exec — the whole message is lost, and runHerdr reports
    // false. Split oversized payloads into argv-safe pieces on UTF-8 boundaries
    // and write them in order: the pane receives the identical byte sequence.
    const chunks = chunkByUtf8Bytes(data, HERDR_SEND_TEXT_MAX_ARG_BYTES);
    for (let i = 0; i < chunks.length; i++) {
      const ok = runHerdr(
        herdrSessionArgs(this.sessionName, ['pane', 'send-text', target, chunks[i]!]),
        { timeout: 5000 },
      );
      if (!ok) {
        // If chunk 0 succeeded in bracketed-paste mode, the terminal already
        // received ESC[200~ and is waiting for ESC[201~. Best-effort close it
        // so the pane does not remain stuck in paste mode.
        if (opts?.closeBracketedPasteOnPartialFailure && i > 0) {
          runHerdr(
            herdrSessionArgs(this.sessionName, ['pane', 'send-text', target, BRACKETED_PASTE_END]),
            { timeout: 5000 },
          );
        }
        return false;
      }
    }
    return true;
  }

  write(data: string): boolean {
    // Strip NUL bytes so execFileSync never throws ERR_INVALID_ARG_VALUE when
    // passing the payload via argv to `herdr pane send-text`.
    const safeData = data.includes('\0') ? data.replaceAll('\0', '') : data;
    if (data.length > 0 && safeData.length === 0) {
      this.wakePolling();
      return !this.exited;
    }
    return this.sendTextChunks(safeData);
  }

  sendText(text: string): boolean {
    this.wakePolling();
    return this.write(text);
  }

  sendSpecialKeys(...keys: string[]): boolean {
    this.wakePolling();
    if (this.exited) return false;
    const target = this.paneId ?? this.agentName;
    return runHerdr(
      herdrSessionArgs(this.sessionName, ['pane', 'send-keys', target, ...keys]),
      { timeout: 5000 },
    );
  }

  /** One frame avoids per-line Enter/paste-burst ambiguity in Claude's composer.
   * Send the paste boundaries through the raw terminal transport. */
  sendBracketedPaste(text: string): boolean {
    const sanitized = sanitizeBracketedPastePayload(text);
    return this.sendTextChunks(
      `${BRACKETED_PASTE_START}${sanitized}${BRACKETED_PASTE_END}`,
      { closeBracketedPasteOnPartialFailure: true },
    );
  }

  pasteText(text: string): boolean {
    return this.write(text);
  }

  resize(cols: number, rows: number): void {
    // An adopted pane belongs to the user's Herdr client: a browser grid can
    // neither resize it nor stand in for its size (see getPaneSize()).
    if (this.opts.externalTarget) return;
    this.cols = cols;
    this.rows = rows;
  }

  acquireWebTerminal(viewer: object): HerdrWebTerminalSize | null {
    if (this.opts.externalTarget || this.exited) return null;
    if (!this.webViewers.has(viewer)) this.webViewers.set(viewer, null);
    return this.webOwner && this.webOwner !== viewer ? this.webSize : null;
  }

  resizeWebTerminal(viewer: object, cols: number, rows: number): HerdrWebTerminalSize | null {
    if (this.opts.externalTarget || this.exited || !this.webViewers.has(viewer)) return null;
    const size = { cols, rows };
    this.webViewers.set(viewer, size);
    if (this.webOwner && this.webOwner !== viewer) return null;

    if (this.webAttach) {
      this.webCursorTerminal?.resize(cols, rows);
      this.webAttach.resize(cols, rows);
    } else if (!this.startWebAttach(size)) {
      return null;
    }
    if (!this.webOwner) this.webOwner = viewer;
    this.cols = cols;
    this.rows = rows;
    this.webSize = size;
    return size;
  }

  releaseWebTerminal(viewer: object): object | null {
    if (this.opts.externalTarget || !this.webViewers.has(viewer)) return null;
    const wasOwner = this.webOwner === viewer;
    this.webViewers.delete(viewer);
    if (!wasOwner) return null;

    if (this.webViewers.size === 0) {
      this.resetWebTerminal();
      return null;
    }
    const promoted = this.webViewers.keys().next().value as object;
    this.webOwner = promoted;
    return promoted;
  }

  isWebTerminalOwner(viewer: object): boolean {
    return this.webOwner === viewer;
  }

  onData(cb: (data: string) => void): void {
    this.dataCbs.push(cb);
  }

  /** Full interpreted terminal frame for snapshot-aware web history merging. */
  onSnapshot(cb: (snapshot: string) => void): void {
    this.snapshotCbs.push(cb);
  }

  /** An adopted pane's grid changed (the user resized it in Herdr). Fired from
   *  the poll before the frame is re-emitted, so geometry-dependent captures can
   *  be invalidated even when the pane text itself is unchanged. */
  onPaneGridChange(cb: (grid: HerdrWebTerminalSize) => void): void {
    this.paneGridCbs.push(cb);
  }

  /** Cursor coordinates from the real managed attach stream (0-based). */
  onWebTerminalCursor(cb: (cursor: HerdrWebTerminalCursor) => void): void {
    this.webCursorCbs.push(cb);
  }

  getWebTerminalCursor(): HerdrWebTerminalCursor | null {
    return this.webCursor;
  }

  onExit(cb: (code: number | null, signal: string | null) => void): void {
    this.exitCbs.push(cb);
  }

  /** Authoritative Herdr lifecycle signal for input gating.
   *
   * Screen deltas are insufficient for TUIs such as Pi whose empty prompt can
   * render identically before and after becoming interactive. Herdr already
   * classifies that state, so expose it to the worker rather than guessing from
   * terminal text. Registration also reports the current settled state to avoid
   * missing a fast `idle` transition that happened during spawn().
   */
  onAgentStatus(cb: (status: HerdrAgentStatus) => void): void {
    this.agentStatusCbs.push(cb);
    const current = this.getAgent()?.agent_status;
    if (!WATCHED_STATUSES.includes(current)) return;
    queueMicrotask(() => {
      if (this.exited || !this.agentStatusCbs.includes(cb)) return;
      try { cb(current); } catch { /* listener crash shouldn't kill backend */ }
    });
  }

  kill(): void {
    if (this.exited) return;
    this.exited = true;
    this.resetWebTerminal();
    this.stopPolling();
    this.stopStatusWatcher();
    this.serverProcess = null;
  }

  destroySession(): void {
    this.kill();
    const isCustomSession = Boolean(
      this.opts.isCustomHost
      || (this.opts.herdrConfig?.sessionName && this.opts.herdrConfig.sessionName !== HerdrBackend.managedSessionName()),
    );
    // Adopted targets and custom user sessions are never killed at session-level.
    // A managed agent placed in a user's session owns its pane but never the surrounding session.
    if (!isCustomSession && (this.opts.ownsSession ?? !this.opts.externalTarget)) {
      HerdrBackend.killSession(this.sessionName);
    } else if (this.opts.ownsAgent ?? isCustomSession) {
      if (this.paneId) {
        runHerdr(herdrSessionArgs(this.sessionName, ['pane', 'close', this.paneId]), { timeout: 5000 });
      } else {
        HerdrBackend.killAgent(this.sessionName, this.agentName);
      }
    }
  }

  getChildPid(): number | null {
    if (this.cliPid) return this.cliPid;
    const pid = this.readForegroundLaunchPid();
    if (pid !== null) this.cliPid = pid;
    return this.cliPid ?? null;
  }

  getStablePanePid(): number | null {
    // Re-read the same foreground launch identity that supplied the worker's
    // original panePid, but never consult the cliPid later refined by wrapper
    // discovery. Once a baseline exists, a transport failure is unknown rather
    // than evidence of replacement: freeze the last answered identity just like
    // ZMX. An answered probe still replaces or clears that identity, and the
    // backend's authoritative exited state always wins over the frozen value.
    if (this.exited) return null;
    const probe = this.probeForegroundLaunchPid();
    if (!probe.ok) return this.lastKnownStablePanePid;
    this.lastKnownStablePanePid = probe.pid;
    return probe.pid;
  }

  private readForegroundLaunchPid(): number | null {
    const probe = this.probeForegroundLaunchPid();
    // getChildPid() runs before the worker captures its stable-pane baseline.
    // Seed the same last-known identity here so a failure during that baseline
    // capture (or the first retry tick) can freeze the PID already observed by
    // the production call order instead of stopping with an empty cache.
    if (probe.ok) this.lastKnownStablePanePid = probe.pid;
    return probe.ok ? probe.pid : null;
  }

  private probeForegroundLaunchPid(): { ok: true; pid: number | null } | { ok: false } {
    if (!this.paneId || !this.cliExecutable || this.exited) return { ok: true, pid: null };
    // HERDR owns the process, so it is not a child of the worker. Resolve
    // the exact pane's foreground CLI for the worker's procStart-bound marker.
    // Retry on later calls when process detection has not caught up yet.
    const result = tryJsonCommand(herdrSessionArgs(this.sessionName, [
      'pane', 'process-info', '--pane', this.paneId,
    ]));
    if (!result.ok) return { ok: false };
    const info = result.value?.result?.process_info;
    const procs: any[] = info?.foreground_processes ?? [];
    const named = (name: string | undefined) => procs.filter((p: any) => {
      const executable = Array.isArray(p.argv) ? p.argv[0] : p.argv0;
      return !!name && typeof executable === 'string' && basename(executable) === name;
    });
    const unique = (list: any[]): number | null => {
      const ok = list.filter((p: any) => Number.isSafeInteger(p.pid) && p.pid > 1 && p.pid !== info.shell_pid);
      return ok.length === 1 ? ok[0].pid : null;
    };
    // Match the configured executable first, so every pane that resolved
    // before still resolves to the same PID. Only when no foreground process
    // carries that name, fall back to the agent name: a wrapper such as
    // claude-botmux execs the real CLI, which then carries the agent name.
    const direct = named(this.cliExecutable);
    if (direct.length > 0 || this.cliAgentExecutable === this.cliExecutable) {
      return { ok: true, pid: unique(direct) };
    }
    return { ok: true, pid: unique(named(this.cliAgentExecutable)) };
  }

  getAttachInfo() {
    return null;
  }

  captureCurrentScreen(): string {
    return this.readRecentAnsi();
  }

  captureViewport(): string {
    return this.readVisibleAnsi();
  }

  getPaneSize(): { cols: number; rows: number } | null {
    if (this.opts.externalTarget || this.opts.herdrConfig?.placement === 'split') {
      return this.readExternalGrid() ?? { cols: this.cols, rows: this.rows };
    }
    return { cols: this.cols, rows: this.rows };
  }

  /**
   * Real grid of an adopted pane. Snapshot lines carry the pane's width, so a
   * web terminal pinned or a screenshot canvas sized to anything else wraps
   * every full-width TUI row. Discovery's size is only a guess for Herdr, and
   * the user may resize the pane later, so read its PTY window size (cached).
   * A failed probe keeps the last known grid.
   */
  private readExternalGrid(): HerdrWebTerminalSize | null {
    const now = Date.now();
    if (
      this.exited
      || (this.externalGridReadAtMs !== null && now - this.externalGridReadAtMs < EXTERNAL_GRID_TTL_MS)
    ) {
      return this.externalGrid;
    }
    this.externalGridReadAtMs = now;
    let grid = this.externalTtyDevice ? readTerminalDeviceGrid(this.externalTtyDevice) : null;
    if (!grid && this.paneId) {
      // The pane holds its PTY open for its whole life, so the device is
      // resolved once and only re-resolved after a failed read.
      this.externalTtyDevice = herdrPaneTerminalDevice(jsonCommand(
        herdrSessionArgs(this.sessionName, ['pane', 'process-info', '--pane', this.paneId]),
        { timeout: 5000 },
      ));
      grid = this.externalTtyDevice ? readTerminalDeviceGrid(this.externalTtyDevice) : null;
    }
    if (grid) this.externalGrid = grid;
    return this.externalGrid;
  }

  private externalGridChanged(): boolean {
    if (!this.opts.externalTarget) return false;
    // Compare what getPaneSize() advertises, fallback included: viewers pinned
    // to the spawn-time fallback must be re-pinned once a probe first succeeds.
    const grid = this.getPaneSize();
    if (!grid) return false;
    const previous = this.polledExternalGrid;
    this.polledExternalGrid = grid;
    if (!previous || (previous.cols === grid.cols && previous.rows === grid.rows)) return false;
    for (const cb of this.paneGridCbs) {
      try { cb(grid); } catch { /* listener crash shouldn't kill polling */ }
    }
    return true;
  }

  private ensureServer(): void {
    if (HerdrBackend.hasSession(this.sessionName)) return;
    const isCustomSession = Boolean(
      this.opts.isCustomHost
      || (this.opts.herdrConfig?.sessionName && this.opts.herdrConfig.sessionName !== HerdrBackend.managedSessionName()),
    );
    if (this.opts.externalTarget || isCustomSession) {
      throw new Error(`herdr session "${this.sessionName}" is not running`);
    }
    // Botmux's machine-wide host is shared across bots, so its long-lived
    // server must be credential-neutral. Each agent receives childEnv
    // explicitly in startPaneAgent()/agent start. Legacy per-topic owned
    // sessions keep the historical server-env behavior for compatibility.
    const isSharedHost = this.opts.ownsSession === false
      || this.sessionName === HerdrBackend.managedSessionName();
    const serverEnv = isSharedHost
      ? sharedServerEnv(process.env)
      : this.childEnv;
    const serverProcess = spawn(herdrExecutable(), ['--session', this.sessionName, 'server'], {
      stdio: 'ignore',
      detached: true,
      env: serverEnv,
    });
    this.serverProcess = serverProcess;
    let spawnError: Error | undefined;
    serverProcess.on('error', (err) => {
      spawnError = err;
      logger.error(`[herdr-backend] herdr server process error for session ${this.sessionName}: ${err?.message ?? err}`);
      if (this.serverProcess === serverProcess) {
        this.serverProcess = null;
      }
    });
    serverProcess.unref?.();

    // Bounded poll with sleeps so we don't pin a core spamming `session list`
    // while the herdr server is still binding its socket.
    const deadline = Date.now() + SERVER_BOOT_DEADLINE_MS;
    while (Date.now() < deadline) {
      if (spawnError) break;
      if (HerdrBackend.hasSession(this.sessionName)) return;
      sleepSync(SERVER_BOOT_POLL_MS);
    }
    if (this.serverProcess === serverProcess) {
      this.serverProcess = null;
    }
    try { serverProcess.kill('SIGTERM'); } catch { /* already gone */ }
    throw new Error(
      spawnError
        ? `failed to start herdr session ${this.sessionName}: ${spawnError.message}`
        : `failed to start herdr session ${this.sessionName}`,
    );
  }

  private resolveTargetWorkspaceId(target?: string): string {
    const workspaces = requiredHerdrList(
      `herdr workspace list in ${this.sessionName}`,
      herdrSessionArgs(this.sessionName, ['workspace', 'list']),
      'workspaces',
    );
    if (target?.trim()) {
      const matched = matchHerdrTarget(workspaces, target.trim(), 'workspace_id');
      if (matched?.workspace_id) return matched.workspace_id;
    }
    const focused = workspaces.find((w: any) => w?.focused === true);
    if (focused?.workspace_id) return focused.workspace_id;
    if (workspaces.length > 0 && workspaces[0]?.workspace_id) return workspaces[0].workspace_id;

    const created = requiredJsonCommand(
      `herdr workspace create for ${this.sessionName}`,
      // Only reached when the session has no workspace at all. Name it after
      // the configured target so the next lookup matches it.
      herdrSessionArgs(this.sessionName, ['workspace', 'create', '--label', target?.trim() || 'botmux', '--no-focus']),
      { timeout: 10_000, env: this.childEnv },
    );
    const wsId = created?.result?.workspace?.workspace_id;
    if (typeof wsId !== 'string' || !wsId) {
      throw new Error(`failed to resolve or create workspace in herdr session ${this.sessionName}`);
    }
    this.createdWorkspaceId = wsId;
    return wsId;
  }

  private resolveTargetTab(workspaceId: string, target?: string): any | undefined {
    const tabs = requiredHerdrList(
      `herdr tab list in ${this.sessionName}`,
      herdrSessionArgs(this.sessionName, ['tab', 'list']),
      'tabs',
    ).filter((t: any) => t?.workspace_id === workspaceId);
    if (target?.trim()) return matchHerdrTarget(tabs, target.trim(), 'tab_id');
    return tabs.find((t: any) => t?.focused === true) || tabs[0];
  }

  private resolvePaneInTab(tabId: string): string | undefined {
    const panes = requiredHerdrList(
      `herdr pane list in ${this.sessionName}`,
      herdrSessionArgs(this.sessionName, ['pane', 'list']),
      'panes',
    ).filter((p: any) => p?.tab_id === tabId);
    const focused = panes.find((p: any) => p?.focused === true);
    return focused?.pane_id || panes[panes.length - 1]?.pane_id || panes[0]?.pane_id;
  }

  /** Herdr >=0.7.5 managed-agent launch protocol.
   *
   * `agent start --kind` types a bare CLI name into the interactive shell. Its
   * rc files can reorder PATH and bypass our launcher, losing wrappers and
   * argv. Execute the launcher explicitly with `pane run`, wait for Herdr to
   * detect the expected kind, then name and verify that exact pane's agent.
   *
   * Not detected within PANE_AGENT_START_TIMEOUT_MS: the attempt's pane is
   * closed (with a snapshot of its screen logged) and the launch is retried
   * once in a fresh pane; only the last attempt's failure is reported.
   */
  private startPaneAgent(bin: string, args: string[], opts: SpawnOpts): string {
    const attempts = opts.retryPaneAgentStart ? PANE_AGENT_START_ATTEMPTS : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        return this.startPaneAgentOnce(bin, args, opts);
      } catch (err) {
        if (!(err instanceof PaneAgentNotDetectedError)) throw err;
        // The screen is the only evidence of why the CLI never showed up. Keep
        // it off stderr: the daemon may post a dying worker's last stderr rows
        // to the chat.
        if (err.snapshot) {
          logger.info(`[herdr-backend] last rows of stalled pane ${err.paneId} (attempt ${attempt}/${attempts}):\n${err.snapshot}`);
        }
        if (attempt >= attempts || !err.closed) {
          if (attempts > 1) {
            err.message += err.closed
              ? ` (attempt ${attempt}/${attempts})`
              : ` (attempt ${attempt}/${attempts}; the stalled pane could not be closed, so it was not retried)`;
          }
          throw err;
        }
        logger.warn(
          `[herdr-backend] ${err.message}; closed it and retrying in a fresh pane `
          + `(attempt ${attempt + 1}/${attempts})`,
        );
        // The failed attempt already closed what it created; never let the
        // retry (or a later kill) target those stale ids.
        this.createdWorkspaceId = undefined;
        this.createdTabId = undefined;
        this.paneId = undefined;
      }
    }
  }

  /** Rows at the bottom of a stalled pane, best effort (never throws). */
  private stalledPaneSnapshot(paneId: string): string | undefined {
    const text = readHerdrTextCommand(herdrSessionArgs(this.sessionName, [
      'pane', 'read', paneId, '--source', 'recent', '--lines', String(PANE_AGENT_STALL_SNAPSHOT_LINES), '--format', 'text',
    ]));
    const rows = text.split('\n').map(r => r.trimEnd()).filter(Boolean);
    return rows.length
      ? maskCredentialShapes(rows.slice(-PANE_AGENT_STALL_SNAPSHOT_LINES).join('\n')).slice(0, 2000)
      : undefined;
  }

  private startPaneAgentOnce(bin: string, args: string[], opts: SpawnOpts): string {
    // Launch wrappers can replace bin with env, systemd-run, or a sandbox.
    // Identify the managed kind by the original CLI; the launcher still
    // executes the complete wrapped command.
    const cliBin = opts.cliBin ?? bin;
    const kind = paneAgentKindForExecutable(cliBin, opts.cliId);
    if (!kind) {
      throw new Error(
        `Herdr >=0.7.5 cannot launch executable "${basename(cliBin)}" as a managed coding agent; ` +
        'use a Herdr-supported CLI executable or select the tmux backend',
      );
    }
    const workspaceEnv = environmentForPaneAgent(cliBin, this.childEnv);
    const originalPath = workspaceEnv.PATH ?? process.env.PATH ?? '';
    const placement: HerdrBackendPlacement = this.opts.herdrConfig?.placement ?? 'workspace';
    let paneId: string | undefined;
    let launcher: ReturnType<typeof createPaneAgentLauncher> | undefined;
    let launched = false;
    try {
      if (placement === 'split') {
        const targetWsId = this.resolveTargetWorkspaceId(this.opts.herdrConfig?.workspace);
        const targetTab = this.resolveTargetTab(targetWsId, this.opts.herdrConfig?.tab);
        if (targetTab?.tab_id) {
          const splitTargetPaneId = this.resolvePaneInTab(targetTab.tab_id);
          if (splitTargetPaneId) {
            const splitDir = this.opts.herdrConfig?.splitDirection ?? 'right';
            const split = requiredJsonCommand(
              `herdr pane split for ${this.agentName} in ${this.sessionName}`,
              herdrSessionArgs(this.sessionName, [
                'pane', 'split',
                '--pane', splitTargetPaneId,
                '--direction', splitDir,
                '--cwd', opts.cwd,
                '--no-focus',
                ...envCommandArgs(workspaceEnv),
              ]),
              { timeout: 10_000, env: this.childEnv },
            );
            paneId = split?.result?.pane?.pane_id;
          }
        }
        if (!paneId) {
          // Tab not found or empty: auto-create tab in target workspace so launch succeeds
          const tabLabel = this.opts.herdrConfig?.tab?.trim() || this.agentName;
          const createdTab = requiredJsonCommand(
            `herdr tab create for ${this.agentName} in ${this.sessionName}`,
            herdrSessionArgs(this.sessionName, [
              'tab', 'create',
              '--workspace', targetWsId,
              '--label', tabLabel,
              '--cwd', opts.cwd,
              '--no-focus',
              ...envCommandArgs(workspaceEnv),
            ]),
            { timeout: 10_000, env: this.childEnv },
          );
          paneId = createdTab?.result?.root_pane?.pane_id;
          this.createdTabId = createdTab?.result?.tab?.tab_id;
        }
      } else if (placement === 'tab') {
        const targetWsId = this.resolveTargetWorkspaceId(this.opts.herdrConfig?.workspace);
        const tabLabel = this.opts.herdrConfig?.tab?.trim() || this.agentName;
        const createdTab = requiredJsonCommand(
          `herdr tab create for ${this.agentName} in ${this.sessionName}`,
          herdrSessionArgs(this.sessionName, [
            'tab', 'create',
            '--workspace', targetWsId,
            '--label', tabLabel,
            '--cwd', opts.cwd,
            '--no-focus',
            ...envCommandArgs(workspaceEnv),
          ]),
          { timeout: 10_000, env: this.childEnv },
        );
        paneId = createdTab?.result?.root_pane?.pane_id;
        this.createdTabId = createdTab?.result?.tab?.tab_id;
      } else {
        const created = requiredJsonCommand(
          `herdr workspace create for ${this.agentName} in ${this.sessionName}`,
          herdrSessionArgs(this.sessionName, [
            'workspace', 'create',
            '--cwd', opts.cwd,
            '--label', this.agentName,
            '--no-focus',
            ...envCommandArgs(workspaceEnv),
          ]),
          { timeout: 10_000, env: this.childEnv },
        );
        paneId = created?.result?.root_pane?.pane_id;
        this.createdWorkspaceId = created?.result?.workspace?.workspace_id;
      }

      if (typeof paneId !== 'string' || !paneId) {
        throw new Error(`herdr placement ${placement} for ${this.agentName} in ${this.sessionName} failed: missing root pane`);
      }
      this.paneId = paneId;

      launcher = createPaneAgentLauncher(kind, bin, args, originalPath, {
        unsetEnv: opts.unsetEnv,
        protectedUnsetEnv: opts.protectedUnsetEnv,
      });
      requiredJsonCommand(
        `herdr pane run ${paneId} in ${this.sessionName}`,
        // One quoted COMMAND argument reaches the shell verbatim, even while
        // it is loading rc files. Never pass the CLI's argv through Herdr.
        herdrSessionArgs(this.sessionName, ['pane', 'run', paneId, shellSingleQuote(launcher.path)]),
        { timeout: 5000, env: this.childEnv, allowEmpty: true },
      );

      const detectionDeadline = Date.now() + PANE_AGENT_START_TIMEOUT_MS;
      let detected = false;
      let lastListError: Error | undefined;
      while (Date.now() < detectionDeadline) {
        let listed: any;
        try {
          listed = requiredJsonCommand(
            `herdr agent list in ${this.sessionName}`,
            herdrSessionArgs(this.sessionName, ['agent', 'list']),
            { timeout: Math.max(1, Math.min(5000, detectionDeadline - Date.now())), env: this.childEnv },
          );
        } catch (err: any) {
          // A poll herdr did not answer (timed out / no output / empty / not
          // JSON) on a loaded host is not a verdict on the launch: keep polling
          // until the deadline. Anything herdr actually answered with — a JSON
          // error on stdout or stderr, a missing binary — still fails at once.
          if (!err?.herdrTransient) throw err;
          lastListError = err;
          sleepSync(Math.min(PANE_AGENT_DETECTION_POLL_MS, detectionDeadline - Date.now()));
          continue;
        }
        lastListError = undefined;
        const agent = extractAgents(listed).find(row => row?.pane_id === paneId && !agentRowExited(row));
        if (agent?.agent === kind) {
          detected = true;
          break;
        }
        if (typeof agent?.agent === 'string' && agent.agent) {
          throw new Error(`Herdr detected "${agent.agent}" instead of "${kind}" in pane ${paneId}`);
        }
        sleepSync(Math.min(PANE_AGENT_DETECTION_POLL_MS, detectionDeadline - Date.now()));
      }
      if (!detected) {
        throw new PaneAgentNotDetectedError(
          `Herdr did not detect "${kind}" in pane ${paneId} within ${PANE_AGENT_START_TIMEOUT_MS} ms`
          + (lastListError ? ` (last agent list error: ${lastListError.message})` : ''),
          paneId,
          this.stalledPaneSnapshot(paneId),
        );
      }

      requiredJsonCommand(
        `herdr agent rename ${paneId} to ${this.agentName} in ${this.sessionName}`,
        herdrSessionArgs(this.sessionName, ['agent', 'rename', paneId, this.agentName]),
        { timeout: 5000, env: this.childEnv },
      );
      const named = requiredJsonCommand(
        `herdr agent get ${this.agentName} in ${this.sessionName}`,
        herdrSessionArgs(this.sessionName, ['agent', 'get', this.agentName]),
        { timeout: 5000, env: this.childEnv },
      );
      if (extractAgent(named)?.pane_id !== paneId) {
        throw new Error(`Herdr agent "${this.agentName}" in ${this.sessionName} did not resolve to pane ${paneId} after rename`);
      }
      // Recognition can precede interactive readiness. The worker retains its
      // first-prompt gate until onAgentStatus/normal prompt detection releases it.
      launched = true;
      return paneId;
    } catch (err) {
      // Any successful close removes the pane (closing its workspace or tab
      // closes it too, after which `pane close` itself reports failure).
      let closed = false;
      if (typeof this.createdWorkspaceId === 'string' && this.createdWorkspaceId) {
        closed = runHerdr(
          herdrSessionArgs(this.sessionName, ['workspace', 'close', this.createdWorkspaceId]),
          { timeout: 5000 },
        ) || closed;
      }
      if (typeof this.createdTabId === 'string' && this.createdTabId) {
        closed = runHerdr(
          herdrSessionArgs(this.sessionName, ['tab', 'close', this.createdTabId]),
          { timeout: 5000 },
        ) || closed;
      }
      if (typeof paneId === 'string' && paneId) {
        closed = runHerdr(
          herdrSessionArgs(this.sessionName, ['pane', 'close', paneId]),
          { timeout: 5000 },
        ) || closed;
      }
      if (err instanceof PaneAgentNotDetectedError) err.closed = closed;
      throw err;
    } finally {
      if (launcher && launched) {
        // Detection matches the launcher's argv, which can happen while macOS
        // still holds its exec for a Gatekeeper assessment. Deleting the file
        // then makes the XProtect scan fail and Gatekeeper SIGKILLs the CLI
        // (`zsh: killed`), so a launched launcher is left to remove itself.
        const dir = launcher.dir;
        setTimeout(() => {
          try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
        }, PANE_AGENT_LAUNCHER_FALLBACK_CLEANUP_MS).unref?.();
      } else if (launcher) {
        rmSync(launcher.dir, { recursive: true, force: true });
      }
    }
  }

  private startWebAttach(size: HerdrWebTerminalSize): boolean {
    this.disposeWebAttach();
    const target = this.paneId ?? this.agentName;
    let cursorTerminal: InstanceType<typeof Terminal> | null = null;
    let attach: pty.IPty | null = null;
    const disposables: pty.IDisposable[] = [];
    try {
      cursorTerminal = new Terminal({
        cols: size.cols,
        rows: size.rows,
        scrollback: 0,
        allowProposedApi: true,
      });
      attach = pty.spawn(herdrExecutable(), [
        '--session', this.sessionName,
        'agent', 'attach', target,
      ], {
        name: 'xterm-256color',
        cols: size.cols,
        rows: size.rows,
        env: sharedServerEnv(this.childEnv ?? process.env),
      });
      this.webAttach = attach;
      this.webCursorTerminal = cursorTerminal;
      const activeTerminal = cursorTerminal;
      const activeAttach = attach;
      const dataDisposable = activeAttach.onData(data => {
        // The polling read API returns screen text but no cursor metadata. The
        // managed attach stream is the authoritative source for cursor moves;
        // render it headlessly and relay only the final coordinates.
        activeTerminal.write(data, () => {
          if (this.webCursorTerminal !== activeTerminal) return;
          if (this.webCursorTimer) clearTimeout(this.webCursorTimer);
          this.webCursorTimer = setTimeout(() => {
            this.webCursorTimer = null;
            if (this.webCursorTerminal !== activeTerminal) return;
            const buffer = activeTerminal.buffer.active;
            const cursor = { col: buffer.cursorX, row: buffer.cursorY };
            if (this.webCursor?.col === cursor.col && this.webCursor?.row === cursor.row) return;
            this.webCursor = cursor;
            for (const cb of this.webCursorCbs) {
              try { cb(cursor); } catch { /* listener crash shouldn't kill attach */ }
            }
          }, 10);
          this.webCursorTimer.unref?.();
        });
      });
      if (dataDisposable) {
        disposables.push(dataDisposable);
        if (this.webAttach === activeAttach) this.webAttachDisposables.push(dataDisposable);
      }
      const exitDisposable = activeAttach.onExit(({ exitCode, signal }) => {
        if (this.webAttach !== activeAttach) return;
        this.webAttach = null;
        const currentDisposables = this.webAttachDisposables;
        this.webAttachDisposables = [];
        for (const d of currentDisposables) {
          try { d?.dispose?.(); } catch { /* already disposed */ }
        }
        this.resetWebCursorTracking();
        logger.warn(
          `[herdr] web terminal attach exited session=${this.sessionName} target=${target} ` +
          `code=${exitCode} signal=${signal ?? 'null'}`,
        );
      });
      if (exitDisposable) {
        disposables.push(exitDisposable);
        if (this.webAttach === activeAttach) this.webAttachDisposables.push(exitDisposable);
      }
      return true;
    } catch (err: any) {
      for (const d of disposables) {
        try { d?.dispose?.(); } catch { /* already disposed */ }
      }
      this.webAttachDisposables = [];
      if (this.webAttach === attach) {
        this.webAttach = null;
      }
      if (this.webCursorTerminal === cursorTerminal) {
        this.resetWebCursorTracking();
      } else {
        try { cursorTerminal?.dispose(); } catch { /* best effort */ }
      }
      if (attach) {
        try { attach.kill(); } catch { /* already gone */ }
      }
      logger.error(
        `[herdr] web terminal attach failed session=${this.sessionName} target=${target}: ` +
        `${err?.message ?? err}`,
      );
      return false;
    }
  }

  private disposeWebAttach(): void {
    const disposables = this.webAttachDisposables;
    this.webAttachDisposables = [];
    for (const d of disposables) {
      try { d?.dispose?.(); } catch { /* already disposed */ }
    }
    const attach = this.webAttach;
    this.webAttach = null;
    this.resetWebCursorTracking();
    if (attach) {
      try { attach.kill(); } catch { /* already gone */ }
    }
  }

  private resetWebTerminal(): void {
    this.webOwner = null;
    this.webSize = null;
    this.webViewers.clear();
    this.disposeWebAttach();
  }

  private resetWebCursorTracking(): void {
    if (this.webCursorTimer) clearTimeout(this.webCursorTimer);
    this.webCursorTimer = null;
    const cursorTerminal = this.webCursorTerminal;
    this.webCursorTerminal = null;
    this.webCursor = null;
    cursorTerminal?.dispose();
  }

  private getAgent(): any | undefined {
    const raw = jsonCommand(herdrSessionArgs(this.sessionName, ['agent', 'get', this.agentName]), { timeout: 5000 });
    return extractAgent(raw);
  }

  private listAgents(): any[] | null {
    const raw = tryJsonCommand(herdrSessionArgs(this.sessionName, ['agent', 'list']), { timeout: 5000 });
    if (!raw.ok) return null;
    this.agentListOkAtMs = monotonicNowMs();
    return extractAgents(raw.value);
  }

  private readVisibleAnsi(): string {
    const target = this.paneId ?? this.agentName;
    return readHerdrTextCommand(
      herdrSessionArgs(this.sessionName, ['agent', 'read', target, '--source', 'visible', '--lines', String(this.getPaneSize()?.rows ?? this.rows), '--format', 'ansi']),
    );
  }

  private readRecentAnsi(): string {
    const target = this.paneId ?? this.agentName;
    return readHerdrTextCommand(
      herdrSessionArgs(this.sessionName, ['agent', 'read', target, '--source', 'recent', '--lines', String(READ_LINES), '--format', 'ansi']),
    );
  }

  /** Bounded, sanitized read of the agent pane's recent text (see
   *  SessionBackend.captureRecentText). One native async `agent read
   *  --source recent --lines <N+1> --format text`: Herdr counts the empty
   *  cursor row after a final newline against its native window. Read one
   *  extra row, then let the sanitizer drop trailing blank rows and enforce
   *  the caller's original line budget. Text format skips ANSI; the native
   *  row and byte budgets still bound the read.
   *  Both the legacy JSON envelope and raw-byte contracts are unwrapped by
   *  readHerdrTextCommandAsync. Masking sees process.env plus the session's
   *  own childEnv, so a token injected at spawn cannot come back out. Never
   *  rejects; undefined means nothing readable right now. */
  async captureRecentText(lines: number, env: NodeJS.ProcessEnv = process.env): Promise<string[] | undefined> {
    if (this.exited) return undefined;
    const count = clampObserveTailLines(lines);
    const target = this.paneId ?? this.agentName;
    const raw = await readHerdrTextCommandAsync(
      herdrSessionArgs(this.sessionName, [
        'agent', 'read', target,
        '--source', 'recent',
        '--lines', String(count + 1),
        '--format', 'text',
      ]),
      OBSERVE_TAIL_READ_TIMEOUT_MS,
      OBSERVE_TAIL_MAX_BUFFER_BYTES,
    );
    if (this.exited || raw.length === 0) return undefined;
    const rows = sanitizeObserveTerminalTail(raw, count, {
      env: { ...env, ...this.childEnv },
    });
    return rows.length > 0 ? rows : undefined;
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollDelayMs = POLL_INTERVAL_MS;
    this.unchangedPolls = 0;
    this.schedulePoll();
  }

  private schedulePoll(): void {
    if (this.exited) return;
    const timer = setTimeout(() => {
      this.pollTimer = null;
      try {
        this.poll();
      } finally {
        // Keep the chain alive even if poll() throws (setInterval never
        // stopped on a throwing tick). poll() may already have re-armed
        // through wakePolling().
        if (this.pollTimer === null) this.schedulePoll();
      }
    }, this.pollDelayMs);
    timer.unref?.();
    this.pollTimer = timer;
  }

  private stopPolling(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  /** Return to the fast cadence; a pending backed-off poll is pulled in. */
  private wakePolling(): void {
    this.unchangedPolls = 0;
    if (this.pollDelayMs === POLL_INTERVAL_MS) return;
    this.pollDelayMs = POLL_INTERVAL_MS;
    if (this.pollTimer) {
      this.stopPolling();
      this.schedulePoll();
    }
  }

  private noteUnchangedPoll(): void {
    if (++this.unchangedPolls < IDLE_POLLS_BEFORE_BACKOFF) return;
    this.pollDelayMs = Math.min(this.pollDelayMs * 2, this.idlePollMaxMs);
  }

  /** Whether this poll may read without the `agent list` exit probe (see
   *  IDLE_AGENT_LIST_MAX_SKIP_MS). Only an unchanged, fully backed-off managed
   *  pane whose `agent wait` watcher is live and recently re-armed qualifies. */
  private canSkipIdleAgentList(now: number): boolean {
    return this.started
      && !this.opts.externalTarget
      && this.unchangedPolls >= IDLE_POLLS_BEFORE_BACKOFF
      && this.pollDelayMs >= this.idlePollMaxMs
      && this.agentProbeFailures === 0
      && agentWaitSupported === true
      && this.statusWaitProcesses.length > 0
      && now - this.statusWatcherArmedAtMs < STATUS_WAIT_TIMEOUT_MS + STATUS_WATCHER_LIVE_GRACE_MS
      && this.agentListOkAtMs !== null
      && now - this.agentListOkAtMs < IDLE_AGENT_LIST_MAX_SKIP_MS;
  }

  private poll(): void {
    if (this.exited) return;
    let prefetched: string | undefined;
    if (this.canSkipIdleAgentList(monotonicNowMs())) {
      const next = this.readRecentAnsi();
      if (!next || next === this.lastText) {
        this.noteUnchangedPoll();
        return;
      }
      // Changed: confirm the agent is still listed before emitting, as below.
      prefetched = next;
    }
    const agents = this.listAgents();
    if (agents === null) {
      this.agentProbeFailures++;
      if (this.agentProbeFailures < MAX_AGENT_PROBE_FAILURES) return;
      // `agent list` failing is a PROBE failure — a busy shared herdr server or
      // socket contention under concurrent daemons — not evidence that the CLI
      // died. Reporting an exit here kills a healthy CLI and visibly restarts
      // the session (first-turn launches are especially exposed: the spawn's
      // own detection/rename `agent list` calls contend with the very first
      // polls). Confirm through an independent channel before declaring exit:
      // the whole host session vanishing means the pane — and the CLI with it —
      // is really gone. Otherwise keep polling; a real exit still surfaces via
      // the row-absence path below once a list call succeeds again.
      this.agentProbeFailures = 0;
      // Throttle the extra `session list` confirmation while failures PERSIST:
      // the first threshold of a streak probes immediately (so a genuinely
      // vanished session is still detected fast), but each keep-alive
      // confirmation backs off the next one by
      // SESSION_PROBE_CONFIRM_MIN_INTERVAL_MS. The cost is bounded exit-detection
      // delay — the same "delay beats false kill" trade-off the keep-alive
      // itself makes on a shared herdr host — and a single healthy `agent list`
      // below re-arms immediate probing.
      const now = Date.now();
      if (now < this.sessionProbeAllowedAfterMs) return;
      const sessionProbe = HerdrBackend.probeSession(this.sessionName);
      if (sessionProbe === 'missing') {
        logger.warn(`[herdr-backend] agent list failed ${MAX_AGENT_PROBE_FAILURES}x and session ${this.sessionName} is gone; reporting CLI exit`);
        this.handleExit(0, null);
        return;
      }
      this.sessionProbeAllowedAfterMs = now + SESSION_PROBE_CONFIRM_MIN_INTERVAL_MS;
      if (sessionProbe === 'unknown') {
        // Both probes failed: we know nothing about the session's fate. On a
        // shared herdr host the likeliest cause is server overload, not a
        // dead CLI, so we deliberately keep the CLI alive — trading
        // exit-detection delay for not killing a healthy CLI. A real exit
        // still surfaces via the row-absence path below once `agent list`
        // succeeds again.
        logger.warn(`[herdr-backend] agent list failed ${MAX_AGENT_PROBE_FAILURES}x for session ${this.sessionName} and the session-list confirmation failed too (probe unknown); keeping the CLI alive — trading exit-detection delay for not killing a healthy CLI on a shared herdr host`);
      } else {
        logger.warn(`[herdr-backend] agent list failed ${MAX_AGENT_PROBE_FAILURES}x for session ${this.sessionName} but the session still exists; keeping the CLI alive and re-confirming at most every ${Math.round(SESSION_PROBE_CONFIRM_MIN_INTERVAL_MS / 1000)}s`);
      }
      return;
    }
    this.agentProbeFailures = 0;
    this.sessionProbeAllowedAfterMs = 0;
    // Exit detection. Verified against herdr v0.6.6: when the CLI process exits,
    // herdr DROPS the agent row from `agent list` (it does NOT keep a
    // running:false tombstone). So the primary signal is "our agent is no
    // longer in the list". We also treat an explicit terminal marker as exited
    // (agentRowExited) to stay robust if a future herdr keeps a tombstone row —
    // otherwise name-presence alone would never report the exit and the worker
    // would never emit `claude_exit`, hanging the session.
    const matchingAgent = agents.find(agent => agent?.name === this.agentName || agent?.pane_id === this.paneId);
    const agentExited = matchingAgent ? agentRowExited(matchingAgent) : true;
    if (this.started && agentExited) {
      const exitCode = typeof matchingAgent?.exit_code === 'number' ? matchingAgent.exit_code : 0;
      this.handleExit(exitCode, null);
      return;
    }

    this.readAndEmitDelta(prefetched);
  }

  /** Read herdr pane recent output (or use one the caller just read) and emit
   *  the delta vs. last snapshot. */
  private readAndEmitDelta(prefetched?: string): void {
    if (this.exited) return;
    const next = prefetched ?? this.readRecentAnsi();
    if (!next) {
      this.noteUnchangedPoll();
      return;
    }
    // A user-resized adopted pane may keep its text (or redraw only inside the
    // grid cache window); viewers pinned to the old grid still need the frame.
    const gridChanged = this.externalGridChanged();
    if (next === this.lastText && !gridChanged) {
      this.noteUnchangedPoll();
      return;
    }
    this.wakePolling();
    for (const cb of this.snapshotCbs) {
      try { cb(next); } catch { /* listener crash shouldn't kill polling */ }
    }
    let delta = '';
    if (next.startsWith(this.lastText)) {
      delta = next.slice(this.lastText.length);
    } else if (this.lastText.endsWith(next)) {
      this.lastText = next;
      return;
    } else {
      const overlap = longestSuffixPrefix(this.lastText, next);
      delta = overlap > 0 ? next.slice(overlap) : next;
    }
    this.lastText = next;
    if (!delta) return;
    for (const cb of this.dataCbs) {
      try { cb(delta); } catch { /* listener crash shouldn't kill polling */ }
    }
  }

  /**
   * Watch for the next lifecycle status other than the current one. The first
   * watcher to fire wins → we read+emit, tear down the losers, and re-arm while
   * excluding the winning (now-current) status.
   *
   * Herdr 0.9 (verified on 0.9.1 and 0.9.3) has `agent wait <pane> --until S…`
   * and no longer has `wait agent-status <pane> --status S`: that command
   * fails instantly ("unknown command"), which turned every watcher into a
   * 500 ms spawn-and-list loop with no status ever reported. One `agent wait`
   * child watches every status at once; a Herdr without it keeps one child
   * per status.
   *
   * Excluding the current status is essential because Herdr waits are
   * level-triggered. Re-arming the same status immediately would make a pane
   * parked at `idle`/`done` spawn a new wait cohort every ~20ms and saturate
   * the Herdr API socket. `working` participates solely to advance the state
   * machine so settled statuses are eligible again on the next turn.
   */
  private startStatusWatcher(currentStatus?: WatchedStatus): void {
    if (this.exited) return;
    const paneTarget = this.paneId ?? this.agentName;
    if (!paneTarget) return;
    this.stopStatusWatcher();
    const watched = WATCHED_STATUSES.filter(status => status !== currentStatus);
    const cohort: ChildProcess[] = [];
    const armedAt = Date.now();
    this.statusWatcherArmedAtMs = monotonicNowMs();

    const settle = (child: ChildProcess, code: number | null, status: WatchedStatus | undefined) => {
      // Only the first child to finish (across the cohort) drives the
      // re-arm cycle; later finishers in the same cohort are dropped.
      if (!this.statusWaitProcesses.includes(child)) return;
      const wasFirstExit = this.statusWaitProcesses === cohort;
      // Drop this child from the active cohort.
      this.statusWaitProcesses = this.statusWaitProcesses.filter(c => c !== child);
      if (!wasFirstExit || this.exited) return;
      // First exit in this cohort — tear down siblings, then read+re-arm.
      this.stopStatusWatcher();
      this.readAndEmitDelta();
      if (this.exited) return;

      // code 0 means the watched status is now current. Re-arm immediately,
      // but exclude that status from the next cohort: Herdr returns success
      // immediately while a status remains current, so including it again is
      // the level-triggered success storm this state machine prevents.
      if (code === 0 && status) {
        // A wait also resolves when the CLI dies: Herdr reports its last
        // idle/done state, then drops the row. idle/done release queued input
        // into the pane, which must never reach the bare shell left behind, so
        // only announce a status for an agent that is still listed.
        const agents = this.listAgents();
        if (agents === null) {
          // Unconfirmed. Waits are level-triggered, so re-arming with the
          // previous status returns this one again for another check.
          this.scheduleStatusWatcherRetry(currentStatus);
          return;
        }
        const matching = agents.find(a => a?.pane_id === this.paneId || a?.name === this.agentName);
        if (!matching || agentRowExited(matching)) {
          const exitCode = typeof matching?.exit_code === 'number' ? matching.exit_code : 0;
          this.handleExit(exitCode, null);
          return;
        }
        this.wakePolling();
        for (const cb of [...this.agentStatusCbs]) {
          if (this.exited) return;
          try { cb(status); } catch { /* listener crash shouldn't kill watcher */ }
        }
        if (this.exited) return;
        this.startStatusWatcher(status);
        return;
      }

      // Non-zero storm guard: when the agent's pane has gone away (the CLI
      // exited), a status wait returns within MILLISECONDS rather than after
      // the 30s timeout. The old code re-armed on every non-0 code
      // synchronously, so a dead pane spun a tight spawn loop (thousands of
      // wait children/sec) that starved the 500ms poll timer → the session
      // never reported its exit and hung. So for a non-zero code we first
      // distinguish "real long timeout" (child lived a meaningful fraction of
      // the window — agent still working, re-arm normally) from "instant
      // return" (pane likely gone — check liveness; only re-arm via a deferred
      // timer, never synchronously, so poll() can run and we can't spin).
      // Verified on v0.6.6: the exited agent's row disappears from `agent list`.
      const elapsed = Date.now() - armedAt;
      const returnedInstantly = elapsed < STATUS_WAIT_TIMEOUT_MS / 2;
      if (returnedInstantly) {
        const agents = this.listAgents();
        if (agents !== null) {
          const matching = agents.find(a => a?.pane_id === this.paneId || a?.name === this.agentName);
          const exited = matching ? agentRowExited(matching) : true;
          if (exited) {
            const exitCode = typeof matching?.exit_code === 'number' ? matching.exit_code : 0;
            this.handleExit(exitCode, null);
            return;
          }
        }
        // Agent still alive but the wait returned instantly (transient
        // herdr hiccup). Re-arm on a later tick, never synchronously, so we
        // can't spin: the deferred timer yields the loop to poll(). unref
        // so we never hold the event loop open.
        if (this.exited) return;
        this.scheduleStatusWatcherRetry(currentStatus);
        return;
      }
      // A real long-timeout after ~30s: preserve the last winning status so
      // the periodic timeout itself cannot re-introduce a level-triggered
      // waiter for the unchanged current state.
      this.startStatusWatcher(currentStatus);
    };
    // `herdr` temporarily unspawnable or child error: drop from active cohort
    // and schedule a deferred re-arm rather than leaving the watcher dead.
    const onChildError = (child: ChildProcess) => () => {
      if (!this.statusWaitProcesses.includes(child)) return;
      this.statusWaitProcesses = this.statusWaitProcesses.filter(c => c !== child);
      try { child.stdout?.destroy?.(); } catch { /* already closed */ }
      if (this.exited) return;
      this.stopStatusWatcher();
      this.scheduleStatusWatcherRetry(currentStatus);
    };

    if (supportsAgentWait()) {
      const child = spawn(herdrExecutable(), [
        '--session', this.sessionName,
        'agent', 'wait', paneTarget,
        ...watched.flatMap(status => ['--until', status]),
        '--timeout', String(STATUS_WAIT_TIMEOUT_MS),
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
      child.unref?.();
      let stdout = '';
      let stdoutBytes = 0;
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string | Buffer) => {
        if (stdoutBytes >= STATUS_WAIT_STDOUT_MAX_BYTES) return;
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        const chunkBytes = Buffer.byteLength(text, 'utf8');
        if (stdoutBytes + chunkBytes <= STATUS_WAIT_STDOUT_MAX_BYTES) {
          stdout += text;
          stdoutBytes += chunkBytes;
        } else {
          const remaining = STATUS_WAIT_STDOUT_MAX_BYTES - stdoutBytes;
          stdout += Buffer.from(text, 'utf8').subarray(0, remaining).toString('utf8');
          stdoutBytes = STATUS_WAIT_STDOUT_MAX_BYTES;
        }
      });
      // `close` (not `exit`) so the matched status in stdout is complete.
      child.on('close', (code) => settle(child, code, code === 0 ? agentWaitStatus(stdout, watched) : undefined));
      child.on('error', onChildError(child));
      cohort.push(child);
    } else {
      for (const status of watched) {
        const child = spawn(herdrExecutable(), [
          '--session', this.sessionName,
          'wait', 'agent-status', paneTarget,
          '--status', status,
          '--timeout', String(STATUS_WAIT_TIMEOUT_MS),
        ], { stdio: ['ignore', 'ignore', 'ignore'] });
        child.unref?.();
        child.on('exit', (code) => settle(child, code, status));
        child.on('error', onChildError(child));
        cohort.push(child);
      }
    }
    this.statusWaitProcesses = cohort;
  }

  private clearStatusWatcherRetryTimer(): void {
    if (this.statusWatcherRetryTimer) {
      clearTimeout(this.statusWatcherRetryTimer);
      this.statusWatcherRetryTimer = null;
    }
  }

  private scheduleStatusWatcherRetry(currentStatus?: WatchedStatus): void {
    if (this.exited) return;
    this.clearStatusWatcherRetryTimer();
    const timer = setTimeout(() => {
      this.statusWatcherRetryTimer = null;
      if (!this.exited) this.startStatusWatcher(currentStatus);
    }, POLL_INTERVAL_MS);
    timer.unref?.();
    this.statusWatcherRetryTimer = timer;
  }

  private stopStatusWatcher(): void {
    this.clearStatusWatcherRetryTimer();
    const active = this.statusWaitProcesses;
    this.statusWaitProcesses = [];
    for (const child of active) {
      try { child.stdout?.destroy?.(); } catch { /* already closed */ }
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      try { child.unref?.(); } catch { /* best effort */ }
      if (
        (child.exitCode === null || child.exitCode === undefined)
        && (child.signalCode === null || child.signalCode === undefined)
      ) {
        let killTimer: NodeJS.Timeout | null = null;
        const clearKillTimer = () => {
          if (!killTimer) return;
          clearTimeout(killTimer);
          killTimer = null;
          child.off?.('exit', clearKillTimer);
          child.off?.('close', clearKillTimer);
          child.off?.('error', clearKillTimer);
        };
        killTimer = setTimeout(() => {
          killTimer = null;
          child.off?.('exit', clearKillTimer);
          child.off?.('close', clearKillTimer);
          child.off?.('error', clearKillTimer);
          if (child.exitCode !== null && child.exitCode !== undefined) return;
          if (child.signalCode !== null && child.signalCode !== undefined) return;
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }, STATUS_WAIT_FORCE_KILL_DELAY_MS);
        killTimer.unref?.();
        child.once?.('exit', clearKillTimer);
        child.once?.('close', clearKillTimer);
        child.once?.('error', clearKillTimer);
      }
    }
  }

  private handleExit(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    this.resetWebTerminal();
    this.stopPolling();
    this.stopStatusWatcher();
    for (const cb of this.exitCbs) {
      try { cb(code, signal); } catch { /* listener crash shouldn't kill teardown */ }
    }
    // The managed CLI is gone; its pane now holds only the shell it was
    // launched from. The worker drops this exited backend before restarting,
    // so nothing else would close the pane and every attempt would leave one.
    if (this.opts.ownsAgent && !this.opts.externalTarget && this.paneId) {
      runHerdr(herdrSessionArgs(this.sessionName, ['pane', 'close', this.paneId]), { timeout: 5000 });
    }
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  // Synchronous nap that doesn't pin a CPU core. `sleep` only accepts
  // fractional seconds with `.` separator on POSIX; clamp to ms granularity.
  const seconds = Math.max(0.05, ms / 1000);
  try {
    execFileSync('sleep', [seconds.toFixed(3)], { stdio: 'ignore', timeout: ms + 1000 });
  } catch {
    // best effort — if `sleep` is missing the caller will just retry sooner
  }
}

function extractSessions(raw: any): any[] {
  const sessions = raw?.sessions ?? raw?.result?.sessions;
  return Array.isArray(sessions) ? sessions : [];
}
