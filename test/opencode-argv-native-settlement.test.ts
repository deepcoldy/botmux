import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { diagnoseBackendSubmitFailure, shouldWaitThroughBusyTurn } from '../src/services/submit-failure-diagnosis.js';
import { publishCliSessionIdToDaemon } from '../src/core/cli-session-id-publisher.js';
import type { WorkerToDaemon } from '../src/types.js';

function finalizerHarness() {
  const sent: WorkerToDaemon[] = [];
  const nativeId = 'ses-argv-direct';
  const argvInput = { content: 'argv opening', skillCatalogFingerprint: 'fp-argv' };
  const argvNativeIdentityFinalizationState = {
    settled: false,
    proofCliSessionId: undefined as string | undefined,
    executionStarted: false,
  };
  const base = workerSubmitHarness();
  const scope = base.scope;
  Object.assign(scope, {
    sessionId: 'sess-argv-settlement',
    cliSpawnGeneration: 1,
    effectiveBackendType: 'tmux',
    diagnoseBackendSubmitFailure,
    shouldWaitThroughBusyTurn,
    lastPtyActivityAtMs: Date.now(),
    currentBotmuxTurnId: 'om_turn',
    currentBotmuxDispatchAttempt: 1,
    lastInitConfig: { cliId: 'opencode', cliSessionId: undefined },
    cliAdapter: {
      id: 'opencode',
      findInitialPromptArgSubmission: () => ({ submitted: true, cliSessionId: nativeId }),
    },
    promptCatalogNativeIdentityEpoch: 0,
    inputDeliveryObservedCliSessionId: undefined,
    nativeSessionForkPending: () => false,
    publishCliSessionIdToDaemon,
    send: (message: WorkerToDaemon) => sent.push(message),
    log: vi.fn(),
    argvNativeIdentityFinalizationState,
    argvNativeIdentityEpoch: 0,
    argvTransportIsCurrent: vi.fn(() => true),
    needsArgvDurableCompletionWatcher: true,
    spawnArgvTurnStartPublishedCliSessionId: undefined,
    spawnArgvTurnStartProofCliSessionId: undefined,
    spawnArgvTurnStartRecordedCliSessionId: undefined,
    spawnArgvTurnStartEvidenceSeen: false,
    spawnArgvTurnStartCancelled: false,
    spawnArgvNeedsWorkingSeed: true,
    spawnArgvInitialPromptBusy: false,
    spawnArgvTurnStartEvidenceDeadlineMs: Date.now() + 90_000,
    lastSpawnArgvDurableInitialPrompt: true,
    lastSpawnArgvDurableInitialPromptSubmission: { baseline: 17, content: 'argv opening' },
    lastPtyOutputAtMs: Date.now(),
    SPAWN_ARGV_DURABLE_QUIET_FAILOPEN_MS: 90_000,
    SPAWN_ARGV_TURN_START_EVIDENCE_GRACE_MS: 90_000,
    spawnArgvSubmissionEvidence: undefined,
    structuredBridgeIs: () => false,
    argvInput,
    msg: { cliId: 'opencode', turnId: 'om_turn', dispatchAttempt: 1 },
    codexBridgeFallbackActive: () => true,
    codexBridgeNotifyCliSessionId: vi.fn(),
    workerSessionEventScope: {
      canSubmit: () => true,
      currentBinding: () => ({}),
      executionForTurn: () => undefined,
      run: (_binding: unknown, fn: () => void) => fn(),
    },
    markTurnExecutionStart: vi.fn(),
    acknowledgeQueuedActivationToken: vi.fn(),
    argvChainKey: { turnId: 'om_turn', dispatchAttempt: 1, cliGeneration: 1 },
    submission: { baseline: 17, content: 'argv opening' },
    argvBackend: base.scope.backend,
    argvGeneration: 1,
    argvDurableInitialPromptCompletion: undefined,
    watchArgvDurableInitialPromptCompletion: vi.fn(),
    promptCatalogWriteIdentities: new WeakMap(),
    pluginSkillCatalogWriteSequence: 0,
    deliveredPluginSkillCatalogWriteSequence: 0,
    pluginSkillCatalogWriteSequences: new WeakMap(),
    wikiIndexWriteSequence: 0,
    deliveredWikiIndexWriteSequence: 0,
    pendingItemWikiIndexFingerprints: new WeakMap(),
    pendingItemWikiIndexWriteSequences: new WeakMap(),
    deliveredPluginSkillCatalogFingerprint: 'fp-argv',
    deliveredWikiIndexFingerprint: 'wiki-argv',
    deliveredPromptCatalog: undefined,
    deliveredPromptCatalogDirty: false,
    traexAutoModelRuntimeEligible: () => false,
  });
  const cancel = vi.spyOn(base.submitFailureChains, 'cancel');
  scope.pendingItemWikiIndexFingerprints.set(argvInput, 'wiki-argv');
  scope.authorizeArgvNativeIdentityFinalization = loadWorkerFunction('authorizeArgvNativeIdentityFinalization', scope);
  scope.bindPromptCatalogWriteIdentity = vi.fn(loadWorkerFunction('bindPromptCatalogWriteIdentity', scope));
  scope.notePluginSkillCatalogWrite = loadWorkerFunction('notePluginSkillCatalogWrite', scope);
  scope.publishDeliveredPromptCatalog = loadWorkerFunction('publishDeliveredPromptCatalog', scope);
  scope.noteDeliveredPromptCatalogDelivery = loadWorkerFunction('noteDeliveredPromptCatalogDelivery', scope);
  scope.promoteDeliveredPluginSkillCatalog = loadWorkerFunction('promoteDeliveredPluginSkillCatalog', scope);
  scope.persistCliSessionId = loadWorkerFunction('persistCliSessionId', scope);
  scope.notePluginSkillCatalogWrite(argvInput);
  const finalize = loadWorkerFunction<(cliSessionId?: string) => 'stale' | 'retry' | 'provisional' | 'settled'>('finalizeArgvSubmission', scope);
  const evaluateGate = loadWorkerFunction<() => { holds: boolean }>('evaluateSpawnArgvTurnStartGate', scope);
  return { base, cancel, scope, sent, nativeId, finalize, evaluateGate };
}

function settlementCounts(h: ReturnType<typeof finalizerHarness>) {
  return {
    nativeIds: h.sent.filter(message => message.type === 'cli_session_id').length,
    catalogs: h.sent.filter(message => message.type === 'delivered_prompt_catalog').length,
    executions: h.scope.markTurnExecutionStart.mock.calls.length,
    bridgeNotifications: h.scope.codexBridgeNotifyCliSessionId.mock.calls.length,
    bindings: h.scope.bindPromptCatalogWriteIdentity.mock.calls.length,
    completionWatchers: h.scope.watchArgvDurableInitialPromptCompletion.mock.calls.length,
    chainCancels: h.cancel.mock.calls.length,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for argv settlement');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function scheduleDeferredProof(h: ReturnType<typeof finalizerHarness>, recheck: () => unknown) {
  h.scope.SUBMIT_DEFERRED_RECHECK_MS = 5;
  h.scope.submitActivityEvidenceSince = () => undefined;
  const chainKey = h.base.schedule(
    'argv opening',
    recheck,
    'transcript',
    'argv-bridge',
    undefined,
    1,
    { turnId: 'om_turn', dispatchAttempt: 1 },
    'failed',
    false,
    h.finalize,
    {
      argvStartGate: h.evaluateGate,
      isCurrent: h.scope.argvTransportIsCurrent,
      deferNativeSessionSettlement: true,
    },
  );
  h.scope.argvChainKey = chainKey;
}

describe('OpenCode argv native settlement state machine', () => {
  it('settles direct proof once across a late gate and replayed receipt', () => {
    const h = finalizerHarness();

    h.finalize(h.nativeId);
    expect(settlementCounts(h)).toEqual({
      nativeIds: 1,
      catalogs: 1,
      executions: 1,
      bridgeNotifications: 1,
      bindings: 1,
      completionWatchers: 1,
      chainCancels: 1,
    });
    expect(h.sent.find(message => message.type === 'delivered_prompt_catalog')).toMatchObject({
      cliSessionId: h.nativeId,
      skillCatalogFingerprint: 'fp-argv',
      wikiIndexFingerprint: 'wiki-argv',
    });

    // The late gate consumes the already-published marker without another IPC.
    expect(h.evaluateGate().holds).toBe(false);
    expect(h.scope.spawnArgvTurnStartPublishedCliSessionId).toBe(h.nativeId);
    h.finalize(h.nativeId);

    expect(settlementCounts(h)).toEqual({
      nativeIds: 1,
      catalogs: 1,
      executions: 1,
      bridgeNotifications: 1,
      bindings: 1,
      completionWatchers: 1,
      chainCancels: 1,
    });
  });

  it('routes a receipt-first deferred proof exclusively through the argv finalizer', async () => {
    const h = finalizerHarness();
    scheduleDeferredProof(h, () => ({ submitted: true, cliSessionId: h.nativeId }));

    // Scheduling alone must not persist or attach before the exact receipt.
    expect(h.scope.lastInitConfig.cliSessionId).toBeUndefined();
    expect(settlementCounts(h).nativeIds).toBe(0);
    await waitFor(() => h.scope.lastInitConfig.cliSessionId === h.nativeId);
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(settlementCounts(h)).toEqual({
      nativeIds: 1,
      catalogs: 1,
      executions: 1,
      bridgeNotifications: 1,
      bindings: 1,
      completionWatchers: 1,
      chainCancels: 1,
    });
  });

  it('recovers a gate publication throw through the next-tick exact receipt', async () => {
    const h = finalizerHarness();
    let receiptCalls = 0;
    let fail = true;
    h.scope.send = vi.fn((message: WorkerToDaemon) => {
      if (message.type === 'cli_session_id' && fail) {
        fail = false;
        throw new Error('injected gate IPC failure');
      }
      h.sent.push(message);
    });
    scheduleDeferredProof(h, () => {
      receiptCalls++;
      return receiptCalls === 1 ? false : { submitted: true, cliSessionId: h.nativeId };
    });

    await waitFor(() => h.scope.watchArgvDurableInitialPromptCompletion.mock.calls.length === 1);
    expect(receiptCalls).toBe(2);
    expect(h.scope.spawnArgvTurnStartProofCliSessionId).toBe(h.nativeId);
    expect(h.scope.spawnArgvTurnStartPublishedCliSessionId).toBe(h.nativeId);
    expect(h.scope.spawnArgvTurnStartEvidenceSeen).toBe(true);
    expect(settlementCounts(h)).toEqual({
      nativeIds: 1,
      catalogs: 1,
      executions: 1,
      bridgeNotifications: 1,
      bindings: 1,
      completionWatchers: 1,
      chainCancels: 1,
    });
    expect(h.evaluateGate().holds).toBe(false);
    expect(settlementCounts(h).nativeIds).toBe(1);
  });

  it('rearms the real deferred chain when finalizer publication returns retry', async () => {
    const h = finalizerHarness();
    let receiptCalls = 0;
    let fail = true;
    h.scope.send = vi.fn((message: WorkerToDaemon) => {
      if (message.type === 'cli_session_id' && fail) {
        fail = false;
        throw new Error('injected deferred finalizer IPC failure');
      }
      h.sent.push(message);
    });
    scheduleDeferredProof(h, () => {
      receiptCalls++;
      return { submitted: true, cliSessionId: h.nativeId };
    });

    await waitFor(() => h.scope.watchArgvDurableInitialPromptCompletion.mock.calls.length === 1);
    expect(receiptCalls).toBe(2);
    expect(h.scope.argvNativeIdentityFinalizationState).toMatchObject({
      settled: true,
      proofCliSessionId: h.nativeId,
      executionStarted: true,
    });
    expect(settlementCounts(h)).toEqual({
      nativeIds: 1,
      catalogs: 1,
      executions: 1,
      bridgeNotifications: 1,
      bindings: 1,
      completionWatchers: 1,
      chainCancels: 1,
    });
    expect(h.finalize(h.nativeId)).toBe('stale');
    expect(h.scope.watchArgvDurableInitialPromptCompletion).toHaveBeenCalledTimes(1);
  });

  it('retries only the same proof after a synchronous native-id send failure', () => {
    const h = finalizerHarness();
    const delivered: WorkerToDaemon[] = [];
    let fail = true;
    h.scope.send = vi.fn((message: WorkerToDaemon) => {
      if (message.type === 'cli_session_id' && fail) throw new Error('injected synchronous IPC failure');
      delivered.push(message);
    });

    expect(h.finalize(h.nativeId)).toBe('retry');
    expect(h.scope.argvNativeIdentityFinalizationState.settled).toBe(false);
    expect(h.scope.argvNativeIdentityFinalizationState.proofCliSessionId).toBe(h.nativeId);
    expect(h.scope.spawnArgvTurnStartPublishedCliSessionId).toBeUndefined();
    expect(settlementCounts(h)).toEqual({
      nativeIds: 0,
      catalogs: 0,
      executions: 0,
      bridgeNotifications: 0,
      bindings: 0,
      completionWatchers: 0,
      chainCancels: 0,
    });
    expect(h.scope.inputDeliveryObservedCliSessionId).toBe(h.nativeId);
    expect(h.scope.lastInitConfig.cliSessionId).toBe(h.nativeId);

    fail = false;
    expect(h.finalize('ses-foreign-retry')).toBe('stale');
    expect(settlementCounts(h).executions).toBe(0);
    expect(h.finalize(h.nativeId)).toBe('settled');

    expect(delivered.filter(message => message.type === 'cli_session_id')).toHaveLength(1);
    expect(delivered.filter(message => message.type === 'delivered_prompt_catalog')).toHaveLength(1);
    expect(h.scope.markTurnExecutionStart).toHaveBeenCalledTimes(1);
    expect(h.scope.codexBridgeNotifyCliSessionId).toHaveBeenCalledTimes(1);
    expect(h.scope.watchArgvDurableInitialPromptCompletion).toHaveBeenCalledTimes(1);
    h.finalize(h.nativeId);
    expect(h.scope.watchArgvDurableInitialPromptCompletion).toHaveBeenCalledTimes(1);
  });
});
