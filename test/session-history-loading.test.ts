import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_HISTORY_CACHE_MAX_BYTES,
  SESSION_HISTORY_CACHE_MAX_MESSAGES,
  SESSION_HISTORY_CACHE_MAX_SESSIONS,
  SessionHistoryLruCache,
} from '../src/dashboard/web/session-history/history-cache.js';
import {
  SESSION_HISTORY_EARLIER_PAGE_LIMIT,
  SESSION_HISTORY_FIRST_PAGE_LIMIT,
  SessionHistoryRequestCoordinator,
  selectHistoryPreloadCandidates,
  historyStateFromPage,
} from '../src/dashboard/web/session-history/history-client.js';
import type { HistoryMessageItem, HistoryState } from '../src/dashboard/web/session-history/types.js';

function message(id: string, content = id): HistoryMessageItem {
  return { messageId: id, msgType: 'text', content, createTime: 1 };
}

function state(sessionId: string, messages: HistoryMessageItem[]): HistoryState {
  return { sessionId, loading: false, messages, hasMore: false };
}

function jsonResponse(messages: HistoryMessageItem[]): Response {
  return new Response(JSON.stringify({ ok: true, messages, hasMore: false }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Dashboard session-history browser LRU', () => {
  it('preserves local execution source and missing-transcript status through the page and cache', () => {
    const cache = new SessionHistoryLruCache();
    const local = historyStateFromPage('private-local', {
      ok: true, source: 'local', hint: 'local_history_unavailable', messages: [], hasMore: false,
    });
    cache.put('private-local', local, false);
    expect(cache.get('private-local')?.state).toMatchObject({ source: 'local', hint: 'local_history_unavailable', messages: [] });
    const remote = historyStateFromPage('private-local', { ok: true, messages: [message('om_real')], hasMore: false });
    cache.put('private-local', remote, false);
    expect(cache.get('private-local')?.state.source).toBeUndefined();
    expect(cache.get('private-local')?.state.hint).toBeUndefined();
  });
  it('keeps an expanded bounded LRU and only the latest eighty messages per session', () => {
    const cache = new SessionHistoryLruCache();
    for (let session = 0; session < SESSION_HISTORY_CACHE_MAX_SESSIONS + 1; session += 1) {
      const messages = Array.from({ length: 100 }, (_, index) => message(`om_${session}_${index}`));
      expect(cache.put(`s-${session}`, state(`s-${session}`, messages), false)).toBe(true);
    }
    expect(cache.size).toBe(SESSION_HISTORY_CACHE_MAX_SESSIONS);
    expect(cache.has('s-0')).toBe(false);
    expect(cache.get('s-1')?.state.messages).toHaveLength(SESSION_HISTORY_CACHE_MAX_MESSAGES);
    expect(cache.get('s-1')?.state.messages[0]?.messageId).toBe('om_1_20');
    expect(cache.byteSize).toBeLessThanOrEqual(SESSION_HISTORY_CACHE_MAX_BYTES);
  });

  it('evicts by LRU at the real 4 MiB ceiling and rejects a single oversized snapshot', () => {
    const cache = new SessionHistoryLruCache();
    const large = 'x'.repeat(1_500_000);
    cache.put('s-a', state('s-a', [message('om_a', large)]), false);
    cache.put('s-b', state('s-b', [message('om_b', large)]), false);
    expect(cache.get('s-a')).toBeDefined(); // s-b is now least recently used.
    cache.put('s-c', state('s-c', [message('om_c', large)]), false);
    expect(cache.has('s-b')).toBe(false);
    expect(cache.has('s-a')).toBe(true);
    expect(cache.byteSize).toBeLessThanOrEqual(4 * 1024 * 1024);

    expect(cache.put('s-huge', state('s-huge', [message('om_huge', 'z'.repeat(5 * 1024 * 1024))]), false)).toBe(false);
    expect(cache.has('s-huge')).toBe(false);
  });

  it('drops deferred card ids whose messages were trimmed from the cache', () => {
    const cache = new SessionHistoryLruCache({ maxMessagesPerSession: 1 });
    cache.put('s-deferred-trim', {
      ...state('s-deferred-trim', [
        { ...message('om_old'), msgType: 'interactive', card: { schema: '1.0', elements: [] } },
        message('om_new'),
      ]),
      deferredCardIds: ['om_old'],
      deferredCardCount: 1,
    }, true);
    const cached = cache.get('s-deferred-trim');
    expect(cached?.state.messages.map(item => item.messageId)).toEqual(['om_new']);
    expect(cached?.state.deferredCardIds ?? []).toEqual([]);
    expect(cached?.state.deferredCardCount).toBe(0);
  });
});

describe('Dashboard session-history request coordination', () => {
  it('promotes a matching in-flight preload without another request or abort', async () => {
    const calls: Array<{ url: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    const cache = new SessionHistoryLruCache();
    const requests = new SessionHistoryRequestCoordinator({
      cache,
      fetchImpl: (url, init) => new Promise<Response>(resolve => {
        calls.push({ url: String(url), init, resolve });
      }),
    });

    requests.preload('s-shared');
    expect(calls).toHaveLength(1);
    const opened = requests.initial('s-shared');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.signal?.aborted).toBe(false);
    expect(calls[0]?.url).toContain(`limit=${SESSION_HISTORY_FIRST_PAGE_LIMIT}`);
    expect(calls[0]?.url).toContain('preload=1');

    calls[0]!.resolve(jsonResponse([message('om_shared')]));
    await expect(opened.then(result => result.body.messages[0].messageId)).resolves.toBe('om_shared');
    await vi.waitFor(() => expect(cache.has('s-shared')).toBe(true));
  });

  it('aborts unrelated remote work but retains queued neighbors for the next idle window', async () => {
    const calls: Array<{ url: string; init?: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void }> = [];
    const requests = new SessionHistoryRequestCoordinator({
      cache: new SessionHistoryLruCache(),
      fetchImpl: (url, init) => new Promise<Response>((resolve, reject) => {
        calls.push({ url: String(url), init, resolve, reject });
      }),
    });
    requests.preload('s-background-a');
    requests.preload('s-background-b');
    requests.preload('s-queued');
    expect(calls).toHaveLength(2); // gentle two-wide background concurrency

    const foreground = requests.initial('s-foreground');
    expect(calls).toHaveLength(3);
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
    expect(calls[1]?.init?.signal?.aborted).toBe(true);
    calls[0]!.reject(new DOMException('aborted', 'AbortError'));
    calls[1]!.reject(new DOMException('aborted', 'AbortError'));
    calls[2]!.resolve(jsonResponse([message('om_foreground')]));
    await foreground;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls.some(call => call.url.includes('s-queued'))).toBe(false);

    requests.deactivate('s-foreground');
    expect(calls.some(call => call.url.includes('s-queued'))).toBe(true);
    calls.at(-1)!.resolve(jsonResponse([message('om_queued')]));
    await vi.waitFor(() => expect(calls.at(-1)?.init?.signal?.aborted).toBe(false));
  });

  it('does not resurrect an aborted A request across an A → B → A switch', async () => {
    const calls: Array<{ url: string; init?: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void }> = [];
    const requests = new SessionHistoryRequestCoordinator({
      cache: new SessionHistoryLruCache(),
      fetchImpl: (url, init) => new Promise<Response>((resolve, reject) => {
        calls.push({ url: String(url), init, resolve, reject });
      }),
    });
    const firstA = requests.initial('s-a');
    const middleB = requests.initial('s-b');
    const secondA = requests.initial('s-a');
    expect(calls).toHaveLength(3);
    expect(calls.map(call => call.init?.signal?.aborted)).toEqual([true, true, false]);
    calls[0]!.reject(new DOMException('aborted', 'AbortError'));
    calls[1]!.reject(new DOMException('aborted', 'AbortError'));
    calls[2]!.resolve(jsonResponse([message('om_new_a')]));
    await expect(secondA.then(result => result.body.messages[0].messageId)).resolves.toBe('om_new_a');
    await Promise.allSettled([firstA, middleB]);
  });

  it('uses 25 for initial/revalidation and 30 for each earlier segment', async () => {
    const urls: string[] = [];
    const requests = new SessionHistoryRequestCoordinator({
      cache: new SessionHistoryLruCache(),
      fetchImpl: async url => {
        urls.push(String(url));
        return jsonResponse([message('om_page')]);
      },
    });
    await requests.initial('s-pages');
    await requests.refresh('s-pages', { hydrateCards: true });
    await requests.earlier('s-pages', 'cursor');
    const parsed = urls.map(url => new URL(url, 'http://dashboard.test'));
    expect(parsed[0]?.searchParams.get('limit')).toBe(String(SESSION_HISTORY_FIRST_PAGE_LIMIT));
    expect(parsed[1]?.searchParams.get('limit')).toBe(String(SESSION_HISTORY_FIRST_PAGE_LIMIT));
    expect(parsed[1]?.searchParams.get('refresh')).toBe('1');
    expect(parsed[1]?.searchParams.get('cardResolve')).toBe('all');
    expect(parsed[2]?.searchParams.get('limit')).toBe(String(SESSION_HISTORY_EARLIER_PAGE_LIMIT));
    expect(parsed[2]?.searchParams.get('pageToken')).toBe('cursor');
  });

  it('keeps idle reads local-only and follows a real open miss with one remote read', async () => {
    const calls: Array<{ url: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    const cache = new SessionHistoryLruCache();
    const requests = new SessionHistoryRequestCoordinator({
      cache,
      fetchImpl: (url, init) => new Promise<Response>(resolve => calls.push({ url: String(url), init, resolve })),
    });
    requests.preload('s-local-miss', { cache: 'only' });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url, 'http://x').searchParams.get('cache')).toBe('only');

    const opened = requests.initial('s-local-miss');
    calls[0]!.resolve(new Response(JSON.stringify({ ok: true, messages: [], hasMore: false, cacheMiss: true }), { status: 200 }));
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(new URL(calls[1]!.url, 'http://x').searchParams.get('cache')).toBe('prefer');
    expect(cache.has('s-local-miss')).toBe(false);
    calls[1]!.resolve(jsonResponse([message('om_after_local_miss')]));
    await expect(opened.then(result => result.body.messages[0].messageId)).resolves.toBe('om_after_local_miss');
  });

  it('lets a local-only warm read finish beside an unrelated foreground dialog', async () => {
    const calls: Array<{ url: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    const cache = new SessionHistoryLruCache();
    const requests = new SessionHistoryRequestCoordinator({
      cache,
      fetchImpl: (url, init) => new Promise<Response>(resolve => calls.push({ url: String(url), init, resolve })),
    });
    const foreground = requests.initial('s-open');
    requests.preload('s-local-hit', { cache: 'only', activityAt: 123 });
    const local = calls.find(call => call.url.includes('s-local-hit'));
    expect(local?.init?.signal?.aborted).toBe(false);
    local!.resolve(new Response(JSON.stringify({
      ok: true, cacheHit: true, hasMore: false, messages: [message('om_local_hit')],
    }), { status: 200 }));
    await vi.waitFor(() => expect(cache.has('s-local-hit')).toBe(true));
    expect(cache.get('s-local-hit')?.state.needsRevalidate).toBe(true);
    expect(cache.get('s-local-hit')?.state.activityAt).toBe(123);
    expect(calls[0]?.init?.signal?.aborted).toBe(false);
    calls[0]!.resolve(jsonResponse([message('om_open')]));
    await foreground;
  });

  it('shares one remote fallback across an A → B → A cache-only miss', async () => {
    const calls: Array<{ url: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    const requests = new SessionHistoryRequestCoordinator({
      cache: new SessionHistoryLruCache(),
      fetchImpl: (url, init) => new Promise<Response>(resolve => calls.push({ url: String(url), init, resolve })),
    });
    requests.preload('s-a-local', { cache: 'only' });
    const firstA = requests.initial('s-a-local');
    const middleB = requests.initial('s-b-remote');
    const secondA = requests.initial('s-a-local');
    calls.find(call => call.url.includes('s-a-local'))!.resolve(new Response(JSON.stringify({
      ok: true, messages: [], hasMore: false, cacheMiss: true,
    }), { status: 200 }));
    await vi.waitFor(() => expect(calls.filter(call => (
      call.url.includes('s-a-local') && call.url.includes('cache=prefer')
    ))).toHaveLength(1));
    const remoteA = calls.find(call => call.url.includes('s-a-local') && call.url.includes('cache=prefer'))!;
    remoteA.resolve(jsonResponse([message('om_shared_fallback')]));
    await expect(Promise.all([firstA, secondA]).then(results => results.map(result => result.body.messages[0].messageId)))
      .resolves.toEqual(['om_shared_fallback', 'om_shared_fallback']);
    calls.find(call => call.url.includes('s-b-remote'))!.resolve(jsonResponse([]));
    await middleB;
  });

  it('shares one remote fallback when the cache-only prefetch rejects', async () => {
    const calls: Array<{ url: string; reject: (e: Error) => void; resolve: (r: Response) => void }> = [];
    const requests = new SessionHistoryRequestCoordinator({
      cache: new SessionHistoryLruCache(),
      fetchImpl: (url) => new Promise<Response>((resolve, reject) => calls.push({ url: String(url), resolve, reject })),
    });
    requests.preload('s-reject', { cache: 'only' });
    const opened = requests.initial('s-reject');
    await vi.waitFor(() => expect(calls.some(call => call.url.includes('cache=only'))).toBe(true));
    const local = calls.find(call => call.url.includes('cache=only'))!;
    local.reject(new Error('transient local failure'));
    await vi.waitFor(() => expect(calls.some(call => call.url.includes('cache=prefer'))).toBe(true));
    const remote = calls.find(call => call.url.includes('cache=prefer'))!;
    remote.resolve(jsonResponse([message('om_after_reject')]));
    await expect(opened).resolves.toMatchObject({ body: expect.objectContaining({ messages: [expect.objectContaining({ messageId: 'om_after_reject' })] }) });
  });

  it('falls back to one remote read when the cache-only response is non-OK or invalid', async () => {
    for (const bad of [
      new Response('bad gateway', { status: 502 }),
      new Response('not json', { status: 200, headers: { 'content-type': 'text/plain' } }),
    ]) {
      const calls: Array<{ url: string; resolve: (r: Response) => void }> = [];
      const requests = new SessionHistoryRequestCoordinator({
        cache: new SessionHistoryLruCache(),
        fetchImpl: (url) => new Promise<Response>(resolve => calls.push({ url: String(url), resolve })),
      });
      requests.preload('s-bad', { cache: 'only' });
      const opened = requests.initial('s-bad');
      await vi.waitFor(() => expect(calls.some(call => call.url.includes('cache=only'))).toBe(true));
      calls.find(call => call.url.includes('cache=only'))!.resolve(bad);
      await vi.waitFor(() => expect(calls.filter(call => call.url.includes('cache=prefer'))).toHaveLength(1));
      calls.find(call => call.url.includes('cache=prefer'))!.resolve(jsonResponse([message('om_after_bad')]));
      await expect(opened).resolves.toMatchObject({ body: expect.objectContaining({ messages: [expect.objectContaining({ messageId: 'om_after_bad' })] }) });
    }
  });

  it('selects the twelve most recently active supported visible rows', () => {
    const rows = [
      { sessionId: 'unsupported', active: 10_000 },
      ...Array.from({ length: 14 }, (_, index) => ({ sessionId: `s-${index}`, active: index + 1 })),
    ];
    expect(selectHistoryPreloadCandidates(
      rows,
      row => row.sessionId !== 'unsupported',
      row => row.active,
    ).map(row => row.sessionId)).toEqual(
      Array.from({ length: 12 }, (_, index) => `s-${13 - index}`),
    );
  });
});
