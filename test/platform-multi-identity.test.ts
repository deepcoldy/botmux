import { describe, expect, it } from 'vitest';
import {
  platformTunnelIdentityForPeer,
  registerPlatformTunnelBridge,
} from '../src/platform/tunnel-peers.js';
import { resolveDashboardIdentity, resolvePlatformRequestBinding } from '../src/dashboard/request-identity.js';

const A = 'https://platform-a.example.com';
const B = 'https://staging.example.com';

describe('multi-platform request identity', () => {
  it('keeps the exact binding identity on each loopback bridge', () => {
    const forget = registerPlatformTunnelBridge(32123, {
      machineId: 'shared-machine',
      platformUrl: A,
      textFrames: true,
    });
    expect(platformTunnelIdentityForPeer({ remoteAddress: '127.0.0.1', remotePort: 32123 })).toEqual({
      machineId: 'shared-machine',
      platformUrl: A,
    });
    forget();
    expect(platformTunnelIdentityForPeer({ remoteAddress: '127.0.0.1', remotePort: 32123 })).toBeNull();
  });

  it('carries only the authenticated alias set on a shared control bridge', () => {
    const forget = registerPlatformTunnelBridge(32124, {
      machineId: 'shared-machine',
      platformUrl: A,
      platformUrls: [A, B],
    });
    expect(platformTunnelIdentityForPeer({ remoteAddress: '127.0.0.1', remotePort: 32124 })).toEqual({
      machineId: 'shared-machine',
      platformUrl: A,
      platformUrls: [A, B],
    });
    forget();
  });

  it('resolves viewer authority from the actual stream origin within the represented set', () => {
    const bindings = [
      { platformUrl: A, machineId: 'shared-machine', machineToken: 'token-a' },
      { platformUrl: B, machineId: 'shared-machine', machineToken: 'token-b' },
    ];
    const forget = registerPlatformTunnelBridge(32125, {
      machineId: 'shared-machine',
      platformUrl: B,
      platformUrls: [A, B],
    });
    const peer = platformTunnelIdentityForPeer({ remoteAddress: '127.0.0.1', remotePort: 32125 });
    expect(resolvePlatformRequestBinding({ peer, bindings, primary: bindings[0]!, pendingRemovals: [] })).toMatchObject({
      binding: bindings[1], trusted: true,
    });
    expect(resolvePlatformRequestBinding({
      peer,
      bindings,
      primary: bindings[0]!,
      pendingRemovals: [{ platformUrl: B, machineId: 'shared-machine' }],
    }).trusted).toBe(false);
    forget();
  });

  it('binds viewer authority to per-origin generation and rejects unrepresented origins', () => {
    const bindings = [
      { platformUrl: A, machineId: 'shared-machine', machineToken: 'token-a', bindingGeneration: 1 },
      { platformUrl: B, machineId: 'shared-machine', machineToken: 'token-b', bindingGeneration: 2 },
      { platformUrl: 'https://unrepresented.example.com', machineId: 'shared-machine', machineToken: 'token-c', bindingGeneration: 2 },
    ];
    const forget = registerPlatformTunnelBridge(32126, {
      machineId: 'shared-machine',
      platformUrl: B,
      platformUrls: [B, A],
      platformGenerations: { [A]: 1, [B]: 2 },
    });
    const peer = platformTunnelIdentityForPeer({ remoteAddress: '127.0.0.1', remotePort: 32126 })!;
    expect(peer).toMatchObject({ platformUrl: B, bindingGeneration: 2 });
    expect(resolvePlatformRequestBinding({ peer, bindings, primary: bindings[0]!, pendingRemovals: [] })).toMatchObject({
      binding: bindings[1], trusted: true,
    });
    expect(resolvePlatformRequestBinding({
      peer,
      bindings: [bindings[0]!, { ...bindings[1]!, bindingGeneration: 3 }, bindings[2]!],
      primary: bindings[0]!,
      pendingRemovals: [],
    })).toEqual({ binding: null, trusted: false });
    expect(resolvePlatformRequestBinding({
      peer,
      bindings,
      primary: bindings[0]!,
      pendingRemovals: [{ platformUrl: B, machineId: 'shared-machine', bindingGeneration: 1 }],
    }).trusted).toBe(true);
    expect(resolvePlatformRequestBinding({
      peer,
      bindings,
      primary: bindings[0]!,
      pendingRemovals: [{ platformUrl: B, machineId: 'shared-machine', bindingGeneration: 2 }],
    }).trusted).toBe(false);
    expect(resolvePlatformRequestBinding({
      peer: { ...peer, platformUrl: 'https://unrepresented.example.com', platformGenerations: undefined },
      bindings,
      primary: bindings[0]!,
      pendingRemovals: [],
    })).toEqual({ binding: null, trusted: false });
    forget();
  });

  it('rejects a legacy bridge after a same-triple generation-1 rebind', () => {
    const forget = registerPlatformTunnelBridge(32127, {
      machineId: 'shared-machine', platformUrl: A, platformUrls: [A, B],
    });
    const peer = platformTunnelIdentityForPeer({ remoteAddress: '127.0.0.1', remotePort: 32127 });
    expect(resolvePlatformRequestBinding({
      peer,
      bindings: [{ platformUrl: A, machineId: 'shared-machine', machineToken: 'token-a', bindingGeneration: 1 }],
      primary: null,
      pendingRemovals: [],
    })).toEqual({ binding: null, trusted: false });
    forget();
  });

  it('keeps viewer auth scope stable across actual origin changes and retires revoked aliases', () => {
    const bindings = [
      { platformUrl: A, machineId: 'shared-machine', machineToken: 'token-a', bindingGeneration: 1 },
      { platformUrl: B, machineId: 'shared-machine', machineToken: 'token-b', bindingGeneration: 2 },
    ];
    const peerA = {
      machineId: 'shared-machine',
      platformUrl: A,
      platformUrls: [A, B],
      bindingGeneration: 1,
      platformGenerations: { [A]: 1, [B]: 2 },
    };
    const peerB = { ...peerA, platformUrl: B, bindingGeneration: 2 };
    const first = resolvePlatformRequestBinding({ peer: peerA, bindings, primary: bindings[0]!, pendingRemovals: [] });
    const second = resolvePlatformRequestBinding({ peer: peerB, bindings, primary: bindings[0]!, pendingRemovals: [] });
    expect(first.binding?.platformUrl).toBe(A);
    expect(second.binding?.platformUrl).toBe(B);
    expect(first.authScopePlatformUrl).toBe(A);
    expect(second.authScopePlatformUrl).toBe(A);

    const common = {
      legacyCookie: 'active-token',
      activeToken: 'active-token',
      roleHeader: 'owner' as const,
      actorHeader: 'on_person',
      scopesHeader: 'dashboard:manage',
      platformMachineId: 'shared-machine',
      platformActorScope: (machineId: string, platformUrl?: string) => `${machineId}:${platformUrl}`,
      legacyAuthSessionId: (token: string) => `legacy-${token}`,
      h5: null,
    };
    const firstIdentity = resolveDashboardIdentity({ ...common, platformUrl: first.authScopePlatformUrl });
    const secondIdentity = resolveDashboardIdentity({ ...common, platformUrl: second.authScopePlatformUrl });
    expect(firstIdentity?.authSessionId).toBe(secondIdentity?.authSessionId);

    expect(resolvePlatformRequestBinding({
      peer: peerB,
      bindings: [bindings[1]!],
      primary: bindings[1]!,
      pendingRemovals: [],
    }).authScopePlatformUrl).toBe(B);
    expect(resolvePlatformRequestBinding({
      peer: peerB,
      bindings,
      primary: bindings[0]!,
      pendingRemovals: [{ platformUrl: A, machineId: 'shared-machine', bindingGeneration: 1 }],
    }).authScopePlatformUrl).toBe(B);
    expect(resolvePlatformRequestBinding({
      peer: peerB,
      bindings,
      primary: bindings[0]!,
      // Legacy pending has no generation and must retire the preferred scope
      // across every generation, not only generation 0.
      pendingRemovals: [{ platformUrl: A, machineId: 'shared-machine' }],
    }).authScopePlatformUrl).toBe(B);
  });

  it('does not move an existing scope when a new alias joins and never shares unrelated machine scopes', () => {
    const existing = [{ platformUrl: B, machineId: 'shared-machine', machineToken: 'token-b', bindingGeneration: 1 }];
    const expanded = [
      { platformUrl: A, machineId: 'shared-machine', machineToken: 'token-a', bindingGeneration: 2 },
      ...existing,
    ];
    const peer = {
      machineId: 'shared-machine',
      platformUrl: B,
      platformUrls: [B, A],
      bindingGeneration: 1,
      platformGenerations: { [B]: 1, [A]: 2 },
    };
    expect(resolvePlatformRequestBinding({ peer, bindings: existing, primary: existing[0]!, pendingRemovals: [] })
      .authScopePlatformUrl).toBe(B);
    expect(resolvePlatformRequestBinding({ peer, bindings: expanded, primary: expanded[0]!, pendingRemovals: [] })
      .authScopePlatformUrl).toBe(B);

    const unrelated = [
      { platformUrl: A, machineId: 'shared-machine', machineToken: 'token-a' },
      { platformUrl: B, machineId: 'shared-machine', machineToken: 'token-b' },
    ];
    expect(resolvePlatformRequestBinding({
      peer: { machineId: 'shared-machine', platformUrl: B },
      bindings: unrelated,
      primary: unrelated[0]!,
      pendingRemovals: [],
    }).authScopePlatformUrl).toBe(B);
    expect(resolvePlatformRequestBinding({
      peer: { machineId: 'shared-machine', platformUrl: B, platformUrls: [B, A] },
      bindings: unrelated,
      primary: unrelated[0]!,
      pendingRemovals: [],
    }).authScopePlatformUrl).toBe(B);
  });

  it('derives distinct actor sessions when two platforms share a machineId', () => {
    const common = {
      legacyCookie: 'active-token',
      activeToken: 'active-token',
      roleHeader: 'owner' as const,
      actorHeader: 'on_person',
      scopesHeader: 'dashboard:manage',
      platformMachineId: 'shared-machine',
      platformActorScope: (machineId: string, platformUrl?: string) => `${machineId}:${platformUrl}`,
      legacyAuthSessionId: (token: string) => `legacy-${token}`,
      h5: null,
    };
    const a = resolveDashboardIdentity({ ...common, platformUrl: A });
    const b = resolveDashboardIdentity({ ...common, platformUrl: B });
    expect(a?.authSessionId).not.toBe(b?.authSessionId);
  });
});
