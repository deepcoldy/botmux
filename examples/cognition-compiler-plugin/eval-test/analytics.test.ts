import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../eval/index.js';

describe('team trace analytics', () => {
  it('returns zeroed metrics for empty traces and empty feedback', () => {
    const res = computeAnalytics([]);
    expect(res.totalTraces).toBe(0);
    expect(res.byMode).toEqual({ oncall: 0, general: 0 });
    expect(res.byStatus).toEqual({});
    expect(res.byContributor).toEqual([]);
    expect(res.byDay).toEqual([]);
    expect(res.avgTurns).toBe(0);
    expect(res.avgToolCalls).toBe(0);
    expect(res.errorRate).toBe(0);
    expect(res.topSkills).toEqual([]);
    expect(res.uncoveredTraces).toBe(0);
    expect(res.detourTraces).toEqual([]);
    expect(res.topKeywords).toEqual([]);
    expect(res.feedbackSummary).toEqual({
      accepted: 0,
      snoozed: 0,
      dismissed_noisy: 0,
      corrected: 0,
      noisyRate: 0,
    });
  });

  it('aggregates mode, status, contributor, day, skills, uncovered, keywords, and feedback accurately', () => {
    const fakeUserId = ['ou', '998877665544'].join('_');
    const traces = [
      {
        traceId: 't1',
        mode: 'oncall',
        status: 'closed',
        contributor: 'alice',
        createdAt: '2026-12-18T09:00:00Z',
        turnCount: 4,
        loadedSkills: ['triage', 'rollback', 'triage'], // duplicate skill should count once
        summary: { value: { signal: 'order-api HTTP 504 cfg-419 超时' } },
        metrics: { toolCallCount: 6, errorCount: 1 },
      },
      {
        traceId: 't2',
        mode: 'general',
        status: 'active',
        contributor: 'alice',
        createdAt: '2026-12-16T11:00:00Z',
        turnCount: 2,
        loadedSkills: ['triage'],
        summary: { value: { signal: 'order-api 文档整理与配置说明' } },
        metrics: { toolCallCount: 2, errorCount: 0 },
      },
      {
        traceId: 't3',
        mode: 'oncall',
        status: 'failed',
        contributor: fakeUserId,
        createdAt: '2026-12-18T14:00:00Z',
        turnCount: 6,
        loadedSkills: [],
        summary: { value: { signal: 'order-api 超时排查失败 cfg-419' } },
        metrics: { toolCallCount: 10, errorCount: 3 },
      },
      {
        traceId: 't4',
        mode: 'general',
        status: '__proto__', // must not pollute Object.prototype
        contributor: 'bob',
        createdAt: '2026-12-17T08:00:00Z',
        turnCount: 4,
        loadedSkills: [],
        summary: { value: { signal: 'redis 缓存命中率下降' } },
        metrics: { toolCallCount: 2, errorCount: 0 },
      },
    ];

    const feedback = [
      { verdict: 'accepted' },
      { verdict: 'accepted' },
      { verdict: 'corrected' },
      { verdict: 'snoozed' },
      { verdict: 'dismissed_noisy' },
      { verdict: 'unknown_ignored' },
    ];

    const res = computeAnalytics(traces, feedback);

    expect(res.totalTraces).toBe(4);
    expect(res.byMode).toEqual({ oncall: 2, general: 2 });
    expect(res.byStatus).toEqual({ active: 1, closed: 1, failed: 1, unknown: 1 });
    expect(Object.prototype.hasOwnProperty.call(res.byStatus, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    expect(res.byContributor[0]).toEqual({
      contributor: 'alice',
      count: 2,
      avgTurns: 3,
      avgTools: 4,
      errorCount: 1,
    });
    expect(res.byContributor.some((c) => c.contributor.includes(fakeUserId))).toBe(false);

    // Ascending by date.
    expect(res.byDay).toEqual([
      { date: '2026-12-16', oncall: 0, general: 1 },
      { date: '2026-12-17', oncall: 0, general: 1 },
      { date: '2026-12-18', oncall: 2, general: 0 },
    ]);

    expect(res.avgTurns).toBe(4);
    expect(res.avgToolCalls).toBe(5);
    expect(res.errorRate).toBe(0.5); // 2 of 4 traces have errorCount > 0
    expect(res.uncoveredTraces).toBe(2);

    expect(res.topSkills).toEqual([
      { skill: 'triage', hits: 2, avgTurns: 3 },
      { skill: 'rollback', hits: 1, avgTurns: 4 },
    ]);

    const orderApiKw = res.topKeywords.find((k) => k.term === 'order-api');
    expect(orderApiKw?.count).toBe(3);

    expect(res.feedbackSummary).toEqual({
      accepted: 2,
      snoozed: 1,
      dismissed_noisy: 1,
      corrected: 1,
      noisyRate: 0.2,
    });
  });

  it('sorts detourTraces by turnCount*2 + toolCallCount + errorCount*3 and limits to top 10', () => {
    const traces = Array.from({ length: 14 }, (_, i) => ({
      traceId: `trace_${String(i).padStart(2, '0')}`,
      mode: 'oncall',
      status: 'closed',
      createdAt: '2026-12-18T00:00:00Z',
      turnCount: i,
      loadedSkills: [],
      metrics: { toolCallCount: i % 3, errorCount: i === 5 ? 20 : 0 },
    }));

    const res = computeAnalytics(traces);
    expect(res.detourTraces).toHaveLength(10);
    // trace_05 score = 5*2 + 2 + 20*3 = 72 (highest)
    // trace_13 score = 13*2 + 1 + 0 = 27 (second)
    expect(res.detourTraces[0]?.traceId).toBe('trace_05');
    expect(res.detourTraces[1]?.traceId).toBe('trace_13');
    expect(res.detourTraces[2]?.traceId).toBe('trace_11'); // 11*2 + 2 = 24
    expect(res.detourTraces[3]?.traceId).toBe('trace_12'); // 12*2 + 0 = 24, tie-break trace_11 < trace_12
  });
});
