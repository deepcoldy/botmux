import type { UsageSession, UsageTotals } from '../usage-types.js';
import type { DashboardLocale } from './i18n.js';

export type SessionCacheHealth = 'healthy' | 'moderate' | 'low' | 'unknown';

export type SessionAnomalyCode =
  | 'low-cache-high-input'
  | 'heavy-cache-write'
  | 'high-window-share'
  | 'high-cost-burn'
  | 'heavy-output';

export type SessionQuickFilter = 'all' | 'anomalies' | 'low-cache' | 'high-cost';

export interface SessionInsightThresholds {
  lowCacheHitRate: number;
  healthyCacheHitRate: number;
  lowCacheMinPromptTokens: number;
  highUncachedInputPromptShare: number;
  heavyCacheWritePromptShare: number;
  highWindowShare: number;
  highCostCny: number;
  heavyOutputShare: number;
  heavyOutputMinTokens: number;
}

export const SESSION_INSIGHT_THRESHOLDS: Readonly<SessionInsightThresholds> = Object.freeze({
  lowCacheHitRate: 0.3,
  healthyCacheHitRate: 0.7,
  lowCacheMinPromptTokens: 1_000,
  highUncachedInputPromptShare: 0.4,
  heavyCacheWritePromptShare: 0.5,
  highWindowShare: 0.35,
  highCostCny: 10,
  heavyOutputShare: 0.4,
  heavyOutputMinTokens: 2_000,
});

export type SessionUsageLike = Partial<
  Pick<
    UsageSession,
    | 'inputTokens'
    | 'outputTokens'
    | 'cacheReadTokens'
    | 'cacheCreateTokens'
    | 'totalTokens'
    | 'records'
    | 'costCny'
    | 'pricedRecords'
  >
> & {
  /** Optional fallback alias when legacy or external fixtures supply cacheWriteTokens. */
  cacheWriteTokens?: number | null;
};

export interface SessionInsightContext {
  totalWindowTokens?: number | null;
  totalWindowCostCny?: number | null;
  sessionCount?: number | null;
}

export interface SessionBurnProfile {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  promptTokens: number;
  bucketTotal: number;
  totalTokens: number;
  records: number;
  costCny: number | null;
  hasBucketBreakdown: boolean;
  /** Uncached input share of 4-bucket tokens (null when 4-bucket sum is 0). */
  inputShare: number | null;
  /** Output share of 4-bucket tokens (null when 4-bucket sum is 0). */
  outputShare: number | null;
  /** Cache read share of 4-bucket tokens for composition bar (null when 4-bucket sum is 0). */
  cacheReadTotalShare: number | null;
  /** Cache create/write share of 4-bucket tokens (null when 4-bucket sum is 0). */
  cacheCreateShare: number | null;
  /** Cache hit rate: cacheRead / (input + cacheRead + cacheCreate), null when promptTokens is 0. */
  cacheHitRate: number | null;
  cacheHealth: SessionCacheHealth;
  windowTokenShare: number | null;
  windowCostShare: number | null;
  tokensPerRecord: number | null;
  anomalies: SessionAnomalyCode[];
}

export interface SessionInsightCopy {
  filterGroupLabel: string;
  filters: Record<SessionQuickFilter, string>;
  columns: {
    composition: string;
    uncachedInput: string;
    output: string;
    cacheHitRate: string;
    cost: string;
  };
  buckets: {
    inputShort: string;
    cacheReadShort: string;
    cacheCreateShort: string;
    outputShort: string;
    inputFull: string;
    cacheReadFull: string;
    cacheCreateFull: string;
    outputFull: string;
  };
  cacheHealth: Record<SessionCacheHealth, string>;
  anomalies: Record<SessionAnomalyCode, { label: string; hint: string }>;
  emptyFiltered: string;
  resetFilter: string;
  noBreakdown: string;
  windowShareLabel: (shareText: string) => string;
  filteredSummary: (matched: number, shown: number, total: number) => string;
}

function safeNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function safeCost(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function safeDivide(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  const ratio = numerator / denominator;
  return Number.isFinite(ratio) ? ratio : null;
}

function resolveThresholds(overrides?: Partial<SessionInsightThresholds>): SessionInsightThresholds {
  if (!overrides) return SESSION_INSIGHT_THRESHOLDS;
  return { ...SESSION_INSIGHT_THRESHOLDS, ...overrides };
}

/** Compute cache hit rate = cacheRead / (input + cacheRead + cacheCreate); returns null when denominator is 0. */
export function computeSessionCacheHitRate(session: SessionUsageLike): number | null {
  const inputTokens = safeNonNegative(session.inputTokens);
  const cacheReadTokens = safeNonNegative(session.cacheReadTokens);
  const cacheCreateTokens = safeNonNegative(session.cacheCreateTokens ?? session.cacheWriteTokens);
  return safeDivide(cacheReadTokens, inputTokens + cacheReadTokens + cacheCreateTokens);
}

/** Build window-level denominator context for concentration / anomaly diagnostics. */
export function buildSessionInsightContext(
  sessions: readonly SessionUsageLike[],
  summary?: Partial<Pick<UsageTotals, 'totalTokens' | 'costCny'>> | null,
  totalSessionCount?: number | null,
): SessionInsightContext {
  let sumTokens = 0;
  let sumCost = 0;
  let hasPricedSession = false;
  for (const session of sessions) {
    const bucketSum = safeNonNegative(session.inputTokens)
      + safeNonNegative(session.outputTokens)
      + safeNonNegative(session.cacheReadTokens)
      + safeNonNegative(session.cacheCreateTokens ?? session.cacheWriteTokens);
    sumTokens += safeNonNegative(session.totalTokens) || bucketSum;
    const cost = safeCost(session.costCny);
    if (cost !== null) {
      sumCost += cost;
      hasPricedSession = true;
    }
  }
  const summaryTokens = safeNonNegative(summary?.totalTokens);
  const summaryCost = safeCost(summary?.costCny);
  const totalWindowTokens = Math.max(summaryTokens, sumTokens);
  const totalWindowCostCny = summaryCost !== null
    ? Math.max(summaryCost, hasPricedSession ? sumCost : 0)
    : (hasPricedSession ? sumCost : null);
  const sessionCount = Math.max(safeNonNegative(totalSessionCount), sessions.length);
  return { totalWindowTokens, totalWindowCostCny, sessionCount };
}

/** Compute 4-bucket composition, cache hit rate, health level, and anomaly tags for a single session. */
export function computeSessionBurnProfile(
  session: SessionUsageLike,
  context?: SessionInsightContext,
  thresholds?: Partial<SessionInsightThresholds>,
): SessionBurnProfile {
  const cfg = resolveThresholds(thresholds);
  const inputTokens = safeNonNegative(session.inputTokens);
  const outputTokens = safeNonNegative(session.outputTokens);
  const cacheReadTokens = safeNonNegative(session.cacheReadTokens);
  const cacheCreateTokens = safeNonNegative(session.cacheCreateTokens ?? session.cacheWriteTokens);
  const promptTokens = inputTokens + cacheReadTokens + cacheCreateTokens;
  const bucketTotal = promptTokens + outputTokens;
  const rawTotal = safeNonNegative(session.totalTokens);
  const totalTokens = rawTotal > 0 ? rawTotal : bucketTotal;
  const records = safeNonNegative(session.records);
  const costCny = safeCost(session.costCny);
  const hasBucketBreakdown = bucketTotal > 0;

  const inputShare = safeDivide(inputTokens, bucketTotal);
  const outputShare = safeDivide(outputTokens, bucketTotal);
  const cacheReadTotalShare = safeDivide(cacheReadTokens, bucketTotal);
  const cacheCreateShare = safeDivide(cacheCreateTokens, bucketTotal);
  const cacheHitRate = safeDivide(cacheReadTokens, promptTokens);

  let cacheHealth: SessionCacheHealth = 'unknown';
  if (cacheHitRate !== null) {
    if (cacheHitRate >= cfg.healthyCacheHitRate) cacheHealth = 'healthy';
    else if (cacheHitRate >= cfg.lowCacheHitRate) cacheHealth = 'moderate';
    else cacheHealth = 'low';
  }

  const windowTokenShare = safeDivide(totalTokens, safeNonNegative(context?.totalWindowTokens));
  const windowCostShare = costCny !== null
    ? safeDivide(costCny, safeNonNegative(context?.totalWindowCostCny))
    : null;
  const tokensPerRecord = safeDivide(totalTokens, records);

  const anomalies: SessionAnomalyCode[] = [];
  const uncachedPromptShare = safeDivide(inputTokens, promptTokens);
  const cacheCreatePromptShare = safeDivide(cacheCreateTokens, promptTokens);

  if (
    cacheHitRate !== null
    && cacheHitRate < cfg.lowCacheHitRate
    && promptTokens >= cfg.lowCacheMinPromptTokens
    && uncachedPromptShare !== null
    && uncachedPromptShare >= cfg.highUncachedInputPromptShare
  ) {
    anomalies.push('low-cache-high-input');
  }

  if (
    promptTokens >= cfg.lowCacheMinPromptTokens
    && cacheCreatePromptShare !== null
    && cacheCreatePromptShare >= cfg.heavyCacheWritePromptShare
    && (cacheHitRate ?? 0) < cfg.lowCacheHitRate
  ) {
    anomalies.push('heavy-cache-write');
  }

  const multiSession = context?.sessionCount === undefined || context?.sessionCount === null
    ? true
    : context.sessionCount >= 2;

  if (multiSession && windowTokenShare !== null && windowTokenShare >= cfg.highWindowShare) {
    anomalies.push('high-window-share');
  }

  if (
    costCny !== null
    && (
      costCny >= cfg.highCostCny
      || (multiSession && windowCostShare !== null && windowCostShare >= cfg.highWindowShare)
    )
  ) {
    anomalies.push('high-cost-burn');
  }

  if (
    outputShare !== null
    && outputShare >= cfg.heavyOutputShare
    && outputTokens >= cfg.heavyOutputMinTokens
  ) {
    anomalies.push('heavy-output');
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    promptTokens,
    bucketTotal,
    totalTokens,
    records,
    costCny,
    hasBucketBreakdown,
    inputShare,
    outputShare,
    cacheReadTotalShare,
    cacheCreateShare,
    cacheHitRate,
    cacheHealth,
    windowTokenShare,
    windowCostShare,
    tokensPerRecord,
    anomalies,
  };
}

export function matchesSessionQuickFilter(
  profile: SessionBurnProfile,
  filter: SessionQuickFilter,
  thresholds?: Partial<SessionInsightThresholds>,
): boolean {
  const cfg = resolveThresholds(thresholds);
  switch (filter) {
    case 'all':
      return true;
    case 'anomalies':
      return profile.anomalies.length > 0;
    case 'low-cache':
      return profile.cacheHitRate !== null && profile.cacheHitRate < cfg.lowCacheHitRate;
    case 'high-cost':
      return profile.anomalies.includes('high-cost-burn') || profile.anomalies.includes('high-window-share');
  }
}

export function filterUsageSessions<T extends SessionUsageLike>(
  sessions: readonly T[],
  filter: SessionQuickFilter,
  context?: SessionInsightContext,
  thresholds?: Partial<SessionInsightThresholds>,
): T[] {
  if (filter === 'all') return [...sessions];
  return sessions.filter(session => {
    const profile = computeSessionBurnProfile(session, context, thresholds);
    return matchesSessionQuickFilter(profile, filter, thresholds);
  });
}

export function countSessionsByQuickFilter(
  sessions: readonly SessionUsageLike[],
  context?: SessionInsightContext,
  thresholds?: Partial<SessionInsightThresholds>,
): Record<SessionQuickFilter, number> {
  const counts: Record<SessionQuickFilter, number> = {
    all: sessions.length,
    anomalies: 0,
    'low-cache': 0,
    'high-cost': 0,
  };
  for (const session of sessions) {
    const profile = computeSessionBurnProfile(session, context, thresholds);
    if (matchesSessionQuickFilter(profile, 'anomalies', thresholds)) counts.anomalies += 1;
    if (matchesSessionQuickFilter(profile, 'low-cache', thresholds)) counts['low-cache'] += 1;
    if (matchesSessionQuickFilter(profile, 'high-cost', thresholds)) counts['high-cost'] += 1;
  }
  return counts;
}

const ZH_COPY: SessionInsightCopy = {
  filterGroupLabel: '单会话异常排查快筛',
  filters: {
    all: '全部',
    anomalies: '仅看异常',
    'low-cache': '低缓存命中',
    'high-cost': '高费用/高占比',
  },
  columns: {
    composition: '燃烧构成与诊断',
    uncachedInput: '净输入',
    output: '输出',
    cacheHitRate: '缓存命中率',
    cost: '估算费用',
  },
  buckets: {
    inputShort: '入',
    cacheReadShort: '缓读',
    cacheCreateShort: '缓写',
    outputShort: '出',
    inputFull: '未缓存输入',
    cacheReadFull: '缓存读取',
    cacheCreateFull: '缓存写入',
    outputFull: '输出',
  },
  cacheHealth: {
    healthy: '高命中',
    moderate: '一般',
    low: '低命中',
    unknown: '无缓存数据',
  },
  anomalies: {
    'low-cache-high-input': {
      label: '低缓存高输入',
      hint: '缓存命中率偏低且未缓存输入占比较高，可能存在上下文频繁失效或未复用前缀',
    },
    'heavy-cache-write': {
      label: '缓存写入偏高',
      hint: '缓存写入占比过高而读取命中偏低，可能频繁冷启重建缓存',
    },
    'high-window-share': {
      label: '单会话占比高',
      hint: '该会话消耗占当前统计窗口总 Token 的 35% 及以上',
    },
    'high-cost-burn': {
      label: '高费用集中',
      hint: '该会话估算费用较高或占窗口总费用 35% 及以上',
    },
    'heavy-output': {
      label: '高输出占比',
      hint: '该会话输出 Token 占比较高（≥40%），长文本/代码生成成本显著',
    },
  },
  emptyFiltered: '当前快筛条件下暂无匹配会话，可切回「全部」查看。',
  resetFilter: '查看全部',
  noBreakdown: '旧数据无分桶明细',
  windowShareLabel: shareText => `占窗口 ${shareText}`,
  filteredSummary: (matched, shown, total) => `已筛选 ${matched} / ${shown} 个会话（窗口共 ${total} 个）`,
};

const EN_COPY: SessionInsightCopy = {
  filterGroupLabel: 'Quick filters for session anomaly triage',
  filters: {
    all: 'All',
    anomalies: 'Anomalies',
    'low-cache': 'Low cache hit',
    'high-cost': 'High cost / share',
  },
  columns: {
    composition: 'Burn mix & diagnostics',
    uncachedInput: 'Net input',
    output: 'Output',
    cacheHitRate: 'Cache hit',
    cost: 'Est. cost',
  },
  buckets: {
    inputShort: 'In',
    cacheReadShort: 'Hit',
    cacheCreateShort: 'Wr',
    outputShort: 'Out',
    inputFull: 'Uncached input',
    cacheReadFull: 'Cache read',
    cacheCreateFull: 'Cache write',
    outputFull: 'Output',
  },
  cacheHealth: {
    healthy: 'High hit',
    moderate: 'Moderate',
    low: 'Low hit',
    unknown: 'No cache data',
  },
  anomalies: {
    'low-cache-high-input': {
      label: 'Low cache · high input',
      hint: 'Low cache hit rate paired with heavy uncached input; prompt cache may be invalidating frequently',
    },
    'heavy-cache-write': {
      label: 'Heavy cache write',
      hint: 'High cache creation share with low cache reads; repeated cold cache rebuilds',
    },
    'high-window-share': {
      label: 'High burn share',
      hint: 'This session accounts for at least 35% of total window tokens',
    },
    'high-cost-burn': {
      label: 'High cost burn',
      hint: 'High session cost or at least 35% of total window cost',
    },
    'heavy-output': {
      label: 'Heavy output',
      hint: 'Output tokens make up at least 40% of this session',
    },
  },
  emptyFiltered: 'No sessions match this filter. Switch back to "All" to view all ranked sessions.',
  resetFilter: 'Show all',
  noBreakdown: 'No bucket breakdown',
  windowShareLabel: shareText => `${shareText} of window`,
  filteredSummary: (matched, shown, total) => `Showing ${matched} of ${shown} ranked sessions (${total} total)`,
};

/** Return localized copy for session burn insights without modifying global i18n dictionaries. */
export function getSessionInsightCopy(locale?: DashboardLocale | string | null): SessionInsightCopy {
  const normalized = typeof locale === 'string' ? locale.trim().toLowerCase() : '';
  return normalized === 'en' || normalized.startsWith('en-') ? EN_COPY : ZH_COPY;
}
