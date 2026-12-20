import { canOperate, extractMessageTextForRouting } from './event-dispatcher.js';
import { stripLeadingMentions } from './message-parser.js';
import { replyMessage } from './client.js';
import {
  isPersonalSubstituteOwnerSender,
  resolveEffectiveSubstituteMode,
} from '../../core/personal-substitute-runtime.js';
import { setPersonalSubstituteChatPaused } from '../../services/personal-substitute-state-store.js';
import { localeForBot, t } from '../../i18n/index.js';
import { logger } from '../../utils/logger.js';

/** Custom per-chat pause/resume commands. They are deliberately outside the
 * built-in slash schema; config validation reserves collisions up front. */
export async function tryHandlePersonalSubstituteCommand(
  larkAppId: string,
  data: any,
  senderOpenId: string | undefined,
): Promise<boolean> {
  const mode = resolveEffectiveSubstituteMode(larkAppId);
  const config = mode?.personalSubstitute;
  if (!config || (!config.pauseCommand && !config.resumeCommand)) return false;
  const message = data?.message ?? data;
  const raw = extractMessageTextForRouting(message);
  if (!raw) return false;
  const text = stripLeadingMentions(raw.trim(), message?.mentions ?? []).trim();
  const pause = config.pauseCommand && text.toLowerCase() === config.pauseCommand.toLowerCase();
  const resume = config.resumeCommand && text.toLowerCase() === config.resumeCommand.toLowerCase();
  if (!pause && !resume) return false;

  const chatId: string | undefined = message.chat_id;
  const messageId: string | undefined = message.message_id;
  const loc = localeForBot(larkAppId);
  const reply = (key: string) => messageId
    ? replyMessage(larkAppId, messageId, t(key, undefined, loc), 'text', false)
      .catch(error => logger.warn(`[personal-substitute] command reply failed: ${error?.message ?? error}`))
    : Promise.resolve();
  if (!chatId) return true;
  if (mode.excludedChats?.includes(chatId)) {
    await reply('cmd.substitute.blocked');
    return true;
  }
  const sender = {
    openId: senderOpenId ?? data?.sender?.sender_id?.open_id,
    userId: data?.sender?.sender_id?.user_id,
    unionId: data?.sender?.sender_id?.union_id,
    senderType: data?.sender?.sender_type,
  };
  // The configured person is the only authority for this owner-identity pause.
  // canOperate is an additional defense for legacy configs whose target was not
  // a Bot administrator; it never lets a different administrator pause for them.
  if (!isPersonalSubstituteOwnerSender(mode, sender)
      || !canOperate(larkAppId, chatId, senderOpenId)) {
    await reply('cmd.personalSubstitute.owner_only');
    return true;
  }
  setPersonalSubstituteChatPaused(larkAppId, chatId, pause === true);
  await reply(pause ? 'cmd.personalSubstitute.paused' : 'cmd.personalSubstitute.resumed');
  return true;
}
