import type { HistoryMessageItem, HistoryState } from './types.js';

export const SESSION_HISTORY_CACHE_MAX_SESSIONS = 32;
export const SESSION_HISTORY_CACHE_MAX_MESSAGES = 80;
export const SESSION_HISTORY_CACHE_MAX_BYTES = 4 * 1024 * 1024;

export interface CachedSessionHistory {
  state: HistoryState;
  loadedOlder: boolean;
}

interface StoredEntry {
  json: string;
  bytes: number;
}

export interface SessionHistoryCacheOptions {
  maxSessions?: number;
  maxMessagesPerSession?: number;
  maxTotalBytes?: number;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function cacheableMessages(messages: readonly HistoryMessageItem[], limit: number): HistoryMessageItem[] {
  return messages
    .filter(message => !(message as HistoryMessageItem & { _optimistic?: boolean })._optimistic)
    .slice(-limit);
}

function stateForCache(
  sessionId: string,
  state: HistoryState,
  messages: HistoryMessageItem[],
  clearCursor: boolean,
): HistoryState {
  const retainedIds = new Set(messages.map(message => message.messageId).filter(Boolean));
  // Count- or byte-driven truncation must not retain orphan hydration intents.
  const deferredCardIds = Array.isArray(state.deferredCardIds)
    ? state.deferredCardIds.filter(id => retainedIds.has(id))
    : undefined;
  return {
    sessionId,
    ...(state.source ? { source: state.source } : {}),
    ...(state.hint ? { hint: state.hint } : {}),
    loading: false,
    loadingMore: false,
    deferredCardCount: deferredCardIds ? deferredCardIds.length : (state.deferredCardCount ?? 0),
    ...(deferredCardIds && deferredCardIds.length > 0
      ? { deferredCardIds }
      : {}),
    messages,
    ...(typeof state.historyRevision === 'number' ? { historyRevision: state.historyRevision } : {}),
    ...(typeof state.activityAt === 'number' ? { activityAt: state.activityAt } : {}),
    ...(state.needsRevalidate ? { needsRevalidate: true } : {}),
    ...(state.ownerOpenId ? { ownerOpenId: state.ownerOpenId } : {}),
    ...(state.scope ? { scope: state.scope } : {}),
    ...(!clearCursor && state.hasMore && state.pageToken
      ? { hasMore: true, pageToken: state.pageToken }
      : { hasMore: false }),
  };
}

/**
 * Browser-memory SWR cache. Entries are stored as JSON so callers cannot mutate
 * a cached snapshot accidentally, and the byte limit describes actual retained
 * UTF-8 payload rather than an item-count approximation.
 */
export class SessionHistoryLruCache {
  private readonly maxSessions: number;
  private readonly maxMessagesPerSession: number;
  private readonly maxTotalBytes: number;
  private readonly entries = new Map<string, StoredEntry>();
  private totalBytes = 0;

  constructor(options: SessionHistoryCacheOptions = {}) {
    this.maxSessions = Math.max(1, Math.floor(options.maxSessions ?? SESSION_HISTORY_CACHE_MAX_SESSIONS));
    this.maxMessagesPerSession = Math.max(1, Math.floor(options.maxMessagesPerSession ?? SESSION_HISTORY_CACHE_MAX_MESSAGES));
    this.maxTotalBytes = Math.max(1, Math.floor(options.maxTotalBytes ?? SESSION_HISTORY_CACHE_MAX_BYTES));
  }

  get size(): number {
    return this.entries.size;
  }

  get byteSize(): number {
    return this.totalBytes;
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  get(sessionId: string): CachedSessionHistory | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    try {
      const value = JSON.parse(entry.json) as CachedSessionHistory;
      if (value?.state?.sessionId !== sessionId || !Array.isArray(value.state.messages)
        || typeof value.loadedOlder !== 'boolean') {
        this.delete(sessionId);
        return undefined;
      }
      this.entries.delete(sessionId);
      this.entries.set(sessionId, entry);
      return value;
    } catch {
      this.delete(sessionId);
      return undefined;
    }
  }

  put(sessionId: string, state: HistoryState, loadedOlder: boolean): boolean {
    if (!sessionId || state.sessionId !== sessionId) return false;
    let messages = cacheableMessages(state.messages, this.maxMessagesPerSession);
    let cursorCleared = messages.length < state.messages.filter(message => (
      !(message as HistoryMessageItem & { _optimistic?: boolean })._optimistic
    )).length;
    let effectiveLoadedOlder = loadedOlder;

    let json = '';
    let bytes = 0;
    for (;;) {
      const cachedState = stateForCache(sessionId, state, messages, cursorCleared);
      const payload: CachedSessionHistory = {
        state: cachedState,
        // A truncated prefix no longer joins to the old continuation cursor. On
        // the next SWR pass, rebuild from the newest page instead of leaving a gap.
        loadedOlder: cursorCleared ? false : effectiveLoadedOlder,
      };
      try {
        json = JSON.stringify(payload);
      } catch {
        return false;
      }
      bytes = utf8ByteLength(json);
      if (bytes <= this.maxTotalBytes) break;
      if (messages.length <= 1) return false;
      const nextLength = Math.max(1, Math.floor(messages.length * 0.75));
      messages = messages.slice(-nextLength);
      cursorCleared = true;
      effectiveLoadedOlder = false;
    }

    this.delete(sessionId);
    const entry = { json, bytes };
    this.entries.set(sessionId, entry);
    this.totalBytes += bytes;
    this.evictToLimits();
    return this.entries.has(sessionId);
  }

  delete(sessionId: string): void {
    const existing = this.entries.get(sessionId);
    if (!existing) return;
    this.entries.delete(sessionId);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  private evictToLimits(): void {
    while (this.entries.size > this.maxSessions || this.totalBytes > this.maxTotalBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }
}

export const sessionHistoryLruCache = new SessionHistoryLruCache();
