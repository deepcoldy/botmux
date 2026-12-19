import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionHistoryLruCache } from '../src/dashboard/web/session-history/history-cache.js';
import { preserveConcurrentHistoryUpdates, useSessionHistoryState } from '../src/dashboard/web/session-history/useSessionHistoryState.js';
import type { HistoryMessageItem, HistoryState } from '../src/dashboard/web/session-history/types.js';

function response(messages: HistoryMessageItem[], extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ ok: true, messages, hasMore: false, ...extra }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function cachedState(sessionId: string, content: string): HistoryState {
  return {
    sessionId,
    loading: false,
    messages: [{ messageId: `m_${content}`, msgType: 'text', content, createTime: 1 }],
    hasMore: false,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface RoutedCall {
  url: string;
  init?: RequestInit;
  resolve: (value: Response) => void;
}

/** Routes list/cards/reactions fetches so card batches are controllable. */
function routedFetch() {
  const history: RoutedCall[] = [];
  const cards: RoutedCall[] = [];
  const fetchImpl = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/history/cards')) {
      return new Promise<Response>(resolve => cards.push({ url: u, init, resolve }));
    }
    if (u.includes('/history/reactions')) {
      return Promise.resolve(new Response(JSON.stringify({ ok: true, reactionsByMessageId: {} }), { status: 200 }));
    }
    return new Promise<Response>(resolve => history.push({ url: u, init, resolve }));
  });
  return { fetchImpl, history, cards };
}

function cardsResponse(cardsByMessageId: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ok: true, cardsByMessageId }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const goodCard = { schema: '2.0', elements: [{ tag: 'markdown', content: 'card' }] };

describe('session history SWR controller', () => {
  let renderer: ReactTestRenderer | undefined;
  let api: ReturnType<typeof useSessionHistoryState>;

  function Harness(): null {
    api = useSessionHistoryState();
    return null;
  }

  beforeEach(async () => {
    sessionHistoryLruCache.clear();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Harness));
    });
  });

  afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    sessionHistoryLruCache.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('always silently revalidates a cached page on open even when row activity/revision match', async () => {
    // Regression for review #2: the daemon historyRevision is process-local and
    // is not pushed onto already-composed browser rows on every bump, so a
    // revision-equality skip could keep pre-edit/pre-recall content forever.
    const fetchSpy = vi.fn(() => Promise.resolve(response([{ messageId: 'm_new', msgType: 'text', content: 'new' }])));
    vi.stubGlobal('fetch', fetchSpy);
    sessionHistoryLruCache.put('s-activity', {
      ...cachedState('s-activity', 'validated'),
      activityAt: 100,
      historyRevision: 1,
      needsRevalidate: false,
    }, false);

    await act(async () => api.openHistoryModal({ sessionId: 's-activity', provider: 'lark', lastMessageAt: 100, historyRevision: 1 }));
    // The cached page is painted immediately and a silent refresh is always issued.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('refresh=1');
    await flush();
    expect(api.historyState?.messages[0]?.content).toBe('new');
    expect(api.historyState?.needsRevalidate).toBe(false);
  });

  it('records the row activity/revision onto the revalidated state', async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(response([{ messageId: 'm_edited', msgType: 'text', content: 'edited remotely' }])));
    vi.stubGlobal('fetch', fetchSpy);
    sessionHistoryLruCache.put('s-revision', {
      ...cachedState('s-revision', 'before edit'),
      activityAt: 100,
      historyRevision: 1,
      needsRevalidate: false,
    }, false);
    await act(async () => api.openHistoryModal({
      sessionId: 's-revision', provider: 'lark', lastMessageAt: 100, historyRevision: 2,
    }));
    await flush();
    expect(api.historyState?.activityAt).toBe(100);
    expect(api.historyState?.historyRevision).toBe(2);
    expect(api.historyState?.messages[0]?.content).toBe('edited remotely');
  });

  it('does not let an in-flight revalidation delete a newer warm tail or roll back a newer edit', async () => {
    sessionHistoryLruCache.put('s-concurrent', {
      sessionId: 's-concurrent', loading: false, hasMore: false, needsRevalidate: true,
      messages: [
        { messageId: 'm_old', msgType: 'text', content: 'local-edit', createTime: 1000, updated: true, updateTime: 5000 },
        { messageId: 'm_warm_tail', msgType: 'text', content: 'warm-new-message', createTime: 2000, liveTail: true },
      ],
    }, false);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(response([
      { messageId: 'm_old', msgType: 'text', content: 'stale-remote', createTime: 1000, updated: true, updateTime: 3000 },
    ]))));

    await act(async () => api.openHistoryById('s-concurrent'));
    expect(api.historyState?.messages.map(message => message.messageId)).toEqual(['m_old', 'm_warm_tail']);
    await flush();
    expect(api.historyState?.messages.map(message => [message.messageId, message.content])).toEqual([
      ['m_old', 'local-edit'],
      ['m_warm_tail', 'warm-new-message'],
    ]);
  });

  it('keeps a liveTail message whose createTime is older than the remote newest item', async () => {
    // Review #5: createTime must not decide concurrency. A delayed live event can
    // carry an older timestamp than the stale in-flight remote page's newest.
    sessionHistoryLruCache.put('s-delayed', {
      sessionId: 's-delayed', loading: false, hasMore: false, needsRevalidate: true,
      messages: [
        { messageId: 'm_base', msgType: 'text', content: 'base', createTime: 500 },
        { messageId: 'm_delayed', msgType: 'text', content: 'delayed', createTime: 1000, liveTail: true },
      ],
    }, false);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(response([
      { messageId: 'm_base', msgType: 'text', content: 'base', createTime: 500 },
      { messageId: 'm_remote_new', msgType: 'text', content: 'remote-new', createTime: 2000 },
    ]))));

    await act(async () => api.openHistoryById('s-delayed'));
    await flush();
    // Identity decides retention; createTime still decides order, so the older
    // delayed question sorts before the newer remote answer.
    expect(api.historyState?.messages.map(message => message.messageId)).toEqual([
      'm_base', 'm_delayed', 'm_remote_new',
    ]);
  });

  it('does not duplicate a liveTail that also qualifies as preservedOlder', async () => {
    sessionHistoryLruCache.put('s-dup', {
      sessionId: 's-dup', loading: false, hasMore: true, pageToken: 'tok',
      messages: [
        { messageId: 'm_oldpage', msgType: 'text', content: 'old-page', createTime: 1 },
        { messageId: 'm_live', msgType: 'text', content: 'live-boundary', createTime: 1000, liveTail: true },
      ],
    } as any, true);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(response([
      { messageId: 'm_remote_a', msgType: 'text', content: 'remote-a', createTime: 1000 },
    ]))));

    await act(async () => api.openHistoryById('s-dup'));
    await flush();
    const ids = api.historyState?.messages.map(message => message.messageId) ?? [];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('m_live');
  });

  it('strips liveTail once a remote page confirms the id, so a later window cannot resurrect it', async () => {
    sessionHistoryLruCache.put('s-confirm', {
      sessionId: 's-confirm', loading: false, hasMore: false,
      messages: [{
        messageId: 'm_a', msgType: 'text', content: 'newer-local', createTime: 1000,
        updated: true, updateTime: 5000, liveTail: true,
      }],
    } as any, false);
    let page = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/history/reactions')) {
        return new Response(JSON.stringify({ ok: true, reactionsByMessageId: {} }), { status: 200 });
      }
      if (url.includes('/history/cards')) {
        return new Response(JSON.stringify({ ok: true, cardsByMessageId: {} }), { status: 200 });
      }
      const pages = [
        [{ messageId: 'm_a', msgType: 'text', content: 'older-remote', createTime: 1000, updated: true, updateTime: 3000 }],
        [{ messageId: 'm_b', msgType: 'text', content: 'b', createTime: 2000 }],
      ];
      const messages = pages[Math.min(page, pages.length - 1)];
      page += 1;
      return response(messages);
    }));

    await act(async () => api.openHistoryById('s-confirm'));
    await flush();
    expect(api.historyState?.messages[0]?.content).toBe('newer-local');
    await act(async () => api.refreshHistoryModal('s-confirm'));
    await flush();
    const ids = api.historyState?.messages.map(message => message.messageId) ?? [];
    expect(ids).not.toContain('m_a');
  });

  it('keeps an exact full card when the remote returns a same-version simplified card', async () => {
    sessionHistoryLruCache.put('s-card-version', {
      sessionId: 's-card-version', loading: false, hasMore: false, needsRevalidate: true,
      messages: [{
        messageId: 'm_card', msgType: 'interactive', content: 'full', createTime: 1000, updateTime: 5000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'exact' }] },
      }],
    } as any, false);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(response([
      {
        messageId: 'm_card', msgType: 'interactive', content: 'simplified', createTime: 1000, updateTime: 5000,
        card: { schema: 'simplified' },
      },
    ]))));
    await act(async () => api.openHistoryById('s-card-version'));
    await flush();
    const card = api.historyState?.messages.find(m => m.messageId === 'm_card')?.card;
    expect(card?.schema).toBe('2.0');
  });

  it('shows a cache hit immediately, revalidates in the background, and drops a late prior-session response', async () => {
    sessionHistoryLruCache.put('s-a', cachedState('s-a', 'old-a'), false);
    sessionHistoryLruCache.put('s-b', cachedState('s-b', 'old-b'), false);
    const calls: Array<{ url: string; init?: RequestInit; resolve: (value: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>(resolve => {
      calls.push({ url: String(url), init, resolve });
    })));

    await act(async () => api.openHistoryById('s-a'));
    expect(api.historyState?.messages[0]?.content).toBe('old-a');
    expect(api.historyState?.loading).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('limit=25');
    expect(calls[0]?.url).toContain('refresh=1');

    await act(async () => api.openHistoryById('s-b'));
    expect(api.historyState?.sessionId).toBe('s-b');
    expect(api.historyState?.messages[0]?.content).toBe('old-b');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.init?.signal?.aborted).toBe(true);

    await act(async () => {
      calls[0]!.resolve(response([{ messageId: 'm_new_a', content: 'new-a', msgType: 'text' }]));
    });
    await flush();
    expect(api.historyState?.sessionId).toBe('s-b');
    expect(api.historyState?.messages[0]?.content).toBe('old-b');

    await act(async () => {
      calls[1]!.resolve(response([{ messageId: 'm_new_b', content: 'new-b', msgType: 'text' }]));
    });
    await flush();
    expect(api.historyState?.sessionId).toBe('s-b');
    expect(api.historyState?.messages.map(message => message.content)).toEqual(['new-b']);
  });

  it('uses one cold initial request and does not start SWR without a cache hit', async () => {
    const calls: Array<{ url: string; resolve: (value: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => new Promise<Response>(resolve => {
      calls.push({ url: String(url), resolve });
    })));
    await act(async () => api.openHistoryById('s-cold'));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('limit=25');
    expect(calls[0]?.url).toContain('cache=prefer');

    await act(async () => {
      calls[0]!.resolve(response([{ messageId: 'm_cold', content: 'cold-page', msgType: 'text' }]));
    });
    await flush();
    expect(api.historyState?.messages[0]?.content).toBe('cold-page');
    expect(calls).toHaveLength(1);
  });

  it('batches unresolved interactive card ids into one /history/cards call and fills by id', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-cards'));
    await act(async () => {
      router.history[0]!.resolve(response([
        { messageId: 'om_a', msgType: 'interactive', content: 'fallback-a' },
        { messageId: 'om_b', msgType: 'interactive', content: 'fallback-b' },
        { messageId: 'om_c', msgType: 'interactive', content: 'resolved-c', card: goodCard as any },
      ], { deferredCardCount: 2 }));
    });
    await flush();

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);
    expect(router.cards[0]!.url).toContain('/history/cards?');
    const ids = new URL(router.cards[0]!.url, 'http://x').searchParams.get('messageIds')?.split(',') ?? [];
    expect(ids.sort()).toEqual(['om_a', 'om_b']);

    await act(async () => {
      router.cards[0]!.resolve(cardsResponse({ om_a: { card: goodCard, content: 'hydrated-a' } }));
    });
    await flush();
    const a = api.historyState?.messages.find(m => m.messageId === 'om_a');
    // Content stays the list-provided text; only the structured card is filled.
    expect(a?.content).toBe('fallback-a');
    expect(a?.card).toBeDefined();
    // om_b was not returned by the server: stays fallback.
    expect(api.historyState?.messages.find(m => m.messageId === 'om_b')?.content).toBe('fallback-b');
    // Already-resolved card is untouched.
    expect(api.historyState?.messages.find(m => m.messageId === 'om_c')?.content).toBe('resolved-c');
  });

  it('drops an earlier response based on a stale latest cursor instead of creating a message gap', async () => {
    const calls: Array<{ url: string; resolve: (value: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => new Promise<Response>(resolve => {
      calls.push({ url: String(url), resolve });
    })));
    const range = (first: number, last: number): HistoryMessageItem[] => Array.from(
      { length: last - first + 1 },
      (_, index) => ({ messageId: `m${first + index}`, content: `m${first + index}`, createTime: first + index }),
    );

    await act(async () => api.openHistoryById('s-refresh-race'));
    await act(async () => {
      calls[0]!.resolve(response(range(20, 44), { hasMore: true, pageToken: 'before-20-v1' }));
    });
    await flush();
    await act(async () => { void api.refreshHistoryModal('s-refresh-race'); });
    await act(async () => api.loadMoreSessionHistory());
    expect(calls).toHaveLength(3);

    await act(async () => {
      calls[1]!.resolve(response(range(21, 45), { hasMore: true, pageToken: 'before-21-v2' }));
    });
    await flush();
    await act(async () => {
      calls[2]!.resolve(response(range(0, 19), { hasMore: false }));
    });
    await flush();
    expect(api.historyState?.messages.map(message => message.messageId)).toEqual(range(21, 45).map(message => message.messageId));
    expect(api.historyState?.pageToken).toBe('before-21-v2');
    expect(api.historyState?.loadingMore).toBe(false);
    expect(sessionHistoryLruCache.get('s-refresh-race')?.state.messages.map(message => message.messageId))
      .toEqual(range(21, 45).map(message => message.messageId));

    // The retry uses the refreshed cursor and includes the former boundary m20.
    await act(async () => api.loadMoreSessionHistory());
    expect(calls[3]?.url).toContain('before-21-v2');
    await act(async () => {
      calls[3]!.resolve(response(range(0, 20), { hasMore: false }));
    });
    await flush();
    expect(api.historyState?.messages.map(message => message.messageId)).toEqual(range(0, 45).map(message => message.messageId));
  });

  it('starts a fresh request for same-tick open-close-reopen instead of reusing an aborted initial', async () => {
    const calls: Array<{ url: string; init?: RequestInit; resolve: (value: Response) => void; reject: (error: Error) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      calls.push({ url: String(url), init, resolve, reject });
    })));
    await act(async () => {
      api.openHistoryById('s-fast-reopen');
      api.closeHistoryModal();
      api.openHistoryById('s-fast-reopen');
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
    expect(calls[1]?.init?.signal?.aborted).toBe(false);
    await act(async () => calls[0]!.reject(new DOMException('aborted', 'AbortError')));
    await flush();
    expect(api.historyState?.loading).toBe(true);
    expect(api.historyState?.error).toBeUndefined();
    await act(async () => {
      calls[1]!.resolve(response([{ messageId: 'm_reopened', content: 'reopened' }]));
    });
    await flush();
    expect(api.historyState?.messages[0]?.content).toBe('reopened');
    expect(api.historyState?.error).toBeUndefined();
  });

  it('aborts an immediate open-close even before the loading state commits', async () => {
    const calls: Array<{ url: string; init?: RequestInit; resolve: (value: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>(resolve => {
      calls.push({ url: String(url), init, resolve });
    })));
    await act(async () => {
      api.openHistoryById('s-fast-close');
      api.closeHistoryModal();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
    expect(api.historyState).toBeNull();

    // Closing must also release the foreground gate for later idle work.
    const { sessionHistoryRequests } = await import('../src/dashboard/web/session-history/history-client.js');
    sessionHistoryRequests.preload('s-after-close');
    expect(calls).toHaveLength(2);
    calls[0]!.resolve(response([{ messageId: 'm_late', content: 'late' }]));
    calls[1]!.resolve(response([]));
    await flush();
    expect(api.historyState).toBeNull();
  });

  it('does not issue card hydration after close before the debounce fires', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-close-early'));
    await act(async () => {
      router.history[0]!.resolve(response([{ messageId: 'om_card', msgType: 'interactive', content: 'fb' }]));
    });
    await flush();
    await act(async () => api.closeHistoryModal());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(router.cards).toHaveLength(0);
  });

  it('aborts an in-flight card batch when the modal closes', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-close-inflight'));
    await act(async () => {
      router.history[0]!.resolve(response([{ messageId: 'om_card', msgType: 'interactive', content: 'fb' }]));
    });
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);
    const signal = router.cards[0]!.init?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(false);
    await act(async () => api.closeHistoryModal());
    expect(signal?.aborted).toBe(true);
  });

  it('re-hydrates unresolved cards from older segments after a browser-cache restore', async () => {
    const cached: HistoryState = {
      sessionId: 's-restore',
      loading: false,
      hasMore: true,
      pageToken: 'next-tok',
      messages: [
        { messageId: 'om_old_card', msgType: 'interactive', content: 'old-fallback', createTime: 1 },
        { messageId: 'om_latest', msgType: 'text', content: 'latest', createTime: 2 },
      ],
    };
    sessionHistoryLruCache.put('s-restore', cached, true);

    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-restore'));
    await flush();

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);
    const ids = new URL(router.cards[0]!.url, 'http://x').searchParams.get('messageIds')?.split(',') ?? [];
    expect(ids).toContain('om_old_card');

    await act(async () => {
      router.cards[0]!.resolve(cardsResponse({ om_old_card: { card: goodCard, content: 'old-hydrated' } }));
    });
    await flush();
    const patched = api.historyState?.messages.find(m => m.messageId === 'om_old_card');
    // Content is owned by the cached list state and is preserved; only card fills.
    expect(patched?.content).toBe('old-fallback');
    expect(patched?.card).toBeDefined();

    // SWR revalidation request should be settled too.
    await act(async () => { router.history[0]?.resolve(response(cached.messages)); });
    await flush();
  });

  it('re-hydrates an older partial card via LRU-restored deferredCardIds and clears it', async () => {
    const partialCard = { schema: '1.0', elements: [[{ tag: 'text', text: { content: 'simplified' } }]] };
    const cached: HistoryState = {
      sessionId: 's-lru-deferred',
      loading: false,
      hasMore: true,
      pageToken: 'next-tok',
      deferredCardIds: ['om_old_partial'],
      messages: [
        // PreservedOlder segment: already carries a partial card, so the plain
        // `!card` scan would skip it; only deferredCardIds revives it.
        { messageId: 'om_old_partial', msgType: 'interactive', content: 'format-a', card: partialCard as any, createTime: 1 },
        { messageId: 'om_latest', msgType: 'text', content: 'latest', createTime: 2 },
      ],
    };
    sessionHistoryLruCache.put('s-lru-deferred', cached, true);

    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-lru-deferred'));
    await flush();

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);
    const ids = new URL(router.cards[0]!.url, 'http://x').searchParams.get('messageIds')?.split(',') ?? [];
    expect(ids).toContain('om_old_partial');

    const fullCard = { schema: '2.0', elements: [{ tag: 'markdown', content: 'full' }] };
    await act(async () => {
      router.cards[0]!.resolve(cardsResponse({ om_old_partial: { card: fullCard } }));
    });
    await flush();
    const msg = api.historyState?.messages.find(m => m.messageId === 'om_old_partial');
    expect(msg?.card?.schema).toBe('2.0');
    // The successfully hydrated id is cleared from deferredCardIds and survives
    // the LRU projection (stateForCache) on the next cache write.
    expect(api.historyState?.deferredCardIds).not.toContain('om_old_partial');
    const persisted = sessionHistoryLruCache.get('s-lru-deferred');
    expect(persisted?.state.deferredCardIds ?? []).not.toContain('om_old_partial');

    await act(async () => { router.history[0]?.resolve(response(cached.messages)); });
    await flush();
  });

  it('retries a failed card batch and patches once the retry succeeds', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-retry-cards'));
    await act(async () => {
      router.history[0]!.resolve(response([{ messageId: 'om_a', msgType: 'interactive', content: 'fb' }]));
    });
    await flush();

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);
    await act(async () => {
      router.cards[0]!.resolve(new Response('{}', { status: 500 }));
    });
    await flush();

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(2);
    await act(async () => {
      router.cards[1]!.resolve(cardsResponse({ om_a: { card: goodCard, content: 'hydrated' } }));
    });
    await flush();
    const retried = api.historyState?.messages.find(m => m.messageId === 'om_a');
    expect(retried?.content).toBe('fb');
    expect(retried?.card).toBeDefined();
  });

  it('keeps hydration intent for an id that overlaps an in-flight batch and sends a follow-up', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-overlap'));
    await act(async () => {
      router.history[0]!.resolve(response([{ messageId: 'om_a', msgType: 'interactive', content: 'fb' }]));
    });
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);

    // A newer refresh reports the same unresolved card while batch A is in flight.
    await act(async () => { void api.refreshHistoryModal('s-overlap'); });
    await act(async () => {
      router.history[1]!.resolve(response([{ messageId: 'om_a', msgType: 'interactive', content: 'fb2' }]));
    });
    await flush();

    // Batch A returns no card (budget/degraded). The overlapping intent must
    // survive and trigger a follow-up batch rather than being suppressed.
    await act(async () => {
      router.cards[0]!.resolve(cardsResponse({}));
    });
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards.length).toBeGreaterThanOrEqual(2);

    const followUp = router.cards[router.cards.length - 1]!;
    await act(async () => {
      followUp.resolve(cardsResponse({ om_a: { card: goodCard, content: 'hydrated' } }));
    });
    await flush();
    expect(api.historyState?.messages.find(m => m.messageId === 'om_a')?.card).toBeDefined();
  });

  it('preserves a re-armed replace generation so an overlapping follow-up can replace the partial card', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    const partialCard = { schema: '1.0', elements: [{ tag: 'markdown', content: 'partial' }] };
    const fullCard = { schema: '2.0', elements: [{ tag: 'markdown', content: 'full' }] };
    await act(async () => api.openHistoryById('s-replace-generation'));
    await act(async () => router.history[0]!.resolve(response([
      { messageId: 'om_a', msgType: 'interactive', content: 'fb1', card: partialCard as any },
    ], { deferredCardIds: ['om_a'], deferredCardCount: 1 })));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);

    await act(async () => { void api.refreshHistoryModal('s-replace-generation'); });
    await act(async () => router.history[1]!.resolve(response([
      { messageId: 'om_a', msgType: 'interactive', content: 'fb2', card: partialCard as any },
    ], { deferredCardIds: ['om_a'], deferredCardCount: 1 })));
    // A's content CAS fails, and its cleanup must not consume B's replace nonce.
    await act(async () => router.cards[0]!.resolve(cardsResponse({ om_a: { card: fullCard } })));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(2);
    await act(async () => router.cards[1]!.resolve(cardsResponse({ om_a: { card: fullCard } })));
    await flush();
    const message = api.historyState?.messages[0];
    expect(message?.content).toBe('fb2');
    expect(message?.card?.schema).toBe('2.0');
    expect(api.historyState?.deferredCardIds ?? []).toEqual([]);
  });

  it('discards a stale card batch whose base content a newer refresh changed (R3-2 CAS)', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-cas'));
    await act(async () => {
      router.history[0]!.resolve(response([{ messageId: 'om_a', msgType: 'interactive', content: 'older-fallback' }]));
    });
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);

    // Newer refresh lands while the old batch is in flight and changes content.
    await act(async () => { void api.refreshHistoryModal('s-cas'); });
    await act(async () => {
      router.history[1]!.resolve(response([{ messageId: 'om_a', msgType: 'interactive', content: 'newer-useful-fallback' }]));
    });
    await flush();

    // The stale batch resolves afterwards.
    await act(async () => {
      router.cards[0]!.resolve(cardsResponse({ om_a: { card: goodCard, content: 'stale-card' } }));
    });
    await flush();
    const msg = api.historyState?.messages.find(m => m.messageId === 'om_a');
    expect(msg?.content).toBe('newer-useful-fallback');
    expect(msg?.card).toBeUndefined();
  });

  it('discards a stale same-text batch whose updateTime advanced (R4 version CAS)', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-cas-time'));
    await act(async () => {
      router.history[0]!.resolve(response([{ messageId: 'om_a', msgType: 'interactive', content: 'same-fallback', updateTime: 1000 }]));
    });
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);

    // Newer refresh keeps identical text but bumps updateTime (card version).
    await act(async () => { void api.refreshHistoryModal('s-cas-time'); });
    await act(async () => {
      router.history[1]!.resolve(response([{ messageId: 'om_a', msgType: 'interactive', content: 'same-fallback', updateTime: 2000 }]));
    });
    await flush();

    await act(async () => {
      router.cards[0]!.resolve(cardsResponse({ om_a: { card: goodCard, content: 'stale-v1' } }));
    });
    await flush();
    const msg = api.historyState?.messages.find(m => m.messageId === 'om_a');
    expect(msg?.updateTime).toBe(2000);
    expect(msg?.card).toBeUndefined();
  });

  it('hydrates a server-deferred Format A card that already has a partial card and replaces it', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-deferred-partial'));
    const partialCard = { schema: '1.0', elements: [[{ tag: 'text', text: { content: 'simplified' } }]] };
    await act(async () => {
      router.history[0]!.resolve(response([
        { messageId: 'om_deferred', msgType: 'interactive', content: 'format-a', card: partialCard as any },
      ], { deferredCardCount: 1, deferredCardIds: ['om_deferred'] }));
    });
    await flush();

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);
    const ids = new URL(router.cards[0]!.url, 'http://x').searchParams.get('messageIds')?.split(',') ?? [];
    expect(ids).toContain('om_deferred');

    const fullCard = { schema: '2.0', elements: [{ tag: 'markdown', content: 'full-resolution' }] };
    await act(async () => {
      router.cards[0]!.resolve(cardsResponse({ om_deferred: { card: fullCard } }));
    });
    await flush();
    const msg = api.historyState?.messages.find(m => m.messageId === 'om_deferred');
    expect(msg?.card?.schema).toBe('2.0');
    expect(msg?.card?.elements[0]).toMatchObject({ content: 'full-resolution' });
  });

  it('reconciles a latest deferred id resolved by refresh and does not rehydrate it after reopen', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    const fullCard = { schema: '2.0', elements: [{ tag: 'markdown', content: 'full' }] };
    await act(async () => api.openHistoryById('s-refresh-reconcile'));
    await act(async () => router.history[0]!.resolve(response([
      { messageId: 'om_a', msgType: 'interactive', content: 'partial', card: { schema: '1.0', elements: [] } as any },
    ], { deferredCardIds: ['om_a'], deferredCardCount: 1 })));

    await act(async () => { void api.refreshHistoryModal('s-refresh-reconcile'); });
    await act(async () => router.history[1]!.resolve(response([
      { messageId: 'om_a', msgType: 'interactive', content: 'resolved', card: fullCard as any },
    ])));
    expect(api.historyState?.deferredCardIds ?? []).toEqual([]);
    expect(api.historyState?.deferredCardCount).toBe(0);

    await act(async () => api.closeHistoryModal());
    await act(async () => api.openHistoryById('s-refresh-reconcile'));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(router.cards).toHaveLength(0);
    await act(async () => router.history[2]!.resolve(response([
      { messageId: 'om_a', msgType: 'interactive', content: 'resolved', card: fullCard as any },
    ])));
    await flush();
  });

  it('rejects an old replace batch when refresh changes card identity without changing content or updateTime', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    const partial = { schema: '1.0', elements: [{ tag: 'markdown', content: 'partial-a' }] };
    const fresh = { schema: '2.0', elements: [{ tag: 'markdown', content: 'fresh-full-b' }] };
    const stale = { schema: '2.0', elements: [{ tag: 'markdown', content: 'stale-old-a' }] };
    await act(async () => api.openHistoryById('s-card-identity-cas'));
    await act(async () => router.history[0]!.resolve(response([
      { messageId: 'om_a', msgType: 'interactive', content: 'same', updateTime: 1000, card: partial as any },
    ], { deferredCardIds: ['om_a'], deferredCardCount: 1 })));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);

    await act(async () => { void api.refreshHistoryModal('s-card-identity-cas'); });
    await act(async () => router.history[1]!.resolve(response([
      { messageId: 'om_a', msgType: 'interactive', content: 'same', updateTime: 1000, card: fresh as any },
    ])));
    expect(api.historyState?.messages[0]?.card?.elements[0]).toMatchObject({ content: 'fresh-full-b' });

    await act(async () => router.cards[0]!.resolve(cardsResponse({ om_a: { card: stale } })));
    await flush();
    expect(api.historyState?.messages[0]?.card?.elements[0]).toMatchObject({ content: 'fresh-full-b' });
    expect(api.historyState?.deferredCardIds ?? []).toEqual([]);
    expect(sessionHistoryLruCache.get('s-card-identity-cas')?.state.messages[0]?.card?.elements[0])
      .toMatchObject({ content: 'fresh-full-b' });
  });

  it('skips deleted interactive messages when collecting card ids (P3)', async () => {
    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-deleted-card'));
    await act(async () => {
      router.history[0]!.resolve(response([
        { messageId: 'om_live', msgType: 'interactive', content: 'fb' },
        { messageId: 'om_deleted', msgType: 'interactive', content: 'fb', deleted: true },
      ]));
    });
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const ids = new URL(router.cards[0]!.url, 'http://x').searchParams.get('messageIds')?.split(',') ?? [];
    expect(ids).toEqual(['om_live']);
  });

  it('still hydrates cards when a manual refresh within the debounce window fails', async () => {    vi.useFakeTimers();
    const router = routedFetch();
    vi.stubGlobal('fetch', router.fetchImpl);
    await act(async () => api.openHistoryById('s-refresh-fail'));
    await act(async () => {
      router.history[0]!.resolve(response([{ messageId: 'om_a', msgType: 'interactive', content: 'fb' }]));
    });
    await flush();

    await act(async () => { void api.refreshHistoryModal('s-refresh-fail'); });
    const refresh = router.history[1]!;
    expect(refresh.url).toContain('refresh=1');
    await act(async () => {
      refresh.resolve(new Response('{}', { status: 500 }));
    });
    await flush();

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(router.cards).toHaveLength(1);
    await act(async () => {
      router.cards[0]!.resolve(cardsResponse({ om_a: { card: goodCard, content: 'hydrated' } }));
    });
    await flush();
    expect(api.historyState?.messages.find(m => m.messageId === 'om_a')?.card).toBeDefined();
  });

  it('hydrates the boundary-adjacent newest twelve of an earlier segment, not its oldest', async () => {
    const reactionUrls: string[] = [];
    const historyCalls: Array<{ url: string; resolve: (r: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('/history/reactions')) {
        reactionUrls.push(u);
        return Promise.resolve(new Response(JSON.stringify({ ok: true, reactionsByMessageId: {} }), { status: 200 }));
      }
      return new Promise<Response>(resolve => historyCalls.push({ url: u, resolve }));
    }));
    const range = (first: number, last: number): HistoryMessageItem[] => Array.from(
      { length: last - first + 1 },
      (_, index) => ({ messageId: `om_${first + index}`, content: `m${first + index}`, createTime: first + index }),
    );

    await act(async () => api.openHistoryById('s-reaction-direction'));
    await act(async () => {
      historyCalls[0]!.resolve(response(range(20, 44), { hasMore: true, pageToken: 'before-20' }));
    });
    await flush();

    await act(async () => api.loadMoreSessionHistory());
    expect(historyCalls).toHaveLength(2);
    await act(async () => {
      historyCalls[1]!.resolve(response(range(0, 29), { hasMore: false }));
    });
    await flush();

    const olderReactionUrl = reactionUrls.at(-1) ?? '';
    const ids = new URL(olderReactionUrl, 'http://x').searchParams.get('messageIds')?.split(',') ?? [];
    // Anchor-preserving prepend makes the newest end of the older segment the
    // first messages reached while scrolling up from the junction.
    expect(ids).toEqual(Array.from({ length: 12 }, (_, i) => `om_${18 + i}`));
  });

  it('never requests reaction hydration for a protected message id', async () => {
    const reactionUrls: string[] = [];
    const historyCalls: Array<{ url: string; resolve: (r: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('/history/reactions')) {
        reactionUrls.push(u);
        return Promise.resolve(new Response(JSON.stringify({ ok: true, reactionsByMessageId: {} }), { status: 200 }));
      }
      return new Promise<Response>(resolve => historyCalls.push({ url: u, resolve }));
    }));

    await act(async () => api.openHistoryById('s-protected-reactions'));
    await act(async () => {
      historyCalls[0]!.resolve(response([
        { messageId: 'om_protected', msgType: 'text', content: 'masked', createTime: 1, protectedRedacted: true },
        { messageId: 'om_normal', msgType: 'text', content: 'normal', createTime: 2 },
      ], { hasMore: false }));
    });
    await flush();

    expect(reactionUrls.length).toBeGreaterThan(0);
    const ids = new URL(reactionUrls[0]!, 'http://x').searchParams.get('messageIds')?.split(',') ?? [];
    expect(ids).toContain('om_normal');
    expect(ids).not.toContain('om_protected');
  });

  it('derives hydration ids from reconciled rows when the sticky mask lives only on the cache', async () => {
    const reactionUrls: string[] = [];
    const historyCalls: Array<{ url: string; resolve: (r: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('/history/reactions')) {
        reactionUrls.push(u);
        return Promise.resolve(new Response(JSON.stringify({ ok: true, reactionsByMessageId: {} }), { status: 200 }));
      }
      return new Promise<Response>(resolve => historyCalls.push({ url: u, resolve }));
    }));

    // LRU current row is protected (older cached shape, reactions undefined).
    sessionHistoryLruCache.put('s-sticky-hydration', {
      sessionId: 's-sticky-hydration', loading: false, hasMore: false,
      messages: [
        { messageId: 'om_sticky_protected', msgType: 'text', content: '[受保护的查询结果：仅可查询脱敏投递状态]', createTime: 1, protectedRedacted: true },
        { messageId: 'om_sticky_normal', msgType: 'text', content: 'normal', createTime: 2 },
      ],
    }, false);

    await act(async () => api.openHistoryModal({ sessionId: 's-sticky-hydration', provider: 'lark' }));
    // Fresh remote returns the protected id UNFLAGGED; the sticky merge keeps the mask.
    await act(async () => {
      historyCalls[0]!.resolve(response([
        { messageId: 'om_sticky_protected', msgType: 'text', content: 'raw unflagged', createTime: 1 },
        { messageId: 'om_sticky_normal', msgType: 'text', content: 'normal', createTime: 2 },
      ], { hasMore: false }));
    });
    await flush();

    const allIds = reactionUrls.flatMap(u => new URL(u, 'http://x').searchParams.get('messageIds')?.split(',') ?? []);
    expect(allIds).not.toContain('om_sticky_protected');
    expect(allIds).toContain('om_sticky_normal');
  });

  it('sanitizes residual protected card/children/reactions when the initial page is applied', async () => {
    const historyCalls: Array<{ url: string; resolve: (r: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('/history/reactions')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, reactionsByMessageId: {} }), { status: 200 }));
      }
      return new Promise<Response>(resolve => historyCalls.push({ url: u, resolve }));
    }));

    await act(async () => api.openHistoryById('s-initial-sanitize'));
    await act(async () => {
      historyCalls[0]!.resolve(response([
        {
          messageId: 'om_initial_protected', msgType: 'interactive', content: 'masked', createTime: 1,
          protectedRedacted: true,
          card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'INITIAL_CARD_SECRET' }] } as any,
          children: [{ messageId: 'om_initial_child', content: 'INITIAL_CHILD_SECRET' }] as any,
          reactions: [{ emojiType: 'OK', operators: [{ id: 'ou_initial_op' }] }] as any,
        },
      ], { hasMore: false }));
    });
    await flush();

    const committed = JSON.stringify(api.historyState?.messages ?? []);
    expect(committed).not.toContain('INITIAL_CARD_SECRET');
    expect(committed).not.toContain('INITIAL_CHILD_SECRET');
    expect(committed).not.toContain('ou_initial_op');
    const row = api.historyState?.messages.find(m => m.messageId === 'om_initial_protected');
    expect(row?.card).toBeUndefined();
    expect(row?.children).toBeUndefined();
    expect(row?.reactions).toEqual([]);
  });

  it('sanitizes residual protected structure when an older page is prepended', async () => {
    const historyCalls: Array<{ url: string; resolve: (r: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('/history/reactions')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, reactionsByMessageId: {} }), { status: 200 }));
      }
      return new Promise<Response>(resolve => historyCalls.push({ url: u, resolve }));
    }));

    await act(async () => api.openHistoryById('s-older-sanitize'));
    await act(async () => {
      historyCalls[0]!.resolve(response([
        { messageId: 'om_newest', msgType: 'text', content: 'newest', createTime: 20 },
      ], { hasMore: true, pageToken: 'before-20' }));
    });
    await flush();

    await act(async () => api.loadMoreSessionHistory());
    expect(historyCalls).toHaveLength(2);
    await act(async () => {
      historyCalls[1]!.resolve(response([
        {
          messageId: 'om_older_protected', msgType: 'interactive', content: 'masked', createTime: 1,
          protectedRedacted: true,
          card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'OLDER_CARD_SECRET' }] } as any,
          children: [{ messageId: 'om_older_child', content: 'OLDER_CHILD_SECRET' }] as any,
          reactions: [{ emojiType: 'OK', operators: [{ id: 'ou_older_op' }] }] as any,
        },
      ], { hasMore: false }));
    });
    await flush();

    const committed = JSON.stringify(api.historyState?.messages ?? []);
    expect(committed).not.toContain('OLDER_CARD_SECRET');
    expect(committed).not.toContain('OLDER_CHILD_SECRET');
    expect(committed).not.toContain('ou_older_op');
    const row = api.historyState?.messages.find(m => m.messageId === 'om_older_protected');
    expect(row?.card).toBeUndefined();
    expect(row?.children).toBeUndefined();
    expect(row?.reactions).toEqual([]);
    // The older row is prepended ahead of the newest row.
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['om_older_protected', 'om_newest']);
  });
});

describe('preserveConcurrentHistoryUpdates protected stickiness', () => {
  const MASK = '[受保护的查询结果：仅可查询脱敏投递状态]';
  const SECRET = 'BROWSER_RESURRECT_SECRET_5623';

  it('keeps an already-protected row collapsed even when a higher-version unflagged remote arrives', () => {
    const current: HistoryMessageItem = {
      messageId: 'om_protected',
      msgType: 'interactive',
      content: MASK,
      createTime: 100,
      updateTime: 1000,
      protectedRedacted: true,
      parentId: 'om_parent_leak',
      rootId: 'om_root_leak',
      threadId: 'om_thread_leak',
      mentions: [{ id: 'ou_mention_leak', name: 'leak' } as any],
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: SECRET }] } as any,
      children: [{ messageId: 'om_child_leak', content: SECRET, msgType: 'text' }] as any,
      reactions: [{ emojiType: 'THUMBSUP', operators: [{ id: 'ou_reaction_operator', name: 'Reaction Secret' }] }] as any,
      parts: [
        { type: 'text', text: MASK },
        { type: 'paragraph', children: [
          { type: 'text', text: SECRET },
          { type: 'image', imageKey: 'img_secret_key' },
        ] },
        { type: 'file', fileKey: 'file_secret_key', fileName: 'secret.bin' },
        { type: 'quote', parentId: 'om_quote_leak' },
        { type: 'merge_forward', messageId: 'om_merge_leak', title: SECRET },
      ],
    };
    // A later remote page / re-fetch carries an unflagged, higher updateTime body.
    const remote: HistoryMessageItem = {
      messageId: 'om_protected',
      msgType: 'text',
      content: SECRET,
      createTime: 100,
      updateTime: 9999,
      parts: [{ type: 'text', text: SECRET }],
    };

    const [merged] = preserveConcurrentHistoryUpdates([remote], [current]);
    expect(merged.protectedRedacted).toBe(true);
    expect(merged.content).toBe(MASK);
    const serialized = JSON.stringify(merged);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('img_secret_key');
    expect(serialized).not.toContain('file_secret_key');
    expect(serialized).not.toContain('om_parent_leak');
    expect(serialized).not.toContain('om_root_leak');
    expect(serialized).not.toContain('om_quote_leak');
    expect(serialized).not.toContain('om_merge_leak');
    expect(serialized).not.toContain('om_child_leak');
    expect(serialized).not.toContain('ou_reaction_operator');
    expect(merged.card).toBeUndefined();
    expect(merged.children).toBeUndefined();
    expect(merged.reactions).toEqual([]);
    expect(merged.parentId).toBeUndefined();
    expect(merged.rootId).toBeUndefined();
    expect(merged.threadId).toBeUndefined();
    expect(merged.parts).toEqual([{ type: 'text', text: MASK }]);
  });

  it('clears a temporary chat-wide fence mask when an unflagged post-fence remote arrives', () => {
    const current: HistoryMessageItem = {
      messageId: 'om_fence', msgType: 'text', content: MASK, createTime: 100, updateTime: 1000,
      protectionFence: true,
      parts: [{ type: 'text', text: MASK }],
    };
    const remote: HistoryMessageItem = {
      messageId: 'om_fence', msgType: 'text', content: 'ORDINARY_RESTORED_BODY', createTime: 100, updateTime: 1000,
      parts: [{ type: 'text', text: 'ORDINARY_RESTORED_BODY' }],
    };
    const [merged] = preserveConcurrentHistoryUpdates([remote], [current]);
    expect(merged.content).toBe('ORDINARY_RESTORED_BODY');
    expect(merged.protectionFence).toBeUndefined();
    expect(merged.protectedRedacted).not.toBe(true);
  });

  it('does not let an older pre-fence remote page clear a newer active fence mask', () => {
    const current: HistoryMessageItem = {
      messageId: 'om_fence_old', msgType: 'text', content: MASK, createTime: 100, updateTime: 5000,
      protectionFence: true,
      parts: [{ type: 'text', text: MASK }],
    };
    const staleRemote: HistoryMessageItem = {
      messageId: 'om_fence_old', msgType: 'text', content: 'PRE_FENCE_RAW_SECRET', createTime: 100, updateTime: 1000,
      parts: [{ type: 'text', text: 'PRE_FENCE_RAW_SECRET' }],
    };
    const [merged] = preserveConcurrentHistoryUpdates([staleRemote], [current]);
    expect(merged.content).toBe(MASK);
    expect(JSON.stringify(merged)).not.toContain('PRE_FENCE_RAW_SECRET');
  });

  it('keeps a durable protected row sticky even if it also carries a fence marker', () => {
    const current: HistoryMessageItem = {
      messageId: 'om_durable', msgType: 'text', content: MASK, createTime: 100,
      protectedRedacted: true, protectionFence: true,
    };
    const remote: HistoryMessageItem = {
      messageId: 'om_durable', msgType: 'text', content: SECRET, createTime: 100,
    };
    const [merged] = preserveConcurrentHistoryUpdates([remote], [current]);
    expect(merged.protectedRedacted).toBe(true);
    expect(merged.content).toBe(MASK);
    expect(JSON.stringify(merged)).not.toContain(SECRET);
  });

  it('still lets a newer unprotected remote win for ordinary rows (positive control)', () => {
    const current: HistoryMessageItem = {
      messageId: 'om_plain', msgType: 'text', content: 'old', createTime: 1, updateTime: 100,
    };
    const remote: HistoryMessageItem = {
      messageId: 'om_plain', msgType: 'text', content: 'newer', createTime: 1, updateTime: 200,
    };
    const [merged] = preserveConcurrentHistoryUpdates([remote], [current]);
    expect(merged.content).toBe('newer');
    expect(merged.protectedRedacted).toBeUndefined();
  });

  it('adopts a freshly flagged protected remote over an older raw current', () => {
    const current: HistoryMessageItem = {
      messageId: 'om_flag', msgType: 'interactive', content: SECRET, createTime: 1, updateTime: 500,
      card: { schema: '2.0' } as any,
      parts: [{ type: 'text', text: SECRET }],
    };
    const remote: HistoryMessageItem = {
      messageId: 'om_flag', msgType: 'text', content: MASK, createTime: 1, updateTime: 600,
      protectedRedacted: true,
      parts: [{ type: 'text', text: MASK }],
    };
    const [merged] = preserveConcurrentHistoryUpdates([remote], [current]);
    expect(merged.protectedRedacted).toBe(true);
    expect(merged.content).toBe(MASK);
    expect(JSON.stringify(merged)).not.toContain(SECRET);
    expect(merged.card).toBeUndefined();
  });

  it('lets a versioned simplified remote edit replace a versionless local full card', () => {
    const STALE = 'VERSIONLESS_STALE_SECRET_5623';
    const current: HistoryMessageItem = {
      messageId: 'om_vless_card', msgType: 'interactive', content: 'card', createTime: 100,
      // No updateTime on the local full card.
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: STALE }] } as any,
      parts: [{ type: 'card', card: { schema: '2.0' }, fallbackText: 'card' }],
    };
    const remote: HistoryMessageItem = {
      messageId: 'om_vless_card', msgType: 'interactive', content: 'edited', createTime: 100, updateTime: 2000,
      card: { schema: 'simplified' } as any,
    };
    const [merged] = preserveConcurrentHistoryUpdates([remote], [current]);
    // The stale FULL card must not survive; the authoritative simplified
    // projection is what remains (and is eligible for deferred hydration).
    expect(merged.card?.schema).toBe('simplified');
    expect(JSON.stringify(merged)).not.toContain(STALE);
    expect(merged.card).not.toMatchObject({ elements: expect.any(Array) });
    // The remote version is authoritative and must not be stamped onto the old card.
    expect(merged.updateTime).toBe(2000);
  });

  it('defensively sanitizes a raw protected row on the very first load (empty previous)', () => {
    const raw: HistoryMessageItem = {
      messageId: 'om_first_load', msgType: 'text', content: MASK, createTime: 1,
      protectedRedacted: true,
      reactions: [{ emojiType: 'OK', operators: [{ id: 'ou_op_secret' }] }] as any,
      children: [{ messageId: 'om_child_secret', content: 'nested' }] as any,
      card: { schema: '2.0' } as any,
    };
    const [merged] = preserveConcurrentHistoryUpdates([raw], []);
    expect(merged.reactions).toEqual([]);
    expect(merged.children).toBeUndefined();
    expect(merged.card).toBeUndefined();
    expect(JSON.stringify(merged)).not.toContain('ou_op_secret');
    expect(JSON.stringify(merged)).not.toContain('om_child_secret');
  });

  it('preserves deleted state when a protected title-only remote omits the flag', () => {
    const TITLE = '[查数结果卡标题] Recalled Title';
    const current: HistoryMessageItem = {
      messageId: 'om_prot_del', msgType: 'text', content: MASK, createTime: 1, updateTime: 100,
      protectedRedacted: true, deleted: true,
    };
    const remote: HistoryMessageItem = {
      messageId: 'om_prot_del', msgType: 'text', content: TITLE, createTime: 1, updateTime: 200,
      protectedRedacted: true,
    };
    const [merged] = preserveConcurrentHistoryUpdates([remote], [current]);
    expect(merged.protectedRedacted).toBe(true);
    expect(merged.deleted).toBe(true);
    expect(merged.content).toBe(TITLE);
  });

  it('prefers a newer flagged title-only projection over the generic local mask', () => {
    const TITLE = '[查数结果卡标题] Permitted Daily Title';
    const current: HistoryMessageItem = {
      messageId: 'om_title', msgType: 'text', content: MASK, createTime: 100, updateTime: 1000,
      protectedRedacted: true,
      parts: [{ type: 'text', text: MASK }],
    };
    const remote: HistoryMessageItem = {
      messageId: 'om_title', msgType: 'text', content: TITLE, createTime: 100, updateTime: 2000,
      protectedRedacted: true,
      parts: [{ type: 'text', text: TITLE }],
      // A stale card/child must still be stripped.
      card: { schema: '2.0' } as any,
      children: [{ messageId: 'om_child' }] as any,
    };
    const [merged] = preserveConcurrentHistoryUpdates([remote], [current]);
    expect(merged.protectedRedacted).toBe(true);
    expect(merged.content).toBe(TITLE);
    expect(merged.parts).toEqual([{ type: 'text', text: TITLE }]);
    expect(merged.card).toBeUndefined();
    expect(merged.children).toBeUndefined();
  });
});
