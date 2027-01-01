import { scheduleSupportDetails, type ScheduleSupportInput } from '../core/schedule-followup.js';
/**
 * Schedule card model (PR1) — pure projection of `ScheduleCardTaskInput` (a
 * minimal task shape mirroring fields from `ScheduledTask`, redeclared here
 * so the model does NOT depend on `ScheduledTask` / `scheduler.ts` /
 * `dashboard-ipc-server.ts` runtime modules) into list-card and detail-card
 * DTOs.
 *
 * Allowed imports:
 *  - `import type { ParsedSchedule } from '../types.js'` (type-only, erasable)
 *  - `import { Cron } from 'croner'` (third-party, already a runtime dep —
 *     used purely for time math on cron expressions; no IO is invoked)
 *  - `nextCronAfter` from `../utils/cron-time.js` (shared clock-change handling)
 *  - `import type { ... } from './card-model-types.js'`
 *
 * Forbidden: scheduler.ts (ONESHOT_GRACE, tick), schedule-store, dashboard-*.
 */

import { Cron } from 'croner';
import type { ParsedSchedule } from '../types.js';
import { nextCronAfter } from '../utils/cron-time.js';
import { scheduleTimeZone } from '../utils/timezone.js';
import type {
  ButtonState,
  PaginationParams,
  StatusDot,
} from './card-model-types.js';

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PROMPT_TRUNCATE = 200;
const DEFAULT_NEXT_RUNS_COUNT = 5;

/** Minimal task input — self-contained so PR1 model does not pull in `ScheduledTask`. */
export interface ScheduleCardTaskInput extends ScheduleSupportInput {
  id: string;
  name: string;
  prompt?: string;
  parsed: ParsedSchedule;
  enabled: boolean;
  deliver?: ScheduleDelivery;
  larkAppId?: string;
  /** Human bot label (e.g. `zkd-claude-bot`). Optional — when present the
   *  global-scope card row prefixes the row with it so the user can tell
   *  which bot owns the schedule. Falls back to a `larkAppId` short suffix
   *  when missing. */
  botName?: string;
  chatId?: string;
  /** Effective target chats as projected by the daemon (single-chat tasks omit
   *  the array). The dedicated-task position is limited to one group. */
  chatIds?: readonly string[];
  rootMessageId?: string;
  scope?: 'thread' | 'chat';
  executionPosition?: 'top-level' | 'topic' | 'new-topic' | 'task';
  topicTitle?: string;
  /** ISO of the next scheduled run (precomputed by caller). */
  nextRunAt?: string;
  /** ISO of the last completed run. */
  lastRunAt?: string;
  lastStatus?: 'running' | 'ok' | 'error' | 'skipped';
  /** Repeat counter shape mirrors `ScheduledTask.repeat` (`src/types.ts:212`):
   *  `times === null` ⇒ forever; finite `times` ⇒ auto-removes after N runs.
   *  `completed` counts how many runs have fired. */
  repeat?: { times: number | null; completed: number };
  /** Silent fires (no start banner, model decides whether to send). A fresh
   *  topic is materialized lazily by the first botmux send. */
  silent?: boolean;
}

export interface NormalizedScheduleCardTasks {
  tasks: ScheduleCardTaskInput[];
  /** Rows rejected by runtime validation. Callers must surface partial data
   *  explicitly instead of presenting the remaining rows as a complete list. */
  droppedCount: number;
}

function isScheduleRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeScheduleString(raw: unknown, fallback = ''): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'boolean') return String(raw);
  return fallback;
}

/** Runtime boundary for daemon/aggregator rows. In particular, interval math
 *  requires a finite positive numeric step; a truthy string must never reach
 *  `computeNextNRuns` and become an Invalid Date. */
export function normalizeScheduleCardTaskInput(item: unknown): ScheduleCardTaskInput | undefined {
  if (!isScheduleRecord(item)) return undefined;
  if (typeof item.id !== 'string' || item.id.length === 0) return undefined;
  if (typeof item.enabled !== 'boolean') return undefined;
  if (!isScheduleRecord(item.parsed)) return undefined;
  const kind = item.parsed.kind;
  if (kind !== 'cron' && kind !== 'interval' && kind !== 'once') return undefined;
  const rawParsed = item.parsed;
  if (kind === 'interval') {
    const minutes = rawParsed.minutes;
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return undefined;
    const stepMs = minutes * 60_000;
    if (!Number.isFinite(stepMs) || stepMs <= 0) return undefined;
  }
  if (kind === 'cron' && rawParsed.expr !== undefined && typeof rawParsed.expr !== 'string') return undefined;
  if (kind === 'once' && rawParsed.runAt !== undefined && typeof rawParsed.runAt !== 'string') return undefined;
  if (item.rootMessageId !== undefined && item.rootMessageId !== null && typeof item.rootMessageId !== 'string') return undefined;
  if (item.scope !== undefined && item.scope !== 'thread' && item.scope !== 'chat') return undefined;
  if (item.deliver !== undefined && item.deliver !== 'origin' && item.deliver !== 'local' && item.deliver !== 'new-topic') return undefined;
  if (
    item.executionPosition !== undefined
    && item.executionPosition !== 'top-level'
    && item.executionPosition !== 'topic'
    && item.executionPosition !== 'new-topic'
    && item.executionPosition !== 'task'
  ) return undefined;
  if (
    item.chatIds !== undefined
    && item.chatIds !== null
    && (!Array.isArray(item.chatIds) || item.chatIds.some(id => typeof id !== 'string'))
  ) return undefined;
  const needsCopy =
    typeof item.name !== 'string'
    || typeof item.enabled !== 'boolean'
    || (item.prompt !== undefined && typeof item.prompt !== 'string')
    || typeof rawParsed.display !== 'string'
    || item.rootMessageId === null
    || item.chatIds === null;
  if (!needsCopy) return item as unknown as ScheduleCardTaskInput;
  return {
    ...(item as unknown as ScheduleCardTaskInput),
    name: safeScheduleString(item.name),
    enabled: Boolean(item.enabled),
    prompt: item.prompt === undefined ? undefined : safeScheduleString(item.prompt),
    parsed: {
      ...(rawParsed as unknown as ScheduleCardTaskInput['parsed']),
      display: safeScheduleString(rawParsed.display),
    },
    ...(item.rootMessageId === null ? { rootMessageId: undefined } : {}),
    ...(item.chatIds === null ? { chatIds: undefined } : {}),
  };
}

export function normalizeScheduleCardTaskList(tasks: unknown): NormalizedScheduleCardTasks {
  if (!Array.isArray(tasks)) return { tasks: [], droppedCount: 0 };
  const out: ScheduleCardTaskInput[] = [];
  let droppedCount = 0;
  for (const item of tasks) {
    const normalized = normalizeScheduleCardTaskInput(item);
    if (normalized) out.push(normalized);
    else droppedCount += 1;
  }
  return { tasks: out, droppedCount };
}

export type ScheduleKind = ParsedSchedule['kind'];
export type ScheduleDelivery = 'origin' | 'local' | 'new-topic';
export type ScheduleExecutionPlacement = 'chat' | 'thread' | 'new-topic' | 'task' | 'local';
export type ScheduleKindChip = ScheduleKind | 'all';

export interface ScheduleFilterQuery extends PaginationParams {
  /** Case-insensitive substring match against name + prompt. */
  search?: string;
  kind?: ScheduleKindChip;
  enabledOnly?: boolean;
}

export interface RowRenderContext {
  /** Epoch ms — required so relative-time outputs are deterministic. */
  nowMs: number;
  /** IANA timezone for cron next-run math; defaults to the host's local zone (scheduleTimeZone()). */
  timezone?: string;
  /** Cap prompt length in detail DTO; defaults to 200. */
  promptTruncateAt?: number;
  /** How many next-runs to precompute for detail. Defaults to 5. */
  nextRunsCount?: number;
}

/** Per-button availability for the 3 schedule actions. */
export interface ScheduleActionMatrix {
  runNow: ButtonState;
  pause: ButtonState;
  resume: ButtonState;
}

export interface ScheduleRowDto {
  id: string;
  name: string;
  /** parsed.display passthrough. */
  displayExpr: string;
  kind: ScheduleKind;
  enabled: boolean;
  /** Human relative form: 'in Xm' / 'overdue' / '—'. */
  nextRunRelative: string;
  /** Human relative form: 'Xm ago' / '—'. */
  lastRunRelative: string;
  /** Semantic flag — renderer decides whether to draw a glyph. */
  errorIndicator: boolean;
  /** Semantic dot, useful for list-row decoration. */
  dot: StatusDot;
  /** Passthrough of `ScheduledTask.repeat` so the row can render `n/N` or `n/∞`. */
  repeat?: { times: number | null; completed: number };
  actions: ScheduleActionMatrix;
  raw: ScheduleCardTaskInput;
}

export interface ScheduleDetailDto {
  support?: ReturnType<typeof scheduleSupportDetails>;
  id: string;
  name: string;
  enabled: boolean;
  kind: ScheduleKind;
  displayExpr: string;
  deliver: ScheduleDelivery;
  executionPlacement: ScheduleExecutionPlacement;
  prompt?: string;
  /** True when prompt was longer than promptTruncateAt and got cut. */
  promptTruncated: boolean;
  chatId?: string;
  larkAppId?: string;
  /** Precomputed list of N upcoming runs (ISO strings, strictly increasing). */
  nextRuns: string[];
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: 'running' | 'ok' | 'error' | 'skipped';
  errorIndicator: boolean;
  /** Passthrough of `ScheduledTask.repeat`. */
  repeat?: { times: number | null; completed: number };
  actions: ScheduleActionMatrix;
  raw: ScheduleCardTaskInput;
}

function statusDotFor(task: ScheduleCardTaskInput): StatusDot {
  if (!task.enabled) {
    return { tone: 'neutral', pulse: false, label: 'schedules.status.paused' };
  }
  if (task.lastStatus === 'error') {
    return { tone: 'danger', pulse: false, label: 'schedules.status.lastError' };
  }
  return { tone: 'success', pulse: false, label: 'schedules.status.active' };
}

function formatNextRun(nextRunAt: string | undefined, nowMs: number): string {
  if (!nextRunAt) return '—';
  const ms = Date.parse(nextRunAt);
  if (!Number.isFinite(ms)) return '—';
  const diff = ms - nowMs;
  if (diff < 0) return 'overdue';
  const min = Math.floor(diff / 60_000);
  if (min < 1) return 'in <1m';
  if (min < 60) return `in ${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `in ${hr}h`;
  return `in ${Math.floor(hr / 24)}d`;
}

function formatLastRun(lastRunAt: string | undefined, nowMs: number): string {
  if (!lastRunAt) return '—';
  const ms = Date.parse(lastRunAt);
  if (!Number.isFinite(ms)) return '—';
  const diff = nowMs - ms;
  if (diff < 0) return '—';
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '<1m ago';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/** Compute UI availability for the 3 schedule action buttons (pure). */
export function computeButtonAvailability(task: ScheduleCardTaskInput): ScheduleActionMatrix {
  const runNow = task.lastStatus === 'running'
    ? { enabled: false, reasonKey: 'schedules.action.run.alreadyRunning' }
    : { enabled: true };
  if (task.enabled) {
    return {
      runNow,
      pause: { enabled: true },
      resume: { enabled: false, reasonKey: 'schedules.action.resume.alreadyEnabled' },
    };
  }
  return {
    runNow,
    pause: { enabled: false, reasonKey: 'schedules.action.pause.alreadyPaused' },
    resume: { enabled: true },
  };
}

export function normalizeScheduleDelivery(deliver: ScheduleCardTaskInput['deliver']): ScheduleDelivery {
  return deliver === 'new-topic' || deliver === 'local' ? deliver : 'origin';
}

/** Resolve the user-facing execution position from the captured session anchor. */
export function resolveScheduleExecutionPlacement(
  task: Pick<ScheduleCardTaskInput, 'deliver' | 'scope' | 'rootMessageId' | 'executionPosition'>,
): ScheduleExecutionPlacement {
  if (task.deliver === 'local') return 'local';
  if (task.executionPosition === 'new-topic' || (!task.executionPosition && task.deliver === 'new-topic')) return 'new-topic';
  // A dedicated per-task topic: before its first fire there is no root yet
  // ('task' placement); once the root is written back it is an ordinary thread.
  if (task.executionPosition === 'task') return task.rootMessageId ? 'thread' : 'task';
  if (task.executionPosition === 'topic') return task.rootMessageId ? 'thread' : 'chat';
  if (task.executionPosition === 'top-level') return 'chat';
  if (task.scope === 'chat') return 'chat';
  return task.rootMessageId ? 'thread' : 'chat';
}

export function computeDeliveryButtonAvailability(
  task: ScheduleCardTaskInput,
  target: 'top-level' | 'topic' | 'new-topic' | 'task',
): ButtonState {
  if (task.deliver === 'local') {
    return { enabled: false, reasonKey: 'schedules.action.delivery.local' };
  }
  if (target === 'task' && (task.chatIds?.length ?? 1) > 1) {
    return { enabled: false, reasonKey: 'schedules.action.delivery.taskMultiChat' };
  }
  const placement = resolveScheduleExecutionPlacement(task);
  const current = placement === 'thread'
    ? 'topic'
    : placement === 'new-topic'
      ? 'new-topic'
      : placement === 'task'
        ? 'task'
        : 'top-level';
  if (target === 'topic' && !task.rootMessageId) {
    return { enabled: false, reasonKey: 'schedules.action.delivery.topicRootRequired' };
  }
  if (current === target) {
    return {
      enabled: false,
      reasonKey: target === 'topic'
        ? 'schedules.action.delivery.alreadyOrigin'
        : target === 'top-level'
          ? 'schedules.action.delivery.alreadyTopLevel'
          : target === 'task'
            ? 'schedules.action.delivery.alreadyTask'
            : 'schedules.action.delivery.alreadyNewTopic',
    };
  }
  return { enabled: true };
}

export function nextScheduleExecutionPosition(
  task: ScheduleCardTaskInput,
): 'top-level' | 'topic' | 'new-topic' | 'task' {
  const placement = resolveScheduleExecutionPlacement(task);
  if (placement === 'thread') return 'top-level';
  // New cycle step: a fresh-topic task can settle into its own dedicated
  // topic instead of parking at top level.
  if (placement === 'new-topic') return 'task';
  // The dedicated position parks back at top level. It must never cycle into
  // a retained root, which may belong to the adopted topic the task was born
  // in; ordinary chat placement moves on to the fresh-topic step.
  if (placement === 'task') return 'top-level';
  return 'new-topic';
}

/** Build a single ScheduleRowDto for list rendering. */
export function toScheduleRowDto(task: ScheduleCardTaskInput, ctx: RowRenderContext): ScheduleRowDto {
  return {
    id: task.id,
    name: task.name,
    displayExpr: task.parsed.display,
    kind: task.parsed.kind,
    enabled: task.enabled,
    nextRunRelative: formatNextRun(task.nextRunAt, ctx.nowMs),
    lastRunRelative: formatLastRun(task.lastRunAt, ctx.nowMs),
    errorIndicator: task.lastStatus === 'error',
    dot: statusDotFor(task),
    repeat: task.repeat,
    actions: computeButtonAvailability(task),
    raw: task,
  };
}

/** Build the detail-card DTO including precomputed next-N runs and prompt truncation. */
export function toScheduleDetailDto(task: ScheduleCardTaskInput, ctx: RowRenderContext): ScheduleDetailDto {
  const truncateAt = ctx.promptTruncateAt ?? DEFAULT_PROMPT_TRUNCATE;
  const count = ctx.nextRunsCount ?? DEFAULT_NEXT_RUNS_COUNT;
  const promptRaw = task.prompt ?? '';
  const promptTruncated = promptRaw.length > truncateAt;
  const prompt = promptTruncated ? `${promptRaw.slice(0, truncateAt)}…` : promptRaw;

  return {
    support: scheduleSupportDetails(task),
    id: task.id,
    name: task.name,
    enabled: task.enabled,
    kind: task.parsed.kind,
    displayExpr: task.parsed.display,
    deliver: normalizeScheduleDelivery(task.deliver),
    executionPlacement: resolveScheduleExecutionPlacement(task),
    prompt: promptRaw.length === 0 ? undefined : prompt,
    promptTruncated,
    chatId: task.chatId,
    larkAppId: task.larkAppId,
    nextRuns: computeNextNRuns(task, count, { nowMs: ctx.nowMs, timezone: ctx.timezone }),
    nextRunAt: task.nextRunAt,
    lastRunAt: task.lastRunAt,
    lastStatus: task.lastStatus,
    errorIndicator: task.lastStatus === 'error',
    repeat: task.repeat,
    actions: computeButtonAvailability(task),
    raw: task,
  };
}

/**
 * Compute the next N runs of a task, as ISO strings. Strictly increasing.
 *
 *  - `once`:  one entry if `runAt >= nowMs` AND `lastRunAt` is absent; else [].
 *  - `interval`: prefer an enabled task's future plan. Otherwise align to
 *                the first future interval from lastRunAt ?? nowMs.
 *  - `cron`:  uses `croner` with the host's local timezone (or an injected override).
 *
 * Pure w.r.t. the clock: nowMs is injected. `timezone` is injected too; when
 * omitted it falls back to the host's local zone (scheduleTimeZone()).
 */
export function computeNextNRuns(
  task: ScheduleCardTaskInput,
  n: number,
  ctx: { nowMs: number; timezone?: string },
): string[] {
  if (n <= 0) return [];
  const tz = ctx.timezone ?? scheduleTimeZone();
  const { parsed } = task;

  if (parsed.kind === 'once') {
    if (task.lastRunAt) return [];
    if (!parsed.runAt) return [];
    const runAtMs = Date.parse(parsed.runAt);
    if (!Number.isFinite(runAtMs) || runAtMs < ctx.nowMs) return [];
    return [new Date(runAtMs).toISOString()];
  }

  if (parsed.kind === 'interval') {
    const minutes = typeof parsed.minutes === 'number' ? parsed.minutes : Number.NaN;
    if (!Number.isFinite(minutes) || minutes <= 0) return [];
    const stepMs = minutes * 60_000;
    if (!Number.isFinite(stepMs) || stepMs <= 0) return [];
    // Creating, editing or resuming an interval schedules it from that action,
    // independently of both the last run and the time the card is opened.
    const plannedMs = task.enabled && typeof task.nextRunAt === 'string' ? Date.parse(task.nextRunAt) : NaN;
    const lastMs = task.lastRunAt ? Date.parse(task.lastRunAt) : NaN;
    let next = plannedMs > ctx.nowMs ? plannedMs : (Number.isFinite(lastMs) ? lastMs : ctx.nowMs) + stepMs;
    if (!Number.isFinite(next)) return [];
    if (next <= ctx.nowMs) {
      const skipped = Math.floor((ctx.nowMs - next) / stepMs) + 1;
      next += skipped * stepMs;
    }
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(next)) break;
      const date = new Date(next);
      if (!Number.isFinite(date.getTime())) break;
      out.push(date.toISOString());
      next += stepMs;
    }
    return out;
  }

  if (parsed.kind === 'cron') {
    if (!parsed.expr) return [];
    try {
      const cron = new Cron(parsed.expr, { timezone: tz });
      const out: string[] = [];
      let cursor = ctx.nowMs;
      for (let i = 0; i < n; i++) {
        const next = nextCronAfter(cron, cursor);
        if (!next) break;
        out.push(next.toISOString());
        cursor = next.getTime();
      }
      return out;
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Filter tasks by search/kind/enabledOnly. Returns a new array (no mutation).
 *  - `search`: case-insensitive substring across `name` and `prompt`.
 *  - `kind`:   exact match on `parsed.kind`; 'all' or undefined is no-op.
 *  - `enabledOnly`: when true, drops tasks with `enabled !== true`.
 */
export function filterSchedules(
  tasks: ReadonlyArray<ScheduleCardTaskInput>,
  query: Pick<ScheduleFilterQuery, 'search' | 'kind' | 'enabledOnly'>,
): ScheduleCardTaskInput[] {
  let out = tasks.slice();
  if (query.enabledOnly === true) {
    out = out.filter(t => t.enabled === true);
  }
  if (typeof query.search === 'string' && query.search.trim().length > 0) {
    const needle = query.search.trim().toLowerCase();
    out = out.filter(t => {
      const hay = `${t.name} ${t.prompt ?? ''}`.toLowerCase();
      return hay.includes(needle);
    });
  }
  if (query.kind && query.kind !== 'all') {
    out = out.filter(t => t.parsed.kind === query.kind);
  }
  return out;
}

function clampPageSize(pageSize: number | undefined): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize) || pageSize < 1) return DEFAULT_PAGE_SIZE;
  if (pageSize > MAX_PAGE_SIZE) return MAX_PAGE_SIZE;
  return Math.floor(pageSize);
}

/** Slice an already-filtered list into a single page. Clamp rules apply. */
export function paginateSchedules<T>(
  items: ReadonlyArray<T>,
  page: number | undefined,
  pageSize: number | undefined,
): { items: T[]; page: number; pageSize: number; total: number; totalPages: number } {
  const total = items.length;
  const size = clampPageSize(pageSize);
  const totalPages = Math.max(1, Math.ceil(total / size));
  let active = typeof page === 'number' && Number.isFinite(page) ? Math.floor(page) : 1;
  if (active < 1) active = 1;
  if (active > totalPages) active = totalPages;
  const start = (active - 1) * size;
  return {
    items: items.slice(start, start + size),
    page: active,
    pageSize: size,
    total,
    totalPages,
  };
}
