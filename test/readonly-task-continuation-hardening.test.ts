import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachReadonlyTaskContinuation,
  awaitReadonlyTaskContinuationUser,
  beginReadonlyTaskContinuationDelivery,
  cancelReadonlyTaskContinuationExplicit,
  cancelReadonlyTaskContinuationForUserInput,
  completeReadonlyTaskContinuation,
  completeReadonlyTaskContinuationOriginalBusinessFinal,
  completeReadonlyTaskContinuationWarning,
  disposeReadonlyTaskContinuation,
  failReadonlyTaskContinuationVisible,
  failReadonlyTaskContinuationWarningDelivery,
  finishReadonlyTaskContinuationAwaitUser,
  handleReadonlyTaskContinuationTerminal,
  READONLY_TASK_CONTINUATION_DEFAULT_MAX,
  READONLY_TASK_CONTINUATION_DEFAULT_TTL_MS,
  READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS,
  READONLY_TASK_CONTINUATION_HARD_MAX,
  READONLY_TASK_CONTINUATION_MAX_TTL_MS,
  READONLY_TASK_CONTINUATION_WARNING_RETRY_MS,
  ReadonlyTaskContinuationCoordinator,
  startReadonlyTaskContinuation,
  TASK_CONTINUATION_ENGINE_DEAD_CODE,
  type ReadonlyTaskContinuationSession,
  type ReadonlyTaskContinuationState,
} from '../src/services/readonly-task-continuation.js';

const TRUSTED_CALLER = {
  requestUserOpenId: 'ou_owner',
  requestUserUnionId: 'on_owner',
  requestLarkAppId: 'app_test',
  senderType: 'user' as const,
};

const OTHER_CALLER = {
  requestUserOpenId: 'ou_other',
  requestUserUnionId: 'on_other',
  requestLarkAppId: 'app_test',
  senderType: 'user' as const,
};

const CONTROLLER_A = {
  requestUserOpenId: 'ou_ctrl_a',
  requestLarkAppId: 'app_test',
  senderType: 'user' as const,
};

const CONTROLLER_B = {
  requestUserOpenId: 'ou_ctrl_b',
  requestLarkAppId: 'app_test',
  senderType: 'user' as const,
};

interface ScheduledTimer {
  id: number;
  delayMs: number;
  cancelled: boolean;
  fired: boolean;
  run: () => void;
}

function makeScheduler() {
  let seq = 0;
  const timers: ScheduledTimer[] = [];
  return {
    timers,
    schedule: (delayMs: number, run: () => void): ScheduledTimer => {
      const entry: ScheduledTimer = {
        id: ++seq,
        delayMs,
        cancelled: false,
        fired: false,
        run: () => {
          entry.fired = true;
          run();
        },
      };
      timers.push(entry);
      return entry;
    },
    cancel: (timer: ScheduledTimer): void => {
      timer.cancelled = true;
    },
    activeTimers: (): ScheduledTimer[] => timers.filter(t => !t.cancelled && !t.fired),
  };
}

function makeState(
  overrides: Partial<ReadonlyTaskContinuationState> = {},
): ReadonlyTaskContinuationState {
  return {
    leaseId: 'readonly-lease',
    logicalTurnId: 'om_original',
    currentTurnId: 'om_original',
    createdAt: 1_000,
    expiresAt: 61_000,
    maxContinuations: 2,
    continuationsStarted: 0,
    authorizationMode: 'inherited',
    startMode: 'explicit',
    trustedCaller: TRUSTED_CALLER,
    currentWorkerGeneration: 1,
    status: 'active',
    ...overrides,
  };
}

const sessionsToClean = new Set<string>();
function trackSession(sessionId: string): string {
  sessionsToClean.add(sessionId);
  return sessionId;
}

afterEach(() => {
  for (const sessionId of sessionsToClean) {
    disposeReadonlyTaskContinuation({ sessionId });
  }
  sessionsToClean.clear();
});

describe('ReadonlyTaskContinuation outbox and cancellation lockout hardening', () => {
  it('clears pendingWarning and pendingDelivery on cancelForUserInput so subsequent start succeeds', () => {
    const sched = makeScheduler();
    let now = 2_000;
    const warn = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn,
      enabled: () => true,
      now: () => now,
      randomId: () => 'next',
    });

    coordinator.restore(makeState());
    const awaiting = coordinator.onTerminal(makeState(), {
      turnId: 'om_original',
      status: 'ambiguous',
      errorCode: TASK_CONTINUATION_ENGINE_DEAD_CODE,
      workerGeneration: 1,
    });
    expect(awaiting.status).toBe('awaiting_user');
    expect(awaiting.pendingWarning).toBeDefined();

    coordinator.warningDeliveryFailed(awaiting.leaseId);
    expect(sched.activeTimers()).toHaveLength(1);

    const cancelled = coordinator.cancelForUserInput('om_followup');
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      cancelledByTurnId: 'om_followup',
      pendingWarning: undefined,
      pendingDelivery: undefined,
    });
    expect(sched.activeTimers()).toHaveLength(0);

    now = 3_000;
    const started = coordinator.start({
      turnId: 'om_followup',
      workerGeneration: 2,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    expect(started).toMatchObject({
      logicalTurnId: 'om_followup',
      currentTurnId: 'om_followup',
      status: 'active',
    });
  });

  it('clears pendingWarning on cancelExplicit during awaiting_user and unlocks new leases', () => {
    const sched = makeScheduler();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn: vi.fn(),
      enabled: () => true,
      now: () => 2_000,
      randomId: () => 'next',
    });

    coordinator.restore(makeState({
      status: 'awaiting_user',
      pendingWarning: { startedAt: 1_500, deliveryAttempts: 1, nextAttemptAt: 62_000 },
      pendingDelivery: { kind: 'await_user', content: 'question', startedAt: 1_500 },
    }));
    const cancelled = coordinator.cancelExplicit('om_original');
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      pendingWarning: undefined,
      pendingDelivery: undefined,
    });
    expect(sched.activeTimers()).toHaveLength(0);

    expect(coordinator.start({
      turnId: 'om_second',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    }).status).toBe('active');
  });

  it('retries unpersisted warning outbox and converges at recovery deadline without leaking external send', () => {
    const sched = makeScheduler();
    let now = 2_000;
    let storeAvailable = false;
    const warn = vi.fn();
    const attend = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(() => {
        if (!storeAvailable) throw new Error('store down');
      }),
      enqueue: vi.fn(() => 1),
      warn,
      attend,
      enabled: () => true,
      now: () => now,
      randomId: () => 'after-expiry',
    });

    coordinator.restore(makeState());
    coordinator.failVisible('om_original', undefined, 1, 'terminal_failure');

    // Outbox durability invariant: never send external warning or attention before persist succeeds.
    expect(warn).not.toHaveBeenCalled();
    expect(attend).not.toHaveBeenCalled();
    expect(sched.activeTimers()).toHaveLength(1);
    expect(sched.activeTimers()[0]!.delayMs).toBe(READONLY_TASK_CONTINUATION_WARNING_RETRY_MS);

    // Mid-window retry while store is still down must stay silent and re-arm.
    now = 2_000 + READONLY_TASK_CONTINUATION_WARNING_RETRY_MS;
    sched.activeTimers()[0]!.run();
    expect(warn).not.toHaveBeenCalled();
    expect(attend).not.toHaveBeenCalled();
    expect(sched.activeTimers()).toHaveLength(1);

    // Once the 55-minute recovery window elapses, pendingWarning expires and unlocks the session.
    now = 2_000 + READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS;
    sched.activeTimers()[0]!.run();
    expect(warn).not.toHaveBeenCalled();
    expect(sched.activeTimers()).toHaveLength(0);

    storeAvailable = true;
    const started = coordinator.start({
      turnId: 'om_new_after_expiry',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    expect(started).toMatchObject({
      logicalTurnId: 'om_new_after_expiry',
      status: 'active',
    });
  });

  it('persists and dispatches a retained warning once the store recovers before deadline', () => {
    const sched = makeScheduler();
    let now = 2_000;
    let storeAvailable = false;
    const warn = vi.fn();
    const attend = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(() => {
        if (!storeAvailable) throw new Error('transient outage');
      }),
      enqueue: vi.fn(() => 1),
      warn,
      attend,
      enabled: () => true,
      now: () => now,
    });

    coordinator.restore(makeState());
    coordinator.failVisible('om_original', undefined, 1, 'terminal_failure');
    expect(warn).not.toHaveBeenCalled();
    expect(attend).not.toHaveBeenCalled();

    storeAvailable = true;
    now = 2_000 + READONLY_TASK_CONTINUATION_WARNING_RETRY_MS;
    sched.activeTimers()[0]!.run();
    expect(attend).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);

    const settled = coordinator.completeWarning('readonly-lease', 'om_warn_sent');
    expect(settled).toMatchObject({
      warningDispatched: true,
      warningMessageId: 'om_warn_sent',
      pendingWarning: undefined,
    });
  });

  it('schedules bounded retry and expires when deps.warn throws synchronously', () => {
    const sched = makeScheduler();
    let now = 2_000;
    const warn = vi.fn(() => {
      throw new Error('sync transport failure');
    });
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn,
      enabled: () => true,
      now: () => now,
      randomId: () => 'recovered',
    });

    coordinator.restore(makeState());
    coordinator.failVisible('om_original', undefined, 1, 'terminal_failure');

    expect(warn).toHaveBeenCalledTimes(1);
    expect(sched.activeTimers()).toHaveLength(1);
    expect(sched.activeTimers()[0]!.delayMs).toBe(READONLY_TASK_CONTINUATION_WARNING_RETRY_MS);

    // Retry fires while still throwing -> increments attempts and stays bounded.
    now = 2_000 + READONLY_TASK_CONTINUATION_WARNING_RETRY_MS;
    sched.activeTimers()[0]!.run();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(sched.activeTimers()).toHaveLength(1);

    // Deadline reached -> expires warning outbox and allows new turn.
    now = 2_000 + READONLY_TASK_CONTINUATION_DELIVERY_RECOVERY_MS;
    sched.activeTimers()[0]!.run();
    expect(sched.activeTimers()).toHaveLength(0);

    expect(coordinator.start({
      turnId: 'om_after_sync_warn_throw',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    }).status).toBe('active');
  });

  it('preserves terminal status updates in warnOnce even when a warning was already dispatched', () => {
    const sched = makeScheduler();
    const warn = vi.fn();
    const persist = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist,
      enqueue: vi.fn(() => 1),
      warn,
      enabled: () => true,
      now: () => 2_000,
    });

    coordinator.restore(makeState({
      status: 'active',
      warningDispatched: true,
      warningMessageId: 'om_prev_warn',
      nextAttemptAt: 5_000,
      pendingDelivery: { kind: 'completed', content: 'stale', startedAt: 1_500 },
    }));

    const failed = coordinator.failVisible('om_original', undefined, 1, 'second_failure');
    expect(failed).toMatchObject({
      status: 'failed',
      lastErrorCode: 'second_failure',
      nextAttemptAt: undefined,
      pendingDelivery: undefined,
      warningDispatched: true,
      warningMessageId: 'om_prev_warn',
    });
    expect(warn).not.toHaveBeenCalled();
    expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'failed',
      lastErrorCode: 'second_failure',
      nextAttemptAt: undefined,
      pendingDelivery: undefined,
    }));
  });

  it('clears stale pendingDelivery on awaitUser and nextAttemptAt/pendingDelivery on failVisible', () => {
    const sched = makeScheduler();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn: vi.fn(),
      recoverDelivery: vi.fn(),
      enabled: () => true,
      now: () => 2_000,
    });

    coordinator.restore(makeState({
      status: 'delivering',
      pendingDelivery: { kind: 'await_user', content: 'need input', startedAt: 1_500 },
    }));
    expect(coordinator.awaitUser('om_original')).toMatchObject({
      status: 'awaiting_user',
      pendingDelivery: undefined,
      nextAttemptAt: undefined,
    });

    coordinator.restore(makeState({
      status: 'backoff',
      nextAttemptAt: 10_000,
      pendingDelivery: { kind: 'completed', content: 'stale', startedAt: 1_500 },
    }));
    expect(coordinator.failVisible('om_original', undefined, 1, 'explicit_fail')).toMatchObject({
      status: 'failed',
      nextAttemptAt: undefined,
      pendingDelivery: undefined,
      lastErrorCode: 'explicit_fail',
    });
  });
});

describe('ReadonlyTaskContinuation numeric quota and authority fence hardening', () => {
  it.each([
    { ttlMs: Number.NaN, maxContinuations: Number.NaN, expectedTtl: READONLY_TASK_CONTINUATION_DEFAULT_TTL_MS, expectedMax: READONLY_TASK_CONTINUATION_DEFAULT_MAX },
    { ttlMs: Number.POSITIVE_INFINITY, maxContinuations: Number.POSITIVE_INFINITY, expectedTtl: READONLY_TASK_CONTINUATION_DEFAULT_TTL_MS, expectedMax: READONLY_TASK_CONTINUATION_DEFAULT_MAX },
    { ttlMs: Number.NEGATIVE_INFINITY, maxContinuations: -5, expectedTtl: READONLY_TASK_CONTINUATION_DEFAULT_TTL_MS, expectedMax: 1 },
    { ttlMs: 0, maxContinuations: 0, expectedTtl: 1, expectedMax: 1 },
    { ttlMs: 12_345.9, maxContinuations: 3.9, expectedTtl: 12_345, expectedMax: 3 },
    { ttlMs: READONLY_TASK_CONTINUATION_MAX_TTL_MS * 10, maxContinuations: 999, expectedTtl: READONLY_TASK_CONTINUATION_MAX_TTL_MS, expectedMax: READONLY_TASK_CONTINUATION_HARD_MAX },
  ])('normalizes hostile ttlMs=$ttlMs and maxContinuations=$maxContinuations inside hard caps', ({
    ttlMs, maxContinuations, expectedTtl, expectedMax,
  }) => {
    const sched = makeScheduler();
    let now = 10_000;
    const warn = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn,
      enabled: () => true,
      now: () => now,
      randomId: () => 'bounded',
    });

    const started = coordinator.start({
      turnId: 'om_original',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
      ttlMs,
      maxContinuations,
    });

    expect(Number.isFinite(started.expiresAt)).toBe(true);
    expect(started.expiresAt).toBe(10_000 + expectedTtl);
    expect(started.maxContinuations).toBe(expectedMax);
    expect(Number.isInteger(started.maxContinuations)).toBe(true);
    expect(started.maxContinuations).toBeLessThanOrEqual(READONLY_TASK_CONTINUATION_HARD_MAX);

    // Confirm expiry actually triggers at the clamped deadline.
    now = started.expiresAt;
    sched.activeTimers().at(-1)!.run();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      status: 'expired',
      lastErrorCode: 'readonly_continuation_expired',
    }));
  });

  it.each([
    ['NaN expiresAt', { expiresAt: Number.NaN }],
    ['NaN createdAt', { createdAt: Number.NaN }],
    ['inverted expiresAt < createdAt', { createdAt: 5_000, expiresAt: 4_000 }],
    ['NaN maxContinuations', { maxContinuations: Number.NaN }],
    ['zero maxContinuations', { maxContinuations: 0 }],
    ['above HARD_MAX maxContinuations', { maxContinuations: READONLY_TASK_CONTINUATION_HARD_MAX + 1 }],
    ['negative continuationsStarted', { continuationsStarted: -1 }],
    ['NaN nextAttemptAt on backoff', { status: 'backoff' as const, nextAttemptAt: Number.NaN }],
  ])('fails closed when restoring a live lease with corrupted numeric quota: %s', (_label, patch) => {
    const sched = makeScheduler();
    const warn = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn,
      enabled: () => true,
      now: () => 2_000,
    });

    coordinator.restore(makeState(patch));

    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      lastErrorCode: 'readonly_continuation_corrupted_state',
      nextAttemptAt: undefined,
    }));
    expect(sched.activeTimers()).toHaveLength(0);
  });

  it.each([
    ['whitespace app id', { requestLarkAppId: '   ', requestUserOpenId: 'ou_owner', senderType: 'user' as const }],
    ['whitespace open id only', { requestLarkAppId: 'app_test', requestUserOpenId: '   ', senderType: 'user' as const }],
    ['whitespace union id only', { requestLarkAppId: 'app_test', requestUserUnionId: '\t\n', senderType: 'user' as const }],
    ['valid open id + dirty object union id', { requestLarkAppId: 'app_test', requestUserOpenId: 'ou_owner', requestUserUnionId: {} as any, senderType: 'user' as const }],
    ['valid union id + dirty number open id', { requestLarkAppId: 'app_test', requestUserOpenId: 42 as any, requestUserUnionId: 'on_owner', senderType: 'user' as const }],
    ['valid open id + whitespace union id', { requestLarkAppId: 'app_test', requestUserOpenId: 'ou_owner', requestUserUnionId: '  ', senderType: 'user' as const }],
  ])('rejects malformed inherited caller identity (%s) on start and restore', (_label, badCaller) => {
    const sched = makeScheduler();
    const warn = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn,
      enabled: () => true,
      now: () => 2_000,
    });

    expect(() => coordinator.start({
      turnId: 'om_original',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: badCaller,
    })).toThrow('continuation_authority_required');

    coordinator.restore(makeState({ trustedCaller: badCaller }));
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      lastErrorCode: 'continuation_authority_not_resumable',
    }));
  });

  it('rejects explicit promotion on non-promotable statuses without erasing lastErrorCode', () => {
    const sched = makeScheduler();
    const persist = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist,
      enqueue: vi.fn(() => 1),
      warn: vi.fn(),
      recoverDelivery: vi.fn(),
      enabled: () => true,
      now: () => 2_000,
    });

    // 1. Failed lease with pendingWarning must not be promoted or have lastErrorCode wiped.
    coordinator.restore(makeState({
      startMode: 'automatic',
      status: 'failed',
      lastErrorCode: 'original_fatal_error',
      pendingWarning: { startedAt: 1_800, deliveryAttempts: 0, nextAttemptAt: 62_000 },
    }));
    expect(() => coordinator.start({
      turnId: 'om_original',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      startMode: 'explicit',
      trustedCaller: TRUSTED_CALLER,
    })).toThrow('readonly_continuation_already_active');
    expect((coordinator as any).state).toMatchObject({
      status: 'failed',
      lastErrorCode: 'original_fatal_error',
      startMode: 'automatic',
    });

    // 2. Delivering lease must not be promoted.
    coordinator.restore(makeState({
      startMode: 'automatic',
      status: 'delivering',
      pendingDelivery: { kind: 'completed', content: 'done', startedAt: 1_900 },
    }));
    expect(() => coordinator.start({
      turnId: 'om_original',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      startMode: 'explicit',
      trustedCaller: TRUSTED_CALLER,
    })).toThrow('readonly_continuation_already_active');

    // 3. Dispatching lease must not be promoted.
    const session: ReadonlyTaskContinuationSession = {
      sessionId: trackSession('session-dispatching-promote'),
      readonlyTaskContinuation: makeState({
        startMode: 'automatic',
        status: 'active',
      }),
    };
    attachReadonlyTaskContinuation(session, {
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: () => {
        expect(() => startReadonlyTaskContinuation(session, {
          turnId: 'om_original',
          workerGeneration: 1,
          authorizationMode: 'inherited',
          startMode: 'explicit',
          trustedCaller: TRUSTED_CALLER,
        })).toThrow('readonly_continuation_already_active');
        return 2;
      },
      warn: vi.fn(),
      enabled: () => true,
      now: () => 2_000,
    });
    session.readonlyTaskContinuation = makeState({
      startMode: 'automatic',
      status: 'dispatching',
    });
    expect(() => startReadonlyTaskContinuation(session, {
      turnId: 'om_original',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      startMode: 'explicit',
      trustedCaller: TRUSTED_CALLER,
    })).toThrow('readonly_continuation_already_active');
  });

  it('rejects same-turn explicit promotion when generation, caller, or controller mismatches', () => {
    const sched = makeScheduler();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn: vi.fn(),
      enabled: () => true,
      now: () => 2_000,
    });

    coordinator.restore(makeState({
      startMode: 'automatic',
      currentWorkerGeneration: 3,
      trustedCaller: TRUSTED_CALLER,
      trustedController: CONTROLLER_A,
    }));

    expect(() => coordinator.start({
      turnId: 'om_original',
      workerGeneration: 4,
      authorizationMode: 'inherited',
      startMode: 'explicit',
      trustedCaller: TRUSTED_CALLER,
      trustedController: CONTROLLER_A,
    })).toThrow('continuation_authority_mismatch');

    expect(() => coordinator.start({
      turnId: 'om_original',
      workerGeneration: 3,
      authorizationMode: 'inherited',
      startMode: 'explicit',
      trustedCaller: OTHER_CALLER,
      trustedController: CONTROLLER_A,
    })).toThrow('continuation_authority_mismatch');

    expect(() => coordinator.start({
      turnId: 'om_original',
      workerGeneration: 3,
      authorizationMode: 'inherited',
      startMode: 'explicit',
      trustedCaller: TRUSTED_CALLER,
      trustedController: CONTROLLER_B,
    })).toThrow('continuation_authority_mismatch');

    // Exact generation + caller + controller promotion still succeeds and clamps NaN inputs.
    const promoted = coordinator.start({
      turnId: 'om_original',
      workerGeneration: 3,
      authorizationMode: 'inherited',
      startMode: 'explicit',
      trustedCaller: TRUSTED_CALLER,
      trustedController: CONTROLLER_A,
      ttlMs: Number.NaN,
      maxContinuations: Number.NaN,
    });
    expect(promoted).toMatchObject({
      startMode: 'explicit',
      expiresAt: 2_000 + READONLY_TASK_CONTINUATION_DEFAULT_TTL_MS,
      maxContinuations: READONLY_TASK_CONTINUATION_DEFAULT_MAX,
    });
  });
});

describe('ReadonlyTaskContinuation concurrency, re-entrancy and session isolation hardening', () => {
  it('ignores stale active snapshots in onTerminal after cancel, completion, or new lease', () => {
    const sched = makeScheduler();
    const persist = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist,
      enqueue: vi.fn(() => 1),
      warn: vi.fn(),
      enabled: () => true,
      now: () => 2_000,
      randomId: () => 'new-lease',
    });

    const staleSnapshot = makeState();
    coordinator.restore(staleSnapshot);
    coordinator.cancelForUserInput('om_user_interrupt');
    persist.mockClear();

    const afterCancel = coordinator.onTerminal(staleSnapshot, {
      turnId: 'om_original',
      status: 'completed',
      workerGeneration: 1,
    });
    expect(afterCancel.status).toBe('cancelled');
    expect(persist).not.toHaveBeenCalled();
    expect(sched.activeTimers()).toHaveLength(0);

    // Start a brand-new lease; stale snapshot from old leaseId must not interfere.
    const fresh = coordinator.start({
      turnId: 'om_original',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    expect(fresh.leaseId).toBe('readonly-new-lease');
    persist.mockClear();

    const afterNewLease = coordinator.onTerminal(staleSnapshot, {
      turnId: 'om_original',
      status: 'completed',
      workerGeneration: 1,
    });
    expect(afterNewLease.leaseId).toBe('readonly-new-lease');
    expect(afterNewLease.status).toBe('active');
    expect(persist).not.toHaveBeenCalled();

    // Matching cloned snapshot still transitions normally.
    const clonedFresh = structuredClone(fresh);
    const transitioned = coordinator.onTerminal(clonedFresh, {
      turnId: 'om_original',
      status: 'completed',
      workerGeneration: 1,
    });
    expect(transitioned.status).toBe('backoff');
  });

  it('does not resurrect a lease when deps.enqueue synchronously cancels or disposes it', () => {
    const sched = makeScheduler();
    let coordinator!: ReadonlyTaskContinuationCoordinator<ScheduledTimer>;
    coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: () => {
        coordinator.cancelForUserInput('om_reentrant_user');
        return 9;
      },
      warn: vi.fn(),
      enabled: () => true,
      now: () => 2_000,
      randomId: () => 'next',
    });

    coordinator.restore(makeState());
    coordinator.onTerminal(makeState(), {
      turnId: 'om_original',
      status: 'completed',
      workerGeneration: 1,
    });
    sched.activeTimers().at(-1)!.run();

    expect((coordinator as any).state).toMatchObject({
      status: 'cancelled',
      cancelledByTurnId: 'om_reentrant_user',
    });
    expect(sched.activeTimers()).toHaveLength(0);

    // Also verify synchronous dispose during enqueue never arms an expiry timer or flips back to active.
    const sched2 = makeScheduler();
    let coordinator2!: ReadonlyTaskContinuationCoordinator<ScheduledTimer>;
    coordinator2 = new ReadonlyTaskContinuationCoordinator({
      schedule: sched2.schedule,
      cancel: sched2.cancel,
      persist: vi.fn(),
      enqueue: () => {
        coordinator2.dispose();
        return 11;
      },
      warn: vi.fn(),
      enabled: () => true,
      now: () => 2_000,
      randomId: () => 'next2',
    });

    coordinator2.restore(makeState());
    coordinator2.onTerminal(makeState(), {
      turnId: 'om_original',
      status: 'completed',
      workerGeneration: 1,
    });
    sched2.activeTimers().at(-1)!.run();

    expect((coordinator2 as any).state.status).toBe('dispatching');
    expect(sched2.activeTimers()).toHaveLength(0);
  });

  it.each([0, -1, Number.NaN, 1.5])('rejects invalid worker generation %s returned by enqueue', badGen => {
    const sched = makeScheduler();
    const warn = vi.fn();
    const coordinator = new ReadonlyTaskContinuationCoordinator({
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: () => badGen as any,
      warn,
      enabled: () => true,
      now: () => 2_000,
      randomId: () => 'badgen',
    });

    coordinator.restore(makeState());
    coordinator.onTerminal(makeState(), {
      turnId: 'om_original',
      status: 'completed',
      workerGeneration: 1,
    });
    sched.activeTimers().at(-1)!.run();

    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      lastErrorCode: 'readonly_continuation_enqueue_failed',
    }));
  });

  it('does not trigger restore side effects when startReadonlyTaskContinuation is called in sensitive states', () => {
    const sched = makeScheduler();
    const recoverDelivery = vi.fn();
    const warn = vi.fn();
    const attend = vi.fn();
    const sidDelivering = trackSession('sid-start-delivering');
    const sessionDelivering: ReadonlyTaskContinuationSession = {
      sessionId: sidDelivering,
      readonlyTaskContinuation: makeState({
        status: 'delivering',
        pendingDelivery: { kind: 'completed', content: 'final', startedAt: 1_900 },
      }),
    };
    attachReadonlyTaskContinuation(sessionDelivering, {
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn,
      attend,
      recoverDelivery,
      enabled: () => true,
      now: () => 2_000,
    });
    expect(recoverDelivery).toHaveBeenCalledTimes(1);

    expect(() => startReadonlyTaskContinuation(sessionDelivering, {
      turnId: 'om_new',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    })).toThrow('readonly_continuation_already_active');
    // Must not replay delivery a second time.
    expect(recoverDelivery).toHaveBeenCalledTimes(1);

    // Dispatching state must not be killed as dispatch_interrupted when start is called.
    const sidDispatching = trackSession('sid-start-dispatching');
    const warnDispatching = vi.fn();
    const sessionDispatching: ReadonlyTaskContinuationSession = {
      sessionId: sidDispatching,
    };
    attachReadonlyTaskContinuation(sessionDispatching, {
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: () => {
        expect(() => startReadonlyTaskContinuation(sessionDispatching, {
          turnId: 'om_other',
          workerGeneration: 1,
          authorizationMode: 'inherited',
          trustedCaller: TRUSTED_CALLER,
        })).toThrow('readonly_continuation_already_active');
        return 5;
      },
      warn: warnDispatching,
      enabled: () => true,
      now: () => 2_000,
      randomId: () => 'disp',
    });
    startReadonlyTaskContinuation(sessionDispatching, {
      turnId: 'om_original',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    handleReadonlyTaskContinuationTerminal(sessionDispatching, {
      turnId: 'om_original',
      status: 'completed',
      workerGeneration: 1,
    });
    sched.activeTimers().at(-1)!.run();
    expect(sessionDispatching.readonlyTaskContinuation?.status).toBe('active');
    expect(warnDispatching).not.toHaveBeenCalled();

    // Pending warning & warningDispatched must not re-fire warn or attend on start.
    const sidWarning = trackSession('sid-start-warning');
    const warnPending = vi.fn();
    const attendPending = vi.fn();
    const sessionWarning: ReadonlyTaskContinuationSession = {
      sessionId: sidWarning,
      readonlyTaskContinuation: makeState({
        status: 'failed',
        lastErrorCode: 'err',
        pendingWarning: { startedAt: 1_900, deliveryAttempts: 0 },
      }),
    };
    attachReadonlyTaskContinuation(sessionWarning, {
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn: warnPending,
      attend: attendPending,
      enabled: () => true,
      now: () => 2_000,
    });
    expect(warnPending).toHaveBeenCalledTimes(1);
    expect(attendPending).toHaveBeenCalledTimes(1);

    expect(() => startReadonlyTaskContinuation(sessionWarning, {
      turnId: 'om_new',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    })).toThrow('readonly_continuation_already_active');
    expect(warnPending).toHaveBeenCalledTimes(1);
    expect(attendPending).toHaveBeenCalledTimes(1);

    // Once warning is acknowledged, starting a new lease must not duplicate attend().
    completeReadonlyTaskContinuationWarning(sessionWarning, 'readonly-lease', 'om_warn_ack');
    const restarted = startReadonlyTaskContinuation(sessionWarning, {
      turnId: 'om_after_warn',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    expect(restarted?.status).toBe('active');
    expect(attendPending).toHaveBeenCalledTimes(1);
  });

  it('isolates stale session handles after same-sessionId reattachment', () => {
    const sid = trackSession('sid-shared-isolation');
    const schedA = makeScheduler();
    const schedB = makeScheduler();
    const sessionA: ReadonlyTaskContinuationSession = { sessionId: sid };
    const sessionB: ReadonlyTaskContinuationSession = { sessionId: sid };

    attachReadonlyTaskContinuation(sessionA, {
      schedule: schedA.schedule,
      cancel: schedA.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 1),
      warn: vi.fn(),
      enabled: () => true,
      now: () => 1_000,
      randomId: () => 'leaseA',
    });
    startReadonlyTaskContinuation(sessionA, {
      turnId: 'om_a',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    expect(schedA.activeTimers()).toHaveLength(1);

    // Re-attach same sessionId with a new session object: old timer must be disposed.
    attachReadonlyTaskContinuation(sessionB, {
      schedule: schedB.schedule,
      cancel: schedB.cancel,
      persist: vi.fn(),
      enqueue: vi.fn(() => 2),
      warn: vi.fn(),
      enabled: () => true,
      now: () => 2_000,
      randomId: () => 'leaseB',
    });
    expect(schedA.activeTimers()).toHaveLength(0);

    const stateB = startReadonlyTaskContinuation(sessionB, {
      turnId: 'om_b',
      workerGeneration: 2,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    expect(stateB?.leaseId).toBe('readonly-leaseB');

    // Every wrapper called with stale sessionA must leave sessionB completely untouched.
    startReadonlyTaskContinuation(sessionA, {
      turnId: 'om_a2',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    handleReadonlyTaskContinuationTerminal(sessionA, {
      turnId: 'om_b',
      status: 'completed',
      workerGeneration: 2,
    });
    completeReadonlyTaskContinuation(sessionA, 'om_b', undefined, 'om_msg', 2);
    completeReadonlyTaskContinuationOriginalBusinessFinal(sessionA, 'om_b', 2, 'om_msg');
    beginReadonlyTaskContinuationDelivery(sessionA, 'om_b', undefined, 2, {
      kind: 'completed',
      content: 'hijack',
    });
    failReadonlyTaskContinuationVisible(sessionA, 'om_b', undefined, 2, 'hijack_fail');
    completeReadonlyTaskContinuationWarning(sessionA, 'readonly-leaseB', 'om_w');
    failReadonlyTaskContinuationWarningDelivery(sessionA, 'readonly-leaseB');
    finishReadonlyTaskContinuationAwaitUser(sessionA, 'om_b', undefined, 'om_w', 2);
    awaitReadonlyTaskContinuationUser(sessionA, 'om_b');
    cancelReadonlyTaskContinuationExplicit(sessionA, 'om_b');
    cancelReadonlyTaskContinuationForUserInput(sessionA, 'om_interrupt');
    disposeReadonlyTaskContinuation(sessionA);

    expect(sessionB.readonlyTaskContinuation).toMatchObject({
      leaseId: 'readonly-leaseB',
      status: 'active',
      currentTurnId: 'om_b',
    });
    expect(schedB.activeTimers()).toHaveLength(1);

    // Real sessionB handle still works, and lightweight { sessionId } teardown still disposes it.
    expect(cancelReadonlyTaskContinuationForUserInput(sessionB, 'om_real_user')).toMatchObject({
      status: 'cancelled',
      cancelledByTurnId: 'om_real_user',
    });
    disposeReadonlyTaskContinuation({ sessionId: sid });
    expect(schedB.activeTimers()).toHaveLength(0);
  });
});

describe('ReadonlyTaskContinuation wrapped.enqueue rollback hardening', () => {
  it('rolls back copied routing contexts when pre-enqueue persist throws', () => {
    const sid = trackSession('sid-rollback-persist');
    const sched = makeScheduler();
    const session: ReadonlyTaskContinuationSession = {
      sessionId: sid,
      turnReplyContexts: { om_original: { inThread: true } },
      replyTargets: { om_original: { rootMessageId: 'om_root' } },
    };
    let failRoutingPersist = false;
    const persist = vi.fn(() => {
      if (failRoutingPersist) {
        failRoutingPersist = false;
        throw new Error('disk full');
      }
    });
    const enqueue = vi.fn(() => 2);

    attachReadonlyTaskContinuation(session, {
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist,
      enqueue,
      warn: vi.fn(),
      enabled: () => true,
      now: () => 1_000,
      randomId: vi.fn().mockReturnValueOnce('lease').mockReturnValueOnce('cont1'),
    });

    startReadonlyTaskContinuation(session, {
      turnId: 'om_original',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    handleReadonlyTaskContinuationTerminal(session, {
      turnId: 'om_original',
      status: 'completed',
      workerGeneration: 1,
    });

    // Let dispatching commit succeed, then fail the routing-context persist inside wrapped.enqueue.
    let calls = 0;
    persist.mockImplementation(() => {
      calls++;
      if (calls === 2) throw new Error('routing persist failed');
    });

    sched.activeTimers().at(-1)!.run();

    expect(enqueue).not.toHaveBeenCalled();
    expect(session.turnReplyContexts).toEqual({ om_original: { inThread: true } });
    expect(session.replyTargets).toEqual({ om_original: { rootMessageId: 'om_root' } });
    expect(session.readonlyTaskContinuation).toMatchObject({
      status: 'failed',
      lastErrorCode: 'readonly_continuation_enqueue_failed',
    });
  });

  it.each([
    ['returns false', () => false as const],
    ['throws synchronously', () => { throw new Error('worker closed'); }],
    ['returns invalid generation 0', () => 0 as any],
  ])('rolls back copied routing contexts and flushes cleanup when deps.enqueue %s', (_label, enqueueImpl) => {
    const sid = trackSession(`sid-rollback-${_label.replace(/\s+/g, '-')}`);
    const sched = makeScheduler();
    const session: ReadonlyTaskContinuationSession = {
      sessionId: sid,
      turnReplyContexts: { om_original: { inThread: true } },
      replyTargets: { om_original: { rootMessageId: 'om_root' } },
    };
    const persistedRoutingKeys: string[][] = [];
    const persist = vi.fn(() => {
      persistedRoutingKeys.push(Object.keys(session.turnReplyContexts ?? {}));
    });

    attachReadonlyTaskContinuation(session, {
      schedule: sched.schedule,
      cancel: sched.cancel,
      persist,
      enqueue: enqueueImpl,
      warn: vi.fn(),
      enabled: () => true,
      now: () => 1_000,
      randomId: vi.fn().mockReturnValueOnce('lease').mockReturnValueOnce('orphan1'),
    });

    startReadonlyTaskContinuation(session, {
      turnId: 'om_original',
      workerGeneration: 1,
      authorizationMode: 'inherited',
      trustedCaller: TRUSTED_CALLER,
    });
    handleReadonlyTaskContinuationTerminal(session, {
      turnId: 'om_original',
      status: 'completed',
      workerGeneration: 1,
    });

    sched.activeTimers().at(-1)!.run();

    // Memory must not retain the orphan synthetic turnId key.
    expect(session.turnReplyContexts).toEqual({ om_original: { inThread: true } });
    expect(session.replyTargets).toEqual({ om_original: { rootMessageId: 'om_root' } });
    // Durable persist must have observed the rolled-back key set after cleanup.
    expect(persistedRoutingKeys.at(-1)).toEqual(['om_original']);
    expect(session.readonlyTaskContinuation).toMatchObject({
      status: 'failed',
      lastErrorCode: 'readonly_continuation_enqueue_failed',
    });
  });
});
