import type { DocSubscription } from '../services/doc-subs-store.js';
import { isValidGroupChatPolicyChatId } from './group-chat-policy.js';

export function normalizeDocCommentDefaultChatId(value: unknown): string | undefined {
  const chatId = typeof value === 'string' ? value.trim() : '';
  return isValidGroupChatPolicyChatId(chatId) ? chatId : undefined;
}

/** A default group watch follows the chat across restarts, not a particular
 *  sessionId. Changing the bot default must not retarget an existing watch. */
export function isDefaultChatWatch(sub: DocSubscription): boolean {
  return sub.managedBy === 'watch-comment' && !sub.sessionId && sub.scope === 'chat'
    && sub.sessionAnchor === sub.chatId && isValidGroupChatPolicyChatId(sub.chatId);
}
