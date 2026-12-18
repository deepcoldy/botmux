import { describe, expect, it } from 'vitest';
import { cardHydrationKey, mergeHydratedCards } from '../src/dashboard/web/session-history/card-hydration.js';
import type { HistoryMessageItem } from '../src/dashboard/web/session-history/types.js';

function message(overrides: Partial<HistoryMessageItem> & { messageId: string }): HistoryMessageItem {
  return { msgType: 'interactive', ...overrides };
}

describe('mergeHydratedCards', () => {
  it('patches card/content/parts for matching ids while preserving reactions and optimistic flags', () => {
    const current = [
      message({ messageId: 'om_1', content: 'fallback-1', reactions: [{ emojiType: 'OK', count: 1 }] }),
      message({ messageId: 'om_2', content: 'fallback-2', _optimistic: true } as HistoryMessageItem),
    ];
    const hydrated = [
      message({
        messageId: 'om_1',
        content: 'resolved-1',
        card: { schema: '2.0', elements: [{ tag: 'markdown' }] },
        parts: [{ type: 'card', card: { schema: '2.0', elements: [] } }],
      }),
    ];
    const next = mergeHydratedCards(current, hydrated);
    expect(next[0]?.content).toBe('resolved-1');
    expect(next[0]?.card?.schema).toBe('2.0');
    expect(next[0]?.parts).toHaveLength(1);
    // Client-only fields survive the patch.
    expect(next[0]?.reactions).toHaveLength(1);
    expect((next[1] as { _optimistic?: boolean })._optimistic).toBe(true);
    expect(next[1]?.content).toBe('fallback-2');
  });

  it('returns the same reference when no id matches or hydration is empty', () => {
    const current = [message({ messageId: 'om_1' })];
    expect(mergeHydratedCards(current, [message({ messageId: 'om_other', content: 'x' })])).toBe(current);
    expect(mergeHydratedCards(current, [])).toBe(current);
  });
});

describe('cardHydrationKey', () => {
  it('scopes latest and each earlier token separately per session', () => {
    expect(cardHydrationKey('s1', { kind: 'latest' })).toBe('s1\u0000latest');
    expect(cardHydrationKey('s1', { kind: 'earlier', pageToken: 't1' })).toBe('s1\u0000earlier\u0000t1');
    expect(cardHydrationKey('s1', { kind: 'earlier', pageToken: 't2' }))
      .not.toBe(cardHydrationKey('s1', { kind: 'earlier', pageToken: 't1' }));
    expect(cardHydrationKey('s2', { kind: 'latest' })).not.toBe(cardHydrationKey('s1', { kind: 'latest' }));
  });
});
