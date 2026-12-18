import type { HistoryMessageItem } from './types.js';

export interface HydratedCardEntry {
  card?: HistoryMessageItem['card'];
  content?: string;
}

/** Version captured when a hydration batch was built, for compare-and-swap. */
export interface CardBaseVersion {
  content?: string;
  updateTime?: number;
}

/**
 * Patch card fields from an id-based `/history/cards` response into messages
 * already rendered by a list page.
 *
 * Safety properties:
 * - Fill-only by default: a message that already carries a resolved `card` is
 *   never overwritten. Ids explicitly reported as server-deferred (partial
 *   Format A cards) may be replaced, still under the CAS version guard.
 * - Compare-and-swap on the content/updateTime the batch was built from: if a
 *   newer list refresh changed either (including a same-text card version bump),
 *   the stale batch is skipped entirely.
 * - Only `card` is written; the list/refresh owns `content`, so an older batch
 *   can never clobber newer text. Client-only fields (reactions, optimistic
 *   markers) are preserved.
 *
 * Returns the same array reference when nothing was patched.
 */
export function mergeHydratedCards(
  current: readonly HistoryMessageItem[],
  hydrated: Readonly<Record<string, HydratedCardEntry>>,
  baseVersionById?: ReadonlyMap<string, CardBaseVersion>,
  replaceIds?: ReadonlySet<string>,
): HistoryMessageItem[] {
  let changed = false;
  const next = current.map((existing) => {
    const id = existing.messageId;
    if (!id) return existing;
    const incoming = hydrated[id];
    if (!incoming?.card) return existing;
    const forceReplace = replaceIds?.has(id) === true;
    if (existing.card && !forceReplace) return existing;
    if (baseVersionById) {
      const base = baseVersionById.get(id);
      if (base && (existing.content !== base.content || existing.updateTime !== base.updateTime)) {
        return existing;
      }
    }
    changed = true;
    return { ...existing, card: incoming.card };
  });
  return changed ? next : (current as HistoryMessageItem[]);
}
