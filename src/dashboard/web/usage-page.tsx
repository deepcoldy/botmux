import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import { DashboardRequestError, requestJson } from './dashboard-api.js';
import { usageAnalyticsQuery, usageDateRange, type UsagePageFilters, type UsagePreset } from './usage-filters.js';
import { usageMetricNumber, usageMetricShare } from './usage-format.js';
import {
  buildSessionInsightContext,
  computeSessionBurnProfile,
  countSessionsByQuickFilter,
  filterUsageSessions,
  getSessionInsightCopy,
  type SessionAnomalyCode,
  type SessionBurnProfile,
  type SessionCacheHealth,
  type SessionInsightCopy,
  type SessionQuickFilter,
} from './usage-session-insights.js';
import {
  clusterSessionsByCaller,
  sortAgentProviders,
  sortUsageBreakdowns,
  sortUsageCallers,
  sortUsageSessions,
  toggleSort,
  type AgentProviderSortKey,
  type BreakdownSortKey,
  type CallerSortKey,
  type SessionSortKey,
  type SortState,
} from './usage-sort.js';
import type {
  UsageAgentProviderBreakdown,
  UsageBreakdown,
  UsageCallerBreakdown,
  UsageReport,
  UsageSession,
  UsageTotals,
} from '../usage-types.js';

type Bot = { larkAppId: string; botName?: string; name?: string };
const buckets = ['inputTokens', 'cacheReadTokens', 'cacheCreateTokens', 'outputTokens'] as const;
const bucketLabels = ['usage.input', 'usage.cacheRead', 'usage.cacheCreate', 'usage.output'] as const;
const count = (value: number) => new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 2 }).format(value);
const exact = (value: number) => new Intl.NumberFormat().format(value);
const money = (value: number | null) => value === null ? '—' : new Intl.NumberFormat(undefined, { style: 'currency', currency: 'CNY' }).format(value);

const BREAKDOWN_TEXT_KEYS = new Set<BreakdownSortKey>(['name']);
const AGENT_PROVIDER_TEXT_KEYS = new Set<AgentProviderSortKey>(['bot', 'cliId', 'provider']);
const CALLER_TEXT_KEYS = new Set<CallerSortKey>(['name']);
const SESSION_TEXT_KEYS = new Set<SessionSortKey>(['session', 'caller', 'bot']);

function SortHeader<K extends string>({
  columnKey,
  label,
  sort,
  onSort,
}: {
  columnKey: K;
  label: string;
  sort: SortState<K>;
  onSort: (key: K) => void;
}): React.JSX.Element {
  const active = sort.key === columnKey;
  return (
    <th scope="col" aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        className={`usage-sort-btn${active ? ' is-active' : ''}`}
        data-sort-key={columnKey}
        onClick={() => onSort(columnKey)}
      >
        <span>{label}</span>
        <span className="usage-sort-arrow" aria-hidden="true">
          {active ? (sort.dir === 'asc' ? '↑' : '↓') : '↕'}
        </span>
      </button>
    </th>
  );
}

function GroupTable({ rows, label }: { rows: UsageBreakdown[]; label: (id: string) => string }): React.JSX.Element {
  const t = useT();
  const [sort, setSort] = useState<SortState<BreakdownSortKey>>({ key: 'totalTokens', dir: 'desc' });
  const sorted = useMemo(() => sortUsageBreakdowns(rows, sort, label), [rows, sort, label]);
  const onSort = (key: BreakdownSortKey) => setSort(prev => toggleSort(prev, key, BREAKDOWN_TEXT_KEYS));
  return <div className="usage-table-scroll"><table className="usage-table">
    <thead><tr>
      <SortHeader columnKey="name" label={t('usage.name')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="prompt" label={t('usage.prompt')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="output" label={t('usage.output')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="cacheRead" label={t('usage.cacheRead')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="totalTokens" label={t('usage.total')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="averageTpm" label={t('usage.averageTpm')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="cacheReadShare" label={t('usage.cacheShare')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="costCny" label={t('usage.cost')} sort={sort} onSort={onSort} />
    </tr></thead>
    <tbody>{sorted.map(row => <tr key={row.id}>
      <th scope="row" title={row.id}>{label(row.id)}</th>
      <td title={exact(row.inputTokens + row.cacheReadTokens + row.cacheCreateTokens)}>{count(row.inputTokens + row.cacheReadTokens + row.cacheCreateTokens)}</td>
      <td title={exact(row.outputTokens)}>{count(row.outputTokens)}</td><td title={exact(row.cacheReadTokens)}>{count(row.cacheReadTokens)}</td>
      <td title={exact(row.totalTokens)}><strong>{count(row.totalTokens)}</strong></td>
      <td>{usageMetricNumber(row.averageTpm)}</td><td>{usageMetricShare(row.cacheReadShare)}</td><td>{money(row.costCny)}</td>
    </tr>)}</tbody>
  </table>{!rows.length && <p className="usage-empty">{t('usage.empty')}</p>}</div>;
}

function AgentProviderTable({
  rows,
  botName,
}: {
  rows: UsageAgentProviderBreakdown[];
  botName: (id: string) => string;
}): React.JSX.Element {
  const t = useT();
  const [sort, setSort] = useState<SortState<AgentProviderSortKey>>({ key: 'totalTokens', dir: 'desc' });
  const sorted = useMemo(() => sortAgentProviders(rows, sort, botName), [rows, sort, botName]);
  const onSort = (key: AgentProviderSortKey) => setSort(prev => toggleSort(prev, key, AGENT_PROVIDER_TEXT_KEYS));
  return <div className="usage-table-scroll"><table className="usage-table">
    <thead><tr>
      <SortHeader columnKey="bot" label={t('usage.bot')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="cliId" label={t('usage.cli')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="provider" label={t('usage.provider')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="prompt" label={t('usage.prompt')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="output" label={t('usage.output')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="cacheRead" label={t('usage.cacheRead')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="totalTokens" label={t('usage.total')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="averageTpm" label={t('usage.averageTpm')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="cacheReadShare" label={t('usage.cacheShare')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="costCny" label={t('usage.cost')} sort={sort} onSort={onSort} />
    </tr></thead>
    <tbody>{sorted.map(row => <tr key={row.id}>
      <th scope="row" title={row.bot}>{botName(row.bot)}</th>
      <td title={row.cliId}>{row.cliId || t('usage.unknownCli')}</td>
      <td title={row.provider}>{row.provider || t('usage.unknownProvider')}</td>
      <td title={exact(row.inputTokens + row.cacheReadTokens + row.cacheCreateTokens)}>{count(row.inputTokens + row.cacheReadTokens + row.cacheCreateTokens)}</td>
      <td title={exact(row.outputTokens)}>{count(row.outputTokens)}</td><td title={exact(row.cacheReadTokens)}>{count(row.cacheReadTokens)}</td>
      <td title={exact(row.totalTokens)}><strong>{count(row.totalTokens)}</strong></td>
      <td>{usageMetricNumber(row.averageTpm)}</td><td>{usageMetricShare(row.cacheReadShare)}</td><td>{money(row.costCny)}</td>
    </tr>)}</tbody>
  </table>{!rows.length && <p className="usage-empty">{t('usage.empty')}</p>}</div>;
}

function CallerTable({
  rows,
  activeCaller,
  onSelectCaller,
}: {
  rows: UsageCallerBreakdown[];
  activeCaller: string;
  onSelectCaller: (callerId: string) => void;
}): React.JSX.Element {
  const t = useT();
  const [sort, setSort] = useState<SortState<CallerSortKey>>({ key: 'totalTokens', dir: 'desc' });
  const sorted = useMemo(() => sortUsageCallers(rows, sort), [rows, sort]);
  const onSort = (key: CallerSortKey) => setSort(prev => toggleSort(prev, key, CALLER_TEXT_KEYS));
  return <div className="usage-table-scroll"><table className="usage-table">
    <thead><tr>
      <SortHeader columnKey="name" label={t('usage.caller')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="sessionCount" label={t('usage.callerSessions')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="prompt" label={t('usage.prompt')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="output" label={t('usage.output')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="cacheRead" label={t('usage.cacheRead')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="totalTokens" label={t('usage.total')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="averageTpm" label={t('usage.averageTpm')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="cacheReadShare" label={t('usage.cacheShare')} sort={sort} onSort={onSort} />
      <SortHeader columnKey="costCny" label={t('usage.cost')} sort={sort} onSort={onSort} />
    </tr></thead>
    <tbody>{sorted.map(row => {
      const displayLabel = row.name || row.id || t('usage.unknownCaller');
      const tooltip = row.openIds.length > 0 ? `${row.id} (${row.openIds.join(', ')})` : row.id || t('usage.unknownCaller');
      const isSelected = Boolean(row.id) && activeCaller === row.id;
      return <tr key={row.id || '__unknown__'} className={isSelected ? 'is-active-filter' : undefined}>
        <th scope="row" title={tooltip}>
          {row.id ? (
            <button
              type="button"
              className={`usage-caller-link${isSelected ? ' is-selected' : ''}`}
              data-action="filter-usage-caller"
              data-caller-id={row.id}
              onClick={() => onSelectCaller(isSelected ? '' : row.id)}
            >
              <span>{displayLabel}</span>
              {row.openIds.length > 1 ? (
                <small className="usage-cluster-pill" title={t('usage.callerMergedHint', { count: row.openIds.length })}>
                  {t('usage.callerMergedCount', { count: row.openIds.length })}
                </small>
              ) : null}
            </button>
          ) : (
            <span>{displayLabel}</span>
          )}
        </th>
        <td>{row.sessionCount}</td>
        <td title={exact(row.inputTokens + row.cacheReadTokens + row.cacheCreateTokens)}>{count(row.inputTokens + row.cacheReadTokens + row.cacheCreateTokens)}</td>
        <td title={exact(row.outputTokens)}>{count(row.outputTokens)}</td>
        <td title={exact(row.cacheReadTokens)}>{count(row.cacheReadTokens)}</td>
        <td title={exact(row.totalTokens)}><strong>{count(row.totalTokens)}</strong></td>
        <td>{usageMetricNumber(row.averageTpm)}</td>
        <td>{usageMetricShare(row.cacheReadShare)}</td>
        <td>{money(row.costCny)}</td>
      </tr>;
    })}</tbody>
  </table>{!rows.length && <p className="usage-empty">{t('usage.empty')}</p>}</div>;
}

const QUICK_FILTERS: readonly SessionQuickFilter[] = ['all', 'anomalies', 'low-cache', 'high-cost'];

function cacheHealthPillStyle(health: SessionCacheHealth): CSSProperties | undefined {
  if (health === 'healthy') {
    return {
      marginLeft: 0,
      color: 'var(--ok)',
      borderColor: 'color-mix(in srgb, var(--ok) 38%, var(--border-soft))',
      background: 'color-mix(in srgb, var(--ok) 10%, var(--surface))',
    };
  }
  if (health === 'moderate') {
    return {
      marginLeft: 0,
      color: 'var(--warning, var(--warn))',
      borderColor: 'color-mix(in srgb, var(--warning, var(--warn)) 38%, var(--border-soft))',
      background: 'var(--warning-soft, var(--surface-muted))',
    };
  }
  if (health === 'low') {
    return {
      marginLeft: 0,
      color: 'var(--danger, var(--err))',
      borderColor: 'color-mix(in srgb, var(--danger, var(--err)) 42%, var(--border-soft))',
      background: 'var(--danger-soft, var(--surface-muted))',
    };
  }
  return { marginLeft: 0 };
}

function anomalyPillStyle(code: SessionAnomalyCode): CSSProperties {
  const isCritical = code === 'low-cache-high-input' || code === 'high-cost-burn';
  if (isCritical) {
    return {
      marginLeft: 0,
      color: 'var(--danger, var(--err))',
      borderColor: 'color-mix(in srgb, var(--danger, var(--err)) 42%, var(--border-soft))',
      background: 'var(--danger-soft, var(--surface-muted))',
    };
  }
  return {
    marginLeft: 0,
    color: 'var(--warning, var(--warn))',
    borderColor: 'color-mix(in srgb, var(--warning, var(--warn)) 38%, var(--border-soft))',
    background: 'var(--warning-soft, var(--surface-muted))',
  };
}

function CacheHitBadge({
  rate,
  health,
  copy,
}: {
  rate: number | null;
  health: SessionCacheHealth;
  copy: SessionInsightCopy;
}): React.JSX.Element {
  return (
    <span
      className="usage-cluster-pill"
      data-session-cache-badge=""
      data-cache-health={health}
      title={copy.cacheHealth[health]}
      style={cacheHealthPillStyle(health)}
    >
      {usageMetricShare(rate)}
    </span>
  );
}

function SessionBurnCell({
  profile,
  copy,
}: {
  profile: SessionBurnProfile;
  copy: SessionInsightCopy;
}): React.JSX.Element {
  const tooltip = profile.hasBucketBreakdown
    ? [
      `${copy.buckets.inputFull}: ${exact(profile.inputTokens)} (${usageMetricShare(profile.inputShare)})`,
      `${copy.buckets.cacheReadFull}: ${exact(profile.cacheReadTokens)} (${usageMetricShare(profile.cacheReadTotalShare)})`,
      `${copy.buckets.cacheCreateFull}: ${exact(profile.cacheCreateTokens)} (${usageMetricShare(profile.cacheCreateShare)})`,
      `${copy.buckets.outputFull}: ${exact(profile.outputTokens)} (${usageMetricShare(profile.outputShare)})`,
    ].join('\n')
    : copy.noBreakdown;

  const segments = [
    { key: 'inputTokens', share: profile.inputShare ?? 0 },
    { key: 'cacheReadTokens', share: profile.cacheReadTotalShare ?? 0 },
    { key: 'cacheCreateTokens', share: profile.cacheCreateShare ?? 0 },
    { key: 'outputTokens', share: profile.outputShare ?? 0 },
  ] as const;

  return (
    <td
      data-session-burn-cell=""
      title={tooltip}
      style={{ textAlign: 'left', whiteSpace: 'normal', minWidth: 196 }}
    >
      {profile.hasBucketBreakdown ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div
            aria-hidden="true"
            style={{
              display: 'flex',
              width: '100%',
              maxWidth: 210,
              height: 6,
              borderRadius: 'var(--radius-full)',
              overflow: 'hidden',
              background: 'var(--surface-muted)',
            }}
          >
            {segments.map(seg => (seg.share > 0 ? (
              <i
                key={seg.key}
                className={`usage-color-${seg.key}`}
                style={{ width: `${seg.share * 100}%`, display: 'block', height: '100%' }}
              />
            ) : null))}
          </div>
          <div style={{ fontSize: 11, color: 'var(--muted)', lineHeight: 1.4 }}>
            {`${copy.buckets.inputShort} ${usageMetricShare(profile.inputShare)} · ${copy.buckets.cacheReadShort} ${usageMetricShare(profile.cacheReadTotalShare)} · ${copy.buckets.cacheCreateShort} ${usageMetricShare(profile.cacheCreateShare)} · ${copy.buckets.outputShort} ${usageMetricShare(profile.outputShare)}`}
          </div>
        </div>
      ) : (
        <span style={{ fontSize: 11, color: 'var(--muted)' }}>{copy.noBreakdown}</span>
      )}
      {profile.anomalies.length > 0 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
          {profile.anomalies.map(code => (
            <small
              key={code}
              className="usage-cluster-pill"
              data-session-anomaly={code}
              title={copy.anomalies[code].hint}
              style={anomalyPillStyle(code)}
            >
              {copy.anomalies[code].label}
            </small>
          ))}
        </div>
      ) : null}
    </td>
  );
}

function SessionsSection({
  sessions,
  sessionCount,
  summary,
  botName,
  onSelectCaller,
}: {
  sessions: UsageSession[];
  sessionCount: number;
  summary?: UsageTotals;
  botName: (id: string) => string;
  onSelectCaller: (callerId: string) => void;
}): React.JSX.Element {
  const t = useT();
  const locale = useDashboardLocale();
  const copy = useMemo(() => getSessionInsightCopy(locale), [locale]);
  const [viewMode, setViewMode] = useState<'flat' | 'clustered'>('flat');
  const [quickFilter, setQuickFilter] = useState<SessionQuickFilter>('all');
  const [sort, setSort] = useState<SortState<SessionSortKey>>({ key: 'totalTokens', dir: 'desc' });
  const onSort = (key: SessionSortKey) => setSort(prev => toggleSort(prev, key, SESSION_TEXT_KEYS));

  const insightContext = useMemo(
    () => buildSessionInsightContext(sessions, summary, sessionCount),
    [sessions, summary, sessionCount],
  );
  const filterCounts = useMemo(
    () => countSessionsByQuickFilter(sessions, insightContext),
    [sessions, insightContext],
  );
  const filteredSessions = useMemo(
    () => filterUsageSessions(sessions, quickFilter, insightContext),
    [sessions, quickFilter, insightContext],
  );
  const sortedSessions = useMemo(
    () => sortUsageSessions(filteredSessions, sort, botName),
    [filteredSessions, sort, botName],
  );
  const clusters = useMemo(
    () => (viewMode === 'clustered' ? clusterSessionsByCaller(filteredSessions, sort, botName) : []),
    [viewMode, filteredSessions, sort, botName],
  );
  const profilesByKey = useMemo(() => {
    const map = new Map<string, SessionBurnProfile>();
    for (const row of filteredSessions) {
      map.set(`${row.bot}:${row.id}`, computeSessionBurnProfile(row, insightContext));
    }
    return map;
  }, [filteredSessions, insightContext]);

  const callerLabel = (session: UsageSession): string => (
    session.primaryCallerName || session.primaryCallerId || t('usage.unknownCaller')
  );

  const clusterSortItems: { key: SessionSortKey; action: string; label: string }[] = [
    { key: 'totalTokens', action: 'cluster-sort-tokens', label: t('usage.total') },
    { key: 'costCny', action: 'cluster-sort-cost', label: copy.columns.cost },
    { key: 'cacheHitRate', action: 'cluster-sort-cache', label: copy.columns.cacheHitRate },
    { key: 'inputTokens', action: 'cluster-sort-input', label: copy.columns.uncachedInput },
    { key: 'outputTokens', action: 'cluster-sort-output', label: copy.columns.output },
    { key: 'caller', action: 'cluster-sort-caller', label: t('usage.caller') },
    { key: 'records', action: 'cluster-sort-records', label: t('usage.records') },
  ];

  return (
    <section className="panel" data-usage-breakdown="sessions">
      <div className="usage-section-bar">
        <div>
          <h2>{t('usage.sessions')}</h2>
          <p className="usage-hint">
            {quickFilter === 'all'
              ? t('usage.sessionHint', { shown: sessions.length, count: sessionCount })
              : copy.filteredSummary(filteredSessions.length, sessions.length, sessionCount)}
          </p>
        </div>
        <div className="usage-session-controls">
          <div className="usage-cluster-sort-group" role="group" aria-label={copy.filterGroupLabel} data-usage-session-filters="">
            {QUICK_FILTERS.map(filterKey => {
              const active = quickFilter === filterKey;
              return (
                <button
                  key={filterKey}
                  type="button"
                  aria-pressed={active ? 'true' : 'false'}
                  className={`usage-sort-chip${active ? ' is-active' : ''}`}
                  data-action={`sessions-filter-${filterKey}`}
                  onClick={() => setQuickFilter(filterKey)}
                >
                  {`${copy.filters[filterKey]} (${filterCounts[filterKey]})`}
                </button>
              );
            })}
          </div>
          <div className="segmented usage-view-toggle" role="tablist" aria-label={t('usage.sessionViewLabel')}>
            <button
              type="button"
              role="tab"
              data-action="sessions-view-flat"
              aria-selected={viewMode === 'flat' ? 'true' : 'false'}
              className={viewMode === 'flat' ? 'active' : ''}
              onClick={() => setViewMode('flat')}
            >{t('usage.sessionViewFlat')}</button>
            <button
              type="button"
              role="tab"
              data-action="sessions-view-clustered"
              aria-selected={viewMode === 'clustered' ? 'true' : 'false'}
              className={viewMode === 'clustered' ? 'active' : ''}
              onClick={() => setViewMode('clustered')}
            >{t('usage.sessionViewClustered')}</button>
          </div>
          {viewMode === 'clustered' ? (
            <div className="usage-cluster-sort-group" role="group" aria-label={t('usage.clusterSortLabel')}>
              {clusterSortItems.map(item => (
                <button
                  key={item.key}
                  type="button"
                  className={`usage-sort-chip${sort.key === item.key ? ' is-active' : ''}`}
                  data-action={item.action}
                  onClick={() => onSort(item.key)}
                >{item.label} {sort.key === item.key ? (sort.dir === 'asc' ? '↑' : '↓') : ''}</button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {!sessions.length ? (
        <p className="usage-empty">{t('usage.empty')}</p>
      ) : !filteredSessions.length ? (
        <div className="usage-empty" data-usage-session-filter-empty="">
          <p style={{ margin: '0 0 10px' }}>{copy.emptyFiltered}</p>
          <button
            type="button"
            className="usage-sort-chip"
            data-action="sessions-filter-reset"
            onClick={() => setQuickFilter('all')}
          >{copy.resetFilter}</button>
        </div>
      ) : viewMode === 'flat' ? (
        <div className="usage-table-scroll">
          <table className="usage-table">
            <thead>
              <tr>
                <SortHeader columnKey="session" label={t('usage.session')} sort={sort} onSort={onSort} />
                <SortHeader columnKey="caller" label={t('usage.caller')} sort={sort} onSort={onSort} />
                <SortHeader columnKey="bot" label={t('usage.bot')} sort={sort} onSort={onSort} />
                <th scope="col" style={{ textAlign: 'left' }}>{copy.columns.composition}</th>
                <SortHeader columnKey="inputTokens" label={copy.columns.uncachedInput} sort={sort} onSort={onSort} />
                <SortHeader columnKey="outputTokens" label={copy.columns.output} sort={sort} onSort={onSort} />
                <SortHeader columnKey="cacheHitRate" label={copy.columns.cacheHitRate} sort={sort} onSort={onSort} />
                <SortHeader columnKey="totalTokens" label={t('usage.total')} sort={sort} onSort={onSort} />
                <SortHeader columnKey="costCny" label={copy.columns.cost} sort={sort} onSort={onSort} />
                <SortHeader columnKey="records" label={t('usage.records')} sort={sort} onSort={onSort} />
              </tr>
            </thead>
            <tbody>
              {sortedSessions.map(row => {
                const key = `${row.bot}:${row.id}`;
                const profile = profilesByKey.get(key) ?? computeSessionBurnProfile(row, insightContext);
                const extraCallers = Math.max(0, (row.callerCount ?? 0) - 1);
                return (
                  <tr key={key}>
                    <th scope="row" title={row.id}>{row.title || row.id}</th>
                    <td className="usage-caller-cell" title={row.primaryCallerId || t('usage.unknownCaller')}>
                      {row.primaryCallerId ? (
                        <button
                          type="button"
                          className="usage-caller-link"
                          data-action="filter-session-caller"
                          onClick={() => onSelectCaller(row.primaryCallerId!)}
                        >
                          <span>{callerLabel(row)}</span>
                          {extraCallers > 0 ? (
                            <small className="usage-cluster-pill" title={t('usage.sessionMultiCallerHint', { count: row.callerCount ?? 0 })}>
                              +{extraCallers}
                            </small>
                          ) : null}
                        </button>
                      ) : (
                        <span>{callerLabel(row)}</span>
                      )}
                    </td>
                    <td>{botName(row.bot)}</td>
                    <SessionBurnCell profile={profile} copy={copy} />
                    <td title={profile.hasBucketBreakdown ? exact(profile.inputTokens) : undefined}>
                      {profile.hasBucketBreakdown ? count(profile.inputTokens) : '—'}
                    </td>
                    <td title={profile.hasBucketBreakdown ? exact(profile.outputTokens) : undefined}>
                      {profile.hasBucketBreakdown ? count(profile.outputTokens) : '—'}
                    </td>
                    <td>
                      <CacheHitBadge rate={profile.cacheHitRate} health={profile.cacheHealth} copy={copy} />
                    </td>
                    <td title={exact(profile.totalTokens)}>
                      <strong>{count(profile.totalTokens)}</strong>
                      {profile.windowTokenShare !== null && insightContext.sessionCount !== undefined && insightContext.sessionCount !== null && insightContext.sessionCount >= 2 ? (
                        <div style={{ fontSize: 10.5, color: 'var(--muted)' }}>
                          {copy.windowShareLabel(usageMetricShare(profile.windowTokenShare))}
                        </div>
                      ) : null}
                    </td>
                    <td>{money(profile.costCny)}</td>
                    <td>{profile.records}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="usage-session-clusters" data-usage-session-clusters>
          {clusters.map(cluster => {
            const clusterProfile = computeSessionBurnProfile(cluster, insightContext);
            return (
              <details className="usage-session-cluster" data-caller-cluster={cluster.callerId || '__unknown__'} open key={cluster.callerId || '__unknown__'}>
                <summary className="usage-session-cluster-summary">
                  <span className="usage-session-cluster-title">
                    <strong>{cluster.callerName || cluster.callerId || t('usage.unknownCaller')}</strong>
                    <small>{t('usage.clusterSessionCount', { count: cluster.sessionCount })}</small>
                  </span>
                  <span className="usage-session-cluster-metrics">
                    <CacheHitBadge rate={clusterProfile.cacheHitRate} health={clusterProfile.cacheHealth} copy={copy} />
                    <strong title={exact(cluster.totalTokens)}>{count(cluster.totalTokens)}</strong>
                    {cluster.costCny !== null ? <small>{money(cluster.costCny)}</small> : null}
                    <small>{t('usage.clusterRecords', { count: cluster.records })}</small>
                  </span>
                </summary>
                <div className="usage-table-scroll">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>{t('usage.session')}</th>
                        <th>{t('usage.bot')}</th>
                        <th style={{ textAlign: 'left' }}>{copy.columns.composition}</th>
                        <th>{copy.columns.cacheHitRate}</th>
                        <th>{t('usage.total')}</th>
                        <th>{copy.columns.cost}</th>
                        <th>{t('usage.records')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {cluster.sessions.map(row => {
                        const key = `${row.bot}:${row.id}`;
                        const profile = profilesByKey.get(key) ?? computeSessionBurnProfile(row, insightContext);
                        const extraCallers = Math.max(0, (row.callerCount ?? 0) - 1);
                        return (
                          <tr key={key}>
                            <th scope="row" title={row.id}>
                              <span>{row.title || row.id}</span>
                              {extraCallers > 0 ? (
                                <small className="usage-cluster-pill" title={t('usage.sessionMultiCallerHint', { count: row.callerCount ?? 0 })}>
                                  +{extraCallers}
                                </small>
                              ) : null}
                            </th>
                            <td>{botName(row.bot)}</td>
                            <SessionBurnCell profile={profile} copy={copy} />
                            <td>
                              <CacheHitBadge rate={profile.cacheHitRate} health={profile.cacheHealth} copy={copy} />
                            </td>
                            <td title={exact(profile.totalTokens)}><strong>{count(profile.totalTokens)}</strong></td>
                            <td>{money(profile.costCny)}</td>
                            <td>{profile.records}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </details>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function UsagePage({ initialData, initialBots = [] }: { initialData?: UsageReport; initialBots?: Bot[] } = {}): React.JSX.Element {
  const t = useT();
  const [draft, setDraft] = useState<UsagePageFilters>(() => ({ ...usageDateRange('7d'), bot: '', cliId: '', provider: '', model: '', caller: '' }));
  const [query, setQuery] = useState(() => usageAnalyticsQuery(draft).toString());
  const [bots, setBots] = useState(initialBots);
  const [confirmed, setConfirmed] = useState(() => initialData ? { query, report: initialData } : undefined);
  const data = confirmed?.query === query ? confirmed.report : undefined;
  const [loading, setLoading] = useState(!initialData);
  const [error, setError] = useState('');
  const [validation, setValidation] = useState('');
  const request = useRef<AbortController | null>(null);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const botName = (id: string) => {
    const bot = bots.find(row => row.larkAppId === id);
    const displayName = typeof bot?.botName === 'string' ? bot.botName : '';
    const name = typeof bot?.name === 'string' ? bot.name : '';
    return displayName || name || id || t('usage.unknownBot');
  };

  useEffect(() => {
    if (initialData) return;
    const controller = new AbortController();
    void requestJson<{ bots: Bot[] }>('/api/bots', { signal: controller.signal })
      .then(body => {
        if (!controller.signal.aborted && Array.isArray(body?.bots)) {
          setBots(body.bots.filter(bot => typeof bot?.larkAppId === 'string'));
        }
      }).catch(() => {});
    return () => controller.abort();
  }, [initialData]);

  const load = useCallback(async (snapshot: string) => {
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    setLoading(true); setError('');
    try {
      const report = await requestJson<UsageReport>(`/api/usage/summary?${snapshot}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!report?.summary || !report.query || !report.coverage
        || !Array.isArray(report.options?.bots) || !report.options.bots.every(id => typeof id === 'string')
        || !Array.isArray(report.options?.models) || !report.options.models.every(id => typeof id === 'string')
        || !Array.isArray(report.trend) || !Array.isArray(report.bots)
        || !Array.isArray(report.models) || !Array.isArray(report.sessions)) {
        throw new Error('usage_ledger_unavailable');
      }
      if (typeof report.query.timeZone !== 'string' || !report.query.timeZone.trim()) {
        throw new Error('usage_ledger_unavailable');
      }
      // Validate the time zone before it reaches the report's date formatters.
      new Intl.DateTimeFormat(undefined, { timeZone: report.query.timeZone });
      setConfirmed({ query: snapshot, report });
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof DashboardRequestError && (e.status === 401 || e.status === 403)) {
        setConfirmed(undefined);
      }
      setError(e instanceof Error ? e.message : 'usage_ledger_unavailable');
    } finally { if (!controller.signal.aborted) setLoading(false); }
  }, []);

  // 挂载时（无服务端种子）按当前查询加载；query 变化后由本 effect 用新快照加载。
  // 不在此 effect 的 cleanup 里 abort：initialData 种子路径下 apply() 会在同一事件里
  // 直接 load(snapshot) 并 setQuery，随后的 cleanup 会 abort request.current，误杀这次
  // 刚启动的新范围请求。旧请求的取消由 load() 开头的 request.current?.abort() 完成。
  useEffect(() => {
    if (!initialData) void load(query);
  }, [load, query, initialData]);

  // 仅卸载时中止在途请求；query 切换的取消归 load() 自身。
  useEffect(() => () => { request.current?.abort(); }, []);

  const apply = (next: UsagePageFilters) => {
    setDraft(next);
    try {
      const snapshot = usageAnalyticsQuery(next).toString(); setValidation('');
      if (snapshot !== query) setQuery(snapshot);
      if (snapshot === query || initialData) void load(snapshot);
    } catch (e) { setValidation(e instanceof Error ? e.message : 'usage.invalidRange'); }
  };
  const summary = data?.summary;
  const stats = data?.coverage.ledgerMissing ? undefined : data?.metrics;
  const allBots = [...new Set([...bots.map(bot => bot.larkAppId), ...(data?.options.bots ?? []), ...(draft.bot ? [draft.bot] : [])])];
  const allClis = [...new Set([...(data?.options.clis ?? []), ...(draft.cliId ? [draft.cliId] : [])])];
  const allProviders = [...new Set([...(data?.options.providers ?? []), ...(draft.provider ? [draft.provider] : [])])];
  const allModels = [...new Set([...(data?.options.models ?? []), ...(draft.model ? [draft.model] : [])])];
  const allCallers = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of data?.options.callers ?? []) {
      if (option?.id) map.set(option.id, option.name || '');
    }
    if (draft.caller && !map.has(draft.caller)) {
      map.set(draft.caller, '');
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  }, [data?.options.callers, draft.caller]);
  const max = Math.max(1, ...(data?.trend.map(row => row.totalTokens) ?? []));
  const metrics = [
    { label: 'usage.total', value: summary?.totalTokens }, { label: 'usage.input', value: summary?.inputTokens },
    { label: 'usage.output', value: summary?.outputTokens }, { label: 'usage.cacheRead', value: summary?.cacheReadTokens },
    { label: 'usage.cacheCreate', value: summary?.cacheCreateTokens },
  ];
  const insightMetrics = [
    { id: 'average-tpm', label: 'usage.averageTpm', value: usageMetricNumber(stats?.averageTpm), hint: t('usage.outputTpmHint', { value: usageMetricNumber(stats?.averageOutputTpm) }) },
    { id: 'peak-tpm', label: 'usage.peakTpm', value: usageMetricNumber(stats?.peakMinuteTpm), hint: stats?.peakMinuteAt ? new Date(stats.peakMinuteAt).toLocaleString(undefined, { timeZone: data!.query.timeZone, timeZoneName: 'shortOffset' }) : t('usage.noPeak') },
    { id: 'active-tpm', label: 'usage.activeTpm', value: usageMetricNumber(stats?.activeMinuteAverageTpm), hint: t('usage.activeMinutesHint', { count: stats?.activeMinutes ?? '—' }) },
    { id: 'cache-share', label: 'usage.cacheShare', value: usageMetricShare(stats?.cacheReadShare), hint: t('usage.cacheShareHint') },
    { id: 'tokens-session', label: 'usage.tokensPerSession', value: usageMetricNumber(stats?.tokensPerSessionMean), hint: t('usage.sessionsHint', { count: data?.sessionCount ?? '—' }) },
    { id: 'tokens-record', label: 'usage.tokensPerRecord', value: usageMetricNumber(stats?.tokensPerRecordMean), hint: t('usage.recordsHint', { count: summary?.records ?? '—' }) },
    { id: 'p95-record', label: 'usage.p95Record', value: usageMetricNumber(stats?.tokensPerRecordP95), hint: t('usage.distributionHint', { p50: usageMetricNumber(stats?.tokensPerRecordP50), max: usageMetricNumber(stats?.tokensPerRecordMax) }) },
    { id: 'output-input', label: 'usage.outputInput', value: usageMetricShare(stats?.outputInputRatio), hint: t('usage.outputInputHint') },
  ];
  const errorKey = ({ usage_invalid_range: 'usage.invalidRange', usage_range_too_large: 'usage.rangeTooLarge',
    usage_ledger_too_large: 'usage.tooLarge', usage_invalid_timezone: 'usage.invalidTimezone',
    host_admin_required: 'usage.adminRequired' } as Record<string, string>)[error] ?? 'usage.loadError';

  return <div className="page usage-page" aria-busy={loading}>
    <header className="sect-header"><div><h1>{t('usage.title')}</h1><p>{t('usage.subtitle')}</p></div>
      <button type="button" disabled={loading} onClick={() => void load(query)}>{t('usage.refresh')}</button></header>
    <form className="panel usage-filters" onSubmit={event => { event.preventDefault(); apply(draft); }}>
      <div className="usage-filter-fields">
        <label htmlFor="usage-from">{t('usage.from')}<input id="usage-from" type="date" required value={draft.fromDate} onChange={e => setDraft(old => ({ ...old, fromDate: e.target.value }))} /></label>
        <label htmlFor="usage-to">{t('usage.to')}<input id="usage-to" type="date" required value={draft.toDate} onChange={e => setDraft(old => ({ ...old, toDate: e.target.value }))} /></label>
        <label htmlFor="usage-bot">{t('usage.bot')}<select id="usage-bot" value={draft.bot} onChange={e => setDraft(old => ({ ...old, bot: e.target.value }))}>
          <option value="">{t('usage.allBots')}</option>{allBots.map(id => <option key={id} value={id}>{botName(id)}</option>)}</select></label>
        <label htmlFor="usage-cli">{t('usage.cli')}<select id="usage-cli" value={draft.cliId ?? ''} onChange={e => setDraft(old => ({ ...old, cliId: e.target.value }))}>
          <option value="">{t('usage.allClis')}</option>{allClis.map(id => <option key={id} value={id}>{id}</option>)}</select></label>
        <label htmlFor="usage-provider">{t('usage.provider')}<select id="usage-provider" value={draft.provider ?? ''} onChange={e => setDraft(old => ({ ...old, provider: e.target.value }))}>
          <option value="">{t('usage.allProviders')}</option>{allProviders.map(id => <option key={id} value={id}>{id}</option>)}</select></label>
        <label htmlFor="usage-model">{t('usage.model')}<select id="usage-model" value={draft.model} onChange={e => setDraft(old => ({ ...old, model: e.target.value }))}>
          <option value="">{t('usage.allModels')}</option>{allModels.map(id => <option key={id}>{id}</option>)}</select></label>
        <label htmlFor="usage-caller">{t('usage.caller')}<select id="usage-caller" value={draft.caller ?? ''} onChange={e => setDraft(old => ({ ...old, caller: e.target.value }))}>
          <option value="">{t('usage.allCallers')}</option>{allCallers.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}</select></label>
        <button type="submit" className="primary">{t('usage.apply')}</button>
      </div>
      <div className="usage-presets">{(['today', '7d', '30d', 'week', 'month'] as UsagePreset[]).map(preset => <button key={preset} type="button" onClick={() => apply({ ...draft, ...usageDateRange(preset) })}>{t(`usage.preset.${preset}`)}</button>)}</div>
      <p className="usage-hint">{t('usage.timeHint', { timeZone })}</p>
      {validation && <p className="error-banner" role="alert">{t(validation)}</p>}
    </form>
    {error && (
      <p
        className="error-banner"
        role="alert"
        data-stale-report={data ? 'true' : undefined}
        data-error-code={error || undefined}
      >
        {data ? t('usage.showingPrevious') : t(errorKey)}
        {/* 保留旧报表时，若错误带可操作指引（如 usage_ledger_too_large → 指引键 usage.tooLarge），
            以带 data-error-key（i18n 键，非文案）的语义元素追加；泛化 unavailable 不追加，
            避免「没有统计」与仍展示的旧报表矛盾。 */}
        {data && errorKey !== 'usage.loadError' && (
          <span className="usage-error-guidance" data-error-key={errorKey}>{` ${t(errorKey)}`}</span>
        )}
      </p>
    )}
    {loading && <p role="status">{t('usage.loading')}</p>}
    {data?.coverage.ledgerMissing && <p role="status" className="usage-notice">{t('usage.noLedger')}</p>}
    {data && data.coverage.invalidRecords > 0 && <p role="status" className="usage-notice">{t('usage.skipped', { count: data.coverage.invalidRecords })}</p>}
    {data && data.coverage.futureRecords > 0 && <p role="status" className="usage-notice">{t('usage.futureRecords', { count: data.coverage.futureRecords })}</p>}
    {data && <p className="usage-hint">{t('usage.appliedRange', {
      from: new Date(data.query.from).toLocaleDateString(undefined, { timeZone: data.query.timeZone }),
      to: new Date(Date.parse(data.query.to) - 1).toLocaleDateString(undefined, { timeZone: data.query.timeZone }),
    })}</p>}
    <section className="usage-metrics">{metrics.map(metric => <article className="metric-card" key={metric.label}>
      <span>{t(metric.label)}</span><strong title={metric.value === undefined ? undefined : exact(metric.value)}>{metric.value === undefined || data?.coverage.ledgerMissing ? '—' : count(metric.value)}</strong>
    </article>)}<article className="metric-card"><span>{t('usage.cost')}</span><strong>{money(summary?.costCny ?? null)}</strong>
      <small>{summary ? t('usage.costCoverage', { priced: summary.pricedRecords, count: summary.records }) : t('usage.costHint')}</small>
      <small>{t('usage.unitCost', { value: money(stats?.costPerMillionTokens ?? null), share: usageMetricShare(stats?.pricedTokenShare) })}</small></article></section>
    <section className="panel usage-insights"><h2>{t('usage.insights')}</h2>
      <div className="usage-insight-metrics">{insightMetrics.map(metric => <article className="metric-card" key={metric.id} data-usage-metric={metric.id}>
        <span>{t(metric.label)}</span><strong>{metric.value}</strong><small>{metric.hint}</small>
      </article>)}</div>
      <p className="usage-hint">{t('usage.rateHint')}</p>
    </section>
    <section className="panel usage-trend"><h2>{t('usage.trend')}</h2>
      <div className="usage-legend">{buckets.map((bucket, i) => <span key={bucket}><i className={`usage-color-${bucket}`} />{t(bucketLabels[i]!)}</span>)}</div>
      {data && summary?.records ? <div className="usage-chart-scroll"><div className="usage-chart" style={{ minWidth: Math.max(480, data.trend.length * 24) }}>
        {data.trend.map((row, i) => <div className="usage-chart-day" key={row.id} tabIndex={0} aria-label={`${row.id}: ${exact(row.totalTokens)} tokens`} title={`${row.id}\n${buckets.map((bucket, j) => `${t(bucketLabels[j]!)}: ${exact(row[bucket])}`).join('\n')}`}>
          <div className="usage-chart-stack">{buckets.map(bucket => <i key={bucket} className={`usage-color-${bucket}`} style={{ height: `${row[bucket] / max * 100}%` }} />)}</div>
          <small>{i % Math.max(1, Math.ceil(data.trend.length / 15)) === 0 ? row.id.slice(5) : '\u00a0'}</small>
        </div>)}
      </div></div> : <p className="usage-empty" data-usage-empty={loading ? 'loading' : error && !data ? 'error' : 'empty'}>{loading ? t('usage.loading') : error && !data ? t('usage.loadError') : t('usage.empty')}</p>}
    </section>
    {data && <><div className="usage-breakdowns"><section className="panel"><h2>{t('usage.byBot')}</h2><GroupTable rows={data.bots} label={botName} /></section>
      <section className="panel"><h2>{t('usage.byProvider')}</h2><GroupTable rows={data.providers ?? []} label={id => id || t('usage.unknownProvider')} /></section></div>
      <div className="usage-breakdowns"><section className="panel"><h2>{t('usage.byCli')}</h2><GroupTable rows={data.clis ?? []} label={id => id || t('usage.unknownCli')} /></section>
      <section className="panel"><h2>{t('usage.byModel')}</h2><GroupTable rows={data.models} label={id => id || t('usage.unknownModel')} /></section></div>
      <section className="panel" data-usage-breakdown="agent-provider"><h2>{t('usage.byBotProvider')}</h2><AgentProviderTable rows={data.botProviders ?? []} botName={botName} /></section>
      <section className="panel" data-usage-breakdown="caller">
        <h2>{t('usage.byCaller')}</h2>
        <p className="usage-hint">{t('usage.callerClusterHint')}</p>
        <CallerTable
          rows={data.callers ?? []}
          activeCaller={draft.caller ?? ''}
          onSelectCaller={callerId => apply({ ...draft, caller: callerId })}
        />
      </section>
      <SessionsSection
        sessions={data.sessions}
        sessionCount={data.sessionCount}
        summary={data.summary}
        botName={botName}
        onSelectCaller={callerId => apply({ ...draft, caller: callerId })}
      />
      <p className="usage-hint">{t('usage.recordHint')}</p><p className="usage-hint">{t('usage.updated', { time: new Date(data.generatedAt).toLocaleString() })}</p>
    </>}
  </div>;
}

export function renderUsagePage(root: HTMLElement): PageDisposer { return mountReactPage(root, <UsagePage />); }
