import './helpers/require-fenced-data-dir.js';
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PLATFORM_PENDING_MACHINE_ID_PATH,
  PLATFORM_PENDING_REMOVALS_PATH,
  PlatformPendingCleanupError,
  addPendingPlatformRemoval,
  clearPendingPlatformMachineId,
  clearPlatformBinding,
  ensurePendingPlatformMachineId,
  readPendingPlatformRemovals,
  readPlatformBindingByUrl,
  readPlatformBindings,
  removePendingPlatformRemoval,
  removePlatformBinding,
  resolvePendingPlatformMachineId,
  upsertPlatformBinding,
  type PlatformBinding,
} from '../src/platform/binding.js';
import { writeSecureHostFileSync } from '../src/platform/secure-host-file.js';
import { PlatformTunnelSupervisor } from '../src/platform/tunnel-supervisor.js';
import { runRemovedUrlCleanupRace } from './fixtures/platform-pending-cleanup-race.js';

const A = 'https://platform-a.example.com';

function pendingId(url = A): string | null {
  let raw: string;
  try {
    // Test-only inspection must also work while the case deliberately makes
    // the leaf 0644; production cleanup still goes through secure-host-file.
    raw = readFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return (JSON.parse(raw) as { entries?: Record<string, string> }).entries?.[url] ?? null;
}

function supervisorHarness() {
  return {
    readBindings: () => readPlatformBindings(),
    removeBinding: removePlatformBinding,
    pendingStore: {
      load: readPendingPlatformRemovals,
      add: addPendingPlatformRemoval,
      remove: removePendingPlatformRemoval,
    },
    log: () => {},
  };
}

beforeEach(() => {
  try { chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600); } catch { /* absent */ }
  clearPlatformBinding();
  clearPendingPlatformMachineId();
  rmSync(PLATFORM_PENDING_REMOVALS_PATH, { force: true });
  process.exitCode = 0;
});

afterEach(() => {
  try { chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600); } catch { /* absent */ }
  clearPlatformBinding();
  clearPendingPlatformMachineId();
  rmSync(PLATFORM_PENDING_REMOVALS_PATH, { force: true });
  process.exitCode = 0;
});

describe('R6 request-alias pending cleanup generations', () => {
  it('removed-url stale cleanup preserves the next pending generation across real processes', async () => {
    const evidence = await runRemovedUrlCleanupRace();
    expect(evidence).toEqual({ beforeOldResume: 'new-id', afterOldResume: 'new-id', finalBindings: 0 });
  }, 30_000);

  it('absent-url fails closed for a legacy unknown alias and preserves a new generation in supervisor retry', () => {
    ensurePendingPlatformMachineId(A, () => 'new-id');
    expect(() => removePlatformBinding(A, { machineId: 'old-id', machineToken: 'old-token' }))
      .toThrow(PlatformPendingCleanupError);
    expect(pendingId()).toBe('new-id');

    addPendingPlatformRemoval({
      removalId: 'old-request-operation',
      platformUrl: A,
      machineId: 'server-old',
      machineToken: 'old-token',
      requestMachineId: 'old-request-id',
    });
    const supervisor = new PlatformTunnelSupervisor({
      ...supervisorHarness(),
      startTunnel: () => { throw new Error('no tunnel should start without a binding'); },
    });
    supervisor.reconcile();
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(pendingId()).toBe('new-id');
    expect(resolvePendingPlatformMachineId(A, () => 'third-id')).toBe('new-id');
  });

  it('supervisor persists the binding request alias and retries a server-id mismatch after an unreadable pending', () => {
    const binding: PlatformBinding = {
      platformUrl: A,
      machineId: 'server-assigned-id',
      requestMachineId: 'requested-id',
      machineToken: 'old-token',
    };
    upsertPlatformBinding(binding);
    expect(readPlatformBindingByUrl(A)?.requestMachineId).toBe('requested-id');
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [A]: 'requested-id' } }),
    );

    let hooks: { onUnbound: (source: PlatformBinding) => void } | undefined;
    let removeCalls = 0;
    const supervisor = new PlatformTunnelSupervisor({
      ...supervisorHarness(),
      removeBinding: (url, expected) => {
        removeCalls += 1;
        return removePlatformBinding(url, expected);
      },
      startTunnel: (_binding, suppliedHooks) => {
        hooks = suppliedHooks;
        return { stop: () => {} };
      },
    });
    supervisor.reconcile();
    if (!hooks) throw new Error('tunnel did not start');

    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o644);
    hooks.onUnbound(readPlatformBindingByUrl(A)!);
    expect(readPlatformBindings()).toEqual([]);
    expect(readPendingPlatformRemovals()).toHaveLength(1);
    expect(readPendingPlatformRemovals()[0]).toMatchObject({
      machineId: 'server-assigned-id', requestMachineId: 'requested-id',
    });
    expect(pendingId()).toBe('requested-id');

    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600);
    supervisor.reconcile();
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(removeCalls).toBe(2);
    expect(pendingId()).toBeNull();
    expect(resolvePendingPlatformMachineId(A, () => 'new-id')).toBe('new-id');
  });

  it('a same-credential rebind still clears the original request pending after its alias changes', () => {
    upsertPlatformBinding({ platformUrl: A, machineId: 'S', requestMachineId: 'R', machineToken: 'T' });
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [A]: 'R' } }),
    );
    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o644);
    // Existing binding makes the next request use S. The failed cleanup must
    // not let that new request alias erase the still-outstanding R generation.
    upsertPlatformBinding(
      { platformUrl: A, machineId: 'S', machineToken: 'T' },
      { pendingMachineId: 'S' },
    );
    expect(readPlatformBindingByUrl(A)?.requestMachineId).toBe('R');

    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600);
    removePlatformBinding(A, { machineId: 'S', machineToken: 'T' });
    expect(pendingId()).toBeNull();
    expect(resolvePendingPlatformMachineId(A, () => 'new-id')).toBe('new-id');
  });

  it('stops a durable retry at a same-credential replacement generation without losing its request alias', () => {
    upsertPlatformBinding({ platformUrl: A, machineId: 'S', requestMachineId: 'R', machineToken: 'T' });
    const previous = readPlatformBindingByUrl(A)!;
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [A]: 'R' } }),
    );
    addPendingPlatformRemoval({
      removalId: 'operation-captured-r',
      platformUrl: A,
      machineId: 'S',
      machineToken: 'T',
      requestMachineId: 'R',
    });
    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o644);
    upsertPlatformBinding(
      { platformUrl: A, machineId: 'S', machineToken: 'T' },
      { pendingMachineId: 'S' },
    );

    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600);
    const supervisor = new PlatformTunnelSupervisor({
      ...supervisorHarness(),
      startTunnel: () => { throw new Error('the revoked tunnel must not restart'); },
    });
    supervisor.reconcile();
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(readPlatformBindings()).toHaveLength(1);
    expect(readPlatformBindingByUrl(A)?.bindingGeneration).toBeGreaterThan(previous.bindingGeneration!);
    expect(pendingId()).toBe('R');
    expect(resolvePendingPlatformMachineId(A, () => 'new-id')).toBe('S');
  });

  it('a legacy rebind learns the actual pending request alias instead of the server id', () => {
    upsertPlatformBinding({ platformUrl: A, machineId: 'S', machineToken: 'T' });
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [A]: 'R' } }),
    );
    upsertPlatformBinding(
      { platformUrl: A, machineId: 'S', machineToken: 'T' },
      { pendingMachineId: 'S' },
    );
    expect(readPlatformBindingByUrl(A)?.requestMachineId).toBe('R');
    expect(pendingId()).toBeNull();
    removePlatformBinding(A, { machineId: 'S', machineToken: 'T' });
    expect(resolvePendingPlatformMachineId(A, () => 'new-id')).toBe('new-id');
  });

  it('legacy durable retry re-captures a different request pending after an unreadable rebind', () => {
    upsertPlatformBinding({ platformUrl: A, machineId: 'S', machineToken: 'T' });
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [A]: 'R' } }),
    );
    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o644);
    upsertPlatformBinding(
      { platformUrl: A, machineId: 'S', machineToken: 'T' },
      { pendingMachineId: 'S' },
    );
    const current = readPlatformBindingByUrl(A)!;
    addPendingPlatformRemoval({
      ...current,
      removalId: 'legacy-operation-without-alias',
    });
    expect(readPlatformBindingByUrl(A)?.requestMachineId).toBeUndefined();

    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600);
    const supervisor = new PlatformTunnelSupervisor({
      ...supervisorHarness(),
      startTunnel: () => { throw new Error('the revoked tunnel must not restart'); },
    });
    supervisor.reconcile();
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(readPlatformBindings()).toEqual([]);
    expect(pendingId()).toBeNull();
    expect(resolvePendingPlatformMachineId(A, () => 'new-id')).toBe('new-id');
  });
});
