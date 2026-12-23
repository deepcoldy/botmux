import { describe, expect, it } from 'vitest';
import { MinimaxFinalReceiver } from '../src/services/minimax-final-control.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

describe('worker Doubao fragmented final recovery', () => {
  it('resets a partial final when the ACP turn identity advances', () => {
    const delivered: Array<Record<string, unknown>> = [];
    const receiver = new MinimaxFinalReceiver(
      payload => delivered.push(payload),
      undefined,
      () => 'Doubao',
    );
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'doubao' },
      cliAdapter: { runnerFramedInput: true },
      minimaxFinalReceiver: receiver,
      currentBotmuxTurnId: 'turn-one',
      currentBotmuxDispatchAttempt: 0,
      captureIdentityAnnounced: true,
      captureRevision: 0,
      workerSessionEventScope: undefined,
      send() {},
      clearRunnerIdleRecovery() {},
    };
    scope.hasMinimaxFinalControl = loadWorkerFunction('hasMinimaxFinalControl', scope);
    const setCaptureIdentity = loadWorkerFunction('setCaptureIdentity', scope);
    const current = () => ({ turnId: scope.currentBotmuxTurnId, dispatchAttempt: scope.currentBotmuxDispatchAttempt });

    expect(receiver.accept('final-start', { id: 'old', total: 2, turnId: 'turn-one', dispatchAttempt: 0 }, current())).toBe(true);
    expect(receiver.accept('final-chunk', { id: 'old', index: 0, data: Buffer.from('stale').toString('base64') }, current())).toBe(true);

    setCaptureIdentity('turn-two', 0);
    expect(receiver.accept('final-start', { id: 'new', total: 1, turnId: 'turn-two', dispatchAttempt: 0 }, current())).toBe(true);
    expect(receiver.accept('final-chunk', { id: 'new', index: 0, data: Buffer.from('complete answer').toString('base64') }, current())).toBe(true);
    expect(receiver.accept('final-end', { id: 'new', total: 1, turnId: 'turn-two', dispatchAttempt: 0 }, current())).toBe(true);

    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toMatchObject({ turnId: 'turn-one', errorCode: 'execution_failed' });
    expect(delivered[1]).toMatchObject({ turnId: 'turn-two', dispatchAttempt: 0, content: 'complete answer' });
    expect(delivered[1]).not.toHaveProperty('errorCode');
  });
});
