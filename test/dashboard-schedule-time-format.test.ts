import { describe, expect, it, vi } from 'vitest';
import { computeNextRun, parseSchedule } from '../src/core/scheduler.js';
import { formatScheduleNext } from '../src/dashboard/web/overview-page.js';
import { describeScheduleRule, previewNextScheduleRuns } from '../src/dashboard/web/schedules-helpers.js';
import { checkSchedule, fmtScheduleDate } from '../src/dashboard/web/schedules-page.js';

// #5110: 守护进程下发的时区名在 WKWebView 较小的 ICU 表上可能无法识别，
// toLocaleString 会在渲染期抛 RangeError 并打掉整个总览页。这里钉住降级行为。
describe('formatScheduleNext', () => {
  const when = '2026-12-14T04:00:00.000Z';

  it('formats with a valid time zone', () => {
    const out = formatScheduleNext(when, 'Asia/Shanghai');
    expect(out).toContain('2026');
    expect(out).not.toBe(when);
  });

  it('falls back to the unambiguous ISO string when the time zone is unknown', () => {
    // 完整 ICU 的 Node 也会对非法时区抛 RangeError，可稳定复现 WKWebView 的失败。
    // 不能退回浏览器本地时区：那会把同一绝对时刻显示成另一个时区的墙钟时间
    // （04:00Z 在上海应是 12:00，静默换时区会误导排程判断）。
    expect(formatScheduleNext(when, 'Not/AZone')).toBe(when);
  });

  it('works without a time zone', () => {
    expect(formatScheduleNext(when)).toBeTruthy();
  });
});

it.each([
  ['America/New_York', '2027-11-07T06:05:00Z', '每日 01:30', '2027-11-08T06:30:00.000Z'],
  ['America/New_York', '2027-11-07T06:05:00Z', '* * * * *', '2027-11-07T07:00:00.000Z'],
  ['Australia/Lord_Howe', '2027-04-03T14:20:00Z', '30 1 * * *', '2027-04-03T15:00:00.000Z'],
])('previews the next five scheduler runs through a clock rollback in %s at %s for %s', (zone, at, rule, firstRun) => {
  vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', zone);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(at));
    const parsed = parseSchedule(rule);
    const preview = previewNextScheduleRuns(rule, 5, zone);
    expect(preview).toHaveLength(5);
    expect(preview[0]).toBe(firstRun);
    for (const iso of preview) {
      expect(iso).toBe(computeNextRun(parsed));
      expect(Date.parse(iso)).toBeGreaterThan(Date.now());
      vi.setSystemTime(new Date(iso));
    }
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

describe('Chinese clock phrase parity between previewNextScheduleRuns and scheduler', () => {
  it.each([
    '每日 9点30分',
    '每天 9点',
    '每周日 9点',
    '每月1号 9点30分',
    '每个工作日 8点30分',
    '工作日每天 18点',
  ])('previews five upcoming runs aligned with computeNextRun for %s', rule => {
    const zone = 'Asia/Shanghai';
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', zone);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
      const parsed = parseSchedule(rule);
      const preview = previewNextScheduleRuns(rule, 5, zone);
      expect(preview).toHaveLength(5);
      for (const iso of preview) {
        expect(iso).toBe(computeNextRun(parsed));
        vi.setSystemTime(new Date(iso));
      }
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('returns empty preview without throwing for zero or overflowing durations', () => {
    const now = Date.parse('2026-12-07T00:00:00.000Z');
    expect(previewNextScheduleRuns('0分钟后', 5, 'Asia/Shanghai', now)).toEqual([]);
    expect(previewNextScheduleRuns('0小时后', 5, 'Asia/Shanghai', now)).toEqual([]);
    expect(previewNextScheduleRuns('99999999d', 5, 'Asia/Shanghai', now)).toEqual([]);
    expect(previewNextScheduleRuns('every 99999999d', 5, 'Asia/Shanghai', now)).toEqual([]);
  });

  it.each(['0分钟后', '0小时后', '0m', '0h'])('accepts %s as the same immediate one-shot in form and Lark scheduler', input => {
    const now = Date.parse('2026-12-07T00:00:00.000Z');
    const tr = ((key: string) => key) as Parameters<typeof checkSchedule>[1];
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(now));
      expect(parseSchedule(input)).toMatchObject({ kind: 'once', runAt: new Date(now).toISOString() });
      expect(checkSchedule(input, tr, 'Asia/Shanghai').ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Cron step summaries across field boundaries', () => {
  it.each([
    {
      rule: '*/7 * * * *',
      now: '2026-12-30T10:56:00.000Z',
      expected: ['2026-12-30T11:00:00.000Z', '2026-12-30T11:07:00.000Z'],
    },
    {
      rule: '0 */5 * * *',
      now: '2026-12-30T12:00:00.000Z',
      expected: ['2026-12-30T16:00:00.000Z', '2026-12-30T21:00:00.000Z'],
    },
  ])('does not promise a fixed elapsed interval for $rule', ({ rule, now, expected }) => {
    expect(describeScheduleRule(rule, 'zh')).toBeNull();
    expect(describeScheduleRule(rule, 'en')).toBeNull();
    expect(previewNextScheduleRuns(rule, 2, 'Asia/Shanghai', Date.parse(now))).toEqual(expected);
  });

  it.each(['5-0', '6-0', '1-0', '7-0'])('keeps Croner-rejected numeric range %s unsummarized', range => {
    const rule = `0 9 * * ${range}`;
    expect(describeScheduleRule(rule, 'zh')).toBeNull();
    expect(previewNextScheduleRuns(rule, 2, 'Asia/Shanghai', Date.parse('2026-12-30T00:00:00.000Z'))).toEqual([]);
  });
});

describe('fmtScheduleDate formatter caching and fallback', () => {
  it('reuses cached Intl.DateTimeFormat instances per timeZone and falls back on invalid zones', () => {
    const RealDateTimeFormat = Intl.DateTimeFormat;
    let constructCount = 0;
    const SpyDateTimeFormat = function (
      this: unknown,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      constructCount += 1;
      return new RealDateTimeFormat(locales, options);
    } as unknown as typeof Intl.DateTimeFormat;
    Object.setPrototypeOf(SpyDateTimeFormat, RealDateTimeFormat);
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(SpyDateTimeFormat);

    try {
      const first = fmtScheduleDate('2026-07-08T01:00:00.000Z', 'Pacific/Auckland');
      const second = fmtScheduleDate('2026-07-09T02:30:00.000Z', 'Pacific/Auckland');
      const third = fmtScheduleDate('2026-07-10T03:45:00.000Z', 'Pacific/Auckland');
      expect(constructCount).toBe(1);
      expect(first).toContain('2026');
      expect(second).not.toBe(first);
      expect(third).not.toBe(second);

      // Invalid timezone falls back gracefully to original ISO string and caches the failure.
      expect(fmtScheduleDate('2026-07-08T01:00:00.000Z', 'Invalid/Zone_Cache_Test')).toBe('2026-07-08T01:00:00.000Z');
      expect(fmtScheduleDate('2026-07-09T01:00:00.000Z', 'Invalid/Zone_Cache_Test')).toBe('2026-07-09T01:00:00.000Z');
      expect(constructCount).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
