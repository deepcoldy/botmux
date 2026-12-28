import { afterEach, describe, expect, it } from 'vitest';
import {
  SessionHistoryCardCache,
  sessionHistoryCardCache,
  bindCardKitSnapshotId,
  deleteCardSnapshotElement,
  recordCardSnapshot,
} from '../src/dashboard/session-history-card-cache.js';
import {
  setSessionHistoryLiveObserver,
  type SessionHistoryLiveObservation,
} from '../src/dashboard/session-history-live-bridge.js';

const v2 = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'v2' }] } });
const v1 = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'v1' }] } });

describe('SessionHistoryCardCache version CAS', () => {
  it('rejects an older message version overwriting a newer snapshot via record()', () => {
    const cache = new SessionHistoryCardCache({ now: () => 1_000 });
    expect(cache.record('om_1', v2, { messageUpdateTime: 2000 })).toBe(true);
    expect(cache.record('om_1', v1, { messageUpdateTime: 1000 })).toBe(false);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
  });

  it('accepts a newer version and equal-version writes', () => {
    const cache = new SessionHistoryCardCache({ now: () => 1_000 });
    cache.record('om_1', v1, { messageUpdateTime: 1000 });
    expect(cache.record('om_1', v2, { messageUpdateTime: 2000 })).toBe(true);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
    expect(cache.record('om_1', v1, { messageUpdateTime: 2000 })).toBe(true);
  });

  it('keeps last-writer-wins for version-less card-action writes', () => {
    const cache = new SessionHistoryCardCache({ now: () => 1_000 });
    cache.record('om_1', v1);
    expect(cache.record('om_1', v2)).toBe(true);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
  });

  it('recordResolved rejects a stale write whose expected revision moved', () => {
    const cache = new SessionHistoryCardCache({ now: () => 1_000 });
    // Both requests start from "absent" (revision 0).
    const revA = cache.peekRevision('om_1');
    const revB = cache.peekRevision('om_1');
    expect(revA).toBe(0);
    expect(revB).toBe(0);
    // B resolves and writes first.
    expect(cache.recordResolved('om_1', v2, { messageUpdateTime: 2000 }, revB)).toBe(true);
    // A's stale write carries the old expected revision -> rejected.
    expect(cache.recordResolved('om_1', v1, { messageUpdateTime: 1000 }, revA)).toBe(false);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
  });

  it('recordResolved rejects a version-less write over a versioned snapshot', () => {
    const cache = new SessionHistoryCardCache({ now: () => 1_000 });
    const initialRevision = cache.peekRevision('om_1');
    cache.recordResolved('om_1', v2, { messageUpdateTime: 2000 }, initialRevision);
    const rev = cache.peekRevision('om_1');
    expect(cache.recordResolved('om_1', v1, undefined, rev)).toBe(false);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
  });

  it('rejects a stale revision even when both writes carry the same message version', () => {
    const cache = new SessionHistoryCardCache();
    const expected = cache.peekRevision('om_1');
    expect(cache.recordResolved('om_1', v1, { messageUpdateTime: 1000 }, expected)).toBe(true);
    expect(cache.recordResolved('om_1', v2, { messageUpdateTime: 1000 }, expected)).toBe(false);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v1' }] } });
  });

  it('allows a strictly newer message version to win after the revision moved', () => {
    const cache = new SessionHistoryCardCache();
    const expected = cache.peekRevision('om_1');
    expect(cache.recordResolved('om_1', v1, { messageUpdateTime: 1000 }, expected)).toBe(true);
    expect(cache.recordResolved('om_1', v2, { messageUpdateTime: 2000 }, expected)).toBe(true);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
  });

  it('does not delete a newer action snapshot when a stale resolution is malformed', () => {
    const cache = new SessionHistoryCardCache();
    cache.record('om_1', v2);
    const revision = cache.peekRevision('om_1');
    expect(cache.recordResolved('om_1', 'not-json', undefined, revision)).toBe(false);
    expect(cache.peekRevision('om_1')).toBe(revision);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
  });

  it('moves the revision when an element of a card that was never cached is updated', () => {
    const cache = new SessionHistoryCardCache();
    const before = cache.peekRevision('om_1');
    expect(cache.updateElementContent('card_1', 'el_1', 'new text', 'om_1')).toBe(false);
    expect(cache.peekRevision('om_1')).not.toBe(before);
    expect(cache.recordResolved('om_1', v1, undefined, before)).toBe(false);
  });

  it('does not reuse revision zero after the current entry is evicted', () => {
    const cache = new SessionHistoryCardCache({ maxEntries: 1 });
    const expected = cache.peekRevision('om_1');
    expect(cache.recordResolved('om_1', v2, undefined, expected)).toBe(true);
    cache.record('om_other', v1);
    expect(cache.getEntry('om_1')).toBeUndefined();
    expect(cache.recordResolved('om_1', v1, undefined, expected)).toBe(false);
    expect(cache.getEntry('om_1')).toBeUndefined();
  });

  it('fails closed when bounded revision metadata itself was evicted', () => {
    const cache = new SessionHistoryCardCache({ maxEntries: 1 });
    const expected = cache.peekRevision('om_1');
    cache.peekRevision('om_2');
    cache.peekRevision('om_3');
    expect(cache.recordResolved('om_1', v1, undefined, expected)).toBe(false);
    expect(cache.getEntry('om_1')).toBeUndefined();
  });

  it.each(['delete', 'ttl', 'invalid-action'])('invalidates an in-flight revision on %s', kind => {
    let now = 1_000;
    const cache = new SessionHistoryCardCache({ now: () => now, ttlMs: 1_000 });
    expect(cache.record('om_1', v2)).toBe(true);
    const expected = cache.peekRevision('om_1');
    if (kind === 'delete') cache.delete('om_1');
    if (kind === 'ttl') {
      now += 1_001;
      expect(cache.getEntry('om_1')).toBeUndefined();
    }
    if (kind === 'invalid-action') expect(cache.record('om_1', 'not-json')).toBe(false);
    expect(cache.recordResolved('om_1', v1, undefined, expected)).toBe(false);
    expect(cache.getEntry('om_1')).toBeUndefined();
  });

  it('preserves the current winner when a resolved write exceeds its size budget', () => {
    const cache = new SessionHistoryCardCache({ maxEntryBytes: 256 });
    const expected = cache.peekRevision('om_1');
    expect(cache.recordResolved('om_1', v1, { messageUpdateTime: 1000 }, expected)).toBe(true);
    const revision = cache.peekRevision('om_1');
    const oversized = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'x'.repeat(1024) }] } });
    expect(cache.recordResolved('om_1', oversized, { messageUpdateTime: 2000 }, revision)).toBe(false);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v1' }] } });
  });
});

describe('CardKit mutation invalidation with omitted messageId', () => {
  afterEach(() => {
    setSessionHistoryLiveObserver(undefined);
    sessionHistoryCardCache.clear();
  });

  it('still emits card-invalidate after a miss deletes the cardId mapping', () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(o => observations.push(o));
    sessionHistoryCardCache.clear();

    const messageId = 'om_cardkit_optional_id';
    const cardId = 'card_kit_optional_id';
    const cardJson = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', element_id: 'el_present', content: 'keep' }] },
    });
    expect(recordCardSnapshot(messageId, cardJson, { larkAppId: 'cli', chatId: 'oc' })).toBe(true);
    bindCardKitSnapshotId(cardId, messageId);

    // Caller omits messageId; the element id does not exist -> mutation misses
    // and invalidate() removes the cardId->messageId mapping.
    const accepted = deleteCardSnapshotElement(cardId, 'el_absent');
    expect(accepted).toBe(false);

    const invalidations = observations.filter(o => o.kind === 'card-invalidate');
    expect(invalidations).toHaveLength(1);
    expect(invalidations[0]).toMatchObject({ kind: 'card-invalidate', messageId });
  });
});
