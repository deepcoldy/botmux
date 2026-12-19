import { describe, expect, it } from 'vitest';
import { normalizeReportPeriod, resolveReportRanges, reportRangeContains } from '../src/core/bytedcli-report-period.js';

describe('report query date ranges', () => {
  it('calculates recent days including today across months and leap days', () => {
    expect(resolveReportRanges({ kind: 'recent-days', days: 3 }, '2026-03-02')).toEqual([{ start: '2026-02-28', end: '2026-03-02' }]);
    expect(resolveReportRanges({ kind: 'recent-days', days: 3 }, '2028-03-02')).toEqual([{ start: '2028-02-29', end: '2028-03-02' }]);
    expect(resolveReportRanges({ kind: 'previous-month' }, '2028-03-18')).toEqual([{ start: '2028-02-01', end: '2028-02-29' }]);
  });
  it('merges overlapping and adjacent periods and keeps disjoint ranges', () => {
    expect(resolveReportRanges({ kind: 'custom', ranges: [
      { start: '2026-12-10', end: '2026-12-12' }, { start: '2026-12-02', end: '2026-12-04' },
      { start: '2026-12-01', end: '2026-12-03' }, { start: '2026-12-05', end: '2026-12-05' },
    ] }, '2026-12-19')).toEqual([{ start: '2026-12-01', end: '2026-12-05' }, { start: '2026-12-10', end: '2026-12-12' }]);
    const ranges = [{ start: '2026-12-01', end: '2026-12-03' }];
    expect(reportRangeContains(ranges, '2026-12-03')).toBe(true);
    expect(reportRangeContains(ranges, '2026-12-04')).toBe(false);
  });
  it('rejects impossible, inverted, unfinished and excessive ranges', () => {
    for (const range of [{ start: '2026-02-29', end: '2026-03-01' }, { start: '2026-12-18', end: '2026-12-17' },
      { start: '2026-12-19', end: '2026-12-20' }]) expect(() => resolveReportRanges({ kind: 'custom', ranges: [range] }, '2026-12-19')).toThrow();
    expect(() => normalizeReportPeriod({ kind: 'recent-days', days: 0 })).toThrow();
    expect(() => normalizeReportPeriod({ kind: 'custom', ranges: [] })).toThrow();
    expect(() => normalizeReportPeriod({ kind: 'recent-days', days: 3, extra: true })).toThrow();
  });
});
