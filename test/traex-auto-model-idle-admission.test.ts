import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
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
    traexAutoModelTurnReplayForbidden: false, traexAutoModelPreflightPending: false,
    traexAutoModelPreflightEnabled, activeTurnAuthority: new ActiveTurnAuthority(),
    currentBotmuxTurnId: 'previous', backendScreenRevision: 0, observedPaneGridRevision: 0,
    renderer: null, backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    commandLineWritesPending: 0, injectionFlushing: false,
    currentPostTerminalInputFence: () => null, retryTraexAutoModelAdmission: vi.fn(),
    traexCapacityQueueVisible, traexModelProgressVisible, traexQueuedTypeAheadVisible,
    traexAutoModelInputHold: () => false,
    promptReadinessRevision: 0, webTerminalInputGeneration: 0, promptReadyEdges: 0,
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
  it('registers an idle capacity turn before admission so a predecessor latch cannot block its composer', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.traexAutoModelController.markInputSubmitted('previous');
    expect(scope.traexAutoModelController.awaitingModelActivity()).toBe(true);
    await h.flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.traexAutoModelController.currentTurnId()).toBe('next');
    expect(scope.pendingMessages).toEqual([]);
  });

  it('registers an idle durable capacity turn before admission so a predecessor latch cannot block it', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.pendingMessages[0].dispatchAttempt = 2;
    scope.traexAutoModelController.markInputSubmitted('previous');
    await h.flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.traexAutoModelController.currentTurnId()).toBe('next');
    expect(scope.traexAutoModelController.awaitingModelActivity()).toBe(false);
    expect(scope.pendingMessages).toEqual([]);
  });

  it('registers an idle at-most-once noReplay turn before admission so a predecessor latch cannot block it', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.pendingMessages[0].noReplay = true;
    scope.traexAutoModelController.markInputSubmitted('previous');
    expect(scope.traexAutoModelController.awaitingModelActivity()).toBe(true);
    await h.flush();
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.traexAutoModelController.currentTurnId()).toBe('next');
    expect(scope.traexAutoModelController.awaitingModelActivity()).toBe(false);
    expect(scope.pendingMessages).toEqual([]);
  });

  it('does not type-ahead an unwritten independent head into a busy CLI after an external write invalidates readiness', async () => {
    // Positive control: the busy fixture is real progress evidence.
    expect(traexModelProgressVisible('◆ Working… (12s • esc to interrupt)')).toBe(true);
    const h = idleAdmissionHarness();
    const { scope } = h;
    const controller = scope.traexAutoModelController;
    controller.markInputSubmitted('previous'); // stale predecessor latch

    // First flush hangs in capture; an external/manual write invalidates
    // readiness and the web generation while capture is in flight.
    let release!: (screen: string) => void;
    let started!: () => void;
    const captureStarted = new Promise<void>(resolve => { started = resolve; });
    scope.backend.captureViewportAsync.mockImplementationOnce(() => {
      started();
      return new Promise<string>(resolve => { release = resolve; });
    });
    const first = h.flush();
    await captureStarted;
    scope.promptReadinessRevision++;
    scope.webTerminalInputGeneration++;
    scope.isPromptReady = false;
    release('◆ Working… (12s • esc to interrupt)');
    await first;
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();

    // Retry flush (the backoff timer would re-drive) on a fresh busy capture.
    scope.backend.captureViewportAsync.mockImplementation(async () => '◆ Working… (12s • esc to interrupt)');
    await h.flush();
    // The independent head was never written; the busy no-authority gate must
    // still hold it instead of splicing it as type-ahead into the external turn.
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
  });

  it('holds an unwritten noReplay head through the same external-write busy race', async () => {
    expect(traexModelProgressVisible('◆ Working… (12s • esc to interrupt)')).toBe(true);
    const h = idleAdmissionHarness();
    const { scope } = h;
    const controller = scope.traexAutoModelController;
    scope.pendingMessages[0].noReplay = true;
    controller.markInputSubmitted('previous');

    let release!: (screen: string) => void;
    let started!: () => void;
    const captureStarted = new Promise<void>(resolve => { started = resolve; });
    scope.backend.captureViewportAsync.mockImplementationOnce(() => {
      started();
      return new Promise<string>(resolve => { release = resolve; });
    });
    const first = h.flush();
    await captureStarted;
    scope.promptReadinessRevision++;
    scope.webTerminalInputGeneration++;
    scope.isPromptReady = false;
    release('◆ Working… (12s • esc to interrupt)');
    await first;

    scope.backend.captureViewportAsync.mockImplementation(async () => '◆ Working… (12s • esc to interrupt)');
    await h.flush();
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
  });

  it('keeps a dispatched durable head out of the busy type-ahead path after an invalidation', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.pendingMessages[0].dispatchAttempt = 2;
    // Real pendingInputAllowsTypeAhead rejects dispatched attempts.
    scope.pendingInputAllowsTypeAhead = () => false;
    const controller = scope.traexAutoModelController;
    controller.markInputSubmitted('previous');

    let release!: (screen: string) => void;
    let started!: () => void;
    const captureStarted = new Promise<void>(resolve => { started = resolve; });
    scope.backend.captureViewportAsync.mockImplementationOnce(() => {
      started();
      return new Promise<string>(resolve => { release = resolve; });
    });
    const first = h.flush();
    await captureStarted;
    scope.promptReadinessRevision++;
    scope.isPromptReady = false;
    release('◆ Working… (12s • esc to interrupt)');
    await first;

    scope.backend.captureViewportAsync.mockImplementation(async () => '◆ Working… (12s • esc to interrupt)');
    await h.flush();
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toHaveLength(1);
  });

  it('registers a noReplay turn and clears the latch via retain-only even when catalog removed the current model', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    const controller = scope.traexAutoModelController;
    // The write-edge catalog fence routes the removed model into switch recovery;
    // isolate that separate path here (its executor is wired in integration).
    scope.executeTraexAutoModelSwitch = vi.fn(() => true);
    // Catalog now lists only backup; core (the predecessor's model) is gone.
    controller.observeModelCatalog(new Set(['backup']));
    scope.pendingMessages[0].noReplay = true;
    controller.markInputSubmitted('previous');
    expect(controller.awaitingModelActivity()).toBe(true);
    await h.flush();
    await Promise.resolve();
    // The retain-only registration must commit the new turn and clear the
    // predecessor latch instead of bailing on the catalog_unavailable switch.
    expect(controller.currentTurnId()).toBe('next');
    expect(controller.currentModelIndex()).toBe(0);
    expect(controller.awaitingModelActivity()).toBe(false);
  });

  it('keeps the queued presentation stable across admission holds and enters the write cycle only on release', async () => {
    const h = idleAdmissionHarness();
    const { scope } = h;
    const head = scope.pendingMessages[0];
    head.enqueuedAt = 1_234;
    const runCapture = async (screen: string) => {
      let release!: (value: string) => void;
      let started!: () => void;
      const captureStarted = new Promise<void>(resolve => { started = resolve; });
      scope.backend.captureViewportAsync.mockImplementationOnce(() => {
        started();
        return new Promise<string>(resolve => { release = resolve; });
      });
      const flushing = h.flush();
      await captureStarted;
      expect(scope.isPromptReady).toBe(true);
      expect(scope.projectedRuntimeScreenStatus()).toBe('idle');
      expect(head.enqueuedAt).toBe(1_234);
      release(screen);
      await flushing;
    };

    await runCapture('');
    await runCapture('unknown frame');
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.idleDetector.reset).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toEqual([head]);

    scope.cliAdapter.writeInput.mockImplementation(async () => {
      // The concurrency invariant still applies before the first literal write.
      expect(scope.isPromptReady).toBe(false);
      return { submitted: true };
    });
    await runCapture('❯ Use /skills to list available skills');
    expect(scope.idleDetector.reset).toHaveBeenCalled();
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

  it('preserves an accepted-ready that arrives after capture invalidation and retries a serial head', async () => {
    vi.useFakeTimers();
    const h = idleAdmissionHarness();
    const { scope } = h;
    scope.flushPending = h.flush;
    scope.retryTraexAutoModelAdmission = loadWorkerFunction('retryTraexAutoModelAdmission', scope);
    scope.pendingInputAllowsTypeAhead = () => false;
    let release!: (screen: string) => void;
    let started!: () => void;
    const captureStarted = new Promise<void>(resolve => { started = resolve; });
    scope.backend.captureViewportAsync.mockImplementationOnce(() => {
      started();
      return new Promise<string>(resolve => { release = resolve; });
    });
    const first = h.flush();
    await captureStarted;

    scope.revokePromptReadiness();
    // Mirror the accepted markPromptReady commit: readiness and its monotonic
    // edge advance together only after every native lifecycle guard has passed.
    scope.isPromptReady = true;
    scope.promptReadyEdges++;
    release('❯ Use /skills to list available skills');
    await first;
    expect(scope.isPromptReady).toBe(true);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    expect(scope.backend.captureViewportAsync).toHaveBeenCalledTimes(2);
    expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(scope.pendingMessages).toEqual([]);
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
