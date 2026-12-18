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
  it('keeps only twelve sessions and the latest eighty messages per session', () => {
    const cache = new SessionHistoryLruCache();
    for (let session = 0; session < 13; session += 1) {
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

  it('aborts unrelated background work and drops its queue when a foreground session opens', async () => {
    const calls: Array<{ url: string; init?: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void }> = [];
    const requests = new SessionHistoryRequestCoordinator({
      cache: new SessionHistoryLruCache(),
      fetchImpl: (url, init) => new Promise<Response>((resolve, reject) => {
        calls.push({ url: String(url), init, resolve, reject });
      }),
    });
    requests.preload('s-background');
    requests.preload('s-queued');
    expect(calls).toHaveLength(1); // one background slot, not a list-wide burst

    const foreground = requests.initial('s-foreground');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
    calls[0]!.reject(new DOMException('aborted', 'AbortError'));
    calls[1]!.resolve(jsonResponse([message('om_foreground')]));
    await foreground;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls).toHaveLength(2);
    expect(calls.some(call => call.url.includes('s-queued'))).toBe(false);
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

  it('selects only the three most recently active supported visible rows', () => {
    const rows = [
      { sessionId: 'old', active: 1 },
      { sessionId: 'unsupported', active: 1000 },
      { sessionId: 'new', active: 100 },
      { sessionId: 'mid', active: 50 },
      { sessionId: 'newer', active: 200 },
      { sessionId: 'fourth', active: 25 },
    ];
    expect(selectHistoryPreloadCandidates(
      rows,
      row => row.sessionId !== 'unsupported',
      row => row.active,
    ).map(row => row.sessionId)).toEqual(['newer', 'new', 'mid']);
  });
});
