import type { HistoryMessageItem } from './types.js';

export interface HydratedCardEntry {
  card?: HistoryMessageItem['card'];
  content?: string;
}

/**
 * Patch card fields from an id-based `/history/cards` response into messages
 * already rendered by a list page.
 *
 * Safety properties:
 * - Fill-only: a message that already carries a resolved `card` is never
 *   overwritten, so a slow batch cannot replace a newer resolved card.
 * - Compare-and-swap on the content the batch was built from: if a newer list
 *   refresh changed the message text after the batch started, the stale batch
 *   is skipped entirely (it must not write its older card over the new fallback).
 * - Only `card` is written; the list/refresh owns `content`, so an older batch
 *   can never clobber newer text. Client-only fields (reactions, optimistic
 *   markers) are preserved.
 *
 * Returns the same array reference when nothing was patched.
 */
export function mergeHydratedCards(
  current: readonly HistoryMessageItem[],
  hydrated: Readonly<Record<string, HydratedCardEntry>>,
  baseContentById?: ReadonlyMap<string, string | undefined>,
): HistoryMessageItem[] {
  let changed = false;
  const next = current.map((existing) => {
    const id = existing.messageId;
    if (!id) return existing;
    const incoming = hydrated[id];
    if (!incoming?.card || existing.card) return existing;
    if (baseContentById) {
      const base = baseContentById.get(id);
      if (base !== undefined && existing.content !== base) return existing;
    }
    changed = true;
    return { ...existing, card: incoming.card };
  });
  return changed ? next : (current as HistoryMessageItem[]);
}
