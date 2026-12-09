import { TRAEX_CAPACITY_ERROR_CODE } from '../src/services/traex-transcript.js';
import { InputDeliveryEvidenceTracker } from '../src/services/input-delivery-evidence.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { TraexAutoModelController, TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS, TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT, resolveTraexAutoModelSettings } from '../src/services/traex-auto-model.js';
import { TRAEX_MODEL_ACCESS_ERROR_CODE } from '../src/services/traex-model-access.js';
import { TRAEX_QUOTA_ERROR_CODE } from '../src/services/traex-quota.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { traexCapacityQueueVisible, traexCapacityQueuePosition, traexModelProgressVisible, traexQueuedTypeAheadVisible } from '../src/adapters/cli/traex.js';
import { sendCriticalControlKey, isCriticalInterruptKey, TERMINAL_CANCEL_COOLDOWN_MS } from '../src/adapters/backend/critical-control-key.js';

const models = ['GPT-6.1-Sol', 'GPT-5.6-Sol', 'DeepSeek-V4-Flash'];
afterEach(() => vi.useRealTimers());
function fixture(extra: Record<string, unknown> = {}) {
  const controller = new TraexAutoModelController({ enabled: true, models, queueTimeoutMs: 5000 });
  controller.beginTurn('turn');
  const authority = new ActiveTurnAuthority();
  authority.reserve({ turnId: 'turn' }); authority.markStarted({ turnId: 'turn' });
  const tracker = new InflightInputTracker(); tracker.onWrite({ content: 'original task', turnId: 'turn' });
  const retirement = vi.spyOn(tracker, 'retireTurn');
  let resolve!: (value: any) => void;
  const catalog = new Promise<any>(done => { resolve = done; });
  const scope: Record<string, any> = {
    inputDeliveryEvidence: new InputDeliveryEvidenceTracker(),
    codexBridgeQueue: new CodexBridgeQueue(),
    traexAutoModelRuntimeEligible: () => true, traexAutoModelController: controller,
    activeTurnAuthority: authority, currentBotmuxTurnId: 'turn', cliSpawnGeneration: 1,
    lastInitConfig: { cliSessionId: 'native', model: models[0] }, backend: {},
    TRAEX_CAPACITY_ERROR_CODE, TRAEX_MODEL_ACCESS_ERROR_CODE, TRAEX_QUOTA_ERROR_CODE, TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS, TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT,
    currentTraexLoadSnapshot: vi.fn(() => catalog), currentTraexQuotas: vi.fn(), rememberTraexModelLoadSnapshot: vi.fn(),
    publishActiveRuntime: vi.fn(), emitReadyCodexTurns: vi.fn(), idleDetector: { fireIdle: vi.fn() },
    inflightInputs: tracker, pendingMessages: [], currentBotmuxCallerOpenId: 'caller',
    applyTraexAutoModelSettings: (cfg: any, _pool: unknown, model: string) => { cfg.model = model; },
    restartCliProcess: vi.fn(async () => {}), log: vi.fn(), send: vi.fn(), t: (key: string) => key,
    traexAutoModelSwitching: false, cliRestartInProgress: false, isFlushing: false,
    currentInputDeliveryQuarantine: () => null,
    ...extra,
  };
  scope.holdTraexRecoveryForStop = loadWorkerFunction('holdTraexRecoveryForStop', scope);
  scope.settleStoppedTraexRecovery = loadWorkerFunction('settleStoppedTraexRecovery', scope);
  scope.enqueueTraexAutoModelRecovery = loadWorkerFunction('enqueueTraexAutoModelRecovery', scope);
  scope.executeTraexAutoModelSwitch = loadWorkerFunction('executeTraexAutoModelSwitch', scope);
  scope.releaseInputDeliveryQuarantineForStructuredTerminal = loadWorkerFunction('releaseInputDeliveryQuarantineForStructuredTerminal', scope);
  const recover = loadWorkerFunction<(turn: any) => boolean>('recoverTraexQuotaTurn', scope);
  const notify = loadWorkerFunction<(turnId: string, queued: boolean, progressing: boolean, completed?: boolean) => void>('notifyTraexModelAccessSwitchActivity', scope);
  const turn = { turnId: 'turn', sourceTurnId: 'native-turn', terminalStatus: 'failed', terminalErrorCode: TRAEX_MODEL_ACCESS_ERROR_CODE };
  return { scope, controller, authority, retirement, recover, notify, turn, resolve };
}
function loads() { return { loads: new Map(models.map((model, index) => [model.toLowerCase(), index * 10])) }; }
async function switched(f: ReturnType<typeof fixture>) {
  f.resolve(loads());
  await vi.waitFor(() => expect(f.scope.restartCliProcess).toHaveBeenCalledOnce());
}
function replacementReady(f: ReturnType<typeof fixture>) {
  f.scope.traexAutoModelSwitching = false; f.scope.cliRestartInProgress = false; f.scope.backend = {};
}

function capacityObserver(f: ReturnType<typeof fixture>, result: Promise<any>) {
  const accessRead = f.scope.currentTraexLoadSnapshot;
  Object.assign(f.scope, { isPromptReady: false, commandLineWritesPending: 0,
    cliAdapter: { resolvedBin: 'unused-probe' }, buildSessionChildEnv: () => ({}), botInjectedEnv: () => ({}),
    currentTraexLoadSnapshot: vi.fn().mockImplementationOnce(() => result)
      .mockImplementation((...args: any[]) => accessRead(...args)),
    traexCapacityQueueVisible, traexCapacityQueuePosition,
    traexModelProgressVisible, traexQueuedTypeAheadVisible, flushPending: vi.fn(),
  });
  f.scope.notifyTraexModelAccessSwitchActivity = f.notify;
  return loadWorkerFunction<(screen: string) => void>('observeTraexAutoModelCapacity', f.scope);
}
const queuedScreen = '◆ Queued for capacity (20s • esc to interrupt)\n  You are in the queue at position 30.\nContext 99% left';
async function drainPromises() { for (let i = 0; i < 12; i++) await Promise.resolve(); }

describe('isolated 3004 adversarial review probes', () => {
  it.each(['stop', 'controller', 'session', 'backend', 'generation', 'authority', 'durable'])('fences a late 3004 lookup after %s', async change => {
    vi.useFakeTimers();
    const f = fixture(); f.turn.terminalErrorCode = TRAEX_CAPACITY_ERROR_CODE;
    expect(f.recover(f.turn)).toBe(true);
    expect(f.controller.runtimeState('native').modelAccessRecovery?.blockedModels).toEqual([models[0]]);
    if (change === 'stop') f.controller.requestRecoveryStop('turn');
    if (change === 'controller') f.scope.traexAutoModelController = new TraexAutoModelController({ enabled: true, models: ['replacement'], queueTimeoutMs: 5000 });
    if (change === 'session') f.scope.lastInitConfig.cliSessionId = 'different-native';
    if (change === 'backend') f.scope.backend = {};
    if (change === 'generation') f.scope.cliSpawnGeneration++;
    if (change === 'authority') f.scope.activeTurnAuthority = new ActiveTurnAuthority();
    if (change === 'durable') { f.authority.clear(); f.authority.reserve({ turnId: 'turn', dispatchAttempt: 5 }); f.authority.markStarted({ turnId: 'turn', dispatchAttempt: 5 }); }
    await vi.advanceTimersByTimeAsync(60000);
    f.resolve(loads()); await drainPromises();
    expect(f.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(f.scope.pendingMessages).toHaveLength(0);
  });

  it.each([false, true])('preserves the blocked set and bounded continuation after restart, commit=%s', async committed => {
    vi.useFakeTimers();
    const f = fixture(); f.turn.terminalErrorCode = TRAEX_CAPACITY_ERROR_CODE;
    f.recover(f.turn);
    if (committed) { f.resolve(loads()); await drainPromises(); }
    const persisted = JSON.parse(JSON.stringify(f.controller.runtimeState('native')));
    expect(persisted.modelAccessRecovery.blockedModels).toEqual([models[0]]);
    const restored = new TraexAutoModelController(f.controller.config, persisted);
    if (!committed) {
      const action = restored.observeCapacityFailure('turn', null);
      expect(action).toMatchObject({ kind: 'switch', toModel: models[1] });
      if (action.kind === 'switch') expect(restored.commitSwitch(action)).toBe(true);
    }
    const action = restored.observeCapacityFailure('turn', null);
    expect(action).toMatchObject({ kind: 'switch', toModel: models[2] });
    if (action.kind === 'switch') expect(restored.commitSwitch(action)).toBe(true);
    expect(restored.observeCapacityFailure('turn', null).kind).toBe('exhausted');
    await vi.advanceTimersByTimeAsync(3600000);
    expect(restored.observeCapacityFailure('turn', loads().loads).kind).toBe('exhausted');
  });

  it('retires original transport input before synchronous process exit and deduplicates failure callbacks', async () => {
    vi.useFakeTimers();
    const f = fixture(); f.turn.terminalErrorCode = TRAEX_CAPACITY_ERROR_CODE;
    f.scope.restartCliProcess.mockImplementation(() => {
      f.scope.inflightInputs.onCliExit();
      expect(f.scope.inflightInputs.takeCarryOver()).toEqual([]);
      expect(f.scope.inflightInputs.takeStartedCarryOver()).toEqual([]);
      return new Promise(() => {});
    });
    expect(f.recover(f.turn)).toBe(true);
    expect(f.recover(f.turn)).toBe(true);
    f.resolve(loads()); await drainPromises();
    expect(f.recover(f.turn)).toBe(false);
    await vi.advanceTimersByTimeAsync(90000);
    expect(f.scope.restartCliProcess).toHaveBeenCalledOnce();
    expect(f.scope.restartCliProcess).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ exactResumeSessionId: 'native', skipRestartBudget: true }));
    expect(f.scope.pendingMessages).toEqual([expect.objectContaining({ turnId: 'turn', noReplay: true, traexAutoModelRecovery: true })]);
    expect(f.scope.pendingMessages[0].content).not.toBe('original task');
  });

  it('invalidates an old queue callback while 3004 catalog IO is pending', async () => {
    vi.useFakeTimers();
    const f = fixture(); f.turn.terminalErrorCode = TRAEX_CAPACITY_ERROR_CODE;
    let queueResult!: (value: any) => void;
    const observe = capacityObserver(f, new Promise(resolve => { queueResult = resolve; }));
    observe(queuedScreen); await vi.advanceTimersByTimeAsync(5001); observe(queuedScreen);
    expect(f.scope.currentTraexLoadSnapshot).toHaveBeenCalledOnce();
    expect(f.recover(f.turn)).toBe(true);
    queueResult(loads()); await drainPromises();
    expect(f.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(f.scope.rememberTraexModelLoadSnapshot).not.toHaveBeenCalled();
    observe(queuedScreen); await vi.advanceTimersByTimeAsync(60000); observe(queuedScreen);
    expect(f.scope.currentTraexLoadSnapshot).toHaveBeenCalledTimes(2);
    f.resolve(loads()); await drainPromises();
    expect(f.scope.restartCliProcess).toHaveBeenCalledOnce();
    expect(f.controller.currentModel()).toBe(models[1]);
  });

  it('preserves per-model settings and original terminal details when the bounded pool is exhausted', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.turn.terminalErrorCode = TRAEX_CAPACITY_ERROR_CODE;
    Object.assign(f.turn, { terminalErrorSummary: 'original 3004 detail' });
    for (let i = 0; i < models.length - 1; i++) {
      const action = f.controller.observeCapacityFailure('turn', null);
      if (action.kind === 'switch') f.controller.commitSwitch(action);
    }
    f.recover(f.turn); f.resolve(null); await drainPromises();
    expect(f.scope.emitReadyCodexTurns).toHaveBeenCalledExactlyOnceWith([f.turn]);
    expect(f.turn.terminalErrorSummary).toBe('original 3004 detail');
    expect(f.scope.restartCliProcess).not.toHaveBeenCalled();
    for (const model of models) expect(resolveTraexAutoModelSettings({ enabled: true, models, queueTimeoutMs: 5000,
      modelSettings: Object.fromEntries(models.map(model => [model, { reasoningEffort: 'high' }])) }, model).reasoningEffort).toBe('high');
  });

  it('continues with an ordered candidate after catalog IO rejects, without replaying the original task', async () => {
    vi.useFakeTimers();
    const f = fixture(); f.turn.terminalErrorCode = TRAEX_CAPACITY_ERROR_CODE;
    f.scope.currentTraexLoadSnapshot.mockRejectedValue(new Error('catalog unavailable'));
    expect(f.recover(f.turn)).toBe(true);
    await vi.advanceTimersByTimeAsync(10000); await drainPromises();
    expect(f.scope.restartCliProcess).toHaveBeenCalledOnce();
    expect(f.controller.currentModel()).toBe(models[1]);
    expect(f.scope.pendingMessages).toEqual([expect.objectContaining({ noReplay: true, traexAutoModelRecovery: true })]);
    expect(f.scope.emitReadyCodexTurns).not.toHaveBeenCalled();
  });

  it.each(['native', 'proof', 'hostSupport', 'backend'])('rejects a continuation when the process identity or host grant is unsafe: %s', async change => {
    vi.useFakeTimers();
    const f = fixture(); f.turn.terminalErrorCode = TRAEX_CAPACITY_ERROR_CODE;
    f.scope.TRAEX_CONTINUATION_BACKENDS = ['tmux'];
    f.scope.effectiveBackendType = change === 'backend' ? 'unsupported' : 'tmux';
    f.scope.lastInitConfig.sessionContract = { executionContinuations: true, executionContinuationFailures: change !== 'hostSupport' };
    f.scope.workerSessionEventScope = {
      currentBinding: () => ({ runtime: {}, identity: { proof: change === 'proof' ? 'unattested' : 'process_start', nativeSessionId: change === 'native' ? 'other-native' : 'native' } }),
      executionForTurn: () => ({}),
    };
    f.recover(f.turn); f.resolve(loads()); await drainPromises();
    expect(f.controller.currentModel()).toBe(models[0]);
    expect(f.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(f.scope.pendingMessages).toHaveLength(0);
    expect(f.scope.emitReadyCodexTurns).toHaveBeenCalledExactlyOnceWith([f.turn]);
  });
});
