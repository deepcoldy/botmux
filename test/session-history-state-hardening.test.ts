import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionHistoryLruCache } from '../src/dashboard/web/session-history/history-cache.js';
import {
  preserveConcurrentHistoryUpdates,
  sanitizeProtectedMessage,
  sanitizeProtectedMessages,
  useSessionHistoryState,
} from '../src/dashboard/web/session-history/useSessionHistoryState.js';
import type { HistoryMessageItem } from '../src/dashboard/web/session-history/types.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pageResponse(messages: HistoryMessageItem[], extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ ok: true, messages, hasMore: false, ...extra });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface DeferredFetchCall {
  url: string;
  init?: RequestInit;
  resolve: (value: Response) => void;
  reject: (error: unknown) => void;
}

function createRoutedFetch() {
  const history: DeferredFetchCall[] = [];
  const cards: DeferredFetchCall[] = [];
  const reactions: DeferredFetchCall[] = [];
  const updateStatus: DeferredFetchCall[] = [];

  const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    return new Promise<Response>((resolve, reject) => {
      const entry: DeferredFetchCall = { url, init, resolve, reject };
      if (url.includes('/history/cards')) {
        cards.push(entry);
      } else if (url.includes('/history/reactions')) {
        reactions.push(entry);
      } else if (url.includes('/api/update/status')) {
        updateStatus.push(entry);
      } else {
        history.push(entry);
      }
    });
  });

  return { fetchImpl, history, cards, reactions, updateStatus };
}

const VALID_CARD = { schema: '2.0' as const, elements: [{ tag: 'markdown', content: 'safe card' }] };

describe('session history state security hardening', () => {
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

  describe('redaction and recall fail-closed boundaries', () => {
    it('recursively sanitizes protected nested children inside an unprotected merge-forward message', () => {
      const mergeForward: HistoryMessageItem = {
        messageId: 'om_parent',
        msgType: 'merge_forward',
        content: 'Forwarded bundle',
        children: [
          null as unknown as HistoryMessageItem,
          'bad-child' as unknown as HistoryMessageItem,
          {
            messageId: 'om_child_protected',
            msgType: 'interactive',
            content: '[redacted]',
            protectedRedacted: true,
            card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'CHILD_SECRET_CARD' }] } as any,
            parts: [{ type: 'file', fileKey: 'file_child_secret', fileName: 'secret.pdf' }],
            mentions: [{ id: 'ou_child_mention', name: 'SecretMention' }],
            reactions: [{ emojiType: 'OK', count: 1, operators: [{ id: 'ou_child_op', type: 'user', name: 'OpSecret' }] }],
            children: [{ messageId: 'om_grandchild', content: 'GRANDCHILD_SECRET' }],
            parentId: 'om_p',
            rootId: 'om_r',
            threadId: 'om_t',
          },
          {
            messageId: 'om_child_normal',
            msgType: 'text',
            content: 'ordinary child',
          },
        ],
      };

      const sanitized = sanitizeProtectedMessage(mergeForward);
      expect(sanitized.children).toHaveLength(2);
      const serialized = JSON.stringify(sanitized);
      expect(serialized).not.toContain('CHILD_SECRET_CARD');
      expect(serialized).not.toContain('file_child_secret');
      expect(serialized).not.toContain('ou_child_mention');
      expect(serialized).not.toContain('ou_child_op');
      expect(serialized).not.toContain('GRANDCHILD_SECRET');
      const redactedChild = sanitized.children?.[0];
      expect(redactedChild?.card).toBeUndefined();
      expect(redactedChild?.children).toBeUndefined();
      expect(redactedChild?.reactions).toEqual([]);
      expect(redactedChild?.mentions).toEqual([]);
      expect(redactedChild?.parts).toEqual([{ type: 'text', text: '[redacted]' }]);
      expect(sanitized.children?.[1]?.content).toBe('ordinary child');
    });

    it('truncates nested children beyond recursion depth cap and does not confuse array index with depth', () => {
      let deep: HistoryMessageItem = {
        messageId: 'om_leaf_secret',
        msgType: 'text',
        content: 'DEEP_UNSANITIZED_SECRET',
        protectedRedacted: true,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'DEEP_CARD_SECRET' }] } as any,
      };
      for (let i = 0; i < 10; i += 1) {
        deep = {
          messageId: `om_level_${i}`,
          msgType: 'merge_forward',
          content: `level ${i}`,
          children: [deep],
        };
      }

      const sanitized = sanitizeProtectedMessage(deep);
      expect(JSON.stringify(sanitized)).not.toContain('DEEP_CARD_SECRET');
      expect(JSON.stringify(sanitized)).not.toContain('DEEP_UNSANITIZED_SECRET');

      // Verify sanitizeProtectedMessages passes depth 0 for every element regardless of index (> 8).
      const list: HistoryMessageItem[] = Array.from({ length: 12 }, (_, idx) => ({
        messageId: `om_row_${idx}`,
        msgType: 'merge_forward',
        content: `row ${idx}`,
        children: [{ messageId: `om_c_${idx}`, msgType: 'text', content: `child ${idx}` }],
      }));
      const sanitizedList = sanitizeProtectedMessages(list);
      expect(sanitizedList[11]?.children?.[0]?.content).toBe('child 11');
    });

    it('preserves monotonic protectedRedacted and deleted stickiness when previous contains duplicate ids', () => {
      const previous: HistoryMessageItem[] = [
        { messageId: '', msgType: 'text', content: 'empty-id' },
        {
          messageId: 'om_dup_prot',
          msgType: 'text',
          content: '[masked]',
          createTime: 100,
          updateTime: 1000,
          protectedRedacted: true,
        },
        // Duplicate entry with same id lacking protectedRedacted must NOT overwrite the sticky mask.
        {
          messageId: 'om_dup_prot',
          msgType: 'text',
          content: 'UNFLAGGED_DUPLICATE_LEAK',
          createTime: 100,
          updateTime: 2000,
        },
        {
          messageId: 'om_dup_del',
          msgType: 'text',
          content: 'recalled',
          createTime: 200,
          deleted: true,
        },
        {
          messageId: 'om_dup_del',
          msgType: 'text',
          content: 'zombie-body',
          createTime: 200,
        },
      ];
      const latest: HistoryMessageItem[] = [
        {
          messageId: 'om_dup_prot',
          msgType: 'text',
          content: 'REMOTE_RAW_SECRET',
          createTime: 100,
          updateTime: 9999,
        },
        {
          messageId: 'om_dup_del',
          msgType: 'text',
          content: 'remote-not-deleted',
          createTime: 200,
        },
      ];

      const merged = preserveConcurrentHistoryUpdates(latest, previous);
      const prot = merged.find(m => m.messageId === 'om_dup_prot');
      expect(prot?.protectedRedacted).toBe(true);
      expect(prot?.content).toBe('[masked]');
      expect(JSON.stringify(prot)).not.toContain('UNFLAGGED_DUPLICATE_LEAK');
      expect(JSON.stringify(prot)).not.toContain('REMOTE_RAW_SECRET');

      const del = merged.find(m => m.messageId === 'om_dup_del');
      expect(del?.deleted).toBe(true);
    });

    it('blocks updateHistoryReactions on protected or deleted rows and sanitizes reaction shapes', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-react-guard'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse([
          { messageId: 'om_prot', msgType: 'text', content: '[masked]', createTime: 1, protectedRedacted: true },
          { messageId: 'om_del', msgType: 'text', content: 'recalled', createTime: 2, deleted: true },
          { messageId: 'om_ok', msgType: 'text', content: 'hello', createTime: 3 },
        ]));
      });
      await flush();

      await act(async () => {
        api.updateHistoryReactions('s-react-guard', 'om_prot', [
          { emojiType: 'THUMBSUP', count: 1, operators: [{ id: 'ou_secret_op', type: 'user', name: 'Secret' }] },
        ]);
        api.updateHistoryReactions('s-react-guard', 'om_del', [
          { emojiType: 'HEART', count: 1, operators: [{ id: 'ou_del_op', type: 'user' }] },
        ]);
        api.updateHistoryReactions('s-react-guard', '', [{ emojiType: 'OK', count: 1 }]);
        api.updateHistoryReactions('s-react-guard', 'om_ok', 'not-an-array' as any);
      });
      await flush();

      const protRow = api.historyState?.messages.find(m => m.messageId === 'om_prot');
      const delRow = api.historyState?.messages.find(m => m.messageId === 'om_del');
      expect(protRow?.reactions).toEqual([]);
      expect(delRow?.reactions).toBeUndefined();
      const cachedJson = JSON.stringify(sessionHistoryLruCache.get('s-react-guard'));
      expect(cachedJson).not.toContain('ou_secret_op');
      expect(cachedJson).not.toContain('ou_del_op');

      // Positive control + reaction sanitization on ordinary message.
      await act(async () => {
        api.updateHistoryReactions('s-react-guard', 'om_ok', [
          { emojiType: '', count: 1 } as any,
          { emojiType: 'BAD_NEG', count: -2 } as any,
          { emojiType: 'BAD_FLOAT', count: 1.5 } as any,
          {
            emojiType: 'THUMBSUP',
            count: 2,
            operators: [
              { id: 'ou_valid', type: 'user', name: 'Alice' },
              { id: '', type: 'user' } as any,
              null as any,
            ],
          },
        ]);
      });
      await flush();
      const okRow = api.historyState?.messages.find(m => m.messageId === 'om_ok');
      expect(okRow?.reactions).toEqual([
        { emojiType: 'THUMBSUP', count: 2, operators: [{ id: 'ou_valid', type: 'user', name: 'Alice' }] },
      ]);
    });
  });

  describe('cross-session async race and sessionId validation', () => {
    it('ignores delayed refreshHistoryModal for an inactive session without stalling the active session', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-new'));
      expect(router.history).toHaveLength(1);
      expect(router.history[0]!.url).toContain('/sessions/s-new/');

      // Delayed timer refresh for an older session fires while s-new is loading.
      await act(async () => {
        await api.refreshHistoryModal('s-old');
      });

      // Must NOT issue a fetch for s-old and must NOT invalidate s-new's request generation.
      expect(router.history).toHaveLength(1);

      await act(async () => {
        router.history[0]!.resolve(pageResponse([
          { messageId: 'om_new_1', msgType: 'text', content: 'welcome to s-new', createTime: 10 },
        ]));
      });
      await flush();

      expect(api.historyState?.sessionId).toBe('s-new');
      expect(api.historyState?.loading).toBe(false);
      expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['om_new_1']);
    });

    it('does not leak liveTail messages across sessions during revalidate or emit hydration for inactive session', async () => {
      vi.useFakeTimers();
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      sessionHistoryLruCache.put('s-active', {
        sessionId: 's-active',
        loading: false,
        hasMore: false,
        messages: [
          { messageId: 'om_active_tail', msgType: 'interactive', content: 'secret-tail', createTime: 500, liveTail: true },
        ],
      }, false);

      await act(async () => api.openHistoryById('s-active'));
      expect(router.history).toHaveLength(1);
      expect(router.history[0]!.url).toContain('/sessions/s-active/');

      // Delayed refresh for another session must not read s-active's messages or fire requests.
      await act(async () => {
        await api.refreshHistoryModal('s-other');
      });
      expect(router.history).toHaveLength(1);
      expect(router.reactions).toHaveLength(0);

      // Switch away while s-active's revalidate is still in flight.
      await act(async () => api.openHistoryById('s-next'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse([
          { messageId: 'om_from_active', msgType: 'interactive', content: 'late', createTime: 600 },
        ]));
      });
      await flush();
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });

      expect(api.historyState?.sessionId).toBe('s-next');
      expect(router.reactions.some(r => r.url.includes('/sessions/s-active/'))).toBe(false);
      expect(router.cards.some(c => c.url.includes('/sessions/s-active/'))).toBe(false);
    });

    it('rejects missing or blank sessionId in openHistoryModal, openHistoryById, and preloadHistory', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => {
        api.openHistoryModal({ capabilities: { history: true } });
        api.openHistoryModal({ sessionId: '   ', capabilities: { history: true } });
        api.openHistoryModal({ sessionId: 123 as any, capabilities: { history: true } });
        api.openHistoryById('   ');
        api.preloadHistory({ capabilities: { history: true } });
        api.preloadHistory({ sessionId: '', capabilities: { history: true } });
      });
      await flush();

      expect(api.historyState).toBeNull();
      expect(router.fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe('card hydration generation, retry bounds, and payload validation', () => {
    it('does not let an unsettled prior-generation card fetch block or corrupt same-session close-reopen hydration', async () => {
      vi.useFakeTimers();
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-reopen-card'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse([
          { messageId: 'om_card_1', msgType: 'interactive', content: 'fallback', createTime: 1 },
        ]));
      });
      await flush();
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(router.cards).toHaveLength(1);
      const staleCall = router.cards[0]!;

      // Close and immediately reopen the SAME session before staleCall settles.
      await act(async () => api.closeHistoryModal());
      expect(staleCall.init?.signal?.aborted).toBe(true);
      await act(async () => api.openHistoryById('s-reopen-card'));
      await act(async () => {
        router.history[1]!.resolve(pageResponse([
          { messageId: 'om_card_1', msgType: 'interactive', content: 'fallback', createTime: 1 },
        ]));
      });
      await flush();
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });

      // New generation MUST issue a fresh card request despite staleCall not settled yet.
      expect(router.cards).toHaveLength(2);
      const freshCall = router.cards[1]!;

      // Stale call resolves late with stale card -> must be ignored and must NOT corrupt inflight state.
      await act(async () => {
        staleCall.resolve(jsonResponse({
          ok: true,
          cardsByMessageId: { om_card_1: { card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'STALE_GEN' }] } } },
        }));
      });
      await flush();
      expect(api.historyState?.messages[0]?.card).toBeUndefined();

      // Fresh call resolves -> patches cleanly.
      await act(async () => {
        freshCall.resolve(jsonResponse({
          ok: true,
          cardsByMessageId: { om_card_1: { card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'FRESH_GEN' }] } } },
        }));
      });
      await flush();
      expect(api.historyState?.messages[0]?.card?.elements[0]).toMatchObject({ content: 'FRESH_GEN' });
    });

    it('caps retryable 500 card hydration failures at exactly 3 total attempts', async () => {
      vi.useFakeTimers();
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-card-500'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse([
          { messageId: 'om_retry', msgType: 'interactive', content: 'fb', createTime: 1 },
        ]));
      });
      await flush();

      for (let attempt = 0; attempt < 5; attempt += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(300); });
        const call = router.cards[attempt];
        if (!call) break;
        await act(async () => { call.resolve(jsonResponse({}, 500)); });
        await flush();
      }

      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(router.cards).toHaveLength(3);
    });

    it('does not retry non-retryable 403 or 404 card hydration responses', async () => {
      vi.useFakeTimers();
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      for (const status of [403, 404] as const) {
        const sid = `s-card-${status}`;
        const startCount = router.cards.length;
        await act(async () => api.openHistoryById(sid));
        await act(async () => {
          router.history[router.history.length - 1]!.resolve(pageResponse([
            { messageId: `om_c_${status}`, msgType: 'interactive', content: 'fb', createTime: 1 },
          ]));
        });
        await flush();
        await act(async () => { await vi.advanceTimersByTimeAsync(300); });
        expect(router.cards.length).toBe(startCount + 1);
        await act(async () => {
          router.cards[startCount]!.resolve(jsonResponse({ error: 'denied' }, status));
        });
        await flush();
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(router.cards.length).toBe(startCount + 1);
      }
    });

    it('filters unrequested ids and malformed card payloads from /history/cards responses', async () => {
      vi.useFakeTimers();
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-card-validate'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse([
          { messageId: 'om_req_good', msgType: 'interactive', content: 'good', createTime: 1 },
          { messageId: 'om_req_bad', msgType: 'interactive', content: 'bad', createTime: 2 },
          { messageId: 'om_unrequested', msgType: 'text', content: 'plain text', createTime: 3 },
        ]));
      });
      await flush();
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(router.cards).toHaveLength(1);

      const injected = Object.assign(Object.create(null), {
        om_req_good: { card: VALID_CARD },
        om_req_bad: { card: 'not-an-object' },
        om_unrequested: { card: VALID_CARD },
        constructor: { card: VALID_CARD },
      });
      await act(async () => {
        router.cards[0]!.resolve(jsonResponse({ ok: true, cardsByMessageId: injected }));
      });
      await flush();

      expect(api.historyState?.messages.find(m => m.messageId === 'om_req_good')?.card).toEqual(VALID_CARD);
      expect(api.historyState?.messages.find(m => m.messageId === 'om_req_bad')?.card).toBeUndefined();
      expect(api.historyState?.messages.find(m => m.messageId === 'om_unrequested')?.card).toBeUndefined();
    });
  });

  describe('pagination single-flight, stale operation guards, cursor cycles, and finite timestamps', () => {
    it('enforces synchronous single-flight lock on same-tick duplicate loadMoreSessionHistory calls', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-single-flight'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse(
          [{ messageId: 'om_2', msgType: 'text', content: 'm2', createTime: 20 }],
          { hasMore: true, pageToken: 'tok_1' },
        ));
      });
      await flush();

      await act(async () => {
        api.loadMoreSessionHistory();
        api.loadMoreSessionHistory();
      });
      expect(router.history).toHaveLength(2);
    });

    it('drops stale pagination rejection so it cannot set loadMoreFailed after a refresh supersedes it', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-stale-err'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse(
          [{ messageId: 'om_2', msgType: 'text', content: 'm2', createTime: 20 }],
          { hasMore: true, pageToken: 'tok_1' },
        ));
      });
      await flush();

      await act(async () => api.loadMoreSessionHistory());
      expect(router.history).toHaveLength(2);
      const stalePagination = router.history[1]!;

      // Refresh supersedes the in-flight pagination operation.
      await act(async () => { void api.refreshHistoryModal('s-stale-err'); });
      await act(async () => {
        router.history[2]!.resolve(pageResponse(
          [{ messageId: 'om_2', msgType: 'text', content: 'm2', createTime: 20 }],
          { hasMore: true, pageToken: 'tok_1' },
        ));
      });
      await flush();
      expect(api.historyState?.loadMoreFailed).toBe(false);

      // Stale pagination rejects afterwards -> must NOT set loadMoreFailed: true.
      await act(async () => { stalePagination.reject(new Error('network_fail')); });
      await flush();
      expect(api.historyState?.loadMoreFailed).toBe(false);

      // Refresh released the synchronous single-flight lock; a later scroll starts a new request.
      await act(async () => { api.loadMoreSessionHistory(); });
      expect(router.history).toHaveLength(4);
      await act(async () => {
        router.history[3]!.resolve(pageResponse(
          [{ messageId: 'om_1', msgType: 'text', content: 'm1', createTime: 100 }],
          { hasMore: false },
        ));
      });
      await flush();
      expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['om_1', 'om_2']);
    });

    it('deduplicates intra-page duplicate ids and terminates A->B->A cursor cycles fail-closed', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-cycle'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse(
          [{ messageId: 'om_latest', msgType: 'text', content: 'latest', createTime: 30 }],
          { hasMore: true, pageToken: 'tok_A' },
        ));
      });
      await flush();

      // Page A returns tok_B and includes duplicate om_mid_1 entries.
      await act(async () => api.loadMoreSessionHistory());
      await act(async () => {
        router.history[1]!.resolve(pageResponse(
          [
            { messageId: 'om_mid_1', msgType: 'text', content: 'first', createTime: 20 },
            { messageId: 'om_mid_1', msgType: 'text', content: 'duplicate', createTime: 20 },
          ],
          { hasMore: true, pageToken: 'tok_B' },
        ));
      });
      await flush();
      expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['om_mid_1', 'om_latest']);
      expect(api.historyState?.hasMore).toBe(true);
      expect(api.historyState?.pageToken).toBe('tok_B');

      // Page B loops back to tok_A -> must fail closed (hasMore: false, pageToken: undefined).
      await act(async () => api.loadMoreSessionHistory());
      await act(async () => {
        router.history[2]!.resolve(pageResponse(
          [{ messageId: 'om_old_1', msgType: 'text', content: 'old', createTime: 10 }],
          { hasMore: true, pageToken: 'tok_A' },
        ));
      });
      await flush();
      expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['om_old_1', 'om_mid_1', 'om_latest']);
      expect(api.historyState?.hasMore).toBe(false);
      expect(api.historyState?.pageToken).toBeUndefined();
    });

    it('preserves older loaded pages when latest[0] lacks createTime or has NaN createTime', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-nan-time'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse(
          [{ messageId: 'om_2', msgType: 'text', content: 'm2', createTime: 200 }],
          { hasMore: true, pageToken: 'tok_1' },
        ));
      });
      await flush();

      await act(async () => api.loadMoreSessionHistory());
      await act(async () => {
        router.history[1]!.resolve(pageResponse(
          [{ messageId: 'om_1', msgType: 'text', content: 'm1', createTime: 100 }],
          { hasMore: false },
        ));
      });
      await flush();
      expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['om_1', 'om_2']);

      // Refresh returns latest where index 0 has missing createTime (or NaN) and index 1 has 200.
      await act(async () => { void api.refreshHistoryModal('s-nan-time'); });
      await act(async () => {
        router.history[2]!.resolve(pageResponse([
          { messageId: 'om_timeless', msgType: 'text', content: 'no-ts' },
          { messageId: 'om_2', msgType: 'text', content: 'm2-updated', createTime: 200 },
        ]));
      });
      await flush();
      expect(api.historyState?.messages.map(m => m.messageId)).toContain('om_1');
    });

    it('treats NaN and Infinity updateTime as non-authoritative during version and fence arbitration', () => {
      const fullCard = { schema: '2.0' as const, elements: [{ tag: 'markdown', content: 'full' }] };

      // Malformed Infinity remote updateTime must NOT downgrade a valid local full card or beat a newer local edit.
      const [keepFull] = preserveConcurrentHistoryUpdates(
        [{ messageId: 'om_v1', msgType: 'interactive', content: 'simp', createTime: 1, updateTime: Number.POSITIVE_INFINITY, card: { schema: 'simplified', elements: [] } }],
        [{ messageId: 'om_v1', msgType: 'interactive', content: 'full', createTime: 1, updateTime: 5000, card: fullCard }],
      );
      expect(keepFull.card?.schema).toBe('2.0');

      // Malformed Infinity remote updateTime must NOT clear a versioned active protectionFence.
      const [keepFence] = preserveConcurrentHistoryUpdates(
        [{ messageId: 'om_f1', msgType: 'text', content: 'FENCE_LEAK', createTime: 1, updateTime: Number.POSITIVE_INFINITY }],
        [{ messageId: 'om_f1', msgType: 'text', content: '[fenced]', createTime: 1, updateTime: 5000, protectionFence: true }],
      );
      expect(keepFence.content).toBe('[fenced]');
      expect(JSON.stringify(keepFence)).not.toContain('FENCE_LEAK');

      // A non-finite local version must not let a versioned remote clear the fence.
      const [keepFenceLocalVersion] = preserveConcurrentHistoryUpdates(
        [{ messageId: 'om_f2', msgType: 'text', content: 'REMOTE_LEAK', createTime: 1, updateTime: 2000 }],
        [{ messageId: 'om_f2', msgType: 'text', content: '[fenced-local]', createTime: 1, updateTime: Number.NaN, protectionFence: true }],
      );
      expect(keepFenceLocalVersion.content).toBe('[fenced-local]');
      expect(keepFenceLocalVersion.protectionFence).toBe(true);
      expect(JSON.stringify(keepFenceLocalVersion)).not.toContain('REMOTE_LEAK');

      // Malformed NaN local updateTime must NOT block a valid versioned remote edit.
      const [remoteWins] = preserveConcurrentHistoryUpdates(
        [{ messageId: 'om_v2', msgType: 'interactive', content: 'edited', createTime: 1, updateTime: 2000, card: { schema: 'simplified', elements: [] } }],
        [{ messageId: 'om_v2', msgType: 'interactive', content: 'stale', createTime: 1, updateTime: Number.NaN, card: fullCard }],
      );
      expect(remoteWins.card?.schema).toBe('simplified');
      expect(remoteWins.updateTime).toBe(2000);
    });
  });

  describe('update status abort, reaction hydration hardening, and deferred card sanitization', () => {
    it('aborts in-flight /api/update/status fetch on closeHistoryModal and handles malformed status payloads', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => {
        api.openHistoryModal({ sessionId: 's-status-abort', larkAppId: 'cli_a', capabilities: { history: true } });
      });
      await act(async () => {
        router.history[0]!.resolve(jsonResponse({ ok: false, error: 'not_found' }, 404));
      });
      await flush();

      expect(router.updateStatus).toHaveLength(1);
      const signal = router.updateStatus[0]!.init?.signal;
      expect(signal).toBeDefined();
      expect(signal?.aborted).toBe(false);

      await act(async () => api.closeHistoryModal());
      expect(signal?.aborted).toBe(true);

      // Reopen and return malformed runningDaemons -> must degrade cleanly without crashing.
      await act(async () => {
        api.openHistoryModal({ sessionId: 's-status-bad', larkAppId: 'cli_a', capabilities: { history: true } });
      });
      await act(async () => {
        router.history[1]!.resolve(jsonResponse({ ok: false, error: 'not_found' }, 404));
      });
      await flush();
      expect(router.updateStatus).toHaveLength(2);
      await act(async () => {
        router.updateStatus[1]!.resolve(jsonResponse({ diskVersion: 123, runningDaemons: 'not-array' }, 200));
      });
      await flush();
      expect(api.historyState?.error).toBe('not_found');
      expect(api.historyState?.staleHint).toBeUndefined();
    });

    it('validates reaction hydration ids/payloads and never clobbers fresh local reactions', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-rx-harden'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse([
          { messageId: 'om_valid_1', msgType: 'text', content: 'v1', createTime: 1 },
          { messageId: 'om_valid_2', msgType: 'text', content: 'v2', createTime: 2 },
          { messageId: 'om_bad!id', msgType: 'text', content: 'bad id', createTime: 3 },
          { messageId: 'om_already', msgType: 'text', content: 'has rx', createTime: 4, reactions: [] },
        ]));
      });
      await flush();

      expect(router.reactions).toHaveLength(1);
      const requested = new URL(router.reactions[0]!.url, 'http://x').searchParams.get('messageIds')?.split(',') ?? [];
      expect(requested).toEqual(['om_valid_1', 'om_valid_2']);

      // User adds a local reaction to om_valid_1 while hydration is still in flight.
      await act(async () => {
        api.updateHistoryReactions('s-rx-harden', 'om_valid_1', [{ emojiType: 'HEART', count: 1 }]);
      });
      await flush();

      // Hydration returns stale reaction for om_valid_1, valid+malformed mix for om_valid_2,
      // and an unrequested injection for om_already.
      await act(async () => {
        router.reactions[0]!.resolve(jsonResponse({
          ok: true,
          reactionsByMessageId: {
            om_valid_1: [{ emojiType: 'STALE', count: 9 }],
            om_valid_2: [
              { emojiType: 'OK', count: 2, operators: [{ id: 'ou_1', type: 'user' }, { id: 99, type: 'user' }] },
              { emojiType: 'BROKEN', count: -1 },
              { emojiType: '', count: 1 },
            ],
            om_already: [{ emojiType: 'INJECTED', count: 1 }],
          },
          reactionsCompleteByMessageId: {
            om_valid_1: false,
            om_valid_2: true,
            om_already: true,
          },
        }));
      });
      await flush();

      expect(api.historyState?.messages.find(m => m.messageId === 'om_valid_1')?.reactions).toEqual([
        { emojiType: 'HEART', count: 1 },
      ]);
      expect(api.historyState?.messages.find(m => m.messageId === 'om_valid_2')?.reactions).toEqual([
        { emojiType: 'OK', count: 2, operators: [{ id: 'ou_1', type: 'user' }] },
      ]);
      expect(api.historyState?.messages.find(m => m.messageId === 'om_valid_2')?.reactionsComplete).toBe(true);
      expect(api.historyState?.messages.find(m => m.messageId === 'om_already')?.reactions).toEqual([]);
    });

    it('sanitizes initial deferredCardIds and deferredCardCount on openSession', async () => {
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      await act(async () => api.openHistoryById('s-deferred-clean'));
      await act(async () => {
        router.history[0]!.resolve(pageResponse(
          [
            { messageId: 'om_keep', msgType: 'interactive', content: 'keep', createTime: 1 },
            { messageId: 'om_prot', msgType: 'interactive', content: '[masked]', createTime: 2, protectedRedacted: true },
            { messageId: 'om_del', msgType: 'interactive', content: 'del', createTime: 3, deleted: true },
          ],
          {
            deferredCardIds: ['om_keep', 'om_keep', 'om_prot', 'om_del', 'om_invisible', 'bad!id', 123, null],
            deferredCardCount: Number.NaN,
          },
        ));
      });
      await flush();

      expect(api.historyState?.deferredCardIds).toEqual(['om_keep']);
      expect(api.historyState?.deferredCardCount).toBe(1);

      // Also verify non-finite deferredCardCount without deferredCardIds normalizes to 0.
      await act(async () => api.openHistoryById('s-deferred-nan'));
      await act(async () => {
        router.history[1]!.resolve(pageResponse(
          [{ messageId: 'om_plain', msgType: 'text', content: 'plain', createTime: 1 }],
          { deferredCardCount: -5 },
        ));
      });
      await flush();
      expect(api.historyState?.deferredCardCount).toBe(0);
    });

    it('sanitizes deferred card ids and count when restoring an LRU cache entry', async () => {
      vi.useFakeTimers();
      const router = createRoutedFetch();
      vi.stubGlobal('fetch', router.fetchImpl);

      sessionHistoryLruCache.put('s-deferred-cache', {
        sessionId: 's-deferred-cache',
        loading: false,
        hasMore: false,
        messages: [
          { messageId: 'om_keep', msgType: 'interactive', content: 'keep', createTime: 1 },
          { messageId: 'om_prot', msgType: 'interactive', content: '[masked]', createTime: 2, protectedRedacted: true },
          { messageId: 'om_del', msgType: 'interactive', content: 'deleted', createTime: 3, deleted: true },
        ],
        deferredCardIds: ['om_keep', 'om_prot', 'om_del', 'bad!id'],
        deferredCardCount: 99,
      }, false);

      await act(async () => api.openHistoryById('s-deferred-cache'));
      expect(api.historyState?.deferredCardIds).toEqual(['om_keep']);
      expect(api.historyState?.deferredCardCount).toBe(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(router.cards).toHaveLength(1);
      const requestedIds = new URL(router.cards[0]!.url, 'http://x')
        .searchParams.get('messageIds')?.split(',') ?? [];
      expect(requestedIds).toEqual(['om_keep']);
    });
  });
});
