import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as bots from '../src/bot-registry.js';
import * as permissions from '../src/im/lark/event-dispatcher.js';
import * as pool from '../src/core/worker-pool.js';
import * as store from '../src/services/session-store.js';
import { recoverFailedTurn } from '../src/core/failed-turn-recovery.js';
import { noteReplyCardTurnStarted } from '../src/core/reply-card-turn-start.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { recoveryCardOutput } from './helpers/recovery-reply-card.js';

const APP = 'cli_recovery_queued_reply_card_test';
const ORIGINAL_TURN = 'om_failed';
let originalDir: string;
let dataDir: string;
let registry: Map<string, DaemonSession> | undefined;

beforeEach(() => {
  originalDir = config.session.dataDir;
  dataDir = mkdtempSync(join(tmpdir(), 'recovery-queued-reply-card-'));
  config.session.dataDir = dataDir;
  vi.spyOn(bots, 'getBot').mockReturnValue({
    config: { larkAppId: APP, larkAppSecret: 'fixture-only', cliId: 'codex', apiOnly: true },
    botName: 'RecoveryQueuedBot', resolvedAllowedUsers: [],
  } as any);
  vi.spyOn(permissions, 'canTalk').mockReturnValue(true);
  store.init(APP);
  pool.initWorkerPool({
    sessionReply: vi.fn(async () => 'om_reply'),
    getSessionWorkingDir: () => config.session.dataDir,
    getActiveCount: () => 1,
    closeSession: vi.fn(),
    prepareRawInputTurn: () => undefined,
  });
  pool.__testOnly_resetOrdinaryImDeliveries();
  registry = new Map();
  pool.setActiveSessionsRegistry(registry);
});

afterEach(() => {
  registry?.clear();
  pool.setActiveSessionsRegistry(undefined);
  pool.__testOnly_resetOrdinaryImDeliveries();
  store.init(APP);
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('hands off a cold recovery only when its durable tail is actually promoted and sent', async () => {
  const caller = { requestUserOpenId: 'ou_user_a', requestLarkAppId: APP, senderType: 'user' as const };
  const failedAt = '2026-10-16T00:00:00.000Z';
  const session = store.createSession('oc_recovery_queued', 'om_recovery_queued_root', 'queued recovery', 'group', 'thread');
  Object.assign(session, {
    cliId: 'codex', workingDir: dataDir,
    replyTargets: {
      [ORIGINAL_TURN]: {
        senderOpenId: caller.requestUserOpenId,
        participants: [{ openId: caller.requestUserOpenId, isBot: false }],
        updatedAt: failedAt,
      },
    },
    lastFailedTurn: {
      turnId: ORIGINAL_TURN, failedAt, status: 'failed', userPrompt: 'original task',
      cliInput: 'original wrapped input', retryCount: 0, trustedCaller: caller, answersInChat: true,
    },
  });
  store.updateSession(session);
  const worker: any = new EventEmitter();
  Object.assign(worker, {
    killed: false, connected: true, pid: process.pid,
    stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(), send: vi.fn(() => true),
  });
  const ds: any = {
    session, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
    workingDir: dataDir, worker: null, workerGeneration: 1, spawnedAt: Date.now(), lastMessageAt: Date.parse(failedAt) - 1000,
    hasHistory: true, currentTurnId: ORIGINAL_TURN, lastCliInputTurnId: ORIGINAL_TURN,
    lastUserPrompt: 'original task', lastCliInput: 'original wrapped input', lastScreenStatus: 'idle',
  };
  registry!.set(activeSessionKey(ds), ds);
  noteReplyCardTurnStarted(ds, ORIGINAL_TURN);

  // Model the state at a deferred cold-fork re-entry: another worker now owns
  // a durable activation head. Everything below this boundary is the real
  // double-fork, SQLite tail and promotion path; no accepted callback is faked.
  const realFork = pool.forkWorker;
  vi.spyOn(pool, 'forkWorker').mockImplementation((target, input, resume, options) => {
    target.worker = worker;
    Object.assign(target.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'previous-head-token',
      queuedActivationInput: { content: 'previous head' },
      queuedActivationTurnId: 'om_previous_head',
      queuedActivationResume: false,
    });
    return realFork(target, input, resume, options);
  });

  const recovery = await recoverFailedTurn(session.sessionId, {
    turnId: ORIGINAL_TURN, failedAt, requestId: 'queued-recovery', mode: 'retry',
  });
  if (!recovery.ok) throw new Error('expected durable recovery receipt');
  expect(recovery.state).toBe('accepted');
  expect(session.queuedActivationTail?.some(entry => entry.turnId === recovery.turnId)).toBe(true);
  expect(worker.send).not.toHaveBeenCalled();
  expect((await recoveryCardOutput(ds, recovery.turnId)).next).toBe(0);
  expect((await recoveryCardOutput(ds, ORIGINAL_TURN)).next).toBe(1);

  delete session.queuedActivationPending;
  delete session.queuedActivationToken;
  delete session.queuedActivationInput;
  delete session.queuedActivationTurnId;
  delete session.queuedActivationResume;
  ds.pendingPrompt = undefined;
  ds.initialStartPending = false;
  expect(pool.promoteQueuedActivationTail(ds)).toBe(true);

  expect(worker.send.mock.calls.map(([message]: any[]) => message.turnId)).toContain(recovery.turnId);
  expect(await recoveryCardOutput(ds, recovery.turnId)).toEqual({
    recap: [expect.stringContaining('已完成')], next: 1,
  });
  expect((await recoveryCardOutput(ds, ORIGINAL_TURN)).next).toBe(0);
});
