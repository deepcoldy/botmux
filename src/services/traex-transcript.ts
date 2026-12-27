import { appliedReasoningSelectionFromRecord, type AppliedReasoningSelection } from './native-reasoning-observation.js';
/**
 * Reader for TRAE CLI (traex / traecli) per-session rollout JSONL.
 *
 * TRAE is a Codex-family CLI, but its terminal event is NOT byte-identical to
 * upstream Codex:
 *   - genuine user input is confirmed by event_msg `user_message` or, in
 *     TraeX 0.201.4 rollout dialect, event_msg `item_completed` with a
 *     `UserMessage` item; TRAE also writes internal runtime injections as
 *     response_item role=user messages, so those records alone are not
 *     user-attribution evidence;
 *   - assistant response_item messages have no `phase` and are emitted many
 *     times during tool use, so none of them is a safe turn boundary;
 *   - append-only `history_mutation` records carry the model-visible
 *     reasoning and tool call/result items. They are normalized into the same
 *     cosmetic CoT event shape used by Codex, without changing turn
 *     attribution or completion;
 *   - event_msg `task_complete` is the durable end-of-turn marker and carries
 *     the final visible text in `last_agent_message` (which may be empty).
 *     When it is empty the drainer consults the turn's assistant records: a
 *     `final_answer`-phase agent_message reconstructs a dropped final, and a
 *     commentary message ending in the nothing-to-send sentinel marks
 *     deliberate silence. Two newer dialects get the same treatment: an
 *     `item_completed` AgentMessage item (0.201.4+ mirrors the assistant
 *     message there, symmetric to the UserMessage user dialect) and a
 *     phase-less `agent_message` (a dialect that dropped the `phase` field,
 *     cf. codex >= 0.146) — the last of either is a final candidate unless it
 *     ends in the nothing-to-send sentinel, which marks deliberate silence.
 *     A non-null `error` payload maps the terminal to `failed` (mirroring the
 *     Codex drainer) so a model-endpoint failure surfaces its real reason
 *     instead of the misleading "completed but empty" diagnostic.
 *   - Directory layout differs: sessions live under
 *     ~/.trae/cli/sessions/<YYYY>/<MM>/<DD>/rollout-<ts>-<uuid>.jsonl
 *     (note the extra `cli/` level vs Codex's ~/.codex/sessions/...).
 *
 * This module therefore owns a small TRAE-specific incremental reader while
 * reusing the Codex queue event shape and history helpers.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  type BigIntStats,
  type Dirent,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { nativeGoalFromEvent, type NativeGoalState } from './native-goal-state.js';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { boundedPublicCommentary } from './codex-app-cot.js';
import { isTraexQuotaError, TRAEX_QUOTA_ERROR_CODE } from './traex-quota.js';
import { isTraexModelAccessError, TRAEX_MODEL_ACCESS_ERROR_CODE } from './traex-model-access.js';
import { isTraexToolImageUploadError, TRAEX_TOOL_IMAGE_UPLOAD_ERROR_CODE } from './traex-tool-image-recovery.js';
import {
  splitCodexEventsByCutoff,
  type CodexBridgeEvent,
  type CodexCotEntry,
  type CodexDrainResult,
  codexCotEntriesFromResponseItem,
  codexTaskFailureCode,
  CODEX_OUTPUT_LIMIT_ERROR_CODE,
  isExactCodexOutputLimitError,
  safeFailureSummary,
  codexHistorySidIsOwned,
  readLatestRolloutRuntime,
  rolloutAbortErrorCode,
  runtimeFromTurnContext,
} from './codex-transcript.js';
import {
  BRIDGE_NOTHING_TO_SEND_SENTINEL,
  BRIDGE_NO_REPLY_SENTINEL_LEGACY,
} from './bridge-fallback-gate.js';
import { isInternalCodexSessionMeta } from './codex-session-meta.js';
import { openDatabaseSyncNow } from './sqlite-compat.js';
import { isBotmuxInjectedPrompt } from './resumable-session-discovery.js';
import { isBotmuxGoalObjective } from '../workflows/v3/contract.js';
import { stripBotmuxDisplayBlocks } from '../utils/prompt-display-strip.js';
import { traeHome, traeSessionsRoot, traeStateDbPath } from './traex-paths.js';
import { traexHistoryInputMatches, traexSkillInputAliases, stripTraexInputCorrelation } from './traex-skill-input.js';
import { probeProcessOpenFiles, type ProcessOpenFilesDenial } from '../utils/process-open-files.js';
import type { TraexNativeTurnLifecycleEvent } from '../core/traex-native-continuation.js';

export const TRAEX_CAPACITY_ERROR_CODE = 'traex_capacity_exceeded';

/** Inspect only a failed native terminal, never assistant/tool/screen text.
 * TraeX reports capacity refusal 3004 as codex_error_info="other". */
function isTraexCapacityError(error: unknown): boolean {
  let value = error;
  for (let depth = 0; depth < 6; depth++) {
    if (typeof value === 'string') {
      if (value.length > 8_192) return false;
      const message = value;
      try { value = JSON.parse(message); } catch {
        return /^The model is experiencing high traffic, please try again later \(3004\)\.?$/i.test(message.trim());
      }
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      value = record.error ?? record.message;
    } else return false;
  }
  return false;
}

/** A terminal may be adopted while its native turn is already running. Keep
 * that unfinished input with the live partition, preserving its real timestamp
 * and identity; completed history stays absorbed and can never be replayed. */
export function splitTraexAdoptEvents(events: readonly CodexBridgeEvent[], cutoff: number): {
  history: CodexBridgeEvent[]; live: CodexBridgeEvent[]; localSinceMs: number;
} {
  const split = splitCodexEventsByCutoff(events, cutoff);
  let inputIndex = -1;
  for (let i = split.history.length - 1; i >= 0; i--) {
    if (split.history[i]!.kind === 'user') { inputIndex = i; break; }
  }
  const input = split.history[inputIndex];
  const completed = split.history.slice(inputIndex + 1).some(event => event.kind === 'assistant_final'
    // A late terminal from an older native turn says nothing about this input.
    // Preserve the ordering fallback only when a legacy side lacks an id.
    && (!input?.sourceTurnId || !event.sourceTurnId || event.sourceTurnId === input.sourceTurnId));
  if (!input || completed) {
    return { ...split, localSinceMs: cutoff };
  }
  return {
    history: split.history.filter(event => event !== input),
    live: [input, ...split.live],
    localSinceMs: Math.min(cutoff, input.timestampMs),
  };
}

export interface TraexDrainResult extends CodexDrainResult {
  /** Latest executor-reported model observed in the drained complete records. */
  latestModel?: string;
  /** Latest executor-reported reasoning effort observed in complete records. */
  latestReasoningEffort?: string;
  /** Ordered native `task_started` / `task_complete` / `turn_aborted` edges
   *  observed in this drain, including nested subagent continuations whose
   *  `root_turn_id` differs from `turn_id` (kept off `events` so they never
   *  claim a Lark turn in `CodexBridgeQueue`). */
  nativeTurnLifecycle?: TraexNativeTurnLifecycleEvent[];
}

export interface TraexDrainOptions {
  /** Adopt mode: the adopted CLI is botmux-unaware, so the drainer must NOT
   *  synthesise a bare nothing-to-send sentinel for an empty final — the emit
   *  layer posts transcript text verbatim in adopt mode and the literal token
   *  would leak into Lark. Default false (synthesise, matching the non-adopt
   *  genuine-silence contract). */
  adoptMode?: boolean;
  /** Read-only probe: skip the per-turn agent_message cache mutations. Used by
   *  submit-confirmation probes that re-drain the same live rollout at a
   *  different offset and must not disturb the production drainer's pending
   *  turn state. */
  probe?: boolean;
  /** Restart scans need activity from a bounded tail that can start mid-turn.
   *  Submit-confirmation probes keep their existing user/terminal-only output. */
  includeHistoryCot?: boolean;
}

export interface TraexRuntimeSnapshot {
  model?: string;
  reasoningEffort?: string;
}

const TRAEX_SESSION_META_SCAN_MAX_BYTES = 4 * 1024 * 1024;
const TRAEX_STREAM_CHUNK_BYTES = 64 * 1024;
const TRAEX_ROLLOUT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const TRAEX_ROLLOUT_PENDING_TAIL_MAX_BYTES = 64 * 1024;
const TRAEX_HISTORY_MAX_LINE_BYTES = 1 * 1024 * 1024;
const TRAEX_OWNER_RECORD_MAX_BYTES = 64 * 1024;
const TRAEX_ROLLOUT_META_CACHE_MAX = 512;
const TRAEX_ROLLOUT_LOOKUP_INITIAL_BACKOFF_MS = 2_000;
const TRAEX_ROLLOUT_LOOKUP_MAX_BACKOFF_MS = 8_000;
const TRAEX_ROLLOUT_LOOKUP_MISS_CACHE_MAX = 256;
const TRAEX_YEAR_DIR_RE = /^\d{4}$/;
const TRAEX_MONTH_DIR_RE = /^(?:0[1-9]|1[0-2])$/;
const TRAEX_DAY_DIR_RE = /^(?:0[1-9]|[12]\d|3[01])$/;
const TRAEX_ROLLOUT_SESSION_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jsonl$/i;

const OPEN_REGULAR_NOFOLLOW_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

type OpenRegularFileResult =
  | { ok: true; fd: number; stat: Stats }
  | { ok: false; code?: string };

function openRegularFileNoFollowWithCode(path: string): OpenRegularFileResult {
  let fd: number | undefined;
  try {
    fd = openSync(path, OPEN_REGULAR_NOFOLLOW_FLAGS);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      closeSync(fd);
      return { ok: false };
    }
    return { ok: true, fd, stat };
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
    return { ok: false, ...(code ? { code } : {}) };
  }
}

/** Open a regular file without following leaf symlinks or blocking on FIFOs.
 *  Verifies `fstatSync(fd).isFile()` on the opened descriptor and closes/fails
 *  closed on any non-regular file (FIFO, directory, device, symlink). */
function openRegularFileNoFollow(path: string): { fd: number; stat: Stats } | undefined {
  const opened = openRegularFileNoFollowWithCode(path);
  return opened.ok ? { fd: opened.fd, stat: opened.stat } : undefined;
}

function normalizeNonNegativeByteOffset(offset: number): number {
  return Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
}

function decodeBoundedUtf8Prefix(
  chunks: readonly Buffer[],
  totalBytes: number,
  maxBytes: number,
): string {
  if (totalBytes <= 0 || maxBytes <= 0) return '';
  const limit = Math.min(totalBytes, maxBytes);
  const out = Buffer.allocUnsafe(limit);
  let copied = 0;
  for (const chunk of chunks) {
    if (copied >= limit) break;
    const n = Math.min(chunk.length, limit - copied);
    chunk.copy(out, copied, 0, n);
    copied += n;
  }
  let end = copied;
  if (totalBytes > maxBytes) {
    while (end > 0 && (out[end - 1]! & 0xc0) === 0x80) {
      end -= 1;
    }
    if (end > 0) {
      const lead = out[end - 1]!;
      const seqLen = lead < 0x80 ? 1
        : (lead & 0xe0) === 0xc0 ? 2
        : (lead & 0xf0) === 0xe0 ? 3
        : (lead & 0xf8) === 0xf0 ? 4
        : 1;
      if (copied - (end - 1) < seqLen) {
        end -= 1;
      }
    }
  }
  return out.subarray(0, end).toString('utf8');
}

interface TraexRolloutLookupMiss {
  nextFilesystemScanAtMs: number;
  backoffMs: number;
}

/** Per-process fallback throttle. The authoritative SQLite lookup still runs
 *  on every call, so a newly indexed rollout attaches immediately; only the
 *  compatibility filesystem scan is delayed after repeated misses. */
const traexRolloutLookupMisses = new Map<string, TraexRolloutLookupMiss>();

/** Extract the stable TRAE thread id from a rollout filename.
 *
 * Older releases used `rollout-<ts>-<thread-id>.jsonl`. TraeX 0.209.1 also
 * writes resumed history segments as
 * `rollout-<ts>-<thread-id>_<first-turn-id>.jsonl`. The suffix after `_` is a
 * turn id, not a new resumable session id. The generic Codex parser selects
 * the final UUID and therefore cannot be used for TRAE segmented rollouts. */
export function traexSessionIdFromRolloutPath(path: string): string | undefined {
  return TRAEX_ROLLOUT_SESSION_RE.exec(basename(path))?.[1];
}

type DatabaseSyncLike = {
  prepare(sql: string): StatementSyncLike;
  close(): void;
};
type StatementSyncLike = {
  get(...params: unknown[]): any;
  all(...params: unknown[]): any[];
};

function withTraeDb<T>(fn: (db: DatabaseSyncLike) => T, dbPath = traeStateDbPath()): T | null {
  if (!existsSync(dbPath)) return null;
  // Runtime-agnostic open: `node:sqlite` on Node, `bun:sqlite` on the compiled
  // single-file binary. This MUST NOT go back to requiring `node:sqlite`
  // directly — botmux ships as a `bun build --compile` executable, and taking
  // that path there loses TRAE session lookup silently (the shim's null return
  // is indistinguishable from "no db", so resume/verification just degrades
  // with no error). See src/services/sqlite-compat.ts.
  //
  // NOTE for future merges: this file arrived from master with a direct
  // `createRequire('node:sqlite')` and produced NO merge conflict, because the
  // logic had moved here from the traex adapter — where the Bun fix lived. A
  // clean merge is not a correct merge; re-check this call whenever the file
  // moves again.
  const db = openDatabaseSyncNow(dbPath, { readOnly: true }) as DatabaseSyncLike | null;
  if (!db) return null;
  try {
    return fn(db);
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** Cheap per-thread identity / ordering data — no prompt-bearing columns, so
 *  it can be read for every thread on each /adopt. */
export interface TraexThreadIndexEntry {
  id: string;
  cwd?: string;
  rolloutPath?: string;
  updatedAtMs?: number;
}

/** Prompt-derived data. Read only for the threads a picker actually inspects
 *  (see readTraexThreadDetails): prompts can be tens of KiB each. */
export interface TraexThreadDetails {
  id: string;
  /** DISPLAY ONLY. What TraeX itself shows for the thread: `threads.name`
   *  (0.208+, written by `/rename` and TraeX's own auto-naming) else the legacy
   *  `threads.title`. Omitted when that text is itself botmux-shaped (an
   *  envelope / the v3 goal objective), so it is never rendered — but it never
   *  decides origin either way. */
  title?: string;
  /** ORIGIN EVIDENCE: the thread's original first input, `threads.preview`.
   *  Unlike `title` / `name` / `first_user_message`, which TraeX rewrites
   *  (0.210 moves `title` and `first_user_message` to a later input), `preview`
   *  keeps what the thread started with. Absent (older schemas, or not yet
   *  written) → the rollout's first-turn rule decides origin instead. */
  firstUserMessage?: string;
  /** `firstUserMessage` is a botmux envelope or botmux v3's own `/goal`
   *  objective: botmux started this thread. */
  botmuxOrigin?: boolean;
}

type TraexThreadRow = {
  id?: unknown;
  name?: unknown;
  title?: unknown;
  preview?: unknown;
  cwd?: unknown;
  rolloutPath?: unknown;
  updatedAt?: unknown;
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function traexUpdatedAtMs(value: unknown): number | undefined {
  const timestamp = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  return timestamp >= 1_000_000_000_000 ? timestamp : timestamp * 1000;
}

function normalizeTraexThreadIndexEntry(row: TraexThreadRow | undefined): TraexThreadIndexEntry | undefined {
  const id = nonEmptyString(row?.id);
  if (!id) return undefined;
  const cwd = nonEmptyString(row?.cwd);
  const rolloutPath = nonEmptyString(row?.rolloutPath);
  const updatedAtMs = traexUpdatedAtMs(row?.updatedAt);
  return {
    id,
    ...(cwd ? { cwd } : {}),
    ...(rolloutPath ? { rolloutPath } : {}),
    ...(updatedAtMs ? { updatedAtMs } : {}),
  };
}

/** botmux-generated text: a Lark envelope or botmux v3's own `/goal` objective. */
function isBotmuxShapedText(text: string): boolean {
  return isBotmuxInjectedPrompt(text.trim()) || isBotmuxGoalObjective(text);
}

function normalizeTraexThreadDetails(row: TraexThreadRow | undefined): TraexThreadDetails | undefined {
  const id = nonEmptyString(row?.id);
  if (!id) return undefined;
  // Origin comes from first-turn evidence only — `preview`, the original first
  // input. Mutable display fields can't decide it in either direction: an
  // external thread whose name / later prompt holds an envelope stays
  // external, and a botmux thread renamed to something clean stays botmux.
  // Without `preview` the rollout's first-turn rule decides (resume) or origin
  // stays unknown (live: only the display-safety check below applies).
  const firstUserMessage = nonEmptyString(row?.preview);
  const botmuxOrigin = firstUserMessage !== undefined && isBotmuxShapedText(firstUserMessage);
  // Display safety, not origin: a title that is itself an envelope / the goal
  // objective (≤0.207 defaulted the title to the first prompt) is never shown.
  // An envelope-less bare (transcript + solo) follow-up also defaults to the
  // first prompt on ≤0.207 DBs; structural origin detection can't see that
  // shape, so strip botmux's appended internal <botmux_formatting> block from
  // the display title here (#2716). This one normalizer feeds both the picker
  // resume row (RolloutSessionMetadata.title) and readTraexThreadTitle.
  const rawTitle = [nonEmptyString(row?.name), nonEmptyString(row?.title)]
    .find(text => text !== undefined && !isBotmuxShapedText(text));
  // Consumers (readTraexThreadTitle, discovery truncateTitle) already collapse
  // whitespace, so keep the strip block-only here. A title that consisted
  // entirely of internal blocks drops to undefined (same as an empty title).
  const strippedTitle = rawTitle === undefined ? undefined : stripBotmuxDisplayBlocks(rawTitle);
  const title = strippedTitle !== undefined && strippedTitle.trim() ? strippedTitle : undefined;
  return {
    id,
    ...(title ? { title } : {}),
    ...(firstUserMessage ? { firstUserMessage } : {}),
    ...(botmuxOrigin ? { botmuxOrigin } : {}),
  };
}

/** `threads` columns these readers understand, as `[column, alias]`, split so
 *  the per-/adopt full scan never touches prompt-bearing text. The set drifts
 *  across TraeX releases (`name`/`preview` are 0.208+, very old DBs lack
 *  `first_user_message`), and selecting a missing column throws — which
 *  withTraeDb would swallow into "no metadata at all". Project only the columns
 *  the live schema has and NULL the rest. */
type TraexThreadColumns = ReadonlyArray<readonly [string, keyof TraexThreadRow]>;
const TRAEX_THREAD_INDEX_COLUMNS: TraexThreadColumns = [
  ['cwd', 'cwd'],
  ['rollout_path', 'rolloutPath'],
  ['updated_at', 'updatedAt'],
];
const TRAEX_THREAD_DETAIL_COLUMNS: TraexThreadColumns = [
  ['name', 'name'],
  ['title', 'title'],
  ['preview', 'preview'],
];
/** Bound on `IN (…)` parameters per detail query (SQLite's default limit is
 *  far higher; this just keeps statements small). */
const TRAEX_THREAD_DETAIL_BATCH = 200;

function traexThreadSelect(db: DatabaseSyncLike, wanted: TraexThreadColumns): string | undefined {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name?: unknown }>)
      .map(column => column.name),
  );
  if (!columns.has('id')) return undefined;
  const projection = wanted.map(([column, alias]) =>
    columns.has(column) ? `${column} AS ${alias}` : `NULL AS ${alias}`);
  return `SELECT id, ${projection.join(', ')} FROM threads`;
}

/** Every thread's identity / ordering data (cwd, rollout path, updated_at) —
 *  enough to order resume candidates by native activity. Best-effort: an
 *  older/missing/corrupt database yields an empty map and callers fall back to
 *  parsing rollout JSONL. */
export function readTraexThreadIndex(
  dbPath = traeStateDbPath(),
): ReadonlyMap<string, TraexThreadIndexEntry> {
  return withTraeDb((db) => {
    const out = new Map<string, TraexThreadIndexEntry>();
    const select = traexThreadSelect(db, TRAEX_THREAD_INDEX_COLUMNS);
    if (!select) return out;
    for (const row of db.prepare(select).all() as TraexThreadRow[]) {
      const entry = normalizeTraexThreadIndexEntry(row);
      if (entry) out.set(entry.id, entry);
    }
    return out;
  }, dbPath) ?? new Map<string, TraexThreadIndexEntry>();
}

/** Title / first prompt / origin for just these threads — the candidates a
 *  picker is about to show. Prompt columns are read whole on purpose: origin
 *  detection needs the envelope's closing tags and trailing footer, which can
 *  sit tens of KiB into a long pasted prompt, so a prefix cut would turn a
 *  botmux thread into a false "external" one. */
export function readTraexThreadDetails(
  ids: readonly string[],
  dbPath = traeStateDbPath(),
): ReadonlyMap<string, TraexThreadDetails> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map<string, TraexThreadDetails>();
  return withTraeDb((db) => {
    const out = new Map<string, TraexThreadDetails>();
    const select = traexThreadSelect(db, TRAEX_THREAD_DETAIL_COLUMNS);
    if (!select) return out;
    for (let start = 0; start < unique.length; start += TRAEX_THREAD_DETAIL_BATCH) {
      const batch = unique.slice(start, start + TRAEX_THREAD_DETAIL_BATCH);
      const rows = db.prepare(`${select} WHERE id IN (${batch.map(() => '?').join(', ')})`)
        .all(...batch) as TraexThreadRow[];
      for (const row of rows) {
        const details = normalizeTraexThreadDetails(row);
        if (details) out.set(details.id, details);
      }
    }
    return out;
  }, dbPath) ?? new Map<string, TraexThreadDetails>();
}

/** Resolve one live TraeX session's native title for the /adopt picker.
 *
 *  Live discovery (tmux / herdr / zellij) never runs the rollout parser, so the
 *  index evidence is applied here: a thread whose original first input
 *  (`preview`) is botmux's gets `undefined` — the project-dir fallback — and a
 *  title that is itself botmux-shaped is never returned (readTraexThreadDetails
 *  drops it), so a Lark envelope can't be rendered as the card title even when
 *  origin is unknown (no `preview`). Returned untruncated; display cleaning
 *  lives with the other live titles (traexLiveTitle in core/session-discovery). */
export function readTraexThreadTitle(
  cliSessionId: string,
  dbPath = traeStateDbPath(),
): string | undefined {
  if (!cliSessionId) return undefined;
  const details = readTraexThreadDetails([cliSessionId], dbPath).get(cliSessionId);
  if (!details?.title || details.botmuxOrigin) return undefined;
  return details.title.replace(/\s+/g, ' ').trim() || undefined;
}

type TraexRolloutKind = 'user' | 'internal' | 'legacy' | 'empty' | 'pending';

interface TraexRolloutRef {
  path: string;
  cliSessionId: string;
  kind: TraexRolloutKind;
  startedAtMs?: number;
}

const traexRolloutMetaCache = new Map<string, {
  kind: TraexRolloutKind;
  startedAtMs?: number;
}>();

/** Per-rollout `agent_message` state for the CURRENTLY OPEN turn, retained
 *  across drain calls. A turn's commentary/final_answer records are almost
 *  always drained in earlier polls than its `task_complete` (turns run for
 *  minutes while the poller runs on the second scale), so same-batch state
 *  would never see them. Reset on every `user_message` (turn start) and
 *  consumed/cleared by `task_complete`/`turn_aborted` (turn end); a turn that
 *  terminates without either leaves at most one stale entry, bounded by the
 *  same cap/eviction as traexRolloutMetaCache. */
interface TraexPendingAgentMessages {
  /** Last commentary-phase `agent_message` since the turn's user_message.
   *  Its trailing sentinel is the deliberate-silence signal. */
  lastCommentary?: string;
  /** Last final_answer-phase `agent_message` since the turn's user_message.
   *  Defensive reconstruction source when task_complete drops the final it
   *  actually produced. */
  lastFinalAnswer?: string;
  /** Last `item_completed` AgentMessage item text since the turn's
   *  user_message. TraeX 0.201.4+ can mirror the assistant message as an
   *  item_completed item (symmetric to the UserMessage user dialect), so the
   *  last one is a final candidate. NOT phase-guaranteed: a candidate ending
   *  in the nothing-to-send sentinel is deliberate-silence narration, and the
   *  sentinel guard at task_complete distinguishes the two. */
  agentItems?: Map<string, { text: string; phase?: string; canonical: boolean }>;
  /** Last PHASE-LESS `agent_message` since the turn's user_message. A dialect
   *  that dropped the `phase` field (cf. codex >= 0.146) makes commentary and
   *  final byte-identical, so the last phase-less message is the best final
   *  candidate — same sentinel guard as lastAgentItemText. */
  lastAgentMessageNoPhase?: string;
}

interface TraexPendingAgentTurns {
  turns: Map<string, TraexPendingAgentMessages>;
  activeKey?: string;
}

const traexPendingAgentCache = new Map<string, TraexPendingAgentTurns>();
const TRAEX_PENDING_AGENT_CACHE_MAX = 512;
const TRAEX_PENDING_AGENT_TURNS_PER_PATH_MAX = 64;
const TRAEX_PENDING_AGENT_ITEMS_PER_TURN_MAX = 64;

/** New and legacy user event dialects can mirror one another in the same
 * rollout. Keep de-duplication scoped to a rollout and its stable turn id:
 * identical prompts in distinct turns must remain distinct local turns. */
const traexSeenUserTurns = new Map<string, Map<string, string | undefined>>();
/** One native turn may contain several real UserMessage items. Track their
 * ids separately from the legacy turn-level mirror claim. */
interface TraexSeenUserItems {
  messages: Map<string, string>;
  turnCounts: Map<string, number>;
}
const traexSeenUserItems = new Map<string, TraexSeenUserItems>();
/** TraeX can write the legacy and item_completed user records in either order.
 * Remember the one missing counterpart across incremental drains. The state
 * belongs only to the currently open native turn and is cleared at its
 * terminal edge, so a same-text prompt in the next turn remains real input. */
interface TraexPendingUserMirror {
  text: string;
  timestampMs: number;
  expected: 'legacy' | 'item' | 'terminal';
  sourceTurnId?: string;
  agentStateKey?: string;
  /** A native successor was allowed to start while this id-less legacy turn
   * stayed queued, so a terminal may need to bind it if its item mirror never
   * arrives. */
  preservedBeforeSuccessor?: boolean;
}
interface TraexDrainUserMirror extends TraexPendingUserMirror {
  /** Set only for a legacy event emitted by this drain, so its item mirror can
   * upgrade that event in place without changing chronological turn order. */
  eventIndex?: number;
}
const traexPendingUserMirrors = new Map<string, TraexPendingUserMirror[]>();
const TRAEX_SEEN_USER_TURN_PATHS_MAX = 512;
const TRAEX_SEEN_USER_TURNS_PER_PATH_MAX = 4096;
const TRAEX_PENDING_USER_MIRRORS_PER_PATH_MAX = 64;
const TRAEX_LEGACY_USER_MIRROR_WINDOW_MS = 5_000;

function claimTraexUserItem(
  seen: TraexSeenUserItems,
  turnId: string | undefined,
  itemId: string | undefined,
): 'first' | 'additional' | 'duplicate' | undefined {
  if (!turnId || !itemId) return undefined;
  const key = JSON.stringify([turnId, itemId]);
  if (seen.messages.has(key)) return 'duplicate';
  const count = seen.turnCounts.get(turnId) ?? 0;
  seen.messages.set(key, turnId);
  seen.turnCounts.set(turnId, count + 1);
  if (seen.messages.size > TRAEX_SEEN_USER_TURNS_PER_PATH_MAX) {
    const [oldestKey, oldestTurn] = seen.messages.entries().next().value!;
    seen.messages.delete(oldestKey);
    const remaining = seen.turnCounts.get(oldestTurn)! - 1;
    if (remaining > 0) seen.turnCounts.set(oldestTurn, remaining);
    else seen.turnCounts.delete(oldestTurn);
  }
  return count > 0 ? 'additional' : 'first';
}

function claimTraexUserTurn(path: string, turnId: unknown, legacyStateKey?: string): boolean {
  if (typeof turnId !== 'string' || turnId.length === 0) return true;
  let seen = traexSeenUserTurns.get(path);
  if (!seen) {
    seen = new Map<string, string | undefined>();
    traexSeenUserTurns.set(path, seen);
    if (traexSeenUserTurns.size > TRAEX_SEEN_USER_TURN_PATHS_MAX) {
      const oldestPath = traexSeenUserTurns.keys().next().value;
      if (oldestPath) traexSeenUserTurns.delete(oldestPath);
    }
  }
  if (seen.has(turnId)) return false;
  seen.set(turnId, legacyStateKey);
  if (seen.size > TRAEX_SEEN_USER_TURNS_PER_PATH_MAX) {
    const oldestTurnId = seen.keys().next().value;
    if (oldestTurnId) seen.delete(oldestTurnId);
  }
  return true;
}

function rememberTraexUserMirrors(path: string, pending: readonly TraexPendingUserMirror[]): void {
  if (pending.length === 0) {
    traexPendingUserMirrors.delete(path);
    return;
  }
  traexPendingUserMirrors.set(path, pending.slice(-TRAEX_PENDING_USER_MIRRORS_PER_PATH_MAX));
  if (traexPendingUserMirrors.size > TRAEX_SEEN_USER_TURN_PATHS_MAX) {
    const oldestPath = traexPendingUserMirrors.keys().next().value;
    if (oldestPath) traexPendingUserMirrors.delete(oldestPath);
  }
}

function takeExpectedTraexUserMirror(
  pending: TraexDrainUserMirror[],
  expected: TraexPendingUserMirror['expected'],
  text: string,
  timestampMs: number,
): TraexDrainUserMirror | undefined {
  // Transcript timestamps are chronological. Expired candidates cannot be a
  // later mirror and retaining them could consume a genuine repeated prompt.
  expireTraexUserMirrors(pending, timestampMs);
  const index = pending.findIndex(candidate => candidate.expected === expected
    && candidate.text === text
    && timestampMs >= candidate.timestampMs);
  if (index < 0) return undefined;
  return pending.splice(index, 1)[0];
}

function shouldPreserveUnboundLegacyPredecessor(
  pending: TraexDrainUserMirror[],
  sourceTurnId: string | undefined,
  timestampMs: number,
): boolean {
  // A native-id user can be a typed-ahead successor whose event arrives
  // before the item mirror that will bind an already-started legacy turn.
  // Keep that id-less predecessor alive until the delayed mirror/terminal can
  // identify it. Apply this to every supported native user dialect.
  expireTraexUserMirrors(pending, timestampMs);
  if (sourceTurnId === undefined) return false;
  const predecessor = pending.find(
    candidate => candidate.expected === 'item' && !candidate.sourceTurnId,
  );
  if (!predecessor) return false;
  predecessor.preservedBeforeSuccessor = true;
  return true;
}

function expireTraexUserMirrors(pending: TraexDrainUserMirror[], timestampMs: number): void {
  for (let index = pending.length - 1; index >= 0; index--) {
    // Once a native successor has started behind an id-less legacy turn, this
    // candidate is the only durable evidence that a later native terminal
    // belongs to that predecessor. A normal model turn can outlive the short
    // dialect-mirror window, so retain it until its mirror/bind/terminal
    // consumes it (the per-path mirror cap still bounds retained state).
    if (pending[index].preservedBeforeSuccessor) continue;
    const ageMs = timestampMs - pending[index].timestampMs;
    if (ageMs > TRAEX_LEGACY_USER_MIRROR_WINDOW_MS) pending.splice(index, 1);
  }
}

function takeTraexUserMirrorAtTerminal(
  pending: TraexDrainUserMirror[],
  sourceTurnId: string,
  nativeUserWasSeen: boolean,
  legacyStateKey?: string,
): TraexDrainUserMirror | undefined {
  // A paired legacy-first turn leaves a terminal marker, while item-first
  // state carries its id directly. Prefer either exact match so a terminal
  // cannot consume a source-less candidate belonging to a typed-ahead turn.
  const exactIndex = pending.findIndex(candidate => candidate.sourceTurnId === sourceTurnId);
  if (exactIndex >= 0) {
    const exact = pending[exactIndex];
    // Every item in a merged turn shares this one terminal. Leaving another
    // item's legacy mirror behind can swallow a same-text input in the next
    // native turn while the short mirror window is still open.
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].sourceTurnId === sourceTurnId) pending.splice(i, 1);
    }
    return exact;
  }
  if (legacyStateKey !== undefined) {
    const replayIndex = pending.findIndex(candidate => candidate.agentStateKey === legacyStateKey);
    if (replayIndex >= 0) return pending.splice(replayIndex, 1)[0];
  }
  // A terminal for a turn whose native user record was already observed must
  // not consume an earlier id-less legacy turn. That predecessor can only be
  // identified by the first unseen native id that reaches its mirror or
  // terminal edge.
  if (nativeUserWasSeen) return undefined;
  // A legacy-only dialect never reveals the id until terminal. In that case
  // retire only the oldest unmatched legacy turn, preserving queued inputs.
  const legacyIndex = pending.findIndex(candidate => candidate.expected === 'item');
  if (legacyIndex < 0) return undefined;
  return pending.splice(legacyIndex, 1)[0];
}

function itemCompletedUserText(item: unknown): string {
  if (!item || typeof item !== 'object') return '';
  const record = item as { type?: unknown; content?: unknown };
  if (record.type !== 'UserMessage' || !Array.isArray(record.content)) return '';
  const parts: string[] = [];
  for (const block of record.content) {
    if (!block || typeof block !== 'object') continue;
    const textBlock = block as { type?: unknown; text?: unknown };
    if (textBlock.type === 'text' && typeof textBlock.text === 'string') {
      parts.push(textBlock.text);
    }
  }
  return parts.join('');
}

/** Assistant-side mirror of itemCompletedUserText: extract the text of an
 *  item_completed `AgentMessage` item. TraeX 0.201.4+ can emit the assistant
 *  message in this shape (symmetric to the UserMessage user dialect), and a
 *  later dialect may drop the agent_message phase field, so the drainer
 *  tracks the last AgentMessage item as a final candidate. The block type is
 *  accepted as 'Text' (observed TraeX 0.201.4 shape), 'output_text' (upstream
 *  Responses API shape) or lowercase 'text' so dialect drift doesn't silently
 *  drop the final; non-text blocks (reasoning, tool calls) carry no `text`
 *  field and are skipped. */
function itemCompletedAgentText(item: unknown): string {
  if (!item || typeof item !== 'object') return '';
  const record = item as { type?: unknown; content?: unknown };
  if (record.type !== 'AgentMessage' || !Array.isArray(record.content)) return '';
  const parts: string[] = [];
  for (const block of record.content) {
    if (!block || typeof block !== 'object') continue;
    const textBlock = block as { type?: unknown; text?: unknown };
    if (typeof textBlock.text !== 'string') continue;
    if (textBlock.type === 'Text'
      || textBlock.type === 'text'
      || textBlock.type === 'output_text') {
      parts.push(textBlock.text);
    }
  }
  return parts.join('');
}

/** TraeX persists the model-visible conversation in `history_mutation`
 * records. Unlike its diagnostic `exec_command_end` / `patch_apply_end`
 * events, these append records contain both the original tool call and its
 * returned content, in model order. Normalize the array-shaped tool output to
 * the string shape understood by the shared Codex CoT extractor. */
function traexDisplayCompletions(payload: any, sourceSessionId?: string): any[] {
  if (payload?.operation !== 'append' || !Array.isArray(payload.display_completions)) return [];
  return payload.display_completions.filter((completion: any) =>
    completion && typeof completion === 'object'
    && typeof completion.turn_id === 'string' && completion.turn_id
    && completion.turn_id === payload.turn_id
    && (!sourceSessionId || completion.thread_id === sourceSessionId));
}

/** Verified user input carried by one TraeX rollout record, for /adopt
 *  history discovery: `history_mutation` display completions of type
 *  UserMessage (0.208+, same turn/thread validation the bridge uses) and the
 *  0.201.4 `item_completed` UserMessage mirror. The record's raw model-visible
 *  `items` are deliberately NOT returned — TraeX also writes runtime
 *  injections there as `role: user`, so they cannot decide session origin. */
export function traexRolloutUserInputs(
  rec: Record<string, unknown>,
  sourceSessionId?: string,
): string[] {
  const payload = rec.payload as any;
  if (rec.type === 'history_mutation') {
    return traexDisplayCompletions(payload, sourceSessionId)
      .filter((completion: any) => completion.item?.type === 'UserMessage')
      .map((completion: any) => itemCompletedUserText(completion.item).trim())
      .filter(Boolean);
  }
  if (rec.type === 'event_msg' && payload?.type === 'item_completed') {
    const text = itemCompletedUserText(payload.item).trim();
    return text ? [text] : [];
  }
  return [];
}

const TRAEX_COT_PATHS_MAX = 128;
const TRAEX_COT_ITEMS_PER_PATH_MAX = 4096;
const traexCotProgress = new Map<string, { offset: number; seen: Set<string>; outcomes: Map<string, number> }>();

// Diagnostic completions precede the model-visible results, sometimes by a poll.
// A code-mode subcommand can prove a failure, but cannot certify its parent.
function rememberTraexOutcome(outcomes: Map<string, number>, turnId: string, item: any): void {
  if (!item || typeof item.id !== 'string' || !item.id
    || !['CommandExecution', 'FileChange', 'McpToolCall'].includes(item.type)) return;
  const code = Number.isSafeInteger(item.exit_code) ? item.exit_code
    : item.status === 'failed' ? 1 : item.status === 'completed' ? 0 : undefined;
  if (code === undefined) return;
  const parent = /^code-mode-[^:]+:[^:]+:([^:]+):exec-.+$/.exec(item.id)?.[1];
  if (parent && code === 0) return;
  const key = JSON.stringify([turnId, parent ?? item.id]);
  if (!outcomes.get(key)) outcomes.set(key, code);
  if (outcomes.size > TRAEX_COT_ITEMS_PER_PATH_MAX) outcomes.delete(outcomes.keys().next().value!);
}

function traexCotStatus(entries: CodexCotEntry[], turnId: string | undefined, outcomes: Map<string, number>) {
  const pairs: [string, number][] = [];
  for (const entry of entries) {
    if (entry.kind !== 'tool_result' || !turnId) continue;
    const key = JSON.stringify([turnId, entry.id]);
    const code = outcomes.get(key);
    if (code !== undefined) pairs.push([entry.id, code]);
    outcomes.delete(key);
  }
  return pairs.length ? { cotExitCode: Object.fromEntries(pairs) } : {};
}

function traexCotItemEntries(item: any, turnId: string | undefined, seen: Set<string>): CodexCotEntry[] {
  if (!item || typeof item !== 'object') return [];
  const isResult = item.type === 'function_call_output' || item.type === 'custom_tool_call_output';
  let normalized = item;
  if (isResult && Array.isArray(item.output)) {
    const output = item.output.flatMap((block: any) => block && typeof block === 'object'
      && typeof block.text === 'string'
      && (block.type === 'input_text' || block.type === 'output_text' || block.type === 'text')
      ? [block.text]
      : []).join('');
    normalized = { ...item, output };
  }
  const entries = codexCotEntriesFromResponseItem(normalized);
  // An empty/opaque tool result still completes the existing card node.
  if (entries.length === 0 && isResult && typeof item.call_id === 'string' && item.call_id) {
    entries.push({ kind: 'tool_result', id: item.call_id, result: '' });
  }
  return entries.filter(entry => {
    const id = entry.kind === 'thinking' ? item.id : 'id' in entry ? entry.id : undefined;
    if (!turnId || typeof id !== 'string' || !id) return true;
    // A model item can appear in both formats across separate polling windows.
    // Pair calls and results by call_id, while keeping them separate steps.
    const key = JSON.stringify([turnId, entry.kind, id]);
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > TRAEX_COT_ITEMS_PER_PATH_MAX) seen.delete(seen.values().next().value!);
    return true;
  });
}

function traexHistoryCotEntries(
  payload: any, sourceSessionId: string | undefined, turnId: string | undefined, seen: Set<string>,
): CodexCotEntry[] {
  if (payload?.operation !== 'append') return [];
  const modelItems: any[] = Array.isArray(payload.items) ? payload.items : [];
  const displayReasoning = new Map<string, any>();
  for (const completion of traexDisplayCompletions(payload, sourceSessionId)) {
    const item = completion.item;
    if (item?.type !== 'Reasoning' || typeof item.id !== 'string' || !item.id) continue;
    const summary = Array.isArray(item.summary_text)
      ? item.summary_text.filter((text: unknown) => typeof text === 'string' && text.length > 0)
      : [];
    const raw = Array.isArray(item.raw_content)
      ? item.raw_content.filter((text: unknown) => typeof text === 'string' && text.length > 0)
      : [];
    if (summary.length === 0 && raw.length === 0) continue;
    displayReasoning.set(item.id, {
      type: 'reasoning',
      id: item.id,
      summary: summary.map((text: string) => ({ type: 'summary_text', text })),
      content: raw.map((text: string) => ({ type: 'reasoning_text', text })),
    });
  }
  const modelReasoningIndices = new Map<string, number>();
  for (const [index, item] of modelItems.entries()) {
    if (item?.type === 'reasoning' && typeof item.id === 'string') {
      modelReasoningIndices.set(item.id, index);
    }
  }
  const reasoningItems = Array.from(displayReasoning.values());
  const firstAnchor = reasoningItems.find(item => modelReasoningIndices.has(item.id));
  let insertionIndex = firstAnchor ? modelReasoningIndices.get(firstAnchor.id)! : 0;
  const reasoningInsertions = new Map<number, any[]>();
  for (const item of reasoningItems) {
    const modelIndex = modelReasoningIndices.get(item.id);
    if (modelIndex !== undefined) {
      insertionIndex = modelIndex + 1;
    } else {
      const insertion = reasoningInsertions.get(insertionIndex) ?? [];
      insertion.push(item);
      reasoningInsertions.set(insertionIndex, insertion);
    }
  }
  const items = modelItems.flatMap((item: any, index: number) => {
    const display = item?.type === 'reasoning' ? displayReasoning.get(item.id) : undefined;
    const normalized = display ? {
      ...item,
      summary: display.summary.length > 0 ? display.summary : item.summary,
      content: display.content.length > 0 ? display.content : item.content,
    } : item;
    return [...(reasoningInsertions.get(index) ?? []), normalized];
  });
  items.push(...(reasoningInsertions.get(modelItems.length) ?? []));
  return items.flatMap(item => traexCotItemEntries(item, turnId, seen));
}

function traexPendingAgentTurns(path: string): TraexPendingAgentTurns {
  let state = traexPendingAgentCache.get(path);
  if (!state) {
    state = { turns: new Map() };
    traexPendingAgentCache.set(path, state);
    if (traexPendingAgentCache.size > TRAEX_PENDING_AGENT_CACHE_MAX) {
      const oldest = traexPendingAgentCache.keys().next().value;
      if (oldest) traexPendingAgentCache.delete(oldest);
    }
  }
  return state;
}

function traexPendingAgentState(path: string, sourceTurnId?: string): TraexPendingAgentMessages {
  const state = traexPendingAgentTurns(path);
  const key = sourceTurnId ?? state.activeKey ?? '';
  let messages = state.turns.get(key);
  if (!messages) {
    messages = {};
    state.turns.set(key, messages);
    if (state.turns.size > TRAEX_PENDING_AGENT_TURNS_PER_PATH_MAX) {
      const oldest = state.turns.keys().next().value;
      if (oldest !== undefined) state.turns.delete(oldest);
    }
  }
  return messages;
}

function bindTraexPendingAgentTurn(path: string, legacyKey: string | undefined, sourceTurnId: string): void {
  if (legacyKey !== undefined && legacyKey !== sourceTurnId) {
    const seen = traexSeenUserTurns.get(path);
    if (seen?.has(sourceTurnId)) seen.set(sourceTurnId, legacyKey);
  }
  const state = traexPendingAgentCache.get(path);
  if (!state || legacyKey === undefined || legacyKey === sourceTurnId) return;
  const legacy = state.turns.get(legacyKey);
  const native = state.turns.get(sourceTurnId);
  if (legacy) {
    const merged: TraexPendingAgentMessages = {
      ...legacy,
      ...native,
      agentItems: new Map(),
    };
    for (const [key, item] of [...(legacy.agentItems ?? []), ...(native?.agentItems ?? [])]) {
      rememberTraexAgentItem(merged, { id: key, phase: item.phase }, item.text, item.canonical, key);
    }
    state.turns.set(sourceTurnId, merged);
    state.turns.delete(legacyKey);
  }
  if (state.activeKey === legacyKey) state.activeKey = sourceTurnId;
}

function clearTraexPendingAgentMessages(path: string, sourceTurnId: string, legacyKey?: string): void {
  const state = traexPendingAgentCache.get(path);
  if (!state) return;
  state.turns.delete(sourceTurnId);
  if (legacyKey !== undefined) state.turns.delete(legacyKey);
  if (state.activeKey === sourceTurnId || state.activeKey === legacyKey) state.activeKey = undefined;
  if (state.turns.size === 0) traexPendingAgentCache.delete(path);
}

function rememberTraexAgentItem(
  pending: TraexPendingAgentMessages,
  item: { id?: unknown; phase?: unknown },
  text: string,
  canonical: boolean,
  fallbackId: string,
): void {
  const items = pending.agentItems ??= new Map();
  const key = typeof item.id === 'string' && item.id ? item.id : fallbackId;
  const existing = items.get(key);
  const phase = typeof item.phase === 'string' && item.phase ? item.phase : undefined;
  if (!existing?.canonical || canonical) {
    items.set(key, { text, phase: phase ?? existing?.phase, canonical: canonical || existing?.canonical === true });
  }
  if (items.size > TRAEX_PENDING_AGENT_ITEMS_PER_TURN_MAX) {
    const oldest = items.keys().next().value;
    if (oldest !== undefined) items.delete(oldest);
  }
}

/** Matches a commentary message that ENDS with a nothing-to-send sentinel
 *  (current or legacy token), optionally glued to trailing prose — the shape
 *  TRAE writes when the model replied via `botmux send` and kept only
 *  narration in the commentary phase. Captures the exact token so the
 *  synthesised final carries the same one the gate recognises. */
const TRAEX_TRAILING_SENTINEL_RE = new RegExp(
  `(${BRIDGE_NOTHING_TO_SEND_SENTINEL}|${BRIDGE_NO_REPLY_SENTINEL_LEGACY})\\s*$`,
);

function traexTrailingSentinel(message: string): string | undefined {
  return TRAEX_TRAILING_SENTINEL_RE.exec(message)?.[1];
}

/** Recover the final text for a SUCCESSFUL turn whose task_complete carried no
 *  last_agent_message. Sources in priority order:
 *   1. a final_answer-phase agent_message — the phase field guarantees it is
 *      the model's answer, not tool narration. Safe in BOTH modes;
 *   2. the last item_completed AgentMessage item — the 0.201.4+ assistant
 *      dialect (mirrors the UserMessage user dialect);
 *   3. the last phase-less agent_message — a dialect that dropped the phase
 *      field (cf. codex >= 0.146) makes commentary and final byte-identical,
 *      so the last one is the best candidate.
 *  Sources 2/3 are NOT phase-guaranteed: a candidate ending in the
 *  nothing-to-send sentinel is deliberate-silence narration (the model
 *  replied via `botmux send`), not an answer, so it is excluded from the
 *  answer candidates and used only for the sentinel synthesis below.
 *
 *  Deliberate silence synthesises the bare sentinel the fallback gate already
 *  treats as genuine silence — NON-ADOPT ONLY: adopt posts transcript text
 *  verbatim, so a synthesised bare token would leak the literal into Lark. */
function recoverTraexEmptyFinal(
  pending: TraexPendingAgentMessages | undefined,
  adoptMode: boolean,
): string {
  if (pending?.lastFinalAnswer?.trim()) return pending.lastFinalAnswer;
  const items = Array.from(pending?.agentItems?.values() ?? []).reverse();
  const finalItem = items.find(item => item.phase === 'final_answer' && item.text.trim());
  if (finalItem) return finalItem.text;
  const candidates: string[] = [];
  const candidateItem = items.find(item => !item.phase && item.text.trim());
  if (candidateItem) candidates.push(candidateItem.text);
  if (pending?.lastAgentMessageNoPhase?.trim()) candidates.push(pending.lastAgentMessageNoPhase);
  const answer = candidates.find(candidate => !traexTrailingSentinel(candidate));
  if (answer) return answer;
  if (adoptMode) return '';
  // No real answer candidate: recognise deliberate silence from whichever
  // tracked message carries the trailing sentinel (explicit commentary-phase
  // first, then the phase-less/item candidates).
  const commentary = items.find(item => item.phase && item.phase !== 'final_answer');
  for (const source of [pending?.lastCommentary ?? '', commentary?.text ?? '', ...candidates]) {
    const sentinel = traexTrailingSentinel(source);
    if (sentinel) return sentinel;
  }
  return '';
}

/** Upper bound on how far back readLatestTraexRuntime scans for the newest
 * model/effort. The newest turn_context sits near the tail, so this is only a
 * pathological-file guard (cf. #740): never synchronously parse a multi-GB
 * rollout on attach just to surface advisory runtime identity. */
const TRAEX_RUNTIME_SCAN_MAX_BYTES = 4 * 1024 * 1024;

// Missing timestamps are tolerated for recovery, but cannot prove a public
// update belongs to this worker lifetime.
function publicUpdate(item: { phase?: unknown; delivery?: unknown; questions?: unknown }, timestamp: unknown, text: string): string | undefined {
  if (item.phase !== 'commentary' || item.delivery === 'async' || item.questions != null
    || typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) return;
  return boundedPublicCommentary(text);
}

function eventTimestampMs(value: unknown): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function clearTraexRolloutState(path: string): void {
  traexPendingAgentCache.delete(path);
  traexSeenUserTurns.delete(path);
  traexSeenUserItems.delete(path);
  traexPendingUserMirrors.delete(path);
  traexCotProgress.delete(path);
}

function* expandTraexRolloutLine(
  line: string,
  offset: number,
  sourceSessionId?: string,
): Generator<{ entry: any; offset: number; displayIndex?: number }> {
  let entry: any;
  try { entry = JSON.parse(line); } catch { return; }
  const completions = new Set(traexDisplayCompletions(entry?.payload, sourceSessionId));
  if (entry?.type === 'history_mutation' && completions.size > 0) {
    for (const [displayIndex, completion] of entry.payload.display_completions.entries()) {
      if (!completions.has(completion)
        || !['UserMessage', 'AgentMessage'].includes(completion.item?.type)) continue;
      yield {
        entry: {
          type: 'event_msg',
          timestamp: entry.timestamp,
          payload: { ...completion, type: 'item_completed' },
        },
        offset,
        displayIndex,
      };
    }
  }
  yield { entry, offset };
}

/** Incrementally drain complete TRAE rollout lines.
 *
 * `task_complete` is intentionally emitted even when last_agent_message is
 * missing/empty: a silent successful turn still has to release a durable
 * delivery. A non-newline-terminated tail is never parsed, so a process crash
 * halfway through the terminal JSON object cannot manufacture completion.
 *
 * Terminal refinement on an empty `last_agent_message`:
 *   - a non-null `error` payload maps the event to `failed` (same shape as the
 *     Codex drainer) — traecli writes task_complete with
 *     last_agent_message=null AND error when the model endpoint fails, so the
 *     failure must not be read as a silent success;
 *   - otherwise the turn's assistant records (tracked across drain calls)
 *     recover a dropped final_answer, an item_completed AgentMessage item, or
 *     a phase-less agent_message, and recognise a trailing nothing-to-send
 *     sentinel on any of them as deliberate silence. The sentinel synthesis
 *     runs only in non-adopt mode: adopt posts transcript text verbatim, so a
 *     synthesised bare token would leak into Lark. */
export function drainTraexRollout(
  path: string,
  fromOffset: number,
  opts?: TraexDrainOptions,
): TraexDrainResult {
  const adoptMode = opts?.adoptMode === true;
  const probe = opts?.probe === true;
  const normalizedFromOffset = normalizeNonNegativeByteOffset(fromOffset);
  const opened = openRegularFileNoFollowWithCode(path);
  if (!opened.ok) {
    if (opened.code === 'ENOENT') {
      if (!probe) clearTraexRolloutState(path);
      return { events: [], newOffset: 0, pendingTail: '', readKind: 'skip' };
    }
    return { events: [], newOffset: normalizedFromOffset, pendingTail: '', readKind: 'skip' };
  }

  const { fd, stat } = opened;
  const size = stat.size;
  let start = normalizedFromOffset;
  let reset = false;
  if (size < start) {
    start = 0;
    reset = true;
  }
  if (!probe && reset) {
    clearTraexRolloutState(path);
  }
  if (size === start) {
    try { closeSync(fd); } catch { /* ignore */ }
    return { events: [], newOffset: start, pendingTail: '', readKind: 'idle' };
  }

  const sourceSessionId = traexSessionIdFromRolloutPath(path);

  const events: CodexBridgeEvent[] = [];
  const nativeTurnLifecycle: TraexNativeTurnLifecycleEvent[] = [];
  let latestGoal: NativeGoalState | null | undefined;
  const collectCot = !probe || opts?.includeHistoryCot === true;
  const priorCot = probe ? undefined : traexCotProgress.get(path);
  const seenCot = priorCot?.offset === start ? priorCot.seen : new Set<string>();
  const outcomes = priorCot?.offset === start ? priorCot.outcomes : new Map<string, number>();
  const seenUserTurns = new Set<string>();
  const freshUserItems = (): TraexSeenUserItems => ({ messages: new Map(), turnCounts: new Map() });
  const seenUserItems = probe ? freshUserItems()
    : (traexSeenUserItems.get(path) ?? freshUserItems());
  if (!probe && !traexSeenUserItems.has(path)) {
    traexSeenUserItems.set(path, seenUserItems);
    if (traexSeenUserItems.size > TRAEX_SEEN_USER_TURN_PATHS_MAX) {
      traexSeenUserItems.delete(traexSeenUserItems.keys().next().value!);
    }
  }
  const pendingUserMirrors: TraexDrainUserMirror[] = probe
    ? []
    : (traexPendingUserMirrors.get(path) ?? []).map(candidate => ({ ...candidate }));
  const claimUserTurn = (turnId: unknown): boolean => {
    if (typeof turnId !== 'string' || turnId.length === 0) return true;
    if (seenUserTurns.has(turnId)) return false;
    seenUserTurns.add(turnId);
    // Probes must not consume the persistent de-duplication claim that the
    // production drainer needs when it observes this same record later.
    return probe || claimTraexUserTurn(path, turnId);
  };
  const bindPreservedLegacyPredecessor = (turnId: string, base: {
    uuid: string; timestampMs: number; sourceSessionId?: string;
  }): boolean => {
    // A source-id CoT can be the first native evidence for a preserved
    // legacy-first turn when its item mirror is delayed or absent. Do not
    // steal a predecessor for a successor whose native user was already seen.
    const candidate = pendingUserMirrors.find(mirror => mirror.expected === 'item'
      && !mirror.sourceTurnId
      && mirror.preservedBeforeSuccessor);
    if (!candidate || !claimUserTurn(turnId)) return false;
    candidate.expected = 'terminal';
    candidate.sourceTurnId = turnId;
    if (!probe) bindTraexPendingAgentTurn(path, candidate.agentStateKey, turnId);
    events.push({
      ...base, uuid: `${base.uuid}:turn-bind`, kind: 'turn_bind', text: '', sourceTurnId: turnId,
    });
    return true;
  };
  let latestModel: string | undefined;
  let latestReasoningEffort: string | undefined;
  let latestReasoningSelection: AppliedReasoningSelection | undefined;

  const processRolloutRecord = (obj: any, lineStart: number, displayIndex?: number): void => {
    latestReasoningSelection = appliedReasoningSelectionFromRecord(obj) ?? latestReasoningSelection;
    const runtime = runtimeFromTurnContext(obj);
    latestModel = runtime?.model ?? latestModel;
    latestReasoningEffort = runtime?.reasoningEffort ?? latestReasoningEffort;
    const payload = obj?.payload;
    if (!payload || typeof payload !== 'object') return;
    const goal = nativeGoalFromEvent(obj, sourceSessionId);
    if (goal !== undefined) latestGoal = goal;
    const base = {
      uuid: `${path}:${lineStart}${displayIndex !== undefined ? `:display:${displayIndex}` : ''}`,
      timestampMs: eventTimestampMs(obj.timestamp),
      ...(sourceSessionId ? { sourceSessionId } : {}),
    };
    const sourceTurnId = typeof payload.turn_id === 'string' && payload.turn_id.length > 0
      ? payload.turn_id
      : undefined;
    if (collectCot && sourceTurnId && obj.type === 'event_msg' && payload.type === 'item_completed'
      && (!sourceSessionId || !payload.thread_id || payload.thread_id === sourceSessionId)) {
      rememberTraexOutcome(outcomes, sourceTurnId, payload.item);
    }
    // A cold or MCP-heavy first turn can persist task_started long before the
    // UserMessage display completion (observed gaps of 90-117s). Surface the
    // native lifecycle edge so the queue holds a provisional claim instead of
    // expiring the short pre-start lease while TraeX is running the turn.
    // Nested turns (root_turn_id differs) never start a Lark turn, so keep them
    // off `events` while recording them on `nativeTurnLifecycle` so the worker
    // can distinguish native subagent continuations from post-terminal idle.
    if (obj.type === 'event_msg'
      && payload.type === 'task_started'
      && sourceTurnId) {
      const rootTurnId = typeof payload.root_turn_id === 'string' && payload.root_turn_id.length > 0
        ? payload.root_turn_id
        : undefined;
      nativeTurnLifecycle.push({
        kind: 'started',
        turnId: sourceTurnId,
        ...(rootTurnId ? { rootTurnId } : {}),
      });
      if (payload.root_turn_id === undefined || payload.root_turn_id === sourceTurnId) {
        events.push({ ...base, kind: 'turn_started', text: '', sourceTurnId });
      }
      return;
    }
    // New TraeX rollouts persist genuine user input only in history_mutation.
    // Require the runtime's user.text provenance and matching native turn ID:
    // plain role=user also includes AGENTS/environment/runtime injections.
    if (obj.type === 'history_mutation' && payload.operation === 'append'
      && sourceTurnId && Array.isArray(payload.items)) {
      for (const item of payload.items) {
        const meta = item?.internal_chat_message_metadata_passthrough;
        if (item?.type !== 'message' || item.role !== 'user'
          || meta?.turn_id !== sourceTurnId || !Array.isArray(meta.content_item_kinds)
          || !meta.content_item_kinds.includes('user.text') || !Array.isArray(item.content)) continue;
        const text = stripTraexInputCorrelation(item.content.flatMap((block: any) => block?.type === 'input_text'
          && typeof block.text === 'string' ? [block.text] : []).join(''));
        if (text && claimUserTurn(sourceTurnId)) {
          const inputTextAliases = traexSkillInputAliases(text, item.content);
          events.push({ ...base, kind: 'user', text, sourceTurnId,
            ...(inputTextAliases ? { inputTextAliases } : {}) });
          if (!probe) {
            // Forward the no-turn-id pending bucket to this turn, mirroring the
            // legacy user_message / item_completed user edges. Do NOT delete any
            // pending bucket: assistant evidence for this same turn can already
            // be buffered (item_completed AgentMessage observed before the user
            // edge), and a type-ahead next turn's edge must not discard the
            // previous turn's pending final either.
            traexPendingAgentTurns(path).activeKey = sourceTurnId;
          }
        }
      }
    }
    // The append-only history can carry several parallel calls or results.
    // Keep their order and ignore diagnostic item_completed mirrors.
    if (collectCot && obj.type === 'history_mutation') {
      const cotEntries = traexHistoryCotEntries(payload, sourceSessionId, sourceTurnId, seenCot);
      if (cotEntries.length > 0) {
        if (!probe && sourceTurnId) bindPreservedLegacyPredecessor(sourceTurnId, base);
        events.push({ ...base, kind: 'cot', text: '', cotEntries, ...traexCotStatus(cotEntries, sourceTurnId, outcomes),
          ...(sourceTurnId ? { sourceTurnId } : {}) });
      }
      return;
    }
    // TraeX 0.215 can persist the model/tool timeline as response items
    // instead of history mutations. Use their own turn metadata: a resumed
    // segment can contain old items from another turn.
    if (collectCot && obj.type === 'response_item') {
      const turnId = payload.internal_chat_message_metadata_passthrough?.turn_id;
      if (typeof turnId === 'string' && turnId) {
        const cotEntries = traexCotItemEntries(payload, turnId, seenCot);
        if (cotEntries.length > 0) {
          events.push({ ...base, kind: 'cot', text: '', cotEntries, ...traexCotStatus(cotEntries, turnId, outcomes), sourceTurnId: turnId });
        }
      }
      return;
    }
    if (obj.type === 'event_msg'
      && payload.type === 'user_message'
      && typeof payload.message === 'string') {
      const userText = stripTraexInputCorrelation(payload.message);
      const inputTextAliases = traexSkillInputAliases(userText);
      if (!sourceTurnId) {
        if (takeExpectedTraexUserMirror(pendingUserMirrors, 'legacy', userText, base.timestampMs)) return;
      }
      if (userText && claimUserTurn(payload.turn_id)) {
        const preserveCollecting = shouldPreserveUnboundLegacyPredecessor(
          pendingUserMirrors, sourceTurnId, base.timestampMs,
        );
        events.push({
          ...base,
          kind: 'user',
          text: userText,
          ...(inputTextAliases ? { inputTextAliases } : {}),
          ...(sourceTurnId ? { sourceTurnId } : {}),
          ...(preserveCollecting ? { preserveCollecting: true } : {}),
        });
        if (typeof payload.turn_id !== 'string' || payload.turn_id.length === 0) {
          pendingUserMirrors.push({
            text: userText,
            timestampMs: base.timestampMs,
            expected: 'item',
            eventIndex: events.length - 1,
            agentStateKey: base.uuid,
          });
        }
        if (!probe) traexPendingAgentTurns(path).activeKey = sourceTurnId ?? base.uuid;
      }
      return;
    }
    if (obj.type === 'event_msg'
      && payload.type === 'item_completed') {
      const userText = stripTraexInputCorrelation(itemCompletedUserText(payload.item) ?? '');
      if (userText) {
        const inputTextAliases = traexSkillInputAliases(userText, payload.item.content);
        const sourceMessageId = typeof payload.item.id === 'string' && payload.item.id
          ? payload.item.id : undefined;
        const itemClaim = claimTraexUserItem(seenUserItems, sourceTurnId, sourceMessageId);
        // A duplicate can still bind a replayed id-less legacy record's
        // assistant bucket below; suppress its user edge, not that hydration.
        const firstUserInTurn = itemClaim !== 'duplicate' && claimUserTurn(payload.turn_id);
        if (firstUserInTurn || itemClaim === 'additional') {
          // Legacy user_message records did not always carry a turn id. When
          // the same drain also contains their 0.201.4 UserMessage mirror,
          // replace the uncorrelatable legacy event with the turn-addressable
          // item_completed event instead of starting two local turns.
          const expectedMirror = takeExpectedTraexUserMirror(
            pendingUserMirrors, 'item', userText, base.timestampMs,
          );
          const legacyIndex = expectedMirror?.eventIndex;
          if (legacyIndex !== undefined) {
            events[legacyIndex] = {
              ...events[legacyIndex],
              ...(inputTextAliases ? { inputTextAliases } : {}),
              ...(sourceTurnId ? { sourceTurnId } : {}),
              ...(sourceMessageId ? { sourceMessageId } : {}),
            };
          } else if (expectedMirror?.expected === 'item' && sourceTurnId) {
            events.push({ ...base, kind: 'turn_bind', text: '', sourceTurnId,
              ...(sourceMessageId ? { sourceMessageId } : {}) });
          } else if (!expectedMirror) {
            const preserveCollecting = shouldPreserveUnboundLegacyPredecessor(
              pendingUserMirrors, sourceTurnId, base.timestampMs,
            );
            events.push({
              ...base,
              kind: 'user',
              text: userText,
              ...(inputTextAliases ? { inputTextAliases } : {}),
              ...(sourceTurnId ? { sourceTurnId } : {}),
              ...(sourceMessageId ? { sourceMessageId } : {}),
              ...(preserveCollecting ? { preserveCollecting: true } : {}),
            });
          }
          if (expectedMirror?.expected === 'item' && sourceTurnId) {
            if (!probe) bindTraexPendingAgentTurn(path, expectedMirror.agentStateKey, sourceTurnId);
            pendingUserMirrors.push({
              text: userText,
              timestampMs: base.timestampMs,
              expected: 'terminal',
              sourceTurnId,
              agentStateKey: sourceTurnId,
            });
          }
          if (!expectedMirror && sourceTurnId) {
            pendingUserMirrors.push({
              text: userText,
              timestampMs: base.timestampMs,
              expected: 'legacy',
              sourceTurnId,
            });
          }
          if (!probe && !expectedMirror) {
            traexPendingAgentTurns(path).activeKey = sourceTurnId ?? base.uuid;
          }
        } else if (!probe && sourceTurnId) {
          const legacyKey = traexSeenUserTurns.get(path)?.get(sourceTurnId);
          const mirrorIndex = pendingUserMirrors.findIndex(mirror =>
            legacyKey !== undefined && mirror.agentStateKey === legacyKey && mirror.text === userText);
          if (mirrorIndex >= 0) {
            const mirror = pendingUserMirrors.splice(mirrorIndex, 1)[0];
            bindTraexPendingAgentTurn(path, mirror.agentStateKey, sourceTurnId);
            pendingUserMirrors.push({
              ...mirror,
              expected: 'terminal',
              sourceTurnId,
            });
          }
        }
      } else if (!probe) {
        // Assistant-side mirror of the UserMessage dialect: TraeX 0.201.4+
        // can emit the assistant message as an item_completed AgentMessage
        // item. Track the last one as a final candidate (the sentinel guard
        // at task_complete distinguishes a real answer from deliberate-silence
        // narration). Tool results and other item types yield no text.
        const agentText = itemCompletedAgentText(payload.item);
        if (agentText) {
          const pending = traexPendingAgentState(path, sourceTurnId);
          rememberTraexAgentItem(pending, payload.item, agentText, displayIndex !== undefined, base.uuid);
          const publicCommentary = displayIndex !== undefined && publicUpdate(payload.item, obj.timestamp, agentText);
          if (sourceTurnId && publicCommentary) events.push({ ...base, kind: 'cot', text: '', sourceTurnId, publicCommentary });
        }
      }
      return;
    }
    // agent_message records are narration (commentary) or the produced final
    // (final_answer). They are NOT turn boundaries — only task_complete is —
    // so they are tracked per turn and consulted when the terminal arrives
    // with an empty/missing last_agent_message. A dialect that dropped the
    // `phase` field (cf. codex >= 0.146) writes phase-less records that are
    // byte-identical for commentary and final; the last one is the best final
    // candidate, tracked separately so an explicit commentary-phase message
    // keeps its deliberate-silence semantics.
    if (!probe
      && obj.type === 'event_msg'
      && payload.type === 'agent_message'
      && typeof payload.message === 'string'
      && payload.message.length > 0) {
      const pending = traexPendingAgentState(path, sourceTurnId);
      const publicCommentary = publicUpdate(payload, obj.timestamp, payload.message);
      if (sourceTurnId && publicCommentary) events.push({ ...base, kind: 'cot', text: '', sourceTurnId, publicCommentary });
      if (payload.phase === 'final_answer') pending.lastFinalAnswer = payload.message;
      else if (typeof payload.phase !== 'string' || payload.phase.length === 0) {
        pending.lastAgentMessageNoPhase = payload.message;
      } else pending.lastCommentary = payload.message;
      return;
    }
    if (obj.type === 'event_msg'
      && payload.type === 'task_complete'
      && typeof payload.turn_id === 'string'
      && payload.turn_id.length > 0) {
      nativeTurnLifecycle.push({ kind: 'ended', turnId: payload.turn_id });
      const terminalMirror = takeTraexUserMirrorAtTerminal(
        pendingUserMirrors,
        payload.turn_id,
        seenUserTurns.has(payload.turn_id) || traexSeenUserTurns.get(path)?.has(payload.turn_id) === true,
        traexSeenUserTurns.get(path)?.get(payload.turn_id),
      );
      if (terminalMirror && !terminalMirror.sourceTurnId) {
        if (!probe) claimTraexUserTurn(path, payload.turn_id, terminalMirror.agentStateKey);
        seenUserTurns.add(payload.turn_id);
      }
      if (!probe) bindTraexPendingAgentTurn(path, terminalMirror?.agentStateKey, payload.turn_id);
      const pending = traexPendingAgentCache.get(path)?.turns.get(payload.turn_id);
      const failed = payload.error !== null && payload.error !== undefined;
      const rawFinal = typeof payload.last_agent_message === 'string'
        ? payload.last_agent_message
        : '';
      let text = rawFinal;
      if (!failed && rawFinal.trim().length === 0) {
        // TRAE wrote no final for a successful turn. Recover, in order:
        //   1. a final_answer-phase agent_message — TRAE dropped the final it
        //      actually produced (the phase field guarantees it is an answer,
        //      not tool narration). Safe in BOTH modes: it is the model's real
        //      answer, and adopt posts transcript text verbatim anyway;
        //   2. the last item_completed AgentMessage item (0.201.4+ assistant
        //      dialect) or the last phase-less agent_message (phase-dropped
        //      dialect) — the model's real transcript answer, safe in BOTH
        //      modes, unless it ends in the nothing-to-send sentinel (then it
        //      is deliberate-silence narration, not an answer);
        //   3. a commentary/candidate message ending in the nothing-to-send
        //      sentinel — the model deliberately stayed silent (it replied via
        //      `botmux send`), so synthesise the bare sentinel the fallback
        //      gate already treats as genuine silence instead of tripping the
        //      misleading "completed but empty" diagnostic. NON-ADOPT ONLY:
        //      adopt posts transcript text verbatim, so a synthesised bare
        //      token would leak the literal into Lark.
        text = recoverTraexEmptyFinal(pending, adoptMode);
      }
      if (!probe) clearTraexPendingAgentMessages(path, payload.turn_id);
      if (terminalMirror?.expected === 'item'
        && !terminalMirror.sourceTurnId
        && terminalMirror.preservedBeforeSuccessor) {
        claimUserTurn(payload.turn_id);
        events.push({
          ...base, uuid: `${base.uuid}:turn-bind`, kind: 'turn_bind', text: '', sourceTurnId: payload.turn_id,
        });
      }
      events.push({
        ...base,
        kind: 'assistant_final',
        text,
        ...(sourceTurnId ? { sourceTurnId } : {}),
        // A non-null error means the turn FAILED (e.g. the model endpoint
        // connection failed before any response). Mirror the Codex drainer:
        // classify as failed with a safe code/summary so the worker surfaces
        // the real reason instead of an empty-final alert.
        ...(failed ? {
          terminalStatus: 'failed' as const,
          terminalErrorCode: isTraexToolImageUploadError(payload.error)
            ? TRAEX_TOOL_IMAGE_UPLOAD_ERROR_CODE
            : isTraexCapacityError(payload.error)
            ? TRAEX_CAPACITY_ERROR_CODE
            : isTraexModelAccessError(payload.error)
            ? TRAEX_MODEL_ACCESS_ERROR_CODE
            : isTraexQuotaError(payload.error)
            ? TRAEX_QUOTA_ERROR_CODE
            : isExactCodexOutputLimitError(payload.error)
            ? CODEX_OUTPUT_LIMIT_ERROR_CODE
            : codexTaskFailureCode(payload.error),
          terminalErrorSummary: safeFailureSummary(payload.error),
        } : {}),
      });
      return;
    }
    // Observed cancellation records write `turn_aborted`
    // (turn_id, reason, completed_at, duration_ms) and no
    // task_complete. Side effects may already have happened, so the safe
    // durable outcome is ambiguous rather than failed/completed.
    if (obj.type === 'event_msg'
      && payload.type === 'turn_aborted'
      && typeof payload.turn_id === 'string'
      && payload.turn_id.length > 0) {
      nativeTurnLifecycle.push({ kind: 'ended', turnId: payload.turn_id });
      const terminalMirror = takeTraexUserMirrorAtTerminal(
        pendingUserMirrors,
        payload.turn_id,
        seenUserTurns.has(payload.turn_id) || traexSeenUserTurns.get(path)?.has(payload.turn_id) === true,
        traexSeenUserTurns.get(path)?.get(payload.turn_id),
      );
      if (terminalMirror && !terminalMirror.sourceTurnId) {
        if (!probe) claimTraexUserTurn(path, payload.turn_id, terminalMirror.agentStateKey);
        seenUserTurns.add(payload.turn_id);
      }
      if (!probe) {
        clearTraexPendingAgentMessages(path, payload.turn_id, terminalMirror?.agentStateKey);
      }
      if (terminalMirror?.expected === 'item'
        && !terminalMirror.sourceTurnId
        && terminalMirror.preservedBeforeSuccessor) {
        claimUserTurn(payload.turn_id);
        events.push({
          ...base, uuid: `${base.uuid}:turn-bind`, kind: 'turn_bind', text: '', sourceTurnId: payload.turn_id,
        });
      }
      events.push({
        ...base,
        kind: 'assistant_final',
        text: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: rolloutAbortErrorCode('traex_turn_aborted', payload.reason),
        ...(sourceTurnId ? { sourceTurnId } : {}),
      });
    }
  };

  const chunkBuf = Buffer.alloc(TRAEX_STREAM_CHUNK_BYTES);
  let readOffset = start;
  let lineStart = start;
  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let discardingOversizedLine = false;
  let discardedBytes = 0;
  let oversizedTailPreview = '';

  try {
    while (readOffset < size) {
      const toRead = Math.min(TRAEX_STREAM_CHUNK_BYTES, size - readOffset);
      const bytesRead = readSync(fd, chunkBuf, 0, toRead, readOffset);
      if (bytesRead <= 0) break;
      readOffset += bytesRead;

      let segStart = 0;
      while (segStart < bytesRead) {
        const nlIdx = chunkBuf.indexOf(0x0a, segStart);
        const foundNl = nlIdx >= 0 && nlIdx < bytesRead;
        const segEnd = foundNl ? nlIdx : bytesRead;
        const segLen = segEnd - segStart;

        if (discardingOversizedLine) {
          discardedBytes += segLen;
          if (foundNl) {
            lineStart += discardedBytes + 1;
            discardingOversizedLine = false;
            discardedBytes = 0;
            oversizedTailPreview = '';
          }
        } else if (lineBytes + segLen > TRAEX_ROLLOUT_MAX_LINE_BYTES) {
          if (!foundNl) {
            // Preserve a bounded (<= 64 KiB) preview of an unterminated oversized
            // tail before dropping the accumulated chunks.
            const previewChunks = segLen > 0 && lineBytes < TRAEX_ROLLOUT_PENDING_TAIL_MAX_BYTES
              ? [...lineChunks, Buffer.from(chunkBuf.subarray(segStart, segStart + Math.min(segLen, TRAEX_ROLLOUT_PENDING_TAIL_MAX_BYTES - lineBytes)))]
              : lineChunks;
            oversizedTailPreview = decodeBoundedUtf8Prefix(
              previewChunks,
              lineBytes + segLen,
              TRAEX_ROLLOUT_PENDING_TAIL_MAX_BYTES,
            );
          }
          discardedBytes = lineBytes + segLen;
          lineChunks = [];
          lineBytes = 0;
          if (foundNl) {
            lineStart += discardedBytes + 1;
            discardedBytes = 0;
            oversizedTailPreview = '';
          } else {
            discardingOversizedLine = true;
          }
        } else {
          if (segLen > 0) {
            lineChunks.push(Buffer.from(chunkBuf.subarray(segStart, segEnd)));
            lineBytes += segLen;
          }
          if (foundNl) {
            const currentLineStart = lineStart;
            const currentLineBytes = lineBytes;
            lineStart += currentLineBytes + 1;
            if (currentLineBytes > 0) {
              const rawLineBuf = lineChunks.length === 1
                ? lineChunks[0]!
                : Buffer.concat(lineChunks, currentLineBytes);
              lineChunks = [];
              lineBytes = 0;
              for (const expanded of expandTraexRolloutLine(
                rawLineBuf.toString('utf8'), currentLineStart, sourceSessionId,
              )) {
                processRolloutRecord(expanded.entry, expanded.offset, expanded.displayIndex);
              }
            } else {
              lineChunks = [];
              lineBytes = 0;
            }
          }
        }

        if (!foundNl) break;
        segStart = nlIdx + 1;
      }
    }
  } catch {
    return { events: [], newOffset: normalizedFromOffset, pendingTail: '', readKind: 'skip' };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }

  const newOffset = lineStart;
  const pendingTail = discardingOversizedLine
    ? oversizedTailPreview
    : decodeBoundedUtf8Prefix(lineChunks, lineBytes, TRAEX_ROLLOUT_PENDING_TAIL_MAX_BYTES);

  if (!probe) {
    rememberTraexUserMirrors(path, pendingUserMirrors.map(({ eventIndex: _eventIndex, ...candidate }) => candidate));
    traexCotProgress.delete(path);
    if (seenCot.size > 0 || outcomes.size > 0) {
      traexCotProgress.set(path, { offset: newOffset, seen: seenCot, outcomes });
      if (traexCotProgress.size > TRAEX_COT_PATHS_MAX) {
        traexCotProgress.delete(traexCotProgress.keys().next().value!);
      }
    }
  }
  return {
    events,
    newOffset,
    pendingTail,
    readKind: 'read' as const,
    ...(latestReasoningSelection ? { latestReasoningSelection } : {}),
    ...(latestModel ? { latestModel } : {}),
    ...(latestReasoningEffort ? { latestReasoningEffort } : {}),
    ...(latestGoal !== undefined ? { latestGoal } : {}),
    ...(nativeTurnLifecycle.length > 0 ? { nativeTurnLifecycle } : {}),
  };
}

/** Replay history with full final recovery and independent turn deduplication. */
export function readTraexRolloutEvents(path: string, offset: number): CodexBridgeEvent[] {
  const caches: Array<Map<string, unknown>> = [
    traexPendingAgentCache, traexSeenUserTurns, traexSeenUserItems, traexPendingUserMirrors, traexCotProgress,
  ];
  const prior = caches.map(cache => {
    const state = cache.get(path);
    cache.delete(path);
    return state;
  });
  try {
    return drainTraexRollout(path, offset).events;
  } finally {
    for (const [index, cache] of caches.entries()) {
      const state = prior[index];
      if (state === undefined) cache.delete(path);
      else cache.set(path, state);
    }
  }
}

/** Read the current TRAE runtime from complete rollout records without
 * retaining the full transcript in memory. Each field is latest-wins because
 * `/model` and `/effort` can change independently in a long-lived session.
 *
 * Scans BACKWARD in fixed-size chunks and stops as soon as both fields are
 * resolved — the newest `turn_context` is near the tail, so a live session
 * touches only the last chunk. A hard byte cap bounds the pathological case
 * where a field never appears (same guard rationale as #740's
 * MAX_USAGE_TRANSCRIPT_BYTES): runtime identity is advisory and must never
 * synchronously parse a multi-GB rollout on attach. A non-newline-terminated
 * trailing partial is excluded via baselineJsonlCursor, so a crash mid-write
 * cannot surface a half-written model — matching drainTraexRollout. */
export function readLatestTraexRuntime(path: string): TraexRuntimeSnapshot {
  return readLatestRolloutRuntime(path, TRAEX_RUNTIME_SCAN_MAX_BYTES);
}

// -- history.jsonl submit-confirmation (submit-time truth) ------------------
//
// TRAE writes ~/.trae/cli/history.jsonl at SUBMIT time — one JSON line
// {session_id, ts, text} per successful user submit, byte-identical to Codex's
// format. This is the correct submit-confirmation source: a type-ahead message
// parked while a turn runs is logged here immediately, whereas the per-session
// rollout only records it when the running turn dequeues it (which can exceed
// the worker's confirmation deadline → false "submission couldn't be confirmed"
// warning). Because history.jsonl is a single global file shared by every TRAE
// pane under one TRAE_HOME, a same-text line may be written by a concurrent
// sibling pane; callers pass an `acceptSid` ownership filter to skip a foreign
// pane's line. Mirrors the codex.ts writeInput verification path exactly.

export interface TraexHistoryMatch {
  found: boolean;
  cliSessionId?: string;
}

/** Optional ownership filter for a shared-history match: accept a same-text
 *  line only when its session id is one the owning pid actually holds open.
 *  Re-evaluated on every call so a lazily-opened owned rollout fd that appears
 *  AFTER its history line can still be accepted on a later poll. */
export type TraexHistorySidFilter = (cliSessionId: string | undefined) => boolean;

function readTraexHistorySid(parsed: unknown): string | undefined {
  return parsed && typeof parsed === 'object' && typeof (parsed as any).session_id === 'string'
    ? (parsed as any).session_id
    : undefined;
}

/** Parse one complete history.jsonl line and test its `text` against the
 *  expected submit text (newline normalization / TRAE skill-link expansion
 *  live in traexHistoryInputMatches). Returns the record's session id when it
 *  is a same-text line, null otherwise (invalid JSON / non-text record /
 *  different text). */
function traexHistoryLineMatch(
  line: string,
  expectedText: string,
): { cliSessionId?: string } | null {
  if (line.length === 0) return null;
  let parsed: any;
  try { parsed = JSON.parse(line); } catch { return null; }
  if (typeof parsed?.text !== 'string') return null;
  if (!traexHistoryInputMatches(parsed.text, expectedText)) return null;
  return { cliSessionId: readTraexHistorySid(parsed) };
}

function applySidFilter(
  cliSessionId: string | undefined,
  acceptSid?: TraexHistorySidFilter,
): boolean {
  // Skip a same-text line owned by a DIFFERENT pane (shared-TRAE_HOME
  // collision). Keep scanning — the owned line may be later in this delta
  // or arrive on a later poll.
  return !acceptSid || acceptSid(cliSessionId);
}

/** Scan the byte delta appended to history.jsonl since `fromByte` for a line
 *  whose decoded `text` matches `expectedText` after newline normalization
 *  or TRAE's native skill-link expansion. Skill arguments still match in full.
 *  Never parses a non-newline-terminated tail, so a half-written line can't
 *  manufacture a false match — a later poll sees the completed entry.
 *
 *  Stateless: every call re-reads and re-parses the whole [fromByte, size)
 *  delta. Polled callers should use {@link createTraexHistoryDeltaCursor} so
 *  a long quarantine does not rescan an ever-growing delta every interval. */
export function traexHistoryMatchDelta(
  path: string,
  fromByte: number,
  expectedText: string,
  acceptSid?: TraexHistorySidFilter,
): TraexHistoryMatch {
  const normalizedFromByte = normalizeNonNegativeByteOffset(fromByte);
  const opened = openRegularFileNoFollow(path);
  if (!opened) return { found: false };
  try {
    const size = opened.stat.size;
    if (size <= normalizedFromByte) return { found: false };
    const chunkBuf = Buffer.alloc(TRAEX_STREAM_CHUNK_BYTES);
    let readOffset = normalizedFromByte;
    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let discardingOversizedLine = false;

    while (readOffset < size) {
      const toRead = Math.min(TRAEX_STREAM_CHUNK_BYTES, size - readOffset);
      const bytesRead = readSync(opened.fd, chunkBuf, 0, toRead, readOffset);
      if (bytesRead <= 0) break;
      readOffset += bytesRead;

      let segStart = 0;
      while (segStart < bytesRead) {
        const nlIdx = chunkBuf.indexOf(0x0a, segStart);
        const foundNl = nlIdx >= 0 && nlIdx < bytesRead;
        const segEnd = foundNl ? nlIdx : bytesRead;
        const segLen = segEnd - segStart;

        if (discardingOversizedLine) {
          if (foundNl) {
            discardingOversizedLine = false;
          }
        } else if (lineBytes + segLen > TRAEX_HISTORY_MAX_LINE_BYTES) {
          lineChunks = [];
          lineBytes = 0;
          if (!foundNl) {
            discardingOversizedLine = true;
          }
        } else {
          if (segLen > 0) {
            lineChunks.push(Buffer.from(chunkBuf.subarray(segStart, segEnd)));
            lineBytes += segLen;
          }
          if (foundNl) {
            if (lineBytes > 0) {
              const lineBuf = lineChunks.length === 1
                ? lineChunks[0]!
                : Buffer.concat(lineChunks, lineBytes);
              lineChunks = [];
              lineBytes = 0;
              const hit = traexHistoryLineMatch(lineBuf.toString('utf8'), expectedText);
              if (hit && applySidFilter(hit.cliSessionId, acceptSid)) {
                return hit.cliSessionId === undefined
                  ? { found: true }
                  : { found: true, cliSessionId: hit.cliSessionId };
              }
            } else {
              lineChunks = [];
              lineBytes = 0;
            }
          }
        }

        if (!foundNl) break;
        segStart = nlIdx + 1;
      }
    }
    return { found: false };
  } catch {
    return { found: false };
  } finally {
    try { closeSync(opened.fd); } catch { /* ignore */ }
  }
}

/** Stateful, per-submit counterpart of {@link traexHistoryMatchDelta} for
 *  polled receipt observers (the worker polls a deferred recheck every
 *  SUBMIT_DEFERRED_RECHECK_MS, and two closures — owned / any-text — fire on
 *  the same tick). One cursor is created per paste at its baseByte and:
 *
 *  - reads only bytes appended since the previous call and carries an
 *    incomplete trailing line across polls (UTF-8 safe: raw bytes are kept
 *    until the newline lands, so a multibyte character straddling two writes
 *    is decoded whole), turning O(total-delta-bytes × polls) rescans into
 *    O(total-delta-bytes) over the whole quarantine;
 *  - remembers session ids of complete same-text lines already seen and
 *    re-runs the ownership filter over them on every call, so a lazily-opened
 *    owned rollout fd that appears AFTER its history line (#3444 lazy
 *    ownership) is still accepted later without rescanning old bytes;
 *  - on shrink (same-inode truncation) or an atomic replacement (dev/ino
 *    change, e.g. rename-based rotation — which a size check alone misses when
 *    the new file is already as large as `pos`), restarts the read at the
 *    paste-time `baseByte` floor rather than 0. Bytes at or below that floor
 *    predate this submit and must never be confirmed as its receipt; the
 *    observed candidates are retained since a line already seen stays valid
 *    submit evidence and ownership must keep being re-probed;
 *  - dev/ino/size cannot by themselves prove a same-inode truncate-and-regrow
 *    (copytruncate) or an unlink/recreate that reuses an inode and returns to
 *    the same size before the next poll. The cursor therefore keeps bounded
 *    head/tail content anchors of the consumed prefix and re-checks them each
 *    poll; a mismatch forces the same baseFloor re-base, so a rewrite-inserted
 *    receipt in `[baseFloor, pos)` is not permanently skipped;
 *  - bounds the candidate cache to 64 distinct session ids; if a distinct id
 *    has to be dropped, ownership queries fall back to the authoritative
 *    stateless baseline scan so a late-owned dropped line is still found.
 *
 *  One cursor must serve exactly one `expectedText` (one writeInput); the
 *  stateless helper remains available for one-off scans. */
export interface TraexHistoryDeltaCursor {
  /** Scan newly appended bytes for the submit text; `acceptSid` is re-evaluated
   *  live, including against same-text lines observed on earlier polls. */
  match(expectedText: string, acceptSid?: TraexHistorySidFilter): TraexHistoryMatch;
  /** Bytes pulled into the matching/parse path since creation (the incremental
   *  data-read bound; bounded head/tail anchor verification reads are a fixed
   *  per-poll constant and are excluded). Tests/benchmarks assert the bound. */
  bytesRead(): number;
}

// Same-text lines are exact duplicates of one submitted message; only a handful
// of sibling panes can produce them under one shared TRAE_HOME. The bound only
// guards pathological repetition. A dropped candidate is made safe for the
// ownership query by falling back to the authoritative full baseline scan
// (see `overflowed`), so the bound can never lose a late-owned receipt.
const TRAEX_HISTORY_CURSOR_MAX_CANDIDATES = 64;
// Bounded content anchors of the consumed prefix. dev/ino/size alone cannot prove
// a same-inode truncate-and-regrow (copytruncate) or unlink/recreate that
// reuses an inode and returns to the same size before the next poll. Verifying
// these two windows each poll is O(ANCHOR_BYTES) and detects a rewrite of the
// head/tail of the read window, after which the cursor re-bases to baseFloor.
const TRAEX_HISTORY_CURSOR_ANCHOR_BYTES = 8192;

export function createTraexHistoryDeltaCursor(
  path: string,
  fromByte: number,
): TraexHistoryDeltaCursor {
  // The paste-time boundary: bytes at or below it predate this submit and must
  // never be treated as its receipt, even after the file is truncated or
  // replaced. The incremental position starts there and only moves forward on
  // the same file lineage.
  const baseFloor = normalizeNonNegativeByteOffset(fromByte);
  let pos = baseFloor;
  let pending = Buffer.alloc(0);
  let discardingOversizedLine = false;
  // Identity of the file `pos` refers to. Atomic rename/replace (logrotate)
  // changes dev/ino even when the new size equals or exceeds `pos`; a bare
  // size comparison cannot see that case.
  let identity: { dev: number; ino: number } | undefined;
  // Content anchors over the consumed prefix, used to detect a same-inode
  // rewrite that metadata (ino/size/ctime) cannot distinguish from an append.
  let tailAnchor = Buffer.alloc(0);
  let headAnchor: Buffer | undefined;
  // Session ids of complete same-text lines seen so far, in arrival order,
  // deduped (undefined at most once). Earliest-first preserves the stateless
  // scan's "earliest passing line wins" ordering.
  const candidateSids: (string | undefined)[] = [];
  const seenSids = new Set<string>();
  let overflowed = false;
  let totalBytesRead = 0;

  const readRangeFromFd = (fd: number, offset: number, length: number): Buffer | undefined => {
    if (length <= 0) return Buffer.alloc(0);
    const out = Buffer.alloc(length);
    let filled = 0;
    try {
      while (filled < length) {
        const n = readSync(fd, out, filled, length - filled, offset + filled);
        if (n <= 0) return undefined;
        filled += n;
      }
      return out;
    } catch {
      return undefined;
    }
  };

  // True when the bytes at the recorded frontier still match what was read.
  // A mismatch means the file was rewritten/recreated underneath us, so the
  // monotonic `pos` no longer indexes a stable append-only generation.
  const anchorsIntact = (fd: number): boolean => {
    if (tailAnchor.length > 0) {
      const start = pos - tailAnchor.length;
      if (start < baseFloor) return false;
      const current = readRangeFromFd(fd, start, tailAnchor.length);
      if (!current || !current.equals(tailAnchor)) return false;
    }
    if (headAnchor && headAnchor.length > 0) {
      const currentHead = readRangeFromFd(fd, baseFloor, headAnchor.length);
      if (!currentHead || !currentHead.equals(headAnchor)) return false;
    }
    return true;
  };

  const updateAnchors = (raw: Buffer): void => {
    if (raw.length === 0) return;
    if (headAnchor === undefined) {
      headAnchor = Buffer.from(raw.subarray(0, Math.min(TRAEX_HISTORY_CURSOR_ANCHOR_BYTES, raw.length)));
    } else if (headAnchor.length < TRAEX_HISTORY_CURSOR_ANCHOR_BYTES) {
      const need = Math.min(TRAEX_HISTORY_CURSOR_ANCHOR_BYTES - headAnchor.length, raw.length);
      headAnchor = Buffer.concat([headAnchor, raw.subarray(0, need)]);
    }
    if (raw.length >= TRAEX_HISTORY_CURSOR_ANCHOR_BYTES) {
      tailAnchor = Buffer.from(raw.subarray(raw.length - TRAEX_HISTORY_CURSOR_ANCHOR_BYTES));
    } else {
      const combined = tailAnchor.length > 0
        ? Buffer.concat([tailAnchor, raw])
        : Buffer.from(raw);
      tailAnchor = combined.length > TRAEX_HISTORY_CURSOR_ANCHOR_BYTES
        ? Buffer.from(combined.subarray(combined.length - TRAEX_HISTORY_CURSOR_ANCHOR_BYTES))
        : combined;
    }
  };

  const rememberCandidate = (cliSessionId: string | undefined): void => {
    const key = cliSessionId ?? '';
    if (seenSids.has(key)) return;
    if (candidateSids.length >= TRAEX_HISTORY_CURSOR_MAX_CANDIDATES) {
      // A distinct sid had to be dropped. Ownership re-probing from the cache
      // alone could then miss it after a late fd appears; the owned query
      // falls back to a full baseline scan while this stays true.
      overflowed = true;
      return;
    }
    seenSids.add(key);
    candidateSids.push(cliSessionId);
  };

  const resolveCandidates = (
    acceptSid: TraexHistorySidFilter | undefined,
  ): TraexHistoryMatch | undefined => {
    if (candidateSids.length === 0) return undefined;
    for (const cliSessionId of candidateSids) {
      if (!applySidFilter(cliSessionId, acceptSid)) continue;
      return cliSessionId === undefined
        ? { found: true }
        : { found: true, cliSessionId };
    }
    return undefined;
  };

  const match = (
    expectedText: string,
    acceptSid?: TraexHistorySidFilter,
  ): TraexHistoryMatch => {
    // Re-probe previously observed same-text lines first: the owned rollout fd
    // may appear only now even though its history line landed polls ago.
    const prior = resolveCandidates(acceptSid);
    if (prior) return prior;

    // The candidate cache overflowed and no retained candidate passes: an
    // ownership query must consult every sid, so run the authoritative
    // stateless scan over the baseline window. This only happens in the
    // pathological >64-distinct-sibling case; the common path stays incremental.
    if (overflowed && acceptSid) {
      return traexHistoryMatchDelta(path, baseFloor, expectedText, acceptSid);
    }

    const opened = openRegularFileNoFollow(path);
    if (!opened) return { found: false };

    try {
      const st = opened.stat;
      const nextIdentity = { dev: st.dev, ino: st.ino };
      const identityChanged = identity !== undefined
        && (identity.dev !== nextIdentity.dev || identity.ino !== nextIdentity.ino);
      // Content anchors catch the cases inode/size miss: same-inode
      // truncate-and-regrow to the same size, or unlink/recreate whose inode is
      // reused. Verify before trusting `pos`; a broken anchor forces a re-base.
      const anchorBroken = identity !== undefined && !anchorsIntact(opened.fd);
      if (identity === undefined) {
        identity = nextIdentity;
      } else if (identityChanged || st.size < pos || anchorBroken) {
        // The path now points at a different inode (atomic rename/replace), the
        // same inode was truncated, or the read window's content was rewritten.
        // Restart the read at the paste-time boundary rather than 0: rescanning
        // below `baseFloor` would confirm a same-text line from an EARLIER turn
        // as this submit's receipt. Observed candidates are retained (a line
        // already seen stays valid evidence); the fresh scan may add the
        // rewrite-inserted receipt.
        identity = nextIdentity;
        pos = baseFloor;
        pending = Buffer.alloc(0);
        discardingOversizedLine = false;
        tailAnchor = Buffer.alloc(0);
        headAnchor = undefined;
      }
      if (st.size <= pos) return { found: false };

      const chunkBuf = Buffer.alloc(TRAEX_STREAM_CHUNK_BYTES);
      let matched: TraexHistoryMatch | undefined;

      while (pos < st.size) {
        const toRead = Math.min(TRAEX_STREAM_CHUNK_BYTES, st.size - pos);
        const bytes = readSync(opened.fd, chunkBuf, 0, toRead, pos);
        if (bytes <= 0) break;
        totalBytesRead += bytes;
        pos += bytes;

        const raw = chunkBuf.subarray(0, bytes);
        updateAnchors(raw);

        let segStart = 0;
        while (segStart < bytes) {
          const nlIdx = chunkBuf.indexOf(0x0a, segStart);
          const foundNl = nlIdx >= 0 && nlIdx < bytes;
          const segEnd = foundNl ? nlIdx : bytes;
          const segLen = segEnd - segStart;

          if (discardingOversizedLine) {
            if (foundNl) {
              discardingOversizedLine = false;
            }
          } else if (pending.length + segLen > TRAEX_HISTORY_MAX_LINE_BYTES) {
            pending = Buffer.alloc(0);
            if (!foundNl) {
              discardingOversizedLine = true;
            }
          } else if (foundNl) {
            const lineBuf = pending.length > 0
              ? (segLen > 0 ? Buffer.concat([pending, raw.subarray(segStart, segEnd)]) : pending)
              : raw.subarray(segStart, segEnd);
            pending = Buffer.alloc(0);
            if (lineBuf.length > 0) {
              const hit = traexHistoryLineMatch(lineBuf.toString('utf8'), expectedText);
              if (hit) {
                rememberCandidate(hit.cliSessionId);
                if (!matched && applySidFilter(hit.cliSessionId, acceptSid)) {
                  matched = hit.cliSessionId === undefined
                    ? { found: true }
                    : { found: true, cliSessionId: hit.cliSessionId };
                }
              }
            }
          } else if (segLen > 0) {
            pending = pending.length > 0
              ? Buffer.concat([pending, raw.subarray(segStart, segEnd)])
              : Buffer.from(raw.subarray(segStart, segEnd));
          }

          if (!foundNl) break;
          segStart = nlIdx + 1;
        }

        if (matched) return matched;
      }

      return resolveCandidates(acceptSid) ?? { found: false };
    } catch {
      return { found: false };
    } finally {
      try { closeSync(opened.fd); } catch { /* ignore */ }
    }
  };

  return {
    match,
    bytesRead: () => totalBytesRead,
  };
}

/** Current byte size of history.jsonl (0 when absent), captured before a paste
 *  so the confirmation scan only considers lines this submit appends. */
export function traexHistorySize(path: string): number {
  if (!path) return 0;
  try {
    const st = lstatSync(path);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function matchTraexRolloutPath(target: string): { path: string; cliSessionId: string } | undefined {
  if (!target.endsWith('.jsonl')) return undefined;
  // Accept both the default layout (~/.trae/cli/sessions/...) and any
  // TRAE_HOME override the user may have configured.
  if (!target.includes('/sessions/') && !target.includes('.trae')) {
    // Fast reject: the path has neither the sessions subdir nor the default
    // TRAE home marker. Avoid false positives against Codex rollouts which
    // share the same rollout-*.jsonl filename shape.
    if (!target.includes('/cli/sessions/')) return undefined;
  }
  const sid = traexSessionIdFromRolloutPath(target);
  if (!sid) return undefined;
  return { path: target, cliSessionId: sid };
}

function cacheTraexRolloutMeta(
  path: string,
  result: { kind: TraexRolloutKind; startedAtMs?: number },
): { kind: TraexRolloutKind; startedAtMs?: number } {
  traexRolloutMetaCache.delete(path);
  if (traexRolloutMetaCache.size >= TRAEX_ROLLOUT_META_CACHE_MAX) {
    const oldest = traexRolloutMetaCache.keys().next().value;
    if (oldest !== undefined) traexRolloutMetaCache.delete(oldest);
  }
  traexRolloutMetaCache.set(path, result);
  return result;
}

function traexRolloutMeta(path: string): {
  kind: TraexRolloutKind;
  startedAtMs?: number;
} {
  const cached = traexRolloutMetaCache.get(path);
  if (cached) return cached;

  const opened = openRegularFileNoFollow(path);
  if (!opened) return { kind: 'empty' };

  const size = opened.stat.size;
  if (size <= 0) {
    try { closeSync(opened.fd); } catch { /* ignore */ }
    return { kind: 'empty' };
  }

  const maxBytes = Math.min(size, TRAEX_SESSION_META_SCAN_MAX_BYTES);
  const chunkBuf = Buffer.alloc(Math.min(maxBytes, TRAEX_STREAM_CHUNK_BYTES));
  const lineChunks: Buffer[] = [];
  let totalRead = 0;
  let foundNewline = false;
  try {
    while (totalRead < maxBytes) {
      const toRead = Math.min(chunkBuf.length, maxBytes - totalRead);
      const bytesRead = readSync(opened.fd, chunkBuf, 0, toRead, totalRead);
      if (bytesRead <= 0) break;
      const nl = chunkBuf.subarray(0, bytesRead).indexOf(0x0a);
      if (nl >= 0) {
        if (nl > 0) lineChunks.push(Buffer.from(chunkBuf.subarray(0, nl)));
        foundNewline = true;
        break;
      }
      lineChunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      totalRead += bytesRead;
    }
  } catch {
    return { kind: 'pending' };
  } finally {
    try { closeSync(opened.fd); } catch { /* ignore */ }
  }

  if (!foundNewline) return { kind: 'pending' };

  const firstLine = (lineChunks.length === 1
    ? lineChunks[0]!
    : Buffer.concat(lineChunks)).toString('utf8');
  let entry: any;
  try { entry = JSON.parse(firstLine); } catch {
    return { kind: 'pending' };
  }
  if (entry?.type !== 'session_meta' || !entry.payload || typeof entry.payload !== 'object') {
    return cacheTraexRolloutMeta(path, { kind: 'legacy' });
  }

  const payload = entry.payload;
  const threadSource = payload.thread_source;
  let kind: TraexRolloutKind = 'legacy';
  if (isInternalCodexSessionMeta(payload)) {
    kind = 'internal';
  } else if (threadSource === 'user') {
    kind = 'user';
  }
  const rawTimestamp = typeof payload.timestamp === 'string'
    ? payload.timestamp
    : typeof entry.timestamp === 'string'
      ? entry.timestamp
      : undefined;
  const parsedTimestamp = rawTimestamp ? Date.parse(rawTimestamp) : NaN;
  const result = {
    kind,
    ...(Number.isFinite(parsedTimestamp) ? { startedAtMs: parsedTimestamp } : {}),
  };
  return cacheTraexRolloutMeta(path, result);
}

/** Test-only: inspect rollout metadata classification and cache eviction behavior. */
export function __testOnly_readTraexRolloutMeta(path: string): {
  kind: TraexRolloutKind;
  startedAtMs?: number;
} {
  return traexRolloutMeta(path);
}

function traexRolloutRefs(targets: Iterable<string>): TraexRolloutRef[] {
  const refs = new Map<string, TraexRolloutRef>();
  for (const target of targets) {
    const hit = matchTraexRolloutPath(target);
    if (!hit || refs.has(hit.path)) continue;
    refs.set(hit.path, { ...hit, ...traexRolloutMeta(hit.path) });
  }
  return [...refs.values()];
}

function newestTraexRollout(refs: TraexRolloutRef[]): TraexRolloutRef | undefined {
  const timestamped = refs.filter(
    (ref): ref is TraexRolloutRef & { startedAtMs: number } => ref.startedAtMs !== undefined,
  );
  if (timestamped.length === 0) return undefined;
  const maxStartedAt = Math.max(...timestamped.map(ref => ref.startedAtMs));
  const newest = timestamped.filter(ref => ref.startedAtMs === maxStartedAt);
  return newest.length === 1 ? newest[0] : undefined;
}

function selectableTraexRollouts(refs: TraexRolloutRef[]): TraexRolloutRef[] {
  const userRefs = refs.filter(ref => ref.kind === 'user');
  if (userRefs.length > 0) return userRefs;
  const legacyRefs = refs.filter(ref => ref.kind === 'legacy');
  if (legacyRefs.length > 0) return legacyRefs;
  return [];
}

function selectTraexRollout(
  refs: TraexRolloutRef[],
  preferredSessionId?: string,
): TraexRolloutRef | undefined {
  const candidates = selectableTraexRollouts(refs);
  if (candidates.length === 0) return undefined;

  const preferred = preferredSessionId
    ? candidates.find(ref => ref.cliSessionId.toLowerCase() === preferredSessionId.toLowerCase())
    : undefined;
  const newest = newestTraexRollout(candidates);
  if (preferred) {
    if (newest?.startedAtMs !== undefined
      && preferred.startedAtMs !== undefined
      && newest.startedAtMs > preferred.startedAtMs) {
      return newest;
    }
    return preferred;
  }
  if (candidates.length === 1) return candidates[0];
  return newest;
}

const PROC_LOCKS_PATH = '/proc/locks';
const TRAEX_WRITER_LOCK_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
// `<id>: [-> ]<kind> <ADVISORY|MANDATORY> <access> <pid> <major>:<minor>:<inode> …`
// (fs/locks.c lock_get_status: major/minor in hex, inode in decimal). A `->`
// line is a task blocked waiting for that lock, not its holder.
const PROC_LOCKS_LINE_RE = /^\d+:\s+(->\s+)?(\S+)\s+\S+\s+(\S+)\s+(-?\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/i;

export interface ProcLockHold {
  major: number;
  minor: number;
  inode: bigint;
}

/** Files `pid` holds an exclusive advisory lock on, from /proc/locks text.
 *  FLOCK and POSIX locks record their holder's pid as the INIT pid namespace
 *  sees it, so a process inside a sandbox's own pid namespace still shows up
 *  under the pid the host observes; OFD locks carry no pid (-1) and never
 *  match. Pure: the caller reads the table. */
export function procLocksExclusiveHoldsOf(table: string, pid: number): ProcLockHold[] {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  const holds: ProcLockHold[] = [];
  for (const line of table.split('\n')) {
    const m = PROC_LOCKS_LINE_RE.exec(line);
    if (!m || m[1]) continue;
    const kind = m[2]!.toUpperCase();
    if ((kind !== 'FLOCK' && kind !== 'POSIX') || m[3]!.toUpperCase() !== 'WRITE' || Number(m[4]) !== pid) continue;
    holds.push({ major: parseInt(m[5]!, 16), minor: parseInt(m[6]!, 16), inode: BigInt(m[7]!) });
  }
  return holds;
}

/** glibc's dev_t layout (what Node and Bun stat report) → major / minor. */
function devMajorMinor(dev: bigint): { major: number; minor: number } {
  return {
    major: Number(((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)),
    minor: Number((dev & 0xffn) | ((dev >> 12n) & ~0xffn)),
  };
}

function traexWriterLockDir(): string {
  return join(traeHome(), 'cli', 'thread-writer-locks');
}

// The lock table is a full kernel walk on every read (≈5ms for 1k lines,
// ≈110ms for 20k), and in the refused mode several finders run back to back
// for one decision. A lock that appears inside this window is seen by the
// next poll; a released one cannot be re-taken by anyone else's pid.
const PROC_LOCKS_CACHE_MS = 500;
let procLocksCache: { path: string; atMs: number; table: string } | undefined;
let procLocksPathOverride: string | undefined;

function readProcLocks(path: string): string | undefined {
  const now = Date.now();
  if (procLocksCache?.path === path && now - procLocksCache.atMs < PROC_LOCKS_CACHE_MS) return procLocksCache.table;
  try {
    const table = readFileSync(path, 'utf8');
    procLocksCache = { path, atMs: now, table };
    return table;
  } catch {
    procLocksCache = undefined;
    return undefined;
  }
}

/** Test-only: read the lock table from `path` (undefined → /proc/locks). */
export function __testOnly_setProcLocksPath(path: string | undefined): void {
  procLocksPathOverride = path;
  procLocksCache = undefined;
}

/** `linux:<starttime>` — how TRAE names a writer in `<id>.owner.json`. The
 *  start time (clock ticks since boot, /proc/<pid>/stat field 22) is the same
 *  seen from any pid namespace, unlike the pid TRAE writes beside it. */
function linuxProcessStartId(pid: number): string | undefined {
  let stat: string;
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return undefined; }
  const startTime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  return startTime && /^\d+$/.test(startTime) ? `linux:${startTime}` : undefined;
}

function ownerRecordNames(lockDir: string, id: string, startId: string | undefined): boolean {
  if (!startId) return false;
  const opened = openRegularFileNoFollow(join(lockDir, `${id}.owner.json`));
  if (!opened) return false;
  try {
    if (opened.stat.size <= 0 || opened.stat.size > TRAEX_OWNER_RECORD_MAX_BYTES) return false;
    const buf = Buffer.alloc(opened.stat.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(opened.fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset === TRAEX_OWNER_RECORD_MAX_BYTES) {
      const probe = Buffer.alloc(1);
      if (readSync(opened.fd, probe, 0, 1, offset) > 0) return false;
    }
    const record = JSON.parse(buf.subarray(0, offset).toString('utf8')) as { process_start_id?: unknown };
    return record?.process_start_id === startId;
  } catch {
    return false;
  } finally {
    try { closeSync(opened.fd); } catch { /* ignore */ }
  }
}

/** Test-only: exercise owner record validation (symlink/FIFO/size cap) cross-platform. */
export function __testOnly_ownerRecordNames(
  lockDir: string,
  id: string,
  startId: string | undefined,
): boolean {
  return ownerRecordNames(lockDir, id, startId);
}

interface TraexWriterLockScan {
  sessionIds: string[];
  /** Exclusive locks the pid holds anywhere — kept for the log when none of
   *  them turns out to be a thread lock of this TRAE_HOME. */
  exclusiveHolds: number;
}

function scanTraexWriterLocks(
  pid: number,
  opts: { procLocksPath?: string; lockDir?: string } = {},
): TraexWriterLockScan | undefined {
  const table = readProcLocks(opts.procLocksPath ?? procLocksPathOverride ?? PROC_LOCKS_PATH);
  if (table === undefined) return undefined;
  const holds = procLocksExclusiveHoldsOf(table, pid);
  if (holds.length === 0) return { sessionIds: [], exclusiveHolds: 0 };
  const lockDir = opts.lockDir ?? traexWriterLockDir();
  let names: string[];
  try { names = readdirSync(lockDir); } catch { return { sessionIds: [], exclusiveHolds: holds.length }; }
  let startId: string | undefined | null = null;
  const sessionIds: string[] = [];
  for (const name of names) {
    const id = TRAEX_WRITER_LOCK_FILE_RE.exec(name)?.[1];
    if (!id) continue;
    let st: BigIntStats;
    try { st = lstatSync(join(lockDir, name), { bigint: true }); } catch { continue; }
    if (!st.isFile()) continue;
    const sameInode = holds.filter(h => h.inode === st.ino);
    if (sameInode.length === 0) continue;
    const dev = devMajorMinor(st.dev);
    if (sameInode.some(h => h.major === dev.major && h.minor === dev.minor)) {
      sessionIds.push(id);
      continue;
    }
    // stat() and /proc/locks can disagree on the device of the very same file:
    // btrfs reports a per-subvolume st_dev, an overlay without xino a per-layer
    // one, while the lock table prints the superblock's (measured). There the
    // inode alone could also be another filesystem's, so it counts only when
    // TRAE's own record of this lock names a writer started exactly when pid was.
    if (startId === null) startId = linuxProcessStartId(pid);
    if (ownerRecordNames(lockDir, id, startId)) sessionIds.push(id);
  }
  return { sessionIds, exclusiveHolds: holds.length };
}

/** TRAE thread ids whose writer lock `pid` holds, from the kernel lock table.
 *
 *  TRAE takes an exclusive flock on `<TRAE_HOME>/cli/thread-writer-locks/
 *  <thread-id>.lock` for every thread it writes, from startup on (measured on
 *  0.213.1, 0.214.1 and 0.216.0: `FLOCK ADVISORY WRITE <traex pid>`). Unlike
 *  `/proc/<pid>/fd`, /proc/locks is world-readable and needs no ptrace access
 *  to the holder, so this is what still names the thread of a TRAE process
 *  inside a sandbox whose fd table procfs refuses. A lock file counts by
 *  device + inode, so a lock the process holds on another filesystem cannot
 *  be mistaken for a thread lock of this TRAE_HOME (where the two disagree on
 *  the device, see scanTraexWriterLocks). Undefined when the lock table itself
 *  cannot be read; an empty list when the pid holds no thread lock here. The
 *  pid in `<id>.owner.json` is no substitute on its own: it is the one inside
 *  the sandbox's pid namespace. */
export function findTraexWriterLockSessionIdsByPid(
  pid: number,
  opts: { procLocksPath?: string; lockDir?: string } = {},
): string[] | undefined {
  return scanTraexWriterLocks(pid, opts)?.sessionIds;
}

/** How the files of a TRAE process were last enumerated, per pid. */
export type TraexProcessFileSource =
  | { via: 'fd' }
  /** procfs refused the fd table; the kernel lock table named these threads
   *  (`exclusiveHolds`: every exclusive lock the pid holds, matched or not). */
  | { via: 'writer-lock'; denial: ProcessOpenFilesDenial; sessionIds: string[]; exclusiveHolds: number }
  /** procfs refused the fd table and the lock table could not be read either. */
  | { via: 'none'; denial: ProcessOpenFilesDenial };

const TRAEX_FILE_SOURCE_MAX = 64;
const traexFileSources = new Map<number, TraexProcessFileSource>();

function recordTraexFileSource(pid: number, source: TraexProcessFileSource): void {
  traexFileSources.delete(pid);
  traexFileSources.set(pid, source);
  if (traexFileSources.size > TRAEX_FILE_SOURCE_MAX) {
    const oldest = traexFileSources.keys().next().value as number | undefined;
    if (oldest !== undefined) traexFileSources.delete(oldest);
  }
}

/** Drop the last enumeration of a pid whose procfs entry is gone (exited and
 *  reaped) or otherwise unreadable. The map is keyed by bare pid with no
 *  incarnation check, so a stale entry could otherwise be read back as the
 *  diagnosis of whichever process the kernel later reuses that pid for. */
function invalidateTraexProcessFileSource(pid: number): void {
  traexFileSources.delete(pid);
}

/** The result of the latest enumeration of `pid` by the finders below, for
 *  logs and notices. Undefined before the first one. */
export function traexProcessFileSource(pid: number): TraexProcessFileSource | undefined {
  return traexFileSources.get(pid);
}

/** Paths a TRAE process holds, in the shape the finders parse: its real fd
 *  targets when procfs lets us read them. When procfs refuses (a sandbox
 *  namespace this uid does not own — see ProcessOpenFilesDenial), the writer
 *  locks it holds stand in: each thread's lock file plus that thread's
 *  rollout, located by id like any resume target. The selection below still
 *  reads each rollout's own session_meta, so a subagent / guardian thread
 *  the process also holds stays as unadoptable as with real fds. Undefined
 *  when neither source is readable — "cannot prove ownership". */
function traexProcessFileTargets(pid: number): string[] | undefined {
  const probe = probeProcessOpenFiles(pid);
  if (probe.status === 'ok') {
    recordTraexFileSource(pid, { via: 'fd' });
    return probe.targets;
  }
  if (probe.status !== 'denied') {
    // Unavailable (the pid has exited and been reaped, or enumeration cannot
    // run): fail closed and forget the previous process's diagnosis so a pid
    // reuse cannot inherit it.
    invalidateTraexProcessFileSource(pid);
    return undefined;
  }
  const denial: ProcessOpenFilesDenial = { code: probe.code, stage: probe.stage };
  const scan = scanTraexWriterLocks(pid);
  if (!scan) {
    recordTraexFileSource(pid, { via: 'none', denial });
    return undefined;
  }
  recordTraexFileSource(pid, { via: 'writer-lock', denial, ...scan });
  const lockDir = traexWriterLockDir();
  const targets: string[] = [];
  for (const id of scan.sessionIds) {
    targets.push(join(lockDir, `${id}.lock`));
    const rollout = findTraexRolloutBySessionId(id);
    if (rollout) targets.push(rollout);
  }
  return targets;
}

/** Find the visible top-level rollout an externally-running TRAE process owns.
 *  TRAE can keep the parent rollout and internal guardian/subagent rollouts open
 *  in the same process. Internal rollouts are never adoptable. When a current
 *  top-level session is supplied it remains preferred unless a newer top-level
 *  user rollout proves a real in-process `/new` rotation. */
export function findTraexRolloutByPid(
  pid: number,
  preferredSessionId?: string,
): { path: string; cliSessionId: string } | undefined {
  const targets = traexProcessFileTargets(pid);
  if (!targets) return undefined;
  const selected = selectTraexRollout(traexRolloutRefs(targets), preferredSessionId);
  return selected ? { path: selected.path, cliSessionId: selected.cliSessionId } : undefined;
}

/** Resolve the user-visible TRAE thread held by a process from its writer lock.
 * Unlike rollout files, these locks remain addressable when Orca has unlinked
 * an old rollout that the live process still keeps open. */
export function findTraexThreadByPid(
  pid: number,
): { cliSessionId: string; title?: string } | undefined {
  const targets = traexProcessFileTargets(pid);
  if (!targets) return undefined;
  const ids = [...new Set(targets.flatMap(target => {
    const match = /[\\/]thread-writer-locks[\\/]([0-9a-f-]{36})\.lock(?: \(deleted\))?$/i.exec(target);
    return match?.[1] ? [match[1]] : [];
  }))];
  if (ids.length === 0) return undefined;
  return withTraeDb((db) => {
    const placeholders = ids.map(() => '?').join(',');
    let rows: Array<{ id?: string; title?: string; firstMessage?: string; updatedAt?: number; source?: string }>;
    try {
      rows = db.prepare(
        `SELECT id, title, first_user_message AS firstMessage, updated_at_ms AS updatedAt, thread_source AS source FROM threads WHERE id IN (${placeholders})`,
      ).all(...ids);
    } catch {
      rows = db.prepare(
        `SELECT id, title, first_user_message AS firstMessage FROM threads WHERE id IN (${placeholders})`,
      ).all(...ids);
    }
    const candidates = rows
      .filter(row => typeof row.id === 'string' && row.source !== 'subagent')
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const selected = candidates.find(row => row.source === 'user') ?? candidates[0];
    if (!selected?.id) return undefined;
    // Both columns can mirror the first prompt on ≤0.207/0.210 DBs; an
    // envelope-less bare (transcript + solo) follow-up there carries the
    // appended <botmux_formatting> block — strip before it reaches the orca
    // live /adopt card title (#2716).
    const rawTitleSource = String(selected.title || selected.firstMessage || '');
    const title = stripBotmuxDisplayBlocks(rawTitleSource).replace(/\s+/g, ' ').trim();
    const titleChars = Array.from(title);
    return {
      cliSessionId: selected.id,
      ...(title ? { title: titleChars.length > 80 ? `${titleChars.slice(0, 79).join('')}…` : title } : {}),
    };
  }) ?? undefined;
}

/** Lowercased set of TRAE session ids whose rollout the pid holds open (or,
 *  when procfs refuses its fd table, whose writer lock it holds — see
 *  traexProcessFileTargets). The
 *  ownership gate for a shared-history.jsonl submit match: only a sid this pid
 *  actually owns is safe to accept, so a concurrent sibling pane's identical
 *  text can't hand back a foreign session id. Empty Set = pid holds no TRAE
 *  rollout; undefined = enumeration unavailable (callers must treat undefined
 *  as "cannot prove ownership" — fail closed, do not bind). Mirrors
 *  findCodexRolloutSetByPid. */
export function findTraexRolloutSetByPid(pid: number): Set<string> | undefined {
  const targets = traexProcessFileTargets(pid);
  if (!targets) return undefined;
  const set = new Set<string>();
  for (const ref of selectableTraexRollouts(traexRolloutRefs(targets))) {
    set.add(ref.cliSessionId.toLowerCase());
  }
  return set;
}

/** Pure ownership decision: is `cliSessionId` one of the rollouts the observed
 *  pid holds open? `ownedRollouts` is the lowercased sid set from
 *  findTraexRolloutSetByPid (undefined when fd enumeration was unavailable).
 *  FAIL CLOSED — a missing set or a non-member id returns false so the caller
 *  never binds the bridge (or persists a resume id) it can't prove the pid owns.
 *  Extracted so the exact predicate the worker's persist/attach gates use is
 *  unit-testable without a live pid. Byte-for-byte the same predicate as
 *  codexHistorySidIsOwned, so it delegates. A call-time wrapper rather than a
 *  `const` alias: reading the import at module load makes this module fail to
 *  load under any partial mock of codex-transcript. */
export function traexHistorySidIsOwned(
  cliSessionId: string,
  ownedRollouts: Set<string> | undefined,
): boolean {
  return codexHistorySidIsOwned(cliSessionId, ownedRollouts);
}

function readTraexDirectory(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

function parseCanonicalTraexRolloutParts(
  rel: string,
): [string, string, string, string] | undefined {
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return undefined;
  const parts = rel.split(sep);
  if (parts.length !== 4
    || !TRAEX_YEAR_DIR_RE.test(parts[0]!)
    || !TRAEX_MONTH_DIR_RE.test(parts[1]!)
    || !TRAEX_DAY_DIR_RE.test(parts[2]!)
    || !parts[3]!.startsWith('rollout-')) {
    return undefined;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function isCanonicalTraexRolloutPath(
  path: string,
  sessionsRoot: string,
): boolean {
  if (!path || !sessionsRoot) return false;
  if (path.split(/[\\/]/).includes('..')) return false;

  let realRoot: string;
  try {
    realRoot = realpathSync(sessionsRoot);
  } catch {
    return false;
  }

  let checkRoot = sessionsRoot;
  let parts = parseCanonicalTraexRolloutParts(relative(sessionsRoot, path));
  if (!parts && realRoot !== sessionsRoot) {
    parts = parseCanonicalTraexRolloutParts(relative(realRoot, path));
    checkRoot = realRoot;
  }
  if (!parts) return false;

  const [year, month, day, file] = parts;
  const yearPath = join(checkRoot, year);
  const monthPath = join(yearPath, month);
  const dayPath = join(monthPath, day);
  const leafPath = join(dayPath, file);

  try {
    for (const dirPath of [yearPath, monthPath, dayPath]) {
      const dirStat = lstatSync(dirPath);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    }
    const leafStat = lstatSync(leafPath);
    if (leafStat.isSymbolicLink() || !leafStat.isFile()) return false;

    const realPath = realpathSync(path);
    const realParts = parseCanonicalTraexRolloutParts(relative(realRoot, realPath));
    if (!realParts) return false;
    return realParts[0] === year
      && realParts[1] === month
      && realParts[2] === day
      && realParts[3] === file;
  } catch {
    return false;
  }
}

function findIndexedTraexRollout(
  cliSessionId: string,
  sessionsRoot: string,
  dbPath?: string,
): string | undefined {
  const rows = withTraeDb((db) => db.prepare(
    'SELECT rollout_path AS rolloutPath FROM threads WHERE id = ? LIMIT 1',
  ).all(cliSessionId) as { rolloutPath?: string }[], dbPath) ?? [];
  const path = rows[0]?.rolloutPath;
  if (typeof path !== 'string'
    || !isCanonicalTraexRolloutPath(path, sessionsRoot)
    || traexSessionIdFromRolloutPath(path)?.toLowerCase() !== cliSessionId.toLowerCase()) {
    return undefined;
  }
  return path;
}

function findTraexRolloutInDateTree(sessionsRoot: string, cliSessionId: string): string | undefined {
  const years = readTraexDirectory(sessionsRoot)
    .filter((entry) => entry.isDirectory() && TRAEX_YEAR_DIR_RE.test(entry.name))
    .sort((a, b) => b.name.localeCompare(a.name));
  for (const year of years) {
    const yearPath = join(sessionsRoot, year.name);
    const months = readTraexDirectory(yearPath)
      .filter((entry) => entry.isDirectory() && TRAEX_MONTH_DIR_RE.test(entry.name))
      .sort((a, b) => b.name.localeCompare(a.name));
    for (const month of months) {
      const monthPath = join(yearPath, month.name);
      const days = readTraexDirectory(monthPath)
        .filter((entry) => entry.isDirectory() && TRAEX_DAY_DIR_RE.test(entry.name))
        .sort((a, b) => b.name.localeCompare(a.name));
      for (const day of days) {
        const dayPath = join(monthPath, day.name);
        const rollout = readTraexDirectory(dayPath)
          .filter((entry) => entry.isFile() && entry.name.startsWith('rollout-'))
          // ISO timestamps are embedded in the filename, so descending name
          // order selects the newest resume segment within one day.
          .sort((a, b) => b.name.localeCompare(a.name))
          .find((entry) => traexSessionIdFromRolloutPath(entry.name)?.toLowerCase()
            === cliSessionId.toLowerCase());
        if (rollout) return join(dayPath, rollout.name);
      }
    }
  }
  return undefined;
}

function recordTraexRolloutLookupMiss(key: string, nowMs: number): void {
  const previous = traexRolloutLookupMisses.get(key);
  const backoffMs = previous
    ? Math.min(previous.backoffMs * 2, TRAEX_ROLLOUT_LOOKUP_MAX_BACKOFF_MS)
    : TRAEX_ROLLOUT_LOOKUP_INITIAL_BACKOFF_MS;
  // Refresh insertion order so the bounded map evicts the least-recent miss.
  traexRolloutLookupMisses.delete(key);
  traexRolloutLookupMisses.set(key, {
    nextFilesystemScanAtMs: nowMs + backoffMs,
    backoffMs,
  });
  if (traexRolloutLookupMisses.size > TRAEX_ROLLOUT_LOOKUP_MISS_CACHE_MAX) {
    const oldest = traexRolloutLookupMisses.keys().next().value as string | undefined;
    if (oldest !== undefined) traexRolloutLookupMisses.delete(oldest);
  }
}

/** Locate the rollout file for a given TRAE session UUID.
 *
 * `traeHomePath` optionally overrides the TRAE data root for THIS lookup
 * (sessions root + state DB both derive from it); callers that need to probe
 * the default root while a different TRAE_HOME is in effect pass it explicitly
 * instead of mutating process.env — the finders are re-entrant and the worker
 * has async bridge readers that share process.env.
 *
 * TRAE's `threads` table is the authoritative session→path index. Older TRAE
 * versions may not expose `rollout_path`, so lookup degrades to the documented
 * `sessions/YYYY/MM/DD/rollout-<ts>-<sid>.jsonl` tree. Newer releases may
 * append `_<first-turn-id>` after the stable sid for a resumed segment. The
 * fallback never
 * descends into rollout sidecars (`*.artifacts`, `tool-results`,
 * `rollout-blobs`), whose contents cannot be top-level sessions and may span
 * gigabytes. Repeated fallback misses are backed off, while the cheap indexed
 * lookup remains live on every late-attach tick. */
export function findTraexRolloutBySessionId(cliSessionId: string, traeHomePath?: string): string | undefined {
  if (!cliSessionId) return undefined;
  const sessionsRoot = traeHomePath ? join(traeHomePath, 'cli', 'sessions') : traeSessionsRoot();
  const dbPath = traeHomePath ? join(traeHomePath, 'cli', 'state_5.sqlite') : traeStateDbPath();
  const missKey = `${sessionsRoot}\0${cliSessionId.toLowerCase()}`;

  const indexed = findIndexedTraexRollout(cliSessionId, sessionsRoot, dbPath);
  if (indexed) {
    traexRolloutLookupMisses.delete(missKey);
    return indexed;
  }
  if (!existsSync(sessionsRoot)) return undefined;

  const nowMs = Date.now();
  const miss = traexRolloutLookupMisses.get(missKey);
  if (miss && nowMs < miss.nextFilesystemScanAtMs) return undefined;

  const scanned = findTraexRolloutInDateTree(sessionsRoot, cliSessionId);
  if (scanned) {
    traexRolloutLookupMisses.delete(missKey);
    return scanned;
  }
  recordTraexRolloutLookupMiss(missKey, nowMs);
  return undefined;
}


/**
 * The default-root path when `cliSessionId` has a rollout under the default
 * ~/.trae but none under the TRAE_HOME in effect (a bot that got its own
 * TRAE_HOME after the session started there); undefined otherwise, including
 * when no TRAE_HOME override is in effect. The default-root lookup passes the
 * root as an argument — never temporarily rewrites process.env, which async
 * bridge readers share.
 */
export function traexResumeTargetLeftInDefaultHome(cliSessionId: string): string | undefined {
  const defaultHome = join(homedir(), '.trae');
  if (!cliSessionId || traeHome() === defaultHome) return undefined;
  if (findTraexRolloutBySessionId(cliSessionId)) return undefined;
  return findTraexRolloutBySessionId(cliSessionId, defaultHome) ? defaultHome : undefined;
}

/** Find the newest TRAE native session whose opening prompt contains Botmux's
 *  session id. This mirrors Codex's history.jsonl bridge, but TRAE keeps the
 *  mapping in the `threads` SQLite table. TraeX 0.210+ rewrites
 *  `first_user_message` on later follow-ups while keeping the original opening
 *  prompt in `preview`, so inspect both columns (probing live schema columns
 *  first for backward compatibility with older TraeX DBs). */
export function findTraexSessionIdByBotmuxSessionId(
  botmuxSessionId: string,
  dbPath = traeStateDbPath(),
): string | undefined {
  if (!botmuxSessionId) return undefined;
  return withTraeDb((db) => {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name?: unknown }>)
        .map(column => column.name),
    );
    if (!columns.has('id')) return undefined;
    const hasFirst = columns.has('first_user_message');
    const hasPreview = columns.has('preview');
    if (!hasFirst && !hasPreview) return undefined;
    const select = `SELECT id, ${hasFirst ? 'first_user_message AS firstMessage' : 'NULL AS firstMessage'}, ${hasPreview ? 'preview AS preview' : 'NULL AS preview'} FROM threads ORDER BY created_at DESC LIMIT 200`;
    const rows = db.prepare(select).all() as { id?: string; firstMessage?: string | null; preview?: string | null }[];
    // Preserve newest-first across columns: prefer immutable `preview` WITHIN
    // each row (TraeX 0.208+/0.210+ keeps the original opening prompt there even
    // after follow-ups overwrite `first_user_message`), then fall back to the
    // same row's `first_user_message` for older schemas / empty preview. A
    // column-wide first pass could return an older preview match ahead of a
    // newer first-message match.
    for (const r of rows) {
      if (typeof r.id !== 'string') continue;
      if (typeof r.preview === 'string' && r.preview.includes(botmuxSessionId)) return r.id;
      if (typeof r.firstMessage === 'string' && r.firstMessage.includes(botmuxSessionId)) return r.id;
    }
    return undefined;
  }, dbPath) ?? undefined;
}

/** One exact-id resolution path for launch arguments and resume receipts. */
export function resolveTraexResumeSessionId(botmuxSessionId?: string, persistedNativeId?: string): string | undefined {
  return persistedNativeId || (botmuxSessionId ? findTraexSessionIdByBotmuxSessionId(botmuxSessionId) : undefined);
}
