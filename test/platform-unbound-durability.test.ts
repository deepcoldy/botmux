import './helpers/require-fenced-data-dir.js';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_BINDING_PATH,
  PLATFORM_BINDING_GENERATION_PATH,
  PLATFORM_PENDING_REMOVALS_PATH,
  PlatformPendingCleanupError,
  addPendingPlatformRemoval,
  addPendingPlatformRemovals,
  clearPlatformBinding,
  readPendingPlatformRemovals,
  readPlatformBindings,
  removePendingPlatformRemoval,
  removePlatformBinding,
  upsertPlatformBinding,
  setPlatformTeams,
  type PlatformBinding,
} from '../src/platform/binding.js';
import { writeSecureHostFileSync } from '../src/platform/secure-host-file.js';
import { PlatformTunnelSupervisor, type PlatformPendingRemovalStore } from '../src/platform/tunnel-supervisor.js';
import {
  isPlatformDashboardAuthSessionLiveForBindings,
  platformDashboardAuthSessionId,
  resolveDashboardIdentity,
  resolvePlatformRequestBinding,
} from '../src/dashboard/request-identity.js';

const A = 'https://platform-a.example.com';
const B = 'https://staging.example.com';
const ID_A = { platformUrl: A, machineId: 'machine-a', machineToken: 'tok-a' } as const;
const ID_B = { platformUrl: B, machineId: 'machine-b', machineToken: 'tok-b' } as const;

function hardClean(): void {
  clearPlatformBinding();
  for (const p of [PLATFORM_BINDING_PATH, PLATFORM_BINDING_GENERATION_PATH, PLATFORM_PENDING_REMOVALS_PATH]) {
    try { unlinkSync(p); } catch { /* absent */ }
  }
}

beforeEach(hardClean);
afterEach(() => {
  try { chmodSync(PLATFORM_PENDING_REMOVALS_PATH, 0o600); } catch { /* absent */ }
  hardClean();
});

function pendingStore(): PlatformPendingRemovalStore {
  return {
    load: readPendingPlatformRemovals,
    add: item => { addPendingPlatformRemoval(item); },
    addAll: items => { addPendingPlatformRemovals(items); },
    remove: item => { removePendingPlatformRemoval(item); },
  };
}

function pendingIdentities(): Array<{ platformUrl: string; machineId: string; machineToken: string }> {
  return readPendingPlatformRemovals().map(({ platformUrl, machineId, machineToken }) => ({
    platformUrl, machineId, machineToken,
  }));
}

describe('durable pending remote-unbound removals', () => {
  it('treats only a missing file as empty and adds/removes exact operation generations idempotently', () => {
    expect(readPendingPlatformRemovals()).toEqual([]);
    const first = { ...ID_A, removalId: 'revocation-a-1' };
    const secondSameIdentity = { ...ID_A, removalId: 'revocation-a-2' };
    const replacement = { ...ID_A, machineToken: 'tok-a-new', removalId: 'revocation-a-new' };
    const pendingB = { ...ID_B, removalId: 'revocation-b-1' };
    expect(addPendingPlatformRemoval(first)).toBe(true);
    expect(addPendingPlatformRemoval(first)).toBe(false);
    expect(addPendingPlatformRemoval(secondSameIdentity)).toBe(true);
    expect(addPendingPlatformRemoval(replacement)).toBe(true);
    expect(addPendingPlatformRemoval(pendingB)).toBe(true);
    expect(readPendingPlatformRemovals()).toEqual([first, secondSameIdentity, replacement, pendingB]);

    expect(removePendingPlatformRemoval(first)).toBe(true);
    expect(removePendingPlatformRemoval(first)).toBe(false);
    // Clearing the old operation cannot clear a newer generation of the same identity.
    expect(readPendingPlatformRemovals()).toEqual([secondSameIdentity, replacement, pendingB]);
    expect(removePendingPlatformRemoval(secondSameIdentity)).toBe(true);
    expect(removePendingPlatformRemoval(replacement)).toBe(true);
    expect(removePendingPlatformRemoval(pendingB)).toBe(true);
    expect(existsSync(PLATFORM_PENDING_REMOVALS_PATH)).toBe(false);
  });

  it('commits a multi-row pending write atomically when a later row conflicts', () => {
    const first = { ...ID_A, removalId: 'shared-conflicting-removal' };
    const conflict = { ...ID_B, removalId: first.removalId };
    expect(() => addPendingPlatformRemovals([first, conflict])).toThrow(/代际冲突/);
    expect(readPendingPlatformRemovals()).toEqual([]);
  });

  it('migrates identity-only v1 rows without letting their cleanup erase a new generation', () => {
    writeSecureHostFileSync(PLATFORM_PENDING_REMOVALS_PATH, JSON.stringify({ version: 1, items: [ID_A] }));
    const [legacy] = readPendingPlatformRemovals();
    expect(legacy.removalId).toMatch(/^legacy-/);
    const fresh = { ...ID_A, removalId: 'fresh-revocation-after-legacy' };
    addPendingPlatformRemoval(fresh);
    expect(removePendingPlatformRemoval(ID_A)).toBe(true);
    expect(readPendingPlatformRemovals()).toEqual([fresh]);
  });

  it('throws on corrupt JSON, invalid shapes and unsafe permissions instead of dropping revocations', () => {
    writeSecureHostFileSync(PLATFORM_PENDING_REMOVALS_PATH, '{not-json\n');
    expect(() => readPendingPlatformRemovals()).toThrow(/损坏/);

    writeSecureHostFileSync(PLATFORM_PENDING_REMOVALS_PATH, JSON.stringify({ version: 1, items: [{ ...ID_A, machineId: '' }] }));
    expect(() => readPendingPlatformRemovals()).toThrow(/损坏/);

    writeSecureHostFileSync(PLATFORM_PENDING_REMOVALS_PATH, JSON.stringify({ version: 1, items: [ID_A] }));
    expect(pendingIdentities()).toEqual([ID_A]);
    chmodSync(PLATFORM_PENDING_REMOVALS_PATH, 0o640);
    expect(() => readPendingPlatformRemovals()).toThrow(/0600/);
  });

  it('persists a failed unbound and a restarted supervisor retries the real delete without restarting the tunnel', () => {
    upsertPlatformBinding({ ...ID_A, name: 'A' });
    let hooks1: { onUnbound: (b: PlatformBinding) => void } | undefined;
    const starts1: string[] = [];
    const sup1 = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: () => { throw new Error('read-only binding file'); },
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (binding, hooks) => {
        starts1.push(binding.platformUrl);
        hooks1 = hooks;
        return { stop: vi.fn() };
      },
    });
    sup1.reconcile();
    expect(starts1).toEqual([A]);
    hooks1!.onUnbound(readPlatformBindings()[0]!);
    expect(pendingIdentities()).toEqual([{ ...ID_A }]);
    expect(sup1.status()).toEqual([{ platformUrl: A, machineId: ID_A.machineId, running: false }]);

    const starts2: string[] = [];
    const sup2 = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => removePlatformBinding(url, expected),
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (binding) => { starts2.push(binding.platformUrl); return { stop: vi.fn() }; },
    });
    sup2.reconcile();
    expect(readPlatformBindings()).toEqual([]);
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(starts2).toEqual([]);
    expect(sup2.status()).toEqual([]);
  });

  it('keeps the revoked identity stopped across restart when the delete keeps failing', () => {
    upsertPlatformBinding({ ...ID_A, name: 'A' });
    addPendingPlatformRemoval(ID_A);
    const starts: string[] = [];
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: () => { throw new Error('disk still broken'); },
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (binding) => { starts.push(binding.platformUrl); return { stop: vi.fn() }; },
    });
    sup.reconcile();
    expect(starts).toEqual([]);
    expect(sup.status()).toEqual([{ platformUrl: A, machineId: ID_A.machineId, running: false }]);
    expect(pendingIdentities()).toEqual([{ ...ID_A }]);
  });

  it('does not start bindings while pending state is corrupt and recovers after explicit repair', () => {
    upsertPlatformBinding({ ...ID_A, name: 'A' });
    writeSecureHostFileSync(PLATFORM_PENDING_REMOVALS_PATH, '{broken\n');
    const starts: string[] = [];
    const stop = vi.fn();
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => removePlatformBinding(url, expected),
      pendingStore: pendingStore(),
      log: () => {},
      startTunnel: binding => { starts.push(binding.platformUrl); return { stop }; },
    });
    sup.reconcile();
    expect(starts).toEqual([]);
    expect(sup.status()[0]?.running).toBe(false);

    unlinkSync(PLATFORM_PENDING_REMOVALS_PATH);
    sup.reconcile();
    expect(starts).toEqual([A]);
    expect(sup.status()[0]?.running).toBe(true);
  });

  it('revokes both represented aliases when pending state becomes untrusted', () => {
    const a = { ...ID_A, companionOrigins: [B] };
    const b = { ...ID_B, machineId: ID_A.machineId, companionOrigins: [A] };
    upsertPlatformBinding(a);
    upsertPlatformBinding(b);
    const starts: string[] = [];
    const revoked: string[] = [];
    const stop = vi.fn();
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => removePlatformBinding(url, expected),
      pendingStore: pendingStore(),
      onBindingRemoved: binding => { revoked.push(binding.platformUrl); },
      log: () => {},
      startTunnel: binding => { starts.push(binding.platformUrl); return { stop }; },
    });
    sup.reconcile();
    expect(starts).toEqual([A]);

    writeSecureHostFileSync(PLATFORM_PENDING_REMOVALS_PATH, '{broken\n');
    sup.reconcile();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(revoked.sort()).toEqual([A, B]);
    expect(sup.status().map(item => item.running)).toEqual([false, false]);

    unlinkSync(PLATFORM_PENDING_REMOVALS_PATH);
    sup.reconcile();
    expect(starts).toEqual([A, A]);
    expect(sup.status().map(item => item.running)).toEqual([true, true]);

    writeSecureHostFileSync(PLATFORM_PENDING_REMOVALS_PATH, '{broken-again\n');
    sup.reconcile();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(revoked.sort()).toEqual([A, A, B, B]);
    expect(sup.status().map(item => item.running)).toEqual([false, false]);
  });

  it('persists the whole alias group before the first delete and replays a half-deleted group after restart', () => {
    const a = { ...ID_A, companionOrigins: [B] };
    const b = { ...ID_B, machineId: ID_A.machineId, companionOrigins: [A] };
    upsertPlatformBinding(a);
    upsertPlatformBinding(b);
    let hooks!: { onUnbound: (binding: PlatformBinding) => void };
    const starts: string[] = [];
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => {
        // Both intents must already be durable before A is allowed to disappear.
        expect(pendingIdentities().map(item => item.platformUrl).sort()).toEqual([A, B]);
        if (url === A) {
          removePlatformBinding(url, expected);
          throw new Error('crash after A delete');
        }
        throw new Error('crash before B delete');
      },
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (_binding, supplied) => {
        starts.push(_binding.platformUrl);
        hooks = supplied;
        return { stop: vi.fn() };
      },
    });
    sup.reconcile();
    hooks.onUnbound(readPlatformBindings().find(binding => binding.platformUrl === A)!);
    expect(readPlatformBindings().map(item => item.platformUrl)).toEqual([B]);
    expect(pendingIdentities().map(item => item.platformUrl).sort()).toEqual([A, B]);

    const restartedStarts: string[] = [];
    const restarted = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => removePlatformBinding(url, expected),
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: binding => { restartedStarts.push(binding.platformUrl); return { stop: vi.fn() }; },
    });
    restarted.reconcile();
    expect(readPlatformBindings()).toEqual([]);
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(restartedStarts).toEqual([]);
  });

  it('cancels an old alias-group replay after the source is rebound with a new token', () => {
    const oldA = { ...ID_A, companionOrigins: [B] };
    const b = { ...ID_B, machineId: ID_A.machineId, companionOrigins: [A] };
    upsertPlatformBinding(oldA);
    upsertPlatformBinding(b);
    const previous = readPlatformBindings();
    const newA = { ...oldA, machineToken: 'token-new-source' };
    upsertPlatformBinding(newA);
    addPendingPlatformRemovals(previous.map((binding, index) => ({
      ...binding,
      removalId: `old-group-${index}`,
      groupId: 'old-group',
      groupSource: {
        platformUrl: A,
        machineId: ID_A.machineId,
        machineToken: ID_A.machineToken,
        bindingGeneration: previous[0]!.bindingGeneration,
      },
    })));
    const remove = vi.fn((url: string, expected: { machineId: string; machineToken: string }) =>
      removePlatformBinding(url, expected));
    const starts: string[] = [];
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: remove,
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: binding => { starts.push(binding.platformUrl); return { stop: vi.fn() }; },
    });
    sup.reconcile();
    expect(remove).not.toHaveBeenCalled();
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(readPlatformBindings().map(item => item.machineToken).sort()).toEqual([ID_B.machineToken, 'token-new-source'].sort());
    expect(starts).toEqual([A]);
  });

  it('stops a live alias group when the source is replaced before its first delete', () => {
    const oldA = { ...ID_A, companionOrigins: [B] };
    const b = { ...ID_B, machineId: ID_A.machineId, companionOrigins: [A] };
    upsertPlatformBinding(oldA);
    upsertPlatformBinding(b);
    let hooks!: { onUnbound: (binding: PlatformBinding) => void };
    const remove = vi.fn((url: string, expected: { machineId: string; machineToken: string; groupSource?: { platformUrl: string; machineId: string; machineToken: string } }) => {
      if (url === A) upsertPlatformBinding({ ...oldA, machineToken: 'token-live-replacement' });
      return removePlatformBinding(url, expected);
    });
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: remove,
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (_binding, supplied) => { hooks = supplied; return { stop: vi.fn() }; },
    });
    sup.reconcile();
    hooks.onUnbound(readPlatformBindings().find(binding => binding.platformUrl === A)!);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(readPlatformBindings()).toHaveLength(2);
    expect(readPlatformBindings().find(item => item.platformUrl === A)?.machineToken).toBe('token-live-replacement');
    expect(readPlatformBindings().find(item => item.platformUrl === B)?.machineToken).toBe(ID_B.machineToken);
    expect(readPendingPlatformRemovals()).toEqual([]);
  });

  it('rechecks the source under the binding lock between replayed sibling deletes', () => {
    const oldA = { ...ID_A, companionOrigins: [B] };
    const b = { ...ID_B, machineId: ID_A.machineId, companionOrigins: [A] };
    upsertPlatformBinding(oldA);
    upsertPlatformBinding(b);
    const previous = readPlatformBindings();
    addPendingPlatformRemovals(previous.map((binding, index) => ({
      ...binding,
      removalId: `mid-replay-group-${index}`,
      groupId: 'mid-replay-group',
      groupSource: {
        platformUrl: A,
        machineId: ID_A.machineId,
        machineToken: ID_A.machineToken,
        bindingGeneration: previous[0]!.bindingGeneration,
      },
    })));
    const revoked: string[] = [];
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => {
        const result = removePlatformBinding(url, expected);
        if (url === A) upsertPlatformBinding({ ...oldA, machineToken: 'token-new-during-replay' });
        return result;
      },
      pendingStore: pendingStore(),
      onBindingRemoved: binding => { revoked.push(binding.platformUrl); },
      log: () => {},
      startTunnel: () => ({ stop: vi.fn() }),
    });
    sup.reconcile();
    expect(readPlatformBindings()).toHaveLength(2);
    expect(readPlatformBindings().find(item => item.platformUrl === A)?.machineToken).toBe('token-new-during-replay');
    expect(readPlatformBindings().find(item => item.platformUrl === B)?.machineToken).toBe(ID_B.machineToken);
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(revoked).toEqual([A]);
  });

  it('continues exact alias cleanup when another dashboard already deleted the source', () => {
    const oldA = { ...ID_A, companionOrigins: [B] };
    const b = { ...ID_B, machineId: ID_A.machineId, companionOrigins: [A] };
    upsertPlatformBinding(oldA);
    upsertPlatformBinding(b);
    let hooks!: { onUnbound: (binding: PlatformBinding) => void };
    const revoked: string[] = [];
    const remove = vi.fn((url: string, expected: { machineId: string; machineToken: string; groupSource?: { platformUrl: string; machineId: string; machineToken: string } }) => {
      if (url === A) removePlatformBinding(A); // the other dashboard wins the source delete
      return removePlatformBinding(url, expected);
    });
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: remove,
      pendingStore: pendingStore(),
      onBindingRemoved: binding => { revoked.push(binding.platformUrl); },
      log: () => {},
      startTunnel: (_binding, supplied) => { hooks = supplied; return { stop: vi.fn() }; },
    });
    sup.reconcile();
    hooks.onUnbound(readPlatformBindings().find(binding => binding.platformUrl === A)!);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(readPlatformBindings()).toEqual([]);
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(revoked.sort()).toEqual([A, B]);
  });

  it('enriches a group pending row with the exact cleanup request ID and replays it', () => {
    const oldA = { ...ID_A, companionOrigins: [B] };
    const b = { ...ID_B, machineId: ID_A.machineId, companionOrigins: [A] };
    upsertPlatformBinding(oldA);
    upsertPlatformBinding(b);
    let hooks!: { onUnbound: (binding: PlatformBinding) => void };
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => {
        if (url === A) {
          removePlatformBinding(url, expected);
          throw new Error('stop after source settlement');
        }
        throw new PlatformPendingCleanupError('request-123');
      },
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (_binding, supplied) => { hooks = supplied; return { stop: vi.fn() }; },
    });
    sup.reconcile();
    hooks.onUnbound(readPlatformBindings().find(binding => binding.platformUrl === A)!);
    const pendingB = readPendingPlatformRemovals().find(item => item.platformUrl === B);
    expect(pendingB).toMatchObject({
      requestMachineId: 'request-123',
      groupSource: { platformUrl: A, machineId: ID_A.machineId, machineToken: ID_A.machineToken },
    });
    expect(pendingB?.removalId).toBe(`${pendingB?.groupId}-1`);

    const restartedStarts: string[] = [];
    const restarted = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => {
        if (url === B) expect(expected.requestMachineId).toBe('request-123');
        return removePlatformBinding(url, expected);
      },
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: binding => { restartedStarts.push(binding.platformUrl); return { stop: vi.fn() }; },
    });
    restarted.reconcile();
    expect(readPlatformBindings()).toEqual([]);
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(restartedStarts).toEqual([]);
  });

  it('does not delete a same-triple replacement when an old tunnel generation sends unbound', () => {
    upsertPlatformBinding({ ...ID_A, companionOrigins: [B] });
    upsertPlatformBinding({ ...ID_B, machineId: ID_A.machineId, companionOrigins: [A] });
    const previous = readPlatformBindings();
    upsertPlatformBinding(previous[0]!);
    upsertPlatformBinding(previous[1]!);
    let hooks!: { onUnbound: (binding: PlatformBinding) => void };
    const remove = vi.fn((url: string, expected: { machineId: string; machineToken: string; bindingGeneration?: number }) =>
      removePlatformBinding(url, expected));
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: remove,
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (_binding, supplied) => { hooks = supplied; return { stop: vi.fn() }; },
    });
    sup.reconcile();
    hooks.onUnbound(previous[0]!);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(readPlatformBindings()).toHaveLength(2);
    expect(readPlatformBindings().every((item, index) =>
      item.bindingGeneration! > previous[index]!.bindingGeneration!)).toBe(true);
    expect(readPendingPlatformRemovals()).toEqual([]);
  });

  it('cancels a durable alias group after a same-triple ABA rebind', () => {
    upsertPlatformBinding({ ...ID_A, companionOrigins: [B] });
    upsertPlatformBinding({ ...ID_B, machineId: ID_A.machineId, companionOrigins: [A] });
    const previous = readPlatformBindings();
    addPendingPlatformRemovals(previous.map((binding, index) => ({
      ...binding,
      removalId: `same-triple-aba-${index}`,
      groupId: 'same-triple-aba',
      groupSource: {
        platformUrl: A,
        machineId: ID_A.machineId,
        machineToken: ID_A.machineToken,
        bindingGeneration: previous[0]!.bindingGeneration,
      },
    })));
    upsertPlatformBinding(previous[0]!);
    upsertPlatformBinding(previous[1]!);
    const remove = vi.fn((url: string, expected: { machineId: string; machineToken: string; bindingGeneration?: number }) =>
      removePlatformBinding(url, expected));
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: remove,
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: () => ({ stop: vi.fn() }),
    });
    sup.reconcile();
    expect(remove).not.toHaveBeenCalled();
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(readPlatformBindings()).toHaveLength(2);
    expect(readPlatformBindings().every((item, index) =>
      item.bindingGeneration! > previous[index]!.bindingGeneration!)).toBe(true);
  });

  it('rejects a legacy generation-0 live unbound after a same-triple generation-1 rebind', () => {
    writeSecureHostFileSync(PLATFORM_BINDING_PATH, JSON.stringify(ID_A));
    const previous = readPlatformBindings()[0]!;
    upsertPlatformBinding(previous);
    let hooks!: { onUnbound: (binding: PlatformBinding) => void };
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => removePlatformBinding(url, expected),
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (_binding, supplied) => { hooks = supplied; return { stop: vi.fn() }; },
    });
    sup.reconcile();
    hooks.onUnbound(previous);
    expect(readPlatformBindings()[0]).toMatchObject({ machineToken: ID_A.machineToken, bindingGeneration: 1 });
    expect(readPendingPlatformRemovals()).toEqual([]);
  });

  it('does not replay a legacy generation-0 pending delete onto a generation-1 replacement', () => {
    writeSecureHostFileSync(PLATFORM_BINDING_PATH, JSON.stringify(ID_A));
    const previous = readPlatformBindings()[0]!;
    addPendingPlatformRemoval({ ...previous, removalId: 'legacy-generation-aba' });
    upsertPlatformBinding(previous);
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => removePlatformBinding(url, expected),
      pendingStore: pendingStore(),
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: () => ({ stop: vi.fn() }),
    });
    sup.reconcile();
    expect(readPlatformBindings()[0]).toMatchObject({ machineToken: ID_A.machineToken, bindingGeneration: 1 });
    expect(readPendingPlatformRemovals()).toEqual([]);
  });

  it('merges two same-HOME supervisors and refreshes cross-process additions without lost cleanup', () => {
    upsertPlatformBinding({ ...ID_A, name: 'A' });
    upsertPlatformBinding({ ...ID_B, name: 'B' });
    const starts1: string[] = [];
    const starts2: string[] = [];
    const hooks1 = new Map<string, { onUnbound: (b: PlatformBinding) => void }>();
    const hooks2 = new Map<string, { onUnbound: (b: PlatformBinding) => void }>();
    const stops1 = new Map<string, ReturnType<typeof vi.fn>>();
    const stops2 = new Map<string, ReturnType<typeof vi.fn>>();
    let failA1 = true;
    const start = (starts: string[], hooks: Map<string, { onUnbound: (b: PlatformBinding) => void }>, stops: Map<string, ReturnType<typeof vi.fn>>) =>
      (binding: PlatformBinding, supplied: { onUnbound: (b: PlatformBinding) => void }) => {
        starts.push(binding.platformUrl);
        hooks.set(binding.platformUrl, supplied);
        const stop = vi.fn();
        stops.set(binding.platformUrl, stop);
        return { stop };
      };
    const sup1 = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => {
        if ((url === A && failA1) || url === B) throw new Error(`write failed ${url}`);
        return removePlatformBinding(url, expected);
      },
      pendingStore: pendingStore(),
      startTunnel: start(starts1, hooks1, stops1),
      log: () => {},
    });
    const sup2 = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: () => { throw new Error('second dashboard write failed'); },
      pendingStore: pendingStore(),
      startTunnel: start(starts2, hooks2, stops2),
      log: () => {},
    });
    sup1.reconcile();
    sup2.reconcile();
    expect(starts1).toEqual([A, B]);
    expect(starts2).toEqual([A, B]);

    hooks1.get(A)!.onUnbound(readPlatformBindings().find(binding => binding.platformUrl === A)!);
    expect(pendingIdentities()).toEqual([ID_A]);
    sup2.reconcile(); // observes dashboard 1's new record and stops its A tunnel
    expect(stops2.get(A)).toHaveBeenCalledTimes(1);
    expect(stops2.get(B)).not.toHaveBeenCalled();

    hooks2.get(B)!.onUnbound(readPlatformBindings().find(binding => binding.platformUrl === B)!);
    expect(pendingIdentities()).toEqual([ID_A, ID_B]); // the old [A] -> [B] lost update is gone
    failA1 = false;
    sup1.reconcile(); // exact A cleanup must retain B's pending record
    expect(pendingIdentities()).toEqual([ID_B]);
    expect(readPlatformBindings().map(item => item.platformUrl)).toEqual([B]);
    sup2.reconcile();
    expect(starts1).toEqual([A, B]);
    expect(starts2).toEqual([A, B]);
    expect(sup2.status()).toEqual([{ platformUrl: B, machineId: ID_B.machineId, running: false }]);
  });

  it('does not let an old delete clear a fresh same-identity rebind revocation', () => {
    const ID: PlatformBinding = { platformUrl: A, machineId: 'machine-a', machineToken: 'tok-a' };
    let hooks1: { onUnbound: (b: PlatformBinding) => void } | undefined;
    let hooks2: { onUnbound: (b: PlatformBinding) => void } | undefined;
    let interleave = true;
    let failSubsequentDelete = false;
    const sup2 = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: () => { throw new Error('dashboard 2 binding write failed'); },
      pendingStore: pendingStore(),
      newRemovalId: () => 'fresh-rebind-revocation',
      startTunnel: (_binding, hooks) => { hooks2 = hooks; return { stop: vi.fn() }; },
      log: () => {},
    });
    const sup1 = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => {
        if (failSubsequentDelete) throw new Error('keep the fresh retry pending for assertions');
        const result = removePlatformBinding(url, expected);
        if (interleave && result.removed.length > 0) {
          interleave = false;
          // Human rebinds the same credential under a new display name before
          // dashboard 1 has finished its successful old-generation delete.
          upsertPlatformBinding({ ...ID, name: 'rebound-generation' });
          sup2.reconcile(); // name signature creates a genuinely new tunnel generation
          hooks2!.onUnbound(readPlatformBindings()[0]!);
          failSubsequentDelete = true;
        }
        return result;
      },
      pendingStore: pendingStore(),
      newRemovalId: () => 'stale-dashboard-1-revocation',
      startTunnel: (_binding, hooks) => { hooks1 = hooks; return { stop: vi.fn() }; },
      log: () => {},
    });
    upsertPlatformBinding(ID);
    sup1.reconcile();
    sup2.reconcile();
    hooks1!.onUnbound(readPlatformBindings()[0]!);

    const pending = readPendingPlatformRemovals();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ ...ID, removalId: 'fresh-rebind-revocation' });
    expect(readPlatformBindings()[0]?.name).toBe('rebound-generation');
    expect(sup1.status()).toEqual([{ platformUrl: A, machineId: ID.machineId, running: false }]);
    expect(resolvePlatformRequestBinding({
      peer: { platformUrl: A, machineId: ID.machineId, bindingGeneration: readPlatformBindings()[0]!.bindingGeneration },
      bindings: readPlatformBindings(),
      pendingRemovals: pending,
      primary: readPlatformBindings()[0] ?? null,
    }).trusted).toBe(false);
  });

  it('retries a legacy HTTP pending deletion successfully after restart', () => {
    const legacy: PlatformBinding = {
      platformUrl: 'http://platform.internal.example.com',
      machineId: 'legacy-http-machine',
      machineToken: 'legacy-http-token',
    };
    writeSecureHostFileSync(PLATFORM_BINDING_PATH, JSON.stringify(legacy));
    addPendingPlatformRemoval(legacy);
    setPlatformTeams([{ teamId: 'legacy-team', teamName: 'Legacy Team' }], legacy.platformUrl, {
      machineId: legacy.machineId,
      machineToken: legacy.machineToken,
    });
    expect(readPlatformBindings()[0]?.teams?.[0]?.teamId).toBe('legacy-team');
    const starts: string[] = [];
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => removePlatformBinding(url, expected),
      pendingStore: pendingStore(),
      startTunnel: binding => { starts.push(binding.platformUrl); return { stop: vi.fn() }; },
      log: () => {},
    });
    sup.reconcile();
    expect(starts).toEqual([]);
    expect(readPlatformBindings()).toEqual([]);
    expect(readPendingPlatformRemovals()).toEqual([]);
  });
});

describe('platform request and capability revocation', () => {
  const bindings = [
    { ...ID_A, name: 'A' },
    { ...ID_B, name: 'B' },
  ];
  const actorScope = (machineId: string, platformUrl?: string) => `${platformUrl ?? 'legacy'}|${machineId}`;
  const live = (authSessionId: string, pendingRemovals: ReadonlyArray<{ platformUrl?: string; machineId: string }> | null) =>
    isPlatformDashboardAuthSessionLiveForBindings({ authSessionId, bindings, pendingRemovals, platformActorScope: actorScope });

  it('uses primary only for direct requests and fails bridge identity closed for missing/pending/untrusted state', () => {
    expect(resolvePlatformRequestBinding({ peer: null, bindings, primary: bindings[0]! }).trusted).toBe(true);
    expect(resolvePlatformRequestBinding({
      peer: { machineId: ID_A.machineId, platformUrl: A }, bindings, primary: bindings[0]!, pendingRemovals: [],
    })).toMatchObject({ binding: bindings[0], trusted: true });
    expect(resolvePlatformRequestBinding({
      peer: { machineId: 'gone', platformUrl: A }, bindings, primary: bindings[0]!, pendingRemovals: [],
    }).trusted).toBe(false);
    expect(resolvePlatformRequestBinding({
      peer: { machineId: ID_A.machineId, platformUrl: A }, bindings, primary: bindings[0]!, pendingRemovals: [ID_A],
    }).trusted).toBe(false);
    expect(resolvePlatformRequestBinding({
      peer: { machineId: ID_A.machineId, platformUrl: A }, bindings, primary: bindings[0]!, pendingRemovals: null,
    }).trusted).toBe(false);
  });

  it('kills URL and legacy capabilities for pending identities without killing different-machine siblings', () => {
    const urlA = platformDashboardAuthSessionId(actorScope(ID_A.machineId, A), 'on_a', 'owner');
    const legacyA = platformDashboardAuthSessionId(actorScope(ID_A.machineId), 'on_a', 'owner');
    const urlB = platformDashboardAuthSessionId(actorScope(ID_B.machineId, B), 'on_b', 'owner');
    const legacyB = platformDashboardAuthSessionId(actorScope(ID_B.machineId), 'on_b', 'owner');
    expect([live(urlA, []), live(legacyA, []), live(urlB, []), live(legacyB, [])]).toEqual([true, true, true, true]);
    expect([live(urlA, [ID_A]), live(legacyA, [ID_A]), live(urlB, [ID_A]), live(legacyB, [ID_A])])
      .toEqual([false, false, true, true]);
    expect([live(urlA, null), live(legacyA, null), live(urlB, null), live(legacyB, null)])
      .toEqual([false, false, false, false]);
    expect(live('not-a-platform-session', [])).toBe(false);
  });

  it('documents that pending-denied request headers would otherwise have management authority', () => {
    const resolution = resolvePlatformRequestBinding({
      peer: { machineId: ID_A.machineId, platformUrl: A }, bindings, pendingRemovals: [ID_A], primary: bindings[0]!,
    });
    expect(resolution.trusted).toBe(false);
    const identity = resolveDashboardIdentity({
      legacyCookie: 'active-token', activeToken: 'active-token', roleHeader: 'owner', actorHeader: 'on_person',
      scopesHeader: 'dashboard:manage', platformMachineId: resolution.binding?.machineId ?? null,
      platformUrl: resolution.binding?.platformUrl ?? null,
      platformActorScope: actorScope, legacyAuthSessionId: token => `legacy-${token}`, h5: null,
    });
    expect(identity?.kind).toBe('platform-dashboard');
    expect(identity?.canManageHost).toBe(true);
  });

  // 源码结构护栏(K3)：dashboard 闭包无法直接 import；这里守的是 viewToken HTTP/WS
  // 与 preview content capability 共用的唯一 liveness 接线，纯决策由上面的行为用例验证。
  it('dashboard terminal and preview capability paths wire the pending-aware liveness decision', async () => {
    const src = await readFile(new URL('../src/dashboard.ts', import.meta.url), 'utf8');
    expect(src).toContain('isPlatformDashboardAuthSessionLiveForBindings({');
    expect(src).toMatch(/pendingRemovals:\s*readPendingRemovalsForIdentity\(\)/);
    expect(src).toContain('isAuthSessionLive: terminalAuthSessionLive');
    expect(src).toContain('verified.ok && terminalAuthSessionLive(verified.claims.authSessionId)');
    expect(src).toContain('resolvePlatformRequestBinding({');
  });
});
