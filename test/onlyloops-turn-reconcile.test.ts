import { MinimaxFinalReceiver } from '../src/services/minimax-final-control.js';
import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { resolveCodexAppFinalTurnIdentity } from '../src/adapters/cli/codex-app-turn.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { normalizeOnlyLoopsCotMarker } from '../src/services/onlyloops-cot.js';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import {
  pendingInputAllowsTypeAhead,
  pendingInputMayFlush,
  promoteInteractiveInputPastSchedules,
  shouldStopPendingBatch,
  terminalReleasesDurableTurn,
} from '../src/utils/pending-input-queue.js';
import { programStatusBlockHoldsTypeAhead } from '../src/core/program-status-gate.js';
import { shouldSuppressBridgeEmit } from '../src/services/bridge-fallback-gate.js';
import { turnFailureDiagnostics } from '../src/services/turn-failure-diagnostics.js';
import { isValidMarkerIdentityTurnId } from '../src/core/turn-id-shape.js';

function createControlHarness() {
  const sent: any[] = [];
  const logs: string[] = [];
  const observedCot: Array<{ entries: any[]; turn: any }> = [];
  const scope: Record<string, any> = {
    sessionId: 'sid-onlyloops',
    lastInitConfig: { cliId: 'onlyloops' },
    cliAdapter: { runnerFramedInput: true },
    cliName: () => 'OnlyLoops',
    isCodexAppCliId: () => false,
    resolveCodexAppFinalTurnIdentity,
    runnerFinalOutcome,
    normalizeOnlyLoopsCotMarker,
    normalizeFinalUsage: () => undefined,
    bridgePostText: (text: string) => text,
    appRunnerSilenceDisposition: () => undefined,
    isNativeGatewayCoreProcess: () => false,
    readSendMarkers: () => [],
    bridgeGateInputForTurn: (_sid: string, identity: { turnId?: string; dispatchAttempt?: number }, opts: Record<string, any>) => ({
      sessionId: 'sid-onlyloops',
      turnId: identity.turnId,
      dispatchAttempt: identity.dispatchAttempt,
      ...opts,
    }),
    notifyExplicitRepliesObserved: vi.fn(),
    attributableExplicitReplyMarkersForTurnWindow: () => [],
    shouldSuppressBridgeEmit: () => false,
    replyDeliveryMode: () => 'send' as const,
    rememberBridgedText: vi.fn(),
    detectUsageLimitText: () => undefined,
    emitUsageLimitFromStructuredSignal: () => false,
    backgroundWaitPayload: () => ({}),
    noteTurnOutputObserved: vi.fn(),
    flushThinkingUpdate: vi.fn(),
    observeCotEntries: (entries: any[], turn: any) => observedCot.push({ entries, turn }),
    thinkingTurn: undefined,
    currentBotmuxTurnId: undefined,
    currentBotmuxDispatchAttempt: undefined,
    currentBotmuxCallerOpenId: undefined,
    currentBotmuxLinkRefMode: undefined,
    currentVcMeetingImTurnOrigin: undefined,
    currentTurnSteerPromoted: false,
    currentPromotedAbsorbedTurn: false,
    onlyloopsRunnerState: {},
    queuedTypeAheadTurns: [],
    retiredTurnIds: new Set<string>(),
    activeTurnAuthority: new ActiveTurnAuthority(),
    emittedTurnTerminals: new TurnTerminalDeduper(),
    durableTurnInFlight: false,
    remoteRunnerRecoveredTurnInFlight: false,
    submitFailureChains: new Map(),
    cliSpawnGeneration: 1,
    cancelSubmitFailureChainForTerminal: vi.fn(),
    turnExecutionClock: {
      settle: () => undefined,
      peek: () => undefined,
      forget: vi.fn(),
    },
    codexBridgeQueue: { dropPendingTurn: () => false },
    kimiActivityObserver: undefined,
    backgroundTaskTracker: {
      backgroundWait: () => 0,
      pending: () => 0,
      hasPendingNonPersistentMonitor: () => false,
    },
    foldBackgroundUpdatesEnabled: () => false,
    directSubmitBindingTracker: { takeForTerminal: () => undefined },
    captureTurnFailureDiagnostics: false,
    turnFailureScreen: () => undefined,
    turnFailureDiagnostics,
    turnFailedWithoutOutput: () => false,
    recoverDeferredPromptReadyAtTurnTerminal: vi.fn(),
    redriveVisibleTurnInputAtBoundary: vi.fn(),
    terminalReleasesDurableTurn,
    inflightInputs: {
      onTurnStarted: vi.fn(),
      retireTurn: vi.fn(),
      onTurnComplete: vi.fn(),
    },
    startupNativeInputSeen: false,
    lastWrittenCliInput: undefined,
    isUnsentInputReplayable: () => false,
    isValidMarkerIdentityTurnId,
    rememberQueuedTurnAdvanceForPendingReady: vi.fn(),
    writeCliPidMarker: vi.fn(),
    publishSandboxRelayCapability: vi.fn(),
    completeManagedTurnOriginRevocation: vi.fn(),
    sandboxRelayCapability: null,
    crossPrincipalIsolationOn: () => false,
    flushPending: vi.fn(),
    queueMicrotask: (fn: () => void) => queueMicrotask(fn),
    syncQueuedTurnsFromMarkerDisk: () => false,
    currentTurnHasFinalEvidence: () => false,
    cancelAntigravityFoldedReconcilePending: vi.fn(),
    rejectCodexAppControlMarker: vi.fn(),
    send: (msg: any) => sent.push(msg),
    log: (msg: string) => logs.push(msg),
  };
  scope.markTurnRetired = (turnId?: string) => {
    if (turnId) scope.retiredTurnIds.add(turnId);
  };
  scope.setCaptureIdentity = (turnId?: string, dispatchAttempt?: number, caller?: string) => {
    scope.currentBotmuxTurnId = turnId;
    scope.currentBotmuxDispatchAttempt = dispatchAttempt;
    scope.currentBotmuxCallerOpenId = caller;
  };
  const names = [
    'turnAuthorityIdentity',
    'adoptActiveTurnWhenIsolationOff',
    'markActiveTurnStarted',
    'releaseActiveTurnAuthority',
    'releaseTerminatedActiveTurnAuthority',
    'retireSkippedQueuedPrefix',
    'dropQueuedTurnRecord',
    'turnTerminalEmitted',
    'retireTerminatedQueuedTurn',
    'markReplyInputConsumed',
    'scheduleConsumedQueuedTurnAdvance',
    'advanceQueuedTypeAheadTurn',
    'acknowledgeNativeInputConsumed',
    'promoteOnlyLoopsQueuedTurn',
    'emitTurnTerminal',
    'handleTrustedCodexAppMarker',
    'decodeCodexAppPayload',
    'handleAppRunnerOscMarker',
  ];
  for (const name of names) {
    scope[name] = loadWorkerFunction(name, scope);
  }
  scope.minimaxFinalReceiver = new MinimaxFinalReceiver(payload => {
    void scope.handleTrustedCodexAppMarker('final', payload);
  });
  scope.oscFinal = (value: object) => scope.handleAppRunnerOscMarker('final:' + Buffer.from(JSON.stringify(value)).toString('base64'));
  return { scope, sent, logs, observedCot };
}

function createMarkPromptReadyHarness() {
  const sent: any[] = [];
  const logs: string[] = [];
  const syncFromDisk = vi.fn(() => false);
  const advanceQueued = vi.fn(() => false);
  const flushPending = vi.fn();
  const scope: Record<string, any> = {
    sessionId: 'sid-onlyloops',
    lastInitConfig: { cliId: 'onlyloops', apiOnly: false, adoptMode: false },
    cliAdapter: { runnerFramedInput: true, reliableTurnTerminal: true },
    backend: { getChildPid: () => 1234 },
    renderer: {},
    isPromptReady: false,
    awaitingFirstPrompt: false,
    isFlushing: false,
    durableTurnInFlight: false,
    preserveActiveTurnAuthorityForReady: false,
    forceReadyAfterTurnTerminal: false,
    spawnArgvInitialPromptBusy: false,
    spawnArgvNeedsWorkingSeed: false,
    reattachOpenTurnGate: false,
    promptReadyEdges: 0,
    cliRestartInProgress: false,
    consecutiveInWorkerRestarts: 0,
    pendingMessages: [{ turnId: 'om_waiting_human', content: 'next task' }],
    pendingAdoptMessages: [],
    pendingInjections: [],
    flushPendingInjections: vi.fn(),
    pendingRawInputs: [],
    pendingSessionRename: null,
    cliSpawnGeneration: 1,
    activeRestartEpisode: 0,
    firstPromptTimeoutRestartGeneration: undefined,
    sandboxWrapperAwaitingFirstPrompt: undefined,
    stuckDetector: undefined,
    lastAnalyzerSnapshot: '',
    shouldFlushInjectionsFirst: () => false,
    minimaxCompactQueueSuppressesPromptReady: () => false,
    queuedTypeAheadTurns: [],
    retiredTurnIds: new Set<string>(),
    onlyloopsRunnerState: { activeTurn: { turnId: 'om_stale_host' } },
    currentBotmuxTurnId: 'om_stale_promoted',
    currentBotmuxDispatchAttempt: undefined,
    queuedTurnAdvanceConsumedForPrompt: { outputGeneration: 42 },
    ptyOutputGeneration: { snapshot: () => 42 },
    activeTurnAuthority: new ActiveTurnAuthority(),
    emittedTurnTerminals: new TurnTerminalDeduper(),
    backgroundTaskTracker: { pendingTurnAgents: () => 0 },
    decideQueuedReadyTransition,
    spawnArgvTurnStartGateHolds: () => false,
    releaseInterruptedStructuredBridgeOnFirstPrompt: vi.fn(),
    hasStructuredLifecycleBlock: () => false,
    structuredRejectedReadyEvidenceGeneration: undefined,
    idleDetector: { adoptPromptReady: vi.fn(), reset: vi.fn(), isStartupPending: () => false },
    traexFirstPromptViewportRejects: () => false,
    currentPostTerminalInputFence: () => false,
    currentInputDeliveryQuarantine: () => undefined,
    remoteRunnerRecoveredTurnInFlight: false,
    bareShellLaunchBlocked: false,
    workerSessionEventScope: undefined,
    holdForNativeSessionFork: () => false,
    refreshSandboxedCliLeafAttestation: undefined,
    probeStartupBlocker: () => false,
    stopBusyPatternIdleProbe: () => {},
    readyGate: { shouldHold: () => false },
    awaitingPostSessionStartPromptEvidence: false,
    isSettlingFirstFlush: false,
    freshnessInputQueue: { onPromptReady: () => 'continue' },
    stopStructuredStartGraceRecheck: () => {},
    isCodexAppCliId: () => false,
    cliSubmissionInFlight: null,
    hasLiveAntigravityPendingTasks: () => false,
    maybeEmitWorkflowTranscriptOutput: () => {},
    observeAntigravityFooterBackgroundTasks: () => {},
    refreshBackgroundWait: vi.fn(),
    settleRestartAttemptOnReady: () => {},
    kimiActivityObserver: undefined,
    codexAutoUpgrade: undefined,
    codexUpgradeTimer: undefined,
    persistCodexRunnerBuildOnReady: false,
    retireStartedCarryForConfirmedPrompt: vi.fn(),
    traexNativeContinuation: { notePromptReady: vi.fn() },
    busyReadyDeferral: { clear: vi.fn() },
    cancelTurnTerminalReadyRecovery: vi.fn(),
    judgeClaudeBridgeTurn: vi.fn(),
    bridgeQueue: { cliQueueDrained: vi.fn() },
    settleSessionRenameOnPrompt: vi.fn(),
    syncQueuedTurnsFromMarkerDisk: syncFromDisk,
    advanceQueuedTypeAheadTurn: advanceQueued,
    releaseRawInputRestartGate: vi.fn(),
    inflightInputs: { onPromptReady: vi.fn(), onTurnComplete: vi.fn(), takeStartedCarryOver: () => [] },
    writeCliPidMarker: vi.fn(),
    completeManagedTurnOriginRevocation: vi.fn(),
    sandboxRelayCapability: null,
    crossPrincipalIsolationOn: () => false,
    send: (msg: any) => sent.push(msg),
    log: (msg: string) => logs.push(msg),
    flushPending,
    maybeFlushPendingAfterReady: vi.fn(),
    emitPromptSuggestionIfReady: vi.fn(),
    notePromptReadyForStuckDetector: vi.fn(),
    cancelDeferredPromptReady: vi.fn(),
    scheduleScreenUpdate: vi.fn(),
    updateIdleStatus: vi.fn(),
    reportReady: vi.fn(),
    hasPendingInputForFlush: () => true,
    noteWorkerPromptReady: vi.fn(),
    publishReadyEdge: vi.fn(),
    captureAndUpload: vi.fn(),
    displayMode: 'text',
    statusBar: { setPromptReady: vi.fn() },
    queueMicrotask: (fn: () => void) => fn(),
  };
  scope.markTurnRetired = (turnId?: string) => {
    if (turnId) scope.retiredTurnIds.add(turnId);
  };
  for (const name of [
    'turnAuthorityIdentity',
    'adoptActiveTurnWhenIsolationOff',
    'markActiveTurnStarted',
    'releaseActiveTurnAuthority',
    'dropQueuedTurnRecord',
    'markPromptReady',
  ]) {
    scope[name] = loadWorkerFunction(name, scope);
  }
  return { scope, sent, logs, syncFromDisk, advanceQueued, flushPending };
}

describe('OnlyLoops turn identity reconciliation and idle-prompt recovery', () => {
  it('advances active turn on turn_started for a queued turn so cot and final settle cleanly', async () => {
    const { scope, sent, observedCot } = createControlHarness();
    scope.setCaptureIdentity('om_host_a');
    scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    scope.queuedTypeAheadTurns.push(
      { turnId: 'om_stale_skipped' },
      { turnId: 'om_queued_b', turnCallerOpenId: 'ou_user' },
    );

    const startedOk = await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_queued_b',
      nativeSessionId: 'fl_sess_1',
    });
    expect(startedOk).toBe(true);
    const proof = { turnId: 'om_queued_b', nativeSessionId: 'fl_sess_1' };
    const receipts = () => sent.filter(m => m.type === 'native_input_consumed');
    expect(receipts()).toHaveLength(0);
    for (const stale of [{ dispatchAttempt: 2 }, { nativeSessionId: 'old' }, { turnId: 'old' }]) {
      expect(await scope.handleTrustedCodexAppMarker('onlyloops_consumed', { ...proof, ...stale })).toBe(false);
    }
    expect(await scope.handleTrustedCodexAppMarker('onlyloops_consumed', proof)).toBe(true);
    expect(await scope.handleTrustedCodexAppMarker('onlyloops_consumed', proof)).toBe(false);
    expect(receipts()).toHaveLength(1);
    expect(scope.currentBotmuxTurnId).toBe('om_queued_b');
    expect(scope.activeTurnAuthority.snapshot()?.turnId).toBe('om_queued_b');
    expect(scope.queuedTypeAheadTurns).toEqual([]);
    expect(scope.retiredTurnIds.has('om_host_a')).toBe(true);
    expect(scope.retiredTurnIds.has('om_stale_skipped')).toBe(true);

    const cotOk = await scope.handleTrustedCodexAppMarker('cot', {
      turnId: 'om_queued_b',
      entries: [{ kind: 'text', text: 'checking diff' }],
    });
    expect(cotOk).toBe(true);
    expect(observedCot).toHaveLength(1);
    expect(observedCot[0]!.turn.turnId).toBe('om_queued_b');

    const finalOk = await scope.handleTrustedCodexAppMarker('final', {
      turnId: 'om_queued_b',
      content: 'done',
    });
    expect(finalOk).toBe(true);
    expect(scope.activeTurnAuthority.snapshot()).toBeUndefined();
    expect(sent.some(m => m.type === 'turn_terminal' && m.turnId === 'om_queued_b' && m.status === 'completed')).toBe(true);
  });

  it('reconciles steer_accepted and host final after mid-turn PID-marker promotion', async () => {
    const { scope, sent } = createControlHarness();
    scope.setCaptureIdentity('om_host_a');
    scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    // Mid-turn `botmux send --response-kind final` promoted PID marker A -> B
    // while onlyloops-runner is still executing A; C then arrives and is steered into A.
    scope.setCaptureIdentity('om_steered_b');
    scope.markActiveTurnStarted({ turnId: 'om_steered_b' });
    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_c' });

    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_c',
      acceptedAtMs: 3_000,
      hostTurnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    const payload = {
      turnId: 'om_host_a',
      content: '',
      steeredTurns: [{ turnId: 'om_steered_b' }, { turnId: 'om_steered_c' }],
    };
    scope.oscFinal({ ...payload, dispatchAttempt: 99 });
    scope.oscFinal({ ...payload, turnId: 'om_stale' });
    expect(sent.filter(m => m.type === 'turn_terminal')).toEqual([]);
    scope.oscFinal(payload);
    scope.oscFinal(payload);
    await Promise.resolve();
    expect(scope.activeTurnAuthority.snapshot()).toBeUndefined();
    expect(scope.queuedTypeAheadTurns).toEqual([]);
    const terminals = sent.filter(m => m.type === 'turn_terminal').map(m => m.turnId);
    expect(terminals).toEqual(['om_host_a', 'om_steered_b', 'om_steered_c']);
  });

  it('promotes and settles a queued turn when its final arrives while currentBotmuxTurnId lagged', async () => {
    const { scope, sent } = createControlHarness();
    scope.setCaptureIdentity('om_old_a');
    scope.markActiveTurnStarted({ turnId: 'om_old_a' });
    scope.queuedTypeAheadTurns.push({ turnId: 'om_queued_b' }, { turnId: 'om_steered_c' });

    const payload = {
      turnId: 'om_queued_b',
      content: 'finished B',
      steeredTurns: [{ turnId: 'om_steered_c' }],
    };
    scope.oscFinal({ ...payload, dispatchAttempt: 99 });
    scope.oscFinal({ ...payload, turnId: 'om_stale' });
    expect(sent.filter(m => m.type === 'turn_terminal')).toEqual([]);
    scope.oscFinal(payload);
    scope.oscFinal(payload);
    expect(scope.activeTurnAuthority.snapshot()).toBeUndefined();
    expect(scope.queuedTypeAheadTurns).toEqual([]);
    const terminals = sent.filter(m => m.type === 'turn_terminal').map(m => m.turnId);
    expect(terminals).toEqual(['om_queued_b', 'om_steered_c']);
  });

  it('reconciles a non-head queued final through OSC even when a stale runner host remains', async () => {
    const { scope, sent } = createControlHarness();
    scope.setCaptureIdentity('om_host_a', 1);
    scope.markActiveTurnStarted({ turnId: 'om_host_a', dispatchAttempt: 1 });
    // A reattached/replayed runner state can outlive the worker's current turn.
    // It must not prevent the OSC owner gate from finding the exact queued final.
    scope.onlyloopsRunnerState.activeTurn = {
      turnId: 'om_stale_host', dispatchAttempt: 1, nativeSessionId: 'fl_sess_stale',
    };
    scope.queuedTypeAheadTurns.push(
      { turnId: 'om_queued_b', dispatchAttempt: 1 },
      { turnId: 'om_queued_c', dispatchAttempt: 1 },
    );

    scope.oscFinal({ turnId: 'om_queued_c', dispatchAttempt: 1, content: 'finished C' });
    await Promise.resolve();

    expect(sent.filter(m => m.type === 'turn_terminal').map(m => m.turnId)).toEqual(['om_queued_c']);
    expect(sent.some(m => m.type === 'turn_terminal' && m.turnId === 'om_queued_c' && m.status === 'completed')).toBe(true);
    expect(scope.currentBotmuxTurnId).toBe('om_queued_c');
    expect(scope.queuedTypeAheadTurns).toEqual([]);
    expect(scope.retiredTurnIds.has('om_queued_b')).toBe(true);
  });

  it('preserves live queued turns on screen-only idle without runner queue-drain evidence', () => {
    const { scope, sent, syncFromDisk, advanceQueued, flushPending } = createMarkPromptReadyHarness();
    scope.markActiveTurnStarted({ turnId: 'om_stale_promoted' });
    scope.queuedTypeAheadTurns.push({ turnId: 'om_live_1' }, { turnId: 'om_live_2' });

    scope.markPromptReady('screen');

    // The runner prints the same prompt between queued turns. Screen evidence
    // alone must not tombstone a turn whose final can still arrive.
    expect(scope.queuedTypeAheadTurns.map((q: any) => q.turnId)).toEqual(['om_live_1', 'om_live_2']);
    expect(sent.filter(m => m.type === 'type_ahead_turn_dropped')).toEqual([]);
    expect(scope.onlyloopsRunnerState.activeTurn).toEqual({ turnId: 'om_stale_host' });
    expect(scope.isPromptReady).toBe(true);
    expect(syncFromDisk).not.toHaveBeenCalled();
    expect(advanceQueued).not.toHaveBeenCalled();
    expect(flushPending).toHaveBeenCalled();
  });

  it('also preserves live queued turns on a screen-only prompt after warm reattach', () => {
    const { scope, sent, syncFromDisk, advanceQueued, flushPending } = createMarkPromptReadyHarness();
    scope.awaitingFirstPrompt = true;
    scope.clearPostHookEvidenceFallback = vi.fn();
    scope.renderer = { markNewTurn: vi.fn() };
    scope.settleRestartAtFirstPrompt = vi.fn();
    scope.requeuedInflightAtSpawn = 0;
    scope.markActiveTurnStarted({ turnId: 'om_stale_promoted' });
    scope.queuedTypeAheadTurns.push({ turnId: 'om_live_reattach' });

    scope.markPromptReady('screen');

    expect(scope.queuedTypeAheadTurns.map((q: any) => q.turnId)).toEqual(['om_live_reattach']);
    expect(sent.filter(m => m.type === 'type_ahead_turn_dropped')).toEqual([]);
    expect(scope.isPromptReady).toBe(true);
    expect(syncFromDisk).not.toHaveBeenCalled();
    expect(advanceQueued).not.toHaveBeenCalled();
    expect(flushPending).toHaveBeenCalled();
  });

  it('clears stale queued records only after deterministic runner queue-drain idle', () => {
    const { scope, syncFromDisk, advanceQueued, flushPending } = createMarkPromptReadyHarness();
    scope.markActiveTurnStarted({ turnId: 'om_stale_promoted' });
    scope.queuedTypeAheadTurns.push({ turnId: 'om_zombie_1' }, { turnId: 'om_zombie_2' });

    scope.markPromptReady('program-status');

    expect(scope.activeTurnAuthority.snapshot()).toBeUndefined();
    expect(scope.queuedTypeAheadTurns).toEqual([]);
    expect(scope.onlyloopsRunnerState.activeTurn).toBeUndefined();
    expect(scope.isPromptReady).toBe(true);
    expect(syncFromDisk).not.toHaveBeenCalled();
    expect(advanceQueued).not.toHaveBeenCalled();
    expect(flushPending).toHaveBeenCalled();
  });

  it('flushes follow-up steers while OnlyLoops host is busy even after mid-turn botmux send final', async () => {
    const written: Array<{ text: string; turnId?: string }> = [];
    const sent: any[] = [];
    const advanceAfterFinal = vi.fn();
    const caller = { requestUserOpenId: 'ou_user', requestLarkAppId: 'app', senderType: 'user' as const };
    const authority = new ActiveTurnAuthority();
    authority.reserve({ turnId: 'om_host_a', caller });
    authority.markStarted({ turnId: 'om_host_a', caller });

    const scope: Record<string, any> = {
      sessionId: 'sid-onlyloops',
      isPromptReady: false,
      isFlushing: false,
      durableTurnInFlight: false,
      preserveActiveTurnAuthorityForReady: false,
      lastInitConfig: { cliId: 'onlyloops' },
      effectiveBackendType: 'pty',
      activeTurnAuthority: authority,
      pendingMessages: [
        { turnId: 'om_steered_c', content: 'follow-up C', trustedCaller: caller },
        { turnId: 'om_steered_d', content: 'follow-up D', trustedCaller: caller },
      ],
      pendingRawInputs: [],
      pendingAdoptMessages: [],
      pendingSessionRename: null,
      pendingInjections: [],
      commandLineWritesPending: 0,
      isCodexAppCliId: () => false,
      isRemoteBackendType: () => false,
      hasStructuredLifecycleBlock: () => false,
      directRpcTurnBlocksTypeAhead: () => false,
      bridgeHeadTurnAwaitingTerminal: () => false,
      crossPrincipalIsolationOn: () => false,
      releaseActiveTurnAuthority: vi.fn(() => authority.clear()),
      codexModelMigrationCheckNeeded: () => false,
      idleDetector: { isStartupPending: () => false },
      shouldHoldCodexRunnerInput: () => false,
      backend: { write: vi.fn(() => true) },
      cliAdapter: {
        id: 'onlyloops',
        runnerFramedInput: true,
        supportsTypeAhead: true,
        reliableTurnTerminal: true,
        writeInput: vi.fn(async (_be: unknown, text: string, opts?: { turnId?: string }) => {
          written.push({ text, turnId: opts?.turnId });
          return { submitted: true };
        }),
      },
      currentInputDeliveryQuarantine: () => false,
      nativeSessionForkPending: () => false,
      holdForNativeSessionFork: () => false,
      releaseInterruptedStructuredBridgeOnFirstPrompt: () => {},
      bridgeQueue: { cliQueueDrained: () => {} },
      currentCodexObservedPid: () => undefined,
      hasPendingInputForFlush: () => scope.pendingMessages.length > 0,
      resetTraexAutoModelBeforePendingTurn: () => false,
      sessionRenameInFlight: () => false,
      shouldDeferUserFlush: () => false,
      refreshHookReviewInputHold: () => {},
      hookReviewHoldsQueuedWrite: () => false,
      pendingInputMayFlush,
      pendingInputAllowsTypeAhead,
      promoteInteractiveInputPastSchedules,
      programStatusBlockHoldsTypeAhead,
      shouldStopPendingBatch,
      rpcLifecycleFailClosedOwners: new Set(),
      probeStartupBlocker: () => false,
      readyGate: { shouldHold: () => false },
      codexBridgeFallbackActive: () => false,
      runtimePtyInputPolicy: () => ({ supportsTypeAhead: true, allowBackToBackWrites: true }),
      CodexAppFlushPromptReplay: class { consumeAfterFlush() { return false; } },
      bareShellChecked: true,
      firstWriteMayProceed: () => true,
      hasRunStartupCommands: true,
      traexAutoModelRuntimeEligible: () => false,
      beginCliWriteCycle: vi.fn(() => { scope.isPromptReady = false; }),
      freshnessInputQueue: { takeNormal: () => scope.pendingMessages.shift() },
      SubmissionWriteError: class extends Error {
        retainPendingInput?: boolean;
        constructor(msg: string, _code?: string, _started?: boolean, _rec?: boolean, _traex?: boolean, retainPendingInput?: boolean) {
          super(msg);
          this.retainPendingInput = retainPendingInput;
        }
      },
      adapterInputHandle: (be: unknown) => be,
      t: (k: string) => k,
      cliName: () => 'OnlyLoops',
      scheduleBusyPatternIdleProbe: vi.fn(),
      armInputDeliveryQuarantine: vi.fn(),
      maybeQueuePostSubmitNativeSessionTitle: () => false,
      deferTurnInputCommitUntilSubmission: () => false,
      redriveRejectedStructuredReady: vi.fn(),
      settleVerifiableSubmissionForJournal: vi.fn(),
      runAmbiguousSubmissionTransaction: async (
        _be: unknown,
        fn: () => Promise<any>,
        _settle: unknown,
        beforeWrite: () => void,
      ) => {
        beforeWrite();
        return { result: await fn(), recoveryFailureReason: undefined };
      },
      settleSubmission: () => {},
      syncQueuedTurnsFromMarkerDisk: () => false,
      currentTurnHasFinalEvidence: () => true,
      advanceQueuedTypeAheadTurnAfterFinal: advanceAfterFinal,
      queuedTypeAheadTurns: [
        { turnId: 'om_steered_b', inputConsumed: true, absorbedIntoTurnId: 'om_host_a', absorbedIntoDispatchAttempt: undefined },
      ],
      currentBotmuxTurnId: 'om_host_a',
      currentBotmuxDispatchAttempt: undefined,
      turnTerminalEmitted: () => false,
      retiredTurnIds: new Set<string>(),
      markTurnRetired: (turnId: string) => { scope.retiredTurnIds.add(turnId); },
      markActiveTurnStarted: vi.fn(),
      inflightInputs: { onWrite: vi.fn() },
      noteCliInputWritten: vi.fn(),
      writeCliPidMarker: vi.fn(),
      publishSandboxRelayCapability: vi.fn(),
      usageLimitTracker: { currentTurn: () => 1, beginTurn: () => 1, detectedThisTurn: () => false },
      markTurnExecutionStart: vi.fn(),
      resetFinalTransitionRetryBackoff: vi.fn(),
      stampMojoTurnMark: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
      cliSpawnGeneration: 1,
      cliInterruptGeneration: 0,
      webTerminalInputGeneration: 0,
      cliRestartInProgress: false,
      closeRequested: false,
      cliSubmissionInFlight: null,
      codexRpcEngine: undefined,
      claudeBridgeActive: false,
      codexBridgeActive: false,
      webTerminalInputWireDirty: () => false,
      reattachSteerFence: undefined,
      reattachSteerFenceIsCurrent: () => true,
      traexQuestionBridgeActive: () => false,
      traexNativeContinuationActive: () => false,
      traexAutoModelController: undefined,
      traexAutoModelTurnReplayForbidden: false,
      applyMojoLivePatch: () => {},
      inlineParkedTraexSkillCatalog: () => {},
      attachDeferredPluginSkillCatalog: () => {},
      notePluginSkillCatalogWrite: () => {},
      prepareCursorManagedWrite: ({ content }: { content: string }) => ({ content, marker: undefined }),
      trackAcceptedPtyWrites: (be: unknown) => be,
      failedTurnRewindWriteEdge: () => 'allow',
      parseScheduledTurnId: () => undefined,
      workerSessionEventScope: undefined,
      authorizedQueuedActivationReplays: new Map(),
      openingInputBoxSettled: true,
      requeueUnsubmittedQueuedActivation: vi.fn(),
      scheduleFinalTransitionRetry: vi.fn(),
      cliGenerationTurnWrites: 1,
      stuckDetector: { arm: vi.fn() },
      inputDeliveryEvidence: undefined,
      renderer: { markNewTurn: vi.fn() },
      setCaptureIdentity: (turnId?: string) => { scope.currentBotmuxTurnId = turnId; },
      activeTurnBlocks: () => false,
      isDeferredIdleHoldScheduledHead: () => false,
      heldBotMayTypeAhead: () => false,
      handlePostSubmitFollowUp: vi.fn(),
      markPromptReady: vi.fn(),
      promptReadinessRevision: 1,
      randomBytes: () => Buffer.from('0123456789abcdef', 'hex'),
      shortCorrelationId: (id?: string) => id?.slice(0, 12) ?? '-',
      isUnsentInputReplayable: () => false,
      rememberSubmittedTurnText: () => undefined,
      scheduleScreenUpdate: vi.fn(),
    };
    scope.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', scope);
    scope.programStatusBlockedHoldsTypeAhead = loadWorkerFunction('programStatusBlockedHoldsTypeAhead', scope);
    scope.promotePendingHumanInterruption = loadWorkerFunction('promotePendingHumanInterruption', scope);
    scope.flushPending = loadWorkerFunction('flushPending', scope);

    await scope.flushPending();

    expect(written).toEqual([
      { text: 'follow-up C', turnId: 'om_steered_c' },
      { text: 'follow-up D', turnId: 'om_steered_d' },
    ]);
    expect(scope.pendingMessages).toEqual([]);
    expect(scope.currentBotmuxTurnId).toBe('om_host_a');
    expect(scope.retiredTurnIds.has('om_host_a')).toBe(false);
    expect(advanceAfterFinal).not.toHaveBeenCalled();
    expect(scope.queuedTypeAheadTurns.map((q: any) => q.turnId)).toEqual([
      'om_steered_b',
      'om_steered_c',
      'om_steered_d',
    ]);
    expect(sent.filter(m => m.type === 'type_ahead_queued').map(m => m.turnId)).toEqual([
      'om_steered_c',
      'om_steered_d',
    ]);
  });

  it('attributes plain ACP final text to a post-final steered turn so it is not swallowed by host A final', async () => {
    const { scope, sent } = createControlHarness();
    scope.shouldSuppressBridgeEmit = shouldSuppressBridgeEmit;
    scope.readSendMarkers = () => [{
      sessionId: 'sid-onlyloops',
      turnId: 'om_host_a',
      responseKind: 'final',
      sentAtMs: 1_000,
      content: 'Earlier host A final',
    }];
    scope.setCaptureIdentity('om_host_a');
    scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_b',
      acceptedAtMs: 2_000,
      hostTurnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    scope.oscFinal({
      turnId: 'om_host_a',
      content: 'Answer for steered B',
      steeredTurns: [{ turnId: 'om_steered_b' }],
      startedAtMs: 500,
      completedAtMs: Date.now() + 100,
    });
    await Promise.resolve();

    const finals = sent.filter(m => m.type === 'final_output');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      turnId: 'om_steered_b',
      content: 'Answer for steered B',
    });
    expect(sent.filter(m => m.type === 'turn_terminal').map(m => m.turnId)).toEqual([
      'om_host_a',
      'om_steered_b',
    ]);
  });

  it('still suppresses duplicate ACP final when the post-final steered turn already called botmux send final', async () => {
    const { scope, sent } = createControlHarness();
    scope.shouldSuppressBridgeEmit = shouldSuppressBridgeEmit;
    scope.setCaptureIdentity('om_host_a');
    scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_b',
      acceptedAtMs: 2_000,
      hostTurnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    const afterSteerMs = Date.now() + 50;
    scope.readSendMarkers = () => [
      { sessionId: 'sid-onlyloops', turnId: 'om_host_a', responseKind: 'final', sentAtMs: 1_000, content: 'Host A final' },
      { sessionId: 'sid-onlyloops', turnId: 'om_steered_b', responseKind: 'final', sentAtMs: afterSteerMs, content: 'Steered B final' },
    ];

    scope.oscFinal({
      turnId: 'om_host_a',
      content: 'Done!',
      steeredTurns: [{ turnId: 'om_steered_b' }],
      startedAtMs: 500,
      completedAtMs: afterSteerMs + 50,
    });
    await Promise.resolve();

    expect(sent.filter(m => m.type === 'final_output')).toEqual([]);
    expect(sent.filter(m => m.type === 'turn_terminal').map(m => m.turnId)).toEqual([
      'om_host_a',
      'om_steered_b',
    ]);
  });

  it('still suppresses duplicate ACP final when host botmux send final settled the steered turn', async () => {
    const { scope, sent } = createControlHarness();
    scope.shouldSuppressBridgeEmit = shouldSuppressBridgeEmit;
    scope.finalDeliverySettlementAuthorization = () => ({
      kind: 'ledger',
      turnIds: new Set(['om_steered_b']),
    });
    scope.setCaptureIdentity('om_host_a');
    scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_b',
      acceptedAtMs: 2_000,
      hostTurnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    const afterSteerMs = Date.now() + 50;
    scope.readSendMarkers = () => [{
      sessionId: 'sid-onlyloops',
      turnId: 'om_host_a',
      responseKind: 'final',
      sentAtMs: afterSteerMs,
      content: 'Combined answer for A and B',
    }];

    scope.oscFinal({
      turnId: 'om_host_a',
      content: 'All done.',
      steeredTurns: [{ turnId: 'om_steered_b' }],
      startedAtMs: 500,
      completedAtMs: afterSteerMs + 50,
    });
    await Promise.resolve();

    expect(sent.filter(m => m.type === 'final_output')).toEqual([]);
    expect(sent.filter(m => m.type === 'turn_terminal').map(m => m.turnId)).toEqual([
      'om_host_a',
      'om_steered_b',
    ]);
  });

  it.each(['markers', 'ledger'] as const)('uses native host %s after A to B promotion when attributing C', async evidenceKind => {
    const { scope, sent } = createControlHarness();
    scope.shouldSuppressBridgeEmit = shouldSuppressBridgeEmit;
    scope.readSendMarkers = () => [{
      sessionId: 'sid-onlyloops', turnId: 'om_host_a', responseKind: 'final',
      sentAtMs: 3_000, content: 'Stage final for A/B',
    }];
    if (evidenceKind === 'ledger') {
      scope.finalDeliverySettlementAuthorization = (turnId: string) => turnId === 'om_host_a'
        ? { kind: 'ledger', turnIds: new Set<string>() }
        : { kind: 'unknown' };
    }
    scope.setCaptureIdentity('om_host_a');
    scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_b', acceptedAtMs: 2_000,
      hostTurnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    // A's explicit final promotes B while native host A remains active.
    scope.queuedTypeAheadTurns.length = 0;
    scope.setCaptureIdentity('om_steered_b');
    scope.markActiveTurnStarted({ turnId: 'om_steered_b' });

    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_c' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_c', acceptedAtMs: 4_000,
      hostTurnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    scope.oscFinal({
      turnId: 'om_host_a', content: 'Native answer for C',
      steeredTurns: [{ turnId: 'om_steered_b' }, { turnId: 'om_steered_c' }],
      startedAtMs: 500, completedAtMs: 5_000,
    });
    await Promise.resolve();

    expect(sent.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: 'om_steered_c', content: 'Native answer for C' }),
    ]);
  });

  it('attributes native output to the newest live steer when a newer steer is already terminal', async () => {
    const { scope, sent } = createControlHarness();
    scope.shouldSuppressBridgeEmit = shouldSuppressBridgeEmit;
    scope.readSendMarkers = () => [{
      sessionId: 'sid-onlyloops', turnId: 'om_host_a', responseKind: 'final',
      sentAtMs: 1_000, content: 'Earlier host final',
    }];
    scope.setCaptureIdentity('om_host_a');
    scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_b', acceptedAtMs: 2_000,
      hostTurnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_c' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_c', acceptedAtMs: 3_000,
      hostTurnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    scope.emittedTurnTerminals.claim('sid-onlyloops', 'om_steered_c', undefined, 'cancelled');
    scope.queuedTypeAheadTurns = scope.queuedTypeAheadTurns.filter((q: any) => q.turnId !== 'om_steered_c');
    scope.oscFinal({
      turnId: 'om_host_a', content: 'Native answer for B',
      steeredTurns: [{ turnId: 'om_steered_b' }, { turnId: 'om_steered_c' }],
      startedAtMs: 500, completedAtMs: 4_000,
    });
    await Promise.resolve();

    expect(sent.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: 'om_steered_b', content: 'Native answer for B' }),
    ]);
  });

  it('keeps host suppression when every steered member is already terminal', async () => {
    const { scope, sent } = createControlHarness();
    scope.shouldSuppressBridgeEmit = shouldSuppressBridgeEmit;
    scope.readSendMarkers = () => [{
      sessionId: 'sid-onlyloops', turnId: 'om_host_a', responseKind: 'final',
      sentAtMs: 1_000, content: 'Combined final',
    }];
    scope.setCaptureIdentity('om_host_a');
    scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    for (const [turnId, acceptedAtMs] of [['om_steered_b', 2_000], ['om_steered_c', 3_000]] as const) {
      scope.queuedTypeAheadTurns.push({ turnId });
      expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
        turnId, acceptedAtMs, hostTurnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
      })).toBe(true);
      scope.emittedTurnTerminals.claim('sid-onlyloops', turnId, undefined, 'cancelled');
    }
    scope.queuedTypeAheadTurns.length = 0;
    scope.oscFinal({
      turnId: 'om_host_a', content: 'Combined final',
      steeredTurns: [{ turnId: 'om_steered_b' }, { turnId: 'om_steered_c' }],
      startedAtMs: 500, completedAtMs: 4_000,
    });
    await Promise.resolve();
    expect(sent.filter(m => m.type === 'final_output')).toEqual([]);
  });

  it('uses runner acceptance time instead of delayed worker receipt when ordering host final', async () => {
    vi.useFakeTimers();
    try {
      const { scope, sent } = createControlHarness();
      scope.shouldSuppressBridgeEmit = shouldSuppressBridgeEmit;
      vi.setSystemTime(1_000);
      scope.setCaptureIdentity('om_host_a');
      scope.markActiveTurnStarted({ turnId: 'om_host_a' });
      expect(await scope.handleTrustedCodexAppMarker('turn_started', {
        turnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
      })).toBe(true);
      scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
      // Runner accepted B at 1.5s and host final followed at 2s, but OSC delivery
      // reaches the worker only at 3s.
      scope.readSendMarkers = () => [{
        sessionId: 'sid-onlyloops', turnId: 'om_host_a', responseKind: 'final',
        sentAtMs: 2_000, content: 'Combined final for A/B',
      }];
      vi.setSystemTime(3_000);
      expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
        turnId: 'om_steered_b', acceptedAtMs: 1_500,
        hostTurnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
      })).toBe(true);
      vi.setSystemTime(4_000);
      scope.oscFinal({
        turnId: 'om_host_a', content: 'Combined final for A/B',
        steeredTurns: [{ turnId: 'om_steered_b' }],
        startedAtMs: 500, completedAtMs: 4_000,
      });
      await Promise.resolve();
      expect(sent.filter(m => m.type === 'final_output')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed on legacy steer_accepted without an authoritative acceptance time', async () => {
    vi.useFakeTimers();
    try {
      const { scope, sent } = createControlHarness();
      scope.shouldSuppressBridgeEmit = shouldSuppressBridgeEmit;
      vi.setSystemTime(1_000);
      scope.setCaptureIdentity('om_host_a');
      scope.markActiveTurnStarted({ turnId: 'om_host_a' });
      expect(await scope.handleTrustedCodexAppMarker('turn_started', {
        turnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
      })).toBe(true);
      scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
      scope.readSendMarkers = () => [{
        sessionId: 'sid-onlyloops', turnId: 'om_host_a', responseKind: 'final',
        sentAtMs: 1_000, content: 'Legacy combined final',
      }];
      vi.setSystemTime(3_000);
      expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
        turnId: 'om_steered_b', hostTurnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
      })).toBe(true);
      vi.setSystemTime(4_000);
      scope.oscFinal({
        turnId: 'om_host_a', content: 'Legacy combined final',
        steeredTurns: [{ turnId: 'om_steered_b' }],
        startedAtMs: 500, completedAtMs: 4_000,
      });
      await Promise.resolve();
      expect(sent.filter(m => m.type === 'final_output')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles all steered turns across multiple mid-turn PID-marker promotions without orphaning earlier steers', async () => {
    const { scope, sent } = createControlHarness();
    scope.setCaptureIdentity('om_host_a');
    scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    // B is steered into A, then PID marker promotes A -> B; C is steered into A,
    // then PID marker promotes B -> C; finally D is steered into A while C is active.
    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_b',
      acceptedAtMs: 2_000,
      hostTurnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    scope.queuedTypeAheadTurns.length = 0;
    scope.setCaptureIdentity('om_steered_b');
    scope.markActiveTurnStarted({ turnId: 'om_steered_b' });

    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_c' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_c',
      acceptedAtMs: 3_000,
      hostTurnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    scope.queuedTypeAheadTurns.length = 0;
    scope.setCaptureIdentity('om_steered_c');
    scope.markActiveTurnStarted({ turnId: 'om_steered_c' });

    scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_d' });
    expect(await scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_d',
      acceptedAtMs: 4_000,
      hostTurnId: 'om_host_a',
      nativeSessionId: 'fl_sess_1',
    })).toBe(true);

    scope.oscFinal({
      turnId: 'om_host_a',
      content: '',
      steeredTurns: [{ turnId: 'om_steered_b' }, { turnId: 'om_steered_c' }, { turnId: 'om_steered_d' }],
    });
    await Promise.resolve();

    expect(scope.activeTurnAuthority.snapshot()).toBeUndefined();
    expect(scope.queuedTypeAheadTurns).toEqual([]);
    expect(sent.filter(m => m.type === 'turn_terminal').map(m => m.turnId)).toEqual([
      'om_host_a',
      'om_steered_c',
      'om_steered_b',
      'om_steered_d',
    ]);
  });

  it('never leaks Botmux logical turn ids as nativeTurnId across queued, host-steer, and post-final-steer reconciliations', async () => {
    // 1) Queued turn promotion without payload.nativeTurnId -> nativeTurnId must stay undefined.
    const queued = createControlHarness();
    queued.scope.setCaptureIdentity('om_host_a');
    queued.scope.queuedTypeAheadTurns.push({ turnId: 'om_queued_b', dispatchAttempt: 1 });
    queued.scope.oscFinal({ turnId: 'om_queued_b', dispatchAttempt: 1, content: 'queued reply' });
    await Promise.resolve();
    const queuedFinal = queued.sent.find(m => m.type === 'final_output');
    expect(queuedFinal).toMatchObject({ turnId: 'om_queued_b', content: 'queued reply' });
    expect(queuedFinal?.nativeTurnId).toBeUndefined();

    // 1b) Queued turn promotion WITH proven payload.nativeTurnId -> propagates that exact native id.
    const queuedWithNative = createControlHarness();
    queuedWithNative.scope.setCaptureIdentity('om_host_a');
    queuedWithNative.scope.queuedTypeAheadTurns.push({ turnId: 'om_queued_b', dispatchAttempt: 1 });
    queuedWithNative.scope.oscFinal({
      turnId: 'om_queued_b', dispatchAttempt: 1, nativeTurnId: 'acp-native-turn-1', content: 'queued reply',
    });
    await Promise.resolve();
    expect(queuedWithNative.sent.find(m => m.type === 'final_output')).toMatchObject({
      turnId: 'om_queued_b', nativeTurnId: 'acp-native-turn-1',
    });

    // 2) Host-steer reconciled with promoted current turn -> never leaks host turnId om_host_a as nativeTurnId.
    const hostSteer = createControlHarness();
    hostSteer.scope.setCaptureIdentity('om_host_a');
    hostSteer.scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await hostSteer.scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    hostSteer.scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
    expect(await hostSteer.scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_b', acceptedAtMs: 2_000, hostTurnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    hostSteer.scope.queuedTypeAheadTurns.length = 0;
    hostSteer.scope.setCaptureIdentity('om_steered_b');
    hostSteer.scope.markActiveTurnStarted({ turnId: 'om_steered_b' });
    hostSteer.scope.oscFinal({
      turnId: 'om_host_a', content: 'reconciled steer reply', steeredTurns: [{ turnId: 'om_steered_b' }],
    });
    await Promise.resolve();
    const hostSteerFinal = hostSteer.sent.find(m => m.type === 'final_output');
    expect(hostSteerFinal).toMatchObject({ turnId: 'om_steered_b', content: 'reconciled steer reply' });
    expect(hostSteerFinal?.nativeTurnId).toBeUndefined();

    // 3) Post-final steered ACP attribution -> never leaks host turnId om_host_a as nativeTurnId.
    const postFinal = createControlHarness();
    postFinal.scope.setCaptureIdentity('om_host_a');
    postFinal.scope.markActiveTurnStarted({ turnId: 'om_host_a' });
    expect(await postFinal.scope.handleTrustedCodexAppMarker('turn_started', {
      turnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    postFinal.scope.queuedTypeAheadTurns.push({ turnId: 'om_steered_b' });
    postFinal.scope.readSendMarkers = () => [{
      sessionId: 'sid-onlyloops', turnId: 'om_host_a', responseKind: 'final',
      sentAtMs: 1_000, content: 'host explicit final',
    }];
    expect(await postFinal.scope.handleTrustedCodexAppMarker('steer_accepted', {
      turnId: 'om_steered_b', acceptedAtMs: 2_000, hostTurnId: 'om_host_a', nativeSessionId: 'fl_sess_1',
    })).toBe(true);
    postFinal.scope.oscFinal({
      turnId: 'om_host_a', content: 'steered follow-up answer', steeredTurns: [{ turnId: 'om_steered_b' }],
    });
    await Promise.resolve();
    const postFinalMsg = postFinal.sent.find(m => m.type === 'final_output');
    expect(postFinalMsg).toMatchObject({ turnId: 'om_steered_b', content: 'steered follow-up answer' });
    expect(postFinalMsg?.nativeTurnId).toBeUndefined();
  });
});
