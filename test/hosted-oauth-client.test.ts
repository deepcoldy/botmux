import './helpers/require-fenced-data-dir.js';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHostedOAuthTransport,
  syncHostedOAuthTransport,
  syncHostedOAuthTransports,
  classifyHostedOAuthSyncError,
  __testOnly_resetHostedOAuthClient,
  type HostedOAuthConfig,
} from '../src/im/lark/hosted/hosted-oauth-client.js';
import { logger } from '../src/utils/logger.js';
import {
  hostedOAuthAppMarked,
  hostedOAuthTransportFor,
  setHostedOAuthTransport,
} from '../src/utils/hosted-oauth-transport.js';
import {
  HostedDeviceFlowUnsupportedError,
  generateAuthUrl,
  handleCallbackUrlDetailed,
  requestUserAuthorization,
} from '../src/utils/user-token.js';
import { createFeishuH5CodeExchanger, dashboardH5LoginUsable } from '../src/dashboard/h5-auth.js';
import { consumeDashboardOAuthCallback } from '../src/dashboard/oauth-callback-consumer.js';
import { resolveHostedRequestIdentity } from '../src/im/lark/hosted/hosted-credential.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';
import {
  HOSTED_APP_ID,
  HOSTED_BOT_ID,
  HOSTED_GENERATION,
  HOSTED_HBT,
  HOSTED_INCARNATION,
  MACHINE_SECRET_CANARY,
  startMockStack,
  type MockStack,
} from './helpers/hosted-edge-mock.js';

let stack: MockStack | undefined;
let root = '';
let previousNodeEnv: string | undefined;
let previousLoopback: string | undefined;

beforeEach(async () => {
  previousNodeEnv = process.env.NODE_ENV;
  previousLoopback = process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP;
  process.env.NODE_ENV = 'test';
  process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP = '1';
  __testOnly_resetHostedOAuthClient();
  root = mkdtempSync(join(tmpdir(), 'hosted-oauth-client-'));
  stack = await startMockStack();
});

afterEach(async () => {
  __testOnly_resetHostedOAuthClient();
  if (stack) await stack.stop();
  stack = undefined;
  rmSync(root, { recursive: true, force: true });
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousLoopback === undefined) delete process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP;
  else process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP = previousLoopback;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function credentialFile(contents: Record<string, unknown> = {
  hbt: HOSTED_HBT,
  hostedBotId: HOSTED_BOT_ID,
  generation: HOSTED_GENERATION,
  incarnation: HOSTED_INCARNATION,
}): string {
  const path = join(root, 'hosted.json');
  writeFileSync(path, JSON.stringify(contents), { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function client() {
  return createHostedOAuthTransport({
    appId: HOSTED_APP_ID,
    platformUrl: stack!.edgeBase,
    credentialRef: credentialFile(),
    hostedBotId: HOSTED_BOT_ID,
    allowLoopbackHttp: true,
  });
}

describe('hosted OAuth request identity', () => {
  it('rejects a configured botId that disagrees with the credential snapshot', async () => {
    await expect(resolveHostedRequestIdentity({
      hostedBotId: HOSTED_BOT_ID,
      credentialProvider: async () => ({
        hbt: HOSTED_HBT, hostedBotId: 'hb_different_bot',
        generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION,
      }),
    })).rejects.toThrow();
  });

  it('rejects a credential snapshot and config that both omit botId', async () => {
    await expect(resolveHostedRequestIdentity({
      credentialProvider: async () => ({
        hbt: HOSTED_HBT,
        generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION,
      }),
    })).rejects.toThrow();
  });
});

function oauthRequests() {
  return stack!.requests.filter(request => request.role === 'machine->edge' && request.path.includes('/lark-oauth/'));
}

describe('hosted OAuth platform client', () => {
  it('maps every operation to the exact authenticated flat-JSON contract', async () => {
    const transport = client();
    const common = {
      appId: HOSTED_APP_ID,
      brand: 'feishu' as const,
      openApiBaseUrl: 'https://must-not-be-sent.example.test',
    };
    const exchanged = await transport.exchangeCode({
      ...common, code: 'authorization-code', redirectUri: 'https://dashboard.example.test/oauth/callback',
      codeVerifier: 'a'.repeat(43),
    });
    const refreshed = await transport.refresh({ ...common, refreshToken: 'refresh-token' });
    const begun = await transport.beginDevice({ ...common, scopes: ['offline_access', 'im:chat'] });
    const polled = await transport.pollDevice({ ...common, deviceCode: 'device-code' });
    const h5 = await transport.exchangeH5Code!({ ...common, code: 'h5-code' });

    expect(exchanged.body.access_token).toBe('hosted-exchange-access');
    expect(refreshed.body.refresh_token).toBe('hosted-refresh-refresh');
    expect(begun.body.device_code).toBe('hosted-device-code');
    expect(polled.body.access_token).toBe('hosted-device-poll-access');
    expect(h5.body).toEqual({ openId: 'ou_hosted_h5', unionId: 'on_hosted_h5' });
    const requests = oauthRequests();
    expect(requests.map(request => request.path)).toEqual([
      `/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-oauth/exchange`,
      `/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-oauth/refresh`,
      `/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-oauth/device-begin`,
      `/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-oauth/device-poll`,
      `/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-oauth/h5-exchange`,
    ]);
    expect(requests.map(request => JSON.parse(request.bodyText ?? '{}'))).toEqual([
      {
        code: 'authorization-code', redirectUri: 'https://dashboard.example.test/oauth/callback',
        codeVerifier: 'a'.repeat(43),
      },
      { refreshToken: 'refresh-token' },
      { scopes: ['offline_access', 'im:chat'] },
      { deviceCode: 'device-code' },
      { code: 'h5-code' },
    ]);
    for (const request of requests) {
      expect(request.method).toBe('POST');
      expect(request.url).not.toContain('?');
      expect(request.bodyText).not.toContain('openApiBaseUrl');
      expect(request.bodyText).not.toContain('must-not-be-sent');
      expect(request.headers.authorization).toBe(`Bearer ${HOSTED_HBT}`);
      expect(request.headers['x-botmux-hosted-bot-id']).toBe(HOSTED_BOT_ID);
      expect(request.headers['x-botmux-hosted-generation']).toBe(String(HOSTED_GENERATION));
      expect(request.headers['x-botmux-hosted-incarnation']).toBe(String(HOSTED_INCARNATION));
    }
    // OAuth terminates at the platform edge; no Feishu app/token exchange ran
    // on this machine and no direct upstream user OAuth route was contacted.
    expect(stack!.tokenExchanges.map(exchange => exchange.endpoint)).toEqual([
      '/open-apis/auth/v3/tenant_access_token/internal',
    ]);
  });

  it('applies the 7000-second compatibility default without inventing other fields', async () => {
    stack!.controls.oauthResponder = () => ({ body: {
      access_token: 'short-lived-user-token', refresh_token: '', token_type: 'Bearer', scope: 'im:message',
    } });
    const result = await client().refresh({
      appId: HOSTED_APP_ID, brand: 'feishu', refreshToken: 'old-refresh-token',
    });
    expect(result.body).toEqual({
      access_token: 'short-lived-user-token', refresh_token: '', token_type: 'Bearer', scope: 'im:message',
      expires_in: 7000,
    });
  });

  it('re-reads providers on every request and fails closed without leaking provider text after corruption', async () => {
    const provider = vi.fn(async () => ({
      hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID,
      generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION,
    }));
    const transport = createHostedOAuthTransport({
      appId: HOSTED_APP_ID, platformUrl: stack!.edgeBase,
      credentialProvider: provider, allowLoopbackHttp: true,
    });
    const input = { appId: HOSTED_APP_ID, brand: 'feishu' as const, refreshToken: 'refresh-token' };
    await transport.refresh(input);
    await transport.refresh(input);
    expect(provider).toHaveBeenCalledTimes(2);

    provider.mockRejectedValueOnce(new Error(`damaged credential ${HOSTED_HBT}`));
    const before = oauthRequests().length;
    const failure = await transport.refresh(input).catch(error => error as Error);
    expect(failure.message).toContain('托管凭据不可用');
    expect(failure.message).not.toContain(HOSTED_HBT);
    expect(oauthRequests()).toHaveLength(before);
  });

  it('falls back to authorization_code when the hosted boundary rejects device flow', async () => {
    const transport = client();
    setHostedOAuthTransport(HOSTED_APP_ID, transport);
    stack!.controls.oauthResponder = () => ({
      status: 501,
      headers: { 'x-botmux-proxy-error': 'device_flow_unsupported' },
      body: { error: 'device_flow_unsupported', error_description: 'use authorization_code' },
    });
    const authorization = await requestUserAuthorization(
      HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', [], 'ou_hosted_oauth', () => true,
    );
    expect(authorization.flow).toBe('authorization_code');
    expect(new URL(authorization.authUrl).searchParams.get('response_type')).toBe('code');
    expect(authorization.state).toMatch(/^[a-f0-9]{64}$/);
    expect(oauthRequests()).toHaveLength(1);
    expect(JSON.parse(oauthRequests()[0]!.bodyText!)).toEqual({
      scopes: ['im:message:readonly', 'offline_access'],
    });
    expect(JSON.stringify(oauthRequests())).not.toContain(MACHINE_SECRET_CANARY);
  });

  it('exchanges H5 identity through hosted OAuth despite a residual secret, then fails closed on unbind', async () => {
    const transport = client();
    setHostedOAuthTransport(HOSTED_APP_ID, transport);
    const config = {
      enabled: true, appId: HOSTED_APP_ID, appSecret: MACHINE_SECRET_CANARY,
      allowedOpenIds: ['ou_hosted_h5'],
    };
    expect(dashboardH5LoginUsable(config)).toBe(true);
    const exchanger = createFeishuH5CodeExchanger(config);
    await expect(exchanger.exchange('h5-hosted-code')).resolves.toEqual({
      openId: 'ou_hosted_h5', unionId: 'on_hosted_h5',
    });
    expect(oauthRequests()).toHaveLength(1);
    expect(JSON.parse(oauthRequests()[0]!.bodyText!)).toEqual({ code: 'h5-hosted-code' });

    setHostedOAuthTransport(HOSTED_APP_ID, null);
    expect(dashboardH5LoginUsable(config)).toBe(false);
    await expect(exchanger.exchange('h5-after-unbind')).rejects.toThrow('托管凭据不可用');
    expect(oauthRequests()).toHaveLength(1);
    expect(stack!.requests.filter(request => request.role === 'edge->upstream'
      && request.path.includes('app_access_token'))).toHaveLength(0);
  });

  it('reloads H5 authority per exchange and never falls back to a residual secret after removal or read failure', async () => {
    const hosted: HostedOAuthConfig = {
      larkAppId: HOSTED_APP_ID,
      larkTransport: {
        mode: 'hosted', platformUrl: stack!.edgeBase,
        credentialRef: credentialFile(), hostedBotId: HOSTED_BOT_ID,
      },
    };
    let currentConfigs: readonly HostedOAuthConfig[] = [hosted];
    let unreadable = false;
    const directFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/open-apis/auth/v3/app_access_token/internal') {
        return Response.json({ code: 0, app_access_token: 'direct-app-token' });
      }
      if (url.pathname === '/open-apis/authen/v1/access_token') {
        return Response.json({ code: 0, data: { open_id: 'ou_direct_after_explicit_transition' } });
      }
      throw new Error(`unexpected direct request: ${url.pathname}`);
    });
    const exchanger = createFeishuH5CodeExchanger({
      brand: 'feishu', appId: HOSTED_APP_ID, appSecret: MACHINE_SECRET_CANARY,
    }, {
      fetchImpl: directFetch as typeof fetch,
      authorityDataDir: root,
      loadConfigs: () => {
        if (unreadable) throw new Error('bots.json unreadable');
        return currentConfigs;
      },
    });
    syncHostedOAuthTransports(currentConfigs);

    await expect(exchanger.exchange('initial-hosted')).resolves.toMatchObject({ openId: 'ou_hosted_h5' });
    expect(oauthRequests()).toHaveLength(1);

    currentConfigs = [];
    await expect(exchanger.exchange('removed-hosted')).rejects.toThrow('托管凭据不可用');
    expect(hostedOAuthAppMarked(HOSTED_APP_ID)).toBe(true);
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).toBeNull();
    expect(oauthRequests()).toHaveLength(1);
    expect(directFetch).not.toHaveBeenCalled();

    currentConfigs = [hosted];
    unreadable = true;
    await expect(exchanger.exchange('unreadable-hosted')).rejects.toThrow('托管凭据不可用');
    expect(oauthRequests()).toHaveLength(1);
    expect(directFetch).not.toHaveBeenCalled();

    unreadable = false;
    await expect(exchanger.exchange('recovered-hosted')).resolves.toMatchObject({ openId: 'ou_hosted_h5' });
    expect(oauthRequests()).toHaveLength(2);

    currentConfigs = [{ larkAppId: HOSTED_APP_ID, larkTransport: { mode: 'direct' } }];
    await expect(exchanger.exchange('explicit-direct')).resolves.toEqual({
      openId: 'ou_direct_after_explicit_transition',
    });
    expect(hostedOAuthAppMarked(HOSTED_APP_ID)).toBe(false);
    expect(directFetch).toHaveBeenCalledTimes(2);
    expect(oauthRequests()).toHaveLength(2);

    // A direct-only H5 keeps its legacy availability when bots.json itself is
    // temporarily unreadable and no hosted tombstone exists.
    unreadable = true;
    await expect(exchanger.exchange('direct-during-config-read-failure')).resolves.toEqual({
      openId: 'ou_direct_after_explicit_transition',
    });
    expect(directFetch).toHaveBeenCalledTimes(4);
    expect(oauthRequests()).toHaveLength(2);
  });

  it('rejects duplicate appId authority rows in either order before any H5 credential request', async () => {
    const hosted: HostedOAuthConfig = {
      larkAppId: HOSTED_APP_ID,
      larkTransport: {
        mode: 'hosted', platformUrl: stack!.edgeBase,
        credentialRef: credentialFile(), hostedBotId: HOSTED_BOT_ID,
      },
    };
    const direct: HostedOAuthConfig = { larkAppId: HOSTED_APP_ID, larkTransport: { mode: 'direct' } };
    let currentConfigs: readonly HostedOAuthConfig[] = [];
    const directFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/open-apis/auth/v3/app_access_token/internal') {
        return Response.json({ code: 0, app_access_token: 'direct-app-token' });
      }
      return Response.json({ code: 0, data: { open_id: 'ou_duplicate_direct' } });
    });
    const exchanger = createFeishuH5CodeExchanger({
      brand: 'feishu', appId: HOSTED_APP_ID, appSecret: MACHINE_SECRET_CANARY,
    }, {
      fetchImpl: directFetch as typeof fetch,
      authorityDataDir: root,
      loadConfigs: () => currentConfigs,
    });

    for (const configs of [[hosted, direct], [direct, hosted]] as const) {
      currentConfigs = configs;
      await expect(exchanger.exchange('duplicate-authority')).rejects.toThrow('托管凭据不可用');
      expect(hostedOAuthAppMarked(HOSTED_APP_ID)).toBe(true);
      expect(hostedOAuthTransportFor(HOSTED_APP_ID)).toBeNull();
      expect(directFetch).not.toHaveBeenCalled();
      expect(oauthRequests()).toHaveLength(0);
    }
  });
});

describe('hosted OAuth registration lifecycle', () => {
  it('keeps damaged credentials unavailable, never writes a secret pending file, and recovers after repair', () => {
    const path = credentialFile({ hbt: 'not-the-configured-token' });
    writeFileSync(path, '{broken', { mode: 0o600 });
    const hosted = {
      larkAppId: HOSTED_APP_ID,
      larkTransport: {
        mode: 'hosted' as const, platformUrl: stack!.edgeBase,
        credentialRef: path, hostedBotId: HOSTED_BOT_ID,
      },
    };
    expect(syncHostedOAuthTransport(hosted)).toBeNull();
    expect(hostedOAuthAppMarked(HOSTED_APP_ID)).toBe(true);
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).toBeNull();
    expect(() => generateAuthUrl(HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', [], 'ou_hosted_oauth'))
      .toThrow('托管凭据不可用');
    expect(oauthRequests()).toHaveLength(0);

    credentialFile();
    expect(syncHostedOAuthTransport(hosted)).not.toBeNull();
    const { state } = generateAuthUrl(HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', [], 'ou_hosted_oauth');
    // The pending assertion is exercised with the real store in
    // hosted-oauth-boundary; here the important transition is that a repaired
    // registration can issue an authorization link again.
    expect(state).toMatch(/^[a-f0-9]{64}$/);
  });

  it('clears hosted state on direct transition but keeps a removed app hosted-but-unavailable', () => {
    const hosted = {
      larkAppId: HOSTED_APP_ID,
      larkTransport: {
        mode: 'hosted' as const, platformUrl: stack!.edgeBase,
        credentialRef: credentialFile(), hostedBotId: HOSTED_BOT_ID,
      },
    };
    syncHostedOAuthTransports([hosted]);
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).not.toBeNull();
    syncHostedOAuthTransports([{ larkAppId: HOSTED_APP_ID, larkTransport: { mode: 'direct' } }]);
    expect(hostedOAuthAppMarked(HOSTED_APP_ID)).toBe(false);

    syncHostedOAuthTransports([hosted]);
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).not.toBeNull();
    syncHostedOAuthTransports([]);
    expect(hostedOAuthAppMarked(HOSTED_APP_ID)).toBe(true);
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).toBeNull();
  });

  it('keeps a removed hosted app closed across real Dashboard process restarts until explicit direct', () => {
    const credentialRef = credentialFile();
    const hosted: HostedOAuthConfig = {
      larkAppId: HOSTED_APP_ID,
      larkTransport: {
        mode: 'hosted', platformUrl: 'https://platform.example.test',
        credentialRef, hostedBotId: HOSTED_BOT_ID,
      },
    };
    const runChild = (source: string) => {
      const child = spawnSyncTsEvalWithRepoImports(source, {
        cwd: process.cwd(),
        env: { ...process.env, NODE_ENV: 'test' },
        encoding: 'utf8',
      });
      expect(child.status, child.stderr).toBe(0);
      return JSON.parse(child.stdout.trim().split('\n').at(-1)!);
    };

    const seeded = runChild(`
      import { reconcileDashboardH5OAuthAuthority } from './src/dashboard/h5-oauth-authority.js';
      import { hostedOAuthAppMarked, hostedOAuthTransportFor } from './src/utils/hosted-oauth-transport.js';
      const configs = ${JSON.stringify([hosted])};
      const authority = reconcileDashboardH5OAuthAuthority({
        appId: ${JSON.stringify(HOSTED_APP_ID)}, dataDir: ${JSON.stringify(root)}, loadConfigs: () => configs,
      });
      console.log(JSON.stringify({ authority, marked: hostedOAuthAppMarked(${JSON.stringify(HOSTED_APP_ID)}),
        ready: !!hostedOAuthTransportFor(${JSON.stringify(HOSTED_APP_ID)}) }));
    `);
    expect(seeded.authority.ok).toBe(true);
    expect(seeded.marked).toBe(true);
    expect(seeded.ready).toBe(true);

    const exchangeSource = (configs: readonly HostedOAuthConfig[]) => `
      import { createFeishuH5CodeExchanger } from './src/dashboard/h5-auth.js';
      import { hostedOAuthAppMarked, hostedOAuthTransportFor } from './src/utils/hosted-oauth-transport.js';
      const calls = [];
      const fetchImpl = async (input, init) => {
        const url = new URL(String(input));
        calls.push({ path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (url.pathname.endsWith('/app_access_token/internal')) {
          return Response.json({ code: 0, app_access_token: 'direct-app-token' });
        }
        return Response.json({ code: 0, data: { open_id: 'ou_after_restart_direct' } });
      };
      const exchanger = createFeishuH5CodeExchanger({
        brand: 'feishu', appId: ${JSON.stringify(HOSTED_APP_ID)}, appSecret: ${JSON.stringify(MACHINE_SECRET_CANARY)},
      }, { authorityDataDir: ${JSON.stringify(root)}, loadConfigs: () => ${JSON.stringify(configs)}, fetchImpl });
      let outcome = 'resolved';
      try { await exchanger.exchange('restart-code'); } catch { outcome = 'rejected'; }
      console.log(JSON.stringify({ outcome, calls, marked: hostedOAuthAppMarked(${JSON.stringify(HOSTED_APP_ID)}),
        transportNull: hostedOAuthTransportFor(${JSON.stringify(HOSTED_APP_ID)}) === null }));
    `;

    const removed = runChild(exchangeSource([]));
    expect(removed.outcome).toBe('rejected');
    expect(removed.calls).toHaveLength(0);
    expect(removed.marked).toBe(true);
    expect(removed.transportNull).toBe(true);

    const direct = runChild(exchangeSource([{ larkAppId: HOSTED_APP_ID, larkTransport: { mode: 'direct' } }]));
    expect(direct.outcome).toBe('resolved');
    expect(direct.calls).toHaveLength(2);
    expect(direct.marked).toBe(false);
  });

  it('revokes a single-route registration on later batch removal or direct transition before callback exchange', async () => {
    const hosted = {
      larkAppId: HOSTED_APP_ID,
      larkTransport: {
        mode: 'hosted' as const, platformUrl: stack!.edgeBase,
        credentialRef: credentialFile(), hostedBotId: HOSTED_BOT_ID,
      },
    };
    const transitions = [
      [] as const,
      [{ larkAppId: HOSTED_APP_ID, larkTransport: { mode: 'direct' as const } }] as const,
    ];
    for (const current of transitions) {
      // This is the production auth-url route's single-config registration,
      // deliberately followed by a batch reload with the app removed/direct.
      syncHostedOAuthTransport(hosted);
      const { state } = generateAuthUrl(HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', [], 'ou_hosted_oauth');
      syncHostedOAuthTransports([...current]);
      const fetcher = vi.fn(async () => Response.json({
        code: 0, data: { open_id: 'ou_hosted_oauth', name: 'Hosted User' },
      }));
      vi.stubGlobal('fetch', fetcher);
      const result = await handleCallbackUrlDetailed(
        `http://127.0.0.1/callback?code=must-not-exchange&state=${state}`,
      );
      expect(result?.message).toContain('托管凭据不可用');
      expect(result?.message).not.toContain('授权成功');
      expect(oauthRequests()).toHaveLength(0);
      expect(fetcher).not.toHaveBeenCalled();
      expect(existsSync(join(
        homedir(), '.botmux', 'data', `user-token-${HOSTED_APP_ID}-ou_hosted_oauth.json`,
      ))).toBe(false);
    }
  });

  it('assembles a fresh Dashboard callback consumer from shared daemon pending state', async () => {
    const user = 'ou_fresh_dashboard';
    const hosted = {
      larkAppId: HOSTED_APP_ID,
      larkTransport: {
        mode: 'hosted' as const, platformUrl: stack!.edgeBase,
        credentialRef: credentialFile(), hostedBotId: HOSTED_BOT_ID,
      },
    };
    syncHostedOAuthTransport(hosted);
    const { state } = generateAuthUrl(HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', [], user);
    __testOnly_resetHostedOAuthClient();
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).toBeUndefined();

    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.origin === stack!.edgeBase) return realFetch(input, init);
      if (url.pathname === '/open-apis/authen/v1/user_info') {
        return Response.json({ code: 0, data: { open_id: user, name: 'Fresh Dashboard User' } });
      }
      throw new Error(`unexpected direct request: ${url.origin}`);
    }));
    const result = await consumeDashboardOAuthCallback({
      callbackUrl: `http://127.0.0.1/callback?code=fresh-dashboard-code&state=${state}`,
      loadConfigs: () => [hosted],
      consume: handleCallbackUrlDetailed,
    });
    expect(result?.message).toContain('授权成功');
    expect(oauthRequests()).toHaveLength(1);
    expect(JSON.parse(oauthRequests()[0]!.bodyText!)).toMatchObject({ code: 'fresh-dashboard-code' });
    expect(existsSync(join(homedir(), '.botmux', 'data', `user-token-${HOSTED_APP_ID}-${user}.json`))).toBe(true);
  });

  it('does not reuse an older hosted authority when callback config reload fails', async () => {
    const user = 'ou_callback_config_error';
    const hosted = {
      larkAppId: HOSTED_APP_ID,
      larkTransport: {
        mode: 'hosted' as const, platformUrl: stack!.edgeBase,
        credentialRef: credentialFile(), hostedBotId: HOSTED_BOT_ID,
      },
    };
    syncHostedOAuthTransport(hosted);
    const { state } = generateAuthUrl(HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', [], user);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const result = await consumeDashboardOAuthCallback({
      callbackUrl: `http://127.0.0.1/callback?code=stale-authority&state=${state}`,
      loadConfigs: () => { throw new Error('bots.json unreadable'); },
      consume: handleCallbackUrlDetailed,
    });
    expect(result?.message).toContain('托管凭据不可用');
    expect(oauthRequests()).toHaveLength(0);
    expect(fetcher).not.toHaveBeenCalled();
    expect(existsSync(join(homedir(), '.botmux', 'data', `user-token-${HOSTED_APP_ID}-${user}.json`))).toBe(false);
  });
});

describe('hosted OAuth sync failure diagnostics', () => {
  it('classifies sync failures into safe reasons without raw error text', () => {
    expect(classifyHostedOAuthSyncError(
      new Error('Hosted credentialRef or in-memory credentialProvider is required'),
    )).toBe('credential_ref_missing');
    expect(classifyHostedOAuthSyncError(
      new Error('hosted credential file is missing, unreadable, not a regular 0600 file, or has invalid JSON/fields'),
    )).toBe('credential_file_not_ready');
    expect(classifyHostedOAuthSyncError(
      new Error('Hosted platformUrl allows loopback HTTP only in explicit test environments'),
    )).toBe('platform_url_loopback_forbidden');
    expect(classifyHostedOAuthSyncError(
      new Error('OpenAPI base URL must use HTTPS (HTTP is allowed only for loopback hosts)'),
    )).toBe('platform_url_invalid');
    expect(classifyHostedOAuthSyncError(new Error('unexpected provider detail hbt=super-secret')))
      .toBe('transport_init_failed');
  });

  it('logs appId + credential_ref_missing when no credentialRef is configured', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const result = syncHostedOAuthTransport({
      larkAppId: 'app-diag-missing',
      larkTransport: { mode: 'hosted', platformUrl: stack!.edgeBase },
    });
    expect(result).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain('app=app-diag-missing');
    expect(line).toContain('reason=credential_ref_missing');
  });

  it('logs credential_file_not_ready for a damaged file and never leaks its secret contents', () => {
    const canary = 'hbt_CANARY_do_not_leak_xyz';
    const path = join(root, 'damaged-credential.json');
    writeFileSync(path, `${JSON.stringify({ hbt: canary, hostedBotId: HOSTED_BOT_ID })}{broken`, { mode: 0o600 });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const result = syncHostedOAuthTransport({
      larkAppId: HOSTED_APP_ID,
      larkTransport: {
        mode: 'hosted', platformUrl: stack!.edgeBase, credentialRef: path, hostedBotId: HOSTED_BOT_ID,
      },
    });
    expect(result).toBeNull();
    const lines = warn.mock.calls.map(call => call.map(String).join(' ')).join('\n');
    expect(lines).toContain('reason=credential_file_not_ready');
    expect(lines).not.toContain(canary);
    expect(lines).not.toContain(HOSTED_HBT);
  });

  it('logs platform_url_invalid for a non-HTTPS non-loopback platform URL', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const result = syncHostedOAuthTransport({
      larkAppId: 'app-diag-url',
      larkTransport: {
        mode: 'hosted', platformUrl: 'http://platform.example.test', credentialRef: credentialFile(),
      },
    });
    expect(result).toBeNull();
    expect(String(warn.mock.calls[0]![0])).toContain('reason=platform_url_invalid');
  });
});
