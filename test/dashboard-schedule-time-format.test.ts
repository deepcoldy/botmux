import { describe, expect, it } from 'vitest';
import { formatScheduleNext } from '../src/dashboard/web/overview-page.js';

// #5110: 守护进程下发的时区名在 WKWebView 较小的 ICU 表上可能无法识别，
// toLocaleString 会在渲染期抛 RangeError 并打掉整个总览页。这里钉住降级行为。
describe('formatScheduleNext', () => {
  const when = '2026-12-14T04:00:00.000Z';

  it('formats with a valid time zone', () => {
    const out = formatScheduleNext(when, 'Asia/Shanghai');
    expect(out).toContain('2026');
  });

  it('falls back to the default locale format when the time zone is unknown', () => {
    // 完整 ICU 的 Node 也会对非法时区抛 RangeError，可稳定复现 WKWebView 的失败。
    const out = formatScheduleNext(when, 'Not/AZone');
    expect(typeof out).toBe('string');
    expect(out.length).toBeGreaterThan(0);
  });

  it('works without a time zone', () => {
    expect(formatScheduleNext(when)).toBeTruthy();
  });
});
