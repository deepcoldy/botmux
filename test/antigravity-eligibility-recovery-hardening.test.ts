import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AntigravityEligibilityDaemonRecovery,
  AntigravityEligibilityRecoveryController,
  AntigravityNativeEligibilityLog,
  currentAntigravityNativeEligibilityFailure,
  ingestAntigravityEligibilityLogLine,
  type AntigravityEligibilityDaemonRecoveryCallbacks,
  type AntigravityEligibilityDaemonRecoveryRequest,
  type AntigravityEligibilityLogState,
  type AntigravityEligibilityRestartSettlement,
} from '../src/services/antigravity-eligibility-recovery.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-elig-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const INPUT_LINE = (text: string, ts = 'I0418 11:10:00.000000') =>
  `${ts} 238 input_loop.go:104] HandleUserInput called with text: ${JSON.stringify(text)}`;

const NOT_SENDING_LINE = (detail: string, ts = 'W0418 11:10:00.120000') =>
  `${ts} 238 conversation_manager.go:412] Not sending user message: Eligibility check failed: ${detail}`;

interface FakeTimerEntry {
  readonly id: number;
  readonly runAt: number;
  readonly delayMs: number;
  readonly fn: () => void;
  cancelled: boolean;
}

function createFakeClock(startMs = 1_700_000_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers: FakeTimerEntry[] = [];
  const clearedIds: number[] = [];
  const scheduledDelays: number[] = [];
  return {
    now: () => nowMs,
    scheduledDelays,
    clearedIds,
    setTimeoutFn: (fn: () => void, ms: number): number => {
      scheduledDelays.push(ms);
      const entry: FakeTimerEntry = {
        id: nextId++,
        runAt: nowMs + Math.max(0, ms),
        delayMs: ms,
        fn,
        cancelled: false,
      };
      timers.push(entry);
      return entry.id;
    },
    clearTimeoutFn: (id: number): void => {
      clearedIds.push(id);
      const entry = timers.find(t => t.id === id);
      if (entry) entry.cancelled = true;
    },
    advanceBy(ms: number): void {
      const target = nowMs + ms;
      while (true) {
        const next = timers
          .filter(t => !t.cancelled && t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt)[0];
        if (!next) break;
        nowMs = next.runAt;
        next.cancelled = true;
        next.fn();
      }
      nowMs = target;
    },
    pendingCount(): number {
      return timers.filter(t => !t.cancelled).length;
    },
  };
}

function makeDaemonReq(
  overrides: Partial<AntigravityEligibilityDaemonRecoveryRequest<{ prompt: string }>> = {},
): AntigravityEligibilityDaemonRecoveryRequest<{ prompt: string }> {
  return {
    turnId: 'om_turn_1',
    originTurnId: 'om_turn_1',
    attempt: 1,
    maxAttempts: 2,
    delayMs: 1_000,
    replayEligible: true,
    replayPayload: { prompt: 'hello' },
    startedAtLastMessageAt: 1_000,
    ...overrides,
  };
}

function makeDaemonCallbacks(
  overrides: Partial<AntigravityEligibilityDaemonRecoveryCallbacks<{ prompt: string }>> = {},
): AntigravityEligibilityDaemonRecoveryCallbacks<{ prompt: string }> {
  return {
    isStillOwned: () => true,
    hasManualIntervention: () => false,
    hasOriginalTurnEvidence: () => false,
    canStartRestart: () => true,
    requestRestart: () => ({ started: true, attemptId: 'att-1' }),
    replayTurn: () => ({ accepted: true }),
    notifyFallbackFailure: () => {},
    ...overrides,
  };
}

function baseControllerObs(
  overrides: Partial<Parameters<AntigravityEligibilityRecoveryController['evaluate']>[0]> = {},
) {
  return {
    cliSpawnGeneration: 1,
    webSubmitGen: 0,
    rawGen: 0,
    interruptGen: 0,
    submissionInFlight: false,
    cliRestartInProgress: false,
    closeRequested: false,
    fatalWorkerErrorPending: false,
    autoRestartEligible: true,
    hasUnsettledQueuedActivation: false,
    transcriptStarted: false,
    hasFinalSendEvidence: false,
    ...overrides,
  };
}

function makeNativeFailureState(text: string, priorSequences = 0): AntigravityEligibilityLogState {
  const state: AntigravityEligibilityLogState = {
    inputSequence: priorSequences,
    sentInputSequence: priorSequences,
    resolvedInputSequence: priorSequences,
  };
  ingestAntigravityEligibilityLogLine(state, INPUT_LINE(text));
  ingestAntigravityEligibilityLogLine(state, NOT_SENDING_LINE('EOF'));
  return state;
}

describe('AntigravityEligibilityDaemonRecovery hardening', () => {
  it('releases active slot when setTimeoutFn throws so subsequent turns can recover', () => {
    let shouldThrow = true;
    const clock = createFakeClock();
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: (fn, ms) => {
        if (shouldThrow) throw new Error('timer allocation failed');
        return clock.setTimeoutFn(fn, ms);
      },
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    expect(() => recovery.schedule(makeDaemonReq(), makeDaemonCallbacks())).toThrow('timer allocation failed');
    expect(recovery.isActive()).toBe(false);
    expect(recovery.activeTurnId()).toBeUndefined();

    shouldThrow = false;
    let settled: ((status: AntigravityEligibilityRestartSettlement) => void) | undefined;
    const replays: string[] = [];
    expect(recovery.schedule(
      makeDaemonReq({ turnId: 'om_turn_2', originTurnId: 'om_turn_2' }),
      makeDaemonCallbacks({
        requestRestart: onSettled => {
          settled = onSettled;
          return { started: true, attemptId: 'att-2' };
        },
        replayTurn: (_payload, originTurnId) => {
          replays.push(originTurnId);
          return { accepted: true };
        },
      }),
    )).toBe(true);
    clock.advanceBy(1_000);
    settled?.('succeeded');
    expect(replays).toEqual(['om_turn_2']);
    expect(recovery.isActive()).toBe(false);
  });

  it.each([
    ['isStillOwned', { isStillOwned: () => { throw new Error('ownership boom'); } }],
    ['hasOriginalTurnEvidence', { hasOriginalTurnEvidence: () => { throw new Error('evidence boom'); } }],
    ['hasManualIntervention', { hasManualIntervention: () => { throw new Error('intervention boom'); } }],
    ['canStartRestart', { canStartRestart: () => { throw new Error('restart gate boom'); } }],
    ['requestRestart', { requestRestart: () => { throw new Error('requestRestart boom'); } }],
  ] as const)('releases active slot when %s throws inside the backoff timer callback', (_label, failingCb) => {
    const clock = createFakeClock();
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    let callCount = 0;
    const cb = makeDaemonCallbacks({
      ...failingCb,
      // Let admission succeed once, then throw inside the timer callback.
      ...(failingCb.isStillOwned ? {
        isStillOwned: () => {
          callCount += 1;
          if (callCount > 1) throw new Error('ownership boom');
          return true;
        },
      } : {}),
      ...(failingCb.hasOriginalTurnEvidence ? {
        hasOriginalTurnEvidence: () => {
          callCount += 1;
          if (callCount > 1) throw new Error('evidence boom');
          return false;
        },
      } : {}),
      ...(failingCb.canStartRestart ? {
        canStartRestart: () => {
          callCount += 1;
          if (callCount > 1) throw new Error('restart gate boom');
          return true;
        },
      } : {}),
    });

    expect(recovery.schedule(makeDaemonReq(), cb)).toBe(true);
    expect(() => clock.advanceBy(1_000)).toThrow('boom');
    expect(recovery.isActive()).toBe(false);
    expect(recovery.activeTurnId()).toBeUndefined();

    // Subsequent turn can schedule normally without deadlock.
    expect(recovery.schedule(makeDaemonReq({ turnId: 'om_next', originTurnId: 'om_next' }), makeDaemonCallbacks())).toBe(true);
    expect(recovery.activeTurnId()).toBe('om_next');
  });

  it.each([
    ['isStillOwned'],
    ['hasOriginalTurnEvidence'],
    ['hasManualIntervention'],
    ['replayTurn'],
    ['notifyFallbackFailure'],
  ] as const)('releases active slot when %s throws inside onSettled', (failingHook) => {
    const clock = createFakeClock();
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    let inSettlement = false;
    let onSettledFn: ((status: AntigravityEligibilityRestartSettlement) => void) | undefined;
    const cb = makeDaemonCallbacks({
      isStillOwned: () => {
        if (inSettlement && failingHook === 'isStillOwned') throw new Error('settled boom');
        return true;
      },
      hasOriginalTurnEvidence: () => {
        if (inSettlement && failingHook === 'hasOriginalTurnEvidence') throw new Error('settled boom');
        return false;
      },
      hasManualIntervention: () => {
        if (inSettlement && failingHook === 'hasManualIntervention') throw new Error('settled boom');
        return false;
      },
      requestRestart: onSettled => {
        onSettledFn = onSettled;
        return { started: true, attemptId: 'att-settle' };
      },
      replayTurn: () => {
        if (failingHook === 'replayTurn') throw new Error('settled boom');
        return { accepted: false };
      },
      notifyFallbackFailure: () => {
        if (failingHook === 'notifyFallbackFailure') throw new Error('settled boom');
      },
    });

    expect(recovery.schedule(makeDaemonReq(), cb)).toBe(true);
    clock.advanceBy(1_000);
    expect(onSettledFn).toBeDefined();

    inSettlement = true;
    const status: AntigravityEligibilityRestartSettlement = failingHook === 'notifyFallbackFailure' ? 'failed' : 'succeeded';
    expect(() => onSettledFn!(status)).toThrow('settled boom');
    expect(recovery.isActive()).toBe(false);

    // Subsequent turn can schedule cleanly.
    expect(recovery.schedule(makeDaemonReq({ turnId: 'om_after_settle_err', originTurnId: 'om_after_settle_err' }), makeDaemonCallbacks())).toBe(true);
  });

  it('does not write back a stale timer handle when setTimeoutFn executes synchronously', () => {
    const clearedHandles: number[] = [];
    let handleSeq = 100;
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: fn => {
        const handle = ++handleSeq;
        fn();
        return handle;
      },
      clearTimeoutFn: handle => {
        clearedHandles.push(handle);
      },
    });

    let onSettledFn: ((status: AntigravityEligibilityRestartSettlement) => void) | undefined;
    expect(recovery.schedule(
      makeDaemonReq(),
      makeDaemonCallbacks({
        requestRestart: onSettled => {
          onSettledFn = onSettled;
          return { started: true, attemptId: 'att-sync' };
        },
      }),
    )).toBe(true);
    expect(onSettledFn).toBeDefined();
    expect(recovery.isActive()).toBe(true);

    // Cancelling an already-dispatched synchronous timer must NOT clear the stale fired handle.
    expect(recovery.cancel('superseded')).toBe(true);
    expect(clearedHandles).toEqual([]);
  });

  it('enforces a one-shot latch on onSettled so duplicate or post-cancel callbacks never double-replay or double-notify', () => {
    const clock = createFakeClock();
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    let onSettledFn: ((status: AntigravityEligibilityRestartSettlement) => void) | undefined;
    const replays: string[] = [];
    const fallbacks: unknown[] = [];
    expect(recovery.schedule(
      makeDaemonReq(),
      makeDaemonCallbacks({
        requestRestart: onSettled => {
          onSettledFn = onSettled;
          return { started: true, attemptId: 'att-once' };
        },
        replayTurn: (_payload, originTurnId) => {
          replays.push(originTurnId);
          // Re-entrant duplicate settlement during replayTurn must also be ignored.
          onSettledFn?.('succeeded');
          onSettledFn?.('failed');
          return { accepted: true };
        },
        notifyFallbackFailure: info => fallbacks.push(info),
      }),
    )).toBe(true);

    clock.advanceBy(1_000);
    onSettledFn?.('succeeded');
    onSettledFn?.('succeeded');
    onSettledFn?.('failed');
    expect(replays).toEqual(['om_turn_1']);
    expect(fallbacks).toEqual([]);

    // Cancelled episode ignores subsequent settlement completely.
    let onSettled2: ((status: AntigravityEligibilityRestartSettlement) => void) | undefined;
    expect(recovery.schedule(
      makeDaemonReq({ turnId: 'om_turn_2', originTurnId: 'om_turn_2' }),
      makeDaemonCallbacks({
        requestRestart: onSettled => {
          onSettled2 = onSettled;
          return { started: true, attemptId: 'att-cancel' };
        },
        replayTurn: (_payload, originTurnId) => {
          replays.push(originTurnId);
          return { accepted: true };
        },
        notifyFallbackFailure: info => fallbacks.push(info),
      }),
    )).toBe(true);
    clock.advanceBy(1_000);
    expect(recovery.cancel('superseded')).toBe(true);
    onSettled2?.('succeeded');
    onSettled2?.('failed');
    expect(replays).toEqual(['om_turn_1']);
    expect(fallbacks).toEqual([]);
  });

  it('checks admission hasOriginalTurnEvidence even when only originTurnId is provided', () => {
    const clock = createFakeClock();
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    const seen: Array<{ turnId?: string; originTurnId?: string }> = [];
    const accepted = recovery.schedule(
      makeDaemonReq({ turnId: undefined, originTurnId: 'om_origin_only' }),
      makeDaemonCallbacks({
        hasOriginalTurnEvidence: (turnId, originTurnId) => {
          seen.push({ turnId, originTurnId });
          return originTurnId === 'om_origin_only';
        },
      }),
    );

    expect(accepted).toBe(false);
    expect(seen).toEqual([{ turnId: undefined, originTurnId: 'om_origin_only' }]);
    expect(recovery.isActive()).toBe(false);
  });

  it('enforces optional restartTimeoutMs watchdog and ignores late settlement after timeout', () => {
    const clock = createFakeClock();
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      restartTimeoutMs: 15_000,
    });

    let onSettledFn: ((status: AntigravityEligibilityRestartSettlement) => void) | undefined;
    const replays: string[] = [];
    const fallbacks: unknown[] = [];

    expect(recovery.schedule(
      makeDaemonReq({ turnId: 'om_stuck', originTurnId: 'om_stuck', delayMs: 1_000, attempt: 1 }),
      makeDaemonCallbacks({
        requestRestart: onSettled => {
          onSettledFn = onSettled;
          return { started: true, attemptId: 'att-stuck' };
        },
        replayTurn: (_payload, originTurnId) => {
          replays.push(originTurnId);
          return { accepted: true };
        },
        notifyFallbackFailure: info => fallbacks.push(info),
      }),
    )).toBe(true);

    clock.advanceBy(1_000);
    expect(recovery.isActive()).toBe(true);
    expect(clock.pendingCount()).toBe(1);

    clock.advanceBy(14_999);
    expect(recovery.isActive()).toBe(true);
    expect(fallbacks).toEqual([]);

    clock.advanceBy(1);
    expect(recovery.isActive()).toBe(false);
    expect(fallbacks).toEqual([{ turnId: 'om_stuck', attempts: 1, reason: 'exhausted' }]);

    // Late settlement after watchdog timeout must be ignored.
    onSettledFn?.('succeeded');
    expect(replays).toEqual([]);
    expect(fallbacks).toHaveLength(1);

    // Normal settlement clears the watchdog timer cleanly.
    let onSettledOk: ((status: AntigravityEligibilityRestartSettlement) => void) | undefined;
    expect(recovery.schedule(
      makeDaemonReq({ turnId: 'om_ok', originTurnId: 'om_ok', delayMs: 500 }),
      makeDaemonCallbacks({
        requestRestart: onSettled => {
          onSettledOk = onSettled;
          return { started: true, attemptId: 'att-ok' };
        },
        replayTurn: (_payload, originTurnId) => {
          replays.push(originTurnId);
          return { accepted: true };
        },
        notifyFallbackFailure: info => fallbacks.push(info),
      }),
    )).toBe(true);
    clock.advanceBy(500);
    expect(clock.pendingCount()).toBe(1);
    onSettledOk?.('succeeded');
    expect(clock.pendingCount()).toBe(0);
    expect(replays).toEqual(['om_ok']);
    clock.advanceBy(30_000);
    expect(fallbacks).toHaveLength(1);
  });

  it('clamps non-finite, negative, and >32-bit overflow delayMs and sanitizes non-finite attempt', () => {
    const clock = createFakeClock();
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    for (const [delayMs, expectedDelay] of [
      [Number.NaN, 0],
      [Number.POSITIVE_INFINITY, 0],
      [Number.NEGATIVE_INFINITY, 0],
      [-500, 0],
      [3_000_000_000, 2_147_483_647],
    ] as const) {
      expect(recovery.schedule(
        makeDaemonReq({ delayMs }),
        makeDaemonCallbacks(),
      )).toBe(true);
      expect(clock.scheduledDelays[clock.scheduledDelays.length - 1]).toBe(expectedDelay);
      recovery.cancel('teardown');
    }

    const fallbacks: Array<{ attempts: number }> = [];
    expect(recovery.schedule(
      makeDaemonReq({ attempt: Number.NaN }),
      makeDaemonCallbacks({
        canStartRestart: () => false,
        notifyFallbackFailure: info => fallbacks.push(info),
      }),
    )).toBe(false);
    expect(fallbacks).toEqual([{ turnId: 'om_turn_1', attempts: 0, reason: 'restart_ineligible' }]);
  });
});

describe('AntigravityEligibilityRecoveryController numeric, backoff & rate-limit bounds', () => {
  it('prevents awaiting-daemon-restart deadlock on NaN, Infinity, negative, overflow delayMs, or NaN clock', () => {
    const clock = createFakeClock(10_000);
    const controller = new AntigravityEligibilityRecoveryController<{ id: string }>({ now: clock.now });

    // NaN / Infinity fall back to default 2_000ms + 5_000ms buffer = 7_000ms (never permanent).
    for (const badDelay of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      controller.markAwaitingDaemonRestart(badDelay, { turnId: 'om_bad', originTurnId: 'om_bad' }, clock.now());
      expect(controller.isAwaitingDaemonRestart(clock.now())).toBe(true);
      clock.advanceBy(6_999);
      expect(controller.isAwaitingDaemonRestart(clock.now())).toBe(true);
      clock.advanceBy(1);
      expect(controller.isAwaitingDaemonRestart(clock.now())).toBe(false);
      expect(controller.awaitingDaemonRestartTurnIdentity(clock.now())).toBeUndefined();
    }

    // Negative delay clamps to 0ms + 5_000ms buffer.
    controller.markAwaitingDaemonRestart(-10_000, { turnId: 'om_neg', originTurnId: 'om_neg' }, clock.now());
    clock.advanceBy(4_999);
    expect(controller.isAwaitingDaemonRestart(clock.now())).toBe(true);
    clock.advanceBy(1);
    expect(controller.isAwaitingDaemonRestart(clock.now())).toBe(false);

    // Overflowing delay clamps to 2_147_483_647ms (remains finite and bounded).
    controller.markAwaitingDaemonRestart(9_000_000_000, { turnId: 'om_huge', originTurnId: 'om_huge' }, clock.now());
    expect(controller.isAwaitingDaemonRestart(clock.now() + 2_147_483_647 + 4_999)).toBe(true);
    expect(controller.isAwaitingDaemonRestart(clock.now() + 2_147_483_647 + 5_000)).toBe(false);

    // Broken NaN clock falls back to finite wall clock instead of wedging forever.
    const brokenClockController = new AntigravityEligibilityRecoveryController<{ id: string }>({
      now: () => Number.NaN,
    });
    const baseNow = Date.now();
    brokenClockController.markAwaitingDaemonRestart(1_000, { turnId: 'om_nan_clk' }, Number.NaN);
    expect(brokenClockController.isAwaitingDaemonRestart(baseNow + 20_000)).toBe(false);
  });

  it('enforces per-turn and sliding-window caps and safe backoff delays even under NaN/invalid config or NaN obs.nowMs', () => {
    const clock = createFakeClock(50_000);
    const controller = new AntigravityEligibilityRecoveryController<{ id: string }>({
      maxRestartsPerTurn: Number.NaN,
      maxRestartsPerWindow: Number.NaN,
      restartWindowMs: Number.NaN,
      backoffMs: [Number.NaN, Number.POSITIVE_INFINITY, -200, 9_000_000_000],
      now: clock.now,
    });

    // Default sanitized per-turn cap (2) still applies; attempt 3 hits budget_exhausted.
    for (let attempt = 1; attempt <= 2; attempt++) {
      controller.armWrite({
        item: { id: `a-${attempt}` },
        turnId: `agy-elig-${attempt}`,
        originTurnId: 'om_origin_cap',
        submittedContent: 'check',
        cliSpawnGeneration: attempt,
        webSubmitGen: 0,
        rawGen: 0,
        interruptGen: 0,
        preWriteInputSeq: 0,
        writeStartedAtMs: clock.now(),
        noReplay: false,
        durable: false,
        hasQueuedActivationToken: false,
      });
      const decision = controller.evaluate(baseControllerObs({
        cliSpawnGeneration: attempt,
        logState: makeNativeFailureState('check'),
        nowMs: Number.NaN,
      }));
      expect(decision).toMatchObject({
        action: 'request_recovery',
        attempt,
        delayMs: 2_000,
      });
    }

    controller.armWrite({
      item: { id: 'a-3' },
      turnId: 'agy-elig-3',
      originTurnId: 'om_origin_cap',
      submittedContent: 'check',
      cliSpawnGeneration: 3,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });
    expect(controller.evaluate(baseControllerObs({
      cliSpawnGeneration: 3,
      logState: makeNativeFailureState('check'),
      nowMs: Number.NaN,
    }))).toMatchObject({
      action: 'terminal_failure',
      reason: 'budget_exhausted',
      attemptsUsed: 2,
    });

    // Window cap (default 4) cannot be wiped by obs.nowMs: NaN.
    for (let i = 3; i <= 4; i++) {
      controller.armWrite({
        item: { id: `w-${i}` },
        turnId: `om_other_${i}`,
        originTurnId: `om_other_${i}`,
        submittedContent: `msg-${i}`,
        cliSpawnGeneration: i + 1,
        webSubmitGen: 0,
        rawGen: 0,
        interruptGen: 0,
        preWriteInputSeq: 0,
        writeStartedAtMs: clock.now(),
        noReplay: false,
        durable: false,
        hasQueuedActivationToken: false,
      });
      expect(controller.evaluate(baseControllerObs({
        cliSpawnGeneration: i + 1,
        logState: makeNativeFailureState(`msg-${i}`),
        nowMs: Number.NaN,
      })).action).toBe('request_recovery');
    }

    // 5th restart inside window must fail with budget_exhausted despite obs.nowMs: NaN.
    controller.armWrite({
      item: { id: 'w-5' },
      turnId: 'om_other_5',
      originTurnId: 'om_other_5',
      submittedContent: 'msg-5',
      cliSpawnGeneration: 6,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });
    expect(controller.evaluate(baseControllerObs({
      cliSpawnGeneration: 6,
      logState: makeNativeFailureState('msg-5'),
      nowMs: Number.NaN,
    }))).toMatchObject({
      action: 'terminal_failure',
      reason: 'budget_exhausted',
    });

    // Negative and >32-bit overflow backoff entries are clamped cleanly.
    const backoffController = new AntigravityEligibilityRecoveryController<{ id: string }>({
      maxRestartsPerTurn: 3,
      maxRestartsPerWindow: 3,
      backoffMs: [-200, 9_000_000_000],
      now: clock.now,
    });
    const delays: number[] = [];
    for (let i = 1; i <= 2; i++) {
      backoffController.armWrite({
        item: { id: `b-${i}` },
        turnId: `agy-b-${i}`,
        originTurnId: 'om_backoff',
        submittedContent: 'go',
        cliSpawnGeneration: i,
        webSubmitGen: 0,
        rawGen: 0,
        interruptGen: 0,
        preWriteInputSeq: 0,
        writeStartedAtMs: clock.now(),
        noReplay: false,
        durable: false,
        hasQueuedActivationToken: false,
      });
      const d = backoffController.evaluate(baseControllerObs({
        cliSpawnGeneration: i,
        logState: makeNativeFailureState('go'),
      }));
      expect(d.action).toBe('request_recovery');
      if (d.action === 'request_recovery') delays.push(d.delayMs);
    }
    expect(delays).toEqual([0, 2_147_483_647]);
  });

  it('disarms retry armedWrite when noteTurnStarted matches originTurnId while preserving awaitingDaemonRestart for daemon cancel IPC', () => {
    const clock = createFakeClock(100_000);
    const controller = new AntigravityEligibilityRecoveryController<{ id: string }>({ now: clock.now });

    controller.armWrite({
      item: { id: 'retry-1' },
      turnId: 'agy-elig-retry-1',
      originTurnId: 'om_orig_turn',
      submittedContent: 'run',
      cliSpawnGeneration: 2,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });

    // Unrelated turnId must not disarm.
    controller.noteTurnStarted('om_unrelated');
    expect(controller.armedTurnIdentity()?.turnId).toBe('agy-elig-retry-1');

    // Matching originTurnId disarms the retry write.
    controller.noteTurnStarted('om_orig_turn');
    expect(controller.armedTurnIdentity()).toBeUndefined();

    // Preserves awaitingDaemonRestart so worker can inspect identity and notify daemon to cancel.
    controller.markAwaitingDaemonRestart(2_000, { turnId: 'agy-elig-retry-1', originTurnId: 'om_orig_turn' }, clock.now());
    controller.noteTurnStarted('om_orig_turn');
    expect(controller.isAwaitingDaemonRestart(clock.now())).toBe(true);
    expect(controller.awaitingDaemonRestartTurnIdentity(clock.now())).toEqual({
      turnId: 'agy-elig-retry-1',
      originTurnId: 'om_orig_turn',
    });
  });
});

describe('Fail-closed native cascade dispatch correlation & bounded log line buffer', () => {
  const refNow = new Date(2026, 3, 18, 11, 15, 0).getTime();
  const cid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it.each([
    ['missing latency duration', 'I0418 11:10:01.000000 238 conversation_manager.go:501] SEND_USER_CASCADE_MESSAGE_LATENCY status:OK'],
    ['unparseable latency token', 'I0418 11:10:01.000000 238 conversation_manager.go:501] SEND_USER_CASCADE_MESSAGE_LATENCY: bogus status:OK'],
    ['corrupted trailing chars on duration', 'I0418 11:10:01.000000 238 conversation_manager.go:501] SEND_USER_CASCADE_MESSAGE_LATENCY: 200ms??? status:OK'],
    ['negative latency token', 'I0418 11:10:01.000000 238 conversation_manager.go:501] SEND_USER_CASCADE_MESSAGE_LATENCY: -50ms status:OK'],
    ['invalid glog calendar date', 'I0230 11:10:01.000000 238 conversation_manager.go:501] SEND_USER_CASCADE_MESSAGE_LATENCY: 200ms status:OK'],
  ])('fails closed on latency OK line with %s without swallowing real Eligibility failure', (_label, okLine) => {
    const state: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(state, INPUT_LINE('hello', 'I0418 11:10:00.000000'), refNow, cid);
    ingestAntigravityEligibilityLogLine(state, okLine, refNow, cid);
    expect(state.sentInputSequence).toBe(0);

    ingestAntigravityEligibilityLogLine(state, NOT_SENDING_LINE('EOF', 'W0418 11:10:01.200000'), refNow, cid);
    expect(currentAntigravityNativeEligibilityFailure(state, 'hello', 0)?.classification).toEqual({
      transient: true,
      category: 'transport_eof',
    });
  });

  it('accepts valid "=" latency separator when timestamps prove current-turn ownership', () => {
    const state: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(state, INPUT_LINE('hello', 'I0418 11:10:00.000000'), refNow, cid);
    ingestAntigravityEligibilityLogLine(
      state,
      'I0418 11:10:00.500000 238 conversation_manager.go:501] SEND_USER_CASCADE_MESSAGE_LATENCY=200ms status:OK',
      refNow,
      cid,
    );
    expect(state.sentInputSequence).toBe(1);
    expect(state.resolvedInputSequence).toBe(1);
  });

  it('fails closed on latency OK and Sending lines when latestInput has no timestamp, or Sending omits valid conversation ID', () => {
    // 1. HandleUserInput without a valid glog timestamp -> neither latency OK nor Sending may claim dispatch.
    const noTsState: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(
      noTsState,
      'input_loop.go:104] HandleUserInput called with text: "no-ts"',
      refNow,
      cid,
    );
    expect(noTsState.latestInput?.occurredAtMs).toBeUndefined();
    ingestAntigravityEligibilityLogLine(
      noTsState,
      'I0418 11:10:01.000000 238 conversation_manager.go:501] SEND_USER_CASCADE_MESSAGE_LATENCY: 100ms status:OK',
      refNow,
      cid,
    );
    ingestAntigravityEligibilityLogLine(
      noTsState,
      `I0418 11:10:01.100000 238 conversation_manager.go:460] Sending user message to conversation ${cid}`,
      refNow,
      cid,
    );
    expect(noTsState.sentInputSequence).toBe(0);

    // 2. Sending line with missing/truncated conversation ID when expectedConversationId is provided.
    const badConvState: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(badConvState, INPUT_LINE('check', 'I0418 11:10:00.000000'), refNow, cid);
    ingestAntigravityEligibilityLogLine(
      badConvState,
      'I0418 11:10:00.500000 238 conversation_manager.go:460] Sending user message to conversation <unknown>',
      refNow,
      cid,
    );
    expect(badConvState.sentInputSequence).toBe(0);
    ingestAntigravityEligibilityLogLine(badConvState, NOT_SENDING_LINE('EOF', 'W0418 11:10:00.600000'), refNow, cid);
    expect(currentAntigravityNativeEligibilityFailure(badConvState, 'check', 0)?.classification.transient).toBe(true);

    // 3. Non-finite nowMs still parses valid glog timestamps cleanly.
    const nanNowState: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(nanNowState, INPUT_LINE('ok', 'I0418 11:10:00.000000'), Number.NaN);
    ingestAntigravityEligibilityLogLine(nanNowState, NOT_SENDING_LINE('EOF', 'W0418 11:10:00.120000'), Number.NaN);
    expect(currentAntigravityNativeEligibilityFailure(nanNowState, 'ok', 0)?.classification.transient).toBe(true);
  });

  it('bounds single-line tail memory across multi-chunk unterminated garbage and recovers cleanly after newline', () => {
    const root = makeTempDir();
    const log = new AntigravityNativeEligibilityLog('sess-oversized-line', root);
    mkdirSync(dirname(log.path), { recursive: true });

    // Write > 300 KiB of unterminated data (spanning multiple 256 KiB read chunks).
    const chunkA = 'A'.repeat(300 * 1024);
    writeFileSync(log.path, chunkA);
    const midState = log.read();
    expect(midState.inputSequence).toBe(0);
    // Internal tail must stay bounded (dropped while discarding oversized line).
    expect(((log as unknown as { tail: string }).tail).length).toBeLessThanOrEqual(64 * 1024);

    // Append more garbage, then terminate the oversized line and write a valid failure sequence.
    const suffix = `${'B'.repeat(20 * 1024)}\n${INPUT_LINE('after giant line')}\n${NOT_SENDING_LINE('Post "https://example.invalid": EOF')}\n`;
    writeFileSync(log.path, suffix, { flag: 'a' });

    const finalState = log.read();
    expect(finalState.inputSequence).toBe(1);
    const failure = currentAntigravityNativeEligibilityFailure(finalState, 'after giant line', 0);
    expect(failure?.classification).toEqual({ transient: true, category: 'transport_eof' });

    // Incremental small appends that exceed 64 KiB without newline also discard and reset continuation state.
    const incLog = new AntigravityNativeEligibilityLog('sess-incremental-oversized', root);
    mkdirSync(dirname(incLog.path), { recursive: true });
    writeFileSync(incLog.path, `${INPUT_LINE('first')}\n${NOT_SENDING_LINE('Post "https://example.invalid":')}\n`);
    expect(incLog.read().awaitingFailureContinuation).toBe(true);

    // Feed 80 KiB in 16 KiB steps without a newline.
    for (let i = 0; i < 5; i++) {
      writeFileSync(incLog.path, 'Z'.repeat(16 * 1024), { flag: 'a' });
      incLog.read();
      expect(((incLog as unknown as { tail: string }).tail).length).toBeLessThanOrEqual(64 * 1024);
    }
    // End the oversized line, then append a non-glog "EOF" line that must NOT attach to the old failure.
    writeFileSync(incLog.path, '\n  unexpected EOF\n', { flag: 'a' });
    const afterOversized = incLog.read();
    expect(afterOversized.awaitingFailureContinuation).toBe(false);
    expect(afterOversized.eligibilityFailure?.classification).toEqual({
      transient: false,
      category: 'unknown',
    });

    // Subsequent normal records parse cleanly.
    writeFileSync(incLog.path, `${INPUT_LINE('recovered', 'I0418 11:12:00.000000')}\n${NOT_SENDING_LINE('EOF', 'W0418 11:12:00.200000')}\n`, { flag: 'a' });
    expect(currentAntigravityNativeEligibilityFailure(incLog.read(), 'recovered', 1)?.classification).toEqual({
      transient: true,
      category: 'transport_eof',
    });
  });
});
