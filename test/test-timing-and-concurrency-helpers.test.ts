import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTestMsEnv } from '../src/utils/timing.js';
import {
  nextTraexFirstPromptPollDelayMs,
  TRAEX_FIRST_PROMPT_FAST_POLL_MS,
  TRAEX_FIRST_PROMPT_SLOW_POLL_MS,
} from '../src/core/traex-first-prompt-readiness.js';
import {
  decideSessionStartGatedSubmitWarning,
  SUBMIT_GATED_MIN_WAIT_MS,
  SUBMIT_POST_SESSION_START_GRACE_MS,
} from '../src/services/submit-failure-diagnosis.js';
import { createConcurrencyLimiter } from './helpers/test-concurrency-limiter.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('parseTestMsEnv', () => {
  it('returns undefined when unset or invalid so production defaults stay untouched', () => {
    const key = 'BOTMUX_TEST_PARSE_MS_UNIT';
    vi.stubEnv(key, undefined);
    expect(parseTestMsEnv(key)).toBeUndefined();

    for (const invalid of ['', '0', '-50', 'NaN', 'Infinity', 'abc']) {
      vi.stubEnv(key, invalid);
      expect(parseTestMsEnv(key), `invalid value ${JSON.stringify(invalid)}`).toBeUndefined();
    }
  });

  it('parses strictly positive finite millisecond values', () => {
    const key = 'BOTMUX_TEST_PARSE_MS_UNIT';
    vi.stubEnv(key, '2500');
    expect(parseTestMsEnv(key)).toBe(2500);
  });
});

describe('test-only timer overrides preserve production defaults when unset', () => {
  it('nextTraexFirstPromptPollDelayMs uses production constants when env is unset and overrides only fast poll when set', () => {
    vi.stubEnv('BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS', undefined);
    expect(nextTraexFirstPromptPollDelayMs(0, 10_000)).toBe(TRAEX_FIRST_PROMPT_FAST_POLL_MS);
    expect(nextTraexFirstPromptPollDelayMs(10_000, 10_000)).toBe(TRAEX_FIRST_PROMPT_SLOW_POLL_MS);

    vi.stubEnv('BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS', '300');
    expect(nextTraexFirstPromptPollDelayMs(0, 10_000)).toBe(300);
    expect(nextTraexFirstPromptPollDelayMs(10_000, 10_000)).toBe(TRAEX_FIRST_PROMPT_SLOW_POLL_MS);
  });

  it('decideSessionStartGatedSubmitWarning keeps default grace/minWait when unset and honors env overrides when set', () => {
    vi.stubEnv('BOTMUX_TEST_SUBMIT_POST_SESSION_START_GRACE_MS', undefined);
    vi.stubEnv('BOTMUX_TEST_SUBMIT_GATED_MIN_WAIT_MS', undefined);
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: SUBMIT_POST_SESSION_START_GRACE_MS - 1,
    })).toEqual({ warn: false, reason: 'post-session-start-grace' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: SUBMIT_GATED_MIN_WAIT_MS - 1,
    })).toEqual({ warn: false, reason: 'min-wait' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: SUBMIT_GATED_MIN_WAIT_MS,
    })).toEqual({ warn: true, reason: 'record-missing-after-session-start' });

    vi.stubEnv('BOTMUX_TEST_SUBMIT_POST_SESSION_START_GRACE_MS', '1000');
    vi.stubEnv('BOTMUX_TEST_SUBMIT_GATED_MIN_WAIT_MS', '4000');
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: 999,
    })).toEqual({ warn: false, reason: 'post-session-start-grace' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: 3999,
    })).toEqual({ warn: false, reason: 'min-wait' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: 4000,
    })).toEqual({ warn: true, reason: 'record-missing-after-session-start' });
  });
});

describe('createConcurrencyLimiter', () => {
  it('rejects non-positive or non-integer limits', () => {
    expect(() => createConcurrencyLimiter(0)).toThrow();
    expect(() => createConcurrencyLimiter(-1)).toThrow();
    expect(() => createConcurrencyLimiter(1.5)).toThrow();
  });

  it('caps active tasks to the configured limit and releases slots on throw', async () => {
    const runLimited = createConcurrencyLimiter(2);
    let active = 0;
    let peak = 0;

    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(id => runLimited(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 15));
      try {
        if (id === 2) throw new Error('boom');
        return id * 10;
      } finally {
        active -= 1;
      }
    })));

    expect(peak).toBe(2);
    expect(active).toBe(0);
    expect(results.map(r => (r.status === 'fulfilled' ? r.value : r.reason.message))).toEqual([
      10, 'boom', 30, 40, 50,
    ]);
  });

  it('never exceeds limit when a new task enters synchronously during a queued waiter handoff', async () => {
    const runLimited = createConcurrencyLimiter(1);
    let active = 0;
    let peak = 0;
    let markStarted!: () => void;
    const firstStarted = new Promise<void>(resolve => { markStarted = resolve; });
    let releaseFirst!: () => void;

    const first = runLimited(async () => {
      active += 1;
      peak = Math.max(peak, active);
      markStarted();
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      active -= 1;
    });
    const queued = runLimited(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
    });

    await firstStarted;
    // Release first so `queued` is woken, then synchronously enqueue `sneak`
    // as soon as `first` settles (before `queued` completes).
    releaseFirst();
    await first;
    const sneak = runLimited(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
    });
    await Promise.all([queued, sneak]);
    expect(peak).toBe(1);
    expect(active).toBe(0);
  });
});
