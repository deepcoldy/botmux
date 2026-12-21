import { hasReplyFooterSessionName, stripReplyFooterSessionName } from '../../services/reply-card-render.js';

/**
 * Outbound backstop for the reply-footer session name. A `botmux send`
 * process registers where its session lives (its chat and the message IDs
 * known to sit in its own chat or topic). Every card leaving through
 * sendMessage / replyMessage / updateMessage / sendUserMessage to anywhere
 * else has the name removed from its footer element, keeping the short ID.
 * Unregistered processes (the daemon serves many sessions) pass content
 * through unchanged; their cross-destination route is sendPrivateReply,
 * which strips on its own.
 */
interface ReplyFooterSessionHome { chatId: string; messageIds: Set<string> }
let home: ReplyFooterSessionHome | undefined;

export function setReplyFooterSessionHome(chatId: string, messageIds: Iterable<string | undefined>): void {
  home = { chatId, messageIds: new Set([...messageIds].filter((id): id is string => typeof id === 'string' && id.length > 0)) };
}

export function clearReplyFooterSessionHome(): void {
  home = undefined;
}

export type ReplyFooterDestination = { chatId: string } | { messageId: string } | { userOpenId: string };

function isHome(destination: ReplyFooterDestination): boolean {
  if (!home) return false;
  if ('chatId' in destination) return destination.chatId === home.chatId;
  if ('messageId' in destination) return home.messageIds.has(destination.messageId);
  return false;
}

export function guardReplyFooterSessionName(destination: ReplyFooterDestination, content: string, msgType: string): string {
  if (!home || msgType !== 'interactive' || !hasReplyFooterSessionName(content)) return content;
  return isHome(destination) ? content : stripReplyFooterSessionName(content);
}

/** A message created in the home chat (e.g. a deferred topic root) is home too. */
export function noteReplyFooterHomeMessage(chatId: string, messageId: string): void {
  if (home && chatId === home.chatId) home.messageIds.add(messageId);
}

/** A reply to a home message, or one the provider places in the home chat,
 *  lands in the session's own topic: a later PATCH of it (unified reply card)
 *  keeps the name. */
export function noteReplyFooterHomeReply(targetMessageId: string, replyId: string, providerChatId?: string): void {
  if (!home) return;
  if (home.messageIds.has(targetMessageId) || (providerChatId !== undefined && providerChatId === home.chatId)) {
    home.messageIds.add(replyId);
  }
}
