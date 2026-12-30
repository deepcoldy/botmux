import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  handlePersonalSubstitutePrivateBotP2pApi,
} from '../src/dashboard/personal-substitute-private-bot-p2p-api.js';
import {
  PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES,
  PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES,
  PRIVATE_BOT_PLATFORM_READ_AND_REACT_OAUTH_SCOPES,
  PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES,
} from '../src/utils/lark-scope-catalog.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';
import type { BotConfig } from '../src/bot-registry.js';

const HOST_ADMIN: DashboardRequestIdentity = {
  kind: 'legacy-dashboard', authSessionId: 'legacy:admin', canManageHost: true,
  legacyAuthed: true, allowOwnerActor: true, workbenchOnly: false, previewCapability: 'operate',
};
const CO_MANAGER: DashboardRequestIdentity = {
  kind: 'platform-dashboard', authSessionId: 'platform:manager', canManageHost: true,
  legacyAuthed: false, allowOwnerActor: false, workbenchOnly: false, previewCapability: 'operate',
};
const bot = {
  larkAppId: 'cli_native', larkAppSecret: 'app-secret', brand: 'feishu', apiOnly: false,
} as BotConfig;

async function invoke(options: {
  identity?: DashboardRequestIdentity | null;
  method?: string;
  path?: string;
  body?: unknown;
  checkScopes?: ReturnType<typeof vi.fn>;
  authorize?: ReturnType<typeof vi.fn>;
  loadBot?: ReturnType<typeof vi.fn>;
  transport?: 'plugin' | 'platform';
} = {}) {
  const checkScopes = options.checkScopes ?? vi.fn((
    _appId: string, _brand: string, _openId: string, scopes: readonly string[],
  ) => ({
    state: 'ready', grantedScopes: [...scopes], missingScopes: [],
  }));
  const authorize = options.authorize ?? vi.fn(() => ({
    authUrl: 'https://accounts.example/authorize?state=fixture', state: 'fixture', expiresAt: 12345,
  }));
  const loadBot = options.loadBot ?? vi.fn(() => bot);
  const syncHosted = vi.fn();
  let status = 0;
  let payload = '';
  const headers: Record<string, string> = {};
  const handled = await handlePersonalSubstitutePrivateBotP2pApi(
    { method: options.method ?? 'GET' } as IncomingMessage,
    {
      setHeader: (key: string, value: string) => { headers[key.toLowerCase()] = value; },
      writeHead: (code: number) => { status = code; },
      end: (body: string) => { payload = body; },
    } as unknown as ServerResponse,
    new URL(options.path ?? '/api/settings/personal-substitute/private-bot-p2p-status?appId=cli_native&openId=ou_owner', 'http://dashboard.local'),
    options.identity === undefined ? HOST_ADMIN : options.identity,
    {
      loadBot,
      readPersonal: () => ({ enabled: true, transport: options.transport ?? 'plugin' }),
      checkScopes, authorize, syncHosted,
    },
    async () => options.body,
  );
  return {
    handled, status, headers, body: payload ? JSON.parse(payload) : undefined,
    checkScopes, authorize, loadBot, syncHosted,
  };
}

describe('native private-Bot P2P settings API', () => {
  it('returns only the fixed required-scope readiness projection', async () => {
    const result = await invoke();
    expect(result).toMatchObject({ handled: true, status: 200 });
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toEqual({
      ok: true, state: 'ready', ready: true,
      requiredScopes: [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES],
      grantedScopes: [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES], missingScopes: [],
      group: {
        state: 'ready', ready: true,
        requiredScopes: [...PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES],
        grantedScopes: [...PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES], missingScopes: [],
      },
    });
    expect(result.checkScopes).toHaveBeenCalledWith(
      'cli_native', 'feishu', 'ou_owner', PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES,
    );
    expect(JSON.stringify(result.body)).not.toContain('app-secret');
  });

  it('starts the existing OAuth flow with the explicit incremental scope bundle', async () => {
    const result = await invoke({
      method: 'POST',
      path: '/api/settings/personal-substitute/private-bot-p2p-authorize',
      body: { appId: 'cli_native', openId: 'ou_owner' },
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true, authUrl: 'https://accounts.example/authorize?state=fixture',
      requestedScopes: [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES],
    });
    expect(result.syncHosted).toHaveBeenCalledWith(bot);
    expect(result.authorize).toHaveBeenCalledWith(
      'cli_native', 'app-secret', 'feishu', [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES],
      'ou_owner', undefined, undefined,
    );
  });

  it('uses exactly four zero-approval scopes for platform authorization without changing P2P readiness', async () => {
    const status = await invoke({ transport: 'platform' });
    expect(status.body).toEqual({
      ok: true, state: 'ready', ready: true,
      requiredScopes: [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES],
      grantedScopes: [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES], missingScopes: [],
      group: {
        state: 'ready', ready: true,
        requiredScopes: [...PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES],
        grantedScopes: [...PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES], missingScopes: [],
      },
    });
    expect(status.checkScopes).toHaveBeenCalledWith(
      'cli_native', 'feishu', 'ou_owner', PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES,
    );
    expect(status.checkScopes).toHaveBeenCalledWith(
      'cli_native', 'feishu', 'ou_owner', PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES,
    );
    expect(status.body.requiredScopes).toHaveLength(3);
    expect(status.body.requiredScopes).not.toContain('im:message.send_as_user');

    const authorization = await invoke({
      transport: 'platform', method: 'POST',
      path: '/api/settings/personal-substitute/private-bot-p2p-authorize',
      body: { appId: 'cli_native', openId: 'ou_owner' },
    });
    expect(authorization.status).toBe(200);
    expect(authorization.body.requestedScopes).toEqual([...PRIVATE_BOT_PLATFORM_READ_AND_REACT_OAUTH_SCOPES]);
    expect(authorization.body.requestedScopes).toHaveLength(4);
    expect(authorization.body.requestedScopes).not.toContain('im:message.send_as_user');
    expect(authorization.authorize).toHaveBeenCalledWith(
      'cli_native', 'app-secret', 'feishu', [...PRIVATE_BOT_PLATFORM_READ_AND_REACT_OAUTH_SCOPES],
      'ou_owner', undefined, undefined, { excludeScopes: ['im:message.send_as_user'] },
    );
  });

  it('keeps legacy P2P ready and computes group readiness without requiring the P2P grant', async () => {
    const checker = (granted: readonly string[]) => vi.fn((
      _appId: string, _brand: string, _openId: string, scopes: readonly string[],
    ) => {
      const grantedScopes = scopes.filter(scope => granted.includes(scope));
      const missingScopes = scopes.filter(scope => !granted.includes(scope));
      return { state: missingScopes.length ? 'missing' : 'ready', grantedScopes, missingScopes };
    });

    const legacy = await invoke({
      transport: 'platform', checkScopes: checker(PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES),
    });
    expect(legacy.body).toMatchObject({ state: 'ready', ready: true });
    expect(legacy.body.group).toEqual({
      state: 'missing', ready: false,
      requiredScopes: [...PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES],
      grantedScopes: ['im:chat:read', 'im:message.reactions:write_only'],
      missingScopes: ['im:message.group_msg:get_as_user'],
    });

    const groupOnly = await invoke({
      transport: 'platform', checkScopes: checker(PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES),
    });
    expect(groupOnly.body).toMatchObject({ state: 'missing', ready: false });
    expect(groupOnly.body.missingScopes).toEqual(['im:message.p2p_msg:get_as_user']);
    expect(groupOnly.body.group).toMatchObject({ state: 'ready', ready: true, missingScopes: [] });
  });

  it('retains the private-Bot send grant for direct plugin-mode delivery', async () => {
    const result = await invoke({
      transport: 'plugin', method: 'POST',
      path: '/api/settings/personal-substitute/private-bot-p2p-authorize',
      body: { appId: 'cli_native', openId: 'ou_owner' },
    });
    expect(result.body.requestedScopes).toEqual([...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES]);
    expect(result.body.requestedScopes).toContain('im:message.send_as_user');
  });

  it('requires host admin for both status and authorization', async () => {
    for (const identity of [null, CO_MANAGER]) {
      const result = await invoke({ identity });
      expect(result.status).toBe(403);
      expect(result.checkScopes).not.toHaveBeenCalled();
      expect(result.authorize).not.toHaveBeenCalled();
    }
  });

  it('rejects malformed identity and unknown/apiOnly bots before OAuth', async () => {
    const malformed = await invoke({ path: '/api/settings/personal-substitute/private-bot-p2p-status?appId=bad&openId=ou_owner' });
    expect(malformed.status).toBe(400);
    expect(malformed.checkScopes).not.toHaveBeenCalled();
    for (const loaded of [undefined, { ...bot, apiOnly: true }]) {
      const result = await invoke({
        method: 'POST', path: '/api/settings/personal-substitute/private-bot-p2p-authorize',
        body: { appId: 'cli_native', openId: 'ou_owner' }, loadBot: vi.fn(() => loaded),
      });
      expect(result.status).toBe(404);
      expect(result.authorize).not.toHaveBeenCalled();
    }
  });

  it('does not leak upstream authorization errors or secrets', async () => {
    const result = await invoke({
      method: 'POST', path: '/api/settings/personal-substitute/private-bot-p2p-authorize',
      body: { appId: 'cli_native', openId: 'ou_owner' },
      authorize: vi.fn(() => { throw new Error('app-secret upstream response'); }),
    });
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ ok: false, error: 'personalSubstitute_native_p2p_authorization_unavailable' });
    expect(JSON.stringify(result.body)).not.toContain('app-secret');
  });
});
