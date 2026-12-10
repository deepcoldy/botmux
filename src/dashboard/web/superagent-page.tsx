/**
 * Super-Agent 总览与管理页（`#/superagent`）：
 * - 顶部 Bot 切换器 + Super-Agent 配置状态概览 + 一键跳转 Bot 配置；
 * - KPI 统计条（活跃工单 / 总工单 / 活跃订阅 / Fast-Path 零成本直通 / Handback）；
 * - 主从两栏：左侧工单列表（筛选、搜索、飞书子话题直达、会话跳转、完成/关闭/重开），
 *   右侧工单详情 + N:M 订阅表管理（新增/退订）；
 * - 底部最近路由审计流（Fast Path / Slow Path / Handback / Failed）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { LoadingState } from './dashboard-components.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useT } from './react-hooks.js';
import { botDefaultsHref } from './bot-defaults.js';
import { sessionDetailHref } from './command-palette-sources.js';
import {
  SUPERAGENT_SUBSCRIPTION_KINDS,
  isTicketActiveStatus,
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

function formatTime(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '-';
  const d = new Date(ms);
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

function SuperAgentPage() {
  const tr = useT();
  const [data, setData] = useState<SuperAgentOverviewResponse | null>(null);
  const [selectedAppId, setSelectedAppId] = useState<string>('');
  const [selectedTicketId, setSelectedTicketId] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 新增订阅表单状态
  const [subKind, setSubKind] = useState<SuperAgentSubscriptionKind>('thread');
  const [subChatId, setSubChatId] = useState('');
  const [subRefId, setSubRefId] = useState('');

  const load = useCallback(async (appIdOverride?: string) => {
    setError(null);
    try {
      const resp = await fetchSuperAgentOverview({
        appId: appIdOverride ?? (selectedAppId || undefined),
        includeClosed: true,
        eventLimit: 50,
      });
      setData(resp);
      if (resp.selectedAppId && resp.selectedAppId !== selectedAppId) {
        setSelectedAppId(resp.selectedAppId);
      }
      setSelectedTicketId(prev => {
        if (prev && resp.tickets.some(t => t.ticketId === prev)) return prev;
        return resp.tickets[0]?.ticketId ?? '';
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [selectedAppId]);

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
    () => filteredTickets.find(t => t.ticketId === selectedTicketId)
      ?? data?.tickets.find(t => t.ticketId === selectedTicketId)
      ?? filteredTickets[0],
    [data, filteredTickets, selectedTicketId],
  );

  const runMutation = async (fn: () => Promise<void>, okMsg: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(okMsg);
      await load(selectedAppId || data?.selectedAppId || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const effectiveAppId = selectedAppId || data?.selectedAppId || '';

  if (loading && !data) {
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
          {data && data.bots.length > 0 ? (
            <select
              className="sa-bot-select"
              aria-label={tr('superAgent.selectBot')}
              value={effectiveAppId}
              onChange={e => {
                const next = e.currentTarget.value;
                setSelectedAppId(next);
                setLoading(true);
                void load(next);
              }}
            >
              {data.bots.map(b => (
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
            DM：{currentBot.superAgent.includeDm !== false ? tr('superAgent.on') : tr('superAgent.off')}
          </span>
          {currentBot.superAgent.defaultWorkerChatId ? (
            <span className="sa-chip">
              {tr('superAgent.workerChat')}：{currentBot.superAgent.defaultWorkerChatId}
            </span>
          ) : null}
          {currentBot.superAgent.defaultWorkerAppId ? (
            <span className="sa-chip">
              {tr('superAgent.workerApp')}：{currentBot.superAgent.defaultWorkerAppId}
            </span>
          ) : null}
          <span className="sa-chip">
            {tr('superAgent.inlineCap')}：{currentBot.superAgent.maxInlineTickets ?? 12}
          </span>
          <span className="sa-chip">
            Handback 上限：{currentBot.superAgent.maxHandbacksPerMessage ?? 2}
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
                  onClick={() => setStatusFilter(tab)}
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
              onChange={e => setQuery(e.currentTarget.value)}
            />
          </div>

          {filteredTickets.length === 0 ? (
            <div className="sa-empty">{tr('superAgent.emptyTickets')}</div>
          ) : (
            <ul className="sa-ticket-list">
              {filteredTickets.map(ticket => {
                const isSelected = activeTicket?.ticketId === ticket.ticketId;
                const activeSubCount = ticket.subscriptions.filter(s => s.active).length;
                return (
                  <li
                    key={ticket.ticketId}
                    className={`sa-ticket-item${isSelected ? ' is-selected' : ''}`}
                    onClick={() => setSelectedTicketId(ticket.ticketId)}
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
                    {tr('superAgent.originChat')}：{activeTicket.originChatId}
                    {' · '}
                    Worker：{activeTicket.workerAppId ?? effectiveAppId}
                    {activeTicket.workerChatId ? ` / ${activeTicket.workerChatId}` : ''}
                  </p>
                </div>
                <div className="sa-detail-actions">
                  {activeTicket.jumpUrl ? (
                    <a className="sa-link-btn" href={activeTicket.jumpUrl} target="_blank" rel="noreferrer">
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
                        onClick={() => void runMutation(
                          () => closeSuperAgentTicket(effectiveAppId, activeTicket.ticketId, { status: 'done' }).then(() => {}),
                          `${activeTicket.ticketId} 已标记完成`,
                        )}
                      >
                        {tr('superAgent.markDone')}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => void runMutation(
                          () => closeSuperAgentTicket(effectiveAppId, activeTicket.ticketId, { status: 'closed' }).then(() => {}),
                          `${activeTicket.ticketId} 已关闭`,
                        )}
                      >
                        {tr('superAgent.closeTicket')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => void runMutation(
                        () => reopenSuperAgentTicket(effectiveAppId, activeTicket.ticketId).then(() => {}),
                        `${activeTicket.ticketId} 已重新打开`,
                      )}
                    >
                      {tr('superAgent.reopenTicket')}
                    </button>
                  )}
                </div>
              </div>

              {activeTicket.summary ? (
                <div className="sa-summary-box">
                  <strong>{tr('superAgent.latestSummary')}</strong>
                  <p>{activeTicket.summary}</p>
                </div>
              ) : null}

              <div className="sa-sub-section">
                <h3>{tr('superAgent.subscriptionsTitle')}（{activeTicket.subscriptions.length}）</h3>
                {activeTicket.subscriptions.length === 0 ? (
                  <p className="sa-muted">{tr('superAgent.emptySubs')}</p>
                ) : (
                  <table className="sa-table">
                    <thead>
                      <tr>
                        <th>{tr('superAgent.subKind')}</th>
                        <th>Chat ID</th>
                        <th>Ref ID</th>
                        <th>{tr('superAgent.statusLabel')}</th>
                        <th>{tr('superAgent.actionLabel')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeTicket.subscriptions.map(sub => (
                        <tr key={sub.subId}>
                          <td><span className="sa-chip">{sub.kind}</span></td>
                          <td className="sa-mono">{sub.chatId}</td>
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
                                  () => removeSuperAgentSubscription(effectiveAppId, activeTicket.ticketId, {
                                    kind: sub.kind,
                                    chatId: sub.chatId,
                                    refId: sub.refId,
                                  }).then(() => {}),
                                  `已退订 ${sub.kind}:${sub.refId}`,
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
                    const chatId = subChatId.trim() || activeTicket.originChatId;
                    const refId = subRefId.trim();
                    if (!chatId || !refId) return;
                    void runMutation(
                      async () => {
                        await addSuperAgentSubscription(effectiveAppId, activeTicket.ticketId, {
                          kind: subKind,
                          chatId,
                          refId,
                        });
                        setSubRefId('');
                      },
                      `已为 ${activeTicket.ticketId} 添加订阅`,
                    );
                  }}
                >
                  <select
                    value={subKind}
                    onChange={e => setSubKind(e.currentTarget.value as SuperAgentSubscriptionKind)}
                  >
                    {SUPERAGENT_SUBSCRIPTION_KINDS.map(k => (
                      <option key={k} value={k}>{k}</option>
                    ))}
                  </select>
                  <input
                    type="text"
                    placeholder={`Chat ID（默认 ${activeTicket.originChatId}）`}
                    value={subChatId}
                    onChange={e => setSubChatId(e.currentTarget.value)}
                  />
                  <input
                    type="text"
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
              {data.events.map(ev => (
                <tr key={ev.eventId}>
                  <td className="sa-mono">{formatTime(ev.updatedAt)}</td>
                  <td><span className="sa-chip">{routingPathLabel(ev.path, tr)}</span></td>
                  <td className="sa-mono">{ev.ticketId ?? '-'}</td>
                  <td className="sa-mono">{ev.sourceMessageId}</td>
                  <td>
                    <span className={`sa-badge is-${ev.status === 'delivered' ? 'ok' : ev.status === 'failed' ? 'danger' : 'warn'}`}>
                      {ev.status}{ev.handbackCount > 0 ? ` (hb:${ev.handbackCount})` : ''}
                    </span>
                  </td>
                  <td>{ev.detail ?? '-'}</td>
                </tr>
              ))}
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
