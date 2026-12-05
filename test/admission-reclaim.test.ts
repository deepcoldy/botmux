import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MarginalAdmissionRescue,
  type MarginalAdmissionRetryDeps,
} from '../src/core/admission-reclaim.js';
import {
  evaluateWorkerAdmission,
  type HostMemoryPressure,
} from '../src/core/worker-budget.js';

const GIB = 1024 ** 3;

function decision(allowed: boolean): ReturnType<typeof evaluateWorkerAdmission> {
  const pressure: HostMemoryPressure = {
    totalMemoryBytes: 32 * GIB,
    ...(allowed ? {} : { availableMemoryBytes: 9.5 * GIB }),
    ...(allowed ? { availableMemoryBytes: 12 * GIB } : {}),
    totalMemorySource: 'host',
    availableMemorySource: 'host',
    memoryFullAvg10: 1,
    memoryFullAvg10Source: 'host',
    warnings: [],
  };
  const d = evaluateWorkerAdmission(pressure, { minAvailableMemoryBytes: 10 * GIB });
  expect(d.allowed).toBe(allowed);
  return d;
}

afterEach(() => {
  delete process.env.BOTMUX_TIME_SCALE;
});

function retryOnce(deps: MarginalAdmissionRetryDeps) {
  return new MarginalAdmissionRescue().retry('bot', { sessionId: 'requester', isCurrent: () => true }, deps);
}

describe('marginal admission (reclaim → sleep → recheck)', () => {
  it('reclaims, waits the injected delay, then proceeds when the re-check passes', async () => {
    const order: string[] = [];
    const reclaim = vi.fn(async () => {
      order.push('reclaim');
      return [{ sessionId: 'a', reason: 'admission_memory' }];
    });
    const sleep = vi.fn(async (ms: number) => {
      order.push(`sleep:${ms}`);
    });
    const readAdmission = vi.fn(() => {
      order.push('recheck');
      return decision(true);
    });

    const outcome = await retryOnce({ reclaim, sleep, readAdmission, delayMs: 25 });

    expect(outcome).toMatchObject({ result: 'allowed', reclaimed: 1 });
    expect(order).toEqual(['reclaim', 'sleep:25', 'recheck']);
  });

  it('reports still_blocked and the suspended count when the re-check fails', async () => {
    const reclaim = vi.fn(async () => [
      { sessionId: 'a', reason: 'admission_memory' },
      { sessionId: 'b', reason: 'admission_memory' },
    ]);
    const sleep = vi.fn(async () => {});
    const readAdmission = vi.fn(() => decision(false));

    const outcome = await retryOnce({ reclaim, sleep, readAdmission, delayMs: 1 });

    expect(outcome.result).toBe('still_blocked');
    if (outcome.result === 'still_blocked') {
      expect(outcome.reclaimed).toBe(2);
      expect(outcome.decision.allowed).toBe(false);
    }
  });

  it('reclaims zero sessions and still performs the single re-check', async () => {
    const reclaim = vi.fn(async () => []);
    const readAdmission = vi.fn(() => decision(true));
    const outcome = await retryOnce({
      reclaim,
      sleep: vi.fn(async () => {}),
      readAdmission,
      delayMs: 1,
    });
    expect(outcome).toMatchObject({ result: 'allowed', reclaimed: 0 });
    expect(readAdmission).toHaveBeenCalledTimes(1);
  });

  it('defaults to the ~2s constant delay through the BOTMUX_TIME_SCALE-aware timer', async () => {
    process.env.BOTMUX_TIME_SCALE = '0.0001'; // 2000ms → 0.2ms, keeps the real default sleep path fast
    const start = Date.now();
    const outcome = await retryOnce({
      reclaim: vi.fn(async () => []),
      readAdmission: vi.fn(() => decision(true)),
    });
    expect(Date.now() - start).toBeLessThan(500);
    expect(outcome.result).toBe('allowed');
  });

  it('propagates a reclaim failure and never re-checks', async () => {
    const readAdmission = vi.fn(() => decision(true));
    await expect(retryOnce({
      reclaim: vi.fn(async () => { throw new Error('gate busy'); }),
      sleep: vi.fn(async () => {}),
      readAdmission,
      delayMs: 1,
    })).rejects.toThrow('gate busy');
    expect(readAdmission).not.toHaveBeenCalled();
  });
});

describe('bot-scoped marginal admission reclaim', () => {
  it.each([4, 16])('shares reclaim and sleep for %i distinct sessions and checks each admission', async count => {
    const rescue = new MarginalAdmissionRescue();
    const sessionIds = Array.from({ length: count }, (_, id) => 'session-' + id);
    const scopeSeen = vi.fn();
    const reclaim: MarginalAdmissionRetryDeps['reclaim'] = async scope => {
      scopeSeen([...scope.excludedSessionIds], scope.hasCurrentWaiter());
      return [{ sessionId: 'idle', reason: 'admission_memory' }];
    };
    const sleep = vi.fn(async () => {});
    const readAdmission = vi.fn((id: number) => decision(id % 2 === 0));
    const results = await Promise.all(sessionIds.map((sessionId, id) => rescue.retry(
      'bot', { sessionId, isCurrent: () => true }, { reclaim, sleep, readAdmission: () => readAdmission(id) },
    )));
    expect(scopeSeen).toHaveBeenCalledExactlyOnceWith(sessionIds, true);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(readAdmission.mock.calls.flat()).toEqual(sessionIds.map((_, i) => i));
    expect(results.map(outcome => [outcome.decision.allowed, outcome.reclaimed]))
      .toEqual(sessionIds.map((_, i) => [i % 2 === 0, 1]));
  });

  it('runs independent retries for different bots even when they use the same session id', async () => {
    const rescue = new MarginalAdmissionRescue();
    const reclaim = vi.fn(async () => []);
    const readAdmission = vi.fn(() => decision(true));
    const waiter = { sessionId: 'same-id', isCurrent: () => true };
    await Promise.all([
      rescue.retry('bot-a', waiter, { reclaim, sleep: async () => {}, readAdmission }),
      rescue.retry('bot-b', waiter, { reclaim, sleep: async () => {}, readAdmission }),
    ]);
    expect(reclaim).toHaveBeenCalledTimes(2);
  });

  it('observes live exclusions and a current follower after the leader closes', async () => {
    const rescue = new MarginalAdmissionRescue();
    const started = Promise.withResolvers<Parameters<MarginalAdmissionRetryDeps['reclaim']>[0]>();
    const release = Promise.withResolvers<void>();
    let leaderCurrent = true;
    let followerCurrent = true;
    const readAdmission = () => decision(true);
    const leader = rescue.retry('bot', { sessionId: 'leader', isCurrent: () => leaderCurrent }, {
      reclaim: async scope => {
        started.resolve(scope);
        await release.promise;
        return [];
      },
      sleep: async () => {},
      readAdmission,
    });
    const scope = await started.promise;
    const followerReclaim = vi.fn(async () => []);
    const follower = rescue.retry('bot', { sessionId: 'follower', isCurrent: () => followerCurrent }, {
      reclaim: followerReclaim, readAdmission,
    });
    leaderCurrent = false;
    expect([...scope.excludedSessionIds]).toEqual(['leader', 'follower']);
    expect(scope.hasCurrentWaiter()).toBe(true);
    followerCurrent = false;
    expect(scope.hasCurrentWaiter()).toBe(false);
    release.resolve();
    await Promise.all([leader, follower]);
    expect(followerReclaim).not.toHaveBeenCalled();
    followerCurrent = true;
    expect(scope.hasCurrentWaiter()).toBe(false);
  });

  it('skips side effects if every waiter is already stale when the episode starts', async () => {
    const rescue = new MarginalAdmissionRescue();
    const reclaim = vi.fn(async () => []);
    await rescue.retry('bot', { sessionId: 'closed', isCurrent: () => false }, {
      reclaim, sleep: async () => {}, readAdmission: () => decision(false),
    });
    expect(reclaim).not.toHaveBeenCalled();
  });

  it('clears the latch after settling so a later request reclaims again', async () => {
    let blocked = true;
    const reclaim = vi.fn(async () => []);
    const readAdmission = vi.fn(() => decision(!blocked));
    const rescue = new MarginalAdmissionRescue();
    const waiter = { sessionId: 's2', isCurrent: () => true };

    const first = await rescue.retry('bot', waiter, {
      reclaim, sleep: async () => {}, readAdmission,
    });
    expect(first.result).toBe('still_blocked');

    blocked = false;
    const second = await rescue.retry('bot', waiter, {
      reclaim, sleep: async () => {}, readAdmission,
    });
    expect(second.result).toBe('allowed');
    expect(reclaim).toHaveBeenCalledTimes(2);
    expect(readAdmission).toHaveBeenCalledTimes(2);
  });
});
