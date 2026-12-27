/**
 * Durable journal of PENDING (not yet terminalized) Lark bridge turns.
 *
 * The Claude-bridge attribution queue (`BridgeTurnQueue`) lives in worker
 * memory: when the worker dies mid-turn (daemon restart / upgrade / crash),
 * every pending mark is lost, and on respawn the bridge baselines the
 * transcript to EOF — so the interrupted turn's user line AND whatever
 * assistant text the model produced before the kill are silently skipped.
 * The user gets neither a `botmux send` (the model never reached it) nor the
 * transcript-driven fallback (nothing left to harvest). This journal closes
 * that gap:
 *
 *   - the worker appends an entry when it marks a Lark turn (delivery time),
 *     recording everything the queue needs to re-create the mark PLUS the
 *     consumed transcript offset at that moment;
 *   - the entry is removed at every turn-terminal outcome (emitted,
 *     suppressed, dropped, expired);
 *   - on respawn, `bridgeAbsorbBaseline` consults the journal instead of
 *     blindly baselining to EOF: surviving entries are re-marked and the
 *     transcript is re-drained from the recorded offset, so the interrupted
 *     turn's output is attributed and delivered through the NORMAL fallback
 *     gate (send-marker dedup still applies — `turn-sends` markers persist
 *     across restarts).
 *
 * Removal happens BEFORE the final_output IPC is sent (clear-at-pop): if the
 * worker dies in between, the answer is lost rather than duplicated — the
 * daemon-side dedupe key does not survive restarts, so duplicating would be
 * the worse failure.
 *
 * The whole file is rewritten atomically (tmp + rename) on every mutation;
 * the pending set is tiny (type-ahead depth, single digits), so this is
 * cheaper and simpler than an append-only log with compaction.
 */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { errorMessage } from '../utils/error-message.js';
import { isJsonObject } from '../utils/json-file.js';
import { logger } from '../utils/logger.js';
import { canHandoffFinalOutput, type FinalOutputSnapshot } from './final-output-handoff.js';
import type { AntigravityTimerCondition, AntigravityTranscriptState } from './antigravity-transcript.js';

export interface DoubaoExportJournalCall {
  id: string;
  description?: string;
  /** Deterministic export text derived from full tool arguments/results for
   *  known description-less tools. Older checkpoints omit it. */
  anchor?: string;
  /** A manage_environment call whose matching tool_result has not arrived yet.
   *  Persisting this correlation lets a reattached worker consume that result
   *  without accepting device-shaped JSON from an unrelated tool. */
  awaitingDeviceName?: true;
}

/** Whole-turn Doubao export metadata captured at the same native frontier as
 *  nativeUserProof. Call ids make post-restore drain observation idempotent;
 *  ordered descriptions/anchors preserve duplicate text from distinct calls. */
export interface DoubaoExportJournalState {
  trajectoryOffset: number;
  calls: DoubaoExportJournalCall[];
}

export interface BridgeTurnJournalEntry {
  turnId: string;
  /** Optional Antigravity file-generation cursor captured with the pending
   *  turn. Older journals omit it and retain byte-offset-only recovery. */
  antigravityCursor?: Pick<AntigravityTranscriptState, 'lastServerRestartStep' | 'foldedCommandRuns' | 'backgroundLaunchSteps'> & {
    transcriptPath: string;
    transcriptFileIdentity: string;
    transcriptMaxStepIndex?: number;
    transcriptConsumedSteps?: { type: string; ranges: { start: number; end: number }[] }[];
    transcriptConsumedRecordIds?: Record<string, number>;
    transcriptTail?: { start: number; endOffset: number; sha256: string; mtimeMs?: number; ctimeMs?: number };
    transcriptCursorComplete?: boolean;
    transcriptGeneration?: number;
    /** Bounded provenance of Antigravity orphan task/subagent IDs released by
     *  summary-DB reconciliation. Survives worker restart so a late stale
     *  notification from a released task cannot clear a newer anonymous wait. */
    releasedOrphanTaskIds?: string[];
  };
  /** Antigravity-only scheduled recovery sidecar entry. The pre-wake cursor and
   *  byte offset let a successor replay the native wake without replaying CLI
   *  input. Stable fire/turn identity is shared with the V2 output journal. */
  scheduledFire?: {
    fireId: string;
    taskId?: string;
    replyAnchorTurnId?: string;
    replyContextTurnId?: string;
  };
  /** A quiet, fully reconciled transcript boundary. Only daemon liveness
   *  identities cross the restart; pending waits/finals never do. */
  scheduledFrontier?: {
    activeDaemonTaskIds?: string[];
    scheduleDaemonTaskIds?: string[];
    oneShotScheduleTaskIds?: string[];
    /** Launch-step and early-termination metadata needed to keep silent
     *  `TimerCondition` preemption working when recovery starts at a quiet
     *  frontier instead of replaying full daemon history. */
    oneShotScheduleTimers?: {
      taskId: string;
      runningStep?: number;
      timerCondition?: AntigravityTimerCondition;
    }[];
    ignoredDaemonTaskIds?: string[];
  };
  /** Exact native user record already attributed before a persistent reattach. */
  nativeUserProof?: { uuid: string; hash: string; timestampMs: number; trajectoryOffset: number };
  /** Full ordered export calls observed through nativeUserProof's frontier.
   *  Older journals omit this and retain the bounded trajectory rescan fallback. */
  doubaoExport?: DoubaoExportJournalState;
  /** Only newly admitted turns under the negotiated protocol opt in. */
  handoffVersion?: 1;
  pendingFinal?: FinalOutputSnapshot;
  /** Ordinary missing-final warning awaiting daemon persistence/delivery ACK.
   * Such an entry is recovery-only and must never restore a CLI business turn. */
  pendingNotice?: {
    noticeId: string;
    message: string;
    createdAtMs: number;
    /** Display-only retirement after an already delivered/submit-noticed turn. */
    silent?: boolean;
  };
  dispatchAttempt?: number;
  /** Admission-frozen mode for this exact turn. Absence is disabled and keeps
   *  journals written by older Botmux versions byte-compatible on read. */
  linkRefMode?: 'observe' | 'enabled';
  /** Wall-clock millis of the original mark — restored verbatim so the
   *  send-marker window and the split cutoff keep their original bounds. */
  markTimeMs: number;
  fingerprint?: string;
  /** Full-input digest for driver-proved spelling aliases. Older journals
   * omit it and cannot use an alias as exact-input evidence. */
  inputTextHash?: string;
  /** Digest of the whole normalised input, so a restored mark can still prove
   * a record is exactly its input. Older journals omit it. */
  wholeInputHash?: string;
  /** A later whole-input record already passed this unstarted mark. Recovery
   * restores the mark as passed (so the successor cannot be replayed into it)
   * and uses this observed transcript floor plus the advanced byte cursor to
   * distinguish old rows from its own still-late record. */
  passedBySuccessor?: { replayFloorMs: number };
  contentNormalized?: string;
  /** Transcript file the mark was armed against. Restore is scoped to the
   *  SAME file — a rotation between generations makes attribution unsafe. */
  jsonlPath: string;
  /** Consumed transcript offset when the mark was armed. The turn's user
   *  line can only exist at/after this byte, so restore re-drains from here
   *  instead of re-reading the whole file. Always a line boundary. After
   *  Doubao confirms the assignment independently, this lower bound narrows
   *  to the first owned tool row (or the frontier until there is one). */
  offsetAtMark: number;
  /** Set when a later CLI generation of the same worker process took the
   *  entry over: the turn's in-memory carryover or restart note is queued to
   *  be written into that generation, and is marked again when it is. Until
   *  then this entry is the turn's only durable record, so a restore treats it
   *  as written into the claiming generation (#2727). */
  claimedAtMs?: number;
  /** Plain IM inputs proven to share one native execution. This attribution
   * survives a checkpoint after the earlier queue heads were superseded. It
   * is revalidated against the native transcript identity when restored. */
  mergedExecution?: {
    sourceTurnId: string;
    sourceSessionId?: string;
    supersededTurnIds: string[];
  };
}

/** Entries older than this are dropped at restore instead of re-marked: a
 *  partial answer from days ago posted into a thread that has long moved on
 *  is noise, not recovery. */
export const BRIDGE_TURN_RESTORE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Maximum tolerated future lead on a persisted markTimeMs relative to `nowMs`
 *  when restoring from the journal. Matches the 5s cross-clock skew budget
 *  used by bridge-turn-queue and fingerprint recovery; any markTimeMs further
 *  in the future (e.g. from a clock jump or tampered journal) is clamped to
 *  `nowMs` so strict FIFO TTL expiry cannot stall until wall clock catches up
 *  (#4960). */
export const BRIDGE_TURN_MARK_MAX_FUTURE_SKEW_MS = 5_000;

/** Restart recovery is a best-effort fallback, not permission to load an
 * arbitrarily large append-only transcript into one JavaScript string. Keep
 * the replay window well below V8's platform-dependent MAX_STRING_LENGTH and
 * let the worker baseline to EOF with an explicit warning when an old journal
 * cannot provide a sufficiently recent byte offset. */
export const BRIDGE_TURN_RECOVERY_MAX_BYTES = 64 * 1024 * 1024;

export type BridgeTurnRecoveryPlan =
  | { kind: 'recover'; fromOffset: number; recoveryBytes: number }
  | {
      kind: 'skip';
      reason: 'no-restorable-turns' | 'invalid-file-size' | 'invalid-offset' | 'range-too-large';
      fromOffset: number;
      recoveryBytes: number;
      maxBytes: number;
    };

/** Decide whether the worker may safely drain the journal recovery range in
 * one pass. New journals capture the transcript cursor at mark time, so even a
 * multi-gigabyte rollout normally replays only the current turn's tail. Old
 * journals used offset zero; those fail open to an EOF baseline instead of
 * crashing the worker while converting a >512 MiB Buffer to a V8 string. */
export function planBridgeTurnRecovery(
  entries: readonly BridgeTurnJournalEntry[],
  fileSize: number,
  maxBytes: number = BRIDGE_TURN_RECOVERY_MAX_BYTES,
): BridgeTurnRecoveryPlan {
  const safeFileSize = Number.isSafeInteger(fileSize) && fileSize >= 0 ? fileSize : 0;
  const safeMaxBytes = Number.isSafeInteger(maxBytes) && maxBytes >= 0
    ? maxBytes
    : BRIDGE_TURN_RECOVERY_MAX_BYTES;
  if (entries.length === 0) {
    return {
      kind: 'skip', reason: 'no-restorable-turns', fromOffset: safeFileSize,
      recoveryBytes: 0, maxBytes: safeMaxBytes,
    };
  }
  if (safeFileSize !== fileSize) {
    return {
      kind: 'skip', reason: 'invalid-file-size', fromOffset: safeFileSize,
      recoveryBytes: 0, maxBytes: safeMaxBytes,
    };
  }
  const offsets = entries.map(entry => entry.offsetAtMark);
  if (offsets.some(offset => !Number.isSafeInteger(offset) || offset < 0 || offset > fileSize)) {
    return {
      kind: 'skip', reason: 'invalid-offset', fromOffset: fileSize,
      recoveryBytes: 0, maxBytes: safeMaxBytes,
    };
  }
  const fromOffset = Math.min(...offsets);
  const recoveryBytes = fileSize - fromOffset;
  if (recoveryBytes > safeMaxBytes) {
    return {
      kind: 'skip', reason: 'range-too-large', fromOffset, recoveryBytes,
      maxBytes: safeMaxBytes,
    };
  }
  return { kind: 'recover', fromOffset, recoveryBytes };
}

/** Bound on tracked entries — pathological mark storms must not grow the
 *  journal unboundedly. Oldest entries are shed first (they are also the
 *  first to fail the restore age gate). */
const MAX_JOURNAL_ENTRIES = 32;

/** Maximum byte size accepted when loading a bridge turn journal from disk.
 *  A legitimate journal holds at most MAX_JOURNAL_ENTRIES entries (typically
 *  a few KiB); refusing oversized files avoids V8 OOM on corrupted or hostile
 *  replacements. */
export const BRIDGE_TURN_JOURNAL_MAX_FILE_BYTES = 4 * 1024 * 1024;

const MAX_CURSOR_PROVENANCE_IDS = 256;
const MAX_CURSOR_STEP_TYPES = 64;
const MAX_CURSOR_STEP_RANGES_PER_TYPE = 1024;
const MAX_CURSOR_CONSUMED_RECORD_IDS = 4096;
const MAX_SCHEDULED_FRONTIER_ITEMS = 512;
const MAX_DOUBAO_EXPORT_CALLS = 1024;
const MAX_MERGED_SUPERSEDED_TURNS = 256;
type FoldedCommandRun = NonNullable<AntigravityTranscriptState['foldedCommandRuns']>[number];

function isRetainedJournalEntry(entry: BridgeTurnJournalEntry): boolean {
  return Boolean(
    entry.pendingFinal
    || entry.pendingNotice
    || entry.handoffVersion === 1
    || entry.scheduledFire !== undefined
    || entry.scheduledFrontier !== undefined,
  );
}

function errCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err
    ? String((err as NodeJS.ErrnoException).code)
    : undefined;
}

function pathExistsNoFollow(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function quarantinePathFor(filePath: string): string {
  const base = `${filePath}.corrupt-${Date.now()}`;
  let dest = base;
  for (let i = 1; pathExistsNoFollow(dest) && i < 1000; i++) dest = `${base}-${i}`;
  return dest;
}

function quarantineCorruptJournal(
  filePath: string,
  readIdent: { dev: number; ino: number },
  reason: string,
): void {
  try {
    const cur = lstatSync(filePath);
    if (cur.isSymbolicLink() || !cur.isFile() || cur.dev !== readIdent.dev || cur.ino !== readIdent.ino) {
      logger.warn(`[json-file] bridge-turn-journal: ${filePath} ${reason}, but it was replaced since it was read; not quarantining`);
      return;
    }
    const dest = quarantinePathFor(filePath);
    renameSync(filePath, dest);
    logger.warn(`[json-file] bridge-turn-journal: ${filePath} ${reason}; moved to ${dest}, continuing with fallback`);
  } catch (err) {
    logger.warn(`[json-file] bridge-turn-journal: ${filePath} ${reason}; failed to quarantine (${errCode(err) ?? errorMessage(err)}), continuing with fallback — the next write may overwrite it`);
  }
}

function readBoundedUtf8FromFd(fd: number, maxBytes: number): string | null {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const chunkSize = 64 * 1024;
  while (true) {
    const remainingWithSentinel = maxBytes - totalBytes + 1;
    const toRead = Math.min(chunkSize, remainingWithSentinel);
    const chunk = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, chunk, 0, toRead, totalBytes);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) return null;
    chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

function fsyncDirectorySync(filePath: string): void {
  if (process.platform === 'win32') return;
  const dirFd = openSync(dirname(filePath), 'r');
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function removeJournalFileSync(filePath: string, opts: { durable?: boolean } = {}): void {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    const code = errCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw err;
  }
  if (st.isDirectory()) {
    logger.warn(`[bridge-turn-journal] refusing to unlink directory at journal path ${filePath}`);
    return;
  }
  try {
    unlinkSync(filePath);
  } catch (err) {
    const code = errCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw err;
  }
  if (opts.durable) {
    fsyncDirectorySync(filePath);
  }
}

function isCursorStep(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNativeBackgroundId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[^A-Za-z0-9._/-]/.test(id);
}

function isReleasedId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\u0000-\u001f\u007f]/.test(id);
}

function isFoldedCommandRun(run: unknown): run is FoldedCommandRun {
  if (!isJsonObject(run) || !isNativeBackgroundId(run.taskId)
    || (run.runningStep !== undefined && !isCursorStep(run.runningStep))) return false;
  if (run.kind === 'subagent') {
    return !run.taskId.includes('/') && run.timerTaskKind === undefined
      && (run.ownerStep === undefined || (run.runningStep === undefined && isCursorStep(run.ownerStep)));
  }
  return run.kind === undefined && run.ownerStep === undefined && (run.timerTaskKind === undefined || run.timerTaskKind === 'other');
}

function copyFoldedCommandRun(run: FoldedCommandRun): FoldedCommandRun {
  return {
    taskId: run.taskId,
    ...(run.kind ? { kind: run.kind } : {}),
    ...(run.ownerStep !== undefined ? { ownerStep: run.ownerStep } : {}),
    ...(run.runningStep !== undefined ? { runningStep: run.runningStep } : {}),
    ...(run.timerTaskKind !== undefined ? { timerTaskKind: run.timerTaskKind } : {}),
  };
}

function isLaunchStep([id, step]: [string, unknown]): boolean {
  return isNativeBackgroundId(id) && !Object.hasOwn(Object.prototype, id) && id !== 'prototype' && isCursorStep(step);
}

/** Snapshot the restart boundary at the same byte offset as the journal mark. */
export function antigravityCursorFromState(state: AntigravityTranscriptState | undefined): BridgeTurnJournalEntry['antigravityCursor'] {
  if (!state?.transcriptPath || !state.transcriptFileIdentity) return undefined;
  const active = new Set([...(state.activeDaemonTaskIds ?? []), ...(state.pendingSubagentIds ?? [])]);
  const launches = Object.entries(state.backgroundLaunchSteps ?? {})
    .filter(entry => active.has(entry[0]) && isLaunchStep(entry));
  // An out-of-order launch can have been inserted last while belonging to an older step.
  if (launches.length > MAX_CURSOR_PROVENANCE_IDS) launches.sort((a, b) => a[1] - b[1]);
  const folded = new Map((state.foldedCommandRuns ?? []).filter(isFoldedCommandRun).map(run => [run.taskId, run]));
  const released = [...new Set(state.releasedOrphanTaskIds?.filter(isReleasedId))].slice(-MAX_CURSOR_PROVENANCE_IDS);
  return {
    transcriptPath: state.transcriptPath,
    transcriptFileIdentity: state.transcriptFileIdentity,
    ...(state.transcriptMaxStepIndex !== undefined ? { transcriptMaxStepIndex: state.transcriptMaxStepIndex } : {}),
    ...(state.transcriptConsumedSteps ? { transcriptConsumedSteps: state.transcriptConsumedSteps } : {}),
    ...(state.transcriptConsumedRecordIds ? { transcriptConsumedRecordIds: state.transcriptConsumedRecordIds } : {}),
    ...(state.transcriptTail ? { transcriptTail: state.transcriptTail } : {}),
    ...(state.transcriptCursorComplete !== undefined ? { transcriptCursorComplete: state.transcriptCursorComplete } : {}),
    ...(state.transcriptGeneration !== undefined ? { transcriptGeneration: state.transcriptGeneration } : {}),
    ...(released.length ? { releasedOrphanTaskIds: released } : {}),
    ...(isCursorStep(state.lastServerRestartStep) ? { lastServerRestartStep: state.lastServerRestartStep } : {}),
    ...(folded.size ? { foldedCommandRuns: [...folded.values()].slice(-MAX_CURSOR_PROVENANCE_IDS).map(copyFoldedCommandRun) } : {}),
    ...(launches.length ? { backgroundLaunchSteps: Object.fromEntries(launches.slice(-MAX_CURSOR_PROVENANCE_IDS)) } : {}),
  };
}

interface BridgeTurnJournalFile {
  version: 1;
  pending: BridgeTurnJournalEntry[];
}

function readJournalJsonNoFollow(filePath: string): BridgeTurnJournalFile | null {
  if (process.platform === 'win32') {
    try {
      if (lstatSync(filePath).isSymbolicLink()) {
        logger.warn(`[bridge-turn-journal] refusing to follow symlink journal ${filePath}`);
        return null;
      }
    } catch (err) {
      const code = errCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      logger.warn(`[bridge-turn-journal] cannot stat ${filePath} (${code ?? errorMessage(err)}); using fallback without quarantining`);
      return null;
    }
  }

  let fd: number | undefined;
  let ident: { dev: number; ino: number } | undefined;
  let raw: string | null = null;
  try {
    const flags = constants.O_RDONLY
      | (process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW | constants.O_NONBLOCK));
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      logger.warn(`[bridge-turn-journal] refusing to read non-regular journal ${filePath}`);
      return null;
    }
    if (st.size > BRIDGE_TURN_JOURNAL_MAX_FILE_BYTES) {
      logger.warn(`[bridge-turn-journal] refusing to read oversized journal ${filePath} (${st.size} bytes > ${BRIDGE_TURN_JOURNAL_MAX_FILE_BYTES})`);
      return null;
    }
    ident = { dev: st.dev, ino: st.ino };
    raw = readBoundedUtf8FromFd(fd, BRIDGE_TURN_JOURNAL_MAX_FILE_BYTES);
    if (raw === null) {
      logger.warn(`[bridge-turn-journal] refusing to read oversized journal ${filePath} (> ${BRIDGE_TURN_JOURNAL_MAX_FILE_BYTES} bytes)`);
      return null;
    }
  } catch (err) {
    const code = errCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP' || code === 'EMLINK') {
      logger.warn(`[bridge-turn-journal] refusing to follow symlink journal ${filePath} (${code})`);
      return null;
    }
    logger.warn(`[bridge-turn-journal] cannot read ${filePath} (${code ?? errorMessage(err)}); using fallback without quarantining`);
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    quarantineCorruptJournal(filePath, ident, `is not valid JSON (${errorMessage(err)})`);
    return null;
  }

  if (!isJsonObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.pending)) {
    quarantineCorruptJournal(filePath, ident, 'has an unexpected shape');
    return null;
  }
  return parsed as BridgeTurnJournalFile;
}

export function readBridgeTurnJournal(path: string): BridgeTurnJournalEntry[] {
  // 缺失 / 损坏 / 形状不符 / 软链 / 非普通文件 / 超大文件 → []。
  // 仅对合法普通文件的解析/形状损坏隔离为 .corrupt-*，绝不跟随软链或搬运外部目标。
  const parsed = readJournalJsonNoFollow(path);
  if (!parsed) return [];
  return parsed.pending.filter(entry => {
    if (!isJsonObject(entry)) return false;
    // Pinned obligations (a pending final handoff / notice) are delivered
    // independently of business-turn replay: their mark/offset are not used to
    // bound replay, so a corrupted/clock-jumped non-finite mark must not make
    // the reader silently drop a user-visible obligation (#4960 R2 P2-2). They
    // still pass the pin-specific validation in the map below. Ordinary
    // business turns require a non-negative safe integer byte offset so one
    // malformed row cannot poison planBridgeTurnRecovery for the entire batch.
    const pinned = !!(entry.pendingFinal || entry.pendingNotice);
    const validTurnId = typeof entry.turnId === 'string'
      && entry.turnId.length > 0
      && !entry.turnId.includes('\0');
    const validJsonlPath = typeof entry.jsonlPath === 'string'
      && entry.jsonlPath.length > 0
      && !entry.jsonlPath.includes('\0');
    const finiteMark = typeof entry.markTimeMs === 'number'
      && (pinned || Number.isFinite(entry.markTimeMs));
    const validOffset = typeof entry.offsetAtMark === 'number'
      && (pinned || (Number.isSafeInteger(entry.offsetAtMark) && entry.offsetAtMark >= 0));
    return validTurnId
      && finiteMark
      && validJsonlPath
      && validOffset
    // Invalid passed metadata must drop the entry, never sanitize it into an
    // ordinary old-cursor mark that could replay and duplicate its successor.
      && (entry.passedBySuccessor === undefined
        || (isJsonObject(entry.passedBySuccessor)
          && Number.isFinite(entry.passedBySuccessor.replayFloorMs)
          && entry.passedBySuccessor.replayFloorMs >= 0))
      && (entry.linkRefMode === undefined
        || entry.linkRefMode === 'observe'
        || entry.linkRefMode === 'enabled');
  })
    .map(entry => {
      if (entry.pendingFinal && (!isJsonObject(entry.pendingFinal)
        || !canHandoffFinalOutput(entry.pendingFinal.output)
        || !/^[a-f0-9]{64}$/.test(entry.pendingFinal.intentId)
        || !/^[a-f0-9]{64}$/.test(entry.pendingFinal.fingerprint)
        || entry.pendingFinal.output.turnId !== entry.turnId)) {
        throw new Error('Invalid pending final handoff journal');
      }
      if (entry.pendingNotice && (!isJsonObject(entry.pendingNotice)
        || !/^[a-f0-9]{32}$/.test(entry.pendingNotice.noticeId)
        || typeof entry.pendingNotice.message !== 'string'
        || (!entry.pendingNotice.message && entry.pendingNotice.silent !== true)
        || Buffer.byteLength(entry.pendingNotice.message) > 8 * 1024
        || !Number.isFinite(entry.pendingNotice.createdAtMs))) {
        throw new Error('Invalid pending bridge notice journal');
      }
      const { mergedExecution, claimedAtMs, inputTextHash, wholeInputHash, antigravityCursor, scheduledFire, scheduledFrontier, doubaoExport, ...rest } = entry;
      const cursorStepsValid = antigravityCursor?.transcriptConsumedSteps === undefined
        || (Array.isArray(antigravityCursor.transcriptConsumedSteps)
          && antigravityCursor.transcriptConsumedSteps.length <= MAX_CURSOR_STEP_TYPES
          && antigravityCursor.transcriptConsumedSteps.every((item: any) => typeof item?.type === 'string'
            && Array.isArray(item.ranges)
            && item.ranges.length <= MAX_CURSOR_STEP_RANGES_PER_TYPE
            && item.ranges.every((range: any) =>
              Number.isSafeInteger(range?.start) && Number.isSafeInteger(range?.end)
              && range.start >= 0 && range.end >= range.start)));
      const cursorRecordEntries = isJsonObject(antigravityCursor?.transcriptConsumedRecordIds)
        ? Object.entries(antigravityCursor.transcriptConsumedRecordIds)
        : undefined;
      const cursorIdsValid = antigravityCursor?.transcriptConsumedRecordIds === undefined
        || (cursorRecordEntries !== undefined
          && cursorRecordEntries.length <= MAX_CURSOR_CONSUMED_RECORD_IDS
          && cursorRecordEntries.every(([id, count]) =>
            /^[a-f0-9]{64}$/.test(id) && Number.isSafeInteger(count) && (count as number) > 0));
      const cursorTail = antigravityCursor?.transcriptTail;
      const cursorTailValid = cursorTail === undefined || (isJsonObject(cursorTail)
        && Number.isSafeInteger(cursorTail.start) && Number.isSafeInteger(cursorTail.endOffset)
        && cursorTail.start >= 0 && cursorTail.endOffset >= cursorTail.start
        && typeof cursorTail.sha256 === 'string' && /^[a-f0-9]{64}$/.test(cursorTail.sha256)
        && (cursorTail.mtimeMs === undefined || Number.isFinite(cursorTail.mtimeMs))
        && (cursorTail.ctimeMs === undefined || Number.isFinite(cursorTail.ctimeMs)));
      // Released orphan provenance is a bounded list of task/subagent tokens.
      // Reject control characters (log/argument injection) and oversized lists
      // rather than trusting an externally edited journal.
      const cursorReleasedIds = antigravityCursor?.releasedOrphanTaskIds;
      const cursorReleasedIdsValid = cursorReleasedIds === undefined
        || (Array.isArray(cursorReleasedIds)
          && cursorReleasedIds.length <= MAX_CURSOR_PROVENANCE_IDS && cursorReleasedIds.every(isReleasedId));
      const foldedRuns = antigravityCursor?.foldedCommandRuns;
      const foldedRunsValid = foldedRuns === undefined || (Array.isArray(foldedRuns)
        && foldedRuns.length <= MAX_CURSOR_PROVENANCE_IDS && foldedRuns.every(isFoldedCommandRun)
        && new Set(foldedRuns.map(run => run.taskId)).size === foldedRuns.length);
      const launchSteps = antigravityCursor?.backgroundLaunchSteps;
      const launchEntries = isJsonObject(launchSteps) ? Object.entries(launchSteps) : undefined;
      const launchStepsValid = launchSteps === undefined || (launchEntries !== undefined
        && launchEntries.length <= MAX_CURSOR_PROVENANCE_IDS && launchEntries.every(isLaunchStep));
      const validCursor = isJsonObject(antigravityCursor)
        && typeof antigravityCursor.transcriptPath === 'string' && !!antigravityCursor.transcriptPath
        && typeof antigravityCursor.transcriptFileIdentity === 'string' && !!antigravityCursor.transcriptFileIdentity
        && (antigravityCursor.transcriptMaxStepIndex === undefined
          || (Number.isSafeInteger(antigravityCursor.transcriptMaxStepIndex)
            && antigravityCursor.transcriptMaxStepIndex >= 0))
        && (antigravityCursor.transcriptGeneration === undefined
          || (Number.isSafeInteger(antigravityCursor.transcriptGeneration)
            && antigravityCursor.transcriptGeneration >= 0))
        && (antigravityCursor.transcriptCursorComplete === undefined
          || typeof antigravityCursor.transcriptCursorComplete === 'boolean')
        && (antigravityCursor.lastServerRestartStep === undefined || isCursorStep(antigravityCursor.lastServerRestartStep))
        && cursorStepsValid && cursorIdsValid && cursorTailValid && cursorReleasedIdsValid && foldedRunsValid && launchStepsValid;
      const cursor = validCursor ? {
        transcriptPath: antigravityCursor.transcriptPath as string,
        transcriptFileIdentity: antigravityCursor.transcriptFileIdentity as string,
        ...(typeof antigravityCursor.transcriptMaxStepIndex === 'number'
          ? { transcriptMaxStepIndex: antigravityCursor.transcriptMaxStepIndex } : {}),
        ...(Array.isArray(antigravityCursor.transcriptConsumedSteps)
          ? { transcriptConsumedSteps: antigravityCursor.transcriptConsumedSteps.map((item: any) => ({
            type: item.type as string,
            ranges: item.ranges.map((range: any) => ({ start: range.start as number, end: range.end as number })),
          })) } : {}),
        ...(isJsonObject(antigravityCursor.transcriptConsumedRecordIds)
          ? { transcriptConsumedRecordIds: Object.fromEntries(
            Object.entries(antigravityCursor.transcriptConsumedRecordIds)
              .filter(([, count]) => Number.isSafeInteger(count) && (count as number) > 0)
              .map(([id, count]) => [id, count as number]),
          ) } : {}),
        ...(isJsonObject(cursorTail) ? { transcriptTail: {
          start: cursorTail.start as number, endOffset: cursorTail.endOffset as number,
          sha256: cursorTail.sha256 as string,
          ...(typeof cursorTail.mtimeMs === 'number' ? { mtimeMs: cursorTail.mtimeMs as number } : {}),
          ...(typeof cursorTail.ctimeMs === 'number' ? { ctimeMs: cursorTail.ctimeMs as number } : {}),
        } } : {}),
        ...(typeof antigravityCursor.transcriptCursorComplete === 'boolean'
          ? { transcriptCursorComplete: antigravityCursor.transcriptCursorComplete } : {}),
        ...(typeof antigravityCursor.transcriptGeneration === 'number'
          ? { transcriptGeneration: antigravityCursor.transcriptGeneration } : {}),
        ...(Array.isArray(cursorReleasedIds) && cursorReleasedIds.length > 0
          ? { releasedOrphanTaskIds: [...new Set(cursorReleasedIds)] }
          : {}),
        ...(antigravityCursor.lastServerRestartStep !== undefined ? { lastServerRestartStep: antigravityCursor.lastServerRestartStep } : {}),
        ...(foldedRuns?.length ? { foldedCommandRuns: foldedRuns.map(copyFoldedCommandRun) } : {}),
        ...(launchEntries?.length ? { backgroundLaunchSteps: Object.fromEntries(launchEntries) } : {}),
      } : undefined;
      const validStringArray = (value: unknown): boolean => value === undefined
        || (Array.isArray(value)
          && value.length <= MAX_SCHEDULED_FRONTIER_ITEMS
          && value.every(item => typeof item === 'string' && item.length > 0));
      const validScheduledFire = scheduledFire === undefined || (isJsonObject(scheduledFire)
        && typeof scheduledFire.fireId === 'string' && scheduledFire.fireId.length > 0
        && (scheduledFire.taskId === undefined || typeof scheduledFire.taskId === 'string')
        && (scheduledFire.replyAnchorTurnId === undefined || typeof scheduledFire.replyAnchorTurnId === 'string')
        && (scheduledFire.replyContextTurnId === undefined || typeof scheduledFire.replyContextTurnId === 'string'));
      const validOneShotScheduleTimers = scheduledFrontier?.oneShotScheduleTimers === undefined
        || (Array.isArray(scheduledFrontier.oneShotScheduleTimers)
          && scheduledFrontier.oneShotScheduleTimers.length <= MAX_SCHEDULED_FRONTIER_ITEMS
          && scheduledFrontier.oneShotScheduleTimers.every((timer: any) => isJsonObject(timer)
            && typeof timer.taskId === 'string' && timer.taskId.length > 0
            && (timer.runningStep === undefined
              || (Number.isSafeInteger(timer.runningStep) && timer.runningStep >= 0))
            && (timer.timerCondition === undefined || (isJsonObject(timer.timerCondition)
              && (timer.timerCondition.kind === 'any'
                || (timer.timerCondition.kind === 'sender'
                  && typeof timer.timerCondition.senderId === 'string'
                  && timer.timerCondition.senderId.length > 0))))));
      const validScheduledFrontier = scheduledFrontier === undefined || (isJsonObject(scheduledFrontier)
        && validStringArray(scheduledFrontier.activeDaemonTaskIds)
        && validStringArray(scheduledFrontier.scheduleDaemonTaskIds)
        && validStringArray(scheduledFrontier.oneShotScheduleTaskIds)
        && validOneShotScheduleTimers
        && validStringArray(scheduledFrontier.ignoredDaemonTaskIds));
      const scheduled = {
        ...(validScheduledFire && isJsonObject(scheduledFire) ? { scheduledFire: {
          fireId: scheduledFire.fireId as string,
          ...(typeof scheduledFire.taskId === 'string' ? { taskId: scheduledFire.taskId } : {}),
          ...(typeof scheduledFire.replyAnchorTurnId === 'string' ? { replyAnchorTurnId: scheduledFire.replyAnchorTurnId } : {}),
          ...(typeof scheduledFire.replyContextTurnId === 'string' ? { replyContextTurnId: scheduledFire.replyContextTurnId } : {}),
        } } : {}),
        ...(validScheduledFrontier && isJsonObject(scheduledFrontier) ? { scheduledFrontier: {
          ...(Array.isArray(scheduledFrontier.activeDaemonTaskIds) ? { activeDaemonTaskIds: [...new Set(scheduledFrontier.activeDaemonTaskIds as string[])] } : {}),
          ...(Array.isArray(scheduledFrontier.scheduleDaemonTaskIds) ? { scheduleDaemonTaskIds: [...new Set(scheduledFrontier.scheduleDaemonTaskIds as string[])] } : {}),
          ...(Array.isArray(scheduledFrontier.oneShotScheduleTaskIds) ? { oneShotScheduleTaskIds: [...new Set(scheduledFrontier.oneShotScheduleTaskIds as string[])] } : {}),
          ...(Array.isArray(scheduledFrontier.oneShotScheduleTimers) ? {
            oneShotScheduleTimers: [...new Map((scheduledFrontier.oneShotScheduleTimers as any[]).map(timer => [timer.taskId, {
              taskId: timer.taskId as string,
              ...(typeof timer.runningStep === 'number' ? { runningStep: timer.runningStep as number } : {}),
              ...(isJsonObject(timer.timerCondition) ? {
                timerCondition: timer.timerCondition.kind === 'any'
                  ? { kind: 'any' as const }
                  : { kind: 'sender' as const, senderId: timer.timerCondition.senderId as string },
              } : {}),
            }])).values()],
          } : {}),
          ...(Array.isArray(scheduledFrontier.ignoredDaemonTaskIds) ? { ignoredDaemonTaskIds: [...new Set(scheduledFrontier.ignoredDaemonTaskIds as string[])] } : {}),
        } } : {}),
      };
      // Optional export metadata is sanitized independently: a bad field falls
      // back to the legacy bounded rescan and must not discard the pending turn.
      const validDoubaoExport = isJsonObject(doubaoExport)
        && Number.isSafeInteger(doubaoExport.trajectoryOffset) && doubaoExport.trajectoryOffset >= 0
        && Array.isArray(doubaoExport.calls)
        && doubaoExport.calls.length <= MAX_DOUBAO_EXPORT_CALLS
        && doubaoExport.calls.every((call: any) => isJsonObject(call)
          && typeof call.id === 'string' && call.id.length > 0
          && (call.description === undefined || typeof call.description === 'string')
          && (call.anchor === undefined || typeof call.anchor === 'string')
          && (call.awaitingDeviceName === undefined || call.awaitingDeviceName === true));
      const durableDoubaoExport: DoubaoExportJournalState | undefined = validDoubaoExport ? {
        trajectoryOffset: doubaoExport.trajectoryOffset as number,
        calls: (doubaoExport.calls as any[]).map(call => ({
          id: call.id as string,
          ...(typeof call.description === 'string' ? { description: call.description as string } : {}),
          ...(typeof call.anchor === 'string' ? { anchor: call.anchor as string } : {}),
          ...(call.awaitingDeviceName === true ? { awaitingDeviceName: true as const } : {}),
        })),
      } : undefined;
      const plain = {
        ...rest,
        ...scheduled,
        ...(durableDoubaoExport ? { doubaoExport: durableDoubaoExport } : {}),
        ...(cursor ? { antigravityCursor: cursor } : {}),
        ...(typeof inputTextHash === 'string' && /^[a-f0-9]{64}$/.test(inputTextHash) ? { inputTextHash } : {}),
        ...(typeof wholeInputHash === 'string' && /^[a-f0-9]{64}$/.test(wholeInputHash) ? { wholeInputHash } : {}),
        ...(typeof claimedAtMs === 'number' && Number.isFinite(claimedAtMs) ? { claimedAtMs } : {}),
      };
      // Invalid optional merge evidence must not discard the pending answer
      // or invent delivery credit. Older journals have no such field.
      if (!isJsonObject(mergedExecution)
        || typeof mergedExecution.sourceTurnId !== 'string' || !mergedExecution.sourceTurnId
        || (mergedExecution.sourceSessionId !== undefined && typeof mergedExecution.sourceSessionId !== 'string')
        || !Array.isArray(mergedExecution.supersededTurnIds)
        || !mergedExecution.supersededTurnIds.length
        || mergedExecution.supersededTurnIds.length > MAX_MERGED_SUPERSEDED_TURNS
        || !mergedExecution.supersededTurnIds.every(id => typeof id === 'string' && id.length > 0)) return plain;
      return { ...plain, mergedExecution: {
        sourceTurnId: mergedExecution.sourceTurnId,
        ...(mergedExecution.sourceSessionId ? { sourceSessionId: mergedExecution.sourceSessionId } : {}),
        supersededTurnIds: [...new Set(mergedExecution.supersededTurnIds)],
      } };
    });
}

export function writeBridgeTurnJournal(path: string, pending: BridgeTurnJournalEntry[], acknowledgedIntentId?: string, acknowledgedNoticeId?: string): void {
  // Takeover/pruning callers may know only CLI marks. Until their exact ACK,
  // persisted final snapshots and notice obligations survive those operations.
  // ACKs settle obligations independently. If one obligation on a combined
  // entry is acknowledged, pin only the other one; re-pinning the old row
  // wholesale would resurrect the acknowledged final/notice on the next ACK.
  const pinned = readBridgeTurnJournal(path).flatMap(entry => {
    if (!entry.pendingFinal && !entry.pendingNotice) return [];
    const remaining = { ...entry };
    if (remaining.pendingFinal?.intentId === acknowledgedIntentId) delete remaining.pendingFinal;
    if (remaining.pendingNotice?.noticeId === acknowledgedNoticeId) delete remaining.pendingNotice;
    return remaining.pendingFinal || remaining.pendingNotice ? [remaining] : [];
  });
  pending = [...pending];
  for (const entry of pinned) {
    const index = pending.findIndex(item => item.turnId === entry.turnId && item.dispatchAttempt === entry.dispatchAttempt);
    if (index < 0) pending.push(entry);
    else {
      const merged: BridgeTurnJournalEntry = { ...entry, ...pending[index] };
      if (entry.pendingFinal && !merged.pendingFinal) merged.pendingFinal = entry.pendingFinal;
      if (entry.pendingNotice && !merged.pendingNotice) merged.pendingNotice = entry.pendingNotice;
      if (entry.pendingFinal && entry.handoffVersion === 1 && merged.handoffVersion === undefined) {
        merged.handoffVersion = 1;
      }
      pending[index] = merged;
    }
  }
  const retained = pending.filter(isRetainedJournalEntry);
  if (retained.length > MAX_JOURNAL_ENTRIES) throw new Error('final_output_handoff_backpressure');
  const slots = MAX_JOURNAL_ENTRIES - retained.length;
  const ordinary = pending.filter(entry => !isRetainedJournalEntry(entry));
  const selected = new Set([...retained, ...(slots > 0 ? ordinary.slice(-slots) : [])]);
  const bounded = pending.filter(entry => selected.has(entry));
  const payload: BridgeTurnJournalFile = { version: 1, pending: bounded };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, `${JSON.stringify(payload)}\n`, {
    mode: 0o600,
    followTargetSymlink: false,
    durable: Boolean(acknowledgedIntentId || acknowledgedNoticeId) || bounded.some(isRetainedJournalEntry),
  });
}

export function stageBridgeFinalOutput(path: string, snapshot: FinalOutputSnapshot, allowFinalSnapshot = false): void {
  const entries = readBridgeTurnJournal(path);
  let entry = entries.find(item => item.turnId === snapshot.output.turnId && item.dispatchAttempt === undefined);
  // Capacity may have prevented the original mark from reaching disk. The
  // completed native output itself is sufficient recovery data; never replay
  // this final-only entry as a business input or transcript mark.
  if (!entry && allowFinalSnapshot) {
    entry = { turnId: snapshot.output.turnId, handoffVersion: 1, markTimeMs: Date.now(), jsonlPath: 'final-output-snapshot', offsetAtMark: 0, pendingFinal: snapshot };
    entries.push(entry);
  }
  if (!entry || entry.handoffVersion !== 1) throw new Error('final_output_handoff_missing_admission');
  if (entry.pendingFinal && entry.pendingFinal.fingerprint !== snapshot.fingerprint) throw new Error('final_output_handoff_conflict');
  entry.pendingFinal = snapshot;
  writeBridgeTurnJournal(path, entries);
}

export function acknowledgeBridgeFinalOutput(path: string, snapshot: FinalOutputSnapshot): void {
  const entries = readBridgeTurnJournal(path);
  const entry = entries.find(item => item.pendingFinal?.intentId === snapshot.intentId);
  if (!entry) return;
  if (entry.pendingFinal?.fingerprint !== snapshot.fingerprint) throw new Error('final_output_handoff_ack_mismatch');
  const remaining = entries.filter(item => item !== entry);
  if (entry.pendingNotice) {
    const noticeOnly = { ...entry };
    delete noticeOnly.pendingFinal;
    remaining.push(noticeOnly);
  }
  if (remaining.length === 0) {
    removeJournalFileSync(path, { durable: true });
    return;
  }
  writeBridgeTurnJournal(path, remaining, snapshot.intentId);
}

/** Atomically turn a missing-final owner into a durable notice obligation.
 * The entry remains pinned until the daemon acknowledges its own durable record. */
export function stageBridgeTurnNotice(
  path: string,
  input: { turnId: string; noticeId: string; message: string; createdAtMs: number; silent?: boolean },
): void {
  if (!/^[a-f0-9]{32}$/.test(input.noticeId) || (!input.message && input.silent !== true) || Buffer.byteLength(input.message) > 8 * 1024
    || !Number.isFinite(input.createdAtMs)) throw new Error('invalid_bridge_notice');
  const entries = readBridgeTurnJournal(path);
  const index = entries.findIndex(item => item.turnId === input.turnId && item.dispatchAttempt === undefined);
  const existing = index >= 0 ? entries[index] : undefined;
  if (existing?.pendingNotice && existing.pendingNotice.noticeId !== input.noticeId) throw new Error('bridge_notice_conflict');
  const pendingNotice = { noticeId: input.noticeId, message: input.message, createdAtMs: input.createdAtMs,
    ...(input.silent ? { silent: true } : {}) };
  if (existing?.pendingFinal) {
    existing.pendingNotice = pendingNotice;
  } else {
    // A notice-only entry must be unusable by every business recovery path,
    // including Doubao's direct nativeUserProof lookup during live-pane attach.
    const noticeOnly: BridgeTurnJournalEntry = {
      turnId: input.turnId, markTimeMs: existing?.markTimeMs ?? input.createdAtMs,
      jsonlPath: 'structured-notice', offsetAtMark: 0, pendingNotice,
    };
    if (index < 0) entries.push(noticeOnly);
    else entries[index] = noticeOnly;
  }
  writeBridgeTurnJournal(path, entries);
}

/** ACK cleanup is replay-safe. A failed write leaves the worker copy pending. */
export function acknowledgeBridgeTurnNotice(path: string, turnId: string, noticeId: string): void {
  const entries = readBridgeTurnJournal(path);
  const entry = entries.find(item => item.pendingNotice?.noticeId === noticeId);
  if (!entry) return;
  if (entry.turnId !== turnId) throw new Error('bridge_notice_ack_mismatch');
  let remaining = entries.filter(item => item !== entry);
  if (entry.pendingFinal) {
    const finalOnly = { ...entry };
    delete finalOnly.pendingNotice;
    remaining.push(finalOnly);
  }
  if (remaining.length === 0) {
    removeJournalFileSync(path, { durable: true });
    return;
  }
  writeBridgeTurnJournal(path, remaining, undefined, noticeId);
}

export function appendBridgeTurnJournalEntry(path: string, entry: BridgeTurnJournalEntry): void {
  const pending = readBridgeTurnJournal(path)
    .filter(existing => !(existing.turnId === entry.turnId && existing.dispatchAttempt === entry.dispatchAttempt));
  pending.push(entry);
  writeBridgeTurnJournal(path, pending);
}

export function removeBridgeTurnJournalEntry(
  path: string,
  turnId: string,
  dispatchAttempt?: number,
): void {
  const pending = readBridgeTurnJournal(path);
  const remaining = pending.filter(entry =>
    entry.pendingFinal || entry.pendingNotice || !(entry.turnId === turnId
      && (dispatchAttempt === undefined || entry.dispatchAttempt === dispatchAttempt)));
  if (remaining.length === pending.length) return;
  if (remaining.length === 0) {
    removeJournalFileSync(path);
    return;
  }
  writeBridgeTurnJournal(path, remaining);
}

export function clearBridgeTurnJournal(path: string): void {
  const pinned = readBridgeTurnJournal(path).filter(entry => !!entry.pendingFinal || !!entry.pendingNotice);
  if (pinned.length > 0) { writeBridgeTurnJournal(path, pinned); return; }
  removeJournalFileSync(path);
}

/** Slack for comparing a mark against a process start read from the OS: Linux
 *  derives it from whole-second `btime` plus clock ticks, `ps -o lstart=` has
 *  one-second resolution. A mark is taken right before its input is written
 *  into a running CLI, seconds after that process started, so the slack only
 *  ever keeps a borderline entry. */
export const LIVE_CLI_START_TOLERANCE_MS = 2_000;

/** Pure restore filter: which journal entries may be re-marked on this
 *  worker generation? Scoped to the same transcript file (rotation between
 *  generations makes offset+fingerprint attribution unsafe) and bounded by
 *  age (stale partials are noise).
 *
 *  `liveCliStartedAtMs`: when the worker re-attaches a CLI that survived the
 *  previous worker, an entry marked before that process started was written
 *  into an earlier CLI generation that was replaced inside the old worker.
 *  Unless that replacement claimed it (its takeover was still queued when the
 *  old worker died), nothing will ever answer it again; restoring it would
 *  rewind the replay to that old mark and re-deliver everything the session
 *  answered since (#2727). */
export function selectRestorableBridgeTurns(
  entries: readonly BridgeTurnJournalEntry[],
  opts: { currentJsonlPath: string; nowMs?: number; maxAgeMs?: number; liveCliStartedAtMs?: number },
): BridgeTurnJournalEntry[] {
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? BRIDGE_TURN_RESTORE_MAX_AGE_MS;
  const liveCliStartedAtMs = opts.liveCliStartedAtMs;
  // This is a pure filter: it never rewrites timestamps. `markTimeMs` is the
  // attribution/replay lower bound for every consumer (Claude fingerprint scan
  // + cutoff, Codex future-checkpoint gate), so clamping it here would erase the
  // original evidence boundary. Future/non-finite expiry handling is the queue's
  // job via the separate `expiryAnchorMs` (#4960 R2 P2-1); Codex keeps its own
  // `markTimeMs <= nowMs` rejection. Non-finite marks are still excluded because
  // they cannot drive a valid replay cursor.
  return entries
    .filter(entry => !entry.pendingNotice
      && entry.jsonlPath === opts.currentJsonlPath
      && typeof entry.markTimeMs === 'number'
      && Number.isFinite(entry.markTimeMs)
      // Only PLAIN Lark IM turns are restorable. Durable turns
      // (dispatchAttempt set) have their own cross-restart recovery owner (the
      // daemon's persisted queuedActivation* write-ahead + receipt
      // auto-redispatch); restoring one from the journal would double-deliver
      // (recovered partial + re-dispatched attempt share a turnId but carry
      // different lastUuids, so the daemon dedupe can't collapse them). The
      // write side already skips journaling them; this is belt-and-braces for a
      // journal file left behind by a pre-fix build across an upgrade.
      && entry.dispatchAttempt === undefined)
    .filter(entry =>
      nowMs - entry.markTimeMs <= maxAgeMs
      && (liveCliStartedAtMs === undefined
        || (entry.claimedAtMs ?? entry.markTimeMs) >= liveCliStartedAtMs - LIVE_CLI_START_TOLERANCE_MS))
    .sort((a, b) => a.markTimeMs - b.markTimeMs);
}

/** A new CLI generation starts in the same worker process: every entry the
 *  retired generation(s) left — marked, or last claimed, at or before the
 *  retirement — is claimed by the new one at `claimedAtMs`. Nothing is
 *  dropped here: until the new generation writes the carried-over input or
 *  restart note (which marks the turn again), the entry is the turn's only
 *  durable record, and a worker killed in that window must leave it to the
 *  next process. Returns the entries and how many were claimed. */
export function claimRetiredGenerationEntries(
  entries: readonly BridgeTurnJournalEntry[],
  retiredAtMs: number,
  claimedAtMs: number,
): { entries: BridgeTurnJournalEntry[]; claimed: number } {
  let claimed = 0;
  const next = entries.map(entry => {
    if ((entry.claimedAtMs ?? entry.markTimeMs) > retiredAtMs) return entry;
    claimed++;
    return { ...entry, claimedAtMs };
  });
  return { entries: next, claimed };
}

/** After the claiming generation wrote an input: a claimed entry whose turn
 *  is no longer queued in memory was either taken over — its re-mark already
 *  replaced it — or never will be (no carryover, no restart note under its
 *  id). Left on disk, the latter would be restored by the next worker process
 *  as a turn IT interrupted, rewinding the replay to its old mark (#2727).
 *  Keeps unclaimed entries and claims whose turn is still waiting to be
 *  written. */
export function entriesStillOwned(
  entries: readonly BridgeTurnJournalEntry[],
  queuedTurnIds: ReadonlySet<string>,
): BridgeTurnJournalEntry[] {
  return entries.filter(entry => entry.claimedAtMs === undefined || queuedTurnIds.has(entry.turnId));
}

/**
 * One-shot latch that confines journal restore to a worker process's FIRST
 * bridge baseline. Extracted from worker.ts (like InflightInputTracker) so the
 * "restore at most once, only on the first baseline" rule is unit-testable.
 *
 * Why it exists: the journal recovers a plain-IM turn orphaned by a
 * CROSS-process death (daemon restart / worker crash) — there the whole worker
 * is new and no other recovery owner survives. But an IN-worker CLI restart
 * (crash-respawn / cwd-move / durable lease expiry) keeps the process alive, so
 * its InflightInputTracker carryover ALREADY re-delivers the interrupted plain
 * IM input as a full fresh answer. If the journal ALSO restored that turn on the
 * post-restart baseline, the recovered partial and the fresh answer — same
 * turnId, different lastUuid — would both reach Lark (the daemon dedupe can't
 * collapse them). The worker arms this latch on every watcher teardown, so only
 * the first baseline (the one with no competing recovery owner) may restore.
 */
export class BridgeRestoreGate {
  private consumed = false;

  /** True only on the first call after construction — the process's first
   *  baseline. Every later call (a post-restart baseline) returns false. Does
   *  NOT itself consume the latch: an empty-journal first baseline must still
   *  arm it via markGenerationRetired so a later restart can't restore. */
  mayRestoreOnThisBaseline(): boolean {
    return !this.consumed;
  }

  /** Arm the latch: a CLI generation has ended (watcher torn down), so any
   *  future baseline is an in-worker restart, never first-baseline recovery.
   *  Idempotent. */
  markGenerationRetired(): void {
    this.consumed = true;
  }
}
