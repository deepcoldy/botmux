import { beforeEach, describe, expect, it } from 'vitest';
import { isLocalPeer, localPeerRequestAllowed } from '../src/dashboard/local-peer.js';
import {
  resolveDashboardIdentity,
  resolveDashboardRequestGate,
  resolvePlatformRequestBinding,
  type DashboardIdentityInput,
  type PlatformRequestBindingInput,
} from '../src/dashboard/request-identity.js';

const nicState = { addresses: new Set<string>() };
const addressSource = () => nicState.addresses;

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

beforeEach(() => {
  nicState.addresses = new Set(['10.0.0.2', '2001:db8::2']);
});

describe('isLocalPeer', () => {
  it('accepts loopback literals (incl. IPv4-mapped IPv6)', () => {
    expect(isLocalPeer('127.0.0.1', nicState.addresses)).toBe(true);
    expect(isLocalPeer('::1', nicState.addresses)).toBe(true);
    expect(isLocalPeer('::ffff:127.0.0.1', nicState.addresses)).toBe(true);
  });

  it('accepts the whole 127.0.0.0/8 loopback range, not only 127.0.0.1', () => {
    for (const addr of ['127.0.0.2', '127.1.2.3', '127.255.255.255', '::ffff:127.9.8.7']) {
      expect(isLocalPeer(addr, nicState.addresses), addr).toBe(true);
    }
  });

  it('accepts configured non-loopback IPv4 and IPv6 addresses from an injected snapshot', () => {
    expect(isLocalPeer('10.0.0.2', nicState.addresses)).toBe(true);
    expect(isLocalPeer('::ffff:10.0.0.2', nicState.addresses)).toBe(true);
    expect(isLocalPeer('2001:db8::2', nicState.addresses)).toBe(true);
  });

  it('fails closed for scoped non-loopback peers instead of stripping zones across interfaces', () => {
    // Normalized host snapshot owns fe80::1 on one link. A peer presenting the
    // same scoped literal on another link must not inherit that ownership.
    const hostAddresses = new Set(['fe80::1']);
    expect(isLocalPeer('fe80::1%eth0', hostAddresses)).toBe(false);
    expect(isLocalPeer('fe80::1%eth1', hostAddresses)).toBe(false);
    expect(isLocalPeer('2001:db8::2%eth0', new Set(['2001:db8::2']))).toBe(false);
  });

  it('rejects a non-local peer and a missing address', () => {
    expect(isLocalPeer('192.0.2.1', nicState.addresses)).toBe(false);
    expect(isLocalPeer('8.8.8.8', nicState.addresses)).toBe(false);
    expect(isLocalPeer(undefined, nicState.addresses)).toBe(false);
  });
});

describe('localPeerRequestAllowed (switch + peer + Host authority)', () => {
  it('is fail-closed unless the switch is explicitly true', () => {
    expect(localPeerRequestAllowed(undefined, '127.0.0.1', '127.0.0.1:7891', addressSource)).toBe(false);
    expect(localPeerRequestAllowed(false, '127.0.0.1', '127.0.0.1:7891', addressSource)).toBe(false);
    expect(localPeerRequestAllowed('true' as unknown as boolean, '127.0.0.1', '127.0.0.1:7891', addressSource)).toBe(false);
    expect(localPeerRequestAllowed(true, undefined, '127.0.0.1:7891', addressSource)).toBe(false);
    expect(localPeerRequestAllowed(true, '192.0.2.1', '127.0.0.1:7891', addressSource)).toBe(false);
  });

  it('accepts explicit opt-in only when both TCP peer and raw Host are local literals', () => {
    for (const host of ['127.0.0.1:7891', '127.1.2.3:7891', 'localhost:7891', 'LOCALHOST']) {
      expect(localPeerRequestAllowed(true, '127.0.0.1', host, addressSource), host).toBe(true);
    }
    expect(localPeerRequestAllowed(true, '::1', '[::1]:7891', addressSource)).toBe(true);
    expect(localPeerRequestAllowed(true, '10.0.0.2', '10.0.0.2:7891', addressSource)).toBe(true);
    expect(localPeerRequestAllowed(true, '2001:db8::2', '[2001:db8::2]:7891', addressSource)).toBe(true);
  });

  it('rejects DNS-rebinding, public, forwarded, malformed, and missing Host authorities', () => {
    for (const host of [
      'attacker.example:7891',
      'dashboard.example.com',
      'localhost.evil.example',
      '127.0.0.1.evil.example',
      'attacker.example@127.0.0.1:7891',
      '127.0.0.1:not-a-port',
      '[::1',
      '',
      undefined,
    ]) {
      expect(localPeerRequestAllowed(true, '127.0.0.1', host, addressSource), String(host)).toBe(false);
    }
  });

  it('re-reads the injected NIC source so DHCP removal and migration take effect immediately', () => {
    nicState.addresses = new Set(['10.0.0.1']);
    expect(localPeerRequestAllowed(true, '10.0.0.1', '10.0.0.1:7891', addressSource)).toBe(true);

    nicState.addresses = new Set(['10.0.0.2']);
    expect(localPeerRequestAllowed(true, '10.0.0.1', '10.0.0.1:7891', addressSource)).toBe(false);
    expect(localPeerRequestAllowed(true, '10.0.0.2', '10.0.0.2:7891', addressSource)).toBe(true);
  });
});

describe('resolveDashboardIdentity — local owner auto-login', () => {
  it('treats an admitted local request without a cookie as the legacy owner', () => {
    const identity = resolveDashboardIdentity(identityInput({ localPeer: true }));
    expect(identity?.kind).toBe('legacy-dashboard');
    expect(identity?.canManageHost).toBe(true);
  });

  it('stays anonymous for a non-local request without a cookie', () => {
    expect(resolveDashboardIdentity(identityInput({ localPeer: false }))).toBeNull();
    expect(resolveDashboardIdentity(identityInput())).toBeNull();
  });

  it('does not invent an owner when there is no active token', () => {
    expect(resolveDashboardIdentity(identityInput({ localPeer: true, activeToken: null }))).toBeNull();
  });
});

describe('resolveDashboardRequestGate — local owner auto-login', () => {
  const managementPath = '/api/agents';

  it('lets an admitted local request through a management route without a token', () => {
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

  it('still denies the management route for an anonymous non-local request', () => {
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

  it('keeps independently authenticated cookie access when local admission is unavailable', () => {
    const identity = resolveDashboardIdentity(identityInput({
      legacyCookie: 'active-tok',
      localPeer: false,
    }));
    const gate = resolveDashboardRequestGate({
      method: 'GET',
      pathname: managementPath,
      hasTokenParam: false,
      identity,
      tokenFromRequest: 'active-tok',
      activeToken: 'active-tok',
      publicReadOnly: true,
      localPeer: false,
    });
    expect(identity?.kind).toBe('legacy-dashboard');
    expect(gate.canManageHost).toBe(true);
    expect(gate.decision.kind).toBe('allow');
  });

  it('suppresses cookie exchange only for a synthetic credential, not an arbitrary query parameter', () => {
    const identity = resolveDashboardIdentity(identityInput({ localPeer: true }));
    const gate = resolveDashboardRequestGate({
      method: 'GET',
      pathname: managementPath,
      hasTokenParam: true,
      identity,
      tokenFromRequest: undefined,
      activeToken: 'active-tok',
      publicReadOnly: true,
      localPeer: true,
    });
    expect(gate.decision).toEqual({ kind: 'allow' });
  });

  it('preserves the normal cookie exchange and clean redirect for a genuinely presented active token', () => {
    const identity = resolveDashboardIdentity(identityInput({ localPeer: true }));
    const gate = resolveDashboardRequestGate({
      method: 'GET',
      pathname: managementPath,
      hasTokenParam: true,
      identity,
      tokenFromRequest: 'active-tok',
      activeToken: 'active-tok',
      publicReadOnly: true,
      localPeer: true,
    });
    expect(gate.decision).toEqual({
      kind: 'allow+set-cookie',
      token: 'active-tok',
      redirectTo: managementPath,
    });
  });
});

describe('local-peer gate cannot resurrect an untrusted platform bridge', () => {
  const binding = {
    machineId: 'machine-a',
    platformUrl: 'https://platform-a.example.com',
    machineToken: 'token-a',
  };
  const cases: Array<{ name: string; input: PlatformRequestBindingInput }> = [
    {
      name: 'missing binding',
      input: {
        peer: { machineId: 'gone', platformUrl: binding.platformUrl },
        bindings: [binding],
        primary: binding,
        pendingRemovals: [],
      },
    },
    {
      name: 'pending removal',
      input: {
        peer: { machineId: binding.machineId, platformUrl: binding.platformUrl },
        bindings: [binding],
        primary: binding,
        pendingRemovals: [binding],
      },
    },
    {
      name: 'untrusted pending-removal store',
      input: {
        peer: { machineId: binding.machineId, platformUrl: binding.platformUrl },
        bindings: [binding],
        primary: binding,
        pendingRemovals: null,
      },
    },
  ];

  for (const { name, input } of cases) {
    it(`denies ${name} even when the TCP peer is local`, () => {
      const resolution = resolvePlatformRequestBinding(input);
      expect(resolution.trusted).toBe(false);
      // dashboardRequestIdentity returns null immediately for !resolution.trusted.
      const gate = resolveDashboardRequestGate({
        method: 'GET',
        pathname: '/api/agents',
        hasTokenParam: false,
        identity: null,
        tokenFromRequest: undefined,
        activeToken: 'active-tok',
        publicReadOnly: true,
        localPeer: true,
      });
      expect(gate.decision.kind).toBe('deny401');
      expect(gate.canManageHost).toBe(false);
      expect(gate.allowOwnerActor).toBe(false);
    });
  }
});
