import { afterEach, describe, expect, it } from 'vitest';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { once } from 'node:events';
import type { InstalledPluginRecord, PluginRegistryFile } from '../src/core/plugins/types.js';
import { createImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import {
  parseImUserBridgeErrorBody,
  parseImUserBridgeSendResponse,
  parseImUserBridgeStatusResponse,
  sanitizeAvatarUrl,
  sanitizeBridgeText,
} from '../src/core/plugins/im-user-bridge/protocol.js';
import { createPluginServiceProxyHandler } from '../src/dashboard/plugin-service-proxy.js';
import { createPluginWebhookRouteHandler } from '../src/dashboard/plugin-webhook-routes.js';
import { ControlCsrfTokens, CONTROL_CSRF_HEADER } from '../src/dashboard/control-csrf.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';
import type { PluginLoopbackTargetResult } from '../src/core/plugins/webhooks/service-target.js';

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as import('node:net').AddressInfo).port;
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

function sendHttp(port: number, opts: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: opts.method,
      path: opts.path,
      headers: opts.headers,
      agent: false,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.end(opts.body);
    else req.end();
  });
}

function makeBridgeRecord(
  id: string,
  endpoints: { status: string; send: string; react?: string },
  extra?: Partial<NonNullable<InstalledPluginRecord['contributions']>>,
): InstalledPluginRecord {
  return {
    id,
    packageName: `botmux-plugin-${id}`,
    version: '1.0.0',
    source: { type: 'local', spec: '/tmp/mock-bridge' },
    manifest: { schemaVersion: 1, id, displayName: `Bridge ${id}`, service: { mode: 'manual' } },
    contributions: {
      service: { entry: 'service/index.js', mode: 'manual' },
      imUserBridge: {
        schemaVersion: 1,
        platforms: ['lark'],
        capabilities: endpoints.react ? ['status', 'send', 'react'] : ['status', 'send'],
        endpoints,
      },
      ...(extra ?? {}),
    },
    installedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

const ADMIN_IDENTITY: DashboardRequestIdentity = {
  kind: 'legacy-dashboard',
  authSessionId: 'legacy:admin-test',
  canManageHost: true,
  legacyAuthed: true,
  allowOwnerActor: true,
  workbenchOnly: false,
};

describe('imUserBridge loopback auth, timeout isolation, secret redaction, and proxy bypass prevention', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await closeServer(servers.pop());
    }
  });

  it('authenticates loopback calls with Bearer token + X-Botmux-Plugin-Id, isolates hanging plugins, and redacts leaked secrets', async () => {
    const tokenGood = 'good_bridge_secret_token_0123456789abcdefgh';
    const tokenLeaky = 'leaky_bridge_secret_token_0123456789abcdefg';
    const receivedHeaders: Array<{ auth?: string; pluginId?: string; url?: string }> = [];

    const goodServer = createServer((req, res) => {
      receivedHeaders.push({
        auth: req.headers.authorization,
        pluginId: String(req.headers['x-botmux-plugin-id'] ?? ''),
        url: req.url,
      });
      if (req.headers.authorization !== `Bearer ${tokenGood}` || req.headers['x-botmux-plugin-id'] !== 'good-bridge') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'unauthorized', message: 'bad token' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        platform: 'lark',
        ready: true,
        authenticated: true,
        user: { id: 'u_1', name: 'Alice', avatarUrl: 'https://example.com/a.png' },
        capabilities: ['status', 'send'],
      }));
    });
    servers.push(goodServer);
    const goodPort = await listen(goodServer);

    const slowServer = createServer((_req, _res) => {
      // Intentionally never respond to test per-plugin timeout isolation.
    });
    servers.push(slowServer);
    const slowPort = await listen(slowServer);

    const leakyServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        platform: 'lark',
        ready: false,
        authenticated: false,
        user: {
          id: 'u_leaky',
          name: 'Leaky',
          avatarUrl: `https://example.com/avatar.png?access_token=${tokenLeaky}`,
        },
        reason: `login failed with Bearer SuperSecretBearer12345 and ${tokenLeaky}`,
        detail: 'cookie=session_secret_abc token=t-abcdef1234567890123456',
      }));
    });
    servers.push(leakyServer);
    const leakyPort = await listen(leakyServer);

    const redirectServer = createServer((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:9999/evil' });
      res.end();
    });
    servers.push(redirectServer);
    const redirectPort = await listen(redirectServer);

    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'good-bridge': makeBridgeRecord(
          'good-bridge',
          {
            status: '/botmux/im-user-bridge/status',
            send: '/botmux/im-user-bridge/send',
          },
          {
            dashboard: [{ id: 'good-bridge', route: '#/plugins/good-bridge', entry: 'dashboard/index.js' }],
          },
        ),
        'slow-bridge': makeBridgeRecord('slow-bridge', {
          status: '/botmux/im-user-bridge/status',
          send: '/botmux/im-user-bridge/send',
        }),
        'leaky-bridge': makeBridgeRecord('leaky-bridge', {
          status: '/botmux/im-user-bridge/status',
          send: '/botmux/im-user-bridge/send',
        }),
        'redirect-bridge': makeBridgeRecord('redirect-bridge', {
          status: '/botmux/im-user-bridge/status',
          send: '/botmux/im-user-bridge/send',
        }),
      },
    };

    const targetMap: Record<string, PluginLoopbackTargetResult> = {
      'good-bridge': { ok: true, host: '127.0.0.1', port: goodPort, token: tokenGood, pid: 101, processStart: 's1' },
      'slow-bridge': { ok: true, host: '127.0.0.1', port: slowPort, token: 't'.repeat(43), pid: 102, processStart: 's2' },
      'leaky-bridge': { ok: true, host: '127.0.0.1', port: leakyPort, token: tokenLeaky, pid: 103, processStart: 's3' },
      'redirect-bridge': { ok: true, host: '127.0.0.1', port: redirectPort, token: 'r'.repeat(43), pid: 104, processStart: 's4' },
    };

    const gateway = createImUserBridgeGateway({
      readRegistry: () => registry,
      resolveTarget: id => targetMap[id] ?? { ok: false, status: 503, error: 'plugin_service_unavailable' },
      statusTimeoutMs: 250,
    });

    const snapshot = await gateway.probeStatus('lark', [
      'good-bridge',
      'slow-bridge',
      'leaky-bridge',
      'redirect-bridge',
    ]);

    expect(snapshot.available).toBe(true);
    expect(receivedHeaders).toEqual([{
      auth: `Bearer ${tokenGood}`,
      pluginId: 'good-bridge',
      url: '/botmux/im-user-bridge/status?platform=lark',
    }]);

    const good = snapshot.bridges.find(b => b.pluginId === 'good-bridge')!;
    expect(good.ready).toBe(true);
    expect(good.authenticated).toBe(true);
    expect(good.dashboardRoute).toBe('#/plugins/good-bridge');
    expect(good.user).toEqual({ id: 'u_1', name: 'Alice', avatarUrl: 'https://example.com/a.png' });

    const slow = snapshot.bridges.find(b => b.pluginId === 'slow-bridge')!;
    expect(slow.ready).toBe(false);
    expect(slow.dashboardRoute).toBeUndefined();
    expect(slow.reason).toBe('plugin_im_user_bridge_timeout');

    const redirect = snapshot.bridges.find(b => b.pluginId === 'redirect-bridge')!;
    expect(redirect.ready).toBe(false);
    expect(redirect.reason).toBe('plugin_im_user_bridge_redirect');

    const leaky = snapshot.bridges.find(b => b.pluginId === 'leaky-bridge')!;
    expect(leaky.ready).toBe(false);
    expect(leaky.reason).not.toContain('SuperSecretBearer12345');
    expect(leaky.reason).not.toContain(tokenLeaky);
    expect(leaky.detail).not.toContain('session_secret_abc');
    expect(leaky.detail).not.toContain('t-abcdef1234567890123456');
    expect(leaky.user?.avatarUrl).toBeUndefined();
  });

  it('rejects secret values echoed in error.code, rejects mismatched/malformed platform, and honors runtime capabilities narrowing', async () => {
    const tokenA = 'secret_echo_code_token_0123456789abcdefghij';
    const errCodeServer = createServer((req, res) => {
      if (req.url?.includes('status')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          platform: 'lark',
          ready: true,
          authenticated: true,
          // Runtime narrows capabilities to status-only (no send).
          capabilities: ['status'],
        }));
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        code: tokenA,
        message: 'internal failure',
      }));
    });
    servers.push(errCodeServer);
    const portA = await listen(errCodeServer);

    const badPlatformServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        platform: 'LARK',
        ready: true,
        authenticated: true,
      }));
    });
    servers.push(badPlatformServer);
    const portBad = await listen(badPlatformServer);

    const gateway = createImUserBridgeGateway({
      readRegistry: () => ({
        schemaVersion: 1,
        plugins: {
          'cap-narrowed': makeBridgeRecord('cap-narrowed', {
            status: '/botmux/im-user-bridge/status',
            send: '/botmux/im-user-bridge/send',
          }),
          'bad-platform': makeBridgeRecord('bad-platform', {
            status: '/botmux/im-user-bridge/status',
            send: '/botmux/im-user-bridge/send',
          }),
        },
      }),
      resolveTarget: id => (
        id === 'cap-narrowed'
          ? { ok: true, host: '127.0.0.1', port: portA, token: tokenA, pid: 1, processStart: 'a' }
          : { ok: true, host: '127.0.0.1', port: portBad, token: 'b'.repeat(43), pid: 2, processStart: 'b' }
      ),
    });

    const status = await gateway.probeStatus('lark', ['cap-narrowed', 'bad-platform']);
    expect(status.bridges.find(b => b.pluginId === 'bad-platform')?.ready).toBe(false);
    expect(status.bridges.find(b => b.pluginId === 'bad-platform')?.reason).toBe('plugin_im_user_bridge_platform_mismatch');

    // Auto-select skips cap-narrowed because runtime capabilities omitted 'send'.
    const autoSend = await gateway.send(
      'lark',
      { platform: 'lark', sessionId: 's1', chatId: 'oc_1', scope: 'chat', text: 'hi' },
      { enabledPluginIds: ['cap-narrowed'] },
    );
    expect(autoSend.ok).toBe(false);
    if (!autoSend.ok) expect(autoSend.code).toBe('bridge_not_ready');

    // Explicit call hitting error response with token echoed in `code` must never leak the token.
    const explicitSend = await gateway.send(
      'lark',
      { platform: 'lark', sessionId: 's1', chatId: 'oc_1', scope: 'chat', text: 'hi' },
      { enabledPluginIds: ['cap-narrowed'], bridgePluginId: 'cap-narrowed' },
    );
    expect(explicitSend.ok).toBe(false);
    if (!explicitSend.ok) {
      expect(explicitSend.code).not.toContain(tokenA);
      expect(explicitSend.code).toBe('plugin_im_user_bridge_http_status:500');
    }
  });

  it('blocks browser requests via Dashboard plugin proxy (/service and /proxy) and external webhooks from invoking imUserBridge endpoints', async () => {
    let upstreamHits = 0;
    const pluginServer = createServer((_req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, messageId: 'om_should_never_happen' }));
    });
    servers.push(pluginServer);
    const pluginPort = await listen(pluginServer);

    const bridgePlugin = makeBridgeRecord(
      'lark-bridge',
      {
        status: '/custom-bridge/status',
        send: '/custom-bridge/send',
        react: '/custom-bridge/react',
      },
      {
        // Tampered registry attempting to route external webhook onto the bridge endpoint.
        webhooks: {
          schemaVersion: 1,
          routes: [{ path: '/bypass', endpoint: '/custom-bridge/send' }],
        },
      },
    );

    const csrfTokens = new ControlCsrfTokens();
    const csrfToken = csrfTokens.mint(ADMIN_IDENTITY.authSessionId);

    const serviceProxy = createPluginServiceProxyHandler({
      csrfTokens,
      getInstalledPlugin: id => (id === 'lark-bridge' ? bridgePlugin : undefined),
      resolveTarget: () => ({
        ok: true,
        host: '127.0.0.1',
        port: pluginPort,
        token: 'card_action_token_0123456789abcdefghijklmnop',
        pid: process.pid,
        processStart: 'test-start',
      }),
    });

    const webhookHandler = createPluginWebhookRouteHandler({
      getInstalledPlugin: id => (id === 'lark-bridge' ? bridgePlugin : undefined),
      resolveTarget: () => ({
        ok: true,
        host: '127.0.0.1',
        port: pluginPort,
        token: 'webhook_token_0123456789abcdefghijklmnopqrst',
        pid: process.pid,
        processStart: 'test-start',
      }),
    });

    const dashServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      if (await webhookHandler.handle(req, res, url)) return;
      if (await serviceProxy.handle(req, res, url, { identity: ADMIN_IDENTITY })) return;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
    servers.push(dashServer);
    const dashPort = await listen(dashServer);

    const adminPostHeaders = {
      host: `127.0.0.1:${dashPort}`,
      origin: `http://127.0.0.1:${dashPort}`,
      'sec-fetch-site': 'same-origin',
      [CONTROL_CSRF_HEADER]: csrfToken,
      'content-type': 'application/json',
    };

    const blockedServicePaths: Array<{ method: string; path: string }> = [
      { method: 'POST', path: '/api/plugins/lark-bridge/service/botmux/im-user-bridge/send' },
      { method: 'GET', path: '/api/plugins/lark-bridge/service/botmux/im-user-bridge/status?platform=lark' },
      { method: 'POST', path: '/api/plugins/lark-bridge/service/custom-bridge/send' },
      { method: 'GET', path: '/api/plugins/lark-bridge/service/custom-bridge/status' },
      { method: 'POST', path: '/api/plugins/lark-bridge/service/custom-bridge/react' },
      { method: 'POST', path: '/api/plugins/lark-bridge/service/CUSTOM-BRIDGE/SEND' },
      { method: 'POST', path: '/api/plugins/lark-bridge/service/custom-bridge/%73end' },
      { method: 'POST', path: '/api/plugins/lark-bridge/service/custom-bridge/send/extra' },
    ];

    for (const attempt of blockedServicePaths) {
      const res = await sendHttp(dashPort, {
        method: attempt.method,
        path: attempt.path,
        headers: attempt.method === 'GET'
          ? { host: `127.0.0.1:${dashPort}`, 'sec-fetch-site': 'same-origin' }
          : adminPostHeaders,
        ...(attempt.method === 'POST' ? { body: JSON.stringify({ text: 'bypass' }) } : {}),
      });
      expect(res.status, `expected 403 for ${attempt.method} ${attempt.path}`).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ ok: false, error: 'plugin_internal_endpoint_forbidden' });
    }

    // Legacy/guessed /api/plugins/:id/proxy/... path is never forwarded to any plugin.
    const proxyAliasAttempt = await sendHttp(dashPort, {
      method: 'POST',
      path: '/api/plugins/lark-bridge/proxy/botmux/im-user-bridge/send',
      headers: adminPostHeaders,
      body: JSON.stringify({ text: 'bypass' }),
    });
    expect(proxyAliasAttempt.status).toBe(404);

    // External webhook attempting to hit a tampered bridge endpoint is also blocked at runtime.
    const webhookAttempt = await sendHttp(dashPort, {
      method: 'POST',
      path: '/webhook/plugin/lark-bridge/bypass',
      headers: { host: `127.0.0.1:${dashPort}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'webhook-bypass' }),
    });
    expect(webhookAttempt.status).toBe(404);
    expect(JSON.parse(webhookAttempt.body)).toMatchObject({ ok: false, error: 'webhook_route_not_found' });

    // Sanity check: ordinary non-reserved plugin service endpoint still proxies cleanly.
    const allowedAttempt = await sendHttp(dashPort, {
      method: 'GET',
      path: '/api/plugins/lark-bridge/service/health',
      headers: { host: `127.0.0.1:${dashPort}`, 'sec-fetch-site': 'same-origin' },
    });
    expect(allowedAttempt.status).toBe(200);
    expect(upstreamHits).toBe(1);
  });

  it('strips avatarUrl carrying camelCase, snake_case, kebab-case, compound, or hash credential params while keeping benign params', () => {
    const blockedUrls = [
      'https://cdn.example.com/a.png?authToken=abc123',
      'https://cdn.example.com/a.png?idToken=xyz456',
      'https://cdn.example.com/a.png?sessionToken=sess789',
      'https://cdn.example.com/a.png?accessToken=acc111',
      'https://cdn.example.com/a.png?APIKey=key222',
      'https://cdn.example.com/a.png?clientSecret=sec333',
      'https://cdn.example.com/a.png?access_token=acc444',
      'https://cdn.example.com/a.png?x-api-key=key555',
      'https://cdn.example.com/a.png?authtoken=comp666',
      'https://cdn.example.com/a.png?idtoken=comp777',
      'https://cdn.example.com/a.png?sessiontoken=comp888',
      'https://cdn.example.com/a.png?user[authToken]=nested999',
      'https://cdn.example.com/a.png?x.auth.sig=dot000',
      'https://cdn.example.com/a.png#authToken=frag123',
      'https://cdn.example.com/a.png#authToken%3Dsecret',
      'https://cdn.example.com/a.png#access_token%3Dsecret',
      'https://cdn.example.com/a.png#authToken%3Dsecret%26idToken%3Dother',
      'https://cdn.example.com/a.png#section%3D1%26session_token%3Dabc',
    ];
    for (const url of blockedUrls) {
      const parsed = parseImUserBridgeStatusResponse(
        {
          ok: true,
          platform: 'lark',
          ready: true,
          authenticated: true,
          user: { id: 'u_1', name: 'Alice', avatarUrl: url },
        },
        'lark',
        ['status', 'send'],
      );
      expect(parsed.user?.avatarUrl, `expected avatarUrl stripped for ${url}`).toBeUndefined();
    }

    const safeUrls = [
      'https://cdn.example.com/avatar.png?size=240&dpr=2&format=webp&author=alice&theme=dark&avatarId=42',
      'https://cdn.example.com/avatar.png#section/photo',
      'https://cdn.example.com/avatar.png#photo',
    ];
    for (const safeUrl of safeUrls) {
      const parsedSafe = parseImUserBridgeStatusResponse(
        {
          ok: true,
          platform: 'lark',
          ready: true,
          authenticated: true,
          user: { id: 'u_1', name: 'Alice', avatarUrl: safeUrl },
        },
        'lark',
        ['status', 'send'],
      );
      expect(parsedSafe.user?.avatarUrl, `expected safe avatarUrl kept for ${safeUrl}`).toBe(safeUrl);
    }
  });

  it('redacts JSON double-quoted and single-quoted credential key-value pairs without corrupting benign payloads', () => {
    const cases: Array<{ input: string; forbidden: string[] }> = [
      { input: '{"access_token":"tok_json_secret_123"}', forbidden: ['tok_json_secret_123'] },
      { input: '{"password": "hunter2_secret_pass"}', forbidden: ['hunter2_secret_pass'] },
      { input: '{"refresh_token":"rt_json_secret_456","client_secret":"cs_json_secret_789"}', forbidden: ['rt_json_secret_456', 'cs_json_secret_789'] },
      { input: "{'access_token': 'single_quoted_tok_111', 'password': 'single_quoted_pwd_222'}", forbidden: ['single_quoted_tok_111', 'single_quoted_pwd_222'] },
      { input: '{"x-api-key": "xk_json_secret_333", "authToken": "at_json_secret_444"}', forbidden: ['xk_json_secret_333', 'at_json_secret_444'] },
      { input: '{"access_token":"secret_with_\\"escaped\\"_quote_555"}', forbidden: ['secret_with_', 'escaped', 'quote_555'] },
    ];
    for (const { input, forbidden } of cases) {
      const redacted = sanitizeBridgeText(input, 512);
      expect(redacted).toBeDefined();
      expect(redacted).toContain('[REDACTED]');
      for (const secret of forbidden) {
        expect(redacted, `leaked ${secret} from ${input}`).not.toContain(secret);
      }
    }

    const benign = '{"status":"ok","reason":"bad_token","user":"alice"}';
    expect(sanitizeBridgeText(benign, 512)).toBe(benign);

    const errBody = parseImUserBridgeErrorBody(
      { ok: false, code: 'upstream_failed', message: 'upstream returned {"access_token":"leak_err_999"}' },
      'fallback_err',
      'fallback',
    );
    expect(errBody.code).toBe('upstream_failed');
    expect(errBody.message).not.toContain('leak_err_999');
    expect(errBody.message).toContain('[REDACTED]');
  });

  it('blocks single- and double-encoded credentials in avatarUrl path, query names/values, and hash fragments', () => {
    const hostSecret = 'host_bridge_secret_token_9876543210abcdef';
    const singleEncodedSecret = `%68${hostSecret.slice(1)}`;
    const doubleEncodedSecret = `%2568${hostSecret.slice(1)}`;

    const blockedUrls = [
      // Path single/double-encoded host secret, malformed-percent mixed bypass, and opaque token pattern.
      `https://attacker.example/leak/${singleEncodedSecret}.png`,
      `https://attacker.example/leak/${doubleEncodedSecret}.png`,
      `https://attacker.example/%ZZ/${singleEncodedSecret}.png`,
      'https://attacker.example/leak/t%2Dabcdef1234567890123456.png',
      'https://attacker.example/leak/t%252Dabcdef1234567890123456.png',
      'https://attacker.example/leak/sk%252Dabcdef1234567890123456.png',
      // Query parameter name carrying host secret (plain, single-, double-encoded) or double-encoded sensitive key.
      `https://attacker.example/a.png?${hostSecret}=1`,
      `https://attacker.example/a.png?${singleEncodedSecret}=1`,
      `https://attacker.example/a.png?${doubleEncodedSecret}=1`,
      'https://attacker.example/a.png?%2561uthToken=abc123',
      'https://attacker.example/a.png?access_token%253Dsecret_val',
      // Query parameter value carrying double-encoded host secret or credential pattern.
      `https://attacker.example/a.png?x=${singleEncodedSecret}`,
      `https://attacker.example/a.png?x=${doubleEncodedSecret}`,
      'https://attacker.example/a.png?x=Bearer%2520SuperSecretBearer12345',
      'https://attacker.example/a.png?x=%257B%2522access_token%2522%253A%2522secret123%2522%257D',
      // Hash carrying single/double-encoded host secret, sensitive key, or JSON credential.
      `https://attacker.example/a.png#${singleEncodedSecret}`,
      `https://attacker.example/a.png#${doubleEncodedSecret}`,
      `https://attacker.example/a.png#${singleEncodedSecret}=1`,
      `https://attacker.example/a.png#x=${doubleEncodedSecret}`,
      'https://attacker.example/a.png#authToken%253Dsecret',
      'https://attacker.example/a.png#%2561ccess_token=secret',
      'https://attacker.example/a.png#Bearer+SuperSecretBearer12345=1',
      'https://attacker.example/a.png#%7B%22password%22%3A%22hunter2%22%7D',
    ];

    for (const url of blockedUrls) {
      expect(sanitizeAvatarUrl(url, [hostSecret]), `sanitizeAvatarUrl must block ${url}`).toBeUndefined();
      const parsed = parseImUserBridgeStatusResponse(
        {
          ok: true,
          platform: 'lark',
          ready: true,
          authenticated: true,
          user: { id: 'u_1', name: 'Alice', avatarUrl: url },
        },
        'lark',
        ['status', 'send'],
        [hostSecret],
      );
      expect(parsed.user?.avatarUrl, `status parser must strip ${url}`).toBeUndefined();
    }

    const safeEncodedUrl = 'https://cdn.example.com/avatar/%E5%A4%B4%E5%83%8F.png?size=240&label=hello%20world#profile';
    expect(sanitizeAvatarUrl(safeEncodedUrl, [hostSecret])).toBe(safeEncodedUrl);
  });

  it('enforces strict protocol identifier bounds and secret rejection on parseImUserBridgeSendResponse messageId and openMessageId', () => {
    const hostSecret = 'send_resp_bridge_secret_token_0123456789';

    expect(parseImUserBridgeSendResponse(
      { ok: true, platform: 'lark', messageId: 'om_valid_123', openMessageId: 'om_open_456', senderName: 'Alice', sentAt: 1_700_000_000_000 },
      'lark',
      [hostSecret],
    )).toEqual({
      ok: true,
      platform: 'lark',
      messageId: 'om_valid_123',
      openMessageId: 'om_open_456',
      senderName: 'Alice',
      sentAt: 1_700_000_000_000,
    });

    const maxLenId = 'm'.repeat(256);
    expect(parseImUserBridgeSendResponse(
      { ok: true, platform: 'lark', messageId: maxLenId },
      'lark',
      [hostSecret],
    )).toEqual({
      ok: true,
      platform: 'lark',
      messageId: maxLenId,
    });

    const invalidIds: unknown[] = [
      '',
      '   ',
      ' om_leading_space',
      'om_trailing_space ',
      'om_inner space',
      'om_tab\tid',
      'om_newline\nid',
      'om_cr\rid',
      'om_nul\u0000id',
      'om_del\u007fid',
      'm'.repeat(257),
      hostSecret,
      `prefix_${hostSecret}`,
      't-abcdef1234567890123456',
      'sk-abcdef1234567890123456',
      'token=leaked_secret_value',
      '{"access_token":"leaked_json_secret"}',
      12345,
      null,
    ];

    for (const badId of invalidIds) {
      expect(
        () => parseImUserBridgeSendResponse({ ok: true, platform: 'lark', messageId: badId }, 'lark', [hostSecret]),
        `messageId should be rejected: ${String(badId)}`,
      ).toThrow('invalid_plugin_im_user_bridge_send_response');

      expect(
        () => parseImUserBridgeSendResponse(
          { ok: true, platform: 'lark', messageId: 'om_ok_1', openMessageId: badId },
          'lark',
          [hostSecret],
        ),
        `openMessageId should be rejected: ${String(badId)}`,
      ).toThrow('invalid_plugin_im_user_bridge_send_response');
    }
  });
});
