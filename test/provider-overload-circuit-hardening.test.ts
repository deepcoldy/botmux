import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BASE_COOLDOWN_MS,
  DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS,
  DEFAULT_MAX_COOLDOWN_MS,
  PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
  cancelPendingCardPost,
  createInitialProviderOverloadCircuitState,
  evaluateAutomatedTriggerAdmission,
  extractProviderRetryAfterMs,
  pauseAutomatedTriggers,
  recordEpisodeCardPosted,
  recordProviderFailure,
  resetProviderOverloadCircuit,
  sanitizeProviderOverloadCircuitState,
  type ProviderOverloadCircuitState,
} from '../src/services/provider-overload-circuit.js';

function roundTrip(state: ProviderOverloadCircuitState): ProviderOverloadCircuitState | undefined {
  return sanitizeProviderOverloadCircuitState(JSON.parse(JSON.stringify(state)));
}

describe('clock skew hardening in recordProviderFailure', () => {
  it('preserves firstFailedAt <= lastFailedAt and retains manualPause across NTP backwards clock skew', () => {
    let state = createInitialProviderOverloadCircuitState();
    state = pauseAutomatedTriggers(state, 'ou_operator_1', 90_000, 'maintenance hold');

    const f1 = recordProviderFailure(state, { errorCode: '529' }, 100_000);
    expect(f1.classified).toBe(true);
    expect(f1.state.firstFailedAt).toBe(100_000);
    expect(f1.state.lastFailedAt).toBe(100_000);
    state = recordEpisodeCardPosted(f1.state, 'om_card_1', 100_100, f1.cardDecision.cardGeneration!);

    // NTP step pulls system clock backwards by 5 seconds before the 2nd same-family failure.
    const f2 = recordProviderFailure(state, { errorCode: '503' }, 95_000);
    expect(f2.classified).toBe(true);
    expect(f2.state.consecutiveCount).toBe(2);
    expect(f2.state.firstFailedAt).toBe(95_000);
    expect(f2.state.lastFailedAt).toBe(95_000);
    expect(f2.state.firstFailedAt! <= f2.state.lastFailedAt!).toBe(true);

    // Persisted JSON round-trip must succeed and preserve manualPause & generation high-water.
    const restored = roundTrip(f2.state);
    expect(restored).toEqual(f2.state);
    expect(restored?.manualPause).toEqual({
      paused: true,
      actorOpenId: 'ou_operator_1',
      pausedAt: 90_000,
      reason: 'maintenance hold',
    });
    expect(restored?.cardGeneration).toBe(1);
  });

  it('falls back to prev.lastFailedAt on NaN/negative/non-finite now without regressing to 0', () => {
    const f1 = recordProviderFailure(
      createInitialProviderOverloadCircuitState(),
      { errorCode: '529' },
      500_000,
    );
    const settled = recordEpisodeCardPosted(f1.state, 'om_card_1', 500_100, f1.cardDecision.cardGeneration!);

    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -10]) {
      const f2 = recordProviderFailure(settled, { errorCode: '503' }, badNow);
      expect(f2.classified).toBe(true);
      expect(f2.state.firstFailedAt).toBe(500_000);
      expect(f2.state.lastFailedAt).toBe(500_000);
      expect(roundTrip(f2.state)).toEqual(f2.state);
    }
  });

  it('clamps active open cooldownUntil to maxCooldownMs when backwards clock skew occurs during open failure', () => {
    const t0 = 10_000_000;
    const tripped = recordProviderFailure(
      createInitialProviderOverloadCircuitState(),
      { errorCode: '529' },
      t0,
      { tripThreshold: 1 },
    );
    expect(tripped.state.status).toBe('open');
    expect(tripped.state.cooldownUntil).toBe(t0 + DEFAULT_BASE_COOLDOWN_MS);

    // Clock jumps backwards by 2 hours; remaining cooldown would exceed 30m maxCooldownMs.
    const skewedNow = t0 - 2 * 60 * 60_000;
    const f2 = recordProviderFailure(tripped.state, { errorCode: '503' }, skewedNow, { tripThreshold: 1 });
    expect(f2.state.status).toBe('open');
    expect(f2.state.openCount).toBe(1);
    expect(f2.state.cooldownUntil).toBe(skewedNow + DEFAULT_MAX_COOLDOWN_MS);
    expect(roundTrip(f2.state)).toEqual(f2.state);
  });
});

describe('pending card post self-healing under clock skew & corrupt timestamps', () => {
  it('self-heals when pendingCardAt is missing or non-finite instead of deadlocking in coalesce_pending', () => {
    const base = recordProviderFailure(
      createInitialProviderOverloadCircuitState(),
      { errorCode: '529' },
      10_000,
    ).state;

    for (const corruptPendingAt of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const corruptState: ProviderOverloadCircuitState = {
        ...base,
        pendingCardAt: corruptPendingAt,
      };
      const healed = recordProviderFailure(corruptState, { errorCode: '503' }, 11_000);
      expect(healed.classified).toBe(true);
      expect(healed.cardDecision).toMatchObject({
        action: 'post_new',
        cardGeneration: 2,
        suppressMention: true,
      });
      expect(healed.state.episodeCardEverPosted).toBe(true);
      expect(healed.state.pendingCardGeneration).toBe(2);
      expect(healed.state.pendingCardAt).toBe(11_000);
      expect(roundTrip(healed.state)).toEqual(healed.state);
    }
  });

  it('self-heals pending post when system clock moves backwards (now < pendingCardAt)', () => {
    const f1 = recordProviderFailure(
      createInitialProviderOverloadCircuitState(),
      { errorCode: '529' },
      100_000,
    );
    expect(f1.cardDecision).toMatchObject({
      action: 'post_new',
      cardGeneration: 1,
      suppressMention: false,
    });

    // Clock steps back by 1 hour before the next same-family failure arrives.
    const skewedNow = 40_000;
    const f2 = recordProviderFailure(f1.state, { errorCode: '503' }, skewedNow);
    expect(f2.classified).toBe(true);
    expect(f2.cardDecision).toMatchObject({
      action: 'post_new',
      cardGeneration: 2,
      suppressMention: true,
    });
    expect(f2.state.episodeCardEverPosted).toBe(true);
    expect(f2.state.pendingCardGeneration).toBe(2);
    expect(f2.state.pendingCardAt).toBe(skewedNow);
    expect(roundTrip(f2.state)).toEqual(f2.state);
  });

  it('aligns cardGeneration with live pendingGeneration and never regresses high-water on receipt', () => {
    const partialInMemory: ProviderOverloadCircuitState = {
      version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
      status: 'closed',
      family: 'overload',
      consecutiveCount: 1,
      openCount: 0,
      firstFailedAt: 10_000,
      lastFailedAt: 10_000,
      pendingCardGeneration: 3,
      pendingCardAt: 10_000,
    };

    const coalesced = recordProviderFailure(partialInMemory, { errorCode: '503' }, 15_000);
    expect(coalesced.cardDecision.action).toBe('coalesce_pending');
    expect(coalesced.state.cardGeneration).toBe(3);
    expect(coalesced.state.pendingCardGeneration).toBe(3);
    expect(roundTrip(coalesced.state)).toEqual(coalesced.state);

    // Even if an in-memory state carried a higher cardGeneration than the settling pending generation,
    // recordEpisodeCardPosted preserves the high-water mark.
    const highWaterState: ProviderOverloadCircuitState = {
      ...coalesced.state,
      cardGeneration: 7,
      pendingCardGeneration: 3,
    };
    const settled = recordEpisodeCardPosted(highWaterState, 'om_settled', 16_000, 3);
    expect(settled.cardMessageId).toBe('om_settled');
    expect(settled.cardGeneration).toBe(7);
  });
});

describe('clock skew hardening in evaluateAutomatedTriggerAdmission', () => {
  it('immediately admits a fresh half-open probe when clock skews backwards before halfOpenProbeStartedAt', () => {
    const t0 = 1_700_000_000_000;
    const tripped = recordProviderFailure(
      createInitialProviderOverloadCircuitState(),
      { errorCode: '529' },
      t0,
      { tripThreshold: 1 },
    ).state;

    const probeStart = t0 + DEFAULT_BASE_COOLDOWN_MS;
    const probe1 = evaluateAutomatedTriggerAdmission(tripped, probeStart);
    expect(probe1.decision).toBe('allow_half_open_probe');
    expect(probe1.state.halfOpenProbeStartedAt).toBe(probeStart);

    // Normal monotonic check inside probe timeout still blocks.
    const normalBlock = evaluateAutomatedTriggerAdmission(probe1.state, probeStart + 10_000);
    expect(normalBlock.decision).toBe('block_probe_in_flight');
    expect(normalBlock.retryAfterMs).toBe(DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS - 10_000);

    // Backwards clock skew (now < halfOpenProbeStartedAt) must NOT deadlock for skew + 5m.
    const skewedNow = probeStart - 3_600_000;
    const recovered = evaluateAutomatedTriggerAdmission(probe1.state, skewedNow);
    expect(recovered.decision).toBe('allow_half_open_probe');
    expect(recovered.allowed).toBe(true);
    expect(recovered.state.status).toBe('half_open');
    expect(recovered.state.halfOpenProbeInFlight).toBe(true);
    expect(recovered.state.halfOpenProbeStartedAt).toBe(skewedNow);
    expect(roundTrip(recovered.state)).toEqual(recovered.state);

    // Immediately after recovery, concurrent trigger is blocked relative to the new skewed timestamp.
    const blockedAfter = evaluateAutomatedTriggerAdmission(recovered.state, skewedNow + 1_000);
    expect(blockedAfter.decision).toBe('block_probe_in_flight');
    expect(blockedAfter.retryAfterMs).toBe(DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS - 1_000);
  });

  it('re-anchors open cooldownUntil to maxCooldownMs when backwards clock skew stretches remaining cooldown', () => {
    const t0 = 1_700_000_000_000;
    const tripped = recordProviderFailure(
      createInitialProviderOverloadCircuitState(),
      { errorCode: '529' },
      t0,
      { tripThreshold: 1 },
    ).state;

    // Normal monotonic check leaves state reference and deadline unchanged.
    const normalBlock = evaluateAutomatedTriggerAdmission(tripped, t0 + 10_000);
    expect(normalBlock.decision).toBe('block_cooldown');
    expect(normalBlock.retryAfterMs).toBe(DEFAULT_BASE_COOLDOWN_MS - 10_000);
    expect(normalBlock.state).toBe(tripped);

    // Clock steps backwards by 4 hours -> remaining cooldown is clamped to default 30m cap.
    const skewedNow = t0 - 4 * 60 * 60_000;
    const clampedDefault = evaluateAutomatedTriggerAdmission(tripped, skewedNow);
    expect(clampedDefault.decision).toBe('block_cooldown');
    expect(clampedDefault.allowed).toBe(false);
    expect(clampedDefault.retryAfterMs).toBe(DEFAULT_MAX_COOLDOWN_MS);
    expect(clampedDefault.state.cooldownUntil).toBe(skewedNow + DEFAULT_MAX_COOLDOWN_MS);
    expect(roundTrip(clampedDefault.state)).toEqual(clampedDefault.state);

    // Custom maxCooldownMs option is respected when re-anchoring.
    const clampedCustom = evaluateAutomatedTriggerAdmission(tripped, skewedNow, { maxCooldownMs: 120_000 });
    expect(clampedCustom.decision).toBe('block_cooldown');
    expect(clampedCustom.retryAfterMs).toBe(120_000);
    expect(clampedCustom.state.cooldownUntil).toBe(skewedNow + 120_000);
  });
});

describe('state invariant closure across pause, NaN cooldown, and sanitizer', () => {
  it('preserves manualPause across restart when pausing a valid half_open state without cooldownUntil', () => {
    // Sanitizer explicitly accepts half_open states without cooldownUntil.
    const validHalfOpenNoCooldown: ProviderOverloadCircuitState = {
      version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
      status: 'half_open',
      family: 'overload',
      consecutiveCount: 3,
      openCount: 1,
      firstFailedAt: 1_000,
      lastFailedAt: 3_000,
      halfOpenProbeInFlight: true,
      halfOpenProbeStartedAt: 63_000,
    };
    expect(roundTrip(validHalfOpenNoCooldown)).toEqual(validHalfOpenNoCooldown);

    const paused = pauseAutomatedTriggers(validHalfOpenNoCooldown, 'ou_admin_9', 70_000, 'operator hold');
    expect(paused.status).toBe('open');
    expect(paused.cooldownUntil).toBe(70_000);
    expect(paused.halfOpenProbeInFlight).toBeUndefined();
    expect(paused.halfOpenProbeStartedAt).toBeUndefined();
    expect(paused.manualPause).toEqual({
      paused: true,
      actorOpenId: 'ou_admin_9',
      pausedAt: 70_000,
      reason: 'operator hold',
    });

    // Must survive daemon restart sanitization with manualPause intact.
    const restored = roundTrip(paused);
    expect(restored).toEqual(paused);
    expect(evaluateAutomatedTriggerAdmission(restored, 999_999).decision).toBe('block_manual_pause');
  });

  it('safely degrades corrupt half_open/open states missing family or openCount on pauseAutomatedTriggers', () => {
    const corruptHalfOpenNoFamily: ProviderOverloadCircuitState = {
      version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
      status: 'half_open',
      consecutiveCount: 0,
      openCount: 1,
      halfOpenProbeInFlight: true,
      halfOpenProbeStartedAt: 50_000,
    };
    const paused1 = pauseAutomatedTriggers(corruptHalfOpenNoFamily, 'ou_admin_1', 60_000, 'emergency pause');
    expect(paused1.status).toBe('closed');
    expect(paused1.openCount).toBe(0);
    expect(paused1.cooldownUntil).toBeUndefined();
    expect(roundTrip(paused1)).toEqual(paused1);

    const corruptHalfOpenZeroOpen: ProviderOverloadCircuitState = {
      version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
      status: 'half_open',
      family: 'quota',
      consecutiveCount: 2,
      openCount: 0,
      firstFailedAt: 1_000,
      lastFailedAt: 2_000,
      cooldownUntil: 62_000,
      halfOpenProbeInFlight: true,
      halfOpenProbeStartedAt: 62_000,
    };
    const paused2 = pauseAutomatedTriggers(corruptHalfOpenZeroOpen, 'ou_admin_2', 70_000);
    expect(paused2.status).toBe('closed');
    expect(paused2.openCount).toBe(0);
    expect(paused2.cooldownUntil).toBeUndefined();
    expect(roundTrip(paused2)).toEqual(paused2);
  });

  it('recovers from non-finite cooldownUntil in open state instead of propagating NaN and bypassing breaker', () => {
    const corruptOpen: ProviderOverloadCircuitState = {
      version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
      status: 'open',
      family: 'overload',
      consecutiveCount: 3,
      openCount: 1,
      firstFailedAt: 1_000,
      lastFailedAt: 3_000,
      cooldownUntil: Number.NaN,
    };

    const res = recordProviderFailure(corruptOpen, { errorCode: '529' }, 10_000);
    expect(res.classified).toBe(true);
    expect(res.state.status).toBe('open');
    expect(res.state.openCount).toBe(2);
    expect(Number.isFinite(res.state.cooldownUntil)).toBe(true);
    expect(res.state.cooldownUntil).toBe(10_000 + 120_000);
    expect(roundTrip(res.state)).toEqual(res.state);

    // Admission must block during the recovered cooldown instead of bypassing on NaN.
    const admission = evaluateAutomatedTriggerAdmission(res.state, 20_000);
    expect(admission.decision).toBe('block_cooldown');
    expect(admission.allowed).toBe(false);
    expect(admission.retryAfterMs).toBe(110_000);
  });

  it('rejects inconsistent closed/zero-streak payloads while preserving valid post-reset metadata in sanitizer', () => {
    const invalidPayloads: unknown[] = [
      // Closed state with stray openCount > 0
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 1,
      },
      {
        version: 1,
        status: 'closed',
        family: 'overload',
        consecutiveCount: 1,
        openCount: 2,
        firstFailedAt: 1_000,
        lastFailedAt: 1_000,
      },
      // Zero consecutiveCount with orphaned episode timestamps / card ids / pending fields
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        cardMessageId: 'om_orphan',
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        cardPostedAt: 1_000,
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        cardGeneration: 2,
        pendingCardGeneration: 2,
        pendingCardAt: 1_000,
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        firstFailedAt: 1_000,
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        lastFailedAt: 1_000,
      },
      // pendingCardGeneration must be >= 1
      {
        version: 1,
        status: 'closed',
        family: 'overload',
        consecutiveCount: 1,
        openCount: 0,
        cardGeneration: 0,
        pendingCardGeneration: 0,
        pendingCardAt: 1_000,
      },
    ];

    for (const payload of invalidPayloads) {
      expect(sanitizeProviderOverloadCircuitState(payload), JSON.stringify(payload)).toBeUndefined();
    }

    // Valid post-reset state with retained cardGeneration high-water and manualPause still round-trips.
    let s = recordProviderFailure(createInitialProviderOverloadCircuitState(), { errorCode: '529' }, 1_000).state;
    s = pauseAutomatedTriggers(s, 'ou_admin', 2_000, 'hold');
    const afterSuccess = resetProviderOverloadCircuit(s, 'turn_succeeded', 3_000);
    expect(afterSuccess.consecutiveCount).toBe(0);
    expect(afterSuccess.cardGeneration).toBe(1);
    expect(afterSuccess.manualPause?.paused).toBe(true);
    expect(roundTrip(afterSuccess)).toEqual(afterSuccess);
  });
});

describe('numeric overflow & unbounded input hardening', () => {
  it('saturates consecutiveCount, openCount, and cardGeneration at Number.MAX_SAFE_INTEGER', () => {
    const maxSafe = Number.MAX_SAFE_INTEGER;
    const atBoundary: ProviderOverloadCircuitState = {
      version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
      status: 'half_open',
      family: 'overload',
      consecutiveCount: maxSafe,
      openCount: maxSafe,
      firstFailedAt: 1_000,
      lastFailedAt: 2_000,
      cooldownUntil: 62_000,
      cardGeneration: maxSafe,
      halfOpenProbeInFlight: true,
      halfOpenProbeStartedAt: 62_000,
    };

    const res = recordProviderFailure(atBoundary, { errorCode: '529' }, 70_000);
    expect(res.classified).toBe(true);
    expect(Number.isSafeInteger(res.state.consecutiveCount)).toBe(true);
    expect(Number.isSafeInteger(res.state.openCount)).toBe(true);
    expect(Number.isSafeInteger(res.state.cardGeneration)).toBe(true);
    expect(Number.isSafeInteger(res.state.pendingCardGeneration)).toBe(true);
    expect(res.state.consecutiveCount).toBe(maxSafe);
    expect(res.state.openCount).toBe(maxSafe);
    expect(res.state.cardGeneration).toBe(maxSafe);
    expect(res.cardDecision.action).toBe('post_new');
    expect(res.cardDecision.cardGeneration).toBe(maxSafe);

    // Persisted round-trip must succeed at MAX_SAFE_INTEGER.
    expect(roundTrip(res.state)).toEqual(res.state);

    // Receipt and cancel must still work at MAX_SAFE_INTEGER.
    const settled = recordEpisodeCardPosted(res.state, 'om_max_gen', 70_100, res.cardDecision.cardGeneration!);
    expect(settled.cardMessageId).toBe('om_max_gen');
    expect(settled.pendingCardGeneration).toBeUndefined();
    expect(roundTrip(settled)).toEqual(settled);

    const cancelled = cancelPendingCardPost(res.state, res.cardDecision.cardGeneration!, 'failed');
    expect(cancelled.pendingCardGeneration).toBeUndefined();
    expect(roundTrip(cancelled)).toEqual(cancelled);
  });

  it('clamps finite Retry-After values whose unit scaling overflows +Infinity instead of dropping them', () => {
    expect(extractProviderRetryAfterMs({ retryAfterSeconds: 1e306 })).toBe(DEFAULT_MAX_COOLDOWN_MS);
    expect(extractProviderRetryAfterMs({ retryAfter: 1e306 })).toBe(DEFAULT_MAX_COOLDOWN_MS);
    expect(extractProviderRetryAfterMs({ retryAfter: '1e308' })).toBe(DEFAULT_MAX_COOLDOWN_MS);
    expect(extractProviderRetryAfterMs({ retryAfter: '1e308h' })).toBe(DEFAULT_MAX_COOLDOWN_MS);
    expect(extractProviderRetryAfterMs({ retryAfter: `1${'0'.repeat(306)}` })).toBe(DEFAULT_MAX_COOLDOWN_MS);
    expect(
      extractProviderRetryAfterMs({ reason: 'HTTP 429, Retry-After: 1e308', now: 1_000_000 }),
    ).toBe(DEFAULT_MAX_COOLDOWN_MS);
    expect(
      extractProviderRetryAfterMs({ retryAfterSeconds: 1e306, maxCooldownMs: 45_000 }),
    ).toBe(45_000);

    // Negative finite values still clamp to 0; explicit non-finite inputs remain ignored.
    expect(extractProviderRetryAfterMs({ retryAfterSeconds: -1e306 })).toBe(0);
    expect(extractProviderRetryAfterMs({ retryAfter: '-1e308' })).toBe(0);
    expect(extractProviderRetryAfterMs({ retryAfterSeconds: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(extractProviderRetryAfterMs({ retryAfter: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(extractProviderRetryAfterMs({ retryAfterMs: Number.NaN })).toBeUndefined();
  });

  it('bounds huge multi-megabyte retryAfter header strings cleanly', () => {
    const hugeGarbage = 'x'.repeat(2 * 1024 * 1024);
    expect(extractProviderRetryAfterMs({ retryAfter: hugeGarbage })).toBeUndefined();

    const paddedValid = `60${' '.repeat(2 * 1024 * 1024)}`;
    expect(extractProviderRetryAfterMs({ retryAfter: paddedValid })).toBe(60_000);
  });

  it('keeps cooldownUntil finite and safe under extreme option values and near-MAX_SAFE_INTEGER clocks', () => {
    const extremeOpts = {
      tripThreshold: 1,
      baseCooldownMs: Number.MAX_VALUE,
      maxCooldownMs: Number.MAX_VALUE,
      halfOpenProbeTimeoutMs: Number.MAX_VALUE,
      cardPostPendingTimeoutMs: Number.MAX_VALUE,
    };
    const r1 = recordProviderFailure(
      createInitialProviderOverloadCircuitState(),
      { errorCode: '529' },
      1_700_000_000_000,
      extremeOpts,
    );
    expect(r1.state.status).toBe('open');
    expect(Number.isFinite(r1.state.cooldownUntil)).toBe(true);
    expect(r1.state.cooldownUntil!).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    expect(roundTrip(r1.state)).toEqual(r1.state);

    // Clock right near Number.MAX_SAFE_INTEGER must also not overflow safe integer bounds.
    const nearMaxNow = Number.MAX_SAFE_INTEGER - 1_000;
    const r2 = recordProviderFailure(
      createInitialProviderOverloadCircuitState(),
      { errorCode: '529' },
      nearMaxNow,
      { tripThreshold: 1 },
    );
    expect(r2.state.cooldownUntil).toBe(Number.MAX_SAFE_INTEGER);
    expect(Number.isSafeInteger(r2.state.cooldownUntil)).toBe(true);
    expect(roundTrip(r2.state)).toEqual(r2.state);
  });
});
