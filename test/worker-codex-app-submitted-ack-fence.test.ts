import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { CodexAppTurnDispatchQueue } from '../src/utils/codex-app-turn-dispatch.js';
import { CodexAppTurnLiveness, CodexAppReadyAuthority, applyTrustedCodexAppActivityMarker } from '../src/utils/codex-app-turn-liveness.js';
import { committedCodexAppSequence, cancelCodexAppDispatch as cancelDurableDispatch } from '../src/utils/codex-app-dispatch-ledger.js';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import {
  CodexAppControlSequenceFence, CodexAppControlFinalAssembler, CodexAppControlReplayWindow,
  CodexAppControlRecordApplicationGate, parseCodexAppControlWireRecord, verifyCodexAppSignedControlMarker,
  encodeCodexAppSignedControlMarker, encodeCodexAppControlAck,
} from '../src/utils/codex-app-control.js';

afterEach(() => vi.useRealTimers());

function fixture() {
  const sessionId = 'session-submitted-ack-race';
  const generation = 'g'.repeat(43);
  const challenge = 'c'.repeat(43);
  const pair = generateKeyPairSync('ed25519');
  const trustedCaller = { requestLarkAppId: 'cli_original', requestUserOpenId: 'ou_original', senderType: 'user' as const };
  const entry = { state: 'prepared', dispatchId: 'dispatch-original', turnId: 'om_original', dispatchAttempt: 3,
    requesterOpenId: 'ou_original', requesterIsBot: false, deliverySink: 'lark', trustedCaller };
  const queue = new CodexAppTurnDispatchQueue(); queue.restore([entry]);
  const authority = new ActiveTurnAuthority();
  let resolveOrigin!: (ok: boolean) => void;
  let resolveCancel!: (ok: boolean) => void;
  const origin = new Promise<boolean>(resolve => { resolveOrigin = resolve; });
  const cancel = new Promise<boolean>(resolve => { resolveCancel = resolve; });
  const socket: any = { destroyed: false, write: vi.fn(() => true), destroy: vi.fn(() => { socket.destroyed = true; }) };
  const replayWindow = new CodexAppControlReplayWindow();
  const scope: Record<string, any> = {
    sessionId, currentBotmuxTurnId: 'om_finished', currentBotmuxDispatchAttempt: 2,
    queuedTypeAheadTurns: [], codexAppGenerationCommits: [{ generation, committedThrough: 41 }],
    codexAppRecoveredDispatches: [entry], codexAppTurnDispatchQueue: queue,
    codexAppControlProven: true, codexAppControlStateValue: { status: 'active', identities: [{ generation }] },
    codexAppControlChannelId: 1, codexAppControlEndpointEpoch: 'epoch', codexAppControlActiveSocket: socket,
    codexAppControlReplayWindow: replayWindow, codexAppControlRecordApplicationGate: new CodexAppControlRecordApplicationGate(),
    lastInitConfig: { cliId: 'codex-app', sessionId, larkAppId: 'cli_original', managedOriginAckGeneration: 5 },
    activeTurnAuthority: authority, pendingMessages: [], retiredTurnIds: new Set(), settledAbsorbedTurnsByKey: new Map(),
    emittedTurnTerminals: { statusOf: () => undefined }, turnTerminalEmitted: () => false,
    workerSessionEventScope: { isExecutionSettled: () => false },
    isCodexAppCliId, applyTrustedCodexAppActivityMarker, codexAppTurnLiveness: new CodexAppTurnLiveness(),
    codexAppReadyAuthority: new CodexAppReadyAuthority(), codexAppCompletionAwaitingFinal: false,
    cleanupCodexAppControlBootstrap: vi.fn(), revokePromptReadiness: vi.fn(), idleDetector: { reset: vi.fn() },
    failCodexAppControlGeneration: vi.fn(), rejectCodexAppControlMarker: vi.fn(), log: vi.fn(),
    parseCodexAppControlWireRecord, verifyCodexAppSignedControlMarker, encodeCodexAppControlAck, committedCodexAppSequence,
    bindSessionExecutionEvent: (fn: () => unknown) => fn,
    bindSessionPhysicalObservation: (fn: () => unknown) => fn,
    requestCodexAppDispatchTransition: () => cancel,
    setCaptureIdentity: (turnId: string, attempt: number, caller: string) => {
      scope.currentBotmuxTurnId = turnId; scope.currentBotmuxDispatchAttempt = attempt; scope.turnCallerOpenId = caller;
    },
    markerIdentityTurnId: (id: string) => id,
  };
  scope.adoptInitialActiveTurn = loadWorkerFunction('adoptInitialActiveTurn', scope);
  scope.markerQueuedTurnStillLive = loadWorkerFunction('markerQueuedTurnStillLive', scope);
  for (const name of ['activeAuthorityMatchesMarker', 'confirmCodexAppSubmittedOrigin', 'takeCodexAppSubmittedTurn',
    'retireCodexAppDispatchForDurableReplay', 'handleTrustedCodexAppMarker', 'handleCodexAppControlLine']) {
    scope[name] = loadWorkerFunction(name, scope);
  }
  scope.publishSandboxRelayCapability = () => {
    scope.sandboxRelayCapability = { turnId: scope.currentBotmuxTurnId, dispatchAttempt: scope.currentBotmuxDispatchAttempt,
      applied: origin };
    return true;
  };
  const connection: any = { socket, channelId: 1, epoch: 'epoch', authenticated: true, challenge,
    identity: { generation, publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') },
    sequenceFence: new CodexAppControlSequenceFence(), finalAssembler: new CodexAppControlFinalAssembler() };
  const encoded = encodeCodexAppSignedControlMarker(pair.privateKey, sessionId, generation, challenge, 42,
    'activity', { phase: 'submitted', replyTurnId: 'om_original', atMs: 1000 });
  const submit = () => scope.handleCodexAppControlLine(connection, encoded);
  const retire = () => scope.retireCodexAppDispatchForDurableReplay('om_original', 3);
  const reconnect = () => {
    const nextChallenge = 'd'.repeat(43);
    const nextSocket: any = { destroyed: false, write: vi.fn(() => true), destroy: vi.fn(() => { nextSocket.destroyed = true; }) };
    const nextConnection: any = { socket: nextSocket, channelId: 1, epoch: 'epoch', authenticated: true, challenge: nextChallenge,
      identity: { generation, publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') },
      sequenceFence: new CodexAppControlSequenceFence(), finalAssembler: new CodexAppControlFinalAssembler() };
    scope.codexAppControlActiveSocket = nextSocket;
    const replay = encodeCodexAppSignedControlMarker(pair.privateKey, sessionId, generation, nextChallenge, 42,
      'activity', { phase: 'submitted', replyTurnId: 'om_original', atMs: 1000 });
    return { socket: nextSocket, submit: () => scope.handleCodexAppControlLine(nextConnection, replay),
      expectedAck: `${encodeCodexAppControlAck(sessionId, generation, nextChallenge, 42)}\n` };
  };
  return { scope, socket, origin, cancel, resolveOrigin, resolveCancel, replayWindow, submit, retire, reconnect,
    expectedAck: `${encodeCodexAppControlAck(sessionId, generation, challenge, 42)}\n` };
}

describe('Codex App submitted final ACK fence', () => {
  it('does not ACK after real durable retirement removes the exact head and ledger', async () => {
    vi.useFakeTimers();
    const h = fixture();
    const apply = h.scope.handleTrustedCodexAppMarker;
    let retired!: Promise<boolean>;
    h.scope.requestCodexAppDispatchTransition = () => Promise.resolve(true);
    h.scope.handleTrustedCodexAppMarker = async (...args: any[]) => {
      const result = await apply(...args);
      if (args[0] === 'activity' && result) retired = h.retire();
      await retired;
      return result;
    };
    const submitted = h.submit();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scope.activeTurnAuthority.snapshot()).toMatchObject({ turnId: 'om_original', dispatchAttempt: 3 });
    h.resolveOrigin(true);
    await submitted;
    await expect(retired).resolves.toBe(true);
    expect(h.scope.codexAppTurnDispatchQueue.size()).toBe(0);
    expect(h.scope.codexAppRecoveredDispatches).toHaveLength(0);
    expect(h.replayWindow.hasSeen('g'.repeat(43), 42)).toBe(false);
    expect(h.socket.write).not.toHaveBeenCalled();
    expect(h.socket.destroyed).toBe(true);
    expect(h.scope.rejectCodexAppControlMarker).toHaveBeenCalled();
  });

  it('ACKs and commits the exact unchanged submitted head', async () => {
    vi.useFakeTimers();
    const h = fixture();
    const submitted = h.submit();
    await vi.advanceTimersByTimeAsync(0);
    h.resolveOrigin(true);
    await submitted;
    expect(h.replayWindow.hasSeen('g'.repeat(43), 42)).toBe(true);
    expect(h.socket.write).toHaveBeenCalledWith(h.expectedAck);
    expect(h.socket.destroyed).toBe(false);
  });

  it('shares a rejected fence with every waiter on a replayed connection', async () => {
    vi.useFakeTimers();
    const h = fixture();
    const apply = h.scope.handleTrustedCodexAppMarker;
    let retired!: Promise<boolean>;
    h.scope.requestCodexAppDispatchTransition = () => Promise.resolve(true);
    h.scope.handleTrustedCodexAppMarker = async (...args: any[]) => {
      const result = await apply(...args);
      if (args[0] === 'activity' && result) retired = h.retire();
      await retired;
      return result;
    };
    const first = h.submit();
    await vi.advanceTimersByTimeAsync(0);
    const replay = h.reconnect();
    const second = replay.submit();
    await vi.advanceTimersByTimeAsync(0);
    h.resolveOrigin(true);
    await Promise.all([first, second]);
    await expect(retired).resolves.toBe(true);
    expect(h.replayWindow.hasSeen('g'.repeat(43), 42)).toBe(false);
    expect(h.socket.write).not.toHaveBeenCalled();
    expect(replay.socket.write).not.toHaveBeenCalled();
    expect(h.socket.destroyed).toBe(true);
    expect(replay.socket.destroyed).toBe(true);
  });

  it.each([true, false])('withholds ACK while durable cancellation is pending or ambiguous (ACK ok=%s)', async cancelAckOk => {
    vi.useFakeTimers();
    const h = fixture();
    let durable = structuredClone(h.scope.codexAppRecoveredDispatches);
    h.scope.requestCodexAppDispatchTransition = () => {
      const cancelled = cancelDurableDispatch(durable, {
        dispatchId: 'dispatch-original', turnId: 'om_original', dispatchAttempt: 3,
      });
      if (!cancelled.ok) throw new Error(cancelled.error);
      durable = cancelled.ledger;
      return h.cancel;
    };
    const apply = h.scope.handleTrustedCodexAppMarker;
    let retired!: Promise<boolean>;
    h.scope.handleTrustedCodexAppMarker = async (...args: any[]) => {
      const result = await apply(...args);
      if (args[0] === 'activity' && result) retired = h.retire();
      return result;
    };
    const submitted = h.submit();
    await vi.advanceTimersByTimeAsync(0);
    h.resolveOrigin(true);
    await submitted;
    expect(durable).toHaveLength(0);
    h.resolveCancel(cancelAckOk);
    await expect(retired).resolves.toBe(cancelAckOk);
    expect(h.replayWindow.hasSeen('g'.repeat(43), 42)).toBe(false);
    expect(h.socket.write).not.toHaveBeenCalled();
    expect(h.socket.destroyed).toBe(true);
    expect(h.scope.codexAppTurnDispatchQueue.size()).toBe(cancelAckOk ? 0 : 1);
    expect(h.scope.codexAppRecoveredDispatches).toHaveLength(cancelAckOk ? 0 : 1);
  });

  it('does not replay a submitted ACK after retirement even if its first ACK was lost', async () => {
    vi.useFakeTimers();
    const h = fixture();
    const submitted = h.submit();
    await vi.advanceTimersByTimeAsync(0);
    h.resolveOrigin(true);
    await submitted;
    expect(h.socket.write).toHaveBeenCalledWith(h.expectedAck);
    h.scope.requestCodexAppDispatchTransition = () => Promise.resolve(true);
    await expect(h.retire()).resolves.toBe(true);
    expect(h.scope.codexAppTurnDispatchQueue.size()).toBe(0);
    expect(h.scope.codexAppRecoveredDispatches).toHaveLength(0);
    const replay = h.reconnect();
    await replay.submit();
    expect(replay.socket.write).not.toHaveBeenCalled();
    expect(replay.socket.destroyed).toBe(true);
  });

  it('keeps an unchanged submitted replay idempotent', async () => {
    vi.useFakeTimers();
    const h = fixture();
    const submitted = h.submit();
    await vi.advanceTimersByTimeAsync(0);
    h.resolveOrigin(true);
    await submitted;
    const replay = h.reconnect();
    await replay.submit();
    expect(replay.socket.write).toHaveBeenCalledWith(replay.expectedAck);
    expect(replay.socket.destroyed).toBe(false);
  });
});
