import './helpers/require-fenced-data-dir.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  generateAuthUrl,
  handleCallbackUrlDetailed,
  requestUserAuthorization,
  resolveUserToken,
} from '../src/utils/user-token.js';
import {
  setHostedOAuthTransport,
  syncHostedOAuthApp,
  type HostedOAuthTransport,
} from '../src/utils/hosted-oauth-transport.js';

const USER = 'ou_hosted_oauth';
const SECRET = 'hosted-oauth-residual-secret-canary';
const apps = new Set<string>();

function appId(name: string): string {
  const id = `cli_hosted_oauth_${name}`;
  apps.add(id);
  syncHostedOAuthApp(id, true);
  return id;
}

function expiredToken(app: string): void {
  const dir = join(homedir(), '.botmux', 'data');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `user-token-${app}-${USER}.json`), JSON.stringify({
    access_token: 'expired-access', refresh_token: 'refresh-token-canary', token_type: 'Bearer',
    expires_at: '2020-01-01T00:00:00.000Z', refresh_expires_at: '2099-01-01T00:00:00.000Z',
    scope: 'im:message', appId: app, brand: 'feishu', openId: USER,
  }), { mode: 0o600 });
}

afterEach(() => {
  for (const app of apps) syncHostedOAuthApp(app, false);
  apps.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('hosted user OAuth credential boundary', () => {
  it('fails closed before refresh, device authorization or auth URL creation without a platform proxy', async () => {
    const app = appId('unavailable');
    expiredToken(app);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(resolveUserToken(app, SECRET, 'feishu', USER)).rejects.toThrow('托管凭据不可用');
    await expect(requestUserAuthorization(app, SECRET, 'feishu', [], USER, () => true)).rejects.toThrow('托管凭据不可用');
    expect(() => generateAuthUrl(app, SECRET, 'feishu', [], USER)).toThrow('托管凭据不可用');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('refuses a persisted hosted callback when the other process has no proxy, without retaining a secret', async () => {
    const app = appId('callback_unavailable');
    const transport = { refresh: vi.fn(), exchangeCode: vi.fn(), beginDevice: vi.fn(), pollDevice: vi.fn() } satisfies HostedOAuthTransport;
    setHostedOAuthTransport(app, transport);
    const { state } = generateAuthUrl(app, SECRET, 'feishu', [], USER);
    const pendingPath = join(homedir(), '.botmux', 'data', 'oauth-pending', `${state}.json`);
    const pending = readFileSync(pendingPath, 'utf8');
    expect(pending).not.toContain(SECRET);
    expect(JSON.parse(pending)).toMatchObject({ appId: app, appSecret: '', hosted: true });
    setHostedOAuthTransport(app, null);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const result = await handleCallbackUrlDetailed(`http://127.0.0.1/callback?code=hosted-code&state=${state}`);
    expect(result?.message).toContain('托管凭据不可用');
    expect(fetcher).not.toHaveBeenCalled();
    expect(transport.exchangeCode).not.toHaveBeenCalled();
  });

  it('uses the secret-free proxy for refresh and callback while user_info keeps its existing bearer read', async () => {
    const app = appId('proxied');
    expiredToken(app);
    const transport: HostedOAuthTransport = {
      refresh: vi.fn(async () => ({ ok: true, status: 200, body: {
        access_token: 'refreshed-access', refresh_token: 'new-refresh', token_type: 'Bearer',
        expires_in: 3600, refresh_token_expires_in: 7200, scope: 'im:message',
      } })),
      exchangeCode: vi.fn(),
      beginDevice: vi.fn(),
      pollDevice: vi.fn(),
    };
    setHostedOAuthTransport(app, transport);
    expect(await resolveUserToken(app, SECRET, 'feishu', USER)).toBe('refreshed-access');
    expect(vi.mocked(transport.refresh).mock.calls[0]?.[0]).toMatchObject({ appId: app, refreshToken: 'refresh-token-canary' });
    expect(vi.mocked(transport.refresh).mock.calls[0]?.[0]).not.toHaveProperty('appSecret');
    expect(JSON.stringify(vi.mocked(transport.refresh).mock.calls)).not.toContain(SECRET);

    const { state } = generateAuthUrl(app, SECRET, 'feishu', [], USER);
    const pendingPath = join(homedir(), '.botmux', 'data', 'oauth-pending', `${state}.json`);
    const pending = JSON.parse(readFileSync(pendingPath, 'utf8')) as { scopes: string[] };
    vi.mocked(transport.exchangeCode).mockImplementation(async () => ({ ok: true, status: 200, body: {
      access_token: 'callback-access', refresh_token: 'callback-refresh', token_type: 'Bearer',
      expires_in: 3600, refresh_token_expires_in: 7200, scope: pending.scopes.join(' '),
    } }));
    const fetcher = vi.fn(async (_url, init) => {
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer callback-access' });
      return new Response(JSON.stringify({ code: 0, data: { open_id: USER, name: 'Hosted User' } }));
    });
    vi.stubGlobal('fetch', fetcher);
    const result = await handleCallbackUrlDetailed(`http://127.0.0.1/callback?code=hosted-code&state=${state}`);
    expect(result?.message).toContain('授权成功');
    expect(vi.mocked(transport.exchangeCode).mock.calls[0]?.[0]).toMatchObject({ appId: app, code: 'hosted-code' });
    expect(vi.mocked(transport.exchangeCode).mock.calls[0]?.[0]).not.toHaveProperty('appSecret');
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(transport.exchangeCode).mock.calls)).not.toContain(SECRET);
  });

  it('retains the existing refresh token when a hosted refresh omits offline credential material', async () => {
    const app = appId('refresh_without_rotation');
    expiredToken(app);
    const transport: HostedOAuthTransport = {
      refresh: vi.fn(async () => ({ ok: true, status: 200, body: {
        access_token: 'refreshed-without-rotation', refresh_token: '', token_type: 'Bearer',
        expires_in: 3600, refresh_token_expires_in: 0, scope: 'im:message',
      } })),
      exchangeCode: vi.fn(),
      beginDevice: vi.fn(),
      pollDevice: vi.fn(),
    };
    setHostedOAuthTransport(app, transport);
    await expect(resolveUserToken(app, SECRET, 'feishu', USER)).resolves.toBe('refreshed-without-rotation');
    const stored = JSON.parse(readFileSync(join(homedir(), '.botmux', 'data', `user-token-${app}-${USER}.json`), 'utf8'));
    expect(stored.refresh_token).toBe('refresh-token-canary');
  });

  it('uses the proxy for device begin and poll without any client secret field', async () => {
    const app = appId('device');
    const transport: HostedOAuthTransport = {
      refresh: vi.fn(),
      exchangeCode: vi.fn(),
      beginDevice: vi.fn(async () => ({ ok: true, status: 200, body: {
        device_code: 'device-hosted', verification_uri_complete: 'https://accounts.example.test/activate?user_code=hosted',
        expires_in: 300, interval: 1,
      } })),
      pollDevice: vi.fn(async () => ({ ok: true, status: 200, body: {
        access_token: '', refresh_token: '', token_type: 'Bearer', expires_in: 0,
        refresh_token_expires_in: 0, scope: '', error: 'authorization_pending',
      } })),
    };
    setHostedOAuthTransport(app, transport);
    vi.useFakeTimers();
    try {
      const authorization = await requestUserAuthorization(app, SECRET, 'feishu', [], USER, () => true);
      expect(authorization.authUrl).toContain('hosted');
      expect(await authorization.poll()).toEqual({ status: 'pending' });
      expect(vi.mocked(transport.pollDevice)).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await authorization.poll()).toEqual({ status: 'pending' });
      expect(vi.mocked(transport.beginDevice).mock.calls[0]?.[0]).not.toHaveProperty('appSecret');
      expect(vi.mocked(transport.pollDevice).mock.calls[0]?.[0]).toMatchObject({ appId: app, deviceCode: 'device-hosted' });
      expect(JSON.stringify([
        vi.mocked(transport.beginDevice).mock.calls,
        vi.mocked(transport.pollDevice).mock.calls,
      ])).not.toContain(SECRET);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops device polling with the explicit unsupported error instead of a generic token failure', async () => {
    const app = appId('device_poll_unsupported');
    const transport: HostedOAuthTransport = {
      refresh: vi.fn(),
      exchangeCode: vi.fn(),
      beginDevice: vi.fn(async () => ({ ok: true, status: 200, body: {
        device_code: 'device-hosted', verification_uri_complete: 'https://accounts.example.test/activate',
        expires_in: 300, interval: 1,
      } })),
      pollDevice: vi.fn(async () => ({ ok: false, status: 501, body: {
        access_token: '', refresh_token: '', token_type: 'Bearer', expires_in: 0,
        refresh_token_expires_in: 0, scope: '', error: 'device_flow_unsupported',
      } })),
    };
    setHostedOAuthTransport(app, transport);
    vi.useFakeTimers();
    try {
      const authorization = await requestUserAuthorization(app, SECRET, 'feishu', [], USER, () => true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await authorization.poll()).toEqual({ status: 'failed', error: 'device_flow_unsupported' });
    } finally {
      vi.useRealTimers();
    }
  });
});
