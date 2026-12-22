import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { BytedcliInvocationRecord } from '../../core/bytedcli-invocation-audit.js';
import type { BytedcliFailureReportQuery } from '../../core/bytedcli-failure-report.js';
import { bytedcliReportResult, type BytedcliReportIdentity, type BytedcliReportResult } from '../../core/bytedcli-report-filters.js';
import { currentReportTimezone, reportLocalDate, resolveReportRanges, type BytedcliReportPeriod } from '../../core/bytedcli-report-period.js';
import { BytedcliReportPeriodEditor } from './bytedcli-report-period-editor.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { hashQueryParam } from './dashboard-routes.js';
import { ui } from './ui.js';
import './bytedcli-audit.css';
import { BytedcliFailureReportsPanel } from './bytedcli-failure-reports-panel.js';
import { requestJson } from './dashboard-api.js';

interface AuditBot { larkAppId: string; botName?: string }

function FilterSelection<T extends string>({ label, allLabel, value, options, onChange }: {
  label: string; allLabel: string; value: T[]; options: { value: T; label: string }[]; onChange(value: T[]): void;
}) {
  return <fieldset className="bytedcli-filter-selection" aria-label={label}><legend>{label}</legend>
    <label><input type="checkbox" checked={!value.length} onChange={() => onChange([])} />{allLabel}</label>
    {options.map(option => <label key={option.value}><input type="checkbox" checked={value.includes(option.value)}
      onChange={event => onChange(event.currentTarget.checked ? options.filter(item => value.includes(item.value) || item.value === option.value).map(item => item.value)
        : value.filter(item => item !== option.value))} />{option.label}</label>)}
  </fieldset>;
}

export function BytedcliAuditPage() {
  const locale = useSyncExternalStore(listener => ui.on(listener), () => ui.locale);
  const text = (zh: string, en: string) => locale === 'en' ? en : zh;
  const [session, setSession] = useState(() => hashQueryParam('session') ?? '');
  const [bot, setBot] = useState('');
  const [bots, setBots] = useState<AuditBot[]>([]);
  const [botsLoading, setBotsLoading] = useState(true), [botsError, setBotsError] = useState(false);
  const [period, setPeriod] = useState<BytedcliReportPeriod>({ kind: 'recent-days', days: 1 });
  const [timezone] = useState(currentReportTimezone);
  const [identity, setIdentity] = useState<BytedcliReportIdentity[]>([]);
  const [result, setResult] = useState<BytedcliReportResult[]>([]);
  const [refresh, setRefresh] = useState(0);
  const reportQuery = useMemo<BytedcliFailureReportQuery | undefined>(() => {
    try { return { ranges: resolveReportRanges(period, reportLocalDate(Date.now(), timezone)), timezone,
      filters: { ...(session.trim() ? { session: session.trim() } : {}), ...(identity.length ? { identity } : {}), ...(result.length ? { result } : {}) } }; }
    catch { return undefined; }
  }, [period, timezone, session, identity, result, refresh]);
  const [records, setRecords] = useState<BytedcliInvocationRecord[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setBotsLoading(true); setBotsError(false);
    void requestJson<{ bots: AuditBot[] }>('/api/bots', { signal: controller.signal }).then(body => {
      if (!Array.isArray(body.bots)) throw new Error('unavailable');
      const choices = body.bots.filter(row => typeof row?.larkAppId === 'string' && row.larkAppId.length > 0)
        .map(row => ({ larkAppId: row.larkAppId, botName: typeof row.botName === 'string' ? row.botName : undefined }));
      if (!controller.signal.aborted) {
        setBots(choices);
        setBot(current => choices.some(row => row.larkAppId === current) ? current : '');
      }
    }).catch(() => { if (!controller.signal.aborted) setBotsError(true); })
      .finally(() => { if (!controller.signal.aborted) setBotsLoading(false); });
    return () => controller.abort();
  }, [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    setRecords([]); setError('');
    if (!reportQuery) { setLoading(false); setError('invalid_period'); return () => controller.abort(); }
    setLoading(true);
    const params = new URLSearchParams({ limit: '200' });
    params.set('ranges', JSON.stringify(reportQuery.ranges)); params.set('timezone', reportQuery.timezone);
    if (reportQuery.filters.session) params.set('session', reportQuery.filters.session);
    if (bot.trim()) params.set('bot', bot.trim());
    for (const value of identity) params.append('identity', value);
    for (const value of result) params.append('result', value);
    const timer = window.setTimeout(() => {
      void fetch(`/api/bytedcli-audit?${params}`, { signal: controller.signal }).then(async response => {
        if (!response.ok) throw new Error(response.status === 403 ? 'forbidden' : 'unavailable');
        const body = await response.json();
        if (!Array.isArray(body.records)) throw new Error('unavailable');
        if (!controller.signal.aborted) setRecords(body.records);
      }).catch(err => { if (!controller.signal.aborted) { setRecords([]); setError(err instanceof Error ? err.message : 'unavailable'); } })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [reportQuery, bot, identity, result, refresh]);
  const exportJson = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(records, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = 'bytedcli-invocations.json'; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <section className="bytedcli-audit-page">
    <div className="bytedcli-audit-heading"><div><h1>{text('bytedcli 调用记录', 'bytedcli invocations')}</h1>
      <p>{text('查看实际会话中的命令、身份权限和执行结果。', 'Commands, identities and results from actual sessions.')}</p></div>
      <div className="bytedcli-audit-actions"><button type="button" onClick={() => setRefresh(value => value + 1)}>{text('刷新', 'Refresh')}</button>
        <button type="button" disabled={loading || !!error || !records.length} onClick={exportJson}>{text('导出 JSON', 'Export JSON')}</button></div></div>
    <div className="bytedcli-audit-filters">
      <BytedcliReportPeriodEditor value={period} timezone={timezone} onChange={setPeriod} disabled={false}
        label={text('统计时间范围', 'Time range')} locale={locale} />
      <label className="bytedcli-filter-field">{text('会话 ID', 'Session ID')}<input aria-label={text('会话 ID', 'Session ID')} value={session} onChange={event => setSession(event.target.value)} placeholder={text('全部会话', 'All sessions')} /></label>
      <label className="bytedcli-filter-field">{text('机器人 App ID', 'Bot App ID')}<select aria-label={text('机器人 App ID', 'Bot App ID')} value={bot} disabled={botsLoading} onChange={event => setBot(event.target.value)}>
        <option value="">{text('全部机器人', 'All bots')}</option>
        {bots.map(row => <option key={row.larkAppId} value={row.larkAppId}>{row.botName ? `${row.botName} (${row.larkAppId})` : row.larkAppId}</option>)}
      </select>{botsError ? <small role="alert">{text('机器人列表读取失败，请刷新重试。', 'Unable to load bots. Please refresh to retry.')}</small>
        : botsLoading ? <small role="status">{text('正在读取机器人列表…', 'Loading bots…')}</small> : null}</label>
      <FilterSelection label={text('执行身份', 'Identity')} allLabel={text('全部身份', 'All identities')} value={identity} onChange={setIdentity}
        options={[{ value: 'machine', label: text('机器身份', 'Machine') }, { value: 'user', label: text('用户身份', 'User') }, { value: 'none', label: text('未使用身份', 'No identity') }]} />
      <FilterSelection label={text('调用结果', 'Result')} allLabel={text('全部结果', 'All results')} value={result} onChange={setResult}
        options={[{ value: 'success', label: text('成功', 'Success') }, { value: 'failure', label: text('失败', 'Failure') }, { value: 'unknown', label: text('结果未知', 'Unknown') }]} />
    </div>
    <BytedcliFailureReportsPanel bot={bot} locale={locale} query={reportQuery} refresh={refresh} />
    {error ? <p role="alert">{error === 'invalid_period' ? text('请检查统计时间范围。', 'Check the time range.') : error === 'forbidden' ? text('请使用宿主管理员身份查看调用记录。', 'Host administrator access is required.') : text('调用记录读取失败，请刷新重试。', 'Unable to load records. Please retry.')}</p>
      : loading ? <p role="status">{text('正在读取调用记录…', 'Loading invocations…')}</p>
        : !records.length ? <p role="status">{text('没有匹配的调用记录。新调用完成后可刷新查看。', 'No matching invocations. Refresh after a new call.')}</p>
          : <><p className="bytedcli-audit-count">{text(`最近 ${records.length} 条调用，最多显示 200 条。`, `Latest ${records.length} invocations, up to 200.`)}</p>
            <div className="bytedcli-audit-table-wrap"><table><thead><tr><th>{text('时间 / 命令', 'Time / command')}</th><th>{text('身份权限', 'Identity')}</th>
              <th>{text('会话 / 机器人', 'Session / bot')}</th><th>{text('调用结果', 'Result')}</th></tr></thead><tbody>
              {records.map(row => <tr key={`${row.botAppId}:${row.sessionId}:${row.requestId}:${row.timestamp}`}>
                <td><time>{new Date(row.timestamp).toLocaleString()}</time><code className="bytedcli-audit-command">bytedcli {row.command.join(' ')}</code>
                  <small>{row.requestId}</small></td><td><span className={`bytedcli-audit-badge identity-${row.executionIdentity}`}>
                    {row.executionIdentity === 'machine' ? text('机器身份', 'Machine') : row.executionIdentity === 'actor' ? text('用户身份', 'User') : text('未使用身份', 'No identity')}</span>
                  {row.accountUsername ? <div>{row.accountUsername}</div> : null}{row.accountEmail ? <div>{row.accountEmail}</div> : null}
                  {row.actorOpenId ? <code>{row.actorOpenId}</code> : null}<small>{row.executionMode === 'mixed' ? text('混合模式', 'Mixed mode')
                    : row.executionMode === 'user' ? text('普通用户模式', 'User mode') : text('原生模式', 'Native mode')}{row.source ? ` · ${row.source}` : ''}</small></td>
                <td><a className="bytedcli-audit-session-link" href={`#/sessions?session=${encodeURIComponent(row.sessionId)}`}
                  title={text('打开会话详情', 'Open session details')}><code>{row.sessionId}</code></a>
                  <small>{row.botAppId || '—'}</small>{row.turnId ? <small>{row.turnId}</small> : null}</td>
                <td><span className={`bytedcli-audit-badge result-${bytedcliReportResult(row)}`}>
                  {bytedcliReportResult(row) === 'success' ? text('成功', 'Success') : bytedcliReportResult(row) === 'failure' ? text('失败', 'Failure') : text('结果未知', 'Unknown')}</span>
                  {row.exitCode !== undefined ? <small>exit {row.exitCode}</small> : null}{row.durationMs !== undefined ? <small>{row.durationMs} ms</small> : null}
                  {row.errorCode ? <small>{row.errorCode}</small> : null}</td>
              </tr>)}
            </tbody></table></div></>}
  </section>;
}

export function renderBytedcliAuditPage(root: HTMLElement): PageDisposer { return mountReactPage(root, <BytedcliAuditPage />); }
