/**
 * Structured transcript bridge drainer for Google Antigravity CLI (`agy`).
 *
 * Antigravity writes two append-only conversation logs side by side in
 *   ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/
 *   - transcript.jsonl       compact: any long field (content / thinking /
 *                            tool_calls args) is cut to its head and tail
 *                            around a `<truncated N bytes>` marker, and the
 *                            record lists the cut fields in `truncated_fields`;
 *   - transcript_full.jsonl  the same records, untruncated (never carries
 *                            `truncated_fields`).
 * Both hold one line per step in the same order (identical step_index
 * sequence); agy writes the compact line first and the full line 0–3 ms later.
 * The bridge reads the FULL log — a long final reply read from the compact log
 * reached Lark with its middle silently replaced by the marker — and falls
 * back to the compact log only for an agy build that does not write the full
 * one (or the few ms before it is created; see
 * mapAntigravityCompactOffsetToFull for moving a compact bind over). A final
 * read from the compact log that was cut gets an explicit notice appended.
 *
 * Each line is a self-contained JSON object. This drainer distills the log to
 * the shared CodexBridgeEvent shape (the same one codex/cursor drains emit) so
 * the worker can attribute turns and harvest final replies via CodexBridgeQueue
 * WITHOUT teaching the model a `botmux send` command (zero-prompt mode):
 *
 *   - type:"USER_INPUT" (source:"USER_EXPLICIT")            → kind:'user'
 *   - type:"PLANNER_RESPONSE", non-empty string `content`
 *     and NO (non-empty) `tool_calls`                       → provisional
 *                                                             kind:'assistant_final'
 *
 * Provisional terminal — why the final is held back:
 * In ~17% of real turns the planner emits a content-only step while the turn
 * is NOT actually over — "Wait for task X to finish." while a shell tool runs
 * as a BACKGROUND task. The TUI returns to idle, then a SYSTEM_MESSAGE
 * (background-task result / stop-hook) wakes the planner and it continues with
 * new tool calls; the user-facing answer only comes later. Emitting the first
 * content-only step immediately would dequeue the turn and lose the real
 * final. The candidate therefore stays in the drainer STATE until either:
 *   - the next USER_INPUT arrives and no previous task or subagent is pending, or
 *   - the worker's guarded quiet-tick confirms (1s of unchanged offset AND a
 *     viewport that is both not-busy and shows the ready marker) and calls
 *     drain with flushTrailingFinal:true.
 *
 * Pending-task self-attestation — why the screen gate alone is not enough:
 * Background commands and subagents both leave the TUI at a ready composer.
 * A RUNNING GENERIC latches hasPendingTask for command waits; a GENERIC saying
 * "Created the following subagent" records its conversationId even though the
 * launch itself is DONE. Quiet flushes are refused while either wait exists.
 * Command waits end on a task-result SYSTEM_MESSAGE, an error, a foreground
 * tool call, or the next USER_INPUT (legacy agy can omit command callbacks).
 * Subagent waits survive foreground work, errors and unrelated system notices:
 * only that agent's [Message] sender, an explicit manage_subagents kill/kill_all
 * call abandoning the wait, or a new USER_INPUT removes them. Each agent is
 * tracked separately so the first of several replies cannot close the turn.
 *
 * Continuation records cancel a held candidate: a PLANNER_RESPONSE with a
 * foreground tool, GENERIC tool output, or SYSTEM_MESSAGE / ERROR_MESSAGE.
 * Task launch/poll calls preserve it. CHECKPOINT / TASK_NOTIFICATION neither
 * confirm nor cancel (they can follow a real final while the turn is done).
 *
 * Other accepted gaps:
 *   - An EMPTY content/no-tool_calls PLANNER_RESPONSE precedes a
 *     "model output must contain either output text or tool calls" ERROR and a
 *     retry step — it is NOT terminal, so empty records produce no event.
 *   - An interrupted turn emits nothing (the safe failure mode) rather than a
 *     half-answer; the screen idle/termination path still closes the card.
 *
 * USER_INPUT content is agy's own envelope: `<USER_REQUEST>\n<submitted
 * payload>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>…`. The submitted payload is
 * byte-identical to history.jsonl's `display` (what botmux typed), so the
 * envelope is unwrapped here — the bridge fingerprints turns against the
 * submitted text. Every observed USER_INPUT record uses this envelope; if a
 * future agy build stops wrapping, the raw content is used unchanged.
 *
 * Pure I/O. Attribution belongs in CodexBridgeQueue.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { CodexBridgeEvent } from './codex-transcript.js';
import type { AntigravityTranscriptWriteBoundary } from '../utils/cli-usage-limit.js';
import { beginJsonlDrain, iterateJsonlLines, scanJsonlFromFd, scanJsonlFromOffset, type JsonlDrainWindow } from './jsonl-cursor.js';
import { openDatabaseSyncNow } from './sqlite-compat.js';

const CONVERSATION_ID_RE = /^[A-Za-z0-9._-]+$/;
const COMPACT_TRANSCRIPT_NAME = 'transcript.jsonl';
const FULL_TRANSCRIPT_NAME = 'transcript_full.jsonl';

function defaultBrainDir(): string {
  return join(homedir(), '.gemini', 'antigravity-cli', 'brain');
}

function conversationLogPath(conversationId: string | undefined, brainDir: string, name: string): string | null {
  if (!conversationId || !CONVERSATION_ID_RE.test(conversationId)) return null;
  return join(brainDir, conversationId, '.system_generated', 'logs', name);
}

/** Absolute COMPACT transcript path (transcript.jsonl) for a conversation id,
 *  or null when the id is unsafe/empty (it is interpolated directly rather
 *  than discovered by a dir scan). Readers want
 *  {@link resolveAntigravityTranscriptPath}, which prefers the full log. */
export function antigravityTranscriptPath(
  conversationId: string | undefined,
  brainDir: string = defaultBrainDir(),
): string | null {
  return conversationLogPath(conversationId, brainDir, COMPACT_TRANSCRIPT_NAME);
}

/** Absolute FULL transcript path (transcript_full.jsonl), same id rules. */
export function antigravityFullTranscriptPath(
  conversationId: string | undefined,
  brainDir: string = defaultBrainDir(),
): string | null {
  return conversationLogPath(conversationId, brainDir, FULL_TRANSCRIPT_NAME);
}

/** The transcript a reader should use for a conversation: the full log when it
 *  is on disk, else the compact log (an agy build without the full log), else
 *  null. `mapPath` rewrites each candidate before the existence check (the
 *  dashboard's per-session scratch overlay) and the rewritten path is returned. */
export function resolveAntigravityTranscriptPath(
  conversationId: string | undefined,
  opts: { brainDir?: string; mapPath?: (path: string) => string } = {},
): string | null {
  const brainDir = opts.brainDir ?? defaultBrainDir();
  for (const candidate of [
    antigravityFullTranscriptPath(conversationId, brainDir),
    antigravityTranscriptPath(conversationId, brainDir),
  ]) {
    if (!candidate) continue;
    const path = opts.mapPath ? opts.mapPath(candidate) : candidate;
    if (existsSync(path)) return path;
  }
  return null;
}

/** transcript_full.jsonl next to a compact transcript path, or null when
 *  `path` is not a compact transcript. */
export function antigravityFullSiblingPath(path: string): string | null {
  return basename(path) === COMPACT_TRANSCRIPT_NAME ? join(dirname(path), FULL_TRANSCRIPT_NAME) : null;
}

/** transcript.jsonl next to a full transcript path, or null when `path` is not
 *  a full transcript. */
export function antigravityCompactSiblingPath(path: string): string | null {
  return basename(path) === FULL_TRANSCRIPT_NAME ? join(dirname(path), COMPACT_TRANSCRIPT_NAME) : null;
}

/** Whether two transcript paths belong to the same conversation. The compact
 *  and full logs are two views of ONE conversation, so a bind moving from one
 *  to the other is not a `/new` rotation — comparing raw paths would replay
 *  the whole conversation as a fresh one. */
export function isSameAntigravityConversation(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const logsDir = (p: string): string => {
    const name = basename(p);
    return name === COMPACT_TRANSCRIPT_NAME || name === FULL_TRANSCRIPT_NAME ? dirname(p) : p;
  };
  return logsDir(a) === logsDir(b);
}

function stepIdentity(line: string): string | undefined {
  try {
    const obj = JSON.parse(line);
    return Number.isInteger(obj?.step_index) ? `${obj.step_index}:${obj.type}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Re-express a consumed byte offset of transcript.jsonl as the equivalent
 * offset of its transcript_full.jsonl sibling, so a reader that started on the
 * compact log can continue on the full log without re-reading or skipping a
 * record. "After the N-th record" is the same point in both files (one line
 * per step, same order); only the byte lengths differ, so a compact offset can
 * never be used against the full file directly.
 *
 * Returns undefined — the caller stays on the compact log and retries later —
 * when the offset is negative/unsafe, the compact log is shorter than the
 * consumed offset at either the size probe or the byte frontier the scan
 * actually reached (a cut landing between the stat and the scan is caught by
 * the latter), or covers no record before it (it was replaced/truncated:
 * the drainer holds on that, and a mapping from it would land mid-history or
 * at byte 0 of the full log and replay those records), the full log has not
 * yet written all N records as complete lines (it trails the compact log by a
 * few ms), or the first or N-th records disagree on step_index/type (never
 * observed; refuse rather than misalign).
 */
export function mapAntigravityCompactOffsetToFull(
  compactPath: string,
  compactOffset: number,
  fullPath: string,
): number | undefined {
  if (!Number.isSafeInteger(compactOffset) || compactOffset < 0 || !existsSync(fullPath)) return undefined;
  if (compactOffset === 0) return 0;
  try {
    if (statSync(compactPath).size < compactOffset) return undefined;
  } catch {
    return undefined;
  }
  let records = 0;
  let firstLine: string | undefined;
  let lastLine: string | undefined;
  const compact = scanJsonlFromOffset(compactPath, 0, {
    endOffset: compactOffset,
    onLine: line => {
      if (!line.trim()) return;
      records++;
      firstLine ??= line;
      lastLine = line;
    },
  });
  if (!compact) return undefined;
  // The size probe above can race a cut that lands before the scan opens: the
  // stat still saw the full log while the scan only reached an earlier EOF, so
  // N would count the records of the shortened prefix and map to the N-th of
  // those, replaying the tail. Re-check the same invariant against the bytes
  // actually read; a final record consumed without its '\n' rides in
  // pendingTail, and newOffset + its byte length still equals compactOffset.
  if (compact.newOffset + Buffer.byteLength(compact.pendingTail, 'utf8') < compactOffset) return undefined;
  // The drainer also consumes a final record written without its '\n' yet once
  // it parses (newOffset = size); the scan leaves that record in pendingTail.
  if (compact.pendingTail.trim()) {
    records++;
    firstLine ??= compact.pendingTail;
    lastLine = compact.pendingTail;
  }
  if (records === 0) return undefined;
  const origin = stepIdentity(firstLine!);
  const boundary = stepIdentity(lastLine!);
  if (origin === undefined || boundary === undefined) return undefined;

  let seen = 0;
  let mapped: number | undefined;
  let aligned = true;
  scanJsonlFromOffset(fullPath, 0, {
    onLine: (line, lineStart) => {
      if (!aligned || mapped !== undefined || !line.trim()) return;
      seen++;
      if (seen === 1 && stepIdentity(line) !== origin) {
        aligned = false;
        return;
      }
      if (seen < records) return;
      if (stepIdentity(line) !== boundary) {
        aligned = false;
        return;
      }
      mapped = lineStart + Buffer.byteLength(line, 'utf8') + 1;
    },
  });
  return aligned ? mapped : undefined;
}

/**
 * Inverse of {@link mapAntigravityCompactOffsetToFull}: re-express a byte
 * offset in `transcript_full.jsonl` as the equivalent byte offset in its
 * `transcript.jsonl` compact sibling using record count + first/boundary
 * `step_index:type` alignment on single-fd reads (fail closed on any skew).
 */
export function mapAntigravityFullOffsetToCompact(
  fullPath: string,
  fullOffset: number,
  compactPath: string,
): number | undefined {
  if (!Number.isSafeInteger(fullOffset) || fullOffset < 0 || !existsSync(compactPath)) return undefined;
  if (fullOffset === 0) return 0;

  let records = 0;
  let firstLine: string | undefined;
  let lastLine: string | undefined;
  let fullFd: number | undefined;
  try {
    fullFd = openSync(fullPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fullFd);
    if (!st.isFile() || st.size < fullOffset) return undefined;
    const scanned = scanJsonlFromFd(fullFd, 0, {
      endOffset: fullOffset,
      onLine: line => {
        if (!line.trim()) return;
        records++;
        firstLine ??= line;
        lastLine = line;
      },
    });
    if (!scanned) return undefined;
    if (scanned.newOffset + Buffer.byteLength(scanned.pendingTail, 'utf8') < fullOffset) return undefined;
    if (scanned.pendingTail.trim()) {
      records++;
      firstLine ??= scanned.pendingTail;
      lastLine = scanned.pendingTail;
    }
  } catch {
    return undefined;
  } finally {
    if (fullFd !== undefined) {
      try { closeSync(fullFd); } catch { /* ignore */ }
    }
  }
  if (records === 0 || !firstLine || !lastLine) return undefined;
  const origin = stepIdentity(firstLine);
  const boundary = stepIdentity(lastLine);
  if (origin === undefined || boundary === undefined) return undefined;

  let seen = 0;
  let mapped: number | undefined;
  let aligned = true;
  let compactFd: number | undefined;
  try {
    compactFd = openSync(compactPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(compactFd);
    if (!st.isFile()) return undefined;
    const scanned = scanJsonlFromFd(compactFd, 0, {
      onLine: (line, lineStart) => {
        if (!aligned || mapped !== undefined || !line.trim()) return;
        seen++;
        if (seen === 1 && stepIdentity(line) !== origin) {
          aligned = false;
          return;
        }
        if (seen < records) return;
        if (stepIdentity(line) !== boundary) {
          aligned = false;
          return;
        }
        mapped = lineStart + Buffer.byteLength(line, 'utf8') + 1;
      },
    });
    if (!scanned) return undefined;
    if (aligned && mapped === undefined && scanned.pendingTail.trim()) {
      seen++;
      if (seen === 1 && stepIdentity(scanned.pendingTail) !== origin) {
        aligned = false;
      } else if (seen === records) {
        if (stepIdentity(scanned.pendingTail) !== boundary) aligned = false;
        else mapped = scanned.newOffset + Buffer.byteLength(scanned.pendingTail, 'utf8');
      }
    }
  } catch {
    return undefined;
  } finally {
    if (compactFd !== undefined) {
      try { closeSync(compactFd); } catch { /* ignore */ }
    }
  }
  return aligned ? mapped : undefined;
}

/** Appended to a final reply that was read from the compact log with its
 *  content cut (`truncated_fields` lists "content"): the marker alone looks
 *  like model output, and a half reply must not pass as a complete one. */
export const ANTIGRAVITY_TRUNCATED_REPLY_NOTICE =
  '⚠️ 这条回复的中间部分被 Antigravity 的会话日志截掉了（见上文 <truncated … bytes> 处），botmux 没能读到完整内容，请在终端里查看全文。';

function hasTruncatedContent(obj: any): boolean {
  return Array.isArray(obj?.truncated_fields) && obj.truncated_fields.includes('content');
}

const USER_REQUEST_OPEN = '<USER_REQUEST>';
const USER_REQUEST_CLOSE = '\n</USER_REQUEST>';

/** Strip agy's `<USER_REQUEST>` envelope (and its trailing
 *  <ADDITIONAL_METADATA> block), leaving exactly the submitted payload. Falls
 *  back to the raw content if the envelope is absent or malformed.
 *
 *  Uses the LAST close marker: the submitted payload itself can legitimately
 *  contain the literal string `</USER_REQUEST>` (a user asking about XML or
 *  prompt templates), so an indexOf on the first occurrence would truncate the
 *  prompt and break the bridge fingerprint. The newline after the open tag is
 *  skipped only when it is actually present (do not hard-code the +1). */
export function unwrapAntigravityUserInput(content: string): string {
  if (!content.startsWith(USER_REQUEST_OPEN)) return content;
  const afterOpen = USER_REQUEST_OPEN.length;
  const innerStart = content.charCodeAt(afterOpen) === 10 /* \n */ ? afterOpen + 1 : afterOpen;
  const closeAt = content.lastIndexOf(USER_REQUEST_CLOSE);
  if (closeAt < innerStart) return content;
  return content.slice(innerStart, closeAt);
}

/** Early-termination condition carried by a one-shot `schedule` timer
 *  (`DurationSeconds`, never recurring crons or `IsDaemon: true`).
 *  - `'any'`: agy silently cancels the timer when any waking `[Message]`
 *    arrives after the timer was created, without writing a cancel record.
 *  - `'sender'`: agy silently cancels the timer when a waking `[Message]`
 *    arrives whose exact `sender=` matches `senderId` (a specific task or
 *    subagent ID). */
export type AntigravityTimerCondition =
  | { kind: 'any' }
  | { kind: 'sender'; senderId: string };

type AntigravityTimerTaskKind = 'timer' | 'cron' | 'other';

interface AntigravityTimerLaunchHint {
  stepIndex?: number;
  condition: AntigravityTimerCondition;
  hasExplicitDuration?: boolean;
  prompt?: string;
  ambiguousStepless?: boolean;
}

interface AntigravityWakeupSignal {
  sender: string;
  step: number;
}

/** A content-only PLANNER_RESPONSE held as the turn's candidate final until a
 *  later record proves continuation (it gets dropped) or the quiet-tick/next
 *  user turn confirms it (it gets emitted). */
export interface AntigravityTranscriptState {
  /** Incremental file coordinates, deliberately independent of turn state so
   *  flushing/abandoning a reply cannot erase the anti-replay watermark. All
   *  fields are optional for journals and driver states written by older builds. */
  transcriptPath?: string;
  /** `${dev}:${ino}` of the file that supplied the consumed records. */
  transcriptFileIdentity?: string;
  /** Highest observed logical step, retained as diagnostic/recovery metadata.
   *  It is NOT a contiguous consumed floor: physically late lower steps are
   *  represented explicitly by the ranges below. */
  transcriptMaxStepIndex?: number;
  /** Consumed `step_index` ranges partitioned by record type. Antigravity has
   *  one logical record per step/type; ranges compact the ordinary dense case
   *  while retaining holes for physically late records. */
  transcriptConsumedSteps?: { type: string; ranges: { start: number; end: number }[] }[];
  /** Occurrence counts for records without a usable step/type identity. Raw
   *  record hashes distinguish identical text at different times, while counts
   *  preserve genuinely repeated identical legacy records. */
  transcriptConsumedRecordIds?: Record<string, number>;
  /** Last up-to-4-KiB consumed byte frontier. Checked at its own offset on the
   *  next drain, so a same-inode truncate+regrow between polls cannot masquerade
   *  as append-only growth merely because EOF is again beyond the old cursor. */
  transcriptTail?: { start: number; endOffset: number; sha256: string; mtimeMs?: number; ctimeMs?: number };
  /** False when a bounded legacy identity table overflowed. Normal appends may
   *  continue, but re-anchoring must fail closed rather than risk replay. */
  transcriptCursorComplete?: boolean;
  /** Number of proven re-anchors. Non-zero values generation-qualify event
   *  UUIDs because byte offsets restart at zero after truncation/replacement. */
  transcriptGeneration?: number;
  /** 最近一次已确认的后台完成/显式放弃记录。保留原生记录身份，使屏幕等待不依赖 ticker
   *  恰好采样到 RUNNING；同一次 drain 内启动并完成的任务也能解除旧屏幕证据。 */
  backgroundWorkSettledUuid?: string;
  /** Logical boundary for delayed background records appended after a server stop. */
  lastServerRestartStep?: number;
  /** Launch steps for currently tracked subagents and daemons; ordinary commands use taskRuns. */
  backgroundLaunchSteps?: Record<string, number>;
  provisionalFinal?: CodexBridgeEvent;
  sourceTurnId?: string;
  /** Logical step of the current explicit USER_INPUT. A physically late planner
   *  record below this floor belongs to an earlier input and must not become
   *  user-facing progress for the new collecting turn. Step-less legacy records
   *  retain their historical best-effort behavior. */
  currentUserInputStep?: number;
  /** True while a turn opened by USER_INPUT or scheduled_turn_start is still
   *  open (cleared when the turn flushes or is reset). Lets a recurring cron
   *  wakeup distinguish an idle session from an active foreground turn. */
  hasOpenTurn?: boolean;
  /** Shared Server only: an explicit input arrived while its predecessor was
   *  still unresolved. Planner records have no native turn id, so subsequent
   *  output is unattributable and must not be published as the new input's
   *  answer. This state is rebuilt when a reconnect drains the full log. */
  sharedTurnAttributionBlocked?: boolean;
  /** Latest synthetic ambiguous owner, retained so an attach can surface only
   *  the unresolved tail once instead of marking all absorbed history. */
  sharedBlockedSourceTurnId?: string;
  /** Timestamp (ms) of the latest clean text-only PLANNER_RESPONSE observed
   *  while `sharedTurnAttributionBlocked` was active with no pending background
   *  tasks or subagents. Cleared by any subsequent USER_INPUT, tool/error
   *  activity, GENERIC record, or state-changing SYSTEM_MESSAGE so `split-live`
   *  can prove whether a historical overlap converged strictly before `cutoff`. */
  sharedBlockedSettledAtMs?: number;
  /** Timestamp (ms) of the latest substantive record observed while
   *  `sharedTurnAttributionBlocked` was active, ensuring post-cutoff blocked
   *  activity is never mistaken for pre-cutoff convergence. */
  sharedBlockedLastActivityMs?: number;
  /** Shared Server only: monotonic timestamp (ms) of the latest substantive
   *  record folded in the current non-blocked turn, preventing an out-of-order
   *  pre-cutoff text candidate written after post-cutoff foreground activity
   *  from satisfying the pre-cutoff convergence reset. */
  lastSubstantiveActivityMs?: number;
  /** Legacy command wait, separate from subagent waits: foreground work can
   *  clear this even when an agy build omitted the command callback. */
  hasPendingTask?: boolean;
  /** Tracked background command/timer task IDs whose completion notifications
   *  have not yet arrived (deduplicated). When multiple tasks run in parallel,
   *  a completion notification removes only its own ID instead of dropping the
   *  remaining waits. */
  pendingTaskIds?: string[];
  /** A background RUNNING record without a task ID is a separate anonymous
   *  wait. Removing the last known sibling ID must not clear it. */
  hasPendingAnonymousTask?: boolean;
  /** Legacy anonymous-command adjacency projection. Known task IDs use the
   *  per-run journal below so an interleaved RUNNING cannot overwrite their
   *  ownership or completion evidence. */
  pendingTaskRunningStep?: number;
  /** The anonymous command RUNNING step's immediate non-launch DONE successor
   *  landed. invoke_subagent may use this narrower callback-less recovery
   *  signal; the launch alone does not prove an independent command ended. */
  hasPendingTaskResult?: boolean;
  /** Projected known task IDs with their own adjacent DONE evidence. The run
   *  journal is authoritative; this array retains the established carried-state
   *  shape and supports legacy callers that only inspect the projection. */
  pendingTaskResultIds?: string[];
  /** Turn-scoped RUNNING/result journal keyed by task ID (one anonymous slot).
   *  A heuristic recovery keeps a tombstone (`recovered`) until its launching
   *  planner arrives: if the adjacent DONE was actually a sibling slot, the
   *  evidence is retracted and that task becomes pending again. A genuine
   *  completion notification or explicit kill removes the journal entry. For a
   *  notification-addressable `/task-*` ID, an unresolved recovered tombstone
   *  remains turn-blocking so quiet flush cannot destroy it before reconciliation;
   *  legacy IDs and anonymous waits retain their historical recovery behavior. */
  taskRuns?: {
    taskId?: string;
    runningStep?: number;
    resultStep?: number;
    recovered?: boolean;
    /** Preemptible early-termination condition for a one-shot `schedule` timer.
     *  Never set on real background commands, recurring crons, or `never`/`all`
     *  timers. */
    timerCondition?: AntigravityTimerCondition;
    /** Classification of `Task Description:` on the RUNNING record so late or
     *  stepless timer correlation never attaches to a real command or `Cron:`. */
    timerTaskKind?: AntigravityTimerTaskKind;
  }[];
  /** Outstanding command and child identities from superseded turns, kept
   *  without blocking the current turn. Legacy untagged entries are commands.
   *  A server stop releases only work whose launch does not follow it. */
  foldedCommandRuns?: {
    taskId: string;
    runningStep?: number;
    timerTaskKind?: 'other';
    kind?: 'subagent';
    /** USER_INPUT lower bound when the child creation had no native step. */
    ownerStep?: number;
  }[];
  /** DONE slots observed before their adjacent RUNNING record. A later RUNNING
   *  consumes the exact `runningStep + 1` entry and applies the same sibling
   *  batch check as a normally ordered result. */
  unmatchedDoneSteps?: number[];
  /** Every observed PLANNER_RESPONSE tool-call range in the current turn.
   *  Physical write order is not logical provenance: a newer planner must not
   *  erase an older range whose GENERIC records have not all landed yet. */
  toolCallBatches?: { startStep: number; endStep: number }[];
  /** Turn-scoped launch hints for one-shot preemptible `schedule` timers whose
   *  `GENERIC RUNNING` record has not yet landed. */
  pendingTimerHints?: AntigravityTimerLaunchHint[];
  /** Bounded turn-scoped waking `[Message]` observations (deduplicated by
   *  sender, capped at 64, cleared at turn end) so all physical write orders
   *  between `PLANNER_RESPONSE`, `GENERIC RUNNING`, and `SYSTEM_MESSAGE`
   *  deterministically settle preempted one-shot timers. */
  pendingWakeupSignals?: AntigravityWakeupSignal[];
  /** Logical `step_index` values of `GENERIC` records that physically landed
   *  before their launching `PLANNER_RESPONSE` batch (pruned automatically as
   *  soon as that batch arrives). Prevents a late `PLANNER_RESPONSE(schedule)`
   *  for an already-completed timer/step from leaving a zombie hint. */
  observedOrphanGenericSteps?: number[];
  /** Launched subagents whose first notifications have not arrived,
   *  deduplicated by id. A notification can request guidance rather than
   *  finish the work; send_message does not re-arm this wait because it does
   *  not promise a reply. An array keeps carried worker state serializable. */
  pendingSubagentIds?: string[];
  /** IDs of background tasks and subagents stopped by a server restart or forcibly
   *  released by the summary-DB idle reconciliation. They are excluded from the pending
   *  predicate and their late still-running/terminal callbacks are isolated in
   *  SYSTEM_MESSAGE routing so they cannot be mis-paired onto a newer task.
   *  Carried across explicit USER_INPUT as well (deduped) so a stale callback
   *  from an older turn cannot settle the next turn's new wait. */
  releasedOrphanTaskIds?: string[];
  /** Daemon task IDs intentionally excluded from turn-blocking waits. Their
   *  completion/scheduled notifications must not settle an anonymous command. */
  ignoredDaemonTaskIds?: string[];
  /** Subset of `ignoredDaemonTaskIds` still live in Antigravity's TUI footer
   *  (removed on confirmed kill, non-schedule terminal exit, or global cancel). */
  activeDaemonTaskIds?: string[];
  /** Subset of `activeDaemonTaskIds` launched via `schedule(IsDaemon: true)` or
   *  as a one-shot `schedule(DurationSeconds)` timer. Their sender-bearing
   *  wakeups carry arbitrary user-defined prompts (never mistaken for terminal
   *  task exits) and open autonomous scheduled turns. */
  scheduleDaemonTaskIds?: string[];
  /** Subset of `scheduleDaemonTaskIds` that are one-shot `schedule(DurationSeconds)`
   *  timers (not `IsDaemon: true` standing crons). They do not block turn idle
   *  or queued user input, emit `scheduled_task_created` so their later wakeup
   *  opens an anchored `scheduled_turn_start`, and automatically retire on
   *  their single wakeup fire (or on confirmed kill, `TimerCondition`
   *  preemption, or global cancel). */
  oneShotScheduleTaskIds?: string[];
  /** Optional early-termination `TimerCondition` metadata for active
   *  `oneShotScheduleTaskIds`. When a matching post-launch waking `[Message]`
   *  arrives, Antigravity silently cancels the timer without a cancel record;
   *  retiring it here keeps TUI footer accounting in sync. */
  oneShotScheduleTimers?: {
    taskId: string;
    runningStep?: number;
    timerCondition?: AntigravityTimerCondition;
  }[];
  /** Turn-scoped subset of `activeDaemonTaskIds` launched since the latest
   *  explicit `USER_INPUT`. Cleared on `USER_INPUT` and turn flush so late
   *  attach replay never classifies pre-existing history daemons as new. */
  currentTurnDaemonTaskIds?: string[];
  /** `manage_task(Action="kill")` calls for active/known daemons awaiting their
   *  `GENERIC` `DONE` confirmation (a `GENERIC ERROR` leaves the daemon active).
   *  Carried across turn/interrupt resets via `ignoredDaemonTaskState` so a
   *  late kill result still settles the daemon after an interrupt or new input. */
  pendingDaemonKills?: { taskId: string; stepIndex?: number; isSchedule?: boolean }[];
  /** Ephemeral launch hints for non-blocking background calls (`IsDaemon: true`
   *  standing daemons/crons and one-shot `schedule(DurationSeconds)` timers) in
   *  the latest tool_calls batch so they are not latched as turn-blocking waits.
   *  Mixed batches retain ordinary descriptions and logical-step hints: only
   *  positive launch correlation may exclude a RUNNING record; unresolved
   *  description collisions stay pending. */
  pendingDaemonHints?: {
    allDaemon?: boolean;
    allScheduleDaemon?: boolean;
    descriptions?: string[];
    scheduleDescriptions?: string[];
    nonDaemonDescriptions?: string[];
    /** Stepless one-shot `schedule(DurationSeconds)` hints for records lacking
     *  `step_index`. Each entry retains its normalized single-line prompt and
     *  optional `TimerCondition` so ambiguous batches fail closed. */
    oneShotScheduleHints?: { prompt?: string; timerCondition?: AntigravityTimerCondition }[];
    /** GENERIC's logical step is the planner step plus the tool call's
     *  one-based ordinal. A matching step + description can disambiguate a
     *  mixed batch even when another candidate shares the description. */
    stepHints?: {
      stepIndex: number;
      isDaemon: boolean;
      isSchedule?: boolean;
      isOneShotSchedule?: boolean;
      timerCondition?: AntigravityTimerCondition;
      descriptions: string[];
    }[];
  };
  /** True when the latest substantive record in the current turn was an
   *  ERROR_MESSAGE, ERROR, or failed PLANNER_RESPONSE. Cleared only by a
   *  subsequent planner/tool/task recovery record with a strictly newer
   *  logical `step_index`; preserved across no-ops and out-of-order older
   *  records so a later explicit USER_INPUT does not misclassify an
   *  unrecovered error turn as superseded. */
  endedWithError?: boolean;
  /** Logical `step_index` of the latched error record when all latched errors
   *  in the current turn carried numeric steps. */
  errorStep?: number;
  /** True when the active error latch merged both step-indexed and unindexed
   *  error records in the current turn, making recovery order uncomparable
   *  and disqualifying the pure-legacy step-less content fallback. */
  errorLatchMixed?: boolean;
}

/** Terminal error code emitted when a newer explicit `USER_INPUT` arrives
 *  while an Antigravity turn has pending background work (or an open adopt
 *  sourceTurnId) and no unrecovered error is latched. */
export const ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE = 'antigravity_turn_superseded';
export const ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE = 'antigravity_shared_turn_overlap';

/**
 * Silent-turn protocol tokens matching `BRIDGE_NOTHING_TO_SEND_SENTINEL` and
 * `BRIDGE_NO_REPLY_SENTINEL_LEGACY` in `bridge-fallback-gate.ts` (declared
 * locally to avoid a circular import with `bridge-fallback-gate.ts`).
 */
const ANTIGRAVITY_SILENT_SENTINEL_TOKENS = [
  'BOTMUX_NOTHING_TO_SEND',
  'BOTMUX_NO_REPLY',
] as const;

const ANTIGRAVITY_SILENT_SENTINEL_ALT = ANTIGRAVITY_SILENT_SENTINEL_TOKENS.join('|');
const WRAPPED_SILENT_SENTINEL_RE_BODY =
  `(?:\\*\\*\\s*(?:(\`{1,3})\\s*(?:${ANTIGRAVITY_SILENT_SENTINEL_ALT})\\s*\\1|(?:${ANTIGRAVITY_SILENT_SENTINEL_ALT}))\\s*\\*\\*|__\\s*(?:${ANTIGRAVITY_SILENT_SENTINEL_ALT})\\s*__|(\`{1,3})\\s*(?:${ANTIGRAVITY_SILENT_SENTINEL_ALT})\\s*\\2|(?:${ANTIGRAVITY_SILENT_SENTINEL_ALT}))`;
const STANDALONE_SILENT_SENTINEL_LINE_RE = new RegExp(`^${WRAPPED_SILENT_SENTINEL_RE_BODY}$`);
const TRAILING_SILENT_SENTINEL_MARKER_RE = new RegExp(
  `(?:^|[\\s.,!?;:。，！？；：…—–\\-)\\]）】》"'“”])${WRAPPED_SILENT_SENTINEL_RE_BODY}$`,
);
const TRAILING_SILENT_SENTINEL_BODY_RE = new RegExp(`${WRAPPED_SILENT_SENTINEL_RE_BODY}$`);
const CLOSING_CODE_FENCE_RE = /^(`{3,}|~{3,})$/;
const FORMAT_CHAR_RE = /\p{Cf}/u;

function normalizeSilentSentinelCheckText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\p{Cf}/gu, '');
}

/** Remove the matched line and any blank lines separating it from real prose. */
function silentSentinelLineCut(text: string, lineStart: number): number {
  let cut = lineStart;
  if (cut > 0 && text[cut - 1] === '\n') cut -= 1;
  while (cut > 0) {
    const previousStart = text.lastIndexOf('\n', cut - 1) + 1;
    if (text.slice(previousStart, cut).trim().length > 0) break;
    cut = previousStart > 0 ? previousStart - 1 : 0;
  }
  return cut;
}

/** Return the normalized-text cut for exactly one trailing sentinel layer. */
function trailingSilentSentinelCut(normalized: string): number | undefined {
  const lines = normalized.split('\n');
  const lineStarts: number[] = [];
  let nextStart = 0;
  for (const line of lines) {
    lineStarts.push(nextStart);
    nextStart += line.length + 1;
  }

  let end = lines.length - 1;
  while (end >= 0 && lines[end]!.trim().length === 0) end -= 1;
  if (end < 0) return undefined;

  const lastLine = lines[end]!.trim();
  const closeFence = CLOSING_CODE_FENCE_RE.exec(lastLine);
  if (closeFence) {
    const fenceChar = closeFence[1]![0]!;
    const fenceLen = closeFence[1]!.length;
    const openFenceRe = new RegExp(`^(${fenceChar}{3,})\\s*[A-Za-z0-9_-]*$`);
    let openIdx = -1;
    let sawSentinel = false;
    let allSentinels = true;
    for (let i = end - 1; i >= 0; i--) {
      const candidate = lines[i]!.trim();
      const openFence = openFenceRe.exec(candidate);
      // Markdown permits a longer closing fence, but not a shorter one.
      if (openFence && openFence[1]!.length <= fenceLen) {
        openIdx = i;
        break;
      }
      if (candidate.length === 0) continue;
      if (STANDALONE_SILENT_SENTINEL_LINE_RE.test(candidate)) {
        sawSentinel = true;
      } else {
        allSentinels = false;
        break;
      }
    }
    if (openIdx >= 0 && sawSentinel && allSentinels) {
      return silentSentinelLineCut(normalized, lineStarts[openIdx]!);
    }
  }

  if (STANDALONE_SILENT_SENTINEL_LINE_RE.test(lastLine)) {
    return silentSentinelLineCut(normalized, lineStarts[end]!);
  }
  if (!TRAILING_SILENT_SENTINEL_MARKER_RE.test(lastLine)) return undefined;

  // For an inline marker, retain punctuation and remove only the marker plus
  // immediately preceding horizontal whitespace (e.g. "done. TOKEN" -> "done.").
  const body = TRAILING_SILENT_SENTINEL_BODY_RE.exec(lastLine);
  if (!body) return undefined;
  const rawLastLine = lines[end]!;
  const leadingWhitespace = rawLastLine.length - rawLastLine.trimStart().length;
  let markerStart = body.index;
  while (markerStart > 0 && /[\t ]/.test(lastLine[markerStart - 1]!)) markerStart -= 1;
  return lineStarts[end]! + leadingWhitespace + markerStart;
}

/** Map a normalized line/regex cut back to the original string without
 *  normalizing or deleting formatting characters from the preserved prefix. */
function originalOffsetForNormalizedOffset(text: string, target: number): number {
  let original = 0;
  let normalized = 0;
  while (original < text.length) {
    if (normalized === target) return original;
    if (text[original] === '\r') {
      original += text[original + 1] === '\n' ? 2 : 1;
      normalized += 1;
      continue;
    }
    const codePoint = text.codePointAt(original)!;
    const width = codePoint > 0xFFFF ? 2 : 1;
    if (!FORMAT_CHAR_RE.test(String.fromCodePoint(codePoint))) normalized += width;
    original += width;
  }
  return text.length;
}

/**
 * Whether `text` explicitly terminates with a silent-turn sentinel
 * (`BOTMUX_NOTHING_TO_SEND` or legacy `BOTMUX_NO_REPLY`), including:
 * - bare or repeated sentinel lines (with arbitrary surrounding whitespace);
 * - inline-backtick, bold, or fenced-code-block wrapped sentinels;
 * - prefix narration / multi-line waiting text ending with a standalone
 *   sentinel line or a delimited trailing sentinel marker.
 *
 * Mid-body mentions followed by prose/punctuation and identifier substrings
 * (e.g. `MY_BOTMUX_NO_REPLY_FLAG`) are not matched.
 */
export function hasAntigravityTrailingSilentSentinel(text: string | undefined): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (!ANTIGRAVITY_SILENT_SENTINEL_TOKENS.some(token => text.includes(token))) return false;
  return trailingSilentSentinelCut(normalizeSilentSentinelCheckText(text)) !== undefined;
}

/** Peel one recognized trailing sentinel layer while preserving the original
 *  non-sentinel prefix byte-for-byte. Repeated mixed forms are peeled by the
 *  background renderer until stable before the shared `bridgePostText` pass. */
export function stripAntigravityTrailingSilentSentinel(text: string): string {
  if (text.length === 0 || !ANTIGRAVITY_SILENT_SENTINEL_TOKENS.some(token => text.includes(token))) return text;
  const cut = trailingSilentSentinelCut(normalizeSilentSentinelCheckText(text));
  return cut === undefined ? text : text.slice(0, originalOffsetForNormalizedOffset(text, cut));
}

/** Real background-task launches emit GENERIC with status RUNNING (and optional
 *  leading `Created At:` metadata before the launch header line). Completed or
 *  failed foreground tool outputs (status DONE / ERROR) such as read_file or
 *  run_command can quote historical transcript/log text containing the same
 *  phrase and must never latch a phantom pending task. Only status-less
 *  legacy records fall back to matching the header line. (PR #4063) */
const BACKGROUND_TASK_HEADER_LINE_RE = /^(?:Created At: [^\r\n]+\r?\n|\r?\n)*([^\r\n]+)/i;
const BACKGROUND_TASK_PHRASES = ['tool is ', 'command ', ''].map(prefix => prefix + 'running as a background task');
const BACKGROUND_TASK_PHRASE_RE = new RegExp(`^(?:${BACKGROUND_TASK_PHRASES.join('|')})\\b`, 'i');
const BACKGROUND_TASK_ID_RE = /\b(?:with\s+)?task\s+id:?\s*([A-Za-z0-9._/-]+)/i;
const TASK_NOTIFICATION_ID_RE = /\/task-[A-Za-z0-9._-]+$/;
// Antigravity's NotificationTimeoutSeconds fires a non-terminal progress notice
// from the same `.../task-<n>` sender while the command is still executing.
// Match the notice's fixed template ("Background command is still running after
// 600s: <command>"), not a loose prefix: schedule/timer wakeups reuse the same
// task sender with ARBITRARY user-defined prompt text, and a prompt that merely
// starts with "Background task is still running" must still settle the wait.
const TASK_STILL_RUNNING_RE = /^Background (?:command|task) is still running after\s+\d+\s*(?:s|sec(?:ond)?s?)\s*:/i;
const SUBAGENT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMER_TASK_DESC_RE = /^Timer:/i;
const CRON_TASK_DESC_RE = /^Cron:/i;
const TIMER_TASK_PROMPT_RE = /^Timer:[^,\r\n]*,\s*Prompt:\s*(.+)$/i;
const MESSAGE_PRIORITY_LOW_RE = /(?:^|\s)priority=MESSAGE_PRIORITY_LOW(?:\s|$)/;
const MESSAGE_PRIORITY_HIGH_RE = /(?:^|\s)priority=MESSAGE_PRIORITY_HIGH(?:\s|$)/;
const MAX_PENDING_WAKEUP_SIGNALS = 64;
const LEGACY_TASK_RESULT_RE = /^[Tt]ask(?:\s+id)?\s*:?[ \t]*"?([A-Za-z0-9._/-]+)"?[ \t]+(?:finished|completed|was cancel(?:l)?ed|failed|timed out)\b/;
// Unheaded cancellation is necessarily a coarse recovery signal. Restrict the
// clear-all reset to an explicit user/request/turn cancellation (or a terse
// leading "canceled/interrupted/aborted"); a notice about one background task
// must not erase unrelated command/subagent waits that are still outstanding.
const SYSTEM_CANCEL_RE = /^(?:(?:the\s+)?user\s+)?(?:cancell?ed|interrupted|aborted)\b|^(?:the\s+)?(?:(?:user\s+)?request|turn)\s+(?:was\s+)?(?:cancell?ed|interrupted|aborted)\b/i;
const SYSTEM_SINGLE_TASK_CANCEL_RE = /^(?:the\s+)?(?:background\s+)?task\s+(?:was\s+)?(?:cancell?ed|interrupted|aborted)\b/i;

function backgroundTaskHeaderLine(obj: any): string {
  const content = typeof obj?.content === 'string' ? obj.content : '';
  const line = content.match(BACKGROUND_TASK_HEADER_LINE_RE)?.[1]?.trim() ?? '';
  if (!line || /^Created At:/i.test(line)) return '';
  return line;
}

function isBackgroundTaskRunningRecord(obj: any): boolean {
  if (obj?.type !== 'GENERIC') return false;
  if (obj?.status === 'RUNNING') return true;
  if (obj?.status !== undefined) return false;
  return BACKGROUND_TASK_PHRASE_RE.test(backgroundTaskHeaderLine(obj));
}

function backgroundTaskId(obj: any): string | undefined {
  const header = backgroundTaskHeaderLine(obj);
  if (!header || /^Task Description:/i.test(header)) return undefined;
  return header.match(BACKGROUND_TASK_ID_RE)?.[1];
}

function backgroundTaskDescription(obj: any): string | undefined {
  const content = typeof obj?.content === 'string' ? obj.content : '';
  const line = content.match(/(?:^|\n)Task Description:\s*([^\r\n]+)/i)?.[1]?.trim();
  return line || undefined;
}

/** A compact cut can hide the rest of a launch, but cannot change an already
 *  visible header, closed conversationId string, or delimited task ID. */
function matchesClippedLaunchHead(head: string, id: string | undefined, child: boolean): boolean {
  const timestampLabels = child ? ['Created At: ', 'Completed At: '] : ['created at: '];
  const lines = head.split(/\r\n?|\n/);
  for (const [i, line] of lines.entries()) {
    const atCut = i === lines.length - 1;
    const timestamp = child ? line : line.toLowerCase();
    if (!line.trim() || timestampLabels.some(label => timestamp.startsWith(label)
      && (atCut || timestamp.length > label.length))) continue;
    if (atCut && timestampLabels.some(label => label.startsWith(timestamp))) return true;

    if (child) {
      let rest = lines.slice(i).join('\n');
      for (const token of ['Created the following subagent:', '{', '"conversationId"', ':', `"${id}"`]) {
        if (token.startsWith(rest)) return true;
        if (!rest.startsWith(token)) return false;
        rest = rest.slice(token.length).trimStart();
      }
      return true;
    }

    const header = line.trimStart();
    if (!BACKGROUND_TASK_PHRASE_RE.test(header)) {
      return atCut && BACKGROUND_TASK_PHRASES.some(phrase => phrase.startsWith(header.toLowerCase()));
    }
    const label = /\btask\s+id\b:?\s*/i.exec(header);
    if (!label) return atCut || id === undefined;
    if (id === undefined) return false;
    const value = header.slice(label.index + label[0].length);
    if (atCut && id.startsWith(value)) return true;
    const task = BACKGROUND_TASK_ID_RE.exec(header.slice(label.index));
    return task?.index === 0 && task[1] === id;
  }
  return true;
}

export interface AntigravityDrainResult {
  events: CodexBridgeEvent[];
  /** How the cursor preamble resolved the transcript read (`skip` on hold/unreadable/missing). */
  readKind?: 'read' | 'idle' | 'skip';
  /** Byte offset of the last fully-parsed line + its trailing \n. The next
   *  drain should pass this back as fromOffset. */
  newOffset: number;
  /** True when `newOffset` belongs to a new file coordinate system. Recovery
   *  must not compare these offsets with journal byte floors from the old one. */
  reanchored?: boolean;
  /** A line written without its terminating \n yet — informational; only
   *  complete lines produce events. */
  pendingTail: string;
  /** Carried candidate terminal; pass back on the next drain. */
  state: AntigravityTranscriptState;
}

export interface AntigravityDrainOptions {
  /** Worker-only: release the held trailing candidate after the viewport
   *  quiet-tick probe confirmed the TUI is idle and on the ready marker. */
  flushTrailingFinal?: boolean;
  /** A quiet viewport attests only the candidate and offset it observed. */
  expectedTrailingFinal?: { uuid: string; offset: number };
  /** Bind replies to native inputs when a person can also type in the pane. */
  adoptMode?: boolean;
  /** Shared Antigravity Server: track native input UUIDs, require exact queue
   *  matching, and poison unattributable overlapping turns instead of assigning
   *  a predecessor's late final to the newest input. */
  sharedServerMode?: boolean;
  /** Optional `split-live` attach cutoff (ms). Historical replay still tracks
   *  overlaps honestly; a post-cutoff `USER_INPUT` (`timestampMs >= cutoff`)
   *  may clear a pre-cutoff state/block only when that entire historical
   *  episode had already settled cleanly strictly before `cutoff` with zero
   *  pending work and zero post-cutoff blocked activity. */
  sharedTurnOverlapSinceMs?: number;
  /** Scheduled daemon task IDs restored from the durable anchor store so a
   *  restarted worker recognizes recurring cron wakeups after baselining to EOF. */
  knownScheduledTaskIds?: ReadonlySet<string>;
}

export function recordTimestampMs(rec: any): number {
  const ms = Date.parse(rec?.created_at);
  return Number.isFinite(ms) ? ms : Date.now();
}

function cloneState(state: AntigravityTranscriptState | undefined): AntigravityTranscriptState {
  const candidate = state?.provisionalFinal;
  return {
    ...(state?.backgroundWorkSettledUuid ? { backgroundWorkSettledUuid: state.backgroundWorkSettledUuid } : {}),
    ...(candidate ? { provisionalFinal: { ...candidate } } : {}),
    ...restartBoundaryState(state),
    ...pendingState(state),
    ...daemonHintState(state),
    ...transcriptCursorState(state),
    ...(state?.sourceTurnId ? { sourceTurnId: state.sourceTurnId } : {}),
    ...(state?.currentUserInputStep !== undefined ? { currentUserInputStep: state.currentUserInputStep } : {}),
    ...(state?.hasOpenTurn ? { hasOpenTurn: true } : {}),
    ...(state?.sharedTurnAttributionBlocked ? { sharedTurnAttributionBlocked: true } : {}),
    ...(state?.sharedBlockedSourceTurnId ? { sharedBlockedSourceTurnId: state.sharedBlockedSourceTurnId } : {}),
    ...(state?.sharedTurnAttributionBlocked && typeof state.sharedBlockedSettledAtMs === 'number'
      ? { sharedBlockedSettledAtMs: state.sharedBlockedSettledAtMs } : {}),
    ...(state?.sharedTurnAttributionBlocked && typeof state.sharedBlockedLastActivityMs === 'number'
      ? { sharedBlockedLastActivityMs: state.sharedBlockedLastActivityMs } : {}),
    ...(typeof state?.lastSubstantiveActivityMs === 'number'
      ? { lastSubstantiveActivityMs: state.lastSubstantiveActivityMs } : {}),
    ...(state?.endedWithError ? { endedWithError: true } : {}),
    ...(state?.endedWithError && !state.errorLatchMixed
      && typeof state.errorStep === 'number' && Number.isInteger(state.errorStep)
      ? { errorStep: state.errorStep } : {}),
    ...(state?.endedWithError && state.errorLatchMixed ? { errorLatchMixed: true } : {}),
  };
}

function transcriptCursorState(state: AntigravityTranscriptState | undefined): AntigravityTranscriptState {
  const maxStep = state?.transcriptMaxStepIndex;
  const generation = state?.transcriptGeneration;
  const consumedSteps = state?.transcriptConsumedSteps?.flatMap(entry =>
    typeof entry?.type === 'string' && Array.isArray(entry.ranges)
      ? [{
        type: entry.type,
        ranges: entry.ranges.flatMap(range =>
          Number.isSafeInteger(range?.start) && Number.isSafeInteger(range?.end)
            && range.start >= 0 && range.end >= range.start
            ? [{ start: range.start, end: range.end }] : []),
      }]
      : []);
  const consumedRecordIds = Object.fromEntries(
    Object.entries(state?.transcriptConsumedRecordIds ?? {}).flatMap(([id, count]) =>
      /^[a-f0-9]{64}$/.test(id) && Number.isSafeInteger(count) && count > 0 ? [[id, count]] : []),
  );
  const tail = state?.transcriptTail;
  return {
    ...(typeof state?.transcriptPath === 'string' ? { transcriptPath: state.transcriptPath } : {}),
    ...(typeof state?.transcriptFileIdentity === 'string'
      ? { transcriptFileIdentity: state.transcriptFileIdentity } : {}),
    ...(typeof maxStep === 'number' && Number.isSafeInteger(maxStep)
      ? { transcriptMaxStepIndex: maxStep } : {}),
    ...(consumedSteps?.length ? { transcriptConsumedSteps: consumedSteps } : {}),
    ...(Object.keys(consumedRecordIds).length > 0 ? { transcriptConsumedRecordIds: consumedRecordIds } : {}),
    ...(tail && Number.isSafeInteger(tail.start) && Number.isSafeInteger(tail.endOffset)
      && tail.start >= 0 && tail.endOffset >= tail.start && /^[a-f0-9]{64}$/.test(tail.sha256)
      ? { transcriptTail: {
        start: tail.start, endOffset: tail.endOffset, sha256: tail.sha256,
        ...(typeof tail.mtimeMs === 'number' && Number.isFinite(tail.mtimeMs) ? { mtimeMs: tail.mtimeMs } : {}),
        ...(typeof tail.ctimeMs === 'number' && Number.isFinite(tail.ctimeMs) ? { ctimeMs: tail.ctimeMs } : {}),
      } } : {}),
    ...(typeof state?.transcriptCursorComplete === 'boolean'
      ? { transcriptCursorComplete: state.transcriptCursorComplete } : {}),
    ...(typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0
      ? { transcriptGeneration: generation } : {}),
  };
}

/** Keep a bounded tail of released orphan IDs so stale notifications from old
 *  tasks stay isolatable across flushes/turns without unbounded state growth. */
const MAX_RELEASED_ORPHAN_IDS = 256;
const MAX_FOLDED_COMMAND_RUNS = 256;

function foldedCommandState(
  state: AntigravityTranscriptState | undefined,
): Pick<AntigravityTranscriptState, 'foldedCommandRuns'> {
  return state?.foldedCommandRuns?.length ? { foldedCommandRuns: state.foldedCommandRuns } : {};
}

export function foldOutstandingCommands(state: AntigravityTranscriptState): Pick<AntigravityTranscriptState, 'foldedCommandRuns'> {
  const pending = new Set([...(state.pendingTaskIds ?? []), ...unresolvedRecoveredTaskIds(state)]);
  if (!pending.size && !state.pendingSubagentIds?.length) return foldedCommandState(state);
  const folded = new Map(state.foldedCommandRuns?.map(run => [run.taskId, run]));
  const runs = new Map(state.taskRuns?.map(run => [run.taskId, run]));
  for (const taskId of pending) {
    const run = runs.get(taskId);
    if (run?.timerCondition || run?.timerTaskKind === 'timer' || run?.timerTaskKind === 'cron') continue;
    folded.set(taskId, { taskId, runningStep: run?.runningStep, timerTaskKind: run?.timerTaskKind });
  }
  for (const taskId of state.pendingSubagentIds ?? []) {
    const runningStep = state.backgroundLaunchSteps?.[taskId];
    folded.set(taskId, { taskId, kind: 'subagent',
      ...(runningStep !== undefined ? { runningStep } : { ownerStep: state.currentUserInputStep }),
    });
  }
  return folded.size ? { foldedCommandRuns: [...folded.values()].slice(-MAX_FOLDED_COMMAND_RUNS) } : {};
}

function removeFoldedRun(state: AntigravityTranscriptState, taskId: string, kind?: 'subagent'): AntigravityTranscriptState {
  if (!state.foldedCommandRuns?.some(run => run.taskId === taskId && run.kind === kind)) return state;
  const { foldedCommandRuns, ...rest } = state;
  const remaining = foldedCommandRuns.filter(run => run.taskId !== taskId || run.kind !== kind);
  return remaining.length ? { ...rest, foldedCommandRuns: remaining } : rest;
}

function boundedReleasedOrphanIds(ids: readonly string[] | undefined): string[] | undefined {
  if (!ids?.length) return undefined;
  const unique = [...new Set(ids)];
  return unique.length > MAX_RELEASED_ORPHAN_IDS
    ? unique.slice(unique.length - MAX_RELEASED_ORPHAN_IDS)
    : unique;
}

function releasedOrphanState(
  state: AntigravityTranscriptState | undefined,
  stoppedIds?: Iterable<string>,
): Pick<AntigravityTranscriptState, 'releasedOrphanTaskIds'> {
  const ids = boundedReleasedOrphanIds(stoppedIds
    ? [...(state?.releasedOrphanTaskIds ?? []), ...stoppedIds]
    : state?.releasedOrphanTaskIds);
  return ids?.length ? { releasedOrphanTaskIds: ids } : {};
}

/** Clear only turn-scoped state. Cursor identity/consumed records survive a
 *  quiet flush or an interrupted owner, otherwise the next shrink could replay
 *  the very history that the just-finished turn consumed. Bounded released-task
 *  provenance also survives so a stale late callback after the flush/new input
 *  cannot settle the next turn's wait. */
export function clearAntigravityTranscriptTurnState(
  state: AntigravityTranscriptState | undefined,
  opts?: { clearSharedTurnBlock?: boolean; knownScheduledTaskIds?: ReadonlySet<string> },
): AntigravityTranscriptState {
  const keepSharedBlock = opts?.clearSharedTurnBlock !== true;
  return {
    ...ignoredDaemonTaskState(state),
    ...restartBoundaryState(state, [...(state?.activeDaemonTaskIds ?? []), ...(opts?.knownScheduledTaskIds ?? [])]),
    ...transcriptCursorState(state),
    ...releasedOrphanState(state),
    ...foldedCommandState(state),
    ...(keepSharedBlock && state?.sharedTurnAttributionBlocked ? { sharedTurnAttributionBlocked: true } : {}),
    ...(keepSharedBlock && state?.sharedBlockedSourceTurnId ? { sharedBlockedSourceTurnId: state.sharedBlockedSourceTurnId } : {}),
    ...(keepSharedBlock && state?.sharedTurnAttributionBlocked && typeof state.sharedBlockedSettledAtMs === 'number'
      ? { sharedBlockedSettledAtMs: state.sharedBlockedSettledAtMs } : {}),
    ...(keepSharedBlock && state?.sharedTurnAttributionBlocked && typeof state.sharedBlockedLastActivityMs === 'number'
      ? { sharedBlockedLastActivityMs: state.sharedBlockedLastActivityMs } : {}),
  };
}

/** Clear a latched shared-server overlap block once the CLI has authoritatively
 *  returned to idle (e.g. OSC `program-status = idle` after draining EOF) or
 *  past a `split-live` attach cutoff with no live pending work. Fail-closed:
 *  refuses to clear while background tasks or subagents remain pending. */
export function clearAntigravitySharedTurnBlock(
  state: AntigravityTranscriptState | undefined,
): AntigravityTranscriptState | undefined {
  if (!state?.sharedTurnAttributionBlocked) return state;
  if (hasAntigravityPendingTasks(state)) return state;
  return clearAntigravityTranscriptTurnState(state, { clearSharedTurnBlock: true });
}

const MAX_CURSOR_STEP_RANGES = 4096;
const MAX_CURSOR_LEGACY_RECORDS = 4096;
const CURSOR_TAIL_BYTES = 4096;

function antigravityRecordHash(line: string): string {
  return createHash('sha256').update(line, 'utf8').digest('hex');
}

function recordStepType(obj: any): { step: number; type: string } | undefined {
  const step = recordStepIndex(obj);
  return step !== undefined && step >= 0 && typeof obj?.type === 'string' && obj.type
    ? { step, type: obj.type } : undefined;
}

function hasConsumedStep(state: AntigravityTranscriptState, identity: { step: number; type: string }): boolean {
  return state.transcriptConsumedSteps?.some(entry => entry.type === identity.type
    && entry.ranges.some(range => identity.step >= range.start && identity.step <= range.end)) === true;
}

function withConsumedStep(
  state: AntigravityTranscriptState,
  identity: { step: number; type: string },
): AntigravityTranscriptState {
  const maxStep = state.transcriptMaxStepIndex !== undefined
    ? Math.max(state.transcriptMaxStepIndex, identity.step) : identity.step;
  if (hasConsumedStep(state, identity)) {
    return state.transcriptMaxStepIndex === maxStep ? state : { ...state, transcriptMaxStepIndex: maxStep };
  }
  const entries = (state.transcriptConsumedSteps ?? []).map(entry => ({
    type: entry.type, ranges: entry.ranges.map(range => ({ ...range })),
  }));
  const existing = entries.find(entry => entry.type === identity.type);
  const ranges = [...(existing?.ranges ?? []), { start: identity.step, end: identity.step }]
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  const totalRanges = entries.reduce((sum, entry) => sum + entry.ranges.length, 0)
    - (existing?.ranges.length ?? 0) + merged.length;
  if (totalRanges > MAX_CURSOR_STEP_RANGES) {
    return { ...state, transcriptMaxStepIndex: maxStep, transcriptCursorComplete: false };
  }
  const nextEntries = existing
    ? entries.map(entry => entry.type === identity.type ? { type: entry.type, ranges: merged } : entry)
    : [...entries, { type: identity.type, ranges: merged }];
  return { ...state, transcriptMaxStepIndex: maxStep, transcriptConsumedSteps: nextEntries };
}

function withConsumedRecord(
  state: AntigravityTranscriptState,
  line: string,
  obj: any,
): AntigravityTranscriptState {
  const identity = recordStepType(obj);
  if (identity) return withConsumedStep(state, identity);
  const id = antigravityRecordHash(line);
  const ids = { ...(state.transcriptConsumedRecordIds ?? {}) };
  if (ids[id] === undefined && Object.keys(ids).length >= MAX_CURSOR_LEGACY_RECORDS) {
    return { ...state, transcriptCursorComplete: false };
  }
  ids[id] = (ids[id] ?? 0) + 1;
  return { ...state, transcriptConsumedRecordIds: ids };
}

/** Fixed consumed-prefix view plus per-occurrence legacy counters. The cursor
 *  used for decisions never mutates while a re-anchor window is folded, so two
 *  identical NEW legacy records are both admitted when neither existed before. */
function createAntigravityReplayFilter(consumed: AntigravityTranscriptState) {
  const seenLegacy = new Map<string, number>();
  return (line: string, obj: any): boolean => {
    const identity = recordStepType(obj);
    if (identity) return hasConsumedStep(consumed, identity);
    const id = antigravityRecordHash(line);
    const seen = (seenLegacy.get(id) ?? 0) + 1;
    seenLegacy.set(id, seen);
    return seen <= (consumed.transcriptConsumedRecordIds?.[id] ?? 0);
  };
}

function captureAntigravityTail(
  path: string,
  endOffset: number,
  fileIdentity: string,
): AntigravityTranscriptState['transcriptTail'] | undefined {
  if (!Number.isSafeInteger(endOffset) || endOffset < 0) return undefined;
  if (endOffset === 0) {
    try {
      const stat = statSync(path);
      if (`${stat.dev}:${stat.ino}` !== fileIdentity) return undefined;
      return {
        start: 0, endOffset: 0, sha256: createHash('sha256').update('').digest('hex'),
        mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
      };
    } catch { return undefined; }
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile() || `${stat.dev}:${stat.ino}` !== fileIdentity || stat.size < endOffset) return undefined;
    const start = Math.max(0, endOffset - CURSOR_TAIL_BYTES);
    const buf = Buffer.alloc(endOffset - start);
    let read = 0;
    while (read < buf.length) {
      const count = readSync(fd, buf, read, buf.length - read, start + read);
      if (count <= 0) return undefined;
      read += count;
    }
    return {
      start, endOffset, sha256: createHash('sha256').update(buf).digest('hex'),
      mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function antigravityTailMatches(
  path: string,
  state: AntigravityTranscriptState,
  fileIdentity: string,
): boolean {
  const tail = state.transcriptTail;
  if (!tail) return false;
  const current = captureAntigravityTail(path, tail.endOffset, fileIdentity);
  return current?.start === tail.start && current.sha256 === tail.sha256;
}

/** Detect an observable equal-size idle rewrite. This is intentionally an
 * auxiliary signal, not a claim of full-prefix verification: if an in-place
 * rewrite preserves dev/ino, size, the sampled tail AND all stat timestamps,
 * a poll-only reader has no evidence that any write occurred. Covering that
 * invisible shape would require a watcher dirty bit or a full-history scan. */
function antigravityIdleFileWasRewritten(
  path: string,
  fromOffset: number,
  state: AntigravityTranscriptState,
  fileIdentity: string,
  step: ReturnType<typeof beginJsonlDrain>,
): boolean {
  const tail = state.transcriptTail;
  if (step.kind !== 'idle' || !tail || tail.endOffset !== fromOffset
    || (tail.mtimeMs === undefined && tail.ctimeMs === undefined)) return false;
  try {
    const stat = statSync(path);
    if (`${stat.dev}:${stat.ino}` !== fileIdentity) return false;
    // With neither append nor EOF movement, content/metadata mutation is not a
    // normal append. This catches an equal-size rewrite even when it preserves
    // the sampled tail byte-for-byte. Hash-only append windows remain valid.
    return (tail.mtimeMs !== undefined && stat.mtimeMs !== tail.mtimeMs)
      || (tail.ctimeMs !== undefined && stat.ctimeMs !== tail.ctimeMs);
  } catch {
    return false;
  }
}

/** Reconstruct exact consumed identities for a pre-upgrade LIVE driver state.
 *  The prefix is scanned with the chunked reader and never folded into events.
 *  Restart-only scans deliberately skip this one-time live upgrade cost. */
function backfillAntigravityCursorState(
  path: string,
  fromOffset: number,
  size: number,
  fileIdentity: string,
  state: AntigravityTranscriptState,
): AntigravityTranscriptState | undefined {
  if (!Number.isSafeInteger(fromOffset) || fromOffset <= 0) return undefined;
  try {
    const expected = statSync(path);
    if (`${expected.dev}:${expected.ino}` !== fileIdentity || expected.size !== size) return undefined;
    let cursor: AntigravityTranscriptState = {
      ...state,
      transcriptPath: path,
      transcriptFileIdentity: fileIdentity,
      transcriptCursorComplete: true,
    };
    const observe = (line: string): void => {
      if (!line) return;
      try { cursor = withConsumedRecord(cursor, line, JSON.parse(line)); } catch { /* partial historical line */ }
    };
    const scanned = scanJsonlFromOffset(path, 0, {
      endOffset: fromOffset,
      expectedStat: expected,
      onLine: observe,
    });
    if (!scanned
      || scanned.newOffset + Buffer.byteLength(scanned.pendingTail, 'utf8') !== fromOffset) {
      return undefined;
    }
    if (scanned.pendingTail.trim()) observe(scanned.pendingTail);
    const transcriptTail = captureAntigravityTail(path, fromOffset, fileIdentity);
    if (!transcriptTail) return undefined;
    return { ...cursor, transcriptTail };
  } catch {
    return undefined;
  }
}

interface AntigravityDrainPreambleReady {
  kind: 'ready';
  step: ReturnType<typeof beginJsonlDrain>;
  state: AntigravityTranscriptState;
  start: number;
  reanchored: boolean;
  eventGeneration?: number;
}
interface AntigravityDrainPreambleHold {
  kind: 'hold';
  step: ReturnType<typeof beginJsonlDrain>;
  state: AntigravityTranscriptState;
}
type AntigravityDrainPreamble = AntigravityDrainPreambleReady | AntigravityDrainPreambleHold;

function forEachWindowRecord(
  step: ReturnType<typeof beginJsonlDrain>,
  consume: (line: string, obj: any, start: number) => boolean | void,
): boolean {
  if (step.kind === 'skip') return false;
  for (const { line, lineStart } of iterateJsonlLines(step.window.completeText, 0)) {
    try { if (consume(line, JSON.parse(line), lineStart) === true) return true; } catch { /* malformed complete line */ }
  }
  if (step.window.pendingTail.trim()) {
    try { if (consume(step.window.pendingTail, JSON.parse(step.window.pendingTail), step.window.newOffset) === true) return true; }
    catch { /* torn tail is not generation evidence */ }
  }
  return false;
}

function windowHasUnconsumedRecord(
  step: ReturnType<typeof beginJsonlDrain>,
  consumed: AntigravityTranscriptState,
): boolean {
  const replayed = createAntigravityReplayFilter(consumed);
  return forEachWindowRecord(step, (line, obj) => !replayed(line, obj));
}

/** Verify the compact prefix from the bytes being folded. The mapped file
 * can be replaced between the offset conversion and the first sibling drain. */
function compactRestartPrefix(
  window: JsonlDrainWindow, offset: number, state: AntigravityTranscriptState, wanted: ReadonlySet<number>,
): { fullRows?: Map<string, Record<string, unknown>> } | undefined {
  const keys = new Set<string>();
  let reachedOffset = false;
  for (const { line, lineEnd } of iterateJsonlLines(window.completeText + window.pendingTail, 0)) {
    let record;
    try { record = recordStepType(JSON.parse(line)); } catch { return; }
    if (!record || !hasConsumedStep(state, record)) return;
    const key = `${record.step}:${record.type}`;
    if (keys.has(key)) return;
    keys.add(key);
    if (lineEnd < offset) continue;
    // A complete last object may have been mapped before its newline arrived.
    reachedOffset = (lineEnd === offset && lineEnd <= window.newOffset) || lineEnd - 1 === offset;
    break;
  }
  if (!reachedOffset) return;
  const path = state.transcriptPath;
  const endOffset = state.transcriptTail?.endOffset;
  const fileIdentity = state.transcriptFileIdentity;
  if (!path || endOffset === undefined || !fileIdentity) return;
  const checkFullFile = () => {
    try {
      const stat = statSync(path);
      if (`${stat.dev}:${stat.ino}` === fileIdentity && antigravityTailMatches(path, state, fileIdentity)) return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    }
  };
  const expectedStat = checkFullFile();
  if (expectedStat === undefined) return;
  if (expectedStat !== 'missing') {
    const order = keys.values();
    const fullRows = new Map<string, Record<string, unknown>>();
    let aligned = true;
    const observe = (line: string) => {
      if (!aligned || !line.trim()) return;
      let row;
      try { row = JSON.parse(line); } catch { aligned = false; return; }
      if (!recordStepType(row)) { aligned = false; return; }
      const key = `${row.step_index}:${row.type}`;
      aligned = key === order.next().value;
      if (aligned && wanted.has(row.step_index)) fullRows.set(key, row);
    };
    const scan = scanJsonlFromOffset(path, 0, { endOffset, expectedStat, onLine: observe });
    if (scan && scan.newOffset + Buffer.byteLength(scan.pendingTail) === endOffset) {
      if (scan.pendingTail) observe(scan.pendingTail);
      return aligned && order.next().done ? { fullRows } : undefined;
    }
    // A concurrent append can invalidate the scan snapshot without changing the consumed prefix.
    if (checkFullFile() === undefined) return;
  }
  // The cursor is the remaining witness. Re-anchors may also carry keys
  // from earlier generations that are absent from this physical prefix.
  const count = state.transcriptConsumedSteps?.reduce((total, { ranges }) =>
    ranges.reduce((n, { start, end }) => n + end - start + 1, total), 0);
  return (state.transcriptGeneration ?? 0) > 0 || keys.size === count ? {} : undefined;
}

function siblingRestartSteps(
  window: ReturnType<typeof beginJsonlDrain>, state: AntigravityTranscriptState,
  compactOffset?: number,
): 'matched' | 'truncated' | 'replaced' | 'unindexed' {
  if (window.kind === 'skip') return 'unindexed';
  const launches = new Map<number, Set<string | undefined>>();
  const addLaunch = (step: number | undefined, id?: string) => {
    if (step === undefined) return;
    if (!launches.has(step)) launches.set(step, new Set());
    launches.get(step)!.add(id);
  };
  for (const [id, step] of Object.entries(state.backgroundLaunchSteps ?? {})) {
    addLaunch(step, id);
  }
  for (const run of [...(state.foldedCommandRuns ?? []), ...(state.taskRuns ?? []), ...(state.oneShotScheduleTimers ?? [])]) {
    addLaunch(run.runningStep, run.taskId);
  }
  addLaunch(state.pendingTaskRunningStep);
  const owners = new Set<number>();
  if (state.currentUserInputStep !== undefined) owners.add(state.currentUserInputStep);
  for (const run of state.foldedCommandRuns ?? []) {
    if (run.ownerStep !== undefined) owners.add(run.ownerStep);
  }
  let stop = state.lastServerRestartStep;
  let prefix: ReturnType<typeof compactRestartPrefix> | false;
  const stepless = forEachWindowRecord(window, (_line, obj, lineStart) => {
    const record = recordStepType(obj);
    if (!record) return true;
    if (record.type === 'USER_INPUT' && (obj.source === undefined || obj.source === 'USER_EXPLICIT')) owners.delete(record.step);
    const expected = launches.get(record.step);
    const isLaunch = record.type === 'GENERIC' && expected !== undefined;
    const notice = record.type === 'SYSTEM_MESSAGE' && record.step === stop;
    if (!isLaunch && !notice) return;
    let cut = compactOffset !== undefined && lineStart < compactOffset && hasTruncatedContent(obj) && typeof obj.content === 'string'
      ? /(?:\.\.\.|\r?\n)?<truncated(?: \d+ bytes)?>(?:\.\.\.|\r?\n)?/i.exec(obj.content) : null;
    if (cut && compactOffset !== undefined) {
      if (prefix === undefined) {
        const wanted = new Set(launches.keys());
        if (stop !== undefined) wanted.add(stop);
        prefix = compactRestartPrefix(window.window, compactOffset, state, wanted) ?? false;
      }
      if (!prefix) return;
      if (prefix.fullRows) {
        const full = prefix.fullRows.get(`${record.step}:${record.type}`);
        const head = obj.content.slice(0, cut.index);
        const tail = obj.content.slice(cut.index + cut[0].length);
        if (typeof full?.content !== 'string' || full.status !== obj.status
          || (full.source !== undefined && obj.source !== undefined && full.source !== obj.source)
          || !full.content.startsWith(head) || !full.content.endsWith(tail)
          || full.content.length < head.length + tail.length) return;
        obj = full;
        cut = null;
      }
    }
    if (isLaunch) {
      if (cut) {
        const head = obj.content.slice(0, cut.index);
        for (const id of expected) {
          const child = id !== undefined && (state.pendingSubagentIds?.includes(id) === true
            || state.foldedCommandRuns?.some(run => run.taskId === id && run.kind === 'subagent') === true);
          if (obj.status !== undefined && obj.status !== (child ? 'DONE' : 'RUNNING')) continue;
          if (matchesClippedLaunchHead(head, id, child)) expected.delete(id);
        }
      } else {
        const ids = backgroundLaunchIds(obj);
        for (const id of ids) expected.delete(id);
        if (!ids.length && isBackgroundTaskRunningRecord(obj)) expected.delete(undefined);
      }
      if (!expected.size) launches.delete(record.step);
    }
    if (notice && typeof obj.content === 'string') {
      // After the cut, sender= can belong to the body rather than the header.
      const matches = cut ? isServerRestartNoticePrefix(obj.content.slice(0, cut.index))
        : parseAntigravitySystemMessage(obj.content).serverRestart;
      if (matches) stop = undefined;
    }
  });
  if (stepless) return 'unindexed';
  if (stop !== undefined || launches.size || owners.size || prefix === false) return 'replaced';
  return prefix ? 'truncated' : 'matched';
}

function windowHasIncompleteTail(step: ReturnType<typeof beginJsonlDrain>): boolean {
  if (step.kind === 'skip' || !step.window.pendingTail.trim()) return false;
  try { JSON.parse(step.window.pendingTail); return false; } catch { return true; }
}

/** Antigravity-specific replacement policy around the shared JSONL preamble.
 * Normal appends must retain both inode and byte-frontier continuity. Re-anchor
 * windows filter exact consumed step/type ranges (including holes) and legacy
 * raw-record occurrence counts, never a simple highest-step floor. */
function beginAntigravityDrain(
  path: string,
  fromOffset: number,
  incomingState: AntigravityTranscriptState,
  opts: { allowLegacyBackfill?: boolean } = {},
): AntigravityDrainPreamble {
  const hold = (step: ReturnType<typeof beginJsonlDrain>): AntigravityDrainPreambleHold => ({
    kind: 'hold', step, state: cloneState(incomingState),
  });
  const step = beginJsonlDrain(path, fromOffset, {
    onShrink: 'hold', missingOffset: 'keep', trackFileIdentity: true,
  });
  if (step.kind === 'skip' && step.reason !== 'shrunk') return hold(step);
  const fileIdentity = step.kind === 'skip' ? step.fileIdentity : step.window.fileIdentity;
  const previousIdentity = incomingState.transcriptFileIdentity;
  const previousPath = incomingState.transcriptPath;
  const siblingView = previousPath !== undefined && previousPath !== path
    && isSameAntigravityConversation(previousPath, path);
  const tailVerified = !!previousIdentity && !!fileIdentity && !siblingView
    && antigravityTailMatches(path, incomingState, fileIdentity);
  const tailChanged = !!previousIdentity && !!incomingState.transcriptTail && !siblingView && !tailVerified;
  const identityChanged = !!previousIdentity && !!fileIdentity
    && previousIdentity !== fileIdentity && !siblingView;
  const shrunk = step.kind === 'skip' && step.reason === 'shrunk';
  const idleFileRewritten = !!fileIdentity && antigravityIdleFileWasRewritten(
    path, fromOffset, incomingState, fileIdentity, step,
  );

  if (!shrunk && !identityChanged && !tailChanged && !siblingView && !idleFileRewritten) {
    if (step.kind === 'skip' || !fileIdentity) return hold(step);
    let state = cloneState(incomingState);
    if (!previousIdentity && fromOffset > 0 && opts.allowLegacyBackfill !== false) {
      const backfilled = backfillAntigravityCursorState(
        path, fromOffset, step.window.size, fileIdentity, state,
      );
      if (!backfilled) return hold(step);
      state = backfilled;
    }
    return {
      kind: 'ready', step, start: fromOffset, reanchored: false,
      eventGeneration: state.transcriptGeneration,
      state: {
        ...state,
        transcriptPath: path,
        transcriptFileIdentity: fileIdentity,
        transcriptCursorComplete: state.transcriptCursorComplete === true
          || (!previousIdentity && fromOffset === 0 && opts.allowLegacyBackfill !== false),
        ...(!state.transcriptTail && fromOffset === 0
          ? { transcriptTail: captureAntigravityTail(path, 0, fileIdentity) } : {}),
      },
    };
  }

  // An already-shrunk legacy file with no exact consumed identities remains
  // unknowable. Overflowed identity tables also fail closed rather than replay.
  if (!previousIdentity || !fileIdentity || incomingState.transcriptCursorComplete !== true) return hold(step);
  const reset = beginJsonlDrain(path, 0, { missingOffset: 'keep', trackFileIdentity: true });
  if (reset.kind === 'skip') return hold(step);
  const hasUnconsumed = windowHasUnconsumedRecord(reset, incomingState);
  const completeIdleRewrite = step.kind === 'idle' && tailVerified && !windowHasIncompleteTail(reset);
  if (!siblingView && !hasUnconsumed && !completeIdleRewrite) return hold(step);
  // A compact→full move is already record-count mapped by the worker, but raw
  // legacy hashes are view-specific. Only fully indexed pairs can use this
  // generation filter; a torn/all-old empty target keeps the old binding.
  if (siblingView && (reset.kind !== 'read' || windowHasIncompleteTail(reset))) return hold(step);
  const sibling = siblingView ? siblingRestartSteps(reset, incomingState,
    antigravityCompactSiblingPath(previousPath) === path ? fromOffset : undefined) : undefined;
  if (sibling === 'unindexed') return hold(step);
  const eventGeneration = (incomingState.transcriptGeneration ?? 0) + 1;
  const state = cloneState(incomingState);
  // Compact/full views share native step indices. A rewritten transcript can
  // restart at step zero while callbacks still refer to the old task IDs.
  if (!sibling || sibling === 'replaced') {
    delete state.lastServerRestartStep;
    delete state.backgroundLaunchSteps;
    delete state.pendingTaskRunningStep;
    delete state.currentUserInputStep;
    const withoutStep = <T extends { runningStep?: number; ownerStep?: number }>({ runningStep, ownerStep, ...run }: T) => run;
    if (state.foldedCommandRuns) state.foldedCommandRuns = state.foldedCommandRuns.map(withoutStep);
    if (state.oneShotScheduleTimers) state.oneShotScheduleTimers = state.oneShotScheduleTimers.map(withoutStep);
    if (state.taskRuns) {
      // An unresolved recovery still blocks this turn after its old step stops
      // being usable for planner correlation. Keep the named wait explicit.
      const unresolved = unresolvedRecoveredTaskIds(state);
      if (unresolved.length) {
        state.hasPendingTask = true;
        state.pendingTaskIds = [...new Set([...(state.pendingTaskIds ?? []), ...unresolved])];
      }
      state.taskRuns = state.taskRuns.map(withoutStep);
    }
  }
  return {
    kind: 'ready', step: reset, start: 0, reanchored: true, eventGeneration,
    state: {
      ...state,
      transcriptPath: path,
      transcriptFileIdentity: reset.window.fileIdentity ?? fileIdentity,
      transcriptGeneration: eventGeneration,
    },
  };
}

function antigravityRecordLocation(
  path: string,
  lineStart: number,
  generation: number | undefined,
): Pick<CodexBridgeEvent, 'uuid' | 'rolloutPath' | 'rolloutOffset'> {
  return {
    uuid: generation === undefined
      ? `${path}:${lineStart}`
      : `${path}#antigravity-generation-${generation}:${lineStart}`,
    // Keep physical coordinates on synthetic scheduled lifecycle events too.
    // Their UUID suffixes deliberately prevent offset recovery from the id.
    rolloutPath: path,
    rolloutOffset: lineStart,
  };
}

function recordStepIndex(obj: any): number | undefined {
  return typeof obj?.step_index === 'number' && Number.isInteger(obj.step_index)
    ? obj.step_index
    : undefined;
}

/** Preserve an active error latch unless a recovery record proves a strictly
 *  newer logical `step_index`. Missing, mixed, or non-newer steps stay
 *  conservative so out-of-order older or uncomparable records never mask a
 *  real error. */
function errorLatchState(
  state: AntigravityTranscriptState,
  recoveryStep?: number,
): Pick<AntigravityTranscriptState, 'endedWithError' | 'errorStep' | 'errorLatchMixed'> {
  if (!state.endedWithError) return {};
  if (
    !state.errorLatchMixed
    && state.errorStep !== undefined
    && recoveryStep !== undefined
    && recoveryStep > state.errorStep
  ) {
    return {};
  }
  return {
    endedWithError: true,
    ...(state.errorLatchMixed
      ? { errorLatchMixed: true }
      : state.errorStep !== undefined
        ? { errorStep: state.errorStep }
        : {}),
  };
}

function latchErrorState(
  state: AntigravityTranscriptState,
  step: number | undefined,
  turn: Pick<AntigravityTranscriptState, 'sourceTurnId'>,
): AntigravityTranscriptState {
  const mixed = state.endedWithError === true && (
    state.errorLatchMixed === true
    || (state.errorStep === undefined) !== (step === undefined)
  );
  const nextErrorStep = mixed
    ? undefined
    : state.endedWithError && state.errorStep !== undefined && step !== undefined
      ? Math.max(state.errorStep, step)
      : step;
  return {
    ...turn,
    ...foldedCommandState(state),
    ...subagentState(state.pendingSubagentIds),
    ...ignoredDaemonTaskState(state),
    endedWithError: true,
    ...(mixed
      ? { errorLatchMixed: true }
      : nextErrorStep !== undefined
        ? { errorStep: nextErrorStep }
        : {}),
  };
}

/** Tool-call narration and content-only candidates share the same recovery
 *  boundary: an unrecovered error is cleared only by a strictly newer step,
 *  apart from the established pure step-less legacy recovery fallback. */
function plannerContentBlockedByError(state: AntigravityTranscriptState, step: number | undefined): boolean {
  const legacySteplessRecovery = !state.errorLatchMixed
    && state.errorStep === undefined && step === undefined;
  return errorLatchState(state, step).endedWithError === true && !legacySteplessRecovery;
}

/** Shared by the worker's quiet latch and both drainer flush paths. */
export function hasAntigravityPendingTasks(state: AntigravityTranscriptState): boolean {
  return !!state.hasPendingTask || !!state.pendingTaskIds?.length || !!state.pendingSubagentIds?.length
    || hasUnresolvedRecoveredTask(state);
}

/** Shared-server (`agy-connect`) write admission guard: a predecessor turn
 *  whose native attribution has not settled yet. A new explicit USER_INPUT
 *  while any of these is set is judged `antigravity_shared_turn_overlap` by
 *  the drainer's `unresolvedPredecessor`/`blockSharedTurn` logic.
 *
 *  The transient fields (`sourceTurnId`/`hasOpenTurn`/`provisionalFinal`/
 *  `endedWithError`) are dropped by `clearAntigravityTranscriptTurnState` once
 *  the trailing final or terminal settles, so the queue re-drives then.
 *  `sharedTurnAttributionBlocked` is the sticky fail-stop boundary: it also
 *  vetoes admission, but its release needs reconnect/convergence recovery
 *  rather than a plain idle edge. */
export function hasUnresolvedAntigravitySharedPredecessor(
  state: AntigravityTranscriptState | undefined,
): boolean {
  return !!state && !!(
    state.sourceTurnId
    || state.hasOpenTurn
    || state.provisionalFinal
    || state.endedWithError
    || state.sharedTurnAttributionBlocked
  );
}

/** Clear orphaned turn-blocking background waits while preserving standing
 *  daemon tracking, cursor provenance, and any held provisional final. Used
 *  only after Antigravity's own `conversation_summaries.db` confirms the
 *  conversation is fully idle (`CASCADE_RUN_STATUS_IDLE`, `not_fully_idle=0`)
 *  at the exact observed step boundary (e.g. a background task terminated by
 *  signal without emitting a `SYSTEM_MESSAGE` completion record). */
export function clearOrphanedAntigravityPendingTasks(
  state: AntigravityTranscriptState,
): AntigravityTranscriptState {
  if (!hasAntigravityPendingTasks(state)) return state;
  const next: AntigravityTranscriptState = { ...state };
  // Record every identifiable task authority we are releasing (active ids plus
  // any run journal, including recovered runs). This turn-scoped set survives
  // commandState pruning and lets SYSTEM_MESSAGE routing isolate the stale
  // notifications instead of mis-pairing them onto a newer anonymous task.
  const released = new Set<string>(state.releasedOrphanTaskIds ?? []);
  for (const id of state.pendingTaskIds ?? []) released.add(id);
  for (const id of state.pendingSubagentIds ?? []) released.add(id);
  for (const run of state.taskRuns ?? []) {
    if (run.taskId) released.add(run.taskId);
  }
  if (released.size) next.releasedOrphanTaskIds = boundedReleasedOrphanIds([...released]);
  delete next.hasPendingTask;
  delete next.pendingTaskIds;
  delete next.hasPendingAnonymousTask;
  delete next.pendingTaskRunningStep;
  delete next.hasPendingTaskResult;
  delete next.pendingTaskResultIds;
  delete next.pendingSubagentIds;
  // Drop the run journal: a retained `recovered:true` run would keep
  // hasUnresolvedRecoveredTask true. Routing provenance now lives in
  // releasedOrphanTaskIds.
  delete next.taskRuns;
  delete next.unmatchedDoneSteps;
  delete next.pendingTimerHints;
  delete next.pendingWakeupSignals;
  return next;
}

/** Whether a task notification id belongs to an already released orphan. */
function isReleasedOrphanTaskId(state: AntigravityTranscriptState | undefined, id: string | undefined): boolean {
  return !!id && (state?.releasedOrphanTaskIds?.includes(id) ?? false);
}

export interface AntigravitySummaryIdleEvidence {
  /** Highest observed 0-based `step_index` in the transcript. Must equal
   *  `conversation_summaries.step_count - 1` so neither the summary DB nor
   *  the transcript file can be lagging behind the other. */
  maxStepIndex: number | undefined;
  /** Logical `step_index` of the latest explicit `USER_INPUT` when known.
   *  For follow-up turns (`> 0`), `last_user_input_step_index` must match
   *  (Antigravity leaves it at `-1` for the initial turn `0`). */
  currentUserInputStep?: number;
}

/** Resolve `<appDataDir>/conversation_summaries.db` and `conversationId` from
 *  a canonical Antigravity transcript path
 *  (`<appDataDir>/brain/<conversationId>/.system_generated/logs/transcript*.jsonl`). */
export function resolveAntigravitySummaryDbLocation(
  transcriptPath: string,
): { dbPath: string; conversationId: string } | null {
  if (!transcriptPath) return null;
  const fileName = basename(transcriptPath);
  if (fileName !== COMPACT_TRANSCRIPT_NAME && fileName !== FULL_TRANSCRIPT_NAME) return null;
  const logsDir = dirname(transcriptPath);
  if (basename(logsDir) !== 'logs') return null;
  const sysGenDir = dirname(logsDir);
  if (basename(sysGenDir) !== '.system_generated') return null;
  const convDir = dirname(sysGenDir);
  const conversationId = basename(convDir);
  if (!conversationId || !CONVERSATION_ID_RE.test(conversationId)) return null;
  const brainDir = dirname(convDir);
  if (basename(brainDir) !== 'brain') return null;
  const appDataDir = dirname(brainDir);
  if (!appDataDir || appDataDir === brainDir) return null;
  return { dbPath: join(appDataDir, 'conversation_summaries.db'), conversationId };
}

/** Read-only cross-check against Antigravity's native `conversation_summaries.db`
 *  to detect an orphaned `RUNNING` entry whose background command/subagent
 *  exited or was terminated by signal without writing a `SYSTEM_MESSAGE`
 *  completion record to `transcript.jsonl`.
 *
 *  Strictly fail-closed: returns `true` ONLY when all of the following hold:
 *  - `maxStepIndex` is a non-negative integer;
 *  - the sibling `conversation_summaries.db` exists and opens read-only;
 *  - the row for `conversationId` has `status === 'CASCADE_RUN_STATUS_IDLE'`
 *    and `not_fully_idle === 0` (Antigravity keeps `not_fully_idle = 1` while
 *    any background command or subagent is still running);
 *  - `step_count === maxStepIndex + 1` (exact step boundary match: rejects both
 *    a stale summary DB lagging behind `transcript.jsonl` AND a stale
 *    transcript lagging behind newer completion steps in the summary DB);
 *  - for follow-up turns (`currentUserInputStep > 0`),
 *    `last_user_input_step_index === currentUserInputStep`. */
export function isAntigravityConversationFullyIdleInSummaryDb(
  transcriptPath: string,
  evidence: AntigravitySummaryIdleEvidence,
): boolean {
  if (
    typeof evidence.maxStepIndex !== 'number'
    || !Number.isInteger(evidence.maxStepIndex)
    || evidence.maxStepIndex < 0
  ) {
    return false;
  }
  const location = resolveAntigravitySummaryDbLocation(transcriptPath);
  if (!location || !existsSync(location.dbPath)) return false;
  const db = openDatabaseSyncNow(location.dbPath, { readOnly: true });
  if (!db) return false;
  try {
    const row = db.prepare(
      'SELECT step_count, status, not_fully_idle, last_user_input_step_index FROM conversation_summaries WHERE conversation_id = ?',
    ).get(location.conversationId) as {
      step_count?: unknown;
      status?: unknown;
      not_fully_idle?: unknown;
      last_user_input_step_index?: unknown;
    } | undefined;
    if (!row) return false;
    if (row.status !== 'CASCADE_RUN_STATUS_IDLE') return false;
    if (row.not_fully_idle !== 0 && row.not_fully_idle !== false) return false;
    if (row.step_count !== evidence.maxStepIndex + 1) return false;
    // Turn identity is mandatory. A missing/stepless/non-negative-unknown user
    // step cannot be aligned to the DB row and must fail closed (the DB proof
    // could otherwise belong to a newer turn). Step 0 is Antigravity's first
    // turn, whose DB sentinel is `last_user_input_step_index = -1`; every
    // follow-up turn must match its exact step index.
    const userStep = evidence.currentUserInputStep;
    if (typeof userStep !== 'number' || !Number.isInteger(userStep) || userStep < 0) {
      return false;
    }
    const dbUserStep = row.last_user_input_step_index;
    if (userStep === 0) {
      if (dbUserStep !== -1) return false;
    } else if (dbUserStep !== userStep) {
      return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

type AntigravityTaskRun = NonNullable<AntigravityTranscriptState['taskRuns']>[number];
type AntigravityToolCallBatch = NonNullable<AntigravityTranscriptState['toolCallBatches']>[number];
type AntigravityTaskNotificationProvenance = Pick<AntigravityTaskRun, 'timerCondition' | 'timerTaskKind'>;

/** Folded command provenance survives compact RUNNING records without a task
 * description. Current-turn tasks still need positive command classification:
 * a schedule can use the entire progress template as its wakeup prompt. */
function isProvenCommandStillRunningNotice(
  run: AntigravityTaskNotificationProvenance | undefined,
  payload: string,
  sender: string,
  foldedCommands: AntigravityTranscriptState['foldedCommandRuns'],
): boolean {
  if (run?.timerCondition || !TASK_STILL_RUNNING_RE.test(payload.trim())) return false;
  return run?.timerTaskKind === undefined
    ? foldedCommands?.some(command => !command.kind && command.taskId === sender) === true
    : run.timerTaskKind === 'other';
}

function batchContainsStep(batch: AntigravityToolCallBatch, step: number | undefined): step is number {
  return step !== undefined && batch.startStep <= step && step <= batch.endStep;
}

function batchForRunningStep(
  batches: readonly AntigravityToolCallBatch[] | undefined,
  runningStep: number | undefined,
): AntigravityToolCallBatch | undefined {
  return runningStep === undefined ? undefined : batches?.find(batch => batchContainsStep(batch, runningStep));
}

function isSiblingResult(
  run: AntigravityTaskRun,
  batches: readonly AntigravityToolCallBatch[] | undefined,
): boolean {
  if (run.runningStep === undefined || run.resultStep === undefined) return false;
  const batch = batchForRunningStep(batches, run.runningStep);
  return !!batch && run.resultStep > run.runningStep && run.resultStep <= batch.endStep;
}

function hasRunResult(
  run: AntigravityTaskRun,
  batches: readonly AntigravityToolCallBatch[] | undefined,
): boolean {
  return run.resultStep !== undefined && !isSiblingResult(run, batches);
}

function unresolvedRecoveredTaskIds(state: AntigravityTranscriptState): string[] {
  return (state.taskRuns ?? [])
    .filter(run => run.recovered && run.taskId
      && TASK_NOTIFICATION_ID_RE.test(run.taskId)
      && run.runningStep !== undefined
      && !batchForRunningStep(state.toolCallBatches, run.runningStep))
    .map(run => run.taskId as string)
    .sort();
}

function hasUnresolvedRecoveredTask(state: AntigravityTranscriptState): boolean {
  return unresolvedRecoveredTaskIds(state).length > 0;
}

/** Structured canonical pending-marker components. */
export interface PendingMarkerComponents {
  taskIds: string[];
  subagentIds: string[];
  anonymous: boolean;
  recoveredIds: string[];
}

export function pendingMarkerComponents(
  state: AntigravityTranscriptState | undefined,
): PendingMarkerComponents {
  return {
    taskIds: [...(state?.pendingTaskIds ?? [])].sort(),
    subagentIds: [...(state?.pendingSubagentIds ?? [])].sort(),
    anonymous: state?.hasPendingAnonymousTask === true
      || (state?.hasPendingTask === true && (state?.pendingTaskIds?.length ?? 0) === 0),
    recoveredIds: unresolvedRecoveredTaskIds(state ?? {}),
  };
}

/** Canonical, order-independent identity of EVERY turn-blocking pending marker:
 *  identified command tasks, subagents, the anonymous-task flag, and unresolved
 *  recovered command IDs. Compact/full consensus and bridge-state matching must
 *  compare this whole identity — comparing only active `pendingTaskIds` misses
 *  subagent / anonymous / recovered divergences. */
export function pendingMarkerIdentity(state: AntigravityTranscriptState | undefined): string {
  return JSON.stringify(pendingMarkerComponents(state));
}

/** Component-level subset coverage (see pendingMarkersCoveredBy). */
export function pendingMarkersCovered(
  bridge: PendingMarkerComponents,
  disk: PendingMarkerComponents,
): boolean {
  const diskTasks = new Set(disk.taskIds);
  const diskSubs = new Set(disk.subagentIds);
  const diskRecovered = new Set(disk.recoveredIds);
  if (!bridge.taskIds.every(id => diskTasks.has(id))) return false;
  if (!bridge.subagentIds.every(id => diskSubs.has(id))) return false;
  if (!bridge.recoveredIds.every(id => diskRecovered.has(id))) return false;
  if (bridge.anonymous && !disk.anonymous) return false;
  return true;
}

/** Whether every marker the bridge currently holds is corroborated by the disk
 *  view. The disk view may additionally contain older markers the bridge already
 *  released (their stale RUNNING records remain in the append-only transcript),
 *  so this is a subset/coverage check rather than exact identity equality. A
 *  bridge marker absent from disk is a forward skew and fails. */
export function pendingMarkersCoveredBy(
  bridge: AntigravityTranscriptState | undefined,
  disk: AntigravityTranscriptState | undefined,
): boolean {
  return pendingMarkersCovered(pendingMarkerComponents(bridge), pendingMarkerComponents(disk));
}

function cloneTimerCondition(condition: AntigravityTimerCondition): AntigravityTimerCondition {
  return condition.kind === 'any'
    ? { kind: 'any' }
    : { kind: 'sender', senderId: condition.senderId };
}

function sameTimerCondition(
  a: AntigravityTimerCondition | undefined,
  b: AntigravityTimerCondition | undefined,
): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === 'any' || (b.kind === 'sender' && a.senderId === b.senderId);
}

function cloneTimerLaunchHint(hint: AntigravityTimerLaunchHint): AntigravityTimerLaunchHint {
  return {
    ...(hint.stepIndex !== undefined ? { stepIndex: hint.stepIndex } : {}),
    condition: cloneTimerCondition(hint.condition),
    ...(hint.hasExplicitDuration ? { hasExplicitDuration: true } : {}),
    ...(hint.prompt !== undefined ? { prompt: hint.prompt } : {}),
    ...(hint.ambiguousStepless ? { ambiguousStepless: true } : {}),
  };
}

function commandState(state: AntigravityTranscriptState | undefined): AntigravityTranscriptState {
  // Older carried states can supply the run journal without its ID projection.
  // Preserve the named waits so the missing array cannot turn them anonymous.
  const unprojectedRuns = state?.hasPendingTask && !state.pendingTaskIds?.length ? state.taskRuns : undefined;
  const pendingTaskIds = state?.pendingTaskIds?.length ? [...state.pendingTaskIds]
    : unprojectedRuns?.flatMap(run => run.taskId && !run.recovered ? [run.taskId] : []);
  const hasAnonymous = !!state?.hasPendingAnonymousTask || unprojectedRuns?.some(run => !run.taskId && !run.recovered) === true;
  const hasPending = !!state?.hasPendingTask || !!pendingTaskIds?.length || hasAnonymous;
  const batches = state?.toolCallBatches?.length
    ? state.toolCallBatches.map(batch => ({ ...batch }))
    : undefined;
  const unmatchedDoneSteps = state?.unmatchedDoneSteps?.length
    ? [...state.unmatchedDoneSteps]
    : undefined;
  const runs = state?.taskRuns?.filter(run => run.recovered
    || (run.taskId ? pendingTaskIds?.includes(run.taskId) : hasAnonymous));
  const anonymousRun = runs?.find(run => !run.taskId && !run.recovered);
  const hasAnonymousJournal = runs?.some(run => !run.taskId) === true;
  const resultIds = pendingTaskIds?.filter(id => {
    const run = runs?.find(candidate => candidate.taskId === id && !candidate.recovered);
    return run ? hasRunResult(run, batches) : state?.pendingTaskResultIds?.includes(id) === true;
  });
  const timerHints = state?.pendingTimerHints?.length
    ? state.pendingTimerHints.map(cloneTimerLaunchHint)
    : undefined;
  const wakeupSignals = state?.pendingWakeupSignals?.length
    ? state.pendingWakeupSignals.map(signal => ({ ...signal }))
    : undefined;
  const orphanGenericSteps = state?.observedOrphanGenericSteps?.filter(s => !batchForRunningStep(batches, s));
  return {
    ...foldedCommandState(state),
    ...(hasPending ? {
      hasPendingTask: true,
      ...(pendingTaskIds?.length ? { pendingTaskIds } : {}),
      ...(hasAnonymous ? { hasPendingAnonymousTask: true } : {}),
      ...(anonymousRun
        ? (anonymousRun.runningStep !== undefined ? { pendingTaskRunningStep: anonymousRun.runningStep } : {})
        : (!hasAnonymousJournal && state?.pendingTaskRunningStep !== undefined
          ? { pendingTaskRunningStep: state.pendingTaskRunningStep } : {})),
      ...(anonymousRun
        ? (hasRunResult(anonymousRun, batches) ? { hasPendingTaskResult: true } : {})
        : (!hasAnonymousJournal && state?.hasPendingTaskResult ? { hasPendingTaskResult: true } : {})),
      ...(resultIds?.length ? { pendingTaskResultIds: [...new Set(resultIds)] } : {}),
    } : {}),
    ...(runs?.length ? {
      taskRuns: runs.map(run => ({
        ...run,
        ...(run.timerCondition ? { timerCondition: cloneTimerCondition(run.timerCondition) } : {}),
      })),
    } : {}),
    ...(batches?.length ? { toolCallBatches: batches } : {}),
    ...(unmatchedDoneSteps?.length ? { unmatchedDoneSteps } : {}),
    ...(timerHints?.length ? { pendingTimerHints: timerHints } : {}),
    ...(wakeupSignals?.length ? { pendingWakeupSignals: wakeupSignals } : {}),
    ...(orphanGenericSteps?.length ? { observedOrphanGenericSteps: [...new Set(orphanGenericSteps)] } : {}),
  };
}

/** Replace every command-wait/provenance field while retaining final/daemon
 *  turn state. In particular, absent arrays must delete their old value rather
 *  than leaving a stale projection beside the authoritative run journal. */
function replaceCommandState(
  state: AntigravityTranscriptState,
  command: AntigravityTranscriptState,
): AntigravityTranscriptState {
  const {
    hasPendingTask: _pending,
    pendingTaskIds: _ids,
    hasPendingAnonymousTask: _anonymous,
    pendingTaskRunningStep: _step,
    hasPendingTaskResult: _result,
    pendingTaskResultIds: _resultIds,
    taskRuns: _runs,
    foldedCommandRuns: _foldedRuns,
    toolCallBatches: _batches,
    unmatchedDoneSteps: _unmatchedDoneSteps,
    pendingTimerHints: _timerHints,
    pendingWakeupSignals: _wakeupSignals,
    observedOrphanGenericSteps: _orphanGenericSteps,
    ...rest
  } = state;
  return { ...rest, ...command };
}

function turnDaemonState(state: AntigravityTranscriptState | undefined): AntigravityTranscriptState {
  return state?.currentTurnDaemonTaskIds?.length
    ? { currentTurnDaemonTaskIds: [...state.currentTurnDaemonTaskIds] }
    : {};
}

function pendingState(state: AntigravityTranscriptState | undefined): AntigravityTranscriptState {
  return {
    ...commandState(state),
    ...(state?.pendingSubagentIds?.length ? { pendingSubagentIds: [...state.pendingSubagentIds] } : {}),
    ...(state?.releasedOrphanTaskIds?.length
      ? { releasedOrphanTaskIds: [...state.releasedOrphanTaskIds] }
      : {}),
    ...ignoredDaemonTaskState(state),
    ...turnDaemonState(state),
  };
}

function cloneOneShotScheduleTimer(
  timer: NonNullable<AntigravityTranscriptState['oneShotScheduleTimers']>[number],
): NonNullable<AntigravityTranscriptState['oneShotScheduleTimers']>[number] {
  return {
    taskId: timer.taskId,
    ...(timer.runningStep !== undefined ? { runningStep: timer.runningStep } : {}),
    ...(timer.timerCondition ? { timerCondition: cloneTimerCondition(timer.timerCondition) } : {}),
  };
}

function ignoredDaemonTaskState(state: AntigravityTranscriptState | undefined): AntigravityTranscriptState {
  const active = state?.activeDaemonTaskIds;
  const activeKills = state?.pendingDaemonKills?.filter(entry =>
    !active || active.includes(entry.taskId) || entry.isSchedule === true);
  const oneShotIds = state?.oneShotScheduleTaskIds?.filter(id =>
    !active || active.includes(id));
  const oneShotIdSet = oneShotIds?.length ? new Set(oneShotIds) : undefined;
  const oneShotTimers = oneShotIdSet
    ? state?.oneShotScheduleTimers?.filter(timer => oneShotIdSet.has(timer.taskId)).map(cloneOneShotScheduleTimer)
    : undefined;
  return {
    ...(state?.ignoredDaemonTaskIds?.length ? { ignoredDaemonTaskIds: [...state.ignoredDaemonTaskIds] } : {}),
    ...(active?.length ? { activeDaemonTaskIds: [...active] } : {}),
    ...(state?.scheduleDaemonTaskIds?.length ? { scheduleDaemonTaskIds: [...state.scheduleDaemonTaskIds] } : {}),
    ...(oneShotIds?.length ? { oneShotScheduleTaskIds: [...oneShotIds] } : {}),
    ...(oneShotTimers?.length ? { oneShotScheduleTimers: oneShotTimers } : {}),
    ...(activeKills?.length ? { pendingDaemonKills: activeKills.map(entry => ({ ...entry })) } : {}),
  };
}

function removeActiveDaemonTaskId(state: AntigravityTranscriptState, taskId: string | undefined): AntigravityTranscriptState {
  if (!taskId) return state;
  const hadActive = state.activeDaemonTaskIds?.includes(taskId) === true;
  const hadSchedule = state.scheduleDaemonTaskIds?.includes(taskId) === true;
  const hadOneShot = state.oneShotScheduleTaskIds?.includes(taskId) === true;
  const hadOneShotTimer = state.oneShotScheduleTimers?.some(timer => timer.taskId === taskId) === true;
  const hadCurrent = state.currentTurnDaemonTaskIds?.includes(taskId) === true;
  const hadPendingKill = state.pendingDaemonKills?.some(entry => entry.taskId === taskId) === true;
  if (!hadActive && !hadSchedule && !hadOneShot && !hadOneShotTimer && !hadCurrent && !hadPendingKill) return state;
  const nextActive = state.activeDaemonTaskIds?.filter(id => id !== taskId);
  const nextSchedule = state.scheduleDaemonTaskIds?.filter(id => id !== taskId);
  const nextOneShot = state.oneShotScheduleTaskIds?.filter(id => id !== taskId);
  const nextOneShotTimers = state.oneShotScheduleTimers?.filter(timer => timer.taskId !== taskId);
  const nextCurrent = state.currentTurnDaemonTaskIds?.filter(id => id !== taskId);
  const nextPendingKills = state.pendingDaemonKills?.filter(entry => entry.taskId !== taskId);
  const {
    activeDaemonTaskIds: _prevActive,
    scheduleDaemonTaskIds: _prevSchedule,
    oneShotScheduleTaskIds: _prevOneShot,
    oneShotScheduleTimers: _prevOneShotTimers,
    currentTurnDaemonTaskIds: _prevCurrent,
    pendingDaemonKills: _prevPendingKills,
    ...rest
  } = state;
  return {
    ...rest,
    ...(nextActive?.length ? { activeDaemonTaskIds: nextActive } : {}),
    ...(nextSchedule?.length ? { scheduleDaemonTaskIds: nextSchedule } : {}),
    ...(nextOneShot?.length ? { oneShotScheduleTaskIds: nextOneShot } : {}),
    ...(nextOneShotTimers?.length ? { oneShotScheduleTimers: nextOneShotTimers.map(cloneOneShotScheduleTimer) } : {}),
    ...(nextCurrent?.length ? { currentTurnDaemonTaskIds: nextCurrent } : {}),
    ...(nextPendingKills?.length ? { pendingDaemonKills: nextPendingKills } : {}),
  };
}

function hasExactTaskIdToken(content: string, taskId: string): boolean {
  if (!content || !taskId) return false;
  const idChar = /[A-Za-z0-9._/-]/;
  const continuationAfterDot = /[A-Za-z0-9_-]/;
  let searchFrom = 0;
  while (searchFrom < content.length) {
    const idx = content.indexOf(taskId, searchFrom);
    if (idx < 0) return false;
    const before = idx > 0 ? content[idx - 1]! : '';
    const end = idx + taskId.length;
    const after = end < content.length ? content[end]! : '';
    const afterNext = end + 1 < content.length ? content[end + 1]! : '';
    const afterIsTokenChar = !!after && idChar.test(after)
      && !(after === '.' && (!afterNext || !continuationAfterDot.test(afterNext)));
    if ((!before || !idChar.test(before)) && !afterIsTokenChar) {
      return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

function genericToolName(obj: any): string | undefined {
  const raw = obj?.tool_name ?? obj?.toolName ?? obj?.name ?? obj?.tool?.name;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** Strict structural correlation for stepless `manage_task(kill)` results.
 *  Requires explicit structured tool identity (`manage_task`) + exact task ID;
 *  for non-error DONE, additionally requires an anchored kill-success line so
 *  arbitrary prose or negations ("was not stopped") never retire an active daemon. */
function steplessManageTaskKillMatches(
  obj: any,
  content: string,
  taskId: string,
  isError: boolean,
): boolean {
  if (genericToolName(obj) !== 'manage_task') return false;
  const rawAction = obj?.action ?? obj?.Action ?? obj?.tool_args?.Action ?? obj?.tool_args?.action;
  if (typeof rawAction === 'string' && rawAction.trim() && rawAction.trim().toLowerCase() !== 'kill') {
    return false;
  }
  const structuredTaskId = typeof obj?.task_id === 'string'
    ? obj.task_id.trim()
    : typeof obj?.taskId === 'string'
      ? obj.taskId.trim()
      : undefined;
  const idMatched = structuredTaskId !== undefined
    ? structuredTaskId === taskId
    : hasExactTaskIdToken(content, taskId);
  if (!idMatched) return false;
  if (isError) return true;
  const escapedId = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = content.replace(/^(?:(?:Created|Completed) At: [^\r\n]*\r?\n|\r?\n)+/i, '');
  const anchoredKillDoneRe = new RegExp(
    `^\\s*(?:(?:killed|terminated|stopped|cancell?ed)\\s+(?:background\\s+)?task(?:\\s+id)?\\s*:?\\s*"?${escapedId}"?(?:[\\s.,;!]|$)|(?:background\\s+)?task(?:\\s+id)?\\s*:?\\s*"?${escapedId}"?\\s+(?:was\\s+|has\\s+been\\s+)?(?:killed|terminated|stopped|cancell?ed)(?:[\\s.,;!]|$))`,
    'i',
  );
  return anchoredKillDoneRe.test(body);
}

function commandWaitCount(state: AntigravityTranscriptState | undefined): number {
  const identifiedAndAnonymous = (state?.pendingTaskIds?.length ?? 0) + (state?.hasPendingAnonymousTask ? 1 : 0);
  return identifiedAndAnonymous || (state?.hasPendingTask ? 1 : 0);
}

/** Count of ordinary (non-daemon) background command/timer tasks currently
 *  tracked as pending in the transcript (excludes subagents). */
export function antigravityPendingCommandCount(state: AntigravityTranscriptState | undefined): number {
  return commandWaitCount(state);
}

function subagentState(ids: readonly string[] | undefined): AntigravityTranscriptState {
  return ids?.length ? { pendingSubagentIds: [...ids] } : {};
}

/** Classify a non-daemon `schedule` call that sets a one-shot sleeping timer
 *  (`DurationSeconds > 0` with no cron or recurring flags). Unlike an executing
 *  `run_command` or subagent, Antigravity returns to the idle composer while
 *  the timer sleeps and retires the task automatically after its single wakeup
 *  (or on explicit `manage_task(kill)` / `TimerCondition` preemption). */
function parseOneShotScheduleTimerCall(call: any): {
  prompt?: string;
  timerCondition?: AntigravityTimerCondition;
} | undefined {
  if ((call?.name ?? call?.function?.name) !== 'schedule') return undefined;
  const args = toolCallArguments(call);
  if (!args || typeof args !== 'object') return undefined;
  if (decodeArgumentValue(args.IsDaemon) === true) return undefined;
  const cronExpr = decodeArgumentValue(args.CronExpression);
  if (typeof cronExpr === 'string' && cronExpr.trim().length > 0) return undefined;
  const maxIterations = decodeArgumentValue(args.MaxIterations);
  if (maxIterations !== undefined && maxIterations !== null && maxIterations !== '') return undefined;
  if (decodeArgumentValue(args.Recurring) === true || decodeArgumentValue(args.Repeat) === true) return undefined;
  const intervalSeconds = decodeArgumentValue(args.IntervalSeconds);
  if (intervalSeconds !== undefined && intervalSeconds !== null && intervalSeconds !== '') return undefined;
  const duration = decodeArgumentValue(args.DurationSeconds);
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) return undefined;

  const prompt = normalizeSingleLinePrompt(decodeArgumentValue(args.Prompt));
  let timerCondition: AntigravityTimerCondition | undefined;
  if (decodeArgumentValue(args.ExactTiming) !== true) {
    const rawCondition = decodeArgumentValue(args.TimerCondition);
    if (typeof rawCondition === 'string') {
      const condition = rawCondition.trim();
      const lower = condition.toLowerCase();
      if (lower === 'any') {
        timerCondition = { kind: 'any' };
      } else if (TASK_NOTIFICATION_ID_RE.test(condition) || SUBAGENT_UUID_RE.test(condition)) {
        timerCondition = { kind: 'sender', senderId: condition };
      }
    }
  }
  return {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(timerCondition ? { timerCondition } : {}),
  };
}

function daemonHintState(state: AntigravityTranscriptState | undefined): AntigravityTranscriptState {
  const hints = state?.pendingDaemonHints;
  if (!hints || (!hints.allDaemon && !hints.descriptions?.length && !hints.oneShotScheduleHints?.length && !hints.stepHints?.length)) {
    return {};
  }
  return {
    pendingDaemonHints: {
      ...(hints.allDaemon ? { allDaemon: true } : {}),
      ...(hints.allScheduleDaemon ? { allScheduleDaemon: true } : {}),
      ...(hints.descriptions?.length ? { descriptions: [...hints.descriptions] } : {}),
      ...(hints.scheduleDescriptions?.length ? { scheduleDescriptions: [...hints.scheduleDescriptions] } : {}),
      ...(hints.nonDaemonDescriptions?.length ? { nonDaemonDescriptions: [...hints.nonDaemonDescriptions] } : {}),
      ...(hints.oneShotScheduleHints?.length ? {
        oneShotScheduleHints: hints.oneShotScheduleHints.map(hint => ({
          ...(hint.prompt !== undefined ? { prompt: hint.prompt } : {}),
          ...(hint.timerCondition ? { timerCondition: cloneTimerCondition(hint.timerCondition) } : {}),
        })),
      } : {}),
      ...(hints.stepHints?.length ? {
        stepHints: hints.stepHints.map(hint => ({
          ...hint,
          ...(hint.timerCondition ? { timerCondition: cloneTimerCondition(hint.timerCondition) } : {}),
          descriptions: [...hint.descriptions],
        })),
      } : {}),
    },
  };
}

function daemonHintsFromToolCalls(
  toolCalls: readonly any[],
  plannerStepIndex?: number,
): AntigravityTranscriptState['pendingDaemonHints'] {
  let daemonCount = 0;
  let scheduleDaemonCount = 0;
  let nonDaemonBgCapableCount = 0;
  const descriptions: string[] = [];
  const scheduleDescriptions: string[] = [];
  const nonDaemonDescriptions: string[] = [];
  const oneShotScheduleHints: { prompt?: string; timerCondition?: AntigravityTimerCondition }[] = [];
  const stepHints: NonNullable<AntigravityTranscriptState['pendingDaemonHints']>['stepHints'] = [];
  for (const [callIndex, call] of toolCalls.entries()) {
    const name = call?.name ?? call?.function?.name;
    if (name !== 'run_command' && name !== 'schedule') continue;
    const args = toolCallArguments(call);
    const isSchedule = name === 'schedule';
    const oneShotTimer = isSchedule ? parseOneShotScheduleTimerCall(call) : undefined;
    const isExplicitDaemon = decodeArgumentValue(args?.IsDaemon) === true;
    const isNonBlocking = isExplicitDaemon || oneShotTimer !== undefined;
    if (isNonBlocking) {
      daemonCount++;
      if (isSchedule) scheduleDaemonCount++;
    } else {
      nonDaemonBgCapableCount++;
    }

    const callDescriptions: string[] = [];
    for (const rawField of [args?.CommandLine, args?.Prompt, args?.CronExpression]) {
      const decoded = decodeArgumentValue(rawField);
      if (typeof decoded === 'string' && decoded.trim()) callDescriptions.push(decoded.trim());
    }
    const cronExpression = decodeArgumentValue(args?.CronExpression);
    if (typeof cronExpression === 'string' && cronExpression.trim()) {
      // RUNNING records wrap schedule expressions as `Cron: <expression>`;
      // retain the raw form too for builds that omit the wrapper.
      callDescriptions.push(`Cron: ${cronExpression.trim()}`);
    }
    if (oneShotTimer) {
      const singleLinePrompt = oneShotTimer.prompt;
      if (singleLinePrompt && !callDescriptions.includes(singleLinePrompt)) {
        callDescriptions.push(singleLinePrompt);
      }
      oneShotScheduleHints.push({
        ...(singleLinePrompt !== undefined ? { prompt: singleLinePrompt } : {}),
        ...(oneShotTimer.timerCondition ? { timerCondition: cloneTimerCondition(oneShotTimer.timerCondition) } : {}),
      });
    } else if (isExplicitDaemon) {
      descriptions.push(...callDescriptions);
      if (isSchedule) scheduleDescriptions.push(...callDescriptions);
    } else {
      nonDaemonDescriptions.push(...callDescriptions);
      if (name === 'run_command') {
        const cmd = decodeArgumentValue(args?.CommandLine);
        if (typeof cmd === 'string' && TIMER_TASK_DESC_RE.test(cmd.trim())) {
          const extracted = extractTimerDescriptionPrompt(cmd.trim());
          if (extracted) nonDaemonDescriptions.push(extracted);
        }
      }
    }
    if (typeof plannerStepIndex === 'number' && Number.isInteger(plannerStepIndex)) {
      stepHints.push({
        stepIndex: plannerStepIndex + callIndex + 1,
        isDaemon: isNonBlocking,
        ...(isSchedule ? { isSchedule: true } : {}),
        ...(oneShotTimer ? { isOneShotSchedule: true } : {}),
        ...(oneShotTimer?.timerCondition ? { timerCondition: cloneTimerCondition(oneShotTimer.timerCondition) } : {}),
        descriptions: callDescriptions,
      });
    }
  }
  if (daemonCount === 0) return undefined;
  return {
    ...(nonDaemonBgCapableCount === 0 ? { allDaemon: true } : {}),
    ...(nonDaemonBgCapableCount === 0 && scheduleDaemonCount === daemonCount ? { allScheduleDaemon: true } : {}),
    ...(descriptions.length > 0 ? { descriptions } : {}),
    ...(scheduleDescriptions.length > 0 ? { scheduleDescriptions } : {}),
    ...(nonDaemonDescriptions.length > 0 ? { nonDaemonDescriptions } : {}),
    ...(oneShotScheduleHints.length > 0 ? { oneShotScheduleHints } : {}),
    ...(stepHints.length > 0 ? { stepHints } : {}),
  };
}

type ClassifiedDaemonBackground =
  | { kind: 'schedule' }
  | { kind: 'command' }
  | { kind: 'one-shot-schedule'; timerCondition?: AntigravityTimerCondition };

function matchSteplessOneShotSchedule(
  hints: NonNullable<AntigravityTranscriptState['pendingDaemonHints']>,
  desc: string | undefined,
  timerKind: AntigravityTimerTaskKind | undefined,
): ClassifiedDaemonBackground | undefined {
  if (timerKind !== 'timer' || !hints.oneShotScheduleHints?.length) return undefined;
  const descPrompt = extractTimerDescriptionPrompt(desc);
  const promptMatches = (candidate: string, observed: string) =>
    candidate.startsWith(observed) || observed.startsWith(candidate);
  // Reject if any non-daemon launch in this batch collides with the observed
  // timer description or extracted prompt.
  if (hints.nonDaemonDescriptions?.some(candidate =>
    (!!desc && (candidate.startsWith(desc) || desc.startsWith(candidate)))
    || (!!descPrompt && promptMatches(candidate, descPrompt)))) {
    return undefined;
  }
  const matching = hints.oneShotScheduleHints.filter(hint => {
    if (descPrompt) {
      return !!hint.prompt && promptMatches(hint.prompt, descPrompt);
    }
    return !hint.prompt;
  });
  const candidates = matching.length > 0
    ? matching
    : (!descPrompt && hints.allDaemon && hints.allScheduleDaemon ? hints.oneShotScheduleHints : []);
  if (candidates.length === 0) return undefined;
  // Attach early-termination TimerCondition only when every matching stepless
  // one-shot hint unambiguously agrees on the exact same condition (and none
  // is non-preemptible); otherwise still classify as one-shot without condition.
  const firstCondition = candidates[0]!.timerCondition;
  const unanimousCondition = firstCondition
    && candidates.every(hint => hint.timerCondition && sameTimerCondition(hint.timerCondition, firstCondition))
    ? cloneTimerCondition(firstCondition)
    : undefined;
  return {
    kind: 'one-shot-schedule',
    ...(unanimousCondition ? { timerCondition: unanimousCondition } : {}),
  };
}

function classifyDaemonBackgroundRecord(
  obj: any,
  hints: AntigravityTranscriptState['pendingDaemonHints'],
): ClassifiedDaemonBackground | undefined {
  if (!hints) return undefined;
  const desc = backgroundTaskDescription(obj);
  const matches = (candidate: string) => !!desc && (candidate.startsWith(desc) || desc.startsWith(candidate));
  const timerKind = classifyTimerTaskKind(obj);
  const descPrompt = extractTimerDescriptionPrompt(desc);
  const promptMatches = (candidate: string) =>
    !!descPrompt && (candidate.startsWith(descPrompt) || descPrompt.startsWith(candidate));
  const descLooksScheduled = timerKind === 'cron' || timerKind === 'timer';
  if (hints.allDaemon) {
    // The latest batch being all-daemon says nothing about older/out-of-order
    // records. Exact logical-step correlation alone is sufficient for its own
    // launches, even when a compact RUNNING omits Task Description.
    const matchedStep = hints.stepHints?.find(hint => hint.isDaemon && hint.stepIndex === obj.step_index);
    if (matchedStep) {
      if (matchedStep.isOneShotSchedule) {
        if (timerKind === 'cron' || timerKind === 'other') return undefined;
        return {
          kind: 'one-shot-schedule',
          ...(matchedStep.timerCondition ? { timerCondition: cloneTimerCondition(matchedStep.timerCondition) } : {}),
        };
      }
      return { kind: (matchedStep.isSchedule || hints.allScheduleDaemon || descLooksScheduled) ? 'schedule' : 'command' };
    }
    if (!hints.stepHints?.length && obj?.step_index === undefined) {
      return matchSteplessOneShotSchedule(hints, desc, timerKind);
    }
    return undefined;
  }
  if (typeof obj?.step_index === 'number' && hints.stepHints?.length) {
    const exactStep = hints.stepHints.find(hint => hint.stepIndex === obj.step_index);
    if (exactStep) {
      if (!exactStep.isDaemon) return undefined;
      if (exactStep.isOneShotSchedule) {
        if (timerKind === 'cron' || timerKind === 'other') return undefined;
        if (exactStep.descriptions.length > 0 && descPrompt && !exactStep.descriptions.some(promptMatches)) {
          return undefined;
        }
        return {
          kind: 'one-shot-schedule',
          ...(exactStep.timerCondition ? { timerCondition: cloneTimerCondition(exactStep.timerCondition) } : {}),
        };
      }
      if (!desc || !exactStep.descriptions.some(matches)) return undefined;
      return { kind: (exactStep.isSchedule || descLooksScheduled) ? 'schedule' : 'command' };
    }
  }
  if (!desc) return undefined;
  const steplessOneShot = matchSteplessOneShotSchedule(hints, desc, timerKind);
  if (steplessOneShot) return steplessOneShot;
  if (!hints.descriptions?.length) return undefined;
  if (!hints.descriptions.some(matches)) return undefined;
  // A compact log may truncate either side of a description. If the same
  // observation also matches an ordinary launch, its daemon provenance is
  // ambiguous: keep the turn-blocking wait rather than releasing authority
  // while an ordinary background command is still running.
  if (hints.nonDaemonDescriptions?.some(matches)) return undefined;
  return { kind: (descLooksScheduled || hints.scheduleDescriptions?.some(matches)) ? 'schedule' : 'command' };
}

function isDaemonBackgroundRecord(
  obj: any,
  hints: AntigravityTranscriptState['pendingDaemonHints'],
): boolean {
  return classifyDaemonBackgroundRecord(obj, hints) !== undefined;
}

function classifyTimerTaskKind(obj: any): AntigravityTimerTaskKind | undefined {
  const desc = backgroundTaskDescription(obj);
  if (!desc) return undefined;
  if (TIMER_TASK_DESC_RE.test(desc)) return 'timer';
  if (CRON_TASK_DESC_RE.test(desc)) return 'cron';
  return 'other';
}

function extractTimerDescriptionPrompt(desc: string | undefined): string | undefined {
  if (!desc) return undefined;
  const prompt = desc.match(TIMER_TASK_PROMPT_RE)?.[1]?.trim();
  return prompt || undefined;
}

type ParsedScheduleTimer =
  | { kind: 'preemptible'; condition: AntigravityTimerCondition; hasExplicitDuration: boolean; prompt?: string }
  | { kind: 'non-preemptible-timer'; prompt?: string };

function normalizeSingleLinePrompt(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const firstLine = raw.trim().split(/\r?\n/, 1)[0]?.trim();
  return firstLine || undefined;
}

function recordOrphanGenericStep(
  existing: readonly number[] | undefined,
  batches: readonly AntigravityToolCallBatch[] | undefined,
  step: number | undefined,
): number[] | undefined {
  if (step === undefined || batchForRunningStep(batches, step)) {
    return existing ? [...existing] : undefined;
  }
  return existing?.includes(step) ? [...existing] : [...(existing ?? []), step];
}

/** Classify a `schedule` tool call's arguments. Only a one-shot timer
 *  (no `CronExpression`, `MaxIterations`, `ExactTiming`, `IsDaemon`, or other
 *  recurring markers) with an explicit early-termination `TimerCondition`
 *  (`'any'` or an exact task/subagent sender ID) is preemptible. `TimerCondition`
 *  omitted, `'never'`, `'all'`, `'system'`, or bare short `'task-N'` without
 *  `<conv>/` — as well as disqualified non-cron schedule variants — stay
 *  non-preemptible and retain their single-line prompt for stepless collision
 *  detection so agy timers that keep running are never cleared early. */
function parseScheduleTimerCall(call: any): ParsedScheduleTimer | undefined {
  if ((call?.name ?? call?.function?.name) !== 'schedule') return undefined;
  const args = toolCallArguments(call);
  if (!args || typeof args !== 'object') return undefined;
  const cronExpr = decodeArgumentValue(args.CronExpression);
  if (typeof cronExpr === 'string' && cronExpr.trim().length > 0) return undefined;

  const prompt = normalizeSingleLinePrompt(decodeArgumentValue(args.Prompt));
  if (decodeArgumentValue(args.IsDaemon) === true) return { kind: 'non-preemptible-timer', prompt };
  const maxIterations = decodeArgumentValue(args.MaxIterations);
  if (maxIterations !== undefined && maxIterations !== null && maxIterations !== '') {
    return { kind: 'non-preemptible-timer', prompt };
  }
  if (decodeArgumentValue(args.ExactTiming) === true) return { kind: 'non-preemptible-timer', prompt };
  if (decodeArgumentValue(args.Recurring) === true || decodeArgumentValue(args.Repeat) === true) {
    return { kind: 'non-preemptible-timer', prompt };
  }
  const intervalSeconds = decodeArgumentValue(args.IntervalSeconds);
  if (intervalSeconds !== undefined && intervalSeconds !== null && intervalSeconds !== '') {
    return { kind: 'non-preemptible-timer', prompt };
  }

  const duration = decodeArgumentValue(args.DurationSeconds);
  let hasExplicitDuration = false;
  if (duration !== undefined && duration !== null) {
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) {
      return { kind: 'non-preemptible-timer', prompt };
    }
    hasExplicitDuration = true;
  }

  const rawCondition = decodeArgumentValue(args.TimerCondition);
  if (typeof rawCondition !== 'string') return { kind: 'non-preemptible-timer', prompt };
  const condition = rawCondition.trim();
  if (!condition) return { kind: 'non-preemptible-timer', prompt };
  const lower = condition.toLowerCase();
  if (lower === 'never' || lower === 'all' || lower === 'system') {
    return { kind: 'non-preemptible-timer', prompt };
  }
  if (lower === 'any') {
    return { kind: 'preemptible', condition: { kind: 'any' }, hasExplicitDuration, prompt };
  }
  if (TASK_NOTIFICATION_ID_RE.test(condition) || SUBAGENT_UUID_RE.test(condition)) {
    return {
      kind: 'preemptible',
      condition: { kind: 'sender', senderId: condition },
      hasExplicitDuration,
      prompt,
    };
  }
  return { kind: 'non-preemptible-timer', prompt };
}

function timerLaunchHintsFromToolCalls(
  toolCalls: readonly any[],
  plannerStepIndex?: number,
): AntigravityTimerLaunchHint[] {
  const stepIndexed = typeof plannerStepIndex === 'number' && Number.isInteger(plannerStepIndex);
  const hints: AntigravityTimerLaunchHint[] = [];
  const nonPreemptiblePrompts: Array<string | undefined> = [];
  for (const [callIndex, call] of toolCalls.entries()) {
    const name = call?.name ?? call?.function?.name;
    if (name === 'run_command' && !stepIndexed) {
      const cmd = decodeArgumentValue(toolCallArguments(call)?.CommandLine);
      if (typeof cmd === 'string' && TIMER_TASK_DESC_RE.test(cmd.trim())) {
        nonPreemptiblePrompts.push(extractTimerDescriptionPrompt(cmd.trim()));
      }
      continue;
    }
    const parsed = parseScheduleTimerCall(call);
    if (!parsed) continue;
    if (parsed.kind === 'non-preemptible-timer') {
      nonPreemptiblePrompts.push(parsed.prompt);
      continue;
    }
    hints.push({
      ...(stepIndexed ? { stepIndex: plannerStepIndex + callIndex + 1 } : {}),
      condition: parsed.condition,
      ...(parsed.hasExplicitDuration ? { hasExplicitDuration: true } : {}),
      ...(parsed.prompt !== undefined ? { prompt: parsed.prompt } : {}),
    });
  }
  if (!stepIndexed && hints.length > 0 && nonPreemptiblePrompts.length > 0) {
    for (const hint of hints) {
      const collides = nonPreemptiblePrompts.some(otherPrompt =>
        !hint.prompt
        || !otherPrompt
        || hint.prompt.startsWith(otherPrompt)
        || otherPrompt.startsWith(hint.prompt),
      );
      if (collides) hint.ambiguousStepless = true;
    }
  }
  return hints;
}

function timerHintMatchesRecord(
  hint: AntigravityTimerLaunchHint,
  runningStep: number | undefined,
  timerTaskKind: AntigravityTimerTaskKind | undefined,
  desc: string | undefined,
): boolean {
  if (timerTaskKind === 'cron' || timerTaskKind === 'other') return false;
  if (hint.stepIndex !== undefined) {
    return runningStep !== undefined
      && hint.stepIndex === runningStep
      && (timerTaskKind === 'timer' || (timerTaskKind === undefined && hint.hasExplicitDuration === true));
  }
  if (hint.ambiguousStepless || timerTaskKind !== 'timer') return false;
  const descPrompt = extractTimerDescriptionPrompt(desc);
  if (hint.prompt) {
    return !!descPrompt && (hint.prompt.startsWith(descPrompt) || descPrompt.startsWith(hint.prompt));
  }
  return !descPrompt && hint.hasExplicitDuration === true;
}

function matchAndConsumeTimerLaunchHint(
  hints: readonly AntigravityTimerLaunchHint[] | undefined,
  runningStep: number | undefined,
  timerTaskKind: AntigravityTimerTaskKind | undefined,
  desc: string | undefined,
): { condition?: AntigravityTimerCondition; remainingHints?: AntigravityTimerLaunchHint[] } {
  if (!hints?.length) return { remainingHints: undefined };
  if (runningStep !== undefined) {
    const exactIndex = hints.findIndex(hint => hint.stepIndex === runningStep);
    if (exactIndex >= 0) {
      const hint = hints[exactIndex]!;
      const remaining = hints.filter((_, index) => index !== exactIndex).map(cloneTimerLaunchHint);
      const condition = timerHintMatchesRecord(hint, runningStep, timerTaskKind, desc)
        ? cloneTimerCondition(hint.condition)
        : undefined;
      return { condition, remainingHints: remaining.length ? remaining : undefined };
    }
  }
  const steplessMatches: number[] = [];
  for (let i = 0; i < hints.length; i++) {
    const hint = hints[i]!;
    if (hint.stepIndex !== undefined) continue;
    if (timerHintMatchesRecord(hint, runningStep, timerTaskKind, desc)) {
      steplessMatches.push(i);
    }
  }
  if (steplessMatches.length === 0) {
    return { remainingHints: hints.map(cloneTimerLaunchHint) };
  }
  const firstCondition = hints[steplessMatches[0]!]!.condition;
  const allSameCondition = steplessMatches.every(idx => sameTimerCondition(hints[idx]!.condition, firstCondition));
  if (!allSameCondition) {
    // Ambiguous stepless hints with disagreeing conditions: fail closed.
    return { remainingHints: hints.map(cloneTimerLaunchHint) };
  }
  const consumedIndex = steplessMatches[0]!;
  const remaining = hints.filter((_, index) => index !== consumedIndex).map(cloneTimerLaunchHint);
  return {
    condition: cloneTimerCondition(firstCondition),
    remainingHints: remaining.length ? remaining : undefined,
  };
}

function pruneTimerHintForStep(
  hints: readonly AntigravityTimerLaunchHint[] | undefined,
  step: number | undefined,
): AntigravityTimerLaunchHint[] | undefined {
  if (!hints?.length || step === undefined) return hints ? hints.map(cloneTimerLaunchHint) : undefined;
  const next = hints.filter(hint => hint.stepIndex !== step).map(cloneTimerLaunchHint);
  return next.length ? next : undefined;
}

/** Metadata prefix of a `[Message] ...` header strictly BEFORE `content=`, so
 *  payload text quoting `sender=` or `priority=MESSAGE_PRIORITY_LOW/HIGH` can
 *  never forge or suppress header metadata (and compact line-joining truncation
 *  cannot cause compact/full skew). */
function systemMessageHeaderMeta(header: string): string {
  const contentAt = header.search(/(?:^|\s)content=/);
  return contentAt >= 0 ? header.slice(0, contentAt) : header;
}

/** Extract the waking message sender that can satisfy a one-shot timer's
 *  `TimerCondition`. Pure reminders/notices without a `[Message]` header and
 *  `MESSAGE_PRIORITY_LOW` piggybacked notices do NOT wake the planner and never
 *  preempt a timer. `sender=system` qualifies only when marked `MESSAGE_PRIORITY_HIGH`. */
function extractWakingMessageSender(
  header: string,
  sender: string | undefined,
  legacyTaskId: string | undefined,
): string | undefined {
  const meta = systemMessageHeaderMeta(header);
  if (meta && MESSAGE_PRIORITY_LOW_RE.test(meta)) return undefined;
  if (sender) {
    if (sender === 'system') {
      return MESSAGE_PRIORITY_HIGH_RE.test(meta) ? sender : undefined;
    }
    return sender;
  }
  return legacyTaskId;
}

function isTimerPreemptedByMessage(
  timerTaskId: string,
  timerRunningStep: number | undefined,
  condition: AntigravityTimerCondition,
  wakingSender: string,
  messageStep: number | undefined,
): boolean {
  if (wakingSender === timerTaskId) return false;
  if (timerRunningStep !== undefined && messageStep !== undefined && !(messageStep > timerRunningStep)) {
    return false;
  }
  return condition.kind === 'any' || wakingSender === condition.senderId;
}

function upsertWakeupSignal(
  signals: readonly AntigravityWakeupSignal[] | undefined,
  sender: string,
  step: number,
): AntigravityWakeupSignal[] {
  const bySender = new Map<string, number>();
  for (const sig of signals ?? []) {
    const prev = bySender.get(sig.sender);
    bySender.set(sig.sender, prev === undefined ? sig.step : Math.max(prev, sig.step));
  }
  const prev = bySender.get(sender);
  bySender.set(sender, prev === undefined ? step : Math.max(prev, step));
  return [...bySender.entries()]
    .map(([s, st]) => ({ sender: s, step: st }))
    .sort((a, b) => b.step - a.step)
    .slice(0, MAX_PENDING_WAKEUP_SIGNALS);
}

function settlePreemptedTimers(
  state: AntigravityTranscriptState,
  wakingSender: string | undefined,
  messageStep: number | undefined,
): { state: AntigravityTranscriptState; settledCount: number } {
  if (!wakingSender || !state.taskRuns?.length) return { state, settledCount: 0 };
  const activeIds = new Set(state.pendingTaskIds ?? []);
  const preemptedIds: string[] = [];
  for (const run of state.taskRuns) {
    if (!run.taskId || !run.timerCondition) continue;
    if (!activeIds.has(run.taskId) && !run.recovered) continue;
    if (isTimerPreemptedByMessage(run.taskId, run.runningStep, run.timerCondition, wakingSender, messageStep)) {
      preemptedIds.push(run.taskId);
    }
  }
  if (preemptedIds.length === 0) return { state, settledCount: 0 };
  let next = state;
  for (const taskId of preemptedIds) {
    next = removePendingTaskId(next, taskId);
  }
  return { state: next, settledCount: preemptedIds.length };
}

/** Retire active one-shot `schedule(DurationSeconds)` timers whose
 *  `TimerCondition` (`'any'` or exact sender) was satisfied by a post-launch
 *  waking `[Message]`. Keeps TUI footer accounting and scheduled anchors in
 *  sync when Antigravity silently cancels the timer without a cancel record. */
function retirePreemptedOneShotScheduleTimers(
  state: AntigravityTranscriptState,
  wakingSender: string | undefined,
  messageStep: number | undefined,
  events: CodexBridgeEvent[],
  location: Pick<CodexBridgeEvent, 'uuid' | 'rolloutPath' | 'rolloutOffset'>,
  timestampMs: number,
): AntigravityTranscriptState {
  if (!wakingSender || !state.oneShotScheduleTimers?.length) return state;
  const activeOneShots = new Set(state.oneShotScheduleTaskIds ?? []);
  const preemptedIds: string[] = [];
  for (const timer of state.oneShotScheduleTimers) {
    if (!timer.timerCondition || !activeOneShots.has(timer.taskId)) continue;
    if (isTimerPreemptedByMessage(timer.taskId, timer.runningStep, timer.timerCondition, wakingSender, messageStep)) {
      preemptedIds.push(timer.taskId);
    }
  }
  if (preemptedIds.length === 0) return state;
  let next = state;
  for (const taskId of preemptedIds) {
    next = removeActiveDaemonTaskId(next, taskId);
    events.push({
      ...location,
      uuid: `${location.uuid}:scheduled-retired:${taskId}`,
      timestampMs,
      kind: 'scheduled_task_retired',
      text: '',
      scheduledTaskId: taskId,
    });
  }
  return next;
}

/** Reconcile out-of-order one-shot `schedule(DurationSeconds)` launches whose
 *  `GENERIC RUNNING` landed physically before its launching `PLANNER_RESPONSE`.
 *  Promotes matching pending timer runs into active non-blocking scheduled
 *  timers (or retires them immediately if a post-launch waking signal already
 *  satisfied their `TimerCondition`). */
function reconcileLateOneShotScheduleLaunches(
  state: AntigravityTranscriptState,
  daemonHints: AntigravityTranscriptState['pendingDaemonHints'],
  events: CodexBridgeEvent[],
  location: Pick<CodexBridgeEvent, 'uuid' | 'rolloutPath' | 'rolloutOffset'>,
  timestampMs: number,
  eventTurn: { sourceTurnId?: string },
): AntigravityTranscriptState {
  const stepHints = daemonHints?.stepHints?.filter(hint => hint.isOneShotSchedule === true);
  if (!stepHints?.length) return state;
  let next = state;
  for (const { stepIndex, timerCondition } of stepHints) {
    const run = next.taskRuns?.find(candidate =>
      candidate.taskId !== undefined
      && candidate.runningStep === stepIndex
      && candidate.timerTaskKind !== 'cron'
      && candidate.timerTaskKind !== 'other');
    // A restored Timer: RUNNING is already active by the time its planner
    // supplies the condition. Match its launch slot just like a pending run.
    const taskId = run?.taskId ?? next.oneShotScheduleTaskIds?.find(id => next.backgroundLaunchSteps?.[id] === stepIndex);
    if (!taskId) continue;
    if (run) next = removePendingTaskId(next, taskId);
    const alreadyPreempted = timerCondition
      && next.pendingWakeupSignals?.some(sig =>
        isTimerPreemptedByMessage(taskId, stepIndex, timerCondition, sig.sender, sig.step));
    const alreadySelfFired = next.pendingWakeupSignals?.some(sig => sig.sender === taskId && sig.step > stepIndex);
    const ignored = [...new Set([...(next.ignoredDaemonTaskIds ?? []), taskId])];
    if (alreadyPreempted || alreadySelfFired) {
      if (!run) {
        next = removeActiveDaemonTaskId(next, taskId);
        events.push({
          ...location, uuid: `${location.uuid}:scheduled-retired:${taskId}`, timestampMs,
          kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId,
        });
      }
      next = { ...next, ignoredDaemonTaskIds: ignored };
      continue;
    }
    if (run || next.observedOrphanGenericSteps?.includes(stepIndex)) {
      events.push({
        ...location, uuid: `${location.uuid}:scheduled-created:${taskId}`, timestampMs,
        kind: 'scheduled_task_created', text: '', scheduledTaskId: taskId, scheduledOneShot: true, logicalStep: stepIndex, ...eventTurn,
      });
    }
    const nextTimers = (next.oneShotScheduleTimers ?? []).filter(entry => entry.taskId !== taskId);
    if (timerCondition) {
      nextTimers.push({ taskId, runningStep: stepIndex, timerCondition });
    }
    next = { ...next, oneShotScheduleTimers: nextTimers.length ? nextTimers.map(cloneOneShotScheduleTimer) : undefined };
    // A restored timer's owner may have finished before the planner arrived.
    if (!run) continue;
    next = {
      ...next,
      ignoredDaemonTaskIds: ignored,
      activeDaemonTaskIds: [...new Set([...(next.activeDaemonTaskIds ?? []), taskId])],
      currentTurnDaemonTaskIds: [...new Set([...(next.currentTurnDaemonTaskIds ?? []), taskId])],
      scheduleDaemonTaskIds: [...new Set([...(next.scheduleDaemonTaskIds ?? []), taskId])],
      oneShotScheduleTaskIds: [...new Set([...(next.oneShotScheduleTaskIds ?? []), taskId])],
    };
  }
  return next;
}

/** Buffer every valid waking `[Message]` observation for the turn. The buffer
 *  exists precisely for physical write orders where the message lands before
 *  the timer's PLANNER/RUNNING; whether a signal can settle a timer is decided
 *  later by `isTimerPreemptedByMessage` (strict step order, sender/condition
 *  match, self guard). The 64-entry cap keeps this bounded. */
function recordPendingWakeupSignal(
  state: AntigravityTranscriptState,
  wakingSender: string | undefined,
  messageStep: number | undefined,
): AntigravityTranscriptState {
  if (!wakingSender || messageStep === undefined) return state;
  const nextSignals = upsertWakeupSignal(state.pendingWakeupSignals, wakingSender, messageStep);
  return replaceCommandState(state, commandState({
    ...state,
    pendingWakeupSignals: nextSignals,
  }));
}

function reconcileTimerLaunchHints(
  state: AntigravityTranscriptState,
  newHints: readonly AntigravityTimerLaunchHint[],
): AntigravityTranscriptState {
  const existingStepHints = (state.pendingTimerHints ?? [])
    .filter(hint => hint.stepIndex !== undefined)
    .map(cloneTimerLaunchHint);
  const hadSteplessHints = (state.pendingTimerHints?.length ?? 0) !== existingStepHints.length;
  if (newHints.length === 0 && !hadSteplessHints) return state;

  let nextRuns = state.taskRuns
    ? state.taskRuns.map(run => ({
      ...run,
      ...(run.timerCondition ? { timerCondition: cloneTimerCondition(run.timerCondition) } : {}),
    }))
    : undefined;
  const activeIds = new Set(state.pendingTaskIds ?? []);
  const retroactivelyPreemptedIds: string[] = [];
  const nextHints = [...existingStepHints];

  for (const hint of newHints) {
    if (hint.stepIndex !== undefined) {
      const runIndex = nextRuns?.findIndex(run =>
        run.taskId !== undefined && run.runningStep === hint.stepIndex) ?? -1;
      if (runIndex >= 0) {
        const run = nextRuns![runIndex]!;
        if (!run.timerCondition && timerHintMatchesRecord(hint, run.runningStep, run.timerTaskKind, undefined)) {
          const attached = cloneTimerCondition(hint.condition);
          nextRuns![runIndex] = { ...run, timerCondition: attached };
          if (
            (activeIds.has(run.taskId!) || run.recovered)
            && state.pendingWakeupSignals?.some(sig =>
              isTimerPreemptedByMessage(run.taskId!, run.runningStep, attached, sig.sender, sig.step))
          ) {
            retroactivelyPreemptedIds.push(run.taskId!);
          }
        }
        continue;
      }
      // If a GENERIC record for this exact logical step already landed and
      // completed (or ended as DONE/ERROR/daemon) before this late planner
      // arrived, do not retain a zombie hint for an already-settled step.
      if (state.observedOrphanGenericSteps?.includes(hint.stepIndex)) continue;
      const existingIdx = nextHints.findIndex(existing => existing.stepIndex === hint.stepIndex);
      if (existingIdx >= 0) nextHints[existingIdx] = cloneTimerLaunchHint(hint);
      else nextHints.push(cloneTimerLaunchHint(hint));
    } else {
      nextHints.push(cloneTimerLaunchHint(hint));
    }
  }

  let nextState = replaceCommandState(state, commandState({
    ...state,
    taskRuns: nextRuns,
    pendingTimerHints: nextHints.length ? nextHints : undefined,
  }));
  for (const taskId of retroactivelyPreemptedIds) {
    nextState = removePendingTaskId(nextState, taskId);
  }
  return nextState;
}

function removePendingTaskId(
  state: AntigravityTranscriptState,
  completedId: string | undefined,
  recoverable = false,
): AntigravityTranscriptState {
  const ids = state.pendingTaskIds ?? [];
  const runs = state.taskRuns ?? [];
  const isActiveKnown = completedId !== undefined && ids.includes(completedId);
  const targetRun = runs.find(run => run.taskId === completedId);

  if (recoverable) {
    if (!isActiveKnown) return state;
    const remaining = ids.filter(id => id !== completedId);
    const nextRuns = targetRun
      ? runs.map(run => run.taskId === completedId ? { ...run, recovered: true } : { ...run })
      : runs;
    return replaceCommandState(state, commandState({
      ...state,
      hasPendingTask: remaining.length > 0 || !!state.hasPendingAnonymousTask,
      pendingTaskIds: remaining,
      taskRuns: nextRuns,
    }));
  }

  // A completion/kill can arrive after heuristic recovery removed the active
  // ID. It is still authoritative and must delete the recoverable tombstone.
  if (completedId && targetRun?.recovered && !isActiveKnown) {
    return replaceCommandState(state, commandState({
      ...state,
      taskRuns: runs.filter(run => run.taskId !== completedId),
    }));
  }

  if (ids.length > 0) {
    // Once concrete IDs are tracked, an absent or unrelated ID proves nothing
    // about those waits. This applies to completion notifications and explicit
    // manage_task kills alike, including a sole tracked task.
    if (!isActiveKnown) return state;
    const remaining = ids.filter(id => id !== completedId);
    return replaceCommandState(state, commandState({
      ...state,
      hasPendingTask: remaining.length > 0 || !!state.hasPendingAnonymousTask,
      pendingTaskIds: remaining,
      taskRuns: runs.filter(run => run.taskId !== completedId),
    }));
  }

  // Legacy RUNNING records without an ID retain their historical clear-all
  // completion behavior. Known recovered tombstones are independent identities
  // and survive an unrelated legacy/anonymous completion.
  return replaceCommandState(state, commandState({
    ...state,
    hasPendingTask: false,
    hasPendingAnonymousTask: false,
    pendingTaskRunningStep: undefined,
    hasPendingTaskResult: false,
    pendingTaskResultIds: undefined,
    taskRuns: runs.filter(run => run.taskId),
  }));
}

function recoverAnonymousWait(state: AntigravityTranscriptState): AntigravityTranscriptState {
  const runs = state.taskRuns?.map(run => !run.taskId && state.hasPendingAnonymousTask
    ? { ...run, recovered: true }
    : { ...run });
  return replaceCommandState(state, commandState({
    ...state,
    hasPendingTask: false,
    hasPendingAnonymousTask: false,
    taskRuns: runs,
  }));
}

/** Add one logical planner range and reconcile every matching run, including
 *  heuristic-recovery tombstones. A sibling DONE can be retracted for every
 *  task in the batch rather than only for the most recently observed RUNNING. */
function reconcileToolCallBatch(
  state: AntigravityTranscriptState,
  batch: AntigravityToolCallBatch,
): AntigravityTranscriptState {
  const batches = state.toolCallBatches?.some(candidate =>
    candidate.startStep === batch.startStep && candidate.endStep === batch.endStep)
    ? [...state.toolCallBatches!]
    : [...(state.toolCallBatches ?? []), batch];
  const reactivatedIds: string[] = [];
  let reactivateAnonymous = false;
  const runs = state.taskRuns?.map(run => {
    if (!batchContainsStep(batch, run.runningStep) || !isSiblingResult(run, batches)) return { ...run };
    const { resultStep: _siblingResult, recovered: _recovered, ...withoutEvidence } = run;
    if (run.recovered) {
      if (run.taskId) reactivatedIds.push(run.taskId);
      else reactivateAnonymous = true;
    }
    return withoutEvidence;
  });
  const pendingTaskIds = [...new Set([...(state.pendingTaskIds ?? []), ...reactivatedIds])];
  const hasAnonymous = !!state.hasPendingAnonymousTask || reactivateAnonymous;
  return replaceCommandState(state, commandState({
    ...state,
    hasPendingTask: !!state.hasPendingTask || reactivatedIds.length > 0 || reactivateAnonymous,
    pendingTaskIds,
    hasPendingAnonymousTask: hasAnonymous,
    taskRuns: runs,
    toolCallBatches: batches,
  }));
}

function hasRunInToolCallBatch(
  state: AntigravityTranscriptState,
  batch: AntigravityToolCallBatch,
): boolean {
  return state.taskRuns?.some(run => batchContainsStep(batch, run.runningStep)) === true
    || batchContainsStep(batch, state.pendingTaskRunningStep);
}

/** Match the tool's result header, not arbitrary conversationIds in output. */
function createdSubagentIds(content: string): string[] {
  // A launch has only timestamp metadata before this header. read_file and
  // run_command output can quote the same text later in their result bodies.
  const match = content.match(/^(?:(?:Created|Completed) At: [^\r\n]+\r?\n)*Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([A-Za-z0-9._-]+)"/);
  return match ? [match[1]] : [];
}

/** Only the notification header supplies provenance; a report body may quote
 *  other agents' sender= strings or even another complete envelope. */
export function parseAntigravitySystemMessage(content: string) {
  const { message, nativeEnvelope } = systemMessagePayload(content);
  const header = message.match(/^\[Message\] ([^\r\n]*)/)?.[1] ?? '';
  const sender = systemMessageHeaderMeta(header).match(/(?:^|\s)sender=([A-Za-z0-9._/-]+)(?:\s|$)/)?.[1];
  const body = header.match(/(?:^|\s)content=(.*)/)?.[1];
  return {
    header, sender,
    payload: body ?? (header || message),
    serverRestart: isServerRestartStopNotice(nativeEnvelope, sender, body),
  };
}

const SERVER_RESTART_NOTICE = '[Notice] All your subagents and background tasks have been stopped due to server restart.';

/** This notice stops native background work while the foreground request may still need an answer. */
function isServerRestartStopNotice(nativeEnvelope: boolean, sender: string | undefined, payload: string | undefined): boolean {
  return nativeEnvelope && sender === 'system' && hasServerRestartNoticePayload(payload);
}

function hasServerRestartNoticePayload(payload: string | undefined): boolean {
  return payload?.startsWith(SERVER_RESTART_NOTICE) === true && /^(?:\s|$)/.test(payload.slice(SERVER_RESTART_NOTICE.length));
}

/** A late stop can straddle newer work already folded from this transcript.
 *  Only turn-local waits can borrow the current owner's step. */
function stopWorkAtServerRestart(
  state: AntigravityTranscriptState,
  step: number | undefined,
  scheduledIds: readonly string[],
): { retiredSchedules: Set<string>; state: AntigravityTranscriptState } {
  const newerOwner = step !== undefined && state.currentUserInputStep !== undefined && state.currentUserInputStep > step;
  const launchedAfterStop = (at: number | undefined) => step !== undefined && at !== undefined && at > step;
  const runSurvives = (run: { runningStep?: number; ownerStep?: number }) =>
    launchedAfterStop(run.runningStep ?? run.ownerStep);
  const survives = (at: number | undefined) => at === undefined ? newerOwner : launchedAfterStop(at);
  const runSteps = new Map(state.taskRuns?.map(run => [run.taskId, run.runningStep]));
  const timerSteps = new Map(state.oneShotScheduleTimers?.map(timer => [timer.taskId, timer.runningStep]));
  const currentTurnDaemons = new Set(state.currentTurnDaemonTaskIds);
  const daemonSurvives = (id: string) => {
    const launch = state.backgroundLaunchSteps?.[id] ?? timerSteps.get(id);
    return launch === undefined ? newerOwner && currentTurnDaemons.has(id) : survives(launch);
  };
  const retiredSchedules = new Set(scheduledIds.filter(id => !daemonSurvives(id)));
  // A retired anchor can share an ID with a newer ordinary command. Its
  // durable retirement must not revoke that command's callback authority.
  const runs = [...(state.taskRuns ?? []), ...(state.foldedCommandRuns ?? [])];
  const newerRuns = new Set(runs.filter(runSurvives).map(run => run.taskId));
  const stoppedDaemons = [...retiredSchedules,
    ...(state.activeDaemonTaskIds ?? []).filter(id => !daemonSurvives(id)),
  ].filter(id => !newerRuns.has(id));
  const ignored = new Set([...(state.ignoredDaemonTaskIds ?? []), ...retiredSchedules]
    .filter(id => !newerRuns.has(id)));
  const stoppedRuns = [...(state.pendingTaskIds ?? []), ...runs.map(run => run.taskId)]
    .filter((id): id is string => id !== undefined && !newerRuns.has(id));
  const stoppedSubagents = new Set(state.pendingSubagentIds?.filter(id => !survives(state.backgroundLaunchSteps?.[id])));
  const pendingIds = state.pendingTaskIds?.filter(id => launchedAfterStop(runSteps.get(id)));
  const legacyAnonymous = state.hasPendingTask && !state.pendingTaskIds?.length && (!runSteps.size || runSteps.has(undefined));
  const anonymous = (state.hasPendingAnonymousTask || legacyAnonymous)
    && survives(runSteps.get(undefined) ?? state.pendingTaskRunningStep);

  return {
    retiredSchedules,
    state: {
      ...commandState({
        hasPendingTask: !!pendingIds?.length || anonymous,
        hasPendingAnonymousTask: anonymous,
        pendingTaskIds: pendingIds,
        pendingTaskRunningStep: anonymous ? state.pendingTaskRunningStep : undefined,
        hasPendingTaskResult: anonymous && state.hasPendingTaskResult,
        pendingTaskResultIds: state.pendingTaskResultIds,
        taskRuns: state.taskRuns?.filter(run => run.taskId ? launchedAfterStop(run.runningStep)
          : survives(run.runningStep ?? state.pendingTaskRunningStep)),
        foldedCommandRuns: state.foldedCommandRuns?.filter(runSurvives),
        pendingTimerHints: state.pendingTimerHints?.filter(hint => survives(hint.stepIndex)),
        pendingWakeupSignals: state.pendingWakeupSignals?.filter(signal => survives(signal.step)),
        unmatchedDoneSteps: state.unmatchedDoneSteps?.filter(survives),
        observedOrphanGenericSteps: state.observedOrphanGenericSteps?.filter(survives),
        toolCallBatches: state.toolCallBatches?.filter(batch => survives(batch.startStep)),
      }),
      ...subagentState(state.pendingSubagentIds?.filter(id => !stoppedSubagents.has(id))),
      ...ignoredDaemonTaskState({
        ignoredDaemonTaskIds: [...ignored],
        activeDaemonTaskIds: state.activeDaemonTaskIds?.filter(daemonSurvives),
        scheduleDaemonTaskIds: state.scheduleDaemonTaskIds?.filter(daemonSurvives),
        oneShotScheduleTaskIds: state.oneShotScheduleTaskIds?.filter(daemonSurvives),
        oneShotScheduleTimers: state.oneShotScheduleTimers,
        pendingDaemonKills: state.pendingDaemonKills?.filter(kill => survives(kill.stepIndex)),
      }),
      ...turnDaemonState({ currentTurnDaemonTaskIds: state.currentTurnDaemonTaskIds?.filter(daemonSurvives) }),
      ...(state.pendingDaemonHints?.stepHints?.some(hint => survives(hint.stepIndex))
        || (newerOwner && !state.pendingDaemonHints?.stepHints?.length) ? daemonHintState(state) : {}),
      ...releasedOrphanState(state, [...stoppedRuns, ...stoppedDaemons, ...stoppedSubagents]),
      ...(step !== undefined ? { lastServerRestartStep: step } : {}),
      // A stop neither answers the user nor invalidates a clean held answer.
      ...(state.hasOpenTurn ? { hasOpenTurn: true } : {}),
      ...(state.provisionalFinal && !state.endedWithError
        && (!hasAntigravityPendingTasks(state) || survives(state.provisionalFinal.logicalStep))
        ? { provisionalFinal: state.provisionalFinal } : {}),
    },
  };
}

const SHORT_SYSTEM_PREAMBLE = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.';
const NATIVE_SYSTEM_PREAMBLES = [
  SHORT_SYSTEM_PREAMBLE,
  `${SHORT_SYSTEM_PREAMBLE} It is provided by the system as important information to pay attention to.`,
];

function matchesNativeSystemPreamble(text: string, clipped = false): boolean {
  // The two native sentences can be separated by whitespace, including newlines.
  const normalized = text.replace(/\.\s+/, '. ');
  return NATIVE_SYSTEM_PREAMBLES.some(preamble => preamble === normalized.trimEnd()
    || (clipped && preamble.startsWith(normalized)));
}

/** Could the bytes before the compact marker start a native restart notice? */
function isServerRestartNoticePrefix(head: string): boolean {
  let text = head.trimStart();
  if (!text.startsWith('[')) {
    const tagLine = /(?:^|\n)[ \t]*(?=<)/.exec(text);
    if (!tagLine) return matchesNativeSystemPreamble(text, true);
    const preamble = text.slice(0, tagLine.index).trimEnd();
    if (preamble && !matchesNativeSystemPreamble(preamble)) return false;
    text = text.slice(tagLine.index + tagLine[0].length);
    const tag = '<SYSTEM_MESSAGE>';
    if (!text.startsWith(tag)) return tag.startsWith(text);
    text = text.slice(tag.length);
    if (!/^[ \t]*\r?\n/.test(text)) return /^[ \t]*\r?$/.test(text);
    text = text.trimStart();
  }

  const label = '[Message] ';
  if (!text.startsWith(label)) return label.startsWith(text);
  const header = text.slice(label.length);
  const content = /(?:^|[^\S\r\n])content=/.exec(header);
  const fields = header.slice(0, content?.index).split(/[^\S\r\n]+/);
  const partial = content ? '' : fields.pop()!;
  let system = false;
  for (const field of fields) {
    if (field.startsWith('sender=')) {
      if (system || field !== 'sender=system') return false;
      system = true;
    } else if (field && !/^[A-Za-z_][\w.-]*=\S+$/.test(field)) return false;
  }
  if (content) {
    const body = header.slice(content.index + content[0].length);
    return system && (SERVER_RESTART_NOTICE.startsWith(body) || hasServerRestartNoticePayload(body));
  }
  if (partial.startsWith('sender=')) return !system && 'sender=system'.startsWith(partial);
  return !partial || /^[A-Za-z_][\w.-]*(?:=\S*)?$/.test(partial);
}

function systemMessagePayload(content: string): { message: string; nativeEnvelope: boolean } {
  const text = content.trim();
  if (text.startsWith('[Message] ')) return { message: text, nativeEnvelope: true };

  const envelope = /(?:^|\n)[ \t]*<SYSTEM_MESSAGE>[ \t]*\r?\n([\s\S]*?)(?:\r?\n[ \t]*<\/SYSTEM_MESSAGE>|$)/.exec(text);
  if (!envelope) return { message: text, nativeEnvelope: false };

  // Legacy records may have other text before the envelope. Their task results
  // are still readable, but a quoted envelope cannot authorize a global stop.
  const preamble = text.slice(0, envelope.index).trim();
  return { message: envelope[1]!.trim(), nativeEnvelope: !preamble || matchesNativeSystemPreamble(preamble) };
}

/** Compact transcripts JSON-encode each args field separately; full logs and
 *  function-call encodings can already carry native values. Decode one layer. */
function decodeArgumentValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function toolCallArguments(call: any): any {
  const args = call?.args ?? call?.function?.arguments;
  if (typeof args !== 'string') return args;
  try { return JSON.parse(args); } catch { return undefined; }
}

/** An explicit kill abandons the requested waits. list/send_message/ordinary
 *  tools cannot do that. Support agy's args and the function-call encoding. */
function abandonSubagentWaits(state: AntigravityTranscriptState, toolCalls: any[]): AntigravityTranscriptState {
  for (const call of toolCalls) {
    if ((call?.name ?? call?.function?.name) !== 'manage_subagents') continue;
    const args = toolCallArguments(call);
    const action = decodeArgumentValue(args?.Action);
    const conversationIds = decodeArgumentValue(args?.ConversationIds);
    if (action !== 'kill_all' && !(action === 'kill' && Array.isArray(conversationIds))) continue;
    const ids = action === 'kill_all'
      ? undefined
      : state.pendingSubagentIds?.filter(id => !(conversationIds as unknown[]).includes(id));
    // Cancel the old "waiting" narration as well: otherwise kill_all could
    // immediately flush that stale candidate before the kill's result lands.
    const { provisionalFinal: _final, pendingSubagentIds: _ids, foldedCommandRuns, ...rest } = state;
    const folded = foldedCommandRuns?.filter(run => run.kind !== 'subagent'
      || (action !== 'kill_all' && !(conversationIds as unknown[]).includes(run.taskId)));
    state = { ...rest, ...subagentState(ids), ...(folded?.length ? { foldedCommandRuns: folded } : {}) };
  }
  return state;
}

/** An explicit `manage_task(Action="kill", TaskId=...)` abandons that
 *  background task wait without clearing unrelated tasks or subagents.
 *  Standing daemon kills are deferred until their `GENERIC DONE` result
 *  confirms the kill succeeded (a failed kill leaves the daemon running in
 *  the TUI footer and keeps scheduled task anchors intact). */
function abandonCommandWaits(
  state: AntigravityTranscriptState,
  toolCalls: any[],
  plannerStepIndex?: number,
  knownScheduledTaskIds?: ReadonlySet<string>,
  retiredScheduledTaskIds?: string[],
): AntigravityTranscriptState {
  for (const [callIndex, call] of toolCalls.entries()) {
    if ((call?.name ?? call?.function?.name) !== 'manage_task') continue;
    const args = toolCallArguments(call);
    const action = decodeArgumentValue(args?.Action);
    const taskId = decodeArgumentValue(args?.TaskId);
    if (action !== 'kill' || typeof taskId !== 'string' || !taskId.trim()) continue;
    // A concrete kill ID cannot be correlated to an anonymous legacy wait.
    // Completion notifications retain their legacy recovery semantics, but an
    // explicit kill for another/unknown task must not erase that wait.
    const normalizedTaskId = taskId.trim();
    state = removeFoldedRun(state, normalizedTaskId);
    const isActiveDaemon = state.activeDaemonTaskIds?.includes(normalizedTaskId) === true;
    const isScheduleDaemon = state.scheduleDaemonTaskIds?.includes(normalizedTaskId) === true
      || knownScheduledTaskIds?.has(normalizedTaskId) === true;
    if (isActiveDaemon || isScheduleDaemon) {
      const killStep = typeof plannerStepIndex === 'number' && Number.isInteger(plannerStepIndex)
        ? plannerStepIndex + callIndex + 1
        : undefined;
      if (killStep !== undefined && state.unmatchedDoneSteps?.includes(killStep)) {
        state = removeActiveDaemonTaskId(state, normalizedTaskId);
        if (isScheduleDaemon) retiredScheduledTaskIds?.push(normalizedTaskId);
        const remainingDone = (state.unmatchedDoneSteps ?? []).filter(s => s !== killStep);
        state = replaceCommandState(state, commandState({
          ...state,
          unmatchedDoneSteps: remainingDone.length ? remainingDone : undefined,
        }));
      } else {
        state = {
          ...state,
          pendingDaemonKills: [
            ...(state.pendingDaemonKills ?? []),
            {
              taskId: normalizedTaskId,
              ...(killStep !== undefined ? { stepIndex: killStep } : {}),
              ...(isScheduleDaemon ? { isSchedule: true } : {}),
            },
          ],
        };
      }
      const trackedAsOrdinary = state.pendingTaskIds?.includes(normalizedTaskId) === true
        || state.taskRuns?.some(run => run.taskId === normalizedTaskId) === true;
      if (!trackedAsOrdinary) continue;
    }
    const hasKnownRun = state.taskRuns?.some(run => run.taskId === normalizedTaskId) === true;
    if (!state.pendingTaskIds?.length && state.hasPendingTask && !hasKnownRun) continue;
    state = removePendingTaskId(state, normalizedTaskId);
    const { provisionalFinal: _final, ...rest } = state;
    state = rest;
  }
  return state;
}

/** 与原生等待折叠使用同一判定：只有针对实际待处理任务的显式 kill 才能放弃等待。 */
function abandonBackgroundWaits(
  state: AntigravityTranscriptState,
  toolCalls: any[],
  plannerStepIndex?: number,
  knownScheduledTaskIds?: ReadonlySet<string>,
  retiredScheduledTaskIds?: string[],
): AntigravityTranscriptState {
  return abandonCommandWaits(
    abandonSubagentWaits(state, toolCalls),
    toolCalls,
    plannerStepIndex,
    knownScheduledTaskIds,
    retiredScheduledTaskIds,
  );
}

/** Tool calls that are part of the background-task mechanism itself —
 *  launching a task (`manage_task`) or polling/scheduling (`schedule`).
 *  Observed logs call BOTH of these synchronously too (their GENERIC result is
 *  DONE while polling status), so a name never SETS the pending flag by itself
 *  (only a GENERIC RUNNING does). Their role here is narrower: once a
 *  GENERIC RUNNING has latched hasPendingTask, an intervening call to one of
 *  these tools must NOT clear it — the wait it is part of is still in flight.
 *  Empirically the RUNNING record and these calls are written out of
 *  step_index order, so clearing on every PLANNER tool_call dropped the flag
 *  for the majority of real build/review waits (63%). manage_subagents also
 *  preserves both waits: managing agents says nothing about a command.
 *  invoke_subagent is deliberately NOT in this set. It is substantive new
 *  work, so the ordinary foreground branch clears the legacy command wait
 *  and old candidate while retaining every outstanding subagent id. */
const TASK_POLL_TOOL_NAMES = new Set(['manage_task', 'schedule', 'manage_subagents', 'swarm_wait']);

function isTaskPollToolCall(toolCall: any): boolean {
  const name = toolCall?.name ?? toolCall?.function?.name;
  return typeof name === 'string' && TASK_POLL_TOOL_NAMES.has(name);
}

function isSubagentLaunchToolCall(toolCall: any): boolean {
  return (toolCall?.name ?? toolCall?.function?.name) === 'invoke_subagent';
}

/** 复用原生显式放弃判定，避免把错 ID 的 kill 与前台启发式恢复组合误当结算。 */
function isExplicitBackgroundKillRecord(state: AntigravityTranscriptState, obj: any): boolean {
  return hasAntigravityPendingTasks(state) && obj?.type === 'PLANNER_RESPONSE'
    && obj.status !== 'ERROR' && obj.status !== 'FAILED' && Array.isArray(obj.tool_calls)
    && !hasAntigravityPendingTasks(abandonBackgroundWaits(state, obj.tool_calls));
}

function restartBoundaryState(
  state: AntigravityTranscriptState | undefined,
  activeIds?: readonly string[],
): Pick<AntigravityTranscriptState, 'backgroundLaunchSteps' | 'lastServerRestartStep'> {
  const steps = state?.backgroundLaunchSteps;
  const retained = steps && activeIds ? Object.fromEntries(activeIds
    .filter(id => Object.hasOwn(steps, id)).map(id => [id, steps[id]!])) : steps;
  return {
    ...(retained && Object.keys(retained).length ? { backgroundLaunchSteps: { ...retained } } : {}),
    ...(state?.lastServerRestartStep !== undefined ? { lastServerRestartStep: state.lastServerRestartStep } : {}),
  };
}

function isPreRestartBackgroundRecord(state: AntigravityTranscriptState, obj: any): boolean {
  const step = recordStepIndex(obj);
  return step !== undefined && state.lastServerRestartStep !== undefined && step <= state.lastServerRestartStep
    && (obj.type === 'GENERIC' || obj.type === 'SYSTEM_MESSAGE'
      || (obj.type === 'PLANNER_RESPONSE' && obj.tool_calls?.length > 0));
}

function backgroundLaunchIds(record: any): string[] {
  if (isBackgroundTaskRunningRecord(record)) {
    const id = backgroundTaskId(record);
    return id ? [id] : [];
  }
  return record?.type === 'GENERIC' && record.status === 'DONE' && typeof record.content === 'string'
    ? createdSubagentIds(record.content) : [];
}

/** A delayed launch can supply the stopped identity for a later stepless callback. */
function releasePreRestartLaunches(
  state: AntigravityTranscriptState,
  record: any,
  activeAcrossTurns?: (id: string) => boolean,
): AntigravityTranscriptState {
  const stopped = backgroundLaunchIds(record).filter(id => !activeAcrossTurns?.(id)
    && !state.pendingTaskIds?.includes(id) && !state.pendingSubagentIds?.includes(id)
    && !state.activeDaemonTaskIds?.includes(id) && !state.foldedCommandRuns?.some(run => run.taskId === id));
  return stopped.length ? { ...state, ...releasedOrphanState(state, stopped) } : state;
}

interface ScheduledTaskScan {
  /** Restored anchors used to recognize wakes, updated as records are folded. */
  known: Set<string>;
  /** Anchors observed at this position in the transcript. */
  active: Set<string>;
  /** Only an incremental window can have unobserved, older anchors. A stored
   *  anchor may also belong to a launch later in that same recovery window. */
  restoredStops?: Map<string, { event: CodexBridgeEvent; step?: number; recreated?: boolean }>;
}

/** The creating planner can predate a recovery window. An indexed native
 *  schedule launch and its stored anchor together prove the schedule exists.
 *  Observing that launch does not assign it a new reply anchor. */
function observeRestoredScheduleLaunch(
  record: any, state: AntigravityTranscriptState, schedules: ScheduledTaskScan | undefined,
): ClassifiedDaemonBackground | undefined {
  if (!schedules?.restoredStops) return undefined;
  const step = recordStepIndex(record);
  const id = backgroundTaskId(record);
  if (!id || step === undefined || batchForRunningStep(state.toolCallBatches, step)
    || !BACKGROUND_TASK_PHRASE_RE.test(backgroundTaskHeaderLine(record))) return undefined;
  const kind = classifyTimerTaskKind(record);
  if (kind !== 'cron' && kind !== 'timer') return undefined;
  const stopped = schedules.restoredStops.get(id);
  const laterLaunch = stopped && !stopped.recreated && stopped.step !== undefined && step > stopped.step;
  if (!schedules.known.has(id) && !laterLaunch) return undefined;
  if (laterLaunch) stopped.recreated = true;
  schedules.active.add(id);
  schedules.known.add(id);
  return kind === 'timer'
    ? { kind: 'one-shot-schedule', timerCondition: state.oneShotScheduleTimers?.find(timer => timer.taskId === id)?.timerCondition }
    : { kind: 'schedule' };
}

function withActiveLaunchSteps(
  previous: AntigravityTranscriptState,
  next: AntigravityTranscriptState,
  record: any,
  events: CodexBridgeEvent[],
  eventsBefore: number,
  knownSchedules?: ReadonlySet<string>,
): AntigravityTranscriptState {
  const active = new Set([...(next.pendingSubagentIds ?? []), ...(next.activeDaemonTaskIds ?? [])]);
  const launchSteps = next.backgroundLaunchSteps ?? previous.backgroundLaunchSteps ?? {};
  // An ordinary cursor can prove an anchor's launch step before daemon liveness is rebuilt.
  const steps = new Map(Object.entries(launchSteps).filter(([id]) => active.has(id) || knownSchedules?.has(id)));
  const step = recordStepIndex(record);
  if (active.size && step !== undefined && record?.type === 'GENERIC') {
    for (const id of backgroundLaunchIds(record)) {
      if (active.has(id) && !next.pendingTaskIds?.includes(id)) steps.set(id, step);
    }
  }
  // A late planner can identify an earlier RUNNING as a scheduled timer.
  // Its creation event already carries the launch step for that correlation.
  for (let i = eventsBefore; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.kind === 'scheduled_task_created' && ev.scheduledTaskId && ev.logicalStep !== undefined
      && active.has(ev.scheduledTaskId)) steps.set(ev.scheduledTaskId, ev.logicalStep);
  }
  const { backgroundLaunchSteps: _old, ...rest } = next;
  return steps.size ? { ...rest, backgroundLaunchSteps: Object.fromEntries(steps) } : rest;
}

/** Fold one parsed record into the drain: push confirmed events, hold/cancel
 *  the provisional terminal, track outstanding background tasks. Returns the
 *  updated state. */
function foldRecord(
  path: string,
  lineStart: number,
  obj: any,
  timestampMs: number,
  events: CodexBridgeEvent[],
  state: AntigravityTranscriptState,
  adoptMode: boolean,
  eventGeneration?: number,
  schedules?: ScheduledTaskScan,
  sharedServerMode = false,
  sharedTurnOverlapSinceMs?: number,
): AntigravityTranscriptState {
  if (isPreRestartBackgroundRecord(state, obj)) {
    return releasePreRestartLaunches(state, obj);
  }
  const eventsBefore = events.length;
  let next = foldRecordInner(
    path,
    lineStart,
    obj,
    timestampMs,
    events,
    state,
    adoptMode,
    eventGeneration,
    schedules,
    sharedServerMode,
    sharedTurnOverlapSinceMs,
  );
  if (state.lastServerRestartStep !== undefined && next.lastServerRestartStep === undefined) {
    next = { ...next, lastServerRestartStep: state.lastServerRestartStep };
  }
  if (schedules) {
    for (let i = eventsBefore; i < events.length; i++) {
      const event = events[i]!;
      if (!event.scheduledTaskId) continue;
      if (event.kind === 'scheduled_task_created' || event.kind === 'scheduled_turn_start') {
        schedules.active.add(event.scheduledTaskId);
        schedules.known.add(event.scheduledTaskId);
        const stopped = schedules.restoredStops?.get(event.scheduledTaskId);
        if (stopped && event.kind === 'scheduled_task_created'
          && (event.logicalStep === undefined || stopped.step === undefined || event.logicalStep > stopped.step)) {
          stopped.recreated = true;
        }
      } else if (event.kind === 'scheduled_task_retired') {
        schedules.active.delete(event.scheduledTaskId);
        schedules.known.delete(event.scheduledTaskId);
      }
    }
  }
  if (next !== state && (state.backgroundLaunchSteps || next.pendingSubagentIds?.length || next.activeDaemonTaskIds?.length)) {
    next = withActiveLaunchSteps(state, next, obj, events, eventsBefore, schedules?.known);
  }
  if (!sharedServerMode || next.sharedTurnAttributionBlocked) return next;
  const type = obj?.type;
  if (type === 'USER_INPUT') {
    if (next === state) return next;
    return next.hasOpenTurn ? { ...next, lastSubstantiveActivityMs: timestampMs } : next;
  }
  // A substantive record can fold to the identical state object (e.g. an
  // empty-content PLANNER_RESPONSE is an error precursor that changes no
  // field), yet it is still real model activity at `timestampMs`. Skip the
  // watermark only for records the fold ignores entirely; otherwise an
  // out-of-order old candidate could hide a newer post-cutoff activity.
  const trackedActivity = type === 'PLANNER_RESPONSE'
    || type === 'GENERIC'
    || type === 'ERROR_MESSAGE'
    || type === 'ERROR'
    || type === 'SYSTEM_MESSAGE';
  if (next === state && !trackedActivity) return next;
  if (
    type === 'SYSTEM_MESSAGE'
    && events.length > eventsBefore
    && events[events.length - 1]?.kind === 'scheduled_turn_start'
  ) {
    return { ...next, lastSubstantiveActivityMs: timestampMs };
  }
  if (trackedActivity) {
    const prevMs = state.lastSubstantiveActivityMs;
    const maxMs = prevMs !== undefined ? Math.max(prevMs, timestampMs) : timestampMs;
    return { ...next, lastSubstantiveActivityMs: maxMs };
  }
  return next;
}

function foldRecordInner(
  path: string,
  lineStart: number,
  obj: any,
  timestampMs: number,
  events: CodexBridgeEvent[],
  state: AntigravityTranscriptState,
  adoptMode: boolean,
  eventGeneration?: number,
  schedules?: ScheduledTaskScan,
  sharedServerMode = false,
  sharedTurnOverlapSinceMs?: number,
): AntigravityTranscriptState {
  const knownScheduledTaskIds = schedules?.known;
  const trackNativeTurn = adoptMode || sharedServerMode;
  const historicalCutoff = sharedServerMode ? sharedTurnOverlapSinceMs : undefined;
  const type = obj?.type;
  const step = recordStepIndex(obj);
  const location = antigravityRecordLocation(path, lineStart, eventGeneration);
  if ((state.releasedOrphanTaskIds?.length || state.foldedCommandRuns?.length) && isBackgroundTaskRunningRecord(obj)) {
    const taskId = backgroundTaskId(obj);
    if (taskId) state = removeFoldedRun(state, taskId);
    if (taskId && state.releasedOrphanTaskIds?.includes(taskId)) {
      // A fresh launch gives a reused command ID authority again.
      state = {
        ...state, releasedOrphanTaskIds: state.releasedOrphanTaskIds.filter(id => id !== taskId),
        ...(state.ignoredDaemonTaskIds?.includes(taskId)
          ? { ignoredDaemonTaskIds: state.ignoredDaemonTaskIds.filter(id => id !== taskId) } : {}),
      };
    }
  }
  const eventTurn = state.sourceTurnId ? { sourceTurnId: state.sourceTurnId } : {};
  const turn = {
    ...eventTurn,
    ...(state.currentUserInputStep !== undefined ? { currentUserInputStep: state.currentUserInputStep } : {}),
    ...(state.hasOpenTurn ? { hasOpenTurn: true } : {}),
    ...(state.lastSubstantiveActivityMs !== undefined
      ? { lastSubstantiveActivityMs: state.lastSubstantiveActivityMs }
      : {}),
    // Turn-scoped released-task provenance must survive every non-USER_INPUT
    // fold return (planner/generic/system), not only pendingState projections.
    ...(state.releasedOrphanTaskIds?.length
      ? { releasedOrphanTaskIds: [...state.releasedOrphanTaskIds] }
      : {}),
  };
  if (type === 'USER_INPUT') {
    // Only agy's own explicit submits start bridge turns. Any other source is
    // ignored entirely (and neither confirms nor cancels a candidate).
    if (obj.source !== undefined && obj.source !== 'USER_EXPLICIT') return state;
    // A new explicit input ends the previous loop. Pending work disproves
    // completion, so discard its waiting narration and close the old owner.
    const uuid = location.uuid;
    const pending = hasAntigravityPendingTasks(state);
    // Shared mode tracks overlaps honestly across both historical replay and
    // live ingest (never treating an un-flushed provisional candidate as proof
    // of settlement on a pre-cutoff or live overlap). During `split-live`
    // replay (`historicalCutoff !== undefined`), a post-cutoff explicit input
    // may clear a prior pre-cutoff state/block ONLY if the entire pre-cutoff
    // episode had already settled cleanly strictly before `historicalCutoff`
    // with zero pending work and zero post-cutoff blocked activity.
    const postCutoffUserInput = historicalCutoff !== undefined && timestampMs >= historicalCutoff;
    const convergedPreCutoffBlocked = postCutoffUserInput
      && state.sharedTurnAttributionBlocked === true
      && !pending
      && state.sharedBlockedSettledAtMs !== undefined
      && state.sharedBlockedSettledAtMs < historicalCutoff
      && (state.sharedBlockedLastActivityMs === undefined
        || state.sharedBlockedLastActivityMs < historicalCutoff);
    const convergedPreCutoffClean = postCutoffUserInput
      && !state.sharedTurnAttributionBlocked
      && Boolean(state.provisionalFinal)
      && state.provisionalFinal!.timestampMs < historicalCutoff
      && (state.lastSubstantiveActivityMs === undefined
        || state.lastSubstantiveActivityMs < historicalCutoff)
      && !pending
      && !state.endedWithError;
    const resetConvergedPreCutoff = convergedPreCutoffBlocked || convergedPreCutoffClean;
    const unresolvedPredecessor = !resetConvergedPreCutoff && !!(
      state.sourceTurnId || state.hasOpenTurn || pending || state.endedWithError
    );
    const blockSharedTurn = sharedServerMode
      && !resetConvergedPreCutoff
      && (state.sharedTurnAttributionBlocked === true || unresolvedPredecessor);
    let antigravityFoldedFrom: string | undefined;
    if (state.provisionalFinal && !pending && !blockSharedTurn) {
      events.push(state.provisionalFinal);
    } else if (state.sourceTurnId || pending || state.endedWithError || (sharedServerMode && state.hasOpenTurn)) {
      // 新输入可能早于 quiet tick：先保留旧正文的展示事件，再结束旧 owner。
      // 该事件不是终态，不能把仍在等待的构建/子任务当作成功完成。
      if (state.provisionalFinal && pending && !state.endedWithError && !blockSharedTurn) {
        events.push({
          ...state.provisionalFinal, kind: 'cot', text: '',
          assistantMessage: state.provisionalFinal.text, antigravityBackgroundProgress: true,
        });
      }
      // Managed states have no native id; the queue's current collecting owner
      // receives this abort. Adopt states route by their exact sourceTurnId.
      // When the prior turn ended on an unrecovered error, keep the abort
      // untyped (`structured_turn_aborted`) so the real failure stays distinct
      // from a clean folded/superseded follow-up (and is never silently
      // HOL-dropped even after ERROR cleared command waits).
      const cleanSupersession = !blockSharedTurn && !state.endedWithError;
      if (cleanSupersession) antigravityFoldedFrom = `${uuid}:abort`;
      events.push({
        ...location,
        uuid: `${uuid}:abort`,
        timestampMs,
        kind: 'turn_aborted',
        text: '',
        ...(cleanSupersession ? { antigravityFoldedTo: uuid } : {}),
        ...(blockSharedTurn
          ? { terminalErrorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE,
              terminalErrorSummary: 'Antigravity shared-turn attribution is ambiguous; check the native conversation before retrying.' }
          : state.endedWithError ? {} : { terminalErrorCode: ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE }),
        ...eventTurn,
      });
    }
    const raw = typeof obj.content === 'string' ? obj.content : '';
    const text = unwrapAntigravityUserInput(raw);
    // Turn-scoped waits reset at an explicit input, but daemon identity must
    // survive so a late notification from an older turn cannot settle a new
    // anonymous ordinary wait. Released-orphan IDs likewise survive the new
    // input so a stale notification for a forcibly-released task is still
    // isolated and cannot clear the next turn's newer anonymous task.
    const carriedDaemonIds = ignoredDaemonTaskState(state);
    const carriedReleasedIds = (() => {
      const ids = boundedReleasedOrphanIds(state.releasedOrphanTaskIds);
      return ids?.length ? { releasedOrphanTaskIds: ids } : {};
    })();
    if (text) {
      const nextEventTurn = trackNativeTurn ? { sourceTurnId: uuid } : {};
      const nextState = {
        ...nextEventTurn,
        ...(step !== undefined ? { currentUserInputStep: step } : {}),
        hasOpenTurn: true,
      };
      events.push({ ...location, uuid, timestampMs, kind: 'user', text,
        ...(antigravityFoldedFrom ? { antigravityFoldedFrom } : {}), ...nextEventTurn,
        ...(step !== undefined ? { logicalStep: step } : {}),
        ...(trackNativeTurn ? { inputTextAliases: [] } : {}),
      });
      if (blockSharedTurn) {
        // Close BOTH sides as ambiguous. In particular, do not leave the new
        // input collecting: its next planner final could be the predecessor's
        // late answer, and even exact input matching cannot disprove that.
        events.push({
          ...location,
          uuid: `${uuid}:shared-overlap-abort`,
          timestampMs,
          kind: 'turn_aborted',
          text: '',
          terminalStatus: 'ambiguous',
          terminalErrorCode: ANTIGRAVITY_SHARED_TURN_OVERLAP_ERROR_CODE,
          terminalErrorSummary: 'Antigravity shared-turn attribution is ambiguous; check the native conversation before retrying.',
          ...nextEventTurn,
        });
        const priorActivityMs = state.sharedBlockedLastActivityMs !== undefined && state.lastSubstantiveActivityMs !== undefined
          ? Math.max(state.sharedBlockedLastActivityMs, state.lastSubstantiveActivityMs)
          : (state.sharedBlockedLastActivityMs ?? state.lastSubstantiveActivityMs);
        const nextBlockedLastActivityMs = priorActivityMs !== undefined
          ? Math.max(priorActivityMs, timestampMs)
          : timestampMs;
        return {
          sharedTurnAttributionBlocked: true,
          sharedBlockedSourceTurnId: uuid,
          sharedBlockedLastActivityMs: nextBlockedLastActivityMs,
          ...pendingState(state),
          ...daemonHintState(state),
          ...carriedReleasedIds,
        };
      }
      return { ...nextState, ...carriedDaemonIds, ...carriedReleasedIds, ...foldOutstandingCommands(state) };
    }
    // Empty/non-text explicit input (cancel marker, scheduled turn start, etc.)
    // still resets ordinary turn state; carry bounded released provenance too so
    // a stale callback from the prior turn cannot settle the new wait. When
    // already blocked (or triggering a shared overlap), preserve pending
    // task/subagent state so idle unlock cannot fire prematurely.
    const remainBlocked = !resetConvergedPreCutoff
      && (state.sharedTurnAttributionBlocked === true || blockSharedTurn);
    const priorEmptyActivityMs = state.sharedBlockedLastActivityMs !== undefined && state.lastSubstantiveActivityMs !== undefined
      ? Math.max(state.sharedBlockedLastActivityMs, state.lastSubstantiveActivityMs)
      : (state.sharedBlockedLastActivityMs ?? state.lastSubstantiveActivityMs);
    const nextEmptyBlockedLastActivityMs = priorEmptyActivityMs !== undefined
      ? Math.max(priorEmptyActivityMs, timestampMs)
      : timestampMs;
    return {
      ...(remainBlocked
        ? { ...pendingState(state), ...daemonHintState(state) }
        : { ...carriedDaemonIds, ...foldOutstandingCommands(state) }),
      ...carriedReleasedIds,
      ...(remainBlocked ? { sharedTurnAttributionBlocked: true } : {}),
      ...(remainBlocked
        ? { sharedBlockedSourceTurnId: state.sharedBlockedSourceTurnId ?? uuid }
        : {}),
      ...(remainBlocked ? { sharedBlockedLastActivityMs: nextEmptyBlockedLastActivityMs } : {}),
    };
  }

  const message = type === 'SYSTEM_MESSAGE'
    ? parseAntigravitySystemMessage(typeof obj.content === 'string' ? obj.content : '') : undefined;

  if (sharedServerMode && state.sharedTurnAttributionBlocked) {
    // A failed planner response or standalone ERROR_MESSAGE/ERROR from one
    // overlapped turn does not prove any other overlapped turn's pending
    // background tasks, task runs, or subagents have finished. Preserve all
    // pending tracking while clearing any settled timestamp.
    if (
      type === 'ERROR_MESSAGE'
      || type === 'ERROR'
      || (type === 'PLANNER_RESPONSE' && (obj.status === 'ERROR' || obj.status === 'FAILED'))
    ) {
      const { sharedBlockedSettledAtMs: _clearedSettled, ...rest } = state;
      return {
        ...rest,
        sharedBlockedLastActivityMs: state.sharedBlockedLastActivityMs !== undefined
          ? Math.max(state.sharedBlockedLastActivityMs, timestampMs)
          : timestampMs,
      };
    }
    // Fail-stop publication while continuing to track background-task and
    // subagent launches/completions so authoritative idle unlock refuses to
    // clear the block while overlapped background work is still running.
    const discardedEvents: CodexBridgeEvent[] = [];
    const hadAnonymousWait = state.hasPendingTask === true && !state.pendingTaskIds?.length;
    const innerState: AntigravityTranscriptState = {
      ...state,
      sharedTurnAttributionBlocked: undefined,
      sharedBlockedSourceTurnId: undefined,
      sharedBlockedSettledAtMs: undefined,
      sharedBlockedLastActivityMs: undefined,
      provisionalFinal: undefined,
    };
    const tracked = foldRecord(
      path,
      lineStart,
      obj,
      timestampMs,
      discardedEvents,
      innerState,
      adoptMode,
      eventGeneration,
      schedules,
      false,
      undefined,
    );
    // A server restart retires schedules for every owner, even while reply
    // attribution is blocked. These retirements carry no user-facing answer.
    if (message?.serverRestart) events.push(...discardedEvents.filter(ev => ev.kind === 'scheduled_task_retired'));
    // An unrelated turn's foreground tool call during an overlap must not
    // heuristically clear an anonymous legacy command wait; require an explicit
    // completion SYSTEM_MESSAGE or explicit background kill.
    const preserveAnonymousWait = hadAnonymousWait
      && obj?.type === 'PLANNER_RESPONSE'
      && !isExplicitBackgroundKillRecord(state, obj);
    const nextPendingState: AntigravityTranscriptState = {
      ...pendingState(tracked),
      ...(preserveAnonymousWait ? { hasPendingTask: true } : {}),
    };
    const isNoOpRecord = (type !== 'PLANNER_RESPONSE' && type !== 'GENERIC' && type !== 'SYSTEM_MESSAGE')
      || (type === 'SYSTEM_MESSAGE' && tracked === innerState);
    if (isNoOpRecord) {
      return state;
    }
    const nextLastActivityMs = state.sharedBlockedLastActivityMs !== undefined
      ? Math.max(state.sharedBlockedLastActivityMs, timestampMs)
      : timestampMs;
    const isCleanTextOnlyPlanner = type === 'PLANNER_RESPONSE'
      && (!Array.isArray(obj.tool_calls) || obj.tool_calls.length === 0)
      && (obj.status === undefined || obj.status === 'DONE')
      && typeof obj.content === 'string'
      && obj.content.trim().length > 0
      && timestampMs >= nextLastActivityMs
      && !hasAntigravityPendingTasks(nextPendingState);
    return {
      ...nextPendingState,
      ...restartBoundaryState(tracked),
      ...daemonHintState(tracked),
      ...releasedOrphanState(tracked),
      sharedTurnAttributionBlocked: true,
      ...(state.sharedBlockedSourceTurnId ? { sharedBlockedSourceTurnId: state.sharedBlockedSourceTurnId } : {}),
      ...(isCleanTextOnlyPlanner ? { sharedBlockedSettledAtMs: timestampMs } : {}),
      sharedBlockedLastActivityMs: nextLastActivityMs,
    };
  }

  if (type === 'PLANNER_RESPONSE') {
    // Physical append order is not logical ownership. Once a newer explicit
    // input has opened a turn, an older planner record is wholly foreign to it:
    // do not emit its text OR let its tool/error state clear the new turn's
    // candidate, background waits, or error latch.
    const beforeCurrentInput = step !== undefined && state.currentUserInputStep !== undefined
      && step < state.currentUserInputStep;
    if (beforeCurrentInput) return state;
    if (obj.status === 'ERROR' || obj.status === 'FAILED') {
      return latchErrorState(state, step, turn);
    }
    if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
      const progressText = typeof obj.content === 'string' ? obj.content.trim() : '';
      if (progressText && (obj.status === undefined || obj.status === 'DONE')
        && (!trackNativeTurn || state.sourceTurnId)
        && !plannerContentBlockedByError(state, step)) {
        events.push({
          ...location, timestampMs, kind: 'cot', text: '', ...eventTurn,
          assistantMessage: hasTruncatedContent(obj)
            ? `${progressText}\n\n${ANTIGRAVITY_TRUNCATED_REPLY_NOTICE}` : progressText,
          antigravityProgress: true,
        });
      }
      // Provenance decides whether the wait is over:
      //  - EVERY call is a task launch/poll tool → the background-wait
      //    mechanism is still operating; this neither confirms nor cancels.
      //    Keep BOTH a held candidate and the pending flag intact (the RUNNING
      //    record and these calls are observed out of step order).
      //  - ANY call is an ordinary FOREGROUND tool (run_command/read/edit/…)
      //    → drop the candidate and clear the legacy command wait, retaining
      //    all outstanding subagent ids. This lets a turn with a command task
      //    that wrapped up on its own (NO completion SYSTEM_MESSAGE, e.g.
      //    session 098f4ab3's 491-char release summary) still emit its real
      //    final instead of latching forever.
      const retiredScheduledTaskIds: string[] = [];
      state = abandonBackgroundWaits(state, obj.tool_calls, step, knownScheduledTaskIds, retiredScheduledTaskIds);
      for (const retiredId of retiredScheduledTaskIds) {
        events.push({
          ...location,
          uuid: `${location.uuid}:scheduled-retired:${retiredId}`,
          timestampMs,
          kind: 'scheduled_task_retired',
          text: '',
          scheduledTaskId: retiredId,
        });
      }
      const daemonHints = daemonHintsFromToolCalls(obj.tool_calls, obj.step_index);
      const timerHints = timerLaunchHintsFromToolCalls(obj.tool_calls, step);
      const batch = typeof obj.step_index === 'number' && Number.isInteger(obj.step_index)
        ? { startStep: obj.step_index + 1, endStep: obj.step_index + obj.tool_calls.length }
        : undefined;
      const runningBelongsToPlannerBatchBeforeReconcile = batch !== undefined
        && hasRunInToolCallBatch(state, batch);
      // Reconcile timer launch hints BEFORE adding `batch` so a late planner
      // can still inspect `pendingWakeupSignals` before `commandState` prunes
      // them once the run's batch is known.
      state = reconcileLateOneShotScheduleLaunches(state, daemonHints, events, location, timestampMs, eventTurn);
      state = reconcileTimerLaunchHints(state, timerHints);
      // Reconcile before every return, including task-poll batches. The journal
      // covers all matching tasks and any heuristic-recovery tombstones, so a
      // late planner can retract several sibling results or re-arm a task whose
      // false evidence was already consumed by earlier foreground work.
      if (batch) state = reconcileToolCallBatch(state, batch);
      const runningBelongsToPlannerBatch = runningBelongsToPlannerBatchBeforeReconcile
        || (batch !== undefined && hasRunInToolCallBatch(state, batch));
      if (obj.tool_calls.every(isTaskPollToolCall)) {
        const {
          pendingDaemonHints: _staleDaemon,
          endedWithError: _staleError,
          errorStep: _staleErrorStep,
          errorLatchMixed: _staleErrorMixed,
          ...rest
        } = state;
        return {
          ...rest,
          ...errorLatchState(state, step),
          ...(daemonHints ? { pendingDaemonHints: daemonHints } : {}),
        };
      }
      const hasOrdinaryForeground = obj.tool_calls.some((call: any) =>
        !isTaskPollToolCall(call) && !isSubagentLaunchToolCall(call));
      // A launching planner is provenance, not subsequent foreground recovery.
      // This applies to active and recoverable runs from the same logical batch.
      const foregroundRecovery = hasOrdinaryForeground && !runningBelongsToPlannerBatch;
      // Ordinary foreground work retains the legacy recovery heuristic. A
      // subagent launch is narrower: it recovers a missing callback only after
      // a command-result DONE, never while the command is still merely RUNNING.
      const launchRecovery = (state.hasPendingTaskResult || !!state.pendingTaskResultIds?.length)
        && obj.tool_calls.some(isSubagentLaunchToolCall);
      const provenResultIds = [...new Set(state.pendingTaskResultIds ?? [])];
      if (foregroundRecovery || launchRecovery) {
        if (state.pendingTaskIds?.length) {
          // Keep a per-task tombstone for heuristic recovery. If a later
          // planner proves this DONE was a sibling slot, reconciliation restores
          // the wait instead of permanently losing the still-running task.
          for (const taskId of provenResultIds) {
            state = removePendingTaskId(state, taskId, true);
          }
        } else if (commandWaitCount(state) <= 1) {
          // Only the anonymous legacy wait retains the old foreground recovery
          // heuristic; a concrete task ID requires its own result evidence.
          state = recoverAnonymousWait(state);
        }
      }
      return {
        ...turn,
        ...commandState(state),
        ...subagentState(state.pendingSubagentIds),
        ...ignoredDaemonTaskState(state),
        ...turnDaemonState(state),
        ...errorLatchState(state, step),
        ...(daemonHints ? { pendingDaemonHints: daemonHints } : {}),
      };
    }
    if (obj.status !== undefined && obj.status !== 'DONE') {
      return {
        ...turn,
        ...pendingState(state),
        ...daemonHintState(state),
        ...errorLatchState(state),
      };
    }
    const text = typeof obj.content === 'string' ? obj.content : '';
    if (!text.trim() || (trackNativeTurn && !state.sourceTurnId)) {
      // Empty content-only step: the "model output must contain either output
      // text or tool calls" ERROR precursor. Never a final; do not disturb a
      // held candidate or the pending flag.
      return state;
    }
    const nextErrorLatch = errorLatchState(state, step);
    const legacySteplessContent = !state.errorLatchMixed
      && state.errorStep === undefined
      && step === undefined;
    // A pure legacy ERROR -> DONE content sequence is the recovery signal that
    // the live quiet flush already accepts. Clear its latch when this NEW
    // candidate is created; mixed/indexed errors retain the strict newer-step
    // requirement, and an error still discards any older candidate outright.
    const acceptedErrorLatch = legacySteplessContent ? {} : nextErrorLatch;
    if (plannerContentBlockedByError(state, step)) {
      // An active error latch blocks content-only candidates unless logical
      // recovery is proven (`step > errorStep`) or both records are pure
      // legacy step-less entries (never mixed with an indexed error). Ignore
      // stale/uncomparable candidates so neither quiet flush nor a later
      // USER_INPUT promotes an errored turn.
      return state;
    }
    // Content-only step: newest candidate wins (a later content-only step
    // replaces an earlier held one). The pending-task flag rides along — the
    // quiet flush checks it and refuses while a task is outstanding.
    const finalText = hasTruncatedContent(obj) ? `${text}\n\n${ANTIGRAVITY_TRUNCATED_REPLY_NOTICE}` : text;
    const model = adoptMode && typeof obj.model === 'string' ? obj.model.trim() : '';
    return {
      ...turn,
      provisionalFinal: {
        ...location, timestampMs, kind: 'assistant_final', text: finalText, ...eventTurn,
        ...(step !== undefined ? { logicalStep: step } : {}),
        ...(model && !model.endsWith('-worker-agy') ? { replyModel: model } : {}),
      },
      ...pendingState(state),
      ...acceptedErrorLatch,
    };
  }

  // A background task that just went RUNNING proves the turn is waiting: latch
  // the flag. A later GENERIC DONE is only the tool result landing — the
  // outstanding-task state must survive it; the completion SYSTEM_MESSAGE is
  // the actual wake-up that clears it.
  if (isBackgroundTaskRunningRecord(obj)) {
    const plannedDaemon = classifyDaemonBackgroundRecord(obj, state.pendingDaemonHints);
    const classifiedDaemon = plannedDaemon ?? observeRestoredScheduleLaunch(obj, state, schedules);
    if (classifiedDaemon) {
      // Standing daemon processes (`IsDaemon: true`, e.g. dev servers or
      // recurring crons meant to outlive the turn) and sleeping one-shot
      // `schedule(DurationSeconds)` timers must not block turn idle or queued
      // user input. Retain their IDs to distinguish their notifications from
      // an anonymous ordinary command completion, account for them in TUI
      // footer guards, and emit a creation event for scheduled tasks so the
      // bridge queue can anchor their future wakeups to the creating turn's
      // topic.
      const daemonTaskId = backgroundTaskId(obj);
      const nextOrphanSteps = recordOrphanGenericStep(state.observedOrphanGenericSteps, state.toolCallBatches, step);
      const isScheduleTask = classifiedDaemon.kind === 'schedule' || classifiedDaemon.kind === 'one-shot-schedule';
      const isOneShotSchedule = classifiedDaemon.kind === 'one-shot-schedule';
      const oneShotCondition = isOneShotSchedule ? classifiedDaemon.timerCondition : undefined;
      const alreadyPreemptedOneShot = isOneShotSchedule
        && !!daemonTaskId
        && step !== undefined
        && !!oneShotCondition
        && state.pendingWakeupSignals?.some(sig =>
          isTimerPreemptedByMessage(daemonTaskId, step, oneShotCondition, sig.sender, sig.step)) === true;
      const alreadySelfFiredOneShot = isOneShotSchedule
        && !!daemonTaskId
        && step !== undefined
        && state.pendingWakeupSignals?.some(sig => sig.sender === daemonTaskId && sig.step > step) === true;
      const alreadySettledOneShot = alreadyPreemptedOneShot || alreadySelfFiredOneShot;
      if (plannedDaemon && isScheduleTask && daemonTaskId && !alreadySettledOneShot) {
        events.push({
          ...location,
          uuid: `${location.uuid}:scheduled-created:${daemonTaskId}`,
          timestampMs,
          kind: 'scheduled_task_created',
          text: '',
          scheduledTaskId: daemonTaskId,
          ...(isOneShotSchedule ? { scheduledOneShot: true as const } : {}),
          ...(step !== undefined ? { logicalStep: step } : {}),
          ...eventTurn,
        });
      }
      const nextOneShotTimers = (() => {
        const existing = (state.oneShotScheduleTimers ?? []).filter(entry => entry.taskId !== daemonTaskId);
        if (isOneShotSchedule && daemonTaskId && !alreadySettledOneShot && oneShotCondition) {
          existing.push({
            taskId: daemonTaskId,
            ...(step !== undefined ? { runningStep: step } : {}),
            timerCondition: cloneTimerCondition(oneShotCondition),
          });
        }
        return existing.length ? existing.map(cloneOneShotScheduleTimer) : undefined;
      })();
      const withDaemonId: AntigravityTranscriptState = {
        ...state,
        ...(daemonTaskId ? {
          ignoredDaemonTaskIds: [...new Set([...(state.ignoredDaemonTaskIds ?? []), daemonTaskId])],
          ...(!alreadySettledOneShot ? {
            activeDaemonTaskIds: [...new Set([...(state.activeDaemonTaskIds ?? []), daemonTaskId])],
            currentTurnDaemonTaskIds: [...new Set([...(state.currentTurnDaemonTaskIds ?? []), daemonTaskId])],
            ...(isScheduleTask
              ? { scheduleDaemonTaskIds: [...new Set([...(state.scheduleDaemonTaskIds ?? []), daemonTaskId])] }
              : {}),
            ...(isOneShotSchedule
              ? { oneShotScheduleTaskIds: [...new Set([...(state.oneShotScheduleTaskIds ?? []), daemonTaskId])] }
              : {}),
          } : {}),
        } : {}),
        ...(nextOneShotTimers ? { oneShotScheduleTimers: nextOneShotTimers } : {}),
        ...(nextOrphanSteps?.length ? { observedOrphanGenericSteps: nextOrphanSteps } : {}),
      };
      return {
        ...turn,
        ...pendingState(withDaemonId),
        ...daemonHintState(state),
        ...errorLatchState(state, step),
      };
    }
    const runningStep = typeof obj.step_index === 'number' && Number.isInteger(obj.step_index)
      ? obj.step_index
      : undefined;
    const nextOrphanSteps = recordOrphanGenericStep(state.observedOrphanGenericSteps, state.toolCallBatches, runningStep);
    const taskId = backgroundTaskId(obj);
    const timerTaskKind = classifyTimerTaskKind(obj);
    const timerMatch = taskId
      ? matchAndConsumeTimerLaunchHint(
        state.pendingTimerHints,
        runningStep,
        timerTaskKind,
        backgroundTaskDescription(obj),
      )
      : {
        condition: undefined,
        remainingHints: pruneTimerHintForStep(state.pendingTimerHints, runningStep),
      };
    const matchedTimerCondition = timerMatch.condition;
    const alreadyPreempted = !!taskId
      && runningStep !== undefined
      && !!matchedTimerCondition
      && state.pendingWakeupSignals?.some(sig =>
        isTimerPreemptedByMessage(taskId, runningStep, matchedTimerCondition, sig.sender, sig.step)) === true;
    const {
      endedWithError: _staleError,
      errorStep: _staleErrorStep,
      errorLatchMixed: _staleErrorMixed,
      ...baseState
    } = state;
    if (alreadyPreempted) {
      return {
        ...replaceCommandState(baseState, commandState({
          ...baseState,
          pendingTimerHints: timerMatch.remainingHints,
          observedOrphanGenericSteps: nextOrphanSteps,
        })),
        ...errorLatchState(state, step),
      };
    }
    const nextTaskIds = taskId
      ? [...new Set([...(state.pendingTaskIds ?? []), taskId])]
      : state.pendingTaskIds;
    // Rebind only this task's adjacency anchor. Other known tasks and the
    // anonymous slot retain their own evidence across interleaved RUNNINGs.
    const nextRuns = (state.taskRuns ?? []).filter(run => taskId
      ? run.taskId !== taskId
      : run.taskId !== undefined);
    const orphanResultStep = runningStep !== undefined
      && state.unmatchedDoneSteps?.includes(runningStep + 1)
      ? runningStep + 1
      : undefined;
    const orphanCandidate: AntigravityTaskRun = {
      ...(taskId ? { taskId } : {}),
      ...(runningStep !== undefined ? { runningStep } : {}),
      ...(orphanResultStep !== undefined ? { resultStep: orphanResultStep } : {}),
    };
    // A physically early DONE is consumed by its exact adjacent RUNNING, but a
    // known sibling slot still never becomes completion evidence.
    const acceptOrphanResult = orphanResultStep !== undefined
      && !isSiblingResult(orphanCandidate, state.toolCallBatches);
    nextRuns.push({
      ...(taskId ? { taskId } : {}),
      ...(runningStep !== undefined ? { runningStep } : {}),
      ...(acceptOrphanResult ? { resultStep: orphanResultStep } : {}),
      ...(timerTaskKind ? { timerTaskKind } : {}),
      ...(matchedTimerCondition ? { timerCondition: matchedTimerCondition } : {}),
    });
    const unmatchedDoneSteps = orphanResultStep === undefined
      ? state.unmatchedDoneSteps
      : state.unmatchedDoneSteps?.filter(step => step !== orphanResultStep);
    return {
      ...replaceCommandState(baseState, commandState({
        ...baseState,
        hasPendingTask: true,
        ...(nextTaskIds?.length ? { pendingTaskIds: nextTaskIds } : {}),
        hasPendingAnonymousTask: taskId ? state.hasPendingAnonymousTask : true,
        taskRuns: nextRuns,
        unmatchedDoneSteps,
        pendingTimerHints: timerMatch.remainingHints,
        observedOrphanGenericSteps: nextOrphanSteps,
      })),
      ...errorLatchState(state, step),
    };
  }
  if (type === 'GENERIC') {
    // Foreground tool output after a content-only step cancels the candidate;
    // a possibly-outstanding background task stays recorded. A DONE result can
    // later support invoke_subagent's callback-less recovery, but a subagent
    // creation result is not evidence about the independent command.
    const content = typeof obj.content === 'string' ? obj.content : '';
    const ids = obj.status === 'DONE' ? createdSubagentIds(content) : [];
    // Real background RUNNING/result pairs are consecutive logical steps even
    // when lower-step planner records physically land between them. Poll DONE
    // or ERROR records have no such relationship, including reversed writes.
    let withCommandResult = state;
    for (const id of ids) withCommandResult = removeFoldedRun(withCommandResult, id, 'subagent');
    const prunedHints = pruneTimerHintForStep(state.pendingTimerHints, step);
    const nextOrphanSteps = recordOrphanGenericStep(state.observedOrphanGenericSteps, state.toolCallBatches, step);
    if (
      (prunedHints?.length ?? 0) !== (state.pendingTimerHints?.length ?? 0)
      || (nextOrphanSteps?.length ?? 0) !== (state.observedOrphanGenericSteps?.length ?? 0)
    ) {
      withCommandResult = replaceCommandState(withCommandResult, commandState({
        ...withCommandResult,
        pendingTimerHints: prunedHints,
        observedOrphanGenericSteps: nextOrphanSteps,
      }));
    }
    const isErrorGeneric = obj.status === 'ERROR' || obj.status === 'FAILED';
    let consumedPendingKill = false;
    if (withCommandResult.pendingDaemonKills?.length) {
      const pendingKills = withCommandResult.pendingDaemonKills;
      // Require strict correlation: exact logical step match, OR (only for a
      // stepless pending kill) explicit exact task ID + kill confirmation in
      // content. Never wildcard-consume an unrelated tool's DONE result.
      let killIdx = step !== undefined
        ? pendingKills.findIndex(entry => entry.stepIndex !== undefined && entry.stepIndex === step)
        : -1;
      if (killIdx < 0) {
        killIdx = pendingKills.findIndex(entry =>
          entry.stepIndex === undefined && steplessManageTaskKillMatches(obj, content, entry.taskId, isErrorGeneric));
      }
      if (killIdx >= 0) {
        consumedPendingKill = true;
        const matchedKill = pendingKills[killIdx]!;
        const remainingKills = pendingKills.filter((_, idx) => idx !== killIdx);
        const { pendingDaemonKills: _prevKills, ...withoutKills } = withCommandResult;
        withCommandResult = {
          ...withoutKills,
          ...(remainingKills.length ? { pendingDaemonKills: remainingKills } : {}),
        };
        if (!isErrorGeneric) {
          const wasSchedule = matchedKill.isSchedule === true
            || withCommandResult.scheduleDaemonTaskIds?.includes(matchedKill.taskId) === true
            || knownScheduledTaskIds?.has(matchedKill.taskId) === true;
          withCommandResult = removeActiveDaemonTaskId(withCommandResult, matchedKill.taskId);
          if (wasSchedule) {
            events.push({
              ...location,
              uuid: `${location.uuid}:scheduled-retired:${matchedKill.taskId}`,
              timestampMs,
              kind: 'scheduled_task_retired',
              text: '',
              scheduledTaskId: matchedKill.taskId,
            });
          }
        }
      }
    }
    if (!consumedPendingKill && obj.status === 'DONE' && ids.length === 0 && Number.isInteger(obj.step_index)) {
      const resultStep = obj.step_index as number;
      const runIndex = withCommandResult.taskRuns?.findIndex(run =>
        run.runningStep !== undefined && resultStep === run.runningStep + 1) ?? -1;
      if (runIndex >= 0) {
        const run = withCommandResult.taskRuns![runIndex]!;
        const candidate = { ...run, resultStep };
        // Without a known launching range this is provisional legacy evidence;
        // reconciliation may retract it later. With a known sibling range it
        // never becomes completion evidence in the first place.
        if (!isSiblingResult(candidate, withCommandResult.toolCallBatches)) {
          const nextRuns = withCommandResult.taskRuns!.map((current, index) =>
            index === runIndex ? candidate : { ...current });
          withCommandResult = replaceCommandState(
            withCommandResult,
            commandState({ ...withCommandResult, taskRuns: nextRuns }),
          );
        }
      } else if (withCommandResult.hasPendingTask
        && withCommandResult.pendingTaskRunningStep !== undefined
        && resultStep === withCommandResult.pendingTaskRunningStep + 1) {
        // Compatibility for a legacy incoming anonymous state with no journal.
        withCommandResult = { ...withCommandResult, hasPendingTaskResult: true };
      } else {
        // The adjacent RUNNING may be the record whose physical write is late.
        // Retain only its logical step; no wait is created until RUNNING lands.
        const unmatchedDoneSteps = [...new Set([...(withCommandResult.unmatchedDoneSteps ?? []), resultStep])];
        withCommandResult = replaceCommandState(
          withCommandResult,
          commandState({ ...withCommandResult, unmatchedDoneSteps }),
        );
      }
    }
    return {
      ...turn,
      ...pendingState(withCommandResult),
      ...subagentState([...new Set([...(state.pendingSubagentIds ?? []), ...ids])]),
      ...(ids.length && state.releasedOrphanTaskIds?.length
        ? { releasedOrphanTaskIds: state.releasedOrphanTaskIds.filter(id => !ids.includes(id)) } : {}),
      ...daemonHintState(state),
      ...(isErrorGeneric ? errorLatchState(state) : errorLatchState(state, step)),
    };
  }

  if (message) {
    const { header, sender, payload, serverRestart } = message;
    // Sender provenance is sufficient for command/timer wakeups: schedule
    // delivers arbitrary user-defined prompts, not a fixed completion phrase.
    // Exclude NotificationTimeoutSeconds progress reminders ("Background
    // command is still running after Xs: ..."), which share the same task
    // sender while the command is still running.
    const taskSender = sender !== undefined && TASK_NOTIFICATION_ID_RE.test(sender);
    const taskRun = taskSender ? state.taskRuns?.find(run => run.taskId === sender) : undefined;
    const taskStillRunning = taskSender && isProvenCommandStillRunningNotice(taskRun, payload, sender, state.foldedCommandRuns);
    const taskCompletion = taskSender && !taskStillRunning;
    // Older builds omit sender and sometimes [Message] itself. Match only a
    // task result at the payload's start, never a quoted result in a reminder
    // or a subagent's report body.
    const legacyMatch = !sender ? payload.match(LEGACY_TASK_RESULT_RE) : null;
    const legacyTaskResult = !!legacyMatch;
    const legacyTaskId = legacyMatch?.[1];
    // Isolate stale notifications for a task the summary-DB reconciliation
    // already released: they must not settle a newer anonymous task that now
    // owns the wait (the run journal was pruned, so normal matching cannot
    // attribute them). Return state unchanged.
    if (isReleasedOrphanTaskId(state, sender) || isReleasedOrphanTaskId(state, legacyTaskId)) {
      return state;
    }
    const terminalTaskId = taskCompletion ? sender : legacyTaskId;
    const beforeCompletion = state;
    if (terminalTaskId) state = removeFoldedRun(state, terminalTaskId);
    const completedFoldedCommand = state !== beforeCompletion;
    if (sender && !taskSender) state = removeFoldedRun(state, sender, 'subagent');
    const wakingSender = extractWakingMessageSender(header, sender, legacyTaskId);
    const completionMatchesKnownRun = !!terminalTaskId
      && state.taskRuns?.some(run => run.taskId === terminalTaskId) === true;
    const trimmedPayload = payload.trim();
    if (serverRestart || (!header && SYSTEM_CANCEL_RE.test(trimmedPayload))) {
      const oneShots = [
        ...(state.oneShotScheduleTaskIds ?? []),
        ...(state.oneShotScheduleTimers?.map(timer => timer.taskId) ?? []),
      ];
      const observed = new Set([...oneShots, ...(state.scheduleDaemonTaskIds ?? []), ...(schedules?.active ?? [])]);
      const reset = serverRestart
        ? stopWorkAtServerRestart(state, step, [...observed, ...(schedules?.restoredStops ? schedules.known : [])])
        : {
          retiredSchedules: new Set(oneShots),
          state: {
            ...(state.ignoredDaemonTaskIds?.length ? { ignoredDaemonTaskIds: [...state.ignoredDaemonTaskIds] } : {}),
            ...releasedOrphanState(state),
          },
        };
      for (const id of reset.retiredSchedules) {
        const event: CodexBridgeEvent = {
          ...location, uuid: `${location.uuid}:scheduled-retired:${id}`, timestampMs,
          kind: 'scheduled_task_retired', text: '', scheduledTaskId: id,
        };
        events.push(event);
        if (serverRestart && !observed.has(id)) schedules?.restoredStops?.set(id, { event, step });
      }
      return {
        ...eventTurn,
        ...(state.currentUserInputStep !== undefined ? { currentUserInputStep: state.currentUserInputStep } : {}),
        ...errorLatchState(state),
        ...reset.state,
      };
    }
    if (!header && !legacyTaskResult) {
      if (SYSTEM_SINGLE_TASK_CANCEL_RE.test(trimmedPayload) && !state.pendingSubagentIds?.length) {
        const folded = state.foldedCommandRuns;
        if (!folded?.length && commandWaitCount(state) === 1) {
          return { ...turn, ...ignoredDaemonTaskState(state), ...errorLatchState(state) };
        }
        if (folded?.length === 1 && !hasAntigravityPendingTasks(state)) {
          return removeFoldedRun(state, folded[0]!.taskId);
        }
      }
      return state;
    }
    const isKnownScheduledDaemon = (id: string | undefined): boolean =>
      !!id
      && (state.scheduleDaemonTaskIds?.includes(id) === true || knownScheduledTaskIds?.has(id) === true);
    const ids = state.pendingSubagentIds?.filter(id => id !== sender);
    const ignoredDaemonCompletion = (taskSender && sender !== undefined
      && (state.ignoredDaemonTaskIds?.includes(sender) === true || isKnownScheduledDaemon(sender)))
      || (legacyTaskResult && legacyTaskId !== undefined
        && (state.ignoredDaemonTaskIds?.includes(legacyTaskId) === true || isKnownScheduledDaemon(legacyTaskId)));
    // While a daemon launch is still awaiting its RUNNING record, an unrelated
    // or early completion cannot prove that an anonymous ordinary task ended.
    // Keep both the wait and launch hints so a later RUNNING can establish the
    // daemon identity instead of being latched or killed as ordinary work.
    if (!ignoredDaemonCompletion
      && (taskCompletion || legacyTaskResult)
      && !completionMatchesKnownRun
      && !state.pendingTaskIds?.length
      && state.hasPendingTask
      && state.pendingDaemonHints) {
      return recordPendingWakeupSignal(state, wakingSender, step);
    }
    if (ignoredDaemonCompletion) {
      // Recurring `schedule(IsDaemon: true)` wakeups carry arbitrary user-defined
      // prompts (never infer terminal exit from free-text cron prompt content).
      // Only a legacy unheaded task result matching this daemon ID, or a
      // non-schedule (`run_command`) daemon's own exact-ID terminal result,
      // removes the daemon from `activeDaemonTaskIds`.
      const daemonId = taskSender && sender !== undefined
        && (state.ignoredDaemonTaskIds?.includes(sender) === true || isKnownScheduledDaemon(sender))
        ? sender
        : legacyTaskId;
      const isScheduleDaemon = isKnownScheduledDaemon(daemonId);
      const isOneShotSchedule = !!daemonId && state.oneShotScheduleTaskIds?.includes(daemonId) === true;
      const payloadResultMatch = LEGACY_TASK_RESULT_RE.exec(payload.trim());
      const provenTerminalExit = !!daemonId && (
        (!taskSender && legacyTaskResult && legacyTaskId === daemonId)
        || (taskSender && !taskStillRunning && !isScheduleDaemon && payloadResultMatch?.[1] === daemonId)
      );
      if (provenTerminalExit && isScheduleDaemon && daemonId) {
        events.push({
          ...location,
          uuid: `${location.uuid}:scheduled-retired:${daemonId}`,
          timestampMs,
          kind: 'scheduled_task_retired',
          text: '',
          scheduledTaskId: daemonId,
        });
      }
      if (!provenTerminalExit && isScheduleDaemon && daemonId
        && wakingSender !== undefined && !taskStillRunning && !hasAntigravityPendingTasks(state)) {
        const midUnfinishedTurn = state.hasOpenTurn === true
          && !state.provisionalFinal
          && !state.endedWithError;
        if (!midUnfinishedTurn) {
          if (state.provisionalFinal) {
            events.push(state.provisionalFinal);
          } else if (state.endedWithError && (state.sourceTurnId || state.hasOpenTurn)) {
            events.push({
              ...location,
              uuid: `${location.uuid}:abort`,
              timestampMs,
              kind: 'turn_aborted',
              text: '',
              ...eventTurn,
            });
          }
          const fireId = step !== undefined ? `${daemonId}@step-${step}` : location.uuid;
          const nextEventTurn = trackNativeTurn ? { sourceTurnId: location.uuid } : {};
          events.push({
            ...location,
            uuid: location.uuid,
            timestampMs,
            kind: 'scheduled_turn_start',
            text: '',
            scheduledTaskId: daemonId,
            scheduledFireId: fireId,
            ...(step !== undefined ? { logicalStep: step } : {}),
            ...nextEventTurn,
          });
          let nextWakeState = isOneShotSchedule
            ? removeActiveDaemonTaskId(state, daemonId)
            : state;
          if (isOneShotSchedule) {
            events.push({
              ...location,
              uuid: `${location.uuid}:scheduled-retired:${daemonId}`,
              timestampMs,
              kind: 'scheduled_task_retired',
              text: '',
              scheduledTaskId: daemonId,
            });
          }
          nextWakeState = retirePreemptedOneShotScheduleTimers(
            nextWakeState, wakingSender, step, events, location, timestampMs,
          );
          // A wake from a restored anchor is current liveness evidence for a
          // standing cron. A one-shot timer retires immediately on its single
          // firing while retaining `ignoredDaemonTaskIds` provenance.
          return {
            ...nextEventTurn,
            ...(step !== undefined ? { currentUserInputStep: step } : {}),
            hasOpenTurn: true,
            ...ignoredDaemonTaskState(nextWakeState),
            ignoredDaemonTaskIds: [...new Set([...(nextWakeState.ignoredDaemonTaskIds ?? []), daemonId])],
            ...(isOneShotSchedule ? {} : {
              activeDaemonTaskIds: [...new Set([...(nextWakeState.activeDaemonTaskIds ?? []), daemonId])],
              scheduleDaemonTaskIds: [...new Set([...(nextWakeState.scheduleDaemonTaskIds ?? []), daemonId])],
            }),
            ...daemonHintState(state),
            // A scheduled turn start opens a new owner; keep released-orphan
            // identities so a stale callback from the prior turn is isolated.
            ...releasedOrphanState(state),
            ...foldedCommandState(state),
          };
        }
      }
      const oneShotFiredWithoutNewTurn = !provenTerminalExit && isOneShotSchedule && !!daemonId && !taskStillRunning;
      if (oneShotFiredWithoutNewTurn && daemonId) {
        events.push({
          ...location,
          uuid: `${location.uuid}:scheduled-retired:${daemonId}`,
          timestampMs,
          kind: 'scheduled_task_retired',
          text: '',
          scheduledTaskId: daemonId,
          scheduledNaturalFire: true,
        });
      }
      let daemonState = (provenTerminalExit || oneShotFiredWithoutNewTurn)
        ? removeActiveDaemonTaskId(state, daemonId)
        : state;
      daemonState = retirePreemptedOneShotScheduleTimers(
        daemonState, wakingSender, step, events, location, timestampMs,
      );
      const preempted = settlePreemptedTimers(daemonState, wakingSender, step);
      if (preempted.settledCount === 0) {
        return recordPendingWakeupSignal(daemonState, wakingSender, step);
      }
      if (state.provisionalFinal && !state.endedWithError) {
        events.push({
          ...state.provisionalFinal, kind: 'cot', text: '',
          assistantMessage: state.provisionalFinal.text, antigravityBackgroundProgress: true,
        });
      }
      const nextDaemonState = recordPendingWakeupSignal(preempted.state, wakingSender, step);
      return {
        ...turn,
        ...commandState(nextDaemonState),
        ...subagentState(daemonState.pendingSubagentIds),
        ...ignoredDaemonTaskState(daemonState),
        ...turnDaemonState(daemonState),
        ...daemonHintState(daemonState),
        ...(adoptMode ? errorLatchState(daemonState, step) : errorLatchState(daemonState)),
      };
    }
    // A waking callback clears `provisionalFinal` so the post-wakeup reply can
    // close the turn cleanly. Preserve a non-errored held answer as a
    // background-progress event first (same uuid as the quiet-tick preview, so
    // AntigravityBackgroundReplyPreview deduplicates when the preview already
    // sent it): when the model already delivered its full conclusion before a
    // stale/parallel background task finished, the post-wakeup step is often a
    // one-line cleanup note and would otherwise swallow the substantive answer.
    if (state.provisionalFinal && !state.endedWithError) {
      events.push({
        ...state.provisionalFinal, kind: 'cot', text: '',
        assistantMessage: state.provisionalFinal.text, antigravityBackgroundProgress: true,
      });
    }
    let nextState = !completedFoldedCommand && (taskCompletion || legacyTaskResult)
      ? removePendingTaskId(state, terminalTaskId)
      : state;
    nextState = settlePreemptedTimers(nextState, wakingSender, step).state;
    nextState = retirePreemptedOneShotScheduleTimers(
      nextState, wakingSender, step, events, location, timestampMs,
    );
    nextState = recordPendingWakeupSignal(nextState, wakingSender, step);
    return {
      ...turn,
      ...commandState(nextState),
      ...subagentState(ids),
      ...ignoredDaemonTaskState(nextState),
      ...turnDaemonState(nextState),
      ...daemonHintState(state),
      // Error-latch recovery across an async task/subagent callback is mode
      // dependent (merge of PR #4054 and PR #4133):
      //  - adopt mode observes the user's own CLI; a waking callback carrying a
      //    strictly newer logical step is forward progress and clears the latch
      //    so a later explicit follow-up is classified as a clean supersession
      //    (PR #4054, antigravity-subagent-adopt latch test);
      //  - managed botmux sessions own the Lark delivery path; async callbacks
      //    are not model recovery from a fatal ERROR, so the latch stays until
      //    the planner itself resumes at a strictly newer step (PR #4133's
      //    post-fold ERROR + late callback fail-closed regression).
      ...(adoptMode ? errorLatchState(state, step) : errorLatchState(state)),
    };
  }
  if (type === 'ERROR_MESSAGE' || type === 'ERROR') {
    return latchErrorState(state, step, turn);
  }

  // CHECKPOINT / TASK_NOTIFICATION / unknown types neither confirm nor cancel;
  // in particular they do NOT clear hasPendingTask.
  return state;
}

/**
 * Increment-read the transcript from `fromOffset`. Mirrors the byte-offset
 * contract of drainCursorTranscript / drainOmpTranscript so the worker reuses
 * the same fs.watch / poll wakeup machinery and the shared CodexBridgeQueue.
 * `path` is whichever log the caller bound (full or compact) and `fromOffset`
 * is a byte offset in THAT file — moving between the two goes through
 * mapAntigravityCompactOffsetToFull.
 *
 * Normal append windows keep their original byte-offset semantics. A shrunk or
 * replaced file is re-anchored only after {@link beginAntigravityDrain} proves
 * unconsumed content or a mapped sibling view. Exact consumed step/type ranges
 * and legacy raw-record occurrence counts suppress history in that window.
 */
/**
 * Stable-reorder `scheduled_task_created` events so each follows the logical
 * turn owner: the greatest USER_INPUT or scheduled_turn_start step below the
 * creation's step. The latter matters when a running cron creates another cron
 * in the same drain as an unrelated explicit turn. Events without a matching
 * owner in this batch are untouched; the queue then applies its positive-owner
 * / anchorless rule.
 */
function reorderScheduledCreationsAfterOwners(events: CodexBridgeEvent[]): void {
  const ownerByStep = new Map<number, CodexBridgeEvent>();
  for (const ev of events) {
    if ((ev.kind === 'user' || ev.kind === 'scheduled_turn_start') && typeof ev.logicalStep === 'number') {
      // Keep the first owner at a given step; steps are unique per record.
      if (!ownerByStep.has(ev.logicalStep)) ownerByStep.set(ev.logicalStep, ev);
    }
  }
  if (ownerByStep.size === 0) return;
  const ownerSteps = [...ownerByStep.keys()].sort((a, b) => a - b);
  // Process from the end so earlier moves do not shift indices of later ones.
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.kind !== 'scheduled_task_created' || typeof ev.logicalStep !== 'number') continue;
    let ownerStep: number | undefined;
    for (let s = ownerSteps.length - 1; s >= 0; s--) {
      if (ownerSteps[s]! < ev.logicalStep) { ownerStep = ownerSteps[s]!; break; }
    }
    if (ownerStep === undefined) continue;
    const owner = ownerByStep.get(ownerStep)!;
    const ownerIndex = events.indexOf(owner);
    if (ownerIndex === -1) continue;
    if (i === ownerIndex + 1) continue; // already immediately after its owner
    events.splice(i, 1);
    const newOwnerIndex = events.indexOf(owner);
    events.splice(newOwnerIndex + 1, 0, ev);
  }
}

/** Streaming, read-only daemon reconciliation for a pre-frontier migration.
 *  Uses the same fold/tombstone rules as live drains but bounded 64 KiB reads,
 *  so a large historical transcript never becomes one giant JS string. The
 *  caller partitions emitted events against its pre-scan baseline. */
export function reconcileAntigravityDaemonHistory(
  path: string,
  knownScheduledTaskIds?: ReadonlySet<string>,
  opts: { endOffset?: number; captureCursor?: boolean } = {},
): { events: CodexBridgeEvent[]; state: AntigravityTranscriptState; baselineCursor?: AntigravityTranscriptState } {
  const before = statSync(path);
  const fileIdentity = `${before.dev}:${before.ino}`;
  const baseline = opts.captureCursor ? opts.endOffset : undefined;
  const initialTail = baseline === undefined ? undefined : captureAntigravityTail(path, baseline, fileIdentity);
  let cursor: AntigravityTranscriptState | undefined = initialTail ? { transcriptCursorComplete: true } : undefined;
  const events: CodexBridgeEvent[] = [];
  const schedules: ScheduledTaskScan = { known: new Set(knownScheduledTaskIds), active: new Set() };
  let state: AntigravityTranscriptState = {};
  let scanError: unknown;
  const scanned = scanJsonlFromOffset(path, 0, {
    endOffset: opts.endOffset,
    onLine: (line, lineStart) => {
      if (!line) return;
      let obj: any;
      try { obj = JSON.parse(line); } catch { return; }
      if (cursor) cursor = withConsumedRecord(cursor, line, obj);
      state = foldRecord(
        path, lineStart, obj, recordTimestampMs(obj), events, state,
        false, undefined, schedules,
      );
    },
    onError: error => { scanError = error; },
  });
  if (scanError) throw scanError;
  if (!scanned) throw new Error('antigravity_daemon_reconcile_read_failed');
  const after = statSync(path);
  // Ordinary appends are handled by the caller's baseline partition. Replacing
  // the inode mid-scan has no single coherent history, so fail this attempt.
  if (before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error('antigravity_daemon_reconcile_identity_changed');
  }
  if (baseline !== undefined) {
    const tail = captureAntigravityTail(path, baseline, fileIdentity);
    if (!cursor || !tail || tail.sha256 !== initialTail?.sha256
      || scanned.newOffset + Buffer.byteLength(scanned.pendingTail) !== baseline) {
      throw new Error('antigravity_daemon_reconcile_frontier_changed');
    }
    cursor = { ...cursor, transcriptPath: path, transcriptFileIdentity: fileIdentity, transcriptTail: tail,
      ...(scanned.pendingTail ? { transcriptCursorComplete: false } : {}) };
  }
  reorderScheduledCreationsAfterOwners(events);
  return { events, state, ...(cursor ? { baselineCursor: cursor } : {}) };
}

export function drainAntigravityTranscript(
  path: string,
  fromOffset: number,
  incomingState: AntigravityTranscriptState = {},
  options: AntigravityDrainOptions = {},
): AntigravityDrainResult {
  const canFlush = (state: AntigravityTranscriptState, offset: number) =>
    options.flushTrailingFinal && state.provisionalFinal && !hasAntigravityPendingTasks(state)
    && (options.expectedTrailingFinal === undefined
      || (offset === options.expectedTrailingFinal.offset
        && state.provisionalFinal.uuid === options.expectedTrailingFinal.uuid));
  const preamble = beginAntigravityDrain(path, fromOffset, incomingState);
  if (preamble.kind === 'hold') {
    return {
      events: [], readKind: 'skip', newOffset: fromOffset, pendingTail: '', state: preamble.state,
    };
  }
  const { step } = preamble;
  if (step.kind === 'idle') {
    // Nothing new on disk, but the caller may be releasing a held candidate.
    // Refuse while a background task is still outstanding: its completion
    // result notification has not arrived, so a quiet
    // screen cannot prove the turn is done.
    if (preamble.state.provisionalFinal && canFlush(preamble.state, fromOffset)) {
      const events = [preamble.state.provisionalFinal];
      return {
        events, readKind: 'idle', newOffset: fromOffset, pendingTail: '',
        state: clearAntigravityTranscriptTurnState(preamble.state, { knownScheduledTaskIds: options.knownScheduledTaskIds }),
      };
    }
    return { events: [], readKind: 'idle', newOffset: fromOffset, pendingTail: '', state: preamble.state };
  }
  if (step.kind === 'skip') {
    return { events: [], readKind: 'skip', newOffset: fromOffset, pendingTail: '', state: preamble.state };
  }

  const { size, completeText } = step.window;
  let pendingTail = step.window.pendingTail;
  let newOffset = step.window.newOffset;

  const events: CodexBridgeEvent[] = [];
  let state = preamble.state;
  const replayed = createAntigravityReplayFilter(incomingState);
  const schedules: ScheduledTaskScan = {
    known: new Set(options.knownScheduledTaskIds),
    active: new Set(),
    ...((fromOffset > 0 || preamble.reanchored) && options.knownScheduledTaskIds?.size
      ? { restoredStops: new Map() } : {}),
  };
  const fold = (obj: any, lineStart: number, rawLine: string) => {
    if (preamble.reanchored && replayed(rawLine, obj)) return;
    const wasPending = hasAntigravityPendingTasks(state);
    const previousSettlement = state.backgroundWorkSettledUuid;
    const explicitlyAbandoned = isExplicitBackgroundKillRecord(state, obj);
    const cursor = transcriptCursorState(state);
    const prevEventsLen = events.length;
    const folded = foldRecord(
      path, lineStart, obj, recordTimestampMs(obj), events, state,
      options.adoptMode === true, preamble.eventGeneration, schedules,
      options.sharedServerMode === true, options.sharedTurnOverlapSinceMs,
    );
    const next = { ...folded, ...cursor };
    const explicitUser = obj?.type === 'USER_INPUT' && (obj.source === undefined || obj.source === 'USER_EXPLICIT');
    const startedScheduledTurn = events.slice(prevEventsLen).some(event => event.kind === 'scheduled_turn_start');
    const settled = !explicitUser && !startedScheduledTurn && (obj?.type === 'SYSTEM_MESSAGE' || explicitlyAbandoned)
      && wasPending && !hasAntigravityPendingTasks(next);
    const settlement = (explicitUser || startedScheduledTurn) ? undefined : settled
      ? antigravityRecordLocation(path, lineStart, preamble.eventGeneration).uuid
      : previousSettlement;
    state = withConsumedRecord(
      settlement ? { ...next, backgroundWorkSettledUuid: settlement } : next,
      rawLine,
      obj,
    );
  };
  for (const { line, lineStart } of iterateJsonlLines(completeText, preamble.start)) {
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    fold(obj, lineStart, line);
  }

  // The final object may sit at EOF without a trailing \n until the next turn.
  // Fold it only once it parses completely; otherwise keep it pending.
  if (pendingTail.length > 0) {
    try {
      const obj = JSON.parse(pendingTail);
      fold(obj, newOffset, pendingTail);
      newOffset = size;
      pendingTail = '';
    } catch {
      // Still being written.
    }
  }

  // Antigravity may append a planner record (which launches the cron) before
  // its USER_INPUT record is physically flushed. Stable-reorder each creation
  // to immediately follow its owning explicit/scheduled turn start (the greatest
  // owner step below the creation step) so the queue anchors it to the correct
  // turn. A creation with no matching owner in this batch is left in place; the
  // it only to a positive owner or records it anchorless.
  reorderScheduledCreationsAfterOwners(events);

  // Release the candidate only when the flush is requested AND no background
  // command or subagent is outstanding. The candidate rides another tick
  // until the corresponding result / next user turn clears the wait.
  if (state.provisionalFinal && !pendingTail && canFlush(state, newOffset)) {
    events.push(state.provisionalFinal);
    // The turn is now delivered and no wait remains. Turn-scoped journals must
    // not leak into the next turn; daemon identity deliberately survives.
    state = clearAntigravityTranscriptTurnState(state, { knownScheduledTaskIds: schedules.known });
  }
  const transcriptTail = captureAntigravityTail(path, newOffset, state.transcriptFileIdentity ?? '');
  state = transcriptTail
    ? { ...state, transcriptTail }
    : { ...state, transcriptCursorComplete: false };
  // Retire old callbacks during the fold, but publish retirement of an
  // unobserved anchor only once this window has resolved its actual launch.
  const superseded = new Set(Array.from(schedules.restoredStops?.values() ?? [])
    .filter(stop => stop.recreated).map(stop => stop.event));
  return {
    events: superseded.size ? events.filter(event => !superseded.has(event)) : events,
    readKind: 'read', newOffset, pendingTail, state,
    ...(preamble.reanchored ? { reanchored: true } : {}),
  };
}

export interface AntigravityRestartScanResult {
  events: CodexBridgeEvent[];
  /** True when the bounded pre-restart tail holds pending background work,
   *  an unrecovered error, a torn trailing record, or unclosed non-final
   *  activity (used when `fromOffset > 0` truncated the opening `USER_INPUT`). */
  hasUnclosedTailActivity: boolean;
  /** The exact pre-restart candidate this scan actually flushed, plus the
   *  complete-line offset at which it was verified. A cold-recovery ingest may
   *  flush only this identity; a post-restart candidate must await its own
   *  viewport-confirmed quiet tick. */
  flushedTrailingFinal?: { uuid: string; offset: number };
  state: AntigravityTranscriptState;
}

/**
 * Read-only restart-interruption scan for an Antigravity transcript tail.
 *
 * Unlike live incremental draining (which holds a trailing content-only
 * `PLANNER_RESPONSE` in `state.provisionalFinal` until a quiet viewport tick),
 * cold-resume scanning runs after the previous CLI process has already exited
 * (e.g. after a clean `manual_suspend`). Folding only records strictly before
 * `beforeMs` and flushing a clean trailing `provisionalFinal` (no pending
 * background tasks/subagents, no unrecovered error, no torn trailing record)
 * lets `antigravityRestartTurnOpen` see the real completion boundary without
 * masking genuine mid-turn crashes, pending waits, or errors.
 */
const RESTART_CROSS_TURN_TASK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function drainAntigravityTranscriptForRestartScan(
  path: string,
  fromOffset: number,
  beforeMs: number,
  cursorState: AntigravityTranscriptState = {},
): AntigravityRestartScanResult {
  const preamble = beginAntigravityDrain(path, fromOffset, cursorState, { allowLegacyBackfill: false });
  if (preamble.kind === 'hold') {
    return {
      events: [], hasUnclosedTailActivity: false,
      state: transcriptCursorState(preamble.state),
    };
  }
  const { step } = preamble;
  if (step.kind !== 'read') {
    return {
      events: [], hasUnclosedTailActivity: false,
      state: transcriptCursorState(preamble.state),
    };
  }

  const { size, completeText } = step.window;
  let pendingTail = step.window.pendingTail;
  let newOffset = step.window.newOffset;

  const events: CodexBridgeEvent[] = [];
  // A pinned mark (including its re-anchored prefix) can identify earlier
  // launches and stops. A full-history scan reconstructs these at its cutoff.
  const atMark = fromOffset > 0 && (preamble.reanchored || cursorState.transcriptTail?.endOffset === fromOffset);
  let state: AntigravityTranscriptState = {
    ...transcriptCursorState(preamble.state),
    ...(atMark ? { ...restartBoundaryState(preamble.state), ...foldedCommandState(preamble.state) } : {}),
  };
  const replayed = createAntigravityReplayFilter(cursorState);
  let sawPostRestartRecord = false;
  let sawUnclosedActivitySinceLastClose = false;
  // Concrete non-daemon background tasks and subagents launched before a folded
  // USER_INPUT still belong to the live CLI process until they complete, are
  // explicitly killed, or are cancelled. Track them across folded turns so a
  // crash/suspend right after a folded follow-up reply does not hide an open
  // background task launched by the host turn.
  interface CrossTurnTaskEntry {
    atMs: number;
    runningStep?: number;
    timerCondition?: AntigravityTimerCondition;
    timerTaskKind?: AntigravityTimerTaskKind;
  }
  const openCrossTurnTasks = new Map<string, CrossTurnTaskEntry>();
  const openCrossTurnSubagents = new Map<string, { atMs: number; step?: number }>();
  let crossTurnTimerHints: AntigravityTimerLaunchHint[] = [];
  let crossTurnWakeupSignals: AntigravityWakeupSignal[] = [];
  const observedGenericSteps = new Set<number>();

  const consumeRecord = (lineStart: number, obj: any): void => {
    const explicitTs = typeof obj?.created_at === 'string' ? Date.parse(obj.created_at) : Number.NaN;
    const hasExplicitTs = Number.isFinite(explicitTs);
    if (hasExplicitTs && !(explicitTs < beforeMs)) {
      sawPostRestartRecord = true;
      return;
    }
    if (!hasExplicitTs && sawPostRestartRecord) {
      return;
    }
    const foldTs = hasExplicitTs ? explicitTs : Math.min(beforeMs - 1, Date.now());
    const prevState = state;
    const prevEventsLen = events.length;
    let serverRestart = false;
    const type = obj?.type;
    const recordStep = recordStepIndex(obj);

    if (isPreRestartBackgroundRecord(state, obj)) {
      state = releasePreRestartLaunches(state, obj, id => openCrossTurnTasks.has(id) || openCrossTurnSubagents.has(id));
      return;
    }
    if (type === 'GENERIC' && recordStep !== undefined) {
      observedGenericSteps.add(recordStep);
    }

    if (type === 'USER_INPUT' && (obj.source === undefined || obj.source === 'USER_EXPLICIT')) {
      // One-shot timers survive USER_INPUT in agy until their condition fires or
      // they expire, so openCrossTurnTasks stays intact; only drop stepless hints
      // so they cannot bind to a later turn's stepless RUNNING.
      crossTurnTimerHints = crossTurnTimerHints.filter(hint => hint.stepIndex !== undefined);
    } else if (isBackgroundTaskRunningRecord(obj) && !isDaemonBackgroundRecord(obj, prevState.pendingDaemonHints)) {
      const tid = backgroundTaskId(obj);
      const timerTaskKind = classifyTimerTaskKind(obj);
      const timerMatch = tid
        ? matchAndConsumeTimerLaunchHint(
          crossTurnTimerHints,
          recordStep,
          timerTaskKind,
          backgroundTaskDescription(obj),
        )
        : { condition: undefined, remainingHints: pruneTimerHintForStep(crossTurnTimerHints, recordStep) };
      crossTurnTimerHints = timerMatch.remainingHints ?? [];
      if (tid) {
        const matchedCondition = timerMatch.condition;
        const alreadyPreempted = recordStep !== undefined
          && matchedCondition !== undefined
          && crossTurnWakeupSignals.some(sig =>
            isTimerPreemptedByMessage(tid, recordStep, matchedCondition, sig.sender, sig.step));
        if (alreadyPreempted) {
          openCrossTurnTasks.delete(tid);
        } else {
          openCrossTurnTasks.set(tid, {
            atMs: foldTs,
            ...(recordStep !== undefined ? { runningStep: recordStep } : {}),
            ...(timerTaskKind ? { timerTaskKind } : {}),
            ...(matchedCondition ? { timerCondition: matchedCondition } : {}),
          });
        }
      }
    } else if (type === 'GENERIC' && !isBackgroundTaskRunningRecord(obj)) {
      crossTurnTimerHints = pruneTimerHintForStep(crossTurnTimerHints, recordStep) ?? [];
      if (obj.status === 'DONE') {
        const content = typeof obj.content === 'string' ? obj.content : '';
        for (const sid of createdSubagentIds(content)) {
          openCrossTurnSubagents.set(sid, { atMs: foldTs, step: recordStep ?? state.currentUserInputStep });
        }
      }
    } else if (type === 'PLANNER_RESPONSE' && obj.status !== 'ERROR' && obj.status !== 'FAILED' && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
      for (const call of obj.tool_calls) {
        const name = call?.name ?? call?.function?.name;
        const args = toolCallArguments(call);
        const action = decodeArgumentValue(args?.Action);
        if (name === 'manage_task' && action === 'kill') {
          const tid = decodeArgumentValue(args?.TaskId);
          if (typeof tid === 'string' && tid.trim()) openCrossTurnTasks.delete(tid.trim());
        } else if (name === 'manage_subagents') {
          if (action === 'kill_all') {
            openCrossTurnSubagents.clear();
          } else if (action === 'kill') {
            const cids = decodeArgumentValue(args?.ConversationIds);
            if (Array.isArray(cids)) {
              for (const cid of cids) {
                if (typeof cid === 'string') openCrossTurnSubagents.delete(cid);
              }
            }
          }
        }
      }
      if (recordStep !== undefined) {
        for (const [callIndex, call] of obj.tool_calls.entries()) {
          if (!parseOneShotScheduleTimerCall(call)) continue;
          const expectedStep = recordStep + callIndex + 1;
          for (const [tid, entry] of openCrossTurnTasks.entries()) {
            if (entry.runningStep === expectedStep && entry.timerTaskKind !== 'cron' && entry.timerTaskKind !== 'other') {
              openCrossTurnTasks.delete(tid);
            }
          }
        }
      }
      const timerHints = timerLaunchHintsFromToolCalls(obj.tool_calls, recordStep);
      const retainedStepHints = crossTurnTimerHints.filter(hint => hint.stepIndex !== undefined);
      for (const hint of timerHints) {
        if (hint.stepIndex !== undefined) {
          let matchedExisting = false;
          for (const [tid, entry] of openCrossTurnTasks.entries()) {
            if (entry.runningStep !== hint.stepIndex) continue;
            matchedExisting = true;
            if (!entry.timerCondition && timerHintMatchesRecord(hint, entry.runningStep, entry.timerTaskKind, undefined)) {
              entry.timerCondition = cloneTimerCondition(hint.condition);
              if (crossTurnWakeupSignals.some(sig =>
                isTimerPreemptedByMessage(tid, entry.runningStep, entry.timerCondition!, sig.sender, sig.step))) {
                openCrossTurnTasks.delete(tid);
              }
            }
            break;
          }
          if (!matchedExisting && !observedGenericSteps.has(hint.stepIndex)) {
            const existingIdx = retainedStepHints.findIndex(existing => existing.stepIndex === hint.stepIndex);
            if (existingIdx >= 0) retainedStepHints[existingIdx] = cloneTimerLaunchHint(hint);
            else retainedStepHints.push(cloneTimerLaunchHint(hint));
          }
        } else {
          retainedStepHints.push(cloneTimerLaunchHint(hint));
        }
      }
      crossTurnTimerHints = retainedStepHints;
    } else if (type === 'SYSTEM_MESSAGE') {
      const content = typeof obj.content === 'string' ? obj.content : '';
      const message = parseAntigravitySystemMessage(content);
      const { header, sender, payload } = message;
      serverRestart = message.serverRestart;
      const taskSender = sender !== undefined && TASK_NOTIFICATION_ID_RE.test(sender);
      const taskRun = taskSender && sender !== undefined ? openCrossTurnTasks.get(sender) : undefined;
      const taskCompletion = taskSender && !isProvenCommandStillRunningNotice(taskRun, payload, sender, state.foldedCommandRuns);
      const legacyMatch = !sender ? payload.match(LEGACY_TASK_RESULT_RE) : null;
      const legacyTaskId = legacyMatch?.[1];
      if (isReleasedOrphanTaskId(state, sender) || isReleasedOrphanTaskId(state, legacyTaskId)) return;
      const terminalTaskId = taskCompletion ? sender : legacyTaskId;
      const wakingSender = extractWakingMessageSender(header, sender, legacyTaskId);
      if (serverRestart || (!header && SYSTEM_CANCEL_RE.test(payload.trim()))) {
        const survives = (at: number | undefined) => serverRestart && recordStep !== undefined
          && at !== undefined && at > recordStep;
        const stoppedTasks: string[] = [];
        for (const [id, task] of openCrossTurnTasks) {
          if (!survives(task.runningStep)) {
            stoppedTasks.push(id);
            openCrossTurnTasks.delete(id);
          }
        }
        for (const [id, child] of openCrossTurnSubagents) {
          if (!survives(child.step)) {
            stoppedTasks.push(id);
            openCrossTurnSubagents.delete(id);
          }
        }
        crossTurnTimerHints = crossTurnTimerHints.filter(hint => survives(hint.stepIndex));
        crossTurnWakeupSignals = crossTurnWakeupSignals.filter(signal => survives(signal.step));
        if (serverRestart) {
          state = { ...state, ...releasedOrphanState(state, stoppedTasks) };
          for (const observed of observedGenericSteps) {
            if (!survives(observed)) observedGenericSteps.delete(observed);
          }
        }
      } else if (!header && !legacyMatch) {
        if (SYSTEM_SINGLE_TASK_CANCEL_RE.test(payload.trim())) {
          // The mark may contain a folded command whose RUNNING lies outside this scan.
          const taskIds = new Set([...openCrossTurnTasks.keys(), ...(state.pendingTaskIds ?? []),
            ...(state.foldedCommandRuns ?? []).map(run => run.taskId)]);
          const anonymous = commandWaitCount(state) - (state.pendingTaskIds?.length ?? 0);
          if (openCrossTurnSubagents.size || state.foldedCommandRuns?.some(run => run.kind === 'subagent')
            || taskIds.size + anonymous > 1) return;
          if (!hasAntigravityPendingTasks(state)) openCrossTurnTasks.clear();
        }
      } else {
        if (sender) openCrossTurnSubagents.delete(sender);
        if (terminalTaskId) openCrossTurnTasks.delete(terminalTaskId);
        if (wakingSender) {
          for (const [tid, entry] of [...openCrossTurnTasks.entries()]) {
            if (entry.timerCondition
              && isTimerPreemptedByMessage(tid, entry.runningStep, entry.timerCondition, wakingSender, recordStep)) {
              openCrossTurnTasks.delete(tid);
            }
          }
          if (recordStep !== undefined) {
            crossTurnWakeupSignals = upsertWakeupSignal(crossTurnWakeupSignals, wakingSender, recordStep);
          }
        }
      }
    }

    const cursor = transcriptCursorState(state);
    state = {
      ...foldRecord(path, lineStart, obj, foldTs, events, state, false, preamble.eventGeneration),
      ...cursor,
    };

    // If a non-USER_INPUT step legitimately settled a legacy command task via
    // foreground recovery (not merely reset by a folded USER_INPUT), retire its
    // cross-turn entry as well.
    if (type !== 'USER_INPUT' && prevState.pendingTaskIds?.length) {
      for (const tid of prevState.pendingTaskIds) {
        if (!state.pendingTaskIds?.includes(tid) && !hasUnresolvedRecoveredTask(state)) {
          openCrossTurnTasks.delete(tid);
        }
      }
    }

    if (events.slice(prevEventsLen).some(ev => ev.kind === 'assistant_final' || ev.kind === 'turn_aborted')) {
      sawUnclosedActivitySinceLastClose = false;
    }
    if (
      type === 'PLANNER_RESPONSE'
      || type === 'GENERIC'
      || type === 'ERROR_MESSAGE'
      || type === 'ERROR'
      || (type === 'SYSTEM_MESSAGE' && !serverRestart && state !== prevState)
    ) {
      sawUnclosedActivitySinceLastClose = true;
    }
  };

  for (const { line, lineStart } of iterateJsonlLines(completeText, preamble.start)) {
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    if (preamble.reanchored && replayed(line, obj)) continue;
    consumeRecord(lineStart, obj);
    state = withConsumedRecord(state, line, obj);
  }

  if (pendingTail.length > 0) {
    try {
      const obj = JSON.parse(pendingTail);
      if (!preamble.reanchored || !replayed(pendingTail, obj)) {
        consumeRecord(newOffset, obj);
        state = withConsumedRecord(state, pendingTail, obj);
      }
      newOffset = size;
      pendingTail = '';
    } catch {
      // Torn trailing record.
    }
  }

  const hasOpenCrossTurnWork = [
    ...[...openCrossTurnTasks.values()].map(entry => entry.atMs),
    ...[...openCrossTurnSubagents.values()].map(entry => entry.atMs),
  ].some(atMs => beforeMs - atMs <= RESTART_CROSS_TURN_TASK_MAX_AGE_MS);
  const hasOldProcessPendingTail = pendingTail.length > 0 && !sawPostRestartRecord;
  let flushedTrailingFinal: { uuid: string; offset: number } | undefined;
  if (
    state.provisionalFinal
    && !hasOldProcessPendingTail
    && !hasAntigravityPendingTasks(state)
    && !hasOpenCrossTurnWork
    && !state.endedWithError
  ) {
    flushedTrailingFinal = { uuid: state.provisionalFinal.uuid, offset: newOffset };
    events.push(state.provisionalFinal);
    state = clearAntigravityTranscriptTurnState(state);
    sawUnclosedActivitySinceLastClose = false;
  }

  const hasUnclosedTailActivity = hasAntigravityPendingTasks(state)
    || hasOpenCrossTurnWork
    || state.endedWithError === true
    || hasOldProcessPendingTail
    || sawUnclosedActivitySinceLastClose;

  const transcriptTail = captureAntigravityTail(path, newOffset, state.transcriptFileIdentity ?? '');
  state = transcriptTail
    ? { ...state, transcriptTail }
    : { ...state, transcriptCursorComplete: false };
  return {
    events,
    hasUnclosedTailActivity,
    ...(flushedTrailingFinal ? { flushedTrailingFinal } : {}),
    state,
  };
}

/** Read a completed native side turn by its receipt's conversation ID. Refuse
 * unrelated transcripts, including another side question typed in the TUI. */
export function readAntigravitySideAnswer(conversationId: string, question: string, brainDir?: string): string | undefined {
  const path = resolveAntigravityTranscriptPath(conversationId, { brainDir });
  if (!path) return;
  const { events } = drainAntigravityTranscript(path, 0, {}, { flushTrailingFinal: true });
  const input = events.filter(event => event.kind === 'user');
  if (input.length !== 1 || input[0]!.text.trim() !== question) return;
  return events.reverse().find(event => event.kind === 'assistant_final')?.text.trim() || undefined;
}

const PENDING_SCAN_INITIAL_CHUNK = 64 * 1024;
const PENDING_SCAN_FULL_MAX_CHUNK = 1024 * 1024;
const PENDING_SCAN_COMPACT_MAX_CHUNK = 4 * 1024 * 1024;

function isExplicitUserInput(rec: any): boolean {
  return rec?.type === 'USER_INPUT' && (rec.source === undefined || rec.source === 'USER_EXPLICIT');
}

function isTaskResultRecord(rec: any): boolean {
  if (rec?.type !== 'SYSTEM_MESSAGE' || typeof rec.content !== 'string') return false;
  const content = rec.content;
  const { sender, payload } = parseAntigravitySystemMessage(content);
  if (sender !== undefined && /\/task-[A-Za-z0-9._-]+$/.test(sender)) return true;
  return LEGACY_TASK_RESULT_RE.test(payload);
}

export interface AntigravityTailScan {
  bounded: boolean;
  pending: boolean;
  maxStepIndex?: number;
  currentUserInputStep?: number;
  hasUnparseableTail?: boolean;
  /** Sorted unique integer `step_index` values observed in the retained window. */
  stepIndices?: number[];
  /** Transcript byte size captured at scan time (frontier re-check). */
  size?: number;
  /** Device/inode captured at scan time, to detect same-size file replacement. */
  dev?: number;
  ino?: number;
  /** Every currently-pending background task/subagent is placed at a safe
   *  integer step (or created by a step-indexed record). */
  pendingMarkersStepAligned?: boolean;
  /** Subagent ids created by a STEPLESS record in the retained window. */
  steplessSubagentIds?: string[];
  /** SHA-256 of the validated tail byte range + its offset/length, for a
   *  same-size in-place rewrite check after the DB read. */
  tailHash?: string;
  tailOffset?: number;
  tailLength?: number;
  /** Pending non-daemon task ids folded from the decisive window, used to
   *  match the bridge's captured identity before clearing in-memory state. */
  pendingTaskIds?: string[];
  /** Canonical full pending-marker identity (tasks/subagents/anonymous/recovered). */
  pendingIdentity?: string;
  /** Structured pending markers for subset coverage matching. */
  pendingMarkers?: PendingMarkerComponents;
}

function sortedStepIndices(records: any[]): number[] {
  const set = new Set<number>();
  for (const record of records) {
    const step = recordStepIndex(record);
    if (step !== undefined) set.add(step);
  }
  return [...set].sort((a, b) => a - b);
}

/** Subagent ids introduced by records that carry no integer step_index. Such a
 *  creation cannot be placed inside the verified step frontier. */
function steplessCreatedSubagentIds(records: any[]): string[] {
  const ids = new Set<string>();
  for (const record of records) {
    if (recordStepIndex(record) !== undefined) continue;
    const content = typeof record?.content === 'string' ? record.content : '';
    for (const id of createdSubagentIds(content)) ids.add(id);
  }
  return [...ids];
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A stepless pending background task/subagent cannot be placed inside the
 *  verified step frontier, so the step-boundary DB release must not cover it. */
function pendingMarkersStepAligned(
  state: AntigravityTranscriptState,
  steplessSubagentIds: readonly string[],
): boolean {
  const runs = new Map((state.taskRuns ?? []).map(run => [run.taskId, run]));
  const ids = state.pendingTaskIds ?? [];
  for (const id of ids) {
    const step = runs.get(id)?.runningStep;
    if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0) return false;
  }
  const unidentifiedPending = state.hasPendingAnonymousTask === true
    || (state.hasPendingTask === true && ids.length === 0);
  if (unidentifiedPending) {
    const step = state.pendingTaskRunningStep;
    if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0) return false;
  }
  // A pending subagent whose creation record had no step_index is unalignable.
  const stepless = new Set(steplessSubagentIds);
  for (const id of state.pendingSubagentIds ?? []) {
    if (stepless.has(id)) return false;
  }
  return true;
}

function scanTranscriptTailForPendingTasks(
  transcriptPath: string,
  maxChunkBytes: number,
): AntigravityTailScan {
  if (!existsSync(transcriptPath)) return { bounded: true, pending: false };
  try {
    const fd = openSync(transcriptPath, 'r');
    try {
      const stats = fstatSync(fd);
      if (stats.size === 0) return { bounded: true, pending: false };

      let chunkSize = Math.min(stats.size, PENDING_SCAN_INITIAL_CHUNK);
      let lastParsed: any[] = [];
      let lastHasUnparseableTail = false;
      while (chunkSize <= stats.size) {
        const buf = Buffer.alloc(chunkSize);
        const bytesRead = readSync(fd, buf, 0, chunkSize, stats.size - chunkSize);
        const text = buf.toString('utf-8');
        const rawLines = text.split('\n');
        const candidateLines = stats.size > chunkSize ? rawLines.slice(1) : rawLines;
        const parsed: any[] = [];
        let hasUnparseableTail = false;
        for (const raw of candidateLines) {
          const line = raw.trim();
          if (!line) continue;
          try {
            parsed.push(JSON.parse(line));
            hasUnparseableTail = false;
          } catch {
            hasUnparseableTail = true;
          }
        }
        lastParsed = parsed;
        lastHasUnparseableTail = hasUnparseableTail;

        let turnStart = -1;
        for (let i = parsed.length - 1; i >= 0; i--) {
          if (isExplicitUserInput(parsed[i])) {
            turnStart = i;
            break;
          }
        }
        const needsEarlierProvenance = stats.size > chunkSize && parsed.some(isTaskResultRecord);
        if (turnStart >= 0 && !needsEarlierProvenance) {
          let state: AntigravityTranscriptState = {};
          const events: CodexBridgeEvent[] = [];
          let maxStepIndex: number | undefined;
          // Fold the whole retained window: each USER_INPUT resets turn waits,
          // while daemon IDs are deliberately carried forward. Starting at the
          // latest input would lose older daemon identity needed to reject its
          // late notification in a newer anonymous-task turn.
          for (let i = 0; i < parsed.length; i++) {
            const step = recordStepIndex(parsed[i]);
            if (step !== undefined && (maxStepIndex === undefined || step > maxStepIndex)) {
              maxStepIndex = step;
            }
            state = foldRecord(transcriptPath, i, parsed[i], 0, events, state, false);
          }
          const tailOffset = stats.size - chunkSize;
          const steplessSubagentIds = steplessCreatedSubagentIds(parsed);
          const pending = hasAntigravityPendingTasks(state);
          return {
            bounded: true,
            pending,
            maxStepIndex,
            currentUserInputStep: state.currentUserInputStep,
            hasUnparseableTail,
            stepIndices: sortedStepIndices(parsed),
            size: stats.size,
            dev: stats.dev,
            ino: stats.ino,
            pendingMarkersStepAligned: pendingMarkersStepAligned(state, steplessSubagentIds),
            steplessSubagentIds,
            // Only the orphan-confirmation path needs a content snapshot; the
            // common non-pending scan pays no hashing cost.
            tailHash: pending ? sha256Hex(buf.subarray(0, bytesRead)) : undefined,
            tailOffset,
            tailLength: bytesRead,
            pendingTaskIds: state.pendingTaskIds,
            pendingIdentity: pendingMarkerIdentity(state),
            pendingMarkers: pendingMarkerComponents(state),
          };
        }
        if (chunkSize >= stats.size) return { bounded: false, pending: false };
        if (chunkSize >= maxChunkBytes) break;
        chunkSize = Math.min(stats.size, Math.min(chunkSize * 4, maxChunkBytes));
      }

      let state: AntigravityTranscriptState = {};
      const events: CodexBridgeEvent[] = [];
      let maxStepIndex: number | undefined;
      for (let i = 0; i < lastParsed.length; i++) {
        const step = recordStepIndex(lastParsed[i]);
        if (step !== undefined && (maxStepIndex === undefined || step > maxStepIndex)) {
          maxStepIndex = step;
        }
        state = foldRecord(transcriptPath, i, lastParsed[i], 0, events, state, false);
      }
      return {
        bounded: false,
        pending: hasAntigravityPendingTasks(state),
        maxStepIndex,
        currentUserInputStep: state.currentUserInputStep,
        hasUnparseableTail: lastHasUnparseableTail,
        stepIndices: sortedStepIndices(lastParsed),
        size: stats.size,
        dev: stats.dev,
        ino: stats.ino,
        pendingMarkersStepAligned: pendingMarkersStepAligned(
          state,
          steplessCreatedSubagentIds(lastParsed),
        ),
        pendingTaskIds: state.pendingTaskIds,
        pendingIdentity: pendingMarkerIdentity(state),
        pendingMarkers: pendingMarkerComponents(state),
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    // A read/open failure (e.g. EISDIR on a path that is a directory) is
    // INCONCLUSIVE, not proof of "no pending task". Report unbounded+pending so
    // evaluation fails closed instead of releasing on an unreadable log.
    return { bounded: false, pending: true };
  }
}

/** A physical low-step record can be appended after a higher step (the state
 *  machine explicitly handles out-of-order records). The max-step equality
 *  alone cannot see such a hole, so require every logical step from the
 *  current turn's USER_INPUT through the observed max to be present in the
 *  retained window. Any hole is fail-closed: it may be a completion receipt
 *  still in flight rather than an orphaned RUNNING. */
function currentTurnStepsComplete(scan: AntigravityTailScan): boolean {
  const userStep = scan.currentUserInputStep;
  const maxStep = scan.maxStepIndex;
  // Require SAFE integers: a value such as 2^53 is an integer but makes
  // `step + 1` saturate, which would hang a range walk.
  if (typeof userStep !== 'number' || !Number.isSafeInteger(userStep) || userStep < 0) return false;
  if (typeof maxStep !== 'number' || !Number.isSafeInteger(maxStep) || maxStep < userStep) return false;
  // Count distinct observed steps inside the range instead of walking every
  // integer in it (a corrupt/huge range must never drive a long loop). The
  // range contains exactly `maxStep - userStep + 1` integer slots, so equality
  // with the observed in-range count proves every slot is present.
  const present = new Set(scan.stepIndices ?? []);
  let inRange = 0;
  for (const step of present) {
    if (step >= userStep && step <= maxStep) inRange += 1;
  }
  if (inRange !== maxStep - userStep + 1) return false;
  // A stepless pending task/subagent cannot be placed in this contiguous frontier.
  if (scan.pendingMarkersStepAligned === false) return false;
  return true;
}

/** Strict positive confirmation that a tail-detected orphan RUNNING is safe to
 *  release: no half-written tail line, complete current-turn step coverage with
 *  every pending marker aligned, the sibling summary DB reports fully idle at
 *  the exact boundary AND turn identity, and the transcript frontier (size +
 *  device/inode) is unchanged across the DB read. Exported as a seam so the
 *  frontier re-check can be asserted directly. */
export function confirmAntigravityOrphanScan(
  transcriptPath: string,
  scan: AntigravityTailScan,
): boolean {
  if (!scan.pending) return false;
  if (scan.hasUnparseableTail) return false;
  if (!currentTurnStepsComplete(scan)) return false;
  // Anonymous waits carry no stable task/subagent id, so a late unidentified
  // completion cannot be attributed to the old anonymous orphan vs a newer one.
  // Never auto-release that class: keep the pre-feature fail-closed behavior
  // rather than risk clearing a newer anonymous task. Identified tasks and
  // subagents are still released via their durable released-ID provenance.
  if (scan.pendingMarkers?.anonymous) return false;
  if (!isAntigravityConversationFullyIdleInSummaryDb(transcriptPath, {
    maxStepIndex: scan.maxStepIndex,
    currentUserInputStep: scan.currentUserInputStep,
  })) {
    return false;
  }
  // TOCTOU guard: an append or atomic replacement landing during the
  // synchronous DB read changes the frontier the DB proof was computed against.
  // Compare size AND device/inode so a same-size replacement (rename over the
  // path) is also rejected. Any stat failure (e.g. ELOOP on a self-referential
  // symlink) fails closed instead of escaping into the worker's fatal handler.
  let after: import('node:fs').Stats;
  try {
    after = statSync(transcriptPath);
  } catch {
    return false;
  }
  if (scan.size !== undefined && after.size !== scan.size) return false;
  if (scan.dev !== undefined && (after.dev !== scan.dev || after.ino !== scan.ino)) return false;
  // Content snapshot: a same-size, same-inode in-place rewrite would pass the
  // stat checks. Re-read the exact validated tail range and compare its hash so
  // any byte change in the decision-relevant window invalidates confirmation.
  if (scan.tailHash !== undefined && scan.tailOffset !== undefined && scan.tailLength !== undefined) {
    let hash: string | null = null;
    try {
      const fh = openSync(transcriptPath, 'r');
      try {
        const range = Buffer.alloc(scan.tailLength);
        const n = readSync(fh, range, 0, scan.tailLength, scan.tailOffset);
        hash = sha256Hex(range.subarray(0, n));
      } finally {
        closeSync(fh);
      }
    } catch {
      return false;
    }
    if (hash !== scan.tailHash) return false;
  }
  // Final frontier re-check after the content read closes the stat→hash append
  // race: a new RUNNING appended after the post-DB stat (but outside the fixed
  // hash range) would otherwise leave size/ino/hash all unchanged.
  let finalStat: import('node:fs').Stats;
  try {
    finalStat = statSync(transcriptPath);
  } catch {
    return false;
  }
  if (
    finalStat.size !== after.size
    || finalStat.dev !== after.dev
    || finalStat.ino !== after.ino
  ) {
    return false;
  }
  return true;
}

export interface AntigravityOrphanEvaluation {
  /** false only when no bounded turn scan could be obtained (caller fails closed). */
  decided: boolean;
  /** Whether the orphan wait must still hold authority. */
  pending: boolean;
  /** Positive strict release confirmation (used to clear bridge state). */
  confirmed: boolean;
  /** Decisive disk frontier identity, for matching a captured bridge state. */
  maxStepIndex?: number;
  currentUserInputStep?: number;
  pendingTaskIds?: string[];
  /** Canonical full pending-marker identity. */
  pendingIdentity?: string;
  /** Structured pending markers for bridge subset coverage. */
  pendingMarkers?: PendingMarkerComponents;
}

function decideBoundedScan(transcriptPath: string, scan: AntigravityTailScan): AntigravityOrphanEvaluation {
  const identity = {
    maxStepIndex: scan.maxStepIndex,
    currentUserInputStep: scan.currentUserInputStep,
    pendingTaskIds: scan.pendingTaskIds,
    pendingIdentity: scan.pendingIdentity,
    pendingMarkers: scan.pendingMarkers,
  };
  if (!scan.pending) return { decided: true, pending: false, confirmed: false, ...identity };
  const confirmed = confirmAntigravityOrphanScan(transcriptPath, scan);
  return { decided: true, pending: !confirmed, confirmed, ...identity };
}

function evaluateSingleLogOrphan(transcriptPath: string): AntigravityOrphanEvaluation {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { decided: true, pending: false, confirmed: false };
  }
  const fullLimit = antigravityCompactSiblingPath(transcriptPath)
    ? PENDING_SCAN_FULL_MAX_CHUNK
    : PENDING_SCAN_COMPACT_MAX_CHUNK;
  const primary = scanTranscriptTailForPendingTasks(transcriptPath, fullLimit);
  if (primary.bounded) return decideBoundedScan(transcriptPath, primary);
  // Do NOT fall back to a bounded compact sibling for a positive release here:
  // the compact log can lag the authoritative full log (a newer task may
  // exist only in full), so confirming through stale compact would release new
  // work. Widen the authoritative scan to the whole file instead.
  // A capped window without an explicit USER_INPUT boundary is inconclusive,
  // not proof of either state. Widen once to the whole file so long completed
  // turns can release while a RUNNING beyond the cap still holds authority.
  // Only a file with no explicit turn boundary at all remains fail-closed.
  const exhaustive = scanTranscriptTailForPendingTasks(transcriptPath, Number.MAX_SAFE_INTEGER);
  if (exhaustive.bounded) return decideBoundedScan(transcriptPath, exhaustive);
  return { decided: false, pending: true, confirmed: false };
}

const INCONCLUSIVE_ORPHAN: AntigravityOrphanEvaluation = { decided: false, pending: true, confirmed: false };

/** Compact and full are two views of one conversation written within ms of
 *  each other, so either can transiently lead. A release is only safe when BOTH
 *  views reach the same corroborated frontier; any disagreement (one sees
 *  pending the other lacks, different step/pending identity, or an unreadable
 *  sibling) is inconclusive and keeps the wait for the next tick. */
function reconcileCompactFullConsensus(
  compactEval: AntigravityOrphanEvaluation,
  fullEval: AntigravityOrphanEvaluation,
): AntigravityOrphanEvaluation {
  if (!compactEval.decided || !fullEval.decided) return INCONCLUSIVE_ORPHAN;
  // Tri-state per view: 'released' (pending marker corroborated by DB),
  // 'pending' (a blocking marker exists but was not released), 'clear' (no
  // blocking marker). `pending:false` alone conflates released with clear, so
  // classify via `confirmed` first.
  const statusOf = (e: AntigravityOrphanEvaluation): 'released' | 'pending' | 'clear' =>
    e.confirmed ? 'released' : (e.pending ? 'pending' : 'clear');
  const compactStatus = statusOf(compactEval);
  const fullStatus = statusOf(fullEval);
  if (compactStatus === 'clear' && fullStatus === 'clear') {
    return { decided: true, pending: false, confirmed: false };
  }
  if (
    compactStatus === 'released'
    && fullStatus === 'released'
    && compactEval.maxStepIndex === fullEval.maxStepIndex
    && compactEval.currentUserInputStep === fullEval.currentUserInputStep
    && compactEval.pendingIdentity === fullEval.pendingIdentity
  ) {
    return compactEval;
  }
  // Any mixed status (released/clear, released/pending) or identity mismatch is
  // a write skew and stays held for the next tick.
  return INCONCLUSIVE_ORPHAN;
}

function evaluateAntigravityTranscriptOrphanUnsafe(transcriptPath: string): AntigravityOrphanEvaluation {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { decided: true, pending: false, confirmed: false };
  }
  // Compact and full are two views of one conversation written within ms of
  // each other, so either can transiently lead. When a regular non-empty sibling
  // exists, require cross-view consensus regardless of which path was entered
  // (a direct full call must not release through a stale/behind compact).
  const siblingPath = basename(transcriptPath) === COMPACT_TRANSCRIPT_NAME
    ? antigravityFullSiblingPath(transcriptPath)
    : basename(transcriptPath) === FULL_TRANSCRIPT_NAME
      ? antigravityCompactSiblingPath(transcriptPath)
      : null;
  if (siblingPath && existsSync(siblingPath)) {
    let siblingStat: import('node:fs').Stats;
    try {
      siblingStat = statSync(siblingPath);
    } catch {
      return INCONCLUSIVE_ORPHAN;
    }
    if (!siblingStat.isFile()) return INCONCLUSIVE_ORPHAN;
    if (siblingStat.size > 0) {
      const primaryEval = evaluateSingleLogOrphan(transcriptPath);
      const siblingEval = evaluateSingleLogOrphan(siblingPath);
      const consensus = reconcileCompactFullConsensus(primaryEval, siblingEval);
      if (consensus.confirmed) {
        // Re-verify both frontiers after the evaluations close the cross-view
        // write-skew window: a task appended to one log while the other was
        // being confirmed would otherwise leave the stale release valid.
        const rePrimary = evaluateSingleLogOrphan(transcriptPath);
        const reSibling = evaluateSingleLogOrphan(siblingPath);
        const reConsensus = reconcileCompactFullConsensus(rePrimary, reSibling);
        if (
          !reConsensus.confirmed
          || reConsensus.maxStepIndex !== consensus.maxStepIndex
          || reConsensus.pendingIdentity !== consensus.pendingIdentity
        ) {
          return INCONCLUSIVE_ORPHAN;
        }
        return reConsensus;
      }
      return consensus;
    }
  }
  return evaluateSingleLogOrphan(transcriptPath);
}

/** Fail-closed wrapper: any unexpected verification error (e.g. a filesystem
 *  anomaly such as ELOOP) must keep the wait held, never escape into the worker
 *  ready path and trigger its fatal exit handler. */
function evaluateAntigravityTranscriptOrphan(transcriptPath: string): AntigravityOrphanEvaluation {
  try {
    return evaluateAntigravityTranscriptOrphanUnsafe(transcriptPath);
  } catch {
    return { decided: false, pending: true, confirmed: false };
  }
}

/**
 * Inspect the latest explicit user turn in an Antigravity transcript on disk
 * and report whether any non-daemon background command task or subagent is
 * still pending.
 *
 * Used by the worker's prompt-ready authority guard when the structured
 * transcript bridge is not active (ordinary `replyDelivery: 'send'` mode) or
 * has not yet attached, reusing the exact same `foldRecord` state machine as
 * `drainAntigravityTranscript`.
 */
export function hasAntigravityTranscriptPendingTasks(transcriptPath: string): boolean {
  const evaluation = evaluateAntigravityTranscriptOrphan(transcriptPath);
  return evaluation.decided ? evaluation.pending : true;
}

/** Positive strict confirmation that the on-disk transcript orphan is safe to
 *  release, for the structured-bridge path to clear its in-memory wait. */
export function confirmAntigravityOrphanRelease(transcriptPath: string): boolean {
  return evaluateAntigravityOrphanReleaseEvidence(transcriptPath).confirmed;
}

/** Full evidence of the release evaluation, including the decisive disk
 *  frontier identity, so the bridge can match it against its captured state
 *  before clearing (guards against compact/full reverse skew). */
export function evaluateAntigravityOrphanReleaseEvidence(
  transcriptPath: string,
): AntigravityOrphanEvaluation {
  const evaluation = evaluateAntigravityTranscriptOrphan(transcriptPath);
  return {
    decided: evaluation.decided,
    pending: evaluation.pending,
    confirmed: evaluation.decided && evaluation.confirmed,
    maxStepIndex: evaluation.maxStepIndex,
    currentUserInputStep: evaluation.currentUserInputStep,
    pendingTaskIds: evaluation.pendingTaskIds,
    pendingIdentity: evaluation.pendingIdentity,
    pendingMarkers: evaluation.pendingMarkers,
  };
}

export interface AntigravityCompletedTurnCandidate {
  turnId: string;
  submittedText?: string;
  /** 归一化 submittedText 的 SHA-256 摘要（用于从 PID marker 恢复而不落盘明文）。 */
  submittedTextSha256?: string;
  /** 采样 minByteOffset 时的 transcript 文件路径（用于 compact → full 视图切换时换算偏移）。 */
  sampledTranscriptPath?: string;
  /** 提交该候选回合前采样的 transcript 字节偏移下界；纯文本匹配仅接受 >= 换算后下界的 USER_INPUT，
   *  避免同文重复提示词（如静态定时巡检或零注入下的「继续」）误命中更早的已完成回合。 */
  minByteOffset?: number;
  /** 提交前同会话内排在它之前、且尚未落盘到 minByteOffset 之前的同文/未知正文在途回合数；
   *  纯文本匹配必须跳过前 skipPriorMatches 条命中，才把后续独立 occurrence 归属给本候选。 */
  skipPriorMatches?: number;
}

/** Raw submitted-text identity: CRLF normalization only, exactly matching the
 *  pre-2026-12-14 persisted reconcile hash. This is the ONLY text-only key that
 *  may positively attribute a USER_INPUT without independent turn evidence. */
export function normalizeAntigravitySubmittedText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function hashAntigravitySubmittedText(text: string): string {
  return createHash('sha256').update(normalizeAntigravitySubmittedText(text)).digest('hex');
}

/** agy can omit private-use citation markers (observed with U+E201) from
 *  USER_INPUT even though history retains them. Co stripping is therefore kept
 *  as a SEPARATE weak comparison, never as the submitted text's identity. */
const ANTIGRAVITY_PRIVATE_USE_CHARS_RE = /\p{Co}/gu;

function normalizeAntigravitySubmittedTextWeak(text: string): string {
  return normalizeAntigravitySubmittedText(text).replace(ANTIGRAVITY_PRIVATE_USE_CHARS_RE, '');
}

export function hashAntigravitySubmittedTextWeak(text: string): string {
  return createHash('sha256').update(normalizeAntigravitySubmittedTextWeak(text)).digest('hex');
}

/** 将采样文件坐标系下的字节下界换算到当前读取的 transcriptPath；
 *  compact → full 走 mapAntigravityCompactOffsetToFull，其余无法安全对齐的跨文件切换一律 fail-closed（返回 null）。 */
export function resolveAntigravityCandidateMinByteOffset(
  candidate: Pick<AntigravityCompletedTurnCandidate, 'minByteOffset' | 'sampledTranscriptPath'>,
  transcriptPath: string,
): number | undefined | null {
  if (candidate.minByteOffset === undefined) return undefined;
  const sampled = candidate.sampledTranscriptPath;
  if (!sampled || sampled === transcriptPath) return candidate.minByteOffset;
  if (antigravityFullSiblingPath(sampled) === transcriptPath) {
    const mapped = mapAntigravityCompactOffsetToFull(sampled, candidate.minByteOffset, transcriptPath);
    return mapped === undefined ? null : mapped;
  }
  if (antigravityCompactSiblingPath(sampled) === transcriptPath) {
    if (candidate.minByteOffset === 0) return 0;
    const mapped = mapAntigravityFullOffsetToCompact(sampled, candidate.minByteOffset, transcriptPath);
    return mapped === undefined ? null : mapped;
  }
  return null;
}

export interface AntigravityUserInputMatch {
  /** Line start offset in the scanned file. */
  offset: number;
  /** agy's step_index, shared by the compact and full transcripts of a conversation. */
  stepIndex?: number;
  /** Raw identity of this record, independent of the candidate being scanned. */
  rawSha256: string;
  /** Independent BotMux envelope identity, when present. */
  messageLocationId?: string;
  /** Raw always wins when both identities match the same candidate. */
  kind: 'raw' | 'weak';
}

/** Incremental scan for USER_INPUT records matching a raw identity and,
 *  optionally, its separate Co-stripped weak identity. Raw matches are always
 *  classified first. Only complete lines are consumed. */
export function scanAntigravityUserInputMatches(
  transcriptPath: string,
  textSha256: string,
  fromOffset: number,
  weakTextSha256?: string,
): { matches: AntigravityUserInputMatch[]; nextOffset: number } | null {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  const matches: AntigravityUserInputMatch[] = [];
  let failed = false;
  const cursor = scanJsonlFromOffset(transcriptPath, fromOffset, {
    onError: () => { failed = true; },
    onLine: (line, lineStart) => {
      if (!line.includes('USER_INPUT')) return;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        return;
      }
      if (!isExplicitUserInput(rec)) return;
      const unwrapped = unwrapAntigravityUserInput(typeof rec.content === 'string' ? rec.content : '');
      const rawSha256 = hashAntigravitySubmittedText(unwrapped);
      const raw = rawSha256 === textSha256;
      const weak = weakTextSha256 !== undefined
        && hashAntigravitySubmittedTextWeak(unwrapped) === weakTextSha256;
      if (!raw && !weak) return;
      const messageLocationId = extractBotmuxMessageLocationTurnId(unwrapped);
      matches.push({
        offset: lineStart,
        ...(Number.isInteger(rec.step_index) ? { stepIndex: rec.step_index } : {}),
        rawSha256,
        ...(messageLocationId ? { messageLocationId } : {}),
        kind: raw ? 'raw' : 'weak',
      });
    },
  });
  if (!cursor || failed) return null;
  return { matches, nextOffset: cursor.newOffset };
}

/** transcriptPath 的 [minByteOffset, maxByteOffset) 区间内，正文 SHA-256 命中 textSha256 的 USER_INPUT 行起始偏移（升序）。 */
export function listAntigravityUserInputMatchOffsets(
  transcriptPath: string,
  textSha256: string,
  minByteOffset = 0,
  maxByteOffset?: number,
): number[] {
  if (!transcriptPath || !existsSync(transcriptPath)) return [];
  if (maxByteOffset !== undefined && maxByteOffset <= minByteOffset) return [];
  const offsets: number[] = [];
  scanJsonlFromOffset(transcriptPath, minByteOffset, {
    ...(maxByteOffset !== undefined ? { endOffset: maxByteOffset } : {}),
    onLine: (line, lineStart) => {
      if (!line.trim()) return;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        return;
      }
      if (!isExplicitUserInput(rec)) return;
      const unwrapped = unwrapAntigravityUserInput(typeof rec.content === 'string' ? rec.content : '');
      if (hashAntigravitySubmittedText(unwrapped) === textSha256) offsets.push(lineStart);
    },
  });
  return offsets;
}

/** 统计 transcriptPath 的 [minByteOffset, maxByteOffset) 区间内，正文 SHA-256 命中 textSha256 的 USER_INPUT 次数。 */
export function countAntigravityUserInputMatches(
  transcriptPath: string,
  textSha256: string,
  minByteOffset = 0,
  maxByteOffset?: number,
): number {
  return listAntigravityUserInputMatchOffsets(transcriptPath, textSha256, minByteOffset, maxByteOffset).length;
}

const COMPLETED_TURN_INITIAL_TAIL_BYTES = 256 * 1024;
const COMPLETED_TURN_MAX_TAIL_BYTES = 4 * 1024 * 1024;

/** Match the Botmux dispatch turn in the host envelope. Older prompts use
 * the message ID as the turn ID. Ignore tags in the user's message body. */
export function extractBotmuxMessageLocationTurnId(
  unwrappedUserInput: string,
  allowDistinctDispatchTurnId = true,
): string | undefined {
  const userMsgIdx = unwrappedUserInput.indexOf('<user_message>');
  const header = userMsgIdx >= 0 ? unwrappedUserInput.slice(0, userMsgIdx) : unwrappedUserInput;
  const match = header.match(/(?:^|\n)<message_location\b([^>\n]*\bmessage_id="([^"]+)"[^>\n]*)\/>(?:\n|$)/);
  const attributes = match?.[1];
  if (!attributes) return undefined;
  const dispatchAttributes = attributes.match(/(?:^|\s)dispatch_turn_id(?=\s|=|$)/g);
  if (!dispatchAttributes) return match?.[2];
  if (!allowDistinctDispatchTurnId || dispatchAttributes.length !== 1) return undefined;
  return attributes.match(/(?:^|\s)dispatch_turn_id="([^"\s]+)"(?=\s|$)/)?.[1];
}

// ─── Single Stat-Bounded Paired Transcript Snapshots ─────────────────────────

export interface StatBoundedFileMeta {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
  readonly mtimeNs: bigint;
}

export type PairedSnapshotFailureReason =
  | 'sibling-missing'
  | 'empty-file'
  | 'incomplete-tail'
  | 'unstable-concurrent-write'
  | 'not-regular-file'
  | 'unreadable'
  | 'offset-unmappable';

export interface ParsedTranscriptRecord {
  readonly rec: Record<string, unknown>;
  readonly lineStart: number;
  readonly lineEnd: number;
}

export interface ParsedTranscriptSnapshot {
  readonly path: string;
  readonly meta: StatBoundedFileMeta;
  readonly windowStart: number;
  readonly isWholeFile: boolean;
  readonly records: readonly ParsedTranscriptRecord[];
}

export type PairedTranscriptSnapshotsResult =
  | { readonly ok: true; readonly full: ParsedTranscriptSnapshot; readonly compact: ParsedTranscriptSnapshot }
  | { readonly ok: false; readonly reason: PairedSnapshotFailureReason; readonly pendingSibling: boolean };

export interface ReadVerifiedSnapshotOptions {
  readonly initialTailBytes: number;
  readonly maxTailBytes: number;
  readonly isSufficient?: (
    records: readonly ParsedTranscriptRecord[],
    windowStart: number,
    path: string,
  ) => boolean;
  /** Deterministic test hook fired on the opened fd right before stability check. */
  readonly onAfterReadForTest?: (path: string) => void;
}

export interface ReadPairedSnapshotsOptions extends Omit<ReadVerifiedSnapshotOptions, 'isSufficient'> {
  readonly isSufficient?: (
    records: readonly ParsedTranscriptRecord[],
    windowStart: number,
    path: string,
    compactSibling?: ParsedTranscriptSnapshot,
  ) => boolean;
  /** Deterministic test hook fired between reading compact and full siblings. */
  readonly onAfterFirstSiblingForTest?: () => void;
}

const MAX_SNAPSHOT_ATTEMPTS = 2;
const NO_OUTPUT_INITIAL_TAIL_BYTES = 256 * 1024;
const NO_OUTPUT_MAX_TAIL_BYTES = 4 * 1024 * 1024;
const PAIRED_COMPLETION_PROVENANCE_MAX_BYTES = 64 * 1024 * 1024;
const ALLOWED_NO_OUTPUT_TRAILING_TYPES = new Set(['CHECKPOINT', 'TASK_NOTIFICATION']);

function isPendingFailureReason(reason: PairedSnapshotFailureReason): boolean {
  return reason === 'sibling-missing'
    || reason === 'empty-file'
    || reason === 'incomplete-tail'
    || reason === 'unstable-concurrent-write'
    || reason === 'offset-unmappable';
}

function sameBigIntMeta(meta: StatBoundedFileMeta, st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }): boolean {
  return st.dev === meta.dev
    && st.ino === meta.ino
    && Number(st.size) === meta.size
    && st.mtimeNs === meta.mtimeNs;
}

function readExactBytes(fd: number, length: number, position: number): Buffer | null {
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const n = readSync(fd, buf, filled, length - filled, position + filled);
    if (n <= 0) return null;
    filled += n;
  }
  return buf;
}

function parseStrictJsonlWindow(
  buf: Buffer,
  windowStart: number,
): { ok: true; records: ParsedTranscriptRecord[] } | { ok: false; reason: 'incomplete-tail' } {
  if (buf.length === 0 || buf[buf.length - 1] !== 0x0a) {
    return { ok: false, reason: 'incomplete-tail' };
  }
  let pos = 0;
  if (windowStart > 0) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl < 0) return { ok: false, reason: 'incomplete-tail' };
    pos = firstNl + 1;
  }
  const records: ParsedTranscriptRecord[] = [];
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) return { ok: false, reason: 'incomplete-tail' };
    const lineStart = windowStart + pos;
    const lineEnd = windowStart + nl + 1;
    const text = buf.subarray(pos, nl).toString('utf8').trim();
    pos = nl + 1;
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'incomplete-tail' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'incomplete-tail' };
    }
    records.push({ rec: parsed as Record<string, unknown>, lineStart, lineEnd });
  }
  return { ok: true, records };
}

/**
 * Read a transcript file tail on ONE opened fd with strict pre/post stability
 * checks (`fstatSync` + `statSync` on `(dev, ino, size, mtimeNs)`) and strict
 * line-by-line JSON parsing. Eliminates TOCTOU between tail validation,
 * pending-task scanning, and completion / no-output proofs.
 */
export function readVerifiedTranscriptSnapshot(
  path: string,
  opts: ReadVerifiedSnapshotOptions,
): { readonly ok: true; readonly snapshot: ParsedTranscriptSnapshot }
  | { readonly ok: false; readonly reason: PairedSnapshotFailureReason } {
  let lastReason: PairedSnapshotFailureReason = 'unreadable';
  for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    } catch (err: any) {
      if (err?.code === 'ENOENT') return { ok: false, reason: 'sibling-missing' };
      return { ok: false, reason: 'unreadable' };
    }
    try {
      const stBefore = fstatSync(fd, { bigint: true });
      if (!stBefore.isFile()) return { ok: false, reason: 'not-regular-file' };
      const size = Number(stBefore.size);
      if (!Number.isSafeInteger(size) || size <= 0) return { ok: false, reason: 'empty-file' };
      const meta: StatBoundedFileMeta = {
        dev: stBefore.dev,
        ino: stBefore.ino,
        size,
        mtimeNs: stBefore.mtimeNs,
      };

      let span = Math.min(size, Math.max(1, opts.initialTailBytes));
      let windowStart = size - span;
      let buf = readExactBytes(fd, span, windowStart);
      if (!buf) {
        lastReason = 'unstable-concurrent-write';
        continue;
      }

      let parsed = parseStrictJsonlWindow(buf, windowStart);
      while (
        windowStart > 0
        && span < opts.maxTailBytes
        && (!parsed.ok || (opts.isSufficient && !opts.isSufficient(parsed.records, windowStart, path)))
      ) {
        const nextSpan = Math.min(size, Math.min(span * 4, opts.maxTailBytes));
        if (nextSpan <= span) break;
        const nextWindowStart = size - nextSpan;
        const delta = readExactBytes(fd, windowStart - nextWindowStart, nextWindowStart);
        if (!delta) {
          buf = null;
          break;
        }
        buf = Buffer.concat([delta, buf]);
        span = nextSpan;
        windowStart = nextWindowStart;
        parsed = parseStrictJsonlWindow(buf, windowStart);
      }

      if (!buf) {
        lastReason = 'unstable-concurrent-write';
        continue;
      }

      opts.onAfterReadForTest?.(path);

      // Re-verify fd and path stability BEFORE returning any verdict.
      let stAfter: ReturnType<typeof fstatSync> | undefined;
      let stPath: ReturnType<typeof statSync> | undefined;
      try {
        stAfter = fstatSync(fd, { bigint: true });
        stPath = statSync(path, { bigint: true });
      } catch {
        lastReason = 'unstable-concurrent-write';
        continue;
      }
      if (!sameBigIntMeta(meta, stAfter as any) || !sameBigIntMeta(meta, stPath as any)) {
        lastReason = 'unstable-concurrent-write';
        continue;
      }

      if (!parsed.ok) {
        return { ok: false, reason: parsed.reason };
      }

      return {
        ok: true,
        snapshot: {
          path,
          meta,
          windowStart,
          isWholeFile: windowStart === 0,
          records: parsed.records,
        },
      };
    } catch {
      return { ok: false, reason: 'unreadable' };
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  return { ok: false, reason: lastReason };
}

/**
 * Read BOTH `transcript.jsonl` (compact) and `transcript_full.jsonl` (full) as
 * a single stability-verified paired snapshot. For native transcript paths, a
 * missing sibling unconditionally fails closed (never infers legacy single-log
 * capability). For non-native custom test file paths, reads that single file
 * through the same stat-bounded snapshot verifier.
 */
export function readPairedAntigravitySnapshots(
  transcriptPath: string,
  opts: ReadPairedSnapshotsOptions,
): PairedTranscriptSnapshotsResult {
  if (!transcriptPath) {
    return { ok: false, reason: 'sibling-missing', pendingSibling: true };
  }
  const base = basename(transcriptPath);
  const isNativePair = base === COMPACT_TRANSCRIPT_NAME || base === FULL_TRANSCRIPT_NAME;
  if (!isNativePair) {
    const single = readVerifiedTranscriptSnapshot(transcriptPath, {
      ...opts,
      isSufficient: opts.isSufficient
        ? (records, windowStart, path) => opts.isSufficient!(records, windowStart, path, undefined)
        : undefined,
    });
    if (!single.ok) {
      return { ok: false, reason: single.reason, pendingSibling: isPendingFailureReason(single.reason) };
    }
    return { ok: true, full: single.snapshot, compact: single.snapshot };
  }

  const compactPath = base === COMPACT_TRANSCRIPT_NAME
    ? transcriptPath
    : antigravityCompactSiblingPath(transcriptPath)!;
  const fullPath = base === FULL_TRANSCRIPT_NAME
    ? transcriptPath
    : antigravityFullSiblingPath(transcriptPath)!;

  let lastReason: PairedSnapshotFailureReason = 'unstable-concurrent-write';
  for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
    const compactRes = readVerifiedTranscriptSnapshot(compactPath, {
      ...opts,
      isSufficient: opts.isSufficient
        ? (records, windowStart, path) => opts.isSufficient!(records, windowStart, path, undefined)
        : undefined,
    });
    if (!compactRes.ok) {
      if (compactRes.reason === 'unstable-concurrent-write') {
        lastReason = compactRes.reason;
        continue;
      }
      return {
        ok: false,
        reason: compactRes.reason,
        pendingSibling: isPendingFailureReason(compactRes.reason),
      };
    }

    opts.onAfterFirstSiblingForTest?.();

    const fullRes = readVerifiedTranscriptSnapshot(fullPath, {
      ...opts,
      isSufficient: opts.isSufficient
        ? (records, windowStart, path) => opts.isSufficient!(records, windowStart, path, compactRes.snapshot)
        : undefined,
    });
    if (!fullRes.ok) {
      if (fullRes.reason === 'unstable-concurrent-write') {
        lastReason = fullRes.reason;
        continue;
      }
      return {
        ok: false,
        reason: fullRes.reason,
        pendingSibling: isPendingFailureReason(fullRes.reason),
      };
    }

    // Cross-sibling stability fence: neither sibling may have changed, rotated,
    // or disappeared while the other sibling was being read.
    try {
      const compactStat = statSync(compactPath, { bigint: true });
      const fullStat = statSync(fullPath, { bigint: true });
      if (!sameBigIntMeta(compactRes.snapshot.meta, compactStat)
        || !sameBigIntMeta(fullRes.snapshot.meta, fullStat)) {
        lastReason = 'unstable-concurrent-write';
        continue;
      }
    } catch {
      lastReason = 'unstable-concurrent-write';
      continue;
    }

    return { ok: true, full: fullRes.snapshot, compact: compactRes.snapshot };
  }

  return { ok: false, reason: lastReason, pendingSibling: isPendingFailureReason(lastReason) };
}

function findLastUserInputIndex(records: readonly ParsedTranscriptRecord[]): number {
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]!.rec.type === 'USER_INPUT') return i;
  }
  return -1;
}

function pairMatchesLastUserInput(
  full: ParsedTranscriptSnapshot,
  compact: ParsedTranscriptSnapshot,
  writtenInput: string,
): { fullIdx: number; compactIdx: number } | null {
  const expected = writtenInput.replace(/\r\n?/g, '\n');
  const fullIdx = findLastUserInputIndex(full.records);
  const compactIdx = findLastUserInputIndex(compact.records);
  if (fullIdx < 0 || compactIdx < 0) return null;

  const fullRec = full.records[fullIdx]!.rec;
  const compactRec = compact.records[compactIdx]!.rec;
  if (!isExplicitUserInput(fullRec) || !isExplicitUserInput(compactRec)) return null;
  if (hasTruncatedContent(fullRec) || typeof fullRec.content !== 'string') return null;

  const fullUnwrapped = unwrapAntigravityUserInput(fullRec.content).replace(/\r\n?/g, '\n');
  if (fullUnwrapped !== expected) return null;

  if (Number.isInteger(fullRec.step_index) && Number.isInteger(compactRec.step_index)
    && fullRec.step_index !== compactRec.step_index) {
    return null;
  }

  if (hasTruncatedContent(compactRec)) {
    // Long prompts may be truncated in compact `transcript.jsonl`; require exact
    // step_index and source alignment with the untruncated full USER_INPUT.
    if (!Number.isInteger(fullRec.step_index)
      || !Number.isInteger(compactRec.step_index)
      || fullRec.step_index !== compactRec.step_index
      || fullRec.source !== compactRec.source) {
      return null;
    }
  } else {
    if (typeof compactRec.content !== 'string') return null;
    const compactUnwrapped = unwrapAntigravityUserInput(compactRec.content).replace(/\r\n?/g, '\n');
    if (compactUnwrapped !== expected) return null;
  }

  return { fullIdx, compactIdx };
}

type TranscriptProofTestHooks = Pick<
  ReadPairedSnapshotsOptions,
  'onAfterReadForTest' | 'onAfterFirstSiblingForTest'
>;

interface PairedCurrentUserInputProof {
  readonly full: ParsedTranscriptSnapshot;
  readonly compact: ParsedTranscriptSnapshot;
  readonly matched: { fullIdx: number; compactIdx: number };
}

/** Shared fail-closed prefix for no-output and answered proofs. The last
 * USER_INPUT must belong to THIS write, not an older identical-text turn. */
function readPairedCurrentUserInput(
  transcriptPath: string,
  writtenInput: string,
  boundary: AntigravityTranscriptWriteBoundary | undefined,
  testHooks?: TranscriptProofTestHooks,
  requireUnique = false,
): PairedCurrentUserInputProof | undefined {
  if (!transcriptPath || !writtenInput || !boundary
    || !Number.isSafeInteger(boundary.minByteOffset) || boundary.minByteOffset < 0) {
    return undefined;
  }
  const skipPriorMatches = boundary.skipPriorMatches ?? 0;
  if (!Number.isSafeInteger(skipPriorMatches) || skipPriorMatches < 0) return undefined;

  const base = basename(transcriptPath);
  const isNativePair = base === COMPACT_TRANSCRIPT_NAME || base === FULL_TRANSCRIPT_NAME;
  const needsCrossSiblingWholeFile = isNativePair
    && boundary.minByteOffset > 0
    && boundary.sampledTranscriptPath !== undefined;

  const pair = readPairedAntigravitySnapshots(transcriptPath, {
    initialTailBytes: NO_OUTPUT_INITIAL_TAIL_BYTES,
    maxTailBytes: needsCrossSiblingWholeFile ? PAIRED_COMPLETION_PROVENANCE_MAX_BYTES : NO_OUTPUT_MAX_TAIL_BYTES,
    isSufficient: (records, windowStart, snapPath) => {
      if (needsCrossSiblingWholeFile && windowStart > 0) return false;
      if (boundary.minByteOffset > 0
        && (!boundary.sampledTranscriptPath || boundary.sampledTranscriptPath === snapPath)
        && windowStart > 0
        && windowStart >= boundary.minByteOffset) {
        return false;
      }
      if ((requireUnique || skipPriorMatches > 0) && windowStart > 0) return false;
      return findLastUserInputIndex(records) >= 0
        && !(windowStart > 0 && records.some(r => isTaskResultRecord(r.rec)));
    },
    ...testHooks,
  });
  if (!pair.ok) return undefined;

  const matched = pairMatchesLastUserInput(pair.full, pair.compact, writtenInput);
  if (!matched) return undefined;
  const fullMinOffset = mapMinByteOffsetInSnapshots(boundary, pair.full, pair.compact);
  const compactMinOffset = mapMinByteOffsetInSnapshots(boundary, pair.compact, pair.full);
  if (fullMinOffset === null || fullMinOffset === undefined
    || compactMinOffset === null || compactMinOffset === undefined) {
    return undefined;
  }
  if (pair.full.records[matched.fullIdx]!.lineStart < fullMinOffset
    || pair.compact.records[matched.compactIdx]!.lineStart < compactMinOffset) {
    return undefined;
  }
  if (requireUnique || skipPriorMatches > 0) {
    if ((pair.full.windowStart > 0 && pair.full.windowStart >= fullMinOffset)
      || (pair.compact.windowStart > 0 && pair.compact.windowStart >= compactMinOffset)) {
      return undefined;
    }
    const expected = writtenInput.replace(/\r\n?/g, '\n');
    const fullByStep = buildFullUserInputStepIndex(pair.full);
    const fullMatches = countMatchingUserInputsFromOffset(pair.full, expected, fullMinOffset, false, undefined);
    const compactMatches = countMatchingUserInputsFromOffset(pair.compact, expected, compactMinOffset, true, fullByStep);
    if (fullMatches <= skipPriorMatches || compactMatches <= skipPriorMatches) return undefined;
    if (requireUnique && (fullMatches !== skipPriorMatches + 1 || compactMatches !== fullMatches)) return undefined;
  }
  return { full: pair.full, compact: pair.compact, matched };
}

export interface AntigravityNoOutputTurnOptions extends TranscriptProofTestHooks {
  readonly writeBoundary?: AntigravityTranscriptWriteBoundary;
}

/**
 * Paired no-progress proof for safe Antigravity quota auto-replay.
 *
 * Requires the current turn's pre-write boundary and returns true ONLY when the
 * LAST `USER_INPUT` in both siblings matches `writtenInput` at/after that mapped
 * boundary and has zero subsequent records other than CHECKPOINT/TASK_NOTIFICATION.
 */
export function antigravityTurnFailedWithoutOutput(
  transcriptPath: string,
  writtenInput: string,
  opts?: AntigravityNoOutputTurnOptions,
): boolean {
  const proof = readPairedCurrentUserInput(
    transcriptPath,
    writtenInput,
    opts?.writeBoundary,
    opts,
  );
  if (!proof) return false;

  for (let i = proof.matched.fullIdx + 1; i < proof.full.records.length; i++) {
    const type = proof.full.records[i]!.rec.type;
    if (typeof type !== 'string' || !ALLOWED_NO_OUTPUT_TRAILING_TYPES.has(type)) return false;
  }
  for (let i = proof.matched.compactIdx + 1; i < proof.compact.records.length; i++) {
    const type = proof.compact.records[i]!.rec.type;
    if (typeof type !== 'string' || !ALLOWED_NO_OUTPUT_TRAILING_TYPES.has(type)) return false;
  }
  return true;
}

function hasPendingTasksInSnapshot(snap: ParsedTranscriptSnapshot): boolean {
  let turnStart = -1;
  for (let i = snap.records.length - 1; i >= 0; i--) {
    if (isExplicitUserInput(snap.records[i]!.rec)) {
      turnStart = i;
      break;
    }
  }
  const needsEarlierProvenance = !snap.isWholeFile && snap.records.some(r => isTaskResultRecord(r.rec));
  if (turnStart < 0 || needsEarlierProvenance) {
    // Fail closed when the snapshot cannot prove the full turn boundary.
    return true;
  }
  let state: AntigravityTranscriptState = {};
  const events: CodexBridgeEvent[] = [];
  for (let i = 0; i < snap.records.length; i++) {
    state = foldRecord(snap.path, i, snap.records[i]!.rec, 0, events, state, false);
  }
  return hasAntigravityPendingTasks(state);
}

export interface AntigravityAnsweredTurnOptions extends TranscriptProofTestHooks {
  /** Mandatory pre-write transcript boundary so repeated prompts cannot match
   *  an earlier already-answered turn before the new turn's USER_INPUT flushes. */
  readonly writeBoundary?: AntigravityTranscriptWriteBoundary;
  /** Optional native-log refusal timestamp (ms); when set, requires the final
   *  DONE PLANNER_RESPONSE `created_at` to be at or after this refusal time. */
  readonly minAnsweredAtMs?: number;
}

function parseAnswerRecordTimeMs(rec: Record<string, unknown>): { ms: number; wholeSecond: boolean } | undefined {
  if (typeof rec.created_at !== 'string' || !rec.created_at.trim()) return undefined;
  const ms = Date.parse(rec.created_at);
  if (!Number.isFinite(ms)) return undefined;
  const wholeSecond = !/\.\d{1,9}/.test(rec.created_at);
  return { ms, wholeSecond };
}

function resolveMatchedUserInputRawContent(
  rec: Record<string, unknown>,
  isCompact: boolean,
  fullUserInputsByStep: ReadonlyMap<number, Record<string, unknown> | null> | undefined,
): string | undefined {
  if (hasTruncatedContent(rec)) {
    if (!isCompact || !Number.isInteger(rec.step_index) || typeof rec.content !== 'string') return undefined;
    const siblingRec = fullUserInputsByStep?.get(rec.step_index as number);
    if (
      !siblingRec
      || hasTruncatedContent(siblingRec)
      || siblingRec.source !== rec.source
      || typeof siblingRec.content !== 'string'
    ) {
      return undefined;
    }
    return siblingRec.content;
  }
  return typeof rec.content === 'string' ? rec.content : undefined;
}

function buildFullUserInputStepIndex(
  full: ParsedTranscriptSnapshot,
): Map<number, Record<string, unknown> | null> {
  const byStep = new Map<number, Record<string, unknown> | null>();
  for (const { rec } of full.records) {
    if (!isExplicitUserInput(rec) || !Number.isInteger(rec.step_index)) continue;
    const step = rec.step_index as number;
    // Fail closed on duplicate step_index in full sibling.
    byStep.set(step, byStep.has(step) ? null : rec);
  }
  return byStep;
}

function countMatchingUserInputsFromOffset(
  snap: ParsedTranscriptSnapshot,
  expected: string,
  minOffset: number,
  isCompact: boolean,
  fullUserInputsByStep: ReadonlyMap<number, Record<string, unknown> | null> | undefined,
): number {
  let count = 0;
  for (const { rec, lineStart } of snap.records) {
    if (lineStart < minOffset || !isExplicitUserInput(rec)) continue;
    const rawContent = resolveMatchedUserInputRawContent(rec, isCompact, fullUserInputsByStep);
    if (rawContent === undefined) continue;
    const unwrapped = unwrapAntigravityUserInput(rawContent).replace(/\r\n?/g, '\n');
    if (unwrapped === expected) count += 1;
  }
  return count;
}

/** Only recover an agreed, tool-free final from the native pair after this write. */
export function recoverAntigravityFinal(
  path: string, input: string, boundary: AntigravityTranscriptWriteBoundary,
): string | undefined {
  if (![COMPACT_TRANSCRIPT_NAME, FULL_TRANSCRIPT_NAME].includes(basename(path))) return;
  const pair = readPairedCurrentUserInput(path, input, boundary, undefined, true);
  if (!pair || hasPendingTasksInSnapshot(pair.full) || hasPendingTasksInSnapshot(pair.compact)) return;
  const tail = (snap: ParsedTranscriptSnapshot, index: number) => {
    for (let i = snap.records.length - 1; i > index; i--) {
      const rec = snap.records[i]!.rec;
      if (rec.type === 'CHECKPOINT') continue;
      if (rec.type !== 'PLANNER_RESPONSE' || rec.source !== 'MODEL' || rec.status !== 'DONE'
        || (rec.tool_calls != null && (!Array.isArray(rec.tool_calls) || rec.tool_calls.length))
        || typeof rec.content !== 'string' || !rec.content.trim() || rec.content.length > 16384) return;
      return { step: recordStepId(rec), text: rec.content };
    }
  };
  const full = tail(pair.full, pair.matched.fullIdx);
  const compact = tail(pair.compact, pair.matched.compactIdx);
  return full?.step && full.step === compact?.step && full.text === compact.text ? full.text : undefined;
}

/**
 * Paired answered-turn proof on the same stat-bounded snapshot pair.
 * Used in default `replyDelivery: 'send'` mode to detect when `agy` internally
 * retried after a native log 429 and completed the turn with a final answer
 * without issuing a new `HandleUserInput`.
 *
 * Requires an explicit `writeBoundary` (fail-closed when absent or unmappable)
 * and, when `minAnsweredAtMs` is supplied, requires the answering `PLANNER_RESPONSE`
 * timestamp to be at or after the refusal timestamp so pre-429 responses or
 * older repeated prompts can never retire a genuine new refusal.
 */
export function antigravityTurnAnsweredInTranscript(
  transcriptPath: string,
  writtenInput: string,
  opts?: AntigravityAnsweredTurnOptions,
): boolean {
  const proof = readPairedCurrentUserInput(
    transcriptPath,
    writtenInput,
    opts?.writeBoundary,
    opts,
  );
  if (!proof) return false;
  const { full, compact, matched } = proof;

  if (hasPendingTasksInSnapshot(full) || hasPendingTasksInSnapshot(compact)) return false;

  const minAnsweredAtMs = opts?.minAnsweredAtMs;
  const isAnsweredTail = (records: readonly ParsedTranscriptRecord[], userIdx: number): boolean => {
    let busy = true;
    let answered = false;
    let finalAnswerTime: { ms: number; wholeSecond: boolean } | undefined;
    for (let i = userIdx + 1; i < records.length; i++) {
      const rec = records[i]!.rec;
      const type = rec.type;
      if (type === 'CHECKPOINT' || type === 'TASK_NOTIFICATION') continue;
      if (type === 'PLANNER_RESPONSE') {
        if (Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) {
          busy = true;
          answered = false;
          finalAnswerTime = undefined;
          continue;
        }
        const content = typeof rec.content === 'string' ? rec.content.trim() : '';
        if (content.length > 0 && (rec.status === undefined || rec.status === 'DONE')) {
          busy = false;
          answered = true;
          finalAnswerTime = parseAnswerRecordTimeMs(rec);
        }
        continue;
      }
      if (type === 'GENERIC') {
        busy = true;
        answered = false;
        finalAnswerTime = undefined;
        continue;
      }
      if (type === 'ERROR_MESSAGE' || type === 'ERROR' || type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT') {
        busy = false;
        answered = false;
        finalAnswerTime = undefined;
        continue;
      }
    }
    if (busy || !answered) return false;
    if (minAnsweredAtMs !== undefined) {
      if (!finalAnswerTime) return false;
      const floorMs = finalAnswerTime.wholeSecond
        ? Math.floor(minAnsweredAtMs / 1000) * 1000
        : minAnsweredAtMs;
      if (finalAnswerTime.ms < floorMs) return false;
    }
    return true;
  };

  return isAnsweredTail(full.records, matched.fullIdx)
    && isAnsweredTail(compact.records, matched.compactIdx);
}

function recordStepId(rec: Record<string, unknown>): string | undefined {
  return Number.isInteger(rec.step_index) && typeof rec.type === 'string'
    ? `${rec.step_index}:${rec.type}`
    : undefined;
}

function mapMinByteOffsetInSnapshots(
  candidate: Pick<AntigravityCompletedTurnCandidate, 'minByteOffset' | 'sampledTranscriptPath'>,
  target: ParsedTranscriptSnapshot,
  sibling: ParsedTranscriptSnapshot,
): number | undefined | null {
  if (candidate.minByteOffset === undefined) return undefined;
  const sampled = candidate.sampledTranscriptPath;
  if (!sampled || sampled === target.path) {
    if (target.windowStart > 0 && target.windowStart >= candidate.minByteOffset) return null;
    return candidate.minByteOffset;
  }
  if (sampled === sibling.path) {
    if (candidate.minByteOffset === 0) return 0;
    // Stay strictly inside the verified stat-bounded snapshot pair (zero post-snapshot disk re-opens).
    if (!sibling.isWholeFile || !target.isWholeFile) return null;
    if (sibling.meta.size < candidate.minByteOffset) return null;
    let count = 0;
    for (const r of sibling.records) {
      if (r.lineStart < candidate.minByteOffset) count += 1;
      else break;
    }
    if (count === 0) return null;
    if (target.records.length < count) return null;
    const originS = recordStepId(sibling.records[0]!.rec);
    const originT = recordStepId(target.records[0]!.rec);
    const boundaryS = recordStepId(sibling.records[count - 1]!.rec);
    const boundaryT = recordStepId(target.records[count - 1]!.rec);
    if (!originS || originS !== originT || !boundaryS || boundaryS !== boundaryT) return null;
    return target.records[count - 1]!.lineEnd;
  }
  return null;
}

interface AntigravityTurnHashCandidate {
  turnId: string;
  minByteOffset?: number;
  skipPriorMatches: number;
  messageLocationId?: string;
}

type AntigravityTurnHashIndex = Map<string, AntigravityTurnHashCandidate[]>;

function addAntigravityTurnHashCandidate(
  index: AntigravityTurnHashIndex,
  hash: string,
  entry: AntigravityTurnHashCandidate,
): void {
  const list = index.get(hash);
  if (list) {
    if (!list.some(item => item.turnId === entry.turnId)) list.push(entry);
  } else {
    index.set(hash, [entry]);
  }
}

/** Raw identity always owns the record first. Weak lookup is eligible only for
 *  one distinct candidate; a stripped collision is explicit and must never be
 *  converted into an owned/completed turn. */
function lookupAntigravityTurnHashCandidates(
  rawIndex: AntigravityTurnHashIndex,
  weakIndex: AntigravityTurnHashIndex,
  unwrapped: string,
): { kind: 'raw' | 'weak'; entries: AntigravityTurnHashCandidate[] } | { kind: 'weak-ambiguous' } | null {
  const raw = rawIndex.get(hashAntigravitySubmittedText(unwrapped));
  if (raw?.length) return { kind: 'raw', entries: raw };
  const weak = weakIndex.get(hashAntigravitySubmittedTextWeak(unwrapped));
  if (weak?.length === 1) return { kind: 'weak', entries: weak };
  if (weak?.length) return { kind: 'weak-ambiguous' };
  return null;
}

function evaluateCompletedTurnsInSnapshot(
  snap: ParsedTranscriptSnapshot,
  sibling: ParsedTranscriptSnapshot,
  candidates: readonly AntigravityCompletedTurnCandidate[],
  isCompact: boolean,
): { busy: boolean; completed: Set<string>; offsetUnmappable: boolean } {
  const candidateMinOffsets = new Map<string, number>();
  const hashToCandidates: AntigravityTurnHashIndex = new Map();
  const weakHashToCandidates: AntigravityTurnHashIndex = new Map();
  let offsetUnmappable = false;

  for (const candidate of candidates) {
    if (!candidate.turnId) continue;
    const effectiveMinOffset = mapMinByteOffsetInSnapshots(candidate, snap, sibling);
    if (effectiveMinOffset === null) {
      offsetUnmappable = true;
      continue;
    }
    candidateMinOffsets.set(candidate.turnId, effectiveMinOffset ?? 0);
    const textSha256 = candidate.submittedTextSha256
      ?? (candidate.submittedText ? hashAntigravitySubmittedText(candidate.submittedText) : undefined);
    if (!textSha256) continue;
    const messageLocationId = candidate.submittedText
      ? extractBotmuxMessageLocationTurnId(candidate.submittedText) : undefined;
    const entry = {
      turnId: candidate.turnId,
      minByteOffset: effectiveMinOffset,
      skipPriorMatches: Math.max(0, candidate.skipPriorMatches ?? 0),
      ...(messageLocationId ? { messageLocationId } : {}),
    };
    addAntigravityTurnHashCandidate(hashToCandidates, textSha256, entry);
    // A persisted raw hash cannot recover the original text needed for a weak
    // key. Only an in-memory full-text candidate can opt into weak matching.
    if (candidate.submittedText) {
      addAntigravityTurnHashCandidate(
        weakHashToCandidates,
        hashAntigravitySubmittedTextWeak(candidate.submittedText),
        entry,
      );
    }
  }

  const fullUserInputsByStep = isCompact ? buildFullUserInputStepIndex(sibling) : undefined;

  let busy = false;
  const pending = new Set<string>();
  const completed = new Set<string>();
  const plainTextSeenCounts = new Map<string, number>();
  const plainTextClaimed = new Set<string>();

  for (const { rec, lineStart } of snap.records) {
    const type = rec.type;
    if (type === 'USER_INPUT') {
      if (rec.source !== undefined && rec.source !== 'USER_EXPLICIT') continue;
      busy = true;
      const rawContent = resolveMatchedUserInputRawContent(rec, isCompact, fullUserInputsByStep);
      if (rawContent === undefined) continue;
      const unwrapped = unwrapAntigravityUserInput(rawContent).replace(/\r\n?/g, '\n');
      const matched: string[] = [];
      const locId = extractBotmuxMessageLocationTurnId(unwrapped);
      const locationMinOffset = locId ? candidateMinOffsets.get(locId) : undefined;
      if (locId && locationMinOffset !== undefined && lineStart >= locationMinOffset) {
        matched.push(locId);
      }
      const hashMatch = lookupAntigravityTurnHashCandidates(hashToCandidates, weakHashToCandidates, unwrapped);
      if (hashMatch?.kind === 'raw' || hashMatch?.kind === 'weak') {
        let claimedThisOccurrence = false;
        for (const entry of hashMatch.entries) {
          if (locId && locId !== entry.turnId) continue;
          // A candidate carrying BotMux's exact envelope id never falls back
          // to an id-less/different-id record merely because Co text matches.
          if (entry.messageLocationId && locId !== entry.messageLocationId) continue;
          if (entry.minByteOffset !== undefined && lineStart < entry.minByteOffset) continue;
          const seen = (plainTextSeenCounts.get(entry.turnId) ?? 0) + 1;
          plainTextSeenCounts.set(entry.turnId, seen);
          if (claimedThisOccurrence || plainTextClaimed.has(entry.turnId)) continue;
          if (seen <= entry.skipPriorMatches) continue;
          plainTextClaimed.add(entry.turnId);
          claimedThisOccurrence = true;
          if (!matched.includes(entry.turnId)) matched.push(entry.turnId);
        }
      }
      for (const turnId of matched) {
        completed.delete(turnId);
        pending.add(turnId);
      }
      continue;
    }
    if (type === 'PLANNER_RESPONSE') {
      if (Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) {
        busy = true;
        continue;
      }
      const content = typeof rec.content === 'string' ? rec.content.trim() : '';
      if (content.length > 0 && (rec.status === undefined || rec.status === 'DONE')) {
        busy = false;
        for (const turnId of pending) completed.add(turnId);
        pending.clear();
      }
      continue;
    }
    if (type === 'GENERIC') {
      busy = true;
      continue;
    }
    if (type === 'ERROR_MESSAGE' || type === 'ERROR') {
      busy = false;
      continue;
    }
    if (type === 'SYSTEM_MESSAGE') {
      if (/cancell?ed|interrupted|aborted/i.test(String(rec.content ?? ''))) {
        busy = false;
      }
      continue;
    }
  }

  return { busy, completed: busy ? new Set() : completed, offsetUnmappable };
}

export interface PairedCompletedTurnsResult {
  readonly completed: Set<string>;
  readonly pendingSibling: boolean;
  readonly reason?: PairedSnapshotFailureReason | 'sibling-skew';
}

/**
 * Paired folded-turn completion proof evaluated entirely in memory over ONE
 * stat-bounded stability-verified `(full, compact)` snapshot pair.
 *
 * Returns `pendingSibling: true` whenever one sibling is transiently missing,
 * incomplete, unstable, or lagging behind the other so callers can re-reconcile
 * once the sibling flushes without prematurely transferring authority.
 */
export function findCompletedAntigravityTurnIdsPaired(
  transcriptPath: string,
  candidates: readonly AntigravityCompletedTurnCandidate[],
  testHooks?: Pick<ReadPairedSnapshotsOptions, 'onAfterReadForTest' | 'onAfterFirstSiblingForTest'>,
): PairedCompletedTurnsResult {
  if (candidates.length === 0) {
    return { completed: new Set(), pendingSibling: false };
  }
  if (!transcriptPath) {
    return { completed: new Set(), pendingSibling: true, reason: 'sibling-missing' };
  }

  const base = basename(transcriptPath);
  const isNativePair = base === COMPACT_TRANSCRIPT_NAME || base === FULL_TRANSCRIPT_NAME;
  const compactPath = isNativePair
    ? (base === COMPACT_TRANSCRIPT_NAME ? transcriptPath : antigravityCompactSiblingPath(transcriptPath)!)
    : transcriptPath;
  const fullPath = isNativePair
    ? (base === FULL_TRANSCRIPT_NAME ? transcriptPath : antigravityFullSiblingPath(transcriptPath)!)
    : transcriptPath;

  const candidateIds = new Set<string>();
  const candidateHashes: AntigravityTurnHashIndex = new Map();
  const candidateWeakHashes: AntigravityTurnHashIndex = new Map();
  const earliestOffsetByPath = new Map<string, number>();
  let needsCrossSiblingWholeFile = false;

  const recordMinOffset = (pathKey: string, offset: number): void => {
    const existing = earliestOffsetByPath.get(pathKey);
    earliestOffsetByPath.set(pathKey, existing === undefined ? offset : Math.min(existing, offset));
  };

  for (const c of candidates) {
    if (!c.turnId) continue;
    candidateIds.add(c.turnId);
    const hash = c.submittedTextSha256
      ?? (c.submittedText ? hashAntigravitySubmittedText(c.submittedText) : undefined);
    const messageLocationId = c.submittedText ? extractBotmuxMessageLocationTurnId(c.submittedText) : undefined;
    const hashEntry = {
      turnId: c.turnId,
      skipPriorMatches: Math.max(0, c.skipPriorMatches ?? 0),
      ...(messageLocationId ? { messageLocationId } : {}),
    };
    if (hash) addAntigravityTurnHashCandidate(candidateHashes, hash, hashEntry);
    if (c.submittedText) {
      addAntigravityTurnHashCandidate(
        candidateWeakHashes,
        hashAntigravitySubmittedTextWeak(c.submittedText),
        hashEntry,
      );
    }
    if (c.minByteOffset !== undefined) {
      if (c.minByteOffset === 0) {
        if (!c.sampledTranscriptPath || c.sampledTranscriptPath === compactPath || c.sampledTranscriptPath === fullPath) {
          recordMinOffset(compactPath, 0);
          recordMinOffset(fullPath, 0);
        }
      } else {
        const targetPath = c.sampledTranscriptPath ?? transcriptPath;
        recordMinOffset(targetPath, c.minByteOffset);
        if (isNativePair && (targetPath === compactPath || targetPath === fullPath)) {
          needsCrossSiblingWholeFile = true;
        }
      }
    }
  }

  const pair = readPairedAntigravitySnapshots(transcriptPath, {
    initialTailBytes: COMPLETED_TURN_INITIAL_TAIL_BYTES,
    maxTailBytes: PAIRED_COMPLETION_PROVENANCE_MAX_BYTES,
    isSufficient: (records, windowStart, snapPath, compactSibling) => {
      if (windowStart > 0 && records.some(r => isTaskResultRecord(r.rec))) return false;
      if (!records.some(r => isExplicitUserInput(r.rec))) return false;
      if (needsCrossSiblingWholeFile && windowStart > 0) return false;
      const targetMinOffset = earliestOffsetByPath.get(snapPath);
      if (targetMinOffset !== undefined && windowStart > 0 && windowStart >= targetMinOffset) {
        return false;
      }
      // If compact sibling already observed a candidate at an earlier step_index than
      // full's current window, keep widening full up to 64 MiB so >4 MiB full logs
      // never split from compact with a false sibling-skew.
      if (compactSibling && windowStart > 0 && records.length > 0) {
        const earliestFullStep = records.find(r => Number.isInteger(r.rec.step_index))?.rec.step_index as number | undefined;
        if (earliestFullStep !== undefined) {
          for (const r of compactSibling.records) {
            if (!isExplicitUserInput(r.rec) || !Number.isInteger(r.rec.step_index)) continue;
            const step = r.rec.step_index as number;
            if (step < earliestFullStep) {
              const content = typeof r.rec.content === 'string' ? r.rec.content : '';
              const unwrapped = unwrapAntigravityUserInput(content).replace(/\r\n?/g, '\n');
              const locId = extractBotmuxMessageLocationTurnId(unwrapped);
              const hashMatch = lookupAntigravityTurnHashCandidates(candidateHashes, candidateWeakHashes, unwrapped);
              if (
                (locId && candidateIds.has(locId))
                || hasTruncatedContent(r.rec)
                || hashMatch !== null
              ) {
                return false;
              }
            }
          }
        }
      }
      // Within the 4 MiB completion window, expand further if not all explicit message_location
      // or plain-text hash candidates were observed yet.
      if (windowStart > 0 && records.length > 0) {
        const windowSize = records[records.length - 1]!.lineEnd - windowStart;
        if (windowSize < COMPLETED_TURN_MAX_TAIL_BYTES) {
          const seenIds = new Set<string>();
          const seenHashes = new Set<string>();
          for (const r of records) {
            if (!isExplicitUserInput(r.rec) || typeof r.rec.content !== 'string') continue;
            const unwrapped = unwrapAntigravityUserInput(r.rec.content).replace(/\r\n?/g, '\n');
            const locId = extractBotmuxMessageLocationTurnId(unwrapped);
            if (locId && candidateIds.has(locId)) seenIds.add(locId);
            const hashMatch = lookupAntigravityTurnHashCandidates(candidateHashes, candidateWeakHashes, unwrapped);
            if (hashMatch) {
              seenHashes.add(hashMatch.kind === 'raw'
                ? hashAntigravitySubmittedText(unwrapped)
                : hashAntigravitySubmittedTextWeak(unwrapped));
            }
          }
          if (seenIds.size + seenHashes.size < candidateIds.size) return false;
        }
      }
      return true;
    },
    ...testHooks,
  });

  if (!pair.ok) {
    return { completed: new Set(), pendingSibling: pair.pendingSibling, reason: pair.reason };
  }

  const pendingFull = hasPendingTasksInSnapshot(pair.full);
  const pendingCompact = hasPendingTasksInSnapshot(pair.compact);
  const fullRes = evaluateCompletedTurnsInSnapshot(pair.full, pair.compact, candidates, false);
  const compactRes = evaluateCompletedTurnsInSnapshot(pair.compact, pair.full, candidates, true);

  if (pendingFull || pendingCompact || fullRes.busy || compactRes.busy) {
    const skew = pendingFull !== pendingCompact || fullRes.busy !== compactRes.busy;
    return {
      completed: new Set(),
      pendingSibling: skew,
      ...(skew ? { reason: 'sibling-skew' as const } : {}),
    };
  }

  const completed = new Set<string>();
  for (const turnId of fullRes.completed) {
    if (compactRes.completed.has(turnId)) completed.add(turnId);
  }
  const skew = fullRes.completed.size !== completed.size
    || compactRes.completed.size !== completed.size
    || (fullRes.offsetUnmappable || compactRes.offsetUnmappable);
  return {
    completed,
    pendingSibling: skew,
    ...(skew ? { reason: fullRes.offsetUnmappable || compactRes.offsetUnmappable ? 'offset-unmappable' : 'sibling-skew' } : {}),
  };
}
