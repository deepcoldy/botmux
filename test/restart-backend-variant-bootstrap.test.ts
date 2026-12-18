import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyRespawnConfigPatch } from '../src/core/respawn-config-patch.js';
import { RestartCoordinator } from '../src/core/restart-coordinator.js';
import { resolveSessionLaunchModelChoice } from '../src/core/session-model.js';
import { latestBackendVariantForRespawn, latestModelForRespawn } from '../src/core/worker-pool.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';

const { getBotMock, updateSessionMock } = vi.hoisted(() => ({
  getBotMock: vi.fn(), updateSessionMock: vi.fn(),
}));
vi.mock('../src/bot-registry.js', async original => ({
  ...await original() as object, getBot: (...args: unknown[]) => getBotMock(...args),
}));
vi.mock('../src/services/session-store.js', async original => ({
  ...await original() as object, updateSession: (...args: unknown[]) => updateSessionMock(...args),
}));

const coordinators: RestartCoordinator[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-16T03:00:00Z'));
  getBotMock.mockReset();
  updateSessionMock.mockReset();
});
afterEach(() => {
  for (const coordinator of coordinators.splice(0)) coordinator.reset();
  vi.useRealTimers();
});

function fixture() {
  const workerConfig: any = {
    cliId: 'traex', workingDir: '/repo', model: 'ark-custom', modelBackendVariant: 'max',
  };
  const send = vi.fn(message => applyRespawnConfigPatch(workerConfig, message));
  const ds: any = {
    session: {
      sessionId: 'backend-variant-bootstrap', cliId: 'traex', backendType: 'pty',
      model: 'ark-custom', agentFrozen: true,
    },
    larkAppId: 'app_bootstrap', hasHistory: true, workerReady: true, cliReady: true,
    worker: { killed: false, connected: true, send }, initConfig: { ...workerConfig },
  };
  const coordinator = new RestartCoordinator();
  coordinators.push(coordinator);
  const scope: Record<string, any> = {
    workerIpcBootstrapStates: new WeakMap(), restartCoordinator: coordinator,
    controllerForSession: () => undefined, isSessionTransferring: () => false,
    isSessionRestartInFlight: () => coordinator.activeAttemptId(ds.session.sessionId) !== undefined,
    logger: { warn: vi.fn(), error: vi.fn() }, tag: () => 'bootstrap', callbacks: undefined,
    topicEffortRestartReadiness: new Map(), untouchedRestartReadiness: new Map(), pendingRestartTraeHome: new Map(),
    latestModelForRespawn, latestBackendVariantForRespawn,
    latestPinEffortForRespawn: () => ({}), randomUUID: () => 'bootstrap-generation',
    restartSessionEnvFields: () => undefined,
    latestQoderPermissionModeForRespawn: () => undefined, latestDisableCliBypassForRespawn: () => undefined,
    isAdoptedActiveSession: () => false, isTraexActiveSession: () => true, applyRespawnConfigPatch,
    latestClaudeAdvisorForRespawn: () => null, latestCodexRpcInputForRespawn: () => false,
    latestLarkToolBindingForRespawn: () => undefined, latestTriggerUserAuthForRespawn: () => undefined,
    latestReplyDeliveryForRespawn: () => 'send', latestLaunchCommandsForRespawn: () => ({}),
    restartIpcReason: () => ({}), speculateStatuslineLaunchGen: () => {}, getBot: getBotMock,
    resolveSessionLaunchModelChoice, sessionStore: { updateSession: updateSessionMock },
  };
  // Execute the production closures with their real FIFO and coordinator. The
  // injected no-ops above isolate unrelated launch integrations; no live worker
  // process, daemon transport, or session store is touched.
  for (const name of ['afterWorkerIpcBootstrap', 'latestTraexAutoModelForRespawn']) {
    scope[name] = loadWorkerPoolFunction(name, scope);
  }
  const state = { ready: false, pending: [] as Array<{ dispatch: () => void }>, timer: setTimeout(() => {}, 30_000) };
  scope.workerIpcBootstrapStates.set(ds.worker, state);
  const restart = loadWorkerPoolFunction<(session: any, observer: any) => any>('requestSessionRestart', scope);
  const release = loadWorkerPoolFunction<(worker: any, state: any) => void>('releaseWorkerIpcBootstrap', scope);
  return {
    ds, send, workerConfig,
    enqueue() {
      const result = restart(ds, { source: 'slash', notify: vi.fn(async () => {}) });
      expect(result.startFailure).toBeUndefined();
      expect(result.joined).toBe(false);
      expect(state.pending).toHaveLength(1);
      expect(send).not.toHaveBeenCalled();
      expect(ds.initConfig.modelBackendVariant).toBe('max');
    },
    release() { release(ds.worker, state); },
  };
}

describe('restart backend variant and Auto policy behind IPC bootstrap', () => {
  it('keeps a fixed standard launch paired with Auto disabled after the bot changes to Auto', async () => {
    getBotMock.mockReturnValue({ config: {
      cliId: 'traex', model: 'ark-custom', modelBackendVariant: 'standard',
    } });
    const h = fixture();
    h.enqueue();
    await vi.advanceTimersByTimeAsync(1000);
    getBotMock.mockReturnValue({ config: {
      cliId: 'traex', model: 'auto', modelBackendVariant: 'max',
      traexAutoModel: { enabled: true, models: ['ark-custom'], queueTimeoutMs: 30_000 },
    } });
    h.release();

    expect(h.send).toHaveBeenCalledTimes(1);
    const message = h.send.mock.calls[0][0];
    expect(message).toMatchObject({
      type: 'restart', model: 'ark-custom', modelBackendVariant: 'standard', traexAutoModel: null,
    });
    expect(h.ds.initConfig.modelBackendVariant).toBe(message.modelBackendVariant);
    expect(h.workerConfig.modelBackendVariant).toBe(message.modelBackendVariant);
    expect(h.workerConfig.traexAutoModel).toBeUndefined();
  });

  it('keeps an Auto launch paired with no variant patch after the bot changes to fixed standard', async () => {
    const auto = { enabled: true, models: ['ark-custom'], queueTimeoutMs: 30_000 };
    getBotMock.mockReturnValue({ config: { cliId: 'traex', model: 'auto', traexAutoModel: auto } });
    const h = fixture();
    h.enqueue();
    await vi.advanceTimersByTimeAsync(1000);
    getBotMock.mockReturnValue({ config: {
      cliId: 'traex', model: 'ark-custom', modelBackendVariant: 'standard',
    } });
    h.release();

    expect(h.send).toHaveBeenCalledTimes(1);
    const message = h.send.mock.calls[0][0];
    expect(message).toMatchObject({ type: 'restart', model: 'ark-custom', traexAutoModel: auto });
    expect(message).not.toHaveProperty('modelBackendVariant');
    expect(h.workerConfig.traexAutoModel).toEqual(message.traexAutoModel);
    expect(h.ds.initConfig.modelBackendVariant).toBe('max');
    expect(h.workerConfig.modelBackendVariant).toBe(h.ds.initConfig.modelBackendVariant);
  });
});
