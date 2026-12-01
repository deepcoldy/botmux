/**
 * 受管自续跑的预算闸口。
 *
 * 「自续跑」是会话里的 agent 自己把一条新指令排进同一个会话（比如已获授权后
 * 去原话题补一句「继续发布」），不经过 Lark 自消息。它天然有自循环风险：一轮
 * 结束前的续跑会再开一轮，再续跑……所以按会话做滚动窗口配额，超了直接拒绝，
 * 让调用方把话交回给主人，而不是无限自我加注。
 */
export const SELF_CONTINUE_WINDOW_MS = 15 * 60_000;
export const SELF_CONTINUE_MAX_PER_WINDOW = 3;

export type SelfContinueBudget = { windowStartedAt: number; count: number };

export type SelfContinueAdmission =
  | { ok: true; budget: SelfContinueBudget }
  | { ok: false; retryAfterMs: number };

export function admitSelfContinue(
  budget: SelfContinueBudget | undefined,
  now: number,
  windowMs: number = SELF_CONTINUE_WINDOW_MS,
  maxPerWindow: number = SELF_CONTINUE_MAX_PER_WINDOW,
): SelfContinueAdmission {
  if (!budget || now - budget.windowStartedAt >= windowMs || budget.count < 0) {
    return { ok: true, budget: { windowStartedAt: now, count: 1 } };
  }
  if (budget.count >= maxPerWindow) {
    return { ok: false, retryAfterMs: budget.windowStartedAt + windowMs - now };
  }
  return { ok: true, budget: { windowStartedAt: budget.windowStartedAt, count: budget.count + 1 } };
}

/** 幂等键只允许安全字符；不合法时由调用方退回随机 turnId。 */
export function normalizeSelfContinueKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return /^[A-Za-z0-9:_-]{1,96}$/.test(trimmed) ? trimmed : undefined;
}

/** threadRootId 的合法形状与 deliverOwnerBatchTurn 内的校验保持一致。 */
const SELF_CONTINUE_THREAD_ROOT_RE = /^om_[A-Za-z0-9_-]{1,128}$/;

/**
 * 解析 self-continue 投递时应使用的话题根锚点。
 *
 * activeSessions 的注册表 key 对 thread 作用域用 rootMessageId（om_ 话题根），
 * 对 chat/p2p 作用域用 chatId——而 chat 作用域会话按存储不变量
 * `Session.rootMessageId === chatId`（oc_ 前缀，见 session-store 的修复逻辑）。
 * 因此不能无条件把 rootMessageId 当作 threadRootId 传给 deliverOwnerBatchTurn：
 * 否则 chat/p2p 会话会撞它的 `^om_` 校验而 409，或在 key 不匹配时错建新会话。
 * 只有 thread 作用域且 root 是合法 om_ id 时才返回 threadRootId；其余返回
 * undefined，让投递锚点回落 chatId，与注册表 key 恒等。
 */
export function resolveSelfContinueThreadRoot(
  scope: string | undefined,
  rootMessageId: unknown,
): string | undefined {
  if (scope !== 'thread' || typeof rootMessageId !== 'string') return undefined;
  const trimmed = rootMessageId.trim();
  return SELF_CONTINUE_THREAD_ROOT_RE.test(trimmed) ? trimmed : undefined;
}
