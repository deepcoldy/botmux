import './helpers/require-fenced-data-dir.js';
import { unlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_BINDING_PATH,
  PLATFORM_PENDING_REMOVALS_PATH,
  clearPlatformBinding,
  readPendingPlatformRemovals,
  readPlatformBindings,
  removePlatformBinding,
  upsertPlatformBinding,
  writePendingPlatformRemovals,
  type PendingPlatformRemoval,
} from '../src/platform/binding.js';
import { PlatformTunnelSupervisor } from '../src/platform/tunnel-supervisor.js';
import {
  resolveDashboardIdentity,
  resolvePlatformRequestBinding,
} from '../src/dashboard/request-identity.js';

const A = 'https://platform-a.example.com';
const B = 'https://staging.example.com';
const ID_A = { platformUrl: A, machineId: 'machine-a', machineToken: 'tok-a' } as const;
const ID_B = { platformUrl: B, machineId: 'machine-b', machineToken: 'tok-b' } as const;

function hardClean(): void {
  clearPlatformBinding();
  for (const p of [PLATFORM_BINDING_PATH, PLATFORM_PENDING_REMOVALS_PATH]) {
    try { unlinkSync(p); } catch { /* absent */ }
  }
}

beforeEach(hardClean);
afterEach(hardClean);

describe('durable pending remote-unbound removals (R2 P2-1)', () => {
  it('round-trips exact identities and drops malformed/duplicate records', () => {
    const records: PendingPlatformRemoval[] = [
      { ...ID_A },
      { ...ID_A }, // duplicate key
      { platformUrl: B, machineId: 'machine-b', machineToken: 'tok-b' },
      { platformUrl: 'not-a-url', machineId: 'x', machineToken: 'y' } as PendingPlatformRemoval,
      { platformUrl: A, machineId: '', machineToken: 'tok' } as PendingPlatformRemoval,
    ];
    writePendingPlatformRemovals(records);
    const loaded = readPendingPlatformRemovals();
    expect(loaded).toEqual([
      { platformUrl: A, machineId: 'machine-a', machineToken: 'tok-a' },
      { platformUrl: B, machineId: 'machine-b', machineToken: 'tok-b' },
    ]);
    expect(readPendingPlatformRemovals()).toHaveLength(2);
  });

  it('persists a failed unbound and a restarted supervisor retries the real delete without restarting the tunnel', () => {
    upsertPlatformBinding({ ...ID_A, name: 'A' });
    const persist = vi.fn(writePendingPlatformRemovals);

    // First process: the conditional delete keeps failing (e.g. transient disk error).
    let hooks1: { onUnbound: (b: typeof ID_A) => void } | undefined;
    const starts1: string[] = [];
    const sup1 = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: () => { throw new Error('read-only binding file'); },
      loadPendingRemovals: readPendingPlatformRemovals,
      persistPendingRemovals: persist,
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (binding, hooks) => {
        starts1.push(binding.platformUrl);
        hooks1 = hooks as typeof hooks1;
        return { stop: vi.fn() } as never;
      },
    });
    sup1.reconcile();
    expect(starts1).toEqual([A]);
    hooks1!.onUnbound({ ...ID_A });

    // The exact identity is now durable on disk.
    expect(readPendingPlatformRemovals()).toEqual([{ ...ID_A }]);
    expect(persist).toHaveBeenCalled();
    expect(sup1.status()).toEqual([{ platformUrl: A, machineId: 'machine-a', running: false }]);

    // Simulate process restart: a fresh supervisor loads the pending record and
    // uses the REAL conditional delete against the still-present binding.
    const starts2: string[] = [];
    const sup2 = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: (url, expected) => removePlatformBinding(url, expected),
      loadPendingRemovals: readPendingPlatformRemovals,
      persistPendingRemovals: writePendingPlatformRemovals,
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (binding) => { starts2.push(binding.platformUrl); return { stop: vi.fn() } as never; },
    });
    sup2.reconcile();

    // The pending delete succeeded on retry: binding and pending record are gone,
    // and the revoked identity is never restarted.
    expect(readPlatformBindings()).toEqual([]);
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(starts2).toEqual([]);
    expect(sup2.status()).toEqual([]);
  });

  it('keeps the revoked identity stopped across restart when the delete keeps failing', () => {
    upsertPlatformBinding({ ...ID_A, name: 'A' });
    // A previous process crashed after recording the pending removal.
    writePendingPlatformRemovals([{ ...ID_A }]);

    const starts: string[] = [];
    const sup = new PlatformTunnelSupervisor({
      readBindings: () => readPlatformBindings(),
      removeBinding: () => { throw new Error('disk still broken'); },
      loadPendingRemovals: readPendingPlatformRemovals,
      persistPendingRemovals: writePendingPlatformRemovals,
      onBindingRemoved: () => {},
      log: () => {},
      startTunnel: (binding) => { starts.push(binding.platformUrl); return { stop: vi.fn() } as never; },
    });
    sup.reconcile();

    // Retry failed; the pending key is excluded from desired, so no tunnel starts.
    expect(starts).toEqual([]);
    expect(sup.status()).toEqual([{ platformUrl: A, machineId: 'machine-a', running: false }]);
    // The durable record is retained for the next attempt.
    expect(readPendingPlatformRemovals()).toEqual([{ ...ID_A }]);
  });
});

describe('platform request binding fail-closed gate (R2 P2-1 identity layer)', () => {
  const bindings = [
    { ...ID_A, name: 'A' },
    { ...ID_B, name: 'B' },
  ];

  it('uses the primary for direct local requests without a bridge peer', () => {
    const resolution = resolvePlatformRequestBinding({ peer: null, bindings, primary: bindings[0]! });
    expect(resolution.trusted).toBe(true);
    expect(resolution.binding?.platformUrl).toBe(A);
  });

  it('attributes a bridge peer to its exact binding', () => {
    const resolution = resolvePlatformRequestBinding({
      peer: { machineId: 'machine-a', platformUrl: A },
      bindings,
      primary: bindings[0]!,
    });
    expect(resolution.trusted).toBe(true);
    expect(resolution.binding?.machineId).toBe('machine-a');
  });

  it('fails closed when the bridge identity no longer matches a persisted binding', () => {
    const resolution = resolvePlatformRequestBinding({
      peer: { machineId: 'gone-machine', platformUrl: A },
      bindings,
      primary: bindings[0]!,
    });
    expect(resolution.trusted).toBe(false);
    expect(resolution.binding).toBeNull();
  });

  it('fails closed when the exact identity is in the durable pending-removal set', () => {
    const resolution = resolvePlatformRequestBinding({
      peer: { machineId: 'machine-a', platformUrl: A },
      bindings,
      pendingRemovals: [{ platformUrl: A, machineId: 'machine-a' }],
      primary: bindings[0]!,
    });
    expect(resolution.trusted).toBe(false);
    // The row still exists (delete failed); the dashboard closure must return null
    // before resolving platform identity, so injected headers cannot authenticate.
    const identity = resolveDashboardIdentity({
      legacyCookie: 'active-token',
      activeToken: 'active-token',
      roleHeader: 'owner',
      actorHeader: 'on_person',
      scopesHeader: 'dashboard:manage',
      platformMachineId: resolution.binding?.machineId ?? null,
      platformUrl: resolution.binding?.platformUrl ?? null,
      platformActorScope: (machineId: string, platformUrl?: string) => `scope:${machineId}:${platformUrl ?? ''}`,
      legacyAuthSessionId: (token: string) => `legacy-${token}`,
      h5: null,
    });
    // The closure short-circuits before this call; this documents that without the
    // gate the same headers would yield full platform management identity.
    expect(identity?.kind).toBe('platform-dashboard');
    expect(identity?.canManageHost).toBe(true);
  });

  // 源码结构护栏(K3)：dashboardRequestIdentity 是解绑后旧数据桥鉴权的唯一收口。
  // R2 变异删掉该门时改动 9 文件仍 95/95 全绿；纯函数测试守决策，这里守调用点接线。
  it('dashboard identity closure wires the extracted fail-closed resolver', async () => {
    const src = await readFile(new URL('../src/dashboard.ts', import.meta.url), 'utf8');
    expect(src).toContain('resolvePlatformRequestBinding');
    expect(src).toMatch(/if \(!resolution\.trusted\) return null/);
    expect(src).toContain('readPendingPlatformRemovals()');
  });
});
