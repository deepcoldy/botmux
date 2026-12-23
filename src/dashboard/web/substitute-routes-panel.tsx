import { Fragment, useEffect, useRef, useState } from 'react';
import type { SubstituteRoutePage, SubstituteRouteRecord, SubstituteRouteStatus } from '../../services/substitute-route-audit.js';
import { useT } from './react-hooks.js';

type Filter = 'total' | SubstituteRouteStatus;
const filters: readonly Filter[] = ['total', 'answered', 'opened', 'passed', 'ignored'];
type MessageView = { sender: string | null; text: string };
type RouteDetail = { source: MessageView | null; reply: MessageView | null; chatUrl: string };

export function SubstituteRoutesPanel({ appId }: { appId: string }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  return (
    <details className="bd-section substitute-routes-panel" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary><span className="bd-section-title">{tr('substituteRoutes.title')}</span></summary>
      {open ? <SubstituteRoutesHistory key={appId} appId={appId} /> : null}
    </details>
  );
}

function SubstituteRoutesHistory({ appId }: { appId: string }) {
  const tr = useT();
  const [query, setQuery] = useState<{ filter: Filter; cursor: number | null }>({ filter: 'total', cursor: null });
  const [page, setPage] = useState<SubstituteRoutePage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const apiPath = `/api/bots/${encodeURIComponent(appId)}/substitute-routes`;

  useEffect(() => {
    const abort = new AbortController();
    requestRef.current = abort;
    const params = new URLSearchParams();
    if (query.filter !== 'total') params.set('status', query.filter);
    if (query.cursor !== null) params.set('cursor', String(query.cursor));
    setLoading(true);
    setError('');
    void (async () => {
      try {
        const response = await fetch(`${apiPath}?${params}`, { signal: abort.signal });
        if (abort.signal.aborted) return;
        if (!response.ok) {
          setError(response.status === 403 ? 'ownerOnly' : 'loadError');
          return;
        }
        const next = await response.json() as SubstituteRoutePage;
        if (!abort.signal.aborted) {
          setPage(previous => query.cursor !== null && previous
            ? { ...next, rows: [...previous.rows, ...next.rows] } : next);
        }
      } catch { if (!abort.signal.aborted) setError('loadError'); }
      finally { if (!abort.signal.aborted) setLoading(false); }
    })();
    return () => abort.abort();
  }, [apiPath, query]);

  const loadPage = (filter: Filter, cursor: number | null = null) => {
    requestRef.current?.abort();
    setLoading(true);
    setError('');
    if (cursor === null) {
      setPage(null);
      setExpanded(null);
    }
    setQuery({ filter, cursor });
  };

  return (
    <>
      <div className="substitute-routes-toolbar">
        <p className="help">{tr('substituteRoutes.help')}</p>
        <button type="button" className="bd-btn" onClick={() => loadPage(query.filter)}>{tr('substituteRoutes.refresh')}</button>
      </div>
      <div className="substitute-routes-filters" role="group" aria-label={tr('substituteRoutes.filter')}>
        {filters.map(filter => (
          <button key={filter} type="button" className="bd-btn" aria-pressed={query.filter === filter}
            onClick={() => loadPage(filter)}>
            {tr(`substituteRoutes.${filter}`)}{page ? <strong>{page.counts[filter].toLocaleString()}</strong> : null}
          </button>
        ))}
      </div>
      {error ? <p role="alert">{tr(`substituteRoutes.${error}`)}</p> : null}
      {page?.rows.length ? (
        <div className="substitute-routes-scroll">
          <table className="substitute-routes-table">
            <thead><tr>
              <th scope="col">{tr('substituteRoutes.time')}</th>
              <th scope="col">{tr('substituteRoutes.chat')}</th>
              <th scope="col">{tr('substituteRoutes.reason')}</th>
              <th scope="col">{tr('substituteRoutes.status')}</th>
              <th scope="col">{tr('substituteRoutes.messages')}</th>
            </tr></thead>
            <tbody>{page.rows.map(row => (
              <Fragment key={row.messageId}>
                <tr>
                  <td><time dateTime={new Date(row.routedAt).toISOString()}>{new Date(row.routedAt).toLocaleString()}</time></td>
                  <td><code title={row.chatId}>{row.chatId}</code></td>
                  <td>{tr(`substituteRoutes.reason.${row.reason.replace(/^seed_/, 'classifier_')}`)}</td>
                  <td><span className="substitute-routes-status" data-status={row.status}>{tr(`substituteRoutes.${row.status}`)}</span></td>
                  <td><button type="button" className="bd-btn" aria-expanded={expanded === row.messageId}
                    onClick={() => setExpanded(current => current === row.messageId ? null : row.messageId)}>
                    {tr(expanded === row.messageId ? 'substituteRoutes.hide' : 'substituteRoutes.inspect')}
                  </button></td>
                </tr>
                {expanded === row.messageId ? (
                  <tr><td colSpan={5}><RouteMessages key={`${apiPath}/${row.messageId}/${row.replyMessageId ?? ''}`} row={row} apiPath={apiPath} /></td></tr>
                ) : null}
              </Fragment>
            ))}</tbody>
          </table>
        </div>
      ) : !loading && !error ? <p className="help">{tr('substituteRoutes.empty')}</p> : null}
      {loading ? <p role="status" className="help">{tr('common.loading')}</p> : null}
      {page?.nextCursor ? <button type="button" className="bd-btn" disabled={loading}
        onClick={() => loadPage(query.filter, page.nextCursor)}>{tr('substituteRoutes.loadMore')}</button> : null}
    </>
  );
}

function RouteMessages({ row, apiPath }: { row: SubstituteRouteRecord; apiPath: string }) {
  const tr = useT();
  const [detail, setDetail] = useState<RouteDetail | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${apiPath}/${encodeURIComponent(row.messageId)}`, { signal: abort.signal });
        if (!response.ok) throw new Error('message_lookup_failed');
        const messages = await response.json() as RouteDetail;
        if (!abort.signal.aborted) setDetail(messages);
      } catch { if (!abort.signal.aborted) setFailed(true); }
    })();
    return () => abort.abort();
  }, [apiPath, row.messageId]);

  return (
    <div className="substitute-route-messages">
      {failed ? <p role="alert">{tr('substituteRoutes.loadError')}</p> : null}
      {!detail && !failed ? <p role="status">{tr('common.loading')}</p> : null}
      {detail ? <>
        <div className="substitute-route-message"><h4>{tr('substituteRoutes.source')}</h4>
          {detail.source?.sender ? <small>{detail.source.sender}</small> : null}
          <p>{detail.source?.text || tr('substituteRoutes.messageUnavailable')}</p>
        </div>
        <div className="substitute-route-message"><h4>{tr('substituteRoutes.reply')}</h4>
          <p>{detail.reply?.text || tr(row.replyMessageId ? 'substituteRoutes.messageUnavailable' : 'substituteRoutes.noReply')}</p>
        </div>
        <a href={detail.chatUrl} target="_blank" rel="noopener noreferrer">{tr('substituteRoutes.openChat')}</a>
      </> : null}
      <p className="help"><code>{row.messageId}</code>{row.sessionId ? <> · <code>{row.sessionId}</code></> : null}</p>
    </div>
  );
}
