/**
 * Shared idempotency predicate for feed-group batch item responses.
 * Kept dependency-free so both the chat-tag feed-group service and the durable
 * authorization continuation path can reuse the exact same Feishu shape.
 */

/** Feishu IM error code: the requested item is not a member of the group. */
export const FEED_ITEM_NOT_IN_GROUP_CODE = 230005;

/**
 * Whether every reported failed_item is the exact requested chat already absent
 * from the group (Feishu 230005). Removal is idempotent: a retry after the
 * remove already succeeded must not wedge a durable continuation queue.
 */
export function feedItemAlreadyAbsent(data: Record<string, unknown> | undefined, chatId: string): boolean {
  if (!data || !Array.isArray(data.failed_items) || data.failed_items.length === 0) return false;
  return data.failed_items.every((failure: unknown) => {
    if (!failure || typeof failure !== 'object') return false;
    const entry = failure as Record<string, unknown>;
    if (entry.error_code !== FEED_ITEM_NOT_IN_GROUP_CODE || !entry.item || typeof entry.item !== 'object') return false;
    const item = entry.item as Record<string, unknown>;
    return item.feed_id === chatId && item.feed_type === 'chat';
  });
}
