import { normalizeReplyCostSnapshot } from '../services/reply-turn-cost.js';
/**
 * card-usage-normalize.ts — `botmux send` 从 daemon IPC `/api/sessions/:id/usage`
 * 读回的用量快照的白名单式规范化。
 *
 * 白名单而非透传：IPC 响应来自 daemon 进程（可信），但版本可能不一致（旧 daemon /
 * 新 CLI 或反之），逐字段校验后 CLI 侧的卡片渲染永远不会拿到 NaN / 负数 / 字符串。
 * 每个字段独立判定，不合法就丢弃该字段而不是整份快照。
 *
 * 独立成模块（不放 cli.ts）：cli.ts 顶层就是命令分发 switch，测试无法直接 import。
 */
import type { CardUsageSnapshot } from '../im/lark/md-card.js';
import { MAX_SEGMENTS, MAX_SEGMENT_CHARS } from '../services/card-footer-extension.js';
import { MODEL_DISPLAY_UNSAFE_CONTROL } from '../services/model-display-name.js';
import { isCardCostCurrency } from '../services/model-pricing.js';
import type { StatuslineQuota } from '../services/statusline-snapshot.js';

function nonNegativeFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/** 0–100 的百分比；越界 / 非数值 ⇒ undefined。 */
function percentField(v: unknown): number | undefined {
  return nonNegativeFinite(v) && v <= 100 ? v : undefined;
}

/** 正毫秒时间戳；`<= 0` / 非数值 ⇒ undefined。 */
function resetsAtField(v: unknown): number | undefined {
  return nonNegativeFinite(v) && v > 0 ? v : undefined;
}

/** statusline 配额段（ctx / 5h / 7d）。一个字段都没通过 ⇒ undefined（调用方不带 key）。 */
export function normalizeCardUsageQuota(value: unknown): StatuslineQuota | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const q = value as Record<string, unknown>;
  const out: StatuslineQuota = {};
  const set = <K extends keyof StatuslineQuota>(k: K, v: StatuslineQuota[K] | undefined) => {
    if (v !== undefined) out[k] = v;
  };
  set('contextPercent', percentField(q.contextPercent));
  set('contextUsedTokens', nonNegativeFinite(q.contextUsedTokens) && q.contextUsedTokens > 0 ? Math.round(q.contextUsedTokens) : undefined);
  set('contextWindowTokens', nonNegativeFinite(q.contextWindowTokens) && q.contextWindowTokens > 0 ? q.contextWindowTokens : undefined);
  set('fiveHourPercent', percentField(q.fiveHourPercent));
  set('fiveHourResetsAtMs', resetsAtField(q.fiveHourResetsAtMs));
  set('sevenDayPercent', percentField(q.sevenDayPercent));
  set('sevenDayResetsAtMs', resetsAtField(q.sevenDayResetsAtMs));
  return Object.keys(out).length > 0 ? out : undefined;
}

/** cardFooterExtension 段：只收非空字符串，段数与长度按 daemon 侧上限再截一次。 */
function normalizeExtensionSegments(value: unknown): string[] | undefined {  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && [...v].length <= MAX_SEGMENT_CHARS)
    .slice(0, MAX_SEGMENTS);
  return out.length > 0 ? out : undefined;
}

/**
 * Whether a raw daemon `/usage` payload explicitly carried the
 * `extensionSegments` key (including an empty array). The normalizer drops empty
 * arrays, so this inspects the raw payload: when the daemon spoke, its segments
 * are authoritative and a warm CLI-side producer cache must not overwrite them.
 * Only a missing key means a legacy daemon and the CLI may enrich locally.
 */
export function daemonUsageHasExtensionField(rawUsage: unknown): boolean {
  return !!rawUsage && typeof rawUsage === 'object' && !Array.isArray(rawUsage)
    && Object.prototype.hasOwnProperty.call(rawUsage, 'extensionSegments');
}

/** 会话累计费用段：仅收合法币种（usd | cny）与正有限金额。 */
function normalizeCardCost(value: unknown): CardUsageSnapshot['cost'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const c = value as Record<string, unknown>;
  if (!isCardCostCurrency(c.currency)) return undefined;
  if (!nonNegativeFinite(c.amount) || c.amount <= 0) return undefined;
  return { amount: c.amount, currency: c.currency };
}

export function normalizeCardUsageSnapshot(value: unknown): CardUsageSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const rawContext = raw.context;
  const rawTokens = raw.tokens;

  let context: CardUsageSnapshot['context'] = null;
  if (rawContext && typeof rawContext === 'object' && !Array.isArray(rawContext)) {
    const c = rawContext as Record<string, unknown>;
    if (typeof c.usedTokens === 'number'
      && Number.isFinite(c.usedTokens)
      && c.usedTokens >= 0) {
      context = {
        usedTokens: c.usedTokens,
        ...(typeof c.windowTokens === 'number'
          && Number.isFinite(c.windowTokens)
          && c.windowTokens > 0
          ? { windowTokens: c.windowTokens }
          : {}),
        ...(typeof c.percentUsed === 'number'
          && Number.isFinite(c.percentUsed)
          && c.percentUsed >= 0
          ? { percentUsed: c.percentUsed }
          : {}),
      };
    }
  }

  let tokens: CardUsageSnapshot['tokens'] = null;
  if (rawTokens && typeof rawTokens === 'object' && !Array.isArray(rawTokens)) {
    const u = rawTokens as Record<string, unknown>;
    if (typeof u.in === 'number'
      && Number.isFinite(u.in)
      && u.in >= 0
      && typeof u.out === 'number'
      && Number.isFinite(u.out)
      && u.out >= 0) {
      tokens = { in: u.in, out: u.out };
      // 缓存计数是 in 的子集：不合法或超过 in 只丢弃该字段。
      for (const key of ['cacheReadTokens', 'cacheCreateTokens'] as const) {
        const v = u[key];
        if (nonNegativeFinite(v) && v <= u.in) tokens[key] = v;
      }
    }
  }

  // statusline 配额段：只在至少一个字段合法时才带 key，保证「无数据 ⇒ 卡片与现状逐字节相同」。
  const quota = normalizeCardUsageQuota(raw.quota);
  const identity: Partial<CardUsageSnapshot> = {};
  for (const key of ['model', 'reasoningEffort', 'modelBackendVariant'] as const) {
    if (typeof raw[key] === 'string' && raw[key].trim()) identity[key] = raw[key].trim();
  }
  // Effort provenance drives the selected/last-execution wording in the
  // runtime identity segment; preserve only the two protocol enums so an
  // unknown/forged value cannot alter card copy.
  if (raw.reasoningEffortSource === 'selected' || raw.reasoningEffortSource === 'last-execution') {
    identity.reasoningEffortSource = raw.reasoningEffortSource;
  }
  if (identity.model && raw.modelDisplayNameModel === identity.model
    && typeof raw.modelDisplayName === 'string' && raw.modelDisplayName.trim()
    && raw.modelDisplayName.length <= 128 && !MODEL_DISPLAY_UNSAFE_CONTROL.test(raw.modelDisplayName)) {
    identity.modelDisplayName = raw.modelDisplayName.trim();
    identity.modelDisplayNameModel = identity.model;
  }
  const extensionSegments = normalizeExtensionSegments(raw.extensionSegments);
  const credits = nonNegativeFinite(raw.credits) && raw.credits > 0 ? raw.credits : undefined;
  const replyCost = normalizeReplyCostSnapshot(raw.replyCost);
  const cost = normalizeCardCost(raw.cost);
  return {
    context,
    tokens,
    ...(quota ? { quota } : {}),
    ...(credits !== undefined ? { credits } : {}),
    ...(cost ? { cost } : {}),
    ...(replyCost ? { replyCost } : {}),
    ...(extensionSegments ? { extensionSegments } : {}),
    ...identity,
  };
}
