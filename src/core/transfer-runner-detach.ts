/**
 * Ask an idle Remote Runner to detach cleanly before session transfer
 * (rolling release handoff or replica migration).
 *
 * A plain SIGTERM skips provider-side detach cleanup, leaving any warm remote
 * agent process behind until the successor reclaims ownership. Issuing a
 * zero-drain detach lets an idle provider stop warm helpers and flush state
 * before the worker exits; a busy runner refuses immediately and timeout falls
 * back to normal worker teardown.
 */
import type { SessionShutdownDetachResult } from '../adapters/backend/types.js';

/** Upper bound for waiting on the provider's detached status; must fit inside
 * the daemon's transfer detach fence. */
export const TRANSFER_RUNNER_DETACH_TIMEOUT_MS = 2_500;

export type TransferRunnerDetachOutcome =
  | { kind: 'skipped' }
  | { kind: 'detached' }
  | { kind: 'refused'; error: string }
  | { kind: 'timed_out' };

interface DetachableBackend {
  prepareShutdownDetach?(
    drainTimeoutMs?: number,
    operationTimeoutMs?: number,
  ): Promise<SessionShutdownDetachResult>;
}

export async function detachIdleRemoteRunnerForTransfer(
  backendType: string | undefined,
  backend: DetachableBackend | null | undefined,
  timeoutMs: number = TRANSFER_RUNNER_DETACH_TIMEOUT_MS,
): Promise<TransferRunnerDetachOutcome> {
  if (backendType !== 'remote-runner' || !backend?.prepareShutdownDetach) return { kind: 'skipped' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<TransferRunnerDetachOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timed_out' }), timeoutMs);
    timer.unref?.();
  });
  // Zero drain timeout: refuse immediately if a turn is currently running.
  const detached = backend.prepareShutdownDetach(0, timeoutMs).then(
    (result): TransferRunnerDetachOutcome => (result.ok
      ? { kind: 'detached' }
      : { kind: 'refused', error: result.error ?? 'unknown' }),
    (error: unknown): TransferRunnerDetachOutcome => ({
      kind: 'refused',
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  try {
    return await Promise.race([detached, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
