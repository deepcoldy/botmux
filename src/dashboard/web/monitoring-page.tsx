import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { copyText } from './clipboard.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { ModalDialog } from './modal-dialog.js';
import { useT } from './react-hooks.js';
import { ui } from './ui.js';
import {
  InfoTip,
  LoadingState,
  OverviewList,
  OverviewListItem,
  OverviewListMain,
  OverviewListTail,
  RefreshIconButton,
  SectionHeader,
} from './dashboard-components.js';
import {
  ReplicaPoolPanel,
  type ClusterOverviewApiSnapshot,
  type ReplicaPoolApiSnapshot,
} from './replica-pool-panel.js';
import { CognitionHealthPanel } from './cognition-health-panel.js';
import type { CognitionOverviewApiSnapshot } from '../../core/cognition/types.js';
import {
  buildMonitoringDiagnosticSummary,
  filterLarkConnections,
  filterMonitoringBots,
  filterMonitoringSessions,
  isBotAttentionNeeded,
  isLarkConnectionUnhealthy,
  isSessionAttentionNeeded,
  MONITORING_REFRESH_INTERVALS,
  readMonitoringRefreshInterval,
  writeMonitoringRefreshInterval,
  type LarkConnectionRow,
  type MonitoringRefreshIntervalMs,
  type ResourceBot,
  type ResourceCurrent,
  type ResourceHistory,
  type ResourceSession,
  type RuntimeSessionRef,
  type RuntimeSummary,
  type SortKey,
} from './monitoring-diagnostics.js';

type MonitoringPageProps = {
  initialCurrent?: ResourceCurrent | null;
  initialHistory?: ResourceHistory | null;
  initialReplicas?: ReplicaPoolApiSnapshot | null;
  initialClusterOverview?: ClusterOverviewApiSnapshot | null;
  initialCognitionOverview?: CognitionOverviewApiSnapshot | null;
  poll?: boolean;
};

type ResourceDetail = {
  title: string;
  value: string;
  detail: string;
  chart?: {
    values?: number[];
    timestamps?: number[];
    unit: 'pct' | 'bytes';
    startLabel: string;
    endLabel: string;
    emptyLabel: string;
  };
  emptyText?: string;
};

const MONITORING_FETCH_TIMEOUT_MS = 15_000;
const MAX_SAFE_DATE_MS = 8.64e15;

type FetchJsonResult<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'unauthorized' }
  | { kind: 'aborted' }
  | { kind: 'error' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

function isValidResourceCurrent(body: unknown): body is ResourceCurrent {
  if (!isRecord(body)) return false;
  if (body.ok === false) return false;
  if ('error' in body && body.error !== undefined && typeof body.supported !== 'boolean') return false;
  return (
    typeof body.supported === 'boolean'
    || isRecord(body.host)
    || isRecord(body.botmux)
    || isRecord(body.runtime)
    || Array.isArray(body.bots)
    || Array.isArray(body.sessions)
    || Array.isArray(body.larkConnections)
  );
}

function isValidResourceHistory(body: unknown): body is ResourceHistory {
  if (!isRecord(body)) return false;
  if (body.ok === false) return false;
  if ('error' in body && body.error !== undefined && typeof body.supported !== 'boolean') return false;
  return (
    typeof body.supported === 'boolean'
    || isRecord(body.host)
    || isRecord(body.botmux)
    || Array.isArray(body.bots)
    || Array.isArray(body.sessions)
  );
}

function isValidReplicaPoolSnapshot(body: unknown): body is ReplicaPoolApiSnapshot {
  return isRecord(body) && Array.isArray(body.replicas);
}

function isValidClusterOverview(body: unknown): body is ClusterOverviewApiSnapshot {
  return isRecord(body) && body.coordinationMode === 'primary';
}

function isValidCognitionOverview(body: unknown): body is CognitionOverviewApiSnapshot {
  return isRecord(body) && body.ok === true && Array.isArray(body.plugins) && Array.isArray(body.degradedPlugins);
}

function fetchJsonWithStatus<T>(
  url: string,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    validate?: (body: unknown) => body is T;
  } = {},
): Promise<FetchJsonResult<T>> {
  const externalSignal = options.signal;
  if (externalSignal?.aborted) {
    return Promise.resolve({ kind: 'aborted' });
  }
  const timeoutMs = options.timeoutMs ?? MONITORING_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  let settled = false;

  return new Promise<FetchJsonResult<T>>(resolve => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      externalSignal?.removeEventListener('abort', onExternalAbort);
    };
    const finish = (result: FetchJsonResult<T>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onExternalAbort = () => {
      controller.abort();
      finish({ kind: 'aborted' });
    };

    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        finish({ kind: 'error' });
      }, timeoutMs);
    }

    let fetchPromise: Promise<Response>;
    try {
      fetchPromise = fetch(url, { cache: 'no-store', signal: controller.signal });
    } catch (error) {
      finish(externalSignal?.aborted || (!timedOut && isAbortError(error)) ? { kind: 'aborted' } : { kind: 'error' });
      return;
    }

    fetchPromise.then(
      res => {
        if (settled || externalSignal?.aborted) {
          finish({ kind: 'aborted' });
          return;
        }
        if (res.status === 401 || res.status === 403) {
          finish({ kind: 'unauthorized' });
          return;
        }
        if (!res.ok) {
          finish({ kind: 'error' });
          return;
        }
        let jsonPromise: Promise<unknown>;
        try {
          jsonPromise = res.json();
        } catch {
          finish({ kind: 'error' });
          return;
        }
        jsonPromise.then(
          body => {
            if (settled || externalSignal?.aborted) {
              finish({ kind: 'aborted' });
              return;
            }
            if (timedOut || controller.signal.aborted) {
              finish({ kind: 'error' });
              return;
            }
            if (!isRecord(body)) {
              finish({ kind: 'error' });
              return;
            }
            if (options.validate && !options.validate(body)) {
              finish({ kind: 'error' });
              return;
            }
            finish({ kind: 'ok', data: body as T });
          },
          error => {
            finish(externalSignal?.aborted || (!timedOut && isAbortError(error)) ? { kind: 'aborted' } : { kind: 'error' });
          },
        );
      },
      error => {
        finish(externalSignal?.aborted || (!timedOut && isAbortError(error)) ? { kind: 'aborted' } : { kind: 'error' });
      },
    );
  });
}

function createSafeDateTimeFormatter(
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat | null {
  try {
    return new Intl.DateTimeFormat(locale, options);
  } catch {
    try {
      return new Intl.DateTimeFormat(undefined, options);
    } catch {
      return null;
    }
  }
}

function formatSafeDateTime(formatter: Intl.DateTimeFormat | null, value: unknown): string {
  if (value === null || value === undefined || typeof value === 'boolean') return '—';
  if (typeof value === 'string' && value.trim() === '') return '—';
  const ts = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(ts) || Math.abs(ts) > MAX_SAFE_DATE_MS) return '—';
  try {
    return formatter ? formatter.format(ts) : new Date(ts).toISOString();
  } catch {
    return '—';
  }
}

function maskLarkAppId(appId: string | undefined): string {
  const trimmed = (appId ?? '').trim();
  if (!trimmed) return '—';
  if (trimmed.length <= 8) return '***';
  if (trimmed.length <= 10) return `${trimmed.slice(0, 2)}…${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

function finiteNonNegative(value: unknown): number {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatLoad(value: unknown): string {
  if (value === null || value === undefined || value === '') return '0.00';
  if (typeof value === 'boolean') return '-';
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n.toFixed(2) : '-';
}

function formatBytes(value: unknown): string {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return '-';
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '-';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MiB`;
  return `${Math.max(1, Math.round(n / 1024))} KiB`;
}

function formatPct(value: unknown): string {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return '-';
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(1)}%` : '-';
}

function formatCpuPct(value: unknown, cpuReady: boolean): string {
  return cpuReady ? formatPct(value) : '-';
}

function currentCpuReady(current: ResourceCurrent | null | undefined): boolean {
  return current?.cpuReady !== false;
}

function formatCount(value: unknown): string {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return '-';
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : '-';
}

function formatDuration(value: unknown): string {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return '-';
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return '-';
  if (ms === 0) return '0s';
  if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function runtimeSampleStatus(value: unknown): 'fresh' | 'stale' | 'unsupported' | 'unknown' {
  return value === 'fresh' || value === 'stale' || value === 'unsupported' ? value : 'unknown';
}

function runtimeSessionLabel(session: RuntimeSessionRef | undefined): string {
  if (!session) return '-';
  return `${session.botName || '-'} · ${session.title || session.sessionId}`;
}

function finiteOrNegInf(...candidates: unknown[]): number {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || candidate === '' || typeof candidate === 'boolean') continue;
    const n = Number(candidate);
    if (Number.isFinite(n)) return n;
  }
  return Number.NEGATIVE_INFINITY;
}

function metricValue(session: ResourceSession, sort: SortKey): number | string {
  if (sort === 'cpu') return finiteOrNegInf(session.current?.cpu1mPct, session.current?.cpuPct);
  if (sort === 'rss') return finiteOrNegInf(session.current?.rssBytes);
  if (sort === 'growth') return finiteOrNegInf(session.current?.rssGrowth5mBytes);
  if (sort === 'bot') return session.botName ?? '';
  return session.status ?? '';
}

function sortedSessions(rows: ResourceSession[], sort: SortKey): ResourceSession[] {
  return [...rows].sort((a, b) => {
    const av = metricValue(a, sort);
    const bv = metricValue(b, sort);
    const aId = a.sessionId ?? '';
    const bId = b.sessionId ?? '';
    if (typeof av === 'number' && typeof bv === 'number') {
      if (av !== bv) return bv - av;
      return aId.localeCompare(bId);
    }
    return String(av).localeCompare(String(bv)) || aId.localeCompare(bId);
  });
}

function formatAxisValue(value: number, unit: 'pct' | 'bytes'): string {
  return unit === 'bytes' ? formatBytes(value) : formatPct(value);
}

function historyStartLabel(timestamps: number[] | undefined, nowMs: number | undefined, tr: (key: string, params?: Record<string, string | number>) => string): string {
  const points = (timestamps ?? []).filter(value => typeof value === 'number' && Number.isFinite(value));
  if (points.length < 2) return tr('monitoring.chartNoData');
  const first = points[0];
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const deltaMs = Math.max(0, now - first);
  const minutes = Math.max(1, Math.round(deltaMs / 60_000));
  if (minutes < 60) return tr('monitoring.chartMinutesAgo', { value: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return tr('monitoring.chartHoursAgo', { value: hours });
  return tr('monitoring.chartDaysAgo', { value: Math.round(hours / 24) });
}

function lastFiniteValue(values: number[] | undefined): number | undefined {
  if (!Array.isArray(values)) return undefined;
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const value = values[i];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function Sparkline({
  values,
  timestamps,
  unit = 'pct',
  startLabel,
  endLabel,
  emptyLabel,
  className,
}: {
  values?: number[];
  timestamps?: number[];
  unit?: 'pct' | 'bytes';
  startLabel: string;
  endLabel: string;
  emptyLabel: string;
  className?: string;
}) {
  const raw = Array.isArray(values) ? values : [];
  const data: number[] = [];
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i];
    if (typeof v === 'number' && Number.isFinite(v)) {
      data.push(v);
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (data.length === 0) {
    min = 0;
    max = 0;
  }
  const range = max - min;
  let points = '';
  let lastPoint: [number, number] | null = null;
  if (data.length > 1) {
    const parts = new Array<string>(data.length);
    const denom = data.length - 1;
    for (let i = 0; i < data.length; i += 1) {
      const x = (i / denom) * 100;
      const y = range > 0 ? 100 - ((data[i] - min) / range) * 100 : 50;
      parts[i] = `${x},${y}`;
      if (i === denom) {
        lastPoint = [x, y];
      }
    }
    points = parts.join(' ');
  }
  const areaPoints = points ? `0,100 ${points} 100,100` : '';
  return (
    <div className={['resource-chart', className].filter(Boolean).join(' ')}>
      <div className="resource-chart-y" aria-hidden="true">
        <span>{data.length ? formatAxisValue(max, unit) : '-'}</span>
        <span>{data.length ? formatAxisValue(min, unit) : '-'}</span>
      </div>
      <div className="resource-chart-plot">
        <div className="resource-spark-wrap">
          <svg className="resource-spark" viewBox="0 0 100 100" preserveAspectRatio="none" aria-label={data.length > 1 ? undefined : emptyLabel}>
            <line x1="0" y1="12" x2="100" y2="12" className="resource-grid-line" />
            <line x1="0" y1="50" x2="100" y2="50" className="resource-grid-line" />
            <line x1="0" y1="88" x2="100" y2="88" className="resource-grid-line" />
            {areaPoints ? <polygon className="resource-spark-area" points={areaPoints} /> : null}
            {points ? <polyline points={points} /> : null}
          </svg>
          {lastPoint && Number.isFinite(lastPoint[0]) && Number.isFinite(lastPoint[1]) ? (
            <span
              className="resource-spark-dot"
              aria-hidden="true"
              style={{ left: `${lastPoint[0]}%`, top: `${lastPoint[1]}%` }}
            />
          ) : null}
        </div>
        <div className="resource-chart-x" aria-hidden="true">
          <span>{data.length > 1 ? startLabel : emptyLabel}</span>
          <span>{data.length > 1 ? endLabel : ''}</span>
        </div>
      </div>
    </div>
  );
}

function ExpandableMetricCard(props: { label: string; onOpen(): void; children: ReactNode }) {
  const shouldIgnore = (target: EventTarget | null): boolean => (
    typeof Element !== 'undefined' && target instanceof Element && !!target.closest('.ui-info-tip')
  );
  return (
    <section
      className="metric-card"
      data-resource-expandable=""
      role="button"
      tabIndex={0}
      aria-label={props.label}
      onClick={event => {
        if (!shouldIgnore(event.target)) props.onOpen();
      }}
      onKeyDown={event => {
        if (shouldIgnore(event.target) || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        props.onOpen();
      }}
    >
      {props.children}
    </section>
  );
}

function ExpandableTrendCell(props: { label: string; onOpen(): void; children: ReactNode }) {
  return (
    <article
      className="resource-trend-cell"
      data-resource-expandable=""
      role="button"
      tabIndex={0}
      aria-label={props.label}
      onClick={props.onOpen}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        props.onOpen();
      }}
    >
      {props.children}
    </article>
  );
}

function ResourceDetailModal(props: { detail: ResourceDetail | null; onClose(): void }) {
  const tr = useT();

  return (
    <ModalDialog
      open={!!props.detail}
      className="resource-detail-modal"
      onClose={props.onClose}
      onRequestClose={props.onClose}
    >
      {props.detail ? (
        <article className="resource-detail-modal-card">
          <header className="resource-detail-modal-head">
            <h3>{props.detail.title}</h3>
            <button
              type="button"
              className="resource-detail-modal-close"
              aria-label={tr('monitoring.modalClose')}
              title={tr('monitoring.modalClose')}
              onClick={props.onClose}
            />
          </header>
          <div className="resource-detail-modal-body">
            <section className="resource-detail-summary">
              <strong>{props.detail.value}</strong>
              <p>{props.detail.detail}</p>
            </section>
            {props.detail.chart ? (
              <Sparkline
                className="resource-detail-chart"
                values={props.detail.chart.values}
                timestamps={props.detail.chart.timestamps}
                unit={props.detail.chart.unit}
                startLabel={props.detail.chart.startLabel}
                endLabel={props.detail.chart.endLabel}
                emptyLabel={props.detail.chart.emptyLabel}
              />
            ) : <p className="resource-detail-empty">{props.detail.emptyText}</p>}
          </div>
        </article>
      ) : null}
    </ModalDialog>
  );
}

function RankReasons({ reasons }: { reasons?: string[] }) {
  return <span className="resource-reasons">{(reasons ?? []).join(', ') || '-'}</span>;
}

function ResourcePill({ label, value, tone }: { label: string; value: string; tone?: 'ok' | 'warn' | 'accent' | 'off' }) {
  return (
    <span className={`resource-pill${tone ? ` ${tone}` : ''}`}>
      <span>{label}</span>
      <b>{value}</b>
    </span>
  );
}

function LarkConnectionList({ rows }: { rows: LarkConnectionRow[] }) {
  const tr = useT();
  const [query, setQuery] = useState('');
  const [issuesOnly, setIssuesOnly] = useState(false);
  const date = createSafeDateTimeFormatter(ui.locale, { dateStyle: 'short', timeStyle: 'long' });
  const filteredRows = useMemo(
    () => filterLarkConnections(rows, { query, issuesOnly }),
    [rows, query, issuesOnly],
  );
  const issueCount = useMemo(() => rows.filter(isLarkConnectionUnhealthy).length, [rows]);
  const filtersActive = query.trim().length > 0 || issuesOnly;
  return (
    <section className="overview-block resource-block">
      <SectionHeader
        title={tr('monitoring.larkConnections')}
        count={filtersActive ? tr('monitoring.filter.count', { shown: filteredRows.length, total: rows.length }) : undefined}
      >
        <div className="resource-filter-controls">
          <input
            type="search"
            className="resource-filter-search"
            value={query}
            placeholder={tr('monitoring.filter.botSearch')}
            aria-label={tr('monitoring.filter.botSearch')}
            onChange={event => setQuery(event.target.value)}
          />
          <button
            type="button"
            className={`resource-filter-toggle${issuesOnly ? ' is-active' : ''}`}
            aria-pressed={issuesOnly}
            onClick={() => setIssuesOnly(prev => !prev)}
          >
            {tr('monitoring.filter.issuesOnly')}
            {issueCount > 0 ? ` (${issueCount})` : ''}
          </button>
        </div>
      </SectionHeader>
      <div className="panel resource-connections">
        <table aria-label={tr('monitoring.larkConnections')}>
          <thead><tr>
            <th>Bot</th><th>{tr('monitoring.wsState')}</th><th>{tr('monitoring.wsSince')}</th>
            <th>{tr('monitoring.wsAttempts')}</th><th>{tr('monitoring.wsLastInbound')}</th>
          </tr></thead>
          <tbody>
            {filteredRows.map(({ larkAppId, botName, larkConnection: ws }) => {
              const displayName = (botName ?? '').trim() || maskLarkAppId(larkAppId);
              return (
                <tr key={larkAppId}>
                  <th scope="row">{displayName}</th>
                  <td className="resource-ws-state" data-state={ws?.state}>{ws?.state ?? (ws === null ? 'disabled' : 'unknown')}</td>
                  <td>{ws ? formatSafeDateTime(date, ws.since) : '—'}</td>
                  <td>{ws?.attempts ?? '—'}</td>
                  <td>{ws?.lastInboundAt != null ? formatSafeDateTime(date, ws.lastInboundAt) : '—'}</td>
                </tr>
              );
            })}
            {filteredRows.length === 0 ? (
              <tr>
                <td colSpan={5} className="resource-filter-empty resource-connection-empty">
                  <span>{tr('monitoring.filter.emptyConnections')}</span>
                  <button
                    type="button"
                    className="resource-filter-reset"
                    onClick={() => {
                      setQuery('');
                      setIssuesOnly(false);
                    }}
                  >
                    {tr('monitoring.filter.reset')}
                  </button>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function formatClockTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || Math.abs(timestampMs) > MAX_SAFE_DATE_MS) return '-';
  try {
    return new Intl.DateTimeFormat(ui.locale, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(timestampMs);
  } catch {
    try {
      return new Date(timestampMs).toTimeString().slice(0, 8);
    } catch {
      return '-';
    }
  }
}

function intervalLabel(
  intervalMs: MonitoringRefreshIntervalMs,
  tr: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (intervalMs === 5_000) return tr('monitoring.controls.interval5s');
  if (intervalMs === 15_000) return tr('monitoring.controls.interval15s');
  if (intervalMs === 30_000) return tr('monitoring.controls.interval30s');
  return tr('monitoring.controls.intervalPaused');
}

function BotRuntimeList({
  bots,
  cpuReady = true,
  filteredEmpty = false,
  onResetFilters,
}: {
  bots: ResourceBot[];
  cpuReady?: boolean;
  filteredEmpty?: boolean;
  onResetFilters?: () => void;
}) {
  const tr = useT();
  return (
    <div className="resource-list-shell">
      <OverviewList className="resource-runtime-list">
        {bots.length ? bots.map(bot => {
          const botRuntime = bot.runtime?.sessions;
          const daemonStatus = bot.runtime?.daemonStatus ?? bot.daemonStatus ?? 'unknown';
          const statusTone = daemonStatus === 'online' ? 'ok' : daemonStatus === 'offline' ? 'off' : 'warn';
          return (
            <OverviewListItem className="resource-list-item resource-bot-item" key={bot.larkAppId}>
              <OverviewListMain>
                <strong title={bot.botName}>{bot.botName}</strong>
                <span>
                  {tr('monitoring.sessionsCount')} {formatCount(botRuntime?.total ?? bot.sessions?.count)}
                </span>
              </OverviewListMain>
              <OverviewListTail>
                <div className="resource-pill-group">
                  <ResourcePill label={tr('monitoring.daemon')} value={daemonStatus} tone={statusTone} />
                  <ResourcePill label={tr('monitoring.working')} value={formatCount(botRuntime?.working)} tone="accent" />
                  <ResourcePill label={tr('monitoring.starting')} value={formatCount(botRuntime?.starting)} />
                  <ResourcePill label={tr('monitoring.cpu')} value={formatCpuPct(bot.total?.cpuPct, cpuReady)} />
                  <ResourcePill label={tr('monitoring.rss')} value={formatBytes(bot.total?.rssBytes)} />
                </div>
              </OverviewListTail>
            </OverviewListItem>
          );
        }) : filteredEmpty ? (
          <li className="empty resource-filter-empty">
            <span>{tr('monitoring.filter.emptyBots')}</span>
            {onResetFilters ? (
              <button type="button" className="resource-filter-reset" onClick={onResetFilters}>
                {tr('monitoring.filter.reset')}
              </button>
            ) : null}
          </li>
        ) : <li className="empty">{tr('overview.noSessions')}</li>}
      </OverviewList>
    </div>
  );
}

export function SessionResourceTable({
  sessions,
  cpuReady = true,
  filteredEmpty = false,
  onResetFilters,
}: {
  sessions: ResourceSession[];
  cpuReady?: boolean;
  filteredEmpty?: boolean;
  onResetFilters?: () => void;
}) {
  const tr = useT();
  return (
    <div className="resource-list-shell resource-session-shell">
      <OverviewList className="resource-runtime-list resource-session-list">
        {sessions.length ? sessions.map(session => (
          <OverviewListItem
            className={`resource-list-item resource-session-item${session.tracked ? ' is-tracked' : ''}`}
            key={session.sessionId}
          >
            <OverviewListMain>
              <strong title={session.title || session.sessionId}>{session.title || session.sessionId}</strong>
              <span title={session.sessionId}>{session.botName} · {session.sessionId}</span>
            </OverviewListMain>
            <OverviewListTail>
              <div className="resource-pill-group">
                <ResourcePill label={tr('monitoring.cpu')} value={formatCpuPct(session.current?.cpu1mPct ?? session.current?.cpuPct, cpuReady)} tone="accent" />
                <ResourcePill label={tr('monitoring.rss')} value={formatBytes(session.current?.rssBytes)} />
                <ResourcePill label={tr('monitoring.growth')} value={formatBytes(session.current?.rssGrowth5mBytes)} />
                <ResourcePill label={tr('monitoring.confidence')} value={session.confidence ?? 'unknown'} tone={session.tracked ? 'ok' : undefined} />
                <span className="resource-pill resource-rank-pill">
                  <span>{tr('monitoring.rank')}</span>
                  <RankReasons reasons={session.rankReasons} />
                </span>
              </div>
            </OverviewListTail>
          </OverviewListItem>
        )) : filteredEmpty ? (
          <li className="empty resource-filter-empty">
            <span>{tr('monitoring.filter.emptySessions')}</span>
            {onResetFilters ? (
              <button type="button" className="resource-filter-reset" onClick={onResetFilters}>
                {tr('monitoring.filter.reset')}
              </button>
            ) : null}
          </li>
        ) : <li className="empty">{tr('overview.noSessions')}</li>}
      </OverviewList>
    </div>
  );
}

function RuntimeHealth({ current }: { current: ResourceCurrent }) {
  const tr = useT();
  const runtime = current.runtime;
  const cpuReady = currentCpuReady(current);
  const sampleStatus = runtimeSampleStatus(runtime?.sampleHealth?.status);
  const daemonTotal = runtime?.daemons?.total;
  const daemonOnline = runtime?.daemons?.online;
  const daemonOffline = runtime?.daemons?.offline ?? (
    Number.isFinite(Number(daemonTotal)) && Number.isFinite(Number(daemonOnline))
      ? Math.max(0, Number(daemonTotal) - Number(daemonOnline))
      : undefined
  );
  const sessionTotal = runtime?.sessions?.total;
  const working = runtime?.sessions?.working;
  const starting = runtime?.sessions?.starting;

  return (
    <section className="overview-block resource-block">
      <SectionHeader title={tr('monitoring.runtimeHealth')} />
      <section className="panel runtime-health-panel">
        <div className="runtime-health-grid">
          <section className="metric-card runtime-health-card">
            <span>{tr('monitoring.sampleHealth')}</span>
            <strong><span className={`runtime-status-pill ${sampleStatus}`}>{tr(`monitoring.sample.${sampleStatus}`)}</span></strong>
            <small>{tr('monitoring.sampleAge')} {formatDuration(runtime?.sampleHealth?.ageMs)}</small>
          </section>
          <section className="metric-card runtime-health-card">
            <span>{tr('monitoring.daemonHealth')}</span>
            <strong>{formatCount(daemonOnline)}/{formatCount(daemonTotal)}</strong>
            <small>{formatCount(daemonOffline)} {tr('monitoring.offline')}</small>
          </section>
          <section className="metric-card runtime-health-card">
            <span>{tr('monitoring.sessionHealth')}</span>
            <strong>{formatCount(sessionTotal)}</strong>
            <small>{tr('monitoring.working')} {formatCount(working)} · {tr('monitoring.starting')} {formatCount(starting)}</small>
          </section>
          <section className="metric-card runtime-health-card">
            <span>{tr('monitoring.resourcePressure')}</span>
            <strong>{formatCpuPct(current.host?.cpuPct, cpuReady)}</strong>
            <small>{tr('monitoring.hostMemory')} {formatPct(current.host?.memUsedPct)} · RSS {formatBytes(current.botmux?.rssBytes)}</small>
          </section>
        </div>
      </section>
    </section>
  );
}

function RuntimeSessionPressure({ runtime }: { runtime?: RuntimeSummary }) {
  const tr = useT();
  const sessions = runtime?.sessions;
  const running = sessions?.longestRunning;
  const waiting = sessions?.longestWaiting;

  return (
    <section className="overview-block resource-block">
      <SectionHeader title={tr('monitoring.sessionPressure')} />
      <section className="panel runtime-session-pressure">
        <div className="runtime-session-grid">
          <section className="metric-card runtime-session-card">
            <span>{tr('monitoring.statusDistribution')}</span>
            <strong>{formatCount(sessions?.total)}</strong>
            <small>
              {tr('monitoring.working')} {formatCount(sessions?.working)} · {tr('monitoring.starting')} {formatCount(sessions?.starting)} · {tr('monitoring.waiting')} {formatCount(sessions?.waiting)} · {tr('monitoring.idle')} {formatCount(sessions?.idle)} · {tr('monitoring.unknown')} {formatCount(sessions?.unknown)}
            </small>
          </section>
          <section className="metric-card runtime-session-card">
            <span>{tr('monitoring.longestRunning')}</span>
            <strong>{runtimeSessionLabel(running)}</strong>
            <small>{formatDuration(running?.durationMs)}</small>
          </section>
          <section className="metric-card runtime-session-card">
            <span>{tr('monitoring.longestWaiting')}</span>
            <strong>{runtimeSessionLabel(waiting)}</strong>
            <small>{formatDuration(waiting?.durationMs)}</small>
          </section>
          <section className="metric-card runtime-session-card">
            <span>{tr('monitoring.unattributedSessions')}</span>
            <strong>{formatCount(sessions?.unattributed)}</strong>
            <small>{tr('monitoring.unattributedHint')}</small>
          </section>
        </div>
      </section>
    </section>
  );
}

export function MonitoringPage({
  initialCurrent = null,
  initialHistory = null,
  initialReplicas = null,
  initialClusterOverview = null,
  initialCognitionOverview = null,
  poll = true,
}: MonitoringPageProps = {}) {
  const tr = useT();
  const [current, setCurrent] = useState<ResourceCurrent | null>(initialCurrent);
  const [history, setHistory] = useState<ResourceHistory | null>(initialHistory);
  const [replicas, setReplicas] = useState<ReplicaPoolApiSnapshot | null>(initialReplicas);
  const [clusterOverview, setClusterOverview] = useState<ClusterOverviewApiSnapshot | null>(initialClusterOverview);
  const [cognitionOverview, setCognitionOverview] = useState<CognitionOverviewApiSnapshot | null>(initialCognitionOverview);
  const [sort, setSort] = useState<SortKey>('cpu');
  const [resourceDetail, setResourceDetail] = useState<ResourceDetail | null>(null);
  const [refreshIntervalMs, setRefreshIntervalMs] = useState<MonitoringRefreshIntervalMs>(() => readMonitoringRefreshInterval());
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [backgroundPaused, setBackgroundPaused] = useState<boolean>(() => (
    typeof document !== 'undefined' && document.visibilityState === 'hidden'
  ));
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(() => initialCurrent?.sampledAt ?? null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const [botQuery, setBotQuery] = useState('');
  const [botIssuesOnly, setBotIssuesOnly] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');
  const [sessionIssuesOnly, setSessionIssuesOnly] = useState(false);
  // Independent monotonic tokens per monitoring domain so slow responses or
  // overlapping refreshes never overwrite fresher snapshots.
  const resourceLoadSeq = useRef(0);
  const replicaLoadSeq = useRef(0);
  const cognitionLoadSeq = useRef(0);
  const mountedRef = useRef(true);
  const pollInFlightRef = useRef(false);
  const cognitionInFlightRef = useRef(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const cognitionAbortRef = useRef<AbortController | null>(null);
  const mutationAbortRef = useRef<AbortController | null>(null);
  // Always perform the mount load: initial* props only seed first paint and do
  // not include replicas/cluster/cognition, so skipping it would regress the
  // replica panel (same as the pre-interval-control polling effect).
  const hasInitialLoadedRef = useRef(false);
  const hasValidSnapshotRef = useRef(initialCurrent !== null && initialHistory !== null);
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadReplicas = useCallback((signal?: AbortSignal): Promise<FetchJsonResult<ReplicaPoolApiSnapshot>> => (
    fetchJsonWithStatus<ReplicaPoolApiSnapshot>('/api/replicas', {
      signal,
      validate: isValidReplicaPoolSnapshot,
    })
  ), []);

  const loadClusterOverview = useCallback((signal?: AbortSignal): Promise<FetchJsonResult<ClusterOverviewApiSnapshot>> => (
    fetchJsonWithStatus<ClusterOverviewApiSnapshot>('/api/cluster/overview', {
      signal,
      validate: isValidClusterOverview,
    })
  ), []);

  const loadCognitionOverview = useCallback((signal?: AbortSignal): Promise<FetchJsonResult<CognitionOverviewApiSnapshot>> => (
    fetchJsonWithStatus<CognitionOverviewApiSnapshot>('/api/cognition/overview', {
      signal,
      validate: isValidCognitionOverview,
    })
  ), []);

  const clearAllAuthState = useCallback(() => {
    resourceLoadSeq.current += 1;
    replicaLoadSeq.current += 1;
    cognitionLoadSeq.current += 1;
    hasValidSnapshotRef.current = false;
    setCurrent(null);
    setHistory(null);
    setReplicas(null);
    setClusterOverview(null);
    setCognitionOverview(null);
    setResourceDetail(null);
    setLastRefreshedAt(null);
  }, []);

  const loadCognition = useCallback(async () => {
    if (cognitionInFlightRef.current || !mountedRef.current) return;
    cognitionInFlightRef.current = true;
    const seq = ++cognitionLoadSeq.current;
    const controller = new AbortController();
    cognitionAbortRef.current = controller;
    try {
      const result = await loadCognitionOverview(controller.signal);
      if (!mountedRef.current || controller.signal.aborted || seq !== cognitionLoadSeq.current) return;
      if (result.kind === 'ok') {
        setCognitionOverview(result.data);
      } else if (result.kind === 'unauthorized') {
        setCognitionOverview(null);
      }
    } finally {
      if (cognitionAbortRef.current === controller) {
        cognitionAbortRef.current = null;
      }
      cognitionInFlightRef.current = false;
    }
  }, [loadCognitionOverview]);

  const loadSnapshot = useCallback(async () => {
    const resourceSeq = ++resourceLoadSeq.current;
    const replicaSeq = ++replicaLoadSeq.current;
    const controller = new AbortController();
    pollAbortRef.current = controller;
    try {
      const [currentRes, historyRes, replicaRes] = await Promise.all([
        fetchJsonWithStatus<ResourceCurrent>('/api/resources/current', {
          signal: controller.signal,
          validate: isValidResourceCurrent,
        }),
        fetchJsonWithStatus<ResourceHistory>('/api/resources/history?range=3h', {
          signal: controller.signal,
          validate: isValidResourceHistory,
        }),
        loadReplicas(controller.signal),
      ]);

      if (!mountedRef.current || controller.signal.aborted) return;

      if (currentRes.kind === 'unauthorized' || historyRes.kind === 'unauthorized') {
        if (resourceSeq === resourceLoadSeq.current) {
          cognitionAbortRef.current?.abort();
          mutationAbortRef.current?.abort();
          clearAllAuthState();
          hasInitialLoadedRef.current = true;
        }
        return;
      }

      const shouldFetchOverview = replicaSeq === replicaLoadSeq.current
        && replicaRes.kind === 'ok'
        && replicaRes.data.coordinationMode === 'primary';
      const overviewRes = shouldFetchOverview
        ? await loadClusterOverview(controller.signal)
        : null;

      if (!mountedRef.current || controller.signal.aborted) return;

      if (resourceSeq === resourceLoadSeq.current) {
        if (currentRes.kind === 'ok' && historyRes.kind === 'ok') {
          hasValidSnapshotRef.current = true;
          setCurrent(currentRes.data);
          setHistory(historyRes.data);
          setLastRefreshedAt(
            typeof currentRes.data.sampledAt === 'number' && Number.isFinite(currentRes.data.sampledAt)
              ? currentRes.data.sampledAt
              : Date.now(),
          );
          if (currentRes.data.supported === false) {
            setResourceDetail(null);
          }
          hasInitialLoadedRef.current = true;
        } else if (currentRes.kind === 'error' || historyRes.kind === 'error') {
          if (!hasValidSnapshotRef.current) {
            setCurrent({ supported: false, reason: 'fetch_failed', bots: [], sessions: [] });
            setHistory({ supported: false, bots: [], sessions: [] });
            setLastRefreshedAt(Date.now());
          }
          hasInitialLoadedRef.current = true;
        }
      }

      if (replicaSeq === replicaLoadSeq.current) {
        if (replicaRes.kind === 'unauthorized') {
          setReplicas(null);
          setClusterOverview(null);
        } else if (replicaRes.kind === 'ok') {
          setReplicas(replicaRes.data);
          if (replicaRes.data.coordinationMode !== 'primary') {
            setClusterOverview(null);
          } else if (overviewRes?.kind === 'unauthorized') {
            setClusterOverview(null);
          } else if (overviewRes?.kind === 'ok') {
            setClusterOverview(overviewRes.data);
          }
        }
      }
    } finally {
      if (pollAbortRef.current === controller) {
        pollAbortRef.current = null;
      }
    }
  }, [clearAllAuthState, loadClusterOverview, loadReplicas]);

  const handleReplicaMutated = useCallback(async () => {
    if (!mountedRef.current) return;
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    const seq = ++replicaLoadSeq.current;
    try {
      const nextRes = await loadReplicas(controller.signal);
      if (!mountedRef.current || controller.signal.aborted || seq !== replicaLoadSeq.current) return;

      if (nextRes.kind === 'unauthorized') {
        setReplicas(null);
        setClusterOverview(null);
        return;
      }
      if (nextRes.kind !== 'ok') return;

      const nextOverviewRes = nextRes.data.coordinationMode === 'primary'
        ? await loadClusterOverview(controller.signal)
        : null;
      if (!mountedRef.current || controller.signal.aborted || seq !== replicaLoadSeq.current) return;

      setReplicas(nextRes.data);
      if (nextRes.data.coordinationMode !== 'primary') {
        setClusterOverview(null);
      } else if (nextOverviewRes?.kind === 'unauthorized') {
        setClusterOverview(null);
      } else if (nextOverviewRes?.kind === 'ok') {
        setClusterOverview(nextOverviewRes.data);
      }
    } finally {
      if (mutationAbortRef.current === controller) {
        mutationAbortRef.current = null;
      }
    }
  }, [loadClusterOverview, loadReplicas]);

  const triggerRefresh = useCallback(() => {
    if (!mountedRef.current) return;
    void loadCognition();
    // A poll/auto load already in flight owns the next refresh; the button is
    // disabled via refreshBusy, so a manual click can never be silently dropped.
    if (pollInFlightRef.current) return;
    pollInFlightRef.current = true;
    setRefreshBusy(true);
    void loadSnapshot().finally(() => {
      pollInFlightRef.current = false;
      if (mountedRef.current) setRefreshBusy(false);
    });
  }, [loadCognition, loadSnapshot]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
      cognitionAbortRef.current?.abort();
      cognitionAbortRef.current = null;
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
      if (copyFeedbackTimerRef.current !== null) {
        clearTimeout(copyFeedbackTimerRef.current);
        copyFeedbackTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!current || current.supported === false) {
      setResourceDetail(null);
    }
  }, [current]);

  useEffect(() => {
    if (!poll) return;

    let timer: number | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const startTimer = () => {
      stopTimer();
      if (refreshIntervalMs <= 0) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      timer = window.setInterval(() => {
        triggerRefresh();
      }, refreshIntervalMs);
    };

    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    setBackgroundPaused(isHidden);

    if (!hasInitialLoadedRef.current) {
      triggerRefresh();
    }
    startTimer();

    const handleVisibilityChange = () => {
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      setBackgroundPaused(hidden);
      if (hidden) {
        stopTimer();
        return;
      }
      if (refreshIntervalMs > 0) {
        triggerRefresh();
        startTimer();
      }
    };

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      stopTimer();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [poll, refreshIntervalMs, triggerRefresh]);

  const handleIntervalChange = (next: MonitoringRefreshIntervalMs) => {
    const wasPaused = refreshIntervalMs === 0;
    setRefreshIntervalMs(next);
    writeMonitoringRefreshInterval(next);
    if (poll && wasPaused && next > 0 && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
      triggerRefresh();
    }
  };

  const handleCopyDiagnostics = async (anchor?: Element | null) => {
    const summary = buildMonitoringDiagnosticSummary(current, history, { locale: ui.locale });
    const copied = await copyText(summary, tr('monitoring.controls.copyPrompt'), anchor);
    if (!mountedRef.current) return;
    setCopyState(copied ? 'copied' : 'error');
    if (copyFeedbackTimerRef.current !== null) {
      clearTimeout(copyFeedbackTimerRef.current);
    }
    copyFeedbackTimerRef.current = setTimeout(() => {
      copyFeedbackTimerRef.current = null;
      if (mountedRef.current) {
        setCopyState('idle');
      }
    }, copied ? 2_500 : 3_500);
  };

  const ready = current !== null && history !== null;
  const allBots = current?.bots ?? [];
  const allSessions = useMemo(() => sortedSessions(current?.sessions ?? [], sort), [current?.sessions, sort]);
  const filteredBots = useMemo(
    () => filterMonitoringBots(allBots, {
      query: botQuery,
      issuesOnly: botIssuesOnly,
      larkConnections: current?.larkConnections,
    }),
    [allBots, botQuery, botIssuesOnly, current?.larkConnections],
  );
  const filteredSessions = useMemo(
    () => filterMonitoringSessions(allSessions, {
      query: sessionQuery,
      issuesOnly: sessionIssuesOnly,
    }),
    [allSessions, sessionQuery, sessionIssuesOnly],
  );
  const botIssueCount = useMemo(
    () => allBots.filter(bot => isBotAttentionNeeded(bot, current?.larkConnections)).length,
    [allBots, current?.larkConnections],
  );
  const sessionIssueCount = useMemo(
    () => allSessions.filter(isSessionAttentionNeeded).length,
    [allSessions],
  );
  const botFiltersActive = botQuery.trim().length > 0 || botIssuesOnly;
  const sessionFiltersActive = sessionQuery.trim().length > 0 || sessionIssuesOnly;
  const supported = current?.supported !== false;
  const cpuReady = currentCpuReady(current);
  const validLastRefreshed = typeof lastRefreshedAt === 'number' && Number.isFinite(lastRefreshedAt) && Math.abs(lastRefreshedAt) <= MAX_SAFE_DATE_MS ? lastRefreshedAt : 0;
  const validSampledAt = typeof current?.sampledAt === 'number' && Number.isFinite(current.sampledAt) && Math.abs(current.sampledAt) <= MAX_SAFE_DATE_MS ? current.sampledAt : 0;
  const effectiveUpdatedAt = Math.max(validLastRefreshed, validSampledAt) || null;
  const chartLabels = {
    hostStartLabel: historyStartLabel(history?.host?.timestamps, current?.sampledAt, tr),
    botmuxStartLabel: historyStartLabel(history?.botmux?.timestamps, current?.sampledAt, tr),
    endLabel: tr('monitoring.chartNow'),
    emptyLabel: tr('monitoring.chartNoData'),
  };

  const copyLabel = copyState === 'copied'
    ? tr('monitoring.controls.copySuccess')
    : copyState === 'error'
      ? tr('monitoring.controls.copyUnavailable')
      : tr('monitoring.controls.copyDiagnostics');

  return (
    <section className="page resource-page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">{tr('monitoring.eyebrow')}</p>
          <h1>{tr('monitoring.runtimeTitle')}</h1>
        </div>
        <div className="page-heading-actions resource-heading-controls">
          <div className="resource-refresh-meta" aria-live="polite">
            {effectiveUpdatedAt ? (
              <span>{tr('monitoring.controls.lastUpdated', { time: formatClockTime(effectiveUpdatedAt) })}</span>
            ) : null}
            {refreshIntervalMs === 0 ? (
              <span className="resource-refresh-badge is-paused">{tr('monitoring.controls.pausedHint')}</span>
            ) : backgroundPaused ? (
              <span className="resource-refresh-badge is-paused">{tr('monitoring.controls.backgroundPaused')}</span>
            ) : null}
          </div>
          <div
            className="segmented resource-interval-switch"
            role="group"
            aria-label={tr('monitoring.controls.refreshInterval')}
          >
            {MONITORING_REFRESH_INTERVALS.map(interval => (
              <button
                key={interval}
                type="button"
                className={refreshIntervalMs === interval ? 'active' : undefined}
                aria-pressed={refreshIntervalMs === interval}
                onClick={() => handleIntervalChange(interval)}
              >
                {intervalLabel(interval, tr)}
              </button>
            ))}
          </div>
          <RefreshIconButton
            label={refreshBusy ? tr('monitoring.controls.refreshing') : tr('monitoring.controls.refreshNow')}
            busy={refreshBusy}
            disabled={refreshBusy}
            onClick={() => triggerRefresh()}
          />
          <button
            type="button"
            className={`resource-copy-btn${copyState === 'copied' ? ' is-copied' : copyState === 'error' ? ' is-error' : ''}`}
            disabled={!ready}
            onClick={event => {
              void handleCopyDiagnostics(event.currentTarget);
            }}
          >
            {copyLabel}
          </button>
        </div>
      </div>

      {!ready ? <LoadingState label={tr('common.loading')} /> : null}

      {ready ? (
        <>
      {current ? <RuntimeHealth current={current} /> : null}
      {current?.larkConnections?.length ? <LarkConnectionList rows={current.larkConnections} /> : null}
      <ReplicaPoolPanel
        snapshot={replicas}
        overview={clusterOverview}
        onMutated={handleReplicaMutated}
      />
      <CognitionHealthPanel snapshot={cognitionOverview} />

      {!supported ? (
        <section className="panel resource-unavailable">
          <div className="resource-unavailable-card">
            <span className="resource-unavailable-status" aria-hidden="true" />
            <div className="resource-unavailable-copy">
              <span>{tr('monitoring.unsupportedKicker')}</span>
              <h2>{tr('monitoring.unsupportedTitle')}</h2>
              <p>{tr('monitoring.unsupportedHint')}</p>
            </div>
            <div className="resource-unavailable-tags" aria-label={tr('monitoring.unsupported')}>
              <span>{tr('monitoring.unsupportedRuntimeOk')}</span>
              <span>{tr('monitoring.unsupportedResourceOnly')}</span>
            </div>
          </div>
        </section>
      ) : (
        <>
          <section className="overview-block resource-block resource-pressure-block">
            <SectionHeader title={tr('monitoring.resourcePressure')} />
            <section className="panel resource-pressure">
              <div className="resource-metrics runtime-pressure-grid">
                <ExpandableMetricCard
                  label={tr('monitoring.hostCpu')}
                  onOpen={() => setResourceDetail({
                    title: tr('monitoring.hostCpu'),
                    value: formatCpuPct(current?.host?.cpuPct, cpuReady),
                    detail: `load ${formatLoad(current?.host?.load1)}`,
                    chart: {
                      values: history?.host?.cpuPct,
                      timestamps: history?.host?.timestamps,
                      unit: 'pct',
                      startLabel: chartLabels.hostStartLabel,
                      endLabel: chartLabels.endLabel,
                      emptyLabel: chartLabels.emptyLabel,
                    },
                  })}
                >
                  <span>{tr('monitoring.hostCpu')}</span>
                  <strong>{formatCpuPct(current?.host?.cpuPct, cpuReady)}</strong>
                  <small>load {formatLoad(current?.host?.load1)}</small>
                </ExpandableMetricCard>
                <ExpandableMetricCard
                  label={tr('monitoring.hostMemory')}
                  onOpen={() => setResourceDetail({
                    title: tr('monitoring.hostMemory'),
                    value: formatPct(current?.host?.memUsedPct),
                    detail: tr('monitoring.memoryOnly'),
                    chart: {
                      values: history?.host?.memUsedPct,
                      timestamps: history?.host?.timestamps,
                      unit: 'pct',
                      startLabel: chartLabels.hostStartLabel,
                      endLabel: chartLabels.endLabel,
                      emptyLabel: chartLabels.emptyLabel,
                    },
                  })}
                >
                  <span>{tr('monitoring.hostMemory')}</span>
                  <strong>{formatPct(current?.host?.memUsedPct)}</strong>
                  <small>{tr('monitoring.memoryOnly')}</small>
                </ExpandableMetricCard>
                <ExpandableMetricCard
                  label={tr('monitoring.botmuxRss')}
                  onOpen={() => {
                    const breakdown = current?.botmuxBreakdown;
                    const selfRss = finiteNonNegative(breakdown?.daemon?.rssBytes) + finiteNonNegative(breakdown?.worker?.rssBytes);
                    setResourceDetail({
                      title: tr('monitoring.botmuxRss'),
                      value: formatBytes(current?.botmux?.rssBytes),
                      detail: breakdown
                        ? `${tr('monitoring.botmuxSelf')} ${formatBytes(selfRss)}\n${tr('monitoring.botmuxCli')} ${formatBytes(breakdown.cli?.rssBytes)}`
                        : formatCpuPct(current?.botmux?.cpuPct, cpuReady),
                      chart: {
                        values: history?.botmux?.rssBytes,
                        timestamps: history?.botmux?.timestamps,
                        unit: 'bytes',
                        startLabel: chartLabels.botmuxStartLabel,
                        endLabel: chartLabels.endLabel,
                        emptyLabel: chartLabels.emptyLabel,
                      },
                    });
                  }}
                >
                  <div className="metric-label-with-help">
                    <span>{tr('monitoring.botmuxRss')}</span>
                    <InfoTip label={tr('monitoring.rssHelpLabel')}>{tr('monitoring.rssHelp')}</InfoTip>
                  </div>
                  <strong>{formatBytes(current?.botmux?.rssBytes)}</strong>
                  {current?.botmuxBreakdown && (
                    <>
                      <small className="metric-breakdown">
                        {tr('monitoring.botmuxSelf')} {formatBytes(finiteNonNegative(current.botmuxBreakdown.daemon?.rssBytes) + finiteNonNegative(current.botmuxBreakdown.worker?.rssBytes))}
                        <span className="metric-breakdown-detail"> ({tr('monitoring.botmuxDaemon')} {formatBytes(current.botmuxBreakdown.daemon?.rssBytes)} · {tr('monitoring.botmuxWorker')} {formatBytes(current.botmuxBreakdown.worker?.rssBytes)})</span>
                      </small>
                      <small className="metric-breakdown">
                        {tr('monitoring.botmuxCli')} {formatBytes(current.botmuxBreakdown.cli?.rssBytes)}
                      </small>
                    </>
                  )}
                </ExpandableMetricCard>
                <ExpandableMetricCard
                  label={tr('monitoring.trackedSessions')}
                  onOpen={() => setResourceDetail({
                    title: tr('monitoring.trackedSessions'),
                    value: formatCount(current?.rankings?.tracked?.length),
                    detail: `${tr('monitoring.currentSessions')} ${(current?.sessions ?? []).length}`,
                    emptyText: tr('monitoring.trackedSessionHint'),
                  })}
                >
                  <span>{tr('monitoring.trackedSessions')}</span>
                  <strong>{current?.rankings?.tracked?.length ?? 0}</strong>
                  <small>{tr('monitoring.currentSessions')} {(current?.sessions ?? []).length}</small>
                </ExpandableMetricCard>
              </div>
            </section>
          </section>

          <section className="overview-block resource-block">
            <SectionHeader title={tr('monitoring.trends')} />
            <section className="panel resource-trends">
              <div className="resource-trend-grid">
                <ExpandableTrendCell
                  label={tr('monitoring.trendHostCpu')}
                  onOpen={() => setResourceDetail({
                    title: tr('monitoring.trendHostCpu'),
                    value: formatPct(lastFiniteValue(history?.host?.cpuPct)),
                    detail: `load ${formatLoad(current?.host?.load1)}`,
                    chart: {
                      values: history?.host?.cpuPct,
                      timestamps: history?.host?.timestamps,
                      unit: 'pct',
                      startLabel: chartLabels.hostStartLabel,
                      endLabel: chartLabels.endLabel,
                      emptyLabel: chartLabels.emptyLabel,
                    },
                  })}
                >
                  <b>{tr('monitoring.trendHostCpu')}</b>
                  <Sparkline values={history?.host?.cpuPct} timestamps={history?.host?.timestamps} unit="pct" startLabel={chartLabels.hostStartLabel} endLabel={chartLabels.endLabel} emptyLabel={chartLabels.emptyLabel} />
                </ExpandableTrendCell>
                <ExpandableTrendCell
                  label={tr('monitoring.trendHostMemory')}
                  onOpen={() => setResourceDetail({
                    title: tr('monitoring.trendHostMemory'),
                    value: formatPct(lastFiniteValue(history?.host?.memUsedPct)),
                    detail: tr('monitoring.memoryOnly'),
                    chart: {
                      values: history?.host?.memUsedPct,
                      timestamps: history?.host?.timestamps,
                      unit: 'pct',
                      startLabel: chartLabels.hostStartLabel,
                      endLabel: chartLabels.endLabel,
                      emptyLabel: chartLabels.emptyLabel,
                    },
                  })}
                >
                  <b>{tr('monitoring.trendHostMemory')}</b>
                  <Sparkline values={history?.host?.memUsedPct} timestamps={history?.host?.timestamps} unit="pct" startLabel={chartLabels.hostStartLabel} endLabel={chartLabels.endLabel} emptyLabel={chartLabels.emptyLabel} />
                </ExpandableTrendCell>
                <ExpandableTrendCell
                  label={tr('monitoring.trendBotmuxCpu')}
                  onOpen={() => setResourceDetail({
                    title: tr('monitoring.trendBotmuxCpu'),
                    value: formatPct(lastFiniteValue(history?.botmux?.cpuPct)),
                    detail: tr('monitoring.botRuntime'),
                    chart: {
                      values: history?.botmux?.cpuPct,
                      timestamps: history?.botmux?.timestamps,
                      unit: 'pct',
                      startLabel: chartLabels.botmuxStartLabel,
                      endLabel: chartLabels.endLabel,
                      emptyLabel: chartLabels.emptyLabel,
                    },
                  })}
                >
                  <b>{tr('monitoring.trendBotmuxCpu')}</b>
                  <Sparkline values={history?.botmux?.cpuPct} timestamps={history?.botmux?.timestamps} unit="pct" startLabel={chartLabels.botmuxStartLabel} endLabel={chartLabels.endLabel} emptyLabel={chartLabels.emptyLabel} />
                </ExpandableTrendCell>
                <ExpandableTrendCell
                  label={tr('monitoring.botmuxRss')}
                  onOpen={() => setResourceDetail({
                    title: tr('monitoring.botmuxRss'),
                    value: formatBytes(lastFiniteValue(history?.botmux?.rssBytes)),
                    detail: tr('monitoring.memoryOnly'),
                    chart: {
                      values: history?.botmux?.rssBytes,
                      timestamps: history?.botmux?.timestamps,
                      unit: 'bytes',
                      startLabel: chartLabels.botmuxStartLabel,
                      endLabel: chartLabels.endLabel,
                      emptyLabel: chartLabels.emptyLabel,
                    },
                  })}
                >
                  <b>{tr('monitoring.botmuxRss')}</b>
                  <Sparkline values={history?.botmux?.rssBytes} timestamps={history?.botmux?.timestamps} unit="bytes" startLabel={chartLabels.botmuxStartLabel} endLabel={chartLabels.endLabel} emptyLabel={chartLabels.emptyLabel} />
                </ExpandableTrendCell>
              </div>
            </section>
          </section>
        </>
      )}

      {current ? <RuntimeSessionPressure runtime={current.runtime} /> : null}

      {supported ? (
        <>
          <section className="overview-block resource-block">
            <SectionHeader
              title={tr('monitoring.botRuntime')}
              count={botFiltersActive ? tr('monitoring.filter.count', { shown: filteredBots.length, total: allBots.length }) : undefined}
            >
              <div className="resource-filter-controls">
                <input
                  type="search"
                  className="resource-filter-search"
                  value={botQuery}
                  placeholder={tr('monitoring.filter.botSearch')}
                  aria-label={tr('monitoring.filter.botSearch')}
                  onChange={event => setBotQuery(event.target.value)}
                />
                <button
                  type="button"
                  className={`resource-filter-toggle${botIssuesOnly ? ' is-active' : ''}`}
                  aria-pressed={botIssuesOnly}
                  onClick={() => setBotIssuesOnly(prev => !prev)}
                >
                  {tr('monitoring.filter.issuesOnly')}
                  {botIssueCount > 0 ? ` (${botIssueCount})` : ''}
                </button>
              </div>
            </SectionHeader>
            <section className="panel">
              <BotRuntimeList
                bots={filteredBots}
                cpuReady={cpuReady}
                filteredEmpty={botFiltersActive && allBots.length > 0}
                onResetFilters={() => {
                  setBotQuery('');
                  setBotIssuesOnly(false);
                }}
              />
            </section>
          </section>

          <section className="overview-block resource-block">
            <SectionHeader
              title={tr('monitoring.sessions')}
              count={sessionFiltersActive ? tr('monitoring.filter.count', { shown: filteredSessions.length, total: allSessions.length }) : undefined}
            >
              <div className="resource-filter-controls">
                <input
                  type="search"
                  className="resource-filter-search"
                  value={sessionQuery}
                  placeholder={tr('monitoring.filter.sessionSearch')}
                  aria-label={tr('monitoring.filter.sessionSearch')}
                  onChange={event => setSessionQuery(event.target.value)}
                />
                <button
                  type="button"
                  className={`resource-filter-toggle${sessionIssuesOnly ? ' is-active' : ''}`}
                  aria-pressed={sessionIssuesOnly}
                  onClick={() => setSessionIssuesOnly(prev => !prev)}
                >
                  {tr('monitoring.filter.activeOrIssues')}
                  {sessionIssueCount > 0 ? ` (${sessionIssueCount})` : ''}
                </button>
                <div className="resource-sortbar resource-sortbar-inline dashboard-toolbar" role="group" aria-label={tr('monitoring.sort')}>
                  <div className="segmented resource-sort-switch">
                    {(['cpu', 'rss', 'growth', 'bot', 'status'] as const).map(key => (
                      <button
                        type="button"
                        className={sort === key ? 'active' : undefined}
                        aria-pressed={sort === key}
                        key={key}
                        onClick={() => setSort(key)}
                      >
                        {tr(`monitoring.sort.${key}`)}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </SectionHeader>
            <section className="panel">
              <SessionResourceTable
                sessions={filteredSessions}
                cpuReady={cpuReady}
                filteredEmpty={sessionFiltersActive && allSessions.length > 0}
                onResetFilters={() => {
                  setSessionQuery('');
                  setSessionIssuesOnly(false);
                }}
              />
            </section>
          </section>

          <section className="overview-block resource-block">
            <SectionHeader title={tr('monitoring.trackedSessionTrends')} />
            <section className="panel">
              <div className="resource-trend-grid">
                {(history?.sessions ?? []).map(session => {
                  const title = `${session.botName} · ${session.title || session.sessionId}`;
                  const startLabel = historyStartLabel(session.series?.timestamps, current?.sampledAt, tr);
                  return (
                    <ExpandableTrendCell
                      key={session.sessionId}
                      label={title}
                      onOpen={() => setResourceDetail({
                        title,
                        value: formatBytes(lastFiniteValue(session.series?.rssBytes)),
                        detail: session.sessionId,
                        chart: {
                          values: session.series?.rssBytes,
                          timestamps: session.series?.timestamps,
                          unit: 'bytes',
                          startLabel,
                          endLabel: chartLabels.endLabel,
                          emptyLabel: chartLabels.emptyLabel,
                        },
                      })}
                    >
                      <b title={title}>{title}</b>
                      <Sparkline
                        values={session.series?.rssBytes}
                        timestamps={session.series?.timestamps}
                        unit="bytes"
                        startLabel={startLabel}
                        endLabel={chartLabels.endLabel}
                        emptyLabel={chartLabels.emptyLabel}
                      />
                    </ExpandableTrendCell>
                  );
                })}
                {!(history?.sessions ?? []).length ? <div className="empty">{tr('monitoring.noTrackedHistory')}</div> : null}
              </div>
            </section>
          </section>
        </>
      ) : null}
        </>
      ) : null}
      <ResourceDetailModal detail={resourceDetail} onClose={() => setResourceDetail(null)} />
    </section>
  );
}

export function renderMonitoringPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <MonitoringPage />);
}
