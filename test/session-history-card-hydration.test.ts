import { describe, expect, it } from 'vitest';
import { mergeHydratedCards } from '../src/dashboard/web/session-history/card-hydration.js';
import type { HistoryMessageItem } from '../src/dashboard/web/session-history/types.js';

function message(overrides: Partial<HistoryMessageItem> & { messageId: string }): HistoryMessageItem {
  return { msgType: 'interactive', ...overrides };
}

const goodCard = { schema: '2.0' as const, elements: [{ tag: 'markdown', content: 'ok' }] };

describe('mergeHydratedCards', () => {
  it('fills card/content only for messages that do not already have a card', () => {
    const current = [
      message({ messageId: 'om_1', content: 'fallback-1', reactions: [{ emojiType: 'OK', count: 1 }] }),
      message({ messageId: 'om_2', content: 'already-good', card: goodCard }),
    ];
    const hydrated = {
      om_1: { card: goodCard, content: 'resolved-1' },
      // A slow/stale batch must not overwrite a newer resolved card.
      om_2: { card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'stale' }] }, content: 'stale-2' },
    };
    const next = mergeHydratedCards(current, hydrated);
    expect(next[0]?.content).toBe('resolved-1');
    expect(next[0]?.card?.schema).toBe('2.0');
    expect(next[0]?.reactions).toHaveLength(1);
    expect(next[1]?.content).toBe('already-good');
    expect(next[1]?.card?.elements[0]).toMatchObject({ content: 'ok' });
  });

  it('preserves optimistic markers and returns the same reference when nothing is patchable', () => {
    const current = [message({ messageId: 'om_1', content: 'fb', _optimistic: true } as HistoryMessageItem)];
    const next = mergeHydratedCards(current, { om_1: { card: goodCard, content: 'c' } });
    expect(next[0]?.card).toBeDefined();
    expect((next[0] as { _optimistic?: boolean })._optimistic).toBe(true);

    const onlyResolved = [message({ messageId: 'om_2', card: goodCard })];
    expect(mergeHydratedCards(onlyResolved, { om_2: { card: goodCard } })).toBe(onlyResolved);
    expect(mergeHydratedCards(current, {})).toBe(current);
  });
});
