/**
 * Executes the worker's real pruneExpiredStructuredHeadsAndEmit and
 * notifyUncollectedStructuredTurns (see helpers/worker-function-harness.ts):
 * which expired pre-start heads get the "reply cannot be collected" notice in
 * the thread, and which are already covered by something else.
 */
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planBridgeTurnRecovery, readBridgeTurnJournal, selectRestorableBridgeTurns } from '../src/services/bridge-turn-journal.js';
import { checkpointCodexAdoptTurns, restoreCodexAdoptTurns } from '../src/services/codex-adopt-recovery.js';
import { baselineJsonlCursor } from '../src/services/jsonl-cursor.js';
import { shouldSynthesizeJournalInterruption } from '../src/services/restart-interruption.js';
import { createCursorAdapter } from '../src/adapters/cli/cursor.js';
import { CodexBridgeQueue, preStartAttributionLeaseRemainingMs, pruneExpiredPreStartHeadsAndEmit, selectStaleRestoredJournalTurns, STRUCTURED_SUBMIT_START_GRACE_MS, type CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { uncollectedTurnsNeedingNotice } from '../src/services/structured-uncollected-notice.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { InputDeliveryEvidenceTracker } from '../src/services/input-delivery-evidence.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { TurnExecutionClock } from '../src/services/turn-execution-clock.js';
import { DirectSubmitBindingTracker } from '../src/services/direct-submit-binding.js';

/** CLI readiness as the worker tracks it. Default: the CLI did come up. */
interface Readiness {
  lastInitConfig?: { adoptMode: boolean; cliUpgrade?: { from: string; to: string } };
  isPromptReady?: boolean;
  promptReadyEdges?: number;
  promptReadyEdgesAtFreshCliStart?: number;
  structuredRejectedReadyEvidenceGeneration?: number;
  startupBlocker?: unknown;
}

function harness(
  dropped: CodexPendingTurn[],
  readiness: Readiness = { isPromptReady: true },
  extra: Record<string, unknown> = {},
) {
  const scope: Record<string, any> = {
    codexBridgeQueue: { refreshUnstartedHeadAttributionLease: vi.fn(), peek: () => dropped },
    // No adapter evidence that the CLI still holds submitted input.
    cliAdapter: undefined,
    cliHeldInputProbe: undefined,
    cliHeldInputReleased: new WeakSet(),
    cliHeldInputWriteGenerations: new WeakMap(),
    CLI_HELD_INPUT_MAX_MS: 'held-input-cap',
    CLI_HELD_INPUT_PROBE_INTERVAL_MS: 750,
    CLI_HELD_INPUT_SETTLE_MS: 2_000,
    backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    captureBackendScreen: vi.fn(() => ''),
    bridgeSpecFor: () => undefined,
    structuredBridgeDriverState: undefined,
    isPromptReady: false,
    promptReadyEdges: 1,
    promptReadyEdgesAtFreshCliStart: -1,
    structuredRejectedReadyEvidenceGeneration: undefined,
    startupBlocker: null,
    lastInitConfig: { adoptMode: false },
    // Stand-in: that the blocker cap is used matters here, not its value.
    STARTUP_BLOCKER_HOLD_MAX_MS: 'startup-blocker-cap',
    // No CLI process had its fd table refused, no transcript bound yet.
    codexBridgeRolloutPath: undefined,
    cursorHcLaunch: undefined,
    structuredBridgeIs: (id: string) => id === 'traex',
    currentTraexObservedPid: () => 4242,
    currentCodexObservedPid: () => undefined,
    backend: { cliPid: 4241, getChildPid: () => 4240 },
    processOpenFilesDenial: vi.fn(() => undefined),
    setuidRootBwrap: vi.fn(() => undefined),
    ...readiness,
    emitReadyCodexTurns: vi.fn(),
    pruneExpiredPreStartHeadsAndEmit: (_queue: unknown, _emit: unknown, _now: unknown,
      onDropped: (turns: CodexPendingTurn[]) => void) => {
      onDropped(dropped);
      return dropped;
    },
    rpcTurnOwnerKey: (id: { turnId: string; dispatchAttempt?: number }) => `${id.turnId}|${id.dispatchAttempt ?? '-'}`,
    rpcLifecycleFailClosedOwners: new Map(),
    clearRpcLifecycleFailClosedOwner: vi.fn(),
    clearAwaitingRpcActivation: vi.fn(),
    sameRpcGeneration: vi.fn(),
    deferredFreshRpcTurn: undefined,
    codexRpcEngine: undefined,
    cliSpawnGeneration: 3,
    cliRestartInProgress: false,
    emitTurnTerminal: vi.fn(),
    retireStructuredTurnAttribution: vi.fn(),
    restartCliProcess: vi.fn(),
    redriveRejectedStructuredReady: vi.fn(),
    log: vi.fn(),
    send: vi.fn(),
    t: (key: string, vars?: Record<string, string>) => (vars
      ? [key, vars.cliName, vars.blocker, vars.to ? `${vars.from}→${vars.to}` : undefined,
        vars.pid ? `pid=${vars.pid}` : undefined, vars.code, vars.hint, vars.path].filter(Boolean).join('|')
      : key),
    cliName: () => 'Pi',
    uncollectedTurnsNeedingNotice,
    // The write of this turn threw; its own submit-failure notice is out.
    structuredTurnsWithSubmitNotice: new Set(['om_write_failed']),
    inputDeliveryEvidence: new InputDeliveryEvidenceTracker(),
    submitActivityEvidenceSince: vi.fn((_sinceMs: number, identity?: { turnId?: string }) =>
      identity?.turnId === 'om_sent_during_receipt' ? 'botmux-send' : undefined),
    // A deferred submit recheck is still deciding this one.
    submitFailureChains: {
      has: (key: { turnId?: string; cliGeneration: number }) => key.turnId === 'om_rechecking' && key.cliGeneration === 3,
    },
    ...extra,
  };
  scope.freshCliNeverReady = loadWorkerFunction('freshCliNeverReady', scope);
  scope.startupBlockerVisibleNow = loadWorkerFunction('startupBlockerVisibleNow', scope);
  scope.startupUpgradeHint = loadWorkerFunction('startupUpgradeHint', scope);
  scope.startupBlockerLabel = loadWorkerFunction('startupBlockerLabel', scope);
  scope.uncollectedTranscriptFdDenial = loadWorkerFunction('uncollectedTranscriptFdDenial', scope);
  scope.uncollectedStructuredTurnNotice = loadWorkerFunction('uncollectedStructuredTurnNotice', scope);
  scope.holdStructuredStartLeasesWhileCliStarting = loadWorkerFunction('holdStructuredStartLeasesWhileCliStarting', scope);
  scope.holdStructuredStartLeasesWhileCliHoldsInput = loadWorkerFunction('holdStructuredStartLeasesWhileCliHoldsInput', scope);
  scope.driverPendingInputTurn = loadWorkerFunction('driverPendingInputTurn', scope);
  scope.holdStructuredStartLeaseWhileDriverAwaitsInput = loadWorkerFunction('holdStructuredStartLeaseWhileDriverAwaitsInput', scope);
  scope.notifyUncollectedStructuredTurns = loadWorkerFunction('notifyUncollectedStructuredTurns', scope);
  const prune = loadWorkerFunction<(source: string) => boolean>('pruneExpiredStructuredHeadsAndEmit', scope);
  return { scope, prune };
}

describe('structured journal retirement with output handoff v2', () => {
  let dir: string;
  let now: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'structured-expiry-'));
    writeFileSync(join(dir, 'transcript.jsonl'), '');
    now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function attach(cliId = 'antigravity') {
    const adoptMode = cliId === 'codex';
    const base = join(dir, 'session.json');
    const journal = base + (adoptMode ? '.codex-adopt' : '.structured');
    const persisted = () => readBridgeTurnJournal(journal).map(entry => entry.turnId);
    const notices: Array<{ turnId: string; pending: string[] }> = [];
    const queue = new CodexBridgeQueue(() => now);
    const { scope, prune } = harness([], undefined, {
      codexBridgeQueue: queue, pruneExpiredPreStartHeadsAndEmit,
      lastInitConfig: { cliId, adoptMode, finalOutputHandoff: { version: 2 } },
      universalOutputHandoff: {}, structuredBridgeIs: (id: string) => id === cliId,
      bridgeTurnJournalFilePath: () => base, codexBridgeFallbackActive: () => true,
      structuredBridgeRecoveryCursorAtMark: () => undefined,
      checkpointCodexAdoptTurns, restoreCodexAdoptTurns, selectRestorableBridgeTurns,
      readBridgeTurnJournal, planBridgeTurnRecovery, baselineJsonlCursor, shouldSynthesizeJournalInterruption,
      selectStaleRestoredJournalTurns, codexBridgeIngest: vi.fn(),
      existsSync, statSync, fsWatch: vi.fn(), codexBridgeStartTimer: vi.fn(),
      nativeSessionForkPending: () => false, scanRestartInterruption: vi.fn(),
      antigravityRecoveryAttachPath: (path: string) => path, antigravityScheduledEntriesForAttach: () => [],
      reconcileAntigravityDaemonStateAfterAttach: vi.fn(),
      structuredBridgeIngestPath: () => ({ events: [], newOffset: 0, pendingTail: '' }),
      codexSubagentLimitTracker: { clear: vi.fn(), observe: vi.fn(), poll: vi.fn() },
      codexServiceTierTracker: { bind: vi.fn(), observe: vi.fn() }, OrcaBackend: class {},
      maybeEmitCodexAdoptPreamble: vi.fn(), maybeEmitCodexStructuredRateLimit: vi.fn(), publishActiveRuntime: vi.fn(),
      bridgeQueue: { dropPendingTurn: () => null },
      send: (message: { type: string; kind?: string; turnId: string }) => {
        if (message.type === 'user_notify' && message.kind === 'structured_turn_not_collected') {
          notices.push({ turnId: message.turnId, pending: persisted() });
        }
      },
    });
    scope.pruneExpiredStructuredHeadsAndEmit = prune;
    scope.emitReadyCodexTurns = loadWorkerFunction('emitReadyCodexTurns', scope);
    loadWorkerFunction('codexBridgeAttach', scope)(join(dir, 'transcript.jsonl'), adoptMode ? 'split-live' : 'baseline-existing');
    const mark = loadWorkerFunction('codexBridgeMarkPendingTurn', scope);
    return { queue, prune, scope, notices, persisted, mark: (id: string) => mark('question ' + id, id) };
  }

  it('persists each expiry before notifying and restores no expired marks on a fresh baseline', () => {
    const worker = attach();
    worker.mark('om_T1');
    worker.queue.confirmPendingTurn('om_T1', now);
    now += 1_000;
    worker.mark('om_T2');
    worker.queue.confirmPendingTurn('om_T2', now);
    expect(worker.persisted()).toEqual(['om_T1', 'om_T2']);
    now += STRUCTURED_SUBMIT_START_GRACE_MS;
    worker.prune('tick');
    expect(worker.persisted()).toEqual(['om_T2']);
    now += 1_000;
    worker.prune('tick');
    expect(worker.queue.peek()).toEqual([]);
    expect(worker.persisted()).toEqual([]);
    expect(worker.notices).toEqual([{ turnId: 'om_T1', pending: ['om_T2'] }, { turnId: 'om_T2', pending: [] }]);
    const restarted = attach();
    expect(restarted.queue.peek()).toEqual([]);
    expect(restarted.prune('restart')).toBe(false);
    expect(restarted.notices).toEqual([]);
  });

  it.each(['antigravity', 'codex'])('expires restored %s marks once, after reading the previous journal', cliId => {
    const worker = attach(cliId);
    worker.mark('om_prior');
    expect(worker.persisted()).toEqual(['om_prior']);
    now += 60_000;
    const restored = attach(cliId);
    restored.prune('first tick');
    expect(restored.notices).toEqual([{ turnId: 'om_prior', pending: [] }]);
    expect(restored.persisted()).toEqual([]);
    const restarted = attach(cliId);
    expect(restarted.queue.peek()).toEqual([]);
    expect(restarted.notices).toEqual([]);
  });

  it('removes a failed submit even without a successor to emit', () => {
    const worker = attach();
    worker.mark('om_failed');
    expect(worker.persisted()).toEqual(['om_failed']);
    loadWorkerFunction('dropFailedBridgeMark', worker.scope)('om_failed');
    expect(worker.persisted()).toEqual([]);
    expect(attach().queue.peek()).toEqual([]);
  });

  it('retires an interrupted Doubao turn while busy and preserves the queued successor', () => {
    const worker = attach('doubao');
    worker.scope.isPromptReady = false;
    worker.mark('om_stop');
    worker.mark('om_next');
    expect(worker.persisted()).toEqual(['om_stop', 'om_next']);
    expect(loadWorkerFunction('retireDoubaoBridgeTurnOnInterrupt', worker.scope)('om_stop')).toBe(true);
    expect(worker.persisted()).toEqual(['om_next']);
  });

  it('persists expiry even if successor replay is interrupted before the drain', () => {
    const worker = attach();
    worker.mark('om_old');
    now += 60_000;
    worker.mark('om_next');
    worker.scope.emitReadyCodexTurns = () => { throw new Error('replay interrupted'); };
    expect(() => worker.prune('tick')).toThrow('replay interrupted');
    expect(attach().queue.peek().map(turn => turn.turnId)).toEqual(['om_next']);
  });

  it('notifies an expired turn before a replayed successor handoff fails', () => {
    const worker = attach();
    worker.mark('om_old');
    worker.queue.confirmPendingTurn('om_old', now);
    now += 60_000;
    worker.mark('om_next');
    worker.queue.ingest([
      { uuid: 'u-next', kind: 'user', text: 'question om_next', timestampMs: now + 1 },
      { uuid: 'a-next', kind: 'assistant_final', text: 'next answer', timestampMs: now + 2 },
    ]);
    Object.assign(worker.scope, {
      structuredFallbackKind: () => 'final', recoverTraexQuotaTurn: () => false,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      zeroPromptTerminalSync: () => false, isExistingAppServerSharedBridge: () => false,
      readSendMarkers: () => [], armPostTerminalInputFence: vi.fn(),
      replyDeliveryMode: () => 'explicit', frozenImReplyTurn: () => false,
      bridgeTurnOutcome: () => 'completed', notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [], attributableBridgeReplyMarkers: () => [],
      usageLimitTracker: { currentTurn: () => 1, noteTurnCompleted: vi.fn() },
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      shouldSuppressStructuredFallback: () => false, bridgePostText: (text: string) => text,
      deliveredFinalFailureNoticeSuppressed: () => false,
    });
    worker.scope.send = (message: { type: string; kind?: string; turnId?: string }) => {
      if (message.type === 'final_output' && message.turnId === 'om_next') {
        throw new Error('successor handoff failed');
      }
      if (message.type === 'user_notify' && message.kind === 'structured_turn_not_collected') {
        worker.notices.push({ turnId: message.turnId!, pending: worker.persisted() });
      }
    };
    expect(() => worker.prune('tick')).toThrow('successor handoff failed');
    expect(worker.notices).toEqual([{ turnId: 'om_old', pending: ['om_next'] }]);
    expect(worker.persisted()).toEqual(['om_next']);
    expect(worker.prune('next tick')).toBe(false);
    expect(worker.notices).toEqual([{ turnId: 'om_old', pending: ['om_next'] }]);
  });

  it('replays a ready successor even when the expiry notice IPC fails', () => {
    const worker = attach();
    worker.mark('om_old');
    worker.queue.confirmPendingTurn('om_old', now);
    now += 60_000;
    worker.mark('om_next');
    worker.queue.ingest([
      { uuid: 'u-next', kind: 'user', text: 'question om_next', timestampMs: now + 1 },
      { uuid: 'a-next', kind: 'assistant_final', text: 'next answer', timestampMs: now + 2 },
    ]);
    Object.assign(worker.scope, {
      structuredFallbackKind: () => 'final', recoverTraexQuotaTurn: () => false,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      zeroPromptTerminalSync: () => false, isExistingAppServerSharedBridge: () => false,
      readSendMarkers: () => [], armPostTerminalInputFence: vi.fn(),
      replyDeliveryMode: () => 'explicit', frozenImReplyTurn: () => false,
      bridgeTurnOutcome: () => 'completed', notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [], attributableBridgeReplyMarkers: () => [],
      usageLimitTracker: { currentTurn: () => 1, noteTurnCompleted: vi.fn() },
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      shouldSuppressStructuredFallback: () => false, bridgePostText: (text: string) => text,
      deliveredFinalFailureNoticeSuppressed: () => false,
    });
    const finals: string[] = [];
    worker.scope.send = (message: { type: string; kind?: string; turnId?: string; content?: string }) => {
      if (message.type === 'user_notify' && message.kind === 'structured_turn_not_collected') {
        worker.notices.push({ turnId: message.turnId!, pending: worker.persisted() });
        throw new Error('expiry notice IPC failed');
      }
      if (message.type === 'final_output' && message.turnId === 'om_next') finals.push(message.content!);
    };
    expect(() => worker.prune('tick')).toThrow('expiry notice IPC failed');
    expect(finals).toEqual(['next answer']);
    expect(worker.queue.peek()).toEqual([]);
    expect(worker.persisted()).toEqual([]);
    expect(worker.prune('next tick')).toBe(false);
    expect(finals).toEqual(['next answer']);
  });

  it('retries a failed terminal without losing its journal until IPC succeeds', () => {
    const worker = attach();
    worker.mark('om_terminal');
    Object.assign(worker.scope, {
      sessionId: 'sid', currentBotmuxTurnId: 'om_terminal', currentBotmuxDispatchAttempt: undefined,
      kimiActivityObserver: undefined, thinkingTurn: undefined,
      traexQuotaPending: undefined, traexModelAccessSwitchNotice: undefined,
      submitFailureChains: new Map(), cliSpawnGeneration: 3,
      cancelSubmitFailureChainForTerminal: vi.fn(),
      emittedTurnTerminals: new TurnTerminalDeduper(),
      lastTurnFailureSurfacedAtMs: undefined, traexAutoModelController: undefined,
      turnExecutionClock: { settle: () => undefined, forget: vi.fn() },
      queuedTypeAheadTurns: [], backgroundTaskTracker: { backgroundWait: () => 0 },
      captureTurnFailureDiagnostics: false, turnFailedWithoutOutput: () => false,
      directSubmitBindingTracker: { takeForTerminal: () => undefined },
      releaseActiveTurnAuthority: () => true,
      scheduleConsumedQueuedTurnAdvance: vi.fn(), retireTerminatedQueuedTurn: vi.fn(),
      terminalReleasesDurableTurn: () => false, remoteRunnerRecoveredTurnInFlight: false,
      sandboxRelayCapability: null, completeManagedTurnOriginRevocation: vi.fn(),
      flushPending: vi.fn(), queueMicrotask: (fn: () => void) => fn(),
    });
    worker.scope.send = vi.fn((message: { type: string }) => {
      if (message.type === 'turn_terminal') throw new Error('terminal IPC failed');
    });
    const emit = loadWorkerFunction('emitTurnTerminal', worker.scope);
    expect(() => emit('om_terminal', 'failed', 'ipc_failure')).toThrow('terminal IPC failed');
    expect(worker.persisted()).toEqual(['om_terminal']);
    expect(worker.queue.peek().map(turn => turn.turnId)).toEqual(['om_terminal']);
    expect(worker.scope.emittedTurnTerminals.statusOf('sid', 'om_terminal', undefined)).toBeUndefined();

    worker.scope.send = vi.fn();
    emit('om_terminal', 'failed', 'ipc_failure');
    expect(worker.scope.send).toHaveBeenCalledOnce();
    expect(worker.persisted()).toEqual([]);
    expect(worker.queue.peek()).toEqual([]);
  });

  it('restores a drained terminal and retries the identical wire payload', () => {
    const worker = attach();
    worker.mark('om_terminal');
    worker.queue.ingest([
      { uuid: 'u-terminal', kind: 'user', text: 'question om_terminal', timestampMs: now - 1 },
      { uuid: 'a-terminal', kind: 'assistant_final', text: '', timestampMs: now,
        terminalStatus: 'failed', terminalErrorCode: 'provider_failed', terminalErrorSummary: 'provider failed' },
    ]);
    const turnExecutionClock = new TurnExecutionClock();
    turnExecutionClock.start('om_terminal', undefined, now - 2_500);
    const directSubmitBindingTracker = new DirectSubmitBindingTracker();
    directSubmitBindingTracker.noteSubmission('submit-1', now - 3_000);
    directSubmitBindingTracker.bindLocalTurn('om_terminal', now - 2_500, true);
    const emittedTurnTerminals = new TurnTerminalDeduper();
    Object.assign(worker.scope, {
      sessionId: 'sid', currentBotmuxTurnId: 'om_terminal', currentBotmuxDispatchAttempt: undefined,
      kimiActivityObserver: undefined, thinkingTurn: undefined,
      traexQuotaPending: undefined, traexModelAccessSwitchNotice: undefined,
      submitFailureChains: new Map(), cliSpawnGeneration: 3,
      cancelSubmitFailureChainForTerminal: vi.fn(), emittedTurnTerminals,
      lastTurnFailureSurfacedAtMs: undefined, traexAutoModelController: undefined,
      turnExecutionClock, directSubmitBindingTracker,
      queuedTypeAheadTurns: [], backgroundTaskTracker: { backgroundWait: () => 0 },
      captureTurnFailureDiagnostics: false, turnFailedWithoutOutput: () => false,
      releaseActiveTurnAuthority: () => true,
      scheduleConsumedQueuedTurnAdvance: vi.fn(), retireTerminatedQueuedTurn: vi.fn(),
      terminalReleasesDurableTurn: () => false, remoteRunnerRecoveredTurnInFlight: false,
      sandboxRelayCapability: null, completeManagedTurnOriginRevocation: vi.fn(),
      flushPending: vi.fn(), queueMicrotask: (fn: () => void) => fn(),
      structuredFallbackKind: () => 'none', recoverTraexQuotaTurn: () => false,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      zeroPromptTerminalSync: () => false, isExistingAppServerSharedBridge: () => false,
      readSendMarkers: () => [], armPostTerminalInputFence: vi.fn(),
      replyDeliveryMode: () => 'explicit', frozenImReplyTurn: () => false,
      bridgeTurnOutcome: () => 'failed', notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [], attributableBridgeReplyMarkers: () => [],
      usageLimitTracker: { currentTurn: () => 1, noteTurnCompleted: vi.fn() },
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      shouldSuppressStructuredFallback: () => false, bridgePostText: (text: string) => text,
      deliveredFinalFailureNoticeSuppressed: () => false,
    });
    const terminals: Array<Record<string, unknown>> = [];
    worker.scope.emitTurnTerminal = loadWorkerFunction('emitTurnTerminal', worker.scope);
    worker.scope.send = vi.fn((message: Record<string, unknown>) => {
      if (message.type !== 'turn_terminal') return;
      terminals.push(structuredClone(message));
      if (terminals.length === 1) throw new Error('drained terminal IPC failed');
    });
    const emit = worker.scope.emitReadyCodexTurns as () => void;
    expect(emit).toThrow('drained terminal IPC failed');
    expect(worker.queue.peek().map(turn => turn.turnId)).toEqual(['om_terminal']);
    expect(worker.persisted()).toEqual(['om_terminal']);
    expect(emittedTurnTerminals.statusOf('sid', 'om_terminal', undefined)).toBeUndefined();
    expect(terminals[0]).toMatchObject({ directSubmitId: 'submit-1', durationMs: 2_500 });

    const restarted = attach();
    expect(restarted.queue.peek().map(turn => turn.turnId)).toEqual(['om_terminal']);

    now += 5_000;
    emit();
    expect(terminals).toHaveLength(2);
    expect(terminals[1]).toEqual(terminals[0]);
    expect(worker.queue.peek()).toEqual([]);
    expect(worker.persisted()).toEqual([]);
  });

  it('checkpoints an empty drain after a queue-only removal', () => {
    const worker = attach();
    worker.mark('om_removed');
    expect(worker.persisted()).toEqual(['om_removed']);
    worker.queue.dropPendingTurn('om_removed');
    worker.scope.emitReadyCodexTurns();
    expect(worker.persisted()).toEqual([]);
  });
});

describe('worker: live submit write versus pre-start expiry', () => {
  it('keeps the exact write alive through its quarantine handoff, then expires normally after release', () => {
    let now = 1_000;
    const queue = new CodexBridgeQueue(() => now);
    queue.mark('om_parked', 'check version', now, 4);
    queue.beginSubmitVerification('om_parked', now, 4);
    const h = harness([], undefined, {
      codexBridgeQueue: queue,
      pruneExpiredPreStartHeadsAndEmit,
      cliSubmissionInFlight: {
        generation: 3,
        structuredTurnId: 'om_parked',
        item: { turnId: 'om_parked', dispatchAttempt: 4 },
      },
    });

    // The adapter is still inside writeInput after every pre-start lease ended.
    now += 31_000;
    expect(h.prune('slow writeInput')).toBe(false);
    expect(queue.hasPendingTurn('om_parked', 4)).toBe(true);

    // The write returned unconfirmed: quarantine, not the in-flight write, now
    // owns the mark while a human may submit its parked draft much later.
    queue.setInputDeliveryQuarantined('om_parked', true, 4);
    h.scope.cliSubmissionInFlight = null;
    now += 120_000;
    expect(h.prune('parked manual draft')).toBe(false);
    expect(queue.hasPendingTurn('om_parked', 4)).toBe(true);

    queue.setInputDeliveryQuarantined('om_parked', false, 4);
    expect(h.prune('quarantine released')).toBe(true);
    expect(queue.hasPendingTurn('om_parked', 4)).toBe(false);
  });

  it.each(['generation', 'attempt', 'turn'] as const)('does not retain an expired head after its %s changes', changed => {
    let now = 1_000;
    const queue = new CodexBridgeQueue(() => now);
    queue.mark('om_parked', 'check version', now, 4);
    queue.beginSubmitVerification('om_parked', now, 4);
    const turnId = changed === 'turn' ? 'om_other' : 'om_parked';
    const h = harness([], undefined, {
      codexBridgeQueue: queue,
      pruneExpiredPreStartHeadsAndEmit,
      cliSubmissionInFlight: {
        generation: changed === 'generation' ? 2 : 3,
        structuredTurnId: turnId,
        item: { turnId, dispatchAttempt: changed === 'attempt' ? 5 : 4 },
      },
    });
    now += 31_000;
    expect(h.prune(`stale ${changed}`)).toBe(true);
    expect(queue.hasPendingTurn('om_parked', 4)).toBe(false);
  });
});

describe('worker: expired structured heads', () => {
  it('directs the user to recovery when the current Cursor hc transcript cannot be attributed', () => {
    const { scope, prune } = harness([{ turnId: 'om_followup', started: false }]);
    scope.cursorHcLaunch = { phase: 'retired', backend: scope.backend, generation: scope.cliSpawnGeneration };
    expect(prune('structured bridge tick')).toBe(true);
    expect(scope.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'user_notify', turnId: 'om_followup', message: 'worker.cursor_hc_transcript_unproven',
    }));
  });

  it('export recovery queues an ambiguous uncollected terminal before retiring the display, and uses the shared emitter for replies', () => {
    const queue = new CodexBridgeQueue();
    const scope = {
      checkpointStructuredBridgeRecovery: vi.fn(),
      emitReadyCodexTurns: vi.fn(() => queue.drainEmittable()),
      redriveRejectedStructuredReady: vi.fn(),
      send: vi.fn(), t: () => 'uncollected reply',
    };
    const settle = loadWorkerFunction<(turn: CodexPendingTurn, answer?: string) => void>('settleDoubaoExportTurn', scope);
    const first: CodexPendingTurn = { turnId: 'om_missing', started: true };
    queue.restoreDrained([first]);
    settle(first);
    expect(scope.checkpointStructuredBridgeRecovery).toHaveBeenCalledOnce();
    expect(scope.emitReadyCodexTurns.mock.results[0]!.value).toEqual([
      expect.objectContaining({ turnId: 'om_missing', finalText: '', terminalStatus: 'ambiguous', terminalErrorCode: 'doubao_reply_not_collected' }),
    ]);
    expect(queue.hasPendingTurn('om_missing')).toBe(false);
    expect(scope.redriveRejectedStructuredReady).toHaveBeenCalledOnce();
    expect(scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_display_retired', turnId: 'om_missing' }));
    const second: CodexPendingTurn = { turnId: 'om_answer', started: true };
    queue.restoreDrained([second]);
    settle(second, 'RECOVERED');
    expect(scope.emitReadyCodexTurns.mock.results[1]!.value).toEqual([
      expect.objectContaining({ turnId: 'om_answer', finalText: 'RECOVERED' }),
    ]);
    expect(scope.send).toHaveBeenCalledOnce();
  });

  it('tells the thread about an ordinary Lark turn only', () => {
    const { scope, prune } = harness([
      { turnId: 'om_ordinary', started: false },
      { turnId: 'om_durable', dispatchAttempt: 1, started: false },
      { turnId: 'codex-local-1', isLocal: true, started: false },
      { turnId: 'om_write_failed', started: false },
      { turnId: 'om_rechecking', started: false },
      { turnId: 'om_sent_during_receipt', started: false },
    ]);
    scope.inputDeliveryEvidence.start({ turnId: 'om_sent_during_receipt', cliGeneration: 3 }, 100);

    expect(prune('structured bridge tick')).toBe(true);

    const notices = scope.send.mock.calls.map(([msg]: [any]) => msg);
    expect(notices.filter(msg => msg.type === 'turn_display_retired').map(msg => msg.turnId)).toEqual([
      'om_write_failed', 'om_rechecking', 'om_sent_during_receipt',
    ]);
    expect(notices.filter(msg => msg.type === 'user_notify')).toEqual([{
      type: 'user_notify',
      message: 'worker.structured_turn_not_collected|Pi',
      kind: 'structured_turn_not_collected',
      turnId: 'om_ordinary',
    }]);
    // The durable attempt is settled by its own terminal instead.
    expect(scope.emitTurnTerminal.mock.calls).toEqual([
      ['om_durable', 'ambiguous', 'structured_start_timeout', 1],
    ]);
    expect(scope.retireStructuredTurnAttribution).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ turnId: 'om_ordinary' }),
    ]));
    // A consumed write-failure entry does not suppress a later, fresh mark.
    expect(scope.structuredTurnsWithSubmitNotice.has('om_write_failed')).toBe(false);
    expect(scope.submitActivityEvidenceSince).toHaveBeenCalledWith(100,
      expect.objectContaining({ turnId: 'om_sent_during_receipt' }));
  });

  it('says "not started" only behind a recognized startup blocker', () => {
    const neverReady = { isPromptReady: false, promptReadyEdges: 0, promptReadyEdgesAtFreshCliStart: 0 };
    const blocked = harness([{ turnId: 'om_ordinary', started: false }], {
      ...neverReady,
      startupBlocker: { generation: 3, blocker: { kind: 'folder_trust', rule: 'grok-folder-trust' }, visible: true },
    });
    blocked.prune('structured bridge tick');
    expect(blocked.scope.send.mock.calls.filter(([msg]: [any]) => msg.type === 'user_notify').map(([msg]: [any]) => msg.message)).toEqual([
      'worker.structured_turn_not_started_blocked|Pi|worker.startup_blocker_label.folder_trust',
    ]);
    // The lease was held (bounded) before anything could expire.
    expect(blocked.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease)
      .toHaveBeenCalledWith(expect.any(Number), 'startup-blocker-cap');
  });

  it('keeps the normal lease and wording without positive blocker evidence, adding a recent upgrade on a first turn', () => {
    // Pi draws its composer before consuming the argv prompt: "never ready" by
    // edge count alone is no proof the CLI is stuck.
    const firstTurn = harness([{ turnId: 'om_ordinary', started: false }], {
      isPromptReady: false, promptReadyEdges: 0, promptReadyEdgesAtFreshCliStart: 0,
      lastInitConfig: { adoptMode: false, cliUpgrade: { from: '1.0.62', to: '1.0.67' } },
    });
    firstTurn.prune('structured bridge tick');
    expect(firstTurn.scope.send.mock.calls.filter(([msg]: [any]) => msg.type === 'user_notify').map(([msg]: [any]) => msg.message)).toEqual([
      'worker.structured_turn_not_collected|Piworker.startup_upgrade_hint|Pi|1.0.62→1.0.67',
    ]);
    expect(firstTurn.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease).not.toHaveBeenCalled();

    // A blocker seen earlier but answered since: the CLI showed a prompt, the
    // turn really is missing — no hold, transcript wording, no upgrade claim.
    const later = harness([{ turnId: 'om_ordinary', started: false }], {
      isPromptReady: false, promptReadyEdges: 2, promptReadyEdgesAtFreshCliStart: 0,
      startupBlocker: { generation: 3, blocker: { kind: 'folder_trust', rule: 'grok-folder-trust' }, visible: false },
      lastInitConfig: { adoptMode: false, cliUpgrade: { from: '1.0.62', to: '1.0.67' } },
    });
    later.prune('structured bridge tick');
    expect(later.scope.send.mock.calls.filter(([msg]: [any]) => msg.type === 'user_notify').map(([msg]: [any]) => msg.message)).toEqual(['worker.structured_turn_not_collected|Pi']);
    expect(later.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease).not.toHaveBeenCalled();
  });

  describe('while the CLI visibly holds input it already took (Doubao send queue)', () => {
    const heldScreen = '◈ Running tool… (40s • esc to interrupt)\n❯  Ask Doubao to do anything\n1 queued · second task · Ctrl+Q manage';
    const adapter = {
      screenHoldsSubmittedInput: (screen: string) => screen.includes('queued'),
      screenShowsNoPendingInput: (screen: string) => screen.includes('Ask Doubao') && !screen.includes('queued'),
    };

    it('keeps the unstarted heads\' lease alive, bounded, before anything can expire', () => {
      const held = harness([{ turnId: 'om_ordinary', started: false }], undefined, {
        cliAdapter: adapter, captureBackendScreen: vi.fn(() => heldScreen),
      });
      held.prune('structured bridge tick');
      expect(held.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease)
        .toHaveBeenCalledWith(expect.any(Number), 'held-input-cap', expect.any(Function));
      // One viewport read serves the burst of prunes an ingest produces.
      held.prune('structured ingest');
      expect(held.scope.captureBackendScreen).toHaveBeenCalledTimes(1);
      expect(held.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease).toHaveBeenCalledTimes(2);
    });

    it('stops covering a head the CLI was seen free of after its write settled', () => {
      const now = Date.now();
      const dead: CodexPendingTurn = { turnId: 'om_removed', started: false, writeSettledAtMs: now - 10_000 };
      const fresh: CodexPendingTurn = { turnId: 'om_just_written', started: false, writeSettledAtMs: now - 500 };
      // A panel covers the composer: nothing is proven either way.
      let screen = 'Queued messages · remove';
      const h = harness([dead, fresh], undefined, { cliAdapter: adapter, captureBackendScreen: vi.fn(() => screen) });
      h.prune('structured bridge tick');
      screen = heldScreen;
      h.scope.cliHeldInputProbe.atMs -= 1_000;
      h.prune('structured bridge tick');
      const before = h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease.mock.calls[0][2] as (t: CodexPendingTurn) => boolean;
      expect(before(dead)).toBe(true);
      h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease.mockClear();
      // Doubao idle with nothing queued: neither head is refreshed.
      screen = '❯  Ask Doubao to do anything';
      h.scope.cliHeldInputProbe.atMs -= 1_000;
      h.prune('structured bridge tick');
      expect(h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease).not.toHaveBeenCalled();
      // A successor keeps Doubao busy: only a head written too recently to
      // have been drawn as taken is still covered.
      screen = heldScreen;
      h.scope.cliHeldInputProbe.atMs -= 1_000;
      h.prune('structured bridge tick');
      const eligible = h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease.mock.calls[0][2] as (t: CodexPendingTurn) => boolean;
      expect(eligible(dead)).toBe(false);
      expect(eligible(fresh)).toBe(true);
    });

    it('lets the normal lease run once the evidence is gone, in adopt mode, or on a non-authoritative screen', () => {
      for (const extra of [
        { captureBackendScreen: vi.fn(() => '❯  Ask Doubao to do anything') },
        { captureBackendScreen: vi.fn(() => heldScreen), lastInitConfig: { adoptMode: true } },
        { captureBackendScreen: vi.fn(() => heldScreen), backendScreenEvidenceIsAuthoritativeForMutation: () => false },
      ]) {
        const h = harness([{ turnId: 'om_ordinary', started: false }], undefined, { cliAdapter: adapter, ...extra });
        h.prune('structured bridge tick');
        expect(h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease).not.toHaveBeenCalled();
      }
      // Nothing unstarted: the screen is not even read.
      const idle = harness([], undefined, { cliAdapter: adapter, captureBackendScreen: vi.fn(() => heldScreen) });
      idle.prune('structured bridge tick');
      expect(idle.scope.captureBackendScreen).not.toHaveBeenCalled();
    });

    it('holds queued Cursor follow-ups while Cursor is running or displaying its follow-ups panel, even if isPromptReady is true', () => {
      const cursorAdapter = createCursorAdapter('/bin/cursor-agent');
      const now = Date.now();
      const f1: CodexPendingTurn = { turnId: 'om_f1', started: false, writeSettledAtMs: now - 60_000 };
      const f2: CodexPendingTurn = { turnId: 'om_f2', started: false, writeSettledAtMs: now - 30_000 };
      let screen = [
        ' ┌─ follow-ups ────┐',
        ' │ ○ Second follow-up │',
        ' │ enter steer · ↑ select/edit · esc cancel │',
        ' └──────────────────┘',
        '  → Add a follow-up                                      ctrl+c to stop',
      ].join('\n');
      const h = harness([f1, f2], { isPromptReady: true }, {
        cliAdapter: cursorAdapter,
        captureBackendScreen: vi.fn(() => screen),
      });

      h.prune('structured bridge tick');
      expect(h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease)
        .toHaveBeenCalledWith(expect.any(Number), 'held-input-cap', expect.any(Function));
      const eligibleWhileBusy = h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease.mock.calls[0][2] as (t: CodexPendingTurn) => boolean;
      expect([eligibleWhileBusy(f1), eligibleWhileBusy(f2)]).toEqual([true, true]);

      // Once Cursor settles to an empty idle composer, the hold ends cleanly.
      h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease.mockClear();
      screen = '  → Add a follow-up\n  Gemini 4 Carbon High · 12.9%';
      h.scope.cliHeldInputProbe.atMs -= 1_000;
      h.prune('structured bridge tick');
      expect(h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease).not.toHaveBeenCalled();
    });

    it('keeps Cursor follow-ups attributable after a transient empty composer redraw', () => {
      const cursorAdapter = createCursorAdapter('/bin/cursor-agent');
      const turn: CodexPendingTurn = {
        turnId: 'om_follow_up', started: false, writeSettledAtMs: Date.now() - 3_500,
      };
      let screen = '> Add a follow-up';
      const h = harness([turn], undefined, {
        cliAdapter: cursorAdapter,
        captureBackendScreen: () => screen,
      });
      h.prune('structured bridge tick');
      expect(h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease).not.toHaveBeenCalled();

      screen = '┌─ follow-ups ────┐\n│ Queued message │\n└────────────────┘\n> Add a follow-up';
      h.scope.cliHeldInputProbe.atMs -= 1_000;
      h.prune('structured bridge tick');
      const eligible = h.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease.mock.calls[0][2];
      expect(eligible(turn)).toBe(true);
    });

    it('resets the Cursor free-composer anchor per write so a leftover freeSinceMs cannot release a new turn on its first transient sample', () => {
      // R2 阻断 P1（review 6155376240）：freeSinceMs 只按 CLI generation 清理，
      // 上一轮留下的空闲起点会被同一 generation 的下一轮写入继承，使「空输入框
      // 连续稳定 2s」在新轮第一次瞬时空采样时即被旧时间戳满足，新 turn 被永久
      // 加入 cliHeldInputReleased，之后 follow-ups 面板也无法恢复租约续期。
      let now = 1_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const cursorAdapter = createCursorAdapter('/bin/cursor-agent');
        const queue = new CodexBridgeQueue(() => now);
        // 旧轮次：写入已 settle，1s/4s 两次空输入框采样留下 freeSinceMs=1000；
        // 其 user record 在 4s 之后才到达并保持 started。
        queue.mark('old-turn', 'old first prompt', 1_000);
        const oldTurn = queue.peek().find(t => t.turnId === 'old-turn')!;
        oldTurn.writeSettledAtMs = 1_000;

        let screen = '> Add a follow-up';
        const h = harness([], undefined, {
          codexBridgeQueue: queue,
          cliAdapter: cursorAdapter,
          captureBackendScreen: () => screen,
          lastInitConfig: { adoptMode: false, cliId: 'cursor' },
          effectiveBackendType: 'hc',
          activeTurnAuthority: { identity: () => ({ turnId: 'new-turn', dispatchAttempt: undefined }) },
          queuedTypeAheadTurns: [],
          preStartAttributionLeaseRemainingMs,
          CLI_HELD_INPUT_MAX_MS: 30 * 60_000,
          deferBusyReady: vi.fn(),
          idleDetector: { reset: vi.fn() },
          scheduleBusyPatternIdleProbe: vi.fn(),
          traexQuestionHoldsIdle: () => false,
        });
        const hold = h.scope.holdStructuredStartLeasesWhileCliHoldsInput as () => void;
        const grace = loadWorkerFunction<() => number | undefined>('cursorPreStartGraceRemainingMs', h.scope);
        const released = () => h.scope.cliHeldInputReleased as WeakSet<CodexPendingTurn>;

        hold(); // now=1000，旧轮第一次空输入框采样
        now = 4_000;
        hold(); // 连续空闲，锚点保持 1000
        expect(h.scope.cliHeldInputProbe.freeSinceMs).toBe(1_000);

        // 旧轮 user record 到达，旧轮开始执行（仍在运行）。
        queue.ingest([{ kind: 'user', uuid: 'old-user-row', timestampMs: 4_500, text: 'old first prompt' }]);
        expect(oldTurn.started).toBe(true);

        // 6s 写入追问，7s settle 并进入已确认归属租约。
        queue.mark('new-turn', 'new follow-up prompt', 6_000);
        const newTurn = queue.peek().find(t => t.turnId === 'new-turn')!;
        newTurn.writeSettledAtMs = 7_000;
        newTurn.submitConfirmedAtMs = 7_000;

        // 10s：新一轮第一次瞬时空输入框采样。修复前会继承 freeSinceMs=1000，
        // 两道 2s 条件同时满足，新轮被永久加入 released。
        now = 10_000;
        screen = '> Add a follow-up';
        hold();
        expect(released().has(newTurn)).toBe(false);

        // 11s：follow-ups 面板出现（CLI 实际持有追问）；held 证据必须经
        // 资格谓词继续为新轮续期，而不是被 released 永久排除。
        now = 11_000;
        screen = '┌─ follow-ups ────┐\n│ Queued message │\n└────────────────┘\n> Add a follow-up';
        hold();
        expect(released().has(newTurn)).toBe(false);
        expect(newTurn.submitConfirmedAtMs).toBe(11_000);

        // 27.001s：predecessor 仍在运行；追问租约从 11s 续期后仍有剩余，
        // cursor 就绪闸门不得返回 undefined（修复前租约停在 7000，已过期）。
        now = 27_001;
        expect(grace()).toBe(STRUCTURED_SUBMIT_START_GRACE_MS - (27_001 - 11_000));
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('rescues a sole unstarted Cursor turn when beforeSubmitPrompt hooks keep the composer empty >2s before busy starts', () => {
      let now = 1_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const cursorAdapter = createCursorAdapter('/bin/cursor-agent');
        const queue = new CodexBridgeQueue(() => now);

        let screen = '  → Add a follow-up\n  Gemini 4 Neon High · 12.9%';
        const h = harness([], undefined, {
          codexBridgeQueue: queue,
          codexBridgeFallbackActive: () => true,
          structuredBridgeIs: (id: string) => id === 'cursor',
          structuredBridgeRecoveryCursorAtMark: () => undefined,
          checkpointCodexAdoptRecovery: vi.fn(),
          checkpointStructuredBridgeRecovery: vi.fn(),
          cliAdapter: cursorAdapter,
          captureBackendScreen: () => screen,
          lastInitConfig: { adoptMode: false, cliId: 'cursor' },
          effectiveBackendType: 'hc',
          activeTurnAuthority: { identity: () => ({ turnId: 'opening', dispatchAttempt: undefined }) },
          queuedTypeAheadTurns: [],
          preStartAttributionLeaseRemainingMs,
          CLI_HELD_INPUT_MAX_MS: 30 * 60_000,
          webTerminalInputGeneration: 0,
          rawInputWriteGeneration: 0,
          cliInterruptGeneration: 0,
        });
        const markPending = loadWorkerFunction<(
          messageText: string,
          preferredTurnId?: string,
          dispatchAttempt?: number,
          markTimeMs?: number,
        ) => string | undefined>('codexBridgeMarkPendingTurn', h.scope);
        const hold = h.scope.holdStructuredStartLeasesWhileCliHoldsInput as () => void;
        const grace = loadWorkerFunction<() => number | undefined>('cursorPreStartGraceRemainingMs', h.scope);
        const released = () => h.scope.cliHeldInputReleased as WeakSet<CodexPendingTurn>;

        // Argv-baked cold-resume opening turn marked & settled at spawn time (t=1s).
        markPending('cold resume prompt', 'opening', undefined, 1_000);
        const opening = queue.peek()[0]!;
        opening.writeSettledAtMs = 1_000;
        opening.submitConfirmedAtMs = 1_000;

        // t=5s: Cursor finishes first paint and runs beforeSubmitPrompt hooks
        // with an empty composer (no `ctrl+c to stop` yet).
        now = 5_000;
        hold();
        expect(released().has(opening)).toBe(false);

        // t=7s: 2s into hook execution; free settle gate adds the turn to
        // cliHeldInputReleased so a truly dropped turn would still expire in 20s.
        now = 7_000;
        hold();
        expect(released().has(opening)).toBe(true);

        // t=8s: still running hooks (consecutive free sample preserves rescue candidate).
        now = 8_000;
        hold();
        expect(released().has(opening)).toBe(true);

        // t=9s: hooks finish and Cursor starts the model request (`ctrl+c to stop`).
        // With no successor, Web Terminal / raw input, or interrupt since mark,
        // the sole unstarted turn is rescued and its lease is refreshed immediately.
        now = 9_000;
        screen = '  → Add a follow-up                                      ctrl+c to stop';
        hold();
        expect(released().has(opening)).toBe(false);
        expect(opening.submitConfirmedAtMs).toBe(9_000);

        // t=28s: model thinks >20s before first transcript checkpoint; the lease
        // keeps renewing while busy instead of expiring at 27s.
        now = 28_000;
        hold();
        expect(opening.submitConfirmedAtMs).toBe(28_000);
        expect(grace()).toBe(STRUCTURED_SUBMIT_START_GRACE_MS);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('keeps a free-released Cursor turn released if a successor, external input, interrupt, missing baseline, or second free->held cycle occurs', () => {
      const cases = [
        'successor',
        'web-input-before-release',
        'raw-input-before-release',
        'interrupt-before-release',
        'web-input-after-release',
        'raw-input-after-release',
        'interrupt-after-release',
        'no-write-baseline',
        'second-cycle',
        'stays-free',
      ] as const;
      for (const mode of cases) {
        let now = 1_000;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          const cursorAdapter = createCursorAdapter('/bin/cursor-agent');
          const queue = new CodexBridgeQueue(() => now);

          let screen = '  → Add a follow-up';
          const h = harness([], undefined, {
            codexBridgeQueue: queue,
            codexBridgeFallbackActive: () => true,
            structuredBridgeIs: (id: string) => id === 'cursor',
            structuredBridgeRecoveryCursorAtMark: () => undefined,
            checkpointCodexAdoptRecovery: vi.fn(),
            checkpointStructuredBridgeRecovery: vi.fn(),
            cliAdapter: cursorAdapter,
            captureBackendScreen: () => screen,
            lastInitConfig: { adoptMode: false, cliId: 'cursor' },
            effectiveBackendType: 'hc',
            activeTurnAuthority: { identity: () => ({ turnId: 't1', dispatchAttempt: undefined }) },
            queuedTypeAheadTurns: [],
            preStartAttributionLeaseRemainingMs,
            CLI_HELD_INPUT_MAX_MS: 30 * 60_000,
            webTerminalInputGeneration: 0,
            rawInputWriteGeneration: 0,
            cliInterruptGeneration: 0,
          });
          const markPending = loadWorkerFunction<(
            messageText: string,
            preferredTurnId?: string,
            dispatchAttempt?: number,
            markTimeMs?: number,
          ) => string | undefined>('codexBridgeMarkPendingTurn', h.scope);
          const hold = h.scope.holdStructuredStartLeasesWhileCliHoldsInput as () => void;
          const grace = loadWorkerFunction<() => number | undefined>('cursorPreStartGraceRemainingMs', h.scope);
          const released = () => h.scope.cliHeldInputReleased as WeakSet<CodexPendingTurn>;

          if (mode === 'no-write-baseline') {
            queue.mark('t1', 'first prompt', 1_000);
          } else {
            markPending('first prompt', 't1', undefined, 1_000);
          }
          const t1 = queue.peek()[0]!;
          t1.writeSettledAtMs = 1_000;
          t1.submitConfirmedAtMs = 1_000;

          now = 5_000;
          hold();
          if (mode === 'web-input-before-release') h.scope.webTerminalInputGeneration += 1;
          if (mode === 'raw-input-before-release') h.scope.rawInputWriteGeneration += 1;
          if (mode === 'interrupt-before-release') h.scope.cliInterruptGeneration += 1;

          now = 7_000;
          hold();
          expect(released().has(t1)).toBe(true);

          if (mode === 'stays-free') {
            // Before the 20s lease expires, grace is genuinely active.
            expect(grace()).toBe(STRUCTURED_SUBMIT_START_GRACE_MS - (7_000 - 1_000));
            // After 20s without held evidence, grace lapses and prune drops t1.
            now = 22_000;
            hold();
            expect(released().has(t1)).toBe(true);
            expect(t1.submitConfirmedAtMs).toBe(1_000);
            expect(grace()).toBeUndefined();
            expect(queue.pruneExpiredPreStartHeads(now).map(t => t.turnId)).toEqual(['t1']);
            expect(queue.peek()).toHaveLength(0);
            continue;
          }

          if (mode === 'successor') {
            markPending('second prompt', 't2', undefined, 7_500);
            const t2 = queue.peek()[1]!;
            t2.writeSettledAtMs = 7_500;
            t2.submitConfirmedAtMs = 7_500;
            now = 8_500;
            screen = '  → Add a follow-up                                      ctrl+c to stop';
            hold();
            expect(released().has(t1)).toBe(true);
            expect(t1.submitConfirmedAtMs).toBe(1_000);
            expect(t2.submitConfirmedAtMs).toBe(8_500);
            continue;
          }

          if (mode === 'web-input-after-release') h.scope.webTerminalInputGeneration += 1;
          if (mode === 'raw-input-after-release') h.scope.rawInputWriteGeneration += 1;
          if (mode === 'interrupt-after-release') h.scope.cliInterruptGeneration += 1;

          if (mode === 'second-cycle') {
            // First rescue succeeds once.
            now = 8_500;
            screen = '  → Add a follow-up                                      ctrl+c to stop';
            hold();
            expect(released().has(t1)).toBe(false);
            expect(t1.submitConfirmedAtMs).toBe(8_500);

            // Turn returns to empty composer for >=2s -> released permanently.
            screen = '  → Add a follow-up';
            now = 10_000;
            hold();
            now = 12_000;
            hold();
            expect(released().has(t1)).toBe(true);

            // A second held transition must NOT rescue t1 again.
            screen = '  → Add a follow-up                                      ctrl+c to stop';
            now = 13_500;
            hold();
            expect(released().has(t1)).toBe(true);
            expect(t1.submitConfirmedAtMs).toBe(8_500);
            continue;
          }

          now = 8_500;
          screen = '  → Add a follow-up                                      ctrl+c to stop';
          hold();
          expect(released().has(t1)).toBe(true);
          expect(t1.submitConfirmedAtMs).toBe(1_000);
        } finally {
          nowSpy.mockRestore();
        }
      }
    });

    it('does not carry a Cursor rescue candidate into a held sample once a successor is queued without a settled write', () => {
      let now = 1_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const cursorAdapter = createCursorAdapter('/bin/cursor-agent');
        const queue = new CodexBridgeQueue(() => now);

        let screen = '  → Add a follow-up';
        const h = harness([], undefined, {
          codexBridgeQueue: queue,
          codexBridgeFallbackActive: () => true,
          structuredBridgeIs: (id: string) => id === 'cursor',
          structuredBridgeRecoveryCursorAtMark: () => undefined,
          checkpointCodexAdoptRecovery: vi.fn(),
          checkpointStructuredBridgeRecovery: vi.fn(),
          cliAdapter: cursorAdapter,
          captureBackendScreen: () => screen,
          lastInitConfig: { adoptMode: false, cliId: 'cursor' },
          effectiveBackendType: 'hc',
          activeTurnAuthority: { identity: () => ({ turnId: 'opening', dispatchAttempt: undefined }) },
          queuedTypeAheadTurns: [],
          preStartAttributionLeaseRemainingMs,
          CLI_HELD_INPUT_MAX_MS: 30 * 60_000,
          webTerminalInputGeneration: 0,
          rawInputWriteGeneration: 0,
          cliInterruptGeneration: 0,
        });
        const markPending = loadWorkerFunction<(
          messageText: string,
          preferredTurnId?: string,
          dispatchAttempt?: number,
          markTimeMs?: number,
        ) => string | undefined>('codexBridgeMarkPendingTurn', h.scope);
        const hold = h.scope.holdStructuredStartLeasesWhileCliHoldsInput as () => void;
        const released = () => h.scope.cliHeldInputReleased as WeakSet<CodexPendingTurn>;
        const probe = () => h.scope.cliHeldInputProbe as
          | { cursorFreeReleasedSoleTurn?: unknown }
          | undefined;

        markPending('cold resume prompt', 'opening', undefined, 1_000);
        const opening = queue.peek()[0]!;
        opening.writeSettledAtMs = 1_000;
        opening.submitConfirmedAtMs = 1_000;

        now = 5_000;
        hold();
        now = 7_000;
        hold();
        expect(released().has(opening)).toBe(true);
        expect(probe()?.cursorFreeReleasedSoleTurn).toBeDefined();

        // A successor is admitted before its PTY write settles, so no newer
        // writeSettledAtMs moves the episode anchor and the episode boundary
        // alone would not drop the candidate. The sole-turn identity check at
        // the held transition must still refuse the rescue.
        queue.mark('successor', 'second prompt', 7_500);
        now = 8_000;
        screen = '  → Add a follow-up                                      ctrl+c to stop';
        hold();
        expect(released().has(opening)).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('clears the armed Cursor rescue candidate when a later receipt expires the released turn', () => {
      let now = 1_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const cursorAdapter = createCursorAdapter('/bin/cursor-agent');
        const queue = new CodexBridgeQueue(() => now);
        const pruneAfterExpire = vi.fn();

        let screen = '  → Add a follow-up';
        const h = harness([], undefined, {
          codexBridgeQueue: queue,
          codexBridgeFallbackActive: () => true,
          structuredBridgeIs: (id: string) => id === 'cursor',
          structuredBridgeRecoveryCursorAtMark: () => undefined,
          checkpointCodexAdoptRecovery: vi.fn(),
          checkpointStructuredBridgeRecovery: vi.fn(),
          cliAdapter: cursorAdapter,
          captureBackendScreen: () => screen,
          lastInitConfig: { adoptMode: false, cliId: 'cursor' },
          effectiveBackendType: 'hc',
          activeTurnAuthority: { identity: () => ({ turnId: 'opening', dispatchAttempt: undefined }) },
          queuedTypeAheadTurns: [],
          preStartAttributionLeaseRemainingMs,
          CLI_HELD_INPUT_MAX_MS: 30 * 60_000,
          webTerminalInputGeneration: 0,
          rawInputWriteGeneration: 0,
          cliInterruptGeneration: 0,
          pruneExpiredStructuredHeadsAndEmit: pruneAfterExpire,
        });
        const markPending = loadWorkerFunction<(
          messageText: string,
          preferredTurnId?: string,
          dispatchAttempt?: number,
          markTimeMs?: number,
        ) => string | undefined>('codexBridgeMarkPendingTurn', h.scope);
        const hold = h.scope.holdStructuredStartLeasesWhileCliHoldsInput as () => void;
        const expire = loadWorkerFunction<(turnId: string, dispatchAttempt?: number) => void>(
          'expireHeldInputBeforeReceivedTurn', h.scope,
        );
        const probe = () => h.scope.cliHeldInputProbe as
          | { cursorFreeReleasedSoleTurn?: unknown }
          | undefined;

        markPending('cold resume prompt', 'opening', undefined, 1_000);
        const opening = queue.peek()[0]!;
        opening.writeSettledAtMs = 1_000;
        opening.submitConfirmedAtMs = 1_000;

        now = 5_000;
        hold();
        now = 7_000;
        hold();
        expect(probe()?.cursorFreeReleasedSoleTurn).toBeDefined();

        // The later turn's receipt expires the earlier released head; the probe
        // must drop the candidate so a later busy sample cannot rescue a turn
        // the queue already retired.
        queue.mark('successor', 'second prompt', 7_500);
        now = 8_000;
        expire('successor');
        expect(probe()?.cursorFreeReleasedSoleTurn).toBeUndefined();
        expect(pruneAfterExpire).toHaveBeenCalledWith('later input received');
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it('keeps only the next pending head while the transcript driver waits at its request row', () => {
    const next: CodexPendingTurn = { turnId: 'om_next', started: false };
    const later: CodexPendingTurn = { turnId: 'om_later', started: false };
    const spec = { awaitsPendingInput: (state: unknown) => (state as { parked?: boolean })?.parked === true };
    const waiting = harness([next, later], undefined, { bridgeSpecFor: () => spec, structuredBridgeDriverState: { parked: true } });
    waiting.prune('structured bridge tick');
    const [, cap, eligible] = waiting.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease.mock.calls[0];
    expect(cap).toBe('held-input-cap');
    expect([next, later].map(turn => eligible(turn))).toEqual([true, false]);
    for (const extra of [
      { bridgeSpecFor: () => spec, structuredBridgeDriverState: { parked: false } },
      { bridgeSpecFor: () => spec, structuredBridgeDriverState: { parked: true }, lastInitConfig: { adoptMode: true } },
    ]) {
      const idle = harness([next, later], undefined, extra);
      idle.prune('structured bridge tick');
      expect(idle.scope.codexBridgeQueue.refreshUnstartedHeadAttributionLease).not.toHaveBeenCalled();
    }
  });

  it('does not expire the driver-parked head when a later submit receipt arrives', () => {
    const q = new CodexBridgeQueue(() => 1_000);
    q.mark('om_A', 'A request', 1_000);
    q.mark('om_B', 'B request', 1_000);
    q.confirmPendingTurn('om_B', 1_000);
    const h = harness([], undefined, {
      codexBridgeQueue: q,
      cliAdapter: { screenHoldsSubmittedInput: () => true },
      bridgeSpecFor: () => ({ awaitsPendingInput: (state: unknown) => state === 'parked-A' }),
      structuredBridgeDriverState: 'parked-A',
      pruneExpiredStructuredHeadsAndEmit: vi.fn(),
    });
    const expire = loadWorkerFunction('expireHeldInputBeforeReceivedTurn', h.scope);
    expire('om_B');
    expect(q.hasPendingTurn('om_A')).toBe(true);
    expect(q.peek()[0]?.unconfirmedAttributionStartedAtMs).toBe(1_000);
    expect(q.hasPendingTurn('om_B')).toBe(true);
  });

  it('does not guess a parked owner from queue order for legacy driver state', () => {
    const q = new CodexBridgeQueue(() => 1_000);
    for (const turnId of ['om_A', 'om_B', 'om_C']) {
      q.mark(turnId, `${turnId} request`, 1_000);
      q.confirmPendingTurn(turnId, 1_000);
    }
    const h = harness([], undefined, {
      codexBridgeQueue: q,
      cliAdapter: { screenHoldsSubmittedInput: () => true },
      bridgeSpecFor: () => ({ awaitsPendingInput: () => true }),
      structuredBridgeDriverState: { parkedUserRow: { offset: 10, sinceMs: 1_000 } },
      pruneExpiredStructuredHeadsAndEmit: vi.fn(),
    });
    const expire = loadWorkerFunction('expireHeldInputBeforeReceivedTurn', h.scope);
    expire('om_C');
    expect(q.peek().map(turn => [turn.turnId, turn.submitConfirmedAtMs])).toEqual([
      ['om_A', 1_000], ['om_B', 1_000], ['om_C', 1_000],
    ]);
    expect(h.scope.pruneExpiredStructuredHeadsAndEmit).not.toHaveBeenCalled();
  });

  it('expires a dead predecessor rather than protecting it for a successor\'s parked row', () => {
    const q = new CodexBridgeQueue(() => 1_000);
    q.mark('om_deleted_A', 'A request', 1_000);
    q.mark('om_B', 'B request', 1_000);
    q.confirmPendingTurn('om_B', 1_000);
    const h = harness([], undefined, {
      codexBridgeQueue: q,
      cliAdapter: { screenHoldsSubmittedInput: () => true },
      bridgeSpecFor: () => ({
        awaitsPendingInput: (state: unknown) => state === 'parked-B',
        pendingInputOwner: (state: unknown) => state === 'parked-B' ? { turnId: 'om_B' } : undefined,
      }),
      structuredBridgeDriverState: 'parked-B',
      pruneExpiredStructuredHeadsAndEmit: vi.fn(),
    });
    const expire = loadWorkerFunction('expireHeldInputBeforeReceivedTurn', h.scope);
    expire('om_B');
    expect(q.peek()[0]).toMatchObject({ turnId: 'om_deleted_A', unconfirmedAttributionStartedAtMs: Number.NEGATIVE_INFINITY });
    expect(q.peek()[1]).toMatchObject({ turnId: 'om_B', submitConfirmedAtMs: 1_000 });
  });

  describe('when procfs refused the CLI process its open files', () => {
    const refusedFor = (pid: number) => vi.fn((asked: number) => (asked === pid
      ? { code: 'EACCES', stage: 'readlink', atMs: 1 }
      : undefined));
    const notices = (scope: Record<string, any>) => scope.send.mock.calls
      .filter(([msg]: [any]) => msg.type === 'user_notify').map(([msg]: [any]) => msg.message);

    it('says permission was denied, naming the process and a setuid bwrap behind it', () => {
      const { scope, prune } = harness([{ turnId: 'om_ordinary', started: false }], {
        isPromptReady: true,
        processOpenFilesDenial: refusedFor(4242),
        setuidRootBwrap: () => '/usr/bin/bwrap',
      } as Readiness);
      prune('structured bridge tick');
      expect(notices(scope)).toEqual([
        'worker.structured_turn_not_collected_fd_denied|Pi|pid=4242|EACCES|worker.fd_denied_setuid_bwrap_hint|/usr/bin/bwrap',
      ]);
    });

    it('still says permission denied without a setuid bwrap, just without that cause', () => {
      const { scope, prune } = harness([{ turnId: 'om_ordinary', started: false }], {
        isPromptReady: true,
        processOpenFilesDenial: refusedFor(4241),
      } as Readiness);
      prune('structured bridge tick');
      expect(notices(scope)).toEqual(['worker.structured_turn_not_collected_fd_denied|Pi|pid=4241|EACCES']);
    });

    it('keeps the transcript wording once a transcript was located anyway', () => {
      const { scope, prune } = harness([{ turnId: 'om_ordinary', started: false }], {
        isPromptReady: true,
        processOpenFilesDenial: refusedFor(4242),
        setuidRootBwrap: () => '/usr/bin/bwrap',
        codexBridgeRolloutPath: '/home/u/.trae/cli/sessions/2026/11/20/rollout-x.jsonl',
      } as Readiness);
      prune('structured bridge tick');
      expect(notices(scope)).toEqual(['worker.structured_turn_not_collected|Pi']);
    });
  });

  it('stays quiet when nothing expired', () => {
    const { scope, prune } = harness([]);
    expect(prune('structured bridge tick')).toBe(false);
    expect(scope.send).not.toHaveBeenCalled();
  });
});
