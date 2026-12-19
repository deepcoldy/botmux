import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { CodexRpcDeliveryError, CodexRpcEngine } from '../src/codex-rpc-engine.js';
import * as context from '../src/core/traex-native-context.js';
import { pendingInputAllowsTypeAhead, pendingInputMayFlush, shouldStopPendingBatch } from '../src/utils/pending-input-queue.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

/** Execute the real Codex RPC dispatch + prepareNormalWrite closures. This is a
 * retry-semantics regression, not a mock of the preparation being measured. */
describe('Codex RPC retry preparation', () => {
  it('reuses capture, turn-start and write evidence for the same retained item', () => {
    const calls = { capture: 0, started: 0, written: 0, execution: 0, delivery: 0 };
    const item = {
      turnId: 'om_rpc_retry',
      content: 'FULL LEGACY\nRAW USER',
      codexAppInput: { text: 'RAW USER' },
    };
    const scope: Record<string, any> = {
      item,
      codexRpcPreparedGenerations: new WeakMap(),
      normalWritePrepared: false,
      webWireWriteRefused: false,
      webTerminalInputWireDirty: () => false,
      claudeBridgeActive: false,
      bridgeIngest: () => {},
      syncQueuedTurnsFromMarkerDisk: () => {},
      crossPrincipalIsolationOn: () => false,
      promptReadyAtFlushStart: false,
      queuedTypeAheadTurns: [],
      itemsWrittenInThisFlush: 0,
      cliSubmissionInFlight: { item, composerOwned: false },
      typedIntoComposer: false,
      renderer: { markNewTurn: () => {} },
      traexAutoModelRuntimeEligible: () => false,
      rememberSubmittedTurnText: () => undefined,
      durableWrite: false,
      writeBackend: {},
      writeRpcEngine: {},
      writeAdapter: { id: 'codex' },
      effectiveBackendType: 'tmux',
      stuckDetector: undefined,
      noteCliInputWritten: () => { calls.written += 1; },
      msg: item.content,
      logicalMsg: item.content,
      turnSeq: 0,
      bridgeTurnId: undefined,
      cliGenerationTurnWrites: 0,
      cliSpawnGeneration: 1,
      webTerminalInputGeneration: 0,
      cliInterruptGeneration: 0,
      inputDeliveryEvidence: { start: () => { calls.delivery += 1; } },
      codexBridgeActive: false,
      markTurnExecutionStart: () => { calls.execution += 1; },
      submissionPreparationFailed: false,
      SubmissionWriteError: class SubmissionWriteError extends Error {},
      lastInitConfig: { cliId: 'codex' },
      inflightInputs: { onWrite: () => {} },
      setCaptureIdentity: () => { calls.capture += 1; },
      markActiveTurnStarted: () => { calls.started += 1; },
      usageLimitTracker: { beginTurn: () => 0 },
      currentUsageLimitSnapshot: () => ({}),
      writeCliPidMarker: () => {},
      publishSandboxRelayCapability: () => {},
      stampMojoTurnMark: () => {},
      resetFinalTransitionRetryBackoff: () => {},
      log: () => {},
    };
    scope.prepareNormalWrite = loadWorkerFunction('prepareNormalWrite', scope);
    scope.prepareCodexRpcInputDispatch = loadWorkerFunction('prepareCodexRpcInputDispatch', scope);

    scope.prepareCodexRpcInputDispatch(item, scope.prepareNormalWrite);
    scope.prepareCodexRpcInputDispatch(item, scope.prepareNormalWrite);

    expect(calls).toEqual({ capture: 1, started: 1, written: 1, execution: 1, delivery: 1 });
    expect(scope.normalWritePrepared).toBe(true);
    expect(scope.itemsWrittenInThisFlush).toBe(1);
    expect(scope.cliGenerationTurnWrites).toBe(1);
  });

  it('binds the preparation lease to cliSpawnGeneration so preservePending restart re-prepares', () => {
    // Regression for the cross-generation lease: killCli({preservePending:true})
    // keeps the same item but bumps the generation and clears authority /
    // capture / evidence. A stale once-per-item lease must not suppress the
    // new generation's preparation (which would let a later sender's steer
    // inherit the prior sender's native turn).
    const item = { turnId: 'om_restart', content: 'RAW' };
    const scope: Record<string, any> = {
      item,
      cliSpawnGeneration: 1,
      codexRpcPreparedGenerations: new WeakMap(),
    };
    scope.prepareCodexRpcInputDispatch = loadWorkerFunction('prepareCodexRpcInputDispatch', scope);
    const reuseFlags: boolean[] = [];
    const prepare = (reuse: boolean): void => { reuseFlags.push(reuse); };

    scope.prepareCodexRpcInputDispatch(item, prepare);
    scope.prepareCodexRpcInputDispatch(item, prepare);
    // Same generation definite-not-sent retry: reuse the committed preparation.
    expect(reuseFlags).toEqual([false, true]);

    // Generation teardown/restart preserves the item but advances generation.
    scope.cliSpawnGeneration = 2;
    scope.prepareCodexRpcInputDispatch(item, prepare);
    expect(reuseFlags[2]).toBe(false);
    // A further retry inside the new generation reuses that generation's prep.
    scope.prepareCodexRpcInputDispatch(item, prepare);
    expect(reuseFlags).toEqual([false, true, false, true]);
  });

  it('keeps one preparation through the real sendTurn failure → FIFO retry path', async () => {
    const owner = { requestUserOpenId: 'ou_owner', requestLarkAppId: 'cli_app', senderType: 'user' as const };
    const h = workerSubmitHarness();
    const authority = new ActiveTurnAuthority();
    authority.reserve({ turnId: 'om_root', caller: owner, controller: owner });
    authority.markStarted({ turnId: 'om_root', caller: owner, controller: owner });
    Object.assign(h.scope, context, {
      CodexRpcDeliveryError,
      codexRpcPreparedGenerations: new WeakMap(),
      activeTurnAuthority: authority,
      lastInitConfig: { cliId: 'codex', codexRpcInput: true, cliSessionId: 'thread' },
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      durableTurnInFlight: false,
      isPromptReady: true,
      pendingInputAllowsTypeAhead,
      pendingInputMayFlush,
      shouldStopPendingBatch,
      rpcTurnsAwaitingActivation: new Map(),
      rpcActiveOwners: new Map(),
      settlingRpcTerminalOwners: new Map(),
      rpcTerminalHydrationOwners: new Map(),
      installAwaitingRpcActivation: vi.fn(),
      clearAwaitingRpcActivation: vi.fn(),
      runAfterAmbiguousSubmissionWrites: async (_backend: unknown, action: () => unknown) => action(),
      acknowledgeNativeInputConsumed: vi.fn(),
      activateRpcTurnLifecycle: vi.fn(() => true),
      codexBridgeDrainAndMaybeEmit: vi.fn(),
      awaitingRpcActivationReplayAnchorMs: () => 1,
      installRpcLifecycleFailClosedOwner: vi.fn(),
      deferTurnInputCommitUntilSubmission: () => false,
      maybeQueuePostSubmitNativeSessionTitle: () => false,
      stampMojoTurnMark: vi.fn(),
      currentCodexObservedPid: () => undefined,
    });
    h.scope.activeTurnBlocks = (item: any) => authority.blocks(h.scope.turnAuthorityIdentity(item));
    h.scope.freshnessInputQueue.takeRaw = () => h.scope.pendingRawInputs.shift();
    h.scope.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', h.scope);
    h.scope.prepareCodexRpcInputDispatch = loadWorkerFunction('prepareCodexRpcInputDispatch', h.scope);
    h.scope.rpcTurnOwnerKey = loadWorkerFunction('rpcTurnOwnerKey', h.scope);
    h.scope.directRpcTurnBlocksTypeAhead = loadWorkerFunction('directRpcTurnBlocksTypeAhead', h.scope);
    h.scope.hybridRpcInputMaySteer = (...args: any[]) => loadWorkerFunction('hybridRpcInputMaySteer', h.scope)(...args);
    h.scope.hybridRpcTurnBlocksAdministrativeInput = (...args: any[]) =>
      loadWorkerFunction('hybridRpcTurnBlocksAdministrativeInput', h.scope)(...args);
    h.scope.publishTraexNativeContextReceipt = loadWorkerFunction('publishTraexNativeContextReceipt', h.scope);
    h.scope.pendingMessages.length = 0;
    authority.clear();
    const head = {
      turnId: 'om_correction',
      content: '<role>A</role>\n\n<user_message>Use the correction</user_message>',
      trustedCaller: owner,
      codexAppInput: {
        text: 'Use the correction',
        additionalContext: { botmux_steward: { kind: 'application' as const, value: 'hidden steward' } },
      },
    };
    h.scope.pendingMessages.push(head);
    const requests: any[] = [];
    let phase: 'first' | 'retry' = 'first';
    let dead = 0;
    const engine = new CodexRpcEngine({
      cliBin: '/unused', cwd: '/tmp', env: {}, onDead: () => { dead += 1; },
    }, { readCliVersion: () => 'codex-cli 0.177.4' });
    const internal = engine as any;
    internal.threadId = 'thread';
    const openSocket = () => ({ readyState: 1, close() {}, send: (raw: string) => {
      const frame = JSON.parse(raw);
      requests.push(frame);
      queueMicrotask(() => {
        if (phase === 'first') {
          internal.ws = { readyState: 0, close() {}, send() { throw new Error('retry socket closed'); } };
          internal.onMessage(JSON.stringify({ id: frame.id, error: { code: -32600, message: 'unknown field additionalContext' } }));
        } else {
          internal.onMessage(JSON.stringify({ id: frame.id, result: { turn: { id: 'native-after-retry' } } }));
        }
      });
    } });
    internal.ws = openSocket();
    h.scope.codexRpcEngine = engine;
    h.scope.webTerminalInputWireDirty = vi.fn(() => false);
    try {
      await h.flush();
      expect(h.scope.pendingMessages[0]).toBe(head);
      expect(requests).toHaveLength(1);
      expect(h.scope.acknowledgeNativeInputConsumed).not.toHaveBeenCalled();
      const dirtyChecksAfterFirst = h.scope.webTerminalInputWireDirty.mock.calls.length;
      expect(dirtyChecksAfterFirst).toBeGreaterThan(0);

      phase = 'retry';
      internal.ws = openSocket();
      await h.flush();

      expect(h.scope.pendingMessages).toHaveLength(0);
      expect(requests).toHaveLength(2);
      expect(h.scope.setCaptureIdentity).toHaveBeenCalledTimes(1);
      expect(h.scope.markActiveTurnStarted).toHaveBeenCalledTimes(1);
      expect(h.scope.noteCliInputWritten).toHaveBeenCalledTimes(1);
      expect(h.scope.acknowledgeNativeInputConsumed).toHaveBeenCalledTimes(1);
      expect(h.scope.webTerminalInputWireDirty.mock.calls.length).toBeGreaterThan(dirtyChecksAfterFirst);
      expect(requests.map(frame => frame.params.input[0].text)).toEqual([
        'Use the correction',
        '<role>A</role>\n\n<user_message>Use the correction</user_message>',
      ]);
      expect(requests.map(frame => Object.keys(frame.params.additionalContext ?? {}).length)).toEqual([1, 0]);
      expect(dead).toBe(0);
    } finally {
      engine.stop();
    }
  });
});
