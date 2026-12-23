import { useEffect, useState } from 'react';
import type { EntryAgentStatsRow } from '../../core/entry-agent.js';
import { fetchAgents } from './agents-api.js';
import { requestJson } from './dashboard-api.js';
import { useT } from './react-hooks.js';

interface StatsProps {
  appId: string;
  connectorId?: string;
}

interface ConnectorName {
  id: string;
  name: string;
  target: { botId: string; botIds?: string[]; kind: string };
}

function sourceKey(row: EntryAgentStatsRow): string {
  return row.source === 'webhook' ? 'webhook:' + row.connectorId : row.source;
}

function StatsContent({ appId, connectorId }: StatsProps) {
  const tr = useT();
  const [entry, setEntry] = useState(connectorId ? 'webhook:' + connectorId : '');
  const [group, setGroup] = useState('');
  const [revision, setRevision] = useState(0);
  const [rows, setRows] = useState<EntryAgentStatsRow[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [connectors, setConnectors] = useState<ConnectorName[]>([]);
  const [agentNames, setAgentNames] = useState(new Map<string, string>());
  useEffect(() => {
    let live = true;
    setStatus('loading');
    void requestJson<{ rows: EntryAgentStatsRow[] }>('/api/bots/' + encodeURIComponent(appId) + '/entry-agent-stats')
      .then(result => {
        if (!live) return;
        if (!Array.isArray(result.rows)) throw new Error(tr('entryStats.loadError'));
        setRows(result.rows);
        setStatus('ready');
      }).catch(reason => {
        if (live) { setStatus('error'); setError(String(reason)); }
      });
    void fetchAgents().then(({ agents }) => {
      if (live) setAgentNames(new Map(agents.map(item => [item.id, item.name])));
    }).catch(() => { /* Historical template IDs remain usable. */ });
    if (!connectorId) {
      void requestJson<{ connectors: ConnectorName[] }>('/api/connectors').then(result => {
        if (live && Array.isArray(result.connectors)) setConnectors(result.connectors);
      }).catch(() => { /* Historical connector IDs remain usable. */ });
    }
    return () => { live = false; };
  }, [appId, connectorId, revision, tr]);

  const sources = new Map<string, string>([['feishu-mention', tr('entryAgent.feishu')]]);
  for (const connector of connectors) {
    if (connector.target.kind === 'turn' && (connector.target.botId === appId || connector.target.botIds?.includes(appId))) {
      sources.set('webhook:' + connector.id, connector.name || connector.id);
    }
  }
  const groups = new Set<string>();
  const counts = new Map<string, EntryAgentStatsRow>();
  let total = 0;
  for (const row of rows) {
    const source = sourceKey(row);
    if (!sources.has(source)) sources.set(source, row.connectorId ?? source);
    if (entry && source !== entry) continue;
    const chat = row.groupChatId ?? 'no-group';
    groups.add(chat);
    if (group && chat !== group) continue;
    const agent = row.agent.kind === 'cli' ? row.agent.selectionKey : row.agent.agentId;
    const key = JSON.stringify([row.agent.kind, agent, row.cliId, row.model, row.entryAlias]);
    const prior = counts.get(key);
    if (prior) prior.count += row.count;
    else counts.set(key, { ...row });
    total += row.count;
  }
  // A retention cleanup can remove the last hit for the active filter on refresh.
  // Keep that filter visible while reporting its new (zero) count.
  if (entry && !sources.has(entry)) sources.set(entry, entry.slice('webhook:'.length));
  if (group) groups.add(group);
  const records = [...counts.entries()].sort(([a, left], [b, right]) => right.count - left.count || a.localeCompare(b));
  return <div className="entry-stats-body">
    <p>{tr('entryStats.scope')}</p>
    <div className="entry-stats-controls">
      {!connectorId && <label>{tr('entryStats.entry')}
        <select value={entry} onChange={event => { setEntry(event.target.value); setGroup(''); }}>
          <option value="">{tr('common.all')}</option>
          {Array.from(sources, ([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </label>}
      <label>{tr('entryStats.group')}
        <select value={group} onChange={event => setGroup(event.target.value)}>
          <option value="">{tr('common.all')}</option>
          {[...groups].sort().map(id => <option key={id} value={id}>{id === 'no-group' ? tr('entryStats.noGroup') : id}</option>)}
        </select>
      </label>
      <button type="button" disabled={status === 'loading'} onClick={() => setRevision(n => n + 1)}>{tr('usage.refresh')}</button>
    </div>
    {status === 'loading' ? <p role="status">{tr('common.loading')}</p> :
      status === 'error' ? <p role="alert">{tr('entryStats.loadError')} · {error}</p> : <>
        <strong className="entry-stats-total">{tr('entryStats.total', { count: total })}</strong>
        {total > 0 ? <div className="entry-stats-scroll"><table>
          <thead><tr><th>{tr('entryAgent.candidate')}</th><th>CLI</th><th>{tr('entryStats.model')}</th>
            <th>{tr('entryStats.hits')}</th><th>{tr('entryStats.share')}</th></tr></thead>
          <tbody>{records.map(([key, row]) => <tr key={key}>
            <td title={row.agent.kind === 'template' ? row.agent.agentId : undefined}>{row.agent.kind === 'cli' ? row.agent.selectionKey : agentNames.get(row.agent.agentId) || row.agent.agentId}{row.entryAlias && <small> · {tr('entryAgent.explicit')} {row.entryAlias}</small>}</td>
            <td>{row.cliId}</td><td>{row.model ?? tr('entryStats.defaultModel')}</td><td>{row.count}</td>
            <td>{(row.count / total).toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 })}</td>
          </tr>)}</tbody>
        </table></div> : <p role="status">{tr('entryStats.empty')}</p>}
      </>}
  </div>;
}

export function EntryAgentStats(props: StatsProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  return <details className="entry-stats" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{tr('entryStats.title')}</summary>
    {open && <StatsContent key={props.appId + '/' + (props.connectorId ?? '')} {...props} />}
  </details>;
}
