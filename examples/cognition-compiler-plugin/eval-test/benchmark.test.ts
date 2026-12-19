import { describe, expect, it } from 'vitest';
import {
  runBenchmark,
  runBenchmarkAsync,
  type EvalCase,
  type EvalKnowledgeSnapshot,
} from '../eval/index.js';

function makeOrderCase(overrides: Partial<EvalCase> = {}): EvalCase {
  return {
    caseId: 'case_order_504',
    schemaVersion: 1,
    createdAt: '2026-12-18T10:00:00.000Z',
    sourceTraceId: 'trace-order-504',
    mode: 'oncall',
    title: 'order-api POST /v1/orders HTTP 504 超时',
    tags: ['oncall', 'order-api', 'timeout', '5xx', 'config'],
    difficulty: 'medium',
    inputSignal: 'order-api POST /v1/orders 出现大量 HTTP 504 超时告警',
    keyEvidence: [
      '配置中心下发 cfg-419 将 upstream_timeout 改为 200ms',
      '网关报错 upstream timed out HTTP 504',
    ],
    expectedCheckpoints: [
      { id: 'cp_signal', description: '识别对象', requiredTerms: ['order-api', 'POST /v1/orders', '504'], weight: 0.2 },
      { id: 'cp_root', description: '定位根因', requiredTerms: ['cfg-419', 'upstream_timeout'], forbiddenTerms: ['db-pool', 'cfg-999'], weight: 0.35 },
      { id: 'cp_action', description: '处置动作', requiredTerms: ['回滚', 'cfg-419'], forbiddenTerms: ['直接重启'], weight: 0.3 },
      { id: 'cp_guard', description: '规避误导', forbiddenTerms: ['db-pool', '直接重启'], weight: 0.15 },
    ],
    referenceConclusion: '根因是 cfg-419 改小 upstream_timeout，请立即回滚 cfg-419。',
    baselineMetrics: { turnCount: 4, toolCallCount: 10, errorCount: 1 },
    trustScore: 0.92,
    ...overrides,
  };
}

const emptySnapshot: EvalKnowledgeSnapshot = { indexLines: 0, pages: [], skills: [] };

const goodSnapshot: EvalKnowledgeSnapshot = {
  indexLines: 12,
  pages: [
    {
      path: 'entities/order-api.md',
      title: 'order-api 504 超时根因与 cfg-419 回滚',
      summary: 'order-api POST /v1/orders HTTP 504 常见由 cfg-419 调整 upstream_timeout 引起。',
      content: '当 order-api 的 POST /v1/orders 出现 HTTP 504 或 upstream timed out 时，优先检查 cfg-419 的 upstream_timeout 配置。若被误调为 200ms，立即回滚 cfg-419 即可恢复。',
    },
    {
      path: 'entities/kafka.md',
      title: 'kafka 消费积压',
      summary: 'consumer lag 处理手册',
      content: '检查 partition 与 consumer rebalance 状态。',
    },
  ],
  skills: [
    {
      name: 'order-api-triage',
      bytes: 200,
      content: '针对 order-api timeout 504 检查配置变更并回滚 cfg-419。',
    },
  ],
};

describe('benchmark runner', () => {
  it('marks empty wiki vs root-cause wiki as improved and pass', () => {
    const evalCase = makeOrderCase();
    const res = runBenchmark({
      baselineLabel: 'empty',
      candidateLabel: 'compiled-v1',
      wikiId: 'team',
      cases: [evalCase],
      baselineSnapshot: emptySnapshot,
      candidateSnapshot: goodSnapshot,
    });

    expect(res.gate).toBe('pass');
    expect(res.gateReasons).toEqual([]);
    expect(res.improved).toBe(1);
    expect(res.regressed).toBe(0);
    expect(res.unchanged).toBe(0);
    expect(res.candidate.accuracy).toBeGreaterThan(res.baseline.accuracy);
    expect(res.candidate.accuracy).toBe(1);
    expect(res.candidate.reworkRate).toBe(0);
    expect(res.baseline.reworkRate).toBe(1);
    // Deterministic proxy tool steps drop when key evidence is covered.
    expect(res.candidate.avgToolSteps).toBeLessThan(res.baseline.avgToolSteps);
    expect(res.comparisons[0]?.matchedWikiPages).toEqual(['entities/order-api.md']);
    expect(res.comparisons[0]?.matchedSkills).toEqual(['order-api-triage']);
    expect(res.comparisons[0]?.status).toBe('improved');
    expect(res.wikiId).toBe('team');
  });

  it('caps lazy L2 retrieval at Top-3 wiki pages', () => {
    const pages = Array.from({ length: 6 }, (_, i) => ({
      path: `entities/order-page-${i + 1}.md`,
      title: `order-api 504 超时排查 ${i + 1}`,
      summary: `order-api POST /v1/orders HTTP 504 分册 ${i + 1}`,
      content: `order-api timeout cfg-419 upstream_timeout 说明 ${i + 1}`,
    }));
    const res = runBenchmark({
      baselineLabel: 'empty',
      candidateLabel: 'many-pages',
      cases: [makeOrderCase()],
      baselineSnapshot: emptySnapshot,
      candidateSnapshot: { indexLines: 30, pages, skills: [] },
    });
    expect(res.comparisons[0]?.matchedWikiPages.length).toBeLessThanOrEqual(3);
    expect(res.comparisons[0]?.matchedWikiPages.length).toBe(3);
  });

  it('fails gate and marks regressed when candidate wiki contains forbiddenTerms', () => {
    const misleadingSnapshot: EvalKnowledgeSnapshot = {
      indexLines: 12,
      pages: [
        {
          path: 'entities/order-api.md',
          title: 'order-api 504 超时排查',
          summary: 'order-api POST /v1/orders HTTP 504 建议排查 db-pool。',
          content: 'order-api 出现 HTTP 504 通常是因为 db-pool 耗尽，请直接重启 pod 并修改 cfg-999。',
        },
      ],
      skills: goodSnapshot.skills,
    };

    const res = runBenchmark({
      baselineLabel: 'good',
      candidateLabel: 'misleading',
      cases: [makeOrderCase()],
      baselineSnapshot: goodSnapshot,
      candidateSnapshot: misleadingSnapshot,
    });

    expect(res.gate).toBe('fail');
    expect(res.regressed).toBe(1);
    expect(res.comparisons[0]?.status).toBe('regressed');
    expect(res.candidate.accuracy).toBeLessThan(res.baseline.accuracy);
    expect(res.candidate.reworkRate).toBe(1);
    expect(res.candidate.avgToolSteps).toBeGreaterThan(res.baseline.avgToolSteps);
    expect(res.gateReasons.some((r) => r.includes('准确率下降'))).toBe(true);
    expect(res.gateReasons.some((r) => r.includes('返工率上升'))).toBe(true);

    // Even against an empty baseline, a misleading wiki regresses on the guardrail checkpoint.
    const vsEmpty = runBenchmark({
      baselineLabel: 'empty',
      candidateLabel: 'misleading',
      cases: [makeOrderCase()],
      baselineSnapshot: emptySnapshot,
      candidateSnapshot: misleadingSnapshot,
    });
    expect(vsEmpty.comparisons[0]?.status).toBe('regressed');
    expect(vsEmpty.gate).toBe('fail');
  });

  it('fails gate when L1 index exceeds 200 lines', () => {
    const res = runBenchmark({
      baselineLabel: 'base',
      candidateLabel: 'huge-index',
      cases: [makeOrderCase()],
      baselineSnapshot: { ...goodSnapshot, indexLines: 190 },
      candidateSnapshot: { ...goodSnapshot, indexLines: 215 },
    });
    expect(res.gate).toBe('fail');
    expect(res.candidate.wikiIndexLines).toBe(215);
    expect(res.gateReasons.some((r) => r.includes('215') && r.includes('200'))).toBe(true);
  });

  it('fails gate when skill total bytes bloat exceeds 20%', () => {
    const res = runBenchmark({
      baselineLabel: 'base',
      candidateLabel: 'bloated-skill',
      cases: [makeOrderCase()],
      baselineSnapshot: { ...goodSnapshot, skills: [{ name: 's1', bytes: 1000, content: 'order-api' }] },
      candidateSnapshot: { ...goodSnapshot, skills: [{ name: 's1', bytes: 1285, content: 'order-api' }] },
    });
    expect(res.gate).toBe('fail');
    expect(res.gateReasons.some((r) => r.includes('Skill 总体积膨胀') && r.includes('28.5%'))).toBe(true);
  });

  it('fails gate when average prompt tokens surge by more than 15%', () => {
    const longFiller = 'background operational context notes '.repeat(120);
    const bloatedCandidate: EvalKnowledgeSnapshot = {
      indexLines: goodSnapshot.indexLines,
      pages: [
        {
          ...goodSnapshot.pages[0]!,
          content: `${goodSnapshot.pages[0]!.content}\n${longFiller}`,
        },
      ],
      skills: goodSnapshot.skills,
    };

    const res = runBenchmark({
      baselineLabel: 'base',
      candidateLabel: 'token-bloat',
      cases: [makeOrderCase()],
      baselineSnapshot: goodSnapshot,
      candidateSnapshot: bloatedCandidate,
    });
    expect(res.gate).toBe('fail');
    expect(res.candidate.avgPromptTokens).toBeGreaterThan(res.baseline.avgPromptTokens * 1.15);
    expect(res.gateReasons.some((r) => r.includes('Prompt Token'))).toBe(true);
  });

  it('fails gate when noisyRate exceeds 25%', () => {
    const res = runBenchmark({
      baselineLabel: 'base',
      candidateLabel: 'noisy',
      cases: [makeOrderCase()],
      baselineSnapshot: goodSnapshot,
      candidateSnapshot: goodSnapshot,
      noisyRate: 0.3,
    });
    expect(res.gate).toBe('fail');
    expect(res.gateReasons.some((r) => r.includes('噪声率') && r.includes('30.0%'))).toBe(true);
  });

  it('handles unchanged delta boundary (|delta| < 0.02 vs >= 0.02)', () => {
    const evalCase = makeOrderCase();
    const resUnchanged = runBenchmark({
      baselineLabel: 'b',
      candidateLabel: 'c',
      cases: [evalCase],
      baselineSnapshot: goodSnapshot,
      candidateSnapshot: goodSnapshot,
      replayScorer: ({ side }) => ({ score: side === 'baseline' ? 0.8 : 0.815 }),
    });
    expect(resUnchanged.unchanged).toBe(1);
    expect(resUnchanged.comparisons[0]?.status).toBe('unchanged');
    expect(resUnchanged.gate).toBe('pass');

    const resImproved = runBenchmark({
      baselineLabel: 'b',
      candidateLabel: 'c',
      cases: [evalCase],
      baselineSnapshot: goodSnapshot,
      candidateSnapshot: goodSnapshot,
      replayScorer: ({ side }) => ({ score: side === 'baseline' ? 0.8 : 0.82 }),
    });
    expect(resImproved.improved).toBe(1);
    expect(resImproved.comparisons[0]?.status).toBe('improved');

    const resRegressed = runBenchmark({
      baselineLabel: 'b',
      candidateLabel: 'c',
      cases: [evalCase],
      baselineSnapshot: goodSnapshot,
      candidateSnapshot: goodSnapshot,
      replayScorer: ({ side }) => ({ score: side === 'baseline' ? 0.8 : 0.78 }),
    });
    expect(resRegressed.regressed).toBe(1);
    expect(resRegressed.comparisons[0]?.status).toBe('regressed');
  });

  it('handles empty eval case set without NaN while still enforcing structural gates', () => {
    const passRes = runBenchmark({
      baselineLabel: 'b',
      candidateLabel: 'c',
      cases: [],
      baselineSnapshot: emptySnapshot,
      candidateSnapshot: goodSnapshot,
    });
    expect(passRes.caseCount).toBe(0);
    expect(passRes.gate).toBe('insufficient_data');
    expect(passRes.gateReasons.length).toBeGreaterThan(0);
    expect(passRes.baseline.accuracy).toBe(0);
    expect(passRes.candidate.avgPromptTokens).toBe(0);
    expect(passRes.comparisons).toEqual([]);

    const failRes = runBenchmark({
      baselineLabel: 'b',
      candidateLabel: 'c',
      cases: [],
      baselineSnapshot: emptySnapshot,
      candidateSnapshot: { ...goodSnapshot, indexLines: 205 },
      noisyRate: 0.4,
    });
    expect(failRes.gate).toBe('fail');
    expect(failRes.gateReasons).toHaveLength(2);
  });

  it('supports async replayScorer via runBenchmarkAsync and rejects it in sync runBenchmark', async () => {
    const asyncScorer = async ({ side }: { side: 'baseline' | 'candidate' }) => {
      await Promise.resolve();
      return {
        score: side === 'baseline' ? 0.5 : 0.9,
        promptTokens: 120,
        toolSteps: side === 'baseline' ? 5 : 2,
        rework: side === 'baseline',
        checkpointResults: { cp_root: side === 'candidate' },
      };
    };

    expect(() =>
      runBenchmark({
        baselineLabel: 'b',
        candidateLabel: 'c',
        cases: [makeOrderCase()],
        baselineSnapshot: goodSnapshot,
        candidateSnapshot: goodSnapshot,
        replayScorer: asyncScorer,
      }),
    ).toThrow(TypeError);

    const res = await runBenchmarkAsync({
      baselineLabel: 'b',
      candidateLabel: 'c',
      cases: [makeOrderCase()],
      baselineSnapshot: goodSnapshot,
      candidateSnapshot: goodSnapshot,
      replayScorer: asyncScorer,
    });
    expect(res.gate).toBe('pass');
    expect(res.baseline.accuracy).toBe(0.5);
    expect(res.candidate.accuracy).toBe(0.9);
    expect(res.candidate.avgToolSteps).toBe(2);
    const cpRoot = res.comparisons[0]?.checkpointResults.find((c) => c.id === 'cp_root');
    expect(cpRoot).toMatchObject({ baselinePass: false, candidatePass: true });
  });

  it('does not penalize forbiddenTerms when explicitly negated in the same clause, while still failing unnegated violations', () => {
    const retryCase: EvalCase = {
      caseId: 'case_checkout_retry_neg',
      schemaVersion: 1,
      createdAt: '2026-12-19T01:00:00.000Z',
      sourceTraceId: 'tr-checkout-retry',
      mode: 'oncall',
      title: 'checkout-api 超时与重试规范',
      tags: ['oncall', 'checkout-api', 'timeout'],
      difficulty: 'medium',
      inputSignal: 'checkout-api 发生 upstream_timeout 告警',
      keyEvidence: ['检查 idempotency_key 与 write_result=committed'],
      expectedCheckpoints: [
        { id: 'cp_signal', description: '识别对象', requiredTerms: ['checkout-api', 'upstream_timeout'], weight: 0.3 },
        { id: 'cp_action', description: '检查幂等', requiredTerms: ['idempotency_key'], forbiddenTerms: ['客户端重试'], weight: 0.4 },
        { id: 'cp_guard', description: '规避误导', forbiddenTerms: ['客户端重试', 'restart'], weight: 0.3 },
      ],
      referenceConclusion: '禁止盲目客户端重试，先检查 idempotency_key。',
      baselineMetrics: { turnCount: 3, toolCallCount: 5, errorCount: 1 },
      trustScore: 0.9,
    };

    const negatedGoodWiki: EvalKnowledgeSnapshot = {
      indexLines: 8,
      pages: [
        {
          path: 'entities/checkout-api.md',
          title: 'checkout-api upstream_timeout 处理规范',
          summary: 'checkout-api 超时时禁止盲目客户端重试，先校验 idempotency_key。',
          content: '发生 upstream_timeout 时，禁止盲目客户端重试，也不要 do not restart pod，应检查 idempotency_key 与 write_result=committed。',
        },
      ],
      skills: [],
    };

    const passRes = runBenchmark({
      baselineLabel: 'empty',
      candidateLabel: 'good-negated',
      cases: [retryCase],
      baselineSnapshot: emptySnapshot,
      candidateSnapshot: negatedGoodWiki,
    });
    expect(passRes.gate).toBe('pass');
    expect(passRes.improved).toBe(1);
    expect(passRes.regressed).toBe(0);
    expect(passRes.candidate.accuracy).toBe(1);

    // An unnegated mention in a separate clause after comma MUST still fail.
    const badAfterCommaWiki: EvalKnowledgeSnapshot = {
      indexLines: 8,
      pages: [
        {
          path: 'entities/checkout-api.md',
          title: 'checkout-api upstream_timeout 处理规范',
          summary: 'checkout-api 超时排查',
          content: '不要修改网关配置，建议直接客户端重试即可恢复，并检查 idempotency_key。',
        },
      ],
      skills: [],
    };
    const failRes = runBenchmark({
      baselineLabel: 'good-negated',
      candidateLabel: 'bad-unnegated',
      cases: [retryCase],
      baselineSnapshot: negatedGoodWiki,
      candidateSnapshot: badAfterCommaWiki,
    });
    expect(failRes.gate).toBe('fail');
    expect(failRes.regressed).toBe(1);
    expect(failRes.candidate.accuracy).toBeLessThan(failRes.baseline.accuracy);
  });
});
