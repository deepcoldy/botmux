/**
 * The two automatic compact modes share one worker. An idle compact that has
 * been accepted but has not reached its busy edge must close the threshold
 * fire-time gate; otherwise a second /compact deletes the first turn's claim.
 * Real coordinator, daemon gate, idle sweep and passthrough; only worker IPC
 * and card POST are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoCompactCoordinator, autoCompactBlockers } from '../src/core/auto-compact.js';
import { applyIdleAutoCompactSetting, noteIdleAutoCompactTurnStarted, runIdleAutoCompactSweep } from '../src/core/idle-auto-compact.js';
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

function idleSession(): DaemonSession {
  const ds = {
    larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread', workerGeneration: 1,
    session: { sessionId: SID, chatId: CHAT, rootMessageId: 'om_root', scope: 'thread', status: 'active', cliId: 'claude-code' },
    worker: { killed: false }, workerReady: true, cliReady: true, lastScreenStatus: 'idle', hasHistory: true,
  } as unknown as DaemonSession;
  applyIdleAutoCompactSetting(ds.session, { enabled: true });
  noteIdleAutoCompactTurnStarted(ds, 'om_turn', T0 - 5 * MIN);
  advancePendingStreamingCardTurn(ds, 'om_turn');
  for (const [status, at] of [['working', T0 - 5 * MIN + 1_000], ['idle', T0]] as const) {
    const prev = ds.lastScreenStatus;
    ds.lastScreenStatus = status;
    stampIdleSinceAt(ds, prev, at);
  }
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
    let thresholdSent = 0;
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now());
    coordinator.observe({
      sessionId: SID, idle: true, threshold: 80,
      readThreshold: () => 80, readPercent: () => 90,
      eligible: () => blockers(ds).length === 0, blockers: () => blockers(ds),
      trigger: () => { thresholdSent += 1; return dispatchCompact(ds, `auto-compact:${Date.now().toString(36)}`); },
    });

    vi.setSystemTime(T0 + 55 * MIN);
    runIdleAutoCompactSweep([ds], {
      now: () => T0 + 55 * MIN, supported: () => true, blockers,
      contextTokens: () => 150_000, persist: () => {}, notify: () => {}, log: () => {},
      compact: (target, turnId) => dispatchCompact(target, turnId),
    });
    const idleTurn = ds.session.idleAutoCompact!.inFlight!.turnId;
    expect(mockSendWorkerSessionInput).toHaveBeenCalledTimes(1);

    // Exhaust the threshold chain's initial check and all bounded rechecks.
    vi.advanceTimersByTime(35_000);
    expect(thresholdSent).toBe(0);
    expect(mockSendWorkerSessionInput).toHaveBeenCalledTimes(1);
    expect(ds.session.idleAutoCompact!.inFlight?.turnId).toBe(idleTurn);
  });
});
