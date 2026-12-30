import { describe, expect, it, vi } from 'vitest';
import {
  NativeOwnerSendProbeCoordinator,
  probeNativeOwnerSendCapability,
  type NativeOwnerProbeIdentity,
  type NativeOwnerSendProbeBot,
  type NativeOwnerSendProbeDeps,
} from '../src/core/native-owner-send-probe.js';
import { NATIVE_OWNER_SEND_SCOPE } from '../src/core/native-owner-send-policy.js';
import type { UserTokenMetadataSnapshot } from '../src/utils/user-token.js';

function makeBot(overrides: Partial<NativeOwnerSendProbeBot> = {}): NativeOwnerSendProbeBot {
  return {
    larkAppId: 'cli_probe_bot',
    larkAppSecret: 'sec_super_secret_should_never_leak',
    brand: 'feishu',
    allowedUsers: ['ou_owner_primary'],
    ownerOpenId: 'ou_owner_primary',
    nativeOwnerSendEnabled: true,
    ...overrides,
  };
}

function makeTokenMeta(overrides: Partial<UserTokenMetadataSnapshot> = {}): UserTokenMetadataSnapshot {
  return {
    exists: true,
    accessValid: true,
    refreshValid: true,
    hasScopeMetadata: true,
    missingRequiredScopes: [],
    explicitlyRequestedOnDemand: true,
    expiresAt: '2099-01-01T00:00:00.000Z',
    refreshExpiresAt: '2099-02-01T00:00:00.000Z',
    userName: 'Alice Owner',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<NativeOwnerSendProbeDeps> = {}): NativeOwnerSendProbeDeps {
  return {
    fetchApplicationInfo: vi.fn(async () => ({
      ok: true as const,
      payload: {
        code: 0,
        data: {
          app: {
            scopes: [
              { scope: NATIVE_OWNER_SEND_SCOPE, token_types: ['user'] },
            ],
          },
        },
      },
    })),
    fetchApplicationScopes: vi.fn(async () => ({ ok: false as const })),
    lookupAppVersionReview: vi.fn(async () => ({ status: 'none' as const })),
    inspectTokenMetadata: vi.fn(() => makeTokenMeta()),
    resolveToken: vi.fn(async () => ({
      accessToken: 'u-secret-access-token-never-leak',
      scopes: [NATIVE_OWNER_SEND_SCOPE],
    })),
    fetchUserInfo: vi.fn(async () => ({
      status: 200,
      json: {
        code: 0,
        data: {
          open_id: 'ou_owner_primary',
          name: 'Alice Owner',
          tenant_key: 'tenant_demo',
        },
      },
    })),
    readBinding: vi.fn(() => null),
    probePlatform: vi.fn(async () => ({
      larkConfigured: false,
      larkUserScopesStatus: 'unknown' as const,
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
    })),
    now: () => 1_700_000_000_000,
    ...overrides,
  };
}

describe('native send_as_user read-only probe', () => {
  it('marks private Bot ready only when switch is enabled, app supports user scope, and live user_info verifies owner', async () => {
    const deps = makeDeps();
    const snap = await probeNativeOwnerSendCapability({
      bot: makeBot({ nativeOwnerSendEnabled: true }),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, deps);

    expect(snap.appSupport.state).toBe('supported');
    expect(snap.userAuth.state).toBe('authorized');
    expect(snap.userAuth.liveVerified).toBe(true);
    expect(snap.userAuth.authorizedUserName).toBe('Alice Owner');
    expect(snap.platformChannel.bound).toBe(false);
    expect(snap.directReady).toBe(true);
    expect(snap.canSend).toBe(true);
    expect(snap.activeChannel).toBe('private-bot');
    expect(snap.overall).toBe('ready');

    // Never leaks tokens or secrets in the serialized probe snapshot.
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('sec_super_secret_should_never_leak');
    expect(serialized).not.toContain('u-secret-access-token-never-leak');
  });

  it('never auto-enables when switch is unset even if app and live owner OAuth are ready', async () => {
    const snap = await probeNativeOwnerSendCapability({
      bot: makeBot({ nativeOwnerSendEnabled: undefined }),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps());

    expect(snap.directReady).toBe(true);
    expect(snap.switchState).toBe('unset');
    expect(snap.canSend).toBe(false);
    expect(snap.activeChannel).toBeNull();
    expect(snap.overall).toBe('switch_not_enabled');
  });

  it('reports disabled_by_switch when switch is explicitly false', async () => {
    const snap = await probeNativeOwnerSendCapability({
      bot: makeBot({ nativeOwnerSendEnabled: false }),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps());

    expect(snap.switchState).toBe('disabled');
    expect(snap.canSend).toBe(false);
    expect(snap.activeChannel).toBeNull();
    expect(snap.overall).toBe('disabled_by_switch');
  });

  it('distinguishes app unsupported, pending review, missing_self_manage unknown, and omitted token_types unknown', async () => {
    const unsupported = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      fetchApplicationInfo: vi.fn(async () => ({
        ok: true as const,
        payload: {
          code: 0,
          data: { app: { scopes: [{ scope: 'im:message', token_types: ['tenant'] }] } },
        },
      })),
    }));
    expect(unsupported.appSupport.state).toBe('unsupported');
    expect(unsupported.appSupport.scopeConsoleUrl).toContain('token_type=user');
    expect(unsupported.canSend).toBe(false);
    expect(unsupported.overall).toBe('app_unsupported');

    const pending = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      fetchApplicationInfo: vi.fn(async () => ({
        ok: true as const,
        payload: { code: 0, data: { app: { scopes: [] } } },
      })),
      lookupAppVersionReview: vi.fn(async () => ({
        state: 'in_review' as const,
        version: '1.2.3',
        userScopes: [NATIVE_OWNER_SEND_SCOPE],
      })),
    }));
    expect(pending.appSupport.state).toBe('pending_review');
    expect(pending.appSupport.reviewVersion).toBe('1.2.3');
    expect(pending.overall).toBe('app_pending_review');
    expect(pending.canSend).toBe(false);

    const missingSelfManage = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      fetchApplicationInfo: vi.fn(async () => ({
        ok: true as const,
        payload: { code: 99991672, msg: 'missing self_manage' },
      })),
      inspectTokenMetadata: vi.fn(() => makeTokenMeta({ exists: false, accessValid: false, refreshValid: false, hasScopeMetadata: false })),
    }));
    expect(missingSelfManage.appSupport.state).toBe('unknown');
    expect(missingSelfManage.appSupport.reason).toBe('missing_self_manage');
    expect(missingSelfManage.appSupport.selfManageConsoleUrl).toContain('self_manage');
    expect(missingSelfManage.canSend).toBe(false);

    const omittedTokenTypes = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      fetchApplicationInfo: vi.fn(async () => ({
        ok: true as const,
        payload: {
          code: 0,
          data: { app: { scopes: [{ scope: NATIVE_OWNER_SEND_SCOPE }] } },
        },
      })),
      inspectTokenMetadata: vi.fn(() => makeTokenMeta({ exists: false, accessValid: false, refreshValid: false, hasScopeMetadata: false })),
    }));
    expect(omittedTokenTypes.appSupport.state).toBe('unknown');
    expect(omittedTokenTypes.appSupport.reason).toBe('token_type_unconfirmed');
  });

  it('falls back to application/v6/scopes when applications/:app_id cannot read scopes', async () => {
    const snap = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      fetchApplicationInfo: vi.fn(async () => ({
        ok: true as const,
        payload: { code: 99991672 },
      })),
      fetchApplicationScopes: vi.fn(async () => ({
        ok: true as const,
        payload: {
          code: 0,
          data: {
            scopes: [
              { scope_name: NATIVE_OWNER_SEND_SCOPE, scope_type: 'user', grant_status: 1 },
            ],
          },
        },
      })),
    }));

    expect(snap.appSupport.state).toBe('supported');
    expect(snap.canSend).toBe(true);
  });

  it('never marks authorized merely from token presence without scope metadata, missing scope, expired, revoked, or identity mismatch', async () => {
    const userInfoSpy = vi.fn(async () => ({ status: 200, json: { code: 0, data: { open_id: 'ou_owner_primary' } } }));

    // Token file exists but has no recorded scope metadata -> unknown/not ready.
    const noScopeMeta = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      inspectTokenMetadata: vi.fn(() => makeTokenMeta({
        exists: true,
        accessValid: true,
        refreshValid: true,
        hasScopeMetadata: false,
        missingRequiredScopes: [NATIVE_OWNER_SEND_SCOPE],
        explicitlyRequestedOnDemand: false,
      })),
      fetchUserInfo: userInfoSpy,
    }));
    expect(noScopeMeta.userAuth.state).toBe('unknown');
    expect(noScopeMeta.directReady).toBe(false);
    expect(noScopeMeta.canSend).toBe(false);
    expect(userInfoSpy).not.toHaveBeenCalled();

    // Missing scope -> missing_scope, never calls user_info.
    const missingScope = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      inspectTokenMetadata: vi.fn(() => makeTokenMeta({
        exists: true,
        accessValid: true,
        refreshValid: true,
        hasScopeMetadata: true,
        missingRequiredScopes: [NATIVE_OWNER_SEND_SCOPE],
        explicitlyRequestedOnDemand: false,
      })),
      fetchUserInfo: userInfoSpy,
    }));
    expect(missingScope.userAuth.state).toBe('missing_scope');
    expect(missingScope.directReady).toBe(false);
    expect(userInfoSpy).not.toHaveBeenCalled();

    // Access + refresh expired -> expired.
    const expired = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      inspectTokenMetadata: vi.fn(() => makeTokenMeta({
        exists: true,
        accessValid: false,
        refreshValid: false,
      })),
    }));
    expect(expired.userAuth.state).toBe('expired');
    expect(expired.canSend).toBe(false);

    // Upstream user_info rejects revoked token -> revoked.
    const revoked = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      fetchUserInfo: vi.fn(async () => ({
        status: 401,
        json: { code: 99991668, msg: 'Invalid access token' },
      })),
    }));
    expect(revoked.userAuth.state).toBe('revoked');
    expect(revoked.directReady).toBe(false);
    expect(revoked.canSend).toBe(false);

    // Live user_info returns a different open_id -> identity_mismatch.
    const mismatch = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'resolved', openId: 'ou_owner_primary' },
    }, makeDeps({
      fetchUserInfo: vi.fn(async () => ({
        status: 200,
        json: { code: 0, data: { open_id: 'ou_someone_else', name: 'Other Person' } },
      })),
    }));
    expect(mismatch.userAuth.state).toBe('identity_mismatch');
    expect(mismatch.directReady).toBe(false);
    expect(mismatch.canSend).toBe(false);
  });

  it('fails closed when owner identity is unresolved or ambiguous', async () => {
    const unresolved = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'unresolved' },
    }, makeDeps());
    expect(unresolved.userAuth.state).toBe('owner_unresolved');
    expect(unresolved.overall).toBe('owner_unresolved');
    expect(unresolved.canSend).toBe(false);

    const ambiguous = await probeNativeOwnerSendCapability({
      bot: makeBot(),
      owner: { state: 'ambiguous' },
    }, makeDeps());
    expect(ambiguous.userAuth.state).toBe('owner_ambiguous');
    expect(ambiguous.overall).toBe('owner_unresolved');
    expect(ambiguous.canSend).toBe(false);
  });

  it('supports optional platform channel fallback when bound and ready while remaining independent of plugins', async () => {
    const snap = await probeNativeOwnerSendCapability({
      bot: makeBot({ nativeOwnerSendEnabled: true }),
      owner: { state: 'resolved', openId: 'ou_owner_primary', unionId: 'on_owner_primary' },
    }, makeDeps({
      inspectTokenMetadata: vi.fn(() => makeTokenMeta({
        exists: false,
        accessValid: false,
        refreshValid: false,
        hasScopeMetadata: false,
      })),
      readBinding: vi.fn(() => ({
        platformUrl: 'https://platform.example.test',
        machineId: 'mach_1',
        machineToken: 'mt_secret_never_leak',
      })),
      probePlatform: vi.fn(async () => ({
        bound: true,
        endpointDeployed: true,
        larkUserScopesStatus: 'known',
        sendAsUserSupported: true,
        userAuthorizedSendAsUser: true,
        readGroupAsUserSupported: false,
        readP2pAsUserSupported: false,
        platformCredentialsUrl: 'https://platform.example.test/auth',
      })),
    }));

    expect(snap.directReady).toBe(false);
    expect(snap.platformChannel.bound).toBe(true);
    expect(snap.platformChannel.state).toBe('ready');
    expect(snap.platformReady).toBe(true);
    expect(snap.activeChannel).toBe('platform');
    expect(snap.canSend).toBe(true);
    expect(snap.overall).toBe('ready');
    expect(JSON.stringify(snap)).not.toContain('mt_secret_never_leak');
  });

  it('dedupes concurrent probes, honors TTL cache, supports manual refresh, and prevents stale owner-switch pollution', async () => {
    let clock = 1_700_000_000_000;
    let epoch = 1;
    let resolveSlowA!: (v: { status: number; json: unknown }) => void;
    let userInfoCalls = 0;

    const deps = makeDeps({
      now: () => clock,
      readUserTokenEpoch: () => epoch,
      fetchUserInfo: vi.fn(async (_origin, _token, signal) => {
        userInfoCalls += 1;
        if (userInfoCalls === 1) {
          return new Promise(resolve => {
            resolveSlowA = resolve;
            signal.addEventListener('abort', () => resolve({ status: 499, json: {} }));
          });
        }
        return {
          status: 200,
          json: { code: 0, data: { open_id: 'ou_owner_b', name: 'Bob Owner' } },
        };
      }),
    });

    const coord = new NativeOwnerSendProbeCoordinator(deps, 30_000);
    const botA = makeBot({ larkAppId: 'cli_race_bot', nativeOwnerSendEnabled: true });
    const ownerA: NativeOwnerProbeIdentity = { state: 'resolved', openId: 'ou_owner_primary' };
    const ownerB: NativeOwnerProbeIdentity = { state: 'resolved', openId: 'ou_owner_b' };

    // Two concurrent probes for Owner A dedupe into one upstream user_info call.
    const pA1 = coord.probe({ bot: botA, owner: ownerA });
    const pA2 = coord.probe({ bot: botA, owner: ownerA });
    // Flush microtasks so resolveToken resolves and fetchUserInfo is invoked once.
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(userInfoCalls).toBe(1);

    // Owner switches to Owner B while Owner A's probe is still in flight.
    epoch = 2;
    const snapB = await coord.probe({ bot: botA, owner: ownerB });
    expect(snapB.owner.openId).toBe('ou_owner_b');
    expect(snapB.userAuth.authorizedUserName).toBe('Bob Owner');
    expect(userInfoCalls).toBe(2);

    // Now Owner A's slow response resolves late — it MUST NOT overwrite Owner B's cached result.
    resolveSlowA({
      status: 200,
      json: { code: 0, data: { open_id: 'ou_owner_primary', name: 'Alice Owner' } },
    });
    const [resA1, resA2] = await Promise.all([pA1, pA2]);
    expect(resA1.owner.openId).toBe('ou_owner_primary');
    expect(resA2.owner.openId).toBe('ou_owner_primary');

    // Cached read for Owner B still returns Owner B without extra upstream call.
    const cachedB = await coord.probe({ bot: botA, owner: ownerB });
    expect(cachedB.owner.openId).toBe('ou_owner_b');
    expect(userInfoCalls).toBe(2);

    // Manual refresh forces a fresh probe even within TTL.
    clock += 5_000;
    await coord.probe({ bot: botA, owner: ownerB, refresh: true });
    expect(userInfoCalls).toBe(3);

    // TTL expiration triggers a fresh probe cleanly.
    clock += 35_000;
    await coord.probe({ bot: botA, owner: ownerB });
    expect(userInfoCalls).toBe(4);
  });
});
