import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isLocalCliCommand,
  LOCAL_CLI_COMMANDS,
  PASSTHROUGH_COMMANDS,
} from '../src/core/passthrough-commands.js';
import {
  isLocalPassthroughTurnEligible,
  LocalPassthroughTurnTracker,
} from '../src/core/local-passthrough-turn.js';
import { finalizeRawCommandDelivery } from '../src/core/raw-command-writer.js';
import { classifyRawDispatchFailure } from '../src/core/raw-dispatch-failure.js';
import { claudeSwitchKindForCommand } from '../src/utils/claude-switch-confirm.js';
import { claudeBtwQuestion } from '../src/utils/claude-btw-overlay.js';
import { TurnExecutionClock } from '../src/services/turn-execution-clock.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import {
  TurnReplyCardStore,
  type TurnReplyCardRecord,
  type TurnReplyCardTransport,
} from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { cardTerminalForRequiredReply } from '../src/core/turn-reply-card.js';
import { beginReplyTargetTurn, setFinalOutputOriginRecorder } from '../src/core/reply-target.js';
import { t } from '../src/i18n/index.js';
import type { DaemonSession } from '../src/core/types.js';
import type { WorkerToDaemon } from '../src/types.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

function createWorkerHarness(opts: {
  cliId?: string;
  effectiveBackendType?: string;
  runnerFramedInput?: boolean;
  adoptMode?: boolean;
  writeThrows?: Error;
  openClaudeTurn?: { turnId: string } | undefined;
  bridgeHeadAwaiting?: boolean;
  codexActiveTurns?: Array<{ turnId: string; started: boolean; finalText?: string }>;
  spawnArgvInitialPromptBusy?: boolean;
} = {}) {
  const sent: WorkerToDaemon[] = [];
  const emittedTurnTerminals = new TurnTerminalDeduper();
  const turnExecutionClock = new TurnExecutionClock();
  const localPassthroughTurnTracker = new LocalPassthroughTurnTracker();
  const backend = { id: 'pty-backend' };

  const scope: Record<string, unknown> = {
    sessionId: 'sess-local-pt',
    lastInitConfig: {
      cliId: opts.cliId ?? 'claude-code',
      adoptMode: opts.adoptMode ?? false,
      apiOnly: false,
    },
    cliAdapter: {
      id: opts.cliId ?? 'claude-code',
      runnerFramedInput: opts.runnerFramedInput ?? false,
      reliableTurnTerminal: true,
    },
    effectiveBackendType: opts.effectiveBackendType ?? 'pty',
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
    spawnArgvInitialPromptBusy: opts.spawnArgvInitialPromptBusy ?? false,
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
    },
    freshnessInputQueue: {
      prependRaw: vi.fn(),
      enqueueRaw: vi.fn(),
      onPromptReady: () => 'continue',
    },
    readyGate: { shouldHold: () => false },
    inflightInputs: { onTurnComplete: vi.fn(), takeStartedCarryOver: () => [] },
    bridgeQueue: { cliQueueDrained: vi.fn() },
    codexBridgeQueue: {
      peek: () => opts.codexActiveTurns ?? [],
      hasBlockingTurn: () => (opts.codexActiveTurns ?? []).some(t => t.started && t.finalText === undefined),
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
    localPassthroughTurnTracker,
    turnTerminalEmitted: (turnId: string, dispatchAttempt?: number) =>
      emittedTurnTerminals.statusOf('sess-local-pt', turnId, dispatchAttempt) !== undefined,
    // Keep worker helpers simple and observable.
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
      if (opts.writeThrows) throw opts.writeThrows;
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
    openClaudeLifecycleTurn: () => opts.openClaudeTurn,
    bridgeHeadTurnAwaitingTerminal: () => opts.bridgeHeadAwaiting ?? false,
    hasStructuredLifecycleBlock: () =>
      Boolean(opts.openClaudeTurn)
      || (opts.codexActiveTurns ?? []).some(turn => turn.started && turn.finalText === undefined),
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
  const deliverRawInput = loadWorkerFunction<(msg: any) => Promise<void>>('deliverRawInput', scope);
  const armLocalPassthroughTurn = loadWorkerFunction<
    (msg: any, generation: number, targetBackend: unknown, preStart?: unknown) => void
  >('armLocalPassthroughTurn', scope);
  const markPromptReady = loadWorkerFunction<() => void>('markPromptReady', scope);

  return {
    scope,
    sent,
    deliverRawInput,
    armLocalPassthroughTurn,
    markPromptReady,
    tracker: localPassthroughTurnTracker,
    terminals: () => sent.filter((m): m is Extract<WorkerToDaemon, { type: 'turn_terminal' }> => m.type === 'turn_terminal'),
  };
}

describe('isLocalCliCommand & isLocalPassthroughTurnEligible', () => {
  it('classifies local-only CLI passthrough commands and excludes model-invoking commands', () => {
    const localBuiltins = [
      '/clear', '/new', '/model', '/model sonnet', '/cost', '/context',
      '/usage', '/effort high', '/fast', '/mcp', '/plugin', '/diff',
    ];
    for (const cmd of localBuiltins) {
      expect(isLocalCliCommand(cmd), `${cmd} should be local`).toBe(true);
    }

    const modelInvoking = [
      '/compact', '/compact focus on errors', '/review', '/code-review',
      '/security-review', '/btw what failed?', '/goal ship it', '/my-custom-skill',
      'hello world', '', '   ', '/clear\nfollow up prompt',
    ];
    for (const cmd of modelInvoking) {
      expect(isLocalCliCommand(cmd), `${cmd} must not be local`).toBe(false);
    }

    // Every builtin PASSTHROUGH_COMMAND must be accounted for intentionally.
    for (const cmd of PASSTHROUGH_COMMANDS) {
      const expectedLocal = !['/compact', '/review', '/code-review', '/security-review', '/btw'].includes(cmd);
      expect(LOCAL_CLI_COMMANDS.has(cmd), `classification mismatch for ${cmd}`).toBe(expectedLocal);
    }
  });

  it('rejects missing turnId, remote backends, framed runners, and shared-turnId follow-ups', () => {
    const base = {
      content: '/clear',
      turnId: 'om_clear_1',
      isRemoteBackend: false,
      runnerFramedInput: false,
    };
    expect(isLocalPassthroughTurnEligible(base)).toBe(true);
    expect(isLocalPassthroughTurnEligible({ ...base, turnId: undefined })).toBe(false);
    expect(isLocalPassthroughTurnEligible({ ...base, isRemoteBackend: true })).toBe(false);
    expect(isLocalPassthroughTurnEligible({ ...base, runnerFramedInput: true })).toBe(false);
    expect(isLocalPassthroughTurnEligible({ ...base, followUpContent: 'do work' })).toBe(false);
    expect(isLocalPassthroughTurnEligible({ ...base, followUpContent: 'do work', followUpTurnId: 'om_clear_1' })).toBe(false);
    // Distinct followUpTurnId means the raw command owns its own separate turnId.
    expect(isLocalPassthroughTurnEligible({ ...base, followUpContent: 'do work', followUpTurnId: 'om_body_2' })).toBe(true);
    expect(isLocalPassthroughTurnEligible({ ...base, content: '/compact' })).toBe(false);
  });
});

describe('LocalPassthroughTurnTracker state invariants', () => {
  it('settles current-generation entries once and discards stale generations or already-settled turns', () => {
    const tracker = new LocalPassthroughTurnTracker();
    tracker.arm({ turnId: 'om_old', cliSpawnGeneration: 1, command: '/clear' });
    // Arming in generation 2 drops generation 1 immediately.
    tracker.arm({ turnId: 'om_new_1', cliSpawnGeneration: 2, command: '/model' });
    tracker.arm({ turnId: 'om_new_2', cliSpawnGeneration: 2, command: '/cost' });

    // While a model turn is active, current-generation entries remain pending (not dropped, not emitted).
    expect(tracker.takeReadyToSettle({
      cliSpawnGeneration: 2,
      hasActiveModelTurn: true,
      alreadySettled: id => id === 'om_new_1',
    })).toEqual([]);
    expect(tracker.peek().map(e => e.turnId)).toEqual(['om_new_2']);

    // Once the model turn ends, only the remaining unsettled entry emits, and only once.
    const settled = tracker.takeReadyToSettle({
      cliSpawnGeneration: 2,
      hasActiveModelTurn: false,
      alreadySettled: () => false,
    });
    expect(settled.map(e => e.turnId)).toEqual(['om_new_2']);
    expect(tracker.takeReadyToSettle({
      cliSpawnGeneration: 2,
      hasActiveModelTurn: false,
      alreadySettled: () => false,
    })).toEqual([]);
  });

  it('never settles entries across a CLI generation respawn even if clear() was not called', () => {
    const tracker = new LocalPassthroughTurnTracker();
    tracker.arm({ turnId: 'om_gen1', cliSpawnGeneration: 1, command: '/clear' });
    expect(tracker.takeReadyToSettle({
      cliSpawnGeneration: 2,
      hasActiveModelTurn: false,
      alreadySettled: () => false,
    })).toEqual([]);
    expect(tracker.peek()).toEqual([]);
  });
  it('returns capacity-evicted accepted turns so they cannot disappear without a terminal', () => {
    const tracker = new LocalPassthroughTurnTracker();
    const evicted = [];
    for (let i = 1; i <= 17; i++) {
      evicted.push(...tracker.arm({ turnId: `om_local_${i}`, cliSpawnGeneration: 1, command: '/cost' }));
    }

    expect(evicted.map(entry => entry.turnId)).toEqual(['om_local_1']);
    expect(tracker.peek().map(entry => entry.turnId)).toEqual(
      Array.from({ length: 16 }, (_, index) => `om_local_${index + 2}`),
    );
    expect(tracker.takeReadyToSettle({
      cliSpawnGeneration: 1,
      hasActiveModelTurn: false,
      alreadySettled: () => false,
    })).toHaveLength(16);
  });
});

describe('worker deliverRawInput → markPromptReady local passthrough settlement', () => {
  it('Claude /clear emits exact completed(nothing_to_send) turn_terminal before prompt_ready, strictly once', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-29T00:00:00.000Z'));
      const h = createWorkerHarness({ cliId: 'claude-code' });

      await h.deliverRawInput({ type: 'raw_input', content: '/clear', turnId: 'om_clear_1' });
      expect(h.scope.isPromptReady).toBe(false);
      expect(h.terminals()).toEqual([]);

      vi.advanceTimersByTime(450);
      h.markPromptReady();

      const terminals = h.terminals();
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({
        type: 'turn_terminal',
        sessionId: 'sess-local-pt',
        turnId: 'om_clear_1',
        status: 'completed',
        outputDisposition: 'nothing_to_send',
        durationMs: 450,
      });

      const terminalIdx = h.sent.findIndex(m => m.type === 'turn_terminal');
      const readyIdx = h.sent.findIndex(m => m.type === 'prompt_ready');
      expect(terminalIdx).toBeGreaterThanOrEqual(0);
      expect(readyIdx).toBeGreaterThan(terminalIdx);

      // Re-entering markPromptReady or simulating another idle cycle never double-emits.
      h.markPromptReady();
      h.scope.isPromptReady = false;
      h.markPromptReady();
      expect(h.terminals()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['claude-code', '/model sonnet', 'om_model_1'],
    ['claude-code', '/cost', 'om_cost_1'],
    ['claude-code', '/effort high', 'om_effort_1'],
    ['claude-code', '/context', 'om_ctx_1'],
    ['codex', '/new', 'om_codex_new'],
    ['codex', '/clear', 'om_codex_clear'],
    ['traex', '/clear', 'om_traex_clear'],
    ['pi', '/model', 'om_pi_model'],
  ])('settles local command %s (%s) cleanly on idle prompt across interactive CLIs', async (cliId, content, turnId) => {
    const h = createWorkerHarness({ cliId });
    await h.deliverRawInput({ type: 'raw_input', content, turnId });
    h.markPromptReady();

    expect(h.terminals()).toEqual([
      expect.objectContaining({
        turnId,
        status: 'completed',
        outputDisposition: 'nothing_to_send',
      }),
    ]);
  });

  it.each([
    ['/compact', 'om_compact_1'],
    ['/compact keep test summary', 'om_compact_2'],
    ['/review', 'om_review_1'],
    ['/code-review', 'om_cr_1'],
    ['/btw why did that fail?', 'om_btw_1'],
    ['/goal finish migration', 'om_goal_1'],
    ['/my-custom-skill run', 'om_skill_1'],
  ])('does NOT prematurely settle model-invoking passthrough %s on markPromptReady', async (content, turnId) => {
    const h = createWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content, turnId });
    expect(h.tracker.peek()).toEqual([]);

    h.markPromptReady();
    expect(h.terminals()).toEqual([]);
  });

  it('does NOT arm or emit completed when raw_input write fails (keeps ambiguous raw_input_write_failed)', async () => {
    const h = createWorkerHarness({
      cliId: 'claude-code',
      writeThrows: new Error('PTY write EIO'),
    });

    await h.deliverRawInput({ type: 'raw_input', content: '/clear', turnId: 'om_clear_fail' });
    expect(h.tracker.peek()).toEqual([]);
    expect(h.terminals()).toEqual([
      expect.objectContaining({
        turnId: 'om_clear_fail',
        status: 'ambiguous',
        errorCode: 'raw_input_write_failed',
      }),
    ]);

    h.scope.isPromptReady = false;
    h.markPromptReady();
    expect(h.terminals()).toHaveLength(1);
  });

  it('does NOT settle while an active model turn is still open, and never settles the model turn id', async () => {
    const activeCodexTurns: Array<{ turnId: string; started: boolean; finalText?: string }> = [
      { turnId: 'om_model_active', started: true },
    ];
    const h = createWorkerHarness({
      cliId: 'codex',
      codexActiveTurns: activeCodexTurns,
    });

    await h.deliverRawInput({ type: 'raw_input', content: '/clear', turnId: 'om_clear_concurrent' });
    expect(h.tracker.peek().map(e => e.turnId)).toEqual(['om_clear_concurrent']);

    // While om_model_active is still unfinished, markPromptReady is blocked by structured lifecycle.
    h.markPromptReady();
    expect(h.terminals()).toEqual([]);
    expect(h.tracker.peek().map(e => e.turnId)).toEqual(['om_clear_concurrent']);

    // Once om_model_active finishes and closes, markPromptReady settles ONLY om_clear_concurrent.
    activeCodexTurns[0]!.finalText = 'model answer';
    h.markPromptReady();
    expect(h.terminals()).toEqual([
      expect.objectContaining({
        turnId: 'om_clear_concurrent',
        status: 'completed',
        outputDisposition: 'nothing_to_send',
      }),
    ]);
  });

  it('holds local passthrough while a Claude open turn is active and never touches a subsequent /compact turn', async () => {
    let openTurn: { turnId: string } | undefined = { turnId: 'om_claude_model' };
    const h = createWorkerHarness({ cliId: 'claude-code' });
    h.scope.openClaudeLifecycleTurn = () => openTurn;
    h.scope.hasStructuredLifecycleBlock = () => openTurn !== undefined;

    await h.deliverRawInput({ type: 'raw_input', content: '/clear', turnId: 'om_clear_1' });
    await h.deliverRawInput({ type: 'raw_input', content: '/compact', turnId: 'om_compact_2' });

    // Open Claude turn still active: neither turn settles.
    h.markPromptReady();
    expect(h.terminals()).toEqual([]);

    // Open Claude turn closes: only om_clear_1 settles; om_compact_2 and om_claude_model are untouched.
    openTurn = undefined;
    h.markPromptReady();
    expect(h.terminals()).toEqual([
      expect.objectContaining({
        turnId: 'om_clear_1',
        status: 'completed',
        outputDisposition: 'nothing_to_send',
      }),
    ]);
  });

  it('serializes back-to-back local commands so one ready edge settles only the command that ran', async () => {
    const h = createWorkerHarness({ cliId: 'claude-code' });
    const first = { type: 'raw_input', content: '/model', turnId: 'om_local_1' };
    const second = { type: 'raw_input', content: '/clear', turnId: 'om_local_2' };
    await h.deliverRawInput(first);
    await h.deliverRawInput(second);

    expect(h.scope.sendRawCommandLineWithRecoveryFence).toHaveBeenCalledTimes(1);
    expect(h.scope.freshnessInputQueue.enqueueRaw).toHaveBeenCalledWith(second);
    expect(h.tracker.peek().map(entry => entry.turnId)).toEqual(['om_local_1']);

    h.markPromptReady();
    expect(h.terminals().map(m => m.turnId)).toEqual(['om_local_1']);

    // The production flush dequeues the held raw only after the first terminal.
    await h.deliverRawInput(second);
    expect(h.scope.sendRawCommandLineWithRecoveryFence).toHaveBeenCalledTimes(2);
    expect(h.tracker.peek().map(entry => entry.turnId)).toEqual(['om_local_2']);
    h.markPromptReady();
    expect(h.terminals().map(m => ({ turnId: m.turnId, status: m.status, outputDisposition: m.outputDisposition }))).toEqual([
      { turnId: 'om_local_1', status: 'completed', outputDisposition: 'nothing_to_send' },
      { turnId: 'om_local_2', status: 'completed', outputDisposition: 'nothing_to_send' },
    ]);
  });

  it('clear() drops pending entries without allowing a later ready to settle them', async () => {
    const h = createWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content: '/cost', turnId: 'om_before_exit' });
    h.tracker.clear();
    h.markPromptReady();
    expect(h.terminals()).toEqual([]);
  });

  it('emits ambiguous for a capacity-evicted accepted turn instead of silently losing it', () => {
    const h = createWorkerHarness({ cliId: 'claude-code' });
    for (let i = 1; i <= 17; i++) {
      h.armLocalPassthroughTurn(
        { type: 'raw_input', content: '/cost', turnId: `om_overflow_${i}` },
        1,
        h.scope.backend,
      );
    }

    expect(h.terminals()).toEqual([
      expect.objectContaining({
        turnId: 'om_overflow_1',
        status: 'ambiguous',
        errorCode: 'local_passthrough_tracking_overflow',
      }),
    ]);
    expect(h.tracker.peek()).toHaveLength(16);
    expect(h.tracker.peek().some(entry => entry.turnId === 'om_overflow_1')).toBe(false);
  });

  it('never settles a prior generation local command after a CLI respawn', async () => {
    const h = createWorkerHarness({ cliId: 'claude-code' });
    await h.deliverRawInput({ type: 'raw_input', content: '/clear', turnId: 'om_before_crash' });
    expect(h.tracker.peek()).toHaveLength(1);

    // Simulate CLI crash & replacement generation without explicit clear() too.
    h.scope.cliSpawnGeneration = 2;
    h.markPromptReady();
    expect(h.terminals()).toEqual([]);
    expect(h.tracker.peek()).toEqual([]);
  });

  it('never arms for remote backends, framed runners, or followUpContent sharing turnId', async () => {
    const mojo = createWorkerHarness({ cliId: 'claude-code', effectiveBackendType: 'mojo' });
    await mojo.deliverRawInput({ type: 'raw_input', content: '/clear', turnId: 'om_mojo' });
    mojo.markPromptReady();
    expect(mojo.terminals()).toEqual([]);

    const framed = createWorkerHarness({ cliId: 'minimax', runnerFramedInput: true });
    await framed.deliverRawInput({ type: 'raw_input', content: '/clear', turnId: 'om_framed' });
    framed.markPromptReady();
    expect(framed.terminals()).toEqual([]);

    const bundled = createWorkerHarness({ cliId: 'claude-code' });
    Object.assign(bundled.scope, {
      inputDeliveryEvidence: { start: vi.fn() }, webTerminalInputGeneration: 0, cliInterruptGeneration: 0,
      pendingTurnExecutionStart: undefined,
    });
    bundled.scope.markTurnExecutionStart = loadWorkerFunction('markTurnExecutionStart', bundled.scope);
    await bundled.deliverRawInput({
      type: 'raw_input',
      content: '/clear',
      turnId: 'om_shared',
      followUpContent: 'now explain the repo',
      followUpTurnId: 'om_shared',
    });
    expect(bundled.sent).toContainEqual(expect.objectContaining({
      type: 'turn_execution_started', turnId: 'om_shared', rawWithFollowUp: true,
    }));
    bundled.markPromptReady();
    expect(bundled.terminals()).toEqual([]);
  });
});

describe('unified reply card & durable IM reply-origin settlement for /clear', () => {
  let dir: string | undefined;
  afterEach(() => {
    setFinalOutputOriginRecorder(undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('settles a /clear unified card from working to completed without showing missing-answer warning', async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-clear-card-'));
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: 'app_test', sessionId: 'sess_clear', turnId: 'om_clear_card' };
    const cards = new Map<string, string>();
    const presentation = { showProcess: true, showToolResults: true, canStop: true, locale: 'zh' as const };
    const io: TurnReplyCardTransport = {
      render: (record: TurnReplyCardRecord) => buildTurnReplyCard(record, presentation),
      beforeEffect: vi.fn(),
      isWithdrawn: () => false,
      send: vi.fn(async (content, uuid) => { cards.set(uuid, content); return uuid; }),
      patch: vi.fn(async (id, content) => { cards.set(id, content); }),
    };

    await store.prepare(key, { mode: 'unified', chatId: 'oc_chat', rootId: 'om_root' });
    // Placeholder + execution start puts card into 「处理中 · 0.0s」.
    await store.update(key, { kind: 'start' }, io);
    const workingRecord = store.read(key)!;
    expect(workingRecord.phase).toBe('working');

    // Worker settles /clear on prompt_ready with completed + nothing_to_send.
    const terminalMsg = {
      status: 'completed' as const,
      outputDisposition: 'nothing_to_send' as const,
      durationMs: 320,
      completedAtMs: Date.now(),
    };
    const effectiveTerminal = cardTerminalForRequiredReply(terminalMsg, false, () => false);
    expect(effectiveTerminal.status).toBe('completed');

    await store.update(key, {
      kind: 'terminal',
      phase: effectiveTerminal.status,
      durationMs: effectiveTerminal.durationMs,
      completedAtMs: effectiveTerminal.completedAtMs,
      silent: effectiveTerminal.outputDisposition === 'nothing_to_send',
    }, io);

    const settled = store.read(key)!;
    expect(settled.phase).toBe('completed');
    expect(settled.silentTurn).toBe(true);
    expect(settled.durationMs).toBe(320);

    const rendered = JSON.parse(buildTurnReplyCard(settled, presentation));
    const elements = rendered.body.elements as Array<{ element_id?: string; content?: string }>;
    const status = elements.find(el => el.element_id === 'botmux_turn_status');
    expect(status?.content).toContain('✅');
    expect(status?.content).toContain('0.3s');
    const progress = elements.filter(el => String(el.element_id ?? '').startsWith('botmux_turn_progress'));
    expect(progress).toHaveLength(1);
    expect(progress[0]!.content).toContain(t('worker.turn_terminal_receipt.silent_superseded', undefined, 'zh'));
    const nonSilentRendered = buildTurnReplyCard({ ...settled, silentTurn: undefined }, presentation);
    expect(progress[0]!.content).not.toBe(
      (JSON.parse(nonSilentRendered).body.elements as Array<{ element_id?: string; content?: string }>)
        .find(el => String(el.element_id ?? '').startsWith('botmux_turn_progress'))?.content,
    );
  });

  it('passes noAnswerRequired to finalOutputOriginRecorder only for local commands so durable IM bots do not fail /clear', () => {
    const recorded: Array<{ turnId: string; noAnswerRequired?: true }> = [];
    setFinalOutputOriginRecorder((_ds, turnId, _ctx, opts) => {
      recorded.push({ turnId, noAnswerRequired: opts?.noAnswerRequired });
    });

    const ds = {
      larkAppId: 'app_codex',
      chatId: 'oc_chat',
      scope: 'thread',
      session: {
        sessionId: 'sess_1',
        rootMessageId: 'om_root',
        quoteTargetId: 'om_clear_msg',
        quoteTargetSenderOpenId: 'ou_user',
        quoteTargetSenderIsBot: false,
      },
    } as unknown as DaemonSession;

    beginReplyTargetTurn(ds, 'om_root', 'om_clear_msg', undefined, {
      senderOpenId: 'ou_user',
      sourceMessageId: 'om_clear_msg',
      noAnswerRequired: true,
    });
    beginReplyTargetTurn(ds, 'om_root', 'om_compact_msg', undefined, {
      senderOpenId: 'ou_user',
      sourceMessageId: 'om_compact_msg',
    });

    expect(recorded).toEqual([
      { turnId: 'om_clear_msg', noAnswerRequired: true },
      { turnId: 'om_compact_msg', noAnswerRequired: undefined },
    ]);
  });
});
