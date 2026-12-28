/**
 * Sessions dashboard card.
 *
 * The list view is compact, paginated, refreshable, and read-only except for
 * per-row detail entry. The detail view exposes locate, terminal, close/resume,
 * and back actions.
 *
 * Close/resume callbacks block on Route B and return a rebuilt card on success.
 * Failures return toast-only and leave the visible card unchanged for retry.
 * Chat-scope locate uses a direct `multi_url`; thread-scope locate posts a
 * Route B notification and returns toast-only.
 *
 * Security:
 *  - `invokerOpenId` pins callbacks to the admin who opened the card.
 *  - sender union_id never lands on `action.value`.
 *  - command entry and callbacks both enforce the dashboard admin gate.
 *  - row ids are routing keys only; Route B still enforces row ownership.
 *  - write actions re-run the model availability matrix before POSTing.
 */

import { isDashboardAdmin } from '../../dashboard/dashboard-admins.js';
import type { SessionRowDto, SessionDetailDto } from '../../dashboard/session-card-model.js';
import { composeEntries, sortByStatus, paginate, composeDetail } from '../../dashboard/session-card-model.js';
import type { DaemonClient } from '../../dashboard/daemon-internal-client.js';
import type { SessionRow } from '../../core/dashboard-rows.js';
import { config } from '../../config.js';
import { localHttpOrigin } from '../../core/dashboard-url.js';
import { sendableCardLink } from './local-address-context.js';
import { closeResidualIsLocal, describeCloseResidual, parseCloseResidual } from '../../core/close-residual.js';
import { type Locale, t } from '../../i18n/index.js';

import { terminalMultiUrl } from './card-builder.js';
import type { CardActionData } from './card-handler.js';
import { BACK_TO_OVERVIEW_ACTION, DASH_PAGE_SIZE, JUMP_PAGE_MAX_OPTIONS, ackToast, errorToast, escapeLarkMd, type DashCardHandlerResult } from './dash-card-common.js';

export const SESSIONS_ACTION_REFRESH = 'dash_sessions_refresh' as const;
export const SESSIONS_ACTION_PAGE = 'dash_sessions_page' as const;
export const SESSIONS_ACTION_DETAIL = 'dash_sessions_detail' as const;
export const SESSIONS_ACTION_CLOSE = 'dash_sessions_close' as const;
export const SESSIONS_ACTION_BACK_TO_LIST = 'dash_sessions_back_to_list' as const;
/** Thread-scope locate sends a mention into the original topic. */
export const SESSIONS_ACTION_LOCATE = 'dash_sessions_locate' as const;
/** Replaces close when status === 'closed'; refetches after resume. */
export const SESSIONS_ACTION_RESUME = 'dash_sessions_resume' as const;

const MAX_PAGE_SIZE = 100;
const MAX_PARSED_INT = 1_000_000;
const MAX_NOTICE_TEXT_LEN = 240;
const MAX_ERROR_REASON_LEN = 160;
const MAX_CARD_URL_LEN = 2048;
const MAX_SESSION_ID_LEN = 256;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001f\u007f]+/g;
const UNSAFE_SESSION_ID_CHARS_RE = /[\u0000-\u001f\u007f/\\?#]/;
const STRICT_DIGITS_RE = /^\d+$/;

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownString(record: Record<string, unknown>, key: string): string | undefined {
  if (!hasOwn(record, key)) return undefined;
  const v = record[key];
  return typeof v === 'string' ? v : undefined;
}

function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isSafeSessionId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > MAX_SESSION_ID_LEN) return false;
  if (raw.trim() !== raw) return false;
  if (raw === '.' || raw === '..') return false;
  if (UNSAFE_SESSION_ID_CHARS_RE.test(raw)) return false;
  return true;
}

function parseStrictPositiveInt(raw: unknown, max = MAX_PARSED_INT): number | undefined {
  if (typeof raw !== 'string' || !STRICT_DIGITS_RE.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return undefined;
  return Math.min(n, max);
}

function sanitizeHttpUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_CARD_URL_LEN) return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!parsed.hostname) return null;
  // Reject userinfo phishing (https://trusted@evil.example) and backslash
  // authority confusion before handing the raw URL to Feishu's parser.
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (trimmed.includes('\\')) return null;
  if (parsed.href.length > MAX_CARD_URL_LEN) return null;
  return parsed.href;
}

function extractNoticeRawText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : 'unknown';
  if (typeof raw === 'boolean') return String(raw);
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim().length > 0) return rec.message;
    if (typeof rec.error === 'string' && rec.error.trim().length > 0) return rec.error;
    if (typeof rec.detail === 'string' && rec.detail.trim().length > 0) return rec.detail;
  }
  return 'unknown';
}

/**
 * Escape user-controlled text in lark_md fields. The shared escaper blocks
 * tags and emphasis; also neutralize `[`/`]` so `[label](url)` cannot become a
 * clickable Markdown link in session titles, paths, statuses, and IDs.
 */
function escapeSessionMarkdown(text: string): string {
  return escapeLarkMd(text).replace(/([[\]])/g, '\\$1');
}

/**
 * Sanitize untrusted/upstream text before interpolating into a `markdown` card
 * banner: avoids `[object Object]`, collapses control chars/newlines, bounds
 * length, escapes Lark HTML/markdown controls, and neutralizes `[label](url)`
 * link syntax.
 */
function sanitizeCardNoticeText(raw: unknown, maxLen = MAX_NOTICE_TEXT_LEN): string {
  const collapsed = extractNoticeRawText(raw)
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .trim();
  const base = collapsed.length > 0 ? collapsed : 'unknown';
  const limit = Number.isFinite(maxLen) && maxLen >= 1 ? Math.floor(maxLen) : MAX_NOTICE_TEXT_LEN;
  const chars = Array.from(base);
  const truncated = chars.length > limit
    ? `${chars.slice(0, Math.max(1, limit - 1)).join('')}…`
    : base;
  return escapeSessionMarkdown(truncated);
}

function normalizeReasonText(raw: string): string {
  const collapsed = raw.replace(CONTROL_CHAR_GLOBAL_RE, ' ').trim();
  if (collapsed.length === 0) return '';
  return collapsed.length > MAX_ERROR_REASON_LEN
    ? `${collapsed.slice(0, MAX_ERROR_REASON_LEN - 1)}…`
    : collapsed;
}

function formatErrorReason(e: unknown): string {
  if (e instanceof Error) {
    const msg = normalizeReasonText(e.message);
    return msg || 'unknown_error';
  }
  if (typeof e === 'string') {
    const msg = normalizeReasonText(e);
    return msg || 'unknown_error';
  }
  if (typeof e === 'number' && Number.isFinite(e)) {
    return String(e);
  }
  if (e && typeof e === 'object') {
    const rec = e as Record<string, unknown>;
    if (typeof rec.message === 'string') {
      const msg = normalizeReasonText(rec.message);
      if (msg) return msg;
    }
    if (typeof rec.error === 'string') {
      const msg = normalizeReasonText(rec.error);
      if (msg) return msg;
    }
  }
  return 'unknown_error';
}

function extractHttpErrorReason(body: unknown, status: number): string {
  const fallback = `http_${Number.isFinite(status) ? status : 'unknown'}`;
  if (!isPlainRecord(body) || !hasOwn(body, 'error')) return fallback;
  const err = body.error;
  if (typeof err === 'string') {
    const msg = normalizeReasonText(err);
    return msg || fallback;
  }
  if (typeof err === 'number' && Number.isFinite(err)) {
    return String(err);
  }
  return fallback;
}

/**
 * Filter malformed elements from an upstream sessions array and normalize
 * display/routing fields so downstream pure composers cannot throw TypeError
 * on unexpected runtime shapes.
 */
function sanitizeSessionRows(rows: unknown): SessionRow[] {
  if (!Array.isArray(rows)) return [];
  const out: SessionRow[] = [];
  for (const item of rows) {
    if (!isPlainRecord(item)) continue;
    const sessionId = ownString(item, 'sessionId');
    if (!isSafeSessionId(sessionId)) continue;
    const rawLastMessageAt = hasOwn(item, 'lastMessageAt') ? item.lastMessageAt : undefined;
    const lastMessageAt =
      typeof rawLastMessageAt === 'number' && Number.isFinite(rawLastMessageAt)
        ? rawLastMessageAt
        : 0;
    const rawClosedAt = hasOwn(item, 'closedAt') ? item.closedAt : undefined;
    const closedAt =
      typeof rawClosedAt === 'number' && Number.isFinite(rawClosedAt)
        ? rawClosedAt
        : undefined;
    const rawWebPort = hasOwn(item, 'webPort') ? item.webPort : undefined;
    const webPort = isValidPort(rawWebPort) ? rawWebPort : null;
    const rawProxyPort = hasOwn(item, 'proxyPort') ? item.proxyPort : undefined;
    const proxyPort = isValidPort(rawProxyPort) ? rawProxyPort : undefined;
    const rawScope = hasOwn(item, 'scope') ? item.scope : undefined;
    const scope = rawScope === 'thread' || rawScope === 'chat' ? rawScope : undefined;
    out.push({
      ...(item as unknown as SessionRow),
      sessionId,
      title: ownString(item, 'title'),
      workingDir: ownString(item, 'workingDir'),
      chatId: ownString(item, 'chatId') ?? '',
      status: (ownString(item, 'status') ?? 'unknown') as SessionRow['status'],
      cliId: (ownString(item, 'cliId') ?? 'unknown') as SessionRow['cliId'],
      cliInstanceSource: ownString(item, 'cliInstanceSource'),
      cliInstanceId: ownString(item, 'cliInstanceId'),
      lastMessageAt,
      closedAt,
      webPort,
      proxyPort,
      feishuChatLink: ownString(item, 'feishuChatLink') ?? '',
      scope,
    });
  }
  return out;
}

/** Mapping from `StatusDot.tone` to a stable colour-emoji prefix. Pure. */
function toneIcon(tone: string): string {
  switch (tone) {
    case 'success': return '🟢';
    case 'info':    return '🔵';
    case 'warning': return '🟡';
    case 'neutral': return '⚪';
    default:        return '⚫';
  }
}

function displayStatusLabel(status: string, locale: Locale): string {
  return status === 'dormant' ? t('card.status.dormant', undefined, locale) : status;
}

function clampPageSize(pageSize: number | undefined): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize) || pageSize < 1) return DASH_PAGE_SIZE;
  return Math.min(Math.floor(pageSize), MAX_PAGE_SIZE);
}

export interface BuildSessionsCardOpts {
  invokerOpenId: string;
  locale: Locale;
  /** 1-based page index. Caller clamps; this just renders what's given. */
  page: number;
  /** Page size override, threaded through every button value. */
  pageSize?: number;
  /** Navigation origin. `'overview'` means this card was opened via
   *  `/dashboard overview` → goto sessions; the footer renders an extra
   *  "🔙 返回总览" button, and every button.value carries `origin=overview`
   *  to keep that affordance across rebuilds. Undefined → standalone card,
   *  no overview link. */
  origin?: 'overview';
  /** Dashboard scope. `'global'` means `/dashboard` shows sessions from
   *  every bot, and write callbacks route by the row's true owner. */
  scope?: 'global';
}

/** Build the sessions list card JSON from raw rows. Pure (composes + paginates). */
export function buildSessionsCard(
  rows: ReadonlyArray<SessionRow>,
  opts: BuildSessionsCardOpts,
  nowMs: number,
): string {
  const effectivePageSize = clampPageSize(opts.pageSize);
  const safeRows = sanitizeSessionRows(rows);
  const sorted = sortByStatus(composeEntries(safeRows, nowMs));
  const { items, meta } = paginate(sorted, opts.page, effectivePageSize);

  // Plumb origin + page_size + scope into every button.value so refresh/
  // page/detail/detail-back rebuilds keep the same dashboard context.
  const navFields: Record<string, string> = {};
  if (opts.origin === 'overview') navFields.origin = 'overview';
  if (effectivePageSize !== DASH_PAGE_SIZE) navFields.page_size = String(effectivePageSize);
  if (opts.scope === 'global') navFields.dashboard_scope = 'global';

  const activeCount = sorted.filter(e => e.status !== 'closed').length;
  const closedCount = sorted.length - activeCount;

  const elements: unknown[] = [];

  // Sub-header summary — counts + page indicator. Plain `div` markdown.
  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: t(
        'card.dashboard.sessions.count_summary',
        {
          active: String(activeCount),
          closed: String(closedCount),
          page: String(meta.page),
          totalPages: String(meta.totalPages),
        },
        opts.locale,
      ),
    },
  });

  elements.push({ tag: 'hr' });

  if (items.length === 0) {
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: t('card.dashboard.sessions.empty', undefined, opts.locale),
      },
    });
  } else {
    for (const e of items) {
      // Row text element.
      elements.push(renderRow(e, opts.locale));
      // Per-row action element holding ONLY the "📂 详情" button.
      // Keeping each row's actions in its own `action` element (rather than
      // one shared element for the whole page) makes the visual layout
      // align with the row above and lets us pass the row's sessionId
      // through `value.session_id` as the routing key.
      elements.push({
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.dashboard.sessions.row_detail', undefined, opts.locale) },
            type: 'default',
            value: {
              action: SESSIONS_ACTION_DETAIL,
              invoker_open_id: opts.invokerOpenId,
              session_id: e.sessionId,
              page: String(meta.page),
              ...navFields,
            },
          },
        ],
      });
    }
  }

  elements.push({ tag: 'hr' });

  // Pagination + refresh — pagination row only if more than one page.
  const actions: unknown[] = [];
  if (meta.totalPages > 1) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.sessions.prev', undefined, opts.locale) },
      type: 'default',
      disabled: meta.page <= 1,
      value: {
        action: SESSIONS_ACTION_PAGE,
        invoker_open_id: opts.invokerOpenId,
        page: String(Math.max(1, meta.page - 1)),
        ...navFields,
      },
    });
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.sessions.next', undefined, opts.locale) },
      type: 'default',
      disabled: meta.page >= meta.totalPages,
      value: {
        action: SESSIONS_ACTION_PAGE,
        invoker_open_id: opts.invokerOpenId,
        page: String(Math.min(meta.totalPages, meta.page + 1)),
        ...navFields,
      },
    });
    // "Jump to page" select — same action as prev/next, page comes via
    // action.option instead of value.page. Handler reads `value.page ??
    // action.option ?? '1'` so both paths converge on one branch. Capped at
    // JUMP_PAGE_MAX_OPTIONS to keep payload small / inside Lark's option
    // limit (above the cap, prev/next still works).
    if (meta.totalPages > 2 && meta.totalPages <= JUMP_PAGE_MAX_OPTIONS) {
      const options = Array.from({ length: meta.totalPages }, (_, i) => {
        const n = i + 1;
        return {
          text: { tag: 'plain_text', content: t('card.dashboard.sessions.jump_page', { n: String(n), total: String(meta.totalPages) }, opts.locale) },
          value: String(n),
        };
      });
      actions.push({
        tag: 'select_static',
        placeholder: {
          tag: 'plain_text',
          content: t('card.dashboard.sessions.jump_page', { n: String(meta.page), total: String(meta.totalPages) }, opts.locale),
        },
        initial_option: String(meta.page),
        options,
        value: {
          action: SESSIONS_ACTION_PAGE,
          invoker_open_id: opts.invokerOpenId,
          ...navFields,
        },
      });
    }
  }
  actions.push({
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.dashboard.sessions.refresh', undefined, opts.locale) },
    type: 'default',
    value: {
      action: SESSIONS_ACTION_REFRESH,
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

  // Footer security note (matches /dashboard settings idiom).
  elements.push({
    tag: 'note',
    elements: [
      { tag: 'lark_md', content: t('card.dashboard.settings.footer.security', undefined, opts.locale) },
    ],
  });

  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: t('card.dashboard.sessions.title', undefined, opts.locale) },
      template: 'blue',
    },
    elements,
  });
}

function renderRow(entry: SessionRowDto, _locale: Locale): unknown {
  const icon = toneIcon(entry.dot.tone);
  // primary in bold; secondary on its own line in grey.
  // entry.primary is already truncated by composeEntries.
  return {
    tag: 'div',
    text: {
      tag: 'lark_md',
      content:
        `${icon} **${escapeSessionMarkdown(entry.primary)}**` +
        (entry.secondary ? `\n<font color="grey">${escapeSessionMarkdown(entry.secondary)}</font>` : ''),
    },
  };
}

/** Options for the detail card. `invokerOpenId` plumbs the lock onto every callback button. */
export interface BuildSessionsDetailCardOpts {
  invokerOpenId: string;
  locale: Locale;
  /** Override `Date.now()` for the relative-time label. Tests pass a fixed value. */
  nowMs?: number;
  /** Overview drilldown nav state — threaded into the "🔙 返回" button so the
   *  list rebuilt by `BACK_TO_LIST` is still drilldown-shaped (5/page +
   *  return-to-overview). Detail itself does NOT render a return-to-overview
   *  button (single back affordance). */
  origin?: 'overview';
  pageSize?: number;
  /** Source list page. Detail buttons round-trip this so BACK_TO_LIST restores
   *  the page that opened the detail card (instead of always resetting to 1). */
  sourcePage?: number;
  /** Dashboard scope. Threaded into locate/close/resume/back buttons. */
  scope?: 'global';
  /** Web terminal URL for the openTerminal button; null renders it disabled. */
  terminalUrl?: string | null;
  /** Direct chat link for chat-scope locate; absent for thread-scope rows. */
  feishuChatLink?: string | null;
}

/**
 * Build the session detail card: metadata, locate/terminal controls, close or
 * resume depending on status, and the back button.
 */
export function buildSessionsDetailCard(
  detail: SessionDetailDto,
  opts: BuildSessionsDetailCardOpts,
): string {
  const icon = toneIcon(detail.dot.tone);
  const elements: unknown[] = [];

  // ─── Title — status dot + bold title + sessionId monospace ─────────────
  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content:
        `${icon} **${escapeSessionMarkdown(detail.title)}**` +
        `\n\`${escapeSessionMarkdown(detail.sessionId)}\``,
    },
  });

  elements.push({ tag: 'hr' });

  // ─── Secondary info block ──────────────────────────────────────────────
  const infoLines: string[] = [];
  infoLines.push(
    t(
      'card.dashboard.sessions.detail.status_label',
      { status: escapeSessionMarkdown(displayStatusLabel(detail.status, opts.locale)) },
      opts.locale,
    ),
  );
  infoLines.push(
    t(
      'card.dashboard.sessions.detail.cli_label',
      { cli: escapeSessionMarkdown(detail.cliId) },
      opts.locale,
    ),
  );
  if (detail.workingDir) {
    infoLines.push(
      t(
        'card.dashboard.sessions.detail.workingdir_label',
        { dir: escapeSessionMarkdown(detail.workingDir) },
        opts.locale,
      ),
    );
  }
  infoLines.push(
    t(
      'card.dashboard.sessions.detail.chat_label',
      { chat: escapeSessionMarkdown(detail.chatId) },
      opts.locale,
    ),
  );
  const lastMessageAt = detail.raw.lastMessageAt;
  if (Number.isFinite(lastMessageAt) && lastMessageAt > 0) {
    const now = opts.nowMs ?? Date.now();
    infoLines.push(
      t(
        'card.dashboard.sessions.detail.last_message_label',
        { rel: formatRelativeForDetail(lastMessageAt, now) },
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

  elements.push({ tag: 'hr' });

  // ─── Action row — locate / terminal / (close OR resume) / back ────────
  // Detail card matches the Web dashboard's four primary actions.
  // active state shows close (danger); closed state replaces close with
  // resume so the user can revive the session.
  const backNav: Record<string, string> = {};
  const effectivePageSize = clampPageSize(opts.pageSize);
  if (opts.origin === 'overview') backNav.origin = 'overview';
  if (
    typeof opts.sourcePage === 'number'
    && Number.isFinite(opts.sourcePage)
    && opts.sourcePage >= 1
    && opts.sourcePage <= Number.MAX_SAFE_INTEGER
  ) {
    backNav.page = String(Math.min(Math.floor(opts.sourcePage), MAX_PARSED_INT));
  }
  if (effectivePageSize !== DASH_PAGE_SIZE) backNav.page_size = String(effectivePageSize);
  if (opts.scope === 'global') backNav.dashboard_scope = 'global';
  // Track reason notes to render below the action row in row order.
  const reasonNotes: { key: string; titleKey?: string }[] = [];

  // 1) Locate button. The matrix says it's always enabled; we still gate
  //    on matrix to stay matrix-driven.
  const locateEnabled = detail.actions.locate.enabled === true;
  const safeFeishuChatLink = sanitizeHttpUrl(opts.feishuChatLink);
  const chatLocateLinkUnavailable =
    detail.actions.locateMode === 'openChat' && safeFeishuChatLink === null;
  const locateButton: Record<string, unknown> = {
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.dashboard.sessions.btn.locate', undefined, opts.locale) },
    type: 'default',
  };
  if (locateEnabled && !chatLocateLinkUnavailable) {
    if (detail.actions.locateMode === 'openChat' && safeFeishuChatLink !== null) {
      // chat-scope: jump straight into the group via multi_url. No callback.
      locateButton.multi_url = {
        url: safeFeishuChatLink,
        pc_url: safeFeishuChatLink,
        android_url: safeFeishuChatLink,
        ios_url: safeFeishuChatLink,
      };
    } else {
      // thread-scope: POST to Route B locate which sends a @mention into the
      // original topic. Chat-scope without a valid direct link is disabled below.
      locateButton.value = {
        action: SESSIONS_ACTION_LOCATE,
        invoker_open_id: opts.invokerOpenId,
        session_id: detail.sessionId,
        ...backNav,
      };
    }
  } else {
    locateButton.disabled = true;
    if (chatLocateLinkUnavailable) {
      reasonNotes.push({ key: 'card.dashboard.sessions.locate.disabled.invalid_link' });
    }
  }

  // 2) Open Terminal button. multi_url-based — no callback.
  //    Disabled when actions.openTerminal.enabled === false OR terminalUrl is
  //    missing/invalid.
  const safeTerminalUrl = sanitizeHttpUrl(opts.terminalUrl);
  const terminalEnabled =
    detail.actions.openTerminal.enabled === true
    && safeTerminalUrl !== null;
  const terminalButton: Record<string, unknown> = {
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.dashboard.sessions.btn.terminal', undefined, opts.locale) },
    type: 'default',
  };
  if (terminalEnabled) {
    // Wrap with the project's terminal multi-url policy (PC sidebar vs direct).
    terminalButton.multi_url = terminalMultiUrl(safeTerminalUrl);
  } else {
    terminalButton.disabled = true;
    const reasonKey = mapTerminalDisabledReason(detail.actions.openTerminal.reasonKey);
    if (reasonKey) reasonNotes.push({ key: reasonKey });
  }

  // 3) close OR resume — mutually exclusive based on row status.
  //    closed → resume button replaces close; otherwise → close stays.
  const isClosed = detail.actions.resume.enabled === true;
  let writeButton: Record<string, unknown>;
  if (isClosed) {
    // Resume button: green primary, confirm dialog.
    writeButton = {
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.sessions.btn.resume', undefined, opts.locale) },
      type: 'primary',
      value: {
        action: SESSIONS_ACTION_RESUME,
        invoker_open_id: opts.invokerOpenId,
        session_id: detail.sessionId,
        ...backNav,
      },
      confirm: {
        title: { tag: 'plain_text', content: t('card.dashboard.sessions.confirm.resume.title', undefined, opts.locale) },
        text: {
          tag: 'plain_text',
          content: t('card.dashboard.sessions.confirm.resume.text', { title: detail.title }, opts.locale),
        },
      },
    };
  } else {
    const closeEnabled = detail.actions.close.enabled === true;
    writeButton = {
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.dashboard.sessions.btn.close', undefined, opts.locale) },
      type: 'danger',
      value: {
        action: SESSIONS_ACTION_CLOSE,
        invoker_open_id: opts.invokerOpenId,
        session_id: detail.sessionId,
        ...backNav,
      },
    };
    if (closeEnabled) {
      (writeButton as Record<string, unknown>).confirm = {
        title: { tag: 'plain_text', content: t('card.dashboard.sessions.confirm.close.title', undefined, opts.locale) },
        text: {
          tag: 'plain_text',
          content: t('card.dashboard.sessions.confirm.close.text', { title: detail.title }, opts.locale),
        },
      };
    } else {
      (writeButton as Record<string, unknown>).disabled = true;
      const reasonKey = mapCloseDisabledReason(detail.actions.close.reasonKey);
      if (reasonKey) reasonNotes.push({ key: reasonKey });
    }
  }

  // 4) Back button — always.
  const backButton = {
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.dashboard.sessions.btn.back', undefined, opts.locale) },
    type: 'default',
    value: {
      action: SESSIONS_ACTION_BACK_TO_LIST,
      invoker_open_id: opts.invokerOpenId,
      ...backNav,
    },
  };

  elements.push({
    tag: 'action',
    actions: [locateButton, terminalButton, writeButton, backButton],
  });

  for (const r of reasonNotes) {
    elements.push({
      tag: 'note',
      elements: [{ tag: 'lark_md', content: t(r.key, undefined, opts.locale) }],
    });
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
      title: { tag: 'plain_text', content: t('card.dashboard.sessions.detail.title', undefined, opts.locale) },
      template: 'blue',
    },
    elements,
  });
}

/** Map composeDetail close reason keys to card i18n keys. */
function mapCloseDisabledReason(reasonKey: string | undefined): string | undefined {
  switch (reasonKey) {
    case 'sessions.action.close.starting':
      return 'card.dashboard.sessions.close.disabled.starting';
    case 'sessions.action.close.alreadyClosed':
      return 'card.dashboard.sessions.close.disabled.alreadyClosed';
    default:
      return undefined;
  }
}

/** Map open-terminal reason keys to card i18n keys. */
function mapTerminalDisabledReason(reasonKey: string | undefined): string | undefined {
  switch (reasonKey) {
    case 'sessions.action.terminal.noPort':
      return 'card.dashboard.sessions.terminal.disabled.noPort';
    case 'sessions.action.terminal.unsupported':
      return 'card.dashboard.sessions.terminal.disabled.unsupported';
    default:
      return undefined;
  }
}

/** Map resume reason keys to card i18n keys. */
function mapResumeDisabledReason(reasonKey: string | undefined): string | undefined {
  switch (reasonKey) {
    case 'sessions.action.resume.onlyClosed':
      return 'card.dashboard.sessions.resume.disabled.onlyClosed';
    default:
      return undefined;
  }
}

/** Compute the Web Terminal URL for a SessionRow. Mirrors
 *  `src/dashboard/web/sessions.ts:terminalHref`: proxy port wins (with the
 *  `/s/{sessionId}` suffix); otherwise direct worker port. Returns null when
 *  the session has no port at all (e.g. closed / starting).
 *
 *  Closed sessions can carry a stale webPort, so closed rows are always
 *  rejected here even if the raw row still has a port value.
 *
 *  The direct-port link carries no capability, so on this machine's own
 *  interface it looks like any local service, and a bot that hides local
 *  addresses would have the whole card rejected; it is left out there. */
export function buildSessionTerminalUrl(row: SessionRow, larkAppId: string): string | null {
  if (!row || typeof row !== 'object') return null;
  if (row.status === 'closed') return null;
  if (isValidPort(row.proxyPort)) {
    if (!isSafeSessionId(row.sessionId)) return null;
    return `${localHttpOrigin(config.web.externalHost, row.proxyPort)}/s/${encodeURIComponent(row.sessionId)}`;
  }
  if (isValidPort(row.webPort)) {
    const url = localHttpOrigin(config.web.externalHost, row.webPort);
    return sendableCardLink(url, larkAppId) ? url : null;
  }
  return null;
}

function formatRelativeForDetail(fromMs: number, nowMs: number): string {
  const diff = nowMs - fromMs;
  if (!Number.isFinite(diff) || diff < 0) return 'just now';
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}h ago`;
  const day = Math.floor(hour / 24);
  return `${day}d ago`;
}

/** ─── Handler ─────────────────────────────────────────────────────────── */

export interface SessionsCardHandlerDeps {
  /** Legacy owner test seam; prefer `getDashboardAdminOpenIds` for new tests. */
  getOwnerOpenId?: (larkAppId: string) => string | undefined;
  getDashboardAdminOpenIds?: (larkAppId: string) => ReadonlyArray<string> | undefined;
  /** Factory returning a Route B client for the given larkAppId. */
  createClient: (larkAppId: string) => DaemonClient;
  /** Override locale resolution; production uses the caller-supplied locale. */
  locale?: Locale;
  /** Override `Date.now()` so tests are deterministic. */
  nowMs?: () => number;
}

export type SessionsCardHandlerResult = DashCardHandlerResult;

/**
 * Dispatch a `dash_sessions_*` action callback. Awaits the Route B GET
 * inline and returns the rebuilt card body in the SAME response.
 */
export async function handleSessionsCardAction(
  data: CardActionData,
  larkAppId: string,
  deps: SessionsCardHandlerDeps,
): Promise<SessionsCardHandlerResult> {
  const locale: Locale = deps.locale ?? 'zh';
  const rawData = isPlainRecord(data) ? data : undefined;
  const actionObj = rawData && isPlainRecord(rawData.action) ? rawData.action : undefined;
  const value: Record<string, unknown> = actionObj && isPlainRecord(actionObj.value) ? actionObj.value : {};
  const operatorObj = rawData && isPlainRecord(rawData.operator) ? rawData.operator : undefined;
  const operatorOpenId = operatorObj ? ownString(operatorObj, 'open_id') : undefined;
  const action = ownString(value, 'action');

  // ─── 1) Invoker lock — fail-closed ──────────────────────────────────
  const invokerOpenId = ownString(value, 'invoker_open_id');
  if (typeof invokerOpenId !== 'string' || !invokerOpenId) {
    return ackToast('card.dashboard.settings.not_invoker', locale);
  }
  if (typeof operatorOpenId !== 'string' || !operatorOpenId) {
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
    SESSIONS_ACTION_REFRESH,
    SESSIONS_ACTION_PAGE,
    SESSIONS_ACTION_DETAIL,
    SESSIONS_ACTION_CLOSE,
    SESSIONS_ACTION_BACK_TO_LIST,
    SESSIONS_ACTION_LOCATE,
    SESSIONS_ACTION_RESUME,
  ]);
  if (!action || !validActions.has(action)) {
    return ackToast('card.dashboard.settings.invalid_action', locale);
  }

  // Fail closed on malformed session_id BEFORE creating a daemon client or
  // issuing any Route B GET/POST. Rejects dot segments ('.', '..'), control
  // chars, whitespace-padded values, and path/query delimiters.
  const sessionScopedActions = new Set<string>([
    SESSIONS_ACTION_DETAIL,
    SESSIONS_ACTION_CLOSE,
    SESSIONS_ACTION_LOCATE,
    SESSIONS_ACTION_RESUME,
  ]);
  if (sessionScopedActions.has(action)) {
    const rawSessionId = ownString(value, 'session_id');
    if (!isSafeSessionId(rawSessionId)) {
      return errorToast('card.dashboard.sessions.session_not_found', undefined, locale);
    }
  }

  const client = deps.createClient(larkAppId);
  const now = (): number => (deps.nowMs ? deps.nowMs() : Date.now());

  // ─── Nav state (overview drilldown) ─────────────────────────────────
  // Threaded by buildSessionsCard onto every button.value; we parse here
  // so the rebuild path keeps the same shape (5/page + 🔙 返回总览).
  const navOrigin: 'overview' | undefined = ownString(value, 'origin') === 'overview' ? 'overview' : undefined;
  const navPageSize = parseStrictPositiveInt(ownString(value, 'page_size'), MAX_PAGE_SIZE);
  const navPage = parseStrictPositiveInt(ownString(value, 'page'));
  const navScope: 'global' | undefined = ownString(value, 'dashboard_scope') === 'global' ? 'global' : undefined;
  const pathSuffix = navScope === 'global' ? '?scope=global' : '';

  // ─── 3a) DETAIL — open the per-session detail card ──────────────────
  if (action === SESSIONS_ACTION_DETAIL) {
    const sessionId = ownString(value, 'session_id');
    if (!isSafeSessionId(sessionId)) {
      return errorToast('card.dashboard.sessions.session_not_found', undefined, locale);
    }
    const r = await safeGetSessionsList(client, locale, pathSuffix);
    if ('errorResult' in r) return r.errorResult;
    const row = r.rows.find(s => s.sessionId === sessionId);
    if (!row) {
      return errorToast('card.dashboard.sessions.session_not_found', undefined, locale);
    }
    const detail = composeDetail(row, now());
    const cardJson = buildSessionsDetailCard(detail, {
      invokerOpenId: operatorOpenId,
      locale,
      nowMs: now(),
      origin: navOrigin,
      pageSize: navPageSize,
      sourcePage: navPage,
      scope: navScope,
      terminalUrl: buildSessionTerminalUrl(row, larkAppId),
      feishuChatLink: row.feishuChatLink ?? null,
    });
    return { card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> } };
  }

  // ─── 3b) CLOSE — synchronous close, in-process overlay, redraw ──────
  if (action === SESSIONS_ACTION_CLOSE) {
    const sessionId = ownString(value, 'session_id');
    if (!isSafeSessionId(sessionId)) {
      return errorToast('card.dashboard.sessions.session_not_found', undefined, locale);
    }
    // Pre-POST snapshot confirms the row still exists and lets us synthesize
    // the closed-state card without racing list propagation.
    const pre = await safeGetSessionsList(client, locale, pathSuffix);
    if ('errorResult' in pre) return pre.errorResult;
    const before = pre.rows.find(s => s.sessionId === sessionId);
    if (!before) {
      return errorToast('card.dashboard.sessions.session_not_found', undefined, locale);
    }

    // Client-side `disabled` is UX only; replayed or crafted callbacks can
    // still arrive. Re-run the same availability matrix server-side and
    // fail closed before POSTing.
    const beforeDetail = composeDetail(before, now());
    if (beforeDetail.actions.close.enabled !== true) {
      // Reuse the same reasonKey → i18n mapping the builder uses
      // for the inline disabled-button note (`mapCloseDisabledReason`) so
      // toast text matches what the user already sees on the card. NEVER
      // POST; NEVER redraw the card.
      const mappedKey = mapCloseDisabledReason(beforeDetail.actions.close.reasonKey)
        ?? 'card.dashboard.sessions.close_failed';
      return errorToast(mappedKey, undefined, locale);
    }

    // Route B owner routing is the authority on whether this session can be
    // closed; we only sanitize the routing key above.
    let resp: Awaited<ReturnType<DaemonClient['request']>>;
    try {
      resp = await client.request({
        method: 'POST',
        path: `/__daemon/sessions/${encodeURIComponent(sessionId)}/close${pathSuffix}`,
      });
    } catch (e) {
      return errorToast('card.dashboard.sessions.close_failed', { reason: formatErrorReason(e) }, locale);
    }
    if (!resp || typeof resp !== 'object' || resp.status !== 200) {
      const reason = extractHttpErrorReason(resp?.body, typeof resp?.status === 'number' ? resp.status : Number.NaN);
      // Preserve user state — do NOT redraw card on failure.
      return errorToast('card.dashboard.sessions.close_failed', { reason }, locale);
    }

    // Synthesize the closed-state row from the pre-POST snapshot. Merge
    // closedAt/cliResumeCommand from the close response if the upstream
    // ever surfaces them (defensive — the proxy may evolve).
    const body = isPlainRecord(resp.body) ? resp.body : {};
    const rawClosedAt = hasOwn(body, 'closedAt') ? body.closedAt : undefined;
    const synthClosedAt: number | undefined =
      typeof rawClosedAt === 'number' && Number.isFinite(rawClosedAt)
        ? rawClosedAt
        : (typeof rawClosedAt === 'string' && Number.isFinite(Date.parse(rawClosedAt))
            ? Date.parse(rawClosedAt)
            : (before.closedAt ?? now()));
    // Clear port fields so the closed-state detail card never advertises a
    // dead Web Terminal URL even if the daemon row still has stale ports.
    const synth: SessionRow = {
      ...before,
      status: 'closed',
      closedAt: synthClosedAt,
      webPort: null,
      proxyPort: undefined,
    };
    // The close may have succeeded LOCALLY while leaving a remote session running
    // (a quarantined mojo lineage cannot be cancelled safely). The daemon reports
    // that as `outcome: 'closed_with_residual'`; rendering the ordinary closed card
    // would tell the operator everything is gone. This seam is JSON, so only an
    // explicit read preserves it.
    const residual = parseCloseResidual(body);
    const detail = composeDetail(synth, now());
    const cardJson = buildSessionsDetailCard(detail, {
      invokerOpenId: operatorOpenId,
      locale,
      nowMs: now(),
      origin: navOrigin,
      pageSize: navPageSize,
      sourcePage: navPage,
      scope: navScope,
      terminalUrl: buildSessionTerminalUrl(synth, larkAppId),
      feishuChatLink: synth.feishuChatLink ?? null,
    });
    const card = JSON.parse(cardJson) as Record<string, unknown>;
    if (residual) {
      // Card-only success path (deliberately no toast, to avoid double render), so
      // the warning has to ride on the card itself.
      const elements = Array.isArray((card as { elements?: unknown }).elements)
        ? (card as { elements: unknown[] }).elements
        : undefined;
      elements?.unshift({
        tag: 'markdown',
        // locale-aware: an English bot must not receive a Chinese warning.
        // A LOCAL residual is a host subtree, not a remote session — a distinct
        // key so the operator is not sent after a nonexistent remote id.
        content: t(
          closeResidualIsLocal(residual)
            ? 'card.dashboard.sessions.close_residual_local'
            : 'card.dashboard.sessions.close_residual',
          { taskId: sanitizeCardNoticeText(describeCloseResidual(residual)) },
          locale,
        ),
      });
    }
    const rawArchiveError = hasOwn(body, 'archiveError') ? body.archiveError : undefined;
    if (
      rawArchiveError !== undefined
      && rawArchiveError !== null
      && rawArchiveError !== false
      && rawArchiveError !== ''
    ) {
      const elements = Array.isArray((card as { elements?: unknown }).elements)
        ? (card as { elements: unknown[] }).elements : undefined;
      elements?.unshift({
        tag: 'markdown',
        content: t(
          'card.dashboard.sessions.codex_archive_failed',
          { detail: sanitizeCardNoticeText(rawArchiveError) },
          locale,
        ),
      });
    }
    return { card: { type: 'raw', data: card } };
  }

  // ─── 3b2) LOCATE — POST + toast-only (thread-scope only) ────────────
  // Sync block: await POST → success toast (or error toast on non-200 /
  // network throw). Card is NEVER redrawn — UX matches the Web dashboard's
  // "fire a locate notification" behavior.
  //
  // Chat-scope sessions must not hit the notification POST path. Builder
  // output uses a direct `multi_url`, but replayed or crafted callbacks can
  // still arrive, so re-check the fresh row before posting.
  if (action === SESSIONS_ACTION_LOCATE) {
    const sessionId = ownString(value, 'session_id');
    if (!isSafeSessionId(sessionId)) {
      return errorToast('card.dashboard.sessions.session_not_found', undefined, locale);
    }
    const pre = await safeGetSessionsList(client, locale, pathSuffix);
    if ('errorResult' in pre) return pre.errorResult;
    const row = pre.rows.find(s => s.sessionId === sessionId);
    if (!row) {
      return errorToast('card.dashboard.sessions.session_not_found', undefined, locale);
    }
    const beforeDetail = composeDetail(row, now());
    if (beforeDetail.actions.locateMode !== 'openTopic') {
      // chat-scope: refuse to POST. Surface a locate_failed with an
      // explicit reason so the test can pin the gate behavior.
      return errorToast(
        'card.dashboard.sessions.locate_failed',
        { reason: 'chat_scope_not_supported' },
        locale,
      );
    }
    let resp: Awaited<ReturnType<DaemonClient['request']>>;
    try {
      resp = await client.request({
        method: 'POST',
        path: `/__daemon/sessions/${encodeURIComponent(sessionId)}/locate${pathSuffix}`,
      });
    } catch (e) {
      return errorToast('card.dashboard.sessions.locate_failed', { reason: formatErrorReason(e) }, locale);
    }
    if (!resp || typeof resp !== 'object' || resp.status !== 200) {
      const reason = extractHttpErrorReason(resp?.body, typeof resp?.status === 'number' ? resp.status : Number.NaN);
      return errorToast('card.dashboard.sessions.locate_failed', { reason }, locale);
    }
    return { toast: { type: 'success', content: t('card.dashboard.sessions.locate.success', undefined, locale) } };
  }

  // ─── 3b3) RESUME — server-side matrix check, sync POST, 2nd GET ──────
  // closed → idle/active. Mirrors the close path but inverted: pre-GET
  // confirms session exists and resume is matrix-permitted; on success
  // we issue a 2nd GET to read the post-resume row (status/webPort/proxyPort
  // all change), falling back to a synth only when the row vanished.
  if (action === SESSIONS_ACTION_RESUME) {
    const sessionId = ownString(value, 'session_id');
    if (!isSafeSessionId(sessionId)) {
      return errorToast('card.dashboard.sessions.session_not_found', undefined, locale);
    }
    const pre = await safeGetSessionsList(client, locale, pathSuffix);
    if ('errorResult' in pre) return pre.errorResult;
    const before = pre.rows.find(s => s.sessionId === sessionId);
    if (!before) {
      return errorToast('card.dashboard.sessions.session_not_found', undefined, locale);
    }
    // Re-run the availability matrix against the fresh snapshot. A replayed
    // event on an active session must not POST resume.
    const beforeDetail = composeDetail(before, now());
    if (beforeDetail.actions.resume.enabled !== true) {
      const mappedKey = mapResumeDisabledReason(beforeDetail.actions.resume.reasonKey)
        ?? 'card.dashboard.sessions.resume_failed';
      return errorToast(mappedKey, undefined, locale);
    }

    let resp: Awaited<ReturnType<DaemonClient['request']>>;
    try {
      resp = await client.request({
        method: 'POST',
        path: `/__daemon/sessions/${encodeURIComponent(sessionId)}/resume${pathSuffix}`,
      });
    } catch (e) {
      return errorToast('card.dashboard.sessions.resume_failed', { reason: formatErrorReason(e) }, locale);
    }
    if (!resp || typeof resp !== 'object' || resp.status !== 200) {
      const reason = extractHttpErrorReason(resp?.body, typeof resp?.status === 'number' ? resp.status : Number.NaN);
      return errorToast('card.dashboard.sessions.resume_failed', { reason }, locale);
    }

    // 2nd GET — read the fresh row. Resume regenerates worker port + can
    // toggle status to 'idle' or 'starting', so we don't synth this; we
    // refetch. If the refetch fails OR the row vanished (unlikely — resume
    // creates a NEW session id in some flows; but our resume verb keeps the
    // same id), fall back to a synth with cleared closedAt and cleared stale
    // ports so the card fails closed until the next refresh reads the fresh
    // worker port.
    const postRefetch = await safeGetSessionsList(client, locale, pathSuffix);
    let after: SessionRow | undefined;
    if (!('errorResult' in postRefetch)) {
      after = postRefetch.rows.find(s => s.sessionId === sessionId);
    }
    if (!after) {
      // Fallback: synth a minimally-recovered row. status='idle' is the
      // most likely post-resume state for a session that just came up;
      // clear stale ports from the pre-resume closed row so the card never
      // links to a port that may have been reassigned to another session.
      after = {
        ...before,
        status: 'idle',
        closedAt: undefined,
        webPort: null,
        proxyPort: undefined,
      };
    }
    const detail = composeDetail(after, now());
    const cardJson = buildSessionsDetailCard(detail, {
      invokerOpenId: operatorOpenId,
      locale,
      nowMs: now(),
      origin: navOrigin,
      pageSize: navPageSize,
      sourcePage: navPage,
      scope: navScope,
      terminalUrl: buildSessionTerminalUrl(after, larkAppId),
      feishuChatLink: after.feishuChatLink ?? null,
    });
    return { card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> } };
  }

  // ─── 3c) BACK TO LIST — rebuild list card at page 1 ─────────────────
  if (action === SESSIONS_ACTION_BACK_TO_LIST) {
    const r = await safeGetSessionsList(client, locale, pathSuffix);
    if ('errorResult' in r) return r.errorResult;
    const cardJson = buildSessionsCard(
      r.rows,
      {
        invokerOpenId: operatorOpenId,
        locale,
        page: navPage ?? 1,
        pageSize: navPageSize,
        origin: navOrigin,
        scope: navScope,
      },
      now(),
    );
    return { card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> } };
  }

  // ─── 3d) REFRESH + PAGE actions ─────────────────────────────────────
  // `action` is already constrained to validActions above; the only ones
  // left here are REFRESH + PAGE (the other 3 returned early).
  let page = 1;
  if (action === SESSIONS_ACTION_PAGE) {
    // Page comes from value.page (prev/next button) OR action.option
    // (select_static "jump to page" picker). Prefer a non-empty value.page
    // and fall back to action.option when value.page is absent or empty.
    const valuePage = ownString(value, 'page');
    const actionOption = actionObj ? ownString(actionObj, 'option') : undefined;
    const raw = (valuePage !== undefined && valuePage.length > 0)
      ? valuePage
      : (actionOption ?? '1');
    const parsed = parseStrictPositiveInt(raw);
    if (parsed !== undefined) page = parsed;
  }

  const r = await safeGetSessionsList(client, locale, pathSuffix);
  if ('errorResult' in r) return r.errorResult;
  const cardJson = buildSessionsCard(
    r.rows,
    {
      invokerOpenId: operatorOpenId,
      locale,
      page,
      pageSize: navPageSize,
      origin: navOrigin,
      scope: navScope,
    },
    now(),
  );
  return {
    // Card-only success path — see settings-card.ts docblock for why no toast.
    card: { type: 'raw', data: JSON.parse(cardJson) as Record<string, unknown> },
  };
}

/**
 * GET `/__daemon/sessions-list` and surface non-200 / network errors as
 * caller-facing error toasts. Returns either `{ rows }` or
 * `{ errorResult }` — exactly one is set.
 *
 * createDaemonClient.request resolves 4xx/5xx responses, so status must be
 * checked explicitly. Otherwise a backend failure would look like an empty
 * sessions list.
 */
async function safeGetSessionsList(
  client: DaemonClient,
  locale: Locale,
  pathSuffix = '',
): Promise<{ rows: ReadonlyArray<SessionRow> } | { errorResult: SessionsCardHandlerResult }> {
  let r: Awaited<ReturnType<DaemonClient['request']>>;
  try {
    r = await client.request({ method: 'GET', path: `/__daemon/sessions-list${pathSuffix}` });
  } catch (e) {
    return { errorResult: errorToast('card.dashboard.sessions.list_failed', { reason: formatErrorReason(e) }, locale) };
  }
  if (!r || typeof r !== 'object') {
    return { errorResult: errorToast('card.dashboard.sessions.list_failed', { reason: 'invalid_response' }, locale) };
  }
  if (r.status !== 200) {
    const reason = extractHttpErrorReason(r.body, typeof r.status === 'number' ? r.status : Number.NaN);
    return { errorResult: errorToast('card.dashboard.sessions.list_failed', { reason }, locale) };
  }
  if (!isPlainRecord(r.body)) {
    return { errorResult: errorToast('card.dashboard.sessions.list_failed', { reason: 'invalid_response' }, locale) };
  }
  const rawSessions = hasOwn(r.body, 'sessions') ? r.body.sessions : undefined;
  if (rawSessions !== undefined && !Array.isArray(rawSessions)) {
    return { errorResult: errorToast('card.dashboard.sessions.list_failed', { reason: 'invalid_response' }, locale) };
  }
  return { rows: sanitizeSessionRows(rawSessions ?? []) };
}
