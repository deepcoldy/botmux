import { effectiveBotDisplayName, getBot } from '../bot-registry.js';
import { localeForBot, t } from '../i18n/index.js';
import { buildGroupJoinStatusCard } from '../im/lark/card-builder.js';
import { replyMessage, sendMessage, updateMessage } from '../im/lark/client.js';
import { updateSession } from '../services/session-store.js';
import { logger } from '../utils/logger.js';
import { privateReplyEnabled } from './private-reply.js';
import type { DaemonSession } from './types.js';
import type { Session } from '../types.js';

export function isGroupJoinStatusTurn(
  ds: Pick<DaemonSession, 'session' | 'groupJoinStatusCard' | 'currentTurnId' | 'pendingTurnId' | 'lastTurnTerminalTurnId'>,
  turnId = ds.currentTurnId ?? ds.pendingTurnId ?? ds.lastTurnTerminalTurnId
    ?? ds.groupJoinStatusCard?.turnId ?? ds.session.pendingGroupJoinStatusCard?.turnId,
): boolean {
  return turnId !== undefined
    && (ds.groupJoinStatusCard?.turnId ?? ds.session.pendingGroupJoinStatusCard?.turnId) === turnId;
}

export function renderGroupJoinStatus(
  ds: DaemonSession, status: Exclude<Parameters<typeof buildGroupJoinStatusCard>[1], 'working'>,
): string {
  const locale = localeForBot(ds.larkAppId);
  const bot = getBot(ds.larkAppId);
  const name = effectiveBotDisplayName(bot, t('card.group_join.assistant', undefined, locale));
  const receipt = ds.session.pendingGroupJoinStatusCard;
  return buildGroupJoinStatusCard(name, status, locale, receipt ? receipt.customBody : bot.config.groupJoinStatusCardBody);
}

function saveGroupJoinStatusReceipt(ds: DaemonSession, receipt: Session['pendingGroupJoinStatusCard']): void {
  ds.session.pendingGroupJoinStatusCard = receipt;
  try {
    updateSession(ds.session);
  } catch (error) {
    logger.warn(`[auto-start:入群] status card receipt write failed: ${String(error)}`);
  }
}

export function forgetGroupJoinStatusReceipt(ds: DaemonSession, messageId: string): void {
  if (ds.session.pendingGroupJoinStatusCard?.messageId === messageId) saveGroupJoinStatusReceipt(ds, undefined);
}

export function publishGroupJoinStatus(ds: DaemonSession, turnId: string | undefined): void {
  const card = ds.groupJoinStatusCard;
  if (!turnId || !card || card.turnId !== turnId || card.delivery || card.settled || privateReplyEnabled(ds.session)) return;
  const bot = getBot(ds.larkAppId);
  const customBody = bot.config.groupJoinStatusCardBody;
  const locale = localeForBot(ds.larkAppId);
  const botName = effectiveBotDisplayName(bot, t('card.group_join.assistant', undefined, locale));
  const content = buildGroupJoinStatusCard(botName, 'working', locale, customBody);
  const delivery = turnId.startsWith('om_')
    ? replyMessage(ds.larkAppId, turnId, content, 'interactive', true)
    : sendMessage(ds.larkAppId, ds.chatId, content, 'interactive');
  card.delivery = delivery.then(messageId => {
    if (messageId && ds.session.status === 'active') {
      saveGroupJoinStatusReceipt(ds, { turnId, messageId, ...(customBody ? { customBody } : {}) });
    }
    return messageId;
  }).catch(error => {
    logger.warn(`[auto-start:入群] status card send failed: ${String(error)}`);
    return undefined;
  });
}

export function settleGroupJoinStatusForTerminal(
  ds: DaemonSession,
  turnId: string | undefined,
  terminalStatus: string | undefined,
  workerGeneration: number | undefined,
): void {
  // A stale generation's terminal must not downgrade a newer worker's card.
  if (ds.session.workerGeneration !== workerGeneration) return;
  void settleGroupJoinStatus(ds, turnId, terminalStatus === 'completed' ? 'completed' : 'incomplete');
}

export async function settleGroupJoinStatus(
  ds: DaemonSession,
  turnId: string | undefined,
  status: 'completed' | 'incomplete',
): Promise<void> {
  const card = ds.groupJoinStatusCard;
  if (!turnId || privateReplyEnabled(ds.session)) return;
  if (card) {
    if (!card.delivery || card.turnId !== turnId || card.settled) return;
    card.settled = true;
  } else {
    if (ds.session.pendingGroupJoinStatusCard?.turnId !== turnId) return;
    ds.groupJoinStatusCard = { turnId, settled: true };
  }
  try {
    const messageId = card ? await card.delivery : ds.session.pendingGroupJoinStatusCard?.messageId;
    if (!messageId) return;
    const receipt = ds.session.pendingGroupJoinStatusCard;
    if (receipt?.messageId === messageId && receipt.outcome !== status) {
      saveGroupJoinStatusReceipt(ds, { ...receipt, outcome: status });
    }
    await updateMessage(ds.larkAppId, messageId, renderGroupJoinStatus(ds, status));
    forgetGroupJoinStatusReceipt(ds, messageId);
  } catch (error) {
    logger.warn(`[auto-start:入群] status card update failed: ${String(error)}`);
  }
}
