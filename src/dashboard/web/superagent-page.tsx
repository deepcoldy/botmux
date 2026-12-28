/**
 * Super-Agent 总览与管理页（`#/superagent`）：
 * - 顶部 Bot 切换器 + Super-Agent 配置状态概览 + 一键跳转 Bot 配置；
 * - KPI 统计条（活跃工单 / 总工单 / 活跃订阅 / Fast-Path 零成本直通 / Handback）；
 * - 主从两栏：左侧工单列表（筛选、搜索、状态切换），
 *   右侧工单详情：以实时子话题原始飞书对话流（`FeishuHistoryView`）为主视图，
 *   本工单路由轨迹与 N:M 订阅锚点收敛在默认折叠的高级调试抽屉内；
 * - 底部最近路由审计流（Fast Path / Slow Path / Handback / Failed）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LoadingState } from './dashboard-components.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useT } from './react-hooks.js';
import { botDefaultsHref } from './bot-defaults.js';
import { sessionDetailHref } from './command-palette-sources.js';
import { loadGroups } from './roles.js';
import { FeishuHistoryView } from './session-history/FeishuHistoryView.js';
import { useSessionHistoryState } from './session-history/useSessionHistoryState.js';
import { useHistoryStickToBottom } from './session-history/useHistoryStickToBottom.js';
import type { HistoryReaction } from './session-history/types.js';
import {
  SUPERAGENT_SUBSCRIPTION_KINDS,
  isSuperAgentSubscriptionKind,
  isTicketActiveStatus,
  type SuperAgentEventStatus,
  type SuperAgentRoutingPath,
  type SuperAgentSubscriptionKind,
  type SuperAgentTicketStatus,
} from '../../core/superagent/model.js';
import {
  addSuperAgentSubscription,
  closeSuperAgentTicket,
  fetchSuperAgentOverview,
  removeSuperAgentSubscription,
  reopenSuperAgentTicket,
  type SuperAgentDashboardTicket,
  type SuperAgentOverviewResponse,
} from './superagent-api.js';

type StatusFilter = 'active' | 'all' | 'closed';

const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const AUTH_FAILURE_STATUS_RE = /(?:^|[\s:(\[])(?:http\s*)?(401|403)(?:$|[\s:)\],.;-])/i;
const AUTH_FAILURE_KEYWORD_RE = /\b(?:unauthorized|forbidden|unauthenticated|auth_required|authentication_required|not_authenticated|access_denied)\b|authentication\s+required|not\s+authenticated/i;

export const MAX_SUBSCRIPTION_CHAT_ID_LEN = 128;
export const MAX_SUBSCRIPTION_REF_ID_LEN = 256;

export type SubscriptionValidationResult =
  | { ok: true; kind: SuperAgentSubscriptionKind; chatId: string; refId: string }
  | { ok: false; error: string };

/**
 * 仅放行显式 http/https 且无控制字符与 userinfo 凭据段的外链 URL（fail-closed）。
 */
export function sanitizeExternalJumpUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  if (ASCII_CONTROL_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.href;
}

/**
 * 识别 401/403 及鉴权失效错误，用于触发页面 fail-closed 敏感态清空。
 */
export function isAuthFailureError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'string') {
    return AUTH_FAILURE_STATUS_RE.test(err) || AUTH_FAILURE_KEYWORD_RE.test(err);
  }
  if (typeof err === 'object') {
    const record = err as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      message?: unknown;
      error?: unknown;
    };
    if (record.status === 401 || record.status === 403 || record.statusCode === 401 || record.statusCode === 403) {
      return true;
    }
    for (const candidate of [record.message, record.error, record.code]) {
      if (typeof candidate === 'string' && (AUTH_FAILURE_STATUS_RE.test(candidate) || AUTH_FAILURE_KEYWORD_RE.test(candidate))) {
        return true;
      }
    }
    if (err instanceof Error) {
      return AUTH_FAILURE_STATUS_RE.test(err.message) || AUTH_FAILURE_KEYWORD_RE.test(err.message);
    }
  }
  return false;
}

/**
 * 校验订阅表单输入（运行时枚举白名单、长度边界、禁止控制字符与空白）。
 */
export function validateSubscriptionInput(input: {
  kind: string;
  chatId: string;
  refId: string;
}): SubscriptionValidationResult {
  if (!isSuperAgentSubscriptionKind(input.kind)) {
    return { ok: false, error: '无效的订阅类型' };
  }
  if (typeof input.chatId !== 'string' || typeof input.refId !== 'string') {
    return { ok: false, error: 'Chat ID 与 Ref ID 不能为空' };
  }
  if (ASCII_CONTROL_RE.test(input.chatId) || ASCII_CONTROL_RE.test(input.refId)) {
    return { ok: false, error: 'Chat ID 或 Ref ID 包含非法控制字符' };
  }
  const chatId = input.chatId.trim();
  const refId = input.refId.trim();
  if (!chatId || !refId) {
    return { ok: false, error: 'Chat ID 与 Ref ID 不能为空' };
  }
  if (chatId.length > MAX_SUBSCRIPTION_CHAT_ID_LEN) {
    return { ok: false, error: `Chat ID 长度不能超过 ${MAX_SUBSCRIPTION_CHAT_ID_LEN} 个字符` };
  }
  if (refId.length > MAX_SUBSCRIPTION_REF_ID_LEN) {
    return { ok: false, error: `Ref ID 长度不能超过 ${MAX_SUBSCRIPTION_REF_ID_LEN} 个字符` };
  }
  if (/\s/.test(chatId) || /\s/.test(refId)) {
    return { ok: false, error: 'Chat ID 或 Ref ID 不能包含空白字符' };
  }
  return { ok: true, kind: input.kind, chatId, refId };
}

export function ticketCompositeKey(routerAppId: string, ticketId: string): string {
  return `${routerAppId}:${ticketId}`;
}

function TicketConversationPane(props: {
  sessionId?: string;
  ticketId: string;
}): React.JSX.Element {
  const tr = useT();
  const { sessionId } = props;
  const {
    historyState: state,
    openHistoryById,
    closeHistoryModal,
    loadMoreSessionHistory,
    updateHistoryReactions,
    refreshHistoryModal,
  } = useSessionHistoryState();
  // 严格按当前工单 sessionId 过滤共享历史状态，避免切换工单瞬间或挂起窗口串漏上一工单会话内容。
  const activeState = sessionId && state?.sessionId === sessionId ? state : null;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { initialPinCompleteRef, initialPinVersion, releaseStickiness } = useHistoryStickToBottom({
    containerRef: scrollRef,
    sessionId: activeState?.sessionId,
    openGeneration: activeState?.openGeneration,
    active: Boolean(activeState),
    messages: activeState?.messages ?? [],
  });

  useEffect(() => {
    if (sessionId) openHistoryById(sessionId);
    else closeHistoryModal();
    return () => {
      closeHistoryModal();
    };
  }, [sessionId, openHistoryById, closeHistoryModal]);

  const handleLoadMore = useCallback(() => {
    if (!activeState) return;
    releaseStickiness();
    loadMoreSessionHistory();
  }, [activeState, loadMoreSessionHistory, releaseStickiness]);

  const refresh = useCallback((): Promise<void> => (
    sessionId ? refreshHistoryModal(sessionId) : Promise.resolve()
  ), [sessionId, refreshHistoryModal]);

  const handleReactionsChange = useCallback((messageId: string, reactions: HistoryReaction[]) => {
    if (activeState?.sessionId) updateHistoryReactions(activeState.sessionId, messageId, reactions);
  }, [activeState?.sessionId, updateHistoryReactions]);

  return (
    <div className="sa-history-section">
      <div className="sa-history-head">
        <div className="sa-history-head-left">
          <h3>{tr('superAgent.conversationTitle')}</h3>
          {activeState && !activeState.loading && activeState.messages.length > 0 ? (
            <span className="sa-chip">{activeState.messages.length}</span>
          ) : null}
        </div>
        {sessionId ? (
          <button
            type="button"
            className="sa-mini-btn"
            disabled={!activeState || activeState.loading}
            onClick={() => { void refresh(); }}
          >
            {tr('superAgent.conversationRefresh')}
          </button>
        ) : null}
      </div>

      <div className="sa-history-body" ref={scrollRef}>
        {!sessionId ? (
          <div className="sa-history-state">{tr('superAgent.conversationNoSession')}</div>
        ) : !activeState || activeState.loading ? (
          <div className="sa-history-state">{tr('superAgent.conversationLoading')}</div>
        ) : activeState.accessError ? (
          <div className="sa-history-state is-error">
            <span>
              {tr('superAgent.conversationLoadFailed')}：{activeState.accessError.kind === 'forbidden' ? '403' : '401'}
            </span>
          </div>
        ) : activeState.error ? (
          <div className="sa-history-state is-error">
            <span>{tr('superAgent.conversationLoadFailed')}：{activeState.error}</span>
            <button type="button" className="sa-mini-btn" onClick={() => { void refresh(); }}>
              {tr('superAgent.conversationRetry')}
            </button>
          </div>
        ) : activeState.messages.length === 0 ? (
          <div className="sa-history-state">{tr('superAgent.conversationEmpty')}</div>
        ) : (
          <FeishuHistoryView
            sessionId={activeState.sessionId}
            messages={activeState.messages}
            ownerOpenId={activeState.ownerOpenId}
            scope={activeState.scope}
            hasMore={activeState.hasMore}
            loadingMore={activeState.loadingMore}
            loadMoreFailed={activeState.loadMoreFailed}
            onLoadMore={activeState.hasMore ? handleLoadMore : undefined}
            scrollContainerRef={scrollRef}
            initialPinCompleteRef={initialPinCompleteRef}
            initialPinVersion={initialPinVersion}
            onReactionsChange={handleReactionsChange}
            onRefreshHistory={refresh}
          />
        )}
      </div>
    </div>
  );
}

export function formatTime(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '-';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '-';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function ticketStatusTone(status: SuperAgentTicketStatus): string {
  switch (status) {
    case 'running': return 'ok';
    case 'open': return 'info';
    case 'waiting': return 'warn';
    case 'done': return 'done';
    case 'closed': return 'muted';
  }
}

function ticketStatusLabel(status: SuperAgentTicketStatus, tr: (k: string) => string): string {
  switch (status) {
    case 'running': return tr('superAgent.status.running');
    case 'open': return tr('superAgent.status.open');
    case 'waiting': return tr('superAgent.status.waiting');
    case 'done': return tr('superAgent.status.done');
    case 'closed': return tr('superAgent.status.closed');
  }
}

function routingPathLabel(path: SuperAgentRoutingPath, tr: (k: string) => string): string {
  switch (path) {
    case 'passthrough_quote': return tr('superAgent.path.quote');
    case 'passthrough_tag': return tr('superAgent.path.tag');
    case 'passthrough_thread': return tr('superAgent.path.thread');
    case 'passthrough_sticky': return tr('superAgent.path.sticky');
    case 'router_eval': return tr('superAgent.path.router');
    case 'router_converge': return tr('superAgent.path.converge');
    case 'handback': return tr('superAgent.path.handback');
    case 'worker_relay': return tr('superAgent.path.relay');
  }
}

function eventStatusLabel(status: SuperAgentEventStatus, tr: (k: string) => string): string {
  switch (status) {
    case 'admitted': return tr('superAgent.eventStatus.admitted');
    case 'delivered': return tr('superAgent.eventStatus.delivered');
    case 'handback': return tr('superAgent.eventStatus.handback');
    case 'failed': return tr('superAgent.eventStatus.failed');
  }
}

function subscriptionKindLabel(kind: SuperAgentSubscriptionKind, tr: (k: string) => string): string {
  switch (kind) {
    case 'thread': return tr('superAgent.subKind.thread');
    case 'anchor_msg': return tr('superAgent.subKind.anchor_msg');
    case 'external': return tr('superAgent.subKind.external');
  }
}

function routingDetailLabel(
  detail: string | undefined,
  displayChat: (chatId?: string | null, opts?: { isOrigin?: boolean }) => string,
  tr: (k: string) => string,
): string {
  if (!detail) return '-';
  switch (detail) {
    case 'quote_anchor': return tr('superAgent.detail.quote_anchor');
    case 'explicit_tag': return tr('superAgent.detail.explicit_tag');
    case 'subscribed_thread': return tr('superAgent.detail.subscribed_thread');
    case 'sticky_single_active': return tr('superAgent.detail.sticky_single_active');
    case 'passthrough_delivery_failed': return tr('superAgent.detail.deliveryFailed');
    default: break;
  }
  if (detail.startsWith('converged_to:')) {
    const target = detail.slice('converged_to:'.length).trim();
    return `${tr('superAgent.detail.convergedTo')}（${displayChat(target, { isOrigin: true })}）`;
  }
  if (detail.startsWith('converge:')) {
    const body = detail.slice('converge:'.length);
    const [src, dst] = body.split('->');
    if (src && dst) {
      return `${tr('superAgent.detail.converging')}（${displayChat(src.trim(), { isOrigin: true })} → ${displayChat(dst.trim(), { isOrigin: true })}）`;
    }
    return tr('superAgent.detail.converging');
  }
  if (detail.startsWith('partial_ok:')) {
    return `${tr('superAgent.detail.partialOk')}：${detail.slice('partial_ok:'.length).trim()}`;
  }
  return detail;
}

// Ticket numbers are per Router bot, so a selection only matches the same bot's ticket.
function isSelected(ticket: SuperAgentDashboardTicket, selection: { routerAppId: string; ticketId: string } | null): boolean {
  return !!selection && ticket.routerAppId === selection.routerAppId && ticket.ticketId === selection.ticketId;
}

function SuperAgentPage() {
  const tr = useT();
  const [data, setData] = useState<SuperAgentOverviewResponse | null>(null);
  const [knownBots, setKnownBots] = useState<SuperAgentOverviewResponse['bots']>([]);
  const [selectedAppId, setSelectedAppId] = useState<string>('');
  const [ticketSelection, setTicketSelection] = useState<{ routerAppId: string; ticketId: string; pinned?: true } | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [chatNames, setChatNames] = useState<Map<string, string>>(() => new Map());
  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  // 生命周期与请求/变更代际守卫：防止卸载后写态、切换 Bot 后旧变更回写以及同 tick 并发重入。
  const mountedRef = useRef(true);
  const selectedAppIdRef = useRef('');
  const activeTicketKeyRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const loadGenRef = useRef(0);
  const mutationGenRef = useRef(0);
  const authClearedRef = useRef(false);

  // 新增订阅表单状态（高级调试抽屉内）
  const [subKind, setSubKind] = useState<SuperAgentSubscriptionKind>('thread');
  const [subChatId, setSubChatId] = useState('');
  const [subRefId, setSubRefId] = useState('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadGenRef.current += 1;
      mutationGenRef.current += 1;
      busyRef.current = false;
    };
  }, []);

  const clearAuthSensitiveState = useCallback(() => {
    authClearedRef.current = true;
    loadGenRef.current += 1;
    mutationGenRef.current += 1;
    busyRef.current = false;
    selectedAppIdRef.current = '';
    activeTicketKeyRef.current = null;
    setData(null);
    setKnownBots([]);
    setSelectedAppId('');
    setTicketSelection(null);
    setChatNames(new Map());
    setGroupsLoaded(false);
    setNotice(null);
    setBusy(false);
    setLoading(false);
    setSummaryExpanded(false);
    setSubKind('thread');
    setSubChatId('');
    setSubRefId('');
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadGroups()
      .then(({ groups }) => {
        if (cancelled || !mountedRef.current || authClearedRef.current) return;
        const map = new Map<string, string>();
        for (const g of groups) {
          if (g.chatId && g.name) map.set(g.chatId, g.name);
        }
        setChatNames(map);
        setGroupsLoaded(true);
      })
      .catch(() => {
        // Group name enrichment is best-effort; raw chat IDs remain fallback.
      });
    return () => { cancelled = true; };
  }, []);

  const load = useCallback(async (appIdOverride?: string) => {
    const gen = ++loadGenRef.current;
    const requestedAppId = appIdOverride !== undefined
      ? appIdOverride
      : (selectedAppIdRef.current || undefined);
    setError(null);
    try {
      const resp = await fetchSuperAgentOverview({
        appId: requestedAppId || undefined,
        includeClosed: true,
        eventLimit: 50,
      });
      // 已有更新的请求（典型：快速切换 Bot）发出或组件已卸载时，丢弃本次过期响应。
      if (!mountedRef.current || gen !== loadGenRef.current) return;
      authClearedRef.current = false;
      setData(resp);
      setKnownBots(resp.bots);
      const nextAppId = resp.selectedAppId ?? '';
      if (nextAppId && nextAppId !== selectedAppIdRef.current) {
        selectedAppIdRef.current = nextAppId;
        setSelectedAppId(nextAppId);
      }
      setTicketSelection(prev => {
        if (prev && resp.tickets.some(t => isSelected(t, prev))) return prev;
        const first = resp.tickets[0];
        return first ? { routerAppId: first.routerAppId, ticketId: first.ticketId } : null;
      });
    } catch (err) {
      if (!mountedRef.current || gen !== loadGenRef.current) return;
      if (isAuthFailureError(err)) {
        clearAuthSensitiveState();
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && gen === loadGenRef.current) setLoading(false);
    }
  }, [clearAuthSensitiveState]);

  useEffect(() => {
    void load();
  }, [load]);

  const currentBot = useMemo(
    () => data?.bots.find(b => b.larkAppId === (selectedAppId || data.selectedAppId)),
    [data, selectedAppId],
  );

  const filteredTickets = useMemo(() => {
    const list = data?.tickets ?? [];
    const q = query.trim().toLowerCase();
    return list.filter(t => {
      if (statusFilter === 'active' && !isTicketActiveStatus(t.status)) return false;
      if (statusFilter === 'closed' && isTicketActiveStatus(t.status)) return false;
      if (!q) return true;
      return (
        t.ticketId.toLowerCase().includes(q)
        || t.title.toLowerCase().includes(q)
        || t.summary.toLowerCase().includes(q)
        || (t.workerThreadRoot ?? '').toLowerCase().includes(q)
      );
    });
  }, [data, statusFilter, query]);

  const activeTicket: SuperAgentDashboardTicket | undefined = useMemo(
    () => filteredTickets.find(t => isSelected(t, ticketSelection))
      ?? (ticketSelection?.pinned ? data?.tickets.find(t => isSelected(t, ticketSelection)) : undefined)
      ?? filteredTickets[0],
    [data, filteredTickets, ticketSelection],
  );
  activeTicketKeyRef.current = activeTicket ? ticketCompositeKey(activeTicket.routerAppId, activeTicket.ticketId) : null;

  // A pinned ticket stays in the detail pane outside the current filter (recent-event jump, or the
  // ticket just marked done/closed/reopened) until the user changes the filter again.
  const unpinTicket = () => {
    setTicketSelection(prev => prev?.pinned ? { routerAppId: prev.routerAppId, ticketId: prev.ticketId } : prev);
  };
  const pinTicket = (routerAppId: string, ticketId: string) => setTicketSelection({ routerAppId, ticketId, pinned: true });

  useEffect(() => {
    setSummaryExpanded(false);
    // The detail can switch tickets without a click (filtering); never carry a half-typed
    // subscription over to another ticket.
    setSubKind('thread');
    setSubChatId('');
    setSubRefId('');
  }, [activeTicket?.routerAppId, activeTicket?.ticketId]);

  const botOptions = data?.bots ?? knownBots;

  const botNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of botOptions) {
      map.set(b.larkAppId, b.botName);
    }
    return map;
  }, [botOptions]);

  const ticketTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of data?.tickets ?? []) {
      map.set(ticketCompositeKey(t.routerAppId, t.ticketId), t.title);
    }
    return map;
  }, [data?.tickets]);

  const displayChat = useCallback((chatId?: string | null, opts?: { isOrigin?: boolean }): string => {
    if (!chatId) return '-';
    const known = chatNames.get(chatId);
    if (known) return known;
    if (groupsLoaded && opts?.isOrigin) {
      return tr('superAgent.privateChatLabel');
    }
    return chatId;
  }, [chatNames, groupsLoaded, tr]);

  const displayBot = useCallback((appId?: string | null): string => {
    if (!appId) return '-';
    return botNameMap.get(appId) ?? appId;
  }, [botNameMap]);

  const activeTicketEvents = useMemo(() => {
    if (!activeTicket || !data?.events) return [];
    return data.events.filter(ev => ev.routerAppId === activeTicket.routerAppId && ev.ticketId === activeTicket.ticketId);
  }, [activeTicket, data?.events]);

  const runMutation = async (
    fn: () => Promise<void>,
    okMsg: string,
    opts?: { targetAppId?: string; onSuccess?: () => void },
  ) => {
    if (busyRef.current) return;
    const targetAppId = opts?.targetAppId ?? (selectedAppIdRef.current || data?.selectedAppId || '');
    const mGen = ++mutationGenRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (!mountedRef.current || mGen !== mutationGenRef.current) return;
      if (targetAppId && selectedAppIdRef.current && selectedAppIdRef.current !== targetAppId) return;
      opts?.onSuccess?.();
      setNotice(okMsg);
      await load(targetAppId || undefined);
    } catch (err) {
      if (!mountedRef.current || mGen !== mutationGenRef.current) return;
      if (isAuthFailureError(err)) {
        clearAuthSensitiveState();
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
      if (targetAppId && selectedAppIdRef.current && selectedAppIdRef.current !== targetAppId) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && mGen === mutationGenRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const effectiveAppId = selectedAppId || data?.selectedAppId || '';
  const safeJumpUrl = activeTicket ? sanitizeExternalJumpUrl(activeTicket.jumpUrl) : null;

  if (loading && !data && knownBots.length === 0) {
    return <LoadingState label={tr('superAgent.loading')} />;
  }

  return (
    <div className="sa-page" data-superagent-page>
      <header className="sa-header">
        <div>
          <h1 className="sa-title">{tr('superAgent.pageTitle')}</h1>
          <p className="sa-subtitle">{tr('superAgent.pageSubtitle')}</p>
        </div>
        <div className="sa-header-actions">
          {botOptions.length > 0 ? (
            <select
              className="sa-bot-select"
              aria-label={tr('superAgent.selectBot')}
              value={effectiveAppId}
              onChange={e => {
                const next = e.currentTarget.value;
                selectedAppIdRef.current = next;
                mutationGenRef.current += 1;
                busyRef.current = false;
                setSelectedAppId(next);
                setTicketSelection(null);
                setData(null);
                setError(null);
                setNotice(null);
                setBusy(false);
                setLoading(true);
                void load(next);
              }}
            >
              {botOptions.map(b => (
                <option key={b.larkAppId} value={b.larkAppId}>
                  {b.botName} {b.superAgent?.enabled ? '● Super-Agent' : '(未开启)'}
                </option>
              ))}
            </select>
          ) : null}
          {effectiveAppId ? (
            <a className="sa-link-btn" href={botDefaultsHref({ bot: effectiveAppId, section: 'super-agent' })}>
              {tr('superAgent.configureBot')}
            </a>
          ) : null}
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => { void load(effectiveAppId || undefined); }}
          >
            {tr('superAgent.refresh')}
          </button>
        </div>
      </header>

      {error ? <div className="sa-banner is-error">{error}</div> : null}
      {notice ? <div className="sa-banner is-ok">{notice}</div> : null}

      {currentBot && !currentBot.superAgent?.enabled ? (
        <div className="sa-banner is-warn">
          <span>
            {tr('superAgent.notEnabledHint')}
          </span>
          <a className="sa-link-btn" href={botDefaultsHref({ bot: currentBot.larkAppId, section: 'super-agent' })}>
            {tr('superAgent.goEnable')} →
          </a>
        </div>
      ) : null}

      {currentBot?.superAgent?.enabled ? (
        <div className="sa-config-strip">
          <span className="sa-chip is-ok">
            {currentBot.superAgent.routerSessionMode === 'per_chat'
              ? tr('superAgent.routerPerChat')
              : tr('superAgent.routerUnified')}
          </span>
          <span className="sa-chip is-ok">
            {currentBot.superAgent.globalScope === 'all_chats'
              ? tr('superAgent.scopeAllChats')
              : tr('superAgent.scopeAllowlist')}
          </span>
          <span className="sa-chip">
            {tr('superAgent.dmEntry')}：{currentBot.superAgent.includeDm !== false ? tr('superAgent.on') : tr('superAgent.off')}
          </span>
          {currentBot.superAgent.defaultWorkerChatId ? (
            <span className="sa-chip" title={currentBot.superAgent.defaultWorkerChatId}>
              {tr('superAgent.workerChat')}：{displayChat(currentBot.superAgent.defaultWorkerChatId)}
            </span>
          ) : null}
          {currentBot.superAgent.defaultWorkerAppId ? (
            <span className="sa-chip" title={currentBot.superAgent.defaultWorkerAppId}>
              {tr('superAgent.workerApp')}：{displayBot(currentBot.superAgent.defaultWorkerAppId)}
            </span>
          ) : null}
          <span className="sa-chip">
            {tr('superAgent.inlineCap')}：{currentBot.superAgent.maxInlineTickets ?? 12}
          </span>
          <span className="sa-chip">
            {tr('superAgent.handbackCap')}：{currentBot.superAgent.maxHandbacksPerMessage ?? 2}
          </span>
        </div>
      ) : null}

      <section className="sa-kpi-grid">
        <div className="sa-kpi-card">
          <span className="sa-kpi-label">{tr('superAgent.kpi.activeTickets')}</span>
          <strong className="sa-kpi-value">{data?.stats.activeTickets ?? 0}</strong>
        </div>
        <div className="sa-kpi-card">
          <span className="sa-kpi-label">{tr('superAgent.kpi.totalTickets')}</span>
          <strong className="sa-kpi-value">{data?.stats.totalTickets ?? 0}</strong>
        </div>
        <div className="sa-kpi-card">
          <span className="sa-kpi-label">{tr('superAgent.kpi.activeSubs')}</span>
          <strong className="sa-kpi-value">{data?.stats.activeSubscriptions ?? 0}</strong>
        </div>
        <div className="sa-kpi-card">
          <span className="sa-kpi-label">{tr('superAgent.kpi.fastPath')}</span>
          <strong className="sa-kpi-value">{data?.stats.fastPathEvents ?? 0}</strong>
        </div>
        <div className="sa-kpi-card">
          <span className="sa-kpi-label">{tr('superAgent.kpi.handbacks')}</span>
          <strong className="sa-kpi-value">{data?.stats.handbackEvents ?? 0}</strong>
        </div>
      </section>

      <div className="sa-main-grid">
        <section className="sa-panel sa-ticket-list-panel">
          <div className="sa-panel-head">
            <div className="sa-tabs" role="tablist">
              {(['active', 'all', 'closed'] as StatusFilter[]).map(tab => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === tab}
                  className={`sa-tab${statusFilter === tab ? ' is-active' : ''}`}
                  onClick={() => {
                    if (tab === statusFilter) return;
                    setStatusFilter(tab);
                    unpinTicket();
                  }}
                >
                  {tr(`superAgent.filter.${tab}`)}
                </button>
              ))}
            </div>
            <input
              type="search"
              className="sa-search"
              placeholder={tr('superAgent.searchPlaceholder')}
              value={query}
              onChange={e => {
                setQuery(e.currentTarget.value);
                unpinTicket();
              }}
            />
          </div>

          {filteredTickets.length === 0 ? (
            <div className="sa-empty">{tr('superAgent.emptyTickets')}</div>
          ) : (
            <ul className="sa-ticket-list">
              {filteredTickets.map(ticket => {
                const selected = isSelected(ticket, activeTicket ?? null);
                const activeSubCount = ticket.subscriptions.filter(s => s.active).length;
                return (
                  <li
                    key={ticketCompositeKey(ticket.routerAppId, ticket.ticketId)}
                    className={`sa-ticket-item${selected ? ' is-selected' : ''}`}
                    onClick={() => setTicketSelection({ routerAppId: ticket.routerAppId, ticketId: ticket.ticketId })}
                  >
                    <div className="sa-ticket-row-top">
                      <span className="sa-ticket-id">{ticket.ticketId}</span>
                      <span className={`sa-badge is-${ticketStatusTone(ticket.status)}`}>
                        {ticketStatusLabel(ticket.status, tr)}
                      </span>
                      <strong className="sa-ticket-title">{ticket.title}</strong>
                    </div>
                    {ticket.summary ? <p className="sa-ticket-summary">{ticket.summary}</p> : null}
                    <div className="sa-ticket-meta">
                      <span>{tr('superAgent.subsCount')}：{activeSubCount}</span>
                      <span>{formatTime(ticket.lastRoutedAt)}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="sa-panel sa-detail-panel">
          {!activeTicket ? (
            <div className="sa-empty">{tr('superAgent.selectTicketHint')}</div>
          ) : (
            <>
              <div className="sa-detail-head">
                <div>
                  <div className="sa-detail-title-row">
                    <span className="sa-ticket-id">{activeTicket.ticketId}</span>
                    <span className={`sa-badge is-${ticketStatusTone(activeTicket.status)}`}>
                      {ticketStatusLabel(activeTicket.status, tr)}
                    </span>
                    <h2>{activeTicket.title}</h2>
                  </div>
                  <p className="sa-detail-meta">
                    <span title={activeTicket.originChatId}>
                      {tr('superAgent.originChat')}：{displayChat(activeTicket.originChatId, { isOrigin: true })}
                    </span>
                    {' · '}
                    <span title={activeTicket.workerAppId ?? effectiveAppId}>
                      Worker：{displayBot(activeTicket.workerAppId ?? activeTicket.routerAppId)}
                    </span>
                    {activeTicket.workerChatId ? (
                      <span title={activeTicket.workerChatId}>
                        {' / '}{displayChat(activeTicket.workerChatId)}
                      </span>
                    ) : null}
                  </p>
                </div>
                {/* Remount per ticket: a press that started on the previous ticket must not land on this one. */}
                <div className="sa-detail-actions" key={ticketCompositeKey(activeTicket.routerAppId, activeTicket.ticketId)}>
                  {safeJumpUrl ? (
                    <a className="sa-link-btn" href={safeJumpUrl} target="_blank" rel="noopener noreferrer">
                      🔗 {tr('superAgent.openFeishuThread')}
                    </a>
                  ) : null}
                  {activeTicket.workerSessionId ? (
                    <a className="sa-link-btn" href={sessionDetailHref(activeTicket.workerSessionId)}>
                      {tr('superAgent.openSession')}
                    </a>
                  ) : null}
                  {isTicketActiveStatus(activeTicket.status) ? (
                    <>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => {
                          if (busyRef.current) return;
                          pinTicket(activeTicket.routerAppId, activeTicket.ticketId);
                          void runMutation(
                            () => closeSuperAgentTicket(activeTicket.routerAppId, activeTicket.ticketId, { status: 'done' }).then(() => {}),
                            `${activeTicket.ticketId} 已标记完成`,
                            { targetAppId: activeTicket.routerAppId },
                          );
                        }}
                      >
                        {tr('superAgent.markDone')}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => {
                          if (busyRef.current) return;
                          pinTicket(activeTicket.routerAppId, activeTicket.ticketId);
                          void runMutation(
                            () => closeSuperAgentTicket(activeTicket.routerAppId, activeTicket.ticketId, { status: 'closed' }).then(() => {}),
                            `${activeTicket.ticketId} 已关闭`,
                            { targetAppId: activeTicket.routerAppId },
                          );
                        }}
                      >
                        {tr('superAgent.closeTicket')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => {
                        if (busyRef.current) return;
                        pinTicket(activeTicket.routerAppId, activeTicket.ticketId);
                        void runMutation(
                          () => reopenSuperAgentTicket(activeTicket.routerAppId, activeTicket.ticketId).then(() => {}),
                          `${activeTicket.ticketId} 已重新打开`,
                          { targetAppId: activeTicket.routerAppId },
                        );
                      }}
                    >
                      {tr('superAgent.reopenTicket')}
                    </button>
                  )}
                </div>
              </div>

              {activeTicket.summary ? (
                <div className="sa-summary-box">
                  <div className="sa-summary-head">
                    <strong>{tr('superAgent.latestSummary')}</strong>
                    {activeTicket.summary.length > 160 ? (
                      <button
                        type="button"
                        className="sa-summary-toggle"
                        onClick={() => setSummaryExpanded(v => !v)}
                      >
                        {summaryExpanded ? tr('superAgent.collapseSummary') : tr('superAgent.expandSummary')}
                      </button>
                    ) : null}
                  </div>
                  <p className={activeTicket.summary.length > 160 && !summaryExpanded ? 'is-clamped' : undefined}>
                    {activeTicket.summary}
                  </p>
                </div>
              ) : null}

              <TicketConversationPane
                sessionId={activeTicket.workerSessionId}
                ticketId={activeTicket.ticketId}
              />

              {activeTicketEvents.length > 0 ? (
                <details className="sa-debug-details" key={`events-${ticketCompositeKey(activeTicket.routerAppId, activeTicket.ticketId)}`}>
                  <summary>
                    {tr('superAgent.ticketEventsTitle')}（{activeTicketEvents.length}）
                  </summary>
                  <table className="sa-table">
                    <thead>
                      <tr>
                        <th>{tr('superAgent.eventTime')}</th>
                        <th>{tr('superAgent.eventPath')}</th>
                        <th>{tr('superAgent.statusLabel')}</th>
                        <th>{tr('superAgent.eventDetail')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeTicketEvents.map(ev => (
                        <tr key={ev.eventId}>
                          <td className="sa-mono">{formatTime(ev.updatedAt)}</td>
                          <td><span className="sa-chip">{routingPathLabel(ev.path, tr)}</span></td>
                          <td>
                            <span className={`sa-badge is-${ev.status === 'delivered' ? 'ok' : ev.status === 'failed' ? 'danger' : 'warn'}`}>
                              {eventStatusLabel(ev.status, tr)}{ev.handbackCount > 0 ? `（${ev.handbackCount}）` : ''}
                            </span>
                          </td>
                          <td title={ev.detail ?? undefined}>
                            {ev.sourcePreview ? `${ev.sourcePreview} · ` : ''}
                            {routingDetailLabel(ev.detail, displayChat, tr)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              ) : null}

              <details className="sa-debug-details" key={`subs-${ticketCompositeKey(activeTicket.routerAppId, activeTicket.ticketId)}`}>
                <summary>
                  {tr('superAgent.subscriptionsDebugTitle')}（{activeTicket.subscriptions.length}）
                </summary>
                <div className="sa-sub-section">
                  {activeTicket.subscriptions.length === 0 ? (
                    <p className="sa-muted">{tr('superAgent.emptySubs')}</p>
                  ) : (
                    <table className="sa-table">
                      <thead>
                        <tr>
                          <th>{tr('superAgent.subKind')}</th>
                          <th>Chat</th>
                          <th>Ref ID</th>
                          <th>{tr('superAgent.statusLabel')}</th>
                          <th>{tr('superAgent.actionLabel')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeTicket.subscriptions.map(sub => (
                          <tr key={sub.subId}>
                            <td>
                              <span className="sa-chip" title={sub.kind}>
                                {subscriptionKindLabel(sub.kind, tr)}
                              </span>
                            </td>
                            <td title={sub.chatId}>{displayChat(sub.chatId, { isOrigin: sub.chatId === activeTicket.originChatId })}</td>
                            <td className="sa-mono">{sub.refId}</td>
                            <td>
                              <span className={`sa-badge is-${sub.active ? 'ok' : 'muted'}`}>
                                {sub.active ? tr('superAgent.active') : tr('superAgent.inactive')}
                              </span>
                            </td>
                            <td>
                              {sub.active ? (
                                <button
                                  type="button"
                                  className="sa-mini-btn"
                                  disabled={busy}
                                  onClick={() => void runMutation(
                                    () => removeSuperAgentSubscription(activeTicket.routerAppId, activeTicket.ticketId, {
                                      kind: sub.kind,
                                      chatId: sub.chatId,
                                      refId: sub.refId,
                                    }).then(() => {}),
                                    `已退订 ${sub.kind}:${sub.refId}`,
                                    { targetAppId: activeTicket.routerAppId },
                                  )}
                                >
                                  {tr('superAgent.unsubscribe')}
                                </button>
                              ) : '-'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}

                  <form
                    className="sa-sub-form"
                    onSubmit={e => {
                      e.preventDefault();
                      if (busy || busyRef.current) return;
                      const rawChatId = subChatId.length > 0
                        ? (ASCII_CONTROL_RE.test(subChatId) ? subChatId : (subChatId.trim() || activeTicket.originChatId || ''))
                        : (activeTicket.originChatId ?? '');
                      const validated = validateSubscriptionInput({
                        kind: subKind,
                        chatId: rawChatId,
                        refId: subRefId,
                      });
                      if (!validated.ok) {
                        setNotice(null);
                        setError(validated.error);
                        return;
                      }
                      const targetRouterAppId = activeTicket.routerAppId;
                      const targetTicketId = activeTicket.ticketId;
                      const submittedKey = ticketCompositeKey(targetRouterAppId, targetTicketId);
                      void runMutation(
                        async () => {
                          await addSuperAgentSubscription(targetRouterAppId, targetTicketId, {
                            kind: validated.kind,
                            chatId: validated.chatId,
                            refId: validated.refId,
                          });
                        },
                        `已为 ${targetTicketId} 添加订阅`,
                        {
                          targetAppId: targetRouterAppId,
                          onSuccess: () => {
                            if (activeTicketKeyRef.current === submittedKey) {
                              setSubRefId('');
                              setSubChatId('');
                            }
                          },
                        },
                      );
                    }}
                  >
                    <select
                      value={subKind}
                      onChange={e => {
                        const next = e.currentTarget.value;
                        if (isSuperAgentSubscriptionKind(next)) setSubKind(next);
                      }}
                    >
                      {SUPERAGENT_SUBSCRIPTION_KINDS.map(k => (
                        <option key={k} value={k}>{subscriptionKindLabel(k, tr)}</option>
                      ))}
                    </select>
                    <input
                      type="text"
                      maxLength={MAX_SUBSCRIPTION_CHAT_ID_LEN}
                      placeholder={`Chat ID（默认 ${activeTicket.originChatId}）`}
                      value={subChatId}
                      onChange={e => setSubChatId(e.currentTarget.value)}
                    />
                    <input
                      type="text"
                      maxLength={MAX_SUBSCRIPTION_REF_ID_LEN}
                      placeholder="Ref ID（om_... 或外部键）"
                      value={subRefId}
                      onChange={e => setSubRefId(e.currentTarget.value)}
                      required
                    />
                    <button type="submit" className="primary" disabled={busy || !subRefId.trim()}>
                      {tr('superAgent.addSub')}
                    </button>
                  </form>
                </div>
              </details>
            </>
          )}
        </section>
      </div>

      <section className="sa-panel sa-events-panel">
        <div className="sa-panel-head">
          <h3>{tr('superAgent.eventsTitle')}（{data?.events.length ?? 0}）</h3>
        </div>
        {!data || data.events.length === 0 ? (
          <div className="sa-empty">{tr('superAgent.emptyEvents')}</div>
        ) : (
          <table className="sa-table">
            <thead>
              <tr>
                <th>{tr('superAgent.eventTime')}</th>
                <th>{tr('superAgent.eventPath')}</th>
                <th>{tr('superAgent.ticketLabel')}</th>
                <th>{tr('superAgent.sourceMsg')}</th>
                <th>{tr('superAgent.statusLabel')}</th>
                <th>{tr('superAgent.eventDetail')}</th>
              </tr>
            </thead>
            <tbody>
              {data.events.map(ev => {
                const ticketTitle = ev.ticketId
                  ? ticketTitleMap.get(ticketCompositeKey(ev.routerAppId, ev.ticketId))
                  : undefined;
                const fallbackMsg = `${tr('superAgent.sourceMsgFallback')} ${displayChat(ev.sourceChatId, { isOrigin: true })}`;
                return (
                  <tr key={ev.eventId}>
                    <td className="sa-mono">{formatTime(ev.updatedAt)}</td>
                    <td><span className="sa-chip">{routingPathLabel(ev.path, tr)}</span></td>
                    <td>
                      {ev.ticketId ? (
                        <div className="sa-event-ticket-cell" title={ticketTitle ? `${ev.ticketId} ${ticketTitle}` : ev.ticketId}>
                          <button
                            type="button"
                            className="sa-ticket-link-btn"
                            onClick={() => pinTicket(ev.routerAppId, ev.ticketId!)}
                          >
                            {ev.ticketId}
                          </button>
                          {ticketTitle ? <span className="sa-event-ticket-title">{ticketTitle}</span> : null}
                        </div>
                      ) : '-'}
                    </td>
                    <td>
                      <div className="sa-event-preview" title={ev.sourcePreview ? `${ev.sourcePreview}\n(${ev.sourceMessageId})` : ev.sourceMessageId}>
                        {ev.sourcePreview ?? fallbackMsg}
                      </div>
                    </td>
                    <td>
                      <span className={`sa-badge is-${ev.status === 'delivered' ? 'ok' : ev.status === 'failed' ? 'danger' : 'warn'}`}>
                        {eventStatusLabel(ev.status, tr)}{ev.handbackCount > 0 ? `（${ev.handbackCount}）` : ''}
                      </span>
                    </td>
                    <td title={ev.detail ?? undefined}>{routingDetailLabel(ev.detail, displayChat, tr)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

export function renderSuperAgentPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <SuperAgentPage />);
}
