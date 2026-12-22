import type { SafeInsightOverview } from '../services/insight/types.js';

interface CachedSummary {
  value: SafeInsightOverview;
  storedAt: number;
}

export interface InsightsSummaryCacheOptions {
  now?: () => number;
  softTtlMs?: number;
  maxStaleMs?: number;
  maxEntries?: number;
  onRefreshError?: (error: unknown) => void;
}

/**
 * Bounded, per-limit stale-while-revalidate cache for the management-only
 * aggregate. Authentication stays in the HTTP layer: this cache never sees a
 * request, cookie, or identity and is only called after that gate admits the
 * request. Values are the final safe aggregate, never daemon responses.
 */
export function createInsightsSummaryCache(
  load: (limit: number) => Promise<SafeInsightOverview>,
  options: InsightsSummaryCacheOptions = {},
) {
  const now = options.now ?? Date.now;
  const softTtlMs = options.softTtlMs ?? 30_000;
  const maxStaleMs = options.maxStaleMs ?? 5 * 60_000;
  const maxEntries = options.maxEntries ?? 8;
  if (!(softTtlMs >= 0) || !(maxStaleMs > softTtlMs) || !Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new Error('invalid_insights_summary_cache_options');
  }

  // Map insertion order is the LRU order. In-flight loads are separate so an
  // evicted value cannot make an old completion overwrite a newer load.
  const entries = new Map<number, CachedSummary>();
  const inFlight = new Map<number, Promise<SafeInsightOverview>>();

  function refresh(limit: number): Promise<SafeInsightOverview> {
    const existing = inFlight.get(limit);
    if (existing) return existing;
    let tracked: Promise<SafeInsightOverview>;
    tracked = Promise.resolve().then(() => load(limit)).then(value => {
      if (inFlight.get(limit) === tracked) {
        inFlight.delete(limit);
        entries.delete(limit);
        entries.set(limit, { value, storedAt: now() });
        while (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
      }
      return value;
    }, error => {
      if (inFlight.get(limit) === tracked) inFlight.delete(limit);
      throw error;
    });
    inFlight.set(limit, tracked);
    return tracked;
  }

  function backgroundRefresh(limit: number): void {
    void refresh(limit).catch(error => options.onRefreshError?.(error));
  }

  return {
    get(limit: number, { force = false }: { force?: boolean } = {}): Promise<SafeInsightOverview> {
      const at = now();
      const cached = entries.get(limit);
      if (cached && at - cached.storedAt >= maxStaleMs) entries.delete(limit);
      const usable = entries.get(limit);
      if (usable) {
        // Promote cache hits, including stale hits, without changing the age of
        // the underlying successful fan-out.
        entries.delete(limit);
        entries.set(limit, usable);
      }
      if (force) return refresh(limit);
      if (!usable) return refresh(limit);
      const age = at - usable.storedAt;
      if (age < softTtlMs) return Promise.resolve(usable.value);
      backgroundRefresh(limit);
      return Promise.resolve(usable.value);
    },

    /** Test-isolation hook; production cache lifetime matches the dashboard. */
    clear(): void {
      entries.clear();
      inFlight.clear();
    },
  };
}
