import { describe, expect, it, beforeEach } from 'vitest';
import { networkInterfaces } from 'node:os';
import { isLocalPeer, localPeerRequestAllowed, __resetLocalPeerCacheForTest } from '../src/dashboard/local-peer.js';
import {
  resolveDashboardIdentity,
  resolveDashboardRequestGate,
  type DashboardIdentityInput,
} from '../src/dashboard/request-identity.js';

function identityInput(overrides: Partial<DashboardIdentityInput> = {}): DashboardIdentityInput {
  return {
    legacyCookie: undefined,
    activeToken: 'active-tok',
    roleHeader: undefined,
    actorHeader: undefined,
    scopesHeader: undefined,
    platformMachineId: null,
    platformActorScope: () => 'scope',
    legacyAuthSessionId: (token: string) => `legacy:${token}`,
    h5: null,
    ...overrides,
  };
}

describe('isLocalPeer', () => {
  beforeEach(() => __resetLocalPeerCacheForTest());

  it('accepts loopback literals (incl. IPv4-mapped IPv6)', () => {
    expect(isLocalPeer('127.0.0.1')).toBe(true);
    expect(isLocalPeer('::1')).toBe(true);
    expect(isLocalPeer('::ffff:127.0.0.1')).toBe(true);
  });

  it('accepts the whole 127.0.0.0/8 loopback range, not only 127.0.0.1', () => {
    // Linux/macOS/Windows route every 127/8 address to loopback; a local client
    // dialing 127.1.2.3 presents that address as its TCP peer.
    for (const addr of ['127.0.0.2', '127.1.2.3', '127.255.255.255', '::ffff:127.9.8.7']) {
      expect(isLocalPeer(addr), addr).toBe(true);
    }
  });

  it('accepts a real non-loopback IPv4 address configured on a host interface', () => {
    const nicV4 = Object.values(networkInterfaces())
      .flat()
      .find(entry => entry && entry.family === 'IPv4' && !entry.internal);
    // CI/dev hosts always have at least one non-loopback IPv4 interface.
    expect(nicV4, 'expected a non-loopback IPv4 interface').toBeTruthy();
    expect(isLocalPeer(nicV4!.address)).toBe(true);
  });

  it('rejects a non-local peer and a missing address', () => {
    expect(isLocalPeer('192.0.2.1')).toBe(false); // TEST-NET-1, never a local interface
    expect(isLocalPeer('8.8.8.8')).toBe(false);
    expect(isLocalPeer(undefined)).toBe(false);
  });
});

describe('localPeerRequestAllowed (switch-gated composition)', () => {
  beforeEach(() => __resetLocalPeerCacheForTest());

  it('is fail-closed unless the switch is explicitly true', () => {
    expect(localPeerRequestAllowed(undefined, '127.0.0.1')).toBe(false);
    expect(localPeerRequestAllowed(false, '127.0.0.1')).toBe(false);
    expect(localPeerRequestAllowed('true' as unknown as boolean, '127.0.0.1')).toBe(false);
    expect(localPeerRequestAllowed(true, undefined)).toBe(false);
    expect(localPeerRequestAllowed(true, '192.0.2.1')).toBe(false);
  });

  it('enables the local signal only for an explicit opt-in plus a local peer', () => {
    expect(localPeerRequestAllowed(true, '127.0.0.1')).toBe(true);
    expect(localPeerRequestAllowed(true, '::1')).toBe(true);
  });
});

describe('resolveDashboardIdentity — local owner auto-login', () => {
  it('treats a local peer without a cookie as the legacy owner', () => {
    const identity = resolveDashboardIdentity(identityInput({ localPeer: true }));
    expect(identity?.kind).toBe('legacy-dashboard');
    expect(identity?.canManageHost).toBe(true);
  });

  it('stays anonymous for a non-local peer without a cookie', () => {
    expect(resolveDashboardIdentity(identityInput({ localPeer: false }))).toBeNull();
    expect(resolveDashboardIdentity(identityInput())).toBeNull();
  });

  it('does not invent an owner when there is no active token', () => {
    expect(resolveDashboardIdentity(identityInput({ localPeer: true, activeToken: null }))).toBeNull();
  });
});

describe('resolveDashboardRequestGate — local owner auto-login', () => {
  const managementPath = '/api/agents'; // NOT in PUBLIC_READ_PATHS

  it('lets a local peer through a management route without a token', () => {
    const identity = resolveDashboardIdentity(identityInput({ localPeer: true }));
    const gate = resolveDashboardRequestGate({
      method: 'GET',
      pathname: managementPath,
      hasTokenParam: false,
      identity,
      tokenFromRequest: undefined,
      activeToken: 'active-tok',
      publicReadOnly: true,
      localPeer: true,
    });
    expect(gate.canManageHost).toBe(true);
    expect(gate.decision.kind).not.toBe('deny401');
  });

  it('still denies the management route for an anonymous non-local peer', () => {
    const gate = resolveDashboardRequestGate({
      method: 'GET',
      pathname: managementPath,
      hasTokenParam: false,
      identity: null,
      tokenFromRequest: undefined,
      activeToken: 'active-tok',
      publicReadOnly: true,
      localPeer: false,
    });
    expect(gate.canManageHost).toBe(false);
    expect(gate.decision.kind).toBe('deny401');
  });
});
