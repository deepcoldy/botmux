import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { assertExecutionCapacityObservationInit, assertExecutionCapacityObservationIdentity,
  assertExecutionCapacityObservationMutationAllowed } from '../src/core/execution-capacity-observation-gate.js';
import type { ExecutionCapacityObservationIntent } from '../src/services/execution-capacity-observer.js';
import type { RuntimeIdentity } from '../src/services/session-contract.js';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

const intent: ExecutionCapacityObservationIntent = {
  identity: { backend: 'tmux', physicalId: '123:456', nativeSessionId: 'native-original', proof: 'process_start' },
  target: { backendType: 'tmux', sessionName: 'bmx-session-', socketName: 'botmux' },
};
function config() {
  return { type: 'init', sessionId: 'session-original', backendType: 'tmux', cliId: 'claude-code',
    prompt: '', resume: true, cliSessionId: 'native-original', cliConfigDir: '/fixture/claude',
    persistentBackendTarget: structuredClone(intent.target), executionCapacityObservation: structuredClone(intent) } as Extract<DaemonToWorker, { type: 'init' }>;
}
describe('capacity observation startup authority', () => {
  it('accepts only the original managed Claude process and physical target', () => {
    expect(() => assertExecutionCapacityObservationInit(config())).not.toThrow();
    expect(() => assertExecutionCapacityObservationIdentity(intent, intent.identity, intent.target)).not.toThrow();
  });
  for (const change of [
    { prompt: 'replay old task' }, { resume: false }, { adoptMode: true }, { forkSession: true },
    { cliId: 'codex' }, { backendType: 'pty' }, { cliSessionId: 'another-native' },
    { queuedActivationToken: 'unconfirmed' },
  ]) it(`refuses a startup that would not be observation only: ${JSON.stringify(change)}`, () => {
    expect(() => assertExecutionCapacityObservationInit({ ...config(), ...change } as any)).toThrow();
  });
  for (const change of [
    { physicalId: '124:456' }, { physicalId: '123:457' }, { nativeSessionId: 'another-native' },
    { nativeSessionId: undefined }, { proof: 'opaque' }, { backend: 'pty' }, { nativeGeneration: 'different' },
  ]) it(`refuses changed or unknown live process proof: ${JSON.stringify(change)}`, () => {
    expect(() => assertExecutionCapacityObservationIdentity(intent, { ...intent.identity, ...change } as RuntimeIdentity, intent.target)).toThrow();
  });
  it('does not accept an identically named pane on another server', () => {
    expect(() => assertExecutionCapacityObservationIdentity(intent, intent.identity,
      { ...intent.target, socketName: 'different' } as any)).toThrow();
  });
  it('blocks pane retirement while ordinary generations retain their existing behavior', () => {
    let retired = false;
    expect(() => { assertExecutionCapacityObservationMutationAllowed(intent); retired = true; }).toThrow();
    expect(retired).toBe(false);
    assertExecutionCapacityObservationMutationAllowed(undefined); retired = true;
    expect(retired).toBe(true);
  });
});

describe('worker observation attachment effects', () => {
  function attachment() {
    const backend = Object.assign(Object.create(TmuxPipeBackend.prototype), { getChildPid: () => 100 });
    const scope = {
      findCliProcess: vi.fn(() => ({ pid: 123, matchedByComm: true })),
      readProcessStartIdentity: vi.fn(() => '456'),
      readClaudeLiveSessionId: vi.fn(() => 'native-original'),
    };
    const run = loadWorkerFunction<(cfg: any, selected: any, dataDir?: string) => void>('verifyExecutionCapacityObservationAttachment', scope);
    const verify = (cfg: any, selected: any, dataDir = '/fixture/claude') => run(cfg, selected, dataDir);
    return { scope, backend, verify, selected: { backend, isReattach: true, persistentBackendTarget: intent.target } };
  }

  it('pins the proven original CLI and verifies its process identity around native-session discovery', () => {
    const h = attachment();
    h.verify(config(), h.selected);
    expect(h.backend.cliPid).toBe(123);
    expect(h.scope.readProcessStartIdentity.mock.calls).toEqual([[123], [123]]);
    expect(h.scope.readClaudeLiveSessionId).toHaveBeenCalledWith(123, '/fixture/claude');
  });

  it('uses the resolved isolated Claude home even when no config profile was specified', () => {
    const h = attachment();
    h.verify({ ...config(), cliConfigDir: undefined }, h.selected, '/bot-home/claude');
    expect(h.scope.readClaudeLiveSessionId).toHaveBeenCalledWith(123, '/bot-home/claude');
    expect(h.backend.cliPid).toBe(123);
  });

  it('rejects cold selection before any process probe', () => {
    const h = attachment();
    expect(() => h.verify(config(), { ...h.selected, isReattach: false })).toThrow(/cold CLI launch/);
    expect(h.scope.findCliProcess).not.toHaveBeenCalled();
  });

  it('rejects a replacement PID behind the same tmux target before publishing its PID', () => {
    const h = attachment();
    h.scope.findCliProcess.mockReturnValue({ pid: 124, matchedByComm: true });
    expect(() => h.verify(config(), h.selected)).toThrow(/original process identity/);
    expect(h.backend.cliPid).toBeUndefined();
  });

  it('rejects a PID reused while reading the native-session witness', () => {
    const h = attachment();
    h.scope.readProcessStartIdentity.mockReturnValueOnce('456').mockReturnValue('457');
    expect(() => h.verify(config(), h.selected)).toThrow(/original process identity/);
    expect(h.backend.cliPid).toBeUndefined();
  });

  for (const [fn, effect] of [
    ['killOwnedPersistentBackendTarget', 'retireOwnedPersistentBackendTarget'],
    ['killPersistentBackendTarget', 'retirePersistentBackendTarget'],
    ['killPersistentSession', 'retirePersistentSession'],
  ]) it(`refuses ${fn} before its destructive helper`, () => {
    const retire = vi.fn();
    const run = loadWorkerFunction(fn!, { lastInitConfig: config(), [effect!]: retire });
    expect(() => run(intent.target)).toThrow(/cannot replace or retire/);
    expect(retire).not.toHaveBeenCalled();
  });

  it('refuses automatic in-worker restart without killing or respawning', async () => {
    const scope = { lastInitConfig: config(), codexAutoUpgrade: undefined, cliRestartEpoch: 0,
      captureLaunchNoticeAttribution: () => ({}), log: vi.fn(), killCli: vi.fn(), spawnCli: vi.fn() };
    const settled = vi.fn();
    await loadWorkerFunction<(reason: string, opts: any) => Promise<void>>('restartCliProcess', scope)(
      'missing backend', { onRespawnSettled: settled });
    expect(settled).toHaveBeenCalledWith('failed');
    expect(scope.killCli).not.toHaveBeenCalled();
    expect(scope.spawnCli).not.toHaveBeenCalled();
  });

  it('refuses a second spawn before preparing a replacement launch', async () => {
    const launch = vi.fn();
    const run = loadWorkerFunction<(cfg: any) => Promise<unknown>>('spawnCliBody', {
      observationAttachmentAttempted: true, validatedLaunchEnv: launch,
    });
    await expect(run(config())).rejects.toThrow(/cannot restart/);
    expect(launch).not.toHaveBeenCalled();
  });

  it('rejects a mismatched initial binding but keeps a proven binding when its process exits', async () => {
    const binding: Record<string, unknown> = { bindingId: 'original' };
    const send = vi.fn();
    const runtimeIdentityForContract = vi.fn(() => ({ ...intent.identity, physicalId: '124:456' }));
    const scope = { lastInitConfig: config(), workerSessionEventScope: { currentBinding: () => binding },
      runtimeIdentityForContract, send };
    const publish = loadWorkerFunction<(binding: any) => Promise<void>>('publishRuntimeContract', scope);
    await expect(publish(binding)).rejects.toThrow(/original process identity/);
    expect(send).not.toHaveBeenCalled();
    expect(binding.identity).toBeUndefined();
    runtimeIdentityForContract.mockReturnValue({ ...intent.identity });
    await publish(binding);
    expect(send).toHaveBeenCalledWith({ type: 'runtime_binding', bindingId: 'original', identity: intent.identity });
    runtimeIdentityForContract.mockReturnValue({ backend: 'tmux', physicalId: 'worker-local', proof: 'opaque' } as any);
    await publish(binding);
    expect(binding.identity).toEqual(intent.identity);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('allows explicit close to terminate the original CLI after revalidation', async () => {
    const backend = Object.assign(Object.create(TmuxPipeBackend.prototype), { ownsSession: true, _isReattach: true });
    const verify = vi.fn();
    backend.requireObservationAttachment(verify);
    const destroy = vi.fn(() => {
      expect(backend.observationTerminationAuthorized).toBe(true);
    });
    backend.destroySession = destroy;
    const scope: Record<string, any> = {
      lastInitConfig: config(), backend, retiredRuntimeBackend: null, sessionId: 'session-original', effectiveBackendType: 'tmux',
      isRemoteBackendType: () => false, log: vi.fn(), process: { exit: vi.fn() },
      cancelRetiredRuntimeExit: vi.fn(), sendAndFlush: vi.fn(async () => {}),
      stopScreenshotLoop: vi.fn(), stopBridgeWatcher: vi.fn(), stopCodexBridge: vi.fn(),
      stopCodexRpcEngine: vi.fn(async () => true), stopOwnedSessionScope: vi.fn(), killCli: vi.fn(),
      clearSendMarkers: vi.fn(), clearBridgeTurnJournalFile: vi.fn(), cleanup: vi.fn(),
      missingBackendRecovery: { dispose: vi.fn() }, saveUnsentInputsForSuccessor: vi.fn(),
      destroyCrashDiagnosticTerminal: vi.fn(), revokeManagedTurnOriginForRestart: vi.fn(),
      stopOwnedProcessesForShutdown: vi.fn(async () => { backend.destroySession(); return true; }),
      revokePromptReadiness: vi.fn(),
    };
    await loadWorkerMessageHandler('close', scope)({ type: 'close' });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(scope.process.exit).toHaveBeenCalledWith(0);
  });

  it('finishes observer suspend cleanup after the daemon already destroyed the original CLI', async () => {
    const backend = Object.assign(Object.create(TmuxPipeBackend.prototype), { ownsSession: true, _isReattach: true });
    const verify = vi.fn(() => { throw new Error('original process is already gone'); });
    backend.requireObservationAttachment(verify);
    backend.kill = vi.fn();
    backend.detachAfterConfirmedBackingTeardown = vi.fn();
    backend.destroySession = vi.fn(() => { throw new Error('must not destroy a replacement pane'); });
    const sandboxCleanup = vi.fn();
    const scope: Record<string, any> = {
      TmuxPipeBackend, lastInitConfig: config(), backend, retiredRuntimeBackend: null, effectiveBackendType: 'tmux',
      log: vi.fn(), process: { exit: vi.fn() }, missingBackendRecovery: { dispose: vi.fn() },
      saveUnsentInputsForSuccessor: vi.fn(), stopScreenshotLoop: vi.fn(), stopBridgeWatcher: vi.fn(),
      destroyCrashDiagnosticTerminal: vi.fn(), revokeManagedTurnOriginForRestart: vi.fn(),
      stopOwnedProcessesForShutdown: vi.fn(async (opts?: { destroyBackend?: boolean }) => {
        if (opts?.destroyBackend !== false) backend.destroySession();
        return true;
      }),
      stopOwnedSessionScope: vi.fn(), revokePromptReadiness: vi.fn(), cleanup: vi.fn(),
      sandboxStopWatcher: vi.fn(), sandboxCleanup, sandboxTeardownDone: false,
    };
    await loadWorkerMessageHandler('suspend', scope)({ type: 'suspend' });
    expect(verify).not.toHaveBeenCalled();
    expect(backend.destroySession).not.toHaveBeenCalled();
    expect(backend.kill).not.toHaveBeenCalled();
    expect(backend.detachAfterConfirmedBackingTeardown).toHaveBeenCalledTimes(1);
    expect(scope.stopOwnedProcessesForShutdown).toHaveBeenCalledWith({ destroyBackend: false });
    expect(scope.stopOwnedSessionScope).not.toHaveBeenCalled();
    expect(scope.saveUnsentInputsForSuccessor).toHaveBeenCalledWith('suspend');
    expect(scope.closeRequested).toBe(true);
    expect(scope.backend).toBeNull();
    expect(sandboxCleanup).not.toHaveBeenCalled();
    expect(scope.sandboxCleanup).toBeNull();
    expect(scope.sandboxTeardownDone).toBe(true);
    expect(scope.cleanup).toHaveBeenCalledTimes(1);
    expect(scope.process.exit).toHaveBeenCalledWith(0);
  });

  it('does not authorize explicit termination after the original CLI identity changes', async () => {
    const backend = Object.assign(Object.create(TmuxPipeBackend.prototype), { ownsSession: true, _isReattach: true });
    backend.requireObservationAttachment(() => { throw new Error('original CLI replaced'); });
    const destroy = vi.fn();
    backend.destroySession = destroy;
    const sendAndFlush = vi.fn();
    const scope = { lastInitConfig: config(), backend, effectiveBackendType: 'tmux',
      isRemoteBackendType: () => false, log: vi.fn(), sendAndFlush };
    await expect(loadWorkerMessageHandler('close', scope)({ type: 'close' })).rejects.toThrow(/original CLI replaced/);
    expect(destroy).not.toHaveBeenCalled();
    expect(sendAndFlush).not.toHaveBeenCalled();
  });
});
