import type { HistoryMessageItem } from './types.js';

/**
 * Patch card-bearing fields from an id-based `/history/cards` response into
 * messages already rendered by a first-paint page.
 *
 * Fill-only: a message that already carries a resolved `card` is never
 * overwritten, so a slow/stale hydration batch cannot replace a newer card
 * (e.g. one from a later refresh). Client-only fields such as reactions and
 * optimistic markers are preserved. Returns the same array reference when
 * nothing was patched so callers can skip a state update.
 */
export function mergeHydratedCards(
  current: readonly HistoryMessageItem[],
  hydrated: Readonly<Record<string, { card?: HistoryMessageItem['card']; content?: string }>>,
): HistoryMessageItem[] {
  let changed = false;
  const next = current.map((existing) => {
    const id = existing.messageId;
    const incoming = id ? hydrated[id] : undefined;
    if (!incoming || existing.card || !incoming.card) return existing;
    changed = true;
    return {
      ...existing,
      card: incoming.card,
      ...(incoming.content !== undefined ? { content: incoming.content } : {}),
    };
  });
  return changed ? next : (current as HistoryMessageItem[]);
}
