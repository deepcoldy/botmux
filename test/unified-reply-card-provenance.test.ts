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
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  MemoryCardActionProvenanceStore,
  clearStagedCardRebindsForTest,
  commitStagedCardRebind,
  getPersistedCardSenderPluginId,
  hasPersistedFinalDeliveryEvidence,
  recordUnifiedReplyCardProvenance,
  rollbackStagedCardRebind,
  setCardActionProvenanceStoreForTest,
  stageCardResponseRebind,
  stagedCardRebindTakesOver,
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

  it('recovers ownership from durable reply-store evidence after a crash (no transport in retry)', () => {
    // Kimi R21-addendum 6251917980 P2-1 (crashRecoveryOwner=null): the first
    // process delivered the card and persisted finalDelivered but died before
    // the provenance write; the retry hits the store early-return with no
    // send/patch callback. persistedDelivery lets the seam establish the
    // missing binding from the durable evidence.
    const store = new MemoryCardActionProvenanceStore();
    const recovered = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-a', larkAppId: APP, responseKind: 'final',
      persistedDelivery: true, store,
    });
    expect(recovered).toMatchObject({ conflict: false, record: { pluginId: 'plugin-a', source: 'cli-send' } });
    expect(store.get(MESSAGE)).toMatchObject({ pluginId: 'plugin-a' });

    // The recovered binding actually routes name-only clicks to A.
    const { gateway, requests, fallback } = makeGateway(store);
    return gateway.dispatch(
      { action: { tag: 'select_static', name: 'demo.pick' }, open_message_id: MESSAGE } as any,
      APP,
    ).then(() => {
      expect(fallback).not.toHaveBeenCalled();
      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toBe('http://127.0.0.1:43210/cb');
    });
  });

  it('keeps first-owner immutability for persisted recovery and never rebinds', () => {
    const store = new MemoryCardActionProvenanceStore();
    // B already owns the message (e.g. an authoritative transport rebind).
    recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-b', larkAppId: APP, responseKind: 'final',
      contentPublished: true, store,
    });
    // A's crash-recovery retry presents persisted evidence but no transport;
    // it must not steal the binding.
    const recovery = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-a', larkAppId: APP, responseKind: 'final',
      persistedDelivery: true, store,
    });
    expect(recovery?.conflict).toBe(true);
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-b');

    // persistedDelivery alone with responseKind progress also stays immutable.
    const progressRecovery = recordUnifiedReplyCardProvenance({
      messageId: MESSAGE, pluginId: 'plugin-a', larkAppId: APP, responseKind: 'progress',
      persistedDelivery: true, store,
    });
    expect(progressRecovery?.conflict).toBe(true);
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-b');
  });

  it('recognizes the TurnReplyCardStore finalDelivered early-return evidence shape', () => {
    const earlyReturnWithFinalCard = {
      messageId: 'om_crash_recovery',
      delivered: true,
      card: '{"schema":"2.0"}',
      record: { finalDelivered: true, messageId: 'om_crash_recovery', finalCard: '{"schema":"2.0"}' },
    };
    expect(hasPersistedFinalDeliveryEvidence(earlyReturnWithFinalCard)).toBe(true);
    const earlyReturnWithLastCard = {
      messageId: 'om_crash_recovery_2',
      delivered: true,
      card: '{"elements":[]}',
      record: { finalDelivered: true, lastCard: '{"elements":[]}' },
    };
    expect(hasPersistedFinalDeliveryEvidence(earlyReturnWithLastCard)).toBe(true);

    // Negative controls: no durable final flag, no card body, bad message id,
    // or a transport result whose record has not reached finalDelivered.
    expect(hasPersistedFinalDeliveryEvidence({ messageId: 'om_x', record: { finalDelivered: false, finalCard: '{}' } })).toBe(false);
    expect(hasPersistedFinalDeliveryEvidence({ messageId: 'om_x', record: { finalDelivered: true } })).toBe(false);
    expect(hasPersistedFinalDeliveryEvidence({ messageId: 'not-an-om', record: { finalDelivered: true, finalCard: '{}' } })).toBe(false);
    expect(hasPersistedFinalDeliveryEvidence({ messageId: 'om_x' })).toBe(false);
    expect(hasPersistedFinalDeliveryEvidence(undefined)).toBe(false);
    expect(hasPersistedFinalDeliveryEvidence(null)).toBe(false);
  });

  it('extracts the durable original sender owner for crash-recovery attribution (Kimi 6252471190 P2-2)', () => {
    const earlyReturn = {
      messageId: MESSAGE,
      record: { finalDelivered: true, finalCard: 'card-A', senderPluginId: 'plugin-a' },
    };
    expect(getPersistedCardSenderPluginId(earlyReturn)).toBe('plugin-a');
    // Whitespace is trimmed.
    expect(getPersistedCardSenderPluginId({ record: { senderPluginId: '  plugin-a ' } })).toBe('plugin-a');
    // Pre-feature records / malformed shapes fail closed (undefined -> cli skips write).
    expect(getPersistedCardSenderPluginId({ record: { finalDelivered: true, finalCard: 'x' } })).toBeUndefined();
    expect(getPersistedCardSenderPluginId({ record: { senderPluginId: '   ' } })).toBeUndefined();
    expect(getPersistedCardSenderPluginId({ record: {} })).toBeUndefined();
    expect(getPersistedCardSenderPluginId(undefined)).toBeUndefined();
    expect(getPersistedCardSenderPluginId(null)).toBeUndefined();
  });
});

describe('staged card response rebind (P2-4 two-phase commit)', () => {
  afterEach(() => {
    clearStagedCardRebindsForTest();
    setCardActionProvenanceStoreForTest(undefined);
  });

  it('stages without writing, commits the rebind, and rolls back by dropping the stage', () => {
    const store = new MemoryCardActionProvenanceStore();
    setCardActionProvenanceStoreForTest(store);
    store.record({ messageId: MESSAGE, larkAppId: APP, pluginId: 'plugin-a', source: 'cli-send' });

    const token = stageCardResponseRebind({ messageId: MESSAGE, larkAppId: APP, pluginId: 'plugin-b' });
    expect(token).toMatch(/^prb_/);
    // The committed owner is unchanged while the rebind is staged.
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-a');

    commitStagedCardRebind(token);
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-b');
    // Commit is idempotent and safe for unknown tokens.
    expect(() => commitStagedCardRebind(token)).not.toThrow();
    expect(() => commitStagedCardRebind('prb_does_not_exist')).not.toThrow();

    // A second stage rolled back leaves the committed owner at B.
    const token2 = stageCardResponseRebind({ messageId: MESSAGE, larkAppId: APP, pluginId: 'plugin-a' });
    rollbackStagedCardRebind(token2);
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-b');
    expect(() => rollbackStagedCardRebind('prb_does_not_exist')).not.toThrow();
  });

  it('tells a takeover from another plugin apart, and assumes one when the owner cannot be read', () => {
    const store = new MemoryCardActionProvenanceStore();
    setCardActionProvenanceStoreForTest(store);
    const takesOver = (pluginId: string) =>
      stagedCardRebindTakesOver(stageCardResponseRebind({ messageId: MESSAGE, larkAppId: APP, pluginId }));
    expect(takesOver('plugin-a')).toBe(false);
    store.record({ messageId: MESSAGE, larkAppId: APP, pluginId: 'plugin-a', source: 'cli-send' });
    expect(takesOver('plugin-a')).toBe(false);
    expect(takesOver('plugin-b')).toBe(true);
    store.get = () => { throw new Error('unreadable'); };
    expect(takesOver('plugin-a')).toBe(true);
    expect(stagedCardRebindTakesOver('prb_does_not_exist')).toBe(true);
  });

  it('retains the stage and propagates when the durable commit write fails, then retries successfully', () => {
    const store = new MemoryCardActionProvenanceStore();
    store.record({ messageId: MESSAGE, larkAppId: APP, pluginId: 'plugin-a', source: 'cli-send' });
    const failingStore = {
      ...store,
      record: () => {
        throw new Error('provenance disk full');
      },
    };
    setCardActionProvenanceStoreForTest(failingStore as any);

    const token = stageCardResponseRebind({ messageId: MESSAGE, larkAppId: APP, pluginId: 'plugin-b' });
    // The commit must surface the write failure and MUST NOT drop the stage.
    expect(() => commitStagedCardRebind(token)).toThrow('provenance disk full');
    // The committed owner is still A (rebind not persisted).
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-a');

    // Once the store is healthy again, the retained stage commits.
    setCardActionProvenanceStoreForTest(store);
    expect(() => commitStagedCardRebind(token)).not.toThrow();
    expect(store.get(MESSAGE)?.pluginId).toBe('plugin-b');
  });
});
