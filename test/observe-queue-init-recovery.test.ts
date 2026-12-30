import { describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { decideRawInputSubmissionReconciliation } from '../src/services/queued-activation-reconcile.js';
import { inputForcesSerialTurn } from '../src/utils/pending-input-queue.js';
import { CodexRunnerFreshnessInputQueue, type CodexRunnerFreshnessState } from '../src/services/codex-runner-freshness.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

const T0 = 1_700_000_001_000;
const noop = () => {};
type Scope = Record<string, any>;

function installQueueFunctions(scope: Scope): void {
  scope.workerQueueStateKey = loadWorkerFunction('workerQueueStateKey', scope);
  scope.workerQueueState = loadWorkerFunction('workerQueueState', scope);
  scope.publishWorkerQueueState = loadWorkerFunction('publishWorkerQueueState', scope);
}

function makeInitHarness(overrides: Scope = {}) {
  const sent: any[] = [];
  const pendingMessages: any[] = [];
  const scope: Scope = {
    WORKFLOW_NODE_SESSION_ENV: 'BOTMUX_WORKFLOW_NODE_SESSION',
    lastInitConfig: null,
    initHandoffRejectedTurnId: undefined,
    captureTurnFailureDiagnostics: false,
    workerSessionEventScope: undefined,
    sessionId: '',
    isOrdinaryImTurnId: (id?: string) => Boolean(id?.startsWith('om_')),
    receiveOrdinaryImTurn: () => 'new',
    acknowledgeTurnInputCommitted: noop,
    resetFollowUpReplyStateForInit: noop,
    resetFoldBackgroundUpdatesStateForInit: noop,
    antigravityQuotaState: { restore: noop },
    kimiCacheExpiryAutoCompact: false,
    configureTraexAutoModel: noop,
    isCodexAppCliId: (id?: string) => id === 'codex-app',
    isCodexFamilyCliId: (id?: string) => ['codex', 'codex-app', 'traex', 'coco'].includes(id ?? ''),
    codexAppTurnLiveness: { retimeout: noop },
    applyCodexInstanceEnv: noop,
    codexUpgradeTimer: {},
    initialInputOwnershipPending: false,
    activeRestartAttemptId: undefined,
    seedInitTurnTerminals: noop,
    initializeFinalOutputHandoff: noop,
    restoreMissingFinalNotices: noop,
    applyInitFinalOutputBackpressure: noop,
    refreshTerminalWriteToken: noop,
    refreshTerminalCardViewToken: noop,
    applySessionOwnerEnv: noop,
    setDefaultLocale: noop,
    registerPromptOverrideResolver: noop,
    sessionStore: { init: noop },
    sessionLarkTransportEnabled: () => false,
    config: { daemon: { backendType: 'tmux' }, web: { workerHost: '127.0.0.1' } },
    resolveRenderDimensions: () => ({ cols: 160, rows: 50 }),
    log: noop,
    setCaptureIdentity: noop,
    rememberTurnLinkRefMode: noop,
    reserveActiveTurn: noop,
    markTurnExecutionStart: noop,
    writeCliPidMarker: noop,
    publishSandboxRelayCapability: noop,
    backendSupportsWebTerminal: () => false,
    isWorkflowWorker: () => false,
    startScreenUpdates: noop,
    startStuckDetector: noop,
    startIdleSpinDetector: noop,
    orchestrateCodexRpcInit: async () => ({ engaged: false, queuePrompt: true, abortSpawn: false }),
    sandboxEnabled: () => false,
    spawnCli: async () => {},
    traexAutoModelRuntimeEligible: () => false,
    publishActiveRuntime: noop,
    prepareCodexNativeTitleGeneration: async () => {},
    codexRpcEngine: undefined,
    deferredFreshRpcTurn: undefined,
    pendingAmbiguousFreshRpcActivation: undefined,
    lastSpawnDeferInitialPrompt: true,
    lastSpawnPersistentReattach: true,
    lastSpawnQueuedInitialPrompt: undefined,
    lastSpawnQueuedInitialPromptLogicalContent: undefined,
    lastSpawnArgvDurableInitialPrompt: false,
    lastSpawnArgvDurableInitialPromptSubmission: undefined,
    cliAdapter: { passesInitialPromptViaArgs: false },
    codexBridgeFallbackActive: () => false,
    codexAppRecoveredDispatches: [],
    codexAppGenerationCommits: [],
    codexAppTurnDispatchQueue: { restore: noop },
    takeUnsentInputsFromPredecessor: () => [],
    remoteRunnerRecoveredTurnIdentity: undefined,
    reattachOpenTurnGate: true,
    activeTurnAuthority: new ActiveTurnAuthority(),
    shouldQueueInitialPrompt: ({ hasPrompt }: { hasPrompt: boolean }) => hasPrompt,
    inputForcesSerialTurn,
    spawnCliReconciledActivationToken: undefined,
    pendingMessages,
    pendingAdoptMessages: [],
    pendingRawInputs: [],
    persistCliSessionId: noop,
    markActiveTurnStarted: noop,
    deferTurnInputCommitUntilSubmission: () => false,
    initPromptMaterialized: false,
    isPromptReady: false,
    flushPending: noop,
    send: (message: any) => sent.push(message),
    publishedWorkerQueueState: '',
    writeToken: 'wt',
    viewToken: 'vt',
    cardViewToken: 'cvt',
    capturedSpawnCommand: undefined,
    readSendMarkers: () => [],
    currentBotmuxTurnId: undefined,
    currentBotmuxDispatchAttempt: undefined,
    acknowledgeQueuedActivationToken: () => true,
    CliSpawnSupersededError: class CliSpawnSupersededError extends Error {},
    sendFatalWorkerErrorAndExit: async (error: unknown) => { throw error; },
    backend: { isReattach: true },
    cliSpawnGeneration: 2,
    ...overrides,
  };
  scope.initializeWorkerSessionContract = loadWorkerFunction('initializeWorkerSessionContract', scope);
  installQueueFunctions(scope);
  return { scope, sent, pendingMessages, handleInit: loadWorkerMessageHandler('init', scope) };
}

describe('worker queue telemetry during init and recovery', () => {
  it('stays silent before initial inputs materialize, then publishes their real count and oldest timestamp', async () => {
    let releaseSpawn: (() => void) | undefined;
    let spawnStarted = false;
    let restoredLoads = 0;
    const restored = { content: 'restored queued input', turnId: 'om_restored', enqueuedAt: T0 };
    const h = makeInitHarness({
      spawnCli: async () => {
        spawnStarted = true;
        await new Promise<void>(resolve => { releaseSpawn = resolve; });
      },
      takeUnsentInputsFromPredecessor: () => { restoredLoads += 1; return [restored]; },
    });
    const initPromise = h.handleInit({
      type: 'init', sessionId: 'sess-init-stall', chatId: 'oc', rootMessageId: 'om_root',
      workingDir: '/tmp', cliId: 'claude-code', backendType: 'tmux', prompt: 'opening input',
      resume: true, larkAppId: 'app', larkAppSecret: '',
    });
    for (let index = 0; index < 20 && !spawnStarted; index++) await Promise.resolve();
    expect(spawnStarted).toBe(true);

    // Model a timer tick while the opening and restored inputs are not yet queued.
    h.scope.publishWorkerQueueState();
    expect(h.sent.filter(message => message.type === 'worker_queue_state')).toEqual([]);
    expect(h.pendingMessages).toHaveLength(0);
    expect(restoredLoads).toBe(0);

    if (!releaseSpawn) throw new Error('spawnCli did not install its release');
    releaseSpawn();
    await initPromise;
    expect(h.scope.initPromptMaterialized).toBe(true);
    h.scope.publishWorkerQueueState();
    expect(h.sent.filter(message => message.type === 'worker_queue_state').at(-1)).toEqual({
      type: 'worker_queue_state', pendingCount: 2, oldestEnqueuedAt: T0,
    });
  });

  it('preserves enqueuedAt when accepted Codex App ledger entries are reconstructed', async () => {
    const recovered = {
      dispatchId: 'dispatch-accepted-1', turnId: 'turn-accepted-1', state: 'accepted',
      content: 'accepted queued input', enqueuedAt: T0,
    };
    const h = makeInitHarness({ codexAppRecoveredDispatches: [recovered] });
    await h.handleInit({
      type: 'init', sessionId: 'sess-accepted-recovery', chatId: 'oc', rootMessageId: 'om_root',
      workingDir: '/tmp', cliId: 'codex-app', backendType: 'tmux', prompt: '',
      resume: true, cliSessionId: 'thread-fake', larkAppId: 'app', larkAppSecret: '',
      codexAppRecoveredDispatches: [recovered],
    });

    expect(h.pendingMessages).toHaveLength(1);
    expect(h.pendingMessages[0].enqueuedAt).toBe(T0);
    h.scope.publishWorkerQueueState();
    expect(h.scope.workerQueueState()).toEqual({ pendingCount: 1, oldestEnqueuedAt: T0 });
    expect(h.sent.filter(message => message.type === 'worker_queue_state').at(-1)).toEqual({
      type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: T0,
    });
  });

  it('defers a stale runner idle until init materializes input, then re-checks readiness once', async () => {
    let releaseSpawn: (() => void) | undefined;
    let spawnStarted = false;
    let freshness: CodexRunnerFreshnessState = 'stale_waiting_idle';
    const markPromptReady = vi.fn();
    const h = makeInitHarness({
      codexRunnerFreshness: freshness,
      markPromptReady,
      spawnCli: async () => {
        spawnStarted = true;
        await new Promise<void>(resolve => { releaseSpawn = resolve; });
      },
    });
    const queue = new CodexRunnerFreshnessInputQueue<string, any>(
      () => freshness,
      next => { freshness = next; },
      () => (h.scope.initPromptMaterialized ? undefined : h.scope.cliSpawnGeneration),
    );
    h.scope.freshnessInputQueue = queue;
    const recovered = {
      dispatchId: 'dispatch-accepted-1', turnId: 'turn-accepted-1', state: 'accepted',
      content: 'accepted queued input', enqueuedAt: T0,
    };

    const initPromise = h.handleInit({
      type: 'init', sessionId: 'sess-deferred-idle', chatId: 'oc', rootMessageId: 'om_root',
      workingDir: '/tmp', cliId: 'codex-app', backendType: 'tmux', prompt: '',
      resume: true, cliSessionId: 'thread-fake', larkAppId: 'app', larkAppSecret: '',
      codexAppRecoveredDispatches: [recovered],
    });
    for (let index = 0; index < 20 && !spawnStarted; index++) await Promise.resolve();
    expect(spawnStarted).toBe(true);

    // The signed idle edge arrives while spawnCli is still pending: it must
    // record the generation without transitioning state or replacing the runner.
    expect(queue.onPromptReady()).toBe('ignore');
    expect(freshness).toBe('stale_waiting_idle');
    expect(queue.takeNormal()).toBeUndefined();

    releaseSpawn!();
    await initPromise;

    expect(h.scope.initPromptMaterialized).toBe(true);
    expect(h.pendingMessages).toHaveLength(1);
    expect(markPromptReady).toHaveBeenCalledTimes(1);
    // The token is consumed exactly once by the init tail; the real readiness
    // re-check (stubbed here) owns the stale -> restarting_fresh transition.
    expect(freshness).toBe('stale_waiting_idle');
    expect(queue.takeDeferredPrompt(h.scope.cliSpawnGeneration)).toBe(false);
    expect(queue.takeNormal()).toBeUndefined();
  });

  it('does not reuse a deferred idle signal after the spawn generation changed', async () => {
    let releaseSpawn: (() => void) | undefined;
    let spawnStarted = false;
    let freshness: CodexRunnerFreshnessState = 'stale_waiting_idle';
    const markPromptReady = vi.fn();
    const h = makeInitHarness({
      codexRunnerFreshness: freshness,
      markPromptReady,
      spawnCli: async () => {
        spawnStarted = true;
        await new Promise<void>(resolve => { releaseSpawn = resolve; });
      },
    });
    const queue = new CodexRunnerFreshnessInputQueue<string, any>(
      () => freshness,
      next => { freshness = next; },
      () => (h.scope.initPromptMaterialized ? undefined : h.scope.cliSpawnGeneration),
    );
    h.scope.freshnessInputQueue = queue;

    const initPromise = h.handleInit({
      type: 'init', sessionId: 'sess-deferred-gen-change', chatId: 'oc', rootMessageId: 'om_root',
      workingDir: '/tmp', cliId: 'codex-app', backendType: 'tmux', prompt: '',
      resume: true, cliSessionId: 'thread-fake', larkAppId: 'app', larkAppSecret: '',
    });
    for (let index = 0; index < 20 && !spawnStarted; index++) await Promise.resolve();
    expect(queue.onPromptReady()).toBe('ignore');

    // A concurrent restart owns the new generation before init finishes.
    h.scope.cliSpawnGeneration = 3;
    releaseSpawn!();
    await initPromise;

    expect(markPromptReady).not.toHaveBeenCalled();
    expect(queue.takeDeferredPrompt(3)).toBe(false);
  });

  it('preserves enqueuedAt through raw reconciliation and operator-authorized replay', async () => {
    const pendingMessages: any[] = [];
    const reports: any[] = [];
    let captured: any;
    let capturedSettlement: any;
    const scope: Scope = {
      lastInitConfig: { cliId: 'claude-code' },
      isCodexAppCliId: (id?: string) => id === 'codex-app',
      decideRawInputSubmissionReconciliation,
      workerSessionEventScope: {
        currentBinding: () => undefined,
        inspectSubmissionGate: () => ({
          canSubmit: false, reason: 'persisted_non_queued', phase: 'reconciling', terminal: false,
        }),
      },
      acknowledgeQueuedActivationToken: () => true,
      sendToPty: vi.fn(() => true),
      unattendedRawInputRefusal: () => undefined,
      redriveRejectedStructuredReady: noop,
      log: noop,
      observeUnconfirmedQueuedActivation: (item: any, opts: any) => {
        captured = item;
        capturedSettlement = opts;
        return false;
      },
      pendingMessages,
      pendingAdoptMessages: [],
      pendingRawInputs: [],
      sessionId: 'sess_raw_handoff',
      initPromptMaterialized: true,
      publishedWorkerQueueState: '',
      lastCompletedQueueHandoffId: undefined,
      send: (message: any) => reports.push(message),
    };
    installQueueFunctions(scope);
    await loadWorkerMessageHandler('raw_input', scope)({
      type: 'raw_input', content: '/compact', turnId: 'om_raw_1',
      queuedActivationToken: 'tok-raw-ambiguous', enqueuedAt: T0,
      queueHandoffId: 'raw-handoff-test',
      followUpContent: 'bundled follow-up', followUpTurnId: 'om_raw_followup',
      followUpEnqueuedAt: T0 + 1_000,
    });
    expect(captured).toBeDefined();
    expect(reports.at(-1)).toEqual({
      type: 'worker_queue_state', pendingCount: 0, oldestEnqueuedAt: null,
      queueHandoffId: 'raw-handoff-test',
    });

    const replayScope: Scope = {
      ...scope,
      unconfirmedQueuedActivations: new Map([[captured.queuedActivationToken, { item: captured, generation: 2 }]]),
      queuedActivationReceipts: { has: () => true, isSettled: () => false, cancel: noop },
      authorizedQueuedActivationReplays: new Map(),
      cliSpawnGeneration: 2,
    };
    const replay = loadWorkerFunction<() => number>('authorizeUnconfirmedQueuedActivationReplay', replayScope);
    expect(replay()).toBe(1);
    expect(captured.enqueuedAt).toBe(T0);
    expect(pendingMessages[0].enqueuedAt).toBe(T0);
    expect(replayScope.workerQueueState()).toEqual({
      pendingCount: 1, oldestEnqueuedAt: T0, queueHandoffId: 'raw-handoff-test',
    });

    // The bundled follow-up is delivered after settlement; it must not be
    // restamped when the raw observer hands it back to the normal input queue.
    capturedSettlement.onSettledExtra({}, noop);
    await Promise.resolve();
    expect(scope.sendToPty).toHaveBeenCalledWith('bundled follow-up', 'om_raw_followup', {
      codexAppInput: undefined,
      enqueuedAt: T0 + 1_000,
      trustedController: undefined,
    });
  });
});
