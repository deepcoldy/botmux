import { describe, expect, it } from 'vitest';
import {
  buildMarkdownCard,
  cardUsageFooterSegment,
  contextOverCompactThreshold,
  type CardUsageSnapshot,
} from '../src/im/lark/md-card.js';
import { normalizeCardUsageSnapshot } from '../src/cli/card-usage-normalize.js';
import { parseQoderUsageJsonl } from '../src/services/qoder-usage.js';

describe('md-card: ratio-only context & credits footer formatting', () => {
  it('renders ratio-only context + credits cleanly in both footer and streaming variants', () => {
    const usage: CardUsageSnapshot = {
      context: { usedTokens: 0, percentUsed: 11 },
      tokens: null,
      turnTokens: null,
      credits: 0.4852,
      model: 'fast',
      reasoningEffort: 'high',
    };

    expect(cardUsageFooterSegment(usage, 'zh', 'footer')).toBe('ctx 11% · 0.49 credits');
    expect(cardUsageFooterSegment(usage, 'en', 'footer')).toBe('ctx 11% · 0.49 credits');
    expect(cardUsageFooterSegment(usage, 'zh', 'streaming')).toBe('ctx 11% · 0.49 credits');
    expect(cardUsageFooterSegment(usage, 'en', 'streaming')).toBe('ctx 11% · 0.49 credits');
  });

  it('renders ratio-only 0% as ctx 0% instead of 上下文 0 (0%)', () => {
    const usage: CardUsageSnapshot = {
      context: { usedTokens: 0, percentUsed: 0 },
      tokens: null,
    };

    expect(cardUsageFooterSegment(usage, 'zh', 'footer')).toBe('ctx 0%');
    expect(cardUsageFooterSegment(usage, 'en', 'streaming')).toBe('ctx 0%');
  });

  it('appends compact hint on ratio-only context when over compactHintThreshold', () => {
    const usage: CardUsageSnapshot = {
      context: { usedTokens: 0, percentUsed: 92 },
      tokens: null,
      credits: 1.25,
    };

    expect(contextOverCompactThreshold(usage, 90)).toBe(true);
    expect(cardUsageFooterSegment(usage, 'zh', 'streaming', { compactHintThreshold: 90 }))
      .toBe('ctx 92% · 建议压缩 · 1.25 credits');
    expect(cardUsageFooterSegment(usage, 'en', 'streaming', { compactHintThreshold: 90 }))
      .toBe('ctx 92% · compact recommended · 1.25 credits');
    expect(cardUsageFooterSegment(usage, 'zh', 'footer', { compactHintThreshold: 90 }))
      .toBe('ctx 92% · 建议压缩 · 1.25 credits');
  });

  it('renders credits alone when context is null and omits non-positive/non-finite credits', () => {
    expect(cardUsageFooterSegment({ context: null, tokens: null, credits: 1.5 }, 'zh', 'footer'))
      .toBe('1.50 credits');
    expect(cardUsageFooterSegment({ context: null, tokens: null, credits: 1.5 }, 'zh', 'streaming'))
      .toBe('1.50 credits');

    for (const invalid of [undefined, 0, 0.004, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(cardUsageFooterSegment({ context: null, tokens: null, credits: invalid }, 'zh', 'footer'))
        .toBeNull();
      expect(cardUsageFooterSegment({ context: null, tokens: null, credits: invalid }, 'zh', 'streaming'))
        .toBeNull();
    }
    expect(cardUsageFooterSegment({ context: null, tokens: null, credits: 0.005 }, 'zh', 'footer'))
      .toBe('0.01 credits');
  });

  it('places extensionSegments after credits', () => {
    const usage: CardUsageSnapshot = {
      context: { usedTokens: 0, percentUsed: 11 },
      tokens: null,
      credits: 0.49,
      extensionSegments: ['team-pro'],
    };

    expect(cardUsageFooterSegment(usage, 'zh', 'footer')).toBe('ctx 11% · 0.49 credits · team-pro');
  });

  it('preserves existing CLI context formatting unchanged when windowTokens or usedTokens > 0', () => {
    // Known window with 0 usedTokens must stay standard `上下文 0/200K (0%)`
    expect(cardUsageFooterSegment(
      { context: { usedTokens: 0, windowTokens: 200_000, percentUsed: 0 }, tokens: null },
      'zh',
      'footer',
    )).toBe('上下文 0/200K (0%)');

    // No percentUsed and no windowTokens with 0 usedTokens stays `上下文 0`
    expect(cardUsageFooterSegment(
      { context: { usedTokens: 0 }, tokens: null },
      'zh',
      'footer',
    )).toBe('上下文 0');

    // Standard BYOK / Codex / Claude snapshot unchanged
    const standard: CardUsageSnapshot = {
      context: { usedTokens: 80_700, windowTokens: 258_400, percentUsed: 31 },
      tokens: { in: 1_400_000, out: 7_800 },
    };
    expect(cardUsageFooterSegment(standard, 'zh', 'footer')).toBe('上下文 80.7K/258.4K (31%)');
    expect(cardUsageFooterSegment(standard, 'zh', 'streaming'))
      .toBe('上下文 80.7K/258.4K (31%) · 累计 ↑1.4M ↓7.8K');
  });

  it('integrates end-to-end from Qoder hosted JSONL through IPC normalization into reply card footer', () => {
    const jsonl = [
      { type: 'runtime-config', model: 'fast', reasoningEffort: 'high', contextWindow: null },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          model: 'auto',
          stop_reason: null,
          usage: null,
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          model: 'auto',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 0.4852,
            original_credits: 0.4852,
            billable: true,
            context_usage_ratio: 0.11402,
          },
        },
      },
    ].map(l => JSON.stringify(l)).join('\n');

    const snapshot = parseQoderUsageJsonl(jsonl);
    expect(cardUsageFooterSegment(snapshot, 'zh', 'footer')).toBe('ctx 11% · 0.49 credits');
    expect(cardUsageFooterSegment(snapshot, 'zh', 'streaming')).toBe('ctx 11% · 0.49 credits');

    // Verify botmux send IPC normalization preserves credits & ratio-only context.
    const ipcNormalized = normalizeCardUsageSnapshot(JSON.parse(JSON.stringify(snapshot)));
    expect(ipcNormalized).not.toBeNull();
    expect(cardUsageFooterSegment(ipcNormalized!, 'zh', 'footer')).toBe('ctx 11% · 0.49 credits');

    const card = JSON.parse(buildMarkdownCard('Done.', undefined, '', 'zh', undefined, 'filesystem', ipcNormalized!));
    const footerContent = String(card.body.elements.at(-1).content);
    expect(footerContent).toContain('ctx 11% · 0.49 credits');
    expect(footerContent).not.toContain('上下文 0');
    expect(footerContent).not.toContain('↑0');
  });
});
