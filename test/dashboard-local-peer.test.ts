import { describe, expect, it, beforeEach } from 'vitest';
import { isLocalPeer, __resetLocalPeerCacheForTest } from '../src/dashboard/local-peer.js';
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

  it('rejects a non-local peer and a missing address', () => {
    expect(isLocalPeer('192.0.2.1')).toBe(false); // TEST-NET-1, never a local interface
    expect(isLocalPeer(undefined)).toBe(false);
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
