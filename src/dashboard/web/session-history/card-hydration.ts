import type { HistoryMessageItem } from './types.js';

export interface HydratedCardEntry {
  card?: HistoryMessageItem['card'];
  content?: string;
}

/** Version captured when a hydration batch was built, for compare-and-swap. */
export interface CardBaseVersion {
  content?: string;
  updateTime?: number;
  /** Immutable card reference captured with the page; any new card projection
   *  invalidates an older replace batch even when text/updateTime are equal. */
  card?: HistoryMessageItem['card'];
}

export interface HydratedCardMergeResult {
  messages: HistoryMessageItem[];
  /** Ids whose card was actually written (CAS matched and card applied). */
  appliedIds: string[];
}

/**
 * Patch card fields from an id-based `/history/cards` response into messages
 * already rendered by a list page.
 *
 * Safety properties:
 * - Fill-only by default: a message that already carries a resolved `card` is
 *   never overwritten. Ids explicitly reported as server-deferred (partial
 *   Format A cards) may be replaced, still under the CAS version guard.
 * - Compare-and-swap on the content/updateTime/card reference captured with the
 *   batch: if a newer list refresh changes any of them, the stale batch is
 *   skipped entirely (including a same-text/same-updateTime card replacement).
 * - Only `card` is written; the list/refresh owns `content`, so an older batch
 *   can never clobber newer text. Client-only fields (reactions, optimistic
 *   markers) are preserved.
 */
export function mergeHydratedCards(
  current: readonly HistoryMessageItem[],
  hydrated: Readonly<Record<string, HydratedCardEntry>>,
  baseVersionById?: ReadonlyMap<string, CardBaseVersion>,
  replaceIds?: ReadonlySet<string>,
): HydratedCardMergeResult {
  const appliedIds: string[] = [];
  const next = current.map((existing) => {
    const id = existing.messageId;
    if (!id) return existing;
    // Security boundary: a protected row must never accept a hydrated raw card,
    // even if a stale deferred id / older server snapshot requested one.
    if (existing.protectedRedacted === true) return existing;
    // A recalled/deleted row must never be re-mounted with a hydrated card.
    if (existing.deleted === true) return existing;
    const incoming = hydrated[id];
    if (!incoming?.card) return existing;
    const forceReplace = replaceIds?.has(id) === true;
    if (existing.card && !forceReplace) return existing;
    if (baseVersionById) {
      const base = baseVersionById.get(id);
      if (base && (existing.content !== base.content
        || existing.updateTime !== base.updateTime
        || existing.card !== base.card)) {
        return existing;
      }
    }
    appliedIds.push(id);
    return { ...existing, card: incoming.card };
  });
  return { messages: appliedIds.length > 0 ? next : (current as HistoryMessageItem[]), appliedIds };
}
