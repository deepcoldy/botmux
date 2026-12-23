import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MissingBackendRecovery, type MissingBackendSnapshot, type MissingBackendRecoveryResult } from '../src/core/missing-backend-recovery.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { InputTurnDeduper } from '../src/core/input-turn-dedupe.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

function fixture() {
  const state: MissingBackendSnapshot = { generation: 1, restartEpoch: 0, backendPresent: false, inputPending: true, initializing: false, restarting: false, retiring: false };
  const recover = vi.fn<(generation: number, witnessRestartEpoch: (restartEpoch: number) => void) => Promise<MissingBackendRecoveryResult>>(async () => {
    state.backendPresent = true;
    return 'recovered';
  });
  const unavailable = vi.fn();
  const controller = new MissingBackendRecovery({ snapshot: () => state, recover, unavailable }, { graceMs: 10, retryMs: 10, timeoutMs: 100 });
  return { state, recover, unavailable, controller };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); });

describe('missing backend recovery', () => {
  it('coalesces repeated input arrivals into one recovery while preserving the queue', async () => {
    const f = fixture();
    const inputs = Array.from({ length: 150 }, (_, i) => `input-${i}`);
    for (const _ of inputs) f.controller.request();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.recover).toHaveBeenCalledTimes(1);
    expect(f.recover).toHaveBeenCalledWith(1, expect.any(Function));
    expect(inputs).toHaveLength(150);
    expect(f.unavailable).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['initializing', 'restarting', 'retiring'] as const)('does not race an operation that becomes %s before the grace expires', async key => {
    const f = fixture(); f.controller.request(); f.state[key] = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(f.recover).not.toHaveBeenCalled();
    expect(f.unavailable).not.toHaveBeenCalled();
  });

  it('drops a generation-stale timer', async () => {
    const f = fixture(); f.controller.request(); f.state.generation++;
    await vi.advanceTimersByTimeAsync(10);
    expect(f.recover).not.toHaveBeenCalled();
    f.controller.request(); await vi.advanceTimersByTimeAsync(10);
    expect(f.recover).toHaveBeenCalledWith(2, expect.any(Function));
  });

  it('does not reuse a grace timer after a lifecycle epoch changes without a new generation', async () => {
    const f = fixture(); f.controller.request(); f.state.restartEpoch++;
    await vi.advanceTimersByTimeAsync(10);
    expect(f.recover).not.toHaveBeenCalled();
    expect(f.unavailable).not.toHaveBeenCalled();
  });

  it('lets a normal daemon restart restore the backend before recovery begins', async () => {
    const f = fixture(); f.controller.request(); f.state.backendPresent = true;
    await vi.advanceTimersByTimeAsync(10);
    expect(f.recover).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds unknown probes and emits one failure instead of retrying every incoming message', async () => {
    const f = fixture(); f.recover.mockResolvedValue('retry'); f.controller.request();
    await vi.advanceTimersByTimeAsync(100);
    const calls = f.recover.mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    expect(f.unavailable).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 150; i++) f.controller.request();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.recover).toHaveBeenCalledTimes(calls);
    expect(f.unavailable).toHaveBeenCalledTimes(1);
  });

  it('bounds an unfinished recovery without launching a concurrent replacement', async () => {
    const f = fixture(); f.recover.mockImplementation(() => new Promise(() => {}));
    f.controller.request(); await vi.advanceTimersByTimeAsync(100);
    for (let i = 0; i < 150; i++) f.controller.request();
    expect(f.recover).toHaveBeenCalledTimes(1);
    expect(f.unavailable).toHaveBeenCalledTimes(1);
    f.controller.dispose(); expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces arrivals before an unfinished recovery reaches its deadline', async () => {
    const f = fixture(); let finish!: (result: MissingBackendRecoveryResult) => void;
    f.recover.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    f.controller.request(); await vi.advanceTimersByTimeAsync(10);
    for (let i = 0; i < 150; i++) f.controller.request();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.recover).toHaveBeenCalledTimes(1);
    expect(f.unavailable).not.toHaveBeenCalled();
    f.state.backendPresent = true; finish('recovered'); await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let a retired recovery callback mutate or notify its successor', async () => {
    const f = fixture(); let done!: (r: MissingBackendRecoveryResult) => void;
    f.recover.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    f.controller.request(); await vi.advanceTimersByTimeAsync(10);
    f.state.retiring = true; f.controller.dispose();
    done('unavailable'); await Promise.resolve();
    expect(f.unavailable).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a superseded spawn when no successor operation actually owns recovery', async () => {
    const f = fixture(); f.recover.mockImplementation(async () => {
      f.state.generation++;
      return 'superseded';
    });
    f.controller.request(); await vi.advanceTimersByTimeAsync(10);
    expect(f.unavailable).toHaveBeenCalledTimes(1);
  });

  it('still reports failure after the recovery synchronously enters its own restart epoch', async () => {
    // restartCliProcess increments cliRestartEpoch synchronously before its
    // first await. The episode must adopt that epoch as its own witness,
    // otherwise the post-await current() check clears the episode and a failed
    // recovery produces no user-visible feedback at all.
    const f = fixture(); let finish!: (result: MissingBackendRecoveryResult) => void;
    f.recover.mockImplementation(() => {
      f.state.restartEpoch++;
      return new Promise<MissingBackendRecoveryResult>(resolve => { finish = resolve; });
    });
    f.controller.request(); await vi.advanceTimersByTimeAsync(10);
    expect(f.state.restartEpoch).toBe(1);
    finish('unavailable'); await Promise.resolve(); await Promise.resolve();
    expect(f.unavailable).toHaveBeenCalledTimes(1);
  });

  it('keeps the deadline bound effective across the recovery own restart epoch', async () => {
    // A hung in-flight restart must still trip the bounded failure notice;
    // without the epoch witness the episode clears itself and the bound never
    // fires, stranding the queue in silence until a manual restart.
    const f = fixture();
    f.recover.mockImplementation(() => {
      f.state.restartEpoch++;
      return new Promise<MissingBackendRecoveryResult>(() => {});
    });
    f.controller.request(); await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.unavailable).toHaveBeenCalledTimes(1);
  });

  it('does not let a stale witness rewrite a successor episode deadline', async () => {
    const f = fixture(); const notifiedAt: number[] = [];
    const witnesses: Array<(restartEpoch: number) => void> = [];
    f.unavailable.mockImplementation(() => { notifiedAt.push(Date.now()); });
    f.recover.mockImplementation((_generation, witness) => {
      witnesses.push(witness);
      return new Promise<MissingBackendRecoveryResult>(() => {});
    });
    f.controller.request(); await vi.advanceTimersByTimeAsync(10);
    expect(witnesses).toHaveLength(1);
    // An unwitnessed external successor retires episode A at its old deadline.
    f.state.restartEpoch = 1;
    await vi.advanceTimersByTimeAsync(100);
    expect(notifiedAt).toEqual([]);
    // Episode B starts under the successor epoch. A's late witness must not
    // rewrite B's witness and disarm its notification.
    f.controller.request(); await vi.advanceTimersByTimeAsync(10);
    expect(witnesses).toHaveLength(2);
    witnesses[0](999);
    await vi.advanceTimersByTimeAsync(100);
    expect(notifiedAt).toEqual([210]);
    f.controller.dispose();
  });
});

function workerScope(cliId = 'traex') {
  const pendingMessages: any[] = [];
  const restartCliProcess = vi.fn(async (_reason: string, opts: any) => opts.onRespawnSettled('spawned'));
  const scope: Record<string, any> = {
    lastInitConfig: { cliId, sessionId: 'session-1', cliSessionId: 'native-1', persistentBackendTarget: { backendType: 'tmux', sessionName: 'bmx-session' } },
    backend: null, cliSpawnGeneration: 1, cliRestartInProgress: false, replacementSpawnInProgress: false,
    tmuxRestartTimer: null, codexAutoUpgrade: undefined, activeRestartAttemptId: undefined,
    closeRequested: false, fatalWorkerErrorPending: false, effectiveBackendType: 'tmux',
    isWorkflowWorker: () => false, isCodexAppCliId: () => false, codexRpcEngine: null,
    sandboxEnabled: () => false, sandboxTreeOutlivesWorker: false, currentCliCredentialIsolated: false,
    durableTurnInFlight: false, inflightInputs: new InflightInputTracker(), currentBotmuxTurnId: undefined,
    cliSubmissionInFlight: null, isFlushing: false, queuedActivationReceipts: { size: () => 0 },
    pendingMessages, TmuxBackend: { sessionName: () => 'bmx-session' },
    probePersistentBackendTarget: vi.fn(() => 'exists'), restartCliProcess,
    saveUnsentInputsForSuccessor: vi.fn(), log: vi.fn(),
  };
  const recover = loadWorkerFunction<(generation: number) => Promise<MissingBackendRecoveryResult>>('recoverMissingBackend', scope);
  return { scope, recover, restartCliProcess, pendingMessages };
}

describe('worker missing-backend recovery integration', () => {
  it.each(['traex', 'claude-code'])('reattaches owned %s through the existing restart path and preserves unwritten inputs', async cli => {
    const f = workerScope(cli); f.pendingMessages.push({ content: 'first', turnId: 'om_first' }, { content: 'second', turnId: 'om_second' });
    expect(await f.recover(1)).toBe('recovered');
    expect(f.restartCliProcess).toHaveBeenCalledWith('missing backend handle', expect.objectContaining({ preservePending: true, skipRestartBudget: true, exactResumeSessionId: 'native-1' }));
    expect(f.pendingMessages.map(i => i.content)).toEqual(['first', 'second']);
  });

  it('does not turn an unanswered pane probe into a launch', async () => {
    const f = workerScope(); f.scope.probePersistentBackendTarget.mockReturnValue('unknown');
    expect(await f.recover(1)).toBe('retry');
    expect(f.restartCliProcess).not.toHaveBeenCalled();
  });

  it('reports a failed replacement to its recovery owner', async () => {
    const f = workerScope(); f.restartCliProcess.mockImplementation(async (_reason, opts) => opts.onRespawnSettled('failed'));
    expect(await f.recover(1)).toBe('unavailable');
  });

  it.each(['adopt', 'remote', 'unconfirmed-write', 'started-turn', 'durable', 'workflow', 'queued-activation', 'sandbox', 'sandbox-tree', 'credential-view',
    'app-server', 'codex-app', 'rpc-engine', 'durable-turn', 'submission-in-flight', 'flushing', 'custom-target'])('does not replay a %s-owned execution', async kind => {
    const f = workerScope();
    if (kind === 'adopt') f.scope.lastInitConfig.adoptMode = true;
    if (kind === 'remote') f.scope.effectiveBackendType = 'remote-runner';
    if (kind === 'unconfirmed-write') f.scope.inflightInputs.onWrite({ content: 'written', turnId: 'om_written' });
    if (kind === 'started-turn') {
      f.scope.currentBotmuxTurnId = 'om_started';
      f.scope.inflightInputs.onWrite({ content: 'started', turnId: 'om_started' });
      f.scope.inflightInputs.onTurnStarted('om_started');
    }
    if (kind === 'durable') f.pendingMessages.push({ content: 'leased', turnId: 'meeting', dispatchAttempt: 1 });
    if (kind === 'workflow') f.scope.isWorkflowWorker = () => true;
    if (kind === 'queued-activation') f.scope.queuedActivationReceipts.size = () => 1;
    if (kind === 'sandbox') f.scope.sandboxEnabled = () => true;
    if (kind === 'sandbox-tree') f.scope.sandboxTreeOutlivesWorker = true;
    if (kind === 'credential-view') f.scope.currentCliCredentialIsolated = true;
    if (kind === 'app-server') f.scope.lastInitConfig.existingAppServerEndpoint = 'http://127.0.0.1:9/app';
    if (kind === 'codex-app') f.scope.isCodexAppCliId = () => true;
    if (kind === 'rpc-engine') f.scope.codexRpcEngine = {};
    if (kind === 'durable-turn') f.scope.durableTurnInFlight = true;
    if (kind === 'submission-in-flight') f.scope.cliSubmissionInFlight = {};
    if (kind === 'flushing') f.scope.isFlushing = true;
    if (kind === 'custom-target') {
      f.scope.lastInitConfig.persistentBackendTarget = { backendType: 'tmux', sessionName: 'bmx-other-session' };
    }
    expect(await f.recover(1)).toBe('unavailable');
    expect(f.scope.probePersistentBackendTarget).not.toHaveBeenCalled();
    expect(f.restartCliProcess).not.toHaveBeenCalled();
  });

  it('rechecks retirement after the pane probe before entering restart', async () => {
    const f = workerScope(); f.scope.probePersistentBackendTarget.mockImplementation(() => { f.scope.closeRequested = true; return 'exists'; });
    expect(await f.recover(1)).toBe('superseded');
    expect(f.restartCliProcess).not.toHaveBeenCalled();
  });

  it('rechecks lifecycle ownership if the pane probe advances the restart epoch', async () => {
    const f = workerScope(); f.scope.cliRestartEpoch = 0;
    f.scope.probePersistentBackendTarget.mockImplementation(() => { f.scope.cliRestartEpoch++; return 'exists'; });
    expect(await f.recover(1)).toBe('superseded');
    expect(f.restartCliProcess).not.toHaveBeenCalled();
  });

  it('the real input branch requests recovery rather than silently retaining the queue', async () => {
    const f = workerScope();
    Object.assign(f.scope, {
      initPromptMaterialized: true, rememberTurnLinkRefMode: vi.fn(),
      inputForcesSerialTurn: () => false, activeTurnAuthority: { snapshot: () => undefined },
      cancelledQueuedTurnIds: new Set(), traexAutoModelRuntimeEligible: () => false,
      freshnessInputQueue: { enqueueNormal: (input: any) => f.pendingMessages.push(input) },
      coalescePendingScheduledInputs: vi.fn(), requestMissingBackendRecovery: vi.fn(),
    });
    const send = loadWorkerFunction<(content: string, turnId: string) => boolean>('sendToPty', f.scope);
    expect(send('first', 'om_first')).toBe(true);
    expect(send('second', 'om_second')).toBe(true);
    expect(f.pendingMessages.map(i => i.turnId)).toEqual(['om_first', 'om_second']);
    expect(f.scope.requestMissingBackendRecovery).toHaveBeenCalledTimes(2);
  });

  it('rejects a new ordinary or leased message before admission once fatal shutdown starts', async () => {
    const f = workerScope(); f.scope.fatalWorkerErrorPending = true;
    f.scope.ordinaryImTurnDedupe = new InputTurnDeduper();
    f.scope.pendingAdoptMessages = [];
    f.scope.send = vi.fn();
    const message = loadWorkerMessageHandler('message', f.scope);
    await message({ type: 'message', content: 'new ordinary', turnId: 'om_late' });
    await message({ type: 'message', content: 'new leased', turnId: 'lease_late', dispatchAttempt: 2 });
    expect(f.scope.send.mock.calls.map(([msg]: any[]) => msg)).toEqual([
      { type: 'turn_input_rejected', turnId: 'om_late', reason: 'cli_input_unavailable', rejectedBeforeAdmission: true },
      { type: 'turn_input_rejected', turnId: 'lease_late', dispatchAttempt: 2, reason: 'cli_input_unavailable', rejectedBeforeAdmission: true },
    ]);
    expect(f.pendingMessages).toEqual([]);
  });

  it('keeps the admission receipt of an accepted duplicate while fatal shutdown starts', async () => {
    const f = workerScope(); f.scope.fatalWorkerErrorPending = true;
    f.scope.ordinaryImTurnDedupe = new InputTurnDeduper();
    f.scope.ordinaryImTurnDedupe.begin('om_existing'); f.scope.ordinaryImTurnDedupe.commit('om_existing');
    f.scope.acknowledgeTurnInputCommitted = vi.fn(); f.scope.send = vi.fn();
    const message = loadWorkerMessageHandler('message', f.scope);
    await message({ type: 'message', content: 'retry accepted input', turnId: 'om_existing' });
    expect(f.scope.acknowledgeTurnInputCommitted).toHaveBeenCalledWith('om_existing');
    expect(f.scope.send).not.toHaveBeenCalled();
  });

  it.each(['inflight', 'queued-ordinary', 'queued-durable', 'queued-adopt', 'live-turn'])(
    'does not reject an already accepted %s input while fatal shutdown starts', async kind => {
      const f = workerScope(); f.scope.fatalWorkerErrorPending = true;
      f.scope.ordinaryImTurnDedupe = new InputTurnDeduper();
      f.scope.pendingAdoptMessages = [];
      f.scope.acknowledgeTurnInputCommitted = vi.fn(); f.scope.send = vi.fn();
      const msg: any = { type: 'message', content: 'retry accepted input', turnId: 'om_existing' };
      if (kind === 'inflight') f.scope.ordinaryImTurnDedupe.begin('om_existing');
      if (kind === 'queued-ordinary') f.pendingMessages.push({ content: msg.content, turnId: msg.turnId });
      if (kind === 'queued-durable') {
        msg.turnId = 'lease_existing'; msg.dispatchAttempt = 2;
        f.pendingMessages.push({ content: msg.content, turnId: msg.turnId, dispatchAttempt: 2 });
      }
      if (kind === 'queued-adopt') {
        f.scope.lastInitConfig.adoptMode = true;
        f.scope.pendingAdoptMessages.push({ content: msg.content, turnId: msg.turnId });
      }
      if (kind === 'live-turn') {
        f.scope.inflightInputs.onWrite({ content: msg.content, turnId: msg.turnId });
        f.scope.inflightInputs.onTurnStarted(msg.turnId);
      }
      const message = loadWorkerMessageHandler('message', f.scope);
      await message(msg);
      expect(f.scope.acknowledgeTurnInputCommitted).not.toHaveBeenCalled();
      expect(f.scope.send).not.toHaveBeenCalled();
    });

  it('rejects a new durable attempt even when an older attempt is still queued during fatal shutdown', async () => {
    const f = workerScope(); f.scope.fatalWorkerErrorPending = true;
    f.scope.ordinaryImTurnDedupe = new InputTurnDeduper();
    f.scope.pendingAdoptMessages = []; f.scope.send = vi.fn();
    f.pendingMessages.push({ content: 'older accepted attempt', turnId: 'lease_existing', dispatchAttempt: 1 });
    const message = loadWorkerMessageHandler('message', f.scope);
    await message({ type: 'message', content: 'new attempt', turnId: 'lease_existing', dispatchAttempt: 2 });
    expect(f.scope.send).toHaveBeenCalledWith({
      type: 'turn_input_rejected', turnId: 'lease_existing', dispatchAttempt: 2,
      reason: 'cli_input_unavailable', rejectedBeforeAdmission: true,
    });
  });

  it('does not enter the real flushPending queue path during fatal acknowledgement', async () => {
    const scope = {
      fatalWorkerErrorPending: true,
      settleFailedTurnRewindOffQueue: vi.fn(),
      webTerminalInputWireDirty: vi.fn(() => true),
    };
    const flush = loadWorkerFunction<() => Promise<void>>('flushPending', scope);
    await flush();
    expect(scope.settleFailedTurnRewindOffQueue).not.toHaveBeenCalled();
    expect(scope.webTerminalInputWireDirty).not.toHaveBeenCalled();
  });
});
