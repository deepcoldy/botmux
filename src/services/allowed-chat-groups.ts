import type { BotState } from '../bot-registry.js';
import { hasConfiguredGroupFreeTalk } from '../core/group-chat-policy.js';
import { hasOwnerEntry } from '../setup/bot-config-editor.js';
import { logger } from '../utils/logger.js';

/**
 * allowedChatGroups 现在是"talk-open 的 chat_id 列表"（见 event-dispatcher.canTalk）：
 * 当前消息来自其中之一即放行 canTalk，成员关系隐含在"能在该 chat 发言"里，
 * 因此不再启动时解析群成员、不存快照（退群者发不了言自动失权、新人进群即生效）。
 *
 * 这里只做一次配置校验：配了群授权（或群聊自由对话）却没 owner 时告警 —— 群成员能对话，
 * 但 operate 对所有人关闭（含 owner）。setup 已拦交互式配置，这里兜底手动改 bots.json 的情况。
 */
export function checkAllowedChatGroupsConfig(bot: BotState): void {
  const chatIds = bot.config.allowedChatGroups ?? [];
  const hasFreeTalk = hasConfiguredGroupFreeTalk(bot.config);
  if (chatIds.length === 0 && !hasFreeTalk) return;
  if (!hasOwnerEntry(bot.config.allowedUsers)) {
    logger.warn(
      `[${bot.config.larkAppId}] allowedChatGroups / groupChatPolicy 已配置但 allowedUsers 无 owner（完整邮箱或 open_id）: ` +
      `群成员可对话，但 /restart、/close、/grant 等敏感操作将对所有人不可用。请在 allowedUsers 配置至少一个 owner。`,
    );
  }
}
