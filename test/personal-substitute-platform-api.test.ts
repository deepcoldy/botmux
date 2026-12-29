import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  handlePersonalSubstitutePlatformStatusApi,
  queryPersonalSubstitutePlatformStatus,
  validatePersonalSubstitutePlatformConfig,
  type PersonalSubstitutePlatformApiDeps,
} from '../src/dashboard/personal-substitute-platform-api.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';
import { probeLarkCapabilities, type LarkCapabilitiesProbe } from '../src/platform/lark-capabilities-client.js';

const HOST_ADMIN: DashboardRequestIdentity = {
  kind: 'legacy-dashboard', authSessionId: 'legacy:admin', canManageHost: true,
  legacyAuthed: true, allowOwnerActor: true, workbenchOnly: false, previewCapability: 'operate',
};
const CO_MANAGER: DashboardRequestIdentity = {
  kind: 'platform-dashboard', authSessionId: 'platform:manager', canManageHost: true,
  legacyAuthed: false, allowOwnerActor: false, workbenchOnly: false, previewCapability: 'operate',
};
const BINDING = { platformUrl: 'https://platform.example', machineToken: 'machine-secret', machineId: 'machine-1' };
const READY: LarkCapabilitiesProbe = {
  bound: true, endpointDeployed: true, sendAsUserSupported: true,
  larkUserScopesStatus: 'known', userAuthorizedSendAsUser: true,
  readGroupAsUserSupported: false, readP2pAsUserSupported: false,
  platformCredentialsUrl: 'https://platform.example/credentials?scope=im%3Amessage.send_as_user',
};

function deps(probeValue: LarkCapabilitiesProbe = READY): PersonalSubstitutePlatformApiDeps {
  return {
    readPersonal: () => ({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform',
      targets: [{ unionId: 'on_config_owner' }],
    }),
    loadBot: appId => ({
      larkAppId: appId,
      ownerGroupFollow: { enabled: appId === 'cli_target' },
      ...(appId === 'cli_hosted' ? { larkTransport: { mode: 'hosted' as const, platformUrl: 'https://hosted.example' } } : {}),
    }),
    readBinding: vi.fn(platformUrl => platformUrl
      ? { ...BINDING, platformUrl, machineToken: 'hosted-secret' }
      : BINDING),
    probe: vi.fn(async () => probeValue),
  };
}

async function invoke(identity: DashboardRequestIdentity | null, method = 'GET', target = '/api/settings/personal-substitute/platform-status') {
  const headers: Record<string, string> = {};
  let status = 0;
  let body = '';
  const injected = deps();
  const handled = await handlePersonalSubstitutePlatformStatusApi(
    { method } as IncomingMessage,
    {
      setHeader: (key: string, value: string) => { headers[key.toLowerCase()] = value; },
      writeHead: (value: number) => { status = value; },
      end: (value: string) => { body = value; },
    } as unknown as ServerResponse,
    new URL(target, 'http://dashboard.local'), identity, injected,
  );
  return { handled, status, headers, body: body ? JSON.parse(body) : undefined, deps: injected };
}

describe('personal substitute platform status API', () => {
  it('rejects unsupported DM scopes before probing and still requires platform authorization for self chat', async () => {
    const ready = deps();
    const config = { ...ready.readPersonal()!, enableDm: true, chats: ['oc_self'], chatScope: 'all' as const,
      inboundTransport: 'plugin' as const, dmScope: 'owner_self_only' as const, targets: [{ openId: 'ou_owner', unionId: 'on_owner' }] };
    expect(await validatePersonalSubstitutePlatformConfig({ ...config, dmScope: 'all' as never }, ready))
      .toEqual({ ok: false, error: 'invalid_personalSubstitute_dmScope' });
    expect(ready.probe).not.toHaveBeenCalled();
    expect(await validatePersonalSubstitutePlatformConfig(config, ready)).toEqual({ ok: true });
    expect(await validatePersonalSubstitutePlatformConfig(config, deps({ ...READY, userAuthorizedSendAsUser: false })))
      .toEqual({ ok: false, error: 'personalSubstitute_owner_authorization_required' });
  });

  it('keeps raw read scopes distinct from implemented readers and requires platform sends even with plugin inbound', async () => {
    const ready = deps({ ...READY, readGroupAsUserSupported: true });
    const config = { ...ready.readPersonal()!, enableDm: true, chats: ['oc_dm'], chatScope: 'allowlist' as const };
    const status = await queryPersonalSubstitutePlatformStatus(config, {}, ready);
    expect(status).toMatchObject({ ok: true, value: { platformInbound: {
      group: { supported: true, ready: false, implemented: false, reason: 'platform_inbound_not_implemented' },
      p2p: { supported: false, ready: false, implemented: false },
    } } });
    for (const inboundTransport of ['plugin', 'auto'] as const) {
      const candidate = { ...config, inboundTransport };
      expect(await validatePersonalSubstitutePlatformConfig(candidate, ready)).toEqual({ ok: true });
      expect(await validatePersonalSubstitutePlatformConfig(candidate, deps({ ...READY, userAuthorizedSendAsUser: false })))
        .toEqual({ ok: false, error: 'personalSubstitute_owner_authorization_required' });
    }
  });

  it('uses the saved target owner and direct binding without exposing credentials', async () => {
    const result = await invoke(HOST_ADMIN);
    expect(result).toMatchObject({ handled: true, status: 200 });
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toMatchObject({
      ok: true, targetBotAppId: 'cli_target', ownerGroupFollow: { enabled: true },
      platform: { sendAsUserSupported: true, userAuthorizedSendAsUser: true },
    });
    expect(result.deps.probe).toHaveBeenCalledWith({ unionId: 'on_config_owner' }, { binding: BINDING });
    expect(JSON.stringify(result.body)).not.toContain('machine-secret');
  });

  it('supports an unsaved hosted target and does not fall back to the old owner when unionId is explicitly blank', async () => {
    const result = await invoke(HOST_ADMIN, 'GET', '/api/settings/personal-substitute/platform-status?appId=cli_hosted&unionId=');
    expect(result.status).toBe(200);
    expect(result.deps.readBinding).toHaveBeenCalledWith('https://hosted.example');
    expect(result.deps.probe).toHaveBeenCalledWith({}, {
      binding: { ...BINDING, platformUrl: 'https://hosted.example', machineToken: 'hosted-secret' },
    });
    expect(result.body.ownerGroupFollow).toEqual({ enabled: false });
    expect(JSON.stringify(result.body)).not.toContain('hosted-secret');
  });

  it('preserves application support and the safe authorization link when owner identity is incomplete', async () => {
    const injected = deps();
    injected.probe = (request, options) => probeLarkCapabilities(request, {
      ...options,
      http: { get: vi.fn(async () => ({ status: 200, json: {
        sendAsUserSupported: true,
        larkUserScopesStatus: 'known',
      } })) },
    });
    const result = await queryPersonalSubstitutePlatformStatus(injected.readPersonal(), {
      appId: 'cli_target', unionIds: [''],
    }, injected);
    expect(result).toMatchObject({ ok: true, value: {
      ownerIdentityComplete: false,
      platform: {
        bound: true,
        sendAsUserSupported: true,
        userAuthorizedSendAsUser: false,
        platformCredentialsUrl: 'https://platform.example/credentials?scope=im%3Amessage.send_as_user',
      },
    } });
    expect(result.ok && result.value.platform.reason).toBeUndefined();

    // Even an upstream affirmative bit cannot be attributed to an owner when
    // the request had no unionId; the real client and API aggregate both deny it.
    injected.probe = (request, options) => probeLarkCapabilities(request, {
      ...options,
      http: { get: vi.fn(async () => ({ status: 200, json: {
        sendAsUserSupported: true,
        larkUserScopesStatus: 'known',
        userAuthorizedSendAsUser: true,
      } })) },
    });
    const unscopedAffirmative = await queryPersonalSubstitutePlatformStatus(injected.readPersonal(), {
      appId: 'cli_target', unionIds: [''],
    }, injected);
    expect(unscopedAffirmative).toMatchObject({ ok: true, value: {
      ownerIdentityComplete: false,
      platform: { sendAsUserSupported: true, userAuthorizedSendAsUser: false },
    } });
  });

  it('parses repeated draft owner ids without dropping later owners', async () => {
    const result = await invoke(HOST_ADMIN, 'GET', '/api/settings/personal-substitute/platform-status?appId=cli_target&unionId=on_owner_a&unionId=on_owner_b');
    expect(result.status).toBe(200);
    expect(result.body.ownerIdentityComplete).toBe(true);
    expect(vi.mocked(result.deps.probe).mock.calls.map(call => call[0].unionId)).toEqual(['on_owner_a', 'on_owner_b']);
  });

  it('requires a host admin and rejects non-GET methods before probing', async () => {
    for (const identity of [null, CO_MANAGER]) {
      const denied = await invoke(identity);
      expect(denied).toMatchObject({ handled: true, status: 403, body: { ok: false, error: 'personalSubstitute_admin_required' } });
      expect(denied.deps.probe).not.toHaveBeenCalled();
    }
    const wrongMethod = await invoke(HOST_ADMIN, 'POST');
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.deps.probe).not.toHaveBeenCalled();
  });

  it('rejects malformed targets before any platform call', async () => {
    const result = await invoke(HOST_ADMIN, 'GET', '/api/settings/personal-substitute/platform-status?appId=not-valid');
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ ok: false, error: 'personalSubstitute_target_required' });
    expect(result.deps.probe).not.toHaveBeenCalled();
  });

  it('does not copy secret-bearing unknown upstream fields through the Dashboard response', async () => {
    const injected = deps();
    injected.probe = (request, options) => probeLarkCapabilities(request, {
      ...options,
      http: { get: vi.fn(async () => ({ status: 200, json: {
        sendAsUserSupported: true,
        larkUserScopesStatus: 'unknown:machine-secret',
        larkUserScopesError: 'machine-secret',
        userAuthorizedSendAsUser: true,
      } })) },
    });
    const result = await queryPersonalSubstitutePlatformStatus(injected.readPersonal(), {}, injected);
    expect(result).toMatchObject({ ok: true, value: { platform: {
      larkUserScopesStatus: 'unknown', reason: 'lark_user_scopes_unknown', userAuthorizedSendAsUser: false,
    } } });
    expect(JSON.stringify(result)).not.toContain('machine-secret');
  });
});

describe('personal substitute platform pre-write validation', () => {
  it('does not contact the platform for legacy plugin or disabled drafts', async () => {
    for (const config of [
      { enabled: true, targetBotAppId: 'cli_target', targets: [{ unionId: 'on_config_owner' }] },
      { enabled: false, targetBotAppId: 'cli_target', transport: 'platform' as const },
    ]) {
      const injected = deps();
      expect(await validatePersonalSubstitutePlatformConfig(config, injected)).toEqual({ ok: true });
      expect(injected.probe).not.toHaveBeenCalled();
    }
  });

  it('accepts only a deployed, supported and owner-authorized live probe', async () => {
    expect(await validatePersonalSubstitutePlatformConfig({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform', targets: [{ unionId: 'on_config_owner' }],
    }, deps())).toEqual({ ok: true });
  });

  it.each([
    { reason: 'unbound', error: 'personalSubstitute_platform_unbound' },
    { reason: 'missing_machine_token', error: 'personalSubstitute_platform_unbound' },
    { reason: 'not_deployed', error: 'personalSubstitute_platform_not_deployed' },
    { reason: 'timeout', error: 'personalSubstitute_platform_unavailable' },
    { reason: 'lark_user_scopes_unknown', error: 'personalSubstitute_platform_unavailable' },
  ] as const)('maps $reason to a fail-closed save error', async ({ reason, error }) => {
    const injected = deps({
      ...READY, bound: reason === 'unbound', endpointDeployed: reason !== 'not_deployed',
      sendAsUserSupported: false, userAuthorizedSendAsUser: false, reason,
    });
    expect(await validatePersonalSubstitutePlatformConfig({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform', targets: [{ unionId: 'on_config_owner' }],
    }, injected)).toEqual({ ok: false, error });
  });

  it('rejects Open-ID-only owners without widening authorization into an unscoped verdict', async () => {
    const injected = deps();
    injected.readPersonal = () => ({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform', targets: [{ openId: 'ou_unverified_owner' }],
    });
    expect(await validatePersonalSubstitutePlatformConfig(injected.readPersonal()!, injected))
      .toEqual({ ok: false, error: 'personalSubstitute_owner_identity_required' });
    expect(injected.probe).toHaveBeenCalledWith({}, { binding: BINDING });
    const status = await queryPersonalSubstitutePlatformStatus(injected.readPersonal(), {}, injected);
    expect(status).toMatchObject({ ok: true, value: {
      ownerIdentityComplete: false, platform: { userAuthorizedSendAsUser: false },
    } });
  });

  it('probes every reachable owner and denies the whole save when any one is unauthorized', async () => {
    const injected = deps();
    injected.readPersonal = () => ({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform',
      targets: [{ unionId: 'on_owner_a' }, { unionId: 'on_owner_b' }],
    });
    injected.probe = vi.fn(async (request: { unionId?: string }) => ({
      ...READY, userAuthorizedSendAsUser: request.unionId !== 'on_owner_b',
    }));
    expect(await validatePersonalSubstitutePlatformConfig(injected.readPersonal()!, injected))
      .toEqual({ ok: false, error: 'personalSubstitute_owner_authorization_required' });
    expect(vi.mocked(injected.probe).mock.calls.map(call => call[0].unionId)).toEqual(['on_owner_a', 'on_owner_b']);
  });

  it('does not probe only the known subset when another reachable owner has no unionId', async () => {
    const injected = deps();
    injected.readPersonal = () => ({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform',
      targets: [{ unionId: 'on_owner_a' }, { userId: 'unverified-user' }],
    });
    expect(await validatePersonalSubstitutePlatformConfig(injected.readPersonal()!, injected))
      .toEqual({ ok: false, error: 'personalSubstitute_owner_identity_required' });
    expect(injected.probe).toHaveBeenCalledWith({}, { binding: BINDING });
    expect(injected.probe).not.toHaveBeenCalledWith({ unionId: 'on_owner_a' }, expect.anything());
  });

  it('rejects mixed App and human targets instead of ignoring the ownerless App turn', async () => {
    const injected = deps();
    injected.readPersonal = () => ({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform',
      targets: [{ appId: 'cli_peer' }, { unionId: 'on_owner_a' }],
    });
    expect(await validatePersonalSubstitutePlatformConfig(injected.readPersonal()!, injected))
      .toEqual({ ok: false, error: 'personalSubstitute_owner_identity_required' });
    expect(injected.probe).toHaveBeenCalledWith({}, { binding: BINDING });
    expect(injected.probe).not.toHaveBeenCalledWith({ unionId: 'on_owner_a' }, expect.anything());
  });

  it('distinguishes missing application support from missing user authorization', async () => {
    expect(await validatePersonalSubstitutePlatformConfig({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform', targets: [{ unionId: 'on_config_owner' }],
    }, deps({ ...READY, sendAsUserSupported: false, userAuthorizedSendAsUser: false })))
      .toEqual({ ok: false, error: 'personalSubstitute_send_as_user_unsupported' });
    expect(await validatePersonalSubstitutePlatformConfig({
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform', targets: [{ unionId: 'on_config_owner' }],
    }, deps({ ...READY, userAuthorizedSendAsUser: false })))
      .toEqual({ ok: false, error: 'personalSubstitute_owner_authorization_required' });
  });

  it('fails closed when the selected Bot disappears between projection and save', async () => {
    const injected = deps();
    injected.loadBot = () => undefined;
    expect(await queryPersonalSubstitutePlatformStatus(injected.readPersonal(), {}, injected))
      .toEqual({ ok: false, error: 'personalSubstitute_target_unknown' });
  });
});
