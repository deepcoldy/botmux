import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { FrozenSessionReplyTarget, WorkerToDaemon } from '../src/types.js';
import { config } from '../src/config.js';
import { logger } from '../src/utils/logger.js';
import * as botRegistry from '../src/bot-registry.js';
import { registerBot } from '../src/bot-registry.js';
import * as larkClient from '../src/im/lark/client.js';
import * as selfSpawn from '../src/core/self-spawn.js';
import * as workerBudget from '../src/core/worker-budget.js';
import * as persistentBackend from '../src/core/persistent-backend.js';
import * as sessionController from '../src/core/session-controller.js';
import * as sessionStore from '../src/services/session-store.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { latestTurnOutcomeStatus } from '../src/core/turn-outcome.js';
import { replyCardKey } from '../src/core/turn-reply-card.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import {
  initWorkerPool,
  setActiveSessionsRegistry,
  setBotRoundBucketDrainHandler,
  forkWorker,
  sendWorkerInput,
  resumeExecutionCapacityQueue,
  __testOnly_resetTurnTerminalReportingClis,
} from '../src/core/worker-pool.js';
import {
  __resetBotRoundGuardStoresForTest,
  getBotRoundGuardStore,
} from '../src/services/bot-round-guard.js';
import { drainDeferredBotRoundInFlight } from '../src/im/lark/bot-round-recovery.js';

const APP_ID = 'cli_bot_round_terminal_release';

function makeWorkerChild(): ChildProcess & EventEmitter {
  return Object.assign(new EventEmitter(), {
    killed: false,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn((_msg: unknown, cb?: (err?: Error | null) => void) => { cb?.(null); return true; }),
    kill: vi.fn(() => true),
    pid: 45301,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  }) as unknown as ChildProcess & EventEmitter;
}

async function drainAsync(ticks = 18): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('worker-pool turn_terminal bot-round release & #6335 superseded intersection', () => {
  const sessions = new Map<string, DaemonSession>();
  const policy = { mode: 'confirm' as const, maxRounds: 1 };
  let dataDir = '';
  let originalDataDir = '';
  let postedReplies: Array<{ turnId?: string; content: string; msgType?: string; target?: FrozenSessionReplyTarget }> = [];
  let confirmCardsSent: Array<{ appId: string; messageId: string; msgType: string }> = [];
  let drainEvents: Array<{ appId: string; chatId: string; topicKey: string; peerKey: string }> = [];
  let replayedMessages: string[] = [];
  let drainPromises: Promise<unknown>[] = [];

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-round-terminal-release-'));
    originalDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    sessions.clear();
    postedReplies = [];
    confirmCardsSent = [];
    drainEvents = [];
    replayedMessages = [];
    drainPromises = [];
    __resetBotRoundGuardStoresForTest();
    __testOnly_resetTurnTerminalReportingClis();

    for (const level of ['info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(logger, level).mockImplementation(() => undefined);
    }
    vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue({
      allowed: true,
      reasons: [],
      pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] },
      policy: {},
    } as never);
    vi.spyOn(persistentBackend, 'probePersistentBackendTarget').mockReturnValue('missing' as const);
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(undefined);
    vi.spyOn(larkClient, 'updateMessage').mockResolvedValue(undefined as never);
    vi.spyOn(larkClient, 'addReaction').mockResolvedValue('reaction_1');
    vi.spyOn(larkClient, 'removeReaction').mockResolvedValue(undefined);
    vi.spyOn(botRegistry, 'getBotClient').mockReturnValue({
      request: vi.fn(async () => ({ code: 0, data: {} })),
    } as any);

    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'sec_terminal_release',
      cliId: 'grok',
      replyCardMode: 'unified',
      cotEnabled: false,
      allowedUsers: ['ou_owner'],
      groupChatPolicy: {
        humans: 'open',
        bots: 'open',
        botRounds: policy,
      },
    } as any);
    sessionStore.init(APP_ID);

    setActiveSessionsRegistry(sessions);
    setBotRoundBucketDrainHandler((ev) => {
      drainEvents.push({ appId: ev.appId, chatId: ev.chatId, topicKey: ev.topicKey, peerKey: ev.peerKey });
      const p = drainDeferredBotRoundInFlight({
        appId: ev.appId,
        dataDir,
        chatId: ev.chatId,
        topicKey: ev.topicKey,
        peerKey: ev.peerKey,
        isReady: () => true,
        suppressOnlineRetrySchedule: true,
        reply: (async (appId: string, messageId: string, _content: string, msgType = 'interactive') => {
          confirmCardsSent.push({ appId, messageId, msgType });
          return `om_card_${confirmCardsSent.length}`;
        }) as typeof larkClient.replyMessage,
        replayMessageEvent: async (payload, meta) => {
          replayedMessages.push(meta.messageId);
          const guardStore = getBotRoundGuardStore(dataDir);
          const reAdmit = guardStore.evaluateInboundBotTrigger({
            appId: meta.larkAppId,
            chatId: ev.chatId,
            rootId: undefined,
            peerKey: ev.peerKey,
            peerName: 'PeerBot',
            messageId: meta.messageId,
            policy,
            payload,
            now: Date.now(),
          });
          return reAdmit.decision === 'allow' ? 'admitted' : 'not_admitted';
        },
      });
      drainPromises.push(p);
    });

    initWorkerPool({
      larkAppId: APP_ID,
      sessionReply: async (_anchor: string, content: string, msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        postedReplies.push({
          turnId,
          content,
          msgType,
          target: opts?.replyTarget ?? opts?.replyContext?.target,
        });
        return `om_posted_${postedReplies.length}`;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);
    resumeExecutionCapacityQueue();
  });

  afterEach(async () => {
    await Promise.allSettled(drainPromises);
    setBotRoundBucketDrainHandler(undefined);
    __resetBotRoundGuardStoresForTest();
    config.session.dataDir = originalDataDir;
    sessionStore.init(APP_ID);
    vi.restoreAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function createSession(chatId: string): DaemonSession {
    const session = sessionStore.createSession(chatId, chatId, 'terminal release test', 'group', 'chat', {
      freezeCreator: true,
      creatorFacts: {
        receiverBot: APP_ID,
        kind: 'person',
        stableId: 'ou_owner',
        source: 'im',
        evidenceId: chatId,
      },
    });
    session.larkAppId = APP_ID;
    session.cliId = 'grok';
    session.creatorOpenId = 'ou_owner';
    session.ownerOpenId = 'ou_owner';
    session.backendType = 'hc';
    sessionStore.updateSession(session);
    const ds = {
      session,
      worker: null,
      larkAppId: APP_ID,
      chatId,
      chatType: 'group',
      scope: 'chat',
      workerPort: null,
      workerToken: null,
      hasHistory: true,
      lastScreenStatus: 'idle',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
    } as DaemonSession;
    sessions.set(activeSessionKey(ds), ds);
    return ds;
  }

  function freezeTurn(
    ds: DaemonSession,
    turnId: string,
    rootMessageId: string,
    senderOpenId = 'ou_peer_bot',
    senderIsBot = true,
  ): void {
    beginReplyTargetTurn(ds, rootMessageId, turnId, new Date().toISOString(), {
      senderOpenId,
      senderIsBot,
      inThread: true,
      sourceMessageId: turnId,
    });
    sessionStore.updateSession(ds.session);
  }

  function bootTurn(ds: DaemonSession, turnId: string): ChildProcess & EventEmitter {
    const workerChild = makeWorkerChild();
    vi.spyOn(selfSpawn, 'spawnWorker').mockReturnValue(workerChild);
    expect(forkWorker(ds, 'bot prompt', { resume: false, turnId })).toBe(true);
    workerChild.emit('message', { type: 'worker_ipc_ready' });
    workerChild.emit('message', { type: 'ready', port: 19010, token: 'tok', cliId: 'grok', cliVersion: 'test' });
    workerChild.emit('message', { type: 'prompt_ready' });
    workerChild.emit('message', { type: 'turn_input_received', turnId });
    return workerChild;
  }

  function makeBotPayload(chatId: string, messageId: string, peerOpenId = 'ou_peer_bot') {
    return {
      sender: {
        sender_type: 'app',
        sender_id: { open_id: peerOpenId },
      },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: `bot msg ${messageId}` }),
      },
    };
  }

  it.each([
    ['failed', { status: 'failed' as const, errorCode: 'cli_exit' }],
    ['cancelled', { status: 'cancelled' as const }],
    ['completed + nothing_to_send', { status: 'completed' as const, outputDisposition: 'nothing_to_send' as const }],
  ])('unanswered %s releases M1 once without charging a round, advances queued M2, blocks M3 behind M2, and ignores duplicate terminal', async (label, terminalFields) => {
    const slug = label.replace(/[^a-z0-9]+/g, '_');
    const chatId = `oc_rel_${slug}`;
    const m1 = `om_m1_${slug}`;
    const m2 = `om_m2_${slug}`;
    const m3 = `om_m3_${slug}`;
    const m4 = `om_m4_${slug}`;
    const now0 = Date.now();
    const guardStore = getBotRoundGuardStore(dataDir);

    // maxRounds=1: M1 admitted, M2 deferred in-flight
    const admit1 = guardStore.evaluateInboundBotTrigger({
      appId: APP_ID, chatId, rootId: undefined, peerKey: 'ou_peer_bot', peerName: 'PeerBot',
      messageId: m1, policy, payload: makeBotPayload(chatId, m1), now: now0,
    });
    expect(admit1.decision).toBe('allow');

    const admit2 = guardStore.evaluateInboundBotTrigger({
      appId: APP_ID, chatId, rootId: undefined, peerKey: 'ou_peer_bot', peerName: 'PeerBot',
      messageId: m2, policy, payload: makeBotPayload(chatId, m2), now: now0 + 50,
    });
    expect(admit2.decision).toBe('defer_in_flight');

    const ds = createSession(chatId);
    freezeTurn(ds, m1, chatId, 'ou_peer_bot', true);
    const worker = bootTurn(ds, m1);
    drainEvents = [];
    replayedMessages = [];
    confirmCardsSent = [];

    // M1 ends unanswered
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: m1,
      ...terminalFields,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    await Promise.all(drainPromises);

    const bucketAfterM1 = guardStore.inspectBucket(APP_ID, chatId, undefined, 'ou_peer_bot');
    expect(bucketAfterM1?.completedRounds).toBe(0);
    expect(bucketAfterM1?.budgetRounds).toBeNull();
    expect(drainEvents.length).toBe(1);
    expect(replayedMessages).toEqual([m2]);
    expect(confirmCardsSent.length).toBe(0);

    // M1 is already released in SQLite (no second release possible)
    const directReleaseM1 = guardStore.releaseAdmittedTurn({
      appId: APP_ID, triggerMessageId: m1, chatId, now: now0 + 150,
    });
    expect(directReleaseM1.released).toBe(false);

    // M2 now holds the single in-flight slot -> M3 must NOT be admitted early
    const admit3 = guardStore.evaluateInboundBotTrigger({
      appId: APP_ID, chatId, rootId: undefined, peerKey: 'ou_peer_bot', peerName: 'PeerBot',
      messageId: m3, policy, payload: { chatId, peerKey: 'ou_peer_bot', message: { message_id: m3 } }, now: now0 + 200,
    });
    expect(admit3.decision).toBe('defer_in_flight');
    expect((admit3 as { inFlightRounds?: number }).inFlightRounds).toBe(1);

    // Duplicate terminal for M1 must NOT re-release, trigger extra drain, or disturb M2's slot
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: m1,
      ...terminalFields,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    await Promise.all(drainPromises);

    expect(drainEvents.length).toBe(1);
    expect(replayedMessages).toEqual([m2]);
    const admit4 = guardStore.evaluateInboundBotTrigger({
      appId: APP_ID, chatId, rootId: undefined, peerKey: 'ou_peer_bot', peerName: 'PeerBot',
      messageId: m4, policy, payload: { chatId, peerKey: 'ou_peer_bot', message: { message_id: m4 } }, now: now0 + 250,
    });
    expect(admit4.decision).toBe('defer_in_flight');
    expect((admit4 as { inFlightRounds?: number }).inFlightRounds).toBe(1);
  });

  it('answered negative controls: real final_output + late failed/cancelled terminal never releases or inflates budget, and final carrier prevents release', async () => {
    const guardStore = getBotRoundGuardStore(dataDir);

    // 1. Real final_output followed by late failed + cancelled terminals
    const chatAns = 'oc_rel_answered_final';
    const m1 = 'om_m1_ans';
    const m2 = 'om_m2_ans';
    const m3 = 'om_m3_ans';
    const now0 = Date.now();

    expect(guardStore.evaluateInboundBotTrigger({
      appId: APP_ID, chatId: chatAns, rootId: undefined, peerKey: 'ou_peer_bot', peerName: 'PeerBot',
      messageId: m1, policy, payload: { chatId: chatAns, peerKey: 'ou_peer_bot', message: { message_id: m1 } }, now: now0,
    }).decision).toBe('allow');
    expect(guardStore.evaluateInboundBotTrigger({
      appId: APP_ID, chatId: chatAns, rootId: undefined, peerKey: 'ou_peer_bot', peerName: 'PeerBot',
      messageId: m2, policy, payload: { chatId: chatAns, peerKey: 'ou_peer_bot', message: { message_id: m2 } }, now: now0 + 50,
    }).decision).toBe('defer_in_flight');

    const dsAns = createSession(chatAns);
    freezeTurn(dsAns, m1, chatAns, 'ou_peer_bot', true);
    const wAns = bootTurn(dsAns, m1);
    drainEvents = [];
    replayedMessages = [];
    confirmCardsSent = [];

    wAns.emit('message', {
      type: 'final_output',
      sessionId: dsAns.session.sessionId,
      turnId: m1,
      content: 'Effective answer from bot',
      lastUuid: 'uuid_effective_1',
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await drainAsync();
    await Promise.all(drainPromises);

    expect(dsAns.turnTerminalCarriers?.get(m1)?.messageId).toBeDefined();
    expect(guardStore.inspectBucket(APP_ID, chatAns, undefined, 'ou_peer_bot')?.completedRounds).toBe(1);
    expect(drainEvents.length).toBe(1);
    // Because completedRounds === maxRounds (1), queued M2 must open a confirm card, NOT auto-replay
    expect(replayedMessages).toEqual([]);
    expect(confirmCardsSent.length).toBe(1);

    // Late failed + cancelled terminals after final_output must be no-ops on round guard
    wAns.emit('message', {
      type: 'turn_terminal',
      sessionId: dsAns.session.sessionId,
      turnId: m1,
      status: 'failed',
      errorCode: 'cli_exit',
      failureAfterFinalDelivered: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    wAns.emit('message', {
      type: 'turn_terminal',
      sessionId: dsAns.session.sessionId,
      turnId: m1,
      status: 'cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    await Promise.all(drainPromises);

    const bucketAns = guardStore.inspectBucket(APP_ID, chatAns, undefined, 'ou_peer_bot');
    expect(bucketAns?.completedRounds).toBe(1);
    expect(bucketAns?.budgetRounds).toBeNull();
    expect(drainEvents.length).toBe(1);
    expect(replayedMessages).toEqual([]);
    expect(confirmCardsSent.length).toBe(1);

    // M3 arriving at budget limit must be held behind the active confirm card, NOT allowed
    const admitM3 = guardStore.evaluateInboundBotTrigger({
      appId: APP_ID, chatId: chatAns, rootId: undefined, peerKey: 'ou_peer_bot', peerName: 'PeerBot',
      messageId: m3, policy, payload: { chatId: chatAns, peerKey: 'ou_peer_bot', message: { message_id: m3 } }, now: now0 + 300,
    });
    expect(admitM3.decision).toBe('confirm_held');

    // 2. Final carrier already recorded (answered() === true) prevents erroneous release on completed+nothing_to_send
    const chatCarrier = 'oc_rel_final_carrier';
    const m1Carrier = 'om_m1_carrier';
    const m2Carrier = 'om_m2_carrier';
    expect(guardStore.evaluateInboundBotTrigger({
      appId: APP_ID, chatId: chatCarrier, rootId: undefined, peerKey: 'ou_peer_bot', peerName: 'PeerBot',
      messageId: m1Carrier, policy, payload: { chatId: chatCarrier, peerKey: 'ou_peer_bot', message: { message_id: m1Carrier } }, now: now0,
    }).decision).toBe('allow');
    expect(guardStore.evaluateInboundBotTrigger({
      appId: APP_ID, chatId: chatCarrier, rootId: undefined, peerKey: 'ou_peer_bot', peerName: 'PeerBot',
      messageId: m2Carrier, policy, payload: { chatId: chatCarrier, peerKey: 'ou_peer_bot', message: { message_id: m2Carrier } }, now: now0 + 50,
    }).decision).toBe('defer_in_flight');

    const dsCarrier = createSession(chatCarrier);
    freezeTurn(dsCarrier, m1Carrier, chatCarrier, 'ou_peer_bot', true);
    const wCarrier = bootTurn(dsCarrier, m1Carrier);
    dsCarrier.turnTerminalCarriers = new Map([
      [m1Carrier, { messageId: 'om_existing_final_carrier', responseKind: 'final' }],
    ]);
    drainEvents = [];
    replayedMessages = [];

    wCarrier.emit('message', {
      type: 'turn_terminal',
      sessionId: dsCarrier.session.sessionId,
      turnId: m1Carrier,
      status: 'completed',
      outputDisposition: 'nothing_to_send',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    await Promise.all(drainPromises);

    expect(drainEvents.length).toBe(0);
    expect(replayedMessages).toEqual([]);
    expect(guardStore.releaseAdmittedTurn({
      appId: APP_ID, triggerMessageId: m1Carrier, chatId: chatCarrier, now: now0 + 400,
    }).released).toBe(true);
  });

  it('preserves #6335 cross-topic interruption notice and same-topic silent continuation at the same turn_terminal site', async () => {
    const cardStore = new TurnReplyCardStore(dataDir);

    // 1. Cross-topic interruption -> ambiguous + interrupted outcome at Topic A original root
    const dsCross = createSession('oc_rel_6335_cross');
    freezeTurn(dsCross, 'om_a_cross', 'om_root_a', 'ou_owner', false);
    const wCross = bootTurn(dsCross, 'om_a_cross');
    freezeTurn(dsCross, 'om_b_cross', 'om_root_b', 'ou_owner', false);
    expect(sendWorkerInput(dsCross, 'topic B msg', 'om_b_cross')).toBe(true);
    wCross.emit('message', { type: 'turn_input_received', turnId: 'om_b_cross' });
    wCross.emit('message', { type: 'turn_input_committed', turnId: 'om_b_cross' });
    await drainAsync();
    postedReplies = [];

    wCross.emit('message', {
      type: 'turn_terminal',
      sessionId: dsCross.session.sessionId,
      turnId: 'om_a_cross',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const crossRec = cardStore.read(replyCardKey(dsCross, 'om_a_cross'));
    expect(crossRec?.phase).toBe('ambiguous');
    expect(latestTurnOutcomeStatus(dsCross, 'om_a_cross')).toBe('ambiguous');
    expect(dsCross.session.lastTurn?.outcome).toBe('interrupted');
    expect(crossRec?.deliveredTarget).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
    expect(postedReplies.some(r => r.turnId === 'om_a_cross' && r.target?.mode === 'thread' && r.target.rootMessageId === 'om_root_a')).toBe(true);

    // 2. Same-topic continuation -> superseded + no_output, zero duplicate notice
    const dsSame = createSession('oc_rel_6335_same');
    freezeTurn(dsSame, 'om_a_same_1', 'om_root_same', 'ou_owner', false);
    const wSame = bootTurn(dsSame, 'om_a_same_1');
    freezeTurn(dsSame, 'om_a_same_2', 'om_root_same', 'ou_owner', false);
    expect(sendWorkerInput(dsSame, 'same topic follow-up', 'om_a_same_2')).toBe(true);
    wSame.emit('message', { type: 'turn_input_received', turnId: 'om_a_same_2' });
    wSame.emit('message', { type: 'turn_input_committed', turnId: 'om_a_same_2' });
    await drainAsync();
    const postsBeforeSame = postedReplies.length;

    wSame.emit('message', {
      type: 'turn_terminal',
      sessionId: dsSame.session.sessionId,
      turnId: 'om_a_same_1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    expect(cardStore.read(replyCardKey(dsSame, 'om_a_same_1'))?.phase).toBe('superseded');
    expect(latestTurnOutcomeStatus(dsSame, 'om_a_same_1')).toBe('ambiguous');
    expect(dsSame.session.lastTurn?.outcome).toBe('no_output');
    expect(postedReplies.length).toBe(postsBeforeSame);
  });
});
