import type { HistoryMessageItem } from './types.js';

/**
 * Patch card-bearing fields from a `cardResolve=all` re-fetch into messages
 * already rendered by a first-paint page. The re-fetch returns the same
 * segment with cold cards resolved; we must not re-prepend it (the segment is
 * already in the list) and must preserve client-only fields such as reactions
 * and optimistic markers.
 *
 * Returns the same array reference when nothing matched so callers can skip a
 * state update.
 */
export function mergeHydratedCards(
  current: readonly HistoryMessageItem[],
  hydrated: readonly HistoryMessageItem[],
): HistoryMessageItem[] {
  const byId = new Map<string, HistoryMessageItem>();
  for (const message of hydrated) {
    if (typeof message.messageId === 'string' && message.messageId) {
      byId.set(message.messageId, message);
    }
  }
  if (byId.size === 0) return current as HistoryMessageItem[];

  let changed = false;
  const next = current.map((existing) => {
    const incoming = existing.messageId ? byId.get(existing.messageId) : undefined;
    if (!incoming) return existing;
    changed = true;
    return {
      ...existing,
      ...(incoming.card !== undefined ? { card: incoming.card } : {}),
      ...(incoming.content !== undefined ? { content: incoming.content } : {}),
      ...(incoming.parts !== undefined ? { parts: incoming.parts } : {}),
    };
  });
  return changed ? next : (current as HistoryMessageItem[]);
}

export type CardHydrationTarget =
  | { kind: 'latest' }
  | { kind: 'earlier'; pageToken: string };

export function cardHydrationKey(sessionId: string, target: CardHydrationTarget): string {
  return target.kind === 'latest'
    ? `${sessionId}\u0000latest`
    : `${sessionId}\u0000earlier\u0000${target.pageToken}`;
}
