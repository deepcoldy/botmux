import { describe, expect, it, vi } from 'vitest';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { noteTypeAheadDelivery, noteTypeAheadPromptTurn, dropTypeAheadPromptTurn } from '../src/core/type-ahead-prompt-queue.js';
import { sessionWaiting } from '../src/core/session-waiting.js';
import { settleStaleWriteContinuation } from '../src/services/submit-confirmation.js';
import type { DaemonSession } from '../src/core/types.js';

function typeAheadHarness() {
  const h = workerSubmitHarness();
  Object.assign(h.scope, {
    currentBotmuxTurnId: 'om_active',
    isPromptReady: false,
    // Prove the actual adapter-write receipt wins over the spawn-time RPC preference.
    lastInitConfig: { cliId: 'traex', codexRpcInput: true },
    settleStaleWriteContinuation,
    dropFailedBridgeMark: vi.fn(),
  });
  h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
    turnId: 'om_next', dispatchAttempt: 1, content: 'payload',
  });
  return h;
}

function projectedDelivery(scope: Record<string, any>) {
  const ds = {
    session: { status: 'active', rootMessageId: 'om_root', cliId: 'traex' },
    worker: { killed: false }, workerGeneration: 1, currentTurnId: 'om_next', lastScreenStatus: 'working',
    captureIdentity: { workerGeneration: 1, revision: 1, turnId: 'om_active', dispatchAttempt: 1 },
    streamCardDisplayTarget: { messageId: 'om_card', publication: 1, mode: 'waiting-exact-turn', turnId: 'om_next' },
  } as unknown as DaemonSession;
  for (const [event] of scope.send.mock.calls) {
    if (event.type === 'type_ahead_queued') noteTypeAheadPromptTurn(ds, event.turnId, event.writeId);
    else if (event.type === 'type_ahead_delivered') noteTypeAheadDelivery(ds, event.turnId, event.writeId, event.delivery);
    else if (event.type === 'type_ahead_turn_dropped') dropTypeAheadPromptTurn(ds, event.turnId);
  }
  return sessionWaiting(ds, 1_000)?.dispatch;
}

function deliveryEvents(scope: Record<string, any>) {
  return scope.send.mock.calls.map(([event]: any[]) => event)
    .filter((event: any) => event.type === 'type_ahead_delivered');
}

describe('type-ahead completed-write receipts', () => {
  it.each([
    ['void success', undefined],
    ['explicit acknowledgement', { submitted: true }],
  ])('stays Pending while a %s write is unresolved and uses the actual adapter channel', async (_name, writeResult) => {
    const h = typeAheadHarness();
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
    let writeCompleted = false;
    h.scope.cliAdapter.writeInput = vi.fn(async () => {
      await writeGate;
      writeCompleted = true;
      return writeResult;
    });

    const flushing = h.flush();
    await vi.waitFor(() => expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce());
    expect(writeCompleted).toBe(false);
    expect(deliveryEvents(h.scope)).toEqual([]);
    expect(projectedDelivery(h.scope)).toEqual({ state: 'pending', cliId: 'traex' });

    releaseWrite();
    await flushing;
    expect(writeCompleted).toBe(true);
    expect(deliveryEvents(h.scope)).toEqual([{
      type: 'type_ahead_delivered', turnId: 'om_next', writeId: expect.any(String), delivery: { channel: 'adapter-write' }, dispatchAttempt: 1,
    }]);
    // codexRpcInput=true must not turn this actual paste-mode write into Steer.
    expect(projectedDelivery(h.scope)).toEqual({ state: 'queued', cliId: 'traex' });
  });

  it('never emits a delivery receipt for an untouched pre-write refusal', async () => {
    vi.useFakeTimers();
    try {
      const h = typeAheadHarness();
      h.scope.cliAdapter.writeInput = vi.fn(async () => ({
        submitted: false, submissionDisposition: 'untouched', failureReason: 'pre-write refusal',
      }));
      await h.flush();
      expect(deliveryEvents(h.scope)).toEqual([]);
      expect(projectedDelivery(h.scope)).toEqual({ state: 'pending', cliId: 'traex' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the receipt when the write continuation became stale before completion', async () => {
    const h = typeAheadHarness();
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
    h.scope.cliAdapter.writeInput = vi.fn(async () => {
      await writeGate;
      return { submitted: true };
    });
    const flushing = h.flush();
    await vi.waitFor(() => expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce());
    h.scope.cliSpawnGeneration += 1;
    releaseWrite();
    await flushing;
    expect(deliveryEvents(h.scope)).toEqual([]);
    expect(projectedDelivery(h.scope)).toEqual({ state: 'pending', cliId: 'traex' });
  });
});
