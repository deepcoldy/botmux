import { describe, expect, it } from 'vitest';
import { formatEarliest, progressHintText, progressUnverifiedFallback } from '../src/services/group-context-progress-text.js';

describe('progress hint localization', () => {
  it('keeps lookup guidance short and policy-aware in both locales, including unverified counts', () => {
    for (const locale of ['zh', 'en'] as const) {
      for (const verified of [true, false]) {
        const options = { topic: true, verified, total: 2, earliest: 1_800_000_000_000, locale };
        expect(progressHintText('app', options)).toMatch(/禁止|disabled/);
        const hint = progressHintText('app', { ...options, allowHistoryLookup: true });
        expect(hint).toMatch(locale === 'zh' ? /按需.*本群原文/ : /group.*messages if needed/i);
        expect(hint).not.toMatch(/botmux|--view|--no-download/);
        expect(hint.length).toBeLessThan(locale === 'zh' ? 65 : 130);
        expect(hint).not.toContain('\n');
      }
    }
    expect(progressUnverifiedFallback('app', true)).toMatch(/按需|if needed/);
    expect(progressUnverifiedFallback('app', true)).not.toMatch(/botmux|--view|--no-download/);
    expect(progressUnverifiedFallback('app')).toMatch(/禁止|disabled/);
  });

  it('renders the verified count and date/time with an explicit offset in both locales', () => {
    const zh = progressHintText('app', { topic: false, verified: true, total: 3, earliest: 1_800_000_000_000, locale: 'zh' });
    expect(zh).toContain('新增 3 条');
    expect(zh).toContain('本群顶层');
    expect(zh).toMatch(/\d{2}\/\d{2}/);
    expect(zh).toMatch(/\d{2}:\d{2}/);
    expect(zh).toMatch(/GMT[+-]\d/);

    const en = progressHintText('app', { topic: true, verified: true, total: 1, earliest: 1_800_000_000_000, locale: 'en' });
    expect(en).toContain('1 new message');
    expect(en).toContain('This topic');
    expect(en).toMatch(/\d{2}\/\d{2}/);
    expect(en).toMatch(/GMT[+-]\d/);
  });

  it('pluralizes and keeps the unverified cached count localized', () => {
    const en = progressHintText('app', { topic: false, verified: false, cachedTotal: 104, locale: 'en' });
    expect(en).toContain('unverified');
    expect(en).toContain('last count: 104');
    const zh = progressHintText('app', { topic: true, verified: false, cachedTotal: 2, locale: 'zh' });
    expect(zh).toContain('未核实');
    expect(zh).toContain('上次统计 2 条');
  });

  it('formats the earliest time without throwing', () => {
    expect(formatEarliest(1_800_000_000_000, 'en')).toContain(':');
    expect(progressUnverifiedFallback('app')).toContain('未核实');
  });
});
