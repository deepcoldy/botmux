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
import * as workerBudget from '../src/core/worker-budget.js';
import * as persistentBackend from '../src/core/persistent-backend.js';
import * as sessionController from '../src/core/session-controller.js';
import {
  initWorkerPool,
  setActiveSessionsRegistry,
  forkWorker,
  sendWorkerInput,
  __testOnly_resetTurnTerminalReportingClis,
  resumeExecutionCapacityQueue,
} from '../src/core/worker-pool.js';
import {
  hasSupersededSameConversationFollowUpWithStores,
  isLocalOrMaintenanceTurnId,
  sameTurnConversation,
} from '../src/core/superseded-turn-origin.js';
import * as sessionStore from '../src/services/session-store.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { formatBoardTurnId } from '../src/core/decision-board/model.js';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import type { CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { uncollectedTurnsNeedingNotice } from '../src/services/structured-uncollected-notice.js';
import {
  mergeQueuedCliInput,
  pendingInputAllowsTypeAhead,
  pendingInputMayFlush,
  promoteInteractiveInputPastSchedules,
  shouldStopPendingBatch,
  visibleTurnInputAllowsTypeAhead,
  type PendingCliInput,
} from '../src/utils/pending-input-queue.js';
import { programStatusBlockHoldsTypeAhead } from '../src/core/program-status-gate.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

const APP_AGY_LEGACY = 'app_steward_agy_legacy';
const APP_AGY_UNIFIED = 'app_steward_agy_unified';
const APP_GROK_UNIFIED = 'app_steward_grok_unified';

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
let patchedCards: Array<{ messageId: string; content: string }>;

function makeWorkerChild(): ChildProcess & EventEmitter {
  return Object.assign(new EventEmitter(), {
    killed: false,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn((_msg: unknown, cb?: (err?: Error | null) => void) => {
      cb?.(null);
      return true;
    }),
    kill: vi.fn(() => true),
    pid: 46120,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  }) as unknown as ChildProcess & EventEmitter;
}

async function drainAsync(ticks = 15): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function createStewardSession(opts: {
  larkAppId: string;
  cliId?: string;
  scope?: 'chat' | 'thread';
  chatType?: 'group' | 'p2p';
  chatId?: string;
  rootMessageId?: string;
}): DaemonSession {
  const scope = opts.scope ?? 'chat';
  const chatType = opts.chatType ?? 'group';
  const chatId = opts.chatId ?? (chatType === 'p2p' ? 'oc_steward_p2p' : 'oc_steward_group');
  const rootMessageId = opts.rootMessageId ?? (scope === 'chat' ? chatId : 'om_steward_thread_root');
  const session = sessionStore.createSession(chatId, rootMessageId, 'steward session test', chatType, scope, {
    freezeCreator: true,
    creatorFacts: {
      receiverBot: opts.larkAppId,
      kind: 'person',
      stableId: 'ou_owner',
      source: 'im',
      evidenceId: rootMessageId,
    },
  });
  session.larkAppId = opts.larkAppId;
  session.cliId = opts.cliId ?? 'antigravity';
  session.creatorOpenId = 'ou_owner';
  session.ownerOpenId = 'ou_owner';
  session.backendType = 'hc';
  sessionStore.updateSession(session);
  const ds = {
    session,
    worker: null,
    larkAppId: opts.larkAppId,
    chatId,
    chatType,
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

function makeHistoricalController(ds: DaemonSession, turnId: string) {
  const contractWorker = { workerId: 'w-prev', generation: 1 };
  const context = {
    version: 2 as const,
    session: { appId: ds.larkAppId, sessionId: ds.session.sessionId },
    producer: contractWorker,
    bindingId: `bind-${turnId}`,
    eventId: `w-prev:${turnId}`,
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

function createWorkerQueueHarness(opts: {
  cliId?: string;
  runnerFramedInput?: boolean;
  activeTurnId?: string;
  isPromptReady?: boolean;
}) {
  const cliId = opts.cliId ?? 'antigravity';
  const caller = { requestUserOpenId: 'ou_owner', requestLarkAppId: APP_AGY_LEGACY, senderType: 'user' as const };
  const base = workerSubmitHarness();
  const { scope } = base;
  const authority = scope.activeTurnAuthority as ActiveTurnAuthority;
  authority.clear();
  if (opts.activeTurnId) {
    authority.reserve({ turnId: opts.activeTurnId, caller });
    authority.markStarted({ turnId: opts.activeTurnId, caller });
  }
  const writtenTurns: string[] = [];
  const emittedTerminals = new Set<string>();
  scope.pendingMessages.length = 0;
  Object.assign(scope, {
    isPromptReady: opts.isPromptReady ?? false,
    durableTurnInFlight: false,
    webTerminalInputWireDirty: () => false,
    fatalWorkerErrorPending: false,
    lastInitConfig: { cliId, sessionId: 'sid-steward' },
    effectiveBackendType: 'tmux',
    isRemoteBackendType: (id: string) => ['riff', 'mojo', 'remote-runner'].includes(id),
    crossPrincipalIsolationOn: () => false,
    codexBridgeFallbackActive: () => false,
    piSubmitReadyGate: { shouldHold: () => false },
    pendingInputMayFlush,
    pendingInputAllowsTypeAhead,
    promoteInteractiveInputPastSchedules,
    programStatusBlockHoldsTypeAhead,
    shouldStopPendingBatch,
    visibleTurnInputAllowsTypeAhead,
    waitsForVisibleTurnOnly: () => false,
    visibleTurnClosed: () => false,
    visibleTurnHeadAdmissible: () => false,
    parseScheduledTurnId: () => null,
    bridgeQueue: { peek: () => [], cliQueueDrained: vi.fn() },
    inflightInputs: { onWrite: vi.fn(), forget: vi.fn(), retire: vi.fn(), onTurnComplete: vi.fn(), takeStartedCarryOver: () => [] },
    traexNativeContinuation: { notePromptReady: vi.fn() },
    stuckDetector: { arm: vi.fn(), disarm: vi.fn() },
    consecutiveInWorkerRestarts: 0,
    awaitingFirstPrompt: false,
    firstPromptTimeoutRestartGeneration: undefined,
    reattachOpenTurnGate: false,
    kimiActivityObserver: null,
    codexAutoUpgrade: null,
    codexUpgradeTimer: null,
    persistCodexRunnerBuildOnReady: false,
    antigravityPendingTasks: false,
    hasLiveAntigravityPendingTasks: () => Boolean(scope.antigravityPendingTasks),
    preserveActiveTurnAuthorityForReady: false,
    hasStructuredLifecycleBlock: () => false,
    nativeSessionForkPending: () => false,
    holdForNativeSessionFork: () => false,
    releaseInterruptedStructuredBridgeOnFirstPrompt: () => {},
    spawnArgvInitialPromptBusy: false,
    spawnArgvNeedsWorkingSeed: false,
    queuedTurnAdvanceConsumedForPrompt: undefined,
    ptyOutputGeneration: { snapshot: () => 1 },
    promptReadyEdges: 0,
    decideQueuedReadyTransition,
    backgroundTaskTracker: { pendingTurnAgents: () => 0 },
    freshnessInputQueue: {
      onPromptReady: vi.fn(),
      takeNormal: () => scope.pendingMessages.shift(),
    },
    idleDetector: {
      ...scope.idleDetector,
      adoptPromptReady: vi.fn(),
      reset: vi.fn(),
    },
    traexFirstPromptViewportRejects: () => false,
    currentPostTerminalInputFence: () => false,
    spawnArgvTurnStartGateHolds: () => false,
    syncQueuedTurnsFromMarkerDisk: () => false,
    shouldFlushInjectionsFirst: () => false,
    retireStartedCarryForConfirmedPrompt: vi.fn(),
    stopStructuredStartGraceRecheck: vi.fn(),
    stopBusyPatternIdleProbe: vi.fn(),
    judgeClaudeBridgeTurn: vi.fn(),
    settleSessionRenameOnPrompt: vi.fn(),
    releaseRawInputRestartGate: vi.fn(),
    maybeEmitWorkflowTranscriptOutput: vi.fn(),
    refreshBackgroundWait: vi.fn(),
    settleRestartAttemptOnReady: vi.fn(),
    publishScreenStatus: vi.fn(),
    classifyUsageLimitWithNativeEvidence: () => ({ status: 'idle' as const }),
    projectedRuntimeScreenStatus: () => 'idle' as const,
    backgroundWaitPayload: () => ({}),
    modelRequestPayload: () => ({}),
    releaseActiveTurnAuthority: vi.fn((_reason: string, target?: { turnId?: string; dispatchAttempt?: number }) => {
      if (target?.turnId) {
        const snap = authority.snapshot();
        if (snap?.turnId !== target.turnId || snap?.dispatchAttempt !== target.dispatchAttempt) return false;
      }
      return authority.clear() !== undefined;
    }),
    beginCliWriteCycle: vi.fn(() => { scope.isPromptReady = false; }),
    scheduleBusyPatternIdleProbe: vi.fn(),
    resetFinalTransitionRetryBackoff: vi.fn(),
    stampMojoTurnMark: vi.fn(),
    settleSubmission: () => {},
    settleFailedTurnRewindOffQueue: () => {},
    putBackStoppedRewindCutBeforeWrites: () => false,
    failedTurnRewindWriteEdge: () => 'proceed',
    traexNativeStartupInputIsPending: () => false,
    traexFirstInputAdmissionPending: false,
    traexNativeStartupInputPending: false,
    traexQuestionBridgeActive: () => false,
    traexQuestionDeliveryOwnsInput: () => false,
    sessionInputBlocksDeliveryNow: () => false,
    bareShellLaunchBlocked: false,
    isSettlingFirstFlush: false,
    awaitingPostSessionStartPromptEvidence: false,
    initialInputOwnershipPending: false,
    ambiguousSubmissionRecoveryHold: null,
    remoteRunnerRecoveredTurnInFlight: false,
    openingInputBoxSettled: true,
    recoverSessionRenameAfterPersistentReattach: () => false,
    admitTraexCatalogModelBeforeInput: () => false,
    recordStructuredInput: () => {},
    markOrdinaryImInputCommitted: () => {},
    sendCliInputBacklog: () => {},
    structuredTurnsWithSubmitNotice: new Set<string>(),
    resolveAntigravityProofTranscriptPath: () => undefined,
    resolveAntigravityTranscriptPath: () => undefined,
    armAntigravityCotForTurn: () => {},
    shouldPreserveAntigravitySubmittedTurn: () => false,
    applyAuthoritativeAntigravitySessionId: () => {},
    currentTurnHasFinalEvidence: () => false,
    currentBotmuxTurnId: opts.activeTurnId,
    currentBotmuxDispatchAttempt: undefined,
    currentBotmuxCallerOpenId: 'ou_owner',
    turnTerminalEmitted: (id: string) => emittedTerminals.has(id),
    settledAbsorbedTurnsByKey: new Map(),
    settledAbsorbedKey: (id: string, attempt?: number) => `${id}:${attempt ?? ''}`,
    markTurnRetired: (turnId: string) => { scope.retiredTurnIds.add(turnId); },
    setCaptureIdentity: (turnId?: string, dispatchAttempt?: number, callerOpenId?: string) => {
      scope.currentBotmuxTurnId = turnId;
      scope.currentBotmuxDispatchAttempt = dispatchAttempt;
      scope.currentBotmuxCallerOpenId = callerOpenId;
    },
    markActiveTurnStarted: (item: PendingCliInput) => {
      if (!item.turnId) return;
      const id = {
        turnId: item.turnId,
        ...(item.dispatchAttempt !== undefined ? { dispatchAttempt: item.dispatchAttempt } : {}),
        ...(item.trustedCaller ? { caller: item.trustedCaller } : {}),
      };
      authority.clear();
      authority.reserve(id);
      authority.markStarted(id);
    },
    renderer: {
      markNewTurn: vi.fn(),
      snapshot: () => ({ content: '>' }),
      rawSnapshot: () => '>',
    },
    cliAdapter: {
      id: cliId,
      reliableTurnTerminal: true,
      runnerFramedInput: opts.runnerFramedInput === true,
      writeInput: vi.fn(async (_be: unknown, text: string) => {
        writtenTurns.push(text);
        return { submitted: true };
      }),
    },
    cliName: () => 'Antigravity',
  });
  scope.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', scope);
  scope.privateTurnBlocksSuccessor = loadWorkerFunction('privateTurnBlocksSuccessor', scope);
  scope.activeTurnBlocks = loadWorkerFunction('activeTurnBlocks', scope);
  scope.programStatusBlockedHoldsTypeAhead = loadWorkerFunction('programStatusBlockedHoldsTypeAhead', scope);
  scope.promotePendingHumanInterruption = loadWorkerFunction('promotePendingHumanInterruption', scope);
  scope.flushPending = loadWorkerFunction('flushPending', scope);
  scope.markPromptReady = loadWorkerFunction('markPromptReady', scope);
  return { scope, caller, writtenTurns, emittedTerminals, authority };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-steward-board-'));
  originalDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  sessions.clear();
  postedReplies = [];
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
  vi.spyOn(botRegistry, 'getBotClient').mockReturnValue({
    request: vi.fn(async () => ({ code: 0, data: {} })),
  } as any);

  for (const [appId, cfg] of [
    [APP_AGY_LEGACY, { larkAppId: APP_AGY_LEGACY, larkAppSecret: 'sec', cliId: 'antigravity', replyCardMode: 'legacy' }],
    [APP_AGY_UNIFIED, { larkAppId: APP_AGY_UNIFIED, larkAppSecret: 'sec', cliId: 'antigravity', replyCardMode: 'unified' }],
    [APP_GROK_UNIFIED, { larkAppId: APP_GROK_UNIFIED, larkAppSecret: 'sec', cliId: 'grok', replyCardMode: 'unified', cotEnabled: true }],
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
  for (const appId of [APP_AGY_LEGACY, APP_AGY_UNIFIED, APP_GROK_UNIFIED]) {
    sessionStore.init(appId);
  }
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('Antigravity steward Decision Board turn serialization and failure-card guards', () => {
  it('holds board:* hints and batches behind an active Antigravity PTY user turn until prompt-ready', async () => {
    for (const boardTurnId of [`board:${APP_AGY_LEGACY}:hint-1-0`, formatBoardTurnId(APP_AGY_LEGACY, 42)]) {
      const { scope, caller, writtenTurns } = createWorkerQueueHarness({
        cliId: 'antigravity',
        activeTurnId: 'om_user_active',
        isPromptReady: false,
      });
      scope.pendingMessages.push({
        turnId: boardTurnId,
        content: `payload:${boardTurnId}`,
        ...(!boardTurnId.includes(':hint-') ? { trustedCaller: caller } : {}),
      });

      await scope.flushPending();
      expect(writtenTurns).toEqual([]);
      expect(scope.pendingMessages.map((m: PendingCliInput) => m.turnId)).toEqual([boardTurnId]);
      expect(scope.queuedTypeAheadTurns).toEqual([]);

      scope.markPromptReady('quiescence');
      await drainAsync(3);
      expect(writtenTurns).toEqual([`payload:${boardTurnId}`]);
      expect(scope.pendingMessages).toEqual([]);
      expect(scope.queuedTypeAheadTurns).toEqual([]);
    }
  });

  it('holds human om_* turns (and skips schedule-prefix promotion) while an Antigravity PTY board:* turn is active', async () => {
    const activeBoardId = formatBoardTurnId(APP_AGY_LEGACY, 99);
    const { scope, caller, writtenTurns } = createWorkerQueueHarness({
      cliId: 'antigravity',
      activeTurnId: activeBoardId,
      isPromptReady: false,
    });
    const scheduleItem: PendingCliInput = {
      turnId: 'schedule:patrol:run-1',
      content: 'scheduled-patrol',
      queueAfterActiveTurn: true,
      trustedCaller: { ...caller, source: 'schedule_creator' },
    };
    const humanItem: PendingCliInput = {
      turnId: 'om_owner_followup',
      content: 'owner-followup',
      trustedCaller: caller,
    };
    scope.pendingMessages.push(scheduleItem, humanItem);

    await scope.flushPending();
    expect(writtenTurns).toEqual([]);
    expect(scope.pendingMessages.map((m: PendingCliInput) => m.turnId)).toEqual([
      'schedule:patrol:run-1',
      'om_owner_followup',
    ]);

    scope.markPromptReady('quiescence');
    await drainAsync(3);
    expect(writtenTurns).toEqual(['scheduled-patrol', 'owner-followup']);
    expect(scope.pendingMessages).toEqual([]);
  });

  it('keeps board:* <-> om_* held across quiet markPromptReady while antigravityPendingTasks is true, and clears board:* context after prompt_ready settlement', async () => {
    // 1. Active om_* waiting on background task/subagent holds queued board:* across quiescence
    const hUserBg = createWorkerQueueHarness({
      cliId: 'antigravity',
      activeTurnId: 'om_active_bg',
      isPromptReady: false,
    });
    hUserBg.scope.antigravityPendingTasks = true;
    hUserBg.scope.pendingMessages.push({
      turnId: `board:${APP_AGY_LEGACY}:hint-4-0`,
      content: 'board-hint-during-bg',
    });
    hUserBg.scope.markPromptReady('quiescence');
    await drainAsync(3);
    expect(hUserBg.writtenTurns).toEqual([]);
    expect(hUserBg.authority.snapshot()?.turnId).toBe('om_active_bg');
    expect(hUserBg.scope.isPromptReady).toBe(false);

    hUserBg.scope.antigravityPendingTasks = false;
    hUserBg.scope.markPromptReady('quiescence');
    await drainAsync(3);
    expect(hUserBg.writtenTurns).toEqual(['board-hint-during-bg']);
    expect(hUserBg.authority.snapshot()?.turnId).toBe(`board:${APP_AGY_LEGACY}:hint-4-0`);

    // 2. Active board:* waiting on background task holds queued om_* across quiescence,
    //    and once settled via markPromptReady without emitTurnTerminal, a subsequent
    //    authority-less Web Terminal busy turn is NOT wedged by sticky currentBotmuxTurnId.
    const boardBgId = formatBoardTurnId(APP_AGY_LEGACY, 55);
    const hBoardBg = createWorkerQueueHarness({
      cliId: 'antigravity',
      activeTurnId: boardBgId,
      isPromptReady: false,
    });
    hBoardBg.scope.antigravityPendingTasks = true;
    hBoardBg.scope.pendingMessages.push({
      turnId: 'om_owner_during_bg',
      content: 'owner-during-board-bg',
      trustedCaller: hBoardBg.caller,
    });
    hBoardBg.scope.markPromptReady('quiescence');
    await drainAsync(3);
    expect(hBoardBg.writtenTurns).toEqual([]);
    expect(hBoardBg.authority.snapshot()?.turnId).toBe(boardBgId);

    // Settle boardBgId with empty queue via markPromptReady (no emitTurnTerminal)
    hBoardBg.scope.pendingMessages.length = 0;
    hBoardBg.scope.antigravityPendingTasks = false;
    hBoardBg.scope.markPromptReady('quiescence');
    await drainAsync(2);
    expect(hBoardBg.authority.snapshot()).toBeUndefined();
    expect(hBoardBg.scope.currentBotmuxTurnId).toBe(boardBgId);

    // Operator starts a local Web Terminal turn (isPromptReady = false, no BotMux authority)
    hBoardBg.scope.isPromptReady = false;
    hBoardBg.scope.pendingMessages.push(
      {
        turnId: 'schedule:patrol:run-2',
        content: 'scheduled-2',
        queueAfterActiveTurn: true,
        trustedCaller: { ...hBoardBg.caller, source: 'schedule_creator' },
      },
      {
        turnId: 'om_urgent_human',
        content: 'urgent-human-interrupt',
        trustedCaller: hBoardBg.caller,
      },
    );
    await hBoardBg.scope.flushPending();
    expect(hBoardBg.writtenTurns).toEqual(['urgent-human-interrupt']);
    expect(hBoardBg.scope.pendingMessages.map((m: PendingCliInput) => m.turnId)).toEqual(['schedule:patrol:run-2']);
  });

  it('stops Antigravity PTY batching at board:* boundaries while preserving om_*->om_* batching, ACP framed input, and Claude/Codex hint transparency', async () => {
    // 1. [board:*, om_*] at idle Antigravity prompt writes only board:* in the first flush
    const hBoardFirst = createWorkerQueueHarness({
      cliId: 'antigravity',
      isPromptReady: true,
    });
    hBoardFirst.scope.pendingMessages.push(
      { turnId: `board:${APP_AGY_LEGACY}:hint-2-0`, content: 'board-hint' },
      { turnId: 'om_after_board', content: 'human-after-board', trustedCaller: hBoardFirst.caller },
    );
    await hBoardFirst.scope.flushPending();
    expect(hBoardFirst.writtenTurns).toEqual(['board-hint']);
    expect(hBoardFirst.scope.pendingMessages.map((m: PendingCliInput) => m.turnId)).toEqual(['om_after_board']);

    // 2. [om_*, board:*] at idle Antigravity prompt writes only om_* in the first flush
    const hHumanFirst = createWorkerQueueHarness({
      cliId: 'antigravity',
      isPromptReady: true,
    });
    const batch3 = formatBoardTurnId(APP_AGY_LEGACY, 3);
    hHumanFirst.scope.pendingMessages.push(
      { turnId: 'om_before_board', content: 'human-before-board', trustedCaller: hHumanFirst.caller },
      { turnId: batch3, content: 'board-batch', trustedCaller: hHumanFirst.caller },
    );
    await hHumanFirst.scope.flushPending();
    expect(hHumanFirst.writtenTurns).toEqual(['human-before-board']);
    expect(hHumanFirst.scope.pendingMessages.map((m: PendingCliInput) => m.turnId)).toEqual([batch3]);

    // 3. [om_1, om_2] on Antigravity PTY still batches normally within one principal
    const hTwoHumans = createWorkerQueueHarness({
      cliId: 'antigravity',
      isPromptReady: true,
    });
    hTwoHumans.scope.pendingMessages.push(
      { turnId: 'om_same_1', content: 'msg-1', trustedCaller: hTwoHumans.caller },
      { turnId: 'om_same_2', content: 'msg-2', trustedCaller: hTwoHumans.caller },
    );
    await hTwoHumans.scope.flushPending();
    expect(hTwoHumans.writtenTurns).toEqual(['msg-1', 'msg-2']);
    expect(hTwoHumans.scope.pendingMessages).toEqual([]);

    // 4. Antigravity ACP framed runner (runnerFramedInput: true) keeps board:* type-ahead & batching
    const hFramed = createWorkerQueueHarness({
      cliId: 'antigravity',
      runnerFramedInput: true,
      activeTurnId: 'om_framed_active',
      isPromptReady: false,
    });
    hFramed.scope.pendingMessages.push(
      { turnId: `board:${APP_AGY_LEGACY}:hint-6-0`, content: 'framed-board-hint' },
      { turnId: 'om_framed_next', content: 'framed-human', trustedCaller: hFramed.caller },
    );
    await hFramed.scope.flushPending();
    expect(hFramed.writtenTurns).toEqual(['framed-board-hint', 'framed-human']);

    // 5. mergeQueuedCliInput never concatenates a board:* turn with an om_* turn
    const queued: PendingCliInput[] = [
      { turnId: formatBoardTurnId(APP_AGY_LEGACY, 7), content: 'batch', trustedCaller: hTwoHumans.caller },
    ];
    expect(
      mergeQueuedCliInput(queued, { turnId: 'om_next', content: 'human', trustedCaller: hTwoHumans.caller }),
    ).toBe(false);

    // 6. Non-Antigravity CLIs (claude-code / codex) keep board:* type-ahead allowed
    expect(
      pendingInputAllowsTypeAhead(
        true,
        false,
        { turnId: `board:${APP_AGY_LEGACY}:hint-9-0`, content: 'hint' },
        false,
        { cliId: 'claude-code', activeTurnId: 'om_claude_active' },
      ),
    ).toBe(true);
  });

  it('treats board:*:hint-* as a maintenance/non-conversation turn even in thread-scope sessions', () => {
    const ds = createStewardSession({
      larkAppId: APP_AGY_LEGACY,
      scope: 'thread',
      rootMessageId: 'om_thread_steward',
    });
    expect(isLocalOrMaintenanceTurnId(`board:${APP_AGY_LEGACY}:hint-12-0`)).toBe(true);
    expect(sameTurnConversation(ds, 'om_user_turn', `board:${APP_AGY_LEGACY}:hint-12-0`)).toBe(false);
    expect(
      hasSupersededSameConversationFollowUpWithStores(ds, dataDir, 'om_user_turn', {
        successorTurnId: `board:${APP_AGY_LEGACY}:hint-12-0`,
        successorObservedInTranscript: true,
      }),
    ).toBe(false);
  });

  it.each([
    [APP_AGY_LEGACY, 'antigravity'],
    [APP_AGY_UNIFIED, 'antigravity'],
    [APP_GROK_UNIFIED, 'grok'],
  ] as const)(
    'never posts unanchored turn_failure or interrupted cards for superseded board:* turns in steward sessions (%s)',
    async (appId, cliId) => {
      const ds = createStewardSession({ larkAppId: appId, cliId, scope: 'chat', chatType: 'group' });
      const worker = makeWorkerChild();
      vi.spyOn(
        await import('../src/core/self-spawn.js'),
        'spawnWorker',
      ).mockReturnValue(worker);
      forkWorker(ds, 'initial prompt', { turnId: 'om_init_1' });
      worker.emit('message', { type: 'ready' } satisfies WorkerToDaemon);
      await drainAsync(5);
      postedReplies = [];
      patchedCards = [];

      const boardBatchId = formatBoardTurnId(appId, 101);
      const boardBatchId2 = formatBoardTurnId(appId, 102);
      const boardBatchId3 = formatBoardTurnId(appId, 103);
      sendWorkerInput(ds, 'board batch 1', boardBatchId, {
        trustedCaller: { requestUserOpenId: 'ou_owner', requestLarkAppId: appId, senderType: 'user' },
      });
      sendWorkerInput(ds, 'board batch 2', boardBatchId2, {
        trustedCaller: { requestUserOpenId: 'ou_owner', requestLarkAppId: appId, senderType: 'user' },
      });
      sendWorkerInput(ds, 'board batch 3', boardBatchId3, {
        trustedCaller: { requestUserOpenId: 'ou_owner', requestLarkAppId: appId, senderType: 'user' },
      });

      // 1) HOL drop on boardBatchId
      worker.emit('message', {
        type: 'turn_input_superseded',
        turnId: boardBatchId,
        reason: 'bridge_head_of_line_dropped',
      } satisfies WorkerToDaemon);

      // 2) thinking_superseded on boardBatchId2
      worker.emit('message', {
        type: 'thinking_superseded',
        sessionId: ds.session.sessionId,
        turnId: boardBatchId2,
        successorTurnId: 'om_human_after',
      } satisfies WorkerToDaemon);

      // 3) ambiguous superseded turn_terminal on boardBatchId3
      worker.emit('message', {
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId: boardBatchId3,
        status: 'ambiguous',
        errorCode: 'antigravity_turn_superseded',
        supersededByTurnId: 'om_human_after',
      } satisfies WorkerToDaemon);

      // 4) historical restart replay of an ambiguous superseded board turn
      const boardHistId = formatBoardTurnId(appId, 104);
      const { controller } = makeHistoricalController(ds, boardHistId);
      vi.spyOn(sessionController, 'controllerForSession').mockReturnValueOnce(controller as never);
      worker.emit('message', {
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId: boardHistId,
        status: 'ambiguous',
        errorCode: 'antigravity_turn_superseded',
      } satisfies WorkerToDaemon);

      // 5) structured_turn_not_collected on a board:* turn ACKs noticeId without posting UI
      worker.emit('message', {
        type: 'user_notify',
        kind: 'structured_turn_not_collected',
        turnId: `board:${appId}:hint-7-0`,
        noticeId: 'notice-board-hint-7',
        message: 'uncollected notice text',
      } satisfies WorkerToDaemon);

      await drainAsync(20);

      expect(postedReplies).toEqual([]);
      expect(patchedCards).toEqual([]);
      expect((ds.session.turnNotices ?? []).filter(n => n.kind === 'turn_failure')).toEqual([]);
      expect(
        (worker.send as ReturnType<typeof vi.fn>).mock.calls.some(
          ([payload]) =>
            (payload as { type?: string; noticeId?: string })?.type === 'structured_turn_not_collected_ack'
            && (payload as { noticeId?: string })?.noticeId === 'notice-board-hint-7',
        ),
      ).toBe(true);
    },
  );

  it('filters board:* turns out of uncollectedTurnsNeedingNotice while keeping real IM and non-silent schedule turns', () => {
    const turns = [
      { turnId: `board:${APP_AGY_UNIFIED}:hint-3-0`, isLocal: false },
      { turnId: formatBoardTurnId(APP_AGY_UNIFIED, 88), isLocal: false },
      { turnId: 'om_real_im', isLocal: false },
      { turnId: 'schedule:daily:run-1', isLocal: false },
    ] as unknown as CodexPendingTurn[];
    const filtered = uncollectedTurnsNeedingNotice(turns, {
      settledByTerminal: new Set(),
      hasOwnNotice: () => false,
    });
    expect(filtered.map(t => t.turnId)).toEqual(['om_real_im', 'schedule:daily:run-1']);
  });

  it('preserves turn_failure card and agentAttention when a non-silent schedule:* turn aborts on a unified bot', async () => {
    const ds = createStewardSession({ larkAppId: APP_AGY_UNIFIED, scope: 'chat', chatType: 'group' });
    const worker = makeWorkerChild();
    vi.spyOn(
      await import('../src/core/self-spawn.js'),
      'spawnWorker',
    ).mockReturnValue(worker);
    const scheduleTurnId = 'schedule:daily-report:20261229T150000Z-1';
    forkWorker(ds, 'scheduled prompt', { turnId: scheduleTurnId });
    worker.emit('message', { type: 'ready' } satisfies WorkerToDaemon);
    await drainAsync(5);
    postedReplies = [];

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: scheduleTurnId,
      status: 'ambiguous',
      errorCode: 'structured_turn_aborted',
    } satisfies WorkerToDaemon);

    await drainAsync(20);

    expect(postedReplies.some(r => r.turnId === scheduleTurnId)).toBe(true);
    expect(ds.agentAttention?.kind).toBe('blocked');
    expect(ds.session.deliveredFailureCardTurnIds?.includes(scheduleTurnId)).toBe(true);
  });

  it('still posts a turn_failure card when a real user om_* turn aborts in an Antigravity steward chat session', async () => {
    const ds = createStewardSession({ larkAppId: APP_AGY_LEGACY, scope: 'chat', chatType: 'group' });
    const worker = makeWorkerChild();
    vi.spyOn(
      await import('../src/core/self-spawn.js'),
      'spawnWorker',
    ).mockReturnValue(worker);
    beginReplyTargetTurn(ds, 'om_real_user_turn', 'om_real_user_turn', new Date().toISOString(), {
      senderOpenId: 'ou_owner',
      inThread: false,
      sourceMessageId: 'om_real_user_turn',
    });
    sessionStore.updateSession(ds.session);

    forkWorker(ds, 'real user prompt', { turnId: 'om_real_user_turn' });
    worker.emit('message', { type: 'ready' } satisfies WorkerToDaemon);
    await drainAsync(5);
    postedReplies = [];
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_real_user_turn',
      status: 'ambiguous',
      errorCode: 'structured_turn_aborted',
    } satisfies WorkerToDaemon);

    await drainAsync(20);

    expect(postedReplies.some(r => r.turnId === 'om_real_user_turn')).toBe(true);
    expect(ds.session.lastFailureCard?.turnId).toBe('om_real_user_turn');
    expect(ds.session.deliveredFailureCardTurnIds?.includes('om_real_user_turn')).toBe(true);
  });

  it('shouldStopPendingBatch cuts Antigravity PTY batches at board:* boundaries only', () => {
    const boardId = `board:${APP_AGY_LEGACY}:hint-1-0`;
    const agy = { cliId: 'antigravity' as const, runnerFramedInput: false };
    const board = { turnId: boardId } as PendingCliInput;
    const human = { turnId: 'om_after_board' } as PendingCliInput;
    expect(shouldStopPendingBatch(board, human, true, agy)).toBe(true);
    expect(shouldStopPendingBatch(human, board, true, agy)).toBe(true);
    // Same turn id is a retry/steer of one logical turn, not a cross-origin batch.
    expect(shouldStopPendingBatch(board, board, true, agy)).toBe(false);
    // Ordinary same-principal human messages keep back-to-back writes.
    expect(shouldStopPendingBatch(human, { turnId: 'om_after_human' } as PendingCliInput, true, agy)).toBe(false);
    // ACP framed runner and non-Antigravity CLIs keep the prior batching policy.
    expect(shouldStopPendingBatch(board, human, true, { cliId: 'antigravity', runnerFramedInput: true })).toBe(false);
    expect(shouldStopPendingBatch(board, human, true, { cliId: 'claude-code', runnerFramedInput: false })).toBe(false);
  });

  it('holds the board/om head at an idle composer while Antigravity background tasks are live', async () => {
    const boardId = `board:${APP_AGY_LEGACY}:hint-8-0`;
    const humanId = 'om_human_during_background';

    const boardBehindUser = createWorkerQueueHarness({
      cliId: 'antigravity',
      activeTurnId: 'om_user_active',
      isPromptReady: true,
    });
    boardBehindUser.scope.antigravityPendingTasks = true;
    boardBehindUser.scope.pendingMessages.push({ turnId: boardId, content: 'board-during-background' });
    await boardBehindUser.scope.flushPending();
    expect(boardBehindUser.writtenTurns).toEqual([]);
    expect(boardBehindUser.scope.pendingMessages.map((m: PendingCliInput) => m.turnId)).toEqual([boardId]);

    const humanBehindBoard = createWorkerQueueHarness({
      cliId: 'antigravity',
      activeTurnId: boardId,
      isPromptReady: true,
    });
    humanBehindBoard.scope.antigravityPendingTasks = true;
    humanBehindBoard.scope.pendingMessages.push({
      turnId: humanId,
      content: 'human-during-board-background',
      trustedCaller: humanBehindBoard.caller,
    });
    await humanBehindBoard.scope.flushPending();
    expect(humanBehindBoard.writtenTurns).toEqual([]);
    expect(humanBehindBoard.scope.pendingMessages.map((m: PendingCliInput) => m.turnId)).toEqual([humanId]);
  });

  it('releases active authority when a non-durable bridge mark is dropped after submit failure', () => {
    const boardId = `board:${APP_AGY_LEGACY}:hint-9-0`;
    const harness = createWorkerQueueHarness({ cliId: 'antigravity', activeTurnId: boardId });
    const { scope, authority } = harness;
    const dropPending = vi.fn(() => ({ turnId: boardId, contentFingerprint: 'fingerprint' }));
    Object.assign(scope, {
      bridgeQueue: {
        dropPendingTurn: dropPending,
        quarantineUnconfirmedPendingTurn: vi.fn(() => undefined),
      },
      dropStructuredPendingTurn: vi.fn(() => null),
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: new Map(),
      bridgeFingerprintLastAbstain: new Map(),
      journalBridgeTurnClear: vi.fn(),
      emitReadyCodexTurns: vi.fn(),
      log: vi.fn(),
      send: vi.fn(),
    });
    const dropFailedBridgeMark = loadWorkerFunction<(turnId?: string, attempt?: number) => void>(
      'dropFailedBridgeMark',
      scope,
    );
    dropFailedBridgeMark(boardId);
    expect(scope.releaseActiveTurnAuthority).toHaveBeenCalledWith(
      'submit_failed_bridge_mark_dropped',
      { turnId: boardId, dispatchAttempt: undefined },
    );
    expect(authority.snapshot()).toBeUndefined();
    expect(scope.retiredTurnIds.has(boardId)).toBe(true);

    // A different-attempt queued successor keeps the turn id unretired.
    const other = createWorkerQueueHarness({ cliId: 'antigravity', activeTurnId: 'om_other_active' });
    const otherBoardId = `board:${APP_AGY_LEGACY}:hint-9-1`;
    Object.assign(other.scope, {
      bridgeQueue: {
        dropPendingTurn: vi.fn(() => ({ turnId: otherBoardId })),
        quarantineUnconfirmedPendingTurn: vi.fn(() => undefined),
      },
      dropStructuredPendingTurn: vi.fn(() => null),
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: new Map(),
      bridgeFingerprintLastAbstain: new Map(),
      journalBridgeTurnClear: vi.fn(),
      emitReadyCodexTurns: vi.fn(),
      log: vi.fn(),
      send: vi.fn(),
      queuedTypeAheadTurns: [{ turnId: otherBoardId, dispatchAttempt: 3 }],
    });
    const otherDrop = loadWorkerFunction<(turnId?: string, attempt?: number) => void>(
      'dropFailedBridgeMark',
      other.scope,
    );
    otherDrop(otherBoardId);
    expect(other.authority.snapshot()?.turnId).toBe('om_other_active');
    expect(other.scope.retiredTurnIds.has(otherBoardId)).toBe(false);
  });
});
