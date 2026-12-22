/**
 * Build the "[用户引用了消息 ...]" hint we prepend to the bot prompt when the
 * user used Lark's quote-reply UI to reference an earlier message.
 *
 * Returns an empty string when no quote is present, or when `parent_id`
 * collapses to the thread root / current message id (those are routing
 * plumbing, not a user-visible quote action — surfacing them would have
 * the bot run `botmux quoted` on its own thread root every turn).
 *
 * Shared by handleNewTopic and handleThreadReply so first-turn quote-replies
 * (no active session yet → handleNewTopic) surface the same hint as follow-ups
 * in an existing session (handleThreadReply).
 */
import { t, type Locale } from '../../i18n/index.js';

export type QuoteHintLookupPolicy = 'normal' | 'strict' | 'on-demand';

/**
 * Whether the quote hint may tell the model to run `botmux quoted` this turn.
 *
 * `strict` forbids every raw lookup. `on-demand` is scoped to the session's own
 * chat; a cross-chat follow quote points at a parent in the *followed* chat,
 * which the on-demand chat lock rejects, so emitting the hint would promise a
 * command that necessarily fails. Same-chat on-demand quotes stay allowed.
 */
export function quoteHintLookupAllowed(
  policy: QuoteHintLookupPolicy,
  crossChatOrigin: boolean,
): boolean {
  if (policy === 'strict') return false;
  if (policy === 'on-demand' && crossChatOrigin) return false;
  return true;
}

export function buildQuoteHint(
  parsed: { parentId?: string; messageId: string },
  scope: 'thread' | 'chat',
  anchor: string,
  locale?: Locale,
  textOnly = false,
): string {
  const quotedId = parsed.parentId;
  if (!quotedId) return '';
  const threadRoot = scope === 'thread' ? anchor : null;
  if (quotedId === threadRoot || quotedId === parsed.messageId) return '';
  return `${t('prompt.quote_hint', { id: textOnly ? `${quotedId} --no-download` : quotedId }, locale)}\n`;
}
