// Sessions page shared helpers: pure display helpers and small API utilities.
import { isWecomSource, providerBotKey, sessionSupports } from './providers/registry.js';
import {
  botDisplayName,
  chatDisplayTitle,
  sessionDisplayTitle,
  stripMentionPrefix,
  t,
  ui,
} from './ui.js';
import { CLI_OPTIONS } from '../../setup/bot-config-editor.js';
import { isRemoteCliId } from '../../core/remote-cli-ids.js';
import { sessionTerminalHref } from './session-terminal.js';
import { copyText } from './clipboard.js';
import { toast } from './toast.js';
import { sessionMutationBlockedText } from './session-mutation-blocked.js';
import { loadJson, type LoadFailure } from './load-failure.js';
import { deriveDisplayTaskStatus } from '../../core/session-task-status.js';
import { matchesStatusFilter, SESSION_STATUS_FILTERS } from './session-task-view.js';
import { hasManualSessionTitle } from '../../core/session-title-content.js';
import { legacyTMatesResidualClause } from '../../core/legacy-tmates.js';

export { sessionDisplayTitle };

/** Editing always starts from the persisted name, including a deliberate @ prefix. */
export function sessionEditableTitle(row: Record<string, any>): string {
  return hasManualSessionTitle(row) ? String(row.title ?? '') : stripMentionPrefix(row.title);
}

export function sessionLastActivityAt(row: Record<string, any>): number | undefined {
  const times = [row.lastActivityAt, row.lastMessageAt].map(value => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : typeof value === 'string' ? Date.parse(value) : NaN;
  }).filter(value => Number.isFinite(value) && value > 0);
  return times.length ? Math.max(...times) : undefined;
}

/** Browser-local date and time, to the minute, for session list timestamps. */
export function formatSessionTime(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '-';
  const numeric = Number(value);
  const date = new Date(Number.isFinite(numeric) ? numeric : value);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= 0) return '-';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function sessionSupportReason(row: Record<string, any>, translate: typeof t = t): string {
  if (typeof row.agentAttention?.reason === 'string' && row.agentAttention.reason.trim()) return row.agentAttention.reason;
  if (row.agentAttention) return translate('sessions.board.signalAgent');
  if (row.pendingRepo === true) return translate('sessions.board.signalRepo');
  if (row.tuiPromptActive === true) return translate('sessions.board.signalPrompt');
  if (row.status === 'limited') return translate('sessions.board.signalLimited');
  if (row.status === 'stalled') return translate('sessions.board.signalStalled');
  return '';
}

export function resumeErrorMessage(reason: unknown, translate: typeof t = t): string {
  if (reason === 'workspace_retired') return translate('sessions.resumeWorkspaceRetired');
  if (reason === 'legacy_tmates_retirement') return legacyTMatesResidualClause();
  return `${translate('sessions.resumeFailed')}: ${reason}`;
}

/** 「重启失败」提示：被未处理完的会话挡住时说清卡在什么、怎么办，其余沿用 daemon 的 message / error。 */
export function restartErrorMessage(body: any, status: number, translate: typeof t = t): string {
  const blocked = sessionMutationBlockedText(body, translate);
  const reason = blocked
    ? translate('sessions.restartBlocked', { detail: blocked })
    : body?.message ?? body?.error ?? status;
  return `${translate('sessions.restartFailed')}: ${reason}`;
}

export interface SessionRowTokenUsage {
  in?: number | null;
  out?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
  turns?: number;
  model?: string;
}

export interface SessionRowContextUsage {
  usedTokens: number;
  windowTokens: number | null;
  percentUsed?: number;
  compactions: number | null;
  measuredAt: number;
  source: string;
}

export interface SessionRowUsageDisplay {
  tokenInText: string;
  tokenOutText: string;
  contextPercentText: string | null;
  creditsText: string | null;
  summaryText: string | null;
  isRatioOrCreditsOnly: boolean;
}

export function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function formatTokenCount(value: unknown): string {
  const n = tokenCount(value);
  return n === null ? '-' : n.toLocaleString('en-US');
}

export function formatContextPercentUsed(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return `ctx ${Math.round(value)}%`;
}

export function formatCredits(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const formatted = value.toFixed(2);
  return Number(formatted) > 0 ? `${formatted} credits` : null;
}

export function formatSessionRowUsage(
  row: {
    tokenUsage?: SessionRowTokenUsage | null;
    contextUsage?: Partial<SessionRowContextUsage> | null;
    credits?: unknown;
  } | null | undefined,
): SessionRowUsageDisplay {
  const inCount = tokenCount(row?.tokenUsage?.in);
  const outCount = tokenCount(row?.tokenUsage?.out);
  const contextPercentText = formatContextPercentUsed(row?.contextUsage?.percentUsed);
  const creditsText = formatCredits(row?.credits);

  const hasPositiveTokens = (inCount !== null && inCount > 0) || (outCount !== null && outCount > 0);
  const hasAnyTokenCount = inCount !== null || outCount !== null;
  const hasRatioOrCredits = contextPercentText !== null || creditsText !== null;
  const isRatioOrCreditsOnly = !hasPositiveTokens && hasRatioOrCredits;

  if (isRatioOrCreditsOnly) {
    const parts = [contextPercentText, creditsText].filter((part): part is string => part !== null);
    return {
      tokenInText: contextPercentText ?? '-',
      tokenOutText: creditsText ?? '-',
      contextPercentText,
      creditsText,
      summaryText: parts.length > 0 ? parts.join(' · ') : null,
      isRatioOrCreditsOnly: true,
    };
  }

  const tokenInText = formatTokenCount(inCount);
  const baseTokenOutText = formatTokenCount(outCount);
  const tokenOutText = creditsText
    ? (outCount !== null ? `${baseTokenOutText} · ${creditsText}` : creditsText)
    : baseTokenOutText;
  const summaryParts = hasAnyTokenCount
    ? [`${tokenInText} / ${baseTokenOutText}`, contextPercentText, creditsText].filter(
      (part): part is string => part !== null,
    )
    : [];

  return {
    tokenInText,
    tokenOutText,
    contextPercentText,
    creditsText,
    summaryText: summaryParts.length > 0 ? summaryParts.join(' · ') : null,
    isRatioOrCreditsOnly: false,
  };
}

export interface SessionExchangePreview {
  userText: string;
  userFullText: string;
  botText: string;
  botFullText: string;
}

function compactPreviewText(value: unknown, limit: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** Length-bound while preserving newlines — feeds the overlay, which renders
 * Markdown. The single-line card summary keeps using compactPreviewText(). */
function compactMultilinePreview(value: unknown, limit: number): string {
  const text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '')
    .replace(/\s+$/, '');
  if (!text) return '';
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** Latest user/bot exchange for a session card. A bot preview is shown only
 * when it is newer than the latest user input; otherwise the card communicates
 * the still-waiting state with the user line alone. */
export function sessionExchangePreview(row: Record<string, any>): SessionExchangePreview {
  const userFullText = compactMultilinePreview(
    row.previewUserFullText
      ?? row.previewUserText
      ?? '',
    4_000,
  );
  const botFullText = row.previewBotState === 'replied'
    ? compactMultilinePreview(row.previewBotFullText ?? row.previewBotText ?? '', 4_000)
    : '';
  return {
    userText: compactPreviewText(userFullText, 120),
    userFullText,
    botText: compactPreviewText(botFullText, 220),
    botFullText,
  };
}

// CLI 过滤选项从 setup 的单一事实源 CLI_OPTIONS 派生，新增 CLI 自动跟随，
// 不再手抄一份（手抄版曾漏 antigravity/traex/mir/kimi/genius）。
// 'unknown' 兜底：没有 cliId 的会话在 filtered() 里按 'unknown' 归类。
export const CLI_FILTER_OPTIONS = [...CLI_OPTIONS.map(o => o.id), 'unknown'];

// 看板卡片左侧状态色条的语义分组，与会话任务状态一一对应：需要你 / 进行中 / 没做完 /
// 本轮已交付 / 空闲。
export type BoardColumnId = 'needs-you' | 'working' | 'todo' | 'done' | 'idle';

export function cssToken(value: unknown): string {
  return String(value ?? 'unknown').toLowerCase().replace(/[^a-z0-9_-]/g, '-');
}

export const SESSION_STATUS_OPTIONS: readonly string[] = SESSION_STATUS_FILTERS.filter(status => status !== 'dormant' && status !== 'closed');

export function sessionStatusText(status: unknown): string {
  const raw = String(status ?? 'unknown');
  const key = `sessions.status.${raw}`;
  const label = t(key);
  return label === key ? raw : label;
}

export function sessionRuntimeCounts(rows: Iterable<any>): {
  logical: number;
  resident: number;
  dormant: number;
} {
  let logical = 0;
  let resident = 0;
  let dormant = 0;
  for (const row of rows) {
    if (matchesSessionRuntimeFilter(row, SESSION_SCOPE_OPEN)) logical++;
    if (matchesSessionRuntimeFilter(row, SESSION_SCOPE_RESIDENT)) resident++;
    if (matchesSessionRuntimeFilter(row, 'dormant')) dormant++;
  }
  return { logical, resident, dormant };
}

export function repoBasename(workingDir: unknown): string {
  const value = String(workingDir ?? '').trim();
  if (!value) return '-';
  const parts = value.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.at(-1) ?? value;
}

function sessionChatKindLabel(s: any): string {
  return s?.chatType === 'p2p' ? t('sessions.directChat') : t('sessions.groupChat');
}

/** 单聊（p2p）会话的展示名：`单聊 · 用户名 - bot名`。
  * 用户名取 chatDisplayName（缺失回退 chatId）；bot 名取 botDisplayName
  * （与表格 bot 列同源）。群聊/未知聊天不走这里。 */
export function sessionDirectChatText(s: any): string {
  const kind = t('sessions.directChat');
  const name = String(s?.chatDisplayName ?? '').trim()
    || String(s?.chatId ?? '').trim()
    || t('sessions.chatUnknown');
  const bot = botDisplayName(s);
  return `${kind} · ${name} - ${bot}`;
}

export function sessionLocationText(s: any): string {
  if (isWecomSource(s)) {
    const kind = s.chatType === 'single' || s.chatType === 'p2p' ? t('sessions.wecomDirectChat') : t('sessions.wecomGroupChat');
    const name = String(s.chatDisplayName ?? '').trim();
    // 服务端给没取到群名的会话填的是「企微私聊」这类占位名，不重复显示。
    const showName = name && !/^(?:企微|企业微信)?(?:私聊|单聊|群聊)$/.test(name);
    return `${t('provider.wecom')} · ${kind}${showName ? ` · ${name}` : ''}`;
  }
  const chatId = String(s?.chatId ?? '').trim();
  if (s?.chatType === 'p2p') return sessionDirectChatText(s);
  const name = chatDisplayTitle(s);
  // 单聊(p2p)：同一个人对不同 bot 的私聊标题都是「单聊 · 申晗」，无法区分是哪个
  // bot。附上 bot 名做后缀（单聊 · 申晗 · <bot名>），让筛选选项/定位可辨别。
  const botSuffix = s?.chatType === 'p2p'
    ? (() => { const b = String(s?.botName ?? '').trim(); return b ? ` · ${b}` : ''; })()
    : '';
  if (name) return `${sessionChatKindLabel(s)} · ${name}${botSuffix}`;
  if (chatId) return `${sessionChatKindLabel(s)} · ${chatId}${botSuffix}`;
  return t('sessions.chatUnknown');
}

export function isUnknownChatSession(
  s: any,
  resolveTitle: (session: any) => string | null = chatDisplayTitle,
): boolean {
  const chatId = String(s?.chatId ?? '').trim();
  return !!chatId && !resolveTitle(s);
}

/** True when a chat-filter label still falls back to the raw `chatId` (no
 * human-readable name resolved). Used to demote unresolved labels during
 * option dedup so a named session always wins over an id-only one. */
export function chatFilterLabelIsUnresolved(label: string, chatId: string): boolean {
  const id = String(chatId ?? '').trim();
  return !!id && String(label ?? '').includes(id);
}

/** Pick the better of two chat-filter labels for the same `chatId`. A label
 * that resolved to a real name beats one that still shows the raw id; when both
 * are equally (un)resolved, fall back to a deterministic lexicographic pick so
 * option ordering stays stable across renders.
 *
 * Fixes the dedup bug where `label < existing` alone let a raw-id label
 * (ASCII `oc_…`, which sorts before CJK names) mask an already-resolved name
 * such as `单聊 · 韩毅 - Nil-RD`. */
export function preferChatFilterLabel(existing: string | undefined, candidate: string, chatId: string): string {
  if (existing === undefined) return candidate;
  const existingUnresolved = chatFilterLabelIsUnresolved(existing, chatId);
  const candidateUnresolved = chatFilterLabelIsUnresolved(candidate, chatId);
  if (existingUnresolved !== candidateUnresolved) {
    return existingUnresolved ? candidate : existing;
  }
  return candidate < existing ? candidate : existing;
}

export function sessionLocationTitle(s: any): string {
  const label = sessionLocationText(s);
  const chatId = String(s?.chatId ?? '').trim();
  return chatId && !label.includes(chatId) ? `${label} · ${chatId}` : label;
}

/** 会话范围与任务状态独立；空串表示当前视图的默认范围。 */
export const SESSION_SCOPE_ANY = '__any';
/** 显式范围不随视图变化：看板默认含已关闭，但点击「可继续」后只看未关闭。 */
export const SESSION_SCOPE_OPEN = '__open';
export const SESSION_SCOPE_RESIDENT = '__resident';

export function resolveSessionScope(scope: string, keepClosed: boolean): string {
  return scope || (keepClosed ? SESSION_SCOPE_ANY : SESSION_SCOPE_OPEN);
}

export function matchesSessionRuntimeFilter(row: Record<string, any>, status: string): boolean {
  if (status === 'closed') return row?.status === 'closed';
  if (row?.status === 'closed') return false;
  if (status === SESSION_SCOPE_OPEN) return true;
  if (status === SESSION_SCOPE_RESIDENT) return typeof row?.workerPid === 'number';
  return status === 'dormant' && row?.status === 'dormant';
}

export interface SessionRowFilters {
  q: string;
  /** '' = 当前视图默认；__any / __open / __resident / dormant / closed = 会话范围。 */
  scope: string;
  /** '' = 全部任务状态；其它 = 任务状态（与会话范围取交集）。 */
  status: string;
  /** '' | 'yes'（/adopt 接入）| 'no'（飞书原生） */
  adopt: string;
  bot: string;
  chat: string;
  /** '' = 全部 CLI；没有 cliId 的会话按 'unknown' 归类。 */
  cli: string;
  showUnknownChats: boolean;
}

/** 会话范围与任务状态取交集；keepClosed 只决定未显式选择范围时的默认值。 */
export function filterSessionRows<T extends Record<string, any>>(
  rows: readonly T[],
  filters: SessionRowFilters,
  options: { keepClosed: boolean; contentMatches?: { has(sessionId: string): boolean } },
): T[] {
  const q = filters.q.trim().toLowerCase();
  const scope = resolveSessionScope(filters.scope, options.keepClosed);
  return rows.filter(s => {
    if (filters.cli && String(s.cliId ?? 'unknown') !== filters.cli) return false;
    if (!filters.showUnknownChats && isUnknownChatSession(s)) return false;
    if (scope !== SESSION_SCOPE_ANY && !matchesSessionRuntimeFilter(s, scope)) return false;
    if (filters.status && !matchesStatusFilter(s, filters.status)) return false;
    if (filters.adopt === 'wecom') { if (!isWecomSource(s)) return false; }
    else if (filters.adopt === 'lark') { if (isWecomSource(s)) return false; }
    else if (filters.adopt && (filters.adopt === 'yes') !== !!s.adopt) return false;
    if (filters.bot && providerBotKey(s) !== filters.bot) return false;
    if (filters.chat && String(s.chatId ?? '') !== filters.chat) return false;
    if (q && !sessionSearchText(s).includes(q) && !options.contentMatches?.has(String(s.sessionId))) return false;
    return true;
  });
}

/** 用户是否施加了真正收窄结果的筛选维度。「显示未知聊天」是独立显示设置（有自己的
 *  开关、默认开启），不算筛选——把它计入会让全新页面在零操作时就出现「清除筛选」。 */
export function hasActiveSessionFilters(filters: SessionRowFilters): boolean {
  return !!(filters.scope || filters.status || filters.bot || filters.chat || filters.cli || filters.adopt);
}

/** 清除筛选：清空范围、任务状态及其它筛选维度，搜索词与「显示未知聊天」显示设置原样保留
 *  （清除筛选不应反过来隐藏一批会话，也不该改写用户的显示偏好）。 */
export function clearSessionFilters(filters: SessionRowFilters): SessionRowFilters {
  return {
    q: filters.q,
    scope: '',
    status: '',
    adopt: '',
    bot: '',
    chat: '',
    cli: '',
    showUnknownChats: filters.showUnknownChats,
  };
}

export function sessionSearchText(s: any): string {
  return `${sessionDisplayTitle(s)} ${JSON.stringify(s)} ${sessionLocationText(s)} ${sessionLocationTitle(s)}`.toLowerCase();
}

export const terminalHref = sessionTerminalHref;

export function shouldOpenWritableTerminal(state: { authed: boolean; publicReadOnly: boolean } = ui): boolean {
  if (state.authed) return true;
  if (state.publicReadOnly) return false;
  return false;
}

// Cohesive icon set for the session-card action bar — stroke-based (CSS sets
// stroke:currentColor), 16px viewBox to match the sidebar nav glyphs. Icons
// instead of text labels keep rows fixed width across locales.
export const ICON = {
  pin: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14.3s4.2-3.9 4.2-7.3A4.2 4.2 0 0 0 8 2.9a4.2 4.2 0 0 0-4.2 4.1C3.8 10.4 8 14.3 8 14.3z"/><circle cx="8" cy="6.9" r="1.5"/></svg>',
  openChat: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.4 2.8h3.8v3.8"/><path d="M13.2 2.8 7.3 8.7"/><path d="M11.5 9.3v2.9a1.2 1.2 0 0 1-1.2 1.2H3.8a1.2 1.2 0 0 1-1.2-1.2V5.7a1.2 1.2 0 0 1 1.2-1.2h2.9"/></svg>',
  details: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.4" y="2.6" width="11.2" height="10.8" rx="2"/><path d="M5.2 5.4h5.6"/><path d="M5.2 8h5.6"/><path d="M5.2 10.6h3.2"/></svg>',
  terminal: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.8" y="2.2" width="12.4" height="10.5" rx="2"/><path d="M1.8 5h12.4"/><circle cx="4" cy="3.6" r=".45" fill="currentColor" stroke="none"/><path d="m4.2 7.3 1.8 1.6-1.8 1.6"/><path d="M8 10.6h3.4"/></svg>',
  key: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6" cy="6.1" r="3"/><path d="M8.1 8.2 13 13.1"/><path d="M11.3 11.4 12.6 10.1"/><path d="M12.7 12.8 13.7 11.8"/></svg>',
  lock: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="7" width="10" height="6.4" rx="1.8"/><path d="M5.1 7V5.4a2.9 2.9 0 0 1 5.8 0V7"/><path d="M8 9.5v1.4"/></svg>',
  unlock: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="7" width="10" height="6.4" rx="1.8"/><path d="M5.1 7V5.3a2.9 2.9 0 0 1 5.1-1.9"/><path d="M8 9.5v1.4"/></svg>',
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 4.2 11.8 11.8"/><path d="M11.8 4.2 4.2 11.8"/></svg>',
  edit: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.7 3.3 12.7 5.3 6.3 11.7 3.7 12.3 4.3 9.7 10.7 3.3z"/></svg>',
  history: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 7.8a4.8 4.8 0 1 0 1.4-3.4"/><path d="M3.2 3.1v3.2h3.2"/><path d="M8 5.4v3l2.1 1.2"/></svg>',
  restart: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.7 6.5A4.8 4.8 0 1 0 13 9"/><path d="M12.7 3.3v3.2H9.5"/></svg>',
  feishu: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 5.2a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v3.3a2 2 0 0 1-2 2H7.1L4.3 13v-2.5H5"/><path d="M9.1 3.2h3.7v3.7"/><path d="M12.8 3.2 8.5 7.5"/></svg>',
  copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4"/><path d="M10.5 5.5V4.1a1.4 1.4 0 0 0-1.4-1.4H4.1a1.4 1.4 0 0 0-1.4 1.4v5a1.4 1.4 0 0 0 1.4 1.4h1.4"/></svg>',
};

export function lockActionLabel(s: any): string {
  return s.locked ? t('sessions.unlock') : t('sessions.lock');
}

// Mint + open the writable web terminal for `s`. The tab is opened synchronously
// inside the click gesture so popup blockers do not reject the delayed URL.
export function openWriteLink(s: any, btn?: HTMLButtonElement): Promise<void> {
  return openSessionWebLink(() => fetch(`/api/sessions/${encodeURIComponent(s.sessionId)}/write-link?target=preferred`), btn);
}

export async function openSessionWebLink(request: () => Promise<Response>, btn?: HTMLButtonElement): Promise<void> {
  const tab = window.open('about:blank', '_blank');
  if (tab) tab.opener = null;
  if (btn) btn.disabled = true;
  try {
    const r = await request();
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body?.ok === false || !body?.url) {
      tab?.close();
      if (r.status !== 401) toast(`${t('sessions.writeLinkFail')}: ${body?.error ?? r.status}`, { kind: 'error' });
      return;
    }
    const url = new URL(body.url, window.location.href);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid session link');
    if (tab) tab.location.href = url.href;
    else window.open(url.href, '_blank', 'noopener');
  } catch (e) {
    tab?.close();
    toast(`${t('sessions.writeLinkFail')}: ${e}`, { kind: 'error' });
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Fetch the session's real spawn command (bin + argv + cwd + env) and copy it to
// the clipboard, for pasting into the debug terminal to reproduce an issue. The
// command carries credentials so the endpoint is management-token-gated (mirrors
// write-link); only writable views expose this action.
export async function copySpawnCommand(s: any, btn?: HTMLButtonElement): Promise<void> {
  if (btn) btn.disabled = true;
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(s.sessionId)}/spawn-command`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body?.ok === false || !body?.command) {
      if (r.status !== 401) toast(`${t('sessions.copyCommandFail')}: ${body?.error ?? r.status}`, { kind: 'error' });
      return;
    }
    if (await copyText(body.command, t('sessions.copyCommand'))) {
      if (btn) {
        const prev = btn.textContent;
        btn.textContent = t('sessions.copyCommandDone');
        setTimeout(() => { if (prev !== null) btn.textContent = prev; }, 1500);
      }
    }
  } catch (e) {
    toast(`${t('sessions.copyCommandFail')}: ${e}`, { kind: 'error' });
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function historySenderKey(message: any): string {
  const rawType = String(message?.senderType ?? 'unknown');
  const type = rawType === 'app' || rawType === 'bot' ? 'bot' : rawType;
  const id = String(message?.senderId ?? '').trim();
  const name = String(message?.senderName ?? '').trim();
  return `${type}:${id || name || 'unknown'}`;
}

export function deriveSessionBoardColumn(s: any): BoardColumnId | null {
  switch (deriveDisplayTaskStatus(s).kind) {
    case 'closed': return null;
    case 'needs_you': return 'needs-you';
    case 'working': return 'working';
    case 'unfinished': return 'todo';
    case 'delivered': return 'done';
    default: return 'idle';
  }
}

/** 会话是否有未完成 TODO（任务态）。openTodos 缺失 = 未知/不支持 → 视为无。 */
export function hasOpenTodos(s: any): boolean {
  const t = s?.openTodos;
  return !!t && typeof t.remaining === 'number' && t.remaining > 0;
}

export function restartConfirmMessage(s: any): string {
  const status = String(s.status ?? 'unknown');
  const cli = String(s.cliId ?? 'unknown');
  const sep = ui.locale === 'zh' ? '：' : ': ';
  return [
    t('sessions.restartConfirmIntro'),
    '',
    `${t('sessions.restartConfirmStatus')}${sep}${sessionStatusText(status)}`,
    `${t('sessions.restartConfirmCli')}${sep}${cli}`,
    '',
    t('sessions.restartConfirmQuestion'),
  ].join('\n');
}

export function canRestartSession(s: any): boolean {
  // No restart for ANY remote CLI, matching the Feishu card render surface and
  // the server's 409 (remote_restart_unsupported): a riff worker refuses the
  // IPC, and a mojo worker executes it — cancelling the remote session.
  return sessionSupports(s, 'restart') && s.status !== 'closed' && !s.adopt && !s.pendingRepo && !isRemoteCliId(s.cliId);
}

/**
 * 会话详情抽屉底部的主操作组：'resume' 只放「恢复」，'live' 放接管 / 重启 / 关闭等
 * 运行中操作，'none' 两组都不放。
 *
 * 飞书（不带 provider 的 legacy 行）只有 closed 才是「恢复」：dormant 只是 worker 退出后
 * 的展示状态，底层会话没有关闭，对它发 resume 会被服务端以 not_closed 拒绝，所以它仍然
 * 走运行中操作。企业微信行按服务端下发的能力：dormant 且声明可恢复时只放「恢复」。
 */
export function drawerFootActions(s: any): 'resume' | 'live' | 'none' {
  const closed = s.status === 'closed';
  if (!isWecomSource(s)) return closed ? 'resume' : 'live';
  if ((closed || s.status === 'dormant') && sessionSupports(s, 'resume')) return 'resume';
  return closed ? 'none' : 'live';
}

export interface PickerBot { larkAppId: string; botName: string; }

/**
 * 「新建会话」机器人选择器的数据源。读取失败（网络断开、Dashboard 登录失效、接口报错）
 * 时返回 `{ ok: false, failure }`，**不能**折叠成空列表：空列表会被画成「没有在线的
 * 机器人可选」并禁用提交，把连接/登录问题误导成机器人全部离线。
 */
export type PickerBotsResult = { ok: true; bots: PickerBot[] } | { ok: false; failure: LoadFailure };

export async function fetchPickerBots(): Promise<PickerBotsResult> {
  const loaded = await loadJson<{ bots?: unknown }>('/api/groups');
  if (!loaded.ok) return loaded;
  const bots: any[] = Array.isArray(loaded.body.bots) ? loaded.body.bots : [];
  return {
    ok: true,
    bots: bots
      .filter((b: any) => b && typeof b.larkAppId === 'string')
      .map((b: any) => ({
        larkAppId: b.larkAppId,
        botName: typeof b.botName === 'string' && b.botName ? b.botName : b.larkAppId,
      })),
  };
}
