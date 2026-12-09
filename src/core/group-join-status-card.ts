import { effectiveBotDisplayName, getBot } from '../bot-registry.js';
import { localeForBot, t } from '../i18n/index.js';
import { buildGroupJoinStatusCard } from '../im/lark/card-builder.js';
import { replyMessage, sendMessage, updateMessage } from '../im/lark/client.js';
import { logger } from '../utils/logger.js';
import { privateReplyEnabled } from './private-reply.js';
import { sessionHistoryLinkFor } from './session-history-link.js';
import type { DaemonSession } from './types.js';

export function isGroupJoinStatusTurn(
  ds: Pick<DaemonSession, 'groupJoinStatusCard' | 'currentTurnId' | 'pendingTurnId' | 'lastTurnTerminalTurnId'>,
  turnId = ds.currentTurnId ?? ds.pendingTurnId ?? ds.lastTurnTerminalTurnId ?? ds.groupJoinStatusCard?.turnId,
): boolean {
  return ds.groupJoinStatusCard !== undefined && ds.groupJoinStatusCard.turnId === turnId;
}

function renderStatus(ds: DaemonSession, status: Parameters<typeof buildGroupJoinStatusCard>[1]): string {
  const locale = localeForBot(ds.larkAppId);
  const bot = getBot(ds.larkAppId);
  const name = effectiveBotDisplayName(bot, t('card.group_join.assistant', undefined, locale));
  return buildGroupJoinStatusCard(name, status, locale, bot.config.groupJoinStatusCardBody, sessionHistoryLinkFor(ds));
}

export function publishGroupJoinStatus(ds: DaemonSession, turnId: string | undefined): void {
  const card = ds.groupJoinStatusCard;
  if (!turnId || !card || card.turnId !== turnId || card.delivery || card.settled || privateReplyEnabled(ds.session)) return;
  const content = renderStatus(ds, 'working');
  const delivery = turnId.startsWith('om_')
    ? replyMessage(ds.larkAppId, turnId, content, 'interactive', true)
    : sendMessage(ds.larkAppId, ds.chatId, content, 'interactive');
  card.delivery = delivery.catch(error => {
    logger.warn(`[auto-start:入群] status card send failed: ${String(error)}`);
    return undefined;
  });
}

export async function settleGroupJoinStatus(
  ds: DaemonSession,
  turnId: string | undefined,
  status: 'completed' | 'incomplete',
): Promise<void> {
  const card = ds.groupJoinStatusCard;
  if (!turnId || !card?.delivery || card.turnId !== turnId || card.settled) return;
  card.settled = true;
  try {
    const messageId = await card.delivery;
    if (messageId) await updateMessage(ds.larkAppId, messageId, renderStatus(ds, status));
  } catch (error) {
    logger.warn(`[auto-start:入群] status card update failed: ${String(error)}`);
  }
}
