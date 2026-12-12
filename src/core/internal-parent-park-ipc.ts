import type { ChildProcess } from 'node:child_process';
import type { SessionCommandContext } from '../services/session-contract.js';
import type { WorkerToDaemon } from '../types.js';
import { sendWorkerIpc } from './worker-ipc.js';
import type { InternalParentWaitRecord } from './internal-parent-wait.js';

/** Daemon adapter. The caller prepares the wait record BEFORE this method and
 * keeps the initiating tool response withheld. A native confirmed result is
 * checked against both the trusted child channel and exact admission tuple. */
export function sendInternalParentPark(worker: ChildProcess, record: InternalParentWaitRecord, sessionCommand: SessionCommandContext,
  timeoutMs = 16_000): Promise<'confirmed' | 'refused' | 'unknown'> {
  if (!sessionCommand.runtime || sessionCommand.execution?.turnId !== record.turn.turnId
    || sessionCommand.execution.dispatchAttempt !== record.turn.dispatchAttempt) return Promise.resolve('refused');
  return new Promise(resolve => {
    let done = false;
    const finish = (outcome: 'confirmed' | 'refused' | 'unknown') => {
      if (done) return; done = true; clearTimeout(timer); worker.off('message', receive); worker.off('exit', exited); resolve(outcome);
    };
    const receive = (raw: unknown) => {
      const message = raw as WorkerToDaemon;
      if (message?.type !== 'internal_parent_park_result' || message.requestId !== record.stopRequestId
        || message.turnId !== record.turn.turnId || message.dispatchAttempt !== record.turn.dispatchAttempt) return;
      const context = message.sessionContract;
      if (context?.version !== 2 || context.session.appId !== record.turn.larkAppId || context.session.sessionId !== record.turn.sessionId
        || context.producer.generation !== record.execution.workerGeneration || context.scope.execution?.turnId !== record.turn.turnId
        || context.scope.execution.dispatchAttempt !== record.turn.dispatchAttempt
        || context.scope.execution.executionId !== sessionCommand.execution!.executionId
        || context.scope.runtime?.runtimeId !== sessionCommand.runtime!.runtimeId || context.scope.runtime.epoch !== sessionCommand.runtime!.epoch) return;
      if (['confirmed', 'refused', 'unknown'].includes(message.outcome)) finish(message.outcome);
    };
    const exited = () => finish('unknown');
    const timer = setTimeout(() => finish('unknown'), timeoutMs); timer.unref?.();
    worker.on('message', receive); worker.once('exit', exited);
    void sendWorkerIpc(worker, { type: 'internal_parent_park', requestId: record.stopRequestId, turnId: record.turn.turnId,
      dispatchAttempt: record.turn.dispatchAttempt, execution: record.execution, timeoutMs: Math.max(1, timeoutMs - 1000), sessionCommand }).catch(() => finish('unknown'));
  });
}
