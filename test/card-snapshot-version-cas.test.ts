import { describe, expect, it } from 'vitest';
import { SessionHistoryCardCache } from '../src/dashboard/session-history-card-cache.js';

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
    cache.recordResolved('om_1', v2, { messageUpdateTime: 2000 }, 0);
    const rev = cache.peekRevision('om_1');
    expect(cache.recordResolved('om_1', v1, undefined, rev)).toBe(false);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
  });
});
