import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-principal-live-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  process.env.BOTMUX_XPI_ENABLED = 'true';
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  return {
    dataDir,
    messageSequence: 0,
    sendMessage: vi.fn(async () => `om_out_${++mocks.messageSequence}`),
    replyMessage: vi.fn(async () => `om_reply_${++mocks.messageSequence}`),
    updateMessage: vi.fn(async () => undefined),
    deleteMessage: vi.fn(async () => true),
    addReaction: vi.fn(async () => 'reaction'),
    getChatMode: vi.fn(async () => 'group' as const),
    forkWorker: vi.fn(),
    forkAdoptWorker: vi.fn(),
    sendWorkerInput: vi.fn(),
    downloadResources: vi.fn(async () => ({ attachments: [], needLogin: false })),
    getAvailableBots: vi.fn(async () => []),
    ensureSessionWhiteboard: vi.fn(),
    resolveSender: vi.fn(async (_appId: string, openId?: string) => (
      openId ? { openId, type: 'user' as const, name: openId } : undefined
    )),
    emitHookEvent: vi.fn(),
    workerInputs: [] as Array<{
      kind: 'fork' | 'live';
      laneId: string;
      turnId: string;
      workingDir?: string;
      content: string;
    }>,
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor(_opts: unknown) {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() { return this; } },
  LoggerLevel: { info: 2 },
}));

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({
    onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
  })),
}));

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    sendMessage: mocks.sendMessage,
    replyMessage: mocks.replyMessage,
    updateMessage: mocks.updateMessage,
    deleteMessage: mocks.deleteMessage,
    addReaction: mocks.addReaction,
    getChatMode: mocks.getChatMode,
    getChatModeStrict: mocks.getChatMode,
  };
});

vi.mock('../src/daemon-internal-client-wrapper.js', () => ({
  createDaemonClientFor: vi.fn(() => ({
    request: vi.fn(async () => ({ status: 200, raw: '', body: { sessions: [] } })),
  })),
}));

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return {
    ...actual,
    forkWorker: mocks.forkWorker,
    forkAdoptWorker: mocks.forkAdoptWorker,
    sendWorkerInput: mocks.sendWorkerInput,
  };
});

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return {
    ...actual,
    downloadResources: mocks.downloadResources,
    getAvailableBots: mocks.getAvailableBots,
    ensureSessionWhiteboard: mocks.ensureSessionWhiteboard,
  };
});

vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: mocks.resolveSender };
});

vi.mock('../src/services/hook-runner.js', async () => {
  const actual = await vi.importActual<any>('../src/services/hook-runner.js');
  return { ...actual, emitHookEvent: mocks.emitHookEvent };
});

import {
  __testOnly_resetBotRegistry,
  registerBot,
} from '../src/bot-registry.js';
import {
  freezePrincipalLaneTurnBinding,
  readPrincipalLaneTurnBinding,
} from '../src/core/principal-lane-turn.js';
import {
  __testOnly_setupWorkerHandlers,
  initWorkerPool,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import {
  __resetPrincipalLaneAdmissions,
  principalLanePendingAdmissionKey,
  withPrincipalLaneAdmission,
} from '../src/core/principal-lane-admission.js';
import {
  activeSessionKey,
  sessionKey,
  type DaemonSession,
} from '../src/core/types.js';
import { restoreActiveSessions } from '../src/core/session-manager.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_decideLivePrincipalLaneReference as decideLivePrincipalLaneReference,
  __testOnly_driveNextPrincipalLaneTurn as driveNextPrincipalLaneTurn,
  __testOnly_handlePrincipalLaneLiveMessage as handlePrincipalLaneLiveMessage,
  __testOnly_handleNewTopic as handleRealNewTopic,
  __testOnly_handleThreadReply as handleRealThreadReply,
  __testOnly_onPrincipalLaneWorkerExit as onPrincipalLaneWorkerExit,
  __testOnly_onPrincipalLaneTurnTerminal as onPrincipalLaneTurnTerminal,
  __testOnly_sessionReply as sessionReply,
} from '../src/daemon.js';
import {
  __testOnly_dispatchHumanMessageViaHandlers,
  type EventHandlers,
  type RoutingContext,
} from '../src/im/lark/event-dispatcher.js';
import {
  handleCardAction,
  type CardHandlerDeps,
} from '../src/im/lark/card-handler.js';
import * as sessionStore from '../src/services/session-store.js';
import {
  attachOrdinaryTurnRecovery,
  beginOrdinaryTurnRecovery,
  cancelOrdinaryTurnRecoveryForStop,
  cancelOrdinaryTurnRecoveryForUserInput,
  disposeOrdinaryTurnRecovery,
  handleOrdinaryTurnRecoveryTerminal,
  ordinaryTurnRecoveryArmed,
} from '../src/services/ordinary-turn-recovery.js';
import {
  _resetForTest as resetAskBroker,
  registerAsk,
  setCanTalkChecker,
  setCardDispatcher,
} from '../src/core/ask-broker.js';
import type { AskResult } from '../src/core/ask-types.js';
import { __resetPeerCrossRefCacheForTest } from '../src/services/peer-cross-ref-store.js';

const appId = 'app-principal-live';
const chatId = 'oc_principal_live';
const sourceRootId = 'om_source_root';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'live-test', GIT_AUTHOR_EMAIL: 'live-test@example.test',
      GIT_COMMITTER_NAME: 'live-test', GIT_COMMITTER_EMAIL: 'live-test@example.test',
    },
  }).trim();
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function message(sender: 'a' | 'b' | 'c', messageId: string, text = messageId) {
  return {
    sender: {
      sender_type: 'user',
      sender_id: { open_id: `ou_${sender}`, union_id: `on_${sender}` },
    },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
  };
}

function context(messageId: string): RoutingContext {
  return {
    chatId,
    messageId,
    chatType: 'group',
    scope: 'chat',
    anchor: chatId,
    larkAppId: appId,
  };
}

function sourceDaemonSession(session: ReturnType<typeof sessionStore.createSession>): DaemonSession {
  return {
    session,
    worker: { killed: false, send: vi.fn() } as any,
    workerPort: null,
    workerToken: null,
    workerGeneration: 1,
    larkAppId: appId,
    chatId,
    chatType: 'group',
    scope: 'chat',
    spawnedAt: Date.now(),
    cliVersion: 'test',
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: session.workingDir,
  };
}

function laneByPrincipal(principalKey: string): DaemonSession | undefined {
  return [...activeSessions.values()].find(
    ds => ds.session.principalLane?.principalKey === principalKey,
  );
}

describe('principal lane production live acceptance', () => {
  let repo: string;
  let sourceDs: DaemonSession;
  let handlers: EventHandlers;
  let legacyReply: ReturnType<typeof vi.fn>;
  let legacyNewTopic: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    rmSync(mocks.dataDir, { recursive: true, force: true });
    mkdirSync(mocks.dataDir, { recursive: true });
    process.env.BOTMUX_XPI_ENABLED = 'true';
    __resetPeerCrossRefCacheForTest();
    __testOnly_resetBotRegistry();
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: ['ou_a', 'ou_b', 'ou_c'],
    });

    repo = join(mocks.dataDir, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'master');
    writeFileSync(join(repo, 'README.md'), 'live acceptance\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'fixture');

    sessionStore.init(appId);
    const source = sessionStore.createSession(
      chatId, sourceRootId, 'source', 'group', 'chat', { source: 'ordinary-feishu' },
    );
    source.larkAppId = appId;
    source.ownerOpenId = 'ou_a';
    source.ownerUnionId = 'on_a';
    source.creatorOpenId = 'ou_a';
    source.lastCallerOpenId = 'ou_a';
    source.workingDir = repo;
    source.workerGeneration = 1;
    source.lastCliInput = { content: 'existing source turn' };
    sessionStore.updateSession(source);
    sourceDs = sourceDaemonSession(source);
    activeSessions.clear();
    setActiveSessionsRegistry(activeSessions);
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: ds => ds?.workingDir ?? repo,
      getActiveCount: () => activeSessions.size,
      closeSession: vi.fn(async () => true),
    });
    __resetPrincipalLaneAdmissions();
    activeSessions.set(sessionKey(chatId, appId), sourceDs);

    mocks.messageSequence = 0;
    mocks.workerInputs.length = 0;
    vi.clearAllMocks();
    mocks.sendMessage.mockImplementation(async () => `om_out_${++mocks.messageSequence}`);
    mocks.replyMessage.mockImplementation(async () => `om_reply_${++mocks.messageSequence}`);
    mocks.downloadResources.mockResolvedValue({ attachments: [], needLogin: false });
    mocks.forkWorker.mockImplementation((ds: DaemonSession, input: any, opts?: any) => {
      const turnId = String(opts?.turnId ?? input?.turnId ?? '');
      const laneId = ds.session.principalLane?.laneId ?? 'legacy';
      if (turnId === 'om_c1') {
        throw new Error('synthetic worker fork failure');
      }
      const generation = Math.max(ds.workerGeneration ?? 0, ds.session.workerGeneration ?? 0) + 1;
      ds.workerGeneration = generation;
      ds.session.workerGeneration = generation;
      opts?.onWorkerGenerationReserved?.(generation);
      ds.worker = { killed: false, send: vi.fn() } as any;
      freezePrincipalLaneTurnBinding(ds, turnId, generation);
      opts?.onIpcDispatchAttempted?.();
      mocks.workerInputs.push({
        kind: 'fork', laneId, turnId, workingDir: ds.workingDir,
        content: String(input?.content ?? input ?? ''),
      });
      return true;
    });
    mocks.forkAdoptWorker.mockImplementation((ds: DaemonSession, opts?: any) => {
      const turnId = String(opts?.turnId ?? '');
      const generation = Math.max(ds.workerGeneration ?? 0, ds.session.workerGeneration ?? 0) + 1;
      ds.workerGeneration = generation;
      ds.session.workerGeneration = generation;
      opts?.onWorkerGenerationReserved?.(generation);
      ds.worker = { killed: false, send: vi.fn() } as any;
      opts?.onIpcDispatchAttempted?.();
      mocks.workerInputs.push({
        kind: 'fork', laneId: ds.session.principalLane?.laneId ?? 'legacy', turnId,
        workingDir: ds.workingDir, content: String(opts?.prompt ?? ''),
      });
      return 'accepted';
    });
    mocks.sendWorkerInput.mockImplementation((ds: DaemonSession, input: any, turnId: string) => {
      if (ds.session.principalLane && turnId === 'om_c1') {
        throw new Error('synthetic worker input failure');
      }
      const generation = ds.workerGeneration ?? ds.session.workerGeneration ?? 1;
      ds.workerGeneration = generation;
      ds.session.workerGeneration = generation;
      freezePrincipalLaneTurnBinding(ds, turnId, generation);
      mocks.workerInputs.push({
        kind: 'live',
        laneId: ds.session.principalLane?.laneId ?? 'legacy',
        turnId,
        workingDir: ds.workingDir,
        content: String(input?.content ?? input ?? ''),
      });
      return true;
    });

    legacyReply = vi.fn(async () => undefined);
    legacyNewTopic = vi.fn(async () => undefined);
    handlers = {
      handleCardAction: vi.fn(async () => undefined),
      handlePrincipalLaneMessage: handlePrincipalLaneLiveMessage,
      handleThreadReply: legacyReply,
      handleNewTopic: legacyNewTopic,
    };
  });

  afterEach(() => {
    process.env.BOTMUX_XPI_ENABLED = 'true';
    resetAskBroker();
    activeSessions.clear();
    sessionStore.init(appId);
    __resetPeerCrossRefCacheForTest();
    __testOnly_resetBotRegistry();
    rmSync(mocks.dataDir, { recursive: true, force: true });
  });

  const dispatch = (sender: 'a' | 'b' | 'c', messageId: string, text = messageId) => {
    const data = message(sender, messageId, text);
    const ctx = context(messageId);
    return __testOnly_dispatchHumanMessageViaHandlers(
      appId, handlers, { data, ctx, ownsSession: true }, 0,
    );
  };

  it('ask-only folded-topic replies settle or drop without creating principal lanes', async () => {
    resetAskBroker();
    const settled: Array<{ askId: string; result: AskResult }> = [];
    const delivered: string[] = [];
    const principalHandled: boolean[] = [];
    setCanTalkChecker(() => true);
    setCardDispatcher({
      send: async ask => { delivered.push(ask.askId); return { messageId: `om_ask_card_${delivered.length}` }; },
      onSettle: (ask, result) => { settled.push({ askId: ask.askId, result }); },
    });
    const registerTopicAsk = (requestId: string, answererOpenId?: string): Promise<AskResult> => {
      const waiting = registerAsk({
        larkAppId: appId, chatId, rootMessageId: 'om_folded_ask_root', sessionId: sourceDs.session.sessionId,
        requestId, originKind: 'explicit', ...(answererOpenId ? { answererOpenId } : {}),
        questions: [{
          prompt: '选哪个？', multiSelect: false,
          options: [{ key: 'one', label: '一' }, { key: 'two', label: '二' }],
        }],
        timeoutMs: 60_000,
      });
      void waiting.catch(() => undefined);
      return waiting;
    };
    const probeHandlers: EventHandlers = {
      ...handlers,
      handlePrincipalLaneMessage: async (data, ctx, ownsSession) => {
        const handled = await handlePrincipalLaneLiveMessage(data, ctx, ownsSession);
        principalHandled.push(handled);
        return handled;
      },
      handleThreadReply: handleRealThreadReply,
    };
    const dispatchAskOnly = async (sender: 'b' | 'c', messageId: string, text: string) => {
      const beforeWorkerInputs = mocks.workerInputs.length;
      const data = message(sender, messageId, text) as any;
      data.message.root_id = 'om_folded_ask_root';
      data.message.thread_id = 'omt_folded_ask_root';
      const ctx: RoutingContext = {
        ...context(messageId), replyRootId: 'om_folded_ask_root', regularGroupTopLevel: false, askTextReplyOnly: true,
      };
      await __testOnly_dispatchHumanMessageViaHandlers(appId, probeHandlers, { data, ctx, ownsSession: true }, 0);
      expect(mocks.workerInputs.slice(beforeWorkerInputs)).toEqual([]);
    };

    await dispatch('a', 'om_ask_only_source_a1', 'A long task');
    const answered = registerTopicAsk('ask-only-normal');
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    await dispatchAskOnly('b', 'om_ask_only_b1', '两个都不要');
    await expect(answered).resolves.toMatchObject({ kind: 'answered', comment: '两个都不要' });

    // Dispatcher saw the card, but it settled before daemon admission: late text is dropped.
    await dispatchAskOnly('b', 'om_ask_only_b2_late', '迟到的一句');

    // A talk-allowed but non-designated sender must not settle the card or start business work.
    const unauthorized = registerTopicAsk('ask-only-designated', 'ou_b');
    void unauthorized;
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    await dispatchAskOnly('c', 'om_ask_only_c1_unauthorized', '我来替他回答');

    expect(settled).toHaveLength(1);
    expect({
      principalHandled,
      bLaneCreated: !!laneByPrincipal('user:union:on_b'),
      cLaneCreated: !!laneByPrincipal('user:union:on_c'),
    }).toEqual({ principalHandled: [false, false, false], bLaneCreated: false, cLaneCreated: false });
  }, 30_000);

  it.each(['dispatch', 'direct'] as const)('ask-only ownership loss via %s never creates a topic or worker turn', async mode => {
    await dispatch('a', `om_ask_only_lost_source_${mode}`, 'A long task');
    const beforeWorkerInputs = mocks.workerInputs.length;
    activeSessions.clear(); // The alias owner closes while ask-only routing is in flight.
    const messageId = `om_ask_only_lost_${mode}`;
    const data = message('b', messageId, '两个都不要') as any;
    data.message.root_id = 'om_folded_ask_root';
    data.message.thread_id = 'omt_folded_ask_root';
    const ctx: RoutingContext = {
      ...context(messageId), replyRootId: 'om_folded_ask_root', regularGroupTopLevel: false, askTextReplyOnly: true,
    };

    if (mode === 'direct') {
      await handleRealNewTopic(data, ctx);
    } else {
      await __testOnly_dispatchHumanMessageViaHandlers(appId, {
        ...handlers, handleThreadReply: handleRealThreadReply, handleNewTopic: handleRealNewTopic,
      }, { data, ctx, ownsSession: false }, 0);
    }

    expect(mocks.workerInputs.slice(beforeWorkerInputs)).toEqual([]);
    expect(activeSessions.size).toBe(0);
  }, 30_000);

  function waitForSourceRecovery(bootstrap = true) {
    const live = sourceDs.session;
    if (bootstrap) {
      expect(sessionStore.ensurePrincipalLaneSource({
        sourceSessionId: live.sessionId,
        caller: { senderType: 'user', kind: 'union', unionId: 'on_a' },
      }).status).toBe('ready');
    }
    const timers: Array<() => void> = [];
    const cancel = vi.fn();
    const enqueue = vi.fn(() => true);
    const persist = vi.fn(() => sessionStore.updateSession(live));
    const fail = (turnId: string) => handleOrdinaryTurnRecoveryTerminal(sourceDs.session, {
      turnId, status: 'failed', errorCode: 'provider_unexpected_eof', retryable: true,
    });
    live.turnReplyContexts = { om_waiting: { target: { mode: 'thread', rootMessageId: 'om_root' } } };
    live.replyTargets = { om_waiting: { updatedAt: '2026-08-13T00:00:00.000Z', senderOpenId: 'ou_a' } };
    attachOrdinaryTurnRecovery(live, {
      schedule: (_delay, run) => { timers.push(run); return run; },
      cancel, enqueue, warn: vi.fn(), persist,
      now: () => 1_000, backoffMs: [2_000],
    });
    beginOrdinaryTurnRecovery(live, 'om_waiting');
    expect(fail('om_waiting')?.status).toBe('backoff');
    return { live, timers, cancel, enqueue, persist, fail };
  }

  function duringSourceHydration(...actions: Array<() => void>) {
    const hydrate = sessionStore.hydratePrincipalLaneForIngress;
    const spy = vi.spyOn(sessionStore, 'hydratePrincipalLaneForIngress');
    for (const action of actions) {
      spy.mockImplementationOnce(async (...args) => {
        const result = await hydrate(...args);
        action();
        return result;
      });
    }
    return spy;
  }

  it('keeps source recovery bound across hydration and disposes its timer on close (#6834)', async () => {
    const { live, timers, cancel, enqueue, fail } = waitForSourceRecovery();
    try {
      live.title = 'stale local title';
      await dispatch('a', 'om_resume_source', 'Next turn');
      expect(mocks.workerInputs.map(row => row.turnId)).toEqual(['om_resume_source']);
      expect(ordinaryTurnRecoveryArmed(sourceDs.session)).toBe(true);
      expect(sourceDs.session.title).toBe('source');
      expect(cancelOrdinaryTurnRecoveryForUserInput(sourceDs.session, 'om_resume_source')?.status)
        .toBe('cancelled');
      expect(cancel).toHaveBeenCalledWith(timers[0]);
      expect(beginOrdinaryTurnRecovery(sourceDs.session, 'om_resume_source')?.status).toBe('running');
      expect(fail('om_resume_source')?.status).toBe('backoff');
      expect(timers).toHaveLength(2);
      disposeOrdinaryTurnRecovery(sourceDs.session);
      expect(cancel).toHaveBeenCalledWith(timers[1]);
      expect(ordinaryTurnRecoveryArmed(live)).toBe(false);
      for (const run of timers) run();
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      disposeOrdinaryTurnRecovery(live);
    }
  });

  it.each([false, true])('preserves a stop whose write failed (source already bound=%s) (#6834)', async bound => {
    const { live, timers, persist, enqueue } = waitForSourceRecovery(bound);
    try {
      persist.mockImplementationOnce(() => { throw new Error('stop write failed'); });
      expect(() => cancelOrdinaryTurnRecoveryForStop(live)).toThrow('stop write failed');
      expect(sessionStore.getSessionFresh(live.sessionId)?.ordinaryTurnRecovery?.status).toBe('backoff');
      const turnId = bound ? 'om_stop_bound' : 'om_stop_first';
      await dispatch('a', turnId);
      expect(mocks.workerInputs.map(row => row.turnId)).toEqual([turnId]);
      expect(sourceDs.session.ordinaryTurnRecovery?.status).toBe('cancelled');
      expect(sessionStore.getSessionFresh(live.sessionId)?.ordinaryTurnRecovery?.status).toBe('cancelled');
      persist.mockImplementationOnce(() => { throw new Error('begin write failed'); });
      expect(() => beginOrdinaryTurnRecovery(live, turnId)).toThrow('begin write failed');
      for (const run of timers) run();
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      disposeOrdinaryTurnRecovery(live);
    }
  });

  it.each(['stop', 'continue'] as const)('keeps the whole row after a concurrent %s (#6834)', async mode => {
    const { live, timers } = waitForSourceRecovery();
    const spy = duringSourceHydration(() => {
      if (mode === 'stop') cancelOrdinaryTurnRecoveryForStop(live);
      else timers[0]();
    });
    try {
      const turnId = mode === 'stop' ? 'om_after_stop' : 'om_after_continue';
      await dispatch('a', turnId);
      expect(mocks.workerInputs.map(row => row.turnId)).toEqual([turnId]);
      for (const row of [sourceDs.session, sessionStore.getSessionFresh(live.sessionId)!]) {
        expect(row.ordinaryTurnRecovery?.status).toBe(mode === 'stop' ? 'cancelled' : 'running');
        if (mode === 'continue') {
          const retry = row.ordinaryTurnRecovery!.currentTurnId;
          expect(retry).not.toBe('om_waiting');
          expect(row.turnReplyContexts?.[retry]?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root' });
          expect(row.replyTargets?.[retry]?.senderOpenId).toBe('ou_a');
        }
      }
    } finally {
      spy.mockRestore();
      disposeOrdinaryTurnRecovery(live);
    }
  });

  it('rejects the stale message if the recovery changes again during the re-read (#6834)', async () => {
    const { live, timers } = waitForSourceRecovery();
    const spy = duringSourceHydration(timers[0], () => cancelOrdinaryTurnRecoveryForStop(live));
    try {
      await dispatch('a', 'om_twice_stale');
      expect(spy).toHaveBeenCalledTimes(2);
      expect(mocks.workerInputs).toEqual([]);
      expect(live.ordinaryTurnRecovery?.status).toBe('cancelled');
      expect(sessionStore.getSessionFresh(live.sessionId)?.ordinaryTurnRecovery?.status).toBe('cancelled');
    } finally {
      spy.mockRestore();
      disposeOrdinaryTurnRecovery(live);
    }
  });

  it.each(['close', 'replace runtime', 'replace session', 'change id'] as const)('refuses stale hydration on %s (#6834)', async action => {
    const live = sourceDs.session;
    const id = live.sessionId;
    const spy = duringSourceHydration(() => {
      if (action === 'close') {
        live.status = 'closed';
        sessionStore.updateSession(live);
      } else if (action === 'replace runtime') {
        activeSessions.set(sessionKey(chatId, appId), sourceDaemonSession(live));
      } else if (action === 'change id') {
        live.sessionId = 'replacement';
      } else {
        sourceDs.session = structuredClone(live);
      }
    });
    try {
      await dispatch('a', 'om_late_' + action.replace(' ', '_'));
      expect(spy).toHaveBeenCalledWith(id, 'source');
      if (action === 'close') expect(live.status).toBe('closed');
      expect(mocks.workerInputs).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  function replaceSourceInChat(): DaemonSession {
    const key = sessionKey(chatId, appId);
    sessionStore.closeSession(sourceDs.session.sessionId, { cleanupBridgeMarkers: false });
    activeSessions.delete(key);
    const next = sessionStore.createSession(
      chatId, 'om_new_source', 'replacement', 'group', 'chat', { source: 'ordinary-feishu' },
    );
    Object.assign(next, {
      larkAppId: appId, ownerOpenId: 'ou_a', ownerUnionId: 'on_a',
      creatorOpenId: 'ou_a', lastCallerOpenId: 'ou_a', workingDir: repo, workerGeneration: 1,
    });
    sessionStore.updateSession(next);
    const replacement = sourceDaemonSession(next);
    activeSessions.set(key, replacement);

    return replacement;
  }

  it('leaves the chat admission key free for a replacement source after a stale first read (#6834)', async () => {
    const spy = duringSourceHydration(replaceSourceInChat);
    try {
      await dispatch('a', 'om_stale_first');
      expect(mocks.workerInputs).toEqual([]);
      // Keep the retired queue busy so idle rebinding cannot conceal an
      // alias published before the stale hydration was rejected.
      const retired = principalLanePendingAdmissionKey({
        larkAppId: appId,
        sourceSessionId: sourceDs.session.sessionId,
        principalKey: sourceDs.session.principalLane!.principalKey,
      });
      await withPrincipalLaneAdmission(retired, () => dispatch('a', 'om_fresh_first'));
      expect(mocks.workerInputs.map(row => row.turnId)).toEqual(['om_fresh_first']);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([false, true])('keeps turns in order after replacing a bound source in the same chat (ready=%s)', async ready => {
    const initial = `om_before_close_${ready}`;
    await dispatch('a', initial);
    expect(sourceDs.activeInteractiveTurn?.turnId).toBe(initial);

    const replacement = replaceSourceInChat();
    const replacementId = replacement.session.sessionId;
    if (ready) {
      const result = sessionStore.bootstrapPrincipalLaneSourceForIngress({
        sourceSessionId: replacementId, caller: { kind: 'union', senderType: 'user', unionId: 'on_a' },
      });
      expect(result.status).toBe('ready');
    }

    const turns = Array.from({ length: 5 }, (_, i) => `om_after_close_${ready}_${i}`);
    await Promise.all(turns.map(id => dispatch('a', id)));
    expect(mocks.workerInputs.map(row => row.turnId)).toEqual([initial, turns[0]]);
    expect(replacement.activeInteractiveTurn?.turnId).toBe(turns[0]);
    expect(replacement.session.sessionId).toBe(replacementId);
    expect(replacement.session.principalLaneQueuedTurns?.map(row => row.turnId)).toEqual(turns.slice(1));
  });

  it('drives the real live handler through durable B/C lanes and isolated worker turns', async () => {
    await dispatch('a', 'om_a1', 'A long task');
    expect(sourceDs.activeInteractiveTurn?.turnId).toBe('om_a1');

    const bDownloadEntered = deferred();
    const releaseBDownload = deferred();
    mocks.downloadResources.mockImplementation(async (_app: string, messageId: string) => {
      if (messageId === 'om_b1') {
        bDownloadEntered.resolve();
        await releaseBDownload.promise;
      }
      return { attachments: [], needLogin: false };
    });

    const b1 = dispatch('b', 'om_b1', 'B first');
    await bDownloadEntered.promise;
    const b2 = dispatch('b', 'om_b2', 'B second');
    const c1 = dispatch('c', 'om_c1', 'C fails once');
    await c1;
    const c2 = dispatch('c', 'om_c2', 'C retries');
    await c2;

    expect(mocks.workerInputs.some(row => row.turnId === 'om_c1')).toBe(false);
    expect(mocks.workerInputs.some(row => row.turnId === 'om_c2')).toBe(true);
    expect(mocks.workerInputs.some(row => row.turnId === 'om_b1')).toBe(false);
    expect(mocks.workerInputs.some(row => row.turnId === 'om_b2')).toBe(false);
    expect(sourceDs.activeInteractiveTurn?.turnId).toBe('om_a1');

    releaseBDownload.resolve();
    await Promise.all([b1, b2]);
    expect(legacyReply).not.toHaveBeenCalled();
    expect(legacyNewTopic).not.toHaveBeenCalled();
    expect(mocks.replyMessage.mock.calls.some(call =>
      call[1] === 'om_c1' && String(call[2]).includes('其他对话不受影响'))).toBe(true);

    const resolvedB = sessionStore.resolvePrincipalLaneForIngress({
      sourceSessionId: sourceDs.session.sessionId,
      identity: { larkAppId: appId, unionId: 'on_b', openId: 'ou_b' },
    });
    const resolvedC = sessionStore.resolvePrincipalLaneForIngress({
      sourceSessionId: sourceDs.session.sessionId,
      identity: { larkAppId: appId, unionId: 'on_c', openId: 'ou_c' },
    });
    expect(resolvedB.status).toBe('ready');
    expect(resolvedC.status).toBe('ready');
    if (resolvedB.status !== 'ready' || resolvedC.status !== 'ready') {
      throw new Error('expected durable B/C lanes');
    }
    const hydratedB = await sessionStore.hydratePrincipalLaneForIngress(
      sourceDs.session.sessionId, resolvedB.laneId,
    );
    const hydratedC = await sessionStore.hydratePrincipalLaneForIngress(
      sourceDs.session.sessionId, resolvedC.laneId,
    );
    expect(hydratedB.status).toBe('ready');
    expect(hydratedC.status).toBe('ready');
    if (hydratedB.status !== 'ready' || hydratedC.status !== 'ready') {
      throw new Error('expected hydrated B/C lanes');
    }

    const b = laneByPrincipal('user:union:on_b')!;
    const c = laneByPrincipal('user:union:on_c')!;
    // The worker revokes live-send authority before its terminal IPC. That
    // earlier revoke may clear activeInteractiveTurn, but must not open a gap
    // where a third same-lane message can overtake B1's terminal boundary.
    b.activeInteractiveTurn = undefined;
    await dispatch('b', 'om_b3', 'B third after revoke');
    expect(mocks.workerInputs.some(row => row.turnId === 'om_b1')).toBe(true);
    expect(mocks.workerInputs.some(row => row.turnId === 'om_b2')).toBe(false);
    expect(mocks.workerInputs.some(row => row.turnId === 'om_b3')).toBe(false);
    const b1Generation = b.principalLaneRunningTurn!.workerGeneration;
    expect(b.principalLaneRunningTurn).toEqual({
      turnId: 'om_b1',
      workerGeneration: b1Generation,
    });
    expect(b.session.principalLaneQueuedTurns).toMatchObject([
      { turnId: 'om_b2', dispatchState: 'queued' },
      { turnId: 'om_b3', dispatchState: 'queued' },
    ]);
    expect(onPrincipalLaneTurnTerminal(b, 'om_stale', b1Generation)).toBe(false);
    expect(onPrincipalLaneTurnTerminal(b, 'om_b1', b1Generation - 1)).toBe(false);
    expect(onPrincipalLaneWorkerExit(b, b1Generation - 1)).toBe(false);
    expect(b.principalLaneRunningTurn).toEqual({
      turnId: 'om_b1',
      workerGeneration: b1Generation,
    });
    expect(mocks.workerInputs.some(row => row.turnId === 'om_b2')).toBe(false);

    // Full-turn FIFO: B2 is not merely ordered after B1's input; it remains
    // outside the worker until B1's exact terminal edge releases the lane.
    expect(onPrincipalLaneTurnTerminal(b, 'om_b1', b1Generation)).toBe(true);
    const turnOrder = mocks.workerInputs.map(row => row.turnId);
    expect(turnOrder.indexOf('om_b1')).toBeGreaterThanOrEqual(0);
    expect(turnOrder.indexOf('om_b1')).toBeLessThan(turnOrder.indexOf('om_b2'));
    expect(b.activeInteractiveTurn?.turnId).toBe('om_b2');
    expect(b.session.principalLaneQueuedTurns).toMatchObject([
      { turnId: 'om_b2', dispatchState: 'attempting' },
      { turnId: 'om_b3', dispatchState: 'queued' },
    ]);
    const b2Generation = b.principalLaneRunningTurn!.workerGeneration;
    expect(onPrincipalLaneWorkerExit(b, b2Generation - 1)).toBe(false);
    expect(b.principalLaneRunningTurn?.turnId).toBe('om_b2');
    // The exact generation exit atomically terminalizes the commit-unknown
    // head, persists a separate owner notice, and advances without replaying B2.
    expect(onPrincipalLaneWorkerExit(b, b2Generation)).toBe(true);
    expect(b.principalLaneRunningTurn).toBeUndefined();
    expect(b.session.principalLaneDispatchUnknownNotices).toMatchObject([
      { turnId: 'om_b2', noticePending: true },
    ]);
    await vi.waitFor(() => {
      expect(mocks.workerInputs.some(row => row.turnId === 'om_b3')).toBe(true);
    });
    expect(mocks.workerInputs.filter(row => row.turnId === 'om_b2')).toHaveLength(1);
    expect(activeSessions.get(activeSessionKey(b))).toBe(b);
    expect(activeSessions.get(activeSessionKey(c))).toBe(c);
    expect(b.worker).not.toBe(sourceDs.worker);
    expect(c.worker).not.toBe(sourceDs.worker);
    expect(b.worker).not.toBe(c.worker);
    expect(b.workingDir).toBe(hydratedB.session.workingDir);
    expect(c.workingDir).toBe(hydratedC.session.workingDir);
    expect(b.workingDir).not.toBe(repo);
    expect(c.workingDir).not.toBe(repo);
    expect(b.workingDir).not.toBe(c.workingDir);
    expect(hydratedB.worktree.worktreeGitCommonDir).toBe(hydratedC.worktree.worktreeGitCommonDir);

    const db = new DatabaseSync(join(mocks.dataDir, 'session-stores', appId, 'sessions.db'));
    try {
      expect((db.prepare('SELECT COUNT(*) AS n FROM principal_lane_worktrees')
        .get() as { n: number }).n).toBe(2);
    } finally { db.close(); }

    const replyB1 = await sessionReply(
      chatId, 'B1 reply', 'text', appId, 'om_b1', { sourceSessionId: b.session.sessionId },
    );
    const replyB = await sessionReply(
      chatId, 'B reply', 'text', appId, 'om_b2', { sourceSessionId: b.session.sessionId },
    );
    const replyB3 = await sessionReply(
      chatId, 'B3 reply', 'text', appId, 'om_b3', { sourceSessionId: b.session.sessionId },
    );
    const replyC = await sessionReply(
      chatId, 'C reply', 'text', appId, 'om_c2', { sourceSessionId: c.session.sessionId },
    );
    expect(sessionStore.readTrustedMessageProvenance(
      replyB1, sourceDs.session.sessionId,
    )).toMatchObject({
      laneId: b.session.principalLane!.laneId,
      sessionId: b.session.sessionId,
      turnId: 'om_b1',
      workerGeneration: b.workerGeneration,
    });
    expect(sessionStore.readTrustedMessageProvenance(
      replyB, sourceDs.session.sessionId,
    )).toMatchObject({
      laneId: b.session.principalLane!.laneId,
      sessionId: b.session.sessionId,
      turnId: 'om_b2',
      workerGeneration: b.workerGeneration,
    });
    expect(sessionStore.readTrustedMessageProvenance(
      replyC, sourceDs.session.sessionId,
    )).toMatchObject({
      laneId: c.session.principalLane!.laneId,
      sessionId: c.session.sessionId,
      turnId: 'om_c2',
      workerGeneration: c.workerGeneration,
    });

    const cardDeps: CardHandlerDeps = {
      activeSessions,
      sessionReply,
      lastRepoScan: new Map(),
    };
    const cardAction = (ds: DaemonSession, cardMessageId: string) => handleCardAction({
      operator: { open_id: 'ou_b', union_id: 'on_b' },
      context: { open_message_id: cardMessageId },
      action: {
        value: {
          action: 'acceptance_probe',
          root_id: chatId,
          session_id: ds.session.sessionId,
        },
      },
    }, cardDeps, appId);

    await expect(cardAction(b, replyB3)).resolves.toBeUndefined();
    await expect(cardAction(b, replyC)).resolves.toMatchObject({
      toast: { type: 'warning' },
    });
    b.currentTurnId = 'om_b_future';
    await expect(cardAction(b, replyB3)).resolves.toMatchObject({
      toast: { type: 'warning' },
    });
    b.currentTurnId = 'om_b3';
    b.workerGeneration = (b.workerGeneration ?? 0) + 1;
    b.session.workerGeneration = b.workerGeneration;
    await expect(cardAction(b, replyB3)).resolves.toMatchObject({
      toast: { type: 'warning' },
    });
  }, 30_000);

  it('keeps a queued FIFO head retryable when fork fails before worker IPC', async () => {
    await dispatch('a', 'om_retry_source', 'source active');
    await dispatch('c', 'om_retry_seed', 'materialize C');
    const c = laneByPrincipal('user:union:on_c')!;
    const caller = {
      requestLarkAppId: appId,
      requestUserOpenId: 'ou_c',
      requestUserUnionId: 'on_c',
      senderType: 'user' as const,
    };
    c.worker = null;
    c.activeInteractiveTurn = undefined;
    c.principalLaneRunningTurn = undefined;
    c.session.principalLaneQueuedTurns = [
      {
        version: 1,
        turnId: 'om_retry_head',
        caller,
        userPrompt: 'retry head',
        title: 'retry head',
        cliInput: { content: 'retry head', resources: [] },
        codexAppReceiveSteer: true,
        createdAt: new Date().toISOString(),
        resume: true,
        dispatchState: 'queued',
      },
      {
        version: 1,
        turnId: 'om_retry_follower',
        caller,
        userPrompt: 'retry follower',
        title: 'retry follower',
        cliInput: { content: 'retry follower', resources: [] },
        createdAt: new Date().toISOString(),
        resume: true,
        dispatchState: 'queued',
      },
    ];
    sessionStore.updateSession(c.session);
    mocks.forkWorker.mockImplementationOnce(() => {
      throw new Error('synthetic pre-IPC fork failure');
    });

    expect(driveNextPrincipalLaneTurn(c)).toBe(false);
    expect(c.session.principalLaneQueuedTurns).toMatchObject([
      { turnId: 'om_retry_head', dispatchState: 'queued' },
      { turnId: 'om_retry_follower', dispatchState: 'queued' },
    ]);
    expect(mocks.workerInputs.some(row => row.turnId === 'om_retry_follower')).toBe(false);

    expect(driveNextPrincipalLaneTurn(c)).toBe(true);
    expect(c.session.principalLaneQueuedTurns).toMatchObject([
      { turnId: 'om_retry_head', dispatchState: 'attempting' },
      { turnId: 'om_retry_follower', dispatchState: 'queued' },
    ]);
    expect(mocks.workerInputs.filter(row => row.turnId === 'om_retry_head')).toHaveLength(1);
    expect(mocks.forkWorker).toHaveBeenLastCalledWith(c, expect.objectContaining({
      content: 'retry head', codexAppReceiveSteer: true,
    }), expect.objectContaining({ turnId: 'om_retry_head' }), {
      onExecutionCapacityRejected: expect.any(Function),
    });
    expect(mocks.workerInputs.some(row => row.turnId === 'om_retry_follower')).toBe(false);
  }, 30_000);

  it('self-wakes a queued FIFO head after a pre-IPC fork rejection', async () => {
    await dispatch('a', 'om_reject_source', 'source active');
    await dispatch('c', 'om_reject_seed', 'materialize C');
    const c = laneByPrincipal('user:union:on_c')!;
    const caller = {
      requestLarkAppId: appId,
      requestUserOpenId: 'ou_c',
      requestUserUnionId: 'on_c',
      senderType: 'user' as const,
    };
    c.worker = null;
    c.activeInteractiveTurn = undefined;
    c.principalLaneRunningTurn = undefined;
    c.session.principalLaneQueuedTurns = [{
      version: 1,
      turnId: 'om_reject_head',
      caller,
      userPrompt: 'rejected head',
      title: 'rejected head',
      cliInput: { content: 'rejected head', resources: [] },
      createdAt: new Date().toISOString(),
      resume: true,
      dispatchState: 'queued',
    }];
    sessionStore.updateSession(c.session);
    mocks.forkWorker.mockImplementationOnce(() => false);

    expect(driveNextPrincipalLaneTurn(c)).toBe(false);
    expect(c.session.principalLaneQueuedTurns).toMatchObject([
      { turnId: 'om_reject_head', dispatchState: 'queued' },
    ]);
    expect(mocks.workerInputs.some(row => row.turnId === 'om_reject_head')).toBe(false);

    await vi.waitFor(() => {
      expect(mocks.workerInputs.filter(row => row.turnId === 'om_reject_head')).toHaveLength(1);
    }, { timeout: 2_000, interval: 10 });
    expect(c.session.principalLaneQueuedTurns).toMatchObject([
      { turnId: 'om_reject_head', dispatchState: 'attempting' },
    ]);
    expect(c.principalLaneDispatchRetry).toBeUndefined();
  }, 30_000);

  it('does not let a stale retry timer dispatch a replacement FIFO head', async () => {
    await dispatch('a', 'om_stale_source', 'source active');
    await dispatch('c', 'om_stale_seed', 'materialize C');
    const c = laneByPrincipal('user:union:on_c')!;
    const caller = {
      requestLarkAppId: appId,
      requestUserOpenId: 'ou_c',
      requestUserUnionId: 'on_c',
      senderType: 'user' as const,
    };
    c.worker = null;
    c.activeInteractiveTurn = undefined;
    c.principalLaneRunningTurn = undefined;
    c.session.principalLaneQueuedTurns = [{
      version: 1,
      turnId: 'om_stale_original',
      caller,
      userPrompt: 'stale original',
      title: 'stale original',
      cliInput: { content: 'stale original', resources: [] },
      createdAt: new Date().toISOString(),
      resume: true,
      dispatchState: 'queued',
    }];
    sessionStore.updateSession(c.session);
    mocks.forkWorker.mockImplementationOnce(() => false);

    expect(driveNextPrincipalLaneTurn(c)).toBe(false);
    c.session.principalLaneQueuedTurns = [{
      ...c.session.principalLaneQueuedTurns[0]!,
      turnId: 'om_stale_replacement',
      userPrompt: 'replacement',
      title: 'replacement',
      cliInput: { content: 'replacement', resources: [] },
      dispatchState: 'queued',
    }];
    sessionStore.updateSession(c.session);

    await new Promise(resolve => setTimeout(resolve, 150));
    expect(mocks.workerInputs.some(row => (
      row.turnId === 'om_stale_original' || row.turnId === 'om_stale_replacement'
    ))).toBe(false);
    expect(c.principalLaneDispatchRetry).toBeUndefined();
  }, 30_000);

  it('persists real explicit-send IPC provenance and routes own/foreign references', async () => {
    await dispatch('a', 'om_ipc_a', 'A active');
    await dispatch('b', 'om_ipc_b', 'B active');
    await dispatch('c', 'om_ipc_c', 'C active');

    const b = laneByPrincipal('user:union:on_b')!;
    const c = laneByPrincipal('user:union:on_c')!;
    const generation = b.workerGeneration!;
    const worker = Object.assign(new EventEmitter(), {
      killed: false,
      connected: true,
      send: vi.fn(),
      kill: vi.fn(),
    });
    b.worker = worker as any;
    __testOnly_setupWorkerHandlers(
      b,
      worker as any,
      { ready: true, failureNotified: false },
      generation,
    );

    worker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_ipc_b',
      messageId: 'om_ipc_b_progress',
      responseKind: 'progress',
    });
    worker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_ipc_b',
      messageId: 'om_ipc_b_final',
      responseKind: 'final',
    });

    for (const messageId of ['om_ipc_b_progress', 'om_ipc_b_final']) {
      expect(sessionStore.readTrustedMessageProvenance(
        messageId, sourceDs.session.sessionId,
      )).toMatchObject({
        messageId,
        direction: 'outbound',
        laneId: b.session.principalLane!.laneId,
        sessionId: b.session.sessionId,
        turnId: 'om_ipc_b',
        principalKey: 'user:union:on_b',
        workerGeneration: generation,
      });
    }

    expect(decideLivePrincipalLaneReference({
      sourceSessionId: sourceDs.session.sessionId,
      larkAppId: appId,
      callerPrincipalKey: 'user:union:on_b',
      callerLaneId: b.session.principalLane!.laneId,
      parentId: 'om_ipc_b_progress',
    }).decision).toMatchObject({
      kind: 'route_lane',
      laneId: b.session.principalLane!.laneId,
      reason: 'trusted_own_reference',
    });

    expect(decideLivePrincipalLaneReference({
      sourceSessionId: sourceDs.session.sessionId,
      larkAppId: appId,
      callerPrincipalKey: 'user:union:on_c',
      callerLaneId: c.session.principalLane!.laneId,
      parentId: 'om_ipc_b_final',
    }).decision).toEqual({
      kind: 'suggestion',
      targetLaneId: b.session.principalLane!.laneId,
      targetSessionId: b.session.sessionId,
    });

    b.activeInteractiveTurn = undefined;
    expect(decideLivePrincipalLaneReference({
      sourceSessionId: sourceDs.session.sessionId,
      larkAppId: appId,
      callerPrincipalKey: 'user:union:on_c',
      callerLaneId: c.session.principalLane!.laneId,
      parentId: 'om_ipc_b_final',
    }).decision).toMatchObject({
      kind: 'route_lane',
      laneId: c.session.principalLane!.laneId,
      reason: 'existing_caller_lane',
    });

    const nextGeneration = generation + 1;
    b.workerGeneration = nextGeneration;
    b.session.workerGeneration = nextGeneration;
    const nextWorker = Object.assign(new EventEmitter(), {
      killed: false,
      connected: true,
      send: vi.fn(),
      kill: vi.fn(),
    });
    b.worker = nextWorker as any;
    __testOnly_setupWorkerHandlers(
      b,
      nextWorker as any,
      { ready: true, failureNotified: false },
      nextGeneration,
    );

    worker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_ipc_b',
      messageId: 'om_stale_worker_reply',
      responseKind: 'final',
    });
    nextWorker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_missing_binding',
      messageId: 'om_missing_binding_reply',
      responseKind: 'final',
    });
    b.workerGeneration = nextGeneration + 1;
    b.session.workerGeneration = nextGeneration + 1;
    nextWorker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_ipc_b',
      messageId: 'om_stale_generation_reply',
      responseKind: 'final',
    });
    expect(sessionStore.readTrustedMessageProvenance(
      'om_stale_worker_reply', sourceDs.session.sessionId,
    )).toBeUndefined();
    expect(sessionStore.readTrustedMessageProvenance(
      'om_missing_binding_reply', sourceDs.session.sessionId,
    )).toBeUndefined();
    expect(sessionStore.readTrustedMessageProvenance(
      'om_stale_generation_reply', sourceDs.session.sessionId,
    )).toBeUndefined();
  }, 30_000);

  it('restores source/B/C lanes into distinct runtime slots after daemon restart', async () => {
    await dispatch('a', 'om_restore_a', 'source bootstrap');
    await dispatch('b', 'om_restore_b', 'B before restart');
    await dispatch('c', 'om_restore_c', 'C before restart');

    const before = [...activeSessions.values()].filter(ds => ds.session.principalLane);
    expect(before).toHaveLength(3);
    expect(new Set(before.map(ds => activeSessionKey(ds))).size).toBe(3);
    expect(new Set(before.map(ds => ds.session.sessionId)).size).toBe(3);
    expect(new Set(before.map(ds => ds.workingDir)).size).toBe(3);

    const expected = new Map(before.map(ds => [
      ds.session.principalLane!.principalKey,
      {
        sessionId: ds.session.sessionId,
        laneId: ds.session.principalLane!.laneId,
        runtimeKey: activeSessionKey(ds),
        workingDir: ds.workingDir,
      },
    ]));
    activeSessions.clear();

    await restoreActiveSessions(activeSessions);

    const restored = [...activeSessions.values()].filter(ds => ds.session.principalLane);
    expect(restored).toHaveLength(3);
    expect(new Set(restored.map(ds => activeSessionKey(ds))).size).toBe(3);
    expect(new Set(restored.map(ds => ds.session.sessionId)).size).toBe(3);
    expect(new Set(restored.map(ds => ds.workingDir)).size).toBe(3);
    for (const ds of restored) {
      const authority = expected.get(ds.session.principalLane!.principalKey);
      expect(authority).toBeDefined();
      expect(ds.session.sessionId).toBe(authority!.sessionId);
      expect(ds.session.principalLane!.laneId).toBe(authority!.laneId);
      expect(activeSessionKey(ds)).toBe(authority!.runtimeKey);
      expect(ds.workingDir).toBe(authority!.workingDir);
      expect(activeSessions.get(authority!.runtimeKey)).toBe(ds);
      expect(sessionStore.getSession(authority!.sessionId)?.status).toBe('active');
    }
    expect(activeSessions.get(sessionKey(chatId, appId))?.session.principalLane?.laneId)
      .toBe('source');
  }, 30_000);

  it('isolates one invalid shadow proof without colliding with healthy restored lanes', async () => {
    await dispatch('a', 'om_restore_isolation_a', 'source bootstrap');
    await dispatch('b', 'om_restore_isolation_b', 'healthy B before restart');
    await dispatch('c', 'om_restore_isolation_c', 'broken C before restart');

    const before = [...activeSessions.values()].filter(ds => ds.session.principalLane);
    expect(before).toHaveLength(3);
    const sourceBefore = before.find(ds => ds.session.principalLane?.laneId === 'source');
    const healthyBefore = before.find(
      ds => ds.session.principalLane?.principalKey === 'user:union:on_b',
    );
    const brokenBefore = before.find(
      ds => ds.session.principalLane?.principalKey === 'user:union:on_c',
    );
    expect(sourceBefore).toBeDefined();
    expect(healthyBefore).toBeDefined();
    expect(brokenBefore).toBeDefined();

    const sourceRuntimeKey = activeSessionKey(sourceBefore!);
    const healthyRuntimeKey = activeSessionKey(healthyBefore!);
    const brokenRuntimeKey = activeSessionKey(brokenBefore!);
    expect(new Set([sourceRuntimeKey, healthyRuntimeKey, brokenRuntimeKey]).size).toBe(3);

    const db = new DatabaseSync(join(mocks.dataDir, 'session-stores', appId, 'sessions.db'));
    try {
      const changed = db.prepare(
        'UPDATE principal_lane_worktrees SET branch = branch || ? '
        + 'WHERE source_session_id = ? AND lane_id = ?',
      ).run(
        '-tampered',
        sourceBefore!.session.sessionId,
        brokenBefore!.session.principalLane!.laneId,
      );
      expect(changed.changes).toBe(1);
    } finally {
      db.close();
    }

    activeSessions.clear();
    await restoreActiveSessions(activeSessions);

    expect(activeSessions.size).toBe(2);
    const sourceRestored = activeSessions.get(sourceRuntimeKey);
    const healthyRestored = activeSessions.get(healthyRuntimeKey);
    expect(sourceRestored?.session.sessionId).toBe(sourceBefore!.session.sessionId);
    expect(healthyRestored?.session.sessionId).toBe(healthyBefore!.session.sessionId);
    expect(activeSessions.get(brokenRuntimeKey)).toBeUndefined();
    expect(activeSessions.get(sessionKey(chatId, appId))).toBe(sourceRestored);
    expect(sourceRestored?.session.principalLane?.laneId).toBe('source');
    expect(healthyRestored?.session.principalLane?.principalKey).toBe('user:union:on_b');
    expect(activeSessionKey(sourceRestored!)).toBe(sourceRuntimeKey);
    expect(activeSessionKey(healthyRestored!)).toBe(healthyRuntimeKey);

    const sourcePersisted = sessionStore.getSession(sourceBefore!.session.sessionId);
    const healthyPersisted = sessionStore.getSession(healthyBefore!.session.sessionId);
    const brokenPersisted = sessionStore.getSession(brokenBefore!.session.sessionId);
    expect(sourcePersisted).toMatchObject({ status: 'active' });
    expect(healthyPersisted).toMatchObject({ status: 'active' });
    expect(sourcePersisted?.restoreQuarantinedAt).toBeUndefined();
    expect(healthyPersisted?.restoreQuarantinedAt).toBeUndefined();
    expect(brokenPersisted).toMatchObject({ status: 'active' });
    expect(brokenPersisted?.restoreQuarantinedAt).toBeTruthy();
    expect(brokenPersisted?.closedAt).toBeUndefined();
  }, 30_000);

  it('keeps a cross-ref identified peer bot on the explicit legacy routing path', async () => {
    const botOpenIdsFile = join(mocks.dataDir, `bot-openids-${appId}.json`);
    writeFileSync(botOpenIdsFile, JSON.stringify({ peer: 'ou_b' }));
    try {
      const data = message('b', 'om_peer_legacy', 'peer bot message');
      const ctx = context('om_peer_legacy');

      await __testOnly_dispatchHumanMessageViaHandlers(
        appId, handlers, { data, ctx, ownsSession: true }, 0,
      );

      expect(legacyReply).toHaveBeenCalledOnce();
      expect(legacyReply).toHaveBeenCalledWith(data, ctx);
      expect(laneByPrincipal('user:union:on_b')).toBeUndefined();
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    } finally {
      rmSync(botOpenIdsFile, { force: true });
    }
  });

  it('does not open a principal lane in an assistant-owned session (everything stays the owner\'s)', async () => {
    sourceDs.session.assistantOwnerOpenId = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    try {
      const data = message('b', 'om_assistant_b', 'B in an assistant group');
      const ctx = context('om_assistant_b');
      await __testOnly_dispatchHumanMessageViaHandlers(
        appId, handlers, { data, ctx, ownsSession: true }, 0,
      );
      expect(legacyReply).toHaveBeenCalledOnce();
      expect(laneByPrincipal('user:union:on_b')).toBeUndefined();
    } finally {
      sourceDs.session.assistantOwnerOpenId = undefined;
    }
  });

  it('rejects a full lane FIFO with a specific not-accepted notice', async () => {
    await dispatch('a', 'om_full_a1', 'source active');
    await dispatch('c', 'om_full_c1', 'materialize C');
    const c = laneByPrincipal('user:union:on_c')!;
    c.session.principalLaneQueuedTurns = Array.from({ length: 128 }, (_, index) => ({
      version: 1 as const,
      turnId: `om_full_queued_${index}`,
      caller: {
        requestLarkAppId: appId,
        requestUserOpenId: 'ou_c',
        requestUserUnionId: 'on_c',
        senderType: 'user' as const,
      },
      userPrompt: `queued ${index}`,
      title: `queued ${index}`,
      cliInput: { content: `queued ${index}`, resources: [] },
      createdAt: new Date(index).toISOString(),
      resume: true,
      dispatchState: 'queued' as const,
    }));
    sessionStore.updateSession(c.session);
    mocks.replyMessage.mockClear();

    await dispatch('c', 'om_full_rejected', 'must not be admitted');

    expect(c.session.principalLaneQueuedTurns).toHaveLength(128);
    expect(c.session.principalLaneQueuedTurns?.some(
      turn => turn.turnId === 'om_full_rejected',
    )).toBe(false);
    expect(mocks.workerInputs.some(row => row.turnId === 'om_full_rejected')).toBe(false);
    expect(mocks.replyMessage).toHaveBeenCalledWith(
      appId,
      'om_full_rejected',
      expect.stringContaining('排队已满'),
      'text',
      false,
    );
    expect(String(mocks.replyMessage.mock.calls.at(-1)?.[2])).toContain('尚未接纳');
  });

  it('freezes the exact turn binding before an adopted lane worker can emit output', async () => {
    await dispatch('a', 'om_adopt_a1', 'source active');
    await dispatch('c', 'om_adopt_c1', 'materialize C');
    const c = laneByPrincipal('user:union:on_c')!;
    const firstGeneration = c.principalLaneRunningTurn!.workerGeneration;
    expect(onPrincipalLaneTurnTerminal(c, 'om_adopt_c1', firstGeneration)).toBe(false);
    c.activeInteractiveTurn = undefined;
    c.worker = null;
    c.adoptedFrom = { cwd: c.workingDir } as any;
    c.session.adoptedFrom = c.adoptedFrom;

    await dispatch('c', 'om_adopt_c2', 'adopted C turn');

    const binding = readPrincipalLaneTurnBinding(c, 'om_adopt_c2');
    expect(binding).toMatchObject({
      turnId: 'om_adopt_c2',
      workerGeneration: c.workerGeneration,
      sessionId: c.session.sessionId,
    });
    expect(sessionStore.readTrustedMessageProvenance('om_adopt_c2', sourceDs.session.sessionId))
      .toMatchObject({
        direction: 'inbound',
        turnId: 'om_adopt_c2',
        workerGeneration: c.workerGeneration,
      });
  });

  it('lets the production live handler decline and preserves the legacy call while disabled', async () => {
    process.env.BOTMUX_XPI_ENABLED = 'false';
    const data = message('b', 'om_legacy', 'legacy');
    const ctx = context('om_legacy');

    await __testOnly_dispatchHumanMessageViaHandlers(
      appId, handlers, { data, ctx, ownsSession: true }, 0,
    );

    expect(legacyReply).toHaveBeenCalledOnce();
    expect(legacyReply).toHaveBeenCalledWith(data, ctx);
    expect(legacyNewTopic).not.toHaveBeenCalled();
    expect(sessionStore.readPrincipalLaneSource(sourceDs.session.sessionId)).toBeUndefined();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });
});
