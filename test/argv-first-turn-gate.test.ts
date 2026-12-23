import { describe, expect, it } from 'vitest';
import { decideArgvFirstTurnGate, effectiveArgvStartDeadlineMs } from '../src/core/argv-first-turn-gate.js';

// Exact CI counterexample (run 48549929948 / session b2aa222b), expressed in
// the gate's clock:
//   t=0      spawn opencode --prompt
//   t=2.4s   durable store confirmation misses (cold start) -> chain armed
//   t=6.8s   first composer quiescence idle -> OLD code accepted it
//            (prompt_ready + premature working->idle seed)
//   t=44s    chain warned submit_unconfirmed despite active PTY
const SPAWN = 1_000_000;
const GRACE = 90_000;

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    needsWorkingSeed: true,
    busyArm: false,
    evidenceSeen: false,
    nowMs: SPAWN + 6_800,
    graceDeadlineMs: SPAWN + GRACE,
    piStructuredBridge: false,
    ...overrides,
  };
}

describe('decideArgvFirstTurnGate — OpenCode durable argv cold start', () => {
  it('holds the first idle while the store has no user row (the t=6.8s false idle)', () => {
    const decision = decideArgvFirstTurnGate(baseInput({
      durableSubmission: { state: 'absent' },
      quietMs: 1_000,
      durableQuietFailOpenMs: 90_000,
    }));
    expect(decision).toEqual({ hold: true });
  });

  it('keeps holding across the 20s/40s recheck window while PTY output is fresh', () => {
    for (const elapsed of [2_400, 22_400, 42_400, 89_999]) {
      const decision = decideArgvFirstTurnGate(baseInput({
        nowMs: SPAWN + elapsed,
        graceDeadlineMs: SPAWN + GRACE,
        durableSubmission: { state: 'absent' },
        // Spinner/plugin output keeps the watermark recent.
        quietMs: 500,
        durableQuietFailOpenMs: 90_000,
      }));
      expect(decision).toEqual({ hold: true });
    }
  });

  it('releases and latches the moment the user row is recorded (prompt consumed)', () => {
    const decision = decideArgvFirstTurnGate(baseInput({
      durableSubmission: { state: 'recorded' },
    }));
    expect(decision).toEqual({ hold: false, latchEvidence: true });
  });

  it('fails open after the fixed grace when the CLI went fully quiet with no row', () => {
    const decision = decideArgvFirstTurnGate(baseInput({
      nowMs: SPAWN + GRACE + 1_000,
      durableSubmission: { state: 'absent' },
      quietMs: 120_000,
      durableQuietFailOpenMs: 90_000,
    }));
    expect(decision).toEqual({ hold: false, latchEvidence: false });
  });

  it('slides the bound forward on recent PTY progress even past the fixed grace', () => {
    // Fixed grace elapsed, but output arrived 10s ago (< quiet bound): still
    // bootstrapping, hold.
    const decision = decideArgvFirstTurnGate(baseInput({
      nowMs: SPAWN + GRACE + 10_000,
      durableSubmission: { state: 'absent' },
      quietMs: 10_000,
      durableQuietFailOpenMs: 90_000,
    }));
    expect(decision).toEqual({ hold: true });
  });

  it('treats an unreadable store as no record and still bounds the hold', () => {
    const within = decideArgvFirstTurnGate(baseInput({
      durableSubmission: { state: 'unreadable' },
      quietMs: 0,
      durableQuietFailOpenMs: 90_000,
    }));
    expect(within.hold).toBe(true);
    const expired = decideArgvFirstTurnGate(baseInput({
      nowMs: SPAWN + GRACE + 1,
      durableSubmission: { state: 'unreadable' },
      quietMs: 120_000,
      durableQuietFailOpenMs: 90_000,
    }));
    expect(expired).toEqual({ hold: false, latchEvidence: false });
  });
});

describe('decideArgvFirstTurnGate — preserved non-durable tiers', () => {
  it('does not gate a non-argv spawn', () => {
    expect(decideArgvFirstTurnGate(baseInput({ needsWorkingSeed: false }))).toEqual({
      hold: false, latchEvidence: false,
    });
  });

  it('defers to the Grok busy arm', () => {
    expect(decideArgvFirstTurnGate(baseInput({ busyArm: true }))).toEqual({
      hold: false, latchEvidence: false,
    });
  });

  it('releases once evidence is latched', () => {
    expect(decideArgvFirstTurnGate(baseInput({ evidenceSeen: true }))).toEqual({
      hold: false, latchEvidence: false,
    });
  });

  it('keeps the Pi fixed-grace behavior without a durable probe', () => {
    const early = decideArgvFirstTurnGate(baseInput({ piStructuredBridge: true }));
    expect(early).toEqual({ hold: true });
    const late = decideArgvFirstTurnGate(baseInput({
      nowMs: SPAWN + GRACE + 1,
      piStructuredBridge: true,
    }));
    expect(late).toEqual({ hold: false, latchEvidence: false });
  });

  it('leaves an unknown non-Pi adapter on its historical first idle', () => {
    expect(decideArgvFirstTurnGate(baseInput())).toEqual({ hold: false, latchEvidence: false });
  });

  it('hidden schedule evidence records/latches and expires on the fixed grace', () => {
    const recorded = decideArgvFirstTurnGate(baseInput({ hiddenSubmission: { state: 'recorded' } }));
    expect(recorded).toEqual({ hold: false, latchEvidence: true });
    const waiting = decideArgvFirstTurnGate(baseInput({ hiddenSubmission: { state: 'absent' } }));
    expect(waiting).toEqual({ hold: true });
    const expired = decideArgvFirstTurnGate(baseInput({
      nowMs: SPAWN + GRACE + 1,
      hiddenSubmission: { state: 'absent' },
    }));
    expect(expired).toEqual({ hold: false, latchEvidence: false });
  });
});

describe('effectiveArgvStartDeadlineMs', () => {
  const fixed = SPAWN + GRACE;
  it('returns the fixed deadline for non-store-backed spawns', () => {
    expect(effectiveArgvStartDeadlineMs({
      fixedDeadlineMs: fixed, lastPtyOutputAtMs: SPAWN + 5_000, nowMs: SPAWN + 10_000,
      quietFailOpenMs: 90_000, durableStoreBacked: false,
    })).toBe(fixed);
  });

  it('slides forward with recent output for durable spawns', () => {
    const lastOut = SPAWN + 80_000;
    expect(effectiveArgvStartDeadlineMs({
      fixedDeadlineMs: fixed, lastPtyOutputAtMs: lastOut, nowMs: SPAWN + 85_000,
      quietFailOpenMs: 90_000, durableStoreBacked: true,
    })).toBe(lastOut + 90_000);
  });

  it('does not slide once the quiet bound elapsed', () => {
    const lastOut = SPAWN + 1_000;
    expect(effectiveArgvStartDeadlineMs({
      fixedDeadlineMs: fixed, lastPtyOutputAtMs: lastOut, nowMs: SPAWN + 100_000,
      quietFailOpenMs: 90_000, durableStoreBacked: true,
    })).toBe(fixed);
  });

  it('ignores a zero output watermark', () => {
    expect(effectiveArgvStartDeadlineMs({
      fixedDeadlineMs: fixed, lastPtyOutputAtMs: 0, nowMs: SPAWN + 10_000,
      quietFailOpenMs: 90_000, durableStoreBacked: true,
    })).toBe(fixed);
  });
});
