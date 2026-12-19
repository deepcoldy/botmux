import { useEffect, useRef, useState } from 'react';
import type { BytedcliFailureReport, BytedcliFailureReportQuery, FailureReportItem } from '../../core/bytedcli-failure-report.js';
import { reportPeriodLabel } from '../../core/bytedcli-report-period.js';
import { requestJson } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';

export function BytedcliFailureReportsPanel({ bot, locale, query: reportQuery, refresh = 0 }: { bot: string; locale: string; query?: BytedcliFailureReportQuery; refresh?: number }) {
  const text = (zh: string, en: string) => locale === 'en' ? en : zh;
  const [storedReport, setReport] = useState<BytedcliFailureReport>();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const signature = JSON.stringify([bot.trim(), reportQuery, refresh]), current = useRef(signature), queryGen = useRef(0);
  const loadedFor = useRef('');
  const latestQuery = useRef(reportQuery); latestQuery.current = reportQuery;
  // Identity of the report currently held in state, so a failed write only
  // invalidates its own snapshot and never wipes a newer racing query.
  const reportRef = useRef<BytedcliFailureReport | undefined>(undefined);
  const applyReport = (next: BytedcliFailureReport | undefined) => { reportRef.current = next; setReport(next); };
  const report = loadedFor.current === signature && storedReport?.botAppId === bot.trim() ? storedReport : undefined;
  current.current = signature;
  const endpoint = `/api/bytedcli-failure-reports`;
  const request = <T,>(action: string, body: unknown, signal?: AbortSignal) => requestJson<T>(`${endpoint}/${action}?bot=${encodeURIComponent(bot.trim())}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...controlCsrfHeaders() }, body: JSON.stringify(body), signal,
  });
  const errorText = (error: unknown) => {
    const code = error instanceof Error ? error.message : 'bytedcli_report_unavailable';
    if (code === 'control_csrf_invalid' || code === 'control_origin_forbidden') return text('页面校验凭据已失效，请完整刷新页面后重试。', 'Reload the page to refresh its validation credentials.');
    if (code === 'config_changed') return text('命令配置已变化，请点击上方刷新后重新选择命令。', 'Command configuration changed. Refresh above before selecting commands.');
    if (code === 'report_changed') return text('调用记录已变化，请点击上方刷新后重新选择命令。', 'Invocation records changed. Refresh above before selecting commands.');
    if (code === 'candidate_not_authorized') return text('部分命令已注册或不符合注册条件，请点击上方刷新。', 'Some commands are already registered or ineligible. Refresh above.');
    return `${text('请求失败，请核对筛选条件和日期范围。', 'Request failed. Check filters and date ranges.')} ${code}`;
  };
  useEffect(() => {
    const gen = ++queryGen.current, target = signature, controller = new AbortController();
    applyReport(undefined); setError(''); setNotice(''); setSelected([]);
    if (!bot.trim() || !reportQuery) { setBusy(false); return () => controller.abort(); }
    setBusy(true);
    const timer = window.setTimeout(() => {
      void request<BytedcliFailureReport>('query', reportQuery, controller.signal).then(result => {
        if (!controller.signal.aborted && queryGen.current === gen && current.current === target) { loadedFor.current = target; applyReport(result); }
      }).catch(error => {
        if (!controller.signal.aborted && queryGen.current === gen && current.current === target) setError(errorText(error));
      }).finally(() => {
        if (!controller.signal.aborted && queryGen.current === gen && current.current === target) setBusy(false);
      });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [signature]);
  const register = async (ids: string[]) => {
    if (!report || !ids.length) return;
    const snapshot = report;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await request<{ registered: number }>('register', { query: snapshot.query, expectedRevision: snapshot.policyRevision, expectedReportRevision:snapshot.revision, selected: ids });
      // The write committed. The pre-write report is stale even if a filter/refresh
      // changed while the request was in flight: always show the outcome and drop
      // the old actionable items before reloading the current valid view.
      setNotice(text(`已将 ${result.registered} 条命令注册到该机器人的机器身份。`, `${result.registered} commands registered for this Bot's machine identity.`));
      setSelected([]);
      applyReport(undefined);
      loadedFor.current = '';
      const currentQuery = latestQuery.current;
      if (!currentQuery) {
        // The current period/filters are invalid or absent: do not resurrect the
        // pre-write query. The invalid-state effect/alert owns the next valid query.
        setBusy(false);
        return;
      }
      const gen = ++queryGen.current;
      try {
        const refreshed = await request<BytedcliFailureReport>('query', currentQuery);
        if (queryGen.current === gen) { loadedFor.current = current.current; applyReport(refreshed); }
      } catch (error) {
        // The registration is durable; a failed refresh must not resurrect the
        // pre-write actionable report. Keep the success notice and require refresh.
        if (queryGen.current === gen) setError(errorText(error));
      }
    } catch (error) {
      setError(errorText(error)); setSelected([]);
      // Invalidate only the snapshot this write used. A racing refresh/filter may
      // already have produced a newer report; never wipe that one with this error.
      if (reportRef.current === snapshot) { applyReport(undefined); loadedFor.current = ''; }
    } finally {
      setBusy(false);
    }
  };
  const eligible = report?.items.filter(item => !!item.change) ?? [];
  const identityLabel = (identity: string) => ({machine:text('机器身份','Machine'),actor:text('用户身份','User'),none:text('未使用身份','No identity')}[identity] ?? identity);
  const resultLabel = (result: string | undefined) => ({success:text('成功','Success'),failure:text('失败','Failure'),unknown:text('结果未知','Unknown')}[result ?? 'unknown']);
  const effectLabel = (effect: string) => ({read:text('读取','Read'),write:text('写入','Write'),unknown:text('效果未知','Unknown effect')}[effect] ?? effect);
  const command = (item: FailureReportItem) => item.path.join(' ') || item.invocations[0]?.command.join(' ') || text('未识别命令', 'Unrecognized command');
  const reason = (item: FailureReportItem) => ({
    already_machine: text('已配置机器身份', 'Machine identity configured'),
    declaration_required: text('缺少完整命令声明，请先补充命令路径、参数和执行效果。', 'Complete the command path, parameters and effect declaration first.'),
    effect_declaration_required: text('未明确声明读取或写入效果，请先补充声明。', 'Declare whether the command reads or writes first.'),
    mixed_mode_required: text('当前机器人或该次调用未使用混合身份模式。', 'The Bot or this invocation is not using mixed identity mode.'),
    host_restriction: text('宿主策略限制此命令使用机器身份。', 'Host policy restricts machine identity for this command.'),
    operation_disabled: text('当前命令配置已禁用此命令。', 'This command is disabled in the current configuration.'),
    confirmed_failure_required: text('该组调用成功或结果未知；此处仅支持对确认失败的调用注册。', 'This group succeeded or has an unknown outcome. Only confirmed failed calls can be registered here.'),
    control_command: text('此身份控制或宿主 Git 命令不支持在此登记。', 'This identity control or host Git command cannot be registered here.'),
    declaration_identity_conflict: text('命令声明之间的身份限制冲突，请先修正配置。', 'Resolve conflicting identity declarations in the command configuration first.'),
  }[item.blockedReason ?? ''] ?? text('未返回可登记的身份规则，请检查命令声明和机器人配置。', 'No registrable identity rule was returned. Check the command declaration and Bot configuration.'));
  return <details className="bytedcli-failure-panel" aria-busy={busy}>
    <summary>{text('命令聚合统计', 'Command aggregate statistics')}</summary>
    {!bot.trim() ? <p>{text('选择上方机器人后查询报告。', 'Select a Bot above to query reports.')}</p> : <>
      <p>{text('按上方时间范围和筛选条件聚合命令，调用记录使用相同条件。注册将按已有命令声明更新所选机器人的机器身份规则。', 'Aggregate commands using the same time range and filters as the invocation list. Registration uses existing declarations to update this Bot’s machine identity rules.')}</p>
      {busy ? <p role="status">{text('正在更新命令聚合统计…', 'Updating command statistics…')}</p> : null}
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
            aria-describedby={!item.change ? `bytedcli-registration-${item.id}` : undefined}
            aria-label={text(`选择命令 ${command(item)}`, `Select command ${command(item)}`)}
            onChange={event => { const checked = event.currentTarget.checked; setSelected(previous => checked ? [...previous, item.id] : previous.filter(id => id !== item.id)); }} /><code>{command(item)}</code></label>
            {item.blockedReason === 'already_machine' ? <span>{reason(item)}</span> : <button type="button" disabled={busy || !item.change}
              aria-describedby={!item.change ? `bytedcli-registration-${item.id}` : undefined}
              title={item.change ? undefined : reason(item)} onClick={() => void register([item.id])}>{text('注册到机器身份', 'Register machine identity')}</button>}
          </div>
          <p>{item.count} {text('次调用', 'calls')} · {item.sessions} {text('个会话', 'sessions')} · {text('执行身份', 'Identity')}: {identityLabel(item.identity)} · {effectLabel(item.effect)} · {resultLabel(item.result)}</p>
          {!item.change ? <p id={`bytedcli-registration-${item.id}`} className={`bytedcli-registration-reason${item.blockedReason === 'already_machine' ? ' is-registered' : ''}`}>
            <strong>{item.blockedReason === 'already_machine' ? text('无需注册：', 'No registration needed: ') : text('无法注册：', 'Cannot register: ')}</strong>{reason(item)}
            {['declaration_required', 'effect_declaration_required', 'declaration_identity_conflict', 'operation_disabled'].includes(item.blockedReason ?? '') ?
              <a href="#/bytedcli-config">{text('打开命令配置', 'Open command configuration')}</a> : null}
          </p> : null}
          <details><summary>{text('查看调用明细与使用场景', 'Invocation details and scenarios')}</summary>
            {item.invocations.map(invocation => <div className="bytedcli-report-invocation" key={invocation.id}>
              <time>{new Date(invocation.at).toLocaleString(locale === 'en' ? 'en' : 'zh-CN', { timeZone: report.query.timezone })}</time>
              <code>bytedcli {invocation.command.join(' ')}</code><p>{invocation.scenario}</p>
              <small>{resultLabel(invocation.result)} · {invocation.errorCode ?? '—'}{invocation.exitCode !== undefined ? ` · exit ${invocation.exitCode}` : ''} · {invocation.requestId}</small>
              <a href={`#/sessions?session=${encodeURIComponent(invocation.sessionId)}`}>{text('打开会话', 'Open session')} {invocation.sessionId}</a>
            </div>)}
          </details>
        </div>)}
      </section> : null}
    </>}
  </details>;
}
