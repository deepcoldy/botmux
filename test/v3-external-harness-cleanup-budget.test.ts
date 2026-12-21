import { describe, expect, it } from 'vitest';

import {
  CLEANUP_RETRY_BUDGET_MS,
  COMPOSITE_CLEANUP_HOOK_TIMEOUT_MS,
  COMPOSITE_TEARDOWN_PREREQ_BOUND_MS,
  cleanupBotRuns,
  trackTempDir,
} from './helpers/v3-external-harness.js';

// Must stay in sync with the unit project's hookTimeout in vitest.config.ts.
const UNIT_HOOK_TIMEOUT_MS = 30_000;

function persistentEnotempty(): (path: string) => void {
  return () => {
    const error = new Error("ENOTEMPTY: directory not empty, rmdir '/virtual/run/sub'") as NodeJS.ErrnoException;
    error.code = 'ENOTEMPTY';
    throw error;
  };
}

describe('cleanupBotRuns timing contract (#3245)', () => {
  it('surfaces the real ENOTEMPTY (with code) once the injected budget elapses', async () => {
    trackTempDir('/virtual/pr5664-regression');
    const start = Date.now();
    await expect(
      cleanupBotRuns({ budgetMs: 120, remove: persistentEnotempty() }),
    ).rejects.toMatchObject({ code: 'ENOTEMPTY' });
    const elapsed = Date.now() - start;
    // The 250ms retry sleep means one round elapses; the injected budget is
    // honored, so it must not wait the default 22s.
    expect(elapsed).toBeGreaterThanOrEqual(120);
    expect(elapsed).toBeLessThan(2_000);
  });

  it('keeps the dedicated-hook budget under the unit hookTimeout with margin', () => {
    expect(CLEANUP_RETRY_BUDGET_MS).toBeLessThan(UNIT_HOOK_TIMEOUT_MS);
    // Room for one trailing 250ms sleep + rm pass + scheduler slack.
    expect(UNIT_HOOK_TIMEOUT_MS - CLEANUP_RETRY_BUDGET_MS).toBeGreaterThanOrEqual(2_000);
  });

  it('gives composite hooks a timeout covering prereq wait + cleanup budget + margin', () => {
    // The 30s hookTimeout is measured from the WHOLE afterEach, so a 10s
    // prerequisite wait plus the 22s cleanup budget would otherwise cross it
    // and vitest would report "Hook timed out" instead of the real ENOTEMPTY.
    expect(COMPOSITE_CLEANUP_HOOK_TIMEOUT_MS).toBeGreaterThan(UNIT_HOOK_TIMEOUT_MS);
    expect(COMPOSITE_CLEANUP_HOOK_TIMEOUT_MS).toBeGreaterThan(
      COMPOSITE_TEARDOWN_PREREQ_BOUND_MS + CLEANUP_RETRY_BUDGET_MS,
    );
    const margin = COMPOSITE_CLEANUP_HOOK_TIMEOUT_MS
      - COMPOSITE_TEARDOWN_PREREQ_BOUND_MS - CLEANUP_RETRY_BUDGET_MS;
    expect(margin).toBeGreaterThanOrEqual(2_000);
  });
});
