import { useEffect, useRef, useState } from 'react';
import type { BytedcliFailureReport, FailureReportItem } from '../../core/bytedcli-failure-report.js';
import type { BytedcliReportFilters } from '../../core/bytedcli-report-filters.js';
import { reportPeriodLabel, type BytedcliReportPeriod } from '../../core/bytedcli-report-period.js';
import { BytedcliReportPeriodEditor } from './bytedcli-report-period-editor.js';
import { requestJson } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';

export function BytedcliFailureReportsPanel({ bot, locale, filters = {} }: { bot: string; locale: string; filters?: BytedcliReportFilters }) {
  const text = (zh: string, en: string) => locale === 'en' ? en : zh;
  const [period, setPeriod] = useState<BytedcliReportPeriod>({ kind: 'recent-days', days: 1 });
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [storedReport, setReport] = useState<BytedcliFailureReport>();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const signature = JSON.stringify([bot.trim(), filters, period, timezone]), current = useRef(signature), operation = useRef(0);
  const loadedFor = useRef('');
  const report = loadedFor.current === signature && storedReport?.botAppId === bot.trim() ? storedReport : undefined;
  current.current = signature;
  useEffect(() => { operation.current++; setReport(undefined); setSelected([]); setError(''); setNotice(''); setBusy(false); }, [signature]);
  const endpoint = `/api/bytedcli-failure-reports`;
  const request = <T,>(action: string, body: unknown) => requestJson<T>(`${endpoint}/${action}?bot=${encodeURIComponent(bot.trim())}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...controlCsrfHeaders() }, body: JSON.stringify(body),
  });
  const errorText = (error: unknown) => {
    const code = error instanceof Error ? error.message : 'bytedcli_report_unavailable';
    if (code === 'control_csrf_invalid' || code === 'control_origin_forbidden') return text('页面校验凭据已失效，请完整刷新页面后重试。', 'Reload the page to refresh its validation credentials.');
    if (code === 'config_changed') return text('命令配置已变化，请重新查询后选择命令。', 'Command configuration changed. Query again before selecting commands.');
    if (code === 'report_changed') return text('调用记录已变化，请重新查询后选择命令。', 'Invocation records changed. Query again before selecting commands.');
    if (code === 'candidate_not_authorized') return text('部分命令已注册或不符合注册条件，请重新查询。', 'Some commands are already registered or ineligible. Query again.');
    return `${text('请求失败，请核对筛选条件和日期范围。', 'Request failed. Check filters and date ranges.')} ${code}`;
  };
  const query = async () => {
    const token = ++operation.current, target = signature;
    setBusy(true); setError(''); setNotice(''); setSelected([]);
    try {
      const result = await request<BytedcliFailureReport>('query', { period, timezone, filters });
      if (operation.current === token && current.current === target) { loadedFor.current = target; setReport(result); }
    } catch (error) { if (operation.current === token && current.current === target) setError(errorText(error)); }
    finally { if (operation.current === token && current.current === target) setBusy(false); }
  };
  const register = async (ids: string[]) => {
    if (!report || !ids.length) return;
    const token = ++operation.current, target = signature, snapshot = report;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await request<{ registered: number }>('register', { query: snapshot.query, expectedRevision: snapshot.policyRevision, expectedReportRevision:snapshot.revision, selected: ids });
      if (operation.current !== token || current.current !== target) return;
      setNotice(text(`已将 ${result.registered} 条命令注册到该机器人的机器身份。`, `${result.registered} commands registered for this Bot's machine identity.`));
      setSelected([]);
      // A failed refresh never retries the registration write.
      try {
        const refreshed = await request<BytedcliFailureReport>('query', snapshot.query);
        if (operation.current === token && current.current === target) { loadedFor.current = target; setReport(refreshed); }
      } catch (error) { if (operation.current === token && current.current === target) setError(errorText(error)); }
    } catch (error) {
      if (operation.current === token && current.current === target) {
        setError(errorText(error)); setSelected([]); setReport(undefined);
      }
    } finally { if (operation.current === token && current.current === target) setBusy(false); }
  };
  const eligible = report?.items.filter(item => !!item.change) ?? [];
  const identityLabel = (identity: string) => ({machine:text('机器身份','Machine'),actor:text('用户身份','User'),none:text('未使用身份','No identity')}[identity] ?? identity);
  const effectLabel = (effect: string) => ({read:text('读取','Read'),write:text('写入','Write'),unknown:text('效果未知','Unknown effect')}[effect] ?? effect);
  const command = (item: FailureReportItem) => item.path.join(' ') || item.invocations[0]?.command.join(' ') || text('未识别命令', 'Unrecognized command');
  const reason = (item: FailureReportItem) => ({
    already_machine: text('已配置机器身份', 'Machine identity configured'),
    declaration_required: text('需先补充完整命令声明', 'Complete command declaration required'),
    effect_declaration_required: text('需先声明命令的读取或写入效果', 'Declare the command effect first'),
    mixed_mode_required: text('需使用混合身份模式', 'Mixed identity mode required'),
    host_restriction: text('宿主身份策略限制', 'Restricted by host identity policy'),
    operation_disabled: text('命令已禁用', 'Command disabled'),
    confirmed_failure_required: text('仅失败调用支持在此注册', 'Only failed calls can be registered here'),
    control_command: text('此命令不支持机器身份登记', 'This command cannot use machine identity'),
    declaration_identity_conflict: text('命令声明存在身份限制冲突', 'Conflicting command identity declarations'),
  }[item.blockedReason ?? ''] ?? text('不符合注册条件', 'Ineligible for registration'));
  return <details className="bytedcli-failure-panel">
    <summary>{text('失败报告查询', 'Failure report query')}</summary>
    {!bot.trim() ? <p>{text('选择上方机器人后查询报告。', 'Select a Bot above to query reports.')}</p> : <>
      <p>{text('按上方筛选和统计期间查询调用报告。注册将按已有命令声明更新所选机器人的机器身份规则。', 'Query by the filters above and selected periods. Registration uses existing declarations to update this Bot’s machine identity rules.')}</p>
      <form className="bytedcli-report-query" onSubmit={event => { event.preventDefault(); void query(); }}>
        <BytedcliReportPeriodEditor value={period} timezone={timezone} onChange={setPeriod} disabled={busy} label={text('报告期间', 'Report period')} locale={locale} />
        <div className="bytedcli-report-query-actions">
          <label>{text('时区', 'Timezone')}<input value={timezone} disabled={busy} onChange={event => setTimezone(event.currentTarget.value)} /></label>
          <button type="submit" disabled={busy}>{busy ? text('处理中…', 'Processing…') : text('查询报告', 'Query report')}</button>
        </div>
      </form>
      {notice ? <p role="status">{notice}</p> : null}{error ? <p role="alert">{error}</p> : null}
      {report ? <section className="bytedcli-report-results" aria-label={text('报告明细', 'Report details')}>
        <div className="bytedcli-report-heading">
          <div><strong>{reportPeriodLabel(report.query.ranges)} · {report.query.timezone}</strong>
            <p>{text(`失败 ${report.failures} 次 · 未知 ${report.unknown} 次 · 成功 ${report.successes} 次 · ${report.items.length} 个命令组`, `${report.failures} failures · ${report.unknown} unknown · ${report.successes} successes · ${report.items.length} command groups`)}</p>
          </div>
          <button type="button" disabled={busy || !selected.length} onClick={() => void register(selected)}>{text('批量注册到机器身份', 'Register selected commands')} ({selected.length})</button>
        </div>
        {report.items.length ? <label className="bytedcli-report-select-all"><input type="checkbox" disabled={busy || !eligible.length}
          checked={eligible.length > 0 && selected.length === eligible.length} onChange={event => setSelected(event.currentTarget.checked ? eligible.map(item => item.id) : [])} />{text('选择全部可注册命令', 'Select all eligible commands')}</label>
          : <p>{text('没有匹配的调用记录。', 'No matching invocations.')}</p>}
        {report.items.map(item => <div className="bytedcli-report-item" key={item.id} data-report-item={item.id}>
          <div className="bytedcli-report-item-heading"><label><input type="checkbox" disabled={busy || !item.change} checked={selected.includes(item.id)}
            aria-label={text(`选择命令 ${command(item)}`, `Select command ${command(item)}`)}
            onChange={event => { const checked = event.currentTarget.checked; setSelected(previous => checked ? [...previous, item.id] : previous.filter(id => id !== item.id)); }} /><code>{command(item)}</code></label>
            {item.blockedReason === 'already_machine' ? <span>{reason(item)}</span> : <button type="button" disabled={busy || !item.change}
              title={item.change ? undefined : reason(item)} onClick={() => void register([item.id])}>{text('注册到机器身份', 'Register machine identity')}</button>}
          </div>
          <p>{item.count} {text('次调用', 'calls')} · {item.sessions} {text('个会话', 'sessions')} · {text('执行身份', 'Identity')}: {identityLabel(item.identity)} · {effectLabel(item.effect)}
            {!item.change && item.blockedReason !== 'already_machine' ? ` · ${reason(item)}` : ''}</p>
          {['declaration_required', 'effect_declaration_required'].includes(item.blockedReason ?? '') ? <a href="#/bytedcli-config">{text('打开命令配置', 'Open command configuration')}</a> : null}
          <details><summary>{text('查看调用明细与使用场景', 'Invocation details and scenarios')}</summary>
            {item.invocations.map(invocation => <div className="bytedcli-report-invocation" key={invocation.id}>
              <time>{new Date(invocation.at).toLocaleString(locale === 'en' ? 'en' : 'zh-CN', { timeZone: report.query.timezone })}</time>
              <code>bytedcli {invocation.command.join(' ')}</code><p>{invocation.scenario}</p>
              <small>{invocation.errorCode ?? '—'}{invocation.exitCode !== undefined ? ` · exit ${invocation.exitCode}` : ''} · {invocation.requestId}</small>
              <a href={`#/sessions?session=${encodeURIComponent(invocation.sessionId)}`}>{text('打开会话', 'Open session')} {invocation.sessionId}</a>
            </div>)}
          </details>
        </div>)}
      </section> : null}
    </>}
  </details>;
}
