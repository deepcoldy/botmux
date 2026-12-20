/**
 * Environment injected into the local test daemons spawned by
 * scripts/run-e2e.ts. Kept as a pure helper so the harness wiring is unit-testable.
 *
 * The Midscene Feishu runner packs several Chromium instances, the mock LLM and
 * a dozen bot daemons onto one 16 GiB CI VM. The production memory-admission
 * default (min(4 GiB, 25% of total) = 3.9 GiB on that runner) is sized for a
 * fleet host with hundreds of live workers; on the E2E runner it falsely
 * blocks spawning a single lightweight mock-LLM worker while Chromium is
 * cold-syncing (run 50034833484: nine blocks at 1.8 GiB available, five RECALL
 * cases lost). The E2E daemons therefore skip the reserve gate unless the
 * operator explicitly configures it via the same env knobs the daemon reads.
 * Production code and its defaults are unchanged when these vars are absent.
 */
export const E2E_WORKER_ADMISSION_ENV = {
  enabled: 'BOTMUX_WORKER_MEMORY_ADMISSION_ENABLED',
  minMib: 'BOTMUX_WORKER_MIN_AVAILABLE_MEMORY_MIB',
} as const;

/**
 * Build the worker-admission env for E2E daemon children.
 *
 * Precedence: an explicit outer value wins (CI workflow or a developer tuning
 * a local run). Setting only the reserve implies admission stays enabled with
 * that reserve. With neither knob set, admission is disabled for the harness.
 */
export function e2eWorkerAdmissionEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const enabled = env[E2E_WORKER_ADMISSION_ENV.enabled]?.trim();
  const minMib = env[E2E_WORKER_ADMISSION_ENV.minMib]?.trim();
  const out: Record<string, string> = {};
  if (enabled !== undefined && enabled !== '') {
    out[E2E_WORKER_ADMISSION_ENV.enabled] = enabled;
  } else if (minMib !== undefined && minMib !== '') {
    out[E2E_WORKER_ADMISSION_ENV.enabled] = 'true';
  } else {
    out[E2E_WORKER_ADMISSION_ENV.enabled] = 'false';
  }
  if (minMib !== undefined && minMib !== '') {
    out[E2E_WORKER_ADMISSION_ENV.minMib] = minMib;
  }
  return out;
}
