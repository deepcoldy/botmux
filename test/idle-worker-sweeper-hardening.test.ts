import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn((larkAppId: string) => ({
    config: { larkAppId, larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
}));
vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  updateSessionPid: vi.fn(),
  updateSession: vi.fn(),
}));
vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

import {
  FINAL_DELIVERY_RECLAIM_GRACE_MS,
  UNSETTLED_TURN_RECLAIM_GRACE_MS,
  coalesceSweepTriggers,
  isIdleForReleaseDetach,
  reclaimIdleWorkersForAdmission,
  reclaimIdleWorkersForAdmissionAsync,
  suspendSelectedIdleCandidatesAsync,
  sweepIdleWorkers,
  sweepIdleWorkersAsync,
  sweepIdleWorkersByAge,
  sweepIdleWorkersByAgeAsync,
  unsettledReplyHoldUntil,
} from '../src/core/idle-worker-sweeper.js';
import {
  __testOnly_resetBotTurnMutationGates,
} from '../src/core/bot-turn-mutation-gate.js';
import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { registerSessionContractPrimary } from '../src/core/session-contract-primary.js';
import { recordTerminalViewerPresence } from '../src/core/terminal-viewer-presence.js';
import {
  __testOnly_resetTurnTerminalReportingClis,
  __testOnly_setSuspendBackingVerifier,
  __testOnly_setupWorkerHandlers,
  initWorkerPool,
} from '../src/core/worker-pool.js';
import { config } from '../src/config.js';
import { recordTerminalFailureStrict } from '../src/services/async-trigger-store.js';
import { CODEX_RATE_LIMIT_ERROR_CODE } from '../src/services/codex-transcript.js';
import { structuredCodexLimitState } from '../src/utils/cli-usage-limit.js';
import { logger } from '../src/utils/logger.js';

const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1_000;

function makeWorker(overrides: Record<string, unknown> = {}) {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.send = vi.fn();
  worker.once = vi.fn();
  worker.kill = vi.fn();
  worker.pid = 4242;
  worker.exitCode = null;
  worker.signalCode = null;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  Object.assign(worker, overrides);
  return worker;
}

function makeSession(sessionId: string, backendType: string, lastMessageAt: number, overrides: Record<string, unknown> = {}) {
  const worker = makeWorker();
  const ds: any = {
    session: {
      sessionId,
      status: 'active',
      title: `title-${sessionId}`,
      cliId: 'traex',
      lastMessageAt: new Date(lastMessageAt).toISOString(),
      workerGeneration: 1,
    },
    initConfig: { backendType, cliId: 'traex' },
    worker,
    workerGeneration: 1,
    workerPort: 1000,
    workerToken: 'tok',
    workerReady: true,
    larkAppId: 'cli_test',
    spawnedAt: lastMessageAt,
    lastMessageAt,
    lastScreenStatus: 'idle',
    exitEventEmitted: false,
    ...overrides,
  };
  return ds;
}

function bindPrimaryController(target: any, appId: string) {
  target.larkAppId = appId;
  target.session.larkAppId = appId;
  const controller = controllerForSession(target, true)!;
  const bootstrap = controller.bindWorker(target.workerGeneration ?? 1);
  target.initConfig.sessionContract = bootstrap;
  controller.reserveBinding('binding', bootstrap.worker);
  controller.bindRuntime('binding', bootstrap.worker, {
    backend: target.initConfig.backendType ?? 'tmux',
    physicalId: `pid:${target.session.sessionId}`,
    proof: 'process_start',
  });
  controller.store.apply(controller.ref, { type: 'worker_online', worker: bootstrap.worker });
  registerSessionContractPrimary(appId, {} as never, vi.fn());
  return controller;
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  __testOnly_resetBotTurnMutationGates();
  __testOnly_resetTurnTerminalReportingClis();
  __testOnly_setSuspendBackingVerifier(() => true);
});

afterEach(() => {
  __testOnly_setSuspendBackingVerifier();
  vi.restoreAllMocks();
});

describe('delayed-effect ownership guards and synchronous strict age sweep hardening', () => {
  it.each(['working', 'locked', 'aborted', 'retargeted', 'earlier-route-live'] as const)(
    'blocks primary delayed effect in sweepIdleWorkersByAgeAsync without recheckBeforeSuspend when %s changes during flush',
    async drift => {
      const appId = `cli_hardening_age_primary_${drift}`;
      const candidate = makeSession('age-primary', 'tmux', NOW - 9 * DAY);
      candidate.session.persistentBackendTarget = {
        backendType: 'tmux',
        sessionName: 'bmx-age-primary',
        socketName: 'old-sock',
      };
      const earlierRoute = makeSession('age-primary', 'tmux', NOW - 10 * DAY, { worker: null });
      const activeSessions = new Map<string, any>([
        ['route-earlier', earlierRoute],
        ['route-later', candidate],
      ]);

      const controller = bindPrimaryController(candidate, appId);
      const started = Promise.withResolvers<void>();
      const allowFlush = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>();
      const flush = vi.spyOn(controller, 'flushPrimary')
        .mockImplementationOnce(() => { started.resolve(); return allowFlush.promise; })
        .mockImplementationOnce(async () => { settled.resolve(); });

      let aborted = false;
      try {
        // Note: recheckBeforeSuspend is intentionally omitted.
        const sweepResult = await sweepIdleWorkersByAgeAsync(
          activeSessions,
          { olderThanMs: 7 * DAY, now: NOW, shouldAbort: () => aborted },
          () => Promise.resolve(),
        );
        expect(sweepResult.suspended).toEqual([]);
        await started.promise;
        const operationId = controller.operation()!.operationId;

        if (drift === 'working') candidate.lastScreenStatus = 'working';
        if (drift === 'locked') candidate.session.locked = true;
        if (drift === 'aborted') aborted = true;
        if (drift === 'retargeted') {
          candidate.session.persistentBackendTarget = {
            backendType: 'tmux',
            sessionName: 'bmx-age-primary',
            socketName: 'new-sock',
          };
        }
        if (drift === 'earlier-route-live') {
          earlierRoute.worker = makeWorker();
          earlierRoute.lastScreenStatus = 'working';
        }

        allowFlush.resolve();
        await settled.promise;

        expect(candidate.worker).not.toBeNull();
        expect(controller.operation(operationId)?.phase).toBe('failed_before_effect');
        expect(controller.store.read(controller.ref)?.lifecycle).toBe('active');
      } finally {
        allowFlush.resolve();
        flush.mockRestore();
        controller.store.close();
      }
    },
  );

  it('completes primary delayed effect in sweepIdleWorkersByAgeAsync when session stays unchanged', async () => {
    const appId = 'cli_hardening_age_primary_ok';
    const candidate = makeSession('age-primary-ok', 'tmux', NOW - 9 * DAY);
    const activeSessions = new Map<string, any>([['route', candidate]]);
    const controller = bindPrimaryController(candidate, appId);
    const started = Promise.withResolvers<void>();
    const allowFlush = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary')
      .mockImplementationOnce(() => { started.resolve(); return allowFlush.promise; })
      .mockImplementationOnce(async () => { settled.resolve(); });

    try {
      await sweepIdleWorkersByAgeAsync(
        activeSessions,
        { olderThanMs: 7 * DAY, now: NOW },
        () => Promise.resolve(),
      );
      await started.promise;
      allowFlush.resolve();
      await settled.promise;

      expect(candidate.worker).toBeNull();
      expect(controller.store.read(controller.ref)?.lifecycle).toBe('suspended');
    } finally {
      allowFlush.resolve();
      flush.mockRestore();
      controller.store.close();
    }
  });

  it.each(['working', 'under-cap', 'terminal-viewer', 'earlier-route-live'] as const)(
    'blocks primary delayed effect on ordinary idle path in sweepIdleWorkersAsync when %s changes during flush',
    async drift => {
      const appId = `cli_hardening_cap_primary_${drift}`;
      const idle = makeSession('cap-primary', 'tmux', NOW - 90 * 60_000);
      const busy = makeSession('cap-busy', 'tmux', NOW - 10 * 60_000, { lastScreenStatus: 'working', larkAppId: appId });
      const earlierRoute = makeSession('cap-primary', 'tmux', NOW - 100 * 60_000, { worker: null, larkAppId: appId });
      const activeSessions = new Map<string, any>([
        ['route-earlier', earlierRoute],
        ['route-idle', idle],
        ['route-busy', busy],
      ]);

      const controller = bindPrimaryController(idle, appId);
      const started = Promise.withResolvers<void>();
      const allowFlush = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>();
      const flush = vi.spyOn(controller, 'flushPrimary')
        .mockImplementationOnce(() => { started.resolve(); return allowFlush.promise; })
        .mockImplementationOnce(async () => { settled.resolve(); });

      try {
        await sweepIdleWorkersAsync(
          activeSessions,
          { maxLiveWorkers: 1, now: NOW },
          () => Promise.resolve(),
        );
        await started.promise;
        const operationId = controller.operation()!.operationId;

        if (drift === 'working') idle.lastScreenStatus = 'working';
        if (drift === 'under-cap') busy.worker = null;
        if (drift === 'terminal-viewer') recordTerminalViewerPresence(idle.worker, true);
        if (drift === 'earlier-route-live') {
          earlierRoute.worker = makeWorker();
          earlierRoute.lastScreenStatus = 'working';
        }

        allowFlush.resolve();
        await settled.promise;

        expect(idle.worker).not.toBeNull();
        expect(controller.operation(operationId)?.phase).toBe('failed_before_effect');
        expect(controller.store.read(controller.ref)?.lifecycle).toBe('active');
      } finally {
        allowFlush.resolve();
        flush.mockRestore();
        controller.store.close();
      }
    },
  );

  it('honors reason, maxCandidates, shouldAbort, recheckBeforeSuspend, and per-candidate revalidation in synchronous sweepIdleWorkersByAge', () => {
    const a = makeSession('sync-a', 'tmux', NOW - 10 * DAY);
    const b = makeSession('sync-b', 'tmux', NOW - 9 * DAY);
    const c = makeSession('sync-c', 'tmux', NOW - 8 * DAY);

    // 1. maxCandidates: 0 returns empty without suspending anything
    const zeroResult = sweepIdleWorkersByAge(
      new Map([['a', a], ['b', b]]),
      { olderThanMs: 7 * DAY, now: NOW, maxCandidates: 0 },
    );
    expect(zeroResult).toEqual({ candidates: [], suspended: [], failures: [] });
    expect(a.worker).not.toBeNull();

    // 2. maxCandidates: 1 and custom reason propagation
    const limitedResult = sweepIdleWorkersByAge(
      new Map([['a', a], ['b', b], ['c', c]]),
      { olderThanMs: 7 * DAY, now: NOW, reason: 'host_pressure', maxCandidates: 1 },
    );
    expect(limitedResult.candidates.map(item => item.sessionId)).toEqual(['sync-a']);
    expect(limitedResult.suspended.map(item => item.sessionId)).toEqual(['sync-a']);
    expect(a.worker).toBeNull();
    expect(b.worker).not.toBeNull();
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      expect.stringContaining('Worker + CLI suspended (host_pressure)'),
    );

    // 3. recheckBeforeSuspend refusal and per-candidate live revalidation after prior mutation
    const d = makeSession('sync-d', 'tmux', NOW - 10 * DAY);
    const e = makeSession('sync-e', 'tmux', NOW - 9 * DAY);
    const f = makeSession('sync-f', 'tmux', NOW - 8 * DAY);
    const g = makeSession('sync-g', 'tmux', NOW - 7.5 * DAY);
    __testOnly_setSuspendBackingVerifier((target: any) => {
      if (target.session.sessionId === 'sync-d') {
        e.lastScreenStatus = 'working';
      }
      return true;
    });

    const batch = sweepIdleWorkersByAge(
      new Map([['d', d], ['e', e], ['f', f], ['g', g]]),
      {
        olderThanMs: 7 * DAY,
        now: NOW,
        recheckBeforeSuspend: ds => ds.session.sessionId !== 'sync-f',
      },
    );

    expect(batch.suspended.map(item => item.sessionId)).toEqual(['sync-d', 'sync-g']);
    expect(batch.failures).toEqual([
      { candidate: expect.objectContaining({ sessionId: 'sync-e' }), error: 'session_changed' },
      { candidate: expect.objectContaining({ sessionId: 'sync-f' }), error: 'suspend_refused' },
    ]);
    expect(e.worker).not.toBeNull();
    expect(f.worker).not.toBeNull();
    expect(g.worker).toBeNull();
  });

  it('stops synchronous sweepIdleWorkersByAge loop once shouldAbort flips', () => {
    const a = makeSession('sync-abort-a', 'tmux', NOW - 10 * DAY);
    const b = makeSession('sync-abort-b', 'tmux', NOW - 9 * DAY);
    let aborted = false;
    __testOnly_setSuspendBackingVerifier((target: any) => {
      if (target.session.sessionId === 'sync-abort-a') aborted = true;
      return true;
    });

    const result = sweepIdleWorkersByAge(
      new Map([['a', a], ['b', b]]),
      { olderThanMs: 7 * DAY, now: NOW, shouldAbort: () => aborted },
    );

    expect(result.suspended.map(item => item.sessionId)).toEqual(['sync-abort-a']);
    expect(result.failures).toEqual([]);
    expect(a.worker).toBeNull();
    expect(b.worker).not.toBeNull();
  });

  it('keeps suspendSelectedIdleCandidatesAsync safe even when recheckBeforeSuspend is omitted and primary confirmation is observed', async () => {
    const appId = 'cli_hardening_selected_primary';
    const candidate = makeSession('sel-primary', 'tmux', NOW - 9 * DAY);
    const activeSessions = new Map<string, any>([['route', candidate]]);
    const controller = bindPrimaryController(candidate, appId);
    const started = Promise.withResolvers<void>();
    const allowFlush = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary')
      .mockImplementationOnce(() => { started.resolve(); return allowFlush.promise; })
      .mockImplementationOnce(async () => { settled.resolve(); });

    const observed: Promise<boolean>[] = [];
    try {
      await suspendSelectedIdleCandidatesAsync(
        activeSessions,
        new Set(['sel-primary']),
        { olderThanMs: 7 * DAY, now: NOW, reason: 'host_pressure' },
        () => Promise.resolve(),
        (_cand, confirmation) => { observed.push(confirmation); },
      );
      await started.promise;
      candidate.lastScreenStatus = 'working';
      allowFlush.resolve();
      await settled.promise;

      expect(observed).toHaveLength(1);
      await expect(observed[0]).resolves.toBe(false);
      expect(candidate.worker).not.toBeNull();
    } finally {
      allowFlush.resolve();
      flush.mockRestore();
      controller.store.close();
    }
  });
});

describe('multi-route session deduplication and unique live representative protection', () => {
  it('does not double-count a single session mounted on multiple routes in sweepIdleWorkers and sweepIdleWorkersAsync', async () => {
    const route1 = makeSession('dup-session', 'tmux', NOW - 90 * 60_000);
    const route2 = makeSession('dup-session', 'tmux', NOW - 85 * 60_000);
    const activeSessions = new Map<string, any>([
      ['route-1', route1],
      ['route-2', route2],
    ]);

    expect(sweepIdleWorkers(activeSessions, { maxLiveWorkers: 1, now: NOW })).toEqual([]);
    await expect(sweepIdleWorkersAsync(activeSessions, { maxLiveWorkers: 1, now: NOW }, () => Promise.resolve())).resolves.toEqual([]);
    expect(route1.worker).not.toBeNull();
    expect(route2.worker).not.toBeNull();
  });

  it('deduplicates by sessionId before eligibility so an idle duplicate route never kills an active earlier route', async () => {
    const activeRoute = makeSession('shared-active', 'tmux', NOW - 100 * 60_000, { lastScreenStatus: 'working' });
    const staleIdleRoute = makeSession('shared-active', 'tmux', NOW - 100 * 60_000, { lastScreenStatus: 'idle', idleSinceAt: NOW - 60 * 60_000 });
    const otherIdle = makeSession('other-idle', 'tmux', NOW - 50 * 60_000);
    const sessions = new Map<string, any>([
      ['r-active', activeRoute],
      ['r-stale-idle', staleIdleRoute],
      ['r-other', otherIdle],
    ]);

    const syncRes = sweepIdleWorkers(sessions, { maxLiveWorkers: 1, idleTtlMs: 30 * 60_000, now: NOW });
    expect(syncRes).toEqual([{ sessionId: 'other-idle', reason: 'live_worker_cap' }]);
    expect(activeRoute.worker).not.toBeNull();
    expect(staleIdleRoute.worker).not.toBeNull();

    // Repeat for async sweep
    const otherIdle2 = makeSession('other-idle-2', 'tmux', NOW - 50 * 60_000);
    sessions.set('r-other-2', otherIdle2);
    const asyncRes = await sweepIdleWorkersAsync(
      sessions,
      { maxLiveWorkers: 1, idleTtlMs: 30 * 60_000, now: NOW },
      () => Promise.resolve(),
    );
    expect(asyncRes.map(item => item.sessionId)).toEqual(['other-idle-2']);
    expect(staleIdleRoute.worker).not.toBeNull();
  });

  it('skips a later route snapshot in sweepIdleWorkersAsync and reclaimIdleWorkersForAdmissionAsync when an earlier same-id route becomes live during yield', async () => {
    // 1. sweepIdleWorkersAsync (cap + TTL)
    const earlierCap = makeSession('shared-backing', 'tmux', NOW - 100 * 60_000, { worker: null });
    const laterCap = makeSession('shared-backing', 'tmux', NOW - 90 * 60_000, { idleSinceAt: NOW - 60 * 60_000 });
    const busy = makeSession('busy', 'tmux', NOW - 10 * 60_000, { lastScreenStatus: 'working' });
    const capSessions = new Map<string, any>([
      ['earlier', earlierCap],
      ['later', laterCap],
      ['busy', busy],
    ]);
    const capVerifier = vi.fn(() => true);
    __testOnly_setSuspendBackingVerifier(capVerifier);

    const capSuspended = await sweepIdleWorkersAsync(
      capSessions,
      { maxLiveWorkers: 1, idleTtlMs: 30 * 60_000, now: NOW },
      async () => {
        earlierCap.worker = makeWorker();
        earlierCap.lastScreenStatus = 'working';
      },
    );
    expect(capSuspended).toEqual([]);
    expect(capVerifier).not.toHaveBeenCalled();
    expect(laterCap.worker).not.toBeNull();

    // 2. reclaimIdleWorkersForAdmissionAsync
    const earlierAdm = makeSession('shared-adm', 'tmux', NOW - 100 * 60_000, { worker: null });
    const laterAdm = makeSession('shared-adm', 'tmux', NOW - 90 * 60_000);
    const admSessions = new Map<string, any>([
      ['earlier', earlierAdm],
      ['later', laterAdm],
    ]);
    const admVerifier = vi.fn(() => true);
    __testOnly_setSuspendBackingVerifier(admVerifier);

    const admSuspended = await reclaimIdleWorkersForAdmissionAsync(
      admSessions,
      { maxSuspend: 2 },
      async () => {
        earlierAdm.worker = makeWorker();
        earlierAdm.lastScreenStatus = 'working';
      },
    );
    expect(admSuspended).toEqual([]);
    expect(admVerifier).not.toHaveBeenCalled();
    expect(laterAdm.worker).not.toBeNull();
  });

  it('skips a later route snapshot in synchronous sweepIdleWorkers and reclaimIdleWorkersForAdmission when an earlier same-id route becomes live mid-pass', () => {
    const first = makeSession('sync-first', 'tmux', NOW - 120 * 60_000);
    const earlierSecond = makeSession('sync-shared', 'tmux', NOW - 100 * 60_000, { worker: null });
    const laterSecond = makeSession('sync-shared', 'tmux', NOW - 90 * 60_000);
    const sessions = new Map<string, any>([
      ['first', first],
      ['earlier', earlierSecond],
      ['later', laterSecond],
    ]);
    __testOnly_setSuspendBackingVerifier((target: any) => {
      if (target.session.sessionId === 'sync-first') {
        earlierSecond.worker = makeWorker();
        earlierSecond.lastScreenStatus = 'working';
      }
      return true;
    });

    const admSuspended = reclaimIdleWorkersForAdmission(sessions, { maxSuspend: 4 });
    expect(admSuspended).toEqual([{ sessionId: 'sync-first', reason: 'admission_memory' }]);
    expect(laterSecond.worker).not.toBeNull();
  });
});

describe('clock skew and non-positive/non-finite time bounds hardening', () => {
  it.each([0, -1, -60_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'treats idleTtlMs=%s as disabled rather than mass-suspending idle workers',
    async badTtl => {
      const watched = makeSession('ttl-safe', 'tmux', NOW - 10 * DAY, { idleSinceAt: NOW - 5 * DAY });
      recordTerminalViewerPresence(watched.worker, true);
      const sessions = new Map<string, any>([['w', watched]]);

      expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 30, idleTtlMs: badTtl, now: NOW })).toEqual([]);
      await expect(
        sweepIdleWorkersAsync(sessions, { maxLiveWorkers: 30, idleTtlMs: badTtl, now: NOW }, () => Promise.resolve()),
      ).resolves.toEqual([]);
      expect(watched.worker).not.toBeNull();
    },
  );

  it('fails closed on idle TTL when idleSinceAt is in the future (clock skew) or non-finite', async () => {
    const skewed = makeSession('skewed', 'tmux', NOW - 10 * DAY, { idleSinceAt: NOW + 60_000 });
    const nanIdle = makeSession('nan-idle', 'tmux', NOW - 10 * DAY, { idleSinceAt: Number.NaN });
    const sessions = new Map<string, any>([['skewed', skewed], ['nan', nanIdle]]);

    expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 30, idleTtlMs: 1_000, now: NOW })).toEqual([]);
    await expect(
      sweepIdleWorkersAsync(sessions, { maxLiveWorkers: 30, idleTtlMs: 1_000, now: NOW }, () => Promise.resolve()),
    ).resolves.toEqual([]);
    expect(skewed.worker).not.toBeNull();
    expect(nanIdle.worker).not.toBeNull();
  });

  it('does not permanently block reclaim when delivery or accepted-input timestamps are NaN', () => {
    const deliveryTarget = makeSession('nan-delivery', 'tmux', NOW - 60_000);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(Number.NaN);
    const finishDelivery = beginFinalOutputDelivery(deliveryTarget, 'turn-nan');
    nowSpy.mockRestore();

    try {
      expect(unsettledReplyHoldUntil(deliveryTarget, NOW)).toBeUndefined();
      const busy = makeSession('busy', 'tmux', NOW, { lastScreenStatus: 'working' });
      const res = sweepIdleWorkers(
        new Map([['d', deliveryTarget], ['b', busy]]),
        { maxLiveWorkers: 1, now: NOW },
      );
      expect(res).toEqual([{ sessionId: 'nan-delivery', reason: 'live_worker_cap' }]);
    } finally {
      finishDelivery();
    }

    // Accepted-input with NaN timestamp must also not permanently block reclaim.
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);
    const probe = makeSession('probe-nan-cli', 'tmux', NOW - 60_000);
    probe.session.cliId = probe.initConfig.cliId = 'claude-code';
    __testOnly_setupWorkerHandlers(probe, probe.worker, undefined, 1);
    probe.worker.emit('message', {
      type: 'turn_terminal',
      sessionId: 'probe-nan-cli',
      turnId: 'probe-turn',
      status: 'completed',
    });

    const acceptedNan = makeSession('nan-accepted', 'tmux', NOW - 60_000, {
      idleSinceAt: Number.NaN,
      latestAcceptedInputKey: 'turn-nan',
      acceptedInputTurns: new Map([
        ['turn-nan', { workerGeneration: 1, turnId: 'turn-nan', phase: 'native-submit', at: Number.NaN }],
      ]),
    });
    acceptedNan.session.cliId = acceptedNan.initConfig.cliId = 'claude-code';
    const busy2 = makeSession('busy2', 'tmux', NOW, { lastScreenStatus: 'working' });
    expect(unsettledReplyHoldUntil(acceptedNan, NOW)).toBeUndefined();
    expect(sweepIdleWorkers(new Map([['a', acceptedNan], ['b', busy2]]), { maxLiveWorkers: 1, now: NOW }))
      .toEqual([{ sessionId: 'nan-accepted', reason: 'live_worker_cap' }]);
  });

  it('clamps final_delivery grace via monotonic clock when wall clock jumps backward', () => {
    const target = makeSession('skew-delivery', 'tmux', NOW - 60_000);
    const busy = makeSession('busy', 'tmux', NOW, { lastScreenStatus: 'working' });
    const sessions = new Map<string, any>([['t', target], ['b', busy]]);

    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const finishDelivery = beginFinalOutputDelivery(target, 'turn-skew');
    dateNowSpy.mockRestore();

    let monoMs = 1_000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => monoMs);

    try {
      // Wall clock jumps backward by 1 hour.
      const skewedNow = NOW - 3_600_000;

      // Initial observation under backward skew starts monotonic grace window.
      expect(unsettledReplyHoldUntil(target, skewedNow)).toBe(skewedNow + FINAL_DELIVERY_RECLAIM_GRACE_MS);
      expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 1, now: skewedNow })).toEqual([]);
      expect(target.worker).not.toBeNull();

      // Just before monotonic grace expires: still held.
      monoMs = 1_000 + FINAL_DELIVERY_RECLAIM_GRACE_MS - 1;
      expect(unsettledReplyHoldUntil(target, skewedNow)).toBe(skewedNow + 1);
      expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 1, now: skewedNow })).toEqual([]);
      expect(target.worker).not.toBeNull();

      // Once monotonic grace elapses (even while wall clock remains 1h behind): released!
      monoMs = 1_000 + FINAL_DELIVERY_RECLAIM_GRACE_MS;
      expect(unsettledReplyHoldUntil(target, skewedNow)).toBeUndefined();
      expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 1, now: skewedNow })).toEqual([
        { sessionId: 'skew-delivery', reason: 'live_worker_cap' },
      ]);
      expect(target.worker).toBeNull();
    } finally {
      perfSpy.mockRestore();
      finishDelivery();
    }
  });

  it('clamps turn_terminal grace via monotonic clock when wall clock jumps backward', () => {
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);

    // Register claude-code as a terminal-reporting CLI via a real worker IPC event.
    const probe = makeSession('probe-cli', 'tmux', NOW - 60_000);
    probe.session.cliId = probe.initConfig.cliId = 'claude-code';
    __testOnly_setupWorkerHandlers(probe, probe.worker, undefined, 1);
    probe.worker.emit('message', {
      type: 'turn_terminal',
      sessionId: 'probe-cli',
      turnId: 'probe-turn',
      status: 'completed',
    });

    const target = makeSession('skew-terminal', 'tmux', NOW - 60_000, {
      idleSinceAt: NOW,
      latestAcceptedInputKey: 'turn-skew',
      acceptedInputTurns: new Map([
        ['turn-skew', { workerGeneration: 1, turnId: 'turn-skew', phase: 'native-submit', at: NOW }],
      ]),
    });
    target.session.cliId = target.initConfig.cliId = 'claude-code';
    const busy = makeSession('busy', 'tmux', NOW, { lastScreenStatus: 'working' });
    const sessions = new Map<string, any>([['t', target], ['b', busy]]);

    let monoMs = 5_000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => monoMs);

    try {
      const skewedNow = NOW - 3_600_000;

      expect(unsettledReplyHoldUntil(target, skewedNow)).toBe(skewedNow + UNSETTLED_TURN_RECLAIM_GRACE_MS);
      expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 1, now: skewedNow })).toEqual([]);

      monoMs = 5_000 + UNSETTLED_TURN_RECLAIM_GRACE_MS - 1;
      expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 1, now: skewedNow })).toEqual([]);

      monoMs = 5_000 + UNSETTLED_TURN_RECLAIM_GRACE_MS;
      expect(unsettledReplyHoldUntil(target, skewedNow)).toBeUndefined();
      expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 1, now: skewedNow })).toEqual([
        { sessionId: 'skew-terminal', reason: 'live_worker_cap' },
      ]);
      expect(target.worker).toBeNull();
    } finally {
      perfSpy.mockRestore();
    }
  });

  it('rejects non-finite and backward-skewed timestamps in isIdleForReleaseDetach and rate-limited reclaim', () => {
    const ds = makeSession('release-detach', 'tmux', NOW - 120_000);
    expect(isIdleForReleaseDetach(ds, Number.POSITIVE_INFINITY, 60_000)).toBe(false);
    expect(isIdleForReleaseDetach(ds, Number.NaN, 60_000)).toBe(false);
    expect(isIdleForReleaseDetach(ds, NOW, Number.NaN)).toBe(false);
    expect(isIdleForReleaseDetach(ds, NOW, Number.POSITIVE_INFINITY)).toBe(false);
    expect(isIdleForReleaseDetach(ds, NOW - 180_000, 60_000)).toBe(false);
    expect(isIdleForReleaseDetach(ds, NOW, 60_000)).toBe(true);

    // Rate-limited worker with non-finite retryAtMs must not be reclaimed.
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-limited-nan-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    try {
      const failedAt = NOW - 60 * 60_000;
      const turnId = 'trg_nan_retry';
      const limited = makeSession('limited-nan', 'tmux', failedAt - 1_000);
      limited.chatId = limited.session.chatId = 'http_async_limited_nan';
      limited.session.cliId = limited.initConfig.cliId = 'codex';
      limited.session.cliSessionId = 'native-nan';
      limited.session.lastCliInputTurnId = turnId;
      limited.lastScreenStatus = 'limited';
      limited.usageLimit = {
        ...structuredCodexLimitState('429 Too Many Requests', 'rate', new Date(failedAt)),
        retryReady: true,
        retryAtMs: Number.NaN,
      };
      recordTerminalFailureStrict('limited-nan', turnId, failedAt, limited.larkAppId, CODEX_RATE_LIMIT_ERROR_CODE);
      const busy = makeSession('busy', 'tmux', NOW, { lastScreenStatus: 'working' });
      expect(sweepIdleWorkers(new Map([['l', limited], ['b', busy]]), { maxLiveWorkers: 1, now: NOW })).toEqual([]);
      expect(limited.worker).not.toBeNull();
    } finally {
      config.session.dataDir = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('scheduler resilience and orphaned timeout rejection containment', () => {
  it('recovers from synchronous throw and async rejection in coalesceSweepTriggers without deadlock or unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    try {
      const executed: string[] = [];
      let failMode: 'sync' | 'async' | 'none' = 'sync';
      let releaseAsync!: () => void;
      let rejectAsync!: (err: Error) => void;

      const trigger = coalesceSweepTriggers<string>(source => {
        executed.push(source);
        if (failMode === 'sync') {
          failMode = 'none';
          // Also exercise reentrant trigger before throwing synchronously.
          trigger('reentrant-after-sync-throw');
          throw new Error('sync sweep failure');
        }
        if (failMode === 'async') {
          failMode = 'none';
          return new Promise<void>((resolve, reject) => {
            releaseAsync = resolve;
            rejectAsync = reject;
          });
        }
        return Promise.resolve();
      });

      // 1. Synchronous throw must not propagate, deadlock running flag, or drop coalesced trigger.
      expect(() => trigger('sync-boom')).not.toThrow();
      await flushMicrotasks();
      expect(executed).toEqual(['sync-boom', 'reentrant-after-sync-throw']);

      // Subsequent triggers still run cleanly.
      trigger('post-sync-ok');
      await flushMicrotasks();
      expect(executed).toEqual(['sync-boom', 'reentrant-after-sync-throw', 'post-sync-ok']);

      // 2. Async rejection must not trigger unhandledRejection and must run coalesced rerun.
      failMode = 'async';
      trigger('async-boom');
      trigger('coalesced-during-async-boom');
      trigger('dropped-duplicate');
      expect(executed).toEqual(['sync-boom', 'reentrant-after-sync-throw', 'post-sync-ok', 'async-boom']);

      rejectAsync(new Error('async sweep failure'));
      await flushMicrotasks();
      expect(executed).toEqual([
        'sync-boom',
        'reentrant-after-sync-throw',
        'post-sync-ok',
        'async-boom',
        'coalesced-during-async-boom',
      ]);

      // Subsequent trigger after async rejection still runs.
      trigger('post-async-ok');
      await flushMicrotasks();
      expect(executed.at(-1)).toBe('post-async-ok');

      expect(unhandled).toEqual([]);
      expect(vi.mocked(logger.error)).toHaveBeenCalled();
      void releaseAsync;
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('contains late rejection after timeout in reclaimIdleWorkersForAdmissionAsync without unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const appId = 'cli_hardening_adm_late_reject';
    const candidate = makeSession('adm-late-reject', 'tmux', NOW - 90 * 60_000);
    const controller = bindPrimaryController(candidate, appId);
    const started = Promise.withResolvers<void>();
    const flushDeferred = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary').mockImplementation(() => {
      started.resolve();
      return flushDeferred.promise;
    });

    try {
      const pending = reclaimIdleWorkersForAdmissionAsync(
        new Map([['a', candidate]]),
        { larkAppId: appId, mutationEffectTimeoutMs: 20 },
        () => Promise.resolve(),
      );
      await started.promise;
      await expect(pending).resolves.toEqual([]);

      // Reject after the admission reclaim timeout has already resolved.
      flushDeferred.reject(new Error('late primary flush rejection'));
      await flushMicrotasks();

      expect(unhandled).toEqual([]);
      expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
        expect.stringContaining('candidate failed session=adm-late-reject policy=admission'),
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
      flush.mockRestore();
      controller.store.close();
    }
  });

  it('contains late rejection after timeout in sweepIdleWorkersAsync rate-limited path and clears stale claim', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-limited-late-reject-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;

    const appId = 'cli_hardening_limited_late_reject';
    const failedAt = NOW - 60 * 60_000;
    const turnId = 'trg_late_reject';
    const target = makeSession('limited-late-reject', 'tmux', failedAt - 1_000);
    target.chatId = target.session.chatId = 'http_async_limited_late_reject';
    target.session.cliId = target.initConfig.cliId = 'codex';
    target.session.cliSessionId = 'native-late-reject';
    target.session.lastCliInputTurnId = turnId;
    target.lastScreenStatus = 'limited';
    target.usageLimit = {
      ...structuredCodexLimitState('429 Too Many Requests', 'rate', new Date(failedAt)),
      retryReady: true,
    };
    const busy = makeSession('busy', 'tmux', NOW - 1_000, { lastScreenStatus: 'working', larkAppId: appId });
    const controller = bindPrimaryController(target, appId);
    recordTerminalFailureStrict(target.session.sessionId, turnId, failedAt, appId, CODEX_RATE_LIMIT_ERROR_CODE);

    const started = Promise.withResolvers<void>();
    const flushDeferred = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary').mockImplementation(() => {
      started.resolve();
      return flushDeferred.promise;
    });

    try {
      const pending = sweepIdleWorkersAsync(
        new Map([['l', target], ['b', busy]]),
        { maxLiveWorkers: 1, now: NOW },
        () => Promise.resolve(),
      );
      await started.promise;
      // Wait for the 1s rate-limited effect timeout to expire.
      await expect(pending).resolves.toEqual([]);

      // Simulate the worker dying before the late rejection settles.
      target.worker.killed = true;
      flushDeferred.reject(new Error('late rate-limited flush rejection'));
      await flushMicrotasks();

      expect(unhandled).toEqual([]);
      expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
        expect.stringContaining('rate-limited suspend failed for limited-late-reject'),
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
      flush.mockRestore();
      controller.store.close();
      config.session.dataDir = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 15_000);
});
