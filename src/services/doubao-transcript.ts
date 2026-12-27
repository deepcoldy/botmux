/**
 * Reader for Doubao CLI's per-turn native logs.
 *
 * Doubao (Bubble Tea TUI) keeps a session directory per decimal snowflake id:
 *   `<dataRoot>/agent_mode/<uid>/workspace/.sessions/<sessionId>/agents/<agentId>/system/`
 * Unlike codex/coco it splits the two sides of a turn across TWO files:
 *   - `assignment.md` — append-only log of what the USER submitted. Each turn is
 *     a section headed `## [<RFC3339 ts>] 需求`, body = the verbatim prompt
 *     (botmux's full envelope included), newest at the end.
 *   - `trajectory.jsonl` — assistant/tool records:
 *       {"role":"assistant","content":"…","tool_calls":[…]}  mid-turn
 *       {"role":"tool","content":"…","tool_call_id":"…"}
 *       {"role":"assistant","content":"…"}                    terminal answer
 *     There is no finish_reason / timestamp: a terminal assistant record is one
 *     with non-empty `content` and NO `tool_calls`. A record with tool_calls is
 *     mid-turn narration and must never close the pending turn early.
 *
 * User prompts and final answers feed reply attribution. Public tool calls and
 * results also emit cosmetic 'cot' events for the execution timeline; they
 * never start or complete a turn. Private reasoning fields are not forwarded.
 *
 * The worker owns one numeric offset + one driver-state slot, so the two files
 * share a single monotonic cursor: trajectory.jsonl byte size at the time of the
 * last drain (trajectory is always >= assignment in write activity). Per-file
 * byte frontiers live in the drainer state.
 */
import { constants, fstatSync, lstatSync, openSync, closeSync, readdirSync, readSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { logger } from '../utils/logger.js';
import type { CodexBridgeEvent, CodexCotEntry } from './codex-transcript.js';
import { doubaoSessionRoots, doubaoContentWithCaptureId } from '../adapters/cli/doubao.js';
import { boundSubjectForTransport, subjectFromArgsString } from './cot-subject.js';
import { wholeInputHash, type CodexPendingTurn } from './codex-bridge-queue.js';
import {
  DOUBAO_EXPORT_MAX_ROW_BYTES,
  DoubaoQueryHistory,
  isDoubaoExportSnapshot,
} from './doubao-export-json.js';
import type { DoubaoExportJournalCall, DoubaoExportJournalState } from './bridge-turn-journal.js';

const SESSION_ID_RE = /^\d{10,24}$/;
const ASSIGNMENT_FILE = 'assignment.md';
const TRAJECTORY_FILE = 'trajectory.jsonl';

const DOUBAO_HEAD_PROBE_BYTES = 64 * 1024;
const DOUBAO_SCAN_CHUNK_BYTES = 64 * 1024;
const DOUBAO_DRAIN_MAX_WINDOW_BYTES = 8 * 1024 * 1024;
const DOUBAO_MAX_LINE_BYTES = DOUBAO_EXPORT_MAX_ROW_BYTES;
const DOUBAO_RECEIPT_MAX_SCAN_BYTES = 16 * 1024 * 1024;
const DOUBAO_EXPORT_MAX_FILE_BYTES = 128 * 1024 * 1024;
const DOUBAO_EXPORT_MAX_PREAMBLE_BYTES = DOUBAO_EXPORT_MAX_ROW_BYTES;
const DOUBAO_OVERSIZED_SKIP_MAX_BYTES = 64 * 1024 * 1024;

const OPEN_NOFOLLOW_FLAGS = constants.O_RDONLY
  | (constants.O_NONBLOCK ?? 0)
  | (constants.O_NOFOLLOW ?? 0);

function fileIdentity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}`;
}

function lstatRegularFile(path: string): Stats | undefined {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

function lstatDirectory(path: string): Stats | undefined {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() ? stat : undefined;
  } catch {
    return undefined;
  }
}

type OpenRegularFileResult =
  | { ok: true; fd: number; stat: Stats }
  | { ok: false; missing: boolean; error: unknown };

function openRegularFileNoFollowDetailed(path: string): OpenRegularFileResult {
  try {
    if (constants.O_NOFOLLOW === undefined && lstatSync(path).isSymbolicLink()) {
      return { ok: false, missing: false, error: new Error('symlink rejected') };
    }
    const fd = openSync(path, OPEN_NOFOLLOW_FLAGS);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        closeSync(fd);
        return { ok: false, missing: false, error: new Error('not a regular file') };
      }
      return { ok: true, fd, stat };
    } catch (error) {
      closeSync(fd);
      return { ok: false, missing: false, error };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, missing: code === 'ENOENT' || code === 'ENOTDIR', error };
  }
}

function openRegularFileNoFollow(path: string): { fd: number; stat: Stats } | undefined {
  const opened = openRegularFileNoFollowDetailed(path);
  return opened.ok ? { fd: opened.fd, stat: opened.stat } : undefined;
}

function readExactAt(fd: number, target: Buffer, fileOffset: number): boolean {
  let total = 0;
  while (total < target.length) {
    const bytesRead = readSync(fd, target, total, target.length - total, fileOffset + total);
    if (bytesRead <= 0) return false;
    total += bytesRead;
  }
  return true;
}

function readHeadBounded(path: string, maxBytes = DOUBAO_HEAD_PROBE_BYTES): string | undefined {
  const opened = openRegularFileNoFollow(path);
  if (!opened) return undefined;
  const { fd, stat } = opened;
  try {
    const toRead = Math.min(stat.size, maxBytes);
    if (toRead <= 0) return '';
    const buf = Buffer.alloc(toRead);
    let total = 0;
    while (total < toRead) {
      const bytesRead = readSync(fd, buf, total, toRead - total, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    return buf.subarray(0, total).toString('utf8');
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

interface RawLineScanOptions {
  startOffset: number;
  fileSize: number;
  maxWindowBytes: number;
  maxLineBytes: number;
  canStopAtWindowLimit?: () => boolean;
  skipFirstLine?: boolean;
  includeTrailingPartial?: boolean;
  onLine: (line: string, lineStart: number, lineEnd: number) => void;
  onOversizedLine?: (lineStart: number, lineEnd: number, rawBytes: number) => void;
}

interface RawLineScanResult {
  newOffset: number;
  pendingTail: string;
  truncatedByWindow: boolean;
  skippedFirstLine: boolean;
  hadOversizedLine: boolean;
  oversizedTruncatedMidLine: boolean;
}

/** Stream complete lines directly from an open regular-file descriptor using
 *  raw `0x0a` byte positions. Offsets never derive from re-encoding decoded
 *  UTF-8, so malformed bytes cannot drift the frontier or trigger replay loops.
 *  Oversized lines drop their payload buffer immediately and advance raw byte
 *  offsets in constant memory. */
function scanRawLinesFromFd(fd: number, opts: RawLineScanOptions): RawLineScanResult {
  let readCursor = opts.startOffset;
  let lineStart = opts.startOffset;
  let lastCompleteEnd = opts.startOffset;
  let bytesScanned = 0;
  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let lineOversized = false;
  let skippingFirst = opts.skipFirstLine === true;
  let skippedFirstLine = false;
  let hadOversizedLine = false;
  let oversizedTruncatedMidLine = false;
  let truncatedByWindow = false;
  let completedLines = 0;
  const chunkSize = Math.min(DOUBAO_SCAN_CHUNK_BYTES, Math.max(1, opts.fileSize - opts.startOffset));
  const chunkBuf = Buffer.alloc(chunkSize);

  while (readCursor < opts.fileSize) {
    if (bytesScanned >= opts.maxWindowBytes) {
      if (!lineOversized && (opts.canStopAtWindowLimit ? opts.canStopAtWindowLimit() : completedLines > 0)) {
        truncatedByWindow = true;
        break;
      }
      if ((lineOversized || skippingFirst) && bytesScanned >= DOUBAO_OVERSIZED_SKIP_MAX_BYTES) {
        hadOversizedLine = true;
        oversizedTruncatedMidLine = true;
        // A mid-line budget stop is still positive oversized-record evidence.
        // Propagate it before advancing so trajectory pairing can install its
        // barrier and assignment parsing can retain the dropped section start.
        opts.onOversizedLine?.(lineStart, readCursor, lineBytes);
        lastCompleteEnd = readCursor;
        truncatedByWindow = readCursor < opts.fileSize;
        break;
      }
    }
    const remainingFile = opts.fileSize - readCursor;
    let toRead = Math.min(chunkBuf.length, remainingFile);
    if (bytesScanned < opts.maxWindowBytes) {
      toRead = Math.min(toRead, opts.maxWindowBytes - bytesScanned);
    }
    const bytesRead = readSync(fd, chunkBuf, 0, toRead, readCursor);
    if (bytesRead <= 0) break;
    readCursor += bytesRead;
    bytesScanned += bytesRead;

    const chunk = chunkBuf.subarray(0, bytesRead);
    let pos = 0;
    while (pos < bytesRead) {
      const nl = chunk.indexOf(0x0a, pos);
      if (nl < 0) {
        const partLen = bytesRead - pos;
        if (!skippingFirst && !lineOversized) {
          if (lineBytes + partLen > opts.maxLineBytes) {
            lineOversized = true;
            hadOversizedLine = true;
            lineChunks = [];
          } else if (partLen > 0) {
            lineChunks.push(Buffer.from(chunk.subarray(pos, bytesRead)));
          }
        }
        lineBytes += partLen;
        break;
      }
      const partLen = nl - pos;
      const rawLineBytes = lineBytes + partLen;
      const lineEnd = lineStart + rawLineBytes + 1;
      if (skippingFirst) {
        skippingFirst = false;
        skippedFirstLine = true;
      } else if (lineOversized || rawLineBytes > opts.maxLineBytes) {
        hadOversizedLine = true;
        opts.onOversizedLine?.(lineStart, lineEnd, rawLineBytes);
      } else {
        let text: string;
        if (lineChunks.length === 0) {
          text = partLen === 0 ? '' : chunk.toString('utf8', pos, nl);
        } else {
          if (partLen > 0) lineChunks.push(Buffer.from(chunk.subarray(pos, nl)));
          text = Buffer.concat(lineChunks, rawLineBytes).toString('utf8');
        }
        opts.onLine(text, lineStart, lineEnd);
      }
      completedLines++;
      lastCompleteEnd = lineEnd;
      lineStart = lineEnd;
      lineChunks = [];
      lineBytes = 0;
      lineOversized = false;
      pos = nl + 1;
    }
  }

  if (oversizedTruncatedMidLine) {
    return {
      newOffset: lastCompleteEnd,
      pendingTail: '',
      truncatedByWindow,
      skippedFirstLine,
      hadOversizedLine: true,
      oversizedTruncatedMidLine: true,
    };
  }
  if (truncatedByWindow) {
    return {
      newOffset: lastCompleteEnd,
      pendingTail: '',
      truncatedByWindow: true,
      skippedFirstLine,
      hadOversizedLine,
      oversizedTruncatedMidLine: false,
    };
  }
  if (lineBytes > 0) {
    if (lineOversized || skippingFirst) {
      if (lineOversized) opts.onOversizedLine?.(lineStart, readCursor, lineBytes);
      return {
        newOffset: readCursor,
        pendingTail: '',
        truncatedByWindow: false,
        skippedFirstLine,
        hadOversizedLine: hadOversizedLine || lineOversized,
        oversizedTruncatedMidLine: true,
      };
    }
    const tailText = lineChunks.length === 0
      ? ''
      : (lineChunks.length === 1 ? lineChunks[0]! : Buffer.concat(lineChunks, lineBytes)).toString('utf8');
    if (opts.includeTrailingPartial && !skippingFirst) {
      opts.onLine(tailText, lineStart, lineStart + lineBytes);
      return {
        newOffset: lastCompleteEnd,
        pendingTail: tailText,
        truncatedByWindow: false,
        skippedFirstLine,
        hadOversizedLine,
        oversizedTruncatedMidLine: false,
      };
    }
    return {
      newOffset: lastCompleteEnd,
      pendingTail: tailText,
      truncatedByWindow: false,
      skippedFirstLine,
      hadOversizedLine,
      oversizedTruncatedMidLine: false,
    };
  }
  return {
    newOffset: lastCompleteEnd,
    pendingTail: '',
    truncatedByWindow: false,
    skippedFirstLine,
    hadOversizedLine,
    oversizedTruncatedMidLine: false,
  };
}

// The native interaction.ask dialog can leave an apparently idle composer
// visible for 120s. Allow for delivery of the result, but don't hold an
// abandoned tool forever if the CLI never writes the matching row.
const DOUBAO_QUESTION_HOLD_MS = 150_000;

class DoubaoToolState {
  // A legacy checkpoint can include several possible openings of the same
  // request. Deduplicate within each occurrence and across all live replays.
  private readonly seen = new Map<string, number>();
  readonly questions = new Map<string, number>();
  liveCount = 0;
  /** Ordered export calls for the current native occurrence. The id set makes
   *  checkpoint-restored metadata idempotent when later drain rows arrive. */
  private exportCalls: DoubaoExportJournalCall[] = [];
  private exportCallIds = new Set<string>();
  get totalCount(): number { return this.exportCalls.length; }

  record(entries: readonly CodexCotEntry[], restoredDeadline?: number, occurrence = 0): void {
    for (const entry of entries) {
      if (entry?.kind === 'tool_result') {
        // The bounded recovery window can contain a result without its call.
        if (restoredDeadline !== undefined) this.seen.set(entry.id, occurrence);
        const anchor = normaliseDoubaoToolDescription(entry.toolExportAnchor);
        const pendingDevice = anchor && this.exportCalls.find(call => call.id === entry.id
          && call.awaitingDeviceName === true);
        if (pendingDevice) {
          pendingDevice.anchor = anchor;
          delete pendingDevice.awaitingDeviceName;
        }
        this.questions.delete(entry.id);
        continue;
      }
      if (entry?.kind !== 'tool_call' || typeof entry.id !== 'string' || !entry.id) continue;
      const prior = this.seen.get(entry.id);
      if (prior !== undefined && (restoredDeadline === undefined || prior === occurrence)) continue;
      this.seen.set(entry.id, occurrence);
      // Historical calls suppress replays and are excluded from the live count
      // used by progress/question logic, but they still occupy an export
      // paragraph and therefore count toward the strip total.
      if (restoredDeadline === undefined) this.liveCount++;
      if (!this.exportCallIds.has(entry.id)) {
        this.exportCallIds.add(entry.id);
        this.exportCalls.push(normaliseDoubaoExportCall({
          id: entry.id,
          description: entry.toolDescription,
          anchor: entry.toolExportAnchor,
          awaitingDeviceName: entry.name === 'manage_environment' ? true : undefined,
        })!);
      }
      if (entry.name === 'interaction.ask') {
        this.questions.set(entry.id, restoredDeadline ?? Date.now() + DOUBAO_QUESTION_HOLD_MS);
      }
    }
  }

  /** Ordered observed descriptions (copy). Restored (post-restart) states also
   *  carry them so export stripping can use exact anchors even though the live
   *  count is not replayed. */
  getDescriptions(): readonly string[] {
    return this.exportCalls.flatMap(call => call.description ? [call.description] : []);
  }

  getExportCalls(): DoubaoExportJournalCall[] {
    return this.exportCalls.map(call => ({ ...call }));
  }

  /** Replace only export-scoped state with the durable whole-turn snapshot.
   *  Questions and the replay map retain the bounded scan's established semantics. */
  replaceExportCalls(calls: readonly DoubaoExportJournalCall[]): void {
    const next: DoubaoExportJournalCall[] = [];
    const ids = new Set<string>();
    for (const call of calls) {
      if (typeof call?.id !== 'string' || !call.id || ids.has(call.id)) continue;
      const normalised = normaliseDoubaoExportCall(call);
      if (!normalised) continue;
      ids.add(call.id);
      next.push(normalised);
    }
    this.exportCalls = next;
    this.exportCallIds = ids;
  }

  /** Drop export-scoped accumulation for a finished/earlier turn. The question
   *  wait map and id dedupe are intentionally untouched: those keep their own
   *  cross-occurrence replay semantics, while the export strip bound must count
   *  only the target occurrence's status paragraphs. */
  resetExportAccumulation(): void {
    this.exportCalls = [];
    this.exportCallIds.clear();
  }
}

/** The live CLI can keep appending while we recover. Only publish a complete
 *  checkpoint window from one regular file. On growth compare the same bytes
 *  once, without consuming the new tail or retrying until the writer stops. */
function scanQuestionWindow(path: string, from: number, frontier: number, initial: Stats,
  onLine: (line: string, offset: number) => void): boolean {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(frontier)
    || from < 0 || frontier <= from || frontier - from > 1024 * 1024 + 1) return false;
  const unchangedOrGrown = (before: Stats, after: Stats) => before.dev === after.dev && before.ino === after.ino
    && (after.size > before.size || (after.size === before.size
      && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs));
  const openedFile = openRegularFileNoFollow(path);
  if (!openedFile) return false;
  const { fd, stat: opened } = openedFile;
  try {
    if (!unchangedOrGrown(initial, opened)) return false;
    const readWindow = () => {
      const bytes = Buffer.alloc(frontier - from);
      return readExactAt(fd, bytes, from) ? bytes : undefined;
    };
    const bytes = readWindow();
    if (!bytes || bytes.at(-1) !== 0x0a) return false;
    let cursor = 0;
    while (cursor < bytes.length) {
      const end = bytes.indexOf(0x0a, cursor);
      onLine(bytes.toString('utf8', cursor, end), from + cursor);
      cursor = end + 1;
    }
    const after = lstatRegularFile(path);
    if (!after || !unchangedOrGrown(opened, after)) return false;
    if (after.size === initial.size) return true;
    const reread = readWindow();
    const finalStat = reread?.equals(bytes) === true ? lstatRegularFile(path) : undefined;
    return finalStat !== undefined && unchangedOrGrown(after, finalStat);
  } finally { closeSync(fd); }
}

/** Only observe calls attributed by the queue. No question text or answers
 *  are needed. Scope by turn object so a stop or retry cannot inherit a wait. */
export class DoubaoTurnTools {
  private readonly states = new WeakMap<CodexPendingTurn, DoubaoToolState>();

  observe(turn: CodexPendingTurn, entries: readonly CodexCotEntry[]): void {
    let state = this.states.get(turn);
    if (!state) this.states.set(turn, state = new DoubaoToolState());
    state.record(entries);
  }

  count(turn: CodexPendingTurn): number {
    return this.states.get(turn)?.liveCount ?? 0;
  }

  /** Total distinct tool calls for this turn, including checkpoint-restored
   *  calls. This is the number of leading status paragraphs a 2.41.1 export
   *  writes for the whole turn, so export stripping bounds by it rather than by
   *  the live-only {@link count}. */
  totalCount(turn: CodexPendingTurn): number {
    return this.states.get(turn)?.totalCount ?? 0;
  }

  /** Capture all export calls through the exact frontier being journaled. An
   *  empty snapshot is authoritative: a started turn need not have tool calls. */
  exportCheckpoint(turn: CodexPendingTurn, trajectoryOffset: number): DoubaoExportJournalState | undefined {
    if (!Number.isSafeInteger(trajectoryOffset) || trajectoryOffset < 0) return undefined;
    return { trajectoryOffset, calls: this.states.get(turn)?.getExportCalls() ?? [] };
  }

  /** Restore full export metadata independently of the bounded question scan.
   *  A mismatched frontier is not evidence and leaves the legacy fallback intact. */
  restoreExport(turn: CodexPendingTurn, checkpoint: DoubaoExportJournalState | undefined,
    recoveredOffset: number): void {
    if (!checkpoint || checkpoint.trajectoryOffset !== recoveredOffset || !Array.isArray(checkpoint.calls)) return;
    let state = this.states.get(turn);
    if (!state) this.states.set(turn, state = new DoubaoToolState());
    state.replaceExportCalls(checkpoint.calls);
  }

  /** Ordered tool-call `description`s observed for this turn, in call order
   *  with call-id dedup. Used as exact anchors for the 2.41.1 export status
   *  paragraphs; empty when the turn was never observed in this worker. */
  descriptions(turn: CodexPendingTurn): readonly string[] {
    return this.states.get(turn)?.getDescriptions() ?? [];
  }

  /** Full ordered call sequence, including description-less calls and their
   *  deterministic anchors. Unlike descriptions(), this preserves every call
   *  position so export stripping can validate one consecutive prefix per call. */
  exportCalls(turn: CodexPendingTurn): readonly DoubaoExportJournalCall[] {
    return this.states.get(turn)?.getExportCalls() ?? [];
  }

  /** Only called after doubaoLiveUser proved the surviving execution. The
   *  checkpoint has already consumed these rows. Restore the wait without
   *  replaying progress or changing the export status count. Native rows lack
   *  timestamps. Neither a reattach nor a post-checkpoint append can date
   *  a question that was already observed at the saved frontier. */
  restoreQuestions(turn: CodexPendingTurn, path: string, mark: number, frontier: number,
    journalPath?: string, exportOnly = false): void {
    if (this.states.has(turn) || !Number.isSafeInteger(mark) || !Number.isSafeInteger(frontier)
      || mark < 0 || mark >= frontier) return;
    try {
      const stat = lstatRegularFile(path);
      if (!stat) return;
      const journalStat = journalPath ? lstatRegularFile(journalPath) : undefined;
      if (journalPath && !journalStat) return;
      const checkpointTime = journalStat ? journalStat.mtimeMs : stat.mtimeMs;
      const lastWrite = Math.min(stat.mtimeMs, checkpointTime);
      if (stat.size < frontier || Math.floor(lastWrite) > Date.now()) return;
      const deadline = lastWrite + DOUBAO_QUESTION_HOLD_MS;
      let state = new DoubaoToolState();
      const start = Math.max(mark, frontier - 1024 * 1024);
      // An old submit cursor may precede several matching rows or even
      // start on a tool, just like a new pinned cursor. A cropped prefix
      // can already contain progress from the current turn.
      const request = turn.nativeInputText;
      let opening = start === mark ? undefined : start;
      // Offset of the last matching request row, used to tell a genuinely later
      // user occurrence from an `opening` pre-set by a native proof cot row.
      let userOpening: number | undefined;
      // Probe one delimiter byte so a complete row exactly at the window
      // boundary is not discarded as a partial line.
      const complete = scanQuestionWindow(path, start === mark ? start : start - 1, frontier, stat,
        (line, offset) => {
          if (offset < start) return;
          const event = parseTrajectoryLine(path, line, offset);
          if (!event) return;
          if ('userRow' in event) {
            // A match can be an echo in a later poll. Preserve any already
            // attributed waits, but let a reused ID start a new question.
            if (request && userRowOpens(event.userRow, request)) {
              if (userOpening === undefined && opening === undefined) {
                // First matching request: discard calls that precede it.
                state = new DoubaoToolState();
              } else if (userOpening !== undefined) {
                // A later submitted occurrence of the same request: isolate the
                // export strip to this occurrence; the previous turn's calls
                // must not inflate the bound. Question waits are preserved.
                state.resetExportAccumulation();
              }
              userOpening = offset;
              opening = offset;
            }
            return;
          }
          if (event.kind === 'cot' && turn.nativeUserProof) opening ??= offset;
          if (event.kind === 'assistant_final') {
            // Terminal boundary: an earlier finalized turn's status paragraphs
            // belong to that turn only.
            state.resetExportAccumulation();
            if (!exportOnly) state.questions.clear();
          } else if (event.cotEntries) state.record(event.cotEntries, deadline, opening);
        });
      // Keep seen IDs even for answered or expired asks replayed past the cursor.
      if (complete) this.states.set(turn, state);
    } catch { /* Missing evidence cannot block the normal idle recovery. */ }
  }

  waiting(turn: CodexPendingTurn): boolean {
    const pending = this.states.get(turn)?.questions;
    if (!pending || !turn.started || turn.finalText !== undefined) return false;
    const now = Date.now();
    for (const deadline of pending.values()) if (now < deadline) return true;
    return false;
  }
}

/** A turn heading: `## [2026-11-02T05:40:07.661657173Z] 需求`. */
const SECTION_HEADING_RE = /^## \[([^\]]+)\]\s*需求\s*$/;

export interface DoubaoBridgeDrainState {
  /** Durable export mode: raw terminal rows may belong to a retired turn. */
  exportOnly?: true;
  /** Byte frontier in assignment.md (start of the next unparsed byte). */
  assignmentOffset: number;
  /** Byte frontier in trajectory.jsonl. */
  trajectoryOffset: number;
  /** Device/inode identity of assignment.md (`dev:ino`). Attached
   *  non-enumerably on returned state objects so structural equality checks on
   *  legacy snapshots remain compatible while direct state handoff and explicit
   *  inputs detect same-size/larger atomic file replacements. */
  assignmentFileIdentity?: string;
  /** Device/inode identity of trajectory.jsonl (`dev:ino`). */
  trajectoryFileIdentity?: string;
  /** A resume baseline retained an unfinished historical row. Its completion
   *  belongs to history too, even if it lands alongside the next live prompt. */
  skipTrajectoryTail?: true;
  /** An oversized native record destroyed turn-boundary evidence. Pairing stays
   *  fail-closed until a native request row matched to a complete assignment
   *  section re-anchors occurrence order (or trajectory starts a new generation). */
  pairingBlocked?: true;
  /** A request row of an input the attribution queue is waiting for, whose
   *  assignment section was not parsed yet: the trajectory frontier waits at
   *  it (bounded in time) instead of passing its answer as ownerless. Owner
   *  identity is optional only for state captured before it was recorded. */
  parkedUserRow?: { offset: number; sinceMs: number; turnId?: string; dispatchAttempt?: number };
  /** This session's trajectory opens requests with a row carrying the request
   *  text (seen at least once). Only then is a section that arrives without
   *  its row held back briefly for that row. */
  userRowsMatch?: true;
  /** A complete section held back (with the trajectory frontier) waiting for
   *  its request row, bounded in time. */
  sectionRowWait?: { assignmentOffset: number; sinceMs: number };
  /** Digests of request texts already started in this attach (bounded). A
   *  later row repeating one of them is not a new request to wait for. */
  startedRequests?: string[];
}

/** Drain context understood by the doubao driver (beyond the shared fields). */
export interface DoubaoBridgeDrainContext {
  state?: unknown;
  /** Started, unterminated turns in the attribution queue, measured by the
   *  worker at drain time. See StructuredBridgeDrainContext.openTurns. */
  openTurns?: number;
  /** See StructuredBridgeDrainContext.ownsNativeInput. */
  ownsNativeInput?: (text: string) => boolean;
  /** See StructuredBridgeDrainContext.ownsNativeInputByFingerprint. */
  ownsNativeInputByFingerprint?: (text: string) => boolean;
  /** See StructuredBridgeDrainContext.nativeInputOwner. */
  nativeInputOwner?: (text: string, requireCompleteInput: boolean) =>
    { turnId: string; dispatchAttempt?: number } | undefined;
  /** Clock for the bounded wait at a parked request row. */
  nowMs?: number;
}

const DRAIN_FILE_IDENTITY_KEYS = ['assignmentFileIdentity', 'trajectoryFileIdentity'] as const;

/** Switch the durable state into export-only terminal ownership without
 *  dropping file identities attached as non-enumerable descriptors. */
export function withDoubaoExportOnlyState(state: unknown): DoubaoBridgeDrainState {
  const source = state && typeof state === 'object' ? state as Record<string, unknown> : {};
  const next = { ...source, exportOnly: true } as DoubaoBridgeDrainState;
  for (const key of DRAIN_FILE_IDENTITY_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor) Object.defineProperty(next, key, descriptor);
  }
  return next;
}

export interface DoubaoDrainResult {
  events: CodexBridgeEvent[];
  newOffset: number;
  pendingTail: string;
  state: DoubaoBridgeDrainState;
}

/** `<sessions>/<sessionId>` → the system dir of the session's MAIN agent.
 *  Doubao normally runs a single main agent; subagents live under their own
 *  session ids. We still pick Role: main explicitly and fall back to the most
 *  recently modified agent directory. */
export function doubaoSystemDirForSession(
  sessionId: string,
  roots: readonly string[] = doubaoSessionRoots(),
): string | undefined {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const candidates: string[] = [];
  for (const root of roots) {
    const sessionDir = join(root, sessionId);
    if (!lstatDirectory(sessionDir)) continue;
    const agentsDir = join(sessionDir, 'agents');
    if (!lstatDirectory(agentsDir)) continue;
    let agents: string[];
    try { agents = readdirSync(agentsDir); } catch { continue; }
    for (const agent of agents) {
      const agentDir = join(agentsDir, agent);
      if (!lstatDirectory(agentDir)) continue;
      const systemDir = join(agentDir, 'system');
      if (!lstatDirectory(systemDir)) continue;
      if (!lstatRegularFile(join(systemDir, TRAJECTORY_FILE))) continue;
      candidates.push(systemDir);
    }
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  for (const dir of candidates) {
    const head = readHeadBounded(join(dir, ASSIGNMENT_FILE), DOUBAO_HEAD_PROBE_BYTES);
    if (head && /^- Role:\s*main\s*$/m.test(head)) return dir;
  }
  return candidates.sort((a, b) => {
    const ma = safeMtimeMs(join(b, TRAJECTORY_FILE)) - safeMtimeMs(join(a, TRAJECTORY_FILE));
    return ma;
  })[0];
}

function safeMtimeMs(path: string): number {
  return lstatRegularFile(path)?.mtimeMs ?? 0;
}

/** Trajectory path used by `bridgeSpec.locate.bySessionId`. */
export function doubaoTrajectoryPathForSession(sessionId: string): string | undefined {
  const systemDir = doubaoSystemDirForSession(sessionId);
  return systemDir ? join(systemDir, TRAJECTORY_FILE) : undefined;
}

/** assignment.md of a bound session's main agent — the per-turn log Doubao
 *  appends a user request to once it actually sends it. Same agent choice as
 *  doubaoSystemDirForSession, keyed on assignment.md so a receipt baseline can
 *  be taken before the agent has written any trajectory row. */
export function doubaoAssignmentPathForSession(
  sessionId: string,
  roots: readonly string[] = doubaoSessionRoots(),
): string | undefined {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const candidates: string[] = [];
  for (const root of roots) {
    const sessionDir = join(root, sessionId);
    if (!lstatDirectory(sessionDir)) continue;
    const agentsDir = join(sessionDir, 'agents');
    if (!lstatDirectory(agentsDir)) continue;
    let agents: string[];
    try { agents = readdirSync(agentsDir); } catch { continue; }
    for (const agent of agents) {
      const agentDir = join(agentsDir, agent);
      if (!lstatDirectory(agentDir)) continue;
      const systemDir = join(agentDir, 'system');
      if (!lstatDirectory(systemDir)) continue;
      const assignment = join(systemDir, ASSIGNMENT_FILE);
      if (lstatRegularFile(assignment)) candidates.push(assignment);
    }
  }
  if (candidates.length <= 1) return candidates[0];
  for (const assignment of candidates) {
    const head = readHeadBounded(assignment, DOUBAO_HEAD_PROBE_BYTES);
    if (head && /^- Role:\s*main\s*$/m.test(head)) return assignment;
  }
  return candidates.sort((a, b) => safeMtimeMs(b) - safeMtimeMs(a))[0];
}

/** Byte size of a native log, 0 when it does not exist yet (Doubao creates it
 *  lazily), undefined when it cannot be read and is no baseline. */
export function doubaoLogSize(path: string): number | undefined {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? stat.size : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 0 : undefined;
  }
}

/** Whether a request section appended to assignment.md at or after
 *  `fromOffset` carries exactly `content` (whitespace-insensitive). This is the
 *  submit receipt: Doubao writes the section when the request leaves its own
 *  send queue, so an Enter it parked behind running work has no receipt yet.
 *  Only bytes past the pre-write size count — an older identical request in
 *  history is never mistaken for this one. */
export function doubaoAssignmentHasInputSince(path: string, fromOffset: number, content: string): boolean {
  if (!Number.isSafeInteger(fromOffset) || fromOffset < 0) return false;
  const wanted = content.replace(/\s+/g, ' ').trim();
  if (!wanted) return false;
  const opened = openRegularFileNoFollow(path);
  if (!opened) return false;
  const { fd, stat } = opened;
  try {
    // A rewritten (shorter) log has no stable frontier. Historical sections
    // cannot prove this submit: fail closed instead of replaying old content.
    if (stat.size <= fromOffset) return false;
    if (stat.size - fromOffset > DOUBAO_RECEIPT_MAX_SCAN_BYTES) return false;
    const parsed = parseAssignmentFromFd(fd, path, fromOffset, stat.size, {
      maxWindowBytes: DOUBAO_RECEIPT_MAX_SCAN_BYTES,
      maxLineBytes: DOUBAO_MAX_LINE_BYTES,
      includeTrailingPartial: true,
    });
    return parsed.sections.some(section => !section.incomplete
      && section.event?.text.replace(/\s+/g, ' ').trim() === wanted);
  } catch { return false; }
  finally { closeSync(fd); }
}

/** Account-level artifact workspace selected by an exact, unique bound
 * native session ID. This includes artifacts from other sessions in the same
 * account; it is not a per-session filesystem boundary. */
export function doubaoWorkspaceForSession(sessionId: string | undefined,
  sessionRoots: readonly string[] = doubaoSessionRoots()): string | undefined {
  if (!sessionId || !SESSION_ID_RE.test(sessionId)) return;
  const roots = sessionRoots.filter(root => lstatDirectory(join(root, sessionId)) !== undefined);
  return roots.length === 1 ? dirname(roots[0]!) : undefined;
}

function parseHeadingTimestamp(raw: string): number {
  // Keep millisecond precision: take the first three fractional digits so
  // `Date.parse` accepts it (it rejects 9-digit nanosecond fractions).
  const normalized = raw.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : Date.now();
}

/** One parsed assignment.md turn section with its byte range. `event` is null
 *  for a whitespace-only body (no real prompt); `incomplete` marks a heading
 *  whose body has not been appended yet — the torn-write shape. */
interface ParsedAssignmentSection {
  start: number;
  end: number;
  event: CodexBridgeEvent | null;
  incomplete: boolean;
}

interface ParsedAssignmentScan {
  sections: ParsedAssignmentSection[];
  windowEnd: number;
  pendingTail: string;
  truncatedByWindow: boolean;
  hadOversizedLine: boolean;
  /** Start of the last dropped section; later sections need a fresh native
   *  request row before they can safely re-anchor trajectory pairing. */
  oversizedSectionStart?: number;
}

/** Stream assignment.md turn sections directly from an open regular-file
 *  descriptor using exact raw byte offsets. A bare heading at EOF is marked
 *  `incomplete`; when a large backlog stops at `maxWindowBytes`, the final
 *  in-progress section is parked at its heading start for the next drain so
 *  multi-line prompts are never truncated mid-body. */
function parseAssignmentFromFd(
  fd: number,
  path: string,
  startOffset: number,
  fileSize: number,
  opts: {
    maxWindowBytes: number;
    maxLineBytes: number;
    includeTrailingPartial?: boolean;
  },
): ParsedAssignmentScan {
  const sections: ParsedAssignmentSection[] = [];
  let current: { start: number; headingTs: string; bodyLines: string[]; bodyBytes: number; oversized: boolean } | undefined;
  let completedSections = 0;
  let oversizedSectionStart: number | undefined;

  const markCurrentOversized = (): void => {
    if (!current) return;
    current.oversized = true;
    current.bodyLines = [];
    oversizedSectionStart = current.start;
  };

  const flush = (end: number): void => {
    if (!current) return;
    if (!current.oversized) {
      const text = current.bodyLines.join('').replace(/\n+$/, '');
      sections.push({
        start: current.start,
        end,
        event: text.trim()
          ? {
            uuid: `${path}:${current.start}`,
            timestampMs: parseHeadingTimestamp(current.headingTs),
            kind: 'user',
            text,
          }
          : null,
        incomplete: false,
      });
    }
    completedSections++;
    current = undefined;
  };

  const scan = scanRawLinesFromFd(fd, {
    startOffset,
    fileSize,
    maxWindowBytes: opts.maxWindowBytes,
    maxLineBytes: opts.maxLineBytes,
    includeTrailingPartial: opts.includeTrailingPartial,
    canStopAtWindowLimit: () => completedSections > 0 || !current || current.oversized,
    onLine: (rawLine, lineStart, lineEnd) => {
      const m = SECTION_HEADING_RE.exec(rawLine);
      if (m) {
        flush(lineStart);
        current = { start: lineStart, headingTs: m[1]!, bodyLines: [], bodyBytes: 0, oversized: false };
        return;
      }
      if (!current || current.oversized) return;
      current.bodyBytes += lineEnd - lineStart;
      if (current.bodyBytes > opts.maxLineBytes) {
        markCurrentOversized();
        logger.warn(`[doubao-transcript] skipping oversized assignment section at ${path}:${current.start}`);
        return;
      }
      current.bodyLines.push(`${rawLine}\n`);
    },
    onOversizedLine: (lineStart, _lineEnd, rawBytes) => {
      logger.warn(`[doubao-transcript] skipping oversized assignment line (${rawBytes} bytes) at ${path}:${lineStart}`);
      if (current) markCurrentOversized();
    },
  });

  if (scan.truncatedByWindow || scan.oversizedTruncatedMidLine) {
    if (current && !current.oversized && !scan.oversizedTruncatedMidLine) {
      return {
        sections,
        windowEnd: current.start,
        pendingTail: '',
        truncatedByWindow: true,
        hadOversizedLine: scan.hadOversizedLine,
        ...(oversizedSectionStart !== undefined ? { oversizedSectionStart } : {}),
      };
    }
    return {
      sections,
      windowEnd: scan.newOffset,
      pendingTail: '',
      truncatedByWindow: true,
      hadOversizedLine: scan.hadOversizedLine,
      ...(oversizedSectionStart !== undefined ? { oversizedSectionStart } : {}),
    };
  }

  if (current && !current.oversized) {
    const bodyText = current.bodyLines.join('');
    if (bodyText.trim() === '') {
      sections.push({ start: current.start, end: scan.newOffset, event: null, incomplete: true });
    } else {
      flush(scan.newOffset);
    }
  }
  return {
    sections,
    windowEnd: scan.newOffset,
    pendingTail: scan.pendingTail,
    truncatedByWindow: false,
    hadOversizedLine: scan.hadOversizedLine,
    ...(oversizedSectionStart !== undefined ? { oversizedSectionStart } : {}),
  };
}

/** Corroborate a live process marker against an exact previously attributed
 * native record. Markdown headings and user-authored envelope tags alone are
 * never proof of ownership. Legacy journals without proof fail closed. */
export function doubaoLiveUser(path: string,
  proof?: { uuid: string; hash: string; timestampMs: number }): (CodexBridgeEvent & { assignmentOffset: number }) | undefined {
  if (!proof || typeof proof.uuid !== 'string' || !/^[a-f0-9]{64}$/.test(proof.hash) || !Number.isFinite(proof.timestampMs)) return;
  const assignment = join(dirname(path), ASSIGNMENT_FILE);
  // The proof UUID is the exact heading byte offset. Seek there instead of
  // rejecting the whole long-lived session at an aggregate-size threshold;
  // only the claimed latest section needs to be read and validated.
  const prefix = `${assignment}:`;
  if (!proof.uuid.startsWith(prefix)) return;
  const rawOffset = proof.uuid.slice(prefix.length);
  if (!/^\d+$/.test(rawOffset)) return;
  const offset = Number(rawOffset);
  if (!Number.isSafeInteger(offset) || offset < 0) return;
  const opened = openRegularFileNoFollow(assignment);
  if (!opened) return;
  const { fd, stat } = opened;
  try {
    if (offset >= stat.size || stat.size - offset > DOUBAO_EXPORT_MAX_ROW_BYTES) return;
    const parsed = parseAssignmentFromFd(fd, assignment, offset, stat.size, {
      maxWindowBytes: DOUBAO_EXPORT_MAX_ROW_BYTES,
      maxLineBytes: DOUBAO_EXPORT_MAX_ROW_BYTES,
    });
    if (parsed.pendingTail || parsed.truncatedByWindow || parsed.hadOversizedLine
      || parsed.windowEnd !== stat.size) return;
    const latest = parsed.sections.at(-1);
    // An exact previously attributed native record also covers opening/solo
    // prompts, which intentionally have no message_location envelope. Reject
    // any successor section or malformed/trailing bytes around the target.
    return parsed.sections.length === 1 && latest?.event && !latest.incomplete
      && latest.event.uuid === proof.uuid
      && latest.event.timestampMs === proof.timestampMs
      && createHash('sha256').update(latest.event.text).digest('hex') === proof.hash
      ? { ...latest.event, assignmentOffset: parsed.windowEnd } : undefined;
  } catch { return; }
  finally { closeSync(fd); }
}

export interface DoubaoExportFrontier {
  sessionId: string;
  assignmentHash: string;
  queryCount: number;
  queryHistoryHash: string;
  targetQueryHash: string;
  index: number;
}

/** Export has no message ids. Only a complete, unchanged assignment history
 * plus the exact attributed section can prove an occurrence (including repeats).
 * Read the history in bounded chunks and retain only its rolling digest, never
 * every historical prompt. */
export function doubaoExportFrontier(path: string, turn: CodexPendingTurn,
  onQuery?: (text: string) => void): DoubaoExportFrontier | undefined {
  // Local turns are synthesized from an admitted assignment user event. Its
  // UUID is retained in the turn ID, and its full text/time remain on the turn.
  const localInput = turn.isLocal && turn.turnId.startsWith('codex-local-')
    && typeof turn.userText === 'string' && turn.transcriptStartTimeMs !== undefined;
  const proof = turn.nativeUserProof ?? (localInput ? {
    uuid: turn.turnId.slice('codex-local-'.length),
    hash: createHash('sha256').update(turn.userText!).digest('hex'),
    timestampMs: turn.transcriptStartTimeMs!,
  } : undefined);
  const markHash = turn.wholeInputHash ?? (localInput ? wholeInputHash(turn.userText!) : undefined);
  const sessionId = /[/\\]\.sessions[/\\](\d{10,24})[/\\]agents[/\\]/.exec(path)?.[1];
  if (!sessionId || !proof || !markHash) return;
  // A deferred catalog can change what the worker writes after the logical
  // prompt is marked. When available, require the entire submitted input so
  // a stale copy of the unwrapped prompt cannot claim this reply.
  const inputHash = !turn.isLocal && turn.submittedInputText
    ? wholeInputHash(turn.submittedInputText) : markHash;
  const assignment = join(dirname(path), ASSIGNMENT_FILE);
  const opened = openRegularFileNoFollow(assignment);
  if (!opened) return;
  const { fd, stat } = opened;
  try {
    if (stat.size > DOUBAO_EXPORT_MAX_FILE_BYTES) return;
    const assignmentHash = createHash('sha256');
    const history = new DoubaoQueryHistory();
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    let current: { start: number; headingTs: string; bodyLines: string[]; bodyBytes: number } | undefined;
    let target: { index: number; text: string; timestampMs: number } | undefined;
    let invalid = false;
    let byteCursor = 0;
    let totalBytesRead = 0;
    let preambleBytes = 0;
    let sawBytes = false;
    let lastByte = -1;

    const flush = (): void => {
      if (!current) return;
      const text = current.bodyLines.join('').replace(/\n+$/, '');
      const timestampMs = parseHeadingTimestamp(current.headingTs);
      if (!text.trim()) invalid = true;
      else {
        const entry = history.add(text);
        onQuery?.(text);
        const uuid = `${assignment}:${current.start}`;
        if (uuid === proof.uuid) {
          if (target) invalid = true;
          target = { index: entry.index, text, timestampMs };
        }
      }
      current = undefined;
    };
    const onLine = (bytes: Buffer, lineStart: number): void => {
      const rawLine = utf8.decode(bytes);
      const m = SECTION_HEADING_RE.exec(rawLine);
      if (m) {
        flush();
        current = { start: lineStart, headingTs: m[1]!, bodyLines: [], bodyBytes: 0 };
        return;
      }
      if (!current) {
        preambleBytes += bytes.length + 1;
        if (preambleBytes > DOUBAO_EXPORT_MAX_PREAMBLE_BYTES) throw new Error('doubao_assignment_preamble_too_large');
        return;
      }
      current.bodyBytes += bytes.length + 1;
      if (current.bodyBytes > DOUBAO_EXPORT_MAX_ROW_BYTES) throw new Error('doubao_assignment_row_too_large');
      current.bodyLines.push(`${rawLine}\n`);
    };

    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const buf = Buffer.alloc(DOUBAO_SCAN_CHUNK_BYTES);
    for (;;) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      totalBytesRead += bytesRead;
      if (totalBytesRead > DOUBAO_EXPORT_MAX_FILE_BYTES) throw new Error('doubao_assignment_file_too_large');
      const chunk = buf.subarray(0, bytesRead);
      sawBytes = true;
      lastByte = chunk.at(-1)!;
      assignmentHash.update(chunk);
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf(0x0a, start);
        if (newline < 0) break;
        const part = chunk.subarray(start, newline);
        const line = pending.length === 0 ? part : Buffer.concat([...pending, part], pendingBytes + part.length);
        onLine(line, byteCursor);
        byteCursor += line.length + 1;
        pending = [];
        pendingBytes = 0;
        start = newline + 1;
      }
      const part = chunk.subarray(start);
      if (part.length > 0) {
        pendingBytes += part.length;
        if (pendingBytes > DOUBAO_EXPORT_MAX_ROW_BYTES) throw new Error('doubao_assignment_row_too_large');
        pending.push(Buffer.from(part));
      }
    }
    // A non-newline tail may be a torn write, never a complete proof.
    if (!sawBytes || lastByte !== 0x0a || pendingBytes !== 0) return;
    if (current?.bodyLines.length === 0) return;
    if (current) flush();
    if (invalid || !target || history.count === 0) return;
    const user = target.text;
    // The first write appends the adapter's capture block AFTER the queue mark.
    // Keep raw native proof/query equality; tolerate only an exact round-trip
    // through that same adapter, never arbitrary suffixes or prefix matching.
    const capture = /\n\n<botmux_routing>\nbotmux_input_id: ([a-f0-9]{32})\n<\/botmux_routing>$/.exec(user);
    const markedInput = capture ? user.slice(0, capture.index) : undefined;
    const matchesMark = wholeInputHash(user) === inputHash
      || capture && markedInput !== undefined
      && doubaoContentWithCaptureId(markedInput, capture[1]!) === user
      && wholeInputHash(markedInput) === inputHash;
    if (target.timestampMs !== proof.timestampMs
      || createHash('sha256').update(user).digest('hex') !== proof.hash
      || !matchesMark) return;
    return {
      sessionId,
      index: target.index,
      queryCount: history.count,
      queryHistoryHash: history.digest(),
      targetQueryHash: wholeInputHash(user),
      assignmentHash: assignmentHash.digest('hex'),
    };
  } catch { return; }
  finally { closeSync(fd); }
}

export function doubaoExportAnswer(frontier: DoubaoExportFrontier, exported: unknown): string | undefined {
  if (isDoubaoExportSnapshot(exported)) {
    if (exported.queryCount !== frontier.queryCount
      || exported.queryHistoryHash !== frontier.queryHistoryHash
      || exported.targetQueryHash !== frontier.targetQueryHash) return;
    return exported.targetResponse?.trim() ? exported.targetResponse : undefined;
  }
  if (!Array.isArray(exported) || exported.length !== frontier.queryCount) return;
  const history = new DoubaoQueryHistory();
  let response: string | undefined;
  for (const row of exported) {
    if (!row || typeof row.query !== 'string' || typeof row.response !== 'string') return;
    const current = history.add(row.query);
    if (current.index === frontier.index) {
      if (current.hash !== frontier.targetQueryHash) return;
      response = row.response;
    }
  }
  if (history.digest() !== frontier.queryHistoryHash) return;
  return typeof response === 'string' && response.trim() ? response : undefined;
}

/** One status paragraph Doubao writes into an export `response` per tool call:
 *  a single line in one of the shapes observed in 2.39–2.41.1 (#5225, #828). A bare
 *  已…/正在… prefix is not enough: answers often open with 已修复… or 已完成…,
 *  so only these shapes count, and never a line ending like a sentence.
 *
 *  The Read status is a bare constant whose exact wording is rendered by the
 *  export layer and has varied across server copies/read shapes: a whole-file
 *  read is stably `读取文件内容`; ranged reads have been observed as
 *  `读取文件片段` (2.41.1 early history) and `读取文件指定内容` /
 *  `读取文件部分内容` / `读取文件指定范围内容` (2026-12-23). Every observed
 *  constant is listed whole, never as a broad 读取… prefix. */
const DOUBAO_EXPORT_TOOL_STATUS_RE = new RegExp('^(?:'
  + '已使用相关工具'
  + '|已读取 [^\\n]{1,300} 技能'
  + '|已获取[^\\s。！？.!?]{1,30}'
  + '|搜索 \\d+ 个关键词，参考 \\d+ 篇资料'
  + '|搜索相关工具'
  + '|已切换到设备 · [^\\n]{1,200}'
  + '|已查找文件(?:内容)? [^\\n]{1,300} in [^\\n]{1,300}'
  + '|(?:已|正在)阅读内容: [^\\n]{1,300}'
  + '|读取文件内容'
  + '|读取文件片段'
  + '|读取文件指定内容'
  + '|读取文件部分内容'
  + '|读取文件指定范围内容'
  // File-operation blocks render `<Verb> file <basename>` with NOTHING after
  // the name (same operation_type→verb table 2 Write / 3 Edit / 5 Replace in
  // the 2.41.1 chat bundle; Write/Edit confirmed in exports). The renderer
  // takes `file_name || path.split(/[\\/]/).pop()`, so the tail is a basename
  // with no `/` or `\\` separator. It is also a single path token: whitespace
  // or clause punctuation means the line is prose continuation, not a bare
  // status, so it must not match. File names containing spaces are proven by
  // the exact args-derived anchor instead.
  + '|(?:Write|Edit|Replace) file [^\\s。！？!?，；：、,;/\\\\]{1,200}'
  + ')$', 'u');
const SENTENCE_END_RE = /[。！？!?]$/u;
const ASCII_DOT_END_RE = /\.$/u;
// The file-search shapes name a directory after ` in `. The directory may be
// the current/parent directory (`.`, `..`, `…/.`, `…/..`), whose tail is a
// dot even though it is a path, not an English sentence terminator.
const DOUBAO_FILE_SEARCH_TAIL_RE = /^已查找文件(?:内容)? [^\n]{1,300} in ([^\n]{1,300})$/u;
const DOT_DIRECTORY_TAIL_RE = /(?:^|\/)\.{1,2}$/u;

/** True when a paragraph that otherwise matches a status shape ends like a
 *  finished sentence and must therefore be kept as answer text. The two broad
 *  `… in <path>` / `阅读内容: <target>` tails accept any character, so an ASCII
 *  period is a sentence terminator; only a literal dot-directory file-search
 *  tail is exempt. */
function statusParagraphEndsLikeSentence(paragraph: string): boolean {
  const trimmed = paragraph.trimEnd();
  if (SENTENCE_END_RE.test(trimmed)) return true;
  if (!ASCII_DOT_END_RE.test(trimmed)) return false;
  const tail = DOUBAO_FILE_SEARCH_TAIL_RE.exec(trimmed)?.[1];
  return tail === undefined || !DOT_DIRECTORY_TAIL_RE.test(tail);
}

/** Match the status and its sentence guard against the same trimmed view. The
 *  original paragraph/offset is retained separately for the returned suffix. */
function matchesDoubaoExportToolStatus(paragraph: string): boolean {
  const trimmed = paragraph.trimEnd();
  return DOUBAO_EXPORT_TOOL_STATUS_RE.test(trimmed) && !statusParagraphEndsLikeSentence(trimmed);
}

/** Normalise the caller-supplied observed descriptions into a bounded,
 *  de-duplicated-by-value anchor set for whole-paragraph membership, plus the
 *  number of valid entries. The count keeps multiplicity: distinct call ids may
 *  carry the same description and the export writes one paragraph per call, so
 *  the restart fallback (count unknown) must bound the strip by that count rather
 *  than the size of the value set. */
function normaliseExportDescriptions(descriptions: readonly string[] | undefined): {
  anchors: Set<string>;
  count: number;
} {
  const anchors = new Set<string>();
  let count = 0;
  if (!descriptions) return { anchors, count };
  for (const candidate of descriptions) {
    const description = normaliseDoubaoToolDescription(candidate);
    if (description) {
      anchors.add(description);
      count++;
    }
  }
  return { anchors, count };
}

/** Whether a leading paragraph is exactly one observed tool description. The
 *  match is whole-paragraph after trimming (never a prefix/substring), so a
 *  real answer paragraph that merely starts with the same text is not accepted
 *  unless it is the whole paragraph. The sentence-end heuristic deliberately
 *  does NOT apply: the description was observed verbatim in the trajectory. */
function paragraphMatchesObservedDescription(paragraph: string, anchors: ReadonlySet<string>): boolean {
  if (anchors.size === 0) return false;
  const trimmed = paragraph.trim();
  return trimmed.length > 0 && trimmed.length <= DOUBAO_TOOL_DESCRIPTION_MAX_CHARS && anchors.has(trimmed);
}

function paragraphMatchesObservedAnchor(paragraph: string, anchor: string | undefined): boolean {
  if (!anchor) return false;
  const trimmed = paragraph.trim();
  return trimmed.length > 0 && trimmed.length <= DOUBAO_TOOL_DESCRIPTION_MAX_CHARS && trimmed === anchor;
}

interface DoubaoExportParagraph {
  text: string;
  /** Exact source start, retained so the answer suffix is never reconstructed. */
  start: number;
}

/** Split only for matching; every paragraph retains its exact source offset so
 *  returning the suffix never rejoins or normalises the answer's whitespace. */
function doubaoExportParagraphs(response: string): DoubaoExportParagraph[] {
  const paragraphs: DoubaoExportParagraph[] = [];
  const separator = /\n\n+/g;
  let start = 0;
  for (let match = separator.exec(response); match; match = separator.exec(response)) {
    paragraphs.push({ text: response.slice(start, match.index), start });
    start = match.index + match[0].length;
  }
  paragraphs.push({ text: response.slice(start), start });
  return paragraphs;
}

/** Align every locally observed call with one consecutive export paragraph.
 *  No unknown paragraph is ever skipped: without an export-side boundary, a
 *  later anchor alone cannot distinguish remote narration from a real answer
 *  that quotes the same tool text. */
function stripAlignedDoubaoExportToolStatus(
  response: string,
  calls: readonly DoubaoExportJournalCall[],
): string {
  const ordered: DoubaoExportJournalCall[] = [];
  for (const candidate of calls) {
    const call = normaliseDoubaoExportCall(candidate);
    if (!call) return response;
    ordered.push(call);
  }
  const paragraphs = doubaoExportParagraphs(response);
  for (let index = 0; index < ordered.length; index++) {
    const paragraph = paragraphs[index];
    if (!paragraph) return response;
    const exactAnchor = ordered[index]!.description ?? ordered[index]!.anchor;
    const exact = paragraphMatchesObservedAnchor(paragraph.text, exactAnchor);
    // Exact evidence is mandatory when available. A different fixed status may
    // be an unrecorded remote call and must not consume this call's slot.
    const fixed = !exactAnchor && matchesDoubaoExportToolStatus(paragraph.text);
    if (!exact && !fixed) return response;
  }

  const remainder = paragraphs[ordered.length];
  if (!remainder) return response;
  // A recognizable status at the answer boundary proves that the local call
  // sequence and export prefix disagree (for example an unrecorded remote call
  // consumed a sequence slot). Never emit a partially stripped process tail.
  if (matchesDoubaoExportToolStatus(remainder.text)
    || ordered.some(call => paragraphMatchesObservedAnchor(
      remainder.text, call.description ?? call.anchor))) return response;
  const rest = response.slice(remainder.start);
  return rest.trim() ? rest : response;
}

/** Doubao CLI 2.39/2.40 `--export` joins one status paragraph per tool call of
 *  the turn in front of the final answer, separated by blank lines (#5225).
 *  2.41.1 instead writes each tool call's `arguments.description` verbatim as
 *  the paragraph. Remove exactly the leading status paragraphs the turn
 *  accounts for, where each paragraph is proven either by an exact observed
 *  description or by one of the fixed 2.39/2.40 status shapes. Every removed
 *  paragraph must validate and the answer after them must be non-empty;
 *  otherwise the response is returned unchanged, so an unknown format or a CLI
 *  version that no longer writes these lines never loses answer text.
 *
 *  `toolCalls` keeps the legacy contract (0/non-integer → no stripping unless
 *  `descriptions` are supplied). `descriptions` optionally carries the turn's
 *  ordered observed tool descriptions (DoubaoTurnTools.descriptions).
 *
 *  The optional `orderedCalls` retains every call position, including calls
 *  without a description. It validates exactly one consecutive paragraph per
 *  call and never skips unknown remote output or narration. Count/sequence
 *  disagreement, an unproven paragraph, a recognizable tool status at the
 *  answer boundary, or an empty remainder all fail closed. */
export function stripDoubaoExportToolStatus(
  response: string,
  toolCalls: number,
  descriptions?: readonly string[],
  orderedCalls?: readonly DoubaoExportJournalCall[],
): string {
  const { anchors, count: descriptionCount } = normaliseExportDescriptions(descriptions);
  const hasCount = Number.isSafeInteger(toolCalls) && toolCalls > 0;
  if (orderedCalls && orderedCalls.length > 0) {
    if (hasCount && toolCalls !== orderedCalls.length) return response;
    return stripAlignedDoubaoExportToolStatus(response, orderedCalls);
  }
  if (!hasCount && descriptionCount === 0) return response;
  // With a live count, strip exactly that many paragraphs (the legacy all-or-
  // nothing contract). After a worker restart only restored descriptions exist
  // and the count is 0, so their per-call number bounds the strip (equal
  // descriptions from distinct calls still count separately).
  const paragraphsToCheck = hasCount ? toolCalls : descriptionCount;
  if (paragraphsToCheck <= 0) return response;
  let rest = response;
  for (let i = 0; i < paragraphsToCheck; i++) {
    const cut = rest.indexOf('\n\n');
    const paragraph = cut < 0 ? rest : rest.slice(0, cut);
    const exactDescription = paragraphMatchesObservedDescription(paragraph, anchors);
    const legacyStatus = cut >= 0 && matchesDoubaoExportToolStatus(paragraph);
    if (cut < 0 || (!exactDescription && !legacyStatus)) return response;
    rest = rest.slice(cut + 2).replace(/^\n+/, '');
  }
  return rest.trim() ? rest : response;
}

/** One parsed trajectory row: a bridge event, or the whitespace-normalised
 *  text of a `role:user` row (a request boundary, never emitted itself). */
interface ParsedTrajectoryEvent {
  event?: CodexBridgeEvent;
  userRow?: string;
  /** An opaque oversized JSONL record. Its role is unknowable under the memory
   *  cap, so it is a pairing barrier rather than a silently discarded row. */
  oversized?: true;
  start: number;
}

/** How long a request row of an input botmux is waiting for may hold the
 *  trajectory frontier until its assignment section is parsed. */
const PARKED_USER_ROW_MAX_MS = 120_000;
/** How long a section that arrived without its request row is held back,
 *  in a session whose requests do get such rows, before pairing by K. */
const SECTION_ROW_WAIT_MS = 3_000;
const STARTED_REQUESTS_KEPT = 32;
const requestDigest = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** Close queue-owned turns without inventing answer text once an oversized
 *  native record makes occurrence attribution unknowable. Stable synthetic ids
 *  keep a re-read barrier from aborting the same native occurrence twice. */
function oversizedTurnAborts(path: string, start: number, nowMs: number, count: number): CodexBridgeEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    uuid: `${path}:${start}:oversized-abort-${index}`,
    timestampMs: nowMs,
    kind: 'turn_aborted' as const,
    text: '',
    terminalStatus: 'ambiguous' as const,
    terminalErrorCode: 'doubao_oversized_transcript_record',
    terminalErrorSummary: 'Oversized Doubao transcript record made turn attribution unsafe.',
  }));
}

const normaliseRequestText = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Upper bound for a recorded tool-call `description`. Doubao 2.41.1 writes
 *  the field verbatim into an export status paragraph; a bounded value keeps the
 *  exact-match anchor and the in-memory state bounded. Longer descriptions are
 *  not used for stripping (the strip then fails closed). */
export const DOUBAO_TOOL_DESCRIPTION_MAX_CHARS = 2_000;

/** Validate a raw `tool_calls[].function.arguments.description` value: a
 *  non-empty string after trimming, within the length cap. Returns the trimmed
 *  description, or undefined when the value cannot be an exact anchor. */
export function normaliseDoubaoToolDescription(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const description = value.trim();
  if (!description || description.length > DOUBAO_TOOL_DESCRIPTION_MAX_CHARS) return undefined;
  return description;
}

/** Sanitize one durable/live export call without dropping its sequence slot.
 *  A verbatim description is the export's preferred text; derived anchors are
 *  only for description-less calls. Old {id, description?} rows remain valid. */
function normaliseDoubaoExportCall(
  candidate: DoubaoExportJournalCall | null | undefined,
): DoubaoExportJournalCall | undefined {
  if (!candidate || typeof candidate !== 'object'
    || typeof candidate.id !== 'string' || !candidate.id) return;
  const description = normaliseDoubaoToolDescription(candidate.description);
  const anchor = description ? undefined : normaliseDoubaoToolDescription(candidate.anchor);
  return {
    id: candidate.id,
    ...(description ? { description } : {}),
    ...(anchor ? { anchor } : {}),
    ...(!description && !anchor && candidate.awaitingDeviceName === true
      ? { awaitingDeviceName: true as const } : {}),
  };
}

/** Parse a trajectory tool argument payload without the CoT preview truncation. */
function parseDoubaoToolArguments(argumentsValue: unknown): Record<string, unknown> | undefined {
  let parsed: unknown = argumentsValue;
  if (typeof argumentsValue === 'string') {
    try { parsed = JSON.parse(argumentsValue); } catch { return undefined; }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : undefined;
}

function doubaoExportAnchorComponent(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\r\n]/.test(value);
}

/** Basename the export's file-operation status appends (`Write file <name>`).
 *  The renderer uses the block file name or the path tail split on either
 *  separator, so derive the same portable tail. */
function doubaoExportFileBaseName(value: unknown): string | undefined {
  if (!doubaoExportAnchorComponent(value)) return undefined;
  const base = String(value).split(/[\\/]/u).pop()?.trim();
  return base || undefined;
}

/** Unwrap a deferred tool call (`execute_defer_tool`) to its real tool name
 *  and params. Doubao 2.41.1 loads NotebookEdit this way. */
function doubaoDeferredTool(args: Record<string, unknown>): { name: string; params: Record<string, unknown> } | undefined {
  if (typeof args.toolName !== 'string' || !args.toolName) return undefined;
  let params = args.params;
  if (typeof params === 'string') {
    try { params = JSON.parse(params); } catch { return undefined; }
  }
  return params && typeof params === 'object' && !Array.isArray(params)
    ? { name: args.toolName, params: params as Record<string, unknown> }
    : { name: args.toolName, params: {} };
}

/** Read the verbatim description and, when absent, construct the deterministic
 *  export text of a known built-in. Parse full arguments once before the CoT
 *  preview truncation; unknown/multiline shapes remain anchor-less.
 *
 *  Bare constants (the several Read wordings, `已使用相关工具`,
 *  `搜索相关工具`) are NOT anchored here: the export layer renders them under
 *  server-copy variants and a single hard anchor would suppress the strict
 *  fixed-shape fallback for the others. They are proven by
 *  DOUBAO_EXPORT_TOOL_STATUS_RE instead. Anchors are reserved for variable
 *  shapes whose exact text only the arguments/result can determine. */
function extractDoubaoToolExportMetadata(
  name: string,
  argumentsValue: unknown,
): { description?: string; anchor?: string } {
  const args = parseDoubaoToolArguments(argumentsValue);
  if (!args) return {};
  // TaskCreate's schema `description` is the task body, not the export label
  // (its export paragraph is the bare constant `已使用相关工具`). Drop it before
  // the verbatim-description rule so the task body is never used as an anchor;
  // the constant regex proves the paragraph.
  if (name === 'TaskCreate') return {};
  // NotebookEdit reaches the transcript wrapped in execute_defer_tool; derive
  // the same `Write file <basename>` status the export writes. Other deferred
  // tools fall through to the ordinary description/anchor rules.
  if (name === 'execute_defer_tool') {
    const deferred = doubaoDeferredTool(args);
    if (deferred?.name === 'NotebookEdit') {
      const notebookBase = doubaoExportFileBaseName(deferred.params.notebook_path);
      if (notebookBase) return { anchor: `Write file ${notebookBase}` };
    }
  }
  const description = normaliseDoubaoToolDescription(args.description);
  if (description) return { description };
  // An explicitly present but invalid/overlong description is still what the
  // CLI may export verbatim. Never reinterpret that call as description-less
  // and manufacture a different built-in anchor for it.
  if (Object.prototype.hasOwnProperty.call(args, 'description')) return {};
  let anchor: string | undefined;
  if (name === 'web_fetch' && doubaoExportAnchorComponent(args.url)) {
    anchor = `已阅读内容: ${args.url}`;
  } else if ((name === 'Grep' || name === 'Glob')
    && doubaoExportAnchorComponent(args.pattern) && doubaoExportAnchorComponent(args.path)) {
    anchor = name === 'Grep'
      ? `已查找文件内容 "${args.pattern}" in ${args.path}`
      : `已查找文件 "${args.pattern}" in ${args.path}`;
  } else if (name === 'Write' || name === 'Edit') {
    const fileBase = doubaoExportFileBaseName(args.file_path);
    if (fileBase) anchor = `${name} file ${fileBase}`;
  }
  const normalisedAnchor = normaliseDoubaoToolDescription(anchor);
  return normalisedAnchor ? { anchor: normalisedAnchor } : {};
}

/** manage_environment alone cannot construct its status from call arguments:
 *  the precise display name is returned later in the matching tool_result. */
function extractDoubaoDeviceExportAnchor(result: string): string | undefined {
  try {
    const parsed = JSON.parse(result) as { data?: { current?: { device_name?: unknown } } };
    const deviceName = parsed?.data?.current?.device_name;
    return doubaoExportAnchorComponent(deviceName)
      ? normaliseDoubaoToolDescription(`已切换到设备 · ${deviceName}`) : undefined;
  } catch { return; }
}

function userRowText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
    ? (part as { text: string }).text : '')).join('\n');
}

/** Whether a `role:user` row opens the request whose section text is `request`.
 *  The row may wrap the request in extra context, never the other way round. */
function userRowOpens(row: string, request: string): boolean {
  return !!request && (row === request || row.includes(request));
}

function sanitiseNonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

interface SanitisedDrainState {
  exportOnly: boolean;
  assignmentOffset: number;
  trajectoryOffset: number;
  assignmentFileIdentity?: string;
  trajectoryFileIdentity?: string;
  pairingBlocked: boolean;
  skipTrajectoryTail: boolean;
  parkedUserRow?: NonNullable<DoubaoBridgeDrainState['parkedUserRow']>;
  userRowsMatch: boolean;
  sectionRowWait?: NonNullable<DoubaoBridgeDrainState['sectionRowWait']>;
  startedRequests: string[];
}

function sanitiseDrainState(raw: unknown, nowMs: number): SanitisedDrainState {
  const prev = raw && typeof raw === 'object' ? raw as Partial<DoubaoBridgeDrainState> : undefined;
  const assignmentOffset = sanitiseNonNegInt(prev?.assignmentOffset);
  const trajectoryOffset = sanitiseNonNegInt(prev?.trajectoryOffset);
  const assignmentFileIdentity = typeof prev?.assignmentFileIdentity === 'string' && prev.assignmentFileIdentity.length > 0
    ? prev.assignmentFileIdentity : undefined;
  const trajectoryFileIdentity = typeof prev?.trajectoryFileIdentity === 'string' && prev.trajectoryFileIdentity.length > 0
    ? prev.trajectoryFileIdentity : undefined;
  const startedRequests = Array.isArray(prev?.startedRequests)
    ? prev.startedRequests.filter((item): item is string => typeof item === 'string' && item.length > 0)
      .slice(-STARTED_REQUESTS_KEPT)
    : [];

  let parkedUserRow: NonNullable<DoubaoBridgeDrainState['parkedUserRow']> | undefined;
  const rawParked = prev?.parkedUserRow;
  if (rawParked && typeof rawParked === 'object'
    && typeof rawParked.offset === 'number' && Number.isSafeInteger(rawParked.offset) && rawParked.offset >= 0
    && typeof rawParked.sinceMs === 'number' && Number.isFinite(rawParked.sinceMs)) {
    const sinceMs = rawParked.sinceMs > nowMs ? nowMs : rawParked.sinceMs;
    const turnId = typeof rawParked.turnId === 'string' && rawParked.turnId.length > 0 ? rawParked.turnId : undefined;
    const dispatchAttempt = typeof rawParked.dispatchAttempt === 'number'
      && Number.isSafeInteger(rawParked.dispatchAttempt) && rawParked.dispatchAttempt >= 0
      ? rawParked.dispatchAttempt : undefined;
    parkedUserRow = {
      offset: rawParked.offset,
      sinceMs,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    };
  }

  let sectionRowWait: NonNullable<DoubaoBridgeDrainState['sectionRowWait']> | undefined;
  const rawWait = prev?.sectionRowWait;
  if (rawWait && typeof rawWait === 'object'
    && typeof rawWait.assignmentOffset === 'number'
    && Number.isSafeInteger(rawWait.assignmentOffset) && rawWait.assignmentOffset >= 0
    && typeof rawWait.sinceMs === 'number' && Number.isFinite(rawWait.sinceMs)) {
    const sinceMs = rawWait.sinceMs > nowMs ? nowMs : rawWait.sinceMs;
    sectionRowWait = { assignmentOffset: rawWait.assignmentOffset, sinceMs };
  }

  return {
    exportOnly: prev?.exportOnly === true,
    assignmentOffset,
    trajectoryOffset,
    assignmentFileIdentity,
    trajectoryFileIdentity,
    pairingBlocked: prev?.pairingBlocked === true,
    skipTrajectoryTail: prev?.skipTrajectoryTail === true,
    parkedUserRow,
    userRowsMatch: prev?.userRowsMatch === true,
    sectionRowWait,
    startedRequests,
  };
}

function parseTrajectoryLine(path: string, line: string, lineStart: number): CodexBridgeEvent | { userRow: string } | null {
  let obj: any;
  try { obj = JSON.parse(line); } catch { return null; }
  if (obj?.role === 'user') {
    const text = normaliseRequestText(userRowText(obj.content));
    return text ? { userRow: text } : null;
  }
  const base = { uuid: `${path}:${lineStart}`, timestampMs: Date.now(), text: '' };
  if (obj?.role === 'tool') {
    if (typeof obj.tool_call_id !== 'string' || !obj.tool_call_id || typeof obj.content !== 'string') return null;
    const result = obj.content;
    const toolExportAnchor = extractDoubaoDeviceExportAnchor(result);
    return { ...base, kind: 'cot', progressCursor: { jsonlPath: path, offset: lineStart }, cotEntries: [{
      kind: 'tool_result', id: obj.tool_call_id,
      result: result.length > 800 ? `${result.slice(0, 800)}…` : result,
      ...(toolExportAnchor ? { toolExportAnchor } : {}),
    }] };
  }
  if (obj?.role !== 'assistant') return null;
  const content = typeof obj.content === 'string' ? obj.content : '';
  // Mid-turn narration: the model narrates a tool call on the same record.
  // CoCo keys this off finish_reason:'tool_calls'; doubao lacks finish_reason,
  // but the presence of a non-empty tool_calls array is the same edge.
  if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
    const cotEntries: CodexCotEntry[] = [];
    for (const call of obj.tool_calls) {
      if (typeof call?.id !== 'string' || !call.id
        || typeof call.function?.name !== 'string' || !call.function.name) continue;
      const input = call.function.arguments;
      const args = typeof input === 'string' ? input
        : input && typeof input === 'object' ? JSON.stringify(input) : '';
      const subject = boundSubjectForTransport(subjectFromArgsString(args));
      // Extract from the FULL arguments before the 600-char CoT truncation:
      // description often trails the (long) command field.
      const { description: toolDescription, anchor: toolExportAnchor } =
        extractDoubaoToolExportMetadata(call.function.name, input);
      cotEntries.push({
        kind: 'tool_call', id: call.id, name: call.function.name,
        args: args.length > 600 ? `${args.slice(0, 600)}…` : args,
        ...(subject ? { subject } : {}),
        ...(toolDescription ? { toolDescription } : {}),
        ...(toolExportAnchor ? { toolExportAnchor } : {}),
      });
    }
    return cotEntries.length ? { ...base, kind: 'cot', progressCursor: { jsonlPath: path, offset: lineStart }, cotEntries } : null;
  }
  if (!content.trim()) return null;
  return { ...base, kind: 'assistant_final', text: content };
}

/** Incrementally drain BOTH native logs for a bound session.
 *  `path` is the trajectory.jsonl path (what locate resolves); assignment.md
 *  is its sibling.
 *
 *  Cross-file ordering: assignment.md appends the user section at SUBMIT time,
 *  trajectory.jsonl appends the terminal answer at COMPLETION time, and the
 *  shared 1s poll can observe both in one window — including the previous
 *  turn's final landing together with the next turn's prompt. The queue pairs
 *  an assistant_final onto whatever turn is collecting, so emitting the new
 *  user section before that final would start the new turn first, misattribute
 *  the old answer to it (and HOL-drop the old turn).
 *
 *  The boundary can NOT be inferred from the two files' increments: a turn
 *  can be retired WITHOUT any trajectory record (Esc interrupt — doubao writes
 *  nothing after `Stopped`), and on resume the reader attaches over
 *  assignment.md history whose turns the queue no longer holds. A counter
 *  derived from file bytes would over-count in both shapes forever. The worker
 *  therefore passes `ctx.openTurns`: the number of turns the attribution queue
 *  currently holds as STARTED with no terminal — the only component that knows
 *  the real turn lifecycle. With K = openTurns:
 *    1. the first K finals in the window close those previously-started turns
 *       and are emitted FIRST (before any prompt section that could steal them);
 *    2. remaining prompt→final pairs fully inside the window alternate
 *       user→final, so a sub-second turn pairs with zero extra ticks — simply
 *       reversing to finals-first would strand these;
 *    3. trailing prompt sections with no final in the window are emitted after
 *       the closing finals (they then start the next turns); any final beyond
 *       K + the paired prompts has no owner and is not emitted.
 *  When openTurns is omitted (standalone use) K = 0: every final must pair
 *  with a prompt in the same or a later window.
 *
 *  Request rows. When trajectory.jsonl opens a request with a `role:user` row
 *  carrying that request's text, the ordering question above has a direct
 *  answer inside the window that holds both: rows before the request's row
 *  belong to earlier work, rows after it to the request. That matters when no
 *  turn is open, e.g. a request Doubao held in its own send queue and sent
 *  right after other work ended with a content-only row — pairing "first
 *  ownerless row ↔ first pending section" would hand that row to the request.
 *  So a pending section whose own row is further on in the window starts at
 *  that row, and the ownerless rows before it stay unattributed; a section
 *  with no matching row in the window keeps the K-based pairing. A row only
 *  counts when its text contains the section's (a mid-turn user row of other
 *  text is never a boundary). The other order — the row of an input the queue
 *  is waiting for (`ctx.ownsNativeInput`) before its section — holds the
 *  trajectory frontier at that row, bounded in time, instead of letting the
 *  request's own answer pass as ownerless. */
export function drainDoubaoTranscript(
  path: string,
  fromOffset: number,
  ctx: DoubaoBridgeDrainContext = {},
): DoubaoDrainResult {
  const systemDir = dirname(path);
  const assignmentPath = join(systemDir, ASSIGNMENT_FILE);
  const nowMs = typeof ctx.nowMs === 'number' && Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now();
  const safeFromOffset = sanitiseNonNegInt(fromOffset);
  const prevState = sanitiseDrainState(ctx.state, nowMs);
  const openTurns = Number.isFinite(ctx.openTurns) ? Math.max(0, Math.trunc(ctx.openTurns!)) : 0;

  // ── assignment.md: user turns ────────────────────────────────────────────
  let assignmentOffset = prevState.assignmentOffset;
  let assignmentWindowEnd = assignmentOffset;
  let assignmentFileIdentity = prevState.assignmentFileIdentity;
  let assignmentReset = false;
  let assignmentTruncatedByWindow = false;
  let assignmentOversizedSectionStart: number | undefined;
  let parsedSections: ParsedAssignmentSection[] = [];
  const assignmentOpen = openRegularFileNoFollowDetailed(assignmentPath);
  if (assignmentOpen.ok) {
    const { fd, stat } = assignmentOpen;
    try {
      const currentIdentity = fileIdentity(stat);
      const identityChanged = assignmentFileIdentity !== undefined && assignmentFileIdentity !== currentIdentity;
      if (identityChanged || stat.size < assignmentOffset) {
        assignmentOffset = 0;
        assignmentWindowEnd = 0;
        assignmentReset = true;
      }
      assignmentFileIdentity = currentIdentity;
      if (stat.size > assignmentOffset) {
        const parsed = parseAssignmentFromFd(fd, assignmentPath, assignmentOffset, stat.size, {
          maxWindowBytes: DOUBAO_DRAIN_MAX_WINDOW_BYTES,
          maxLineBytes: DOUBAO_MAX_LINE_BYTES,
        });
        parsedSections = parsed.sections;
        assignmentWindowEnd = parsed.windowEnd;
        assignmentTruncatedByWindow = parsed.truncatedByWindow;
        assignmentOversizedSectionStart = parsed.oversizedSectionStart;
      } else {
        assignmentWindowEnd = assignmentOffset;
      }
    } catch (err) {
      logger.warn(`[doubao-transcript] assignment drain failed for ${assignmentPath}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      closeSync(fd);
    }
  } else if (assignmentOpen.missing) {
    if (assignmentOffset > 0 || assignmentFileIdentity !== undefined) {
      assignmentOffset = 0;
      assignmentWindowEnd = 0;
      assignmentFileIdentity = undefined;
      assignmentReset = true;
    }
  } else {
    logger.warn(`[doubao-transcript] assignment drain failed for ${assignmentPath}: ${assignmentOpen.error instanceof Error ? assignmentOpen.error.message : String(assignmentOpen.error)}`);
  }

  // A trailing heading with no body is a torn split write: park the frontier
  // at its heading start so the whole section re-parses after the body lands.
  const trailingIncomplete = parsedSections.length > 0 && parsedSections[parsedSections.length - 1]!.incomplete
    ? parsedSections[parsedSections.length - 1]!
    : null;
  const completeSections = trailingIncomplete ? parsedSections.slice(0, -1) : parsedSections;
  const userSections = completeSections.filter(s => s.event !== null);

  // ── trajectory.jsonl: ordered execution progress and final answers ───────
  let trajectoryOffset = prevState.trajectoryOffset;
  let trajectoryFileIdentity = prevState.trajectoryFileIdentity;
  let skipTrajectoryTail = prevState.skipTrajectoryTail;
  let trajectoryReset = false;
  let pendingTail = '';
  const trajectoryEvents: ParsedTrajectoryEvent[] = [];
  const trajectoryOpen = openRegularFileNoFollowDetailed(path);
  if (trajectoryOpen.ok) {
    const { fd, stat } = trajectoryOpen;
    try {
      const currentIdentity = fileIdentity(stat);
      const identityChanged = trajectoryFileIdentity !== undefined && trajectoryFileIdentity !== currentIdentity;
      if (identityChanged || stat.size < trajectoryOffset) {
        trajectoryOffset = 0;
        skipTrajectoryTail = false;
        trajectoryReset = true;
      }
      trajectoryFileIdentity = currentIdentity;
      if (stat.size > trajectoryOffset) {
        const scan = scanRawLinesFromFd(fd, {
          startOffset: trajectoryOffset,
          fileSize: stat.size,
          maxWindowBytes: DOUBAO_DRAIN_MAX_WINDOW_BYTES,
          maxLineBytes: DOUBAO_MAX_LINE_BYTES,
          skipFirstLine: skipTrajectoryTail,
          onLine: (rawLine, lineStart) => {
            if (rawLine.length === 0) return;
            const parsed = parseTrajectoryLine(path, rawLine, lineStart);
            if (!parsed) return;
            if ('userRow' in parsed) {
              trajectoryEvents.push({ userRow: parsed.userRow, start: lineStart });
              return;
            }
            if (!prevState.exportOnly || parsed.kind !== 'assistant_final') {
              trajectoryEvents.push({ event: parsed, start: lineStart });
            }
          },
          onOversizedLine: (lineStart, _lineEnd, rawBytes) => {
            logger.warn(`[doubao-transcript] skipping oversized trajectory line (${rawBytes} bytes) at ${path}:${lineStart}`);
            if (!prevState.exportOnly) trajectoryEvents.push({ oversized: true, start: lineStart });
          },
        });
        if (scan.skippedFirstLine) skipTrajectoryTail = false;
        if (scan.oversizedTruncatedMidLine) skipTrajectoryTail = true;
        trajectoryOffset = scan.newOffset;
        pendingTail = scan.pendingTail;
      }
    } catch (err) {
      logger.warn(`[doubao-transcript] trajectory drain failed for ${path}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      closeSync(fd);
    }
  } else if (trajectoryOpen.missing) {
    if (trajectoryOffset > 0 || trajectoryFileIdentity !== undefined) {
      trajectoryOffset = 0;
      trajectoryFileIdentity = undefined;
      skipTrajectoryTail = false;
      trajectoryReset = true;
    }
  } else {
    logger.warn(`[doubao-transcript] trajectory drain failed for ${path}: ${trajectoryOpen.error instanceof Error ? trajectoryOpen.error.message : String(trajectoryOpen.error)}`);
  }

  // Drop cross-generation association state when either native log truncated,
  // vanished, or was replaced by a new inode so old offsets/turnIds/digests
  // cannot poison the new generation.
  const anyReset = assignmentReset || trajectoryReset;
  const prevParkedUserRow = trajectoryReset ? undefined : prevState.parkedUserRow;
  const prevSectionRowWait = assignmentReset ? undefined : prevState.sectionRowWait;
  const prevUserRowsMatch = anyReset ? false : prevState.userRowsMatch;
  const prevPairingBlocked = trajectoryReset ? false : prevState.pairingBlocked;
  let pairingBlocked = prevPairingBlocked || assignmentOversizedSectionStart !== undefined;
  // Only sections after the LAST oversized assignment section can re-anchor a
  // blocked drain. Earlier request rows belong to the already-uncertain prefix.
  let assignmentPairingBarrier = assignmentOversizedSectionStart ?? -1;

  // ── pair the two streams against queue-owned open turns ──────────────────
  const events: CodexBridgeEvent[] = [];
  const sectionText = (section: ParsedAssignmentSection) => normaliseRequestText(section.event!.text);
  const startedRequests = anyReset ? [] : [...prevState.startedRequests];
  const noteStarted = (section: ParsedAssignmentSection) => {
    startedRequests.push(requestDigest(sectionText(section)));
    if (startedRequests.length > STARTED_REQUESTS_KEPT) startedRequests.shift();
  };

  // Assign every row to at most one section text. Exact matches win; otherwise
  // the longest containing request wins, so `继续执行测试` cannot be stolen by
  // the earlier `继续`. Rows and sections of the same text pair in occurrence
  // order. An already-started text gets one ambiguous-row hold: its first 1:1
  // row may be an old retry, while a row that was explicitly parked as the
  // queue's next input is positive evidence of a new occurrence.
  let orderedSections = [...userSections];
  let mappedRows: Array<number | undefined> = Array(orderedSections.length).fill(undefined);
  const ambiguousOldRowAt = new Map<number, number>();
  {
    const texts = orderedSections.map(sectionText);
    const rowsByText = new Map<string, number[]>();
    for (let j = 0; j < trajectoryEvents.length; j++) {
      const row = trajectoryEvents[j]!.userRow;
      if (row === undefined) continue;
      let text: string | undefined;
      for (const candidate of texts) {
        if (!userRowOpens(row, candidate)) continue;
        if (row === candidate) { text = candidate; break; }
        if (text === undefined || candidate.length > text.length) text = candidate;
      }
      if (text === undefined) continue;
      rowsByText.set(text, [...(rowsByText.get(text) ?? []), j]);
    }
    const nextOfText = new Map<string, number>();
    for (const [text, rows] of rowsByText) {
      const sectionCount = texts.filter(candidate => candidate === text).length;
      const firstSection = orderedSections.find(section => sectionText(section) === text)!;
      const hasParkedRow = rows.some(index => trajectoryEvents[index]!.start === prevParkedUserRow?.offset);
      const ambiguousOldRow = prevUserRowsMatch
        && startedRequests.includes(requestDigest(text))
        && rows.length === 1 && sectionCount === 1 && !hasParkedRow;
      if (ambiguousOldRow) ambiguousOldRowAt.set(firstSection.start, rows[0]!);
      nextOfText.set(text, Math.max(ambiguousOldRow ? 1 : 0, rows.length - sectionCount));
    }
    for (let i = 0; i < orderedSections.length; i++) {
      const rows = rowsByText.get(texts[i]!);
      const k = nextOfText.get(texts[i]!) ?? 0;
      const at = rows?.[k];
      if (at === undefined) continue;
      mappedRows[i] = at;
      nextOfText.set(texts[i]!, k + 1);
    }
  }

  // A parked row is the queue's next native request even if a later receipt
  // made its assignment section visible first. Once every section has a row,
  // restore native occurrence order before emitting to the FIFO attribution
  // queue. Partial mappings stay in file order and use the bounded wait below.
  const parkedSection = mappedRows.findIndex(index => index !== undefined
    && trajectoryEvents[index]!.start === prevParkedUserRow?.offset);
  if (parkedSection > 0 && mappedRows.every(index => index !== undefined)) {
    const order = [parkedSection, ...orderedSections.map((_, index) => index).filter(index => index !== parkedSection)];
    orderedSections = order.map(index => orderedSections[index]!);
    mappedRows = order.map(index => mappedRows[index]!);
  }
  const sectionRowAt: number[] = [];
  for (const at of mappedRows) {
    if (at === undefined || (sectionRowAt.length > 0 && at <= sectionRowAt.at(-1)!)) break;
    sectionRowAt.push(at);
  }

  let userRowsMatch = prevUserRowsMatch || sectionRowAt.length > 0;
  let parkedUserRow: DoubaoBridgeDrainState['parkedUserRow'];
  let sectionRowWait: DoubaoBridgeDrainState['sectionRowWait'];
  let holdSectionsFrom: number | undefined;
  const holdForRequestRow = (sectionIndex: number, trajectoryStart?: number): boolean => {
    if (!userRowsMatch || sectionRowAt[sectionIndex] !== undefined) return false;
    const section = orderedSections[sectionIndex]!;
    const waitKey = section.start;
    const previous = prevSectionRowWait?.assignmentOffset === waitKey
      ? prevSectionRowWait : undefined;
    const sinceMs = previous?.sinceMs ?? nowMs;
    if (nowMs - sinceMs > SECTION_ROW_WAIT_MS) return false;
    sectionRowWait = { assignmentOffset: waitKey, sinceMs };
    holdSectionsFrom = sectionIndex;
    if (trajectoryStart !== undefined) trajectoryOffset = trajectoryStart;
    return true;
  };

  let remainingOpen = openTurns;
  let nextUser = 0;
  let hasOwner = remainingOpen > 0;
  if (pairingBlocked) {
    if (!prevPairingBlocked && remainingOpen > 0) {
      events.push(...oversizedTurnAborts(assignmentPath, assignmentOversizedSectionStart ?? 0, nowMs, remainingOpen));
    }
    remainingOpen = 0;
    hasOwner = false;
  }
  for (let index = 0; index < trajectoryEvents.length; index++) {
    const { event, userRow, oversized, start } = trajectoryEvents[index]!;
    if (oversized) {
      // The role of this row is unknowable under the byte cap. Close every
      // currently-owned turn without output and suppress subsequent ownerless
      // rows; a later matched request row is the only safe re-anchor.
      if (remainingOpen > 0) events.push(...oversizedTurnAborts(path, start, nowMs, remainingOpen));
      pairingBlocked = true;
      remainingOpen = 0;
      hasOwner = false;
      continue;
    }
    if (pairingBlocked && userRow === undefined) continue;
    if (userRow !== undefined) {
      if (pairingBlocked) {
        // While blocked, a later exact row may re-anchor a section beyond an
        // unmatched prefix. Drop only those unproven prefix sections and rebuild
        // the remaining monotonic map before admitting the anchored turn.
        const reanchorIndex = orderedSections.findIndex((section, sectionIndex) =>
          sectionIndex >= nextUser && section.start > assignmentPairingBarrier
          && mappedRows[sectionIndex] === index);
        if (reanchorIndex >= 0) {
          orderedSections = orderedSections.slice(reanchorIndex);
          mappedRows = mappedRows.slice(reanchorIndex);
          sectionRowAt.length = 0;
          for (const at of mappedRows) {
            if (at === undefined || (sectionRowAt.length > 0 && at <= sectionRowAt.at(-1)!)) break;
            sectionRowAt.push(at);
          }
          nextUser = 0;
          pairingBlocked = false;
          assignmentPairingBarrier = -1;
          userRowsMatch = true;
        }
      }
      if (!pairingBlocked && nextUser < orderedSections.length && sectionRowAt[nextUser] === index) {
        // A new request starts here; whatever ran before it is over.
        noteStarted(orderedSections[nextUser]!);
        events.push(orderedSections[nextUser++]!.event!);
        hasOwner = true;
        remainingOpen = 1;
        continue;
      }
      const ambiguousOldRow = nextUser < orderedSections.length
        && sectionRowAt[nextUser] === undefined
        && ambiguousOldRowAt.get(orderedSections[nextUser]!.start) === index;
      if (!pairingBlocked && !hasOwner && ambiguousOldRow) {
        if (holdForRequestRow(nextUser, start)) break;
        // The ambiguous native occurrence never acquired positive evidence
        // within the bounded wait. Consume its section and events WITHOUT
        // starting the queue turn: its old final must not become the new reply.
        // The unstarted mark follows the ordinary pre-start timeout/notice.
        nextUser++;
        continue;
      }
      const alreadyParked = prevParkedUserRow?.offset === start;
      const completeOwner = ctx.nativeInputOwner?.(userRow, true);
      const fingerprintOwner = ctx.nativeInputOwner?.(userRow, false);
      const completeOwned = completeOwner !== undefined || ctx.ownsNativeInput?.(userRow) === true;
      const fingerprintOwned = (fingerprintOwner !== undefined || ctx.ownsNativeInputByFingerprint?.(userRow) === true)
        && !startedRequests.includes(requestDigest(userRow));
      if (!hasOwner && (alreadyParked || nextUser >= orderedSections.length)
        && (completeOwned || fingerprintOwned)) {
        const sinceMs = alreadyParked ? prevParkedUserRow!.sinceMs : nowMs;
        if (nowMs - sinceMs <= PARKED_USER_ROW_MAX_MS) {
          // The native row is already known to be the queue's next request.
          // Later sections for successors do not let us skip its answer.
          const owner = completeOwner ?? (fingerprintOwned ? fingerprintOwner : undefined)
            ?? (alreadyParked && prevParkedUserRow?.turnId ? {
              turnId: prevParkedUserRow.turnId,
              ...(prevParkedUserRow.dispatchAttempt !== undefined
                ? { dispatchAttempt: prevParkedUserRow.dispatchAttempt } : {}),
            } : undefined);
          parkedUserRow = { offset: start, sinceMs, ...(owner ?? {}) };
          trajectoryOffset = start;
          // Later receipts may already have written successor sections. Keep
          // those bytes too; consuming them now would let a successor start
          // ahead of the parked head and then mistake its own row for a new
          // row-first request on the next drain.
          if (nextUser < orderedSections.length) holdSectionsFrom = nextUser;
          break;
        }
        logger.warn(`[doubao-transcript] request row at ${path}:${start} found no assignment section in ${PARKED_USER_ROW_MAX_MS / 1000}s; reading on`);
      }
      continue;
    }
    if (!hasOwner && nextUser < orderedSections.length
      && !(sectionRowAt[nextUser] !== undefined && sectionRowAt[nextUser]! > index)) {
      if (holdForRequestRow(nextUser, start)) break;
      noteStarted(orderedSections[nextUser]!);
      events.push(orderedSections[nextUser++]!.event!);
      hasOwner = true;
    }
    if (!hasOwner) {
      if (trailingIncomplete || assignmentTruncatedByWindow) {
        // The input heading exists or more assignment bytes remain past this
        // window cap. Pause trajectory here so the next drain can pair them.
        trajectoryOffset = start;
        break;
      }
      continue; // Ownerless history/cosmetic rows cannot claim a later turn.
    }
    events.push(event!);
    if (event!.kind === 'assistant_final') {
      if (remainingOpen > 0) remainingOpen--;
      hasOwner = remainingOpen > 0;
    }
  }
  // A pending prompt may precede its first trajectory row by several polls.
  // Empty windows wait too: the next poll may begin with earlier work's final.
  if (!pairingBlocked && holdSectionsFrom === undefined && nextUser < orderedSections.length) {
    holdForRequestRow(nextUser);
  }
  if (!pairingBlocked && holdSectionsFrom === undefined) {
    for (; nextUser < orderedSections.length; nextUser++) {
      noteStarted(orderedSections[nextUser]!);
      events.push(orderedSections[nextUser]!.event!);
    }
  }

  // Park assignment bytes at a torn trailing heading, if any; every complete
  // section above has been emitted and its bytes may be committed. A section
  // held back for its request row is re-read from its own start.
  const pendingReanchorStart = pairingBlocked
    ? orderedSections.slice(nextUser).reduce<number | undefined>((earliest, section) => {
      if (section.start <= assignmentPairingBarrier) return earliest;
      return earliest === undefined || section.start < earliest ? section.start : earliest;
    }, undefined)
    : undefined;
  if (pairingBlocked) {
    // Preserve the first still-unmatched section after the barrier without
    // replaying the oversized prefix. A request row arriving on a later tick
    // can then re-anchor this exact section instead of finding its bytes gone.
    assignmentOffset = pendingReanchorStart
      ?? (trailingIncomplete ? trailingIncomplete.start : assignmentWindowEnd);
  } else if (holdSectionsFrom !== undefined) assignmentOffset = orderedSections[holdSectionsFrom]!.start;
  else if (trailingIncomplete) assignmentOffset = trailingIncomplete.start;
  else assignmentOffset = assignmentWindowEnd;

  const nextState: DoubaoBridgeDrainState = {
    ...(prevState.exportOnly ? { exportOnly: true } : {}),
    assignmentOffset,
    trajectoryOffset,
    ...(pairingBlocked ? { pairingBlocked: true as const } : {}),
    ...(skipTrajectoryTail ? { skipTrajectoryTail: true } : {}),
    ...(parkedUserRow ? { parkedUserRow } : {}),
    ...(userRowsMatch ? { userRowsMatch: true } : {}),
    ...(sectionRowWait ? { sectionRowWait } : {}),
    ...(startedRequests.length > 0 ? { startedRequests } : {}),
  };
  if (assignmentFileIdentity !== undefined) {
    Object.defineProperty(nextState, 'assignmentFileIdentity', {
      value: assignmentFileIdentity,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  if (trajectoryFileIdentity !== undefined) {
    Object.defineProperty(nextState, 'trajectoryFileIdentity', {
      value: trajectoryFileIdentity,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }

  return {
    events,
    // The shared cursor must advance whenever EITHER file grows. Trajectory
    // activity dominates, but a user-only append (turn just submitted) must not
    // be re-drained on the next tick either; take the max of the two frontiers
    // unless a trajectory reset (truncation/inode replacement) established a
    // brand-new lower frontier.
    newOffset: trajectoryReset ? trajectoryOffset : Math.max(trajectoryOffset, safeFromOffset),
    pendingTail,
    state: nextState,
  };
}
