import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionHistoryLruCache } from '../src/dashboard/web/session-history/history-cache.js';
import { useSessionHistoryState } from '../src/dashboard/web/session-history/useSessionHistoryState.js';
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

  it('schedules one low-priority all-card hydration only when the first page defers cards', async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; resolve: (value: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => new Promise<Response>(resolve => {
      calls.push({ url: String(url), resolve });
    })));
    await act(async () => api.openHistoryById('s-cards'));
    await act(async () => {
      calls[0]!.resolve(response([{ messageId: 'm_card', msgType: 'interactive', content: 'fallback' }], { deferredCardCount: 2 }));
    });
    await flush();
    expect(api.historyState?.messages[0]?.content).toBe('fallback');
    expect(calls).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toContain('refresh=1');
    expect(calls[1]?.url).toContain('cardResolve=all');
    await act(async () => {
      calls[1]!.resolve(response([{ messageId: 'm_card', msgType: 'interactive', content: 'hydrated' }], { deferredCardCount: 0 }));
    });
    await flush();
    expect(api.historyState?.messages[0]?.content).toBe('hydrated');
    expect(calls).toHaveLength(2);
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

  it('keeps the pending latest card pass when an earlier-page load starts and still runs it', async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; resolve: (value: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => new Promise<Response>(resolve => {
      calls.push({ url: String(url), resolve });
    })));
    await act(async () => api.openHistoryById('s-paginate-first'));
    await act(async () => {
      calls[0]!.resolve(response([{ messageId: 'm_latest', content: 'latest' }], {
        hasMore: true, pageToken: 'next-page', deferredCardCount: 1,
      }));
    });
    await flush();
    await act(async () => api.loadMoreSessionHistory());
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toContain('limit=30');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    // Pagination must not permanently cancel the unique latest card pass.
    const latestCardPass = calls.find(call => call.url.includes('refresh=1') && call.url.includes('cardResolve=all'));
    expect(latestCardPass).toBeDefined();
    await act(async () => {
      calls[1]!.resolve(response([{ messageId: 'm_older', content: 'older' }], { hasMore: false }));
    });
    await flush();
    expect(api.historyState?.messages.map(message => message.content)).toEqual(['older', 'latest']);
    await act(async () => {
      latestCardPass!.resolve(response([{ messageId: 'm_latest', content: 'latest-card' }], { deferredCardCount: 0 }));
    });
    await flush();
    expect(api.historyState?.messages.find(m => m.messageId === 'm_latest')?.content).toBe('latest-card');
  });

  it('hydrates deferred cards of an earlier segment via a same-token cardResolve=all pass and patches by id', async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; resolve: (value: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => new Promise<Response>(resolve => {
      calls.push({ url: String(url), resolve });
    })));

    await act(async () => api.openHistoryById('s-earlier-cards'));
    await act(async () => {
      calls[0]!.resolve(response([{ messageId: 'latest-1', content: 'latest' }], {
        hasMore: true, pageToken: 'tok-older',
      }));
    });
    await flush();

    await act(async () => api.loadMoreSessionHistory());
    expect(calls[1]!.url).toContain('pageToken=tok-older');
    expect(calls[1]!.url).not.toContain('cardResolve=all');
    await act(async () => {
      calls[1]!.resolve(response(
        Array.from({ length: 10 }, (_, index) => ({
          messageId: `card-${index}`, msgType: 'interactive', content: `fallback-${index}`,
        })),
        { hasMore: false, deferredCardCount: 6 },
      ));
    });
    await flush();
    expect(api.historyState?.messages[0]?.content).toBe('fallback-0');

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const cardPass = calls.find(call => (
      call.url.includes('pageToken=tok-older') && call.url.includes('cardResolve=all')
    ));
    expect(cardPass).toBeDefined();

    await act(async () => {
      cardPass!.resolve(response([
        { messageId: 'card-5', msgType: 'interactive', content: 'hydrated-5', card: { schema: '2.0', elements: [] } },
      ], { hasMore: false, deferredCardCount: 0 }));
    });
    await flush();
    const patched = api.historyState?.messages.find(message => message.messageId === 'card-5');
    expect(patched?.content).toBe('hydrated-5');
    expect(patched?.card).toBeDefined();
    expect(api.historyState?.messages.find(message => message.messageId === 'card-0')?.content).toBe('fallback-0');
  });

  it('runs the latest all-card pass after a manual refresh within the delay still defers cards', async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; resolve: (value: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => new Promise<Response>(resolve => {
      calls.push({ url: String(url), resolve });
    })));

    await act(async () => api.openHistoryById('s-refresh-cards'));
    await act(async () => {
      calls[0]!.resolve(response([{ messageId: 'm_a', content: 'a' }], { deferredCardCount: 2 }));
    });
    await flush();

    // User refreshes well before the 250ms deferred pass would fire.
    await act(async () => { void api.refreshHistoryModal('s-refresh-cards'); });
    const refreshCall = calls[1]!;
    expect(refreshCall.url).toContain('refresh=1');
    expect(refreshCall.url).not.toContain('cardResolve=all');
    await act(async () => {
      refreshCall.resolve(response([{ messageId: 'm_a', content: 'a2' }], { deferredCardCount: 2 }));
    });
    await flush();

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const allPasses = calls.filter(call => call.url.includes('cardResolve=all'));
    expect(allPasses).toHaveLength(1);
    await act(async () => {
      allPasses[0]!.resolve(response([{ messageId: 'm_a', content: 'hydrated' }], { deferredCardCount: 0 }));
    });
    await flush();
    expect(api.historyState?.messages[0]?.content).toBe('hydrated');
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
});
