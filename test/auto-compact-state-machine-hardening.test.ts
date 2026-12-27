import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_COMPACT_RESTART_HOLD_MAX_MS,
  AutoCompactCoordinator,
  type AutoCompactBlocker,
  type AutoCompactObservation,
} from '../src/core/auto-compact.js';

interface TestHarness {
  coordinator: AutoCompactCoordinator;
  observation: AutoCompactObservation;
  trigger: ReturnType<typeof vi.fn>;
  onSkip: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
  setBlockers: (next: AutoCompactBlocker[]) => void;
  makeObs: (overrides?: Partial<AutoCompactObservation>) => AutoCompactObservation;
}

function createHarness(config: {
  delayMs?: number;
  cooldownMs?: number;
  retryDelayMs?: number;
  maxRetries?: number;
  generation?: number;
  blockers?: AutoCompactBlocker[];
} = {}): TestHarness {
  const trigger = vi.fn(() => true);
  const onSkip = vi.fn();
  const onError = vi.fn();
  let blockers: AutoCompactBlocker[] = config.blockers ?? [];
  const coordinator = new AutoCompactCoordinator(
    config.delayMs ?? 5_000,
    config.cooldownMs ?? 600_000,
    () => Date.now(),
    {
      retryDelayMs: config.retryDelayMs ?? 1_000,
      maxRetries: config.maxRetries ?? 3,
    },
  );
  const makeObs = (overrides: Partial<AutoCompactObservation> = {}): AutoCompactObservation => ({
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
    onError,
    ...overrides,
  });
  return {
    coordinator,
    observation: makeObs(),
    trigger,
    onSkip,
    onError,
    setBlockers: (next) => { blockers = next; },
    makeObs,
  };
}

describe('AutoCompactCoordinator callback reentrancy hardening', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('does not leak an orphan retry timer or dispatch when onSkip synchronously cancels the session', () => {
    const h = createHarness({ blockers: ['final_delivery_in_flight'] });
    const obs = h.makeObs({
      onSkip: (event) => {
        h.onSkip(event);
        h.coordinator.cancel('s1');
        h.setBlockers([]);
      },
    });

    h.coordinator.observe(obs);
    vi.advanceTimersByTime(5_000);

    expect(h.onSkip).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(60_000);
    expect(h.onSkip).toHaveBeenCalledTimes(1);
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it('does not let a cancelled arm clobber a brand-new session state created inside onSkip', () => {
    const h = createHarness({ blockers: ['pending_turns'] });
    const replacementTrigger = vi.fn(() => true);
    const replacementObs = h.makeObs({
      eligible: () => true,
      blockers: () => [],
      trigger: replacementTrigger,
      onSkip: h.onSkip,
    });
    const oldObs = h.makeObs({
      onSkip: (event) => {
        h.onSkip(event);
        h.coordinator.cancel('s1');
        h.coordinator.observe(replacementObs);
      },
    });

    h.coordinator.observe(oldObs);
    vi.advanceTimersByTime(5_000);

    // Only the newly armed replacement timer may exist.
    expect(vi.getTimerCount()).toBe(1);

    // At +1s (old retry cadence), nothing fires because the old arm was cancelled.
    vi.advanceTimersByTime(1_000);
    expect(h.trigger).not.toHaveBeenCalled();
    expect(replacementTrigger).not.toHaveBeenCalled();

    // At +5s from replacement arm, only replacement fires once.
    vi.advanceTimersByTime(4_000);
    expect(h.trigger).not.toHaveBeenCalled();
    expect(replacementTrigger).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not schedule a zombie retry timer when onSkip synchronously opens a restart hold', () => {
    const h = createHarness({ generation: 1, blockers: ['final_delivery_in_flight'] });
    const obs = h.makeObs({
      onSkip: (event) => {
        h.onSkip(event);
        h.coordinator.holdArm('s1', 'restart-begin:cli_restart:slash', 1, 'prompt_ready', 5);
        h.setBlockers([]);
      },
    });

    h.coordinator.observe(obs);
    vi.advanceTimersByTime(5_000);

    // Only the single hold TTL timer should exist; no retry timer attached.
    expect(vi.getTimerCount()).toBe(1);

    // Releasing the hold clears the TTL timer and leaves zero timers behind.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 5)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(30_000);
    expect(h.trigger).not.toHaveBeenCalled();
    expect(h.onSkip).toHaveBeenCalledTimes(1);
  });

  it('invalidates the current arm even if onSkip opens and immediately releases a hold', () => {
    const h = createHarness({ generation: 1, blockers: ['stream_card_pending'] });
    const obs = h.makeObs({
      onSkip: (event) => {
        h.onSkip(event);
        h.coordinator.holdArm('s1', 'restart-begin:cli_restart:slash', 1, 'prompt_ready', 5);
        h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 5);
        h.setBlockers([]);
      },
    });

    h.coordinator.observe(obs);
    vi.advanceTimersByTime(5_000);

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it('does not reschedule when onSkip synchronously calls cancelArm or observe(idle=false)', () => {
    for (const action of ['cancelArm', 'busy'] as const) {
      const h = createHarness({ generation: 1, blockers: ['pending_prompt'] });
      const obs = h.makeObs({
        onSkip: (event) => {
          h.onSkip(event);
          if (action === 'cancelArm') {
            h.coordinator.cancelArm('s1', 1);
          } else {
            h.coordinator.observe(h.makeObs({ idle: false }));
          }
          h.setBlockers([]);
        },
      });

      h.coordinator.observe(obs);
      vi.advanceTimersByTime(5_000);

      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(30_000);
      expect(h.trigger).not.toHaveBeenCalled();
      expect(h.onSkip).toHaveBeenCalledTimes(1);
    }
  });

  it('does not overwrite a newer generation timer armed synchronously inside onSkip', () => {
    const h = createHarness({ generation: 1, blockers: ['final_delivery_in_flight'] });
    const gen2Trigger = vi.fn(() => true);
    const gen2Obs = h.makeObs({
      workerGeneration: 2,
      eligible: () => true,
      blockers: () => [],
      trigger: gen2Trigger,
    });
    const gen1Obs = h.makeObs({
      workerGeneration: 1,
      onSkip: (event) => {
        h.onSkip(event);
        h.coordinator.observe(gen2Obs);
      },
    });

    h.coordinator.observe(gen1Obs);
    vi.advanceTimersByTime(5_000);

    // Exactly one timer (gen-2's 5s debounce); no dual-timer leak.
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(4_999);
    expect(h.trigger).not.toHaveBeenCalled();
    expect(gen2Trigger).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(h.trigger).not.toHaveBeenCalled();
    expect(gen2Trigger).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['readThreshold', 'cancel'],
    ['readThreshold', 'holdArm'],
    ['eligible', 'cancel'],
    ['eligible', 'holdArm'],
    ['eligible', 'cancelArm'],
    ['blockers', 'holdArm'],
    ['readCurrentWorkerGeneration', 'holdArm'],
  ] as const)(
    'does not dispatch trigger or claim cooldown when %s reentrantly invokes %s',
    (hook, mutation) => {
      const h = createHarness({ generation: 1 });
      const applyMutation = () => {
        if (mutation === 'cancel') {
          h.coordinator.cancel('s1');
        } else if (mutation === 'cancelArm') {
          h.coordinator.cancelArm('s1', 1);
        } else {
          h.coordinator.holdArm('s1', 'restart-begin:cli_restart:slash', 1, 'prompt_ready', 9);
        }
      };

      let firedOnce = false;
      const mutateOnce = () => {
        if (firedOnce) return;
        firedOnce = true;
        applyMutation();
      };

      const obs = h.makeObs({
        readCurrentWorkerGeneration: () => {
          if (hook === 'readCurrentWorkerGeneration') mutateOnce();
          return 1;
        },
        readThreshold: () => {
          if (hook === 'readThreshold') mutateOnce();
          return 75;
        },
        eligible: () => {
          if (hook === 'eligible') mutateOnce();
          return true;
        },
        blockers: () => {
          if (hook === 'blockers') mutateOnce();
          return [];
        },
      });

      h.coordinator.observe(obs);
      vi.advanceTimersByTime(5_000);

      expect(h.trigger).not.toHaveBeenCalled();
      expect(h.onError).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(mutation === 'holdArm' ? 1 : 0);

      // Cooldown must NOT have been claimed: after clearing any hold, a clean
      // observation can arm and dispatch immediately on its 5s debounce.
      if (mutation === 'holdArm') {
        expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 9)).toBe(true);
      }
      h.coordinator.observe(h.makeObs());
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(5_000);
      expect(h.trigger).toHaveBeenCalledTimes(1);
    },
  );
});

describe('AutoCompactCoordinator hold TTL replay exception isolation and hold identity', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(['readCurrentWorkerGeneration', 'readThreshold', 'readMaxTokens'] as const)(
    'isolates %s errors during hold TTL expiry, notifies onError, clears the hold, and recovers',
    (failingReader) => {
      const h = createHarness({ generation: 1 });
      let shouldThrow = false;
      const obs = h.makeObs({
        readCurrentWorkerGeneration: () => {
          if (failingReader === 'readCurrentWorkerGeneration' && shouldThrow) {
            throw new Error('live gen read boom');
          }
          return 1;
        },
        readThreshold: () => {
          if (failingReader === 'readThreshold' && shouldThrow) {
            throw new Error('threshold read boom');
          }
          return 75;
        },
        readMaxTokens: () => {
          if (failingReader === 'readMaxTokens' && shouldThrow) {
            throw new Error('maxTokens read boom');
          }
          return 100_000;
        },
        readUsedTokens: () => 120_000,
      });

      h.coordinator.observe(obs);
      h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
      shouldThrow = true;

      expect(() => vi.advanceTimersByTime(AUTO_COMPACT_RESTART_HOLD_MAX_MS + 1)).not.toThrow();
      expect(h.onError).toHaveBeenCalledTimes(1);
      expect(h.onError.mock.calls[0][0]).toBeInstanceOf(Error);
      expect(vi.getTimerCount()).toBe(0);

      // The expired hold was already cleared, so a later healthy observation arms cleanly.
      shouldThrow = false;
      h.coordinator.observe(obs);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(5_000);
      expect(h.trigger).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves prior cooldown when hold TTL replay throws in a reader', () => {
    const h = createHarness({ generation: 1, cooldownMs: 1_200_000 });
    let failThreshold = false;
    const obs = h.makeObs({
      readThreshold: () => {
        if (failThreshold) throw new Error('store temporarily closed');
        return 75;
      },
    });

    // Dispatch once to claim the 20-minute cooldown.
    h.coordinator.observe(obs);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);

    // Hold expires 10 minutes later (still inside the 20-minute cooldown).
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    failThreshold = true;
    expect(() => vi.advanceTimersByTime(AUTO_COMPACT_RESTART_HOLD_MAX_MS + 1)).not.toThrow();
    expect(h.onError).toHaveBeenCalledTimes(1);

    // Cooldown state survived the failed TTL replay (session was not wiped).
    failThreshold = false;
    h.coordinator.observe(obs);
    expect(vi.getTimerCount()).toBe(0);

    // After the remaining cooldown elapses, a new observation arms normally.
    vi.advanceTimersByTime(600_000);
    h.coordinator.observe(obs);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('does not resurrect a session cancelled synchronously inside TTL replay readers', () => {
    const h = createHarness({ generation: 1 });
    let cancelOnReplay = false;
    const obs = h.makeObs({
      readThreshold: () => {
        if (cancelOnReplay) h.coordinator.cancel('s1');
        return 75;
      },
    });

    h.coordinator.observe(obs);
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    cancelOnReplay = true;

    vi.advanceTimersByTime(AUTO_COMPACT_RESTART_HOLD_MAX_MS + 1);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(10_000);
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it('binds TTL expiry to the current hold instance so a superseded hold callback cannot clear a newer hold', () => {
    const h = createHarness({ generation: 1 });
    h.coordinator.observe(h.observation);

    // Open hold #1, then replace it with hold #2 after 9 minutes.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:first', 1, 'prompt_ready', 1);
    vi.advanceTimersByTime(9 * 60_000);
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:second', 1, 'prompt_ready', 2);

    // Advance past hold #1's original 10-minute deadline (t = 11m total, 2m into hold #2).
    vi.advanceTimersByTime(2 * 60_000);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1); // hold #2 TTL only; not re-armed
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).not.toHaveBeenCalled();

    // Advance to hold #2's own 10-minute deadline (2m + 5s already elapsed -> +7m55s):
    // hold #2 now expires and replays the 5s compact debounce.
    vi.advanceTimersByTime(8 * 60_000 - 5_000);
    expect(vi.getTimerCount()).toBe(1); // replayed compact debounce
    expect(h.trigger).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('ignores an out-of-order stale TTL callback even if the underlying timer fires after hold replacement', () => {
    const capturedCallbacks: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === AUTO_COMPACT_RESTART_HOLD_MAX_MS) {
        capturedCallbacks.push(() => fn(...args));
      }
      return realSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);

    try {
      const h = createHarness({ generation: 1 });
      h.coordinator.observe(h.observation);
      h.coordinator.holdArm('s1', 'restart-begin:cli_restart:first', 1, 'prompt_ready', 1);
      h.coordinator.holdArm('s1', 'restart-begin:cli_restart:second', 1, 'prompt_ready', 2);
      expect(capturedCallbacks).toHaveLength(2);

      // Simulate hold #1's stale callback firing after hold #2 replaced it.
      capturedCallbacks[0]();

      // Hold #2 must still be active and block observations.
      h.coordinator.observe(h.observation);
      expect(vi.getTimerCount()).toBe(1);
      expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 2)).toBe(true);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});

describe('AutoCompactCoordinator monotonic worker generation defense', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('ignores a stale-generation holdArm when a newer generation is already armed with no active hold', () => {
    const h = createHarness({ generation: 2 });
    h.coordinator.observe(h.observation); // gen-2 arm pending, no hold
    expect(vi.getTimerCount()).toBe(1);

    // Delayed IPC from old worker gen-1 must not kill gen-2's timer or install a hold.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:late', 1, 'prompt_ready', 1);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale-generation holdArm after a newer generation has already recorded ownership', () => {
    const h = createHarness({ generation: 2, cooldownMs: 10_000 });
    h.coordinator.observe(h.observation);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);

    // Stale gen-1 holdArm arrives after gen-2 fired; must be ignored.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:late', 1, 'prompt_ready', 1);
    expect(vi.getTimerCount()).toBe(0);

    // Once cooldown finishes, gen-2 arms immediately without waiting 10m for a bogus gen-1 hold.
    vi.advanceTimersByTime(10_000);
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(2);
  });

  it('ignores stale-generation idle and busy observations so they cannot clobber a newer generation arm', () => {
    const h = createHarness({ generation: 2 });
    const gen2Trigger = vi.fn(() => true);
    const gen1Trigger = vi.fn(() => true);
    const gen2Obs = h.makeObs({ workerGeneration: 2, trigger: gen2Trigger });

    h.coordinator.observe(gen2Obs);
    expect(vi.getTimerCount()).toBe(1);

    // Stale gen-1 idle observation must not destroy gen-2's timer or roll state.generation back to 1.
    vi.advanceTimersByTime(2_000);
    h.coordinator.observe(h.makeObs({ workerGeneration: 1, idle: true, trigger: gen1Trigger }));

    // Stale gen-1 busy observation must not cancelArm gen-2's timer.
    h.coordinator.observe(h.makeObs({ workerGeneration: 1, idle: false, trigger: gen1Trigger }));

    // Stale gen-1 invalid-threshold observation must not cancel gen-2's state.
    h.coordinator.observe(h.makeObs({ workerGeneration: 1, threshold: undefined, trigger: gen1Trigger }));

    // Confirm state.generation remained 2: gen-1 teardown cannot cancel the timer.
    h.coordinator.cancelArm('s1', 1);
    expect(vi.getTimerCount()).toBe(1);

    // Gen-2 fires on its original 5s deadline.
    vi.advanceTimersByTime(3_000);
    expect(gen1Trigger).not.toHaveBeenCalled();
    expect(gen2Trigger).toHaveBeenCalledTimes(1);
  });

  it('protects a newer generation hold replay snapshot from stale-generation observations', () => {
    const h = createHarness({ generation: 2 });
    const gen2Trigger = vi.fn(() => true);
    const gen2Obs = h.makeObs({
      workerGeneration: 2,
      readCurrentWorkerGeneration: () => 2,
      trigger: gen2Trigger,
    });

    // Gen-2 caches an idle observation, then enters a gen-2 hold.
    h.coordinator.observe(gen2Obs);
    h.coordinator.holdArm('s1', 'restart-begin:slash', 2, 'prompt_ready');

    // A stale gen-1 busy frame arrives during the gen-2 hold; it must NOT overwrite lastObservation.
    h.coordinator.observe(h.makeObs({ workerGeneration: 1, idle: false }));

    // When the gen-2 hold TTL expires, gen-2's cached idle observation replays and fires.
    vi.advanceTimersByTime(AUTO_COMPACT_RESTART_HOLD_MAX_MS + 1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(gen2Trigger).toHaveBeenCalledTimes(1);
  });

  it('still allows a strictly newer generation busy observation to cancel an older generation arm', () => {
    const h = createHarness({ generation: 1 });
    h.coordinator.observe(h.makeObs({ workerGeneration: 1, idle: true }));
    expect(vi.getTimerCount()).toBe(1);

    h.coordinator.observe(h.makeObs({ workerGeneration: 2, idle: false }));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(h.trigger).not.toHaveBeenCalled();
  });
});

describe('AutoCompactCoordinator cross-generation episode isolation and recovery hold settlement', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('does not leak an old generation worker-local episodeToken into a newer generation episode-less hold', () => {
    // Path 1: gen-1 settled hold (ep=7) -> cold refork gen-2 legacy worker begin (no episode) -> gen-2 prompt_ready (ep=1).
    const h = createHarness({ generation: 2 });
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:legacy', 2, 'prompt_ready');

    // Gen-2's fresh local episode counter (1) must release immediately, not deadlock against gen-1's 7.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 2, 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);

    // Path 2: gen-1 prompt_ready hold (ep=7) -> cold refork gen-2 daemon choke (no episode)
    // followed by legacy worker begin (no episode) -> gen-2 prompt_ready (ep=1).
    const h2 = createHarness({ generation: 2 });
    h2.coordinator.holdArm('s2', 'restart-begin:cli_restart:old', 1, 'prompt_ready', 7);
    h2.coordinator.holdArm('s2', 'restart-begin:slash', 2, 'prompt_ready');
    h2.coordinator.holdArm('s2', 'restart-begin:cli_restart:slash', 2, 'prompt_ready');

    expect(h2.coordinator.releaseArmHold('s2', 'prompt_ready', 2, 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unblocks recovery /restart completion via settleAwaitingRestartHold after a failed upgrade reclassification', () => {
    const h = createHarness({ generation: 1 });
    // Codex auto-upgrade hold fails terminally and is reclassified for recovery.
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    expect(h.coordinator.reclassifyHoldForRecovery('s1', 1, 7)).toBe(true);

    // Recovery /restart daemon choke opens the await window instead of being swallowed by R23 P2-1.
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');

    // Failed episode 7's own prompt_ready is still rejected while awaiting recovery.
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 7)).toBe(false);

    // Correlated restart_result succeeded (legacy/folded path) settles the hold without a 10m deadlock.
    expect(h.coordinator.settleAwaitingRestartHold('s1', 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(h.trigger).toHaveBeenCalledTimes(1);
  });

  it('preserves the failed-upgrade protection barrier when a recovery /restart aborts before touching the worker', () => {
    const h = createHarness({ generation: 1 });
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);
    expect(h.coordinator.reclassifyHoldForRecovery('s1', 1, 7)).toBe(true);

    // Recovery /restart daemon choke arrives, then fails synchronously (untouched).
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    expect(h.coordinator.abortRestartHold('s1', 1)).toBe(false);
    // Idempotent second abort also returns false.
    expect(h.coordinator.abortRestartHold('s1', 1)).toBe(false);

    // Hold remains active: late idle stays blocked, failed episode 7's ready is still barred,
    // and a stale settleAwaitingRestartHold cannot clear the rolled-back barrier.
    h.coordinator.observe(h.observation);
    expect(vi.getTimerCount()).toBe(1);
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 7)).toBe(false);
    expect(h.coordinator.settleAwaitingRestartHold('s1', 1)).toBe(false);

    // A subsequent recovery attempt that reaches the worker with a fresh episode (8) still releases cleanly.
    h.coordinator.holdArm('s1', 'restart-begin:cli_restart:recovery', 1, 'prompt_ready', 8);
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 7)).toBe(false);
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 8)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps R23 P2-1 protection intact for an in-flight (non-reclassified) worker-owned upgrade hold', () => {
    const h = createHarness({ generation: 1 });
    h.coordinator.holdArm('s1', 'restart-begin:codex_auto_upgrade', 1, 'settled', 7);

    // Same-generation daemon choke must NOT convert an active upgrade hold into an await hold.
    h.coordinator.holdArm('s1', 'restart-begin:slash', 1, 'prompt_ready');
    expect(h.coordinator.settleAwaitingRestartHold('s1', 1)).toBe(false);
    expect(h.coordinator.abortRestartHold('s1', 1)).toBe(false);
    expect(h.coordinator.releaseArmHold('s1', 'prompt_ready', 1, 7)).toBe(false);

    // Only the upgrade's verified settled edge releases it.
    expect(h.coordinator.releaseArmHold('s1', 'settled', 1, 7)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
