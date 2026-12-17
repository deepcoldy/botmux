import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLarkCliVersionCache } from '../src/vc-agent/polling-source.js';

afterEach(() => { vi.useRealTimers(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

describe('lark-cli version cache', () => {
  it('defers the first speculative probe without delaying an explicit check', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const cache = createLarkCliVersionCache({
      backgroundDelayMs: 100,
      probe: async () => { calls++; return '1.2.3'; },
    });
    expect(cache.cached()).toBeNull();
    expect(cache.cached()).toBeNull();
    await vi.advanceTimersByTimeAsync(99);
    expect(calls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(1);
    expect((await cache.check())?.version).toBe('1.2.3');
  });

  it('keeps cold reads non-blocking, shares an in-flight probe and revalidates stale data', async () => {
    let now = 0;
    const first = deferred<string>();
    const second = deferred<string>();
    const probes = [first, second];
    let calls = 0;
    const cache = createLarkCliVersionCache({
      ttlMs: 100,
      now: () => now,
      probe: () => {
        const next = probes[calls++];
        if (!next) throw new Error('unexpected probe');
        return next.promise;
      },
    });

    expect(cache.cached()).toBeNull();
    expect(cache.cached()).toBeNull();
    await Promise.resolve();
    expect(calls).toBe(1);
    const waiting = cache.check();
    first.resolve('lark-cli 1.0.66');
    expect(await waiting).toEqual({ version: '1.0.66', meetsVcBotRequirement: true });
    expect(cache.cached()).toEqual({ version: '1.0.66', meetsVcBotRequirement: true });
    expect(calls).toBe(1);

    now = 101;
    expect(cache.cached()?.version).toBe('1.0.66');
    expect(cache.cached()?.version).toBe('1.0.66');
    await Promise.resolve();
    expect(calls).toBe(2);
    second.resolve('lark-cli 1.0.65');
    expect(await cache.check()).toEqual({ version: '1.0.65', meetsVcBotRequirement: false });
  });

  it('runs a fresh probe after an older in-flight result for a forced operator check', async () => {
    const old = deferred<string | null>();
    let calls = 0;
    const cache = createLarkCliVersionCache({
      probe: () => ++calls === 1 ? old.promise : Promise.resolve('1.2.3'),
    });
    expect(cache.snapshot()).toEqual({ value: null, pending: true });
    await Promise.resolve();
    expect(calls).toBe(1);

    const forcedA = cache.check(true);
    const forcedB = cache.check(true);
    expect(calls).toBe(1);
    old.resolve(null);
    expect(await Promise.all([forcedA, forcedB])).toEqual([
      { version: '1.2.3', meetsVcBotRequirement: true },
      { version: '1.2.3', meetsVcBotRequirement: true },
    ]);
    expect(calls).toBe(2);
    expect(cache.snapshot()).toEqual({
      value: { version: '1.2.3', meetsVcBotRequirement: true }, pending: false,
    });
  });

  it('shares the first forced probe across concurrent idle operator checks', async () => {
    const probe = deferred<string>();
    let calls = 0;
    const cache = createLarkCliVersionCache({
      probe: () => { calls++; return probe.promise; },
    });

    const first = cache.check(true);
    const second = cache.check(true);
    const third = cache.check(true);
    await Promise.resolve();
    expect(calls).toBe(1);
    probe.resolve('1.2.3');
    expect(await Promise.all([first, second, third])).toEqual([
      { version: '1.2.3', meetsVcBotRequirement: true },
      { version: '1.2.3', meetsVcBotRequirement: true },
      { version: '1.2.3', meetsVcBotRequirement: true },
    ]);
    expect(calls).toBe(1);
    expect(cache.snapshot().pending).toBe(false);
  });

  it('caches an unavailable CLI and lets an explicit operator action force a retry', async () => {
    let calls = 0;
    const cache = createLarkCliVersionCache({
      probe: async () => { calls++; return calls === 1 ? null : '1.2.3'; },
    });
    expect(await cache.check()).toBeNull();
    expect(await cache.check()).toBeNull();
    expect(calls).toBe(1);
    expect(await cache.check(true)).toEqual({ version: '1.2.3', meetsVcBotRequirement: true });
    expect(calls).toBe(2);
  });
});
