export const SESSION_HISTORY_THREAD_CACHE_MAX_ENTRIES = 256;
export const SESSION_HISTORY_THREAD_CACHE_TTL_MS = 30 * 60 * 1000;

interface ThreadCacheEntry {
  threadId: string;
  resolvedAt: number;
}

/** Positive-only, app/chat/root-scoped LRU for Dashboard topic history reads. */
export class SessionHistoryThreadIdCache {
  private readonly entries = new Map<string, ThreadCacheEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: { maxEntries?: number; ttlMs?: number; now?: () => number } = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? SESSION_HISTORY_THREAD_CACHE_MAX_ENTRIES));
    this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? SESSION_HISTORY_THREAD_CACHE_TTL_MS));
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  async resolve(
    binding: { larkAppId: string; chatId: string; rootMessageId: string },
    resolver: () => Promise<string | undefined>,
  ): Promise<string | undefined> {
    const key = `${binding.larkAppId}\0${binding.chatId}\0${binding.rootMessageId}`;
    const cached = this.entries.get(key);
    if (cached) {
      if (this.now() - cached.resolvedAt <= this.ttlMs) {
        this.entries.delete(key);
        this.entries.set(key, cached);
        return cached.threadId;
      }
      this.entries.delete(key);
    }

    const resolved = await resolver();
    // Provider failures and non-thread roots are deliberately not cached: a
    // transient message.get failure must not pin the expensive chat fallback.
    if (typeof resolved !== 'string' || !/^omt_[A-Za-z0-9_-]+$/.test(resolved)) return undefined;
    this.entries.delete(key);
    this.entries.set(key, { threadId: resolved, resolvedAt: this.now() });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return resolved;
  }

  clear(): void {
    this.entries.clear();
  }
}

export const sessionHistoryThreadIdCache = new SessionHistoryThreadIdCache();

/** Test-isolation hook; production entries expire through the TTL above. */
export function clearSessionHistoryThreadIdCache(): void {
  sessionHistoryThreadIdCache.clear();
}
