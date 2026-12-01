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
