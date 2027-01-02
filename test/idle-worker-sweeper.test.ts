import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { holdTerminalWakeForHandshake, recordTerminalViewerPresence } from '../src/core/terminal-viewer-presence.js';
import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  hasCapacityForLiveWorker,
  reclaimIdleWorkersForLiveCapAsync,
  reclaimIdleWorkersForLiveCapAfterTurnDrain,
  selectIdleSuspendCandidates,
  sweepIdleWorkers,
  sweepIdleWorkersAsync,
  sweepIdleWorkersAfterTurnDrain,
  sweepIdleWorkersByAge,
  sweepIdleWorkersByAgeAsync,
  sweepIdleWorkersByAgeAfterTurnDrain,
  reclaimIdleWorkersForAdmission,
  reclaimIdleWorkersForAdmissionAsync,
  reclaimIdleWorkersForAdmissionAfterTurnDrain,
  suspendSelectedIdleCandidatesAsync,
  DEFAULT_MAX_LIVE_WORKERS,
} from '../src/core/idle-worker-sweeper.js';
import {
  __testOnly_resetBotTurnMutationGates,
  withBotTurnAdmission,
  withBotTurnMutation,
} from '../src/core/bot-turn-mutation-gate.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { registerSessionContractPrimary } from '../src/core/session-contract-primary.js';
import { updateSession, updateSessionPid } from '../src/services/session-store.js';
import { persistentBackendTargetForSession } from '../src/core/persistent-backend.js';
import { __testOnly_setSuspendBackingVerifier, hasPendingPrimarySuspendForBot, suspendWorkerAsync } from '../src/core/worker-pool.js';
import { AutoCompactCoordinator } from '../src/core/auto-compact.js';
import { syncIdleAutoCompactDefault } from '../src/core/idle-auto-compact.js';
import { config } from '../src/config.js';
import { lookupStrict, recordPending, recordTerminalFailureStrict } from '../src/services/async-trigger-store.js';
import { CODEX_RATE_LIMIT_ERROR_CODE } from '../src/services/codex-transcript.js';
import { structuredCodexLimitState } from '../src/utils/cli-usage-limit.js';

function ds(sessionId: string, backendType: string, lastMessageAt: number, worker = {}) {
  return {
    session: {
      sessionId,
      status: 'active',
      title: `title-${sessionId}`,
      cliId: 'traex',
      lastMessageAt: new Date(lastMessageAt).toISOString(),
    },
    initConfig: { backendType },
    worker: {
      killed: false,
      send: vi.fn(),
      once: vi.fn(),
      kill: vi.fn(),
      exitCode: null,
      signalCode: null,
      ...worker,
    },
    workerPort: 1000,
    workerToken: 'tok',
    workerReady: true,
    larkAppId: 'cli_test',
    spawnedAt: lastMessageAt,
    lastMessageAt,
    lastScreenStatus: 'idle',
    exitEventEmitted: false,
  } as any;
}

const now = Date.UTC(2026, 9, 19, 12, 0, 0);

beforeEach(() => __testOnly_setSuspendBackingVerifier(() => true));
afterEach(() => __testOnly_setSuspendBackingVerifier());

describe.each([sweepIdleWorkers, sweepIdleWorkersAsync])('terminal viewers and the live worker cap', sweep => {
  it('keeps a cold wake through the handshake and connection, then reclaims after disconnect', async () => {
    const watched = ds('watched', 'tmux', now - 80_000);
    const busy = ds('busy', 'tmux', now);
    busy.lastScreenStatus = 'working';
    const sessions = new Map([['w', watched], ['b', busy]]);
    holdTerminalWakeForHandshake(watched.worker, now + 5_000);
    expect(await sweep(sessions, { maxLiveWorkers: 1, now })).toEqual([]);
    recordTerminalViewerPresence(watched.worker, true);
    expect(await sweep(sessions, { maxLiveWorkers: 1, now: now + 60_000 })).toEqual([]);
    recordTerminalViewerPresence(watched.worker, false);
    expect(await sweep(sessions, { maxLiveWorkers: 1, now: now + 60_001 })).toEqual([
      { sessionId: 'watched', reason: 'live_worker_cap' },
    ]);
  });

  it('still applies the configured idle TTL to a connected viewer', async () => {
    const watched = ds('watched', 'tmux', now - 120_000);
    watched.idleSinceAt = now - 60_000;
    recordTerminalViewerPresence(watched.worker, true);
    expect(await sweep(new Map([['w', watched]]), { maxLiveWorkers: 1, idleTtlMs: 60_000, now })).toEqual([
      { sessionId: 'watched', reason: 'idle_ttl' },
    ]);
  });

  it('retains an idle worker with a zero-count Monitor hold and reclaims after the frame clears', async () => {
    const held = ds('held', 'tmux', now - 120_000);
    held.idleSinceAt = now - 120_000;
    held.lastScreenCotHoldForBackground = true;
    const sessions = new Map([['h', held]]);
    expect(await sweep(sessions, { maxLiveWorkers: 1, idleTtlMs: 60_000, now })).toEqual([]);
    held.lastScreenCotHoldForBackground = false;
    expect(await sweep(sessions, { maxLiveWorkers: 1, idleTtlMs: 60_000, now })).toEqual([
      { sessionId: 'held', reason: 'idle_ttl' },
    ]);
  });

  it('reclaims abandoned handshakes and replacement workers without inheriting old sockets', async () => {
    const abandoned = ds('abandoned', 'tmux', now - 80_000);
    const replaced = ds('replaced', 'tmux', now - 60_000);
    const busy = ds('busy', 'tmux', now);
    busy.lastScreenStatus = 'working';
    holdTerminalWakeForHandshake(abandoned.worker, now - 1);
    recordTerminalViewerPresence(replaced.worker, true);
    replaced.worker = ds('new-process', 'tmux', now).worker;
    expect(await sweep(new Map([['a', abandoned], ['r', replaced], ['b', busy]]), { maxLiveWorkers: 1, now })).toEqual([
      { sessionId: 'abandoned', reason: 'live_worker_cap' },
      { sessionId: 'replaced', reason: 'live_worker_cap' },
    ]);
  });
});

describe.each([sweepIdleWorkers, sweepIdleWorkersAsync])('external authorization continuation hold', sweep => {
  it('blocks cap/TTL reclamation only until the durable wait deadline', async () => {
    const held = ds('authorization-held', 'tmux', now - 80_000);
    held.idleSinceAt = now - 70_000;
    held.authorizationContinuationUntil = now + 10_000;
    const other = ds('other', 'tmux', now);
    other.lastScreenStatus = 'working';
    const sessions = new Map([['h', held], ['o', other]]);
    expect(await sweep(sessions, { maxLiveWorkers: 1, idleTtlMs: 60_000, now })).toEqual([]);
    expect(await sweep(sessions, { maxLiveWorkers: 1, idleTtlMs: 60_000, now: now + 10_001 })).toEqual([
      { sessionId: 'authorization-held', reason: 'idle_ttl' },
    ]);
  });

  it('applies the independent ingress hold to automatic reclaim as well', async () => {
    const held = ds('ingress-authorization-held', 'tmux', now - 80_000);
    held.idleSinceAt = now - 70_000;
    held.authorizationIngressContinuationUntil = now + 5_000;
    const busy = ds('busy', 'tmux', now);
    busy.lastScreenStatus = 'working';
    const sessions = new Map([['h', held], ['b', busy]]);
    expect(await sweep(sessions, { maxLiveWorkers: 1, idleTtlMs: 60_000, now })).toEqual([]);
    expect(await sweep(sessions, { maxLiveWorkers: 1, idleTtlMs: 60_000, now: now + 5_001 })).toEqual([
      { sessionId: 'ingress-authorization-held', reason: 'idle_ttl' },
    ]);
  });

  it('excludes held sessions from strict age suspension and admits them after expiry', () => {
    const held = ds('authorization-strict', 'tmux', now - 80_000, { pid: 4242 });
    held.authorizationContinuationUntil = now + 1_000;
    const sessions = new Map([['h', held]]);
    expect(selectIdleSuspendCandidates(sessions, { olderThanMs: 1_000, now })).toEqual([]);
    expect(selectIdleSuspendCandidates(sessions, { olderThanMs: 1_000, now: now + 1_001 }).map(candidate => candidate.sessionId))
      .toEqual(['authorization-strict']);
  });
});

describe('maintenance idle suspension', () => {
  const day = 24 * 60 * 60 * 1_000;

  beforeEach(() => {
    __testOnly_resetBotTurnMutationGates();
    vi.mocked(updateSession).mockReset();
  });

  it('selects only old, ready, idle, recoverable, unprotected sessions', () => {
    const old = ds('old', 'tmux', now - 8 * day, { pid: 4242 });
    const recent = ds('recent', 'tmux', now - 2 * day);
    const working = { ...ds('working', 'tmux', now - 9 * day), lastScreenStatus: 'working' };
    const notReady = { ...ds('not-ready', 'tmux', now - 9 * day), workerReady: false };
    const pty = ds('pty', 'pty', now - 10 * day);
    const adopted = { ...ds('adopted', 'tmux', now - 11 * day), adoptedFrom: { tmuxTarget: 'user:0.1' } };
    const locked = ds('locked', 'tmux', now - 12 * day);
    locked.session.locked = true;
    const protectedDispatch = ds('protected', 'tmux', now - 13 * day);
    protectedDispatch.session.codexAppDispatchLedger = [
      { dispatchId: 'd-1', turnId: 't-1', state: 'accepted', content: 'owned' },
    ];
    const pendingRepo = ds('pending-repo', 'tmux', now - 14 * day);
    pendingRepo.session.pendingRepoSetup = { mode: 'picker', prompt: 'pending' };
    const queued = ds('queued', 'tmux', now - 14 * day);
    queued.session.queued = true;
    const activationHead = ds('activation-head', 'tmux', now - 14 * day);
    activationHead.session.queuedActivationPending = true;
    const activationTail = ds('activation-tail', 'tmux', now - 14 * day);
    activationTail.session.queuedActivationTail = [{ turnId: 't-tail' }];
    const initialStart = ds('initial-start', 'tmux', now - 14 * day);
    initialStart.initialStartPending = true;
    const pendingInput = ds('pending-input', 'tmux', now - 15 * day);
    pendingInput.pendingRawInput = '/goal';
    const attention = ds('attention', 'tmux', now - 16 * day);
    attention.agentAttention = { kind: 'decision', reason: 'pick one', at: now - day };
    const unknown = ds('unknown', 'tmux', now - 17 * day);
    unknown.session.lastMessageAt = undefined;
    unknown.lastMessageAt = 0;
    unknown.idleSinceAt = undefined;
    unknown.spawnedAt = undefined;

    const activeSessions = new Map<string, any>([
      ['old', old], ['recent', recent], ['working', working], ['notReady', notReady],
      ['pty', pty], ['adopted', adopted], ['locked', locked], ['protected', protectedDispatch],
      ['pendingRepo', pendingRepo], ['queued', queued], ['activationHead', activationHead],
      ['activationTail', activationTail], ['initialStart', initialStart],
      ['pendingInput', pendingInput], ['attention', attention],
      ['unknown', unknown],
    ]);

    const candidates = selectIdleSuspendCandidates(activeSessions, { olderThanMs: 7 * day, now });

    expect(candidates).toHaveLength(2);
    expect(candidates.find(candidate => candidate.sessionId === 'pty')).toMatchObject({ backendType: 'hc' });
    expect(candidates.find(candidate => candidate.sessionId === 'old')).toMatchObject({
      sessionId: 'old',
      larkAppId: 'cli_test',
      title: 'title-old',
      workerPid: 4242,
      backendType: 'tmux',
      processTypes: ['botmux __worker', 'tmux session', 'traex', 'traex-code-mode-host'],
    });
    expect(candidates.find(candidate => candidate.sessionId === 'old')?.backendTarget).toContain('old');
  });

  it('uses the newest safety clock and rejects future timestamps', () => {
    const newlyIdle = ds('newly-idle', 'tmux', now - 9 * day);
    newlyIdle.idleSinceAt = now - day;
    const newlySpawned = ds('newly-spawned', 'tmux', now - 10 * day);
    newlySpawned.spawnedAt = now - 2 * day;
    const future = ds('future', 'tmux', now - 11 * day);
    future.session.lastMessageAt = new Date(now + day).toISOString();

    expect(selectIdleSuspendCandidates(new Map([
      ['newlyIdle', newlyIdle], ['newlySpawned', newlySpawned], ['future', future],
    ]), { olderThanMs: 7 * day, now })).toEqual([]);
  });

  it('covers every resumable backend without depending on a TraeX-specific CLI', () => {
    const entries = (['tmux', 'herdr', 'zellij', 'zmx', 'hc'] as const).map((backend) => {
      const session = ds(`old-${backend}`, backend, now - 8 * day);
      session.session.cliId = 'claude-code';
      session.initConfig.cliId = 'claude-code';
      return [backend, session] as const;
    });

    const candidates = selectIdleSuspendCandidates(new Map(entries), {
      olderThanMs: 7 * day,
      now,
    });

    expect(candidates.map(candidate => candidate.backendType)).toEqual([
      'tmux', 'herdr', 'zellij', 'zmx', 'hc',
    ]);
    expect(candidates.every(candidate => candidate.processTypes.at(-1) === 'claude-code')).toBe(true);
  });

  it('isolates one persistence failure and continues the batch', () => {
    const first = ds('first', 'tmux', now - 9 * day);
    const second = ds('second', 'tmux', now - 8 * day);
    vi.mocked(updateSession).mockImplementationOnce(() => { throw new Error('disk full'); });

    const result = sweepIdleWorkersByAge(new Map([
      ['first', first], ['second', second],
    ]), { olderThanMs: 7 * day, now });

    expect(result.candidates.map(candidate => candidate.sessionId)).toEqual(['first', 'second']);
    expect(result.suspended.map(candidate => candidate.sessionId)).toEqual(['second']);
    expect(result.failures).toEqual([
      { candidate: expect.objectContaining({ sessionId: 'first' }), error: 'suspend_failed' },
    ]);
  });

  it('is idempotent when the same batch is run again', () => {
    const old = ds('old-once', 'tmux', now - 8 * day);
    const sessions = new Map<string, any>([['old', old]]);

    expect(sweepIdleWorkersByAge(sessions, { olderThanMs: 7 * day, now })).toMatchObject({
      suspended: [expect.objectContaining({ sessionId: 'old-once' })],
      failures: [],
    });
    expect(sweepIdleWorkersByAge(sessions, { olderThanMs: 7 * day, now })).toEqual({
      candidates: [],
      suspended: [],
      failures: [],
    });
  });

  it('returns null rather than mutating when the admission gate stays busy', async () => {
    const appId = 'cli_busy';
    const old = ds('old', 'tmux', now - 8 * day);
    const activeSessions = new Map<string, any>([['old', old]]);
    let release!: () => void;
    let started!: () => void;
    const admitted = new Promise<void>(resolve => { started = resolve; });
    const admission = withBotTurnAdmission(appId, async () => {
      started();
      await new Promise<void>(resolve => { release = resolve; });
    });
    await admitted;

    await expect(sweepIdleWorkersByAgeAfterTurnDrain(appId, activeSessions, {
      olderThanMs: 7 * day,
      now,
      mutationAcquireTimeoutMs: 5,
    })).resolves.toBeNull();
    expect(old.worker).not.toBe(null);

    release();
    await admission;
  });

  // Every unsettled-state exclusion must be independently distinguishable:
  // deleting the corresponding OR clause in hasUnsettledIdleSuspendState (or
  // dropping one of the protected-ownership predicates) must make exactly its
  // row select a candidate.
  it.each([
    ['protected: queued todo', (d: any) => { d.session.queued = true; }],
    ['protected: activation head', (d: any) => { d.session.queuedActivationPending = true; }],
    ['protected: activation tail', (d: any) => { d.session.queuedActivationTail = [{ turnId: 't' }]; }],
    ['protected: repository setup', (d: any) => { d.session.pendingRepoSetup = { mode: 'picker' }; }],
    ['protected: initial start', (d: any) => { d.initialStartPending = true; }],
    ['protected: codex app dispatch', (d: any) => {
      d.session.codexAppDispatchLedger = [{ dispatchId: 'd', turnId: 't', state: 'accepted', content: 'x' }];
    }],
    ['pending repo picker', (d: any) => { d.pendingRepo = true; }],
    ['pending repo commit', (d: any) => { d.pendingRepoCommitInFlight = true; }],
    ['worktree creating', (d: any) => { d.worktreeCreating = true; }],
    ['pending raw input', (d: any) => { d.pendingRawInput = '/goal'; }],
    ['pending follow-up input', (d: any) => { d.pendingFollowUpInput = { userPrompt: 'p', cliInput: 'p' }; }],
    ['pending follow-ups', (d: any) => { d.pendingFollowUps = ['queued']; }],
    ['cascade in flight', (d: any) => { d.cascadeInFlight = true; }],
    ['cascade deferred', (d: any) => { d.cascadeDeferred = [{ data: 1, ctx: 2 }]; }],
    ['tui prompt card', (d: any) => { d.tuiPromptCardId = 'om_prompt'; }],
    ['tui prompt options', (d: any) => { d.tuiPromptOptions = [{ text: 'a', selected: false }]; }],
    ['tui prompt processing', (d: any) => { d.tuiPromptProcessing = true; }],
    ['agent attention', (d: any) => { d.agentAttention = { kind: 'decision', reason: 'pick', at: now }; }],
    ['usage limit', (d: any) => { d.usageLimit = { kind: 'rate_limited' }; }],
    ['background tasks still running', (d: any) => { d.backgroundTaskCount = 2; }],
    ['zero-count bounded Monitor hold', (d: any) => { d.lastScreenCotHoldForBackground = true; }],
    ['final output delivery', (d: any) => { d.finalOutputDeliveriesInFlight = new Set([Promise.resolve()]); }],
    ['queued suspend reason', (d: any) => { d.pendingSuspendReason = 'manual_suspend'; }],
    ['queued suspend generation', (d: any) => { d.pendingSuspendGeneration = 0; }],
    ['remote close state', (d: any) => { d.remoteCloseState = { phase: 'preparing', requestId: 'r' }; }],
    ['remote shutdown state', (d: any) => { d.remoteShutdownState = { phase: 'preparing', requestId: 'r' }; }],
    ['queued backlog activation', (d: any) => { d.session.queued = true; }],
    ['queued activation pending', (d: any) => { d.session.queuedActivationPending = true; }],
    ['queued activation tail', (d: any) => { d.session.queuedActivationTail = [{ turnId: 't' }]; }],
    ['initial start pending', (d: any) => { d.initialStartPending = true; }],
    ['pending prompt', (d: any) => { d.pendingPrompt = 'hello'; }],
    ['pending turn id', (d: any) => { d.pendingTurnId = 't'; }],
    ['deferred schedule run', (d: any) => {
      d.session.deferredScheduleRun = { taskId: 'task', turnId: 'turn', routingAnchor: 'a', createdAt: 'x' };
    }],
    ['deferred schedule undelivered', (d: any) => { d.deferredScheduleUndeliveredTurnId = 't'; }],
    ['deferred schedule unconfirmed', (d: any) => { d.deferredScheduleUnconfirmedTurnId = 't'; }],
    ['prompt cache keepalive', (d: any) => { d.promptCacheKeepalive = { pings: 1, idleSinceAt: now }; }],
    ['idle auto compact arm', (d: any) => { d.idleAutoCompactArm = { at: now, busy: false }; }],
    ['idle auto compact warm (enabled)', (d: any) => {
      d.session.idleAutoCompact = { enabled: true };
      d.idleAutoCompactWarmSince = now;
    }],
    ['idle auto compact warm (on by the bot / global default)', (d: any) => {
      syncIdleAutoCompactDefault(d.session, { enabled: true });
      d.idleAutoCompactWarmSince = now;
    }],
    ['accepted input', (d: any) => {
      d.workerGeneration = 0;
      d.acceptedInputTurns = new Map([['t', { workerGeneration: 0, turnId: 't', phase: 'native-submit', at: now }]]);
    }],
  ] as const)('excludes a session with %s', (_label, mutate) => {
    const session = ds('unsettled', 'tmux', now - 8 * day);
    mutate(session);
    expect(selectIdleSuspendCandidates(new Map([['unsettled', session]]), {
      olderThanMs: 7 * day,
      now,
    })).toEqual([]);
  });

  it('does not block on a warm idle-auto-compact clock while the feature is off', () => {
    const session = ds('warm-off', 'tmux', now - 8 * day);
    session.idleAutoCompactWarmSince = now - 60_000;
    expect(selectIdleSuspendCandidates(new Map([['warm-off', session]]), {
      olderThanMs: 7 * day,
      now,
    })).toHaveLength(1);
  });

  it('yields to the event loop once per candidate in the async batch sweep', async () => {
    const first = ds('ay', 'tmux', now - 9 * day);
    const second = ds('by', 'tmux', now - 8 * day);
    const sessions = new Map<string, any>([['ay', first], ['by', second]]);
    const yields: string[] = [];

    const result = await sweepIdleWorkersByAgeAsync(
      sessions,
      { olderThanMs: 7 * day, now },
      () => { yields.push('yield'); return Promise.resolve(); },
    );

    expect(result.suspended.map(c => c.sessionId)).toEqual(['ay', 'by']);
    expect(yields).toHaveLength(2);
  });

  it('re-checks every guard immediately before acting and skips changed candidates', async () => {
    // A is older and suspends first; while its (synchronous) suspend runs, B's
    // worker screen flips to a scheduled turn. B must be re-evaluated and
    // skipped, never suspended, while the batch stays isolated per candidate.
    const a = ds('aaa', 'tmux', now - 9 * day);
    const b = ds('bbb', 'tmux', now - 8 * day);
    const sessions = new Map<string, any>([['aaa', a], ['bbb', b]]);
    __testOnly_setSuspendBackingVerifier((target: any) => {
      if (target.session.sessionId === 'aaa') b.lastScreenStatus = 'working';
      return true;
    });

    const result = await sweepIdleWorkersByAgeAsync(
      sessions,
      { olderThanMs: 7 * day, now },
      () => Promise.resolve(),
    );

    expect(result.suspended.map(c => c.sessionId)).toEqual(['aaa']);
    expect(result.failures).toEqual([
      { candidate: expect.objectContaining({ sessionId: 'bbb' }), error: 'session_changed' },
    ]);
    expect(b.worker).not.toBe(null);
  });

  it.each(['registry replacement', 'new activity', 'new generation', 'queued input'] as const)(
    'leaves a strict idle candidate live when there is %s during the yield',
    async change => {
      const original = ds('old-id', 'tmux', now - 9 * day);
      const replacement = ds('old-id', 'tmux', now - 8 * day);
      const activeSessions = new Map([['route', original]]);
      const result = await sweepIdleWorkersByAgeAsync(activeSessions, { olderThanMs: 7 * day, now }, async () => {
        if (change === 'registry replacement') activeSessions.set('route', replacement);
        if (change === 'new activity') original.lastMessageAt = now;
        if (change === 'new generation') original.workerGeneration = (original.workerGeneration ?? 0) + 1;
        if (change === 'queued input') original.session.queuedActivationPending = true;
      });

      expect(result.suspended).toEqual([]);
      expect(result.failures).toEqual([
        { candidate: expect.objectContaining({ sessionId: 'old-id' }), error: 'session_changed' },
      ]);
      expect(original.worker).not.toBeNull();
      expect(replacement.worker).not.toBeNull();
    },
  );

  it('leaves a strict candidate live when an earlier same-id route becomes live during the yield', async () => {
    const earlier = ds('shared-id', 'tmux', now - 9 * day);
    earlier.worker = null;
    const later = ds('shared-id', 'tmux', now - 8 * day);
    const activeSessions = new Map([['earlier', earlier], ['later', later]]);
    expect(persistentBackendTargetForSession(earlier)).toEqual(persistentBackendTargetForSession(later));

    const result = await sweepIdleWorkersByAgeAsync(activeSessions, { olderThanMs: 7 * day, now }, async () => {
      earlier.worker = ds('new-working-generation', 'tmux', now).worker;
      earlier.workerGeneration = (earlier.workerGeneration ?? 0) + 1;
      earlier.lastScreenStatus = 'working';
    });

    expect(result.suspended).toEqual([]);
    expect(result.failures).toEqual([
      { candidate: expect.objectContaining({ sessionId: 'shared-id' }), error: 'session_changed' },
    ]);
    expect(earlier.worker).not.toBeNull();
    expect(later.worker).not.toBeNull();
  });

  it('uses the same strict guard for the selected-candidate action loop', async () => {
    const a = ds('sel-a', 'tmux', now - 9 * day);
    const b = ds('sel-b', 'tmux', now - 8 * day);
    const sessions = new Map<string, any>([['sel-a', a], ['sel-b', b]]);
    __testOnly_setSuspendBackingVerifier((target: any) => {
      if (target.session.sessionId === 'sel-a') {
        b.session.deferredScheduleRun = {
          taskId: 'task', turnId: 'turn', routingAnchor: 'a', createdAt: 'x',
        };
      }
      return true;
    });

    const result = await suspendSelectedIdleCandidatesAsync(
      sessions,
      undefined,
      { olderThanMs: 7 * day, now, reason: 'idle_spin' },
      () => Promise.resolve(),
    );

    expect(result.suspended.map(c => c.sessionId)).toEqual(['sel-a']);
    expect(result.failures).toEqual([
      { candidate: expect.objectContaining({ sessionId: 'sel-b' }), error: 'session_changed' },
    ]);
    expect(b.worker).not.toBe(null);
  });

  it('does not suspend a strict idle candidate whose backing moved to another socket', async () => {
    const candidate = ds('moved-id', 'tmux', now - 9 * day);
    candidate.session.persistentBackendTarget = { backendType: 'tmux', sessionName: 'pane', socketName: 'old' };
    const activeSessions = new Map([['route', candidate]]);
    const result = await sweepIdleWorkersByAgeAsync(activeSessions, { olderThanMs: 7 * day, now }, async () => {
      candidate.session.persistentBackendTarget = { backendType: 'tmux', sessionName: 'pane', socketName: 'new' };
    });

    expect(result.suspended).toEqual([]);
    expect(result.failures).toEqual([
      { candidate: expect.objectContaining({ sessionId: 'moved-id' }), error: 'session_changed' },
    ]);
    expect(candidate.worker).not.toBeNull();
  });

  it('stops the action loop per-candidate once shouldAbort flips (shutdown fence)', async () => {
    // Candidates are ordered oldest-first: abort-a, then abort-b, then abort-c.
    const a = ds('abort-a', 'tmux', now - 9 * day);
    const b = ds('abort-b', 'tmux', now - 8 * day);
    const c = ds('abort-c', 'tmux', now - 7 * day);
    const sessions = new Map<string, any>([['abort-a', a], ['abort-b', b], ['abort-c', c]]);
    let abortChecks = 0;
    const shouldAbort = () => { abortChecks += 1; return abortChecks > 1; };

    const result = await suspendSelectedIdleCandidatesAsync(
      sessions,
      undefined,
      { olderThanMs: 7 * day, now, reason: 'idle_spin', shouldAbort },
      () => Promise.resolve(),
    );

    // First candidate completes before the flag flips; the remaining two are
    // never touched once shutdown is observed between candidates.
    expect(result.suspended.map(item => item.sessionId)).toEqual(['abort-a']);
    expect(a.worker).toBe(null);
    expect(b.worker).not.toBe(null);
    expect(c.worker).not.toBe(null);
  });
});

describe('sweepIdleWorkers (per-bot count cap)', () => {
  beforeEach(() => {
    __testOnly_resetBotTurnMutationGates();
  });

  it('falls back to the default cap when the bot has no explicit value', () => {
    // DEFAULT_MAX_LIVE_WORKERS + 2 sessions, oldest first by lastMessageAt.
    const n = DEFAULT_MAX_LIVE_WORKERS + 2;
    const entries: [string, any][] = [];
    for (let i = 0; i < n; i++) entries.push([`s${i}`, ds(`s${i}`, 'tmux', now - (n - i) * 60_000)]);
    const activeSessions = new Map<string, any>(entries);

    // No explicit cap → default 30 → suspend the 2 oldest (s0, s1).
    const suspended = sweepIdleWorkers(activeSessions, {});
    expect(suspended.map(s => s.sessionId)).toEqual(['s0', 's1']);
    expect(activeSessions.get('s0').worker).toBe(null);
    expect(activeSessions.get('s2').worker).not.toBe(null);
  });

  it('treats an explicit ≤0 cap as the unlimited escape hatch (never suspends)', () => {
    const make = () => new Map<string, any>([
      ['a', ds('a', 'tmux', now - 90 * 60_000)],
      ['b', ds('b', 'herdr', now - 80 * 60_000)],
      ['c', ds('c', 'zellij', now - 70 * 60_000)],
    ]);
    expect(sweepIdleWorkers(make(), { maxLiveWorkers: 0 })).toEqual([]);
    expect(sweepIdleWorkers(make(), { maxLiveWorkers: -5 })).toEqual([]);
  });

  it('does nothing while live workers are at or under the cap', () => {
    const activeSessions = new Map<string, any>([
      ['a', ds('a', 'tmux', now - 60 * 60_000)],
      ['b', ds('b', 'herdr', now - 50 * 60_000)],
      ['c', ds('c', 'zellij', now - 40 * 60_000)],
      ['d', ds('d', 'tmux', now - 2 * 60_000)],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 4 });

    expect(suspended).toEqual([]);
    expect(activeSessions.get('a').worker).not.toBe(null);
    expect(activeSessions.get('d').worker).not.toBe(null);
  });

  it('falls back to last activity without an idle edge and suspends down to the cap', () => {
    const activeSessions = new Map<string, any>([
      ['a', ds('a', 'tmux', now - 90 * 60_000)],
      ['b', ds('b', 'herdr', now - 80 * 60_000)],
      ['c', ds('c', 'zellij', now - 70 * 60_000)],
      ['d', ds('d', 'tmux', now - 60 * 60_000)],
      ['e', ds('e', 'herdr', now - 50 * 60_000)],
      ['f', ds('f', 'zellij', now - 40 * 60_000)],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 4 });

    expect(suspended.map(s => s.sessionId)).toEqual(['a', 'b']);
    expect(suspended.every(s => s.reason === 'live_worker_cap')).toBe(true);
    expect(activeSessions.get('a').worker).toBe(null);
    expect(activeSessions.get('b').worker).toBe(null);
    expect(activeSessions.get('c').worker).not.toBe(null);
    expect(activeSessions.get('f').worker).not.toBe(null);
  });

  it('prefers an already-idle worker over a long turn that just returned to the prompt', async () => {
    const justFinished = ds('just-finished', 'tmux', now - 20 * 60_000);
    justFinished.idleSinceAt = now - 4_000;
    const alreadyIdle = ds('already-idle', 'tmux', now - 10 * 60_000);
    alreadyIdle.idleSinceAt = now - 8 * 60_000;
    const activeSessions = new Map([['just-finished', justFinished], ['already-idle', alreadyIdle]]);

    expect(await sweepIdleWorkersAsync(activeSessions, { maxLiveWorkers: 1, now })).toEqual([
      { sessionId: 'already-idle', reason: 'live_worker_cap' },
    ]);
    expect(justFinished.worker).not.toBe(null);
  });

  it('skips an idle session with durable Codex App dispatch ownership and suspends the next candidate', () => {
    const owned = ds('a', 'tmux', now - 90 * 60_000);
    owned.session.codexAppDispatchLedger = [
      { dispatchId: 'd-1', turnId: 't-1', state: 'accepted', content: 'owned' },
    ];
    const activeSessions = new Map<string, any>([
      ['a', owned],
      ['b', ds('b', 'tmux', now - 80 * 60_000)],
      ['c', ds('c', 'tmux', now - 70 * 60_000)],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 2 });

    expect(suspended.map(entry => entry.sessionId)).toEqual(['b']);
    expect(activeSessions.get('a').worker).not.toBe(null);
    expect(activeSessions.get('b').worker).toBe(null);
  });

  it('is purely count-based: suspends a recently-active session with NO idle-time threshold', () => {
    // Both sessions are only a couple minutes idle. The old budget had a 30-min
    // idle gate that would have suspended nothing here; the new policy caps by
    // count alone, so the single oldest session is suspended down to the cap.
    const activeSessions = new Map<string, any>([
      ['a', ds('a', 'tmux', now - 2 * 60_000)],
      ['b', ds('b', 'herdr', now - 1 * 60_000)],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 1 });

    expect(suspended.map(s => s.sessionId)).toEqual(['a']);
    expect(activeSessions.get('a').worker).toBe(null);
    expect(activeSessions.get('b').worker).not.toBe(null);
  });

  it('never suspends pty (non-resumable) workers', () => {
    const activeSessions = new Map<string, any>([
      ['a', ds('a', 'pty', now - 60 * 60_000)],
      ['b', ds('b', 'pty', now - 60 * 60_000)],
      ['c', ds('c', 'pty', now - 60 * 60_000)],
      ['d', ds('d', 'tmux', now - 60 * 60_000)],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 1 });

    // Cap 1, 4 live → wants to drop 3, but only the single tmux session is
    // resumable, so only 'd' can be suspended.
    expect(suspended.map(s => s.sessionId)).toEqual(['d']);
    expect(activeSessions.get('a').worker).not.toBe(null);
    expect(activeSessions.get('c').worker).not.toBe(null);
  });

  it('never suspends a session that is mid-turn (lastScreenStatus !== idle)', () => {
    const activeSessions = new Map<string, any>([
      ['a', { ...ds('a', 'tmux', now - 90 * 60_000), lastScreenStatus: 'working' }],
      ['b', { ...ds('b', 'herdr', now - 80 * 60_000), lastScreenStatus: 'analyzing' }],
      ['c', { ...ds('c', 'zellij', now - 70 * 60_000), lastScreenStatus: 'limited' }],
      ['d', { ...ds('d', 'tmux', now - 60 * 60_000), lastScreenStatus: undefined }],
      ['e', ds('e', 'herdr', now - 50 * 60_000)],
      ['f', ds('f', 'zellij', now - 40 * 60_000)],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 4 });

    // a–d are busy → only the two idle ones (e, f) are eligible.
    expect(suspended.map(s => s.sessionId)).toEqual(['e', 'f']);
    expect(activeSessions.get('a').worker).not.toBe(null);
    expect(activeSessions.get('d').worker).not.toBe(null);
  });

  it('never suspends an idle session whose background tasks are still running (cap, TTL and admission rescue)', () => {
    // 'waiting' ended its turn but its CI monitor still runs (the card shows
    // 「后台子任务运行中（1）」): killing the CLI would kill the monitor.
    const make = () => new Map<string, any>([
      ['waiting', { ...ds('waiting', 'tmux', now - 90 * 60_000), backgroundTaskCount: 1, idleSinceAt: now - 90 * 60_000 }],
      ['idle', { ...ds('idle', 'tmux', now - 80 * 60_000), idleSinceAt: now - 80 * 60_000 }],
      ['recent', ds('recent', 'tmux', now - 10 * 60_000)],
    ]);

    let activeSessions = make();
    expect(sweepIdleWorkers(activeSessions, { maxLiveWorkers: 1 }).map(s => s.sessionId)).toEqual(['idle', 'recent']);
    expect(activeSessions.get('waiting').worker).not.toBe(null);

    activeSessions = make();
    expect(sweepIdleWorkers(activeSessions, { maxLiveWorkers: 0, idleTtlMs: 30 * 60_000, now })
      .map(s => s.sessionId)).toEqual(['idle']);

    activeSessions = make();
    expect(reclaimIdleWorkersForAdmission(activeSessions, { maxSuspend: 4 }).map(s => s.sessionId)).toEqual(['idle', 'recent']);

    // Once the task stops (the next screen_update carries no count), it is an
    // ordinary idle candidate again.
    activeSessions = make();
    activeSessions.get('waiting').backgroundTaskCount = undefined;
    expect(sweepIdleWorkers(activeSessions, { maxLiveWorkers: 2 }).map(s => s.sessionId)).toEqual(['waiting']);
  });

  it('never suspends adopt sessions even when oldest and over cap', () => {
    // 'a' (runtime mirror) and 'b' (persisted marker) are the oldest, but are
    // adopt sessions → skipped; the sweeper falls through to the oldest normal
    // sessions ('c', 'd').
    const adoptRuntime = { ...ds('a', 'tmux', now - 90 * 60_000), adoptedFrom: { tmuxTarget: 'user:0.1' } };
    const adoptPersisted = ds('b', 'herdr', now - 80 * 60_000);
    adoptPersisted.session.adoptedFrom = { herdrTarget: 'user-herdr' };
    const activeSessions = new Map<string, any>([
      ['a', adoptRuntime],
      ['b', adoptPersisted],
      ['c', ds('c', 'zellij', now - 70 * 60_000)],
      ['d', ds('d', 'tmux', now - 60 * 60_000)],
      ['e', ds('e', 'herdr', now - 50 * 60_000)],
      ['f', ds('f', 'zellij', now - 40 * 60_000)],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 4 });

    expect(suspended.map(s => s.sessionId)).toEqual(['c', 'd']);
    expect(activeSessions.get('a').worker).not.toBe(null);
    expect(activeSessions.get('b').worker).not.toBe(null);
  });

  it('does not suspend an adopt session even if it is the only over-cap candidate', () => {
    const adopt = { ...ds('a', 'tmux', now - 90 * 60_000), adoptedFrom: { tmuxTarget: 'user:0.1' } };
    const activeSessions = new Map<string, any>([
      ['a', adopt],
      ['b', ds('b', 'pty', now - 2 * 60_000)], // pty → also never suspendable
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 1 });

    expect(suspended).toEqual([]);
    expect(activeSessions.get('a').worker).not.toBe(null);
  });

  it('waits for pre-accept inbound turns before choosing an idle cap victim', async () => {
    const appId = 'cli_a';
    const a = ds('a', 'tmux', now - 90 * 60_000);
    const b = ds('b', 'tmux', now - 10 * 60_000);
    const activeSessions = new Map<string, any>([['a', a], ['b', b]]);
    let releaseAdmission!: () => void;
    const pausedBeforeAccept = new Promise<void>(resolve => { releaseAdmission = resolve; });
    let admissionStarted!: () => void;
    const started = new Promise<void>(resolve => { admissionStarted = resolve; });

    // Session A has entered the existing-owner message path but is still
    // waiting on sender/reaction work, so its old screen snapshot says idle and
    // its durable dispatch ledger is not populated yet.
    const inboundA = withBotTurnAdmission(appId, async () => {
      admissionStarted();
      await pausedBeforeAccept;
      // Durable acceptance occurs before the admission is released.
      a.session.codexAppDispatchLedger = [
        { dispatchId: 'd-a', turnId: 't-a', state: 'accepted', content: 'message-a' },
      ];
    });
    await started;

    // Spawning B puts the bot over cap.  The cap sweep must drain A's
    // admission rather than synchronously suspending A from its stale snapshot.
    const sweep = sweepIdleWorkersAfterTurnDrain(appId, activeSessions, { maxLiveWorkers: 1 });
    await Promise.resolve();
    expect(a.worker).not.toBe(null);

    releaseAdmission();
    await inboundA;
    const suspended = await sweep;

    expect(suspended.map(entry => entry.sessionId)).toEqual(['b']);
    expect(a.worker).not.toBe(null);
    expect(b.worker).toBe(null);
  });

  it('queues a Codex App cap sweep behind a same-admission mutation and preserves its durable owner', async () => {
    const appId = 'cli_same_admission';
    const owned = ds('owned', 'tmux', now - 90 * 60_000);
    owned.session.codexAppDispatchLedger = [
      { dispatchId: 'd-owned', turnId: 't-owned', state: 'accepted', content: 'owned' },
    ];
    const next = ds('next', 'tmux', now - 80 * 60_000);
    const newest = ds('newest', 'tmux', now - 10 * 60_000);
    const activeSessions = new Map<string, any>([
      ['owned', owned],
      ['next', next],
      ['newest', newest],
    ]);
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
    let firstStarted!: () => void;
    const started = new Promise<void>(resolve => { firstStarted = resolve; });

    const admitted = withBotTurnAdmission(appId, async () => {
      const firstMutation = withBotTurnMutation(appId, async () => {
        firstStarted();
        await holdFirst;
      });
      const sweep = sweepIdleWorkersAfterTurnDrain(appId, activeSessions, {
        maxLiveWorkers: 2,
        mutationAcquireTimeoutMs: 1_000,
      });
      const [, suspended] = await Promise.all([firstMutation, sweep]);
      return suspended;
    });

    await started;
    await Promise.resolve();
    const stayedLiveWhileQueued = next.worker !== null;
    releaseFirst();
    expect(stayedLiveWhileQueued).toBe(true);

    await expect(admitted).resolves.toEqual([
      { sessionId: 'next', reason: 'live_worker_cap' },
    ]);
    expect(owned.worker).not.toBe(null);
    expect(next.worker).toBe(null);
  });

  it('skips a sweep after a bounded wait instead of freezing the bot mutation gate', async () => {
    const appId = 'cli_wedged';
    const activeSessions = new Map<string, any>([
      ['a', ds('a', 'tmux', now - 90 * 60_000)],
      ['b', ds('b', 'tmux', now - 10 * 60_000)],
    ]);
    let releaseAdmission!: () => void;
    let admissionStarted!: () => void;
    const started = new Promise<void>(resolve => { admissionStarted = resolve; });
    const admission = withBotTurnAdmission(appId, async () => {
      admissionStarted();
      await new Promise<void>(resolve => { releaseAdmission = resolve; });
    });
    await started;

    await expect(sweepIdleWorkersAfterTurnDrain(appId, activeSessions, {
      maxLiveWorkers: 1,
      mutationAcquireTimeoutMs: 5,
    })).resolves.toEqual([]);
    expect(activeSessions.get('a').worker).not.toBe(null);

    releaseAdmission();
    await admission;
    await expect(withBotTurnAdmission(appId, async () => 'open')).resolves.toBe('open');
  });
});

describe('live-worker cap for rate-limited Codex HTTP sessions', () => {
  let dataDir: string;
  let previousDataDir: string;
  const failedAt = now - 60 * 60_000;
  const turnId = 'trg_limited';

  beforeEach(() => {
    __testOnly_resetBotTurnMutationGates();
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-limited-cap-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
  });
  afterEach(() => {
    config.session.dataDir = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  function limited(sessionId = 'limited', backendType = 'tmux') {
    const session = ds(sessionId, backendType, failedAt - 1_000);
    session.chatId = session.session.chatId = `http_async_${sessionId}`;
    session.session.cliId = session.initConfig.cliId = 'codex';
    session.session.cliSessionId = 'native-session';
    session.session.lastCliInputTurnId = turnId;
    session.lastScreenStatus = 'limited';
    session.usageLimit = {
      ...structuredCodexLimitState('429 Too Many Requests', 'rate', new Date(failedAt)),
      retryReady: true,
    };
    return session;
  }

  function finishFailure(session: ReturnType<typeof limited>) {
    recordTerminalFailureStrict(session.session.sessionId, turnId, failedAt, session.larkAppId, CODEX_RATE_LIMIT_ERROR_CODE);
  }

  function sweep(sessions: ReturnType<typeof limited>[], time = now) {
    return sweepIdleWorkersAfterTurnDrain('cli_test',
      new Map(sessions.map(session => [session.session.sessionId, session])),
      { maxLiveWorkers: 1, now: time });
  }

  function bindWorkerContract(target: ReturnType<typeof limited>) {
    const controller = controllerForSession(target, true)!;
    const bootstrap = controller.bindWorker(1);
    target.initConfig.sessionContract = bootstrap;
    controller.bindRuntime('native', bootstrap.worker, {
      backend: 'tmux', physicalId: '1234:5', nativeSessionId: 'native-session', proof: 'process_start',
    });
    controller.store.apply(controller.ref, { type: 'worker_online', worker: bootstrap.worker });
    return controller;
  }

  it('suspends oldest settled 429 sessions, retaining the conversation and its failed result', async () => {
    const old = limited('old');
    const second = limited('second');
    second.lastMessageAt += 500;
    second.session.lastMessageAt = new Date(second.lastMessageAt).toISOString();
    const recent = ds('recent', 'tmux', now - 1_000);
    finishFailure(old);
    finishFailure(second);
    // A retry-ready presentation write may fail while the trigger terminal
    // is already durable.
    old.usageLimitPersistPending = true;

    await expect(sweep([recent, old, second])).resolves.toEqual([
      { sessionId: 'old', reason: 'live_worker_cap' },
      { sessionId: 'second', reason: 'live_worker_cap' },
    ]);
    expect(old.worker).toBeNull();
    expect(old.session).toMatchObject({ status: 'active', suspendedColdResume: true, cliSessionId: 'native-session' });
    expect(lookupStrict('old', turnId)?.result).toMatchObject({
      status: 'failed', terminalErrorCode: CODEX_RATE_LIMIT_ERROR_CODE,
    });
    expect(recent.worker).not.toBeNull();
  });

  it('waits for the retry window and a durable terminal, even when memory reports failure', async () => {
    const target = limited();
    const recent = { ...ds('recent', 'tmux', now - 1_000), lastScreenStatus: 'working' };
    target.latestAsyncTriggerId = turnId;
    target.asyncTriggerResults = new Map([[turnId, { status: 'failed', createdAt: target.lastMessageAt }]]);
    recordPending('limited', turnId, target.lastMessageAt, target.larkAppId);

    await expect(sweep([target, recent])).resolves.toEqual([]);
    finishFailure(target);
    await expect(sweep([target, recent], target.usageLimit.retryAtMs - 1)).resolves.toEqual([]);
    target.usageLimit.retryReady = false;
    await expect(sweep([target, recent], target.usageLimit.retryAtMs)).resolves.toEqual([]);
    expect(target.worker).not.toBeNull();
    target.usageLimit.retryReady = true;
    await expect(sweep([target, recent], target.usageLimit.retryAtMs)).resolves.toEqual([
      { sessionId: 'limited', reason: 'live_worker_cap' },
    ]);
  });

  it('rechecks a candidate after yielding when a new or older pending trigger can still own work', async () => {
    const target = limited();
    const recent = { ...ds('recent', 'tmux', now - 1_000), lastScreenStatus: 'working' };
    const sessions = new Map([['limited', target], ['recent', recent]]);
    const predecessor = 'trg_predecessor';
    recordPending('limited', predecessor, target.lastMessageAt, target.larkAppId);
    recordPending('limited', turnId, target.lastMessageAt, target.larkAppId);
    finishFailure(target);
    await expect(sweep([target, recent])).resolves.toEqual([]);
    recordTerminalFailureStrict('limited', predecessor, failedAt, target.larkAppId, CODEX_RATE_LIMIT_ERROR_CODE);

    const newer = 'trg_newer';
    await expect(sweepIdleWorkersAsync(sessions, { maxLiveWorkers: 1, now }, async () => {
      recordPending('limited', newer, now, target.larkAppId);
    })).resolves.toEqual([]);
    expect(target.worker).not.toBeNull();
    expect(lookupStrict('limited', newer)?.result.status).toBe('pending');
  });

  it.each(['session lock', 'raised cap', 'terminal viewer', 'local write failure'] as const)('settles primary suspend across a %s', async intervention => {
    const appId = `cli_limited_primary_${intervention.replaceAll(' ', '_')}`;
    const target = limited();
    target.larkAppId = target.session.larkAppId = appId;
    target.session.scope = 'chat';
    const recent = { ...ds('recent', 'tmux', now - 1_000), lastScreenStatus: 'working' };
    const sessions = new Map([['limited', target], ['recent', recent]]);
    finishFailure(target);

    let row: { value: unknown } = { value: { type: 'botmux.session.primary', session: { ...target.session } } };
    let pauseNextWrite: (() => Promise<void>) | undefined;
    registerSessionContractPrimary(appId, {
      async writeExactFromCurrent(_key: string, write: (current: unknown) => unknown) {
        const pause = pauseNextWrite;
        pauseNextWrite = undefined;
        await pause?.();
        row = { value: write(row) };
        return { kind: 'written' };
      },
    } as never, vi.fn());
    const controller = bindWorkerContract(target);
    try {
      await controller.flushPrimary();

      let releaseWrite!: () => void;
      const entered = new Promise<void>(resolve => {
        pauseNextWrite = () => new Promise<void>(release => { releaseWrite = release; resolve(); });
      });
      let cap = 1;
      const opts = { get maxLiveWorkers() { return cap; }, now };
      const pending = sweepIdleWorkersAfterTurnDrain(appId, sessions, opts);
      await entered;
      if (intervention === 'session lock') target.session.locked = true;
      if (intervention === 'raised cap') cap = 2;
      if (intervention === 'terminal viewer') recordTerminalViewerPresence(target.worker, true);
      if (intervention === 'local write failure') {
        vi.mocked(updateSessionPid).mockImplementationOnce(() => { throw new Error('injected disk write failure'); });
      }
      releaseWrite();
      await expect(pending).resolves.toEqual([]);
      if (intervention === 'local write failure') {
        expect(target.worker).toBeNull();
        expect(controller.store.read(controller.ref)?.lifecycle).toBe('suspended');
        expect(row.value).toMatchObject({
          session: { sessionRuntimeContract: { session: { lifecycle: 'suspended' } } },
        });
        return;
      }
      expect(target.worker).not.toBeNull();
      expect(controller.store.read(controller.ref)?.lifecycle).toBe('active');

      target.session.locked = false;
      if (intervention === 'terminal viewer') recordTerminalViewerPresence(target.worker, false);
      cap = 1;
      __testOnly_setSuspendBackingVerifier(() => false);
      await expect(sweepIdleWorkersAfterTurnDrain(appId, sessions, opts)).resolves.toEqual([]);
      expect(target.worker).not.toBeNull();
      expect(controller.operation()?.phase).toBe('uncertain');

      __testOnly_setSuspendBackingVerifier(() => true);
      cap = 2;
      await expect(sweepIdleWorkersAfterTurnDrain(appId, sessions, opts)).resolves.toEqual([
        { sessionId: 'limited', reason: 'live_worker_cap' },
      ]);
      expect(target.worker).toBeNull();
      expect(controller.store.read(controller.ref)?.lifecycle).toBe('suspended');
    } finally {
      controller.store.close();
    }
  });

  it('releases bot admissions when a primary suspend checkpoint stalls', async () => {
    // Real timers: the sweep's bounded effect wait is a 1s setTimeout, and
    // vitest fake-timer advancement does not flush the promise/gate chain the
    // same way under Bun's runner. A bounded poll keeps this deterministic on
    // both Node/vitest and Bun while still proving the gate is released.
    const appId = 'cli_limited_primary_stalled';
    const target = limited();
    target.larkAppId = appId;
    const recent = { ...ds('recent', 'tmux', now - 1_000), lastScreenStatus: 'working' };
    const sessions = new Map([['limited', target], ['recent', recent]]);
    finishFailure(target);
    registerSessionContractPrimary(appId, {} as never, vi.fn());
    const controller = bindWorkerContract(target);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary')
      .mockImplementationOnce(() => { entered.resolve(); return release.promise; })
      .mockImplementationOnce(async () => { settled.resolve(); });
    const pending = sweepIdleWorkersAfterTurnDrain(appId, sessions, { maxLiveWorkers: 1, now });
    try {
      await entered.promise;
      const operationId = controller.operation()?.operationId;
      const onAdmitted = vi.fn();
      const admission = withBotTurnAdmission(appId, onAdmitted);
      // Wait for the 1s effect timeout to return the sweep and release the
      // bot-turn mutation gate so the queued admission runs.
      const deadline = Date.now() + 8_000;
      while (onAdmitted.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(onAdmitted).toHaveBeenCalledTimes(1);
      await expect(pending).resolves.toEqual([]);
      await admission;

      release.resolve();
      await settled.promise;
      expect(controller.operation(operationId)?.phase).toBe('failed_before_effect');
      expect(target.worker).not.toBeNull();
    } finally {
      release.resolve();
      await pending;
      flush.mockRestore();
      controller.store.close();
    }
  }, 20_000);

  it('retries its own unverified local teardown using the original control operation', async () => {
    const target = limited();
    const recent = { ...ds('recent', 'tmux', now - 1_000), lastScreenStatus: 'working' };
    finishFailure(target);
    const controller = bindWorkerContract(target);
    try {
      __testOnly_setSuspendBackingVerifier(() => false);
      await expect(sweep([target, recent])).resolves.toEqual([]);
      const operation = controller.operation();
      expect(operation?.phase).toBe('uncertain');
      expect(target.worker).not.toBeNull();

      __testOnly_setSuspendBackingVerifier(() => true);
      await expect(sweep([target, recent])).resolves.toEqual([
        { sessionId: 'limited', reason: 'live_worker_cap' },
      ]);
      expect(controller.operation(operation?.operationId)?.phase).toBe('confirmed');
      expect(target.worker).toBeNull();
    } finally {
      controller.store.close();
    }
  });

  it.each([
    ['background task', (session: any) => { session.backgroundTaskCount = 1; }],
    ['zero-count Monitor hold', (session: any) => { session.lastScreenCotHoldForBackground = true; }],
    ['in-flight reply', (session: any) => { session.finalOutputDeliveriesInFlight = new Set([Promise.resolve()]); }],
    ['accepted input', (session: any) => { session.acceptedInputOverflow = true; }],
    ['queued input', (session: any) => { session.pendingRawInput = 'next prompt'; }],
    ['authorization continuation', (session: any) => { session.authorizationContinuationUntil = now + 1_000; }],
    ['newer terminal input', (session: any) => { session.lastDirectTerminalInputAt = failedAt + 1; }],
    ['mismatched failed turn', (session: any) => { session.lastCliInputTurnId = 'newer-cli-turn'; }],
    ['adopted runtime', (session: any) => { session.initConfig.adoptMode = true; }],
    ['another CLI', (session: any) => { session.initConfig.cliId = 'claude-code'; }],
    ['non-suspendable runtime', (session: any) => { session.initConfig.backendType = 'riff'; }],
    ['chat session', (session: any) => { session.chatId = session.session.chatId = 'oc_chat'; }],
    ['account quota', (session: any) => { session.usageLimit.kind = 'usage'; }],
  ])('retains a limited worker with %s', async (_reason, change) => {
    const target = limited();
    const recent = { ...ds('recent', 'tmux', now - 1_000), lastScreenStatus: 'working' };
    finishFailure(target);
    change(target);

    await expect(sweep([target, recent])).resolves.toEqual([]);
    expect(target.worker).not.toBeNull();
  });

  it('keeps settled limited workers at the cap even if a stale idle timestamp expired', async () => {
    const target = limited();
    target.idleSinceAt = failedAt;
    finishFailure(target);
    const sessions = new Map([['limited', target]]);
    const opts = { maxLiveWorkers: 1, idleTtlMs: 60_000, now };

    expect(sweepIdleWorkers(sessions, opts)).toEqual([]);
    await expect(sweepIdleWorkersAfterTurnDrain('cli_test', sessions, opts)).resolves.toEqual([]);
    expect(reclaimIdleWorkersForAdmission(sessions)).toEqual([]);
    expect(target.worker).not.toBeNull();

    const idle = ds('idle', 'tmux', failedAt + 60_000);
    idle.idleSinceAt = idle.lastMessageAt;
    sessions.set('idle', idle);
    await expect(sweepIdleWorkersAfterTurnDrain('cli_test', sessions, opts)).resolves.toEqual([
      { sessionId: 'limited', reason: 'live_worker_cap' },
      { sessionId: 'idle', reason: 'idle_ttl' },
    ]);
  });

  it('joins an in-flight primary suspend instead of re-entering teardown on a later sweep', async () => {
    // Regression: the first sweep reaches `uncertain` and its final primary
    // checkpoint stalls. The 1s sweep timeout returns while the chain is still
    // in flight; a second sweep must join that chain, not call suspendWorker
    // again and tear the worker down inline (which let the stuck chain's
    // captured snapshot overwrite the newer confirmed contract).
    const appId = 'cli_limited_reentry';
    const target = limited();
    target.larkAppId = target.session.larkAppId = appId;
    const recent = { ...ds('recent', 'tmux', now - 1_000), lastScreenStatus: 'working' };
    const sessions = new Map([['limited', target], ['recent', recent]]);
    finishFailure(target);
    registerSessionContractPrimary(appId, {} as never, vi.fn());
    const controller = bindWorkerContract(target);
    const releaseFinal = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary').mockImplementation(async () => {});
    flush.mockImplementationOnce(async () => {}).mockImplementationOnce(() => releaseFinal.promise);
    try {
      __testOnly_setSuspendBackingVerifier(() => false);
      await expect(sweepIdleWorkersAfterTurnDrain(appId, sessions, { maxLiveWorkers: 1, now })).resolves.toEqual([]);
      expect(target.worker).not.toBeNull();
      expect(controller.operation()?.phase).toBe('uncertain');

      __testOnly_setSuspendBackingVerifier(() => true);
      await expect(sweepIdleWorkersAfterTurnDrain(appId, sessions, { maxLiveWorkers: 1, now })).resolves.toEqual([]);
      // The second sweep joined the stuck chain; it must not have torn down.
      expect(target.worker).not.toBeNull();
      expect(controller.operation()?.phase).toBe('uncertain');

      releaseFinal.resolve();
      await new Promise(resolve => setTimeout(resolve, 30));
    } finally {
      releaseFinal.resolve();
      __testOnly_setSuspendBackingVerifier();
      controller.store.close();
    }
  }, 20_000);

  it('revokes an uncertain claim retry when maxLiveWorkers becomes 0 without faking failure', async () => {
    const appId = 'cli_limited_cap_zero';
    const target = limited();
    target.larkAppId = target.session.larkAppId = appId;
    const recent = { ...ds('recent', 'tmux', now - 1_000), lastScreenStatus: 'working' };
    const sessions = new Map([['limited', target], ['recent', recent]]);
    finishFailure(target);
    registerSessionContractPrimary(appId, {} as never, vi.fn());
    const controller = bindWorkerContract(target);
    vi.spyOn(controller, 'flushPrimary').mockResolvedValue(undefined);
    try {
      __testOnly_setSuspendBackingVerifier(() => false);
      await expect(sweepIdleWorkersAfterTurnDrain(appId, sessions, { maxLiveWorkers: 1, now })).resolves.toEqual([]);
      // Wait for the primary chain to settle at `uncertain` (the sweep returns on
      // the settled result well before its timeout).
      await vi.waitFor(() => expect(controller.operation()?.phase).toBe('uncertain'));
      expect(target.worker).not.toBeNull();

      __testOnly_setSuspendBackingVerifier(() => true);
      // cap=0 is the documented never-count-suspend escape hatch: the async
      // sweep and the sync selector must both decline the pending retry.
      await expect(sweepIdleWorkersAfterTurnDrain(appId, sessions, { maxLiveWorkers: 0, now })).resolves.toEqual([]);
      expect(sweepIdleWorkers(sessions, { maxLiveWorkers: 0, now })).toEqual([]);
      expect(target.worker).not.toBeNull();
      // The effect is undetermined (backing was not proven); keep `uncertain`,
      // never fabricate failed_before_effect.
      expect(controller.operation()?.phase).toBe('uncertain');
    } finally {
      __testOnly_setSuspendBackingVerifier();
      controller.store.close();
    }
  });
});

describe('sweepIdleWorkers (per-bot idle TTL)', () => {
  beforeEach(() => {
    __testOnly_resetBotTurnMutationGates();
  });

  const ttlMs = 30 * 60_000;

  it('suspends an idle session past the TTL with reason idle_ttl even under the cap', () => {
    const activeSessions = new Map<string, any>([
      ['a', { ...ds('a', 'tmux', now - 60 * 60_000), idleSinceAt: now - 31 * 60_000 }],
      ['b', { ...ds('b', 'herdr', now - 10 * 60_000), idleSinceAt: now - 5 * 60_000 }],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 30, idleTtlMs: ttlMs, now });

    expect(suspended).toEqual([{ sessionId: 'a', reason: 'idle_ttl' }]);
    expect(activeSessions.get('a').worker).toBe(null);
    expect(activeSessions.get('b').worker).not.toBe(null);
  });

  it('does not suspend when the TTL is not reached yet (boundary inclusive)', () => {
    const activeSessions = new Map<string, any>([
      // stamp exactly at now-ttl → idleSinceAt+ttl === now → due (inclusive).
      ['due', { ...ds('due', 'tmux', now - 60 * 60_000), idleSinceAt: now - ttlMs }],
      // 1ms short of the boundary → stays live.
      ['soon', { ...ds('soon', 'herdr', now - 60 * 60_000), idleSinceAt: now - ttlMs + 1 }],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { idleTtlMs: ttlMs, now });

    expect(suspended.map(s => s.sessionId)).toEqual(['due']);
    expect(activeSessions.get('soon').worker).not.toBe(null);
  });

  it('does not TTL-suspend a session without an idleSinceAt stamp', () => {
    const activeSessions = new Map<string, any>([
      // lastScreenStatus idle but no stamp (e.g. restored after daemon restart).
      ['a', ds('a', 'tmux', now - 24 * 60 * 60_000)],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { idleTtlMs: ttlMs, now });

    expect(suspended).toEqual([]);
    expect(activeSessions.get('a').worker).not.toBe(null);
  });

  it('does not TTL-suspend busy / adopt / non-resumable sessions even when stamp is old', () => {
    const adopt = { ...ds('adopt', 'tmux', now - 24 * 60 * 60_000), idleSinceAt: now - 60 * 60_000, adoptedFrom: { x: 1 } };
    const activeSessions = new Map<string, any>([
      ['busy', { ...ds('busy', 'tmux', now - 24 * 60 * 60_000), lastScreenStatus: 'working', idleSinceAt: now - 60 * 60_000 }],
      ['pty', { ...ds('pty', 'pty', now - 24 * 60 * 60_000), idleSinceAt: now - 60 * 60_000 }],
      ['riff', { ...ds('riff', 'riff', now - 24 * 60 * 60_000), idleSinceAt: now - 60 * 60_000 }],
      ['adopt', adopt],
      ['ok', { ...ds('ok', 'zellij', now - 24 * 60 * 60_000), idleSinceAt: now - 31 * 60_000 }],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { idleTtlMs: ttlMs, now });

    expect(suspended.map(s => s.sessionId)).toEqual(['ok']);
    for (const id of ['busy', 'pty', 'riff', 'adopt']) {
      expect(activeSessions.get(id).worker).not.toBe(null);
    }
  });

  it('still applies the TTL when maxLiveWorkers is the ≤0 unlimited escape hatch', () => {
    const activeSessions = new Map<string, any>([
      ['a', { ...ds('a', 'tmux', now - 100 * 60_000), idleSinceAt: now - 31 * 60_000 }],
      ['b', { ...ds('b', 'herdr', now - 50 * 60_000), idleSinceAt: now - 5 * 60_000 }],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 0, idleTtlMs: ttlMs, now });

    expect(suspended).toEqual([{ sessionId: 'a', reason: 'idle_ttl' }]);
    expect(activeSessions.get('b').worker).not.toBe(null);
  });

  it('takes the UNION of cap victims and TTL victims in one LRU-ordered pass', () => {
    // Five live, cap=3 → two over cap. TTL additionally expires 'ttlNew',
    // which is NOT one of the two oldest: union must suspend 3 sessions and
    // label each with its own reason.
    const activeSessions = new Map<string, any>([
      ['old1', { ...ds('old1', 'tmux', now - 100 * 60_000), idleSinceAt: now - 5 * 60_000 }],
      ['old2', { ...ds('old2', 'herdr', now - 90 * 60_000), idleSinceAt: now - 5 * 60_000 }],
      ['mid', { ...ds('mid', 'zellij', now - 80 * 60_000), idleSinceAt: now - 5 * 60_000 }],
      ['ttlNew', { ...ds('ttlNew', 'tmux', now - 4 * 60_000), idleSinceAt: now - 45 * 60_000 }],
      ['new', { ...ds('new', 'zmx', now - 5 * 60_000), idleSinceAt: now - 2 * 60_000 }],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 3, idleTtlMs: ttlMs, now });

    expect(suspended).toEqual([
      { sessionId: 'old1', reason: 'live_worker_cap' },
      { sessionId: 'old2', reason: 'live_worker_cap' },
      { sessionId: 'ttlNew', reason: 'idle_ttl' },
    ]);
    expect(activeSessions.get('mid').worker).not.toBe(null);
    expect(activeSessions.get('new').worker).not.toBe(null);
  });

  it('does not double-count a TTL victim that already brings the bot to the cap', () => {
    // Two live, cap=1 → one over cap. The OLDEST is itself TTL-due: it must be
    // suspended exactly once as idle_ttl, and the still-under-TTL second session
    // must NOT be cap-suspended (the TTL suspension already reached the cap).
    const activeSessions = new Map<string, any>([
      ['old', { ...ds('old', 'tmux', now - 100 * 60_000), idleSinceAt: now - 40 * 60_000 }],
      ['young', { ...ds('young', 'herdr', now - 50 * 60_000), idleSinceAt: now - 5 * 60_000 }],
    ]);

    const suspended = sweepIdleWorkers(activeSessions, { maxLiveWorkers: 1, idleTtlMs: ttlMs, now });

    expect(suspended).toEqual([{ sessionId: 'old', reason: 'idle_ttl' }]);
    expect(activeSessions.get('young').worker).not.toBe(null);
  });

  it('does nothing when TTL is configured but nobody is due (also under cap)', () => {
    const activeSessions = new Map<string, any>([
      ['a', { ...ds('a', 'tmux', now - 60 * 60_000), idleSinceAt: now - 5 * 60_000 }],
      ['b', { ...ds('b', 'herdr', now - 40 * 60_000), idleSinceAt: now - 3 * 60_000 }],
    ]);

    expect(sweepIdleWorkers(activeSessions, { idleTtlMs: ttlMs, now })).toEqual([]);
  });
});

describe('automatic idle worker async variants', () => {
  beforeEach(() => {
    __testOnly_resetBotTurnMutationGates();
  });

  it('yields before each cap candidate and re-reads every candidate before suspending', async () => {
    const a = ds('async-a', 'tmux', now - 90 * 60_000);
    const b = ds('async-b', 'tmux', now - 80 * 60_000);
    const c = ds('async-c', 'tmux', now - 70 * 60_000);
    const activeSessions = new Map<string, any>([['a', a], ['b', b], ['c', c]]);
    let yields = 0;

    const suspended = await sweepIdleWorkersAsync(
      activeSessions,
      { maxLiveWorkers: 1 },
      () => {
        yields++;
        if (yields === 2) b.lastScreenStatus = 'working';
        return Promise.resolve();
      },
    );

    expect(yields).toBe(3);
    expect(suspended).toEqual([
      { sessionId: 'async-a', reason: 'live_worker_cap' },
      { sessionId: 'async-c', reason: 'live_worker_cap' },
    ]);
    expect(b.worker).not.toBe(null);
  });

  it('does not transfer an old candidate to a replacement generation with the same session id', async () => {
    const old = { ...ds('same-id', 'tmux', now - 90 * 60_000), idleSinceAt: now - 40 * 60_000 };
    const recent = ds('recent', 'tmux', now - 2 * 60_000);
    const activeSessions = new Map<string, any>([['same', old], ['recent', recent]]);
    const replacement = { ...ds('same-id', 'tmux', now - 1 * 60_000), idleSinceAt: now - 40 * 60_000 };
    let yielded = false;

    const suspended = await sweepIdleWorkersAsync(
      activeSessions,
      { idleTtlMs: 30 * 60_000, now },
      () => {
        if (!yielded) activeSessions.set('same', replacement);
        yielded = true;
        return Promise.resolve();
      },
    );

    expect(suspended).toEqual([]);
    expect(old.worker).not.toBe(null);
    expect(replacement.worker).not.toBe(null);
  });

  it('does not reclaim a replacement worker attached to the original session object', async () => {
    const candidate = ds('same-session', 'tmux', now - 90 * 60_000);
    const originalWorker = candidate.worker;
    const replacement = ds('replacement', 'tmux', now - 90 * 60_000).worker;
    const activeSessions = new Map([['route', candidate]]);

    const suspended = await reclaimIdleWorkersForAdmissionAsync(activeSessions, {}, async () => {
      candidate.worker = replacement;
    });

    expect(suspended).toEqual([]);
    expect(candidate.worker).toBe(replacement);
    expect(originalWorker.send).not.toHaveBeenCalled();
    expect(replacement.send).not.toHaveBeenCalled();
  });

  it('leaves a cap candidate live when another worker exits during the yield', async () => {
    const idle = ds('idle-over-cap', 'tmux', now - 90 * 60_000);
    const working = ds('working-exits', 'tmux', now - 80 * 60_000);
    working.lastScreenStatus = 'working';
    const activeSessions = new Map([['route-idle', idle], ['route-working', working]]);

    const suspended = await sweepIdleWorkersAsync(activeSessions, { maxLiveWorkers: 1 }, async () => {
      working.worker = null;
    });

    expect(suspended).toEqual([]);
    expect(idle.worker).not.toBeNull();
  });

  it('accounts for a worker starting between cap candidates', async () => {
    const oldest = ds('oldest', 'tmux', now - 90 * 60_000);
    const next = ds('next', 'tmux', now - 80 * 60_000);
    const newcomer = ds('newcomer', 'tmux', now - 60_000);
    const activeSessions = new Map([['route-oldest', oldest], ['route-next', next]]);
    let yields = 0;

    const suspended = await sweepIdleWorkersAsync(activeSessions, { maxLiveWorkers: 1 }, async () => {
      if (++yields === 2) activeSessions.set('route-newcomer', newcomer);
    });

    expect(suspended.map(candidate => candidate.sessionId)).toEqual(['oldest', 'next']);
    expect(newcomer.worker).not.toBeNull();
  });

  it('isolates one failed admission candidate and continues with unrelated safe candidates', async () => {
    const a = ds('fail-a', 'tmux', now - 90 * 60_000);
    const b = ds('safe-b', 'tmux', now - 80 * 60_000);
    const c = ds('safe-c', 'tmux', now - 70 * 60_000);
    const activeSessions = new Map<string, any>([['a', a], ['b', b], ['c', c]]);
    __testOnly_setSuspendBackingVerifier((target: any) => {
      if (target.session.sessionId === 'fail-a') throw new Error('candidate failure');
      return true;
    });

    const suspended = await reclaimIdleWorkersForAdmissionAsync(
      activeSessions,
      { maxSuspend: 2 },
      () => Promise.resolve(),
    );

    expect(suspended).toEqual([
      { sessionId: 'safe-b', reason: 'admission_memory' },
      { sessionId: 'safe-c', reason: 'admission_memory' },
    ]);
    expect(a.worker).not.toBe(null);
  });

  it('isolates one failed cap candidate and still reaches the cap with later safe candidates', async () => {
    const a = ds('cap-fail-a', 'tmux', now - 90 * 60_000);
    const b = ds('cap-safe-b', 'tmux', now - 80 * 60_000);
    const c = ds('cap-safe-c', 'tmux', now - 70 * 60_000);
    const activeSessions = new Map<string, any>([['a', a], ['b', b], ['c', c]]);
    __testOnly_setSuspendBackingVerifier((target: any) => {
      if (target.session.sessionId === 'cap-fail-a') throw new Error('candidate failure');
      return true;
    });

    const suspended = await sweepIdleWorkersAsync(
      activeSessions,
      { maxLiveWorkers: 1 },
      () => Promise.resolve(),
    );

    expect(suspended).toEqual([
      { sessionId: 'cap-safe-b', reason: 'live_worker_cap' },
      { sessionId: 'cap-safe-c', reason: 'live_worker_cap' },
    ]);
    expect(a.worker).not.toBe(null);
  });

  it('keeps the cap/TTL AfterTurnDrain path asynchronous and skips drift before the first kill', async () => {
    const due = { ...ds('auto-ttl', 'tmux', now - 90 * 60_000), idleSinceAt: now - 40 * 60_000 };
    const activeSessions = new Map<string, any>([['due', due]]);
    setImmediate(() => { due.lastScreenStatus = 'working'; });

    await expect(sweepIdleWorkersAfterTurnDrain('cli_auto_ttl_async', activeSessions, {
      idleTtlMs: 30 * 60_000,
      now,
    })).resolves.toEqual([]);
    expect(due.worker).not.toBe(null);
  });

  it('keeps the admission AfterTurnDrain path asynchronous and skips drift before the first kill', async () => {
    const candidate = ds('auto-admission', 'tmux', now - 90 * 60_000);
    candidate.larkAppId = 'cli_auto_admission_async';
    const activeSessions = new Map<string, any>([['candidate', candidate]]);
    setImmediate(() => { candidate.lastScreenStatus = 'working'; });

    await expect(reclaimIdleWorkersForAdmissionAfterTurnDrain(
      'cli_auto_admission_async',
      activeSessions,
    )).resolves.toEqual([]);
    expect(candidate.worker).not.toBe(null);
  });
});

describe('reclaimIdleWorkersForAdmission (marginal-admission rescue)', () => {
  beforeEach(() => {
    __testOnly_resetBotTurnMutationGates();
  });

  function primaryCandidate(appId: string) {
    const candidate = { ...ds('primary-oldest', 'tmux', now - 90 * 60_000), larkAppId: appId };
    const controller = controllerForSession(candidate, true)!;
    const { worker } = controller.bindWorker(1);
    controller.reserveBinding('binding', worker);
    controller.bindRuntime('binding', worker, { backend: 'tmux', physicalId: '111:start', proof: 'process_start' });
    controller.store.apply(controller.ref, { type: 'worker_online', worker });
    registerSessionContractPrimary(appId, {} as Parameters<typeof registerSessionContractPrimary>[1], () => {});
    return { candidate, controller };
  }

  it('reclaims idle candidates regardless of any count cap, LRU first', () => {
    // Six live, well under the default cap of 30 — the cap path does nothing,
    // but admission rescue still reclaims the four oldest.
    const entries: [string, any][] = [];
    for (let i = 0; i < 6; i++) {
      entries.push([`s${i}`, ds(`s${i}`, 'tmux', now - (60 - i) * 60_000)]);
    }
    const activeSessions = new Map<string, any>(entries);

    const suspended = reclaimIdleWorkersForAdmission(activeSessions);

    expect(suspended.map(s => s.sessionId)).toEqual(['s0', 's1', 's2', 's3']);
    expect(suspended.every(s => s.reason === 'admission_memory')).toBe(true);
    for (const id of ['s0', 's1', 's2', 's3']) expect(activeSessions.get(id).worker).toBe(null);
    for (const id of ['s4', 's5']) expect(activeSessions.get(id).worker).not.toBe(null);
  });

  it('respects a smaller injected maxSuspend and treats ≤0 as a no-op', () => {
    const make = () => new Map<string, any>([
      ['a', ds('a', 'tmux', now - 60 * 60_000)],
      ['b', ds('b', 'tmux', now - 50 * 60_000)],
    ]);
    expect(reclaimIdleWorkersForAdmission(make(), { maxSuspend: 1 }).map(s => s.sessionId)).toEqual(['a']);
    expect(reclaimIdleWorkersForAdmission(make(), { maxSuspend: 0 })).toEqual([]);
  });

  it('never reclaims adopt, busy, or non-resumable sessions', () => {
    const adopt = { ...ds('adopt', 'tmux', now - 100 * 60_000), adoptedFrom: { x: 1 } };
    const activeSessions = new Map<string, any>([
      ['adopt', adopt],
      ['busy', { ...ds('busy', 'tmux', now - 90 * 60_000), lastScreenStatus: 'working' }],
      ['pty', ds('pty', 'pty', now - 80 * 60_000)],
      ['ok', ds('ok', 'herdr', now - 70 * 60_000)],
    ]);

    const suspended = reclaimIdleWorkersForAdmission(activeSessions, { maxSuspend: 4 });

    expect(suspended.map(s => s.sessionId)).toEqual(['ok']);
    for (const id of ['adopt', 'busy', 'pty']) expect(activeSessions.get(id).worker).not.toBe(null);
  });

  it('returns [] when there are no reclaimable idle sessions', () => {
    const activeSessions = new Map<string, any>([
      ['busy', { ...ds('busy', 'tmux', now - 90 * 60_000), lastScreenStatus: 'working' }],
    ]);
    expect(reclaimIdleWorkersForAdmission(activeSessions)).toEqual([]);
    expect(activeSessions.get('busy').worker).not.toBe(null);
  });

  it('never reclaims the rescue-initiating session, even when it is an idle candidate', () => {
    // Five LRU-ordered idle candidates; s1 asks for the rescue. It must be
    // skipped and reclaim must continue with the next four (still capped at 4).
    const entries: [string, any][] = [];
    for (let i = 0; i < 5; i++) {
      entries.push([`s${i}`, ds(`s${i}`, 'tmux', now - (60 - i) * 60_000)]);
    }
    const activeSessions = new Map<string, any>(entries);

    const suspended = reclaimIdleWorkersForAdmission(activeSessions, {
      excludeSessionId: 's1',
    });

    expect(suspended.map(s => s.sessionId)).toEqual(['s0', 's2', 's3', 's4']);
    expect(activeSessions.get('s1').worker).not.toBe(null);
    for (const id of ['s0', 's2', 's3', 's4']) expect(activeSessions.get(id).worker).toBe(null);
  });

  it('gated wrapper reclaims inside an admission lease and skips on timeout', async () => {
    const appId = 'cli_reclaim';
    const activeSessions = new Map<string, any>([
      ['a', ds('a', 'tmux', now - 90 * 60_000)],
    ]);
    activeSessions.get('a').larkAppId = appId;

    await withBotTurnAdmission(appId, async () => {
      const suspended = await reclaimIdleWorkersForAdmissionAfterTurnDrain(appId, activeSessions);
      expect(suspended).toEqual([{ sessionId: 'a', reason: 'admission_memory' }]);
      expect(activeSessions.get('a').worker).toBe(null);
    });

    // A wedged foreign admission → bounded skip, no suspension.
    const blocked = new Map<string, any>([
      ['b', ds('b', 'tmux', now - 90 * 60_000)],
    ]);
    blocked.get('b').larkAppId = 'cli_wedged_reclaim';
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { started = resolve; });
    const foreign = withBotTurnAdmission('cli_wedged_reclaim', async () => {
      started();
      await new Promise<void>(resolve => { release = resolve; });
    });
    await gate;
    await expect(reclaimIdleWorkersForAdmissionAfterTurnDrain('cli_wedged_reclaim', blocked, {
      mutationAcquireTimeoutMs: 5,
    })).resolves.toEqual([]);
    expect(blocked.get('b').worker).not.toBe(null);
    release();
    await foreign;
  });

  it('reclaims only its lease bot and checks every live requester exclusion at the effect edge', async () => {
    const foreign = { ...ds('foreign', 'tmux', now - 100 * 60_000), larkAppId: 'cli_foreign' };
    const early = ds('early', 'tmux', now - 90 * 60_000);
    const late = ds('late', 'tmux', now - 80 * 60_000);
    const safe = ds('safe', 'tmux', now - 70 * 60_000);
    const activeSessions = new Map([['a', foreign], ['b', early], ['c', late], ['d', safe]]);
    const excludedSessionIds = new Set(['early']);
    setImmediate(() => excludedSessionIds.add('late'));

    await expect(reclaimIdleWorkersForAdmissionAfterTurnDrain('cli_test', activeSessions, {
      larkAppId: 'cli_foreign',
      excludedSessionIds,
    })).resolves.toEqual([{ sessionId: 'safe', reason: 'admission_memory' }]);
    for (const candidate of [foreign, early, late]) expect(candidate.worker).not.toBeNull();
    expect(safe.worker).toBeNull();
  });

  it('does not hand an admission suspension to a new worker, bot, or backing target after a yield', async () => {
    const newGeneration = ds('new-generation', 'tmux', now - 100 * 60_000);
    const moved = ds('moved', 'tmux', now - 90 * 60_000);
    const retargeted = ds('retargeted', 'tmux', now - 85 * 60_000);
    retargeted.session.persistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-same', socketName: 'old-socket' };
    const safe = ds('safe', 'tmux', now - 80 * 60_000);
    const activeSessions = new Map([['a', newGeneration], ['b', moved], ['c', retargeted], ['d', safe]]);
    const replacement = ds('new-generation', 'tmux', now - 70 * 60_000).worker;
    const attempts = vi.fn(() => true);
    __testOnly_setSuspendBackingVerifier(attempts);
    await expect(reclaimIdleWorkersForAdmissionAsync(activeSessions, { larkAppId: 'cli_test' }, async () => {
      newGeneration.worker = replacement;
      moved.larkAppId = 'cli_foreign';
      retargeted.session.persistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-same', socketRoot: 'old-socket' };
    })).resolves.toEqual([{ sessionId: 'safe', reason: 'admission_memory' }]);
    expect(attempts).toHaveBeenCalledExactlyOnceWith(safe);
    expect(newGeneration.worker).toBe(replacement);
    expect(moved.worker).not.toBeNull();
    expect(retargeted.worker).not.toBeNull();
  });

  it('stops after a yield when all waiters became obsolete', async () => {
    const candidate = ds('aborted', 'tmux', now - 90 * 60_000);
    const activeSessions = new Map([['a', candidate]]);
    let aborted = false;
    await expect(reclaimIdleWorkersForAdmissionAsync(activeSessions, { shouldAbort: () => aborted }, async () => {
      aborted = true;
    })).resolves.toEqual([]);
    expect(candidate.worker).not.toBeNull();
  });

  it.each(['unchanged', 'excluded', 'retargeted', 'route-moved', 'working'])('keeps the bot lease through durable suspend (%s at the effect edge)', async drift => {
    const appId = `cli_primary_admission_${drift}`;
    const { candidate, controller } = primaryCandidate(appId);
    const other = { ...ds('other', 'tmux', now - 80 * 60_000), larkAppId: appId };
    candidate.session.persistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-same', socketName: 'old-socket' };
    const started = Promise.withResolvers<void>();
    const allowFlush = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary').mockImplementation(() => {
      started.resolve();
      return allowFlush.promise;
    });
    const excludedSessionIds = new Set<string>();
    const activeSessions = new Map([['a', candidate], ['b', other]]);
    const result = reclaimIdleWorkersForAdmissionAfterTurnDrain(appId, activeSessions, {
      maxSuspend: 1,
      excludedSessionIds,
      mutationEffectTimeoutMs: 5_000,
    });
    try {
      await started.promise;
      const operationId = controller.operation()!.operationId;
      const onAdmitted = vi.fn();
      const nextAdmission = withBotTurnAdmission(appId, onAdmitted);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(onAdmitted).not.toHaveBeenCalled();
      expect(candidate.worker).not.toBeNull();
      if (drift === 'excluded') excludedSessionIds.add(candidate.session.sessionId);
      if (drift === 'retargeted') {
        candidate.session.persistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-same', socketName: 'new-socket' };
      }
      if (drift === 'route-moved') {
        activeSessions.delete('a');
        activeSessions.set('moved-route', candidate);
      }
      if (drift === 'working') candidate.lastScreenStatus = 'working';
      allowFlush.resolve();
      await expect(result).resolves.toEqual([{
        sessionId: drift === 'unchanged' ? candidate.session.sessionId : other.session.sessionId,
        reason: 'admission_memory',
      }]);
      if (drift !== 'unchanged') {
        expect(candidate.worker).not.toBeNull();
        expect(controller.operation(operationId)?.phase).toBe('failed_before_effect');
      } else {
        expect(candidate.worker).toBeNull();
        expect(other.worker).not.toBeNull();
      }
      await nextAdmission;
      expect(onAdmitted).toHaveBeenCalledTimes(1);
    } finally {
      allowFlush.resolve();
      await result;
      flush.mockRestore();
    }
  });

  it('releases the mutation gate on a stuck durable flush and revokes permission to suspend late', async () => {
    const appId = 'cli_primary_admission_stuck';
    const { candidate, controller } = primaryCandidate(appId);
    const started = Promise.withResolvers<void>();
    const allowFlush = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary')
      .mockImplementationOnce(() => { started.resolve(); return allowFlush.promise; })
      .mockImplementationOnce(async () => { completed.resolve(); });
    const activeSessions = new Map([['a', candidate]]);
    const result = reclaimIdleWorkersForAdmissionAfterTurnDrain(appId, activeSessions, { mutationEffectTimeoutMs: 250 });
    try {
      await started.promise;
      expect(hasPendingPrimarySuspendForBot(appId)).toBe(true);
      const operationId = controller.operation()!.operationId;
      const onAdmitted = vi.fn();
      const nextAdmission = withBotTurnAdmission(appId, onAdmitted);
      await expect(result).resolves.toEqual([]);
      await nextAdmission;
      expect(onAdmitted).toHaveBeenCalledTimes(1);
      allowFlush.resolve();
      await completed.promise;
      expect(controller.operation(operationId)?.phase).toBe('failed_before_effect');
      expect(candidate.worker).not.toBeNull();
      await vi.waitFor(() => expect(hasPendingPrimarySuspendForBot(appId)).toBe(false));
    } finally {
      allowFlush.resolve();
      await result;
      if (flush.mock.calls.length > 0) await vi.waitFor(() => expect(hasPendingPrimarySuspendForBot(appId)).toBe(false));
      flush.mockRestore();
    }
  });

  it('cannot supply new authority to a primary suspend already started by another caller', async () => {
    const appId = 'cli_primary_admission_joined';
    const { candidate, controller } = primaryCandidate(appId);
    const other = { ...ds('other', 'tmux', now - 80 * 60_000), larkAppId: appId };
    const started = Promise.withResolvers<void>();
    const allowFlush = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary').mockImplementation(() => {
      started.resolve();
      return allowFlush.promise;
    });
    let originalOwns = true;
    const original = suspendWorkerAsync(candidate, 'independent_suspend', () => originalOwns);
    await started.promise;
    const originalId = controller.operation()!.operationId;
    const checked = Promise.withResolvers<void>();
    const activeSessions = new Map([['a', candidate], ['b', other]]);
    const result = withBotTurnMutation(appId, () => reclaimIdleWorkersForAdmissionAsync(activeSessions, {
      larkAppId: appId, maxSuspend: 1, mutationEffectTimeoutMs: 5_000,
    }, async () => { checked.resolve(); }));
    try {
      await checked.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(other.worker).not.toBeNull();
      originalOwns = false;
      allowFlush.resolve();
      await expect(original).resolves.toBe(false);
      await expect(result).resolves.toEqual([{ sessionId: 'other', reason: 'admission_memory' }]);
      expect(controller.operation(originalId)?.phase).toBe('failed_before_effect');
      expect(candidate.worker).not.toBeNull();
    } finally {
      allowFlush.resolve();
      await Promise.all([original, result]);
      flush.mockRestore();
    }
  });
});

describe('idle sweep generation token for auto-compact teardown (PR #4650 R2)', () => {
  it('records the suspended worker generation on each sweep result', async () => {
    const a = ds('gen-a', 'tmux', now - 200_000);
    a.idleSinceAt = now - 200_000;
    a.workerGeneration = 7;
    const result = await sweepIdleWorkersAsync(
      new Map([['a', a]]),
      { maxLiveWorkers: 30, idleTtlMs: 60_000, now },
      () => Promise.resolve(),
    );
    expect(result).toEqual([{ sessionId: 'gen-a', reason: 'idle_ttl', workerGeneration: 7 }]);
  });

  it('does not cancel a replacement generation compact chain when the sweep result is stale', async () => {
    vi.useFakeTimers();
    try {
      const trigger = vi.fn(() => true);
      const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now(), {
        retryDelayMs: 1_000,
        maxRetries: 3,
      });
      const compactObs: any = {
        sessionId: 'a', idle: true, workerGeneration: 2, threshold: 75,
        readThreshold: () => 75, readPercent: () => 90, eligible: () => true, trigger,
      };
      // A is older and suspends first; B is the later candidate whose yield
      // opens the window in which A's replacement takes over.
      const a = ds('a', 'tmux', now - 200_000);
      a.idleSinceAt = now - 200_000;
      a.workerGeneration = 1;
      const b = ds('b', 'tmux', now - 120_000);
      b.idleSinceAt = now - 120_000;
      b.workerGeneration = 1;
      const sessions = new Map<string, any>([['a', a], ['b', b]]);
      let yields = 0;
      const yieldBetween = async () => {
        yields += 1;
        if (yields === 2) {
          // A's replacement generation takes over during the sweep and arms
          // its own auto-compact chain.
          a.workerGeneration = 2;
          a.worker = ds('a-new', 'tmux', now).worker;
          coordinator.observe(compactObs);
        }
      };

      const suspended = await sweepIdleWorkersAsync(
        sessions, { maxLiveWorkers: 30, idleTtlMs: 60_000, now }, yieldBetween);
      expect(suspended.map(entry => entry.sessionId)).toEqual(['a', 'b']);
      expect(suspended[0].workerGeneration).toBe(1);

      // Exact cleanup shape used by daemon.ts enforceLiveSessionCap.
      for (const entry of suspended) {
        coordinator.cancelArm(entry.sessionId, entry.workerGeneration);
      }

      vi.advanceTimersByTime(60_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands a pending compact arm to a replacement generation observing before the stale sweep cleanup (R3 P2)', async () => {
    vi.useFakeTimers();
    try {
      const trigger = vi.fn(() => true);
      const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now(), {
        retryDelayMs: 1_000,
        maxRetries: 3,
      });
      const obsFor = (generation: number) => ({
        sessionId: 'a', idle: true, workerGeneration: generation, threshold: 75,
        readThreshold: () => 75, readPercent: () => 90, eligible: () => true, trigger,
      });

      // A (generation 1) arms its initial check; the timer is pending.
      coordinator.observe(obsFor(1));
      expect(vi.getTimerCount()).toBe(1);

      const a = ds('a', 'tmux', now - 200_000);
      a.idleSinceAt = now - 200_000;
      a.workerGeneration = 1;
      const b = ds('b', 'tmux', now - 120_000);
      b.idleSinceAt = now - 120_000;
      b.workerGeneration = 1;
      const sessions = new Map<string, any>([['a', a], ['b', b]]);
      let yields = 0;
      const yieldBetween = async () => {
        yields += 1;
        if (yields === 2) {
          // During the later candidate's yield, B (generation 2) takes over A
          // and reports idle while A's timer is still pending.
          a.workerGeneration = 2;
          a.worker = ds('a-new', 'tmux', now).worker;
          coordinator.observe(obsFor(2));
        }
      };

      const suspended = await sweepIdleWorkersAsync(
        sessions, { maxLiveWorkers: 30, idleTtlMs: 60_000, now }, yieldBetween);
      expect(suspended.map(entry => entry.sessionId)).toEqual(['a', 'b']);
      expect(suspended[0].workerGeneration).toBe(1);

      // Exact daemon cleanup shape: the stale gen-1 result must not remove the
      // gen-2 arm that the cross-generation observation handed over.
      for (const entry of suspended) {
        coordinator.cancelArm(entry.sessionId, entry.workerGeneration);
      }

      vi.advanceTimersByTime(60_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('live-cap capacity check and reclaim for dispatch launch', () => {
  beforeEach(() => {
    __testOnly_resetBotTurnMutationGates();
  });

  it('reclaims only the oldest eligible idle worker when at cap and leaves newer idle and busy workers live', async () => {
    const oldestIdle = ds('oldest-idle', 'tmux', now - 90 * 60_000);
    oldestIdle.workerGeneration = 4;
    const newerIdle = ds('newer-idle', 'herdr', now - 30 * 60_000);
    const busy = { ...ds('busy', 'tmux', now - 120 * 60_000), lastScreenStatus: 'working' };
    const sessions = new Map<string, any>([
      ['busy', busy],
      ['newer', newerIdle],
      ['oldest', oldestIdle],
    ]);

    expect(hasCapacityForLiveWorker(sessions, { maxLiveWorkers: 3, larkAppId: 'cli_test', now })).toBe(true);
    // Read-only check must not suspend any session.
    expect(oldestIdle.worker).not.toBeNull();
    expect(newerIdle.worker).not.toBeNull();
    expect(busy.worker).not.toBeNull();

    const result = await reclaimIdleWorkersForLiveCapAsync(
      sessions,
      { maxLiveWorkers: 3, larkAppId: 'cli_test', now },
      () => Promise.resolve(),
    );
    expect(result).toEqual({
      available: true,
      suspended: [{ sessionId: 'oldest-idle', reason: 'live_worker_cap', workerGeneration: 4 }],
    });
    expect(oldestIdle.worker).toBeNull();
    expect(newerIdle.worker).not.toBeNull();
    expect(busy.worker).not.toBeNull();
  });

  it('returns unavailable and suspends zero sessions when all workers at cap are busy or protected', async () => {
    const working = { ...ds('working', 'tmux', now - 90 * 60_000), lastScreenStatus: 'working' };
    const adoptedRuntime = { ...ds('adopted-rt', 'tmux', now - 85 * 60_000), adoptedFrom: { tmuxTarget: 'u:0.1' } };
    const adoptedPersisted = ds('adopted-p', 'tmux', now - 80 * 60_000);
    adoptedPersisted.session.adoptedFrom = { tmuxTarget: 'u:0.2' };
    const adoptMode = ds('adopt-mode', 'tmux', now - 78 * 60_000);
    adoptMode.initConfig.adoptMode = true;
    const nonResumable = ds('non-resumable', 'pty', now - 75 * 60_000);
    const viewer = ds('viewer', 'tmux', now - 70 * 60_000);
    recordTerminalViewerPresence(viewer.worker, true);
    const bgTask = { ...ds('bg-task', 'tmux', now - 65 * 60_000), backgroundTaskCount: 1 };
    const authHold = ds('auth-hold', 'tmux', now - 60 * 60_000);
    authHold.authorizationContinuationUntil = now + 10_000;
    const delivering = ds('delivering', 'tmux', now - 55 * 60_000);
    const finishDelivery = beginFinalOutputDelivery(delivering, 'turn-delivering');
    const protectedMutation = ds('protected-mut', 'tmux', now - 50 * 60_000);
    protectedMutation.session.codexAppDispatchLedger = [
      { dispatchId: 'd-1', turnId: 't-1', state: 'accepted', content: 'owned' },
    ];
    const locked = ds('locked', 'tmux', now - 45 * 60_000);
    locked.session.locked = true;
    const notReady = { ...ds('not-ready', 'tmux', now - 40 * 60_000), workerReady: false };
    const tuiPrompt = ds('tui-prompt', 'tmux', now - 35 * 60_000);
    tuiPrompt.tuiPromptCardId = 'om_prompt';
    const attention = ds('attention', 'tmux', now - 30 * 60_000);
    attention.agentAttention = { kind: 'decision', reason: 'pick one', at: now };
    const deferredSched = ds('deferred-sched', 'tmux', now - 25 * 60_000);
    deferredSched.session.deferredScheduleRun = {
      taskId: 'task', turnId: 'turn', routingAnchor: 'a', createdAt: 'x',
    };

    const allProtected = [
      working, adoptedRuntime, adoptedPersisted, adoptMode, nonResumable,
      viewer, bgTask, authHold, delivering, protectedMutation, locked,
      notReady, tuiPrompt, attention, deferredSched,
    ];
    const sessions = new Map<string, any>(allProtected.map(entry => [entry.session.sessionId, entry]));

    try {
      const checkNow = Date.now();
      authHold.authorizationContinuationUntil = checkNow + 10_000;
      expect(hasCapacityForLiveWorker(sessions, {
        maxLiveWorkers: allProtected.length, larkAppId: 'cli_test', now: checkNow,
      })).toBe(false);
      const result = await reclaimIdleWorkersForLiveCapAsync(
        sessions,
        { maxLiveWorkers: allProtected.length, larkAppId: 'cli_test', now: checkNow },
        () => Promise.resolve(),
      );
      expect(result).toEqual({ available: false, suspended: [] });
      for (const entry of allProtected) {
        expect(entry.worker).not.toBeNull();
      }
    } finally {
      finishDelivery();
    }
  });

  it('refuses to suspend any idle worker when cap was lowered and reclaiming all idles still cannot reach below cap', async () => {
    const busy1 = { ...ds('busy-1', 'tmux', now - 90 * 60_000), lastScreenStatus: 'working' };
    const busy2 = { ...ds('busy-2', 'tmux', now - 80 * 60_000), lastScreenStatus: 'working' };
    const idle1 = ds('idle-1', 'tmux', now - 70 * 60_000);
    const sessions = new Map<string, any>([['b1', busy1], ['b2', busy2], ['i1', idle1]]);

    // 3 live, cap=2 → need 2 freed to drop below 2, but only 1 idle exists.
    expect(hasCapacityForLiveWorker(sessions, { maxLiveWorkers: 2, larkAppId: 'cli_test', now })).toBe(false);
    const result = await reclaimIdleWorkersForLiveCapAsync(
      sessions,
      { maxLiveWorkers: 2, larkAppId: 'cli_test', now },
      () => Promise.resolve(),
    );
    expect(result).toEqual({ available: false, suspended: [] });
    expect(idle1.worker).not.toBeNull();
  });

  it('reclaims multiple oldest idle workers when cap was lowered and enough idle sessions exist', async () => {
    const busy = { ...ds('busy', 'tmux', now - 90 * 60_000), lastScreenStatus: 'working' };
    const idleOld = ds('idle-old', 'tmux', now - 80 * 60_000);
    const idleMid = ds('idle-mid', 'tmux', now - 70 * 60_000);
    const sessions = new Map<string, any>([['b', busy], ['i1', idleOld], ['i2', idleMid]]);

    expect(hasCapacityForLiveWorker(sessions, { maxLiveWorkers: 2, larkAppId: 'cli_test', now })).toBe(true);
    const result = await reclaimIdleWorkersForLiveCapAsync(
      sessions,
      { maxLiveWorkers: 2, larkAppId: 'cli_test', now },
      () => Promise.resolve(),
    );
    expect(result.available).toBe(true);
    expect(result.suspended.map(entry => entry.sessionId)).toEqual(['idle-old', 'idle-mid']);
    expect(idleOld.worker).toBeNull();
    expect(idleMid.worker).toBeNull();
    expect(busy.worker).not.toBeNull();
  });

  it('accounts for reservedSlots and already-live excludeSessionId without over-committing or double-evicting', async () => {
    const busy = { ...ds('busy', 'tmux', now - 90 * 60_000), lastScreenStatus: 'working' };
    const idle = ds('idle', 'tmux', now - 80 * 60_000);
    const sessions = new Map<string, any>([['b', busy], ['i', idle]]);

    expect(hasCapacityForLiveWorker(sessions, { maxLiveWorkers: 2, reservedSlots: 0, larkAppId: 'cli_test', now })).toBe(true);
    expect(hasCapacityForLiveWorker(sessions, { maxLiveWorkers: 2, reservedSlots: 1, larkAppId: 'cli_test', now })).toBe(false);
    // Retrying an operation whose targetSessionId already owns a live worker needs zero new slots.
    expect(hasCapacityForLiveWorker(sessions, {
      maxLiveWorkers: 2, reservedSlots: 1, larkAppId: 'cli_test', excludeSessionId: 'busy', now,
    })).toBe(true);
    const retryResult = await reclaimIdleWorkersForLiveCapAsync(
      sessions,
      { maxLiveWorkers: 2, larkAppId: 'cli_test', excludeSessionId: 'busy', now },
      () => Promise.resolve(),
    );
    expect(retryResult).toEqual({ available: true, suspended: [] });
    expect(idle.worker).not.toBeNull();
  });

  it('revalidates live state across yields and falls through to the next idle candidate if the oldest wakes up', async () => {
    const oldest = ds('oldest', 'tmux', now - 90 * 60_000);
    const second = ds('second', 'tmux', now - 80 * 60_000);
    const sessions = new Map<string, any>([['o', oldest], ['s', second]]);
    let yields = 0;

    const result = await reclaimIdleWorkersForLiveCapAsync(
      sessions,
      { maxLiveWorkers: 2, larkAppId: 'cli_test', now },
      async () => {
        yields++;
        if (yields === 1) oldest.lastScreenStatus = 'working';
      },
    );

    expect(result).toEqual({
      available: true,
      suspended: [{ sessionId: 'second', reason: 'live_worker_cap', workerGeneration: undefined }],
    });
    expect(oldest.worker).not.toBeNull();
    expect(second.worker).toBeNull();
  });

  it('respects a live maxLiveWorkers getter that raises cap during a yield without suspending anyone', async () => {
    let liveCap = 1;
    const idle = ds('idle', 'tmux', now - 90 * 60_000);
    const sessions = new Map<string, any>([['i', idle]]);

    const result = await reclaimIdleWorkersForLiveCapAsync(
      sessions,
      {
        get maxLiveWorkers() { return liveCap; },
        larkAppId: 'cli_test',
        now,
      },
      async () => { liveCap = 2; },
    );

    expect(result).toEqual({ available: true, suspended: [] });
    expect(idle.worker).not.toBeNull();
  });

  it('reclaims inside an active bot turn mutation and fails closed if the gate times out', async () => {
    const appId = 'cli_live_cap_gate';
    const idle = { ...ds('idle', 'tmux', now - 90 * 60_000), larkAppId: appId };
    const sessions = new Map<string, any>([['i', idle]]);

    await withBotTurnMutation(appId, async () => {
      const result = await reclaimIdleWorkersForLiveCapAfterTurnDrain(appId, sessions, {
        maxLiveWorkers: 1,
        now,
      });
      expect(result.available).toBe(true);
      expect(result.suspended.map(entry => entry.sessionId)).toEqual(['idle']);
      expect(idle.worker).toBeNull();
    });

    const blockedIdle = { ...ds('blocked', 'tmux', now - 90 * 60_000), larkAppId: 'cli_live_cap_wedged' };
    const blockedSessions = new Map<string, any>([['b', blockedIdle]]);
    let release!: () => void;
    const started = Promise.withResolvers<void>();
    const admission = withBotTurnAdmission('cli_live_cap_wedged', async () => {
      started.resolve();
      await new Promise<void>(resolve => { release = resolve; });
    });
    await started.promise;
    const timedOut = await reclaimIdleWorkersForLiveCapAfterTurnDrain('cli_live_cap_wedged', blockedSessions, {
      maxLiveWorkers: 1,
      now,
      mutationAcquireTimeoutMs: 5,
    });
    expect(timedOut).toEqual({ available: false, suspended: [] });
    expect(blockedIdle.worker).not.toBeNull();
    release();
    await admission;
  });

  it('aborts multi-slot reclaim without suspending early candidates if a later candidate wakes up during the yield', async () => {
    const busy = { ...ds('busy', 'tmux', now - 100 * 60_000), lastScreenStatus: 'working' };
    const idleOld = ds('idle-old', 'tmux', now - 90 * 60_000);
    const idleMid = ds('idle-mid', 'tmux', now - 80 * 60_000);
    const sessions = new Map<string, any>([['b', busy], ['o', idleOld], ['m', idleMid]]);

    const result = await reclaimIdleWorkersForLiveCapAsync(
      sessions,
      { maxLiveWorkers: 2, larkAppId: 'cli_test', now },
      async () => {
        // While yielding before suspending idleOld, idleMid wakes up so reaching < 2 is impossible.
        idleMid.lastScreenStatus = 'working';
      },
    );

    expect(result).toEqual({ available: false, suspended: [] });
    expect(idleOld.worker).not.toBeNull();
    expect(idleMid.worker).not.toBeNull();
    expect(busy.worker).not.toBeNull();
  });

  it('protects freshly accepted input before any CLI terminal and long-running final deliveries past 600s', async () => {
    // 1. Freshly accepted turn on a CLI that has never reported a turn terminal yet:
    //    `lastScreenStatus` is still 'idle' and CLI input backlog is empty,
    //    yet `acceptedInputTurns` is unsettled -> must NOT reclaim or clear it.
    const acceptedOnly = ds('accepted-unsettled', 'tmux', now - 90 * 60_000);
    acceptedOnly.workerGeneration = 1;
    acceptedOnly.acceptedInputTurns = new Map([
      ['turn-1:1', { workerGeneration: 1, turnId: 'turn-1', phase: 'native-submit', at: now - 1_000 }],
    ]);
    acceptedOnly.latestAcceptedInputKey = 'turn-1:1';

    // 2. Final output delivery still in flight even past the legacy 600s grace window:
    const longDelivery = ds('long-delivery', 'tmux', now - 90 * 60_000);
    const finishDelivery = beginFinalOutputDelivery(longDelivery, 'turn-long');
    const pastLegacyGraceNow = Date.now() + 601_000;

    // 3. Enabled idle auto-compact & prompt-cache keepalive must also be protected.
    const compactArm = ds('compact-arm', 'tmux', now - 90 * 60_000);
    compactArm.idleAutoCompactArm = { at: now, busy: false };
    const keepalive = ds('keepalive', 'tmux', now - 90 * 60_000);
    keepalive.promptCacheKeepalive = { pings: 1, idleSinceAt: now - 60_000 };

    const sessions = new Map<string, any>([
      ['a', acceptedOnly],
      ['b', longDelivery],
      ['c', compactArm],
      ['d', keepalive],
    ]);

    try {
      expect(hasCapacityForLiveWorker(sessions, {
        maxLiveWorkers: 4, larkAppId: 'cli_test', now: pastLegacyGraceNow,
      })).toBe(false);
      const result = await reclaimIdleWorkersForLiveCapAsync(
        sessions,
        { maxLiveWorkers: 4, larkAppId: 'cli_test', now: pastLegacyGraceNow },
        () => Promise.resolve(),
      );
      expect(result).toEqual({ available: false, suspended: [] });
      for (const entry of sessions.values()) {
        expect(entry.worker).not.toBeNull();
      }
      expect(acceptedOnly.acceptedInputTurns.size).toBe(1);
    } finally {
      finishDelivery();
    }
  });

  it('revokes durable primary suspend permission when flush stalls past effect timeout', async () => {
    const appId = 'cli_primary_live_cap_stuck';
    const candidate = { ...ds('primary-oldest', 'tmux', now - 90 * 60_000), larkAppId: appId };
    const controller = controllerForSession(candidate, true)!;
    const { worker } = controller.bindWorker(1);
    controller.reserveBinding('binding', worker);
    controller.bindRuntime('binding', worker, { backend: 'tmux', physicalId: '111:start', proof: 'process_start' });
    controller.store.apply(controller.ref, { type: 'worker_online', worker });
    registerSessionContractPrimary(appId, {} as Parameters<typeof registerSessionContractPrimary>[1], () => {});
    const started = Promise.withResolvers<void>();
    const allowFlush = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary')
      .mockImplementationOnce(() => { started.resolve(); return allowFlush.promise; })
      .mockImplementationOnce(async () => { completed.resolve(); });
    const sessions = new Map<string, any>([['a', candidate]]);

    const result = reclaimIdleWorkersForLiveCapAfterTurnDrain(appId, sessions, {
      maxLiveWorkers: 1,
      now,
      mutationEffectTimeoutMs: 150,
    });
    try {
      await started.promise;
      const operationId = controller.operation()!.operationId;
      await expect(result).resolves.toEqual({ available: false, suspended: [] });
      allowFlush.resolve();
      await completed.promise;
      expect(controller.operation(operationId)?.phase).toBe('failed_before_effect');
      expect(candidate.worker).not.toBeNull();
      await vi.waitFor(() => expect(hasPendingPrimarySuspendForBot(appId)).toBe(false));
    } finally {
      allowFlush.resolve();
      await result;
      if (flush.mock.calls.length > 0) await vi.waitFor(() => expect(hasPendingPrimarySuspendForBot(appId)).toBe(false));
      flush.mockRestore();
    }
  });
});
