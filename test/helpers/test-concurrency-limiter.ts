/**
 * Bounds concurrent heavy test bodies (worker processes, CLI spawns, tmux
 * servers) inside a single `it.concurrent` test file.
 *
 * Vitest defaults to `maxConcurrency: 5` and `bun test` defaults to
 * `--max-concurrency 20`. Explicitly capping active worker/CLI executions to a
 * small constant (typically 3-4) prevents CPU/PTY/tmux contention on 4-vCPU CI
 * shards while still cutting wall-clock time across I/O- and timer-bound cases.
 */
export function createConcurrencyLimiter(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`concurrency limit must be a positive integer, got ${limit}`);
  }
  let active = 0;
  const waiters: Array<() => void> = [];
  async function acquire(): Promise<void> {
    if (active < limit) {
      active += 1;
      return;
    }
    // Slot ownership is handed directly by `release()` without decrementing
    // `active`, preventing a synchronous caller from sneaking in between wake
    // and microtask resumption to exceed `limit`.
    await new Promise<void>(resolve => waiters.push(resolve));
  }
  function release(): void {
    const next = waiters.shift();
    if (next) next();
    else active -= 1;
  }
  return async function runLimited<T>(fn: () => Promise<T>): Promise<T> {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
