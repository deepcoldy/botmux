import type { CardActionData } from './card-handler.js';
import type { BytedcliDailyRuntime, DailyCardSubmission } from '../../services/bytedcli-daily-runtime.js';

export async function handleBytedcliDailyCardAction(data: CardActionData, runtime?: BytedcliDailyRuntime) {
  const value = data.action?.value;
  const refused = (content: string) => ({ toast: { type: 'warning', content } });
  if (!runtime || !value || !data.operator?.open_id) return refused('报告未启用，或卡片已失效');
  const action = value.action?.slice('bytedcli_daily_'.length);
  if (!['apply', 'ignore', 'detail', 'summary', 'page', 'overview'].includes(action ?? '')) return refused('无法识别报告操作');
  try {
    const result = await runtime.submit({ action: action as DailyCardSubmission['action'], reportId: value.report,
      revision: value.revision, nonce: value.nonce, page: Number(value.page),
      messageId: data.context?.open_message_id ?? data.open_message_id ?? data.message_id ?? '', operatorOpenId: data.operator.open_id,
      formValue: data.action?.form_value, item: value.item, offset: value.offset === undefined ? undefined : Number(value.offset),
      targetPage: typeof value.target === 'string' && /^(?:0|[1-9]\d{0,6})$/.test(value.target) ? Number(value.target) : undefined });
    const state = result.approval?.state;
    return { card: { type: 'raw', data: result.card }, ...(state ? { toast: {
      type: state === 'applied' || state === 'ignored' ? 'success' : 'warning',
      content: state === 'applied' ? '已登记到本 Bot 的机器身份，后续调用生效' : state === 'ignored' ? '已忽略勾选项 7 天'
        : state === 'applying' ? '正在登记，请稍后重试查看结果' : '登记未完成，请在日报页面查看原因并重新生成',
    } } : {}) };
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    return refused(code === 'daily_owner_required' ? '仅指定 owner 可操作'
      : code === 'daily_owner_not_admin' ? 'owner 已不在当前机器人的管理员中，请重新配置'
        : code === 'daily_admin_unverified' ? '管理员身份尚未验证，请稍后刷新报告'
      : code === 'daily_busy' ? '报告正在处理，请稍后重试' : code === 'empty_daily_selection' ? '请先勾选具体命令'
        : code === 'candidate_not_authorized' ? '勾选项需要先补充声明，或未开放此效果的审批'
          : code === 'config_changed' ? '命令配置已变化，请重新生成报告后审阅' : '卡片已失效或操作失败，请刷新报告');
  }
}
