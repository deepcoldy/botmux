import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The keychain probe is a synchronous spawn on the Dashboard polling path.
// This file mocks child_process so the TTL cache can be proven to avoid
// repeated `security` calls; it is vitest-only (module mock), hence the
// checked-in vitest-only allowlist.
const mocks = vi.hoisted(() => ({ spawnSync: vi.fn() }));
vi.mock('node:child_process', () => ({ spawnSync: mocks.spawnSync }));

import {
  __resetKeychainProbeCache,
  claudeKeychainProbe,
} from '../src/services/oncall-improvement/darwin-review.js';

const source = '/home/tester/.claude';

describe('claudeKeychainProbe TTL cache', () => {
  beforeEach(() => {
    __resetKeychainProbeCache();
    mocks.spawnSync.mockReset();
  });
  afterEach(() => __resetKeychainProbeCache());

  it('reuses a positive existence result within the TTL and refreshes after it', () => {
    mocks.spawnSync.mockReturnValue({ status: 0, stdout: Buffer.from('metadata'), stderr: Buffer.alloc(0) });
    const t0 = 1_000_000;
    expect(claudeKeychainProbe(source, t0)).toBe(true);
    expect(claudeKeychainProbe(source, t0 + 10_000)).toBe(true);
    expect(mocks.spawnSync).toHaveBeenCalledTimes(1);
    expect(claudeKeychainProbe(source, t0 + 30_001)).toBe(true);
    expect(mocks.spawnSync).toHaveBeenCalledTimes(2);
  });

  it('caches a negative result so a locked keychain cannot stall every poll', () => {
    mocks.spawnSync.mockReturnValue({ status: 44, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    expect(claudeKeychainProbe(source, 100)).toBe(false);
    expect(claudeKeychainProbe(source, 200)).toBe(false);
    expect(mocks.spawnSync).toHaveBeenCalledTimes(1);
  });

  it('keys the cache by service so two config dirs do not share a result', () => {
    mocks.spawnSync.mockReturnValue({ status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    claudeKeychainProbe('/home/tester/.claude', 1);
    claudeKeychainProbe('/home/tester/other-claude', 2);
    expect(mocks.spawnSync).toHaveBeenCalledTimes(2);
  });
});
