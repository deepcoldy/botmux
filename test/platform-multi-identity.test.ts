import { describe, expect, it } from 'vitest';
import {
  platformTunnelIdentityForPeer,
  registerPlatformTunnelBridge,
} from '../src/platform/tunnel-peers.js';
import { resolveDashboardIdentity } from '../src/dashboard/request-identity.js';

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
