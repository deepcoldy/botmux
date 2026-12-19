import { describe, expect, it } from 'vitest';
import { normalizeReportPeriod, resolveReportRanges, reportRangeContains, reportCron, latestReportCronSlot } from '../src/core/bytedcli-report-period.js';

describe('report date ranges and schedule', () => {
  it('calculates completed days across months and leap days', () => {
    expect(resolveReportRanges({ kind: 'recent-days', days: 3 }, '2026-03-02')).toEqual([{ start: '2026-02-27', end: '2026-03-01' }]);
    expect(resolveReportRanges({ kind: 'recent-days', days: 3 }, '2028-03-02')).toEqual([{ start: '2028-02-28', end: '2028-03-01' }]);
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
  it('validates five-field cron and finds the latest planned instant in the chosen timezone', () => {
    const at = Date.parse('2026-12-21T01:00:00Z');
    expect(latestReportCronSlot('0 9 * * 1', 'Asia/Shanghai', at)).toBe(at);
    expect(latestReportCronSlot('0 9 * * 1', 'Asia/Shanghai', at + 65_000)).toBe(at);
    expect(latestReportCronSlot('0 9 * * 1', 'UTC', at)).toBe(Date.parse('2026-12-14T09:00:00Z'));
    expect(reportCron(' 0 9 * * 1 ', 'Asia/Shanghai').expression).toBe('0 9 * * 1');
    for (const expr of ['0 25 * * *', '* * * * * *', 'no cron', '0 9 31 2 *']) expect(() => reportCron(expr, 'Asia/Shanghai')).toThrow();
  });
});
