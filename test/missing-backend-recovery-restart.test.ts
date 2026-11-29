import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { MissingBackendRecovery } from '../src/core/missing-backend-recovery.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { classifyRestartTeardown } from '../src/adapters/backend/destroy-result.js';
import { decideRestartFollowup, restartLaunchSettings, settleDurableTurnForRestart } from '../src/core/restart-followup-policy.js';
import { restartSpendsFreshBudget } from '../src/core/restart-fresh-budget.js';
import { CodexRunnerFreshnessInputQueue } from '../src/services/codex-runner-freshness.js';
import { applyRespawnConfigPatch } from '../src/core/respawn-config-patch.js';
import { appendUnsentInputs, saveUnsentInputs, settleTakenUnsentInputs } from '../src/services/unsent-input-journal.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });
function harness(timeoutMs = 5000) {
  const sessionId = `missing-backend-${randomUUID()}`;
  let freshness: any = 'current';
  const queue = new CodexRunnerFreshnessInputQueue<any, any>(() => freshness, state => { freshness = state; });
  const writes: string[] = [], notifications: any[] = [], events: string[] = [];
  const scope: any = {
    sessionId, lastInitConfig: { cliId: 'traex', sessionId, cliSessionId: 'native-1', workingDir: '/tmp', persistentBackendTarget: { backendType: 'tmux', sessionName: TmuxBackend.sessionName(sessionId) } },
    backend: null, cliAdapter: { id: 'traex' }, cliSpawnGeneration: 1, cliRestartEpoch: 0, cliRestartInProgress: false, replacementSpawnInProgress: false,
    tmuxRestartTimer: null, codexAutoUpgrade: undefined, activeRestartAttemptId: undefined, closeRequested: false, fatalWorkerErrorPending: false,
    effectiveBackendType: 'tmux', initPromptMaterialized: true, initialInputOwnershipPending: false, rawInputRestartGate: false,
    isWorkflowWorker: () => false, isCodexAppCliId: () => false, codexRpcEngine: null, durableTurnInFlight: false,
    inflightInputs: new InflightInputTracker(), currentBotmuxTurnId: undefined, cliSubmissionInFlight: null, isFlushing: false,
    queuedActivationReceipts: { size: () => 0, clear() {} }, pendingMessages: queue.normal, pendingRawInputs: queue.raw, freshnessInputQueue: queue,
    TmuxBackend, probePersistentBackendTarget: vi.fn(() => 'exists'),
    consecutiveInWorkerRestarts: 0, lastCliExitServerReplaced: false, intentionallyRetiredBackends: new WeakSet(),
    isPromptReady: true, submitFailureChains: new Map(), inputDeliveryEvidence: new Map(),
    restartSpendsFreshBudget, classifyRestartTeardown, isRemoteBackendType: () => false, decideRestartFollowup, restartLaunchSettings, settleDurableTurnForRestart,
    tmuxRestartJitterMs: () => 50, stopOwnedSessionScope: vi.fn(() => events.push('scope-stopped')), revokeManagedTurnOriginForRestart: vi.fn(),
    startScreenUpdates: vi.fn(), startStuckDetector: vi.fn(), adoptPendingLaunchConvergence: vi.fn(),
    codexRpcEligible: () => false, sandboxEnabled: () => false, traexAutoModelRuntimeEligible: () => false,
    prepareCodexNativeTitleGeneration: vi.fn(async () => {}), settleRestartAttemptOnReady: vi.fn(),
    releaseRawInputRestartGate: vi.fn(), sendFatalWorkerErrorAndExit: vi.fn(async () => { scope.fatalWorkerErrorPending = true; }),
    CliSpawnSupersededError: class extends Error {}, log: (text: string) => events.push(text), send: vi.fn(),
    rememberTurnLinkRefMode: vi.fn(), inputForcesSerialTurn: () => false, activeTurnAuthority: { snapshot: () => undefined },
    cancelledQueuedTurnIds: new Set(), coalescePendingScheduledInputs: vi.fn(),
    handOverFailedTurnRewind: vi.fn(), predecessorUnsentInputsTaken: false, appendedUnsentInputs: new WeakSet(), restoredUnsentInputs: new Set(),
    appendUnsentInputs, saveUnsentInputs, settleTakenUnsentInputs, join,
    applyWorkerLaunchModel: vi.fn(), applyRespawnConfigPatch,
    foldRestartIntoWindow: vi.fn(() => 'adopt'),
  };
  scope.unsentInputJournalPath = loadWorkerFunction('unsentInputJournalPath', scope);
  scope.saveUnsentInputsForSuccessor = loadWorkerFunction('saveUnsentInputsForSuccessor', scope);
  scope.killCli = vi.fn((opts: any) => { events.push('kill'); scope.backend = null; scope.cliSpawnGeneration++; scope.isPromptReady = false; if (!opts.preservePending) queue.normal.length = 0; });
  scope.spawnCli = vi.fn(async (cfg: any) => { events.push(`spawn:${cfg.model ?? 'default'}`); scope.cliSpawnGeneration++; scope.backend = { replacement: true }; scope.isPromptReady = true; });
  scope.flushPending = vi.fn(async () => { if (!scope.cliRestartInProgress && scope.isPromptReady && scope.backend) { for (let item; (item = queue.takeNormal()); ) writes.push(item.turnId); } });
  scope.restartCliProcess = loadWorkerFunction('restartCliProcess', scope);
  scope.recoverMissingBackend = loadWorkerFunction('recoverMissingBackend', scope);
  scope.missingBackendRecoverySnapshot = loadWorkerFunction('missingBackendRecoverySnapshot', scope);
  const controller = new MissingBackendRecovery({ snapshot: scope.missingBackendRecoverySnapshot, recover: scope.recoverMissingBackend, unavailable: () => notifications.push({ time: Date.now(), generation: scope.cliSpawnGeneration, restarting: scope.cliRestartInProgress, queue: queue.normal.map(item => item.turnId) }) }, { graceMs: 10, retryMs: 10, timeoutMs });
  scope.missingBackendRecovery = controller;
  scope.requestMissingBackendRecovery = loadWorkerFunction('requestMissingBackendRecovery', scope);
  const input = loadWorkerFunction<(text: string, turn: string) => boolean>('sendToPty', scope);
  const restartMessage = loadWorkerMessageHandler('restart', scope);
  return { scope, controller, input, restartMessage, queue, writes, notifications, events };
}

async function advanceUntil(done: () => boolean): Promise<void> {
  for (let elapsed = 0; !done() && elapsed < 10_000; elapsed += 10) {
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(done()).toBe(true);
}

describe('missing backend recovery across the real restart continuation', () => {
  it('preserves FIFO through a slow replacement while periodic inputs arrive; one launch and one delivery each', async () => {
    const h = harness(); let release!: () => void;
    h.scope.spawnCli.mockImplementationOnce(async () => { h.scope.cliSpawnGeneration++; await new Promise<void>(r => { release = r; }); h.scope.backend = {}; h.scope.isPromptReady = true; });
    h.input('initial', 'om_0'); await advanceUntil(() => typeof release === 'function');
    for (let i = 1; i <= 150; i++) { h.input(`periodic-${i}`, `om_${i}`); await vi.advanceTimersByTimeAsync(1); }
    expect(h.scope.spawnCli).toHaveBeenCalledTimes(1); expect(h.writes).toEqual([]);
    release(); await advanceUntil(() => h.writes.length === 151);
    expect(h.writes).toEqual(Array.from({ length: 151 }, (_, i) => `om_${i}`));
    expect(h.notifications).toEqual([]); h.controller.dispose();
  });
  it('manual close during jitter retires recovery without spawning or notifying', async () => {
    const h = harness(); h.input('initial', 'om_0'); await vi.advanceTimersByTimeAsync(10);
    h.scope.closeRequested = true; await vi.advanceTimersByTimeAsync(6000);
    expect(h.scope.spawnCli).not.toHaveBeenCalled(); expect(h.notifications).toEqual([]); expect(h.writes).toEqual([]); h.controller.dispose();
  });
  it('a manual restart/config change in the window converges to current model without a second spawn', async () => {
    const h = harness(); h.input('initial', 'om_0'); await vi.advanceTimersByTimeAsync(10);
    await h.restartMessage({ type: 'restart', model: 'updated-model', attemptId: 'manual-restart' });
    await advanceUntil(() => h.writes.length === 1);
    expect(h.scope.spawnCli).toHaveBeenCalledTimes(1); expect(h.scope.spawnCli.mock.calls[0][0].model).toBe('updated-model'); expect(h.writes).toEqual(['om_0']); expect(h.notifications).toEqual([]); h.controller.dispose();
  });
  it('persists accepted unwritten inputs if replacement fails after kill', async () => {
    const h = harness(); h.scope.spawnCli.mockRejectedValueOnce(new Error('late launch failure'));
    h.input('first', 'om_first'); h.input('second', 'om_second'); await advanceUntil(() => h.scope.sendFatalWorkerErrorAndExit.mock.calls.length === 1);
    expect(h.scope.killCli).toHaveBeenCalledTimes(1); expect(h.scope.sendFatalWorkerErrorAndExit).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(h.scope.unsentInputJournalPath(), 'utf8')).inputs.map((item: any) => item.turnId)).toEqual(['om_first', 'om_second']);
    expect(h.writes).toEqual([]); h.controller.dispose();
  });
  it.each(['remote', 'adopt', 'uncertain-write', 'durable', 'activation'])('preserves %s owned queue without executing any replacement', async kind => {
    const h = harness();
    if (kind === 'remote') h.scope.effectiveBackendType = 'remote-runner';
    if (kind === 'adopt') h.scope.lastInitConfig.adoptMode = true;
    if (kind === 'uncertain-write') h.scope.inflightInputs.onWrite({ content: 'already-written', turnId: 'om_live' });
    if (kind === 'durable') h.queue.normal.push({ content: 'durable', turnId: 'durable', dispatchAttempt: 3 });
    if (kind === 'activation') h.scope.queuedActivationReceipts.size = () => 1;
    h.input('ordinary followup', 'om_new'); await vi.advanceTimersByTimeAsync(6000);
    expect(h.scope.spawnCli).not.toHaveBeenCalled(); expect(h.scope.probePersistentBackendTarget).not.toHaveBeenCalled(); expect(h.notifications).toHaveLength(1); expect(h.queue.normal.some(item => item.turnId === 'om_new')).toBe(true); h.controller.dispose();
  });
  it('does not notify from the old deadline after a successor owns the restart epoch', async () => {
    const h = harness(1000); let releaseOld!: () => void;
    h.scope.spawnCli.mockImplementationOnce(async () => { h.scope.cliSpawnGeneration++; await new Promise<void>(r => { releaseOld = r; }); });
    h.input('initial', 'om_0'); await advanceUntil(() => typeof releaseOld === 'function');
    // The existing cancellation ownership seam settles the superseded restart.
    // Its Promise continuation is deliberately delayed by the current callback stack.
    h.scope.cliRestartEpoch++; h.scope.cliSpawnGeneration++; h.scope.cliRestartInProgress = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.notifications).toEqual([]);
    releaseOld(); await vi.advanceTimersByTimeAsync(1); h.controller.dispose();
  });
  it('does not revive a retiring worker while RPC teardown is awaiting', async () => {
    const h = harness(); let releaseShutdown!: () => void;
    Object.assign(h.scope, {
      stopScreenshotLoop: vi.fn(),
      codexRpcEngine: { stop: vi.fn(), stopAndWait: vi.fn(() => new Promise<boolean>(r => { releaseShutdown = () => r(true); })) },
      clearRpcEnginePidMarker: vi.fn(), codexBridgeQueue: { peek: () => [] }, stopStructuredStartGraceRecheck: vi.fn(),
      settleTraexLeasesForShutdown: vi.fn(async () => {}),
      handsCliPidMarkerToSuccessor: () => false,
      cleanup: () => h.controller.dispose(),
      process: { env: process.env, exit: vi.fn() },
    });
    h.scope.stopCodexRpcEngine = loadWorkerFunction('stopCodexRpcEngine', h.scope);
    const shutdown = loadWorkerFunction('shutdownWorkerForParentExitImpl', h.scope);
    h.input('initial', 'om_0'); await vi.advanceTimersByTimeAsync(5);
    const exiting = shutdown('operator daemon restart');
    expect(h.scope.codexRpcEngine).toBeUndefined();
    await vi.advanceTimersByTimeAsync(595);
    expect(h.scope.spawnCli).not.toHaveBeenCalled(); expect(h.writes).toEqual([]);
    h.input('arrived during shutdown', 'om_after'); await vi.advanceTimersByTimeAsync(100);
    expect(h.scope.spawnCli).not.toHaveBeenCalled();
    releaseShutdown(); await exiting;
    expect(JSON.parse(readFileSync(h.scope.unsentInputJournalPath(), 'utf8')).inputs.map((item: any) => item.turnId)).toEqual(['om_0', 'om_after']);
    expect(h.scope.process.exit).toHaveBeenCalledWith(0);
  });
  it('lets replacement-exit follow-up finish before deciding whether recovery failed', async () => {
    const h = harness(); h.scope.prepareCodexNativeTitleGeneration.mockImplementationOnce(async () => { h.scope.backend = null; h.scope.isPromptReady = false; });
    h.input('initial', 'om_0'); await vi.advanceTimersByTimeAsync(600);
    await advanceUntil(() => h.writes.length === 1);
    expect(h.scope.spawnCli).toHaveBeenCalledTimes(2); expect(h.writes).toEqual(['om_0']); expect(h.notifications).toEqual([]); h.controller.dispose();
  });
  it('preserves ordinary inputs when a replacement-exit follow-up fails', async () => {
    const h = harness();
    h.scope.sessionId = `followup-failure-${randomUUID()}`;
    h.scope.lastInitConfig.sessionId = h.scope.sessionId;
    h.scope.lastInitConfig.persistentBackendTarget.sessionName = TmuxBackend.sessionName(h.scope.sessionId);
    h.scope.prepareCodexNativeTitleGeneration.mockImplementationOnce(async () => { h.scope.backend = null; h.scope.isPromptReady = false; });
    h.scope.spawnCli.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('follow-up launch failed'));
    Object.assign(h.scope, {
      process: { env: process.env, exit: vi.fn() },
      sendAndFlush: vi.fn(async () => {}), chatSafeFatalErrorMessage: (error: any) => error.message,
      sandboxNamespaceDiagnosis: () => undefined, stopOwnedProcessesForTraexSettlement: vi.fn(async () => true),
      settleTraexLeasesForShutdown: vi.fn(async () => {}),
      RuntimeReservationExpiredError: class extends Error {}, RuntimeReservationRefusedError: class extends Error {},
    });
    h.scope.sendFatalWorkerErrorAndExit = loadWorkerFunction('sendFatalWorkerErrorAndExit', h.scope);
    h.input('accepted before recovery', 'om_preserve_me');
    await advanceUntil(() => h.scope.process.exit.mock.calls.length > 0);
    expect(h.scope.process.exit).toHaveBeenCalledWith(1);
    expect(h.queue.normal.map(item => item.turnId)).toEqual(['om_preserve_me']);
    expect(JSON.parse(readFileSync(h.scope.unsentInputJournalPath(), 'utf8')).inputs.map((item: any) => item.turnId)).toEqual(['om_preserve_me']); expect(h.writes).toEqual([]);
    h.controller.dispose();
  });

  it('rejects new arrivals while fatal error delivery awaits its acknowledgement', async () => {
    const h = harness(); let releaseError!: () => void;
    h.scope.prepareCodexNativeTitleGeneration.mockImplementationOnce(async () => { h.scope.backend = null; h.scope.isPromptReady = false; });
    h.scope.spawnCli.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('follow-up launch failed'));
    Object.assign(h.scope, {
      process: { env: process.env, exit: vi.fn() },
      sendAndFlush: vi.fn((message: any) => message.type === 'error' ? new Promise<void>(r => { releaseError = r; }) : Promise.resolve()),
      chatSafeFatalErrorMessage: (error: any) => error.message,
      sandboxNamespaceDiagnosis: () => undefined,
      stopOwnedProcessesForTraexSettlement: vi.fn(async () => { h.scope.closeRequested = true; return true; }),
      settleTraexLeasesForShutdown: vi.fn(async () => {}),
      RuntimeReservationExpiredError: class extends Error {}, RuntimeReservationRefusedError: class extends Error {},
    });
    h.scope.sendFatalWorkerErrorAndExit = loadWorkerFunction('sendFatalWorkerErrorAndExit', h.scope);
    h.input('accepted before recovery', 'om_before');
    await advanceUntil(() => typeof releaseError === 'function');
    expect(h.scope.fatalWorkerErrorPending).toBe(true);
    expect(h.scope.process.exit).not.toHaveBeenCalled();
    expect(h.input('arrived during error flush', 'om_during_error_flush')).toBe(false);
    releaseError(); await advanceUntil(() => h.scope.process.exit.mock.calls.length > 0);
    const saved = JSON.parse(readFileSync(h.scope.unsentInputJournalPath(), 'utf8')).inputs.map((item: any) => item.turnId);
    expect(h.scope.process.exit).toHaveBeenCalledWith(1);
    expect(saved).toEqual(['om_before']);
    expect(h.queue.normal.map(item => item.turnId)).toEqual(['om_before']);
    h.controller.dispose();
  });

});
