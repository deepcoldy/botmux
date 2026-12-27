import { describe, expect, it } from 'vitest';
import type { UsageSession } from '../src/dashboard/usage-types.js';
import {
  buildSessionInsightContext,
  computeSessionBurnProfile,
  computeSessionCacheHitRate,
  countSessionsByQuickFilter,
  filterUsageSessions,
  getSessionInsightCopy,
  SESSION_INSIGHT_THRESHOLDS,
} from '../src/dashboard/web/usage-session-insights.js';
import {
  clusterSessionsByCaller,
  sortUsageSessions,
} from '../src/dashboard/web/usage-sort.js';

function makeSession(overrides: Partial<UsageSession> = {}): UsageSession {
  const inputTokens = overrides.inputTokens ?? 0;
  const outputTokens = overrides.outputTokens ?? 0;
  const cacheReadTokens = overrides.cacheReadTokens ?? 0;
  const cacheCreateTokens = overrides.cacheCreateTokens ?? 0;
  const totalTokens = overrides.totalTokens ?? (inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens);
  return {
    id: 'sess-default',
    bot: 'bot-a',
    title: 'Default Session',
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    totalTokens,
    records: 1,
    costCny: null,
    pricedRecords: 0,
    ...overrides,
  };
}

describe('usage session burn profile & cache hit rate', () => {
  it('computes 4-bucket shares and healthy cache hit rate accurately', () => {
    const session = makeSession({
      id: 'healthy-long',
      inputTokens: 1_000,
      cacheReadTokens: 8_000,
      cacheCreateTokens: 1_000,
      outputTokens: 2_000,
      totalTokens: 12_000,
      records: 6,
      costCny: 0.45,
      pricedRecords: 6,
    });

    const profile = computeSessionBurnProfile(session, {
      totalWindowTokens: 100_000,
      totalWindowCostCny: 20,
      sessionCount: 10,
    });

    expect(profile.hasBucketBreakdown).toBe(true);
    expect(profile.promptTokens).toBe(10_000);
    expect(profile.inputShare).toBeCloseTo(1_000 / 12_000, 6);
    expect(profile.cacheReadTotalShare).toBeCloseTo(8_000 / 12_000, 6);
    expect(profile.cacheCreateShare).toBeCloseTo(1_000 / 12_000, 6);
    expect(profile.outputShare).toBeCloseTo(2_000 / 12_000, 6);
    expect(
      (profile.inputShare ?? 0)
      + (profile.cacheReadTotalShare ?? 0)
      + (profile.cacheCreateShare ?? 0)
      + (profile.outputShare ?? 0),
    ).toBeCloseTo(1, 6);
    // cacheHitRate = 8_000 / (1_000 + 8_000 + 1_000) = 0.8
    expect(profile.cacheHitRate).toBeCloseTo(0.8, 6);
    expect(computeSessionCacheHitRate(session)).toBeCloseTo(0.8, 6);
    expect(profile.cacheHealth).toBe('healthy');
    expect(profile.tokensPerRecord).toBe(2_000);
    expect(profile.windowTokenShare).toBeCloseTo(0.12, 6);
    expect(profile.windowCostShare).toBeCloseTo(0.0225, 6);
    expect(profile.anomalies).toEqual([]);
  });

  it('handles zero-denominator and legacy missing-field sessions without NaN', () => {
    const empty = makeSession({
      id: 'empty',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      totalTokens: 0,
      records: 0,
    });
    const emptyProfile = computeSessionBurnProfile(empty);
    expect(emptyProfile.hasBucketBreakdown).toBe(false);
    expect(emptyProfile.inputShare).toBeNull();
    expect(emptyProfile.outputShare).toBeNull();
    expect(emptyProfile.cacheReadTotalShare).toBeNull();
    expect(emptyProfile.cacheCreateShare).toBeNull();
    expect(emptyProfile.cacheHitRate).toBeNull();
    expect(emptyProfile.cacheHealth).toBe('unknown');
    expect(emptyProfile.tokensPerRecord).toBeNull();
    expect(emptyProfile.anomalies).toEqual([]);

    // Output-only session: bucketTotal > 0 but promptTokens = 0 -> cacheHitRate must be null, never NaN/Infinity.
    const outputOnly = makeSession({
      id: 'output-only',
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      outputTokens: 500,
      totalTokens: 500,
    });
    const outputProfile = computeSessionBurnProfile(outputOnly);
    expect(outputProfile.hasBucketBreakdown).toBe(true);
    expect(outputProfile.outputShare).toBe(1);
    expect(outputProfile.cacheHitRate).toBeNull();
    expect(outputProfile.cacheHealth).toBe('unknown');

    // Legacy payload missing all 4 buckets and costCny (plus negative/NaN corrupt fields).
    const legacy = {
      id: 'legacy-session',
      bot: 'bot-a',
      title: 'Legacy',
      totalTokens: 4_000,
      records: 2,
      inputTokens: undefined,
      outputTokens: Number.NaN,
      cacheReadTokens: -50,
      cacheCreateTokens: undefined,
      costCny: Number.NaN,
    } as unknown as UsageSession;
    const legacyProfile = computeSessionBurnProfile(legacy);
    expect(legacyProfile.hasBucketBreakdown).toBe(false);
    expect(legacyProfile.totalTokens).toBe(4_000);
    expect(legacyProfile.costCny).toBeNull();
    expect(legacyProfile.cacheHitRate).toBeNull();
    expect(legacyProfile.inputShare).toBeNull();
    expect(legacyProfile.tokensPerRecord).toBe(2_000);

    // Supports cacheWriteTokens legacy alias when cacheCreateTokens is omitted.
    const aliasProfile = computeSessionBurnProfile({
      inputTokens: 200,
      cacheReadTokens: 300,
      cacheWriteTokens: 500,
      outputTokens: 0,
    });
    expect(aliasProfile.cacheCreateTokens).toBe(500);
    expect(aliasProfile.cacheHitRate).toBeCloseTo(0.3, 6);
    expect(aliasProfile.cacheHealth).toBe('moderate');
  });

  it('classifies cache health boundaries and diagnostic anomaly tags accurately', () => {
    const context = { totalWindowTokens: 100_000, totalWindowCostCny: 20, sessionCount: 4 };

    // Low cache + high uncached input + high window share + high cost burn.
    const runaway = makeSession({
      id: 'runaway',
      inputTokens: 35_000,
      cacheReadTokens: 3_000,
      cacheCreateTokens: 2_000,
      outputTokens: 5_000,
      totalTokens: 45_000,
      costCny: 12.5,
      pricedRecords: 3,
      records: 3,
    });
    const runawayProfile = computeSessionBurnProfile(runaway, context);
    expect(runawayProfile.cacheHitRate).toBeCloseTo(3_000 / 40_000, 6);
    expect(runawayProfile.cacheHealth).toBe('low');
    expect(runawayProfile.anomalies).toContain('low-cache-high-input');
    expect(runawayProfile.anomalies).toContain('high-window-share');
    expect(runawayProfile.anomalies).toContain('high-cost-burn');

    // Heavy cache write thrashing without cache reads.
    const thrash = makeSession({
      id: 'thrash',
      inputTokens: 500,
      cacheReadTokens: 500,
      cacheCreateTokens: 4_000,
      outputTokens: 500,
      totalTokens: 5_500,
      costCny: 1.2,
    });
    const thrashProfile = computeSessionBurnProfile(thrash, context);
    expect(thrashProfile.anomalies).toContain('heavy-cache-write');
    expect(thrashProfile.anomalies).not.toContain('low-cache-high-input');

    // Heavy output burn.
    const heavyOut = makeSession({
      id: 'heavy-out',
      inputTokens: 500,
      cacheReadTokens: 2_000,
      cacheCreateTokens: 500,
      outputTokens: 3_000,
      totalTokens: 6_000,
      costCny: 1.0,
    });
    const heavyOutProfile = computeSessionBurnProfile(heavyOut, context);
    expect(heavyOutProfile.outputShare).toBeCloseTo(0.5, 6);
    expect(heavyOutProfile.anomalies).toContain('heavy-output');

    // Tiny greeting (< minPromptTokens) should NOT trigger low-cache-high-input noise.
    const tiny = makeSession({
      id: 'tiny',
      inputTokens: 120,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      outputTokens: 30,
      totalTokens: 150,
      costCny: 0.01,
    });
    const tinyProfile = computeSessionBurnProfile(tiny, context);
    expect(tinyProfile.cacheHitRate).toBe(0);
    expect(tinyProfile.cacheHealth).toBe('low');
    expect(tinyProfile.anomalies).toEqual([]);

    // Single-session window must NOT falsely flag high-window-share for 100% concentration.
    const solo = makeSession({
      id: 'solo',
      inputTokens: 1_000,
      cacheReadTokens: 8_000,
      cacheCreateTokens: 1_000,
      outputTokens: 1_000,
      totalTokens: 11_000,
      costCny: 2,
    });
    const soloProfile = computeSessionBurnProfile(solo, {
      totalWindowTokens: 11_000,
      totalWindowCostCny: 2,
      sessionCount: 1,
    });
    expect(soloProfile.anomalies).not.toContain('high-window-share');
    expect(soloProfile.anomalies).not.toContain('high-cost-burn');

    // Exact boundary: cacheHitRate === healthyCacheHitRate -> healthy, === lowCacheHitRate -> moderate.
    const boundaryHealthy = computeSessionBurnProfile(makeSession({
      inputTokens: 300,
      cacheReadTokens: 700,
      cacheCreateTokens: 0,
      outputTokens: 0,
    }));
    expect(boundaryHealthy.cacheHitRate).toBeCloseTo(SESSION_INSIGHT_THRESHOLDS.healthyCacheHitRate, 6);
    expect(boundaryHealthy.cacheHealth).toBe('healthy');
  });
});

describe('session quick filters & bilingual copy helper', () => {
  const sessions: UsageSession[] = [
    makeSession({
      id: 'healthy',
      title: 'Healthy Cache Session',
      inputTokens: 2_000,
      cacheReadTokens: 18_000,
      cacheCreateTokens: 0,
      outputTokens: 1_000,
      totalTokens: 21_000,
      costCny: 0.8,
      records: 10,
    }),
    makeSession({
      id: 'low-cache',
      title: 'Cache Miss Session',
      inputTokens: 8_000,
      cacheReadTokens: 1_000,
      cacheCreateTokens: 1_000,
      outputTokens: 1_000,
      totalTokens: 11_000,
      costCny: 1.5,
      records: 4,
    }),
    makeSession({
      id: 'cost-whale',
      title: 'Expensive Session',
      inputTokens: 5_000,
      cacheReadTokens: 40_000,
      cacheCreateTokens: 5_000,
      outputTokens: 8_000,
      totalTokens: 58_000,
      costCny: 15.0,
      records: 12,
    }),
  ];
  const ctx = buildSessionInsightContext(sessions);

  it('filters sessions by all, anomalies, low-cache, and high-cost with matching counts', () => {
    expect(ctx.totalWindowTokens).toBe(90_000);
    expect(ctx.totalWindowCostCny).toBeCloseTo(17.3, 6);
    expect(ctx.sessionCount).toBe(3);

    expect(filterUsageSessions(sessions, 'all', ctx).map(s => s.id)).toEqual(['healthy', 'low-cache', 'cost-whale']);
    expect(filterUsageSessions(sessions, 'low-cache', ctx).map(s => s.id)).toEqual(['low-cache']);
    expect(filterUsageSessions(sessions, 'high-cost', ctx).map(s => s.id)).toEqual(['cost-whale']);
    expect(filterUsageSessions(sessions, 'anomalies', ctx).map(s => s.id)).toEqual(['low-cache', 'cost-whale']);

    expect(countSessionsByQuickFilter(sessions, ctx)).toEqual({
      all: 3,
      anomalies: 2,
      'low-cache': 1,
      'high-cost': 1,
    });
  });

  it('switches copy between zh and en locales without mutating global dictionaries', () => {
    const zh = getSessionInsightCopy('zh');
    const en = getSessionInsightCopy('en');
    const enRegion = getSessionInsightCopy('en-US');
    const fallback = getSessionInsightCopy(undefined);

    expect(zh.filters['low-cache']).toBe('低缓存命中');
    expect(en.filters['low-cache']).toBe('Low cache hit');
    expect(enRegion.columns.cacheHitRate).toBe(en.columns.cacheHitRate);
    expect(fallback.columns.cacheHitRate).toBe(zh.columns.cacheHitRate);
    expect(zh.filteredSummary(2, 10, 25)).toContain('2 / 10');
    expect(en.filteredSummary(2, 10, 25)).toContain('2 of 10');
  });
});

describe('session sorting & caller clustering with cost, cache hit rate, input and output', () => {
  const botName = (id: string) => id;
  const rows: UsageSession[] = [
    makeSession({
      id: 's-high-cache',
      bot: 'bot-a',
      title: 'High Cache',
      primaryCallerId: 'on_alice',
      primaryCallerName: 'Alice',
      inputTokens: 1_000,
      cacheReadTokens: 9_000,
      cacheCreateTokens: 0,
      outputTokens: 500,
      totalTokens: 10_500,
      costCny: 0.9,
      records: 5,
    }),
    makeSession({
      id: 's-low-cache',
      bot: 'bot-a',
      title: 'Low Cache',
      primaryCallerId: 'ou_bob',
      primaryCallerName: 'Bob',
      inputTokens: 6_000,
      cacheReadTokens: 1_000,
      cacheCreateTokens: 3_000,
      outputTokens: 2_500,
      totalTokens: 12_500,
      costCny: 4.2,
      records: 3,
    }),
    makeSession({
      id: 's-unpriced-zero-prompt',
      bot: 'bot-b',
      title: 'Unpriced Legacy',
      primaryCallerId: 'ou_carol',
      primaryCallerName: 'Carol',
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      outputTokens: 300,
      totalTokens: 300,
      costCny: null,
      records: 1,
    }),
    makeSession({
      id: 's-mid-cache',
      bot: 'bot-a',
      title: 'Mid Cache',
      primaryCallerId: 'on_alice',
      primaryCallerName: 'Alice',
      inputTokens: 4_000,
      cacheReadTokens: 4_000,
      cacheCreateTokens: 0,
      outputTokens: 4_000,
      totalTokens: 12_000,
      costCny: 2.1,
      records: 4,
    }),
  ];

  it('sorts sessions by costCny, cacheHitRate, inputTokens, and outputTokens with nulls last', () => {
    expect(sortUsageSessions(rows, { key: 'costCny', dir: 'desc' }, botName).map(r => r.id)).toEqual([
      's-low-cache',
      's-mid-cache',
      's-high-cache',
      's-unpriced-zero-prompt',
    ]);
    // Null cost stays last in ascending order too.
    expect(sortUsageSessions(rows, { key: 'costCny', dir: 'asc' }, botName).map(r => r.id)).toEqual([
      's-high-cache',
      's-mid-cache',
      's-low-cache',
      's-unpriced-zero-prompt',
    ]);

    // Cache hit rate asc surfaces worst-hit sessions first while keeping zero-prompt null last.
    expect(sortUsageSessions(rows, { key: 'cacheHitRate', dir: 'asc' }, botName).map(r => r.id)).toEqual([
      's-low-cache', // 10%
      's-mid-cache', // 50%
      's-high-cache', // 90%
      's-unpriced-zero-prompt', // null
    ]);
    expect(sortUsageSessions(rows, { key: 'cacheHitRate', dir: 'desc' }, botName).map(r => r.id)).toEqual([
      's-high-cache',
      's-mid-cache',
      's-low-cache',
      's-unpriced-zero-prompt',
    ]);

    expect(sortUsageSessions(rows, { key: 'inputTokens', dir: 'desc' }, botName).map(r => r.id)).toEqual([
      's-low-cache',
      's-mid-cache',
      's-high-cache',
      's-unpriced-zero-prompt',
    ]);
    expect(sortUsageSessions(rows, { key: 'outputTokens', dir: 'desc' }, botName).map(r => r.id)).toEqual([
      's-mid-cache',
      's-low-cache',
      's-high-cache',
      's-unpriced-zero-prompt',
    ]);
  });

  it('keeps tie-breaker ordering deterministic across equal primary sort values', () => {
    const tied = [
      makeSession({ id: 'sess-b', bot: 'bot-a', costCny: 2.0, totalTokens: 500 }),
      makeSession({ id: 'sess-a', bot: 'bot-b', costCny: 2.0, totalTokens: 500 }),
      makeSession({ id: 'sess-a', bot: 'bot-a', costCny: 2.0, totalTokens: 500 }),
      makeSession({ id: 'sess-big', bot: 'bot-a', costCny: 2.0, totalTokens: 1_000 }),
    ];
    expect(sortUsageSessions(tied, { key: 'costCny', dir: 'desc' }, botName).map(r => `${r.bot}:${r.id}`)).toEqual([
      'bot-a:sess-big',
      'bot-a:sess-a',
      'bot-b:sess-a',
      'bot-a:sess-b',
    ]);
  });

  it('aggregates cluster cost and cache hit rate and sorts clusters by costCny and cacheHitRate', () => {
    const byCost = clusterSessionsByCaller(rows, { key: 'costCny', dir: 'desc' }, botName);
    expect(byCost.map(c => c.callerId)).toEqual(['ou_bob', 'on_alice', 'ou_carol']);
    expect(byCost[0]!.costCny).toBeCloseTo(4.2, 6);
    expect(byCost[1]!.costCny).toBeCloseTo(3.0, 6);
    // Unpriced cluster preserves null cost rather than fabricating 0.
    expect(byCost[2]!.costCny).toBeNull();
    // Alice aggregated cacheHitRate = (9000 + 4000) / (1000 + 9000 + 4000 + 4000) = 13000 / 18000
    expect(byCost[1]!.cacheHitRate).toBeCloseTo(13_000 / 18_000, 6);

    const byCacheAsc = clusterSessionsByCaller(rows, { key: 'cacheHitRate', dir: 'asc' }, botName);
    expect(byCacheAsc.map(c => c.callerId)).toEqual(['ou_bob', 'on_alice', 'ou_carol']);
  });
});
