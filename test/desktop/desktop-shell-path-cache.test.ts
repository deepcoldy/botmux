import { describe, expect, it } from 'vitest';
import { shellProbeCacheTtlMs } from '../../src/desktop/main/external-runtime.js';

/**
 * Regression for the 5s state-poll amplification in the Electron fleet-owner
 * path: `createElectronFleetOwner` calls `probeShellPathEnv()` on every poll,
 * and the shared probe cache used to grant the 5-minute TTL only when the
 * shell's `which -a botmux` found a bin. A source checkout or an
 * absolute-path owner can recover a valid shell PATH while finding no
 * `botmux` bin, so the entry expired after the 5s miss TTL and the shell
 * ladder (up to four synchronous login shells) was re-spawned on every poll.
 *
 * The TTL policy is a pure seam so this test runs under both Vitest and bun
 * without module mocks, fake timers, or child-process stubs (the checked-in
 * Vitest-only allowlist policy forbids those APIs in new tests).
 */
describe('shell probe cache TTL policy', () => {
  it('treats a recovered PATH without a botmux bin as a long-lived cache hit', () => {
    const pathOnly = shellProbeCacheTtlMs({
      bins: [],
      pathEnv: '/opt/homebrew/bin:/usr/bin:/bin',
    });
    const withBin = shellProbeCacheTtlMs({
      bins: ['/Users/tester/.botmux/bin/botmux'],
      pathEnv: '/opt/homebrew/bin:/usr/bin:/bin',
    });

    // PATH-only success must get the same long TTL as a probe that found a bin.
    expect(pathOnly).toBe(withBin);
    // The long TTL is measured in minutes, not one poll period.
    expect(pathOnly).toBeGreaterThanOrEqual(60_000);
  });

  it('keeps a total probe miss on the short one-poll TTL', () => {
    const miss = shellProbeCacheTtlMs({ bins: [] });
    const pathOnly = shellProbeCacheTtlMs({ bins: [], pathEnv: '/usr/bin:/bin' });

    // A result with neither PATH nor bins stays short so a CLI installed while
    // the app is open is discovered within one ~5s refresh.
    expect(miss).toBeLessThanOrEqual(10_000);
    expect(pathOnly).toBeGreaterThan(miss);
  });
});
