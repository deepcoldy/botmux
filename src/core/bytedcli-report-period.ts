import { Cron } from 'croner';

export interface BytedcliReportRange { start: string; end: string }
export type BytedcliReportPeriod = { kind: 'recent-days'; days: number } | { kind: 'previous-month' }
  | { kind: 'custom'; ranges: BytedcliReportRange[] };
const DAY = 86_400_000;
export function reportLocalDate(at: number | string, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(at));
  const get = (type: string) => parts.find(part => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function record(raw: unknown, keys: string[]): Record<string, any> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !keys.includes(key))) throw new Error('invalid_report_period');
  return raw as Record<string, any>;
}
export function validReportDate(raw: unknown): raw is string {
  return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) && Number.isFinite(Date.parse(raw + 'T12:00:00Z'))
    && new Date(raw + 'T12:00:00Z').toISOString().slice(0, 10) === raw;
}
export function shiftReportDate(date: string, days: number): string {
  if (!validReportDate(date) || !Number.isInteger(days)) throw new Error('invalid_report_period');
  return new Date(Date.parse(date + 'T12:00:00Z') + days * DAY).toISOString().slice(0, 10);
}
export function normalizeReportRanges(raw: unknown): BytedcliReportRange[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 12) throw new Error('invalid_report_period');
  const ranges = raw.map(item => {
    const row = record(item, ['start', 'end']);
    if (!validReportDate(row.start) || !validReportDate(row.end) || row.start > row.end) throw new Error('invalid_report_period');
    return { start: row.start, end: row.end };
  }).sort((a, b) => a.start.localeCompare(b.start));
  const merged: BytedcliReportRange[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start <= shiftReportDate(last.end, 1)) last.end = last.end > range.end ? last.end : range.end;
    else merged.push({ ...range });
  }
  const days = merged.reduce((n, range) => n + (Date.parse(range.end) - Date.parse(range.start)) / DAY + 1, 0);
  if (days > 366) throw new Error('invalid_report_period');
  return merged;
}
export function normalizeReportPeriod(raw: unknown): BytedcliReportPeriod {
  const row = record(raw, ['kind', 'days', 'ranges']);
  if (row.kind === 'recent-days' && Object.keys(row).length === 2 && Number.isInteger(row.days) && row.days >= 1 && row.days <= 366)
    return { kind: row.kind, days: row.days };
  if (row.kind === 'previous-month' && Object.keys(row).length === 1) return { kind: row.kind };
  if (row.kind === 'custom' && Object.keys(row).length === 2) return { kind: row.kind, ranges: normalizeReportRanges(row.ranges) };
  throw new Error('invalid_report_period');
}
export function resolveReportRanges(raw: BytedcliReportPeriod, anchor: string): BytedcliReportRange[] {
  if (!validReportDate(anchor)) throw new Error('invalid_report_period');
  const period = normalizeReportPeriod(raw);
  if (period.kind === 'recent-days') return [{ start: shiftReportDate(anchor, -period.days), end: shiftReportDate(anchor, -1) }];
  if (period.kind === 'previous-month') {
    const end = shiftReportDate(anchor.slice(0, 7) + '-01', -1);
    return [{ start: end.slice(0, 7) + '-01', end }];
  }
  if (period.ranges.some(range => range.end >= anchor)) throw new Error('invalid_report_period');
  return period.ranges;
}
export function reportRangeContains(ranges: readonly BytedcliReportRange[], date: string): boolean {
  return ranges.some(range => range.start <= date && date <= range.end);
}
export function reportPeriodLabel(ranges: readonly BytedcliReportRange[]): string {
  return ranges.map(range => range.start === range.end ? range.start : `${range.start} ~ ${range.end}`).join(' / ');
}
export function reportCronWallTime(at: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const value = (kind: string) => parts.find(part => part.type === kind)?.value;
  return `${value('year')}-${value('month')}-${value('day')}T${value('hour')}:${value('minute')}`;
}
export function reportCron(raw: unknown, timezone: string): { expression: string; job: Cron } {
  if (typeof raw !== 'string' || raw.length > 256 || typeof timezone !== 'string' || timezone.length > 64) throw new Error('invalid_report_cron');
  const expression = raw.trim().replace(/\s+/g, ' '), parts = expression.split(' ');
  if (parts.length !== 5 || parts.some(part => !/^[\d*\-,/]+$/.test(part))) throw new Error('invalid_report_cron');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format();
    const job = new Cron(expression, { timezone, paused: true });
    if (!job.nextRun()) throw new Error('no_cron_occurrence');
    return { expression, job };
  } catch { throw new Error('invalid_report_cron'); }
}
export function latestReportCronSlot(expression: string, timezone: string, now: number): number | undefined {
  const { job } = reportCron(expression, timezone);
  // Croner strips milliseconds and searches strictly before its reference.
  return job.previousRuns(1, new Date(Math.floor(now / 1000) * 1000 + 1000))[0]?.getTime();
}
