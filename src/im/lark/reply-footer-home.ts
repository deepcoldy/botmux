import { hasReplyFooterSessionName, replyFooterShortSessionId, stripReplyFooterSessionName } from '../../services/reply-card-render.js';

/**
 * Outbound backstop for the reply-footer session name. A `botmux send`
 * process registers where its session lives (its chat and the message IDs
 * known to sit in its own chat or topic). Every card leaving through
 * sendMessage / replyMessage / updateMessage / sendUserMessage to anywhere
 * else has the name in its footer element replaced by the session's short ID.
 * Unregistered processes (the daemon serves many sessions) pass content
 * through unchanged; their cross-destination route is sendPrivateReply,
 * which strips on its own.
 */
interface ReplyFooterSessionHome { chatId: string; messageIds: Set<string>; shortSessionId?: string }
let home: ReplyFooterSessionHome | undefined;

export function setReplyFooterSessionHome(chatId: string, messageIds: Iterable<string | undefined>, sessionId?: string): void {
  home = { chatId, messageIds: new Set([...messageIds].filter((id): id is string => typeof id === 'string' && id.length > 0)),
    shortSessionId: replyFooterShortSessionId(sessionId) };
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
  return isHome(destination) ? content : stripReplyFooterSessionName(content, home.shortSessionId);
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
  sessionId?: string;
  messageId?: string;
  /** Prepared daemon anchor root. Deliberately NOT trusted for thread-scope
   *  home proof: it stays the home anchor even when the create was detoured. */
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
 * session's own chat (chat scope) or its own thread root (thread scope). For
 * thread scope the provider-proven `deliveredTarget` is required: the prepared
 * `rootId` is only the daemon anchor and cannot prove where an already-created
 * message lives. Records persisted before `deliveredTarget` was introduced can
 * have the home rootId alongside a detoured cross-topic messageId, so trusting
 * rootId would re-leak the name on the next PATCH. Missing proof → rejected so
 * the outbound guard strips the name (fail closed); a same-thread legacy card
 * then simply shows the short ID until a live provider lookup proves its root.
 */
export function replyCardRecordBelongsToHome(
  record: ReplyFooterCardRecord | undefined | null,
  anchor: ReplyFooterHomeAnchor,
): boolean {
  if (!record || typeof record.chatId !== 'string' || record.chatId !== anchor.chatId) return false;
  const target = record.deliveredTarget;
  // Every scope needs actual delivery evidence. Prepared rootId/chatId alone
  // cannot prove where an existing card was created.
  if (!target) return false;
  if (anchor.scope === 'chat') {
    // A chat-scope session may still be redirected into a topic, including a
    // followed thread in another chat. Plain targets carry their own chat;
    // thread/quote require the chat observed in the provider receipt.
    return target.chatId === anchor.chatId;
  }
  if (target.mode !== 'thread') return false;
  if (target.chatId !== undefined && target.chatId !== anchor.chatId) return false;
  return !!anchor.rootMessageId && typeof target.rootMessageId === 'string'
    && target.rootMessageId === anchor.rootMessageId;
}

export type ReplyFooterDeliveryTarget = NonNullable<ReplyFooterCardRecord['deliveredTarget']>;

/** Shared by every daemon publisher. Existing messages always require their
 * persisted delivery proof; only a first create may use a target snapshot. */
export function stripReplyFooterSessionNameForRecord(
  record: ReplyFooterCardRecord | undefined,
  anchor: ReplyFooterHomeAnchor,
  body: string,
  createTarget?: ReplyFooterDeliveryTarget,
): string {
  const candidate = record?.messageId
    ? record
    : { ...record, ...(createTarget ? { deliveredTarget: createTarget } : {}) };
  return replyCardRecordBelongsToHome(candidate, anchor)
    ? body : stripReplyFooterSessionName(body, replyFooterShortSessionId(record?.sessionId));
}

/** Restore a record's scope/root from its session row when one is available.
 * Missing session evidence deliberately degrades to thread/unknown. */
export function replyFooterHomeAnchorForRecord(
  record: ReplyFooterCardRecord,
  session?: { scope?: string; rootMessageId?: string },
): ReplyFooterHomeAnchor {
  return { chatId: record.chatId ?? '', scope: session?.scope,
    rootMessageId: session?.rootMessageId ?? record.rootId };
}
