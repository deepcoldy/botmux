import type { TrustedCaller } from '../types.js';
import { botReadOnlySessionRoutingAnchor } from './bot-read-only-admission.js';
import { activeSessionKey, sessionKey, type DaemonSession } from './types.js';

/** 受管自续跑的滑动窗口预算与投递目标校验。 */
export const SELF_CONTINUE_WINDOW_MS = 15 * 60_000;
export const SELF_CONTINUE_MAX_PER_WINDOW = 3;

export type SelfContinueBudget = { admittedAt: number[] };

export type SelfContinueBudgetAdmission =
  | { ok: true; budget: SelfContinueBudget }
  | { ok: false; retryAfterMs: number };

function recentAdmissions(budget: SelfContinueBudget | undefined, now: number, windowMs: number): number[] {
  return (budget?.admittedAt ?? [])
    .filter(admittedAt => Number.isFinite(admittedAt) && now - admittedAt < windowMs)
    .sort((a, b) => a - b);
}

/** 真滑动窗口：逐条淘汰窗口外准入，而不是在固定边界一次清空计数。 */
export function admitSelfContinue(
  budget: SelfContinueBudget | undefined,
  now: number,
  windowMs: number = SELF_CONTINUE_WINDOW_MS,
  maxPerWindow: number = SELF_CONTINUE_MAX_PER_WINDOW,
): SelfContinueBudgetAdmission {
  const admittedAt = recentAdmissions(budget, now, windowMs);
  if (admittedAt.length >= maxPerWindow) {
    return { ok: false, retryAfterMs: Math.max(1, admittedAt[0]! + windowMs - now) };
  }
  return { ok: true, budget: { admittedAt: [...admittedAt, now] } };
}

/** 幂等键只允许安全字符；不合法时由调用方退回随机 turnId。 */
export function normalizeSelfContinueKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return /^[A-Za-z0-9:_-]{1,96}$/.test(trimmed) ? trimmed : undefined;
}

const SELF_CONTINUE_THREAD_ROOT_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const SELF_CONTINUE_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;

export type SelfContinueDeliveryTarget =
  | { ok: true; chatId: string; threadRootId?: string }
  | { ok: false; error: 'invalid_thread_root' | 'unsupported_session_anchor' };

/**
 * Self-continue 只允许普通非 adopt 的 Lark thread/chat/p2p 会话。可见锚点必须与
 * activeSessionKey 完全一致（机主/访客车道后缀除外，它不改变投递地址）：principal-lane、
 * deferred schedule、doc/HTTP/headless 等虚拟或合成地址一律 fail closed，绝不退回
 * chatId 错投或另建会话。
 */
export function resolveSelfContinueDeliveryTarget(ds: DaemonSession): SelfContinueDeliveryTarget {
  const chatId = typeof ds.chatId === 'string' ? ds.chatId.trim() : '';
  if (!SELF_CONTINUE_CHAT_ID_RE.test(chatId) || ds.session.chatId !== chatId
    || ds.adoptedFrom || ds.session.adoptedFrom) {
    return { ok: false, error: 'unsupported_session_anchor' };
  }
  let anchor = chatId;
  let threadRootId: string | undefined;
  if (ds.scope === 'thread') {
    const root = typeof ds.session.rootMessageId === 'string' ? ds.session.rootMessageId.trim() : '';
    if (!SELF_CONTINUE_THREAD_ROOT_RE.test(root)) return { ok: false, error: 'invalid_thread_root' };
    threadRootId = root;
    anchor = root;
  } else if (ds.scope !== 'chat') {
    return { ok: false, error: 'unsupported_session_anchor' };
  }
  const lane = ds.session.readOnlySessionLane;
  if (activeSessionKey(ds) !== sessionKey(lane ? botReadOnlySessionRoutingAnchor(anchor, lane) : anchor, ds.larkAppId)) {
    return { ok: false, error: 'unsupported_session_anchor' };
  }
  return { ok: true, chatId, ...(threadRootId ? { threadRootId } : {}) };
}

export interface SelfContinueTurnSnapshot {
  daemonSession: DaemonSession;
  sessionId: string;
  turnId: string;
  dispatchAttempt?: number;
  capability?: string;
  caller: TrustedCaller;
}

export type SelfContinueTurnAdmission =
  | { ok: true; snapshot: SelfContinueTurnSnapshot }
  | { ok: false; error: 'active_turn_required' | 'direct_human_turn_required' };

function claimedDispatchAttempt(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
}

/** 所有鉴权路径都必须证明同一个实时轮次；本产品入口只接受真人即时回合。 */
export function admitSelfContinueTurn(
  ds: DaemonSession,
  body: Record<string, unknown>,
): SelfContinueTurnAdmission {
  const live = ds.managedTurnOrigin;
  const claimedTurnId = typeof body.originTurnId === 'string' ? body.originTurnId : undefined;
  const claimedAttempt = claimedDispatchAttempt(body.originDispatchAttempt);
  if (ds.session.status !== 'active' || !live?.turnId || !claimedTurnId
    || live.turnId !== claimedTurnId
    || (body.originDispatchAttempt !== undefined && claimedAttempt === undefined)
    || live.dispatchAttempt !== claimedAttempt
    || ds.activeInteractiveTurn?.turnId !== live.turnId) {
    return { ok: false, error: 'active_turn_required' };
  }
  const caller = ds.activeInteractiveTurn.caller;
  if (caller.senderType !== 'user' || caller.source !== undefined || caller.taskContinuation
    || caller.requestLarkAppId !== ds.larkAppId) {
    return { ok: false, error: 'direct_human_turn_required' };
  }
  return {
    ok: true,
    snapshot: {
      daemonSession: ds,
      sessionId: ds.session.sessionId,
      turnId: live.turnId,
      ...(live.dispatchAttempt !== undefined ? { dispatchAttempt: live.dispatchAttempt } : {}),
      ...(live.capability ? { capability: live.capability } : {}),
      caller: structuredClone(caller),
    },
  };
}

/** 在 active-session key 锁内、实际发送前重验异步等待期间没有换会话/换轮/换身份。 */
export function assertSelfContinueTurnCurrent(
  ds: DaemonSession,
  activeSessions: Map<string, DaemonSession>,
  snapshot: SelfContinueTurnSnapshot,
): void {
  const live = ds.managedTurnOrigin;
  const active = ds.activeInteractiveTurn;
  const sameCaller = active && JSON.stringify(active.caller) === JSON.stringify(snapshot.caller);
  if (ds !== snapshot.daemonSession
    || activeSessions.get(activeSessionKey(ds)) !== ds
    || ds.session.status !== 'active'
    || ds.session.sessionId !== snapshot.sessionId
    || live?.turnId !== snapshot.turnId
    || live.dispatchAttempt !== snapshot.dispatchAttempt
    || live.capability !== snapshot.capability
    || active?.turnId !== snapshot.turnId
    || !sameCaller) {
    throw new Error('self_continue_origin_changed');
  }
}

export interface SelfContinueDelivered {
  sessionId: string;
  created: boolean;
  turnId: string;
}

export type SelfContinueCoordinatorAdmission =
  | { ok: true; replayed: boolean; delivered: SelfContinueDelivered }
  | { ok: false; retryAfterMs: number };

type KeyedEntry = {
  sessionId: string;
  pending: Promise<SelfContinueDelivered>;
  value?: SelfContinueDelivered;
  expiresAt?: number;
};

/** 会话内 keyed 去重 + 成功结果回放；预算只由真正的新请求消耗。 */
export class SelfContinueAdmissionController {
  private readonly budgets = new Map<string, SelfContinueBudget>();
  private readonly keyed = new Map<string, KeyedEntry>();
  private readonly isSessionActive: (sessionId: string) => boolean;
  private readonly now: () => number;

  constructor(
    opts: {
      isSessionActive?: (sessionId: string) => boolean;
      maxTrackedSessions?: number;
      maxTrackedKeys?: number;
      now?: () => number;
    } = {},
    private readonly maxTrackedSessions = opts.maxTrackedSessions ?? 1024,
    private readonly maxTrackedKeys = opts.maxTrackedKeys ?? 1024,
  ) {
    this.isSessionActive = opts.isSessionActive ?? (() => true);
    this.now = opts.now ?? (() => Date.now());
  }

  async admit(args: {
    sessionId: string;
    idempotencyKey?: string;
    freshTurnId: string;
    now: number;
    deliver: (turnId: string) => Promise<{ sessionId: string; created: boolean }>;
  }): Promise<SelfContinueCoordinatorAdmission> {
    this.prune(args.now);
    const key = normalizeSelfContinueKey(args.idempotencyKey);
    const keyedId = key ? JSON.stringify([args.sessionId, key]) : undefined;
    if (keyedId) {
      const existing = this.keyed.get(keyedId);
      if (existing) {
        // 并发等待同一次 delivery；已完成的响应丢失重试直接回放。两者都不再计预算。
        const delivered = existing.value ?? await existing.pending;
        return { ok: true, replayed: true, delivered };
      }
    }

    const budget = admitSelfContinue(this.budgets.get(args.sessionId), args.now);
    if (!budget.ok) return budget;
    if (keyedId) {
      // 只有确定准入新请求后才允许淘汰其它完成项；预算拒绝绝不能改变幂等状态。
      // 若全是 pending 则明确拒绝，不让挂起 delivery 使 Map 无界增长；此拒绝不计预算。
      while (this.keyed.size >= this.maxTrackedKeys) {
        const oldestCompleted = [...this.keyed].find(([, entry]) => !!entry.value)?.[0];
        if (oldestCompleted === undefined) throw new Error('self_continue_key_capacity');
        this.keyed.delete(oldestCompleted);
      }
    }
    this.budgets.delete(args.sessionId);
    this.budgets.set(args.sessionId, budget.budget);

    const turnId = key ? `self:${key}` : args.freshTurnId;
    // 先建立 entry，再从 microtask 调 delivery：同键并发不可能穿透到第二次投递。
    const pending = Promise.resolve()
      .then(() => args.deliver(turnId))
      .then(delivered => ({ ...delivered, turnId }));
    const entry: KeyedEntry = { sessionId: args.sessionId, pending };
    if (keyedId) this.keyed.set(keyedId, entry);
    this.trim();
    try {
      const delivered = await pending;
      entry.value = delivered;
      entry.expiresAt = this.now() + SELF_CONTINUE_WINDOW_MS;
      this.trim();
      return { ok: true, replayed: false, delivered };
    } catch (error) {
      // 明确的 delivery 失败允许稍后用同键重试；已经等待中的并发调用仍共享本次失败。
      if (keyedId && this.keyed.get(keyedId) === entry) this.keyed.delete(keyedId);
      throw error;
    }
  }

  private prune(now: number): void {
    for (const [sessionId, budget] of this.budgets) {
      const admittedAt = recentAdmissions(budget, now, SELF_CONTINUE_WINDOW_MS);
      if (!this.isSessionActive(sessionId) || admittedAt.length === 0) this.budgets.delete(sessionId);
      else this.budgets.set(sessionId, { admittedAt });
    }
    for (const [key, entry] of this.keyed) {
      if ((!entry.value && entry.expiresAt === undefined)
        || (this.isSessionActive(entry.sessionId) && (entry.expiresAt ?? Infinity) > now)) continue;
      this.keyed.delete(key);
    }
  }

  private trim(): void {
    while (this.budgets.size > this.maxTrackedSessions) {
      const oldest = this.budgets.keys().next().value;
      if (oldest === undefined) break;
      this.budgets.delete(oldest);
    }
    if (this.keyed.size <= this.maxTrackedKeys) return;
    // 未完成 delivery 不淘汰；完成项按插入序有界回收，极端并发只短暂超出上限。
    for (const [key, entry] of this.keyed) {
      if (!entry.value) continue;
      this.keyed.delete(key);
      if (this.keyed.size <= this.maxTrackedKeys) break;
    }
  }
}
