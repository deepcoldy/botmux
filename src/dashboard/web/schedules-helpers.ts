import { Cron } from 'croner';
import { parseChineseCronStep } from '../../core/schedule-cron-step.js';
import { parseEnglishSchedule } from '../../core/schedule-english-nl.js';
import { nextCronAfter } from '../../utils/cron-time.js';

export type ScheduleRowBase = Record<string, any> & {
  id: string;
  name?: string;
  prompt?: string;
  schedule?: string;
  workingDir?: string;
  chatId?: string;
  chatIds?: string[];
  chatDisplayName?: string;
  larkAppId?: string;
  wecom?: { connectionId: string; taskId: string; timeZone: string; revision: string; lastRunId?: string };
  botName?: string;
  enabled?: boolean;
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: 'running' | 'ok' | 'error' | 'skipped' | 'deferred';
  lastError?: string;
  onceFinished?: boolean;
  disabledReason?: string;
  parsed?: { kind?: string; display?: string; runAt?: string; expr?: string; minutes?: number };
  model?: string;
  reasoningEffort?: string;
};

/** Keys used by the mixed list and its bot picker, never sent to Lark. */
export function scheduleBotKey(row: ScheduleRowBase): string | undefined {
  return row.wecom ? `wecom:${row.wecom.connectionId}` : row.larkAppId;
}

export type ScheduleStatusFilter = 'all' | 'enabled' | 'paused' | 'error';
export type ScheduleSortKey = 'next_run' | 'last_run' | 'name';

export interface ScheduleFilters {
  q: string;
  kind: string;
  enabledOnly: boolean;
  status?: ScheduleStatusFilter;
  botAppId?: string;
  sort?: ScheduleSortKey;
}

export interface ScheduleFilterResolvers {
  botName?: (larkAppId: string | undefined) => string | undefined;
  chatTitle?: (chatId: string, fallbackDisplayName?: string) => string | null | undefined;
}

const DURATION_UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function targetChatIdsOf(s: { chatIds?: unknown; chatId?: unknown }): string[] {
  const source = Array.isArray(s.chatIds) ? s.chatIds : [s.chatId];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Build a clean default copy name when cloning an existing schedule. */
export function cloneScheduleName(name: string | undefined, locale: 'zh' | 'en'): string {
  const base = (name ?? '').trim();
  const suffix = locale === 'en' ? '(Copy)' : '(副本)';
  if (!base) return suffix;
  return `${base} ${suffix}`;
}

/** True when a cloned one-shot schedule's absolute runAt timestamp is already in the past. */
export function isOnceScheduleExpired(
  row: ScheduleRowBase | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (row?.parsed?.kind !== 'once' || !row.parsed.runAt) return false;
  const runAtMs = Date.parse(row.parsed.runAt);
  return Number.isFinite(runAtMs) && runAtMs <= nowMs;
}

/** Reconcile selected target chats when switching execution bot in create/clone forms.
 *  Returns both the retained chatIds and the dropped ones so the UI can warn explicitly
 *  instead of silently discarding chats. */
export function reconcileBotSwitchChats(
  currentChatIds: readonly string[],
  allowedChatIds: ReadonlySet<string>,
): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const chatId of currentChatIds) {
    if (allowedChatIds.has(chatId)) kept.push(chatId);
    else dropped.push(chatId);
  }
  return { kept, dropped };
}

/** Filter and sort schedule rows using structured fields (name, prompt, bot, chat names,
 *  schedule rule, workingDir, model, error) instead of noisy JSON.stringify matching. */
export function filterSchedules<T extends ScheduleRowBase>(
  rows: T[],
  filters: ScheduleFilters,
  resolvers?: ScheduleFilterResolvers,
): T[] {
  const q = filters.q.trim().toLocaleLowerCase();
  const status: ScheduleStatusFilter = filters.status
    ?? (filters.enabledOnly ? 'enabled' : 'all');
  const sort: ScheduleSortKey = filters.sort ?? 'next_run';

  const filtered = rows
    .filter(s => !filters.kind || s.parsed?.kind === filters.kind)
    .filter(s => !filters.botAppId || scheduleBotKey(s) === filters.botAppId)
    .filter(s => {
      if (status === 'enabled') return Boolean(s.enabled);
      if (status === 'paused') return !s.enabled;
      if (status === 'error') return s.lastStatus === 'error';
      return true;
    })
    .filter(s => {
      if (!q) return true;
      const chatIds = targetChatIdsOf(s);
      const chatNames = chatIds.map(id => (
        (s.wecom ? undefined : resolvers?.chatTitle?.(id, s.chatId === id ? s.chatDisplayName : undefined))
        ?? (s.chatId === id ? s.chatDisplayName : undefined)
        ?? ''
      ));
      const haystackParts = [
        s.id,
        s.name,
        s.prompt,
        s.schedule,
        s.parsed?.display,
        s.workingDir,
        s.larkAppId,
        s.botName,
        s.wecom ? undefined : resolvers?.botName?.(s.larkAppId),
        s.model,
        s.lastError,
        s.topicTitle,
        ...chatIds,
        ...chatNames,
      ];
      return haystackParts.some(
        part => typeof part === 'string' && part.toLocaleLowerCase().includes(q),
      );
    });

  return filtered.sort((a, b) => {
    if (sort === 'name') {
      return (a.name ?? a.id).localeCompare(b.name ?? b.id, 'zh-CN');
    }
    if (sort === 'last_run') {
      const aL = a.lastRunAt ? Date.parse(a.lastRunAt) : -Infinity;
      const bL = b.lastRunAt ? Date.parse(b.lastRunAt) : -Infinity;
      if (aL !== bL) return bL - aL;
      return (a.name ?? a.id).localeCompare(b.name ?? b.id, 'zh-CN');
    }
    if (Boolean(a.enabled) !== Boolean(b.enabled)) return a.enabled ? -1 : 1;
    const aN = a.nextRunAt ? Date.parse(a.nextRunAt) : Infinity;
    const bN = b.nextRunAt ? Date.parse(b.nextRunAt) : Infinity;
    return aN - bN;
  });
}

/** Compact relative time formatter for next/last run timestamps on schedule rows. */
export function formatScheduleRelativeTime(
  iso?: string,
  nowMs: number = Date.now(),
  locale: 'zh' | 'en' = 'zh',
  direction: 'future' | 'past' = 'future',
): string {
  if (!iso) return '—';
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return '—';

  const diffMs = targetMs - nowMs;
  const absMs = Math.abs(diffMs);

  if (direction === 'future' && diffMs < -60_000) {
    return locale === 'en' ? 'overdue' : '已超时';
  }
  if (absMs < 60_000) {
    if (direction === 'past') return locale === 'en' ? '<1m ago' : '刚刚';
    return locale === 'en' ? 'in <1m' : '1 分钟内';
  }
  const minutes = Math.floor(absMs / 60_000);
  if (minutes < 60) {
    if (diffMs >= 0) return locale === 'en' ? `in ${minutes}m` : `${minutes} 分钟后`;
    return locale === 'en' ? `${minutes}m ago` : `${minutes} 分钟前`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    if (diffMs >= 0) return locale === 'en' ? `in ${hours}h` : `${hours} 小时后`;
    return locale === 'en' ? `${hours}h ago` : `${hours} 小时前`;
  }
  const days = Math.floor(hours / 24);
  if (diffMs >= 0) return locale === 'en' ? `in ${days}d` : `${days} 天后`;
  return locale === 'en' ? `${days}d ago` : `${days} 天前`;
}

/** Collapse whitespace for a clean 1–2 line prompt summary on the schedule list card. */
export function summarizeSchedulePrompt(prompt?: string, maxLength: number = 180): string {
  if (!prompt) return '';
  const collapsed = prompt.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const chars = Array.from(collapsed);
  if (chars.length <= maxLength) return collapsed;
  return `${chars.slice(0, maxLength).join('')}…`;
}

// ── P2-2: Visual Schedule Builder & Multi-Run Preview ────────────────────────

export type ScheduleBuilderMode = 'daily' | 'weekdays' | 'weekly' | 'interval' | 'once';

export interface ScheduleBuilderState {
  mode: ScheduleBuilderMode;
  /** HH:MM in 24h format */
  time: string;
  /** Cron weekdays: 1=Mon .. 6=Sat, 0=Sun */
  weekdays: number[];
  intervalValue: number;
  intervalUnit: 'm' | 'h' | 'd';
  /** Local datetime-local value: YYYY-MM-DDTHH:MM */
  onceDateTime: string;
  onceSource?: { dateTime: string; expression: string };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function defaultOnceDateTime(nowMs: number): string {
  const dt = new Date(nowMs + 3_600_000);
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}T${pad2(dt.getHours())}:00`;
}

function localOffsetString(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** Browser-local fields for an absolute instant, independent of its source offset. */
function localDateTimeString(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return `${String(local.getUTCFullYear()).padStart(4, '0')}-${pad2(local.getUTCMonth() + 1)}-${pad2(local.getUTCDate())}`
    + `T${pad2(local.getUTCHours())}:${pad2(local.getUTCMinutes())}`;
}

export function defaultScheduleBuilderState(nowMs: number = Date.now()): ScheduleBuilderState {
  return {
    mode: 'daily',
    time: '09:00',
    weekdays: [1, 3, 5],
    intervalValue: 30,
    intervalUnit: 'm',
    onceDateTime: defaultOnceDateTime(nowMs),
  };
}

export function buildExpressionFromVisual(state: ScheduleBuilderState): string {
  const [rawH = '9', rawM = '0'] = (state.time || '09:00').split(':');
  const h = Math.min(23, Math.max(0, Number.parseInt(rawH, 10) || 0));
  const m = Math.min(59, Math.max(0, Number.parseInt(rawM, 10) || 0));

  if (state.mode === 'daily') return `${m} ${h} * * *`;
  if (state.mode === 'weekdays') return `${m} ${h} * * 1-5`;
  if (state.mode === 'weekly') {
    const days = [...new Set(state.weekdays.filter(d => d >= 0 && d <= 6))]
      .sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b));
    const dayExpr = days.length > 0 ? days.join(',') : '1';
    return `${m} ${h} * * ${dayExpr}`;
  }
  if (state.mode === 'interval') {
    const value = Math.max(1, Math.floor(Number.isFinite(state.intervalValue) ? state.intervalValue : 30));
    return `every ${value}${state.intervalUnit}`;
  }
  const dtStr = state.onceDateTime.trim();
  if (!dtStr) return '';
  if (state.onceSource?.dateTime === dtStr) return state.onceSource.expression;
  const parsed = new Date(dtStr);
  if (Number.isNaN(parsed.getTime())) return dtStr;
  return `${dtStr}${localOffsetString(parsed)}`;
}

export function parseExpressionToVisual(
  expr: string,
  nowMs: number = Date.now(),
): ScheduleBuilderState | null {
  const s = expr.trim();
  if (!s) return null;
  const fallbackOnce = defaultOnceDateTime(nowMs);

  const intervalMatch = s.match(/^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (intervalMatch) {
    const val = Number.parseInt(intervalMatch[1]!, 10);
    const unit = intervalMatch[2]![0]!.toLowerCase() as 'm' | 'h' | 'd';
    if (val > 0) {
      return {
        mode: 'interval',
        time: '09:00',
        weekdays: [1, 3, 5],
        intervalValue: val,
        intervalUnit: unit,
        onceDateTime: fallbackOnce,
      };
    }
  }

  const parts = s.split(/\s+/);
  if (parts.length === 5 && parts[2] === '*' && parts[3] === '*') {
    const min = Number.parseInt(parts[0]!, 10);
    const hr = Number.parseInt(parts[1]!, 10);
    if (
      /^\d+$/.test(parts[0]!) && /^\d+$/.test(parts[1]!)
      && min >= 0 && min <= 59 && hr >= 0 && hr <= 23
    ) {
      const time = `${pad2(hr)}:${pad2(min)}`;
      const dow = parts[4]!;
      if (dow === '*') {
        return { mode: 'daily', time, weekdays: [1, 3, 5], intervalValue: 30, intervalUnit: 'm', onceDateTime: fallbackOnce };
      }
      if (dow === '1-5') {
        return { mode: 'weekdays', time, weekdays: [1, 2, 3, 4, 5], intervalValue: 30, intervalUnit: 'm', onceDateTime: fallbackOnce };
      }
      if (/^[0-7](,[0-7])*$/.test(dow)) {
        const weekdays = [...new Set(dow.split(',').map(d => Number.parseInt(d, 10) % 7))];
        return { mode: 'weekly', time, weekdays, intervalValue: 30, intervalUnit: 'm', onceDateTime: fallbackOnce };
      }
    }
  }

  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (isoMatch) {
    const sourceDateTime = `${isoMatch[1]}T${isoMatch[2]}`;
    const parsedAt = Date.parse(s);
    // The editor works in the browser's zone. Convert an existing instant before
    // editing it; otherwise changing 09:00 to 10:00 would also replace the source
    // offset with the browser offset and can move the instant by many hours.
    const onceDateTime = Number.isNaN(parsedAt) ? sourceDateTime : localDateTimeString(new Date(parsedAt));
    const onceSource = Number.isNaN(parsedAt)
      ? undefined
      : { dateTime: onceDateTime, expression: expr };
    return {
      mode: 'once',
      time: onceDateTime.slice(11),
      weekdays: [1, 3, 5],
      intervalValue: 30,
      intervalUnit: 'm',
      onceDateTime,
      onceSource,
    };
  }

  return null;
}

const CN_WEEKDAY_MAP: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0,
};

export function parseChineseTimeHM(s: string): { hour: number; minute: number } | null {
  const trimmed = s.trim();
  let m = trimmed.match(/^(\d{1,2})[:：](\d{2})$/);
  if (m) {
    const hour = Number.parseInt(m[1]!, 10);
    const minute = Number.parseInt(m[2]!, 10);
    return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 ? { hour, minute } : null;
  }
  m = trimmed.match(/^(\d{1,2})点(\d{1,2})分?$/);
  if (m) {
    const hour = Number.parseInt(m[1]!, 10);
    const minute = Number.parseInt(m[2]!, 10);
    return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 ? { hour, minute } : null;
  }
  m = trimmed.match(/^(\d{1,2})点$/);
  if (m) {
    const hour = Number.parseInt(m[1]!, 10);
    return hour >= 0 && hour <= 23 ? { hour, minute: 0 } : null;
  }
  return null;
}

export type ParsedChineseScheduleRule =
  | { kind: 'cron'; expr: string }
  | { kind: 'once_offset'; ms: number }
  | { kind: 'once_tomorrow'; hour: number; minute: number };

export function parseChineseScheduleRule(s: string): ParsedChineseScheduleRule | null {
  const input = s.trim();
  if (!input) return null;

  let m = input.match(/^(?:每个?工作日|工作日每[天日])\s*(.+)$/);
  if (m) {
    const t = parseChineseTimeHM(m[1]!);
    return t ? { kind: 'cron', expr: `${t.minute} ${t.hour} * * 1-5` } : null;
  }
  m = input.match(/^每[天日]\s*(.+)$/);
  if (m) {
    const t = parseChineseTimeHM(m[1]!);
    return t ? { kind: 'cron', expr: `${t.minute} ${t.hour} * * *` } : null;
  }
  m = input.match(/^每周([一二三四五六日天])\s*(.+)$/);
  if (m) {
    const dow = CN_WEEKDAY_MAP[m[1]!];
    const t = parseChineseTimeHM(m[2]!);
    return dow !== undefined && t ? { kind: 'cron', expr: `${t.minute} ${t.hour} * * ${dow}` } : null;
  }
  m = input.match(/^每月(\d{1,2})[号日]\s*(.+)$/);
  if (m) {
    const dom = Number.parseInt(m[1]!, 10);
    const t = parseChineseTimeHM(m[2]!);
    return dom >= 1 && dom <= 31 && t ? { kind: 'cron', expr: `${t.minute} ${t.hour} ${dom} * *` } : null;
  }
  const step = parseChineseCronStep(input);
  if (step && !step.rest) return { kind: 'cron', expr: step.expr };
  m = input.match(/^(\d+)\s*分钟后$/);
  if (m) {
    const n = Number.parseInt(m[1]!, 10);
    return { kind: 'once_offset', ms: n * 60_000 };
  }
  m = input.match(/^(\d+)\s*小时后$/);
  if (m) {
    const n = Number.parseInt(m[1]!, 10);
    return { kind: 'once_offset', ms: n * 3_600_000 };
  }
  m = input.match(/^明天\s*(.+)$/);
  if (m) {
    const t = parseChineseTimeHM(m[1]!);
    return t ? { kind: 'once_tomorrow', hour: t.hour, minute: t.minute } : null;
  }
  return null;
}

const WEEKDAY_TOKEN_MAP: Record<string, number> = {
  '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 0,
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const WEEKDAY_LABEL_ZH: Record<number, string> = {
  1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 0: '日',
};

const WEEKDAY_SHORT_EN: Record<number, string> = {
  1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat', 0: 'Sun',
};

const WEEKDAY_FULL_EN: Record<number, string> = {
  1: 'Monday', 2: 'Tuesday', 3: 'Wednesday', 4: 'Thursday', 5: 'Friday', 6: 'Saturday', 0: 'Sunday',
};

const MONTH_SHORT_EN = [
  '', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

function ordinalEn(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

function parseStrictIntInRange(token: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(token)) return null;
  const n = Number.parseInt(token, 10);
  return n >= min && n <= max ? n : null;
}

function parseWeekdayList(raw: string): number[] | null {
  const items = raw.split(',');
  const days = new Set<number>();
  for (const item of items) {
    const trimmed = item.trim().toLowerCase();
    if (!trimmed) return null;
    const rangeMatch = trimmed.match(/^([a-z0-9]+)-([a-z0-9]+)$/);
    if (rangeMatch) {
      const start = WEEKDAY_TOKEN_MAP[rangeMatch[1]!];
      const end = WEEKDAY_TOKEN_MAP[rangeMatch[2]!];
      if (start === undefined || end === undefined) return null;
      // Sunday is 0 at the start of SUN-SAT, but 7 at the end of MON-SUN / FRI-SUN.
      const startOrd = rangeMatch[1] === '7' ? 7 : start;
      let endOrd = rangeMatch[2] === '7' ? 7 : end;
      if (rangeMatch[2] === 'sun' && startOrd > 0) endOrd = 7;
      if (startOrd > endOrd) return null;
      for (let d = startOrd; d <= endOrd; d += 1) {
        days.add(d % 7);
      }
      continue;
    }
    const single = WEEKDAY_TOKEN_MAP[trimmed];
    if (single === undefined) return null;
    days.add(single);
  }
  if (days.size === 0) return null;
  return [...days].sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b));
}

function parseNumberListInRange(raw: string, min: number, max: number, maxItems: number): number[] | null {
  const parts = raw.split(',');
  if (parts.length === 0 || parts.length > maxItems) return null;
  const out: number[] = [];
  const seen = new Set<number>();
  for (const part of parts) {
    const val = parseStrictIntInRange(part.trim(), min, max);
    if (val === null) return null;
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function describeCronFields(parts: readonly string[], locale: 'zh' | 'en'): string | null {
  if (parts.length !== 5) return null;
  const [minPart, hourPart, domPart, monthPart, dowPart] = parts as [string, string, string, string, string];

  // Every minute / every N minutes: * * * * * or */N * * * *
  if (hourPart === '*' && domPart === '*' && monthPart === '*' && dowPart === '*') {
    if (minPart === '*') return locale === 'en' ? 'Every minute' : '每分钟';
    const stepMatch = minPart.match(/^\*\/(\d+)$/);
    if (stepMatch) {
      const step = Number.parseInt(stepMatch[1]!, 10);
      if (step < 1 || step > 60 || 60 % step !== 0) return null;
      if (step === 1) return locale === 'en' ? 'Every minute' : '每分钟';
      if (step === 60) return locale === 'en' ? 'Every hour' : '每小时';
      return locale === 'en' ? `Every ${step} minutes` : `每 ${step} 分钟`;
    }
    const fixedMin = parseStrictIntInRange(minPart, 0, 59);
    if (fixedMin !== null) {
      if (fixedMin === 0) return locale === 'en' ? 'Every hour' : '每小时';
      return locale === 'en' ? `Every hour at :${pad2(fixedMin)}` : `每小时第 ${pad2(fixedMin)} 分`;
    }
    return null;
  }

  // Every N hours: M */H * * *
  if (domPart === '*' && monthPart === '*' && dowPart === '*') {
    const hourStepMatch = hourPart.match(/^\*\/(\d+)$/);
    if (hourStepMatch) {
      const step = Number.parseInt(hourStepMatch[1]!, 10);
      const fixedMin = parseStrictIntInRange(minPart, 0, 59);
      if (fixedMin === null || step < 1 || step > 24 || 24 % step !== 0) return null;
      if (step === 1) {
        if (fixedMin === 0) return locale === 'en' ? 'Every hour' : '每小时';
        return locale === 'en' ? `Every hour at :${pad2(fixedMin)}` : `每小时第 ${pad2(fixedMin)} 分`;
      }
      if (fixedMin === 0) {
        return locale === 'en' ? `Every ${step} hours` : `每 ${step} 小时`;
      }
      return locale === 'en'
        ? `Every ${step} hours at :${pad2(fixedMin)}`
        : `每 ${step} 小时第 ${pad2(fixedMin)} 分`;
    }
  }

  // Fixed minute + single or multi-hour times (e.g. 0 9 * * * or 30 9,18 * * 1-5)
  const fixedMin = parseStrictIntInRange(minPart, 0, 59);
  if (fixedMin === null) return null;
  const hours = parseNumberListInRange(hourPart, 0, 23, 4);
  if (!hours) return null;
  const timeText = hours
    .map(h => `${pad2(h)}:${pad2(fixedMin)}`)
    .join(locale === 'en' ? ', ' : '、');

  // Daily / Weekdays / Weekends / Weekly
  if (domPart === '*' && monthPart === '*') {
    if (dowPart === '*') {
      return locale === 'en' ? `Daily at ${timeText}` : `每天 ${timeText}`;
    }
    const days = parseWeekdayList(dowPart);
    if (!days) return null;
    const key = days.join(',');
    if (key === '1,2,3,4,5,6,0') {
      return locale === 'en' ? `Daily at ${timeText}` : `每天 ${timeText}`;
    }
    if (key === '1,2,3,4,5') {
      return locale === 'en' ? `Weekdays at ${timeText}` : `工作日 ${timeText}`;
    }
    if (key === '6,0') {
      return locale === 'en' ? `Weekends at ${timeText}` : `周末 ${timeText}`;
    }
    if (days.length === 1) {
      const d = days[0]!;
      return locale === 'en'
        ? `Every ${WEEKDAY_FULL_EN[d]} at ${timeText}`
        : `每周${WEEKDAY_LABEL_ZH[d]} ${timeText}`;
    }
    return locale === 'en'
      ? `Every ${days.map(d => WEEKDAY_SHORT_EN[d]).join(', ')} at ${timeText}`
      : `每周${days.map(d => WEEKDAY_LABEL_ZH[d]).join('、')} ${timeText}`;
  }

  // Monthly on specific day(s) of month
  if (monthPart === '*' && dowPart === '*') {
    const doms = parseNumberListInRange(domPart, 1, 31, 4);
    if (!doms) return null;
    if (doms.length === 1) {
      const dom = doms[0]!;
      return locale === 'en'
        ? `Monthly on the ${ordinalEn(dom)} at ${timeText}`
        : `每月 ${dom} 号 ${timeText}`;
    }
    return locale === 'en'
      ? `Monthly on days ${doms.join(', ')} at ${timeText}`
      : `每月 ${doms.join('、')} 号 ${timeText}`;
  }

  // Yearly on a fixed month and day
  if (dowPart === '*') {
    const month = parseStrictIntInRange(monthPart, 1, 12);
    const dom = parseStrictIntInRange(domPart, 1, 31);
    if (month !== null && dom !== null) {
      return locale === 'en'
        ? `Yearly on ${MONTH_SHORT_EN[month]} ${dom} at ${timeText}`
        : `每年 ${month} 月 ${dom} 日 ${timeText}`;
    }
  }

  return null;
}

/** Zero-dependency human-readable summary for common 5-field cron expressions,
 *  `every N(m|h|d)` intervals, and standard Chinese/English recurring rules.
 *  Returns null for unrecognized or overly complex expressions. */
export function describeScheduleRule(
  expr: string | null | undefined,
  locale: 'zh' | 'en' = 'zh',
): string | null {
  if (typeof expr !== 'string') return null;
  const s = expr.trim();
  if (!s) return null;

  // Interval: every N(m|h|d)
  const intervalMatch = s.match(/^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (intervalMatch) {
    const val = Number.parseInt(intervalMatch[1]!, 10);
    if (!Number.isSafeInteger(val) || val <= 0) return null;
    const unit = intervalMatch[2]![0]!.toLowerCase() as 'm' | 'h' | 'd';
    if (locale === 'en') {
      if (unit === 'm') return val === 1 ? 'Every minute' : `Every ${val} minutes`;
      if (unit === 'h') return val === 1 ? 'Every hour' : `Every ${val} hours`;
      return val === 1 ? 'Every day' : `Every ${val} days`;
    }
    if (unit === 'm') return `每 ${val} 分钟`;
    if (unit === 'h') return `每 ${val} 小时`;
    return `每 ${val} 天`;
  }

  // Standard 5-field cron
  const parts = s.split(/\s+/);
  if (parts.length === 5 && parts.every(p => /^[\d*\-,/a-zA-Z]+$/.test(p))) {
    return describeCronFields(parts, locale);
  }

  // Chinese recurring rules -> normalize to cron and summarize in target locale
  const cn = parseChineseScheduleRule(s);
  if (cn?.kind === 'cron') {
    return describeCronFields(cn.expr.split(/\s+/), locale);
  }

  // English recurring rules -> normalize to cron and summarize in target locale
  const en = parseEnglishSchedule(s);
  if (en && !en.rest && en.kind === 'cron') {
    return describeCronFields(en.expr.split(/\s+/), locale);
  }

  return null;
}

/** Preview the next N upcoming execution timestamps (ISO strings) for cron, interval,
 *  one-shot, explicit-zone ISO dates, and common Chinese schedule phrases. */
export function previewNextScheduleRuns(
  input: string,
  count: number = 5,
  timeZone?: string,
  nowMs: number = Date.now(),
  hasExplicitInstant?: (raw: string) => boolean,
): string[] {
  const s = input.trim();
  if (!s || count <= 0) return [];

  const runCron = (expr: string): string[] => {
    try {
      const cron = new Cron(expr, timeZone ? { timezone: timeZone } : undefined);
      const out: string[] = [];
      let cursor = nowMs;
      for (let i = 0; i < count; i++) {
        const next = nextCronAfter(cron, cursor);
        if (!next) break;
        out.push(next.toISOString());
        cursor = next.getTime();
      }
      return out;
    } catch {
      return [];
    }
  };

  // 5-field cron
  const parts = s.split(/\s+/);
  if (parts.length === 5 && parts.every(p => /^[\d*\-,/]+$/.test(p))) {
    return runCron(s);
  }

  // every N(m|h|d)
  let m = s.match(/^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (m) {
    const val = Number.parseInt(m[1]!, 10);
    const stepMs = val * (DURATION_UNIT_MS[m[2]![0]!.toLowerCase()] ?? 60_000);
    if (!Number.isFinite(stepMs) || stepMs <= 0) return [];
    const out: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const dt = new Date(nowMs + stepMs * (i + 1));
      if (Number.isNaN(dt.getTime())) break;
      out.push(dt.toISOString());
    }
    return out;
  }

  // N(m|h|d) one-shot
  m = s.match(/^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (m) {
    const ms = Number.parseInt(m[1]!, 10) * (DURATION_UNIT_MS[m[2]![0]!.toLowerCase()] ?? 60_000);
    if (!Number.isFinite(ms) || ms <= 0) return [];
    const dt = new Date(nowMs + ms);
    return Number.isNaN(dt.getTime()) ? [] : [dt.toISOString()];
  }

  // Explicit-zone date/time
  if (/^\d{4}-\d{2}-\d{2}(T| |$)/.test(s)) {
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime()) && (!hasExplicitInstant || hasExplicitInstant(s))) {
      return [dt.toISOString()];
    }
    return [];
  }

  // Common Chinese rules (shared parser with checkSchedule, including H点 / H点M分)
  const cn = parseChineseScheduleRule(s);
  if (cn) {
    if (cn.kind === 'cron') return runCron(cn.expr);
    if (cn.kind === 'once_offset') {
      // Preserve the existing empty preview for immediate zero-offset one-shots;
      // form validation accepts them like the Lark scheduler and the 0m/0h forms.
      if (cn.ms <= 0) return [];
      const dt = new Date(nowMs + cn.ms);
      return Number.isNaN(dt.getTime()) ? [] : [dt.toISOString()];
    }
    return [];
  }

  // Common English natural-language rules
  const en = parseEnglishSchedule(s, nowMs);
  if (en && !en.rest) {
    if (en.kind === 'cron') return runCron(en.expr);
    if (en.kind === 'once_offset') {
      const dt = new Date(nowMs + en.ms);
      return Number.isNaN(dt.getTime()) ? [] : [dt.toISOString()];
    }
  }

  return [];
}

// ── P2-3: Batch Operations Helper ────────────────────────────────────────────

export interface BatchOperationOutcome {
  confirmed: number;
  rejected: number;
  unconfirmed: number;
}

export function summarizeBatchOutcome(
  results: readonly { kind: 'confirmed' | 'rejected' | 'unconfirmed' }[],
): BatchOperationOutcome {
  let confirmed = 0;
  let rejected = 0;
  let unconfirmed = 0;
  for (const r of results) {
    if (r.kind === 'confirmed') confirmed += 1;
    else if (r.kind === 'rejected') rejected += 1;
    else unconfirmed += 1;
  }
  return { confirmed, rejected, unconfirmed };
}

export interface SelectedSchedulePartition {
  visibleSelectedIds: string[];
  hiddenSelectedIds: string[];
  visibleSelectedCount: number;
  hiddenSelectedCount: number;
  totalSelectedCount: number;
}

/** Partition current selection keys into currently visible vs hidden (filtered-out)
 *  items so batch UI can warn explicitly and offer one-click trimming. */
export function partitionSelectedSchedules(
  selectedIds: ReadonlySet<string>,
  visibleIds: Iterable<string>,
): SelectedSchedulePartition {
  const visibleSet = new Set(visibleIds);
  const visibleSelectedIds: string[] = [];
  const hiddenSelectedIds: string[] = [];
  for (const id of selectedIds) {
    if (visibleSet.has(id)) visibleSelectedIds.push(id);
    else hiddenSelectedIds.push(id);
  }
  return {
    visibleSelectedIds,
    hiddenSelectedIds,
    visibleSelectedCount: visibleSelectedIds.length,
    hiddenSelectedCount: hiddenSelectedIds.length,
    totalSelectedCount: selectedIds.size,
  };
}

export type BatchRunSkipReason = 'running' | 'once_finished' | 'delivery_uncertain';

export interface BatchRunnablePartition<T extends ScheduleRowBase> {
  runnable: T[];
  skipped: Array<{ schedule: T; reason: BatchRunSkipReason }>;
}

/** True when a one-shot schedule has already completed or expired on a gateway
 *  and must not be re-triggered by batch run actions. */
export function isScheduleOnceFinished(
  row: ScheduleRowBase | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (row?.parsed?.kind !== 'once') return false;
  if (row.onceFinished === true) return true;
  if (row.disabledReason === 'once_completed') return true;
  if (row.wecom && isOnceScheduleExpired(row, nowMs)) return true;
  if (row.enabled === false && Boolean(row.lastRunAt) && row.lastStatus === 'ok') return true;
  return false;
}

/** Split selected schedules into batch-runnable items and skipped items
 *  (running, completed one-shot, or delivery-uncertain rows requiring explicit
 *  per-row confirmation). */
export function filterBatchRunnableSchedules<T extends ScheduleRowBase>(
  schedules: readonly T[],
  nowMs: number = Date.now(),
): BatchRunnablePartition<T> {
  const runnable: T[] = [];
  const skipped: Array<{ schedule: T; reason: BatchRunSkipReason }> = [];
  for (const schedule of schedules) {
    if (schedule.lastStatus === 'running') {
      skipped.push({ schedule, reason: 'running' });
      continue;
    }
    if (
      schedule.lastError === 'wecom_schedule_delivery_uncertain'
      || schedule.lastError === 'delivery_uncertain'
    ) {
      skipped.push({ schedule, reason: 'delivery_uncertain' });
      continue;
    }
    if (isScheduleOnceFinished(schedule, nowMs)) {
      skipped.push({ schedule, reason: 'once_finished' });
      continue;
    }
    runnable.push(schedule);
  }
  return { runnable, skipped };
}

/** Execute async work over items with a bounded concurrency limit while
 *  preserving input order in the returned array. */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const maxWorkers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function next(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]!, index);
    }
  }

  await Promise.all(Array.from({ length: maxWorkers }, () => next()));
  return results;
}

// ── Clone forward-execution config mapping ───────────────────────────────────

export type CloneForwardLossKey = 'repeat' | 'untilDone' | 'notify' | 'workingDir' | 'followActive';

export interface CloneForwardSource {
  larkAppId?: string;
  workingDir?: string;
  /** Runtime `completed` is history and must never be copied; only finite `times` is config. */
  repeat?: { times?: number | null; completed?: number } | null;
  untilDone?: unknown;
  notify?: unknown;
  followActive?: boolean;
}

export interface CloneForwardTarget {
  larkAppId: string;
  executionPosition: string;
}

export interface CloneForwardPlan {
  /** Settings the create chain cannot carry (or that only survive under the
   *  current bot/position choice); the UI must get an explicit confirm. */
  loss: CloneForwardLossKey[];
  /** Custom working directory carried through the existing POST DTO. */
  workingDir?: string;
  /** Dynamic topic follow carried through the existing POST DTO (topic only). */
  followActive?: boolean;
}

/**
 * Map a clone source's forward-execution settings onto what the dashboard
 * create chain can preserve. `repeat`/`untilDone`/`notify` are not accepted by
 * POST /api/schedules yet, so they are reported as losses for an explicit
 * confirmation instead of silently producing a semantically different copy.
 * `workingDir` and `followActive` are already in the create DTO but only carry
 * when the clone keeps the same bot / a topic execution position.
 */
export function planCloneForwardConfig(
  source: CloneForwardSource | Record<string, unknown> | null | undefined,
  target: CloneForwardTarget,
): CloneForwardPlan {
  if (!source) return { loss: [] };
  // Dashboard rows are loose Record<string, any> shapes; narrow to the fields
  // this mapping reads.
  const s = source as CloneForwardSource;
  const loss: CloneForwardLossKey[] = [];

  if (s.repeat && typeof s.repeat.times === 'number' && s.repeat.times > 0) {
    loss.push('repeat');
  }
  if (s.untilDone) loss.push('untilDone');
  if (Array.isArray(s.notify) ? s.notify.length > 0 : Boolean(s.notify)) {
    loss.push('notify');
  }

  const customWorkingDir = typeof s.workingDir === 'string' ? s.workingDir.trim() : '';
  const sameBot = !s.larkAppId || !target.larkAppId || s.larkAppId === target.larkAppId;
  if (customWorkingDir && !sameBot) loss.push('workingDir');

  const keepsTopic = target.executionPosition === 'topic';
  if (s.followActive === true && !keepsTopic) loss.push('followActive');

  const plan: CloneForwardPlan = { loss };
  if (customWorkingDir && sameBot) plan.workingDir = customWorkingDir;
  if (s.followActive === true && keepsTopic) plan.followActive = true;
  return plan;
}
