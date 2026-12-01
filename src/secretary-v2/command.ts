/**
 * `/secretary on|off|status`：会话外、路由前处理（与 /mention-mode 同形），不创建会话。
 * 只在和秘书 Bot 的私聊里、由真人主人本人发送才生效（SPEC r6 §2.1）。
 */

import { replyMessage } from '../im/lark/client.js';
import { extractMessageTextForRouting, isBotMentioned } from '../im/lark/event-dispatcher.js';
import { stripLeadingMentions } from '../im/lark/message-parser.js';
import { logger } from '../utils/logger.js';
import { createSecretaryV2Deps, secretaryFactsForInbound } from './daemon-wiring.js';
import { clearEscalationsOnOwnerMessage, handleSecretaryBindingCommand } from './host.js';

export const SECRETARY_COMMAND_RE = /^\/secretary(?:\s+(\S+))?\s*$/i;

export async function tryHandleSecretaryV2Command(
  larkAppId: string,
  message: any,
  sender: any,
  dataDir: string,
): Promise<boolean> {
  const rawText = extractMessageTextForRouting(message);
  if (!rawText) return false;
  const match = SECRETARY_COMMAND_RE.exec(stripLeadingMentions(rawText.trim(), message?.mentions ?? []));
  if (!match) return false;
  const senderOpenId: string | undefined = sender?.sender_id?.open_id;
  // 多 Bot 群里只有被明确 @ 的 Bot 处理；没 @ 本 Bot 的直接吞掉、不回复。
  if (message?.chat_type !== 'p2p' && !isBotMentioned(larkAppId, message, senderOpenId)) return true;
  const sub = (match[1] ?? 'status').toLowerCase();
  const reply = sub === 'on' || sub === 'off' || sub === 'status'
    ? handleSecretaryBindingCommand(createSecretaryV2Deps(larkAppId, dataDir), {
        action: sub,
        chatType: String(message?.chat_type ?? ''),
        chatId: String(message?.chat_id ?? ''),
        senderType: sender?.sender_type,
        senderOpenId,
        senderUnionId: sender?.sender_id?.union_id,
      })
    : '用法：/secretary on | off | status（只能在和我的私聊里由主人本人使用）';
  try {
    if (message?.message_id) await replyMessage(larkAppId, message.message_id, reply, 'text', false);
  } catch (error) {
    logger.warn(`[secretary-v2] command reply failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return true;
}

/**
 * 可信入站观察：主人本人的任何消息（含没 @ 秘书、随后被路由忽略的）都用来消对应层的升级。
 * 只读判断后才写盘，不唤醒模型、不改原生路由；任何异常都吞掉。
 */
export function observeSecretaryV2OwnerMessage(larkAppId: string, data: any, dataDir: string): void {
  try {
    const message = data?.message;
    const chatId = typeof message?.chat_id === 'string' ? message.chat_id : '';
    if (!chatId || data?.sender?.sender_type !== 'user') return;
    const createdMs = Number(message?.create_time);
    const cleared = clearEscalationsOnOwnerMessage(
      createSecretaryV2Deps(larkAppId, dataDir),
      secretaryFactsForInbound({ data, chatId, scope: 'chat', anchor: chatId }),
      // 补投的历史消息若早于这一轮等待开始，不算回复。
      Number.isFinite(createdMs) && createdMs > 0 ? createdMs : undefined,
    );
    if (cleared.length) logger.info(`[secretary-v2] escalation cleared by owner reply: ${cleared.join(',')}`);
  } catch (error) {
    logger.warn(`[secretary-v2] escalation clear failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
