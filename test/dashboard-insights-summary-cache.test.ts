import { describe, expect, it, vi } from 'vitest';
import { createInsightsSummaryCache } from '../src/dashboard/insights-summary-cache.js';
import type { SafeInsightOverview } from '../src/services/insight/types.js';

function overview(label: string): SafeInsightOverview {
  return { generatedAt: label } as SafeInsightOverview;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('insights summary SWR cache', () => {
  it('shares a cold load per normalized limit and keeps different limits independent', async () => {
    const pending = new Map<number, ReturnType<typeof deferred<SafeInsightOverview>>>();
    const load = vi.fn((limit: number) => {
      const next = deferred<SafeInsightOverview>();
      pending.set(limit, next);
      return next.promise;
    });
    const cache = createInsightsSummaryCache(load, { now: () => 0 });

    const left = cache.get(200);
    const duplicate = cache.get(200);
    const other = cache.get(20);
    await Promise.resolve();
    expect(load.mock.calls.map(([limit]) => limit)).toEqual([200, 20]);
    pending.get(200)!.resolve(overview('two-hundred'));
    pending.get(20)!.resolve(overview('twenty'));
    await expect(left).resolves.toEqual(overview('two-hundred'));
    await expect(duplicate).resolves.toEqual(overview('two-hundred'));
    await expect(other).resolves.toEqual(overview('twenty'));
  });

  it('serves a soft-stale value immediately while one background refresh is shared', async () => {
    let now = 0;
    const first = deferred<SafeInsightOverview>();
    const second = deferred<SafeInsightOverview>();
    const load = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const cache = createInsightsSummaryCache(load, { now: () => now });
    const cold = cache.get(200);
    first.resolve(overview('old'));
    await cold;

    now = 29_999;
    await expect(cache.get(200)).resolves.toEqual(overview('old'));
    expect(load).toHaveBeenCalledTimes(1);

    now = 30_000;
    await expect(cache.get(200)).resolves.toEqual(overview('old'));
    await expect(cache.get(200)).resolves.toEqual(overview('old'));
    let forcedSettled = false;
    const forced = cache.get(200, { force: true }).then(value => { forcedSettled = true; return value; });
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(2);
    expect(forcedSettled).toBe(false);

    second.resolve(overview('new'));
    await expect(forced).resolves.toEqual(overview('new'));
    await expect(cache.get(200)).resolves.toEqual(overview('new'));
  });

  it('forces a fresh entry to wait for replacement without advancing its age on failure', async () => {
    let now = 0;
    const load = vi.fn()
      .mockResolvedValueOnce(overview('old'))
      .mockRejectedValueOnce(new Error('fanout_failed'));
    const onRefreshError = vi.fn();
    const cache = createInsightsSummaryCache(load, { now: () => now, onRefreshError });
    await expect(cache.get(200)).resolves.toEqual(overview('old'));

    await expect(cache.get(200, { force: true })).rejects.toThrow('fanout_failed');
    await expect(cache.get(200)).resolves.toEqual(overview('old'));
    expect(onRefreshError).not.toHaveBeenCalled();

    now = 30_000;
    await expect(cache.get(200)).resolves.toEqual(overview('old'));
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  });

  it('observes background failures and never serves a value at or beyond max stale', async () => {
    let now = 0;
    const third = deferred<SafeInsightOverview>();
    const load = vi.fn()
      .mockResolvedValueOnce(overview('old'))
      .mockRejectedValueOnce(new Error('background_failed'))
      .mockImplementationOnce(() => third.promise)
      .mockResolvedValueOnce(overview('recovered'));
    const onRefreshError = vi.fn();
    const cache = createInsightsSummaryCache(load, { now: () => now, onRefreshError });
    await cache.get(200);

    now = 30_000;
    await expect(cache.get(200)).resolves.toEqual(overview('old'));
    await vi.waitFor(() => expect(onRefreshError).toHaveBeenCalledOnce());

    now = 299_999;
    await expect(cache.get(200)).resolves.toEqual(overview('old'));
    expect(load).toHaveBeenCalledTimes(3);

    now = 300_000;
    let hardReadSettled = false;
    const hardRead = cache.get(200).then(value => { hardReadSettled = true; return value; });
    await Promise.resolve();
    expect(hardReadSettled).toBe(false);
    third.reject(new Error('hard_refresh_failed'));
    await expect(hardRead).rejects.toThrow('hard_refresh_failed');

    await expect(cache.get(200)).resolves.toEqual(overview('recovered'));
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('bounds retained limits in least-recently-used order', async () => {
    const load = vi.fn(async (limit: number) => overview(`${limit}:${load.mock.calls.filter(([key]) => key === limit).length}`));
    const cache = createInsightsSummaryCache(load, { now: () => 0, maxEntries: 2 });
    await cache.get(1);
    await cache.get(2);
    await cache.get(1); // Promote limit 1, making limit 2 the eviction candidate.
    await cache.get(3);
    await cache.get(1);
    expect(load.mock.calls.filter(([limit]) => limit === 1)).toHaveLength(1);

    await cache.get(2);
    expect(load.mock.calls.filter(([limit]) => limit === 2)).toHaveLength(2);
    expect(load).toHaveBeenCalledTimes(4);
  });
});
