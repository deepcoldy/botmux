import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync, type Stats } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import type { DebugModelCapabilities } from './model-catalog-json.js';
import { resolveCommand } from './registry.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { wrapBracketedPaste } from './tui-input.js';
import type { CliAdapter, PtyHandle, StructuredBridgeSpec, SubmitRecheckResult } from './types.js';
import {
  doubaoAssignmentHasInputSince,
  doubaoAssignmentPathForSession,
  doubaoLogSize,
  doubaoTrajectoryPathForSession,
  drainDoubaoTranscript,
  type DoubaoBridgeDrainState,
} from '../../services/doubao-transcript.js';
import { busyProbeRegion } from '../../utils/busy-probe.js';
import {
  DOUBAO_BUSY_FOOTER,
  DOUBAO_QUEUE_LINE,
  doubaoComposerState,
  doubaoComposerDraftEvidence,
  doubaoComposerSendMode,
  doubaoScreenHoldsSubmittedInput,
  doubaoScreenShowsNoPendingInput,
} from './doubao-screen.js';

export { DOUBAO_BUSY_FOOTER };

import { delay, parseTestMsEnv } from '../../utils/timing.js';
import { DOUBAO_REASONING_EFFORTS } from '../../services/codex-reasoning-effort.js';

/** Doubao session ids are decimal snowflakes (`38450922917357570`). `--resume`
 *  with anything else fails at the IM layer (`Invalid request parameters` /
 *  `IM request failed`), so only this shape is ever passed through. */
const DOUBAO_SESSION_ID = /^\d{10,24}$/;

/** `--effort` values accepted by doubao 2.36 (`none|minimal|low|medium|high|xhigh|max`).
 *  botmux's `ultra` has no equivalent and is dropped rather than failing the launch. */
const DOUBAO_EFFORTS: Set<string> = new Set(DOUBAO_REASONING_EFFORTS);

/**
 * Composer evidence. The `❯  Ask Doubao to do anything` placeholder and the
 * `Enter send · Ctrl+J newline` hint row are rendered once the TUI accepts
 * input. Both also stay visible while busy (the composer is never hidden), so
 * this only gates quiescence; the per-second busy footer redraw is what keeps
 * a running turn from going quiet, and `busyPattern` covers reattached panes.
 */
export const DOUBAO_READY_PATTERN = /Ask Doubao to do anything|Enter send · Ctrl\+J newline/;

/** Root holding doubao's per-account agent workspaces. Mirrors the npm
 *  launcher's `appRoot()` parent (scripts/runtime.cjs): the native runtime lives
 *  in `<root>/app`, sessions in `<root>/agent_mode/<uid>/workspace/.sessions`. */
export function doubaoDataRoot(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | undefined {
  const home = env.HOME || homedir();
  let parent: string | undefined;
  if (platform === 'darwin') parent = join(home, 'Library', 'Application Support');
  else if (platform === 'win32') parent = env.LOCALAPPDATA;
  else parent = env.XDG_DATA_HOME || (home ? join(home, '.local', 'share') : undefined);
  return parent && isAbsolute(parent) ? join(parent, 'doubao_cli') : undefined;
}

/** A path that definitively holds no session: it does not exist, or one of its
 *  components is a plain file where a directory belongs (e.g. Finder's
 *  `.DS_Store` in `agent_mode/` or `agents/`). Unlike EACCES / EIO, neither can
 *  hide a peer session, so neither makes the capture inventory incomplete. */
function isAbsentPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Every `.sessions` directory under the data root (one per logged-in account). */
export function doubaoSessionRoots(dataRoot: string | undefined = doubaoDataRoot()): string[] {
  if (!dataRoot) return [];
  const agentMode = join(dataRoot, 'agent_mode');
  let accounts: string[];
  try { accounts = readdirSync(agentMode); } catch { return []; }
  return accounts
    .map(uid => join(agentMode, uid, 'workspace', '.sessions'))
    .filter(dir => {
      try { return statSync(dir).isDirectory(); }
      catch (error) {
        // Retain unreadable candidates so the assignment scan can refuse an
        // incomplete inventory, while genuinely absent account stores stay out.
        return !isAbsentPathError(error);
      }
    });
}

function readTail(path: string, maxBytes: number, size: number): string {
  const length = Math.min(size, maxBytes);
  const buf = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try { readSync(fd, buf, 0, length, size - length); } finally { closeSync(fd); }
  return buf.toString('utf-8');
}

/** Last non-empty line of a submitted prompt, whitespace-trimmed. */
export function doubaoSubmitLastLine(content: string): string | undefined {
  const lines = content.replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean);
  return lines.at(-1);
}

/** Last non-empty line of a submitted prompt — the fingerprint looked up in the
 *  native per-turn log. Bounded so a huge envelope stays a cheap substring test. */
export const DOUBAO_FINGERPRINT_MAX_CHARS = 200;

/** Ownership is a standalone envelope line, before per-turn context or user
 *  payload. Inline examples of the tag in routing instructions are not owners. */
const SESSION_ID_MARKER_RE = /^[\t \ufeff]*<session_id>([^<\s]+)<\/session_id>[\t ]*\r?$/m;
const SESSION_PAYLOAD_START_RE = /^[\t \ufeff]*<(?:role|summary_memory|whiteboard|chat_context_policy|chat_context|botmux_group_join|user_message)(?=[\s>])/m;

/** Owning botmux session id parsed from a submitted prompt envelope, or
 *  undefined for an envelope-less (zero-injection) submit. */
export function doubaoSessionMarkerFromContent(content: string): string | undefined {
  const match = SESSION_ID_MARKER_RE.exec(content);
  if (match) {
    const prefix = content.slice(0, match.index);
    if (SESSION_PAYLOAD_START_RE.test(prefix)) return undefined;
    // assignment.md appends turns. Only the first request's envelope can
    // establish ownership; a later turn may merely quote another session.
    if ((prefix.match(/^## \[[^\]\r\n]+\] /gm)?.length ?? 0) > 1) return undefined;
  }
  return match?.[1]?.trim() || undefined;
}

const DOUBAO_INPUT_ID_RE = /^botmux_input_id: ([0-9a-f]{32})[\t ]*\r?$/gm;

function doubaoInputIdFromContent(content: string): string | undefined {
  // The adapter appends its id after the original envelope, so the last id is
  // authoritative even if the user payload already contained an example.
  return [...content.matchAll(DOUBAO_INPUT_ID_RE)].at(-1)?.[1];
}

/** Correlate every submit from one adapter launch generation without changing
 *  envelope-less (zero-injection) input. The id is reused across inputs until
 *  capture succeeds, so a later input can still recover an earlier assignment. */
export function doubaoContentWithCaptureId(content: string, captureId: string): string {
  if (!doubaoSessionMarkerFromContent(content)) return content;
  return `${content}\n\n<botmux_routing>\nbotmux_input_id: ${captureId}\n</botmux_routing>`;
}

function hasDoubaoInputId(content: string, captureId: string): boolean {
  return new RegExp(`^botmux_input_id: ${captureId}[\\t ]*\\r?$`, 'm').test(content);
}

/** Minimum initial-turn read for short envelopes. The full correlated
 *  submission expands this window without scanning resumed assignment history. */
const SESSION_MARKER_HEAD_BYTES = 8192;

function readHead(path: string, maxBytes: number, size: number): string {
  const length = Math.min(size, maxBytes);
  if (length === 0) return '';
  const buf = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try { readSync(fd, buf, 0, length, 0); } finally { closeSync(fd); }
  return buf.toString('utf-8');
}

/** Walk every account's `.sessions`, visiting assignment.md files modified at
 *  or after `sinceMs`. The session dir's own mtime is not bumped by the nested
 *  append, so freshness is checked on the assignment file itself. */
function forEachDoubaoAssignment(
  roots: readonly string[],
  sinceMs: number,
  visit: (sid: string, assignment: string, st: Stats) => void,
): boolean {
  let complete = true;
  for (const root of roots) {
    let sessions: string[];
    try { sessions = readdirSync(root); } catch (error) {
      if (!isAbsentPathError(error)) complete = false;
      continue;
    }
    for (const sid of sessions) {
      if (!DOUBAO_SESSION_ID.test(sid)) continue;
      const agentsDir = join(root, sid, 'agents');
      let agents: string[];
      try {
        agents = readdirSync(agentsDir);
      } catch (error) {
        if (!isAbsentPathError(error)) complete = false;
        continue;
      }
      for (const agent of agents) {
        const assignment = join(agentsDir, agent, 'system', 'assignment.md');
        try {
          const st = statSync(assignment);
          if (st.mtimeMs < sinceMs) continue;
          visit(sid, assignment, st);
        } catch (error) {
          // Missing / racing writers are retried by the poll; unreadable peers
          // prevent proving uniqueness and must not narrow the inventory.
          if (!isAbsentPathError(error)) complete = false;
        }
      }
    }
  }
  return complete;
}

/**
 * Find the native session that just received `content`.
 *
 * Each TUI turn is appended verbatim to
 * `<sessions>/<sessionId>/agents/<agentId>/system/assignment.md` (heading
 * `## [<ts>] 需求` followed by the prompt) at submit time, including large
 * bracketed pastes the composer collapsed into `[Pasted text #n]`. The shared
 * `.sessions` root also holds every other doubao/Doubao-desktop session of the
 * account.
 *
 * Two tiers, because concurrent cold starts in one account can submit prompts
 * whose last-line fingerprints are byte-identical (a fixed routing suffix):
 *   1. When the prompt envelope embeds `<session_id>{botmux id}</session_id>`,
 *      the adapter also appends a fresh `botmux_input_id` for this launch
 *      generation. Match that id at the assignment HEAD or in the latest turn;
 *      unlike a session marker or payload, it cannot name an older generation.
 *   2. A zero-injection submit carries no envelope, so fall back to the legacy
 *      tail fingerprint.
 * Either way, ambiguity (not exactly one match) yields undefined rather than a
 * guess: a wrong id would later `--resume` a sibling conversation.
 */
export function findDoubaoSessionForSubmit(
  content: string,
  sinceMs: number,
  roots: readonly string[] = doubaoSessionRoots(),
  windowBytes?: number,
): string | undefined {
  const marker = doubaoSessionMarkerFromContent(content);
  const window = Math.max(Buffer.byteLength(content, 'utf-8') * 2 + 4096, windowBytes ?? 0);
  if (marker) {
    const captureId = doubaoInputIdFromContent(content);
    // Marker-only text is not generation evidence. The adapter must correlate
    // its submissions; an old assignment can share both marker and payload.
    if (!captureId) return undefined;
    const headBytes = Math.max(SESSION_MARKER_HEAD_BYTES, window);
    const matches = new Set<string>();
    const complete = forEachDoubaoAssignment(roots, sinceMs, (sid, assignment, st) => {
      // The per-launch id is the ownership proof, so it may appear in a later
      // turn too. Check both the initial-turn window and the latest appended
      // window; no file-growth or predicted-reattach assumption is involved.
      if (hasDoubaoInputId(readHead(assignment, headBytes, st.size), captureId)
        || hasDoubaoInputId(readTail(assignment, window, st.size), captureId)) {
        matches.add(sid);
      }
    });
    return complete && matches.size === 1 ? [...matches][0] : undefined;
  }
  // `content` is the EXACT bytes this submission was delivered as (the caller
  // passes the Tab-expanded body for the literal path and the raw body for the
  // paste path), so we match only that one form — never a candidate that was not
  // actually written.
  const sourceLastLine = doubaoSubmitLastLine(content);
  if (!sourceLastLine) return undefined;
  // Only a line LONGER than the cap was actually truncated to a 200-char suffix.
  // An exact-200 line is the whole line and must be matched whole, not treated
  // as a suffix that permits a prefix (otherwise `prefix + <200 chars>` peers bind).
  const truncated = sourceLastLine.length > DOUBAO_FINGERPRINT_MAX_CHARS;
  const fingerprint = sourceLastLine.slice(-DOUBAO_FINGERPRINT_MAX_CHARS);
  const matches = new Set<string>();
  const complete = forEachDoubaoAssignment(roots, sinceMs, (sid, assignment, st) => {
    const tail = readTail(assignment, window, st.size);
    if (tail.split('\n').some(rawLine => {
      if (truncated) {
        // Suffix window may start mid-line; it must reach the line end. trimEnd
        // uses JS whitespace semantics so NBSP/U+3000 trailing padding counts.
        return rawLine.trimEnd().endsWith(fingerprint);
      }
      // Whole short line: exact equality after trimming both ends (same trim
      // semantics as the source), rejecting any prefix/suffix.
      return rawLine.trim() === sourceLastLine;
    })) matches.add(sid);
  });
  return complete && matches.size === 1 ? [...matches][0] : undefined;
}

/**
 * How long writeInput keeps looking for the native session id after Enter.
 *
 * assignment.md is appended only once doubao has accepted the turn, and on a
 * cold first turn that includes bringing up the account-wide `--type=service`
 * process: observed 4 s with a warm service and 7–8 s right after it was
 * (re)started. The previous 5 s budget missed the cold case, so the first
 * turn's reply was never collected (the bridge has no transcript to bind to
 * until the id is known) and the caller waited out its full timeout. The
 * budget must stay below the structured queue's submit-verification grace
 * (STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS): that grace covers this in-band
 * poll, and the head is pruned as soon as it lapses. The poll returns as soon
 * as it matches, so warm turns are not slowed down.
 */
export const DOUBAO_SUBMIT_CAPTURE_BUDGET_MS = 20_000;
export const DOUBAO_SUBMIT_CAPTURE_INTERVAL_MS = 250;
/** Receipt wait for an input to an already bound session. Doubao appends the
 *  request to assignment.md within seconds once it sends it; input parked in
 *  its own send queue ends the wait early (see DOUBAO_QUEUE_LINE), so this
 *  only bounds how long a silent miss holds the flush. */
export const DOUBAO_SUBMIT_RECEIPT_BUDGET_MS = 10_000;
/** The composer is read no earlier than this after Enter: Doubao clears it
 *  synchronously on accept, but the pane needs a repaint to show that. */
const DOUBAO_COMPOSER_SETTLE_MS = 1_000;
const DOUBAO_PASTE_READY_BUDGET_MS = 8_000;

const DOUBAO_PASTE_NOT_DELIVERED = 'The terminal did not confirm the paste and the Doubao input box is still empty; Enter was not sent. Retry the message.';

async function captureDoubaoScreen(
  pty: Pick<PtyHandle, 'captureViewportAsync' | 'captureCurrentScreen'>,
): Promise<string | undefined> {
  try {
    if (pty.captureViewportAsync) return await pty.captureViewportAsync();
    return pty.captureCurrentScreen?.();
  } catch { return undefined; }
}

/**
 * After Enter: wait for the submit receipt, and classify a miss by what the
 * composer shows. Pressing Enter is not proof of submission — Doubao drops it
 * while the composer cannot submit (initializing / switching / too long) and
 * the draft simply stays in the box; and an Enter it does accept during a
 * running turn is only queued.
 *  - receipt found                 → submitted (the native record exists);
 *  - Doubao's queue line is drawn  → taken into Doubao's own send queue; it is
 *    sent when the running work ends, so stop waiting (unverified);
 *  - draft still in the composer   → not submitted; nothing re-pastes it, and
 *    the recheck lets a later manual submit confirm the same input;
 *  - otherwise                     → unverified (the bridge's start lease decides).
 */
export async function awaitDoubaoSubmitReceipt(
  pty: Pick<PtyHandle, 'captureViewportAsync' | 'captureCurrentScreen'>,
  receipt: () => SubmitRecheckResult,
  opts: {
    budgetMs?: number;
    intervalMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void | { submitted: boolean; cliSessionId?: string; ownershipProven?: boolean; recheck?: () => SubmitRecheckResult }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? delay;
  const intervalMs = opts.intervalMs ?? DOUBAO_SUBMIT_CAPTURE_INTERVAL_MS;
  const enterAt = now();
  const deadline = enterAt + (opts.budgetMs ?? DOUBAO_SUBMIT_RECEIPT_BUDGET_MS);
  const confirmed = () => {
    const result = receipt();
    return result && typeof result === 'object' && result.submitted ? result : undefined;
  };
  const composerSettleMs = parseTestMsEnv('BOTMUX_TEST_DOUBAO_COMPOSER_SETTLE_MS') ?? DOUBAO_COMPOSER_SETTLE_MS;
  let lastLook = Number.NEGATIVE_INFINITY;
  for (;;) {
    const hit = confirmed();
    if (hit) return hit;
    if (now() >= deadline) break;
    if (now() - enterAt >= composerSettleMs && now() - lastLook >= composerSettleMs) {
      lastLook = now();
      const screen = await captureDoubaoScreen(pty);
      if (screen && doubaoComposerState(screen) === 'empty'
        && DOUBAO_QUEUE_LINE.test(busyProbeRegion(screen))) {
        return confirmed() ?? undefined;
      }
    }
    await sleep(intervalMs);
  }
  const late = confirmed();
  if (late) return late;
  const screen = await captureDoubaoScreen(pty);
  if (screen && doubaoComposerState(screen) === 'draft') return { submitted: false, recheck: receipt };
}

/** Outcome of waiting for the composer to prove the just-written draft. */
type DoubaoDraftReadyResult =
  | { status: 'ready' }
  | { status: 'receipt'; result: Exclude<SubmitRecheckResult, boolean> }
  | { status: 'stale' }
  | { status: 'parked' }
  | { status: 'timeout' };

/**
 * Poll the composer after a bracketed paste until the screen proves the
 * adapter's own draft is ready for the submit key. The caller owns the key
 * write and the post-key receipt wait.
 *
 *  - `ready`: the reconstructed composer draft equals the delivered content
 *    exactly (`full` evidence, valid at any line count that stays fully
 *    visible). This is content proof, not a shape heuristic; press the key.
 *  - `parked`: the box holds a draft we cannot prove is ours — a non-matching
 *    visible draft, or a folded `[Pasted text #N +M lines]` chip. The chip
 *    hides the text; its line count and paste number do not bind ownership,
 *    and a settled same-line-count human replacement renders an equally
 *    stable chip with another number (R2 review on #4562; issue #4550
 *    acceptance forbids keying off suffix/line count alone). The key must not
 *    be sent; the receipt recheck stays armed for a manual submit.
 *  - `stale`: the launch generation or the worker submit guard vetoed the write.
 *  - `receipt`: the native record already exists (defensive; normally only
 *    possible after a key was sent).
 *  - `timeout`: no usable evidence within the paste-ready budget; withhold the
 *    key and leave the receipt recheck armed.
 */
async function awaitDoubaoComposerDraft(
  pty: Pick<PtyHandle, 'captureViewportAsync' | 'captureCurrentScreen'>,
  content: string,
  opts: {
    budgetMs?: number;
    intervalMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    isCurrent?: () => boolean;
    receipt?: () => SubmitRecheckResult;
  } = {},
): Promise<DoubaoDraftReadyResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? delay;
  const intervalMs = opts.intervalMs ?? DOUBAO_SUBMIT_CAPTURE_INTERVAL_MS;
  const deadline = now() + (opts.budgetMs ?? DOUBAO_PASTE_READY_BUDGET_MS);
  for (;;) {
    if (opts.isCurrent?.() === false) return { status: 'stale' };
    const hit = opts.receipt?.();
    if (hit && typeof hit === 'object' && hit.submitted) return { status: 'receipt', result: hit };
    const screen = await captureDoubaoScreen(pty);
    if (opts.isCurrent?.() === false) return { status: 'stale' };
    if (screen) {
      const evidence = doubaoComposerDraftEvidence(screen, content);
      if (evidence.kind === 'full') return { status: 'ready' };
      // A collapsed chip is opaque: count/number/stability cannot prove the
      // chip is our paste (a settled same-size replacement looks identical),
      // so it is a parked, unprovable draft — never authorize the key.
      // A non-matching visible draft is parked for the same reason.
      if (evidence.kind === 'collapsed' || doubaoComposerState(screen) === 'draft') {
        return { status: 'parked' };
      }
    }
    if (now() >= deadline) return { status: 'timeout' };
    await sleep(intervalMs);
  }
}

/** 7-bit ESC (`\x1b`) or 8-bit C1 controls (`\x80-\x9f`, notably CSI `\x9b`,
 *  which closes bracketed paste via `\x9b201~` in VT220/xterm terminals). */
const DOUBAO_PASTE_ESCAPE_CONTROL_RE = /[\x1b\x80-\x9f]/;

/** True when `sessionId` definitively has no `assignment.md` on disk yet, as
 *  opposed to an unreadable root/agents directory that could hide an existing
 *  file with historical turns. */
function isDoubaoAssignmentDefinitivelyAbsent(
  sessionId: string,
  dataRoot: string | undefined = doubaoDataRoot(),
): boolean {
  if (!dataRoot) return false;
  const agentMode = join(dataRoot, 'agent_mode');
  let accounts: string[];
  try {
    accounts = readdirSync(agentMode);
  } catch (error) {
    return isAbsentPathError(error);
  }
  for (const uid of accounts) {
    const sessionsRoot = join(agentMode, uid, 'workspace', '.sessions');
    try {
      if (!statSync(sessionsRoot).isDirectory()) continue;
    } catch (error) {
      if (!isAbsentPathError(error)) return false;
      continue;
    }
    const agentsDir = join(sessionsRoot, sessionId, 'agents');
    let agents: string[];
    try {
      agents = readdirSync(agentsDir);
    } catch (error) {
      if (!isAbsentPathError(error)) return false;
      continue;
    }
    for (const agent of agents) {
      const assignment = join(agentsDir, agent, 'system', 'assignment.md');
      try {
        statSync(assignment);
        return false;
      } catch (error) {
        if (!isAbsentPathError(error)) return false;
      }
    }
  }
  return true;
}

/** True when the session directory exists locally; undefined when no session
 *  root is readable (cannot tell — let the worker's secondary guard decide).
 *  A definite ENOENT/ENOTDIR on every root means "absent" (false); any other
 *  stat failure (EACCES/EIO) means "unknown" (undefined), so a temporarily
 *  unreadable account store cannot demote a valid `--resume` to a fresh spawn. */
export function doubaoSessionExists(sessionId: string, roots: readonly string[] = doubaoSessionRoots()): boolean | undefined {
  if (roots.length === 0) return undefined;
  let indeterminate = false;
  for (const root of roots) {
    try {
      if (statSync(join(root, sessionId)).isDirectory()) return true;
    } catch (error) {
      if (!isAbsentPathError(error)) indeterminate = true;
    }
  }
  return indeterminate ? undefined : false;
}

/** Parse the model list doubao prints for an unsupported `--model` value:
 *  `Error: Unsupported --model value. Available models: Auto, Doubao 2.1 Pro, … . Start doubao …` */
export function parseDoubaoAvailableModels(output: string): string[] | null {
  const m = /Available models:\s*(.+?)\.\s*(?:Start\b|$)/s.exec(output);
  if (!m) return null;
  const models = m[1]!.split(',').map(s => s.trim()).filter(Boolean);
  return models.length > 0 ? models : null;
}

const DOUBAO_MODEL_LIST_MIN_VERSION: readonly [number, number, number] = [2, 37, 1];
const DOUBAO_DETECT_TIMEOUT_MS = 10_000;

/** Parse `major.minor.patch` from `doubao --version` output (e.g. `doubao 2.37.1`). */
export function parseDoubaoVersion(output: string): [number, number, number] | null {
  const cleaned = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const m = /(?:^|[^.\d])v?(\d+)\.(\d+)\.(\d+)(?![.\d])/.exec(cleaned);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return [major, minor, patch];
}

function isDoubaoVersionAtLeast(
  version: readonly [number, number, number],
  min: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i]! !== min[i]!) return version[i]! > min[i]!;
  }
  return true;
}

/** Parse `doubao model list --json` stdout (`result.models[]`, doubao >= 2.37.1).
 *  Uses `id` as the authoritative `--model` launch value (`doubao --model`
 *  matches `id` first and rejects duplicate `name`s as ambiguous); falls back to
 *  `name` only when an entry omits `id` and that `name` is unique and does not
 *  collide with any `id` in the list. */
export function parseDoubaoModelListJson(stdout: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const envelope = parsed as { is_error?: unknown; result?: unknown };
  if (envelope.is_error) return null;
  if (typeof envelope.result !== 'object' || envelope.result === null) return null;
  const models = (envelope.result as { models?: unknown }).models;
  if (!Array.isArray(models)) return null;

  const ids = new Set<string>();
  const nameCounts = new Map<string, number>();
  for (const entry of models) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as { id?: unknown; name?: unknown };
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (id) ids.add(id);
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }

  const seen = new Set<string>();
  const values: string[] = [];
  for (const entry of models) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as { id?: unknown; name?: unknown };
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    const candidate = id || (name && !ids.has(name) && nameCounts.get(name) === 1 ? name : '');
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    values.push(candidate);
  }
  return values.length > 0 ? values : null;
}

/** Parse the per-model reasoning levels (`efforts`) and default (`default_effort`)
 *  Doubao 2.41.1+ advertises in `model list --json`. Levels are filtered to the
 *  BotMux Doubao vocabulary and de-duplicated in advertised order; malformed
 *  entries are ignored. Returns undefined when the field is absent/unusable so
 *  callers fall back to the static DOUBAO_REASONING_EFFORTS set. */
export function parseDoubaoModelEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const allowed = new Set<string>(DOUBAO_REASONING_EFFORTS);
  const seen = new Set<string>();
  const efforts: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const effort = item.trim();
    if (!effort || !allowed.has(effort) || seen.has(effort)) continue;
    seen.add(effort);
    efforts.push(effort);
  }
  return efforts.length > 0 ? efforts : undefined;
}

function parseDoubaoDefaultEffort(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const effort = value.trim();
  return DOUBAO_EFFORTS.has(effort) ? effort : undefined;
}

/** Resolve the authoritative launch value for one raw model row, using the same
 *  id-first / unique-name fallback rules as {@link parseDoubaoModelListJson}. */
function doubaoModelCandidate(
  record: { id?: unknown; name?: unknown },
  ids: ReadonlySet<string>,
  nameCounts: ReadonlyMap<string, number>,
): string {
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  if (id) return id;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  return name && !ids.has(name) && nameCounts.get(name) === 1 ? name : '';
}

/** Preserve names separately from the ID-only launch contract. Conflicting
 * labels for one ID remain unlabeled rather than guessing its identity. */
export function parseDoubaoModelCapabilitiesJson(stdout: string): DebugModelCapabilities[] | null {
  const values = parseDoubaoModelListJson(stdout);
  if (!values) return null;
  const entries = JSON.parse(stdout).result.models as unknown[];
  // Rejected name-only rows still carry ambiguity evidence. Do not migrate
  // display names from an incomplete ID catalog; exact launch values remain.
  const nameAliasesComplete = entries.every(entry => {
    if (!entry || typeof entry !== 'object') return true;
    const { id, name } = entry as { id?: unknown; name?: unknown };
    return typeof name !== 'string' || !name.trim() || typeof id === 'string' && !!id.trim();
  });
  const ids = new Set<string>();
  const nameCounts = new Map<string, number>();
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as { id?: unknown; name?: unknown };
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (id) ids.add(id);
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const namesByValue = new Map<string, Set<string>>();
  // First occurrence wins, matching parseDoubaoModelListJson's dedupe order.
  const capabilitiesByValue = new Map<string, { efforts?: string[]; defaultEffort?: string }>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { id?: unknown; name?: unknown; efforts?: unknown; default_effort?: unknown };
    const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : '';
    const value = doubaoModelCandidate(record, ids, nameCounts);
    if (name && value) {
      const names = namesByValue.get(value) ?? new Set<string>();
      names.add(name);
      namesByValue.set(value, names);
    }
    if (!value || capabilitiesByValue.has(value)) continue;
    const efforts = parseDoubaoModelEfforts(record.efforts);
    const defaultEffort = parseDoubaoDefaultEffort(record.default_effort);
    if (efforts || defaultEffort) {
      capabilitiesByValue.set(value, { ...(efforts ? { efforts } : {}), ...(defaultEffort ? { defaultEffort } : {}) });
    }
  }
  return values.map(slug => {
    const names = [...(namesByValue.get(slug) ?? [])];
    const capability = capabilitiesByValue.get(slug);
    return { slug, serviceTiers: [],
      ...(capability?.efforts ? { reasoningEfforts: capability.efforts } : {}),
      ...(capability?.defaultEffort ? { defaultReasoningEffort: capability.defaultEffort } : {}),
      ...(!nameAliasesComplete ? { nameAliasesComplete: false } : {}),
      ...(names.length === 1 ? { displayName: names[0]! } : names.length > 1 ? { aliases: names } : {}) };
  });
}

function execDoubaoProbe(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  maxBuffer = 64 * 1024,
): Promise<{ err: Error | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    let dir: string | undefined;
    let fd: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let child: ReturnType<typeof spawn> | undefined;
    const processGroup = process.platform !== 'win32';
    const closeFd = () => {
      if (fd === undefined) return;
      const toClose = fd;
      fd = undefined;
      try { closeSync(toClose); } catch { /* Best-effort close. */ }
    };
    const clearTimer = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
    };
    const cleanup = () => {
      if (!dir) return;
      try {
        rmSync(dir, { recursive: true, force: true });
        dir = undefined;
      } catch { /* Retry on child close if the platform still holds stdin. */ }
    };
    const terminateChild = () => {
      if (!child) return;
      // A launcher can leave descendants holding stdout/stderr after it exits.
      // Retire only this probe's process group, and do not await pipe closure.
      if (processGroup && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* May already be gone. */ }
      }
      try { child.kill('SIGKILL'); } catch { /* May already be gone. */ }
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    try {
      // Node's default subprocess stdin can be a socket, which the native CLI
      // rejects. These probes consume no input: give them a private readable
      // empty file, without changing stdin for interactive/task execution.
      dir = mkdtempSync(join(tmpdir(), 'botmux-doubao-probe-'));
      fd = openSync(join(dir, 'stdin'), 'wx+', 0o600);
      child = spawn(bin, [...args], {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
        detached: processGroup,
        stdio: [fd, 'pipe', 'pipe'],
        env,
      });
      closeFd();
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      const finish = (err: Error | null, discardOutput = false) => {
        if (settled) return;
        settled = true;
        clearTimer();
        cleanup();
        resolve({
          err,
          stdout: discardOutput ? '' : Buffer.concat(stdout).toString('utf8'),
          stderr: discardOutput ? '' : Buffer.concat(stderr).toString('utf8'),
        });
      };
      const stop = (err: Error) => {
        if (settled) return;
        terminateChild();
        finish(err, true);
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        outBytes += chunk.length;
        if (outBytes > maxBuffer) stop(new Error('Doubao probe stdout exceeds maxBuffer'));
        else stdout.push(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return;
        errBytes += chunk.length;
        if (errBytes > maxBuffer) stop(new Error('Doubao probe stderr exceeds maxBuffer'));
        else stderr.push(chunk);
      });
      child.once('error', stop);
      child.once('close', (code, signal) => {
        cleanup();
        const err = code === 0 ? null : new Error(`Doubao probe exited ${code ?? signal ?? 'unknown'}`);
        if (signal) stop(err!);
        else finish(err);
      });
      // Independent deadline also bounds launchers whose descendants retain
      // the captured pipes; spawn's timeout alone only signals the direct child.
      if (!settled) {
        timer = setTimeout(() => stop(new Error('Doubao probe timed out')), timeoutMs);
        timer.unref?.();
      }
    } catch (err) {
      clearTimer();
      closeFd();
      terminateChild();
      cleanup();
      if (!settled) {
        settled = true;
        resolve({ err: err instanceof Error ? err : new Error(String(err)), stdout: '', stderr: '' });
      }
    } finally {
      closeFd();
    }
  });
}

/** Doubao CLI (`@bytedance-dev/doubao-cli` / `@bytedance/doubao-cli`).
 *
 *  Interactive TUI (alternate screen). Session ids are server-assigned and never
 *  shown in the TUI, so the first submit is matched against the native per-turn
 *  log to learn the id that `--resume` needs; without it a restart starts fresh
 *  instead of guessing (there is no "latest" resume that is safe to share). */
/** Structured transcript bridge: doubao has no CLI-native machine-readable
 *  reply channel (the generic `botmux send` stays executable, but under the
 *  account-wide resident service it misattributes — see
 *  defaultReplyDeliveryFor), so the final answer is harvested from its own
 *  trajectory.jsonl (and the user prompts from assignment.md). */
export const doubaoBridgeSpec: StructuredBridgeSpec = {
  stateCommit: 'drain',
  drain: (path, offset, ctx) => drainDoubaoTranscript(path, offset, {
    state: ctx.state,
    openTurns: ctx.openTurns,
    ownsNativeInput: ctx.ownsNativeInput,
    ownsNativeInputByFingerprint: ctx.ownsNativeInputByFingerprint,
    nativeInputOwner: ctx.nativeInputOwner,
  }),
  awaitsPendingInput: state => !!(state as DoubaoBridgeDrainState | undefined)?.parkedUserRow,
  pendingInputOwner: state => {
    const parked = (state as DoubaoBridgeDrainState | undefined)?.parkedUserRow;
    return parked?.turnId ? { turnId: parked.turnId,
      ...(parked.dispatchAttempt !== undefined ? { dispatchAttempt: parked.dispatchAttempt } : {}) } : undefined;
  },
  locate: {
    bySessionId: sessionId => doubaoTrajectoryPathForSession(sessionId),
  },
};

/** Tab stops used when normalising a Tab indentation before literal delivery. */
export const DOUBAO_TAB_EXPAND_WIDTH = 4;

/** Expand Tab characters to spaces up to the next {@link DOUBAO_TAB_EXPAND_WIDTH}
 *  column stop (LF resets the column).
 *
 *  Why this exists: on Doubao 2.41.1 the composer silently drops a raw Tab byte
 *  (real-PTY probe: `ab<Tab>cd` renders `abcd`), so a Tab can never be typed
 *  verbatim. Routing Tab-bearing text through bracketed paste instead makes a
 *  4+ line code block collapse into an opaque `[Pasted text #N +M lines]`
 *  chip, which the #4562 ownership guard must not submit and which wedges the
 *  session. Expanding to spaces lets the same text take the proven literal
 *  multi-line path; leading indentation survives exactly. Receipt and
 *  fingerprint matching whitespace-normalise, so the native assignment record
 *  still proves ownership. */
export function expandDoubaoTabsToSpaces(content: string, tabWidth: number = DOUBAO_TAB_EXPAND_WIDTH): string {
  if (!content.includes('\t')) return content;
  const width = Number.isSafeInteger(tabWidth) && tabWidth > 0 ? tabWidth : DOUBAO_TAB_EXPAND_WIDTH;
  let out = '';
  let column = 0;
  for (const ch of content) {
    if (ch === '\t') {
      const spaces = width - (column % width);
      out += ' '.repeat(spaces);
      column += spaces;
    } else if (ch === '\n') {
      out += ch;
      column = 0;
    } else {
      out += ch;
      column += 1;
    }
  }
  return out;
}

export function createDoubaoAdapter(pathOverride?: string, deps: {
  now?: () => number;
  /** Clock for the post-Enter receipt wait (tests run it virtually). */
  submitClock?: { now: () => number; sleep: (ms: number) => Promise<void> };
} = {}): CliAdapter {
  const rawBin = pathOverride ?? 'doubao';
  const now = deps.now ?? (() => Date.now());
  let cachedBin: string | undefined;
  // A fresh spawn learns its native id from the first submit that lands.
  // Each launch owns an immutable identity; per-input state lives on this
  // object so an old poll can never clear a replacement launch's capture.
  // `sessionId` is the conversation this launch is bound to (precise resume,
  // or the captured id): later inputs take their submit receipt from it.
  let launch: {
    capture?: { id: string; sinceMs?: number; windowBytes: number };
    sessionId?: string;
  } = {};
  return {
    id: 'doubao',
    bridgeSpec: doubaoBridgeSpec,
    get resolvedBin(): string { return (cachedBin ??= resolveCommand(rawBin)); },
    // The npm launcher asks `Update now? [Y/N]` on an interactive start when a
    // newer version exists; botmux's first prompt would be eaten as the answer.
    // Also listed in BOTMUX_INJECTED_ENV_KEYS: tmux/zellij/zmx panes only see
    // adapter env that is on that allowlist.
    spawnEnv: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
    // Login state (`~/.doubao-cli`, Linux data root). Kept writable inside the
    // file sandbox so token refresh persists; not yet verified end-to-end there.
    authPaths: ['~/.doubao-cli', '~/.local/share/doubao_cli'],

    buildArgs({ resume, resumeSessionId, model, reasoningEffort, disableCliBypass }) {
      const preciseResume = resume && !!resumeSessionId && DOUBAO_SESSION_ID.test(resumeSessionId);
      // Replace the whole launch object for every launch, including a
      // predicted reattach that a backend later turns into a fresh spawn.
      // Inputs from one launch share the id so delayed turns remain recoverable.
      launch = preciseResume ? { sessionId: resumeSessionId } : {
        capture: {
          id: randomBytes(16).toString('hex'),
          sinceMs: undefined,
          windowBytes: 0,
        },
      };
      const args: string[] = [];
      // `always_allow` = act without per-tool approval (the TUI's dialog is not
      // reachable from Lark). `--dangerously-bypass-approvals-and-sandbox` would
      // additionally drop doubao's own sandbox; not needed for parity.
      if (!disableCliBypass) args.push('--permission-mode', 'always_allow');
      if (model && model.trim()) args.push('--model', model.trim());
      if (reasoningEffort && DOUBAO_EFFORTS.has(reasoningEffort)) args.push('--effort', reasoningEffort);
      if (preciseResume) args.push('--resume', resumeSessionId!);
      return args;
    },

    buildResumeCommand({ cliSessionId }) {
      if (!cliSessionId || !DOUBAO_SESSION_ID.test(cliSessionId)) return null;
      return `doubao --resume ${cliSessionId}`;
    },

    // Resume without a captured id must not fall back to anything implicit.
    resumeRequiresCliSessionId: true,

    checkResumeTargetExists({ cliSessionId }) {
      if (!cliSessionId) return undefined;
      // A malformed id makes `doubao --resume` exit 1 immediately.
      if (!DOUBAO_SESSION_ID.test(cliSessionId)) return false;
      return doubaoSessionExists(cliSessionId);
    },

    async writeInput(pty: PtyHandle, content: string, context) {
      const current = launch;
      const launchCapture = current.capture;
      const submittedContent = launchCapture
        ? doubaoContentWithCaptureId(content, launchCapture.id)
        : content;
      // ESC (7-bit \x1b) and C1 controls (8-bit \x80-\x9f, notably CSI \x9b)
      // can prematurely terminate a bracketed-paste frame (`201~`) or inject
      // arbitrary terminal control sequences in xterm/VT220 emulators. Reject
      // fail-closed before mutating launch state or writing any bytes to PTY.
      if (DOUBAO_PASTE_ESCAPE_CONTROL_RE.test(submittedContent)) {
        return { submitted: false, failureReason: 'doubao_paste_control_character' };
      }
      const startedAt = Date.now();
      if (launchCapture) {
        // A later input must still be able to recover an earlier, longer turn
        // from this same launch generation.
        launchCapture.sinceMs ??= startedAt - 2000;
        launchCapture.windowBytes = Math.max(launchCapture.windowBytes, Buffer.byteLength(submittedContent, 'utf-8') * 2 + 4096);
      }
      // Receipt source, fixed before any byte is written. A fresh launch finds
      // its session through the per-launch capture id; a bound one checks only
      // what its own assignment.md gains after this baseline.
      //
      // `correlationContent` is the exact body the chosen transport delivers:
      // the literal path expands Tab to spaces, the paste path keeps the raw
      // body. The fresh fingerprint lookup must match only that delivered form,
      // never a candidate (raw vs expanded) that was not actually written.
      let correlationContent = submittedContent;
      let receipt: () => SubmitRecheckResult = () => false;
      if (launchCapture) {
        receipt = () => {
          const sid = findDoubaoSessionForSubmit(
            correlationContent,
            launchCapture.sinceMs ?? startedAt - 2000,
            undefined,
            launchCapture.windowBytes,
          );
          if (!sid) return false;
          // A stale write may still return its own SID for the worker's
          // generation fence, but it must not disarm the replacement launch.
          if (current.capture === launchCapture) current.capture = undefined;
          current.sessionId = sid;
          return { submitted: true, cliSessionId: sid, ownershipProven: true };
        };
      } else if (current.sessionId) {
        const sessionId = current.sessionId;
        const assignment = doubaoAssignmentPathForSession(sessionId);
        const baseline = assignment ? doubaoLogSize(assignment) : undefined;
        if (assignment) {
          if (baseline !== undefined) {
            receipt = () => doubaoAssignmentHasInputSince(assignment, baseline, submittedContent)
              ? { submitted: true, cliSessionId: sessionId, ownershipProven: true }
              : false;
          }
        } else if (isDoubaoAssignmentDefinitivelyAbsent(sessionId)) {
          // Cold `--resume` sessions may not have a local assignment.md on disk
          // before the first resumed turn is accepted. Lazily resolve the path
          // inside `receipt()` so the turn confirms once the file lands.
          receipt = () => {
            const resolved = doubaoAssignmentPathForSession(sessionId);
            if (!resolved) return false;
            return doubaoAssignmentHasInputSince(resolved, 0, submittedContent)
              ? { submitted: true, cliSessionId: sessionId, ownershipProven: true }
              : false;
          };
        }
      }
      // Read the authoritative composer before any byte: the empty-box check
      // and the send-key layout both come from this same screen.
      const initialScreen = await captureDoubaoScreen(pty);
      if (current !== launch || context?.submitGuard?.current() === false) return { submitted: false, recheck: receipt };
      context?.submitGuard?.beforeWrite?.();
      if (!initialScreen || doubaoComposerState(initialScreen) !== 'empty') {
        return { submitted: false, failureReason: 'Doubao input box is not confirmed empty; no paste or Enter was sent.' };
      }
      // The footer hint selects the submit key. Doubao ships two key layouts
      // (see doubaoComposerSendMode); the historical Ctrl+S layout is the
      // fallback when the hint cannot be read. In the `Enter send` layout a
      // trailing \x13 is not a submit: Doubao renders it as a literal `^S` in
      // the draft and the turn never leaves the composer (#4550).
      const sendMode = doubaoComposerSendMode(initialScreen ?? '') ?? 'ctrl-s';
      const submitKeyName = sendMode === 'enter' ? 'Enter' : 'C-s';
      const submitByte = sendMode === 'enter' ? '\r' : '\x13';
      const isCurrentWrite = () => current === launch && context?.submitGuard?.current() !== false;
      const receiptBudgetMs = launchCapture
        ? DOUBAO_SUBMIT_CAPTURE_BUDGET_MS
        : (parseTestMsEnv('BOTMUX_TEST_DOUBAO_SUBMIT_RECEIPT_BUDGET_MS') ?? DOUBAO_SUBMIT_RECEIPT_BUDGET_MS);
      // Doubao's native key parser inserts printable text synchronously; LF is
      // Ctrl+J (newline). Control-bearing text (other than Tab, which is
      // expanded below) must not be interpreted as terminal keys and goes
      // through the bracketed-paste path.
      const literalContent = submittedContent.replace(/\r\n?/g, '\n');
      // A raw Tab is swallowed by the 2.41.1 composer and Tab-bearing text is
      // otherwise forced into bracketed paste, where 4+ lines fold into the
      // opaque chip the #4562 guard parks. Expand Tab to spaces first so code
      // indentation rides the literal multi-line path (verified on real PTY).
      const deliveryContent = expandDoubaoTabsToSpaces(literalContent);
      if (!/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(deliveryContent)) {
        // Literal transport writes the Tab-expanded bytes; correlate that exact
        // form so an un-delivered raw-Tab candidate cannot bind a peer session.
        correlationContent = deliveryContent;
        let sent: void | boolean;
        if (pty.submitUnbracketedText) {
          // tmux-pipe: body and the named submit key in one confirmed backend
          // op (tmux 3.8 escapes control bytes in paste buffers to caret notation).
          sent = pty.submitUnbracketedText(deliveryContent, submitKeyName);
        } else if (pty.sendUnbracketedText && pty.sendSpecialKeys) {
          sent = deliveryContent.length === 0 || pty.sendUnbracketedText(deliveryContent);
          if (sent !== false) sent = pty.sendSpecialKeys(submitKeyName);
        } else if (!pty.sendText && (pty.captureViewportAsync || pty.captureCurrentScreen)
          && deliveryContent.length > 0) {
          // Bare byte stream with screen capture: the raw PTY backend handle
          // the worker builds for Doubao (write + renderer snapshot only).
          // Send the body and the mode-selected submit key as two ordered
          // writes, so the key is a distinct input event instead of a byte
          // trailing the body: in the `Enter send` layout a trailing \x13 is
          // inserted as a literal `^S` and never submits (#4550). The pre-write
          // empty-composer check, the post-key receipt wait and the
          // draft-parked recheck/quarantine keep the duplicate/replacement
          // guards; the content-evidence gate stays on the paste path below,
          // where control bytes require a framed paste.
          sent = pty.write(deliveryContent);
          if (sent !== false) sent = pty.write(submitByte);
        } else {
          // Single literal write for transports whose text channel carries the
          // whole body (legacy sendText handles), and for an empty body.
          const input = `${deliveryContent}${submitByte}`;
          sent = pty.sendText ? pty.sendText(input) : pty.write(input);
        }
        if (sent === false) return { submitted: false, recheck: receipt };
        return awaitDoubaoSubmitReceipt(pty, receipt, {
          budgetMs: receiptBudgetMs,
          ...deps.submitClock,
        });
      }
      // Control-bearing text (Tab, …): one bracketed-paste frame (or the
      // backend's paste channel) keeps Tab/newline bytes as paste content; only
      // the mode-selected submit key follows, after screen evidence confirms
      // the draft. Per-line send-keys would turn each embedded newline into Enter.
      const paste = pty.pasteText && pty.sendSpecialKeys
        ? () => pty.pasteText!(submittedContent)
        : () => pty.write(wrapBracketedPaste(submittedContent));
      if (paste() === false) {
        // Never follow an unconfirmed paste with the submit key. An empty
        // composer proves nothing landed; anything else may be a partial draft.
        const screen = await captureDoubaoScreen(pty);
        return screen && doubaoComposerState(screen) === 'empty'
          ? { submitted: false, failureReason: DOUBAO_PASTE_NOT_DELIVERED }
          : { submitted: false, recheck: receipt };
      }
      // 2.37 probes clipboard images asynchronously even for text. Only a
      // fully visible draft reconstructed to the exact content authorizes the
      // key; an opaque collapsed chip or any other unprovable draft parks the
      // write (see awaitDoubaoComposerDraft). A submit key while the paste is
      // still pending is dropped, so wait for evidence instead of retrying.
      const draft = await awaitDoubaoComposerDraft(pty, submittedContent, {
        budgetMs: DOUBAO_PASTE_READY_BUDGET_MS,
        ...deps.submitClock,
        isCurrent: isCurrentWrite,
        receipt,
      });
      if (draft.status === 'receipt') return draft.result;
      if (draft.status !== 'ready' || !isCurrentWrite()) {
        // Replaced/unprovable draft, stale generation or budget lapse: never
        // send the submit key; the receipt recheck stays armed for a manual submit.
        return { submitted: false, recheck: receipt };
      }
      const sent = pty.pasteText && pty.sendSpecialKeys
        ? pty.sendSpecialKeys(submitKeyName)
        : pty.write(submitByte);
      if (sent === false) return { submitted: false, recheck: receipt };
      // assignment.md is appended once doubao sends the turn (later on a cold
      // service start, see DOUBAO_SUBMIT_CAPTURE_BUDGET_MS). A capture miss
      // stays armed for the next input instead of costing the session its
      // resume id; a miss is "unverified" unless the draft is visibly stuck.
      return awaitDoubaoSubmitReceipt(pty, receipt, {
        budgetMs: receiptBudgetMs,
        ...deps.submitClock,
      });
    },

    // A miss whose draft is still in the composer may yet be submitted by
    // hand in the Web terminal: keep that turn attributable and hold later
    // input instead of pasting it onto the draft (never re-pasted).
    quarantineUnconfirmedSubmits: true,
    screenHoldsSubmittedInput: doubaoScreenHoldsSubmittedInput,
    // …and once the draft is gone from the composer (cleared or replaced by
    // hand), stop holding later input behind it.
    screenShowsNoPendingInput: doubaoScreenShowsNoPendingInput,

    completionPattern: undefined,
    readyPattern: DOUBAO_READY_PATTERN,
    busyPattern: DOUBAO_BUSY_FOOTER,
    // Esc is the advertised interrupt (`esc to interrupt`); verified to stop the
    // running tool and return to the composer without exiting the CLI.
    interruptKey: 'esc',
    // A not-logged-in start shows a login QR before the composer exists.
    deferFirstPromptTimeoutUntilReady: true,
    systemHints: BOTMUX_SHELL_HINTS,
    altScreen: true,
    // Doubao loads user skills from ~/Doubao/skills (shared with the desktop app).
    skillsDir: '~/Doubao/skills',
    modelChoices: CLI_MODEL_CHOICES['doubao'],

    async detectModels(options) {
      return (await detectModelCapabilities(options))?.map(entry => entry.slug) ?? null;
    },
    detectModelCapabilities,
  };

  async function detectModelCapabilities(options?: { env?: NodeJS.ProcessEnv }): Promise<DebugModelCapabilities[] | null> {
      // Doubao CLI 2.37.1+ adds read-only `doubao model list --json`
      // (`result.models[].id` / `.name`) and localizes its invalid `--model`
      // diagnostic into Chinese, so the legacy English error probe resolves
      // null on 2.37.1+. Check `doubao --version` asynchronously on demand first
      // (never on adapter construction or session startup), sharing a single 10s
      // deadline across both probes: >= 2.37.1 uses `model list --json`; older
      // versions keep the unsupported `--model` probe unchanged.
      try {
        const bin = cachedBin ??= resolveCommand(rawBin);
        const env: NodeJS.ProcessEnv = {
          ...(options?.env ?? process.env),
          DOUBAO_CLI_NO_UPDATE_CHECK: '1',
        };
        const deadline = now() + DOUBAO_DETECT_TIMEOUT_MS;
        const remainingTimeoutMs = (): number | null => {
          const remaining = Math.floor(deadline - now());
          // Avoid passing <= 0 to spawn, where timeout: 0 disables timeouts.
          return remaining >= 1 ? remaining : null;
        };
        const versionTimeout = remainingTimeoutMs();
        if (versionTimeout === null) return null;
        const versionRes = await execDoubaoProbe(bin, ['--version'], env, versionTimeout);
        if (versionRes.err) return null;
        const version = parseDoubaoVersion(versionRes.stdout || versionRes.stderr);
        if (!version) return null;
        const probeTimeout = remainingTimeoutMs();
        if (probeTimeout === null) return null;
        if (isDoubaoVersionAtLeast(version, DOUBAO_MODEL_LIST_MIN_VERSION)) {
          const listRes = await execDoubaoProbe(bin, ['model', 'list', '--json'], env, probeTimeout, 1024 * 1024);
          if (listRes.err) return null;
          return parseDoubaoModelCapabilitiesJson(listRes.stdout);
        }
        const probeRes = await execDoubaoProbe(bin, ['--model', '__botmux_model_probe__', '-p', 'probe'], env, probeTimeout);
        return parseDoubaoAvailableModels(`${probeRes.stdout}\n${probeRes.stderr}`)
          ?.map(slug => ({ slug, serviceTiers: [] })) ?? null;
      } catch {
        return null;
      }
  }
}
