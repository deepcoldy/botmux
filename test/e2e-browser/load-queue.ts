/**
 * A serial queue with bounded queueing and execution. An expired caller's task
 * is skipped if it never started. Execution timeout starts a new generation:
 * the stale task still owns only its old (caller-closed) resource and can never
 * hold the new generation's tail, even if it never settles.
 */
export class BoundedSerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private generation = 0;

  constructor(
    private readonly waitTimeoutMs: number,
    private readonly executionTimeoutMs = 0,
  ) {}

  async push<T>(task: () => Promise<T>): Promise<T> {
    const enqueuedAt = Date.now();
    const generation = this.generation;
    const previousTail = this.tail;
    let started = false;
    let expired = false;
    let queueTimer: ReturnType<typeof setTimeout> | undefined;
    let executionTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectTimedOut!: (error: Error) => void;
    const timedOut = new Promise<never>((_, reject) => { rejectTimedOut = reject; });
    queueTimer = setTimeout(() => {
      if (!started) {
        // Latch rejection, not just the wall-clock comparison: a timer/clock
        // interleaving must never let an already-rejected task start later.
        expired = true;
        rejectTimedOut(new Error(`Queue wait exceeded ${this.waitTimeoutMs}ms`));
      }
    }, this.waitTimeoutMs);

    const run = previousTail.then(() => {
      if (expired || Date.now() - enqueuedAt >= this.waitTimeoutMs) {
        throw new Error(`Queue wait exceeded ${this.waitTimeoutMs}ms; skipping the expired task`);
      }
      started = true;
      if (this.executionTimeoutMs > 0) {
        executionTimer = setTimeout(() => {
          if (generation === this.generation) {
            // Do not wait for a browser protocol call that stayed pending even
            // after its context was closed. Already queued callers retain their
            // own bounded wait; new callers immediately get this fresh tail.
            this.generation += 1;
            this.tail = Promise.resolve();
          }
          rejectTimedOut(new Error(`Queue task execution exceeded ${this.executionTimeoutMs}ms`));
        }, this.executionTimeoutMs);
      }
      return task();
    });
    this.tail = run.then(() => undefined, () => undefined);

    try {
      return await Promise.race([run, timedOut]);
    } finally {
      if (queueTimer) clearTimeout(queueTimer);
      if (executionTimer) clearTimeout(executionTimer);
    }
  }
}
