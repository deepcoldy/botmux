import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const larkMocks = vi.hoisted(() => ({
  getChatModeStrict: vi.fn(async () => 'group' as const),
  listCurrentChatBotMembers: vi.fn(async () => []),
  resolveCurrentChatBotOpenIdsByLarkAppIds: vi.fn(async (_app: string, _chat: string, ids: string[]) => ({
    ok: true as const,
    mappings: ids.map(id => ({ larkAppId: id, subjectOpenId: `ou_${id}`, botName: id })),
  })),
  sendMessage: vi.fn(async () => 'om_daemon_root'),
}));

const sessionManagerMocks = vi.hoisted(() => ({
  getAvailableBots: vi.fn(async () => [] as Array<{ name: string; openId: string; appId?: string }>),
}));

const workerPoolMocks = vi.hoisted(() => ({
  forkWorker: vi.fn(),
}));

vi.mock('../src/core/session-manager.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-manager.js')>(),
  getAvailableBots: sessionManagerMocks.getAvailableBots,
}));

vi.mock('../src/core/worker-pool.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-pool.js')>(),
  forkWorker: workerPoolMocks.forkWorker,
}));

vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  getChatModeStrict: larkMocks.getChatModeStrict,
  listCurrentChatBotMembers: larkMocks.listCurrentChatBotMembers,
  resolveCurrentChatBotOpenIdsByLarkAppIds: larkMocks.resolveCurrentChatBotOpenIdsByLarkAppIds,
  sendMessage: larkMocks.sendMessage,
}));

import {
  __testOnly_resetBotRegistry,
  getBot,
  hotReloadBotConfigSnapshot,
  registerBot,
  type BotConfig,
} from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { __testOnly_resetBotTurnMutationGates, withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import {
  DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  DISPATCH_LAUNCH_SCHEMA_VERSION,
  canonicalizeDispatchLaunchKickoff,
  dispatchLaunchIdentityDigest,
  type DispatchLaunchPrepareRequestV1,
} from '../src/core/dispatch-launch-contract.js';
import { resolveDispatchLaunchIdentity } from '../src/core/dispatch-launch-identity.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_setSuspendBackingVerifier } from '../src/core/worker-pool.js';
import {
  __testOnly_activeSessions as daemonActiveSessions,
  createDaemonDispatchLaunchTarget,
} from '../src/daemon.js';
import * as sessionStore from '../src/services/session-store.js';

const APP = 'cli_DaemonCapTest';
const SOURCE_APP = 'cli_SourceBotTest';
const originalDataDir = config.session.dataDir;
let sandbox: string;
let rootSeq = 0;

function makeLiveSession(
  larkAppId: string,
  sessionId: string,
  screenStatus: 'idle' | 'working',
  lastMessageAt: number,
): DaemonSession {
  return {
    session: {
      sessionId,
      status: 'active',
      title: sessionId,
      cliId: 'codex',
      lastMessageAt: new Date(lastMessageAt).toISOString(),
    },
    initConfig: { backendType: 'tmux' },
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
    workerGeneration: 1,
    larkAppId,
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: lastMessageAt,
    lastMessageAt,
    lastScreenStatus: screenStatus,
    exitEventEmitted: false,
  } as unknown as DaemonSession;
}

function makeRequest(hex: string): DispatchLaunchPrepareRequestV1 {
  return {
    schemaVersion: DISPATCH_LAUNCH_SCHEMA_VERSION,
    protocol: 'v1',
    dispatchId: `dl_${hex.repeat(32)}`,
    source: { larkAppId: SOURCE_APP, sessionId: 'source-session', turnId: `turn-${hex}` },
    targetLarkAppId: APP,
    chatId: 'oc_chat',
    kickoff: canonicalizeDispatchLaunchKickoff({
      title: `Task ${hex}`,
      brief: `Brief ${hex}`,
      sourceDisplay: 'SourceBot',
      targetLarkAppId: APP,
    }),
    requestedOverride: { model: 'gpt-5.6-sol' },
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  };
}

function makeBotConfig(maxLiveWorkers: number): BotConfig {
  return {
    larkAppId: APP,
    larkAppSecret: 'secret',
    cliId: 'codex',
    model: 'gpt-5.6-sol',
    backendType: 'tmux',
    workingDir: sandbox,
    openChat: true,
    maxLiveWorkers,
    dispatchLaunchPolicy: {
      schemaVersion: DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
      enabled: true,
      allowedSourceAppIds: [SOURCE_APP],
      allowedModels: ['gpt-5.6-sol'],
      allowedReasoningEfforts: [],
    },
  } as BotConfig;
}

function startBodyFor(req: DispatchLaunchPrepareRequestV1) {
  const liveIdentity = resolveDispatchLaunchIdentity(getBot(APP).config, false);
  return {
    schemaVersion: 1 as const,
    protocol: 'v1' as const,
    dispatchId: req.dispatchId,
    kickoffDigest: req.kickoff.digest,
    policyDigest: liveIdentity.policyDigest,
    launchIdentityDigest: dispatchLaunchIdentityDigest(liveIdentity),
  };
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'dispatch-daemon-cap-'));
  config.session.dataDir = sandbox;
  rootSeq = 0;
  daemonActiveSessions.clear();
  __testOnly_resetBotRegistry();
  __testOnly_resetBotTurnMutationGates();
  __testOnly_setSuspendBackingVerifier(() => true);
  sessionStore.init(APP);
  larkMocks.sendMessage.mockReset();
  larkMocks.sendMessage.mockImplementation(async () => `om_daemon_root_${++rootSeq}`);
  sessionManagerMocks.getAvailableBots.mockReset();
  sessionManagerMocks.getAvailableBots.mockResolvedValue([]);
  workerPoolMocks.forkWorker.mockReset();
  workerPoolMocks.forkWorker.mockImplementation((ds: DaemonSession, _input: unknown, _ctx: unknown, opts?: { onAdmission?: (state: 'accepted' | 'deferred' | 'rejected') => void }) => {
    ds.worker = { killed: false, send: vi.fn(), once: vi.fn(), kill: vi.fn() } as unknown as DaemonSession['worker'];
    ds.workerGeneration = ds.session.workerGeneration = 1;
    opts?.onAdmission?.('accepted');
    return true;
  });
});

afterEach(() => {
  daemonActiveSessions.clear();
  __testOnly_resetBotRegistry();
  __testOnly_setSuspendBackingVerifier();
  config.session.dataDir = originalDataDir;
  rmSync(sandbox, { recursive: true, force: true });
});

describe('createDaemonDispatchLaunchTarget live maxLiveWorkers and idle capacity wiring', () => {
  it('uses live getBot().config.maxLiveWorkers and reclaims idle sessions at start without hitting real Feishu APIs', async () => {
    const initial = makeBotConfig(2);
    registerBot(initial);
    getBot(APP).resolvedAllowedUsers = ['*'];
    const coordinator = createDaemonDispatchLaunchTarget(initial);

    const now = Date.now();
    const busy1 = makeLiveSession(APP, 'busy-1', 'working', now - 120_000);
    const busy2 = makeLiveSession(APP, 'busy-2', 'working', now - 60_000);
    daemonActiveSessions.set('busy-1', busy1);
    daemonActiveSessions.set('busy-2', busy2);

    // 2/2 busy at boot cap=2 → CAPACITY_UNAVAILABLE.
    expect(await coordinator.prepare(makeRequest('1'), { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'CAPACITY_UNAVAILABLE' });

    // Hot-reload maxLiveWorkers to 3 without recreating coordinator → now allowed!
    hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 3 });
    expect(await coordinator.prepare(makeRequest('2'), { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });

    // Hot-reload maxLiveWorkers back to 2 while one worker turns idle → allowed via idle reclaim!
    hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 2 });
    await coordinator.cancel(`dl_${'2'.repeat(32)}`);
    busy2.lastScreenStatus = 'idle';
    const req3 = makeRequest('3');
    expect(await coordinator.prepare(req3, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });
    expect(busy2.worker).not.toBeNull();

    const started3 = await withBotTurnMutation(APP, () => coordinator.start(startBodyFor(req3)));
    expect(started3).toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(busy2.worker).toBeNull();
    expect(busy1.worker).not.toBeNull();
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(sessionManagerMocks.getAvailableBots).toHaveBeenCalledTimes(1);
  });

  it('refuses over-cap fork and cleans up unstarted session when maxLiveWorkers is hot-lowered during getAvailableBots', async () => {
    const initial = makeBotConfig(2);
    registerBot(initial);
    getBot(APP).resolvedAllowedUsers = ['*'];
    const coordinator = createDaemonDispatchLaunchTarget(initial);

    const now = Date.now();
    const busy1 = makeLiveSession(APP, 'busy-1', 'working', now - 120_000);
    const idle1 = makeLiveSession(APP, 'idle-1', 'idle', now - 90_000);
    daemonActiveSessions.set('busy-1', busy1);
    daemonActiveSessions.set('idle-1', idle1);

    const enteredBotsLookup = Promise.withResolvers<void>();
    const releaseBotsLookup = Promise.withResolvers<void>();
    sessionManagerMocks.getAvailableBots.mockImplementation(async () => {
      enteredBotsLookup.resolve();
      await releaseBotsLookup.promise;
      return [];
    });

    const req = makeRequest('4');
    expect(await coordinator.prepare(req, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });

    const startPromise = withBotTurnMutation(APP, () => coordinator.start(startBodyFor(req)));
    await enteredBotsLookup.promise;

    // Initial reclaim suspended idle-1 (live=1 < cap=2). Now hot-lower cap to 1 while busy-1 is still working.
    expect(idle1.worker).toBeNull();
    hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 1 });
    releaseBotsLookup.resolve();

    const started = await startPromise;
    expect(started).toMatchObject({ ok: true, operation: { state: 'failed', errorCode: 'CAPACITY_UNAVAILABLE' } });
    expect(workerPoolMocks.forkWorker).not.toHaveBeenCalled();
    expect(busy1.worker).not.toBeNull();
    // Unstarted session created before getAvailableBots must be cleanly closed, not orphaned as active/queued.
    const remainingActive = sessionStore.listSessionsStrict().filter(
      s => s.status === 'active' && s.dispatchLaunchId === req.dispatchId,
    );
    expect(remainingActive).toEqual([]);
  });

  it('reclaims a newly needed idle session before fork if maxLiveWorkers is hot-lowered during getAvailableBots and another idle exists', async () => {
    const initial = makeBotConfig(3);
    registerBot(initial);
    getBot(APP).resolvedAllowedUsers = ['*'];
    const coordinator = createDaemonDispatchLaunchTarget(initial);

    const now = Date.now();
    const busy1 = makeLiveSession(APP, 'busy-1', 'working', now - 120_000);
    const idle1 = makeLiveSession(APP, 'idle-1', 'idle', now - 90_000);
    daemonActiveSessions.set('busy-1', busy1);
    daemonActiveSessions.set('idle-1', idle1);

    const enteredBotsLookup = Promise.withResolvers<void>();
    const releaseBotsLookup = Promise.withResolvers<void>();
    sessionManagerMocks.getAvailableBots.mockImplementation(async () => {
      enteredBotsLookup.resolve();
      await releaseBotsLookup.promise;
      return [];
    });

    const req = makeRequest('5');
    expect(await coordinator.prepare(req, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });

    const startPromise = withBotTurnMutation(APP, () => coordinator.start(startBodyFor(req)));
    await enteredBotsLookup.promise;

    // Under initial cap=3, live=2 so nothing was reclaimed yet. Hot-lower cap to 2 -> pre-fork reclaim parks idle-1 and allows fork!
    expect(idle1.worker).not.toBeNull();
    hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 2 });
    releaseBotsLookup.resolve();

    const started = await startPromise;
    expect(started).toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(idle1.worker).toBeNull();
    expect(busy1.worker).not.toBeNull();
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    const liveCount = [...daemonActiveSessions.values()].filter(ds => !!ds.worker && !ds.worker.killed).length;
    expect(liveCount).toBe(2);
  });

  it('never closes an already-started cold session on CAPACITY_UNAVAILABLE retry, while closing an unpersisted unstarted orphan', async () => {
    const initial = makeBotConfig(2);
    registerBot(initial);
    getBot(APP).resolvedAllowedUsers = ['*'];
    const coordinator = createDaemonDispatchLaunchTarget(initial);

    const now = Date.now();
    const busy1 = makeLiveSession(APP, 'busy-1', 'working', now - 120_000);
    const idle1 = makeLiveSession(APP, 'idle-1', 'idle', now - 90_000);
    daemonActiveSessions.set('busy-1', busy1);
    daemonActiveSessions.set('idle-1', idle1);

    // Prepare + start, but fail inside forkWorker BEFORE it runs once -> leaves unstarted session when cap later fills?
    // Better: create an already-started session whose worker went cold (workerGeneration=1, cliSessionId set),
    // with operation still in `starting` without `workerGeneration`.
    const reqStarted = makeRequest('6');
    expect(await coordinator.prepare(reqStarted, { sourceProofVerified: true })).toMatchObject({ ok: true });
    // Simulate forkWorker succeeding and stamping cliSessionId + workerGeneration, then throwing before coordinator persists workerGeneration.
    workerPoolMocks.forkWorker.mockImplementationOnce((ds: DaemonSession, _input: unknown, _ctx: unknown, opts?: { onAdmission?: (state: 'accepted' | 'deferred' | 'rejected') => void }) => {
      ds.workerGeneration = ds.session.workerGeneration = 1;
      ds.session.cliSessionId = 'cli-session-real-1';
      ds.session.suspendedColdResume = true;
      sessionStore.updateSession(ds.session);
      // Worker already went cold (worker=null), causing ensureWorker to throw after stamping runtime evidence.
      ds.worker = null;
      opts?.onAdmission?.('rejected');
      return false;
    });
    await expect(withBotTurnMutation(APP, () => coordinator.start(startBodyFor(reqStarted))))
      .rejects.toThrow('dispatch launch worker was not synchronously admitted');

    // Fill the bot to 2/2 busy so the retry hits CAPACITY_UNAVAILABLE.
    daemonActiveSessions.set('busy-2', makeLiveSession(APP, 'busy-2', 'working', now - 30_000));
    const retried = await withBotTurnMutation(APP, () => coordinator.start(startBodyFor(reqStarted)));
    expect(retried).toMatchObject({
      ok: true,
      operation: { state: 'awaiting_proof', workerGeneration: 1 },
    });
    // The real started session MUST still be active in sessionStore!
    const startedSession = sessionStore.listSessionsStrict().find(
      s => s.dispatchLaunchId === reqStarted.dispatchId,
    );
    expect(startedSession?.status).toBe('active');
    expect(startedSession?.cliSessionId).toBe('cli-session-real-1');

    // Window (a): unstarted session exists in sessionStore with dispatchLaunchId+queued,
    // while the operation row is in `starting` WITHOUT `targetSessionId`.
    const reqOrphan = makeRequest('7');
    hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 3 });
    expect(await coordinator.prepare(reqOrphan, { sourceProofVerified: true })).toMatchObject({ ok: true });
    // Create the unstarted session directly as if ensureSession succeeded right before a crash prior to targetSessionId CAS.
    const orphanSession = sessionStore.createDispatchLaunchSession({
      dispatchId: reqOrphan.dispatchId,
      chatId: reqOrphan.chatId,
      rootMessageId: 'om_orphan_root',
      title: 'Orphan',
      chatType: 'group',
      workingDir: sandbox,
      larkAppId: APP,
      sandbox: undefined,
      guestToolPolicy: undefined,
      requestedOverride: reqOrphan.requestedOverride,
      effectiveOverride: { model: 'gpt-5.6-sol' },
      createdAt: new Date(now).toISOString(),
      expiresAt: reqOrphan.expiresAt,
    });
    orphanSession.queued = true;
    sessionStore.updateSession(orphanSession);
    // Drop cap back to 2 (2/2 busy) -> start hits CAPACITY_UNAVAILABLE and MUST close the unpersisted orphan!
    hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 2 });
    const orphanResult = await withBotTurnMutation(APP, () => coordinator.start(startBodyFor(reqOrphan)));
    expect(orphanResult).toMatchObject({ ok: true, operation: { state: 'failed', errorCode: 'CAPACITY_UNAVAILABLE' } });
    expect(sessionStore.getSession(orphanSession.sessionId)?.status).toBe('closed');
  });
});
