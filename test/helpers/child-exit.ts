import type { ChildProcess } from 'node:child_process';

/**
 * Send SIGKILL to a child and wait until its exit is actually observed.
 *
 * Signal delivery is not process death: under a loaded runner the `exit` event
 * can lag the `kill()` call, and `kill()` can return `false` for a child that
 * is already reaped. A scenario that starts a replacement worker sharing the
 * same tmux session / contract store / submission log MUST gate on this helper
 * instead of racing a fixed timeout and proceeding anyway (R3 P2-1). On timeout
 * the promise rejects; the caller's runner-level `afterEach` cleanup reaps the
 * survivor.
 */
export async function killChildAndWaitExit(
  child: ChildProcess,
  options: { timeoutMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const label = options.label ?? 'child';
  if (child.exitCode !== null || child.signalCode !== null) return;
  const killReturned = child.kill('SIGKILL');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(
        `${label}: SIGKILL sent (child.kill() returned ${killReturned}) but exit was not observed within ${timeoutMs}ms; refusing to start a replacement while the old worker may still be alive`,
      ));
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
