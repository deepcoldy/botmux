import { describe, expect, it, vi } from 'vitest';
import { TurnInactivityWatchdog, normalizeTurnInactivityTimeoutMs, type TurnInactivityTimeoutEvent } from '../src/services/turn-inactivity-watchdog.js';
import { ClaudeModelRequestClock } from '../src/services/claude-transcript.js';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

// 结构护栏(K1)：poll/terminal 闭包在 worker.ts，无法直接 import；经 AST 抽取真实函数
// 注入作用域，守的是 readiness 归属与 watchdog episode 在异常路径上的生命周期。
function executionScope(watchdog: TurnInactivityWatchdog, currentTurnId: string): Record<string, unknown> {
  return {
    currentBotmuxTurnId: currentTurnId, currentBotmuxDispatchAttempt: undefined,
    turnInactivityWatchdogForConfig: () => watchdog,
    isPromptReady: false, lastPtyProgressAtMs: 0, lastObservedPtyForInactivity: 0,
    ensureTurnInactivityPollTimer: vi.fn(), inputDeliveryEvidence: { start: vi.fn() },
    turnExecutionClock: { start: vi.fn() },
    workerSessionEventScope: {
      recordSubmission: vi.fn(), contextBinding: () => ({}), currentBinding: () => ({}),
    },
    send: vi.fn(),
  };
}

describe('turn inactivity worker lifecycle wiring', () => {
  it('keeps a freshly armed episode alive on a stale ready latch, then settles after busy + ready', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_t1', undefined, Date.now(), 'submitting', true);
    const scope: Record<string, unknown> = {
      currentBotmuxTurnId: 'om_t1', currentBotmuxDispatchAttempt: undefined,
      isPromptReady: true, lastPtyProgressAtMs: 0, lastObservedPtyForInactivity: 0,
      lastInitConfig: { locale: 'zh' }, turnInactivityWatchdogForConfig: () => watchdog,
      send: vi.fn(), t: (key: string) => key,
    };
    const poll = loadWorkerFunction<() => void>('pollTurnInactivityWatchdog', scope);

    poll();
    expect(watchdog.size()).toBe(1);
    expect(watchdog.snapshot('om_t1')?.seenBusy).toBe(false);
    scope.isPromptReady = false;
    poll();
    expect(watchdog.snapshot('om_t1')?.seenBusy).toBe(true);
    expect(watchdog.size()).toBe(1);
    scope.isPromptReady = true;
    poll();
    expect(watchdog.size()).toBe(0);
  });

  it('does not settle a new episode on the predecessor ready edge', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_typeahead', undefined, Date.now(), 'submitting', false);
    const scope: Record<string, unknown> = {
      currentBotmuxTurnId: 'om_typeahead', currentBotmuxDispatchAttempt: undefined,
      isPromptReady: false, lastPtyProgressAtMs: 0, lastObservedPtyForInactivity: 0,
      lastInitConfig: { locale: 'zh' }, turnInactivityWatchdogForConfig: () => watchdog,
      send: vi.fn(), t: (key: string) => key,
    };
    const poll = loadWorkerFunction<() => void>('pollTurnInactivityWatchdog', scope);

    poll();
    expect(watchdog.snapshot('om_typeahead')?.seenBusy).toBe(false);
    scope.isPromptReady = true;
    poll();
    expect(watchdog.size()).toBe(1);
    expect(watchdog.snapshot('om_typeahead')?.seenBusy).toBe(false);
    scope.isPromptReady = false;
    poll();
    expect(watchdog.snapshot('om_typeahead')?.seenBusy).toBe(true);
    scope.isPromptReady = true;
    poll();
    expect(watchdog.size()).toBe(0);
  });

  it('does not let predecessor PTY output prove the successor busy', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_typeahead_pty', undefined, Date.now(), 'submitting', false);
    const scope: Record<string, unknown> = {
      currentBotmuxTurnId: 'om_typeahead_pty', currentBotmuxDispatchAttempt: undefined,
      isPromptReady: false, lastPtyProgressAtMs: 123, lastObservedPtyForInactivity: 0,
      lastInitConfig: { locale: 'zh' }, turnInactivityWatchdogForConfig: () => watchdog,
      send: vi.fn(), t: (key: string) => key,
    };
    const poll = loadWorkerFunction<() => void>('pollTurnInactivityWatchdog', scope);

    // The predecessor emits one more PTY frame before becoming ready.
    poll();
    expect(watchdog.snapshot('om_typeahead_pty')?.seenBusy).toBe(false);
    scope.isPromptReady = true;
    poll();
    poll();
    expect(watchdog.snapshot('om_typeahead_pty')?.seenBusy).toBe(false);
    expect(watchdog.size()).toBe(1);

    // A fresh busy edge belongs to the successor; only now may ready settle it.
    scope.isPromptReady = false;
    poll();
    expect(watchdog.snapshot('om_typeahead_pty')?.seenBusy).toBe(true);
    scope.isPromptReady = true;
    poll();
    expect(watchdog.size()).toBe(0);
  });

  it('settles a PTY-only successor when revoke precedes the literal write', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    const scope = executionScope(watchdog, 'om_successor');
    scope.promptReadinessRevision = 0;
    const observe = loadWorkerFunction<(ready: boolean) => void>('observeTurnInactivityPromptReady', scope);
    scope.observeTurnInactivityPromptReady = observe;
    scope.invalidatePromptReadinessEvidence = loadWorkerFunction('invalidatePromptReadinessEvidence', scope);
    const revoke = loadWorkerFunction<() => void>('revokePromptReadiness', scope);
    const markStart = loadWorkerFunction<(turnId: string, attempt?: number, opts?: { ownWriteBusy?: boolean }) => void>('markTurnExecutionStart', scope);

    // Promotion's level sample arrives before the literal-write episode exists.
    observe(true);
    expect(watchdog.size()).toBe(0);
    revoke();
    markStart('om_successor', undefined, { ownWriteBusy: true });
    expect(watchdog.snapshot('om_successor')).toMatchObject({ lastPromptReady: false, seenBusy: true });

    // Only unattributed PTY activity follows; the literal write already proves busy.
    watchdog.notePtyActivity('om_successor', undefined, 123);
    observe(true);
    expect(watchdog.size()).toBe(0);
    expect(watchdog.poll(60_000)).toEqual([]);
  });

  it('does not grant own-write busy evidence across turn identities', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    const scope = executionScope(watchdog, 'om_predecessor');
    const markStart = loadWorkerFunction<(turnId: string, attempt?: number, opts?: { ownWriteBusy?: boolean }) => void>('markTurnExecutionStart', scope);
    const observe = loadWorkerFunction<(ready: boolean) => void>('observeTurnInactivityPromptReady', scope);

    // The arm names a successor, but the current capture is still the predecessor.
    markStart('om_successor', undefined, { ownWriteBusy: true });
    expect(watchdog.snapshot('om_successor')).toMatchObject({ seenBusy: false });
    observe(true);
    expect(watchdog.size()).toBe(1);
  });

  it.each(['advanceQueuedTypeAheadTurn', 'promoteOnlyLoopsQueuedTurn'] as const)('re-samples readiness under the promoted successor identity (%s)', promotion => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_successor', undefined, 0, 'submitting', false);
    const scope: Record<string, unknown> = {
      currentBotmuxTurnId: 'om_predecessor', currentBotmuxDispatchAttempt: undefined,
      turnInactivityWatchdogForConfig: () => watchdog,
      isPromptReady: true, durableTurnInFlight: false,
      currentTurnHasFinalEvidence: () => false, syncQueuedTurnsFromMarkerDisk: () => false,
      queuedTypeAheadTurns: [{ turnId: 'om_successor' }], turnTerminalEmitted: () => false,
      settledAbsorbedTurnsByKey: new Set(), dropQueuedTurnRecord: vi.fn(),
      setCaptureIdentity: (turnId: string, attempt?: number) => {
        scope.currentBotmuxTurnId = turnId;
        scope.currentBotmuxDispatchAttempt = attempt;
      },
      markTurnRetired: vi.fn(), rememberQueuedTurnAdvanceForPendingReady: vi.fn(),
      markActiveTurnStarted: vi.fn(), writeCliPidMarker: vi.fn(), publishSandboxRelayCapability: vi.fn(),
      cancelAntigravityFoldedReconcilePending: vi.fn(), retireSkippedQueuedPrefix: vi.fn(),
      log: vi.fn(), promptReadinessRevision: 0,
    };
    scope.invalidatePromptReadinessEvidence = loadWorkerFunction('invalidatePromptReadinessEvidence', scope);
    const observe = loadWorkerFunction<(ready: boolean) => void>('observeTurnInactivityPromptReady', scope);
    scope.observeTurnInactivityPromptReady = observe;
    const revoke = loadWorkerFunction<() => void>('revokePromptReadiness', scope);
    const advance = loadWorkerFunction<(...args: any[]) => boolean>(promotion, scope);

    // This ready edge belongs to the predecessor. Promotion then rotates identity.
    observe(true);
    expect(scope.currentBotmuxTurnId).toBe('om_predecessor');
    const promoted = promotion === 'advanceQueuedTypeAheadTurn'
      ? advance('prompt_ready')
      : advance('om_successor', undefined, 'prompt_ready');
    expect(promoted).toBe(true);
    expect(scope.currentBotmuxTurnId).toBe('om_successor');
    expect(watchdog.snapshot('om_successor')).toMatchObject({ lastPromptReady: true, seenBusy: false });

    // No poll is needed: the successor's own revoke and ready now form the edge.
    revoke();
    expect(watchdog.snapshot('om_successor')?.seenBusy).toBe(true);
    observe(true);
    expect(watchdog.size()).toBe(0);
  });

  it.each(['observer', 'markPromptReady'] as const)('settles a fast successor through synchronous readiness edges (%s)', readyEdge => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_fast_successor', undefined, 0, 'submitting', false);
    const scope: Record<string, unknown> = {
      currentBotmuxTurnId: 'om_fast_successor', currentBotmuxDispatchAttempt: undefined,
      turnInactivityWatchdogForConfig: () => watchdog,
      promptReadinessRevision: 0,
      isPromptReady: false, isFlushing: false, durableTurnInFlight: false,
      preserveActiveTurnAuthorityForReady: false,
      releaseActiveTurnAuthority: vi.fn(() => false),
      lastInitConfig: { cliId: 'claude-code' }, effectiveBackendType: 'tmux',
      pendingMessages: [], pendingRawInputs: [], pendingAdoptMessages: [], pendingSessionRename: null,
      queuedTypeAheadTurns: [], promptReadyEdges: 0, decideQueuedReadyTransition, promptReadyDisplacedTurns: [],
      ptyOutputGeneration: { snapshot: () => 1 },
      inflightInputs: { onTurnComplete: vi.fn(), takeStartedCarryOver: vi.fn(() => []) },
      backgroundTaskTracker: { pendingTurnAgents: () => 0 },
      structuredBridgeIs: () => false, antigravityBridgeState: () => ({}),
      codexBridgeDrainAndMaybeEmit: vi.fn(), spawnArgvInitialPromptBusy: false, spawnArgvNeedsWorkingSeed: false,
      renderer: { snapshot: () => ({ content: '' }) },
      idleDetector: { isStartupPending: () => false, adoptPromptReady: vi.fn(), reset: vi.fn() },
      freshnessInputQueue: { onPromptReady: vi.fn() }, isCodexAppCliId: () => false,
      hasStructuredLifecycleBlock: () => false, releaseInterruptedStructuredBridgeOnFirstPrompt: vi.fn(),
      bridgeQueue: { cliQueueDrained: vi.fn() }, currentCodexObservedPid: vi.fn(),
      currentInputDeliveryQuarantine: () => false, holdForNativeSessionFork: () => false,
      probeStartupBlocker: () => false, readyGate: { shouldHold: () => false },
      publishScreenStatus: vi.fn(), classifyUsageLimitWithNativeEvidence: () => ({}),
      projectedRuntimeScreenStatus: () => 'idle', backgroundWaitPayload: () => ({}), modelRequestPayload: () => ({}),
      modelRequestClock: new ClaudeModelRequestClock(), flushPending: vi.fn(), log: vi.fn(),
      localPassthroughTurnTracker: { peek: () => [], takeReadyToSettle: vi.fn(() => []), drop: vi.fn() },
      traexNativeContinuation: { notePromptReady: vi.fn() }, busyReadyDeferral: { clear: vi.fn() },
    };
    for (const name of ['traexFirstPromptViewportRejects', 'currentPostTerminalInputFence',
      'spawnArgvTurnStartGateHolds', 'syncQueuedTurnsFromMarkerDisk', 'shouldFlushInjectionsFirst']) scope[name] = () => false;
    for (const name of ['stopStructuredStartGraceRecheck', 'stopBusyPatternIdleProbe',
      'judgeClaudeBridgeTurn', 'settleSessionRenameOnPrompt', 'releaseRawInputRestartGate',
      'maybeEmitWorkflowTranscriptOutput', 'send', 'refreshBackgroundWait', 'settleRestartAttemptOnReady',
      'advanceQueuedTypeAheadTurn']) scope[name] = vi.fn();
    scope.invalidatePromptReadinessEvidence = loadWorkerFunction('invalidatePromptReadinessEvidence', scope);
    const revoke = loadWorkerFunction<() => void>('revokePromptReadiness', scope);
    const observe = loadWorkerFunction<(ready: boolean) => void>('observeTurnInactivityPromptReady', scope);
    scope.observeTurnInactivityPromptReady = observe;
    const markReady = loadWorkerFunction<() => void>('markPromptReady', scope);

    // The predecessor's ready edge is rejected, exactly as it is at 1 Hz.
    observe(true);
    expect(watchdog.snapshot('om_fast_successor')?.seenBusy).toBe(false);
    expect(watchdog.size()).toBe(1);
    // The successor starts and finishes entirely between polls.
    revoke();
    expect(watchdog.snapshot('om_fast_successor')?.seenBusy).toBe(true);
    if (readyEdge === 'observer') observe(true);
    else {
      const stop = new Error('stop-after-watchdog-ready');
      scope.refreshBackgroundWait = () => { throw stop; };
      expect(markReady).toThrow(stop);
    }
    expect(watchdog.size()).toBe(0);
    expect(watchdog.poll(60_000)).toEqual([]);
  });

  it('does not let a rejected stale terminal clear a re-armed episode', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_stale_runtime', 2, 0);
    const emitTurnTerminal = loadWorkerFunction<(turnId: string, status: 'completed', errorCode?: string, dispatchAttempt?: number) => void>(
      'emitTurnTerminal',
      {
        sessionId: 'session_probe', turnInactivityWatchdog: watchdog,
        workerSessionEventScope: { ownsExecutionEvent: () => false },
      },
    );

    emitTurnTerminal('om_stale_runtime', 'completed', undefined, 2);
    expect(watchdog.size()).toBe(1);
  });

  it('attempts Ctrl-C and re-arms the episode when hard-timeout terminal publication fails', () => {
    const watchdog = new TurnInactivityWatchdog(1_000);
    watchdog.start('om_ipc_timeout', 3, 0);
    const event = watchdog.poll(1_000)[0] as TurnInactivityTimeoutEvent;
    expect(watchdog.size()).toBe(0);
    const handleTermAction = vi.fn(async () => {});
    const settle = loadWorkerFunction<(event: TurnInactivityTimeoutEvent) => void>('settleInactiveTurn', {
      log: vi.fn(), turnInactivityTerminalEvidence: undefined,
      turnInactivityWatchdogForConfig: () => watchdog,
      isPromptReady: false,
      emitTurnTerminal: () => { throw new Error('injected IPC send failure'); },
      handleTermAction,
    });

    settle(event);
    expect(handleTermAction).toHaveBeenCalledExactlyOnceWith('ctrlc');
    expect(watchdog.size()).toBe(1);
    expect(watchdog.snapshot('om_ipc_timeout', 3)?.lastStage).toBe(event.lastStage);
  });
});

describe('turnInactivityWatchdogForConfig native-timeout CLI exclusion', () => {
  function loadConfig(cliId: string, existingWatchdog?: unknown) {
    const clear = vi.fn();
    const scope: Record<string, unknown> = {
      lastInitConfig: { cliId, turnInactivityTimeoutMs: 60_000, backendType: 'pty' },
      normalizeTurnInactivityTimeoutMs,
      TurnInactivityWatchdog,
      turnInactivityWatchdog: existingWatchdog === undefined ? undefined : existingWatchdog,
      turnInactivityConfiguredMs: undefined,
    };
    const fn = loadWorkerFunction<() => TurnInactivityWatchdog | undefined>(
      'turnInactivityWatchdogForConfig', scope,
    );
    return { fn, clear };
  }

  it('excludes Linbo because its runner owns the native turn timeout', () => {
    const clear = vi.fn();
    const { fn } = loadConfig('linbo', { clear });
    expect(fn()).toBeUndefined();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('keeps the existing native-timeout CLI (onlyloops) excluded', () => {
    const { fn } = loadConfig('onlyloops');
    expect(fn()).toBeUndefined();
  });

  it('arms the local quiet watchdog for a non-native CLI (claude-code)', () => {
    const { fn } = loadConfig('claude-code');
    const watchdog = fn();
    expect(watchdog).toBeInstanceOf(TurnInactivityWatchdog);
    watchdog?.clear();
  });
});
