import type { DocSubscription } from '../services/doc-subs-store.js';
import { isValidGroupChatPolicyChatId } from './group-chat-policy.js';

export function normalizeDocCommentDefaultChatId(value: unknown): string | undefined {
  const chatId = typeof value === 'string' ? value.trim() : '';
  return isValidGroupChatPolicyChatId(chatId) ? chatId : undefined;
}

/** Legacy explicit chat bindings can also lack a sessionId. Only newly
 *  marked default watches follow the chat across session lifetimes. */
export function isDefaultChatWatch(sub: DocSubscription): boolean {
  return sub.routeKind === 'default-chat' && sub.managedBy === 'watch-comment' && !sub.sessionId && sub.scope === 'chat'
    && sub.sessionAnchor === sub.chatId && isValidGroupChatPolicyChatId(sub.chatId);
}
