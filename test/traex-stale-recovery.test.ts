/**
 * TRAE stale-OSC recovery bounds (review 6315179903 P2-3 / test nit).
 *
 * The retry bound is measured from the LAST OSC report rather than a shared
 * episode start, so an overlapping/new working cycle resets it. The native-turn
 * attributed release itself is covered by the worker stale-check tests.
 */
import { describe, expect, it } from 'vitest';
import {
  TRAEX_STALE_RECOVERY_MAX_MS,
  traexStaleRecoveryWithinQuietWindow,
} from '../src/utils/stale-program-status.js';

describe('traexStaleRecoveryWithinQuietWindow', () => {
  it('keeps a successor at its own 109s quiet window armed', () => {
    expect(traexStaleRecoveryWithinQuietWindow(109_000)).toBe(true);
  });

  it('uses the exported ceiling relatively (no pinned literal snapshot)', () => {
    expect(traexStaleRecoveryWithinQuietWindow(TRAEX_STALE_RECOVERY_MAX_MS - 1)).toBe(true);
    expect(traexStaleRecoveryWithinQuietWindow(TRAEX_STALE_RECOVERY_MAX_MS)).toBe(false);
  });

  it('does not retry an unbounded/unknown quiet age', () => {
    expect(traexStaleRecoveryWithinQuietWindow(Number.POSITIVE_INFINITY)).toBe(false);
    expect(traexStaleRecoveryWithinQuietWindow(NaN)).toBe(false);
  });
});
