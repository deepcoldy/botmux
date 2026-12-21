import { sessionHistoryLruCache, type SessionHistoryLruCache } from './history-cache.js';
import type { HistoryState } from './types.js';

export const SESSION_HISTORY_FIRST_PAGE_LIMIT = 25;
export const SESSION_HISTORY_EARLIER_PAGE_LIMIT = 30;
export const SESSION_HISTORY_PRELOAD_CONCURRENCY = 2;
export const SESSION_HISTORY_IDLE_PRELOAD_LIMIT = 12;
const SESSION_HISTORY_PRELOAD_QUEUE_LIMIT = 16;

export interface HistoryFetchResult {
  response: Response;
  body: any;
}

export function isHistoryPage(body: unknown, previousToken?: string): boolean {
  if (!body || typeof body !== 'object') return false;
  const page = body as { messages?: unknown; hasMore?: unknown; pageToken?: unknown };
  if (!Array.isArray(page.messages) || !page.messages.every(item => item && typeof item === 'object' && !Array.isArray(item))) return false;
  if (page.hasMore !== undefined && typeof page.hasMore !== 'boolean') return false;
  return !page.hasMore || (typeof page.pageToken === 'string' && !!page.pageToken.trim() && page.pageToken !== previousToken);
}

export function historyStateFromPage(sessionId: string, body: any): HistoryState {
  return {
    sessionId,
    ...(body.source === 'local' ? { source: 'local' as const } : {}),
    ...(body.hint === 'local_history_unavailable' ? { hint: 'local_history_unavailable' as const } : {}),
    loading: false,
    loadingMore: false,
    messages: body.messages,
    deferredCardCount: typeof body.deferredCardCount === 'number' ? body.deferredCardCount : 0,
    ...(Array.isArray(body.deferredCardIds) ? { deferredCardIds: body.deferredCardIds } : {}),
    ...(typeof body.ownerOpenId === 'string' ? { ownerOpenId: body.ownerOpenId } : {}),
    scope: body.scope === 'chat' ? 'chat' : 'thread',
    hasMore: Boolean(body.hasMore && body.pageToken),
    ...(typeof body.pageToken === 'string' ? { pageToken: body.pageToken } : {}),
    ...(body.cacheHit === true ? { needsRevalidate: true } : {}),
  };
}

interface InitialEntry {
  sessionId: string;
  controller: AbortController;
  promise: Promise<HistoryFetchResult>;
  /** Shared by every A→B→A caller of the same cache-only miss. */
  foregroundFallback?: Promise<HistoryFetchResult>;
  background: boolean;
  countedAsBackground: boolean;
  cacheInvalidated: boolean;
  cacheOnly: boolean;
  activityAt?: number;
  historyRevision?: number;
}

interface PreloadEntry {
  sessionId: string;
  cacheOnly: boolean;
  activityAt?: number;
  historyRevision?: number;
}

export interface HistoryPreloadOptions {
  /** `only` is guaranteed not to trigger any Feishu OpenAPI read. */
  cache?: 'only' | 'prefer';
  activityAt?: number;
  historyRevision?: number;
}

type FetchImplementation = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * Shares initial reads between hover/idle prefetch and the real modal. Idle reads
 * are local-cache-only and may finish beside a foreground dialog; remote hover
 * reads are abortable and yield immediately. Queued neighbors survive a modal
 * open/close instead of being discarded wholesale.
 */
export class SessionHistoryRequestCoordinator {
  private readonly fetchImpl: FetchImplementation;
  private readonly cache: SessionHistoryLruCache;
  private readonly preloadConcurrency: number;
  private readonly initialRequests = new Map<string, InitialEntry>();
  private readonly foregroundControllers = new Map<string, Set<AbortController>>();
  private readonly backgrounds = new Set<InitialEntry>();
  private queue: PreloadEntry[] = [];
  private activeBackgrounds = 0;
  private foregroundSessionId: string | undefined;

  constructor(options: {
    fetchImpl?: FetchImplementation;
    cache?: SessionHistoryLruCache;
    preloadConcurrency?: number;
  } = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.cache = options.cache ?? sessionHistoryLruCache;
    this.preloadConcurrency = Math.max(1, Math.min(2, Math.floor(
      options.preloadConcurrency ?? SESSION_HISTORY_PRELOAD_CONCURRENCY,
    )));
  }

  activate(sessionId: string): void {
    if (this.foregroundSessionId && this.foregroundSessionId !== sessionId) {
      this.cancelForeground(this.foregroundSessionId);
    }
    this.foregroundSessionId = sessionId;
    for (const entry of [...this.backgrounds]) {
      if (entry.sessionId === sessionId) {
        if (!entry.cacheOnly) this.promote(entry);
      } else if (!entry.cacheOnly) {
        entry.cacheInvalidated = true;
        entry.controller.abort();
      }
    }
    this.pumpPreloads();
  }

  deactivate(sessionId: string): void {
    if (this.foregroundSessionId !== sessionId) return;
    this.foregroundSessionId = undefined;
    this.cancelForeground(sessionId);
    this.pumpPreloads();
  }

  initial(sessionId: string): Promise<HistoryFetchResult> {
    this.activate(sessionId);
    const existing = this.initialRequests.get(sessionId);
    if (existing?.controller.signal.aborted) {
      this.initialRequests.delete(sessionId);
    } else if (existing) {
      if (!existing.cacheOnly) {
        if (existing.background) this.promote(existing);
        return existing.promise;
      }
      // A local-only idle read remains useful when it yields a valid cached page.
      // On a miss, rejection, non-OK response or an invalid/unusable body, follow
      // it with exactly one shared foreground remote read rather than promoting a
      // request whose URL contract forbids Feishu access. The fallback is memoized
      // on the entry so concurrent open() callers share the single remote read.
      const localPageUsable = (result: HistoryFetchResult): boolean => Boolean(
        result?.response?.ok
        && result.body?.ok !== false
        && isHistoryPage(result.body)
        && result.body?.cacheMiss !== true,
      );
      const startRemoteFallback = () => {
        if (this.initialRequests.get(sessionId) === existing) this.initialRequests.delete(sessionId);
        return this.startInitial(sessionId, false).promise;
      };
      existing.foregroundFallback ??= existing.promise.then(
        result => {
          if (this.foregroundSessionId !== sessionId) return result;
          return localPageUsable(result) ? result : startRemoteFallback();
        },
        err => {
          if (this.foregroundSessionId !== sessionId) throw err;
          return startRemoteFallback();
        },
      );
      return existing.foregroundFallback;
    }
    return this.startInitial(sessionId, false).promise;
  }

  preload(sessionId: string, options: HistoryPreloadOptions = {}): void {
    const cacheOnly = options.cache === 'only';
    if (!sessionId || this.cache.has(sessionId) || (this.foregroundSessionId && !cacheOnly)) return;
    const existing = this.initialRequests.get(sessionId);
    if (existing) {
      if (!existing.background || existing.cacheOnly === cacheOnly) return;
      if (!cacheOnly && existing.cacheOnly) {
        // Hover/pointer intent upgrades a still-pending local read to one remote
        // preload. Its late result is barred from replacing the fresher page.
        existing.cacheInvalidated = true;
        existing.controller.abort();
        this.initialRequests.delete(sessionId);
        this.backgrounds.delete(existing);
        if (existing.countedAsBackground) {
          existing.countedAsBackground = false;
          this.activeBackgrounds = Math.max(0, this.activeBackgrounds - 1);
        }
      } else {
        return;
      }
    }
    const queued = this.queue.find(entry => entry.sessionId === sessionId);
    if (queued) {
      queued.cacheOnly = queued.cacheOnly && cacheOnly;
      queued.activityAt = options.activityAt ?? queued.activityAt;
      queued.historyRevision = options.historyRevision ?? queued.historyRevision;
      return;
    }
    this.queue.push({
      sessionId,
      cacheOnly,
      ...(typeof options.activityAt === 'number' ? { activityAt: options.activityAt } : {}),
      ...(typeof options.historyRevision === 'number' ? { historyRevision: options.historyRevision } : {}),
    });
    if (this.queue.length > SESSION_HISTORY_PRELOAD_QUEUE_LIMIT) {
      this.queue.splice(0, this.queue.length - SESSION_HISTORY_PRELOAD_QUEUE_LIMIT);
    }
    this.pumpPreloads();
  }

  refresh(sessionId: string, options: { hydrateCards?: boolean } = {}): Promise<HistoryFetchResult> {
    this.invalidateInitialCache(sessionId);
    const params = new URLSearchParams({
      limit: String(SESSION_HISTORY_FIRST_PAGE_LIMIT),
      refresh: '1',
    });
    if (options.hydrateCards) params.set('cardResolve', 'all');
    return this.fetchForeground(sessionId, params);
  }

  earlier(sessionId: string, pageToken: string): Promise<HistoryFetchResult> {
    this.invalidateInitialCache(sessionId);
    return this.fetchForeground(sessionId, new URLSearchParams({
      limit: String(SESSION_HISTORY_EARLIER_PAGE_LIMIT),
      pageToken,
    }));
  }

  private startInitial(
    sessionId: string,
    background: boolean,
    options: { cacheOnly?: boolean; activityAt?: number; historyRevision?: number } = {},
  ): InitialEntry {
    const cacheOnly = options.cacheOnly === true;
    const controller = new AbortController();
    const params = new URLSearchParams({
      limit: String(SESSION_HISTORY_FIRST_PAGE_LIMIT),
      cache: cacheOnly ? 'only' : 'prefer',
    });
    if (background) params.set('preload', '1');
    const entry = {} as InitialEntry;
    const promise = this.fetchWithController(sessionId, params, controller, !background);
    Object.assign(entry, {
      sessionId,
      controller,
      promise,
      background,
      countedAsBackground: background,
      cacheInvalidated: false,
      cacheOnly,
      ...(typeof options.activityAt === 'number' ? { activityAt: options.activityAt } : {}),
      ...(typeof options.historyRevision === 'number' ? { historyRevision: options.historyRevision } : {}),
    } satisfies InitialEntry);
    this.initialRequests.set(sessionId, entry);
    if (background) {
      this.backgrounds.add(entry);
      this.activeBackgrounds += 1;
    }
    const cleanup = () => {
      if (this.initialRequests.get(sessionId) === entry) this.initialRequests.delete(sessionId);
      if (entry.countedAsBackground) {
        entry.countedAsBackground = false;
        this.activeBackgrounds = Math.max(0, this.activeBackgrounds - 1);
      }
      this.backgrounds.delete(entry);
      this.pumpPreloads();
    };
    promise.then(cleanup, cleanup);
    if (background) {
      promise.then(result => {
        if (entry.cacheInvalidated || result.body?.cacheMiss === true) return;
        if (result.response.ok && result.body?.ok !== false && isHistoryPage(result.body)) {
          const state = historyStateFromPage(sessionId, result.body);
          if (entry.activityAt !== undefined) state.activityAt = entry.activityAt;
          if (entry.historyRevision !== undefined) state.historyRevision = entry.historyRevision;
          this.cache.put(sessionId, state, false);
        }
      }).catch(() => { /* best-effort prefetch */ });
    }
    return entry;
  }

  private invalidateInitialCache(sessionId: string): void {
    const entry = this.initialRequests.get(sessionId);
    if (entry) entry.cacheInvalidated = true;
  }

  private promote(entry: InitialEntry): void {
    if (!entry.background || entry.cacheOnly) return;
    entry.background = false;
    this.backgrounds.delete(entry);
    this.registerForegroundController(entry.sessionId, entry.controller);
    if (entry.countedAsBackground) {
      entry.countedAsBackground = false;
      this.activeBackgrounds = Math.max(0, this.activeBackgrounds - 1);
    }
  }

  private pumpPreloads(): void {
    while (this.activeBackgrounds < this.preloadConcurrency && this.queue.length > 0) {
      const index = this.queue.findIndex(entry => !this.foregroundSessionId || entry.cacheOnly);
      if (index < 0) return;
      const [entry] = this.queue.splice(index, 1);
      if (!entry || this.cache.has(entry.sessionId) || this.initialRequests.has(entry.sessionId)) continue;
      void this.startInitial(entry.sessionId, true, entry).promise.catch(() => { /* best-effort prefetch */ });
    }
  }

  private fetchForeground(sessionId: string, params: URLSearchParams): Promise<HistoryFetchResult> {
    const controller = new AbortController();
    return this.fetchWithController(sessionId, params, controller, true);
  }

  private fetchWithController(
    sessionId: string,
    params: URLSearchParams,
    controller: AbortController,
    foreground: boolean,
  ): Promise<HistoryFetchResult> {
    if (foreground) this.registerForegroundController(sessionId, controller);
    return (async () => {
      try {
        const response = await this.fetchImpl(
          `/api/sessions/${encodeURIComponent(sessionId)}/history?${params.toString()}`,
          { cache: 'no-store', signal: controller.signal },
        );
        const body = await response.json().catch(() => ({}));
        return { response, body };
      } finally {
        if (foreground) this.unregisterForegroundController(sessionId, controller);
      }
    })();
  }

  private registerForegroundController(sessionId: string, controller: AbortController): void {
    const controllers = this.foregroundControllers.get(sessionId) ?? new Set<AbortController>();
    controllers.add(controller);
    this.foregroundControllers.set(sessionId, controllers);
  }

  private unregisterForegroundController(sessionId: string, controller: AbortController): void {
    const controllers = this.foregroundControllers.get(sessionId);
    controllers?.delete(controller);
    if (controllers?.size === 0) this.foregroundControllers.delete(sessionId);
  }

  private cancelForeground(sessionId: string): void {
    for (const controller of this.foregroundControllers.get(sessionId) ?? []) controller.abort();
    this.foregroundControllers.delete(sessionId);
  }
}

export const sessionHistoryRequests = new SessionHistoryRequestCoordinator();

export function selectHistoryPreloadCandidates<T>(
  rows: readonly T[],
  supportsHistory: (row: T) => boolean,
  activityAt: (row: T) => number | undefined,
  limit = SESSION_HISTORY_IDLE_PRELOAD_LIMIT,
): T[] {
  const selected: Array<{ row: T; activity: number }> = [];
  const seen = new Set<string>();
  const cappedLimit = Math.max(1, Math.min(15, Math.floor(limit)));
  for (const row of rows) {
    const sessionId = String((row as { sessionId?: unknown }).sessionId ?? '');
    if (!sessionId || seen.has(sessionId) || !supportsHistory(row)) continue;
    seen.add(sessionId);
    const activity = activityAt(row) ?? 0;
    let index = selected.length;
    while (index > 0 && (selected[index - 1]?.activity ?? 0) < activity) index -= 1;
    selected.splice(index, 0, { row, activity });
    if (selected.length > cappedLimit) selected.pop();
  }
  return selected.map(item => item.row);
}
