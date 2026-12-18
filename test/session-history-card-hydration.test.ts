import { describe, expect, it } from 'vitest';
import { mergeHydratedCards } from '../src/dashboard/web/session-history/card-hydration.js';
import type { HistoryMessageItem } from '../src/dashboard/web/session-history/types.js';

function message(overrides: Partial<HistoryMessageItem> & { messageId: string }): HistoryMessageItem {
  return { msgType: 'interactive', ...overrides };
}

const goodCard = { schema: '2.0' as const, elements: [{ tag: 'markdown', content: 'ok' }] };

describe('mergeHydratedCards', () => {
  it('fills card only for messages without one and never overwrites content', () => {
    const current = [
      message({ messageId: 'om_1', content: 'fallback-1', reactions: [{ emojiType: 'OK', count: 1 }] }),
      message({ messageId: 'om_2', content: 'already-good', card: goodCard }),
    ];
    const hydrated = {
      om_1: { card: goodCard, content: 'resolved-1' },
      om_2: { card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'stale' }] }, content: 'stale-2' },
    };
    const next = mergeHydratedCards(current, hydrated);
    expect(next[0]?.card?.schema).toBe('2.0');
    expect(next[0]?.content).toBe('fallback-1');
    expect(next[0]?.reactions).toHaveLength(1);
    expect(next[1]?.content).toBe('already-good');
    expect(next[1]?.card?.elements[0]).toMatchObject({ content: 'ok' });
  });

  it('skips a batch whose base content changed after the batch was built (CAS)', () => {
    const current = [message({ messageId: 'om_1', content: 'newer-useful-fallback' })];
    const base = new Map([['om_1', { content: 'older-fallback' }]]);
    const next = mergeHydratedCards(current, { om_1: { card: goodCard, content: 'stale-card' } }, base);
    expect(next).toBe(current);
    expect(next[0]?.card).toBeUndefined();
    expect(next[0]?.content).toBe('newer-useful-fallback');
  });

  it('skips a same-text card whose updateTime advanced (version CAS)', () => {
    const current = [message({ messageId: 'om_1', content: 'same-fallback', updateTime: 2000 })];
    const base = new Map([['om_1', { content: 'same-fallback', updateTime: 1000 }]]);
    const next = mergeHydratedCards(current, { om_1: { card: { ...goodCard, elements: [{ tag: 'markdown', content: 'stale-v1' }] } } }, base);
    expect(next).toBe(current);
    expect(next[0]?.card).toBeUndefined();
  });

  it('applies when content and updateTime match and preserves optimistic markers', () => {
    const current = [message({ messageId: 'om_1', content: 'fb', updateTime: 5, _optimistic: true } as HistoryMessageItem)];
    const base = new Map([['om_1', { content: 'fb', updateTime: 5 }]]);
    const next = mergeHydratedCards(current, { om_1: { card: goodCard, content: 'c' } }, base);
    expect(next[0]?.card).toBeDefined();
    expect(next[0]?.content).toBe('fb');
    expect((next[0] as { _optimistic?: boolean })._optimistic).toBe(true);

    const onlyResolved = [message({ messageId: 'om_2', card: goodCard })];
    expect(mergeHydratedCards(onlyResolved, { om_2: { card: goodCard } })).toBe(onlyResolved);
    expect(mergeHydratedCards(current, {})).toBe(current);
  });
});
