import { describe, expect, it } from 'vitest';
import { createDaemonIpcReadCache } from '../src/core/daemon-read-cache.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('daemon IPC read cache', () => {
  it('shares in-flight reads, expires resolved data and never caches failures', async () => {
    let now = 0;
    let loads = 0;
    const cache = createDaemonIpcReadCache({ now: () => now, ttlMs: 100 });
    const load = async () => ({ value: ++loads });
    expect(await Promise.all([
      cache.read(1000, '/api/default', 'boot-a', load),
      cache.read(1000, '/api/default', 'boot-a', load),
    ])).toEqual([{ value: 1 }, { value: 1 }]);
    expect(loads).toBe(1);

    now = 101;
    expect(await cache.read(1000, '/api/default', 'boot-a', load)).toEqual({ value: 2 });
    expect(await cache.read(1000, '/api/default', 'boot-b', load)).toEqual({ value: 3 });

    now = 202;
    const failure = async () => { loads++; throw new Error('offline'); };
    await expect(cache.read(1000, '/api/default', 'boot-b', failure)).rejects.toThrow('offline');
    expect(await cache.read(1000, '/api/default', 'boot-b', load)).toEqual({ value: 5 });
  });

  it('lets a mutation-start invalidation bypass an older in-flight read', async () => {
    const old = deferred<string>();
    const cache = createDaemonIpcReadCache();
    let loads = 0;
    const stale = cache.read(1000, '/api/default', 'boot-a', () => { loads++; return old.promise; });
    cache.invalidatePort(1000);
    const fresh = await cache.read(1000, '/api/default', 'boot-a', async () => { loads++; return 'after-write'; });
    expect(fresh).toBe('after-write');
    old.resolve('before-write');
    expect(await stale).toBe('before-write');
    expect(await cache.read(1000, '/api/default', 'boot-a', async () => { loads++; return 'unexpected'; })).toBe('after-write');
    expect(loads).toBe(2);
  });
});
