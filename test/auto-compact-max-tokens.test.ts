import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AutoCompactCoordinator,
  evaluateAutoCompactFire,
  formatAutoCompactSkipLog,
  settleAutoCompactSafeComposerRefusal,
  type AutoCompactObservation,
} from '../src/core/auto-compact.js';
import {
  normalizeAutoCompactConfig,
  resolveAutoCompactPolicy,
} from '../src/services/auto-compact-policy.js';

describe('autoCompact config layers', () => {
  it('resolves each field from the bot layer first', () => {
    const resolved = resolveAutoCompactPolicy(
      { enabled: true, threshold: 75, maxTokens: 500_000 },
      { threshold: 60 },
    );
    expect(resolved).toEqual({ enabled: true, threshold: 60, maxTokens: 500_000 });
  });

  it('keeps a bot cap of 0 or null from falling back to the global cap', () => {
    for (const botMax of [0, null]) {
      const resolved = resolveAutoCompactPolicy(
        { enabled: true, threshold: 75, maxTokens: 500_000 },
        { maxTokens: botMax },
      );
      expect(resolved.maxTokens).toBeUndefined();
      expect(resolved.threshold).toBe(75);
    }
  });

  it('stays off when neither layer enables it', () => {
    expect(resolveAutoCompactPolicy(undefined, undefined)).toEqual({ enabled: false });
    expect(resolveAutoCompactPolicy({ threshold: 75, maxTokens: 100 }, undefined).enabled).toBe(false);
  });

  it('lets a bot enable it while the global layer stays off', () => {
    const resolved = resolveAutoCompactPolicy({ enabled: false }, { enabled: true, maxTokens: 100 });
    expect(resolved).toEqual({ enabled: true, maxTokens: 100 });
  });

  it('resolves notify from the bot layer first and leaves it out when no layer sets it', () => {
    expect(resolveAutoCompactPolicy({ enabled: true, notify: 'none' }, undefined).notify).toBe('none');
    expect(resolveAutoCompactPolicy({ enabled: true, notify: 'none' }, { notify: 'all' }).notify).toBe('all');
    expect(resolveAutoCompactPolicy({ enabled: true }, { threshold: 60 })).not.toHaveProperty('notify');
    expect(normalizeAutoCompactConfig({ notify: 'none' })).toEqual({ notify: 'none' });
    expect(() => normalizeAutoCompactConfig({ notify: 'compacted' })).toThrow(/all, none/);
    expect(() => normalizeAutoCompactConfig({ notify: false })).toThrow();
  });

  it('rejects bad values and unknown keys in the bot block', () => {
    expect(() => normalizeAutoCompactConfig({ maxTokens: -1 })).toThrow();
    expect(() => normalizeAutoCompactConfig({ maxTokens: 1.5 })).toThrow();
    expect(() => normalizeAutoCompactConfig({ maxTokens: Number.MAX_SAFE_INTEGER + 1 })).toThrow();
    expect(() => normalizeAutoCompactConfig({ threshold: 0 })).toThrow();
    expect(() => normalizeAutoCompactConfig({ threshold: 101 })).toThrow();
    expect(() => normalizeAutoCompactConfig({ enabled: 'yes' })).toThrow();
    expect(() => normalizeAutoCompactConfig({ maxTokens: 100, other: 1 })).toThrow();
  });

  it('keeps an explicit disable marker through normalization', () => {
    expect(normalizeAutoCompactConfig({ maxTokens: 0 })).toEqual({ maxTokens: 0 });
    expect(normalizeAutoCompactConfig({ maxTokens: null })).toEqual({ maxTokens: null });
    expect(normalizeAutoCompactConfig(null)).toBeUndefined();
    expect(normalizeAutoCompactConfig({ maxTokens: 250_000 })).toEqual({ maxTokens: 250_000 });
  });
});

describe('evaluateAutoCompactFire with an absolute token cap', () => {
  it('fires at exactly maxTokens even when the percent is below threshold', () => {
    const evaluation = evaluateAutoCompactFire({
      threshold: 75, percent: 10, maxTokens: 100_000, usedTokens: 100_000, eligible: true,
    });
    expect(evaluation.admitted).toBe(true);
    expect(evaluation.firedBy).toBe('maxTokens');
  });

  it('does not fire one token below the cap when the percent is below threshold', () => {
    const evaluation = evaluateAutoCompactFire({
      threshold: 75, percent: 10, maxTokens: 100_000, usedTokens: 99_999, eligible: true,
    });
    expect(evaluation.admitted).toBe(false);
    expect(evaluation.reason).toEqual({
      kind: 'percent_below_threshold', percent: 10, threshold: 75, usedTokens: 99_999, maxTokens: 100_000,
    });
  });

  it('ignores the cap when the token measurement is unavailable or not positive', () => {
    for (const usedTokens of [undefined, 0, -5, Number.NaN]) {
      const evaluation = evaluateAutoCompactFire({
        threshold: 75, percent: 80, maxTokens: 100_000, usedTokens, eligible: true,
      });
      expect(evaluation.admitted).toBe(true);
      expect(evaluation.firedBy).toBe('percent');
      const below = evaluateAutoCompactFire({
        threshold: 75, percent: 10, maxTokens: 100_000, usedTokens, eligible: true,
      });
      expect(below.admitted).toBe(false);
    }
  });

  it('fires on the cap alone when no percent threshold is set', () => {
    const evaluation = evaluateAutoCompactFire({
      threshold: undefined, percent: undefined, maxTokens: 100_000, usedTokens: 200_000, eligible: true,
    });
    expect(evaluation.admitted).toBe(true);
    expect(evaluation.firedBy).toBe('maxTokens');
  });

  it('keeps the old reason shape when no cap is configured', () => {
    const evaluation = evaluateAutoCompactFire({ threshold: 75, percent: 49, eligible: true });
    expect(evaluation.reason).toEqual({ kind: 'percent_below_threshold', percent: 49, threshold: 75 });
    const invalid = evaluateAutoCompactFire({ threshold: undefined, percent: 49, eligible: true });
    expect(invalid.reason).toEqual({ kind: 'threshold_invalid', threshold: undefined });
  });

  it('refuses to fire on the cap when the gate is closed', () => {
    const evaluation = evaluateAutoCompactFire({
      threshold: 75, percent: 10, maxTokens: 100_000, usedTokens: 100_000,
      eligible: false, blockers: ['pending_turns'],
    });
    expect(evaluation.admitted).toBe(false);
    expect(evaluation.reason).toEqual({ kind: 'blocked', blockers: ['pending_turns'] });
  });
});

function makeObservation(over: Partial<AutoCompactObservation> = {}): AutoCompactObservation & {
  trigger: ReturnType<typeof vi.fn>;
} {
  const trigger = vi.fn(() => true);
  return {
    sessionId: 's1', idle: true, threshold: 75,
    readThreshold: () => 75,
    readPercent: () => 10,
    readMaxTokens: () => 100_000,
    readUsedTokens: () => 50_000,
    eligible: () => true,
    trigger,
    ...over,
  };
}

describe('AutoCompactCoordinator with an absolute token cap', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('fires once the used tokens reach the cap at a low percent', () => {
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    const observation = makeObservation({ readUsedTokens: () => 100_000 });
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(observation.trigger).toHaveBeenCalledTimes(1);
    expect(observation.trigger).toHaveBeenCalledWith(75);
  });

  it('does not fire below the cap at a low percent', () => {
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    const observation = makeObservation();
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(observation.trigger).not.toHaveBeenCalled();
  });

  it('arms when the token read is unknown at entry and fires once it appears', () => {
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    let usedTokens: number | undefined;
    const observation = makeObservation({ readUsedTokens: () => usedTokens });
    coordinator.observe(observation);
    usedTokens = 120_000;
    vi.advanceTimersByTime(5_000);
    expect(observation.trigger).toHaveBeenCalledTimes(1);
  });

  it('keeps the cooldown after a cap-triggered dispatch', () => {
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    const observation = makeObservation({ readUsedTokens: () => 100_000 });
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(observation.trigger).toHaveBeenCalledTimes(1);
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(observation.trigger).toHaveBeenCalledTimes(1);
  });

  it('cancels a cap arm when the session gets busy', () => {
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    const observation = makeObservation({ readUsedTokens: () => 100_000 });
    coordinator.observe(observation);
    coordinator.observe({ ...observation, idle: false });
    vi.advanceTimersByTime(5_000);
    expect(observation.trigger).not.toHaveBeenCalled();
  });

  it('logs a below-cap skip with both measurements', () => {
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    const onSkip = vi.fn();
    let usedTokens: number | undefined;
    const observation = makeObservation({ onSkip, readUsedTokens: () => usedTokens });
    coordinator.observe(observation);
    usedTokens = 50_000;
    vi.advanceTimersByTime(5_000);
    expect(onSkip).toHaveBeenCalledTimes(1);
    const line = formatAutoCompactSkipLog(onSkip.mock.calls[0]![0]);
    expect(line).toContain('50000');
    expect(line).toContain('100000');
  });

  it('safe composer refusal still clears only the matching synthetic turn', () => {
    const state = { streamCardPending: true, streamCardPendingTurnId: 'auto-compact:abc' };
    expect(settleAutoCompactSafeComposerRefusal(state,
      { turnId: 'auto-compact:abc', status: 'failed', errorCode: 'safe_composer_required' })).toBe(true);
    expect(state.streamCardPending).toBe(false);
    const other = { streamCardPending: true, streamCardPendingTurnId: 'auto-compact:abc' };
    expect(settleAutoCompactSafeComposerRefusal(other,
      { turnId: 'auto-compact:other', status: 'failed', errorCode: 'safe_composer_required' })).toBe(true);
    expect(other.streamCardPending).toBe(true);
  });
});
