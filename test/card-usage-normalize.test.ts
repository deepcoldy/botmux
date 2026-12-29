/**
 * card-usage-normalize — `botmux send` 读回 daemon /usage 响应的白名单式规范化，
 * 重点是 statusline 配额段 `quota` 的逐字段放行 / 丢弃。
 */
import { describe, expect, it } from 'vitest';
import { daemonUsageHasExtensionField, normalizeCardUsageQuota, normalizeCardUsageSnapshot } from '../src/cli/card-usage-normalize.js';

describe('normalizeCardUsageSnapshot — quota 白名单', () => {
  it('合法字段原样放行', () => {
    const out = normalizeCardUsageSnapshot({
      context: { usedTokens: 100, windowTokens: 1000, percentUsed: 10 },
      tokens: { in: 1, out: 2 },
      quota: {
        contextPercent: 23,
        contextUsedTokens: 234_500,
        contextWindowTokens: 1_000_000,
        fiveHourPercent: 18,
        fiveHourResetsAtMs: 1_788_000_000_000,
        sevenDayPercent: 5,
        sevenDayResetsAtMs: 1_788_086_400_000,
      },
    });
    expect(out).toEqual({
      context: { usedTokens: 100, windowTokens: 1000, percentUsed: 10 },
      tokens: { in: 1, out: 2 },
      quota: {
        contextPercent: 23,
        contextUsedTokens: 234_500,
        contextWindowTokens: 1_000_000,
        fiveHourPercent: 18,
        fiveHourResetsAtMs: 1_788_000_000_000,
        sevenDayPercent: 5,
        sevenDayResetsAtMs: 1_788_086_400_000,
      },
    });
  });

  it('>100 / 负数 / NaN / 字符串逐字段丢弃，其它字段保留', () => {
    const out = normalizeCardUsageSnapshot({
      context: null,
      tokens: null,
      quota: {
        contextPercent: 101,             // >100 ⇒ 丢
        fiveHourPercent: -1,             // 负数 ⇒ 丢
        sevenDayPercent: 7,              // 合法
        fiveHourResetsAtMs: Number.NaN,  // NaN ⇒ 丢
        sevenDayResetsAtMs: '123',       // 字符串 ⇒ 丢
        contextUsedTokens: 0,            // 必须 > 0 ⇒ 丢
        contextWindowTokens: 0,          // 必须 > 0 ⇒ 丢
      },
    });
    expect(out).toEqual({ context: null, tokens: null, quota: { sevenDayPercent: 7 } });
  });

  it('边界：0% 与 100% 合法，resetsAtMs 必须 > 0', () => {
    expect(normalizeCardUsageQuota({ contextPercent: 0, fiveHourPercent: 100, fiveHourResetsAtMs: 0 }))
      .toEqual({ contextPercent: 0, fiveHourPercent: 100 });
  });

  it('没有任何合法字段 ⇒ 不带 quota key（与无 statusline 时逐字节相同）', () => {
    expect(normalizeCardUsageSnapshot({ context: null, tokens: null, quota: { contextPercent: 'x' } }))
      .toEqual({ context: null, tokens: null });
    expect(normalizeCardUsageSnapshot({ context: null, tokens: null, quota: {} }))
      .toEqual({ context: null, tokens: null });
    expect(normalizeCardUsageSnapshot({ context: null, tokens: null, quota: null }))
      .toEqual({ context: null, tokens: null });
    expect(normalizeCardUsageSnapshot({ context: null, tokens: null, quota: [1] }))
      .toEqual({ context: null, tokens: null });
    expect(normalizeCardUsageSnapshot({ context: null, tokens: null }))
      .toEqual({ context: null, tokens: null });
  });

  it('既有 context / tokens 校验行为不变', () => {
    expect(normalizeCardUsageSnapshot({
      context: { usedTokens: -1 },
      tokens: { in: 1, out: 'x' },
    })).toEqual({ context: null, tokens: null });
    expect(normalizeCardUsageSnapshot(null)).toBeNull();
    expect(normalizeCardUsageSnapshot([])).toBeNull();
  });
});


describe('normalizeCardUsageSnapshot — runtime identity', () => {
  it('preserves runtime identity through daemon IPC even without metrics', () => {
    expect(normalizeCardUsageSnapshot({
      context: null, tokens: null, model: ' claude-opus-5-5-high ', reasoningEffort: ' high ', modelBackendVariant: 'max',
    })).toEqual({ context: null, tokens: null, model: 'claude-opus-5-5-high', reasoningEffort: 'high', modelBackendVariant: 'max' });
  });

  it('drops malformed/unknown fields independently and does not infer effort from a model ID', () => {
    expect(normalizeCardUsageSnapshot({
      model: 'claude-opus-5-5-high', reasoningEffort: 1, modelBackendVariant: ['max'], arbitrary: 'ignored',
    })).toEqual({ context: null, tokens: null, model: 'claude-opus-5-5-high' });
    expect(normalizeCardUsageSnapshot({ model: {}, reasoningEffort: ' ', modelBackendVariant: null }))
      .toEqual({ context: null, tokens: null });
  });
});

describe('normalizeCardUsageSnapshot — tokens 缓存字段', () => {
  it('放行合法的 cacheReadTokens / cacheCreateTokens', () => {
    expect(normalizeCardUsageSnapshot({
      context: null,
      tokens: { in: 100, out: 2, cacheReadTokens: 80, cacheCreateTokens: 15, inputTokens: 5 },
    })).toEqual({ context: null, tokens: { in: 100, out: 2, cacheReadTokens: 80, cacheCreateTokens: 15 } });
  });

  it('非法或超过 in 的缓存字段单独丢弃，in/out 保留', () => {
    expect(normalizeCardUsageSnapshot({
      context: null,
      tokens: { in: 100, out: 2, cacheReadTokens: 101, cacheCreateTokens: -1 },
    })).toEqual({ context: null, tokens: { in: 100, out: 2 } });
    expect(normalizeCardUsageSnapshot({
      context: null,
      tokens: { in: 100, out: 2, cacheReadTokens: '50' },
    })).toEqual({ context: null, tokens: { in: 100, out: 2 } });
  });
});

describe('normalizeCardUsageSnapshot — credits 字段', () => {
  it('放行正有限 credits 并保留比例上下文（Qoder 托管模型 IPC 透传）', () => {
    expect(normalizeCardUsageSnapshot({
      context: { usedTokens: 0, percentUsed: 11 },
      tokens: null,
      credits: 0.4852,
      model: 'fast',
    })).toEqual({
      context: { usedTokens: 0, percentUsed: 11 },
      tokens: null,
      credits: 0.4852,
      model: 'fast',
    });
  });

  it('0 / 负数 / NaN / Infinity / 非数字 credits 单独丢弃，不污染其它字段', () => {
    for (const invalid of [0, -0.5, Number.NaN, Number.POSITIVE_INFINITY, '0.49', null, {}]) {
      expect(normalizeCardUsageSnapshot({
        context: { usedTokens: 0, percentUsed: 11 },
        tokens: null,
        credits: invalid,
      })).toEqual({
        context: { usedTokens: 0, percentUsed: 11 },
        tokens: null,
      });
    }
  });
});

describe('daemonUsageHasExtensionField — daemon extension authority', () => {
  it('recognizes a present extensionSegments key including an explicit empty array', () => {
    expect(daemonUsageHasExtensionField({ extensionSegments: ['daemon-extension'] })).toBe(true);
    expect(daemonUsageHasExtensionField({ extensionSegments: [] })).toBe(true);
    expect(daemonUsageHasExtensionField({ extensionSegments: null })).toBe(true);
  });

  it('returns false for a legacy payload that omits the field or is not an object', () => {
    expect(daemonUsageHasExtensionField({ context: null, tokens: null })).toBe(false);
    expect(daemonUsageHasExtensionField(undefined)).toBe(false);
    expect(daemonUsageHasExtensionField(null)).toBe(false);
    expect(daemonUsageHasExtensionField([])).toBe(false);
    expect(daemonUsageHasExtensionField('nope')).toBe(false);
  });

  it('lets a warm local producer cache not override daemon segments (IPC authority rule)', () => {
    // The CLI IPC branch enriches locally only when the raw daemon payload lacks
    // the key. When the daemon sent segments, normalization keeps them and the
    // CLI must skip mergeSendBotExtension so a warm CLI cache cannot replace them.
    const raw = { extensionSegments: ['daemon-extension'] };
    const normalized = normalizeCardUsageSnapshot(raw)!;
    expect(daemonUsageHasExtensionField(raw)).toBe(true);
    expect(normalized.extensionSegments).toEqual(['daemon-extension']);
    // Explicit empty array is authoritative too; normalization drops it, but
    // the presence predicate still blocks local enrichment.
    const emptyRaw = { extensionSegments: [] };
    expect(daemonUsageHasExtensionField(emptyRaw)).toBe(true);
    expect(normalizeCardUsageSnapshot(emptyRaw)?.extensionSegments).toBeUndefined();
  });
});

describe('normalizeCardUsageSnapshot — replyCost 本轮摘要白名单', () => {
  const valid = {
    input: 8000, output: 500, cacheRead: 6000,
    currency: 'usd', mode: 'detailed', amount: 0.04, sessionAmount: 0.16,
  };

  it('放行合法本轮摘要并保留金额字段', () => {
    const out = normalizeCardUsageSnapshot({ replyCost: valid });
    expect(out?.replyCost).toEqual(valid);
  });

  it('畸形计数、非法币种/模式与非安全整数整体丢弃', () => {
    const bad = [
      { ...valid, input: -1 },
      { ...valid, cacheRead: 9000 }, // cacheRead 不能超过 input
      { ...valid, input: 0, output: 0 },
      { ...valid, currency: 'eur' },
      { ...valid, mode: 'verbose' },
      { ...valid, input: Number.MAX_SAFE_INTEGER + 1 },
      null,
      'nope',
    ];
    for (const replyCost of bad) {
      const out = normalizeCardUsageSnapshot({ replyCost });
      expect(out?.replyCost).toBeUndefined();
    }
  });

  it('sessionAmount 小于本轮 amount 时只丢弃累计金额，保留本轮金额', () => {
    const out = normalizeCardUsageSnapshot({
      replyCost: { ...valid, amount: 0.2, sessionAmount: 0.05 },
    });
    expect(out?.replyCost).toMatchObject({ amount: 0.2 });
    expect(out?.replyCost).not.toHaveProperty('sessionAmount');
  });

  it('金额非法但 token 计数合法时保留用量、丢弃金额', () => {
    const out = normalizeCardUsageSnapshot({
      replyCost: { input: 100, output: 10, cacheRead: 0, currency: 'cny', mode: 'compact', amount: Number.NaN },
    });
    expect(out?.replyCost).toEqual({ input: 100, output: 10, cacheRead: 0, currency: 'cny', mode: 'compact' });
  });

  it('负金额只丢弃金额字段，不影响计数展示', () => {
    const out = normalizeCardUsageSnapshot({ replyCost: { ...valid, amount: -0.01 } });
    expect(out?.replyCost).toMatchObject({ input: 8000 });
    expect(out?.replyCost).not.toHaveProperty('amount');
  });
});
