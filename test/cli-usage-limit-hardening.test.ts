import { describe, expect, it } from 'vitest';
import {
  appendConsumedAntigravityQuotaKeys,
  computeUsageLimitTurnScope,
  detectCliUsageLimit,
  detectScreenUsageLimit,
  HARD_RATE_LIMIT_COOLDOWN_MS,
  isTransientRateLimit,
  MAX_PARSED_RESET_DURATION_MS,
  parseUsageLimitTurnScope,
  reconcileUsageLimitState,
  sameUsageLimit,
  structuredCodexLimitState,
  structuredRateLimitState,
  type CliUsageLimitState,
} from '../src/utils/cli-usage-limit.js';

function nativeEpisode(nativeEpisodeKey: string, linkedNativeEpisodeKey?: string): CliUsageLimitState {
  return {
    limited: true,
    kind: 'usage',
    retryAtMs: Date.UTC(2026, 11, 5, 12, 0, 0),
    retryLabel: '1h',
    retryReady: false,
    source: nativeEpisodeKey.startsWith('log:') ? 'antigravity-native-log' : 'antigravity-error-composer',
    nativeEpisodeKey,
    ...(linkedNativeEpisodeKey ? { linkedNativeEpisodeKey } : {}),
  };
}

describe('cli-usage-limit hardening: ReDoS and quadratic allocation guards', () => {
  it('handles pathological single-line repeated rate/usage prefixes in linear time without backtracking stalls', () => {
    const now = new Date('2026-12-05T12:00:00Z');
    const ratePayload = 'rate limit '.repeat(5_500);
    const usagePayload = 'usage limit '.repeat(5_500) + 'reset';

    const t0 = performance.now();
    const rateRes = detectCliUsageLimit(ratePayload, now);
    const usageRes = detectCliUsageLimit(usagePayload, now);
    const elapsedMs = performance.now() - t0;

    expect(rateRes.limited).toBe(false);
    expect(usageRes.limited).toBe(false);
    expect(elapsedMs).toBeLessThan(100);
  });

  it('preserves exact single-line semantics for prefix-verb matchers including CR boundaries', () => {
    const now = new Date('2026-12-05T12:00:00Z');
    const longUsage = `usage limit ${'x'.repeat(2_000)} reached. Resets in 10m.`;
    const usageRes = detectCliUsageLimit(longUsage, now);
    expect(usageRes.limited).toBe(true);
    if (usageRes.limited) {
      expect(usageRes.kind).toBe('usage');
      expect(usageRes.retryAtMs).toBe(now.getTime() + 10 * 60_000);
    }

    const longRate = `rate limit ${'y'.repeat(2_000)} exceeded. Resets in 5m.`;
    const rateRes = detectCliUsageLimit(longRate, now);
    expect(rateRes.limited).toBe(true);
    if (rateRes.limited) {
      expect(rateRes.kind).toBe('rate');
      expect(rateRes.retryAtMs).toBe(now.getTime() + 5 * 60_000);
    }

    // Bare CR splits regex `.` segments just like LF, so prefix and verb across `\r` must not pair.
    expect(detectCliUsageLimit('usage limit\rreached. Resets in 5m.', now).limited).toBe(false);
    expect(detectCliUsageLimit('rate limit\rexceeded. Resets in 5m.', now).limited).toBe(false);
    // CRLF line endings keep same-line match intact.
    expect(detectCliUsageLimit('usage limit reached. Resets in 5m.\r\n', now).limited).toBe(true);
  });

  it('parses dense dated + parenthesized reset payloads without quadratic slice allocation', () => {
    const now = new Date('2026-12-03T12:00:00Z');
    const datedChunk = 'quota reached at 2026-12-05 17:03 UTC; ';
    const parenChunk = 'quota reached (in 2h); ';
    const payload = datedChunk.repeat(500) + parenChunk.repeat(500);

    const t0 = performance.now();
    const state = structuredRateLimitState(payload, now);
    const elapsedMs = performance.now() - t0;

    expect(state.kind).toBe('rate');
    expect(state.retryLabel).toBe('2h');
    expect(state.retryAtMs).toBe(now.getTime() + 2 * 3_600_000);
    expect(isTransientRateLimit(state)).toBe(false);
    expect(elapsedMs).toBeLessThan(100);
  });

  it('keeps adjacent parenthesized suppression intact while handling wide whitespace gaps linearly', () => {
    const now = new Date('2026-12-05T17:04:00Z');
    // Passed dated stamp followed by wide whitespace and repeated `(in 2d4h)`:
    // the first `(in 2d4h)` restates the passed stamp and is suppressed, while
    // a subsequent standalone parenthesized wait in a new reset clause still parses.
    const spaced = `quota reached at 2026-12-05 17:03 UTC${' '.repeat(20_000)}(in 2d4h) ${' '.repeat(20_000)}`;
    const t0 = performance.now();
    const suppressed = structuredRateLimitState(spaced, now);
    const elapsedMs = performance.now() - t0;

    expect(isTransientRateLimit(suppressed)).toBe(true);
    expect(elapsedMs).toBeLessThan(100);
  });
});

describe('cli-usage-limit hardening: suppressRateKind isolation', () => {
  const now = new Date(2026, 4, 19, 17, 30);

  it('detects genuine usage quota even when residual 429 / rate-limit lines appear below it', () => {
    const hard429Below = [
      "You've hit your usage limit. Try again at 10:36 PM.",
      'Error: 429: {"code":"429","message":"Too many requests"}',
      'debug log: status: 429 Too Many Requests',
    ].join('\n');

    // Without suppression, the newer hard-429 line wins.
    const unsuppressed = detectCliUsageLimit(hard429Below, now);
    expect(unsuppressed.limited).toBe(true);
    if (unsuppressed.limited) expect(unsuppressed.kind).toBe('rate');

    // With suppressRateKind, rate lines are ignored and the usage quota survives.
    const suppressed = detectCliUsageLimit(hard429Below, now, { suppressRateKind: true });
    expect(suppressed.limited).toBe(true);
    if (!suppressed.limited) return;
    expect(suppressed.kind).toBe('usage');
    expect(suppressed.retryLabel).toBe('10:36 PM');

    // Even a non-blocking rate-limited phrase below the usage banner must not shadow it.
    const softRateBelow = [
      "You've hit your usage limit. Try again at 10:36 PM.",
      'rate limited while probing mirror',
    ].join('\n');
    const suppressedSoft = detectCliUsageLimit(softRateBelow, now, { suppressRateKind: true });
    expect(suppressedSoft.limited).toBe(true);
    if (!suppressedSoft.limited) return;
    expect(suppressedSoft.kind).toBe('usage');
    expect(suppressedSoft.retryLabel).toBe('10:36 PM');
  });

  it('detects genuine usage quota when residual rate-limit text shares the same line', () => {
    const screen = "You've hit your usage limit (status: 429). Resets in 1h.";
    const suppressed = detectCliUsageLimit(screen, now, { suppressRateKind: true });
    expect(suppressed.limited).toBe(true);
    if (!suppressed.limited) return;
    expect(suppressed.kind).toBe('usage');
    expect(suppressed.retryAtMs).toBe(now.getTime() + 3_600_000);
  });

  it('continues to suppress pure rate-limit screens when suppressRateKind is true', () => {
    const screen = 'Error: exceeded retry limit, last status: 429 Too Many Requests';
    expect(detectCliUsageLimit(screen, now, { suppressRateKind: true }).limited).toBe(false);
    expect(detectScreenUsageLimit(screen, 'idle', now, { suppressRateKind: true }).limited).toBe(false);
  });
});

describe('cli-usage-limit hardening: duration bounds, float precision, Invalid Date and turn scope', () => {
  const now = new Date('2026-12-05T12:00:00Z');

  it('rejects pathological durations and far-future timestamps exceeding MAX_PARSED_RESET_DURATION_MS', () => {
    expect(detectCliUsageLimit('Individual quota reached. Resets in 99999999d.\nError ID: huge', now).limited).toBe(false);
    expect(detectCliUsageLimit('Individual quota reached. Resets in 366d1s.\nError ID: over-cap', now).limited).toBe(false);

    const hugeRelative = structuredRateLimitState('quota reached, resets in 99999999d', now);
    expect(isTransientRateLimit(hugeRelative)).toBe(true);

    const farDated = structuredRateLimitState('quota reached until 9999-12-31 23:59 UTC', now);
    expect(isTransientRateLimit(farDated)).toBe(true);

    const overOneYearDated = structuredRateLimitState('quota reached until 2028-01-01 00:00 UTC', now);
    expect(isTransientRateLimit(overOneYearDated)).toBe(true);

    // An out-of-horizon dated stamp is rejected and must not suppress an adjacent valid relative wait.
    const farWithValidParen = structuredRateLimitState('quota reached until 9999-12-31 23:59 UTC (in 2d4h)', now);
    expect(isTransientRateLimit(farWithValidParen)).toBe(false);
    expect(farWithValidParen.retryLabel).toBe('2d4h');
    expect(farWithValidParen.retryAtMs).toBe(now.getTime() + (2 * 24 + 4) * 3_600_000);
  });

  it('accepts valid boundary and fractional durations without IEEE-754 false rejection', () => {
    const exactCap = detectCliUsageLimit('Individual quota reached. Resets in 366d.\nError ID: cap', now);
    expect(exactCap.limited).toBe(true);
    if (exactCap.limited) expect(exactCap.retryAtMs - now.getTime()).toBe(MAX_PARSED_RESET_DURATION_MS);

    const zero = detectCliUsageLimit('Individual quota reached. Resets in 0s.\nError ID: zero', now);
    expect(zero.limited).toBe(true);
    if (zero.limited) expect(zero.retryAtMs).toBe(now.getTime());

    const frac1 = detectCliUsageLimit('Individual quota reached. Resets in 0.29s.\nError ID: f1', now);
    expect(frac1.limited).toBe(true);
    if (frac1.limited) expect(frac1.retryAtMs - now.getTime()).toBe(290);

    const frac2 = detectCliUsageLimit('Individual quota reached. Resets in 1.005s.\nError ID: f2', now);
    expect(frac2.limited).toBe(true);
    if (frac2.limited) expect(frac2.retryAtMs - now.getTime()).toBe(1005);
  });

  it('never emits retryAtMs: NaN when given an Invalid Date and keeps sameUsageLimit reflexive', () => {
    const invalid = new Date(NaN);

    expect(detectCliUsageLimit("You've hit your usage limit. Try again at 10:36 PM.", invalid).limited).toBe(false);
    expect(detectCliUsageLimit('Individual quota reached. Resets in 10m.\nError ID: e1', invalid).limited).toBe(false);
    expect(detectCliUsageLimit('status: 429 Too Many Requests', invalid).limited).toBe(false);
    expect(detectScreenUsageLimit('status: 429 Too Many Requests', 'idle', invalid).limited).toBe(false);

    const before = Date.now();
    const structured = structuredRateLimitState('rate limited', invalid);
    const codex = structuredCodexLimitState('usage limit reached, resets in 1h', 'usage', invalid);
    const after = Date.now();

    expect(Number.isFinite(structured.retryAtMs)).toBe(true);
    expect(structured.retryAtMs).toBeGreaterThanOrEqual(before);
    expect(structured.retryAtMs).toBeLessThanOrEqual(after + 2 * HARD_RATE_LIMIT_COOLDOWN_MS);
    expect(sameUsageLimit(structured, structured)).toBe(true);

    expect(Number.isFinite(codex.retryAtMs)).toBe(true);
    expect(codex.kind).toBe('usage');
    expect(sameUsageLimit(codex, codex)).toBe(true);
  });

  it('normalizes non-finite numbers in computeUsageLimitTurnScope so parseUsageLimitTurnScope always round-trips', () => {
    const scope = computeUsageLimitTurnScope('turn-x', Number.NaN, Number.POSITIVE_INFINITY);
    expect(parseUsageLimitTurnScope(scope)).toEqual({
      turnId: 'turn-x',
      dispatchAttempt: null,
      directInputEpoch: 0,
    });

    const scopeNegInf = computeUsageLimitTurnScope(undefined, Number.NEGATIVE_INFINITY, Number.NaN);
    expect(parseUsageLimitTurnScope(scopeNegInf)).toEqual({
      turnId: null,
      dispatchAttempt: null,
      directInputEpoch: 0,
    });
  });
});

describe('cli-usage-limit hardening: clock rollback and future eventAtMs clamping', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const nowMs = now.getTime();

  it('clamps future eventAtMs to nowMs so a 30s hint is not inflated into a 30m+ exhausted switch', () => {
    const skewedEventAtMs = nowMs + 40 * 60_000;
    const state = structuredRateLimitState('rate limit reached, resets in 30s', now, skewedEventAtMs);
    expect(isTransientRateLimit(state)).toBe(true);
    expect(state.retryAtMs).toBeLessThanOrEqual(nowMs + 2 * HARD_RATE_LIMIT_COOLDOWN_MS);
  });

  it('clamps mis-scaled microsecond eventAtMs and ignores negative/non-finite eventAtMs', () => {
    const microsecondTs = nowMs * 1_000; // ~1.79e15, year ~58,000 if unclamped
    const microState = structuredRateLimitState('quota reached, resets in 2h', now, microsecondTs);
    expect(microState.retryAtMs).toBe(nowMs + 2 * 3_600_000);
    expect(isTransientRateLimit(microState)).toBe(false);

    const negState = structuredRateLimitState('quota reached, resets in 2h', now, -50_000);
    expect(negState.retryAtMs).toBe(nowMs + 2 * 3_600_000);

    const nanState = structuredRateLimitState('quota reached, resets in 2h', now, Number.NaN);
    expect(nanState.retryAtMs).toBe(nowMs + 2 * 3_600_000);
  });

  it('converges reconciled deadlines downward on backward clock jumps while preserving pinning on forward ticks', () => {
    const realMs = Date.UTC(2026, 11, 5, 12, 0, 0);
    const aheadMs = realMs + 2 * 3_600_000; // clock initially 2h fast

    // 1. Transient same-turn bucket pinning vs backward clock jump.
    const prevTransient = detectCliUsageLimit('status: 429', new Date(aheadMs)) as CliUsageLimitState;
    const forwardTransient = detectCliUsageLimit('status: 429', new Date(aheadMs + 6 * 60_000)) as CliUsageLimitState;
    const pinnedForward = reconcileUsageLimitState(prevTransient, forwardTransient, {
      nowMs: aheadMs + 6 * 60_000,
      sameTransientTurn: true,
    });
    expect(pinnedForward.retryAtMs).toBe(prevTransient.retryAtMs);

    const rolledBackTransient = detectCliUsageLimit('status: 429', new Date(realMs)) as CliUsageLimitState;
    const convergedTransient = reconcileUsageLimitState(prevTransient, rolledBackTransient, {
      nowMs: realMs,
      sameTransientTurn: true,
    });
    expect(convergedTransient.retryAtMs).toBe(rolledBackTransient.retryAtMs);
    expect(convergedTransient.retryAtMs).toBeLessThan(prevTransient.retryAtMs);
    expect(convergedTransient.retryReady).toBe(false);

    // 2. Relative countdown with identical relativeResetKey (generic & native upgrade/downgrade).
    const banner = 'Individual quota reached. Resets in 5m.\nError ID: err-clock';
    const prevRelative = detectCliUsageLimit(banner, new Date(aheadMs)) as CliUsageLimitState;
    const forwardRelative = detectCliUsageLimit(banner, new Date(aheadMs + 30_000)) as CliUsageLimitState;
    expect(reconcileUsageLimitState(prevRelative, forwardRelative, aheadMs + 30_000).retryAtMs)
      .toBe(prevRelative.retryAtMs);

    const rolledBackRelative = detectCliUsageLimit(banner, new Date(realMs)) as CliUsageLimitState;
    const convergedRelative = reconcileUsageLimitState(prevRelative, rolledBackRelative, realMs);
    expect(convergedRelative.retryAtMs).toBe(rolledBackRelative.retryAtMs);
    expect(convergedRelative.retryReady).toBe(false);

    // Native upgrade path (generic -> native) also converges on rollback.
    const nativeRolledBack: CliUsageLimitState = {
      ...rolledBackRelative,
      source: 'antigravity-error-composer',
      nativeEpisodeKey: 'composer:err-clock',
    };
    expect(reconcileUsageLimitState(prevRelative, nativeRolledBack, realMs).retryAtMs)
      .toBe(nativeRolledBack.retryAtMs);

    // Native -> partial generic fallback path also converges on rollback.
    const prevNative: CliUsageLimitState = {
      ...prevRelative,
      source: 'antigravity-error-composer',
      nativeEpisodeKey: 'composer:err-clock',
    };
    const nativeToGeneric = reconcileUsageLimitState(prevNative, rolledBackRelative, realMs);
    expect(nativeToGeneric.retryAtMs).toBe(rolledBackRelative.retryAtMs);
    expect(nativeToGeneric.nativeEpisodeKey).toBe('composer:err-clock');
  });

  it('refuses to overwrite a healthy previous state with a corrupted retryAtMs: NaN incoming state', () => {
    const healthy = detectCliUsageLimit('status: 429', now) as CliUsageLimitState;
    const corrupted: CliUsageLimitState = { ...healthy, retryAtMs: Number.NaN };
    const result = reconcileUsageLimitState(healthy, corrupted, { nowMs, sameTransientTurn: true });
    expect(result).toBe(healthy);
    expect(Number.isFinite(result.retryAtMs)).toBe(true);
  });
});

describe('cli-usage-limit hardening: appendConsumedAntigravityQuotaKeys bounded FIFO invariants', () => {
  it('normalizes NaN, Infinity, negative, zero and fractional limits', () => {
    const manyExisting = Array.from({ length: 40 }, (_, i) => `log:k${i}`);
    const extra = nativeEpisode('log:k40');

    const withNaN = appendConsumedAntigravityQuotaKeys(manyExisting, [extra], Number.NaN);
    expect(withNaN).toHaveLength(32);
    expect(withNaN?.[0]).toBe('log:k9');
    expect(withNaN?.[31]).toBe('log:k40');

    const withInf = appendConsumedAntigravityQuotaKeys(manyExisting, [extra], Number.POSITIVE_INFINITY);
    expect(withInf).toHaveLength(32);
    expect(withInf?.[31]).toBe('log:k40');

    expect(appendConsumedAntigravityQuotaKeys(['log:a', 'log:b'], [extra], 0)).toEqual([]);
    expect(appendConsumedAntigravityQuotaKeys(['log:a', 'log:b'], [extra], -5)).toEqual([]);

    const withFrac = appendConsumedAntigravityQuotaKeys(['log:a', 'log:b', 'log:c'], [extra], 2.9);
    expect(withFrac).toEqual(['log:c', 'log:k40']);
  });

  it('deduplicates and trims pre-existing oversized/dirty arrays even when no new episode key is added', () => {
    const dirty = ['log:a', 'log:b', 'log:a', 'log:c', 'log:d'];
    const trimmed = appendConsumedAntigravityQuotaKeys(dirty, [], 3);
    expect(trimmed).toEqual(['log:b', 'log:c', 'log:d']);

    const dupOnly = ['log:a', 'log:b', 'log:a'];
    expect(appendConsumedAntigravityQuotaKeys(dupOnly, [], 10)).toEqual(['log:a', 'log:b']);
  });

  it('returns the original reference when existing is already compliant and unchanged', () => {
    const clean = ['log:a', 'log:b'];
    expect(appendConsumedAntigravityQuotaKeys(clean, [], 32)).toBe(clean);
    expect(appendConsumedAntigravityQuotaKeys(clean, [nativeEpisode('log:a')], 32)).toBe(clean);
    expect(appendConsumedAntigravityQuotaKeys(undefined, [], 32)).toBeUndefined();
  });
});
