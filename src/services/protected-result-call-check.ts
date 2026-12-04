import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { DaemonToWorker, WorkerToDaemon } from '../types.js';

/** Only the worker holding the original admitted call may confirm a write.
 * No origin token is minted and a new foreground turn cannot answer for it. */
export async function assertProtectedDeliveryCallCurrent(worker: ChildProcess, deliveryRequestId: string): Promise<void> {
  const requestId = randomUUID();
  await new Promise<void>((resolve, reject) => {
    let finished = false;
    const finish = (current: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('exit', onExit);
      if (current) resolve();
      else reject(new Error('protected_result_stale_authority'));
    };
    const onMessage = (message: WorkerToDaemon) => {
      if (message.type === 'plugin_result_delivery_check_result' && message.requestId === requestId) {
        finish(message.current === true);
      }
    };
    const onExit = () => finish(false);
    const timer = setTimeout(onExit, 5_000);
    timer.unref?.();
    worker.on('message', onMessage);
    worker.once('exit', onExit);
    try {
      if (!worker.connected || worker.killed) finish(false);
      else worker.send({ type: 'plugin_result_delivery_check', requestId, deliveryRequestId } satisfies DaemonToWorker);
    } catch { finish(false); }
  });
}
