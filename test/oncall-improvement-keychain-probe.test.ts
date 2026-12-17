import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The keychain probe is a synchronous spawn on the Dashboard polling path.
// This file mocks child_process so the TTL cache can be proven to avoid
// repeated security calls.
vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

import { spawnSync } from 'node:child_process';
import {
  __resetKeychainProbeCache,
  claudeKeychainLookup,
} from '../src/services/oncall-improvement/darwin-review.js';

const mocks = { spawnSync: vi.mocked(spawnSync) };

const home = '/home/tester';
const identity = { home, user: 'tester' };
const source = home + '/.claude';

describe('Claude Keychain probe cache', () => {
  beforeEach(() => {
    __resetKeychainProbeCache();
    mocks.spawnSync.mockReset();
  });
  afterEach(() => __resetKeychainProbeCache());

  it('reuses only the lookup status within the TTL and refreshes after it', () => {
    mocks.spawnSync.mockReturnValue({ status: 0, stdout: Buffer.from('metadata') });
    const t0 = 1_000_000;
    expect(claudeKeychainLookup(source, identity, true, t0)).toEqual({ status: 'found' });
    expect(claudeKeychainLookup(source, identity, true, t0 + 10_000)).toEqual({ status: 'found' });
    expect(mocks.spawnSync).toHaveBeenCalledTimes(1);
    expect(claudeKeychainLookup(source, identity, true, t0 + 30_001)).toEqual({ status: 'found' });
    expect(mocks.spawnSync).toHaveBeenCalledTimes(2);
  });

  it.each([[44, 'absent'], [36, 'unavailable']])('caches the lookup failure status %i without conflating missing and locked items', (status, expected) => {
    mocks.spawnSync.mockReturnValue({ status });
    expect(claudeKeychainLookup(source, identity, true, 100)).toEqual({ status: expected });
    expect(claudeKeychainLookup(source, identity, true, 200)).toEqual({ status: expected });
    expect(mocks.spawnSync).toHaveBeenCalledTimes(1);
  });

  it('scopes cached outcomes to the home, account and service', () => {
    mocks.spawnSync.mockReturnValueOnce({ status: 44 }).mockReturnValue({ status: 0 });
    expect(claudeKeychainLookup(source, identity, true, 101)).toEqual({ status: 'absent' });
    expect(claudeKeychainLookup(source, { ...identity, user: 'other' }, true, 102)).toEqual({ status: 'found' });
    expect(claudeKeychainLookup('/home/other/.claude', { ...identity, home: '/home/other' }, true, 103)).toEqual({ status: 'found' });
    expect(claudeKeychainLookup(home + '/custom-claude', identity, true, 104)).toEqual({ status: 'found' });
    expect(claudeKeychainLookup(source, identity, true, 105)).toEqual({ status: 'absent' });
    expect(mocks.spawnSync).toHaveBeenCalledTimes(4);
  });

  it('reads fresh credentials at execution even when a cached probe found an item', () => {
    const credential = Buffer.from('synthetic credential');
    mocks.spawnSync.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 36 })
      .mockReturnValueOnce({ status: 0, stdout: credential });
    expect(claudeKeychainLookup(source, identity, true, 100)).toEqual({ status: 'found' });
    expect(claudeKeychainLookup(source, identity)).toEqual({ status: 'unavailable' });
    expect(claudeKeychainLookup(source, identity)).toEqual({ status: 'found', credential });
  });
});
