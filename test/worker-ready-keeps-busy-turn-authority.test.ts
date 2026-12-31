import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import { ClaudeModelRequestClock } from '../src/services/claude-transcript.js';
import {
  CodexBridgeQueue,
  codexBridgeEventRolloutOffset,
  preStartAttributionLeaseRemainingMs,
  STRUCTURED_SUBMIT_START_GRACE_MS,
} from '../src/services/codex-bridge-queue.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { BusyReadyDeferralTracker } from '../src/utils/busy-ready-deferral.js';
import { BusyReadyFallbackGate } from '../src/utils/busy-ready-fallback.js';
import { busyProbeRegion } from '../src/utils/busy-probe.js';
import {
  isAntigravityIdleComposerScreen,
  isAntigravityInterruptedScreen,
  parseAntigravityFooterBackgroundTasks,
  parseAntigravityFooterCounts,
  parseAntigravityFooterEvidence,
  parseAntigravityFooterSubagents,
} from '../src/adapters/cli/antigravity.js';
import {
  drainAntigravityTranscript,
  hasAntigravityPendingTasks,
  hasAntigravityTranscriptPendingTasks,
  reconcileAntigravityDaemonHistory,
  resolveAntigravityTranscriptPath,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

/**
 * A prompt-ready edge that the worker itself turns back into `working` is not
 * the turn's terminal boundary (#1723): the turn is quiet only while its
 * background agents/tasks run, or the argv-baked first prompt is still executing.
 * Releasing the turn's authority there revokes the live origin the still
 * running work reports through, so its `botmux report` is refused as stale.
 */
function harness(opts: {
  cliId?: string;
  backgroundAgents?: number;
  durable?: boolean;
  callerSource?: string;
  antigravityState?: AntigravityTranscriptState;
  onAntigravityDrain?: (state: AntigravityTranscriptState) => void;
  argvPromptBusy?: boolean;
  pendingMessages?: unknown[];
  queuedTypeAheadTurns?: unknown[];
} = {}) {
  const caller = {
    requestUserOpenId: 'owner',
    requestLarkAppId: 'app',
    senderType: 'user' as const,
    ...(opts.callerSource ? { source: opts.callerSource } : {}),
  };
  const authority = new ActiveTurnAuthority();
  const turnIdentity = { turnId: 'turn-a', caller, ...(opts.durable ? { dispatchAttempt: 1 } : {}) };
  authority.reserve(turnIdentity);
  authority.markStarted(turnIdentity);
  const cliId = opts.cliId ?? 'claude-code';
  const agyState: AntigravityTranscriptState = { ...(opts.antigravityState ?? {}) };
  const codexBridgeDrainAndMaybeEmit = vi.fn(() => {
    opts.onAntigravityDrain?.(agyState);
  });
  const scope: Record<string, any> = {
    isPromptReady: false, isFlushing: false, durableTurnInFlight: false,
    preserveActiveTurnAuthorityForReady: false,
    lastInitConfig: { cliId }, effectiveBackendType: 'tmux',
    activeTurnAuthority: authority,
    releaseActiveTurnAuthority: vi.fn(() => authority.clear()),
    pendingMessages: opts.pendingMessages ?? [], pendingRawInputs: [], pendingAdoptMessages: [], pendingSessionRename: null,
    pendingInjections: [],
    queuedTurnAdvanceConsumedForPrompt: undefined,
    ptyOutputGeneration: { snapshot: () => 1 }, queuedTypeAheadTurns: opts.queuedTypeAheadTurns ?? [], promptReadyEdges: 0,
    decideQueuedReadyTransition,
    inflightInputs: { onTurnComplete: vi.fn(), takeStartedCarryOver: vi.fn(() => []) },
    backgroundTaskTracker: { pendingTurnAgents: () => opts.backgroundAgents ?? 0 },
    structuredBridgeIs: (id: string) => cliId === id,
    antigravityBridgeState: () => agyState,
    hasAntigravityPendingTasks,
    codexBridgeDrainAndMaybeEmit,
    revokePromptReadiness: () => { scope.isPromptReady = false; },
    spawnArgvInitialPromptBusy: opts.argvPromptBusy === true,
    spawnArgvNeedsWorkingSeed: false,
    renderer: { snapshot: () => ({ content: '' }) },
    idleDetector: { isStartupPending: () => false, adoptPromptReady: vi.fn(), reset: vi.fn() },
    freshnessInputQueue: { onPromptReady: vi.fn() },
    isCodexAppCliId: () => false,
    hasStructuredLifecycleBlock: () => false,
    releaseInterruptedStructuredBridgeOnFirstPrompt: () => {},
    bridgeQueue: { cliQueueDrained: () => {} },
    currentCodexObservedPid: () => {},
    currentInputDeliveryQuarantine: () => false,
    holdForNativeSessionFork: () => false,
    probeStartupBlocker: () => false,
    readyGate: { shouldHold: () => false },
    publishScreenStatus: vi.fn(),
    classifyUsageLimitWithNativeEvidence: () => ({}),
    projectedRuntimeScreenStatus: () => 'idle',
    backgroundWaitPayload: () => ({}), modelRequestPayload: () => ({}), modelRequestClock: new ClaudeModelRequestClock(),
    flushPending: vi.fn(),
    log: vi.fn(),
  };
  for (const name of ['traexFirstPromptViewportRejects', 'currentPostTerminalInputFence',
    'spawnArgvTurnStartGateHolds', 'syncQueuedTurnsFromMarkerDisk', 'shouldFlushInjectionsFirst']) scope[name] = () => false;
  for (const name of ['stopStructuredStartGraceRecheck', 'stopBusyPatternIdleProbe',
    'judgeClaudeBridgeTurn', 'settleSessionRenameOnPrompt', 'releaseRawInputRestartGate',
    'maybeEmitWorkflowTranscriptOutput', 'send', 'refreshBackgroundWait', 'settleRestartAttemptOnReady',
    'advanceQueuedTypeAheadTurn']) scope[name] = vi.fn();
  return scope;
}

describe('a prompt-ready edge that is not the turn boundary keeps the turn authority', () => {
  afterEach(() => vi.restoreAllMocks());

  it('does not authorize a standalone restart note on a timeout-forced ready edge', () => {
    const h = harness();
    h.awaitingFirstPrompt = false;
    h.cliSpawnGeneration = 2;
    h.firstPromptTimeoutRestartGeneration = 2;
    h.inflightInputs.takeStartedCarryOver = () => [];
    h.deliverRestartInterruptionNote = vi.fn();
    loadWorkerFunction('markPromptReady', h)();
    expect(h.deliverRestartInterruptionNote).toHaveBeenCalledExactlyOnceWith(false);
    expect(h.firstPromptTimeoutRestartGeneration).toBeUndefined();
  });

  it('rejects delayed old-turn ready and only closes the current native submission episode', () => {
    const h = harness();
    const episodeId = 'native-wake:ready-revision';
    Object.assign(h, {
      activeNativeWakeEpisodeId: episodeId,
      activeNativeWakeReadinessRevision: 7,
      promptReadinessRevision: 7,
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      awaitingFirstPrompt: false,
      classifyUsageLimitWithNativeEvidence: () => ({ status: 'idle' }),
    });
    const ready = loadWorkerFunction('markPromptReady', h);

    ready('screen');
    expect(h.isPromptReady).toBe(false);
    expect(h.activeNativeWakeEpisodeId).toBe(episodeId);
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'screen_update' }));

    ready('screen', { nativeWakeReadyEvidence: { episodeId, revision: 6 } });
    expect(h.isPromptReady).toBe(false);
    expect(h.activeNativeWakeEpisodeId).toBe(episodeId);

    // Busy evidence during the native run advances the lifecycle revision, but
    // does not change which submission owns the next fresh idle callback.
    h.promptReadinessRevision = 8;
    const evidence = loadWorkerFunction('currentNativeWakeReadyEvidence', h)();
    expect(evidence).toEqual({ episodeId, revision: 7 });
    // An idle callback captured before the busy/write invalidation is stale even
    // though the episode itself is still current; a fresh callback may close it.
    expect(loadWorkerFunction('idleReadinessEvidenceIsCurrent', h)(7, evidence)).toBe(false);
    expect(loadWorkerFunction('idleReadinessEvidenceIsCurrent', h)(8, evidence)).toBe(true);
    ready('screen', { nativeWakeReadyEvidence: evidence });
    expect(h.isPromptReady).toBe(true);
    expect(h.activeNativeWakeEpisodeId).toBeUndefined();
    const closing = h.send.mock.calls.map(call => call[0]).find(message => message.type === 'screen_update');
    expect(closing).toMatchObject({ status: 'idle', directSubmitId: episodeId });
  });

  it('allows current ready after a named terminal closes the native episode', () => {
    const h = harness();
    Object.assign(h, {
      activeNativeWakeEpisodeId: 'native-wake:terminal-close',
      activeNativeWakeReadinessRevision: 7,
      promptReadinessRevision: 7,
      currentBotmuxTurnId: undefined,
      awaitingFirstPrompt: false,
      classifyUsageLimitWithNativeEvidence: () => ({ status: 'idle' }),
    });
    const evidence = loadWorkerFunction('currentNativeWakeReadyEvidence', h)();
    // emitTurnTerminal clears the episode before its readiness recovery.
    h.activeNativeWakeEpisodeId = undefined;
    expect(loadWorkerFunction('idleReadinessEvidenceIsCurrent', h)(7, evidence)).toBe(true);
    loadWorkerFunction('markPromptReady', h)('screen', { nativeWakeReadyEvidence: evidence });
    expect(h.isPromptReady).toBe(true);
  });

  it('does not retire the started carry at the deferred settle evidence edge', () => {
    // R5 regression: the idle edge inside settleThenFlush is deferred
    // (isSettlingFirstFlush) and the later settle-completion markReady may still
    // be rejected by lifecycle/admission guards. Retirement must NOT happen at
    // this pre-commit edge; it is centralized at the accepted-ready commit.
    const h = harness();
    h.isSettlingFirstFlush = true;
    h.cliSpawnGeneration = 7;
    h.restartCarryRetireGeneration = 7;
    const takeStartedCarryOver = vi.fn(() => [{ turnId: 'om_consumed' }]);
    h.inflightInputs.takeStartedCarryOver = takeStartedCarryOver;
    loadWorkerFunction('markPromptReady', h)('screen');
    expect(takeStartedCarryOver).not.toHaveBeenCalled();
    expect(h.restartCarryRetireGeneration).toBe(7);
  });

  it('retires the armed generation carry on an evidence-bearing ready edge', () => {
    // C7: a real idle/PTY edge carries source ('screen'); after all guards pass
    // the central commit retires the generation-scoped carry once.
    const h = harness();
    h.cliSpawnGeneration = 7;
    h.restartCarryRetireGeneration = 7;
    const takeStartedCarryOver = vi.fn(() => [{ turnId: 'om_consumed' }]);
    h.inflightInputs.takeStartedCarryOver = takeStartedCarryOver;
    loadWorkerFunction('markPromptReady', h)('screen');
    expect(h.isPromptReady).toBe(true);
    expect(takeStartedCarryOver).toHaveBeenCalledTimes(1);
    expect(h.restartCarryRetireGeneration).toBeUndefined();
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining('Resumed conversation already holds 1 started input(s)'));
  });

  it('does not retire the carry on a source-less forced ready (hard-cap / evidence-less gate)', () => {
    // R6 regression: the hard-cap forced markPromptReady() reaches the accepted
    // commit with no prompt evidence; isPromptReady latches but the carry must
    // be preserved so a later crash before the real prompt still requeues it.
    const h = harness();
    h.awaitingFirstPrompt = false;
    h.cliSpawnGeneration = 7;
    h.restartCarryRetireGeneration = 7;
    h.firstPromptTimeoutRestartGeneration = 7;
    const takeStartedCarryOver = vi.fn(() => [{ turnId: 'om_consumed' }]);
    h.inflightInputs.takeStartedCarryOver = takeStartedCarryOver;
    h.deliverRestartInterruptionNote = vi.fn();
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(takeStartedCarryOver).not.toHaveBeenCalled();
    expect(h.restartCarryRetireGeneration).toBe(7);
  });

  it('retries shared-thread attach until a matching daemon ACK after a timeout busy-probe ready', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ cliId: 'codex' });
      const be = {};
      let screen = 'Working — esc to interrupt\n›';
      Object.assign(h, {
        backend: be,
        cliAdapter: createCodexAdapter('/bin/codex'),
        // releaseFirstPromptTimeout clears this before its busy-marker probe.
        awaitingFirstPrompt: false,
        currentBotmuxTurnId: 'turn-a',
        cliSpawnGeneration: 7,
        lastInitConfig: {
          cliId: 'codex', cliSessionId: 'shared-thread',
          sharedThreadDefaults: { model: 'gpt-5.3-codex', reasoningEffort: 'high' },
        },
        busyReadyDeferral: new BusyReadyDeferralTracker(),
        busyReadyFallbackGate: new BusyReadyFallbackGate(() => ({ fallbackMs: 60_000, stableScreenMs: 1_000 })),
        busyPatternIdleProbeTimer: null,
        cursorIdleProbeConfirmTimer: null,
        IDLE_PROBE_INTERVAL_MS: 500,
        backendScreenRevision: 1,
        backendScreenEvidenceIsAuthoritativeForMutation: () => true,
        canCaptureBusyPatternScreen: () => true,
        captureBackendScreen: () => screen,
        busyProbeRegion,
        traexQuestionHoldsIdle: () => false,
        reattachedTurnStillOpen: () => false,
        openClaudeLifecycleTurn: () => undefined,
        maybeForceReadyOnStaleBusyMarker: () => false,
      });
      h.markPromptReady = loadWorkerFunction('markPromptReady', h);
      for (const name of ['deferBusyReady', 'deferPromptReadyWhileBusy', 'probeBusyPatternIdle', 'scheduleBusyPatternIdleProbe']) {
        h[name] = loadWorkerFunction(name, h);
      }

      // The timeout sees a busy composer and arms the real retry chain. Once the
      // marker clears, that chain publishes its source-less ready before the
      // ordinary screen-idle edge arrives.
      expect(h.deferPromptReadyWhileBusy('Codex first-prompt-timeout', be)).toBe(true);
      screen = '›';
      await vi.advanceTimersByTimeAsync(500);
      expect(h.isPromptReady).toBe(true);
      expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt_ready' }));
      expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ sharedThreadAttached: 'shared-thread' }));
      expect(h.lastInitConfig.sharedThreadDefaults).toBeDefined();

      h.markPromptReady('screen');

      // Evidence confirms the attach, but the local snapshot survives until the
      // daemon has committed its removal. Even a source-less ready re-entry
      // retries while that ACK is outstanding.
      expect(h.lastInitConfig.sharedThreadDefaults).toBeDefined();
      expect(h.send).toHaveBeenCalledWith({
        type: 'shared_thread_attached', threadId: 'shared-thread', cliGeneration: 7,
      });
      expect(h.send.mock.calls.filter(([message]) => message.type === 'shared_thread_attached')).toHaveLength(1);
      h.markPromptReady();
      expect(h.send.mock.calls.filter(([message]) => message.type === 'shared_thread_attached')).toHaveLength(2);
      expect(h.send.mock.calls.filter(([message]) => message.type === 'prompt_ready')).toHaveLength(1);

      const acknowledge = loadWorkerMessageHandler('shared_thread_attached_ack', h);
      await acknowledge({ type: 'shared_thread_attached_ack', threadId: 'shared-thread', cliGeneration: 6 });
      expect(h.lastInitConfig.sharedThreadDefaults).toBeDefined();
      await acknowledge({ type: 'shared_thread_attached_ack', threadId: 'shared-thread', cliGeneration: 7 });
      expect(h.lastInitConfig.sharedThreadDefaults).toBeUndefined();
      h.markPromptReady('screen');
      expect(h.send.mock.calls.filter(([message]) => message.type === 'shared_thread_attached')).toHaveLength(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('retires the carry on a source-less normal first-ready while awaitingFirstPrompt', () => {
    // R7 regression: transcript-final external / Herdr authoritative idle calls
    // markPromptReady() with no source while the entry-time awaitingFirstPrompt
    // is still true. The central condition must treat that as confirmed even
    // without a source or settle opts.
    const h = harness();
    h.awaitingFirstPrompt = true;
    h.cliSpawnGeneration = 7;
    h.restartCarryRetireGeneration = 7;
    h.renderer = { snapshot: () => ({ content: '' }), markNewTurn: vi.fn() };
    h.deliverRestartInterruptionNote = vi.fn();
    h.clearPostHookEvidenceFallback = vi.fn();
    const takeStartedCarryOver = vi.fn(() => [{ turnId: 'turn-old' }]);
    h.inflightInputs.takeStartedCarryOver = takeStartedCarryOver;
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(takeStartedCarryOver).toHaveBeenCalledTimes(1);
    expect(h.restartCarryRetireGeneration).toBeUndefined();
  });

  it('retires the carry when the settle completion reports observed prompt evidence', () => {
    // R4 path: settleThenFlush completes with promptReadyDetectedDuringSettle /
    // readyPatternSeenDuringHold and passes promptEvidenceConfirmed via opts
    // even though its markPromptReady call is source-less.
    const h = harness();
    h.cliSpawnGeneration = 7;
    h.restartCarryRetireGeneration = 7;
    const takeStartedCarryOver = vi.fn(() => [{ turnId: 'om_consumed' }]);
    h.inflightInputs.takeStartedCarryOver = takeStartedCarryOver;
    loadWorkerFunction('markPromptReady', h)(undefined, { promptEvidenceConfirmed: true });
    expect(takeStartedCarryOver).toHaveBeenCalledTimes(1);
    expect(h.restartCarryRetireGeneration).toBeUndefined();
  });

  it('reports idle but keeps the authority while a Claude background agent of the turn is still running', () => {
    // A background agent is detached from the main conversation: the main
    // turn is over and the session is idle/compactable while the agent runs,
    // but the agent's completion wake still reports under this turn.
    const h = harness({ backgroundAgents: 1 });
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');
  });

  it.each([
    ['durable dispatch', { durable: true }],
    ['scheduled non-IM source', { callerSource: 'schedule_creator' }],
  ])('keeps the authority for a Claude background agent on a %s turn while still reporting idle', (_label, opts) => {
    const h = harness({ backgroundAgents: 1, ...opts });
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');
  });

  it('keeps it while the argv-baked first prompt is still running', () => {
    const h = harness({ argvPromptBusy: true });
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(false);
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');
  });

  it.each([
    ['a queued message', { pendingMessages: [{ content: 'next' }] }],
    ['a queued type-ahead turn', { queuedTypeAheadTurns: [{ turnId: 'turn-b' }] }],
  ])('still releases it when the ready hands the CLI to %s', (_label, queued) => {
    const h = harness({ backgroundAgents: 1, ...queued });
    loadWorkerFunction('markPromptReady', h)();
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
  });

  it.each([
    ['background command', { hasPendingTask: true }],
    ['subagent', { pendingSubagentIds: ['conv-sub-1'] }],
  ])('keeps the old owner while a serial successor waits for its %s', (_name, antigravityState) => {
    const next = { turnId: 'turn-b', content: 'next', queueAfterActiveTurn: true };
    const h = harness({ cliId: 'antigravity', antigravityState, pendingMessages: [next] });
    const ready = loadWorkerFunction('markPromptReady', h);

    ready();
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');
    expect(h.pendingMessages).toEqual([next]);

    // A second idle probe must not turn the same background wait into a
    // successor's execution context either.
    h.isPromptReady = false;
    ready();
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();

    // The real completion clears the hold, allowing the ordinary queue drain.
    Object.assign(h.antigravityBridgeState(), { hasPendingTask: false, pendingSubagentIds: [] });
    h.isPromptReady = false;
    ready();
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
    expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
    expect(h.flushPending).toHaveBeenCalled();
  });

  it('does not publish a predecessor idle frame after disk sync promotes a successor', () => {
    const h = harness();
    h.currentBotmuxTurnId = 'turn-a';
    h.syncQueuedTurnsFromMarkerDisk = () => {
      h.currentBotmuxTurnId = 'turn-b';
      return true;
    };

    loadWorkerFunction('markPromptReady', h)();

    expect(h.currentBotmuxTurnId).toBe('turn-b');
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'screen_update', status: 'idle', turnId: 'turn-b',
    }));
    expect(h.publishScreenStatus).not.toHaveBeenCalledWith('idle');
  });

  it('still releases it at a real end-of-turn ready', () => {
    const h = harness();
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
    expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
  });

  it.each(['matches', 'other turn', 'old attempt', 'adopt', 'type-ahead', 'missed predecessor final'] as const)(
    'defers Cursor ready only when a submitted pre-start marker matches the active attempt (%s)', scenario => {
      const h = harness({ cliId: 'cursor' });
      let now = 1_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const queue = new CodexBridgeQueue(() => now);
      const typeAhead = scenario === 'type-ahead';
      const missedFinal = scenario === 'missed predecessor final';
      if (typeAhead || missedFinal) {
        const predecessor = typeAhead ? 'turn-a' : 'turn-old';
        queue.mark(predecessor, 'First prompt', now);
        queue.ingest([{ kind: 'user', text: 'First prompt', timestampMs: now, uuid: 'native-start' }]);
        if (typeAhead) h.queuedTypeAheadTurns.push({ turnId: 'turn-b' });
      }
      const turnId = scenario === 'other turn' || typeAhead ? 'turn-b' : 'turn-a';
      const attempt = scenario === 'old attempt' ? 1 : undefined;
      queue.mark(turnId, 'Read the workspace', now, attempt);
      queue.beginSubmitVerification(turnId, now, attempt);
      queue.finishSubmitVerification(turnId, now, attempt);
      Object.assign(h, {
        effectiveBackendType: 'hc',
        codexBridgeQueue: queue,
        rpcTurnsAwaitingActivation: new Map(),
        rpcLifecycleFailClosedOwners: new Map(),
        rpcTerminalHydrationOwners: new Map(),
        isStructuredBridgeLifecycleBlockingCli: () => false,
        busyReadyLogThrottle: { shouldLog: () => false },
        flushQueuedInputAfterTurnStartEvidence: vi.fn(),
        scheduleStructuredStartGraceRecheck: vi.fn(),
        preStartAttributionLeaseRemainingMs,
      });
      h.lastInitConfig.adoptMode = scenario === 'adopt';
      h.cursorPreStartGraceRemainingMs = loadWorkerFunction('cursorPreStartGraceRemainingMs', h);
      h.hasStructuredLifecycleBlock = loadWorkerFunction('hasStructuredLifecycleBlock', h);
      const markReady = loadWorkerFunction('markPromptReady', h);

      now += 3_500;
      markReady();
      if (scenario !== 'matches' && !typeAhead && !missedFinal) {
        expect(h.isPromptReady).toBe(true);
        expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
        return;
      }
      expect(h.isPromptReady).toBe(false);
      expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');
      expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
      expect(h.scheduleStructuredStartGraceRecheck).toHaveBeenCalledWith(STRUCTURED_SUBMIT_START_GRACE_MS - 3_500);

      // A swallowed submit expires through the normal bridge lease path.
      now += STRUCTURED_SUBMIT_START_GRACE_MS + 1;
      // An open predecessor protects FIFO attribution but must not keep the
      // successor's ability to veto an idle edge alive forever.
      expect(queue.pruneExpiredPreStartHeads().map(turn => turn.turnId))
        .toEqual(typeAhead || missedFinal ? [] : ['turn-a']);
      markReady();
      expect(h.isPromptReady).toBe(true);
      expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
    },
  );

  it('keeps it while an Antigravity background command is still pending (including when newly drained on ready)', () => {
    const h = harness({
      cliId: 'antigravity',
      onAntigravityDrain: (state) => { state.hasPendingTask = true; },
    });
    loadWorkerFunction('markPromptReady', h)();
    expect(h.codexBridgeDrainAndMaybeEmit).toHaveBeenCalledWith({ signalIdle: false });
    expect(h.isPromptReady).toBe(false);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('working');
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'screen_update' }));
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');
  });

  it('keeps it while an Antigravity subagent is still pending', () => {
    const h = harness({
      cliId: 'antigravity',
      antigravityState: { pendingSubagentIds: ['conv-sub-1'] },
    });
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(false);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('working');
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');
  });

  it.each([
    ['a queued message', { pendingMessages: [{ content: 'next' }] }],
    ['a queued type-ahead turn', { queuedTypeAheadTurns: [{ turnId: 'turn-b' }] }],
  ])('still releases Antigravity authority when the ready hands the CLI to %s', (_label, queued) => {
    const h = harness({
      cliId: 'antigravity',
      antigravityState: { hasPendingTask: true },
      ...queued,
    });
    loadWorkerFunction('markPromptReady', h)();
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
  });

  it('releases Antigravity authority once pending tasks and subagents have cleared', () => {
    const h = harness({
      cliId: 'antigravity',
      antigravityState: { hasPendingTask: false, pendingSubagentIds: [] },
    });
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
    expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
  });
});

describe('hasLiveAntigravityPendingTasks across send mode and adopt/zero-prompt bridge mode', () => {
  const idleFooter = '────────\n>\n────────\n? for shortcuts';
  const pendingFooter = `${idleFooter} · gemini-4-neon · 1 task(s) · /tasks`;
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function sendModeHarness(opts: {
    records: any[];
    awaitingFirstPrompt?: boolean;
    turnStarted?: boolean;
    screen?: string;
    bridgeActive?: boolean;
    bridgeAttached?: boolean;
  }) {
    const fakeHome = mkdtempSync(join(tmpdir(), 'bmx-agy-send-authority-'));
    dirs.push(fakeHome);
    const cid = '22222222-2222-2222-2222-222222222222';
    const logsDir = join(fakeHome, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, 'transcript.jsonl');
    writeFileSync(transcriptPath, opts.records.map(r => JSON.stringify(r)).join('\n') + '\n');

    const h = harness({ cliId: 'antigravity' });
    if (opts.turnStarted === false) {
      h.activeTurnAuthority.clear();
    }
    h.lastInitConfig = { cliId: 'antigravity', workingDir: fakeHome, env: { HOME: fakeHome } };
    h.lastSpawnEffectiveCliSessionId = cid;
    h.awaitingFirstPrompt = opts.awaitingFirstPrompt ?? false;
    h.clearPostHookEvidenceFallback = vi.fn();
    h.deliverRestartInterruptionNote = vi.fn();
    h.requeuedInflightAtSpawn = 0;
    h.renderer = { snapshot: () => ({ content: '' }), markNewTurn: vi.fn() };
    h.inflightInputs = { onTurnComplete: vi.fn(), takeStartedCarryOver: () => [] };
    h.cliAdapter = {
      id: 'antigravity',
      runnerFramedInput: false,
      resolveActiveSessionId: () => cid,
    };
    h.backend = opts.screen !== undefined ? {} : undefined;
    h.backendScreenEvidenceIsAuthoritativeForMutation = () => opts.screen !== undefined;
    h.captureBackendScreen = () => opts.screen ?? '';
    h.captureAntigravityFooterScreen = () => h.captureBackendScreen();
    h.isAntigravityIdleComposerScreen = isAntigravityIdleComposerScreen;
    h.isAntigravityInterruptedScreen = isAntigravityInterruptedScreen;
    h.parseAntigravityFooterBackgroundTasks = parseAntigravityFooterBackgroundTasks;
    h.parseAntigravityFooterCounts = parseAntigravityFooterCounts;
    h.parseAntigravityFooterEvidence = parseAntigravityFooterEvidence;
    h.parseAntigravityFooterSubagents = parseAntigravityFooterSubagents;
    h.antigravityFooterBackgroundTasks = 0;
    h.antigravityFooterSubagents = 0;
    h.antigravityHeldForFooterSubagents = false;
    h.busyPatternIdleProbeTimer = null;
    h.cliName = () => 'Antigravity';
    h.scheduleBusyPatternIdleProbe = vi.fn();
    h.codexBridgeFallbackActive = () => opts.bridgeActive === true;
    h.codexBridgeRolloutPath = opts.bridgeAttached ? transcriptPath : undefined;
    h.codexBridgeBaselineDone = opts.bridgeAttached === true;
    h.currentAntigravityObservedPid = () => undefined;
    h.findAntigravityConversationIdByPid = () => undefined;
    h.resolveAntigravityTranscriptPath = resolveAntigravityTranscriptPath;
    h.resolveFileBridgePath = () => undefined;
    h.hasAntigravityTranscriptPendingTasks = hasAntigravityTranscriptPendingTasks;
    h.join = join;
    h.statSync = statSync;
    h.observeAntigravityFooterBackgroundTasks = loadWorkerFunction('observeAntigravityFooterBackgroundTasks', h);
    h.resolveLiveAntigravityTranscriptPath = loadWorkerFunction('resolveLiveAntigravityTranscriptPath', h);
    h.hasLiveAntigravityPendingTasks = loadWorkerFunction('hasLiveAntigravityPendingTasks', h);
    return { h, cid, transcriptPath };
  }

  it('keeps the card working when only the live footer shows a running task, then settles when it clears', () => {
    const { h } = sendModeHarness({
      screen: pendingFooter,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Run the tests' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for the tests.' },
      ],
    });
    const markReady = loadWorkerFunction('markPromptReady', h);
    markReady();

    expect(h.publishScreenStatus).toHaveBeenCalledWith('working');
    expect(h.publishScreenStatus).not.toHaveBeenCalledWith('idle');
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'screen_update', status: 'idle' }));
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');

    h.captureBackendScreen = () => idleFooter;
    markReady();

    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
  });

  it('does not attribute a pre-existing footer task to a new turn until that turn adds work', () => {
    const { h } = sendModeHarness({
      screen: pendingFooter,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Unrelated old turn' },
        { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: old/task-1' },
      ],
    });

    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    expect(h.antigravityFooterTurnBaseline).toMatchObject({ turnId: 'turn-a', count: 1, sawIncrease: false });
    expect(h.hasLiveAntigravityPendingTasks()).toBe(false);

    const twoTasks = pendingFooter.replace('1 task(s)', '2 task(s)');
    h.captureBackendScreen = () => twoTasks;
    loadWorkerFunction('observeAntigravityFooterBackgroundTasks', h)(twoTasks);
    expect(h.antigravityFooterTurnBaseline.sawIncrease).toBe(true);
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);

    const baseline = h.antigravityFooterTurnBaseline;
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    expect(h.antigravityFooterTurnBaseline).toBe(baseline);
    expect(h.antigravityFooterTurnBaseline.sawIncrease).toBe(true);
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
  });

  it('keeps footer-only work conservative on reattach without creating a fresh-write baseline', () => {
    const { h } = sendModeHarness({
      screen: pendingFooter,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'restored turn' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'waiting' },
      ],
    });
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
    h.backend = { isReattach: true };
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    expect(h.antigravityFooterTurnBaseline).toBeUndefined();
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
  });

  it('detects new work when the footer returns to its initial count after draining to zero', () => {
    const { h } = sendModeHarness({
      screen: pendingFooter,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'turn with old task' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done' },
      ],
    });
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    expect(h.hasLiveAntigravityPendingTasks()).toBe(false);

    h.captureBackendScreen = () => idleFooter;
    loadWorkerFunction('observeAntigravityFooterBackgroundTasks', h)(idleFooter);
    expect(h.hasLiveAntigravityPendingTasks()).toBe(false);

    h.captureBackendScreen = () => pendingFooter;
    loadWorkerFunction('observeAntigravityFooterBackgroundTasks', h)(pendingFooter);
    expect(h.antigravityFooterTurnBaseline).toMatchObject({ lastCount: 1, sawIncrease: true });
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
  });

  it('keeps an already-observed current pending task through a transcript missing-file window', () => {
    const { h, transcriptPath } = sendModeHarness({
      screen: idleFooter,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'old turn' },
        { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: old/task-1' },
      ],
    });
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    appendFileSync(transcriptPath, [
      JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n<message_location message_id="turn-a" />\n<user_message>\ncurrent\n</user_message>\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: current/task-1' }),
    ].join('\n') + '\n');
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.antigravityFooterTurnBaseline.observedCurrentPending).toBe(true);

    rmSync(transcriptPath);
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
  });

  it('re-anchors to the unique current-turn envelope when a transcript is replaced by a new inode', () => {
    const { h, transcriptPath } = sendModeHarness({
      screen: idleFooter,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'old turn' },
        { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: old/task-1' },
      ],
    });
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    const oldIno = statSync(transcriptPath).ino;
    const replacement = `${transcriptPath}.next`;
    writeFileSync(replacement, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n<message_location message_id="turn-a" />\n<user_message>\ncurrent\n</user_message>\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: current/task-1 ${'x'.repeat(4096)}` }),
    ].join('\n') + '\n');
    renameSync(replacement, transcriptPath);
    expect(statSync(transcriptPath).ino).not.toBe(oldIno);

    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.antigravityFooterTurnBaseline).toMatchObject({
      transcriptOffset: 0,
      observedCurrentPending: true,
    });
  });

  it('keeps active turn authority when a background run_command is still running even though the structured bridge is inactive', () => {
    const cid = '22222222-2222-2222-2222-222222222222';
    const { h, transcriptPath } = sendModeHarness({
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n升级环境\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"bytedcli env service upgrade-tce"' } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Created At: 2026-11-23T03:15:07Z\nTool is running as a background task with task id: ${cid}/task-178\n` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待 BOE 与 PPE 升级工单下发返回结果。' },
      ],
    });

    loadWorkerFunction('markPromptReady', h)();
    expect(h.codexBridgeDrainAndMaybeEmit).not.toHaveBeenCalled();
    expect(h.isPromptReady).toBe(false);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('working');
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');

    // Once the background task completes and the planner finishes, the next prompt-ready releases authority.
    appendFileSync(transcriptPath, [
      JSON.stringify({
        step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T03:15:50Z sender=${cid}/task-178 priority=MESSAGE_PRIORITY_HIGH content=Task id "${cid}/task-178" finished with result: code 0\n</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '升级全部完成。' }),
    ].join('\n') + '\n');

    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
    expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
  });

  it('does not hold a cold/resumed idle startup with no started turn even if the old transcript has a dangling RUNNING task', () => {
    const cid = '22222222-2222-2222-2222-222222222222';
    const { h } = sendModeHarness({
      awaitingFirstPrompt: true,
      turnStarted: false,
      screen: pendingFooter,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n旧会话任务\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cid}/task-old\n` },
      ],
    });

    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
  });

  it('does not hold a later idle edge with no started turn when an old transcript still has RUNNING', () => {
    const cid = '22222222-2222-2222-2222-222222222222';
    const { h } = sendModeHarness({
      awaitingFirstPrompt: false,
      turnStarted: false,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n旧会话任务\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cid}/task-old\n` },
      ],
    });

    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.publishScreenStatus).not.toHaveBeenCalledWith('working');
  });

  it('releases authority when the authoritative viewport explicitly shows an interrupted turn', () => {
    const cid = '22222222-2222-2222-2222-222222222222';
    const interruptedScreen = [
      '● Bash(bytedcli env service upgrade-tce)',
      '  ⎿  Interrupted · What should Antigravity CLI do instead?',
      '────────',
      '>',
      '────────',
      '? for shortcuts · gemini-4-neon · 1 task(s) · /tasks',
      '',
    ].join('\n');
    const { h } = sendModeHarness({
      screen: interruptedScreen,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n升级环境\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cid}/task-178\n` },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待中' },
      ],
    });

    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
    expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
  });

  it('never lets a footer task count veto the ready edge in adopt/zero-prompt bridge mode without a botmux-started turn', () => {
    const { h } = sendModeHarness({
      screen: pendingFooter,
      bridgeActive: true,
      bridgeAttached: true,
      turnStarted: false,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'human turn before attach' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'settled before the bridge attached' },
      ],
    });

    // In adopt/zero-prompt the baselined bridge owns turn boundaries. The live
    // footer's task count belongs to no botmux-started turn, so it must not hold
    // this edge; only the bridge/transcript path may decide.
    expect(h.hasLiveAntigravityPendingTasks()).toBe(false);

    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
  });

  it('keeps authority and working status while a send_message-reused subagent is active in the live footer, then releases once it finishes', () => {
    const subagentRunningScreen = [
      '已完成基线核对，等待审查 subagent 返回。',
      '────────',
      '>',
      '────────',
      '● Agent(research: Reviewer) · Gemini 4 Neon  Auditing ... · 1h47m12s',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)',
      '',
    ].join('\n');
    const subagentIdleScreen = [
      '已完成最终汇总。',
      '────────',
      '>',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh',
      '',
    ].join('\n');
    let currentScreen = subagentRunningScreen;
    const { h } = sendModeHarness({
      screen: subagentRunningScreen,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n复审第二阶段方案\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'send_message', args: { Recipient: '"sub-reused-1"', Message: '"请开始审查"' } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Message sent to "sub-reused-1".' },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已交由审查 subagent，等待返回。' },
      ],
    });
    h.captureBackendScreen = () => currentScreen;

    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(false);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('working');
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'screen_update' }));
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('turn-a');

    // Once the reused subagent stops running, the footer drops `1 subagent(s)` and the turn settles cleanly.
    currentScreen = subagentIdleScreen;
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
    expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
  });

  it('does not let a subagent episode poison the standing task baseline when only a pre-existing task(s) remains', () => {
    const cid = '22222222-2222-2222-2222-222222222222';
    const daemonOnlyScreen = [
      '开发服务已在后台启动。',
      '────────',
      '>',
      '────────',
      '● npm run dev',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 task(s) · /tasks',
      '',
    ].join('\n');
    const daemonPlusSubagentScreen = [
      '等待审查 subagent 返回。',
      '────────',
      '>',
      '────────',
      '● Agent(research: Reviewer) · 12s',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 task(s) · 1 subagent(s) · /tasks',
      '',
    ].join('\n');
    let currentScreen = daemonOnlyScreen;
    const { h } = sendModeHarness({
      screen: daemonOnlyScreen,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n启动 dev server\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cid}/task-dev\nTask Description: npm run dev\n` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '开发服务已在后台启动。' },
      ],
    });
    h.captureBackendScreen = () => currentScreen;
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);

    // Standing daemon task already exists when turn-a starts: baseline records tasks=1, sawIncrease=false.
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    expect(h.antigravityFooterTurnBaseline).toMatchObject({ turnId: 'turn-a', count: 1, sawIncrease: false });

    // Subagent starts alongside the standing daemon task -> holds turn authority without flipping task sawIncrease.
    currentScreen = daemonPlusSubagentScreen;
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(false);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('working');
    expect(h.antigravityFooterTurnBaseline.sawIncrease).toBe(false);
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();

    // Subagent finishes and only the standing daemon `1 task(s)` remains -> settles cleanly to idle.
    currentScreen = daemonOnlyScreen;
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
    expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
  });

  it.each([
    {
      name: 'active footer above a permission overlay',
      screen: [
        '────────',
        '? for shortcuts · 1 subagent(s)',
        'Allow this command?',
        '1. Yes',
        '2. No',
      ].join('\n'),
      expectedLive: true,
    },
    {
      name: 'wrapped active footer with a plain custom status line',
      screen: [
        '────────',
        '? for shortcuts ·',
        '2 subagent(s)',
        'STATUSLINE_PROBE_ROW · ctx 42%',
      ].join('\n'),
      expectedLive: true,
    },
    {
      name: 'ambiguous custom continuation containing a count',
      screen: [
        '────────',
        '? for shortcuts ·',
        'Gemini 4 Neon · xhigh ·',
        'release · 3 subagent(s)',
      ].join('\n'),
      expectedLive: false,
    },
    {
      name: 'native-shaped rows after an ambiguous custom count',
      screen: [
        '────────',
        '? for shortcuts ·',
        'Gemini 4 Neon · xhigh ·',
        'release · 3 subagent(s)',
        '4 task(s)',
      ].join('\n'),
      expectedLive: false,
    },
  ])('uses bounded native evidence without accepting ambiguous custom counts: $name', ({ screen, expectedLive }) => {
    const { h } = sendModeHarness({
      screen,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n复审\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待审查 subagent 返回。' },
      ],
    });
    expect(h.hasLiveAntigravityPendingTasks()).toBe(expectedLive);
    // Inconclusive evidence may hold a live turn, never rewrite display totals.
    expect(h.antigravityFooterBackgroundTasks).toBe(0);
  });

  it('latches first-observation occluded subagent evidence until a fresh zero footer', () => {
    const activeOverlay = [
      '────────',
      '? for shortcuts · 1 subagent(s)',
      'Allow this command?',
      '1. Yes',
      '2. No',
    ].join('\n');
    let currentScreen = activeOverlay;
    const { h } = sendModeHarness({
      screen: activeOverlay,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n复审\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待审查 subagent 返回。' },
      ],
    });
    h.captureBackendScreen = () => currentScreen;
    h.captureAntigravityFooterScreen = () => currentScreen;

    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(false);
    expect(h.antigravityFooterSubagents).toBe(1);
    expect(h.antigravityHeldForFooterSubagents).toBe(true);

    currentScreen = 'Allow this command?\n1. Yes\n2. No';
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(false);
    expect(h.antigravityHeldForFooterSubagents).toBe(true);
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();

    currentScreen = '────────\n>\n────────\n? for shortcuts';
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.antigravityFooterSubagents).toBe(0);
    expect(h.antigravityHeldForFooterSubagents).toBe(false);
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
  });

  it('does not advance the task baseline from an inconclusive visible count', () => {
    const authoritativeTwoTasks = '────────\n>\n────────\n? for shortcuts · 2 task(s)';
    const { h } = sendModeHarness({
      screen: authoritativeTwoTasks,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n复审\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待常驻任务。' },
      ],
    });
    const active = h.activeTurnAuthority.snapshot();
    h.antigravityFooterTurnBaseline = {
      cliSpawnGeneration: h.cliSpawnGeneration,
      turnId: active.turnId,
      dispatchAttempt: active.dispatchAttempt,
      count: 2,
      lastCount: 2,
      observedCurrentPending: false,
      sawIncrease: false,
    };

    expect(h.hasLiveAntigravityPendingTasks(authoritativeTwoTasks)).toBe(false);
    const occludedOneTask = [
      '────────',
      '? for shortcuts · 1 task(s)',
      'Allow this command?',
      '1. Yes',
      '2. No',
    ].join('\n');
    expect(h.hasLiveAntigravityPendingTasks(occludedOneTask)).toBe(true);
    expect(h.antigravityFooterBackgroundTasks).toBe(2);
    expect(h.antigravityFooterTurnBaseline.lastCount).toBe(2);
    expect(h.antigravityFooterTurnBaseline.sawIncrease).toBe(false);

    expect(h.hasLiveAntigravityPendingTasks(authoritativeTwoTasks)).toBe(false);
    expect(h.antigravityFooterTurnBaseline.sawIncrease).toBe(false);
  });

  it('fails closed on a transient unreadable footer frame while a subagent is already active and uses a single capture in markPromptReady', () => {
    const subagentRunningScreen = [
      '等待审查 subagent 返回。',
      '────────',
      '>',
      '────────',
      '● Agent(research: Reviewer) · 12s',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)',
      '',
    ].join('\n');
    const subagentIdleScreen = [
      '已完成最终汇总。',
      '────────',
      '>',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh',
      '',
    ].join('\n');
    const frames = [
      subagentRunningScreen,
      'Allow this command?\n1. Yes\n2. No',
      subagentIdleScreen,
    ];
    let frameIdx = 0;
    const captureSpy = vi.fn(() => frames[Math.min(frameIdx++, frames.length - 1)]!);
    const { h } = sendModeHarness({
      screen: subagentRunningScreen,
      records: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n复审\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待审查 subagent 返回。' },
      ],
    });
    h.captureBackendScreen = captureSpy;
    h.captureAntigravityFooterScreen = captureSpy;

    // 1st ready edge: captures ONCE, observes 1 subagent(s), holds authority and arms held-for-subagents latch.
    loadWorkerFunction('markPromptReady', h)();
    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(h.isPromptReady).toBe(false);
    expect(h.antigravityFooterSubagents).toBe(1);
    expect(h.antigravityHeldForFooterSubagents).toBe(true);
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();

    // 2nd ready edge sees a transient overlay frame (footer unparseable -> undefined):
    // must fail closed using prevSubagents=1 instead of prematurely releasing authority.
    loadWorkerFunction('markPromptReady', h)();
    expect(captureSpy).toHaveBeenCalledTimes(2);
    expect(h.isPromptReady).toBe(false);
    expect(h.antigravityFooterSubagents).toBe(1);
    expect(h.antigravityHeldForFooterSubagents).toBe(true);
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();

    // 3rd ready edge sees a real idle footer with 0 subagents: clears hold and releases authority.
    loadWorkerFunction('markPromptReady', h)();
    expect(captureSpy).toHaveBeenCalledTimes(3);
    expect(h.isPromptReady).toBe(true);
    expect(h.antigravityFooterSubagents).toBe(0);
    expect(h.antigravityHeldForFooterSubagents).toBe(false);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
  });

  it('gates quiet-final flushing on current or latched subagent evidence while preserving bare-ready delivery', () => {
    const makeQuietHarness = (screen: string, prevSubagents = 0, heldForSubagents = false) => {
      const scope: Record<string, any> = {
        structuredBridgeIs: (id: string) => id === 'antigravity',
        antigravityPendingRebind: false,
        antigravityBridgeState: () => ({ provisionalFinal: { uuid: 'u-1', text: '等待审查 subagent' } }),
        hasAntigravityPendingTasks: () => false,
        antigravityQuietCandidateKey: 'u-1',
        antigravityQuietCandidateCompleteOffset: 100,
        antigravityQuietCandidateFirstSeenAtMs: Date.now() - 1000,
        antigravityObservedWorkingOwner: undefined,
        antigravityInterruptedViewport: undefined,
        antigravityInterruptedFallbackWatchdog: { observe: () => false },
        codexBridgeQueue: { peek: () => [] },
        codexBridgeOffset: 100,
        codexBridgePendingTail: false,
        backend: {},
        backendScreenEvidenceIsAuthoritativeForMutation: () => true,
        cliAdapter: {
          busyPattern: /esc to cancel/i,
          readyPattern: /\? for shortcuts/i,
        },
        idleDetector: undefined,
        shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
        shouldFireIdleAfterAntigravityQuietFlush: () => false,
        STALE_PROGRAM_STATUS_QUIET_MS: 1000,
        captureAntigravityFooterScreen: () => screen,
        captureBackendScreen: () => screen,
        busyProbeRegion: (s: string) => s,
        stripAnsiScreenText: (s: string) => s,
        isAntigravityInterruptedScreen,
        parseAntigravityFooterBackgroundTasks,
        parseAntigravityFooterCounts,
        parseAntigravityFooterEvidence,
        parseAntigravityFooterSubagents,
        isAntigravityIdleComposerScreen,
        antigravityFooterSubagents: prevSubagents,
        antigravityHeldForFooterSubagents: heldForSubagents,
        codexBridgeIngest: vi.fn(),
        lastInitConfig: { cliId: 'antigravity', adoptMode: false },
        emitReadyCodexTurns: vi.fn(),
        log: vi.fn(),
      };
      scope.maybeFlushAntigravityTrailingFinalOnQuietTick = loadWorkerFunction('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);
      return scope;
    };

    // Active `1 subagent(s)` footer -> must NOT flush provisional final.
    const activeFooterScreen = [
      '────────',
      '>',
      '────────',
      '● Agent(research: Reviewer) · 12s',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)',
    ].join('\n');
    const activeFooter = makeQuietHarness(activeFooterScreen);
    activeFooter.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(activeFooter.codexBridgeIngest).not.toHaveBeenCalled();

    // The quiet observer itself must retain active evidence across later ticks;
    // startScreenUpdates is not involved in this harness.
    let sequenceScreen = activeFooterScreen;
    const sequence = makeQuietHarness(activeFooterScreen);
    sequence.antigravityQuietCandidateKey = undefined;
    sequence.antigravityQuietCandidateCompleteOffset = undefined;
    sequence.captureAntigravityFooterScreen = () => sequenceScreen;
    sequence.captureBackendScreen = () => sequenceScreen;
    sequence.maybeFlushAntigravityTrailingFinalOnQuietTick(); // arm
    sequence.maybeFlushAntigravityTrailingFinalOnQuietTick(); // observe + hold
    sequenceScreen = `${activeFooterScreen}\nAllow this command?\n1. Yes\n2. No`;
    sequence.maybeFlushAntigravityTrailingFinalOnQuietTick(); // re-arm under overlay
    sequence.maybeFlushAntigravityTrailingFinalOnQuietTick(); // still held
    expect(sequence.antigravityFooterSubagents).toBe(1);
    expect(sequence.antigravityHeldForFooterSubagents).toBe(true);
    expect(sequence.codexBridgeIngest).not.toHaveBeenCalled();

    // Even first-observation active+overlay evidence is enough to hold. A later
    // frame that hides the footer entirely cannot erase the latched evidence.
    const firstOverlay = makeQuietHarness(`${activeFooterScreen}\nAllow this command?\n1. Yes\n2. No`);
    firstOverlay.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(firstOverlay.antigravityHeldForFooterSubagents).toBe(true);
    firstOverlay.captureAntigravityFooterScreen = () => 'Allow this command?\n1. Yes\n2. No';
    firstOverlay.antigravityQuietCandidateKey = 'u-1';
    firstOverlay.antigravityQuietCandidateCompleteOffset = 100;
    firstOverlay.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(firstOverlay.codexBridgeIngest).not.toHaveBeenCalled();

    // No current or historical subagent evidence: preserve the legacy readyPattern
    // contract even when the stricter footer parser has no structural evidence.
    const bareReady = makeQuietHarness('? for shortcuts\n');
    bareReady.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(bareReady.codexBridgeIngest).toHaveBeenCalledWith(expect.objectContaining({
      flushAntigravityTrailingFinal: true,
    }));

    // Transient unreadable frame when prevSubagents was 1 -> must fail closed.
    const transientWithPrev = makeQuietHarness('prose\n? for shortcuts\n', 1);
    transientWithPrev.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(transientWithPrev.codexBridgeIngest).not.toHaveBeenCalled();

    // The level latch preserves the same fail-closed behavior after a 1→0 edge
    // could not yet settle; a later unobstructed zero-count footer may flush.
    const transientHeld = makeQuietHarness('prose\n? for shortcuts\n', 0, true);
    transientHeld.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(transientHeld.codexBridgeIngest).not.toHaveBeenCalled();

    // Genuine idle footer with 0 subagents overrides stale history/latch state.
    const realIdle = makeQuietHarness([
      '────────',
      '>',
      '────────',
      '? for shortcuts   auto · Gemini 4 Neon · xhigh',
    ].join('\n'), 1, true);
    realIdle.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(realIdle.codexBridgeIngest).toHaveBeenCalledWith(expect.objectContaining({
      flushAntigravityTrailingFinal: true,
      expectedAntigravityTrailingFinal: { uuid: 'u-1', offset: 100 },
    }));
    expect(realIdle.antigravityFooterSubagents).toBe(0);
    expect(realIdle.antigravityHeldForFooterSubagents).toBe(false);

    // A successor candidate must not inherit the settled episode's latch.
    realIdle.antigravityBridgeState = () => ({ provisionalFinal: { uuid: 'u-2', text: 'next turn' } });
    realIdle.captureAntigravityFooterScreen = () => '? for shortcuts';
    realIdle.captureBackendScreen = () => '? for shortcuts';
    realIdle.antigravityQuietCandidateKey = 'u-2';
    realIdle.antigravityQuietCandidateCompleteOffset = 100;
    realIdle.codexBridgeIngest.mockClear();
    realIdle.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(realIdle.codexBridgeIngest).toHaveBeenCalledWith(expect.objectContaining({
      expectedAntigravityTrailingFinal: { uuid: 'u-2', offset: 100 },
    }));

    // An explicit interrupted terminal also settles the old subagent episode.
    const interruptedScreen = [
      '⎿  Interrupted · What should Antigravity CLI do instead?',
      '────────',
      '>',
      '────────',
      '? for shortcuts',
    ].join('\n');
    const interrupted = makeQuietHarness(interruptedScreen, 1, true);
    const owner = {
      turnId: 'om_initial', dispatchAttempt: 0, started: true, finalText: undefined,
      sourceTurnId: 'native-turn', restoredFromJournal: false,
    };
    interrupted.codexBridgeQueue.peek = () => [owner];
    interrupted.codexBridgeQueue.ingest = vi.fn();
    interrupted.antigravityObservedWorkingOwner = owner;
    interrupted.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(interrupted.codexBridgeQueue.ingest).toHaveBeenCalledWith([
      expect.objectContaining({ kind: 'turn_aborted', terminalErrorCode: 'antigravity_interrupted' }),
    ]);
    expect(interrupted.antigravityFooterSubagents).toBe(0);
    expect(interrupted.antigravityHeldForFooterSubagents).toBe(false);

    interrupted.codexBridgeQueue.peek = () => [];
    interrupted.antigravityBridgeState = () => ({ provisionalFinal: { uuid: 'u-next', text: 'after interrupt' } });
    interrupted.captureAntigravityFooterScreen = () => '? for shortcuts';
    interrupted.captureBackendScreen = () => '? for shortcuts';
    interrupted.antigravityQuietCandidateKey = 'u-next';
    interrupted.antigravityQuietCandidateCompleteOffset = 100;
    interrupted.maybeFlushAntigravityTrailingFinalOnQuietTick();
    expect(interrupted.codexBridgeIngest).toHaveBeenCalledWith(expect.objectContaining({
      expectedAntigravityTrailingFinal: { uuid: 'u-next', offset: 100 },
    }));
  });

  it('does not deadlock turn idle when the active turn itself launches standing IsDaemon tasks, and never subtracts silently exited daemons', () => {
    const cleanScreen = '>\n────────\n? for shortcuts\n';
    const twoTasksScreen = '>\n────────\n? for shortcuts · 2 task(s) · /tasks\n';
    const oneTaskScreen = '>\n────────\n? for shortcuts · 1 task(s) · /tasks\n';
    let currentScreen = cleanScreen;

    // 1) Turn launching two IsDaemon: true crons (footer rises 0 -> 2 during
    //    the turn itself) must settle cleanly to idle with backgroundTasks = 0.
    const { h, cid: harnessCid, transcriptPath } = sendModeHarness({
      screen: cleanScreen,
      records: [],
    });
    h.captureBackendScreen = () => currentScreen;
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);

    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    expect(h.antigravityFooterTurnBaseline).toMatchObject({ turnId: 'turn-a', count: 0, sawIncrease: false });

    appendFileSync(transcriptPath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n配两个定时巡检\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: '每30分钟巡检' } },
          { name: 'schedule', args: { CronExpression: '0 19 9 12 *', IsDaemon: true, Prompt: '明天19:00提醒' } },
        ],
      },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${harnessCid}/task-8486\nTask Description: Cron: */30 * * * *, Prompt: 每30分钟巡检\n` },
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${harnessCid}/task-8487\nTask Description: Cron: 0 19 9 12 *, Prompt: 明天19:00提醒\n` },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已为你配置好两个定时任务。' },
    ].map(r => JSON.stringify(r) + '\n').join(''));

    currentScreen = twoTasksScreen;
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.antigravityFooterBackgroundTasks).toBe(0);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');

    // 2) If a previous daemon silently exited before the next turn started
    //    (footer dropped to 0 at Turn 2 start while bridge state still lists
    //    that stale daemon ID), a newly launched ordinary task (footer 0 -> 1)
    //    must NOT be masked by the dead daemon.
    h.publishScreenStatus.mockClear();
    h.releaseActiveTurnAuthority.mockClear();
    h.antigravityBridgeState = () => ({ activeDaemonTaskIds: [`${harnessCid}/task-8486`] });
    currentScreen = cleanScreen;
    h.isPromptReady = false;
    h.activeTurnAuthority.reserve({ turnId: 'turn-b' });
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-b' });
    expect(h.antigravityFooterTurnBaseline).toMatchObject({
      turnId: 'turn-b',
      count: 0,
      daemonIdsAtStart: [`${harnessCid}/task-8486`],
    });
    currentScreen = oneTaskScreen;
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(false);
    expect(h.antigravityFooterBackgroundTasks).toBe(1);
    expect(h.publishScreenStatus).toHaveBeenCalledWith('working');
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
  });

  it('closes all 6 worker footer-daemon reconciliation edge cases (P2-1/2/3/4/5/8)', () => {
    const cleanScreen = '>\n────────\n? for shortcuts\n';
    const oneTaskScreen = '>\n────────\n? for shortcuts · 1 task(s) · /tasks\n';

    // P2-1: Pre-existing daemon silently exits mid-turn (footer 1 -> 0 -> 1 with
    // footer-only ordinary task). The tightened preExistingDaemonCap (0) must
    // refuse to subtract the dead daemon ID so live stays true.
    {
      let screen = oneTaskScreen;
      const { h, cid } = sendModeHarness({ screen, records: [] });
      h.captureBackendScreen = () => screen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeFallbackActive = () => true;
      h.antigravityBridgeState = () => ({ activeDaemonTaskIds: [`${cid}/task-d1`] });
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      expect(h.antigravityFooterTurnBaseline).toMatchObject({ count: 1, preExistingDaemonCap: 1 });

      // Mid-turn silent exit drops raw footer 1 -> 0.
      screen = cleanScreen;
      loadWorkerFunction('observeAntigravityFooterBackgroundTasks', h)(screen);
      expect(h.antigravityFooterTurnBaseline?.preExistingDaemonCap).toBe(0);

      // Footer-only ordinary task brings raw footer 0 -> 1.
      screen = oneTaskScreen;
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
    }

    // P2-2: Send mode retires a pre-existing daemon via terminal exit during
    // Turn 2; seeded disk replay must drop it so a subsequent footer-only
    // ordinary task is not masked (even without an intermediate 0 footer sample).
    {
      let screen = cleanScreen;
      const { h, cid, transcriptPath } = sendModeHarness({ screen, records: [] });
      h.captureBackendScreen = () => screen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);

      // Turn 1 launches a run_command(IsDaemon: true) daemon.
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      appendFileSync(transcriptPath, [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nstart dev\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm dev', IsDaemon: true } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cid}/task-dev\nTask Description: pnpm dev\n` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'dev server started' },
      ].map(r => JSON.stringify(r) + '\n').join(''));
      screen = oneTaskScreen;
      loadWorkerFunction('markPromptReady', h)();
      expect(h.isPromptReady).toBe(true);

      // Turn 2 starts with raw footer 1 (carried dev server daemon).
      h.publishScreenStatus.mockClear();
      h.releaseActiveTurnAuthority.mockClear();
      h.isPromptReady = false;
      h.activeTurnAuthority.reserve({ turnId: 'turn-b' });
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-b' });
      expect(h.antigravityFooterTurnBaseline).toMatchObject({
        turnId: 'turn-b',
        count: 1,
        daemonIdsAtStart: [`${cid}/task-dev`],
      });

      // Dev server exits terminally during Turn 2 while footer drops 1 -> 0 -> 1
      // for a footer-only ordinary task.
      appendFileSync(transcriptPath, [
        { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nrun check\n</USER_REQUEST>' },
        { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${cid}/task-dev content=Task id "${cid}/task-dev" finished with result:\nCommand exited with code 0\n</SYSTEM_MESSAGE>` },
      ].map(r => JSON.stringify(r) + '\n').join(''));
      screen = cleanScreen;
      loadWorkerFunction('observeAntigravityFooterBackgroundTasks', h)(screen);
      screen = oneTaskScreen;
      loadWorkerFunction('markPromptReady', h)();
      expect(h.isPromptReady).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
      expect(h.publishScreenStatus).toHaveBeenCalledWith('working');
    }

    // P2-3: Reattach (isReattach = true, no baseline) must never subtract stale
    // recovered daemon IDs from a footer-only ordinary task.
    {
      const { h, cid } = sendModeHarness({ screen: oneTaskScreen, records: [] });
      h.backend = { isReattach: true };
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeFallbackActive = () => true;
      h.antigravityBridgeState = () => ({ activeDaemonTaskIds: [`${cid}/task-stale`] });
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      expect(h.antigravityFooterTurnBaseline).toBeUndefined();
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(oneTaskScreen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
    }

    // P2-4: A one-shot capture failure at Turn 2 start must fall back to the
    // cached RAW footer task count (1), never the daemon-subtracted effective
    // cache (0), so a standing daemon does not deadlock Turn 2.
    {
      let screen = oneTaskScreen;
      let throwOnCapture = false;
      const { h, cid } = sendModeHarness({ screen, records: [] });
      h.captureBackendScreen = () => {
        if (throwOnCapture) throw new Error('tmux capture failed');
        return screen;
      };
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeFallbackActive = () => true;
      h.antigravityBridgeState = () => ({ activeDaemonTaskIds: [`${cid}/task-d1`] });

      // Observe raw footer 1 with 1 active daemon -> effective cache = 0, raw cache = 1.
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      loadWorkerFunction('observeAntigravityFooterBackgroundTasks', h)(oneTaskScreen);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
      expect(h.antigravityRawFooterTasks).toBe(1);

      // Turn 2 start capture throws -> baseline.count must stay 1 (raw), not 0!
      throwOnCapture = true;
      h.activeTurnAuthority.clear();
      h.activeTurnAuthority.reserve({ turnId: 'turn-b' });
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-b' });
      expect(h.antigravityFooterTurnBaseline?.count).toBe(1);

      throwOnCapture = false;
      h.isPromptReady = false;
      h.publishScreenStatus.mockClear();
      loadWorkerFunction('markPromptReady', h)();
      expect(h.isPromptReady).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
      expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    }

    // P2-5: Send-mode transcript replaced by a new inode containing the current
    // turn's unique message_id + IsDaemon launch + final must reanchor BEFORE
    // the effective-footer veto runs, allowing clean idle settlement.
    {
      let screen = cleanScreen;
      const { h, cid, transcriptPath } = sendModeHarness({ screen, records: [] });
      h.captureBackendScreen = () => screen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);

      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      const replacementPath = `${transcriptPath}.new`;
      writeFileSync(replacementPath, [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\n<message_location message_id="turn-a" />\n<user_message>\n配定时任务\n</user_message>\n</USER_REQUEST>',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: '巡检' } }],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${cid}/task-new-inode\nTask Description: Cron: */30 * * * *, Prompt: 巡检\n`,
        },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已配置好。' },
      ].map(r => JSON.stringify(r) + '\n').join(''));
      renameSync(replacementPath, transcriptPath);

      screen = oneTaskScreen;
      loadWorkerFunction('markPromptReady', h)();
      expect(h.isPromptReady).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
      expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
    }

    // P2-8: Fresh late attach replays a historical daemon that silently exited
    // before the current turn (baseline.count = 0). That historical daemon must
    // NOT be credited as a same-turn new daemon to mask an ordinary footer task.
    {
      let screen = cleanScreen;
      const { h, cid } = sendModeHarness({ screen, records: [] });
      h.captureBackendScreen = () => screen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeFallbackActive = () => true;
      const queue = new CodexBridgeQueue(Date.now);
      h.codexBridgeQueue = queue;
      let driverState: AntigravityTranscriptState = {};
      h.antigravityBridgeState = () => driverState;

      // Turn starts BEFORE bridge attaches (baseline.count = 0, daemonIdsAtStart = undefined).
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      queue.mark('turn-a', '当前普通任务', Date.now());
      expect(h.antigravityFooterTurnBaseline).toMatchObject({ turnId: 'turn-a', count: 0 });

      // Sub-case A: fresh late attach replays [Turn 0 (launched D_hist)] BEFORE
      // Turn 1's USER_INPUT has even landed in bridge (bridgeTurnObserved = false).
      driverState = {
        ignoredDaemonTaskIds: [`${cid}/task-hist`],
        activeDaemonTaskIds: [`${cid}/task-hist`],
        currentTurnDaemonTaskIds: [`${cid}/task-hist`],
      };
      screen = oneTaskScreen;
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);

      // Sub-case B: Turn 1's USER_INPUT lands -> currentTurnDaemonTaskIds resets to undefined,
      // while activeDaemonTaskIds still carries D_hist from Turn 0.
      queue.ingest([{ uuid: 'u-curr', timestampMs: Date.now(), kind: 'user', text: '当前普通任务' }]);
      driverState = {
        ignoredDaemonTaskIds: [`${cid}/task-hist`],
        activeDaemonTaskIds: [`${cid}/task-hist`],
      };
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
    }

    // R3 P2-1 (A1'): Same-turn IsDaemon `d` + footer-only ordinary task `o`
    // (raw = 2, no transcript pending). When `d` silently exits (2 -> 1 without
    // hitting 0 or transcript settlement), must stay fail-closed (live = true)
    // until raw reaches 0; AND reverse case (transcript-tracked `o` completes
    // while `d` survives, 2 -> 1) must settle cleanly; AND launch-lag (footer
    // shows 1 before `d` RUNNING lands) must not deadlock.
    {
      const twoTasksScreen = '>\n────────\n? for shortcuts · 2 task(s) · /tasks\n';
      let screen = cleanScreen;
      const { h, cid } = sendModeHarness({ screen, records: [] });
      h.captureBackendScreen = () => screen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeFallbackActive = () => true;
      const queue = new CodexBridgeQueue(Date.now);
      h.codexBridgeQueue = queue;
      let driverState: AntigravityTranscriptState = {};
      h.antigravityBridgeState = () => driverState;

      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      queue.mark('turn-a', 'launch daemon and ordinary task', Date.now());
      queue.ingest([{ uuid: 'u-a1', timestampMs: Date.now(), kind: 'user', text: 'launch daemon and ordinary task' }]);
      driverState = {
        ignoredDaemonTaskIds: [`${cid}/task-d`],
        activeDaemonTaskIds: [`${cid}/task-d`],
        scheduleDaemonTaskIds: [`${cid}/task-d`],
        currentTurnDaemonTaskIds: [`${cid}/task-d`],
      };

      // Step 1: d + footer-only o => raw = 2, effective = 1, latches excess floor = 1.
      screen = twoTasksScreen;
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(1);

      // Step 2 (A1'): d silently exits (2 -> 1), o still running with no transcript settlement.
      screen = oneTaskScreen;
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);

      // Step 3: o finishes => raw = 0 clears excess floor and releases idle.
      screen = cleanScreen;
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
    }

    // Reverse of A1' + teardown-lag guard: same-turn IsDaemon `d` + transcript-tracked
    // ordinary `o` (raw = 2 while `o` is in pendingTaskIds -> floor NEVER latches;
    // even if `o` settles in transcript 1 tick before TUI repaints 2 -> 1, pending
    // tracked drains absorb the lag so 2 -> 1 settles cleanly without deadlocking).
    {
      const twoTasksScreen = '>\n────────\n? for shortcuts · 2 task(s) · /tasks\n';
      let screen = cleanScreen;
      const { h, cid } = sendModeHarness({ screen, records: [] });
      h.captureBackendScreen = () => screen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeFallbackActive = () => true;
      const queue = new CodexBridgeQueue(Date.now);
      h.codexBridgeQueue = queue;
      let driverState: AntigravityTranscriptState = {};
      h.antigravityBridgeState = () => driverState;

      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      queue.mark('turn-a', 'daemon plus tracked ordinary', Date.now());
      queue.ingest([{ uuid: 'u-rev', timestampMs: Date.now(), kind: 'user', text: 'daemon plus tracked ordinary' }]);

      driverState = {
        ignoredDaemonTaskIds: [`${cid}/task-d`],
        activeDaemonTaskIds: [`${cid}/task-d`],
        scheduleDaemonTaskIds: [`${cid}/task-d`],
        currentTurnDaemonTaskIds: [`${cid}/task-d`],
        pendingTaskIds: [`${cid}/task-ord`],
      };
      screen = twoTasksScreen;
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(true);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBeUndefined();

      // Teardown-lag tick: `o` settles in transcript BEFORE TUI footer repaints 2 -> 1.
      // Must hold during the lag tick without latching `untrackedOrdinaryExcessFloor`.
      driverState = {
        ignoredDaemonTaskIds: [`${cid}/task-d`],
        activeDaemonTaskIds: [`${cid}/task-d`],
        scheduleDaemonTaskIds: [`${cid}/task-d`],
        currentTurnDaemonTaskIds: [`${cid}/task-d`],
        backgroundWorkSettledUuid: 'transcript.jsonl:450',
      };
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(true);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBeUndefined();

      // Next tick: TUI footer finishes repainting 2 -> 1 => settles cleanly.
      screen = oneTaskScreen;
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
    }

    // R4 P2-1A + P2-1B + simultaneous daemon-exit/launch probes:
    // Once a genuine footer-only ordinary task `F` latches `untrackedOrdinaryExcessFloor = 1`,
    // neither (A) inode/CHECKPOINT replay changing `backgroundWorkSettledUuid`,
    // nor (B) an unrelated tracked task `T2` starting and completing while `d` silently exits,
    // nor (C) a simultaneous daemon exit + new daemon launch (`baseAccounted: 1 -> 2`)
    // may clear or relax the floor until raw footer reaches 0.
    {
      const twoTasksScreen = '>\n────────\n? for shortcuts · 2 task(s) · /tasks\n';
      const threeTasksScreen = '>\n────────\n? for shortcuts · 3 task(s) · /tasks\n';
      let screen = oneTaskScreen;
      const { h, cid } = sendModeHarness({ screen, records: [] });
      h.captureBackendScreen = () => screen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeFallbackActive = () => true;
      const queue = new CodexBridgeQueue(Date.now);
      h.codexBridgeQueue = queue;
      let driverState: AntigravityTranscriptState = {
        ignoredDaemonTaskIds: [`${cid}/task-d1`],
        activeDaemonTaskIds: [`${cid}/task-d1`],
        scheduleDaemonTaskIds: [`${cid}/task-d1`],
      };
      h.antigravityBridgeState = () => driverState;

      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      queue.mark('turn-a', 'footer-only F plus unrelated T2', Date.now());
      queue.ingest([{ uuid: 'u-r4', timestampMs: Date.now(), kind: 'user', text: 'footer-only F plus unrelated T2' }]);

      // Footer-only F starts alongside standing daemon d1 => latches floor = 1.
      screen = twoTasksScreen;
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(true);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(1);

      // (A) Inode/CHECKPOINT replay changes backgroundWorkSettledUuid => floor stays 1.
      driverState = { ...driverState, backgroundWorkSettledUuid: 'transcript.jsonl:1402' };
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(oneTaskScreen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(1);

      // (B) Unrelated tracked task T2 starts (raw=3, tracked=1) and completes while d1
      //     silently exits (raw=1, tracked=0, settledUuid advances) => floor STILL stays 1.
      driverState = { ...driverState, pendingTaskIds: [`${cid}/task-t2`] };
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(threeTasksScreen)).toBe(true);
      driverState = {
        ignoredDaemonTaskIds: [`${cid}/task-d1`],
        activeDaemonTaskIds: [`${cid}/task-d1`],
        scheduleDaemonTaskIds: [`${cid}/task-d1`],
        backgroundWorkSettledUuid: 'transcript.jsonl:1988',
      };
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(oneTaskScreen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(1);

      // (C) Simultaneous d1 silent exit + d2 launch while F still runs (raw=2, baseAccounted=2)
      //     => floor STILL stays 1, so effective = 1 (held).
      driverState = {
        ignoredDaemonTaskIds: [`${cid}/task-d1`, `${cid}/task-d2`],
        activeDaemonTaskIds: [`${cid}/task-d1`, `${cid}/task-d2`],
        scheduleDaemonTaskIds: [`${cid}/task-d1`, `${cid}/task-d2`],
        currentTurnDaemonTaskIds: [`${cid}/task-d2`],
        backgroundWorkSettledUuid: 'transcript.jsonl:1988',
      };
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(twoTasksScreen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);

      // Only raw-zero clears the floor.
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(cleanScreen)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(0);
    }

    // Launch-lag guard (single daemon + 2nd daemon while busy):
    // 1) Pure single daemon: footer paints `1 task(s)` before daemon RUNNING lands
    //    (baseAccounted === 0) => holds without latching floor; settles once daemon lands.
    // 2) 2nd daemon alongside existing d1: busy screen paints `2 task(s)` before d2 lands
    //    => `screenBusy: true` skips latching floor; settles once d2 lands on ready screen.
    {
      let screen = cleanScreen;
      const { h, cid } = sendModeHarness({ screen, records: [] });
      h.captureBackendScreen = () => screen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeFallbackActive = () => true;
      const queue = new CodexBridgeQueue(Date.now);
      h.codexBridgeQueue = queue;
      let driverState: AntigravityTranscriptState = {};
      h.antigravityBridgeState = () => driverState;

      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      queue.mark('turn-a', 'pure daemon with lag', Date.now());
      queue.ingest([{ uuid: 'u-lag', timestampMs: Date.now(), kind: 'user', text: 'pure daemon with lag' }]);

      screen = oneTaskScreen;
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(true);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBeUndefined();

      driverState = {
        ignoredDaemonTaskIds: [`${cid}/task-d`],
        activeDaemonTaskIds: [`${cid}/task-d`],
        scheduleDaemonTaskIds: [`${cid}/task-d`],
        currentTurnDaemonTaskIds: [`${cid}/task-d`],
      };
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(screen)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);

      // 2nd daemon launch-lag while CLI screen is busy:
      h.busyProbeRegion = (s: string) => s;
      h.cliAdapter.busyPattern = /esc to cancel/i;
      const busyTwoTasksScreen = '⠋ Running tool… (esc to cancel)\n>\n────────\n? for shortcuts · 2 task(s) · /tasks\n';
      const readyTwoTasksScreen = '>\n────────\n? for shortcuts · 2 task(s) · /tasks\n';
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(busyTwoTasksScreen)).toBe(true);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBeUndefined();
      driverState = {
        ignoredDaemonTaskIds: [`${cid}/task-d`, `${cid}/task-d2`],
        activeDaemonTaskIds: [`${cid}/task-d`, `${cid}/task-d2`],
        scheduleDaemonTaskIds: [`${cid}/task-d`, `${cid}/task-d2`],
        currentTurnDaemonTaskIds: [`${cid}/task-d`, `${cid}/task-d2`],
      };
      expect(loadWorkerFunction('hasLiveAntigravityPendingTasks', h)(readyTwoTasksScreen)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
    }
  });

  // R8 regression (Kimi R7 review 6249183749 + strategy ruling): the
  // all-daemon batch hint reserves the late d2 slot while its RUNNING is in
  // flight (no ordinary floor yet). When the hint resolves on an UNCHANGED
  // static footer (raw stays 2, no raw increment / new-frame evidence), the
  // reserved slot must convert to the monotonic floor and repeated checks keep
  // holding — ID/hint arrival alone is not settlement. Only raw-zero releases.
  it('R8: resolved hint reservation converts to floor without footer evidence and holds until raw-zero', () => {
    const readyClean = '>\n────────\n? for shortcuts\n';
    const readyTwo = '>\n────────\n? for shortcuts · 2 task(s) · /tasks\n';
    let screen = readyClean;
    const { h, cid, transcriptPath } = sendModeHarness({ screen: readyClean, records: [] });
    h.captureBackendScreen = () => screen;
    h.captureAntigravityFooterScreen = () => screen;
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    const d1 = `${cid}/task-d1`;
    const d2 = `${cid}/task-d2`;
    appendFileSync(transcriptPath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n起两个常驻定时任务\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: 'cron1' } },
        { name: 'schedule', args: { CronExpression: '*/10 * * * *', IsDaemon: true, Prompt: 'cron2' } },
      ] },
      // Only d1's RUNNING has landed when the READY footer already paints 2.
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${d1}\nTask Description: Cron: */30 * * * *, Prompt: cron1\n` },
    ].map(r => JSON.stringify(r) + '\n').join(''));
    screen = readyTwo;
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    // The missing d2 slot is covered by the all-daemon batch hint reservation,
    // so no ordinary-excess floor is latched for it.
    expect(h.antigravityFooterTurnBaseline?.pendingExpectedDaemonSlots).toBe(1);
    expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor ?? 0).toBe(0);

    // d2's RUNNING and the turn final land on disk, but the static READY screen
    // is unchanged (raw stays 2; no attributable raw increment or new-frame
    // repaint evidence). The hint reservation releases and the saved previous
    // reserved count converts into the monotonic floor; repeated checks hold.
    appendFileSync(transcriptPath, [
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${d2}\nTask Description: Cron: */10 * * * *, Prompt: cron2\n` },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '两个定时任务已配置。' },
    ].map(r => JSON.stringify(r) + '\n').join(''));
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.antigravityFooterTurnBaseline?.pendingExpectedDaemonSlots ?? 0).toBe(0);
    expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(1);
    expect(h.antigravityFooterBackgroundTasks).toBe(1);

    // Raw footer reaches zero (every task gone) -> floor clears and releases.
    screen = readyClean;
    expect(h.hasLiveAntigravityPendingTasks()).toBe(false);
    expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor ?? 0).toBe(0);
    expect(h.antigravityFooterBackgroundTasks).toBe(0);
  });

  // R10 regression (owner decision after Kimi R9, option ①): raw growth alone
  // is not daemon attribution. The R9 shape — second batch daemon record lands
  // and the footer repaints raw 1 -> 2 — is observationally identical to a new
  // footer-only ordinary task occupying the growth slot. Under the conservative
  // contract the released hint reservation converts in full to the monotonic
  // floor and repeated checks keep holding; only raw-zero releases. Structural
  // /tasks ID mapping is tracked as a separate follow-up.
  it('R10: raw 1->2 growth alone does not release a resolved reservation; floor holds until raw-zero', () => {
    const oneTask = '>\n────────\n? for shortcuts · 1 task(s) · /tasks\n';
    const twoTasks = '>\n────────\n? for shortcuts · 2 task(s) · /tasks\n';
    let screen = oneTask;
    const { h, cid, transcriptPath } = sendModeHarness({ screen: oneTask, records: [] });
    h.captureBackendScreen = () => screen;
    h.captureAntigravityFooterScreen = () => screen;
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    const d1 = `${cid}/task-d1`;
    const d2 = `${cid}/task-d2`;
    appendFileSync(transcriptPath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n起两个常驻定时任务\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: 'cron1' } },
        { name: 'schedule', args: { CronExpression: '*/10 * * * *', IsDaemon: true, Prompt: 'cron2' } },
      ] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${d1}\nTask Description: Cron: */30 * * * *, Prompt: cron1\n` },
    ].map(r => JSON.stringify(r) + '\n').join(''));
    // First frame: only d1 is painted/proven; the d2 hint reserves one slot.
    expect(h.hasLiveAntigravityPendingTasks()).toBe(false);
    expect(h.antigravityFooterTurnBaseline?.pendingExpectedDaemonSlots).toBe(1);

    // d2's RUNNING + final land, and a genuine new footer frame repaints 1 -> 2.
    appendFileSync(transcriptPath, [
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${d2}\nTask Description: Cron: */10 * * * *, Prompt: cron2\n` },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '两个定时任务已配置。' },
    ].map(r => JSON.stringify(r) + '\n').join(''));
    screen = twoTasks;
    // Raw grew 1 -> 2, but that growth is not attributable to d2's footer slot
    // (it could be an independent footer-only ordinary task). The released
    // reservation converts in full to the floor; repeated checks stay held.
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.antigravityFooterTurnBaseline?.pendingExpectedDaemonSlots ?? 0).toBe(0);
    expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(1);
    expect(h.antigravityFooterBackgroundTasks).toBe(1);

    // Raw footer reaches zero -> the monotonic floor clears and the turn releases.
    screen = '>\n────────\n? for shortcuts\n';
    expect(h.hasLiveAntigravityPendingTasks()).toBe(false);
    expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor ?? 0).toBe(0);
    expect(h.antigravityFooterBackgroundTasks).toBe(0);
  });

  // R7 guard (Kimi boundary): hint reservation is forbidden for a MIXED batch
  // (daemon launches + an ordinary sibling tool call). The unexplained footer
  // slot must latch the ordinary floor and keep the turn held even when the
  // second daemon's RUNNING later lands.
  it('R7: mixed planner batch does not reserve hint slots; footer-only ordinary task keeps the floor', () => {
    const readyClean = '>\n────────\n? for shortcuts\n';
    const readyThree = '>\n────────\n? for shortcuts · 3 task(s) · /tasks\n';
    let screen = readyClean;
    const { h, cid, transcriptPath } = sendModeHarness({ screen: readyClean, records: [] });
    h.captureBackendScreen = () => screen;
    h.captureAntigravityFooterScreen = () => screen;
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    const d1 = `${cid}/task-d1`;
    const d2 = `${cid}/task-d2`;
    appendFileSync(transcriptPath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n两个定时任务加一个构建\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: 'cron1' } },
        { name: 'schedule', args: { CronExpression: '*/10 * * * *', IsDaemon: true, Prompt: 'cron2' } },
        { name: 'run_command', args: { CommandLine: 'bun run build' } },
      ] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${d1}\nTask Description: Cron: */30 * * * *, Prompt: cron1\n` },
    ].map(r => JSON.stringify(r) + '\n').join(''));
    // Footer paints 3 (d1 + d2-pending + ordinary build); only d1's record is on disk.
    screen = readyThree;
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    // Mixed batch -> no hint reservation; the two unexplained slots latch floor=2.
    expect(h.antigravityFooterTurnBaseline?.pendingExpectedDaemonSlots ?? 0).toBe(0);
    expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(2);

    // d2's RUNNING lands; the ordinary build still has no transcript record.
    appendFileSync(transcriptPath, [
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${d2}\nTask Description: Cron: */10 * * * *, Prompt: cron2\n` },
    ].map(r => JSON.stringify(r) + '\n').join(''));
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    // Floor is monotonic and ID-only relaxation is gone; the ordinary slot stays held.
    expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(2);
    // The monotonic floor keeps both latched slots effective until raw-zero.
    expect(h.antigravityFooterBackgroundTasks).toBe(2);
  });

  it('R6: floor is not relaxed by an already-credited daemon while a footer-only ordinary task remains (A1 prime reverse)', () => {
    const readyClean = '>\n────────\n? for shortcuts\n';
    const readyOne = '>\n────────\n? for shortcuts · 1 task(s) · /tasks\n';
    const readyTwo = '>\n────────\n? for shortcuts · 2 task(s) · /tasks\n';
    let screen = readyClean;
    const { h, cid, transcriptPath } = sendModeHarness({ screen: readyClean, records: [] });
    h.captureBackendScreen = () => screen;
    h.captureAntigravityFooterScreen = () => screen;
    h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
    loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
    const d = `${cid}/task-9101`;
    appendFileSync(transcriptPath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n配定时任务再跑一个普通任务\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: '巡检' } },
      ] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${d}\nTask Description: Cron: */30 * * * *` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '好的' },
    ].map(r => JSON.stringify(r) + '\n').join(''));
    screen = readyTwo; // d + footer-only ordinary o
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(1);
    // d silently exits (no transcript terminal); footer collapses to the ordinary task.
    screen = readyOne;
    expect(h.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor).toBe(1);
    expect(h.antigravityFooterBackgroundTasks).toBe(1);
  });

  describe('reattached worker with a standing schedule(IsDaemon) cron', () => {
    const CID = '22222222-2222-2222-2222-222222222222';
    const CRON = `${CID}/task-2`;
    const footerScreen = (counts: string) => [
      '已提交并推送，日报定时任务保持运行。',
      '────────',
      '>',
      '────────',
      '● [18:37:37] cron (daily at 10:00) running',
      '────────',
      `? for shortcuts   auto · Gemini 4 Neon · medium · ${counts} · /tasks`,
      '',
    ].join('\n');
    const cronCreation = (stepBase: number, taskId: string, cron: string, prompt: string) => [
      { step_index: stepBase, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` },
      { step_index: stepBase + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { CronExpression: cron, IsDaemon: true, Prompt: prompt } }] },
      { step_index: stepBase + 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Created At: 2026-12-10T18:37:28+08:00\nTool is running as a background task with task id: ${taskId}\nTask Description: Cron: ${cron}, Prompt: ${prompt}` },
      { step_index: stepBase + 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已设置定时任务。' },
    ];
    // A later explicit turn whose own background command already finished.
    const finishedBuildTurn = (stepBase: number) => [
      { step_index: stepBase, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n构建并发布\n</USER_REQUEST>' },
      { step_index: stepBase + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build' } }] },
      { step_index: stepBase + 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${CID}/task-${stepBase + 2}\nTask Description: npm run build` },
      { step_index: stepBase + 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '正在等待构建完成。' },
      { step_index: stepBase + 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${CID}/task-${stepBase + 2} content=Task id "${CID}/task-${stepBase + 2}" finished with result:\nCommand exited with code 0\n</SYSTEM_MESSAGE>` },
      { step_index: stepBase + 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'BOTMUX_NOTHING_TO_SEND' },
    ];

    // Mirrors a daemon restart: the worker re-attaches to the live tmux pane
    // (isReattach for its whole lifetime), the bridge baselines at EOF with no
    // persisted cron anchors, then an explicit turn reaches the idle prompt.
    function reattachedHarness(records: any[], screen: string) {
      const { h, transcriptPath } = sendModeHarness({ screen, records, bridgeActive: true });
      h.backend = { isReattach: true };
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      Object.assign(h, {
        codexBridgeQueue: new CodexBridgeQueue(Date.now),
        codexBridgeOffset: statSync(transcriptPath).size,
        structuredBridgeDriverState: undefined,
        reconcileAntigravityDaemonHistory,
        codexBridgeEventRolloutOffset,
      });
      h.antigravityBridgeState = () => h.structuredBridgeDriverState ?? {};
      loadWorkerFunction('reconcileAntigravityDaemonStateAfterAttach', h)(transcriptPath);
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      expect(h.antigravityFooterTurnBaseline).toBeUndefined();
      return { h, transcriptPath };
    }

    it('reports idle when the only footer task is the transcript-live cron', () => {
      const screen = footerScreen('1 task(s)');
      const { h } = reattachedHarness([
        ...cronCreation(0, CRON, '0 10 * * *', 'Run the daily report and send it to this group'),
        ...finishedBuildTurn(4),
      ], screen);
      expect(h.structuredBridgeDriverState).toMatchObject({
        activeDaemonTaskIds: [CRON],
        scheduleDaemonTaskIds: [CRON],
      });

      expect(h.hasLiveAntigravityPendingTasks(screen)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);

      loadWorkerFunction('markPromptReady', h)();
      expect(h.publishScreenStatus).toHaveBeenCalledWith('idle');
      expect(h.publishScreenStatus).not.toHaveBeenCalledWith('working');
      expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('prompt_ready');
    });

    it('credits several live crons of different cadences, but only up to the raw footer', () => {
      const records = [
        ...cronCreation(0, CRON, '0 10 * * *', 'daily report'),
        ...cronCreation(4, `${CID}/task-6`, '*/30 * * * *', 'half-hourly check'),
      ];
      const { h } = reattachedHarness(records, footerScreen('2 task(s)'));
      expect(h.hasLiveAntigravityPendingTasks(footerScreen('2 task(s)'))).toBe(false);
      // A third footer slot is not a cron the transcript knows about.
      expect(h.hasLiveAntigravityPendingTasks(footerScreen('3 task(s)'))).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
    });

    it('keeps working while a real background command is still running next to the cron', () => {
      const screen = footerScreen('2 task(s)');
      const { h } = reattachedHarness([
        ...cronCreation(0, CRON, '0 10 * * *', 'daily report'),
        { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n跑测试\n</USER_REQUEST>' },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
        { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${CID}/task-6\nTask Description: npm test` },
        { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '正在等待测试完成。' },
      ], screen);
      expect(h.hasLiveAntigravityPendingTasks(screen)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
      loadWorkerFunction('markPromptReady', h)();
      expect(h.publishScreenStatus).toHaveBeenCalledWith('working');
      expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();

      // Transcript already settled but the footer still shows an extra task
      // (footer-only ordinary work): that slot is not the cron's and holds.
      const settled = reattachedHarness([
        ...cronCreation(0, CRON, '0 10 * * *', 'daily report'),
        ...finishedBuildTurn(4),
      ], screen);
      expect(settled.h.hasLiveAntigravityPendingTasks(screen)).toBe(true);
    });

    it('keeps working while a subagent runs next to the cron', () => {
      const screen = footerScreen('1 task(s) · 1 subagent(s)');
      const { h } = reattachedHarness([
        ...cronCreation(0, CRON, '0 10 * * *', 'daily report'),
        ...finishedBuildTurn(4),
      ], screen);
      expect(h.hasLiveAntigravityPendingTasks(screen)).toBe(true);
    });

    it('gives no credit to a cron retired by a confirmed kill, to a non-daemon timer, or to a dev-server daemon', () => {
      const screen = footerScreen('1 task(s)');
      const killed = reattachedHarness([
        ...cronCreation(0, CRON, '0 10 * * *', 'daily report'),
        { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n停掉日报\n</USER_REQUEST>' },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: CRON } }] },
        { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Task ${CRON} killed.` },
        { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已停止。' },
      ], screen);
      expect(killed.h.structuredBridgeDriverState?.activeDaemonTaskIds ?? []).toEqual([]);
      expect(killed.h.hasLiveAntigravityPendingTasks(screen)).toBe(true);

      const timer = reattachedHarness([
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n20 秒后再看\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { TimerCondition: 'any', Seconds: 20 } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${CID}/task-2\nTask Description: Timer: 20s` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '稍后再看。' },
      ], screen);
      expect(timer.h.hasLiveAntigravityPendingTasks(screen)).toBe(true);

      const devServer = reattachedHarness([
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n启动 dev server\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${CID}/task-2\nTask Description: npm run dev` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '开发服务已在后台启动。' },
      ], screen);
      expect(devServer.h.structuredBridgeDriverState?.activeDaemonTaskIds).toEqual([`${CID}/task-2`]);
      expect(devServer.h.hasLiveAntigravityPendingTasks(screen)).toBe(true);
    });

    it('unblocks one-shot schedule(DurationSeconds) timers in footer/idle probe while still blocking mixed real commands and retiring credit on kill or expiry', () => {
      const TIMER = `${CID}/task-2`;
      const CMD = `${CID}/task-6`;
      const cleanScreen = '>\n────────\n? for shortcuts\n';
      const screen1 = footerScreen('1 task(s)');
      const screen2 = footerScreen('2 task(s)');

      // Pure one-shot schedule(DurationSeconds: 360) on a normal baselined turn ->
      // footer task count is fully accounted for and does not block idle or queued messages.
      let currentScreen = cleanScreen;
      const { h, transcriptPath } = sendModeHarness({
        screen: cleanScreen,
        records: [],
        bridgeActive: true,
      });
      h.captureBackendScreen = () => currentScreen;
      h.captureAntigravityFooterScreen = () => currentScreen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeQueue = new CodexBridgeQueue(Date.now);
      h.codexBridgeQueue.mark('turn-a', 'Check pipeline in 6m', Date.now());
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
      expect(h.antigravityFooterTurnBaseline).toBeDefined();

      const baselineRecords = [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nCheck pipeline in 6m\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 360, Prompt: 'Check pipeline status' } }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${TIMER}\nTask Description: Timer: 6m, Prompt: Check pipeline status` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Scheduled a 6-minute check.' },
      ];
      writeFileSync(transcriptPath, `${baselineRecords.map(r => JSON.stringify(r)).join('\n')}\n`);
      const drained1 = drainAntigravityTranscript(transcriptPath, 0, {}, {});
      h.structuredBridgeDriverState = drained1.state;
      h.antigravityBridgeState = () => h.structuredBridgeDriverState ?? {};
      h.codexBridgeQueue.ingest(drained1.events);
      currentScreen = screen1;

      expect(h.hasLiveAntigravityPendingTasks(screen1)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);

      // Queued-message idle probe must NOT skip when only a one-shot timer is sleeping.
      const logs: string[] = [];
      const probeScope: Record<string, any> = {
        ...h,
        traexQuestionHoldsIdle: () => false,
        cliAdapter: { id: 'antigravity', busyPattern: /esc to cancel/i, readyPattern: /\? for shortcuts/i },
        deferBusyReady: vi.fn(),
        log: (msg: string) => logs.push(msg),
        scheduleBusyPatternIdleProbe: vi.fn(),
        programStatusHoldReasonForBusyProbe: () => undefined,
        idleDetector: undefined,
        lastSpawnEffectiveCliSessionId: CID,
        sessionId: 'sess-timer-probe',
        cliProcessAliveProbe: () => true,
        reattachedTurnStillOpen: () => false,
        shouldHoldBusyProbeForScreen: () => false,
        markPromptReady: vi.fn(),
        clearBusyReadyDeferral: vi.fn(),
        busyReadyDeferral: { active: false },
        awaitingFirstPrompt: false,
        isPromptReady: false,
        backendScreenRevision: 1,
        stripAnsiScreenText: (s: string) => s,
      };
      const probeBusyPatternIdle = loadWorkerFunction<(source: string, be: unknown) => boolean>('probeBusyPatternIdle', probeScope);
      probeBusyPatternIdle('Antigravity queued-message', h.backend);
      expect(logs.some(line => line.includes('idle probe skipped: Antigravity background task(s)/subagent(s) pending'))).toBe(false);
      expect(probeScope.deferBusyReady).not.toHaveBeenCalled();

      // Reattached worker with a matching turn baseline also credits a live one-shot timer.
      h.backend = { isReattach: true };
      expect(h.hasLiveAntigravityPendingTasks(screen1)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
      h.backend = { isReattach: false };

      // Mixed: one-shot timer + real background run_command (footer = 2 task(s)) -> MUST block!
      const mixedRecords = [
        ...baselineRecords,
        { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nRun tests now\n</USER_REQUEST>' },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'bun test' } }] },
        { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${CMD}\nTask Description: bun test` },
        { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Tests are running.' },
      ];
      writeFileSync(transcriptPath, `${mixedRecords.map(r => JSON.stringify(r)).join('\n')}\n`);
      const drained2 = drainAntigravityTranscript(transcriptPath, 0, {}, {});
      h.structuredBridgeDriverState = drained2.state;
      currentScreen = screen2;
      expect(h.hasLiveAntigravityPendingTasks(screen2)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
      probeBusyPatternIdle('Antigravity queued-message', h.backend);
      expect(logs.some(line => line.includes('Antigravity queued-message idle probe skipped: Antigravity background task(s)/subagent(s) pending'))).toBe(true);
      expect(probeScope.deferBusyReady).toHaveBeenCalledWith('db-busy', 'Antigravity queued-message');

      // After manage_task(kill) cancels the timer, credit drops to 0 so any remaining
      // footer task slot blocks immediately.
      const killedRecords = [
        ...baselineRecords,
        { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nCancel timer\n</USER_REQUEST>' },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: TIMER } }] },
        { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Created At: 2026-12-23T15:21:36+08:00\nCompleted At: 2026-12-23T15:21:37+08:00\nTask "${TIMER}" cancelled.` },
        { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Cancelled.' },
      ];
      writeFileSync(transcriptPath, `${killedRecords.map(r => JSON.stringify(r)).join('\n')}\n`);
      const drainedKilled = drainAntigravityTranscript(transcriptPath, 0, {}, {});
      h.structuredBridgeDriverState = drainedKilled.state;
      currentScreen = screen1;
      expect(drainedKilled.state.activeDaemonTaskIds).toBeUndefined();
      expect(drainedKilled.state.oneShotScheduleTaskIds).toBeUndefined();
      expect(h.hasLiveAntigravityPendingTasks(screen1)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);

      // After natural timer expiry, credit also drops to 0 so a subsequent footer task holds.
      const expiredRecords = [
        ...baselineRecords,
        { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${TIMER} priority=MESSAGE_PRIORITY_HIGH content=Check pipeline status\n</SYSTEM_MESSAGE>` },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Pipeline succeeded.' },
      ];
      writeFileSync(transcriptPath, `${expiredRecords.map(r => JSON.stringify(r)).join('\n')}\n`);
      const drainedExpired = drainAntigravityTranscript(transcriptPath, 0, {}, {});
      h.structuredBridgeDriverState = drainedExpired.state;
      expect(drainedExpired.state.activeDaemonTaskIds).toBeUndefined();
      expect(drainedExpired.state.oneShotScheduleTaskIds).toBeUndefined();
      expect(h.hasLiveAntigravityPendingTasks(screen1)).toBe(true);
      expect(h.antigravityFooterBackgroundTasks).toBe(1);
    });

    it('absorbs one-shot retirement footer lag beside a standing cron without latching permanent ordinary work', () => {
      const TIMER = `${CID}/task-6`;
      const screen2 = footerScreen('2 task(s)');
      const screen1 = footerScreen('1 task(s)');
      let currentScreen = screen1;
      const cronRecords = cronCreation(0, CRON, '0 10 * * *', 'daily report');
      const timerRecords = [
        { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nCheck pipeline later\n</USER_REQUEST>' },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Check pipeline' } }] },
        { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${TIMER}\nTask Description: Timer: 60s, Prompt: Check pipeline` },
        { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Timer set.' },
      ];
      const { h, transcriptPath } = sendModeHarness({ screen: screen1, records: cronRecords, bridgeActive: true });
      h.captureBackendScreen = () => currentScreen;
      h.captureAntigravityFooterScreen = () => currentScreen;
      h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
      h.codexBridgeQueue = new CodexBridgeQueue(Date.now);
      const cronBaseline = drainAntigravityTranscript(transcriptPath, 0, {}, { flushTrailingFinal: true });
      h.structuredBridgeDriverState = cronBaseline.state;
      h.antigravityBridgeState = () => h.structuredBridgeDriverState ?? {};
      h.codexBridgeQueue.mark('turn-a', 'Check pipeline later', Date.now());
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });

      appendFileSync(transcriptPath, `${timerRecords.map(record => JSON.stringify(record)).join('\n')}\n`);
      const launched = drainAntigravityTranscript(transcriptPath, cronBaseline.newOffset, cronBaseline.state, {});
      h.structuredBridgeDriverState = launched.state;
      h.codexBridgeQueue.ingest(launched.events);
      currentScreen = screen2;
      expect(h.hasLiveAntigravityPendingTasks(screen2)).toBe(false);

      appendFileSync(transcriptPath, `${[
        { step_index: 8, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${TIMER} priority=MESSAGE_PRIORITY_HIGH content=Check pipeline\n</SYSTEM_MESSAGE>` },
        { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Pipeline is healthy.' },
      ].map(record => JSON.stringify(record)).join('\n')}\n`);
      const woke = drainAntigravityTranscript(transcriptPath, launched.newOffset, launched.state, {});
      h.structuredBridgeDriverState = woke.state;
      h.codexBridgeQueue.ingest(woke.events);
      expect(woke.state.oneShotScheduleTaskIds).toBeUndefined();
      expect(woke.state.activeDaemonTaskIds).toEqual([CRON]);

      // The transcript retires the timer before the TUI repaints 2 -> 1. Keep the
      // conservative hold for that lag frame, but do not latch a permanent floor.
      expect(h.hasLiveAntigravityPendingTasks(screen2)).toBe(true);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor ?? 0).toBe(0);
      expect(h.antigravityFooterTurnBaseline?.pendingTrackedFooterDrains).toBe(1);

      // A human follow-up can start before the physical footer repaint. The
      // drain evidence belongs to the CLI generation, not to the replaced turn.
      h.activeTurnAuthority.clear();
      h.activeTurnAuthority.reserve({ turnId: 'turn-b' });
      h.codexBridgeQueue.mark('turn-b', 'Add another standing cron', Date.now());
      loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-b' });
      expect(h.antigravityFooterTurnBaseline).toMatchObject({ turnId: 'turn-b', pendingTrackedFooterDrains: 1 });
      currentScreen = screen1;
      expect(h.hasLiveAntigravityPendingTasks(screen1)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
      expect(h.hasLiveAntigravityPendingTasks(screen1)).toBe(false);

      const logs: string[] = [];
      const probeScope: Record<string, any> = {
        ...h,
        traexQuestionHoldsIdle: () => false,
        cliAdapter: { id: 'antigravity', busyPattern: /esc to cancel/i, readyPattern: /\? for shortcuts/i },
        deferBusyReady: vi.fn(),
        log: (msg: string) => logs.push(msg),
        scheduleBusyPatternIdleProbe: vi.fn(),
        programStatusHoldReasonForBusyProbe: () => undefined,
        idleDetector: undefined,
        lastSpawnEffectiveCliSessionId: CID,
        sessionId: 'sess-timer-cron-drain',
        cliProcessAliveProbe: () => true,
        reattachedTurnStillOpen: () => false,
        shouldHoldBusyProbeForScreen: () => false,
        markPromptReady: vi.fn(),
        clearBusyReadyDeferral: vi.fn(),
        busyReadyDeferral: { active: false },
        awaitingFirstPrompt: false,
        isPromptReady: false,
        backendScreenRevision: 1,
        stripAnsiScreenText: (s: string) => s,
      };
      const probeBusyPatternIdle = loadWorkerFunction<(source: string, be: unknown) => boolean>('probeBusyPatternIdle', probeScope);
      probeBusyPatternIdle('Antigravity queued-message', h.backend);
      expect(logs.some(line => line.includes('idle probe skipped: Antigravity background task(s)/subagent(s) pending'))).toBe(false);
      expect(probeScope.deferBusyReady).not.toHaveBeenCalled();

      // Once another legitimate cron arrives, no retired-timer floor may remain
      // to misclassify either live cron as ordinary work.
      const SECOND_CRON = `${CID}/task-7`;
      appendFileSync(transcriptPath, `${[
        { step_index: 10, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nAdd another standing cron\n</USER_REQUEST>' },
        { step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: 'Second periodic check' } }] },
        { step_index: 12, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${SECOND_CRON}\nTask Description: Cron: */30 * * * *, Prompt: Second periodic check` },
        { step_index: 13, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Second cron added.' },
      ].map(record => JSON.stringify(record)).join('\n')}\n`);
      const secondCron = drainAntigravityTranscript(transcriptPath, woke.newOffset, woke.state, { flushTrailingFinal: true });
      h.structuredBridgeDriverState = secondCron.state;
      h.codexBridgeQueue.ingest(secondCron.events);
      currentScreen = screen2;
      expect(secondCron.state.activeDaemonTaskIds).toEqual([CRON, SECOND_CRON]);
      expect(h.hasLiveAntigravityPendingTasks(screen2)).toBe(false);
      expect(h.antigravityFooterBackgroundTasks).toBe(0);
      expect(h.antigravityFooterTurnBaseline?.untrackedOrdinaryExcessFloor ?? 0).toBe(0);
    });

    it('accounts accurately on reattach for both (pre-existing one-shot + new cron) and (pre-existing cron + new one-shot)', () => {
      const TIMER_PRE = `${CID}/task-2`;
      const CRON_NEW = `${CID}/task-6`;
      const CRON_PRE = `${CID}/task-2`;
      const TIMER_NEW = `${CID}/task-6`;
      const screen1 = footerScreen('1 task(s)');
      const screen2 = footerScreen('2 task(s)');
      const screen3 = footerScreen('3 task(s)');

      // Direction A: pre-existing one-shot timer (footer=1 at turn start) + THIS turn
      // launches a new standing IsDaemon cron (footer rises 1 -> 2). Covers both
      // baselined reattach (verifying the new cron does NOT reduce preCap for the
      // pre-existing one-shot timer) and unbaselined reattach.
      {
        let currentScreen = screen1;
        const { h, transcriptPath } = sendModeHarness({
          screen: screen1,
          records: [],
          bridgeActive: true,
        });
        h.backend = { isReattach: false };
        h.captureBackendScreen = () => currentScreen;
        h.captureAntigravityFooterScreen = () => currentScreen;
        h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
        const turn1Records = [
          { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nSet 6m timer\n</USER_REQUEST>' },
          { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 360, Prompt: 'Check status' } }] },
          { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${TIMER_PRE}\nTask Description: Timer: 6m, Prompt: Check status` },
          { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Timer set.' },
        ];
        writeFileSync(transcriptPath, `${turn1Records.map(r => JSON.stringify(r)).join('\n')}\n`);
        const afterTurn1 = drainAntigravityTranscript(transcriptPath, 0, {}, { flushTrailingFinal: true });
        h.structuredBridgeDriverState = afterTurn1.state;
        h.antigravityBridgeState = () => h.structuredBridgeDriverState ?? {};
        h.codexBridgeQueue = new CodexBridgeQueue(Date.now);
        h.codexBridgeQueue.mark('turn-a', 'Add standing cron', Date.now());
        loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
        expect(h.antigravityFooterTurnBaseline).toMatchObject({ count: 1, preExistingDaemonCap: 1 });
        h.backend = { isReattach: true };

        const turn2Records = [
          { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nAdd standing cron\n</USER_REQUEST>' },
          { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: 'Periodic check' } }] },
          { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${CRON_NEW}\nTask Description: Cron: */30 * * * *, Prompt: Periodic check` },
          { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Standing cron added.' },
        ];
        appendFileSync(transcriptPath, `${turn2Records.map(r => JSON.stringify(r)).join('\n')}\n`);
        const afterTurn2 = drainAntigravityTranscript(transcriptPath, afterTurn1.newOffset, afterTurn1.state, {});
        h.structuredBridgeDriverState = afterTurn2.state;
        h.codexBridgeQueue.ingest(afterTurn2.events);
        currentScreen = screen2;

        // Baselined reattach: new cron must NOT subtract from preCap=1 for pre-existing TIMER_PRE.
        expect(h.hasLiveAntigravityPendingTasks(screen2)).toBe(false);
        expect(h.antigravityFooterBackgroundTasks).toBe(0);
        // Any 3rd slot (ordinary task) still blocks.
        currentScreen = screen3;
        expect(h.hasLiveAntigravityPendingTasks(screen3)).toBe(true);
        expect(h.antigravityFooterBackgroundTasks).toBe(1);

        // Unbaselined reattach (production isReattach with undefined baseline) also credits both.
        h.antigravityFooterTurnBaseline = undefined;
        currentScreen = screen2;
        expect(h.hasLiveAntigravityPendingTasks(screen2)).toBe(false);
        expect(h.antigravityFooterBackgroundTasks).toBe(0);
        currentScreen = screen3;
        expect(h.hasLiveAntigravityPendingTasks(screen3)).toBe(true);
        expect(h.antigravityFooterBackgroundTasks).toBe(1);
      }

      // Direction B: pre-existing standing IsDaemon cron (footer=1 at turn start) + THIS
      // turn launches a new one-shot timer (footer rises 1 -> 2). Both must be credited
      // under both baselined and unbaselined reattach, while any 3rd footer slot still blocks.
      {
        let currentScreen = screen1;
        const { h, transcriptPath } = sendModeHarness({
          screen: screen1,
          records: [],
          bridgeActive: true,
        });
        h.backend = { isReattach: false };
        h.captureBackendScreen = () => currentScreen;
        h.captureAntigravityFooterScreen = () => currentScreen;
        h.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h);
        const turn1Records = cronCreation(0, CRON_PRE, '0 10 * * *', 'daily report');
        writeFileSync(transcriptPath, `${turn1Records.map(r => JSON.stringify(r)).join('\n')}\n`);
        const afterTurn1 = drainAntigravityTranscript(transcriptPath, 0, {}, { flushTrailingFinal: true });
        h.structuredBridgeDriverState = afterTurn1.state;
        h.antigravityBridgeState = () => h.structuredBridgeDriverState ?? {};
        h.codexBridgeQueue = new CodexBridgeQueue(Date.now);
        h.codexBridgeQueue.mark('turn-a', 'Set 6m timer', Date.now());
        loadWorkerFunction('markActiveTurnStarted', h)({ turnId: 'turn-a' });
        expect(h.antigravityFooterTurnBaseline).toMatchObject({ count: 1, preExistingDaemonCap: 1 });
        h.backend = { isReattach: true };

        const turn2Records = [
          { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nSet 6m timer\n</USER_REQUEST>' },
          { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 360, Prompt: 'Check pipeline' } }] },
          { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${TIMER_NEW}\nTask Description: Timer: 6m, Prompt: Check pipeline` },
          { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Timer set.' },
        ];
        appendFileSync(transcriptPath, `${turn2Records.map(r => JSON.stringify(r)).join('\n')}\n`);
        const afterTurn2 = drainAntigravityTranscript(transcriptPath, afterTurn1.newOffset, afterTurn1.state, {});
        h.structuredBridgeDriverState = afterTurn2.state;
        h.codexBridgeQueue.ingest(afterTurn2.events);
        currentScreen = screen2;

        expect(h.hasLiveAntigravityPendingTasks(screen2)).toBe(false);
        expect(h.antigravityFooterBackgroundTasks).toBe(0);
        currentScreen = screen3;
        expect(h.hasLiveAntigravityPendingTasks(screen3)).toBe(true);
        expect(h.antigravityFooterBackgroundTasks).toBe(1);

        h.antigravityFooterTurnBaseline = undefined;
        currentScreen = screen2;
        expect(h.hasLiveAntigravityPendingTasks(screen2)).toBe(false);
        expect(h.antigravityFooterBackgroundTasks).toBe(0);
        currentScreen = screen3;
        expect(h.hasLiveAntigravityPendingTasks(screen3)).toBe(true);
        expect(h.antigravityFooterBackgroundTasks).toBe(1);
      }
    });
  });
});
