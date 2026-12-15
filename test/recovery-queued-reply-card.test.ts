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
import * as workerBudget from '../src/core/worker-budget.js';
import { recoverFailedTurn } from '../src/core/failed-turn-recovery.js';
import { retryOrdinaryRecoveryNotice } from '../src/core/ordinary-recovery-retry.js';
import { noteReplyCardTurnStarted } from '../src/core/reply-card-turn-start.js';
import { currentReplyCardTurnId } from '../src/core/reply-card-turn-ownership.js';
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
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockImplementation(cfg =>
    workerBudget.evaluateWorkerAdmission({
      totalMemoryBytes: 16 * 1024 ** 3, availableMemoryBytes: 12 * 1024 ** 3, memoryFullAvg10: 0,
      totalMemorySource: 'host', availableMemorySource: 'host', memoryFullAvg10Source: 'host', warnings: [],
    }, cfg));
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
  pool.__testOnly_setWorkerSpawner(undefined);
  pool.__testOnly_resetOrdinaryImDeliveries();
  store.init(APP);
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function workerWith(send: (...args: any[]) => any = () => true): any {
  const worker: any = new EventEmitter();
  Object.assign(worker, {
    killed: false, connected: true, pid: process.pid,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill: vi.fn(() => { worker.killed = true; }), send: vi.fn(send),
  });
  return worker;
}

function settlePreviousHead(ds: any): void {
  delete ds.session.queuedActivationPending;
  delete ds.session.queuedActivationToken;
  delete ds.session.queuedActivationInput;
  delete ds.session.queuedActivationTurnId;
  delete ds.session.queuedActivationResume;
  ds.pendingPrompt = undefined;
  ds.initialStartPending = false;
}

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

it('keeps a live-worker ordinary retry deferred until its durable tail is sent', async () => {
  const caller = { requestUserOpenId: 'ou_user_a', requestLarkAppId: APP, senderType: 'user' as const };
  const session = store.createSession('oc_ordinary_queued', 'om_ordinary_queued_root', 'ordinary queued', 'group', 'thread');
  Object.assign(session, {
    cliId: 'codex', workingDir: dataDir,
    queuedActivationPending: true,
    queuedActivationToken: 'ordinary-head-token',
    queuedActivationInput: { content: 'previous head' },
    queuedActivationTurnId: 'om_ordinary_previous_head',
    queuedActivationResume: false,
    ordinaryRecoveryNotices: [{
      logicalTurnId: ORIGINAL_TURN,
      createdAt: 1_000,
      recoveryStatus: 'attention_required',
      errorCode: 'recovery_outcome_unverified',
      causeErrorCode: 'provider_server_error',
      continuations: 1,
      initiatorOpenId: caller.requestUserOpenId,
      task: 'original task',
      retry: { cliInput: 'original wrapped input', trustedCaller: caller },
      delivery: { state: 'delivered', attempts: 1, uuid: 'u-1', messageId: 'om_card' },
    }],
  });
  store.updateSession(session);
  const worker = workerWith();
  const ds: any = {
    session, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
    workingDir: dataDir, worker, workerGeneration: 1, spawnedAt: Date.now(), lastMessageAt: 1_000,
    hasHistory: true, currentTurnId: ORIGINAL_TURN, lastCliInputTurnId: ORIGINAL_TURN,
    lastUserPrompt: 'original task', lastCliInput: 'original wrapped input', lastScreenStatus: 'idle',
  };
  registry!.set(activeSessionKey(ds), ds);
  noteReplyCardTurnStarted(ds, ORIGINAL_TURN);

  const recovery = await retryOrdinaryRecoveryNotice(ds, ORIGINAL_TURN, 'ou_user_a');
  if (!recovery.ok) throw new Error('expected ordinary recovery receipt');
  expect(session.queuedActivationTail?.some(entry => entry.turnId === recovery.turnId)).toBe(true);
  expect(worker.send).not.toHaveBeenCalled();
  expect(currentReplyCardTurnId(ds)).toBe(ORIGINAL_TURN);
  expect((await recoveryCardOutput(ds, recovery.turnId)).next).toBe(0);
  expect((await recoveryCardOutput(ds, ORIGINAL_TURN)).next).toBe(1);

  settlePreviousHead(ds);
  expect(pool.promoteQueuedActivationTail(ds)).toBe(true);
  expect(worker.send.mock.calls.map(([message]: any[]) => message.turnId)).toContain(recovery.turnId);
  expect(currentReplyCardTurnId(ds)).toBe(recovery.turnId);
  expect((await recoveryCardOutput(ds, recovery.turnId)).next).toBe(1);
  expect((await recoveryCardOutput(ds, ORIGINAL_TURN)).next).toBe(0);
});

it.each([
  { mode: 'tracked', sendReturn: true, dispatchAttempt: undefined },
  { mode: 'tracked-backpressure', sendReturn: false, dispatchAttempt: undefined },
  { mode: 'non-tracked-backpressure', sendReturn: false, dispatchAttempt: 1 },
])('settles a deferred recovery after an IPC throw ($mode)', async ({ sendReturn, dispatchAttempt }) => {
  const caller = { requestUserOpenId: 'ou_user_a', requestLarkAppId: APP, senderType: 'user' as const };
  const failedAt = '2026-10-16T00:00:00.000Z';
  const session = store.createSession('oc_recovery_replay', 'om_recovery_replay_root', 'replayed recovery', 'group', 'thread');
  Object.assign(session, {
    cliId: 'codex', workingDir: dataDir, cliPathOverride: process.execPath,
    replyTargets: {
      [ORIGINAL_TURN]: {
        senderOpenId: caller.requestUserOpenId,
        participants: [{ openId: caller.requestUserOpenId, isBot: false }], updatedAt: failedAt,
      },
    },
    lastFailedTurn: {
      turnId: ORIGINAL_TURN, failedAt, status: 'failed', userPrompt: 'original task',
      cliInput: 'original wrapped input', retryCount: 0, trustedCaller: caller, answersInChat: true,
    },
  });
  store.updateSession(session);
  const firstWorker = workerWith();
  const ds: any = {
    session, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
    workingDir: dataDir, worker: null, workerGeneration: 1, spawnedAt: Date.now(), lastMessageAt: Date.parse(failedAt) - 1000,
    hasHistory: true, currentTurnId: ORIGINAL_TURN, lastCliInputTurnId: ORIGINAL_TURN,
    lastUserPrompt: 'original task', lastCliInput: 'original wrapped input', lastScreenStatus: 'idle',
  };
  registry!.set(activeSessionKey(ds), ds);
  noteReplyCardTurnStarted(ds, ORIGINAL_TURN);

  const realFork = pool.forkWorker;
  const coldFork = vi.spyOn(pool, 'forkWorker').mockImplementation((target, input, resume, options) => {
    target.worker = firstWorker;
    Object.assign(target.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'replay-head-token',
      queuedActivationInput: { content: 'previous head' },
      queuedActivationTurnId: 'om_replay_previous_head',
      queuedActivationResume: false,
    });
    return realFork(target, { ...(typeof input === 'string' ? { content: input } : input), displayText: 'original task' }, resume, options);
  });
  const recovery = await recoverFailedTurn(session.sessionId, {
    turnId: ORIGINAL_TURN, failedAt, requestId: 'replayed-recovery', mode: 'retry',
  });
  if (!recovery.ok) throw new Error('expected deferred recovery receipt');
  coldFork.mockRestore();
  expect(session.queuedActivationTail?.[0]?.cliInput.displayText).toBe('original task');

  settlePreviousHead(ds);
  firstWorker.send.mockImplementation(() => {
    throw Object.assign(new Error('IPC channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' });
  });
  expect(pool.promoteQueuedActivationTail(ds)).toBe(true);
  expect(firstWorker.kill).toHaveBeenCalledTimes(1);
  expect(session.queuedActivationPending).toBe(true);
  expect(session.queuedActivationTurnId).toBe(recovery.turnId);
  const enqueuedAt = session.queuedActivationInput?.enqueuedAt;
  expect(enqueuedAt).toEqual(expect.any(Number));
  expect(currentReplyCardTurnId(ds)).toBe(ORIGINAL_TURN);

  const replayMessages: any[] = [];
  const replayWorker = workerWith((message, callback) => {
    replayMessages.push(message);
    callback?.(null);
    return sendReturn;
  });
  pool.__testOnly_setWorkerSpawner(() => replayWorker);
  ds.worker = null;
  ds.workerReady = false;
  expect(pool.forkWorker(ds, session.queuedActivationInput!, {
    resume: session.queuedActivationResume ?? true,
    turnId: recovery.turnId,
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
  }, { reattachLiveBackend: true })).toBe(true);
  await vi.waitFor(() => {
    expect(replayMessages).toEqual(expect.arrayContaining([expect.objectContaining({
      type: 'init', turnId: recovery.turnId, prompt: 'original wrapped input', enqueuedAt, promptDisplayText: 'original task',
    })]));
  });
  expect(session.queuedActivationInput?.displayText).toBe('original task');
  expect(replayMessages.filter(message => message.type === 'init' && message.turnId === recovery.turnId)).toHaveLength(1);
  expect(currentReplyCardTurnId(ds)).toBe(recovery.turnId);
  expect((await recoveryCardOutput(ds, recovery.turnId)).next).toBe(1);
  expect((await recoveryCardOutput(ds, ORIGINAL_TURN)).next).toBe(0);
});
