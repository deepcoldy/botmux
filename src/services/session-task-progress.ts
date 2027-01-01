// 会话任务进度旁路聚合（主步骤 + 跨话题派发子话题 + SuperAgent 子工单 + CLI 原生子会话 Subagent）。
//
// 设计边界：
//   1. 100% 旁路只读采集（增量 JSONL 游标 + 既有 dispatch 注册表索引读），不向 CLI 注入
//      任何额外提示词，不消耗额外模型 Token。
//   2. 默认关闭（false），支持「全局设置 → 飞书卡片」开关 +「单 Bot 配置」显式覆盖。
//   3. 仅当「本会话步骤数 >= N（默认 3）」或「存在 >= 1 个关联子话题 / 原生子会话」时才在
//      流式卡与统一回复卡内渲染，简单短问答零打扰。
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { CliId } from '../adapters/cli/types.js';
import { buildDispatchTaskTree, type TaskTreeNodeState, type TaskTreeSessionRow } from '../core/dispatch-task-tree.js';
import { isNativeTopicId } from '../core/native-topic-id.js';
import type { DispatchRegistry } from '../core/dispatch-registry.js';
import {
  isExcludedChatId,
  isUnifiedRouterMode,
  type SuperAgentConfig,
  type SuperAgentTicketStatus,
} from '../core/superagent/model.js';
import { superAgentDbPath } from '../core/superagent/store.js';
import { chatAppLink, threadAppLink, type Brand } from '../im/lark/lark-hosts.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import { parseAntigravitySystemMessage } from './antigravity-transcript.js';
import { parseCodexSubagentActivity } from './codex-transcript.js';
import { DISPATCH_TASK_TREE_CARDS_FILE } from './dispatch-task-tree-card.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';
import { readSessionsByRoots } from './session-store.js';
import {
  antigravityEventUpperBound,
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
  kind: 'subtopic' | 'subagent' | 'superagent';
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
const SUBAGENT_CACHE_MAX = 4096;
const MAX_DISPLAY_SUBAGENTS = 12;
export const MAX_DISPLAY_SUPERAGENT_TICKETS = 8;
export const MAX_RECENT_DONE_SUPERAGENT_TICKETS = 3;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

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

function bindCodexSubagent(state: NativeSubagentFoldState, item: SubagentRecord, id: string): void {
  if (item.id !== id) {
    state.items.delete(item.id);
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
  observations.set(notice.fingerprint, generation);
  // 只认真实结算时间戳；没有时间戳时保持未知（undefined），由边界过滤 fail-open 保留，
  // 不能把 resume 下界当成完成时刻，否则会把本轮内才到达的无时间戳完成误过滤。
  const settledAtMs = eventTimeMs(entry);
  if (settledAtMs !== undefined) item.lastSettledAtMs = settledAtMs;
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
  item.agySettledByMs = antigravityEventUpperBound(entry.created_at);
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
        const startedAtMs = eventTimeMs(entry);
        state.items.set(id, {
          id, title: title || '子会话任务', ...(assignee ? { assignee } : {}), state: 'running',
          generation: 1,
          ...(startedAtMs !== undefined ? { generationStartedAtMs: startedAtMs } : {}),
        });
      } else if (block?.type === 'tool_result') {
        const id = typeof block.tool_use_id === 'string' ? block.tool_use_id.trim() : '';
        const existing = id ? state.items.get(id) : undefined;
        if (!existing) continue;
        if (block.is_error === true) {
          existing.state = 'failed';
          existing.lastSettledAtMs = eventTimeMs(entry);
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
        state.codexSeenInteracted.add(activity.itemId);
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
        state.codexMessageCalls.add(callId);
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
      } else if (name === 'manage_subagents') {
        const action = decodeMaybeJson(args?.Action);
        const ids = decodeMaybeJson(args?.ConversationIds);
        if (action === 'kill_all') {
          for (const item of state.items.values()) {
            settleAntigravityChild(item, 'closed', entry);
          }
        } else if (action === 'kill' && Array.isArray(ids)) {
          for (const id of ids) {
            if (typeof id === 'string' && state.items.has(id.toLowerCase())) {
              const item = state.items.get(id.toLowerCase())!;
              settleAntigravityChild(item, 'closed', entry);
            }
          }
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
      }
    }
    return;
  }

  const systemRecord = type === 'SYSTEM_MESSAGE' || (type === 'USER_INPUT' && entry.source === 'SYSTEM');
  if (systemRecord && typeof entry.content === 'string') {
    const { sender } = parseAntigravitySystemMessage(entry.content);
    const item = sender ? state.items.get(sender.toLowerCase()) : undefined;
    if (item) settleAntigravityChild(item, 'reported', entry);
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
  offset: number;
  fold: NativeSubagentFoldState;
}
const subagentFileCache = new Map<string, SubagentCacheEntry>();

export function __resetTaskProgressCacheForTest(): void {
  subagentFileCache.clear();
}

function enrichNativeSubagentTodos(
  mainTranscriptPath: string,
  kind: TodoDialect,
  children: TaskProgressChildItem[],
): TaskProgressChildItem[] {
  if (children.length === 0) return children;
  if (kind === 'antigravity') {
    const logsDir = dirname(mainTranscriptPath);
    const sysDir = dirname(logsDir);
    const convDir = dirname(sysDir);
    const brainRoot = dirname(convDir);
    return children.map(child => {
      if (!UUID_RE.test(child.id)) return child;
      const childLogs = join(brainRoot, child.id, '.system_generated', 'logs');
      const fullPath = join(childLogs, 'transcript_full.jsonl');
      const compactPath = join(childLogs, 'transcript.jsonl');
      const target = isRegularFileNoFollow(fullPath) ? fullPath : isRegularFileNoFollow(compactPath) ? compactPath : null;
      if (!target) return child;
      const todos = readOpenTodosFromPath(target, 'antigravity');
      return todos ? { ...child, todos: { done: todos.done, total: todos.total } } : child;
    });
  }
  if (kind === 'claude') {
    const subDir = join(dirname(mainTranscriptPath), basename(mainTranscriptPath, '.jsonl'), 'subagents');
    if (!isDirectoryNoFollow(subDir)) return children;
    let files: string[] = [];
    try {
      files = readdirSync(subDir).filter(f => f.endsWith('.meta.json')).slice(0, 16);
    } catch {
      return children;
    }
    const byToolUseId = new Map<string, string>();
    for (const metaFile of files) {
      const metaPath = join(subDir, metaFile);
      if (!isRegularFileNoFollow(metaPath)) continue;
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { toolUseId?: string };
        if (typeof meta?.toolUseId === 'string') {
          byToolUseId.set(meta.toolUseId, join(subDir, metaFile.replace(/\.meta\.json$/, '.jsonl')));
        }
      } catch {
        continue;
      }
    }
    if (byToolUseId.size === 0) return children;
    return children.map(child => {
      const jsonl = byToolUseId.get(child.id);
      if (!jsonl || !isRegularFileNoFollow(jsonl)) return child;
      const todos = readOpenTodosFromPath(jsonl, 'claude');
      return todos ? { ...child, todos: { done: todos.done, total: todos.total } } : child;
    });
  }
  return children;
}

function isRegularFileNoFollow(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectoryNoFollow(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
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

  const { path, dialect: kind } = resolved;
  let st: Stats | null = null;
  try {
    st = statSync(path);
  } catch {
    st = null;
  }
  if (!st || !st.isFile() || st.size > MAX_TRANSCRIPT_BYTES) {
    subagentFileCache.delete(path);
    return [];
  }

  const cached = subagentFileCache.get(path);
  if (cached && cached.dev === st.dev && cached.ino === st.ino && cached.fold.kind === kind && st.size >= cached.offset) {
    if (st.size > cached.offset) {
      let scanError = false;
      const cursor = scanJsonlFromOffset(path, cached.offset, {
        endOffset: st.size,
        onLine: line => foldSubagentJsonLine(cached.fold, line),
        onError: () => { scanError = true; },
      });
      if (!cursor || scanError) {
        subagentFileCache.delete(path);
        return readColdSubagents(path, st, kind, q);
      }
      cached.offset = cursor.newOffset;
    }
    return enrichNativeSubagentTodos(path, kind, finalizeSubagentFold(cached.fold, q));
  }

  return enrichNativeSubagentTodos(path, kind, readColdSubagents(path, st, kind, q));
}

function readColdSubagents(path: string, st: Stats, kind: TodoDialect, boundary: SubagentTurnBoundary): TaskProgressChildItem[] {
  const fold = newSubagentFoldState(kind);
  let scanError = false;
  const cursor = scanJsonlFromOffset(path, 0, {
    endOffset: st.size,
    onLine: line => foldSubagentJsonLine(fold, line),
    onError: () => { scanError = true; },
  });
  if (!cursor || scanError) {
    subagentFileCache.delete(path);
    return [];
  }
  if (subagentFileCache.size >= SUBAGENT_CACHE_MAX && !subagentFileCache.has(path)) {
    const oldest = subagentFileCache.keys().next().value;
    if (oldest !== undefined) subagentFileCache.delete(oldest);
  }
  subagentFileCache.set(path, { dev: st.dev, ino: st.ino, offset: cursor.newOffset, fold });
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

function readJsonRecordSafe(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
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
  const registry = readJsonRecordSafe(join(opts.dataDir, 'orchestrate-dispatch.json')) as DispatchRegistry;
  const orchRoots = new Set<string>();
  for (const [root, raw] of Object.entries(registry)) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)
      && (raw as Record<string, unknown>).orchSessionId === opts.orchSessionId) {
      orchRoots.add(root);
    }
  }
  if (orchRoots.size === 0) return [];

  const cardsStore = readJsonRecordSafe(join(opts.dataDir, DISPATCH_TASK_TREE_CARDS_FILE));
  const cardRec = cardsStore[opts.orchSessionId];
  const threadIds = cardRec && typeof cardRec === 'object' && !Array.isArray(cardRec)
    && (cardRec as Record<string, unknown>).threadIds
    && typeof (cardRec as Record<string, unknown>).threadIds === 'object'
    ? (cardRec as { threadIds: Record<string, string> }).threadIds
    : undefined;

  const childSessions = readSessionsByRoots(orchRoots, { dataDir: opts.dataDir });
  const mergedThreadIds: Record<string, string> = { ...(threadIds ?? {}) };
  for (const s of childSessions) {
    if (s.rootMessageId && !mergedThreadIds[s.rootMessageId] && isNativeTopicId(s.larkThreadId)) {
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

// ── SuperAgent 子工单进度读取 ────────────────────────────────────────────────

interface SuperAgentTicketProgressRow {
  ticket_id: string;
  seq: number;
  title: string;
  status: SuperAgentTicketStatus;
  origin_chat_id: string;
  origin_root_message_id: string | null;
  worker_app_id: string | null;
  worker_chat_id: string | null;
  worker_thread_root: string | null;
  worker_thread_id: string | null;
  worker_session_id: string | null;
  last_routed_at: number;
  updated_at: number;
}

function mapSuperAgentStatusToChildState(status: SuperAgentTicketStatus): TaskTreeNodeState {
  switch (status) {
    case 'running':
      return 'running';
    case 'waiting':
      return 'waiting';
    case 'done':
      return 'done';
    case 'closed':
      return 'closed';
    case 'open':
    default:
      return 'dispatched';
  }
}

function formatSuperAgentTicketTitle(ticketId: string, rawTitle: string): string {
  const cleaned = cleanLabel(rawTitle, 60);
  if (!cleaned) return `#${ticketId}`;
  const escapedId = ticketId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alreadyPrefixed = new RegExp(`^#?${escapedId}(?:\\b|\\s|[:：\\-—])`, 'i').test(cleaned);
  return alreadyPrefixed
    ? (cleaned.startsWith('#') ? cleaned : `#${cleaned}`)
    : `#${ticketId} ${cleaned}`;
}

export function collectSuperAgentTicketProgress(opts: {
  routerAppId: string;
  sessionId?: string;
  chatId?: string;
  rootMessageId?: string;
  superAgentConfig?: SuperAgentConfig;
  dataDir: string;
  localAppIds?: ReadonlySet<string>;
  botDisplayName?: (larkAppId: string) => string | undefined;
  brand?: Brand;
  fresh?: boolean;
  excludeThreadRoots?: ReadonlySet<string>;
  excludeUrls?: ReadonlySet<string>;
  maxTickets?: number;
  maxRecentDone?: number;
}): TaskProgressChildItem[] {
  if (!opts.routerAppId) return [];
  if (opts.superAgentConfig?.enabled !== true) return [];
  // Chat-scope sessions persist chatId as a seed in rootMessageId. It is not a
  // thread anchor; treating it as one would hide every unified/per-chat list.
  const rootMessageId = opts.rootMessageId && opts.rootMessageId !== opts.chatId
    ? opts.rootMessageId
    : undefined;
  const dbPath = superAgentDbPath(opts.dataDir);
  if (!existsSync(dbPath)) return [];

  const maxTickets = Math.max(1, Math.min(MAX_DISPLAY_SUBAGENTS, opts.maxTickets ?? MAX_DISPLAY_SUPERAGENT_TICKETS));
  const maxRecentDone = Math.max(0, Math.min(maxTickets, opts.maxRecentDone ?? MAX_RECENT_DONE_SUPERAGENT_TICKETS));

  type ChildSession = ReturnType<typeof readSessionsByRoots>[number];
  type Candidate = { row: SuperAgentTicketProgressRow; childSession?: ChildSession; url?: string };

  const brand = opts.brand ?? 'feishu';
  const pageCandidates = (page: SuperAgentTicketProgressRow[]): Candidate[] => {
    const rootFiltered = page.filter(row =>
      !(row.worker_thread_root && opts.excludeThreadRoots?.has(row.worker_thread_root)));
    const workerRoots = new Set<string>();
    for (const row of rootFiltered) {
      if (row.worker_thread_root) workerRoots.add(row.worker_thread_root);
    }
    const childSessions: ChildSession[] = workerRoots.size > 0
      ? readSessionsByRoots(workerRoots, { dataDir: opts.dataDir })
      : [];
    const byRoot = new Map<string, ChildSession[]>();
    for (const session of childSessions) {
      if (!session.rootMessageId) continue;
      const list = byRoot.get(session.rootMessageId) ?? [];
      list.push(session);
      byRoot.set(session.rootMessageId, list);
    }

    const candidates: Candidate[] = [];
    for (const row of rootFiltered) {
      const sessions = row.worker_thread_root ? (byRoot.get(row.worker_thread_root) ?? []) : [];
      const childSession = (row.worker_session_id
        ? sessions.find(session => session.sessionId === row.worker_session_id)
        : undefined)
        ?? sessions.find(session => session.status === 'active' && (!row.worker_app_id || session.larkAppId === row.worker_app_id))
        ?? sessions.find(session => !row.worker_app_id || session.larkAppId === row.worker_app_id);
      const threadId = (row.worker_thread_id && isNativeTopicId(row.worker_thread_id)
        ? row.worker_thread_id
        : undefined)
        ?? (childSession && isNativeTopicId(childSession.larkThreadId)
          ? childSession.larkThreadId
          : undefined);
      let url: string | undefined;
      if (row.worker_chat_id) {
        if (threadId) {
          url = threadAppLink(row.worker_chat_id, threadId, brand);
        } else if (row.worker_chat_id !== row.origin_chat_id) {
          url = chatAppLink(row.worker_chat_id, brand);
        }
      }
      if (url && opts.excludeUrls?.has(url)) continue;
      candidates.push({ row, ...(childSession ? { childSession } : {}), ...(url ? { url } : {}) });
    }
    return candidates;
  };

  let db: DatabaseSyncLike | undefined;
  let transactionOpen = false;
  let candidates: Candidate[] = [];
  try {
    db = openDatabaseSyncOrThrow(dbPath, { readOnly: true });
    const database = db;
    // Deferred BEGIN keeps router-state, active/done and every keyset page on one
    // SQLite snapshot. The first SELECT establishes it; no write lock is taken.
    database.exec('BEGIN');
    transactionOpen = true;

    // Worker 子话题 / 子任务群会话自身不展示父 Router 的工单列表，避免嵌套噪声。
    if (opts.sessionId || (opts.chatId && rootMessageId)) {
      const workerCheck = opts.sessionId && opts.chatId && rootMessageId
        ? database.prepare(`
            SELECT 1 FROM sa_tickets
            WHERE worker_session_id = ?
               OR (worker_app_id = ? AND worker_chat_id = ? AND worker_thread_root = ?)
            LIMIT 1
          `).get(opts.sessionId, opts.routerAppId, opts.chatId, rootMessageId)
        : opts.sessionId
          ? database.prepare('SELECT 1 FROM sa_tickets WHERE worker_session_id = ? LIMIT 1').get(opts.sessionId)
          : database.prepare(`
              SELECT 1 FROM sa_tickets
              WHERE worker_app_id = ? AND worker_chat_id = ? AND worker_thread_root = ?
              LIMIT 1
            `).get(opts.routerAppId, opts.chatId!, rootMessageId!);
      if (workerCheck) return [];
    }

    let persistedHomeChatId: string | undefined;
    try {
      const stateRow = database
        .prepare('SELECT home_chat_id FROM sa_router_state WHERE router_app_id = ?')
        .get(opts.routerAppId) as { home_chat_id?: string | null } | undefined;
      if (typeof stateRow?.home_chat_id === 'string' && stateRow.home_chat_id.trim()) {
        persistedHomeChatId = stateRow.home_chat_id.trim();
      }
    } catch {
      // 旧库无 sa_router_state 表时降级忽略。
    }

    const cfg = opts.superAgentConfig;
    const isUnified = isUnifiedRouterMode(cfg);
    let scopeWhere = 'router_app_id = ?';
    const scopeParams: string[] = [opts.routerAppId];

    if (isUnified) {
      // 全局查询只允许落在已解析且精确匹配的 unified home；状态缺失时 fail closed。
      if (rootMessageId) return [];
      if (cfg && opts.chatId && isExcludedChatId(cfg, opts.chatId)) return [];
      const excluded = new Set(cfg?.excludedChatIds ?? []);
      const configuredHome = cfg?.routerHomeChatId && !excluded.has(cfg.routerHomeChatId)
        ? cfg.routerHomeChatId
        : undefined;
      const validPersistedHome = persistedHomeChatId && !excluded.has(persistedHomeChatId)
        ? persistedHomeChatId
        : undefined;
      const firstGlobalHome = cfg?.globalChatIds?.find(id => !excluded.has(id));
      const homeChatId = configuredHome ?? validPersistedHome ?? firstGlobalHome;
      if (!homeChatId || !opts.chatId || opts.chatId !== homeChatId) return [];
    } else {
      if (!opts.chatId) return [];
      if (cfg && isExcludedChatId(cfg, opts.chatId)) return [];
      scopeWhere += ' AND origin_chat_id = ?';
      scopeParams.push(opts.chatId);
      if (rootMessageId) {
        // 普通群 new-topic / chat-topic 的 SuperAgent 工单只保存了话题开场
        // message id；仅在这个 id 与当前 root 精确相等时作为 NULL anchor 回退，
        // 不能退化为整群查询，也不能把后续消息误认成别的话题 root。
        scopeWhere += ` AND (
          origin_root_message_id = ?
          OR (origin_root_message_id IS NULL AND origin_message_id = ?)
        )`;
        scopeParams.push(rootMessageId, rootMessageId);
      }
    }

    const selectCols = `
      ticket_id, seq, title, status, origin_chat_id, origin_root_message_id,
      worker_app_id, worker_chat_id, worker_thread_root, worker_thread_id, worker_session_id,
      last_routed_at, updated_at
    `;
    const pageSize = Math.max(MAX_DISPLAY_SUPERAGENT_TICKETS, maxTickets);
    const readCandidates = (done: boolean, target: number): Candidate[] => {
      const selected: Candidate[] = [];
      let cursor: SuperAgentTicketProgressRow | undefined;
      while (selected.length < target) {
        const params: Array<string | number> = [...scopeParams];
        let cursorWhere = '';
        if (cursor) {
          if (done) {
            cursorWhere += ` AND (
              updated_at < ? OR (updated_at = ? AND (
                last_routed_at < ? OR (last_routed_at = ? AND seq < ?)
              ))
            )`;
            params.push(cursor.updated_at, cursor.updated_at, cursor.last_routed_at, cursor.last_routed_at, cursor.seq);
          } else {
            cursorWhere += ' AND (last_routed_at < ? OR (last_routed_at = ? AND seq < ?))';
            params.push(cursor.last_routed_at, cursor.last_routed_at, cursor.seq);
          }
        }
        const page = database.prepare(`
          SELECT ${selectCols}
          FROM sa_tickets
          WHERE ${scopeWhere} AND ${done ? "status = 'done'" : "status IN ('open', 'running', 'waiting')"}
          ${cursorWhere}
          ORDER BY ${done ? 'updated_at DESC, last_routed_at DESC, seq DESC' : 'last_routed_at DESC, seq DESC'}
          LIMIT ?
        `).all(...params, pageSize) as unknown as SuperAgentTicketProgressRow[];
        if (page.length === 0) break;
        for (const candidate of pageCandidates(page)) {
          selected.push(candidate);
          if (selected.length === target) break;
        }
        cursor = page[page.length - 1]!;
        if (page.length < pageSize) break;
      }
      return selected;
    };

    // 去重发生在显示配额结算之前；keyset 分页持续补抓，避免重叠项耗尽 LIMIT。
    const active = readCandidates(false, maxTickets);
    const doneTarget = Math.min(maxRecentDone, maxTickets - active.length);
    candidates = doneTarget > 0 ? [...active, ...readCandidates(true, doneTarget)] : active;
    database.exec('COMMIT');
    transactionOpen = false;
  } catch {
    return [];
  } finally {
    if (transactionOpen) {
      try { db?.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    try { db?.close(); } catch { /* ignore */ }
  }

  const result: TaskProgressChildItem[] = [];
  for (const candidate of candidates) {
    const { row, childSession, url } = candidate;
    let childTodos: { done: number; total: number } | undefined;
    if (childSession && (!opts.localAppIds || !childSession.larkAppId || opts.localAppIds.has(childSession.larkAppId))) {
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

    const primaryAppId = row.worker_app_id ?? childSession?.larkAppId;
    const assignee = primaryAppId ? opts.botDisplayName?.(primaryAppId) : undefined;
    result.push({
      kind: 'superagent',
      id: row.ticket_id,
      title: formatSuperAgentTicketTitle(row.ticket_id, row.title),
      ...(assignee ? { assignee } : {}),
      state: mapSuperAgentStatusToChildState(row.status),
      ...(childTodos ? { todos: childTodos } : {}),
      ...(url ? { url } : {}),
    });
  }
  return result;
}

export function readSessionTaskProgress(opts: {
  sessionId: string;
  cliId: CliId | 'unknown' | undefined;
  cliSessionId?: string;
  cwd?: string;
  larkAppId?: string;
  chatId?: string;
  rootMessageId?: string;
  superAgentConfig?: SuperAgentConfig;
  dataDir?: string;
  localAppIds?: ReadonlySet<string>;
  botDisplayName?: (larkAppId: string) => string | undefined;
  brand?: Brand;
  fresh?: boolean;
  turnReceivedAtMs?: number;
  planSinceMs?: number | null;
  /** Claude: steps and children that finished before this belong to an earlier turn. */
  turnStartedAtMs?: number;
  /** Antigravity: exact native USER_INPUT evidence resolves same-second ownership ambiguity. */
  turnNativeInputObserved?: boolean;
}): SessionTaskProgressSnapshot {
  const turnSinceMs = opts.cliId === 'antigravity'
    ? (opts.turnNativeInputObserved === true
      ? opts.turnStartedAtMs ?? opts.turnReceivedAtMs
      : opts.turnReceivedAtMs ?? opts.turnStartedAtMs)
    : opts.turnStartedAtMs;
  const todos = opts.planSinceMs === null ? null : readSessionOpenTodos({
    cliId: opts.cliId,
    sessionId: opts.sessionId,
    cliSessionId: opts.cliSessionId,
    cwd: opts.cwd,
    larkAppId: opts.larkAppId,
    fresh: opts.fresh,
  }, opts.planSinceMs ?? turnSinceMs, { agyNativeInputObserved: opts.turnNativeInputObserved });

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

  const excludeThreadRoots = new Set(subtopics.map(item => item.id));
  const excludeUrls = new Set(subtopics.map(item => item.url).filter((u): u is string => Boolean(u)));
  const superAgentTickets = opts.dataDir && opts.larkAppId
    ? collectSuperAgentTicketProgress({
        routerAppId: opts.larkAppId,
        sessionId: opts.sessionId,
        chatId: opts.chatId,
        rootMessageId: opts.rootMessageId,
        superAgentConfig: opts.superAgentConfig,
        dataDir: opts.dataDir,
        localAppIds: opts.localAppIds,
        botDisplayName: opts.botDisplayName,
        brand: opts.brand,
        fresh: opts.fresh,
        excludeThreadRoots,
        excludeUrls,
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

  const existingChildren = [...subtopics, ...superAgentTickets];
  // 不改变未启用 SuperAgent 时的既有优先级。新增工单参与时，dispatch/SA 与
  // native 的 active/failed 行都先于已结算行；native attention 行有保留槽位，
  // 但已结算 native 不再反过来挤掉仍在运行的 dispatch/SA。
  const needsAttention = (child: TaskProgressChildItem) =>
    !isTaskProgressChildSettled(child) || child.state === 'failed';
  const existingAttention = existingChildren.filter(needsAttention);
  const nativeAttention = subagents.filter(needsAttention);
  const nativeSlots = Math.min(
    nativeAttention.length,
    Math.max(1, MAX_DISPLAY_SUBAGENTS - existingAttention.length),
  );
  const children = superAgentTickets.length > 0
    ? [
        ...existingAttention.slice(0, MAX_DISPLAY_SUBAGENTS - nativeSlots),
        ...nativeAttention.slice(0, nativeSlots),
        ...existingChildren.filter(child => !needsAttention(child)),
        ...subagents.filter(child => !needsAttention(child)),
      ].slice(0, MAX_DISPLAY_SUBAGENTS)
    : [...subtopics, ...subagents].slice(0, MAX_DISPLAY_SUBAGENTS);

  return {
    todos,
    children,
  };
}
