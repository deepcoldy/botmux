import { describe, expect, it, vi } from 'vitest';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';
import {
  dropTypeAheadPromptTurn,
  noteTypeAheadDelivery,
  noteTypeAheadPromptTurn,
  promoteTypeAheadPromptTurn,
  reconcileTypeAheadPromptTurns,
} from '../src/core/type-ahead-prompt-queue.js';
import { sessionWaiting } from '../src/core/session-waiting.js';
import { settleStaleWriteContinuation } from '../src/services/submit-confirmation.js';
import type { DaemonSession } from '../src/core/types.js';

function makeDs(worker: any, generation: number): DaemonSession {
  return {
    session: {
      sessionId: 'adversarial-delivery', rootMessageId: 'om_root', cliId: 'traex',
      status: 'active', workerGeneration: generation,
    },
    worker, workerGeneration: generation,
    currentTurnId: 'om_same', lastScreenStatus: 'working',
    captureIdentity: { workerGeneration: generation, revision: 1, turnId: 'om_active', dispatchAttempt: 1 },
    streamCardDisplayTarget: {
      messageId: 'om_card', publication: 1, mode: 'waiting-exact-turn', turnId: 'om_same',
    },
  } as unknown as DaemonSession;
}

function daemonHandler(ds: DaemonSession, worker: any, generation: number) {
  const env: Record<string, any> = {
    ds, worker, workerGeneration: generation,
    noteTypeAheadPromptTurn, noteTypeAheadDelivery, dropTypeAheadPromptTurn,
    promoteTypeAheadPromptTurn, reconcileTypeAheadPromptTurns,
    logger: { debug: vi.fn(), warn: vi.fn() }, t: 'adversarial',
    botCfg: {}, sessionCliId: () => ds.session.cliId,
  };
  return loadWorkerPoolClosure<(event: any) => Promise<void>>('handleLegacyWorkerMessage', env);
}

function typeAheadWorker(dispatchAttempt: number, write: () => Promise<any>) {
  const h = workerSubmitHarness();
  Object.assign(h.scope, {
    currentBotmuxTurnId: 'om_active', isPromptReady: false,
    lastInitConfig: { cliId: 'traex', codexRpcInput: false },
    settleStaleWriteContinuation, dropFailedBridgeMark: vi.fn(),
  });
  h.scope.cliAdapter.writeInput = vi.fn(write);
  h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
    turnId: 'om_same', dispatchAttempt, content: 'payload',
  });
  return h;
}

function queuedWriteIds(scope: Record<string, any>): string[] {
  return scope.send.mock.calls.map(([event]: any[]) => event)
    .filter((event: any) => event.type === 'type_ahead_queued')
    .map((event: any) => event.writeId);
}

describe('type-ahead delivery write identity', () => {
  it('same-worker durable retry must not reuse the previous completed write receipt', async () => {
    const worker = { killed: false };
    const ds = makeDs(worker, 1);
    const handle = daemonHandler(ds, worker, 1);
    const h = typeAheadWorker(1, async () => ({ submitted: true }));
    h.scope.send = vi.fn((event: any) => { void handle(event); });
    await h.flush();
    expect(sessionWaiting(ds, 1_000)?.dispatch?.state).toBe('queued');

    let releaseSecond!: () => void;
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    h.scope.cliAdapter.writeInput.mockImplementation(async () => {
      await secondGate;
      return { submitted: true };
    });
    h.scope.pendingMessages.push({ turnId: 'om_same', dispatchAttempt: 2, content: 'retry' });
    const flushing = h.flush();
    await vi.waitFor(() => expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2));
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'type_ahead_queued', turnId: 'om_same' }));
    expect(new Set(queuedWriteIds(h.scope)).size).toBe(2);
    // Attempt 2 is still unresolved; attempt 1's receipt must not speak for it.
    expect(sessionWaiting(ds, 1_001)?.dispatch?.state).toBe('pending');

    releaseSecond();
    await flushing;
    expect(sessionWaiting(ds, 1_002)?.dispatch?.state).toBe('queued');
  });

  it('replacement-worker replay must not reuse the predecessor completed write receipt', async () => {
    const worker1 = { killed: false };
    const ds = makeDs(worker1, 1);
    const handle1 = daemonHandler(ds, worker1, 1);
    const first = typeAheadWorker(1, async () => ({ submitted: true }));
    first.scope.send = vi.fn((event: any) => { void handle1(event); });
    await first.flush();
    expect(sessionWaiting(ds, 1_000)?.dispatch?.state).toBe('queued');

    let releaseReplay!: () => void;
    const replayGate = new Promise<void>(resolve => { releaseReplay = resolve; });
    const worker2 = { killed: false };
    ds.worker = worker2 as any;
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    ds.captureIdentity!.workerGeneration = 2;
    const handle2 = daemonHandler(ds, worker2, 2);
    const replay = typeAheadWorker(2, async () => {
      await replayGate;
      return { submitted: true };
    });
    replay.scope.send = vi.fn((event: any) => { void handle2(event); });

    const flushing = replay.flush();
    await vi.waitFor(() => expect(replay.scope.cliAdapter.writeInput).toHaveBeenCalledOnce());
    expect(replay.scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'type_ahead_queued', turnId: 'om_same' }));
    expect(queuedWriteIds(replay.scope)[0]).not.toBe(queuedWriteIds(first.scope)[0]);
    // The replacement has only made its pre-write observation; no write has completed in generation 2.
    expect(sessionWaiting(ds, 1_001)?.dispatch?.state).toBe('pending');

    releaseReplay();
    await flushing;
    expect(sessionWaiting(ds, 1_002)?.dispatch?.state).toBe('queued');
  });

  it('a drop during an unresolved write rejects its late receipt (control)', async () => {
    const worker = { killed: false };
    const ds = makeDs(worker, 1);
    const handle = daemonHandler(ds, worker, 1);
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
    const h = typeAheadWorker(1, async () => {
      await writeGate;
      return { submitted: true };
    });
    h.scope.send = vi.fn((event: any) => { void handle(event); });
    const flushing = h.flush();
    await vi.waitFor(() => expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce());
    await handle({ type: 'type_ahead_turn_dropped', turnId: 'om_same' });
    releaseWrite();
    await flushing;
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
    expect(sessionWaiting(ds, 1_001)?.dispatch?.state).toBe('pending');
  });
});
