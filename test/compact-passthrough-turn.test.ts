import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { TurnExecutionClock } from '../src/services/turn-execution-clock.js';
import {
  CompactPassthroughTurnTracker,
  isCompactPassthroughTurnEligible,
  isCompactPassthroughSupported,
} from '../src/core/compact-passthrough-turn.js';
import { isHumanInboundTurnId } from '../src/core/reply-target.js';
import { isCompactCommandContent } from '../src/core/passthrough-commands.js';
import { classifyRawDispatchFailure } from '../src/core/raw-dispatch-failure.js';
import { claudeSwitchKindForCommand } from '../src/utils/claude-switch-confirm.js';
import { claudeBtwQuestion } from '../src/utils/claude-btw-overlay.js';
import { finalizeRawCommandDelivery } from '../src/core/raw-command-writer.js';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import {
  shouldArmPostHookPromptEvidenceFallback,
  shouldWaitForPostSessionStartPromptEvidence,
} from '../src/utils/input-gate.js';
import { lateStartupSessionStartFollowsFallbackWrite } from '../src/utils/ready-gate.js';
import type { WorkerToDaemon } from '../src/types.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

/**
 * A `/compact` passthrough reaches the model and rewrites the CLI transcript,
 * but it produces no assistant reply. Without the compaction-complete signal
 * its round never terminalled, so the reply card stayed on "working" until the
 * next user turn superseded it (and after a daemon restart it surfaced as a
 * failed task).
 */
function createCompactWorkerHarness(opts: {
  cliId?: string;
  effectiveBackendType?: string;
  runnerFramedInput?: boolean;
} = {}) {
  const sent: WorkerToDaemon[] = [];
  const emittedTurnTerminals = new TurnTerminalDeduper();
  const turnExecutionClock = new TurnExecutionClock();
  const compactPassthroughTurnTracker = new CompactPassthroughTurnTracker();
  const backend = { id: 'hc' };

  const scope: Record<string, unknown> = {
    sessionId: 'sess-compact-pt',
    lastInitConfig: {
      cliId: opts.cliId ?? 'claude-code',
      adoptMode: false,
      apiOnly: false,
    },
    cliAdapter: {
      id: opts.cliId ?? 'claude-code',
      runnerFramedInput: opts.runnerFramedInput ?? false,
      reliableTurnTerminal: true,
    },
    effectiveBackendType: opts.effectiveBackendType ?? 'hc',
    backend,
    cliSpawnGeneration: 1,
    cliLifetimeNonce: 1,
    isPromptReady: true,
    promptReadyEdges: 0,
    awaitingFirstPrompt: false,
    awaitingPostSessionStartPromptEvidence: false,
    isSettlingFirstFlush: false,
    cliRestartInProgress: false,
    replacementSpawnInProgress: false,
    commandLineWritesPending: 0,
    rawInputWriteGeneration: 0,
    tmuxScrolledHalfPages: 0,
    durableTurnInFlight: false,
    reattachOpenTurnGate: false,
    isFlushing: false,
    consecutiveInWorkerRestarts: 0,
    requeuedInflightAtSpawn: 0,
    remoteRunnerRecoveredTurnInFlight: false,
    bareShellLaunchBlocked: false,
    antigravityFoldedBackgroundHold: false,
    spawnArgvInitialPromptBusy: false,
    spawnArgvNeedsWorkingSeed: false,
    preserveActiveTurnAuthorityForReady: false,
    forceReadyAfterTurnTerminal: false,
    queuedTurnAdvanceConsumedForPrompt: undefined,
    cliSubmissionInFlight: null,
    pendingMessages: [],
    pendingAdoptMessages: [],
    pendingRawInputs: [],
    pendingInjections: [],
    pendingSessionRename: null,
    queuedTypeAheadTurns: [],
    currentBotmuxTurnId: undefined,
    currentBotmuxDispatchAttempt: undefined,
    currentBotmuxCallerOpenId: undefined,
    currentVcMeetingImTurnOrigin: undefined,
    traexAutoModelController: null,
    traexQuotaPending: undefined,
    traexModelAccessSwitchNotice: undefined,
    codexAutoUpgrade: undefined,
    codexUpgradeTimer: null,
    codexRuntimeObservedGeneration: 0,
    persistCodexRunnerBuildOnReady: false,
    kimiActivityObserver: null,
    thinkingTurn: undefined,
    captureTurnFailureDiagnostics: false,
    lastTurnFailureSurfacedAtMs: 0,
    daemonCotHoldMayBeActive: false,
    submitFailureChains: new Map(),
    renderer: null,
    stuckDetector: null,
    workerSessionEventScope: undefined,
    idleDetector: {
      isStartupPending: () => false,
      reset: vi.fn(),
      adoptPromptReady: vi.fn(),
      resetReadyEvidence: vi.fn(),
    },
    freshnessInputQueue: {
      prependRaw: vi.fn(),
      enqueueRaw: vi.fn(),
      onPromptReady: () => 'continue',
    },
    readyGate: { shouldHold: () => false, isArmed: false, isReceived: false },
    inflightInputs: { onTurnComplete: vi.fn(), takeStartedCarryOver: () => [] },
    bridgeQueue: { cliQueueDrained: vi.fn() },
    bridgeBlindTurnWatch: { noteCompactionFinished: vi.fn() },
    codexBridgeQueue: {
      peek: () => [],
      hasBlockingTurn: () => false,
      preStartLeaseRemainingMs: () => undefined,
      dropPendingTurn: () => false,
    },
    ptyOutputGeneration: { snapshot: () => 1 },
    usageLimitTracker: { beginTurn: vi.fn() },
    currentUsageLimitSnapshot: () => ({}),
    activeTurnAuthority: {
      inheritOrStartControl: vi.fn(() => true),
      snapshot: () => undefined,
    },
    traexNativeContinuation: { notePromptReady: vi.fn() },
    emittedTurnTerminals,
    turnExecutionClock,
    compactPassthroughTurnTracker,
    isCompactPassthroughTurnEligible,
    isCompactPassthroughSupported,
    isHumanInboundTurnId,
    isCompactCommandContent,
    COMPACT_PASSTHROUGH_TIMEOUT_MS: 5 * 60_000,
    lateStartupSessionStartFollowsFallbackWrite,
    shouldWaitForPostSessionStartPromptEvidence,
    shouldArmPostHookPromptEvidenceFallback,
    armPostHookPromptEvidenceFallback: vi.fn(),
    releaseReadyGate: vi.fn(),
    markPromptReady: vi.fn(),
    turnTerminalEmitted: (turnId: string, dispatchAttempt?: number) =>
      emittedTurnTerminals.statusOf('sess-compact-pt', turnId, dispatchAttempt) !== undefined,
    send: (msg: WorkerToDaemon) => { sent.push(msg); },
    log: vi.fn(),
    t: (key: string) => key,
    cliName: () => opts.cliId ?? 'claude-code',
    isWorkflowWorker: () => false,
    SubmissionWriteError: class extends Error {
      recoveryFailureReason?: string;
      submissionStarted?: boolean;
    },
    classifyRawDispatchFailure,
    finalizeRawCommandDelivery,
    claudeSwitchKindForCommand,
    claudeBtwQuestion,
    armSwitchConfirm: vi.fn(),
    disarmSwitchConfirm: vi.fn(),
    armBtwCapture: vi.fn(),
    disarmBtwCapture: vi.fn(),
    applyMojoLivePatch: vi.fn(),
    stampMojoTurnMark: vi.fn(),
    writeCliPidMarker: vi.fn(),
    publishSandboxRelayCapability: vi.fn(),
    markTurnRetired: vi.fn(),
    setCaptureIdentity: vi.fn((turnId?: string, dispatchAttempt?: number) => {
      scope.currentBotmuxTurnId = turnId;
      scope.currentBotmuxDispatchAttempt = dispatchAttempt;
    }),
    markTurnExecutionStart: vi.fn((turnId?: string, dispatchAttempt?: number) => {
      const startedAtMs = Date.now();
      turnExecutionClock.start(turnId, dispatchAttempt, startedAtMs);
      if (turnId) sent.push({ type: 'turn_execution_started', turnId, dispatchAttempt, startedAtMs });
    }),
    sendRawCommandLineWithRecoveryFence: vi.fn(async (_be: unknown, _content: string, beforeWrite?: () => void) => {
      beforeWrite?.();
    }),
    sendToPty: vi.fn(),
    flushPending: vi.fn(),
    shouldFlushInjectionsFirst: () => false,
    currentInputDeliveryQuarantine: () => false,
    currentPostTerminalInputFence: () => false,
    traexNativeStartupInputIsPending: () => false,
    traexFirstPromptViewportRejects: () => false,
    probeStartupBlocker: () => false,
    holdForNativeSessionFork: () => false,
    stopBusyPatternIdleProbe: vi.fn(),
    stopStructuredStartGraceRecheck: vi.fn(),
    spawnArgvTurnStartGateHolds: () => false,
    releaseInterruptedStructuredBridgeOnFirstPrompt: vi.fn(),
    openClaudeLifecycleTurn: () => undefined,
    bridgeHeadTurnAwaitingTerminal: () => false,
    hasStructuredLifecycleBlock: () => false,
    decideQueuedReadyTransition,
    releaseActiveTurnAuthority: vi.fn(() => false),
    releaseTerminatedActiveTurnAuthority: vi.fn(),
    scheduleConsumedQueuedTurnAdvance: vi.fn(),
    retireTerminatedQueuedTurn: vi.fn(),
    terminalReleasesDurableTurn: () => false,
    flushQueuedInputAfterTurnStartEvidence: vi.fn(),
    currentCodexObservedPid: vi.fn(),
    cancelSubmitFailureChainForTerminal: vi.fn(),
    turnFailedWithoutOutput: () => false,
    judgeClaudeBridgeTurn: vi.fn(),
    settleSessionRenameOnPrompt: vi.fn(),
    syncQueuedTurnsFromMarkerDisk: () => false,
    advanceQueuedTypeAheadTurn: vi.fn(),
    releaseRawInputRestartGate: vi.fn(),
    maybeEmitWorkflowTranscriptOutput: vi.fn(),
    refreshBackgroundWait: vi.fn(),
    settleRestartAttemptOnReady: vi.fn(),
    shouldFoldBackgroundUpdates: false,
    foldBackgroundUpdatesEnabled: () => false,
  };

  scope.emitTurnTerminal = loadWorkerFunction('emitTurnTerminal', scope);
  scope.armCompactPassthroughTurn = loadWorkerFunction<
    (msg: any, generation: number, targetBackend: unknown) => void
  >('armCompactPassthroughTurn', scope);
  scope.armCompactPassthroughTimeout = loadWorkerFunction<() => void>('armCompactPassthroughTimeout', scope);
  scope.clearCompactPassthroughTimeout = loadWorkerFunction<() => void>('clearCompactPassthroughTimeout', scope);
  scope.failExpiredCompactPassthroughTurns = loadWorkerFunction<() => void>('failExpiredCompactPassthroughTurns', scope);
  scope.drainPendingCompactPassthroughTurnsOnTeardown = loadWorkerFunction<(reason: string) => void>(
    'drainPendingCompactPassthroughTurnsOnTeardown', scope,
  );
  scope.settleCompletedCompactPassthroughTurns = loadWorkerFunction<() => void>(
    'settleCompletedCompactPassthroughTurns', scope,
  );
  const deliverRawInput = loadWorkerFunction<(msg: any) => Promise<void>>('deliverRawInput', scope);

  return {
    scope,
    sent,
    deliverRawInput,
    tracker: compactPassthroughTurnTracker,
    terminals: () => sent.filter((m): m is Extract<WorkerToDaemon, { type: 'turn_terminal' }> => m.type === 'turn_terminal'),
  };
}

describe('isCompactPassthroughTurnEligible', () => {
  it('accepts only the /compact command family', () => {
    const base = {
      content: '/compact',
      turnId: 'om_compact_1',
      cliId: 'claude-code',
      isRemoteBackend: false,
      runnerFramedInput: false,
    };
    expect(isCompactPassthroughTurnEligible(base)).toBe(true);
    expect(isCompactPassthroughTurnEligible({ ...base, content: '/compact focus on auth' })).toBe(true);
    expect(isCompactPassthroughTurnEligible({ ...base, content: '/COMPACT' })).toBe(true);
  });

  it('never claims a passthrough that answers with content', () => {
    const base = {
      content: '/compact',
      turnId: 'om_compact_1',
      cliId: 'claude-code',
      isRemoteBackend: false,
      runnerFramedInput: false,
    };
    for (const content of [
      '/review', '/code-review', '/security-review', '/btw why did that fail?',
      '/goal ship it', '/my-custom-skill run', '/clear', '/model', 'hello world',
      '/compactness', '',
    ]) {
      expect(isCompactPassthroughTurnEligible({ ...base, content }), `${content} must not be a compaction turn`).toBe(false);
    }
  });

  it('requires an explicit turn identity and refuses remote/framed runners', () => {
    const base = {
      content: '/compact',
      turnId: 'om_compact_1',
      cliId: 'claude-code',
      isRemoteBackend: false,
      runnerFramedInput: false,
    };
    expect(isCompactPassthroughTurnEligible({ ...base, turnId: undefined })).toBe(false);
    expect(isCompactPassthroughTurnEligible({ ...base, isRemoteBackend: true })).toBe(false);
    expect(isCompactPassthroughTurnEligible({ ...base, runnerFramedInput: true })).toBe(false);
  });

  it('only claims a round that belongs to a human inbound turn', () => {
    const base = {
      content: '/compact',
      turnId: 'om_compact_1',
      cliId: 'claude-code',
      isRemoteBackend: false,
      runnerFramedInput: false,
    };
    // The daemon's own maintenance rounds are announced by the daemon's status
    // card / idle notice and must not gain a second terminal of their own.
    expect(isCompactPassthroughTurnEligible({ ...base, turnId: 'auto-compact:m1x2y3' })).toBe(false);
    expect(isCompactPassthroughTurnEligible({ ...base, turnId: 'auto-compact:idle:m1x2y3' })).toBe(false);
    expect(isCompactPassthroughTurnEligible({ ...base, turnId: 'join_abc' })).toBe(true);
  });

  it('only claims a CLI that reports the compaction hooks', () => {
    const base = {
      content: '/compact',
      turnId: 'om_compact_1',
      isRemoteBackend: false,
      runnerFramedInput: false,
    };
    for (const cliId of ['claude-code', 'seed', 'relay', 'genius']) {
      expect(isCompactPassthroughTurnEligible({ ...base, cliId }), cliId).toBe(true);
    }
    // A Codex / Codex-App / custom CLI has no SessionStart(source=compact)
    // signal, so tracking it would only add a spurious timeout failure.
    for (const cliId of ['codex', 'codex-app', 'cursor', 'opencode', undefined]) {
      expect(isCompactPassthroughTurnEligible({ ...base, cliId }), String(cliId)).toBe(false);
    }
  });
});

describe('CompactPassthroughTurnTracker state invariants', () => {
  it('settles a pending compaction turn exactly once', () => {
    const tracker = new CompactPassthroughTurnTracker();
    tracker.arm({ turnId: 'om_compact_1', cliSpawnGeneration: 1, armedAtMs: 1_000, human: true });

    const completed = tracker.takeCompleted({
      cliSpawnGeneration: 1,
      alreadySettled: () => false,
    });
    expect(completed.map(entry => entry.turnId)).toEqual(['om_compact_1']);
    expect(tracker.takeCompleted({ cliSpawnGeneration: 1, alreadySettled: () => false })).toEqual([]);
  });

  it('settles only the oldest pending round; the next waits for its own signal', () => {
    // Claude compacts one request at a time and the CLI input queue is FIFO, so
    // one SessionStart(compact) closes the oldest round only.
    const tracker = new CompactPassthroughTurnTracker();
    tracker.arm({ turnId: 'om_old', cliSpawnGeneration: 1, armedAtMs: 1_000, human: true });
    tracker.arm({ turnId: 'om_new', cliSpawnGeneration: 1, armedAtMs: 2_000, human: true });

    const first = tracker.takeCompleted({
      cliSpawnGeneration: 1,
      alreadySettled: () => false,
    });
    expect(first.map(entry => entry.turnId)).toEqual(['om_old']);
    expect(tracker.peek().map(entry => entry.turnId)).toEqual(['om_new']);

    const second = tracker.takeCompleted({
      cliSpawnGeneration: 1,
      alreadySettled: () => false,
    });
    expect(second.map(entry => entry.turnId)).toEqual(['om_new']);
    expect(tracker.peek()).toEqual([]);
  });

  it('never settles a turn of an older CLI generation and skips already-settled turns', () => {
    const tracker = new CompactPassthroughTurnTracker();
    tracker.arm({ turnId: 'om_gen1', cliSpawnGeneration: 1, armedAtMs: 1_000, human: true });
    expect(tracker.takeCompleted({ cliSpawnGeneration: 2, alreadySettled: () => false })).toEqual([]);

    tracker.arm({ turnId: 'om_gen2', cliSpawnGeneration: 2, armedAtMs: 2_000, human: true });
    expect(tracker.takeCompleted({
      cliSpawnGeneration: 2,
      alreadySettled: turnId => turnId === 'om_gen2',
    })).toEqual([]);
  });

  it('expires only the turns that waited past the bound', () => {
    const tracker = new CompactPassthroughTurnTracker();
    tracker.arm({ turnId: 'om_old', cliSpawnGeneration: 1, armedAtMs: 1_000, human: true });
    tracker.arm({ turnId: 'om_new', cliSpawnGeneration: 1, armedAtMs: 50_000, human: true });

    const expired = tracker.takeExpired(301_000, 5 * 60_000);
    expect(expired.map(entry => entry.turnId)).toEqual(['om_old']);
    expect(tracker.peek().map(entry => entry.turnId)).toEqual(['om_new']);
  });

  it('drops a turn another path already settled', () => {
    const tracker = new CompactPassthroughTurnTracker();
    tracker.arm({ turnId: 'om_compact_1', cliSpawnGeneration: 1, armedAtMs: 1_000, human: true });
    tracker.drop('om_compact_1');
    expect(tracker.peek()).toEqual([]);
  });
});

describe('worker /compact passthrough turn lifecycle', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('arms the compaction turn on the real raw_input delivery path and settles it on the completion signal', async () => {
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });

    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_compact_1' });

    // The compaction round is pending, and no terminal was invented for it.
    expect(h.tracker.peek().map(entry => entry.turnId)).toEqual(['om_compact_1']);
    expect(h.terminals()).toEqual([]);

    h.scope.settleCompletedCompactPassthroughTurns();

    expect(h.terminals()).toEqual([
      expect.objectContaining({
        type: 'turn_terminal',
        sessionId: 'sess-compact-pt',
        turnId: 'om_compact_1',
        status: 'completed',
        outputDisposition: 'nothing_to_send',
      }),
    ]);
    expect(h.tracker.peek()).toEqual([]);
  });

  it('settles the round from the SessionStart(compact) signal itself', async () => {
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_compact_1' });

    const handleSessionReadySignal = loadWorkerFunction<(msg: { source?: string }) => void>(
      'handleSessionReadySignal', h.scope,
    );
    // A non-compaction SessionStart (startup/resume/clear) must not settle it.
    handleSessionReadySignal({ source: 'startup' });
    expect(h.terminals()).toEqual([]);

    handleSessionReadySignal({ source: 'compact' });
    expect(h.terminals()).toEqual([
      expect.objectContaining({
        turnId: 'om_compact_1',
        status: 'completed',
        outputDisposition: 'nothing_to_send',
      }),
    ]);
  });

  it.each([
    ['/review', 'om_review_1'],
    ['/code-review', 'om_cr_1'],
    ['/security-review', 'om_sr_1'],
    ['/btw why did that fail?', 'om_btw_1'],
    ['/my-custom-skill run', 'om_skill_1'],
  ])('never settles the content-answering passthrough %s on a compaction signal', async (content, turnId) => {
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content, turnId });

    expect(h.tracker.peek()).toEqual([]);
    h.scope.settleCompletedCompactPassthroughTurns();
    expect(h.terminals()).toEqual([]);
  });

  it('fails the round when the completion signal never arrives', async () => {
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_compact_1' });

    vi.advanceTimersByTime(5 * 60_000);

    expect(h.terminals()).toEqual([
      expect.objectContaining({
        turnId: 'om_compact_1',
        status: 'failed',
        errorCode: 'compact_passthrough_timeout',
      }),
    ]);
    expect(h.tracker.peek()).toEqual([]);
  });

  it('does not arm a compaction turn when the raw write failed', async () => {
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });
    h.scope.sendRawCommandLineWithRecoveryFence = vi.fn(async () => {
      throw new Error('PTY write EIO');
    });

    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_compact_fail' });

    expect(h.tracker.peek()).toEqual([]);
    expect(h.terminals()).toEqual([
      expect.objectContaining({
        turnId: 'om_compact_fail',
        status: 'ambiguous',
        errorCode: 'raw_input_write_failed',
      }),
    ]);
  });

  it('does not arm a compaction turn for a CLI without the compaction hooks', async () => {
    // A Codex `/compact` never reports SessionStart(source=compact), so the
    // round would only ever be failed by the timeout.
    const h = createCompactWorkerHarness({ cliId: 'codex' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_compact_codex' });

    expect(h.tracker.peek()).toEqual([]);

    h.scope.settleCompletedCompactPassthroughTurns();
    expect(h.terminals()).toEqual([]);
  });

  it('keeps a daemon maintenance round as a silent FIFO marker and emits no terminal', async () => {
    // The daemon announces its own maintenance rounds itself (status card /
    // idle notice); the worker must not add a terminal, but the marker keeps
    // FIFO order so a maintenance compact ahead of a human one consumes the
    // first completion signal.
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'auto-compact:abc' });

    expect(h.tracker.peek().map(e => ({ turnId: e.turnId, human: e.human }))).toEqual([
      { turnId: 'auto-compact:abc', human: false },
    ]);

    h.scope.settleCompletedCompactPassthroughTurns();
    expect(h.terminals()).toEqual([]);
    expect(h.tracker.peek()).toEqual([]);
  });

  it('does not fail a silent maintenance marker on timeout', async () => {
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'auto-compact:abc' });

    vi.advanceTimersByTime(5 * 60_000);

    expect(h.terminals()).toEqual([]);
    expect(h.tracker.peek()).toEqual([]);
  });

  it('attributes the first completion signal to the maintenance compact ahead of the human one', async () => {
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });
    // Threshold auto-compact is written first and keeps running; the human's
    // `/compact` is queued behind it in the same CLI input queue.
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'auto-compact:xyz' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_human_compact' });

    // Signal #1 closes the maintenance round: no worker terminal, human stays.
    h.scope.settleCompletedCompactPassthroughTurns();
    expect(h.terminals()).toEqual([]);
    expect(h.tracker.peek().map(e => e.turnId)).toEqual(['om_human_compact']);

    // Signal #2 closes the human round and emits exactly one terminal.
    h.scope.settleCompletedCompactPassthroughTurns();
    expect(h.terminals().map(m => m.turnId)).toEqual(['om_human_compact']);
    expect(h.terminals()[0]).toEqual(expect.objectContaining({
      status: 'completed',
      outputDisposition: 'nothing_to_send',
    }));
    expect(h.tracker.peek()).toEqual([]);
  });

  it('does not push the oldest round deadline when a later round arms', async () => {
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_old' });

    await vi.advanceTimersByTime(60_000);
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_new' });

    // A's five-minute bound is reached at t=5min even though B armed at t=1.
    await vi.advanceTimersByTime(4 * 60_000);
    expect(h.terminals().map(m => [m.turnId, m.status])).toEqual([
      ['om_old', 'failed'],
    ]);

    // B keeps its own full bound from t=1 and fails at t=6min.
    await vi.advanceTimersByTime(60_000);
    expect(h.terminals().map(m => m.turnId)).toEqual(['om_old', 'om_new']);
  });

  it('drains human rounds as ambiguous on teardown without terminalising silent markers', async () => {
    const h = createCompactWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'auto-compact:xyz' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_human' });

    h.scope.drainPendingCompactPassthroughTurnsOnTeardown('compact_passthrough_cli_restart');

    expect(h.terminals().map(m => ({ turnId: m.turnId, status: m.status, code: m.errorCode }))).toEqual([
      { turnId: 'om_human', status: 'ambiguous', code: 'compact_passthrough_cli_restart' },
    ]);
    expect(h.tracker.peek()).toEqual([]);
  });

  it('treats the card-button compact- turn as human only with the explicit flag', async () => {
    const withoutFlag = createCompactWorkerHarness({ cliId: 'claude-code' });
    await withoutFlag.deliverRawInput({
      type: 'raw_input', content: '/compact', turnId: 'compact-uuid-1',
    });
    expect(withoutFlag.tracker.peek()[0]?.human).toBe(false);
    withoutFlag.scope.settleCompletedCompactPassthroughTurns();
    expect(withoutFlag.terminals()).toEqual([]);

    const withFlag = createCompactWorkerHarness({ cliId: 'claude-code' });
    await withFlag.deliverRawInput({
      type: 'raw_input', content: '/compact', turnId: 'compact-uuid-2', compactCardAction: true,
    });
    expect(withFlag.tracker.peek()[0]?.human).toBe(true);
    withFlag.scope.settleCompletedCompactPassthroughTurns();
    expect(withFlag.terminals().map(m => m.turnId)).toEqual(['compact-uuid-2']);
  });
});
