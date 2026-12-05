import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempDir: string;

vi.mock('../src/config.js', () => ({
  config: {
    session: { get dataDir() { return tempDir; } },
    daemon: { backendType: 'pty', workingDir: '~', workingDirs: ['~'] },
  },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock('../src/core/worker-pool.js', () => ({
  dshRuntimeForSession: vi.fn((): 'official' | 'tui' | undefined => undefined),
  forkWorker: vi.fn(),
  sendWorkerInput: vi.fn(() => true),
  getCurrentCliVersion: vi.fn(() => '1.0.0-test'),
  withActiveSessionKeyLock: vi.fn(async (_map: Map<string, any>, _key: string, action: () => any) => action()),
  setActiveSessionIfActive: vi.fn((map: Map<string, any>, key: string, ds: any) => {
    const current = map.get(key);
    if (current && current !== ds) return false;
    map.set(key, ds);
    return true;
  }),
  isRelayableRealSession: (ds: any) => !!ds?.worker || !!ds?.session?.cliId || !!ds?.session?.lastCliInput,
  isDisposableCommandScratch: () => false,
  getActiveSessionsRegistry: vi.fn(() => undefined),
  closeSession: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../src/bot-registry.js', () => {
  const bot = {
    config: { larkAppId: 'app', cliId: 'claude-code' },
    botName: 'Bot', botOpenId: 'ou_bot', resolvedAllowedUsers: ['ou_owner'],
  };
  return {
    getBot: vi.fn(() => bot),
    getAllBots: vi.fn(() => [bot]),
    getOwnerOpenId: vi.fn(() => 'ou_owner'),
    findOncallChat: vi.fn(() => undefined),
    effectiveDefaultWorkingDir: vi.fn(() => undefined),
  };
});
vi.mock('../src/im/lark/client.js', () => ({
  getChatMode: vi.fn(async () => 'group'),
  sendMessage: vi.fn(async () => 'om_banner'),
  replyMessage: vi.fn(async () => 'om_reply'),
  uploadImage: vi.fn(async () => 'img_test'),
  downloadMessageResource: vi.fn(),
  listChatBotMembers: vi.fn(),
}));
vi.mock('../src/services/chat-reply-mode-store.js', () => ({ resolveRegularGroupMode: () => 'chat' }));
vi.mock('../src/services/message-queue.js', () => ({ ensureQueue: vi.fn() }));
vi.mock('../src/core/session-activity.js', () => ({
  announceSessionRow: vi.fn(),
  announcePendingRepoSession: vi.fn(),
  markSessionActivity: vi.fn(),
  clearAgentAttention: vi.fn(),
  stampHumanActivity: vi.fn(),
}));

import { deliverOwnerBatchTurn, type OwnerBatchTurnInput } from '../src/core/session-manager.js';
import { forkWorker, sendWorkerInput } from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { admitSelfContinueTurn, assertSelfContinueTurnCurrent, SelfContinueAdmissionController } from '../src/core/self-continue-budget.js';
import { resolveDispatchHandoffThreadRoot } from '../src/core/dispatch-handoff.js';
import type { TrustedCaller } from '../src/types.js';

const OWNER: TrustedCaller = {
  requestUserOpenId: 'ou_owner', requestUserUnionId: 'on_owner', requestLarkAppId: 'app',
  senderType: 'user', verifiedEmail: 'owner@example.test',
};

function liveSession(map: Map<string, DaemonSession>, worker: { killed: boolean } | null = { killed: false }): DaemonSession {
  const session = sessionStore.createSession('oc_group', 'om_root', 'topic', 'group');
  session.larkAppId = 'app';
  session.scope = 'thread';
  session.cliId = 'claude-code';
  sessionStore.updateSession(session);
  const ds = {
    session, worker, workerPort: worker ? 1 : null, workerToken: worker ? 't' : null,
    larkAppId: 'app', chatId: 'oc_group', chatType: 'group', scope: 'thread',
    spawnedAt: Date.now(), lastMessageAt: Date.now(), hasHistory: true,
    managedTurnOrigin: { capability: 'cap-a', turnId: 'turn-a', dispatchAttempt: 2 },
    activeInteractiveTurn: { turnId: 'turn-a', caller: structuredClone(OWNER) },
  } as DaemonSession;
  map.set(activeSessionKey(ds), ds);
  return ds;
}

function inputFor(ds: DaemonSession, overrides: Partial<OwnerBatchTurnInput> = {}): OwnerBatchTurnInput {
  return {
    larkAppId: 'app', chatId: 'oc_group', turnId: 'self:release-27', prompt: 'continue',
    announcement: { texts: [], images: [] }, attachments: [], sessionTitle: 'self-continue',
    expectedSessionId: ds.session.sessionId, trustedCaller: OWNER, threadRootId: 'om_root',
    silent: true, queueAfterActiveTurn: true, ...overrides,
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'self-continue-delivery-'));
  sessionStore.init('app');
  vi.mocked(sendWorkerInput).mockClear();
  vi.mocked(sendWorkerInput).mockReturnValue(true);
  vi.mocked(forkWorker).mockClear();
  vi.mocked(forkWorker).mockReturnValue(true);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('self-continue owner-batch delivery', () => {
  it('delivers a legacy dispatch handoff after deriving the real thread root from the owner scope', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map);
    await expect(deliverOwnerBatchTurn(inputFor(ds, {
      sessionTitle: 'dispatch-handoff', trustedCaller: undefined, threadRootId: undefined,
    }), map, () => false)).rejects.toThrow('self_continue_session_changed');

    const location = resolveDispatchHandoffThreadRoot({
      dispatchRoot: 'om_root', targetRootMessageId: ds.session.rootMessageId,
      targetScope: ds.scope, // legacy signed binding deliberately has no targetScope
    });
    expect(location).toEqual({ ok: true, threadRootId: 'om_root' });
    if (!location.ok) return;
    await deliverOwnerBatchTurn(inputFor(ds, {
      sessionTitle: 'dispatch-handoff', trustedCaller: undefined, threadRootId: location.threadRootId,
    }), map, () => false);
    expect(vi.mocked(sendWorkerInput)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendWorkerInput).mock.calls[0]![0]).toBe(ds);
  });

  it('live worker receives the exact caller and mandatory serial option', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map);
    await deliverOwnerBatchTurn(inputFor(ds), map, () => false);
    expect(vi.mocked(sendWorkerInput)).toHaveBeenCalledTimes(1);
    const [target, , turnId, opts] = vi.mocked(sendWorkerInput).mock.calls[0]!;
    expect(target).toBe(ds);
    expect(turnId).toBe('self:release-27');
    expect(opts).toMatchObject({ queueAfterActiveTurn: true, trustedCaller: OWNER });
    expect(opts?.trustedCaller?.verifiedEmail).toBe(OWNER.verifiedEmail);
    expect(opts?.trustedCaller?.requestUserUnionId).toBe(OWNER.requestUserUnionId);
  });

  it('cold worker fork carries the same serial option into the init path', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map, null);
    await deliverOwnerBatchTurn(inputFor(ds), map, () => false);
    expect(vi.mocked(sendWorkerInput)).not.toHaveBeenCalled();
    expect(vi.mocked(forkWorker)).toHaveBeenCalledTimes(1);
    const [target, , options] = vi.mocked(forkWorker).mock.calls[0]!;
    expect(target).toBe(ds);
    expect(options).toMatchObject({ resume: true, turnId: 'self:release-27', queueAfterActiveTurn: true });
  });

  it('refuses a missing or different expected session instead of creating a replacement', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map);
    await expect(deliverOwnerBatchTurn(inputFor(ds, { expectedSessionId: 'session-other' }), map, () => false))
      .rejects.toThrow('self_continue_session_changed');
    map.clear();
    await expect(deliverOwnerBatchTurn(inputFor(ds), map, () => false))
      .rejects.toThrow('self_continue_session_changed');
    expect(map.size).toBe(0);
    expect(vi.mocked(sendWorkerInput)).not.toHaveBeenCalled();
    expect(vi.mocked(forkWorker)).not.toHaveBeenCalled();
  });

  it('revalidates origin after asynchronous identity preparation and before live injection', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map);
    const admission = admitSelfContinueTurn(ds, { originTurnId: 'turn-a', originDispatchAttempt: 2 });
    if (!admission.ok) throw new Error('setup admission failed');
    await expect(deliverOwnerBatchTurn(inputFor(ds), map, () => false, {
      prepareTurnIdentity: async () => {
        await Promise.resolve();
        ds.managedTurnOrigin!.turnId = 'turn-b';
      },
      assertTurnAdmission: candidate => assertSelfContinueTurnCurrent(candidate, map, admission.snapshot),
    })).rejects.toThrow('self_continue_origin_changed');
    expect(vi.mocked(sendWorkerInput)).not.toHaveBeenCalled();
    expect(vi.mocked(forkWorker)).not.toHaveBeenCalled();
  });

  it('revalidates final admission immediately before a cold worker fork', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map, null);
    let checks = 0;
    await expect(deliverOwnerBatchTurn(inputFor(ds), map, () => false, {
      assertTurnAdmission: () => {
        checks += 1;
        if (checks === 3) throw new Error('dispatch_handoff_binding_changed');
      },
    })).rejects.toThrow('dispatch_handoff_binding_changed');
    expect(checks).toBe(3);
    expect(vi.mocked(forkWorker)).not.toHaveBeenCalled();
  });

  it('does not await the synchronous final assertion or admit a terminal microtask before send', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map);
    const admission = admitSelfContinueTurn(ds, { originTurnId: 'turn-a', originDispatchAttempt: 2 });
    if (!admission.ok) throw new Error('setup admission failed');
    let checks = 0;
    let turnAtSend: string | undefined;
    vi.mocked(sendWorkerInput).mockImplementation(() => {
      turnAtSend = ds.managedTurnOrigin?.turnId;
      return true;
    });
    await deliverOwnerBatchTurn(inputFor(ds), map, () => false, {
      assertTurnAdmission: candidate => {
        assertSelfContinueTurnCurrent(candidate, map, admission.snapshot);
        checks += 1;
        if (checks === 2) queueMicrotask(() => {
          ds.managedTurnOrigin!.turnId = 'turn-b';
          ds.activeInteractiveTurn = undefined;
        });
      },
    });
    expect(checks).toBe(2);
    expect(vi.mocked(sendWorkerInput)).toHaveBeenCalledTimes(1);
    expect(turnAtSend).toBe('turn-a');
    await Promise.resolve();
    expect(ds.managedTurnOrigin?.turnId).toBe('turn-b');
  });

  it('rejects fork=false without caching success or persisting an unaccepted last input', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map, null);
    const controller = new SelfContinueAdmissionController();
    vi.mocked(forkWorker).mockReturnValueOnce(false).mockReturnValueOnce(true);
    const deliver = (turnId: string) => deliverOwnerBatchTurn(inputFor(ds, { turnId }), map, () => false);
    await expect(controller.admit({
      sessionId: ds.session.sessionId, idempotencyKey: 'key-a', freshTurnId: 'self:fresh', now: 1_000, deliver,
    })).rejects.toThrow('self_continue_delivery_refused');
    expect(ds.session.lastCliInputTurnId).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.lastCliInputTurnId).toBeUndefined();

    const retry = await controller.admit({
      sessionId: ds.session.sessionId, idempotencyKey: 'key-a', freshTurnId: 'self:fresh', now: 1_001, deliver,
    });
    expect(retry).toMatchObject({ ok: true, replayed: false });
    expect(vi.mocked(forkWorker)).toHaveBeenCalledTimes(2);
  });

  it('does not retain last-input fields when fork throws before acceptance', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map, null);
    vi.mocked(forkWorker).mockImplementation(() => { throw new Error('controlled fork failure'); });
    await expect(deliverOwnerBatchTurn(inputFor(ds), map, () => false)).rejects.toThrow('controlled fork failure');
    expect(ds.session.lastUserPrompt).toBeUndefined();
    expect(ds.session.lastCliInput).toBeUndefined();
    expect(ds.session.lastCliInputTurnId).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.lastCliInputTurnId).toBeUndefined();
  });

  it('treats post-acceptance last-input persistence failure as delivered, not retryable', async () => {
    const map = new Map<string, DaemonSession>();
    const ds = liveSession(map);
    const persist = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => { throw new Error('controlled persist failure'); });
    try {
      await expect(deliverOwnerBatchTurn(inputFor(ds), map, () => false))
        .resolves.toEqual({ sessionId: ds.session.sessionId, created: false });
      expect(vi.mocked(sendWorkerInput)).toHaveBeenCalledTimes(1);
    } finally {
      persist.mockRestore();
    }
  });
});
