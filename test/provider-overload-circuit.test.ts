import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BASE_COOLDOWN_MS,
  DEFAULT_CARD_POST_PENDING_TIMEOUT_MS,
  DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS,
  DEFAULT_MAX_COOLDOWN_MS,
  DEFAULT_TRIP_THRESHOLD,
  MAX_TRIGGER_SUMMARY_CHARS,
  PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
  cancelPendingCardPost,
  classifyProviderFailureFamily,
  createInitialProviderOverloadCircuitState,
  evaluateAutomatedTriggerAdmission,
  extractProviderRetryAfterMs,
  markEpisodeCardUneditable,
  pauseAutomatedTriggers,
  recordEpisodeCardPosted,
  recordProviderFailure,
  resetProviderOverloadCircuit,
  resumeAutomatedTriggers,
  sanitizeProviderOverloadCircuitState,
  type ProviderCircuitResetReason,
} from '../src/services/provider-overload-circuit.js';

describe('classifyProviderFailureFamily', () => {
  it('classifies upstream overload & capacity codes and statuses as overload', () => {
    const overloadCases = [
      { errorCode: '529' },
      { errorCode: '503' },
      { errorCode: 'http_529' },
      { errorCode: 'http_503' },
      { errorCode: 'provider_server_error' },
      { errorCode: 'overloaded_error' },
      { errorCode: 'overloaded' },
      { errorCode: 'server_overloaded' },
      { errorCode: 'service_unavailable' },
      { errorCode: 'codex_capacity_exceeded' },
      { errorCode: 'codex_upstream_error' },
      { errorCode: 'capacity_exceeded' },
      { httpStatus: 529 },
      { httpStatus: 503 },
      { reason: 'API Error: 529 Overloaded' },
      { reason: 'API Error: 503 no eligible upstream account is currently available' },
      { reason: '503 Service Unavailable: upstream temporarily unavailable' },
      // Generic phrases need the caller's trusted provider origin.
      { reason: 'upstream temporarily unavailable', origin: 'provider' },
      { reason: 'upstream stream error: service unavailable', origin: 'provider' },
      { reason: 'Model is currently at capacity; please retry later' },
    ];
    for (const input of overloadCases) {
      expect(classifyProviderFailureFamily(input), JSON.stringify(input)).toBe('overload');
    }
  });

  it('classifies upstream quota & rate-limit codes and statuses as quota', () => {
    const quotaCases = [
      { errorCode: '429' },
      { errorCode: 'http_429' },
      { errorCode: 'provider_rate_limited' },
      { errorCode: 'codex_rate_limited' },
      { errorCode: 'rate_limit_exceeded' },
      { errorCode: 'rate_limit_error' },
      { errorCode: 'anthropic_rate_limit_error' },
      { errorCode: 'quota_exhausted' },
      { errorCode: 'insufficient_quota' },
      { errorCode: 'usage_limited' },
      { httpStatus: 429 },
      { reason: 'HTTP 429 Too Many Requests' },
      { reason: 'rate limit exceeded for organization', origin: 'provider' },
      { reason: 'Insufficient quota remaining for this billing period' },
      // Generic reason phrase classifies with a trusted provider origin.
      { reason: 'provider rate limited by gateway', origin: 'provider' },
    ];
    for (const input of quotaCases) {
      expect(classifyProviderFailureFamily(input), JSON.stringify(input)).toBe('quota');
    }
  });

  it('returns null for non-provider, local, auth, validation, and user-abort errors', () => {
    const ignoredCases = [
      {},
      { errorCode: 'cli_exit' },
      { errorCode: 'invalid_request' },
      { errorCode: 'provider_invalid_request' },
      { errorCode: 'provider_image_too_small' },
      { errorCode: 'provider_authentication_failed' },
      { errorCode: 'provider_permission_denied' },
      { errorCode: 'codex_auth_failed' },
      { errorCode: 'codex_invalid_request' },
      { errorCode: '401' },
      { errorCode: '403' },
      { httpStatus: 400 },
      { httpStatus: 401 },
      { httpStatus: 403 },
      { errorCode: 'pi_turn_aborted' },
      { errorCode: 'omp_turn_aborted' },
      { errorCode: 'rpc_turn_aborted' },
      { errorCode: 'codex_turn_aborted:user_interrupt' },
      { errorCode: 'traex_turn_aborted:interrupted_by_user_unsafe' },
      { errorCode: 'user_interrupted' },
      { errorCode: 'provider_cancelled' },
      { errorCode: 'write_input_threw' },
      { errorCode: 'terminal_bridge_unavailable' },
      { errorCode: 'recovery_outcome_unverified' },
      { errorCode: 'bridge_rate_limited' },
      { errorCode: 'turn_reply_rate_limited' },
      { errorCode: 'session_tool_rate_limited' },
      // Excluded code must NOT fall through to free-text reason scanning
      { errorCode: 'cli_exit', reason: 'user output happened to say 503 Service Unavailable' },
      { errorCode: 'provider_authentication_failed', reason: '429 rate limit mentioned in doc link' },
      { httpStatus: 401, reason: '529 Overloaded' },
      { httpStatus: 403, reason: 'quota exhausted' },
      // Generic HTTP reason phrases are shared with local/IM/auth/disk services;
      // without a trusted provider origin they must stay null.
      { reason: 'terminal bridge temporarily unavailable' },
      { reason: 'Feishu API temporarily unavailable, please retry later' },
      { reason: 'Feishu API is temporarily unavailable or rate-limited. Please try again later.' },
      { reason: 'a local plugin service is temporarily unavailable' },
      // Real local auth / IM / disk wording that shares generic HTTP phrases.
      { reason: 'bytedcli authorization service unavailable (status)' },
      { reason: 'bytedcli authorization service unavailable (provider not ready); retry after the service recovers' },
      { reason: 'Meego authorization service unavailable; retry shortly.' },
      { reason: 'Feishu API service unavailable' },
      { reason: 'Feishu API error: service unavailable' },
      { reason: 'Feishu API rate limit exceeded' },
      { reason: 'Feishu group history is temporarily unavailable or rate limited.' },
      { reason: 'disk quota exhausted' },
      { reason: 'rate limit exceeded for organization' },
      // Explicit local provenance skips free-text scanning even for provider words.
      { reason: 'upstream provider overloaded', origin: 'local' },
      { reason: 'HTTP 503 service unavailable', origin: 'local' },
    ];
    for (const input of ignoredCases) {
      expect(classifyProviderFailureFamily(input), JSON.stringify(input)).toBeNull();
    }
    expect(classifyProviderFailureFamily(null)).toBeNull();
    expect(classifyProviderFailureFamily(undefined)).toBeNull();
  });
});

describe('extractProviderRetryAfterMs', () => {
  const baseNow = Date.parse('2026-11-13T11:00:00Z');

  it('parses numeric ms, seconds, HTTP Retry-After headers, epoch hints, and diagnostic text', () => {
    expect(extractProviderRetryAfterMs({ retryAfterMs: 45_000 })).toBe(45_000);
    expect(extractProviderRetryAfterMs({ retryAfterSeconds: 90 })).toBe(90_000);
    expect(extractProviderRetryAfterMs({ retryAfter: 120 })).toBe(120_000);
    expect(extractProviderRetryAfterMs({ retryAfter: '75' })).toBe(75_000);
    expect(extractProviderRetryAfterMs({ retryAfter: '2m' })).toBe(120_000);
    expect(extractProviderRetryAfterMs({ retryAfter: '500ms' })).toBe(500);
    expect(
      extractProviderRetryAfterMs({
        retryAfter: 'Fri, 13 Nov 2026 11:03:00 GMT',
        now: baseNow,
      }),
    ).toBe(180_000);
    expect(
      extractProviderRetryAfterMs({
        providerRetryAtMs: baseNow + 150_000,
        now: baseNow,
      }),
    ).toBe(150_000);
    expect(
      extractProviderRetryAfterMs({
        reason: 'API Error: 503 expected to be available at 2026-11-13T11:10:16Z.',
        now: baseNow,
      }),
    ).toBe(616_000);
    expect(
      extractProviderRetryAfterMs({
        reason: 'HTTP 429: please try again in 3 minutes',
        now: baseNow,
      }),
    ).toBe(180_000);
    expect(
      extractProviderRetryAfterMs({
        reason: 'HTTP 429, Retry-After: 95',
        now: baseNow,
      }),
    ).toBe(95_000);
  });

  it('clamps to [0, maxCooldownMs] and ignores non-finite values', () => {
    expect(extractProviderRetryAfterMs({ retryAfterMs: -5_000 })).toBe(0);
    expect(extractProviderRetryAfterMs({ retryAfterMs: DEFAULT_MAX_COOLDOWN_MS + 999_999 })).toBe(
      DEFAULT_MAX_COOLDOWN_MS,
    );
    expect(extractProviderRetryAfterMs({ retryAfterSeconds: 86_400 })).toBe(DEFAULT_MAX_COOLDOWN_MS);
    expect(extractProviderRetryAfterMs({ retryAfter: '86400' })).toBe(DEFAULT_MAX_COOLDOWN_MS);
    expect(extractProviderRetryAfterMs({ reason: 'HTTP 429, Retry-After: 86400', now: baseNow })).toBe(
      DEFAULT_MAX_COOLDOWN_MS,
    );
    expect(extractProviderRetryAfterMs({ retryAfterMs: 120_000, maxCooldownMs: 30_000 })).toBe(30_000);
    expect(extractProviderRetryAfterMs({ providerRetryAtMs: baseNow - 60_000, now: baseNow })).toBe(0);
    expect(extractProviderRetryAfterMs({ retryAfterMs: Number.NaN })).toBeUndefined();
    expect(extractProviderRetryAfterMs({ retryAfterMs: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(extractProviderRetryAfterMs({ retryAfterSeconds: Number.NEGATIVE_INFINITY })).toBeUndefined();
    expect(extractProviderRetryAfterMs({ reason: 'try again in a moment', now: baseNow })).toBeUndefined();
    expect(extractProviderRetryAfterMs(null)).toBeUndefined();
  });

  it('takes the latest of multiple Retry-After hints and clamps the large one', () => {
    const now = Date.parse('2026-11-13T11:00:00Z');
    // The shared parser drops the 24h hint (>6h window) but keeps 60s; the
    // raw-header fallback must still contribute 86400s, which clamps to 30m.
    expect(
      extractProviderRetryAfterMs({ reason: 'HTTP 429, Retry-After: 60; Retry-After: 86400', now }),
    ).toBe(DEFAULT_MAX_COOLDOWN_MS);
    // A small structured hint must not shadow a larger diagnostic hint.
    expect(
      extractProviderRetryAfterMs({ retryAfter: 60, reason: 'Retry-After: 86400', now }),
    ).toBe(DEFAULT_MAX_COOLDOWN_MS);
    // When every hint is small, the largest wins.
    expect(
      extractProviderRetryAfterMs({ reason: 'Retry-After: 30; Retry-After: 120', now }),
    ).toBe(120_000);
  });

  it('clamps a far-future HTTP-date Retry-After found in reason text to the cap', () => {
    const now = Date.parse('2026-11-13T11:00:00Z');
    // 9 hours out: the shared parser drops it (>6h window), but the raw date
    // scan must still contribute it so the cap (30m) applies, not "no hint".
    expect(
      extractProviderRetryAfterMs({
        reason: 'HTTP 429, Retry-After: Fri, 13 Nov 2026 20:00:00 GMT',
        now,
      }),
    ).toBe(DEFAULT_MAX_COOLDOWN_MS);
    // A near date still yields its real delay.
    expect(
      extractProviderRetryAfterMs({
        reason: 'Retry-After: Fri, 13 Nov 2026 11:03:00 GMT',
        now,
      }),
    ).toBe(180_000);
  });
});

describe('ProviderOverloadCircuit lifecycle', () => {
  it('stays closed for failures 1 & 2, trips at 3 with 60s cooldown, enforces single half-open probe, and applies exponential backoff capped at 30m', () => {
    expect(DEFAULT_TRIP_THRESHOLD).toBe(3);
    expect(DEFAULT_BASE_COOLDOWN_MS).toBe(60_000);
    expect(DEFAULT_MAX_COOLDOWN_MS).toBe(30 * 60_000);
    expect(DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS).toBe(5 * 60_000);

    let now = 1_000_000;
    let state = createInitialProviderOverloadCircuitState();

    // Clean state admits triggers
    const initialAdmit = evaluateAutomatedTriggerAdmission(state, now);
    expect(initialAdmit.decision).toBe('allow');
    expect(initialAdmit.allowed).toBe(true);

    // Failure 1 -> closed, post new card with mention enabled
    const r1 = recordProviderFailure(
      state,
      { errorCode: 'provider_server_error', httpStatus: 529, triggerSummary: 'cron:nightly-check' },
      now,
    );
    expect(r1.classified).toBe(true);
    expect(r1.family).toBe('overload');
    expect(r1.newlyTripped).toBe(false);
    expect(r1.state.status).toBe('closed');
    expect(r1.state.consecutiveCount).toBe(1);
    expect(r1.state.firstFailedAt).toBe(now);
    expect(r1.state.lastFailedAt).toBe(now);
    expect(r1.cardDecision).toEqual({
      action: 'post_new',
      cardGeneration: 1,
      suppressMention: false,
      consecutiveCount: 1,
      family: 'overload',
      paused: false,
    });
    state = recordEpisodeCardPosted(r1.state, 'om_episode_1', now + 100, r1.cardDecision.cardGeneration!);
    expect(evaluateAutomatedTriggerAdmission(state, now + 200).decision).toBe('allow');

    // Failure 2 (same family) -> still closed, updates card in place without @ mention
    now += 10_000;
    const r2 = recordProviderFailure(state, { errorCode: '503' }, now);
    expect(r2.classified).toBe(true);
    expect(r2.newlyTripped).toBe(false);
    expect(r2.state.status).toBe('closed');
    expect(r2.state.consecutiveCount).toBe(2);
    expect(r2.state.firstFailedAt).toBe(1_000_000);
    expect(r2.state.lastFailedAt).toBe(now);
    expect(r2.cardDecision).toEqual({
      action: 'update_in_place',
      cardMessageId: 'om_episode_1',
      suppressMention: true,
      consecutiveCount: 2,
      family: 'overload',
      paused: false,
    });
    state = r2.state;
    expect(evaluateAutomatedTriggerAdmission(state, now + 500).decision).toBe('allow');

    // Failure 3 -> trips open with 60s cooldown
    now += 10_000;
    const r3 = recordProviderFailure(state, { errorCode: 'overloaded_error' }, now);
    expect(r3.classified).toBe(true);
    expect(r3.newlyTripped).toBe(true);
    expect(r3.state.status).toBe('open');
    expect(r3.state.consecutiveCount).toBe(3);
    expect(r3.state.openCount).toBe(1);
    expect(r3.state.cooldownUntil).toBe(now + 60_000);
    expect(r3.cardDecision).toEqual({
      action: 'update_in_place',
      cardMessageId: 'om_episode_1',
      suppressMention: true,
      consecutiveCount: 3,
      family: 'overload',
      cooldownUntil: now + 60_000,
      paused: false,
    });
    state = r3.state;

    // Blocked during cooldown
    const blocked1 = evaluateAutomatedTriggerAdmission(state, now + 15_000);
    expect(blocked1.decision).toBe('block_cooldown');
    expect(blocked1.allowed).toBe(false);
    expect(blocked1.retryAfterMs).toBe(45_000);

    // Still blocked 1ms before cooldown ends
    const blockedEdge = evaluateAutomatedTriggerAdmission(state, now + 59_999);
    expect(blockedEdge.decision).toBe('block_cooldown');
    expect(blockedEdge.retryAfterMs).toBe(1);

    // At exactly 60s -> ONE half-open probe admitted
    now += 60_000;
    const probe1 = evaluateAutomatedTriggerAdmission(state, now);
    expect(probe1.decision).toBe('allow_half_open_probe');
    expect(probe1.allowed).toBe(true);
    expect(probe1.state.status).toBe('half_open');
    expect(probe1.state.halfOpenProbeInFlight).toBe(true);
    expect(probe1.state.halfOpenProbeStartedAt).toBe(now);
    state = probe1.state;

    // Concurrent 2nd trigger is blocked while probe is in flight (anti-thundering-herd)
    const concurrent = evaluateAutomatedTriggerAdmission(state, now + 1_000);
    expect(concurrent.decision).toBe('block_probe_in_flight');
    expect(concurrent.allowed).toBe(false);
    expect(concurrent.retryAfterMs).toBe(DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS - 1_000);

    // Verify exponential backoff sequence across repeated probe failures: 120s -> 240s -> 480s -> 960s -> 1800s -> 1800s
    const expectedBackoffs = [120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000];
    for (let idx = 0; idx < expectedBackoffs.length; idx += 1) {
      const expectedDelay = expectedBackoffs[idx]!;
      now += 2_000;
      const failRes = recordProviderFailure(state, { errorCode: 'provider_server_error' }, now);
      expect(failRes.classified).toBe(true);
      expect(failRes.newlyTripped).toBe(false);
      expect(failRes.state.status).toBe('open');
      expect(failRes.state.openCount).toBe(idx + 2);
      expect(failRes.state.halfOpenProbeInFlight).toBeUndefined();
      expect(failRes.state.halfOpenProbeStartedAt).toBeUndefined();
      expect(failRes.state.cooldownUntil).toBe(now + expectedDelay);
      state = failRes.state;

      // Advance past cooldown and admit next probe
      now += expectedDelay;
      const nextProbe = evaluateAutomatedTriggerAdmission(state, now);
      expect(nextProbe.decision).toBe('allow_half_open_probe');
      state = nextProbe.state;
    }
  });

  it('honors provider retryAfterMs when larger than exponential backoff and caps at maxCooldownMs', () => {
    let now = 2_000_000;
    let state = createInitialProviderOverloadCircuitState();

    state = recordProviderFailure(state, { errorCode: 'provider_rate_limited' }, now).state;
    state = recordProviderFailure(state, { errorCode: 'provider_rate_limited' }, now + 1_000).state;

    // Failure 3 with Retry-After: 5 minutes (> 60s base backoff) -> honors 5m
    now += 2_000;
    const r3 = recordProviderFailure(
      state,
      { errorCode: 'provider_rate_limited', retryAfterSeconds: 300 },
      now,
    );
    expect(r3.newlyTripped).toBe(true);
    expect(r3.state.cooldownUntil).toBe(now + 300_000);

    // Advance to probe, then fail with huge Retry-After: 2 hours -> capped at 30m
    now += 300_000;
    const probe = evaluateAutomatedTriggerAdmission(r3.state, now);
    expect(probe.decision).toBe('allow_half_open_probe');

    const r4 = recordProviderFailure(
      probe.state,
      { errorCode: 'codex_rate_limited', retryAfterMs: 2 * 60 * 60_000 },
      now + 1_000,
    );
    expect(r4.state.cooldownUntil).toBe(now + 1_000 + DEFAULT_MAX_COOLDOWN_MS);

    // Advance to next probe, then fail with small Retry-After: 10s -> exponential backoff (240s) wins
    now = r4.state.cooldownUntil!;
    const probe2 = evaluateAutomatedTriggerAdmission(r4.state, now);
    const r5 = recordProviderFailure(
      probe2.state,
      { errorCode: 'provider_rate_limited', retryAfterSeconds: 10 },
      now + 500,
    );
    expect(r5.state.openCount).toBe(3);
    expect(r5.state.cooldownUntil).toBe(now + 500 + 240_000);
  });

  it('recovers cleanly when a half-open probe hangs past halfOpenProbeTimeoutMs', () => {
    const t0 = 5_000_000;
    let state = createInitialProviderOverloadCircuitState();
    state = recordProviderFailure(state, { errorCode: '529' }, t0, { tripThreshold: 1 }).state;

    // Admit probe at t0 + 60s
    const probe1 = evaluateAutomatedTriggerAdmission(state, t0 + 60_000);
    expect(probe1.decision).toBe('allow_half_open_probe');
    state = probe1.state;

    // Still blocked 1ms before timeout
    const stillBlocked = evaluateAutomatedTriggerAdmission(
      state,
      t0 + 60_000 + DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS - 1,
    );
    expect(stillBlocked.decision).toBe('block_probe_in_flight');

    // Exactly at timeout -> admits a fresh probe and refreshes halfOpenProbeStartedAt
    const timeoutAt = t0 + 60_000 + DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS;
    const probe2 = evaluateAutomatedTriggerAdmission(state, timeoutAt);
    expect(probe2.decision).toBe('allow_half_open_probe');
    expect(probe2.state.halfOpenProbeInFlight).toBe(true);
    expect(probe2.state.halfOpenProbeStartedAt).toBe(timeoutAt);

    // Subsequent trigger immediately after fresh probe is blocked again
    const blockedAfterRefresh = evaluateAutomatedTriggerAdmission(probe2.state, timeoutAt + 100);
    expect(blockedAfterRefresh.decision).toBe('block_probe_in_flight');
  });

  it('does not inflate openCount when already-in-flight same-family failure arrives during active cooldown', () => {
    const t0 = 1_000_000;
    let state = createInitialProviderOverloadCircuitState();
    state = recordProviderFailure(state, { errorCode: '503' }, t0, { tripThreshold: 2 }).state;
    const tripped = recordProviderFailure(state, { errorCode: '503' }, t0 + 1_000, { tripThreshold: 2 });
    expect(tripped.state.openCount).toBe(1);
    expect(tripped.state.cooldownUntil).toBe(t0 + 61_000);

    // Concurrent in-flight failure 2s later keeps openCount=1 and does not shorten cooldown
    const concurrentFail = recordProviderFailure(tripped.state, { errorCode: '503' }, t0 + 3_000, {
      tripThreshold: 2,
    });
    expect(concurrentFail.newlyTripped).toBe(false);
    expect(concurrentFail.state.openCount).toBe(1);
    expect(concurrentFail.state.consecutiveCount).toBe(3);
    expect(concurrentFail.state.cooldownUntil).toBe(t0 + 61_000);

    // Another failure during active cooldown with larger retryAfter extends cooldown
    const extendedFail = recordProviderFailure(
      concurrentFail.state,
      { errorCode: '503', retryAfterSeconds: 180 },
      t0 + 5_000,
      { tripThreshold: 2 },
    );
    expect(extendedFail.state.openCount).toBe(1);
    expect(extendedFail.state.cooldownUntil).toBe(t0 + 5_000 + 180_000);
  });

  it('ignores non-provider failures completely without mutating streak or tripping breaker', () => {
    let state = createInitialProviderOverloadCircuitState();
    const r1 = recordProviderFailure(state, { errorCode: '529' }, 1_000);
    state = recordEpisodeCardPosted(r1.state, 'om_card_1', 1_100, r1.cardDecision.cardGeneration!);

    const ignored = recordProviderFailure(state, { errorCode: 'cli_exit' }, 2_000);
    expect(ignored.classified).toBe(false);
    expect(ignored.family).toBeNull();
    expect(ignored.newlyTripped).toBe(false);
    expect(ignored.cardDecision).toBeNull();
    expect(ignored.state).toBe(state);

    const ignoredAbort = recordProviderFailure(state, { errorCode: 'pi_turn_aborted' }, 3_000);
    expect(ignoredAbort.classified).toBe(false);
    expect(ignoredAbort.state).toBe(state);
  });
});

describe('failure-family switching & card coalescing', () => {
  it('starts a fresh episode card when switching family (overload <-> quota) without merging streaks', () => {
    let state = createInitialProviderOverloadCircuitState();

    // Two overload failures -> still closed
    const o1 = recordProviderFailure(state, { errorCode: '529' }, 10_000);
    state = recordEpisodeCardPosted(o1.state, 'om_overload_card', 10_100, o1.cardDecision.cardGeneration!);
    const o2 = recordProviderFailure(state, { errorCode: '503' }, 20_000);
    expect(o2.state.consecutiveCount).toBe(2);
    expect(o2.cardDecision).toMatchObject({
      action: 'update_in_place',
      cardMessageId: 'om_overload_card',
      suppressMention: true,
    });
    state = o2.state;

    // Switch to quota -> resets streak to 1, posts fresh card with mention enabled, does NOT trip at 3
    const q1 = recordProviderFailure(state, { errorCode: 'provider_rate_limited' }, 30_000);
    expect(q1.classified).toBe(true);
    expect(q1.family).toBe('quota');
    expect(q1.newlyTripped).toBe(false);
    expect(q1.state.status).toBe('closed');
    expect(q1.state.consecutiveCount).toBe(1);
    expect(q1.state.firstFailedAt).toBe(30_000);
    expect(q1.state.cardMessageId).toBeUndefined();
    expect(q1.cardDecision).toEqual({
      action: 'post_new',
      cardGeneration: 2,
      suppressMention: false,
      consecutiveCount: 1,
      family: 'quota',
      paused: false,
    });
    state = recordEpisodeCardPosted(q1.state, 'om_quota_card', 30_100, q1.cardDecision.cardGeneration!);

    // Second & third quota failures coalesce into om_quota_card and trip on the 3rd
    const q2 = recordProviderFailure(state, { errorCode: '429' }, 40_000);
    expect(q2.cardDecision).toMatchObject({
      action: 'update_in_place',
      cardMessageId: 'om_quota_card',
      suppressMention: true,
      consecutiveCount: 2,
    });
    const q3 = recordProviderFailure(q2.state, { errorCode: 'codex_rate_limited' }, 50_000);
    expect(q3.newlyTripped).toBe(true);
    expect(q3.state.status).toBe('open');
    expect(q3.cardDecision).toMatchObject({
      action: 'update_in_place',
      cardMessageId: 'om_quota_card',
      suppressMention: true,
      consecutiveCount: 3,
      cooldownUntil: 50_000 + DEFAULT_BASE_COOLDOWN_MS,
    });
  });

  it('suppresses @-mentions on fallback replacement card after an episode card becomes uneditable/withdrawn', () => {
    let state = createInitialProviderOverloadCircuitState();

    // Failure 1 -> post_new with mention
    const f1 = recordProviderFailure(state, { errorCode: 'provider_server_error' }, 1_000);
    expect(f1.cardDecision).toMatchObject({ action: 'post_new', suppressMention: false });
    state = recordEpisodeCardPosted(f1.state, 'om_card_v1', 1_100, f1.cardDecision.cardGeneration!);

    // Failure 2 -> update_in_place with suppressMention: true
    const f2 = recordProviderFailure(state, { errorCode: 'provider_server_error' }, 2_000);
    expect(f2.cardDecision).toMatchObject({
      action: 'update_in_place',
      cardMessageId: 'om_card_v1',
      suppressMention: true,
    });
    state = f2.state;

    // Wrong card ID is ignored (no-op)
    expect(markEpisodeCardUneditable(state, 'om_other_card')).toBe(state);

    // Matching card ID marked uneditable (e.g. withdrawn or expired in Feishu)
    state = markEpisodeCardUneditable(state, 'om_card_v1');
    expect(state.cardMessageId).toBeUndefined();
    expect(state.episodeCardEverPosted).toBe(true);

    // Failure 3 (same family) -> posts replacement card with suppressMention: true!
    const f3 = recordProviderFailure(state, { errorCode: '529' }, 3_000);
    expect(f3.cardDecision).toEqual({
      action: 'post_new',
      cardGeneration: 2,
      suppressMention: true,
      consecutiveCount: 3,
      family: 'overload',
      cooldownUntil: 3_000 + DEFAULT_BASE_COOLDOWN_MS,
      paused: false,
    });

    // After recording replacement card, failure 4 updates replacement in place
    state = recordEpisodeCardPosted(f3.state, 'om_card_v2', 3_100, f3.cardDecision.cardGeneration!);
    const f4 = recordProviderFailure(state, { errorCode: '529' }, 4_000);
    expect(f4.cardDecision).toMatchObject({
      action: 'update_in_place',
      cardMessageId: 'om_card_v2',
      suppressMention: true,
      consecutiveCount: 4,
    });
  });

  it('keeps recordEpisodeCardPosted as a safe no-op when there is no active episode', () => {
    const clean = createInitialProviderOverloadCircuitState();
    expect(recordEpisodeCardPosted(clean, 'om_orphan', 1_000, 1)).toBe(clean);
  });

  it('sanitizes control characters and bounds triggerSummary', () => {
    const dirty = `\u0000\u001b[31mcron:\tjob\r\n${'x'.repeat(MAX_TRIGGER_SUMMARY_CHARS + 50)}\u007f`;
    const res = recordProviderFailure(
      undefined,
      { errorCode: ' 529\n', triggerSummary: dirty },
      10_000,
    );
    expect(res.classified).toBe(true);
    expect(res.state.lastErrorCode).toBe('529');
    expect(res.state.lastTriggerSummary).toBeDefined();
    expect(res.state.lastTriggerSummary!.length).toBeLessThanOrEqual(MAX_TRIGGER_SUMMARY_CHARS);
    expect(/[\u0000-\u001f\u007f]/.test(res.state.lastTriggerSummary!)).toBe(false);
  });
});

describe('card post generation & in-flight coalescing', () => {
  it('coalesces a same-episode failure while the first card POST is still in flight (no second card / @)', () => {
    let state = createInitialProviderOverloadCircuitState();

    const f1 = recordProviderFailure(state, { errorCode: '529' }, 1_000);
    expect(f1.cardDecision).toMatchObject({ action: 'post_new', cardGeneration: 1, suppressMention: false });
    state = f1.state;
    expect(state.pendingCardGeneration).toBe(1);

    // Second failure arrives before the first POST receipt.
    const f2 = recordProviderFailure(state, { errorCode: '503' }, 2_000);
    expect(f2.cardDecision.action).toBe('coalesce_pending');
    expect(f2.cardDecision.suppressMention).toBe(true);
    expect(f2.cardDecision.cardGeneration).toBe(1);
    expect(f2.cardDecision.cardMessageId).toBeUndefined();
    // The pending generation is not bumped by a coalesced failure.
    expect(f2.state.pendingCardGeneration).toBe(1);
    expect(f2.state.cardGeneration).toBe(1);

    // A third failure while still pending also coalesces.
    const f3 = recordProviderFailure(f2.state, { errorCode: 'overloaded_error' }, 3_000);
    expect(f3.cardDecision.action).toBe('coalesce_pending');
    expect(f3.state.consecutiveCount).toBe(3);

    // The correct receipt settles the pending post; later failures update in place.
    state = recordEpisodeCardPosted(f3.state, 'om_card_v1', 3_100, 1);
    expect(state.cardMessageId).toBe('om_card_v1');
    expect(state.pendingCardGeneration).toBeUndefined();
    const f4 = recordProviderFailure(state, { errorCode: '529' }, 4_000);
    expect(f4.cardDecision).toMatchObject({ action: 'update_in_place', cardMessageId: 'om_card_v1' });
  });

  it('rejects a receipt whose generation does not match the pending post', () => {
    const f1 = recordProviderFailure(createInitialProviderOverloadCircuitState(), { errorCode: '529' }, 1_000);
    const wrong = recordEpisodeCardPosted(f1.state, 'om_card_wrong', 1_100, 999);
    expect(wrong).toBe(f1.state);
    expect(wrong.cardMessageId).toBeUndefined();
    // Correct generation accepts.
    const ok = recordEpisodeCardPosted(f1.state, 'om_card_ok', 1_100, 1);
    expect(ok.cardMessageId).toBe('om_card_ok');
  });

  it('fences a stale receipt from the old family after a family switch', () => {
    let state = createInitialProviderOverloadCircuitState();
    const o1 = recordProviderFailure(state, { errorCode: '529' }, 1_000);
    state = o1.state; // overload post gen 1 in flight

    // Switch to quota before the overload receipt lands -> new episode gen 2.
    const q1 = recordProviderFailure(state, { errorCode: '429' }, 2_000);
    expect(q1.cardDecision).toMatchObject({ action: 'post_new', cardGeneration: 2, family: 'quota' });
    state = q1.state;

    // Late overload receipt (gen 1) must not attach the old card to quota state.
    const stale = recordEpisodeCardPosted(state, 'om_old_overload', 3_000, 1);
    expect(stale).toBe(state);
    expect(stale.cardMessageId).toBeUndefined();

    // The quota receipt (gen 2) settles; the next quota failure updates quota card.
    state = recordEpisodeCardPosted(state, 'om_quota', 3_100, 2);
    const q2 = recordProviderFailure(state, { errorCode: '429' }, 4_000);
    expect(q2.cardDecision).toMatchObject({ action: 'update_in_place', cardMessageId: 'om_quota' });
  });

  it('does not let an old-generation receipt overwrite a newer settled card', () => {
    let state = createInitialProviderOverloadCircuitState();
    const f1 = recordProviderFailure(state, { errorCode: '529' }, 1_000);
    state = recordEpisodeCardPosted(f1.state, 'om_v1', 1_100, 1);
    // Card becomes uneditable -> replacement post gen 2 settles as om_v2.
    state = markEpisodeCardUneditable(state, 'om_v1');
    const f3 = recordProviderFailure(state, { errorCode: '529' }, 2_000);
    expect(f3.cardDecision.cardGeneration).toBe(2);
    state = recordEpisodeCardPosted(f3.state, 'om_v2', 2_100, 2);
    // A delayed gen-1 receipt for om_v1 is rejected.
    const late = recordEpisodeCardPosted(state, 'om_v1', 2_200, 1);
    expect(late.cardMessageId).toBe('om_v2');
  });

  it('cancelPendingCardPost clears only the matching pending generation', () => {
    const f1 = recordProviderFailure(createInitialProviderOverloadCircuitState(), { errorCode: '529' }, 1_000);
    // A stale cancel for a different generation is a no-op.
    expect(cancelPendingCardPost(f1.state, 2)).toBe(f1.state);
    const cancelled = cancelPendingCardPost(f1.state, 1);
    expect(cancelled.pendingCardGeneration).toBeUndefined();
    // After cancel, the next failure posts a fresh card (new generation).
    const f2 = recordProviderFailure(cancelled, { errorCode: '503' }, 2_000);
    expect(f2.cardDecision).toMatchObject({ action: 'post_new', cardGeneration: 2 });
  });

  it('suppresses re-mention after an uncertain (timeout) cancel but not after a definite failure', () => {
    // Caller-side timeout / unknown outcome: the card may exist.
    const timedOut = recordProviderFailure(createInitialProviderOverloadCircuitState(), { errorCode: '529' }, 1_000);
    const cancelledUnknown = cancelPendingCardPost(timedOut.state, 1, 'unknown');
    expect(cancelledUnknown.pendingCardGeneration).toBeUndefined();
    expect(cancelledUnknown.episodeCardEverPosted).toBe(true);
    const replacement = recordProviderFailure(cancelledUnknown, { errorCode: '503' }, 2_000);
    expect(replacement.cardDecision.action).toBe('post_new');
    expect(replacement.cardDecision.suppressMention).toBe(true);

    // Definite publish failure (default outcome): no card was created, so the
    // next attempt is still the first alert and may mention.
    const failed = recordProviderFailure(createInitialProviderOverloadCircuitState(), { errorCode: '529' }, 1_000);
    const cancelledFailed = cancelPendingCardPost(failed.state, 1, 'failed');
    expect(cancelledFailed.episodeCardEverPosted).toBeUndefined();
    const retry = recordProviderFailure(cancelledFailed, { errorCode: '503' }, 2_000);
    expect(retry.cardDecision).toMatchObject({ action: 'post_new', suppressMention: false });
  });

  it('self-heals a pending post that exceeds the pending timeout and suppresses re-mention', () => {
    const f1 = recordProviderFailure(createInitialProviderOverloadCircuitState(), { errorCode: '529' }, 1_000);
    expect(f1.cardDecision.suppressMention).toBe(false);
    const fresh = recordProviderFailure(f1.state, { errorCode: '503' }, 1_000 + DEFAULT_CARD_POST_PENDING_TIMEOUT_MS - 1);
    expect(fresh.cardDecision.action).toBe('coalesce_pending');
    const afterTimeout = recordProviderFailure(
      f1.state,
      { errorCode: '503' },
      1_000 + DEFAULT_CARD_POST_PENDING_TIMEOUT_MS + 1,
    );
    expect(afterTimeout.cardDecision.action).toBe('post_new');
    expect(afterTimeout.cardDecision.cardGeneration).toBe(2);
    // The lost-response first post may exist, so the replacement must not @ again.
    expect(afterTimeout.cardDecision.suppressMention).toBe(true);
    expect(afterTimeout.state.episodeCardEverPosted).toBe(true);
  });

  it('keeps the generation high-water across reset so a pre-reset receipt is rejected', () => {
    let state = createInitialProviderOverloadCircuitState();
    const a = recordProviderFailure(state, { errorCode: '529' }, 1_000);
    expect(a.cardDecision.cardGeneration).toBe(1);
    state = a.state; // episode A post gen 1 still in flight
    state = resetProviderOverloadCircuit(state, 'human_reply', 2_000);
    expect(state.cardGeneration).toBe(1); // high-water retained
    // New episode B mints generation 2, never reuses 1.
    const b = recordProviderFailure(state, { errorCode: '429' }, 3_000);
    expect(b.cardDecision.cardGeneration).toBe(2);
    state = b.state;
    // Late episode-A receipt carrying generation 1 must not settle B.
    const stale = recordEpisodeCardPosted(state, 'om_old_episode', 4_000, 1);
    expect(stale).toBe(state);
    expect(stale.cardMessageId).toBeUndefined();
    // B's post is still live, so another failure coalesces (never targets the old card).
    const coalesced = recordProviderFailure(stale, { errorCode: '429' }, 5_000);
    expect(coalesced.cardDecision.action).toBe('coalesce_pending');
    expect(coalesced.cardDecision.cardMessageId).toBeUndefined();
    // B's own generation 2 receipt settles correctly.
    const settled = recordEpisodeCardPosted(state, 'om_episode_b', 4_100, 2);
    expect(settled.cardMessageId).toBe('om_episode_b');
    const afterSettle = recordProviderFailure(settled, { errorCode: '429' }, 6_000);
    expect(afterSettle.cardDecision).toMatchObject({ action: 'update_in_place', cardMessageId: 'om_episode_b' });
  });

  it('does not revive a withdrawn card from a duplicate same-generation receipt', () => {
    let state = createInitialProviderOverloadCircuitState();
    const f1 = recordProviderFailure(state, { errorCode: '529' }, 1_000);
    state = recordEpisodeCardPosted(f1.state, 'om_withdrawn', 1_100, 1);
    state = markEpisodeCardUneditable(state, 'om_withdrawn');
    expect(state.cardMessageId).toBeUndefined();
    // Duplicate delivery of the original receipt after withdrawal.
    const revived = recordEpisodeCardPosted(state, 'om_withdrawn', 1_200, 1);
    expect(revived).toBe(state);
    expect(revived.cardMessageId).toBeUndefined();
    // The next failure posts a replacement rather than updating the dead card.
    const f2 = recordProviderFailure(revived, { errorCode: '529' }, 2_000);
    expect(f2.cardDecision.action).toBe('post_new');
    expect(f2.cardDecision.cardMessageId).toBeUndefined();
    expect(f2.cardDecision.suppressMention).toBe(true);
  });

  it('cancelPendingCardPost requires the matching generation and cannot clear a newer pending', () => {
    let state = createInitialProviderOverloadCircuitState();
    const o = recordProviderFailure(state, { errorCode: '529' }, 1_000);
    state = o.state; // overload pending gen 1
    const q = recordProviderFailure(state, { errorCode: '429' }, 2_000);
    expect(q.cardDecision.cardGeneration).toBe(2);
    state = q.state; // quota pending gen 2 supersedes
    // Stale gen-1 cancel must not touch gen-2 pending.
    expect(cancelPendingCardPost(state, 1)).toBe(state);
    // An omitted/undefined generation (old callback) must not clear it either.
    expect(cancelPendingCardPost(state, undefined as unknown as number)).toBe(state);
    expect(state.pendingCardGeneration).toBe(2);
    // The correct gen-2 cancel clears only gen 2.
    const cancelled = cancelPendingCardPost(state, 2);
    expect(cancelled.pendingCardGeneration).toBeUndefined();
  });
});

describe('manual pause, resume, and reset transitions', () => {
  it('blocks automated triggers indefinitely while manually paused and lifts cleanly on resume', () => {
    let state = createInitialProviderOverloadCircuitState();

    // Pause even from closed state
    state = pauseAutomatedTriggers(state, 'ou_owner_123', 10_000, 'Waiting for upstream outage to clear\n');
    expect(state.manualPause).toEqual({
      paused: true,
      actorOpenId: 'ou_owner_123',
      pausedAt: 10_000,
      reason: 'Waiting for upstream outage to clear',
    });

    // Blocked immediately and even 24 hours later
    expect(evaluateAutomatedTriggerAdmission(state, 10_001).decision).toBe('block_manual_pause');
    expect(evaluateAutomatedTriggerAdmission(state, 10_000 + 24 * 60 * 60_000).decision).toBe(
      'block_manual_pause',
    );

    // Failures while paused preserve manualPause and report paused: true on cardDecision
    const f1 = recordProviderFailure(state, { errorCode: '529' }, 20_000);
    expect(f1.cardDecision?.paused).toBe(true);
    expect(f1.state.manualPause?.paused).toBe(true);

    // Resume lifts pause AND resets circuit to closed
    const resumed = resumeAutomatedTriggers(f1.state, 30_000);
    expect(resumed.status).toBe('closed');
    expect(resumed.manualPause).toBeUndefined();
    expect(resumed.family).toBeUndefined();
    expect(resumed.consecutiveCount).toBe(0);
    expect(resumed.openCount).toBe(0);
    expect(resumed.lastResetReason).toBe('manual_resume');
    expect(resumed.lastResetAt).toBe(30_000);
    expect(evaluateAutomatedTriggerAdmission(resumed, 30_001).decision).toBe('allow');
  });

  it('clears episode/streak/cooldown/probe on every reset reason; only human actions lift manual pause', () => {
    const humanReasons: ProviderCircuitResetReason[] = ['human_reply', 'manual_retry', 'manual_resume'];
    for (const reason of humanReasons) {
      let state = createInitialProviderOverloadCircuitState();
      const first = recordProviderFailure(state, { errorCode: '529' }, 1_000, { tripThreshold: 1 });
      state = first.state;
      state = recordEpisodeCardPosted(state, 'om_card_1', 1_100, first.cardDecision.cardGeneration!);
      state = evaluateAutomatedTriggerAdmission(state, 1_000 + DEFAULT_BASE_COOLDOWN_MS).state;
      expect(state.status).toBe('half_open');
      state = pauseAutomatedTriggers(state, 'ou_admin_1', 70_000, 'operator pause');
      expect(state.manualPause?.paused).toBe(true);

      const cleared = resetProviderOverloadCircuit(state, reason, 80_000);
      expect(cleared).toEqual({
        version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        lastResetReason: reason,
        lastResetAt: 80_000,
        // Monotonic fencing high-water survives reset.
        cardGeneration: 1,
      });
      expect(evaluateAutomatedTriggerAdmission(cleared, 80_001).decision).toBe('allow');
    }

    // A stale in-flight automatic success must NOT lift an explicit pause.
    let state = createInitialProviderOverloadCircuitState();
    const first = recordProviderFailure(state, { errorCode: '529' }, 1_000, { tripThreshold: 1 });
    state = first.state;
    state = recordEpisodeCardPosted(state, 'om_card_1', 1_100, first.cardDecision.cardGeneration!);
    state = evaluateAutomatedTriggerAdmission(state, 1_000 + DEFAULT_BASE_COOLDOWN_MS).state;
    state = pauseAutomatedTriggers(state, 'ou_admin_1', 70_000, 'operator pause');
    const succeeded = resetProviderOverloadCircuit(state, 'turn_succeeded', 80_000);
    expect(succeeded.status).toBe('closed');
    expect(succeeded.consecutiveCount).toBe(0);
    expect(succeeded.manualPause?.paused).toBe(true);
    expect(succeeded.manualPause?.actorOpenId).toBe('ou_admin_1');
    expect(evaluateAutomatedTriggerAdmission(succeeded, 80_001).decision).toBe('block_manual_pause');
    // A later human reply lifts it.
    const lifted = resetProviderOverloadCircuit(succeeded, 'human_reply', 81_000);
    expect(lifted.manualPause).toBeUndefined();
    expect(evaluateAutomatedTriggerAdmission(lifted, 81_001).decision).toBe('allow');
  });
});

describe('sanitizeProviderOverloadCircuitState', () => {
  it('round-trips every valid state cleanly through JSON serialization', () => {
    const closed = createInitialProviderOverloadCircuitState();
    const f1 = recordProviderFailure(closed, { errorCode: '529', triggerSummary: 'cron:sync' }, 1_000).state;
    const withCard = recordEpisodeCardPosted(f1, 'om_card_1', 1_050, f1.cardGeneration!);
    const tripped = recordProviderFailure(
      recordProviderFailure(withCard, { errorCode: '503' }, 2_000).state,
      { errorCode: '529' },
      3_000,
    ).state;
    const halfOpen = evaluateAutomatedTriggerAdmission(tripped, 3_000 + DEFAULT_BASE_COOLDOWN_MS).state;
    const paused = pauseAutomatedTriggers(halfOpen, 'ou_user_1', 70_000, 'manual pause');
    const reset = resetProviderOverloadCircuit(paused, 'human_reply', 80_000);

    for (const state of [closed, f1, withCard, tripped, halfOpen, paused, reset]) {
      const roundTripped = sanitizeProviderOverloadCircuitState(JSON.parse(JSON.stringify(state)));
      expect(roundTripped).toEqual(state);
    }
  });

  it('fails closed (undefined) on corrupt, truncated, non-finite, negative, or unknown persisted JSON', () => {
    const corruptPayloads: unknown[] = [
      undefined,
      null,
      'corrupt',
      42,
      true,
      [],
      {},
      { version: 2, status: 'closed', consecutiveCount: 0, openCount: 0 },
      { version: 1, status: 'mystery', consecutiveCount: 0, openCount: 0 },
      // Unknown family
      { version: 1, status: 'closed', family: 'dns_error', consecutiveCount: 1, openCount: 0 },
      // Family / count mismatch
      { version: 1, status: 'closed', consecutiveCount: 2, openCount: 0 },
      { version: 1, status: 'closed', family: 'overload', consecutiveCount: 0, openCount: 0 },
      // Negative / non-integer / non-finite counts
      { version: 1, status: 'closed', consecutiveCount: -1, openCount: 0 },
      { version: 1, status: 'closed', consecutiveCount: 1.5, openCount: 0 },
      { version: 1, status: 'closed', consecutiveCount: Number.NaN, openCount: 0 },
      { version: 1, status: 'closed', consecutiveCount: 0, openCount: Number.POSITIVE_INFINITY },
      // Non-finite / negative / inverted timestamps
      {
        version: 1,
        status: 'open',
        family: 'overload',
        consecutiveCount: 3,
        openCount: 1,
        firstFailedAt: 1_000,
        lastFailedAt: 2_000,
        cooldownUntil: Number.NaN,
      },
      {
        version: 1,
        status: 'open',
        family: 'overload',
        consecutiveCount: 3,
        openCount: 1,
        firstFailedAt: 1_000,
        lastFailedAt: 2_000,
        cooldownUntil: Number.POSITIVE_INFINITY,
      },
      {
        version: 1,
        status: 'open',
        family: 'overload',
        consecutiveCount: 3,
        openCount: 1,
        firstFailedAt: -10,
        lastFailedAt: 2_000,
        cooldownUntil: 62_000,
      },
      {
        version: 1,
        status: 'open',
        family: 'overload',
        consecutiveCount: 3,
        openCount: 1,
        firstFailedAt: 5_000,
        lastFailedAt: 2_000, // lastFailedAt < firstFailedAt
        cooldownUntil: 62_000,
      },
      // Open without cooldownUntil or openCount < 1
      { version: 1, status: 'open', family: 'overload', consecutiveCount: 3, openCount: 1 },
      {
        version: 1,
        status: 'open',
        family: 'overload',
        consecutiveCount: 3,
        openCount: 0,
        cooldownUntil: 62_000,
      },
      // Half-open missing probe timestamp or flag
      {
        version: 1,
        status: 'half_open',
        family: 'quota',
        consecutiveCount: 3,
        openCount: 1,
        cooldownUntil: 60_000,
        halfOpenProbeInFlight: true,
      },
      {
        version: 1,
        status: 'half_open',
        family: 'quota',
        consecutiveCount: 3,
        openCount: 1,
        cooldownUntil: 60_000,
        halfOpenProbeStartedAt: 60_000,
      },
      // Closed with stray open/probe fields
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        cooldownUntil: 60_000,
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        halfOpenProbeInFlight: true,
      },
      // Corrupt manualPause
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        manualPause: { paused: false, pausedAt: 1_000 },
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        manualPause: { paused: true, pausedAt: -1 },
      },
      // Corrupt reset reason
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        lastResetReason: 'alien_reason',
      },
      // Generation / pending invariants
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        cardGeneration: -1,
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        pendingCardGeneration: 2,
        pendingCardAt: 1_000,
        cardGeneration: 1, // pending generation must equal cardGeneration
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        cardGeneration: 2,
        pendingCardGeneration: 2, // pending without timestamp
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 0,
        openCount: 0,
        pendingCardAt: 1_000, // timestamp without pending generation
      },
      {
        version: 1,
        status: 'closed',
        consecutiveCount: 1,
        openCount: 0,
        family: 'overload',
        cardMessageId: 'om_x',
        cardGeneration: 1,
        pendingCardGeneration: 1,
        pendingCardAt: 1_000, // settled id and in-flight pending are mutually exclusive
      },
    ];

    for (const payload of corruptPayloads) {
      expect(sanitizeProviderOverloadCircuitState(payload), JSON.stringify(payload)).toBeUndefined();
    }
  });
});
