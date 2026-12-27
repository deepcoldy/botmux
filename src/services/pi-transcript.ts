/**
 * Reader for Pi agent's per-session JSONL transcript.
 *
 * By default, Pi stores sessions under:
 *   ~/.pi/agent/sessions/<workspace-encoded>/<timestamp>_<sessionId>.jsonl
 *
 * Bridge contract (same structured queue as Codex/Grok/CoCo):
 *   - `user`            — a real user prompt (`message.role === "user"`).
 *   - `assistant_final` — an assistant record carrying a TERMINAL `stopReason`.
 *   - `cot`             — thinking, interim narration, tool calls and results.
 *                         Cosmetic only; never starts or closes a turn.
 *
 * ## Turn boundary (verified on pi 0.80.6; `@earendil-works/pi-ai` StopReason
 * union = `"stop" | "length" | "toolUse" | "error" | "aborted"`):
 *   - `toolUse`  — mid-turn (the model is calling a tool); never a boundary. In
 *                  real transcripts toolCall content always pairs with
 *                  stopReason:"toolUse" (255/255).
 *   - `stop`     — normal completion → `completed`, but terminal ONLY when the
 *                  message has NO tool calls. A `stop`+toolCall enters the
 *                  agent-loop's tool branch (`executeToolCalls`) and keeps
 *                  looping unless the batch returns `terminate:true`, so the
 *                  real final comes later — emitting here would publish a
 *                  premature final and orphan the true one.
 *   - `length`   — output hit the model's max-output cap → `completed`, terminal
 *                  ONLY without tool calls (a `length`+toolCall is mid-turn: Pi
 *                  runs failToolCallsFromTruncatedMessage (terminate:false) and
 *                  keeps looping).
 *   - `error`    — API/provider error (e.g. "Cancelled by backend") → `failed`.
 *                  The record's `errorMessage` is classified via the shared
 *                  Codex-family classifier (gateway/connection/auth/…) and a
 *                  redacted summary is carried on the event; without an
 *                  errorMessage the code stays `pi_turn_error`. Hard terminal
 *                  (turn_end→return) regardless of content, so it always emits.
 *   - `aborted`  — user interrupt (Esc) → `ambiguous` (`pi_turn_aborted`). Hard
 *                  terminal. `ambiguous` (not `failed`) because Esc may land
 *                  after a tool side effect already ran — same audit semantic as
 *                  Codex/TraeX `turn_aborted`. Verified: Pi persists an
 *                  `assistant` record with `stopReason:"aborted"` +
 *                  `errorMessage:"Operation aborted"` and empty content.
 *
 * A terminal event is emitted even when its visible text is EMPTY (error/aborted
 * turns): keyed to Pi's stopReason, not to whether the model produced a closing
 * paragraph — otherwise under type-ahead the collecting turn never closes and
 * CodexBridgeQueue's head wedges. `terminalStatus`/`terminalErrorCode` are best-
 * effort attribution metadata: Pi does NOT set `reliableTurnTerminal` (see
 * pi.ts — it holds no session fd and a custom-terminate turn has no on-disk
 * boundary), so these are not treated as durable-delivery receipts.
 *
 * Accepted gap: a custom tool returning `terminate:true` ends the agent right
 * after its toolResult with the last assistant record being `toolUse` (and
 * `terminate` is not persisted — re-verified on pi 0.84.2: SessionManager
 * writes no terminate field, and the newer `pending`/`deferred` StopReasons
 * are provider-stream states that never reach the session JSONL). We do not
 * synthesize a boundary; with pi in STRUCTURED_BRIDGE_LIFECYCLE_BLOCKING_CLI_IDS
 * such a turn keeps the session projected busy until the next ordinary user
 * turn HOL-drops the unclosed collecting head (botmux ships no such tool).
 *
 * ## Type-ahead shape
 * Pi's Message Queue is an active-turn STEER (TUI shows "Steering: …" +
 * "Alt+Up to edit all queued messages"): a message submitted while a turn is
 * running is pulled into that SAME turn, which emits one merged final
 * (transcript: user1 → toolUse/toolResult… → user2 → assistant_final). The
 * queued user event is written at DEQUEUE time (its timestamp matches the
 * unblocking toolResult, not the submit), so CodexBridgeQueue's HOL-block-drop
 * + dequeue-time markTimeMs override attribute the single final to the newest
 * matching turn — identical to Codex/Grok. Non-steered turns stay strictly
 * interleaved (user → assistant_final → user → assistant_final).
 */
import { isBridgeNothingToSendFinal } from './bridge-fallback-gate.js';
import type { CodexPendingTurn } from './codex-bridge-queue.js';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic0600 } from './cli-credential-source.js';
import { codexTaskFailureCode, safeFailureSummary, type CodexCotEntry } from './codex-transcript.js';
import { boundSubjectForTransport, isCodemodeToolName, subjectFromInputObject } from './cot-subject.js';
import { contentHasToolCall, messageContentText } from './pi-family-content.js';
import { listProcessOpenFiles } from '../utils/process-open-files.js';
import {
  PI_INPUT_QUEUED_CUSTOM_TYPE,
  PI_TURN_BOUNDARY_CUSTOM_TYPE,
  PI_TURN_BOUNDARY_STOP_REASON_ERROR,
} from '../adapters/cli/pi-turn-boundary-extension.js';

const PI_SESSIONS_ROOT = join(homedir(), '.pi', 'agent', 'sessions');
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PiSessionPersistenceOwner {
  turnId?: string;
  dispatchAttempt?: number;
}

export type PiSessionPersistenceOwnerSelection =
  | { inheritCurrentTurn: true }
  | ({ inheritCurrentTurn: false } & PiSessionPersistenceOwner);

/** FIFO attribution for raw Pi /new commands whose native session_start arrives
 * later. A competing non-new rotation consumes its slot but is explicitly
 * unowned; once attribution saturates, fail closed for this worker lifetime. */
export class PiSessionPersistenceOwnerTracker {
  private owners: PiSessionPersistenceOwner[] = [];
  private saturated = false;

  arm(owner: PiSessionPersistenceOwner): boolean {
    if (this.saturated || this.owners.length >= 8) {
      this.saturated = true;
      return false;
    }
    this.owners.push({ ...owner });
    return true;
  }

  cancel(turnId: string | undefined): void {
    this.owners = this.owners.filter(owner => owner.turnId !== turnId);
  }

  next(reason: string | undefined): PiSessionPersistenceOwnerSelection {
    const owner = this.owners.shift();
    if (owner) {
      return reason === 'new'
        ? { inheritCurrentTurn: false, ...owner }
        : { inheritCurrentTurn: false };
    }
    // An overflowed/unowned native event must never inherit whichever BotMux
    // turn happens to be current when the file poll observes it.
    return this.saturated ? { inheritCurrentTurn: false } : { inheritCurrentTurn: true };
  }

  reset(): void {
    this.owners = [];
    this.saturated = false;
  }
}

export interface PiBridgeEvent {
  uuid: string;
  timestampMs: number;
  /** `input_queued` / `cli_settled` carry no text: Pi accepted an input it
   *  will only persist after its current work, and Pi finished all queued
   *  work. See CodexBridgeEvent for how the queue uses them. */
  kind: 'user' | 'assistant_final' | 'cot' | 'input_queued' | 'cli_settled';
  text: string;
  cotEntries?: CodexCotEntry[];
  /** Best-effort terminal outcome carried by an `assistant_final` (attribution
   *  metadata, NOT a durable receipt — Pi has no reliableTurnTerminal). Undefined
   *  on a `stop`/`length` completion (keeps the historical completed default and
   *  lets the empty-final fallback fire); `failed` for `error`, `ambiguous` for
   *  `aborted`. */
  terminalStatus?: 'completed' | 'failed' | 'ambiguous';
  terminalErrorCode?: string;
  /** Safe, bounded user-facing detail extracted from the record's
   *  `errorMessage` (redacted through safeFailureSummary). Raw provider errors
   *  stay in the session JSONL / Web terminal. */
  terminalErrorSummary?: string;
  sourceSessionId?: string;
  /** Opaque native turn identifier (opening user message entry id) carried for
   *  observability correlation without altering bridge queue routing. */
  nativeTurnId?: string;
}

/** Pi can finish an answer while still processing the rest of its queue.
 * Leave empty, failed and interrupted turns for normal prompt-ready settlement. */
export function piAnswerCanPublishWhileBusy(turn: CodexPendingTurn): boolean {
  return (turn.terminalStatus ?? 'completed') === 'completed'
    && !!turn.finalText?.trim() && !isBridgeNothingToSendFinal(turn.finalText);
}

/** Assistant stopReason values that can CLOSE a turn (subject to the no-tool-call
 *  gate for stop/length — see drainPiTranscript). `toolUse` is never terminal. */
type PiTerminalStopReason = 'stop' | 'length' | 'error' | 'aborted';

/** Pi could not obtain the provider credential, so the request never left the
 *  machine. A models.json `"apiKey": "!<command>"` is re-run before EVERY model
 *  request, uncached, under a hard 10s timeout (pi-coding-agent
 *  resolve-config-value.js); on a loaded box the token helper overruns and Pi
 *  writes `API key auth failed for provider X: Failed to resolve API key …`.
 *  Pi treats that as an auth error and does not retry, so the turn ends. The
 *  shared classifier files it as a generic task failure (no 401/"invalid key"
 *  token), whose notice reads like a hard fault; this code lets the notice say
 *  what it is — a credential fetch that usually succeeds on resend. Pi-only on
 *  purpose, like codexRolloutFailureCode: the shared taxonomy stays untouched. */
export const PI_CREDENTIAL_ERROR_CODE = 'pi_credential_unavailable';
const PI_CREDENTIAL_ERROR_RE = /\bAPI key auth failed\b|\bFailed to resolve API key\b/i;

/** Map Pi's terminal stopReason to best-effort attribution metadata carried on
 *  the assistant_final. NOT a durable-delivery receipt (Pi has no
 *  reliableTurnTerminal — see pi.ts); the worker uses these only for
 *  CodexBridgeQueue emit ordering / dedup.
 *  - `stop`/`length` → real answers → completed (undefined status keeps the
 *    historical default + lets the empty-final fallback fire).
 *  - `error` → `failed`: an explicit provider error. When the record carries
 *    an `errorMessage` (e.g. "upstream stream error: rpc error: code = 1 desc
 *    = Cancelled by backend" from the model gateway), classify it through the
 *    shared Codex-family classifier so the failure card names the real cause
 *    (gateway/connection/auth/…) and carries a redacted summary instead of
 *    the opaque "no error summary" fallback. A credential that could not be
 *    resolved gets its own `PI_CREDENTIAL_ERROR_CODE` first. Without an
 *    errorMessage the code stays `pi_turn_error`.
 *  - `aborted` → `ambiguous` (`pi_turn_aborted`): a user Esc can land AFTER a
 *    tool's side effect already completed, so we don't assert it "did not
 *    happen" — same audit semantic as Codex/TraeX `turn_aborted`.
 *  All non-`stop`/`length` map to `!== 'completed'`, so the pending turn is
 *  dropped and the type-ahead queue head is released, never wedged. */
function piTerminalOutcome(
  stopReason: PiTerminalStopReason,
  errorMessage?: string,
): Pick<PiBridgeEvent, 'terminalStatus' | 'terminalErrorCode' | 'terminalErrorSummary'> {
  switch (stopReason) {
    case 'stop':
    case 'length':
      return {};
    case 'error': {
      if (!errorMessage) {
        return { terminalStatus: 'failed', terminalErrorCode: 'pi_turn_error' };
      }
      const summary = safeFailureSummary(errorMessage);
      return {
        terminalStatus: 'failed',
        terminalErrorCode: PI_CREDENTIAL_ERROR_RE.test(errorMessage)
          ? PI_CREDENTIAL_ERROR_CODE
          : codexTaskFailureCode(errorMessage),
        ...(summary ? { terminalErrorSummary: summary } : {}),
      };
    }
    case 'aborted':
      return { terminalStatus: 'ambiguous', terminalErrorCode: 'pi_turn_aborted' };
  }
}

export interface PiDrainResult {
  events: PiBridgeEvent[];
  newOffset: number;
  pendingTail: string;
}

/** Pi's own name for a cwd's session directory — a mirror of pi-coding-agent's
 *  `getDefaultSessionDirPath` (core/session-manager.js, verified on 1.3.0 and
 *  unchanged since 0.8x): `--` + the resolved path without its leading
 *  separator, every `/`, `\` and `:` turned into `-`, + `--`. So `/root` is
 *  `--root--` and `/root/iserver/x` is `--root-iserver-x--`.
 *
 *  It has to be Pi's exact rule, not a look-alike: Pi's `--session-id` lookup
 *  (main.js findLocalSessionByExactId → SessionManager.findById) searches ONLY
 *  this directory, and when it finds nothing there it creates a NEW session
 *  file with the same id here instead of reopening the one under another cwd.
 *  The bridge therefore has to follow the same directory, or it pins a file Pi
 *  will never write again. */
export function piSessionDirName(cwd: string): string {
  return `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

/** The spellings of `cwd` Pi may have used. Pi derives its directory from
 *  `process.cwd()`, which the kernel reports with symlinks resolved, while the
 *  configured working dir may go through a symlink — keep both. */
function piCwdVariants(cwd: string): string[] {
  const expanded = cwd === '~' ? homedir() : cwd.startsWith('~/') ? join(homedir(), cwd.slice(2)) : cwd;
  const variants = [resolve(expanded)];
  try {
    const real = realpathSync(expanded);
    if (!variants.includes(real)) variants.push(real);
  } catch { /* the directory may already be gone */ }
  return variants;
}

const O_NONBLOCK_FLAG = process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0);
const O_NOFOLLOW_FLAG = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0);

const PI_SETTINGS_MAX_BYTES = 1024 * 1024;
const PI_STATE_FILE_MAX_BYTES = 64 * 1024;
const PI_PREVIOUS_DIR_MAX_BYTES = 16 * 1024;
const PI_NATIVE_TREE_MAX_DEPTH = 12;
const PI_NATIVE_TREE_MAX_ENTRIES = 10_000;
const PI_MAX_ADOPT_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
const PI_IO_CHUNK_BYTES = 64 * 1024;
const PI_DRAIN_MAX_BYTES_PER_CALL = 8 * 1024 * 1024;
const PI_DRAIN_MAX_LINE_BYTES = 4 * 1024 * 1024;
const PI_DRAIN_MAX_PENDING_TAIL_BYTES = 64 * 1024;
const PI_HELD_ERROR_TEXT_MAX_CHARS = 16 * 1024;
const PI_HELD_ERROR_MESSAGE_MAX_CHARS = 16 * 1024;

/** Open a single non-blocking descriptor, verify it refers to a regular file
 *  within `maxBytes`, and read it to EOF in bounded chunks so FIFOs, devices,
 *  oversized files, short reads, and (when `noFollow` is set) symlinks fail
 *  closed without blocking the event loop or exhausting memory. */
function readBoundedRegularFileUtf8(
  path: string,
  maxBytes: number,
  opts?: { noFollow?: boolean },
): string | undefined {
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | O_NONBLOCK_FLAG | (opts?.noFollow ? O_NOFOLLOW_FLAG : 0);
    fd = openSync(path, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    const chunkSize = Math.min(PI_IO_CHUNK_BYTES, maxBytes + 1);
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const toRead = Math.min(chunkSize, maxBytes - total + 1);
      const n = readSync(fd, buf, 0, toRead, total);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return undefined;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const combined = chunks.length === 0
      ? Buffer.alloc(0)
      : chunks.length === 1
        ? chunks[0]
        : Buffer.concat(chunks, total);
    return combined.toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Verify via a single non-blocking descriptor that `path` resolves to a
 *  readable regular file (rejecting FIFOs, directories, devices, and dangling
 *  symlinks without blocking the event loop). */
function isReadableRegularFile(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | O_NONBLOCK_FLAG);
    return fstatSync(fd).isFile();
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Read only bounded regular settings files. A project may supply .pi/settings.json. */
function configuredSessionDir(file: string): string | undefined {
  const raw = readBoundedRegularFileUtf8(file, PI_SETTINGS_MAX_BYTES, { noFollow: false });
  if (raw === undefined) return undefined;
  try {
    const dir = JSON.parse(raw.replace(/^\uFEFF/, '')).sessionDir;
    return typeof dir === 'string' && dir ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** Pi's effective agent profile for a session. A relative override needs the
 *  session cwd; without it there is no trustworthy identity to read models.json
 *  from, so callers must fail closed instead of using the daemon cwd. */
export function piCodingAgentDir(env: NodeJS.ProcessEnv, cwd?: string): string | undefined {
  const configured = env.PI_CODING_AGENT_DIR;
  if (cwd === undefined && configured && !isAbsolute(configured)
    && configured !== '~' && !configured.startsWith('~/') && !configured.startsWith('file://')) {
    return undefined;
  }
  const home = env.HOME || homedir();
  const actualCwd = cwd ? piCwdVariants(cwd).at(-1)! : process.cwd();
  const absolute = (path: string) => {
    if (path === '~') return home;
    if (path.startsWith('~/')) return join(home, path.slice(2));
    if (path.startsWith('file://')) return fileURLToPath(path);
    return resolve(actualCwd, path);
  };
  return absolute(configured || join(home, '.pi', 'agent'));
}

/** Mirror Pi's directory choice for an unsandboxed profile. The worker passes
 *  its own --session-dir separately when a managed sandbox takes precedence. */
export function piProfileTranscriptDir(env: NodeJS.ProcessEnv, cwd: string, readProjectSettings = true): string | undefined {
  const home = env.HOME || homedir();
  const actualCwd = piCwdVariants(cwd).at(-1)!;
  const absolute = (path: string) => {
    if (path === '~') return home;
    if (path.startsWith('~/')) return join(home, path.slice(2));
    if (path.startsWith('file://')) return fileURLToPath(path);
    return resolve(actualCwd, path);
  };
  const profile = absolute(env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'));
  const exact = env.PI_CODING_AGENT_SESSION_DIR
    || (readProjectSettings && configuredSessionDir(join(actualCwd, '.pi', 'settings.json')))
    || configuredSessionDir(join(profile, 'settings.json'));
  // A stock home with no env override and no settings sessionDir keeps the
  // pre-profile lookup (cwd buckets + tree-walk safety net): returning the
  // default bucket here would narrow that lookup to one directory. But a
  // sessionDir in a project/profile settings.json applies even with no env
  // override (Pi's startup SettingsManager loads it regardless of HOME), so
  // the early return must run only after those files were checked.
  if (!exact && !env.PI_CODING_AGENT_DIR && !env.PI_CODING_AGENT_SESSION_DIR && home === homedir()) return undefined;
  return exact ? absolute(exact) : join(profile, 'sessions', piSessionDirName(actualCwd));
}

export function piPreviousTranscriptDir(dataDir: string, sessionId: string): string | undefined {
  if (!SESSION_UUID_RE.test(sessionId)) return undefined;
  const raw = readBoundedRegularFileUtf8(
    join(dataDir, 'sessions', sessionId + '.pi-transcript-dir'),
    PI_PREVIOUS_DIR_MAX_BYTES,
    { noFollow: true },
  );
  if (raw === undefined) return undefined;
  try {
    const saved: unknown = JSON.parse(raw);
    return typeof saved === 'string' && isAbsolute(saved) ? saved : undefined;
  } catch { return undefined; }
}

/** Reattaching a worker leaves the live Pi process and its original profile
 *  in place. Only custom launches need a record. A missing record retains
 *  the default lookup used before profile-aware workers. A cold scratch launch
 *  has no host profile directory by construction; its undefined must not erase
 *  the earlier launch's record needed by a later oncall resume. */
export function piPersistentTranscriptDir(
  dataDir: string, sessionId: string, dir: string | undefined, reattach: boolean, scratch = false,
): string | undefined {
  if (!SESSION_UUID_RE.test(sessionId)) return dir;
  // A warm scratch reattach only reads below, preserving its existing lookup.
  // A cold scratch generation must leave the previous host launch record alone.
  if (scratch && !reattach) return dir;
  if (reattach) return piPreviousTranscriptDir(dataDir, sessionId);
  const file = join(dataDir, 'sessions', sessionId + '.pi-transcript-dir');
  if (!dir) {
    rmSync(file, { force: true });
    return undefined;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic0600(file, JSON.stringify(dir));
  return dir;
}

/** Pi's own cap on how far it scans for a session header (session-manager.js
 *  MAX_SESSION_HEADER_SCAN_BYTES); beyond it Pi does not treat the file as a
 *  session either. */
const PI_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;

/** `cwd` recorded in a transcript's session header (its first line), or
 *  undefined when the header is unreadable or predates the field. Reads up to
 *  the first newline only: a long session's transcript runs to megabytes. */
function piTranscriptHeaderCwd(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | O_NONBLOCK_FLAG);
    if (!fstatSync(fd).isFile()) return undefined;
    const buf = Buffer.alloc(64 * 1024);
    const chunks: Buffer[] = [];
    let scanned = 0;
    while (scanned < PI_SESSION_HEADER_SCAN_BYTES) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, PI_SESSION_HEADER_SCAN_BYTES - scanned), scanned);
      if (n === 0) break;
      const newline = buf.subarray(0, n).indexOf(0x0a);
      chunks.push(Buffer.from(buf.subarray(0, newline === -1 ? n : newline)));
      scanned += n;
      if (newline !== -1) break;
    }
    const header = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return header?.type === 'session' && typeof header.cwd === 'string' ? header.cwd : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function piSessionIdFromPath(path: string): string | undefined {
  const m = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(path);
  return m ? m[1] : undefined;
}

export const PI_SESSION_STATE_FILENAME = 'pi-active-session.json';

export interface PiActiveSessionState {
  sessionId: string;
  sessionFile?: string;
  /** Byte size captured by the extension at session_start, before its own
   *  declaration marker and any subsequent turn. */
  sessionFileOffset?: number;
  reason?: string;
  updatedAtMs?: number;
}

export function piSessionStateFilePath(sessionScratchDir: string): string {
  // Canonicalize the existing parent directory so a symlinked alias (such as
  // Linux `/tmp/bm<uid>/<hash>` -> `~/.cache/botmux/session-tmp/...` or macOS
  // `/tmp` -> `/private/tmp`) maps to the exact same path on both the host and
  // inside Linux scratch bwrap even before `pi-active-session.json` exists.
  return join(canonicalPiPath(sessionScratchDir), PI_SESSION_STATE_FILENAME);
}

export function clearPiSessionStateFile(stateFile: string): void {
  try { rmSync(stateFile, { force: true }); } catch { /* ignore */ }
}

/** Parse the active-session pointer written by `pi-turn-boundary-extension` on
 *  every `session_start` (startup, /new, /resume, /fork, /clone, /import). */
export function readPiSessionStateFile(stateFile: string): PiActiveSessionState | undefined {
  const raw = readBoundedRegularFileUtf8(stateFile, PI_STATE_FILE_MAX_BYTES, { noFollow: true });
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
  if (!SESSION_UUID_RE.test(sessionId)) return undefined;
  const sessionFile = typeof record.sessionFile === 'string' && isAbsolute(record.sessionFile)
    ? record.sessionFile
    : undefined;
  const sessionFileOffset = typeof record.sessionFileOffset === 'number'
    && Number.isSafeInteger(record.sessionFileOffset) && record.sessionFileOffset >= 0
    ? record.sessionFileOffset
    : undefined;
  const reason = typeof record.reason === 'string' && record.reason.trim()
    ? record.reason.trim()
    : undefined;
  const updatedAtMs = typeof record.updatedAtMs === 'number' && Number.isFinite(record.updatedAtMs)
    ? record.updatedAtMs
    : undefined;
  return {
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
    ...(sessionFileOffset !== undefined ? { sessionFileOffset } : {}),
    ...(reason ? { reason } : {}),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  };
}

function canonicalPiPath(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

function defaultSamePiFile(a: string, b: string): boolean {
  return a === b || canonicalPiPath(a) === canonicalPiPath(b);
}

export interface PiSessionRotationInput {
  observed: PiActiveSessionState | undefined;
  boundPath: string | undefined;
  pendingSessionId: string | undefined;
  pendingSessionFile: string | undefined;
  pendingAttachMode?: 'fresh-empty' | 'baseline-existing';
  pendingSessionOffset?: number;
  resumeTargetSessionId: string | undefined;
  adopted: boolean;
  /** On a cold spawn (including a predicted-reattach downgrade), ignore any
   *  pre-spawn state file whose `updatedAtMs` predates this spawn. */
  minUpdatedAtMs?: number;
  /** True when the current Pi process was launched with `resume: true`, so an
   *  unbound `reason: 'startup'` late attach baselines existing history rather
   *  than replaying it from offset 0. */
  isResumedSpawn?: boolean;
  /** True when an unstarted live Lark turn is already waiting in the queue. */
  hasPendingTurn?: boolean;
  mapSessionFile?: (path: string) => string;
  fileExists?: (path: string) => boolean;
  sameFile?: (a: string, b: string) => boolean;
  resolveBySessionId: (sessionId: string) => string | undefined;
}

export type PiSessionRotationAction =
  | { kind: 'noop'; persistSessionId?: string }
  | {
      kind: 'attach-or-rotate';
      sessionId: string;
      path: string;
      attachMode: 'fresh-empty' | 'baseline-existing';
      /** Exact session_start byte boundary for fresh-empty; 0 is a new session. */
      fromOffset?: number;
      detachCurrent: boolean;
      persistSessionId?: string;
    }
  | {
      kind: 'wait-pending';
      sessionId: string;
      pendingSessionFile?: string;
      /** Retain the decision while the file is absent so generic late attach
       *  cannot degrade an existing-history resume to fresh-empty(0). */
      attachMode: 'fresh-empty' | 'baseline-existing';
      fromOffset?: number;
      detachCurrent: boolean;
      persistSessionId?: string;
    };

/** Pure decision for following Pi's in-process session switches (/new, /resume,
 *  /fork, /clone, /import) reported through `pi-active-session.json`.
 *
 *  - `/new` starts an empty conversation whose JSONL is created lazily on the
 *    first user message: detach the retired file immediately, hold the new
 *    session id/path pending, and attach with `'fresh-empty'` once it lands so
 *    even a message sent right after `/new` is captured from offset 0.
 *  - `/resume` and `/fork` point at an existing conversation with history. When
 *    the extension captured its byte size at `session_start`, attach from that
 *    exact offset: old turns stay hidden while a pending post-start turn is not
 *    swallowed by an EOF baseline. Older state without an offset keeps the
 *    conservative `'baseline-existing'` fallback.
 *  - The same mode/offset is retained through `wait-pending`, so a file that
 *    appears before the generic late-attach branch cannot replay old history.
 *  - `persistSessionId` is requested whenever a managed session's active UUID
 *    differs from its current resume target, so restarts resume the latest
 *    session (even across an empty `/new` or a `/resume` back to an older id). */
export function decidePiSessionRotation(input: PiSessionRotationInput): PiSessionRotationAction {
  const { observed } = input;
  if (!observed) return { kind: 'noop' };
  if (input.minUpdatedAtMs !== undefined
    && observed.updatedAtMs !== undefined
    && observed.updatedAtMs < input.minUpdatedAtMs) {
    return { kind: 'noop' };
  }

  const fileExists = input.fileExists ?? existsSync;
  const sameFile = input.sameFile ?? defaultSamePiFile;
  const observedId = observed.sessionId;
  const mappedFile = observed.sessionFile
    ? (input.mapSessionFile ? input.mapSessionFile(observed.sessionFile) : observed.sessionFile)
    : undefined;
  const persistSessionId = !input.adopted
    && observedId.toLowerCase() !== input.resumeTargetSessionId?.toLowerCase()
    ? observedId
    : undefined;

  if (input.boundPath) {
    const boundSid = piSessionIdFromPath(input.boundPath);
    const sameSid = !!boundSid && boundSid.toLowerCase() === observedId.toLowerCase();
    if (mappedFile && sameFile(input.boundPath, mappedFile)) {
      return { kind: 'noop', ...(persistSessionId ? { persistSessionId } : {}) };
    }
    if (!mappedFile && sameSid) {
      return { kind: 'noop', ...(persistSessionId ? { persistSessionId } : {}) };
    }
    if (sameSid && mappedFile && !fileExists(mappedFile)
      && (observed.reason === 'startup' || observed.reason === 'reload')) {
      return { kind: 'noop', ...(persistSessionId ? { persistSessionId } : {}) };
    }
  }

  const targetPath = (mappedFile && fileExists(mappedFile) ? mappedFile : undefined)
    ?? input.resolveBySessionId(observedId);
  if (targetPath && input.boundPath && sameFile(input.boundPath, targetPath)) {
    return { kind: 'noop', ...(persistSessionId ? { persistSessionId } : {}) };
  }

  const isExistingTargetReason = observed.reason === 'resume'
    || observed.reason === 'fork'
    || observed.reason === 'clone'
    || observed.reason === 'import';
  const isResumedStartupLateAttach = (observed.reason === 'startup' || observed.reason === 'reload')
    && input.isResumedSpawn === true
    && !input.boundPath
    && input.hasPendingTurn !== true;
  const isResumedStartupWithOffset = (observed.reason === 'startup' || observed.reason === 'reload')
    && input.isResumedSpawn === true
    && !input.boundPath;
  const useSessionStartOffset = observed.sessionFileOffset !== undefined
    && (isExistingTargetReason || isResumedStartupWithOffset);
  const attachMode: 'fresh-empty' | 'baseline-existing' = useSessionStartOffset
    ? 'fresh-empty'
    : isExistingTargetReason || isResumedStartupLateAttach
      ? 'baseline-existing'
      : 'fresh-empty';
  const fromOffset = useSessionStartOffset ? observed.sessionFileOffset : undefined;

  if (targetPath) {
    return {
      kind: 'attach-or-rotate',
      sessionId: observedId,
      path: targetPath,
      attachMode,
      ...(fromOffset !== undefined ? { fromOffset } : {}),
      detachCurrent: !!input.boundPath,
      ...(persistSessionId ? { persistSessionId } : {}),
    };
  }

  const alreadyWaitingSame = !input.boundPath
    && input.pendingSessionId?.toLowerCase() === observedId.toLowerCase()
    && (mappedFile === input.pendingSessionFile
      || (!!mappedFile && !!input.pendingSessionFile && sameFile(mappedFile, input.pendingSessionFile)))
    && input.pendingAttachMode === attachMode
    && input.pendingSessionOffset === fromOffset;
  if (alreadyWaitingSame) {
    return { kind: 'noop', ...(persistSessionId ? { persistSessionId } : {}) };
  }

  return {
    kind: 'wait-pending',
    sessionId: observedId,
    ...(mappedFile ? { pendingSessionFile: mappedFile } : {}),
    attachMode,
    ...(fromOffset !== undefined ? { fromOffset } : {}),
    detachCurrent: !!input.boundPath,
    ...(persistSessionId ? { persistSessionId } : {}),
  };
}

function matchPiTranscriptPath(target: string): { path: string; cliSessionId: string } | undefined {
  if (!target.endsWith('.jsonl')) return undefined;
  if (!target.includes('/.pi/agent/sessions/')) return undefined;
  const sid = piSessionIdFromPath(target);
  if (!sid) return undefined;
  return { path: target, cliSessionId: sid };
}

/** Text blocks of an array `content`; a bare-string content has no blocks. */
function joinTextContent(content: unknown): string {
  return Array.isArray(content) ? messageContentText(content) : '';
}

/** True when an assistant message contains a tool call. Pi's agent loop keeps a
 *  turn RUNNING whenever the assistant message carries tool calls — including a
 *  `length` (token-cap) message, whose truncated calls it fails and then loops
 *  again (failToolCallsFromTruncatedMessage → terminate:false). Only a terminal
 *  stopReason on a message WITHOUT tool calls actually ends the turn. */
const hasToolCall = contentHasToolCall;

/** Pi persists complete assistant messages before executing their tools and
 * toolResult messages after execution. Reading both on the existing transcript
 * cursor covers fresh, resumed and adopted sessions without a second watcher.
 * Only display blocks are forwarded: signatures, images and result details
 * stay in the transcript. Final answer text belongs to the reply channel. */
function piCotEntries(message: Record<string, unknown>, includeText: boolean): CodexCotEntry[] {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  if (message.role === 'toolResult') {
    if (typeof message.toolCallId !== 'string' || !message.toolCallId.trim()) return [];
    const result = joinTextContent(content);
    return [{
      kind: 'tool_result', id: message.toolCallId,
      result: result.length > 800 ? `${result.slice(0, 800)}…` : result,
    }];
  }
  if (message.role !== 'assistant') return [];
  const entries: CodexCotEntry[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' && block.redacted !== true && typeof block.thinking === 'string') {
      if (block.thinking.trim()) entries.push({ kind: 'thinking', text: block.thinking });
    } else if (block.type === 'text' && includeText && typeof block.text === 'string') {
      if (block.text.trim()) entries.push({ kind: 'text', text: block.text });
    } else if (block.type === 'toolCall') {
      if (typeof block.id !== 'string' || !block.id.trim()
        || typeof block.name !== 'string' || !block.name.trim()) continue;
      const input: unknown = block.arguments;
      // Malformed/truncated arguments must not break the final-answer bridge.
      let args = '';
      try { args = JSON.stringify(input) ?? ''; } catch { /* display without arguments */ }
      const subject = boundSubjectForTransport(subjectFromInputObject(input));
      const maxArgsChars = isCodemodeToolName(block.name) ? 2_400 : 600;
      entries.push({
        kind: 'tool_call', id: block.id, name: block.name,
        args: args.length > maxArgsChars ? `${args.slice(0, maxArgsChars)}…` : args,
        ...(subject ? { subject } : {}),
      });
    }
  }
  return entries;
}

/** Transcript Pi writes for `cliSessionId` when it runs in `cwd`.
 *
 *  With `cwd`, this answers the question Pi itself answers on `--session-id`:
 *  the file in that cwd's session directory, or nothing yet. "Nothing" is a
 *  real answer, not a miss to paper over — when a session is resumed in a
 *  different cwd (its worktree was deleted, `/cd`, a recovery card), Pi starts
 *  a fresh file with the same id in the new directory a moment after launch.
 *  The bridge must wait for that file (the worker's late-attach poller reads it
 *  from offset 0) rather than pin the old one: the old one is complete and Pi
 *  never appends to it again, so every later turn would expire unread and its
 *  final would never reach Lark.
 *
 *  The tree walk below stays as a safety net for layouts this mirror does not
 *  reproduce, but with `cwd` it only accepts a file whose session header names
 *  that same cwd. Without `cwd` (no working dir known) it keeps the historical
 *  first-match behaviour.
 *
 *  `sessionsRoot` is injectable for tests only. */
export function findPiTranscriptBySessionId(
  cliSessionId: string,
  cwd?: string,
  sessionsRoot: string = PI_SESSIONS_ROOT,
  nativeSessionDir?: string,
  /** Botmux session id that keys `botmux/<adapterSessionId>` when `cliSessionId`
   *  has rotated (e.g. after `/new`). Defaults to `cliSessionId`. */
  adapterSessionId?: string,
): string | undefined {
  if (!cliSessionId || !SESSION_UUID_RE.test(cliSessionId)) return undefined;
  const cwds = cwd ? piCwdVariants(cwd) : [];
  // Once the session has its own dir, Pi only ever reads and writes there
  // (see piBotmuxSessionTranscript): look nowhere else, or a stale copy in a
  // native bucket pins the bridge to a file Pi will not write again. No match
  // for this cwd yet = Pi has not written this cwd's file; wait for it.
  const botmuxDirKey = adapterSessionId && SESSION_UUID_RE.test(adapterSessionId)
    ? adapterSessionId
    : cliSessionId;
  if (piSessionUsesBotmuxDir(botmuxDirKey, sessionsRoot)) {
    return piBotmuxSessionTranscript(botmuxDirKey, sessionsRoot, cwds, cliSessionId);
  }
  if (nativeSessionDir) return piTranscriptInDir(nativeSessionDir, cliSessionId, cwds);
  return findPiNativeTranscript(cliSessionId, cwds, sessionsRoot);
}

/** Pi's native layout: cwd buckets first, then a cwd-checked walk of the tree. */
function findPiNativeTranscript(cliSessionId: string, cwds: string[], sessionsRoot: string): string | undefined {
  const suffix = `_${cliSessionId}.jsonl`;
  for (const variant of cwds) {
    const dir = join(sessionsRoot, piSessionDirName(variant));
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    const candidates = entries
      .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(suffix))
      .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const entry of candidates) {
      const full = join(dir, entry.name);
      if (isReadableRegularFile(full)) return full;
    }
  }
  let rootStat: Stats;
  try { rootStat = statSync(sessionsRoot); } catch { return undefined; }
  if (!rootStat.isDirectory()) return undefined;

  const visitedDirs = new Set<string>([`${rootStat.dev}:${rootStat.ino}`]);
  const stack: Array<{ dir: string; depth: number }> = [{ dir: sessionsRoot, depth: 0 }];
  let visitedEntries = 0;

  while (stack.length > 0 && visitedEntries < PI_NATIVE_TREE_MAX_ENTRIES) {
    const { dir, depth } = stack.pop()!;
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (++visitedEntries > PI_NATIVE_TREE_MAX_ENTRIES) return undefined;
      const full = join(dir, entry.name);
      // Never recurse through symlinked directories (prevents symlink loops
      // such as `ln -s .. loop` or escapes into `/` from hanging discovery).
      if (entry.isDirectory()) {
        if (depth >= PI_NATIVE_TREE_MAX_DEPTH) continue;
        let st: Stats;
        try { st = lstatSync(full); } catch { continue; }
        if (!st.isDirectory()) continue;
        const dirKey = `${st.dev}:${st.ino}`;
        if (visitedDirs.has(dirKey)) continue;
        visitedDirs.add(dirKey);
        stack.push({ dir: full, depth: depth + 1 });
      } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(suffix)) {
        if (!isReadableRegularFile(full)) continue;
        if (cwds.length === 0) return full;
        const headerCwd = piTranscriptHeaderCwd(full);
        // A header that names a different cwd is the stale transcript of an
        // earlier run elsewhere. One without a cwd is unknown, not foreign.
        if (headerCwd === undefined || cwds.includes(resolve(headerCwd))) return full;
      }
    }
  }
  return undefined;
}

/** `<sessionsRoot>/botmux/<sessionId>`: the transcript dir of one session
 *  under the file sandbox (the shared tree around it is masked there). */
export function piBotmuxSessionDirIn(sessionsRoot: string, sessionId: string): string {
  return join(sessionsRoot, 'botmux', sessionId);
}

/** The session already keeps its transcripts in its own dir (any Pi session
 *  JSONL there, whatever its cwd or post-`/new` session UUID): from then on Pi
 *  is always given that `--session-dir`. */
export function piSessionUsesBotmuxDir(
  sessionId: string,
  sessionsRoot: string = PI_SESSIONS_ROOT,
): boolean {
  if (!sessionId || !SESSION_UUID_RE.test(sessionId)) return false;
  const dir = piBotmuxSessionDirIn(sessionsRoot, sessionId);
  let entries: { isFile(): boolean; isSymbolicLink(): boolean; name: string | Buffer }[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const name = String(entry.name);
    if (!piSessionIdFromPath(name)) continue;
    if (!entry.isSymbolicLink()) return true;
    // A symlink must prove its target is a readable session file so a dangling
    // link cannot make a session look managed by the own-dir layout.
    if (piTranscriptHeaderCwd(join(dir, name)) !== undefined) return true;
  }
  return false;
}

/** The session's transcript in its own dir, if it has one. Once a session has
 *  run sandboxed, that dir is where its history is, sandbox on or off: Pi only
 *  looks up `--session-id` inside its `--session-dir`. */
export function piBotmuxSessionTranscript(
  sessionId: string,
  sessionsRoot: string = PI_SESSIONS_ROOT,
  /** Resolved cwd variants. Pi keeps one file per cwd in the dir (a `/cd`
   *  starts a new one), so a file naming another cwd is not this run's. */
  cwds: readonly string[] = [],
  /** Active native Pi session id when rotated away from `sessionId` (e.g. `/new`). */
  cliSessionId?: string,
): string | undefined {
  if (!sessionId || !SESSION_UUID_RE.test(sessionId)) return undefined;
  const targetId = cliSessionId && SESSION_UUID_RE.test(cliSessionId) ? cliSessionId : sessionId;
  return piTranscriptInDir(piBotmuxSessionDirIn(sessionsRoot, sessionId), targetId, cwds);
}

function piTranscriptInDir(dir: string, sessionId: string, cwds: readonly string[]): string | undefined {
  let names: string[];
  const symlinks = new Set<string>();
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isFile() || e.isSymbolicLink())
      .map(e => {
        if (e.isSymbolicLink()) symlinks.add(e.name);
        return e.name;
      });
  } catch { return undefined; }
  const name = names
    .filter(n => n.endsWith(`_${sessionId}.jsonl`))
    .sort()
    .reverse()
    .find(n => {
      // Keep the historical cheap any-regular-file probe when no cwd is known.
      // A symlink must instead prove that its target is a readable session, so
      // a dangling link cannot make a session look managed by the own-dir layout.
      if (cwds.length === 0 && !symlinks.has(n)) return true;
      const headerCwd = piTranscriptHeaderCwd(join(dir, n));
      if (headerCwd === undefined) return false;
      // Strict, as Pi is when it looks a session up inside --session-dir: a
      // file without a cwd header is one Pi would skip, so the bridge must too.
      return cwds.length === 0 || cwds.includes(resolve(headerCwd));
    });
  return name ? join(dir, name) : undefined;
}

/**
 * Before a sandboxed resume: copy the session's transcript from Pi's native
 * cwd bucket into its own dir, so `--session-dir` resumes the conversation the
 * session had before the sandbox was turned on instead of silently starting a
 * new one. Copy, not move: the original stays where an unsandboxed Pi (or a
 * user) would look for it; the bridge prefers the own dir from now on.
 */
export function adoptPiTranscriptIntoBotmuxDir(
  sessionId: string,
  cwd: string | undefined,
  sessionsRoot: string = PI_SESSIONS_ROOT,
  nativeSessionDir?: string,
  previousSessionDir?: string,
  cliSessionId?: string,
): { status: 'copied'; from: string; to: string } | { status: 'skipped'; reason: 'already-own' | 'not-found' } {
  if (!sessionId || !SESSION_UUID_RE.test(sessionId)) return { status: 'skipped', reason: 'not-found' };
  const cwds = cwd ? piCwdVariants(cwd) : [];
  const targetId = cliSessionId && SESSION_UUID_RE.test(cliSessionId) ? cliSessionId : sessionId;
  // Per cwd, as Pi resumes per cwd: a session that moved dirs may have history
  // for this cwd only in the native bucket even though its own dir has another.
  if (piBotmuxSessionTranscript(sessionId, sessionsRoot, cwds, targetId)) return { status: 'skipped', reason: 'already-own' };
  // Native buckets only: the own-dir lookup above already came up empty.
  // On a sandbox switch the old pane may have used a project sessionDir.
  // Recover its recorded launch directory without reading project settings
  // on behalf of the sandbox. A /cd can require the new cwd's native bucket.
  const previous = previousSessionDir && piTranscriptInDir(previousSessionDir, targetId, cwds);
  const from = previous || (nativeSessionDir
    ? piTranscriptInDir(nativeSessionDir, targetId, cwds)
    : findPiNativeTranscript(targetId, cwds, sessionsRoot));
  if (!from) return { status: 'skipped', reason: 'not-found' };
  const dir = piBotmuxSessionDirIn(sessionsRoot, sessionId);
  const to = join(dir, basename(from));
  // Never leave a half copy behind: it would read as "already adopted" next
  // time and orphan the real history. Open source non-blocking + verify regular
  // file and size cap, and write into an exclusive 0600 temp file so FIFOs and
  // pre-planted temp symlinks cannot block or redirect the copy.
  let srcFd: number | undefined;
  let dstFd: number | undefined;
  let tmp: string | undefined;
  try {
    srcFd = openSync(from, constants.O_RDONLY | O_NONBLOCK_FLAG);
    const stat = fstatSync(srcFd);
    if (!stat.isFile() || stat.size > PI_MAX_ADOPT_TRANSCRIPT_BYTES) {
      return { status: 'skipped', reason: 'not-found' };
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tmp = join(dir, `.${basename(to)}.${process.pid}.${randomUUID()}.tmp`);
    dstFd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW_FLAG,
      0o600,
    );
    const buf = Buffer.allocUnsafe(PI_IO_CHUNK_BYTES);
    let copied = 0;
    while (true) {
      const n = readSync(srcFd, buf, 0, buf.length, copied);
      if (n <= 0) break;
      copied += n;
      if (copied > PI_MAX_ADOPT_TRANSCRIPT_BYTES) {
        throw new Error(`Pi transcript exceeds maximum adoptable size (${PI_MAX_ADOPT_TRANSCRIPT_BYTES} bytes)`);
      }
      let written = 0;
      while (written < n) {
        written += writeSync(dstFd, buf, written, n - written);
      }
    }
    closeSync(dstFd);
    dstFd = undefined;
    closeSync(srcFd);
    srcFd = undefined;
    renameSync(tmp, to);
    tmp = undefined;
  } finally {
    if (dstFd !== undefined) {
      try { closeSync(dstFd); } catch { /* ignore */ }
    }
    if (srcFd !== undefined) {
      try { closeSync(srcFd); } catch { /* ignore */ }
    }
    if (tmp !== undefined) {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
  return { status: 'copied', from, to };
}

export function findPiTranscriptByPid(pid: number): { path: string; cliSessionId: string } | undefined {
  const targets = listProcessOpenFiles(pid);
  if (!targets) return undefined;
  for (const target of targets) {
    const hit = matchPiTranscriptPath(target);
    if (hit) return hit;
  }
  return undefined;
}

/** How long a held error may wait for its turn-boundary marker before the
 *  reader gives up and reports it anyway.
 *
 *  The marker can legitimately never arrive: Pi was SIGKILLed mid-retry, the
 *  extension failed to load, or the session predates it. Waiting forever would
 *  turn a real outage into silence — strictly worse than today's false alarms,
 *  because the user would never learn the turn died. So the hold is bounded.
 *
 *  Sized from the real distribution: across 231 local sessions, an error record
 *  that was followed by the same turn continuing saw the next record within
 *  18.8s at p50, 90.3s at p95 and 165.6s at the maximum. 300s clears that
 *  maximum with room to spare, so a recovering turn is never reported early;
 *  a genuinely dead turn is reported late rather than never. The clock only
 *  covers that gap: the first later assistant record of the turn drops the
 *  hold (see drainPiTranscript), so a recovery that keeps working for an hour
 *  is not mistaken for a turn that went quiet. The flip side: a turn that
 *  recovers and is THEN killed without a marker gets no failure from this
 *  reader — the same as a turn killed before any error record. The hold is
 *  evidence about one failed request, not a liveness probe for the process.
 *
 *  The distribution above predates Pi recording its retries. Since it does
 *  (a `context_edit` right after the error, see `retrying` below), a retried
 *  request can hang far longer: across 229 recorded retries in local sessions
 *  the next record came 83.6s later at p50, 1194.7s at p95 and 3602.7s at the
 *  maximum (a provider stream that idled out after an hour), 31 of them past
 *  300s. A retry Pi has recorded is therefore never released by this clock;
 *  it only covers errors Pi did not say it would retry. */
export const PI_TURN_BOUNDARY_TIMEOUT_MS = 300_000;

/** Per-transcript state that must survive across drain calls: a turn's records
 *  routinely straddle two reads (the poller fires every second, Pi appends
 *  whenever it likes). Keyed by transcript path and bounded, mirroring
 *  `traexPendingAgentCache`. */
interface PiPendingTurnState {
  /** Newest `stopReason:"error"` record of the turn currently in flight, held
   *  until we learn whether the turn recovered or really failed.
   *  `heldSinceMs` is the drain clock at which the hold started (set on the
   *  first drain that observes it, not on the record's own timestamp). */
  error?: {
    uuid: string;
    /** Pi's own id of the error record, which its retry `context_edit` names. */
    entryId?: string;
    timestampMs: number;
    text: string;
    errorMessage?: string;
    heldSinceMs?: number;
    /** Pi recorded that it is retrying this request (see the `context_edit`
     *  branch of drainPiTranscript): the turn is still running, so neither the
     *  timeout nor a steered user record may report it. */
    retrying?: boolean;
    /** Opening user message entry id captured for this turn, if present. */
    nativeTurnId?: string;
  };
  /** True once a user message has opened the currently unsettled turn, even if
   *  that opening user record lacked an `id`. Prevents a subsequent mid-turn
   *  steer record's `id` from being mistaken for the turn's opening id. */
  turnOpen?: boolean;
  /** Opening user message entry id for the currently unsettled turn. Set on the
   *  first user entry and preserved across mid-turn retries and steers until an
   *  assistant_final or turn-boundary marker closes the turn. */
  openingUserEntryId?: string;
  /** Sticky: set once ANY turn-boundary marker is seen on this transcript.
   *  Proves the boundary extension is live for this session, after which the
   *  marker — not a user record — owns the release decision. See the
   *  `role === 'user'` branch for why that matters (steer). */
  markerSeen?: boolean;
  /** Exact byte offset at which an oversized JSONL line is still being
   *  discarded across chunked drains until its terminating newline arrives. */
  discardingAtOffset?: number;
}

const piPendingTurnCache = new Map<string, PiPendingTurnState>();
const PI_PENDING_TURN_CACHE_MAX = 512;

function isPiPendingTurnStateEmpty(state: PiPendingTurnState): boolean {
  return !state.error
    && !state.turnOpen
    && !state.openingUserEntryId
    && !state.markerSeen
    && state.discardingAtOffset === undefined;
}

function touchPiPendingTurnState(path: string): PiPendingTurnState | undefined {
  const state = piPendingTurnCache.get(path);
  if (state) {
    piPendingTurnCache.delete(path);
    piPendingTurnCache.set(path, state);
  }
  return state;
}

function evictPiPendingTurnCacheIfNeeded(protectedPath: string): void {
  while (piPendingTurnCache.size > PI_PENDING_TURN_CACHE_MAX) {
    let victim: string | undefined;
    for (const [key, entry] of piPendingTurnCache) {
      if (key === protectedPath) continue;
      if (!entry.error && !entry.turnOpen && entry.discardingAtOffset === undefined) {
        victim = key;
        break;
      }
    }
    if (victim === undefined) {
      for (const key of piPendingTurnCache.keys()) {
        if (key !== protectedPath) {
          victim = key;
          break;
        }
      }
    }
    if (victim === undefined) break;
    piPendingTurnCache.delete(victim);
  }
}

function piPendingTurnState(path: string): PiPendingTurnState {
  let state = touchPiPendingTurnState(path);
  if (!state) {
    state = {};
    piPendingTurnCache.set(path, state);
    evictPiPendingTurnCacheIfNeeded(path);
  }
  return state;
}

function boundHeldString(value: string, maxChars: number): string {
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

type PiDrainOpenResult =
  | { kind: 'skip'; reason: 'missing' | 'unreadable'; newOffset: number }
  | { kind: 'idle'; reset: boolean; newOffset: number }
  | { kind: 'ready'; fd: number; start: number; size: number; reset: boolean };

function openPiTranscriptForDrain(path: string, fromOffset: number): PiDrainOpenResult {
  const safeOffset = Number.isFinite(fromOffset) && fromOffset > 0 ? Math.floor(fromOffset) : 0;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | O_NONBLOCK_FLAG);
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'skip', reason: 'missing', newOffset: 0 };
    }
    return { kind: 'skip', reason: 'unreadable', newOffset: safeOffset };
  }
  let stat: Stats;
  try {
    stat = fstatSync(fd);
  } catch {
    try { closeSync(fd); } catch { /* ignore */ }
    return { kind: 'skip', reason: 'unreadable', newOffset: safeOffset };
  }
  if (!stat.isFile()) {
    try { closeSync(fd); } catch { /* ignore */ }
    return { kind: 'skip', reason: 'unreadable', newOffset: safeOffset };
  }
  const size = stat.size;
  let start = safeOffset;
  let reset = false;
  if (size < start) {
    start = 0;
    reset = true;
  }
  if (size === start) {
    try { closeSync(fd); } catch { /* ignore */ }
    return { kind: 'idle', reset, newOffset: start };
  }
  return { kind: 'ready', fd, start, size, reset };
}

function boundedPendingTail(buffers: Buffer[], totalBytes: number): string {
  if (totalBytes <= 0 || buffers.length === 0) return '';
  const cap = Math.min(totalBytes, PI_DRAIN_MAX_PENDING_TAIL_BYTES);
  if (buffers.length === 1) {
    return buffers[0].subarray(0, cap).toString('utf8');
  }
  const out = Buffer.allocUnsafe(cap);
  let offset = 0;
  for (const chunk of buffers) {
    if (offset >= cap) break;
    const copyLen = Math.min(chunk.length, cap - offset);
    chunk.copy(out, offset, 0, copyLen);
    offset += copyLen;
  }
  return out.toString('utf8');
}

function streamPiTranscriptLines(
  fd: number,
  start: number,
  size: number,
  initiallyDiscarding: boolean,
  onLine: (line: string, lineStart: number) => void,
): { newOffset: number; pendingTail: string; discardingAtOffset?: number } {
  const buf = Buffer.allocUnsafe(PI_IO_CHUNK_BYTES);
  const readLimit = Math.min(size, start + PI_DRAIN_MAX_BYTES_PER_CALL);
  let nextReadOffset = start;
  let lineStartOffset = start;
  let lineBuffers: Buffer[] = [];
  let lineBytes = 0;
  let droppingOversizedLine = initiallyDiscarding;
  let reachedEof = false;

  while (nextReadOffset < readLimit) {
    const toRead = Math.min(buf.length, readLimit - nextReadOffset);
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, buf, 0, toRead, nextReadOffset);
    } catch {
      break;
    }
    if (bytesRead <= 0) {
      reachedEof = true;
      break;
    }
    nextReadOffset += bytesRead;

    let searchFrom = 0;
    let nl = buf.subarray(0, bytesRead).indexOf(0x0a);
    while (nl >= 0) {
      const segLen = nl - searchFrom;
      const totalLineBytes = lineBytes + segLen;
      if (droppingOversizedLine || totalLineBytes > PI_DRAIN_MAX_LINE_BYTES) {
        lineStartOffset += totalLineBytes + 1;
        lineBuffers = [];
        lineBytes = 0;
        droppingOversizedLine = false;
      } else {
        if (totalLineBytes > 0) {
          let lineStr: string;
          if (lineBuffers.length === 0) {
            lineStr = buf.subarray(searchFrom, nl).toString('utf8');
          } else {
            if (segLen > 0) lineBuffers.push(Buffer.from(buf.subarray(searchFrom, nl)));
            lineStr = Buffer.concat(lineBuffers, totalLineBytes).toString('utf8');
          }
          onLine(lineStr, lineStartOffset);
        }
        lineStartOffset += totalLineBytes + 1;
        lineBuffers = [];
        lineBytes = 0;
      }
      searchFrom = nl + 1;
      nl = buf.subarray(searchFrom, bytesRead).indexOf(0x0a);
      if (nl >= 0) nl += searchFrom;
    }

    if (searchFrom < bytesRead) {
      const tailLen = bytesRead - searchFrom;
      if (droppingOversizedLine) {
        lineBytes += tailLen;
      } else if (lineBytes + tailLen > PI_DRAIN_MAX_LINE_BYTES) {
        droppingOversizedLine = true;
        lineBuffers = [];
        lineBytes += tailLen;
      } else {
        lineBuffers.push(Buffer.from(buf.subarray(searchFrom, bytesRead)));
        lineBytes += tailLen;
      }
    }
  }

  if (droppingOversizedLine) {
    return {
      newOffset: nextReadOffset,
      pendingTail: '',
      discardingAtOffset: nextReadOffset,
    };
  }

  const atEof = reachedEof || nextReadOffset >= size;
  return {
    newOffset: lineStartOffset,
    pendingTail: atEof ? boundedPendingTail(lineBuffers, lineBytes) : '',
  };
}

/** Drop held state for a transcript. Exported so tests can assert a clean slate
 *  without reaching into module internals. */
export function resetPiPendingTurnState(path?: string): void {
  if (path === undefined) piPendingTurnCache.clear();
  else piPendingTurnCache.delete(path);
}

/** Record time of a session line, falling back to now when absent or bad. */
function piRecordTimestampMs(obj: any): number {
  const rawTs = obj?.timestamp ?? obj?.message?.timestamp;
  const ts = typeof rawTs === 'number' ? rawTs : typeof rawTs === 'string' ? Date.parse(rawTs) : NaN;
  return Number.isFinite(ts) ? ts : Date.now();
}

/** True when a session record is the turn-boundary marker appended by
 *  `pi-turn-boundary-extension`. Kept structural (not a cast) because the file
 *  is written by another process and may predate the extension. */
function piTurnBoundaryStopReason(obj: any): { present: boolean; lastStopReason?: string; nativeTurnId?: string } {
  if (obj?.type !== 'custom' || obj.customType !== PI_TURN_BOUNDARY_CUSTOM_TYPE) {
    return { present: false };
  }
  const raw = obj.data?.lastStopReason;
  const rawNativeTurnId = obj.data?.nativeTurnId;
  return {
    present: true,
    lastStopReason: typeof raw === 'string' ? raw : undefined,
    nativeTurnId: typeof rawNativeTurnId === 'string' && rawNativeTurnId.trim() ? rawNativeTurnId.trim() : undefined,
  };
}

/** Turn a held error into the turn's failure event and clear the hold. The one
 *  place that shape is built, so the three release paths (boundary marker, new
 *  user turn, timeout backstop) cannot drift apart. Returns [] when nothing is
 *  held, so callers can splat it unconditionally. */
function flushHeldPiError(
  state: PiPendingTurnState,
  sessionId: string | undefined,
): PiBridgeEvent[] {
  const held = state.error;
  if (!held) return [];
  state.error = undefined;
  state.turnOpen = false;
  state.openingUserEntryId = undefined;
  return [{
    uuid: held.uuid,
    timestampMs: held.timestampMs,
    kind: 'assistant_final',
    text: held.text,
    sourceSessionId: sessionId,
    ...(held.nativeTurnId ? { nativeTurnId: held.nativeTurnId } : {}),
    ...piTerminalOutcome('error', held.errorMessage),
  }];
}

/** Emit a held error whose boundary marker never arrived within
 *  `PI_TURN_BOUNDARY_TIMEOUT_MS`. Called on EVERY drain — including the
 *  no-new-bytes early return, which is precisely the shape of the case this
 *  guards (Pi died mid-turn, so the file stops growing and the marker will
 *  never be written). Anchored on the drain clock rather than the record's own
 *  timestamp so a transcript replayed from an old file cannot fire it. */
function flushPiPendingError(
  path: string,
  sessionId: string | undefined,
  nowMs: number,
): PiBridgeEvent[] {
  const state = touchPiPendingTurnState(path);
  const held = state?.error;
  if (!state || !held || held.retrying) return [];
  if (held.heldSinceMs === undefined) {
    held.heldSinceMs = nowMs;
    return [];
  }
  if (nowMs - held.heldSinceMs < PI_TURN_BOUNDARY_TIMEOUT_MS) return [];
  const flushed = flushHeldPiError(state, sessionId);
  if (isPiPendingTurnStateEmpty(state)) {
    piPendingTurnCache.delete(path);
  }
  return flushed;
}

export function drainPiTranscript(
  path: string,
  fromOffset: number,
  /** Injectable clock for the held-error timeout. Tests pass a fixed value;
   *  production uses wall clock. */
  nowMs: number = Date.now(),
): PiDrainResult {
  const step = openPiTranscriptForDrain(path, fromOffset);
  if (step.kind === 'skip') {
    if (step.reason === 'missing') piPendingTurnCache.delete(path);
    return { events: [], newOffset: step.newOffset, pendingTail: '' };
  }
  if (step.kind === 'idle') {
    if (step.reset) piPendingTurnCache.delete(path);
    return {
      events: flushPiPendingError(path, piSessionIdFromPath(path), nowMs),
      newOffset: step.newOffset,
      pendingTail: '',
    };
  }
  if (step.reset) piPendingTurnCache.delete(path);

  const sessionId = piSessionIdFromPath(path);
  const events: PiBridgeEvent[] = [];
  const pending = piPendingTurnState(path);
  const initiallyDiscarding = pending.discardingAtOffset === step.start;
  pending.discardingAtOffset = undefined;

  let scan: { newOffset: number; pendingTail: string; discardingAtOffset?: number };
  try {
    scan = streamPiTranscriptLines(step.fd, step.start, step.size, initiallyDiscarding, (line, lineStart) => {
    let obj: any;
    try { obj = JSON.parse(line); } catch { return; }

    // Turn-boundary marker (our extension). Written on Pi's `agent_settled`,
    // i.e. once no automatic retry / compaction retry / queued continuation
    // remains — so it is ordered AFTER every assistant record of the turn it
    // closes. This is the ONLY place a held error becomes a user-visible
    // failure: `lastStopReason === 'error'` means the turn really ended that
    // way; anything else means Pi recovered and the held error is dropped.
    // Input Pi accepted while busy: it is held in Pi's queue until the current
    // work ends, so its user record can be minutes away (pi-turn-boundary-extension).
    if (obj?.type === 'custom' && obj.customType === PI_INPUT_QUEUED_CUSTOM_TYPE) {
      events.push({
        uuid: `${path}:${lineStart}`,
        timestampMs: piRecordTimestampMs(obj),
        kind: 'input_queued',
        text: '',
        sourceSessionId: sessionId,
      });
      return;
    }

    const boundary = piTurnBoundaryStopReason(obj);
    if (boundary.present) {
      // Pi drains queued input before settling, so anything still waiting on
      // it at this marker was not taken up.
      events.push({
        uuid: `${path}:${lineStart}:settled`,
        timestampMs: piRecordTimestampMs(obj),
        kind: 'cli_settled',
        text: '',
        sourceSessionId: sessionId,
      });
      // One marker proves the extension is live here; from now on the marker
      // (or the backstop) resolves holds, never a bare user record. Set before
      // the branch below so the session_start announcement counts too.
      pending.markerSeen = true;
      pending.turnOpen = false;
      pending.openingUserEntryId = undefined;
      // A declaration marker (`lastStopReason: null`, written on session_start
      // — including EVERY resume, which re-fires session_start) carries no
      // verdict. It must NEVER be read as "this turn settled cleanly", or a
      // second declaration after a mid-turn crash would silently drop a held
      // error. Only a marker that actually closes a turn resolves the hold.
      if (boundary.lastStopReason === undefined) return;
      if (boundary.lastStopReason === PI_TURN_BOUNDARY_STOP_REASON_ERROR) {
        events.push(...flushHeldPiError(pending, sessionId));
      } else {
        pending.error = undefined;
      }
      return;
    }

    // Pi's record that it is retrying the held request. Before every retry —
    // automatic (pi-coding-agent `_prepareRetry`) or after an overflow
    // compaction — Pi drops the failed attempt from the model's context by
    // appending a `context_edit` that names it with `replacement: null`
    // (`_omitRecoveryAttempt`), and writes nothing of the kind when it gives
    // up. So this edit says the turn is still running, however long the retry
    // then takes.
    if (obj?.type === 'context_edit') {
      const held = pending.error;
      if (held?.entryId !== undefined && obj.targetId === held.entryId && obj.replacement === null) {
        held.retrying = true;
      }
      return;
    }

    if (obj?.type !== 'message' || !obj.message || typeof obj.message !== 'object') return;
    const rawTs = obj.timestamp ?? (obj.message as any)?.timestamp;
    const ts = typeof rawTs === 'number'
      ? rawTs
      : typeof rawTs === 'string'
        ? Date.parse(rawTs)
        : NaN;
    const timestampMs = Number.isFinite(ts) ? ts : Date.now();
    const role = obj.message.role;

    if (role === 'user') {
      const content = joinTextContent(obj.message.content);
      if (!content) return;
      // A user record can mean two very different things, and only one of them
      // ends the held error's turn:
      //
      //   • A genuinely NEW turn — the previous turn's last word was an error,
      //     so it really did fail and must be reported before this turn's
      //     events. Without this the failure is swallowed when the NEXT turn's
      //     terminal clears the hold. Measured on real transcripts: 104 error
      //     records are immediately followed by a new user record.
      //   • A STEER — input submitted while the turn was still running. Pi's
      //     retry entry point re-reads the steering queue at the TOP of the
      //     loop ("Check for steering messages at start", agent-loop.ts), so a
      //     message that lands during the retry backoff (2s/4s/8s, up to 14s
      //     per turn) writes its user record BETWEEN the error and its retry.
      //     Flushing there posts a failure card for a turn that then succeeds —
      //     exactly the false alarm this whole mechanism removes.
      //
      // We cannot tell them apart from the user record alone. But we do not
      // have to: when the boundary extension is loaded the marker resolves
      // every held error on its own, so this release is pure downside there —
      // it can only mis-fire on a steer. It earns its keep ONLY on transcripts
      // that will never produce a marker (adopt sessions, a compiled binary,
      // sessions predating the extension), where it is the sole timely signal
      // and the alternative is waiting out the 300s backstop.
      //
      // `markerSeen` is sticky per transcript: one marker proves the extension
      // is live for this session, and from then on the boundary owns the
      // decision. Before the first marker we keep releasing, so a
      // marker-less session still reports its failures promptly.
      //
      // A held error Pi has recorded as retrying settles the question without
      // the marker: the retry re-enters the loop that takes in steering, so
      // this record is a steer. (A worker that re-attached mid-turn has not
      // seen this session's markers yet, so it relies on exactly this.)
      if (!pending.markerSeen && !pending.error?.retrying) {
        const flushed = flushHeldPiError(pending, sessionId);
        if (flushed.length > 0) {
          events.push(...flushed);
        }
      }
      const userEntryId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined;
      if (!pending.turnOpen) {
        pending.turnOpen = true;
        pending.openingUserEntryId = userEntryId;
      }
      events.push({
        uuid: `${path}:${lineStart}`,
        timestampMs,
        kind: 'user',
        text: content,
        sourceSessionId: sessionId,
        ...(pending.openingUserEntryId ? { nativeTurnId: pending.openingUserEntryId } : {}),
      });
      return;
    }

    if (role === 'toolResult') {
      const cotEntries = piCotEntries(obj.message, false);
      if (cotEntries.length > 0) events.push({
        uuid: `${path}:${lineStart}:cot`, timestampMs,
        kind: 'cot', text: '', cotEntries, sourceSessionId: sessionId,
      });
      return;
    }

    // Only assistant records can close a turn; other roles are not activity.
    if (role !== 'assistant') return;

    const stopReason =
      typeof obj.stopReason === 'string'
        ? obj.stopReason
        : typeof obj.message.stopReason === 'string'
          ? obj.message.stopReason
          : undefined;

    // `toolUse` (and any missing/unknown reason) is mid-turn — the model is
    // still working; wait for the terminal record.
    //   - `aborted` is a HARD terminal: Pi's agent loop does
    //     turn_end→agent_end→return regardless of content, so it MUST emit
    //     even empty, or the collecting head never closes.
    //   - `error` is NOT a turn terminal on its own. Pi is an agent loop and
    //     `stopReason` describes ONE model request: on a transient provider
    //     failure Pi retries inside the SAME turn (agent-session.ts strips the
    //     record from LLM context while deliberately keeping it in the session
    //     file). Measured over 231 real local sessions, 229/339 error records
    //     were followed by that same turn continuing. Treating one as terminal
    //     posted a "gateway failure" card — and @mentioned a human — for turns
    //     that then succeeded. So an error record is HELD: it closes the turn
    //     only once the turn-boundary marker says the turn really settled that
    //     way (see the `custom` branch above and `flushPiPendingError`), and
    //     any later assistant record of the turn drops it. While Pi records
    //     that it is retrying it (the `context_edit` branch above), nothing
    //     but those two resolves it.
    //   - `stop`/`length` end the turn ONLY when the message has NO tool calls.
    //     Both can carry tool calls mid-turn: agent-loop runs the batch and
    //     keeps looping unless it terminates (`length` → failToolCallsFrom-
    //     TruncatedMessage → terminate:false always; `stop` → executeToolCalls,
    //     loops when the batch doesn't set terminate:true). Emitting on a
    //     tool-carrying stop/length would publish a premature final + fireIdle,
    //     then the real later final would arrive unmatched — breaking type-ahead
    //     attribution. So gate both on "no tool call".
    // Accepted limitation (why we don't claim reliableTurnTerminal): a custom
    // tool returning terminate:true ends the agent right after its toolResult;
    // the last assistant record is `toolUse` (not a terminal stopReason) and
    // `terminate` is NOT persisted, so that turn has no on-disk end marker. We
    // deliberately do NOT try to synthesize one — with pi lifecycle-blocking
    // the started turn keeps the session projected busy until the next
    // ordinary user turn HOL-drops the unclosed collecting head. (botmux
    // ships no such tool.)
    const isHardTerminal = stopReason === 'aborted';
    const isTextTerminal = (stopReason === 'stop' || stopReason === 'length')
      && !hasToolCall(obj.message.content);

    // Provider error detail (verified on pi 0.84.2: lives on `message`, next to
    // stopReason; accept a top-level fallback mirroring the stopReason read).
    const errorMessage =
      typeof obj.message.errorMessage === 'string'
        ? obj.message.errorMessage
        : typeof obj.errorMessage === 'string'
          ? obj.errorMessage
          : undefined;

    if (stopReason === 'error') {
      // Hold the newest error of this turn. If the turn recovers, its next
      // assistant record drops it; if the turn really failed, the
      // boundary marker flushes exactly this one as the turn's failure. Any
      // partial text stays attached so a failed turn can still show what the
      // model managed to say.
      pending.error = {
        uuid: `${path}:${lineStart}`,
        ...(typeof obj.id === 'string' ? { entryId: obj.id } : {}),
        ...(pending.openingUserEntryId ? { nativeTurnId: pending.openingUserEntryId } : {}),
        timestampMs,
        text: boundHeldString(joinTextContent(obj.message.content), PI_HELD_ERROR_TEXT_MAX_CHARS),
        ...(errorMessage !== undefined
          ? { errorMessage: boundHeldString(errorMessage, PI_HELD_ERROR_MESSAGE_MAX_CHARS) }
          : {}),
      };
      return;
    }

    // Any later assistant record — a tool step as much as a terminal — means
    // Pi retried and the turn moved past the held error. Clearing only on
    // stop/length left the hold armed through a long tool-driven recovery, and
    // the backstop then reported a failure (card flipped to failed) for a turn
    // that was still working.
    pending.error = undefined;

    // Emit before the terminal so the queue attributes the activity while the
    // turn is still collecting. A distinct UUID prevents the cosmetic record
    // from consuming the final's dedup key when both come from the same line.
    const cotEntries = isHardTerminal ? [] : piCotEntries(obj.message, !isTextTerminal);
    if (cotEntries.length > 0) events.push({
      uuid: `${path}:${lineStart}:cot`, timestampMs,
      kind: 'cot', text: '', cotEntries, sourceSessionId: sessionId,
    });

    if (!isHardTerminal && !isTextTerminal) return;

    const nativeTurnId = pending.openingUserEntryId;
    pending.turnOpen = false;
    pending.openingUserEntryId = undefined;

    events.push({
      uuid: `${path}:${lineStart}`,
      timestampMs,
      kind: 'assistant_final',
      text: joinTextContent(obj.message.content),
      sourceSessionId: sessionId,
      ...(nativeTurnId ? { nativeTurnId } : {}),
      ...piTerminalOutcome(stopReason as PiTerminalStopReason, errorMessage),
    });
    });
  } finally {
    try { closeSync(step.fd); } catch { /* ignore */ }
  }

  pending.discardingAtOffset = scan.discardingAtOffset;

  // A held error whose boundary marker is overdue is reported anyway, so a Pi
  // that died mid-retry still surfaces its failure instead of going silent.
  events.push(...flushPiPendingError(path, sessionId, nowMs));

  if (isPiPendingTurnStateEmpty(pending)) {
    piPendingTurnCache.delete(path);
  }

  return { events, newOffset: scan.newOffset, pendingTail: scan.pendingTail };
}
