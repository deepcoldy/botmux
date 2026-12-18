import { describe, expect, it, vi } from 'vitest';
import { SessionHistoryThreadIdCache } from '../src/im/lark/session-history-thread-cache.js';

describe('Dashboard topic thread-id cache', () => {
  it('caches only successful bindings, scoped by app/chat/root', async () => {
    const cache = new SessionHistoryThreadIdCache();
    const binding = { larkAppId: 'cli_a', chatId: 'oc_a', rootMessageId: 'om_root' };
    const resolver = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce('omt_topic');

    expect(await cache.resolve(binding, resolver)).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(await cache.resolve(binding, resolver)).toBe('omt_topic');
    expect(await cache.resolve(binding, resolver)).toBe('omt_topic');
    expect(resolver).toHaveBeenCalledTimes(2);

    const otherChat = vi.fn(async () => 'omt_other');
    expect(await cache.resolve({ ...binding, chatId: 'oc_b' }, otherChat)).toBe('omt_other');
    expect(otherChat).toHaveBeenCalledTimes(1);
  });

  it('expires entries and evicts the least recently used binding', async () => {
    let now = 1_000;
    const cache = new SessionHistoryThreadIdCache({ maxEntries: 2, ttlMs: 100, now: () => now });
    const resolve = async (rootMessageId: string) => {
      const result = await cache.resolve(
        { larkAppId: 'cli_a', chatId: 'oc_a', rootMessageId },
        async () => `omt_${rootMessageId}`,
      );
      return result;
    };
    expect(await resolve('om_a')).toBe('omt_om_a');
    expect(await resolve('om_b')).toBe('omt_om_b');
    expect(await resolve('om_a')).toBe('omt_om_a');
    expect(await resolve('om_c')).toBe('omt_om_c');
    expect(cache.size).toBe(2);

    now += 101;
    let lookups = 0;
    await cache.resolve(
      { larkAppId: 'cli_a', chatId: 'oc_a', rootMessageId: 'om_a' },
      async () => { lookups += 1; return 'omt_new_a'; },
    );
    expect(lookups).toBe(1);
  });
});
