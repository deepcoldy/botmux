import { useEffect, useRef, useState } from 'react';
import type { BytedcliDailyReport, BytedcliDailySettings } from '../../core/bytedcli-daily-report.js';
import type { DailyApproval, DailyDelivery } from '../../services/bytedcli-daily-store.js';
import { controlCsrfHeaders } from './control-csrf.js';

interface DailySummary extends Omit<BytedcliDailyReport, 'items'> { commands: number; deliveries: DailyDelivery[] }
interface DailySnapshot { settings: BytedcliDailySettings; revision: string; suggestedOwner?: string; reports: DailySummary[] }
interface DailyDetail { report: BytedcliDailyReport; deliveries: DailyDelivery[]; approvals: DailyApproval[] }
export function BytedcliDailyPanel({ bot, locale }: { bot: string; locale: string }) {
  const text = (zh: string, en: string) => locale === 'en' ? en : zh;
  const [snapshot, setSnapshot] = useState<DailySnapshot>(), [settings, setSettings] = useState<BytedcliDailySettings>();
  const [refresh, setRefresh] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [date, setDate] = useState(() => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)), [detail, setDetail] = useState<DailyDetail>();
  const currentBot = useRef(bot); currentBot.current = bot;
  const endpoint = `/api/bytedcli-daily?bot=${encodeURIComponent(bot.trim())}`;
  useEffect(() => {
    setSnapshot(undefined); setSettings(undefined); setDetail(undefined); setError(''); setNotice(''); setBusy(false);
    if (!bot.trim()) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetch(endpoint, { signal: controller.signal }).then(async response => {
        const body = await response.json();
        if (!response.ok || !body.settings || !Array.isArray(body.reports)) throw new Error(body.error ?? 'unavailable');
        if (!controller.signal.aborted) { setSnapshot(body); setSettings({ ...body.settings, ownerUnionId: body.settings.ownerUnionId || body.suggestedOwner || '' }); }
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
    if (currentBot.current === target) { setSnapshot({ ...snapshot!, ...saved }); setSettings(saved.settings); setNotice(text('日报设置已保存。', 'Daily report settings saved.')); }
  });
  const generate = () => run(async () => {
    const target = bot;
    await request(`/api/bytedcli-daily/generate?bot=${encodeURIComponent(bot.trim())}`, 'POST', { date, expectedRevision: snapshot!.revision });
    if (currentBot.current === target) setNotice(text('已请求重新生成并投递，daemon 将在一分钟内处理；原卡片随后失效。', 'Queued for delivery within one minute. Previous cards will expire.'));
  });
  const loadDetail = (id: string) => run(async () => {
    const target = bot, value = await request(`${endpoint}&report=${encodeURIComponent(id)}`, 'GET');
    if (currentBot.current === target) setDetail(value);
  });
  const exportDetail = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(detail, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = `bytedcli-daily-${detail!.report.date}.json`; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <details className="bytedcli-daily-panel">
    <summary>{text('每日失败报告与 owner 审批', 'Daily failure reports and owner approval')}</summary>
    {!bot.trim() ? <p>{text('填写上方机器人 App ID 后，可配置该 Bot 的日报和身份审批范围。', 'Enter a Bot App ID above to configure daily reports and approval scope.')}</p> : <>
      <p>{text('向指定 owner 私信失败命令和使用场景；勾选只修改本 Bot 的机器身份规则。', 'DM failed commands and scenarios to the owner. Approval changes this Bot’s machine identity rules.')}</p>
      <button type="button" disabled={busy} onClick={() => setRefresh(v => v + 1)}>{text('刷新日报', 'Refresh reports')}</button>
      {settings && snapshot ? <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="bytedcli-daily-fields">
          <label>{text('审批 owner（union ID）', 'Approval owner (union ID)')}<input value={settings.ownerUnionId} disabled={busy} placeholder="on_…" onChange={event => setSettings({ ...settings, ownerUnionId: event.target.value.trim() })} /></label>
          <label>{text('每天发送时间', 'Daily delivery time')}<input type="time" value={settings.time} disabled={busy} onChange={event => setSettings({ ...settings, time: event.target.value })} /></label>
          <label>{text('时区', 'Timezone')}<input value={settings.timezone} disabled={busy} onChange={event => setSettings({ ...settings, timezone: event.target.value })} /></label>
        </div>
        <label className="bytedcli-daily-check"><input type="checkbox" checked={settings.enabled} disabled={busy} onChange={event => setSettings({ ...settings, enabled: event.target.checked })} />{text('启用日报及读取命令审批', 'Enable reports and read command approval')}</label>
        <label className="bytedcli-daily-check"><input type="checkbox" checked={settings.allowWrite} disabled={busy} onChange={event => setSettings({ ...settings, allowWrite: event.target.checked })} />{text('允许 owner 审批写入命令使用机器身份', 'Allow machine identity approval for write commands')}</label>
        <label className="bytedcli-daily-check"><input type="checkbox" checked={settings.allowUnknown} disabled={busy} onChange={event => setSettings({ ...settings, allowUnknown: event.target.checked })} />{text('允许 owner 审批效果未知的已声明命令', 'Allow approval of declared commands with unknown effects')}</label>
        <p>{text('仅混合身份模式支持命令登记；宿主明确限制仍然生效。默认统计前一天，结果未知单列。', 'Registration requires mixed identity mode and preserves host restrictions. Reports separate unknown outcomes.')}</p>
        <button type="submit" disabled={busy}>{text('保存日报设置', 'Save report settings')}</button>
      </form> : null}
      {error ? <p role="alert">{error.includes('admin_required') ? text('请使用宿主管理员身份配置日报。', 'Host administrator access is required.')
        : error === 'settings_changed' ? text('设置已被修改，请刷新后重新核对。', 'Settings changed. Refresh and review again.')
          : text('读取或保存失败，请检查 owner、发送设置及报告日期后刷新重试。', 'Request failed. Check the owner, settings and report date, then retry.')} <small>{error}</small></p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {snapshot ? <>
        <div className="bytedcli-daily-generate"><label>{text('报告日期', 'Report date')}<input type="date" value={date} disabled={busy} onChange={event => setDate(event.target.value)} /></label>
          <button type="button" disabled={busy || !snapshot.settings.enabled} onClick={() => void generate()}>{text('重新生成并投递', 'Regenerate and deliver')}</button></div>
        <div className="bytedcli-audit-table-wrap"><table><thead><tr><th>{text('日期', 'Date')}</th><th>{text('失败 / 结果未知', 'Failed / unknown')}</th><th>{text('投递状态', 'Delivery')}</th><th>{text('操作', 'Actions')}</th></tr></thead><tbody>
          {snapshot.reports.map(report => <tr key={report.id}><td>{report.date}<small>{report.commands} {text('个命令组', 'command groups')}</small></td><td>{report.failures} / {report.unknown}</td>
            <td>{report.deliveries.length ? report.deliveries.map(d => <small key={d.page}>{d.page + 1}: {d.state === 'sent' ? text('已发送', 'Sent') : d.state === 'unknown' || d.state === 'sending' ? text('投递结果待核对', 'Delivery needs verification') : text('待发送', 'Pending')}{d.error ? ` · ${d.error}` : ''}</small>) : text('待发送', 'Pending')}</td>
            <td><button type="button" disabled={busy} onClick={() => void loadDetail(report.id)}>{text('查看明细', 'Details')}</button></td></tr>)}</tbody></table></div>
        {detail ? <section className="bytedcli-daily-detail"><h2>{detail.report.date} {text('报告明细', 'Report details')}</h2>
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
