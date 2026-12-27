/**
 * Unit tests for the Lark API gate (src/im/lark/api-gate.ts):
 * per-larkAppId token bucket, 429 exponential-backoff retry (honouring
 * Retry-After), circuit breaker with half-open probe recovery, log visibility,
 * abort-signal propagation, and env config resolution.
 *
 * Run:  pnpm vitest run test/lark-api-gate.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: logMocks,
}));

import {
  LarkCircuitOpenError,
  __testOnly_resetLarkGate,
  computeBackoffMs,
  computeLarkProgressRateLimitBackoffMs,
  executeWithLarkGate,
  isLarkRateLimitError,
  isLarkRateLimitOrCooldownError,
  isRetryableLarkError,
  resolveLarkGateConfig,
} from '../src/im/lark/api-gate.js';

const GATE_ENV_KEYS = [
  'BOTMUX_LARK_QPS',
  'BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS',
  'BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD',
  'BOTMUX_LARK_GATE_CIRCUIT_PROBE_INTERVAL_MS',
] as const;

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const k of GATE_ENV_KEYS) savedEnv.set(k, process.env[k]);
  for (const k of GATE_ENV_KEYS) delete process.env[k];
  __testOnly_resetLarkGate();
  vi.clearAllMocks();
});

afterEach(() => {
  for (const k of GATE_ENV_KEYS) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
});

/** Build an axios-shaped error with a Lark response body. */
function axiosError(
  status: number,
  opts: { code?: number; headers?: Record<string, string>; message?: string } = {},
): any {
  const err: any = new Error(opts.message ?? `Request failed with status code ${status}`);
  err.name = 'AxiosError';
  err.isAxiosError = true;
  err.config = { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages' };
  err.response = {
    status,
    data: { code: opts.code, msg: 'boom' },
    headers: opts.headers ?? {},
  };
  return err;
}

// ─── Token bucket ─────────────────────────────────────────────────────────────

describe('executeWithLarkGate — token bucket', () => {
  it('serves the first burst (qps tokens) without any wait', async () => {
    process.env.BOTMUX_LARK_QPS = '5';
    vi.useFakeTimers();
    try {
      const fn = vi.fn().mockResolvedValue('ok');
      const start = Date.now();
      for (let i = 0; i < 5; i++) {
        await executeWithLarkGate('app-burst', 'op', fn);
      }
      expect(Date.now() - start).toBe(0);
      expect(fn).toHaveBeenCalledTimes(5);
      expect(logMocks.warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('spaces requests beyond burst at the configured qps', async () => {
    process.env.BOTMUX_LARK_QPS = '5';
    vi.useFakeTimers();
    try {
      const fn = vi.fn().mockResolvedValue('ok');
      let elapsed = 0;
      const run = (async () => {
        const start = Date.now();
        for (let i = 0; i < 12; i++) {
          await executeWithLarkGate('app-bucket', 'op', fn);
        }
        elapsed = Date.now() - start;
      })();
      // burst=5 covers the first 5 instantly; the remaining 7 wait 200ms each.
      await vi.advanceTimersByTimeAsync(3000);
      await run;
      expect(fn).toHaveBeenCalledTimes(12);
      expect(elapsed).toBeGreaterThanOrEqual(1300);
      expect(elapsed).toBeLessThan(3000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates buckets per larkAppId', async () => {
    process.env.BOTMUX_LARK_QPS = '5';
    vi.useFakeTimers();
    try {
      const fn = vi.fn().mockResolvedValue('ok');
      // Saturate app-A in the background (5 instant + 5 × 200ms waits).
      const saturated = (async () => {
        for (let i = 0; i < 10; i++) {
          await executeWithLarkGate('app-A', 'op', fn);
        }
      })();
      await vi.advanceTimersByTimeAsync(0);
      // app-B has its own bucket → served immediately even while app-A waits.
      const startB = Date.now();
      const b = executeWithLarkGate('app-B', 'op', fn);
      await vi.advanceTimersByTimeAsync(0);
      await b;
      expect(Date.now() - startB).toBe(0);
      await vi.advanceTimersByTimeAsync(2000);
      await saturated;
      expect(fn).toHaveBeenCalledTimes(11);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs a warn when the bucket wait exceeds 100ms', async () => {
    process.env.BOTMUX_LARK_QPS = '1';
    vi.useFakeTimers();
    try {
      const fn = vi.fn().mockResolvedValue('ok');
      const p1 = executeWithLarkGate('app-wait', 'op', fn);
      await vi.advanceTimersByTimeAsync(0);
      await p1;
      const p2 = executeWithLarkGate('app-wait', 'op', fn);
      await vi.advanceTimersByTimeAsync(1000);
      await p2;
      expect(logMocks.warn).toHaveBeenCalledWith(
        expect.stringContaining('[lark-gate] app-wait rate-limit wait 1000ms op=op'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('assigns monotonic non-overlapping slots to concurrent waiters without thundering herd', async () => {
    process.env.BOTMUX_LARK_QPS = '5';
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const execTimes: number[] = [];
      const fn = vi.fn(async () => {
        execTimes.push(Date.now() - start);
        return 'ok';
      });
      // Exhaust burst (5 tokens at t=0).
      for (let i = 0; i < 5; i++) {
        await executeWithLarkGate('app-slots', 'op', fn);
      }
      logMocks.warn.mockClear();

      // Launch 6 concurrent requests beyond burst → should reserve 200, 400, 600, 800, 1000, 1200ms.
      const pending = Array.from({ length: 6 }, () => executeWithLarkGate('app-slots', 'op', fn));
      await vi.advanceTimersByTimeAsync(1200);
      await Promise.all(pending);

      expect(execTimes.slice(5)).toEqual([200, 400, 600, 800, 1000, 1200]);
      // Each waiter sleeps and warns exactly once (6 warnings, not O(N^2) = 21).
      const waitWarnings = logMocks.warn.mock.calls
        .map(args => String(args[0]))
        .filter(msg => msg.includes('rate-limit wait'));
      expect(waitWarnings).toEqual([
        '[lark-gate] app-slots rate-limit wait 200ms op=op',
        '[lark-gate] app-slots rate-limit wait 400ms op=op',
        '[lark-gate] app-slots rate-limit wait 600ms op=op',
        '[lark-gate] app-slots rate-limit wait 800ms op=op',
        '[lark-gate] app-slots rate-limit wait 1000ms op=op',
        '[lark-gate] app-slots rate-limit wait 1200ms op=op',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the reserved token slot when a queued caller is aborted before execution', async () => {
    process.env.BOTMUX_LARK_QPS = '1';
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const fn = vi.fn(async () => Date.now() - start);
      // Exhaust burst at t=0.
      expect(await executeWithLarkGate('app-abort-slot', 'op', fn)).toBe(0);

      // Caller B reserves the t=1000ms slot, then aborts at t=100ms.
      const ac = new AbortController();
      const aborted = executeWithLarkGate('app-abort-slot', 'op', fn, { signal: ac.signal });
      const abortedExpectation = expect(aborted).rejects.toThrow('lark-gate operation aborted');
      await vi.advanceTimersByTimeAsync(100);
      ac.abort();
      await abortedExpectation;

      // Caller C arrives at t=100ms and should execute at t=1000ms (not t=2000ms).
      const next = executeWithLarkGate('app-abort-slot', 'op', fn);
      await vi.advanceTimersByTimeAsync(900);
      await expect(next).resolves.toBe(1000);
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates bucket qps/burst dynamically while preserving current token balance semantics', async () => {
    process.env.BOTMUX_LARK_QPS = '10';
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const fn = vi.fn(async () => Date.now() - start);
      // 1. Scale down: consume 1 from burst=10 (9 left), then drop QPS/burst to 2.
      //    Balance caps at new capacity (2): next 2 pass at t=0, 3rd waits 500ms.
      expect(await executeWithLarkGate('app-dyn-down', 'op', fn)).toBe(0);
      process.env.BOTMUX_LARK_QPS = '2';
      expect(await executeWithLarkGate('app-dyn-down', 'op', fn)).toBe(0);
      expect(await executeWithLarkGate('app-dyn-down', 'op', fn)).toBe(0);
      const third = executeWithLarkGate('app-dyn-down', 'op', fn);
      await vi.advanceTimersByTimeAsync(499);
      await expect(Promise.race([third, Promise.resolve('waiting')])).resolves.toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      await expect(third).resolves.toBe(500);

      // 2. Scale up: exhaust burst=1 (0 left), then raise QPS to 5.
      //    Balance stays at 0 (no instant burst refill), but next request waits 200ms instead of 1000ms.
      process.env.BOTMUX_LARK_QPS = '1';
      const upStart = Date.now();
      const fnUp = vi.fn(async () => Date.now() - upStart);
      expect(await executeWithLarkGate('app-dyn-up', 'op', fnUp)).toBe(0);
      process.env.BOTMUX_LARK_QPS = '5';
      const faster = executeWithLarkGate('app-dyn-up', 'op', fnUp);
      await vi.advanceTimersByTimeAsync(199);
      await expect(Promise.race([faster, Promise.resolve('waiting')])).resolves.toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      await expect(faster).resolves.toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── Retry / backoff ──────────────────────────────────────────────────────────

describe('executeWithLarkGate — retry', () => {
  it('retries a 429 once and then resolves', async () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn()
        .mockRejectedValueOnce(axiosError(429))
        .mockResolvedValueOnce('ok');
      const p = executeWithLarkGate('app-retry', 'op', fn);
      await vi.advanceTimersByTimeAsync(0);
      expect(fn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000); // jittered backoff in [400ms, 500ms]
      await expect(p).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
      const retryWarn = logMocks.warn.mock.calls
        .map(args => String(args[0]))
        .find(msg => msg.includes('[lark-gate] app-retry retry 1/3 op=op backoff='));
      expect(retryWarn).toBeDefined();
      const match = retryWarn!.match(/backoff=(\d+)ms/);
      expect(match).not.toBeNull();
      const backoffMs = Number(match![1]);
      expect(backoffMs).toBeGreaterThanOrEqual(400);
      expect(backoffMs).toBeLessThanOrEqual(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honours the Retry-After header over the computed backoff', async () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn()
        .mockRejectedValueOnce(axiosError(429, { headers: { 'retry-after': '2' } }))
        .mockResolvedValueOnce('ok');
      const p = executeWithLarkGate('app-ra', 'op', fn);
      await vi.advanceTimersByTimeAsync(0);
      expect(logMocks.warn).toHaveBeenCalledWith(
        expect.stringContaining('backoff=2000ms'),
      );
      // 100ms is not enough — the header asked for 2000ms.
      await vi.advanceTimersByTimeAsync(100);
      await expect(Promise.race([p, Promise.resolve('still-pending')])).resolves.toBe('still-pending');
      await vi.advanceTimersByTimeAsync(2000);
      await expect(p).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honours the x-ogw-ratelimit-reset header', async () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn()
        .mockRejectedValueOnce(axiosError(429, { headers: { 'x-ogw-ratelimit-reset': '3' } }))
        .mockResolvedValueOnce('ok');
      const p = executeWithLarkGate('app-ogw', 'op', fn);
      await vi.advanceTimersByTimeAsync(0);
      expect(logMocks.warn).toHaveBeenCalledWith(
        expect.stringContaining('backoff=3000ms'),
      );
      await vi.advanceTimersByTimeAsync(3000);
      await expect(p).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a deterministic 400', async () => {
    const fn = vi.fn().mockRejectedValue(axiosError(400));
    await expect(executeWithLarkGate('app-400', 'op', fn)).rejects.toThrow('status code 400');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(logMocks.warn).not.toHaveBeenCalled();
  });

  it('gives up after retryMaxAttempts and throws the last error', async () => {
    process.env.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS = '2';
    vi.useFakeTimers();
    try {
      const fn = vi.fn().mockRejectedValue(axiosError(429));
      const p = executeWithLarkGate('app-exhaust', 'op', fn);
      // 先挂 rejection 处理器再推进定时器：p 会在 advance 中途 reject，
      // 否则 Node 先报 unhandledRejection（处理器挂载晚于 reject）。
      const expectation = expect(p).rejects.toThrow('status code 429');
      await vi.advanceTimersByTimeAsync(20000); // 500 + 1000 backoffs
      await expectation;
      expect(fn).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets an operation with an external usage budget cap its own retries', async () => {
    process.env.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS = '3';
    vi.useFakeTimers();
    try {
      const fn = vi.fn().mockRejectedValue(axiosError(429));
      const p = executeWithLarkGate('app-token-budget', 'op', fn, { retryMaxAttempts: 1 });
      const expectation = expect(p).rejects.toThrow('status code 429');
      await vi.advanceTimersByTimeAsync(20000);
      await expectation;
      expect(fn).toHaveBeenCalledTimes(2); // initial request + its sole permitted retry
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips gate-internal sleep on 429/99991400/230020 when maxRateLimitRetries=0 while still retrying 5xx and 230049', async () => {
    vi.useFakeTimers();
    try {
      for (const rlErr of [
        axiosError(429, { headers: { 'retry-after': '20' } }),
        axiosError(400, { code: 99991400 }),
        axiosError(400, { code: 230020 }),
      ]) {
        __testOnly_resetLarkGate();
        const fn = vi.fn().mockRejectedValue(rlErr);
        const started = Date.now();
        await expect(
          executeWithLarkGate('app-rl-zero', 'op', fn, { maxRateLimitRetries: 0 }),
        ).rejects.toBe(rlErr);
        expect(Date.now() - started).toBe(0);
        expect(fn).toHaveBeenCalledTimes(1);
      }

      // Non-rate-limit transient errors (5xx / 230049) keep normal retries.
      __testOnly_resetLarkGate();
      const fn500 = vi.fn()
        .mockRejectedValueOnce(axiosError(500))
        .mockResolvedValueOnce('recovered-500');
      const p500 = executeWithLarkGate('app-rl-zero', 'op', fn500, { maxRateLimitRetries: 0 });
      await vi.advanceTimersByTimeAsync(600);
      await expect(p500).resolves.toBe('recovered-500');
      expect(fn500).toHaveBeenCalledTimes(2);

      const fn230049 = vi.fn()
        .mockRejectedValueOnce(axiosError(400, { code: 230049 }))
        .mockResolvedValueOnce('recovered-230049');
      const p230049 = executeWithLarkGate('app-rl-zero', 'op', fn230049, { maxRateLimitRetries: 0 });
      await vi.advanceTimersByTimeAsync(600);
      await expect(p230049).resolves.toBe('recovered-230049');
      expect(fn230049).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a 4xx carrying a transient Lark business code', async () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn()
        .mockRejectedValueOnce(axiosError(400, { code: 99991400 }))
        .mockResolvedValueOnce('ok');
      const p = executeWithLarkGate('app-code', 'op', fn);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(p).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a no-response network error', async () => {
    vi.useFakeTimers();
    try {
      const networkErr = Object.assign(new Error('ECONNRESET'), {
        name: 'AxiosError',
        isAxiosError: true,
        config: { method: 'post' },
      });
      const fn = vi.fn()
        .mockRejectedValueOnce(networkErr)
        .mockResolvedValueOnce('ok');
      const p = executeWithLarkGate('app-net', 'op', fn);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(p).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── Backoff jitter ───────────────────────────────────────────────────────────

describe('computeBackoffMs — bounded 20% jitter', () => {
  const cfg = resolveLarkGateConfig({} as NodeJS.ProcessEnv);

  it('applies bounded [0.8x, 1.0x] jitter around exponential base via injectable rng', () => {
    const err = axiosError(429);
    // attempt 0 → base 500ms → [400, 500]
    expect(computeBackoffMs(cfg, 0, err, () => 0)).toBe(400);
    expect(computeBackoffMs(cfg, 0, err, () => 0.5)).toBe(450);
    expect(computeBackoffMs(cfg, 0, err, () => 1)).toBe(500);
    // attempt 1 → base 1000ms → [800, 1000]
    expect(computeBackoffMs(cfg, 1, err, () => 0)).toBe(800);
    expect(computeBackoffMs(cfg, 1, err, () => 0.5)).toBe(900);
    expect(computeBackoffMs(cfg, 1, err, () => 1)).toBe(1000);
  });

  it('clamps jittered backoff within [0, retryMaxMs] and handles out-of-range rng values', () => {
    const err = axiosError(500);
    // High attempt saturates at retryMaxMs (8000): downward jitter applies, upper bound never exceeds 8000.
    expect(computeBackoffMs(cfg, 10, err, () => 0)).toBe(6400);
    expect(computeBackoffMs(cfg, 10, err, () => 0.5)).toBe(7200);
    expect(computeBackoffMs(cfg, 10, err, () => 1)).toBe(8000);
    // Out-of-range / NaN rng samples are safely clamped.
    expect(computeBackoffMs(cfg, 0, err, () => -5)).toBe(400);
    expect(computeBackoffMs(cfg, 0, err, () => 99)).toBe(500);
    expect(computeBackoffMs(cfg, 0, err, () => Number.NaN)).toBe(500);
    // Zero base never goes negative.
    expect(computeBackoffMs({ ...cfg, retryBaseMs: 0 }, 0, err, () => 0)).toBe(0);
  });

  it('honours Retry-After / x-ogw-ratelimit-reset headers and caps at 4 * retryMaxMs', () => {
    expect(computeBackoffMs(cfg, 0, axiosError(429, { headers: { 'retry-after': '2' } }), () => 1)).toBe(2000);
    expect(computeBackoffMs(cfg, 0, axiosError(429, { headers: { 'retry-after': '120' } }), () => 1)).toBe(cfg.retryMaxMs * 4);
    // When jittered exponential base exceeds a short Retry-After, the jittered base wins.
    expect(computeBackoffMs(cfg, 2, axiosError(429, { headers: { 'retry-after': '1' } }), () => 0)).toBe(1600);
    expect(computeBackoffMs(cfg, 2, axiosError(429, { headers: { 'retry-after': '1' } }), () => 1)).toBe(2000);
  });

  it('uses Math.random by default to stay within bounds and spread retries', () => {
    const err = axiosError(429);
    const samples = Array.from({ length: 64 }, () => computeBackoffMs(cfg, 0, err));
    for (const ms of samples) {
      expect(ms).toBeGreaterThanOrEqual(400);
      expect(ms).toBeLessThanOrEqual(500);
    }
    expect(new Set(samples).size).toBeGreaterThan(1);
  });
});

// ─── Circuit breaker ──────────────────────────────────────────────────────────

describe('executeWithLarkGate — circuit breaker', () => {
  beforeEach(() => {
    // Deterministic breaker: no retries (each fn call = one failure), low
    // threshold, short probe interval, high qps so the bucket never interferes.
    process.env.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS = '0';
    process.env.BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD = '3';
    process.env.BOTMUX_LARK_GATE_CIRCUIT_PROBE_INTERVAL_MS = '1000';
    process.env.BOTMUX_LARK_QPS = '1000';
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens after threshold consecutive failures and fast-fails until the probe interval', async () => {
    const fn = vi.fn().mockRejectedValue(axiosError(500));
    for (let i = 0; i < 3; i++) {
      await expect(executeWithLarkGate('app-c1', 'op', fn)).rejects.toThrow('status code 500');
    }
    const fastFail = await executeWithLarkGate('app-c1', 'op', fn).catch((e: unknown) => e);
    expect(fastFail).toBeInstanceOf(LarkCircuitOpenError);
    expect((fastFail as LarkCircuitOpenError).larkAppId).toBe('app-c1');
    expect(typeof (fastFail as LarkCircuitOpenError).openedAt).toBe('number');
    expect(fn).toHaveBeenCalledTimes(3); // 4th call never reached fn
    expect(logMocks.warn).toHaveBeenCalledWith(
      expect.stringContaining('[lark-gate] app-c1 circuit OPEN after 3 failures op=op'),
    );
  });

  it('half-opens after the probe interval and closes on a successful probe', async () => {
    const failFn = vi.fn().mockRejectedValue(axiosError(500));
    for (let i = 0; i < 3; i++) {
      await expect(executeWithLarkGate('app-c2', 'op', failFn)).rejects.toThrow();
    }
    await vi.advanceTimersByTimeAsync(1000);
    const okFn = vi.fn().mockResolvedValue('ok');
    await expect(executeWithLarkGate('app-c2', 'op', okFn)).resolves.toBe('ok');
    expect(logMocks.info).toHaveBeenCalledWith(
      expect.stringContaining('[lark-gate] app-c2 circuit closed (recovered) op=op'),
    );
    // Closed → subsequent calls pass through without waiting for another probe.
    const another = vi.fn().mockResolvedValue('ok2');
    await expect(executeWithLarkGate('app-c2', 'op', another)).resolves.toBe('ok2');
  });

  it('re-opens when a half-open probe fails', async () => {
    const failFn = vi.fn().mockRejectedValue(axiosError(500));
    for (let i = 0; i < 3; i++) {
      await expect(executeWithLarkGate('app-c3', 'op', failFn)).rejects.toThrow();
    }
    await vi.advanceTimersByTimeAsync(1000);
    await expect(executeWithLarkGate('app-c3', 'op', failFn)).rejects.toThrow('status code 500');
    // Re-opened → fast-fail again.
    await expect(executeWithLarkGate('app-c3', 'op', failFn)).rejects.toBeInstanceOf(LarkCircuitOpenError);
    expect(failFn).toHaveBeenCalledTimes(4); // 3 initial + 1 probe
  });

  it('allows only a single in-flight probe during half-open and fast-fails concurrent callers', async () => {
    const failFn = vi.fn().mockRejectedValue(axiosError(500));
    for (let i = 0; i < 3; i++) {
      await expect(executeWithLarkGate('app-halfopen-singleflight', 'op', failFn)).rejects.toThrow('status code 500');
    }
    // Cooldown expires → circuit is eligible for half-open probing.
    await vi.advanceTimersByTimeAsync(1000);

    let releaseProbe!: (value: string) => void;
    const probeFn = vi.fn(() => new Promise<string>(resolve => { releaseProbe = resolve; }));
    const probePromise = executeWithLarkGate('app-halfopen-singleflight', 'op', probeFn);

    // Concurrent requests arriving while the single probe is still in-flight must fast-fail.
    const bystanderFn = vi.fn().mockResolvedValue('should-not-run');
    const bystanders = await Promise.all(
      Array.from({ length: 4 }, () =>
        executeWithLarkGate('app-halfopen-singleflight', 'op', bystanderFn).catch((e: unknown) => e),
      ),
    );
    for (const err of bystanders) {
      expect(err).toBeInstanceOf(LarkCircuitOpenError);
    }
    expect(probeFn).toHaveBeenCalledTimes(1);
    expect(bystanderFn).not.toHaveBeenCalled();

    // Once the probe succeeds, the circuit closes and concurrent traffic flows normally.
    releaseProbe('probe-ok');
    await expect(probePromise).resolves.toBe('probe-ok');
    const afterRecovery = await Promise.all([
      executeWithLarkGate('app-halfopen-singleflight', 'op', bystanderFn),
      executeWithLarkGate('app-halfopen-singleflight', 'op', bystanderFn),
    ]);
    expect(afterRecovery).toEqual(['should-not-run', 'should-not-run']);
    expect(bystanderFn).toHaveBeenCalledTimes(2);
  });

  it('resets probeInFlight after a failed half-open probe so the next cooldown window can recover', async () => {
    const failFn = vi.fn().mockRejectedValue(axiosError(500));
    for (let i = 0; i < 3; i++) {
      await expect(executeWithLarkGate('app-halfopen-retry-window', 'op', failFn)).rejects.toThrow('status code 500');
    }
    // 1st probe window: probe fails and re-opens the circuit.
    await vi.advanceTimersByTimeAsync(1000);
    let rejectProbe!: (err: Error) => void;
    const failingProbe = vi.fn(() => new Promise<string>((_resolve, reject) => { rejectProbe = reject; }));
    const p1 = executeWithLarkGate('app-halfopen-retry-window', 'op', failingProbe);
    const p1Expect = expect(p1).rejects.toThrow('status code 503');
    // Concurrent caller blocked while probe is in-flight.
    await expect(
      executeWithLarkGate('app-halfopen-retry-window', 'op', vi.fn()),
    ).rejects.toBeInstanceOf(LarkCircuitOpenError);
    rejectProbe(axiosError(503));
    await p1Expect;

    // Still open immediately after failure.
    await expect(
      executeWithLarkGate('app-halfopen-retry-window', 'op', vi.fn()),
    ).rejects.toBeInstanceOf(LarkCircuitOpenError);

    // 2nd probe window: probeInFlight was cleanly reset, so a new probe succeeds and closes the circuit.
    await vi.advanceTimersByTimeAsync(1000);
    const okFn = vi.fn().mockResolvedValue('recovered');
    await expect(executeWithLarkGate('app-halfopen-retry-window', 'op', okFn)).resolves.toBe('recovered');
    expect(okFn).toHaveBeenCalledTimes(1);
  });

  it('releases probeInFlight in finally when the probe aborts in token wait or fails with a deterministic 400', async () => {
    process.env.BOTMUX_LARK_QPS = '1';
    const failFn = vi.fn().mockRejectedValue(axiosError(500));
    for (let i = 0; i < 3; i++) {
      await expect(executeWithLarkGate('app-halfopen-cleanup', 'op', failFn)).rejects.toThrow('status code 500');
      await vi.advanceTimersByTimeAsync(1000);
    }
    // Circuit is open; consume the refilled burst on another wait? No, advance 1000ms so cooldown expires,
    // first check deterministic 400 cleanup during half-open.
    const badReqFn = vi.fn().mockRejectedValue(axiosError(400));
    await expect(executeWithLarkGate('app-halfopen-cleanup', 'op', badReqFn)).rejects.toThrow('status code 400');

    // Because 400 did not re-open and probeInFlight was reset in finally, next request can claim the probe.
    // Force token wait by immediately issuing a probe that aborts during acquireToken.
    const ac = new AbortController();
    const abortedProbe = executeWithLarkGate('app-halfopen-cleanup', 'op', vi.fn(), { signal: ac.signal });
    const abortedExpect = expect(abortedProbe).rejects.toThrow('lark-gate operation aborted');
    // While waiting in acquireToken, probeInFlight is held → concurrent caller fast-fails.
    await expect(
      executeWithLarkGate('app-halfopen-cleanup', 'op', vi.fn()),
    ).rejects.toBeInstanceOf(LarkCircuitOpenError);
    ac.abort();
    await abortedExpect;

    // After abort released probeInFlight and the unused token, a subsequent healthy request probes and closes.
    await vi.advanceTimersByTimeAsync(1000);
    const okFn = vi.fn().mockResolvedValue('closed-after-cleanup');
    await expect(executeWithLarkGate('app-halfopen-cleanup', 'op', okFn)).resolves.toBe('closed-after-cleanup');
    expect(okFn).toHaveBeenCalledTimes(1);
  });

  it('keeps probeInFlight held across internal retries of the single probe without locking itself out', async () => {
    const failFn = vi.fn().mockRejectedValue(axiosError(500));
    for (let i = 0; i < 3; i++) {
      await expect(executeWithLarkGate('app-halfopen-self-retry', 'op', failFn)).rejects.toThrow('status code 500');
    }
    await vi.advanceTimersByTimeAsync(1000);

    const probeFn = vi.fn()
      .mockRejectedValueOnce(axiosError(500))
      .mockResolvedValueOnce('recovered-on-retry');
    const probePromise = executeWithLarkGate('app-halfopen-self-retry', 'op', probeFn, { retryMaxAttempts: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(probeFn).toHaveBeenCalledTimes(1);

    // During the probe's retry backoff sleep, concurrent callers still fast-fail.
    await expect(
      executeWithLarkGate('app-halfopen-self-retry', 'op', vi.fn()),
    ).rejects.toBeInstanceOf(LarkCircuitOpenError);

    // Probe completes its own retry and closes the circuit.
    await vi.advanceTimersByTimeAsync(1000);
    await expect(probePromise).resolves.toBe('recovered-on-retry');
    expect(probeFn).toHaveBeenCalledTimes(2);
  });

  // 熔断器只对瞬态错误（429/5xx/网络）计数。确定性错误重试无意义，也不该
  // 拉闸——否则一个参数写错的调用方会把整个 app 的写操作快速失败掉，连带
  // 拖垮其它会话的卡片更新。断言用 fn 调用次数：跳闸后第 N 次不会到达 fn。
  it('never opens the circuit on deterministic errors (well past the threshold)', async () => {
    const fn = vi.fn().mockRejectedValue(axiosError(400));
    const CALLS = 10; // threshold=3 → 若确定性错误计数，第 4 次就会快速失败
    for (let i = 0; i < CALLS; i++) {
      const err = await executeWithLarkGate('app-deterministic', 'op', fn).catch((e: unknown) => e);
      expect(err, `call ${i + 1} must surface the raw 400, not a circuit fast-fail`)
        .not.toBeInstanceOf(LarkCircuitOpenError);
    }
    // 每一次都真正到达了 fn ⇒ 电路始终闭合。
    expect(fn).toHaveBeenCalledTimes(CALLS);
  });

  // 同一个 app 上确定性错误不得污染真实瞬态失败的计数：先打一批 400，
  // 再打 threshold 次 5xx，跳闸必须恰好由 5xx 触发（而不是被 400 提前拉闸，
  // 也不是被 400 垫高后提早跳）。
  it('counts only transient failures toward the threshold on a mixed stream', async () => {
    const deterministic = vi.fn().mockRejectedValue(axiosError(403));
    for (let i = 0; i < 5; i++) {
      await expect(executeWithLarkGate('app-mixed', 'op', deterministic)).rejects.toThrow('status code 403');
    }
    const transient = vi.fn().mockRejectedValue(axiosError(503));
    // threshold=3：前 3 次瞬态失败到达 fn 并跳闸。
    for (let i = 0; i < 3; i++) {
      await expect(executeWithLarkGate('app-mixed', 'op', transient)).rejects.toThrow('status code 503');
    }
    expect(transient).toHaveBeenCalledTimes(3);
    // 第 4 次才快速失败。
    await expect(executeWithLarkGate('app-mixed', 'op', transient)).rejects.toBeInstanceOf(LarkCircuitOpenError);
    expect(transient).toHaveBeenCalledTimes(3); // 未再到达 fn
  });
});

// ─── Abort signal ─────────────────────────────────────────────────────────────

describe('executeWithLarkGate — abort signal', () => {
  it('fast-fails without calling fn when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const fn = vi.fn();
    await expect(
      executeWithLarkGate('app-pre', 'op', fn, { signal: ac.signal }),
    ).rejects.toThrow('aborted');
    expect(fn).not.toHaveBeenCalled();
  });

  it('aborts during the retry backoff when the signal fires', async () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn().mockRejectedValue(axiosError(429));
      const ac = new AbortController();
      const p = executeWithLarkGate('app-abort', 'op', fn, { signal: ac.signal });
      await vi.advanceTimersByTimeAsync(0);
      expect(fn).toHaveBeenCalledTimes(1);
      ac.abort();
      await expect(p).rejects.toThrow('lark-gate operation aborted');
      expect(fn).toHaveBeenCalledTimes(1); // no retry after abort
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── Error classification ─────────────────────────────────────────────────────

describe('isRetryableLarkError', () => {
  it('classifies axios HTTP statuses', () => {
    expect(isRetryableLarkError(axiosError(429))).toBe(true);
    expect(isRetryableLarkError(axiosError(500))).toBe(true);
    expect(isRetryableLarkError(axiosError(503))).toBe(true);
    expect(isRetryableLarkError(axiosError(400))).toBe(false);
    expect(isRetryableLarkError(axiosError(403))).toBe(false);
    expect(isRetryableLarkError(axiosError(404))).toBe(false);
  });

  it('treats a no-response axios error as transient', () => {
    const err = Object.assign(new Error('socket hang up'), {
      name: 'AxiosError',
      isAxiosError: true,
      config: { method: 'post' },
    });
    expect(isRetryableLarkError(err)).toBe(true);
  });

  it('retries transient Lark business codes even on 4xx', () => {
    for (const code of [230049, 230020, 99991400]) {
      expect(isRetryableLarkError(axiosError(400, { code }))).toBe(true);
    }
  });

  it('extracts the code from a message-tail (code: NNN) suffix', () => {
    expect(isRetryableLarkError(new Error('Failed to send message: boom (code: 230049)'))).toBe(true);
    expect(isRetryableLarkError(new Error('Failed to send message: boom (code: 230002)'))).toBe(false);
  });

  it('does not retry deterministic non-axios errors', () => {
    const withdrawn = new Error('Message om_x has been withdrawn');
    withdrawn.name = 'MessageWithdrawnError';
    expect(isRetryableLarkError(withdrawn)).toBe(false);
    expect(isRetryableLarkError(new Error('plain failure'))).toBe(false);
    expect(isRetryableLarkError('a string error')).toBe(false);
    expect(isRetryableLarkError(null)).toBe(false);
  });

  it('classifies rate-limit and cooldown errors distinctly from non-rate-limit transient errors', () => {
    expect(isLarkRateLimitError(axiosError(429))).toBe(true);
    expect(isLarkRateLimitError(axiosError(400, { code: 99991400 }))).toBe(true);
    expect(isLarkRateLimitError(axiosError(400, { code: 230020 }))).toBe(true);
    expect(isLarkRateLimitError(new Error('Failed to update message: limited (code: 99991400)'))).toBe(true);

    expect(isLarkRateLimitError(axiosError(500))).toBe(false);
    expect(isLarkRateLimitError(axiosError(400, { code: 230049 }))).toBe(false);
    expect(isLarkRateLimitError(axiosError(400, { code: 230099 }))).toBe(false);
    expect(isLarkRateLimitError(new Error('PATCH unavailable'))).toBe(false);

    const openErr = new LarkCircuitOpenError('app-cb', 10_000);
    expect(isLarkRateLimitError(openErr)).toBe(false);
    expect(isLarkRateLimitOrCooldownError(openErr)).toBe(true);
    expect(isLarkRateLimitOrCooldownError(axiosError(429))).toBe(true);
    expect(isLarkRateLimitOrCooldownError(axiosError(503))).toBe(false);
  });

  it('computes progress rate-limit backoff respecting server reset headers, exponential cap, and circuit probe cooldown', () => {
    const cfg = resolveLarkGateConfig({} as NodeJS.ProcessEnv);
    expect(computeLarkProgressRateLimitBackoffMs(axiosError(429, { headers: { 'retry-after': '20' } }), 1, 5_000, cfg)).toBe(20_000);
    expect(computeLarkProgressRateLimitBackoffMs(axiosError(429, { headers: { 'x-ogw-ratelimit-reset': '15' } }), 1, 5_000, cfg)).toBe(15_000);
    // Huge server header is capped at the gate ceiling (4 * retryMaxMs).
    expect(computeLarkProgressRateLimitBackoffMs(axiosError(429, { headers: { 'retry-after': '120' } }), 1, 5_000, cfg)).toBe(cfg.retryMaxMs * 4);
    // Headerless exponential sequence doubles per streak step and saturates cleanly at its cap.
    const seq = [1, 2, 3, 4, 5, 6, 7].map(s => computeLarkProgressRateLimitBackoffMs(axiosError(429), s, 5_000, cfg));
    expect(seq[0]).toBeGreaterThanOrEqual(cfg.retryBaseMs);
    expect(seq[1]).toBe(seq[0]! * 2);
    expect(seq[2]).toBe(seq[1]! * 2);
    expect(seq[5]).toBeGreaterThan(seq[4]!);
    expect(seq[6]).toBe(seq[5]);
    expect(seq[6]).toBeLessThanOrEqual(cfg.retryMaxMs * 4);
    // Circuit open aligns with the remaining probe interval rather than spinning early.
    const openErr = new LarkCircuitOpenError('app-cb', 20_000);
    expect(computeLarkProgressRateLimitBackoffMs(openErr, 5, 36_000, cfg)).toBe(14_000);
  });
});

// ─── Config ───────────────────────────────────────────────────────────────────

describe('resolveLarkGateConfig', () => {
  it('returns conservative defaults', () => {
    const cfg = resolveLarkGateConfig({} as NodeJS.ProcessEnv);
    expect(cfg.qps).toBe(15);
    expect(cfg.burst).toBe(15);
    expect(cfg.retryMaxAttempts).toBe(3);
    expect(cfg.retryBaseMs).toBe(500);
    expect(cfg.retryMaxMs).toBe(8000);
    expect(cfg.circuitFailureThreshold).toBe(5);
    expect(cfg.circuitWindowMs).toBe(30000);
    expect(cfg.circuitProbeIntervalMs).toBe(30000);
  });

  it('honours env overrides', () => {
    const cfg = resolveLarkGateConfig({
      BOTMUX_LARK_QPS: '8',
      BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS: '7',
      BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD: '11',
      BOTMUX_LARK_GATE_CIRCUIT_PROBE_INTERVAL_MS: '45000',
    } as NodeJS.ProcessEnv);
    expect(cfg.qps).toBe(8);
    expect(cfg.burst).toBe(8);
    expect(cfg.retryMaxAttempts).toBe(7);
    expect(cfg.circuitFailureThreshold).toBe(11);
    expect(cfg.circuitProbeIntervalMs).toBe(45000);
  });

  it('falls back to defaults on invalid env values', () => {
    const cfg = resolveLarkGateConfig({
      BOTMUX_LARK_QPS: 'nope',
      BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS: '-3',
      BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD: '0',
      BOTMUX_LARK_GATE_CIRCUIT_PROBE_INTERVAL_MS: 'abc',
    } as NodeJS.ProcessEnv);
    expect(cfg.qps).toBe(15);
    expect(cfg.retryMaxAttempts).toBe(3);
    expect(cfg.circuitFailureThreshold).toBe(5);
    expect(cfg.circuitProbeIntervalMs).toBe(30000);
  });
});
