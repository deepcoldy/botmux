import { describe, expect, it } from 'vitest';
import { isDashboardCoManager, isPlatformDashboardOwner, resolveDashboardRequestGate, type DashboardRequestIdentity } from '../src/dashboard/request-identity.js';

const TOK = 'active-management-token';

function platformIdentity(over: Partial<DashboardRequestIdentity> = {}): DashboardRequestIdentity {
  return {
    kind: 'platform-dashboard',
    userId: 'platform:scope:on_manager:owner',
    authSessionId: 'scope:on_manager:owner',
    expiresAt: Number.MAX_SAFE_INTEGER,
    terminalCapability: 'owner',
    previewCapability: 'operate',
    canManageHost: false,
    principalUnionId: 'on_manager',
    ...over,
  } as DashboardRequestIdentity;
}

function getDecision(identity: DashboardRequestIdentity | null, pathname: string) {
  return resolveDashboardRequestGate({
    method: 'GET',
    pathname,
    hasTokenParam: false,
    identity,
    tokenFromRequest: undefined,
    activeToken: TOK,
    publicReadOnly: false,
  }).decision;
}

describe('isDashboardCoManager', () => {
  it('accepts a platform owner carrying a validated on_ union id', () => {
    expect(isDashboardCoManager(platformIdentity())).toBe(true);
  });

  it('rejects an actorless platform owner (role alone is not a person identity)', () => {
    expect(isDashboardCoManager(platformIdentity({ principalUnionId: undefined }))).toBe(false);
  });

  it('rejects a non-on_ actor id', () => {
    expect(isDashboardCoManager(platformIdentity({ principalUnionId: 'ou_some_app_scoped_id' }))).toBe(false);
  });

  it('rejects readonly/guest platform identities and legacy/H5 identities', () => {
    expect(isDashboardCoManager(platformIdentity({ terminalCapability: 'readonly', previewCapability: 'readonly' }))).toBe(false);
    expect(isDashboardCoManager({ kind: 'legacy-dashboard' } as DashboardRequestIdentity)).toBe(false);
    expect(isDashboardCoManager({ kind: 'feishu-h5' } as DashboardRequestIdentity)).toBe(false);
    expect(isDashboardCoManager(null)).toBe(false);
  });
});

describe('isPlatformDashboardOwner (broad prohibition predicate)', () => {
  it('includes the actorless platform owner (machine grant) even without a union', () => {
    expect(isPlatformDashboardOwner(platformIdentity({ principalUnionId: undefined }))).toBe(true);
  });
  it('includes an attributable co-manager', () => {
    expect(isPlatformDashboardOwner(platformIdentity())).toBe(true);
  });
  it('excludes guest/readonly and legacy/H5 identities', () => {
    expect(isPlatformDashboardOwner(platformIdentity({ terminalCapability: 'readonly', previewCapability: 'readonly' }))).toBe(false);
    expect(isPlatformDashboardOwner({ kind: 'legacy-dashboard' } as DashboardRequestIdentity)).toBe(false);
    expect(isPlatformDashboardOwner({ kind: 'feishu-h5' } as DashboardRequestIdentity)).toBe(false);
    expect(isPlatformDashboardOwner(null)).toBe(false);
  });
});

describe('co-manager GET history/media gate matrix', () => {
  const allowed = [
    '/api/sessions/s1/history',
    '/api/sessions/s1/history/reactions',
    '/api/sessions/s1/history/cards',
    '/api/sessions/s1/history/om_1/merge-forward',
    '/api/sessions/s1/members',
    '/api/sessions/s1/media/duty-image-x/0',
  ];
  const denied = [
    '/api/sessions/s1/history/foo',
    '/api/sessions/s1/history/foo/bar',
    '/api/sessions/s1/media/duty-image-x',
    '/api/sessions/s1/media/duty-image-x/0/extra',
    '/api/sessions/s1/turns',
    '/api/sessions/s1/private-guidance',
    '/api/settings',
  ];

  it.each(allowed)('allows exact read path %s', pathname => {
    expect(getDecision(platformIdentity(), pathname).kind).toBe('allow');
  });

  it.each(denied)('does not grant the co-manager shortcut to %s', pathname => {
    expect(getDecision(platformIdentity(), pathname).kind).not.toBe('allow');
  });

  it.each(['/api/sessions/s1/history', '/api/sessions/s1/history/cards', '/api/sessions/s1/members'])(
    'does not grant read access to an actorless platform owner: %s',
    pathname => {
      const actorless = platformIdentity({ principalUnionId: undefined });
      expect(getDecision(actorless, pathname).kind).not.toBe('allow');
    },
  );
});
