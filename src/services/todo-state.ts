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
import { closeSync, fstatSync, type Stats } from 'node:fs';
import { scanJsonlFromFd } from './jsonl-cursor.js';
import { resolveSessionTranscriptPath, type TranscriptPathQuery } from './transcript-resolver.js';
import { CursorFooterRunTracker } from './cursor-footer-run.js';
import { openQoderJsonlNoSymlinks } from './qoder-usage.js';
import { openSafeRegularFileFd } from './safe-transcript-open.js';
import { eventTimeMs, isClaudeApiRequestBlob, isClaudeUserInterruptEvent } from './claude-transcript.js';
import type { CliId } from '../adapters/cli/types.js';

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

function pickFirstNonEmptyText(...values: unknown[]): unknown {
  for (const v of values) {
    if (typeof v === 'string' && v.trim().length > 0) return v;
  }
  for (const v of values) {
    if (v !== undefined && v !== null) return v;
  }
  return '';
}

function summarizeQoderItems(items: unknown[]): OpenTodos | null {
  return summarize(items.map((item: any) => ({
    norm: normalizeQoderTodoStatus(item?.status),
    text: pickFirstNonEmptyText(item?.content, item?.subject, item?.activeForm, item?.title, item?.step),
  })));
}

/** 归一化文字：转字符串、折叠空白、trim，不截断（跨来源身份关联用全文，避免长名碰撞）。 */
function normalizeTodoText(v: unknown): string {
  const s = typeof v === 'string' ? v : v == null ? '' : String(v);
  return s.replace(/\s+/g, ' ').trim();
}

/** 清洗单条文字：归一化后限长（防超长步骤撑爆浮层与卡片）。截断只用于展示。 */
function cleanTodoText(v: unknown): string {
  const t = normalizeTodoText(v);
  return t.length > 120 ? `${t.slice(0, 119)}…` : t;
}

/** 把一组 {status,text} 折叠成完成度 + 清单。无任何有效状态返回 null（= 没有有效
 *  待办快照，别当成「0 项已交付」，那会让刚清空 todo 的会话和从没建 todo 的会话表现
 *  一致）。 */
function summarize(entries: Array<{ norm: { status: TodoStatus; failed?: true } | null; text?: unknown }>): OpenTodos | null {
  const valid = entries.filter((e): e is { norm: { status: TodoStatus; failed?: true }; text?: unknown } => e.norm !== null);
  if (valid.length === 0) return null;
  let done = 0;
  let hasInProgress = false;
  const items: TodoItem[] = [];
  for (const e of valid) {
    if (e.norm.status === 'completed') done++;
    else if (e.norm.status === 'in_progress') hasInProgress = true;
    items.push({
      status: e.norm.status,
      ...(e.norm.failed ? { failed: true as const } : {}),
      text: cleanTodoText(e.text),
    });
  }
  return { total: valid.length, done, remaining: valid.length - done, hasInProgress, items };
}

function parseObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseArray(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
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
function claudeContentBlocks(entry: any): any[] | null {
  const outer = entry?.message;
  if (Array.isArray(outer?.content)) return outer.content;
  const inner = outer?.message;
  if (inner && typeof inner === 'object' && Array.isArray(inner.content)) return inner.content;
  return null;
}

/** 从单条已解析的 transcript 记录里取 todo 快照；不是 todo 记录返回 null。
 *  Claude / Cursor / Coco：assistant 消息里 name==='TodoWrite' / 'todo_write' 的 tool_use，input.todos[]。
 *  Codex / TraeX：response_item 里 payload.type==='function_call' 且 name==='update_plan'，arguments.plan[]。
 *  Antigravity：PLANNER_RESPONSE 里 tool_calls[].name==='update_steps'，args.steps[]（兼容 compact JSON 字符串）。 */
export function todoSnapshotFromEntry(entry: any, kind: TodoDialect): OpenTodos | null {
  if (!entry || typeof entry !== 'object') return null;

  if (kind === 'claude') {
    const content = claudeContentBlocks(entry);
    if (!content) return null;
    let latest: OpenTodos | null = null;
    for (const block of content) {
      if (block?.type !== 'tool_use') continue;
      const name = typeof block.name === 'string' ? block.name.trim().toLowerCase() : '';
      if (name !== 'todowrite' && name !== 'todo_write') continue;
      const todos = block?.input?.todos;
      if (!Array.isArray(todos)) continue;
      latest = summarize(todos.map((t: any) => ({
        norm: normalizeTodoStatus(t?.status),
        text: t?.content ?? t?.activeForm ?? t?.title ?? t?.step,
      }))) ?? latest;
    }
    return latest;
  }

  if (kind === 'antigravity') {
    if (entry?.type !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) return null;
    let latest: OpenTodos | null = null;
    for (const call of entry.tool_calls) {
      const rawName = call?.name ?? call?.function?.name;
      const name = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
      if (name !== 'update_steps') continue;
      const args = parseObject(call?.args ?? call?.function?.arguments);
      const steps = parseArray(args?.steps);
      if (!steps) continue;
      latest = summarize(steps.map((s: any) => ({
        norm: normalizeAntigravityStepStatus(s?.status),
        text: s?.title ?? s?.step ?? s?.content,
      }))) ?? latest;
    }
    return latest;
  }

  if (kind === 'qoder') {
    if (entry?.isSidechain === true) return null;
    let latest: OpenTodos | null = null;
    const planPayload =
      entry?.sessionUpdate === 'plan' ? entry
        : entry?.type === 'plan' ? entry
          : entry?.update?.sessionUpdate === 'plan' ? entry.update
            : entry?.params?.update?.sessionUpdate === 'plan' ? entry.params.update
              : null;
    if (planPayload) {
      const items = parseArray(planPayload.entries ?? planPayload.todos ?? planPayload.plan ?? planPayload.steps);
      if (items) latest = summarizeQoderItems(items) ?? latest;
    }
    const content = claudeContentBlocks(entry);
    if (content) {
      for (const block of content) {
        if (block?.type !== 'tool_use') continue;
        const name = typeof block.name === 'string' ? block.name.trim().toLowerCase() : '';
        if (name !== 'todowrite' && name !== 'todo_write' && name !== 'update_plan' && name !== 'plan') continue;
        const input = parseObject(block?.input ?? block?.arguments);
        const items = parseArray(input?.todos ?? input?.plan ?? input?.entries ?? input?.steps);
        if (!items) continue;
        latest = summarizeQoderItems(items) ?? latest;
      }
    }
    return latest;
  }

  // codex / traex
  const payload = entry?.payload ?? {};
  if (entry?.type !== 'response_item' || payload?.type !== 'function_call') return null;
  const name = typeof payload.name === 'string' ? payload.name.trim().toLowerCase() : '';
  if (name !== 'update_plan') return null;
  const args = parseObject(payload.arguments ?? payload.input);
  const plan = args?.plan;
  if (!Array.isArray(plan)) return null;
  return summarize(plan.map((p: any) => ({ norm: normalizeTodoStatus(p?.status), text: p?.step })));
}

/** 增量折叠状态：把「整份 transcript → 当前任务态」拆成「逐行 fold + 末态 finalize」，
 *  这样全量解析(parseOpenTodos)与增量游标读(readSessionOpenTodos)共用同一套语义，
 *  且可跨多次读盘只 fold 新追加的行。 */
interface ClaudeTaskState {
  /** `completedAtMs`：进入已完成的时刻；`abandonedAtMs`：没做完时用户停止了那一轮的时刻。仅 claude 方言记录。 */
  tasks: Map<string, { status: TodoStatus; failed?: true; text: string; completedAtMs?: number; completedOrder?: number; abandonedAtMs?: number }>;
  pendingCreate: Map<string, string>;
  sawAnyTask: boolean;
}
export interface TodoFoldState {
  kind: TodoDialect;
  latestSnapshot: OpenTodos | null;
  /** Timestamp of the plan itself, never the file mtime or a later tool event. */
  planAtMs?: number;
  /** True when the selected explicit input logically follows the scoped plan. */
  agyInputAfterPlan?: boolean;
  agyEventSeq?: number;
  agyInputSeq?: number;
  /** Exact/lower and upper timestamp bounds of the selected explicit input. */
  agyInputAtMs?: number;
  agyInputUpperMs?: number;
  agyCurrentUserInputStep?: number;
  /** Logically newest plan for scoped cards; latestSnapshot remains the physical Dashboard view. */
  agyScopedSnapshot?: OpenTodos | null;
  agyScopedPlanSeq?: number;
  agyScopedPlanStep?: number;
  agyScopedPlanAtMs?: number;
  /** Claude：与 latestSnapshot.items 逐项对应的完成时刻（未完成或无时间戳为 undefined）。 */
  snapshotCompletedAtMs?: Array<number | undefined>;
  /** Claude：与 latestSnapshot.items 对齐的未截断归一化全文，供 earlier 链按全文身份继承。 */
  snapshotFullTexts?: string[];
  /** Claude：latestSnapshot 写下之后用户停止了那一轮的时刻；下一份快照重新列出的就不算放弃。 */
  snapshotAbandonedAtMs?: number;
  /** Claude：未完成快照项的未截断全文 -> 最近一次重开块的块级顺序键。
   *  用「entry 序号*基数 + 块下标」保留同一 entry 内多个 tool_use 块的先后，
   *  且不依赖时间戳；长文本按全文键避免截断碰撞。 */
  snapshotReopenOrder?: Map<string, number>;
  /** Claude：TaskUpdate 把任务重开为未完成的块顺序键（按全文），用于打断 earlier 快照完成链。 */
  taskReopenOrder?: Map<string, number>;
  /** Claude：最后一个变更快照块 / Task 块的块级顺序键，用于同 entry 内来源决胜。 */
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
    ...(kind === 'claude' || kind === 'qoder' ? { seq: 0, latestSnapshotSeq: 0, latestTaskSeq: 0 } : {}),
    ...(kind === 'claude' ? { snapshotReopenOrder: new Map<string, number>(), taskReopenOrder: new Map<string, number>() } : {}),
  };
}

/** 块级顺序键：entry 序号 + 块在 content 中的下标，保留同一 entry 内块的真实先后。 */
const BLOCK_ORDER_BASE = 1_000_000;
function blockOrderKey(entrySeq: number, blockIndex: number): number {
  return entrySeq * BLOCK_ORDER_BASE + blockIndex;
}

/** TodoWrite 每次重写整表：上一份里已完成的同名项沿用原完成时刻，新完成的记本条时间。
 *  若该完成实际先由 Task* 记录（同一任务跨来源，如 TaskUpdate 完成后又被 TodoWrite 重写），
 *  按未截断全文精确匹配 Task* 任务并补回完成时刻；身份不确定（长名截断碰撞/被重开作废）时
 *  不借用，回退快照自身时间（fail-open）。
 *  `fullTexts[i]` 与 `snap.items[i]` 对齐，是该快照项的未截断归一化全文。 */
function snapshotCompletionTimes(
  state: TodoFoldState,
  snap: OpenTodos,
  atMs: number | undefined,
  fullTexts?: Array<string | undefined>,
): Array<number | undefined> {
  const earlier = new Map<string, Array<number | undefined>>();
  state.latestSnapshot?.items.forEach((item, i) => {
    if (item.status !== 'completed') return;
    // 用未截断全文做继承身份，避免长文本截断后不同任务串时刻；无全文时退回展示键。
    const identity = state.snapshotFullTexts?.[i] ?? item.text;
    earlier.set(identity, [...(earlier.get(identity) ?? []), state.snapshotCompletedAtMs?.[i]]);
  });
  // Task* 候选按「未截断全文」分组（精确身份，避免 120 字截断碰撞），按块顺序 FIFO。
  const reopenOrder = state.snapshotReopenOrder;
  const taskQueues = new Map<string, Array<{ atMs: number; order: number }>>();
  for (const task of state.claudeTasks?.tasks.values() ?? []) {
    if (task.status !== 'completed' || task.completedAtMs === undefined) continue;
    const full = normalizeTodoText(task.text);
    // 该任务完成块之后若有同名重开块，旧完成已被作废（块顺序，含同一 entry 内先后）。
    const reopenedOrder = reopenOrder?.get(full);
    if (reopenedOrder !== undefined && task.completedOrder !== undefined && reopenedOrder > task.completedOrder) continue;
    taskQueues.set(full, [...(taskQueues.get(full) ?? []), { atMs: task.completedAtMs, order: task.completedOrder ?? 0 }]);
  }
  for (const queue of taskQueues.values()) queue.sort((a, b) => a.order - b.order || a.atMs - b.atMs);
  // Task 重开发生在上一快照之后时，该全文的 earlier 完成链已被打断，不能继承旧时刻。
  const prevSnapshotOrder = state.latestSnapshotOrder ?? 0;
  const earlierBroken = (full: string): boolean => {
    const reopenOrder = state.taskReopenOrder?.get(full);
    return reopenOrder !== undefined && reopenOrder > prevSnapshotOrder;
  };
  return snap.items.map((item, i) => {
    if (item.status !== 'completed') return undefined;
    const full = fullTexts?.[i] ?? normalizeTodoText(item.text);
    if (!earlierBroken(full)) {
      const times = earlier.get(full);
      if (times?.length) return times.shift();
    }
    const queue = taskQueues.get(full);
    if (queue?.length) return queue.shift()!.atMs;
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

/** A whole-second event can belong to a turn admitted later in that second. */
export function antigravityEventUpperBound(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms + (/\.\d+/.test(raw) ? 0 : 999) : undefined;
}

function antigravityEventLowerBound(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function antigravityStep(entry: any): number | undefined {
  return Number.isInteger(entry?.step_index) ? entry.step_index as number : undefined;
}

function updateAntigravityInputBoundary(state: TodoFoldState): void {
  if (state.agyInputSeq === undefined) {
    state.agyInputAfterPlan = false;
    return;
  }
  if (state.agyScopedPlanSeq === undefined) {
    state.agyInputAfterPlan = true;
    return;
  }
  // A planner may be flushed before its owning input. When both carry steps,
  // logical order decides; step-less legacy records retain physical best-effort.
  state.agyInputAfterPlan = state.agyCurrentUserInputStep !== undefined && state.agyScopedPlanStep !== undefined
    ? state.agyCurrentUserInputStep > state.agyScopedPlanStep
    : state.agyInputSeq > state.agyScopedPlanSeq;
}

/** 把单条已解析记录折叠进状态（就地修改）。 */
export function foldTodoEntry(state: TodoFoldState, entry: any): void {
  if (state.kind === 'claude') {
    // 请求副本会重复旧的工具调用且没有时间戳，折进来会打回状态、丢掉完成时刻。
    if (isClaudeApiRequestBlob(entry)) return;
    const seq = (state.seq ?? 0) + 1;
    state.seq = seq;
    const entryAtMs = eventTimeMs(entry);
    // 真正按 content 块顺序单遍折叠：处理某块时只能看到它之前的块，避免同 entry 内
    // 靠后的 TodoWrite 重开反向污染较早的 TaskUpdate（或反之）。
    const content = claudeContentBlocks(entry);
    if (content) {
      for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
        const block = content[blockIndex];
        const order = blockOrderKey(seq, blockIndex);
        if (block?.type === 'tool_use') {
          const name = typeof block.name === 'string' ? block.name.trim().toLowerCase() : '';
          if (name === 'todowrite' || name === 'todo_write') {
            const todos = block?.input?.todos;
            if (!Array.isArray(todos)) continue;
            const mapped = todos.map((t: any) => ({
              norm: normalizeTodoStatus(t?.status),
              text: t?.content ?? t?.activeForm ?? t?.title ?? t?.step,
            }));
            const snap = summarize(mapped);
            if (!snap) continue;
            const fullTexts = mapped.filter(e => e.norm !== null).map(e => normalizeTodoText(e.text));
            state.snapshotAbandonedAtMs = undefined;
            state.snapshotCompletedAtMs = snapshotCompletionTimes(state, snap, entryAtMs, fullTexts);
            state.latestSnapshot = snap;
            state.snapshotFullTexts = fullTexts;
            state.latestSnapshotSeq = seq;
            state.latestSnapshotOrder = order;
            // 记录未完成项的重开块顺序键（按未截断全文），供跨来源判定旧完成作废。
            snap.items.forEach((item, i) => {
              if (item.status === 'completed') return;
              const full = fullTexts[i] ?? normalizeTodoText(item.text);
              const prev = state.snapshotReopenOrder?.get(full);
              if (prev === undefined || order > prev) state.snapshotReopenOrder?.set(full, order);
            });
          } else if (state.claudeTasks) {
            if (foldClaudeTaskBlock(state.claudeTasks, block, entry, order, state.snapshotReopenOrder, state.taskReopenOrder)) {
              state.latestTaskSeq = seq;
              state.latestTaskOrder = order;
            }
          }
        } else if (block?.type === 'tool_result' && state.claudeTasks) {
          if (foldClaudeTaskBlock(state.claudeTasks, block, entry, order, state.snapshotReopenOrder, state.taskReopenOrder)) {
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
    if (entry?.isSidechain === true) return;
    const nextSeq = (state.seq ?? 0) + 1;
    state.seq = nextSeq;
    const snap = todoSnapshotFromEntry(entry, 'qoder');
    if (snap) {
      state.latestSnapshot = snap;
      state.latestSnapshotSeq = nextSeq;
    }
    if (state.claudeTasks && foldQoderTaskEntry(state.claudeTasks, entry)) {
      state.latestTaskSeq = nextSeq;
    }
    return;
  }
  if (state.kind === 'antigravity' && entry?.type === 'USER_INPUT'
      && (entry.source === 'USER_EXPLICIT' || entry.source === undefined)) {
    const inputStep = antigravityStep(entry);
    // A physically late older input must not replace the established newer turn.
    if (inputStep === undefined || state.agyCurrentUserInputStep === undefined
      || inputStep >= state.agyCurrentUserInputStep) {
      state.agyInputSeq = state.agyEventSeq = (state.agyEventSeq ?? 0) + 1;
      state.agyCurrentUserInputStep = inputStep;
      state.agyInputAtMs = antigravityEventLowerBound(entry.created_at);
      state.agyInputUpperMs = antigravityEventUpperBound(entry.created_at);
      updateAntigravityInputBoundary(state);
    }
  }
  const snap = todoSnapshotFromEntry(entry, state.kind);
  if (snap) {
    state.latestSnapshot = snap;
    if (state.kind === 'antigravity') {
      const planAtMs = antigravityEventUpperBound(entry.created_at);
      const planStep = antigravityStep(entry);
      state.planAtMs = planAtMs;
      // Keep the physical latest snapshot above for unscoped Dashboard reads.
      // Scoped cards use logical order, so an older delayed snapshot cannot
      // displace an established newer plan.
      if (planStep === undefined || state.agyScopedPlanStep === undefined
        || planStep >= state.agyScopedPlanStep) {
        state.agyScopedPlanSeq = state.agyEventSeq = (state.agyEventSeq ?? 0) + 1;
        state.agyScopedSnapshot = snap;
        state.agyScopedPlanStep = planStep;
        state.agyScopedPlanAtMs = planAtMs;
        updateAntigravityInputBoundary(state);
      }
    }
    if (state.kind === 'codex') state.planAtMs = Date.parse(entry.timestamp);
  }
}

/** 折叠出末态：claude / qoder 按 TodoWrite 与 Task* 两来源最后活动行序号做
 *  last-write-wins——较新来源的末态即使为 null（如最后一个 Task 被删除、任务表
 *  清空）也直接采用，不回退到更旧的另一来源快照。
 *  `sinceMs`（仅 claude）：去掉这一时刻之前就已完成、或随用户停止那一轮而放弃的项，其余未完成的、
 *  没有时间戳的都保留。 */
export function finalizeTodoFold(state: TodoFoldState, sinceMs?: number): OpenTodos | null {
  if (state.kind === 'claude' || state.kind === 'qoder') {
    const taskTodos = state.claudeTasks ? finalizeClaudeTaskState(state.claudeTasks, sinceMs) : null;
    const snapshot = state.kind === 'claude' ? claudeSnapshotSince(state, sinceMs) : state.latestSnapshot;
    // claude 用块级顺序键决胜，区分同一 entry 内两个来源块的真实先后；qoder 用 entry 序号。
    if (state.kind === 'claude' && state.latestSnapshotOrder !== undefined && state.latestTaskOrder !== undefined) {
      if (state.latestTaskOrder > state.latestSnapshotOrder) return taskTodos;
      if (state.latestSnapshotOrder > state.latestTaskOrder) return snapshot;
      return snapshot ?? taskTodos;
    }
    const snapshotSeq = state.latestSnapshotSeq ?? 0;
    const taskSeq = state.latestTaskSeq ?? 0;
    if (taskSeq > snapshotSeq) return taskTodos;
    if (snapshotSeq > taskSeq) return snapshot;
    return snapshot ?? taskTodos;
  }
  return state.latestSnapshot;
}

function endedBefore(endedAtMs: number | undefined, sinceMs: number | undefined): boolean {
  return sinceMs !== undefined && endedAtMs !== undefined && endedAtMs < sinceMs;
}

function claudeSnapshotSince(state: TodoFoldState, sinceMs: number | undefined): OpenTodos | null {
  const snap = state.latestSnapshot;
  if (!snap || sinceMs === undefined) return snap;
  return summarize(snap.items.filter((item, i) => !endedBefore(
    item.status === 'completed' ? state.snapshotCompletedAtMs?.[i] : state.snapshotAbandonedAtMs, sinceMs))
    .map(item => ({ norm: { status: item.status }, text: item.text })));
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
  block: any,
  entry: any,
  order: number,
  reopenOrder?: Map<string, number>,
  taskReopenOrder?: Map<string, number>,
): boolean {
  if (block?.type === 'tool_use') {
    const name = typeof block.name === 'string' ? block.name.trim().toLowerCase() : '';
    if (name === 'taskcreate') {
      if (typeof block.id === 'string') {
        const subject = block?.input?.subject ?? block?.input?.activeForm ?? '';
        ts.pendingCreate.set(block.id, typeof subject === 'string' ? subject : String(subject ?? ''));
      }
      ts.sawAnyTask = true;
      // 仅登记待确认创建；未拿到编号结果前任务不在清单上，不推进来源 LWW。
      return false;
    }
    if (name === 'taskupdate') {
      const id = taskIdString(block?.input?.taskId);
      const st = block?.input?.status;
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
      const newSubject = typeof block?.input?.subject === 'string' ? block.input.subject : cur.text;
      const status = norm?.status ?? cur.status;
      // 停止后又动了其中一步：那份清单接着做，同一次停止放弃的都算回来。
      const { abandonedAtMs } = cur;
      if (abandonedAtMs !== undefined) {
        for (const task of ts.tasks.values()) if (task.abandonedAtMs === abandonedAtMs) delete task.abandonedAtMs;
      }
      const entryAtMs = eventTimeMs(entry);
      let completedAtMs: number | undefined;
      let completedOrder: number | undefined;
      if (status !== 'completed') {
        completedAtMs = undefined;
        // Task 重开：记录块顺序键（旧名/新名都记，兼容改名），用于打断 earlier 快照完成链。
        for (const nameKey of [cur.text, newSubject]) {
          const full = normalizeTodoText(nameKey);
          const prev = taskReopenOrder?.get(full);
          if (prev === undefined || order > prev) taskReopenOrder?.set(full, order);
        }
      } else if (cur.status !== 'completed') {
        // 首次转为完成。
        completedAtMs = entryAtMs;
        completedOrder = order;
      } else {
        // 重复 completed：通常沿用首次时刻；但若此前已有同名重开块（块顺序晚于旧完成），
        // 本次是重开后的新完成，记本条时间。
        const reopenAfterComplete = [cur.text, newSubject].some(nameKey => {
          const reopenedOrder = reopenOrder?.get(normalizeTodoText(nameKey));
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
        text: newSubject,
      });
      return true;
    }
    return false;
  }
  if (block?.type === 'tool_result') {
    const forId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
    if (forId && ts.pendingCreate.has(forId)) {
      const subject = ts.pendingCreate.get(forId) ?? '';
      ts.pendingCreate.delete(forId);
      const assigned = extractCreatedTaskId(block.content);
      if (assigned && !ts.tasks.has(assigned)) {
        ts.tasks.set(assigned, { status: 'pending', text: subject });
        return true;
      }
    }
  }
  return false;
}

function foldQoderTaskEntry(ts: ClaudeTaskState, entry: any): boolean {
  const content = claudeContentBlocks(entry);
  if (!content) return false;
  let mutated = false;
  const resultBlockCount = content.filter(b => b?.type === 'tool_result').length;
  for (const block of content) {
    if (block?.type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name.trim().toLowerCase() : '';
      const input = parseObject(block?.input ?? block?.arguments);
      if (name === 'taskcreate') {
        if (typeof block.id === 'string') {
          const subject = pickFirstNonEmptyText(input?.subject, input?.content, input?.activeForm);
          ts.pendingCreate.set(block.id, typeof subject === 'string' ? subject : String(subject ?? ''));
        }
        ts.sawAnyTask = true;
      } else if (name === 'taskupdate') {
        const id = taskIdString(input?.taskId);
        const st = input?.status;
        if (id) {
          ts.sawAnyTask = true;
          const stLower = typeof st === 'string' ? st.trim().toLowerCase() : '';
          if (stLower === 'deleted') {
            ts.tasks.delete(id);
          } else {
            const norm = normalizeQoderTodoStatus(st);
            const cur = ts.tasks.get(id) ?? { status: 'pending' as TodoStatus, text: '' };
            const rawText = typeof input?.subject === 'string' && input.subject.trim()
              ? input.subject
              : typeof input?.content === 'string' && input.content.trim()
                ? input.content
                : cur.text;
            ts.tasks.set(id, {
              status: norm?.status ?? cur.status,
              ...(norm ? (norm.failed ? { failed: true as const } : {}) : (cur.failed ? { failed: true as const } : {})),
              text: rawText,
            });
          }
          mutated = true;
        }
      }
    } else if (block?.type === 'tool_result') {
      const forId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
      if (forId && ts.pendingCreate.has(forId)) {
        const subject = ts.pendingCreate.get(forId) ?? '';
        ts.pendingCreate.delete(forId);
        const assigned = extractCreatedTaskId(block.content)
          ?? (resultBlockCount === 1 ? taskIdString(entry?.toolUseResult?.task?.id) : null);
        if (assigned && !ts.tasks.has(assigned)) {
          ts.tasks.set(assigned, { status: 'pending', text: subject });
          mutated = true;
        }
      }
    }
  }
  return mutated;
}

function finalizeClaudeTaskState(ts: ClaudeTaskState, sinceMs?: number): OpenTodos | null {
  if (!ts.sawAnyTask || ts.tasks.size === 0) return null;
  return summarize([...ts.tasks.values()].filter(t => !endedBefore(t.completedAtMs ?? t.abandonedAtMs, sinceMs)).map(t => ({
    norm: { status: t.status, ...(t.failed ? { failed: true as const } : {}) },
    text: t.text,
  })));
}

function taskIdString(v: unknown): string | null {
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function extractCreatedTaskId(content: unknown): string | null {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
  }
  const m = text.match(/Task #(\d+) created/i);
  return m ? m[1] : null;
}

// ── 增量游标读取（对齐 cost-calculator 的 fd+offset 增量扫描思路）──────────────
const MAX_TODO_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const TODO_CACHE_MAX_ENTRIES = 4096;

interface TodoCacheEntry {
  dev: number;
  ino: number;
  /** 已折叠到的字节前沿（最后一条完整行之后）。下次从此处增量续读。 */
  offset: number;
  /** 沿用的折叠状态，跨多次读盘持续累积（只 fold 增量行，绝不重折旧行）。 */
  fold: TodoFoldState;
  todos: OpenTodos | null;
  writableTreeRoot?: string;
}
const todoFileCache = new Map<string, TodoCacheEntry>();

export function __resetTodoStateCacheForTest(): void {
  todoFileCache.clear();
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
  let fd: number | undefined;
  try {
    let st: Stats;
    if (kind === 'qoder') {
      fd = openQoderJsonlNoSymlinks(path, opts.writableTreeRoot);
      st = fstatSync(fd);
    } else {
      const opened = openSafeRegularFileFd(path, opts.writableTreeRoot);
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
      && cached.writableTreeRoot === opts.writableTreeRoot;

    if (sameFile && st.size >= cached!.offset) {
      if (st.size === cached!.offset) return cached!.todos;
      return readIncrementalFromFd(fd, path, st, cached!, opts);
    }

    return readColdFromFd(fd, path, st, kind, opts);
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

export function readSessionOpenTodos(
  q: TodoTranscriptQuery,
  sinceMs?: number,
  options: { agyNativeInputObserved?: boolean } = {},
): OpenTodos | null {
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
    ...(resolved.writableTreeRoot ? { writableTreeRoot: resolved.writableTreeRoot } : {}),
  });
  // Apply the caller's turn boundary on *every* read, including cache hits.
  // The dashboard still needs the unscoped session plan.
  if (todos && sinceMs !== undefined && resolved.dialect === 'codex') {
    const at = todoFileCache.get(resolved.path)?.fold.planAtMs;
    if (at === undefined || !Number.isFinite(at) || at < sinceMs) return null;
  }
  // Antigravity can keep an unfinished plan across turns. Scoped cards use the
  // logically newest snapshot, while the unscoped Dashboard keeps the physical one.
  if (sinceMs !== undefined && resolved.dialect === 'antigravity') {
    const fold = todoFileCache.get(resolved.path)?.fold;
    if (!fold) return todos;
    const scoped = fold.agyScopedSnapshot ?? null;
    if (!scoped) return null;
    if (scoped.remaining > 0) return scoped;

    let expired = fold.agyInputAfterPlan === true
      || (fold.agyScopedPlanAtMs !== undefined && fold.agyScopedPlanAtMs < sinceMs);
    if (!expired && options.agyNativeInputObserved !== true && fold.agyInputSeq !== undefined) {
      const inputAt = fold.agyInputAtMs;
      const inputUpper = fold.agyInputUpperMs;
      // Before exact native input proof establishes ownership, a whole-second
      // interval containing admission cannot prove that a completed plan is current.
      expired = (inputUpper !== undefined && inputUpper < sinceMs)
        || (inputAt !== undefined && inputUpper !== undefined && inputAt < inputUpper
          && inputAt <= sinceMs && inputUpper >= sinceMs);
    }
    return expired ? null : scoped;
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
  opts: { cursorFooter?: boolean; writableTreeRoot?: string } = {},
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
  if (!cursor || scanError) {
    todoFileCache.delete(path);
    return readColdFromFd(fd, path, st, cached.fold.kind, opts);
  }
  cached.dev = st.dev;
  cached.ino = st.ino;
  cached.offset = opts.cursorFooter ? (footerRun.start ?? cursor.newOffset) : cursor.newOffset;
  cached.todos = finalizeTodoFold(cached.fold);
  return cached.todos;
}

function readColdFromFd(
  fd: number,
  path: string,
  st: Stats,
  kind: TodoDialect,
  opts: { cursorFooter?: boolean; writableTreeRoot?: string } = {},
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
  if (!cursor || scanError) {
    todoFileCache.delete(path);
    return null;
  }
  const todos = finalizeTodoFold(fold);
  if (todoFileCache.size >= TODO_CACHE_MAX_ENTRIES && !todoFileCache.has(path)) {
    const oldest = todoFileCache.keys().next().value;
    if (oldest !== undefined) todoFileCache.delete(oldest);
  }
  const offset = opts.cursorFooter ? (footerRun.start ?? cursor.newOffset) : cursor.newOffset;
  todoFileCache.set(path, {
    dev: st.dev,
    ino: st.ino,
    offset,
    fold,
    todos,
    writableTreeRoot: opts.writableTreeRoot,
  });
  return todos;
}

function foldJsonLine(fold: TodoFoldState, line: string): void {
  if (!line.trim()) return;
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === 'object') foldTodoEntry(fold, parsed);
  } catch {
    // 跳过半写/损坏行。
  }
}
