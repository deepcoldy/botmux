import { appliedReasoningSelectionFromRecord, type AppliedReasoningSelection } from './native-reasoning-observation.js';
/**
 * Reader for Codex's per-session rollout JSONL.
 *
 * Codex stores each session's full transcript at
 *   ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ts>-<cliSessionId>.jsonl
 * and creates the file lazily on the first user submit. The bridge fallback
 * cares about three records:
 *
 *   - native turn-start: `event_msg.payload` `task_started`, which can
 *     precede the persisted user message by a long interval.
 *   - user turn-start: `response_item.payload` message role=user
 *     (input_text content). Stable across every codex version.
 *   - turn terminal: `event_msg.payload` `task_complete`, which carries the
 *     final visible text in `last_agent_message` (may be empty) and fires
 *     exactly ONCE per turn.
 *
 * Why task_complete and NOT the assistant `response_item` message:
 *   - Codex USED to tag the final assistant message `phase:'final_answer'`,
 *     which older readers keyed on. Newer codex (observed >=0.146, and
 *     model-provider dependent) DROPPED that field: the final assistant
 *     message and every mid-turn assistant message are now byte-identically
 *     `phase:undefined`, so no assistant `response_item` is a safe boundary —
 *     keying on one would close the turn on the first mid-turn preamble and
 *     truncate (or, if a stale second final is buffered, double-emit).
 *   - `task_complete` is present in every observed schema (0.139 / 0.145 /
 *     0.146), fires once per turn, and dedups codex's THREE representations of
 *     one answer (event_msg agent_message / response_item message / event_msg
 *     task_complete) down to a single emit — no cross-source dedup needed.
 *   - A cancelled turn writes `turn_aborted` (no task_complete); we surface it
 *     as an `ambiguous` terminal so the durable delivery is released instead
 *     of wedging as "running" forever.
 *
 * This mirrors the traex reader (traex-transcript.ts), which adopted the same
 * task_complete boundary earlier for the identical no-reliable-phase reason.
 *
 * Pure I/O. Attribution belongs in CodexBridgeQueue.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { truncateUtf16WellFormed } from '../utils/unicode.js';
import { nativeGoalFromEvent, type NativeGoalState } from './native-goal-state.js';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { codexHome, codexHistoryPath, codexSessionsRoot } from './codex-paths.js';
import { openDatabaseSyncNow } from './sqlite-compat.js';
import { baselineJsonlCursor, beginJsonlDrain, iterateJsonlLines, scanJsonlBackward, scanJsonlBackwardFd } from './jsonl-cursor.js';
import type { CodexThreadSettings } from './codex-service-tier.js';
// cot-subject 与 process-open-files 只用语言/Node 内建，等价于内联，不违反本模块 dependency-free 口径。
import { listProcessOpenFiles } from '../utils/process-open-files.js';
import { boundSubjectForTransport, subjectFromArgsString, subjectFromInputObject } from './cot-subject.js';
import { isInternalCodexSessionMeta } from './codex-session-meta.js';

const UNTRUSTED_SESSION_SCAN_MAX_DEPTH = 3;
const UNTRUSTED_SESSION_SCAN_MAX_ENTRIES = 50_000;
const TRUSTED_SESSION_SCAN_MAX_DEPTH = 8;
const TRUSTED_SESSION_SCAN_MAX_ENTRIES = 200_000;

const SUBAGENT_DRAIN_CHUNK_BYTES = 64 * 1024;
const SUBAGENT_DRAIN_MAX_LINE_BYTES = 1024 * 1024;
const ROLLOUT_TAIL_MAX_BYTES = 16 * 1024 * 1024;

const TASK_COMPLETE_MARKER = Buffer.from('"task_complete"');
const TURN_ABORTED_MARKER = Buffer.from('"turn_aborted"');
const TASK_STARTED_MARKER = Buffer.from('"task_started"');
const ERROR_MARKER = Buffer.from('"error"');
const THREAD_SETTINGS_APPLIED_MARKER = Buffer.from('thread_settings_applied');
const CUSTOM_TOOL_CALL_MARKER = Buffer.from('"custom_tool_call"');
const CUSTOM_TOOL_CALL_OUTPUT_MARKER = Buffer.from('"custom_tool_call_output"');
const FUNCTION_CALL_MARKER = Buffer.from('"function_call"');
const FUNCTION_CALL_OUTPUT_MARKER = Buffer.from('"function_call_output"');
const ITEM_COMPLETED_MARKER = Buffer.from('"item_completed"');
const COMMAND_EXECUTION_MARKER = Buffer.from('"CommandExecution"');

/** Open a rollout path non-blockingly and verify via fstat that the opened fd
 *  is a regular file. Rejects FIFOs/devices/directories (without blocking) and,
 *  when `noFollow` is true, rejects symlinks atomically via O_NOFOLLOW. */
function openRegularRolloutFd(path: string, noFollow = false): { fd: number; stat: Stats } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY
        | (constants.O_NONBLOCK ?? 0)
        | (noFollow ? (constants.O_NOFOLLOW ?? 0) : 0),
    );
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      try { closeSync(fd); } catch { /* already closed */ }
      return undefined;
    }
    return { fd, stat };
  } catch {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    return undefined;
  }
}

/** STRICT, cross-CLI parser for the cliSessionId encoded in a rollout
 *  filename. Codex's session id is UUID-shaped (8-4-4-4-12 hex), which lets
 *  us anchor the regex on the UUID alone — the `<ts>` segment between
 *  "rollout-" and the sid contains its own dashes that would otherwise let a
 *  greedy match swallow parts of the sid.
 *
 *  Deliberately STRICT — it matches only the canonical
 *  `rollout-<ts>-<sid>.jsonl` name and returns undefined for the
 *  byte-identical `-<sid>_<uuid>.jsonl` shape. That suffix is ambiguous: for
 *  Codex it is a resumed GENERATION file, but for TRAE X it is a resumed
 *  SEGMENT. A shared/ambiguous caller that accepted the suffix could let a
 *  TRAE pid-probe adopt persist the wrong native session id (#1854).
 *
 *  This exported function currently has ZERO production callers by design:
 *  Codex's own generation-aware reads all go through the Codex-scoped
 *  {@link codexGenerationSessionIdFromRolloutPath} (a Codex pid's open fds /
 *  CODEX_HOME index+scan / an already-bound Codex bridge — the only places a
 *  `_<uuid>` suffix is known to mean a Codex generation). Do NOT treat this
 *  parser as dead code under the "remove test-only exports" rule: it is the
 *  load-bearing body of the cross-CLI invariant pinned by
 *  `test/structured-bridge-spec.test.ts > pins the per-CLI differences`
 *  (mutating the regex to accept the suffix makes that guard fail). Keep the
 *  strict parser and the Codex-scoped parser separate. */
export function codexSessionIdFromRolloutPath(path: string): string | undefined {
  return CODEX_ROLLOUT_SESSION_RE.exec(path)?.[1];
}

const CODEX_ROLLOUT_SESSION_RE = /rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** Codex-scoped parser that also accepts a resumed-generation suffix
 *  (`rollout-<ts>-<sid>_<generation>.jsonl`), always returning the original
 *  session id, never the generation id. Call ONLY on paths already scoped to
 *  a Codex process or CODEX_HOME — not on a shared/ambiguous path where the
 *  same suffix could be a TRAE segment. */
export function codexGenerationSessionIdFromRolloutPath(path: string): string | undefined {
  return CODEX_GENERATION_ROLLOUT_SESSION_RE.exec(basename(path))?.[1];
}

const CODEX_GENERATION_ROLLOUT_SESSION_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jsonl$/i;

/** True for a resumed-generation filename (`-<sid>_<generation>.jsonl`).
 *  Generation candidates need session_meta header verification because more
 *  than one can exist for one session; the plain `-<sid>.jsonl` name keeps
 *  its historical suffix contract for any sid shape. */
export function codexRolloutNameHasGeneration(name: string): boolean {
  return /_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i.test(name);
}

/** Stable identity of one persisted rollout record: a hash of the record's
 *  raw line (its UTF-8 text; rollout JSON is valid UTF-8). Independent of
 *  parse-time fallbacks (missing/invalid timestamps become Date.now() and
 *  must NOT enter event identity) and of the file/offset, so a line copied
 *  verbatim into a resumed generation file hashes identically whether it was
 *  seen by the forward reader or a backward scan, while two same-text
 *  records at different timestamps differ (the timestamp lives in the
 *  persisted line). */
export function codexRolloutLineId(line: string | Buffer): string {
  return createHash('sha256').update(line.toString('utf8')).digest('hex');
}

type CodexRolloutRef = { path: string; cliSessionId: string };

/** Find the rollout file an externally-running Codex process has open. A
 *  single open rollout is authoritative for that pid. Multiple open rollouts
 *  are ambiguous: current Codex versions can keep parent and sibling-agent
 *  transcripts open in the same process, so choosing the first fd can bind
 *  an adopted pane to the wrong conversation.
 *
 *  两种平台（Linux /proc 与 macOS lsof 兜底）都用同一套进程打开文件枚举
 *  与 `codexGenerationSessionIdFromRolloutPath` 提取 sid：这些 fd 已确定属于
 *  一个 Codex 进程，所以这里可以识别 Codex 的 generation 后缀；严格的
 *  {@link codexSessionIdFromRolloutPath} 只服务跨 CLI 歧义守卫，不在此链路。 */
export function findCodexRolloutByPid(pid: number): CodexRolloutRef | undefined {
  const targets = listProcessOpenFiles(pid);
  if (!targets) return undefined;
  return findSingleCodexRollout(targets);
}

/** Enumerate ALL rollouts a Codex pid currently has open, keyed by lowercased
 *  sessionId. Unlike `findCodexRolloutByPid`, this does NOT collapse the
 *  parent+sibling multi-rollout case to `undefined` — it returns every match so
 *  a caller can test membership (`historySid ∈ set`).
 *
 *  This is the ownership gate for post-submit rollout re-attach: `history.jsonl`
 *  is a single global file shared by every Codex pane under one CODEX_HOME, so a
 *  concurrent sibling pane submitting identical text can make writeInput return
 *  the WRONG session id. Only a sid this exact pid actually holds open is safe to
 *  re-attach to; a foreign sid (another pane's) is rejected, leaving the current
 *  binding untouched. Returns an empty Set when the pid holds no rollout, and
 *  undefined only when the fd enumeration itself is unavailable — callers must
 *  treat undefined as "cannot prove ownership" (fail closed: do not re-attach). */
export function findCodexRolloutSetByPid(pid: number): Set<string> | undefined {
  const targets = listProcessOpenFiles(pid);
  if (!targets) return undefined;
  const set = new Set<string>();
  for (const target of targets) {
    const hit = matchCodexRolloutPath(target);
    if (hit) set.add(hit.cliSessionId.toLowerCase());
  }
  return set;
}

/** Pure ownership decision: is `cliSessionId` one of the rollouts the observed
 *  pid holds open? `ownedRollouts` is the lowercased sid set from
 *  findCodexRolloutSetByPid (undefined when fd enumeration was unavailable).
 *  FAIL CLOSED — a missing set or a non-member id returns false so the caller
 *  never binds the bridge to a session it can't prove the pid owns. Extracted so
 *  the exact predicate the worker's attach entry points use is unit-testable
 *  without a live pid. TRAE's rollouts share this predicate verbatim
 *  (`traexHistorySidIsOwned` is the same function). */
export function codexHistorySidIsOwned(
  cliSessionId: string,
  ownedRollouts: Set<string> | undefined,
): boolean {
  if (!ownedRollouts) return false;
  return ownedRollouts.has(cliSessionId.toLowerCase());
}

/** Select the sole top-level conversation id from the rollout files a live
 *  Codex process holds open.
 *
 *  Codex keeps internal/subagent rollouts (`thread_source !== 'user'`,
 *  `source.subagent`, `source.internal`) open alongside the user's top-level
 *  rollout in the same process. Unlike `findCodexRolloutByPid`, which inspects
 *  filenames alone and treats any multi-rollout fd table as ambiguous, this
 *  helper verifies the first JSON record of every open rollout fd:
 *   - Any unreadable, empty, partial-line, or invalid-JSON rollout fails closed
 *     (`undefined`), because a newly opened file whose header is still being
 *     flushed could be a `/new` top-level conversation.
 *   - Verified `session_meta` rows flagged by `isInternalCodexSessionMeta` are
 *     excluded as runtime helpers rather than top-level conversations.
 *   - Every remaining rollout must agree on a single case-insensitive
 *     `cliSessionId` (with `session_meta.payload.id`, when present, matching
 *     the filename id); zero or multiple top-level ids return `undefined`. */
export function selectCodexLiveSessionIdFromPaths(targets: Iterable<string>): string | undefined {
  const byPath = new Map<string, CodexRolloutRef>();
  for (const target of targets) {
    const hit = matchCodexRolloutPath(target);
    if (hit && !byPath.has(hit.path)) byPath.set(hit.path, hit);
  }
  if (byPath.size === 0) return undefined;
  let topLevelId: string | undefined;
  for (const hit of byPath.values()) {
    const header = rolloutHeaderCheck(hit.path);
    if (!header.verified) return undefined;
    if (header.internal) continue;
    if (header.sid && header.sid.toLowerCase() !== hit.cliSessionId.toLowerCase()) {
      return undefined;
    }
    if (!topLevelId) {
      topLevelId = hit.cliSessionId;
    } else if (topLevelId.toLowerCase() !== hit.cliSessionId.toLowerCase()) {
      return undefined;
    }
  }
  return topLevelId;
}

/** Resolve the sole live top-level conversation id owned by `pid` from its
 *  open rollout file descriptors, ignoring internal/subagent helper rollouts
 *  while failing closed on unverified or multi-conversation fd tables. */
export function readCodexLiveSessionId(pid: number): string | undefined {
  const targets = listProcessOpenFiles(pid);
  if (!targets) return undefined;
  return selectCodexLiveSessionIdFromPaths(targets);
}

function findSingleCodexRollout(targets: Iterable<string>): CodexRolloutRef | undefined {
  let found: CodexRolloutRef | undefined;
  for (const target of targets) {
    const hit = matchCodexRolloutPath(target);
    if (!hit) continue;
    if (found && found.path !== hit.path) return undefined;
    found = hit;
  }
  return found;
}

function matchCodexRolloutPath(target: string): CodexRolloutRef | undefined {
  if (!target.endsWith('.jsonl')) return undefined;
  // The rollout lives under `<CODEX_HOME>/sessions/<YYYY>/<MM>/<DD>/`. CODEX_HOME
  // defaults to ~/.codex but can be a custom / per-bot-isolated root, and an
  // ADOPTED external Codex may have started under a CODEX_HOME the worker never
  // inherited — so anchoring on the literal `/.codex/sessions/` (or on the
  // worker's own codexSessionsRoot()) would make that rollout invisible. Once fd
  // ownership is a hard gate for bridge attach, an invisible rollout means the
  // legitimate session can never pass the gate. The path already came from the
  // target PID's open fds (that IS the ownership proof), so anchor only on the
  // env-independent structural shape: a `sessions/` path segment plus the
  // distinctive `rollout-<ts>-<uuid>.jsonl` filename (validated below).
  if (!/(^|\/)sessions\//.test(target)) return undefined;
  // These fds belong to a Codex process, so a `_<uuid>` suffix here is a real
  // Codex resumed generation — use the Codex-scoped parser. The strict
  // codexSessionIdFromRolloutPath (which rejects that suffix because the same
  // shape is a TRAE segment, #1854) is intentionally not used on this
  // Codex-owned path; it exists only to pin the cross-CLI guard in tests.
  const sid = codexGenerationSessionIdFromRolloutPath(target);
  if (!sid) return undefined;
  return { path: target, cliSessionId: sid };
}

/** A non-blocking question the model asked through `request_user_input_async`.
 *  The Codex app-server delivers the same item over JSON-RPC; a TUI session
 *  has no such channel, so its rollout record is the only place the question
 *  exists. Bounded and strict: a malformed record is ignored, never guessed. */
export interface CodexAsyncQuestionRecord {
  itemId: string;
  threadId?: string;
  nativeTurnId?: string;
  questions: Array<{ title: string; options: string[] }>;
}

const CODEX_ASYNC_QUESTION_MAX = 8;
const CODEX_ASYNC_QUESTION_OPTIONS_MAX = 20;
const CODEX_ASYNC_QUESTION_TITLE_MAX = 4000;
const CODEX_ASYNC_QUESTION_OPTION_MAX = 500;

function codexAsyncQuestionRecord(payload: any): CodexAsyncQuestionRecord | undefined {
  const item = payload?.item;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  if (typeof item.type !== 'string' || item.type.toLowerCase() !== 'agentmessage') return undefined;
  if (item.delivery !== 'async' || !Array.isArray(item.questions) || item.questions.length === 0) return undefined;
  const itemId = typeof item.id === 'string' ? item.id : '';
  if (!itemId || itemId.length > 128) return undefined;
  const questions: CodexAsyncQuestionRecord['questions'] = [];
  for (const raw of item.questions.slice(0, CODEX_ASYNC_QUESTION_MAX)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    // The RPC parser refuses secret questions; a rollout card must not leak
    // one into the chat either. Reject the whole batch, never downgrade it.
    if (raw.isSecret === true) return undefined;
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!title || title.length > CODEX_ASYNC_QUESTION_TITLE_MAX) return undefined;
    const rawOptions = raw.options;
    if (rawOptions !== undefined && rawOptions !== null && !Array.isArray(rawOptions)) return undefined;
    const options: string[] = [];
    if (Array.isArray(rawOptions)) {
      if (rawOptions.length > CODEX_ASYNC_QUESTION_OPTIONS_MAX) return undefined;
      for (const option of rawOptions) {
        if (typeof option !== 'string' || !option.trim()) return undefined;
        options.push(option.slice(0, CODEX_ASYNC_QUESTION_OPTION_MAX));
      }
    }
    questions.push({ title, options });
  }
  return {
    itemId,
    ...(typeof payload.thread_id === 'string' && payload.thread_id ? { threadId: payload.thread_id } : {}),
    ...(typeof payload.turn_id === 'string' && payload.turn_id ? { nativeTurnId: payload.turn_id } : {}),
    questions,
  };
}

export function isCursorInputMarker(value: string | undefined): value is string {
  return value !== undefined
    && /^<botmux_routing>botmux_input_id: [0-9a-f]{32}<\/botmux_routing>$/.test(value);
}

/** Cursor's raw PTY can leave a backslash on the preceding line. Keep the
 * correlation block on its own single line so the marker is unchanged.
 *
 * Real Cursor transcript user records are wrapped by Cursor itself in a
 * `<timestamp>…</timestamp>` prefix and a `<user_query>…</user_query>`
 * envelope whose closing tag is the record's last line (observed on
 * cursor-agent 2026.08–2026.09 transcripts: every user row has this shape),
 * so the marker is not the final line of `event.text`. Scan from the last
 * line and take the last marker-shaped line: the write's own marker is
 * appended after the prompt and therefore outranks any marker-shaped text
 * the prompt itself may contain. The raw submitted message passed to
 * `CodexBridgeQueue.mark` has no envelope and still resolves to its marker. */
export function readCursorInputMarker(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = lines[i]!.trim();
    if (isCursorInputMarker(candidate)) return candidate;
  }
  return undefined;
}

export interface CodexBridgeEvent {
  verifiedCursorHcInput?: true;
  /** Synthetic uuid for dedup: `<absPath>:<byteOffset>` of the line start.
   *  Stable across re-drains because rollout files are append-only. The
   *  cross-generation bridge rewrites this to a content id (see
   *  codex-rollout-replay) using {@link rawId}. */
  uuid: string;
  /** Hash of the originating raw rollout line. Identical for a record
   *  copied verbatim into a resumed generation file, independent of byte
   *  offset and of parse-time timestamp fallbacks. Absent only for events
   *  synthesized without a single backing record. */
  rawId?: string;
  /** Byte offset of the originating record in this rollout generation. Kept
   *  separately from {@link uuid} so content-addressed stable ids do not erase
   *  the physical ordering evidence needed for deferred tool records. */
  rolloutOffset?: number;
  /** Rollout file that owns {@link rolloutOffset}. Byte offsets from different
   *  generations have different origins and must never be ordered directly. */
  rolloutPath?: string;
  /** Committed commit-group start that makes this user admission a safe live
   * attach floor. NCA v2 sets it only while projecting a committed group, so a
   * rebuilt log can be attached here without replaying pre-admission history. */
  transcriptFloorOffset?: number;
  /** Physical tool-progress position for drivers without native timestamps.
   * Compared only with the same file's submit cursor; never final evidence. */
  progressCursor?: { jsonlPath: string; offset: number };
  /** Wall-clock ms parsed from the event's `timestamp` field. Falls back
   *  to Date.now() if missing/unparseable so the gate's window math still
   *  has something to compare against. */
  timestampMs: number;
  /** Discriminator for the queue layer:
   *   - 'user' starts a pending Lark turn (fingerprint-matched)
   *   - 'turn_started' is Codex's authoritative task_started edge; it starts
   *     the pending head before the delayed response_item/user is persisted
   *   - 'assistant_final' closes the currently-collecting turn with output
   *   - 'turn_aborted' closes it without producing fallback output
   *   - 'turn_bind' adds a provider turn id to an already-started turn
   *     without starting, closing, or otherwise advancing the queue
   *   - 'cot' is a cosmetic mid-turn record (reasoning / tool call / tool
   *     output) attributed to the collecting turn for the CoT message; it
   *     never starts or closes a turn
   *   - 'input_queued' (Pi) says the CLI accepted the next input while busy
   *     and holds it until its current work ends; the head keeps its place
   *     instead of expiring, but is NOT started (the running work is not it)
   *   - 'cli_settled' (Pi) says the CLI finished all queued work; a head
   *     still held by it was not taken up and resumes its normal lease
   *   - 'scheduled_task_created' binds a CLI-native recurring/scheduled daemon
   *     task id to the creating turn's Lark topic anchor
   *   - 'scheduled_turn_start' opens an autonomous turn triggered by a
   *     CLI-native scheduled daemon wakeup (no explicit user input)
   *   - 'scheduled_task_retired' removes a killed or terminally exited
   *     scheduled task's topic anchor */
  kind: 'user' | 'turn_started' | 'assistant_final' | 'turn_aborted' | 'turn_bind' | 'cot' | 'input_queued' | 'cli_settled' | 'async_question' | 'scheduled_task_created' | 'scheduled_turn_start' | 'scheduled_task_retired';
  /** CLI-native scheduled task id for scheduled_task_created / scheduled_turn_start /
   *  scheduled_task_retired events (e.g. Antigravity's `<cid>/task-N`). */
  scheduledTaskId?: string;
  /** Unique per-fire identifier for a scheduled_turn_start event so repeated
   *  iterations mint distinct synthetic `scheduled-<fireId>` turn ids. */
  scheduledFireId?: string;
  /** Logical transcript step_index of the originating record, used to restore
   *  correct event ownership when Antigravity writes records out of physical
   *  order (e.g. a schedule planner lands before its USER_INPUT). */
  logicalStep?: number;
  /** Concatenated text from the message's content blocks (input_text for
   *  user, output_text for assistant). Empty for 'cot' events. */
  text: string;
  /** Model recorded on this final answer by its native transcript. */
  replyModel?: string;
  replyReasoningEffort?: string;
  /** Exact alternative input spellings proved by the CLI's user record
   * (e.g. TRAE's native skill expansion). An empty list requires the recorded
   * input itself to match exactly. Never derived from assistant text. */
  inputTextAliases?: string[];
  /** Comparison-only input after soft-newline residue is stripped. The driver
   * shares this object with the matching final so an ambiguous turn can be
   * ignored as a unit, including during buffered replay. */
  softNewlineInput?: { candidate: string };
  /** Managed Cursor correlation. A terminal carries the same user record's
   * marker and byte position. It identifies the reply route, not exact input. */
  cursorInputMarker?: { value: string; userUuid: string; jsonlPath: string; userOffset: number };
  /** For kind 'cot': the thinking / tool-call entries parsed from this line. */
  cotEntries?: CodexCotEntry[];
  /** TraeX can complete several tools on one line. Keep status out of raw output. */
  cotExitCode?: number | Readonly<Record<string, number>>;
  /** For kind 'async_question': a non-blocking question the model asked. The
   *  TUI has no JSON-RPC channel for it; it never starts or closes a turn. */
  asyncQuestion?: CodexAsyncQuestionRecord;
  /** For kind 'cot' (Codex): the text of an assistant message written inside
   *  the turn — commentary, or the final answer just before `task_complete`.
   *  Never a turn boundary and never part of the thinking timeline; it lets
   *  the worker see what the model said right after a same-turn steer. */
  assistantMessage?: string;
  /** Explicit public commentary only. Never a candidate for reply delivery. */
  publicCommentary?: string;
  /** Antigravity 在新输入边界交付上一轮后台等待期间已生成的正文。 */
  antigravityBackgroundProgress?: true;
  /** Clean supersession linkage: the successor user record points at the abort
   * record, which points back with antigravityFoldedTo. The queue uses the pair
   * to persist fold lineage without guessing from neighbouring array slots. */
  antigravityFoldedFrom?: string;
  /** On a superseded-host abort, the exact successor user UUID. */
  antigravityFoldedTo?: string;
  /** Antigravity planner text accompanying tool calls; progress, never a terminal. */
  antigravityProgress?: true;
  /** For kind 'cot' (Codex): the model called a tool here, but the call's
   *  thinking-timeline entry is deferred (a wrapped shell call surfaces when
   *  its command completes, or at the turn's end). Marks the moment only. */
  toolCallBoundary?: true;
  /** For kind 'cot' (Codex): a command's completion record. Its 'tool_call'
   *  entry feeds the thinking timeline, but the record is written when the
   *  command finished — possibly after later model output, or for an earlier
   *  turn — so it is not where the model called a tool. */
  toolCompletion?: true;
  /** Optional durable-delivery terminal outcome carried by bridges with an
   *  explicit completion record (for example Grok `turn_completed`). Codex
   *  final-answer records omit it and retain the historical completed
   *  default. */
  terminalStatus?: 'completed' | 'failed' | 'ambiguous';
  terminalErrorCode?: string;
  /** Explicit provider retryability for a failed terminal (e.g. Antigravity
   *  native executor error). Undefined preserves the historical single-source
   *  semantics for CLIs without a retryability classifier. */
  terminalRetryable?: boolean;
  /** Safe, bounded user-facing detail extracted from a structured failure.
   *  Raw provider payloads stay in the rollout/Web terminal. */
  terminalErrorSummary?: string;
  /** Codex `codex_rate_limited` terminals only: whether the provider reported
   *  account quota exhaustion (`usage`) or a transient rate limit (`rate`).
   *  Taken from the raw structured error before summary redaction, so an
   *  empty or redacted summary cannot flip a quota failure back to `rate`. */
  terminalLimitKind?: 'usage' | 'rate';
  sourceSessionId?: string;
  /** Opaque native turn identifier carried as additive metadata (never used
   *  for CodexBridgeQueue routing/steer decisions). */
  nativeTurnId?: string;
  /** Native provider turn id when the transcript format exposes one. Bridges
   *  can use it to bind cosmetic/terminal events to the exact started turn
   *  instead of relying solely on whichever turn is currently collecting. */
  sourceTurnId?: string;
  /** Identity of a genuine native user message. TRAE can accept several
   * messages into one running turn; different message ids are real steering
   * inputs, while mirrors of the same message must remain idempotent. */
  sourceMessageId?: string;
  /** The transcript parser has positive evidence that this user record starts
   * a distinct native turn while an older id-less turn remains open. */
  preserveCollecting?: boolean;
  /** Keep the pending turn's original markTimeMs instead of moving it to the
   *  transcript user timestamp. Used by bridges whose committed user
   *  timestamp can lag behind in-turn delivery markers. */
  preserveMarkTimeMs?: boolean;
}

/** One node of the native CoT message. Mirrors `CotEntry` in types.ts /
 *  `TranscriptCotEntry` in claude-transcript.ts — redeclared structurally to
 *  keep this module dependency-free. */
export type CodexCotEntry =
  | { kind: 'thinking'; text: string }
  | { kind: 'text'; text: string }
  | {
    kind: 'tool_call'; id: string; name: string; args: string;
    /** 截断前从原始 arguments / input / action 提取的单行主题（≤1000）；
     *  无可用字段时不带此键。 */
    subject?: string;
    /** Doubao 2.41.1 起 `--export` 会把每个 tool_call 的 arguments.description
     *  原样写成回复开头的独立状态段；解析自未截断的原始 arguments（≤2000），
     *  供导出回收精确剥离。其它 CLI 不带此键。 */
    toolDescription?: string;
    /** Doubao 对无 description 的已知工具，由完整 arguments 或 tool_result
     *  确定性构造的单行导出状态锚点。只在 Doubao 解析器内生成。 */
    toolExportAnchor?: string;
  }
  | {
    kind: 'tool_result'; id: string; result: string;
    /** manage_environment 的设备名在截断前从完整结果 JSON 提取，交由
     *  DoubaoToolState 按 tool_call_id 关联到待完成的调用。 */
    toolExportAnchor?: string;
  };

/** Per-entry truncation caps for the CoT tool timeline (same rationale and
 *  values as claude-transcript's): args/outputs can be hundreds of KB, the
 *  bubble only needs a recognisable preview. */
const COT_TOOL_ARGS_MAX_CHARS = 600;
const COT_TOOL_RESULT_MAX_CHARS = 800;

function truncateForCot(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 组装 tool_call 节点：args 截断、subject 传输层截断，主题为空时不带键。 */
function toolCallEntry(
  id: string,
  name: string,
  args: string,
  rawSubject: string,
): Extract<CodexCotEntry, { kind: 'tool_call' }> {
  // write_stdin arguments can include keystrokes, even in detailed mode.
  if (name === 'write_stdin') return { kind: 'tool_call', id, name, args: '' };
  const subject = boundSubjectForTransport(rawSubject);
  return {
    kind: 'tool_call', id, name,
    args: truncateForCot(args, COT_TOOL_ARGS_MAX_CHARS),
    ...(subject ? { subject } : {}),
  };
}

/** Codex shell outputs are usually a JSON string `{"output":"…","metadata":…}`;
 *  unwrap to the inner output when that shape parses, otherwise show the raw
 *  string (custom tools / newer formats). */
function codexToolOutput(output: unknown): { text: string; cotExitCode?: number } {
  if (typeof output !== 'string') {
    try { return { text: JSON.stringify(output) ?? '' }; } catch { return { text: '' }; }
  }
  if (output.startsWith('{')) {
    try {
      const parsed = JSON.parse(output);
      if (parsed && typeof parsed === 'object' && typeof parsed.output === 'string') {
        const code = parsed.metadata?.exit_code;
        return { text: parsed.output, ...(Number.isSafeInteger(code) ? { cotExitCode: code } : {}) };
      }
    } catch { /* not the wrapped shape — fall through to raw */ }
  }
  return { text: output };
}

/**
 * Extract CoT (thinking process) entries from one Codex rollout
 * `response_item` payload. Returns [] for payload types that don't belong in
 * the thinking timeline (user/assistant messages, ghost snapshots, …).
 *
 *   - `reasoning` → thinking text. Codex records the display summary in
 *     `summary[]` (`summary_text` blocks — what the TUI shows) and, for some
 *     providers, raw CoT in `content[]` (`reasoning_text`); prefer the
 *     summary, fall back to raw.
 *   - `function_call` / `custom_tool_call` / `local_shell_call` /
 *     `web_search_call` → tool_call (name + truncated args).
 *   - `function_call_output` / `custom_tool_call_output` → tool_result
 *     (unwrapped + truncated output).
 */
export function codexCotEntriesFromResponseItem(p: any): CodexCotEntry[] {
  return codexCotRecord(p).cotEntries;
}

function commandPreview(text: string, code?: number): string {
  const limit = COT_TOOL_RESULT_MAX_CHARS;
  if (!code || text.length <= limit) return truncateForCot(text, limit);
  // A long failure usually reports its cause after the progress log.
  const tail = text.slice(-limit / 2).replace(/^[\uDC00-\uDFFF]/, '');
  return truncateUtf16WellFormed(text, limit / 2 - 3) + '\n…\n' + tail;
}

function codexCotRecord(p: any, shell = false): { cotEntries: CodexCotEntry[]; cotExitCode?: number } {
  if ((p?.type === 'function_call_output' || p?.type === 'custom_tool_call_output') && typeof p.call_id === 'string' && p.call_id) {
    const { text, cotExitCode } = codexToolOutput(p.output);
    const code = shell ? cotExitCode : undefined;
    // A silent command can still fail. Only discard empty results with no evidence.
    const cotEntries: CodexCotEntry[] = text || code !== undefined
      ? [{ kind: 'tool_result', id: p.call_id, result: commandPreview(text, code) }] : [];
    return { cotEntries, ...(code !== undefined ? { cotExitCode: code } : {}) };
  }
  return { cotEntries: codexThinkingOrCallEntries(p) };
}

function codexThinkingOrCallEntries(p: any): CodexCotEntry[] {
  if (!p || typeof p !== 'object') return [];
  if (p.type === 'reasoning') {
    const texts: string[] = [];
    for (const b of Array.isArray(p.summary) ? p.summary : []) {
      if (b?.type === 'summary_text' && typeof b.text === 'string' && b.text.length > 0) texts.push(b.text);
    }
    if (texts.length === 0) {
      for (const b of Array.isArray(p.content) ? p.content : []) {
        if ((b?.type === 'reasoning_text' || b?.type === 'text') && typeof b.text === 'string' && b.text.length > 0) texts.push(b.text);
      }
    }
    return texts.length > 0 ? [{ kind: 'thinking', text: texts.join('\n\n') }] : [];
  }
  // 四种 tool_call 形态的主题都在截断**之前**从原始字符串 / 对象上取：
  // function_call 的 arguments 是 JSON 字符串，custom_tool_call 的 input 是裸
  // 字符串（apply_patch / 脚本），local_shell_call / web_search_call 的 action
  // 是对象——截断后的 JSON 解析不出主题。
  if (p.type === 'function_call' && typeof p.name === 'string') {
    const id = typeof p.call_id === 'string' && p.call_id ? p.call_id : (typeof p.id === 'string' ? p.id : '');
    if (!id) return [];
    const args = typeof p.arguments === 'string' ? p.arguments : '';
    return [toolCallEntry(id, p.name, args, subjectFromArgsString(args))];
  }
  if (p.type === 'custom_tool_call' && typeof p.name === 'string' && typeof p.call_id === 'string' && p.call_id) {
    const args = typeof p.input === 'string' ? p.input : '';
    return [toolCallEntry(p.call_id, p.name, args, subjectFromArgsString(args))];
  }
  if (p.type === 'local_shell_call') {
    const id = typeof p.call_id === 'string' && p.call_id ? p.call_id : (typeof p.id === 'string' ? p.id : '');
    if (!id) return [];
    let args = '';
    try { args = p.action === undefined ? '' : JSON.stringify(p.action); } catch { /* unserialisable — show none */ }
    return [toolCallEntry(id, 'shell', args, subjectFromInputObject(p.action))];
  }
  if (p.type === 'web_search_call') {
    const id = typeof p.call_id === 'string' && p.call_id ? p.call_id : (typeof p.id === 'string' ? p.id : '');
    if (!id) return [];
    let args = '';
    try { args = p.action === undefined ? '' : JSON.stringify(p.action); } catch { /* unserialisable — show none */ }
    return [toolCallEntry(id, 'web_search', args, subjectFromInputObject(p.action))];
  }
  return [];
}

export const CODEX_RATE_LIMIT_ERROR_CODE = 'codex_rate_limited';
export const CODEX_AUTH_ERROR_CODE = 'codex_auth_failed';
export const CODEX_INVALID_REQUEST_ERROR_CODE = 'codex_invalid_request';
export const CODEX_MODEL_UNAVAILABLE_ERROR_CODE = 'codex_model_unavailable';
export const CODEX_CONNECTION_ERROR_CODE = 'codex_connection_failed';
/** Model gateway / upstream service failure (5xx, gRPC stream cancel, …):
 *  the request reached the model service but the SERVER side failed. Distinct
 *  from `codex_connection_failed` (client could not reach the service at all)
 *  so the user-facing card can say "server-side transient, just retry later"
 *  instead of pointing at the local network. */
export const CODEX_UPSTREAM_ERROR_CODE = 'codex_upstream_error';
/** Explicit model capacity refusal; generic 5xx/stream errors stay upstream. */
export const CODEX_CAPACITY_ERROR_CODE = 'codex_capacity_exceeded';
/** Request BODY exceeded the model gateway's byte limit (HTTP 413). Distinct
 *  from `codex_connection_failed`: the host was reachable and answered, so
 *  telling the user to check the network sends them chasing the wrong thing.
 *  The cause is almost always conversation bloat — many base64 images in tool
 *  output plus a long transcript — because the limit is on BYTES, not tokens. */
export const CODEX_PAYLOAD_TOO_LARGE_ERROR_CODE = 'codex_payload_too_large';
export const CODEX_OUTPUT_LIMIT_ERROR_CODE = 'codex_output_limit_exceeded';
export const CODEX_TASK_FAILED_ERROR_CODE = 'codex_task_failed';
export const CODEX_OUTPUT_LIMIT_ERROR_MESSAGE = 'model output limit exceeded: max_output_tokens';

const CODEX_FAILURE_SUMMARY_MAX_CHARS = 320;
/** Pre-scan bound applied BEFORE the redaction regexes run. Well above the
 *  displayed max so it never truncates a shown reason, but small enough to keep
 *  the (super-linear-on-adversarial-input) patterns cheap. */
const CODEX_FAILURE_SUMMARY_PRESCAN_MAX_CHARS = 2_000;

/** Credential key names redacted from user-facing failure summaries. */
const CODEX_SECRET_KEY_ALTERNATION =
  'api[_-]?key|access[_-]?token|token|auth(?:orization)?|secret|password|signature|credential|cookie';
// Escape-safe quoted-value bodies. The two branches are mutually exclusive —
// `\\.` consumes an escaped pair, `[^\\<q>]` consumes any other non-quote char —
// so they never overlap and a missing close quote can NOT trigger exponential
// backtracking. Spanning `\\.` also means an embedded `\"` (or `\'`) does not
// prematurely end the value, so the WHOLE secret is covered, not just its head.
const CODEX_DQ_VALUE_BODY = '"(?:\\\\.|[^\\\\"])*"';
const CODEX_SQ_VALUE_BODY = "'(?:\\\\.|[^\\\\'])*'";
/** Quoted-JSON credential, double-quoted value: `"api_key":"..."`. */
const CODEX_QUOTED_SECRET_DQ = new RegExp(
  `(("(?:${CODEX_SECRET_KEY_ALTERNATION})")\\s*:\\s*)${CODEX_DQ_VALUE_BODY}`, 'gi');
/** Same, single-quoted value: `'secret':'...'`. */
const CODEX_QUOTED_SECRET_SQ = new RegExp(
  `(('(?:${CODEX_SECRET_KEY_ALTERNATION})')\\s*:\\s*)${CODEX_SQ_VALUE_BODY}`, 'gi');
/** Bare `key = value` — value is a quoted string (escape-safe, same as above so
 *  an embedded `\"` does not leak the tail) or a bare word. `\b` keeps
 *  `notpassword=` from matching `password`. */
const CODEX_BARE_SECRET = new RegExp(
  `(\\b(?:${CODEX_SECRET_KEY_ALTERNATION})\\s*[:=]\\s*)(?:${CODEX_DQ_VALUE_BODY}|${CODEX_SQ_VALUE_BODY}|[^\\s,;}]+)`, 'gi');
/** An UNCLOSED quoted credential value running to end-of-input — created when a
 *  real secret is cut mid-value by the pre-scan bound (or arrives truncated).
 *  Its prefix would otherwise slip past the closed-value redactors into the
 *  shown summary, so we fail closed instead. The trailing `\\?` absorbs a lone
 *  dangling backslash left when the pre-scan cut lands mid-escape — without it
 *  the exclusive value body rejects that final char and the whole probe misses,
 *  re-opening the leak. Same exclusive branches, so the probes stay linear. */
const CODEX_UNCLOSED_SECRET_DQ = new RegExp(
  `"(?:${CODEX_SECRET_KEY_ALTERNATION})"\\s*:\\s*"(?:\\\\.|[^\\\\"])*\\\\?$`, 'i');
const CODEX_UNCLOSED_SECRET_SQ = new RegExp(
  `'(?:${CODEX_SECRET_KEY_ALTERNATION})'\\s*:\\s*'(?:\\\\.|[^\\\\'])*\\\\?$`, 'i');
const CODEX_UNCLOSED_SECRET_BARE = new RegExp(
  `\\b(?:${CODEX_SECRET_KEY_ALTERNATION})\\s*[:=]\\s*(?:"(?:\\\\.|[^\\\\"])*|'(?:\\\\.|[^\\\\'])*)\\\\?$`, 'i');

function parseEmbeddedJson(value: unknown): unknown {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length < 2 || trimmed.length > 20_000) return undefined;
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try { return JSON.parse(trimmed); } catch { return undefined; }
}

/** Visit only provider error wrappers, never arbitrary request payload or metadata. */
function codexFailureEnvelopes(error: unknown): unknown[] {
  const envelopes = [error];
  let current = error;
  for (let depth = 0; depth < 6; depth++) {
    const parsed = parseEmbeddedJson(current);
    if (parsed !== undefined) {
      current = parsed;
    } else {
      if (!current || typeof current !== 'object') break;
      const value = current as Record<string, unknown>;
      const next = value.error !== undefined ? value.error : parseEmbeddedJson(value.message);
      if (next === undefined) break;
      current = next;
    }
    envelopes.push(current);
  }
  return envelopes;
}

function codexFailureLeaf(error: unknown): unknown {
  return codexFailureEnvelopes(error).at(-1);
}

/** Opt-in capacity discriminator for Codex recovery, separate from the shared
 * Codex-family taxonomy so TraeX and other readers retain their policy. */
export function isCodexCapacityError(error: unknown): boolean {
  if ([CODEX_RATE_LIMIT_ERROR_CODE, CODEX_AUTH_ERROR_CODE, CODEX_INVALID_REQUEST_ERROR_CODE]
    .includes(codexTaskFailureCode(error))) return false;
  const leaf = codexFailureLeaf(error);
  if (leaf && typeof leaf === 'object') {
    const record = leaf as Record<string, unknown>;
    const code = record.codex_error_info ?? record.codexErrorInfo ?? record.code;
    if (typeof code === 'string' && /^server_?overloaded$/i.test(code)) return true;
    return record.message === 'Selected model is at capacity. Please try a different model.';
  }
  return leaf === 'Selected model is at capacity. Please try a different model.';
}

/** Bounded, redacted user-facing summary of a structured task_complete error.
 *  Exported for the TRAE drainer, which mirrors the Codex error→failed
 *  terminal mapping on the same payload shape. */
export function safeFailureSummary(error: unknown): string | undefined {
  const leaf = codexFailureLeaf(error);
  let message = '';
  let code = '';
  let type = '';
  if (typeof leaf === 'string') {
    message = leaf;
  } else if (leaf && typeof leaf === 'object') {
    const value = leaf as Record<string, unknown>;
    message = typeof value.message === 'string' ? value.message : '';
    code = typeof value.code === 'string' || typeof value.code === 'number'
      ? String(value.code)
      : '';
    type = typeof value.type === 'string' ? value.type : '';
  }
  let summary = [code, type].filter(Boolean).join(' ');
  if (message) summary = summary ? `${summary}: ${message}` : message;
  if (!summary) return undefined;

  // Fail closed on unpeeled deep nesting. codexFailureLeaf bounds unwrapping to
  // 6 levels; a provider that wraps `message: JSON.stringify(...)` more deeply
  // leaves `message` as a still-nested JSON literal. Its escaped quotes (`\"`)
  // defeat the quote-paired redaction below and would leak the embedded secret
  // verbatim. When the reason we are about to show is itself a bare JSON
  // object/array literal, treat it as unsafe and surface no summary — the raw
  // error still lives in the rollout / web terminal / daemon logs.
  const messageTrimmed = message.trim();
  if (messageTrimmed.length >= 2
    && (messageTrimmed.startsWith('{') || messageTrimmed.startsWith('['))) {
    return undefined;
  }

  // Bound the input before running the redaction regexes. Only the first
  // CODEX_FAILURE_SUMMARY_MAX_CHARS survive to the user anyway, so trimming a
  // long tail loses no displayed content — but it caps the worst-case work of
  // the patterns below. The JWT-shaped pattern in particular backtracks
  // super-linearly on long `-`-rich runs (its char class includes `-` and `\b`
  // restarts after each one); an unbounded provider blob could otherwise spend
  // seconds in a single replace. Cutting to a few KB keeps that flat.
  if (summary.length > CODEX_FAILURE_SUMMARY_PRESCAN_MAX_CHARS) {
    summary = summary.slice(0, CODEX_FAILURE_SUMMARY_PRESCAN_MAX_CHARS);
  }

  // Fail closed on an UNCLOSED quoted/bare credential value. The pre-scan cut
  // above can slice a long real secret mid-value, leaving `password":"SEKR…`
  // with no closing quote — which the closed-value redactors below would NOT
  // match, leaking the prefix into the shown summary. Run this AFTER the cut so
  // it sees the same string the redactors will. (A genuinely truncated provider
  // error hits the same guard, which is the safe outcome.)
  if (CODEX_UNCLOSED_SECRET_DQ.test(summary)
    || CODEX_UNCLOSED_SECRET_SQ.test(summary)
    || CODEX_UNCLOSED_SECRET_BARE.test(summary)) {
    return undefined;
  }

  // Provider errors are untrusted. Keep the useful reason while removing
  // common credentials, signed URLs, mention/HTML syntax and control chars.
  summary = summary
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\b([A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    // Quoted-JSON credential (`"api_key":"..."` / `'secret':'...'`). Both key
    // and value are quoted here — a quoted key with a bare-word value does NOT
    // match, so no trailing word is swallowed — and the value branches are
    // mutually exclusive so a pathological value cannot backtrack. See the
    // CODEX_QUOTED_SECRET_* definitions.
    .replace(CODEX_QUOTED_SECRET_DQ, '$1[REDACTED]')
    .replace(CODEX_QUOTED_SECRET_SQ, '$1[REDACTED]')
    // Bare `key = value`.
    .replace(CODEX_BARE_SECRET, '$1[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .replace(/`/g, "'")
    .replace(/@/g, '＠');
  if (!summary) return undefined;
  return summary.length > CODEX_FAILURE_SUMMARY_MAX_CHARS
    ? `${summary.slice(0, CODEX_FAILURE_SUMMARY_MAX_CHARS - 1)}…`
    : summary;
}

/** Classify a structured task_complete error into a stable failure code.
 *  Shared with the TRAE drainer (traex-transcript.ts), whose task_complete
 *  error payloads use the same Codex-family shape — keep one classifier so
 *  both bridges map e.g. connection failures to the same code. */
const CODEX_HTTP_FAILURES: Readonly<Record<string, string>> = {
  '400': CODEX_INVALID_REQUEST_ERROR_CODE,
  '401': CODEX_AUTH_ERROR_CODE,
  '403': CODEX_AUTH_ERROR_CODE,
  '413': CODEX_PAYLOAD_TOO_LARGE_ERROR_CODE,
  '429': CODEX_RATE_LIMIT_ERROR_CODE,
  '500': CODEX_UPSTREAM_ERROR_CODE,
  '502': CODEX_UPSTREAM_ERROR_CODE,
  '503': CODEX_UPSTREAM_ERROR_CODE,
  '504': CODEX_UPSTREAM_ERROR_CODE,
};

type CodexHttpStatusFields = {
  status?: unknown;
  status_code?: unknown;
  statusCode?: unknown;
};

function codexMappedHttpFailure(raw: unknown): string | undefined {
  if ((typeof raw !== 'number' && typeof raw !== 'string') || !/^\d{3}$/.test(String(raw))) return undefined;
  return CODEX_HTTP_FAILURES[String(raw)];
}

type CodexHttpEnvelope = CodexHttpStatusFields & {
  codex_error_info?: { http_connection_failed?: { http_status_code?: unknown } };
  codexErrorInfo?: { httpConnectionFailed?: { httpStatusCode?: unknown } };
  response?: unknown;
};

function codexStructuredHttpFailure(record: CodexHttpEnvelope): string | undefined {
  const raw = record.codex_error_info?.http_connection_failed?.http_status_code
    ?? record.codexErrorInfo?.httpConnectionFailed?.httpStatusCode
    ?? record.status_code ?? record.statusCode ?? record.status;
  const failure = codexMappedHttpFailure(raw);
  if (failure) return failure;

  // SDK errors commonly keep the HTTP status on a response wrapper. Read only
  // its explicit status fields; never descend into request or metadata.
  const response = record.response;
  if (!response || typeof response !== 'object') return undefined;
  const fields = response as CodexHttpStatusFields;
  return codexMappedHttpFailure(fields.status_code ?? fields.statusCode ?? fields.status);
}

function codexHttpFailure(error: unknown): string | undefined {
  const envelopes = codexFailureEnvelopes(error);
  for (const item of envelopes) {
    if (!item || typeof item !== 'object') continue;
    const failure = codexStructuredHttpFailure(item as CodexHttpEnvelope);
    if (failure) return failure;
  }
  for (const item of envelopes) {
    const message = typeof item === 'string' ? item : (item as { message?: unknown } | null)?.message;
    if (typeof message !== 'string') continue;
    // Match HTTP diagnostics and SDK status-line/body prefixes, never an array
    // index, duration, or arbitrary numeric fragment elsewhere in a message.
    const match = /\b(?:http(?:\/\d+(?:\.\d+)?)?(?: status(?: code)?)?|unexpected status(?: code)?|(?:response )?status(?: code)?)(?:\s*[:=]\s*|\s+)([45]\d\d)\b/i.exec(message)
      ?? /^\s*([45]\d\d)(?=:|\s*$|\s+[{<]|\s+(?:bad request|unauthorized|forbidden|access denied|request entity too large|payload too large|too many requests|internal server error|server error|bad gateway|service unavailable|gateway timeout)\b)/i.exec(message);
    if (match && CODEX_HTTP_FAILURES[match[1]!]) return CODEX_HTTP_FAILURES[match[1]!];
  }
  return envelopes.some(item => (item as { type?: unknown } | null)?.type === 'request_too_large')
    ? CODEX_PAYLOAD_TOO_LARGE_ERROR_CODE : undefined;
}

export function codexTaskFailureCode(error: unknown): string {
  const httpFailure = codexHttpFailure(error);
  if (httpFailure) return httpFailure;
  let serialized = '';
  try { serialized = JSON.stringify(error) ?? ''; } catch { serialized = String(error ?? ''); }
  const normalized = serialized.toLowerCase();
  if (/too many requests|rate[_ -]?limit/.test(normalized)) return CODEX_RATE_LIMIT_ERROR_CODE;
  if (/unauthorized|forbidden|authentication|invalid[_ -]?(?:api[_ -]?)?key/.test(normalized)) {
    return CODEX_AUTH_ERROR_CODE;
  }
  // Request body over the gateway's byte cap. Checked before the generic
  // invalid-request branch so a 413 is never reported as a malformed request,
  // and before the connection branch (whose "please check the network" advice
  // is actively misleading here — the service answered, it just refused the
  // size). Matches both the status code and the openresty/nginx body text,
  // because some gateways only put it in the HTML title.
  if (/payload too large|request entity too large|body too large|entity too large/.test(normalized)) {
    return CODEX_PAYLOAD_TOO_LARGE_ERROR_CODE;
  }
  if (/invalid_request|invalid request|validation|empty_string|\b-4003\b/.test(normalized)) {
    return CODEX_INVALID_REQUEST_ERROR_CODE;
  }
  // Model gateway / upstream failures: the service answered but failed
  // server-side (proxy 5xx, gRPC stream cancel, overloaded backend). Checked
  // BEFORE the connection branch so e.g. "gateway timeout" classifies as
  // upstream rather than a local connectivity problem. Observed live:
  // "upstream stream error: rpc error: code = 1 desc = Cancelled by backend
  // [biz error]" (model gateway cancelling the stream mid-turn).
  if (/upstream|rpc error|cancell?ed by backend|gateway|service unavailable|internal server error|overloaded/.test(normalized)) {
    return CODEX_UPSTREAM_ERROR_CODE;
  }
  if (/econn|connection|network|socket|timed?\s*out|timeout|dns|enotfound/.test(normalized)) {
    return CODEX_CONNECTION_ERROR_CODE;
  }
  return CODEX_TASK_FAILED_ERROR_CODE;
}

/** Codex rollout terminals only. Account quota exhaustion is written as
 *  `{"message":"You’ve hit your usage limit. … try again at 9:00 AM.",
 *    "codex_error_info":"usage_limit_exceeded"}` — no 429 / "rate limit" token,
 *  so the shared classifier files it under `codex_task_failed`: the turn posts
 *  a generic failure card and never reaches Codex's dedicated limited chain
 *  (owner notice + quotaFallbackBot handoff). Kept out of codexTaskFailureCode
 *  so TRAE / pi keep their taxonomy (TraeX continuation would otherwise start
 *  retrying an exhausted quota as a transient rate limit). */
/** Exact native model-withdrawal codes shared by rollout and RPC. Keep this
 * ahead of structured internal_server_error promotion: an explicit model
 * rejection is not a transient transport failure. */
export function codexModelUnavailableErrorCode(error: unknown): string | undefined {
  const leaf = codexFailureLeaf(error);
  if (!leaf || typeof leaf !== 'object') return undefined;
  const code = (leaf as Record<string, unknown>).code;
  return typeof code === 'string' && /^(model_not_found|model_not_available|model_unavailable)$/.test(code)
    ? CODEX_MODEL_UNAVAILABLE_ERROR_CODE : undefined;
}

/** Structured native `codex_error_info=internal_server_error` can arrive with
 * no HTTP status and a generic `code` (the RPC engine sees e.g.
 * `code:"stream_error"`). Rollout and RPC classification share this promotion
 * so both Codex transports agree. It only promotes when the shared classifier
 * did not already pin a specific rejection (auth/rate-limit/invalid request). */
export function codexStructuredInternalServerErrorCode(error: unknown, classified: string): string | undefined {
  if (classified !== CODEX_TASK_FAILED_ERROR_CODE) return undefined;
  const leaf = codexFailureLeaf(error);
  if (!leaf || typeof leaf !== 'object') return undefined;
  const record = leaf as Record<string, unknown>;
  const info = record.codex_error_info ?? record.codexErrorInfo;
  return info === 'internal_server_error' || info === 'internalServerError'
    ? CODEX_UPSTREAM_ERROR_CODE : undefined;
}

export function codexRolloutFailureCode(error: unknown): string {
  // Only an exact, structured provider code is evidence of model rejection.
  // Do not classify a transient 503, an arbitrary message, or a tool's output
  // as a withdrawn model. Keep the shared TraeX classifier unchanged.
  const modelUnavailable = codexModelUnavailableErrorCode(error);
  if (modelUnavailable) return modelUnavailable;
  if (isCodexUsageLimitError(error)) return CODEX_RATE_LIMIT_ERROR_CODE;
  if (isCodexCapacityError(error)) return CODEX_CAPACITY_ERROR_CODE;
  const classified = codexTaskFailureCode(error);
  // A native terminal may omit the HTTP status. Do not infer overload from
  // free text or let the generic internal code override a specific rejection.
  return codexStructuredInternalServerErrorCode(error, classified) ?? classified;
}

function isCodexUsageLimitError(error: unknown): boolean {
  let serialized = '';
  try { serialized = JSON.stringify(error); } catch { serialized = String(error ?? ''); }
  return /usage[_ -]?limit/i.test(serialized ?? '');
}

/** Structured limit kind of a Codex rollout failure, or undefined when the
 *  failure is not a limit at all. Decided on the raw error (including
 *  `codex_error_info`), never on the redacted display summary. */
export function codexRolloutLimitKind(error: unknown): 'usage' | 'rate' | undefined {
  if (isCodexUsageLimitError(error)) return 'usage';
  return codexTaskFailureCode(error) === CODEX_RATE_LIMIT_ERROR_CODE ? 'rate' : undefined;
}

/** Exact opt-in classifier used only by the TraeX task-continuation
 * path. Keeping it out of codexTaskFailureCode preserves every other CLI's
 * existing public error taxonomy. */
export function isExactCodexOutputLimitError(error: unknown): boolean {
  const leaf = codexFailureLeaf(error);
  const leafMessage = typeof leaf === 'string'
    ? leaf
    : leaf && typeof leaf === 'object' && typeof (leaf as Record<string, unknown>).message === 'string'
      ? String((leaf as Record<string, unknown>).message)
      : '';
  return leafMessage.trim().toLowerCase() === CODEX_OUTPUT_LIMIT_ERROR_MESSAGE;
}

export function isCodexRateLimitEvent(event: CodexBridgeEvent): boolean {
  return event.kind === 'assistant_final'
    && event.terminalStatus === 'failed'
    && event.terminalErrorCode === CODEX_RATE_LIMIT_ERROR_CODE;
}

/** Codex thread ids are UUID-shaped; anything else must never reach a
 *  filesystem lookup built from it. */
const CODEX_THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A collaboration sub-agent whose `SubAgentActivity` `started` record was
 *  read from the parent rollout. `startedAtMs` is the record timestamp, so a
 *  split-live attach can apply the same history/live cutoff as parent events. */
export interface CodexSpawnedSubagent {
  threadId: string;
  startedAtMs: number;
}

/** Native collaboration events correlate launches by tool call id and
 *  terminal/resume activities by the spawned thread id. */
export function parseCodexSubagentActivity(obj: any): {
  kind: 'started' | 'completed' | 'interrupted' | 'interacted';
  threadId: string;
  itemId?: string;
  agentPath?: string;
} | undefined {
  if (obj?.type !== 'event_msg') return undefined;
  const p = obj.payload;
  if (p?.type !== 'item_completed') return undefined;
  const item = p.item;
  if (item?.type !== 'SubAgentActivity'
    || (item.kind !== 'started' && item.kind !== 'completed'
      && item.kind !== 'interrupted' && item.kind !== 'interacted')) return undefined;
  const threadId = item.agent_thread_id;
  if (typeof threadId !== 'string' || !CODEX_THREAD_ID_RE.test(threadId)) return undefined;
  return {
    kind: item.kind,
    threadId,
    itemId: typeof item.id === 'string' ? item.id : undefined,
    agentPath: typeof item.agent_path === 'string' ? item.agent_path : undefined,
  };
}

function spawnedSubagentThreadId(obj: any): string | undefined {
  const activity = parseCodexSubagentActivity(obj);
  return activity?.kind === 'started' ? activity.threadId : undefined;
}

function localDateDir(sessionsRoot: string, ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return join(sessionsRoot, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
}

/** `<sessions>/YYYY/MM/DD/rollout-*.jsonl` → `<sessions>`, so a sub-agent is
 *  looked up under the same CODEX_HOME as its parent rollout. */
export function codexSessionsRootFromRolloutPath(rolloutPath: string): string {
  return dirname(dirname(dirname(dirname(rolloutPath))));
}

/** Locate a collaboration sub-agent's rollout. Codex files a rollout under
 *  the local-date directory of its creation, so only the dates around the
 *  `started` record are listed — never a recursive scan of the whole
 *  sessions tree, which this runs against on every ingest tick until found. */
export function findCodexSubagentRollout(
  threadId: string,
  startedAtMs: number,
  opts?: { sessionsRoot?: string },
): string | undefined {
  if (!CODEX_THREAD_ID_RE.test(threadId)) return undefined;
  const sessionsRoot = opts?.sessionsRoot ?? codexSessionsRoot();
  const suffix = `-${threadId}.jsonl`;
  const day = 24 * 60 * 60 * 1000;
  const dirs = new Set([startedAtMs, startedAtMs - day, startedAtMs + day].map(ms => localDateDir(sessionsRoot, ms)));
  for (const dir of dirs) {
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    const name = names.find(n => n.startsWith('rollout-') && n.endsWith(suffix));
    if (!name) continue;
    const full = join(dir, name);
    try {
      if (lstatSync(full).isFile()) return full;
    } catch { /* raced with removal */ }
  }
  return undefined;
}

/** Incremental read position in a sub-agent rollout. `ordinal` counts the
 *  complete records already consumed; `ownFromOrdinal` is where the
 *  sub-agent's own records start (learned from its first `session_meta`). */
export interface CodexSubagentCursor {
  offset: number;
  ordinal: number;
  ownFromOrdinal?: number;
}

export const INITIAL_CODEX_SUBAGENT_CURSOR: CodexSubagentCursor = Object.freeze({ offset: 0, ordinal: 0 });

export interface CodexSubagentLimitDrain {
  /** Rate/usage-limit terminals (`isCodexRateLimitEvent` shape) found in the
   *  sub-agent's OWN newly appended complete lines. Every other record —
   *  including history inherited from the parent on fork — is ignored. */
  events: CodexBridgeEvent[];
  cursor: CodexSubagentCursor;
}

/** First record of a sub-agent rollout → ordinal of its first own record.
 *  A fork copies parent history (task_complete failures included, restamped
 *  with the fork time) in front of the sub-agent's own records, and Codex
 *  records the boundary as `subagent_history_start_ordinal`. A fork without
 *  that boundary cannot be split safely, so none of it is trusted. */
function codexSubagentOwnFromOrdinal(obj: any): number {
  if (obj?.type !== 'session_meta') return 0;
  const meta = obj.payload ?? {};
  const boundary = meta.subagent_history_start_ordinal;
  if (Number.isInteger(boundary) && boundary >= 0) return boundary;
  const forked = typeof meta.forked_from_id === 'string' && meta.forked_from_id !== '';
  return forked ? Number.POSITIVE_INFINITY : 0;
}

/** Incrementally read a sub-agent rollout for limit terminals only. A
 *  sub-agent's `task_complete` error is returned to the parent as an ordinary
 *  tool result, so the parent turn keeps `working` and neither the structured
 *  parent drain nor the (active-work suppressed) screen scan sees the limit.
 *  Codex quota is per account, so a sub-agent's usage limit means the parent
 *  is out too. */
export function drainCodexSubagentLimits(
  path: string,
  from: CodexSubagentCursor = INITIAL_CODEX_SUBAGENT_CURSOR,
): CodexSubagentLimitDrain {
  const opened = openRegularRolloutFd(path, true);
  if (!opened) return { events: [], cursor: from };
  const { fd, stat } = opened;
  const fromOffset = Number.isFinite(from.offset) && from.offset >= 0 ? from.offset : 0;
  // Truncation/rotation: the ordinal is only meaningful from the file start.
  const base: CodexSubagentCursor = stat.size < fromOffset ? INITIAL_CODEX_SUBAGENT_CURSOR : from;
  const start = base.offset;
  if (stat.size === start) {
    try { closeSync(fd); } catch { /* already closed */ }
    return { events: [], cursor: base };
  }

  const events: CodexBridgeEvent[] = [];
  let readPos = start;
  let lineStart = start;
  let consumedOffset = start;
  let ordinal = base.ordinal;
  let ownFromOrdinal = base.ownFromOrdinal;
  let lineParts: Buffer[] = [];
  let lineBytes = 0;
  let lineOversized = false;
  const chunk = Buffer.allocUnsafe(SUBAGENT_DRAIN_CHUNK_BYTES);

  try {
    while (true) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, readPos);
      if (bytesRead <= 0) break;
      readPos += bytesRead;

      let segStart = 0;
      while (segStart < bytesRead) {
        const nl = chunk.indexOf(0x0a, segStart);
        const hasNl = nl >= 0 && nl < bytesRead;
        const segEnd = hasNl ? nl : bytesRead;
        const segLen = segEnd - segStart;

        if (!hasNl) {
          if (!lineOversized && segLen > 0) {
            if (lineBytes + segLen > SUBAGENT_DRAIN_MAX_LINE_BYTES) {
              lineOversized = true;
              lineParts = [];
            } else {
              lineParts.push(Buffer.from(chunk.subarray(segStart, segEnd)));
            }
          }
          lineBytes += segLen;
          break;
        }

        // Complete line terminated by raw 0x0a at `segEnd`.
        const currentLineStart = lineStart;
        const totalLineBytes = lineBytes + segLen;
        let currentOversized = lineOversized;
        let lineBuf: Buffer | undefined;
        if (!currentOversized) {
          if (totalLineBytes > SUBAGENT_DRAIN_MAX_LINE_BYTES) {
            currentOversized = true;
          } else if (totalLineBytes > 0) {
            if (lineParts.length === 0) {
              lineBuf = chunk.subarray(segStart, segEnd);
            } else {
              if (segLen > 0) lineParts.push(chunk.subarray(segStart, segEnd));
              lineBuf = Buffer.concat(lineParts, totalLineBytes);
            }
          }
        }

        consumedOffset = currentLineStart + totalLineBytes + 1;
        lineStart = consumedOffset;
        lineParts = [];
        lineBytes = 0;
        lineOversized = false;
        segStart = segEnd + 1;

        if (totalLineBytes === 0) continue;

        const recordOrdinal = ordinal++;
        if (currentOversized || !lineBuf) {
          if (recordOrdinal === 0) {
            // Cannot verify whether an oversized first record is a forked
            // session_meta; fail closed so inherited history cannot leak.
            ownFromOrdinal = Number.POSITIVE_INFINITY;
          }
          continue;
        }

        if (recordOrdinal === 0) {
          let meta: any;
          try { meta = JSON.parse(lineBuf.toString('utf8')); } catch { /* not a session_meta */ }
          ownFromOrdinal = codexSubagentOwnFromOrdinal(meta);
        }
        if (recordOrdinal < (ownFromOrdinal ?? 0)) continue;
        // Cheap raw-byte prefilter: only failed task_complete records matter here.
        if (!lineBuf.includes(TASK_COMPLETE_MARKER) || !lineBuf.includes(ERROR_MARKER)) continue;
        let obj: any;
        try { obj = JSON.parse(lineBuf.toString('utf8')); } catch { continue; }
        const p = obj?.payload;
        if (obj?.type !== 'event_msg' || p?.type !== 'task_complete') continue;
        if (p.error === null || p.error === undefined) continue;
        const limitKind = codexRolloutLimitKind(p.error);
        if (!limitKind) continue;
        const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
        events.push({
          uuid: `${path}:${currentLineStart}`,
          timestampMs: Number.isFinite(ts) ? ts : Date.now(),
          kind: 'assistant_final',
          text: '',
          terminalStatus: 'failed',
          terminalErrorCode: CODEX_RATE_LIMIT_ERROR_CODE,
          terminalErrorSummary: safeFailureSummary(p.error),
          terminalLimitKind: limitKind,
          ...(typeof p.turn_id === 'string' ? { sourceTurnId: p.turn_id } : {}),
        });
      }
    }
  } catch {
    // Preserve any complete lines already safely consumed before the read error.
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }

  return {
    events,
    cursor: {
      offset: consumedOffset,
      ordinal,
      ...(ownFromOrdinal !== undefined ? { ownFromOrdinal } : {}),
    },
  };
}

/** Extract the last completed user/assistant turn from a Codex / CoCo bridge
 *  event sequence. Used by /adopt to surface the previous turn as a
 *  preamble card in the Lark thread — gives the user context to continue
 *  from. CoCo events share the same shape (uuid/timestampMs/kind/text),
 *  so this works for both bridges.
 *
 *  Algorithm: scan tail-first for the most recent `assistant_final` that has
 *  something to show (a failed turn without text is skipped), then pair it
 *  with the most recent `user` event that precedes it. Returns undefined when
 *  either side is missing — typically a fresh session whose user typed
 *  something but the model hasn't replied yet. */
export function extractLastCodexTurn(
  events: readonly Pick<CodexBridgeEvent, 'kind' | 'text' | 'terminalStatus'>[],
): { userText: string; assistantText: string } | undefined {
  let assistantIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind === 'assistant_final' && (event.text || event.terminalStatus !== 'failed')) { assistantIdx = i; break; }
  }
  if (assistantIdx < 0) return undefined;
  let userIdx = -1;
  for (let i = assistantIdx - 1; i >= 0; i--) {
    if (events[i].kind === 'user') { userIdx = i; break; }
  }
  if (userIdx < 0) return undefined;
  return {
    userText: events[userIdx].text,
    assistantText: events[assistantIdx].text,
  };
}

/** Split a drained event list into "history" (older than the live cutoff)
 *  and "live" (cutoff or newer). The Codex adopt bridge uses this when
 *  it discovers the rollout file LATE (after the user already typed in
 *  iTerm or sent a Lark message): drain-from-0 produces a mix of pre-
 *  adopt history and post-adopt live events. The worker then `absorb()`s
 *  the history (so it isn't replayed) and `ingest()`s the live partition
 *  (so the local-turn synthesis / fingerprint match still works). Pure
 *  function — no I/O, easy to test against fixed timestamps. */
export function splitCodexEventsByCutoff(
  events: readonly CodexBridgeEvent[],
  liveSinceMs: number,
): { history: CodexBridgeEvent[]; live: CodexBridgeEvent[] } {
  const history: CodexBridgeEvent[] = [];
  const live: CodexBridgeEvent[] = [];
  for (const ev of events) {
    if (ev.timestampMs < liveSinceMs) history.push(ev);
    else live.push(ev);
  }
  return { history, live };
}

/** Reattach an external Antigravity turn whose USER_INPUT predates the attach
 * cutoff but whose first terminal is live. The shared drainer stamps both sides
 * with the USER_INPUT's native UUID; only a unique, not-already-closed history
 * input is promoted. Completed history and ambiguous/duplicate identities stay
 * absorbed, so this cannot replay an old conversation. */
export function recoverAntigravitySplitOpenInputs(
  history: readonly CodexBridgeEvent[],
  live: readonly CodexBridgeEvent[],
  openSourceTurnId?: string,
  ambiguousSourceTurnId?: string,
): { history: CodexBridgeEvent[]; recovered: CodexBridgeEvent[] } {
  const historyClosed = new Set(history
    .filter(ev => (ev.kind === 'assistant_final' || ev.kind === 'turn_aborted') && ev.sourceTurnId)
    .map(ev => ev.sourceTurnId));
  const liveInputs = new Set(live.filter(ev => ev.kind === 'user' && ev.sourceTurnId).map(ev => ev.sourceTurnId));
  const recoveredIds = new Set<string>();
  const ambiguousEventUuids = new Set<string>();

  // An unresolved tail gets back only its original USER_INPUT and the synthetic
  // stable-UUID ambiguous terminal, never a planner answer. Earlier history
  // remains absorbed and is not batch-marked as ambiguous.
  if (ambiguousSourceTurnId) {
    const users = history.filter(ev => ev.kind === 'user' && ev.sourceTurnId === ambiguousSourceTurnId);
    const aborts = history.filter(ev => ev.kind === 'turn_aborted'
      && ev.sourceTurnId === ambiguousSourceTurnId
      && ev.terminalErrorCode === 'antigravity_shared_turn_overlap');
    if (users.length === 1 && aborts.length === 1) {
      recoveredIds.add(ambiguousSourceTurnId);
      ambiguousEventUuids.add(users[0]!.uuid);
      ambiguousEventUuids.add(aborts[0]!.uuid);
    }
  }

  for (const terminal of live) {
    if (terminal.kind !== 'assistant_final' && terminal.kind !== 'turn_aborted') continue;
    const source = terminal.sourceTurnId;
    if (!source || historyClosed.has(source) || liveInputs.has(source) || recoveredIds.has(source)) continue;
    const candidates = history.filter(ev => ev.kind === 'user' && ev.sourceTurnId === source);
    if (candidates.length === 1) recoveredIds.add(source);
  }
  // A trailing final may still be provisional in the drainer, not in `live`.
  // The current open source is nevertheless authoritative enough to restore its
  // USER_INPUT now; retaining the driver state gives that future final an owner.
  if (openSourceTurnId && !historyClosed.has(openSourceTurnId)
    && !liveInputs.has(openSourceTurnId) && !recoveredIds.has(openSourceTurnId)) {
    const candidates = history.filter(ev => ev.kind === 'user' && ev.sourceTurnId === openSourceTurnId);
    if (candidates.length === 1) recoveredIds.add(openSourceTurnId);
  }
  if (recoveredIds.size === 0) return { history: [...history], recovered: [] };
  return {
    history: history.filter(ev => !ambiguousEventUuids.has(ev.uuid)
      && !(ev.kind === 'user' && ev.sourceTurnId && recoveredIds.has(ev.sourceTurnId))),
    recovered: history.filter(ev => ambiguousEventUuids.has(ev.uuid)
      || (ev.kind === 'user' && ev.sourceTurnId && recoveredIds.has(ev.sourceTurnId))),
  };
}

export interface CodexDrainResult {
  latestGoal?: NativeGoalState | null;
  /** Native settings selection ACK, observed without waiting for turn_context. */
  latestReasoningSelection?: import('./native-reasoning-observation.js').AppliedReasoningSelection;
  events: CodexBridgeEvent[];
  /** How the cursor preamble resolved the rollout read. `skip` means the file
   *  was missing/unreadable/shrunk and NO real revalidation happened, even
   *  though the drain still returns successfully with empty events. */
  readKind?: 'read' | 'idle' | 'skip';
  /** Byte offset of the last fully-parsed line + its trailing \n. The next
   *  drain should pass this back as fromOffset. */
  newOffset: number;
  /** A line that was written without its terminating \n yet. Currently
   *  informational — only complete lines produce events. */
  pendingTail: string;
  /** Latest complete settings record in this byte range, if any. */
  latestThreadSettings?: CodexThreadSettings;
  /** Newest executor model observed in this byte range (from `turn_context`),
   *  latest-wins. Undefined when no `turn_context` appeared in the range. */
  latestModel?: string;
  /** Newest executor reasoning effort observed in this byte range (from
   *  `turn_context`), latest-wins. Undefined when none appeared. */
  latestReasoningEffort?: string;
  /** Native collaboration sub-agents whose `SubAgentActivity` `started`
   *  record appeared in this byte range. Sub-agents write their own rollout
   *  (`rollout-<ts>-<thread id>.jsonl`), so their terminal failures never
   *  reach this drain; the worker tails those files separately. */
  spawnedSubagents?: CodexSpawnedSubagent[];
  /** Stateless-reader continuation carried by the worker between live ticks.
   *  `nextOffset` binds the turn lower bound to the exact cursor it follows,
   *  so truncation or an unrelated seek cannot reuse stale state. */
  state?: CodexDrainState;
  /** Background tasks the CLI started or saw stop in this byte range. Only a
   *  drainer whose CLI runs background tasks sets it (Grok). */
  backgroundTasks?: BackgroundTaskSignals;
}

/** Background-task changes read from a structured transcript. `atMs` is when
 *  the launch was written, so a launch replayed from an earlier CLI process
 *  can be told apart from a live one. */
export interface BackgroundTaskSignals {
  launched: Array<{ taskId: string; kind: 'shell' | 'monitor'; atMs: number }>;
  settled: string[];
}

export interface CodexDrainState {
  nextOffset: number;
  turnStartOffset: number;
  activeNativeTurnId?: string;
  activeTurnRuntime?: RolloutRuntimeSnapshot & { turnId: string };
  sourceSessionId?: string;
  sourcePath?: string;
}

/** Model / reasoning-effort pair read from a rollout's `turn_context` record. */
export interface RolloutRuntimeSnapshot {
  model?: string;
  reasoningEffort?: string;
}

/** Bounded backward-scan cap for the one-shot runtime bootstrap — runtime
 *  identity is advisory and must never synchronously parse a multi-GB rollout
 *  on attach (same guard rationale as usage-side MAX_USAGE_TRANSCRIPT_BYTES). */
const CODEX_RUNTIME_SCAN_MAX_BYTES = 4 * 1024 * 1024;

/** Executor-confirmed model / reasoning-effort as recorded in a
 *  `turn_context` event. Codex writes this on every turn (top-level `model`
 *  and `effort`, with a `collaboration_mode.settings` mirror), so it — not the
 *  optional `thread_settings_applied` record — is the reliable in-session
 *  model/effort source. TRAE's rollout shares the record shape, so the TRAE
 *  reader uses this too. */
export function runtimeFromTurnContext(obj: any): RolloutRuntimeSnapshot | undefined {
  if (obj?.type !== 'turn_context') return undefined;
  const payload = obj.payload;
  if (!payload || typeof payload !== 'object') return undefined;
  const settings = payload.collaboration_mode?.settings;
  const model = payload.model ?? settings?.model;
  const reasoningEffort = payload.reasoning_effort
    ?? payload.effort
    ?? settings?.reasoning_effort;
  const normalizedModel = typeof model === 'string' && model.trim()
    ? model.trim()
    : undefined;
  const normalizedReasoningEffort = typeof reasoningEffort === 'string' && reasoningEffort.trim()
    ? reasoningEffort.trim()
    : undefined;
  if (!normalizedModel && !normalizedReasoningEffort) return undefined;
  return {
    ...(normalizedModel ? { model: normalizedModel } : {}),
    ...(normalizedReasoningEffort ? { reasoningEffort: normalizedReasoningEffort } : {}),
  };
}

/** A session_meta header can carry large base_instructions; read the first
 *  line in chunks up to this cap rather than a fixed 64 KiB window. */
const SESSION_META_HEADER_MAX_BYTES = 1024 * 1024;

/** Result of inspecting a rollout's first line:
 *  - verified + sid: first line is a session_meta row with that id
 *  - verified + null: first line is fully readable but is not a session_meta id
 *  - unverified: no complete first line could be read (missing, being
 *    written, larger than the cap, symlink refusal, IO/parse error). Callers
 *    that need positive identification must treat unverified as untrusted. */
type RolloutHeaderCheck =
  | {
    verified: true; sid: string | null; internal: boolean;
    /** A native fork: the thread whose records before `endOffset` it continues. */
    historyBase?: { threadId: string; endOffset?: number };
  }
  | { verified: false; reason: 'open_refused' | 'not_regular_file' | 'incomplete' | 'parse_error' | 'io_error' };

export function rolloutHeaderCheck(path: string, noFollow = false): RolloutHeaderCheck {
  let fd: number | undefined;
  try {
    try {
      fd = openSync(
        path,
        constants.O_RDONLY
          | (constants.O_NONBLOCK ?? 0)
          | (noFollow ? (constants.O_NOFOLLOW ?? 0) : 0),
      );
    } catch {
      return { verified: false, reason: 'open_refused' };
    }
    let openedStat: Stats;
    try {
      openedStat = fstatSync(fd);
    } catch {
      return { verified: false, reason: 'io_error' };
    }
    if (!openedStat.isFile()) return { verified: false, reason: 'not_regular_file' };
    const chunks: Buffer[] = [];
    let total = 0;
    let complete = false;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (total < SESSION_META_HEADER_MAX_BYTES) {
      const toRead = Math.min(chunk.length, SESSION_META_HEADER_MAX_BYTES - total);
      const count = readSync(fd, chunk, 0, toRead, total);
      if (count === 0) break;
      const nl = chunk.subarray(0, count).indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(chunk.subarray(0, nl)));
        complete = true;
        break;
      }
      chunks.push(Buffer.from(chunk.subarray(0, count)));
      total += count;
      if (count < toRead) break; // EOF
    }
    // Codex records are newline-terminated; a file without a complete first
    // line is still being written (or exceeds the cap) — unverifiable, not an
    // absent meta row.
    if (!complete) return { verified: false, reason: 'incomplete' };
    let row: any;
    try { row = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return { verified: false, reason: 'parse_error' }; }
    const isMeta = row?.type === 'session_meta'
      && !!row.payload
      && typeof row.payload === 'object'
      && !Array.isArray(row.payload);
    return {
      verified: true,
      sid: isMeta && typeof row.payload.id === 'string'
        ? row.payload.id
        : null,
      internal: isMeta && isInternalCodexSessionMeta(row.payload),
      ...(isMeta && typeof row.payload.history_base?.thread_id === 'string' ? {
        historyBase: {
          threadId: row.payload.history_base.thread_id,
          ...(Number.isInteger(row.payload.history_base.end_byte_offset)
            ? { endOffset: row.payload.history_base.end_byte_offset } : {}),
        },
      } : {}),
    };
  } catch { return { verified: false, reason: 'io_error' }; }
  finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function indexedCodexRollout(home: string, sessionsRoot: string, sid: string): string | undefined {
  const dbPath = join(home, 'state_5.sqlite');
  if (!existsSync(dbPath)) return undefined;
  const db = openDatabaseSyncNow(dbPath, { readOnly: true });
  if (!db) return undefined;
  try {
    const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(sid) as { rollout_path?: unknown } | undefined;
    const path = row?.rollout_path;
    if (typeof path !== 'string' || !isAbsolute(path)
      || codexGenerationSessionIdFromRolloutPath(path)?.toLowerCase() !== sid.toLowerCase()) return undefined;
    const rel = relative(realpathSync(sessionsRoot), realpathSync(path));
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
    if (!statSync(path).isFile()) return undefined;
    // The index is only trusted when the pointed file positively identifies
    // the session: a missing/partial/oversized first line is unverifiable and
    // fails closed, same as a readable foreign session_meta id.
    const header = rolloutHeaderCheck(path);
    if (!header.verified || header.sid?.toLowerCase() !== sid.toLowerCase()) return undefined;
    return path;
  } catch { return undefined; }
  finally { db.close(); }
}

/** Prefer Codex's exact thread index: resumed sessions can have several
 * generations named rollout-<ts>-<sid>[_<generation>].jsonl. Without an index,
 * choose the latest generation by filename creation order, never by mtime
 * (copying/touching an old rollout must not make it active again). */
export function findCodexRolloutBySessionId(
  cliSessionId: string,
  opts?: { codexHome?: string; noFollow?: boolean },
): string | undefined {
  const home = opts?.codexHome ?? codexHome();
  const sessionsRoot = join(home, 'sessions');
  if (!cliSessionId) return undefined;
  try {
    // BOT_HOME is untrusted and requires no-follow roots. A normal CODEX_HOME
    // remains compatible with legitimate user-managed symlinks.
    if (opts?.noFollow && opts.codexHome && !lstatSync(opts.codexHome).isDirectory()) return undefined;
    const rootStat = opts?.noFollow ? lstatSync(sessionsRoot) : statSync(sessionsRoot);
    if (!rootStat.isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  // SQLite opens sidecars itself; no-follow BOT_HOME lookups deliberately use
  // the bounded scan instead of trusting database/sidecar symlink traversal.
  const indexed = opts?.noFollow ? undefined : indexedCodexRollout(home, sessionsRoot, cliSessionId);
  if (indexed) return indexed;
  let newest: string | undefined;
  const maxDepth = opts?.noFollow ? UNTRUSTED_SESSION_SCAN_MAX_DEPTH : TRUSTED_SESSION_SCAN_MAX_DEPTH;
  const maxEntries = opts?.noFollow ? UNTRUSTED_SESSION_SCAN_MAX_ENTRIES : TRUSTED_SESSION_SCAN_MAX_ENTRIES;
  const visitedDirs = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: sessionsRoot, depth: 0 }];
  let visitedEntries = 0;
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let dirStat: Stats;
    try {
      dirStat = opts?.noFollow ? lstatSync(dir) : statSync(dir);
      if (!dirStat.isDirectory()) continue;
    } catch {
      continue;
    }
    const dirKey = `${dirStat.dev}:${dirStat.ino}`;
    if (visitedDirs.has(dirKey)) continue;
    visitedDirs.add(dirKey);
    let directory: ReturnType<typeof opendirSync>;
    try { directory = opendirSync(dir); } catch { continue; }
    try {
      let entry: Dirent | null;
      while ((entry = directory.readSync()) !== null) {
        visitedEntries++;
        if (visitedEntries > maxEntries) {
          return opts?.noFollow ? undefined : newest;
        }
        const full = join(dir, entry.name);
        let isDirectory = entry.isDirectory();
        let isFile = entry.isFile();
        // Some filesystems report DT_UNKNOWN, and trusted (!noFollow)
        // CODEX_HOME may contain legitimate user-managed symlinks. Never
        // traverse through a symlink in untrusted noFollow mode.
        if (!isDirectory && !isFile) {
          if (opts?.noFollow && entry.isSymbolicLink()) continue;
          try {
            const stat = opts?.noFollow ? lstatSync(full) : statSync(full);
            isDirectory = stat.isDirectory();
            isFile = stat.isFile();
          } catch {
            continue;
          }
        }
        if (isDirectory) {
          if (depth < maxDepth) {
            stack.push({ dir: full, depth: depth + 1 });
          }
        } else if (isFile) {
          // Keep the historical suffix contract for the canonical
          // `-<sid>.jsonl` name (any sid shape, not only UUIDs); generation
          // files (`-<sid>_<gen>.jsonl`) match through the UUID parser.
          const canonicalSuffix = entry.name.endsWith(`-${cliSessionId}.jsonl`);
          const sidInName = codexGenerationSessionIdFromRolloutPath(entry.name)?.toLowerCase() === cliSessionId.toLowerCase();
          if (!canonicalSuffix && !sidInName) continue;
          try {
            const fileStat = opts?.noFollow ? lstatSync(full) : statSync(full);
            if (!fileStat.isFile()) continue;
            const header = rolloutHeaderCheck(full, opts?.noFollow);
            if (header.verified) {
              // A readable, positively foreign first line rejects the file
              // whatever its name says. A readable non-meta first line is
              // neutral: the name remains the evidence (fixtures and
              // mid-creation files may not start with session_meta).
              if (header.sid && header.sid.toLowerCase() !== cliSessionId.toLowerCase()) continue;
            } else if (
              header.reason === 'open_refused'
              || header.reason === 'not_regular_file'
              || header.reason === 'io_error'
            ) {
              // Never accept a candidate whose open was refused (e.g. ELOOP
              // under noFollow) or that is not a regular file (e.g. FIFO),
              // even when it uses the canonical filename.
              continue;
            } else if (codexRolloutNameHasGeneration(entry.name)) {
              // Several generations can share one sid; a candidate whose
              // session_meta cannot be verified (missing/oversized first
              // line, unparseable header) must not be selected. The canonical
              // suffix name predates generations and stays name-trusted when
              // the regular file is simply still being written.
              continue;
            }
            if (!newest || entry.name > basename(newest)) newest = full;
          } catch {
            continue;
          }
        }
      }
    } finally {
      try { directory.closeSync(); } catch { /* already closed */ }
    }
  }
  return newest;
}

function codexHistoryCliSessionId(parsed: unknown): string | undefined {
  return parsed && typeof parsed === 'object' && typeof (parsed as any).session_id === 'string'
    ? (parsed as any).session_id
    : undefined;
}

/** history.jsonl grows without bound; recent sessions live at the end, so a
 *  bounded tail window keeps the lookup O(window) instead of O(file). */
const HISTORY_TAIL_BYTES = 4 * 1024 * 1024;

/** Find the newest Codex session whose history entry includes a botmux
 *  session id. Fresh dashboard rows often only know botmux's UUID; Codex's
 *  rollout filename uses its own UUID, and history.jsonl is the durable bridge
 *  between the two. Only the trailing `maxTailBytes` of the file is scanned
 *  (default 4 MiB; pass `Infinity` to search the whole file — the scan is
 *  chunked newest-first, so memory stays bounded either way and a recent hit
 *  reads only the tail).
 *
 *  A history entry that mentions the id but carries no `session_id` ends the
 *  lookup with `undefined` by default (the newest mention is authoritative).
 *  `skipUnmapped` instead keeps looking at older mentions — the resume path's
 *  historical behaviour, where any mapping beats none. */
export function findCodexSessionIdByBotmuxSessionId(
  botmuxSessionId: string,
  opts?: { maxTailBytes?: number; codexHome?: string; noFollow?: boolean; skipUnmapped?: boolean },
): string | undefined {
  if (!botmuxSessionId) return undefined;
  const historyPath = opts?.codexHome
    ? join(opts.codexHome, 'history.jsonl')
    : codexHistoryPath();
  let fd: number | undefined;
  try {
    // O_NOFOLLOW rejects a symlink swapped in after lstat; O_NONBLOCK keeps a
    // malicious FIFO from blocking the daemon. fstat then accepts only regular
    // files. (O_NOFOLLOW is available on the supported Linux/macOS targets.)
    if (opts?.noFollow && opts.codexHome && !lstatSync(opts.codexHome).isDirectory()) return undefined;
    const pathStat = opts?.noFollow ? lstatSync(historyPath) : statSync(historyPath);
    if (!pathStat.isFile()) return undefined;
    fd = openSync(
      historyPath,
      constants.O_RDONLY
        | (opts?.noFollow ? (constants.O_NOFOLLOW ?? 0) : 0)
        | (constants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd);
    if (!opened.isFile()) return undefined;
    const size = opened.size;
    const maxTailBytes = Math.max(1, opts?.maxTailBytes ?? HISTORY_TAIL_BYTES);
    const marker = JSON.stringify(botmuxSessionId).slice(1, -1);
    let found: string | undefined;
    scanJsonlBackwardFd(fd, {
      endOffset: size,
      // A tail window almost certainly opens mid-line — drop that partial line.
      floor: Math.max(0, size - maxTailBytes),
      dropPartialAtFloor: true,
      onLine: (lineBytes) => {
        const line = lineBytes.toString('utf8');
        if (!line.includes(marker)) return false;
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed?.text === 'string' && parsed.text.includes(botmuxSessionId)) {
            found = codexHistoryCliSessionId(parsed);
            return found !== undefined || !opts?.skipUnmapped;
          }
        } catch {
          // not a JSON history entry — keep looking at older lines
        }
        return false;
      },
    });
    return found;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed / invalid fd */ }
    }
  }
}

/** Concatenate all text blocks of a content array. Codex rollout content
 *  is always an array of `{type, text}`; the kinds we care about are
 *  `input_text` (user) and `output_text` (assistant). Other block types
 *  (image_url, audio, etc.) are ignored — the bridge only forwards text. */
function joinTextBlocks(content: unknown, kind: 'input_text' | 'output_text'): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && (block as any).type === kind) {
      const text = (block as any).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join('');
}

/** Content kinds Codex writes as role=user on its own: environment refreshes
 *  and the AGENTS.md instructions it injects at the start of a conversation
 *  (fresh, or after /clear and /new). */
const CODEX_HARNESS_USER_CONTENT_KINDS: ReadonlySet<string> = new Set([
  'environments.environment_context',
  'agents_md.instructions',
]);

/** Codex persists automatic context as role=user: date/subagent environment
 * updates (also mid-turn) and the AGENTS.md block that opens a conversation.
 * They must not look like input: an adopt queue would synthesise a local turn
 * from them, and the AGENTS.md text contains common words ("继续", "test"), so
 * its fingerprint check could start a short pending Lark message early.
 * Explicit content kinds win over text so a user can quote an environment block.
 * Older rollouts lack kinds; recognize only a complete standalone wrapper there. */
function isCodexEnvironmentUpdate(metadata: unknown, text: string): boolean {
  if (metadata && typeof metadata === 'object' && 'content_item_kinds' in metadata) {
    const kinds: unknown = metadata.content_item_kinds;
    return Array.isArray(kinds) && kinds.length > 0
      && kinds.every((kind: unknown) => typeof kind === 'string' && CODEX_HARNESS_USER_CONTENT_KINDS.has(kind));
  }
  const trimmed = text.trim();
  const opening = '<environment_context>';
  const closing = '</environment_context>';
  return trimmed.length >= opening.length + closing.length
    && trimmed.startsWith(opening)
    && trimmed.indexOf(closing) === trimmed.length - closing.length;
}

/** Normalise a `turn_aborted.reason` into a stable, bounded error code
 *  (`<prefix>:<reason>`) for the durable-delivery terminal outcome. `prefix` is
 *  the CLI's own `*_turn_aborted` namespace; the codex and TRAE readers share
 *  the normalisation. */
export function rolloutAbortErrorCode(prefix: string, reason: unknown): string {
  const normalized = (typeof reason === 'string' ? reason : 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'unknown';
  return `${prefix}:${normalized}`;
}

function codexAbortErrorCode(reason: unknown): string {
  return rolloutAbortErrorCode('codex_turn_aborted', reason);
}

/** Find the byte immediately after the previous completed/aborted turn. An
 * incremental drain can start in the middle of a turn, so this supplies a
 * stable lower bound for the small backward lookups below. */
function precedingTurnStartOffset(path: string, beforeOffset: number): number {
  if (beforeOffset <= 0) return 0;
  const opened = openRegularRolloutFd(path, false);
  if (!opened) return 0;
  const endOffset = Math.min(beforeOffset, opened.stat.size);
  const floor = Math.max(0, endOffset - CODEX_RUNTIME_SCAN_MAX_BYTES);
  let result = floor;
  try {
    scanJsonlBackwardFd(opened.fd, {
      endOffset,
      floor,
      dropPartialAtFloor: true,
      onLine: (line, offset) => {
        if (!line.includes(TASK_COMPLETE_MARKER) && !line.includes(TURN_ABORTED_MARKER)) {
          return false;
        }
        let obj: any;
        try { obj = JSON.parse(line.toString('utf8')); } catch { return false; }
        const p = obj?.payload;
        if (obj?.type !== 'event_msg' || (p?.type !== 'task_complete' && p?.type !== 'turn_aborted')) {
          return false;
        }
        result = Math.min(endOffset, offset + line.length + 1);
        return true;
      },
    });
  } catch {
    return floor;
  } finally {
    try { closeSync(opened.fd); } catch { /* already closed */ }
  }
  return result;
}

/** Recover native execution context for a cold seek into a running rollout.
 * Live drains carry it in their cursor state, so ordinary polling never
 * rescans a growing transcript. Missing bounded evidence stays unattributed. */
function precedingNativeTurn(path: string, beforeOffset: number): { turnId: string; offset: number } | undefined {
  if (beforeOffset <= 0) return undefined;
  const opened = openRegularRolloutFd(path, false);
  if (!opened) return undefined;
  const endOffset = Math.min(beforeOffset, opened.stat.size);
  let result: { turnId: string; offset: number } | undefined;
  try {
    scanJsonlBackwardFd(opened.fd, {
      endOffset,
      floor: Math.max(0, endOffset - CODEX_RUNTIME_SCAN_MAX_BYTES),
      dropPartialAtFloor: true,
      onLine: (line, offset) => {
        if (!line.includes(TASK_STARTED_MARKER)
          && !line.includes(TASK_COMPLETE_MARKER)
          && !line.includes(TURN_ABORTED_MARKER)) {
          return false;
        }
        let obj: any;
        try { obj = JSON.parse(line.toString('utf8')); } catch { return false; }
        const p = obj?.payload;
        if (obj?.type !== 'event_msg') return false;
        if (p?.type === 'task_complete' || p?.type === 'turn_aborted') {
          // Any terminal ends the preceding execution, even when Codex
          // abandoned its start id and completed under a replacement id.
          return true;
        }
        if (p?.type !== 'task_started' || typeof p.turn_id !== 'string' || !p.turn_id) return false;
        result = { turnId: p.turn_id, offset };
        return true;
      },
    });
  } catch { /* no native proof */ }
  finally {
    try { closeSync(opened.fd); } catch { /* already closed */ }
  }
  return result;
}

type CodexToolKind = 'shell' | 'deferred' | 'other';

// Exit codes are part of the command protocol. Other tools may return arbitrary
// domain data with the same metadata shape.
function codexToolKind(p: any): CodexToolKind | undefined {
  if (p?.type === 'local_shell_call') return 'shell';
  if (p?.type === 'function_call') {
    if (p.name === 'exec_command') return 'deferred';
    return p.name === 'shell' || p.name === 'shell_command' || p.name === 'write_stdin' ? 'shell' : 'other';
  }
  if (p?.type === 'custom_tool_call') {
    if (p.name === 'write_stdin') return 'shell';
    return p.name === 'exec' && typeof p.input === 'string' && hasWrappedExecCommand(p.input) ? 'deferred' : 'other';
  }
}

/** Resolve a custom tool output against the rollout itself. Outputs can land
 * in a later incremental drain than their calls, so the byte offset alone is
 * insufficient; a backward chunk scan keeps the parser stateless without
 * loading an arbitrarily large rollout into memory. */
function precedingToolCall(
  path: string,
  beforeOffset: number,
  lowerBoundOffset: number,
  callId: string,
): CodexToolKind | undefined {
  if (beforeOffset <= lowerBoundOffset || !callId) return undefined;
  const opened = openRegularRolloutFd(path, false);
  if (!opened) return undefined;
  const endOffset = Math.min(beforeOffset, opened.stat.size);
  if (endOffset <= lowerBoundOffset) {
    try { closeSync(opened.fd); } catch { /* already closed */ }
    return undefined;
  }
  const rawFloor = lowerBoundOffset > 0 ? lowerBoundOffset - 1 : 0;
  const floor = Math.max(rawFloor, endOffset - CODEX_RUNTIME_SCAN_MAX_BYTES);
  const callIdNeedle = Buffer.from(JSON.stringify(callId).slice(1, -1));
  let found: CodexToolKind | undefined;
  try {
    scanJsonlBackwardFd(opened.fd, {
      endOffset,
      floor,
      dropPartialAtFloor: true,
      onLine: (line, offset) => {
        if (offset < lowerBoundOffset) return true;
        if (!line.includes(callIdNeedle)) return false;
        let obj: any;
        try { obj = JSON.parse(line.toString('utf8')); } catch { return false; }
        const p = obj?.payload;
        if (obj?.type === 'response_item' && p?.call_id === callId) {
          found = codexToolKind(p);
          return found !== undefined;
        }
        return false;
      },
    });
  } catch {
    return undefined;
  } finally {
    try { closeSync(opened.fd); } catch { /* already closed */ }
  }
  return found;
}

function isWrappedCommand(call: WrappedToolCall): boolean {
  return call.name === 'exec_command' || call.name === 'write_stdin'
    || call.name === 'shell' || call.name === 'shell_command';
}

interface WrappedToolCall {
  name: string;
  args: string;
  source: string;
  index: number;
}

/** Extract direct `tools.foo(...)` calls from an exec wrapper without
 * evaluating its JavaScript. Balancing parentheses keeps object literals,
 * strings and template literals intact for command identity matching. */
function wrappedToolCalls(input: string): WrappedToolCall[] {
  const calls: WrappedToolCall[] = [];
  let quote: '"' | "'" | '`' | undefined;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let cursor = 0; cursor < input.length; cursor++) {
    const char = input[cursor]!;
    const next = input[cursor + 1];
    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        cursor++;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '/' && next === '/') {
      lineComment = true;
      cursor++;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      cursor++;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (!input.startsWith('tools.', cursor)
      || (cursor > 0 && /[\w$]/.test(input[cursor - 1]!))) continue;
    let nameEnd = cursor + 'tools.'.length;
    while (nameEnd < input.length && /[\w$]/.test(input[nameEnd]!)) nameEnd++;
    const name = input.slice(cursor + 'tools.'.length, nameEnd);
    if (!name || !/[A-Za-z_$]/.test(name[0]!)) continue;
    let open = nameEnd;
    while (open < input.length && /\s/.test(input[open]!)) open++;
    if (input[open] !== '(') continue;
    let depth = 0;
    let innerQuote: '"' | "'" | '`' | undefined;
    let innerEscaped = false;
    let innerLineComment = false;
    let innerBlockComment = false;
    let end = -1;
    for (let i = open; i < input.length; i++) {
      const innerChar = input[i]!;
      const innerNext = input[i + 1];
      if (innerLineComment) {
        if (innerChar === '\n') innerLineComment = false;
        continue;
      }
      if (innerBlockComment) {
        if (innerChar === '*' && innerNext === '/') {
          innerBlockComment = false;
          i++;
        }
        continue;
      }
      if (innerQuote) {
        if (innerEscaped) {
          innerEscaped = false;
        } else if (innerChar === '\\') {
          innerEscaped = true;
        } else if (innerChar === innerQuote) {
          innerQuote = undefined;
        }
        continue;
      }
      if (innerChar === '/' && innerNext === '/') {
        innerLineComment = true;
        i++;
      } else if (innerChar === '/' && innerNext === '*') {
        innerBlockComment = true;
        i++;
      } else if (innerChar === '"' || innerChar === "'" || innerChar === '`') {
        innerQuote = innerChar;
      } else if (innerChar === '(') {
        depth++;
      } else if (innerChar === ')' && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end === -1) break;
    calls.push({
      name,
      args: input.slice(open + 1, end),
      source: input.slice(cursor, end + 1),
      index: calls.length,
    });
    cursor = end;
  }
  return calls;
}

function hasWrappedExecCommand(input: string): boolean {
  return wrappedToolCalls(input).some(isWrappedCommand);
}

function nativeCommandCandidates(item: any): string[] {
  const candidates: string[] = [];
  for (const parsed of Array.isArray(item?.parsed_cmd) ? item.parsed_cmd : []) {
    if (typeof parsed?.cmd === 'string' && parsed.cmd) candidates.push(parsed.cmd);
  }
  if (Array.isArray(item?.command)) {
    const script = [...item.command].reverse().find((part): part is string => typeof part === 'string' && part.length > 0);
    if (script) candidates.push(script);
  }
  return [...new Set(candidates)];
}

function commandTemplateMatches(input: string, command: string): boolean {
  const templateStart = /\bcmd\s*:\s*`/g;
  let match: RegExpExecArray | null;
  while ((match = templateStart.exec(input)) !== null) {
    let end = match.index + match[0].length;
    let escaped = false;
    for (; end < input.length; end++) {
      const char = input[end]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '`') break;
    }
    const template = input.slice(match.index + match[0].length, end);
    const chunks = template.split(/\$\{[^}]*\}/g).filter(chunk => chunk.length >= 3);
    let cursor = 0;
    let matched = chunks.length > 0;
    for (const chunk of chunks) {
      const index = command.indexOf(chunk, cursor);
      if (index === -1) {
        matched = false;
        break;
      }
      cursor = index + chunk.length;
    }
    if (matched) return true;
    templateStart.lastIndex = end + 1;
  }
  return false;
}

function wrapperContainsCommand(input: string, command: string): boolean {
  if (input.includes(command)) return true;
  try {
    if (input.includes(JSON.stringify(command).slice(1, -1))) return true;
  } catch {
    // Fall through to the shell-token normalisation below.
  }
  const withoutTokenQuotes = command.replace(/(['"])([^\s'"]+)\1/g, '$2');
  return (withoutTokenQuotes !== command && input.includes(withoutTokenQuotes))
    || commandTemplateMatches(input, command);
}

/** Reconstruct the current turn only when it ends. The live reader defers
 * outer exec wrappers so native CommandExecution can replace only the exact
 * exec_command it represents. Non-command tools and unmatched commands are
 * restored at the terminal boundary. */
type TerminalExecEntry =
  | {
    kind: 'call';
    id: string;
    name: 'exec' | 'exec_command';
    input: string;
  }
  | {
    kind: 'output';
    callId: string;
    offset: number;
    timestampMs: number;
    outputPreview: string;
    exitCode?: number;
    rawId: string;
  }
  | {
    kind: 'native_command';
    id?: string;
    candidates: string[];
    failed: boolean;
  };

interface DeferredCall {
  id: string;
  name: 'exec' | 'exec_command';
  input: string;
  outputPreview?: string;
  exitCode?: number;
  outputOffset?: number;
  outputTimestampMs?: number;
  outputRawId?: string;
}

function isTerminalExecRelevantLine(line: Buffer): boolean {
  if (line.includes(CUSTOM_TOOL_CALL_MARKER)
    || line.includes(CUSTOM_TOOL_CALL_OUTPUT_MARKER)
    || line.includes(FUNCTION_CALL_MARKER)
    || line.includes(FUNCTION_CALL_OUTPUT_MARKER)) {
    return true;
  }
  return line.includes(ITEM_COMPLETED_MARKER) && line.includes(COMMAND_EXECUTION_MARKER);
}

function terminalExecFallbacks(
  path: string,
  beforeOffset: number,
  turnStartOffset: number,
  knownRelevant?: TerminalExecEntry[],
): CodexBridgeEvent[] {
  const relevant: TerminalExecEntry[] = knownRelevant ?? [];
  if (!knownRelevant) {
    if (beforeOffset <= turnStartOffset) return [];
    const opened = openRegularRolloutFd(path, false);
    if (!opened) return [];
    try {
      const endOffset = Math.min(beforeOffset, opened.stat.size);
      if (endOffset <= turnStartOffset) return [];
      const rawFloor = turnStartOffset > 0 ? turnStartOffset - 1 : 0;
      const floor = Math.max(rawFloor, endOffset - CODEX_RUNTIME_SCAN_MAX_BYTES);
      scanJsonlBackwardFd(opened.fd, {
        endOffset,
        floor,
        dropPartialAtFloor: true,
        onLine: (line, offset) => {
          if (offset < turnStartOffset) return true;
          if (!isTerminalExecRelevantLine(line)) return false;
          let obj: any;
          try { obj = JSON.parse(line.toString('utf8')); } catch { return false; }
          const p = obj?.payload;
          if (!p || typeof p !== 'object') return false;
          if (obj.type === 'response_item') {
            if (p.type === 'custom_tool_call' && p.name === 'exec'
              && typeof p.call_id === 'string' && p.call_id
              && typeof p.input === 'string' && hasWrappedExecCommand(p.input)) {
              relevant.push({ kind: 'call', id: p.call_id, name: 'exec', input: p.input });
            } else if (p.type === 'function_call' && p.name === 'exec_command'
              && typeof p.call_id === 'string' && p.call_id) {
              relevant.push({
                kind: 'call',
                id: p.call_id,
                name: 'exec_command',
                input: typeof p.arguments === 'string' ? p.arguments : '',
              });
            } else if ((p.type === 'custom_tool_call_output' || p.type === 'function_call_output')
              && typeof p.call_id === 'string' && p.call_id) {
              const output = codexToolOutput(p.output);
              const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
              relevant.push({
                kind: 'output',
                callId: p.call_id,
                offset,
                timestampMs: Number.isFinite(ts) ? ts : Date.now(),
                outputPreview: commandPreview(output.text, output.cotExitCode),
                ...(output.cotExitCode !== undefined ? { exitCode: output.cotExitCode } : {}),
                rawId: codexRolloutLineId(line),
              });
            }
          } else if (obj.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'CommandExecution') {
            relevant.push({
              kind: 'native_command',
              id: typeof p.item.id === 'string' ? p.item.id : undefined,
              candidates: nativeCommandCandidates(p.item),
              failed: Number.isSafeInteger(p.item.exit_code) && p.item.exit_code !== 0,
            });
          }
          return false;
        },
      });
    } catch {
      return [];
    } finally {
      try { closeSync(opened.fd); } catch { /* already closed */ }
    }
  }

  const calls: DeferredCall[] = [];
  const callsById = new Map<string, DeferredCall>();
  const nativeCommands: Array<{ id?: string; candidates: string[]; failed: boolean }> = [];
  const orderedRelevant = knownRelevant ? relevant : relevant.reverse();
  for (const entry of orderedRelevant) {
    if (entry.kind === 'call') {
      const call: DeferredCall = { id: entry.id, name: entry.name, input: entry.input };
      calls.push(call);
      if (!callsById.has(call.id)) callsById.set(call.id, call);
    } else if (entry.kind === 'output') {
      const call = callsById.get(entry.callId);
      if (call) {
        call.outputPreview = entry.outputPreview;
        call.exitCode = entry.exitCode;
        call.outputOffset = entry.offset;
        call.outputTimestampMs = entry.timestampMs;
        call.outputRawId = entry.rawId;
      }
    } else {
      nativeCommands.push({ id: entry.id, candidates: entry.candidates, failed: entry.failed });
    }
  }
  return calls.flatMap(call => {
    if (call.outputOffset === undefined) return [];
    const innerCalls = call.name === 'exec_command'
      ? [{ name: 'exec_command', args: call.input, source: call.input, index: 0 }]
      : wrappedToolCalls(call.input);
    const availableNative = new Set(nativeCommands.map((_, index) => index));
    let matchedNativeFailure = false;
    const preserved = innerCalls.filter(inner => {
      if (inner.name !== 'exec_command') return true;
      const nativeIndex = nativeCommands.findIndex((native, index) => availableNative.has(index) && (
        native.id === call.id
        || native.candidates.some(command => wrapperContainsCommand(inner.source, command))
      ));
      if (nativeIndex === -1) return true;
      matchedNativeFailure ||= nativeCommands[nativeIndex].failed;
      availableNative.delete(nativeIndex);
      return false;
    });
    if (preserved.length === 0) return [];
    // Keep stdin as a separate tool even when alone: the outer script contains keystrokes.
    const preserveOuterShape = call.name === 'exec' && innerCalls.length === 1 && innerCalls[0].name !== 'write_stdin';
    // A single wrapper status cannot identify which of several commands failed.
    // Collapse only those commands at the first one's position, without the script.
    const commands = preserved.filter(isWrappedCommand);
    const aggregate = call.exitCode !== undefined && commands.length > 1;
    const toolCalls = preserved.flatMap(inner => {
      if (aggregate && isWrappedCommand(inner)) {
        return inner === commands[0] ? [toolCallEntry(call.id, call.name, '', '')] : [];
      }
      const id = preserved.length === 1 ? call.id : `${call.id}:${inner.index}`;
      const name = preserveOuterShape ? call.name : inner.name;
      const args = preserveOuterShape ? call.input : inner.args;
      return toolCallEntry(id, name, args, subjectFromArgsString(args));
    });
    // A failed native command already accounts for the wrapper failure.
    // Neither its diagnostic nor its status proves that a sibling also failed.
    const outputIndex = call.exitCode === undefined ? toolCalls.length - 1
      : matchedNativeFailure && call.exitCode !== 0 ? -1 : preserved.findIndex(isWrappedCommand);
    const cotEntries: CodexCotEntry[] = toolCalls.flatMap((toolCall, index) => [
      toolCall,
      {
        kind: 'tool_result' as const,
        id: toolCall.id,
        result: index === outputIndex
          ? (call.outputPreview ?? '')
          : '',
      },
    ]);
    return [{
      uuid: `${path}:${call.outputOffset}`, rawId: call.outputRawId, timestampMs: call.outputTimestampMs ?? Date.now(),
      kind: 'cot' as const, text: '', cotEntries, toolCompletion: true as const,
      ...(call.exitCode === undefined || outputIndex < 0 ? {} : { cotExitCode: toolCalls.length === 1 ? call.exitCode
        : { [toolCalls[outputIndex].id]: call.exitCode } }),
    }];
  });
}

function codexTaskComplete(obj: any): { turnId: string; text: string } | undefined {
  const p = obj?.payload;
  if (obj?.type !== 'event_msg' || p?.type !== 'task_complete'
    || typeof p.turn_id !== 'string' || !p.turn_id) return undefined;
  return { turnId: p.turn_id, text: typeof p.last_agent_message === 'string' ? p.last_agent_message : '' };
}

/** The app-server's turn/completed notification omits last_agent_message.
 * Read only the matching terminal, even when another turn has already started. */
export function readCodexTurnFinal(path: string, turnId: string): string | undefined {
  const opened = openRegularRolloutFd(path, false);
  if (!opened) return undefined;
  const endOffset = opened.stat.size;
  if (endOffset <= 0) {
    try { closeSync(opened.fd); } catch { /* already closed */ }
    return undefined;
  }
  let answer: string | undefined;
  try {
    scanJsonlBackwardFd(opened.fd, {
      endOffset,
      floor: Math.max(0, endOffset - CODEX_RUNTIME_SCAN_MAX_BYTES),
      dropPartialAtFloor: true,
      onLine: (line, start) => {
        // Match the CLI drainer: a record is complete only after its newline.
        if (start + line.length === endOffset || !line.includes(TASK_COMPLETE_MARKER)) return false;
        let obj: any;
        try { obj = JSON.parse(line.toString('utf8')); } catch { return false; }
        const terminal = codexTaskComplete(obj);
        if (terminal?.turnId !== turnId) return false;
        if (obj.payload.error == null) answer = terminal.text;
        return true;
      },
    });
  } catch { return undefined; }
  finally {
    try { closeSync(opened.fd); } catch { /* already closed */ }
  }
  return answer;
}

/** Increment-read the rollout from `fromOffset`. Mirrors the byte-offset
 *  contract of claude-transcript.drainTranscript so callers can swap them
 *  out and reuse the existing fs.watch / poll wakeup machinery. */
export function drainCodexRollout(
  path: string,
  fromOffset: number,
  previousState?: CodexDrainState,
): CodexDrainResult {
  // Truncated/rotated jsonl (size < fromOffset) re-reads from the top. Codex
  // doesn't normally rewrite rollouts, but mirror Claude's defensive handling.
  const step = beginJsonlDrain(path, fromOffset);
  if (step.kind === 'skip') return { events: [], newOffset: step.newOffset, pendingTail: '' };
  const start = step.start;
  const reusableState = !step.reset && previousState?.nextOffset === start
    && previousState.turnStartOffset >= 0
    && previousState.turnStartOffset <= start
    && (previousState.sourcePath === undefined || previousState.sourcePath === path)
    ? previousState
    : undefined;
  if (step.kind === 'idle') {
    return { events: [], newOffset: start, pendingTail: '', state: reusableState };
  }
  const { completeText, pendingTail, newOffset } = step.window;

  const events: CodexBridgeEvent[] = [];
  const spawnedSubagents: CodexSpawnedSubagent[] = [];
  let latestGoal: NativeGoalState | null | undefined;
  let latestThreadSettings: CodexThreadSettings | undefined;
  let latestReasoningSelection: AppliedReasoningSelection | undefined;
  let latestModel: string | undefined;
  let latestReasoningEffort: string | undefined;
  // Remember both deferred and ordinary calls seen in this drain. A plain
  // deferred-id set cannot distinguish an ordinary call from a call that
  // landed in an earlier incremental chunk, which forced every ordinary
  // output through a synchronous backward file scan.
  const toolKinds = new Map<string, CodexToolKind>();
  // Most live drains only consume newly appended lines in the current turn.
  // Reuse the worker-carried lower bound across ticks, or resolve it lazily
  // once when a cross-drain lookup / terminal fallback first needs it.
  let turnStartOffset: number | undefined = start === 0
    ? 0
    : reusableState?.turnStartOffset;
  let turnFullyCovered = turnStartOffset === start;
  const resolveTurnStartOffset = (): number => {
    turnStartOffset ??= precedingTurnStartOffset(path, start);
    return turnStartOffset;
  };
  const turnExecEntries: TerminalExecEntry[] = [];
  const deferredCallIds = new Set<string>();
  let activeNativeTurnId = reusableState?.activeNativeTurnId;
  let activeTurnRuntime = reusableState?.activeTurnRuntime;
  let nativeContextKnown = start === 0 || reusableState?.activeNativeTurnId !== undefined;
  let sourceSessionId = reusableState?.sourceSessionId;
  // Walk lines with their byte offsets so synthetic uuids are stable across
  // re-drains.
  for (const { line, lineStart, lineEnd } of iterateJsonlLines(completeText, start)) {
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    const settings = codexThreadSettingsFromEvent(obj);
    if (settings) {
      latestThreadSettings = settings;
      latestReasoningSelection = appliedReasoningSelectionFromRecord(obj) ?? latestReasoningSelection;
      continue;
    }
    // turn_context carries the executor model/effort on every turn (latest-wins,
    // since Codex can change them independently). Published via the same
    // active_runtime channel TRAE uses.
    const runtime = runtimeFromTurnContext(obj);
    if (runtime) {
      if (runtime.model) latestModel = runtime.model;
      if (runtime.reasoningEffort) latestReasoningEffort = runtime.reasoningEffort;
      const turnId = obj.payload.turn_id;
      if (typeof turnId === 'string' && turnId) {
        activeTurnRuntime = { ...runtime, turnId };
        resolveTurnStartOffset();
      }
      continue;
    }
    const p = obj?.payload;
    if (!p || typeof p !== 'object') continue;
    if (obj.type === 'session_meta' && typeof p.id === 'string' && p.id) sourceSessionId = p.id;
    const goal = nativeGoalFromEvent(obj, sourceSessionId);
    if (goal !== undefined) latestGoal = goal;
    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
    const timestampMs = Number.isFinite(ts) ? ts : Date.now();
    let cachedLineId: string | undefined;
    const getLineId = (): string => (cachedLineId ??= codexRolloutLineId(line));
    const subagentThreadId = spawnedSubagentThreadId(obj);
    if (subagentThreadId) spawnedSubagents.push({ threadId: subagentThreadId, startedAtMs: timestampMs });
    // Codex can persist task_started well before the matching response_item
    // user record (AGENTS/environment scaffolding may be written in between).
    // Surface this authoritative lifecycle edge so the queue does not expire
    // a real running turn merely because fingerprint evidence is late.
    if (obj.type === 'event_msg'
      && p.type === 'task_started'
      && typeof p.turn_id === 'string'
      && p.turn_id.length > 0) {
      activeNativeTurnId = p.turn_id;
      nativeContextKnown = true;
      turnStartOffset ??= lineStart;
      if (!sourceSessionId && start > 0) {
        const header = rolloutHeaderCheck(path);
        if (header.verified && header.sid) sourceSessionId = header.sid;
      }
      events.push({
        uuid: `${path}:${lineStart}`,
        timestampMs,
        kind: 'turn_started',
        text: '',
        sourceTurnId: p.turn_id,
        ...(sourceSessionId ? { sourceSessionId } : {}),
        rawId: getLineId(),
      });
      continue;
    }
    if (turnFullyCovered) {
      if (obj.type === 'response_item') {
        if (p.type === 'custom_tool_call' && p.name === 'exec'
          && typeof p.call_id === 'string' && p.call_id
          && typeof p.input === 'string' && hasWrappedExecCommand(p.input)) {
          turnExecEntries.push({ kind: 'call', id: p.call_id, name: 'exec', input: p.input });
          deferredCallIds.add(p.call_id);
        } else if (p.type === 'function_call' && p.name === 'exec_command'
          && typeof p.call_id === 'string' && p.call_id) {
          turnExecEntries.push({
            kind: 'call',
            id: p.call_id,
            name: 'exec_command',
            input: typeof p.arguments === 'string' ? p.arguments : '',
          });
          deferredCallIds.add(p.call_id);
        } else if ((p.type === 'custom_tool_call_output' || p.type === 'function_call_output')
          && typeof p.call_id === 'string' && deferredCallIds.has(p.call_id)) {
          const output = codexToolOutput(p.output);
          turnExecEntries.push({
            kind: 'output',
            callId: p.call_id,
            offset: lineStart,
            timestampMs,
            outputPreview: commandPreview(output.text, output.cotExitCode),
            ...(output.cotExitCode !== undefined ? { exitCode: output.cotExitCode } : {}),
            rawId: getLineId(),
          });
        }
      } else if (obj.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'CommandExecution') {
        turnExecEntries.push({
          kind: 'native_command',
          id: typeof p.item.id === 'string' ? p.item.id : undefined,
          candidates: nativeCommandCandidates(p.item),
          failed: Number.isSafeInteger(p.item.exit_code) && p.item.exit_code !== 0,
        });
      }
    }
    // User turn-start: response_item message role=user. Stable across every
    // codex version, and the ONLY event the RPC rollout-match probe reads
    // (codex-rpc-lifecycle.rolloutUserTurnMatches), so it must stay a
    // response_item user message.
    if (obj.type === 'response_item' && p.type === 'message' && p.role === 'user') {
      const text = joinTextBlocks(p.content, 'input_text');
      if (!text) continue;
      if (isCodexEnvironmentUpdate(p.internal_chat_message_metadata_passthrough, text)) continue;
      if (!nativeContextKnown) {
        const native = precedingNativeTurn(path, start);
        activeNativeTurnId = native?.turnId;
        // Keep the proof in incremental cursor state even when this cold
        // range contains only user records and no terminal/tool output.
        if (native) turnStartOffset ??= native.offset;
        nativeContextKnown = true;
      }
      if (activeNativeTurnId && !sourceSessionId && start > 0) {
        const header = rolloutHeaderCheck(path);
        if (header.verified && header.sid) sourceSessionId = header.sid;
      }
      const lineId = getLineId();
      events.push({ uuid: `${path}:${lineStart}`, rawId: lineId, timestampMs, kind: 'user', text,
        ...(activeNativeTurnId ? { sourceTurnId: activeNativeTurnId, sourceMessageId: lineId } : {}),
        ...(sourceSessionId ? { sourceSessionId } : {}),
      });
      continue;
    }
    // Mid-turn thinking timeline: reasoning summaries and tool calls/outputs
    // become cosmetic 'cot' events. The queue attributes them to the
    // collecting turn for the native CoT message; they never start or close
    // a turn (the boundaries above/below stay authoritative).
    if (obj.type === 'response_item') {
      // Assistant messages: the final answer is still taken from task_complete
      // (see below); this only exposes what the model said mid-turn.
      if (p.type === 'message' && p.role === 'assistant') {
        const message = joinTextBlocks(p.content, 'output_text');
        if (message.trim()) {
          events.push({ uuid: `${path}:${lineStart}`, rawId: getLineId(), timestampMs, kind: 'cot', text: '', cotEntries: [], assistantMessage: message });
        }
        continue;
      }
      let shell = false;
      if (typeof p.call_id === 'string' && p.call_id) {
        const kind = codexToolKind(p);
        if (kind) {
          toolKinds.set(p.call_id, kind);
          if (kind === 'deferred') {
            events.push({ uuid: `${path}:${lineStart}`, rawId: getLineId(), timestampMs, kind: 'cot', text: '', cotEntries: [], toolCallBoundary: true });
            continue;
          }
        } else if (p.type === 'custom_tool_call_output' || p.type === 'function_call_output') {
          const source = toolKinds.get(p.call_id) ?? precedingToolCall(path, lineStart, resolveTurnStartOffset(), p.call_id);
          toolKinds.delete(p.call_id);
          if (source === 'deferred') continue;
          shell = source === 'shell';
        }
      }
      const record = codexCotRecord(p, shell);
      if (record.cotEntries.length > 0) {
        events.push({ uuid: `${path}:${lineStart}`, rawId: getLineId(), timestampMs, kind: 'cot', text: '', ...record });
        continue;
      }
    }
    // A non-blocking question is a completed async AgentMessage. It is not a
    // turn boundary and not cosmetic CoT: surface it as its own event so the
    // worker can card it without touching the queue's turn attribution.
    if (obj.type === 'event_msg' && p.type === 'item_completed') {
      const asyncQuestion = codexAsyncQuestionRecord(p);
      if (asyncQuestion) {
        events.push({ uuid: `${path}:${lineStart}`, rawId: getLineId(), timestampMs, kind: 'async_question', text: '', asyncQuestion });
        continue;
      }
    }
    if (obj.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'CommandExecution') {
      const item = p.item;
      const command = Array.isArray(item.command) ? item.command : [];
      const subject = nativeCommandCandidates(item)[0] ?? '';
      let args = '';
      try { args = command.length > 0 ? JSON.stringify({ command }) : ''; } catch { /* ignore malformed command */ }
      const id = typeof item.id === 'string' && item.id ? item.id : `${path}:${lineStart}:command`;
      const cotEntries: CodexCotEntry[] = [toolCallEntry(id, 'shell', args, subject)];
      const formatted = typeof item.formatted_output === 'string' ? item.formatted_output : '';
      const aggregated = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      const streams = [item.stdout, item.stderr]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join('\n');
      const output = formatted || aggregated || streams;
      cotEntries.push({ kind: 'tool_result', id, result: commandPreview(output, item.exit_code) });
      events.push({ uuid: `${path}:${lineStart}`, rawId: getLineId(), timestampMs, kind: 'cot', text: '', cotEntries, toolCompletion: true,
        ...(Number.isSafeInteger(item.exit_code) ? { cotExitCode: item.exit_code } : {}) });
      continue;
    }
    // A terminal without native identity cannot safely settle a queued turn.
    // It still ends the parser's attribution evidence, matching cold seeks:
    // later id-less inputs must not borrow the preceding execution's receipt.
    if (obj.type === 'event_msg'
      && (p.type === 'task_complete' || p.type === 'turn_aborted')
      && (typeof p.turn_id !== 'string' || p.turn_id.length === 0)) {
      activeNativeTurnId = undefined;
      activeTurnRuntime = undefined;
      nativeContextKnown = true;
      turnStartOffset = lineEnd;
      turnFullyCovered = true;
      turnExecEntries.length = 0;
      deferredCallIds.clear();
      toolKinds.clear();
      continue;
    }
    // Turn terminal: event_msg `task_complete` carries the final visible text
    // in `last_agent_message` (may be empty) and fires exactly ONCE per turn.
    // This is the SOLE assistant_final source. Codex assistant `response_item`
    // messages are NOT a safe boundary: the `phase:'final_answer'` marker was
    // dropped (>=0.146), and mid-turn assistant messages are byte-identical to
    // the final one (both phase:undefined) — keying on them would close a turn
    // on the first mid-turn preamble and truncate/duplicate. Taking only
    // task_complete also dedups codex's triple representation of one answer
    // (event_msg agent_message / response_item message / event_msg
    // task_complete). Mirrors the traex reader. See file header.
    const terminal = codexTaskComplete(obj);
    if (terminal) {
      const failed = p.error !== null && p.error !== undefined;
      const replyRuntime = activeTurnRuntime?.turnId === p.turn_id ? activeTurnRuntime : undefined;
      const failureLimitKind = failed ? codexRolloutLimitKind(p.error) : undefined;
      const terminalTurnStart = turnFullyCovered
        ? (turnStartOffset ?? start)
        : resolveTurnStartOffset();
      events.push(...terminalExecFallbacks(
        path,
        lineStart,
        terminalTurnStart,
        turnFullyCovered ? turnExecEntries : undefined,
      ));
      events.push({
        uuid: `${path}:${lineStart}`,
        rawId: getLineId(),
        timestampMs,
        kind: 'assistant_final',
        text: terminal.text,
        ...(replyRuntime?.model ? { replyModel: replyRuntime.model } : {}),
        ...(replyRuntime?.reasoningEffort ? { replyReasoningEffort: replyRuntime.reasoningEffort } : {}),
        ...(failed ? {
          terminalStatus: 'failed' as const,
          terminalErrorCode: codexRolloutFailureCode(p.error),
          terminalErrorSummary: safeFailureSummary(p.error),
          ...(failureLimitKind ? { terminalLimitKind: failureLimitKind } : {}),
        } : {}),
        sourceTurnId: terminal.turnId,
        ...(sourceSessionId ? { sourceSessionId } : {}),
      });
      activeNativeTurnId = undefined;
      activeTurnRuntime = undefined;
      nativeContextKnown = true;
      turnStartOffset = lineEnd;
      turnFullyCovered = true;
      turnExecEntries.length = 0;
      deferredCallIds.clear();
      toolKinds.clear();
      continue;
    }
    // A cancelled turn writes `turn_aborted` (turn_id, reason) and NO
    // task_complete. Side effects may already have run, so release the durable
    // delivery as `ambiguous` rather than wedge the turn as running forever.
    if (obj.type === 'event_msg'
      && p.type === 'turn_aborted'
      && typeof p.turn_id === 'string'
      && p.turn_id.length > 0) {
      const terminalTurnStart = turnFullyCovered
        ? (turnStartOffset ?? start)
        : resolveTurnStartOffset();
      events.push(...terminalExecFallbacks(
        path,
        lineStart,
        terminalTurnStart,
        turnFullyCovered ? turnExecEntries : undefined,
      ));
      events.push({
        uuid: `${path}:${lineStart}`,
        rawId: getLineId(),
        timestampMs,
        kind: 'assistant_final',
        text: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: codexAbortErrorCode(p.reason),
        sourceTurnId: p.turn_id,
        ...(sourceSessionId ? { sourceSessionId } : {}),
      });
      activeNativeTurnId = undefined;
      activeTurnRuntime = undefined;
      nativeContextKnown = true;
      turnStartOffset = lineEnd;
      turnFullyCovered = true;
      turnExecEntries.length = 0;
      deferredCallIds.clear();
      toolKinds.clear();
      continue;
    }
    // Everything else is skipped: role=developer/system instructions and
    // every assistant `response_item` message (mid-turn OR final) — the turn
    // boundary comes only from task_complete. Reasoning / tool calls surface
    // as cosmetic 'cot' events above, never as boundaries.
  }
  return {
    events,
    newOffset,
    pendingTail,
    latestThreadSettings,
    ...(latestReasoningSelection ? { latestReasoningSelection } : {}),
    latestModel,
    latestReasoningEffort,
    ...(latestGoal !== undefined ? { latestGoal } : {}),
    ...(spawnedSubagents.length > 0 ? { spawnedSubagents } : {}),
    ...(turnStartOffset !== undefined ? {
      state: { nextOffset: newOffset, turnStartOffset,
        ...(activeNativeTurnId ? { activeNativeTurnId } : {}),
        ...(activeTurnRuntime ? { activeTurnRuntime } : {}),
        ...(sourceSessionId ? { sourceSessionId } : {}),
        ...(activeNativeTurnId || activeTurnRuntime || sourceSessionId ? { sourcePath: path } : {}),
      },
    } : {}),
  };
}

function codexThreadSettingsFromEvent(obj: any): CodexThreadSettings | undefined {
  if (obj?.type !== 'event_msg' || obj.payload?.type !== 'thread_settings_applied') return undefined;
  const raw = obj.payload.thread_settings;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  // Codex omits service_tier when /fast is disabled; that is an applied
  // default-tier snapshot, not a malformed settings record.
  const rawServiceTier = raw.service_tier;
  const serviceTier = rawServiceTier === undefined || rawServiceTier === ''
    ? 'default'
    : rawServiceTier;
  if (typeof serviceTier !== 'string') return undefined;
  const model = typeof raw?.model === 'string' && raw.model ? raw.model : undefined;
  // Effort follows in-session changes made through Codex's own model controls.
  // Codex records it both at the top level and under collaboration_mode.settings;
  // take the top-level value first, matching the model precedence above.
  const rawEffort = raw?.reasoning_effort
    ?? raw?.collaboration_mode?.settings?.reasoning_effort;
  const reasoningEffort = typeof rawEffort === 'string' && rawEffort.trim()
    ? rawEffort.trim()
    : undefined;
  return {
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    serviceTier,
  };
}

/**
 * One-shot bootstrap for an existing rollout. Reads backwards in fixed-size
 * chunks and stops at the newest settings record, keeping memory bounded even
 * for long sessions. Live changes use `drainCodexRollout`'s byte offset and do
 * not call this function.
 */
export function scanCodexThreadSettings(
  path: string,
  opts: { chunkBytes?: number } = {},
): CodexThreadSettings | undefined {
  if (!path) return undefined;
  const opened = openRegularRolloutFd(path, false);
  if (!opened) return undefined;
  const size = opened.stat.size;
  if (size === 0) {
    try { closeSync(opened.fd); } catch { /* already closed */ }
    return undefined;
  }
  const chunkBytes = Math.max(1024, opts.chunkBytes ?? 64 * 1024);
  let settings: CodexThreadSettings | undefined;
  try {
    scanJsonlBackwardFd(opened.fd, {
      endOffset: size,
      floor: Math.max(0, size - CODEX_RUNTIME_SCAN_MAX_BYTES),
      dropPartialAtFloor: true,
      chunkBytes,
      onLine: (lineBytes, lineStart) => {
        // Ignore a trailing partial record without a terminating newline.
        if (lineStart + lineBytes.length === size) return false;
        if (!lineBytes.includes(THREAD_SETTINGS_APPLIED_MARKER)) return false;
        let obj: any;
        try { obj = JSON.parse(lineBytes.toString('utf8')); } catch { return false; }
        settings = codexThreadSettingsFromEvent(obj);
        return settings !== undefined;
      },
    });
  } catch {
    return undefined;
  } finally {
    try { closeSync(opened.fd); } catch { /* already closed */ }
  }
  return settings;
}

/** One-shot bootstrap of the current runtime (model / reasoning effort) from
 *  `turn_context` records, for attach/restore paths that cursor straight to
 *  the tail without draining history. Scans BACKWARD in fixed-size chunks and
 *  stops once both fields resolve — the newest `turn_context` sits near the
 *  tail. `scanMaxBytes` bounds the pathological missing-field case. A
 *  non-newline-terminated trailing partial is excluded via baselineJsonlCursor
 *  so a crash mid-write cannot surface a half-written record. Shared by the
 *  Codex and TRAE readers (same rollout record shape). */
export function readLatestRolloutRuntime(path: string, scanMaxBytes: number): RolloutRuntimeSnapshot {
  if (!path || !existsSync(path)) return {};
  let completeEnd: number;
  try { completeEnd = baselineJsonlCursor(path).newOffset; } catch { return {}; }
  if (completeEnd <= 0) return {};

  let latestModel: string | undefined;
  let latestReasoningEffort: string | undefined;
  const emit = (): RolloutRuntimeSnapshot => ({
    ...(latestModel ? { model: latestModel } : {}),
    ...(latestReasoningEffort ? { reasoningEffort: latestReasoningEffort } : {}),
  });
  // Backward scan keeps the first (newest) value seen for each field; returns
  // true once both are known so the scan can stop early.
  const consider = (line: string): boolean => {
    if (!line.trim()) return false;
    let runtime: RolloutRuntimeSnapshot | undefined;
    try { runtime = runtimeFromTurnContext(JSON.parse(line)); } catch { return false; }
    if (latestModel === undefined && runtime?.model) latestModel = runtime.model;
    if (latestReasoningEffort === undefined && runtime?.reasoningEffort) {
      latestReasoningEffort = runtime.reasoningEffort;
    }
    return latestModel !== undefined && latestReasoningEffort !== undefined;
  };

  try {
    // The leading fragment at the byte-cap floor is a truncated historical
    // partial and is dropped; at true file start it is a complete record.
    scanJsonlBackward(path, {
      endOffset: completeEnd,
      floor: Math.max(0, completeEnd - scanMaxBytes),
      dropPartialAtFloor: true,
      onLine: (line) => consider(line.toString('utf8')),
    });
  } catch {
    return emit();
  }
  return emit();
}

export function readLatestCodexRuntime(path: string): RolloutRuntimeSnapshot {
  return readLatestRolloutRuntime(path, CODEX_RUNTIME_SCAN_MAX_BYTES);
}

/** Bounded tail read shared by the async-question recovery helpers. The
 *  records they need are written by the active turn, so a multi-megabyte
 *  rollout does not need a full scan. */
function readRolloutTail(path: string, maxBytes: number): string | undefined {
  if (!path || Number.isNaN(maxBytes) || maxBytes <= 0) return undefined;
  const boundedMaxBytes = Math.min(Math.floor(maxBytes), ROLLOUT_TAIL_MAX_BYTES);
  if (boundedMaxBytes <= 0) return undefined;
  const opened = openRegularRolloutFd(path, false);
  if (!opened) return undefined;
  try {
    const end = opened.stat.size;
    if (end <= 0) return undefined;
    const start = Math.max(0, end - boundedMaxBytes);
    if (end <= start) return undefined;
    const len = end - start;
    const buffer = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const read = readSync(opened.fd, buffer, offset, len - offset, start + offset);
      if (read <= 0) break;
      offset += read;
    }
    if (offset === 0) return undefined;
    let slice = buffer.subarray(0, offset);
    // Drop any incomplete trailing line at EOF.
    const lastNl = slice.lastIndexOf(0x0a);
    if (lastNl < 0) return undefined;
    slice = slice.subarray(0, lastNl + 1);
    // When the tail window starts mid-file, drop the leading partial line
    // (including any split multi-byte UTF-8 sequence) before decoding.
    if (start > 0) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl < 0 || firstNl === slice.length - 1) return undefined;
      slice = slice.subarray(firstNl + 1);
    }
    return slice.toString('utf8');
  } catch {
    return undefined;
  } finally {
    try { closeSync(opened.fd); } catch { /* already closed */ }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasBoundedItemId(text: string, itemId: string): boolean {
  const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(itemId)}(?![A-Za-z0-9_-])`);
  return re.test(text);
}

function matchesAsyncQuestionReplyItemId(text: string, itemId: string): boolean {
  const envelopeRe = /<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>/g;
  let parsedAnyEnvelope = false;
  let match: RegExpExecArray | null;
  while ((match = envelopeRe.exec(text)) !== null) {
    let entries: unknown;
    try { entries = JSON.parse(match[1]!.trim()); } catch { continue; }
    if (!Array.isArray(entries)) continue;
    parsedAnyEnvelope = true;
    for (const entry of entries) {
      const qid = entry && typeof entry === 'object' ? (entry as any).questionItemId : undefined;
      if (typeof qid !== 'string' || !qid) continue;
      if (qid === itemId) return true;
      try {
        const tuple = JSON.parse(qid);
        if (Array.isArray(tuple) && tuple.some(part => part === itemId)) return true;
      } catch {
        if (hasBoundedItemId(qid, itemId)) return true;
      }
    }
  }
  if (parsedAnyEnvelope) return false;
  return hasBoundedItemId(text, itemId);
}

/** Verify that a parsed rollout record is a genuine user message carrying an
 *  async-question reply for the exact `itemId` (no cross-line matching, no
 *  prefix collision like `q1` matching `q10`, and no non-user spoofing). */
function isAsyncQuestionReplyRecord(parsed: any, itemId: string): boolean {
  if (!itemId) return false;
  if (parsed?.type !== 'response_item') return false;
  const payload = parsed.payload;
  if (!payload || typeof payload !== 'object' || payload.type !== 'message' || payload.role !== 'user') {
    return false;
  }
  const text = joinTextBlocks(payload.content, 'input_text');
  if (!text || !text.includes('send_user_message_question_reply')) return false;
  return matchesAsyncQuestionReplyItemId(text, itemId);
}

/** Whether this rollout already carries the native reply envelope for the
 *  question. The reply is an ordinary user message written after the
 *  question, so a tail scan is sufficient. */
export function codexRolloutHasAsyncQuestionReply(
  path: string, itemId: string, maxBytes = 4 * 1024 * 1024,
): boolean {
  if (!itemId) return false;
  const text = readRolloutTail(path, maxBytes);
  if (!text || !text.includes('send_user_message_question_reply')) return false;
  for (const line of text.split('\n')) {
    if (!line.includes('send_user_message_question_reply')) continue;
    let parsed: any;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (isAsyncQuestionReplyRecord(parsed, itemId)) return true;
  }
  return false;
}

/** The latest async question in the rollout tail that has no reply envelope
 *  after it. A worker restart baselines the incremental drain at the end and
 *  never replays the question, so recovery asks this once. */
export function findPendingCodexAsyncQuestion(
  path: string, maxBytes = 8 * 1024 * 1024,
): CodexAsyncQuestionRecord | undefined {
  const text = readRolloutTail(path, maxBytes);
  if (!text) return undefined;
  let pending: CodexAsyncQuestionRecord | undefined;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (!line.includes('"item_completed"') && (!pending || !line.includes('send_user_message_question_reply'))) {
      continue;
    }
    let parsed: any;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (parsed?.type === 'event_msg' && parsed.payload?.type === 'item_completed') {
      const question = codexAsyncQuestionRecord(parsed.payload);
      if (question) { pending = question; continue; }
    }
    if (pending && isAsyncQuestionReplyRecord(parsed, pending.itemId)) {
      pending = undefined;
    }
  }
  return pending;
}

/** First occurrence of each async question in this drain, restricted to the
 *  session's own native thread. The caller owns `seen`, so a re-drained range
 *  cannot card the same item twice. */
export function selectNewCodexAsyncQuestions(
  events: ReadonlyArray<CodexBridgeEvent>,
  ownedThread: string | undefined,
  seen: Set<string>,
): CodexAsyncQuestionRecord[] {
  const selected: CodexAsyncQuestionRecord[] = [];
  for (const event of events) {
    if (event.kind !== 'async_question' || !event.asyncQuestion) continue;
    const question = event.asyncQuestion;
    if (seen.has(question.itemId)) continue;
    if (ownedThread && question.threadId && question.threadId !== ownedThread) continue;
    seen.add(question.itemId);
    selected.push(question);
  }
  return selected;
}
