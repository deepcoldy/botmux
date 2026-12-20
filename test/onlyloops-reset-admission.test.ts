import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as botRegistry from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import { evaluateWorkerAdmission } from '../src/core/worker-budget.js';
import { handleCommand, type CommandHandlerDeps } from '../src/core/command-handler.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { t } from '../src/i18n/index.js';
import { acquireDeviceIsolationFreeze, releaseDeviceIsolationFreeze, resetDeviceIsolationActivationForTest } from '../src/core/device-isolation-activation.js';

const APP_ID = 'app-onlyloops-reset-admission';
const CHAT_ID = 'oc_onlyloops_reset_admission';
const ROOT_ID = 'om_onlyloops_reset_admission';
const GIB = 1024 ** 3;

let dataDir: string;
let previousDataDir: string;

beforeEach(() => {
  previousDataDir = config.session.dataDir;
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-onlyloops-reset-admission-'));
  config.session.dataDir = dataDir;
  sessionStore.init(APP_ID);
  vi.spyOn(botRegistry, 'getBot').mockReturnValue({
    config: {
      larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'onlyloops', locale: 'zh',
      workingDir: dataDir, workingDirs: [dataDir],
    },
    resolvedAllowedUsers: ['ou_owner'], resolvedBlockedUsers: [], botOpenId: 'ou_bot', botName: 'OnlyLoops',
  } as any);
});

afterEach(() => {
  resetDeviceIsolationActivationForTest();
  workerPool.setActiveSessionsRegistry(undefined);
  config.session.dataDir = previousDataDir;
  sessionStore.init(APP_ID);
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

function liveSession(): DaemonSession {
  const session = sessionStore.createSession(CHAT_ID, ROOT_ID, 'reset admission', 'group');
  session.larkAppId = APP_ID;
  session.cliId = 'onlyloops';
  session.cliSessionId = 'fl_previous';
  session.agentFrozen = true;
  session.workingDir = dataDir;
  session.suspendedColdResume = true;
  sessionStore.updateSession(session);
  return {
    session, worker: null, workerPort: null, workerToken: null,
    larkAppId: APP_ID, chatId: CHAT_ID, chatType: 'group', scope: 'thread',
    spawnedAt: Date.now() - 60_000, hasHistory: true,
  };
}

function commandDeps(ds: DaemonSession): CommandHandlerDeps {
  const activeSessions = new Map([[activeSessionKey(ds), ds]]);
  workerPool.setActiveSessionsRegistry(activeSessions);
  return {
    activeSessions,
    sessionReply: vi.fn(async () => 'reply-msg-id'),
    getActiveCount: vi.fn(() => activeSessions.size),
    lastRepoScan: new Map(),
    prewarmDocCommentSession: vi.fn(async () => {}),
    canRunQueuedFork: vi.fn(() => true),
  };
}

async function blockAdmission() {
  return vi.spyOn(await import('../src/core/worker-budget.js'), 'checkWorkerAdmission')
    .mockImplementation(() => evaluateWorkerAdmission({
      totalMemoryBytes: 16 * GIB, availableMemoryBytes: 0.1 * GIB,
      totalMemorySource: 'host', availableMemorySource: 'host',
      memoryFullAvg10: 0, memoryFullAvg10Source: 'host', warnings: [],
    }));
}

async function flushDeferredReplay(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

describe('OnlyLoops reset with real worker admission', () => {
  it('does not report success when the real fork returns true with rejected admission', async () => {
    const session = sessionStore.createSession(CHAT_ID, ROOT_ID, 'reset admission', 'group');
    session.larkAppId = APP_ID;
    session.cliId = 'onlyloops';
    session.cliSessionId = 'fl_previous';
    session.agentFrozen = true;
    session.workingDir = dataDir;
    session.suspendedColdResume = true;
    sessionStore.updateSession(session);
    const ds: DaemonSession = {
      session, worker: null, workerPort: null, workerToken: null,
      larkAppId: APP_ID, chatId: CHAT_ID, chatType: 'group', scope: 'thread',
      spawnedAt: Date.now() - 60_000, hasHistory: true,
    };
    const activeSessions = new Map([[activeSessionKey(ds), ds]]);
    workerPool.setActiveSessionsRegistry(activeSessions);
    const memoryReply = vi.fn(async (..._args: any[]) => 'memory-reply');
    workerPool.initWorkerPool({ sessionReply: memoryReply, onMemoryAdmissionBlocked: vi.fn() } as any);
    const admission = vi.spyOn(await import('../src/core/worker-budget.js'), 'checkWorkerAdmission')
      .mockImplementation(() => evaluateWorkerAdmission({
        totalMemoryBytes: 16 * GIB, availableMemoryBytes: 0.1 * GIB,
        totalMemorySource: 'host', availableMemorySource: 'host',
        memoryFullAvg10: 0, memoryFullAvg10Source: 'host', warnings: [],
      }));
    const deps: CommandHandlerDeps = {
      activeSessions,
      sessionReply: vi.fn(async () => 'reply-msg-id'),
      getActiveCount: vi.fn(() => activeSessions.size),
      lastRepoScan: new Map(),
      prewarmDocCommentSession: vi.fn(async () => {}),
      canRunQueuedFork: vi.fn(() => true),
    };
    const oldId = session.sessionId;

    await handleCommand('/new', ROOT_ID, {
      messageId: 'om_reset_admission_command', rootId: ROOT_ID, senderId: 'ou_owner', senderType: 'user',
      msgType: 'text', content: '/new', chatType: 'group', createTime: String(Date.now()),
    }, deps, APP_ID);

    expect(admission).toHaveBeenCalled();
    expect(ds.session.sessionId).not.toBe(oldId);
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('active');
    expect(ds.worker).toBeNull();
    const replies = vi.mocked(deps.sessionReply).mock.calls.map(call => call[1]);
    expect(replies).toContain(t('cmd.onlyloops.reset_start_failed', undefined, 'zh'));
    expect(replies).not.toContain(t('cmd.onlyloops.reset_done', undefined, 'zh'));
    expect(memoryReply).toHaveBeenCalled();
  });

  it('rejects a second reset while deferred and replays only the original session', async () => {
    const ds = liveSession();
    const deps = commandDeps(ds);
    const memoryReply = vi.fn(async (..._args: any[]) => 'memory-reply');
    workerPool.initWorkerPool({ sessionReply: memoryReply, onMemoryAdmissionBlocked: vi.fn() } as any);
    const admission = await blockAdmission();
    const lease = acquireDeviceIsolationFreeze({ nonce: 'reset-overlap', inventoryGeneration: 'probe', leaseMs: 60_000 });
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;

    await handleCommand('/new', ROOT_ID, {
      messageId: 'om_reset_1', rootId: ROOT_ID, senderId: 'ou_owner', senderType: 'user',
      msgType: 'text', content: '/new', chatType: 'group', createTime: String(Date.now()),
    }, deps, APP_ID);
    const firstId = ds.session.sessionId;
    expect(vi.mocked(deps.sessionReply).mock.calls.some(call => call[4] === 'om_reset_1'
      && call[1] === t('cmd.onlyloops.reset_deferred', undefined, 'zh'))).toBe(true);

    const close = vi.spyOn(workerPool, 'closeSession');
    await handleCommand('/clear', ROOT_ID, {
      messageId: 'om_reset_2', rootId: ROOT_ID, senderId: 'ou_owner', senderType: 'user',
      msgType: 'text', content: '/clear', chatType: 'group', createTime: String(Date.now()),
    }, deps, APP_ID);
    expect(close).not.toHaveBeenCalled();
    expect(ds.session.sessionId).toBe(firstId);
    expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(t('cmd.onlyloops.reset_inflight', undefined, 'zh'));

    expect(releaseDeviceIsolationFreeze({ nonce: 'reset-overlap', leaseId: lease.lease.leaseId })).toBe(true);
    await flushDeferredReplay();

    expect(admission).toHaveBeenCalledTimes(1);
    const firstReplies = vi.mocked(deps.sessionReply).mock.calls.filter(call => call[4] === 'om_reset_1').map(call => call[1]);
    const secondReplies = vi.mocked(deps.sessionReply).mock.calls.filter(call => call[4] === 'om_reset_2').map(call => call[1]);
    expect(firstReplies).toContain(t('cmd.onlyloops.reset_start_failed', undefined, 'zh'));
    expect(secondReplies).not.toContain(t('cmd.onlyloops.reset_start_failed', undefined, 'zh'));
    expect(secondReplies).not.toContain(t('cmd.onlyloops.reset_done', undefined, 'zh'));
    const memorySources = memoryReply.mock.calls.map(call => call[5] as { sourceSessionId?: string } | undefined)
      .map(options => options?.sourceSessionId).filter(Boolean);
    expect(memorySources).toEqual([firstId]);
  });

  it('does not replay an older deferred launch into a directly replaced session id', async () => {
    const ds = liveSession();
    const deps = commandDeps(ds);
    const memoryReply = vi.fn(async (..._args: any[]) => 'memory-reply');
    workerPool.initWorkerPool({ sessionReply: memoryReply, onMemoryAdmissionBlocked: vi.fn() } as any);
    const admission = await blockAdmission();
    const lease = acquireDeviceIsolationFreeze({ nonce: 'reset-replay-identity', inventoryGeneration: 'probe', leaseMs: 60_000 });
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;

    await handleCommand('/new', ROOT_ID, {
      messageId: 'om_reset_original', rootId: ROOT_ID, senderId: 'ou_owner', senderType: 'user',
      msgType: 'text', content: '/new', chatType: 'group', createTime: String(Date.now()),
    }, deps, APP_ID);
    const supersededId = ds.session.sessionId;
    sessionStore.closeSession(supersededId);
    const replacement = sessionStore.createSession(CHAT_ID, ROOT_ID, 'direct replacement', 'group');
    replacement.larkAppId = APP_ID;
    replacement.cliId = 'onlyloops';
    replacement.workingDir = dataDir;
    sessionStore.updateSession(replacement);
    ds.session = replacement;
    deps.activeSessions.set(activeSessionKey(ds), ds);

    expect(releaseDeviceIsolationFreeze({ nonce: 'reset-replay-identity', leaseId: lease.lease.leaseId })).toBe(true);
    await flushDeferredReplay();

    expect(admission).not.toHaveBeenCalled();
    expect(memoryReply).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();
    expect(ds.session.sessionId).toBe(replacement.sessionId);
    const replies = vi.mocked(deps.sessionReply).mock.calls.filter(call => call[4] === 'om_reset_original').map(call => call[1]);
    expect(replies).toContain(t('cmd.onlyloops.reset_deferred', undefined, 'zh'));
    expect(replies).not.toContain(t('cmd.onlyloops.reset_start_failed', undefined, 'zh'));
  });
});
