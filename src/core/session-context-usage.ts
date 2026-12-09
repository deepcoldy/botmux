/**
 * 把一次用量快照投影成 `botmux observe` 的 `context` 块（SessionRow.contextUsage）。
 *
 * 纯函数，不读盘：transcript 读取在 cost-calculator（共享同一份文件缓存），
 * statusline 快照读取由调用方做完再传进来。
 *
 * 原则：拿不到就整块缺省，不填 0、不按模型名猜窗口。
 *  - usedTokens：最近一次请求的提示大小（不是累计）；仅当 CLI 原生只报比例
 *    （如 Qoder 托管模型 `context_usage_ratio`）且 `percentUsed` 落在 [0, 100]
 *    有限区间时允许 `usedTokens: 0` 并附带 `percentUsed`。
 *  - windowTokens：Codex 取 rollout 里的 model_context_window；Claude 取 statusline
 *    快照的 context_window_size（快照过期时调用方不传 ⇒ null）。
 *  - compactions：来自 cost-calculator 的计数，未知就是 null。
 */
import type { ObserveContext } from '../services/session-observe.js';
import type { SessionContextObservation, SessionUsageSnapshot } from './cost-calculator.js';

function validPercentUsed(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : undefined;
}

export function buildContextUsage(input: {
  snapshot: Pick<SessionUsageSnapshot, 'context'>;
  contextObservation?: SessionContextObservation;
  /** Claude Code only: `context_window_size` from a fresh statusline snapshot. */
  statuslineWindowTokens?: number;
}): ObserveContext | undefined {
  const { context } = input.snapshot;
  const { contextObservation } = input;
  if (!context || !contextObservation) return undefined;

  const hasPositiveUsedTokens = typeof context.usedTokens === 'number'
    && Number.isFinite(context.usedTokens)
    && context.usedTokens > 0;
  const ratioOnlyPercent = !hasPositiveUsedTokens && context.usedTokens === 0
    ? validPercentUsed(context.percentUsed)
    : undefined;
  if (!hasPositiveUsedTokens && ratioOnlyPercent === undefined) return undefined;

  const reportedWindow = contextObservation.source === 'claude-transcript'
    ? input.statuslineWindowTokens
    : context.windowTokens;
  const windowTokens = typeof reportedWindow === 'number' && Number.isFinite(reportedWindow) && reportedWindow > 0
    ? reportedWindow
    : null;

  return {
    usedTokens: context.usedTokens,
    windowTokens,
    ...(ratioOnlyPercent !== undefined ? { percentUsed: ratioOnlyPercent } : {}),
    compactions: contextObservation.compactions,
    measuredAt: contextObservation.measuredAtMs,
    source: contextObservation.source,
  };
}
