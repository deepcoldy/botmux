import { loadWorkerFunction } from "./helpers/worker-function-harness.js";
import { expect, it, vi } from 'vitest';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { MinimaxFinalReceiver } from '../src/services/minimax-final-control.js';

function liveTurn() {
  const { scope: s, flush } = workerSubmitHarness();
  Object.assign(s, {
    lastInitConfig: { cliId: 'onlyloops' }, isPromptReady: false,
    currentBotmuxTurnId: 'host', currentBotmuxDispatchAttempt: 1,
    codexBridgeFallbackActive: () => false,
    currentTurnHasFinalEvidence: () => true,
    markTurnRetired: vi.fn(),
    stampMojoTurnMark: vi.fn(), settleSubmission: vi.fn(), scheduleFinalTransitionRetry: vi.fn(),
    setCaptureIdentity: (id: string, attempt: number) => {
      s.currentBotmuxTurnId = id;
      s.currentBotmuxDispatchAttempt = attempt;
    },
  });
  s.cliAdapter.id = 'onlyloops';
  s.cliAdapter.writeInput.mockResolvedValue({ submitted: true });
  return { s, flush };
}

it('keeps the OnlyLoops host until ACP final even after IM final delivery', async () => {
  const { s, flush } = liveTurn();
  const first = s.pendingMessages[0];
  const second = { turnId: 'next', content: 'another follow-up' };
  s.pendingMessages.push(second);
  await flush();
  expect(s.currentBotmuxTurnId).toBe('host');
  expect(s.pendingMessages).toEqual([first, second]);
  expect(s.cliAdapter.writeInput).not.toHaveBeenCalled();
  expect(s.scheduleFinalTransitionRetry).not.toHaveBeenCalled();
  expect(s.emitTurnTerminal).not.toHaveBeenCalled();
  const deliver = vi.fn();
  const receiver = new MinimaxFinalReceiver(deliver);
  const final = () => receiver.accept('final', { turnId: 'host', dispatchAttempt: 1, content: 'done' },
    { turnId: s.currentBotmuxTurnId, dispatchAttempt: s.currentBotmuxDispatchAttempt });
  final();
  expect(deliver).toHaveBeenCalledOnce();
  s.turnTerminalEmitted = (id: string, attempt: number) => id === 'host' && attempt === 1;
  s.isPromptReady = true;
  await flush();
  expect(s.currentBotmuxTurnId).toBe(first.turnId);
  expect(s.cliAdapter.writeInput).toHaveBeenCalledOnce();
  expect(s.pendingMessages).toEqual([second]);
  final();
  expect(deliver).toHaveBeenCalledOnce();
});

it('still allows a live OnlyLoops steer before IM final', async () => {
  const { s, flush } = liveTurn();
  s.currentTurnHasFinalEvidence = () => false;
  await flush();
  expect(s.cliAdapter.writeInput).toHaveBeenCalledOnce();
  expect(s.currentBotmuxTurnId).toBe('host');
  expect(s.queuedTypeAheadTurns).toMatchObject([{ turnId: 'delivery' }]);
});

it('drains the pending input once if ready races the write refusal', async () => {
  const { s, flush } = liveTurn();
  const transaction = s.runAmbiguousSubmissionTransaction;
  s.runAmbiguousSubmissionTransaction = async (...args: unknown[]) => {
    try { return await transaction(...args); }
    catch {
      // A backend submission fence can rewrap a pre-write refusal.
      s.isPromptReady = true;
      throw new s.SubmissionWriteError('rewrapped', undefined, false);
    }
  };
  await flush();
  await vi.waitFor(() => expect(s.cliAdapter.writeInput).toHaveBeenCalledOnce());
  expect(s.pendingMessages).toHaveLength(0);
  expect(s.currentBotmuxTurnId).toBe('delivery');
  expect(s.scheduleFinalTransitionRetry).not.toHaveBeenCalled();
});

it('does not hold a successor after the exact native terminal, even before prompt-ready', async () => {
  const { s, flush } = liveTurn();
  s.turnTerminalEmitted = (id: string, attempt: number) => id === 'host' && attempt === 1;
  await flush();
  expect(s.cliAdapter.writeInput).toHaveBeenCalledOnce();
  expect(s.currentBotmuxTurnId).toBe('delivery');
});

it('leaves the existing post-final rotation alone for other adapters', async () => {
  const { s, flush } = liveTurn();
  s.lastInitConfig.cliId = s.cliAdapter.id = 'atomcode';
  await flush();
  expect(s.cliAdapter.writeInput).toHaveBeenCalledOnce();
  expect(s.currentBotmuxTurnId).toBe('delivery');
});

it('holds C when the PID marker advances to an unacknowledged steer B before A finishes', async () => {
  const { s, flush } = liveTurn();
  let delivered = false;
  s.currentTurnHasFinalEvidence = () => delivered && s.currentBotmuxTurnId === 'host';
  await flush();
  expect(s.queuedTypeAheadTurns[0].turnId).toBe('delivery');
  delivered = true;
  Object.assign(s, {
    cliPidMarker: 'marker', rpcEnginePidMarker: undefined, existsSync: () => true,
    readFileSync: () => JSON.stringify({ turnId: 'delivery', dispatchAttempt: 1 }),
    withPidMarkerLock: (_: string, read: () => void) => read(),
    syncSettledAbsorbedTurnsFromParsed: vi.fn(), workerSessionEventScope: undefined,
    retireTerminatedMarkerTurn: () => false, retireSkippedQueuedPrefix: vi.fn(),
    rememberQueuedTurnAdvanceForPendingReady: vi.fn(),
  });
  s.syncQueuedTurnsFromMarkerDisk = loadWorkerFunction('syncQueuedTurnsFromMarkerDisk', s);
  const c = { turnId: 'C', content: 'after delivery' };
  s.pendingMessages.push(c);
  await flush();
  expect(s.syncSettledAbsorbedTurnsFromParsed).toHaveBeenCalled();
  expect(s.currentBotmuxTurnId).toBe('host');
  expect(s.pendingMessages).toEqual([c]);
  expect(s.cliAdapter.writeInput).toHaveBeenCalledOnce();
  const deliver = vi.fn();
  new MinimaxFinalReceiver(deliver).accept('final', { turnId: 'host', dispatchAttempt: 1, content: 'done' },
    { turnId: s.currentBotmuxTurnId, dispatchAttempt: s.currentBotmuxDispatchAttempt });
  expect(deliver).toHaveBeenCalledOnce();
  s.turnTerminalEmitted = () => true;
  s.syncQueuedTurnsFromMarkerDisk();
  expect(s.currentBotmuxTurnId).toBe('delivery');
});

it('holds the 17th pending OnlyLoops turn in the worker until the runner drains', async () => {
  const { s, flush } = liveTurn();
  s.currentTurnHasFinalEvidence = () => false;
  const head = s.pendingMessages[0];
  s.queuedTypeAheadTurns.push(...Array.from({ length: 16 }, (_, i) => ({ turnId: `queued-${i}` })));
  await flush();
  expect(s.cliAdapter.writeInput).not.toHaveBeenCalled();
  expect(s.pendingMessages).toEqual([head]);
  s.queuedTypeAheadTurns.length = 0;
  s.isPromptReady = true;
  await flush();
  expect(s.cliAdapter.writeInput).toHaveBeenCalledOnce();
  expect(s.pendingMessages).toEqual([]);
});

it('steers interactive follow-ups after mid-turn IM final delivery without rotating host capture', async () => {
  const { s, flush } = liveTurn();
  s.currentBotmuxDispatchAttempt = undefined;
  s.shouldStopPendingBatch = () => false;
  s.pendingMessages.length = 0;
  s.pendingMessages.push(
    { turnId: 'follow-b', content: 'second question' },
    { turnId: 'follow-c', content: 'third question' },
  );
  await flush();
  expect(s.currentBotmuxTurnId).toBe('host');
  expect(s.markTurnRetired).not.toHaveBeenCalled();
  expect(s.pendingMessages).toEqual([]);
  expect(s.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
  expect(s.queuedTypeAheadTurns.map((q: { turnId: string }) => q.turnId)).toEqual(['follow-b', 'follow-c']);
  const deliver = vi.fn();
  new MinimaxFinalReceiver(deliver).accept('final', { turnId: 'host', content: 'done' },
    { turnId: s.currentBotmuxTurnId, dispatchAttempt: s.currentBotmuxDispatchAttempt });
  expect(deliver).toHaveBeenCalledOnce();
});
