import { describe, expect, it } from 'vitest';
import { createAutoUpdateSupportResolver } from '../src/dashboard/auto-update-support.js';

describe('auto-update support resolution', () => {
  it('retries a transient negative after its bounded TTL and then keeps a positive result', () => {
    let now = 0;
    let calls = 0;
    const resolve = createAutoUpdateSupportResolver({
      now: () => now,
      negativeTtlMs: 100,
      probe: () => {
        calls++;
        if (calls === 1) throw new Error('temporary pnpm failure');
        return true;
      },
    });

    expect(resolve()).toBe(false);
    now = 99;
    expect(resolve()).toBe(false);
    expect(calls).toBe(1);
    now = 100;
    expect(resolve()).toBe(true);
    expect(calls).toBe(2);
    now = 100_000;
    expect(resolve()).toBe(true);
    expect(calls).toBe(2);
  });

  it('also expires an ordinary unsupported result for install-layout recovery', () => {
    let now = 0;
    let supported = false;
    let calls = 0;
    const resolve = createAutoUpdateSupportResolver({
      now: () => now,
      negativeTtlMs: 50,
      probe: () => { calls++; return supported; },
    });
    expect(resolve()).toBe(false);
    supported = true;
    expect(resolve()).toBe(false);
    now = 50;
    expect(resolve()).toBe(true);
    expect(calls).toBe(2);
  });
});
