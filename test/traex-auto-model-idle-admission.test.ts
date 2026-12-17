import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { TraexRetiredOwnerIdleGate } from '../src/core/traex-retired-owner-idle.js';
import { TraexNativeContinuationTracker } from '../src/core/traex-native-continuation.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { ProgramStatusFramingStream } from '../src/utils/program-status-parser.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { TraexAutoModelController, traexAutoModelPreflightEnabled } from '../src/services/traex-auto-model.js';
import { traexCapacityQueueVisible, traexModelProgressVisible, traexQueuedTypeAheadVisible } from '../src/adapters/cli/traex.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { beginRuntimeWriteCycle } from '../src/utils/runtime-screen-status.js';
import { finalizeRawCommandDelivery } from '../src/core/raw-command-writer.js';
import { programStatusBlockHoldsTypeAhead } from '../src/core/program-status-gate.js';
import { pendingInputAllowsTypeAhead } from '../src/utils/pending-input-queue.js';
import { sendTuiKeySequence, submitTuiTextInput } from '../src/utils/tui-input-delivery.js';

afterEach(() => { vi.useRealTimers(); });

function idleAdmissionHarness() {
  const h = workerSubmitHarness();
  const { scope } = h;
  const controller = new TraexAutoModelController({
    enabled: true, trigger: 'capacity', models: ['core', 'backup'],
    reselectPerTurn: false, preflightLoadCheck: false, queueTimeoutMs: 5_000,
  });
  controller.beginTurn('previous');
  scope.pendingMessages.splice(0, scope.pendingMessages.length, { content: 'follow-up', turnId: 'next' });
  Object.assign(scope, {
    backend: { captureViewportAsync: vi.fn(async () => '❯ Use /skills to list available skills') },
    traexAutoModelRuntimeEligible: () => true,
    traexAutoModelController: controller, traexAutoModelSwitching: false,
    traexRetiredOwnerIdleGate: new TraexRetiredOwnerIdleGate(),
    traexAutoModelTurnReplayForbidden: false, traexAutoModelPreflightPending: false,
    traexAutoModelPreflightEnabled, activeTurnAuthority: new ActiveTurnAuthority(),
    currentBotmuxTurnId: 'previous', backendScreenRevision: 0, observedPaneGridRevision: 0,
    renderer: null, backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    commandLineWritesPending: 0, injectionFlushing: false,
    currentPostTerminalInputFence: () => null, retryTraexAutoModelAdmission: vi.fn(),
    traexCapacityQueueVisible, traexModelProgressVisible, traexQueuedTypeAheadVisible,
    traexAutoModelInputHold: () => false,
    promptReadinessRevision: 0, webTerminalInputGeneration: 0,
    beginRuntimeWriteCycle, backgroundTaskTracker: { noteMainTurn: vi.fn() },
    publishActiveRuntime: vi.fn(), markTurnRetired: vi.fn(),
    acknowledgeTurnInputCommitted: vi.fn(),
    maybeQueuePostSubmitNativeSessionTitle: vi.fn(),
  });
  scope.resetTraexAutoModelBeforePendingTurn = loadWorkerFunction('resetTraexAutoModelBeforePendingTurn', scope);
  scope.admitTraexAutoModelPendingInput = loadWorkerFunction('admitTraexAutoModelPendingInput', scope);
  scope.deferNativeCodexInputCommit = loadWorkerFunction('deferNativeCodexInputCommit', scope);
  scope.deferTurnInputCommitUntilSubmission = loadWorkerFunction('deferTurnInputCommitUntilSubmission', scope);
  scope.idleDetector.reset = vi.fn();
  scope.revokePromptReadiness = loadWorkerFunction('revokePromptReadiness', scope);
  scope.beginCliWriteCycle = loadWorkerFunction('beginCliWriteCycle', scope);
  scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: true }));
  return h;
}

describe('idle auto-model input after a transient admission refusal', () => {
  it.each(['root first', 'child first'] as const)('releases after aggregate OSC completion with %s', async order => {
    vi.useFakeTimers();
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.traexAutoModelController.markInputSubmitted('previous');
    scope.retiredTurnIds.add('previous');
    scope.traexRetiredOwnerIdleGate.retire('previous', scope.cliSpawnGeneration);
    scope.currentBotmuxTurnId = undefined;
    scope.pendingMessages[0].noReplay = true;
    scope.retryTraexAutoModelAdmission = loadWorkerFunction('retryTraexAutoModelAdmission', scope);
    const flushes: Promise<void>[] = [];
    scope.flushPending = () => {
      const pending = h.flush();
      flushes.push(pending);
      return pending;
    };
    const idle = new IdleDetector({ id: 'traex', programStatusFollowsInputCycle: true } as any);
    try {
      Object.assign(scope, {
        idleDetector: idle, programStatusStream: new ProgramStatusFramingStream(),
        isPiSubmitReadyEvent: () => false, noteAntigravityWorkingOwner: () => {},
        holdStructuredStartLeasesWhileProgramStatusBusy: () => {},
        traexQuestionBlockReported: () => false,
        traexNativeContinuation: new TraexNativeContinuationTracker(),
        scheduleStaleProgramStatusCheck: () => {},
      });
      const ingest = loadWorkerFunction('onPtyData', scope);
      const status = (state: string, child = false) => ingest('\x1b]7501;state=' + state
        + ':app=traecli' + (child ? ':id=child' : '') + '\x07');
      idle.reset({ inputCycle: true });
      status('working');
      status('working', true);
      idle.onIdle(() => queueMicrotask(() => { scope.isPromptReady = true; void scope.flushPending(); }));
      scope.isPromptReady = false;
      status('done', order === 'child first');
      expect(idle.programStatusHeldBusy()).toBe(true);
      expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
      if (order === 'root first') status('working', true);
      status('done', order === 'root first');
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all(flushes);
      await vi.advanceTimersByTimeAsync(200);
      await Promise.all(flushes);
      expect(scope.cliAdapter.writeInput, JSON.stringify({
        ready: scope.isPromptReady, idle: idle.isIdleNow(), busy: idle.programStatusHeldBusy(),
        proof: scope.traexRetiredOwnerIdleGate.canRelease('previous', scope.cliSpawnGeneration),
        nativeContinuation: scope.traexNativeContinuation.isActive(idle.programStatusHeldWorking()),
        pending: scope.pendingMessages.length, owner: scope.traexAutoModelController.currentTurnId(),
        captureCalls: scope.backend.captureViewportAsync.mock.calls.length,
        flushing: scope.isFlushing, retry: !!scope.traexAutoModelAdmissionRetry,
        logs: scope.log?.mock?.calls?.slice(-8),
      })).toHaveBeenCalledOnce();
      expect(scope.pendingMessages).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    } finally {
      idle.dispose();
    }
  });

  it('releases the retired model owner for an independent at-most-once input at idle', () => {
    const { scope } = idleAdmissionHarness();
    const controller = scope.traexAutoModelController;
    controller.markInputSubmitted('previous');
    scope.retiredTurnIds.add('previous');
    scope.traexRetiredOwnerIdleGate.retire('previous', scope.cliSpawnGeneration);
    scope.currentBotmuxTurnId = undefined;
    scope.pendingMessages[0].noReplay = true;
    scope.idleDetector.programStatusHeldBusy = () => true;
    expect(scope.resetTraexAutoModelBeforePendingTurn()).toBe(true);
    expect(controller.awaitingModelActivity()).toBe(true);

    scope.idleDetector.programStatusHeldBusy = () => false;
    scope.traexRetiredOwnerIdleGate.noteCompleted(scope.cliSpawnGeneration);
    expect(scope.resetTraexAutoModelBeforePendingTurn()).toBe(false);
    expect(controller.awaitingModelActivity()).toBe(false);
    expect(scope.pendingMessages[0]).toMatchObject({ turnId: 'next', noReplay: true });
  });

  it.each([
    ['the controller owner was not retired', { retired: false }],
    ['capture identity still owns the turn', { currentTurn: 'previous' }],
    ['an active turn authority remains', { authority: true }],
    ['a type-ahead successor is queued', { queuedTypeAhead: true }],
    ['a native continuation is active', { continuation: true }],
  ])('keeps the controller owner when %s', (_label: string, guard: {
    retired?: boolean; currentTurn?: string; authority?: boolean;
    queuedTypeAhead?: boolean; continuation?: boolean;
  }) => {
    const { scope } = idleAdmissionHarness();
    const controller = scope.traexAutoModelController;
    controller.markInputSubmitted('previous');
    scope.retiredTurnIds.add('previous');
    scope.traexRetiredOwnerIdleGate.retire('previous', scope.cliSpawnGeneration);
    scope.traexRetiredOwnerIdleGate.noteCompleted(scope.cliSpawnGeneration);
    scope.currentBotmuxTurnId = undefined;
    scope.pendingMessages[0].noReplay = true;
    scope.idleDetector.programStatusHeldBusy = () => false;
    if (guard.retired === false) scope.retiredTurnIds.delete('previous');
    if (guard.currentTurn) scope.currentBotmuxTurnId = guard.currentTurn;
    if (guard.authority) scope.activeTurnAuthority.reserve({ turnId: 'previous' });
    if (guard.queuedTypeAhead) scope.queuedTypeAheadTurns = [{ turnId: 'ta-successor' }];
    if (guard.continuation) scope.traexNativeContinuationActive = () => true;

    expect(scope.resetTraexAutoModelBeforePendingTurn()).toBe(guard.retired !== false);
    // Releasing the latch would let the next write bypass the activity gate and
    // be admitted as an independent turn into a still-owned native session.
    expect(controller.currentTurnId()).toBe('previous');
    expect(controller.awaitingModelActivity()).toBe(true);
  });

  it('does not use a replayed ready edge without native completion after retirement', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.traexAutoModelController.markInputSubmitted('previous');
    scope.currentBotmuxTurnId = undefined;
    scope.retiredTurnIds.add('previous');
    scope.traexRetiredOwnerIdleGate.retire('previous', scope.cliSpawnGeneration);
    scope.pendingMessages[0].noReplay = true;
    await h.flush();
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
    expect(scope.traexAutoModelController.awaitingModelActivity()).toBe(true);
  });

  it('uses native completion observed before retirement without requiring another event', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.traexAutoModelController.markInputSubmitted('previous');
    scope.currentBotmuxTurnId = undefined;
    scope.retiredTurnIds.add('previous');
    scope.traexRetiredOwnerIdleGate.noteCompleted(scope.cliSpawnGeneration);
    scope.traexRetiredOwnerIdleGate.retire('previous', scope.cliSpawnGeneration);
    scope.pendingMessages[0].noReplay = true;

    await h.flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.pendingMessages).toEqual([]);
    await h.flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
  });

  it('retains proof for a flush-entry probe but invalidates it for a concrete write cycle', () => {
    const { scope } = idleAdmissionHarness();
    const gate = scope.traexRetiredOwnerIdleGate;
    gate.noteCompleted(scope.cliSpawnGeneration);
    scope.beginCliWriteCycle({ preserveTraexRetiredOwnerCompletion: true });
    gate.retire('previous', scope.cliSpawnGeneration);
    expect(gate.canRelease('previous', scope.cliSpawnGeneration)).toBe(true);

    scope.beginCliWriteCycle();
    expect(gate.canRelease('previous', scope.cliSpawnGeneration)).toBe(false);
  });

  it.each([undefined, 1])('releases the retired Auto owner after a manual command terminal (attempt %s)', async attempt => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.traexAutoModelController.markInputSubmitted('previous');
    scope.retiredTurnIds.add('previous');
    scope.traexRetiredOwnerIdleGate.retire('previous', scope.cliSpawnGeneration);
    scope.currentBotmuxTurnId = 'manual-command';
    scope.currentBotmuxDispatchAttempt = attempt;
    scope.pendingMessages[0].noReplay = true;
    const terminals = new TurnTerminalDeduper();
    scope.emittedTurnTerminals = terminals;
    scope.turnTerminalEmitted = loadWorkerFunction('turnTerminalEmitted', scope);
    scope.traexRetiredOwnerIdleGate.noteCompleted(scope.cliSpawnGeneration);
    await h.flush();
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    terminals.claim(scope.sessionId, 'manual-command', attempt, 'completed');
    scope.traexRetiredOwnerIdleGate.noteCompleted(scope.cliSpawnGeneration);
    await h.flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.pendingMessages).toEqual([]);
    await h.flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
  });

  it('retries a late manual terminal without requiring a new CLI idle edge', async () => {
    vi.useFakeTimers();
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.traexAutoModelController.markInputSubmitted('previous');
    scope.retiredTurnIds.add('previous');
    scope.traexRetiredOwnerIdleGate.retire('previous', scope.cliSpawnGeneration);
    scope.traexRetiredOwnerIdleGate.noteCompleted(scope.cliSpawnGeneration);
    scope.currentBotmuxTurnId = 'manual-command';
    scope.currentBotmuxDispatchAttempt = 2;
    scope.pendingMessages[0].noReplay = true;
    scope.retryTraexAutoModelAdmission = loadWorkerFunction('retryTraexAutoModelAdmission', scope);
    const terminals = new TurnTerminalDeduper();
    scope.emittedTurnTerminals = terminals;
    scope.turnTerminalEmitted = loadWorkerFunction('turnTerminalEmitted', scope);
    terminals.claim(scope.sessionId, 'manual-command', 1, 'completed');
    await h.flush();
    await vi.advanceTimersByTimeAsync(400);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    terminals.claim(scope.sessionId, 'manual-command', 2, 'completed');
    terminals.release(scope.sessionId, 'manual-command', 2, 'completed');
    await vi.advanceTimersByTimeAsync(400);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    terminals.claim(scope.sessionId, 'manual-command', 2, 'completed');
    await vi.advanceTimersByTimeAsync(400);
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.pendingMessages).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
  });

  it('uses the real timeout and retry timer to recover without another idle event', async () => {
    vi.useFakeTimers();
    const h = idleAdmissionHarness();
    h.scope.flushPending = h.flush;
    h.scope.retryTraexAutoModelAdmission = loadWorkerFunction('retryTraexAutoModelAdmission', h.scope);
    h.scope.backend.captureViewportAsync.mockImplementationOnce(() => new Promise(() => {}));
    const first = h.flush();
    await vi.advanceTimersByTimeAsync(1_200);
    await first;
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(h.scope.pendingMessages).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
  });

  it.each(['viewport race', 'empty capture'] as const)('retries %s on a static composer and submits exactly once', async refusal => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    const item = scope.pendingMessages[0];
    scope.backend.captureViewportAsync.mockImplementationOnce(async () => {
      if (refusal === 'viewport race') scope.backendScreenRevision++;
      return refusal === 'empty capture' ? '' : '❯ Use /skills to list available skills';
    });
    await h.flush();
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toEqual([item]);
    expect(scope.retryTraexAutoModelAdmission).toHaveBeenCalledOnce();
    // No new CLI idle event or manual readiness assignment between attempts.
    await h.flush();
    expect(scope.backend.captureViewportAsync).toHaveBeenCalledTimes(2);
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.pendingMessages).toEqual([]);
    await h.flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.emitTurnTerminal).not.toHaveBeenCalled();
  });

  it.each(['backend replacement', 'generation change', 'restart'] as const)('does not restore stale readiness across %s', async change => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.backend.captureViewportAsync.mockImplementationOnce(async () => {
      if (change === 'backend replacement') scope.backend = {};
      else if (change === 'generation change') scope.cliSpawnGeneration++;
      else scope.cliRestartInProgress = true;
      return '❯ Use /skills to list available skills';
    });
    await h.flush();
    expect(scope.isPromptReady).toBe(false);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
  });

  it('keeps capacity-queued input outside the CLI until a later capture proves the composer', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.backend.captureViewportAsync.mockResolvedValue('◆ Queued for capacity (2s • esc to interrupt)');
    await h.flush();
    await h.flush();
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
    scope.backend.captureViewportAsync.mockResolvedValue('❯ Use /skills to list available skills');
    await h.flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.pendingMessages).toEqual([]);
  });

  it('does not invent prompt readiness for a busy type-ahead input', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.isPromptReady = false;
    scope.activeTurnAuthority.reserve({ turnId: 'previous' });
    scope.activeTurnAuthority.markStarted({ turnId: 'previous' });
    scope.backend.captureViewportAsync.mockResolvedValue('');
    await h.flush();
    expect(scope.isPromptReady).toBe(false);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
  });

  it.each(['manual', 'previous'])('does not send a queued rename after a real raw command for %s supersedes capture', async rawTurnId => {
    vi.useFakeTimers();
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.flushPending = h.flush;
    scope.retryTraexAutoModelAdmission = loadWorkerFunction('retryTraexAutoModelAdmission', scope);
    let release!: (screen: string) => void;
    scope.backend.captureViewportAsync.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    Object.assign(scope, {
      openingInputBoxSettled: true, finalizeRawCommandDelivery,
      sendRawCommandLineWithRecoveryFence: vi.fn(async (_backend, _text, beforeWrite) => { beforeWrite?.(); }),
      setCaptureIdentity: (turnId: string) => { scope.currentBotmuxTurnId = turnId; },
      stampMojoTurnMark: vi.fn(), claudeSwitchKindForCommand: () => null,
      claudeBtwQuestion: () => null, traexQuestionBridgeActive: () => false,
      armSessionRenameIdleTimeout: vi.fn(),
    });
    const first = h.flush();
    expect(scope.backend.captureViewportAsync).toHaveBeenCalledOnce();
    await loadWorkerFunction('deliverRawInput', scope)({ type: 'raw_input', content: '/btw question', turnId: rawTurnId });
    expect(scope.isPromptReady).toBe(false);
    scope.pendingSessionRename = 'later-title';
    scope.cliAdapter.buildSessionRenameCommand = (title: string) => `/rename ${title}`;
    release('❯ Use /skills to list available skills');
    await first;
    expect(scope.isPromptReady).toBe(false);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(scope.sendRawCommandLineWithRecoveryFence).toHaveBeenCalledOnce();
    expect(scope.sendRawCommandLineWithRecoveryFence.mock.calls[0][1]).toBe('/btw question');
    expect(scope.traexAutoModelController.currentTurnId()).toBe('previous');
    expect(scope.currentBotmuxTurnId).toBe(rawTurnId);
    expect(scope.pendingSessionRename).toBe('later-title');
  });

  it('preserves a new approval block after the old capture is refused', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    let release!: (screen: string) => void;
    scope.backend.captureViewportAsync.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const first = h.flush();
    scope.activeTurnAuthority.reserve({ turnId: 'manual' });
    scope.activeTurnAuthority.markStarted({ turnId: 'manual' });
    scope.currentBotmuxTurnId = 'manual';
    scope.cliAdapter.programStatusBlockedHoldsInput = true;
    scope.idleDetector.programStatusBlock = () => ({ kind: 'approval' });
    scope.programStatusBlockHoldsTypeAhead = programStatusBlockHoldsTypeAhead;
    scope.programStatusBlockedHoldsTypeAhead = loadWorkerFunction('programStatusBlockedHoldsTypeAhead', scope);
    scope.pendingInputAllowsTypeAhead = pendingInputAllowsTypeAhead;
    scope.revokePromptReadiness();
    release('❯ Use /skills to list available skills');
    await first;
    await h.flush();
    expect(scope.isPromptReady).toBe(false);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
  });

  it('does not restore readiness after direct Web terminal input during capture', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.terminalInputSubmits = () => false;
    scope.backend.captureViewportAsync.mockImplementationOnce(async () => {
      loadWorkerFunction('noteWebTerminalInput', scope)('x');
      return '❯ Use /skills to list available skills';
    });
    await h.flush();
    expect(scope.isPromptReady).toBe(false);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
  });

  it('invalidates capture when a later key in a paused control sequence is written', async () => {
    vi.useFakeTimers();
    const h = idleAdmissionHarness();
    const { scope } = h;
    Object.assign(scope, {
      cliLifetimeNonce: 1, logError: vi.fn(), KEY_TO_ANSI: {}, sendTuiKeySequence,
    });
    scope.backend.sendSpecialKeys = vi.fn(() => true);
    scope.runAfterAmbiguousSubmissionWrites = loadWorkerFunction('runAfterAmbiguousSubmissionWrites', scope);
    scope.handleTuiKeysDirect = loadWorkerFunction('handleTuiKeysDirect', scope);
    const keys = loadWorkerFunction('handleTuiKeys', scope)(['Down', 'Enter'], true);
    await vi.advanceTimersByTimeAsync(0);
    expect(scope.backend.sendSpecialKeys).toHaveBeenCalledWith('Down');
    let release!: (screen: string) => void;
    scope.backend.captureViewportAsync.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const first = h.flush();
    await vi.advanceTimersByTimeAsync(100);
    expect(scope.backend.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    scope.backendScreenRevision++;
    release('❯ Use /skills to list available skills');
    await first;
    expect(scope.isPromptReady).toBe(false);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(await keys).toBe(true);
  });

  it('keeps queued input out of a TUI text answer whose text is pasted after a pause', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    let reachedPause!: () => void;
    const paused = new Promise<void>(resolve => { reachedPause = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    Object.assign(scope, {
      cliLifetimeNonce: 1, logError: vi.fn(), KEY_TO_ANSI: { Down: '\x1b[B' },
      sendTuiKeySequence, strictInputHandle: (backend: unknown) => backend,
      // 导航键之后、正文之前的停顿由测试放行：取屏在这段停顿里开始。
      submitTuiTextInput: (options: Parameters<typeof submitTuiTextInput>[0]) =>
        submitTuiTextInput({ ...options, pause: () => { reachedPause(); return resumed; } }),
    });
    scope.backend.write = vi.fn(() => true);
    let release!: (screen: string) => void;
    let flushed!: Promise<void>;
    const typed: string[] = [];
    scope.cliAdapter.writeInput = vi.fn(async (target: { write: (data: string) => unknown }, content: string) => {
      target.write(content);
      typed.push(content);
      if (content === 'answer') {
        // 正文已写进终端、文本事务还没收尾：在途的旧截图此刻才返回。
        release('❯ Use /skills to list available skills');
        await flushed;
      }
      return { submitted: true };
    });
    const answer = loadWorkerFunction('handleTuiTextInput', scope)(['Down'], 'answer');
    await paused;
    expect(scope.backend.write).toHaveBeenCalledWith('\x1b[B');
    let captureStarted!: () => void;
    const capturing = new Promise<void>(resolve => { captureStarted = resolve; });
    scope.backend.captureViewportAsync.mockImplementationOnce(() => {
      captureStarted();
      return new Promise<string>(resolve => { release = resolve; });
    });
    flushed = h.flush();
    await capturing;
    resume();
    expect(await answer).toBe(true);
    expect(typed).toEqual(['answer']);
    expect(scope.pendingMessages).toHaveLength(1);
  });

  it.each(['final keys', 'quick Enter', 'native question', 'text answer', 'prompt submitted', 'busy event'] as const)(
    'does not send rename after %s invalidates an in-flight capture', async control => {
      vi.useFakeTimers();
      const h = idleAdmissionHarness();
      const { scope } = h;
      scope.flushPending = h.flush;
      scope.retryTraexAutoModelAdmission = loadWorkerFunction('retryTraexAutoModelAdmission', scope);
      Object.assign(scope, {
        cliLifetimeNonce: 1, logError: vi.fn(), KEY_TO_ANSI: { Enter: '\r' },
        sendTuiKeySequence, strictInputHandle: (backend: unknown) => backend,
        // bun:test 的 advanceTimersByTimeAsync 先推进时钟、之后才让出微任务；
        // defaultPause 要经过几次 await 才注册 setTimeout，推进时它还不存在，
        // 假时钟下又不会按墙钟触发，用例挂到超时（同文件内同样写法也挂，与是否
        // 跨模块无关）。注入无定时器的 pause，与 tui-input-delivery.test.ts 的
        // 做法一致；真实写入、追踪代理与失效计数路径全部保留。
        submitTuiTextInput: (options: Parameters<typeof submitTuiTextInput>[0]) =>
          submitTuiTextInput({ ...options, pause: async () => {} }),
        bindSessionObservation: (callback: unknown) => callback,
        noteClaudeBridgeTurnStarted: vi.fn(), publishScreenStatus: vi.fn(),
        writtenInputs: { takeSubmitted: () => undefined }, armSessionRenameIdleTimeout: vi.fn(),
        sendRawCommandLineWithRecoveryFence: vi.fn(async () => {}),
        isCriticalInterruptKey: () => false, PTY_SEQ_MAP: { enter: '\r' },
        TMUX_KEY_MAP: { enter: 'Enter' }, scheduleOneShotAfterAction: vi.fn(),
      });
      scope.runAfterAmbiguousSubmissionWrites = loadWorkerFunction('runAfterAmbiguousSubmissionWrites', scope);
      scope.handleTuiKeysDirect = loadWorkerFunction('handleTuiKeysDirect', scope);
      scope.sendTermActionOnce = loadWorkerFunction('sendTermActionOnce', scope);
      scope.backend.write = vi.fn(() => true);
      let release!: (screen: string) => void;
      scope.backend.captureViewportAsync.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
      const first = h.flush();
      if (control === 'final keys') {
        const keys = loadWorkerFunction('handleTuiKeys', scope)(['Enter'], true);
        await vi.advanceTimersByTimeAsync(100);
        expect(await keys).toBe(true);
        expect(scope.backend.write).toHaveBeenCalledWith('\r');
      } else if (control === 'quick Enter') {
        await loadWorkerFunction('handleTermAction', scope)('enter');
        expect(scope.backend.write).toHaveBeenCalledWith('\r');
      } else if (control === 'native question') {
        expect(await loadWorkerFunction('traexQuestionWrite', scope)(
          (input: { write: (data: string) => boolean }) => input.write('\r'),
        )).toBe(true);
        expect(scope.backend.write).toHaveBeenCalledWith('\r');
      } else if (control === 'text answer') {
        const text = loadWorkerFunction('handleTuiTextInput', scope)([], 'answer');
        await vi.advanceTimersByTimeAsync(200);
        expect(await text).toBe(true);
        expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
      } else if (control === 'prompt submitted') {
        await loadWorkerMessageHandler('prompt_submitted', scope)({ type: 'prompt_submitted' });
      } else {
        let busy!: () => void;
        loadWorkerFunction('wireIdleDetectorBusyTransition', scope)(
          { onBusy: (callback: () => void) => { busy = callback; } }, 'test',
        );
        busy();
      }
      const writesAfterControl = scope.cliAdapter.writeInput.mock.calls.length;
      scope.pendingSessionRename = 'after-answer';
      scope.cliAdapter.buildSessionRenameCommand = (title: string) => `/rename ${title}`;
      scope.backendScreenRevision++;
      release('❯ Use /skills to list available skills');
      await first;
      expect(scope.isPromptReady).toBe(false);
      expect(scope.cliAdapter.writeInput).toHaveBeenCalledTimes(writesAfterControl);
      await vi.advanceTimersByTimeAsync(200);
      expect(scope.sendRawCommandLineWithRecoveryFence).not.toHaveBeenCalled();
      expect(scope.pendingSessionRename).toBe('after-answer');
    },
  );
});
