// 任务态（openTodos）：从 CLI transcript 里提取「当前 TODO / 步骤计划完成度」。
//
// 会话状态重设计 P2：运行态（进程忙/闲）与任务态（活干完没）正交。运行态已由
// worker 的 readyPattern/busyPattern 探测；任务态这里从 CLI 自己维护的待办列表读：
//   - Claude Code / Cursor / Coco：`TodoWrite` 工具调用，input.todos[] 每项 {content,status,activeForm}
//     （及 Claude 内建 TaskCreate / TaskUpdate 增量事件）
//   - Codex / TraeX：`update_plan` 函数调用，arguments.plan[] 每项 {step,status}
//   - Antigravity：`PLANNER_RESPONSE` 内 `update_steps` 工具调用，args.steps[] 每项 {title,status}
//   - Qoder CLI：`TodoWrite` / `todo_write` / `plan` / `update_plan` 工具调用、ACP `plan` 记录，
//     及 Qoder 内建 TaskCreate / TaskUpdate 增量事件（`cancelled` / `canceled` 归入 completed）
// 整表快照型工具取 transcript 里最后一次调用即当前状态；status 口径统一为
// pending / in_progress / completed（Antigravity 的 done/skipped 与 Qoder 的 cancelled 归入 completed，failed 单标 failed:true）。
//
// 读不到（其它 CLI、无 transcript、从未写过 todo）返回 null —— 由调用方标「未知/不
// 支持」，绝不硬猜完成度。纯解析函数 parseOpenTodos 无 fs 依赖，便于单测。
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, type Stats } from 'node:fs';
import { resolve } from 'node:path';
import { scanJsonlFromFd } from './jsonl-cursor.js';
import { resolveSessionTranscriptPath, type TranscriptPathQuery } from './transcript-resolver.js';
import { CursorFooterRunTracker } from './cursor-footer-run.js';
import { openQoderJsonlNoSymlinks } from './qoder-usage.js';
import { openSafeRegularFileFd } from './safe-transcript-open.js';
import { eventTimeMs, isClaudeUserInterruptEvent } from './claude-transcript.js';
import type { CliId } from '../adapters/cli/types.js';

const MAX_TODO_ITEMS = 500;
const MAX_TRACKED_TASKS = 1024;
const MAX_PENDING_CREATES = 512;
const MAX_REOPEN_ORDER_ENTRIES = 2048;
const MAX_IDENTITY_RAW_CHARS = 512;
const IDENTITY_PREFIX_CHARS = 256;
const MAX_TASK_TEXT_CHARS = 4096;

const hasOwn = Object.prototype.hasOwnProperty;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj)) return undefined;
  return hasOwn.call(obj, key) ? obj[key] : undefined;
}

/** 仅转换安全原始类型为字符串，绝不调用不可信对象的 toString()/valueOf()。 */
function safePrimitiveText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return String(value);
  return '';
}

function boundStoredText(normalized: string): string {
  return normalized.length > MAX_TASK_TEXT_CHARS ? normalized.slice(0, MAX_TASK_TEXT_CHARS) : normalized;
}

/** 有界身份键：短文本直接保留归一化全文，超长文本折叠为前缀 + SHA-256 摘要，
 *  兼顾 >120 字精确区分与常驻缓存键长封顶。 */
function todoIdentityKey(normalizedFullText: string): string {
  if (normalizedFullText.length <= MAX_IDENTITY_RAW_CHARS) return normalizedFullText;
  const digest = createHash('sha256').update(normalizedFullText).digest('hex');
  return `${normalizedFullText.slice(0, IDENTITY_PREFIX_CHARS)}#${digest}`;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function cloneOpenTodos(todos: OpenTodos | null): OpenTodos | null {
  if (!todos) return null;
  return {
    total: todos.total,
    done: todos.done,
    remaining: todos.remaining,
    hasInProgress: todos.hasInProgress,
    items: todos.items.map(item => ({
      status: item.status,
      ...(item.failed ? { failed: true as const } : {}),
      text: item.text,
    })),
  };
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed';
export type TodoDialect = 'claude' | 'codex' | 'antigravity' | 'qoder';

/** 单条 TODO：状态 + 文字。文字来源随方言不同：Claude TodoWrite 的 content、
 *  Task* 的 subject、Codex update_plan 的 step、Antigravity update_steps 的 title。 */
export interface TodoItem {
  status: TodoStatus;
  text: string;
  failed?: true;
}

export interface OpenTodos {
  /** 待办总数（当前快照里的全部条目）。 */
  total: number;
  /** 已完成条目数。 */
  done: number;
  /** 未完成条目数（pending + in_progress）。 */
  remaining: number;
  /** 是否有一项正在进行（in_progress）—— 供 UI 高亮「正在做这一步」。 */
  hasInProgress: boolean;
  /** 每条 TODO 的状态与文字（按原始顺序），供 UI 悬浮展开清单或嵌入飞书卡片。 */
  items: TodoItem[];
}

function normalizeTodoStatus(value: unknown): { status: TodoStatus; failed?: true } | null {
  if (value === 'pending' || value === 'in_progress' || value === 'completed') return { status: value };
  return null;
}

function normalizeAntigravityStepStatus(value: unknown): { status: TodoStatus; failed?: true } | null {
  if (value === 'pending' || value === 'in_progress' || value === 'completed') return { status: value };
  if (value === 'done' || value === 'skipped') return { status: 'completed' };
  if (value === 'failed') return { status: 'pending', failed: true };
  return null;
}

function normalizeQoderTodoStatus(value: unknown): { status: TodoStatus; failed?: true } | null {
  if (typeof value !== 'string') return null;
  const norm = value.trim().toLowerCase();
  if (norm === 'pending' || norm === 'in_progress' || norm === 'completed') return { status: norm };
  if (norm === 'cancelled' || norm === 'canceled') return { status: 'completed' };
  return null;
}

function pickFirstNonEmptyText(...values: unknown[]): string {
  for (const v of values) {
    const text = safePrimitiveText(v);
    if (text.trim().length > 0) return text;
  }
  return '';
}

function summarizeQoderItems(items: readonly unknown[]): OpenTodos | null {
  return summarizeBounded(items, item => ({
    norm: normalizeQoderTodoStatus(ownProp(item, 'status')),
    text: pickFirstNonEmptyText(
      ownProp(item, 'content'),
      ownProp(item, 'subject'),
      ownProp(item, 'activeForm'),
      ownProp(item, 'title'),
      ownProp(item, 'step'),
    ),
  }));
}

/** 归一化文字：仅接受安全原始值、折叠空白、trim，不截断（跨来源身份关联用全文，避免长名碰撞）。 */
function normalizeTodoText(v: unknown): string {
  return safePrimitiveText(v).replace(/\s+/g, ' ').trim();
}

/** 清洗单条文字：归一化后限长（防超长步骤撑爆浮层与卡片）。截断只用于展示。 */
function cleanTodoText(v: unknown): string {
  const t = normalizeTodoText(v);
  return t.length > 120 ? `${t.slice(0, 119)}…` : t;
}

/** 把一组原始项边过滤边折叠成完成度 + 清单，受 MAX_TODO_ITEMS 封顶。无任何有效状态返回 null
 *  （= 没有有效待办快照，别当成「0 项已交付」，那会让刚清空 todo 的会话和从没建 todo 的会话表现一致）。 */
function summarizeBounded<T>(
  rawItems: readonly T[],
  extract: (raw: T) => { norm: { status: TodoStatus; failed?: true } | null; text?: unknown },
): OpenTodos | null {
  let done = 0;
  let hasInProgress = false;
  const items: TodoItem[] = [];
  for (let i = 0; i < rawItems.length && items.length < MAX_TODO_ITEMS; i++) {
    const { norm, text } = extract(rawItems[i]!);
    if (norm === null) continue;
    if (norm.status === 'completed') done++;
    else if (norm.status === 'in_progress') hasInProgress = true;
    items.push({
      status: norm.status,
      ...(norm.failed ? { failed: true as const } : {}),
      text: cleanTodoText(text),
    });
  }
  if (items.length === 0) return null;
  return { total: items.length, done, remaining: items.length - done, hasInProgress, items };
}

function summarize(entries: Array<{ norm: { status: TodoStatus; failed?: true } | null; text?: unknown }>): OpenTodos | null {
  return summarizeBounded(entries, entry => entry);
}

function parseObject(raw: unknown): Record<string, unknown> | null {
  if (isPlainRecord(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseArray(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 取 Claude/Cursor/Coco 方言的 content blocks。CoCo 的 events.jsonl 比
 *  Claude 多包一层 envelope：真实结构是 `entry.message.message.content`
 *  （见 src/services/coco-transcript.ts parseCocoBridgeEvent 与
 *  test/coco-transcript.test.ts 夹具）；只读 `entry.message.content`
 *  会让 CoCo 的 todo_write 永远解析为 null。 */
function claudeContentBlocks(entry: unknown): unknown[] | null {
  const outer = ownProp(entry, 'message');
  const outerContent = ownProp(outer, 'content');
  if (Array.isArray(outerContent)) return outerContent;
  const inner = ownProp(outer, 'message');
  const innerContent = ownProp(inner, 'content');
  if (Array.isArray(innerContent)) return innerContent;
  return null;
}

function extractQoderPlanPayload(entry: unknown): Record<string, unknown> | null {
  if (ownProp(entry, 'sessionUpdate') === 'plan' || ownProp(entry, 'type') === 'plan') {
    return isPlainRecord(entry) ? entry : null;
  }
  const update = ownProp(entry, 'update');
  if (isPlainRecord(update) && ownProp(update, 'sessionUpdate') === 'plan') return update;
  const paramsUpdate = ownProp(ownProp(entry, 'params'), 'update');
  if (isPlainRecord(paramsUpdate) && ownProp(paramsUpdate, 'sessionUpdate') === 'plan') return paramsUpdate;
  return null;
}

/** 从单条已解析的 transcript 记录里取 todo 快照；不是 todo 记录返回 null。
 *  Claude / Cursor / Coco：assistant 消息里 name==='TodoWrite' / 'todo_write' 的 tool_use，input.todos[]。
 *  Codex / TraeX：response_item 里 payload.type==='function_call' 且 name==='update_plan'，arguments.plan[]。
 *  Antigravity：PLANNER_RESPONSE 里 tool_calls[].name==='update_steps'，args.steps[]（兼容 compact JSON 字符串）。 */
export function todoSnapshotFromEntry(entry: any, kind: TodoDialect): OpenTodos | null {
  if (!isPlainRecord(entry)) return null;

  if (kind === 'claude') {
    const content = claudeContentBlocks(entry);
    if (!content) return null;
    let latest: OpenTodos | null = null;
    for (const block of content) {
      if (ownProp(block, 'type') !== 'tool_use') continue;
      const rawName = ownProp(block, 'name');
      const name = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
      if (name !== 'todowrite' && name !== 'todo_write') continue;
      const todos = ownProp(ownProp(block, 'input'), 'todos');
      if (!Array.isArray(todos)) continue;
      latest = summarizeBounded(todos, t => ({
        norm: normalizeTodoStatus(ownProp(t, 'status')),
        text: safePrimitiveText(
          ownProp(t, 'content') ?? ownProp(t, 'activeForm') ?? ownProp(t, 'title') ?? ownProp(t, 'step'),
        ),
      })) ?? latest;
    }
    return latest;
  }

  if (kind === 'antigravity') {
    if (ownProp(entry, 'type') !== 'PLANNER_RESPONSE') return null;
    const toolCalls = ownProp(entry, 'tool_calls');
    if (!Array.isArray(toolCalls)) return null;
    let latest: OpenTodos | null = null;
    for (const call of toolCalls) {
      const fnObj = ownProp(call, 'function');
      const rawName = ownProp(call, 'name') ?? ownProp(fnObj, 'name');
      const name = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
      if (name !== 'update_steps') continue;
      const args = parseObject(ownProp(call, 'args') ?? ownProp(fnObj, 'arguments'));
      const steps = parseArray(ownProp(args, 'steps'));
      if (!steps) continue;
      latest = summarizeBounded(steps, s => ({
        norm: normalizeAntigravityStepStatus(ownProp(s, 'status')),
        text: safePrimitiveText(ownProp(s, 'title') ?? ownProp(s, 'step') ?? ownProp(s, 'content')),
      })) ?? latest;
    }
    return latest;
  }

  if (kind === 'qoder') {
    if (ownProp(entry, 'isSidechain') === true) return null;
    let latest: OpenTodos | null = null;
    const planPayload = extractQoderPlanPayload(entry);
    if (planPayload) {
      const items = parseArray(
        ownProp(planPayload, 'entries')
        ?? ownProp(planPayload, 'todos')
        ?? ownProp(planPayload, 'plan')
        ?? ownProp(planPayload, 'steps'),
      );
      if (items) latest = summarizeQoderItems(items) ?? latest;
    }
    const content = claudeContentBlocks(entry);
    if (content) {
      for (const block of content) {
        if (ownProp(block, 'type') !== 'tool_use') continue;
        const rawName = ownProp(block, 'name');
        const name = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
        if (name !== 'todowrite' && name !== 'todo_write' && name !== 'update_plan' && name !== 'plan') continue;
        const input = parseObject(ownProp(block, 'input') ?? ownProp(block, 'arguments'));
        const items = parseArray(
          ownProp(input, 'todos')
          ?? ownProp(input, 'plan')
          ?? ownProp(input, 'entries')
          ?? ownProp(input, 'steps'),
        );
        if (!items) continue;
        latest = summarizeQoderItems(items) ?? latest;
      }
    }
    return latest;
  }

  // codex / traex
  const payload = ownProp(entry, 'payload');
  if (ownProp(entry, 'type') !== 'response_item' || ownProp(payload, 'type') !== 'function_call') return null;
  const rawName = ownProp(payload, 'name');
  const name = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
  if (name !== 'update_plan') return null;
  const args = parseObject(ownProp(payload, 'arguments') ?? ownProp(payload, 'input'));
  const plan = ownProp(args, 'plan');
  if (!Array.isArray(plan)) return null;
  return summarizeBounded(plan, p => ({
    norm: normalizeTodoStatus(ownProp(p, 'status')),
    text: safePrimitiveText(ownProp(p, 'step')),
  }));
}

/** 增量折叠状态：把「整份 transcript → 当前任务态」拆成「逐行 fold + 末态 finalize」，
 *  这样全量解析(parseOpenTodos)与增量游标读(readSessionOpenTodos)共用同一套语义，
 *  且可跨多次读盘只 fold 新追加的行。 */
interface ClaudeTaskEntry {
  status: TodoStatus;
  failed?: true;
  text: string;
  identityKey: string;
  completedAtMs?: number;
  completedOrder?: number;
  abandonedAtMs?: number;
}
interface PendingCreateEntry {
  text: string;
  identityKey: string;
}
interface ClaudeTaskState {
  /** `completedAtMs`：进入已完成的时刻；`abandonedAtMs`：没做完时用户停止了那一轮的时刻。仅 claude 方言记录。 */
  tasks: Map<string, ClaudeTaskEntry>;
  pendingCreate: Map<string, PendingCreateEntry>;
  sawAnyTask: boolean;
}
export interface TodoFoldState {
  kind: TodoDialect;
  latestSnapshot: OpenTodos | null;
  /** Timestamp of the plan itself, never the file mtime or a later tool event. */
  planAtMs?: number;
  /** Claude：与 latestSnapshot.items 逐项对应的完成时刻（未完成或无时间戳为 undefined）。 */
  snapshotCompletedAtMs?: Array<number | undefined>;
  /** Claude：与 latestSnapshot.items 对齐的有界身份键（短文本全文、长文本前缀+摘要），供 earlier 链继承。 */
  snapshotFullTexts?: string[];
  /** Claude：latestSnapshot 写下之后用户停止了那一轮的时刻；下一份快照重新列出的就不算放弃。 */
  snapshotAbandonedAtMs?: number;
  /** Claude：未完成快照项的有界身份键 -> 最近一次重开块的单调块序。 */
  snapshotReopenOrder?: Map<string, number>;
  /** Claude：TaskUpdate 把任务重开为未完成的单调块序（按有界身份键），用于打断 earlier 快照完成链。 */
  taskReopenOrder?: Map<string, number>;
  /** Claude / Qoder：严格单调递增的块级顺序计数器，消除大 content 数组下的序号碰撞。 */
  orderSeq?: number;
  /** Claude / Qoder：最后一个变更快照块 / Task 块的块级顺序号，用于同 entry 内来源决胜。 */
  latestSnapshotOrder?: number;
  latestTaskOrder?: number;
  claudeTasks?: ClaudeTaskState;
  /** Claude / Qoder 顺序号：同时存在 TodoWrite/plan 与 TaskCreate/TaskUpdate 时取较新者。 */
  seq?: number;
  latestSnapshotSeq?: number;
  latestTaskSeq?: number;
}

export function newTodoFoldState(kind: TodoDialect): TodoFoldState {
  return {
    kind,
    latestSnapshot: null,
    claudeTasks: kind === 'claude' || kind === 'qoder'
      ? { tasks: new Map(), pendingCreate: new Map(), sawAnyTask: false }
      : undefined,
    ...(kind === 'claude' || kind === 'qoder' ? { seq: 0, orderSeq: 0, latestSnapshotSeq: 0, latestTaskSeq: 0 } : {}),
    ...(kind === 'claude' ? { snapshotReopenOrder: new Map<string, number>(), taskReopenOrder: new Map<string, number>() } : {}),
  };
}

function nextOrderSeq(state: TodoFoldState): number {
  const next = (state.orderSeq ?? 0) + 1;
  state.orderSeq = next;
  return next;
}

interface QueueBucket<T> {
  items: T[];
  head: number;
}

/** TodoWrite 每次重写整表：上一份里已完成的同名项沿用原完成时刻，新完成的记本条时间。
 *  若该完成实际先由 Task* 记录（同一任务跨来源，如 TaskUpdate 完成后又被 TodoWrite 重写），
 *  按有界身份键精确匹配 Task* 任务并补回完成时刻；身份不确定（被重开作废）时
 *  不借用，回退快照自身时间（fail-open）。
 *  `identityKeys[i]` 与 `snap.items[i]` 对齐。 */
function snapshotCompletionTimes(
  state: TodoFoldState,
  snap: OpenTodos,
  atMs: number | undefined,
  identityKeys?: Array<string | undefined>,
): Array<number | undefined> {
  const earlier = new Map<string, QueueBucket<number | undefined>>();
  const prevItems = state.latestSnapshot?.items;
  if (prevItems) {
    for (let i = 0; i < prevItems.length; i++) {
      const item = prevItems[i]!;
      if (item.status !== 'completed') continue;
      const identity = state.snapshotFullTexts?.[i] ?? todoIdentityKey(normalizeTodoText(item.text));
      let bucket = earlier.get(identity);
      if (!bucket) {
        bucket = { items: [], head: 0 };
        earlier.set(identity, bucket);
      }
      bucket.items.push(state.snapshotCompletedAtMs?.[i]);
    }
  }
  // Task* 候选按有界身份键分组，按块顺序 FIFO。
  const reopenOrder = state.snapshotReopenOrder;
  const taskQueues = new Map<string, QueueBucket<{ atMs: number; order: number }>>();
  for (const task of state.claudeTasks?.tasks.values() ?? []) {
    if (task.status !== 'completed' || task.completedAtMs === undefined) continue;
    const identity = task.identityKey;
    // 该任务完成块之后若有同名重开块，旧完成已被作废（块顺序，含同一 entry 内先后）。
    const reopenedOrder = reopenOrder?.get(identity);
    if (reopenedOrder !== undefined && task.completedOrder !== undefined && reopenedOrder > task.completedOrder) continue;
    let bucket = taskQueues.get(identity);
    if (!bucket) {
      bucket = { items: [], head: 0 };
      taskQueues.set(identity, bucket);
    }
    bucket.items.push({ atMs: task.completedAtMs, order: task.completedOrder ?? 0 });
  }
  for (const bucket of taskQueues.values()) {
    if (bucket.items.length > 1) {
      bucket.items.sort((a, b) => a.order - b.order || a.atMs - b.atMs);
    }
  }
  // Task 重开发生在上一快照之后时，该身份键的 earlier 完成链已被打断，不能继承旧时刻。
  const prevSnapshotOrder = state.latestSnapshotOrder ?? 0;
  const earlierBroken = (identity: string): boolean => {
    const taskReopenedAt = state.taskReopenOrder?.get(identity);
    return taskReopenedAt !== undefined && taskReopenedAt > prevSnapshotOrder;
  };
  return snap.items.map((item, i) => {
    if (item.status !== 'completed') return undefined;
    const identity = identityKeys?.[i] ?? todoIdentityKey(normalizeTodoText(item.text));
    if (!earlierBroken(identity)) {
      const bucket = earlier.get(identity);
      if (bucket && bucket.head < bucket.items.length) return bucket.items[bucket.head++];
    }
    const queue = taskQueues.get(identity);
    if (queue && queue.head < queue.items.length) return queue.items[queue.head++]!.atMs;
    return atMs;
  });
}

/** 用户停止了这一轮：没做完的步骤记下时刻，之后的轮次不再带上。 */
function abandonUnfinished(state: TodoFoldState, atMs: number | undefined): void {
  if (atMs === undefined) return;
  state.snapshotAbandonedAtMs ??= atMs;
  for (const task of state.claudeTasks?.tasks.values() ?? []) {
    if (task.status !== 'completed') task.abandonedAtMs ??= atMs;
  }
}

/** 把单条已解析记录折叠进状态（就地修改）。 */
export function foldTodoEntry(state: TodoFoldState, entry: any): void {
  if (!isPlainRecord(entry)) return;

  if (state.kind === 'claude') {
    // 请求副本会重复旧的工具调用且没有时间戳，折进来会打回状态、丢掉完成时刻。
    if (ownProp(entry, 'type') === 'api-request-blob') return;
    const seq = (state.seq ?? 0) + 1;
    state.seq = seq;
    const entryAtMs = hasOwn.call(entry, 'timestamp') ? eventTimeMs(entry) : undefined;
    // 真正按 content 块顺序单遍折叠：处理某块时只能看到它之前的块，避免同 entry 内
    // 靠后的 TodoWrite 重开反向污染较早的 TaskUpdate（或反之）。
    const content = claudeContentBlocks(entry);
    if (content) {
      for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
        const block = content[blockIndex];
        const order = nextOrderSeq(state);
        if (!isPlainRecord(block)) continue;
        const blockType = ownProp(block, 'type');
        if (blockType === 'tool_use') {
          const rawName = ownProp(block, 'name');
          const name = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
          if (name === 'todowrite' || name === 'todo_write') {
            const todos = ownProp(ownProp(block, 'input'), 'todos');
            if (!Array.isArray(todos)) continue;
            const entries: Array<{ norm: { status: TodoStatus; failed?: true }; text: string }> = [];
            const identityKeys: string[] = [];
            for (let i = 0; i < todos.length && entries.length < MAX_TODO_ITEMS; i++) {
              const t = todos[i];
              const norm = normalizeTodoStatus(ownProp(t, 'status'));
              if (!norm) continue;
              const rawText = safePrimitiveText(
                ownProp(t, 'content') ?? ownProp(t, 'activeForm') ?? ownProp(t, 'title') ?? ownProp(t, 'step'),
              );
              const normalized = normalizeTodoText(rawText);
              entries.push({ norm, text: normalized });
              identityKeys.push(todoIdentityKey(normalized));
            }
            const snap = summarize(entries);
            if (!snap) continue;
            state.snapshotAbandonedAtMs = undefined;
            state.snapshotCompletedAtMs = snapshotCompletionTimes(state, snap, entryAtMs, identityKeys);
            state.latestSnapshot = snap;
            state.snapshotFullTexts = identityKeys;
            state.latestSnapshotSeq = seq;
            state.latestSnapshotOrder = order;
            // 记录未完成项的重开块顺序号（按有界身份键），供跨来源判定旧完成作废。
            if (state.snapshotReopenOrder) {
              for (let i = 0; i < snap.items.length; i++) {
                if (snap.items[i]!.status === 'completed') continue;
                const identity = identityKeys[i]!;
                const prev = state.snapshotReopenOrder.get(identity);
                if (prev === undefined || order > prev) {
                  setBoundedMapEntry(state.snapshotReopenOrder, identity, order, MAX_REOPEN_ORDER_ENTRIES);
                }
              }
            }
          } else if (state.claudeTasks) {
            if (foldClaudeTaskBlock(state.claudeTasks, block, entryAtMs, order, state.snapshotReopenOrder, state.taskReopenOrder)) {
              state.latestTaskSeq = seq;
              state.latestTaskOrder = order;
            }
          }
        } else if (blockType === 'tool_result' && state.claudeTasks) {
          if (foldClaudeTaskBlock(state.claudeTasks, block, entryAtMs, order, state.snapshotReopenOrder, state.taskReopenOrder)) {
            state.latestTaskSeq = seq;
            state.latestTaskOrder = order;
          }
        }
      }
    }
    if (isClaudeUserInterruptEvent(entry)) abandonUnfinished(state, entryAtMs);
    return;
  }

  if (state.kind === 'qoder') {
    if (ownProp(entry, 'isSidechain') === true) return;
    const nextSeq = (state.seq ?? 0) + 1;
    state.seq = nextSeq;
    const planPayload = extractQoderPlanPayload(entry);
    if (planPayload) {
      const items = parseArray(
        ownProp(planPayload, 'entries')
        ?? ownProp(planPayload, 'todos')
        ?? ownProp(planPayload, 'plan')
        ?? ownProp(planPayload, 'steps'),
      );
      if (items) {
        const snap = summarizeQoderItems(items);
        if (snap) {
          const order = nextOrderSeq(state);
          state.latestSnapshot = snap;
          state.latestSnapshotSeq = nextSeq;
          state.latestSnapshotOrder = order;
        }
      }
    }
    const content = claudeContentBlocks(entry);
    if (content) {
      let resultBlockCount = 0;
      for (let i = 0; i < content.length; i++) {
        if (ownProp(content[i], 'type') === 'tool_result') resultBlockCount++;
      }
      for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
        const block = content[blockIndex];
        const order = nextOrderSeq(state);
        if (!isPlainRecord(block)) continue;
        const blockType = ownProp(block, 'type');
        if (blockType === 'tool_use') {
          const rawName = ownProp(block, 'name');
          const name = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
          if (name === 'todowrite' || name === 'todo_write' || name === 'update_plan' || name === 'plan') {
            const input = parseObject(ownProp(block, 'input') ?? ownProp(block, 'arguments'));
            const items = parseArray(
              ownProp(input, 'todos')
              ?? ownProp(input, 'plan')
              ?? ownProp(input, 'entries')
              ?? ownProp(input, 'steps'),
            );
            if (!items) continue;
            const snap = summarizeQoderItems(items);
            if (!snap) continue;
            state.latestSnapshot = snap;
            state.latestSnapshotSeq = nextSeq;
            state.latestSnapshotOrder = order;
          } else if (state.claudeTasks) {
            if (foldQoderTaskBlock(state.claudeTasks, block, entry, resultBlockCount)) {
              state.latestTaskSeq = nextSeq;
              state.latestTaskOrder = order;
            }
          }
        } else if (blockType === 'tool_result' && state.claudeTasks) {
          if (foldQoderTaskBlock(state.claudeTasks, block, entry, resultBlockCount)) {
            state.latestTaskSeq = nextSeq;
            state.latestTaskOrder = order;
          }
        }
      }
    }
    return;
  }

  const snap = todoSnapshotFromEntry(entry, state.kind);
  if (snap) {
    state.latestSnapshot = snap;
    if (state.kind === 'codex') {
      const rawTs = ownProp(entry, 'timestamp');
      state.planAtMs = typeof rawTs === 'string' ? Date.parse(rawTs) : undefined;
    }
  }
}

/** 折叠出末态：claude / qoder 按 TodoWrite 与 Task* 两来源最后活动块序做
 *  last-write-wins——较新来源的末态即使为 null（如最后一个 Task 被删除、任务表
 *  清空）也直接采用，不回退到更旧的另一来源快照。
 *  `sinceMs`（仅 claude）：去掉这一时刻之前就已完成、或随用户停止那一轮而放弃的项，其余未完成的、
 *  没有时间戳的都保留。非法非有限 `sinceMs`（如 NaN / ±Infinity）一律 fail-closed 返回 null。 */
export function finalizeTodoFold(state: TodoFoldState, sinceMs?: number): OpenTodos | null {
  if (sinceMs !== undefined && !Number.isFinite(sinceMs)) return null;
  if (state.kind === 'claude' || state.kind === 'qoder') {
    const taskTodos = state.claudeTasks ? finalizeClaudeTaskState(state.claudeTasks, sinceMs) : null;
    const snapshot = state.kind === 'claude' ? claudeSnapshotSince(state, sinceMs) : cloneOpenTodos(state.latestSnapshot);
    // claude 与 qoder 统一优先用单调块级顺序号决胜，区分同一 entry 内两个来源块的真实先后。
    const snapshotOrder = state.latestSnapshotOrder ?? 0;
    const taskOrder = state.latestTaskOrder ?? 0;
    if (snapshotOrder > 0 || taskOrder > 0) {
      if (taskOrder > snapshotOrder) return taskTodos;
      if (snapshotOrder > taskOrder) return snapshot;
      return snapshot ?? taskTodos;
    }
    const snapshotSeq = state.latestSnapshotSeq ?? 0;
    const taskSeq = state.latestTaskSeq ?? 0;
    if (taskSeq > snapshotSeq) return taskTodos;
    if (snapshotSeq > taskSeq) return snapshot;
    return snapshot ?? taskTodos;
  }
  return cloneOpenTodos(state.latestSnapshot);
}

function endedBefore(endedAtMs: number | undefined, sinceMs: number | undefined): boolean {
  return sinceMs !== undefined && Number.isFinite(sinceMs) && endedAtMs !== undefined && endedAtMs < sinceMs;
}

function claudeSnapshotSince(state: TodoFoldState, sinceMs: number | undefined): OpenTodos | null {
  if (sinceMs !== undefined && !Number.isFinite(sinceMs)) return null;
  const snap = state.latestSnapshot;
  if (!snap) return null;
  if (sinceMs === undefined) return cloneOpenTodos(snap);
  return summarize(snap.items.filter((item, i) => !endedBefore(
    item.status === 'completed' ? state.snapshotCompletedAtMs?.[i] : state.snapshotAbandonedAtMs, sinceMs))
    .map(item => ({
      norm: { status: item.status, ...(item.failed ? { failed: true as const } : {}) },
      text: item.text,
    })));
}

export function parseOpenTodos(entries: any[], kind: TodoDialect): OpenTodos | null {
  const state = newTodoFoldState(kind);
  for (const entry of entries) foldTodoEntry(state, entry);
  return finalizeTodoFold(state);
}

// ── Claude Code 内建 Task* 工具（本 botmux 环境）的增量重放 ────────────────────
/** 折叠单个 claude content 块（TaskCreate/TaskUpdate/tool_result），返回是否产生任务表变动。
 *  在 foldTodoEntry 的单遍块序循环中按 content 顺序调用，因此只能看到本块之前的块状态，
 *  不会被同 entry 内更靠后的块（如随后的 TodoWrite 重开）反向污染。 */
function foldClaudeTaskBlock(
  ts: ClaudeTaskState,
  block: Record<string, unknown>,
  entryAtMs: number | undefined,
  order: number,
  reopenOrder?: Map<string, number>,
  taskReopenOrder?: Map<string, number>,
): boolean {
  const blockType = ownProp(block, 'type');
  if (blockType === 'tool_use') {
    const rawName = ownProp(block, 'name');
    const name = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
    const input = ownProp(block, 'input');
    if (name === 'taskcreate') {
      const blockId = ownProp(block, 'id');
      if (typeof blockId === 'string' && blockId.length > 0) {
        const rawSubject = safePrimitiveText(ownProp(input, 'subject') ?? ownProp(input, 'activeForm'));
        const normalized = normalizeTodoText(rawSubject);
        setBoundedMapEntry(
          ts.pendingCreate,
          blockId,
          { text: boundStoredText(normalized), identityKey: todoIdentityKey(normalized) },
          MAX_PENDING_CREATES,
        );
      }
      ts.sawAnyTask = true;
      // 仅登记待确认创建；未拿到编号结果前任务不在清单上，不推进来源 LWW。
      return false;
    }
    if (name === 'taskupdate') {
      const id = taskIdString(ownProp(input, 'taskId'));
      const st = ownProp(input, 'status');
      if (!id) return false;
      if (st === 'deleted') {
        // 只对确实存在的任务生效：未知 ID 的删除不能推进来源序号、把有效 TodoWrite 切到空 Task* 态。
        if (ts.tasks.delete(id)) {
          ts.sawAnyTask = true;
          return true;
        }
        return false;
      }
      const cur = ts.tasks.get(id);
      // 未知 ID 的更新不新建空文本任务，也不成为 last-write-wins 的新来源
      // （正常 transcript 里 TaskUpdate 必在 TaskCreate 的编号结果之后，缺任务只可能是残缺记录）。
      if (!cur) return false;
      ts.sawAnyTask = true;
      const norm = normalizeTodoStatus(st);
      const rawSubject = ownProp(input, 'subject');
      let nextText = cur.text;
      let nextIdentityKey = cur.identityKey;
      if (typeof rawSubject === 'string') {
        const normalized = normalizeTodoText(rawSubject);
        nextText = boundStoredText(normalized);
        nextIdentityKey = todoIdentityKey(normalized);
      }
      const status = norm?.status ?? cur.status;
      // 停止后又动了其中一步：那份清单接着做，同一次停止放弃的都算回来。
      const { abandonedAtMs } = cur;
      if (abandonedAtMs !== undefined) {
        for (const task of ts.tasks.values()) if (task.abandonedAtMs === abandonedAtMs) delete task.abandonedAtMs;
      }
      let completedAtMs: number | undefined;
      let completedOrder: number | undefined;
      if (status !== 'completed') {
        completedAtMs = undefined;
        // Task 重开：记录块顺序号（旧名/新名都记，兼容改名），用于打断 earlier 快照完成链。
        if (taskReopenOrder) {
          const keys = cur.identityKey === nextIdentityKey ? [cur.identityKey] : [cur.identityKey, nextIdentityKey];
          for (const key of keys) {
            const prev = taskReopenOrder.get(key);
            if (prev === undefined || order > prev) {
              setBoundedMapEntry(taskReopenOrder, key, order, MAX_REOPEN_ORDER_ENTRIES);
            }
          }
        }
      } else if (cur.status !== 'completed') {
        // 首次转为完成。
        completedAtMs = entryAtMs;
        completedOrder = order;
      } else {
        // 重复 completed：通常沿用首次时刻；但若此前已有同名重开块（块顺序晚于旧完成），
        // 本次是重开后的新完成，记本条时间。
        const keys = cur.identityKey === nextIdentityKey ? [cur.identityKey] : [cur.identityKey, nextIdentityKey];
        const reopenAfterComplete = keys.some(key => {
          const reopenedOrder = reopenOrder?.get(key);
          return reopenedOrder !== undefined && cur.completedOrder !== undefined && reopenedOrder > cur.completedOrder;
        });
        if (reopenAfterComplete) {
          completedAtMs = entryAtMs;
          completedOrder = order;
        } else {
          completedAtMs = cur.completedAtMs;
          completedOrder = cur.completedOrder;
        }
      }
      ts.tasks.set(id, {
        status,
        ...(completedAtMs !== undefined ? { completedAtMs } : {}),
        ...(completedOrder !== undefined ? { completedOrder } : {}),
        ...(norm ? (norm.failed ? { failed: true as const } : {}) : (cur.failed ? { failed: true as const } : {})),
        text: nextText,
        identityKey: nextIdentityKey,
      });
      return true;
    }
    return false;
  }
  if (blockType === 'tool_result') {
    const rawForId = ownProp(block, 'tool_use_id');
    const forId = typeof rawForId === 'string' ? rawForId : '';
    if (forId && ts.pendingCreate.has(forId)) {
      const pending = ts.pendingCreate.get(forId)!;
      ts.pendingCreate.delete(forId);
      const assigned = extractCreatedTaskId(ownProp(block, 'content'));
      if (assigned && !ts.tasks.has(assigned) && ts.tasks.size < MAX_TRACKED_TASKS) {
        ts.tasks.set(assigned, { status: 'pending', text: pending.text, identityKey: pending.identityKey });
        return true;
      }
    }
  }
  return false;
}

function foldQoderTaskBlock(
  ts: ClaudeTaskState,
  block: Record<string, unknown>,
  entry: Record<string, unknown>,
  resultBlockCount: number,
): boolean {
  const blockType = ownProp(block, 'type');
  if (blockType === 'tool_use') {
    const rawName = ownProp(block, 'name');
    const name = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
    const input = parseObject(ownProp(block, 'input') ?? ownProp(block, 'arguments'));
    if (name === 'taskcreate') {
      const blockId = ownProp(block, 'id');
      if (typeof blockId === 'string' && blockId.length > 0) {
        const rawSubject = pickFirstNonEmptyText(
          ownProp(input, 'subject'),
          ownProp(input, 'content'),
          ownProp(input, 'activeForm'),
        );
        const normalized = normalizeTodoText(rawSubject);
        setBoundedMapEntry(
          ts.pendingCreate,
          blockId,
          { text: boundStoredText(normalized), identityKey: todoIdentityKey(normalized) },
          MAX_PENDING_CREATES,
        );
      }
      ts.sawAnyTask = true;
      return false;
    }
    if (name === 'taskupdate') {
      const id = taskIdString(ownProp(input, 'taskId'));
      if (!id) return false;
      const st = ownProp(input, 'status');
      const stLower = typeof st === 'string' ? st.trim().toLowerCase() : '';
      if (stLower === 'deleted') {
        if (ts.tasks.delete(id)) {
          ts.sawAnyTask = true;
          return true;
        }
        return false;
      }
      const cur = ts.tasks.get(id);
      if (!cur) return false;
      ts.sawAnyTask = true;
      const norm = normalizeQoderTodoStatus(st);
      const rawSubject = ownProp(input, 'subject');
      const rawContent = ownProp(input, 'content');
      const updatedText = typeof rawSubject === 'string' && rawSubject.trim()
        ? rawSubject
        : typeof rawContent === 'string' && rawContent.trim()
          ? rawContent
          : undefined;
      let nextText = cur.text;
      let nextIdentityKey = cur.identityKey;
      if (updatedText !== undefined) {
        const normalized = normalizeTodoText(updatedText);
        nextText = boundStoredText(normalized);
        nextIdentityKey = todoIdentityKey(normalized);
      }
      ts.tasks.set(id, {
        status: norm?.status ?? cur.status,
        ...(norm ? (norm.failed ? { failed: true as const } : {}) : (cur.failed ? { failed: true as const } : {})),
        text: nextText,
        identityKey: nextIdentityKey,
      });
      return true;
    }
    return false;
  }
  if (blockType === 'tool_result') {
    const rawForId = ownProp(block, 'tool_use_id');
    const forId = typeof rawForId === 'string' ? rawForId : '';
    if (forId && ts.pendingCreate.has(forId)) {
      const pending = ts.pendingCreate.get(forId)!;
      ts.pendingCreate.delete(forId);
      const structuredTaskId = resultBlockCount === 1
        ? taskIdString(ownProp(ownProp(ownProp(entry, 'toolUseResult'), 'task'), 'id'))
        : null;
      const assigned = extractCreatedTaskId(ownProp(block, 'content')) ?? structuredTaskId;
      if (assigned && !ts.tasks.has(assigned) && ts.tasks.size < MAX_TRACKED_TASKS) {
        ts.tasks.set(assigned, { status: 'pending', text: pending.text, identityKey: pending.identityKey });
        return true;
      }
    }
  }
  return false;
}

function finalizeClaudeTaskState(ts: ClaudeTaskState, sinceMs?: number): OpenTodos | null {
  if (sinceMs !== undefined && !Number.isFinite(sinceMs)) return null;
  if (!ts.sawAnyTask || ts.tasks.size === 0) return null;
  return summarizeBounded([...ts.tasks.values()], t => ({
    norm: endedBefore(t.completedAtMs ?? t.abandonedAtMs, sinceMs)
      ? null
      : { status: t.status, ...(t.failed ? { failed: true as const } : {}) },
    text: t.text,
  }));
}

function taskIdString(v: unknown): string | null {
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function extractCreatedTaskId(content: unknown): string | null {
  if (typeof content === 'string') {
    const m = content.match(/Task #(\d+) created/i);
    return m ? m[1] : null;
  }
  if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i++) {
      const part = ownProp(content[i], 'text');
      if (typeof part !== 'string') continue;
      const m = part.match(/Task #(\d+) created/i);
      if (m) return m[1];
    }
  }
  return null;
}

// ── 增量游标读取（对齐 cost-calculator 的 fd+offset 增量扫描思路）──────────────
const MAX_TODO_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const DEFAULT_TODO_CACHE_MAX_ENTRIES = 4096;
let todoCacheMaxEntries = DEFAULT_TODO_CACHE_MAX_ENTRIES;

interface TodoCacheEntry {
  dev: number;
  ino: number;
  /** 已折叠到的字节前沿（最后一条完整行之后）。下次从此处增量续读。 */
  offset: number;
  /** 沿用的折叠状态，跨多次读盘持续累积（只 fold 增量行，绝不重折旧行）。 */
  fold: TodoFoldState;
  todos: OpenTodos | null;
  cursorFooter: boolean;
  writableTreeRoot?: string;
}
const todoFileCache = new Map<string, TodoCacheEntry>();

function touchTodoCache(path: string, entry: TodoCacheEntry): void {
  todoFileCache.delete(path);
  todoFileCache.set(path, entry);
}

function setTodoCache(path: string, entry: TodoCacheEntry): void {
  if (todoFileCache.has(path)) {
    todoFileCache.delete(path);
  } else {
    while (todoFileCache.size >= todoCacheMaxEntries) {
      const oldest = todoFileCache.keys().next().value;
      if (oldest === undefined) break;
      todoFileCache.delete(oldest);
    }
  }
  todoFileCache.set(path, entry);
}

export function __resetTodoStateCacheForTest(): void {
  todoFileCache.clear();
  todoCacheMaxEntries = DEFAULT_TODO_CACHE_MAX_ENTRIES;
}

export function __setTodoStateCacheMaxEntriesForTest(maxEntries?: number): void {
  todoCacheMaxEntries = maxEntries !== undefined && Number.isInteger(maxEntries) && maxEntries > 0
    ? maxEntries
    : DEFAULT_TODO_CACHE_MAX_ENTRIES;
  while (todoFileCache.size > todoCacheMaxEntries) {
    const oldest = todoFileCache.keys().next().value;
    if (oldest === undefined) break;
    todoFileCache.delete(oldest);
  }
}

export function todoKindForCli(cliId: CliId | 'unknown' | undefined): TodoDialect | null {
  switch (cliId) {
    case 'claude-code':
    case 'seed':
    case 'relay':
    case 'genius':
    case 'aiden':
    case 'cursor':
    case 'coco':
      return 'claude';
    case 'codex':
    case 'traex':
      return 'codex';
    case 'antigravity':
      return 'antigravity';
    case 'qodercli':
      return 'qoder';
    default:
      return null;
  }
}

/** 直接按已知文件路径 + 方言增量读取 OpenTodos（供子会话 transcript 复用同一游标缓存）。
 *  `cursorFooter` 仅 Cursor 主会话使用：Cursor 下一轮会截掉并重写末尾
 *  turn_ended footer，缓存 offset 必须钳在 trailing footer 起点，否则重写后
 *  旧 offset 落在新行中间，增量折叠永久漏掉新快照。
 *  全方言统一走单 fd 非阻塞 no-follow 安全打开（含 `writableTreeRoot` 逐级防逃逸校验）、
 *  `fstatSync(fd).isFile()` 与 32 MiB 上限；命中 symlink / FIFO / 越界时清理缓存并 fail-closed。 */
export function readOpenTodosFromPath(
  path: string,
  kind: TodoDialect,
  opts: { cursorFooter?: boolean; writableTreeRoot?: string } = {},
): OpenTodos | null {
  if (typeof path !== 'string' || path.trim().length === 0 || path.includes('\0')) {
    return null;
  }
  let normalizedRoot: string | undefined;
  if (opts.writableTreeRoot !== undefined) {
    if (
      typeof opts.writableTreeRoot !== 'string'
      || opts.writableTreeRoot.trim().length === 0
      || opts.writableTreeRoot.includes('\0')
    ) {
      todoFileCache.delete(path);
      return null;
    }
    normalizedRoot = resolve(opts.writableTreeRoot);
  }
  const cursorFooter = Boolean(opts.cursorFooter);
  const normalizedOpts = { cursorFooter, writableTreeRoot: normalizedRoot };

  let fd: number | undefined;
  try {
    let st: Stats;
    if (kind === 'qoder') {
      fd = openQoderJsonlNoSymlinks(path, normalizedRoot);
      st = fstatSync(fd);
    } else {
      const opened = openSafeRegularFileFd(path, normalizedRoot);
      fd = opened.fd;
      st = opened.stat;
    }

    // 非普通文件或 >32MiB 一律 fail-closed 返 null，绝不返旧 cache。
    if (!st.isFile() || st.size > MAX_TODO_TRANSCRIPT_BYTES) {
      todoFileCache.delete(path);
      return null;
    }

    const cached = todoFileCache.get(path);
    const sameFile = !!cached
      && cached.dev === st.dev
      && cached.ino === st.ino
      && cached.fold.kind === kind
      && cached.cursorFooter === cursorFooter
      && cached.writableTreeRoot === normalizedRoot;

    if (sameFile && st.size >= cached!.offset) {
      if (st.size === cached!.offset) {
        touchTodoCache(path, cached!);
        return cloneOpenTodos(cached!.todos);
      }
      return readIncrementalFromFd(fd, path, st, cached!, normalizedOpts);
    }

    return readColdFromFd(fd, path, st, kind, normalizedOpts);
  } catch {
    todoFileCache.delete(path);
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

type TodoTranscriptQuery = Omit<TranscriptPathQuery, 'cliId'> & {
  cliId: CliId | 'unknown' | undefined;
};

/** Codex CLI and Codex App write the same native rollout format. */
export function resolveTodoSessionTranscript(q: TodoTranscriptQuery) {
  const cliId = q.cliId === 'codex-app' ? 'codex' : q.cliId;
  if (!cliId || cliId === 'unknown') return null;
  const dialect = todoKindForCli(cliId);
  if (!dialect) return null;
  const resolved = resolveSessionTranscriptPath({ ...q, cliId });
  return resolved ? { ...resolved, dialect } : null;
}

export function readSessionOpenTodos(q: TodoTranscriptQuery, sinceMs?: number): OpenTodos | null {
  if (sinceMs !== undefined && !Number.isFinite(sinceMs)) return null;
  const resolved = resolveTodoSessionTranscript(q);
  if (!resolved) return null;
  const resolvedKind: TodoDialect | null =
    resolved.kind === 'claude' || resolved.kind === 'cursor' || resolved.kind === 'coco' ? 'claude'
      : resolved.kind === 'codex' || resolved.kind === 'traex' ? 'codex'
        : resolved.kind === 'antigravity' ? 'antigravity'
          : resolved.kind === 'qoder-jsonl' ? 'qoder'
            : null;
  if (resolvedKind !== resolved.dialect) return null;

  const todos = readOpenTodosFromPath(resolved.path, resolved.dialect, {
    cursorFooter: resolved.kind === 'cursor',
    ...(resolved.writableTreeRoot !== undefined ? { writableTreeRoot: resolved.writableTreeRoot } : {}),
  });
  // Apply the caller's turn boundary on *every* read, including cache hits.
  // The dashboard still needs the unscoped session plan.
  if (todos && sinceMs !== undefined && resolved.dialect === 'codex') {
    const at = todoFileCache.get(resolved.path)?.fold.planAtMs;
    if (at === undefined || !Number.isFinite(at) || at < sinceMs) return null;
  }
  // Claude 的清单跨整个会话累积：按轮去掉早先完成的，没做完的继续带着。
  if (todos && sinceMs !== undefined && resolved.dialect === 'claude') {
    const fold = todoFileCache.get(resolved.path)?.fold;
    return fold ? finalizeTodoFold(fold, sinceMs) : todos;
  }
  return todos;
}

function readIncrementalFromFd(
  fd: number,
  path: string,
  st: Stats,
  cached: TodoCacheEntry,
  opts: { cursorFooter: boolean; writableTreeRoot?: string },
): OpenTodos | null {
  let scanError = false;
  const footerRun = new CursorFooterRunTracker();
  const cursor = scanJsonlFromFd(fd, cached.offset, {
    endOffset: st.size,
    onLine: (line, lineStart) => {
      foldJsonLine(cached.fold, line);
      if (opts.cursorFooter) footerRun.observeLine(line, lineStart);
    },
    onError: () => { scanError = true; },
  });
  const postSt = fstatSync(fd);
  if (!postSt.isFile() || postSt.size > MAX_TODO_TRANSCRIPT_BYTES) {
    todoFileCache.delete(path);
    return null;
  }
  if (!cursor || scanError || postSt.size < cached.offset) {
    todoFileCache.delete(path);
    return readColdFromFd(fd, path, postSt, cached.fold.kind, opts);
  }
  const nextOffset = opts.cursorFooter ? (footerRun.start ?? cursor.newOffset) : cursor.newOffset;
  if (postSt.size < nextOffset) {
    todoFileCache.delete(path);
    return readColdFromFd(fd, path, postSt, cached.fold.kind, opts);
  }
  cached.dev = postSt.dev;
  cached.ino = postSt.ino;
  cached.offset = nextOffset;
  cached.todos = finalizeTodoFold(cached.fold);
  touchTodoCache(path, cached);
  return cloneOpenTodos(cached.todos);
}

function readColdFromFd(
  fd: number,
  path: string,
  st: Stats,
  kind: TodoDialect,
  opts: { cursorFooter: boolean; writableTreeRoot?: string },
  retried = false,
): OpenTodos | null {
  const fold = newTodoFoldState(kind);
  let scanError = false;
  const footerRun = new CursorFooterRunTracker();
  const cursor = scanJsonlFromFd(fd, 0, {
    endOffset: st.size,
    onLine: (line, lineStart) => {
      foldJsonLine(fold, line);
      if (opts.cursorFooter) footerRun.observeLine(line, lineStart);
    },
    onError: () => { scanError = true; },
  });
  const postSt = fstatSync(fd);
  if (!postSt.isFile() || postSt.size > MAX_TODO_TRANSCRIPT_BYTES) {
    todoFileCache.delete(path);
    return null;
  }
  if (!cursor || scanError) {
    todoFileCache.delete(path);
    return null;
  }
  const offset = opts.cursorFooter ? (footerRun.start ?? cursor.newOffset) : cursor.newOffset;
  if (postSt.size < offset) {
    todoFileCache.delete(path);
    if (!retried) return readColdFromFd(fd, path, postSt, kind, opts, true);
    return null;
  }
  const todos = finalizeTodoFold(fold);
  setTodoCache(path, {
    dev: postSt.dev,
    ino: postSt.ino,
    offset,
    fold,
    todos,
    cursorFooter: opts.cursorFooter,
    writableTreeRoot: opts.writableTreeRoot,
  });
  return cloneOpenTodos(todos);
}

function foldJsonLine(fold: TodoFoldState, line: string): void {
  if (!line.trim()) return;
  try {
    const parsed: unknown = JSON.parse(line);
    if (isPlainRecord(parsed)) foldTodoEntry(fold, parsed);
  } catch {
    // 跳过半写/损坏行。
  }
}
