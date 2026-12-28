import { afterEach, describe, expect, it, vi } from 'vitest';
import { adoptSandboxBlocked } from '../src/core/worker-pool.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('readonly adopt refusal', () => {
  it('refuses restricted live, frozen and restore inputs', () => {
    expect(adoptSandboxBlocked(
      { sandbox: 'readonly' },
      { sandbox: 'readonly', readOnlySessionLane: 'read-only' },
    )).toBe(true);
    expect(adoptSandboxBlocked({}, { readOnlySessionLane: 'read-only' })).toBe(true);
    expect(adoptSandboxBlocked({}, {
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
    })).toBe(true);
  });

  it('does not block an owner-unrestricted readonly lane', () => {
    expect(adoptSandboxBlocked(
      { sandbox: 'readonly' },
      { sandbox: 'readonly', readOnlySessionLane: 'unrestricted' },
    )).toBe(false);
  });
});
