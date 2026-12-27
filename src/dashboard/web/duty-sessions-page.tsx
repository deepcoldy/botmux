import React, { useEffect, useState } from 'react';
import { sessionSearchText, type WorkbenchSessionRow } from './agent-workbench-model.js';
import { useWorkbenchRows } from './agent-workbench-session-list.js';
import { useClosedHistorySearch } from './closed-history-search.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { supportsPrivateGuidance } from '../../utils/duty-turn.js';
import { PrivateGuidancePanel } from './private-guidance-panel.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import { sessionDisplayTitle, ui } from './ui.js';

function DutySessionRow({ row, open, updated }: { row: WorkbenchSessionRow; open(): void; updated: number }) {
  const locale = useDashboardLocale();
  const [question, setQuestion] = useState('');
  useEffect(() => {
    const cancel = new AbortController();
    fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/private-guidance`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
      body: JSON.stringify({ op: 'summary' }), signal: cancel.signal,
    }).then(async response => { if (response.ok) setQuestion((await response.json()).question); }).catch(() => {});
    return () => cancel.abort();
  }, [row.sessionId]);
  return <li><button onClick={open}>
    <span><small>{row.chatDisplayName || row.chatId}</small><strong>{question || sessionDisplayTitle(row)}</strong></span>
    {updated > 0 && <time dateTime={new Date(updated).toISOString()}>
      {new Date(updated).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
    </time>}
  </button></li>;
}

export function DutySessionsPage({ sessions }: { sessions: WorkbenchSessionRow[] }): React.JSX.Element {
  const tr = useT();
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(15);
  const [selected, setSelected] = useState<WorkbenchSessionRow>();
  useClosedHistorySearch(query, undefined, 'duty-sessions');
  const search = query.trim().toLowerCase();
  const rows = useWorkbenchRows(sessions).filter(row => supportsPrivateGuidance(row) && sessionSearchText(row).includes(search));
  const updated = (row: WorkbenchSessionRow) => row.lastMessageAt || row.closedAt || row.spawnedAt || 0;
  rows.sort((a, b) => updated(b) - updated(a));

  return <main className="wg-inbox">
    <header><h1>{tr('dutySessions.title')}</h1><a href={location.pathname + '#/agent-workbench'}>{tr('dutySessions.backToWorkbench')}</a></header>
    <input type="search" aria-label={tr('dutySessions.searchAria')} placeholder={tr('dutySessions.searchPlaceholder')} value={query}
      onChange={e => setQuery(e.target.value)} />
    <h2>{search ? tr('dutySessions.searchResults') : tr('dutySessions.recentActive')}</h2>
    <ul>{rows.slice(0, limit).map(row => <DutySessionRow key={row.sessionId} row={row}
      updated={updated(row)} open={() => setSelected(row)} />)}</ul>
    {rows.length > limit && <button onClick={() => setLimit(n => n + 15)}>{tr('dutySessions.showMore')}</button>}
    {rows.length === 0 && <p role="status">{search ? tr('dutySessions.emptySearch') : tr('dutySessions.empty')}</p>}
    {selected && <PrivateGuidancePanel sessionId={selected.sessionId} group={selected.chatDisplayName || selected.chatId || ''}
      canPublish={ui.hostTerminal === true || ui.workbenchCapabilities.canRequestGuidance === true}
      close={() => setSelected(undefined)} />}
  </main>;
}
