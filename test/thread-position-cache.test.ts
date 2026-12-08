import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseThreadMessagePosition, ThreadPositionCache } from '../src/im/lark/thread-position-cache.js';

afterEach(() => vi.useRealTimers());

describe('thread positions', () => {
  it.each([0, 18, Number.MAX_SAFE_INTEGER, '0', '0018', String(Number.MAX_SAFE_INTEGER)])('accepts exact native position %j', value => {
    expect(parseThreadMessagePosition(value)).toBe(Number(value));
  });
  it.each([undefined, null, true, '', ' ', '1.5', '1e2', '-1', -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, '9007199254740992'])('rejects invalid position %j', value => {
    expect(parseThreadMessagePosition(value)).toBeUndefined();
  });
  it('uses fresh entries, isolates apps, and refetches dirty or expired topics', async () => {
    vi.useFakeTimers();
    const cache = new ThreadPositionCache();
    const load = vi.fn(async () => 42);
    expect(cache.get('app', 'omt_a')).toBeUndefined();
    await cache.refresh('app', ['omt_a', 'omt_a'], load);
    expect(cache.get('app', 'omt_a')).toBe(42);
    await cache.refresh('app', ['omt_a'], load);
    expect(load).toHaveBeenCalledTimes(1);
    cache.markDirty('other', 'omt_a');
    await cache.refresh('app', ['omt_a'], load);
    expect(load).toHaveBeenCalledTimes(1);
    cache.markDirty('app', 'omt_a');
    await cache.refresh('app', ['omt_a'], load);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(61_000);
    await cache.refresh('app', ['omt_a'], load);
    await cache.refresh('other', ['omt_a'], load);
    expect(load).toHaveBeenCalledTimes(4);
  });
  it('deduplicates in-flight requests and preserves activity received during a fetch', async () => {
    const cache = new ThreadPositionCache();
    let release!: (position: number) => void;
    const load = vi.fn(() => new Promise<number>(resolve => { release = resolve; }));
    const first = cache.refresh('app', ['omt_a'], load);
    const second = cache.refresh('app', ['omt_a'], load);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);
    cache.markDirty('app', 'omt_a');
    release(17);
    await Promise.all([first, second]);
    const next = vi.fn(async () => 18);
    await cache.refresh('app', ['omt_a'], next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(cache.get('app', 'omt_a')).toBe(18);
  });
  it('keeps stale positions on errors/missing data and retries on the next push', async () => {
    const cache = new ThreadPositionCache();
    await cache.refresh('app', ['omt_a'], async () => 19);
    cache.markDirty('app', 'omt_a');
    await cache.refresh('app', ['omt_a', 'omt_b'], async () => { throw new Error('scope'); });
    expect(cache.get('app', 'omt_a')).toBe(19);
    expect(cache.get('app', 'omt_b')).toBeUndefined();
    const missing = vi.fn(async () => undefined);
    await cache.refresh('app', ['omt_a', 'omt_b'], missing);
    expect(missing).toHaveBeenCalledTimes(2);
    const retry = vi.fn(async () => 20);
    await cache.refresh('app', ['omt_a', 'omt_b'], retry);
    expect(retry).toHaveBeenCalledTimes(2);
  });
  it('caps concurrent requests across pushes, bounds the push wait, and lets queued topics progress', async () => {
    vi.useFakeTimers();
    const cache = new ThreadPositionCache();
    let active = 0, peak = 0;
    const load = vi.fn(async (_app, _thread, options) => {
      peak = Math.max(peak, ++active);
      expect(options.timeoutMs).toBeGreaterThan(0);
      options.signal.addEventListener('abort', () => active--, { once: true });
      return new Promise<number>(() => {});
    });
    let pushed = false;
    const first = cache.refresh('app', Array.from({ length: 7 }, (_, i) => `omt_${i}`), load).then(() => { pushed = true; });
    const second = cache.refresh('app', ['omt_0', 'omt_extra'], load);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1_600);
    await Promise.all([first, second]);
    expect(pushed).toBe(true);
    expect(load).toHaveBeenCalledTimes(8);
    expect(peak).toBeLessThanOrEqual(4);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(active).toBe(0);
    expect(cache.get('app', 'omt_0')).toBeUndefined();
    const retry = vi.fn(async () => 23);
    await cache.refresh('app', ['omt_0'], retry);
    expect(retry).toHaveBeenCalledOnce();
  });
});
