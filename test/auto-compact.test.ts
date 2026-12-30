import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  AUTO_COMPACT_RESTART_HOLD_MAX_MS,
  AutoCompactCoordinator,
  autoCompactBlockers,
  autoCompactBlockingBlockers,
  formatAutoCompactSkipLog,
  isAutoCompactEligible,
  isStaleTakeoverExitToken,
  isWorkerEmittedRestartBeginReason,
  isTransientAutoCompactBlocker,
  reconcileAutoCompactAwaySummaryDeferral,
  settleAutoCompactSafeComposerRefusal,
  shouldDeferAutoCompactForAwaySummary,
  supportsNativeAutoCompact,
  supportsNativeAutoCompactRuntime,
  type AutoCompactBlocker,
  type AutoCompactEligibilitySnapshot,
  type AutoCompactObservation,
  type AutoCompactSkipEvent,
} from '../src/core/auto-compact.js';
import { promptCacheKeepaliveRefusal } from '../src/core/prompt-cache-keepalive-gate.js';
import { readUnattendedComposerScreen } from '../src/core/unattended-composer-screen.js';
import type { ScreenRow } from '../src/utils/terminal-cells.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

/** A plain-text screen as cells: nothing dim, nothing inverse. */
function cellsOf(text: string): ScreenRow[] {
  return text.split('\n').map(line => Array.from(line).map(ch => ({ ch, dim: false, inverse: false })));
}
/** A long-lived renderer stub showing this screen. */
function rendererShowing(text: string) {
  return { viewportCells: vi.fn(() => cellsOf(text)), xterm: { cols: 160, rows: 50 } };
}

describe('AutoCompactCoordinator', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces an over-threshold idle session and rechecks before firing', () => {
    let percent = 76;
    let eligible = true;
    const trigger = vi.fn(() => true);
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    const observation = {
      sessionId: 's1', idle: true, threshold: 75,
      readThreshold: () => 75,
      readPercent: () => percent,
      eligible: () => eligible,
      trigger,
    };

    coordinator.observe(observation);
    vi.advanceTimersByTime(4_999);
    expect(trigger).not.toHaveBeenCalled();
    percent = 74;
    vi.advanceTimersByTime(1);
    expect(trigger).not.toHaveBeenCalled();

    percent = 80;
    coordinator.observe(observation);
    eligible = false;
    vi.advanceTimersByTime(5_000);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('waits out an away-summary window and fires after it settles', () => {
    let pending = true;
    const trigger = vi.fn(() => true);
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    const observation = {
      sessionId: 's1', idle: true, threshold: 75,
      readThreshold: () => 75, readPercent: () => 90,
      eligible: () => !pending, trigger,
    };
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(trigger).not.toHaveBeenCalled();
    pending = false;
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('re-arms threshold after a raced away-summary refusal once pending clears', () => {
    const state = { awaySummaryPending: false, autoCompactAwaySummaryDeferred: false };
    const trigger = vi.fn(() => true);
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    const observation = {
      sessionId: 's1', idle: true, threshold: 75,
      readThreshold: () => 75, readPercent: () => 90,
      eligible: () => !state.awaySummaryPending, trigger,
    };
    // The pending frame loses the race: the timer fires and the worker refuses.
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(trigger).toHaveBeenCalledTimes(1);
    state.awaySummaryPending = true;
    state.autoCompactAwaySummaryDeferred = true;
    reconcileAutoCompactAwaySummaryDeferral(state, coordinator, 's1');
    expect(state.autoCompactAwaySummaryDeferred).toBe(true);
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(trigger).toHaveBeenCalledTimes(1);

    // Recap settles: the false frame clears only this deferral and re-arms the
    // ordinary debounce instead of waiting for an external screen change.
    state.awaySummaryPending = false;
    reconcileAutoCompactAwaySummaryDeferral(state, coordinator, 's1');
    expect(state.autoCompactAwaySummaryDeferred).toBeUndefined();
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it('cancels on busy and applies a cooldown after dispatch', () => {
    const trigger = vi.fn(() => true);
    const coordinator = new AutoCompactCoordinator(1_000, 10_000, () => Date.now());
    const make = (idle: boolean, percent = 90) => ({
      sessionId: 's1', idle, threshold: 75,
      readThreshold: () => 75,
      readPercent: () => percent,
      eligible: () => true,
      trigger,
    });

    coordinator.observe(make(true));
    coordinator.observe(make(false));
    vi.advanceTimersByTime(1_000);
    expect(trigger).not.toHaveBeenCalled();

    coordinator.observe(make(true));
    vi.advanceTimersByTime(1_000);
    expect(trigger).toHaveBeenCalledTimes(1);

    coordinator.observe(make(false));
    coordinator.observe(make(true));
    vi.advanceTimersByTime(1_000);
    expect(trigger).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(9_000);
    coordinator.observe(make(true));
    vi.advanceTimersByTime(1_000);
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it('clears cooldown state after context falls below threshold', () => {
    const trigger = vi.fn(() => true);
    const coordinator = new AutoCompactCoordinator(1_000, 60_000, () => Date.now());
    const observe = (percent: number) => coordinator.observe({
      sessionId: 's1', idle: true, threshold: 75,
      readThreshold: () => 75,
      readPercent: () => percent,
      eligible: () => true,
      trigger,
    });

    observe(90);
    vi.advanceTimersByTime(1_000);
    observe(20);
    observe(90);
    vi.advanceTimersByTime(1_000);
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it('rechecks the live switch and threshold before firing', () => {
    let threshold: number | undefined = 75;
    const trigger = vi.fn(() => true);
    const coordinator = new AutoCompactCoordinator(1_000, 60_000, () => Date.now());
    const observation = {
      sessionId: 's1', idle: true, threshold: 75,
      readThreshold: () => threshold,
      readPercent: () => 80,
      eligible: () => true,
      trigger,
    };

    coordinator.observe(observation);
    threshold = undefined;
    vi.advanceTimersByTime(1_000);
    expect(trigger).not.toHaveBeenCalled();

    threshold = 75;
    coordinator.observe(observation);
    threshold = 85;
    vi.advanceTimersByTime(1_000);
    expect(trigger).not.toHaveBeenCalled();

    coordinator.observe({ ...observation, threshold: 85, readPercent: () => 90 });
    vi.advanceTimersByTime(1_000);
    expect(trigger).toHaveBeenCalledWith(85);
  });

  it.each(['readThreshold', 'readPercent', 'eligible', 'trigger'] as const)(
    'contains %s failures and leaves coordinator state self-consistent',
    (stage) => {
      const onError = vi.fn();
      const trigger = vi.fn(() => {
        if (stage === 'trigger') throw new Error('trigger failed');
        return true;
      });
      let percentReads = 0;
      const coordinator = new AutoCompactCoordinator(1_000, 60_000, () => Date.now());
      const observation = {
        sessionId: 's1', idle: true, threshold: 75,
        readThreshold: () => {
          if (stage === 'readThreshold') throw new Error('threshold failed');
          return 75;
        },
        readPercent: () => {
          percentReads++;
          if (stage === 'readPercent' && percentReads > 1) throw new Error('percent failed');
          return 90;
        },
        eligible: () => {
          if (stage === 'eligible') throw new Error('eligibility failed');
          return true;
        },
        trigger,
        onError,
      };

      coordinator.observe(observation);
      expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: `${stage === 'readThreshold' ? 'threshold' : stage === 'readPercent' ? 'percent' : stage === 'eligible' ? 'eligibility' : 'trigger'} failed` }));
      expect(vi.getTimerCount()).toBe(0);

      if (stage === 'trigger') {
        // Dispatch claimed the cooldown before the failing write, so a noisy
        // worker cannot create a tight retry loop.
        coordinator.observe({ ...observation, trigger: () => true });
        expect(vi.getTimerCount()).toBe(0);
      } else {
        // Pre-dispatch failures do not poison the session: a later healthy
        // observation can arm and complete normally.
        coordinator.observe({
          ...observation,
          readThreshold: () => 75,
          readPercent: () => 90,
          eligible: () => true,
          trigger: () => true,
        });
        expect(vi.getTimerCount()).toBe(1);
        expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
        expect(vi.getTimerCount()).toBe(0);
      }
    },
  );

  it('contains the initial percentage read failure', () => {
    const onError = vi.fn();
    const coordinator = new AutoCompactCoordinator();
    expect(() => coordinator.observe({
      sessionId: 's1', idle: true, threshold: 75,
      readThreshold: () => 75,
      readPercent: () => { throw new Error('bot unregistered'); },
      eligible: () => true,
      trigger: () => true,
      onError,
    })).not.toThrow();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'bot unregistered' }));
  });
});

describe('AutoCompactCoordinator bounded transient rechecks', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  interface Harness {
    coordinator: AutoCompactCoordinator;
    observation: AutoCompactObservation;
    trigger: ReturnType<typeof vi.fn>;
    onSkip: ReturnType<typeof vi.fn>;
    setBlockers: (blockers: AutoCompactBlocker[]) => void;
  }

  function makeHarness(config: {
    delayMs?: number;
    retryDelayMs?: number;
    maxRetries?: number;
    threshold?: number;
    percent?: number;
  } = {}): Harness {
    const trigger = vi.fn(() => true);
    const onSkip = vi.fn();
    let blockers: AutoCompactBlocker[] = [];
    const threshold = config.threshold ?? 75;
    const coordinator = new AutoCompactCoordinator(
      config.delayMs ?? 5_000,
      600_000,
      () => Date.now(),
      { retryDelayMs: config.retryDelayMs ?? 1_000, maxRetries: config.maxRetries ?? 3 },
    );
    const observation: AutoCompactObservation = {
      sessionId: 's1',
      idle: true,
      threshold,
      readThreshold: () => threshold,
      readPercent: () => config.percent ?? 90,
      eligible: () => blockers.length === 0,
      blockers: () => blockers,
      trigger,
      onSkip,
    };
    return {
      coordinator,
      observation,
      trigger,
      onSkip,
      setBlockers: (next) => { blockers = next; },
    };
  }

  function skipEvent(h: Harness, call = 0): AutoCompactSkipEvent {
    return h.onSkip.mock.calls[call][0] as AutoCompactSkipEvent;
  }

  it('admits on the first check when the structured gate is clear and emits no skip', () => {
    const h = makeHarness();
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);
    expect(h.trigger).toHaveBeenCalledWith(75);
    expect(h.onSkip).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries a transient blocker and admits once the condition clears', () => {
    const h = makeHarness();
    h.setBlockers(['final_delivery_in_flight']);
    h.coordinator.observe(h.observation);

    vi.advanceTimersByTime(5_000); // initial debounce check
    expect(h.trigger).not.toHaveBeenCalled();
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    const first = skipEvent(h);
    expect(first.attempt).toBe(1);
    expect(first.maxAttempts).toBe(4);
    expect(first.retryScheduled).toBe(true);
    expect(first.retryDelayMs).toBe(1_000);
    expect(first.reason).toEqual({ kind: 'blocked', blockers: ['final_delivery_in_flight'] });
    expect(formatAutoCompactSkipLog(first)).toContain('Auto compact check skipped:');
    expect(formatAutoCompactSkipLog(first)).toContain('blockers=final_delivery_in_flight');
    expect(formatAutoCompactSkipLog(first)).toContain('attempt 1/4');
    expect(formatAutoCompactSkipLog(first)).toContain('recheck in 1000ms');
    expect(vi.getTimerCount()).toBe(1); // the bounded recheck is pending

    h.setBlockers([]);
    vi.advanceTimersByTime(1_000); // first recheck passes
    expect(h.trigger).toHaveBeenCalledTimes(1);
    expect(h.trigger).toHaveBeenCalledWith(75);
    // A successful check is not a skip and does not schedule another timer.
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries through several transient blockers and stops at the cap with an exhausted log', () => {
    const h = makeHarness({ maxRetries: 2, retryDelayMs: 1_000 });
    h.setBlockers(['background_tasks', 'away_summary_pending']);
    h.coordinator.observe(h.observation);

    vi.advanceTimersByTime(5_000); // attempt 1 of 3
    vi.advanceTimersByTime(1_000); // attempt 2 of 3
    vi.advanceTimersByTime(1_000); // attempt 3 of 3 (last allowed)

    expect(h.trigger).not.toHaveBeenCalled();
    expect(h.onSkip).toHaveBeenCalledTimes(3);
    const last = skipEvent(h, 2);
    expect(last.attempt).toBe(3);
    expect(last.maxAttempts).toBe(3);
    expect(last.retryScheduled).toBe(false);
    const line = formatAutoCompactSkipLog(last);
    expect(line).toContain('blockers=background_tasks,away_summary_pending');
    expect(line).toContain('retry budget exhausted');
    expect(vi.getTimerCount()).toBe(0);

    // No chain may revive itself without a new observation.
    vi.advanceTimersByTime(60_000);
    expect(h.onSkip).toHaveBeenCalledTimes(3);
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it('cancels a pending retry when the session becomes busy and resets the retry budget', () => {
    const h = makeHarness();
    h.setBlockers(['pending_turns']);
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000); // initial miss -> retry pending
    expect(vi.getTimerCount()).toBe(1);

    h.coordinator.observe({ ...h.observation, idle: false });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    expect(h.trigger).not.toHaveBeenCalled();

    // The next idle arm gets the full chain again and can admit.
    h.setBlockers([]);
    h.coordinator.observe({ ...h.observation, idle: true });
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);
    expect(h.onSkip).toHaveBeenCalledTimes(1);
  });

  it('restarts the attempt budget at 1 when a new idle arm follows an exhausted chain', () => {
    const h = makeHarness({ maxRetries: 2, retryDelayMs: 1_000 });
    h.setBlockers(['final_delivery_in_flight']);
    h.coordinator.observe(h.observation);

    vi.advanceTimersByTime(5_000); // attempt 1/3
    vi.advanceTimersByTime(1_000); // attempt 2/3
    vi.advanceTimersByTime(1_000); // attempt 3/3, budget exhausted
    expect(h.onSkip).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);

    // A later idle screen status arms a fresh chain; the counter must restart
    // instead of continuing from the exhausted chain's attempt index.
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    const next = skipEvent(h, 3);
    expect(next.attempt).toBe(1);
    expect(next.maxAttempts).toBe(3);
    expect(next.retryScheduled).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('coalesces repeated idle observations on the pending initial timer without postponing it', () => {
    const h = makeHarness();
    h.setBlockers([]); // gate clear: the initial check admits
    h.coordinator.observe(h.observation);

    vi.advanceTimersByTime(4_000);
    // Repeated screen-status idle reports while the debounce is pending must
    // not arm a second timer or push the fire past the original 5s edge.
    h.coordinator.observe(h.observation);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(999); // t = 4999ms
    expect(h.trigger).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); // t = 5000ms from the first arm
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('cancels the whole chain on coordinator.cancel (session close/suspend teardown)', () => {
    const h = makeHarness();
    h.setBlockers(['final_delivery_in_flight']);
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000);
    expect(vi.getTimerCount()).toBe(1);

    h.coordinator.cancel('s1');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it.each([
    ['adopted session', ['adopted']],
    ['unsupported compact', ['compact_unsupported']],
    ['remote runner', ['remote_runner']],
    ['headless session', ['headless']],
    ['usage limited', ['usage_limited']],
    ['mixed transient and durable blocker', ['pending_turns', 'adopted']],
  ])('does not retry a non-transient block: %s', (_name, blockers) => {
    const h = makeHarness();
    h.setBlockers(blockers);
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000);

    expect(h.trigger).not.toHaveBeenCalled();
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    const event = skipEvent(h);
    expect(event.retryScheduled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    const line = formatAutoCompactSkipLog(event);
    for (const blocker of blockers) expect(line).toContain(blocker);
    expect(line).toContain('no retry');

    vi.advanceTimersByTime(30_000);
    expect(h.onSkip).toHaveBeenCalledTimes(1);
  });

  it('logs the current and threshold percent when the fresh read is below threshold and never retries', () => {
    let percent = 90;
    const h = makeHarness();
    h.observation.readPercent = () => percent;
    h.coordinator.observe(h.observation);

    percent = 49;
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).not.toHaveBeenCalled();
    const event = skipEvent(h);
    expect(event.reason).toEqual({ kind: 'percent_below_threshold', percent: 49, threshold: 75 });
    const line = formatAutoCompactSkipLog(event);
    expect(line).toContain('context percent 49% below threshold 75%');
    expect(line).toContain('attempt 1/4');
    expect(line).toContain('no retry');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs an invalid live threshold at fire time and does not retry', () => {
    let threshold: number | undefined = 75;
    const h = makeHarness();
    h.observation.readThreshold = () => threshold;
    h.coordinator.observe(h.observation);

    threshold = undefined; // feature switched off during the debounce
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).not.toHaveBeenCalled();
    const event = skipEvent(h);
    expect(event.reason.kind).toBe('threshold_invalid');
    expect(formatAutoCompactSkipLog(event)).toContain('compact threshold unavailable');
    expect(formatAutoCompactSkipLog(event)).toContain('no retry');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the legacy boolean-only contract one-shot without a blocker projection', () => {
    const trigger = vi.fn(() => true);
    const onSkip = vi.fn();
    let eligible = false;
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now(), {
      retryDelayMs: 1_000,
      maxRetries: 3,
    });
    const observation: AutoCompactObservation = {
      sessionId: 's1', idle: true, threshold: 75,
      readThreshold: () => 75, readPercent: () => 90,
      eligible: () => eligible, trigger, onSkip,
    };
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(trigger).not.toHaveBeenCalled();
    // No projection => the miss is unclassified: reported but never retried.
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSkip.mock.calls[0][0].reason).toEqual({ kind: 'gate_closed' });
    expect(onSkip.mock.calls[0][0].retryScheduled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    eligible = true;
    coordinator.observe(observation);
    vi.advanceTimersByTime(5_000);
    expect(trigger).toHaveBeenCalledTimes(1);
  });
});

describe('AutoCompactCoordinator generation-aware teardown and cooldown retention', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function makeTeardownHarness(config: { generation?: number; blockers?: AutoCompactBlocker[] } = {}) {
    const trigger = vi.fn(() => true);
    const onSkip = vi.fn();
    let blockers: AutoCompactBlocker[] = config.blockers ?? [];
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now(), {
      retryDelayMs: 1_000,
      maxRetries: 3,
    });
    const observation: AutoCompactObservation = {
      sessionId: 's1',
      idle: true,
      ...(config.generation !== undefined ? { workerGeneration: config.generation } : {}),
      threshold: 75,
      readThreshold: () => 75,
      readPercent: () => 90,
      eligible: () => blockers.length === 0,
      blockers: () => blockers,
      trigger,
      onSkip,
    };
    return {
      coordinator,
      observation,
      trigger,
      onSkip,
      setBlockers: (next: AutoCompactBlocker[]) => { blockers = next; },
    };
  }

  it('cancelArm after dispatch keeps the 10-minute cooldown and only re-arms after it elapses (R2 P2-B)', () => {
    const h = makeTeardownHarness();
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000); // t=5s: first dispatch claims the cooldown
    expect(h.trigger).toHaveBeenCalledTimes(1);

    // Worker-exit / idle-sweep teardown of the current generation.
    h.coordinator.cancelArm('s1');

    vi.advanceTimersByTime(55_000); // t=60s: replacement re-idles with high context
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000); // t=65s
    expect(h.trigger).toHaveBeenCalledTimes(1); // cooldown still active

    vi.advanceTimersByTime(540_000); // t=605s: 10min cooldown from t=5s elapsed
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000); // t=610s
    expect(h.trigger).toHaveBeenCalledTimes(2);
  });

  it('full cancel() used by session close still drops the cooldown state', () => {
    const h = makeTeardownHarness();
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);

    h.coordinator.cancel('s1'); // onSessionClosed full cleanup

    vi.advanceTimersByTime(55_000);
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(2);
  });

  it('cancelArm with a stale owner generation leaves the replacement chain running (R2 P2-A2)', () => {
    const h = makeTeardownHarness({ generation: 2, blockers: ['final_delivery_in_flight'] });
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000); // attempt 1 miss; bounded recheck pending
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    // The sweep result identifies suspended generation 1; the live arm belongs
    // to replacement generation 2 that took over during the sweep await window.
    h.coordinator.cancelArm('s1', 1);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(1_000); // attempt 2 still fires on the replacement chain
    expect(h.onSkip).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    // A matching-generation teardown cancels the chain.
    h.coordinator.cancelArm('s1', 2);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(h.onSkip).toHaveBeenCalledTimes(2);
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it('cancelArm with the matching owner generation cancels the pending chain', () => {
    const h = makeTeardownHarness({ generation: 1, blockers: ['pending_turns'] });
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000);
    expect(vi.getTimerCount()).toBe(1);

    h.coordinator.cancelArm('s1', 1);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(h.onSkip).toHaveBeenCalledTimes(1);
  });

  it('cancelArm without a generation token cancels the pending arm (busy edge)', () => {
    const h = makeTeardownHarness({ blockers: ['stream_card_pending'] });
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000);
    expect(vi.getTimerCount()).toBe(1);

    h.coordinator.cancelArm('s1');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(h.onSkip).toHaveBeenCalledTimes(1);
  });

  it('worker exit teardown by generation token handles takeover before and after the replacement observes (R4 P2-1)', () => {
    // Ordering (a): replacement B already re-armed under generation 2; A's
    // delayed exit carries token 1 -> mismatch -> B's chain survives.
    const armed = makeTeardownHarness({ generation: 2 });
    armed.setBlockers(['final_delivery_in_flight']);
    armed.coordinator.observe(armed.observation);
    vi.advanceTimersByTime(35_000); // A-era chain exhausted (four checks)
    expect(armed.onSkip).toHaveBeenCalledTimes(4);
    armed.setBlockers([]);
    armed.coordinator.observe(armed.observation); // B arms the gen-2 chain
    expect(vi.getTimerCount()).toBe(1);
    armed.coordinator.cancelArm('s1', 1); // A's stale exit token
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(armed.trigger).toHaveBeenCalledTimes(1);

    // Ordering (b): B is assigned but has NOT yet observed; the coordinator
    // still holds A's pending retry under generation 1. A's exit token 1
    // matches and must remove the old chain so it cannot fire against B before
    // B's own fresh debounce.
    const pending = makeTeardownHarness({ generation: 1, blockers: ['final_delivery_in_flight'] });
    pending.coordinator.observe(pending.observation);
    vi.advanceTimersByTime(5_000); // A initial miss -> retry pending
    expect(pending.onSkip).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    pending.setBlockers([]); // B's live closures are now eligible
    pending.coordinator.cancelArm('s1', 1); // A's delayed exit (currentWorker=false in pool)
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000); // the old retry must not dispatch
    expect(pending.trigger).not.toHaveBeenCalled();

    // B's first idle observation under generation 2 gets a full fresh debounce.
    const obsB: AutoCompactObservation = { ...pending.observation, workerGeneration: 2 };
    pending.coordinator.observe(obsB);
    vi.advanceTimersByTime(4_999);
    expect(pending.trigger).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(pending.trigger).toHaveBeenCalledTimes(1);
  });

  it('onCliExit generation-token teardown gives a same-generation restarted CLI a full debounce (R4 P2-2)', () => {
    const h = makeTeardownHarness({ generation: 7, blockers: ['final_delivery_in_flight'] });
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000); // old CLI initial miss -> retry pending
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    // The managed CLI exits and auto-restarts inside the same live Node worker:
    // the daemon onCliExit hook tears down by the unchanged generation token.
    h.coordinator.cancelArm('s1', 7);
    expect(vi.getTimerCount()).toBe(0);

    // The restarted CLI is healthy and reports idle with the SAME generation:
    // it must arm a full fresh debounce instead of coalescing into the old chain.
    h.setBlockers([]);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(4_999);
    expect(h.trigger).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('hands the pending timer slot to a cross-generation observation so a stale gen teardown cannot delete it (R3 P2)', () => {
    const h = makeTeardownHarness();
    const obsGen1: AutoCompactObservation = { ...h.observation, workerGeneration: 1 };
    const obsGen2: AutoCompactObservation = { ...h.observation, workerGeneration: 2 };

    // Generation A arms its initial 5s check; the timer is still pending.
    h.coordinator.observe(obsGen1);
    expect(vi.getTimerCount()).toBe(1);

    // Replacement B reports idle while A's timer is pending: ownership handoff.
    h.coordinator.observe(obsGen2);
    expect(vi.getTimerCount()).toBe(1); // one slot, now owned by generation 2

    // The sweep result for suspended generation 1 reaches cleanup.
    h.coordinator.cancelArm('s1', 1);
    expect(vi.getTimerCount()).toBe(1); // state.generation is 2 -> stale teardown skipped

    vi.advanceTimersByTime(5_000); // B's fresh initial check fires
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('coalesces repeated same-generation idle observations without postponing the first check', () => {
    const h = makeTeardownHarness({ generation: 7 });
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(4_000);

    // Repeated screen-status idle reports from the SAME generation coalesce.
    h.coordinator.observe(h.observation);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(999); // t = 4999ms from the first arm
    expect(h.trigger).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); // t = 5000ms: original edge is not postponed
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('fire-time generation fence stops a stale-generation arm from dispatching (transfer backstop)', () => {
    const h = makeTeardownHarness({ generation: 1, blockers: ['final_delivery_in_flight'] });
    (h.observation as AutoCompactObservation).readCurrentWorkerGeneration = () => 2;

    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000); // the old arm's first check fires

    // The fence blocks before gate evaluation/dispatch and ends the chain.
    expect(h.trigger).not.toHaveBeenCalled();
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    const event = h.onSkip.mock.calls[0][0] as AutoCompactSkipEvent;
    expect(event.reason).toEqual({ kind: 'generation_superseded', armGeneration: 1, currentGeneration: 2 });
    expect(event.retryScheduled).toBe(false);
    expect(formatAutoCompactSkipLog(event)).toContain('worker generation superseded');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not fence when the live generation matches the armed generation', () => {
    const h = makeTeardownHarness({ generation: 7 });
    (h.observation as AutoCompactObservation).readCurrentWorkerGeneration = () => 7;

    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);
    expect(h.onSkip).not.toHaveBeenCalled();
  });

  it('restart hold blocks late idle re-arm and releaseArmHold restores a full debounce (R8 P2)', () => {
    const h = makeTeardownHarness({ generation: 1, blockers: ['final_delivery_in_flight'] });
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000); // initial miss -> bounded retry pending
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    // Restart-begin opens the hold and clears the chain; repeated begin
    // notifications (function entry + restore pass) share the same stable
    // upgrade episode token and are idempotent. The only pending timer is the
    // hold TTL backstop.
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'prompt_ready', 3);
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade_restore_pass_1', 1, 'prompt_ready', 3);
    expect(vi.getTimerCount()).toBe(1);

    // A late/queued idle observation during restoring must not re-arm even
    // though the projection would be healthy by fire time.
    h.setBlockers([]);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);

    // Replacement prompt_ready carrying the matching episode releases the hold
    // (and its TTL); its first idle arms a full 5s debounce and fires once.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 3)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(4_999);
    expect(h.trigger).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('hold TTL backstop expires a stuck hold and replays the cached idle observation', () => {
    const h = makeTeardownHarness();
    // An idle observation caches the armable input and arms the debounce.
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);

    // A lost-release hold clears the arm and schedules the TTL backstop.
    h.coordinator.holdArm('s1', 'lost-ready-signal');
    expect(vi.getTimerCount()).toBe(1);

    // Advance past the TTL with no explicit release: the backstop clears the
    // hold and replays the cached idle observation, re-arming the compact
    // debounce without a new screen event.
    vi.advanceTimersByTime(AUTO_COMPACT_RESTART_HOLD_MAX_MS + 1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('hold entry gate ignores busy and percent-error observations without clearing the hold (R9 P2-1)', () => {
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'restart');
    expect(vi.getTimerCount()).toBe(1); // hold TTL backstop

    // A busy observation would normally run cancelArm (which clears holds);
    // the entry hold gate must swallow it first.
    h.coordinator.observe({ ...h.observation, idle: false });
    expect(vi.getTimerCount()).toBe(1);

    // An observation whose percent read throws would normally full-cancel.
    const throwing: AutoCompactObservation = {
      ...h.observation,
      readPercent: () => { throw new Error('store unavailable'); },
    };
    expect(() => h.coordinator.observe(throwing)).not.toThrow();
    expect(vi.getTimerCount()).toBe(1);

    // Hold still active: a normal idle observation is still blocked.
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);

    h.coordinator.releaseArmHold('s1', 'prompt_ready');
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1); // fresh compact arm (TTL cleared on release)
  });

  it('hold ownership is generation-scoped with monotonic supersession (R10 P2-1)', () => {
    const h = makeTeardownHarness({ generation: 1 });
    h.coordinator.observe(h.observation); // gen-1 arm pending
    expect(vi.getTimerCount()).toBe(1);

    // A legitimate newer-generation restart supersedes the old arm: the gen-2
    // begin (with its worker episode token) clears the gen-1 timer and owns
    // the hold (TTL timer remains).
    h.coordinator.holdArm('s1', 'restart-begin:slash', 2, 'prompt_ready', 22);
    expect(vi.getTimerCount()).toBe(1);

    // A stale older begin (old worker late IPC) must not replace the newer hold.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:old', 1, 'prompt_ready');
    // Stale release/teardown tokens must not clear the gen-2 hold.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1)).toBe(false);
    h.coordinator.cancelArm('s1', 1);
    // The gen-2 hold still blocks observations.
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);

    // The matching owner + episode release clears the hold+TTL and the next
    // idle arms.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 2, 22)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('cancelArm clears a hold only when the teardown generation matches the hold owner (R10 P2-1.2)', () => {
    const h = makeTeardownHarness();
    // Gen-2 hold with no pending arm.
    h.coordinator.holdArm('s1', 'restart-begin:transfer', 2, 'prompt_ready');
    expect(vi.getTimerCount()).toBe(1); // hold TTL

    // Stale gen-1 teardown (e.g. old worker exit) is a wildcard-free mismatch.
    h.coordinator.cancelArm('s1', 1);
    h.coordinator.observe(h.observation); // hold still active -> no arm
    expect(vi.getTimerCount()).toBe(1);

    // Matching gen-2 teardown clears the hold+TTL.
    h.coordinator.cancelArm('s1', 2);
    expect(vi.getTimerCount()).toBe(0);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('upgrade hold is not released by prompt_ready mode but by settled mode (R9 P2-3)', () => {
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade_restore_pass_1', 1, 'settled', 7);
    expect(vi.getTimerCount()).toBe(1); // hold TTL

    // Intermediate prompt_ready release (mode prompt_ready) must not clear it.
    h.coordinator.releaseArmHold('s1', 'prompt_ready');
    h.coordinator.observe(h.observation); // still held -> no arm
    expect(vi.getTimerCount()).toBe(1);

    // Verified settled edge carrying the matching episode releases (TTL
    // cleared); idle arms the full debounce.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 7)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('cancelArm clears a matching-owner hold even when the arm generation differs (R12 P2-1)', () => {
    const h = makeTeardownHarness({ generation: 1 });
    h.coordinator.observe(h.observation); // gen-1 arm (state.generation = 1)
    // Gen-2 restart establishes a hold before its first idle observation.
    h.coordinator.holdArm('s1', 'restart-begin:gen2', 2, 'prompt_ready');
    expect(vi.getTimerCount()).toBe(1); // hold TTL only
    // Gen-2 worker exit token mismatches the stale gen-1 ARM but matches the
    // hold owner: the hold must be cleared independently of the arm guard.
    h.coordinator.cancelArm('s1', 2);
    const obsGen2: AutoCompactObservation = { ...h.observation, workerGeneration: 2 };
    h.coordinator.observe(obsGen2);
    expect(vi.getTimerCount()).toBe(1); // gen-2 arm armed after hold release
  });

  it('TTL replay refreshes the cached observation generation from the live reader (R12 P2-2)', () => {
    const h = makeTeardownHarness({ generation: 1 });
    // The cached gen-1 observation reads the live generation, now gen-2.
    (h.observation as AutoCompactObservation).readCurrentWorkerGeneration = () => 2;
    h.coordinator.observe(h.observation); // caches gen-1 obs with live reader
    h.coordinator.holdArm('s1', 'gen2-hold', 2, 'prompt_ready');
    vi.advanceTimersByTime(AUTO_COMPACT_RESTART_HOLD_MAX_MS + 1); // TTL replay
    vi.advanceTimersByTime(5_000); // replayed arm fires with refreshed gen
    expect(h.trigger).toHaveBeenCalledTimes(1); // not fenced as generation_superseded
  });

  it('prompt_ready release from a newer replacement generation clears an older hold (cold refork, R12 P2-3)', () => {
    const h = makeTeardownHarness();
    // Workerless restart binds the pre-fork generation 4; forkWorker reserves gen 5.
    h.coordinator.holdArm('s1', 'workerless-restart', 4, 'prompt_ready');
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 5)).toBe(true);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('failed-upgrade terminal release lets a same-gen recovery restart use prompt_ready (R12 P2-4)', () => {
    const h = makeTeardownHarness();
    // Failed upgrade episode's verification-gated hold (owner gen1, settled).
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    // Worker emits cli_restart_settled outcome=failed at the terminal; the
    // R12-era direct settled release clears this hold.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 7)).toBe(true);
    // A new ordinary recovery /restart begins same generation with its own
    // episode, prompt_ready class.
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready', 8);
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 8)).toBe(true);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('stale episode prompt_ready cannot release the current episode hold (R13 P2-3)', () => {
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:A', 1, 'prompt_ready', 11);
    // Episode A's late ready carries the old episode token 10 -> denied.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 10)).toBe(false);
    h.coordinator.observe(h.observation); // still held -> no compact arm
    expect(vi.getTimerCount()).toBe(1); // hold TTL backstop
    // Current episode 11 ready releases (TTL cleared); idle arms the debounce.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 11)).toBe(true);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('reclassifyHoldForRecovery keeps the hold active and bars the failed episode ready until a new recovery episode (R13 P2-1, R15 P2-3)', () => {
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'upgrade', 1, 'settled', 7);
    // Intermediate prompt_ready cannot clear the verification-gated hold.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 7)).toBe(false);
    // Terminal failed upgrade reclassifies settled -> prompt_ready without clearing.
    expect(h.coordinator.reclassifyHoldForRecovery('s1', 1, 7)).toBe(true);
    // Late idle stays blocked while the hold remains active.
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1); // hold TTL
    // The FAILED episode's own late prompt_ready must not release the hold.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 7)).toBe(false);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
    // A new recovery /restart opens episode 8; its begin replaces the hold.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:recovery', 1, 'prompt_ready', 8);
    // The failed episode's stale ready is now episode-mismatched.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 7)).toBe(false);
    // The new recovery episode's prompt_ready releases and arms the debounce.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 8)).toBe(true);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('cross-worker generation release supersedes worker-local episode tokens (R15 review 6210105032 P2-2)', () => {
    const h = makeTeardownHarness();
    // Old worker gen4 owns a prompt_ready hold with its worker-local episode 10.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:A', 4, 'prompt_ready', 10);
    // Cold refork replacement is worker gen5 with a fresh local episode 0:
    // episode counters are per-process, so the newer generation supersedes.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 5, 0)).toBe(true);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1); // debounce armed; hold TTL cleared
    // Same-generation consecutive restarts still enforce episode ownership.
    h.coordinator.holdArm('s2', 'restart-begin:B', 7, 'prompt_ready', 20);
    expect(h.coordinator.releaseArmHold('s2', 'prompt_ready', 7, 19)).toBe(false);
    expect(h.coordinator.releaseArmHold('s2', 'prompt_ready', 7, 20)).toBe(true);
    // An older worker generation cannot release a newer hold (monotonic fence).
    h.coordinator.holdArm('s3', 'restart-begin:C', 9, 'prompt_ready', 30);
    expect(h.coordinator.releaseArmHold('s3', 'prompt_ready', 8, 30)).toBe(false);
    // Cross-generation release also clears a failed-reclassify barrier owned
    // by the dead worker: the replacement worker is a fresh incarnation.
    h.coordinator.holdArm('s4', 'upgrade', 4, 'settled', 10);
    expect(h.coordinator.reclassifyHoldForRecovery('s4', 4, 10)).toBe(true);
    expect(h.coordinator.releaseArmHold('s4', 'prompt_ready', 5, 0)).toBe(true);
  });

  it('cross-generation begin reusing a local episode token must not inherit the old settled class (R16 supplemental 6210190627)', () => {
    const h = makeTeardownHarness();
    // gen1 Codex upgrade owns a verification-gated hold with worker-local episode 7.
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    // A cold refork / new worker generation restarts its local episode counter
    // and reuses token 7 for an ordinary restart; the new begin is prompt_ready.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:slash', 2, 'prompt_ready', 7);
    // The gen2 hold must be an ordinary prompt_ready hold: its ready releases
    // immediately instead of being forced into the settled class until TTL.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 2, 7)).toBe(true);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1); // debounce armed; hold TTL cleared
  });

  it('same owner generation and same episode keeps settled strength across repeated begins (restore passes)', () => {
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    // A later restore pass re-announces the SAME upgrade episode and owner.
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade_restore_pass_2', 1, 'settled', 7);
    // An intermediate prompt_ready still cannot clear the verification hold.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 7)).toBe(false);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1); // hold TTL backstop only
    // The verified settled edge of the same episode releases.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 7)).toBe(true);
  });

  it('same generation but a new episode starts the new release class (folded/new restart)', () => {
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    // A same-generation restart with a fresh stable episode is a new class.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:recovery', 1, 'prompt_ready', 8);
    // The old upgrade episode's settled edge no longer matches the new hold mode.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 7)).toBe(false);
    // The new episode's prompt_ready releases.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 8)).toBe(true);
  });

  it('episode-less begin carries the existing episode token so a later worker episode is not inherited as settled (R17 supplemental 6210488219 P2-2)', () => {
    const h = makeTeardownHarness();
    // Prior Codex upgrade owns a settled hold on episode 7.
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    // Daemon choke begin for a new ordinary restart carries no worker episode.
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    // The worker's follow-up begin mints a NEW stable episode 8.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:slash', 1, 'prompt_ready', 8);
    // Episode 8 is a new class: its prompt_ready releases instead of being
    // blocked by the inherited settled mode.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 8)).toBe(true);
  });

  it('stale takeover exit predicate protects the pre-fork hold from an old generation exit (R17 supplemental 6210488219 P2-1)', () => {
    // Truth table for the daemon wiring guard.
    expect(isStaleTakeoverExitToken(1, false, 2)).toBe(true); // old worker exit after gen2 live
    expect(isStaleTakeoverExitToken(1, true, 2)).toBe(false); // current worker's own exit
    expect(isStaleTakeoverExitToken(2, false, 2)).toBe(false); // same generation
    expect(isStaleTakeoverExitToken(undefined, false, 2)).toBe(false);
    expect(isStaleTakeoverExitToken(1, false, undefined)).toBe(false);
    expect(isStaleTakeoverExitToken(undefined, undefined, undefined)).toBe(false);
    // Full sequence at the coordinator/wiring decision level: the pre-fork
    // hold (owner gen1) must survive the stale gen1 exit because the daemon
    // skips cancelArm for that exit; gen2 idle stays blocked until gen2 ready.
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'workerless-restart', 1, 'prompt_ready');
    const staleExit = isStaleTakeoverExitToken(1, false, 2);
    expect(staleExit).toBe(true);
    if (!staleExit) h.coordinator.cancelArm('s1', 1); // daemon wiring skips this call
    const obsGen2: AutoCompactObservation = { ...h.observation, workerGeneration: 2 };
    h.coordinator.observe(obsGen2); // hold still active -> no compact arm
    expect(vi.getTimerCount()).toBe(1); // hold TTL backstop only
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 2)).toBe(true);
    h.coordinator.observe(obsGen2);
    expect(vi.getTimerCount()).toBe(1); // debounce armed after release
  });

  it('episode-less choke hold awaits the worker episode; a queued token-less old ready cannot release it (R18 supplemental 6210626613 P2-1)', () => {
    const h = makeTeardownHarness();
    // Daemon choke begin for a live-worker restart carries no episode.
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    // A queued old-CLI prompt_ready (no episode token) arrives before the
    // worker's episode-bearing cli_restart_begin: must be denied.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1)).toBe(false);
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, undefined)).toBe(false);
    h.coordinator.observe(h.observation); // hold still blocks
    expect(vi.getTimerCount()).toBe(1); // hold TTL only
    // The worker episode begin refreshes the hold with the stable token.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:slash', 1, 'prompt_ready', 9);
    // A stale ready carrying the PREVIOUS episode token cannot release the
    // new episode hold once the await window has closed.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 8)).toBe(false);
    // The replacement's episode-matching ready releases and arms the debounce.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 9)).toBe(true);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('abortRestartHold clears an await-worker-episode hold authoritatively (R18 supplemental 6210626613 P2-2)', () => {
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    // Generic release cannot clear the awaiting hold (no episode edge exists).
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1)).toBe(false);
    // The untouched-failure / sync-start-failure abort seam rolls it back.
    expect(h.coordinator.abortRestartHold('s1', 1)).toBe(true);
    expect(h.coordinator.abortRestartHold('s1', 1)).toBe(false); // idempotent
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1); // debounce armed for the healthy old CLI
    // Monotonic owner fence still applies to the abort seam.
    h.coordinator.holdArm('s2', 'restart-begin:gen2', 2, 'prompt_ready');
    expect(h.coordinator.abortRestartHold('s2', 1)).toBe(false);
    expect(h.coordinator.abortRestartHold('s2', 2)).toBe(true);
  });

  it('legacy worker episode-less cli_restart begin keeps tolerant token-less release (R19 review 6210668190)', () => {
    // Classifier boundaries: worker reason prefixes (raw and daemon-wrapped)
    // vs the daemon choke observer reason.
    expect(isWorkerEmittedRestartBeginReason('cli_restart:legacy-worker-without-episode')).toBe(true);
    expect(isWorkerEmittedRestartBeginReason('codex_auto_upgrade')).toBe(true);
    expect(isWorkerEmittedRestartBeginReason('codex_auto_upgrade_restore_pass_2')).toBe(true);
    expect(isWorkerEmittedRestartBeginReason('restart-begin:cli_restart:slash')).toBe(true);
    expect(isWorkerEmittedRestartBeginReason('restart-begin:codex_auto_upgrade')).toBe(true);
    expect(isWorkerEmittedRestartBeginReason('restart-begin:slash')).toBe(false);
    expect(isWorkerEmittedRestartBeginReason('restart-begin:card')).toBe(false);
    expect(isWorkerEmittedRestartBeginReason('restart-begin:cli_crash')).toBe(false);

    const h = makeTeardownHarness();
    // Kimi's exact legacy probe: a worker begin without an episode token must
    // still be releasable by a same-generation token-less prompt_ready.
    h.coordinator.holdArm('s1', 'cli_restart:legacy-worker-without-episode', 1, 'prompt_ready');
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1)).toBe(true);

    // Daemon-wrapped form of the same legacy worker begin.
    h.coordinator.holdArm('s2', 'restart-begin:cli_restart:old-worker', 2, 'prompt_ready');
    expect(h.coordinator.releaseArmHold('s2', 'prompt_ready', 2)).toBe(true);

    // The daemon choke reason still arms the await barrier.
    h.coordinator.holdArm('s3', 'restart-begin:slash', 3, 'prompt_ready');
    expect(h.coordinator.releaseArmHold('s3', 'prompt_ready', 3)).toBe(false);
    expect(h.coordinator.abortRestartHold('s3', 3)).toBe(true);
  });

  it('correlated success settles an await hold that no episode begin clears (R20 review 6210768219 P2-1)', () => {
    const h = makeTeardownHarness();
    // Legacy/folded daemon-choke hold: episode-less, await armed.
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1)).toBe(false);
    // The correlated restart_result success receipt closes the await window.
    expect(h.coordinator.settleAwaitingRestartHold('s1', 1)).toBe(true);
    expect(h.coordinator.settleAwaitingRestartHold('s1', 1)).toBe(false);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1); // debounce armed for the healthy CLI
    // Worker-owned episode holds are not touched by the success seam.
    h.coordinator.holdArm('s2', 'restart-begin:cli_restart:slash', 2, 'prompt_ready', 9);
    expect(h.coordinator.settleAwaitingRestartHold('s2', 2)).toBe(false);
    expect(h.coordinator.releaseArmHold('s2', 'prompt_ready', 2, 9)).toBe(true);
  });

  it('abortRestartHold preserves worker-owned episode holds (R20 review 6210768219 P2-2)', () => {
    const h = makeTeardownHarness();
    // Worker-owned Codex upgrade hold with its own episode/settled edge.
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    // An unrelated daemon pre-effect abort must not tear it down.
    expect(h.coordinator.abortRestartHold('s1', 1)).toBe(false);
    h.coordinator.observe(h.observation); // worker hold still blocks
    expect(vi.getTimerCount()).toBe(1); // hold TTL only
    // The worker's own settled edge still releases.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 7)).toBe(true);
    // The daemon-choke await hold remains the abort target.
    h.coordinator.holdArm('s2', 'restart-begin:slash', 1, 'prompt_ready');
    expect(h.coordinator.abortRestartHold('s2', 1)).toBe(true);
  });

  it('episode-less daemon choke does not overwrite an active worker-owned upgrade hold (R22 review 6210887155 P2-1)', () => {
    const h = makeTeardownHarness();
    // Worker-owned Codex upgrade hold with its episode token and settled edge.
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    // A daemon choke for another restart arrives without an episode.
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    // The worker upgrade hold survives: the daemon pre-effect abort must not
    // clear it (the choke must not have converted it into an await hold).
    expect(h.coordinator.abortRestartHold('s1', 1)).toBe(false);
    h.coordinator.observe(h.observation); // upgrade window still blocks
    expect(vi.getTimerCount()).toBe(1); // hold TTL backstop only
    // The worker's own settled edge still releases the upgrade protection.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 7)).toBe(true);
  });

  it('newer-generation daemon choke supersedes an old worker-owned hold (R23 review 6210972915 P2-1)', () => {
    const h = makeTeardownHarness();
    // Gen-1 worker-owned Codex upgrade hold.
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    // A gen-2 daemon choke must NOT preserve the gen-1 worker hold.
    h.coordinator.holdArm('s1', 'restart-begin:slash', 2, 'prompt_ready');
    // The old gen-1 settled edge is fenced by the owner monotonic check.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 7)).toBe(false);
    // The new gen-2 choke hold blocks gen-2 idle before its episode/terminal edge.
    const obsGen2: AutoCompactObservation = { ...h.observation, workerGeneration: 2 };
    h.coordinator.observe(obsGen2);
    expect(vi.getTimerCount()).toBe(1); // hold TTL only
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it('preserved worker hold refreshes since so lazy TTL does not expire early (R23 review 6210972915 P2-3)', () => {
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    vi.advanceTimersByTime(540_000); // 9 minutes
    // Same-gen daemon choke hits the preserve branch and refreshes the window.
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    vi.advanceTimersByTime(120_000); // +2 min (11 min after the original begin)
    // A late idle observation must still be blocked by the refreshed hold.
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1); // hold TTL only; no compact debounce armed
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).not.toHaveBeenCalled();
    // The worker's own settled edge still releases.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 7)).toBe(true);
  });

  it('TTL replay rebuilds threshold/percent from live readers after config change (R20 review 6210768219 P2-3)', () => {
    const h = makeTeardownHarness();
    let threshold = 90;
    let percent = 95;
    const obs: AutoCompactObservation = {
      sessionId: 's1', idle: true, workerGeneration: 1, threshold,
      readThreshold: () => threshold,
      readPercent: () => percent,
      readCurrentWorkerGeneration: () => 1,
      eligible: () => true, blockers: () => [], trigger: h.trigger,
    };
    h.coordinator.observe(obs);
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    // Config lowers the threshold while the current percent is below the old gate.
    threshold = 75;
    percent = 80;
    vi.advanceTimersByTime(AUTO_COMPACT_RESTART_HOLD_MAX_MS + 1); // TTL backstop replays
    expect(vi.getTimerCount()).toBe(1); // replayed observation armed a fresh debounce
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('stale episode verified settled cannot release the current settled hold (R14 review 6209964262)', () => {
    const h = makeTeardownHarness();
    // Current upgrade episode 11 owns a verification-gated hold.
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 11);
    // Old episode 10's verified settled carries its stale token -> denied.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 10)).toBe(false);
    h.coordinator.observe(h.observation); // still held -> no compact arm
    expect(vi.getTimerCount()).toBe(1); // hold TTL backstop only
    // A generation-older token is also denied by the monotonic owner check.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 0, 11)).toBe(false);
    // Current episode's settled releases (TTL cleared); idle arms debounce.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 11)).toBe(true);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('stale episode failed settled cannot reclassify the current hold; matching episode can (R14 review 6209964262)', () => {
    const h = makeTeardownHarness();
    h.coordinator.holdArm('s1', 'upgrade', 1, 'settled', 11);
    // Old episode's failed terminal must not reclassify the current hold.
    expect(h.coordinator.reclassifyHoldForRecovery('s1', 1, 10)).toBe(false);
    // Hold stays verification-gated: prompt_ready release still denied.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 11)).toBe(false);
    // Current episode's failed terminal reclassifies to recovery class and
    // arms the failed-episode ready barrier.
    expect(h.coordinator.reclassifyHoldForRecovery('s1', 1, 11)).toBe(true);
    // The failed episode's own prompt_ready is barred (R15 P2-3).
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 11)).toBe(false);
    // A new recovery episode begins (replaces the hold) and its ready releases.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:recovery', 1, 'prompt_ready', 12);
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 12)).toBe(true);
  });
});

describe('auto-compact blocker transient classification', () => {
  const transient: AutoCompactBlocker[] = [
    'stream_card_pending',
    'turn_starting',
    'idle_compact_in_flight',
    'transferring',
    'protected_mutation',
    'pending_turns',
    'pending_prompt',
    'pending_raw_input',
    'pending_follow_up_input',
    'queued_activation',
    'cascade_in_flight',
    'final_delivery_in_flight',
    'background_tasks',
    'away_summary_pending',
  ];
  const durable: AutoCompactBlocker[] = [
    'session_inactive',
    'no_worker',
    'worker_not_ready',
    'cli_not_ready',
    'not_idle',
    'pending_ask',
    'awaiting_authorization',
    'usage_limited',
    'agent_attention',
    'adopted',
    'headless',
    'vc_meeting_receiver',
    'remote_runner',
    'compact_unsupported',
  ];

  it.each(transient)('classifies %s as self-clearing and retryable', (blocker) => {
    expect(isTransientAutoCompactBlocker(blocker)).toBe(true);
  });

  it.each(durable)('classifies %s as durable and non-retryable', (blocker) => {
    expect(isTransientAutoCompactBlocker(blocker)).toBe(false);
  });

  it('partitions every gate produced from a fully blocked snapshot', () => {
    const fullyBlocked: AutoCompactEligibilitySnapshot = {
      sessionActive: false,
      workerAlive: false,
      workerReady: false,
      cliReady: false,
      idle: false,
      streamCardSettled: false,
      turnStarting: true,
      idleCompactInFlight: true,
      pendingAsk: true,
      awaitingAuthorization: true,
      transferring: true,
      protectedMutation: true,
      pendingTurns: true,
      pendingPrompt: true,
      pendingRawInput: true,
      pendingFollowUpInput: true,
      queuedActivationCount: 1,
      cascadeInFlight: true,
      usageLimited: true,
      agentAttention: true,
      finalDeliveriesInFlight: 1,
      backgroundTaskCount: 1,
      awaySummaryPending: true,
      adopted: true,
      headless: true,
      vcMeetingReceiver: true,
      remoteRunner: true,
      supportsCompact: false,
    };
    const gateNames = autoCompactBlockers(fullyBlocked);
    expect(gateNames.sort()).toEqual([...transient, ...durable].sort());
    // The two classification lists must themselves be disjoint and complete.
    expect(new Set([...transient, ...durable]).size).toBe(transient.length + durable.length);
  });
});

describe('isAutoCompactEligible', () => {
  const eligible: AutoCompactEligibilitySnapshot = {
    sessionActive: true,
    workerAlive: true,
    workerReady: true,
    cliReady: true,
    idle: true,
    streamCardSettled: true,
    transferring: false,
    protectedMutation: false,
    pendingTurns: false,
    pendingPrompt: false,
    pendingRawInput: false,
    pendingFollowUpInput: false,
    queuedActivationCount: 0,
    cascadeInFlight: false,
    usageLimited: false,
    agentAttention: false,
    finalDeliveriesInFlight: 0,
    backgroundTaskCount: 0,
    awaySummaryPending: false,
    adopted: false,
    headless: false,
    vcMeetingReceiver: false,
    remoteRunner: false,
    supportsCompact: true,
  };

  it('admits only the fully idle local session', () => {
    expect(isAutoCompactEligible(eligible)).toBe(true);
  });

  it.each([
    ['sessionActive', false],
    ['workerAlive', false],
    ['workerReady', false],
    ['cliReady', false],
    ['idle', false],
    ['streamCardSettled', false],
    ['turnStarting', true],
    ['idleCompactInFlight', true],
    ['pendingAsk', true],
    ['awaitingAuthorization', true],
    ['transferring', true],
    ['protectedMutation', true],
    ['pendingTurns', true],
    ['pendingPrompt', true],
    ['pendingRawInput', true],
    ['pendingFollowUpInput', true],
    ['queuedActivationCount', 1],
    ['cascadeInFlight', true],
    ['usageLimited', true],
    ['agentAttention', true],
    ['finalDeliveriesInFlight', 1],
    ['awaySummaryPending', true],
    ['adopted', true],
    ['headless', true],
    ['vcMeetingReceiver', true],
    ['remoteRunner', true],
    ['supportsCompact', false],
  ] satisfies Array<[keyof AutoCompactEligibilitySnapshot, boolean | number]>) (
    'rejects when %s is %s',
    (key, value) => {
      expect(isAutoCompactEligible({ ...eligible, [key]: value })).toBe(false);
    },
  );

  it('admits background work on an idle session: /compact rewrites the conversation, not the CLI process', () => {
    // A CI / release watcher shell (or a Monitor, or an earlier prompt's
    // background agent) lives in the CLI process. The tasks keep running and
    // their notification is delivered into the compacted conversation as
    // before. Waiting for them kept a watcher that runs for hours from ever
    // being compacted.
    expect(isAutoCompactEligible({ ...eligible, backgroundTaskCount: 1 })).toBe(true);
    expect(autoCompactBlockers({ ...eligible, backgroundTaskCount: 1 })).toEqual(['background_tasks']);
    expect(autoCompactBlockingBlockers({ ...eligible, backgroundTaskCount: 1 })).toEqual([]);
    // A busy session is still never compacted, background work or not.
    expect(isAutoCompactEligible({ ...eligible, backgroundTaskCount: 1, idle: false })).toBe(false);
    // A human gate is never tolerated.
    expect(isAutoCompactEligible({ ...eligible, backgroundTaskCount: 1, pendingAsk: true })).toBe(false);
    expect(isAutoCompactEligible({ ...eligible, backgroundTaskCount: 1, awaitingAuthorization: true })).toBe(false);
  });
});

describe('away-summary maintenance deferral', () => {
  it.each([
    ['threshold', 'auto-compact:abc'],
    ['idle', 'auto-compact:idle:abc'],
  ])('defers %s compact before focus restoration while recap is active', (_name, turnId) => {
    expect(shouldDeferAutoCompactForAwaySummary({ type: 'raw_input', turnId, requireSafeComposer: true }, true)).toBe(true);
  });

  it('does not defer human input or compact after the recap settles', () => {
    expect(shouldDeferAutoCompactForAwaySummary({ type: 'raw_input', turnId: 'om_human', requireSafeComposer: true }, true)).toBe(false);
    expect(shouldDeferAutoCompactForAwaySummary({ type: 'message', turnId: 'auto-compact:abc', requireSafeComposer: true }, true)).toBe(false);
    expect(shouldDeferAutoCompactForAwaySummary({ type: 'raw_input', turnId: 'auto-compact:abc', requireSafeComposer: true }, false)).toBe(false);
    expect(shouldDeferAutoCompactForAwaySummary({ type: 'raw_input', turnId: 'auto-compact:abc' }, true)).toBe(false);
  });
});

describe('supportsNativeAutoCompact', () => {
  it('admits only CLIs with a confirmed native compact command', () => {
    expect(supportsNativeAutoCompact('claude-code')).toBe(true);
    expect(supportsNativeAutoCompact('codex')).toBe(true);
    expect(supportsNativeAutoCompact('traex')).toBe(false);
    expect(supportsNativeAutoCompact('grok')).toBe(false);
    expect(supportsNativeAutoCompact('seed')).toBe(false);
    expect(supportsNativeAutoCompact('relay')).toBe(false);
    expect(supportsNativeAutoCompact('opencode')).toBe(false);
    expect(supportsNativeAutoCompact('cursor')).toBe(false);
  });

  it('limits Codex unattended compaction to terminal-input tmux and hc sessions', () => {
    expect(supportsNativeAutoCompactRuntime('codex', 'tmux', false)).toBe(true);
    expect(supportsNativeAutoCompactRuntime('codex', 'hc', false)).toBe(true);
    expect(supportsNativeAutoCompactRuntime('codex', 'hc', true)).toBe(false);
    expect(supportsNativeAutoCompactRuntime('codex', 'zmx', false)).toBe(false);
    expect(supportsNativeAutoCompactRuntime('codex', 'pty', false)).toBe(false);
    expect(supportsNativeAutoCompactRuntime('codex', 'zellij', false)).toBe(false);
    expect(supportsNativeAutoCompactRuntime('codex', 'herdr', false)).toBe(false);
    expect(supportsNativeAutoCompactRuntime('codex', 'tmux', true)).toBe(false);
    expect(supportsNativeAutoCompactRuntime('claude-code', 'pty', false)).toBe(true);
  });
});

describe('settleAutoCompactSafeComposerRefusal', () => {
  it('clears only the matching synthetic turn pending marker', () => {
    const projection = {
      streamCardPending: true,
      streamCardPendingTurnId: 'auto-compact:abc',
    };
    expect(settleAutoCompactSafeComposerRefusal(projection, {
      turnId: 'auto-compact:abc', status: 'failed', errorCode: 'safe_composer_required',
    })).toBe(true);
    expect(projection).toEqual({
      streamCardPending: false,
      streamCardPendingTurnId: undefined,
    });
  });

  it.each([
    ['human turn', { turnId: 'om_123', status: 'failed', errorCode: 'safe_composer_required' }],
    ['other failure', { turnId: 'auto-compact:abc', status: 'failed', errorCode: 'worker_failed' }],
    ['completed turn', { turnId: 'auto-compact:abc', status: 'completed' }],
  ])('leaves the projection unchanged for %s', (_name, terminal) => {
    const projection = {
      streamCardPending: true,
      streamCardPendingTurnId: 'auto-compact:abc',
    };
    expect(settleAutoCompactSafeComposerRefusal(projection, terminal)).toBe(false);
    expect(projection).toEqual({
      streamCardPending: true,
      streamCardPendingTurnId: 'auto-compact:abc',
    });
  });
});

describe('auto-compact unattended worker write gate', () => {
  const RULE = '─'.repeat(80);
  const COMPOSER = [RULE, '❯ ', RULE].join('\n');
  const PERMISSION_DIALOG = [
    '⏺ BOTMUX_NOTHING_TO_SEND',
    '',
    RULE,
    ' Bash command',
    '',
    '   rm -rf build',
    '   Clean the build directory',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    "   2. Yes, and don't ask again for rm commands in this project",
    '   3. No, and tell Claude what to do differently (esc)',
    '',
    ' Esc to cancel · Tab to amend',
  ].join('\n');
  const CODEX_COMPOSER = readFileSync(
    new URL('./fixtures/codex-startup/zmx-history-initialized.txt', import.meta.url),
    'utf8',
  );

  function codexInputState(viewport: string, cursorX = 2) {
    const lines = viewport.split(/\r?\n/);
    const cursorY = lines.findIndex(line => /^\s*[›»]/.test(line));
    if (cursorY < 0) throw new Error('fixture has no Codex composer');
    return { viewport, cursor: { x: cursorX, y: cursorY } };
  }

  function harness(overrides: Record<string, unknown> = {}) {
    const scope: Record<string, any> = {
      renderer: rendererShowing(COMPOSER),
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      readUnattendedComposerScreen,
      webResizedBackendGrid: undefined,
      promptCacheKeepaliveRefusal,
      backend: {},
      cliAdapter: { readyPattern: /❯/ },
      cliRestartInProgress: false,
      isPromptReady: true,
      tuiPromptBlocking: false,
      bareShellLaunchBlocked: false,
      isFlushing: false,
      injectionFlushing: false,
      pendingMessages: [],
      pendingRawInputs: [],
      pendingInjections: [],
      pendingSessionRename: null,
      lastInitConfig: { cliId: 'claude-code' },
      awaySummaryFocus: { isActive: false },
      ...overrides,
    };
    // The worker's own screen choice, over whatever backend / renderer this case has.
    scope.unattendedComposerScreen ??= loadWorkerFunction<() => unknown>('unattendedComposerScreen', scope);
    scope.shouldDeferAutoCompactForAwaySummary = shouldDeferAutoCompactForAwaySummary;
    scope.deferAutoCompactForAwaySummary = loadWorkerFunction('deferAutoCompactForAwaySummary', scope);
    const refuseWithScreen = loadWorkerFunction<(msg: { type?: string; turnId?: string; requireSafeComposer?: true }) => { refusal: string } | undefined>(
      'unattendedRawInputRefusal',
      scope,
    );
    const refuse = (msg: { type?: string; turnId?: string; requireSafeComposer?: true }) => refuseWithScreen(msg)?.refusal;
    return { refuse, scope };
  }

  it('leaves ordinary human raw input unchanged', () => {
    const { refuse, scope } = harness({ renderer: undefined, backend: undefined });
    expect(refuse({})).toBeUndefined();
    expect(scope.backendScreenEvidenceIsAuthoritativeForMutation).toBeDefined();
  });

  it('admits unattended input only with a live empty framed composer', () => {
    const { refuse, scope } = harness();
    expect(refuse({ requireSafeComposer: true })).toBeUndefined();
    expect(scope.renderer.viewportCells).toHaveBeenCalled();
  });

  it.each(['auto-compact:abc', 'auto-compact:idle:abc'])('refuses %s before screen probing while recap is active', (turnId) => {
    const { refuse, scope } = harness({ awaySummaryFocus: { isActive: true } });
    expect(refuse({ type: 'raw_input', turnId, requireSafeComposer: true })).toBe('away_summary_pending');
    expect(scope.renderer.viewportCells).not.toHaveBeenCalled();
  });

  it('allows automatic compact after recap settles and leaves manual input immediate', () => {
    expect(harness().refuse({ type: 'raw_input', turnId: 'auto-compact:abc', requireSafeComposer: true })).toBeUndefined();
    expect(harness({ awaySummaryFocus: { isActive: true } }).refuse({ type: 'raw_input', turnId: 'om_human', requireSafeComposer: true })).toBeUndefined();
  });

  it('refuses a permission selector even though it contains the ready pattern', () => {
    const { refuse } = harness({ renderer: rendererShowing(PERMISSION_DIALOG) });
    expect(refuse({ requireSafeComposer: true })).toBe('action_prompt_open');
  });

  it("judges the pane's own capture over a renderer that disagrees with it", () => {
    const { refuse, scope } = harness({
      renderer: rendererShowing(PERMISSION_DIALOG),
      backend: { captureViewportCells: () => cellsOf(COMPOSER), getPaneSize: () => ({ cols: 214, rows: 62 }) },
    });
    expect(refuse({ requireSafeComposer: true })).toBeUndefined();
    expect(scope.renderer.viewportCells).not.toHaveBeenCalled();
    // And the other way round: the pane shows the dialog, the stale renderer an empty box.
    expect(harness({
      renderer: rendererShowing(COMPOSER),
      backend: { captureViewportCells: () => cellsOf(PERMISSION_DIALOG) },
    }).refuse({ requireSafeComposer: true })).toBe('action_prompt_open');
  });

  it('after a web terminal resized a renderer-only backend, its renderer is no evidence', () => {
    const backend = {};
    const { refuse } = harness({ backend, webResizedBackendGrid: { backend, cols: 214, rows: 62 } });
    expect(refuse({ requireSafeComposer: true })).toBe('no_screen_evidence');
    // A resize recorded for an earlier backend (CLI restarted since) does not count.
    expect(harness({ webResizedBackendGrid: { backend: {}, cols: 214, rows: 62 } }).refuse({ requireSafeComposer: true })).toBeUndefined();
  });

  it('a failed pane capture fails closed instead of trusting the renderer', () => {
    const { refuse } = harness({ backend: { captureViewportCells: () => null } });
    expect(refuse({ requireSafeComposer: true })).toBe('no_screen_evidence');
  });

  it('admits the real Codex fixture without letting its footer steal the composer anchor', () => {
    const state = codexInputState(CODEX_COMPOSER);
    const { refuse } = harness({
      lastInitConfig: { cliId: 'codex' },
      backend: { captureInputState: () => state },
      cliAdapter: { readyPattern: /[›»](?!\s*\d+\.)|\d+% left/ },
    });
    expect(refuse({ requireSafeComposer: true })).toBeUndefined();
  });

  it('rejects real-gap Codex busy state but ignores identical historical scrollback', () => {
    const codexRefusal = (viewport: string) => {
      const state = codexInputState(viewport);
      return harness({
        lastInitConfig: { cliId: 'codex' },
        backend: { captureInputState: () => state },
        cliAdapter: { readyPattern: /[›»](?!\s*\d+\.)|\d+% left/ },
      }).refuse({ requireSafeComposer: true });
    };
    const withStatusGap = (status: string, gap: number) => {
      const lines = CODEX_COMPOSER.split(/\r?\n/);
      const composerY = lines.findIndex(line => /^\s*[›»]/.test(line));
      lines[composerY - gap] = status;
      return lines.join('\n');
    };
    const historical = withStatusGap('◆ Queued for capacity (51s…)', 8);
    const queuedAtNativeGap = withStatusGap('◆ Queued for capacity (51s…)', 2);
    const resumingAtNativeGap = withStatusGap('• Resuming session…', 3);

    expect(codexRefusal(historical)).toBeUndefined();
    expect(codexRefusal(queuedAtNativeGap)).toBe('prompt_not_framed');
    expect(codexRefusal(resumingAtNativeGap)).toBe('prompt_not_framed');
  });

  it('fails closed for a Codex draft, picker, or missing cursor evidence', () => {
    const draft = CODEX_COMPOSER.replace('› Ask Codex to do anything', '› delete everything');
    const picker = CODEX_COMPOSER.replace('› Ask Codex to do anything', '› 1. Continue');
    const codexHarness = (state: ReturnType<typeof codexInputState> | undefined) => harness({
      lastInitConfig: { cliId: 'codex' },
      backend: state ? { captureInputState: () => state } : {},
      cliAdapter: { readyPattern: /[›»](?!\s*\d+\.)|\d+% left/ },
    }).refuse({ requireSafeComposer: true });

    expect(codexHarness(codexInputState(draft, 20))).toBe('composer_not_empty');
    // Cursor-at-Home defeats the coarse cursor-only detector; the exact
    // placeholder/footer proof must still reject this non-empty draft.
    expect(codexHarness(codexInputState(draft))).toBe('prompt_not_framed');
    expect(codexHarness(codexInputState(picker))).toBe('prompt_not_framed');
    expect(codexHarness(undefined)).toBe('no_screen_evidence');
  });

  it.each([
    ['missing backend', { backend: undefined }, 'no_backend'],
    ['missing adapter', { cliAdapter: undefined }, 'no_backend'],
    ['restart', { cliRestartInProgress: true }, 'restarting'],
    ['prompt not ready', { isPromptReady: false }, 'prompt_not_ready'],
    ['TUI prompt', { tuiPromptBlocking: true }, 'tui_prompt_open'],
    ['bare shell', { bareShellLaunchBlocked: true }, 'bare_shell'],
    ['message flush', { isFlushing: true }, 'input_pending'],
    ['injection flush', { injectionFlushing: true }, 'input_pending'],
    ['queued message', { pendingMessages: [{}] }, 'input_pending'],
    ['queued raw input', { pendingRawInputs: [{}] }, 'input_pending'],
    ['queued injection', { pendingInjections: [{}] }, 'input_pending'],
    ['queued rename', { pendingSessionRename: {} }, 'input_pending'],
    ['non-authoritative backend', { backendScreenEvidenceIsAuthoritativeForMutation: () => false }, 'no_screen_evidence'],
    ['missing renderer', { renderer: undefined }, 'no_screen_evidence'],
    ['missing ready pattern', { cliAdapter: {} }, 'no_screen_evidence'],
  ] as const)('fails closed for %s', (_name, override, reason) => {
    const { refuse } = harness(override);
    expect(refuse({ requireSafeComposer: true })).toBe(reason);
  });

  // 源码结构护栏(K4)：无人值守标志必须跨 daemon/worker IPC 接线，session close /
  // worker 退出 / idle 挂起必须清理协调器状态，跳过诊断与 blocker 投影必须接线。
  it('keeps the daemon-to-worker and close cleanup wiring as a K4 structural guard', () => {
    const daemon = readFileSync(new URL('../src/daemon.ts', import.meta.url), 'utf8');
    const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
    const workerPool = readFileSync(new URL('../src/core/worker-pool.ts', import.meta.url), 'utf8');
    const types = readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8');
    expect(daemon).toContain('requireSafeComposer: true');
    expect(worker).toContain('const unattendedRefusal = unattendedRawInputRefusal(msg)');
    expect(worker).toMatch(/emitTurnTerminal\(msg\.turnId, 'failed', 'safe_composer_required',[^;]*unattendedRefusal\.refusal\)/);
    expect(worker).toContain('codexInputState = backend.captureInputState?.()');
    expect(workerPool).toContain('settleAutoCompactSafeComposerRefusal(ds, msg)');
    expect(daemon).toContain('autoCompactCoordinator.cancel(session.sessionId)');
    // Fire-time blocker projection + one-line skip diagnostics feed the coordinator.
    // The projection is the blocking view (the tolerated exclusions are already
    // out of the way), so the skip log names only what really held it back.
    expect(daemon).toContain('blockers: () => autoCompactBlockingBlockers(autoCompactSnapshot(ds))');
    expect(daemon).toContain('formatAutoCompactSkipLog(event)');
    // Three exit/transfer boundaries tear down via the generation-token
    // cancelArm call text: onCliExit, onWorkerExit, onTransferDetach. The
    // restart-begin boundary instead opens a restart-window hold (below).
    expect(daemon.split('autoCompactCoordinator.cancelArm(ds.session.sessionId, context.workerGeneration)').length - 1).toBe(3);
    // Sweep cleanup matches the suspended worker generation and keeps cooldown.
    expect(daemon).toContain('autoCompactCoordinator.cancelArm(entry.sessionId, entry.workerGeneration)');
    // Every armed chain records its owning worker generation for that match,
    // and each fire reads the live generation for the stale-arm fence.
    expect(daemon).toContain('workerGeneration: ds.workerGeneration');
    expect(daemon).toContain('readCurrentWorkerGeneration: () => ds.workerGeneration');
    // Restart-begin opens a hold that blocks late idle re-arms; the
    // replacement prompt_ready releases it via onCliReady.
    expect(daemon).toContain('autoCompactCoordinator.holdArm(');
    expect(daemon).toContain('autoCompactCoordinator.releaseArmHold(');
    expect(daemon).toContain('onCliReady(ds, context)');
    expect(daemon).toContain('onCliRestartSettled(ds, context)');
    // Restart-begin from a stale worker generation is ignored; upgrade holds
    // are released only on the verified settled edge, not intermediate ready.
    expect(daemon).toContain('context.workerGeneration !== ds.workerGeneration');
    expect(daemon).toContain("source.startsWith('codex_auto_upgrade')");
    expect(workerPool).toContain('callbacks?.onCliReady?.(');
    expect(workerPool).toContain('callbacks?.onCliRestartSettled?.(');
    expect(worker).toContain("type: 'cli_restart_settled'");
    // Episode correlation (R16): begin/ready/settled share a STABLE restart
    // episode token minted once per episode (restartEpisodeSeq), NOT the
    // per-spawn cliSpawnGeneration that keeps bumping during kill/spawn.
    expect(worker).toContain('let restartEpisodeSeq = 0;');
    expect(worker).toContain('let activeRestartEpisode = 0;');
    expect(worker).toContain('const restartEpisode = ++restartEpisodeSeq;');
    expect(worker).toContain('const upgradeEpisode = ++restartEpisodeSeq;');
    expect(worker).toContain("reason: `cli_restart:${reason}`, episode: restartEpisode");
    expect(worker).toContain("reason: 'codex_auto_upgrade', episode: upgradeEpisode");
    expect(worker).toContain("reason: `codex_auto_upgrade_restore_pass_${pass}`, episode: upgradeEpisode");
    // Five stable-episode stamps: the three prompt_ready emit sites, the
    // native-compact rejection/settled payload, and the claude_exit predecessor
    // tag (shared-client restart race, R16 follow-up).
    expect(worker.split('episode: activeRestartEpisode').length - 1).toBe(5);
    // cliGeneration (spawn counter) is still stamped on every ready for fences.
    expect(worker).toContain('cliGeneration: cliSpawnGeneration');
    expect(types).toContain('episode?: number;');
    expect(workerPool).toContain('episode: (msg as { episode?: number }).episode');
    expect(workerPool).toContain('cliGeneration: msg.cliGeneration, episode: msg.episode');
    expect(workerPool).toContain('context: { workerGeneration: number; cliGeneration?: number; episode?: number }');
    // Daemon prompt_ready release correlates with the stable episode token.
    expect(daemon).toContain("'prompt_ready',\n        context.workerGeneration,\n        context.episode,");
    // R15: cli_restart_settled carries the same episode ownership through the
    // type union, both worker terminals, pool routing/context and every daemon
    // release/reclassify call (not only prompt_ready).
    expect(types).toContain("| { type: 'cli_restart_settled'; outcome: 'verified_ready' | 'failed' | 'aborted' | 'superseded'; reason?: string; episode?: number }");
    expect(worker).toContain("type: 'cli_restart_settled', outcome: 'verified_ready', reason: 'codex_auto_upgrade', episode: upgradeEpisode");
    expect(worker).toContain("type: 'cli_restart_settled', outcome: 'failed', reason: 'codex_auto_upgrade', episode: upgradeEpisode");
    expect(workerPool).toContain('outcome: string; reason?: string; episode?: number');
    expect(workerPool).toContain('const settled = msg as { outcome?: string; reason?: string; episode?: number };');
    expect(workerPool).toContain('episode: settled.episode,');
    expect(daemon.split("'settled',\n          context.workerGeneration,\n          context.episode,").length - 1).toBe(2);
    expect(daemon).toContain('reclassifyHoldForRecovery(\n          ds.session.sessionId,\n          context.workerGeneration,\n          context.episode,');
    // Coordinator state machine: failed reclassify bars the failed episode's
    // own ready; cross-generation release supersedes local episode tokens.
    const autoCompact = readFileSync(new URL('../src/core/auto-compact.ts', import.meta.url), 'utf8');
    expect(autoCompact).toContain('recoveryAwaitNewEpisode');
    expect(autoCompact).toContain('episodeTokenMatchesHold');
    // R18: episode-less holdArm carries the prior token forward; the stale
    // takeover exit predicate is exported and used by the daemon exit hook.
    expect(autoCompact).toContain('episodeToken: episodeToken ?? existingHold?.episodeToken');
    expect(autoCompact).toContain('export function isStaleTakeoverExitToken');
    expect(daemon).toContain('isStaleTakeoverExitToken(context.workerGeneration, context.currentWorker, ds.workerGeneration)');
    // R18 P2-3: untouched failed restart_result routes to the abort callback
    // (second invocation site; the first is the requestSessionRestart catch).
    expect(workerPool).toContain("restartSettled && msg.status === 'failed' && msg.untouched");
    expect(workerPool.split('callbacks?.onSessionRestartAborted?.(').length - 1).toBe(2);
    expect(daemon).toContain('onSessionRestartAborted(ds, context)');
    // R19: await-worker-episode barrier, authoritative abort seam, and the
    // untouched-readiness snapshot restoration in the pool.
    expect(autoCompact).toContain('awaitWorkerEpisode');
    expect(autoCompact).toContain('abortRestartHold(sessionId: string, ownerGeneration?: number)');
    // R20: the await barrier excludes worker-emitted reason prefixes so legacy
    // episode-less cli_restart begins keep tolerant token-less release.
    expect(autoCompact).toContain('export function isWorkerEmittedRestartBeginReason');
    expect(autoCompact).toContain('awaitWorkerEpisode: episodeToken === undefined && !isWorkerEmittedRestartBeginReason(reason)');
    // R22: TTL replay refreshes threshold/percent from readers; abort only
    // clears await holds; correlated success settles await holds; daemon and
    // pool wire the new success callback.
    expect(autoCompact).toContain('threshold: cached.readThreshold ? cached.readThreshold() : cached.threshold');
    expect(autoCompact).toContain('if (hold.awaitWorkerEpisode !== true) return false;');
    expect(autoCompact).toContain('settleAwaitingRestartHold(sessionId: string, ownerGeneration?: number)');
    expect(daemon).toContain('autoCompactCoordinator.abortRestartHold(');
    expect(daemon).toContain('autoCompactCoordinator.settleAwaitingRestartHold(');
    expect(workerPool).toContain('onSessionRestartSucceeded?: (');
    expect(workerPool).toContain('callbacks?.onSessionRestartSucceeded?.(');
    // R23/R24: per-attempt readiness snapshots are reclaimed on terminal
    // observer notifications, but a joinable uncertain timeout keeps them for
    // the late receipt (activeAttemptId distinguishes the two).
    expect(workerPool).toContain('joinableUncertainTimeout');
    expect(workerPool).toContain('untouchedRestartReadiness');
    expect(workerPool).toContain('untouchedRestartReadiness.set(attemptId, {');
    expect(workerPool).toContain('workerReady: !!ds.workerReady, cliReady: !!ds.cliReady');
    expect(workerPool).toContain("agyEffort: ds.session.cliId === 'antigravity' ? pinEffort.reasoningEffort : undefined");
    expect(daemon).toContain('reclassifyHoldForRecovery(');
    expect(workerPool).toContain('callbacks?.onSessionRestartAborted?.(');
    // The daemon implements the lifecycle hooks.
    expect(daemon).toContain('onSessionRestartBegin(ds, context)');
    expect(daemon).toContain('onTransferDetach(ds, context)');
    // worker-pool invokes those hooks at the shared choke points.
    expect(workerPool).toContain('callbacks?.onSessionRestartBegin?.(');
    expect(workerPool).toContain('callbacks?.onTransferDetach?.(');
    // Worker-side CLI restarts that suppress claude_exit (shared
    // restartCliProcess and Codex auto-upgrade) emit the cli_restart_begin
    // IPC; the pool routes it to the same restart-begin teardown callback.
    expect(worker).toContain("type: 'cli_restart_begin'");
    expect(worker).toContain("process.send?.({ type: 'cli_restart_begin'");
    // Every auto-upgrade restore pass (including convergence passes > 1)
    // announces its own incarnation teardown, not just the function entry.
    expect(worker).toContain('codex_auto_upgrade_restore_pass_');
    expect(workerPool).toContain("msg as WorkerToDaemon)?.type === 'cli_restart_begin'");
  });
});
