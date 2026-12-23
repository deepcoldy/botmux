// src/core/session-task-status.ts
//
// 会话任务状态：看板列、表格状态、概览计数、状态色条和决策看板共用的一套推导。
// 只读 daemon 已有的事实（运行态、举手、TUI 选择框、待选仓库、本轮结果、TODO），
// 不引入任何人工维护的字段。零依赖，dashboard 前端和 daemon 都直接引用。

// Pure helpers shared by the dashboard and daemon (no Node dependencies).
import { NO_TRANSCRIPT_START_ERROR_CODE, normalizePreStartDiagnosticDetail } from '../services/pre-start-diagnostic.js';

/** 一轮结束时 daemon 记下的结果。 */
export type TurnOutcome = 'delivered' | 'interrupted' | 'no_output';

export interface SessionLastTurn {
  turnId: string;
  outcome: TurnOutcome;
  /** daemon 确认结果的时刻（epoch ms）。delivered 时晚于最终回复送达。 */
  at: number;
  /** 普通群值守 Trace 的最终消息回执时间，可能早于结算时间 at。 */
  deliveredAt?: number;
  /** 这一轮开始的时刻（daemon 把输入交给 CLI）。daemon 重启前开始的轮没有。 */
  startedAt?: number;
  /** 最终回复第一行（仅 delivered）。 */
  summary?: string;
  /** 中断时的错误码（interrupted）；no_output 只会带 TASK_BLOCKED_ERROR_CODE。 */
  errorCode?: string;
  /** Allowlisted provider diagnosis for an unstarted turn, never terminal text. */
  detail?: string;
  /** 这个时刻及之前的会话活动是维护性输入（自动压缩），不算新一轮，结果仍代表现状。 */
  heldThrough?: number;
  /** Exact retry that produced this result; absent on legacy rows. */
  dispatchAttempt?: number;
}

/** no_output 的错误码：本轮用 `botmux send --attention` 报了阻碍，还没有本轮的结果回执。 */
export const TASK_BLOCKED_ERROR_CODE = 'task_blocked';

/** 本轮结果的时效窗口：休眠会话超过它的中断不再算「需要你」，也不再留在看板上。 */
export const RECENT_TURN_WINDOW_MS = 24 * 60 * 60 * 1000;

export const BUSY_RUNTIME_STATUSES: ReadonlySet<string> = new Set(['starting', 'working', 'analyzing', 'active']);

export type NeedsYouReason = 'attention' | 'tui_prompt' | 'pending_repo' | 'limited' | 'stalled' | 'interrupted';

export type SessionTaskStatus =
  | { kind: 'closed'; at?: number }
  | { kind: 'needs_you'; reason: NeedsYouReason; detail?: string; at?: number }
  | { kind: 'working'; since?: number }
  | { kind: 'delivered'; at: number; summary?: string; background?: number }
  | { kind: 'unfinished'; remaining: number }
  | { kind: 'idle' };

export type SessionTaskKind = SessionTaskStatus['kind'];

export const SESSION_TASK_KINDS: readonly SessionTaskKind[] = ['needs_you', 'working', 'delivered', 'unfinished', 'idle', 'closed'];

/** 推导所需的会话事实，字段与 dashboard SessionRow 同名。 */
export interface SessionTaskFacts {
  status?: unknown;
  closedAt?: unknown;
  pendingRepo?: unknown;
  tuiPromptActive?: unknown;
  permissionPromptActive?: unknown;
  agentAttention?: unknown;
  busySinceAt?: unknown;
  lastMessageAt?: unknown;
  lastTurn?: unknown;
  backgroundOnly?: unknown;
  backgroundTaskCount?: unknown;
  turnDeliveryBlocks?: unknown;
  openTodos?: unknown;
  /** Dashboard 内存诊断标记：本次启动恢复该会话失败（仅 dashboard 行携带）。 */
  restoreFailed?: unknown;
}

/** dashboard 前端的行是宽松的 Record，这里一并接受。 */
type FactsInput = SessionTaskFacts | Readonly<Record<string, unknown>>;

const OUTCOMES: ReadonlySet<string> = new Set(['delivered', 'interrupted', 'no_output']);
export const TURN_SUMMARY_MAX_CHARS = 120;

function finiteMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 校验持久化/跨进程传来的本轮结果；形状不对一律当读不到。 */
export function normalizeLastTurn(raw: unknown): SessionLastTurn | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const turnId = text(r.turnId);
  const at = finiteMs(r.at);
  if (!turnId || at === undefined || typeof r.outcome !== 'string' || !OUTCOMES.has(r.outcome)) return undefined;
  const summary = text(r.summary);
  const errorCode = text(r.errorCode);
  const detail = r.outcome === 'interrupted' && errorCode === NO_TRANSCRIPT_START_ERROR_CODE
    ? normalizePreStartDiagnosticDetail(r.detail) : undefined;
  const heldThrough = finiteMs(r.heldThrough);
  const startedAt = finiteMs(r.startedAt);
  const deliveredAt = finiteMs(r.deliveredAt);
  const dispatchAttempt = finiteMs(r.dispatchAttempt);
  return {
    turnId,
    outcome: r.outcome as TurnOutcome,
    at,
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    ...(startedAt !== undefined && startedAt <= at ? { startedAt } : {}),
    ...(r.outcome === 'delivered' && deliveredAt !== undefined && deliveredAt <= at
      && (startedAt === undefined || deliveredAt >= startedAt) ? { deliveredAt } : {}),
    ...(summary ? { summary: summary.slice(0, TURN_SUMMARY_MAX_CHARS) } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(detail ? { detail } : {}),
    ...(heldThrough !== undefined && heldThrough > at ? { heldThrough } : {}),
  };
}

/** 晚于这个时刻的会话活动才算新一轮的输入。 */
export function lastTurnCurrentThrough(turn: SessionLastTurn): number {
  return Math.max(turn.at, turn.heldThrough ?? 0);
}

/** 本轮结果是否还代表会话现状：之后又来了消息（新一轮的输入）就不再算数。 */
export function currentLastTurn(input: FactsInput): SessionLastTurn | undefined {
  const facts = input as SessionTaskFacts;
  const turn = normalizeLastTurn(facts.lastTurn);
  if (!turn) return undefined;
  const lastMessageAt = finiteMs(facts.lastMessageAt);
  return lastMessageAt !== undefined && lastMessageAt > lastTurnCurrentThrough(turn) ? undefined : turn;
}

function attentionOf(input: FactsInput): { reason?: string; at?: number; agent: boolean } | undefined {
  const facts = input as SessionTaskFacts;
  const a = facts.agentAttention;
  if (!a || typeof a !== 'object') return undefined;
  const r = a as Record<string, unknown>;
  return { reason: text(r.reason), at: finiteMs(r.at), agent: r.source === 'agent' };
}

interface DeliveryBlockFact {
  turnId: string;
  at: number;
  dispatchAttempt?: number;
  reason?: string;
  resolvedBy?: string;
}

function deliveryBlockFacts(input: FactsInput): DeliveryBlockFact[] {
  const raw = (input as SessionTaskFacts).turnDeliveryBlocks;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const out: DeliveryBlockFact[] = [];
  for (const [turnId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const record = value as Record<string, unknown>;
    const at = finiteMs(record.at);
    const dispatchAttempt = finiteMs(record.dispatchAttempt);
    if (!turnId || at === undefined) continue;
    out.push({
      turnId, at,
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      ...(text(record.reason) ? { reason: text(record.reason) } : {}),
      ...(text(record.resolvedBy) ? { resolvedBy: text(record.resolvedBy) } : {}),
    });
  }
  return out;
}

/** An unresolved block is the durable counterpart of the in-memory agent hand.
 * Newer input, a newer busy stretch, or another turn's later result supersedes
 * it; the block's own terminal result deliberately does not. */
function blockingDeliveryBlock(input: FactsInput, busy: boolean, now: number): DeliveryBlockFact | undefined {
  const facts = input as SessionTaskFacts;
  const status = String(facts.status ?? '');
  const turn = normalizeLastTurn(facts.lastTurn);
  const lastMessageAt = finiteMs(facts.lastMessageAt) ?? 0;
  const maintainedThrough = turn?.heldThrough ?? 0;
  const activityAt = lastMessageAt <= maintainedThrough ? 0 : lastMessageAt;
  const busySince = busy ? finiteMs(facts.busySinceAt) ?? 0 : 0;
  let latest: DeliveryBlockFact | undefined;
  for (const block of deliveryBlockFacts(input)) {
    if (block.resolvedBy) continue;
    if (status === 'dormant' && now - block.at >= RECENT_TURN_WINDOW_MS) continue;
    if (activityAt > block.at) continue;
    if (turn?.turnId === block.turnId && turn.dispatchAttempt !== undefined
      && block.dispatchAttempt !== undefined && turn.dispatchAttempt > block.dispatchAttempt) continue;
    if (turn && turn.turnId !== block.turnId
      && Math.max(turn.at, turn.startedAt ?? 0) > block.at) continue;
    if (busySince > block.at && turn?.turnId !== block.turnId) continue;
    if (!latest || block.at > latest.at) latest = block;
  }
  return latest;
}

/** Shared by cleanup/maintenance admission so a restored persistent hand has
 * the same protection as the process-local agentAttention field. */
export function hasBlockingTurnDeliveryBlock(input: FactsInput, now: number = Date.now()): boolean {
  const status = String((input as SessionTaskFacts).status ?? '');
  return !!blockingDeliveryBlock(input, BUSY_RUNTIME_STATUSES.has(status), now);
}

/**
 * 还挡着任务状态的举手。举手只在真人回复时清除，bot 协作群里可能一直挂着；之后又开了新一轮
 * （正在跑，或已经有了新一轮的结果）就说明有人接着推进了，按新一轮算。举手那一轮本身的结果不算：
 * agent 常常在一轮中间举手、然后结束这一轮。读不到时刻就当还挡着。
 */
function blockingAttention(input: FactsInput, busy: boolean): ReturnType<typeof attentionOf> {
  const facts = input as SessionTaskFacts;
  const attention = attentionOf(facts);
  if (!attention || attention.at === undefined) return attention;
  const busySince = busy ? finiteMs(facts.busySinceAt) ?? 0 : 0;
  const turnStart = normalizeLastTurn(facts.lastTurn)?.startedAt ?? 0;
  return Math.max(busySince, turnStart) > attention.at ? undefined : attention;
}

function remainingTodos(input: FactsInput): number {
  const facts = input as SessionTaskFacts;
  const todos = facts.openTodos;
  if (!todos || typeof todos !== 'object') return 0;
  const remaining = (todos as Record<string, unknown>).remaining;
  return typeof remaining === 'number' && remaining > 0 ? remaining : 0;
}

function needsYou(reason: NeedsYouReason, detail?: string, at?: number): SessionTaskStatus {
  return { kind: 'needs_you', reason, ...(detail ? { detail } : {}), ...(at !== undefined ? { at } : {}) };
}

/**
 * 优先级自上而下：已关闭 → 需要你 → 进行中 → 本轮结果（中断 / 已交付）→ 没做完 → 空闲。
 * 读不到本轮结果（旧会话、从没跑过、结果被后来的消息盖过）只会落到「没做完 / 空闲」，
 * 绝不推成已交付。
 */
export function deriveSessionTaskStatus(input: FactsInput, now: number = Date.now()): SessionTaskStatus {
  const facts = input as SessionTaskFacts;
  const status = String(facts.status ?? '');
  if (status === 'closed') {
    const at = finiteMs(facts.closedAt);
    return at !== undefined ? { kind: 'closed', at } : { kind: 'closed' };
  }
  const busy = BUSY_RUNTIME_STATUSES.has(status);
  const attention = blockingAttention(facts, busy);
  if (attention?.agent) return needsYou('attention', attention.reason, attention.at);
  const deliveryBlock = blockingDeliveryBlock(facts, busy, now);
  const deliveryBlockTurn = currentLastTurn(facts);
  const alreadyProjected = !!deliveryBlock && !!deliveryBlockTurn
    && deliveryBlockTurn.turnId === deliveryBlock.turnId
    && deliveryBlockTurn.outcome === 'no_output' && deliveryBlockTurn.errorCode === TASK_BLOCKED_ERROR_CODE;
  if (deliveryBlock && !alreadyProjected) {
    return needsYou('attention', deliveryBlock.reason ?? TASK_BLOCKED_ERROR_CODE, deliveryBlock.at);
  }
  if (facts.tuiPromptActive || facts.permissionPromptActive) return needsYou('tui_prompt');
  if (facts.pendingRepo) return needsYou('pending_repo');
  if (status === 'limited') return needsYou('limited');
  if (status === 'stalled') return needsYou('stalled');
  const turn = currentLastTurn(facts);
  if (status === 'interrupted' && turn?.outcome !== 'delivered') {
    return needsYou('interrupted', attention?.reason ?? turn?.detail ?? turn?.errorCode, attention?.at);
  }
  // daemon 自己举的手（失败卡、最终回复投递失败、续跑失败、审核拦截等）都是这一轮没走完。
  if (attention) return needsYou('interrupted', attention.reason, attention.at);
  const background = positiveInt(facts.backgroundTaskCount);
  // 前台主回合已交付、仅剩后台任务维持运行态（如残留后台 shell 持续报忙）时，任务已轮到人复核，
  // 不再钉在 working；保留 background 计数供界面提示。no_output + 后台任务仍走下方 working。
  if (busy && facts.backgroundOnly === true && turn?.outcome === 'delivered') {
    return {
      kind: 'delivered',
      at: turn.at,
      ...(turn.summary ? { summary: turn.summary } : {}),
      ...(background !== undefined ? { background } : {}),
    };
  }
  if (busy) {
    const since = finiteMs(facts.busySinceAt);
    return since !== undefined ? { kind: 'working', since } : { kind: 'working' };
  }
  // 休眠多日的旧中断没人接手也不会再动，留在「需要你」里只会越积越多。
  const staleDormant = status === 'dormant' && turn !== undefined && now - turn.at >= RECENT_TURN_WINDOW_MS;
  if (turn?.outcome === 'interrupted' && !staleDormant) return needsYou('interrupted', turn.detail ?? turn.errorCode, turn.at);
  // 举手那一轮的阻碍落了盘：daemon 重启丢了内存里的举手，也还是「需要你」。
  if (turn?.outcome === 'no_output' && turn.errorCode === TASK_BLOCKED_ERROR_CODE && !staleDormant
    && !deliveryBlockFacts(facts).some(block => block.turnId === turn.turnId && block.resolvedBy
      && (block.dispatchAttempt === undefined || turn.dispatchAttempt === undefined
        || block.dispatchAttempt === turn.dispatchAttempt))) {
    return needsYou('interrupted', turn.errorCode, turn.at);
  }
  if (turn?.outcome === 'delivered') {
    return {
      kind: 'delivered',
      at: turn.at,
      ...(turn.summary ? { summary: turn.summary } : {}),
      ...(background !== undefined ? { background } : {}),
    };
  }
  const remaining = remainingTodos(facts);
  if (remaining > 0) return { kind: 'unfinished', remaining };
  return { kind: 'idle' };
}

/**
 * Dashboard 展示用任务态：`restoreFailed` 是「本次启动未能恢复此会话」的
 * 内存诊断，属于需要人工处理的状态。非 closed 行统一按 needs_you 参与看板列、
 * 状态色条、徽标 tone 与状态筛选，避免出现「已交付 Done 列 + 失败文案」的矛盾。
 * 具体文案仍由 sessionTaskStatusText 的 restoreFailed 分支给出。
 *
 * 后端观察（session-observe）、决策看板与飞书项目群卡片继续用
 * deriveSessionTaskStatus：它们的 facts 来自持久会话，不携带这个仅存在于
 * dashboard 行上的内存标记。closed 行（含客户端浅合并残留标记）不走覆盖，
 * 保持 closed 语义。
 */
export function deriveDisplayTaskStatus(input: FactsInput, now: number = Date.now()): SessionTaskStatus {
  const facts = input as SessionTaskFacts;
  if (facts.restoreFailed === true && String(facts.status ?? '') !== 'closed') {
    return needsYou('attention');
  }
  return deriveSessionTaskStatus(input, now);
}

/**
 * 最近一次任务状态变化的时刻：新消息、开始新一轮、一轮结束、举手。自动压缩这类维护输入也会刷新
 * 最近消息时间，但它被本轮结果的 heldThrough 盖住，不算新消息。
 */
export function taskStatusChangedAt(input: FactsInput): number {
  const facts = input as SessionTaskFacts;
  const attention = attentionOf(facts);
  const turn = normalizeLastTurn(facts.lastTurn);
  const lastMessageAt = finiteMs(facts.lastMessageAt) ?? 0;
  const deliveryBlockAt = Math.max(0, ...deliveryBlockFacts(facts).filter(block => !block.resolvedBy).map(block => block.at));
  return Math.max(
    0,
    lastMessageAt > (turn?.heldThrough ?? 0) ? lastMessageAt : 0,
    finiteMs(facts.busySinceAt) ?? 0,
    turn?.at ?? 0,
    attention?.at ?? 0,
    deliveryBlockAt,
  );
}

/** 最终回复的第一行，去掉 Markdown 标题/引用/列表前缀和强调符号。 */
export function replySummaryLine(raw: unknown, max = TURN_SUMMARY_MAX_CHARS): string | undefined {
  if (typeof raw !== 'string') return undefined;
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().startsWith('```')) continue;
    const cleaned = line
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, '')
      .replace(/\*\*|__|`/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || /^[-*_=|:\s]{3,}$/.test(cleaned)) continue;
    return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
  }
  return undefined;
}
