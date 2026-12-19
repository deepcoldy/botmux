import { useEffect, useRef, useState } from 'react';
import type { BytedcliDailyReport, BytedcliDailySettings } from '../../core/bytedcli-daily-report.js';
import type { DailyApproval, DailyDelivery } from '../../services/bytedcli-daily-store.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { BytedcliReportPeriodEditor } from './bytedcli-report-period-editor.js';
import { reportCron, reportPeriodLabel, type BytedcliReportPeriod } from '../../core/bytedcli-report-period.js';
import type { BytedcliReportAdmin } from '../../services/bytedcli-report-admins.js';

interface DailySummary extends Omit<BytedcliDailyReport, 'items'> { commands: number; deliveries: DailyDelivery[] }
interface DailySnapshot { settings: BytedcliDailySettings; revision: string; suggestedOwner?: string; reports: DailySummary[]; admins: BytedcliReportAdmin[]; adminsComplete: boolean }
interface DailyDetail { report: BytedcliDailyReport; deliveries: DailyDelivery[]; approvals: DailyApproval[] }
export function BytedcliDailyPanel({ bot, locale }: { bot: string; locale: string }) {
  const text = (zh: string, en: string) => locale === 'en' ? en : zh;
  const [snapshot, setSnapshot] = useState<DailySnapshot>(), [settings, setSettings] = useState<BytedcliDailySettings>();
  const [refresh, setRefresh] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [period, setPeriod] = useState<BytedcliReportPeriod>({ kind: 'recent-days', days: 1 }), [detail, setDetail] = useState<DailyDetail>();
  const currentBot = useRef(bot); currentBot.current = bot;
  const endpoint = `/api/bytedcli-daily?bot=${encodeURIComponent(bot.trim())}`;
  useEffect(() => {
    setSnapshot(undefined); setSettings(undefined); setDetail(undefined); setError(''); setNotice(''); setBusy(false);
    if (!bot.trim()) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetch(endpoint, { signal: controller.signal }).then(async response => {
        const body = await response.json();
        if (!response.ok || !body.settings || typeof body.settings.cron !== 'string' || !body.settings.period || !Array.isArray(body.reports) || !Array.isArray(body.admins)) throw new Error(body.error ?? 'unavailable');
        if (!controller.signal.aborted) { setSnapshot(body); setPeriod(body.settings.period); setSettings({ ...body.settings, ownerUnionId: body.settings.ownerUnionId || body.suggestedOwner || '' }); }
      }).catch(error => { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'unavailable'); });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [bot, refresh]);
  const request = async (url: string, method: string, body?: unknown) => {
    const response = await fetch(url, { method, headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json(); if (!response.ok) throw new Error(result.error ?? 'unavailable'); return result;
  };
  const run = async (work: () => Promise<void>) => {
    const target = bot; setBusy(true); setError(''); setNotice('');
    try { await work(); } catch (error) { if (currentBot.current === target) setError(error instanceof Error ? error.message : 'unavailable'); }
    finally { if (currentBot.current === target) setBusy(false); }
  };
  const save = () => run(async () => {
    const target = bot, saved = await request(endpoint, 'PUT', { settings, expectedRevision: snapshot!.revision });
    if (currentBot.current === target) { setSnapshot({ ...snapshot!, ...saved }); setSettings(saved.settings); setPeriod(saved.settings.period); setNotice(text('报告设置已保存。', 'Report settings saved.')); }
  });
  const generate = () => run(async () => {
    const target = bot;
    await request(`/api/bytedcli-daily/generate?bot=${encodeURIComponent(bot.trim())}`, 'POST', { period, expectedRevision: snapshot!.revision });
    if (currentBot.current === target) setNotice(text('已请求生成并投递，daemon 将在一分钟内处理；该期间的原卡片随后失效。', 'Queued for delivery within one minute. Previous cards for this period will expire.'));
  });
  const loadDetail = (id: string) => run(async () => {
    const target = bot, value = await request(`${endpoint}&report=${encodeURIComponent(id)}`, 'GET');
    if (currentBot.current === target) setDetail(value);
  });
  const exportDetail = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(detail, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = `bytedcli-report-${detail!.report.date}.json`; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const ownerEligible = !!snapshot?.admins.some(admin => admin.unionId === settings?.ownerUnionId);
  const ranges = (report: BytedcliDailyReport | DailySummary) => report.ranges ?? [{ start: report.date, end: report.date }];
  let nextRuns: Date[] = [];
  try { if (settings) nextRuns = reportCron(settings.cron, settings.timezone).job.nextRuns(3, new Date()); } catch { /* Invalid draft is shown without losing edits. */ }
  return <details className="bytedcli-daily-panel">
    <summary>{text('定时失败报告与 owner 审批', 'Scheduled failure reports and owner approval')}</summary>
    {!bot.trim() ? <p>{text('选择上方机器人后，可配置该 Bot 的日报和身份审批范围。', 'Select a Bot above to configure daily reports and approval scope.')}</p> : <>
      <p>{text('向指定 owner 私信失败命令和使用场景；勾选只修改本 Bot 的机器身份规则。', 'DM failed commands and scenarios to the owner. Approval changes this Bot’s machine identity rules.')}</p>
      <button type="button" disabled={busy} onClick={() => setRefresh(v => v + 1)}>{text('刷新报告', 'Refresh reports')}</button>
      {settings && snapshot ? <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="bytedcli-daily-fields">
          <label>{text('审批 owner（管理员）', 'Approval owner (administrator)')}<select value={settings.ownerUnionId} disabled={busy} onChange={event => setSettings({ ...settings, ownerUnionId: event.target.value })}>
            <option value="">{text('请选择管理员', 'Select an administrator')}</option>
            {settings.ownerUnionId && !ownerEligible ? <option value={settings.ownerUnionId} disabled>{settings.ownerUnionId} · {text('身份待核对', 'Needs verification')}</option> : null}
            {snapshot.admins.map(admin => <option key={admin.unionId} value={admin.unionId}>{admin.label === admin.unionId ? admin.unionId : `${admin.label} (${admin.unionId})`}</option>)}
          </select>{!snapshot.adminsComplete ? <small>{text('部分管理员身份尚未验证，请等待机器人同步后刷新。', 'Some administrator identities are not verified. Refresh after the Bot synchronizes.')}</small> : null}</label>
          <label>{text('定时发送 cron', 'Delivery cron')}<input value={settings.cron} disabled={busy} placeholder="0 9 * * *" onChange={event => setSettings({ ...settings, cron: event.target.value })} /></label>
          <label>{text('时区', 'Timezone')}<input value={settings.timezone} disabled={busy} onChange={event => setSettings({ ...settings, timezone: event.target.value })} /></label>
        </div>
        <p>{nextRuns.length ? `${text('下次发送', 'Next deliveries')}: ${nextRuns.map(date => date.toLocaleString(locale === 'en' ? 'en' : 'zh-CN', { timeZone: settings.timezone })).join(' / ')}`
          : text('请输入有效的五字段 cron 和时区。', 'Enter a valid five-field cron and timezone.')}</p>
        <BytedcliReportPeriodEditor value={settings.period} timezone={settings.timezone} disabled={busy} locale={locale}
          label={text('定时统计期间', 'Scheduled report period')} onChange={period => setSettings({ ...settings, period })} />
        <label className="bytedcli-daily-check"><input type="checkbox" checked={settings.enabled} disabled={busy} onChange={event => setSettings({ ...settings, enabled: event.target.checked })} />{text('启用定时报告及读取命令审批', 'Enable reports and read command approval')}</label>
        <label className="bytedcli-daily-check"><input type="checkbox" checked={settings.allowWrite} disabled={busy} onChange={event => setSettings({ ...settings, allowWrite: event.target.checked })} />{text('允许 owner 审批写入命令使用机器身份', 'Allow machine identity approval for write commands')}</label>
        <label className="bytedcli-daily-check"><input type="checkbox" checked={settings.allowUnknown} disabled={busy} onChange={event => setSettings({ ...settings, allowUnknown: event.target.checked })} />{text('允许 owner 审批效果未知的已声明命令', 'Allow approval of declared commands with unknown effects')}</label>
        <p>{text('仅混合身份模式支持命令登记；宿主明确限制仍然生效。统计期间按计划时点计算，结果未知单列。', 'Registration requires mixed identity mode and preserves host restrictions. Periods follow the planned time; unknown outcomes are separate.')}</p>
        <button type="submit" disabled={busy || settings.enabled && !ownerEligible}>{text('保存报告设置', 'Save report settings')}</button>
      </form> : null}
      {error ? <p role="alert">{error.includes('admin_required') ? text('请使用宿主管理员身份配置日报。', 'Host administrator access is required.')
        : error === 'settings_changed' ? text('设置已被修改，请刷新后重新核对。', 'Settings changed. Refresh and review again.')
          : text('读取或保存失败，请检查 owner、发送设置及报告日期后刷新重试。', 'Request failed. Check the owner, settings and report date, then retry.')} <small>{error}</small></p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {snapshot ? <>
        <div className="bytedcli-daily-generate"><BytedcliReportPeriodEditor value={period} timezone={snapshot.settings.timezone} disabled={busy} locale={locale}
          label={text('本次报告期间', 'Manual report period')} onChange={setPeriod} />
          <button type="button" disabled={busy || !snapshot.settings.enabled || !snapshot.admins.some(admin => admin.unionId === snapshot.settings.ownerUnionId)} onClick={() => void generate()}>{text('生成并投递', 'Generate and deliver')}</button></div>
        <div className="bytedcli-audit-table-wrap"><table><thead><tr><th>{text('统计期间', 'Period')}</th><th>{text('失败 / 结果未知', 'Failed / unknown')}</th><th>{text('投递状态', 'Delivery')}</th><th>{text('操作', 'Actions')}</th></tr></thead><tbody>
          {snapshot.reports.map(report => <tr key={report.id}><td>{reportPeriodLabel(ranges(report))}<small>{report.commands} {text('个命令组', 'command groups')}</small></td><td>{report.failures} / {report.unknown}</td>
            <td>{report.deliveries.length ? report.deliveries.map(d => <small key={d.page}>{d.page + 1}: {d.state === 'sent' ? text('已发送', 'Sent') : d.state === 'unknown' || d.state === 'sending' ? text('投递结果待核对', 'Delivery needs verification') : text('待发送', 'Pending')}{d.error ? ` · ${d.error}` : ''}</small>) : text('待发送', 'Pending')}</td>
            <td><button type="button" disabled={busy} onClick={() => void loadDetail(report.id)}>{text('查看明细', 'Details')}</button></td></tr>)}</tbody></table></div>
        {detail ? <section className="bytedcli-daily-detail"><h2>{reportPeriodLabel(ranges(detail.report))} {text('报告明细', 'Report details')}</h2>
          <button type="button" onClick={exportDetail}>{text('导出完整报告 JSON', 'Export full report JSON')}</button>
          {detail.approvals.map(a => <p key={a.id}>{a.state} · {a.selected.length} {text('项', 'items')}{a.error ? ` · ${a.error}` : ''}</p>)}
          {detail.report.items.map(item => <details key={item.id}><summary>{item.path.join(' ') || item.invocations[0]?.command.join(' ')} · {item.effect} · {item.count} {text('次失败', 'failures')}</summary>
            {item.blockedReason ? <p>{item.blockedReason}</p> : null}{item.invocations.map(v => <div key={v.id} className="bytedcli-daily-invocation"><code>{v.command.join(' ')}</code><p>{v.scenario}</p>
              <small>{v.errorCode ?? '—'} · {v.at} · {v.source}</small><a href={`#/sessions?session=${encodeURIComponent(v.sessionId)}`}>{v.sessionId}</a><small>{v.turnId} · {v.requestId}</small></div>)}</details>)}
        </section> : null}
      </> : null}
    </>}
  </details>;
}
