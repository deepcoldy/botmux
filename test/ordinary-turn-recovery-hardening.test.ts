import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachOrdinaryTurnRecovery,
  beginOrdinaryTurnRecovery,
  cancelOrdinaryTurnRecoveryForUserInput,
  DEFAULT_ORDINARY_TURN_RECOVERY_PACING,
  disposeOrdinaryTurnRecovery,
  handleOrdinaryTurnRecoveryTerminal,
  ORDINARY_RECOVERY_BUSY_RECHECK_MS,
  ordinaryTurnRecoveryArmed,
  ordinaryTurnRecoveryHandlesTerminal,
  OrdinaryTurnRecoveryCoordinator,
  reconcileOrdinaryTurnRecoveryTerminalReceipt,
  RECOVERY_PREPARE_TIMEOUT,
  RECOVERY_QUEUED_UNRECOVERED,
  requireOrdinaryTurnRecoveryAttention,
  stageOrdinaryTurnRecoveryTerminal,
  type OrdinaryTurnRecoveryDeps,
  type OrdinaryTurnRecoverySession,
  type OrdinaryTurnRecoveryState,
  type OrdinaryTurnRecoveryTerminal,
} from '../src/services/ordinary-turn-recovery.js';
import { GRANT_ROUTE_CLIENT_TIMEOUT_MS } from '../src/platform/credential-grant-budget.js';

interface FakeTimer {
  at: number;
  delayMs: number;
  run: () => void;
}

function fakeClock(start = 10_000) {
  let now = start;
  const timers = new Set<FakeTimer>();
  const scheduledDelays: number[] = [];
  return {
    now: () => now,
    schedule: (delayMs: number, run: () => void): FakeTimer => {
      const clamped = Math.max(0, delayMs);
      scheduledDelays.push(clamped);
      const timer: FakeTimer = { at: now + clamped, delayMs: clamped, run };
      timers.add(timer);
      return timer;
    },
    cancel: (timer: FakeTimer) => { timers.delete(timer); },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers].filter(t => t.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due);
        now = Math.max(now, due.at);
        due.run();
      }
      now = target;
    },
    pending: () => [...timers].map(t => ({ at: t.at, delayMs: t.delayMs })),
    scheduledDelays,
  };
}

function runningState(overrides: Partial<OrdinaryTurnRecoveryState> = {}): OrdinaryTurnRecoveryState {
  return {
    logicalTurnId: 'om_owner',
    currentTurnId: 'om_owner',
    continuationsStarted: 0,
    status: 'running',
    ...overrides,
  };
}

const sessionsToDispose: OrdinaryTurnRecoverySession[] = [];
function trackSession(session: OrdinaryTurnRecoverySession): OrdinaryTurnRecoverySession {
  sessionsToDispose.push(session);
  return session;
}

afterEach(() => {
  for (const session of sessionsToDispose.splice(0)) {
    disposeOrdinaryTurnRecovery(session);
  }
});

describe('1. armBackoff prepare vs finish exception boundaries & atomic warnOnce', () => {
  it.each(['no-prepare', 'sync-prepare'] as const)(
    'preserves the dispatching fence and reports via onError when commit(running) throws after sync enqueue=true (%s)',
    mode => {
      const scheduled: Array<() => void> = [];
      const persisted: OrdinaryTurnRecoveryState[] = [];
      const enqueue = vi.fn(() => true);
      const warn = vi.fn();
      const onError = vi.fn();
      const persistError = new Error('sqlite busy on running commit');
      const coordinator = new OrdinaryTurnRecoveryCoordinator({
        schedule: (_delay, run) => { scheduled.push(run); return run; },
        cancel: vi.fn(),
        persist: value => {
          if (value.status === 'running') throw persistError;
          persisted.push(structuredClone(value));
        },
        ...(mode === 'sync-prepare' ? { prepare: () => undefined } : {}),
        enqueue,
        warn,
        onError,
        now: () => 5_000,
        randomId: () => 'sync-1',
        backoffMs: [1_000],
      });

      coordinator.onTerminal(runningState(), {
        turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true,
      });

      expect(() => scheduled[0]!()).not.toThrow();
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(persistError);
      expect(warn).not.toHaveBeenCalled();
      expect(persisted.some(s => s.status === 'attention_required')).toBe(false);
      expect(persisted.at(-1)).toMatchObject({
        status: 'dispatching',
        currentTurnId: 'bmx-recovery-sync-1',
        continuationsStarted: 1,
      });

      // Re-firing the stale backoff callback cannot replay the already-accepted continuation.
      scheduled[0]!();
      expect(enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['enqueue-false', 'enqueue-throws', 'sync-prepare-throws'] as const)(
    'persists attention_required atomically in a single write when %s',
    scenario => {
      const scheduled: Array<() => void> = [];
      const persisted: OrdinaryTurnRecoveryState[] = [];
      const warn = vi.fn();
      const coordinator = new OrdinaryTurnRecoveryCoordinator({
        schedule: (_delay, run) => { scheduled.push(run); return run; },
        cancel: vi.fn(),
        persist: value => { persisted.push(structuredClone(value)); },
        ...(scenario === 'sync-prepare-throws'
          ? { prepare: () => { throw new Error('sync prepare exploded'); } }
          : {}),
        enqueue: () => {
          if (scenario === 'enqueue-throws') throw new Error('ipc closed');
          return false;
        },
        warn,
        now: () => 5_000,
        randomId: () => 'fail-1',
        backoffMs: [1_000],
      });

      coordinator.onTerminal(runningState(), {
        turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true,
      });
      persisted.length = 0;

      scheduled[0]!();

      const attentionWrites = persisted.filter(s => s.status === 'attention_required');
      expect(attentionWrites).toHaveLength(1);
      expect(attentionWrites[0]).toMatchObject({
        status: 'attention_required',
        lastErrorCode: 'recovery_enqueue_failed',
        warningDispatched: true,
        failureNoticeOwed: true,
        alertSentAt: 5_000,
      });
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );

  it('does not double-enter failPreparation when !enqueued persistence fails on the sync path', () => {
    const scheduled: Array<() => void> = [];
    let attentionAttempts = 0;
    const warn = vi.fn();
    const coordinator = new OrdinaryTurnRecoveryCoordinator({
      schedule: (_delay, run) => { scheduled.push(run); return run; },
      cancel: vi.fn(),
      persist: value => {
        if (value.status === 'attention_required') {
          attentionAttempts += 1;
          throw new Error('disk full');
        }
      },
      enqueue: () => false,
      warn,
      now: () => 5_000,
      randomId: () => 'sync-enq-fail',
      backoffMs: [1_000],
    });

    coordinator.onTerminal(runningState(), {
      turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    expect(() => scheduled[0]!()).toThrow('disk full');
    expect(attentionAttempts).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('catches prepareTimer timeout persistence errors via onError without throwing or replaying', async () => {
    const clock = fakeClock(10_000);
    const persisted: OrdinaryTurnRecoveryState[] = [];
    const enqueue = vi.fn(() => true);
    const warn = vi.fn();
    const onError = vi.fn();
    const timeoutPersistError = new Error('disk full on prepare timeout');
    let releasePrepare!: () => void;

    const coordinator = new OrdinaryTurnRecoveryCoordinator({
      schedule: clock.schedule,
      cancel: clock.cancel,
      persist: value => {
        if (value.status === 'attention_required') throw timeoutPersistError;
        persisted.push(structuredClone(value));
      },
      prepare: () => new Promise<void>(resolve => { releasePrepare = resolve; }),
      enqueue,
      warn,
      onError,
      now: clock.now,
      randomId: () => 'async-timeout',
      backoffMs: [1_000],
    });

    coordinator.onTerminal(runningState(), {
      turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    clock.advance(1_000);
    expect(persisted.at(-1)?.status).toBe('dispatching');

    expect(() => clock.advance(GRANT_ROUTE_CLIENT_TIMEOUT_MS)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(timeoutPersistError);
    expect(warn).not.toHaveBeenCalled();
    expect(persisted.at(-1)).toMatchObject({
      status: 'dispatching',
      currentTurnId: 'bmx-recovery-async-timeout',
    });

    // Late resolution after timeout must still be fenced by generation.
    releasePrepare();
    await Promise.resolve();
    await Promise.resolve();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('persists prepareTimer timeout attention_required atomically in a single write', () => {
    const clock = fakeClock(10_000);
    const persisted: OrdinaryTurnRecoveryState[] = [];
    const warn = vi.fn();

    const coordinator = new OrdinaryTurnRecoveryCoordinator({
      schedule: clock.schedule,
      cancel: clock.cancel,
      persist: value => { persisted.push(structuredClone(value)); },
      prepare: () => new Promise<void>(() => {}),
      enqueue: vi.fn(() => true),
      warn,
      now: clock.now,
      randomId: () => 'async-timeout-ok',
      backoffMs: [1_000],
    });

    coordinator.onTerminal(runningState(), {
      turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    clock.advance(1_000);
    persisted.length = 0;

    clock.advance(GRANT_ROUTE_CLIENT_TIMEOUT_MS);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      status: 'attention_required',
      lastErrorCode: RECOVERY_PREPARE_TIMEOUT,
      warningDispatched: true,
      failureNoticeOwed: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('2. cross-session identity fences & attachOrdinaryTurnRecovery failure rollback', () => {
  it('blocks stale session instances sharing the same sessionId across all four entrypoints', () => {
    const clock = fakeClock(20_000);
    const persist = vi.fn();
    const warn = vi.fn();
    const enqueue = vi.fn(() => true);
    const liveSession = trackSession({
      sessionId: 'sid-shared-fence',
      ordinaryTurnRecovery: runningState({ status: 'backoff', nextAttemptAt: 25_000 }),
    });
    attachOrdinaryTurnRecovery(liveSession, {
      schedule: clock.schedule,
      cancel: clock.cancel,
      persist,
      enqueue,
      warn,
      now: clock.now,
      backoffMs: [5_000],
    });
    persist.mockClear();
    const liveSnapshot = structuredClone(liveSession.ordinaryTurnRecovery);

    const staleSession: OrdinaryTurnRecoverySession = {
      sessionId: 'sid-shared-fence',
      ordinaryTurnRecovery: runningState({
        logicalTurnId: 'om_stale',
        currentTurnId: 'om_stale',
        status: 'running',
      }),
    };
    const staleSnapshot = structuredClone(staleSession.ordinaryTurnRecovery);

    expect(handleOrdinaryTurnRecoveryTerminal(staleSession, {
      turnId: 'om_stale', status: 'failed', errorCode: 'provider_server_error', retryable: true,
    })).toEqual(staleSnapshot);
    expect(beginOrdinaryTurnRecovery(staleSession, 'om_stale_next')).toEqual(staleSnapshot);
    expect(cancelOrdinaryTurnRecoveryForUserInput(staleSession, 'om_stale_cancel')).toEqual(staleSnapshot);
    expect(requireOrdinaryTurnRecoveryAttention(staleSession, 'om_stale', 'recovery_delivery_failed'))
      .toEqual(staleSnapshot);

    // Even when staleSession looks cancellable (backoff), it must not cancel liveSession's timer.
    staleSession.ordinaryTurnRecovery = runningState({
      logicalTurnId: 'om_stale',
      currentTurnId: 'om_stale',
      status: 'backoff',
      nextAttemptAt: 25_000,
    });
    const staleBackoffSnapshot = structuredClone(staleSession.ordinaryTurnRecovery);
    expect(cancelOrdinaryTurnRecoveryForUserInput(staleSession, 'om_stale_cancel'))
      .toEqual(staleBackoffSnapshot);

    expect(persist).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(liveSession.ordinaryTurnRecovery).toEqual(liveSnapshot);
    expect(clock.pending()).toHaveLength(1);
  });

  it('clears nextAttemptAt, uses deps.now, and preserves causeErrorCode on interrupted restore', () => {
    const persisted: OrdinaryTurnRecoveryState[] = [];
    const warn = vi.fn();
    const session = trackSession({
      sessionId: 'sid-interrupted-fields',
      ordinaryTurnRecovery: runningState({
        status: 'backoff',
        nextAttemptAt: 99_999,
        lastErrorCode: 'provider_unexpected_eof',
      }),
    });

    attachOrdinaryTurnRecovery(session, {
      schedule: vi.fn(),
      cancel: vi.fn(),
      persist: s => { persisted.push(structuredClone(s)); },
      enqueue: vi.fn(() => true),
      warn,
      now: () => 42_000,
      resumeRecoveryOnRestore: false,
    });

    expect(session.ordinaryTurnRecovery).toMatchObject({
      status: 'attention_required',
      lastErrorCode: 'recovery_restart_unverified',
      causeErrorCode: 'provider_unexpected_eof',
      alertSentAt: 42_000,
      warningDispatched: true,
      failureNoticeOwed: true,
    });
    expect(session.ordinaryTurnRecovery?.nextAttemptAt).toBeUndefined();
    expect(persisted).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('rolls back session state and disposes registry when interrupted persist fails during attach', () => {
    const initial = runningState({
      status: 'dispatching',
      currentTurnId: 'bmx-recovery-1',
      continuationsStarted: 1,
      lastErrorCode: 'provider_server_error',
    });
    const session = trackSession({
      sessionId: 'sid-attach-interrupted-fail',
      ordinaryTurnRecovery: structuredClone(initial),
    });
    const warn = vi.fn();

    expect(() => attachOrdinaryTurnRecovery(session, {
      schedule: vi.fn(),
      cancel: vi.fn(),
      persist: () => { throw new Error('disk full during attach'); },
      enqueue: vi.fn(() => true),
      warn,
      now: () => 42_000,
    })).toThrow('disk full during attach');

    expect(session.ordinaryTurnRecovery).toEqual(initial);
    expect(warn).not.toHaveBeenCalled();
    expect(ordinaryTurnRecoveryArmed(session)).toBe(false);
  });

  it('disposes armed timers and registry entry when reconcile throws during attach', () => {
    const clock = fakeClock(10_000);
    const initial = runningState({
      status: 'backoff',
      nextAttemptAt: 15_000,
      pendingTerminal: { turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true },
    });
    const session = trackSession({
      sessionId: 'sid-attach-reconcile-fail',
      ordinaryTurnRecovery: structuredClone(initial),
    });

    expect(() => attachOrdinaryTurnRecovery(session, {
      schedule: clock.schedule,
      cancel: clock.cancel,
      persist: () => { throw new Error('reconcile persist failed'); },
      enqueue: vi.fn(() => true),
      warn: vi.fn(),
      now: clock.now,
    })).toThrow('reconcile persist failed');

    expect(ordinaryTurnRecoveryArmed(session)).toBe(false);
    expect(clock.pending()).toEqual([]);
    expect(session.ordinaryTurnRecovery).toEqual(initial);
  });
});

describe('3. pendingTerminal receipt resurrection & missing persistence fixes', () => {
  it('strips pendingTerminal in both commit() and retain()', () => {
    const persisted: OrdinaryTurnRecoveryState[] = [];
    const retained: OrdinaryTurnRecoveryState[] = [];
    let failCancel = false;
    const coordinator = new OrdinaryTurnRecoveryCoordinator({
      schedule: vi.fn(),
      cancel: vi.fn(),
      persist: s => {
        if (failCancel && s.status === 'cancelled') throw new Error('cancel write failed');
        persisted.push(structuredClone(s));
      },
      retain: s => { retained.push(structuredClone(s)); },
      enqueue: vi.fn(() => true),
      warn: vi.fn(),
      supersedeOnUserInput: true,
      now: () => 1_000,
      backoffMs: [2_000],
    });

    const withReceipt = runningState({
      pendingTerminal: { turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true },
    });
    coordinator.restore(withReceipt);
    const next = coordinator.onTerminal(withReceipt, {
      turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    expect(next.pendingTerminal).toBeUndefined();
    expect(persisted.at(-1)?.pendingTerminal).toBeUndefined();

    // Restore again with a stale receipt, then force retain() on cancel persist failure.
    coordinator.restore({ ...next, pendingTerminal: withReceipt.pendingTerminal });
    failCancel = true;
    const cancelled = coordinator.cancelForUserInput('om_stop');
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.pendingTerminal).toBeUndefined();
    expect(retained.at(-1)?.pendingTerminal).toBeUndefined();
  });

  it('clears coordinator memory pendingTerminal in reconcile else-branch without re-arming backoff timer', () => {
    const clock = fakeClock(10_000);
    const persisted: OrdinaryTurnRecoveryState[] = [];
    const session = trackSession({
      sessionId: 'sid-reconcile-else',
      ordinaryTurnRecovery: runningState({
        status: 'backoff',
        nextAttemptAt: 15_000,
        pendingTerminal: { turnId: 'om_owner', status: 'completed' },
      }),
    });

    attachOrdinaryTurnRecovery(session, {
      schedule: clock.schedule,
      cancel: clock.cancel,
      persist: s => { persisted.push(structuredClone(s)); },
      enqueue: vi.fn(() => true),
      warn: vi.fn(),
      now: clock.now,
      backoffMs: [5_000],
    });

    // Backoff timer was armed once during restore, not re-armed by reconcile.
    expect(clock.scheduledDelays).toEqual([5_000]);
    expect(clock.pending()).toHaveLength(1);
    expect(session.ordinaryTurnRecovery?.pendingTerminal).toBeUndefined();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.pendingTerminal).toBeUndefined();

    // Subsequent cancel writes clean state without resurrecting the reconciled receipt.
    cancelOrdinaryTurnRecoveryForUserInput(session, 'om_new');
    expect(session.ordinaryTurnRecovery?.pendingTerminal).toBeUndefined();
    expect(persisted.at(-1)?.pendingTerminal).toBeUndefined();
  });

  it('explicitly persists and clears memory when reconcile if-branch onTerminal performs no persistence (provider_rate_limited)', () => {
    const persisted: OrdinaryTurnRecoveryState[] = [];
    let failPersist = false;
    const session = trackSession({
      sessionId: 'sid-reconcile-rate-limited',
      ordinaryTurnRecovery: runningState(),
    });

    attachOrdinaryTurnRecovery(session, {
      schedule: vi.fn(),
      cancel: vi.fn(),
      persist: s => {
        if (failPersist) throw new Error('transient disk error');
        persisted.push(structuredClone(s));
      },
      enqueue: vi.fn(() => true),
      warn: vi.fn(),
      now: () => 10_000,
    });

    stageOrdinaryTurnRecoveryTerminal(session, {
      turnId: 'om_owner',
      status: 'failed',
      errorCode: 'provider_rate_limited',
      retryable: true,
    });
    expect(session.ordinaryTurnRecovery?.pendingTerminal).toBeDefined();

    // If the cleanup write fails, the receipt stays staged for retry.
    failPersist = true;
    expect(() => reconcileOrdinaryTurnRecoveryTerminalReceipt(session)).toThrow('transient disk error');
    expect(session.ordinaryTurnRecovery?.pendingTerminal).toMatchObject({
      turnId: 'om_owner', errorCode: 'provider_rate_limited',
    });

    // Once storage recovers, reconcile persists the clean state once and clears memory.
    failPersist = false;
    reconcileOrdinaryTurnRecoveryTerminalReceipt(session);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ status: 'running', currentTurnId: 'om_owner' });
    expect(persisted[0]?.pendingTerminal).toBeUndefined();
    expect(session.ordinaryTurnRecovery?.pendingTerminal).toBeUndefined();

    // A second reconcile is a no-op (no duplicate writes).
    reconcileOrdinaryTurnRecoveryTerminalReceipt(session);
    expect(persisted).toHaveLength(1);
  });

  it('clears coordinator memory receipt on attach when restored running state carries a rate-limited pendingTerminal', () => {
    const persisted: OrdinaryTurnRecoveryState[] = [];
    const session = trackSession({
      sessionId: 'sid-restore-rate-limited-receipt',
      ordinaryTurnRecovery: runningState({
        pendingTerminal: {
          turnId: 'om_owner',
          status: 'failed',
          errorCode: 'provider_rate_limited',
          retryable: true,
        },
      }),
    });

    attachOrdinaryTurnRecovery(session, {
      schedule: vi.fn(),
      cancel: vi.fn(),
      persist: s => { persisted.push(structuredClone(s)); },
      enqueue: vi.fn(() => true),
      warn: vi.fn(),
      now: () => 10_000,
    });

    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.pendingTerminal).toBeUndefined();
    expect(session.ordinaryTurnRecovery?.pendingTerminal).toBeUndefined();
  });
});

describe('4. folded/absorbed queued member ownership alignment', () => {
  it('recognizes a queued member folded into a prior host via foldedAbsorbedTurnHosts after owner promotion', () => {
    const warn = vi.fn();
    const session = trackSession({
      sessionId: 'sid-folded-provenance-queued',
      ordinaryTurnRecovery: runningState({
        logicalTurnId: 'om_m2',
        currentTurnId: 'om_m2',
        queuedLogicalTurnIds: ['om_m3', 'om_m4'],
        foldedAbsorbedTurnHosts: { om_m2: 'om_m1', om_m3: 'om_m1' },
      }),
    });

    attachOrdinaryTurnRecovery(session, {
      schedule: vi.fn(),
      cancel: vi.fn(),
      persist: vi.fn(),
      enqueue: vi.fn(() => true),
      warn,
      ownsQueuedFailure: t => t.status === 'failed',
    });

    const lateFoldedMember: OrdinaryTurnRecoveryTerminal = {
      turnId: 'om_m3',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
      absorbedIntoHostTurnId: 'om_m1',
    };

    expect(ordinaryTurnRecoveryHandlesTerminal(session, lateFoldedMember)).toBe(true);
    handleOrdinaryTurnRecoveryTerminal(session, lateFoldedMember);

    // Must prune om_m3 silently without adopting it over running owner om_m2 or spamming a card.
    expect(session.ordinaryTurnRecovery).toMatchObject({
      logicalTurnId: 'om_m2',
      currentTurnId: 'om_m2',
      status: 'running',
      queuedLogicalTurnIds: ['om_m4'],
    });
    expect(session.ordinaryTurnRecovery?.foldedAbsorbedTurnHosts).toEqual({ om_m2: 'om_m1' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not falsely claim absorbedRecoveryIndependent members when ownsQueuedFailure is false, even while owner awaits own terminal', () => {
    const warn = vi.fn();
    const session = trackSession({
      sessionId: 'sid-independent-unowned',
      ordinaryTurnRecovery: runningState({
        logicalTurnId: 'om_m1',
        currentTurnId: 'om_m1',
        queuedLogicalTurnIds: ['om_m2'],
      }),
    });

    attachOrdinaryTurnRecovery(session, {
      schedule: vi.fn(),
      cancel: vi.fn(),
      persist: vi.fn(),
      enqueue: vi.fn(() => true),
      warn,
      ownsQueuedFailure: () => false,
    });

    const independentTerminal: OrdinaryTurnRecoveryTerminal = {
      turnId: 'om_m2',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
      absorbedIntoHostTurnId: 'om_m1',
      absorbedRecoveryIndependent: true,
    };

    // Must return false (not fall through to ownerAwaitingOwnTerminal) so fallback notice stays intact.
    expect(ordinaryTurnRecoveryHandlesTerminal(session, independentTerminal)).toBe(false);
    handleOrdinaryTurnRecoveryTerminal(session, independentTerminal);
    expect(session.ordinaryTurnRecovery).toMatchObject({
      logicalTurnId: 'om_m1',
      currentTurnId: 'om_m1',
      status: 'running',
    });
    expect(session.ordinaryTurnRecovery?.queuedLogicalTurnIds).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('claims absorbedRecoveryIndependent members when ownsQueuedFailure is true, including via foldedAbsorbedTurnHosts', () => {
    const warn = vi.fn();
    const session = trackSession({
      sessionId: 'sid-independent-owned-provenance',
      ordinaryTurnRecovery: runningState({
        logicalTurnId: 'om_m2',
        currentTurnId: 'om_m2',
        queuedLogicalTurnIds: ['om_m3'],
        foldedAbsorbedTurnHosts: { om_m3: 'om_m1' },
      }),
    });

    attachOrdinaryTurnRecovery(session, {
      schedule: vi.fn(),
      cancel: vi.fn(),
      persist: vi.fn(),
      enqueue: vi.fn(() => true),
      warn,
      ownsQueuedFailure: t => t.status === 'failed',
      now: () => 50_000,
    });

    const independentViaProvenance: OrdinaryTurnRecoveryTerminal = {
      turnId: 'om_m3',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
      absorbedIntoHostTurnId: 'om_m1',
      absorbedRecoveryIndependent: true,
    };

    expect(ordinaryTurnRecoveryHandlesTerminal(session, independentViaProvenance)).toBe(true);
    handleOrdinaryTurnRecoveryTerminal(session, independentViaProvenance);
    expect(session.ordinaryTurnRecovery).toMatchObject({
      logicalTurnId: 'om_m2',
      currentTurnId: 'om_m2',
      status: 'running',
    });
    expect(session.ordinaryTurnRecovery?.queuedLogicalTurnIds).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({
      logicalTurnId: 'om_m3',
      lastErrorCode: RECOVERY_QUEUED_UNRECOVERED,
    });
  });

  it('returns false for absorbedRecoveryIndependent under restricted recoverableErrorCodes policy', () => {
    const session = trackSession({
      sessionId: 'sid-independent-restricted',
      ordinaryTurnRecovery: runningState({
        logicalTurnId: 'om_m1',
        currentTurnId: 'om_m1',
        queuedLogicalTurnIds: ['om_m2'],
      }),
    });

    attachOrdinaryTurnRecovery(session, {
      schedule: vi.fn(),
      cancel: vi.fn(),
      persist: vi.fn(),
      enqueue: vi.fn(() => true),
      warn: vi.fn(),
      recoverableErrorCodes: ['codex_capacity_exceeded'],
      ownsQueuedFailure: () => true,
    });

    expect(ordinaryTurnRecoveryHandlesTerminal(session, {
      turnId: 'om_m2',
      status: 'failed',
      errorCode: 'codex_capacity_exceeded',
      absorbedIntoHostTurnId: 'om_m1',
      absorbedRecoveryIndependent: true,
    })).toBe(false);
  });
});

describe('5. window expiry fence & post-busy settle period collapse', () => {
  function windowedHarness(occupiedRef: { value: boolean }, windowMs = 60_000) {
    const start = 1_000_000;
    const clock = fakeClock(start);
    const persisted: OrdinaryTurnRecoveryState[] = [];
    const enqueue = vi.fn(() => true);
    const warn = vi.fn();
    const pacing = {
      ...DEFAULT_ORDINARY_TURN_RECOVERY_PACING,
      backoffMs: [2_000],
      windowMs,
      minWindowMs: windowMs,
    };
    const deps: OrdinaryTurnRecoveryDeps<FakeTimer> = {
      schedule: clock.schedule,
      cancel: clock.cancel,
      persist: s => { persisted.push(structuredClone(s)); },
      enqueue,
      warn,
      now: clock.now,
      random: () => 0,
      randomId: () => 'w1',
      pacing,
      isCliOccupied: () => occupiedRef.value,
    };
    const coordinator = new OrdinaryTurnRecoveryCoordinator(deps);
    coordinator.restore(runningState());
    return { start, clock, coordinator, persisted, enqueue, warn };
  }

  it('settles as window_closed instead of collapsing settleAfterBusy to 0ms at windowEndsAt', () => {
    const occupied = { value: true };
    const h = windowedHarness(occupied, 20_000);
    h.coordinator.onTerminal(runningState(), {
      turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    const windowEndsAt = h.persisted.at(-1)!.windowEndsAt!;
    expect(windowEndsAt).toBe(h.start + 20_000);

    // First due check at +2s sees CLI occupied -> schedules recheck at +17s (3s before windowEndsAt).
    h.clock.advance(2_000);
    expect(h.enqueue).not.toHaveBeenCalled();

    // At +17s CLI is still occupied -> schedules final check right at windowEndsAt (+20s).
    h.clock.advance(ORDINARY_RECOVERY_BUSY_RECHECK_MS);
    expect(h.clock.now()).toBe(h.start + 17_000);
    expect(h.enqueue).not.toHaveBeenCalled();

    // CLI goes idle right before windowEndsAt, but the mandatory settle period cannot fit.
    occupied.value = false;
    h.clock.advance(3_000);
    expect(h.clock.now()).toBe(windowEndsAt);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.persisted.at(-1)).toMatchObject({
      status: 'exhausted',
      stopReason: 'window_closed',
    });
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(h.clock.pending()).toEqual([]);
  });

  it('settles as window_closed when CLI becomes idle with less than a full ORDINARY_RECOVERY_BUSY_RECHECK_MS remaining', () => {
    const occupied = { value: true };
    const h = windowedHarness(occupied, 22_000);
    h.coordinator.onTerminal(runningState(), {
      turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    // Due at +2s (occupied) -> next check at +17s (only 5s left before +22s windowEndsAt).
    h.clock.advance(2_000);
    occupied.value = false;
    h.clock.advance(ORDINARY_RECOVERY_BUSY_RECHECK_MS);

    expect(h.clock.now()).toBe(h.start + 17_000);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.persisted.at(-1)).toMatchObject({
      status: 'exhausted',
      stopReason: 'window_closed',
    });
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(h.clock.pending()).toEqual([]);
  });

  it('waits a full ORDINARY_RECOVERY_BUSY_RECHECK_MS settle period when it fits exactly inside windowEndsAt', () => {
    const occupied = { value: true };
    // windowMs = 32_000: due at +2s (occupied) -> check at +17s (idle, exactly 15s left to +32s).
    const h = windowedHarness(occupied, 2_000 + 2 * ORDINARY_RECOVERY_BUSY_RECHECK_MS);
    h.coordinator.onTerminal(runningState(), {
      turnId: 'om_owner', status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    h.clock.advance(2_000);
    occupied.value = false;
    h.clock.advance(ORDINARY_RECOVERY_BUSY_RECHECK_MS);

    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.clock.pending()).toEqual([{
      at: h.start + 2_000 + 2 * ORDINARY_RECOVERY_BUSY_RECHECK_MS,
      delayMs: ORDINARY_RECOVERY_BUSY_RECHECK_MS,
    }]);

    h.clock.advance(ORDINARY_RECOVERY_BUSY_RECHECK_MS - 1);
    expect(h.enqueue).not.toHaveBeenCalled();
    h.clock.advance(1);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.persisted.at(-1)).toMatchObject({ status: 'running', continuationsStarted: 1 });
    expect(h.warn).not.toHaveBeenCalled();
  });
});
