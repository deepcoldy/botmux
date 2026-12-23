/**
 * Contention-resistant timing for ReDoS / linear-scan regression tests.
 *
 * The old assertions compared a single wall-clock sample against a tight
 * 500/1000 ms ceiling. In a 50-file shared Bun batch on an oversubscribed CI
 * runner the same guarded ~1 MB scan was observed at 1663 ms wall while its
 * on-CPU cost stayed around 0.3-0.5 s: run-queue preemption inflates wall time
 * but `process.cpuUsage()` only counts time the process actually spent on CPU.
 *
 * The deterministic budget-gate assertion (for example
 * `hasExcessiveLinkLabelWork(input)`) is the primary mutation killer and must be
 * asserted next to these timings; the CPU bound here is the retained
 * end-to-end complexity tripwire. `wallMs` is returned for diagnostics but is
 * deliberately NOT asserted: it is the scheduling-sensitive quantity this
 * helper exists to avoid, and a true stall is already covered by the runner's
 * per-test timeout.
 *
 * The measured function must be pure / idempotent: it is invoked once for a
 * warm-up and then `samples` times.
 */
export interface WorkMeasurement<T> {
  /** The result of the final measured run. */
  value: T;
  /** Best (minimum) on-CPU time across samples, in milliseconds. */
  cpuMs: number;
  /** Best (minimum) wall time across samples, in milliseconds. */
  wallMs: number;
}

export function measureWork<T>(run: () => T, samples = 2): WorkMeasurement<T> {
  // Move JIT compilation / lazy regex compilation out of the measured samples.
  run();
  let cpuMs = Number.POSITIVE_INFINITY;
  let wallMs = Number.POSITIVE_INFINITY;
  let value!: T;
  for (let index = 0; index < samples; index += 1) {
    const cpuStart = process.cpuUsage();
    const wallStart = performance.now();
    value = run();
    wallMs = Math.min(wallMs, performance.now() - wallStart);
    const cpuDelta = process.cpuUsage(cpuStart);
    cpuMs = Math.min(cpuMs, (cpuDelta.user + cpuDelta.system) / 1000);
  }
  return { value, cpuMs, wallMs };
}
