/**
 * Regression for the catalog model-switch planned restart dropping an
 * unwritten at-most-once (noReplay) head. The switch restarts the backend with
 * preservePending, but the backend-exit cleanup used to remove every ordinary
 * noReplay item even on an intentional restart. The exact switch head now
 * carries traexSwitchPreserveUnwritten and survives ONLY the intentional exit;
 * a crash exit still drops it. The preserved head then drains exactly once on
 * the replacement runtime.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { TraexAutoModelController } from '../src/services/traex-auto-model.js';
import {
  traexCapacityQueueVisible,
  traexModelProgressVisible,
  traexQueuedTypeAheadVisible,
} from '../src/adapters/cli/traex.js';
import { dropNoReplayPendingInputsOnBackendExit } from '../src/utils/pending-input-queue.js';
import { beginRuntimeWriteCycle } from '../src/utils/runtime-screen-status.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function catalogSwitchHarness() {
  const h = workerSubmitHarness();
  const scope = h.scope;
  const controller = new TraexAutoModelController({
    enabled: true, trigger: 'capacity', models: ['core', 'backup'], queueTimeoutMs: 5_000,
  });
  controller.beginTurn('previous');
  // Catalog now offers only backup, so core is the removed predecessor model.
  controller.observeModelCatalog(new Set(['backup']));
  const head: any = { content: 'follow-up', turnId: 'next', noReplay: true };
  scope.pendingMessages.splice(0, scope.pendingMessages.length, head);
  const restartCliProcess = vi.fn();
  Object.assign(scope, {
    backend: { captureViewportAsync: vi.fn(async () => '❯ Use /skills to list available skills') },
    lastInitConfig: { cliId: 'traex', cliSessionId: 'native-old', model: 'core' },
    traexAutoModelRuntimeEligible: () => true,
    traexAutoModelController: controller,
    traexAutoModelSwitching: false,
    cliRestartInProgress: false,
    isFlushing: false,
    activeTurnAuthority: new ActiveTurnAuthority(),
    workerSessionEventScope: undefined,
    applyTraexAutoModelSettings: vi.fn(),
    inflightInputs: { ...scope.inflightInputs, retireTurn: vi.fn() },
    restartCliProcess,
    send: vi.fn(),
    t: (key: string) => key,
    log: vi.fn(),
    traexCapacityQueueVisible,
    traexModelProgressVisible,
    traexQueuedTypeAheadVisible,
    backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    currentPostTerminalInputFence: () => null,
    commandLineWritesPending: 0,
    injectionFlushing: false,
    sessionRenameInFlight: () => false,
    shouldDeferUserFlush: () => false,
    activeTurnBlocks: () => false,
    beginRuntimeWriteCycle,
    backgroundTaskTracker: { noteMainTurn: vi.fn() },
    publishActiveRuntime: vi.fn(),
    idleDetector: { ...scope.idleDetector, reset: vi.fn() },
    retryTraexAutoModelAdmission: vi.fn(),
    revokePromptReadiness: loadWorkerFunction('revokePromptReadiness', scope),
    beginCliWriteCycle: loadWorkerFunction('beginCliWriteCycle', scope),
    admitTraexAutoModelPendingInput: loadWorkerFunction('admitTraexAutoModelPendingInput', scope),
    cliAdapter: { writeInput: vi.fn(async () => ({ submitted: true })) },
  });
  scope.executeTraexAutoModelSwitch = loadWorkerFunction('executeTraexAutoModelSwitch', scope);
  const flush = loadWorkerFunction<() => Promise<void>>('flushPending', scope);
  scope.flushPending = flush;
  return { h, scope, controller, head, restartCliProcess, flush };
}

describe('TraeX catalog switch preserves the unwritten noReplay head across the planned restart', () => {
  it('marks the exact head and survives the intentional backend-exit cleanup', () => {
    const p = catalogSwitchHarness();
    const action = p.controller.catalogAdmissionDecision('next');
    expect(action.kind).toBe('switch');
    if (action.kind !== 'switch') throw new Error('expected catalog switch');

    const switched = p.scope.executeTraexAutoModelSwitch(action, { resumeCurrentTurn: false });
    expect(switched).toBe(true);
    expect(p.restartCliProcess).toHaveBeenCalledOnce();
    expect(p.restartCliProcess.mock.calls[0]?.[1]).toMatchObject({ preservePending: true });
    // The real per-item marker is set on precisely this head.
    expect(p.head.traexSwitchPreserveUnwritten).toBe(true);

    // The exact backend-exit cleanup the worker runs at the generation boundary.
    const droppedOnIntentional = dropNoReplayPendingInputsOnBackendExit(
      p.scope.pendingMessages, { intentionalRestart: true },
    );
    expect(droppedOnIntentional).toEqual([]);
    expect(p.scope.pendingMessages).toEqual([p.head]);
  });

  it('still drops the marked noReplay head on a crash (non-intentional) backend exit', () => {
    const p = catalogSwitchHarness();
    const action = p.controller.catalogAdmissionDecision('next');
    if (action.kind !== 'switch') throw new Error('expected catalog switch');
    p.scope.executeTraexAutoModelSwitch(action, { resumeCurrentTurn: false });
    expect(p.head.traexSwitchPreserveUnwritten).toBe(true);

    const dropped = dropNoReplayPendingInputsOnBackendExit(
      p.scope.pendingMessages, { intentionalRestart: false },
    );
    expect(dropped).toEqual([p.head]);
    expect(p.scope.pendingMessages).toEqual([]);
  });

  it('does not preserve a plain noReplay item that was not part of the planned catalog switch', () => {
    const h = workerSubmitHarness();
    const scope = h.scope;
    const plain: any = { content: 'at most once', turnId: 'plain', noReplay: true };
    scope.pendingMessages.splice(0, scope.pendingMessages.length, plain);
    const dropped = dropNoReplayPendingInputsOnBackendExit(scope.pendingMessages, { intentionalRestart: true });
    expect(dropped).toEqual([plain]);
    expect(scope.pendingMessages).toEqual([]);
  });
});
