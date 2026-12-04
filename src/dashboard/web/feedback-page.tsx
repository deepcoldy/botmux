import React, { useCallback, useEffect, useRef, useState } from 'react';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { t } from './ui.js';
import { feedbackAnalyticsQuery, feedbackDateRange, type FeedbackPageFilters } from './feedback-filters.js';
import { FeedbackStoragePanel } from './feedback-storage-panel.js';

type Summary = { delivered: number; ratedDeliveries: number; ratings: number; positive: number; negative: number; ratingCoverage: number; positiveRate: number; deliveryFailures: number; outboxFailures: number };
type Trend = { bucket: string; positive: number; negative: number; ratings: number };
type Reason = { reasonKey: string; count: number };
type Delivery = { deliveryId: string; createdAt: string; status?: string; botAppId?: string; chatId?: string; topicRootId?: string; model?: string; cliId?: string; skillName?: string; semantic?: string; reasonKey?: string };
type DeliveryPage = { items: Delivery[]; nextCursor?: string };
type Analytics = { summary?: Summary; trend?: Trend[]; reasons?: Reason[]; deliveries?: Delivery[]; cursor?: string };
type Bot = { larkAppId: string; botName?: string; name?: string };

class FeedbackReadError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function get<T>(path: string, query: URLSearchParams, signal: AbortSignal): Promise<T> {
  const response = await fetch(query.size ? path + '?' + query : path, { signal });
  if (!response.ok) throw new FeedbackReadError(response.status, await response.text());
  return response.json() as Promise<T>;
}

function collection<T>(value: { items: T[] }, valid: (row: T) => boolean): T[] {
  if (!Array.isArray(value?.items) || !value.items.every(row => row != null && valid(row))) throw new Error('invalid_feedback_rows');
  return value.items;
}

function deliveryPage(value: DeliveryPage): DeliveryPage {
  collection(value, row => typeof row.deliveryId === 'string' && typeof row.createdAt === 'string'
    && [row.botAppId, row.model, row.cliId, row.semantic, row.status].every(field => field == null || typeof field === 'string'));
  if (value.nextCursor != null && typeof value.nextCursor !== 'string') throw new Error('invalid_feedback_cursor');
  return value;
}

export function FeedbackPage(): React.JSX.Element {
  const [draft, setDraft] = useState<FeedbackPageFilters>(() => ({ ...feedbackDateRange(30), botAppId: '' }));
  const [query, setQuery] = useState(() => feedbackAnalyticsQuery(draft).toString());
  const [bots, setBots] = useState<Bot[]>([]);
  const [botsError, setBotsError] = useState(false);
  const [data, setData] = useState<Analytics>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [validation, setValidation] = useState('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void get<{ bots: Bot[] }>('/api/bots', new URLSearchParams(), controller.signal)
      .then(body => {
        if (!Array.isArray(body?.bots) || !body.bots.every(bot => typeof bot?.larkAppId === 'string'
          && [bot.botName, bot.name].every(name => name == null || typeof name === 'string'))) throw new Error('invalid_feedback_bots');
        if (!controller.signal.aborted) setBots(body.bots);
      })
      .catch(() => { if (!controller.signal.aborted) setBotsError(true); });
    return () => controller.abort();
  }, []);

  const load = useCallback(async (snapshot: string, next?: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    if (!next) { setData(undefined); setUnavailable([]); }
    const q = new URLSearchParams(snapshot);
    const pageQuery = new URLSearchParams(q);
    pageQuery.set('limit', '25');
    if (next) pageQuery.set('cursor', next);
    try {
      if (next) {
        const page = deliveryPage(await get<DeliveryPage>('/api/feedback/analytics/deliveries', pageQuery, controller.signal));
        if (page.nextCursor === next) throw new Error(t('feedback.invalidPage'));
        if (!controller.signal.aborted) setData(old => old && { ...old, deliveries: [...(old.deliveries ?? []), ...page.items], cursor: page.nextCursor });
      } else {
        // Each section is a separate read for the same submitted filter.
        const missing: string[] = [];
        async function section<T>(label: string, read: Promise<T>): Promise<T | undefined> {
          try { return await read; } catch (cause) {
            if (cause instanceof FeedbackReadError && (cause.status === 401 || cause.status === 403)) throw cause;
            missing.push(label);
            return undefined;
          }
        }
        const [summary, trend, reasons, page] = await Promise.all([
          section('feedback.title', get<Summary>('/api/feedback/analytics/summary', q, controller.signal).then(value => {
            if (![value?.delivered, value?.ratedDeliveries, value?.ratingCoverage, value?.positiveRate,
              value?.deliveryFailures, value?.outboxFailures].every(Number.isFinite)) throw new Error('invalid_feedback_summary');
            return value;
          })),
          section('feedback.trend', get<{ items: Trend[] }>('/api/feedback/analytics/trend', q, controller.signal).then(value =>
            collection(value, row => typeof row.bucket === 'string' && [row.ratings, row.positive, row.negative].every(Number.isFinite)))),
          section('feedback.reasons', get<{ items: Reason[] }>('/api/feedback/analytics/reasons', q, controller.signal).then(value =>
            collection(value, row => typeof row.reasonKey === 'string' && Number.isFinite(row.count)))),
          section('feedback.deliveries', get<DeliveryPage>('/api/feedback/analytics/deliveries', pageQuery, controller.signal).then(deliveryPage)),
        ]);
        if (!controller.signal.aborted) {
          setData({ summary, trend, reasons, deliveries: page?.items, cursor: page?.nextCursor });
          setUnavailable(missing);
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        const authFailure = e instanceof FeedbackReadError && (e.status === 401 || e.status === 403);
        if (authFailure) { setData(undefined); setUnavailable([]); }
        const message = e instanceof Error ? e.message : String(e);
        // 鉴权层/网关可能返回空正文的 401/403（或其他空体错误）；message 为空时
        // 错误横幅不渲染，会出现报告被清空却无任何提示，这里用本地化兜底文案。
        setError(message || t(authFailure ? 'feedback.authDenied' : 'feedback.requestFailed'));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(query);
    return () => request.current?.abort();
  }, [load, query]);

  const apply = (filters: FeedbackPageFilters) => {
    setDraft(filters);
    try {
      const next = feedbackAnalyticsQuery(filters).toString();
      setValidation('');
      if (next === query) void load(next);
      else setQuery(next);
    } catch (e) {
      setValidation(t(e instanceof Error ? e.message : 'feedback.invalidRange'));
    }
  };
  const preset = (days: 1 | 7 | 30) => apply({ ...draft, ...feedbackDateRange(days) });
  const summary = data?.summary;
  const trend = data?.trend ?? [];
  const reasons = data?.reasons ?? [];
  const maxTrend = Math.max(1, ...trend.map(row => row.ratings));
  const maxReason = Math.max(1, ...reasons.map(row => row.count));
  return <div className="page feedback-page" aria-busy={loading}>
    <header className="sect-header"><div><h1>{t('feedback.title')}</h1><p>{t('feedback.subtitle')}</p></div></header>
    <FeedbackStoragePanel />
    <form className="panel feedback-filters" onSubmit={event => { event.preventDefault(); apply(draft); }}>
      <div className="feedback-filter-fields">
        <label htmlFor="feedback-from">{t('feedback.from')}<input id="feedback-from" type="date" required value={draft.fromDate} onChange={event => setDraft(old => ({ ...old, fromDate: event.target.value }))} /></label>
        <label htmlFor="feedback-to">{t('feedback.to')}<input id="feedback-to" type="date" required value={draft.toDate} onChange={event => setDraft(old => ({ ...old, toDate: event.target.value }))} /></label>
        <label htmlFor="feedback-bot">{t('feedback.bot')}<select id="feedback-bot" value={draft.botAppId} onChange={event => setDraft(old => ({ ...old, botAppId: event.target.value }))}>
          <option value="">{t('feedback.allBots')}</option>
          {bots.map(bot => <option key={bot.larkAppId} value={bot.larkAppId}>{bot.botName || bot.name || bot.larkAppId}</option>)}
        </select></label>
        <button type="submit" className="primary">{t('feedback.apply')}</button>
        <div className="feedback-presets">
          {([1, 7, 30] as const).map(days => <button key={days} type="button" onClick={() => preset(days)}>{t(days === 1 ? 'feedback.today' : 'feedback.lastDays', { days })}</button>)}
        </div>
      </div>
      <p className="feedback-filter-hint">{t('feedback.timeHint', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })}</p>
      {botsError && <p role="status">{t('feedback.botsError')}</p>}
      {validation && <p className="error-banner" role="alert">{validation}</p>}
    </form>
    {unavailable.length > 0 && <div className="error-banner" role="alert">
      {t('feedback.sectionsUnavailable', { sections: unavailable.map(key => t(key)).join(', ') })}
      {' '}<button type="button" disabled={loading} onClick={() => void load(query)}>{t('feedback.retryRead')}</button>
    </div>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    {loading && <p role="status">{t('feedback.loading')}</p>}
    <section className="feedback-kpis">{[['feedback.delivered', summary?.delivered], ['feedback.rated', summary?.ratedDeliveries], ['feedback.coverage', summary ? Math.round(summary.ratingCoverage * 100) + '%' : undefined], ['feedback.positiveRate', summary ? Math.round(summary.positiveRate * 100) + '%' : undefined], ['feedback.deliveryFailures', summary?.deliveryFailures], ['feedback.outboxFailures', summary?.outboxFailures]].map(([label, value]) => <article key={String(label)}><span>{t(String(label))}</span><strong>{value ?? '—'}</strong></article>)}</section>
    <div className="feedback-grid"><section className="panel"><h2>{t('feedback.trend')} <small>UTC</small></h2>{trend.map(row => <div className="feedback-bar" key={row.bucket}><span>{row.bucket}</span><i style={{ width: row.ratings / maxTrend * 100 + '%' }} /><b>{row.positive}/{row.ratings}</b></div>)}</section><section className="panel"><h2>{t('feedback.reasons')}</h2>{reasons.map(row => <div className="feedback-bar negative" key={row.reasonKey}><span>{row.reasonKey}</span><i style={{ width: row.count / maxReason * 100 + '%' }} /><b>{row.count}</b></div>)}</section></div>
    <section className="panel"><h2>{t('feedback.deliveries')}</h2><div className="feedback-deliveries">{data?.deliveries?.map(item => <div key={item.deliveryId}><code>{item.deliveryId}</code><span>{item.createdAt}</span><span>{item.botAppId ?? '—'} · {item.model ?? item.cliId ?? '—'}</span><b>{item.semantic ?? item.status ?? 'unrated'}</b></div>)}</div>{data?.deliveries?.length === 0 && <p>{t('feedback.empty')}</p>}{data?.cursor && <button className="btn-link feedback-more" disabled={loading} onClick={() => void load(query, data.cursor)}>{t('feedback.loadMore')}</button>}</section>
  </div>;
}

export function renderFeedbackPage(root: HTMLElement): PageDisposer { return mountReactPage(root, <FeedbackPage />); }
