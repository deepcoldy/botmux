import { EventEmitter } from 'node:events';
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
  sendMessage: vi.fn(async () => 'om_retry_root'),
}));

const sessionManagerMocks = vi.hoisted(() => ({
  getAvailableBots: vi.fn(async () => [] as Array<{ name: string; openId: string; appId?: string }>),
}));

vi.mock('../src/core/session-manager.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-manager.js')>(),
  getAvailableBots: sessionManagerMocks.getAvailableBots,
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
import {
  __testOnly_setSuspendBackingVerifier,
  __testOnly_setWorkerSpawner,
  initWorkerPool,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import { createDispatchLaunchOperationStore } from '../src/core/dispatch-launch-operation-store.js';
import {
  markTransientWorkerSpawnError,
  withTransientWorkerSpawnRetry,
} from '../src/core/worker-spawn-retry.js';
import {
  __testOnly_activeSessions as daemonActiveSessions,
  createDaemonDispatchLaunchTarget,
} from '../src/daemon.js';
import * as sessionStore from '../src/services/session-store.js';

const APP = 'cli_SpawnRetryCap';
const SOURCE_APP = 'cli_SourceRetryCap';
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

function makeFakeChildProcess() {
  const child = new EventEmitter() as unknown as ReturnType<typeof import('../src/core/self-spawn.js').spawnWorker>;
  Object.assign(child, {
    pid: 42424,
    killed: false,
    connected: true,
    exitCode: null,
    signalCode: null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    send: vi.fn(() => true),
    kill: vi.fn(() => {
      (child as { killed: boolean }).killed = true;
      return true;
    }),
    disconnect: vi.fn(),
    unref: vi.fn(),
  });
  return child;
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
  sandbox = mkdtempSync(join(tmpdir(), 'dispatch-spawn-retry-cap-'));
  config.session.dataDir = sandbox;
  rootSeq = 0;
  daemonActiveSessions.clear();
  setActiveSessionsRegistry(daemonActiveSessions);
  __testOnly_resetBotRegistry();
  __testOnly_resetBotTurnMutationGates();
  __testOnly_setSuspendBackingVerifier(() => true);
  __testOnly_setWorkerSpawner(undefined);
  sessionStore.init(APP);
  initWorkerPool({
    sessionReply: async () => 'om_noop',
    getSessionWorkingDir: () => sandbox,
    getActiveCount: () => daemonActiveSessions.size,
    closeSession: async () => ({ ok: true }),
  } as never);
  larkMocks.sendMessage.mockReset();
  larkMocks.sendMessage.mockImplementation(async () => `om_retry_root_${++rootSeq}`);
  sessionManagerMocks.getAvailableBots.mockReset();
  sessionManagerMocks.getAvailableBots.mockResolvedValue([]);
});

afterEach(() => {
  __testOnly_setWorkerSpawner(undefined);
  __testOnly_setSuspendBackingVerifier();
  daemonActiveSessions.clear();
  __testOnly_resetBotRegistry();
  config.session.dataDir = originalDataDir;
  rmSync(sandbox, { recursive: true, force: true });
});

describe('dispatch launch real forkWorker spawn-retry capacity boundaries', () => {
  it('treats synchronous ETXTBSY spawn failure as unstarted (not awaiting_proof) when cap drops during backoff', async () => {
    const initial = makeBotConfig(2);
    registerBot(initial);
    getBot(APP).resolvedAllowedUsers = ['*'];
    const coordinator = createDaemonDispatchLaunchTarget(initial);

    const now = Date.now();
    const busy1 = makeLiveSession(APP, 'busy-1', 'working', now - 120_000);
    daemonActiveSessions.set('busy-1', busy1);

    let spawnAttempts = 0;
    __testOnly_setWorkerSpawner(() => {
      spawnAttempts++;
      // Hot-lower cap to 1 while backoff timer runs after synchronous ETXTBSY (0 children created).
      setTimeout(() => {
        hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 1 });
      }, 20);
      throw Object.assign(new Error('spawn ETXTBSY'), { code: 'ETXTBSY' });
    });

    const req = makeRequest('1');
    expect(await coordinator.prepare(req, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });

    const started = await withBotTurnMutation(APP, () => coordinator.start(startBodyFor(req)));
    // Must fail with CAPACITY_UNAVAILABLE (NEVER promoted to awaiting_proof solely from pre-spawn workerGeneration=1).
    expect(started).toMatchObject({ ok: true, operation: { state: 'failed', errorCode: 'CAPACITY_UNAVAILABLE' } });
    expect(spawnAttempts).toBe(1);
    expect(busy1.worker).not.toBeNull();
    // The unstarted session must be cleanly closed — no active/queued orphan left behind.
    const orphan = sessionStore.listSessionsStrict().find(
      s => s.status === 'active' && s.dispatchLaunchId === req.dispatchId,
    );
    expect(orphan).toBeUndefined();

    // Raising cap back to 3 allows a fresh dispatch to spawn cleanly.
    hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 3 });
    __testOnly_setWorkerSpawner(() => makeFakeChildProcess());
    const req2 = makeRequest('2');
    expect(await coordinator.prepare(req2, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });
    const started2 = await withBotTurnMutation(APP, () => coordinator.start(startBodyFor(req2)));
    expect(started2).toMatchObject({ ok: true, operation: { state: 'awaiting_proof', workerGeneration: 1 } });
  });

  it('awaits post-backoff idle reclaim when cap drops during ETXTBSY backoff and another idle session exists', async () => {
    const initial = makeBotConfig(3);
    registerBot(initial);
    getBot(APP).resolvedAllowedUsers = ['*'];
    const coordinator = createDaemonDispatchLaunchTarget(initial);

    const now = Date.now();
    const busy1 = makeLiveSession(APP, 'busy-1', 'working', now - 120_000);
    const idle1 = makeLiveSession(APP, 'idle-1', 'idle', now - 90_000);
    daemonActiveSessions.set('busy-1', busy1);
    daemonActiveSessions.set('idle-1', idle1);

    let spawnAttempts = 0;
    __testOnly_setWorkerSpawner(() => {
      spawnAttempts++;
      if (spawnAttempts === 1) {
        // Under cap=3, live=2 so idle-1 was NOT reclaimed before attempt 1.
        // During backoff, lower cap to 2 -> afterBackoff MUST await reclaiming idle-1 before attempt 2 runs.
        setTimeout(() => {
          hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 2 });
        }, 20);
        throw Object.assign(new Error('spawn ETXTBSY'), { code: 'ETXTBSY' });
      }
      // By attempt 2, idle-1 must already be suspended so live count is 1 < 2.
      expect(idle1.worker).toBeNull();
      return makeFakeChildProcess();
    });

    const req = makeRequest('3');
    expect(await coordinator.prepare(req, { sourceProofVerified: true }))
      .toMatchObject({ ok: true, operation: { state: 'prepared' } });

    const started = await withBotTurnMutation(APP, () => coordinator.start(startBodyFor(req)));
    expect(started).toMatchObject({ ok: true, operation: { state: 'awaiting_proof', workerGeneration: 1 } });
    expect(spawnAttempts).toBe(2);
    expect(idle1.worker).toBeNull();
    expect(busy1.worker).not.toBeNull();
    const liveCount = [...daemonActiveSessions.values()].filter(ds => !!ds.worker && !ds.worker.killed).length;
    expect(liveCount).toBe(2);
  });

  it('marks delivery_unknown without closing session when persisted workerGeneration has no child evidence or unspawned proof', async () => {
    const initial = makeBotConfig(2);
    registerBot(initial);
    getBot(APP).resolvedAllowedUsers = ['*'];
    const coordinator = createDaemonDispatchLaunchTarget(initial);

    const now = Date.now();
    daemonActiveSessions.set('busy-1', makeLiveSession(APP, 'busy-1', 'working', now - 120_000));
    daemonActiveSessions.set('busy-2', makeLiveSession(APP, 'busy-2', 'working', now - 60_000));

    // Prepare under cap=3, then simulate a persisted `starting` operation + session
    // with reserved workerGeneration=1 after a crash/restart (no child-process evidence
    // AND no in-memory unspawned proof).
    hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 3 });
    const req = makeRequest('4');
    const prepared = await coordinator.prepare(req, { sourceProofVerified: true });
    expect(prepared).toMatchObject({ ok: true });
    const ambiguous = sessionStore.createDispatchLaunchSession({
      dispatchId: req.dispatchId,
      chatId: req.chatId,
      rootMessageId: 'om_ambiguous_root',
      title: 'Ambiguous',
      chatType: 'group',
      workingDir: sandbox,
      larkAppId: APP,
      sandbox: undefined,
      guestToolPolicy: undefined,
      requestedOverride: req.requestedOverride,
      effectiveOverride: { model: 'gpt-5.6-sol' },
      createdAt: new Date(now).toISOString(),
      expiresAt: req.expiresAt,
    });
    ambiguous.workerGeneration = 1;
    sessionStore.updateSession(ambiguous);
    const opStore = createDispatchLaunchOperationStore({ dataDir: sandbox, ownerLarkAppId: APP });
    const currentOp = opStore.get(req.dispatchId)!;
    opStore.transition({
      dispatchId: req.dispatchId,
      expectedState: 'prepared',
      next: {
        ...currentOp,
        state: 'starting',
        rootMessageId: 'om_ambiguous_root',
        targetSessionId: ambiguous.sessionId,
        updatedAt: currentOp.updatedAt,
      } as typeof currentOp,
    });

    // Lower cap back to 2 (2/2 busy) so start hits CAPACITY_UNAVAILABLE.
    hotReloadBotConfigSnapshot(APP, { ...initial, maxLiveWorkers: 2 });
    const result = await withBotTurnMutation(APP, () => coordinator.start(startBodyFor(req)));
    // Must NOT fabricate awaiting_proof and must NOT close the uncertain session.
    expect(result).toMatchObject({ ok: true, operation: { state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' } });
    expect(sessionStore.getSession(ambiguous.sessionId)?.status).toBe('active');
  });

  it('awaits afterBackoff strictly after backoff delay and propagates afterBackoff errors without running next attempt', async () => {
    const events: string[] = [];
    let attempt = 0;
    const err = new Error('afterBackoff refused');

    await expect(withTransientWorkerSpawnRetry(
      () => {
        attempt++;
        events.push(`attempt:${attempt}`);
        const spawnErr = Object.assign(new Error('spawn ETXTBSY'), { code: 'ETXTBSY' });
        markTransientWorkerSpawnError(spawnErr);
        throw spawnErr;
      },
      {
        label: 'test-after-backoff',
        retryDelaysMs: [15],
        beforeRetry: () => { events.push('beforeRetry'); },
        afterBackoff: async () => {
          events.push('afterBackoff:start');
          await new Promise(resolve => setTimeout(resolve, 10));
          events.push('afterBackoff:throw');
          throw err;
        },
      },
    )).rejects.toThrow('afterBackoff refused');

    expect(attempt).toBe(1);
    expect(events).toEqual(['attempt:1', 'beforeRetry', 'afterBackoff:start', 'afterBackoff:throw']);
  });
});
