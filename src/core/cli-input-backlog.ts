import type { ChildProcess } from 'node:child_process';
import type { DaemonSession } from './types.js';
import type { WorkerToDaemon } from '../types.js';

export type WorkerCliInputBacklog = Omit<Extract<WorkerToDaemon, { type: 'cli_input_backlog' }>, 'type'>;

/** Latest queue report from each worker process. A replacement worker starts
 * with no inherited report; exit handling removes the retired process's entry. */
const workerCliInputBacklogs = new WeakMap<ChildProcess, WorkerCliInputBacklog>();

export function recordWorkerCliInputBacklog(worker: ChildProcess, backlog: WorkerCliInputBacklog): void {
  if (!backlog.pending && !backlog.writingTurnId) {
    workerCliInputBacklogs.delete(worker);
    return;
  }
  workerCliInputBacklogs.set(worker, {
    pending: backlog.pending,
    ...(backlog.writingTurnId ? { writingTurnId: backlog.writingTurnId } : {}),
    ...(backlog.writingTurnId && backlog.writingDispatchAttempt !== undefined
      ? { writingDispatchAttempt: backlog.writingDispatchAttempt } : {}),
  });
}

export function clearWorkerCliInputBacklog(worker: ChildProcess): WorkerCliInputBacklog | undefined {
  const previous = workerCliInputBacklogs.get(worker);
  workerCliInputBacklogs.delete(worker);
  return previous;
}

/** The live worker still owns input its CLI has not accepted. This is separate
 * from Session.queued, which means a parked session without a running worker. */
export function hasReportedCliInputBacklog(ds: DaemonSession): boolean {
  return !!ds.worker && workerCliInputBacklogs.get(ds.worker)?.pending === true;
}
