/**
 * A message that arrives while an HTTP trigger or a scheduled task is still
 * preparing a new session's opening turn is parked in `queuedActivationTail`.
 * Forking the opening must hand that tail over; otherwise nothing ever promotes
 * it, and a non-empty tail keeps the admission gate closed for every later
 * message (#6906).
 *
 * Drives the real trigger entry, the real inbound route and the real gate /
 * tail / promotion code. Only Lark I/O, the session store and the worker
 * child process are faked.
 *
 * Run:  bunx vitest run --project unit test/trigger-opening-follower-release.test.ts
 */
import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-trigger-follower-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  let seq = 0;
  const sessions = new Map<string, any>();
  return {
    dataDir,
    sessions,
    createSession: vi.fn((chatId: string, rootMessageId: string, title: string, chatType?: string) => {
      const session = {
        sessionId: `sess-fake-${++seq}`,
        chatId,
        rootMessageId,
        title,
        status: 'active',
        createdAt: new Date().toISOString(),
        chatType,
      };
      sessions.set(session.sessionId, session);
      return session;
    }),
    updateSession: vi.fn((session: any) => { sessions.set(session.sessionId, session); }),
    getSession: vi.fn((id: string) => sessions.get(id)),
    closeSession: vi.fn((id: string) => { const s = sessions.get(id); if (s) s.status = 'closed'; }),
    spawnWorker: vi.fn(),
    listChatBotMembers: vi.fn(async () => [] as any[]),
    collectEgressPolicies: vi.fn(() => [] as any[]),
    resolveEgressTargets: vi.fn(),
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor(public opts: Record<string, unknown>) {} },
}));

vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  replyMessage: vi.fn(async () => 'om_reply'),
  sendMessage: vi.fn(async () => 'om_top'),
  isHumanOpenId: vi.fn(async () => true),
  addReaction: vi.fn(async () => 'reaction'),
  removeReaction: vi.fn(async () => {}),
  getChatMode: vi.fn(async () => 'group'),
  getChatModeStrict: vi.fn(async () => 'group'),
  getChatName: vi.fn(async () => null),
  getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' })),
  listChatBotMembers: mocks.listChatBotMembers,
}));

vi.mock('../src/im/lark/identity-cache.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/identity-cache.js')>(),
  resolveSender: vi.fn(async (_app: string, openId?: string) => openId ? { openId, type: 'user' } : undefined),
}));

vi.mock('../src/services/groups-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/groups-store.js')>(),
  botInChat: vi.fn(async () => true),
}));

vi.mock('../src/services/session-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/session-store.js')>(),
  createSession: mocks.createSession,
  updateSession: mocks.updateSession,
  getSession: mocks.getSession,
  closeSession: mocks.closeSession,
}));

vi.mock('../src/core/self-spawn.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: mocks.spawnWorker,
}));

vi.mock('../src/core/protected-http-egress.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/protected-http-egress.js')>(),
  collectProtectedHttpEgressPolicies: mocks.collectEgressPolicies,
  resolveProtectedHttpEgressTargets: mocks.resolveEgressTargets,
}));

import { registerBot } from '../src/bot-registry.js';
import { resolveSender } from '../src/im/lark/identity-cache.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_admitFollowerBehindOpening as admitFollowerBehindOpening,
  __testOnly_cancelDaemonQueuedTurnForRecall as cancelDaemonQueuedTurnForRecallFromDaemon,
  __testOnly_forkReservedInitialRawSession as forkReservedInitialRawSession,
  __testOnly_forkReservedInitialSession as forkReservedInitialSession,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_handleThreadReply as handleThreadReply,
  __testOnly_onQueuedActivationSubmitted as onQueuedActivationSubmitted,
} from '../src/daemon.js';
import {
  acquireDeviceIsolationFreeze,
  releaseDeviceIsolationFreeze,
  resetDeviceIsolationActivationForTest,
} from '../src/core/device-isolation-activation.js';
import { executeScheduledTask } from '../src/core/session-manager.js';
import { __testOnly_resetSessionTurnQueues } from '../src/core/session-turn-queue.js';
import { triggerSessionTurn } from '../src/core/trigger-session.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { commitInitialStartOpeningCancellation, settleCancelledPendingOpeningInCommit } from '../src/core/pending-opening-stop.js';
import { handleRecalledMessageForRewind } from '../src/core/recall-rewind.js';
import {
  handleQueuedActivationSubmittedAck,
  initWorkerPool,
  promoteQueuedActivationTail,
  reserveQueuedActivationTailAdmission,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import type { ScheduledTask } from '../src/types.js';
import type { TriggerRequest } from '../src/services/trigger-types.js';

const APP = 'trigger_follower_app';
const CHAT = 'oc_trigger_follower_chat';
const OWNER = 'ou_owner';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return { promise, resolve };
}

/** A worker that submits every input at once and ACKs the tokened ones. The ACK
 *  enters at the real handler behind the `queued_activation_submitted` IPC. */
function healthyWorker(received: any[]): any {
  return Object.assign(new EventEmitter(), {
    killed: false, connected: true, exitCode: null, signalCode: null, pid: 45301,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill: vi.fn(() => true),
    send: vi.fn((message: any, cb?: (err: Error | null) => void) => {
      received.push(message);
      cb?.(null);
      const activationToken = message.queuedActivationToken;
      if (activationToken) setImmediate(() => {
        const ds = activeSessions.get(sessionKey(CHAT, APP))!;
        void handleQueuedActivationSubmittedAck({
          ds,
          msg: { sessionId: ds.session.sessionId, activationToken },
          tag: 'test',
          ownsLifecycleMutation: () => true,
          updateSession: mocks.updateSession,
          onQueuedActivationSubmitted,
        });
      });
      return true;
    }),
  });
}

/** Hold the next start before any worker exists, in one of the two shapes
 *  `forkWorker` returns true for: put off (it reports `deferred`), or still
 *  being prepared (it reports nothing until the start is final). */
function freezeDevice(): () => void {
  const frozen = acquireDeviceIsolationFreeze({ nonce: 'freeze', inventoryGeneration: '1' });
  if (!frozen.ok) throw new Error('freeze refused');
  return () => { releaseDeviceIsolationFreeze({ nonce: 'freeze', leaseId: frozen.lease.leaseId }); };
}

function holdEgressDns(): { resolve: () => void; reject: () => void } {
  let resolve!: (addresses: string[][]) => void;
  let reject!: (error: Error) => void;
  mocks.resolveEgressTargets.mockReturnValueOnce(new Promise((res, rej) => { resolve = res; reject = rej; }));
  mocks.collectEgressPolicies.mockReturnValue([{
    pluginId: 'fixture-plugin', capabilityId: 'fixture.v1', policyDigest: 'd'.repeat(64),
    policy: { id: 'p', targets: [{ scheme: 'https', host: 'api.example.invalid', port: 443, denyRoutes: [] }] },
  }]);
  return { resolve: () => resolve([['2001:db8::40']]), reject: () => reject(new Error('ENOTFOUND')) };
}

const holds: Array<[string, () => () => void]> = [
  ['put off by a device freeze', freezeDevice],
  ['preparing its egress DNS', () => holdEgressDns().resolve],
];

/** Longer than the daemon's 100 ms release retry. */
const settle = () => new Promise(resolve => setTimeout(resolve, 300));

function humanMessage(messageId: string, text: string): any {
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: CHAT,
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
  };
}

function chatCtx(messageId: string): any {
  return { chatId: CHAT, messageId, chatType: 'group', scope: 'chat', anchor: CHAT, larkAppId: APP };
}

function triggerRequest(options?: TriggerRequest['options']): TriggerRequest {
  return {
    source: { type: 'webhook', connectorId: 'conn_1', requestId: 'req_1' },
    target: { kind: 'turn', botId: APP, chatId: CHAT },
    envelope: { format: 'botmux.webhook.v1', sourceName: 'alerts', trusted: false, payload: { alert: 'OPENING' } },
    ...(options ? { options } : {}),
  };
}

describe('messages that arrive before a new session has forked its opening', () => {
  /** Everything the daemon sent to the worker child, in order. */
  let received: any[];
  let reserved: ReturnType<typeof deferred>;
  let mayFork: ReturnType<typeof deferred>;
  const holdBeforeFork = async () => { reserved.resolve(); await mayFork.promise; };

  beforeEach(() => {
    vi.clearAllMocks();
    received = [];
    mocks.sessions.clear();
    activeSessions.clear();
    __testOnly_resetSessionTurnQueues();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
      chatReplyMode: 'chat',
    } as any);
    bot.resolvedAllowedUsers = [OWNER];
    setActiveSessionsRegistry(activeSessions);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onQueuedActivationSubmitted, // as wired by the daemon
    } as any);
    mocks.spawnWorker.mockReset().mockImplementation(() => healthyWorker(received));
    mocks.updateSession.mockImplementation((session: any) => { mocks.sessions.set(session.sessionId, session); });
    mocks.collectEgressPolicies.mockReset().mockReturnValue([]);
    mocks.resolveEgressTargets.mockReset();
    // Chat openings look up the roster between reserving the route and forking.
    // Holding that lookup open is exactly the window under test.
    reserved = deferred();
    mayFork = deferred();
    mocks.listChatBotMembers.mockReset().mockImplementation(async () => {
      await holdBeforeFork();
      return [];
    });
  });

  afterEach(() => {
    resetDeviceIsolationActivationForTest();
    setActiveSessionsRegistry(undefined);
    activeSessions.clear();
  });

  afterAll(() => { rmSync(mocks.dataDir, { recursive: true, force: true }); });

  const deliveredTurns = () => received
    .filter(message => message.type === 'message')
    .map(message => message.turnId);

  // Each follower waits for the previous worker ACK. Start the retry
  // observation window only after the last submission has been acknowledged.
  async function settleDeferredFollowers(ds: DaemonSession, count: number) {
    await vi.waitFor(() => {
      expect(deliveredTurns()).toHaveLength(count);
      expect(ds.session.queuedActivationPending).toBeFalsy();
      expect(ds.initialStartPending).toBe(false);
    }, { timeout: 3000 });
    await settle();
  }

  const say = (messageId: string, text: string) =>
    handleThreadReply(humanMessage(messageId, text), chatCtx(messageId));

  /** Start an opening and park one message behind it before it forks. */
  async function openWithFollower(startOpening: () => Promise<unknown>) {
    const opening = startOpening();
    await reserved.promise;
    const ds = activeSessions.get(sessionKey(CHAT, APP))!;
    expect(ds.initialStartPending).toBe(true);
    expect(mocks.spawnWorker).not.toHaveBeenCalled();
    await say('om_in_window', 'IN_WINDOW');
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_in_window']);
    return { ds, opening };
  }

  /** One message inside the window, one long after the opening was forked. */
  async function runFollowers(startOpening: () => Promise<unknown>): Promise<DaemonSession> {
    const { ds, opening } = await openWithFollower(startOpening);
    mayFork.resolve();
    await opening;
    expect(mocks.spawnWorker).toHaveBeenCalledTimes(1);
    await settle();

    await say('om_later', 'LATER');
    await settle();
    return ds;
  }

  const trigger = (
    options?: TriggerRequest['options'],
    extra: Partial<TriggerRequest> = {},
    internal?: Parameters<typeof triggerSessionTurn>[2],
  ) => triggerSessionTurn({ ...triggerRequest(options), ...extra }, { larkAppId: APP, activeSessions }, internal);

  const runScheduledTask = () => executeScheduledTask({
    id: 'task_1', name: 'nightly', prompt: 'OPENING', enabled: true,
    schedule: '0 0 * * *', parsed: { kind: 'cron', expr: '0 0 * * *', display: 'nightly' },
    larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'chat', workingDir: '/tmp',
    createdAt: new Date().toISOString(),
  } as unknown as ScheduledTask, activeSessions, () => {}, undefined, {
    onBeforeDispatch: async () => { await holdBeforeFork(); },
  });

  /** Every way a trigger or a scheduled task forks the opening of its own session. */
  const openings: Array<[string, () => Promise<unknown>]> = [
    ['HTTP trigger, fire-and-forget', () => trigger()],
    ['HTTP trigger, asyncReturnSessionId', () => trigger({ asyncReturnSessionId: true })],
    ['HTTP trigger, waitForFinalOutput', () => trigger({ waitForFinalOutput: true, timeoutMs: 1000 })],
    ['HTTP trigger, live card', () => trigger(undefined, { presentation: { liveCard: 'on-start' } })],
    ['internal trigger, stable turn id', () => trigger(undefined, {}, { stableTurnId: 'stable_1' })],
    ['scheduled task', runScheduledTask],
  ];

  it('control: an opening sent by a person hands its followers over', async () => {
    const ds = await runFollowers(() =>
      handleNewTopic(humanMessage('om_opening', 'OPENING'), chatCtx('om_opening')));

    expect(deliveredTurns()).toEqual(['om_in_window', 'om_later']);
    expect(ds.session.queuedActivationTail).toBeUndefined();
  });

  it.each(openings)('%s: the opening hands its followers over', async (_name, startOpening) => {
    const ds = await runFollowers(startOpening);

    expect(deliveredTurns()).toEqual(['om_in_window', 'om_later']);
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
  });

  describe.each(holds)('an opening that is %s', (_hold, holdStart) => {
    it.each(openings)('%s: keeps its followers behind it until it starts', async (_name, startOpening) => {
      const { ds, opening } = await openWithFollower(startOpening);
      const letStart = holdStart();
      mayFork.resolve();
      await opening;
      await settle();
      // The fork was accepted but no worker exists yet. Promoting a follower now
      // would give its activation token to the opening, whose ACK would then
      // settle a message the CLI never received.
      expect(mocks.spawnWorker).not.toHaveBeenCalled();
      expect(ds.session.queuedActivationPending).toBeFalsy();
      await say('om_while_held', 'WHILE_HELD');
      expect(ds.session.queuedActivationTail?.map(entry => entry.turnId))
        .toEqual(['om_in_window', 'om_while_held']);
      letStart();
      await settleDeferredFollowers(ds, 2);

      expect(mocks.spawnWorker).toHaveBeenCalledTimes(1);
      const init = received.find(message => message.type === 'init');
      expect(JSON.stringify(init)).toContain('OPENING');
      expect(init.queuedActivationToken).toBeUndefined();
      expect(deliveredTurns()).toEqual(['om_in_window', 'om_while_held']);
      expect(ds.session.queuedActivationTail).toBeUndefined();
      expect(ds.initialStartPending).toBe(false);
    });
  });

  /** The opening is gone: the next message starts the CLI with the first
   *  follower, and everything after it follows in order. */
  async function expectFollowersRecover(ds: DaemonSession) {
    expect(received).toEqual([]);
    await say('om_later', 'LATER');
    await settle();
    expect(received.find(message => message.type === 'init').turnId).toBe('om_in_window');
    expect(deliveredTurns()).toEqual(['om_later']);
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
  }

  it.each(openings)('%s: an opening whose egress DNS fails leaves its followers recoverable, in order', async (_name, startOpening) => {
    const { ds, opening } = await openWithFollower(startOpening);
    const dns = holdEgressDns();
    mayFork.resolve();
    await opening;
    dns.reject();
    await settle();
    mocks.collectEgressPolicies.mockReturnValue([]);
    await expectFollowersRecover(ds);
  });

  // The route was held for a message that then never reached the tail.
  it.each([
    ['cannot be built', 'accepted'],
    ['cannot be built', 'rejected'],
    ['cannot be saved', 'rejected'],
  ] as const)('a follower that %s does not keep the route held once its deferred opening is %s', async (failure, outcome) => {
    const opening = trigger();
    await reserved.promise;
    const ds = activeSessions.get(sessionKey(CHAT, APP))!;
    const senderLookup = deferred();
    vi.mocked(resolveSender).mockImplementationOnce(async () => {
      await senderLookup.promise;
      if (failure === 'cannot be built') throw new Error('sender lookup failed');
      return { openId: OWNER, type: 'user' } as any;
    });
    const follower = say('om_in_window', 'IN_WINDOW').catch(() => {});
    await settle();
    const letStart = freezeDevice();
    mayFork.resolve();
    await opening;
    if (failure === 'cannot be saved') {
      mocks.updateSession.mockImplementationOnce(() => { throw new Error('disk full'); });
    }
    senderLookup.resolve();
    await follower;
    await settle();
    expect(ds.session.queuedActivationTail).toBeUndefined();
    if (outcome === 'rejected') mocks.spawnWorker.mockImplementationOnce(() => { throw new Error('spawn failed'); });
    letStart();
    await settle();
    expect(ds.initialStartPending).toBe(false);

    await say('om_later', 'LATER');
    await say('om_last', 'LAST');
    await settle();
    const turns = received.filter(message => message.type === 'init' || message.type === 'message')
      .map(message => message.turnId);
    expect(turns.slice(-2)).toEqual(['om_later', 'om_last']);
    expect(ds.session.queuedActivationTail).toBeUndefined();
  });

  it('a follower still being built when its opening is deferred waits for the start too', async () => {
    const opening = trigger();
    await reserved.promise;
    const ds = activeSessions.get(sessionKey(CHAT, APP))!;
    const senderLookup = deferred();
    vi.mocked(resolveSender).mockImplementationOnce(async () => {
      await senderLookup.promise;
      return { openId: OWNER, type: 'user' } as any;
    });
    const follower = say('om_in_window', 'IN_WINDOW');
    await settle();
    expect(ds.session.queuedActivationTail).toBeUndefined();
    const letStart = freezeDevice();
    mayFork.resolve();
    await opening;
    senderLookup.resolve();
    await follower;
    await settle();
    expect(ds.session.queuedActivationPending).toBeFalsy();
    letStart();
    await settleDeferredFollowers(ds, 1);

    expect(received.find(message => message.type === 'init').queuedActivationToken).toBeUndefined();
    expect(deliveredTurns()).toEqual(['om_in_window']);
    expect(ds.initialStartPending).toBe(false);
  });

  it('a deferred opening that then fails to start leaves its followers recoverable, in order', async () => {
    const { ds, opening } = await openWithFollower(() => trigger());
    const letStart = freezeDevice();
    mayFork.resolve();
    await opening;
    mocks.spawnWorker.mockImplementationOnce(() => { throw new Error('spawn failed'); });
    letStart();
    await settle();
    await expectFollowersRecover(ds);
  });

  it('leaves the route open when nobody was waiting behind the opening', async () => {
    mayFork.resolve();
    await trigger();
    const ds = activeSessions.get(sessionKey(CHAT, APP))!;
    expect(ds.initialStartPending).toBe(false);
    await say('om_later', 'LATER');
    expect(deliveredTurns()).toEqual(['om_later']);
  });

  describe('a pinned opening cancelled before its fork helper', () => {
    let cancelledOpeningSeq = 0;
    const makeOpeningDs = (raw: boolean): DaemonSession => {
      const session = {
        sessionId: `sess-cancelled-${raw ? 'raw' : 'structured'}-${++cancelledOpeningSeq}`,
        chatId: CHAT,
        rootMessageId: 'om_root',
        title: 't',
        status: 'active',
        createdAt: new Date().toISOString(),
        cliId: 'claude-code',
        chatType: 'group',
        scope: 'chat',
      };
      mocks.sessions.set(session.sessionId, session);
      return {
        session,
        worker: null,
        workerPort: null,
        workerToken: null,
        larkAppId: APP,
        chatId: CHAT,
        chatType: 'group',
        scope: 'chat',
        spawnedAt: Date.now(),
        lastMessageAt: Date.now(),
        hasHistory: false,
        initialStartPending: true,
        pendingRepo: false,
        ...(raw
          ? { pendingRawInput: '/compact', pendingRawTurnId: 'om_m1' }
          : { pendingPrompt: 'M1 opening', pendingTurnId: 'om_m1' }),
      } as DaemonSession;
    };

    async function admitSurvivor(ds: DaemonSession): Promise<void> {
      const reservation = reserveQueuedActivationTailAdmission(ds);
      await admitFollowerBehindOpening(ds, reservation, {
        userPrompt: 'M2 survivor',
        turnId: 'om_m2',
        build: async () => ({ content: 'M2 survivor', isFollowUp: true }),
      });
      expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_m2']);
    }

    beforeEach(() => { mayFork.resolve(); });
    afterEach(() => { vi.useRealTimers(); });

    it.each([false, true])('cold-forks the surviving follower after cancellation (raw=%s)', async raw => {
      const ds = makeOpeningDs(raw);
      activeSessions.set(sessionKey(CHAT, APP), ds);
      await admitSurvivor(ds);
      expect(commitInitialStartOpeningCancellation(ds, { expectedTurnId: 'om_m1' }).cancelled).toBe(true);

      vi.useFakeTimers();
      if (raw) forkReservedInitialRawSession(ds, []);
      else expect(forkReservedInitialSession(ds, [])).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();

      await vi.waitFor(() => expect(mocks.spawnWorker).toHaveBeenCalledTimes(1));
      const init = received.find(message => message.type === 'init');
      expect(init?.turnId).toBe('om_m2');
      expect(init?.prompt).toContain('M2 survivor');
      expect(mocks.listChatBotMembers).toHaveBeenCalled();
      expect(ds.session.queuedActivationTail).toBeUndefined();
    });

    it('cold-forks a follower whose build finishes after the opening was cancelled and skipped', async () => {
      const ds = makeOpeningDs(false);
      activeSessions.set(sessionKey(CHAT, APP), ds);
      const buildGate = deferred();
      const reservation = reserveQueuedActivationTailAdmission(ds);
      const admission = admitFollowerBehindOpening(ds, reservation, {
        userPrompt: 'M2 late survivor',
        turnId: 'om_m2',
        build: async () => {
          await buildGate.promise;
          return { content: 'M2 late survivor', isFollowUp: true };
        },
      });
      expect(commitInitialStartOpeningCancellation(ds, { expectedTurnId: 'om_m1' }).cancelled).toBe(true);
      expect(ds.session.queuedActivationTail).toBeUndefined();
      expect(forkReservedInitialSession(ds, [])).toBe(false);

      buildGate.resolve();
      await admission;
      await vi.waitFor(() => expect(mocks.spawnWorker).toHaveBeenCalledTimes(1));
      const init = received.find(message => message.type === 'init');
      expect(init?.turnId).toBe('om_m2');
      expect(init?.prompt).toContain('M2 late survivor');
      expect(ds.session.queuedActivationTail).toBeUndefined();
    });

    it('reports a pending opening cancellation from the recall path instead of ignoring it', async () => {
      const ds = makeOpeningDs(false);
      ds.session.replyTargets = { om_m1: { senderOpenId: OWNER, updatedAt: new Date().toISOString() } };
      activeSessions.set(sessionKey(CHAT, APP), ds);
      let durable: any;
      mocks.updateSession.mockImplementation((session: any) => {
        durable = structuredClone(session);
        mocks.sessions.set(session.sessionId, session);
      });
      mocks.updateSession.mockImplementationOnce(() => { throw new Error('disk full'); });
      const sendNotice = vi.fn(async () => {});

      vi.useFakeTimers();
      const result = await handleRecalledMessageForRewind(
        { larkAppId: APP, chatId: CHAT, messageId: 'om_m1' },
        {
          activeSessions,
          dataDir: mocks.dataDir,
          canOperate: () => true,
          sendNotice,
          sendRewindConfirmCard: vi.fn(async () => {}),
          cancelQueuedTurn: vi.fn(async () => 'no_worker' as const),
          cancelDaemonQueuedTurn: async (target, turnId) =>
            cancelDaemonQueuedTurnForRecallFromDaemon(target, turnId),
          isRecallActionEnabled: () => true,
          executeRewind: vi.fn(),
        },
      );
      expect(result).toEqual({
        action: 'notified_cancel_failed',
        sessionId: ds.session.sessionId,
        turnId: 'om_m1',
        reason: 'persistence_pending',
      });
      expect(sendNotice).toHaveBeenCalledTimes(1);
      expect(forkReservedInitialSession(ds, [])).toBe(false);
      expect(mocks.spawnWorker).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(200);
      vi.useRealTimers();
      await vi.waitFor(() => {
        expect(durable?.cancelledActivationTurnIds).toContain('om_m1');
        expect(ds.activationCancellationPending).toBeUndefined();
      });
      expect(mocks.spawnWorker).not.toHaveBeenCalled();
    });

    it('upgrades and cold-forks a fresh-session survivor after a failed pinned opening cancellation retry', async () => {
      const ds = makeOpeningDs(false);
      activeSessions.set(sessionKey(CHAT, APP), ds);
      await admitSurvivor(ds);
      let durable: any;
      mocks.updateSession.mockImplementation((session: any) => {
        durable = structuredClone(session);
        mocks.sessions.set(session.sessionId, session);
      });
      mocks.updateSession.mockImplementationOnce(() => { throw new Error('disk full'); });

      vi.useFakeTimers();
      expect(cancelDaemonQueuedTurnForRecallFromDaemon(ds, 'om_m1')).toBe(false);
      expect(ds.cancelledInitialOpeningTurnId).toBe('om_m1');
      await vi.advanceTimersByTimeAsync(1_000);
      vi.useRealTimers();

      await vi.waitFor(() => expect(mocks.spawnWorker).toHaveBeenCalledTimes(1));
      const init = received.find(message => message.type === 'init');
      expect(init?.turnId).toBe('om_m2');
      expect(init?.prompt).toContain('M2 survivor');
      expect(durable?.cancelledActivationTurnIds).toContain('om_m1');
      expect(ds.activationCancellationPending).toBeUndefined();
    });

    it('preserves the pendingRepo gate and upgrades a fresh-session survivor on cancellation retry', async () => {
      const session = {
        sessionId: `sess-pending-retry-${++cancelledOpeningSeq}`,
        chatId: CHAT,
        rootMessageId: 'om_root',
        title: 't',
        status: 'active',
        createdAt: new Date().toISOString(),
        cliId: 'claude-code',
        chatType: 'group',
        scope: 'chat',
        queued: true,
        queuedPrompt: 'OPENING',
        pendingRepoSetup: { mode: 'picker', prompt: 'OPENING', turnId: 'om_m1' },
        queuedActivationTail: [{
          id: 'tail-survivor',
          order: 1,
          turnId: 'om_m2',
          userPrompt: 'SURVIVOR',
          cliInput: { content: 'SURVIVOR', isFollowUp: true },
        }],
      };
      mocks.sessions.set(session.sessionId, session);
      const ds = {
        session,
        worker: null,
        workerPort: null,
        workerToken: null,
        larkAppId: APP,
        chatId: CHAT,
        chatType: 'group',
        scope: 'chat',
        spawnedAt: Date.now(),
        lastMessageAt: Date.now(),
        hasHistory: false,
        initialStartPending: false,
        pendingRepo: true,
        pendingPrompt: 'OPENING',
        pendingTurnId: 'om_m1',
      } as DaemonSession;
      activeSessions.set(sessionKey(CHAT, APP), ds);
      let durable: any;
      mocks.updateSession.mockImplementation((row: any) => {
        durable = structuredClone(row);
        mocks.sessions.set(row.sessionId, row);
      });
      mocks.updateSession.mockImplementationOnce(() => { throw new Error('disk full'); });

      vi.useFakeTimers();
      expect(cancelDaemonQueuedTurnForRecallFromDaemon(ds, 'om_m1')).toBe(false);
      expect(ds.activationCancellationPending).toBe(true);
      await vi.advanceTimersByTimeAsync(200);
      vi.useRealTimers();
      await vi.waitFor(() => {
        expect(ds.activationCancellationPending).toBeUndefined();
        expect(durable?.cancelledActivationTurnIds).toContain('om_m1');
      });
      expect(ds.pendingRepo).toBe(true);
      expect(ds.session.pendingRepoSetup).toMatchObject({
        mode: 'picker',
        prompt: '',
        cancelledCardTurnId: 'om_m1',
      });
      expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_m2']);
      expect(mocks.spawnWorker).not.toHaveBeenCalled();

      const forkWorker = vi.fn(() => true);
      const outcome = await settleCancelledPendingOpeningInCommit(ds, {
        expectedTurnId: 'om_m1',
        pinWorkingDir: vi.fn(),
        ensureSessionWhiteboard: vi.fn(),
        canPrepareTurn: () => true,
        isStillCurrent: () => true,
        isCodexApp: false,
        promoteQueuedActivationTail: (target, opts) => promoteQueuedActivationTail(target, opts),
        forkWorker,
        markInitialUserTurnPending: vi.fn(),
        publishAttentionPatch: vi.fn(),
      });

      expect(outcome).toEqual({ kind: 'promoted_tail', cancelledTurnId: 'om_m1', forkAccepted: true });
      expect(forkWorker).toHaveBeenCalledTimes(1);
      const input = forkWorker.mock.calls[0]?.[1] as any;
      expect(input.isFollowUp).not.toBe(true);
      expect(String(input.content)).toContain('SURVIVOR');
      expect(ds.pendingRepo).toBe(false);
      expect(ds.session.pendingRepoSetup).toBeUndefined();
      expect(mocks.listChatBotMembers).toHaveBeenCalled();
    });

    it('blocks the fork when cancellation persistence fails and retries the durable tombstone', async () => {
      const ds = makeOpeningDs(false);
      activeSessions.set(sessionKey(CHAT, APP), ds);
      let durable: any;
      mocks.updateSession.mockImplementation((session: any) => {
        durable = structuredClone(session);
        mocks.sessions.set(session.sessionId, session);
      });
      mocks.updateSession.mockImplementationOnce(() => { throw new Error('disk full'); });

      vi.useFakeTimers();
      expect(cancelDaemonQueuedTurnForRecallFromDaemon(ds, 'om_m1')).toBe(false);
      expect(ds.cancelledInitialOpeningTurnId).toBe('om_m1');
      expect(ds.activationCancellationPending).toBe(true);
      expect(ds.session.cancelledActivationTurnIds).toContain('om_m1');
      expect(forkReservedInitialSession(ds, [])).toBe(false);
      expect(mocks.spawnWorker).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(200);
      vi.useRealTimers();
      await vi.waitFor(() => {
        expect(durable?.cancelledActivationTurnIds).toContain('om_m1');
        expect(ds.activationCancellationPending).toBeUndefined();
      });
      expect(mocks.spawnWorker).not.toHaveBeenCalled();
    });

    it.each([false, true])('retries promotion after a transient store failure (raw=%s)', async raw => {
      const ds = makeOpeningDs(raw);
      activeSessions.set(sessionKey(CHAT, APP), ds);
      await admitSurvivor(ds);
      expect(commitInitialStartOpeningCancellation(ds, { expectedTurnId: 'om_m1' }).cancelled).toBe(true);

      vi.useFakeTimers();
      mocks.updateSession.mockImplementationOnce(() => { throw new Error('SQLITE_BUSY_TEST'); });
      if (raw) forkReservedInitialRawSession(ds, []);
      else expect(forkReservedInitialSession(ds, [])).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.spawnWorker).not.toHaveBeenCalled();
      expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_m2']);

      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(mocks.spawnWorker).toHaveBeenCalledTimes(1));
      expect(received.find(message => message.type === 'init')?.turnId).toBe('om_m2');
    });
  });

  it('clears the durable activation journal and promotes the successor after the worker removes a recalled queued turn', async () => {
    const session = {
      sessionId: 'sess-recall-journal',
      chatId: CHAT,
      rootMessageId: 'om_root',
      title: 't',
      status: 'active',
      createdAt: new Date().toISOString(),
      cliId: 'claude-code',
      chatType: 'group',
      scope: 'chat',
      queuedActivationPending: true,
      queuedActivationToken: 'tok-head',
      queuedActivationTurnId: 'om_head',
      queuedActivationInput: { content: 'HEAD', isFollowUp: true },
      queuedActivationTail: [
        { id: 'tail-next', order: 2, turnId: 'om_next', userPrompt: 'NEXT', cliInput: { content: 'NEXT', isFollowUp: true } },
      ],
      replyTargets: { om_head: { senderOpenId: OWNER, updatedAt: new Date().toISOString() } },
    };
    mocks.sessions.set(session.sessionId, session);
    const worker = {
      killed: false,
      send: vi.fn(() => true),
      on: vi.fn(),
      off: vi.fn(),
      once: vi.fn(),
    };
    const ds = {
      session,
      worker,
      larkAppId: APP,
      chatId: CHAT,
      chatType: 'group',
      scope: 'chat',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
      hasHistory: true,
    } as unknown as DaemonSession;
    activeSessions.set(sessionKey(CHAT, APP), ds);

    const result = await handleRecalledMessageForRewind(
      { larkAppId: APP, chatId: CHAT, messageId: 'om_head' },
      {
        activeSessions,
        dataDir: mocks.dataDir,
        canOperate: () => true,
        sendNotice: vi.fn(async () => {}),
        sendRewindConfirmCard: vi.fn(async () => {}),
        cancelQueuedTurn: vi.fn(async () => 'queued_removed' as const),
        cancelDaemonQueuedTurn: async (target, turnId) => cancelDaemonQueuedTurnForRecallFromDaemon(target, turnId),
        isRecallActionEnabled: () => true,
        executeRewind: vi.fn(),
      },
    );

    expect(result).toEqual({ action: 'queued_cancelled', sessionId: session.sessionId, turnId: 'om_head' });
    expect(ds.session.cancelledActivationTurnIds).toContain('om_head');
    expect(ds.session.queuedActivationTurnId).toBe('om_next');
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', turnId: 'om_next' }));
    expect(mocks.sessions.get(session.sessionId)?.cancelledActivationTurnIds).toContain('om_head');
    expect(mocks.sessions.get(session.sessionId)?.queuedActivationTurnId).toBe('om_next');
  });

  it('keeps the recalled head tombstoned and retries durable cleanup after a transient store failure', async () => {
    const session = {
      sessionId: 'sess-recall-journal-retry',
      chatId: CHAT,
      rootMessageId: 'om_root',
      title: 't',
      status: 'active',
      createdAt: new Date().toISOString(),
      cliId: 'claude-code',
      chatType: 'group',
      scope: 'chat',
      queuedActivationPending: true,
      queuedActivationToken: 'tok-head',
      queuedActivationTurnId: 'om_head',
      queuedActivationInput: { content: 'HEAD', isFollowUp: true },
      queuedActivationTail: [
        { id: 'tail-next', order: 2, turnId: 'om_next', userPrompt: 'NEXT', cliInput: { content: 'NEXT', isFollowUp: true } },
      ],
      replyTargets: { om_head: { senderOpenId: OWNER, updatedAt: new Date().toISOString() } },
    };
    mocks.sessions.set(session.sessionId, session);
    const worker = {
      killed: false,
      send: vi.fn(() => true),
      on: vi.fn(),
      off: vi.fn(),
      once: vi.fn(),
    };
    const ds = {
      session,
      worker,
      larkAppId: APP,
      chatId: CHAT,
      chatType: 'group',
      scope: 'chat',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
      hasHistory: true,
    } as unknown as DaemonSession;
    activeSessions.set(sessionKey(CHAT, APP), ds);

    vi.useFakeTimers();
    mocks.updateSession.mockImplementationOnce(() => { throw new Error('SQLITE_BUSY_TEST'); });
    const sendNotice = vi.fn(async () => {});
    const result = await handleRecalledMessageForRewind(
      { larkAppId: APP, chatId: CHAT, messageId: 'om_head' },
      {
        activeSessions,
        dataDir: mocks.dataDir,
        canOperate: () => true,
        sendNotice,
        sendRewindConfirmCard: vi.fn(async () => {}),
        cancelQueuedTurn: vi.fn(async () => 'queued_removed' as const),
        cancelDaemonQueuedTurn: async (target, turnId) => cancelDaemonQueuedTurnForRecallFromDaemon(target, turnId),
        isRecallActionEnabled: () => true,
        executeRewind: vi.fn(),
      },
    );
    expect(result).toEqual({
      action: 'notified_cancel_failed',
      sessionId: session.sessionId,
      turnId: 'om_head',
      reason: 'persistence_pending',
    });
    expect(sendNotice).toHaveBeenCalledTimes(1);
    expect(ds.session.cancelledActivationTurnIds).toContain('om_head');
    expect(ds.activationCancellationPending).toBe(true);
    expect(ds.session.queuedActivationTurnId).toBe('om_head');

    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(ds.activationCancellationPending).toBeUndefined();
      expect(ds.session.queuedActivationTurnId).toBe('om_next');
    });
    expect(ds.session.cancelledActivationTurnIds).toContain('om_head');
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', turnId: 'om_next' }));
  });
});
