/**
 * Schedules dashboard card.
 *
 * The list view is compact, paginated, refreshable, and read-only except for
 * per-row detail entry. The detail view exposes pause/resume, execution-position
 * switching, and back actions. Run-now remains outside this card because it is
 * a one-shot side effect rather than a reversible state change.
 *
 * Pause/resume callbacks block on Route B and return a rebuilt card on success.
 * Pause can be rendered from the pre-POST snapshot plus `enabled:false`; resume
 * refetches because scheduler-owned nextRunAt calculation must remain
 * authoritative. Failures return toast-only and leave the card unchanged.
 *
 * Security:
 *  - `invokerOpenId` pins callbacks to the admin who opened the card.
 *  - sender union_id never lands on `action.value`.
 *  - command entry and callbacks both enforce the dashboard admin gate.
 *  - row ids are routing keys only; Route B still enforces row ownership.
 *  - write actions re-run the model availability matrix before POSTing.
 */

import { isDashboardAdmin } from '../../dashboard/dashboard-admins.js';
import { scheduleSupportLines } from '../../core/schedule-followup.js';
import type {
  ScheduleCardTaskInput,
  ScheduleDetailDto,
  ScheduleRowDto,
} from '../../dashboard/schedule-card-model.js';
import {
  computeDeliveryButtonAvailability,
  computeButtonAvailability,
  paginateSchedules,
  nextScheduleExecutionPosition,
  normalizeScheduleCardTaskList,
  resolveScheduleExecutionPlacement,
  toScheduleDetailDto,
  toScheduleRowDto,
} from '../../dashboard/schedule-card-model.js';
import type { DaemonClient } from '../../dashboard/daemon-internal-client.js';
import { type Locale, t } from '../../i18n/index.js';

import type { CardActionData } from './card-handler.js';
import { BACK_TO_OVERVIEW_ACTION, DASH_PAGE_SIZE, JUMP_PAGE_MAX_OPTIONS, ackToast, errorToast, escapeLarkMd, type DashCardHandlerResult } from './dash-card-common.js';

export const SCHEDULES_ACTION_REFRESH = 'dash_schedules_refresh' as const;
export const SCHEDULES_ACTION_PAGE = 'dash_schedules_page' as const;
export const SCHEDULES_ACTION_DETAIL = 'dash_schedules_detail' as const;
export const SCHEDULES_ACTION_PAUSE = 'dash_schedules_pause' as const;
export const SCHEDULES_ACTION_RESUME = 'dash_schedules_resume' as const;
export const SCHEDULES_ACTION_DELIVERY = 'dash_schedules_delivery' as const;
export const SCHEDULES_ACTION_BACK_TO_LIST = 'dash_schedules_back_to_list' as const;

/** Hard cap on per-page row count for schedules cards to keep card payloads
 *  within Lark's element and size budgets. */
const MAX_CARD_PAGE_SIZE = 20;

/** Per-schedule in-flight write lock preventing concurrent pause/resume/delivery
 *  callbacks from racing across the read-check-write window. */
const inFlightScheduleWrites = new Set<string>();

async function withScheduleWriteLock(
  writeKey: string,
  locale: Locale,
  fn: () => Promise<SchedulesCardHandlerResult>,
): Promise<SchedulesCardHandlerResult> {
  if (inFlightScheduleWrites.has(writeKey)) {
    return ackToast('card.session_settings.busy', locale);
  }
  inFlightScheduleWrites.add(writeKey);
  try {
    return await fn();
  } finally {
    inFlightScheduleWrites.delete(writeKey);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOwnString(obj: unknown, key: string): string | undefined {
  if (!isPlainObject(obj) || !Object.hasOwn(obj, key)) return undefined;
  const raw = obj[key];
  return typeof raw === 'string' ? raw : undefined;
}

function safeString(raw: unknown, fallback = ''): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'boolean') return String(raw);
  return fallback;
}

/** Reject path-traversal segments, separators, whitespace, control characters,
 *  and overly long routing keys before interpolating into daemon URLs. */
function isSafeScheduleId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  if (id.length === 0 || id.length > 256) return false;
  if (id === '.' || id === '..') return false;
  if (/[/\\?#%\s\u0000-\u001f\u007f]/.test(id)) return false;
  return true;
}

function parseStrictPositiveInt(raw: string | undefined, max?: number): number | undefined {
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 1) return undefined;
  return typeof max === 'number' ? Math.min(n, max) : n;
}

function clampCardPageSize(pageSize: number | undefined): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize) || pageSize < 1) {
    return DASH_PAGE_SIZE;
  }
  return Math.min(MAX_CARD_PAGE_SIZE, Math.floor(pageSize));
}

function extractErrorReason(body: unknown, fallback: string): string {
  if (isPlainObject(body) && Object.hasOwn(body, 'error')) {
    const raw = body.error;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed;
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      return String(raw);
    } else if (typeof raw === 'boolean') {
      return String(raw);
    }
  }
  return fallback;
}

function formatCaughtError(err: unknown): string {
  if (err instanceof Error && typeof err.message === 'string') {
    const trimmed = err.message.trim();
    if (trimmed.length > 0) return trimmed;
  }
  if (isPlainObject(err) && Object.hasOwn(err, 'message') && typeof err.message === 'string') {
    const trimmed = err.message.trim();
    if (trimmed.length > 0) return trimmed;
  }
  if (typeof err === 'string') {
    const trimmed = err.trim();
    if (trimmed.length > 0) return trimmed;
  }
  if (typeof err === 'number' && Number.isFinite(err)) return String(err);
  if (typeof err === 'boolean') return String(err);
  return 'unknown_error';
}

/** Sanitize user-controlled text for inline `lark_md` rendering: collapse
 *  newlines/control chars so text cannot break out of bold or `<font>` lines,
 *  apply base HTML/markdown escaping, and neutralize link/image delimiters. */
function sanitizeLarkMdInline(raw: unknown): string {
  const collapsed = safeString(raw).replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ');
  return escapeLarkMd(collapsed).replace(/([[\]()])/g, '\\$1');
}

/** Render a schedule id as a CommonMark inline code span using a backtick fence
 *  strictly longer than any run inside the content, preventing backtick breakout
 *  while stripping control characters and escaping angle brackets. */
function formatLarkInlineCode(raw: unknown): string {
  const cleaned = safeString(raw)
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  let maxRun = 0;
  for (const match of cleaned.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsSpacePadding =
    cleaned.length === 0
    || cleaned.startsWith('`')
    || cleaned.endsWith('`')
    || (cleaned.startsWith(' ') && cleaned.endsWith(' ') && cleaned.trim().length > 0);
  return needsSpacePadding ? `${fence} ${cleaned} ${fence}` : `${fence}${cleaned}${fence}`;
}

function formatRepeatText(repeat: unknown): string | undefined {
  if (!isPlainObject(repeat)) return undefined;
  const completedRaw = Object.hasOwn(repeat, 'completed') ? repeat.completed : undefined;
  const completedStr =
    typeof completedRaw === 'number' && Number.isFinite(completedRaw)
      ? String(completedRaw)
      : safeString(completedRaw);
  if (completedStr.length === 0) return undefined;
  const timesRaw = Object.hasOwn(repeat, 'times') ? repeat.times : undefined;
  const timesStr =
    timesRaw === null || timesRaw === undefined
      ? '∞'
      : typeof timesRaw === 'number' && Number.isFinite(timesRaw)
        ? String(timesRaw)
        : safeString(timesRaw, '∞');
  return `${completedStr}/${timesStr}`;
}

function toneIcon(tone: string): string {
  switch (tone) {
    case 'success': return '🟢';
    case 'info':    return '🔵';
    case 'warning': return '🟡';
    case 'danger':  return '🔴';
    case 'neutral': return '⚪';
    default:        return '⚫';
  }
}

type DaemonClientResponse = Awaited<ReturnType<DaemonClient['request']>>;

function routeBWriteFailureReason(resp: DaemonClientResponse | null | undefined): string | undefined {
  if (!isPlainObject(resp)) return 'invalid_response';
  const status = typeof resp.status === 'number' && Number.isFinite(resp.status) ? resp.status : undefined;
  if (status !== 200) {
    return extractErrorReason(resp.body, status === undefined ? 'invalid_response' : `http_${status}`);
  }
  if (!isPlainObject(resp.body)) return 'invalid_response';
  if (Object.hasOwn(resp.body, 'ok') && resp.body.ok === false) {
    return extractErrorReason(resp.body, 'ok_false');
  }
  // The owner daemon's successful pause/resume/delivery responses all carry
  // an explicit ok:true. A 200 without that acknowledgement is not proof of a
  // mutation and must never trigger a synthetic success redraw.
  if (resp.body.ok !== true) return 'invalid_response';
  return undefined;
}

export interface SchedulesListData {
  tasks: ScheduleCardTaskInput[];
  droppedTaskCount: number;
}

export type SchedulesListParseResult =
  | ({ ok: true } & SchedulesListData)
  | { ok: false; reason: string };

/** Shared response boundary for the initial command, overview and callbacks.
 *  A malformed container is an error; malformed rows are returned as an
 *  explicit partial-data count rather than silently disappearing. */
export function parseSchedulesListBody(body: unknown): SchedulesListParseResult {
  if (!isPlainObject(body)) return { ok: false, reason: 'invalid_response' };
  if (Object.hasOwn(body, 'ok') && body.ok !== true) {
    if (body.ok === false) return { ok: false, reason: extractErrorReason(body, 'ok_false') };
    return { ok: false, reason: 'invalid_response' };
  }
  const rawSchedules = Object.hasOwn(body, 'schedules') ? body.schedules : undefined;
  if (!Array.isArray(rawSchedules)) return { ok: false, reason: 'invalid_schedules' };
  const normalized = normalizeScheduleCardTaskList(rawSchedules);
  return { ok: true, tasks: normalized.tasks, droppedTaskCount: normalized.droppedCount };
}

export function parseSchedulesListResponse(response: unknown): SchedulesListParseResult {
  if (!isPlainObject(response)) return { ok: false, reason: 'invalid_response' };
  const status = typeof response.status === 'number' && Number.isFinite(response.status)
    ? response.status
    : undefined;
  if (status !== 200) {
    return {
      ok: false,
      reason: extractErrorReason(response.body, status === undefined ? 'invalid_response' : `http_${status}`),
    };
  }
  return parseSchedulesListBody(response.body);
}

function parseSortableTimestamp(value: unknown): number {
  if (typeof value !== 'string' || value.length === 0) return Number.NaN;
  return Date.parse(value);
}

/**
 * Sort schedules per the Web UI semantics:
 *  - enabled first (paused tasks sink),
 *  - then by earliest valid `nextRunAt` epoch timestamp,
 *  - tasks without a valid `nextRunAt` sort last within their enabled group,
 *  - stable tie-break by `id`.
 */
function sortForList(tasks: ReadonlyArray<ScheduleCardTaskInput>): ScheduleCardTaskInput[] {
  return tasks.slice().sort((a, b) => {
    const aEnabled = Boolean(a.enabled);
    const bEnabled = Boolean(b.enabled);
    if (aEnabled !== bEnabled) return aEnabled ? -1 : 1;
    const aMs = parseSortableTimestamp(a.nextRunAt);
    const bMs = parseSortableTimestamp(b.nextRunAt);
    const aValid = Number.isFinite(aMs);
    const bValid = Number.isFinite(bMs);
    if (aValid !== bValid) return aValid ? -1 : 1;
    if (aValid && bValid && aMs !== bMs) return aMs < bMs ? -1 : 1;
    const aId = safeString(a.id);
    const bId = safeString(b.id);
    if (aId === bId) return 0;
    return aId < bId ? -1 : 1;
  });
}

export interface BuildSchedulesCardOpts {
  invokerOpenId: string;
  locale: Locale;
  /** 1-based page index. Caller clamps; this just renders what's given. */
  page: number;
  /** Page size override, threaded through every button value. */
  pageSize?: number;
  /** Navigation origin. `'overview'` → footer renders "🔙 返回总览" and every
   *  button.value carries `origin=overview`. Undefined → standalone card. */
  origin?: 'overview';
  /** Dashboard scope. `'global'` shows schedules from every bot and threads
   *  `?scope=global` through reads/writes so row-owner routing is preserved. */
  scope?: 'global';
  /** Invalid rows omitted by the shared response parser. Render an explicit
   *  partial-data warning whenever this is positive. */
  droppedTaskCount?: number;
}

/** Build the schedules list card JSON. Pure (sorts + paginates + renders). */
export function buildSchedulesCard(
  tasks: ReadonlyArray<ScheduleCardTaskInput>,
  opts: BuildSchedulesCardOpts,
  nowMs: number,
): string {
  const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const effectivePageSize = clampCardPageSize(opts.pageSize);
  const normalized = normalizeScheduleCardTaskList(tasks);
  const droppedTaskCount = normalized.droppedCount + (
    typeof opts.droppedTaskCount === 'number' && Number.isFinite(opts.droppedTaskCount)
      ? Math.max(0, Math.floor(opts.droppedTaskCount))
      : 0
  );
  const sorted = sortForList(normalized.tasks);
  const { items, total, page, totalPages, pageSize: actualPageSize } = paginateSchedules(
    sorted,
    opts.page,
    effectivePageSize,
  );

  // Plumb origin + page_size + scope onto every button.value so refresh/
  // page/detail/detail-back rebuilds keep the same drilldown state.
  const navFields: Record<string, string> = {};
  if (opts.origin === 'overview') navFields.origin = 'overview';
  if (actualPageSize !== DASH_PAGE_SIZE) navFields.page_size = String(actualPageSize);
  if (opts.scope === 'global') navFields.dashboard_scope = 'global';

  const enabledCount = sorted.filter(t => Boolean(t.enabled)).length;
  const pausedCount = total - enabledCount;

  const elements: unknown[] = [];

  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: t(
        'card.dashboard.schedules.count_summary',
        {
          enabled: String(enabledCount),
          paused: String(pausedCount),
          page: String(page),
          totalPages: String(totalPages),
        },
        opts.locale,
      ),
    },
  });

  if (droppedTaskCount > 0) {
    elements.push({
      tag: 'note',
      elements: [{
        tag: 'lark_md',
        content: t('card.dashboard.schedules.partial_data', { count: String(droppedTaskCount) }, opts.locale),
      }],
    });
  }

  elements.push({ tag: 'hr' });

  if (items.length === 0) {
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: t('card.dashboard.schedules.empty', undefined, opts.locale),
      },
    });
  } else {
    for (const task of items) {
      const dto = toScheduleRowDto(task, { nowMs: safeNowMs });
      // Row text element.
      elements.push(renderRow(dto, opts.locale, opts.scope === 'global'));
      // Per-row action element holding ONLY the "📂 详情" button.
      // Keeping each row's actions in its own `action` element (rather than
      // one shared element for the whole page) makes the visual layout
      // align with the row above and lets us pass the row's schedule id
      // through `value.schedule_id` as the routing key.
      elements.push({
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.dashboard.schedules.row_detail', undefined, opts.locale) },
            type: 'default',
            value: {
              action: SCHEDULES_ACTION_DETAIL,
              invoker_open_id: opts.invokerOpenId,
              schedule_id: dto.id,
              page: String(page),
              ...navFields,
            },
          },
        ],
      });
    }
  }

  elements.push({ tag: 'hr' });

  // Pagination + refresh.
  const actions: unknown[] = [];
  if (totalPages > 1) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.schedules.prev', undefined, opts.locale) },
      type: 'default',
      disabled: page <= 1,
      value: {
        action: SCHEDULES_ACTION_PAGE,
        invoker_open_id: opts.invokerOpenId,
        page: String(Math.max(1, page - 1)),
        ...navFields,
      },
    });
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.schedules.next', undefined, opts.locale) },
      type: 'default',
      disabled: page >= totalPages,
      value: {
        action: SCHEDULES_ACTION_PAGE,
        invoker_open_id: opts.invokerOpenId,
        page: String(Math.min(totalPages, page + 1)),
        ...navFields,
      },
    });
    // "Jump to page" select — same action as prev/next, page comes via
    // action.option. Handler reads `value.page ?? action.option ?? '1'`.
    // Capped at JUMP_PAGE_MAX_OPTIONS to keep payload small.
    if (totalPages > 2 && totalPages <= JUMP_PAGE_MAX_OPTIONS) {
      const options = Array.from({ length: totalPages }, (_, i) => {
        const n = i + 1;
        return {
          text: { tag: 'plain_text', content: t('card.dashboard.schedules.jump_page', { n: String(n), total: String(totalPages) }, opts.locale) },
          value: String(n),
        };
      });
      actions.push({
        tag: 'select_static',
        placeholder: {
          tag: 'plain_text',
          content: t('card.dashboard.schedules.jump_page', { n: String(page), total: String(totalPages) }, opts.locale),
        },
        initial_option: String(page),
        options,
        value: {
          action: SCHEDULES_ACTION_PAGE,
          invoker_open_id: opts.invokerOpenId,
          ...navFields,
        },
      });
    }
  }
  actions.push({
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.dashboard.schedules.refresh', undefined, opts.locale) },
    type: 'default',
    value: {
      action: SCHEDULES_ACTION_REFRESH,
      invoker_open_id: opts.invokerOpenId,
      ...navFields,
    },
  });
  // Overview drilldown only — back-to-overview reuses overview-refresh
  // action; card-handler routes by action prefix.
  if (opts.origin === 'overview') {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.overview.back_button', undefined, opts.locale) },
      type: 'default',
      value: {
        action: BACK_TO_OVERVIEW_ACTION,
        invoker_open_id: opts.invokerOpenId,
      },
    });
  }
  elements.push({ tag: 'action', actions });

  elements.push({
    tag: 'note',
    elements: [
      { tag: 'lark_md', content: t('card.dashboard.settings.footer.security', undefined, opts.locale) },
    ],
  });

  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: t('card.dashboard.schedules.title', undefined, opts.locale) },
      template: 'blue',
    },
    elements,
  });
}

function renderRow(row: ScheduleRowDto, locale: Locale, showBotLabel: boolean): unknown {
  const icon = toneIcon(safeString(row?.dot?.tone));
  const errorGlyph = row?.errorIndicator ? ' ⚠️' : '';
  // Primary: status icon + bold name + short id (8 chars) for traceability —
  // schedules can share names (e.g. two `daily-ping` cron tasks in different
  // chats), so we surface a stable disambiguator.
  // Secondary: kind · displayExpr · next · last (· repeat counter if finite)
  const rawId = safeString(row?.id);
  const shortId = rawId ? rawId.slice(0, 8) : '';
  const repeatStr = formatRepeatText(row?.repeat);
  const secondaryParts: string[] = [
    safeString(row?.kind),
    safeString(row?.displayExpr),
    t('card.dashboard.schedules.next_label', { rel: safeString(row?.nextRunRelative, '—') }, locale),
    t('card.dashboard.schedules.last_label', { rel: safeString(row?.lastRunRelative, '—') }, locale),
  ];
  if (repeatStr) {
    secondaryParts.push(t('card.dashboard.schedules.repeat_label', { repeat: repeatStr }, locale));
  }
  // In global scope, prefix rows with the owning bot so same-name schedules
  // remain distinguishable.
  // Preference: row.raw.botName → larkAppId short-suffix → '—'.
  if (showBotLabel) {
    const botLabel = botLabelFromRow(row);
    secondaryParts.unshift(t('card.dashboard.schedules.bot_label', { bot: botLabel }, locale));
  }

  const idSuffix = shortId ? ` <font color="grey">${sanitizeLarkMdInline(shortId)}</font>` : '';
  return {
    tag: 'div',
    text: {
      tag: 'lark_md',
      content:
        `${icon} **${sanitizeLarkMdInline(row?.name)}**${idSuffix}${errorGlyph}` +
        `\n<font color="grey">${sanitizeLarkMdInline(secondaryParts.join(' · '))}</font>`,
    },
  };
}

/** Resolve the human label for a schedule's owning bot. */
function botLabelFromRow(row: ScheduleRowDto): string {
  const raw = isPlainObject(row?.raw) ? row.raw : undefined;
  const botName = readOwnString(raw, 'botName');
  if (botName && botName.length > 0) return botName;
  const larkAppId = readOwnString(raw, 'larkAppId');
  if (larkAppId && larkAppId.length > 0) {
    return `bot:${larkAppId.slice(-6)}`;
  }
  return '—';
}

/** Resolve the owning bot label for a schedule detail row. */
function botLabelFromDetail(detail: ScheduleDetailDto, safeRaw: ScheduleCardTaskInput): string {
  const raw = isPlainObject(safeRaw) ? safeRaw : undefined;
  const botName = readOwnString(raw, 'botName');
  if (botName && botName.length > 0) return botName;
  if (typeof detail?.larkAppId === 'string' && detail.larkAppId.length > 0) {
    return `bot:${detail.larkAppId.slice(-6)}`;
  }
  const rawAppId = readOwnString(raw, 'larkAppId');
  if (rawAppId && rawAppId.length > 0) {
    return `bot:${rawAppId.slice(-6)}`;
  }
  return '—';
}

function deliveryLabel(raw: ScheduleCardTaskInput, locale: Locale): string {
  switch (resolveScheduleExecutionPlacement(raw)) {
    case 'thread':
      return t('card.dashboard.schedules.delivery.thread', undefined, locale);
    case 'local':
      return t('card.dashboard.schedules.delivery.local', undefined, locale);
    case 'new-topic':
      return t('card.dashboard.schedules.delivery.new_topic', undefined, locale);
    case 'task':
      return t('schedulePos.cardDeliveryTask', undefined, locale);
    case 'chat':
    default:
      return t('card.dashboard.schedules.delivery.top_level', undefined, locale);
  }
}

/** Options for the detail card. `invokerOpenId` plumbs the lock onto every callback button. */
export interface BuildSchedulesDetailCardOpts {
  invokerOpenId: string;
  locale: Locale;
  /** Overview drilldown nav state — threaded into action buttons so
   *  the list rebuilt by BACK_TO_LIST is still drilldown-shaped (5/page +
   *  return-to-overview). Detail itself does NOT render return-to-overview. */
  origin?: 'overview';
  pageSize?: number;
  /** Source list page. Detail buttons round-trip this so BACK_TO_LIST restores
   *  the page that opened the detail card. */
  sourcePage?: number;
  /** Global-scope flag threaded into action buttons and rebuilt cards. */
  scope?: 'global';
}

/**
 * Build the schedule detail card: task metadata, next-run preview, reversible
 * state controls, execution-position switching, and back action.
 *
 * Pause and resume are mutually exclusive per the model matrix:
 *   enabled === true → pause clickable, resume disabled (alreadyEnabled)
 *   enabled === false → pause disabled (alreadyPaused), resume clickable
 *
 * The disabled button is rendered with `disabled:true` and a small reason
 * note next to it via `mapPauseDisabledReason` / `mapResumeDisabledReason`.
 */
export function buildSchedulesDetailCard(
  detail: ScheduleDetailDto,
  opts: BuildSchedulesDetailCardOpts,
): string {
  const safeDetail = (isPlainObject(detail) ? detail : {}) as Partial<ScheduleDetailDto>;
  const detailId = safeString(safeDetail.id);
  const detailName = safeString(safeDetail.name);
  const detailEnabled = Boolean(safeDetail.enabled);
  const safeRaw: ScheduleCardTaskInput = isPlainObject(safeDetail.raw)
    ? (safeDetail.raw as unknown as ScheduleCardTaskInput)
    : ({
        id: detailId,
        name: detailName,
        enabled: detailEnabled,
        deliver: safeDetail.deliver,
        chatId: safeDetail.chatId,
        larkAppId: safeDetail.larkAppId,
        parsed: { kind: 'once', display: safeString(safeDetail.displayExpr) },
      } as unknown as ScheduleCardTaskInput);
  const safeNextRuns = Array.isArray(safeDetail.nextRuns) ? safeDetail.nextRuns : [];

  const elements: unknown[] = [];

  // ─── Title — status dot + bold name + id monospace ─────────────────────
  const enabledIcon = detailEnabled
    ? (safeDetail.errorIndicator ? '🔴' : '🟢')
    : '⚪';
  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content:
        `${enabledIcon} **${sanitizeLarkMdInline(detailName)}**` +
        `\n${formatLarkInlineCode(detailId)}`,
    },
  });

  elements.push({ tag: 'hr' });

  // ─── Key/value block ───────────────────────────────────────────────────
  const enabledLabel = detailEnabled
    ? t('card.dashboard.schedules.detail.enabled.active', undefined, opts.locale)
    : t('card.dashboard.schedules.detail.enabled.paused', undefined, opts.locale);
  const infoLines: string[] = [];
  infoLines.push(
    t('card.dashboard.schedules.detail.name_label', { name: sanitizeLarkMdInline(detailName) }, opts.locale),
  );
  const topicTitle = readOwnString(safeRaw, 'topicTitle');
  if ((safeDetail.executionPlacement === 'new-topic' || safeDetail.executionPlacement === 'task') && topicTitle) {
    infoLines.push(
      t(
        'card.dashboard.schedules.detail.topic_title_label',
        { title: sanitizeLarkMdInline(topicTitle) },
        opts.locale,
      ),
    );
  }
  infoLines.push(
    t('card.dashboard.schedules.detail.enabled_label', { status: enabledLabel }, opts.locale),
  );
  infoLines.push(
    t('card.dashboard.schedules.detail.kind_label', { kind: sanitizeLarkMdInline(safeDetail.kind) }, opts.locale),
  );
  infoLines.push(
    t(
      'card.dashboard.schedules.detail.display_label',
      { expr: sanitizeLarkMdInline(safeDetail.displayExpr) },
      opts.locale,
    ),
  );
  infoLines.push(
    t(
      'card.dashboard.schedules.detail.delivery_label',
      { delivery: sanitizeLarkMdInline(deliveryLabel(safeRaw, opts.locale)) },
      opts.locale,
    ),
  );
  if (opts.scope === 'global') {
    infoLines.push(
      t(
        'card.dashboard.schedules.detail.owner_label',
        {
          bot: sanitizeLarkMdInline(botLabelFromDetail(safeDetail as ScheduleDetailDto, safeRaw)),
          chat: sanitizeLarkMdInline(safeDetail.chatId ?? '—'),
        },
        opts.locale,
      ),
    );
  }
  infoLines.push(
    t(
      'card.dashboard.schedules.detail.next_label',
      { time: sanitizeLarkMdInline(safeDetail.nextRunAt ?? '—') },
      opts.locale,
    ),
  );
  infoLines.push(
    t(
      'card.dashboard.schedules.detail.last_label',
      { time: sanitizeLarkMdInline(safeDetail.lastRunAt ?? '—') },
      opts.locale,
    ),
  );
  // The shared support summary takes the place of the raw lastStatus row: for
  // an until-done task `ok` only means a check was dispatched, so keeping both
  // would print two contradictory "last result" rows. Its execution-position
  // line is skipped because the card already has that row above.
  try {
    const supportInput = isPlainObject(safeRaw)
      ? {
          ...safeRaw,
          notify: Array.isArray(safeRaw.notify) ? safeRaw.notify : undefined,
        }
      : {};
    infoLines.push(...scheduleSupportLines(supportInput, opts.locale).slice(1).map(sanitizeLarkMdInline));
  } catch {
    // Malformed support metadata should never crash the whole detail card.
  }
  const repeatStr = formatRepeatText(safeDetail.repeat);
  if (repeatStr) {
    infoLines.push(
      t('card.dashboard.schedules.detail.repeat_label', { repeat: sanitizeLarkMdInline(repeatStr) }, opts.locale),
    );
  }
  if (typeof safeDetail.prompt === 'string' && safeDetail.prompt.length > 0) {
    // `detail.prompt` is already truncated by `toScheduleDetailDto`. When the
    // raw prompt was longer than `promptTruncateAt` the DTO appends `…`, so
    // we can render it verbatim and rely on that visible marker.
    infoLines.push(
      t(
        'card.dashboard.schedules.detail.prompt_label',
        { prompt: sanitizeLarkMdInline(safeDetail.prompt) },
        opts.locale,
      ),
    );
  }
  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: infoLines.map(l => `<font color="grey">${l}</font>`).join('\n'),
    },
  });

  // ─── Next runs section (if any) ────────────────────────────────────────
  if (safeNextRuns.length > 0) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content:
          `**${t('card.dashboard.schedules.detail.next_runs_header', undefined, opts.locale)}**\n` +
          safeNextRuns.map(iso => `- ${sanitizeLarkMdInline(iso)}`).join('\n'),
      },
    });
  }

  elements.push({ tag: 'hr' });

  // Threaded nav state — pause/resume rebuild this same detail card on
  // success, so users may then press 🔙 返回 and expect the drilldown list.
  const navFields: Record<string, string> = {};
  if (opts.origin === 'overview') navFields.origin = 'overview';
  if (typeof opts.sourcePage === 'number' && Number.isFinite(opts.sourcePage) && opts.sourcePage >= 1) {
    navFields.page = String(Math.floor(opts.sourcePage));
  }
  if (typeof opts.pageSize === 'number' && Number.isFinite(opts.pageSize) && opts.pageSize >= 1) {
    const clampedPageSize = clampCardPageSize(opts.pageSize);
    if (clampedPageSize !== DASH_PAGE_SIZE) {
      navFields.page_size = String(clampedPageSize);
    }
  }
  if (opts.scope === 'global') navFields.dashboard_scope = 'global';

  // ─── Action row — pause / resume + execution position + back ──────────
  const actionsObj = isPlainObject(safeDetail.actions) ? safeDetail.actions : undefined;
  const pauseAction = actionsObj && isPlainObject(actionsObj.pause) ? actionsObj.pause : undefined;
  const resumeAction = actionsObj && isPlainObject(actionsObj.resume) ? actionsObj.resume : undefined;
  const pauseEnabled = pauseAction?.enabled === true;
  const resumeEnabled = resumeAction?.enabled === true;
  const currentPlacement = resolveScheduleExecutionPlacement(safeRaw);
  const showDeliveryButton = currentPlacement !== 'local';
  const deliveryTarget = nextScheduleExecutionPosition(safeRaw);
  const deliveryButtonState = computeDeliveryButtonAvailability(safeRaw, deliveryTarget);
  const deliveryEnabled = deliveryButtonState.enabled === true;
  const pauseButton: Record<string, unknown> = {
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.dashboard.schedules.btn.pause', undefined, opts.locale) },
    type: pauseEnabled ? 'primary' : 'default',
    value: {
      action: SCHEDULES_ACTION_PAUSE,
      invoker_open_id: opts.invokerOpenId,
      schedule_id: detailId,
      ...navFields,
    },
  };
  if (!pauseEnabled) pauseButton.disabled = true;
  const resumeButton: Record<string, unknown> = {
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.dashboard.schedules.btn.resume', undefined, opts.locale) },
    type: resumeEnabled ? 'primary' : 'default',
    value: {
      action: SCHEDULES_ACTION_RESUME,
      invoker_open_id: opts.invokerOpenId,
      schedule_id: detailId,
      ...navFields,
    },
  };
  if (!resumeEnabled) resumeButton.disabled = true;
  const deliveryButton: Record<string, unknown> = {
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: t(
        deliveryTarget === 'new-topic'
          ? 'card.dashboard.schedules.btn.use_fresh_topic'
          : deliveryTarget === 'task'
            ? 'schedulePos.cardBtnUseTaskTopic'
            : deliveryTarget === 'topic'
              ? 'card.dashboard.schedules.btn.use_origin'
              : 'card.dashboard.schedules.btn.use_new_topic',
        undefined,
        opts.locale,
      ),
    },
    type: deliveryEnabled ? 'primary' : 'default',
    value: {
      action: SCHEDULES_ACTION_DELIVERY,
      invoker_open_id: opts.invokerOpenId,
      schedule_id: detailId,
      target_position: deliveryTarget,
      ...navFields,
    },
  };
  if (!deliveryEnabled) deliveryButton.disabled = true;
  elements.push({
    tag: 'action',
    actions: [
      pauseButton,
      resumeButton,
      ...(showDeliveryButton ? [deliveryButton] : []),
      {
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.dashboard.schedules.btn.back', undefined, opts.locale) },
        type: 'default',
        value: {
          action: SCHEDULES_ACTION_BACK_TO_LIST,
          invoker_open_id: opts.invokerOpenId,
          ...navFields,
        },
      },
    ],
  });

  // Surface reasonKey notes for whichever button is disabled. Pause/resume
  // are mutually exclusive today, but render both branches defensively in case
  // the matrix evolves.
  if (!pauseEnabled) {
    const reasonKey = mapPauseDisabledReason(readOwnString(pauseAction, 'reasonKey'));
    if (reasonKey) {
      elements.push({
        tag: 'note',
        elements: [
          { tag: 'lark_md', content: t(reasonKey, undefined, opts.locale) },
        ],
      });
    }
  }
  if (!resumeEnabled) {
    const reasonKey = mapResumeDisabledReason(readOwnString(resumeAction, 'reasonKey'));
    if (reasonKey) {
      elements.push({
        tag: 'note',
        elements: [
          { tag: 'lark_md', content: t(reasonKey, undefined, opts.locale) },
        ],
      });
    }
  }
  if (showDeliveryButton && !deliveryEnabled) {
    const reasonKey = mapDeliveryDisabledReason(deliveryButtonState.reasonKey);
    if (reasonKey) {
      elements.push({
        tag: 'note',
        elements: [
          { tag: 'lark_md', content: t(reasonKey, undefined, opts.locale) },
        ],
      });
    }
  }
  // Footer security note (mirrors list card).
  elements.push({
    tag: 'note',
    elements: [
      { tag: 'lark_md', content: t('card.dashboard.settings.footer.security', undefined, opts.locale) },
    ],
  });

  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: t('card.dashboard.schedules.detail.title', undefined, opts.locale) },
      template: 'blue',
    },
    elements,
  });
}

/** Map pause-disabled reason keys to card i18n keys. */
function mapPauseDisabledReason(reasonKey: string | undefined): string | undefined {
  switch (reasonKey) {
    case 'schedules.action.pause.alreadyPaused':
      return 'card.dashboard.schedules.pause.disabled.alreadyPaused';
    default:
      return undefined;
  }
}

/** Map resume-disabled reason keys to card i18n keys. */
function mapResumeDisabledReason(reasonKey: string | undefined): string | undefined {
  switch (reasonKey) {
    case 'schedules.action.resume.alreadyEnabled':
      return 'card.dashboard.schedules.resume.disabled.alreadyEnabled';
    default:
      return undefined;
  }
}

function mapDeliveryDisabledReason(reasonKey: string | undefined): string | undefined {
  switch (reasonKey) {
    case 'schedules.action.delivery.local':
      return 'card.dashboard.schedules.delivery.disabled.local';
    case 'schedules.action.delivery.topicRootRequired':
      return 'card.dashboard.schedules.delivery.disabled.topicRootRequired';
    case 'schedules.action.delivery.alreadyOrigin':
      return 'card.dashboard.schedules.delivery.disabled.alreadyOrigin';
    case 'schedules.action.delivery.alreadyTopLevel':
      return 'card.dashboard.schedules.delivery.disabled.alreadyTopLevel';
    case 'schedules.action.delivery.alreadyNewTopic':
      return 'card.dashboard.schedules.delivery.disabled.alreadyNewTopic';
    case 'schedules.action.delivery.alreadyTask':
      return 'schedulePos.cardAlreadyTask';
    case 'schedules.action.delivery.taskMultiChat':
      return 'schedulePos.cardTaskMultiChatUnsupported';
    default:
      return undefined;
  }
}

export function synthesizeScheduleDeliveryFallback(
  before: ScheduleCardTaskInput,
  responsePosition: 'top-level' | 'topic' | 'new-topic' | 'task',
): ScheduleCardTaskInput {
  // Delivery toggle succeeded upstream but the refetch was stale/missing.
  // Clear an inherited root when entering an unmaterialized dedicated task
  // topic, otherwise the card would misrender it as the previous thread.
  const wasMaterializedTask = before.executionPosition === 'task' && Boolean(before.rootMessageId);
  const shouldClearRoot = responsePosition === 'task' && !wasMaterializedTask;
  return {
    ...before,
    scope: responsePosition === 'topic' || responsePosition === 'task' ? 'thread' : 'chat',
    executionPosition: responsePosition,
    ...(shouldClearRoot ? { rootMessageId: undefined } : {}),
  };
}

/** ─── Handler ─────────────────────────────────────────────────────────── */

export interface SchedulesCardHandlerDeps {
  getOwnerOpenId?: (larkAppId: string) => string | undefined;
  getDashboardAdminOpenIds?: (larkAppId: string) => ReadonlyArray<string> | undefined;
  createClient: (larkAppId: string) => DaemonClient;
  locale?: Locale;
  /** Override `Date.now()` so tests are deterministic. */
  nowMs?: () => number;
}

export type SchedulesCardHandlerResult = DashCardHandlerResult;

/** Dispatch a `dash_schedules_*` action callback. Mirrors sessions-card. */
export async function handleSchedulesCardAction(
  data: CardActionData,
  larkAppId: string,
  deps: SchedulesCardHandlerDeps,
): Promise<SchedulesCardHandlerResult> {
  const locale: Locale = deps.locale ?? 'zh';
  const actionObj = isPlainObject(data) && isPlainObject(data.action) ? data.action : undefined;
  const value = actionObj && isPlainObject(actionObj.value) ? actionObj.value : undefined;
  const operatorObj = isPlainObject(data) && isPlainObject(data.operator) ? data.operator : undefined;
  const operatorOpenId = readOwnString(operatorObj, 'open_id');
  const action = readOwnString(value, 'action');

  // ─── 1) Invoker lock — fail-closed ──────────────────────────────────
  const invokerOpenId = readOwnString(value, 'invoker_open_id');
  if (!invokerOpenId) {
    return ackToast('card.dashboard.settings.not_invoker', locale);
  }
  if (!operatorOpenId) {
    return ackToast('card.dashboard.settings.not_invoker', locale);
  }
  if (invokerOpenId !== operatorOpenId) {
    return ackToast('card.dashboard.settings.not_invoker', locale);
  }

  // ─── 2) Per-bot admin gate ──────────────────────────────────────────
  if (!isDashboardAdmin(larkAppId, operatorOpenId, deps)) {
    return ackToast('card.dashboard.settings.owner_only', locale);
  }

  // Validate the action BEFORE creating the Route B client — an unknown
  // action shouldn't even open a connection.
  const validActions = new Set<string>([
    SCHEDULES_ACTION_REFRESH,
    SCHEDULES_ACTION_PAGE,
    SCHEDULES_ACTION_DETAIL,
    SCHEDULES_ACTION_PAUSE,
    SCHEDULES_ACTION_RESUME,
    SCHEDULES_ACTION_DELIVERY,
    SCHEDULES_ACTION_BACK_TO_LIST,
  ]);
  if (!action || !validActions.has(action)) {
    return ackToast('card.dashboard.settings.invalid_action', locale);
  }

  // ─── Nav state (overview drilldown + global scope) ──────────────────
  // Threaded by buildSchedulesCard onto every button.value; we parse here
  // so the rebuild path keeps the same shape (5/page + 🔙 返回总览 +
  // global scope).
  const navOrigin: 'overview' | undefined = readOwnString(value, 'origin') === 'overview' ? 'overview' : undefined;
  const navPageSize = parseStrictPositiveInt(readOwnString(value, 'page_size'), MAX_CARD_PAGE_SIZE);
  const navPage = parseStrictPositiveInt(readOwnString(value, 'page'));
  const navScope: 'global' | undefined = readOwnString(value, 'dashboard_scope') === 'global' ? 'global' : undefined;
  const listPathSuffix = navScope === 'global' ? '?scope=global' : '';
  const writePathSuffix = navScope === 'global' ? '?scope=global' : '';

  const now = (): number => {
    const rawNow = deps.nowMs ? deps.nowMs() : Date.now();
    return typeof rawNow === 'number' && Number.isFinite(rawNow) ? rawNow : Date.now();
  };

  // ─── 3a) DETAIL — open the per-schedule detail card ─────────────────
  if (action === SCHEDULES_ACTION_DETAIL) {
    const scheduleId = readOwnString(value, 'schedule_id');
    if (!isSafeScheduleId(scheduleId)) {
      return errorToast('card.dashboard.schedules.schedule_not_found', undefined, locale);
    }
    const client = deps.createClient(larkAppId);
    const r = await safeGetSchedulesList(client, locale, listPathSuffix);
    if ('errorResult' in r) return r.errorResult;
    const row = r.tasks.find(t => t.id === scheduleId);
    if (!row) {
      if (r.droppedTaskCount > 0) {
        return errorToast('card.dashboard.schedules.list_failed', { reason: 'invalid_schedule_rows' }, locale);
      }
      return errorToast('card.dashboard.schedules.schedule_not_found', undefined, locale);
    }
    const detail = toScheduleDetailDto(row, { nowMs: now() });
    const cardJson = buildSchedulesDetailCard(detail, {
      invokerOpenId: operatorOpenId,
      locale,
      origin: navOrigin,
      pageSize: navPageSize,
      sourcePage: navPage,
      scope: navScope,
    });
    return { card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> } };
  }

  // ─── 3b) PAUSE / RESUME — synchronous toggle ────────────────────────
  if (action === SCHEDULES_ACTION_PAUSE || action === SCHEDULES_ACTION_RESUME) {
    const scheduleId = readOwnString(value, 'schedule_id');
    if (!isSafeScheduleId(scheduleId)) {
      return errorToast('card.dashboard.schedules.schedule_not_found', undefined, locale);
    }
    const verb = action === SCHEDULES_ACTION_PAUSE ? 'pause' : 'resume';
    const failedKey =
      verb === 'pause'
        ? 'card.dashboard.schedules.pause_failed'
        : 'card.dashboard.schedules.resume_failed';

    // Scope only changes Route B routing, not the schedule identity; keying by
    // scope would let a crafted callback race the same row through two suffixes.
    const writeKey = `${larkAppId}\0${scheduleId}`;
    return withScheduleWriteLock(writeKey, locale, async () => {
      const client = deps.createClient(larkAppId);
      // Pre-POST snapshot — needed both to confirm the schedule still exists
      // AND to synthesize the new-state row in-process so we don't pay the
      // cost (or race) of a second GET on the happy pause path.
      const pre = await safeGetSchedulesList(client, locale, listPathSuffix);
      if ('errorResult' in pre) return pre.errorResult;
      const before = pre.tasks.find(t => t.id === scheduleId);
      if (!before) {
        return errorToast('card.dashboard.schedules.schedule_not_found', undefined, locale);
      }

      // Client-side `disabled` is UX only; replayed or crafted callbacks can
      // still arrive. Re-run the same availability matrix server-side and
      // fail closed before POSTing.
      const beforeMatrix = computeButtonAvailability(before);
      const buttonState = verb === 'pause' ? beforeMatrix.pause : beforeMatrix.resume;
      if (buttonState.enabled !== true) {
        // Reuse the same reasonKey → i18n mapping the builder uses
        // for the inline disabled-button note so toast text matches what
        // the user already sees on the card. NEVER POST; NEVER redraw.
        const mappedKey = verb === 'pause'
          ? mapPauseDisabledReason(buttonState.reasonKey) ?? failedKey
          : mapResumeDisabledReason(buttonState.reasonKey) ?? failedKey;
        return errorToast(mappedKey, undefined, locale);
      }

      // Route B owner routing is the authority on whether this schedule can be
      // toggled; the IM layer only sanitizes the routing key and state matrix.
      let resp: Awaited<ReturnType<DaemonClient['request']>>;
      try {
        resp = await client.request({
          method: 'POST',
          path: `/__daemon/schedules/${encodeURIComponent(scheduleId)}/${verb}${writePathSuffix}`,
        });
      } catch (e) {
        return errorToast(failedKey, { reason: formatCaughtError(e) }, locale);
      }
      const failureReason = routeBWriteFailureReason(resp);
      if (failureReason) {
        // Preserve user state — do NOT redraw card on failure.
        return errorToast(failedKey, { reason: failureReason }, locale);
      }

      if (verb === 'pause') {
        // Pause makes nextRunAt irrelevant — the scheduler stops emitting
        // until the task is resumed — so an in-process overlay is safe.
        const synth: ScheduleCardTaskInput = { ...before, enabled: false };
        const detail = toScheduleDetailDto(synth, { nowMs: now() });
        const cardJson = buildSchedulesDetailCard(detail, {
          invokerOpenId: operatorOpenId,
          locale,
          origin: navOrigin,
          pageSize: navPageSize,
          sourcePage: navPage,
          scope: navScope,
        });
        return { card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> } };
      }

      // RESUME — nextRunAt MUST be recomputed by the real scheduler's
      // computeNextRun (cron / interval logic lives in scheduler.ts). We
      // do a 2nd GET to read the freshly-recomputed row. If that GET
      // fails or the row is missing, fall back to a `{...before, enabled:
      // true}` synth — the row will still be functional, just with a
      // possibly-stale nextRunAt for one render cycle. The next user
      // interaction (refresh / back-to-list / another detail click) will
      // converge it.
      const postRefetch = await safeGetSchedulesList(client, locale, listPathSuffix);
      let after: ScheduleCardTaskInput | undefined;
      if ('errorResult' in postRefetch) {
        after = undefined;
      } else {
        after = postRefetch.tasks.find(t => t.id === scheduleId);
      }
      if (!after) {
        // Resume succeeded upstream but refetch could not surface the new row.
        // Render a valid card; nextRunAt may be stale until the next refresh.
        after = { ...before, enabled: true };
      }
      const detail = toScheduleDetailDto(after, { nowMs: now() });
      const cardJson = buildSchedulesDetailCard(detail, {
        invokerOpenId: operatorOpenId,
        locale,
        origin: navOrigin,
        pageSize: navPageSize,
        sourcePage: navPage,
        scope: navScope,
      });
      return { card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> } };
    });
  }

  // ─── 3c) DELIVERY — switch origin ↔ new-topic synchronously ──────────
  if (action === SCHEDULES_ACTION_DELIVERY) {
    const scheduleId = readOwnString(value, 'schedule_id');
    if (!isSafeScheduleId(scheduleId)) {
      return errorToast('card.dashboard.schedules.schedule_not_found', undefined, locale);
    }
    const rawTargetDelivery = readOwnString(value, 'target_delivery');
    const rawTargetPosition = readOwnString(value, 'target_position');
    const legacyTarget = rawTargetDelivery === 'origin'
      ? 'topic'
      : rawTargetDelivery === 'new-topic' ? 'top-level' : undefined;
    const targetPosition =
      rawTargetPosition === 'top-level'
      || rawTargetPosition === 'topic'
      || rawTargetPosition === 'new-topic'
      || rawTargetPosition === 'task'
        ? rawTargetPosition
        : legacyTarget;
    if (!targetPosition) {
      return ackToast('card.dashboard.settings.invalid_action', locale);
    }
    const failedKey = 'card.dashboard.schedules.delivery_failed';

    // Scope only changes Route B routing, not the schedule identity; keying by
    // scope would let a crafted callback race the same row through two suffixes.
    const writeKey = `${larkAppId}\0${scheduleId}`;
    return withScheduleWriteLock(writeKey, locale, async () => {
      const client = deps.createClient(larkAppId);
      const pre = await safeGetSchedulesList(client, locale, listPathSuffix);
      if ('errorResult' in pre) return pre.errorResult;
      const before = pre.tasks.find(t => t.id === scheduleId);
      if (!before) {
        return errorToast('card.dashboard.schedules.schedule_not_found', undefined, locale);
      }

      // Server-side action matrix for delivery mirrors pause/resume: the card
      // paint is UX only. Re-read the latest row and verify this exact target
      // is still a legal transition before calling the owner daemon.
      const deliveryState = computeDeliveryButtonAvailability(before, targetPosition);
      if (deliveryState.enabled !== true) {
        const mappedKey = mapDeliveryDisabledReason(deliveryState.reasonKey) ?? failedKey;
        return errorToast(mappedKey, undefined, locale);
      }

      let resp: Awaited<ReturnType<DaemonClient['request']>>;
      try {
        resp = await client.request({
          method: 'POST',
          path: `/__daemon/schedules/${encodeURIComponent(scheduleId)}/delivery${writePathSuffix}`,
          body: { executionPosition: targetPosition },
        });
      } catch (e) {
        return errorToast(failedKey, { reason: formatCaughtError(e) }, locale);
      }
      const failureReason = routeBWriteFailureReason(resp);
      if (failureReason) {
        return errorToast(failedKey, { reason: failureReason }, locale);
      }

      const responsePositionBody = readOwnString(resp.body, 'executionPosition');
      const responsePosition =
        responsePositionBody === 'topic'
        || responsePositionBody === 'top-level'
        || responsePositionBody === 'new-topic'
        || responsePositionBody === 'task'
          ? responsePositionBody
          : targetPosition;
      const postRefetch = await safeGetSchedulesList(client, locale, listPathSuffix);
      let after: ScheduleCardTaskInput | undefined;
      if (!('errorResult' in postRefetch)) {
        after = postRefetch.tasks.find(t => t.id === scheduleId);
      }
      if (!after) {
        after = synthesizeScheduleDeliveryFallback(before, responsePosition);
      }
      const detail = toScheduleDetailDto(after, { nowMs: now() });
      const cardJson = buildSchedulesDetailCard(detail, {
        invokerOpenId: operatorOpenId,
        locale,
        origin: navOrigin,
        pageSize: navPageSize,
        sourcePage: navPage,
        scope: navScope,
      });
      return { card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> } };
    });
  }

  const client = deps.createClient(larkAppId);

  // ─── 3d) BACK TO LIST — rebuild list card at the source page ─────────
  if (action === SCHEDULES_ACTION_BACK_TO_LIST) {
    const r = await safeGetSchedulesList(client, locale, listPathSuffix);
    if ('errorResult' in r) return r.errorResult;
    const cardJson = buildSchedulesCard(
      r.tasks,
      {
        invokerOpenId: operatorOpenId,
        locale,
        page: navPage ?? 1,
        pageSize: navPageSize,
        origin: navOrigin,
        scope: navScope,
        droppedTaskCount: r.droppedTaskCount,
      },
      now(),
    );
    return { card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> } };
  }

  // ─── 3e) REFRESH + PAGE actions ─────────────────────────────────────
  // `action` is already constrained to validActions above; the only ones
  // left here are REFRESH + PAGE (the other 4 returned early).
  let page = 1;
  if (action === SCHEDULES_ACTION_PAGE) {
    // Page comes from value.page (prev/next button) OR action.option
    // (select_static "jump to page" picker). Only prefer value.page when it is
    // a non-empty string so an empty value.page never masks action.option.
    const rawValuePage = readOwnString(value, 'page');
    const rawOptionPage = readOwnString(actionObj, 'option');
    const raw = rawValuePage && rawValuePage.length > 0 ? rawValuePage : rawOptionPage;
    const parsed = parseStrictPositiveInt(raw);
    if (parsed !== undefined) page = parsed;
  }

  const r = await safeGetSchedulesList(client, locale, listPathSuffix);
  if ('errorResult' in r) return r.errorResult;
  const cardJson = buildSchedulesCard(
    r.tasks,
    {
      invokerOpenId: operatorOpenId,
      locale,
      page,
      pageSize: navPageSize,
      origin: navOrigin,
      scope: navScope,
      droppedTaskCount: r.droppedTaskCount,
    },
    now(),
  );
  return {
    card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> },
  };
}

/**
 * GET `/__daemon/schedules-list` and surface non-200 / malformed / network
 * errors as caller-facing error toasts. Returns either `{ tasks }` or
 * `{ errorResult }` — exactly one is set.
 *
 * createDaemonClient.request does NOT throw on 4xx/5xx — it resolves with
 * the response. Check response structure, `status === 200`, `body.ok !== false`,
 * and `schedules` array shape explicitly so backend errors never degrade into a
 * fake empty list or uncaught runtime exception.
 */
async function safeGetSchedulesList(
  client: DaemonClient,
  locale: Locale,
  pathSuffix: string = '',
): Promise<(SchedulesListData & { tasks: ReadonlyArray<ScheduleCardTaskInput> }) | { errorResult: SchedulesCardHandlerResult }> {
  let response: Awaited<ReturnType<DaemonClient['request']>>;
  try {
    response = await client.request({ method: 'GET', path: `/__daemon/schedules-list${pathSuffix}` });
  } catch (e) {
    return { errorResult: errorToast('card.dashboard.schedules.list_failed', { reason: formatCaughtError(e) }, locale) };
  }
  const parsed = parseSchedulesListResponse(response);
  if (!parsed.ok) {
    return { errorResult: errorToast('card.dashboard.schedules.list_failed', { reason: parsed.reason }, locale) };
  }
  return { tasks: parsed.tasks, droppedTaskCount: parsed.droppedTaskCount };
}
