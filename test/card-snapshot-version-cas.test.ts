import { describe, expect, it } from 'vitest';
import { SessionHistoryCardCache } from '../src/dashboard/session-history-card-cache.js';

const v2 = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'v2' }] } });
const v1 = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'v1' }] } });

describe('SessionHistoryCardCache version CAS', () => {
  it('rejects an older message version overwriting a newer snapshot', () => {
    const cache = new SessionHistoryCardCache({ now: () => 1_000 });
    expect(cache.record('om_1', v2, { messageUpdateTime: 2000 })).toBe(true);
    // Stale concurrent resolution for an older update_time must not roll back.
    expect(cache.record('om_1', v1, { messageUpdateTime: 1000 })).toBe(false);
    const entry = cache.getEntry('om_1');
    expect(entry?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
  });

  it('accepts a newer version and allows equal-version writes', () => {
    const cache = new SessionHistoryCardCache({ now: () => 1_000 });
    cache.record('om_1', v1, { messageUpdateTime: 1000 });
    expect(cache.record('om_1', v2, { messageUpdateTime: 2000 })).toBe(true);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
    // Same version (concurrent identical resolution) is last-writer-wins.
    expect(cache.record('om_1', v1, { messageUpdateTime: 2000 })).toBe(true);
  });

  it('keeps last-writer-wins for writes without a version (card actions)', () => {
    const cache = new SessionHistoryCardCache({ now: () => 1_000 });
    cache.record('om_1', v1);
    expect(cache.record('om_1', v2)).toBe(true);
    expect(cache.getEntry('om_1')?.card).toMatchObject({ body: { elements: [{ content: 'v2' }] } });
  });
});
