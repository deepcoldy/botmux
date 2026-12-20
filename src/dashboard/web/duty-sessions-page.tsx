import React, { useEffect, useState } from 'react';
import { sessionSearchText, type WorkbenchSessionRow } from './agent-workbench-model.js';
import { useWorkbenchRows } from './agent-workbench-session-list.js';
import { useClosedHistorySearch } from './closed-history-search.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { supportsPrivateGuidance } from '../../utils/duty-turn.js';
import { PrivateGuidancePanel } from './private-guidance-panel.js';
import { sessionDisplayTitle, ui } from './ui.js';

function DutySessionRow({ row, open, updated }: { row: WorkbenchSessionRow; open(): void; updated: number }) {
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
      {new Date(updated).toLocaleString('zh-CN', {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'})}
    </time>}
  </button></li>;
}

export function DutySessionsPage({ sessions }: { sessions: WorkbenchSessionRow[] }): React.JSX.Element {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(15);
  const [selected, setSelected] = useState<WorkbenchSessionRow>();
  useClosedHistorySearch(query, undefined, 'duty-sessions');
  const search = query.trim().toLowerCase();
  const rows = useWorkbenchRows(sessions).filter(row => supportsPrivateGuidance(row) && sessionSearchText(row).includes(search));
  const updated = (row: WorkbenchSessionRow) => row.lastMessageAt || row.closedAt || row.spawnedAt || 0;
  rows.sort((a, b) => updated(b) - updated(a));

  return <main className="wg-inbox">
    <header><h1>值班会话</h1><a href={location.pathname + '#/agent-workbench'}>返回驾驶舱</a></header>
    <input type="search" aria-label="搜索值班会话" placeholder="输入群名或飞书群 ID" value={query}
      onChange={e => setQuery(e.target.value)} />
    <h2>{search ? '搜索结果' : '最近活跃'}</h2>
    <ul>{rows.slice(0, limit).map(row => <DutySessionRow key={row.sessionId} row={row}
      updated={updated(row)} open={() => setSelected(row)} />)}</ul>
    {rows.length > limit && <button onClick={() => setLimit(n => n + 15)}>显示更多会话</button>}
    {rows.length === 0 && <p role="status">{search ? '没有找到匹配的会话' : '暂无可用的飞书群会话'}</p>}
    {selected && <PrivateGuidancePanel sessionId={selected.sessionId} group={selected.chatDisplayName || selected.chatId || ''}
      canPublish={ui.hostTerminal === true || ui.workbenchCapabilities.canRequestGuidance === true}
      close={() => setSelected(undefined)} />}
  </main>;
}
