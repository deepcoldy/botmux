import { describe, expect, it, vi } from 'vitest';
import { createPlatformOAuthRedirectRepairTrigger } from '../src/platform/oauth-redirect-repair.js';

const success = { ok: true as const, results: [], wanted: [] };

describe('platform OAuth redirect repair trigger', () => {
  it('clears only a fully reconciled durable generation', async () => {
    const clearThrough = vi.fn();
    const trigger = createPlatformOAuthRedirectRepairTrigger({
      repair: async () => success,
      clearThrough,
      log: vi.fn(),
    });
    trigger(4);
    await vi.waitFor(() => expect(clearThrough).toHaveBeenCalledExactlyOnceWith(4));
  });

  it.each([
    {
      name: 'login required',
      run: async () => ({ ok: false as const, reason: 'login_required' as const, message: 'login required' }),
    },
    {
      name: 'partial repair',
      run: async () => ({
        ok: true as const,
        results: [{ appId: 'app', status: 'not_owned' as const }],
        wanted: [],
      }),
    },
    {
      name: 'thrown failure',
      run: async () => { throw new Error('network unavailable'); },
    },
  ])('keeps the generation pending after $name', async ({ run }) => {
    vi.useFakeTimers();
    try {
      const clearThrough = vi.fn();
      const log = vi.fn();
      const trigger = createPlatformOAuthRedirectRepairTrigger({ repair: run, clearThrough, log });
      trigger(9);
      await vi.advanceTimersByTimeAsync(0);
      expect(log).toHaveBeenCalled();
      expect(clearThrough).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([
    { name: 'network failure', first: () => Promise.reject(new Error('network unavailable')) },
    {
      name: 'manual batch in flight',
      first: () => Promise.resolve({ ok: false as const, reason: 'in_flight' as const, message: 'already running' }),
    },
  ])('retries $name with bounded backoff instead of waiting for another ACK', async ({ first }) => {
    vi.useFakeTimers();
    try {
      const repair = vi.fn().mockImplementationOnce(first).mockResolvedValueOnce(success);
      const clearThrough = vi.fn();
      const trigger = createPlatformOAuthRedirectRepairTrigger({
        repair,
        clearThrough,
        log: vi.fn(),
        retryDelayMs: () => 1_000,
      });
      trigger(11);
      await vi.advanceTimersByTimeAsync(0);
      expect(repair).toHaveBeenCalledTimes(1);
      expect(clearThrough).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(999);
      expect(repair).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(repair).toHaveBeenCalledTimes(2);
      expect(clearThrough).toHaveBeenCalledExactlyOnceWith(11);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('coalesces requests arriving during a batch into one latest-generation follow-up', async () => {
    let releaseFirst: ((value: typeof success) => void) | undefined;
    const repair = vi.fn()
      .mockImplementationOnce(() => new Promise<typeof success>(resolve => { releaseFirst = resolve; }))
      .mockResolvedValueOnce(success);
    const clearThrough = vi.fn();
    const trigger = createPlatformOAuthRedirectRepairTrigger({ repair, clearThrough, log: vi.fn() });

    trigger(1);
    await vi.waitFor(() => expect(repair).toHaveBeenCalledTimes(1));
    trigger(2);
    trigger(3);
    releaseFirst!(success);
    await vi.waitFor(() => expect(clearThrough).toHaveBeenCalledTimes(2));
    expect(repair).toHaveBeenCalledTimes(2);
    expect(clearThrough.mock.calls).toEqual([[1], [3]]);
  });

  it('does not strand a newer request when the running batch fails', async () => {
    let rejectFirst: ((error: Error) => void) | undefined;
    const repair = vi.fn()
      .mockImplementationOnce(() => new Promise<never>((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce(success);
    const clearThrough = vi.fn();
    const trigger = createPlatformOAuthRedirectRepairTrigger({ repair, clearThrough, log: vi.fn() });

    trigger(5);
    await vi.waitFor(() => expect(repair).toHaveBeenCalledTimes(1));
    trigger(6);
    rejectFirst!(new Error('first batch failed'));
    await vi.waitFor(() => expect(clearThrough).toHaveBeenCalledExactlyOnceWith(6));
    expect(repair).toHaveBeenCalledTimes(2);
  });
});
