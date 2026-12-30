import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  getBot,
  hotReloadBotConfigSnapshot,
  registerBot,
  type BotConfig,
} from '../src/bot-registry.js';
import {
  __testOnly_resetBotTurnMutationGates,
  withBotTurnMutation,
} from '../src/core/bot-turn-mutation-gate.js';
import { createDispatchLaunchAdmissionStore } from '../src/core/dispatch-launch-admission-store.js';
import {
  DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  DISPATCH_LAUNCH_SCHEMA_VERSION,
  canonicalizeDispatchLaunchKickoff,
  dispatchLaunchIdentityDigest,
  dispatchLaunchPolicyDigest,
  type DispatchLaunchIdentityV1,
  type DispatchLaunchPolicyV1,
  type DispatchLaunchPrepareRequestV1,
} from '../src/core/dispatch-launch-contract.js';
import { createDispatchLaunchOperationStore } from '../src/core/dispatch-launch-operation-store.js';
import {
  createDispatchLaunchTargetCoordinator,
  DispatchLaunchCapacityUnavailableError,
  type DispatchLaunchSessionEvidence,
} from '../src/core/dispatch-launch-target.js';
import {
  hasCapacityForLiveWorker,
  reclaimIdleWorkersForLiveCapAfterTurnDrain,
} from '../src/core/idle-worker-sweeper.js';
import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';
import { recordTerminalViewerPresence } from '../src/core/terminal-viewer-presence.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_setSuspendBackingVerifier } from '../src/core/worker-pool.js';

const NOW_MS = Date.now();
const SHA = `sha256:${'a'.repeat(64)}`;

const TEST_POLICY: DispatchLaunchPolicyV1 = {
  schemaVersion: DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  enabled: true,
  allowedSourceAppIds: ['cli_source'],
  allowedModels: ['gpt-5.6-sol'],
  allowedReasoningEfforts: ['high'],
};

const TEST_IDENTITY: DispatchLaunchIdentityV1 = {
  cliId: 'codex',
  cliRuntimeDigest: SHA,
  executable: 'codex',
  backendType: 'tmux',
  codexRpcInput: false,
  existingAppServer: false,
  botConfigDigest: SHA,
  policyDigest: dispatchLaunchPolicyDigest(TEST_POLICY),
};

function makeSession(
  larkAppId: string,
  sessionId: string,
  opts: {
    backendType?: string;
    lastMessageAt?: number;
    screenStatus?: 'idle' | 'working' | 'limited' | undefined;
    workerGeneration?: number;
    locked?: boolean;
    adoptedFrom?: { tmuxTarget: string };
    backgroundTaskCount?: number;
  } = {},
): DaemonSession {
  const lastMessageAt = opts.lastMessageAt ?? NOW_MS - 60_000;
  return {
    session: {
      sessionId,
      status: 'active',
      title: `title-${sessionId}`,
      cliId: 'codex',
      lastMessageAt: new Date(lastMessageAt).toISOString(),
      ...(opts.locked ? { locked: true } : {}),
    },
    initConfig: { backendType: opts.backendType ?? 'tmux' },
    worker: {
      killed: false,
      send: vi.fn(),
      once: vi.fn(),
      kill: vi.fn(),
      exitCode: null,
      signalCode: null,
    },
    workerPort: 1000,
    workerToken: 'tok',
    workerReady: true,
    workerGeneration: opts.workerGeneration ?? 1,
    larkAppId,
    spawnedAt: lastMessageAt,
    lastMessageAt,
    lastScreenStatus: 'screenStatus' in opts ? opts.screenStatus : 'idle',
    exitEventEmitted: false,
    ...(opts.adoptedFrom ? { adoptedFrom: opts.adoptedFrom } : {}),
    ...(opts.backgroundTaskCount !== undefined ? { backgroundTaskCount: opts.backgroundTaskCount } : {}),
  } as unknown as DaemonSession;
}

function makePrepareRequest(
  targetLarkAppId: string,
  hex: string,
  opts: { directProtocol?: 'v1'; expiresAt?: string } = {},
): DispatchLaunchPrepareRequestV1 {
  return {
    schemaVersion: DISPATCH_LAUNCH_SCHEMA_VERSION,
    protocol: 'v1',
    ...(opts.directProtocol ? { directProtocol: opts.directProtocol } : {}),
    dispatchId: `dl_${hex.repeat(32)}`,
    source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: `turn-${hex}` },
    targetLarkAppId,
    chatId: 'oc_chat',
    kickoff: canonicalizeDispatchLaunchKickoff({
      title: `Task ${hex}`,
      brief: `Do work ${hex}`,
      sourceDisplay: 'Source',
      targetLarkAppId,
    }),
    requestedOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    expiresAt: opts.expiresAt ?? new Date(NOW_MS + 60 * 60_000).toISOString(),
  };
}

function makeStartRequest(req: DispatchLaunchPrepareRequestV1) {
  return {
    schemaVersion: 1 as const,
    protocol: 'v1' as const,
    dispatchId: req.dispatchId,
    kickoffDigest: req.kickoff.digest,
    policyDigest: TEST_IDENTITY.policyDigest,
    launchIdentityDigest: dispatchLaunchIdentityDigest(TEST_IDENTITY),
  };
}

function createHarness(input: {
  appId: string;
  initialMaxLiveWorkers?: number;
  sessions: Map<string, DaemonSession>;
  resolveChatType?: () => Promise<'group' | 'p2p' | undefined>;
  onEnsureRoot?: () => Promise<string>;
  onEnsureWorker?: (sessionId: string) => Promise<{ kickoffTurnId: string; workerGeneration: number }>;
  inspectLaunchSession?: (operation: import('../src/core/dispatch-launch-contract.js').DispatchLaunchOperationV1) => DispatchLaunchSessionEvidence;
  cancelSession?: (dispatchId: string, sessionId?: string) => Promise<boolean | void>;
}) {
  const initialConfig = {
    larkAppId: input.appId,
    larkAppSecret: 'test-secret',
    cliId: 'codex',
    model: 'gpt-5.6-sol',
    reasoningEffort: 'high',
    backendType: 'tmux',
    ...(input.initialMaxLiveWorkers !== undefined ? { maxLiveWorkers: input.initialMaxLiveWorkers } : {}),
    dispatchLaunchPolicy: TEST_POLICY,
  } as BotConfig;
  registerBot(initialConfig);

  const dataDir = mkdtempSync(join(tmpdir(), `dispatch-idle-reclaim-${input.appId}-`));
  const operationStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: input.appId });
  const admissionStore = createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: input.appId });
  const nowRef = { value: NOW_MS };
  let sessionCounter = 0;

  const effects = {
    quota: vi.fn(async () => ({ allow: true })),
    root: vi.fn(async () => (input.onEnsureRoot ? input.onEnsureRoot() : `om_root_${++sessionCounter}`)),
    session: vi.fn(async () => ({ sessionId: `launched-${++sessionCounter}` })),
    cancelSession: vi.fn(async (dispatchId: string, sessionId?: string) => (
      input.cancelSession ? input.cancelSession(dispatchId, sessionId) : true
    )),
    ensureLaunchCapacity: vi.fn(async (capInput?: { excludeSessionId?: string }) => {
      const result = await reclaimIdleWorkersForLiveCapAfterTurnDrain(input.appId, input.sessions, {
        get maxLiveWorkers() { return getBot(input.appId).config.maxLiveWorkers; },
        excludeSessionId: capInput?.excludeSessionId,
        now: nowRef.value,
      });
      return result.available;
    }),
    worker: vi.fn(async ({ operation, rootMessageId, sessionId }: {
      operation: { directProtocol?: 'v1'; sourceTurnId: string };
      rootMessageId: string;
      sessionId: string;
    }) => {
      if (input.onEnsureWorker) return input.onEnsureWorker(sessionId);
      const launched = makeSession(input.appId, sessionId, {
        lastMessageAt: nowRef.value,
        screenStatus: 'working',
      });
      input.sessions.set(sessionId, launched);
      return {
        kickoffTurnId: operation.directProtocol ? rootMessageId : operation.sourceTurnId,
        workerGeneration: 1,
      };
    }),
  };

  const coordinator = createDispatchLaunchTargetCoordinator({
    target: {
      larkAppId: input.appId,
      cliId: initialConfig.cliId,
      model: initialConfig.model,
      reasoningEffort: initialConfig.reasoningEffort,
      policy: TEST_POLICY,
    },
    operationStore,
    admissionStore,
    now: () => new Date(nowRef.value),
    resolveIdentity: () => TEST_IDENTITY,
    resolveWorkingDir: () => '/repo',
    resolveChatType: input.resolveChatType ?? (async () => 'group'),
    isCapacityUnlimited: () => (getBot(input.appId).config.maxLiveWorkers ?? 30) <= 0,
    capacityAvailable: (capInput) => hasCapacityForLiveWorker(input.sessions, {
      maxLiveWorkers: getBot(input.appId).config.maxLiveWorkers,
      reservedSlots: capInput?.reservedSlots,
      reservedSessionIds: capInput?.reservedSessionIds,
      larkAppId: input.appId,
      excludeSessionId: capInput?.excludeSessionId,
      now: nowRef.value,
    }),
    ensureLaunchCapacity: effects.ensureLaunchCapacity,
    ...(input.inspectLaunchSession ? { inspectLaunchSession: input.inspectLaunchSession } : {}),
    resolveSourceOpenId: async () => 'ou_source',
    authorizeTalk: () => ({ allowed: true, reason: 'chatGrant', quotaKey: 'chat:oc_chat:ou_source', grantChatId: 'oc_chat' }),
    consumeQuotaOnce: effects.quota,
    ensureRoot: effects.root,
    ensureSession: effects.session,
    ensureWorker: effects.worker,
    cancelSession: effects.cancelSession,
    verifyDirectBinding: () => true,
  });

  return { coordinator, operationStore, admissionStore, effects, initialConfig, nowRef, dataDir };
}

beforeEach(() => {
  __testOnly_resetBotTurnMutationGates();
  __testOnly_setSuspendBackingVerifier(() => true);
});

afterEach(() => {
  __testOnly_setSuspendBackingVerifier();
});

describe('dispatch launch idle worker reclaim and live maxLiveWorkers', () => {
  it('reclaims only the oldest safe idle worker at start when target is at cap and keeps newer idle and busy workers live', async () => {
    const appId = 'cli_DlReclaimOldest';
    const busy = makeSession(appId, 'busy-1', { lastMessageAt: NOW_MS - 120 * 60_000, screenStatus: 'working' });
    const oldestIdle = makeSession(appId, 'idle-oldest', { lastMessageAt: NOW_MS - 90 * 60_000, screenStatus: 'idle' });
    const newerIdle = makeSession(appId, 'idle-newer', { lastMessageAt: NOW_MS - 30 * 60_000, screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([
      ['busy-1', busy],
      ['idle-oldest', oldestIdle],
      ['idle-newer', newerIdle],
    ]);
    const { coordinator, effects } = createHarness({ appId, initialMaxLiveWorkers: 3, sessions });
    const req = makePrepareRequest(appId, '1');

    // Prepare passes without prematurely evicting any idle session.
    const prepared = await coordinator.prepare(req, { sourceProofVerified: true });
    expect(prepared).toMatchObject({ ok: true, operation: { state: 'prepared' } });
    expect(oldestIdle.worker).not.toBeNull();
    expect(newerIdle.worker).not.toBeNull();

    // Start (under bot turn mutation) safely suspends the oldest idle session and launches the new worker.
    const started = await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(req)));
    expect(started).toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(oldestIdle.worker).toBeNull();
    expect(newerIdle.worker).not.toBeNull();
    expect(busy.worker).not.toBeNull();
    expect(effects.worker).toHaveBeenCalledTimes(1);
    const liveCount = [...sessions.values()].filter(ds => !!ds.worker && !ds.worker.killed).length;
    expect(liveCount).toBe(3);
  });

  it('does not suspend any idle worker if a prepared launch is cancelled before start', async () => {
    const appId = 'cli_DlCancelNoEvict';
    const busy = makeSession(appId, 'busy-1', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle-1', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy-1', busy], ['idle-1', idle]]);
    const { coordinator } = createHarness({ appId, initialMaxLiveWorkers: 2, sessions });
    const req = makePrepareRequest(appId, '2');

    expect(await coordinator.prepare(req, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });
    expect(await withBotTurnMutation(appId, () => coordinator.cancel(req.dispatchId)))
      .toMatchObject({ ok: true, operation: { state: 'cancelled' } });
    expect(idle.worker).not.toBeNull();
    expect(busy.worker).not.toBeNull();
  });

  it('rejects with CAPACITY_UNAVAILABLE and never kills busy or protected sessions', async () => {
    const appId = 'cli_DlAllProtected';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const viewer = makeSession(appId, 'viewer', { screenStatus: 'idle' });
    recordTerminalViewerPresence(viewer.worker, true);
    const adopted = makeSession(appId, 'adopted', { screenStatus: 'idle', adoptedFrom: { tmuxTarget: 'u:0.1' } });
    const nonResumable = makeSession(appId, 'pty-only', { backendType: 'pty', screenStatus: 'idle' });
    const bgTask = makeSession(appId, 'bg-task', { screenStatus: 'idle', backgroundTaskCount: 1 });
    const delivering = makeSession(appId, 'delivering', { screenStatus: 'idle' });
    const finishDelivery = beginFinalOutputDelivery(delivering, 'turn-delivering');
    const sessions = new Map<string, DaemonSession>([
      ['busy', busy],
      ['viewer', viewer],
      ['adopted', adopted],
      ['pty-only', nonResumable],
      ['bg-task', bgTask],
      ['delivering', delivering],
    ]);
    try {
      const { coordinator, effects } = createHarness({ appId, initialMaxLiveWorkers: 6, sessions });
      const req = makePrepareRequest(appId, '3');

      const prepared = await coordinator.prepare(req, { sourceProofVerified: true });
      expect(prepared).toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });
      expect(effects.quota).not.toHaveBeenCalled();
      expect(effects.root).not.toHaveBeenCalled();
      expect(effects.worker).not.toHaveBeenCalled();
      for (const ds of sessions.values()) {
        expect(ds.worker).not.toBeNull();
      }
    } finally {
      finishDelivery();
    }
  });

  it('fails closed at start without burning quota or creating side effects if the sole idle session becomes busy after prepare', async () => {
    const appId = 'cli_DlBecameBusy';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle', idle]]);
    const { coordinator, admissionStore, effects } = createHarness({ appId, initialMaxLiveWorkers: 2, sessions });
    const req = makePrepareRequest(appId, '4');

    expect(await coordinator.prepare(req, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });

    // A normal user turn wakes the idle worker before start arrives.
    idle.lastScreenStatus = 'working';

    const started = await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(req)));
    expect(started).toMatchObject({ ok: true, operation: { state: 'failed', errorCode: 'CAPACITY_UNAVAILABLE' } });
    expect(admissionStore.get(req.dispatchId)?.state).toBe('released');
    expect(effects.quota).not.toHaveBeenCalled();
    expect(effects.root).not.toHaveBeenCalled();
    expect(effects.session).not.toHaveBeenCalled();
    expect(effects.worker).not.toHaveBeenCalled();
    expect(idle.worker).not.toBeNull();
    expect(busy.worker).not.toBeNull();
  });

  it('reads live maxLiveWorkers after hot-reload instead of stale boot config', async () => {
    const appId = 'cli_DlLiveCapReload';
    const busy1 = makeSession(appId, 'busy-1', { screenStatus: 'working' });
    const busy2 = makeSession(appId, 'busy-2', { screenStatus: 'working' });
    const sessions = new Map<string, DaemonSession>([['busy-1', busy1], ['busy-2', busy2]]);
    const { coordinator, initialConfig } = createHarness({ appId, initialMaxLiveWorkers: 2, sessions });

    // At boot cap=2 with 2 busy workers → rejected.
    expect(await coordinator.prepare(makePrepareRequest(appId, '5'), { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });

    // Hot-reload cap to 3 without recreating the coordinator → now accepted without evicting anyone.
    hotReloadBotConfigSnapshot(appId, { ...initialConfig, maxLiveWorkers: 3 });
    const reqRaised = makePrepareRequest(appId, '6');
    expect(await coordinator.prepare(reqRaised, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });
    const started = await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqRaised)));
    expect(started).toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(busy1.worker).not.toBeNull();
    expect(busy2.worker).not.toBeNull();

    // Hot-reload cap down to 3 (now 3/3 busy) → next dispatch rejected.
    expect(await coordinator.prepare(makePrepareRequest(appId, '7'), { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });
  });

  it('prevents two concurrent prepares from over-committing the last reclaimable idle slot', async () => {
    const appId = 'cli_DlConcurrentPrepare';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle', idle]]);
    const gate = Promise.withResolvers<void>();
    let entered = 0;
    const bothInFlight = Promise.withResolvers<void>();

    const { coordinator } = createHarness({
      appId,
      initialMaxLiveWorkers: 2,
      sessions,
      resolveChatType: async () => {
        entered++;
        if (entered === 2) bothInFlight.resolve();
        await gate.promise;
        return 'group';
      },
    });

    const reqA = makePrepareRequest(appId, '8');
    const reqB = makePrepareRequest(appId, '9');
    const pA = coordinator.prepare(reqA, { sourceProofVerified: true });
    const pB = coordinator.prepare(reqB, { sourceProofVerified: true });
    await bothInFlight.promise;
    gate.resolve();
    const [resA, resB] = await Promise.all([pA, pB]);

    const successes = [resA, resB].filter(r => r.ok);
    const failures = [resA, resB].filter(r => !r.ok);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });
    expect(idle.worker).not.toBeNull();
  });

  it('keeps concurrent duplicate prepare for the same dispatchId idempotent', async () => {
    const appId = 'cli_DlDupPrepare';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle', idle]]);
    const gate = Promise.withResolvers<void>();
    let entered = 0;
    const bothInFlight = Promise.withResolvers<void>();

    const { coordinator } = createHarness({
      appId,
      initialMaxLiveWorkers: 2,
      sessions,
      resolveChatType: async () => {
        entered++;
        if (entered === 2) bothInFlight.resolve();
        await gate.promise;
        return 'group';
      },
    });

    const req = makePrepareRequest(appId, 'a');
    const p1 = coordinator.prepare(req, { sourceProofVerified: true });
    const p2 = coordinator.prepare(req, { sourceProofVerified: true });
    await bothInFlight.promise;
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ ok: true, operation: { state: 'prepared' } });
    expect(r2).toMatchObject({ ok: true, operation: { state: 'prepared' } });
  });

  it('blocks a concurrent prepare from stealing a reclaimed slot during the commit-to-fork window', async () => {
    const appId = 'cli_DlCommitWindow';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle', idle]]);
    const enteredEnsureRoot = Promise.withResolvers<void>();
    const releaseEnsureRoot = Promise.withResolvers<void>();

    const { coordinator } = createHarness({
      appId,
      initialMaxLiveWorkers: 2,
      sessions,
      onEnsureRoot: async () => {
        enteredEnsureRoot.resolve();
        await releaseEnsureRoot.promise;
        return 'om_root_a';
      },
    });

    const reqA = makePrepareRequest(appId, 'b');
    expect(await coordinator.prepare(reqA, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });

    const startPromise = withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqA)));
    await enteredEnsureRoot.promise;

    // At this exact instant: idle was reclaimed (liveCount=1 < cap=2) AND A's
    // admission is already committed, while A's worker has not forked yet.
    expect(idle.worker).toBeNull();
    const reqB = makePrepareRequest(appId, 'c');
    expect(await coordinator.prepare(reqB, { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });

    releaseEnsureRoot.resolve();
    expect(await startPromise).toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
  });

  it('avoids mutual starvation when two prepared launches lose one idle slot before start', async () => {
    const appId = 'cli_DlNoStarvation';
    const idle1 = makeSession(appId, 'idle-1', { lastMessageAt: NOW_MS - 90 * 60_000, screenStatus: 'idle' });
    const idle2 = makeSession(appId, 'idle-2', { lastMessageAt: NOW_MS - 60 * 60_000, screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['idle-1', idle1], ['idle-2', idle2]]);
    const { coordinator } = createHarness({ appId, initialMaxLiveWorkers: 2, sessions });

    const reqA = makePrepareRequest(appId, 'd', { directProtocol: 'v1' });
    const reqB = makePrepareRequest(appId, 'e', { directProtocol: 'v1' });
    expect(await coordinator.prepare(reqA, { sourceProofVerified: true })).toMatchObject({ ok: true });
    expect(await coordinator.prepare(reqB, { sourceProofVerified: true })).toMatchObject({ ok: true });
    expect(await withBotTurnMutation(appId, () => coordinator.reserveRoot(makeStartRequest(reqA))))
      .toMatchObject({ ok: true, operation: { state: 'root_reserved' } });
    expect(await withBotTurnMutation(appId, () => coordinator.reserveRoot(makeStartRequest(reqB))))
      .toMatchObject({ ok: true, operation: { state: 'root_reserved' } });

    // One idle session wakes up before start: A should still make progress using the remaining idle slot.
    idle1.lastScreenStatus = 'working';
    expect(await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqA))))
      .toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(idle2.worker).toBeNull();
    expect(idle1.worker).not.toBeNull();

    // B then observes 2/2 busy and fails cleanly without disturbing A or idle1.
    expect(await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqB))))
      .toMatchObject({ ok: true, operation: { state: 'failed', errorCode: 'CAPACITY_UNAVAILABLE' } });
    expect(idle1.worker).not.toBeNull();
  });

  it('ignores expired reservations and does not double-evict on idempotent start retry after worker fork', async () => {
    const appId = 'cli_DlExpiryAndRetry';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle1 = makeSession(appId, 'idle-1', { lastMessageAt: NOW_MS - 90 * 60_000, screenStatus: 'idle' });
    const idle2 = makeSession(appId, 'idle-2', { lastMessageAt: NOW_MS - 60 * 60_000, screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle-1', idle1], ['idle-2', idle2]]);
    const { coordinator, operationStore, effects, nowRef } = createHarness({ appId, initialMaxLiveWorkers: 3, sessions });

    // Prepare an operation that will expire without starting.
    const expiring = makePrepareRequest(appId, 'f', {
      expiresAt: new Date(NOW_MS + 10_000).toISOString(),
    });
    expect(await coordinator.prepare(expiring, { sourceProofVerified: true })).toMatchObject({ ok: true });

    // Advance past expiry: expired reservation must not block new prepares.
    nowRef.value = NOW_MS + 20_000;
    const req1 = makePrepareRequest(appId, '1', { expiresAt: new Date(NOW_MS + 60 * 60_000).toISOString() });
    const req2 = makePrepareRequest(appId, '2', { expiresAt: new Date(NOW_MS + 60 * 60_000).toISOString() });
    expect(await coordinator.prepare(req1, { sourceProofVerified: true })).toMatchObject({ ok: true });
    expect(await coordinator.prepare(req2, { sourceProofVerified: true })).toMatchObject({ ok: true });

    // Simulate a crash right after forkWorker BEFORE workerGeneration is saved on `starting`,
    // so retry must enter `ensureLaunchCapacity({ excludeSessionId })` instead of short-circuiting.
    const origTransition = operationStore.transition.bind(operationStore);
    let failOnce = true;
    vi.spyOn(operationStore, 'transition').mockImplementation(tx => {
      if (failOnce && tx.next.state === 'starting' && 'workerGeneration' in tx.next && tx.next.workerGeneration !== undefined) {
        failOnce = false;
        throw new Error('simulated crash before workerGeneration checkpoint');
      }
      return origTransition(tx);
    });
    await expect(withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(req1))))
      .rejects.toThrow('simulated crash before workerGeneration checkpoint');
    const savedTargetSessionId = (operationStore.get(req1.dispatchId) as { targetSessionId?: string })?.targetSessionId;
    expect(savedTargetSessionId).toBeTruthy();
    // Only idle-1 was reclaimed; idle-2 is still alive and req1's launched worker is already live.
    expect(idle1.worker).toBeNull();
    expect(idle2.worker).not.toBeNull();
    effects.ensureLaunchCapacity.mockClear();

    // Retry start(req1): must pass excludeSessionId and converge cleanly WITHOUT evicting idle-2.
    expect(await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(req1))))
      .toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(effects.ensureLaunchCapacity).toHaveBeenCalledWith({ excludeSessionId: savedTargetSessionId });
    expect(idle2.worker).not.toBeNull();
  });

  it('preserves slot reservation for a committed starting operation after transient failure and cleans up session if retry hits CAPACITY_UNAVAILABLE', async () => {
    const appId = 'cli_DlStartingReserve';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle', idle]]);
    let failWorkerOnce = true;
    const { coordinator, operationStore, effects } = createHarness({
      appId,
      initialMaxLiveWorkers: 2,
      sessions,
      onEnsureWorker: async () => {
        if (failWorkerOnce) {
          failWorkerOnce = false;
          throw new Error('transient spawn failure');
        }
        return { kickoffTurnId: 'turn-1', workerGeneration: 1 };
      },
    });

    const reqA = makePrepareRequest(appId, '1');
    expect(await coordinator.prepare(reqA, { sourceProofVerified: true })).toMatchObject({ ok: true });
    await expect(withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqA))))
      .rejects.toThrow('transient spawn failure');

    // A is now committed & starting with a workerless targetSessionId; idle was reclaimed (liveCount=1 < cap=2).
    const opA = operationStore.get(reqA.dispatchId) as { state: string; targetSessionId?: string };
    expect(opA.state).toBe('starting');
    expect(opA.targetSessionId).toBeTruthy();
    expect(idle.worker).toBeNull();

    // A new prepare(B) must see A's persisted starting reservation and must NOT steal A's freed slot.
    const reqB = makePrepareRequest(appId, '2');
    expect(await coordinator.prepare(reqB, { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });

    // If an external ordinary session takes the slot before A retries, A fails cleanly and cancels its workerless session.
    sessions.set('external-busy', makeSession(appId, 'external-busy', { screenStatus: 'working' }));
    const retry = await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqA)));
    expect(retry).toMatchObject({ ok: true, operation: { state: 'failed', errorCode: 'CAPACITY_UNAVAILABLE' } });
    expect(effects.cancelSession).toHaveBeenCalledWith(reqA.dispatchId, opA.targetSessionId);
  });

  it('isolates corrupt unrelated operation records during prepare capacity reservation scan', async () => {
    const appId = 'cli_DlCorruptOpScan';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle', idle]]);
    const { coordinator, operationStore } = createHarness({ appId, initialMaxLiveWorkers: 2, sessions });

    const req1 = makePrepareRequest(appId, '1');
    expect(await coordinator.prepare(req1, { sourceProofVerified: true })).toMatchObject({ ok: true });

    const origGet = operationStore.get.bind(operationStore);
    vi.spyOn(operationStore, 'get').mockImplementation(id => {
      if (id === req1.dispatchId) throw new Error('corrupt unrelated operation');
      return origGet(id);
    });

    const req2 = makePrepareRequest(appId, '2');
    expect(await coordinator.prepare(req2, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });
  });

  it('fails closed when reservation batch scan throws and skips disk scans when maxLiveWorkers <= 0', async () => {
    const appId = 'cli_DlScanFailClosed';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle', idle]]);
    const { coordinator, admissionStore, operationStore, initialConfig } = createHarness({
      appId,
      initialMaxLiveWorkers: 2,
      sessions,
    });

    // Whole admission batch unreadable -> fail-closed with CAPACITY_UNAVAILABLE (do NOT assume 0 reservations).
    const listAuthSpy = vi.spyOn(admissionStore, 'listAuthorized').mockImplementation(() => {
      throw new Error('EIO reading admission directory');
    });
    expect(await coordinator.prepare(makePrepareRequest(appId, '1'), { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });
    listAuthSpy.mockRestore();

    // Whole operation batch unreadable -> fail-closed with CAPACITY_UNAVAILABLE.
    const listRecSpy = vi.spyOn(operationStore, 'listRecoverable').mockImplementation(() => {
      throw new Error('EIO reading operation directory');
    });
    expect(await coordinator.prepare(makePrepareRequest(appId, '2'), { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });
    listRecSpy.mockRestore();

    // Unlimited cap (maxLiveWorkers <= 0) -> skip BOTH reservation directory scans completely.
    hotReloadBotConfigSnapshot(appId, { ...initialConfig, maxLiveWorkers: 0 });
    const authScan = vi.spyOn(admissionStore, 'listAuthorized');
    const opScan = vi.spyOn(operationStore, 'listRecoverable');
    expect(await coordinator.prepare(makePrepareRequest(appId, '3'), { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });
    expect(authScan).not.toHaveBeenCalled();
    expect(opScan).not.toHaveBeenCalled();
  });

  it('isolates a single corrupt admission json file on disk while preserving other valid reservations', async () => {
    const appId = 'cli_DlCorruptAdmissionFile';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle', idle]]);
    const { coordinator, admissionStore, dataDir } = createHarness({
      appId,
      initialMaxLiveWorkers: 2,
      sessions,
    });

    // Valid reservation consumes the 1 reclaimable slot.
    expect(await coordinator.prepare(makePrepareRequest(appId, '1'), { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });

    // Plant a corrupt receipt JSON next to the valid receipt.
    const { createHash } = await import('node:crypto');
    const ownerHash = createHash('sha256').update(appId).digest('hex');
    writeFileSync(join(dataDir, 'dispatch-launch', 'admissions', ownerHash, `dl_${'e'.repeat(32)}.json`), '{corrupt');

    // listAuthorized skips the corrupt file and still retains the valid reservation -> next prepare sees 1 reserved slot and is rejected.
    expect(admissionStore.listAuthorized()).toHaveLength(1);
    expect(await coordinator.prepare(makePrepareRequest(appId, '2'), { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });
  });

  it('isolates a real corrupt operation json file on disk during listRecoverable and prepare reservation scan', async () => {
    const appId = 'cli_DlCorruptOpFile';
    const busy = makeSession(appId, 'busy', { screenStatus: 'working' });
    const idle = makeSession(appId, 'idle', { screenStatus: 'idle' });
    const sessions = new Map<string, DaemonSession>([['busy', busy], ['idle', idle]]);
    let failWorkerOnce = true;
    const { coordinator, operationStore, dataDir } = createHarness({
      appId,
      initialMaxLiveWorkers: 2,
      sessions,
      onEnsureWorker: async () => {
        if (failWorkerOnce) {
          failWorkerOnce = false;
          throw new Error('transient spawn failure');
        }
        return { kickoffTurnId: 'turn-1', workerGeneration: 1 };
      },
    });

    // Put req1 into committed `starting` (reserving the sole remaining slot after idle is reclaimed).
    const req1 = makePrepareRequest(appId, '1');
    expect(await coordinator.prepare(req1, { sourceProofVerified: true })).toMatchObject({ ok: true });
    await expect(withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(req1))))
      .rejects.toThrow('transient spawn failure');

    // Plant a real corrupt operation JSON file directly in the operation store directory.
    const { createHash } = await import('node:crypto');
    const ownerHash = createHash('sha256').update(appId).digest('hex');
    writeFileSync(
      join(dataDir, 'dispatch-launch', 'operations', ownerHash, `dl_${'f'.repeat(32)}.json`),
      '{not-valid-json',
    );

    // listRecoverable isolates the corrupt file and still preserves the valid `starting` operation.
    expect(operationStore.listRecoverable().map(op => op.dispatchId)).toEqual([req1.dispatchId]);
    // Because req1's valid starting reservation is preserved (and idle was reclaimed), req2 must NOT steal the slot.
    expect(await coordinator.prepare(makePrepareRequest(appId, '2'), { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });
  });

  it.each(['direct', 'topicStart'] as const)(
    'retries unstarted cleanup without entering settleWorkerAttempt or re-injecting kickoff for %s launches',
    async mode => {
      const appId = mode === 'direct' ? 'cli_DlCleanupRetryDirect' : 'cli_DlCleanupRetryTopic';
      let cleanupOk = false;

      const baseReq = makePrepareRequest(appId, mode === 'direct' ? 'a' : 'b', {
        ...(mode === 'direct' ? { directProtocol: 'v1' as const } : {}),
      });
      const req: DispatchLaunchPrepareRequestV1 = mode === 'topicStart'
        ? {
            ...baseReq,
            kickoff: canonicalizeDispatchLaunchKickoff({
              ...baseReq.kickoff.payload,
              topicStart: { rootMessageId: 'om_existing_topic', workingDir: '/repo' },
            }),
          }
        : baseReq;

      const dataDir = mkdtempSync(join(tmpdir(), `dispatch-cleanup-retry-${mode}-`));
      const opStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: appId });
      const admStore = createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: appId });
      let sessionClosed = false;
      const cancelSpy = vi.fn(async () => {
        if (!cleanupOk) return false;
        sessionClosed = true;
        return true;
      });
      const workerSpy = vi.fn(async () => {
        throw new DispatchLaunchCapacityUnavailableError('cap dropped before fork');
      });
      const settleDirectSpy = vi.fn(async () => {});
      const localCoord = createDispatchLaunchTargetCoordinator({
        target: { larkAppId: appId, cliId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'high', policy: TEST_POLICY },
        operationStore: opStore,
        admissionStore: admStore,
        now: () => new Date(NOW_MS),
        resolveIdentity: () => TEST_IDENTITY,
        resolveWorkingDir: () => '/repo',
        resolveTopicStart: async () => ({ ok: true as const, workingDir: '/repo' }),
        resolveChatType: async () => 'group',
        capacityAvailable: () => true,
        ensureLaunchCapacity: () => true,
        inspectLaunchSession: () => (sessionClosed ? { kind: 'absent' } : { kind: 'unstarted', sessionId: `unstarted-${mode}` }),
        resolveSourceOpenId: async () => 'ou_source',
        authorizeTalk: () => ({ allowed: true, reason: 'chatGrant' }),
        consumeQuotaOnce: async () => ({ allow: true }),
        ensureRoot: async () => 'om_reserved_root',
        ensureSession: async () => ({ sessionId: `unstarted-${mode}` }),
        ensureWorker: workerSpy,
        cancelSession: cancelSpy,
        verifyDirectBinding: () => true,
        settleDirectFailure: settleDirectSpy,
      });

      expect(await localCoord.prepare(req, { sourceProofVerified: true })).toMatchObject({ ok: true });
      const startReq = makeStartRequest(req);
      if (mode === 'direct') {
        expect(await localCoord.reserveRoot(startReq)).toMatchObject({ ok: true, operation: { state: 'root_reserved' } });
      }

      // 1st start attempt: kickoffTurnId is pre-stamped, ensureWorker throws pre-fork capacity error,
      // cancelSession returns false -> operation persists unstartedCleanupPending: true and returns INTERNAL_ERROR.
      expect(await localCoord.start(startReq)).toMatchObject({ ok: false, errorCode: 'INTERNAL_ERROR' });
      expect(opStore.get(req.dispatchId)).toMatchObject({
        state: 'starting',
        unstartedCleanupPending: true,
      });
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(workerSpy).toHaveBeenCalledTimes(1);

      // 2nd start retry while cleanup still fails -> MUST retry cancelSession, MUST NOT become delivery_unknown or re-call ensureWorker!
      expect(await localCoord.start(startReq)).toMatchObject({ ok: false, errorCode: 'INTERNAL_ERROR' });
      expect(opStore.get(req.dispatchId)).toMatchObject({
        state: 'starting',
        unstartedCleanupPending: true,
      });
      expect(cancelSpy).toHaveBeenCalledTimes(2);
      expect(workerSpy).toHaveBeenCalledTimes(1);

      // 3rd attempt via recover() once cleanup succeeds -> closes orphan cleanly and settles to failed(CAPACITY_UNAVAILABLE), NOT delivery_unknown!
      cleanupOk = true;
      await localCoord.recover();
      expect(cancelSpy).toHaveBeenCalledTimes(3);
      expect(workerSpy).toHaveBeenCalledTimes(1);
      expect(opStore.get(req.dispatchId)).toMatchObject({
        state: 'failed',
        errorCode: 'CAPACITY_UNAVAILABLE',
      });
      expect('unstartedCleanupPending' in (opStore.get(req.dispatchId) ?? {})).toBe(false);
      if (mode === 'direct') {
        expect(settleDirectSpy).toHaveBeenCalledWith(expect.objectContaining({
          state: 'failed',
          errorCode: 'CAPACITY_UNAVAILABLE',
        }));
      }
    },
  );

  it('distinguishes unstarted orphan sessions from already-started cold sessions and preserves retry on cleanup failure', async () => {
    const appId = 'cli_DlSessionEvidence';
    const busy1 = makeSession(appId, 'busy-1', { screenStatus: 'working' });
    const busy2 = makeSession(appId, 'busy-2', { screenStatus: 'working' });
    const sessions = new Map<string, DaemonSession>([['busy-1', busy1], ['busy-2', busy2]]);

    // Case A: session created before targetSessionId persisted, retry lacks capacity -> unstarted session is closed.
    let evidence: DispatchLaunchSessionEvidence = { kind: 'unstarted', sessionId: 'orphan-unpersisted' };
    let cleanupResult = true;
    const { coordinator, operationStore, effects } = createHarness({
      appId,
      initialMaxLiveWorkers: 3,
      sessions,
      inspectLaunchSession: () => evidence,
      cancelSession: async () => cleanupResult,
      onEnsureWorker: async () => {
        throw new DispatchLaunchCapacityUnavailableError('cap dropped before fork');
      },
    });

    const reqA = makePrepareRequest(appId, 'a');
    expect(await coordinator.prepare(reqA, { sourceProofVerified: true })).toMatchObject({ ok: true });
    // Cleanup refused first -> keeps operation in `starting` (retryable) and returns INTERNAL_ERROR.
    cleanupResult = false;
    expect(await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqA))))
      .toMatchObject({ ok: false, errorCode: 'INTERNAL_ERROR' });
    expect(operationStore.get(reqA.dispatchId)?.state).toBe('starting');

    // Retry once cleanup succeeds -> closes unstarted session and settles to CAPACITY_UNAVAILABLE.
    cleanupResult = true;
    expect(await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqA))))
      .toMatchObject({ ok: true, operation: { state: 'failed', errorCode: 'CAPACITY_UNAVAILABLE' } });
    expect(effects.cancelSession).toHaveBeenCalledWith(reqA.dispatchId, 'orphan-unpersisted');

    // Case B: already-started session (e.g. forked with workerGeneration=1, then turned cold before checkpoint) -> NEVER closed, reconciled to awaiting_proof.
    const reqB = makePrepareRequest(appId, 'b');
    expect(await coordinator.prepare(reqB, { sourceProofVerified: true })).toMatchObject({ ok: true });
    evidence = { kind: 'started', sessionId: 'cold-started-session', workerGeneration: 1 };
    effects.cancelSession.mockClear();
    const resB = await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqB)));
    expect(resB).toMatchObject({
      ok: true,
      operation: { state: 'awaiting_proof', workerGeneration: 1 },
    });
    expect(effects.cancelSession).not.toHaveBeenCalled();

    // Case C: started evidence without recoverable positive workerGeneration -> NEVER closed, marked DELIVERY_UNKNOWN.
    const reqC = makePrepareRequest(appId, 'c');
    expect(await coordinator.prepare(reqC, { sourceProofVerified: true })).toMatchObject({ ok: true });
    evidence = { kind: 'started', sessionId: 'started-no-gen' };
    effects.cancelSession.mockClear();
    expect(await withBotTurnMutation(appId, () => coordinator.start(makeStartRequest(reqC))))
      .toMatchObject({ ok: true, operation: { state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' } });
    expect(effects.cancelSession).not.toHaveBeenCalled();
  });
});
