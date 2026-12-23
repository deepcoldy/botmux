import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { chatSafeFatalErrorMessage } from '../src/core/startup-failure-reason.js';
import { bridgeSpecFor } from '../src/adapters/cli/registry.js';
import { drainTraexRollout } from '../src/services/traex-transcript.js';
import {
  hasInterruptedWork,
  mergeInterruptedWork,
  structuredTurnOpen,
  transcriptTailOffset,
  withoutReportedTasks,
} from '../src/services/restart-interruption.js';
import { applyRespawnConfigPatch, respawnConfigPatchFromMessage } from '../src/core/respawn-config-patch.js';
import { applyWorkerLaunchModel, takeCodexModelPinApply } from '../src/core/worker-launch-model.js';
import { classifyMergedRestart, restartLaunchSettings, settleDurableTurnForRestart } from '../src/core/restart-followup-policy.js';
import { isRemoteBackendType } from '../src/core/persistent-backend.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { withFileLockSync } from '../src/utils/file-lock.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { buildSessionChildEnv } from '../src/core/env-policy.js';
import { applySessionTagPathEnv } from '../src/core/session-tag-env.js';
import { protectedHttpEgressPolicyDigest } from '../src/core/protected-http-egress.js';
import {
  protectedHttpEgressAuthTokenPath,
  startSessionProtectedHttpEgressHost,
  type SessionProtectedHttpEgressHost,
} from '../src/core/protected-http-egress-host.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { isOrdinaryImTurnId } from '../src/core/ordinary-im-turn.js';
import { turnFailureDiagnostics } from '../src/services/turn-failure-diagnostics.js';

describe('worker restart — drain reliable terminal before ambiguous emit', () => {
  function drainHarness(reliableTurnTerminal: boolean | undefined) {
    const calls: string[] = [];
    const scope: Record<string, unknown> = {
      cliAdapter: { reliableTurnTerminal },
      bridgeJsonlPath: '/session/bridge.jsonl',
      codexBridgeFallbackActive: () => true,
      bridgeDrainAndMaybeEmit: () => { calls.push('claude transcript'); },
      codexBridgeDrainAndMaybeEmit: (opts: unknown) => { calls.push(`codex bridge ${JSON.stringify(opts)}`); },
      log: vi.fn(),
    };
    const drain = loadWorkerFunction<() => void>('drainReliableTerminalBeforeInterrupt', scope);
    return { calls, drain, scope };
  }

  it('drains only reliable-terminal CLIs, transcript first and Codex without an idle signal', () => {
    const unreliable = drainHarness(undefined);
    unreliable.drain();
    expect(unreliable.calls).toEqual([]);

    const reliable = drainHarness(true);
    reliable.drain();
    expect(reliable.calls).toEqual(['claude transcript', 'codex bridge {"signalIdle":false}']);
  });

  it('skips inactive bridges and keeps draining when one bridge throws', () => {
    const h = drainHarness(true);
    h.scope.bridgeJsonlPath = undefined;
    h.drain();
    expect(h.calls).toEqual(['codex bridge {"signalIdle":false}']);

    const failing = drainHarness(true);
    failing.scope.bridgeDrainAndMaybeEmit = () => { throw new Error('torn jsonl'); };
    expect(() => failing.drain()).not.toThrow();
    expect(failing.calls).toEqual(['codex bridge {"signalIdle":false}']);
  });

  // 源码结构护栏(K3)：restart IPC 分支与 CLI onExit 回调都在 worker.ts 巨型闭包里，
  // 没有可执行的 seam。PR #507 P1：restart 分支绕过 drain 直接 emit 'ambiguous'，
  // 把「kill 前刚完成、watcher 未消费」的 durable turn 误标 ambiguous → 同 key 可重派 →
  // 外部副作用执行两次。这里只钉「两条 ambiguous 路径都先调用共享 drain helper」。
  it('both durable-ambiguous paths call the shared drain helper before emitting', () => {
    const workerSource = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
    const restartStart = workerSource.indexOf("case 'restart':");
    const restartCase = workerSource.slice(restartStart, workerSource.indexOf("case 'expire_durable_turn':", restartStart));
    const settleCall = restartCase.slice(restartCase.indexOf('settleDurableTurnForRestart({'));
    expect(restartStart).toBeGreaterThanOrEqual(0);
    expect(settleCall.slice(0, settleCall.indexOf('emitAmbiguous'))).toContain('drainReliableTerminalBeforeInterrupt()');

    const exitAmbiguous = workerSource.search(/'ambiguous',\s*'cli_exit'/);
    expect(exitAmbiguous).toBeGreaterThan(0);
    expect(workerSource.slice(exitAmbiguous - 800, exitAmbiguous)).toContain('drainReliableTerminalBeforeInterrupt()');
  });

  it('fatal error fails both the owning and a pending folded restart attempt before reporting the error', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const scope: Record<string, unknown> = {
      fatalWorkerErrorPending: false,
      currentBotmuxTurnId: 'om_turn',
      currentBotmuxDispatchAttempt: 2,
      activeRestartAttemptId: 'owner-attempt',
      pendingLaunchConvergence: { attemptId: 'folded-attempt', requested: {} },
      sendAndFlush: vi.fn(async (msg: Record<string, unknown>) => { sent.push(msg); }),
      log: vi.fn(),
      chatSafeFatalErrorMessage,
      sandboxNamespaceDiagnosis: () => undefined,
      process: { exit: vi.fn() },
    };
    const fatal = loadWorkerFunction<(err: unknown) => Promise<void>>('sendFatalWorkerErrorAndExit', scope);

    await fatal(new Error('spawn exploded'));
    expect(sent).toEqual([
      { type: 'restart_result', attemptId: 'folded-attempt', status: 'failed', category: 'spawn_failed' },
      { type: 'restart_result', attemptId: 'owner-attempt', status: 'failed', category: 'spawn_failed' },
      { type: 'error', message: 'spawn exploded', turnId: 'om_turn', dispatchAttempt: 2 },
    ]);
    expect(scope.pendingLaunchConvergence).toBeUndefined();
    expect(scope.activeRestartAttemptId).toBeUndefined();
    expect((scope.process as { exit: ReturnType<typeof vi.fn> }).exit).toHaveBeenCalledWith(1);

    await fatal(new Error('again'));
    expect(sent).toHaveLength(3);
  });
});

describe('Worker TraeX restart interruption scan', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  const beforeMs = Date.parse('2026-01-01T00:00:10Z');
  function row(type: string, turnId: string, seconds: number) {
    const payload = type === 'user_message' ? { type, turn_id: turnId, message: `ask ${turnId}` }
      : { type, turn_id: turnId, last_agent_message: 'done', duration_ms: 1000 };
    return JSON.stringify({ type: 'event_msg', timestamp: `2026-01-01T00:00:${String(seconds).padStart(2, '0')}Z`, payload }) + '\n';
  }
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'worker-restart-scan-'));
    roots.push(root);
    const path = join(root, 'rollout-2026-01-01T00-00-00-00000000-0000-7000-8000-000000000555.jsonl');
    const scope = { restartInterruptionScanBeforeMs: beforeMs, lastInitConfig: { cliId: 'traex' },
      pendingRestartInterruption: undefined, reportedInterruptedTaskIds: new Set<string>(),
      transcriptTailOffset, bridgeSpecFor, structuredBridgeIs: () => false, drainTraexRollout,
      structuredTurnOpen, mergeInterruptedWork, withoutReportedTasks, hasInterruptedWork, log: vi.fn() };
    const scan = loadWorkerFunction<(path: string, family: 'structured') => void>('scanRestartInterruption', scope);
    return { path, scope, scan: () => scan(path, 'structured') };
  }

  it('finds an already-consumed open turn after a completed predecessor', () => {
    const f = fixture();
    writeFileSync(f.path, row('user_message', 'first', 1) + row('task_complete', 'first', 2) + row('user_message', 'next', 3));
    const live = drainTraexRollout(f.path, 0);
    expect(live.events.filter(event => event.kind === 'user').map(event => event.sourceTurnId)).toEqual(['first', 'next']);
    f.scan();
    expect(f.scope.pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });
    expect(f.scope.restartInterruptionScanBeforeMs).toBeUndefined();
  });

  it('does not consume an unread user boundary needed by the live bridge', () => {
    const f = fixture();
    const prefix = row('user_message', 'first', 1) + row('task_complete', 'first', 2);
    writeFileSync(f.path, prefix);
    const previous = drainTraexRollout(f.path, 0);
    writeFileSync(f.path, prefix + row('user_message', 'next', 3));
    f.scan();
    expect(f.scope.pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });
    expect(drainTraexRollout(f.path, previous.newOffset).events.filter(event => event.kind === 'user')
      .map(event => event.sourceTurnId)).toEqual(['next']);
  });

  it('recognizes activity when the bounded tail starts inside an open turn', () => {
    const f = fixture();
    writeFileSync(f.path, JSON.stringify({ type: 'history_mutation', timestamp: '2026-01-01T00:00:03Z',
      payload: { operation: 'append', turn_id: 'next', items: [
        { type: 'function_call', call_id: 'read-next', name: 'read_file', arguments: '{"path":"src/a.ts"}' },
      ] } }) + '\n');
    f.scan();
    expect(f.scope.pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });
  });

  it('keeps other structured CLIs on their configured bridge reader', () => {
    const f = fixture();
    writeFileSync(f.path, '');
    f.scope.lastInitConfig.cliId = 'codex';
    const drain = vi.fn(() => ({ events: [{ kind: 'user', timestampMs: beforeMs - 1 }], newOffset: 0 }));
    f.scope.bridgeSpecFor = vi.fn(() => ({ drain }) as any);
    f.scope.drainTraexRollout = vi.fn(() => { throw new Error('TraeX reader must not handle Codex'); });
    f.scan();
    expect(f.scope.pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });
    expect(drain).toHaveBeenCalledWith(f.path, 0, { adoptMode: false, state: undefined });
    expect(f.scope.drainTraexRollout).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'completed successor', next: row('user_message', 'next', 3) + row('task_complete', 'next', 4) },
    { name: 'successor belonging to the new process', next: row('user_message', 'next', 11) },
  ])('leaves $name without an interruption', ({ next }) => {
    const f = fixture();
    writeFileSync(f.path, row('user_message', 'first', 1) + row('task_complete', 'first', 2) + next);
    drainTraexRollout(f.path, 0);
    f.scan();
    expect(f.scope.pendingRestartInterruption).toBeUndefined();
  });
});

describe('worker message crash-park replyDelivery patch', () => {
  async function runRecoveryMessage(parked: boolean) {
    const lastInitConfig = {
      cliId: 'claude-code', workingDir: '/repo', adoptMode: false,
      replyDelivery: 'send' as const, startupCommands: ['/effort old'], launchShell: 'zsh',
    };
    const scope: Record<string, unknown> = {
      lastInitConfig,
      restoredDeploymentTurnId: undefined,
      applyWorkerLaunchModel: vi.fn(),
      backend: parked ? null : {},
      crashDiagnosticStopped: parked,
      applyRespawnConfigPatch,
      respawnConfigPatchFromMessage,
      finalHandoffAdmissionEnabled: false,
      isOrdinaryImTurnId: () => true,
      receiveOrdinaryImTurn: () => 'committed',
      acknowledgeTurnInputCommitted: vi.fn(),
      log: vi.fn(),
    };
    await loadWorkerMessageHandler('message', scope)({
      type: 'message', content: 'retry', turnId: 'om_duplicate',
      replyDelivery: 'transcript', startupCommands: ['/effort new'], launchShell: 'bash',
    });
    return lastInitConfig;
  }

  it('applies updated delivery and launch settings when truly parked, and keeps running panes unchanged', async () => {
    expect(await runRecoveryMessage(true)).toMatchObject({
      replyDelivery: 'transcript', startupCommands: ['/effort new'], launchShell: 'bash',
    });
    expect(await runRecoveryMessage(false)).toMatchObject({
      replyDelivery: 'send', startupCommands: ['/effort old'], launchShell: 'zsh',
    });
  });
});

describe('statusline generation across folded restarts', () => {
  let scope: Record<string, any>;

  beforeEach(() => {
    scope = {
      lastInitConfig: { cliId: 'claude-code', model: 'opus', backendType: 'pty' },
      codexAutoUpgrade: undefined,
      effectiveBackendType: 'pty',
      backend: { getChildPid: () => 123 },
      cliRestartInProgress: true,
      tmuxRestartTimer: undefined,
      pendingLaunchConvergence: undefined,
      activeRestartAttemptId: undefined,
      pendingStatuslineLaunchGen: undefined,
      statuslineLaunchGenAtSpawn: { generation: 1, token: 'gen-current' },
      cliSpawnGeneration: 1,
      currentCliCredentialIsolated: false,
      applyWorkerLaunchModel,
      applyRespawnConfigPatch,
      classifyMergedRestart,
      restartLaunchSettings,
      settleDurableTurnForRestart,
      isRemoteBackendType,
      durableTurnInFlight: false,
      inflightInputs: { onTurnComplete: vi.fn() },
      configureTraexAutoModel: vi.fn(),
      restartCliProcess: vi.fn(async () => {}),
      log: vi.fn(),
      send: vi.fn(),
      readProcessStartIdentity: vi.fn(() => 'proc-start'),
      currentBotmuxTurnId: 'turn-current',
      publishSandboxRelayCapability: vi.fn(() => true),
    };
    scope.restartWindowLaunch = restartLaunchSettings(scope.lastInitConfig);
    scope.foldRestartIntoWindow = loadWorkerFunction('foldRestartIntoWindow', scope);
    scope.publishLocalProcessAttestation = loadWorkerFunction('publishLocalProcessAttestation', scope);
  });

  it('refuses an unverified shared restart before changing settings or taking over the active attempt', async () => {
    Object.assign(scope.lastInitConfig, { existingAppServerEndpoint: 'unix:///tmp/server' });
    scope.activeRestartAttemptId = 'prior';
    await loadWorkerMessageHandler('restart', scope)({ type: 'restart', attemptId: 'blocked', model: 'other' });
    expect(scope.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'restart_result', attemptId: 'blocked', status: 'failed', untouched: true,
    }));
    expect(scope.activeRestartAttemptId).toBe('prior');
    expect(scope.lastInitConfig.model).toBe('opus');
    expect(scope.restartCliProcess).not.toHaveBeenCalled();
  });

  it('preserves the legacy adopt config merge before the downstream physical-restart refusal', async () => {
    Object.assign(scope.lastInitConfig, { adoptMode: true });
    scope.cliRestartInProgress = false;
    await loadWorkerMessageHandler('restart', scope)({
      type: 'restart', attemptId: 'adopt-config', model: 'other', startupCommands: ['/effort high'],
    });
    expect(scope.lastInitConfig.model).toBe('other');
    expect(scope.lastInitConfig.startupCommands).toEqual(['/effort high']);
    expect(scope.activeRestartAttemptId).toBe('adopt-config');
    expect(scope.restartCliProcess).toHaveBeenCalledWith('daemon request', expect.objectContaining({
      restartSharedClient: false,
    }));
    expect(scope.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'restart_result', attemptId: 'adopt-config', status: 'failed', untouched: true,
    }));
  });

  it('dispatches a valid shared operator restart with the frozen native binding', async () => {
    Object.assign(scope.lastInitConfig, {
      existingAppServerEndpoint: 'unix:///tmp/server', cliSessionId: 'thread-1',
    });
    scope.cliRestartInProgress = false;
    await loadWorkerMessageHandler('restart', scope)({ type: 'restart', attemptId: 'shared-operator', reason: 'operator' });
    expect(scope.activeRestartAttemptId).toBe('shared-operator');
    expect(scope.restartCliProcess).toHaveBeenCalledWith('daemon request', expect.objectContaining({
      restartSharedClient: true,
    }));
    expect(scope.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'restart_result', attemptId: 'shared-operator', status: 'failed',
    }));
  });

  it('requires an operator reason for a verified shared client even with a bound session', async () => {
    Object.assign(scope.lastInitConfig, {
      existingAppServerEndpoint: 'unix:///tmp/server', cliSessionId: 'thread-1',
    });
    scope.activeRestartAttemptId = 'prior';
    scope.cliRestartInProgress = false;
    for (const message of [
      { type: 'restart', attemptId: 'missing-reason' },
      { type: 'restart', attemptId: 'crash-reason', reason: 'cli_crash' },
    ]) {
      await loadWorkerMessageHandler('restart', scope)(message as any);
    }
    expect(scope.send).toHaveBeenCalledTimes(2);
    for (const attemptId of ['missing-reason', 'crash-reason']) {
      expect(scope.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'restart_result', attemptId, status: 'failed', untouched: true,
      }));
    }
    expect(scope.activeRestartAttemptId).toBe('prior');
    expect(scope.restartCliProcess).not.toHaveBeenCalled();
  });

  it('re-attests the current generation and drops an adopted token when no second spawn occurs', async () => {
    await loadWorkerMessageHandler('restart', scope)({
      type: 'restart', attemptId: 'attempt-folded', model: 'opus', statuslineLaunchGen: 'gen-folded',
    });
    expect(scope.restartCliProcess).not.toHaveBeenCalled();
    expect(scope.pendingStatuslineLaunchGen).toBeUndefined();
    expect(scope.activeRestartAttemptId).toBe('attempt-folded');
    const attestation = scope.send.mock.calls.at(-1)?.[0];
    expect(attestation).toMatchObject({
      type: 'local_process_attestation', cliSpawnGeneration: 1, statuslineLaunchGen: 'gen-current',
    });
    expect(attestation.statuslineLaunchGen).not.toBe('gen-folded');
    expect(scope.publishSandboxRelayCapability).not.toHaveBeenCalled();
  });

  it('keeps the pending token when changed settings require a convergence spawn', async () => {
    await loadWorkerMessageHandler('restart', scope)({
      type: 'restart', attemptId: 'attempt-converge', model: 'sonnet', statuslineLaunchGen: 'gen-converge',
    });
    expect(scope.pendingLaunchConvergence).toMatchObject({ attemptId: 'attempt-converge' });
    expect(scope.pendingStatuslineLaunchGen).toBe('gen-converge');
    expect(scope.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'local_process_attestation' }));
  });

  describe('Codex pin application across folded restarts', () => {
    const pin = { model: 'gpt-a', reasoningEffort: 'high' as const, setAt: 'pin-generation-1' };

    beforeEach(() => {
      scope.lastInitConfig = { cliId: 'codex', model: pin.model, reasoningEffort: pin.reasoningEffort, backendType: 'pty' };
      scope.restartWindowLaunch = restartLaunchSettings(scope.lastInitConfig);
    });

    it('converges a new pin generation even when model and effort match the in-flight launch', async () => {
      await loadWorkerMessageHandler('restart', scope)({
        type: 'restart', attemptId: 'attempt-pin', model: pin.model,
        reasoningEffort: pin.reasoningEffort, codexModelPinApply: pin,
      });
      expect(scope.restartCliProcess).not.toHaveBeenCalled();
      expect(scope.activeRestartAttemptId).toBeUndefined();
      expect(scope.pendingLaunchConvergence).toMatchObject({
        attemptId: 'attempt-pin', requested: { codexModelPinApply: pin },
      });
      expect(scope.lastInitConfig.codexModelPinApply).toEqual(pin);
    });

    it('adopts an already-consumed pin generation without leaving a duplicate intent behind', async () => {
      scope.lastInitConfig.codexModelPinApply = pin;
      const consumed = takeCodexModelPinApply(scope.lastInitConfig);
      scope.restartWindowLaunch = restartLaunchSettings({ ...scope.lastInitConfig, codexModelPinApply: consumed });
      await loadWorkerMessageHandler('restart', scope)({
        type: 'restart', attemptId: 'attempt-duplicate', model: pin.model,
        reasoningEffort: pin.reasoningEffort, codexModelPinApply: pin,
      });
      expect(scope.activeRestartAttemptId).toBe('attempt-duplicate');
      expect(scope.pendingLaunchConvergence).toBeUndefined();
      expect(scope.lastInitConfig.codexModelPinApply).toBeUndefined();
    });

    it('keeps an adopted pin intent when the replacement has not captured its launch snapshot yet', async () => {
      scope.restartWindowLaunch = undefined;
      await loadWorkerMessageHandler('restart', scope)({
        type: 'restart', attemptId: 'attempt-before-snapshot', model: pin.model,
        reasoningEffort: pin.reasoningEffort, codexModelPinApply: pin,
      });
      expect(scope.activeRestartAttemptId).toBe('attempt-before-snapshot');
      expect(scope.lastInitConfig.codexModelPinApply).toEqual(pin);
    });
  });
});

describe('worker RPC shutdown barrier', () => {
  function shutdownHarness(existingAppServerEndpoint?: string) {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const engine = { appServerPid: 4242, stopAndWait: vi.fn(() => barrier) };
    const scope: Record<string, any> = {
      stopScreenshotLoop: vi.fn(),
      lastInitConfig: { existingAppServerEndpoint },
      sessionId: 'sid-rpc-shutdown',
      effectiveBackendType: 'tmux',
      isRemoteBackendType: () => false,
      log: vi.fn(), cleanup: vi.fn(), killCli: vi.fn(),
      process: { exit: vi.fn() },
      sandboxTreeOutlivesWorker: false,
      codexRpcEngine: engine,
      codexBridgeQueue: { peek: () => [], stopRpcActive: vi.fn(), dropPendingTurn: vi.fn() },
      clearRpcEnginePidMarker: vi.fn(),
      stopStructuredStartGraceRecheck: vi.fn(),
      saveUnsentInputsForSuccessor: vi.fn(),
      cliOutlivesWorker: false, backend: null, retiredRuntimeBackend: null, currentBotmuxTurnId: null,
      isCodexAppCliId: () => false, handsCliPidMarkerToSuccessor: vi.fn(() => false),
      cancelRetiredRuntimeExit: vi.fn(),
      sendAndFlush: vi.fn(async () => {}),
      stopBridgeWatcher: vi.fn(), stopCodexBridge: vi.fn(),
      stopOwnedSessionScope: vi.fn(), clearSendMarkers: vi.fn(), clearBridgeTurnJournalFile: vi.fn(),
    };
    scope.stopCodexRpcEngine = loadWorkerFunction('stopCodexRpcEngine', scope);
    const shutdown = loadWorkerFunction<(reason: string, code: number) => Promise<void>>(
      'shutdownWorkerForParentExitImpl', scope,
    );
    const close = loadWorkerMessageHandler('close', scope);
    return { scope, engine, release, shutdown, close };
  }

  it('keeps the worker alive until detached app-server cleanup finishes', async () => {
    const h = shutdownHarness();
    const result = h.shutdown('disconnect', 0);
    expect(h.engine.stopAndWait).toHaveBeenCalledOnce();
    expect(h.scope.process.exit).not.toHaveBeenCalled();
    expect(h.scope.killCli).not.toHaveBeenCalled();
    h.release();
    await result;
    expect(h.scope.killCli).toHaveBeenCalledOnce();
    expect(h.scope.handsCliPidMarkerToSuccessor).toHaveBeenCalledWith(expect.objectContaining({ rpcEngineEngaged: true }));
    expect(h.scope.process.exit).toHaveBeenCalledWith(0);
  });

  it('preserves a user-owned existing app-server during parent shutdown', async () => {
    const h = shutdownHarness('ws://example.test');
    await h.shutdown('disconnect', 0);
    expect(h.engine.stopAndWait).not.toHaveBeenCalled();
    expect(h.scope.killCli).not.toHaveBeenCalled();
    expect(h.scope.process.exit).toHaveBeenCalledWith(0);
  });

  it.each(['false', 'throw'] as const)('records unproven parent-exit teardown and still finishes remaining cleanup (%s)', async mode => {
    const h = shutdownHarness();
    if (mode === 'throw') h.engine.stopAndWait.mockRejectedValue(new Error('unverified group'));
    else h.engine.stopAndWait.mockResolvedValue(false as any);
    await h.shutdown('disconnect', 0);
    expect(h.scope.saveUnsentInputsForSuccessor).toHaveBeenCalledOnce();
    expect(h.scope.killCli).toHaveBeenCalledOnce();
    expect(h.scope.process.exit).toHaveBeenCalledWith(0);
  });

  it.each(['false', 'throw'] as const)('marks unproven local-close teardown before failing the close (%s)', async mode => {
    const h = shutdownHarness();
    if (mode === 'throw') h.engine.stopAndWait.mockRejectedValue(new Error('unverified group'));
    else h.engine.stopAndWait.mockResolvedValue(false as any);
    await h.close({ type: 'close' });
    expect(h.scope.process.exit).toHaveBeenCalledWith(1);
    expect(h.scope.killCli).not.toHaveBeenCalled();
    expect(h.scope.clearSendMarkers).not.toHaveBeenCalled();
  });
});

describe('pid marker reentrancy + capability persistence', () => {
  let dir: string;
  let markerPath: string;
  const scope: Record<string, unknown> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pid-marker-reentry-'));
    markerPath = join(dir, '12345.pid-marker');

    Object.assign(scope, {
      heldPidMarkerPaths: new Set<string>(),
      existsSync, readFileSync, basename,
      readProcessStartIdentity: () => undefined,
      withFileLockSync,
      atomicWriteFileSync,
      sessionId: 's-reentry',
      cliPidMarker: markerPath,
      rpcEnginePidMarker: undefined,
      currentBotmuxTurnId: 'om_current',
      currentBotmuxDispatchAttempt: 1,
      currentBotmuxCallerOpenId: undefined,
      currentTurnSteerPromoted: false,
      currentVcMeetingImTurnOrigin: undefined,
      sandboxRelayCapability: undefined,
      activeTurnAuthority: { snapshot: () => undefined },
      retiredTurnIds: new Set<string>(),
      emittedTurnTerminals: new TurnTerminalDeduper(),
      queuedTypeAheadTurns: [{ turnId: 'om_next', dispatchAttempt: 2 }],
      queuedTurnAdvanceConsumedForPrompt: undefined,
      rememberQueuedTurnAdvanceForPendingReady: () => {
        scope.queuedTurnAdvanceConsumedForPrompt = {
          outputGeneration: 1,
          predecessorTurnId: 'om_current',
          promotedTurnId: scope.currentBotmuxTurnId,
        };
      },
      markTurnRetired: () => {},
      markActiveTurnStarted: () => {},
      adoptInitialActiveTurn: () => {},
      adoptDisplacedActiveTurn: () => {},
      publishActiveTurn: () => {},
      log: () => {},
      setCaptureIdentity: (turnId: string, dispatchAttempt?: number) => {
        scope.currentBotmuxTurnId = turnId;
        scope.currentBotmuxDispatchAttempt = dispatchAttempt;
      },
    });

    const withPidMarkerLock = loadWorkerFunction<(p: string, fn: () => void) => void>('withPidMarkerLock', scope);
    scope.activeAuthorityMatchesMarker = loadWorkerFunction('activeAuthorityMatchesMarker', scope);
    const writeCliPidMarker = loadWorkerFunction<() => void>('writeCliPidMarker', scope);
    scope.withPidMarkerLock = withPidMarkerLock;
    for (const name of ['turnTerminalEmitted', 'dropQueuedTurnRecord', 'retireTerminatedMarkerTurn', 'markerQueuedTurnStillLive']) {
      scope[name] = loadWorkerFunction(name, scope);
    }
    scope.writeCliPidMarker = writeCliPidMarker;
    scope.publishSandboxRelayCapability = () => {
      scope.sandboxRelayCapability = {
        token: 'a'.repeat(64),
        turnId: scope.currentBotmuxTurnId,
        dispatchAttempt: scope.currentBotmuxDispatchAttempt,
      };
      (scope.writeCliPidMarker as () => void)();
    };

    writeFileSync(markerPath, JSON.stringify({
      sessionId: 's-reentry', turnId: 'om_next', dispatchAttempt: 2,
    }), { mode: 0o600 });
  });

  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('adopts a queued turn under the lock without self-deadlocking and persists a 0600 capability', () => {
    const sync = loadWorkerFunction<() => boolean>('syncQueuedTurnsFromMarkerDisk', scope);
    const t0 = Date.now();
    const synced = sync();
    expect(synced).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(scope.currentBotmuxTurnId).toBe('om_next');

    const onDisk = JSON.parse(readFileSync(markerPath, 'utf-8'));
    expect(onDisk.turnId).toBe('om_next');
    expect(onDisk.capability).toBe('a'.repeat(64));
    expect((statSync(markerPath).mode & 0o777)).toBe(0o600);
  });
});

describe('worker protected egress observability', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

  it('clears ambient egress protocols including the retired required flag before sandbox injection', () => {
    const source = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
    const start = source.indexOf('  const childEnv = buildSessionChildEnv(process.env');
    const end = source.indexOf("  if (cfg.promptInjection === 'none')", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const env = runInNewContext(`${source.slice(start, end)}; childEnv`, {
      process: { env: { BOTMUX_PROTECTED_EGRESS_SOCKET: '/stale/e.sock',
        BOTMUX_PROTECTED_EGRESS_PROTOCOL: 'stale-protocol', BOTMUX_PROTECTED_EGRESS_REQUIRED: '1', MIX_AUTH_TOKEN: 'local-business-fixture' } },
      cfg: {}, perBotInjectEnv: {}, buildSessionChildEnv, PROTECTED_HTTP_EGRESS_SOCKET_ENV: 'BOTMUX_PROTECTED_EGRESS_SOCKET',
      PROTECTED_HTTP_EGRESS_PROTOCOL_ENV: 'BOTMUX_PROTECTED_EGRESS_PROTOCOL',
      applySessionTagPathEnv,
    });
    expect(env.MIX_AUTH_TOKEN).toBe('local-business-fixture');
    for (const key of ['BOTMUX_PROTECTED_EGRESS_SOCKET', 'BOTMUX_PROTECTED_EGRESS_PROTOCOL', 'BOTMUX_PROTECTED_EGRESS_REQUIRED']) {
      expect(env).not.toHaveProperty(key);
    }
  });

  it('reports unregistered POST and request decisions without credentials or query contents', async () => {
    const root = mkdtempSync(join(tmpdir(), 'worker-egress-log-'));
    let host: SessionProtectedHttpEgressHost | undefined;
    cleanups.push(async () => {
      await host?.close();
      rmSync(root, { recursive: true, force: true });
    });
    const policy = { id: 'fixture.write.v1', targets: [{ scheme: 'https' as const,
      host: 'fixture.example', port: 443, denyRoutes: [{ methods: ['POST'], path: '/write' }] }] };
    const lines: string[] = [];
    const run = loadWorkerFunction<(cfg: unknown, adapter: unknown) => Promise<unknown>>(
      'prepareCliPluginGenerationAndGateway', {
        config: { session: { dataDir: root } }, process: { env: {} },
        refreshCliPluginGeneration: () => {}, readSessionMcpRuntimeManifest: () => null,
        stopSessionMcpGatewayHost: () => {}, parseDaemonIpcPort: () => undefined,
        clearMcpGatewayLaunchRecord: () => {}, log: (line: string) => lines.push(line),
        startSessionProtectedHttpEgressHost: async (options: Parameters<typeof startSessionProtectedHttpEgressHost>[0]) => {
          host = await startSessionProtectedHttpEgressHost({ ...options, socketDir: root,
            forward: async () => ({ status: 200, headers: {}, body: Buffer.from('{}') }) });
          return host;
        },
      },
    );
    await run({ sessionId: 'fixture', protectedHttpEgressPolicy: {
      pluginId: 'fixture', policy, policyDigest: protectedHttpEgressPolicyDigest(policy),
      frozenAddresses: [['10.20.30.40']],
    } }, {});
    const auth = readFileSync(protectedHttpEgressAuthTokenPath(host!.socketPath), 'utf8').trim();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ socketPath: host!.socketPath, method: 'POST',
        path: '/query?token=query-sensitive-fixture', headers: {
          'x-botmux-egress-client': 'shared-read-v1', 'x-botmux-egress-policy': policy.id,
          'x-botmux-egress-target': '0', authorization: 'Bearer credential-sensitive-fixture',
        } }, res => { res.resume(); res.once('end', () => resolve(res.statusCode!)); });
      req.once('error', reject); req.end('body-sensitive-fixture');
    });
    expect(status).toBe(200);
    const entries = lines.filter(line => line.includes('{')).map(line => JSON.parse(line.slice(line.indexOf('{'))));
    expect(entries).toContainEqual(expect.objectContaining({
      type: 'unregistered_mutating_candidate', method: 'POST', path: '/query', status: 200,
    }));
    expect(entries).toContainEqual(expect.objectContaining({ decision: 'allow', method: 'POST', path: '/query' }));
    for (const sensitive of [auth, 'query-sensitive-fixture', 'credential-sensitive-fixture', 'body-sensitive-fixture']) {
      expect(lines.join('\n')).not.toContain(sensitive);
    }
  });
});

describe('worker final-transition retry recovery', () => {
  function unresolvedFinalHarness() {
    const h = workerSubmitHarness();
    const item = h.scope.pendingMessages[0];
    const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
    const unresolvedFinal = {
      turnId: 'om_A', responseKind: 'final', dispatchAttempt: undefined,
      sentAtMs: 1, messageId: 'om_A_final',
    };
    Object.assign(h.scope, {
      currentBotmuxTurnId: 'om_A',
      currentBotmuxDispatchAttempt: undefined,
      queuedTypeAheadTurns: [{
        turnId: 'om_B', inputConsumed: true,
        absorbedIntoTurnId: 'om_A', absorbedIntoDispatchAttempt: undefined,
      }],
      readSendMarkers: () => [unresolvedFinal],
      cliPidMarker: undefined,
      basename,
      finalTransitionRetryDelayMs: 100,
      finalTransitionRetryAttempts: 0,
      finalTransitionRetryTimer: undefined,
      finalTransitionRetryItem: undefined,
      finalTransitionRetryGeneration: undefined,
      FINAL_TRANSITION_RETRY_MAX_DELAY_MS: 5_000,
      setTimeout: (callback: () => void, delayMs: number) => {
        scheduled.push({ callback, delayMs });
        return { unref: () => {} };
      },
      clearTimeout: vi.fn(),
      send: vi.fn(),
      markTurnRetired: vi.fn(),
      t: (key: string) => key,
    });
    h.scope.scheduleFinalTransitionRetry = loadWorkerFunction('scheduleFinalTransitionRetry', h.scope);
    h.scope.resetFinalTransitionRetryBackoff = loadWorkerFunction('resetFinalTransitionRetryBackoff', h.scope);
    let lastRetry = Promise.resolve();
    const flushFromTimer = () => {
      lastRetry = h.flush();
      return lastRetry;
    };
    h.scope.flushPending = flushFromTimer;
    return {
      h, item, scheduled, flushFromTimer,
      awaitLastRetry: () => lastRetry,
      showUnresolvedFinal: () => { h.scope.readSendMarkers = () => [unresolvedFinal]; },
    };
  }

  it('deduplicates external flushes, advances only fired retries, notifies once, and resets after success', async () => {
    const f = unresolvedFinalHarness();
    const { h, item, scheduled } = f;

    await h.flush();
    await h.flush();
    await h.flush();
    expect(scheduled.map(timer => timer.delayMs)).toEqual([100]);
    expect(h.scope.pendingMessages).toEqual([item]);

    for (let attempt = 1; attempt < 8; attempt++) {
      scheduled.at(-1)!.callback();
      await f.awaitLastRetry();
    }
    expect(scheduled.map(timer => timer.delayMs)).toEqual([
      100, 200, 400, 800, 1_600, 3_200, 5_000, 5_000,
    ]);
    expect(h.scope.pendingMessages).toEqual([item]);
    expect(h.scope.pendingMessages[0]).toBe(item);
    expect(h.scope.send.mock.calls.filter(([event]) =>
      event.type === 'user_notify' && event.turnId === item.turnId)).toEqual([
      [{ type: 'user_notify', turnId: item.turnId, message: 'worker.final_transition_retrying' }],
    ]);

    h.scope.readSendMarkers = () => [];
    h.scope.queuedTypeAheadTurns = [];
    h.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: true }));
    await h.flush();
    expect(h.scope.pendingMessages).toEqual([]);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.finalTransitionRetryAttempts).toBe(0);
    expect(h.scope.finalTransitionRetryDelayMs).toBe(100);
    expect(h.scope.finalTransitionRetryTimer).toBeUndefined();
    expect(h.scope.clearTimeout).toHaveBeenCalled();

    const retryFlush = vi.fn();
    h.scope.flushPending = retryFlush;
    h.scope.pendingMessages.push(item);
    const originalGeneration = h.scope.cliSpawnGeneration;
    h.scope.cliSpawnGeneration++;
    scheduled[0].callback();
    expect(retryFlush).not.toHaveBeenCalled();
    h.scope.cliSpawnGeneration = originalGeneration;
    h.scope.pendingMessages.length = 0;
    scheduled[0].callback();
    expect(retryFlush).not.toHaveBeenCalled();
    h.scope.pendingMessages.push(item);
    scheduled[0].callback();
    expect(retryFlush).toHaveBeenCalledTimes(1);
    h.scope.flushPending = f.flushFromTimer;

    h.scope.queuedTypeAheadTurns = [{
      turnId: 'om_B', inputConsumed: true,
      absorbedIntoTurnId: 'om_A', absorbedIntoDispatchAttempt: undefined,
    }];
    f.showUnresolvedFinal();
    await h.flush();
    expect(scheduled.at(-1)?.delayMs).toBe(100);
    expect(h.scope.pendingMessages).toEqual([item]);
  });

  it('does not duplicate a deferred-preparation pending item and submits it once after recovery', async () => {
    const f = unresolvedFinalHarness();
    const { h, item } = f;
    h.scope.cliAdapter.writeInputDefersPreparation = true;
    h.scope.cliAdapter.writeInput = vi.fn(async (
      _backend: unknown,
      _message: string,
      opts: { beforeSubmit?: () => boolean },
    ) => {
      opts.beforeSubmit?.();
      return { submitted: true };
    });

    await h.flush();
    expect(h.scope.pendingMessages).toEqual([item]);
    expect(h.scope.pendingMessages[0]).toBe(item);
    expect(f.scheduled).toHaveLength(1);

    h.scope.readSendMarkers = () => [];
    h.scope.queuedTypeAheadTurns = [];
    f.scheduled[0].callback();
    await f.awaitLastRetry();
    expect(h.scope.pendingMessages).toEqual([]);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
  });
});

describe('worker input delivery terminal redrive', () => {
  function redriveHarness() {
    const backend = {};
    const quarantine = { backend, generation: 7, turnId: 'turn-a', dispatchAttempt: 1 };
    const scope = {
      backend,
      cliSpawnGeneration: 7,
      cliRestartInProgress: false,
      isPromptReady: true,
      inputDeliveryQuarantine: quarantine as typeof quarantine | null,
      codexBridgeQueue: new CodexBridgeQueue(),
      flushPending: vi.fn(async () => {}),
      idleDetector: { fireIdle: vi.fn() },
      log: vi.fn(),
    };
    const release = loadWorkerFunction<(value: typeof quarantine | null, reason: string,
      opts?: { redriveTerminal?: boolean }) => boolean>('releaseInputDeliveryQuarantine', scope);
    return { scope, quarantine, release };
  }

  it('flushes queued input once on a ready static screen without waiting for another PTY edge', async () => {
    const { scope, quarantine, release } = redriveHarness();
    expect(release(quarantine, 'native completion', { redriveTerminal: true })).toBe(true);
    expect(scope.inputDeliveryQuarantine).toBeNull();
    expect(release(quarantine, 'duplicate completion', { redriveTerminal: true })).toBe(false);
    await Promise.resolve();
    expect(scope.flushPending).toHaveBeenCalledTimes(1);
    expect(scope.idleDetector.fireIdle).not.toHaveBeenCalled();
  });

  it('re-drives the queue and requests idle detection when the composer is not ready', async () => {
    const { scope, quarantine, release } = redriveHarness();
    scope.isPromptReady = false;
    release(quarantine, 'native completion', { redriveTerminal: true });
    await Promise.resolve();
    expect(scope.flushPending).toHaveBeenCalledTimes(1);
    expect(scope.idleDetector.fireIdle).toHaveBeenCalledTimes(1);
  });

  it.each(['restart', 'backend', 'generation'] as const)('does not redrive across a %s change before the microtask', async change => {
    const { scope, quarantine, release } = redriveHarness();
    release(quarantine, 'native completion', { redriveTerminal: true });
    if (change === 'restart') scope.cliRestartInProgress = true;
    if (change === 'backend') scope.backend = {};
    if (change === 'generation') scope.cliSpawnGeneration++;
    await Promise.resolve();
    expect(scope.flushPending).not.toHaveBeenCalled();
    expect(scope.idleDetector.fireIdle).not.toHaveBeenCalled();
  });

  it('leaves a newer quarantine alone and does not redrive a plain release', async () => {
    const { scope, quarantine, release } = redriveHarness();
    expect(release({ ...quarantine }, 'stale receipt', { redriveTerminal: true })).toBe(false);
    expect(scope.inputDeliveryQuarantine).toBe(quarantine);
    expect(release(quarantine, 'plain receipt')).toBe(true);
    await Promise.resolve();
    expect(scope.flushPending).not.toHaveBeenCalled();
    expect(scope.idleDetector.fireIdle).not.toHaveBeenCalled();
  });
});

describe('worker turn failure diagnostics', () => {
  const PLAIN_TERMINAL_KEYS = new Set([
    'type', 'sessionId', 'turnId', 'status', 'dispatchAttempt', 'errorCode',
    'outputDisposition', 'retryable', 'completedAtMs', 'durationMs',
  ]);
  const RAW_ERROR = 'API Error: Authorization: Bearer abcdefghij0123456789';
  const SCREEN = '$ cli\n  API Error: 403 api_key=zyxwvut98765 denied\n> ';

  function diagWorker(capture: boolean | undefined) {
    const scope: Record<string, any> = {
      sessionId: 'sid',
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      currentBotmuxCallerOpenId: undefined,
      currentBotmuxLinkRefMode: undefined,
      currentVcMeetingImTurnOrigin: undefined,
      currentTurnSteerPromoted: false,
      queuedTurnAdvanceConsumedForPrompt: false,
      rememberQueuedTurnAdvanceForPendingReady: vi.fn(),
      queuedTypeAheadTurns: [],
      retiredTurnIds: new Set<string>(),
      activeTurnAuthority: new ActiveTurnAuthority(),
      emittedTurnTerminals: new TurnTerminalDeduper(),
      submitFailureChains: new Map(),
      cliSpawnGeneration: 1,
      cancelSubmitFailureChainForTerminal: vi.fn(),
      turnExecutionClock: { settle: () => ({ completedAtMs: 1000, durationMs: 5 }), forget: vi.fn() },
      traexAutoModelController: undefined,
      lastTurnFailureSurfacedAtMs: undefined,
      codexBridgeQueue: { dropPendingTurn: () => false },
      thinkingTurn: undefined,
      sandboxRelayCapability: null,
      completeManagedTurnOriginRevocation: vi.fn(),
      terminalReleasesDurableTurn: () => false,
      remoteRunnerRecoveredTurnInFlight: false,
      flushPending: vi.fn(),
      queueMicrotask: (fn: () => void) => fn(),
      writeCliPidMarker: vi.fn(),
      publishSandboxRelayCapability: vi.fn(),
      syncQueuedTurnsFromMarkerDisk: () => false,
      crossPrincipalIsolationOn: () => false,
      send: vi.fn(),
      log: vi.fn(),
      turnFailureScreen: vi.fn(() => SCREEN),
      turnFailureDiagnostics,
    };
    if (capture !== undefined) scope.captureTurnFailureDiagnostics = capture;
    scope.markTurnRetired = (turnId?: string) => { if (turnId) scope.retiredTurnIds.add(turnId); };
    for (const name of [
      'turnAuthorityIdentity', 'adoptActiveTurnWhenIsolationOff', 'activeTurnBlocks', 'markActiveTurnStarted',
      'releaseActiveTurnAuthority', 'releaseTerminatedActiveTurnAuthority', 'retireTerminatedQueuedTurn',
      'advanceQueuedTypeAheadTurn', 'emitTurnTerminal', 'dropQueuedTurnRecord', 'turnTerminalEmitted',
      'retireTerminatedMarkerTurn',
    ]) scope[name] = loadWorkerFunction(name, scope);
    return scope;
  }

  const terminals = (scope: Record<string, any>) =>
    scope.send.mock.calls.map((call: any[]) => call[0]).filter((m: any) => m.type === 'turn_terminal');

  it.each([[false], [undefined]] as const)('never reads the screen when capture flag is %s', (flag) => {
    const w = diagWorker(flag);
    (['failed', 'ambiguous', 'cancelled', 'completed'] as const).forEach((status, i) => {
      const failing = status !== 'completed';
      w.emitTurnTerminal(`om_t${i}`, status, failing ? 'provider_x' : undefined, 2, undefined,
        failing ? true : undefined, undefined, RAW_ERROR);
    });
    expect(w.turnFailureScreen).not.toHaveBeenCalled();
    const sent = terminals(w);
    expect(sent).toHaveLength(4);
    for (const message of sent) {
      for (const key of Object.keys(message)) expect(PLAIN_TERMINAL_KEYS.has(key)).toBe(true);
    }
  });

  it('reads the screen only for failed and ambiguous when enabled, and masks secrets', () => {
    const w = diagWorker(true);
    w.emitTurnTerminal('om_c', 'completed');
    w.emitTurnTerminal('om_x', 'cancelled', 'cancelled');
    expect(w.turnFailureScreen).not.toHaveBeenCalled();
    w.emitTurnTerminal('om_f', 'failed', 'provider_permission_denied', undefined, undefined, false, undefined, RAW_ERROR);
    w.emitTurnTerminal('om_a', 'ambiguous', 'write_input_threw');
    expect(w.turnFailureScreen).toHaveBeenCalledTimes(2);

    const [completed, cancelled, failed, ambiguous] = terminals(w);
    for (const plain of [completed, cancelled]) {
      expect(plain).not.toHaveProperty('errorDetail');
      expect(plain).not.toHaveProperty('screenTail');
    }
    expect(failed.errorDetail).toContain('API Error');
    expect(failed.screenTail).toContain('API Error: 403');
    expect(ambiguous.screenTail).toContain('API Error: 403');
    expect(ambiguous).not.toHaveProperty('errorDetail');
    expect(JSON.stringify([failed, ambiguous])).not.toMatch(/abcdefghij0123456789|zyxwvut98765/);
  });

  it('attaches provider timing on non-completed terminals only when finite', () => {
    const w = diagWorker(false);
    const timing = { retryAtMs: Date.parse('2026-11-13T11:10:16Z'), lastSuccessAtMs: Date.parse('2026-11-13T11:07:58Z') };
    w.emitTurnTerminal('om_f', 'failed', 'provider_server_error', undefined, undefined, true, undefined, undefined, undefined, timing);
    w.emitTurnTerminal('om_c', 'completed', undefined, undefined, undefined, undefined, undefined, undefined, undefined, timing);
    w.emitTurnTerminal('om_n', 'failed', 'provider_server_error', undefined, undefined, true, undefined, undefined, undefined,
      { retryAtMs: Number.NaN });
    const [failed, completed, nan] = terminals(w);
    expect(failed).toMatchObject({ providerRetryAtMs: timing.retryAtMs, providerLastSuccessAtMs: timing.lastSuccessAtMs });
    expect(completed).not.toHaveProperty('providerRetryAtMs');
    expect(completed).not.toHaveProperty('providerLastSuccessAtMs');
    expect(nan).not.toHaveProperty('providerRetryAtMs');
  });

  it('locks the diagnostics capture flag on the first init across subsequent init handoffs', async () => {
    const initialized = (flag: boolean) => ({
      lastInitConfig: { type: 'init', turnId: 'om_first' } as any,
      initHandoffRejectedTurnId: undefined,
      isOrdinaryImTurnId,
      receiveOrdinaryImTurn: vi.fn(() => 'inflight'),
      acknowledgeTurnInputCommitted: vi.fn(),
      send: vi.fn(),
      log: vi.fn(),
      captureTurnFailureDiagnostics: flag,
    } as Record<string, any>);

    const offScope = initialized(false);
    const offHandle = loadWorkerMessageHandler('init', offScope);
    await offHandle({ type: 'init', captureTurnFailureDiagnostics: true, turnId: 'om_second', prompt: 'hi' });
    await offHandle({ type: 'init', captureTurnFailureDiagnostics: true, turnId: 'om_first', prompt: 'hi' });
    expect(offScope.captureTurnFailureDiagnostics).toBe(false);

    const onScope = initialized(true);
    const onHandle = loadWorkerMessageHandler('init', onScope);
    await onHandle({ type: 'init', turnId: 'om_second', prompt: 'hi' });
    expect(onScope.captureTurnFailureDiagnostics).toBe(true);
  });
});
