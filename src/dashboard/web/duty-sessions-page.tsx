import React, { useState } from 'react';
import { sessionSearchText, workbenchSessionTitle, type WorkbenchSessionRow } from './agent-workbench-model.js';
import { useClosedHistorySearch } from './closed-history-search.js';
import { PrivateGuidancePanel } from './private-guidance-panel.js';

export function DutySessionsPage({ sessions }: { sessions: WorkbenchSessionRow[] }): React.JSX.Element {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<WorkbenchSessionRow>();
  useClosedHistorySearch(query, undefined, 'duty-sessions');
  const search = query.trim().toLowerCase();
  const rows = sessions.filter(row => row.cliId === 'codex-app' && row.chatType !== 'p2p'
    && row.chatId?.startsWith('oc_') && sessionSearchText(row).includes(search));
  const updated = (row: WorkbenchSessionRow) => row.lastMessageAt || row.closedAt || row.spawnedAt || 0;
  rows.sort((a, b) => updated(b) - updated(a));

  return <main className="wg-inbox">
    <header><h1>值班会话</h1><a href={location.pathname + '#/agent-workbench'}>返回驾驶舱</a></header>
    <input type="search" aria-label="搜索值班会话" placeholder="输入群名或飞书群 ID" value={query}
      onChange={e => setQuery(e.target.value)} />
    <h2>{search ? '搜索结果' : '最近活跃'}</h2>
    <ul>{rows.map(row => <li key={row.sessionId}><button onClick={() => setSelected(row)}>
      <span><small>{row.chatDisplayName || row.chatId}</small><strong>{workbenchSessionTitle(row)}</strong></span>
      {updated(row) > 0 && <time dateTime={new Date(updated(row)).toISOString()}>
        {new Date(updated(row)).toLocaleString('zh-CN', {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'})}
      </time>}
    </button></li>)}</ul>
    {rows.length === 0 && <p role="status">{search ? '没有找到匹配的会话' : '暂无 Codex App 群会话'}</p>}
    {selected && <PrivateGuidancePanel sessionId={selected.sessionId} group={selected.chatDisplayName || selected.chatId || ''}
      close={() => setSelected(undefined)} />}
  </main>;
}
