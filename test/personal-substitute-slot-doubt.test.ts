import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';

type Episode = { token?: string; ownerEpoch?: string; workerGeneration?: number };

function fixture(initial: Episode) {
  let episode: Episode | undefined = initial;
  const destroy = vi.fn(() => { episode = undefined; });
  const scope: Record<string, any> = {
    substituteSlotDoubtEpisode: () => episode,
    releaseSubstituteCapacity: () => [],
    destroyOrphanedBackingSession: destroy,
    substituteSlotInDoubtSince: new WeakMap<object, Episode & { since: number }>(),
    SUBSTITUTE_SLOT_GRACE_MS: 60_000,
  };
  scope.sameSubstituteSlotDoubtEpisode = loadWorkerPoolFunction('sameSubstituteSlotDoubtEpisode', scope);
  const settle = loadWorkerPoolFunction<(ds: any) => { lost: string[]; free: boolean }>(
    'settleSubstituteSlotInDoubt', scope,
  );
  return { settle, destroy, scope, setEpisode: (next?: Episode) => { episode = next; } };
}

afterEach(() => vi.useRealTimers());

describe('personal substitute slot-doubt recovery episodes', () => {
  it('clears a healthy episode and gives a second worker loss its own grace window', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const ds = {};
    const { settle, destroy, scope, setEpisode } = fixture({ token: 'a', ownerEpoch: 'e1', workerGeneration: 1 });
    expect(settle(ds)).toEqual({ lost: [], free: false });

    vi.setSystemTime(10_000);
    setEpisode(undefined);
    expect(settle(ds)).toEqual({ lost: [], free: true });
    expect(scope.substituteSlotInDoubtSince.get(ds)).toBeUndefined();

    vi.setSystemTime(70_000);
    setEpisode({ token: 'b', ownerEpoch: 'e2', workerGeneration: 2 });
    expect(settle(ds)).toEqual({ lost: [], free: false });
    expect(destroy).not.toHaveBeenCalled();
  });

  it('does not reuse a timestamp across capacity tokens or worker generations', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const ds = {};
    const { settle, destroy, setEpisode } = fixture({ token: 'a', ownerEpoch: 'e1', workerGeneration: 1 });
    expect(settle(ds).free).toBe(false);

    vi.setSystemTime(30_000);
    setEpisode({ token: 'b', ownerEpoch: 'e2', workerGeneration: 2 });
    expect(settle(ds).free).toBe(false);
    expect(destroy).not.toHaveBeenCalled();

    vi.setSystemTime(89_000);
    expect(settle(ds).free).toBe(false);
    expect(destroy).not.toHaveBeenCalled();

    vi.setSystemTime(90_000);
    expect(settle(ds).free).toBe(true);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
