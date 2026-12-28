/**
 * Groups dashboard card.
 *
 * List view + detail/manage view. The list stays compact (5/page); the
 * detail card carries per-bot membership / oncall / role management actions.
 *
 * Global dashboard scope: `/dashboard` renders the full groups matrix. The
 * row view summarizes coverage across all bot columns (joined/total) instead
 * of pretending the matrix has a single caller-bot column.
 *
 * Security:
 *  - `invokerOpenId` is the invoking admin's `ou_*` (invoker-lock anchor).
 *  - Admin gate runs at the command entry AND on every callback.
 *  - sender union_id NEVER lands on action.value.
 *
 * Response: success returns `{ card }` only (no toast) — single-pass render,
 * no stale-frame flash. Errors / permission denials return `{ toast }`.
 *
 * Sort order: keep model output order verbatim; resorting in the card would
 * silently diverge from the Web Dashboard.
 */

import { isDashboardAdmin } from '../../dashboard/dashboard-admins.js';
import type {
  GroupCoverageStatus,
  GroupDetailMemberDto,
  GroupRowDto,
  GroupsBotInput,
  GroupsChatInput,
} from '../../dashboard/groups-card-model.js';
import { buildGroupDetail, buildGroupRow } from '../../dashboard/groups-card-model.js';
import type { DaemonClient } from '../../dashboard/daemon-internal-client.js';
import { type Locale, t } from '../../i18n/index.js';

import type { CardActionData } from './card-handler.js';
import { BACK_TO_OVERVIEW_ACTION, DASH_PAGE_SIZE, JUMP_PAGE_MAX_OPTIONS, ackToast, errorToast, escapeLarkMd, type DashCardHandlerResult } from './dash-card-common.js';

export const GROUPS_ACTION_REFRESH = 'dash_groups_refresh' as const;
export const GROUPS_ACTION_PAGE = 'dash_groups_page' as const;
export const GROUPS_ACTION_DETAIL = 'dash_groups_detail' as const;
export const GROUPS_ACTION_BACK_TO_LIST = 'dash_groups_back_to_list' as const;
export const GROUPS_ACTION_ADD_BOT = 'dash_groups_add_bot' as const;
export const GROUPS_ACTION_LEAVE_BOT = 'dash_groups_leave_bot' as const;
export const GROUPS_ACTION_ONCALL_BIND = 'dash_groups_oncall_bind' as const;
export const GROUPS_ACTION_ONCALL_UNBIND = 'dash_groups_oncall_unbind' as const;
export const GROUPS_ACTION_ROLE_OPEN = 'dash_groups_role_open' as const;
export const GROUPS_ACTION_ROLE_SAVE = 'dash_groups_role_save' as const;
export const GROUPS_ACTION_ROLE_DELETE = 'dash_groups_role_delete' as const;
export const GROUPS_ACTION_PROJECT_ROLES = 'dash_groups_project_roles' as const;

const MAX_PAGE_SIZE = 100;
// 与 dashboard 项目群写入接口的 workerAppIds 上限保持一致。
const MAX_PROJECT_WORKERS = 64;

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  if (!hasOwn(obj, key)) return undefined;
  const v = obj[key];
  return typeof v === 'string' ? v : undefined;
}

function escapeCardMd(text: string, opts?: { singleLine?: boolean }): string {
  const singleLine = opts?.singleLine ?? true;
  const sanitized = singleLine
    ? text
        .replace(/^[\r\n\u0000-\u001f\u007f]+|[\r\n\u0000-\u001f\u007f]+$/g, '')
        .replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ')
    : text
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  return escapeLarkMd(sanitized).replace(/([\[\]()])/g, '\\$1');
}

function isSafePathSegment(id: string): boolean {
  if (typeof id !== 'string' || id.length === 0) return false;
  if (id === '.' || id === '..') return false;
  return !/[\/\\?%#\s\u0000-\u001f\u007f]/.test(id);
}

function isSafeWorkingDir(dir: string): boolean {
  if (typeof dir !== 'string' || dir.length === 0) return false;
  // workingDir 位于 JSON body，由 daemon 的 validateWorkingDir 按既有信任模型
  // 校验存在性；相对路径、~ 和 .. 都可能是用户显式选择的合法路径，不能在卡片层
  // 另加一套更严的路径语法。这里只拦截会破坏表单/日志文本的控制字符。
  return !/[\u0000-\u001f\u007f]/.test(dir);
}

function parseStrictPositiveInt(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return undefined;
  return n;
}

function normalizeOptionalPage(page: number | undefined): number | undefined {
  if (typeof page !== 'number' || !Number.isFinite(page)) return undefined;
  const n = Math.floor(page);
  if (!Number.isSafeInteger(n) || n < 1) return undefined;
  return n;
}

function normalizeProjectWorkerAppIds(ids: ReadonlyArray<string> | undefined): string[] {
  if (!Array.isArray(ids)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!isSafePathSegment(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_PROJECT_WORKERS) break;
  }
  return out;
}

function formatThrownError(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  if (isPlainRecord(e) && hasOwn(e, 'message') && typeof e.message === 'string' && e.message.length > 0) {
    return e.message;
  }
  if (typeof e === 'string' && e.length > 0) return e;
  if (e === null || e === undefined) return 'unknown_error';
  return String(e);
}

/** Mapping from coverage status to a stable colour-emoji prefix. Pure. */
function statusIcon(status: string): string {
  switch (status) {
    case 'in':      return '🟢';
    case 'out':     return '⚪';
    case 'unknown': return '🟡';
    case 'error':   return '🔴';
    default:        return '⚫';
  }
}

/** Translate coverage status to its localized label. */
function statusLabel(status: string, locale: Locale): string {
  switch (status) {
    case 'in':      return t('card.dashboard.groups.status.in', undefined, locale);
    case 'out':     return t('card.dashboard.groups.status.out', undefined, locale);
    case 'unknown': return t('card.dashboard.groups.status.unknown', undefined, locale);
    case 'error':   return t('card.dashboard.groups.status.error', undefined, locale);
    default:        return t('card.dashboard.groups.status.unknown', undefined, locale);
  }
}

export interface BuildGroupsCardOpts {
  invokerOpenId: string;
  locale: Locale;
  /** 1-based page index. Caller clamps; this just renders what's given. */
  page: number;
  /** Page size override, threaded through every button value. */
  pageSize?: number;
  /** Navigation origin. `'overview'` means this card was opened via
   *  `/dashboard overview` → goto groups; the footer renders an extra
   *  "🔙 返回总览" button, and every button.value carries `origin=overview`
   *  to keep that affordance across rebuilds. Undefined → standalone card,
   *  no overview link. */
  origin?: 'overview' | 'project_roles';
  /** Dashboard scope. `'global'` returns the full groups matrix rather than
   *  the caller-bot scoped matrix. */
  scope?: 'global';
}

interface GroupsNavOpts {
  invokerOpenId: string;
  locale: Locale;
  page?: number;
  pageSize?: number;
  origin?: 'overview' | 'project_roles';
  scope?: 'global';
  projectCoordinatorAppId?: string;
  projectWorkerAppIds?: string[];
}

type GroupsMatrix = {
  chats: ReadonlyArray<GroupsChatInput>;
  bots: ReadonlyArray<GroupsBotInput>;
};

function clampPageSize(pageSize: number | undefined): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize) || pageSize < 1) return DASH_PAGE_SIZE;
  return Math.min(Math.floor(pageSize), MAX_PAGE_SIZE);
}

function buildNavFields(opts: {
  pageSize?: number;
  origin?: 'overview' | 'project_roles';
  scope?: 'global';
  projectCoordinatorAppId?: string;
  projectWorkerAppIds?: string[];
}): Record<string, string> {
  const navFields: Record<string, string> = {};
  const effectivePageSize = clampPageSize(opts.pageSize);
  if (opts.origin === 'overview') navFields.origin = 'overview';
  if (opts.origin === 'project_roles') {
    navFields.origin = 'project_roles';
    const coordinatorId = typeof opts.projectCoordinatorAppId === 'string'
      ? opts.projectCoordinatorAppId.trim()
      : '';
    if (isSafePathSegment(coordinatorId)) {
      navFields.project_coordinator_app_id = coordinatorId;
    }
    const workerIds = normalizeProjectWorkerAppIds(opts.projectWorkerAppIds);
    if (workerIds.length > 0) navFields.project_worker_app_ids = workerIds.join(',');
  }
  if (effectivePageSize !== DASH_PAGE_SIZE) navFields.page_size = String(effectivePageSize);
  if (opts.scope === 'global') navFields.dashboard_scope = 'global';
  return navFields;
}

/** Build the groups list card JSON. Pure (composes + paginates + renders). */
export function buildGroupsCard(
  matrix: GroupsMatrix,
  opts: BuildGroupsCardOpts,
): string {
  const effectivePageSize = clampPageSize(opts.pageSize);

  // Project EVERY chat into a row DTO ourselves rather than going through
  // `buildGroupRows`, because the pipeline helper also paginates and would
  // silently clip the card list. The model owns the
  // canonical sort — we walk `matrix.chats` verbatim, no client re-sort.
  const allRows: GroupRowDto[] = matrix.chats.map(c => buildGroupRow(c, matrix.bots));

  // Header counts before pagination.
  const total = allRows.length;
  const joined = allRows.reduce(
    (n, r) => (aggregateCoverageStatus(r.coverage) === 'in' ? n + 1 : n),
    0,
  );
  const missing = total - joined;

  // Paginate the DTO list (mirror paginateGroups semantics on the projected rows).
  const totalPages = Math.max(1, Math.ceil(total / effectivePageSize));
  let activePage = Number.isFinite(opts.page) ? Math.floor(opts.page) : 1;
  if (activePage < 1) activePage = 1;
  if (activePage > totalPages) activePage = totalPages;
  const start = (activePage - 1) * effectivePageSize;
  const pageItems = allRows.slice(start, start + effectivePageSize);

  // Plumb origin + page_size + scope into every button.value so refresh/page
  // rebuilds keep the same dashboard context.
  const navFields = buildNavFields({ pageSize: effectivePageSize, origin: opts.origin, scope: opts.scope });

  const elements: unknown[] = [];

  // Sub-header — counts + page indicator.
  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: t(
        'card.dashboard.groups.count_summary',
        {
          total: String(total),
          joined: String(joined),
          missing: String(missing),
          page: String(activePage),
          totalPages: String(totalPages),
        },
        opts.locale,
      ),
    },
  });

  elements.push({ tag: 'hr' });

  if (pageItems.length === 0) {
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: t('card.dashboard.groups.empty', undefined, opts.locale),
      },
    });
  } else {
    for (const row of pageItems) {
      elements.push(...renderRow(row, opts.locale, {
        invokerOpenId: opts.invokerOpenId,
        page: activePage,
        navFields,
      }));
    }
  }

  elements.push({ tag: 'hr' });

  // Pagination + refresh.
  const actions: unknown[] = [];
  if (totalPages > 1) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.groups.prev', undefined, opts.locale) },
      type: 'default',
      disabled: activePage <= 1,
      value: {
        action: GROUPS_ACTION_PAGE,
        invoker_open_id: opts.invokerOpenId,
        page: String(Math.max(1, activePage - 1)),
        ...navFields,
      },
    });
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.groups.next', undefined, opts.locale) },
      type: 'default',
      disabled: activePage >= totalPages,
      value: {
        action: GROUPS_ACTION_PAGE,
        invoker_open_id: opts.invokerOpenId,
        page: String(Math.min(totalPages, activePage + 1)),
        ...navFields,
      },
    });
    // "Jump to page" select — same action as prev/next, page comes via
    // action.option instead of value.page. Handler reads `value.page ??
    // action.option ?? '1'` so both paths converge on one branch. Capped at
    // JUMP_PAGE_MAX_OPTIONS to keep payload small / inside Lark's option
    // limit (above the cap, prev/next still works).
    if (totalPages > 2 && totalPages <= JUMP_PAGE_MAX_OPTIONS) {
      const options = Array.from({ length: totalPages }, (_, i) => {
        const n = i + 1;
        return {
          text: { tag: 'plain_text', content: t('card.dashboard.groups.jump_page', { n: String(n), total: String(totalPages) }, opts.locale) },
          value: String(n),
        };
      });
      actions.push({
        tag: 'select_static',
        placeholder: {
          tag: 'plain_text',
          content: t('card.dashboard.groups.jump_page', { n: String(activePage), total: String(totalPages) }, opts.locale),
        },
        initial_option: String(activePage),
        options,
        value: {
          action: GROUPS_ACTION_PAGE,
          invoker_open_id: opts.invokerOpenId,
          ...navFields,
        },
      });
    }
  }
  actions.push({
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.dashboard.groups.refresh', undefined, opts.locale) },
    type: 'default',
    value: {
      action: GROUPS_ACTION_REFRESH,
      invoker_open_id: opts.invokerOpenId,
      ...navFields,
    },
  });
  // Overview drilldown only — "🔙 返回总览" reuses the overview-refresh
  // action; card-handler routes by action prefix, so dispatch lands on
  // overview-card.ts which rebuilds the parent card cleanly.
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
      title: { tag: 'plain_text', content: t('card.dashboard.groups.title', undefined, opts.locale) },
      template: 'blue',
    },
    elements,
  });
}

export function buildGroupsDetailCard(
  matrix: GroupsMatrix,
  chat: GroupsChatInput,
  opts: GroupsNavOpts,
): string {
  const detail = buildGroupDetail(chat, matrix.bots);
  const displayName = detail.name && detail.name !== detail.chatId
    ? detail.name
    : t('card.dashboard.groups.unnamed', undefined, opts.locale);
  const navFields = buildNavFields({ pageSize: opts.pageSize, origin: opts.origin, scope: opts.scope });
  const normalizedPage = normalizeOptionalPage(opts.page);
  const backValue = {
    action: GROUPS_ACTION_BACK_TO_LIST,
    invoker_open_id: opts.invokerOpenId,
    ...(normalizedPage !== undefined ? { page: String(normalizedPage) } : {}),
    ...navFields,
  };

  const elements: unknown[] = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content:
          `**${escapeCardMd(displayName, { singleLine: true })}**` +
          `\n<font color="grey">${escapeCardMd(detail.chatId, { singleLine: true })} · ${escapeCardMd(
            t('card.dashboard.groups.joined_ratio', {
              joined: String(detail.members.filter(m => m.status === 'in').length),
              total: String(detail.members.length),
            }, opts.locale),
            { singleLine: true },
          )}</font>`,
      },
    },
    { tag: 'hr' },
  ];

  for (const member of detail.members) {
    elements.push(...renderDetailMember(detail.chatId, member, opts, navFields));
  }

  elements.push({ tag: 'hr' });
  const footerActions: unknown[] = [{
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.dashboard.groups.btn.back', undefined, opts.locale) },
    type: 'default',
    value: backValue,
  }];
  if (opts.origin === 'overview') {
    footerActions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.overview.back_button', undefined, opts.locale) },
      type: 'default',
      value: { action: BACK_TO_OVERVIEW_ACTION, invoker_open_id: opts.invokerOpenId },
    });
  }
  elements.push({ tag: 'action', actions: footerActions });
  elements.push({
    tag: 'note',
    elements: [
      { tag: 'lark_md', content: t('card.dashboard.settings.footer.security', undefined, opts.locale) },
    ],
  });

  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: t('card.dashboard.groups.detail.title', undefined, opts.locale) },
      template: 'blue',
    },
    elements,
  });
}

export interface ProjectGroupRolesConfig {
  coordinatorAppId: string;
  workerAppIds: string[];
}

/** Focused project-group role surface. It deliberately exposes only role
 * editing for the configured coordinator/workers; membership, oncall and
 * project content remain in their existing control surfaces. */
export function buildProjectGroupRolesCard(
  matrix: GroupsMatrix,
  chat: GroupsChatInput,
  project: ProjectGroupRolesConfig,
  opts: Omit<GroupsNavOpts, 'origin' | 'projectCoordinatorAppId' | 'projectWorkerAppIds'>,
): string {
  const normalizedWorkerIds = normalizeProjectWorkerAppIds(project.workerAppIds);
  const coordinatorId = typeof project.coordinatorAppId === 'string' ? project.coordinatorAppId.trim() : '';
  const projectIds = [...new Set([coordinatorId, ...normalizedWorkerIds].filter(Boolean))];
  const projectBots = matrix.bots.filter(bot => projectIds.includes(bot.larkAppId));
  const detail = buildGroupDetail(chat, projectBots);
  const navOpts: GroupsNavOpts = {
    ...opts,
    origin: 'project_roles',
    projectCoordinatorAppId: coordinatorId,
    projectWorkerAppIds: normalizedWorkerIds,
  };
  const navFields = buildNavFields(navOpts);
  const displayName = detail.name && detail.name !== detail.chatId
    ? detail.name
    : t('card.dashboard.groups.unnamed', undefined, opts.locale);
  const elements: unknown[] = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**${escapeCardMd(displayName, { singleLine: true })}**\n<font color="grey">${escapeCardMd(t('card.dashboard.groups.project_roles.help', undefined, opts.locale), { singleLine: true })}</font>`,
      },
    },
    { tag: 'hr' },
  ];
  for (const member of detail.members) {
    const isCoordinator = member.larkAppId === coordinatorId;
    const roleKind = t(
      isCoordinator ? 'card.dashboard.groups.project_roles.coordinator' : 'card.dashboard.groups.project_roles.worker',
      undefined,
      opts.locale,
    );
    const roleState = member.hasRole
      ? t('card.dashboard.groups.role_configured', undefined, opts.locale)
      : t('card.dashboard.groups.project_roles.inherited', undefined, opts.locale);
    const valueBase = {
      action: GROUPS_ACTION_ROLE_OPEN,
      invoker_open_id: opts.invokerOpenId,
      chat_id: chat.chatId,
      app_id: member.larkAppId,
      ...navFields,
    };
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `${member.status === 'in' ? '🟢' : '⚪'} **${escapeCardMd(member.botName, { singleLine: true })}** · <font color="${isCoordinator ? 'purple' : 'blue'}">${escapeCardMd(roleKind, { singleLine: true })}</font>\n<font color="grey">${escapeCardMd(roleState, { singleLine: true })}</font>`,
      },
    });
    elements.push({
      tag: 'action',
      actions: [{
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.dashboard.groups.project_roles.edit', undefined, opts.locale) },
        type: isCoordinator ? 'primary' : 'default',
        disabled: member.status !== 'in',
        value: valueBase,
      }],
    });
  }
  if (detail.members.length === 0) {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: t('card.dashboard.groups.project_roles.empty', undefined, opts.locale) },
    });
  }
  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'action',
    actions: [{
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.groups.refresh', undefined, opts.locale) },
      type: 'default',
      value: {
        action: GROUPS_ACTION_PROJECT_ROLES,
        invoker_open_id: opts.invokerOpenId,
        chat_id: chat.chatId,
        ...navFields,
      },
    }],
  });
  elements.push({
    tag: 'note',
    elements: [{ tag: 'lark_md', content: t('card.dashboard.groups.project_roles.footer', undefined, opts.locale) }],
  });
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: t('card.dashboard.groups.project_roles.title', undefined, opts.locale) },
      template: 'purple',
    },
    elements,
  });
}

function renderDetailMember(
  chatId: string,
  member: GroupDetailMemberDto,
  opts: GroupsNavOpts,
  navFields: Record<string, string>,
): unknown[] {
  const status = member.status;
  const icon = statusIcon(status);
  const roleLabel = member.hasRole
    ? t('card.dashboard.groups.role_configured', undefined, opts.locale)
    : t('card.dashboard.groups.role_empty', undefined, opts.locale);
  const oncallLabel = member.oncallWorkingDir !== null
    ? t('card.dashboard.groups.oncall_enabled', { workingDir: member.oncallWorkingDir || '-' }, opts.locale)
    : t('card.dashboard.groups.oncall_disabled', undefined, opts.locale);
  const secondary = [
    statusLabel(status, opts.locale),
    roleLabel,
    oncallLabel,
    member.isOwnerBot ? t('card.dashboard.groups.owner_bot', undefined, opts.locale) : undefined,
  ].filter((x): x is string => typeof x === 'string' && x.length > 0);
  const normalizedPage = normalizeOptionalPage(opts.page);
  const valueBase = {
    invoker_open_id: opts.invokerOpenId,
    chat_id: chatId,
    app_id: member.larkAppId,
    ...(normalizedPage !== undefined ? { page: String(normalizedPage) } : {}),
    ...navFields,
  };
  const actions: unknown[] = [];

  const extraElements: unknown[] = [];
  if (status === 'in') {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.groups.btn.role', undefined, opts.locale) },
      type: 'default',
      value: { action: GROUPS_ACTION_ROLE_OPEN, ...valueBase },
    });
    if (member.oncallWorkingDir !== null) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.dashboard.groups.btn.oncall_unbind', undefined, opts.locale) },
        type: 'danger',
        value: { action: GROUPS_ACTION_ONCALL_UNBIND, ...valueBase },
      });
    } else {
      // One bind form per member; names must be card-unique (Feishu 200530).
      const nameSuffix = oncallFormNameSuffix(member.larkAppId);
      extraElements.push({
        tag: 'form',
        name: `groups_oncall_form_${nameSuffix}`,
        elements: [
          {
            tag: 'input',
            name: `working_dir_${nameSuffix}`,
            placeholder: {
              tag: 'plain_text',
              content: t('card.dashboard.groups.working_dir_placeholder', undefined, opts.locale),
            },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.dashboard.groups.btn.oncall_bind', undefined, opts.locale) },
            type: 'primary',
            name: `groups_oncall_bind_${nameSuffix}`,
            action_type: 'form_submit',
            value: { action: GROUPS_ACTION_ONCALL_BIND, ...valueBase },
          },
        ],
      });
    }
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.groups.btn.leave_bot', undefined, opts.locale) },
      type: 'danger',
      confirm: {
        title: { tag: 'plain_text', content: t('card.dashboard.groups.confirm.leave.title', undefined, opts.locale) },
        text: {
          tag: 'plain_text',
          content: t('card.dashboard.groups.confirm.leave.text', { bot: member.botName }, opts.locale),
        },
      },
      value: { action: GROUPS_ACTION_LEAVE_BOT, ...valueBase },
    });
  } else {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.groups.btn.add_bot', undefined, opts.locale) },
      type: 'primary',
      value: { action: GROUPS_ACTION_ADD_BOT, ...valueBase },
    });
  }

  return [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content:
          `${icon} **${escapeCardMd(member.botName, { singleLine: true })}** ` +
          `<font color="grey">${escapeCardMd(member.larkAppId.slice(-6), { singleLine: true })}</font>` +
          `\n<font color="grey">${escapeCardMd(secondary.join(' · '), { singleLine: true })}</font>`,
      },
    },
    {
      tag: 'action',
      actions,
    },
    ...extraElements,
  ];
}

export function buildGroupsRoleCard(
  chat: GroupsChatInput,
  member: GroupDetailMemberDto,
  roleContent: string,
  opts: GroupsNavOpts,
): string {
  const displayName = chat.name && chat.name !== chat.chatId
    ? chat.name
    : t('card.dashboard.groups.unnamed', undefined, opts.locale);
  const navFields = buildNavFields({
    pageSize: opts.pageSize,
    origin: opts.origin,
    scope: opts.scope,
    projectCoordinatorAppId: opts.projectCoordinatorAppId,
    projectWorkerAppIds: opts.projectWorkerAppIds,
  });
  const normalizedPage = normalizeOptionalPage(opts.page);
  const valueBase = {
    invoker_open_id: opts.invokerOpenId,
    chat_id: chat.chatId,
    app_id: member.larkAppId,
    ...(normalizedPage !== undefined ? { page: String(normalizedPage) } : {}),
    ...navFields,
  };
  const elements: unknown[] = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content:
          `**${escapeCardMd(displayName, { singleLine: true })} · ${escapeCardMd(member.botName, { singleLine: true })}**` +
          `\n<font color="grey">${escapeCardMd(chat.chatId, { singleLine: true })} · ${escapeCardMd(member.larkAppId, { singleLine: true })}</font>`,
      },
    },
    { tag: 'hr' },
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content:
          `**${t('card.dashboard.groups.current_role', undefined, opts.locale)}**` +
          `\n${roleContent.trim().length > 0
            ? escapeCardMd(roleContent, { singleLine: false })
            : `_${escapeCardMd(t('card.dashboard.groups.current_role_empty', undefined, opts.locale), { singleLine: true })}_`}`,
      },
    },
    { tag: 'hr' },
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**${t('card.dashboard.groups.edit_role', undefined, opts.locale)}**`,
      },
    },
    {
      tag: 'form',
      name: 'groups_role_form',
      elements: [
        {
          tag: 'input',
          name: 'role',
          default_value: roleContent,
          placeholder: { tag: 'plain_text', content: t('card.dashboard.groups.role_placeholder', undefined, opts.locale) },
          input_type: 'multiline_text',
          rows: 8,
          max_rows: 12,
          auto_resize: true,
          width: 'fill',
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: t('card.dashboard.groups.btn.role_save', undefined, opts.locale) },
          type: 'primary',
          name: 'groups_role_save',
          action_type: 'form_submit',
          value: { action: GROUPS_ACTION_ROLE_SAVE, ...valueBase },
        },
      ],
    },
    {
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: t('card.dashboard.groups.btn.role_delete', undefined, opts.locale) },
          type: 'danger',
          disabled: roleContent.trim().length === 0,
          value: { action: GROUPS_ACTION_ROLE_DELETE, ...valueBase },
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: t('card.dashboard.groups.btn.back', undefined, opts.locale) },
          type: 'default',
          value: {
            action: opts.origin === 'project_roles' ? GROUPS_ACTION_PROJECT_ROLES : GROUPS_ACTION_DETAIL,
            ...valueBase,
          },
        },
      ],
    },
  ];

  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: t('card.dashboard.groups.role.title', undefined, opts.locale) },
      template: 'blue',
    },
    elements,
  });
}

function renderRow(
  row: GroupRowDto,
  locale: Locale,
  ctx: { invokerOpenId: string; page: number; navFields: Record<string, string> },
): unknown[] {
  const status = aggregateCoverageStatus(row.coverage);
  const icon = statusIcon(status);

  // Primary: status icon + bold name (or unnamed fallback) + grey id suffix.
  const displayName = row.name && row.name !== row.chatId
    ? row.name
    : t('card.dashboard.groups.unnamed', undefined, locale);
  const idSuffix = row.chatIdSuffix
    ? ` <font color="grey">${escapeCardMd(row.chatIdSuffix, { singleLine: true })}</font>`
    : '';

  // Secondary: aggregate coverage across all bot columns.
  const secondaryParts: string[] = [
    t('card.dashboard.groups.coverage_label', { status: statusLabel(status, locale) }, locale),
    t(
      'card.dashboard.groups.joined_ratio',
      { joined: String(row.totalBots - row.missingCount), total: String(row.totalBots) },
      locale,
    ),
  ];

  const secondary = `\n<font color="grey">${escapeCardMd(secondaryParts.join(' · '), { singleLine: true })}</font>`;

  return [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content:
          `${icon} **${escapeCardMd(displayName, { singleLine: true })}**${idSuffix}` + secondary,
      },
    },
    {
      tag: 'action',
      actions: [{
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.dashboard.groups.row_manage', undefined, locale) },
        type: 'default',
        value: {
          action: GROUPS_ACTION_DETAIL,
          invoker_open_id: ctx.invokerOpenId,
          chat_id: row.chatId,
          page: String(ctx.page),
          ...ctx.navFields,
        },
      }],
    },
  ];
}

function aggregateCoverageStatus(cells: ReadonlyArray<GroupRowDto['coverage'][number]>): GroupCoverageStatus {
  if (cells.length === 0) return 'unknown';
  if (cells.some(c => c.status === 'error')) return 'error';
  if (cells.some(c => c.status === 'unknown')) return 'unknown';
  if (cells.every(c => c.status === 'in')) return 'in';
  return 'out';
}

/** ─── Handler ─────────────────────────────────────────────────────────── */

export interface GroupsCardHandlerDeps {
  getOwnerOpenId?: (larkAppId: string) => string | undefined;
  getDashboardAdminOpenIds?: (larkAppId: string) => ReadonlyArray<string> | undefined;
  createClient: (larkAppId: string) => DaemonClient;
  locale?: Locale;
}

export type GroupsCardHandlerResult = DashCardHandlerResult;

function cardResult(cardJson: string): GroupsCardHandlerResult {
  return {
    card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> },
  };
}

function matrixFromBody(body: unknown): GroupsMatrix | undefined {
  if (!isPlainRecord(body)) return undefined;
  if (hasOwn(body, 'error') && Boolean(body.error)) return undefined;
  if (hasOwn(body, 'ok') && body.ok !== true) return undefined;
  if (!hasOwn(body, 'chats') || !Array.isArray(body.chats)) return undefined;
  if (!hasOwn(body, 'bots') || !Array.isArray(body.bots)) return undefined;
  return {
    chats: body.chats as ReadonlyArray<GroupsChatInput>,
    bots: body.bots as ReadonlyArray<GroupsBotInput>,
  };
}

async function loadGroupsMatrix(
  client: DaemonClient,
  pathSuffix: string,
  locale: Locale,
): Promise<{ ok: true; matrix: GroupsMatrix } | { ok: false; result: GroupsCardHandlerResult }> {
  let r: Awaited<ReturnType<DaemonClient['request']>>;
  try {
    r = await client.request({ method: 'GET', path: `/__daemon/groups-matrix${pathSuffix}` });
  } catch (e) {
    return {
      ok: false,
      result: errorToast('card.dashboard.groups.list_failed', { reason: formatThrownError(e) }, locale),
    };
  }
  if (r.status !== 200) {
    const reason = actionFailureReason(r.body, r.status);
    return {
      ok: false,
      result: errorToast('card.dashboard.groups.list_failed', { reason }, locale),
    };
  }
  const matrix = matrixFromBody(r.body);
  if (!matrix) {
    return {
      ok: false,
      result: errorToast('card.dashboard.groups.list_failed', { reason: actionFailureReason(r.body, r.status) }, locale),
    };
  }
  return { ok: true, matrix };
}

function findChat(matrix: GroupsMatrix, chatId: string | undefined): GroupsChatInput | undefined {
  if (!chatId) return undefined;
  return matrix.chats.find(c => c.chatId === chatId);
}

function findDetailMember(
  matrix: GroupsMatrix,
  chat: GroupsChatInput,
  appId: string | undefined,
): GroupDetailMemberDto | undefined {
  if (!appId) return undefined;
  return buildGroupDetail(chat, matrix.bots).members.find(m => m.larkAppId === appId);
}

function rawFormString(data: CardActionData, key: string): string | undefined {
  const actionObj = isPlainRecord(data.action) ? data.action : undefined;
  const formObj = actionObj && isPlainRecord(actionObj.form_value) ? actionObj.form_value : undefined;
  const fromForm = formObj ? readStringField(formObj, key) : undefined;
  if (fromForm !== undefined) return fromForm;
  if (key === 'role' && actionObj) {
    return readStringField(actionObj, 'input_value');
  }
  return undefined;
}

function formValue(data: CardActionData, key: string): string {
  const raw = rawFormString(data, key);
  return raw !== undefined ? raw.trim() : '';
}

// Feishu form names must be unique per card; the detail card renders one
// oncall form per member. App IDs may contain both '-' and '_' (config
// validation allows [A-Za-z0-9_-]), so a lossy char replacement would make
// cli_a-b and cli_a_b collide. Hex encoding is injective and charset-safe;
// render and callback both derive the key from the same appId.
function oncallFormNameSuffix(appId: string): string {
  const hex = Array.from(new TextEncoder().encode(appId), byte =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `id_${hex}`;
}

function isHttp2xx(status: unknown): boolean {
  return typeof status === 'number' && Number.isInteger(status) && status >= 200 && status < 300;
}

function actionFailureReason(body: unknown, status: number): string {
  if (isPlainRecord(body)) {
    if (hasOwn(body, 'error') && body.error) {
      return typeof body.error === 'string' ? body.error : String(body.error);
    }
    if (hasOwn(body, 'result') && Array.isArray(body.result)) {
      const failed = body.result.find((x: unknown) =>
        !isPlainRecord(x)
        || (hasOwn(x, 'ok') && x.ok !== true)
        || (hasOwn(x, 'error') && Boolean(x.error)),
      );
      if (isPlainRecord(failed) && hasOwn(failed, 'error') && failed.error) {
        return typeof failed.error === 'string' ? failed.error : String(failed.error);
      }
      if (failed !== undefined && isHttp2xx(status)) {
        return 'invalid_response';
      }
    }
  }
  if (!isHttp2xx(status)) return `http_${status}`;
  return 'invalid_response';
}

function bodyOk(body: unknown): boolean {
  if (!isPlainRecord(body)) return false;
  if (hasOwn(body, 'error') && Boolean(body.error)) return false;
  if (hasOwn(body, 'ok') && body.ok !== true) return false;
  if (hasOwn(body, 'result')) {
    if (!Array.isArray(body.result)) return false;
    return body.result.every((x: unknown) =>
      isPlainRecord(x)
      && (!hasOwn(x, 'ok') || x.ok === true)
      && !(hasOwn(x, 'error') && Boolean(x.error)),
    );
  }
  return true;
}

async function writeGroupAction(
  client: DaemonClient,
  method: 'POST' | 'PUT' | 'DELETE',
  path: string,
  body: unknown | undefined,
  locale: Locale,
): Promise<GroupsCardHandlerResult | undefined> {
  let r: Awaited<ReturnType<DaemonClient['request']>>;
  try {
    r = await client.request({ method, path, body });
  } catch (e) {
    return errorToast('card.dashboard.groups.action_failed', { reason: formatThrownError(e) }, locale);
  }
  if (!isHttp2xx(r.status) || (r.status !== 204 && !bodyOk(r.body))) {
    return errorToast('card.dashboard.groups.action_failed', { reason: actionFailureReason(r.body, r.status) }, locale);
  }
  return undefined;
}

/** Dispatch a `dash_groups_*` action callback. Mirrors sessions-card. */
export async function handleGroupsCardAction(
  data: CardActionData,
  larkAppId: string,
  deps: GroupsCardHandlerDeps,
): Promise<GroupsCardHandlerResult> {
  const locale: Locale = deps.locale ?? 'zh';
  const rawValue = isPlainRecord(data.action) ? data.action.value : undefined;
  if (!isPlainRecord(rawValue)) {
    return ackToast('card.dashboard.settings.not_invoker', locale);
  }
  const value = rawValue;
  const operatorOpenId = isPlainRecord(data.operator) ? readStringField(data.operator, 'open_id') : undefined;
  const action = readStringField(value, 'action');

  // Invoker lock — fail-closed.
  const invokerOpenId = readStringField(value, 'invoker_open_id');
  if (!invokerOpenId || invokerOpenId.trim().length === 0) {
    return ackToast('card.dashboard.settings.not_invoker', locale);
  }
  if (!operatorOpenId || operatorOpenId.trim().length === 0) {
    return ackToast('card.dashboard.settings.not_invoker', locale);
  }
  if (invokerOpenId !== operatorOpenId) {
    return ackToast('card.dashboard.settings.not_invoker', locale);
  }

  // Per-bot admin gate.
  if (!isDashboardAdmin(larkAppId, operatorOpenId, deps)) {
    return ackToast('card.dashboard.settings.owner_only', locale);
  }

  // ─── Nav state (overview drilldown) ─────────────────────────────────
  // Threaded by buildGroupsCard onto every button.value; we parse here so
  // the rebuild path keeps the same shape (origin + page_size persist
  // across refresh/page round-trips).
  const rawOrigin = readStringField(value, 'origin');
  const navOrigin: 'overview' | 'project_roles' | undefined = rawOrigin === 'overview'
    ? 'overview'
    : rawOrigin === 'project_roles'
      ? 'project_roles'
      : undefined;
  const parsedPageSize = parseStrictPositiveInt(readStringField(value, 'page_size'));
  const navPageSize: number | undefined =
    parsedPageSize !== undefined ? clampPageSize(parsedPageSize) : undefined;
  const navScope: 'global' | undefined = readStringField(value, 'dashboard_scope') === 'global' ? 'global' : undefined;
  const rawCoordinatorAppId = readStringField(value, 'project_coordinator_app_id')?.trim();
  const projectCoordinatorAppId = rawCoordinatorAppId && isSafePathSegment(rawCoordinatorAppId)
    ? rawCoordinatorAppId
    : undefined;
  const rawWorkerAppIds = readStringField(value, 'project_worker_app_ids');
  const projectWorkerAppIds = normalizeProjectWorkerAppIds(
    rawWorkerAppIds ? rawWorkerAppIds.split(',') : undefined,
  );
  const pathSuffix = navScope === 'global' ? '?scope=global' : '';
  const navOptsBase: GroupsNavOpts = {
    invokerOpenId: operatorOpenId,
    locale,
    pageSize: navPageSize,
    origin: navOrigin,
    scope: navScope,
    projectCoordinatorAppId,
    projectWorkerAppIds,
  };
  const chatId = readStringField(value, 'chat_id');
  const appId = readStringField(value, 'app_id');

  // Resolve target page.
  let page = 1;
  const rawValuePage = readStringField(value, 'page');
  if (action === GROUPS_ACTION_PAGE) {
    // Page comes from value.page (prev/next button) OR action.option
    // (select_static "jump to page" picker). Same action key, different
    // dispatch field — handler converges on one branch.
    const rawOptionPage = isPlainRecord(data.action) ? readStringField(data.action, 'option') : undefined;
    const raw = rawValuePage && rawValuePage.length > 0 ? rawValuePage : rawOptionPage;
    const parsed = parseStrictPositiveInt(raw);
    if (parsed !== undefined) page = parsed;
  } else if (rawValuePage) {
    const parsed = parseStrictPositiveInt(rawValuePage);
    if (parsed !== undefined) page = parsed;
  }

  const knownActions = new Set<string>([
    GROUPS_ACTION_REFRESH,
    GROUPS_ACTION_PAGE,
    GROUPS_ACTION_DETAIL,
    GROUPS_ACTION_BACK_TO_LIST,
    GROUPS_ACTION_ADD_BOT,
    GROUPS_ACTION_LEAVE_BOT,
    GROUPS_ACTION_ONCALL_BIND,
    GROUPS_ACTION_ONCALL_UNBIND,
    GROUPS_ACTION_ROLE_OPEN,
    GROUPS_ACTION_ROLE_SAVE,
    GROUPS_ACTION_ROLE_DELETE,
    GROUPS_ACTION_PROJECT_ROLES,
  ]);
  if (!action || !knownActions.has(action)) {
    return ackToast('card.dashboard.settings.invalid_action', locale);
  }

  const client = deps.createClient(larkAppId);
  const load = await loadGroupsMatrix(client, pathSuffix, locale);
  if (!load.ok) return load.result;
  const matrix = load.matrix;

  const renderList = (p: number): GroupsCardHandlerResult => cardResult(buildGroupsCard(matrix, {
    invokerOpenId: operatorOpenId,
    locale,
    page: p,
    pageSize: navPageSize,
    origin: navOrigin,
    scope: navScope,
  }));
  const renderDetail = (chat: GroupsChatInput): GroupsCardHandlerResult => cardResult(buildGroupsDetailCard(matrix, chat, {
    ...navOptsBase,
    page,
  }));
  const renderProjectRoles = (chat: GroupsChatInput): GroupsCardHandlerResult => cardResult(buildProjectGroupRolesCard(
    matrix,
    chat,
    {
      coordinatorAppId: projectCoordinatorAppId || larkAppId,
      workerAppIds: projectWorkerAppIds,
    },
    navOptsBase,
  ));

  if (action === GROUPS_ACTION_REFRESH || action === GROUPS_ACTION_PAGE || action === GROUPS_ACTION_BACK_TO_LIST) {
    return renderList(page);
  }

  const chat = findChat(matrix, chatId);
  if (!chat) {
    return errorToast('card.dashboard.groups.chat_not_found', undefined, locale);
  }
  if (action === GROUPS_ACTION_PROJECT_ROLES) return renderProjectRoles(chat);
  if (action === GROUPS_ACTION_DETAIL) return renderDetail(chat);

  const member = findDetailMember(matrix, chat, appId);
  if (!member) {
    return errorToast('card.dashboard.groups.bot_not_found', undefined, locale);
  }
  if (!isSafePathSegment(chat.chatId) || !isSafePathSegment(member.larkAppId)) {
    return errorToast('card.dashboard.groups.action_not_allowed', { reason: 'invalid_identifier' }, locale);
  }

  if (action === GROUPS_ACTION_ADD_BOT) {
    if (member.status === 'in') {
      return errorToast('card.dashboard.groups.action_not_allowed', { reason: 'already_in_chat' }, locale);
    }
    const failed = await writeGroupAction(
      client,
      'POST',
      `/__daemon/groups/${encodeURIComponent(chat.chatId)}/add-bots`,
      { larkAppIds: [member.larkAppId] },
      locale,
    );
    if (failed) return failed;
  } else if (action === GROUPS_ACTION_LEAVE_BOT) {
    if (member.status !== 'in') {
      return errorToast('card.dashboard.groups.action_not_allowed', { reason: 'not_in_chat' }, locale);
    }
    const failed = await writeGroupAction(
      client,
      'POST',
      `/__daemon/groups/${encodeURIComponent(chat.chatId)}/leave`,
      { larkAppIds: [member.larkAppId] },
      locale,
    );
    if (failed) return failed;
  } else if (action === GROUPS_ACTION_ONCALL_BIND) {
    if (!member.bind.enabled) {
      return errorToast('card.dashboard.groups.action_not_allowed', { reason: member.bind.reasonKey ?? 'bind_disabled' }, locale);
    }
    // New cards use a per-member key; cards sent before the rename still carry
    // the shared `working_dir` field, so fall back to it for in-flight cards.
    const primaryRawWorkingDir = rawFormString(data, `working_dir_${oncallFormNameSuffix(member.larkAppId)}`);
    const fallbackRawWorkingDir = rawFormString(data, 'working_dir');
    const rawWorkingDir = (primaryRawWorkingDir !== undefined && primaryRawWorkingDir.length > 0)
      ? primaryRawWorkingDir
      : fallbackRawWorkingDir;
    if (rawWorkingDir !== undefined && /[\u0000-\u001f\u007f]/.test(rawWorkingDir)) {
      return errorToast('card.dashboard.groups.action_not_allowed', { reason: 'invalid_working_dir' }, locale);
    }
    const workingDir = (rawWorkingDir ?? '').trim();
    if (!workingDir) {
      return errorToast('card.dashboard.groups.working_dir_required', undefined, locale);
    }
    if (!isSafeWorkingDir(workingDir)) {
      return errorToast('card.dashboard.groups.action_not_allowed', { reason: 'invalid_working_dir' }, locale);
    }
    const failed = await writeGroupAction(
      client,
      'POST',
      `/__daemon/groups/${encodeURIComponent(chat.chatId)}/oncall/${encodeURIComponent(member.larkAppId)}/bind`,
      { workingDir },
      locale,
    );
    if (failed) return failed;
  } else if (action === GROUPS_ACTION_ONCALL_UNBIND) {
    if (!member.unbind.enabled) {
      return errorToast('card.dashboard.groups.action_not_allowed', { reason: member.unbind.reasonKey ?? 'unbind_disabled' }, locale);
    }
    const failed = await writeGroupAction(
      client,
      'POST',
      `/__daemon/groups/${encodeURIComponent(chat.chatId)}/oncall/${encodeURIComponent(member.larkAppId)}/unbind`,
      undefined,
      locale,
    );
    if (failed) return failed;
  } else if (action === GROUPS_ACTION_ROLE_OPEN) {
    if (member.status !== 'in') {
      return errorToast('card.dashboard.groups.action_not_allowed', { reason: 'not_in_chat' }, locale);
    }
    let r: Awaited<ReturnType<DaemonClient['request']>>;
    try {
      r = await client.request({
        method: 'GET',
        path: `/__daemon/groups/${encodeURIComponent(chat.chatId)}/roles/${encodeURIComponent(member.larkAppId)}`,
      });
    } catch (e) {
      return errorToast('card.dashboard.groups.action_failed', { reason: formatThrownError(e) }, locale);
    }
    if (
      r.status !== 200
      || !isPlainRecord(r.body)
      || (hasOwn(r.body, 'error') && Boolean(r.body.error))
      || (hasOwn(r.body, 'ok') && r.body.ok !== true)
      || !hasOwn(r.body, 'content')
      || (r.body.content !== null && typeof r.body.content !== 'string')
    ) {
      return errorToast('card.dashboard.groups.action_failed', { reason: actionFailureReason(r.body, r.status) }, locale);
    }
    // 未配置 Role 时 daemon 返回 content: null；与旧卡片一致按空编辑器处理。
    const roleContent = r.body.content ?? '';
    return cardResult(buildGroupsRoleCard(chat, member, roleContent, { ...navOptsBase, page }));
  } else if (action === GROUPS_ACTION_ROLE_SAVE) {
    if (member.status !== 'in') {
      return errorToast('card.dashboard.groups.action_not_allowed', { reason: 'not_in_chat' }, locale);
    }
    const role = formValue(data, 'role');
    if (!role) {
      return errorToast('card.dashboard.groups.role_required', undefined, locale);
    }
    const failed = await writeGroupAction(
      client,
      'PUT',
      `/__daemon/groups/${encodeURIComponent(chat.chatId)}/roles/${encodeURIComponent(member.larkAppId)}`,
      { content: role },
      locale,
    );
    if (failed) return failed;
  } else if (action === GROUPS_ACTION_ROLE_DELETE) {
    if (member.status !== 'in') {
      return errorToast('card.dashboard.groups.action_not_allowed', { reason: 'not_in_chat' }, locale);
    }
    const failed = await writeGroupAction(
      client,
      'DELETE',
      `/__daemon/groups/${encodeURIComponent(chat.chatId)}/roles/${encodeURIComponent(member.larkAppId)}`,
      undefined,
      locale,
    );
    if (failed) return failed;
  }

  const fresh = await loadGroupsMatrix(client, pathSuffix, locale);
  if (!fresh.ok) return fresh.result;
  const freshChat = findChat(fresh.matrix, chat.chatId) ?? chat;
  if (navOrigin === 'project_roles') {
    return cardResult(buildProjectGroupRolesCard(
      fresh.matrix,
      freshChat,
      {
        coordinatorAppId: projectCoordinatorAppId || larkAppId,
        workerAppIds: projectWorkerAppIds,
      },
      navOptsBase,
    ));
  }
  return cardResult(buildGroupsDetailCard(fresh.matrix, freshChat, { ...navOptsBase, page }));
}
