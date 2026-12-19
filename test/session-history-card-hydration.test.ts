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
    const { messages, appliedIds } = mergeHydratedCards(current, hydrated);
    expect(appliedIds).toEqual(['om_1']);
    expect(messages[0]?.card?.schema).toBe('2.0');
    expect(messages[0]?.content).toBe('fallback-1');
    expect(messages[0]?.reactions).toHaveLength(1);
    expect(messages[1]?.content).toBe('already-good');
    expect(messages[1]?.card?.elements[0]).toMatchObject({ content: 'ok' });
  });

  it('skips a batch whose base content changed after the batch was built (CAS)', () => {
    const current = [message({ messageId: 'om_1', content: 'newer-useful-fallback' })];
    const base = new Map([['om_1', { content: 'older-fallback' }]]);
    const result = mergeHydratedCards(current, { om_1: { card: goodCard, content: 'stale-card' } }, base);
    expect(result.messages).toBe(current);
    expect(result.appliedIds).toEqual([]);
    expect(result.messages[0]?.card).toBeUndefined();
    expect(result.messages[0]?.content).toBe('newer-useful-fallback');
  });

  it('skips a same-text card whose updateTime advanced (version CAS)', () => {
    const current = [message({ messageId: 'om_1', content: 'same-fallback', updateTime: 2000 })];
    const base = new Map([['om_1', { content: 'same-fallback', updateTime: 1000 }]]);
    const result = mergeHydratedCards(current, { om_1: { card: { ...goodCard, elements: [{ tag: 'markdown', content: 'stale-v1' }] } } }, base);
    expect(result.appliedIds).toEqual([]);
    expect(result.messages[0]?.card).toBeUndefined();
  });

  it('replaces an explicit deferred id even with a partial card and reports it applied', () => {
    const current = [message({ messageId: 'om_d', content: 'fmt-a', card: { schema: '1.0', elements: [] } })];
    const result = mergeHydratedCards(current, { om_d: { card: goodCard } }, undefined, new Set(['om_d']));
    expect(result.appliedIds).toEqual(['om_d']);
    expect(result.messages[0]?.card?.schema).toBe('2.0');
  });

  it('rejects replacement when the captured card identity changed, even with equal text and updateTime', () => {
    const previousCard = { schema: '1.0' as const, elements: [] };
    const freshCard = { schema: '2.0' as const, elements: [{ tag: 'markdown', content: 'fresh' }] };
    const current = [message({ messageId: 'om_d', content: 'same', updateTime: 5, card: freshCard })];
    const base = new Map([['om_d', { content: 'same', updateTime: 5, card: previousCard }]]);
    const result = mergeHydratedCards(current, { om_d: { card: goodCard } }, base, new Set(['om_d']));
    expect(result.messages).toBe(current);
    expect(result.appliedIds).toEqual([]);
  });

  it('applies when content/updateTime match and preserves optimistic markers', () => {
    const current = [message({ messageId: 'om_1', content: 'fb', updateTime: 5, _optimistic: true } as HistoryMessageItem)];
    const base = new Map([['om_1', { content: 'fb', updateTime: 5 }]]);
    const result = mergeHydratedCards(current, { om_1: { card: goodCard, content: 'c' } }, base);
    expect(result.appliedIds).toEqual(['om_1']);
    expect(result.messages[0]?.card).toBeDefined();
    expect(result.messages[0]?.content).toBe('fb');
    expect((result.messages[0] as { _optimistic?: boolean })._optimistic).toBe(true);

    const onlyResolved = [message({ messageId: 'om_2', card: goodCard })];
    const noop = mergeHydratedCards(onlyResolved, { om_2: { card: goodCard } });
    expect(noop.messages).toBe(onlyResolved);
    expect(noop.appliedIds).toEqual([]);
    expect(mergeHydratedCards(current, {}).appliedIds).toEqual([]);
  });

  it('never attaches a hydrated card to a protected row even with a replace intent', () => {
    const secretCard = { schema: '2.0' as const, elements: [{ tag: 'markdown', content: 'SECRET' }] };
    const current = [message({
      messageId: 'om_protected', content: 'masked', protectedRedacted: true,
    })];
    const result = mergeHydratedCards(
      current,
      { om_protected: { card: secretCard, content: 'SECRET' } },
      undefined,
      new Set(['om_protected']),
    );
    expect(result.appliedIds).toEqual([]);
    expect(result.messages[0]?.card).toBeUndefined();
    expect(result.messages[0]?.protectedRedacted).toBe(true);
  });

  it('never attaches a hydrated card to a recalled/deleted row', () => {
    const current = [message({ messageId: 'om_deleted', deleted: true, content: '' })];
    const result = mergeHydratedCards(
      current,
      { om_deleted: { card: goodCard, content: 'stale' } },
    );
    expect(result.appliedIds).toEqual([]);
    expect(result.messages[0]?.card).toBeUndefined();
  });
});
