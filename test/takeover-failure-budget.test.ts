import { describe, expect, it } from 'vitest';
import {
  TAKEOVER_PRE_READY_FAILURE_LIMIT,
  TAKEOVER_PRE_READY_FAILURE_WINDOW_MS,
  createTakeoverFailureBudget,
} from '../src/core/takeover-failure-budget.js';

describe('takeover failure budget', () => {
  it('exhausts after consecutive pre-ready failures and resets on success or quiet window expiry', () => {
    let clock = 10_000;
    const budget = createTakeoverFailureBudget(() => clock);

    for (let i = 0; i < TAKEOVER_PRE_READY_FAILURE_LIMIT - 1; i++) {
      budget.recordFailure('key-1');
      expect(budget.exhausted('key-1')).toBeUndefined();
    }
    budget.recordFailure('key-1');
    expect(budget.exhausted('key-1')).toBe(TAKEOVER_PRE_READY_FAILURE_LIMIT);

    // Unrelated key is unaffected.
    expect(budget.exhausted('key-2')).toBeUndefined();

    // Success clears the failure counter immediately.
    budget.recordSuccess('key-1');
    expect(budget.exhausted('key-1')).toBeUndefined();

    // Window expiry also clears exhaustion.
    for (let i = 0; i < TAKEOVER_PRE_READY_FAILURE_LIMIT; i++) budget.recordFailure('key-1');
    expect(budget.exhausted('key-1')).toBe(TAKEOVER_PRE_READY_FAILURE_LIMIT);
    clock += TAKEOVER_PRE_READY_FAILURE_WINDOW_MS + 1;
    expect(budget.exhausted('key-1')).toBeUndefined();
  });
});
