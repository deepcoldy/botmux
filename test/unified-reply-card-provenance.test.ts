/**
 * Regression for the unified reply-card provenance wiring (Kimi R18 P3,
 * review 6250854553): the unified `replyStore` create/PATCH branch in cli.ts
 * must record the card-sender binding with rebind semantics for FINAL
 * deliveries, so a later plugin's final PATCH that replaces the turn card
 * content moves name-only routing to the new owner.
 *
 * The cli branch calls the exported `recordUnifiedReplyCardProvenance` seam
 * (the inline `rebind: effectiveResponseKind === 'final'` decision was
 * extracted here so the wiring is mutation-tested). This file drives the seam
 * with a real Memory store and the real card-action gateway.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MemoryCardActionProvenanceStore,
  recordUnifiedReplyCardProvenance,
} from '../src/core/plugins/card-action-provenance.js';
import { createPluginCardActionGateway } from '../src/core/plugins/card-actions/gateway.js';

const APP = 'cli_app';
const MESSAGE = 'om_unified_patch';

function makeGateway(store: MemoryCardActionProvenanceStore) {
  const requests: Array<{ url: string; action: string }> = [];
  const fallback = vi.fn(async () => ({ fallback: true }));
  const gateway = createPluginCardActionGateway({
    resolvePluginIds: () => ['plugin-a', 'plugin-b'],
    readRegistry: () => ({
      schemaVersion: 1,
      plugins: {
        'plugin-a': {
          id: 'plugin-a',
          contributions: { cardActions: { schemaVersion: 1, endpoint: '/cb', actions: ['demo.pick'] } },
        },
        'plugin-b': {
          id: 'plugin-b',
          contributions: { cardActions: { schemaVersion: 1, endpoint: '/cb', actions: ['demo.pick'] } },
        },
      },
    } as any),
    readServiceState: (pluginId: string) => ({
      pluginId, status: 'online', port: pluginId === 'plugin-b' ? 43211 : 43210,
    }) as any,
    readToken: () => 'tok',
    request: async (url: string, init: any) => {
      requests.push({ url: String(url), action: JSON.parse(String(init?.body ?? '{}')).actionName });
      return new Response(JSON.stringify({ schemaVersion: 1, ack: { toast: { type: 'success' } } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    },
    fallback,
    readProvenance: (id: string) => store.get(id),
    recordProvenance: (input: any) => store.record(input),
    log: { info() {}, warn() {}, error() {} },
  });
  return { gateway, requests, fallback };
}

describe('recordUnifiedReplyCardProvenance (unified reply-card final rebind)', () => {
  it('rebinds A→B after a final PATCH and routes subsequent name-only clicks to B', async () => {
    const store = new MemoryCardActionProvenanceStore();

    // A establishes the first unified card ownership (final create/PATCH).
    const first = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-a', larkAppId: APP, responseKind: 'final',
      contentPublished: true, store,
    });
    expect(first).toMatchObject({ conflict: false, record: { pluginId: 'plugin-a' } });
    expect(store.get(MESSAGE)).toMatchObject({ pluginId: 'plugin-a', source: 'cli-send' });

    // B's final delivery PATCHes the same turn message with B's card content.
    const second = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-b', larkAppId: APP, responseKind: 'final',
      contentPublished: true, store,
    });
    expect(second).toMatchObject({ conflict: false, record: { pluginId: 'plugin-b' } });
    expect(store.get(MESSAGE)).toMatchObject({ pluginId: 'plugin-b' });

    // The real gateway routes the legacy name-only event to the new content owner.
    const { gateway, requests, fallback } = makeGateway(store);
    await gateway.dispatch(
      { action: { tag: 'select_static', name: 'demo.pick' }, open_message_id: MESSAGE } as any,
      APP,
    );
    expect(fallback).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('http://127.0.0.1:43211/cb');
    expect(requests[0]!.action).toBe('demo.pick');
  });

  it('does not write/rebind on a ledger replay or without actual content publication', () => {
    const store = new MemoryCardActionProvenanceStore();
    // A owns the card, then B's real final PATCH moved ownership to B.
    recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-a', larkAppId: APP, responseKind: 'final',
      contentPublished: true, store,
    });
    recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-b', larkAppId: APP, responseKind: 'final',
      contentPublished: true, store,
    });
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-b');

    // A's retry is served from the ledger replay (deliveryReplayed=true): no
    // new create/PATCH, so the seam writes nothing and B keeps ownership.
    const replay = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-a', larkAppId: APP,
      responseKind: 'final', deliveryReplayed: true, contentPublished: false, store,
    });
    expect(replay).toBeUndefined();
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-b');

    // A final call whose reply-store update hit the finalDelivered early-return
    // (no send/patch transport invoked) has no contentPublished evidence.
    const noPublish = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-a', larkAppId: APP,
      responseKind: 'final', contentPublished: false, store,
    });
    expect(noPublish).toBeUndefined();
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-b');

    // The evidence flag is mandatory: an omitted flag (older/direct caller)
    // must not be treated as a publication either.
    const omitted = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-a', larkAppId: APP, responseKind: 'final', store,
    });
    expect(omitted).toBeUndefined();
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-b');
  });

  it('keeps first-owner immutability for progress deliveries (no rebind)', () => {
    const store = new MemoryCardActionProvenanceStore();
    recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-a', larkAppId: APP, responseKind: 'final',
      contentPublished: true, store,
    });
    // A progress update from B must not move the binding.
    const progress = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-b', larkAppId: APP, responseKind: 'progress',
      contentPublished: true, store,
    });
    expect(progress?.conflict).toBe(true);
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-a');
  });

  it('writes nothing for legacy replay suppression or plain sends', () => {
    const store = new MemoryCardActionProvenanceStore();
    const legacy = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-b', larkAppId: APP, responseKind: 'final',
      legacyBridge: true, contentPublished: true, store,
    });
    expect(legacy).toBeUndefined();
    expect(store.get(MESSAGE)).toBeUndefined();

    const plain = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: undefined, larkAppId: APP, responseKind: 'final',
      contentPublished: true, store,
    });
    expect(plain).toBeUndefined();
    expect(store.get(MESSAGE)).toBeUndefined();
  });
});
