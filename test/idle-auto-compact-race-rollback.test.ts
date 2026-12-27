/**
 * Behavioral regression tests for idle auto-compact state-machine races,
 * transactional persist rollback invariants, and same-millisecond turnId
 * uniqueness.
 *
 * Run:
 *   bun test test/idle-auto-compact-race-rollback.test.ts
 *   npx vitest run --project unit test/idle-auto-compact-race-rollback.test.ts
 */
import { describe, expect, it, vi } from 'vitest';
import {
  IDLE_AUTO_COMPACT_TURN_PREFIX,
  applyIdleAutoCompactSetting,
  noteIdleAutoCompactRefused,
  noteIdleAutoCompactScreenStatus,
  noteIdleAutoCompactTurnEnded,
  noteIdleAutoCompactTurnStarted,
  runIdleAutoCompactSweep,
  type IdleAutoCompactNotice,
  type IdleAutoCompactSetting,
  type IdleAutoCompactSweepDeps,
} from '../src/core/idle-auto-compact.js';
import type { DaemonSession } from '../src/core/types.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 2, 1, 0, 0);

type ScreenStatus = DaemonSession['lastScreenStatus'];

function makeIdleDs(
  id: string,
  opts: { enabled?: boolean; minutes?: number; idleAt?: number; persistedIdleSince?: boolean } = {},
): DaemonSession {
  const idleAt = opts.idleAt ?? T0;
  const ds = {
    session: {
      sessionId: `${id}-0000-0000-0000-000000000000`,
      lastMessageAt: new Date(idleAt - MIN).toISOString(),
    },
    lastScreenStatus: 'idle' as ScreenStatus,
    idleSinceAt: idleAt,
    idleAutoCompactWarmSince: idleAt,
  } as unknown as DaemonSession;
  if (opts.enabled ?? true) {
    applyIdleAutoCompactSetting(ds.session, { enabled: true, minutes: opts.minutes });
    if (opts.persistedIdleSince !== false) {
      ds.session.idleAutoCompact!.idleSince = idleAt;
    }
  }
  return ds;
}

function transitionScreen(
  ds: DaemonSession,
  nextStatus: ScreenStatus,
  at: number,
): boolean {
  const prev = ds.lastScreenStatus;
  ds.lastScreenStatus = nextStatus;
  ds.idleSinceAt = nextStatus === 'idle' ? at : undefined;
  return noteIdleAutoCompactScreenStatus(ds, prev, at);
}

type FailureMode = 'live-row-not-reverted' | 'store-replaces-setting';

function createFailingPersist(mode: FailureMode) {
  let failNext = false;
  let lastDurable: IdleAutoCompactSetting | undefined;
  const persist = vi.fn((ds: DaemonSession) => {
    if (failNext) {
      if (mode === 'store-replaces-setting' && lastDurable !== undefined) {
        ds.session.idleAutoCompact = structuredClone(lastDurable);
      }
      throw new Error(`injected persist failure (${mode})`);
    }
    lastDurable = ds.session.idleAutoCompact ? structuredClone(ds.session.idleAutoCompact) : undefined;
  });
  return {
    persist,
    seedDurable(ds: DaemonSession) {
      lastDurable = ds.session.idleAutoCompact ? structuredClone(ds.session.idleAutoCompact) : undefined;
    },
    setFail(shouldFail: boolean) {
      failNext = shouldFail;
    },
    getDurable() {
      return lastDurable;
    },
  };
}

function makeSweepHarness(overrides: Partial<IdleAutoCompactSweepDeps> = {}) {
  const compact = vi.fn((ds: DaemonSession, turnId: string) => {
    noteIdleAutoCompactTurnStarted(ds, turnId);
    return true;
  });
  const notices: IdleAutoCompactNotice[] = [];
  const notify = vi.fn((_ds: DaemonSession, notice: IdleAutoCompactNotice) => {
    notices.push(notice);
  });
  const logs: string[] = [];
  const log = vi.fn((line: string) => { logs.push(line); });
  const persist = vi.fn();
  const clock = { now: T0 };
  const deps: IdleAutoCompactSweepDeps = {
    now: () => clock.now,
    supported: () => true,
    blockers: () => [],
    contextTokens: () => 150_000,
    persist,
    compact,
    notify,
    log,
    ...overrides,
  };
  const sweepAt = (sessions: DaemonSession[], at: number) => {
    clock.now = at;
    return runIdleAutoCompactSweep(sessions, deps);
  };
  return { compact, notify, notices, logs, persist, sweepAt, clock };
}

describe('noteIdleAutoCompactScreenStatus non-completed idle edge guard', () => {
  it('enabled path: keep-alive working→idle while compact is unsettled never fabricates compacted or swallows refusal', () => {
    const ds = makeIdleDs('guard001');
    const h = makeSweepHarness();
    expect(h.sweepAt([ds], T0 + 55 * MIN)).toBe(1);
    const turnId = h.compact.mock.calls[0][1];

    // Keep-alive runs while our compact has neither started busy nor completed.
    ds.promptCacheKeepalive = { pings: 0, idleSinceAt: T0, inFlightSince: T0 + 55 * MIN + 5_000 };
    expect(transitionScreen(ds, 'working', T0 + 55 * MIN + 6_000)).toBe(false);
    expect(ds.session.idleAutoCompact?.inFlight?.busyBeforeSettled).toBeUndefined();

    // Keep-alive returns to idle: must NOT fall through into settleCompletedIdleCompact.
    ds.promptCacheKeepalive = { pings: 1, idleSinceAt: T0 };
    expect(transitionScreen(ds, 'idle', T0 + 55 * MIN + 15_000)).toBe(false);
    expect(ds.session.idleAutoCompact?.inFlight?.turnId).toBe(turnId);
    expect(ds.idleAutoCompactPendingNotice).toBeUndefined();
    expect(ds.idleAutoCompactDispatchedTurnId).toBe(turnId);

    // Sweeping before refusal posts nothing.
    expect(h.sweepAt([ds], T0 + 55 * MIN + 20_000)).toBe(0);
    expect(h.notices).toEqual([]);

    // The worker's real refusal arrives and is handled normally instead of swallowed.
    expect(noteIdleAutoCompactRefused(ds, turnId, 'prompt_not_ready'))
      .toEqual({ reason: 'busy', attempt: 1, retry: true });
    expect(ds.session.idleAutoCompact?.inFlight).toBeUndefined();
    expect(ds.session.idleAutoCompact?.retry).toEqual({ stretch: T0, attempts: 1, reason: 'busy' });
    expect(ds.idleAutoCompactPendingNotice).toBeUndefined();
  });

  it('enabled path: non-busy screen status returning to idle while unsettled keeps inFlight for real refusal', () => {
    const ds = makeIdleDs('guard002');
    const h = makeSweepHarness();
    expect(h.sweepAt([ds], T0 + 55 * MIN)).toBe(1);
    const turnId = h.compact.mock.calls[0][1];

    // Non-busy status flicker (e.g. limited → idle) sets neither busyBeforeSettled nor completed.
    expect(transitionScreen(ds, 'limited', T0 + 55 * MIN + 5_000)).toBe(false);
    expect(transitionScreen(ds, 'idle', T0 + 55 * MIN + 10_000)).toBe(false);
    expect(ds.session.idleAutoCompact?.inFlight?.turnId).toBe(turnId);
    expect(ds.idleAutoCompactPendingNotice).toBeUndefined();

    // Worker reports a draft refusal; topic receives refused, never compacted.
    expect(noteIdleAutoCompactRefused(ds, turnId, 'composer_not_empty'))
      .toEqual({ reason: 'draft', attempt: 1, retry: false });
    expect(h.sweepAt([ds], T0 + 56 * MIN)).toBe(0);
    expect(h.notices).toEqual([{ kind: 'refused', idleMinutes: 55, reason: 'draft', attempts: 1 }]);
  });

  it('disabled path: non-busy idle transition without completed returns false and preserves inFlight', () => {
    const ds = makeIdleDs('guard003');
    const h = makeSweepHarness();
    expect(h.sweepAt([ds], T0 + 55 * MIN)).toBe(1);
    const turnId = h.compact.mock.calls[0][1];

    // User turns off idle auto-compact while the accepted compact is still unsettled.
    applyIdleAutoCompactSetting(ds.session, { enabled: false });
    expect(ds.session.idleAutoCompact?.inFlight?.turnId).toBe(turnId);

    // Keep-alive or non-busy flicker back to idle must not settle as compacted.
    expect(transitionScreen(ds, 'limited', T0 + 55 * MIN + 5_000)).toBe(false);
    expect(transitionScreen(ds, 'idle', T0 + 55 * MIN + 10_000)).toBe(false);
    expect(ds.session.idleAutoCompact?.inFlight?.turnId).toBe(turnId);
    expect(ds.idleAutoCompactPendingNotice).toBeUndefined();

    // Refusal still lands and settles properly while disabled.
    expect(noteIdleAutoCompactRefused(ds, turnId, 'composer_not_empty'))
      .toEqual({ reason: 'draft', attempt: 1, retry: false });
    expect(h.sweepAt([ds], T0 + 56 * MIN)).toBe(0);
    expect(h.notices).toEqual([{ kind: 'refused', idleMinutes: 55, reason: 'draft', attempts: 1 }]);
  });

  it('disabled path: busyBeforeSettled without completed records idleBeforeSettled and waits for terminal', () => {
    const ds = makeIdleDs('guard004');
    const h = makeSweepHarness();
    expect(h.sweepAt([ds], T0 + 55 * MIN)).toBe(1);
    const turnId = h.compact.mock.calls[0][1];

    applyIdleAutoCompactSetting(ds.session, { enabled: false });
    expect(transitionScreen(ds, 'working', T0 + 55 * MIN + 5_000)).toBe(true);
    expect(transitionScreen(ds, 'idle', T0 + 55 * MIN + 15_000)).toBe(true);
    expect(ds.session.idleAutoCompact?.inFlight?.idleBeforeSettled).toBe(T0 + 55 * MIN + 15_000);
    expect(ds.idleAutoCompactPendingNotice).toBeUndefined();

    // Real completed terminal settles and announces compacted.
    expect(noteIdleAutoCompactTurnEnded(ds, turnId, 'completed')).toBe(true);
    expect(ds.session.idleAutoCompact?.inFlight).toBeUndefined();
    expect(h.sweepAt([ds], T0 + 56 * MIN)).toBe(0);
    expect(h.notices).toEqual([{ kind: 'compacted', idleMinutes: 55, tokens: 150_000 }]);
  });

  it('dispatching a new /compact claim clears residual idleAutoCompactLocalTurn and idleAutoCompactDirectInputTurnId', () => {
    const ds = makeIdleDs('guard005');
    // Stale witnesses left behind before a fresh compact dispatch.
    ds.idleAutoCompactLocalTurn = { turnId: 'om_stale_local', since: T0 + 54 * MIN };
    ds.idleAutoCompactDirectInputTurnId = 'auto-compact:idle:stale';
    const h = makeSweepHarness();
    expect(h.sweepAt([ds], T0 + 55 * MIN)).toBe(1);
    const turnId = h.compact.mock.calls[0][1];

    expect(ds.idleAutoCompactLocalTurn).toBeUndefined();
    expect(ds.idleAutoCompactDirectInputTurnId).toBeUndefined();

    // Because stale localTurn was cleared, the compact's own busy edge is
    // recorded as busyBeforeSettled instead of being misclassified as a local repaint.
    expect(transitionScreen(ds, 'working', T0 + 55 * MIN + 5_000)).toBe(true);
    expect(ds.session.idleAutoCompact?.inFlight?.busyBeforeSettled).toBe(true);
    expect(ds.idleAutoCompactBusyBeforeSettledTurnId).toBe(turnId);
  });
});

describe('runIdleAutoCompactSweep transactional rollback on persist failure', () => {
  it.each<FailureMode>(['live-row-not-reverted', 'store-replaces-setting'])(
    'locally completed unsettled settlement rolls back cleanly and never emits compacted before persist succeeds (%s)',
    (mode) => {
      const ds = makeIdleDs('roll001');
      const store = createFailingPersist(mode);
      const h = makeSweepHarness({ persist: store.persist });
      store.seedDurable(ds);

      expect(h.sweepAt([ds], T0 + 55 * MIN)).toBe(1);
      const turnId = h.compact.mock.calls[0][1];

      // Compact ran, completed, and returned to idle, but settlement was not
      // persisted yet (e.g. previous screen/terminal save rolled back).
      ds.session.idleAutoCompact!.inFlight!.busyBeforeSettled = true;
      ds.session.idleAutoCompact!.inFlight!.idleBeforeSettled = T0 + 55 * MIN + 30_000;
      ds.idleAutoCompactBusyBeforeSettledTurnId = turnId;
      ds.idleAutoCompactCompletedTurnId = turnId;
      ds.lastScreenStatus = 'idle';
      ds.idleSinceAt = T0 + 55 * MIN + 30_000;
      store.seedDurable(ds);

      // Persist fails across two sweeps: every field must roll back and ZERO
      // compacted notifications may leak.
      store.setFail(true);
      for (const offsetMin of [56, 57]) {
        expect(h.sweepAt([ds], T0 + offsetMin * MIN)).toBe(0);
        expect(h.notices).toEqual([]);
        expect(ds.idleAutoCompactPendingNotice).toBeUndefined();
        expect(ds.idleAutoCompactDispatchedTurnId).toBe(turnId);
        expect(ds.idleAutoCompactBusyBeforeSettledTurnId).toBe(turnId);
        expect(ds.idleAutoCompactWarmSince).toBe(T0);
        expect(ds.session.idleAutoCompact?.inFlight?.turnId).toBe(turnId);
        expect(ds.session.idleAutoCompact?.handledIdleSince).toBe(T0);
        expect(ds.session.idleAutoCompact?.idleSince).toBe(T0);
      }

      // Once persist succeeds, the next sweep settles durably and posts once.
      store.setFail(false);
      expect(h.sweepAt([ds], T0 + 58 * MIN)).toBe(0);
      expect(ds.session.idleAutoCompact?.inFlight).toBeUndefined();
      expect(ds.session.idleAutoCompact?.handledIdleSince).toBe(T0 + 55 * MIN + 30_000);
      expect(ds.session.idleAutoCompact?.idleSince).toBe(T0 + 55 * MIN + 30_000);
      expect(ds.idleAutoCompactWarmSince).toBe(T0 + 55 * MIN + 30_000);
      expect(store.getDurable()?.inFlight).toBeUndefined();
      expect(h.notices).toEqual([{ kind: 'compacted', idleMinutes: 55, tokens: 150_000 }]);

      // Subsequent sweeps do not duplicate the notice.
      expect(h.sweepAt([ds], T0 + 59 * MIN)).toBe(0);
      expect(h.notices).toHaveLength(1);
    },
  );

  it.each<FailureMode>(['live-row-not-reverted', 'store-replaces-setting'])(
    'inherited unsettled settlement rolls back on persist failure and retries until persisted (%s)',
    (mode) => {
      const ds = makeIdleDs('roll002');
      const inheritedTurnId = `${IDLE_AUTO_COMPACT_TURN_PREFIX}inherited-1`;
      ds.session.idleAutoCompact!.handledIdleSince = T0;
      ds.session.idleAutoCompact!.inFlight = {
        turnId: inheritedTurnId,
        since: T0 + 55 * MIN,
        idleMinutes: 55,
        stretch: T0,
        attempt: 1,
        busyBeforeSettled: true,
        idleBeforeSettled: T0 + 55 * MIN + 30_000,
      };
      // No local dispatch witness and no completed witness -> inherited claim.
      const store = createFailingPersist(mode);
      const h = makeSweepHarness({ persist: store.persist });
      store.seedDurable(ds);

      store.setFail(true);
      expect(h.sweepAt([ds], T0 + 56 * MIN)).toBe(0);
      expect(ds.session.idleAutoCompact?.inFlight?.turnId).toBe(inheritedTurnId);
      expect(ds.session.idleAutoCompact?.handledIdleSince).toBe(T0);
      expect(ds.session.idleAutoCompact?.idleSince).toBe(T0);
      expect(ds.idleAutoCompactWarmSince).toBe(T0);
      expect(h.notices).toEqual([]);

      // Next sweep succeeds and retires the inherited claim silently.
      store.setFail(false);
      expect(h.sweepAt([ds], T0 + 57 * MIN)).toBe(0);
      expect(ds.session.idleAutoCompact?.inFlight).toBeUndefined();
      expect(ds.session.idleAutoCompact?.handledIdleSince).toBe(T0 + 55 * MIN + 30_000);
      expect(store.getDurable()?.inFlight).toBeUndefined();
      expect(h.notices).toEqual([]);
    },
  );

  it.each<FailureMode>(['live-row-not-reverted', 'store-replaces-setting'])(
    'mid-stretch idleSince backfill rolls back on persist failure and retries next sweep (%s)',
    (mode) => {
      const ds = makeIdleDs('roll003', { persistedIdleSince: false });
      expect(ds.session.idleAutoCompact?.idleSince).toBeUndefined();
      const store = createFailingPersist(mode);
      const h = makeSweepHarness({ persist: store.persist });
      store.seedDurable(ds);

      store.setFail(true);
      expect(h.sweepAt([ds], T0 + 10 * MIN)).toBe(0);
      expect(ds.session.idleAutoCompact?.idleSince).toBeUndefined();
      expect(store.getDurable()?.idleSince).toBeUndefined();

      store.setFail(false);
      expect(h.sweepAt([ds], T0 + 11 * MIN)).toBe(0);
      expect(ds.session.idleAutoCompact?.idleSince).toBe(T0);
      expect(store.getDurable()?.idleSince).toBe(T0);
    },
  );

  it.each<FailureMode>(['live-row-not-reverted', 'store-replaces-setting'])(
    'cold retry abandonment rolls back on persist failure and emits refused only after persist succeeds (%s)',
    (mode) => {
      const ds = makeIdleDs('roll004');
      ds.session.idleAutoCompact!.retry = { stretch: T0, attempts: 2, reason: 'unconfirmed' };
      const store = createFailingPersist(mode);
      const h = makeSweepHarness({ persist: store.persist });
      store.seedDurable(ds);

      // Past the 60m cache window with a pending retry.
      store.setFail(true);
      expect(h.sweepAt([ds], T0 + 61 * MIN)).toBe(0);
      expect(ds.session.idleAutoCompact?.retry).toEqual({ stretch: T0, attempts: 2, reason: 'unconfirmed' });
      expect(ds.session.idleAutoCompact?.handledIdleSince).toBeUndefined();
      expect(h.notices).toEqual([]);

      store.setFail(false);
      expect(h.sweepAt([ds], T0 + 62 * MIN)).toBe(0);
      expect(ds.session.idleAutoCompact?.retry).toBeUndefined();
      expect(ds.session.idleAutoCompact?.handledIdleSince).toBe(T0);
      expect(store.getDurable()?.retry).toBeUndefined();
      expect(store.getDurable()?.handledIdleSince).toBe(T0);
      expect(h.notices).toEqual([{ kind: 'refused', idleMinutes: 62, reason: 'unconfirmed', attempts: 2 }]);
    },
  );

  it.each<FailureMode>(['live-row-not-reverted', 'store-replaces-setting'])(
    'skip_small rolls back on persist failure and emits skipped_small only after persist succeeds (%s)',
    (mode) => {
      const ds = makeIdleDs('roll005');
      const store = createFailingPersist(mode);
      const h = makeSweepHarness({
        persist: store.persist,
        contextTokens: () => 25_000,
      });
      store.seedDurable(ds);

      store.setFail(true);
      expect(h.sweepAt([ds], T0 + 55 * MIN)).toBe(0);
      expect(ds.session.idleAutoCompact?.handledIdleSince).toBeUndefined();
      expect(h.notices).toEqual([]);

      store.setFail(false);
      expect(h.sweepAt([ds], T0 + 56 * MIN)).toBe(0);
      expect(ds.session.idleAutoCompact?.handledIdleSince).toBe(T0);
      expect(store.getDurable()?.handledIdleSince).toBe(T0);
      expect(h.notices).toEqual([{
        kind: 'skipped_small',
        idleMinutes: 56,
        tokens: 25_000,
        minTokens: 100_000,
      }]);
    },
  );

  it('releaseClaim restores previousIdleSince when claim persist fails or compact delivery is rejected', () => {
    const oldStretch = T0 - 120 * MIN;
    // Case A: claim persist throws without reverting the live row.
    const dsA = makeIdleDs('rel00001', { idleAt: T0 });
    dsA.session.idleAutoCompact!.idleSince = oldStretch;
    dsA.session.idleAutoCompact!.handledIdleSince = oldStretch;
    const hA = makeSweepHarness({
      persist: vi.fn(() => { throw new Error('disk full'); }),
    });
    expect(hA.sweepAt([dsA], T0 + 55 * MIN)).toBe(0);
    expect(dsA.session.idleAutoCompact?.inFlight).toBeUndefined();
    expect(dsA.session.idleAutoCompact?.handledIdleSince).toBe(oldStretch);
    expect(dsA.session.idleAutoCompact?.idleSince).toBe(oldStretch);
    expect(hA.compact).not.toHaveBeenCalled();

    // Case B: claim persist succeeds, but worker does not accept /compact.
    const dsB = makeIdleDs('rel00002', { idleAt: T0 });
    dsB.session.idleAutoCompact!.idleSince = oldStretch;
    dsB.session.idleAutoCompact!.handledIdleSince = oldStretch;
    const hB = makeSweepHarness({
      compact: vi.fn(() => false),
    });
    expect(hB.sweepAt([dsB], T0 + 55 * MIN)).toBe(0);
    expect(dsB.session.idleAutoCompact?.inFlight).toBeUndefined();
    expect(dsB.session.idleAutoCompact?.handledIdleSince).toBe(oldStretch);
    expect(dsB.session.idleAutoCompact?.idleSince).toBe(oldStretch);
  });
});

describe('idle auto-compact turnId uniqueness within the same millisecond/tick', () => {
  it('assigns distinct turnIds to two sessions dispatched in the same sweep tick', () => {
    const ds1 = makeIdleDs('uniq0001');
    const ds2 = makeIdleDs('uniq0002');
    const h = makeSweepHarness();

    expect(h.sweepAt([ds1, ds2], T0 + 55 * MIN)).toBe(2);
    expect(h.compact).toHaveBeenCalledTimes(2);
    const turnId1 = h.compact.mock.calls[0][1];
    const turnId2 = h.compact.mock.calls[1][1];
    expect(turnId1.startsWith(IDLE_AUTO_COMPACT_TURN_PREFIX)).toBe(true);
    expect(turnId2.startsWith(IDLE_AUTO_COMPACT_TURN_PREFIX)).toBe(true);
    expect(turnId1).not.toBe(turnId2);
    expect(ds1.session.idleAutoCompact?.inFlight?.turnId).toBe(turnId1);
    expect(ds2.session.idleAutoCompact?.inFlight?.turnId).toBe(turnId2);
  });

  it('assigns distinct turnIds to a retry dispatched at the exact same timestamp so a late refusal cannot clobber it', () => {
    const ds = makeIdleDs('uniq0003');
    const h = makeSweepHarness();
    const sameNow = T0 + 55 * MIN;

    expect(h.sweepAt([ds], sameNow)).toBe(1);
    const firstTurnId = h.compact.mock.calls[0][1];
    expect(noteIdleAutoCompactRefused(ds, firstTurnId, 'prompt_not_framed'))
      .toEqual({ reason: 'unconfirmed', attempt: 1, retry: true });

    expect(h.sweepAt([ds], sameNow)).toBe(1);
    const secondTurnId = h.compact.mock.calls[1][1];
    expect(secondTurnId.startsWith(IDLE_AUTO_COMPACT_TURN_PREFIX)).toBe(true);
    expect(secondTurnId).not.toBe(firstTurnId);
    expect(ds.session.idleAutoCompact?.inFlight?.turnId).toBe(secondTurnId);

    // A duplicate/late receipt carrying the first turnId must be ignored.
    expect(noteIdleAutoCompactRefused(ds, firstTurnId, 'composer_not_empty')).toBeUndefined();
    expect(noteIdleAutoCompactTurnEnded(ds, firstTurnId, 'cancelled')).toBe(false);
    expect(ds.session.idleAutoCompact?.inFlight?.turnId).toBe(secondTurnId);
  });
});
