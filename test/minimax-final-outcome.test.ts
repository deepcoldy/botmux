import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { resolveCodexAppFinalTurnIdentity } from '../src/adapters/cli/codex-app-turn.js';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import { normalizeFinalUsage } from '../src/services/codex-app-runner-protocol.js';
import { bridgePostText } from '../src/services/bridge-fallback-gate.js';
import { runnerFinalOutcome, appRunnerSilenceDisposition } from '../src/services/runner-final-outcome.js';
import { isNativeGatewayCoreProcess } from '../src/core/runtime-mode.js';
import { MinimaxFinalReceiver } from '../src/services/minimax-final-control.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';

function runner(cliId = 'minimax') {
  const send = vi.fn();
  const terminal = vi.fn();
  // The real production function retires the finalized turn here; use the real
  // tracker (not a stub) so a final actually moves replay state the tests can
  // assert on.
  const inflightInputs = new InflightInputTracker();
  const scope = {
    lastInitConfig: { cliId }, isCodexAppCliId, normalizeFinalUsage,
    resolveCodexAppFinalTurnIdentity, bridgePostText, runnerFinalOutcome, appRunnerSilenceDisposition, isNativeGatewayCoreProcess,
    currentBotmuxTurnId: 'om_current', currentBotmuxDispatchAttempt: 2,
    send, emitTurnTerminal: terminal, log: vi.fn(), cliName: () => cliId,
    inflightInputs,
  };
  return { scope, send, terminal, inflightInputs, final: loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
    'handleTrustedCodexAppMarker', scope,
  ) };
}

describe('MiniMax final marker downstream settlement', () => {
  it.each(['unrecognized', null, { code: 'cancelled' }])('fails closed for unknown MiniMax error %j', async errorCode => {
    const worker = runner();
    await worker.final('final', { content: 'diagnostic', errorCode, turnId: 'om_current' });
    expect(worker.terminal.mock.calls[0].slice(0, 4)).toEqual(['om_current', 'failed', 'execution_failed', 2]);
  });

  it('does not impose MiniMax error semantics on other runners', async () => {
    const worker = runner('dsh');
    await worker.final('final', { content: 'answer', errorCode: 'cancelled', turnId: 'om_current' });
    expect(worker.terminal.mock.calls[0].slice(0, 4)).toEqual(['om_current', 'completed', undefined, 2]);
  });
  it.each(['turn_budget_exhausted', 'execution_failed'])('forwards %s as a diagnostic and a failed terminal', async errorCode => {
    const worker = runner();
    expect(await worker.final('final', { content: 'native diagnostic', errorCode, turnId: 'om_current' })).toBe(true);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'final_output', turnId: 'om_current', dispatchAttempt: 2,
      content: 'native diagnostic', turnFailed: true, turnFailureCode: errorCode,
    }));
    expect(worker.terminal).toHaveBeenCalledWith('om_current', 'failed', errorCode, 2, undefined, undefined, expect.any(Number),
      undefined, undefined, undefined, undefined, undefined);
    // Recovery is a new turn: no error state leaks into its successful final.
    worker.scope.currentBotmuxTurnId = 'om_next';
    await worker.final('final', { content: 'recovered', turnId: 'om_next' });
    expect(worker.send.mock.calls.at(-1)?.[0].turnFailed).toBeUndefined();
    expect(worker.terminal.mock.calls.at(-1)?.slice(0, 4)).toEqual(['om_next', 'completed', undefined, 2]);
  });

  it('settles cancellation without forwarding an error message as a successful answer', async () => {
    const worker = runner();
    await worker.final('final', { content: 'stopped', errorCode: 'cancelled', turnId: 'om_current' });
    expect(worker.send).not.toHaveBeenCalled();
    expect(worker.terminal.mock.calls[0].slice(0, 4)).toEqual(['om_current', 'cancelled', 'cancelled', 2]);
  });

  it('does not let earlier explicit output suppress a native failure diagnostic', async () => {
    const worker = runner();
    await worker.final('final', { content: 'native diagnostic', errorCode: 'turn_budget_exhausted',
      turnId: 'om_current', startedAtMs: Date.now() - 100 });
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ turnFailed: true, turnFailureCode: 'turn_budget_exhausted' }));
  });

  it.each(['minimax', 'dsh', 'mira'])('preserves ordinary %s success', async cli => {
    const worker = runner(cli);
    // A trusted final settles the turn: it must leave replay tracking (a later
    // CLI exit must not carry this input into a fresh session). The filter is
    // exact-turn, so a different in-flight input survives.
    worker.inflightInputs.onWrite({ content: 'ask', turnId: 'om_current' });
    worker.inflightInputs.onWrite({ content: 'queued', turnId: 'om_queued' });
    await worker.final('final', { content: 'answer', turnId: 'om_current' });
    expect(worker.send.mock.calls[0][0]).toMatchObject({ content: 'answer', turnId: 'om_current' });
    expect(worker.send.mock.calls[0][0].turnFailed).toBeUndefined();
    expect(worker.terminal.mock.calls[0].slice(0, 4)).toEqual(['om_current', 'completed', undefined, 2]);
    expect(worker.inflightInputs.onCliExit()).toBe(1);
    expect(worker.inflightInputs.takeCarryOver().map(item => item.turnId)).toEqual(['om_queued']);
  });

  it.each([{ turnId: 'om_old' }, { turnId: 'om_current', dispatchAttempt: 1 }])('rejects stale failure identity %j', async identity => {
    const worker = runner();
    expect(await worker.final('final', { content: 'late', errorCode: 'execution_failed', ...identity })).toBe(false);
    expect(worker.send).not.toHaveBeenCalled();
    expect(worker.terminal).not.toHaveBeenCalled();
  });
});

describe('MiniMax fragmented final settlement', () => {
  it('logs stale turn and attempt markers without settling the active turn', () => {
    const deliver = vi.fn(), log = vi.fn();
    const receiver = new MinimaxFinalReceiver(deliver, log);
    const owner = { turnId: 'turn-b', dispatchAttempt: 2 };
    receiver.accept('final', { turnId: 'turn-a', content: 'old' }, owner);
    receiver.accept('final', { ...owner, dispatchAttempt: 1, content: 'late' }, owner);
    expect(deliver).not.toHaveBeenCalled();
    expect(log.mock.calls.map(call => call[0])).toEqual([
      'rejected final marker with mismatched turn (marker=turn-a, current=turn-b)',
      'rejected final marker with mismatched dispatch attempt (marker=1, current=2)',
    ]);
    receiver.accept('final', { ...owner, content: 'ok' }, owner);
    expect(deliver).toHaveBeenCalledExactlyOnceWith({ ...owner, content: 'ok' });
  });

  it.each(['single-final', 'final-end', 'transaction'])(
    'rejects a stale %s with the same turnId before accepting the current attempt', scenario => {
      const deliver = vi.fn(), log = vi.fn();
      const receiver = new MinimaxFinalReceiver(deliver, log);
      const stale = { turnId: 'om_current', dispatchAttempt: 1 };
      const current = { turnId: 'om_current', dispatchAttempt: 2 };
      const id = 'tx-stale';
      if (scenario === 'single-final') {
        receiver.accept('final', { ...stale, content: 'old answer' }, current);
      } else if (scenario === 'final-end') {
        receiver.accept('final-end', { ...stale, id, total: 1 }, current);
      } else {
        receiver.accept('final-start', { ...stale, id, total: 1 }, current);
        receiver.accept('final-chunk', { id, index: 0, data: Buffer.from('old answer').toString('base64') }, current);
        receiver.accept('final-end', { ...stale, id, total: 1 }, current);
      }
      expect(deliver).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(scenario === 'transaction' ? 2 : 1);
      for (const [message] of log.mock.calls) {
        expect(message).toContain('mismatched dispatch attempt (marker=1, current=2)');
      }

      receiver.accept('final', { ...current, content: 'current answer' }, current);
      expect(deliver).toHaveBeenCalledExactlyOnceWith({ ...current, content: 'current answer' });
    });

  it.each(['gap', 'timeout', 'exit', 'interleaved', 'invalid-start', 'missing-start'])(
    'settles the identified turn exactly once on %s and preserves the next turn', scenario => {
      vi.useFakeTimers();
      try {
        const worker = runner();
        const receiver = new MinimaxFinalReceiver(payload => { void worker.final('final', payload); });
        const owner = { turnId: 'om_current', dispatchAttempt: 2 };
        const start = { ...owner, id: 'tx-current', total: scenario === 'invalid-start' ? -1 : 2 };
        if (scenario !== 'missing-start') receiver.accept('final-start', start, owner);
        if (scenario === 'gap') receiver.accept('final-chunk', { id: start.id, index: 1, data: 'YQ==' }, owner);
        if (scenario === 'timeout') vi.runAllTimers();
        if (scenario === 'exit') receiver.interrupt();
        if (scenario === 'interleaved') receiver.accept('thread', { threadId: 'native' }, owner);
        if (scenario !== 'missing-start') expect(worker.terminal).toHaveBeenCalledTimes(1);
        receiver.accept('final-end', start, owner);
        receiver.accept('final-end', start, owner);
        expect(worker.terminal).toHaveBeenCalledTimes(1);
        expect(worker.terminal.mock.calls[0].slice(0, 4)).toEqual(['om_current', 'failed', 'execution_failed', 2]);
        expect(worker.send.mock.calls[0][0]).toMatchObject({ type: 'final_output', turnFailed: true, turnId: 'om_current' });

        receiver.reset(); worker.scope.currentBotmuxTurnId = 'om_next';
        const next = { ...owner, turnId: 'om_next' };
        receiver.accept('final-end', start, next);
        receiver.accept('final', { ...next, content: 'next answer' }, next);
        expect(worker.terminal.mock.calls.map(c => [c[0], c[1]])).toEqual([['om_current', 'failed'], ['om_next', 'completed']]);
      } finally { vi.useRealTimers(); }
    });

  it('replaces an overflowed deferred final with an explicit failure at its FIFO position', () => {
    const deliver = vi.fn(), log = vi.fn();
    const receiver = new MinimaxFinalReceiver(deliver, log, () => 'Qoder CLI', {
      shouldDefer: () => true,
      maxFrames: 1,
      maxBytes: 1_024,
    });
    const current = { turnId: 'turn-current', dispatchAttempt: 1 };
    receiver.accept('final', { turnId: 'turn-queued-1', dispatchAttempt: 1, content: 'retained' }, current);
    receiver.accept('final', { turnId: 'turn-queued-2', dispatchAttempt: 1, content: 'overflow' }, current);

    expect(log).toHaveBeenCalledTimes(1);
    receiver.replayDeferred({ turnId: 'turn-queued-1', dispatchAttempt: 1 });
    receiver.replayDeferred({ turnId: 'turn-queued-2', dispatchAttempt: 1 });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[0][0]).toMatchObject({ turnId: 'turn-queued-1', content: 'retained' });
    expect(deliver.mock.calls[1][0]).toMatchObject({ turnId: 'turn-queued-2', errorCode: 'execution_failed' });
  });

  it('atomically replaces a partially buffered chunk transaction with one failure outcome', () => {
    const deliver = vi.fn();
    const receiver = new MinimaxFinalReceiver(deliver, undefined, () => 'Qoder CLI', {
      shouldDefer: () => true,
      maxFrames: 32,
      maxBytes: 160,
    });
    const current = { turnId: 'turn-current', dispatchAttempt: 1 };
    const owner = { turnId: 'turn-large', dispatchAttempt: 1 };
    receiver.accept('final-start', { ...owner, id: 'large-tx', total: 2 }, current);
    receiver.accept('final-chunk', { id: 'large-tx', index: 0, data: Buffer.alloc(256, 65).toString('base64') }, current);
    // Late fragments of the failed transaction are consumed by its overflow
    // outcome and must not leak into the current or a subsequent owner.
    receiver.accept('final-chunk', { id: 'large-tx', index: 1, data: Buffer.alloc(16, 66).toString('base64') }, current);
    receiver.accept('final-end', { ...owner, id: 'large-tx', total: 2 }, current);

    receiver.replayDeferred(owner);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][0]).toMatchObject({ ...owner, errorCode: 'execution_failed' });
  });

  it('keeps one compact terminal outcome per overflow owner without a reserve cutoff', () => {
    const deliver = vi.fn();
    const receiver = new MinimaxFinalReceiver(deliver, undefined, () => 'Qoder CLI', {
      shouldDefer: () => true,
      maxFrames: 1,
      maxBytes: 1_024,
    });
    const current = { turnId: 'turn-current', dispatchAttempt: 1 };
    const owners = Array.from({ length: 258 }, (_, index) => ({ turnId: `turn-${index}`, dispatchAttempt: 1 }));
    for (const owner of owners) {
      receiver.accept('final', { ...owner, content: `content-${owner.turnId}` }, current);
    }
    for (const owner of owners) receiver.replayDeferred(owner);

    expect(deliver).toHaveBeenCalledTimes(owners.length);
    expect(deliver.mock.calls[0][0]).toMatchObject({ turnId: 'turn-0', content: 'content-turn-0' });
    for (const [index, call] of deliver.mock.calls.slice(1).entries()) {
      expect(call[0]).toMatchObject({ turnId: `turn-${index + 1}`, errorCode: 'execution_failed' });
    }
  });
});
