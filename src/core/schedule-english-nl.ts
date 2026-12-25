/**
 * Pure English natural-language schedule parser shared between the scheduler
 * backend (`src/core/scheduler.ts`) and the Dashboard schedule form
 * (`src/dashboard/web/schedules-page.tsx`, `schedules-helpers.ts`).
 *
 * Keeps client-side validation/preview and server-side parsing in lockstep
 * without pulling any Node-only imports into browser bundles.
 */

const EN_WEEKDAY_MAP: Record<string, { dow: number; label: string }> = {
  mon: { dow: 1, label: 'Monday' },
  monday: { dow: 1, label: 'Monday' },
  tue: { dow: 2, label: 'Tuesday' },
  tues: { dow: 2, label: 'Tuesday' },
  tuesday: { dow: 2, label: 'Tuesday' },
  wed: { dow: 3, label: 'Wednesday' },
  wednesday: { dow: 3, label: 'Wednesday' },
  thu: { dow: 4, label: 'Thursday' },
  thur: { dow: 4, label: 'Thursday' },
  thurs: { dow: 4, label: 'Thursday' },
  thursday: { dow: 4, label: 'Thursday' },
  fri: { dow: 5, label: 'Friday' },
  friday: { dow: 5, label: 'Friday' },
  sat: { dow: 6, label: 'Saturday' },
  saturday: { dow: 6, label: 'Saturday' },
  sun: { dow: 0, label: 'Sunday' },
  sunday: { dow: 0, label: 'Sunday' },
};

const EN_UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export type EnglishScheduleMatch =
  | { kind: 'cron'; expr: string; display: string; rest: string }
  | { kind: 'once_offset'; ms: number; display: string; rest: string }
  | { kind: 'once_tomorrow'; hour: number; minute: number; display: string; rest: string };

function fmtHM(hour: number, minute: number): string {
  return `${hour}:${String(minute).padStart(2, '0')}`;
}

/**
 * Parse an English time-of-day expression at the start of `s`:
 *   - 12-hour: `9am`, `9:30 am`, `12:00pm`, `5 pm`
 *   - 24-hour: `9:00`, `09:30`, `17:50`, `0:00`, `23:59`
 */
export function parseEnglishTimeHM(
  input: string,
): { hour: number; minute: number; rest: string } | null {
  const s = input.trim();

  // If a meridiem (am/pm) is attached, enforce 12-hour clock bounds (1-12) so
  // invalid strings like "13:00 pm" or "0:00 am" do not fall through to 24h.
  let m = s.match(/^(\d{1,2}):(\d{2})\s*(am|pm)(?=\s|$)(.*)$/is);
  if (m) {
    const rawHour = Number.parseInt(m[1]!, 10);
    const minute = Number.parseInt(m[2]!, 10);
    if (rawHour < 1 || rawHour > 12 || minute > 59) return null;
    const isPm = m[3]!.toLowerCase() === 'pm';
    const hour = (rawHour % 12) + (isPm ? 12 : 0);
    return { hour, minute, rest: m[4]!.trim() };
  }

  m = s.match(/^(\d{1,2})\s*(am|pm)(?=\s|$)(.*)$/is);
  if (m) {
    const rawHour = Number.parseInt(m[1]!, 10);
    if (rawHour < 1 || rawHour > 12) return null;
    const isPm = m[2]!.toLowerCase() === 'pm';
    const hour = (rawHour % 12) + (isPm ? 12 : 0);
    return { hour, minute: 0, rest: m[3]!.trim() };
  }

  m = s.match(/^(\d{1,2}):(\d{2})(?=\s|$)(.*)$/s);
  if (m) {
    const hour = Number.parseInt(m[1]!, 10);
    const minute = Number.parseInt(m[2]!, 10);
    if (hour > 23 || minute > 59) return null;
    return { hour, minute, rest: m[3]!.trim() };
  }

  return null;
}

/**
 * Parse common English natural-language schedule expressions:
 *   - `every day at 9:00`, `daily at 09:30`, `daily 9:00`, `daily at 9am`
 *   - `weekdays at 9:00`, `every weekday at 09:00`, `workdays 9:00`
 *   - `every monday at 9:00`, `every mon 9:00`, `mondays at 9:00`, `weekly on friday at 17:00`
 *   - `monthly on 1 at 9:00`, `every month on the 15th at 10:00`
 *   - `every hour`, `hourly`, `every minute`
 *   - `in 30 minutes`, `in 2 hours`, `in 1 day`, `in an hour`
 *   - `tomorrow at 9:00`, `tomorrow 09:30`
 */
export function parseEnglishSchedule(
  input: string,
  nowMs: number = Date.now(),
): EnglishScheduleMatch | null {
  const s = input.trim();
  if (!s) return null;

  // Weekdays (Mon-Fri)
  let m = s.match(/^(?:every\s+(?:week\s*day|work\s*day)|weekdays|workdays)\s+(?:at\s+)?(.+)$/is);
  if (m) {
    const t = parseEnglishTimeHM(m[1]!);
    if (t) {
      return {
        kind: 'cron',
        expr: `${t.minute} ${t.hour} * * 1-5`,
        display: `weekdays ${fmtHM(t.hour, t.minute)}`,
        rest: t.rest,
      };
    }
  }

  // Daily
  m = s.match(/^(?:every\s+day|daily)\s+(?:at\s+)?(.+)$/is);
  if (m) {
    const t = parseEnglishTimeHM(m[1]!);
    if (t) {
      return {
        kind: 'cron',
        expr: `${t.minute} ${t.hour} * * *`,
        display: `daily ${fmtHM(t.hour, t.minute)}`,
        rest: t.rest,
      };
    }
  }

  // Weekly on a specific weekday
  m = s.match(
    /^(?:every\s+|weekly\s+(?:on\s+)?)(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\s+(?:at\s+)?(.+)$/is,
  );
  if (!m) {
    m = s.match(
      /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday)s\s+(?:at\s+)?(.+)$/is,
    );
  }
  if (m) {
    const day = EN_WEEKDAY_MAP[m[1]!.toLowerCase()];
    const t = parseEnglishTimeHM(m[2]!);
    if (day && t) {
      return {
        kind: 'cron',
        expr: `${t.minute} ${t.hour} * * ${day.dow}`,
        display: `every ${day.label} ${fmtHM(t.hour, t.minute)}`,
        rest: t.rest,
      };
    }
  }

  // Monthly on day of month
  m = s.match(
    /^(?:every\s+month|monthly)\s+(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:at\s+)?(.+)$/is,
  );
  if (m) {
    const dom = Number.parseInt(m[1]!, 10);
    const t = parseEnglishTimeHM(m[2]!);
    if (dom >= 1 && dom <= 31 && t) {
      return {
        kind: 'cron',
        expr: `${t.minute} ${t.hour} ${dom} * *`,
        display: `monthly on ${dom} ${fmtHM(t.hour, t.minute)}`,
        rest: t.rest,
      };
    }
  }

  // Hourly / every minute (without numeric step)
  m = s.match(/^(?:every\s+hour|hourly)(?:\s+(.*))?$/is);
  if (m) {
    return { kind: 'cron', expr: '0 * * * *', display: 'every hour', rest: (m[1] ?? '').trim() };
  }

  m = s.match(/^every\s+minute(?:\s+(.*))?$/is);
  if (m) {
    return { kind: 'cron', expr: '* * * * *', display: 'every minute', rest: (m[1] ?? '').trim() };
  }

  // One-shot relative offset: "in 30 minutes", "in 2 hours", "in 1 day", "in 30m"
  m = s.match(/^in\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)(?:\s+(.*))?$/is);
  if (m) {
    const n = Number.parseInt(m[1]!, 10);
    const unitKey = m[2]![0]!.toLowerCase();
    const ms = n * (EN_UNIT_MS[unitKey] ?? 0);
    if (n > 0 && Number.isFinite(ms) && !Number.isNaN(new Date(nowMs + ms).getTime())) {
      return { kind: 'once_offset', ms, display: `in ${n}${unitKey}`, rest: (m[3] ?? '').trim() };
    }
    return null;
  }

  // One-shot singular article: "in a minute", "in an hour", "in a day"
  m = s.match(/^in\s+an?\s+(minute|hour|day)(?:\s+(.*))?$/is);
  if (m) {
    const unitKey = m[1]![0]!.toLowerCase();
    const ms = EN_UNIT_MS[unitKey] ?? 0;
    if (ms > 0) {
      return { kind: 'once_offset', ms, display: `in 1${unitKey}`, rest: (m[2] ?? '').trim() };
    }
  }

  // Tomorrow at HH:MM
  m = s.match(/^tomorrow\s+(?:at\s+)?(.+)$/is);
  if (m) {
    const t = parseEnglishTimeHM(m[1]!);
    if (t) {
      return {
        kind: 'once_tomorrow',
        hour: t.hour,
        minute: t.minute,
        display: `tomorrow ${fmtHM(t.hour, t.minute)}`,
        rest: t.rest,
      };
    }
  }

  return null;
}
