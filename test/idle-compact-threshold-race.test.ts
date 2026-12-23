/**
 * The two automatic compact modes share one worker. An idle compact that has
 * been accepted but has not reached its busy edge must close the threshold
 * fire-time gate; otherwise a second /compact deletes the first turn's claim.
 * Real coordinator, daemon gate, idle sweep and passthrough; only worker IPC
 * and card POST are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoCompactCoordinator, autoCompactBlockers } from '../src/core/auto-compact.js';
import {
  applyIdleAutoCompactSetting, noteIdleAutoCompactTurnEnded, noteIdleAutoCompactTurnStarted, runIdleAutoCompactSweep,
} from '../src/core/idle-auto-compact.js';
import { advancePendingStreamingCardTurn } from '../src/core/streaming-card-post-slot.js';
import { registerBot } from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';

const mockSendWorkerSessionInput = vi.fn(() => true);
vi.mock('../src/core/worker-pool.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-pool.js')>(),
  sendWorkerSessionInput: (...args: any[]) => (mockSendWorkerSessionInput as any)(...args),
  postTurnStartingCard: vi.fn(),
}));
vi.mock('../src/services/session-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/session-store.js')>(),
  updateSession: vi.fn(),
}));

import { stampIdleSinceAt } from '../src/core/worker-pool.js';
import { __testOnly_autoCompactSnapshot, __testOnly_deliverPassthroughToExistingSession } from '../src/daemon.js';

const APP = 'cli_idle_compact_threshold_race';
const CHAT = 'oc_idle_compact_threshold_race';
const SID = 'race6052-0000-0000-0000-000000000000';
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 23, 1, 0, 0);

function screen(ds: DaemonSession, status: 'idle' | 'working', at: number): void {
  const prev = ds.lastScreenStatus;
  ds.lastScreenStatus = status;
  stampIdleSinceAt(ds, prev, at);
}

function idleSession(): DaemonSession {
  const ds = {
    larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread', workerGeneration: 1,
    session: { sessionId: SID, chatId: CHAT, rootMessageId: 'om_root', scope: 'thread', status: 'active', cliId: 'claude-code' },
    worker: { killed: false }, workerReady: true, cliReady: true, lastScreenStatus: 'idle', hasHistory: true,
  } as unknown as DaemonSession;
  applyIdleAutoCompactSetting(ds.session, { enabled: true });
  noteIdleAutoCompactTurnStarted(ds, 'om_turn', T0 - 5 * MIN);
  advancePendingStreamingCardTurn(ds, 'om_turn');
  screen(ds, 'working', T0 - 5 * MIN + 1_000);
  screen(ds, 'idle', T0);
  return ds;
}

const blockers = (ds: DaemonSession) => autoCompactBlockers(__testOnly_autoCompactSnapshot(ds));

function dispatchCompact(ds: DaemonSession, turnId: string): boolean {
  let delivered = false;
  __testOnly_deliverPassthroughToExistingSession(ds, '/compact', '/compact', 'om_root', APP, {
    messageId: 'om_root', replyRootId: 'om_root', senderIsBot: true, substitute: false,
    inThread: true, turnId, requireSafeComposer: true, onDelivered: () => { delivered = true; },
  });
  return delivered;
}

function dispatchIdleCompact(ds: DaemonSession, at = T0 + 55 * MIN): string {
  vi.setSystemTime(at);
  runIdleAutoCompactSweep([ds], {
    now: () => at, supported: () => true, blockers,
    contextTokens: () => 150_000, persist: () => {}, notify: () => {}, log: () => {},
    compact: (target, turnId) => dispatchCompact(target, turnId),
  });
  return ds.session.idleAutoCompact!.inFlight!.turnId;
}

function observeThreshold(ds: DaemonSession): { sent(): number } {
  let sent = 0;
  const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
  coordinator.observe({
    sessionId: SID, idle: true, threshold: 80,
    readThreshold: () => 80, readPercent: () => 90,
    eligible: () => blockers(ds).length === 0, blockers: () => blockers(ds),
    trigger: () => { sent += 1; return dispatchCompact(ds, `auto-compact:${Date.now().toString(36)}`); },
  });
  // Timers are advanced by each test; retain the coordinator through its closure.
  void coordinator;
  return { sent: () => sent };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  registerBot({ larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code', disableStreamingCard: true } as never);
  mockSendWorkerSessionInput.mockClear();
});
afterEach(() => { vi.useRealTimers(); });

describe('idle compact and threshold compact admission', () => {
  it('does not send a threshold compact while an idle compact is unsettled', () => {
    const ds = idleSession();
    vi.setSystemTime(T0 + 55 * MIN - 1_000);
    const threshold = observeThreshold(ds);
    const idleTurn = dispatchIdleCompact(ds);
    expect(mockSendWorkerSessionInput).toHaveBeenCalledTimes(1);

    // Exhaust the threshold chain's initial check and all bounded rechecks.
    vi.advanceTimersByTime(35_000);
    expect(threshold.sent()).toBe(0);
    expect(mockSendWorkerSessionInput).toHaveBeenCalledTimes(1);
    expect(ds.session.idleAutoCompact!.inFlight?.turnId).toBe(idleTurn);
  });

  it('turning idle compaction off neither releases its accepted flight nor blocks its settlement', () => {
    const ds = idleSession();
    const idleTurn = dispatchIdleCompact(ds);
    applyIdleAutoCompactSetting(ds.session, { enabled: false });
    ds.idleAutoCompactArm = undefined; // ordinary restart discards this runtime witness
    const threshold = observeThreshold(ds);
    vi.advanceTimersByTime(35_000);
    expect(threshold.sent()).toBe(0);
    expect(mockSendWorkerSessionInput).toHaveBeenCalledTimes(1);
    expect(ds.session.idleAutoCompact!.inFlight?.turnId).toBe(idleTurn);

    // The accepted native turn still finishes even though new idle compacts are off.
    screen(ds, 'working', T0 + 56 * MIN);
    expect(noteIdleAutoCompactTurnEnded(ds, idleTurn, 'completed')).toBe(true);
    screen(ds, 'idle', T0 + 57 * MIN);
    expect(ds.session.idleAutoCompact!.inFlight).toBeUndefined();
  });

  it('allows threshold compaction after an idle flight exceeds its stale horizon', () => {
    const ds = idleSession();
    dispatchIdleCompact(ds);
    vi.setSystemTime(T0 + 116 * MIN);
    const threshold = observeThreshold(ds);
    vi.advanceTimersByTime(5_000);
    expect(threshold.sent()).toBe(1);
    expect(mockSendWorkerSessionInput).toHaveBeenCalledTimes(2);
    expect(ds.session.idleAutoCompact!.inFlight).toBeUndefined();
  });

  it('expires a stale flight during a quiet sweep without a new screen edge', () => {
    const ds = idleSession();
    dispatchIdleCompact(ds);
    let persisted: DaemonSession['session'] | undefined;
    const compact = vi.fn(() => true);
    vi.setSystemTime(T0 + 116 * MIN);
    runIdleAutoCompactSweep([ds], {
      now: () => T0 + 116 * MIN, supported: () => true, blockers,
      contextTokens: () => 150_000, persist: target => { persisted = structuredClone(target.session); },
      compact, notify: () => {}, log: () => {},
    });
    expect(compact).not.toHaveBeenCalled();
    expect(ds.session.idleAutoCompact!.inFlight).toBeUndefined();
    expect(persisted!.idleAutoCompact!.inFlight).toBeUndefined();
  });

  it('rolls the stale-claim deletion back when its save fails so the next sweep retries', () => {
    const ds = idleSession();
    const staleTurn = dispatchIdleCompact(ds);
    const compact = vi.fn(() => true);
    vi.setSystemTime(T0 + 116 * MIN);
    // First save fails before the store restores the durable row (loadForWrite
    // shape): the in-memory deletion must be rolled back, not treated as saved.
    expect(() => runIdleAutoCompactSweep([ds], {
      now: () => T0 + 116 * MIN, supported: () => true, blockers,
      contextTokens: () => 150_000, persist: () => { throw new Error('loadForWrite failed'); },
      compact, notify: () => {}, log: () => {},
    })).not.toThrow();
    expect(compact).not.toHaveBeenCalled();
    expect(ds.session.idleAutoCompact!.inFlight?.turnId).toBe(staleTurn);

    // A later successful sweep expires it and persists the deletion.
    runIdleAutoCompactSweep([ds], {
      now: () => T0 + 117 * MIN, supported: () => true, blockers,
      contextTokens: () => 150_000, persist: () => {},
      compact, notify: () => {}, log: () => {},
    });
    expect(compact).not.toHaveBeenCalled();
    expect(ds.session.idleAutoCompact!.inFlight).toBeUndefined();
  });
});
