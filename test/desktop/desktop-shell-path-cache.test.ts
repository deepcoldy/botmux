import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Regression for the 5s state-poll amplification in the Electron fleet-owner
 * path: `createElectronFleetOwner` calls `probeShellPathEnv()` on every poll,
 * and the shared probe cache used to grant the 5-minute TTL only when the
 * shell's `which -a botmux` found a bin. A source checkout or an
 * absolute-path owner can recover a valid shell PATH while finding no `botmux`
 * bin, so the entry expired after the 5s miss TTL and the shell ladder (up to
 * four synchronous login shells) was re-spawned on every poll.
 *
 * The cache is module-private and only serves the production-default
 * execFileSync, so the child-process boundary is mocked and the clock is faked
 * to drive the TTL branches deterministically. This file uses vi.hoisted /
 * vi.resetModules and is deferred from the bun leg by
 * `test/helpers/bun-leg-selectors.ts`; the vitest unit project covers it.
 */
const probeState = vi.hoisted(() => ({
  calls: 0,
  mode: 'empty' as 'empty' | 'hit',
}));

vi.mock('node:child_process', () => ({
  execFileSync: () => {
    probeState.calls += 1;
    if (probeState.mode === 'hit') {
      return '__BOTMUX_PATH__/opt/homebrew/bin:/usr/bin:/bin\n/Users/tester/.botmux/bin/botmux\n';
    }
    return '__BOTMUX_PATH__/opt/homebrew/bin:/usr/bin:/bin\n';
  },
}));

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');

beforeAll(() => {
  // probeShellPathEnv is darwin-only; the cache logic under test is platform
  // independent but the early return would skip it on this Linux host.
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
});

afterAll(() => {
  if (originalPlatformDescriptor) {
    Object.defineProperty(process, 'platform', originalPlatformDescriptor);
  }
  vi.useRealTimers();
});

async function loadProbeModule() {
  vi.resetModules();
  return import('../../src/desktop/main/external-runtime.js');
}

async function ladderSize(): Promise<number> {
  const { shellPathProbes } = await import('../../src/desktop/shared/shell-path-probes.js');
  return shellPathProbes(process.env).length;
}

describe('probeShellPathEnv cache TTL', () => {
  it('keeps a recovered PATH on the long cache when the shell found no botmux bin', async () => {
    vi.useFakeTimers();
    probeState.mode = 'empty';
    probeState.calls = 0;
    const mod = await loadProbeModule();
    const probes = await ladderSize();

    expect(mod.probeShellPathEnv()).toBe('/opt/homebrew/bin:/usr/bin:/bin');
    expect(probeState.calls).toBe(probes);

    // Inside the old 5s miss TTL the entry is served from cache.
    vi.advanceTimersByTime(1_000);
    mod.probeShellPathEnv();
    expect(probeState.calls).toBe(probes);

    // One poll interval later (~5s) the PATH-only success must STILL be cached
    // (long TTL), instead of re-running the whole shell ladder.
    vi.advanceTimersByTime(4_001);
    mod.probeShellPathEnv();
    expect(probeState.calls).toBe(probes);
  });

  it('refreshes shell discovery after the long TTL when bins were found', async () => {
    vi.useFakeTimers();
    probeState.mode = 'hit';
    probeState.calls = 0;
    const mod = await loadProbeModule();
    const probes = await ladderSize();

    mod.probeShellPathEnv();
    expect(probeState.calls).toBe(probes);

    // Well past the old 5s miss TTL but inside the 5-minute hit TTL.
    vi.advanceTimersByTime(10_000);
    mod.probeShellPathEnv();
    expect(probeState.calls).toBe(probes);

    // Past the long TTL the ladder runs again.
    vi.advanceTimersByTime(300_001);
    mod.probeShellPathEnv();
    expect(probeState.calls).toBe(probes * 2);
  });
});
