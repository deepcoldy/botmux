import { describe, expect, it } from 'vitest';
import { formatEarliest, progressHintText, progressUnverifiedFallback } from '../src/services/group-context-progress-text.js';

describe('progress hint localization', () => {
  it('only advertises lookup commands when allowed, even with no baseline or no new messages', () => {
    for (const locale of ['zh', 'en'] as const) {
      for (const verified of [true, false]) {
        const options = { topic: true, verified, total: 0, locale };
        expect(progressHintText('app', options)).not.toContain('botmux history');
        const hint = progressHintText('app', { ...options, allowHistoryLookup: true });
        expect(hint).toContain('botmux history --scope session --view index');
        expect(hint).toContain('botmux quoted');
        expect(hint).not.toContain('\n');
      }
    }
    expect(progressUnverifiedFallback('app', true)).toContain('--no-download');
    expect(progressUnverifiedFallback('app')).not.toContain('--no-download');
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
