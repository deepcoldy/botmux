import { safeDailyText, dailyReportRanges, type BytedcliDailyReport, type DailyReportItem } from '../../core/bytedcli-daily-report.js';
import { reportPeriodLabel } from '../../core/bytedcli-report-period.js';
import type { DailyApproval } from '../../services/bytedcli-daily-store.js';
import type { BytedcliReportFilters } from '../../core/bytedcli-report-filters.js';

export const BYTEDCLI_DAILY_ACTION_PREFIX = 'bytedcli_daily_';
const PAGE_SIZE = 6;
const plain = (content: string) => ({ tag: 'plain_text', content });
const md = (content: string) => ({ tag: 'markdown', content });
const escaped = (value: string, max = 300) => safeDailyText(value, max).replace(/</g, '‹').replace(/>/g, '›').replace(/([`*_\[\]\\])/g, '\\$1');
const categories: Record<string, string> = { personal_auth: '执行人授权', declaration: '命令声明', permission: '权限不足', parameters: '参数错误', transient: '网络/等待/上游异常', blocked: '策略或运行条件阻断', unknown: '原因待核对' };
const identities: Record<string, string> = { machine: '机器身份', actor: '用户身份', none: '未使用身份' };
const reasons: Record<string, string> = { mixed_mode_required: '当前调用模式不支持命令身份登记', already_machine: '已经使用或配置机器身份，请检查上游权限',
  identity_already_used: '已使用用户身份，不支持此处登记', confirmed_failure_required: '仅未使用身份的失败调用支持登记',
  declaration_required: '请先在命令配置中补充完整路径、参数和效果声明', effect_not_authorized: '管理员未开放此效果的审批', control_command: '此命令不支持 owner 登记',
  host_restriction: '宿主明确限制，需管理员处理', operation_disabled: '命令已禁用', declaration_identity_conflict: '已有交叠路径身份限制，需在命令配置中核对', ignored: '已忽略，暂不提醒' };
export function dailyReportPages(report: BytedcliDailyReport): number { return Math.max(1, Math.ceil(report.items.length / PAGE_SIZE)); }
export function dailyReportNotificationCount(report: BytedcliDailyReport): number { return report.deliveryMode === 'single-card' ? 1 : dailyReportPages(report); }
export function dailyReportPageItems(report: BytedcliDailyReport, page: number): DailyReportItem[] { return report.items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE); }
function value(report: BytedcliDailyReport, page: number, action: string, extra: Record<string, string> = {}) {
  return { action: BYTEDCLI_DAILY_ACTION_PREFIX + action, report: report.id, revision: report.revision, nonce: report.nonce, page: String(page), ...extra };
}
function button(report: BytedcliDailyReport, page: number, action: string, text: string, extra: Record<string, string> = {}, submit = false) {
  const suffix = extra.item ? `_${report.items.findIndex(item => item.id === extra.item)}` : extra.target ? `_${extra.target}` : '';
  return { tag: 'button', name: `daily_${action}${suffix}`, text: plain(text), type: action === 'apply' ? 'primary_filled' : 'default',
    ...(submit ? { form_action_type: 'submit' } : {}), behaviors: [{ type: 'callback', value: value(report, page, action, extra) }] };
}
export function dailyItemApprovable(item: DailyReportItem): boolean {
  return item.identity === 'none' && (item.result === undefined || item.result === 'failure') && !!item.change
    && item.invocations.length > 0 && item.invocations.every(v => v.identity === 'none' && (v.result === undefined || v.result === 'failure'));
}
export function dailyReportFilterLabel(filters?: BytedcliReportFilters): string {
  if (filters === undefined) return '全部身份 · 失败命令';
  const identities = { machine: '机器身份', user: '用户身份', none: '未使用身份' }, results = { success: '成功', failure: '失败', unknown: '结果未知' };
  return `${filters.session ? `会话 ${filters.session} · ` : ''}${filters.identity ? identities[filters.identity] : '全部身份'} · ${filters.result ? results[filters.result] : '全部结果'}`;
}
function card(elements: Record<string, unknown>[], report: BytedcliDailyReport) {
  return { schema: '2.0', config: { wide_screen_mode: true }, header: { title: plain(report.filters === undefined ? 'bytedcli 失败报告与身份审批' : 'bytedcli 调用报告与身份审批'), template: 'blue' }, body: { elements } };
}
export function buildBytedcliDailyOverviewCard(report: BytedcliDailyReport, approvals: readonly DailyApproval[] = []) {
  const itemIds = new Set(report.items.map(item => item.id));
  const processed = new Set(approvals.filter(approval => approval.state === 'applied' || approval.state === 'ignored').flatMap(approval => approval.selected).filter(id => itemIds.has(id)));
  const elements: Record<string, unknown>[] = [md(`${escaped(reportPeriodLabel(dailyReportRanges(report)), 800)} · ${escaped(report.timezone)}\n`
    + `失败 **${report.failures}** 次，结果未知 **${report.unknown}** 次，成功 ${report.successes} 次。\n`
    + `**${report.items.length} 个命令组** · 可登记 ${report.items.filter(dailyItemApprovable).length} 组 · 已处理 ${processed.size} 组\n筛选：${escaped(dailyReportFilterLabel(report.filters), 400)}\nBot：${escaped(report.botAppId)}`)];
  if (report.items.length) {
    elements.push(md('**调用较多的命令**\n' + report.items.slice(0, PAGE_SIZE).map(item => `${escaped(item.path.join(' ') || item.invocations[0]?.command.join(' ') || '未识别命令', 180)} · ${item.count} 次`).join('\n')));
    elements.push(md('点击下方按钮查看全部命令和使用场景；仅未使用身份的失败调用可登记到机器身份。历史调用不会自动重跑。'),
      button(report, 0, 'page', '查看命令', { target: '0' }));
  } else elements.push(md('统计期间没有匹配的调用明细。结果未知需要核对上游状态。'));
  return card(elements, report);
}
export function buildBytedcliDailyCard(report: BytedcliDailyReport, page: number, approvals: readonly DailyApproval[] = [], detail?: { item: string; offset: number }) {
  const selected = new Map(approvals.filter(a => a.state === 'applied' || a.state === 'ignored').flatMap(a => a.selected.map(id => [id, a.state] as const)));
  const elements: Record<string, unknown>[] = [md(`${escaped(reportPeriodLabel(dailyReportRanges(report)), 800)} · ${escaped(report.timezone)}\n失败 **${report.failures}** 次，结果未知 **${report.unknown}** 次，成功 ${report.successes} 次。\nBot：${escaped(report.botAppId)} · 第 ${page + 1}/${dailyReportPages(report)} 页`),
    md(`筛选：${escaped(dailyReportFilterLabel(report.filters), 400)}\n仅未使用身份的失败调用支持勾选登记，提交将修改本 Bot 的后续执行身份。历史调用不会自动重跑。`)];
  if (detail) {
    const item = report.items.find(i => i.id === detail.item);
    if (!item) throw new Error('invalid_daily_candidate');
    elements.push(md(`**${escaped(item.path.join(' ') || '未识别命令')}** · ${item.count} 次调用`));
    for (const invocation of item.invocations.slice(detail.offset, detail.offset + 4)) {
      elements.push(md(`${escaped(invocation.command.join(' '), 900)}\n场景：${escaped(invocation.scenario)}\n${escaped(invocation.source ?? '场景来源不足')}\n${escaped(invocation.errorCode ?? '未知错误')} · exit=${invocation.exitCode ?? '—'} · ${escaped(invocation.at)}\n会话 ${escaped(invocation.sessionId)} · 轮次 ${escaped(invocation.turnId ?? '—')} · request ${escaped(invocation.requestId)}`));
    }
    elements.push(button(report, page, 'summary', '返回命令列表'));
    if (detail.offset + 4 < item.invocations.length) elements.push(button(report, page, 'detail', '下一组明细', { item: item.id, offset: String(detail.offset + 4) }));
  } else {
    const fields: Record<string, unknown>[] = [];
    for (const item of dailyReportPageItems(report, page)) {
      const settled = selected.get(item.id), example = item.invocations[0];
      const content = `**${escaped(item.path.join(' ') || example.command.join(' '), 180)}** · ${item.effect} · ${item.count} 次 / ${item.sessions} 个会话\n`
          + `${item.result === 'success' ? '调用完成' : item.result === 'unknown' ? '调用结果待核对' : categories[item.category]} · ${escaped(identities[item.identity] ?? item.identity)}\n场景：${escaped(example.scenario)}\n`
          + `结果：${item.result === 'success' ? '成功' : item.result === 'unknown' ? '结果未知' : '失败'}\n`
          + (settled === 'applied' ? '已登记' : settled === 'ignored' ? '已忽略' : dailyItemApprovable(item) ? '可登记：未使用身份 → 机器身份' : reasons[item.blockedReason ?? ''] ?? '需核对声明');
      fields.push(dailyItemApprovable(item) && !settled ? { tag: 'checker', name: `c_${item.id}`, checked: false, overall_checkable: true,
        text: { tag: 'lark_md', content } } : md(content));
      fields.push(button(report, page, 'detail', `查看 ${safeDailyText(item.path.join(' ') || '命令', 60)} 的全部明细`, { item: item.id, offset: '0' }));
    }
    if (fields.some(field => field.tag === 'checker')) elements.push({ tag: 'form', name: 'daily_commands', elements: [...fields,
      button(report, page, 'apply', '登记勾选项到机器身份', {}, true), button(report, page, 'ignore', '忽略勾选项 7 天', {}, true)] });
    else if (fields.length) elements.push(...fields);
    else elements.push(md('统计期间没有匹配的调用明细。'));
  }
  if (report.deliveryMode === 'single-card') {
    if (!detail) {
      elements.push(md('仅提交当前页的勾选项；翻页会清空未提交的选择。'));
      if (page > 0) elements.push(button(report, page, 'page', '上一页', { target: String(page - 1) }));
      if (page + 1 < dailyReportPages(report)) elements.push(button(report, page, 'page', '下一页', { target: String(page + 1) }));
    }
    elements.push(button(report, page, 'overview', '返回报告汇总'));
  }
  return card(elements, report);
}
/** Reject unknown fields and malformed checkbox shapes instead of treating them as approval. */
export function parseDailySelections(raw: unknown, items: readonly DailyReportItem[]): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_daily_selection');
  const names = new Map(items.map(item => [`c_${item.id}`, item.id])), selected: string[] = [];
  for (const [name, value] of Object.entries(raw)) {
    const id = names.get(name);
    if (!id || !items.some(item => item.id === id && dailyItemApprovable(item))) throw new Error('invalid_daily_selection');
    const checked = value && typeof value === 'object' && !Array.isArray(value) ? (value as { checked?: unknown }).checked : value;
    if (![true, false, 'true', 'false', 1, 0].includes(checked as never)) throw new Error('invalid_daily_selection');
    if (checked === true || checked === 'true' || checked === 1) selected.push(id);
  }
  if (!selected.length) throw new Error('empty_daily_selection');
  return selected.sort();
}
