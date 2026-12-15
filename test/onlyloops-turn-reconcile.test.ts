import { MinimaxFinalReceiver } from '../src/services/minimax-final-control.js';
import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { resolveCodexAppFinalTurnIdentity } from '../src/adapters/cli/codex-app-turn.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { normalizeOnlyLoopsCotMarker } from '../src/services/onlyloops-cot.js';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import { terminalReleasesDurableTurn } from '../src/utils/pending-input-queue.js';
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
    bridgeGateInputForTurn: () => ({}),
    notifyExplicitRepliesObserved: vi.fn(),
    attributableExplicitReplyMarkersForTurnWindow: () => [],
    shouldSuppressBridgeEmit: () => false,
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
    redriveHeldBotInputAtTurnBoundary: vi.fn(),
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
});
