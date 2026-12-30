import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const larkMocks = vi.hoisted(() => ({
  getChatModeStrict: vi.fn(async () => 'group' as const),
  resolveCurrentChatBotOpenIdsByLarkAppIds: vi.fn(async (_app: string, _chat: string, ids: string[]) => ({
    ok: true as const,
    mappings: ids.map(id => ({ larkAppId: id, subjectOpenId: `ou_${id}`, botName: id })),
  })),
  sendMessage: vi.fn(async () => 'om_daemon_root'),
}));

const workerPoolMocks = vi.hoisted(() => ({
  forkWorker: vi.fn(),
}));

vi.mock('../src/core/worker-pool.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-pool.js')>(),
  forkWorker: workerPoolMocks.forkWorker,
}));

vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  getChatModeStrict: larkMocks.getChatModeStrict,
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

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'dispatch-daemon-cap-'));
  config.session.dataDir = sandbox;
  daemonActiveSessions.clear();
  __testOnly_resetBotRegistry();
  __testOnly_resetBotTurnMutationGates();
  __testOnly_setSuspendBackingVerifier(() => true);
  sessionStore.init(APP);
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
  it('uses live getBot().config.maxLiveWorkers and counts reclaimable idle sessions at cap', async () => {
    const initial = {
      larkAppId: APP,
      larkAppSecret: 'secret',
      cliId: 'codex',
      model: 'gpt-5.6-sol',
      backendType: 'tmux',
      workingDir: sandbox,
      openChat: true,
      maxLiveWorkers: 2,
      dispatchLaunchPolicy: {
        schemaVersion: DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
        enabled: true,
        allowedSourceAppIds: [SOURCE_APP],
        allowedModels: ['gpt-5.6-sol'],
        allowedReasoningEfforts: [],
      },
    } as BotConfig;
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
    const prepared3 = await coordinator.prepare(req3, { sourceProofVerified: true });
    expect(prepared3).toMatchObject({ ok: true, operation: { state: 'prepared' } });
    // Prepare must not eagerly suspend busy2 before start.
    expect(busy2.worker).not.toBeNull();

    // Start exercises daemon.ts's real ensureLaunchCapacity wiring: reclaims busy2 and forks the new worker.
    const liveIdentity = resolveDispatchLaunchIdentity(getBot(APP).config, false);
    const started3 = await withBotTurnMutation(APP, () => coordinator.start({
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: req3.dispatchId,
      kickoffDigest: req3.kickoff.digest,
      policyDigest: liveIdentity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(liveIdentity),
    }));
    expect(started3).toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(busy2.worker).toBeNull();
    expect(busy1.worker).not.toBeNull();
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
  });
});
