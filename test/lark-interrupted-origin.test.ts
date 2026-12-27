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
import * as roleResolver from '../src/core/role-resolver.js';
import {
  initWorkerPool,
  setActiveSessionsRegistry,
  forkWorker,
  sendWorkerInput,
  __testOnly_resetTurnTerminalReportingClis,
  resumeExecutionCapacityQueue,
} from '../src/core/worker-pool.js';
import { replyCardKey, updateTurnReplyCard } from '../src/core/turn-reply-card.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import * as sessionStore from '../src/services/session-store.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { handleCotThinkingUpdate } from '../src/im/lark/cot-message.js';
import {
  attributableSupersededFinalMarkers,
  bridgeGateInputForTurn,
  bridgeSendMarkerCoversOwnThread,
  isFinalBridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const APP_UNIFIED = 'app_interrupted_origin_unified';
const APP_UNIFIED_COT = 'app_interrupted_origin_unified_cot';
const APP_LEGACY = 'app_interrupted_origin_legacy';
const APP_CODEX_APP = 'app_interrupted_origin_codex_app';

interface PostedReply {
  anchor: string;
  content: string;
  msgType?: string;
  turnId?: string;
  target?: FrozenSessionReplyTarget;
}

const sessions = new Map<string, DaemonSession>();
let dataDir: string;
let originalDataDir: string;
let postedReplies: PostedReply[];
let cotRequests: Array<{
  method: string;
  url: string;
  params?: Record<string, unknown>;
  data?: { events?: Array<{ event_type: string; content: string }>; status?: string };
}>;
let patchedCards: Array<{ messageId: string; content: string }>;

function makeWorkerChild(): ChildProcess & EventEmitter {
  return Object.assign(new EventEmitter(), {
    killed: false,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn((_msg: any, cb?: (err?: Error | null) => void) => { cb?.(null); return true; }),
    kill: vi.fn(() => true),
    pid: 45120,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  }) as unknown as ChildProcess & EventEmitter;
}

async function drainAsync(ticks = 15): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function createSharedChatSession(opts: {
  larkAppId: string;
  cliId: string;
  scope?: 'chat' | 'thread';
  chatId?: string;
  rootMessageId?: string;
}): DaemonSession {
  const scope = opts.scope ?? 'chat';
  const chatId = opts.chatId ?? 'oc_shared_group';
  const rootMessageId = opts.rootMessageId ?? (scope === 'chat' ? chatId : 'om_thread_root');
  const session = sessionStore.createSession(chatId, rootMessageId, 'shared origin test', 'group', scope, {
    freezeCreator: true,
    creatorFacts: {
      receiverBot: opts.larkAppId,
      kind: 'person',
      stableId: 'ou_user_a',
      source: 'im',
      evidenceId: rootMessageId,
    },
  });
  session.larkAppId = opts.larkAppId;
  session.cliId = opts.cliId;
  session.creatorOpenId = 'ou_user_a';
  session.ownerOpenId = 'ou_user_a';
  session.backendType = 'hc';
  sessionStore.updateSession(session);
  const ds = {
    session,
    worker: null,
    larkAppId: opts.larkAppId,
    chatId,
    chatType: 'group',
    scope,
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

function freezeTopicTurn(
  ds: DaemonSession,
  turnId: string,
  rootMessageId: string,
  senderOpenId = 'ou_user_a',
  crossChatOrigin?: { sourceChatId: string; followedChatId: string; followedRootMessageId: string },
): void {
  beginReplyTargetTurn(ds, rootMessageId, turnId, new Date().toISOString(), {
    senderOpenId,
    inThread: true,
    sourceMessageId: turnId,
    ...(crossChatOrigin ? { crossChatOrigin } : {}),
  });
  sessionStore.updateSession(ds.session);
}

function makeHistoricalController(ds: DaemonSession, turnId: string) {
  const contractWorker = { workerId: 'w-old', generation: 1 };
  const context = {
    version: 2 as const,
    session: { appId: ds.larkAppId, sessionId: ds.session.sessionId },
    producer: contractWorker,
    bindingId: `bind-${turnId}`,
    eventId: `w-old:${turnId}`,
    sequence: 1,
    scope: {},
  };
  const admission = { kind: 'historical' as const, context };
  const controller = {
    ref: { appId: ds.larkAppId, sessionId: ds.session.sessionId },
    operation: () => undefined,
    currentRuntime: () => undefined,
    prepareWorkerStart: () => undefined,
    beginControl: () => {},
    controlStarted: () => true,
    controlResult: () => {},
    settleControl: () => {},
    acceptsUserInput: () => true,
    admitInput: () => ({ executionId: 'exec_1' }),
    ingest: () => admission,
    flushPrimary: async () => {},
    gateway: { admit: () => admission },
    preparedOriginFor: () => false,
    beginWorker: () => contractWorker,
    noteLaunch: () => {},
    bindWorker: () => ({ version: 2 as const, worker: contractWorker }),
    bindCurrentWorker: () => contractWorker,
    store: {
      acknowledgeDeferred: () => {},
      read: () => ({ worker: contractWorker }),
      executions: () => [],
      execution: () => undefined,
      hasPendingRuntimeReplacement: () => false,
      recordTerminalOutcome: () => {},
    },
    run: async (_admission: unknown, work: () => Promise<void>) => work(),
  };
  return { controller, context };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-interrupted-origin-'));
  originalDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  sessions.clear();
  postedReplies = [];
  cotRequests = [];
  patchedCards = [];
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
  vi.spyOn(larkClient, 'updateMessage').mockImplementation(async (_appId, messageId, content) => {
    patchedCards.push({ messageId, content });
  });
  vi.spyOn(larkClient, 'addReaction').mockResolvedValue('reaction_1');
  vi.spyOn(larkClient, 'removeReaction').mockResolvedValue(undefined);

  const mockClient = {
    request: vi.fn(async (req: any) => {
      cotRequests.push(req);
      if (req.method === 'POST' && String(req.url).includes('/message_cot') && !String(req.url).includes('/complete')) {
        return { code: 0, data: { cot_id: `cot_${cotRequests.length}`, message_id: `om_cot_${cotRequests.length}` } };
      }
      return { code: 0, data: {} };
    }),
  };
  vi.spyOn(botRegistry, 'getBotClient').mockReturnValue(mockClient as any);

  for (const [appId, cfg] of [
    [APP_UNIFIED, { larkAppId: APP_UNIFIED, larkAppSecret: 'sec', cliId: 'grok', replyCardMode: 'unified', cotEnabled: true }],
    [APP_UNIFIED_COT, { larkAppId: APP_UNIFIED_COT, larkAppSecret: 'sec', cliId: 'codex', replyCardMode: 'unified', replyCardNativeCot: true, cotEnabled: true }],
    [APP_LEGACY, { larkAppId: APP_LEGACY, larkAppSecret: 'sec', cliId: 'grok', replyCardMode: 'legacy', cotEnabled: true }],
    [APP_CODEX_APP, { larkAppId: APP_CODEX_APP, larkAppSecret: 'sec', cliId: 'codex-app', replyCardMode: 'unified', cotEnabled: false }],
  ] as const) {
    registerBot(cfg as any);
    sessionStore.init(appId);
    initWorkerPool({
      larkAppId: appId,
      sessionReply: async (anchor: string, content: string, msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        const idx = postedReplies.length + 1;
        postedReplies.push({
          anchor,
          content,
          msgType,
          turnId,
          target: opts?.replyTarget ?? opts?.replyContext?.target,
        });
        return `om_posted_${idx}`;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);
  }
  setActiveSessionsRegistry(sessions);
  resumeExecutionCapacityQueue();
});

afterEach(() => {
  config.session.dataDir = originalDataDir;
  for (const appId of [APP_UNIFIED, APP_UNIFIED_COT, APP_LEGACY, APP_CODEX_APP]) {
    sessionStore.init(appId);
  }
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function bootSession(
  ds: DaemonSession,
  firstTurnId: string,
  cliId = ds.session.cliId ?? 'grok',
  opts: { commitFirstTurn?: boolean } = {},
) {
  const workerChild = makeWorkerChild();
  vi.spyOn(selfSpawn, 'spawnWorker').mockReturnValue(workerChild);
  expect(forkWorker(ds, 'first question', { resume: false, turnId: firstTurnId })).toBe(true);
  workerChild.emit('message', { type: 'worker_ipc_ready' });
  workerChild.emit('message', { type: 'ready', port: 19010, token: 'tok', cliId, cliVersion: 'test' });
  workerChild.emit('message', { type: 'prompt_ready' });
  if (opts.commitFirstTurn !== false) {
    workerChild.emit('message', { type: 'turn_input_received', turnId: firstTurnId });
    workerChild.emit('message', { type: 'turn_input_committed', turnId: firstTurnId });
  }
  return workerChild;
}

describe('shared-session interrupted origin closure (reproduction & regression)', () => {
  it('Grok grok_turn_cancelled: cross-topic interruption in chat-scope settles Topic A as ambiguous at Topic A original location (unshown & visible cards)', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'grok', scope: 'chat' });
    freezeTopicTurn(ds, 'om_topic_a', 'om_root_a', 'ou_user_a');
    // Do not pre-post working card so turn_terminal creates the card directly at Topic A's frozen target.
    const worker = bootSession(ds, 'om_topic_a', 'grok', { commitFirstTurn: false });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_topic_a' });

    // Topic B interrupts while Topic A is active.
    freezeTopicTurn(ds, 'om_topic_b', 'om_root_b', 'ou_user_b');
    expect(sendWorkerInput(ds, 'question in topic B', 'om_topic_b')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_topic_b' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_topic_b' });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_topic_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const store = new TurnReplyCardStore(dataDir);
    const recA = store.read(replyCardKey(ds, 'om_topic_a'));
    expect(recA?.phase).toBe('ambiguous');
    expect(recA?.messageId).toBeDefined();
    expect(recA?.deliveredTarget).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
    const postA = postedReplies.find(r => r.turnId === 'om_topic_a');
    expect(postA).toBeDefined();
    expect(postA?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
    expect(postedReplies.some(r => r.turnId === 'om_topic_b')).toBe(false);
    expect(postA?.content).not.toContain('question in topic B');
  });

  it('Grok grok_turn_cancelled (legacy mode): cross-topic interruption posts failure card to Topic A original location', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat' });
    freezeTopicTurn(ds, 'om_topic_a', 'om_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_topic_a', 'grok');

    freezeTopicTurn(ds, 'om_topic_b', 'om_root_b', 'ou_user_b');
    expect(sendWorkerInput(ds, 'question in topic B', 'om_topic_b')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_topic_b' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_topic_b' });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_topic_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const postA = postedReplies.find(r => r.turnId === 'om_topic_a' && r.msgType === 'interactive');
    expect(postA).toBeDefined();
    expect(postA?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
    expect(postedReplies.some(r => r.turnId === 'om_topic_b')).toBe(false);
  });

  it('Grok grok_turn_cancelled: same-topic active follow-up stays silent (negative control — no duplicate notice)', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'grok', scope: 'chat' });
    freezeTopicTurn(ds, 'om_topic_a_1', 'om_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_topic_a_1', 'grok', { commitFirstTurn: false });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_topic_a_1' });

    // Follow-up in the SAME Topic A.
    freezeTopicTurn(ds, 'om_topic_a_2', 'om_root_a', 'ou_user_a');
    expect(sendWorkerInput(ds, 'follow up in same topic A', 'om_topic_a_2')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_topic_a_2' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_topic_a_2' });
    await drainAsync();
    const postsBeforeTerminal = postedReplies.length;

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_topic_a_1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const store = new TurnReplyCardStore(dataDir);
    const recA1 = store.read(replyCardKey(ds, 'om_topic_a_1'));
    expect(recA1?.phase).toBe('superseded');
    expect(recA1?.messageId).toBeUndefined();
    expect(postedReplies.length).toBe(postsBeforeTerminal);
  });

  it('Grok grok_turn_cancelled: follow-up in same topic that was rejected (never ran) still settles Topic A as ambiguous', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'grok', scope: 'chat' });
    freezeTopicTurn(ds, 'om_topic_a_1', 'om_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_topic_a_1', 'grok', { commitFirstTurn: false });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_topic_a_1' });

    // Same-topic follow-up is sent but rejected before running.
    freezeTopicTurn(ds, 'om_topic_a_2', 'om_root_a', 'ou_user_a');
    expect(sendWorkerInput(ds, 'rejected follow up', 'om_topic_a_2')).toBe(true);
    worker.emit('message', { type: 'turn_input_rejected', turnId: 'om_topic_a_2', reason: 'cli_not_ready' });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_topic_a_1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const store = new TurnReplyCardStore(dataDir);
    const recA1 = store.read(replyCardKey(ds, 'om_topic_a_1'));
    expect(recA1?.phase).toBe('ambiguous');
    expect(recA1?.messageId).toBeDefined();
    expect(recA1?.deliveredTarget).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
    const postA1 = postedReplies.find(r => r.turnId === 'om_topic_a_1');
    expect(postA1?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
  });

  it('Antigravity antigravity_turn_superseded: terminal interruption (no IM follow-up) posts failure card to Topic A and marks outcome interrupted', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'antigravity', scope: 'thread' });
    const worker = bootSession(ds, 'om_agy_a', 'antigravity');
    await drainAsync();
    postedReplies = [];

    // No IM follow-up was admitted — local terminal USER_INPUT superseded om_agy_a.
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_a',
      status: 'ambiguous',
      errorCode: 'antigravity_turn_superseded',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    expect(postedReplies.some(r => r.turnId === 'om_agy_a' && r.msgType === 'interactive')).toBe(true);
    expect(ds.session.lastTurn?.outcome).toBe('interrupted');
  });

  it('Pi pi_session_rotated: cross-topic /new in chat-scope settles Topic A as ambiguous at Topic A', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'pi', scope: 'chat' });
    freezeTopicTurn(ds, 'om_pi_a', 'om_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_pi_a', 'pi', { commitFirstTurn: false });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_pi_a' });

    // Topic B triggers /new, rotating Pi out from under Topic A.
    freezeTopicTurn(ds, 'om_pi_b_new', 'om_root_b', 'ou_user_b');
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_pi_a',
      status: 'ambiguous',
      errorCode: 'pi_session_rotated',
      supersededByTurnId: 'om_pi_b_new',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const store = new TurnReplyCardStore(dataDir);
    const rec = store.read(replyCardKey(ds, 'om_pi_a'));
    expect(rec?.phase).toBe('ambiguous');
    expect(rec?.messageId).toBeDefined();
    expect(rec?.deliveredTarget).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
    const postA = postedReplies.find(r => r.turnId === 'om_pi_a');
    expect(postA?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
  });

  it('CodexBridgeQueue thinking_superseded & HOL drop: local-terminal interruption closes CoT as error (not done), settles Topic A as ambiguous, and stays idempotent', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED_COT, cliId: 'codex', scope: 'chat' });
    freezeTopicTurn(ds, 'om_codex_a', 'om_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_codex_a', 'codex', { commitFirstTurn: false });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_codex_a' });

    // Topic A opens a native CoT bubble.
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update',
      sessionId: ds.session.sessionId,
      turnId: 'om_codex_a',
      entries: [{ kind: 'tool_call', id: 'tc1', name: 'read', args: '{}' }],
    }, 'unified');
    await drainAsync();
    postedReplies = [];

    // Real CodexBridgeQueue drops Topic A when a local terminal turn interrupts it.
    const queue = new CodexBridgeQueue(() => 10_000);
    queue.setLocalTurns(true, 10_000);
    const emittedSuperseded: Array<{ turnId: string; meta?: any }> = [];
    queue.setCotSupersededObserver((turn, meta) => {
      emittedSuperseded.push({ turnId: turn.turnId, meta });
    });
    queue.mark('om_codex_a', 'first question', 10_000);
    queue.ingest([
      { uuid: 'u1', kind: 'user', text: 'first question', timestampMs: 10_000 },
      { uuid: 'u_local', kind: 'user', text: 'typed in terminal', timestampMs: 10_005 },
    ]);
    expect(emittedSuperseded).toHaveLength(1);
    expect(emittedSuperseded[0].meta?.successorIsLocal).toBe(true);

    worker.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds.session.sessionId,
      turnId: 'om_codex_a',
      ...(emittedSuperseded[0].meta?.successorTurnId ? { successorTurnId: emittedSuperseded[0].meta.successorTurnId } : {}),
      ...(emittedSuperseded[0].meta?.successorIsLocal ? { successorIsLocal: true } : {}),
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();

    // CoT MUST NOT emit RUN_FINISHED status=done; it must complete with reason=error.
    const runFinishedEvents = cotRequests
      .flatMap(req => req.data?.events ?? [])
      .filter(ev => ev.event_type === 'RUN_FINISHED');
    expect(runFinishedEvents).toHaveLength(0);
    expect(cotRequests.some(req => String(req.url).includes('/complete/') && req.params?.reason === 'error')).toBe(true);

    // Reply card for Topic A must settle as ambiguous at Topic A's origin.
    const store = new TurnReplyCardStore(dataDir);
    const rec = store.read(replyCardKey(ds, 'om_codex_a'));
    expect(rec?.phase).toBe('ambiguous');
    expect(rec?.messageId).toBeDefined();
    const postsAfterThinking = postedReplies.filter(r => r.turnId === 'om_codex_a');
    expect(postsAfterThinking).toHaveLength(1);
    expect(postsAfterThinking[0]?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });

    // Accompanying bridge_head_of_line_dropped must release queue obligation cleanly and NOT post a duplicate card.
    worker.emit('message', {
      type: 'turn_input_superseded',
      turnId: 'om_codex_a',
      reason: 'bridge_head_of_line_dropped',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_input_superseded' }>);
    await drainAsync();

    expect(postedReplies.filter(r => r.turnId === 'om_codex_a')).toHaveLength(1);
    expect(ds.acceptedInputTurns?.size ?? 0).toBe(0);
  });

  it('CodexBridgeQueue thinking_superseded: same-topic follow-up closes CoT as done and stays silent (negative control)', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED_COT, cliId: 'codex', scope: 'chat' });
    freezeTopicTurn(ds, 'om_codex_a1', 'om_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_codex_a1', 'codex', { commitFirstTurn: false });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_codex_a1' });

    handleCotThinkingUpdate(ds, {
      type: 'thinking_update',
      sessionId: ds.session.sessionId,
      turnId: 'om_codex_a1',
      entries: [{ kind: 'tool_call', id: 'tc1', name: 'read', args: '{}' }],
    }, 'unified');
    await drainAsync();

    freezeTopicTurn(ds, 'om_codex_a2', 'om_root_a', 'ou_user_a');
    expect(sendWorkerInput(ds, 'same topic follow-up', 'om_codex_a2')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_codex_a2' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_codex_a2' });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds.session.sessionId,
      turnId: 'om_codex_a1',
      successorTurnId: 'om_codex_a2',
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();

    const runFinishedEvents = cotRequests
      .flatMap(req => req.data?.events ?? [])
      .filter(ev => ev.event_type === 'RUN_FINISHED');
    expect(runFinishedEvents.length).toBeGreaterThan(0);
    expect(postedReplies.filter(r => r.turnId === 'om_codex_a1')).toHaveLength(0);
  });

  it('Cross-topic supersededFinalDelivered: Topic 1 final must NOT retire or mark Topic 2 card as completed/externalFinal', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'codex', scope: 'chat' });
    freezeTopicTurn(ds, 'om_topic_a', 'om_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_topic_a', 'codex');

    freezeTopicTurn(ds, 'om_topic_b', 'om_root_b', 'ou_user_b');
    expect(sendWorkerInput(ds, 'topic B prompt', 'om_topic_b')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_topic_b' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_topic_b' });

    const store = new TurnReplyCardStore(dataDir);
    await updateTurnReplyCard(ds, 'om_topic_b', { kind: 'start' }, async () => 'om_card_b');

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_topic_b',
      status: 'completed',
      supersededFinalDelivered: true,
      supersededFinalSourceTurnId: 'om_topic_a',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const recB = store.read(replyCardKey(ds, 'om_topic_b'));
    expect(recB?.externalFinal).not.toBe(true);

    // Bridge-fallback-gate must also reject cross-topic current_session_send markers.
    expect(bridgeSendMarkerCoversOwnThread(
      { sessionId: ds.session.sessionId, chatId: ds.chatId, rootMessageId: 'om_root_b' },
      {
        turnId: 'om_topic_a',
        messageId: 'om_sent_a',
        sentAtMs: 1000,
        deliveryKind: 'current_session_send',
        targetRootMessageId: 'om_root_a',
      },
    )).toBe(false);
    expect(bridgeSendMarkerCoversOwnThread(
      { sessionId: ds.session.sessionId, chatId: ds.chatId, rootMessageId: 'om_root_a' },
      {
        turnId: 'om_topic_a',
        messageId: 'om_sent_a',
        sentAtMs: 1000,
        deliveryKind: 'current_session_send',
        targetRootMessageId: 'om_root_a',
      },
    )).toBe(true);
  });

  it('codex-app steer in chat-scope: cross-topic Topic B is downgraded to serial (codexAppReceiveSteer) and cross-topic steer_superseded is rejected', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_CODEX_APP, cliId: 'codex-app', scope: 'chat' });
    freezeTopicTurn(ds, 'om_topic_a', 'om_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_topic_a', 'codex-app');
    ds.session.codexAppDispatchLedger = [{
      dispatchId: 'disp_a',
      turnId: 'om_topic_a',
      state: 'prepared',
      content: 'topic A prompt',
      deliverySink: 'lark',
      codexAppSteerable: true,
      replyTarget: { mode: 'thread', rootMessageId: 'om_root_a' },
      requesterOpenId: 'ou_user_a',
    }];
    sessionStore.updateSession(ds.session);

    // Topic B arrives while Topic A is in flight — must NOT receive codexAppSteerable: true.
    freezeTopicTurn(ds, 'om_topic_b', 'om_root_b', 'ou_user_b');
    expect(sendWorkerInput(ds, 'topic B prompt', 'om_topic_b', { codexAppSteerable: true })).toBe(true);

    const sentToWorker = (worker.send as any).mock.calls.map((c: any[]) => c[0]);
    const msgB = sentToWorker.find((m: any) => m?.type === 'message' && m?.turnId === 'om_topic_b');
    expect(msgB).toBeDefined();
    expect(msgB.codexAppSteerable).toBeUndefined();
    expect(msgB.codexAppReceiveSteer).toBe(true);

    // Same-topic Topic B2 arriving right behind Topic B may still steer Topic B once Topic B runs.
    freezeTopicTurn(ds, 'om_topic_b_2', 'om_root_b', 'ou_user_b');
    expect(sendWorkerInput(ds, 'topic B follow up', 'om_topic_b_2', { codexAppSteerable: true })).toBe(true);
    const msgB2 = (worker.send as any).mock.calls.map((c: any[]) => c[0])
      .find((m: any) => m?.type === 'message' && m?.turnId === 'om_topic_b_2');
    expect(msgB2?.codexAppSteerable).toBe(true);

    // Defense-in-depth: cross-topic steer_superseded ACK must be ok=false with ledger preserved.
    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      content: '',
      lastUuid: 'uuid_sup_a',
      turnId: 'om_topic_a',
      suppressDelivery: true,
      disposition: 'steer_superseded',
      codexAppSettlement: {
        requestId: 'req_cross_topic_sup',
        generation: 'gen_1',
        seq: 1,
        dispatchId: 'disp_a',
      },
    } satisfies Extract<WorkerToDaemon, { type: 'final_output' }>);
    await drainAsync();

    expect((worker.send as any)).toHaveBeenCalledWith(expect.objectContaining({
      type: 'codex_app_dispatch_persisted',
      requestId: 'req_cross_topic_sup',
      ok: false,
    }));
    expect(ds.session.codexAppDispatchLedger?.[0]?.dispatchId).toBe('disp_a');
  });

  it('privateReply multi-user isolation: User B interrupting User A posts failure card to User A and cannot steer User A', async () => {
    vi.spyOn(roleResolver, 'readRoleReplyPrivately').mockImplementation(
      (_appId, chatId) => chatId === 'oc_priv_group' || chatId === 'oc_priv_codex',
    );
    const ds = createSharedChatSession({
      larkAppId: APP_UNIFIED,
      cliId: 'grok',
      scope: 'thread',
      chatId: 'oc_priv_group',
      rootMessageId: 'om_priv_root',
    });
    freezeTopicTurn(ds, 'om_priv_user_a', 'om_priv_root', 'ou_user_a');
    const worker = bootSession(ds, 'om_priv_user_a', 'grok');

    // User B interrupts in the SAME thread while privateReply is enabled.
    freezeTopicTurn(ds, 'om_priv_user_b', 'om_priv_root', 'ou_user_b');
    expect(sendWorkerInput(ds, 'user B prompt', 'om_priv_user_b')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_priv_user_b' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_priv_user_b' });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_priv_user_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    // Private reply forces legacy failure card delivery to User A's turnId (never silently suppressed).
    expect(postedReplies.some(r => r.turnId === 'om_priv_user_a' && r.msgType === 'interactive')).toBe(true);
    expect(postedReplies.some(r => r.turnId === 'om_priv_user_b')).toBe(false);

    // Private-reply codex-app steer isolation across different recipients.
    const dsCodex = createSharedChatSession({
      larkAppId: APP_CODEX_APP,
      cliId: 'codex-app',
      scope: 'thread',
      chatId: 'oc_priv_codex',
      rootMessageId: 'om_priv_codex_root',
    });
    freezeTopicTurn(dsCodex, 'om_priv_ca', 'om_priv_codex_root', 'ou_user_a');
    const workerCodex = bootSession(dsCodex, 'om_priv_ca', 'codex-app');
    dsCodex.session.codexAppDispatchLedger = [{
      dispatchId: 'disp_priv_a',
      turnId: 'om_priv_ca',
      state: 'prepared',
      content: 'user A private',
      deliverySink: 'lark',
      codexAppSteerable: true,
      replyTarget: { mode: 'thread', rootMessageId: 'om_priv_codex_root' },
      requesterOpenId: 'ou_user_a',
    }];
    sessionStore.updateSession(dsCodex.session);

    freezeTopicTurn(dsCodex, 'om_priv_cb', 'om_priv_codex_root', 'ou_user_b');
    expect(sendWorkerInput(dsCodex, 'user B private', 'om_priv_cb', { codexAppSteerable: true })).toBe(true);
    const msgPrivB = (workerCodex.send as any).mock.calls.map((c: any[]) => c[0])
      .find((m: any) => m?.type === 'message' && m?.turnId === 'om_priv_cb');
    expect(msgPrivB?.codexAppSteerable).toBeUndefined();
    expect(msgPrivB?.codexAppReceiveSteer).toBe(true);
  });

  it('routes interruption card to Turn A frozen original location even after 32+ newer turns evict replyTargets and for crossChatOrigin followed threads', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'grok', scope: 'chat', chatId: 'oc_evict_group' });
    freezeTopicTurn(ds, 'om_evict_a', 'om_root_evict_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_evict_a', 'grok', { commitFirstTurn: false });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_evict_a' });

    // Push 35 turns in Topic B so `om_evict_a` is evicted from the 32-entry `replyTargets` map
    // while surviving in the 256-entry `turnReplyContexts` map.
    for (let i = 0; i < 35; i++) {
      freezeTopicTurn(ds, `om_evict_b_${i}`, 'om_root_evict_b', 'ou_user_b');
    }
    expect(ds.session.replyTargets?.['om_evict_a']).toBeUndefined();
    expect(ds.session.turnReplyContexts?.['om_evict_a']?.target).toEqual({
      mode: 'thread',
      rootMessageId: 'om_root_evict_a',
    });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_evict_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const postEvict = postedReplies.find(r => r.turnId === 'om_evict_a');
    expect(postEvict).toBeDefined();
    expect(postEvict?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_evict_a' });

    // Cross-chat followed thread turn routes interruption closure back to followedRootMessageId.
    const dsCross = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_source_chat' });
    freezeTopicTurn(dsCross, 'om_cross_a', 'om_source_root', 'ou_user_a', {
      sourceChatId: 'oc_source_chat',
      followedChatId: 'oc_followed_chat',
      followedRootMessageId: 'om_followed_root',
    });
    const workerCross = bootSession(dsCross, 'om_cross_a', 'grok');
    freezeTopicTurn(dsCross, 'om_source_b', 'om_source_root', 'ou_user_b');
    expect(sendWorkerInput(dsCross, 'source chat turn', 'om_source_b')).toBe(true);
    workerCross.emit('message', { type: 'turn_input_received', turnId: 'om_source_b' });
    workerCross.emit('message', { type: 'turn_input_committed', turnId: 'om_source_b' });
    await drainAsync();
    postedReplies = [];

    workerCross.emit('message', {
      type: 'turn_terminal',
      sessionId: dsCross.session.sessionId,
      turnId: 'om_cross_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const postCross = postedReplies.find(r => r.turnId === 'om_cross_a');
    expect(postCross).toBeDefined();
    expect(postCross?.target).toEqual({ mode: 'thread', rootMessageId: 'om_followed_root' });
  });

  it('restart / historical replay recovery: settles cross-topic interrupted turns at original location, keeps same-topic completed follow-up silent, and blocks cross-topic supersededFinalDelivered', async () => {
    // 1. Historical cross-topic interruption (unified mode) -> settles as ambiguous at Topic A.
    const dsHist = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'grok', scope: 'chat', chatId: 'oc_hist_group' });
    freezeTopicTurn(dsHist, 'om_hist_a', 'om_hist_root_a', 'ou_user_a');
    freezeTopicTurn(dsHist, 'om_hist_b', 'om_hist_root_b', 'ou_user_b');
    const { controller: ctrlA, context: ctxA } = makeHistoricalController(dsHist, 'om_hist_a');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(ctrlA as any);
    const workerHist = bootSession(dsHist, 'om_hist_b', 'grok', { commitFirstTurn: false });
    await drainAsync();
    postedReplies = [];

    workerHist.emit('message', {
      type: 'turn_terminal',
      sessionId: dsHist.session.sessionId,
      turnId: 'om_hist_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      sessionContract: ctxA,
    } as any);
    await drainAsync();

    const store = new TurnReplyCardStore(dataDir);
    expect(store.read(replyCardKey(dsHist, 'om_hist_a'))?.phase).toBe('ambiguous');
    const postHistA = postedReplies.find(r => r.turnId === 'om_hist_a');
    expect(postHistA?.target).toEqual({ mode: 'thread', rootMessageId: 'om_hist_root_a' });

    // 2. Historical same-topic completed follow-up -> stays superseded without posting an extra card.
    const dsHistSame = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'grok', scope: 'chat', chatId: 'oc_hist_same' });
    freezeTopicTurn(dsHistSame, 'om_hist_s1', 'om_hist_same_root', 'ou_user_a');
    freezeTopicTurn(dsHistSame, 'om_hist_s2', 'om_hist_same_root', 'ou_user_a');
    await new TurnSendLedger(dataDir).execute(
      { larkAppId: APP_UNIFIED, sessionId: dsHistSame.session.sessionId, turnId: 'om_hist_s2' },
      'final', 'Follow-up answer already delivered', async () => 'om_hist_s2_final',
    );
    dsHistSame.lastCliInputTurnId = 'om_hist_s2';
    dsHistSame.session.lastCliInputTurnId = 'om_hist_s2';
    sessionStore.updateSession(dsHistSame.session);
    const { controller: ctrlS, context: ctxS } = makeHistoricalController(dsHistSame, 'om_hist_s1');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(ctrlS as any);
    const workerHistSame = bootSession(dsHistSame, 'om_hist_s2', 'grok', { commitFirstTurn: false });
    await drainAsync();
    postedReplies = [];

    workerHistSame.emit('message', {
      type: 'turn_terminal',
      sessionId: dsHistSame.session.sessionId,
      turnId: 'om_hist_s1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      sessionContract: ctxS,
    } as any);
    await drainAsync();

    expect(store.read(replyCardKey(dsHistSame, 'om_hist_s1'))?.phase).toBe('superseded');
    expect(postedReplies.filter(r => r.turnId === 'om_hist_s1')).toHaveLength(0);

    // 3. Historical cross-topic supersededFinalDelivered -> does NOT mark Topic B externalFinal=true.
    const dsHistSup = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'codex', scope: 'chat', chatId: 'oc_hist_sup' });
    freezeTopicTurn(dsHistSup, 'om_hs_a', 'om_hs_root_a', 'ou_user_a');
    freezeTopicTurn(dsHistSup, 'om_hs_b', 'om_hs_root_b', 'ou_user_b');
    await updateTurnReplyCard(dsHistSup, 'om_hs_b', { kind: 'start' }, async () => 'om_hs_card_b');
    const { controller: ctrlSup, context: ctxSup } = makeHistoricalController(dsHistSup, 'om_hs_b');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(ctrlSup as any);
    const workerHistSup = bootSession(dsHistSup, 'om_hs_a', 'codex', { commitFirstTurn: false });
    await drainAsync();

    workerHistSup.emit('message', {
      type: 'turn_terminal',
      sessionId: dsHistSup.session.sessionId,
      turnId: 'om_hs_b',
      status: 'completed',
      supersededFinalDelivered: true,
      supersededFinalSourceTurnId: 'om_hs_a',
      sessionContract: ctxSup,
    } as any);
    await drainAsync();

    expect(store.read(replyCardKey(dsHistSup, 'om_hs_b'))?.externalFinal).not.toBe(true);
  });

  it('worker emitReadyCodexTurns attaches supersededFinalSourceTurnId and supersededByTurnId/supersededByLocal metadata', () => {
    const emittedTerminals: Array<{ turnId: string; status: string; errorCode?: string; mergedMeta?: Record<string, unknown> }> = [];
    const queue = new CodexBridgeQueue(() => 10_000);
    const makeScope = (overrides: Record<string, unknown> = {}) => ({
      sessionId: 'sess_worker_meta',
      universalOutputHandoff: false,
      workerSessionEventScope: undefined,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      codexBridgeQueue: queue,
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      recoverTraexQuotaTurn: () => false,
      armPostTerminalInputFence: vi.fn(),
      lastInitConfig: { cliId: 'codex', adoptMode: false, apiOnly: false, chatId: 'oc_shared_group', rootMessageId: 'om_root_b' },
      isExistingAppServerSharedBridge: () => false,
      readSendMarkers: () => [],
      zeroPromptTerminalSync: () => false,
      structuredBridgeIs: () => false,
      structuredFallbackKind: () => 'none',
      replyDeliveryMode: () => 'explicit',
      bridgeTurnOutcome: () => 'completed',
      frozenImReplyTurn: () => false,
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      attributableBridgeReplyMarkers: () => [],
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      deliveredFinalFailureNoticeSuppressed: () => false,
      shouldSuppressStructuredFallback: () => true,
      isBridgeNothingToSendFinal: () => false,
      emitTurnTerminal: (
        turnId: string,
        status: string,
        errorCode?: string,
        _dispatchAttempt?: number,
        _outputDisposition?: string,
        _retryable?: boolean,
        _providerRetryAtMs?: number,
        _errorSummary?: string,
        _inactivity?: unknown,
        _failureAfterFinalDelivered?: boolean,
        _continuationFailure?: unknown,
        mergedMeta?: Record<string, unknown>,
      ) => {
        emittedTerminals.push({ turnId, status, errorCode, mergedMeta });
      },
      send: vi.fn(),
      log: vi.fn(),
      ...overrides,
    });

    // 1. Cross-turn superseded final send marker carries supersededFinalSourceTurnId.
    const scope1 = makeScope({
      isFinalBridgeSendMarker,
      attributableSupersededFinalMarkers,
      bridgeGateInputForTurn,
      readSendMarkers: () => [{
        sessionId: 'sess_worker_meta',
        turnId: 'om_codex_a',
        messageId: 'om_sent_a',
        sentAtMs: 10_050,
        deliveryKind: 'current_session_send',
        responseKind: 'final',
        targetRootMessageId: 'om_root_b',
      }],
      attributableExplicitReplyMarkersForTurnWindow: () => [],
    });
    loadWorkerFunction<(turns?: any[]) => void>('emitReadyCodexTurns', scope1)([{
      turnId: 'om_codex_b',
      started: true,
      markTimeMs: 10_000,
      finalText: '',
      terminalStatus: 'completed',
      supersededTurns: [{ turnId: 'om_codex_a' }],
    }]);
    expect(emittedTerminals[0]).toMatchObject({
      turnId: 'om_codex_b',
      status: 'completed',
      mergedMeta: expect.objectContaining({
        supersededFinalDelivered: true,
        supersededFinalSourceTurnId: 'om_codex_a',
      }),
    });

    // 2. Grok/Antigravity/Pi superseded ambiguous turn attaches supersededByLocal when followed by a local turn.
    emittedTerminals.length = 0;
    const scope2 = makeScope({
      lastInitConfig: { cliId: 'grok', adoptMode: false, apiOnly: false, chatId: 'oc_shared_group' },
    });
    loadWorkerFunction<(turns?: any[]) => void>('emitReadyCodexTurns', scope2)([
      {
        turnId: 'om_grok_a',
        started: true,
        markTimeMs: 10_000,
        finalText: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: 'grok_turn_cancelled',
      },
      {
        turnId: 'local-10005',
        isLocal: true,
        started: true,
        markTimeMs: 10_005,
        finalText: 'local answer',
        terminalStatus: 'completed',
      },
    ]);
    expect(emittedTerminals[0]).toMatchObject({
      turnId: 'om_grok_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      mergedMeta: expect.objectContaining({
        supersededByLocal: true,
      }),
    });

    // 3. Cross-topic IM successor attaches exact supersededByTurnId.
    emittedTerminals.length = 0;
    loadWorkerFunction<(turns?: any[]) => void>('emitReadyCodexTurns', scope2)([
      {
        turnId: 'om_grok_a',
        started: true,
        markTimeMs: 10_000,
        finalText: '',
        terminalStatus: 'ambiguous',
        terminalErrorCode: 'grok_turn_cancelled',
      },
      {
        turnId: 'om_grok_b',
        started: true,
        markTimeMs: 10_005,
        finalText: 'topic b answer',
        terminalStatus: 'completed',
      },
    ]);
    expect(emittedTerminals[0]).toMatchObject({
      turnId: 'om_grok_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      mergedMeta: expect.objectContaining({
        supersededByTurnId: 'om_grok_b',
      }),
    });
  });

  it('protects manual stop and already-delivered final replies (on both turn_terminal and thinking_superseded)', async () => {
    // 1. Manual stop (codex_turn_aborted:user_interrupt) stays silent in legacy & never notifies.
    const dsLegacy = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'codex', scope: 'chat', chatId: 'oc_stop_group' });
    freezeTopicTurn(dsLegacy, 'om_manual_stop', 'om_root_stop', 'ou_user_a');
    const workerLegacy = bootSession(dsLegacy, 'om_manual_stop', 'codex');
    await drainAsync();
    postedReplies = [];

    workerLegacy.emit('message', {
      type: 'turn_terminal',
      sessionId: dsLegacy.session.sessionId,
      turnId: 'om_manual_stop',
      status: 'ambiguous',
      errorCode: 'codex_turn_aborted:user_interrupt',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    expect(postedReplies.filter(r => r.turnId === 'om_manual_stop')).toHaveLength(0);

    // 2. Already-delivered final reply on Topic A is never overwritten when interrupted later (turn_terminal OR thinking_superseded).
    const dsUnified = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'grok', scope: 'chat', chatId: 'oc_delivered_group' });
    freezeTopicTurn(dsUnified, 'om_delivered_a', 'om_root_del', 'ou_user_a');
    const workerUnified = bootSession(dsUnified, 'om_delivered_a', 'grok');
    const cardJson = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'Real final answer' }] } });
    await updateTurnReplyCard(dsUnified, 'om_delivered_a', {
      kind: 'final', text: 'Real final answer', card: cardJson, source: 'explicit',
    }, async () => 'om_final_card_a');
    await new TurnSendLedger(dataDir).execute(
      { larkAppId: APP_UNIFIED, sessionId: dsUnified.session.sessionId, turnId: 'om_delivered_a' },
      'final', 'Real final answer', async () => 'om_final_card_a',
    );
    await drainAsync();
    postedReplies = [];

    workerUnified.emit('message', {
      type: 'turn_terminal',
      sessionId: dsUnified.session.sessionId,
      turnId: 'om_delivered_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    workerUnified.emit('message', {
      type: 'thinking_superseded',
      sessionId: dsUnified.session.sessionId,
      turnId: 'om_delivered_a',
      successorIsLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();

    const store = new TurnReplyCardStore(dataDir);
    const rec = store.read(replyCardKey(dsUnified, 'om_delivered_a'));
    expect(rec?.finalDelivered).toBe(true);
    expect(rec?.phase).not.toBe('ambiguous');
    expect(postedReplies.filter(r => r.turnId === 'om_delivered_a')).toHaveLength(0);
  });

  it('adversarial: same-tick thinking_superseded + HOL drop in legacy mode with slow sessionReply posts only one failure card, and failed same-topic follow-up still settles Topic A', async () => {
    // 1. Legacy mode same-tick race: thinking_superseded + turn_input_superseded arrive
    //    synchronously back-to-back while sessionReply is delayed. Must post exactly ONE card.
    const slowReplies: PostedReply[] = [];
    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (anchor: string, content: string, msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        await new Promise(resolve => setTimeout(resolve, 40));
        slowReplies.push({
          anchor,
          content,
          msgType,
          turnId,
          target: opts?.replyTarget ?? opts?.replyContext?.target,
        });
        return `om_slow_${slowReplies.length}`;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const dsLegacy = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'codex', scope: 'chat', chatId: 'oc_race_group' });
    freezeTopicTurn(dsLegacy, 'om_race_a', 'om_race_root_a', 'ou_user_a');
    const workerLegacy = bootSession(dsLegacy, 'om_race_a', 'codex');
    await drainAsync();
    slowReplies.length = 0;

    // Emit both in the exact same synchronous tick before the 40ms post resolves.
    workerLegacy.emit('message', {
      type: 'thinking_superseded',
      sessionId: dsLegacy.session.sessionId,
      turnId: 'om_race_a',
      successorIsLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    workerLegacy.emit('message', {
      type: 'turn_input_superseded',
      turnId: 'om_race_a',
      reason: 'bridge_head_of_line_dropped',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_input_superseded' }>);
    await drainAsync(25);

    const cardsForA = slowReplies.filter(r => r.turnId === 'om_race_a' && r.msgType === 'interactive');
    expect(cardsForA).toHaveLength(1);
    expect(cardsForA[0]?.target).toEqual({ mode: 'thread', rootMessageId: 'om_race_root_a' });

    // 2. Historical legacy double replay is idempotent (no second failure card).
    const dsHistLeg = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_hist_leg' });
    freezeTopicTurn(dsHistLeg, 'om_hleg_a', 'om_hleg_root_a', 'ou_user_a');
    freezeTopicTurn(dsHistLeg, 'om_hleg_b', 'om_hleg_root_b', 'ou_user_b');
    const { controller: ctrlL, context: ctxL } = makeHistoricalController(dsHistLeg, 'om_hleg_a');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(ctrlL as any);
    const workerHistLeg = bootSession(dsHistLeg, 'om_hleg_b', 'grok', { commitFirstTurn: false });
    await drainAsync();
    slowReplies.length = 0;

    const replayMsg = {
      type: 'turn_terminal',
      sessionId: dsHistLeg.session.sessionId,
      turnId: 'om_hleg_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      sessionContract: ctxL,
    };
    workerHistLeg.emit('message', replayMsg as any);
    workerHistLeg.emit('message', replayMsg as any);
    await drainAsync(25);
    expect(slowReplies.filter(r => r.turnId === 'om_hleg_a' && r.msgType === 'interactive')).toHaveLength(1);

    // 3. Same-topic follow-up that started and later FAILED (lastFailedTurn) does NOT silence Topic A1.
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(undefined);
    const dsFailedFollowUp = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'grok', scope: 'chat', chatId: 'oc_failed_fu' });
    freezeTopicTurn(dsFailedFollowUp, 'om_fu_a1', 'om_fu_root_a', 'ou_user_a');
    const workerFu = bootSession(dsFailedFollowUp, 'om_fu_a1', 'grok', { commitFirstTurn: false });
    workerFu.emit('message', { type: 'turn_input_received', turnId: 'om_fu_a1' });
    freezeTopicTurn(dsFailedFollowUp, 'om_fu_a2', 'om_fu_root_a', 'ou_user_a');
    expect(sendWorkerInput(dsFailedFollowUp, 'follow up that later fails', 'om_fu_a2')).toBe(true);
    workerFu.emit('message', { type: 'turn_input_received', turnId: 'om_fu_a2' });
    workerFu.emit('message', { type: 'turn_input_committed', turnId: 'om_fu_a2' });
    // Follow-up fails before A1's delayed superseded terminal arrives.
    workerFu.emit('message', {
      type: 'turn_terminal',
      sessionId: dsFailedFollowUp.session.sessionId,
      turnId: 'om_fu_a2',
      status: 'failed',
      errorCode: 'grok_turn_failed',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync(20);
    slowReplies.length = 0;

    workerFu.emit('message', {
      type: 'turn_terminal',
      sessionId: dsFailedFollowUp.session.sessionId,
      turnId: 'om_fu_a1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync(20);

    const store = new TurnReplyCardStore(dataDir);
    expect(store.read(replyCardKey(dsFailedFollowUp, 'om_fu_a1'))?.phase).toBe('ambiguous');
  });
});
