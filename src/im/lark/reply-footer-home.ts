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

/** Minimal structural view of a persisted unified reply-card record. The real
 *  type lives in services/turn-reply-card.ts; kept structural to avoid a
 *  runtime import cycle. */
export interface ReplyFooterCardRecord {
  chatId?: string;
  /** Prepared anchor root; only a fallback for records without deliveredTarget. */
  rootId?: string;
  /** Provider-proven destination of the card's first create. */
  deliveredTarget?: { mode?: string; chatId?: string; rootMessageId?: string } | null;
}

export interface ReplyFooterHomeAnchor {
  chatId: string;
  /** Session scope: 'chat' has no topic boundary (whole chat is home). */
  scope?: string;
  /** Thread-scope session's own topic root message id. */
  rootMessageId?: string;
}

/**
 * A unified reply card survives across separate `botmux send` processes via the
 * reply-card store. An earlier process may have created it in a DIFFERENT topic
 * (e.g. `--reply-to` / `--into`); the next plain `final` then PATCHes that same
 * message and would re-introduce the session name unless the cross-process
 * home registration is topic-aware.
 *
 * Register the persisted card id as home only when its proven location is the
 * session's own chat (chat scope) or its own thread root (thread scope). The
 * provider-proven `deliveredTarget` wins over the prepared `rootId`, which can
 * stay bound to the home anchor even when the actual create was detoured.
 * Anything that cannot be proven to be the home thread is rejected so the
 * outbound guard strips the name (fail closed).
 */
export function replyCardRecordBelongsToHome(
  record: ReplyFooterCardRecord | undefined | null,
  anchor: ReplyFooterHomeAnchor,
): boolean {
  if (!record || typeof record.chatId !== 'string' || record.chatId !== anchor.chatId) return false;
  if (anchor.scope === 'chat') return true;
  const target = record.deliveredTarget
    ?? (record.rootId ? { mode: 'thread' as const, rootMessageId: record.rootId } : undefined);
  if (!target) return false;
  if (target.mode === 'thread') {
    return !!anchor.rootMessageId && typeof target.rootMessageId === 'string'
      && target.rootMessageId === anchor.rootMessageId;
  }
  // 'plain' is a top-level message and 'quote' is anchored to one message;
  // neither proves the card lives in the session's own thread from these fields.
  return false;
}
