// 会话任务进度旁路聚合（主步骤 + 跨话题派发子话题 + CLI 原生子会话 Subagent）。
//
// 设计边界：
//   1. 100% 旁路只读采集（增量 JSONL 游标 + 既有 dispatch 注册表索引读），不向 CLI 注入
//      任何额外提示词，不消耗额外模型 Token。
//   2. 默认关闭（false），支持「全局设置 → 飞书卡片」开关 +「单 Bot 配置」显式覆盖。
//   3. 仅当「本会话步骤数 >= N（默认 3）」或「存在 >= 1 个关联子话题 / 原生子会话」时才在
//      流式卡与统一回复卡内渲染，简单短问答零打扰。
import { closeSync, fstatSync, readdirSync, readSync, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { CliId } from '../adapters/cli/types.js';
import { buildDispatchTaskTree, type TaskTreeNodeState, type TaskTreeSessionRow } from '../core/dispatch-task-tree.js';
import { isNativeTopicId } from '../core/native-topic-id.js';
import type { DispatchRegistry } from '../core/dispatch-registry.js';
import { threadAppLink, type Brand } from '../im/lark/lark-hosts.js';
import { parseAntigravitySystemMessage } from './antigravity-transcript.js';
import { parseCodexSubagentActivity } from './codex-transcript.js';
import { CursorFooterRunTracker } from './cursor-footer-run.js';
import { DISPATCH_TASK_TREE_CARDS_FILE } from './dispatch-task-tree-card.js';
import { scanJsonlFromFd } from './jsonl-cursor.js';
import {
  lstatNoFollowUnderRoot,
  openSafeRegularFileFd,
  pathComponentsUnderRoot,
  readSafeBoundedFileSync,
  statSafeRegularFile,
} from './safe-transcript-open.js';
import { readSessionsByRoots } from './session-store.js';
import {
  readOpenTodosFromPath,
  readSessionOpenTodos,
  resolveTodoSessionTranscript,
  type OpenTodos,
  type TodoDialect,
} from './todo-state.js';
import {
  backgroundTaskDispatchAcks,
  backgroundTaskLaunches,
  eventTimeMs,
  isClaudeApiRequestBlob,
  parseAnyTaskNotification,
} from './claude-transcript.js';

export const DEFAULT_TASK_PROGRESS_MIN_STEPS = 3;
export const MIN_TASK_PROGRESS_STEPS = 2;
export const MAX_TASK_PROGRESS_STEPS = 10;

export interface TaskProgressConfigLike {
  taskProgressInCard?: boolean;
  taskProgressMinSteps?: number;
}

export interface ResolvedTaskProgressConfig {
  enabled: boolean;
  minSteps: number;
}

export function normalizeTaskProgressMinSteps(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  if (value < MIN_TASK_PROGRESS_STEPS || value > MAX_TASK_PROGRESS_STEPS) return undefined;
  return value;
}

/** 单 Bot 显式配置（true/false）优先；未设置时继承全局设置（默认 false，最少 3 步）。 */
export function resolveTaskProgressConfig(
  bot?: TaskProgressConfigLike | null,
  globalDashboard?: TaskProgressConfigLike | null,
): ResolvedTaskProgressConfig {
  const enabled = typeof bot?.taskProgressInCard === 'boolean'
    ? bot.taskProgressInCard
    : globalDashboard?.taskProgressInCard === true;
  const minSteps = normalizeTaskProgressMinSteps(bot?.taskProgressMinSteps)
    ?? normalizeTaskProgressMinSteps(globalDashboard?.taskProgressMinSteps)
    ?? DEFAULT_TASK_PROGRESS_MIN_STEPS;
  return { enabled, minSteps };
}

export interface TaskProgressChildItem {
  kind: 'subtopic' | 'subagent';
  id: string;
  title: string;
  assignee?: string;
  state: TaskTreeNodeState | 'reported';
  todos?: { done: number; total: number };
  url?: string;
}

export interface SessionTaskProgressSnapshot {
  todos: OpenTodos | null;
  children: TaskProgressChildItem[];
}

export function shouldRenderTaskProgress(
  snapshot: SessionTaskProgressSnapshot | null | undefined,
  minSteps = DEFAULT_TASK_PROGRESS_MIN_STEPS,
): snapshot is SessionTaskProgressSnapshot {
  if (!snapshot) return false;
  const threshold = normalizeTaskProgressMinSteps(minSteps) ?? DEFAULT_TASK_PROGRESS_MIN_STEPS;
  const stepCount = snapshot.todos?.total ?? 0;
  return stepCount >= threshold || snapshot.children.length > 0;
}

/** A child has reached a terminal state and can no longer transition on its
 *  own. `failed` counts as settled because the row is no longer active (a
 *  rejected spawn must not pin the card to “进行中” forever, #4987); the red
 *  failure symbol/tag still surfaces the outcome separately. */
export function isTaskProgressChildSettled(child: TaskProgressChildItem): boolean {
  return child.state === 'done' || child.state === 'closed'
    || child.state === 'reported' || child.state === 'failed';
}

export function isTaskProgressSettled(snapshot: SessionTaskProgressSnapshot): boolean {
  const todosSettled = !snapshot.todos
    || (snapshot.todos.remaining === 0 && !snapshot.todos.items.some(i => i.failed));
  const childrenSettled = snapshot.children.every(isTaskProgressChildSettled);
  return todosSettled && childrenSettled;
}

export function taskProgressDigest(snapshot: SessionTaskProgressSnapshot | null | undefined): string {
  if (!snapshot) return '';
  return JSON.stringify(snapshot);
}

// ── 原生 CLI 子会话（Subagent）增量折叠器 ────────────────────────────────────

const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_SUBAGENT_META_BYTES = 256 * 1024;
const MAX_SUBAGENT_META_SCAN = 256;
const MAX_DISPATCH_JSON_BYTES = 16 * 1024 * 1024;
const SUBAGENT_CACHE_MAX = 4096;
const MAX_DISPLAY_SUBAGENTS = 12;
const MAX_FOLD_ITEMS = 512;
const MAX_CODEX_AUX_ENTRIES = 1024;
const MAX_NOTIFICATIONS_PER_ITEM = 64;
const MAX_PENDING_AGY_LAUNCHES = 64;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanLabel(raw: unknown, maxLen = 72): string {
  const s = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  const firstLine = s.split(/\r?\n/).map(p => p.trim()).find(Boolean) ?? '';
  const compact = firstLine.replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

function decodeMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function parseArgsObject(raw: unknown): Record<string, unknown> | null {
  const decoded = decodeMaybeJson(raw);
  return decoded && typeof decoded === 'object' && !Array.isArray(decoded)
    ? decoded as Record<string, unknown>
    : null;
}

// ── Codex spawn_agent rejection detection (#4987) ─────────────────────────
//
// A successful spawn_agent result is a JSON object carrying an agent identity
// (`agent_id` / `thread_id` / `id`, or the legacy `task_name` path). When the
// model/config refuses the call (e.g. an unsupported reasoning effort for the
// model), Codex instead persists a bare tool error string with no identity and
// never emits a SubAgentActivity. That left the row pinned at `running`.
//
// A blanket “non-JSON spawn output ⇒ failed” is wrong: older Codex versions
// return a benign plain-text acknowledgement for a forked spawn (“You are the
// newly spawned agent…”). So the unstructured branch only settles on explicit
// rejection language, and a later authoritative `started`/`completed` event can
// still revive/advance the row if the heuristic was wrong.

const CODEX_SPAWN_REJECTION_STRONG_RE = /(not[ _-]?supported|unsupported|does\s+not\s+support|doesn'?t\s+support|is\s+not\s+supported|isn'?t\s+supported|not\s+allowed|not\s+permitted|not\s+authorized|unauthori[sz]ed|forbidden|permission\s+denied|access\s+denied|\b(?:rejected|refused|denied)\b|rate[ _-]?limit(?:ed)?|quota\s+exceeded|usage\s+limit|capacity\s+exceeded|too\s+many\s+requests|timed?\s*out|timeout|exceeded)/i;
const CODEX_SPAWN_REJECTION_WORD_RE = /\b(?:error|failed|failure|fatal|exception|invalid|unrecognized|unrecognised|unknown)\b/i;
const CODEX_SPAWN_ERROR_PREFIX_RE = /^\s*(?:error|failed|failure|fatal|exception|invalid)\b[:!\s-]/i;
/** Generic error vocabulary is only decisive for short error-shaped outputs;
 *  a long narrative that merely mentions the word “error” must not be flagged. */
const CODEX_SPAWN_SHORT_ERROR_MAX = 300;
const CODEX_SPAWN_TEXT_SCAN_MAX = 4000;

function codexSpawnOutputPlainText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output
      .map(block => (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (output && typeof output === 'object') {
    const value = (output as Record<string, unknown>).message
      ?? (output as Record<string, unknown>).error;
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') {
      try { return JSON.stringify(value); } catch { return ''; }
    }
  }
  return '';
}

/** How decisively a spawn_agent function_call_output signals refusal/failure.
 *  - `structured`: deterministic error fields (is_error / ok:false / status /
 *    error object …). Authoritative: the row stays `failed` and is NOT revived
 *    by a later started/activity.
 *  - `phrase`: only conservative plain-text rejection wording matched.
 *    Uncertain: the row may be corrected by a later authoritative start.
 *  - `none`: no rejection signal.
 * Callers only invoke this when the result carries no agent/thread/task identity. */
type CodexSpawnRejectionKind = 'structured' | 'phrase' | 'none';

function codexSpawnOutputRejectionKind(
  payload: Record<string, unknown>,
  outObj: Record<string, unknown> | null,
): CodexSpawnRejectionKind {
  if (payload.is_error === true) return 'structured';
  if (outObj) {
    if (outObj.is_error === true || outObj.isError === true
      || outObj.ok === false || outObj.success === false) {
      return 'structured';
    }
    const status = outObj.status;
    if (typeof status === 'string'
      && /^(?:failed|failure|error|errored|rejected|denied|refused)$/i.test(status.trim())) {
      return 'structured';
    }
    if (outObj.type === 'error' || outObj.kind === 'error') return 'structured';
    const error = outObj.error;
    if (error !== undefined && error !== null
      && !(typeof error === 'string' && !error.trim())) {
      return 'structured';
    }
  }

  // For a JSON-encoded string output this is the raw JSON text; for an object
  // output it extracts its message/error text.
  const text = codexSpawnOutputPlainText(payload.output)
    .slice(0, CODEX_SPAWN_TEXT_SCAN_MAX);
  if (!text.trim()) return 'none';
  if (CODEX_SPAWN_REJECTION_STRONG_RE.test(text)) return 'phrase';
  if (CODEX_SPAWN_ERROR_PREFIX_RE.test(text)) return 'phrase';
  if (text.length <= CODEX_SPAWN_SHORT_ERROR_MAX && CODEX_SPAWN_REJECTION_WORD_RE.test(text)) {
    return 'phrase';
  }
  return 'none';
}

function codexSubagentLabel(value: unknown): string {
  // Codex can persist collaboration prompts as encrypted Fernet payloads.
  if (typeof value !== 'string' || /^gAAAA[A-Za-z0-9_-]{40,}/.test(value.trimStart())) return '';
  return cleanLabel(value);
}

interface SubagentRecord {
  id: string;
  title: string;
  assignee?: string;
  state: TaskProgressChildItem['state'];
  /** Durable id emitted by the async launch ack and later <task-id>. */
  agentId?: string;
  /** True only while `failed` came from the uncertain plain-text phrase
   *  heuristic (#4987), which a later authoritative started may correct.
   *  Deterministic structured spawn errors and structured `status` failures
   *  leave this false and stay pinned. */
  spawnRejection?: boolean;
  agySettledByMs?: number;
  codexSettlement?: { turnId?: string; atMs?: number };
  /** Timestamp lower bound for the current launch/resume generation. */
  generationStartedAtMs?: number;
  /** Lets an untimestamped resume still reject the previous generation's notice,
   *  and keeps a Claude child that settled in an earlier turn off later cards. */
  lastSettledAtMs?: number;
  /** One-based launch/resume generation; internal to Claude folding. */
  generation?: number;
  /** Full notification payload fingerprint → last observed generation. All
   *  queue/delivered/attachment shapes share the same replay guard. */
  notificationGenerations?: Map<string, number>;
}

interface NativeSubagentFoldState {
  kind: TodoDialect;
  items: Map<string, SubagentRecord>;
  byAgentId: Map<string, SubagentRecord>;
  codexSpawnCalls: Map<string, SubagentRecord>;
  /** call_ids of send_message/followup_task calls; an Interacted activity whose
   *  itemId matches one is a genuine parent-triggered new turn (multi-round). */
  codexMessageCalls: Set<string>;
  /** Interacted activity ids already folded, so a replayed/duplicate record is a
   *  no-op instead of re-opening a row that has since settled or been re-interrupted. */
  codexSeenInteracted: Set<string>;
  codexTurnId?: string;
  agyPendingLaunches: Array<{ title: string; assignee?: string; stepIndex?: number }>;
}

function newSubagentFoldState(kind: TodoDialect): NativeSubagentFoldState {
  return {
    kind,
    items: new Map(),
    byAgentId: new Map(),
    codexSpawnCalls: new Map(),
    codexMessageCalls: new Set(),
    codexSeenInteracted: new Set(),
    agyPendingLaunches: [],
  };
}

function addBoundedSet(set: Set<string>, value: string, max: number): void {
  if (set.has(value)) return;
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function pruneSettledIndexMap(
  index: Map<string, SubagentRecord>,
  liveItems: Map<string, SubagentRecord>,
  max: number,
): void {
  if (index.size <= max) return;
  for (const [key, item] of index) {
    if (index.size <= max) break;
    if (liveItems.get(item.id) !== item || item.state !== 'running') {
      index.delete(key);
    }
  }
}

function pruneSubagentFoldState(state: NativeSubagentFoldState): void {
  if (state.items.size > MAX_FOLD_ITEMS) {
    const evicted = new Set<SubagentRecord>();
    for (const [id, item] of state.items) {
      if (state.items.size <= MAX_FOLD_ITEMS) break;
      if (item.state === 'running') continue;
      state.items.delete(id);
      evicted.add(item);
      if (item.agentId && state.byAgentId.get(item.agentId) === item) {
        state.byAgentId.delete(item.agentId);
      }
      if (state.byAgentId.get(id) === item) {
        state.byAgentId.delete(id);
      }
    }
    if (evicted.size > 0 && state.kind === 'codex') {
      for (const [k, v] of state.byAgentId) {
        if (evicted.has(v)) state.byAgentId.delete(k);
      }
      for (const [k, v] of state.codexSpawnCalls) {
        if (evicted.has(v)) state.codexSpawnCalls.delete(k);
      }
    }
  }
  pruneSettledIndexMap(state.byAgentId, state.items, MAX_CODEX_AUX_ENTRIES);
  pruneSettledIndexMap(state.codexSpawnCalls, state.items, MAX_CODEX_AUX_ENTRIES);
}

function bindCodexSubagent(state: NativeSubagentFoldState, item: SubagentRecord, id: string): void {
  const prevId = item.id;
  if (prevId !== id) {
    state.items.delete(prevId);
    if (state.byAgentId.get(prevId) === item) {
      state.byAgentId.delete(prevId);
    }
    item.id = id;
    state.items.set(id, item);
  }
  state.byAgentId.set(id, item);
}

function settleCodexSubagent(
  fold: NativeSubagentFoldState,
  item: SubagentRecord,
  status: 'done' | 'closed' | 'failed',
  entry: Parameters<typeof eventTimeMs>[0],
): void {
  if (item.state === status) return;
  item.state = status;
  item.codexSettlement = { turnId: fold.codexTurnId, atMs: eventTimeMs(entry) };
  pruneSubagentFoldState(fold);
}

function rememberClaudeAgentId(
  state: NativeSubagentFoldState,
  item: SubagentRecord,
  agentId: string,
): void {
  if (item.agentId && item.agentId !== agentId && state.byAgentId.get(item.agentId) === item) {
    state.byAgentId.delete(item.agentId);
  }
  item.agentId = agentId;
  state.byAgentId.set(agentId, item);
}

const LEGACY_NOTIFICATION_STATUS: Partial<Record<string, 'completed' | 'failed' | 'closed'>> = {
  success: 'completed',
  done: 'completed',
  errored: 'failed',
  aborted: 'closed',
  closed: 'closed',
};

/** Settle only the currently-running generation. A copied request blob is
 *  rejected by parseAnyTaskNotification itself. Notification identity is tracked
 *  across generations because a delayed delivered copy can carry a NEWER record
 *  timestamp than the resume which precedes it in the logical task lifecycle. */
function settleClaudeTaskNotification(state: NativeSubagentFoldState, entry: any): void {
  const notice = parseAnyTaskNotification(entry);
  if (!notice) return;
  const rawStatus = notice.status?.toLowerCase();
  if (!rawStatus || (!notice.hasTerminalStatus && !LEGACY_NOTIFICATION_STATUS[rawStatus])) return;
  let item: SubagentRecord | undefined;
  if (notice.toolUseId) {
    item = state.items.get(notice.toolUseId);
    if (!item || (item.agentId && item.agentId !== notice.taskId)) return;
  } else {
    item = state.byAgentId.get(notice.taskId);
  }
  if (!item) return;
  const status = LEGACY_NOTIFICATION_STATUS[rawStatus] ?? rawStatus;
  const outcome = status === 'completed' ? 'done'
    : status === 'failed' || status === 'error' ? 'failed' : 'closed';
  const generation = item.generation ?? 1;
  const observations = item.notificationGenerations ??= new Map<string, number>();
  const observedGeneration = observations.get(notice.fingerprint);
  // All three on-disk shapes share the same full-payload replay guard. A new
  // result/runId changes the fingerprint and may settle the current generation;
  // an exact byte-identical new notice without a runId is intrinsically
  // indistinguishable from a delayed old copy, so fail toward running.
  if (observedGeneration !== undefined && observedGeneration !== generation) return;
  if (item.state !== 'running') return;
  const notifiedAtMs = eventTimeMs(entry);
  if (notifiedAtMs !== undefined && item.generationStartedAtMs !== undefined
    && notifiedAtMs < item.generationStartedAtMs) return;
  item.state = outcome;
  if (observations.has(notice.fingerprint)) observations.delete(notice.fingerprint);
  observations.set(notice.fingerprint, generation);
  while (observations.size > MAX_NOTIFICATIONS_PER_ITEM) {
    const oldest = observations.keys().next().value;
    if (oldest === undefined) break;
    observations.delete(oldest);
  }
  // 只认真实结算时间戳；没有时间戳时保持未知（undefined），由边界过滤 fail-open 保留，
  // 不能把 resume 下界当成完成时刻，否则会把本轮内才到达的无时间戳完成误过滤。
  const settledAtMs = eventTimeMs(entry);
  if (settledAtMs !== undefined) item.lastSettledAtMs = settledAtMs;
  pruneSubagentFoldState(state);
}

/** SendMessage can revive a stopped Agent under its durable agentId. Reopen the
 *  existing display row instead of adding a duplicate, and advance its time
 *  boundary so a replayed old completion cannot settle the new run. */
function resumeClaudeAgents(state: NativeSubagentFoldState, entry: any): void {
  for (const launch of backgroundTaskLaunches(entry)) {
    if (launch.kind !== 'agent' || !launch.resumed) continue;
    const item = state.byAgentId.get(launch.taskId);
    if (!item) continue;
    item.state = 'running';
    item.generation = (item.generation ?? 1) + 1;
    item.generationStartedAtMs = eventTimeMs(entry) ?? item.lastSettledAtMs;
    // 旧代际的完成时刻只属于上一轮：已移交 generationStartedAtMs 做代际/时间守卫，
    // 这里清空。否则恢复后收到一条没有时间戳的新完成通知时，settle 不会刷新该时刻，
    // 旧时刻会被本轮边界误判为「上一轮已结束」而把本轮新完成的子任务隐藏。
    // 无时间戳的新结算保持未知并 fail-open 保留；不能用 resume 下界冒充完成时刻。
    item.lastSettledAtMs = undefined;
  }
}

function settleAntigravityChild(item: SubagentRecord, status: 'closed' | 'reported', entry: { created_at?: string }): void {
  if (item.state !== 'running') return;
  item.state = status;
  const raw = entry.created_at;
  if (typeof raw !== 'string') return;
  const ms = Date.parse(raw);
  // A whole-second timestamp can still belong to a turn admitted later in that second.
  if (Number.isFinite(ms)) item.agySettledByMs = ms + (/\.\d+/.test(raw) ? 0 : 999);
}

function foldSubagentEntry(state: NativeSubagentFoldState, entry: any): void {
  if (!entry || typeof entry !== 'object') return;

  if (state.kind === 'claude') {
    // Wire request copies are not conversation events and may contain old
    // launches, results or notifications with otherwise-valid-looking ids.
    if (isClaudeApiRequestBlob(entry)) return;
    settleClaudeTaskNotification(state, entry);
    resumeClaudeAgents(state, entry);

    const content = entry?.message?.content;
    if (!Array.isArray(content)) return;
    // Text acks are block-scoped by the existing parser and require BOTH launch
    // wording and agentId. Structured toolUseResult is entry-level, so it is a
    // fallback only when the record contains exactly one tool_result block.
    const ackAgentIds = new Map(
      backgroundTaskDispatchAcks(entry).map(ack => [ack.toolUseId, ack.agentId]),
    );
    const resultBlockCount = content.filter(block => block?.type === 'tool_result').length;
    const structuredAgentId = resultBlockCount === 1
      ? backgroundTaskLaunches(entry).find(launch => launch.kind === 'agent' && !launch.resumed)?.taskId
      : undefined;
    for (const block of content) {
      if (block?.type === 'tool_use') {
        const name = typeof block.name === 'string' ? block.name.trim().toLowerCase() : '';
        if (name !== 'task' && name !== 'agent') continue;
        const id = typeof block.id === 'string' && block.id.trim() ? block.id.trim() : '';
        if (!id) continue;
        const input = block.input && typeof block.input === 'object' ? block.input : {};
        const title = cleanLabel(input.description ?? input.prompt ?? '子会话任务');
        const assignee = cleanLabel(input.subagent_type ?? input.name ?? '', 32) || undefined;
        const existing = state.items.get(id);
        if (existing) {
          if ((!existing.title || existing.title === '子会话任务') && title) existing.title = title;
          if (!existing.assignee && assignee) existing.assignee = assignee;
          continue;
        }
        const startedAtMs = eventTimeMs(entry);
        state.items.set(id, {
          id, title: title || '子会话任务', ...(assignee ? { assignee } : {}), state: 'running',
          generation: 1,
          ...(startedAtMs !== undefined ? { generationStartedAtMs: startedAtMs } : {}),
        });
        pruneSubagentFoldState(state);
      } else if (block?.type === 'tool_result') {
        const id = typeof block.tool_use_id === 'string' ? block.tool_use_id.trim() : '';
        const existing = id ? state.items.get(id) : undefined;
        if (!existing) continue;
        if (block.is_error === true) {
          existing.state = 'failed';
          existing.lastSettledAtMs = eventTimeMs(entry);
          pruneSubagentFoldState(state);
          continue;
        }
        const agentId = ackAgentIds.get(id) ?? structuredAgentId;
        if (agentId) {
          rememberClaudeAgentId(state, existing, agentId);
          existing.generationStartedAtMs ??= eventTimeMs(entry);
          // Async launch is only an acknowledgement. Keep the initial running
          // state, and never let a duplicated/old ack reopen a settled row.
          continue;
        }
        existing.state = 'done';
        existing.lastSettledAtMs = eventTimeMs(entry);
        pruneSubagentFoldState(state);
      }
    }
    return;
  }

  if (state.kind === 'codex') {
    if (entry.type === 'event_msg' && entry.payload?.type === 'task_started'
      && typeof entry.payload.turn_id === 'string' && entry.payload.turn_id) {
      state.codexTurnId = entry.payload.turn_id;
      return;
    }
    const activity = parseCodexSubagentActivity(entry);
    if (activity?.kind === 'started') {
      // The native start can be persisted before or after the tool output.
      const item = activity.itemId ? state.codexSpawnCalls.get(activity.itemId) : undefined;
      if (item) {
        item.agentId = activity.threadId;
        bindCodexSubagent(state, item, activity.threadId);
        if (activity.agentPath) state.byAgentId.set(activity.agentPath, item);
        // A rejection-shaped output may have settled the row as failed; a real
        // start is authoritative and revives it so the agent is tracked (#4987).
        // Only the heuristic spawn-rejection failure is revivable: an
        // authoritative structured `status: failed` must stay pinned even when a
        // duplicate/late started record arrives (the parent fold keeps failed).
        if (item.state === 'failed' && item.spawnRejection) {
          item.state = 'running';
          item.spawnRejection = false;
        }
      }
      return;
    }
    if (activity?.kind === 'interacted') {
      // send_message/followup_task resumes or extends a subagent. Upstream treats
      // Interrupted as non-final and a follow-up on an idle/completed agent
      // triggers a brand-new turn. Each Interacted id is a unique tool call, so a
      // replayed/duplicate record is a no-op (covers replay after the later turn
      // settled or after a second interrupt).
      const item = state.items.get(activity.threadId) ?? state.byAgentId.get(activity.threadId);
      if (!item) return;
      if (activity.itemId !== undefined) {
        if (state.codexSeenInteracted.has(activity.itemId)) return;
        addBoundedSet(state.codexSeenInteracted, activity.itemId, MAX_CODEX_AUX_ENTRIES);
      }
      // The call id is a one-shot reopen permission: consume it on the first
      // Interacted so the same id cannot reopen a settled row on replay.
      const correlated = activity.itemId !== undefined && state.codexMessageCalls.has(activity.itemId);
      if (correlated && activity.itemId !== undefined) state.codexMessageCalls.delete(activity.itemId);
      if (item.state === 'closed') {
        // Any first-time resume interaction reopens an interrupt-paused row (the
        // call may be outside the folded window); the first move leaves closed.
        item.state = 'running';
      } else if (item.state === 'done' && correlated) {
        // Only a genuine, not-yet-consumed follow-up call starts a new turn.
        item.state = 'running';
      }
      return;
    }
    if (activity?.kind === 'completed' || activity?.kind === 'interrupted') {
      const item = state.items.get(activity.threadId) ?? state.byAgentId.get(activity.threadId);
      if (!item) return;
      if (activity.kind === 'interrupted') {
        // Interrupted is a pausable state, not a final one: only stop a running
        // row. A late interrupt after completed must not downgrade the result.
        if (item.state === 'running') settleCodexSubagent(state, item, 'closed', entry);
        return;
      }
      // Completed is authoritative for a successful finish. It settles a running
      // row and also an interrupt-closed row whose resumed turn finished (the
      // interacted reopen is the common path; this covers a missing interacted).
      // A `failed` row is never rewritten here: an authoritative structured
      // failure must stay failed, and a heuristic spawn-rejection failure is
      // already revived to running by the correlated `started` before completion
      // can correlate it by thread id.
      if (item.state === 'running' || item.state === 'closed') {
        settleCodexSubagent(state, item, 'done', entry);
      }
      return;
    }
    if (entry?.type !== 'response_item') return;
    const payload = entry.payload ?? {};
    if (payload.type === 'function_call') {
      const name = typeof payload.name === 'string' ? payload.name.trim().toLowerCase() : '';
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      const args = parseArgsObject(payload.arguments ?? payload.input);
      if (name === 'spawn_agent' && callId) {
        if (state.codexSpawnCalls.has(callId)) return;
        const title = [args?.title, args?.task_name, args?.task, args?.message, args?.prompt]
          .map(codexSubagentLabel).find(Boolean) || '子代理任务';
        const assignee = cleanLabel(args?.agent_type ?? args?.role ?? '', 32) || undefined;
        const item: SubagentRecord = { id: `call:${callId}`, title, assignee, state: 'running' };
        state.codexSpawnCalls.set(callId, item);
        state.items.set(item.id, item);
        pruneSubagentFoldState(state);
      } else if (name === 'close_agent') {
        // Current Codex serializes the target as `target`; older records used
        // `id`/`agent_id`, and named collaboration agents may carry task_name.
        const targetId = typeof args?.target === 'string' ? args.target.trim()
          : typeof args?.id === 'string' ? args.id.trim()
            : typeof args?.agent_id === 'string' ? args.agent_id.trim()
              : typeof args?.task_name === 'string' ? args.task_name.trim() : '';
        const target = state.byAgentId.get(targetId);
        if (target && target.state === 'running') settleCodexSubagent(state, target, 'done', entry);
      } else if ((name === 'send_message' || name === 'followup_task') && callId) {
        // The matching Interacted activity carries this same call id; record it so
        // a completed row can reopen only for a real parent-triggered new turn.
        addBoundedSet(state.codexMessageCalls, callId, MAX_CODEX_AUX_ENTRIES);
      }
    } else if (payload.type === 'function_call_output') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      const spawned = state.codexSpawnCalls.get(callId);
      const outObj = parseArgsObject(payload.output);
      if (spawned) {
        const resultId = [outObj?.agent_id, outObj?.thread_id, outObj?.id]
          .find((id): id is string => typeof id === 'string' && !!id.trim())?.trim();
        const taskName = typeof outObj?.task_name === 'string' && outObj.task_name.trim()
          ? outObj.task_name.trim()
          : undefined;
        // A result with an agent/thread id (or the legacy task_name path) is a
        // successful spawn. Only an identity-less output can be a refusal; settle
        // it as failed instead of pinning the row at running (#4987).
        // `agentId` is set by an authoritative `started` activity, which Codex may
        // persist before the tool output: a real start must never be downgraded by
        // a rejection-shaped output that arrives afterwards.
        const hasIdentity = !!resultId || !!taskName;
        if (!hasIdentity && spawned.state === 'running') {
          const rejectionKind = codexSpawnOutputRejectionKind(payload, outObj);
          // A deterministic structured error settles in either event order: the
          // authoritative `started` activity can be persisted before the tool
          // output, so gating the whole classifier on agentId would drop the
          // failure and pin the row at running forever. Only the uncertain phrase
          // heuristic must yield to an already-observed real start.
          const settleAsFailed = rejectionKind === 'structured'
            || (rejectionKind === 'phrase' && !spawned.agentId);
          if (settleAsFailed) {
            settleCodexSubagent(state, spawned, 'failed', entry);
            // Only phrase-sourced failures are revivable by a later started;
            // deterministic structured errors stay pinned.
            spawned.spawnRejection = rejectionKind === 'phrase';
          }
        }
        if (!spawned.agentId) bindCodexSubagent(state, spawned, resultId ?? callId);
        if (taskName && !state.byAgentId.has(taskName)) {
          state.byAgentId.set(taskName, spawned);
        }
      } else if (outObj?.status && typeof outObj.status === 'object' && !Array.isArray(outObj.status)) {
        for (const [agentId, rawSt] of Object.entries(outObj.status as Record<string, unknown>)) {
          const item = state.byAgentId.get(agentId);
          if (!item) continue;
          if (rawSt === 'completed' || (rawSt && typeof rawSt === 'object' && ('completed' in rawSt || 'shutdown' in rawSt))) {
            settleCodexSubagent(state, item, 'done', entry);
          } else if (rawSt === 'errored' || rawSt === 'failed' || (rawSt && typeof rawSt === 'object' && 'errored' in rawSt)) {
            // Authoritative failure: pin it and clear any heuristic marker so a
            // duplicate/late started cannot revive the row (#5009 review P2).
            settleCodexSubagent(state, item, 'failed', entry);
            item.spawnRejection = false;
          }
        }
      }
    }
    return;
  }

  if (state.kind !== 'antigravity') return;

  // Antigravity
  const type = entry?.type;
  if (type === 'USER_INPUT' && (entry.source === 'USER_EXPLICIT' || entry.source === undefined)) {
    // Background children may report across turns. SYSTEM inputs are reports, not new turns.
    for (const [id, item] of state.items) {
      if (item.state !== 'running') state.items.delete(id);
    }
    state.agyPendingLaunches.length = 0;
    return;
  }
  if (type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
    for (let idx = 0; idx < entry.tool_calls.length; idx++) {
      const call = entry.tool_calls[idx];
      const rawName = call?.name ?? call?.function?.name;
      const name = typeof rawName === 'string' ? rawName.trim() : '';
      const args = parseArgsObject(call?.args ?? call?.function?.arguments);
      if (name === 'invoke_subagent') {
        const role = cleanLabel(decodeMaybeJson(args?.Role) ?? decodeMaybeJson(args?.Prompt) ?? '子代理');
        const typeName = cleanLabel(decodeMaybeJson(args?.TypeName) ?? '', 32) || undefined;
        const stepIndex = typeof entry.step_index === 'number' ? entry.step_index + idx + 1 : undefined;
        state.agyPendingLaunches.push({
          title: role || '子代理',
          ...(typeName ? { assignee: typeName } : {}),
          ...(stepIndex !== undefined ? { stepIndex } : {}),
        });
        if (state.agyPendingLaunches.length > MAX_PENDING_AGY_LAUNCHES) {
          state.agyPendingLaunches.splice(0, state.agyPendingLaunches.length - MAX_PENDING_AGY_LAUNCHES);
        }
      } else if (name === 'manage_subagents') {
        const action = decodeMaybeJson(args?.Action);
        const ids = decodeMaybeJson(args?.ConversationIds);
        if (action === 'kill_all') {
          for (const item of state.items.values()) {
            settleAntigravityChild(item, 'closed', entry);
          }
          pruneSubagentFoldState(state);
        } else if (action === 'kill' && Array.isArray(ids)) {
          for (const id of ids) {
            if (typeof id === 'string' && state.items.has(id.toLowerCase())) {
              const item = state.items.get(id.toLowerCase())!;
              settleAntigravityChild(item, 'closed', entry);
            }
          }
          pruneSubagentFoldState(state);
        }
      }
    }
    return;
  }

  if ((type === 'GENERIC' || type === 'TOOL_EXECUTION_RESULT') && state.agyPendingLaunches.length > 0) {
    const rawText = typeof entry.content === 'string' ? entry.content
      : typeof entry.output === 'string' ? entry.output
        : JSON.stringify(entry.result ?? entry.content ?? '');
    if (/conversationId/i.test(rawText)) {
      const m = UUID_RE.exec(rawText);
      if (m) {
        const convId = m[0].toLowerCase();
        const matchIdx = typeof entry.step_index === 'number'
          ? state.agyPendingLaunches.findIndex(p => p.stepIndex === entry.step_index)
          : 0;
        const picked = state.agyPendingLaunches.splice(matchIdx >= 0 ? matchIdx : 0, 1)[0]!;
        state.items.set(convId, {
          id: convId,
          title: picked.title,
          ...(picked.assignee ? { assignee: picked.assignee } : {}),
          state: 'running',
        });
        pruneSubagentFoldState(state);
      }
    }
    return;
  }

  const systemRecord = type === 'SYSTEM_MESSAGE' || (type === 'USER_INPUT' && entry.source === 'SYSTEM');
  if (systemRecord && typeof entry.content === 'string') {
    const { sender } = parseAntigravitySystemMessage(entry.content);
    const item = sender ? state.items.get(sender.toLowerCase()) : undefined;
    if (item) {
      settleAntigravityChild(item, 'reported', entry);
      pruneSubagentFoldState(state);
    }
  }
}

/** 各 CLI 判断子任务「是否在本轮之前就已结束」用的边界。 */
interface SubagentTurnBoundary { turnReceivedAtMs?: number; turnStartedAtMs?: number }

function finalizeSubagentFold(state: NativeSubagentFoldState, { turnReceivedAtMs, turnStartedAtMs }: SubagentTurnBoundary = {}): TaskProgressChildItem[] {
  const list = [...state.items.values()].filter(item => {
    if (item.state === 'running') return true;
    // A new Feishu card can precede the native turn boundary in the transcript.
    if (state.kind === 'antigravity') {
      return turnReceivedAtMs === undefined || item.agySettledByMs === undefined || item.agySettledByMs >= turnReceivedAtMs;
    }
    if (state.kind === 'claude') {
      return turnStartedAtMs === undefined || item.lastSettledAtMs === undefined || item.lastSettledAtMs >= turnStartedAtMs;
    }
    if (state.kind !== 'codex') return true;
    const settled = item.codexSettlement;
    if (state.codexTurnId !== undefined && settled?.turnId !== state.codexTurnId) return false;
    return turnReceivedAtMs === undefined || settled?.atMs === undefined
      || settled.atMs >= turnReceivedAtMs;
  });
  return list.slice(-MAX_DISPLAY_SUBAGENTS).map(item => ({
    kind: 'subagent' as const,
    id: item.id,
    title: item.title,
    ...(item.assignee ? { assignee: item.assignee } : {}),
    state: item.state,
  }));
}

export function parseNativeSubagents(entries: any[], kind: TodoDialect): TaskProgressChildItem[] {
  const fold = newSubagentFoldState(kind);
  for (const entry of entries) foldSubagentEntry(fold, entry);
  return finalizeSubagentFold(fold);
}

interface SubagentCacheEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  offset: number;
  writableTreeRoot?: string;
  cursorFooter: boolean;
  fold: NativeSubagentFoldState;
}
const subagentFileCache = new Map<string, SubagentCacheEntry>();
let subagentCacheMax = SUBAGENT_CACHE_MAX;
let scanJsonlFromFdOverride: typeof scanJsonlFromFd | null = null;

function touchSubagentCache(path: string, entry: SubagentCacheEntry): void {
  if (subagentFileCache.has(path)) {
    subagentFileCache.delete(path);
  } else if (subagentFileCache.size >= subagentCacheMax) {
    const oldest = subagentFileCache.keys().next().value;
    if (oldest !== undefined) subagentFileCache.delete(oldest);
  }
  subagentFileCache.set(path, entry);
}

export function __resetTaskProgressCacheForTest(): void {
  subagentFileCache.clear();
  subagentCacheMax = SUBAGENT_CACHE_MAX;
  scanJsonlFromFdOverride = null;
}

export function __setSubagentCacheMaxForTest(max?: number): void {
  subagentCacheMax = typeof max === 'number' && Number.isInteger(max) && max > 0
    ? max
    : SUBAGENT_CACHE_MAX;
}

export function __setScanJsonlFromFdForTest(fn: typeof scanJsonlFromFd | null): void {
  scanJsonlFromFdOverride = fn;
}

export function __getTaskProgressCacheStatsForTest(path?: string): {
  cacheSize: number;
  keys: string[];
  entry?: {
    offset: number;
    cursorFooter: boolean;
    writableTreeRoot?: string;
    itemsSize: number;
    byAgentIdSize: number;
    codexSpawnCallsSize: number;
    codexMessageCallsSize: number;
    codexSeenInteractedSize: number;
    agyPendingLaunchesLength: number;
    maxNotificationGenerationsSize: number;
  };
} {
  const keys = [...subagentFileCache.keys()];
  const hit = path ? subagentFileCache.get(path) : undefined;
  if (!hit) return { cacheSize: subagentFileCache.size, keys };
  let maxNotif = 0;
  for (const item of hit.fold.items.values()) {
    const size = item.notificationGenerations?.size ?? 0;
    if (size > maxNotif) maxNotif = size;
  }
  return {
    cacheSize: subagentFileCache.size,
    keys,
    entry: {
      offset: hit.offset,
      cursorFooter: hit.cursorFooter,
      ...(hit.writableTreeRoot !== undefined ? { writableTreeRoot: hit.writableTreeRoot } : {}),
      itemsSize: hit.fold.items.size,
      byAgentIdSize: hit.fold.byAgentId.size,
      codexSpawnCallsSize: hit.fold.codexSpawnCalls.size,
      codexMessageCallsSize: hit.fold.codexMessageCalls.size,
      codexSeenInteractedSize: hit.fold.codexSeenInteracted.size,
      agyPendingLaunchesLength: hit.fold.agyPendingLaunches.length,
      maxNotificationGenerationsSize: maxNotif,
    },
  };
}

function enrichNativeSubagentTodos(
  mainTranscriptPath: string,
  kind: TodoDialect,
  children: TaskProgressChildItem[],
  writableTreeRoot?: string,
): TaskProgressChildItem[] {
  if (children.length === 0) return children;
  if (kind === 'antigravity') {
    const logsDir = dirname(mainTranscriptPath);
    const sysDir = dirname(logsDir);
    const convDir = dirname(sysDir);
    const brainRoot = dirname(convDir);
    const childRoot = writableTreeRoot && pathComponentsUnderRoot(writableTreeRoot, brainRoot)
      ? writableTreeRoot
      : brainRoot;
    return children.map(child => {
      if (!UUID_EXACT_RE.test(child.id)) return child;
      const childLogs = join(brainRoot, child.id, '.system_generated', 'logs');
      const fullPath = join(childLogs, 'transcript_full.jsonl');
      const compactPath = join(childLogs, 'transcript.jsonl');
      const target = statSafeRegularFile(fullPath, childRoot)
        ? fullPath
        : statSafeRegularFile(compactPath, childRoot)
          ? compactPath
          : null;
      if (!target) return child;
      const todos = readOpenTodosFromPath(target, 'antigravity', { writableTreeRoot: childRoot });
      return todos ? { ...child, todos: { done: todos.done, total: todos.total } } : child;
    });
  }
  if (kind === 'claude') {
    const projectDir = dirname(mainTranscriptPath);
    const subDir = join(projectDir, basename(mainTranscriptPath, '.jsonl'), 'subagents');
    const subDirRoot = writableTreeRoot && pathComponentsUnderRoot(writableTreeRoot, projectDir)
      ? writableTreeRoot
      : projectDir;
    if (!lstatNoFollowUnderRoot(subDirRoot, subDir, 'directory')) return children;
    let files: string[] = [];
    try {
      files = readdirSync(subDir).filter(f => f.endsWith('.meta.json'));
    } catch {
      return children;
    }
    if (files.length === 0) return children;
    const neededIds = new Set(children.map(c => c.id));
    files.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const byToolUseId = new Map<string, string>();
    let scanned = 0;
    for (const metaFile of files) {
      if (scanned >= MAX_SUBAGENT_META_SCAN || byToolUseId.size >= neededIds.size) break;
      scanned++;
      const metaPath = join(subDir, metaFile);
      let raw: { content: Buffer; stat: Stats } | undefined;
      try {
        raw = readSafeBoundedFileSync(metaPath, MAX_SUBAGENT_META_BYTES, subDirRoot);
      } catch {
        continue;
      }
      if (!raw) continue;
      try {
        const meta = JSON.parse(raw.content.toString('utf8')) as { toolUseId?: unknown };
        if (typeof meta?.toolUseId === 'string' && neededIds.has(meta.toolUseId) && !byToolUseId.has(meta.toolUseId)) {
          byToolUseId.set(meta.toolUseId, join(subDir, metaFile.replace(/\.meta\.json$/, '.jsonl')));
        }
      } catch {
        continue;
      }
    }
    if (byToolUseId.size === 0) return children;
    return children.map(child => {
      const jsonl = byToolUseId.get(child.id);
      if (!jsonl) return child;
      const todos = readOpenTodosFromPath(jsonl, 'claude', { writableTreeRoot: subDirRoot });
      return todos ? { ...child, todos: { done: todos.done, total: todos.total } } : child;
    });
  }
  return children;
}

function isOffsetOnLineBoundary(fd: number, offset: number): boolean {
  if (offset === 0) return true;
  if (offset < 0) return false;
  const probe = Buffer.allocUnsafe(1);
  try {
    return readSync(fd, probe, 0, 1, offset - 1) === 1 && probe[0] === 0x0a;
  } catch {
    return false;
  }
}

export function readSessionNativeSubagents(q: {
  cliId: CliId | 'unknown' | undefined;
  sessionId: string;
  cliSessionId?: string;
  cwd?: string;
  larkAppId?: string;
  fresh?: boolean;
  turnReceivedAtMs?: number;
  turnStartedAtMs?: number;
}): TaskProgressChildItem[] {
  if (q.cliId === 'qodercli') return [];
  const resolved = resolveTodoSessionTranscript(q);
  if (!resolved) return [];

  const { path, dialect: kind, writableTreeRoot } = resolved;
  const cursorFooter = resolved.kind === 'cursor';
  const scanFd = scanJsonlFromFdOverride ?? scanJsonlFromFd;

  let fd: number | undefined;
  let children: TaskProgressChildItem[];
  try {
    const opened = openSafeRegularFileFd(path, writableTreeRoot);
    fd = opened.fd;
    const st = opened.stat;
    if (!st.isFile() || st.size > MAX_TRANSCRIPT_BYTES) {
      subagentFileCache.delete(path);
      return [];
    }

    const cached = subagentFileCache.get(path);
    const sameIdentity = !!cached
      && cached.dev === st.dev
      && cached.ino === st.ino
      && cached.fold.kind === kind
      && cached.writableTreeRoot === writableTreeRoot
      && cached.cursorFooter === cursorFooter;

    if (sameIdentity && st.size >= cached.offset) {
      if (st.size === cached.offset) {
        if (st.mtimeMs === cached.mtimeMs && st.ctimeMs === cached.ctimeMs) {
          touchSubagentCache(path, cached);
          children = finalizeSubagentFold(cached.fold, q);
        } else {
          subagentFileCache.delete(path);
          children = readColdSubagentsFromFd(fd, path, st, kind, q, { cursorFooter, writableTreeRoot });
        }
      } else if (isOffsetOnLineBoundary(fd, cached.offset)) {
        let scanError = false;
        const footerRun = new CursorFooterRunTracker();
        const cursor = scanFd(fd, cached.offset, {
          endOffset: st.size,
          onLine: (line, lineStart) => {
            foldSubagentJsonLine(cached.fold, line);
            if (cursorFooter) footerRun.observeLine(line, lineStart);
          },
          onError: () => { scanError = true; },
        });
        const nextOffset = cursor
          ? (cursorFooter ? (footerRun.start ?? cursor.newOffset) : cursor.newOffset)
          : -1;
        if (!cursor || scanError || nextOffset < cached.offset || nextOffset > st.size) {
          subagentFileCache.delete(path);
          const freshSt = fstatSync(fd);
          if (!freshSt.isFile() || freshSt.size > MAX_TRANSCRIPT_BYTES) {
            return [];
          }
          children = readColdSubagentsFromFd(fd, path, freshSt, kind, q, { cursorFooter, writableTreeRoot });
        } else {
          cached.offset = nextOffset;
          cached.mtimeMs = st.mtimeMs;
          cached.ctimeMs = st.ctimeMs;
          touchSubagentCache(path, cached);
          children = finalizeSubagentFold(cached.fold, q);
        }
      } else {
        subagentFileCache.delete(path);
        children = readColdSubagentsFromFd(fd, path, st, kind, q, { cursorFooter, writableTreeRoot });
      }
    } else {
      subagentFileCache.delete(path);
      children = readColdSubagentsFromFd(fd, path, st, kind, q, { cursorFooter, writableTreeRoot });
    }
  } catch {
    subagentFileCache.delete(path);
    return [];
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }

  return enrichNativeSubagentTodos(path, kind, children, writableTreeRoot);
}

function readColdSubagentsFromFd(
  fd: number,
  path: string,
  st: Stats,
  kind: TodoDialect,
  boundary: SubagentTurnBoundary,
  opts: { cursorFooter: boolean; writableTreeRoot?: string },
): TaskProgressChildItem[] {
  const fold = newSubagentFoldState(kind);
  let scanError = false;
  const footerRun = new CursorFooterRunTracker();
  const scanFd = scanJsonlFromFdOverride ?? scanJsonlFromFd;
  const cursor = scanFd(fd, 0, {
    endOffset: st.size,
    onLine: (line, lineStart) => {
      foldSubagentJsonLine(fold, line);
      if (opts.cursorFooter) footerRun.observeLine(line, lineStart);
    },
    onError: () => { scanError = true; },
  });
  const nextOffset = cursor
    ? (opts.cursorFooter ? (footerRun.start ?? cursor.newOffset) : cursor.newOffset)
    : -1;
  if (!cursor || scanError || nextOffset < 0 || nextOffset > st.size) {
    subagentFileCache.delete(path);
    return [];
  }
  touchSubagentCache(path, {
    dev: st.dev,
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    offset: nextOffset,
    writableTreeRoot: opts.writableTreeRoot,
    cursorFooter: opts.cursorFooter,
    fold,
  });
  return finalizeSubagentFold(fold, boundary);
}

function foldSubagentJsonLine(fold: NativeSubagentFoldState, line: string): void {
  if (!line.trim()) return;
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === 'object') foldSubagentEntry(fold, parsed);
  } catch {
    // 跳过半写或损坏行。
  }
}

// ── 跨话题派发子话题（botmux dispatch）进度读取 ──────────────────────────────

function readJsonRecordSafe(path: string, baseDir: string): Record<string, unknown> {
  let raw: { content: Buffer; stat: Stats } | undefined;
  try {
    raw = readSafeBoundedFileSync(path, MAX_DISPATCH_JSON_BYTES, baseDir);
  } catch {
    return {};
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw.content.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export function collectDispatchedSubtopicProgress(opts: {
  orchSessionId: string;
  dataDir: string;
  localAppIds: ReadonlySet<string>;
  botDisplayName?: (larkAppId: string) => string | undefined;
  brand?: Brand;
  fresh?: boolean;
}): TaskProgressChildItem[] {
  const registry = readJsonRecordSafe(join(opts.dataDir, 'orchestrate-dispatch.json'), opts.dataDir) as DispatchRegistry;
  const orchRoots = new Set<string>();
  for (const [root, raw] of Object.entries(registry)) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)
      && (raw as Record<string, unknown>).orchSessionId === opts.orchSessionId) {
      orchRoots.add(root);
    }
  }
  if (orchRoots.size === 0) return [];

  const cardsStore = readJsonRecordSafe(join(opts.dataDir, DISPATCH_TASK_TREE_CARDS_FILE), opts.dataDir);
  const cardRec = cardsStore[opts.orchSessionId];
  const rawThreadIds = cardRec && typeof cardRec === 'object' && !Array.isArray(cardRec)
    ? (cardRec as Record<string, unknown>).threadIds
    : undefined;

  const childSessions = readSessionsByRoots(orchRoots, { dataDir: opts.dataDir });
  const mergedThreadIds: Record<string, string> = {};
  if (rawThreadIds && typeof rawThreadIds === 'object' && !Array.isArray(rawThreadIds)) {
    for (const [key, value] of Object.entries(rawThreadIds as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (typeof value === 'string' && value.trim()) {
        mergedThreadIds[key] = value;
      }
    }
  }
  for (const s of childSessions) {
    if (s.rootMessageId
      && s.rootMessageId !== '__proto__'
      && s.rootMessageId !== 'constructor'
      && s.rootMessageId !== 'prototype'
      && !Object.hasOwn(mergedThreadIds, s.rootMessageId)
      && isNativeTopicId(s.larkThreadId)) {
      mergedThreadIds[s.rootMessageId] = s.larkThreadId;
    }
  }
  const rows: TaskTreeSessionRow[] = childSessions.map(s => ({
    sessionId: s.sessionId,
    larkAppId: s.larkAppId,
    rootMessageId: s.rootMessageId,
    status: s.status,
  }));

  const tree = buildDispatchTaskTree({
    registry,
    orchSessionId: opts.orchSessionId,
    title: '',
    sessions: rows,
    localAppIds: opts.localAppIds,
    ...(Object.keys(mergedThreadIds).length > 0 ? { threadIds: mergedThreadIds } : {}),
  });

  const byRoot = new Map<string, typeof childSessions>();
  for (const s of childSessions) {
    if (!s.rootMessageId) continue;
    const list = byRoot.get(s.rootMessageId) ?? [];
    list.push(s);
    byRoot.set(s.rootMessageId, list);
  }

  const brand = opts.brand ?? 'feishu';
  return tree.nodes.slice(0, MAX_DISPLAY_SUBAGENTS).map(node => {
    const rawEntry = registry[node.dispatchRoot] as Record<string, unknown> | undefined;
    const targetAppIds = Array.isArray(rawEntry?.targetAppIds)
      ? (rawEntry!.targetAppIds as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const candidates = byRoot.get(node.dispatchRoot) ?? [];
    const childSession = node.otherMachine ? undefined
      : candidates.find(s => s.status === 'active' && (!targetAppIds.length || targetAppIds.includes(s.larkAppId ?? '')))
        ?? candidates.find(s => !targetAppIds.length || targetAppIds.includes(s.larkAppId ?? ''));

    let childTodos: { done: number; total: number } | undefined;
    if (childSession) {
      const todos = readSessionOpenTodos({
        cliId: childSession.cliLaunchSnapshot?.cliId ?? childSession.cliId,
        sessionId: childSession.sessionId,
        cliSessionId: childSession.cliSessionId,
        cwd: childSession.workingDir,
        larkAppId: childSession.larkAppId,
        fresh: opts.fresh,
      });
      if (todos && todos.total > 0) childTodos = { done: todos.done, total: todos.total };
    }

    const primaryAppId = childSession?.larkAppId ?? targetAppIds[0];
    const assignee = primaryAppId ? opts.botDisplayName?.(primaryAppId) : undefined;
    const url = node.targetChatId && node.threadId
      ? threadAppLink(node.targetChatId, node.threadId, brand)
      : undefined;

    return {
      kind: 'subtopic' as const,
      id: node.dispatchRoot,
      title: node.title,
      ...(assignee ? { assignee } : {}),
      state: node.state,
      ...(childTodos ? { todos: childTodos } : {}),
      ...(url ? { url } : {}),
    };
  });
}

export function readSessionTaskProgress(opts: {
  sessionId: string;
  cliId: CliId | 'unknown' | undefined;
  cliSessionId?: string;
  cwd?: string;
  larkAppId?: string;
  dataDir?: string;
  localAppIds?: ReadonlySet<string>;
  botDisplayName?: (larkAppId: string) => string | undefined;
  brand?: Brand;
  fresh?: boolean;
  turnReceivedAtMs?: number;
  planSinceMs?: number | null;
  /** Claude: steps and children that finished before this belong to an earlier turn. */
  turnStartedAtMs?: number;
}): SessionTaskProgressSnapshot {
  const todos = opts.planSinceMs === null ? null : readSessionOpenTodos({
    cliId: opts.cliId,
    sessionId: opts.sessionId,
    cliSessionId: opts.cliSessionId,
    cwd: opts.cwd,
    larkAppId: opts.larkAppId,
    fresh: opts.fresh,
  }, opts.planSinceMs ?? opts.turnStartedAtMs);

  const subtopics = opts.dataDir && opts.localAppIds
    ? collectDispatchedSubtopicProgress({
        orchSessionId: opts.sessionId,
        dataDir: opts.dataDir,
        localAppIds: opts.localAppIds,
        botDisplayName: opts.botDisplayName,
        brand: opts.brand,
        fresh: opts.fresh,
      })
    : [];

  const subagents = readSessionNativeSubagents({
    cliId: opts.cliId,
    sessionId: opts.sessionId,
    cliSessionId: opts.cliSessionId,
    cwd: opts.cwd,
    larkAppId: opts.larkAppId,
    fresh: opts.fresh,
    turnReceivedAtMs: opts.turnReceivedAtMs,
    turnStartedAtMs: opts.turnStartedAtMs,
  });

  return {
    todos,
    children: [...subtopics, ...subagents].slice(0, MAX_DISPLAY_SUBAGENTS),
  };
}
