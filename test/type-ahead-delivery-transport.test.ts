import { describe, expect, it, vi } from 'vitest';
import * as traexContext from '../src/core/traex-native-context.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { settleStaleWriteContinuation } from '../src/services/submit-confirmation.js';
import { CodexRpcDeliveryError } from '../src/codex-rpc-engine.js';

function typeAheadScope() {
  const h = workerSubmitHarness();
  Object.assign(h.scope, {
    currentBotmuxTurnId: 'om_active', isPromptReady: false,
    lastInitConfig: { cliId: 'traex', codexRpcInput: false },
    settleStaleWriteContinuation, dropFailedBridgeMark: vi.fn(),
  });
  h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
    turnId: 'om_next', dispatchAttempt: 1, content: '<role>A</role>\n\n<user_message>hello</user_message>',
  });
  return h;
}

function rpcTypeAheadScope() {
  const h = typeAheadScope();
  Object.assign(h.scope, traexContext, {
    CodexRpcDeliveryError,
    lastInitConfig: { cliId: 'traex', codexRpcInput: true, cliSessionId: 'thread' },
    codexRpcEngine: {
      activeThreadId: 'thread', activeNativeTurnId: undefined,
      canSteerTurn: () => false, sendTurn: vi.fn(),
    },
    rpcTurnsAwaitingActivation: new Map(), rpcActiveOwners: new Map(),
    settlingRpcTerminalOwners: new Map(), rpcTerminalHydrationOwners: new Map(),
    installAwaitingRpcActivation: vi.fn(), clearAwaitingRpcActivation: vi.fn(),
    runAfterAmbiguousSubmissionWrites: async (_backend: unknown, action: () => unknown) => action(),
    acknowledgeNativeInputConsumed: vi.fn(), activateRpcTurnLifecycle: vi.fn(() => true),
    codexBridgeDrainAndMaybeEmit: vi.fn(), awaitingRpcActivationReplayAnchorMs: () => 1,
    installRpcLifecycleFailClosedOwner: vi.fn(), settleSubmission: vi.fn(),
    deferTurnInputCommitUntilSubmission: () => false,
    maybeQueuePostSubmitNativeSessionTitle: () => false, stampMojoTurnMark: vi.fn(),
  });
  h.scope.rpcTurnOwnerKey = loadWorkerFunction('rpcTurnOwnerKey', h.scope);
  h.scope.hybridRpcInputMaySteer = loadWorkerFunction('hybridRpcInputMaySteer', h.scope);
  h.scope.hybridRpcTurnBlocksAdministrativeInput = loadWorkerFunction('hybridRpcTurnBlocksAdministrativeInput', h.scope);
  h.scope.publishTraexNativeContextReceipt = loadWorkerFunction('publishTraexNativeContextReceipt', h.scope);
  h.scope.invalidateTraexNativeContextReceipt = loadWorkerFunction('invalidateTraexNativeContextReceipt', h.scope);
  return h;
}

const receipts = (scope: Record<string, any>) => scope.send.mock.calls
  .map(([event]: any[]) => event).filter((event: any) => event.type === 'type_ahead_delivered');

describe('type-ahead transport fencing', () => {
  it('suppresses a late RPC ACK after the CLI generation changed', async () => {
    const h = rpcTypeAheadScope();
    let releaseAck!: () => void;
    const ackGate = new Promise<void>(resolve => { releaseAck = resolve; });
    h.scope.codexRpcEngine.sendTurn = vi.fn(async (_text: string, _identity: unknown, opts?: any) => {
      opts?.onDispatch?.();
      await ackGate;
      return { nativeTurnId: 'native-next' };
    });
    const flushing = h.flush();
    await vi.waitFor(() => expect(h.scope.codexRpcEngine.sendTurn).toHaveBeenCalledOnce());
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'type_ahead_queued', turnId: 'om_next' }));
    expect(receipts(h.scope)).toEqual([]);
    h.scope.cliSpawnGeneration += 1;
    releaseAck();
    await flushing;
    expect(receipts(h.scope)).toEqual([]);
  });

  it('labels an acknowledged ordinary runner write as runner/queued evidence', async () => {
    const h = typeAheadScope();
    let releaseAck!: () => void;
    const ackGate = new Promise<void>(resolve => { releaseAck = resolve; });
    h.scope.backend = {
      submitTurn: vi.fn(async () => {
        await ackGate;
        return { submitted: true };
      }),
    };
    const flushing = h.flush();
    await vi.waitFor(() => expect(h.scope.backend.submitTurn).toHaveBeenCalledOnce());
    expect(receipts(h.scope)).toEqual([]);
    releaseAck();
    await flushing;
    expect(receipts(h.scope)).toEqual([{
      type: 'type_ahead_delivered', turnId: 'om_next', writeId: expect.any(String), delivery: { channel: 'runner', steer: false }, dispatchAttempt: 1,
    }]);
  });

  it('does not turn a dispatched-but-ambiguous RPC failure into delivery evidence', async () => {
    const h = rpcTypeAheadScope();
    h.scope.codexRpcEngine.sendTurn = vi.fn(async (_text: string, _identity: unknown, opts?: any) => {
      opts?.onDispatch?.();
      throw new CodexRpcDeliveryError('response lost', 'rpc_turn_start_ambiguous', 'ambiguous');
    });
    await h.flush();
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'type_ahead_queued', turnId: 'om_next' }));
    expect(receipts(h.scope)).toEqual([]);
  });

  it('stays without delivery evidence while an ambiguous adapter recheck is unresolved', async () => {
    vi.useFakeTimers();
    try {
      const h = typeAheadScope();
      let releaseRecheck!: (value: boolean) => void;
      const recheckGate = new Promise<boolean>(resolve => { releaseRecheck = resolve; });
      const recheck = vi.fn(() => recheckGate);
      h.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: false, recheck }));
      await h.flush();
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'type_ahead_queued', turnId: 'om_next' }));
      expect(receipts(h.scope)).toEqual([]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(recheck).toHaveBeenCalledOnce();
      expect(receipts(h.scope)).toEqual([]);
      releaseRecheck(false);
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
