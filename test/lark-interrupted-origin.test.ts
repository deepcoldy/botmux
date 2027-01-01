import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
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
  latestUnsettledAcceptedInput,
  sendWorkerInput,
  resumeTurnNotices,
  __testOnly_resetTurnTerminalReportingClis,
  resumeExecutionCapacityQueue,
} from '../src/core/worker-pool.js';
import { pendingStartingCardPublication } from '../src/core/starting-card-publication.js';
import {
  codexAppSupersededHeadMatchesSuccessor,
  hasSupersededSameConversationFollowUpWithStores,
  isSupersededFinalDeliveryEligible,
  sameTurnConversation,
  scopeCodexAppSteerPolicyForSession,
} from '../src/core/superseded-turn-origin.js';
import { samePrivateReplySender, syncTurnDeliverySinkFromLedger } from '../src/core/turn-absorption.js';
import { inheritTriggerReplyAnchor } from '../src/core/trigger-final-suppression.js';
import { replyCardKey, updateTurnReplyCard } from '../src/core/turn-reply-card.js';
import { TurnReplyCardStore, type ReplyCardPhase } from '../src/services/turn-reply-card.js';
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
  shouldSuppressBridgeEmit,
} from '../src/services/bridge-fallback-gate.js';
import { latestTurnOutcomeStatus, recordTurnOutcome } from '../src/core/turn-outcome.js';
import { resolvePassthroughCommands } from '../src/core/command-handler.js';
import { classifySlash } from '../src/core/command-router.js';
import { isLocalCliCommand } from '../src/core/passthrough-commands.js';
import {
  SessionRotationOriginTracker,
  classifyRawSessionRotationCommand,
  resolveRotationSupersededMeta,
  rotationReasonMatchesCommandKind,
} from '../src/services/rotation-command-origin.js';
import {
  addTurnNotice,
  MAX_TURN_NOTICES,
  RecoveryNoticeOutbox,
  type RecoveryNoticeHost,
  type TurnNoticeRecord,
} from '../src/services/ordinary-recovery-notice.js';
import { resetPiPendingTurnState, decidePiSessionRotation, piSessionIdFromPath } from '../src/services/pi-transcript.js';
import { decideAntigravityNotifyAction } from '../src/services/antigravity-bridge-decision.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

const APP_UNIFIED = 'app_interrupted_origin_unified';
const APP_UNIFIED_COT = 'app_interrupted_origin_unified_cot';
const APP_LEGACY = 'app_interrupted_origin_legacy';
const APP_CODEX_APP = 'app_interrupted_origin_codex_app';
const APP_PI_CUSTOM = 'app_interrupted_origin_pi_custom';
const APP_PI_DEFAULT = 'app_interrupted_origin_pi_default';
const APP_AGY_LEGACY = 'app_interrupted_origin_agy_legacy';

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
  data?: {
    cot_id?: string;
    message_id?: string;
    events?: Array<{ event_type: string; content: string }>;
    status?: string;
  };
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

async function waitForCardPhase(ds: DaemonSession, turnId: string, phase: ReplyCardPhase, dispatchAttempt?: number) {
  const store = new TurnReplyCardStore(dataDir);
  return vi.waitFor(() => {
    const record = store.read(replyCardKey(ds, turnId, dispatchAttempt));
    expect(record?.phase, turnId).toBe(phase);
    // The phase can be on disk before the card has been posted.
    if (phase === 'ambiguous' || phase === 'working') expect(record?.messageId, turnId).toBeDefined();
    return record;
  }, { timeout: 3_000, interval: 20 });
}

// Keep startup replies out of the count for a later notice on the same turn.
async function waitForStartupReply(turnId: string) {
  await vi.waitFor(() => {
    expect(postedReplies.some(r => r.turnId === turnId && r.msgType === 'interactive'), turnId).toBe(true);
  }, { timeout: 3_000, interval: 20 });
}

// A follow-up can have its own bubble. Match the terminal request to the
// bubble that actually published RUN_STARTED for the interrupted turn.
async function waitForCotStart(turnId: string) {
  return vi.waitFor(() => {
    const start = cotRequests.find(req => req.data?.events?.some(
      ev => ev.event_type === 'RUN_STARTED' && JSON.parse(ev.content).runId === turnId,
    ))?.data;
    if (!start?.cot_id || !start.message_id) throw new Error(`Missing RUN_STARTED bubble for ${turnId}`);
    return { cotId: start.cot_id, messageId: start.message_id };
  }, { timeout: 3_000, interval: 20 });
}

// Legacy mode has no reply-card phase. The terminal outcome is recorded
// after the failure delivery decision, including the intentionally silent case.
async function waitForTurnOutcome(ds: DaemonSession, turnId: string, outcome: 'interrupted' | 'no_output') {
  await vi.waitFor(() => {
    expect(ds.session.lastTurn).toMatchObject({ turnId, outcome });
  }, { timeout: 3_000, interval: 20 });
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
    [APP_PI_CUSTOM, { larkAppId: APP_PI_CUSTOM, larkAppSecret: 'sec', cliId: 'pi', replyCardMode: 'unified', customPassthroughCommands: ['/import', '/resume', '/clone'] }],
    [APP_PI_DEFAULT, { larkAppId: APP_PI_DEFAULT, larkAppSecret: 'sec', cliId: 'pi', replyCardMode: 'unified' }],
    [APP_AGY_LEGACY, { larkAppId: APP_AGY_LEGACY, larkAppSecret: 'sec', cliId: 'antigravity', replyCardMode: 'legacy', customPassthroughCommands: ['/resume'] }],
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
  for (const appId of [APP_UNIFIED, APP_UNIFIED_COT, APP_LEGACY, APP_CODEX_APP, APP_PI_CUSTOM, APP_PI_DEFAULT, APP_AGY_LEGACY]) {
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
    await waitForCardPhase(ds, 'om_topic_b', 'working');
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_topic_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    const recA = await waitForCardPhase(ds, 'om_topic_a', 'ambiguous');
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
    await waitForStartupReply('om_topic_a');
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_topic_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await waitForTurnOutcome(ds, 'om_topic_a', 'interrupted');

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
    await waitForCardPhase(ds, 'om_topic_a_2', 'working');
    const postsBeforeTerminal = postedReplies.length;

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_topic_a_1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    const recA1 = await waitForCardPhase(ds, 'om_topic_a_1', 'superseded');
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
    await waitForStartupReply('om_topic_a_1');
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_topic_a_1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    const recA1 = await waitForCardPhase(ds, 'om_topic_a_1', 'ambiguous');
    expect(recA1?.deliveredTarget).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
    const postA1 = postedReplies.find(r => r.turnId === 'om_topic_a_1');
    expect(postA1?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });
  });

  it('Antigravity antigravity_turn_superseded: terminal interruption (no IM follow-up) posts failure card to Topic A and marks outcome interrupted', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'antigravity', scope: 'thread' });
    const worker = bootSession(ds, 'om_agy_a', 'antigravity');
    // No startup reply is expected in this thread. Isolate setup from the terminal event below.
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
    await waitForTurnOutcome(ds, 'om_agy_a', 'interrupted');

    expect(postedReplies.some(r => r.turnId === 'om_agy_a' && r.msgType === 'interactive')).toBe(true);
  });

  it('Pi pi_session_rotated: cross-topic /new in chat-scope settles Topic A as ambiguous at Topic A', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'pi', scope: 'chat' });
    freezeTopicTurn(ds, 'om_pi_a', 'om_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_pi_a', 'pi', { commitFirstTurn: false });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_pi_a' });

    // Topic B triggers /new, rotating Pi out from under Topic A.
    freezeTopicTurn(ds, 'om_pi_b_new', 'om_root_b', 'ou_user_b');
    await waitForStartupReply('om_pi_a');
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_pi_a',
      status: 'ambiguous',
      errorCode: 'pi_session_rotated',
      supersededByTurnId: 'om_pi_b_new',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    const rec = await waitForCardPhase(ds, 'om_pi_a', 'ambiguous');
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
    await waitForStartupReply('om_codex_a');
    const bubble = await waitForCotStart('om_codex_a');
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
    await waitForCardPhase(ds, 'om_codex_a', 'ambiguous');

    // CoT MUST NOT emit RUN_FINISHED status=done; it must complete with reason=error.
    await vi.waitFor(() => {
      const completions = cotRequests.filter(req => req.url === `/open-apis/im/v1/message_cot/complete/${bubble.cotId}`);
      expect(completions, `error completion for ${bubble.cotId}`).toMatchObject([{
        method: 'POST', params: { message_id: bubble.messageId, reason: 'error' },
      }]);
    }, { timeout: 3_000, interval: 20 });
    const runFinishedEvents = cotRequests
      .flatMap(req => req.data?.events ?? [])
      .filter(ev => ev.event_type === 'RUN_FINISHED');
    expect(runFinishedEvents).toHaveLength(0);

    // Reply card for Topic A must settle as ambiguous at Topic A's origin.
    const postsAfterThinking = postedReplies.filter(r => r.turnId === 'om_codex_a');
    expect(postsAfterThinking).toHaveLength(1);
    expect(postsAfterThinking[0]?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_a' });

    // Accompanying bridge_head_of_line_dropped must release queue obligation cleanly and NOT post a duplicate card.
    worker.emit('message', {
      type: 'turn_input_superseded',
      turnId: 'om_codex_a',
      reason: 'bridge_head_of_line_dropped',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_input_superseded' }>);
    // The duplicate drop has no distinct terminal phase to wait for.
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
    await waitForStartupReply('om_codex_a1');
    const bubble = await waitForCotStart('om_codex_a1');
    postedReplies = [];

    freezeTopicTurn(ds, 'om_codex_a2', 'om_root_a', 'ou_user_a');
    expect(sendWorkerInput(ds, 'same topic follow-up', 'om_codex_a2')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_codex_a2' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_codex_a2' });
    await vi.waitFor(() => {
      expect(latestUnsettledAcceptedInput(ds)?.turnId).toBe('om_codex_a2');
    }, { timeout: 3_000, interval: 20 });

    worker.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds.session.sessionId,
      turnId: 'om_codex_a1',
      successorTurnId: 'om_codex_a2',
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await waitForCardPhase(ds, 'om_codex_a1', 'superseded');

    await vi.waitFor(() => {
      const finishes = cotRequests
        .filter(req => req.data?.cot_id === bubble.cotId && req.data.message_id === bubble.messageId)
        .flatMap(req => req.data?.events ?? [])
        .filter(ev => ev.event_type === 'RUN_FINISHED')
        .map(ev => JSON.parse(ev.content));
      expect(finishes).toEqual([expect.objectContaining({ runId: 'om_codex_a1', status: 'done' })]);
    }, { timeout: 3_000, interval: 20 });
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
    // These uncommitted worker boots have no new card to wait for. Keep their setup separate from replay.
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
    await waitForCardPhase(dsHist, 'om_hist_a', 'ambiguous');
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
    await waitForCardPhase(dsHistSame, 'om_hist_s1', 'superseded');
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
    const final = await waitForCardPhase(dsHistSup, 'om_hs_b', 'completed');
    expect(final?.externalFinal).not.toBe(true);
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
    await waitForCardPhase(dsFailedFollowUp, 'om_fu_a2', 'failed');
    slowReplies.length = 0;

    workerFu.emit('message', {
      type: 'turn_terminal',
      sessionId: dsFailedFollowUp.session.sessionId,
      turnId: 'om_fu_a1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await waitForCardPhase(dsFailedFollowUp, 'om_fu_a1', 'ambiguous');
  });

  it('legacy chat-scope: two target-less webhook trigger turns superseded in the same native turn do NOT post a structured_turn_aborted failure card', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'codex', scope: 'chat', chatId: 'oc_webhook_close' });
    const worker = bootSession(ds, 'trg_a', 'codex');
    await drainAsync();
    postedReplies.length = 0;
    // trg_b is the second webhook trigger admitted into the same session.
    ds.acceptedInputTurns ??= new Map();
    ds.acceptedInputTurns.set('trg_b\0', {
      workerGeneration: 1, turnId: 'trg_b', phase: 'native-submit', at: Date.now(),
    });

    expect(sameTurnConversation(ds, 'trg_a', 'trg_b')).toBe(true);
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'trg_a', {
      successorTurnId: 'trg_b',
      successorObservedInTranscript: true,
    })).toBe(true);

    worker.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds.session.sessionId,
      turnId: 'trg_a',
      successorTurnId: 'trg_b',
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();

    expect(postedReplies.filter(r => r.turnId === 'trg_a' && r.msgType === 'interactive')).toHaveLength(0);
  });

  it('replyTargets-only topic anchors (inheritTriggerReplyAnchor) keep failure card across topics', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'codex', scope: 'chat', chatId: 'oc_webhook_topics' });
    const worker = bootSession(ds, 'trg_a', 'codex');
    await drainAsync();
    postedReplies.length = 0;
    ds.currentReplyTarget = { mode: 'thread', rootMessageId: 'om_topic_a', turnId: 'om_seed_a' } as any;
    inheritTriggerReplyAnchor(ds as any, 'trg_a');
    ds.currentReplyTarget = { mode: 'thread', rootMessageId: 'om_topic_b', turnId: 'om_seed_b' } as any;
    inheritTriggerReplyAnchor(ds as any, 'trg_b');
    expect(ds.session.turnReplyContexts?.trg_a).toBeUndefined();
    expect(ds.session.turnReplyContexts?.trg_b).toBeUndefined();
    expect(sameTurnConversation(ds, 'trg_a', 'trg_b')).toBe(false);

    worker.emit('message', {
      type: 'thinking_superseded', sessionId: ds.session.sessionId, turnId: 'trg_a', successorTurnId: 'trg_b',
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();

    expect(postedReplies.filter(r => r.turnId === 'trg_a' && r.msgType === 'interactive')).toHaveLength(1);
  });

  it('HTTP wait successor is program-only and cannot swallow the public group failure card', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'codex', scope: 'chat', chatId: 'oc_public_http' });
    const worker = bootSession(ds, 'trg_public', 'codex');
    await drainAsync();
    postedReplies.length = 0;
    const waiterSettled: string[] = [];
    ds.pendingWaitPromises = new Map([
      ['trg_http', { resolve: (content: string) => waiterSettled.push(content), reject: () => {} }],
    ]) as any;

    expect(sameTurnConversation(ds, 'trg_public', 'trg_http')).toBe(false);
    worker.emit('message', {
      type: 'thinking_superseded', sessionId: ds.session.sessionId, turnId: 'trg_public', successorTurnId: 'trg_http',
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();

    expect(postedReplies.filter(r => r.turnId === 'trg_public' && r.msgType === 'interactive')).toHaveLength(1);
    // The HTTP waiter is untouched by the group-card decision and still owns its answer.
    expect(waiterSettled).toEqual([]);
  });

  it('different-topic trigger targets stay distinct after eviction while the live turn is pinned', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'codex', scope: 'chat', chatId: 'oc_evicted_topics' });
    const worker = bootSession(ds, 'trg_a', 'codex');
    await drainAsync();
    postedReplies.length = 0;
    const t0 = Date.now();
    beginReplyTargetTurn(ds, 'om_topic_a', 'trg_a', new Date(t0).toISOString(), {
      senderOpenId: 'ou_user', inThread: true, sourceMessageId: 'trg_a',
    } as any);
    beginReplyTargetTurn(ds, 'om_topic_b', 'trg_b', new Date(t0 + 1).toISOString(), {
      senderOpenId: 'ou_user', inThread: true, sourceMessageId: 'trg_b',
    } as any);
    // Fill both bounded maps past their windows (32 reply targets / 256 contexts).
    for (let i = 0; i < 260; i++) {
      beginReplyTargetTurn(ds, `om_filler_${i}`, `trg_fill_${i}`, new Date(t0 + 1000 + i).toISOString(), {
        senderOpenId: 'ou_user', inThread: true, sourceMessageId: `trg_fill_${i}`,
      } as any);
    }
    // The context projection still hard-caps at 256, but the live accepted
    // host's pinnable replyTargets entry survives the 32-entry target window;
    // the non-live successor's target is pruned with an eviction trace.
    expect(ds.session.turnReplyContexts?.trg_a).toBeUndefined();
    expect(ds.session.replyTargets?.trg_a?.rootMessageId).toBe('om_topic_a');
    expect(ds.session.replyTargets?.trg_b).toBeUndefined();
    expect(ds.session.replyTargetsEvictedAt?.trg_b).toBeTruthy();
    expect(sameTurnConversation(ds, 'trg_a', 'trg_b')).toBe(false);

    worker.emit('message', {
      type: 'thinking_superseded', sessionId: ds.session.sessionId, turnId: 'trg_a', successorTurnId: 'trg_b',
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();

    expect(postedReplies.filter(r => r.turnId === 'trg_a' && r.msgType === 'interactive')).toHaveLength(1);
  });

  it('full eviction-trace rotation (600 turns) still cannot merge cross-topic live triggers', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'codex', scope: 'chat', chatId: 'oc_rotated_topics' });
    const worker = bootSession(ds, 'trg_a', 'codex');
    await drainAsync();
    postedReplies.length = 0;
    const t0 = Date.now();
    beginReplyTargetTurn(ds, 'om_topic_a', 'trg_a', new Date(t0).toISOString(), {
      senderOpenId: 'ou_user', inThread: true, sourceMessageId: 'trg_a',
    } as any);
    beginReplyTargetTurn(ds, 'om_topic_b', 'trg_b', new Date(t0 + 1).toISOString(), {
      senderOpenId: 'ou_user', inThread: true, sourceMessageId: 'trg_b',
    } as any);
    for (let i = 0; i < 600; i++) {
      beginReplyTargetTurn(ds, `om_filler_${i}`, `trg_fill_${i}`, new Date(t0 + 1000 + i).toISOString(), {
        senderOpenId: 'ou_user', inThread: true, sourceMessageId: `trg_fill_${i}`,
      } as any);
    }
    // Context and eviction traces for the non-live successor have rotated away,
    // but the live host's pinned replyTargets destination remains authoritative.
    expect(ds.session.turnReplyContexts?.trg_a).toBeUndefined();
    expect(ds.session.replyTargets?.trg_a?.rootMessageId).toBe('om_topic_a');
    expect(ds.session.replyTargetsEvictedAt?.trg_b).toBeUndefined();
    expect(sameTurnConversation(ds, 'trg_a', 'trg_b')).toBe(false);

    worker.emit('message', {
      type: 'thinking_superseded', sessionId: ds.session.sessionId, turnId: 'trg_a', successorTurnId: 'trg_b',
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();

    expect(postedReplies.filter(r => r.turnId === 'trg_a' && r.msgType === 'interactive')).toHaveLength(1);
  });

  it('duty private successor without an HTTP waiter cannot swallow the public failure card', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'codex', scope: 'chat', chatId: 'oc_duty_succ' });
    const worker = bootSession(ds, 'trg_public', 'codex');
    await drainAsync();
    postedReplies.length = 0;

    expect(sameTurnConversation(ds, 'trg_public', 'trg_duty_restart_late')).toBe(false);
    worker.emit('message', {
      type: 'thinking_superseded', sessionId: ds.session.sessionId, turnId: 'trg_public', successorTurnId: 'trg_duty_restart_late',
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();

    expect(postedReplies.filter(r => r.turnId === 'trg_public' && r.msgType === 'interactive')).toHaveLength(1);
  });

  it('post-generation historical replay with no live/routing evidence keeps the failure card', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_hist_replay' });
    const worker = bootSession(ds, 'trg_a', 'grok', { commitFirstTurn: false });
    await drainAsync();
    postedReplies.length = 0;
    // The successor durably delivered, but the worker generation ended:
    // admission maps and every bounded routing/eviction trace are gone.
    ds.session.lastTurn = { turnId: 'trg_b', outcome: 'delivered' } as any;
    ds.acceptedInputTurns = undefined;
    ds.settledInputTurns = undefined;
    ds.session.turnReplyContexts = {};
    ds.session.replyTargets = {};
    delete ds.session.replyTargetsEvictedAt;

    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'trg_a', {
      successorTurnId: 'trg_b',
      historical: true,
    })).toBe(false);

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'trg_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByTurnId: 'trg_b',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    expect(postedReplies.filter(r => r.turnId === 'trg_a' && r.msgType === 'interactive')).toHaveLength(1);
  });
});

describe('session rotation command causality (Pi & Antigravity raw_input → rotation → daemon closure)', () => {
  const SID_A = '11111111-1111-4111-8111-111111111111';
  const SID_B = '22222222-2222-4222-8222-222222222222';
  const PI_FILE_A = `/tmp/2026-12-27T00-00-00-000Z_${SID_A}.jsonl`;
  const PI_FILE_B = `/tmp/2026-12-27T00-01-00-000Z_${SID_B}.jsonl`;
  const AGY_FILE_A = `/tmp/agy-brain/${SID_A}/.system_generated/logs/transcript.jsonl`;
  const AGY_FILE_B = `/tmp/agy-brain/${SID_B}/.system_generated/logs/transcript.jsonl`;

  function createRotationWorkerHarness(opts: {
    sessionId: string;
    cliId: 'pi' | 'antigravity';
    initialNow: number;
    hookReviewInputHold?: boolean;
    sessionInputBlocksDeliveryNow?: () => boolean;
    sendRawImpl?: (targetBackend: unknown, command: string, onBeforeWrite: () => void, turnId?: string) => Promise<void>;
    adoptMode?: boolean;
    adoptFenceCurrent?: () => boolean;
    rolloutPath?: string;
    piObservedSessionId?: () => string | undefined;
  }) {
    let fakeNow = opts.initialNow;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const queue = new CodexBridgeQueue(() => fakeNow);
    const tracker = new SessionRotationOriginTracker();
    const emittedTerminals: Array<{ turnId: string; status: string; errorCode?: string; mergedMeta?: Record<string, unknown> }> = [];
    const deferredRawInputs: Array<{ content: string; turnId?: string }> = [];
    const writtenRawCommands: Array<{ content: string; turnId?: string }> = [];
    const sentMessages: any[] = [];
    const backendObj = { id: 'fake-backend' };

    class FakeSubmissionWriteError extends Error {
      readonly submissionStarted: boolean;
      readonly recoveryFailureReason?: string;
      constructor(message: string, submissionStarted = false, recoveryFailureReason?: string) {
        super(message);
        this.submissionStarted = submissionStarted;
        this.recoveryFailureReason = recoveryFailureReason;
      }
    }

    const scope: Record<string, unknown> = {
      sessionId: opts.sessionId,
      universalOutputHandoff: false,
      workerSessionEventScope: undefined,
      sessionRotationOrigins: tracker,
      activeRotationOriginContext: undefined,
      piRotationReconciling: false,
      piTurnMarkWallTimeMs: new WeakMap(),
      codexBridgeRolloutPath: opts.rolloutPath ?? (opts.cliId === 'pi' ? PI_FILE_A : AGY_FILE_A),
      codexBridgeQueue: queue,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      recoverTraexQuotaTurn: () => false,
      armPostTerminalInputFence: vi.fn(),
      lastInitConfig: {
        cliId: opts.cliId,
        adoptMode: opts.adoptMode === true,
        apiOnly: false,
        chatId: 'oc_shared_rotation',
        rootMessageId: 'om_root_a',
        cliSessionId: SID_A,
      },
      effectiveBackendType: 'hc',
      isExistingAppServerSharedBridge: () => false,
      readSendMarkers: () => [],
      zeroPromptTerminalSync: () => false,
      structuredBridgeIs: (id: string) => id === opts.cliId,
      structuredFallbackKind: () => 'none',
      replyDeliveryMode: () => 'explicit',
      bridgeTurnOutcome: () => 'completed',
      frozenImReplyTurn: () => false,
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      attributableBridgeReplyMarkers: () => [],
      usageLimitTracker: { beginTurn: vi.fn(), noteTurnCompleted: vi.fn() },
      currentUsageLimitSnapshot: () => ({}),
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      deliveredFinalFailureNoticeSuppressed: () => false,
      shouldSuppressStructuredFallback: () => true,
      isBridgeNothingToSendFinal: () => false,
      resetPiPendingTurnState,
      piSessionIdFromPath,
      dropStructuredPendingTurn: (turnId: string, dispatchAttempt?: number, keepUnmatched?: boolean) =>
        queue.dropPendingTurn(turnId, dispatchAttempt, keepUnmatched),
      codexBridgeIngest: vi.fn(),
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
      send: (m: any) => { sentMessages.push(m); },
      log: vi.fn(),
      t: (k: string) => k,
      cliName: () => opts.cliId,
      // `case 'raw_input'` and `deliverRawInput` globals:
      releaseAntigravityEligibilityRestartHold: undefined,
      decideRawInputSubmissionReconciliation: () => 'deliver',
      unattendedRawInputRefusal: () => undefined,
      discardDeploymentContinuation: vi.fn(),
      traexAutoModelController: null,
      currentBotmuxTurnId: undefined,
      pendingMessages: [],
      pendingRawInputs: [],
      hookReviewAdmissionScreen: () => undefined,
      refreshHookReviewInputHold: vi.fn(),
      hookReviewAdmissionShowsPage: () => false,
      notifyHookReviewInputHold: vi.fn(),
      firstWriteLivenessConfirmed: true,
      openingInputBoxSettled: true,
      startupCommandsInProgress: false,
      startupCommandAckHold: null,
      nativeSessionForkPending: () => false,
      lateStartupFirstInputReplay: undefined,
      cliSpawnGeneration: 1,
      backend: backendObj,
      isFlushing: false,
      cliSubmissionInFlight: false,
      commandLineWritesPending: 0,
      cliRestartInProgress: false,
      rawInputRestartGate: false,
      sessionRenameInFlight: () => false,
      codexRpcEngine: undefined,
      hybridRpcTurnBlocksAdministrativeInput: () => false,
      codexRunnerFreshness: undefined,
      shouldHoldCodexRunnerInput: () => false,
      injectionFlushing: false,
      pendingInjections: [],
      shouldDeferUserFlush: () => false,
      bareShellCheckInProgress: false,
      bareShellLaunchBlocked: false,
      hookReviewInputHold: opts.hookReviewInputHold === true,
      traexQuestionDraftWaiting: false,
      codexModelMigrationHoldsRawInput: () => false,
      freshnessInputQueue: {
        enqueueRaw: (msg: any) => { deferredRawInputs.push({ content: msg.content, turnId: msg.turnId }); },
        prependRaw: (msg: any) => { deferredRawInputs.unshift({ content: msg.content, turnId: msg.turnId }); },
      },
      flushPending: async () => {},
      publishWorkerQueueState: vi.fn(),
      lastCompletedQueueHandoffId: undefined,
      isLocalCliCommand,
      localPassthroughTurnTracker: { peek: () => [] },
      sessionInputBlocksDeliveryNow: opts.sessionInputBlocksDeliveryNow ?? (() => false),
      holdNativeInputForHardBlock: vi.fn(),
      currentPiObservedSessionId: opts.piObservedSessionId ?? (() => SID_A),
      piSessionPersistenceOwners: undefined,
      sendRawCommandLineWithRecoveryFence: opts.sendRawImpl ?? (async (_tb: unknown, cmd: string, onBeforeWrite: () => void, turnId?: string) => {
        onBeforeWrite();
        writtenRawCommands.push({ content: cmd, turnId });
      }),
      applyMojoLivePatch: vi.fn(),
      rawInputWriteGeneration: 0,
      renderer: { markNewTurn: vi.fn() },
      tmuxScrolledHalfPages: 0,
      exitTmuxScrollMode: vi.fn(),
      markTurnRetired: vi.fn(),
      traexAutoModelTurnReplayForbidden: false,
      setCaptureIdentity: vi.fn(),
      currentVcMeetingImTurnOrigin: undefined,
      markTurnExecutionStart: vi.fn(),
      stampMojoTurnMark: vi.fn(),
      writeCliPidMarker: vi.fn(),
      publishSandboxRelayCapability: vi.fn(),
      claudeSwitchKindForCommand: () => undefined,
      armSwitchConfirm: vi.fn(),
      disarmSwitchConfirm: vi.fn(),
      claudeBtwQuestion: () => undefined,
      armBtwCapture: vi.fn(),
      disarmBtwCapture: vi.fn(),
      SubmissionWriteError: FakeSubmissionWriteError,
      classifyRawDispatchFailure: () => 'notify',
      isWorkflowWorker: () => false,
      isPromptReady: true,
      finalizeRawCommandDelivery: (args: { accepted: boolean; onAccepted: () => void; onFollowUp?: () => void }) => {
        if (args.accepted) args.onAccepted();
        return args.accepted;
      },
      revokePromptReadiness: vi.fn(),
      lastRawInputWriteAtMs: 0,
      idleDetector: { reset: vi.fn(), programStatusActive: () => false, programStatusBlock: () => null, programStatusHeldWorking: () => false },
      armLocalPassthroughTurn: vi.fn(),
      programStatusHoldReasonForBusyProbe: () => undefined,
      reconcilePiSessionRotationAfterRawCommand: vi.fn(async () => {}),
      captureAdoptWriteFence: () => ({ backend: backendObj, generation: 1 }),
      adoptWriteFenceIsCurrent: opts.adoptFenceCurrent ?? (() => true),
      adoptWriteQueue: { enqueue: async (fn: () => Promise<void>) => fn() },
      runAdoptRawInputSequence: async (args: { writeRawInput: () => Promise<boolean> }) => { await args.writeRawInput(); },
      activeRestartEpisode: 0,
      queuedActivationToken: undefined,
    };

    scope.isPiSessionSwitchRawCommand = loadWorkerFunction('isPiSessionSwitchRawCommand', scope);
    scope.resolveRecentRotationSupersededMeta = loadWorkerFunction('resolveRecentRotationSupersededMeta', scope);
    scope.emitReadyCodexTurns = loadWorkerFunction('emitReadyCodexTurns', scope);
    scope.deliverRawInput = loadWorkerFunction('deliverRawInput', scope);
    const handleRawInput = loadWorkerMessageHandler('raw_input', scope);
    const retirePiBridgeTurnBeforeRotation = loadWorkerFunction<
      (path: string, rotation?: { updatedAtMs?: number; reason?: string; stateFileMtimeMs?: number }) => boolean
    >('retirePiBridgeTurnBeforeRotation', scope);
    const retireAntigravityBridgeTurn = loadWorkerFunction<() => void>('retireAntigravityBridgeTurn', scope);

    return {
      scope,
      queue,
      tracker,
      emittedTerminals,
      deferredRawInputs,
      writtenRawCommands,
      sentMessages,
      FakeSubmissionWriteError,
      handleRawInput,
      retirePiBridgeTurnBeforeRotation,
      retireAntigravityBridgeTurn,
      setNow: (ms: number) => { fakeNow = ms; },
    };
  }

  it('SessionRotationOriginTracker enforces CLI command classification, FIFO one-shot consumption, reason/rollout matching, disarm, saturation, and respawn isolation', () => {
    // 1. CLI-scoped command classification (bare /import, /resume, /fork, /clear, args on /new are never armed).
    expect(classifyRawSessionRotationCommand('pi', '/new')).toBe('new');
    expect(classifyRawSessionRotationCommand('pi', '  /NEW  ')).toBe('new');
    expect(classifyRawSessionRotationCommand('pi', '/clone')).toBe('clone');
    expect(classifyRawSessionRotationCommand('pi', '/import /tmp/s.jsonl')).toBe('import');
    expect(classifyRawSessionRotationCommand('pi', '/import')).toBeUndefined();
    expect(classifyRawSessionRotationCommand('pi', '/resume')).toBeUndefined();
    expect(classifyRawSessionRotationCommand('pi', '/fork')).toBeUndefined();
    expect(classifyRawSessionRotationCommand('pi', '/new extra')).toBeUndefined();
    expect(classifyRawSessionRotationCommand('pi', '/clear')).toBeUndefined();
    expect(classifyRawSessionRotationCommand('antigravity', '/new')).toBe('new');
    expect(classifyRawSessionRotationCommand('antigravity', '/clear')).toBeUndefined();
    expect(classifyRawSessionRotationCommand('antigravity', '/resume')).toBeUndefined();
    expect(classifyRawSessionRotationCommand('antigravity', '/clone')).toBeUndefined();
    expect(classifyRawSessionRotationCommand('antigravity', '/import /tmp/s.jsonl')).toBeUndefined();
    expect(classifyRawSessionRotationCommand('grok', '/new')).toBeUndefined();

    // 2. Reason matching blocks local /resume, /fork, or /new from stealing a mismatched command.
    expect(rotationReasonMatchesCommandKind('pi', 'new', 'new')).toBe(true);
    expect(rotationReasonMatchesCommandKind('pi', 'new', 'resume')).toBe(false);
    expect(rotationReasonMatchesCommandKind('pi', 'new', 'fork')).toBe(false);
    expect(rotationReasonMatchesCommandKind('pi', 'import', 'new')).toBe(false);
    expect(rotationReasonMatchesCommandKind('pi', 'import', 'import')).toBe(true);
    expect(rotationReasonMatchesCommandKind('pi', 'clone', 'clone')).toBe(true);

    // 3. FIFO ordering, one-shot consumption, rollout identity guard, and generation reset.
    const tracker = new SessionRotationOriginTracker();
    const id1 = tracker.arm({
      cliId: 'pi', commandKind: 'new', turnId: 'om_b_new', armedAtMs: 10_000,
      cliSpawnGeneration: 1, previousSessionId: SID_A, previousRolloutPath: PI_FILE_A,
    });
    const id2 = tracker.arm({
      cliId: 'pi', commandKind: 'new', turnId: 'om_a_new', armedAtMs: 10_200,
      cliSpawnGeneration: 1, previousSessionId: SID_A, previousRolloutPath: PI_FILE_A,
    });
    expect(id1).toBeDefined();
    expect(id2).toBeDefined();

    // First rotation consumes FIFO head (om_b_new), not the later command.
    const first = tracker.consumeForRotation({
      cliId: 'pi', cliSpawnGeneration: 1, now: 10_500, reason: 'new',
      previousRolloutPath: PI_FILE_A, previousSessionId: SID_A,
    });
    expect(first?.turnId).toBe('om_b_new');

    // Outgoing rollout mismatch (already rotated to PI_FILE_B) fails closed.
    const wrongRollout = tracker.consumeForRotation({
      cliId: 'pi', cliSpawnGeneration: 1, now: 11_000, reason: 'new',
      previousRolloutPath: PI_FILE_B, previousSessionId: SID_B,
    });
    expect(wrongRollout).toBeUndefined();
    expect(tracker.peek()).toHaveLength(0);

    // Generation bump invalidates stale armed entries (worker respawn/recovery boundary).
    tracker.arm({ cliId: 'pi', commandKind: 'new', turnId: 'om_old_gen', armedAtMs: 20_000, cliSpawnGeneration: 1 });
    expect(tracker.consumeForRotation({ cliId: 'pi', cliSpawnGeneration: 2, now: 21_000, reason: 'new' })).toBeUndefined();

    // Saturation fails closed until reset().
    for (let i = 0; i < 9; i++) {
      tracker.arm({ cliId: 'pi', commandKind: 'new', turnId: `om_sat_${i}`, armedAtMs: 30_000 + i, cliSpawnGeneration: 3 });
    }
    expect(tracker.consumeForRotation({ cliId: 'pi', cliSpawnGeneration: 3, now: 31_000, reason: 'new' })).toBeUndefined();
    tracker.reset();
    tracker.arm({ cliId: 'pi', commandKind: 'new', turnId: 'om_after_reset', armedAtMs: 32_000, cliSpawnGeneration: 3 });
    expect(tracker.consumeForRotation({ cliId: 'pi', cliSpawnGeneration: 3, now: 32_500, reason: 'new' })?.turnId).toBe('om_after_reset');

    // resolveRotationSupersededMeta enforces post-start causality (`armedAtMs >= retiredMarkTimeMs`).
    expect(resolveRotationSupersededMeta({ turnId: 'om_old', armedAtMs: 9_000 }, 'om_a', 10_000)).toEqual({ supersededByLocal: true });
    expect(resolveRotationSupersededMeta({ turnId: 'om_new', armedAtMs: 11_000 }, 'om_a', 10_000)).toEqual({ supersededByTurnId: 'om_new' });
  });

  it('Pi bare /import and /resume after Turn A start + local terminal rotation settle Topic A as ambiguous (chat-scope & thread-scope)', async () => {
    const passthrough = resolvePassthroughCommands(APP_PI_CUSTOM, 'pi');
    expect(passthrough.has('/import')).toBe(true);
    expect(passthrough.has('/resume')).toBe(true);
    expect(classifySlash({
      cliId: 'pi', text: '/import', context: 'thread', phase: 'running',
      passthrough, coldStartPassthrough: new Set(), hasAttachments: false,
      senderIsBot: false, acceptSlashFromBots: false, cascadeCapable: false,
    })).toEqual({ kind: 'passthrough', cmd: '/import', content: '/import', delivery: 'to_session' });
    expect(classifySlash({
      cliId: 'pi', text: '/resume', context: 'thread', phase: 'running',
      passthrough, coldStartPassthrough: new Set(), hasAttachments: false,
      senderIsBot: false, acceptSlashFromBots: false, cascadeCapable: false,
    })).toEqual({ kind: 'passthrough', cmd: '/resume', content: '/resume', delivery: 'to_session' });

    const t0 = 100_000;

    for (const { label, scopeMode, cmd, turnId, cmdTurnId, settleCmdCompleted } of [
      { label: 'chat-scope bare /import', scopeMode: 'chat' as const, cmd: '/import', turnId: 'om_pi_imp_a', cmdTurnId: 'om_pi_imp_cmd', settleCmdCompleted: false },
      { label: 'chat-scope /resume', scopeMode: 'chat' as const, cmd: '/resume', turnId: 'om_pi_res_a', cmdTurnId: 'om_pi_res_cmd', settleCmdCompleted: true },
      { label: 'thread-scope bare /import', scopeMode: 'thread' as const, cmd: '/import', turnId: 'om_pi_thr_a', cmdTurnId: 'om_pi_thr_cmd', settleCmdCompleted: false },
    ]) {
      const ds = createSharedChatSession({
        larkAppId: APP_PI_CUSTOM, cliId: 'pi', scope: scopeMode,
        chatId: `oc_${turnId}`, rootMessageId: scopeMode === 'thread' ? `om_root_${turnId}` : `oc_${turnId}`,
      });
      const rootA = `om_root_${turnId}`;
      freezeTopicTurn(ds, turnId, rootA, 'ou_user_a');
      const worker = bootSession(ds, turnId, 'pi', { commitFirstTurn: false });
      worker.emit('message', { type: 'turn_input_received', turnId });

      const wh = createRotationWorkerHarness({ sessionId: ds.session.sessionId, cliId: 'pi', initialNow: t0 });
      wh.queue.mark(turnId, 'topic A question', t0);
      wh.queue.ingest([{ uuid: `u_${turnId}`, kind: 'user', text: 'topic A question', timestampMs: t0 }]);

      // Post-start non-rotating command within 30s window.
      wh.setNow(t0 + 1_000);
      freezeTopicTurn(ds, cmdTurnId, rootA, 'ou_user_a');
      await wh.handleRawInput({ type: 'raw_input', content: cmd, turnId: cmdTurnId });
      expect(wh.writtenRawCommands).toEqual([{ content: cmd, turnId: cmdTurnId }]);
      expect(wh.tracker.peek()).toHaveLength(0);

      if (settleCmdCompleted) {
        worker.emit('message', {
          type: 'turn_terminal', sessionId: ds.session.sessionId,
          turnId: cmdTurnId, status: 'completed', outputDisposition: 'nothing_to_send',
        } as WorkerToDaemon);
        await waitForCardPhase(ds, cmdTurnId, 'completed');
      }
      // Drain any startup/status POST already started before clearing the counter;
      // a deferred queued placeholder has no publication and is created by the terminal path.
      await pendingStartingCardPublication(ds, { waitForSettlement: true });
      postedReplies = [];

      // Local terminal runs `/new` at t0 + 5s -> must NOT attribute to bare `/import` or `/resume`.
      wh.setNow(t0 + 5_000);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 5_000, reason: 'new' });
      expect(wh.emittedTerminals).toHaveLength(1);
      expect(wh.emittedTerminals[0]?.mergedMeta, label).toEqual({ supersededByLocal: true });

      worker.emit('message', {
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId: wh.emittedTerminals[0]!.turnId,
        status: wh.emittedTerminals[0]!.status as any,
        errorCode: wh.emittedTerminals[0]!.errorCode,
        ...(wh.emittedTerminals[0]!.mergedMeta ?? {}),
      } as WorkerToDaemon);
      await waitForCardPhase(ds, turnId, 'ambiguous');
      const posts = postedReplies.filter(r => r.turnId === turnId);
      expect(posts, label).toHaveLength(1);
      if (scopeMode === 'chat') {
        expect(posts[0]?.target, label).toEqual({ mode: 'thread', rootMessageId: rootA });
      }
    }
  });

  it('Default config deferred /new (hookReviewInputHold & sessionInputBlocksDeliveryNow) and write-failed /new (recoveryFailureReason & adopt fence) never mask local rotation', async () => {
    const passthrough = resolvePassthroughCommands(APP_PI_DEFAULT, 'pi');
    expect(passthrough.has('/new')).toBe(true);
    const t0 = 200_000;

    // 1. Deferred at case 'raw_input' via hookReviewInputHold.
    {
      const ds = createSharedChatSession({ larkAppId: APP_PI_DEFAULT, cliId: 'pi', scope: 'chat', chatId: 'oc_def_hook' });
      freezeTopicTurn(ds, 'om_dh_a', 'om_root_dh_a', 'ou_user_a');
      const worker = bootSession(ds, 'om_dh_a', 'pi', { commitFirstTurn: false });
      worker.emit('message', { type: 'turn_input_received', turnId: 'om_dh_a' });

      const wh = createRotationWorkerHarness({ sessionId: ds.session.sessionId, cliId: 'pi', initialNow: t0, hookReviewInputHold: true });
      wh.queue.mark('om_dh_a', 'question', t0);
      wh.queue.ingest([{ uuid: 'u_dh_a', kind: 'user', text: 'question', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      freezeTopicTurn(ds, 'om_dh_new', 'om_root_dh_a', 'ou_user_a');
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_dh_new' });
      expect(wh.deferredRawInputs).toEqual([{ content: '/new', turnId: 'om_dh_new' }]);
      expect(wh.tracker.peek()).toHaveLength(0);

      wh.setNow(t0 + 5_000);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 5_000, reason: 'new' });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByLocal: true });

      postedReplies = [];
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_dh_a', status: 'ambiguous', errorCode: 'pi_session_rotated',
        ...(wh.emittedTerminals[0]!.mergedMeta ?? {}),
      } as WorkerToDaemon);
      await waitForCardPhase(ds, 'om_dh_a', 'ambiguous');
      expect(postedReplies.find(r => r.turnId === 'om_dh_a')?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_dh_a' });
    }

    // 2. Deferred inside deliverRawInput via sessionInputBlocksDeliveryNow().
    {
      const ds = createSharedChatSession({ larkAppId: APP_PI_DEFAULT, cliId: 'pi', scope: 'chat', chatId: 'oc_def_blk' });
      freezeTopicTurn(ds, 'om_db_a', 'om_root_db_a', 'ou_user_a');
      const worker = bootSession(ds, 'om_db_a', 'pi', { commitFirstTurn: false });
      worker.emit('message', { type: 'turn_input_received', turnId: 'om_db_a' });

      const wh = createRotationWorkerHarness({
        sessionId: ds.session.sessionId, cliId: 'pi', initialNow: t0,
        sessionInputBlocksDeliveryNow: () => true,
      });
      wh.queue.mark('om_db_a', 'question', t0);
      wh.queue.ingest([{ uuid: 'u_db_a', kind: 'user', text: 'question', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      freezeTopicTurn(ds, 'om_db_new', 'om_root_db_a', 'ou_user_a');
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_db_new' });
      expect(wh.deferredRawInputs).toEqual([{ content: '/new', turnId: 'om_db_new' }]);
      expect(wh.tracker.peek()).toHaveLength(0);

      wh.setNow(t0 + 5_000);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 5_000, reason: 'new' });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByLocal: true });

      postedReplies = [];
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_db_a', status: 'ambiguous', errorCode: 'pi_session_rotated',
        ...(wh.emittedTerminals[0]!.mergedMeta ?? {}),
      } as WorkerToDaemon);
      await waitForCardPhase(ds, 'om_db_a', 'ambiguous');
      expect(postedReplies.find(r => r.turnId === 'om_db_a')?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_db_a' });
    }

    // 3. Write failure with recoveryFailureReason (no turn_terminal emitted) cancels armed entry.
    {
      const ds = createSharedChatSession({ larkAppId: APP_PI_DEFAULT, cliId: 'pi', scope: 'chat', chatId: 'oc_wf_rec' });
      freezeTopicTurn(ds, 'om_wfr_a', 'om_root_wfr_a', 'ou_user_a');
      const worker = bootSession(ds, 'om_wfr_a', 'pi', { commitFirstTurn: false });
      worker.emit('message', { type: 'turn_input_received', turnId: 'om_wfr_a' });

      let armedDuringWrite = false;
      const wh = createRotationWorkerHarness({
        sessionId: ds.session.sessionId, cliId: 'pi', initialNow: t0,
        sendRawImpl: async (_tb, _cmd, onBeforeWrite) => {
          onBeforeWrite();
          armedDuringWrite = wh.tracker.peek().length === 1;
          throw new wh.FakeSubmissionWriteError('zmx journal uncertain', true, 'zmx_journal_uncertain');
        },
      });
      wh.queue.mark('om_wfr_a', 'question', t0);
      wh.queue.ingest([{ uuid: 'u_wfr_a', kind: 'user', text: 'question', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      freezeTopicTurn(ds, 'om_wfr_new', 'om_root_wfr_a', 'ou_user_a');
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_wfr_new' });
      expect(armedDuringWrite).toBe(true);
      expect(wh.tracker.peek()).toHaveLength(0);
      // Confirm recoveryFailureReason skipped emitTurnTerminal on the failed /new itself.
      expect(wh.emittedTerminals).toHaveLength(0);

      wh.setNow(t0 + 5_000);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 5_000, reason: 'new' });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByLocal: true });

      postedReplies = [];
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_wfr_a', status: 'ambiguous', errorCode: 'pi_session_rotated',
        ...(wh.emittedTerminals[0]!.mergedMeta ?? {}),
      } as WorkerToDaemon);
      await waitForCardPhase(ds, 'om_wfr_a', 'ambiguous');
      expect(postedReplies.find(r => r.turnId === 'om_wfr_a')?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_wfr_a' });
    }

    // 4. Adopt write fence change (`sent = false`, no failure terminal) cancels armed entry.
    {
      let fenceCurrent = true;
      const wh = createRotationWorkerHarness({
        sessionId: 'sess_adopt_fence', cliId: 'pi', initialNow: t0,
        adoptMode: true,
        adoptFenceCurrent: () => fenceCurrent,
        sendRawImpl: async (_tb, _cmd, onBeforeWrite) => {
          onBeforeWrite();
          fenceCurrent = false;
        },
      });
      wh.queue.mark('om_af_a', 'question', t0);
      wh.queue.ingest([{ uuid: 'u_af_a', kind: 'user', text: 'question', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_af_new' });
      expect(wh.tracker.peek()).toHaveLength(0);

      wh.setNow(t0 + 5_000);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 5_000, reason: 'new' });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByLocal: true });
    }
  });

  it('Cross-topic races (Pi /new vs Topic A bare /import, FIFO two-/new race, and Antigravity /resume + /clear) settle Topic A at original location', async () => {
    const t0 = 300_000;

    // 1. Pi cross-topic `/new` race: Topic B writes `/new`, Topic A sends bare `/import` while flushing.
    {
      const ds = createSharedChatSession({ larkAppId: APP_PI_CUSTOM, cliId: 'pi', scope: 'chat', chatId: 'oc_race_pi' });
      freezeTopicTurn(ds, 'om_rp_a', 'om_root_rp_a', 'ou_user_a');
      const worker = bootSession(ds, 'om_rp_a', 'pi', { commitFirstTurn: false });
      worker.emit('message', { type: 'turn_input_received', turnId: 'om_rp_a' });

      const wh = createRotationWorkerHarness({ sessionId: ds.session.sessionId, cliId: 'pi', initialNow: t0 });
      wh.queue.mark('om_rp_a', 'topic A work', t0);
      wh.queue.ingest([{ uuid: 'u_rp_a', kind: 'user', text: 'topic A work', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      freezeTopicTurn(ds, 'om_rp_b_new', 'om_root_rp_b', 'ou_user_b');
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_rp_b_new' });

      // While Topic B's /new is still reloading Pi, Topic A sends bare `/import` (deferred & non-rotating).
      wh.scope.isFlushing = true;
      wh.setNow(t0 + 1_100);
      freezeTopicTurn(ds, 'om_rp_a_imp', 'om_root_rp_a', 'ou_user_a');
      await wh.handleRawInput({ type: 'raw_input', content: '/import', turnId: 'om_rp_a_imp' });
      expect(wh.tracker.peek().map(e => e.turnId)).toEqual(['om_rp_b_new']);

      // Topic B's rotation lands -> must attribute to Topic B (`om_rp_b_new`), settling Topic A as ambiguous!
      wh.setNow(t0 + 1_200);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 1_200, reason: 'new' });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByTurnId: 'om_rp_b_new' });

      postedReplies = [];
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_rp_a', status: 'ambiguous', errorCode: 'pi_session_rotated',
        ...(wh.emittedTerminals[0]!.mergedMeta ?? {}),
      } as WorkerToDaemon);
      await waitForCardPhase(ds, 'om_rp_a', 'ambiguous');
      expect(postedReplies.find(r => r.turnId === 'om_rp_a')?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_rp_a' });
    }

    // 2. FIFO two-command race: Topic B writes `/new`, then Topic A writes `/new` before Rotation #1 lands.
    {
      const wh = createRotationWorkerHarness({ sessionId: 'sess_fifo_race', cliId: 'pi', initialNow: t0 });
      wh.queue.mark('om_f_a', 'topic A work', t0);
      wh.queue.ingest([{ uuid: 'u_f_a', kind: 'user', text: 'topic A work', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_f_b_new' });
      wh.setNow(t0 + 1_100);
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_f_a_new' });
      expect(wh.tracker.peek().map(e => e.turnId)).toEqual(['om_f_b_new', 'om_f_a_new']);

      // Rotation #1 belongs to Topic B's earlier write (FIFO).
      wh.setNow(t0 + 1_200);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 1_200, reason: 'new' });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByTurnId: 'om_f_b_new' });
    }

    // 3. Antigravity legacy mode: Topic A `/resume` + Topic B `/clear` never suppress Topic A failure card.
    {
      const ds = createSharedChatSession({ larkAppId: APP_AGY_LEGACY, cliId: 'antigravity', scope: 'chat', chatId: 'oc_race_agy' });
      freezeTopicTurn(ds, 'om_ra_a', 'om_root_ra_a', 'ou_user_a');
      const worker = bootSession(ds, 'om_ra_a', 'antigravity');

      const wh = createRotationWorkerHarness({ sessionId: ds.session.sessionId, cliId: 'antigravity', initialNow: t0 });
      wh.queue.mark('om_ra_a', 'topic A question', t0);
      wh.queue.ingest([{ uuid: 'u_ra_a', kind: 'user', text: 'topic A question', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      freezeTopicTurn(ds, 'om_ra_a_res', 'om_root_ra_a', 'ou_user_a');
      await wh.handleRawInput({ type: 'raw_input', content: '/resume', turnId: 'om_ra_a_res' });
      wh.setNow(t0 + 2_000);
      freezeTopicTurn(ds, 'om_ra_b_clr', 'om_root_ra_b', 'ou_user_b');
      await wh.handleRawInput({ type: 'raw_input', content: '/clear', turnId: 'om_ra_b_clr' });
      expect(wh.tracker.peek()).toHaveLength(0);

      wh.setNow(t0 + 3_000);
      wh.retireAntigravityBridgeTurn();
      expect(wh.emittedTerminals[0]?.errorCode).toBe('antigravity_conversation_retired');
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByLocal: true });

      await waitForStartupReply('om_ra_a');
      postedReplies = [];
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_ra_a', status: 'ambiguous', errorCode: 'antigravity_conversation_retired',
        ...(wh.emittedTerminals[0]!.mergedMeta ?? {}),
      } as WorkerToDaemon);
      await waitForTurnOutcome(ds, 'om_ra_a', 'interrupted');

      const posts = postedReplies.filter(r => r.turnId === 'om_ra_a' && r.msgType === 'interactive');
      expect(posts).toHaveLength(1);
      expect(posts[0]?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_ra_a' });
    }
  });

  it('Failed Pi /import <bad-path>, one-shot multi-turn consumption, idle rotation spend, and Antigravity same-conversation disarm', async () => {
    const t0 = 400_000;

    // 1. Pi `/import /nonexistent.jsonl` fails reason match against local `/new`, and idle disarm blocks even local `/import`.
    {
      const wh = createRotationWorkerHarness({ sessionId: 'sess_bad_import', cliId: 'pi', initialNow: t0 });
      wh.queue.mark('om_bi_a', 'topic A', t0);
      wh.queue.ingest([{ uuid: 'u_bi_a', kind: 'user', text: 'topic A', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      await wh.handleRawInput({ type: 'raw_input', content: '/import /nonexistent.jsonl', turnId: 'om_bi_imp' });
      expect(wh.tracker.peek()).toHaveLength(1);

      // Competing local `/new` (reason='new') must NOT be claimed by `/import`!
      wh.setNow(t0 + 2_000);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 2_000, reason: 'new' });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByLocal: true });
      expect(wh.tracker.peek()).toHaveLength(0);

      // Now arm `/import /nonexistent.jsonl` again, then simulate Pi returning to idle on SID_A (no rotation),
      // disarming via disarmUnrotated -> even a subsequent local `/import` gets supersededByLocal!
      wh.emittedTerminals.length = 0;
      wh.queue.mark('om_bi_a2', 'topic A2', t0 + 3_000);
      wh.queue.ingest([{ uuid: 'u_bi_a2', kind: 'user', text: 'topic A2', timestampMs: t0 + 3_000 }]);
      wh.setNow(t0 + 4_000);
      await wh.handleRawInput({ type: 'raw_input', content: '/import /nonexistent.jsonl', turnId: 'om_bi_imp2' });
      expect(wh.tracker.peek()).toHaveLength(1);

      // Pi returns idle while still on SID_A with older updatedAtMs (< armedAtMs).
      wh.tracker.disarmUnrotated({
        cliId: 'pi', cliSpawnGeneration: 1,
        currentSessionId: SID_A, currentRolloutPath: PI_FILE_A,
        observedRotationAtMs: t0,
      });
      expect(wh.tracker.peek()).toHaveLength(0);

      wh.setNow(t0 + 6_000);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 6_000, reason: 'import' });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByLocal: true });
    }

    // 2. Single Pi rotation retiring BOTH started Turn A and queued Turn A2 shares ONE claimed origin,
    //    then Rotation #2 (local terminal `/new` 3s later) gets supersededByLocal!
    {
      const wh = createRotationWorkerHarness({ sessionId: 'sess_multi_retire', cliId: 'pi', initialNow: t0 });
      wh.queue.mark('om_mr_a1', 'first', t0);
      wh.queue.ingest([{ uuid: 'u_mr_a1', kind: 'user', text: 'first', timestampMs: t0 }]);
      wh.queue.mark('om_mr_a2', 'queued second', t0 + 200);

      wh.setNow(t0 + 1_000);
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_mr_new' });

      // Rotation #1 retires both started om_mr_a1 and queued om_mr_a2 under om_mr_new.
      wh.setNow(t0 + 1_500);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 1_500, reason: 'new' });
      expect(wh.emittedTerminals).toEqual([
        expect.objectContaining({ turnId: 'om_mr_a1', errorCode: 'pi_session_rotated', mergedMeta: { supersededByTurnId: 'om_mr_new' } }),
        expect.objectContaining({ turnId: 'om_mr_a2', errorCode: 'pi_session_rotated', mergedMeta: { supersededByTurnId: 'om_mr_new' } }),
      ]);
      expect(wh.tracker.peek()).toHaveLength(0);

      // Rotation #2 (local terminal `/new`) on new file PI_FILE_B MUST fail closed to supersededByLocal.
      wh.emittedTerminals.length = 0;
      wh.scope.codexBridgeRolloutPath = PI_FILE_B;
      wh.queue.mark('om_mr_b1', 'next turn', t0 + 2_000);
      wh.queue.ingest([{ uuid: 'u_mr_b1', kind: 'user', text: 'next turn', timestampMs: t0 + 2_000 }]);
      wh.setNow(t0 + 4_000);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_B, { updatedAtMs: t0 + 4_000, reason: 'new' });
      expect(wh.emittedTerminals).toEqual([
        expect.objectContaining({ turnId: 'om_mr_b1', errorCode: 'pi_session_rotated', mergedMeta: { supersededByLocal: true } }),
      ]);
    }

    // 3. Idle Pi rotation in maybeFollowPiSessionRotation consumes spent `/new`.
    {
      const tracker = new SessionRotationOriginTracker();
      tracker.arm({ cliId: 'pi', commandKind: 'new', turnId: 'om_idle_new', armedAtMs: t0, cliSpawnGeneration: 1, previousSessionId: SID_A });
      const scope: Record<string, unknown> = {
        Date: { now: () => t0 + 500 },
        structuredBridgeIs: (id: string) => id === 'pi',
        piSessionStateHostFile: '/unused-state',
        readPiSessionStateFile: () => ({ sessionId: SID_B, sessionFile: PI_FILE_B, reason: 'new', updatedAtMs: t0 + 500 }),
        statSync: () => { throw new Error('enoent'); },
        decidePiSessionRotation,
        resolveFileBridgePath: () => PI_FILE_B,
        lastInitConfig: { cliId: 'pi', cliSessionId: SID_A, adoptMode: false },
        lastSpawnEffectiveAdapterSessionId: SID_A,
        lastSpawnEffectiveResume: false,
        lastSpawnPersistentReattach: false,
        piSpawnStartedAtMs: 0,
        codexBridgeQueue: { peek: () => [] },
        codexBridgeRolloutPath: undefined,
        codexBridgePendingSessionId: undefined,
        piPendingSessionFile: undefined,
        piPendingSessionAttachMode: undefined,
        piPendingSessionOffset: undefined,
        piSessionStateScratchMappings: undefined,
        piSessionPersistencePending: undefined,
        piSessionPersistenceOwners: undefined,
        sessionRotationOrigins: tracker,
        cliSpawnGeneration: 1,
        codexBridgeAttach: vi.fn(),
        codexBridgeDetachFile: vi.fn(),
        codexBridgeStartTimer: vi.fn(),
        flushPiSessionPersistencePending: vi.fn(),
        log: vi.fn(),
      };
      const follow = loadWorkerFunction<() => void>('maybeFollowPiSessionRotation', scope);
      follow();
      expect(tracker.peek()).toHaveLength(0);
    }

    // 4. Antigravity codexBridgeNotifyCliSessionId action='same': ignores stale pre-/new report, disarms on post-/new submit.
    {
      const tracker = new SessionRotationOriginTracker();
      tracker.arm({
        cliId: 'antigravity', commandKind: 'new', turnId: 'om_agy_stuck_new',
        armedAtMs: t0 + 1_000, cliSpawnGeneration: 1, previousRolloutPath: AGY_FILE_A,
      });
      const scope: Record<string, unknown> = {
        lastInitConfig: { cliId: 'antigravity' },
        cursorHcLaunch: undefined,
        structuredBridgeIs: (id: string) => id === 'antigravity',
        codexBridgeFallbackActive: () => true,
        codexBridgeUnprovenSession: undefined,
        codexBridgeRolloutPath: AGY_FILE_A,
        codexBridgePendingSessionId: undefined,
        antigravityPendingRebind: false,
        resolveFileBridgePath: () => AGY_FILE_A,
        decideAntigravityNotifyAction,
        sessionRotationOrigins: tracker,
        cliSpawnGeneration: 1,
      };
      const notify = loadWorkerFunction<(sid: string, opts?: Record<string, unknown>) => void>('codexBridgeNotifyCliSessionId', scope);
      // Stale report from a submit started BEFORE /new must NOT disarm genuine /new.
      notify(SID_A, { confirmedSubmitStartedAtMs: t0 + 500 });
      expect(tracker.peek()).toHaveLength(1);
      // Confirmed submit started AFTER /new landing in the SAME AGY_FILE_A proves /new did not rotate -> disarms!
      notify(SID_A, { confirmedSubmitStartedAtMs: t0 + 2_000 });
      expect(tracker.peek()).toHaveLength(0);
    }
  });

  it('Positive & negative controls: pre-start command still notifies; genuine same-topic Pi (/new, /clone, /import <path>) and Antigravity /new stay legitimately silent', async () => {
    const t0 = 500_000;

    // Control 1: Pre-start historical command (`armedAtMs < turnA.markTimeMs`) still settles Topic A as ambiguous.
    {
      const ds = createSharedChatSession({ larkAppId: APP_PI_DEFAULT, cliId: 'pi', scope: 'chat', chatId: 'oc_ctrl_pre' });
      freezeTopicTurn(ds, 'om_pre_cmd', 'om_root_pre', 'ou_user_a');
      freezeTopicTurn(ds, 'om_pre_a', 'om_root_pre', 'ou_user_a');
      const worker = bootSession(ds, 'om_pre_a', 'pi', { commitFirstTurn: false });
      worker.emit('message', { type: 'turn_input_received', turnId: 'om_pre_a' });

      const wh = createRotationWorkerHarness({ sessionId: ds.session.sessionId, cliId: 'pi', initialNow: t0 - 5_000 });
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_pre_cmd' });
      wh.setNow(t0);
      wh.queue.mark('om_pre_a', 'question after old /new', t0);
      wh.queue.ingest([{ uuid: 'u_pre_a', kind: 'user', text: 'question after old /new', timestampMs: t0 }]);
      wh.setNow(t0 + 5_000);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 5_000, reason: 'new' });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByLocal: true });

      postedReplies = [];
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_pre_a', status: 'ambiguous', errorCode: 'pi_session_rotated',
        ...(wh.emittedTerminals[0]!.mergedMeta ?? {}),
      } as WorkerToDaemon);
      await waitForCardPhase(ds, 'om_pre_a', 'ambiguous');
      expect(postedReplies.find(r => r.turnId === 'om_pre_a')?.target).toEqual({ mode: 'thread', rootMessageId: 'om_root_pre' });
    }

    // Control 2: Genuine same-topic Pi `/new`, `/clone`, `/import /valid/session.jsonl` stay legitimately silent.
    for (const { cmd, reason, suffix } of [
      { cmd: '/new', reason: 'new', suffix: 'new' },
      { cmd: '/clone', reason: 'clone', suffix: 'clone' },
      { cmd: '/import /valid/session.jsonl', reason: 'import', suffix: 'import' },
    ]) {
      const ds = createSharedChatSession({ larkAppId: APP_PI_CUSTOM, cliId: 'pi', scope: 'chat', chatId: `oc_gen_${suffix}` });
      const turnA = `om_gen_a_${suffix}`;
      const cmdTurn = `om_gen_cmd_${suffix}`;
      const rootA = `om_root_gen_${suffix}`;
      freezeTopicTurn(ds, turnA, rootA, 'ou_user_a');
      const worker = bootSession(ds, turnA, 'pi', { commitFirstTurn: false });
      worker.emit('message', { type: 'turn_input_received', turnId: turnA });

      const wh = createRotationWorkerHarness({ sessionId: ds.session.sessionId, cliId: 'pi', initialNow: t0 });
      wh.queue.mark(turnA, 'topic A question', t0);
      wh.queue.ingest([{ uuid: `u_${turnA}`, kind: 'user', text: 'topic A question', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      freezeTopicTurn(ds, cmdTurn, rootA, 'ou_user_a');
      await wh.handleRawInput({ type: 'raw_input', content: cmd, turnId: cmdTurn });
      expect(wh.tracker.peek()).toHaveLength(1);

      wh.setNow(t0 + 1_500);
      wh.retirePiBridgeTurnBeforeRotation(PI_FILE_A, { updatedAtMs: t0 + 1_500, reason });
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByTurnId: cmdTurn });

      // Drain startup POSTs before resetting so a slow send cannot be counted as a terminal notice.
      await pendingStartingCardPublication(ds, { waitForSettlement: true });
      postedReplies = [];
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: turnA, status: 'ambiguous', errorCode: 'pi_session_rotated',
        ...(wh.emittedTerminals[0]!.mergedMeta ?? {}),
      } as WorkerToDaemon);
      // Check silence only once this turn has actually settled.
      await waitForCardPhase(ds, turnA, 'superseded');
      expect(postedReplies.filter(r => r.turnId === turnA)).toHaveLength(0);
    }

    // Control 3: Genuine same-topic Antigravity `/new` stays legitimately silent (0 failure cards).
    {
      const ds = createSharedChatSession({ larkAppId: APP_AGY_LEGACY, cliId: 'antigravity', scope: 'chat', chatId: 'oc_gen_agy' });
      freezeTopicTurn(ds, 'om_ga_a', 'om_root_ga_a', 'ou_user_a');
      const worker = bootSession(ds, 'om_ga_a', 'antigravity');

      const wh = createRotationWorkerHarness({ sessionId: ds.session.sessionId, cliId: 'antigravity', initialNow: t0 });
      wh.queue.mark('om_ga_a', 'topic A question', t0);
      wh.queue.ingest([{ uuid: 'u_ga_a', kind: 'user', text: 'topic A question', timestampMs: t0 }]);

      wh.setNow(t0 + 1_000);
      freezeTopicTurn(ds, 'om_ga_new', 'om_root_ga_a', 'ou_user_a');
      await wh.handleRawInput({ type: 'raw_input', content: '/new', turnId: 'om_ga_new' });
      expect(wh.tracker.peek()).toHaveLength(1);

      wh.setNow(t0 + 1_500);
      wh.retireAntigravityBridgeTurn();
      expect(wh.emittedTerminals[0]?.mergedMeta).toEqual({ supersededByTurnId: 'om_ga_new' });

      await waitForStartupReply('om_ga_a');
      postedReplies = [];
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_ga_a', status: 'ambiguous', errorCode: 'antigravity_conversation_retired',
        ...(wh.emittedTerminals[0]!.mergedMeta ?? {}),
      } as WorkerToDaemon);
      await waitForTurnOutcome(ds, 'om_ga_a', 'no_output');
      expect(postedReplies.filter(r => r.turnId === 'om_ga_a')).toHaveLength(0);
    }
  });
});

describe('shared-session review regressions (S1-S5: private-reply quotes, legacy deliverySink, cross-process legacy replay, outbox topic preservation, live retry attempt)', () => {
  it('S1: different private-reply requesters quoting the SAME author cannot merge, silence, or steer each other (with same-requester control)', async () => {
    vi.spyOn(roleResolver, 'readRoleReplyPrivately').mockImplementation(
      (_appId, chatId) => chatId === 'oc_s1_priv' || chatId === 'oc_s1_codex',
    );
    const ds = createSharedChatSession({
      larkAppId: APP_UNIFIED,
      cliId: 'grok',
      scope: 'thread',
      chatId: 'oc_s1_priv',
      rootMessageId: 'om_s1_root',
    });

    // Both User A and User B quote Author Q's message (`om_quoted_q`, `ou_author_q`).
    ds.session.quoteTargetId = 'om_quoted_q';
    ds.session.quoteTargetSenderOpenId = 'ou_author_q';
    ds.session.quoteTargetSenderIsBot = false;
    beginReplyTargetTurn(ds, 'om_s1_root', 'om_s1_a', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      sourceMessageId: 'om_s1_a',
    });
    ds.session.quoteTargetId = 'om_quoted_q';
    ds.session.quoteTargetSenderOpenId = 'ou_author_q';
    ds.session.quoteTargetSenderIsBot = false;
    beginReplyTargetTurn(ds, 'om_s1_root', 'om_s1_b', new Date().toISOString(), {
      senderOpenId: 'ou_user_b',
      sourceMessageId: 'om_s1_b',
    });
    // Same-requester control: User A sends a second turn quoting the same Author Q.
    ds.session.quoteTargetId = 'om_quoted_q';
    ds.session.quoteTargetSenderOpenId = 'ou_author_q';
    ds.session.quoteTargetSenderIsBot = false;
    beginReplyTargetTurn(ds, 'om_s1_root', 'om_s1_a2', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      sourceMessageId: 'om_s1_a2',
    });

    // Both before and after 32-entry replyTargets eviction, User A and User B stay isolated.
    expect(samePrivateReplySender(ds, 'om_s1_a', 'om_s1_b')).toBe(false);
    expect(sameTurnConversation(ds, 'om_s1_a', 'om_s1_b')).toBe(false);
    expect(samePrivateReplySender(ds, 'om_s1_a', 'om_s1_a2')).toBe(true);
    expect(sameTurnConversation(ds, 'om_s1_a', 'om_s1_a2')).toBe(true);

    for (let i = 0; i < 36; i++) {
      beginReplyTargetTurn(ds, 'om_s1_root', `om_s1_evict_${i}`, new Date().toISOString(), {
        senderOpenId: 'ou_other',
        sourceMessageId: `om_s1_evict_${i}`,
      });
    }
    expect(ds.session.replyTargets?.['om_s1_a']).toBeUndefined();
    expect(ds.session.replyTargets?.['om_s1_b']).toBeUndefined();
    expect(samePrivateReplySender(ds, 'om_s1_a', 'om_s1_b')).toBe(false);
    expect(sameTurnConversation(ds, 'om_s1_a', 'om_s1_b')).toBe(false);
    expect(samePrivateReplySender(ds, 'om_s1_a', 'om_s1_a2')).toBe(true);
    expect(sameTurnConversation(ds, 'om_s1_a', 'om_s1_a2')).toBe(true);

    // Legacy context missing requesterOpenId with foreign quoteTargetId fails closed.
    const dsLegacyQuote = createSharedChatSession({
      larkAppId: APP_UNIFIED,
      cliId: 'grok',
      scope: 'thread',
      chatId: 'oc_s1_priv',
      rootMessageId: 'om_s1_legacy_root',
    });
    dsLegacyQuote.session.turnReplyContexts = {
      om_lq_a: {
        target: { mode: 'thread', rootMessageId: 'om_s1_legacy_root' },
        sourceMessageId: 'om_lq_a',
        quoteTargetId: 'om_quoted_q',
        replyTargetSenderOpenId: 'ou_author_q',
      },
      om_lq_b: {
        target: { mode: 'thread', rootMessageId: 'om_s1_legacy_root' },
        sourceMessageId: 'om_lq_b',
        quoteTargetId: 'om_quoted_q',
        replyTargetSenderOpenId: 'ou_author_q',
      },
    };
    expect(samePrivateReplySender(dsLegacyQuote, 'om_lq_a', 'om_lq_b')).toBe(false);
    expect(sameTurnConversation(dsLegacyQuote, 'om_lq_a', 'om_lq_b')).toBe(false);

    // Production daemon turn_terminal path: User B interrupting User A (both quoting Author Q)
    // must post User A's interruption card instead of silently suppressing it.
    const worker = bootSession(ds, 'om_s1_a', 'grok');
    expect(sendWorkerInput(ds, 'user B quoting author Q', 'om_s1_b')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_s1_b' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_s1_b' });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_s1_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    expect(postedReplies.some(r => r.turnId === 'om_s1_a' && r.msgType === 'interactive')).toBe(true);
    expect(postedReplies.some(r => r.turnId === 'om_s1_b')).toBe(false);

    // Codex App private-reply steer isolation when both requesters quote the same author.
    const dsCodex = createSharedChatSession({
      larkAppId: APP_CODEX_APP,
      cliId: 'codex-app',
      scope: 'thread',
      chatId: 'oc_s1_codex',
      rootMessageId: 'om_s1_codex_root',
    });
    const headUserA = {
      dispatchId: 'disp_s1_a',
      turnId: 'om_s1_ca',
      state: 'prepared' as const,
      content: 'user A quoting Q',
      deliverySink: 'lark' as const,
      codexAppSteerable: true as const,
      replyTarget: { mode: 'thread' as const, rootMessageId: 'om_s1_codex_root' },
      requesterOpenId: 'ou_user_a',
      quoteTargetId: 'om_quoted_q',
      replyTargetSenderOpenId: 'ou_author_q',
    };
    dsCodex.session.codexAppDispatchLedger = [headUserA];

    // User B quoting Author Q: downgraded to serial (`codexAppReceiveSteer`), cannot steer User A.
    const userBSteer = scopeCodexAppSteerPolicyForSession(
      dsCodex,
      { codexAppSteerable: true },
      {
        turnId: 'om_s1_cb',
        deliverySink: 'lark',
        replyTarget: { mode: 'thread', rootMessageId: 'om_s1_codex_root' },
        requesterOpenId: 'ou_user_b',
        quoteTargetId: 'om_quoted_q',
        replyTargetSenderOpenId: 'ou_author_q',
      },
    );
    expect(userBSteer).toEqual({ codexAppReceiveSteer: true });
    expect(codexAppSupersededHeadMatchesSuccessor(dsCodex, headUserA, {
      ...headUserA,
      dispatchId: 'disp_s1_b',
      turnId: 'om_s1_cb',
      requesterOpenId: 'ou_user_b',
    })).toBe(false);

    // Legacy ledger entries omitting requesterOpenId with foreign quoteTargetId also fail closed.
    const legacyForeignHead = {
      dispatchId: 'disp_s1_la',
      turnId: 'om_s1_la',
      state: 'prepared' as const,
      content: 'legacy foreign A',
      deliverySink: 'lark' as const,
      codexAppSteerable: true as const,
      replyTarget: { mode: 'thread' as const, rootMessageId: 'om_s1_codex_root' },
      quoteTargetId: 'om_quoted_q',
      replyTargetSenderOpenId: 'ou_author_q',
    };
    dsCodex.session.codexAppDispatchLedger = [legacyForeignHead];
    expect(scopeCodexAppSteerPolicyForSession(
      dsCodex,
      { codexAppSteerable: true },
      {
        turnId: 'om_s1_lb',
        deliverySink: 'lark',
        replyTarget: { mode: 'thread', rootMessageId: 'om_s1_codex_root' },
        quoteTargetId: 'om_quoted_q',
        replyTargetSenderOpenId: 'ou_author_q',
      },
    )).toEqual({ codexAppReceiveSteer: true });

    // Positive control: User A sending a follow-up quoting the same Author Q retains steer.
    dsCodex.session.codexAppDispatchLedger = [headUserA];
    const sameUserASteer = scopeCodexAppSteerPolicyForSession(
      dsCodex,
      { codexAppSteerable: true },
      {
        turnId: 'om_s1_ca2',
        deliverySink: 'lark',
        replyTarget: { mode: 'thread', rootMessageId: 'om_s1_codex_root' },
        requesterOpenId: 'ou_user_a',
        quoteTargetId: 'om_quoted_q',
        replyTargetSenderOpenId: 'ou_author_q',
      },
    );
    expect(sameUserASteer).toEqual({ codexAppSteerable: true });
    expect(codexAppSupersededHeadMatchesSuccessor(dsCodex, headUserA, {
      ...headUserA,
      dispatchId: 'disp_s1_a2',
      turnId: 'om_s1_ca2',
    })).toBe(true);
  });

  it('S2: legacy Codex App ledger omitting deliverySink still verifies Lark successor topic (with same-topic and non-Lark controls)', () => {
    const ds = createSharedChatSession({
      larkAppId: APP_CODEX_APP,
      cliId: 'codex-app',
      scope: 'chat',
      chatId: 'oc_s2_chat',
    });
    const legacyHeadA = {
      dispatchId: 'disp_s2_a',
      turnId: 'om_s2_a',
      state: 'prepared' as const,
      content: 'topic A',
      // deliverySink deliberately omitted (legacy Lark ledger row)
      codexAppSteerable: true as const,
      replyTarget: { mode: 'thread' as const, rootMessageId: 'om_s2_root_a' },
      requesterOpenId: 'ou_user_a',
    };
    const crossTopicB = {
      dispatchId: 'disp_s2_b',
      turnId: 'om_s2_b',
      state: 'accepted' as const,
      content: 'topic B',
      deliverySink: 'lark' as const,
      replyTarget: { mode: 'thread' as const, rootMessageId: 'om_s2_root_b' },
      requesterOpenId: 'ou_user_b',
    };
    const sameTopicA2 = {
      dispatchId: 'disp_s2_a2',
      turnId: 'om_s2_a2',
      state: 'accepted' as const,
      content: 'topic A follow-up',
      replyTarget: { mode: 'thread' as const, rootMessageId: 'om_s2_root_a' },
      requesterOpenId: 'ou_user_a',
    };
    const httpWaitHead = {
      dispatchId: 'disp_s2_http',
      turnId: 'om_s2_http',
      state: 'prepared' as const,
      content: 'http wait',
      deliverySink: 'http_wait' as const,
    };

    expect(codexAppSupersededHeadMatchesSuccessor(ds, legacyHeadA, crossTopicB)).toBe(false);
    expect(codexAppSupersededHeadMatchesSuccessor(ds, legacyHeadA, undefined)).toBe(false);
    // Controls: same-topic legacy successor and non-Lark sink still match.
    expect(codexAppSupersededHeadMatchesSuccessor(ds, legacyHeadA, sameTopicA2)).toBe(true);
    expect(codexAppSupersededHeadMatchesSuccessor(ds, httpWaitHead, crossTopicB)).toBe(true);
  });

  it('S3: delivered legacy reminders for A and B stay idempotent across process restart replay, while failed sends remain retryable', async () => {
    let failMode: 'none' | 'non_retryable' | 'transient' = 'none';
    const delivered: PostedReply[] = [];
    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (anchor: string, content: string, msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (failMode === 'non_retryable') {
          throw new Error('feishu invalid_param 230001');
        }
        if (failMode === 'transient') {
          throw Object.assign(new Error('network reset'), { code: 'ECONNRESET' });
        }
        const idx = delivered.length + 1;
        delivered.push({
          anchor,
          content,
          msgType,
          turnId,
          target: opts?.replyTarget ?? opts?.replyContext?.target,
        });
        return `om_s3_card_${idx}`;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    // 1. Process 1 delivers legacy interrupted cards for BOTH Turn A and Turn B.
    const ds1 = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_s3_chat' });
    freezeTopicTurn(ds1, 'om_s3_a', 'om_s3_root_a', 'ou_user_a');
    freezeTopicTurn(ds1, 'om_s3_b', 'om_s3_root_b', 'ou_user_b');
    freezeTopicTurn(ds1, 'om_s3_c', 'om_s3_root_c', 'ou_user_c');
    const worker1 = bootSession(ds1, 'om_s3_a', 'grok', { commitFirstTurn: false });
    await drainAsync();
    delivered.length = 0;

    worker1.emit('message', {
      type: 'turn_terminal',
      sessionId: ds1.session.sessionId,
      turnId: 'om_s3_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    worker1.emit('message', {
      type: 'turn_terminal',
      sessionId: ds1.session.sessionId,
      turnId: 'om_s3_b',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    expect(delivered.filter(r => r.turnId === 'om_s3_a')).toHaveLength(1);
    expect(delivered.filter(r => r.turnId === 'om_s3_b')).toHaveLength(1);
    expect(ds1.session.lastFailureCard?.turnId).toBe('om_s3_b');
    expect(ds1.session.deliveredFailureCardTurnIds).toEqual(['om_s3_a', 'om_s3_b']);

    // 2. Process 2 restores from SQLite (fresh DaemonSession, empty in-memory claims) and replays A & B.
    const persisted = sessionStore.getSession(ds1.session.sessionId)!;
    expect(persisted.deliveredFailureCardTurnIds).toEqual(['om_s3_a', 'om_s3_b']);
    sessions.delete(activeSessionKey(ds1));
    const ds2 = {
      larkAppId: APP_LEGACY,
      session: structuredClone(persisted),
      worker: null,
      workerGeneration: 2,
      chatId: persisted.chatId,
      chatType: 'group',
      scope: 'chat',
      workerPort: null,
      workerToken: null,
      hasHistory: true,
      lastScreenStatus: 'idle',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
      currentTurnId: 'om_s3_c',
      acceptedInputTurns: new Map(),
      settledInputTurns: new Map(),
    } as unknown as DaemonSession;
    sessions.set(activeSessionKey(ds2), ds2);
    const { controller: ctrlA, context: ctxA } = makeHistoricalController(ds2, 'om_s3_a');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(ctrlA as any);
    const worker2 = bootSession(ds2, 'om_s3_c', 'grok', { commitFirstTurn: false });
    await drainAsync();
    delivered.length = 0;

    // Replay Turn A (historical + live) and Turn B (live) in the new process: zero duplicates.
    worker2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_s3_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
      sessionContract: ctxA,
    } as any);
    worker2.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds2.session.sessionId,
      turnId: 'om_s3_a',
      successorIsLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    worker2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_s3_b',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    expect(delivered.filter(r => r.turnId === 'om_s3_a')).toHaveLength(0);
    expect(delivered.filter(r => r.turnId === 'om_s3_b')).toHaveLength(0);

    // 3. Control: non-retryable delivery failure releases claim and remains retryable.
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(undefined);
    freezeTopicTurn(ds2, 'om_s3_fail_retry', 'om_s3_root_retry', 'ou_user_r');
    failMode = 'non_retryable';
    worker2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_s3_fail_retry',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    expect(delivered.filter(r => r.turnId === 'om_s3_fail_retry')).toHaveLength(0);
    expect(ds2.session.deliveredFailureCardTurnIds).not.toContain('om_s3_fail_retry');

    failMode = 'none';
    worker2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_s3_fail_retry',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    expect(delivered.filter(r => r.turnId === 'om_s3_fail_retry')).toHaveLength(1);
    expect(ds2.session.deliveredFailureCardTurnIds).toContain('om_s3_fail_retry');

    // 4. Control: transient failure queues in turnNotices (blocks duplicate while pending),
    //    then outbox retry delivers once and persists durability against future replay.
    freezeTopicTurn(ds2, 'om_s3_outbox', 'om_s3_root_outbox', 'ou_user_o');
    failMode = 'transient';
    worker2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_s3_outbox',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();
    expect(delivered.filter(r => r.turnId === 'om_s3_outbox')).toHaveLength(0);
    expect(ds2.session.turnNotices?.some(n => n.turnId === 'om_s3_outbox' && n.delivery.state === 'pending')).toBe(true);

    // While pending in outbox, another replay must NOT post a duplicate send.
    failMode = 'none';
    worker2.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds2.session.sessionId,
      turnId: 'om_s3_outbox',
      successorIsLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'thinking_superseded' }>);
    await drainAsync();
    expect(delivered.filter(r => r.turnId === 'om_s3_outbox')).toHaveLength(0);

    // Force due and resume outbox: delivers once and records in deliveredFailureCardTurnIds.
    const pendingNotice = ds2.session.turnNotices!.find(n => n.turnId === 'om_s3_outbox')!;
    pendingNotice.delivery.nextAttemptAt = Date.now() - 1_000;
    sessionStore.updateSession(ds2.session);
    resumeTurnNotices(ds2);
    await drainAsync(20);
    expect(delivered.filter(r => r.turnId === 'om_s3_outbox')).toHaveLength(1);
    expect(delivered.find(r => r.turnId === 'om_s3_outbox')?.target).toEqual({
      mode: 'thread',
      rootMessageId: 'om_s3_root_outbox',
    });
    expect(sessionStore.getSession(ds2.session.sessionId)?.deliveredFailureCardTurnIds).toContain('om_s3_outbox');
  });

  it('S4: outbox retry after 32-entry replyTargets eviction (and even turnReplyContexts pruning) preserves original topic instead of chat top-level', async () => {
    let shouldFailFirst = false;
    const outboxReplies: PostedReply[] = [];
    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (anchor: string, content: string, msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (shouldFailFirst) {
          shouldFailFirst = false;
          throw Object.assign(new Error('network reset'), { code: 'ECONNRESET' });
        }
        const idx = outboxReplies.length + 1;
        outboxReplies.push({
          anchor,
          content,
          msgType,
          turnId,
          target: opts?.replyTarget ?? opts?.replyContext?.target,
        });
        return `om_s4_retry_${idx}`;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_s4_chat' });
    freezeTopicTurn(ds, 'om_s4_a', 'om_s4_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_s4_a', 'grok', { commitFirstTurn: false });
    await drainAsync();
    outboxReplies.length = 0;

    // Evict om_s4_a from the 32-entry replyTargets short index before the failure notice fires.
    for (let i = 0; i < 36; i++) {
      freezeTopicTurn(ds, `om_s4_fill_${i}`, 'om_s4_root_b', 'ou_user_b');
    }
    expect(ds.session.replyTargets?.['om_s4_a']).toBeUndefined();
    expect(ds.session.turnReplyContexts?.['om_s4_a']?.target).toEqual({
      mode: 'thread',
      rootMessageId: 'om_s4_root_a',
    });

    // First send fails transiently -> enqueued in turnNotices with frozen replyTarget.
    shouldFailFirst = true;
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_s4_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await drainAsync();

    const queued = ds.session.turnNotices?.find(n => n.kind === 'turn_failure' && n.turnId === 'om_s4_a');
    expect(queued?.delivery.state).toBe('pending');
    expect(queued?.replyTarget).toEqual({ mode: 'thread', rootMessageId: 'om_s4_root_a' });

    // Even if turnReplyContexts is ALSO pruned before retry fires, record.replyTarget keeps Topic A.
    delete ds.session.turnReplyContexts?.['om_s4_a'];
    queued!.delivery.nextAttemptAt = Date.now() - 1_000;
    sessionStore.updateSession(ds.session);
    resumeTurnNotices(ds);
    await drainAsync(20);

    const retryA = outboxReplies.find(r => r.turnId === 'om_s4_a');
    expect(retryA).toBeDefined();
    expect(retryA?.target).toEqual({ mode: 'thread', rootMessageId: 'om_s4_root_a' });

    // Pre-fix legacy persisted outbox record (omitting record.replyTarget) after replyTargets
    // eviction still recovers Topic A from turnReplyContexts on retry.
    freezeTopicTurn(ds, 'om_s4_legacy', 'om_s4_root_legacy', 'ou_user_a');
    for (let i = 0; i < 36; i++) {
      freezeTopicTurn(ds, `om_s4_fill2_${i}`, 'om_s4_root_b', 'ou_user_b');
    }
    expect(ds.session.replyTargets?.['om_s4_legacy']).toBeUndefined();
    ds.session.turnNotices = [{
      kind: 'turn_failure',
      turnId: 'om_s4_legacy',
      msgType: 'interactive',
      content: '{"legacy":"card"}',
      createdAt: Date.now() - 5_000,
      delivery: { state: 'pending', attempts: 1, uuid: 'uuid_s4_legacy', nextAttemptAt: Date.now() - 1_000 },
    }];
    sessionStore.updateSession(ds.session);
    resumeTurnNotices(ds);
    await drainAsync(20);

    const retryLegacy = outboxReplies.find(r => r.turnId === 'om_s4_legacy');
    expect(retryLegacy).toBeDefined();
    expect(retryLegacy?.target).toEqual({ mode: 'thread', rootMessageId: 'om_s4_root_legacy' });
  });

  it('S5: accepted new dispatchAttempt for the SAME turnId prevents stale failure records from misclassifying a live same-topic follow-up as interrupted (with negative controls)', async () => {
    const ds = createSharedChatSession({ larkAppId: APP_UNIFIED, cliId: 'grok', scope: 'chat', chatId: 'oc_s5_chat' });
    freezeTopicTurn(ds, 'om_s5_a', 'om_s5_root_a', 'ou_user_a');
    freezeTopicTurn(ds, 'om_s5_b', 'om_s5_root_a', 'ou_user_a');
    const worker = bootSession(ds, 'om_s5_a', 'grok', { commitFirstTurn: false });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_s5_a' });

    // Initial attemptless run AND attempt 1 of om_s5_b both fail through real daemon IPC,
    // leaving stale lastFailedTurn, settledInputTurns['om_s5_b\0'], settledInputTurns['om_s5_b\01'],
    // and failed cards for BOTH (om_s5_b, undefined) and (om_s5_b, 1).
    expect(sendWorkerInput(ds, 'same-topic B initial attempt', 'om_s5_b')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_s5_b' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_s5_b' });
    await waitForCardPhase(ds, 'om_s5_b', 'working');
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_s5_b',
      status: 'failed',
      errorCode: 'grok_turn_failed',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await waitForCardPhase(ds, 'om_s5_b', 'failed');

    expect(sendWorkerInput(ds, 'same-topic B attempt 1', 'om_s5_b', { dispatchAttempt: 1 })).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_s5_b', dispatchAttempt: 1 });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_s5_b', dispatchAttempt: 1 });
    await waitForCardPhase(ds, 'om_s5_b', 'working', 1);
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_s5_b',
      dispatchAttempt: 1,
      status: 'failed',
      errorCode: 'grok_turn_failed',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await waitForCardPhase(ds, 'om_s5_b', 'failed', 1);
    expect(new TurnReplyCardStore(dataDir).read(replyCardKey(ds, 'om_s5_b'))?.phase).toBe('failed');
    // Production daemon's onTurnTerminal records lastFailedTurn and intentionally keeps it across
    // subsequent turn injections until another turn fails.
    ds.session.lastFailedTurn = {
      turnId: 'om_s5_b',
      userPrompt: 'same-topic B attempt 1',
      cliInput: 'same-topic B attempt 1',
      failedAt: new Date().toISOString(),
      status: 'failed',
      errorCode: 'grok_turn_failed',
      retryCount: 1,
    };
    sessionStore.updateSession(ds.session);
    expect(ds.settledInputTurns?.has('om_s5_b\u00001')).toBe(true);

    // Attempt 2 of the SAME turnId `om_s5_b` is now accepted and live!
    expect(sendWorkerInput(ds, 'same-topic B attempt 2', 'om_s5_b', { dispatchAttempt: 2 })).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_s5_b', dispatchAttempt: 2 });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_s5_b', dispatchAttempt: 2 });
    await waitForCardPhase(ds, 'om_s5_b', 'working', 2);

    // All three lookup modes see live attempt 2 as a valid same-topic follow-up.
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_s5_a')).toBe(true);
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_s5_a', {
      successorTurnId: 'om_s5_b',
      successorDispatchAttempt: 2,
    })).toBe(true);
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_s5_a', {
      successorTurnId: 'om_s5_b',
    })).toBe(true);

    // Negative control 1: explicitly naming the settled failed attempt 1 still evaluates as failed.
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_s5_a', {
      successorTurnId: 'om_s5_b',
      successorDispatchAttempt: 1,
    })).toBe(false);

    // Production daemon turn_terminal for om_s5_a while attempt 2 is live: stays silent (`superseded`).
    postedReplies = [];
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_s5_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await waitForCardPhase(ds, 'om_s5_a', 'superseded');
    expect(postedReplies.filter(r => r.turnId === 'om_s5_a')).toHaveLength(0);

    // Negative control 2: once attempt 2 ITSELF also fails (no live attempt remains),
    // a new Topic A turn (`om_s5_a2`) MUST be settled as ambiguous (not silently suppressed).
    freezeTopicTurn(ds, 'om_s5_a2', 'om_s5_root_a', 'ou_user_a');
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_s5_a2' });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_s5_b',
      dispatchAttempt: 2,
      status: 'failed',
      errorCode: 'grok_turn_failed',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await waitForCardPhase(ds, 'om_s5_b', 'failed', 2);

    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_s5_a2')).toBe(false);
    postedReplies = [];
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_s5_a2',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await waitForCardPhase(ds, 'om_s5_a2', 'ambiguous');
    expect(postedReplies.find(r => r.turnId === 'om_s5_a2')?.target).toEqual({
      mode: 'thread',
      rootMessageId: 'om_s5_root_a',
    });
  });
});

describe('crash-safe pre-send WAL & restart idempotency for legacy interruption reminders (Round 2)', () => {
  const FEISHU_DEDUPE_TTL_MS = 60 * 60 * 1000;

  class SyntheticFeishuDedupeServer {
    private readonly dedupe = new Map<string, { messageId: string; atMs: number }>();
    public readonly delivered: Array<{
      messageId: string;
      uuid?: string;
      turnId?: string;
      target?: FrozenSessionReplyTarget;
      replyContext?: any;
      atMs: number;
    }> = [];
    public readonly attempts: Array<{
      uuid?: string;
      turnId?: string;
      target?: FrozenSessionReplyTarget;
      replyContext?: any;
      atMs: number;
    }> = [];

    post(nowMs: number, req: { uuid?: string; turnId?: string; target?: FrozenSessionReplyTarget; replyContext?: any }): string {
      this.attempts.push({ ...req, atMs: nowMs });
      if (req.uuid) {
        const existing = this.dedupe.get(req.uuid);
        if (existing && nowMs - existing.atMs < FEISHU_DEDUPE_TTL_MS) {
          return existing.messageId;
        }
      }
      const messageId = `om_feishu_wal_${this.delivered.length + 1}`;
      this.delivered.push({ messageId, ...req, atMs: nowMs });
      if (req.uuid) {
        this.dedupe.set(req.uuid, { messageId, atMs: nowMs });
      }
      return messageId;
    }
  }

  function snapshotSqlite(appId: string, tag: string): string {
    const base = join(dataDir, 'session-stores', appId, 'sessions.db');
    const dst = join(dataDir, `sessions-wal-${tag}.db`);
    copyFileSync(base, dst);
    if (existsSync(`${base}-wal`)) copyFileSync(`${base}-wal`, `${dst}-wal`);
    if (existsSync(`${base}-shm`)) copyFileSync(`${base}-shm`, `${dst}-shm`);
    return dst;
  }

  function restoreSqliteSnapshot(appId: string, snapBase: string): void {
    const base = join(dataDir, 'session-stores', appId, 'sessions.db');
    copyFileSync(snapBase, base);
    if (existsSync(`${snapBase}-wal`)) copyFileSync(`${snapBase}-wal`, `${base}-wal`);
    else rmSync(`${base}-wal`, { force: true });
    if (existsSync(`${snapBase}-shm`)) copyFileSync(`${snapBase}-shm`, `${base}-shm`);
    else rmSync(`${base}-shm`, { force: true });
    sessionStore.init(appId);
  }

  function restoreDaemonSession(dsPrev: DaemonSession, persisted: ReturnType<typeof sessionStore.getSession>): DaemonSession {
    sessions.delete(activeSessionKey(dsPrev));
    const dsNext = {
      larkAppId: dsPrev.larkAppId,
      session: structuredClone(persisted!),
      worker: null,
      workerGeneration: (dsPrev.workerGeneration ?? 1) + 1,
      chatId: persisted!.chatId,
      chatType: 'group',
      scope: dsPrev.scope,
      workerPort: null,
      workerToken: null,
      hasHistory: true,
      lastScreenStatus: 'idle',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
      acceptedInputTurns: new Map(),
      settledInputTurns: new Map(),
    } as unknown as DaemonSession;
    dsNext.session.status = 'active';
    sessions.set(activeSessionKey(dsNext), dsNext);
    return dsNext;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('R1: direct send lands on Feishu but receipt persistence fails -> Process 2 historical replay (inside 55m and past 56m + compaction) never posts a duplicate card', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T08:00:00.000Z'));
    sessionStore.init(APP_LEGACY);

    const server = new SyntheticFeishuDedupeServer();
    let armed = false;
    let preReceiptSnap = '';

    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (!armed || turnId !== 'om_wal_r1_a') return 'om_non_target';
        const msgId = server.post(Date.now(), {
          uuid: opts?.uuid,
          turnId,
          target: opts?.replyTarget,
          replyContext: opts?.replyContext,
        });
        // Capture exact SQLite state right as Feishu returns HTTP 200 (before receipt write lands).
        if (!preReceiptSnap) preReceiptSnap = snapshotSqlite(APP_LEGACY, 'r1');
        return msgId;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const ds1 = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_wal_r1' });
    freezeTopicTurn(ds1, 'om_wal_r1_a', 'om_wal_r1_root_a', 'ou_user_a');
    const w1 = bootSession(ds1, 'om_wal_r1_a', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);
    armed = true;

    w1.emit('message', {
      type: 'turn_terminal',
      sessionId: ds1.session.sessionId,
      turnId: 'om_wal_r1_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);

    expect(server.delivered).toHaveLength(1);
    const firstUuid = server.delivered[0]!.uuid;
    expect(firstUuid).toMatch(/^sf_[0-9a-f]{32}$/);

    // Verify pre-send WAL was already durably persisted BEFORE HTTP 200 returned!
    restoreSqliteSnapshot(APP_LEGACY, preReceiptSnap);
    const preReceiptRow = sessionStore.getSession(ds1.session.sessionId)!;
    expect(preReceiptRow.deliveredFailureCardTurnIds).toBeUndefined();
    expect(preReceiptRow.turnNotices).toHaveLength(1);
    expect(preReceiptRow.turnNotices![0]).toMatchObject({
      kind: 'turn_failure',
      turnId: 'om_wal_r1_a',
      replyTarget: { mode: 'thread', rootMessageId: 'om_wal_r1_root_a' },
      delivery: { state: 'pending', uuid: firstUuid },
    });
    expect(preReceiptRow.turnNotices![0]!.delivery.uncertainSince).toEqual(expect.any(Number));

    // Sub-case A: Process 2 restarts 2 minutes later (inside Feishu's 55m dedupe window).
    // Worker boot automatically resumes turnNotices, reconciling with the SAME UUID -> Feishu dedupes (still 1 card!),
    // and historical replay must NOT spawn any additional send!
    ds1.session.status = 'closed' as any;
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const ds2 = restoreDaemonSession(ds1, preReceiptRow);
    const { controller: ctrl2, context: ctx2 } = makeHistoricalController(ds2, 'om_wal_r1_a');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(ctrl2 as any);
    const w2 = bootSession(ds2, 'om_wal_r1_b', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(server.delivered).toHaveLength(1);
    expect(server.attempts).toHaveLength(2);
    expect(server.attempts[1]!.uuid).toBe(firstUuid);
    expect(server.attempts[1]!.target).toEqual({ mode: 'thread', rootMessageId: 'om_wal_r1_root_a' });
    expect(sessionStore.getSession(ds2.session.sessionId)?.deliveredFailureCardTurnIds).toContain('om_wal_r1_a');

    w2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_wal_r1_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
      sessionContract: ctx2,
    } as any);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.delivered).toHaveLength(1);
    expect(server.attempts).toHaveLength(2);

    // Sub-case B: Process 3 restores from the exact same pre-receipt crash snapshot AFTER 56 minutes (> 55m window).
    // Outbox must abandon WITHOUT calling Feishu, record uncertainFailureCardTurnIds, and historical replay
    // (even after 12 later notices compact turnNotices) must NEVER post a 2nd card!
    ds2.session.status = 'closed' as any;
    await vi.advanceTimersByTimeAsync(55 * 60_000); // total elapsed since t0 = 57m > 55m
    restoreSqliteSnapshot(APP_LEGACY, preReceiptSnap);
    const ds3 = restoreDaemonSession(ds2, sessionStore.getSession(ds1.session.sessionId)!);
    const { controller: ctrl3, context: ctx3 } = makeHistoricalController(ds3, 'om_wal_r1_a');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(ctrl3 as any);
    const w3 = bootSession(ds3, 'om_wal_r1_c', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);

    const attemptsBeforeP3 = server.attempts.length;
    resumeTurnNotices(ds3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.attempts).toHaveLength(attemptsBeforeP3); // zero sends past 55m!
    expect(server.delivered).toHaveLength(1);
    const afterAbandon = sessionStore.getSession(ds3.session.sessionId)!;
    expect(afterAbandon.uncertainFailureCardTurnIds).toContain('om_wal_r1_a');
    expect(afterAbandon.turnNotices?.[0]?.delivery.state).toBe('abandoned');

    // Even after turnNotices is cleared/compacted by later notices, uncertainFailureCardTurnIds blocks replay!
    ds3.session.turnNotices = [];
    sessionStore.updateSession(ds3.session);
    w3.emit('message', {
      type: 'turn_terminal',
      sessionId: ds3.session.sessionId,
      turnId: 'om_wal_r1_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
      sessionContract: ctx3,
    } as any);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.attempts).toHaveLength(attemptsBeforeP3);
    expect(server.delivered).toHaveLength(1);
  });

  it('R2: attempt 1 definitely never landed (ENOTFOUND), attempt 2 lands on Feishu but receipt persist fails -> Process 2 at +56m refuses to re-send (with 90m pure-DNS control)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T09:00:00.000Z'));
    sessionStore.init(APP_LEGACY);

    const server = new SyntheticFeishuDedupeServer();
    let attemptCount = 0;
    let preReceiptSnap = '';
    let armed = false;

    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (!armed || turnId !== 'om_wal_r2_a') return 'om_non_target';
        attemptCount += 1;
        if (attemptCount === 1) {
          throw Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' });
        }
        const msgId = server.post(Date.now(), {
          uuid: opts?.uuid,
          turnId,
          target: opts?.replyTarget,
          replyContext: opts?.replyContext,
        });
        if (attemptCount === 2) preReceiptSnap = snapshotSqlite(APP_LEGACY, 'r2');
        return msgId;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const ds1 = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_wal_r2' });
    freezeTopicTurn(ds1, 'om_wal_r2_a', 'om_wal_r2_root_a', 'ou_user_a');
    const w1 = bootSession(ds1, 'om_wal_r2_a', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);
    armed = true;

    // Attempt 1 (t=0): definite DNS failure -> never landed -> uncertainSince MUST be cleared!
    w1.emit('message', {
      type: 'turn_terminal',
      sessionId: ds1.session.sessionId,
      turnId: 'om_wal_r2_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(0);
    expect(attemptCount).toBe(1);
    expect(server.delivered).toHaveLength(0);
    const afterDnsRow = sessionStore.getSession(ds1.session.sessionId)!;
    expect(afterDnsRow.turnNotices?.[0]?.delivery.state).toBe('pending');
    expect(afterDnsRow.turnNotices?.[0]?.delivery.uncertainSince).toBeUndefined();

    // Attempt 2 (t=+31s): pre-send WAL writes uncertainSince BEFORE dialing Feishu -> Feishu delivers ->
    // Process 1 crashes before receipt write lands.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(attemptCount).toBe(2);
    expect(server.delivered).toHaveLength(1);
    expect(preReceiptSnap).toBeTruthy();

    ds1.session.status = 'closed' as any;
    sessions.delete(activeSessionKey(ds1));

    // Advance 61 minutes (exceeds both 55m dedupe safety margin and Feishu's 60m UUID cache!).
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    restoreSqliteSnapshot(APP_LEGACY, preReceiptSnap);
    const preReceiptRow = sessionStore.getSession(ds1.session.sessionId)!;
    expect(preReceiptRow.turnNotices?.[0]?.delivery.uncertainSince).toEqual(expect.any(Number));

    const ds2 = restoreDaemonSession(ds1, preReceiptRow);
    const { controller: ctrl2, context: ctx2 } = makeHistoricalController(ds2, 'om_wal_r2_a');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(ctrl2 as any);
    const w2 = bootSession(ds2, 'om_wal_r2_b', 'grok', { commitFirstTurn: false });
    resumeTurnNotices(ds2);
    await vi.advanceTimersByTimeAsync(60_000);

    // Zero additional HTTP sends; Feishu delivered count stays 1!
    expect(server.attempts).toHaveLength(1);
    expect(server.delivered).toHaveLength(1);
    expect(sessionStore.getSession(ds2.session.sessionId)?.uncertainFailureCardTurnIds).toContain('om_wal_r2_a');

    // Historical replay after abandonment also stays silent (no 2nd card).
    w2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_wal_r2_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
      sessionContract: ctx2,
    } as any);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.attempts).toHaveLength(1);
    expect(server.delivered).toHaveLength(1);

    // Control: pure definite never-landed DNS outage lasting 90 minutes MUST NOT be swallowed!
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(undefined);
    const dnsOutageStart = Date.now();
    const dnsOutageUntil = dnsOutageStart + 90 * 60_000;
    const dnsServer = new SyntheticFeishuDedupeServer();
    let dnsArmed = false;
    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (!dnsArmed || turnId !== 'om_wal_dns90') return 'om_non_target';
        if (Date.now() < dnsOutageUntil) {
          throw Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' });
        }
        return dnsServer.post(Date.now(), { uuid: opts?.uuid, turnId, target: opts?.replyTarget, replyContext: opts?.replyContext });
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const dsDns = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_wal_dns90' });
    freezeTopicTurn(dsDns, 'om_wal_dns90', 'om_wal_dns90_root', 'ou_user_a');
    const wDns = bootSession(dsDns, 'om_wal_dns90', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);
    dnsArmed = true;

    wDns.emit('message', {
      type: 'turn_terminal',
      sessionId: dsDns.session.sessionId,
      turnId: 'om_wal_dns90',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(0);
    expect(dnsServer.delivered).toHaveLength(0);

    // Step past 90-minute DNS outage: safe retries continue past 55m and deliver once DNS recovers!
    for (let m = 0; m < 105; m++) {
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(dnsServer.delivered).toHaveLength(1);
    expect(dnsServer.delivered[0]?.target).toEqual({ mode: 'thread', rootMessageId: 'om_wal_dns90_root' });
    expect(sessionStore.getSession(dsDns.session.sessionId)?.deliveredFailureCardTurnIds).toContain('om_wal_dns90');
  });

  it('R3: privateReply outbox retry preserves frozen original recipient (without quoted author) after index pruning, and explicit non-retryable rejection cleans WAL cleanly', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T10:00:00.000Z'));
    vi.spyOn(roleResolver, 'readRoleReplyPrivately').mockImplementation((_app, chatId) => chatId === 'oc_wal_r3_priv');

    const server = new SyntheticFeishuDedupeServer();
    let mode: 'none' | 'dns' | 'audit400' = 'none';
    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (turnId !== 'om_wal_r3_a' && turnId !== 'om_wal_r3_audit') return 'om_non_target';
        if (mode === 'dns') {
          mode = 'none';
          throw Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' });
        }
        if (mode === 'audit400') {
          throw Object.assign(new Error('Request failed with status code 400'), {
            response: { status: 400, data: { code: 230028, msg: 'content audit' } },
          });
        }
        return server.post(Date.now(), { uuid: opts?.uuid, turnId, target: opts?.replyTarget, replyContext: opts?.replyContext });
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const ds = createSharedChatSession({
      larkAppId: APP_LEGACY,
      cliId: 'grok',
      scope: 'thread',
      chatId: 'oc_wal_r3_priv',
      rootMessageId: 'om_wal_r3_root',
    });
    // User A quotes Author Q -> frozen replyContext MUST keep requesterOpenId='ou_user_a' and strip Author Q.
    ds.session.quoteTargetId = 'om_quoted_q';
    ds.session.quoteTargetSenderOpenId = 'ou_author_q';
    ds.session.quoteTargetSenderIsBot = false;
    beginReplyTargetTurn(ds, 'om_wal_r3_root', 'om_wal_r3_a', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      sourceMessageId: 'om_wal_r3_a',
    });
    sessionStore.updateSession(ds.session);
    const w = bootSession(ds, 'om_wal_r3_a', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);

    mode = 'dns';
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_wal_r3_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(0);
    expect(server.delivered).toHaveLength(0);

    // Prune both replyTargets and turnReplyContexts completely before outbox retry fires!
    delete ds.session.replyTargets?.['om_wal_r3_a'];
    delete ds.session.turnReplyContexts?.['om_wal_r3_a'];
    sessionStore.updateSession(ds.session);

    await vi.advanceTimersByTimeAsync(31_000);
    expect(server.delivered).toHaveLength(1);
    expect(server.delivered[0]?.target).toEqual({ mode: 'thread', rootMessageId: 'om_wal_r3_root' });
    expect(server.delivered[0]?.replyContext?.requesterOpenId).toBe('ou_user_a');
    expect(server.delivered[0]?.replyContext?.replyTargetSenderOpenId).toBeUndefined();

    // Control: explicit non-retryable Feishu 400 content audit cleans pre-send WAL, does NOT spin-retry,
    // does NOT poison uncertainFailureCardTurnIds, and allows a later clean retry!
    freezeTopicTurn(ds, 'om_wal_r3_audit', 'om_wal_r3_root', 'ou_user_a');
    mode = 'audit400';
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_wal_r3_audit',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const auditRow = sessionStore.getSession(ds.session.sessionId)!;
    expect(auditRow.turnNotices?.some(n => n.turnId === 'om_wal_r3_audit')).toBe(false);
    expect(auditRow.uncertainFailureCardTurnIds ?? []).not.toContain('om_wal_r3_audit');
    expect(server.delivered.filter(d => d.turnId === 'om_wal_r3_audit')).toHaveLength(0);

    // Once rejection clears, an explicit retry succeeds cleanly.
    mode = 'none';
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_wal_r3_audit',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.delivered.filter(d => d.turnId === 'om_wal_r3_audit')).toHaveLength(1);
  });

  it('R4: RecoveryNoticeOutbox respects requirePreSendPersist (WAL aborts on persist error; ordinary best-effort still delivers once)', async () => {
    let now = Date.parse('2026-12-27T11:00:00.000Z');
    let timerSeq = 0;
    const timers = new Map<number, { at: number; run: () => void }>();
    const advance = async (ms: number) => {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      now = until;
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    const records: TurnNoticeRecord[] = [{
      kind: 'turn_failure',
      turnId: 'om_wal_r4',
      msgType: 'interactive',
      content: '{"card":"r4"}',
      createdAt: now,
      delivery: { state: 'pending', attempts: 1, uuid: 'sf_r4_uuid', nextAttemptAt: now },
    }];
    let failPersist = true;
    const sent: string[] = [];
    const walOutbox = new RecoveryNoticeOutbox<number, TurnNoticeRecord>({
      schedule: (delayMs, run) => {
        const id = ++timerSeq;
        timers.set(id, { at: now + delayMs, run });
        return id;
      },
      cancel: id => { timers.delete(id); },
      now: () => now,
      requirePreSendPersist: true,
    });
    const host: RecoveryNoticeHost<TurnNoticeRecord> = {
      key: 'sid_r4',
      list: () => records,
      update: (uuid, mutate) => {
        if (failPersist) throw new Error('SQLITE_BUSY: pre-send WAL failed');
        const rec = records.find(r => r.delivery.uuid === uuid);
        if (!rec) return undefined;
        mutate(rec);
        return rec;
      },
      send: async rec => {
        sent.push(rec.delivery.uuid);
        return 'om_r4_delivered';
      },
      canDeliver: () => true,
    };

    // With requirePreSendPersist=true (turnNoticeOutbox): pre-send persist fails -> MUST NOT call host.send()!
    await walOutbox.deliver(host, 'sf_r4_uuid');
    expect(sent).toHaveLength(0);
    expect(records[0]!.delivery.state).toBe('pending');
    expect(records[0]!.delivery.uncertainSince).toBeUndefined();

    // Persistence recovers -> scheduled retry delivers cleanly once!
    failPersist = false;
    await advance(120_000);
    expect(sent).toEqual(['sf_r4_uuid']);
    expect(records[0]!.delivery.state).toBe('delivered');
    expect(records[0]!.delivery.messageId).toBe('om_r4_delivered');
    expect(records[0]!.delivery.uncertainSince).toBeUndefined();

    // Control with requirePreSendPersist=false (ordinaryRecoveryNoticeOutbox): storage failure
    // still delivers from memory ONCE without re-dialing Feishu during follow-up receipt retries.
    const ordinaryRecords: TurnNoticeRecord[] = [{
      kind: 'turn_failure',
      turnId: 'om_ord_r4',
      msgType: 'interactive',
      content: '{"card":"ord"}',
      createdAt: now,
      delivery: { state: 'pending', attempts: 0, uuid: 'ord_r4_uuid', nextAttemptAt: now },
    }];
    let ordinarySent = 0;
    const ordinaryOutbox = new RecoveryNoticeOutbox<number, TurnNoticeRecord>({
      schedule: (delayMs, run) => {
        const id = ++timerSeq;
        timers.set(id, { at: now + delayMs, run });
        return id;
      },
      cancel: id => { timers.delete(id); },
      now: () => now,
    });
    const ordinaryHost: RecoveryNoticeHost<TurnNoticeRecord> = {
      key: 'sid_ord_r4',
      list: () => ordinaryRecords,
      update: () => { throw new Error('disk full on opt-off'); },
      send: async () => {
        ordinarySent += 1;
        return 'om_ord_delivered';
      },
      canDeliver: () => true,
    };
    await ordinaryOutbox.deliver(ordinaryHost, 'ord_r4_uuid');
    await advance(5 * 60_000);
    expect(ordinarySent).toBe(1);
    ordinaryOutbox.disposeHost('sid_ord_r4');
  });

  it('P2A: post-send receipt save failure schedules online receipt settlement without re-calling host.send (outbox & direct deferDeliveredReceipt)', async () => {
    let now = Date.parse('2026-12-27T12:00:00.000Z');
    let timerSeq = 0;
    const timers = new Map<number, { at: number; run: () => void }>();
    const advance = async (ms: number) => {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      now = until;
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    const records: TurnNoticeRecord[] = [{
      kind: 'turn_failure',
      turnId: 'om_p2a_turn',
      msgType: 'interactive',
      content: '{"card":"p2a"}',
      createdAt: now,
      delivery: { state: 'pending', attempts: 1, uuid: 'sf_p2a_uuid', nextAttemptAt: now },
    }];
    let failReceiptSave = false;
    let sendCalls = 0;
    const persistedReceipts: Array<{ turnId: string; messageId: string }> = [];
    const outbox = new RecoveryNoticeOutbox<number, TurnNoticeRecord>({
      schedule: (delayMs, run) => {
        const id = ++timerSeq;
        timers.set(id, { at: now + delayMs, run });
        return id;
      },
      cancel: id => { timers.delete(id); },
      now: () => now,
      requirePreSendPersist: true,
    });
    const host: RecoveryNoticeHost<TurnNoticeRecord> = {
      key: 'sid_p2a',
      list: () => records,
      update: (uuid, mutate) => {
        if (failReceiptSave) throw new Error('SQLITE_BUSY: post-send receipt write failed');
        const rec = records.find(r => r.delivery.uuid === uuid);
        if (!rec) return undefined;
        mutate(rec);
        if (rec.delivery.state === 'delivered' && rec.delivery.messageId) {
          persistedReceipts.push({ turnId: rec.turnId!, messageId: rec.delivery.messageId });
        }
        return rec;
      },
      send: async () => {
        sendCalls += 1;
        failReceiptSave = true;
        return 'om_p2a_msg_1';
      },
      canDeliver: () => true,
    };

    await outbox.deliver(host, 'sf_p2a_uuid');
    expect(sendCalls).toBe(1);
    expect(records[0]!.delivery.state).toBe('pending');
    expect(persistedReceipts).toHaveLength(0);

    // Even if resume() runs while storage is still failing, host.send MUST NOT be re-invoked!
    outbox.resume(host);
    await advance(2 * 60_000);
    expect(sendCalls).toBe(1);
    expect(records[0]!.delivery.state).toBe('pending');

    // Storage recovers while process remains online (even past 60m) -> scheduled settlement writes receipt once!
    await advance(60 * 60_000);
    expect(sendCalls).toBe(1);
    failReceiptSave = false;
    await advance(15 * 60_000);
    expect(sendCalls).toBe(1);
    expect(records[0]!.delivery.state).toBe('delivered');
    expect(records[0]!.delivery.messageId).toBe('om_p2a_msg_1');
    expect(persistedReceipts).toEqual([{ turnId: 'om_p2a_turn', messageId: 'om_p2a_msg_1' }]);

    // Direct WAL path (`deferDeliveredReceipt`): settles deferred receipt without ever calling host.send.
    records.push({
      kind: 'turn_failure',
      turnId: 'om_p2a_direct',
      msgType: 'interactive',
      content: '{"card":"p2a-direct"}',
      createdAt: now,
      delivery: { state: 'pending', attempts: 0, uuid: 'sf_p2a_direct', uncertainSince: now, nextAttemptAt: now + 30_000 },
    });
    failReceiptSave = true;
    outbox.deferDeliveredReceipt(host, 'sf_p2a_direct', { deliveredAt: now, messageId: 'om_p2a_direct_msg' });
    outbox.resume(host);
    await advance(35_000);
    expect(sendCalls).toBe(1);
    failReceiptSave = false;
    await advance(2 * 60_000);
    expect(sendCalls).toBe(1);
    expect(records[1]!.delivery.state).toBe('delivered');
    expect(records[1]!.delivery.messageId).toBe('om_p2a_direct_msg');
    expect(records[1]!.delivery.uncertainSince).toBeUndefined();
    expect(persistedReceipts).toContainEqual({ turnId: 'om_p2a_direct', messageId: 'om_p2a_direct_msg' });

    // Non-rollback failure (e.g. sessionStore.loadForWrite() throws after in-memory mutation):
    // record is already `'delivered'` in memory while disk still holds `'pending'`; settlement
    // MUST still flush to disk once storage recovers without double-incrementing attempts or re-sending.
    records.push({
      kind: 'turn_failure',
      turnId: 'om_p2a_norollback',
      msgType: 'interactive',
      content: '{"card":"p2a-norollback"}',
      createdAt: now,
      delivery: { state: 'delivered', attempts: 1, uuid: 'sf_p2a_norollback', deliveredAt: now, messageId: 'om_p2a_nr_msg' },
    });
    failReceiptSave = true;
    outbox.deferDeliveredReceipt(host, 'sf_p2a_norollback', { deliveredAt: now, messageId: 'om_p2a_nr_msg' });
    outbox.resume(host);
    await advance(35_000);
    expect(persistedReceipts.some(r => r.turnId === 'om_p2a_norollback')).toBe(false);
    failReceiptSave = false;
    await advance(2 * 60_000);
    expect(sendCalls).toBe(1);
    expect(records[2]!.delivery.attempts).toBe(1);
    expect(persistedReceipts).toContainEqual({ turnId: 'om_p2a_norollback', messageId: 'om_p2a_nr_msg' });

    // Real production sendTurnNotice + real SQLite sessionStore path (both real persistRow rollback AND
    // non-rollback updateSession throw): initial send lands on Feishu, immediate receipt save fails,
    // process stays online -> scheduled settlement persists receipt & deliveredFailureCardTurnIds to
    // SQLite without ever re-calling sessionReply.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:15:00.000Z'));
    sessionStore.init(APP_LEGACY);
    for (const mode of ['rollback', 'no-rollback'] as const) {
      const turnId = mode === 'rollback' ? 'om_p2a_real_rb' : 'om_p2a_real_nr';
      let armed = false;
      let realSends = 0;
      let failRealReceipt = false;
      const origUpdateSession = sessionStore.updateSession;
      const updateSpy = mode === 'no-rollback'
        ? vi.spyOn(sessionStore, 'updateSession').mockImplementation((...args) => {
          if (failRealReceipt) throw new Error('SQLITE_BUSY: loadForWrite receipt write');
          return origUpdateSession(...args);
        })
        : undefined;
      if (mode === 'rollback') {
        sessionStore.__testOnly_setBeforeRowPersist(() => {
          if (failRealReceipt) throw new Error('SQLITE_BUSY: persistRow receipt write');
        });
      }
      try {
        initWorkerPool({
          larkAppId: APP_LEGACY,
          sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, tid?: string) => {
            if (!armed || tid !== turnId) return 'om_non_target';
            realSends += 1;
            failRealReceipt = true;
            return `om_p2a_real_msg_${mode}`;
          },
          getSessionWorkingDir: () => dataDir,
          getActiveCount: () => sessions.size,
          closeSession: async () => ({ ok: true }),
        } as never);

        const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: `oc_p2a_${mode}` });
        freezeTopicTurn(ds, turnId, `om_p2a_root_${mode}`, 'ou_user_a');
        const w = bootSession(ds, turnId, 'grok', { commitFirstTurn: false });
        await vi.advanceTimersByTimeAsync(10);
        armed = true;

        w.emit('message', {
          type: 'turn_terminal',
          sessionId: ds.session.sessionId,
          turnId,
          status: 'ambiguous',
          errorCode: 'grok_turn_cancelled',
          supersededByLocal: true,
        } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
        await vi.advanceTimersByTimeAsync(10);
        expect(realSends, mode).toBe(1);

        // Verify disk STILL holds pending pre-send WAL before storage recovers.
        const diskBefore = sessionStore.getSessionFresh(ds.session.sessionId);
        expect(diskBefore?.turnNotices?.find(n => n.turnId === turnId)?.delivery.state, mode).toBe('pending');
        expect(diskBefore?.deliveredFailureCardTurnIds ?? [], mode).not.toContain(turnId);

        // Storage recovers while process stays online -> outbox settles receipt on disk without re-sending!
        failRealReceipt = false;
        await vi.advanceTimersByTimeAsync(65_000);
        expect(realSends, mode).toBe(1);
        const diskAfter = sessionStore.getSessionFresh(ds.session.sessionId);
        const settled = diskAfter?.turnNotices?.find(n => n.turnId === turnId);
        expect(settled?.delivery.state, mode).toBe('delivered');
        expect(settled?.delivery.messageId, mode).toBe(`om_p2a_real_msg_${mode}`);
        expect(settled?.delivery.attempts, mode).toBe(1);
        expect(diskAfter?.deliveredFailureCardTurnIds, mode).toContain(turnId);
      } finally {
        updateSpy?.mockRestore();
        sessionStore.__testOnly_setBeforeRowPersist(undefined);
      }
    }
  });

  it('P2B: abandoned definite-never-landed record allows safe retry, while abandoned uncertain record still strictly blocks retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:30:00.000Z'));
    sessionStore.init(APP_LEGACY);

    let phase: 'dns' | 'reset' | 'audit400' | 'ok' = 'dns';
    const sent: Array<{ turnId?: string; uuid?: string }> = [];
    let armed = false;

    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (!armed || (turnId !== 'om_p2b_safe' && turnId !== 'om_p2b_uncertain')) return 'om_non_target';
        if (phase === 'dns') {
          throw Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' });
        }
        if (phase === 'reset') {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }
        if (phase === 'audit400') {
          throw Object.assign(new Error('Request failed with status code 400'), {
            response: { status: 400, data: { code: 230028, msg: 'content audit' } },
          });
        }
        sent.push({ turnId, uuid: opts?.uuid });
        return `om_p2b_ok_${sent.length}`;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_p2b' });
    freezeTopicTurn(ds, 'om_p2b_safe', 'om_p2b_root_1', 'ou_user_a');
    freezeTopicTurn(ds, 'om_p2b_uncertain', 'om_p2b_root_2', 'ou_user_a');
    const w = bootSession(ds, 'om_p2b_safe', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);
    armed = true;

    // 1. Safe retry case: Attempt 1 ENOTFOUND (definite never-landed) -> Attempt 2 HTTP 400 content audit
    //    (abandoned, uncertainSince === undefined) -> subsequent retry MUST succeed!
    phase = 'dns';
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_p2b_safe',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.turnNotices?.find(n => n.turnId === 'om_p2b_safe')?.delivery.uncertainSince).toBeUndefined();

    phase = 'audit400';
    await vi.advanceTimersByTimeAsync(31_000);
    const abandonedSafe = ds.session.turnNotices?.find(n => n.turnId === 'om_p2b_safe');
    expect(abandonedSafe?.delivery.state).toBe('abandoned');
    expect(abandonedSafe?.delivery.uncertainSince).toBeUndefined();
    expect(ds.session.uncertainFailureCardTurnIds ?? []).not.toContain('om_p2b_safe');

    phase = 'ok';
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_p2b_safe',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.filter(s => s.turnId === 'om_p2b_safe')).toHaveLength(1);
    expect(ds.session.deliveredFailureCardTurnIds).toContain('om_p2b_safe');

    // 2. Negative control: Attempt 1 ECONNRESET (commit-unknown, uncertainSince set) -> Attempt 2 HTTP 400
    //    (abandoned WITH uncertainSince preserved!) -> subsequent retry MUST remain strictly blocked!
    phase = 'reset';
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_p2b_uncertain',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.turnNotices?.find(n => n.turnId === 'om_p2b_uncertain')?.delivery.uncertainSince).toEqual(expect.any(Number));

    phase = 'audit400';
    await vi.advanceTimersByTimeAsync(31_000);
    const abandonedUncertain = ds.session.turnNotices?.find(n => n.turnId === 'om_p2b_uncertain');
    expect(abandonedUncertain?.delivery.state).toBe('abandoned');
    expect(abandonedUncertain?.delivery.uncertainSince).toEqual(expect.any(Number));
    expect(ds.session.uncertainFailureCardTurnIds).toContain('om_p2b_uncertain');

    phase = 'ok';
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_p2b_uncertain',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.filter(s => s.turnId === 'om_p2b_uncertain')).toHaveLength(0);
  });

  it('P3A: >10 concurrent in-flight sends (provider committed, responses hanging) never evict #1, stay bounded at MAX_TURN_NOTICES, prevent duplicate after +61m crash replay, and release slots for #11/#12', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T14:00:00.000Z'));
    vi.spyOn(roleResolver, 'readRoleReplyPrivately').mockImplementation((_app, chatId) => chatId === 'oc_p3a');
    sessionStore.init(APP_LEGACY);

    const server = new SyntheticFeishuDedupeServer();
    let armed = false;
    let hangInFlight = true;
    const resolvers: Array<() => void> = [];

    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (!armed || !turnId?.startsWith('om_p3a_')) return 'om_non_target';
        const messageId = server.post(Date.now(), {
          uuid: opts?.uuid,
          turnId,
          target: opts?.replyTarget,
          replyContext: opts?.replyContext,
        });
        if (hangInFlight) {
          await new Promise<void>(resolve => { resolvers.push(resolve); });
        }
        return messageId;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const ds1 = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_p3a' });
    for (let i = 1; i <= 12; i++) {
      freezeTopicTurn(ds1, `om_p3a_${i}`, `om_p3a_root_${i}`, `ou_p3a_req_${i}`);
    }
    sessionStore.updateSession(ds1.session);

    const w1 = bootSession(ds1, 'om_p3a_1', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);
    armed = true;

    // 12 concurrent interrupted turns arrive while provider responses hang in flight.
    for (let i = 1; i <= 12; i++) {
      w1.emit('message', {
        type: 'turn_terminal',
        sessionId: ds1.session.sessionId,
        turnId: `om_p3a_${i}`,
        status: 'ambiguous',
        errorCode: 'grok_turn_cancelled',
        supersededByLocal: true,
      } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    }
    await vi.advanceTimersByTimeAsync(10);

    // #1..#10 durably persisted in SQLite (strictly bounded at MAX_TURN_NOTICES=10), #1 NOT evicted;
    // #11 and #12 hit explicit backpressure BEFORE dialing Feishu!
    const beforeCrash = sessionStore.getSessionFresh(ds1.session.sessionId)!;
    const retainedIds = (beforeCrash.turnNotices ?? []).map(n => n.turnId);
    expect(retainedIds).toHaveLength(MAX_TURN_NOTICES);
    expect(retainedIds).toContain('om_p3a_1');
    expect(beforeCrash.turnNotices?.find(n => n.turnId === 'om_p3a_1')).toMatchObject({
      replyTarget: { mode: 'thread', rootMessageId: 'om_p3a_root_1' },
      replyContext: { requesterOpenId: 'ou_p3a_req_1', sourceMessageId: 'om_p3a_1', inThread: true },
    });
    expect(server.delivered).toHaveLength(MAX_TURN_NOTICES);
    expect(server.delivered.filter(d => d.turnId === 'om_p3a_1')).toHaveLength(1);
    expect(server.delivered.filter(d => d.turnId === 'om_p3a_11' || d.turnId === 'om_p3a_12')).toHaveLength(0);

    // Crash while responses still in flight, advance 61m (past Feishu 60m UUID dedupe cache).
    ds1.session.status = 'closed' as any;
    sessions.delete(activeSessionKey(ds1));
    hangInFlight = false;
    await vi.advanceTimersByTimeAsync(61 * 60_000);

    // Fresh process reload from SQLite.
    sessionStore.init(APP_LEGACY);
    const persisted = sessionStore.getSession(ds1.session.sessionId)!;
    const ds2 = restoreDaemonSession(ds1, persisted);
    for (let i = 11; i <= 12; i++) {
      freezeTopicTurn(ds2, `om_p3a_${i}`, `om_p3a_root_${i}`, `ou_p3a_req_${i}`);
    }
    const h1 = makeHistoricalController(ds2, 'om_p3a_1');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(h1.controller as any);
    const w2 = bootSession(ds2, 'om_p3a_new', 'grok', { commitFirstTurn: false });
    resumeTurnNotices(ds2);
    await vi.advanceTimersByTimeAsync(10);

    // All 10 overdue WAL rows abandoned WITHOUT extra provider sends; tombstones persisted.
    // Meanwhile, deferred never-sent #11 and #12 automatically drain once slots free up!
    const afterResume = sessionStore.getSessionFresh(ds2.session.sessionId)!;
    expect(afterResume.uncertainFailureCardTurnIds).toContain('om_p3a_1');
    expect(server.attempts.filter(a => a.turnId !== 'om_p3a_11' && a.turnId !== 'om_p3a_12')).toHaveLength(MAX_TURN_NOTICES);
    for (const id of [11, 12] as const) {
      const autoHits = server.delivered.filter(d => d.turnId === `om_p3a_${id}`);
      expect(autoHits).toHaveLength(1);
      expect(autoHits[0]?.target).toEqual({ mode: 'thread', rootMessageId: `om_p3a_root_${id}` });
      expect(autoHits[0]?.replyContext).toMatchObject({ requesterOpenId: `ou_p3a_req_${id}`, sourceMessageId: `om_p3a_${id}`, inThread: true });
    }

    // Historical replay of earliest #1 past 61m -> STILL delivered ONLY ONCE!
    w2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_p3a_1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
      sessionContract: h1.context,
    } as any);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.delivered.filter(d => d.turnId === 'om_p3a_1')).toHaveLength(1);

    // Manual historical replay of already auto-drained #11 and #12 stays strictly idempotent (still 1 each)!
    for (const id of [11, 12] as const) {
      const h = makeHistoricalController(ds2, `om_p3a_${id}`);
      vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(h.controller as any);
      w2.emit('message', {
        type: 'turn_terminal',
        sessionId: ds2.session.sessionId,
        turnId: `om_p3a_${id}`,
        status: 'ambiguous',
        errorCode: 'grok_turn_cancelled',
        supersededByLocal: true,
        sessionContract: h.context,
      } as any);
      await vi.advanceTimersByTimeAsync(10);
      const hits = server.delivered.filter(d => d.turnId === `om_p3a_${id}`);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.target).toEqual({ mode: 'thread', rootMessageId: `om_p3a_root_${id}` });
      expect(hits[0]?.replyContext).toMatchObject({ requesterOpenId: `ou_p3a_req_${id}`, sourceMessageId: `om_p3a_${id}`, inThread: true });
    }

    // Late resolution of dead Process 1 promises must not clobber Process 2's SQLite state.
    for (const resolve of resolvers) resolve();
    await vi.advanceTimersByTimeAsync(10);
    const finalRow = sessionStore.getSessionFresh(ds2.session.sessionId)!;
    expect(finalRow.deliveredFailureCardTurnIds).toContain('om_p3a_11');
    expect(finalRow.deliveredFailureCardTurnIds).toContain('om_p3a_12');
    expect(finalRow.uncertainFailureCardTurnIds).toContain('om_p3a_1');
  });

  it('P3B: >10 sends delivered on Feishu with receipt save failure protect #1..#10 across non-rollback/rollback throws, prevent +61m crash duplicates, and settle & release slots online once storage recovers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T14:30:00.000Z'));
    sessionStore.init(APP_LEGACY);

    for (const mode of ['rollback', 'no-rollback'] as const) {
      const server = new SyntheticFeishuDedupeServer();
      let armed = false;
      let failReceiptWrites = false;
      let deliveredCount = 0;
      const origUpdateSession = sessionStore.updateSession;
      const updateSpy = mode === 'no-rollback'
        ? vi.spyOn(sessionStore, 'updateSession').mockImplementation((...args) => {
          if (failReceiptWrites) throw new Error('SQLITE_BUSY: loadForWrite receipt write');
          return origUpdateSession(...args);
        })
        : undefined;
      if (mode === 'rollback') {
        sessionStore.__testOnly_setBeforeRowPersist(() => {
          if (failReceiptWrites) throw new Error('SQLITE_BUSY: persistRow receipt write');
        });
      }

      try {
        initWorkerPool({
          larkAppId: APP_LEGACY,
          sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
            if (!armed || !turnId?.startsWith(`om_p3b_${mode}_`)) return 'om_non_target';
            const msgId = server.post(Date.now(), {
              uuid: opts?.uuid,
              turnId,
              target: opts?.replyTarget,
              replyContext: opts?.replyContext,
            });
            deliveredCount += 1;
            if (deliveredCount <= MAX_TURN_NOTICES) failReceiptWrites = true;
            return msgId;
          },
          getSessionWorkingDir: () => dataDir,
          getActiveCount: () => sessions.size,
          closeSession: async () => ({ ok: true }),
        } as never);

        const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: `oc_p3b_${mode}` });
        for (let i = 1; i <= 11; i++) {
          freezeTopicTurn(ds, `om_p3b_${mode}_${i}`, `om_p3b_${mode}_root_${i}`, 'ou_user_a');
        }
        sessionStore.updateSession(ds.session);
        const w = bootSession(ds, `om_p3b_${mode}_1`, 'grok', { commitFirstTurn: false });
        await vi.advanceTimersByTimeAsync(10);
        armed = true;

        // First 10 turns each persist pre-send WAL (storage ok), deliver on Feishu, then fail receipt save!
        for (let i = 1; i <= MAX_TURN_NOTICES; i++) {
          failReceiptWrites = false;
          w.emit('message', {
            type: 'turn_terminal',
            sessionId: ds.session.sessionId,
            turnId: `om_p3b_${mode}_${i}`,
            status: 'ambiguous',
            errorCode: 'grok_turn_cancelled',
            supersededByLocal: true,
          } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
          await vi.advanceTimersByTimeAsync(1);
        }

        // Snapshot disk for crash verification BEFORE online recovery.
        const diskFull = sessionStore.getSessionFresh(ds.session.sessionId)!;
        expect(diskFull.turnNotices?.map(n => n.turnId), mode).toHaveLength(MAX_TURN_NOTICES);
        expect(diskFull.turnNotices?.map(n => n.turnId), mode).toContain(`om_p3b_${mode}_1`);
        expect(diskFull.deliveredFailureCardTurnIds ?? [], mode).toHaveLength(0);
        const crashSnap = snapshotSqlite(APP_LEGACY, `p3b_${mode}`);

        // While all 10 receipts are unsettled, #11 hits backpressure and MUST NOT dial Feishu or evict #1!
        w.emit('message', {
          type: 'turn_terminal',
          sessionId: ds.session.sessionId,
          turnId: `om_p3b_${mode}_11`,
          status: 'ambiguous',
          errorCode: 'grok_turn_cancelled',
          supersededByLocal: true,
        } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
        await vi.advanceTimersByTimeAsync(1);
        expect(server.attempts, mode).toHaveLength(MAX_TURN_NOTICES);
        expect(server.delivered.filter(d => d.turnId === `om_p3b_${mode}_11`), mode).toHaveLength(0);
        expect(ds.session.turnNotices?.map(n => n.turnId), mode).toContain(`om_p3b_${mode}_1`);

        // Online recovery: storage recovers -> pendingReceipts settle #1..#10 WITHOUT re-calling Feishu,
        // freeing all 10 slots so #11 now delivers cleanly ONCE!
        failReceiptWrites = false;
        await vi.advanceTimersByTimeAsync(65_000);
        expect(server.attempts, mode).toHaveLength(MAX_TURN_NOTICES);
        const settledOnline = sessionStore.getSessionFresh(ds.session.sessionId)!;
        expect(settledOnline.deliveredFailureCardTurnIds, mode).toContain(`om_p3b_${mode}_1`);
        expect(settledOnline.deliveredFailureCardTurnIds, mode).toContain(`om_p3b_${mode}_10`);

        w.emit('message', {
          type: 'turn_terminal',
          sessionId: ds.session.sessionId,
          turnId: `om_p3b_${mode}_11`,
          status: 'ambiguous',
          errorCode: 'grok_turn_cancelled',
          supersededByLocal: true,
        } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
        await vi.advanceTimersByTimeAsync(10);
        const d11 = server.delivered.filter(d => d.turnId === `om_p3b_${mode}_11`);
        expect(d11, mode).toHaveLength(1);
        expect(d11[0]?.target, mode).toEqual({ mode: 'thread', rootMessageId: `om_p3b_${mode}_root_11` });
        // Terminal cleanup: #1..#10 delivered rows were compacted when #11 entered.
        expect(sessionStore.getSessionFresh(ds.session.sessionId)?.turnNotices?.map(n => n.turnId), mode).toEqual([`om_p3b_${mode}_11`]);

        // Crash + 61m replay verification from pre-recovery snapshot: #1 STILL delivered ONLY ONCE!
        ds.session.status = 'closed' as any;
        sessions.delete(activeSessionKey(ds));
        await vi.advanceTimersByTimeAsync(61 * 60_000);
        restoreSqliteSnapshot(APP_LEGACY, crashSnap);
        const dsCrash = restoreDaemonSession(ds, sessionStore.getSession(ds.session.sessionId)!);
        const h1 = makeHistoricalController(dsCrash, `om_p3b_${mode}_1`);
        vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(h1.controller as any);
        const wCrash = bootSession(dsCrash, `om_p3b_${mode}_post`, 'grok', { commitFirstTurn: false });
        resumeTurnNotices(dsCrash);
        await vi.advanceTimersByTimeAsync(10);
        wCrash.emit('message', {
          type: 'turn_terminal',
          sessionId: dsCrash.session.sessionId,
          turnId: `om_p3b_${mode}_1`,
          status: 'ambiguous',
          errorCode: 'grok_turn_cancelled',
          supersededByLocal: true,
          sessionContract: h1.context,
        } as any);
        await vi.advanceTimersByTimeAsync(10);
        expect(server.delivered.filter(d => d.turnId === `om_p3b_${mode}_1`), mode).toHaveLength(1);
      } finally {
        updateSpy?.mockRestore();
        sessionStore.__testOnly_setBeforeRowPersist(undefined);
      }
    }
  });

  it('P3C: mixed ordinary notices (1 uncertain #1 + 10 definite-never-landed ENOTFOUND #2..#11 + user_notify) keep #1 protected within MAX_TURN_NOTICES, preserve topic/recipient, prevent +61m duplicates, and allow safe retry of evicted #2', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T15:00:00.000Z'));
    vi.spyOn(roleResolver, 'readRoleReplyPrivately').mockImplementation((_app, chatId) => chatId === 'oc_p3c');
    sessionStore.init(APP_LEGACY);

    const server = new SyntheticFeishuDedupeServer();
    let armed = false;
    let mode: 'fail_mixed' | 'deliver' = 'fail_mixed';

    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (!armed || (!turnId?.startsWith('om_p3c_') && turnId !== 'om_p3c_notify')) return 'om_non_target';
        if (mode === 'fail_mixed') {
          if (turnId === 'om_p3c_1') {
            // Provider actually committed #1, then TCP reset (commit-unknown -> uncertainSince set).
            server.post(Date.now(), {
              uuid: opts?.uuid,
              turnId,
              target: opts?.replyTarget,
              replyContext: opts?.replyContext,
            });
            throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
          }
          // #2..#11 and user_notify definitely never reached Feishu (ENOTFOUND -> uncertainSince cleared).
          throw Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' });
        }
        return server.post(Date.now(), {
          uuid: opts?.uuid,
          turnId,
          target: opts?.replyTarget,
          replyContext: opts?.replyContext,
        });
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const ds1 = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_p3c' });
    for (let i = 1; i <= 11; i++) {
      freezeTopicTurn(ds1, `om_p3c_${i}`, `om_p3c_root_${i}`, `ou_p3c_req_${i}`);
    }
    sessionStore.updateSession(ds1.session);

    const w1 = bootSession(ds1, 'om_p3c_1', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);
    armed = true;

    for (let i = 1; i <= 11; i++) {
      w1.emit('message', {
        type: 'turn_terminal',
        sessionId: ds1.session.sessionId,
        turnId: `om_p3c_${i}`,
        status: 'ambiguous',
        errorCode: 'grok_turn_cancelled',
        supersededByLocal: true,
      } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
      await vi.advanceTimersByTimeAsync(1);
    }
    // Also enqueue an ordinary user_notify that hits ENOTFOUND.
    w1.emit('message', { type: 'user_notify', message: 'ordinary transient warning', turnId: 'om_p3c_notify' });
    await vi.advanceTimersByTimeAsync(1);

    // Strictly bounded at MAX_TURN_NOTICES=10; #1 is STILL present with frozen topic & recipient; #2 (ENOTFOUND) was evicted!
    const afterMixed = sessionStore.getSessionFresh(ds1.session.sessionId)!;
    const retainedTurnIds = (afterMixed.turnNotices ?? []).map(n => n.turnId);
    expect(retainedTurnIds).toHaveLength(MAX_TURN_NOTICES);
    expect(retainedTurnIds).toContain('om_p3c_1');
    expect(retainedTurnIds).not.toContain('om_p3c_2');
    expect(afterMixed.turnNotices?.find(n => n.turnId === 'om_p3c_1')).toMatchObject({
      replyTarget: { mode: 'thread', rootMessageId: 'om_p3c_root_1' },
      replyContext: { requesterOpenId: 'ou_p3c_req_1', sourceMessageId: 'om_p3c_1', inThread: true },
    });

    // Simulate crash + 61m restart + replay #1 -> #1 delivered ONLY ONCE!
    ds1.session.status = 'closed' as any;
    sessions.delete(activeSessionKey(ds1));
    mode = 'deliver';
    await vi.advanceTimersByTimeAsync(61 * 60_000);

    sessionStore.init(APP_LEGACY);
    const ds2 = restoreDaemonSession(ds1, sessionStore.getSession(ds1.session.sessionId)!);
    // Re-register #2's frozen origin for its replay, and verify #2 (which never landed) safely retries!
    freezeTopicTurn(ds2, 'om_p3c_2', 'om_p3c_root_2', 'ou_p3c_req_2');
    const h1 = makeHistoricalController(ds2, 'om_p3c_1');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(h1.controller as any);
    const w2 = bootSession(ds2, 'om_p3c_post', 'grok', { commitFirstTurn: false });
    resumeTurnNotices(ds2);
    await vi.advanceTimersByTimeAsync(60_000);

    w2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_p3c_1',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
      sessionContract: h1.context,
    } as any);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.delivered.filter(d => d.turnId === 'om_p3c_1')).toHaveLength(1);
    expect(sessionStore.getSessionFresh(ds2.session.sessionId)?.uncertainFailureCardTurnIds).toContain('om_p3c_1');

    // Definite-never-landed #2 (evicted earlier) CAN safely retry and delivers ONCE at #2's original topic & recipient!
    const h2 = makeHistoricalController(ds2, 'om_p3c_2');
    vi.spyOn(sessionController, 'controllerForSession').mockReturnValue(h2.controller as any);
    w2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_p3c_2',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
      sessionContract: h2.context,
    } as any);
    await vi.advanceTimersByTimeAsync(10);
    const d2 = server.delivered.filter(d => d.turnId === 'om_p3c_2');
    expect(d2).toHaveLength(1);
    expect(d2[0]?.target).toEqual({ mode: 'thread', rootMessageId: 'om_p3c_root_2' });
    expect(d2[0]?.replyContext).toMatchObject({ requesterOpenId: 'ou_p3c_req_2', sourceMessageId: 'om_p3c_2', inThread: true });
  });

  it('P3D: addTurnNotice enforces bounded capacity without evicting uncertain rows, allows structured coexistence, and releases slots on terminal state or cleared uncertainty', () => {
    const now = Date.parse('2026-12-27T16:00:00.000Z');
    const makeRec = (id: string, opts: {
      state?: 'pending' | 'delivered' | 'abandoned';
      uncertain?: boolean;
      structured?: boolean;
      offset?: number;
    } = {}): TurnNoticeRecord => ({
      kind: opts.structured ? 'user_notify' : 'turn_failure',
      turnId: `om_${id}`,
      msgType: opts.structured ? 'text' : 'interactive',
      content: `{"id":"${id}"}`,
      createdAt: now + (opts.offset ?? 0),
      ...(opts.structured ? { retention: 'structured' as const, carrier: 'text' as const } : {}),
      delivery: {
        state: opts.state ?? 'pending',
        attempts: 0,
        uuid: `uuid_${id}`,
        ...(opts.uncertain ? { uncertainSince: now + (opts.offset ?? 0) } : {}),
        nextAttemptAt: now + 30_000,
      },
    });

    // 1. Fill all 10 ordinary slots with uncertain WAL rows -> 11th protected OR evictable throws backpressure.
    let list: TurnNoticeRecord[] = [];
    for (let i = 0; i < MAX_TURN_NOTICES; i++) {
      list = addTurnNotice(list, makeRec(`p_${i}`, { uncertain: true, offset: i }));
    }
    expect(list).toHaveLength(MAX_TURN_NOTICES);
    expect(() => addTurnNotice(list, makeRec('p_10', { uncertain: true, offset: 10 }))).toThrow('turn_notice_backpressure');
    expect(() => addTurnNotice(list, makeRec('e_10', { uncertain: false, offset: 10 }))).toThrow('turn_notice_backpressure');
    expect(list.map(r => r.delivery.uuid)).toContain('uuid_p_0');

    // 2. Structured notices keep their own independent 32-slot budget and never evict or collide with protected ordinary rows.
    const withStructured = addTurnNotice(list, makeRec('s_0', { structured: true, offset: 11 }));
    expect(withStructured).toHaveLength(MAX_TURN_NOTICES + 1);
    expect(withStructured.map(r => r.delivery.uuid)).toContain('uuid_p_0');
    expect(withStructured.map(r => r.delivery.uuid)).toContain('uuid_s_0');

    // 3. Clearing uncertainSince on #0 (definite never-landed) allows #10 to enter by evicting ONLY #0, preserving #1..#9.
    const clearedList = structuredClone(list);
    delete clearedList[0]!.delivery.uncertainSince;
    const afterCleared = addTurnNotice(clearedList, makeRec('p_10', { uncertain: true, offset: 12 }));
    expect(afterCleared).toHaveLength(MAX_TURN_NOTICES);
    expect(afterCleared.map(r => r.delivery.uuid)).not.toContain('uuid_p_0');
    expect(afterCleared.map(r => r.delivery.uuid)).toContain('uuid_p_1');
    expect(afterCleared.map(r => r.delivery.uuid)).toContain('uuid_p_10');

    // 4. Settling all 10 rows to terminal (`delivered` / `abandoned`) immediately releases all 10 slots!
    const terminalList = list.map((entry, idx) => ({
      ...entry,
      delivery: { ...entry.delivery, state: (idx % 2 === 0 ? 'delivered' : 'abandoned') as 'delivered' | 'abandoned' },
    }));
    const afterRelease = addTurnNotice(terminalList, makeRec('p_fresh', { uncertain: true, offset: 20 }));
    expect(afterRelease).toHaveLength(1);
    expect(afterRelease[0]!.delivery.uuid).toBe('uuid_p_fresh');
  });

  it('R6521-1: online saturation of 10 hanging sends durably defers #11 and #12 and auto-delivers them once each after online release (no restart, no manual replay), stays strictly bounded, and never overwrites uncertain receipts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T16:30:00.000Z'));
    vi.spyOn(roleResolver, 'readRoleReplyPrivately').mockImplementation((_app, chatId) => chatId === 'oc_r6521_1');
    sessionStore.init(APP_LEGACY);

    const server = new SyntheticFeishuDedupeServer();
    let armed = false;
    let hangFirstTen = true;
    const resolvers: Array<() => void> = [];

    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (!armed || !turnId?.startsWith('om_r6521_1_')) return 'om_non_target';
        if (hangFirstTen) {
          await new Promise<void>(resolve => { resolvers.push(resolve); });
        }
        return server.post(Date.now(), {
          uuid: opts?.uuid,
          turnId,
          target: opts?.replyTarget,
          replyContext: opts?.replyContext,
        });
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_r6521_1' });
    for (let i = 1; i <= 12; i++) {
      freezeTopicTurn(ds, `om_r6521_1_${i}`, `om_r6521_1_root_${i}`, `ou_r6521_req_${i}`);
    }
    sessionStore.updateSession(ds.session);

    const w = bootSession(ds, 'om_r6521_1_1', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);
    armed = true;

    // Fire 12 concurrent interrupted turns; first 10 hang in flight, #11 & #12 defer durably.
    for (let i = 1; i <= 12; i++) {
      w.emit('message', {
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId: `om_r6521_1_${i}`,
        status: 'ambiguous',
        errorCode: 'grok_turn_cancelled',
        supersededByLocal: true,
      } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    }
    // Duplicate IPC event for #11 while queued must NOT create a second deferred row.
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_r6521_1_11',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);

    expect(resolvers).toHaveLength(MAX_TURN_NOTICES);
    const duringLoad = sessionStore.getSessionFresh(ds.session.sessionId)!;
    expect(duringLoad.turnNotices?.map(n => n.turnId)).toHaveLength(MAX_TURN_NOTICES);
    expect(duringLoad.turnNotices?.map(n => n.turnId)).toContain('om_r6521_1_1');
    expect(duringLoad.deferredTurnNotices?.map(n => n.turnId)).toEqual(['om_r6521_1_11', 'om_r6521_1_12']);
    expect(duringLoad.deferredTurnNotices?.every(n => n.delivery.uncertainSince === undefined)).toBe(true);

    // Release first 10 online — NO restart, NO manual replay!
    hangFirstTen = false;
    for (const resolve of resolvers) resolve();
    await vi.advanceTimersByTimeAsync(100);

    for (const id of [11, 12] as const) {
      const hits = server.delivered.filter(d => d.turnId === `om_r6521_1_${id}`);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.target).toEqual({ mode: 'thread', rootMessageId: `om_r6521_1_root_${id}` });
      expect(hits[0]?.replyContext).toMatchObject({ requesterOpenId: `ou_r6521_req_${id}`, sourceMessageId: `om_r6521_1_${id}`, inThread: true });
    }
    const afterDrain = sessionStore.getSessionFresh(ds.session.sessionId)!;
    expect(afterDrain.deferredTurnNotices).toBeUndefined();
    expect(afterDrain.deliveredFailureCardTurnIds).toContain('om_r6521_1_11');
    expect(afterDrain.deliveredFailureCardTurnIds).toContain('om_r6521_1_12');

    // Bounded cap & uncertain-receipt safety: filling 10 uncertain WAL rows + 32 deferred rows rejects #33
    // cleanly WITHOUT evicting or overwriting any of the 10 uncertain WAL rows!
    const dsCap = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_r6521_cap' });
    const now = Date.now();
    dsCap.session.turnNotices = Array.from({ length: MAX_TURN_NOTICES }, (_, i) => ({
      kind: 'turn_failure' as const,
      turnId: `om_cap_u_${i}`,
      msgType: 'interactive' as const,
      content: '{}',
      createdAt: now + i,
      delivery: { state: 'pending' as const, attempts: 0, uuid: `sf_cap_u_${i}`, uncertainSince: now + i, nextAttemptAt: now + 30_000 },
    }));
    dsCap.session.deferredTurnNotices = Array.from({ length: 32 }, (_, i) => ({
      kind: 'turn_failure' as const,
      turnId: `om_cap_d_${i}`,
      msgType: 'interactive' as const,
      content: '{}',
      createdAt: now + i,
      delivery: { state: 'pending' as const, attempts: 0, uuid: `sf_cap_d_${i}`, nextAttemptAt: now },
    }));
    freezeTopicTurn(dsCap, 'om_cap_overflow', 'om_cap_root_ovf', 'ou_user_a');
    sessionStore.updateSession(dsCap.session);
    const wCap = bootSession(dsCap, 'om_cap_u_0', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);

    wCap.emit('message', {
      type: 'turn_terminal',
      sessionId: dsCap.session.sessionId,
      turnId: 'om_cap_overflow',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByLocal: true,
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);
    const afterCap = sessionStore.getSessionFresh(dsCap.session.sessionId)!;
    expect(afterCap.turnNotices?.map(n => n.turnId)).toContain('om_cap_u_0');
    expect(afterCap.turnNotices).toHaveLength(MAX_TURN_NOTICES);
    expect(afterCap.deferredTurnNotices).toHaveLength(32);
    expect(afterCap.deferredTurnNotices?.map(n => n.turnId)).not.toContain('om_cap_overflow');
  });

  it('R6521-2: rootless or chat-top-level (oc_) current_session_send cannot be borrowed for a rooted topic (with same-root, other-root, valid top-level, and legacy/same-turn controls)', () => {
    const rootedTurn = {
      sessionId: 'sid_r6521_2',
      chatId: 'oc_probe',
      rootMessageId: 'om_topic_b',
      turnId: 'om_topic_b',
      markTimeMs: 100,
      isLocal: false,
      supersededTurns: [{ turnId: 'om_topic_a' }],
      terminalStatus: 'completed' as const,
      finalText: '',
    };
    const basePred = {
      sessionId: 'sid_r6521_2',
      turnId: 'om_topic_a',
      messageId: 'om_pred_final',
      sentAtMs: 150,
      deliveryKind: 'current_session_send' as const,
      responseKind: 'final' as const,
      targetChatId: 'oc_probe',
    };

    // 1. Chat-top-level (`oc_probe`) & rootless (`undefined`) predecessor markers MUST be rejected!
    const topLevelPred = { ...basePred, targetRootMessageId: 'oc_probe' };
    const rootlessPred = { ...basePred };
    expect(bridgeSendMarkerCoversOwnThread(rootedTurn, topLevelPred)).toBe(false);
    expect(bridgeSendMarkerCoversOwnThread(rootedTurn, rootlessPred)).toBe(false);
    expect(bridgeSendMarkerCoversOwnThread({ sessionId: 'sid_r6521_2', chatId: 'oc_probe', rootMessageId: 'om_topic_b' }, topLevelPred)).toBe(false);
    expect(bridgeSendMarkerCoversOwnThread({ sessionId: 'sid_r6521_2', chatId: 'oc_probe', rootMessageId: 'om_topic_b' }, rootlessPred)).toBe(false);
    expect(attributableSupersededFinalMarkers(rootedTurn, undefined, [topLevelPred, rootlessPred])).toHaveLength(0);
    expect(shouldSuppressBridgeEmit({ ...rootedTurn, finalText: '已通过 botmux 发出最终结论。' }, undefined, [topLevelPred, rootlessPred], false)).toBe(false);

    // 2. Different topic root (`om_topic_a`) -> rejected!
    const otherRootPred = { ...basePred, targetRootMessageId: 'om_topic_a' };
    expect(bridgeSendMarkerCoversOwnThread(rootedTurn, otherRootPred)).toBe(false);
    expect(attributableSupersededFinalMarkers(rootedTurn, undefined, [otherRootPred])).toHaveLength(0);

    // 3. Same topic root (`om_topic_b`) -> accepted!
    const sameRootPred = { ...basePred, targetRootMessageId: 'om_topic_b' };
    expect(bridgeSendMarkerCoversOwnThread(rootedTurn, sameRootPred)).toBe(true);
    expect(attributableSupersededFinalMarkers(rootedTurn, undefined, [sameRootPred])).toHaveLength(1);

    // 4. Valid top-level session/turn (`rootMessageId: 'oc_probe'` or `undefined`) -> accepted!
    const topLevelTurn = { ...rootedTurn, rootMessageId: 'oc_probe' };
    expect(bridgeSendMarkerCoversOwnThread(topLevelTurn, topLevelPred)).toBe(true);
    expect(bridgeSendMarkerCoversOwnThread(topLevelTurn, rootlessPred)).toBe(true);
    expect(bridgeSendMarkerCoversOwnThread({ ...rootedTurn, rootMessageId: undefined }, rootlessPred)).toBe(true);

    // 5. Legacy / existing behavior controls:
    //    - Legacy marker without `deliveryKind` retains credit.
    //    - Same-turn own receipt (`marker.turnId === turn.turnId`) omitting `targetRootMessageId` retains credit,
    //      while explicit top-level `oc_probe` on a rooted turn still fails closed!
    const legacyPred = { ...basePred, deliveryKind: undefined };
    expect(bridgeSendMarkerCoversOwnThread(rootedTurn, legacyPred)).toBe(true);
    const ownRootless = { ...basePred, turnId: 'om_topic_b' };
    expect(bridgeSendMarkerCoversOwnThread(rootedTurn, ownRootless)).toBe(true);
    expect(bridgeSendMarkerCoversOwnThread(rootedTurn, { ...ownRootless, targetRootMessageId: 'oc_probe' })).toBe(false);
  });

  it('R6521-3: completed attemptful same-topic successor stays recognized after lastTurn advances (in-memory & post-restart), while strictly rejecting failed, wrong-attempt, and other-topic successors', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T17:00:00.000Z'));
    sessionStore.init(APP_LEGACY);

    const posted: Array<{ turnId?: string; target?: any }> = [];
    let armed = false;
    initWorkerPool({
      larkAppId: APP_LEGACY,
      sessionReply: async (_anchor: string, _content: string, _msgType?: string, _appId?: string, turnId?: string, opts?: any) => {
        if (!armed || !turnId?.startsWith('om_r6521_3_')) return 'om_non_target';
        posted.push({ turnId, target: opts?.replyTarget });
        return `om_card_${posted.length}`;
      },
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size,
      closeSession: async () => ({ ok: true }),
    } as never);

    const ds = createSharedChatSession({ larkAppId: APP_LEGACY, cliId: 'grok', scope: 'chat', chatId: 'oc_r6521_3' });
    freezeTopicTurn(ds, 'om_r6521_3_a', 'om_r6521_3_root_a', 'ou_user_a');
    freezeTopicTurn(ds, 'om_r6521_3_b', 'om_r6521_3_root_a', 'ou_user_a');
    freezeTopicTurn(ds, 'om_r6521_3_a_fail', 'om_r6521_3_root_a', 'ou_user_a');
    freezeTopicTurn(ds, 'om_r6521_3_b_fail', 'om_r6521_3_root_a', 'ou_user_a');
    freezeTopicTurn(ds, 'om_r6521_3_a_other', 'om_r6521_3_root_a', 'ou_user_a');
    freezeTopicTurn(ds, 'om_r6521_3_b_other', 'om_r6521_3_root_b', 'ou_user_b');
    freezeTopicTurn(ds, 'om_r6521_3_c', 'om_r6521_3_root_c', 'ou_user_c');
    sessionStore.updateSession(ds.session);

    const w = bootSession(ds, 'om_r6521_3_a', 'grok', { commitFirstTurn: false });
    await vi.advanceTimersByTimeAsync(10);

    // 1. Positive case: same-topic B completes at dispatchAttempt=1, TurnSendLedger persists final,
    //    then lastTurn advances to unrelated C (no_output).
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute(
      { larkAppId: APP_LEGACY, sessionId: ds.session.sessionId, turnId: 'om_r6521_3_b', dispatchAttempt: 1 },
      'final', 'fp-r6521-b1', async () => 'om_r6521_b1_final',
    );
    await recordTurnOutcome(ds, { turnId: 'om_r6521_3_b', dispatchAttempt: 1, status: 'completed' }, {
      isFinalDelivered: () => true, dataDir,
    });
    ds.session.lastTurn = { turnId: 'om_r6521_3_c', outcome: 'no_output', at: Date.now() + 100 };
    sessionStore.updateSession(ds.session);

    const outcomeCallbacks = {
      hasCompletedTurn: (id: string, attempt?: number) => latestTurnOutcomeStatus(ds, id, attempt) === 'completed',
      isSuccessorRejectedOrFailed: (id: string, attempt?: number) => {
        const status = latestTurnOutcomeStatus(ds, id, attempt);
        return status !== undefined && status !== 'completed';
      },
    };
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_r6521_3_a', {
      successorTurnId: 'om_r6521_3_b',
      ...outcomeCallbacks,
    })).toBe(true);
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_r6521_3_a', {
      successorTurnId: 'om_r6521_3_b',
      successorDispatchAttempt: 1,
      ...outcomeCallbacks,
    })).toBe(true);

    // Real worker-pool turn_terminal for A with supersededByTurnId='om_r6521_3_b' stays silent!
    armed = true;
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_r6521_3_a',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByTurnId: 'om_r6521_3_b',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);
    expect(posted.filter(p => p.turnId === 'om_r6521_3_a')).toHaveLength(0);

    // Post-restart (fresh DaemonSession with empty in-memory terminalStatuses) STILL recognizes B via TurnSendLedger!
    const dsRestarted = { ...ds, session: structuredClone(ds.session) } as DaemonSession;
    expect(latestTurnOutcomeStatus(dsRestarted, 'om_r6521_3_b')).toBeUndefined();
    expect(hasSupersededSameConversationFollowUpWithStores(dsRestarted, dataDir, 'om_r6521_3_a', {
      successorTurnId: 'om_r6521_3_b',
      historical: true,
    })).toBe(true);

    // 2. Strict negative control — OTHER ATTEMPT: asking for attempt 2 (or 0) when only attempt 1 completed MUST be false!
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_r6521_3_a', {
      successorTurnId: 'om_r6521_3_b',
      successorDispatchAttempt: 2,
      ...outcomeCallbacks,
    })).toBe(false);
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_r6521_3_a', {
      successorTurnId: 'om_r6521_3_b',
      successorDispatchAttempt: 0,
      ...outcomeCallbacks,
    })).toBe(false);

    // 3. Strict negative control — FAILED successor (even if an older attempt 0 had a ledger final!):
    await ledger.execute(
      { larkAppId: APP_LEGACY, sessionId: ds.session.sessionId, turnId: 'om_r6521_3_b_fail', dispatchAttempt: 0 },
      'final', 'fp-r6521-bf0', async () => 'om_r6521_bf0_final',
    );
    await recordTurnOutcome(ds, { turnId: 'om_r6521_3_b_fail', dispatchAttempt: 1, status: 'failed', errorCode: 'provider_error' }, {
      isFinalDelivered: () => false, dataDir,
    });
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_r6521_3_a_fail', {
      successorTurnId: 'om_r6521_3_b_fail',
      ...outcomeCallbacks,
    })).toBe(false);
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_r6521_3_a_fail',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByTurnId: 'om_r6521_3_b_fail',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);
    expect(posted.filter(p => p.turnId === 'om_r6521_3_a_fail')).toHaveLength(1);

    // 4. Strict negative control — OTHER TOPIC: completed attemptful successor in Topic B MUST NOT silence Topic A!
    await ledger.execute(
      { larkAppId: APP_LEGACY, sessionId: ds.session.sessionId, turnId: 'om_r6521_3_b_other', dispatchAttempt: 1 },
      'final', 'fp-r6521-bo1', async () => 'om_r6521_bo1_final',
    );
    await recordTurnOutcome(ds, { turnId: 'om_r6521_3_b_other', dispatchAttempt: 1, status: 'completed' }, {
      isFinalDelivered: () => true, dataDir,
    });
    expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_r6521_3_a_other', {
      successorTurnId: 'om_r6521_3_b_other',
      ...outcomeCallbacks,
    })).toBe(false);
    w.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_r6521_3_a_other',
      status: 'ambiguous',
      errorCode: 'grok_turn_cancelled',
      supersededByTurnId: 'om_r6521_3_b_other',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);
    await vi.advanceTimersByTimeAsync(10);
    const otherTopicPosts = posted.filter(p => p.turnId === 'om_r6521_3_a_other');
    expect(otherTopicPosts).toHaveLength(1);
    expect(otherTopicPosts[0]?.target).toEqual({ mode: 'thread', rootMessageId: 'om_r6521_3_root_a' });
  });

  it('chat-scope plain message promoted into a thread root by a direct reply counts as same-conversation follow-up without firing a bogus structured_turn_aborted card', async () => {
    const ds = createSharedChatSession({
      larkAppId: APP_AGY_LEGACY,
      cliId: 'antigravity',
      scope: 'chat',
      chatId: 'oc_p2p_promote',
      rootMessageId: 'om_session_root',
    });
    // Turn A: top-level plain message (e.g. uploaded Excel file in P2P/group chat).
    beginReplyTargetTurn(ds, undefined, 'om_plain_file', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: false,
      sourceMessageId: 'om_plain_file',
    });
    // Turn B: user replies directly to Turn A, promoting om_plain_file into a thread root.
    beginReplyTargetTurn(ds, 'om_plain_file', 'om_thread_followup', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_thread_followup',
    });
    // Turn C: unrelated thread in the same chat.
    beginReplyTargetTurn(ds, 'om_unrelated_root', 'om_unrelated_thread', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_unrelated_thread',
    });
    // Turn D: native-topic seed. Its target is plain because the seed has
    // thread_id but no root_id; it must not be treated as a top-level message.
    beginReplyTargetTurn(ds, undefined, 'om_native_seed', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_native_seed',
    });
    beginReplyTargetTurn(ds, 'om_native_seed', 'om_native_reply', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_native_reply',
    });
    // Legacy rows predate `inThread`; unknown evidence fails closed.
    ds.session.turnReplyContexts = {
      ...ds.session.turnReplyContexts,
      om_legacy_plain: {
        target: { mode: 'plain', chatId: 'oc_p2p_promote' },
        sourceMessageId: 'om_legacy_plain',
        requesterOpenId: 'ou_user_a',
      },
      om_legacy_thread: {
        target: { mode: 'thread', rootMessageId: 'om_legacy_plain' },
        sourceMessageId: 'om_legacy_thread',
        requesterOpenId: 'ou_user_a',
      },
      om_final_same_a: {
        target: { mode: 'thread', rootMessageId: 'om_final_root' },
        sourceMessageId: 'om_final_same_a',
        requesterOpenId: 'ou_user_a',
      },
      om_final_same_b: {
        target: { mode: 'thread', rootMessageId: 'om_final_root' },
        sourceMessageId: 'om_final_same_b',
        requesterOpenId: 'ou_user_a',
      },
      om_http_thread: {
        target: { mode: 'thread', rootMessageId: 'om_plain_file' },
        sourceMessageId: 'om_http_thread',
        requesterOpenId: 'ou_user_a',
      },
      om_async_thread: {
        target: { mode: 'thread', rootMessageId: 'om_plain_file' },
        sourceMessageId: 'om_async_thread',
        requesterOpenId: 'ou_user_a',
      },
    };
    ds.pendingWaitPromises = new Map([
      ['om_http_thread', { resolve: () => undefined }],
    ]);
    ds.asyncTriggerResults = new Map([
      ['om_async_thread', { status: 'pending' as const, createdAt: Date.now() }],
    ]);
    // Turn E: plain message belonging to a different chatId (cross-chat mismatch).
    ds.session.turnReplyContexts = {
      ...ds.session.turnReplyContexts,
      om_foreign_plain: {
        target: { mode: 'plain', chatId: 'oc_other_chat' },
        sourceMessageId: 'om_foreign_plain',
        requesterOpenId: 'ou_user_a',
      },
      om_foreign_thread: {
        target: { mode: 'thread', rootMessageId: 'om_foreign_plain' },
        sourceMessageId: 'om_foreign_thread',
        requesterOpenId: 'ou_user_a',
      },
    };
    sessionStore.updateSession(ds.session);

    // 1. One-way promotion: plain(om_plain_file) -> thread(root=om_plain_file) is same conversation.
    expect(sameTurnConversation(ds, 'om_plain_file', 'om_thread_followup')).toBe(true);
    // Reverse direction (thread -> plain) MUST remain false.
    expect(sameTurnConversation(ds, 'om_thread_followup', 'om_plain_file')).toBe(false);
    // Unrelated thread root MUST remain false.
    expect(sameTurnConversation(ds, 'om_plain_file', 'om_unrelated_thread')).toBe(false);
    // Native-topic seeds and legacy rows without explicit top-level evidence stay false.
    expect(sameTurnConversation(ds, 'om_native_seed', 'om_native_reply')).toBe(false);
    expect(sameTurnConversation(ds, 'om_legacy_plain', 'om_legacy_thread')).toBe(false);
    // HTTP wait/async program sinks never cover a public Lark turn, even when
    // their frozen destination is the promoted thread root.
    expect(sameTurnConversation(ds, 'om_plain_file', 'om_http_thread')).toBe(false);
    expect(sameTurnConversation(ds, 'om_plain_file', 'om_async_thread')).toBe(false);
    // Mismatched plain chatId MUST remain false.
    expect(sameTurnConversation(ds, 'om_foreign_plain', 'om_foreign_thread')).toBe(false);

    // 2. Antigravity legacy runtime path: thinking_superseded & bridge_head_of_line_dropped
    //    must NOT post a bogus structured_turn_aborted failure card when om_thread_followup is live.
    const worker = bootSession(ds, 'om_plain_file', 'antigravity');
    expect(sendWorkerInput(ds, 'follow-up instructions on file', 'om_thread_followup')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_thread_followup' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_thread_followup' });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds.session.sessionId,
      turnId: 'om_plain_file',
      successorTurnId: 'om_thread_followup',
    } as WorkerToDaemon);
    await drainAsync();
    expect(postedReplies.filter(r => r.turnId === 'om_plain_file' && r.msgType === 'interactive')).toHaveLength(0);

    // Unrelated thread superseding another plain turn MUST still emit the legacy failure card.
    beginReplyTargetTurn(ds, undefined, 'om_plain_other', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: false,
      sourceMessageId: 'om_plain_other',
    });
    sessionStore.updateSession(ds.session);
    expect(sendWorkerInput(ds, 'other plain msg', 'om_plain_other')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_plain_other' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_plain_other' });
    expect(sendWorkerInput(ds, 'unrelated topic msg', 'om_unrelated_thread')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_unrelated_thread' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_unrelated_thread' });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds.session.sessionId,
      turnId: 'om_plain_other',
      successorTurnId: 'om_unrelated_thread',
    } as WorkerToDaemon);
    await drainAsync();
    expect(postedReplies.filter(r => r.turnId === 'om_plain_other' && r.msgType === 'interactive')).toHaveLength(1);

    // 3. Codex App superseded head accepts plain -> own thread root, while steer policy stays serial.
    const headEntry = {
      dispatchId: 'd_head',
      turnId: 'om_plain_file',
      replyTarget: { mode: 'plain' as const, chatId: 'oc_p2p_promote' },
      requesterOpenId: 'ou_user_a',
    } as any;
    const threadFollowUpEntry = {
      dispatchId: 'd_next',
      turnId: 'om_thread_followup',
      replyTarget: { mode: 'thread' as const, rootMessageId: 'om_plain_file' },
      requesterOpenId: 'ou_user_a',
    } as any;
    expect(codexAppSupersededHeadMatchesSuccessor(ds, headEntry, threadFollowUpEntry)).toBe(true);
    expect(codexAppSupersededHeadMatchesSuccessor(ds, threadFollowUpEntry, headEntry)).toBe(false);
    const nativeSeedEntry = {
      ...headEntry,
      turnId: 'om_native_seed',
    };
    const nativeReplyEntry = {
      ...threadFollowUpEntry,
      turnId: 'om_native_reply',
      replyTarget: { mode: 'thread' as const, rootMessageId: 'om_native_seed' },
    };
    const legacyPlainEntry = {
      ...headEntry,
      turnId: 'om_legacy_plain',
    };
    const legacyThreadEntry = {
      ...threadFollowUpEntry,
      turnId: 'om_legacy_thread',
      replyTarget: { mode: 'thread' as const, rootMessageId: 'om_legacy_plain' },
    };
    expect(codexAppSupersededHeadMatchesSuccessor(ds, nativeSeedEntry, nativeReplyEntry)).toBe(false);
    expect(codexAppSupersededHeadMatchesSuccessor(ds, legacyPlainEntry, legacyThreadEntry)).toBe(false);
    ds.session.codexAppDispatchLedger = [headEntry];
    expect(scopeCodexAppSteerPolicyForSession(ds, { codexAppSteerable: true }, threadFollowUpEntry))
      .toEqual({ codexAppReceiveSteer: true });

    // 4. Final borrowing requires exact destination. A promoted plain->thread
    //    conversation proves follow-up coverage, but not that the predecessor's
    //    final was delivered into the new thread. Exact same-thread pairs still pass.
    expect(isSupersededFinalDeliveryEligible(ds, {
      turnId: 'om_thread_followup',
      supersededFinalDelivered: true,
      supersededFinalSourceTurnId: 'om_plain_file',
      status: 'completed',
      hasOwnFinal: false,
      requiresReplyUnanswered: false,
      hasOwnFinalCard: false,
    })).toBe(false);
    expect(isSupersededFinalDeliveryEligible(ds, {
      turnId: 'om_plain_file',
      supersededFinalDelivered: true,
      supersededFinalSourceTurnId: 'om_thread_followup',
      status: 'completed',
      hasOwnFinal: false,
      requiresReplyUnanswered: false,
      hasOwnFinalCard: false,
    })).toBe(false);
    expect(isSupersededFinalDeliveryEligible(ds, {
      turnId: 'om_final_same_b',
      supersededFinalDelivered: true,
      supersededFinalSourceTurnId: 'om_final_same_a',
      status: 'completed',
      hasOwnFinal: false,
      requiresReplyUnanswered: false,
      hasOwnFinalCard: false,
    })).toBe(true);
    expect(isSupersededFinalDeliveryEligible(ds, {
      turnId: 'om_plain_file',
      supersededFinalDelivered: true,
      supersededFinalSourceTurnId: 'om_unrelated_thread',
      status: 'completed',
      hasOwnFinal: false,
      requiresReplyUnanswered: false,
      hasOwnFinalCard: false,
    })).toBe(false);

    ds.session.turnReplyContexts = {
      ...ds.session.turnReplyContexts,
      om_thread_cross_chat: {
        target: { mode: 'thread', rootMessageId: 'om_plain_file' },
        sourceMessageId: 'om_thread_cross_chat',
        requesterOpenId: 'ou_user_a',
        crossChatOrigin: {
          sourceChatId: 'oc_source_group',
          followedChatId: 'oc_p2p_promote',
          followedRootMessageId: 'om_plain_file',
        },
      },
    };
    sessionStore.updateSession(ds.session);
    expect(sameTurnConversation(ds, 'om_plain_file', 'om_thread_cross_chat')).toBe(false);
    expect(codexAppSupersededHeadMatchesSuccessor(ds, headEntry, {
      ...threadFollowUpEntry,
      turnId: 'om_thread_cross_chat',
    })).toBe(false);
  });

  it('native-topic seed recorded as plain with inThread=true keeps the legacy interruption card', async () => {
    const ds = createSharedChatSession({
      larkAppId: APP_AGY_LEGACY,
      cliId: 'antigravity',
      scope: 'chat',
      chatId: 'oc_native_seed',
    });
    beginReplyTargetTurn(ds, undefined, 'om_native_seed', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_native_seed',
    });
    const worker = bootSession(ds, 'om_native_seed', 'antigravity');
    beginReplyTargetTurn(ds, 'om_native_seed', 'om_native_reply', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_native_reply',
    });
    sessionStore.updateSession(ds.session);
    expect(sendWorkerInput(ds, 'reply inside native topic', 'om_native_reply')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_native_reply' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_native_reply' });
    await drainAsync();
    postedReplies = [];

    worker.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds.session.sessionId,
      turnId: 'om_native_seed',
      successorTurnId: 'om_native_reply',
    } as WorkerToDaemon);
    await drainAsync();
    expect(postedReplies.filter(r => r.turnId === 'om_native_seed' && r.msgType === 'interactive')).toHaveLength(1);
  });

  it('program-only HTTP successor cannot suppress the public turn interruption card', async () => {
    const ds = createSharedChatSession({
      larkAppId: APP_AGY_LEGACY,
      cliId: 'antigravity',
      scope: 'chat',
      chatId: 'oc_http_sink_promote',
    });
    beginReplyTargetTurn(ds, undefined, 'om_public_plain', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: false,
      sourceMessageId: 'om_public_plain',
    });
    const worker = bootSession(ds, 'om_public_plain', 'antigravity');
    beginReplyTargetTurn(ds, 'om_public_plain', 'om_http_wait_thread', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_http_wait_thread',
    });
    ds.pendingWaitPromises = new Map([
      ['om_http_wait_thread', { resolve: () => undefined }],
    ]);
    sessionStore.updateSession(ds.session);

    worker.emit('message', {
      type: 'thinking_superseded',
      sessionId: ds.session.sessionId,
      turnId: 'om_public_plain',
      successorTurnId: 'om_http_wait_thread',
    } as WorkerToDaemon);
    await drainAsync();
    expect(postedReplies.filter(r => r.turnId === 'om_public_plain' && r.msgType === 'interactive')).toHaveLength(1);
  });

  it('historical replay uses durable non-Lark ledger sinks after HTTP memory maps are gone', () => {
    for (const sink of ['http_wait', 'http_async'] as const) {
      const ds = createSharedChatSession({
        larkAppId: APP_AGY_LEGACY,
        cliId: 'antigravity',
        scope: 'chat',
        chatId: `oc_ledger_sink_${sink}`,
      });
      const plainTurnId = `om_ledger_plain_${sink}`;
      const threadTurnId = `om_ledger_thread_${sink}`;
      beginReplyTargetTurn(ds, undefined, plainTurnId, new Date().toISOString(), {
        senderOpenId: 'ou_user_a',
        inThread: false,
        sourceMessageId: plainTurnId,
      });
      beginReplyTargetTurn(ds, plainTurnId, threadTurnId, new Date().toISOString(), {
        senderOpenId: 'ou_user_a',
        inThread: true,
        sourceMessageId: threadTurnId,
      });
      ds.session.codexAppDispatchLedger = [{
        dispatchId: `d_${sink}`,
        turnId: threadTurnId,
        state: 'accepted',
        content: 'HTTP-only successor',
        deliverySink: sink,
      }] as any;
      sessionStore.updateSession(ds.session);

      expect(ds.pendingWaitPromises?.size ?? 0).toBe(0);
      expect(ds.asyncTriggerResults?.size ?? 0).toBe(0);
      expect(sameTurnConversation(ds, plainTurnId, threadTurnId)).toBe(false);
      expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, plainTurnId, {
        successorTurnId: threadTurnId,
        successorObservedInTranscript: true,
        historical: true,
      })).toBe(false);
    }
  });

  it('settled HTTP successor remains non-public after ledger and memory maps are gone', () => {
    for (const sink of ['http_wait', 'http_async'] as const) {
      const ds = createSharedChatSession({
        larkAppId: APP_AGY_LEGACY,
        cliId: 'antigravity',
        scope: 'chat',
        chatId: `oc_settled_sink_${sink}`,
      });
      const plainTurnId = `om_settled_plain_${sink}`;
      const threadTurnId = `om_settled_thread_${sink}`;
      beginReplyTargetTurn(ds, undefined, plainTurnId, new Date().toISOString(), {
        senderOpenId: 'ou_user_a',
        inThread: false,
        sourceMessageId: plainTurnId,
      });
      if (sink === 'http_wait') {
        ds.pendingWaitPromises = new Map([[threadTurnId, { resolve: () => undefined }]]);
      } else {
        ds.asyncTriggerResults = new Map([[threadTurnId, { status: 'pending' as const, createdAt: Date.now() }]]);
      }
      beginReplyTargetTurn(ds, plainTurnId, threadTurnId, new Date().toISOString(), {
        senderOpenId: 'ou_user_a',
        inThread: true,
        sourceMessageId: threadTurnId,
      });

      ds.pendingWaitPromises?.clear();
      ds.asyncTriggerResults?.clear();
      ds.session.codexAppDispatchLedger = [];
      sessionStore.updateSession(ds.session);

      expect(ds.session.turnReplyContexts?.[threadTurnId]?.deliverySink).toBe(sink);
      expect(sameTurnConversation(ds, plainTurnId, threadTurnId)).toBe(false);
      expect(hasSupersededSameConversationFollowUpWithStores(ds, dataDir, plainTurnId, {
        successorTurnId: threadTurnId,
        successorObservedInTranscript: true,
        historical: true,
      })).toBe(false);
    }
  });

  it('uses the selected/latest ledger attempt sink rather than an older suppressed attempt', () => {
    const ds = createSharedChatSession({
      larkAppId: APP_CODEX_APP,
      cliId: 'codex-app',
      scope: 'chat',
      chatId: 'oc_attempt_sink',
    });
    const plainTurnId = 'om_attempt_plain';
    const threadTurnId = 'om_attempt_thread';
    beginReplyTargetTurn(ds, undefined, plainTurnId, new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: false,
      sourceMessageId: plainTurnId,
    });
    beginReplyTargetTurn(ds, plainTurnId, threadTurnId, new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: threadTurnId,
    });
    ds.session.codexAppDispatchLedger = [
      {
        dispatchId: 'd_attempt_1',
        turnId: threadTurnId,
        state: 'accepted',
        content: 'older suppressed attempt',
        deliverySink: 'suppressed',
        dispatchAttempt: 1,
      },
      {
        dispatchId: 'd_attempt_2',
        turnId: threadTurnId,
        state: 'accepted',
        content: 'newer Lark attempt',
        deliverySink: 'lark',
        dispatchAttempt: 2,
      },
    ] as any;
    sessionStore.updateSession(ds.session);

    expect(sameTurnConversation(ds, plainTurnId, threadTurnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sameTurnConversation(ds, plainTurnId, threadTurnId)).toBe(true);
    expect(sameTurnConversation(ds, plainTurnId, threadTurnId, { dispatchAttempt: 1 })).toBe(false);

    // After ledger cleanup, the turn-level context only proves attempt 2.
    ds.session.codexAppDispatchLedger = [];
    const context = ds.session.turnReplyContexts?.[threadTurnId];
    if (context) {
      context.deliverySink = 'lark';
      context.deliverySinkAttempt = 2;
    }
    expect(sameTurnConversation(ds, plainTurnId, threadTurnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sameTurnConversation(ds, plainTurnId, threadTurnId)).toBe(true);
    expect(sameTurnConversation(ds, plainTurnId, threadTurnId, { dispatchAttempt: 1 })).toBe(false);
  });

  it('does not let an old suppressed attempt pass through the exact-destination fast path', () => {
    const ds = createSharedChatSession({
      larkAppId: APP_UNIFIED,
      cliId: 'codex',
      scope: 'chat',
      chatId: 'oc_exact_attempt_sink',
    });
    beginReplyTargetTurn(ds, 'om_exact_root', 'om_exact_a', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_exact_a',
    });
    beginReplyTargetTurn(ds, 'om_exact_root', 'om_exact_b', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_exact_b',
    });
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'd1', turnId: 'om_exact_b', state: 'accepted', content: 'suppressed', deliverySink: 'suppressed', dispatchAttempt: 1 },
      { dispatchId: 'd2', turnId: 'om_exact_b', state: 'accepted', content: 'lark', deliverySink: 'lark', dispatchAttempt: 2 },
    ] as any;

    expect(sameTurnConversation(ds, 'om_exact_a', 'om_exact_b', { dispatchAttempt: 1 })).toBe(false);
    expect(sameTurnConversation(ds, 'om_exact_a', 'om_exact_b', { dispatchAttempt: 2 })).toBe(true);

    ds.session.codexAppDispatchLedger = [];
    const exactContext = ds.session.turnReplyContexts?.['om_exact_b'];
    if (exactContext) {
      exactContext.deliverySink = 'lark';
      exactContext.deliverySinkAttempt = 2;
    }
    expect(sameTurnConversation(ds, 'om_exact_a', 'om_exact_b', { dispatchAttempt: 1 })).toBe(false);
    expect(sameTurnConversation(ds, 'om_exact_a', 'om_exact_b', { dispatchAttempt: 2 })).toBe(true);
  });

  it('reads attempt-scoped suppression for non-Codex CLIs', () => {
    const ds = createSharedChatSession({
      larkAppId: APP_AGY_LEGACY,
      cliId: 'antigravity',
      scope: 'chat',
      chatId: 'oc_agy_suppressed',
    });
    beginReplyTargetTurn(ds, undefined, 'om_supp_plain', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: false,
      sourceMessageId: 'om_supp_plain',
    });
    beginReplyTargetTurn(ds, 'om_supp_plain', 'om_supp_thread', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_supp_thread',
    });
    ds.suppressedFinalOutputTurns = new Map([['om_supp_thread', 1]]);

    expect(sameTurnConversation(ds, 'om_supp_plain', 'om_supp_thread', { dispatchAttempt: 1 })).toBe(false);
  });

  it('does not treat doc-comment and HTTP-wait sinks as the same destination', () => {
    const ds = createSharedChatSession({
      larkAppId: APP_CODEX_APP,
      cliId: 'codex-app',
      scope: 'chat',
      chatId: 'oc_consumer_sinks',
    });
    beginReplyTargetTurn(ds, 'om_shared_root', 'om_doc_turn', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_doc_turn',
    });
    beginReplyTargetTurn(ds, 'om_shared_root', 'om_http_turn', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_http_turn',
    });
    ds.session.codexAppDispatchLedger = [{
      dispatchId: 'd_doc',
      turnId: 'om_doc_turn',
      state: 'accepted',
      content: 'doc comment',
      deliverySink: 'doc_comment',
    }] as any;
    ds.pendingWaitPromises = new Map([['om_http_turn', { resolve: () => undefined }]]);

    expect(sameTurnConversation(ds, 'om_doc_turn', 'om_http_turn')).toBe(false);
  });

  it('clears durable context sink when ledger rollback removes the only attempt', () => {
    const ds = createSharedChatSession({
      larkAppId: APP_CODEX_APP,
      cliId: 'codex-app',
      scope: 'chat',
      chatId: 'oc_rollback_sink',
    });
    beginReplyTargetTurn(ds, undefined, 'om_rollback_turn', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: false,
      sourceMessageId: 'om_rollback_turn',
    });
    const context = ds.session.turnReplyContexts?.['om_rollback_turn'];
    if (context) {
      context.deliverySink = 'suppressed';
      context.deliverySinkAttempt = 1;
    }
    ds.session.codexAppDispatchLedger = [];

    syncTurnDeliverySinkFromLedger(ds, 'om_rollback_turn', { dispatchAttempt: 1 });

    expect(context?.deliverySink).toBeUndefined();
    expect(context?.deliverySinkAttempt).toBeUndefined();
  });

  it('top-level predecessor final is not marked as externalFinal for a promoted thread successor', async () => {
    const ds = createSharedChatSession({
      larkAppId: APP_UNIFIED,
      cliId: 'codex',
      scope: 'chat',
      chatId: 'oc_final_promote',
    });
    beginReplyTargetTurn(ds, undefined, 'om_plain_final', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: false,
      sourceMessageId: 'om_plain_final',
    });
    const worker = bootSession(ds, 'om_plain_final', 'codex');
    beginReplyTargetTurn(ds, 'om_plain_final', 'om_thread_final', new Date().toISOString(), {
      senderOpenId: 'ou_user_a',
      inThread: true,
      sourceMessageId: 'om_thread_final',
    });
    sessionStore.updateSession(ds.session);
    expect(sendWorkerInput(ds, 'follow-up in promoted thread', 'om_thread_final')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_thread_final' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_thread_final' });

    const store = new TurnReplyCardStore(dataDir);
    await updateTurnReplyCard(ds, 'om_thread_final', { kind: 'start' }, async () => 'om_card_thread_final');

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_thread_final',
      status: 'completed',
      supersededFinalDelivered: true,
      supersededFinalSourceTurnId: 'om_plain_final',
    } satisfies Extract<WorkerToDaemon, { type: 'turn_terminal' }>);

    await waitForCardPhase(ds, 'om_thread_final', 'completed');
    const record = store.read(replyCardKey(ds, 'om_thread_final'));
    expect(record?.externalFinal).toBeFalsy();
  });
});
