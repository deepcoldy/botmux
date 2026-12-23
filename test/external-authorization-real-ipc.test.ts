import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as pool from '../src/core/worker-pool.js';
import { parseBotConfigsFromText, registerBot, getBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { activeSessionKey } from '../src/core/types.js';
import type { DaemonSession } from '../src/core/types.js';
import type { TrustedCaller } from '../src/types.js';
import {
  continueAfterExternalAuthorization,
  matchingExternalAuthorizationTurns,
} from '../src/core/external-authorization-continuation.js';
import { failedTurnCaller } from '../src/core/failed-turn-recovery.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { ExternalAuthorizationCoordinator } from '../src/core/external-authorization-coordinator.js';
import { makeExternalAuthorizationState } from './helpers/external-authorization-state.js';

const APP = 'cli_pr4653_real_ipc_regression';
const scheduledTasks = new Map<string, any>();
let dataDir = '';
let originalDir = '';
let ds: DaemonSession;
let worker: any;
let sent: any[];
let prepareRawInputTurn: ReturnType<typeof vi.fn>;

beforeEach(() => {
  originalDir = config.session.dataDir;
  dataDir = mkdtempSync(join(tmpdir(), 'pr4653-real-ipc-'));
  config.session.dataDir = dataDir;
  const [bot] = parseBotConfigsFromText(JSON.stringify([{
    larkAppId: APP, larkAppSecret: 'fixture-only', cliId: 'codex',
    p2pOpen: true, allowedUsers: ['ou_actor'],
  }]));
  registerBot(bot);
  store.init(APP);
  pool.__testOnly_resetOrdinaryImDeliveries();
  prepareRawInputTurn = vi.fn(async () => {});
  pool.initWorkerPool({
    sessionReply: vi.fn(async () => 'om_probe_reply'),
    getSessionWorkingDir: () => dataDir,
    getActiveCount: () => 1,
    closeSession: vi.fn(),
    prepareRawInputTurn,
    loadScheduledTaskForIdentity: (_app: string, taskId: string) => scheduledTasks.get(taskId),
  } as any);
  const session = store.createSession('oc_probe', 'om_probe_root', 'Probe', 'group', 'thread', { source: 'external' });
  Object.assign(session, {
    larkAppId: APP, backendType: 'remote-runner', workerGeneration: 1,
    replyTargets: {
      om_blocked: {
        rootMessageId: 'om_probe_root', senderOpenId: 'ou_actor',
        participants: [{ openId: 'ou_actor', isBot: false }], updatedAt: new Date().toISOString(),
      },
    },
  });
  store.updateSession(session);
  sent = [];
  worker = Object.assign(new EventEmitter(), {
    killed: false, connected: true, pid: process.pid,
    stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(),
    send: vi.fn(),
  });
  ds = {
    session, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
    worker, workerGeneration: 1, workerReady: true,
    initConfig: { type: 'init', cliId: 'codex', backendType: 'remote-runner' },
    spawnedAt: Date.now(), lastMessageAt: Date.now(), hasHistory: true,
  } as unknown as DaemonSession;
  pool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
});

afterEach(() => {
  pool.setActiveSessionsRegistry(undefined);
  pool.__testOnly_resetOrdinaryImDeliveries();
  store.init(APP);
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
  scheduledTasks.clear();
});

function dispatch() {
  const outcomes: string[] = [];
  return {
    outcomes,
    reservation: undefined as string | undefined,
    fence: () => undefined,
    reserve: async function (this: { reservation?: string }, turnId: string) {
      this.reservation = turnId;
      return true;
    },
    onDispatch: (outcome: string) => { outcomes.push(outcome); },
  };
}

describe('external authorization real Worker IPC boundaries', () => {
  it('records an IPC-before-throw as dispatch_unknown and never creates a retry turn', async () => {
    worker.send.mockImplementation((message: any) => {
      sent.push(message);
      throw new Error('injected after worker.send acceptance');
    });
    const d = dispatch();
    const completion = { turnId: 'om_blocked', wait: { openId: 'ou_actor', turnIds: ['om_blocked'] } };

    expect(await continueAfterExternalAuthorization(ds, completion, undefined, d)).toBe('dispatch_unknown');
    expect(sent).toHaveLength(1);
    expect(sent[0].turnId).toMatch(/^bmx-authorized-/);
    expect(sent[0].atMostOnce).toBe(true);
    expect(d.outcomes).toEqual(['dispatch_unknown']);
    expect(ds.authorizationContinuation?.turnId).toBe(sent[0].turnId);

    // Even a direct second admission cannot mint another turn after the
    // uncertain send; the watcher's finish path likewise never retries it.
    expect(await continueAfterExternalAuthorization(ds, completion, undefined, dispatch())).toBe('turn_in_progress');
    expect(sent).toHaveLength(1);
  });

  it('continues a scheduled turn after the original terminal cleanup by re-reading authority identity', async () => {
    const taskId = 'feedbeef';
    const turnId = `schedule:${taskId}:11111111-2222-3333-4444-555555555555`;
    const caller: TrustedCaller = {
      senderType: 'user', source: 'schedule_creator', taskId,
      requestLarkAppId: APP, requestUserOpenId: 'ou_actor', requestUserUnionId: 'on_actor',
    };
    scheduledTasks.set(taskId, {
      id: taskId, ownerOpenId: 'ou_actor', ownerUnionId: 'on_actor',
      larkAppId: APP, creatorLarkAppId: APP, enabled: true,
    });
    ds.session.replyTargets = {};
    ds.session.turnReplyContexts = {};
    beginReplyTargetTurn(ds, 'om_schedule_root', turnId);
    ds.scheduledTurnCallers = new Map([[turnId, caller]]);
    ds.activeInteractiveTurn = { turnId, caller, userPrompt: 'scheduled work' };
    expect(failedTurnCaller(ds, turnId, { includeRecordedCaller: true })).toEqual(caller);

    const backend = makeExternalAuthorizationState();
    const settlements: string[] = [];
    const coordinator = new ExternalAuthorizationCoordinator({
      larkAppId: APP,
      authorizer: { begin: async () => ({ kind: 'not_needed' }), check: async () => 'valid' },
      config: { enabled: true, command: '/unused', pollIntervalMs: 60_000, waitTimeoutMs: 60_000 },
      state: backend.state,
      transport: {
        render: record => JSON.stringify(record), send: async () => 'om_auth_card',
        update: async () => undefined, notifyRaw: async () => undefined,
      },
      replayMessage: async () => undefined,
      setIngressHold: () => undefined,
      isLocal: current => pool.findActiveBySessionId(current.session.sessionId) === current,
      ownsSession: current => pool.findActiveBySessionId(current.session.sessionId) === current,
      ensureOwner: async current => pool.findActiveBySessionId(current.session.sessionId) === current,
      reattachWorker: async () => undefined,
      beginWait: () => undefined,
      settleWait: async (_current, _wait, _turnIds, result) => { settlements.push(result); },
    });
    try {
      // Authorization is requested while the original scheduled caller cache
      // is still live, and the durable wait is fully written before terminal.
      expect(await coordinator.requestTurnAuthorization(ds, turnId)).toBe('sent');
      for (let attempt = 0; attempt < 20; attempt++) {
        if ((await coordinator.waits.read(APP, ds.session.sessionId)).length === 1) break;
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(await coordinator.waits.read(APP, ds.session.sessionId)).toHaveLength(1);
      expect(sent).toHaveLength(0);

      // This is the exact cleanup invoked by worker-pool's turn_terminal path.
      pool.forgetScheduledTurnCaller(ds, turnId);
      ds.activeInteractiveTurn = undefined;
      expect(failedTurnCaller(ds, turnId, { includeRecordedCaller: true })).toBeUndefined();
      expect(matchingExternalAuthorizationTurns(ds, { openId: 'ou_actor', turnIds: [turnId] })).toEqual([turnId]);

      // Completion arrives only after terminal. The real watcher performs the
      // authority-caller check, reservation CAS and Worker IPC submission.
      worker.send.mockImplementation((message: any) => { sent.push(message); return true; });
      await coordinator.tickSessionForTest(ds);
      expect(settlements).toEqual(['submitted']);
      expect(sent).toHaveLength(1);
      expect(sent[0].trustedCaller).toMatchObject({
        senderType: 'user', source: 'schedule_creator', taskId, requestUserOpenId: 'ou_actor',
      });
      expect(await coordinator.waits.read(APP, ds.session.sessionId)).toEqual([]);
    } finally {
      coordinator.close();
      await backend.close();
    }
  });

  it('rechecks live caller permission after asynchronous identity preparation', async () => {
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    prepareRawInputTurn.mockImplementationOnce(async () => {
      markStarted();
      await gate;
    });
    worker.send.mockImplementation((message: any) => { sent.push(message); return true; });
    const d = dispatch();
    const pending = continueAfterExternalAuthorization(ds, {
      turnId: 'om_blocked', wait: { openId: 'ou_actor', turnIds: ['om_blocked'] },
    }, undefined, d);
    await started;
    const bot = getBot(APP);
    bot.resolvedAllowedUsers.splice(0);
    bot.resolvedBlockedUsers.push('ou_actor');
    release();

    expect(await pending).toBe('caller_not_allowed');
    expect(sent).toHaveLength(0);
    expect(d.reservation).toBeUndefined();
    expect(d.outcomes).toEqual([]);
    expect(ds.authorizationContinuation).toBeUndefined();
  });

  it('refuses a stale failed-turn caller when scheduled authority has been deleted', async () => {
    const taskId = 'feedbeef';
    const turnId = `schedule:${taskId}:11111111-2222-3333-4444-555555555555`;
    const caller: TrustedCaller = {
      senderType: 'user', source: 'schedule_creator', taskId,
      requestLarkAppId: APP, requestUserOpenId: 'ou_actor', requestUserUnionId: 'on_actor',
    };
    ds.session.replyTargets = {};
    ds.session.turnReplyContexts = {};
    beginReplyTargetTurn(ds, 'om_schedule_root', turnId);
    ds.scheduledTurnCallers = new Map([[turnId, caller]]);
    ds.session.lastFailedTurn = { turnId, trustedCaller: caller } as any;
    pool.forgetScheduledTurnCaller(ds, turnId);
    ds.activeInteractiveTurn = undefined;
    // The stale record alone would satisfy the old caller resolver.
    expect(failedTurnCaller(ds, turnId, { includeRecordedCaller: true })).toEqual(caller);
    expect(matchingExternalAuthorizationTurns(ds, { openId: 'ou_actor', turnIds: [turnId] })).toEqual([]);

    worker.send.mockImplementation((message: any) => { sent.push(message); return true; });
    const d = dispatch();
    expect(await continueAfterExternalAuthorization(ds, {
      turnId, wait: { openId: 'ou_actor', turnIds: [turnId] },
    }, undefined, d)).toBe('no_human_caller');
    expect(sent).toHaveLength(0);
    expect(d.outcomes).toEqual([]);
  });
});
