import type { CardActionData } from './card-handler.js';

/** Old messages keep a harmless callback response after owner approvals are retired. */
export async function handleBytedcliDailyCardAction(_data: CardActionData, _legacyRuntime?: unknown) {
  return {toast:{type:'warning',content:'定时报告与审批已停用，请在 Dashboard 查询报告并注册命令。'}};
}
