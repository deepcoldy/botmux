import { estimateCostUsd, isCardCostCurrency, type CardCostCurrency, type ResolvedModelPricing, type TokenUsagePricingInput } from './model-pricing.js';
import { MODEL_TOKEN_BUCKETS, type ModelTokenUsage } from './model-token-usage.js';

export interface ReplyFooterCost {
  enabled: boolean;
  mode: 'compact' | 'detailed';
  currency: CardCostCurrency;
  showSessionTotal: boolean;
}

export function normalizeReplyFooterCost(raw: unknown): ReplyFooterCost | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { enabled, mode = 'compact', currency = 'usd', showSessionTotal = false } = raw as Partial<ReplyFooterCost>;
  if (typeof enabled !== 'boolean' || (mode !== 'compact' && mode !== 'detailed')
    || !isCardCostCurrency(currency) || typeof showSessionTotal !== 'boolean') return;
  return { enabled, mode, currency, showSessionTotal };
}

/** Only the resolved, displayable numbers cross the card boundary. */
export interface ReplyCostSnapshot extends Pick<ReplyFooterCost, 'currency' | 'mode'> {
  input: number;
  output: number;
  cacheRead: number;
  amount?: number;
  sessionAmount?: number;
}

export function normalizeReplyCostSnapshot(raw: unknown): ReplyCostSnapshot | undefined {
  if (!raw || typeof raw !== 'object') return;
  const { input, output, cacheRead, currency, mode, amount, sessionAmount } = raw as ReplyCostSnapshot;
  if (![input, output, cacheRead].every(n => Number.isSafeInteger(n) && n >= 0)
    || cacheRead > input || !Number.isSafeInteger(input + output) || input + output === 0
    || !isCardCostCurrency(currency) || (mode !== 'compact' && mode !== 'detailed')) return;
  const valid = (n?: number): n is number => n !== undefined && Number.isFinite(n) && n >= 0;
  return {
    input, output, cacheRead, currency, mode,
    ...(valid(amount) ? { amount, ...(valid(sessionAmount) && sessionAmount >= amount ? { sessionAmount } : {}) } : {}),
  };
}

/** Immutable so a speculative unterminated JSONL row cannot mutate a cached prefix. */
export function updateReplyRows(rows: ModelTokenUsage[], delta: ModelTokenUsage, sign: 1 | -1 = 1): ModelTokenUsage[] {
  const next = rows.slice();
  const index = rows.findIndex(row => row.model === delta.model);
  const row = { model: delta.model } as ModelTokenUsage;
  for (const key of MODEL_TOKEN_BUCKETS) row[key] = (rows[index]?.[key] ?? 0) + sign * delta[key];
  if (index < 0) next.push(row);
  else if (MODEL_TOKEN_BUCKETS.every(key => row[key] === 0)) next.splice(index, 1);
  else next[index] = row;
  return next;
}

export function quoteReplyCost(
  settings: ReplyFooterCost, rows: ModelTokenUsage[], session: TokenUsagePricingInput | undefined, pricing: ResolvedModelPricing,
): ReplyCostSnapshot | undefined {
  if (!settings.enabled || !rows.length) return;
  const total = { model: '', models: rows, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
  for (const row of rows) {
    for (const key of MODEL_TOKEN_BUCKETS) {
      if (!Number.isSafeInteger(row[key]) || row[key] < 0) return;
      total[key] += row[key];
    }
  }
  const estimate = (usage: TokenUsagePricingInput) => {
    const usd = estimateCostUsd(usage, pricing);
    return usd === null ? undefined : usd * (settings.currency === 'usd' ? 1 : pricing.usdCny);
  };
  return normalizeReplyCostSnapshot({
    input: total.inputTokens + total.cacheCreateTokens + total.cacheReadTokens,
    output: total.outputTokens, cacheRead: total.cacheReadTokens,
    mode: settings.mode, currency: settings.currency, amount: estimate(total),
    sessionAmount: settings.showSessionTotal && session ? estimate(session) : undefined,
  });
}

export function compactTokenCount(value: number): string {
  const units = [
    { threshold: 1_000_000_000, suffix: 'B' },
    { threshold: 1_000_000, suffix: 'M' },
    { threshold: 1_000, suffix: 'K' },
  ] as const;
  let unitIndex = units.findIndex(candidate => value >= candidate.threshold);
  if (unitIndex < 0) return Math.round(value).toString();
  let unit = units[unitIndex];
  let scaled = value / unit.threshold;
  // Avoid boundary artifacts such as 1000K/1000M after one-decimal rounding.
  if (unitIndex > 0 && Number(scaled.toFixed(1)) >= 1_000) {
    unit = units[--unitIndex];
    scaled = value / unit.threshold;
  }
  return `${scaled.toFixed(1).replace(/\.0$/, '')}${unit.suffix}`;
}

export function formatReplyCost(
  snapshot: ReplyCostSnapshot, labels: { turn: string; total: string; cache: string },
): string {
  const { mode, currency, input, output, cacheRead, amount, sessionAmount } = snapshot;
  const money = (n: number) => {
    const unit = currency === 'usd' ? '$' : '¥';
    if (n > 0 && n < 0.0001) return '<' + unit + '0.0001';
    return '≈' + unit + n.toFixed(n < 0.01 && n > 0 ? 4 : 2);
  };
  const counts = mode === 'compact'
    ? compactTokenCount(input + output) + ' tokens'
    : '↑' + compactTokenCount(input) + ' ↓' + compactTokenCount(output);
  return [
    labels.turn + ' ' + counts,
    mode === 'detailed' && input > 0 ? labels.cache + ' ' + Math.floor(100 * cacheRead / input) + '%' : '',
    amount !== undefined ? money(amount) : '',
    sessionAmount !== undefined ? labels.total + ' ' + money(sessionAmount) : '',
  ].filter(Boolean).join(' · ');
}
