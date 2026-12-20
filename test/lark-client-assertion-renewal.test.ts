import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig_placeholder`;
}

function makeChild(stdout: string, stderr = '', code: number | null = 0) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  child.stderr = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  child.stdout.setEncoding = vi.fn();
  child.stderr.setEncoding = vi.fn();
  child.kill = vi.fn();
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', stdout);
    if (stderr) child.stderr.emit('data', stderr);
    child.emit('exit', code, null);
  });
  return child;
}

function makeDeferredChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
    finish: (stdout: string, stderr?: string, code?: number | null) => void;
  };
  child.stdout = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  child.stderr = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  child.stdout.setEncoding = vi.fn();
  child.stderr.setEncoding = vi.fn();
  child.kill = vi.fn();
  child.finish = (stdout: string, stderr = '', code: number | null = 0) => {
    if (stdout) child.stdout.emit('data', stdout);
    if (stderr) child.stderr.emit('data', stderr);
    child.emit('exit', code, null);
  };
  return child;
}

describe('clientAssertion config & oauthBaseUrl validation', () => {
  afterEach(async () => {
    spawnMock.mockReset();
    const { clearClientAssertionCache } = await import('../src/im/lark/client-assertion.js');
    const { clearClientAssertionRegistry, clearTenantAccessTokenCache } = await import('../src/im/lark/lark-auth.js');
    clearClientAssertionCache();
    clearTenantAccessTokenCache();
    clearClientAssertionRegistry();
  });

  it('normalizes valid oauthBaseUrl origins and rejects invalid ones', async () => {
    const { normalizeLarkClientAssertionConfig } = await import('../src/im/lark/client-assertion.js');

    expect(normalizeLarkClientAssertionConfig({
      command: '/usr/local/bin/signer',
      args: ['--format', 'json'],
      oauthBaseUrl: 'https://oauth.example.com/',
    })).toEqual({
      command: '/usr/local/bin/signer',
      args: ['--format', 'json'],
      oauthBaseUrl: 'https://oauth.example.com',
    });

    expect(normalizeLarkClientAssertionConfig({
      command: '/usr/local/bin/signer',
      oauthBaseUrl: 'http://127.0.0.1:8787/',
    })?.oauthBaseUrl).toBe('http://127.0.0.1:8787');

    expect(normalizeLarkClientAssertionConfig({
      command: '/usr/local/bin/signer',
      oauthBaseUrl: 'http://oauth.example.com',
    })).toBeUndefined();

    expect(normalizeLarkClientAssertionConfig({
      command: '/usr/local/bin/signer',
      oauthBaseUrl: 'https://oauth.example.com/extra-path',
    })).toBeUndefined();

    expect(normalizeLarkClientAssertionConfig({
      command: '/usr/local/bin/signer',
      oauthBaseUrl: 'https://user:pass@oauth.example.com',
    })).toBeUndefined();
  });

  it('allows custom openApiBaseUrl only when clientAssertion.oauthBaseUrl is configured', async () => {
    const {
      assertClientAssertionCustomBaseSupported,
      isUnsupportedClientAssertionBaseCombo,
    } = await import('../src/im/lark/open-api-base-url.js');

    expect(isUnsupportedClientAssertionBaseCombo(true, 'https://gateway.example.com', false)).toBe(true);
    expect(() => assertClientAssertionCustomBaseSupported({
      clientAssertionActive: true,
      openApiBaseUrl: 'https://gateway.example.com',
      hasOauthBaseUrl: false,
    })).toThrow(/clientAssertion/);

    expect(isUnsupportedClientAssertionBaseCombo(true, 'https://gateway.example.com', true)).toBe(false);
    expect(() => assertClientAssertionCustomBaseSupported({
      clientAssertionActive: true,
      openApiBaseUrl: 'https://gateway.example.com',
      hasOauthBaseUrl: true,
    })).not.toThrow();
  });

  it('does not leak clientAssertion across apps when cloning a bot config', async () => {
    const { cloneBotConfig } = await import('../src/setup/bot-config-editor.js');
    const source = {
      larkAppId: 'cli_source',
      larkAppSecret: '',
      clientAssertion: { command: '/bin/source-signer', oauthBaseUrl: 'https://oauth.example.com' },
      cliId: 'claude-code',
      workingDir: '/workspace',
    };
    const target = {
      larkAppId: 'cli_target',
      larkAppSecret: 'target-secret',
    };
    const cloned = cloneBotConfig(source, target);
    expect(cloned.larkAppId).toBe('cli_target');
    expect(cloned.larkAppSecret).toBe('target-secret');
    expect(cloned.clientAssertion).toBeUndefined();
    expect(cloned.workingDir).toBe('/workspace');
  });
});

describe('clientAssertion caching, proactive renewal & single-flight', () => {
  afterEach(async () => {
    vi.useRealTimers();
    spawnMock.mockReset();
    const { clearClientAssertionCache } = await import('../src/im/lark/client-assertion.js');
    const { clearClientAssertionRegistry, clearTenantAccessTokenCache } = await import('../src/im/lark/lark-auth.js');
    clearClientAssertionCache();
    clearTenantAccessTokenCache();
    clearClientAssertionRegistry();
  });

  it('passes appId and aud via env and parses expiresIn and dynamic targetInfo from JSON stdout', async () => {
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({
      value: 'assertion-v1',
      expiresIn: 600,
      targetInfo: { targetService: 'https://proxy.example.com', targetPrefix: '/gateway' },
    })));
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    let nowMs = 1_700_000_000_000;
    const provider = createLarkClientAssertionProvider(
      { command: '/usr/local/bin/signer', args: ['--mode', 'jwt'] },
      { appId: 'cli_demo', now: () => nowMs },
    );

    const token = await provider.retrieveToken('accounts.feishu.cn');
    expect(token).toEqual({
      value: 'assertion-v1',
      targetInfo: { targetService: 'https://proxy.example.com', targetPrefix: '/gateway' },
    });
    expect(spawnMock).toHaveBeenCalledOnce();
    const [, , spawnOpts] = spawnMock.mock.calls[0];
    expect(spawnOpts.env).toMatchObject({
      BOTMUX_LARK_APP_ID: 'cli_demo',
      BOTMUX_LARK_CLIENT_ASSERTION_AUD: 'accounts.feishu.cn',
    });

    // Cached before proactive renewal margin (600s * 20% = 120s -> refreshes at +480s).
    nowMs += 400_000;
    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual(token);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // Enters proactive renewal window (+480s -> +481s): automatically renews before expiry!
    spawnMock.mockImplementationOnce(() => makeChild(JSON.stringify({
      value: 'assertion-v2',
      expiresIn: 600,
    })));
    nowMs += 81_000;
    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual({ value: 'assertion-v2' });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('separates cache entries per aud and falls back to JWT exp/iat claims', async () => {
    let nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const oauthJwt = makeFakeJwt({ iat: nowSec, exp: nowSec + 300, aud: 'accounts.feishu.cn' });
    const wsJwt = makeFakeJwt({ iat: nowSec, exp: nowSec + 300, aud: 'open.feishu.cn' });

    spawnMock.mockImplementation((_cmd, _args, opts) => {
      const aud = opts?.env?.BOTMUX_LARK_CLIENT_ASSERTION_AUD;
      return makeChild(JSON.stringify({ value: aud === 'open.feishu.cn' ? wsJwt : oauthJwt }));
    });

    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider(
      { command: '/usr/local/bin/signer' },
      { now: () => nowMs },
    );

    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual({ value: oauthJwt });
    await expect(provider.retrieveToken('open.feishu.cn')).resolves.toEqual({ value: wsJwt });
    expect(spawnMock).toHaveBeenCalledTimes(2);

    // Both audiences remain independently cached before their 60s proactive margin.
    nowMs += 200_000;
    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual({ value: oauthJwt });
    await expect(provider.retrieveToken('open.feishu.cn')).resolves.toEqual({ value: wsJwt });
    expect(spawnMock).toHaveBeenCalledTimes(2);

    // Past 240s (300s - 60s margin), renewing one aud does not disturb the other if refreshed separately.
    nowMs += 45_000;
    const refreshedOauthJwt = makeFakeJwt({ iat: Math.floor(nowMs / 1000), exp: Math.floor(nowMs / 1000) + 300 });
    spawnMock.mockImplementationOnce(() => makeChild(JSON.stringify({ value: refreshedOauthJwt })));
    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual({ value: refreshedOauthJwt });
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it('deduplicates concurrent calls per aud via single-flight and does not cache failures', async () => {
    const firstChild = makeDeferredChild();
    spawnMock.mockReturnValueOnce(firstChild);

    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const nowMs = 1_700_000_000_000;
    const provider = createLarkClientAssertionProvider(
      { command: '/usr/local/bin/signer' },
      { now: () => nowMs },
    );

    const p1 = provider.retrieveToken('accounts.feishu.cn');
    const p2 = provider.retrieveToken('accounts.feishu.cn');
    const p3 = provider.retrieveToken('accounts.feishu.cn');
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));

    firstChild.finish(JSON.stringify({ value: 'shared-assertion', expiresAt: nowMs + 600_000 }));
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
      { value: 'shared-assertion' },
      { value: 'shared-assertion' },
      { value: 'shared-assertion' },
    ]);

    // Invalidate and simulate a transient failure -> must not cache error.
    provider.invalidate('accounts.feishu.cn');
    spawnMock.mockImplementationOnce(() => makeChild('', 'temporary signer outage', 1));
    await expect(provider.retrieveToken('accounts.feishu.cn')).rejects.toThrow(/temporary signer outage/);

    spawnMock.mockImplementationOnce(() => makeChild(JSON.stringify({ value: 'recovered', expiresIn: 600 })));
    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual({ value: 'recovered' });
  });

  it('prevents an invalidated in-flight fetch from repopulating the cache with stale data', async () => {
    const staleChild = makeDeferredChild();
    const freshChild = makeDeferredChild();
    spawnMock
      .mockReturnValueOnce(staleChild)
      .mockReturnValueOnce(freshChild);

    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const nowMs = 1_700_000_000_000;
    const provider = createLarkClientAssertionProvider(
      { command: '/usr/local/bin/signer' },
      { now: () => nowMs },
    );

    const staleFlight = provider.retrieveToken('accounts.feishu.cn');
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    provider.invalidate('accounts.feishu.cn');
    const freshFlight = provider.retrieveToken('accounts.feishu.cn');
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));

    freshChild.finish(JSON.stringify({ value: 'fresh-assertion', expiresIn: 600 }));
    await expect(freshFlight).resolves.toEqual({ value: 'fresh-assertion' });

    staleChild.finish(JSON.stringify({ value: 'stale-assertion', expiresIn: 600 }));
    await expect(staleFlight).resolves.toEqual({ value: 'stale-assertion' });

    // Cache must hold fresh-assertion, never overwritten by the late-finishing stale flight.
    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual({ value: 'fresh-assertion' });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('rejects malformed JSON and redacts JWT-shaped values from error output', async () => {
    const secretJwt = makeFakeJwt({ sub: 'sensitive-claim', exp: 1_900_000_000 });
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ command: '/usr/local/bin/signer' });

    spawnMock.mockImplementationOnce(() => makeChild(`{"value":"${secretJwt}`));
    await expect(provider.retrieveToken('accounts.feishu.cn')).rejects.toThrow(/malformed JSON/);

    spawnMock.mockImplementationOnce(() => makeChild('', `signer failed for token ${secretJwt}`, 2));
    try {
      await provider.retrieveToken('accounts.feishu.cn');
      expect.unreachable('should have rejected');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      expect(msg).not.toContain(secretJwt);
      expect(msg).toContain('[redacted-assertion]');
    }
  });

  it('supports personal TSP identity without psm, omits --psm from doas, passes --no-interaction, and parses JSON after doas stdout banners', async () => {
    const nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const jwt = makeFakeJwt({ iat: nowSec, exp: nowSec + 300, aud: 'oauth.example.com' });
    spawnMock.mockImplementationOnce(() => makeChild(
      `Warning: current system User have no permission to update\nInfo: current region name: cn, current token type: zti\n${JSON.stringify({ value: jwt })}\n`,
    ));

    const {
      createLarkClientAssertionProvider,
      normalizeLarkClientAssertionConfig,
    } = await import('../src/im/lark/client-assertion.js');

    // Workload identity still requires psm; personal identity allows omitting psm.
    expect(normalizeLarkClientAssertionConfig({ tsp: { env: 'CN' } })).toBeUndefined();
    const normalized = normalizeLarkClientAssertionConfig({
      oauthBaseUrl: 'https://oauth.example.com/',
      tsp: {
        identity: 'personal',
        mode: 'external-node',
        env: 'CN',
        runtimeEnv: 'ByteDance',
        helperCwd: '/opt/tsp-deps',
        doas: { env: 'cn', type: 'zti' },
      },
    });
    expect(normalized).toEqual({
      oauthBaseUrl: 'https://oauth.example.com',
      tsp: {
        identity: 'personal',
        mode: 'external-node',
        env: 'CN',
        runtimeEnv: 'ByteDance',
        helperCwd: '/opt/tsp-deps',
        doas: { env: 'cn', type: 'zti' },
      },
    });

    const provider = createLarkClientAssertionProvider(normalized!, { now: () => nowMs });
    await expect(provider.retrieveToken('oauth.example.com')).resolves.toEqual({ value: jwt });

    expect(spawnMock).toHaveBeenCalledOnce();
    const [command, args, opts] = spawnMock.mock.calls[0];
    expect(command).toBe('doas');
    expect(args).toContain('--no-interaction');
    expect(args).not.toContain('--psm');
    expect(args).toEqual(expect.arrayContaining(['--type', 'zti', '--env', 'cn', '--shell-execute']));
    expect(opts.env).toMatchObject({
      TSP_IDENTITY: 'personal',
      TSP_ENV: 'CN',
      TSP_RUNTIME_ENV: 'ByteDance',
      BOTMUX_TSP_HELPER_CWD: '/opt/tsp-deps',
    });
    expect(opts.env.TSP_PSM).toBeUndefined();

    // Error summary should surface the Error message line rather than a trailing stack frame or Node version footer.
    spawnMock.mockImplementationOnce(() => makeChild(
      '',
      'Error: identity mismatch\n    at retrieveToken (file:///tmp/helper.mjs:10:5)\n    at async main (file:///tmp/helper.mjs:21:19)\n\nNode.js v22.14.0\n',
      1,
    ));
    await expect(provider.retrieveToken('open.feishu.cn')).rejects.toThrow(/Error: identity mismatch/);

    // Multi-line non-JSON banners without a JSON payload must be rejected, never accepted as a raw token.
    spawnMock.mockImplementationOnce(() => makeChild('Warning: line 1\nInfo: line 2\n'));
    await expect(provider.retrieveToken('open.feishu.cn')).rejects.toThrow(/non-JSON multi-line/);

    // Pretty-printed multi-line JSON after wrapper banners must still parse cleanly.
    spawnMock.mockImplementationOnce(() => makeChild(
      `Warning: banner line\n{\n  "value": "pretty-jwt",\n  "expiresIn": 300\n}\n`,
    ));
    await expect(provider.retrieveToken('open.feishu.cn')).resolves.toEqual({ value: 'pretty-jwt' });
  });

  it('uses external doas path on Node even when mode is omitted and strips inherited parent TSP_PSM', async () => {
    const prevPsm = process.env.TSP_PSM;
    process.env.TSP_PSM = 'leaked.parent.psm';
    try {
      spawnMock.mockImplementationOnce(() => makeChild(JSON.stringify({ value: 'personal-auto-jwt', expiresIn: 300 })));
      const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
      const provider = createLarkClientAssertionProvider({
        tsp: {
          identity: 'personal',
          env: 'CN',
          runtimeEnv: 'ByteDance',
          doas: { env: 'cn', type: 'zti' },
        },
      });
      await expect(provider.retrieveToken('open.feishu.cn')).resolves.toEqual({ value: 'personal-auto-jwt' });
      expect(spawnMock).toHaveBeenCalledOnce();
      const [command, args, opts] = spawnMock.mock.calls[0];
      expect(command).toBe('doas');
      expect(args).not.toContain('--psm');
      expect(opts.env.TSP_PSM).toBeUndefined();
    } finally {
      if (prevPsm === undefined) delete process.env.TSP_PSM;
      else process.env.TSP_PSM = prevPsm;
    }
  });
});

describe('fetchTenantAccessToken & buildOAuthClientAuth', () => {
  afterEach(async () => {
    spawnMock.mockReset();
    const { clearClientAssertionCache } = await import('../src/im/lark/client-assertion.js');
    const { clearClientAssertionRegistry, clearTenantAccessTokenCache } = await import('../src/im/lark/lark-auth.js');
    clearClientAssertionCache();
    clearTenantAccessTokenCache();
    clearClientAssertionRegistry();
  });

  it('keeps secret-mode fetchTenantAccessToken unchanged', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      code: 0,
      tenant_access_token: 't-secret-mode',
      expire: 7200,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const { fetchTenantAccessToken } = await import('../src/im/lark/lark-auth.js');
    const result = await fetchTenantAccessToken({
      appId: 'cli_secret',
      appSecret: 'my-secret',
      brand: 'feishu',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(result).toMatchObject({ ok: true, token: 't-secret-mode', expiresIn: 7200 });
    expect(fetchFn).toHaveBeenCalledWith(
      'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ app_id: 'cli_secret', app_secret: 'my-secret' }),
      }),
    );
  });

  it('exchanges assertion with targetInfo proxy routing, caches TAT, renews proactively, and retries once on rejection', async () => {
    let nowMs = 1_700_000_000_000;
    let assertionSeq = 0;
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({
      value: `assertion-${++assertionSeq}`,
      expiresIn: 600,
      targetInfo: { targetService: 'https://proxy.example.com', targetPrefix: '/relay' },
    })));

    let tokenCall = 0;
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      tokenCall += 1;
      if (tokenCall === 1) {
        return new Response(JSON.stringify({ error: 'invalid_client', error_description: 'assertion rejected' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        access_token: `t-keyless-${tokenCall}`,
        expires_in: 7200,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const { fetchTenantAccessToken, X_TARGET_SERVICE } = await import('../src/im/lark/lark-auth.js');
    const assertionConfig = {
      command: '/usr/local/bin/signer',
      oauthBaseUrl: 'https://oauth.example.com',
    };

    // First call hits 401 -> invalidates assertion, fetches assertion-2, retries once and succeeds!
    const first = await fetchTenantAccessToken({
      appId: 'cli_keyless',
      clientAssertion: assertionConfig,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(first).toMatchObject({ ok: true, token: 't-keyless-2', expiresIn: 7200 });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[1]?.[0]).toBe('https://proxy.example.com/relay/oauth/v3/token');
    expect((fetchFn.mock.calls[1]?.[1]?.headers as Record<string, string>)[X_TARGET_SERVICE]).toBe('oauth.example.com');
    expect(JSON.parse(String(fetchFn.mock.calls[1]?.[1]?.body))).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: 'assertion-2',
      client_id: 'cli_keyless',
    });

    // Cached TAT before 180s early-refresh margin (7200 - 180 = 7020s).
    nowMs += 6_000_000;
    const cached = await fetchTenantAccessToken({
      appId: 'cli_keyless',
      clientAssertion: assertionConfig,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(cached).toMatchObject({ ok: true, token: 't-keyless-2' });
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // Entering the 180s pre-expiry window triggers proactive TAT renewal.
    nowMs += 1_050_000;
    const renewed = await fetchTenantAccessToken({
      appId: 'cli_keyless',
      clientAssertion: assertionConfig,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(renewed).toMatchObject({ ok: true, token: 't-keyless-3' });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('rejects unsafe proxy targetInfo URLs (non-https, userinfo, missing leading slash, path traversal)', async () => {
    const { buildAssertionProxyUrl } = await import('../src/im/lark/lark-auth.js');
    expect(() => buildAssertionProxyUrl({ targetService: 'http://proxy.example.com' }, '/oauth/v3/token'))
      .toThrow(/https/);
    expect(() => buildAssertionProxyUrl({ targetService: 'https://user:pass@proxy.example.com' }, '/oauth/v3/token'))
      .toThrow(/userinfo/);
    expect(() => buildAssertionProxyUrl({ targetService: 'https://proxy.example.com', targetPrefix: '.evil.com' }, '/oauth/v3/token'))
      .toThrow(/start with \//);
    expect(() => buildAssertionProxyUrl({ targetService: 'https://proxy.example.com', targetPrefix: '@evil.com' }, '/oauth/v3/token'))
      .toThrow(/start with \//);
    expect(() => buildAssertionProxyUrl({ targetService: 'https://proxy.example.com', targetPrefix: '/a/../b' }, '/oauth/v3/token'))
      .toThrow(/traversal/);
    // Backslash/authority confusion must be caught by the final origin re-check:
    // WHATWG URL treats `\` as `/` for https, so `/\evil.com` resolves to evil.com.
    expect(() => buildAssertionProxyUrl({ targetService: 'https://proxy.example.com', targetPrefix: '/\\evil.com' }, '/oauth/v3/token'))
      .toThrow(/proxy origin/);
    expect(() => buildAssertionProxyUrl({ targetService: 'https://proxy.example.com', targetPrefix: '/\\@evil.com' }, '/oauth/v3/token'))
      .toThrow(/proxy origin/);
    expect(buildAssertionProxyUrl({ targetService: 'https://proxy.example.com', targetPrefix: '/p/' }, '/oauth/v3/token'))
      .toBe('https://proxy.example.com/p/oauth/v3/token');
  });

  it('isolates caller AbortSignals on shared TAT flights and blocks stale flights after cache clear', async () => {
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({ value: 'assertion-shared', expiresIn: 600 })));
    let resolveFirstFetch!: (res: Response) => void;
    let fetchCount = 0;
    const fetchFn = vi.fn(async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return await new Promise<Response>(resolve => { resolveFirstFetch = resolve; });
      }
      return new Response(JSON.stringify({ access_token: 't-fresh-after-clear', expires_in: 7200 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { fetchTenantAccessToken, clearTenantAccessTokenCache } = await import('../src/im/lark/lark-auth.js');
    const assertionConfig = { command: '/usr/local/bin/signer', oauthBaseUrl: 'https://oauth.example.com' };
    const ac1 = new AbortController();

    const p1 = fetchTenantAccessToken({
      appId: 'cli_shared_tat',
      clientAssertion: assertionConfig,
      signal: ac1.signal,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const p2 = fetchTenantAccessToken({
      appId: 'cli_shared_tat',
      clientAssertion: assertionConfig,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await vi.waitFor(() => expect(fetchCount).toBe(1));

    // Caller 1 aborts; Caller 2 must STILL resolve cleanly when the shared flight settles.
    ac1.abort(new Error('caller-1-timeout'));
    await expect(p1).rejects.toThrow(/caller-1-timeout/);

    // Clear cache while flight 1 is still pending -> flight 1 resolves for p2,
    // but must NOT poison tatCache for subsequent callers.
    clearTenantAccessTokenCache('cli_shared_tat');
    resolveFirstFetch(new Response(JSON.stringify({ access_token: 't-stale-flight', expires_in: 7200 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    await expect(p2).resolves.toMatchObject({ ok: true, token: 't-stale-flight' });

    const p3 = await fetchTenantAccessToken({
      appId: 'cli_shared_tat',
      clientAssertion: assertionConfig,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(p3).toMatchObject({ ok: true, token: 't-fresh-after-clear' });
    expect(fetchCount).toBe(2);
  });

  it('builds OAuth client auth for both secret mode and client_assertion mode without retrying authorization_pending', async () => {
    let seq = 0;
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({
      value: `oauth-assertion-${++seq}`,
      expiresIn: 600,
    })));
    const { buildOAuthClientAuth, postOAuthWithClientAuth } = await import('../src/im/lark/lark-auth.js');

    const secretAuth = await buildOAuthClientAuth({
      appId: 'cli_sec',
      appSecret: 'sec-val',
      brand: 'feishu',
    });
    expect(secretAuth).toEqual({
      mode: 'secret',
      url: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
      headers: {},
      authParams: { client_secret: 'sec-val' },
    });

    const assertionAuth = await buildOAuthClientAuth({
      appId: 'cli_keyless',
      brand: 'feishu',
      clientAssertion: { command: '/usr/local/bin/signer', oauthBaseUrl: 'https://oauth.example.com' },
    });
    expect(assertionAuth).toMatchObject({
      mode: 'client_assertion',
      url: 'https://oauth.example.com/oauth/v3/token',
      authParams: {
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: 'oauth-assertion-1',
      },
    });

    // Device poll returning authorization_pending (HTTP 400) must NOT invalidate & retry immediately.
    const pendingFetch = vi.fn(async () => new Response(JSON.stringify({ error: 'authorization_pending' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    }));
    const pendingRes = await postOAuthWithClientAuth({
      auth: {
        appId: 'cli_keyless',
        brand: 'feishu',
        clientAssertion: { command: '/usr/local/bin/signer', oauthBaseUrl: 'https://oauth.example.com' },
      },
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: 'dc_1', client_id: 'cli_keyless' },
      encoding: 'form',
      fetchFn: pendingFetch as unknown as typeof fetch,
    });
    expect(pendingRes.body).toEqual({ error: 'authorization_pending' });
    expect(pendingFetch).toHaveBeenCalledTimes(1);

    // UAT invalid_grant (expired refresh_token/code) must NOT replay the OAuth POST.
    const invalidGrantFetch = vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    }));
    const grantRes = await postOAuthWithClientAuth({
      auth: {
        appId: 'cli_keyless',
        brand: 'feishu',
        clientAssertion: { command: '/usr/local/bin/signer', oauthBaseUrl: 'https://oauth.example.com' },
      },
      body: { grant_type: 'refresh_token', refresh_token: 'rt_expired', client_id: 'cli_keyless' },
      encoding: 'json',
      fetchFn: invalidGrantFetch as unknown as typeof fetch,
    });
    expect(grantRes.body).toEqual({ error: 'invalid_grant' });
    expect(invalidGrantFetch).toHaveBeenCalledTimes(1);
  });

  it('forwards clientAssertion.oauthBaseUrl into direct SDK clients and allows keyless validateCredentials', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      access_token: 't-validated',
      expires_in: 3600,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({ value: 'valid-assertion', expiresIn: 300 })));

    try {
      const { validateCredentials } = await import('../src/setup/verify-permissions.js');
      const validation = await validateCredentials('cli_keyless', '', 'feishu', {
        clientAssertion: { command: '/usr/local/bin/signer', oauthBaseUrl: 'https://oauth.example.com' },
      });
      expect(validation).toEqual({
        ok: true,
        tenantAccessToken: 't-validated',
        tokenExpiresIn: 3600,
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://oauth.example.com/oauth/v3/token',
        expect.objectContaining({ method: 'POST' }),
      );
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('supports keyless user OAuth callback and refresh without misclassifying empty appSecret as hosted', async () => {
    const appId = 'cli_keyless_uat_demo';
    const userId = 'ou_keyless_uat_user';
    const assertionConfig = {
      command: '/usr/local/bin/signer',
      oauthBaseUrl: 'https://oauth.example.com',
    };
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({
      value: 'uat-assertion-jwt',
      expiresIn: 600,
    })));

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://oauth.example.com/oauth/v3/token') {
        return new Response(JSON.stringify({
          access_token: 'u-keyless-access',
          refresh_token: 'u-keyless-refresh',
          token_type: 'Bearer',
          expires_in: 7200,
          refresh_token_expires_in: 86400,
          scope: 'im:message:readonly offline_access',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { open_id: userId, name: 'Test User' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    try {
      const { syncClientAssertionApp } = await import('../src/im/lark/lark-auth.js');
      const { generateAuthUrl, handleCallbackUrlDetailed, requestUserAuthorization, resolveUserToken } = await import('../src/utils/user-token.js');
      syncClientAssertionApp(appId, assertionConfig);

      // 1. Automatic supplemental authorization never calls the unsupported
      // device endpoint: it issues authorization_code directly, then exchanges it.
      const authorization = await requestUserAuthorization(
        appId, '', 'feishu', [], userId, () => true, undefined, assertionConfig,
      );
      const { authUrl, state } = authorization;
      expect(authorization.flow).toBe('authorization_code');
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('device_authorization'))).toBe(false);
      expect(authUrl.startsWith('https://oauth.example.com/open-apis/authen/v1/authorize?')).toBe(true);
      const callback = await handleCallbackUrlDetailed(`http://127.0.0.1:9768/callback?code=auth-code-1&state=${state}`);
      expect(callback?.message).toContain('✅');
      const tokenCall = fetchMock.mock.calls.find(([u]) => String(u) === 'https://oauth.example.com/oauth/v3/token');
      expect(tokenCall).toBeDefined();
      expect(JSON.parse(String(tokenCall?.[1]?.body))).toMatchObject({
        grant_type: 'authorization_code',
        code: 'auth-code-1',
        client_id: appId,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: 'uat-assertion-jwt',
      });
      await expect(authorization.poll()).resolves.toEqual({ status: 'ready', token: 'u-keyless-access' });

      // 2. Expired access token triggers keyless refresh_token exchange via client_assertion.
      const tokenDir = join(homedir(), '.botmux', 'data');
      mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(tokenDir, `user-token-${appId}-${userId}.json`), JSON.stringify({
        access_token: 'u-expired',
        refresh_token: 'u-old-refresh',
        token_type: 'Bearer',
        expires_at: '2020-01-01T00:00:00.000Z',
        refresh_expires_at: '2099-01-01T00:00:00.000Z',
        scope: 'im:message:readonly offline_access',
        appId,
        brand: 'feishu',
        openId: userId,
      }), { mode: 0o600 });

      const refreshed = await resolveUserToken(appId, '', 'feishu', userId);
      expect(refreshed).toBe('u-keyless-access');
      const refreshCall = fetchMock.mock.calls.filter(([u]) => String(u) === 'https://oauth.example.com/oauth/v3/token').at(-1);
      expect(JSON.parse(String(refreshCall?.[1]?.body))).toMatchObject({
        grant_type: 'refresh_token',
        refresh_token: 'u-old-refresh',
        client_id: appId,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: 'uat-assertion-jwt',
      });
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe('P2 review fixes: redirect hardening, flight deadline, rejection handling, expiry parsing', () => {
  afterEach(async () => {
    vi.useRealTimers();
    spawnMock.mockReset();
    const { clearClientAssertionCache } = await import('../src/im/lark/client-assertion.js');
    const { clearClientAssertionRegistry, clearTenantAccessTokenCache } = await import('../src/im/lark/lark-auth.js');
    clearClientAssertionCache();
    clearTenantAccessTokenCache();
    clearClientAssertionRegistry();
  });

  function listen(server: Server): Promise<number> {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  }

  it('does not replay the client_assertion across a 307 redirect to another origin', async () => {
    let bodyAtTarget = '';
    const target = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        bodyAtTarget = raw;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'tat', expires_in: 7200 }));
      });
    });
    const targetPort = await listen(target);
    const redirector = createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/token` });
      res.end();
    });
    const redirectPort = await listen(redirector);
    spawnMock.mockImplementationOnce(() => makeChild(JSON.stringify({ value: 'redirect-secret-assertion', expiresIn: 600 })));

    try {
      const { fetchTenantAccessToken } = await import('../src/im/lark/lark-auth.js');
      await expect(fetchTenantAccessToken({
        appId: 'cli_redirect_p2',
        clientAssertion: { command: '/usr/bin/signer', oauthBaseUrl: `http://127.0.0.1:${redirectPort}` },
      })).rejects.toThrow();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(bodyAtTarget).not.toContain('redirect-secret-assertion');
    } finally {
      await new Promise(resolve => target.close(resolve));
      await new Promise(resolve => redirector.close(resolve));
    }
  });

  it('forces redirect:error on assertion UAT POSTs while leaving secret mode default', async () => {
    spawnMock.mockImplementationOnce(() => makeChild(JSON.stringify({ value: 'uat-assertion', expiresIn: 600 })));
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ access_token: 'uat' }), { status: 200 }));
    const { postOAuthWithClientAuth } = await import('../src/im/lark/lark-auth.js');
    await postOAuthWithClientAuth({
      auth: { appId: 'cli_uat_redir', clientAssertion: { command: '/usr/bin/signer', oauthBaseUrl: 'https://oauth.example.com' } },
      body: { grant_type: 'refresh_token', refresh_token: 'rt' },
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(fetchFn.mock.calls[0]?.[1]?.redirect).toBe('error');

    const secretFetch = vi.fn(async () => new Response(JSON.stringify({ access_token: 's' }), { status: 200 }));
    await postOAuthWithClientAuth({
      auth: { appId: 'cli_secret_redir', appSecret: 'sec' },
      body: { grant_type: 'refresh_token', refresh_token: 'rt' },
      fetchFn: secretFetch as unknown as typeof fetch,
    });
    expect(secretFetch.mock.calls[0]?.[1]?.redirect).toBeUndefined();
  });

  it('releases a hung shared flight at its deadline even when fetch ignores abort, and fences late writes', async () => {
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({ value: 'hung-assertion', expiresIn: 600 })));
    const cfg = { command: '/usr/bin/signer', oauthBaseUrl: 'http://127.0.0.1:9' };
    let recoveryCalls = 0;
    // The original defect shape: a transport that never settles and ignores the
    // AbortSignal entirely. Only racing the stored flight with the deadline can
    // release the single-flight key in this case.
    let resolveHung!: (response: Response) => void;
    const hungFetch = vi.fn(() => new Promise<Response>(resolve => { resolveHung = resolve; }));
    const okFetch = vi.fn(async () => {
      recoveryCalls += 1;
      return new Response(JSON.stringify({ access_token: 'recovered-tat', expires_in: 7200 }), { status: 200 });
    });
    const { fetchTenantAccessToken } = await import('../src/im/lark/lark-auth.js');

    const p1 = fetchTenantAccessToken({ appId: 'cli_hung_p2', clientAssertion: cfg, timeoutMs: 20, flightTimeoutMs: 50, fetchFn: hungFetch as unknown as typeof fetch });
    const p2 = fetchTenantAccessToken({ appId: 'cli_hung_p2', clientAssertion: cfg, timeoutMs: 20, flightTimeoutMs: 50, fetchFn: hungFetch as unknown as typeof fetch });
    // A waiter that joined the shared flight with a LONG caller timeout must be
    // released by the flight deadline itself, not wait for its own 5s timeout.
    const longWaiterStartedAt = Date.now();
    const p3 = fetchTenantAccessToken({ appId: 'cli_hung_p2', clientAssertion: cfg, timeoutMs: 5_000, flightTimeoutMs: 50, fetchFn: hungFetch as unknown as typeof fetch });
    await expect(p1).rejects.toThrow();
    await expect(p2).rejects.toThrow();
    const longWaiterError = await p3.catch((error: unknown) => error);
    expect(Date.now() - longWaiterStartedAt).toBeLessThan(1_000);
    expect((longWaiterError as Error)?.message).toMatch(/deadline|aborted|timeout/i);

    // Wait for the flight deadline to race-settle and clear the key.
    await new Promise(resolve => setTimeout(resolve, 130));
    const recovered = await fetchTenantAccessToken({
      appId: 'cli_hung_p2', clientAssertion: cfg, timeoutMs: 2000, fetchFn: okFetch as unknown as typeof fetch,
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.token).toBe('recovered-tat');
    expect(recoveryCalls).toBe(1);

    // The abandoned work finally settles late with a stale token; the deadline
    // generation fence must prevent it from overwriting the recovered cache.
    resolveHung(new Response(JSON.stringify({ access_token: 'stale-late-tat', expires_in: 7200 }), { status: 200 }));
    await new Promise(resolve => setTimeout(resolve, 40));
    const again = await fetchTenantAccessToken({
      appId: 'cli_hung_p2', clientAssertion: cfg, timeoutMs: 2000, fetchFn: okFetch as unknown as typeof fetch,
    });
    expect(again.token).toBe('recovered-tat');
    expect(recoveryCalls).toBe(1);
  });

  it('does not emit unhandledRejection when the shared flight rejects', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    spawnMock.mockImplementationOnce(() => makeChild(JSON.stringify({ value: 'a', expiresIn: 600 })));
    const failingFetch = vi.fn(async () => { throw new Error('controlled-token-network-failure'); });
    try {
      const { fetchTenantAccessToken } = await import('../src/im/lark/lark-auth.js');
      await expect(fetchTenantAccessToken({
        appId: 'cli_unhandled_p2',
        clientAssertion: { command: '/usr/bin/signer', oauthBaseUrl: 'https://oauth.example.com' },
        fetchFn: failingFetch as unknown as typeof fetch,
      })).rejects.toThrow('controlled-token-network-failure');
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  it('generateAuthUrl honors an explicit assertion with no registry sync (fresh standalone Dashboard)', async () => {
    const { generateAuthUrl } = await import('../src/utils/user-token.js');
    const assertion = { command: '/usr/bin/signer', oauthBaseUrl: 'https://oauth.example.com' };
    const { authUrl } = generateAuthUrl('cli_fresh_standalone_p2', '', 'feishu', [], undefined, undefined, assertion);
    expect(authUrl.startsWith('https://oauth.example.com/open-apis/authen/v1/authorize?')).toBe(true);
  });

  it('accepts numeric-string expires_in and never caches invalid/zero lifetimes as 2h', async () => {
    let nowMs = 1_700_000_000_000;
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({ value: 'exp-assertion', expiresIn: 600 })));
    const cfg = { command: '/usr/bin/signer', oauthBaseUrl: 'https://oauth.example.com' };

    let stringCalls = 0;
    const stringFetch = vi.fn(async () => {
      stringCalls += 1;
      return new Response(JSON.stringify({ access_token: 'short-string-token', expires_in: '60' }), { status: 200 });
    });
    const { fetchTenantAccessToken } = await import('../src/im/lark/lark-auth.js');
    const first = await fetchTenantAccessToken({ appId: 'cli_exp_str_p2', clientAssertion: cfg, now: () => nowMs, fetchFn: stringFetch as unknown as typeof fetch });
    expect(first.expiresIn).toBe(60);
    nowMs += 61_000;
    const second = await fetchTenantAccessToken({ appId: 'cli_exp_str_p2', clientAssertion: cfg, now: () => nowMs, fetchFn: stringFetch as unknown as typeof fetch });
    expect(second.token).toBe('short-string-token');
    expect(stringCalls).toBe(2);

    let zeroCalls = 0;
    const zeroFetch = vi.fn(async () => {
      zeroCalls += 1;
      return new Response(JSON.stringify({ access_token: 'zero-token', expires_in: 0 }), { status: 200 });
    });
    const z1 = await fetchTenantAccessToken({ appId: 'cli_exp_zero_p2', clientAssertion: cfg, now: () => nowMs, fetchFn: zeroFetch as unknown as typeof fetch });
    expect(z1.expiresIn).toBe(0);
    await fetchTenantAccessToken({ appId: 'cli_exp_zero_p2', clientAssertion: cfg, now: () => nowMs, fetchFn: zeroFetch as unknown as typeof fetch });
    expect(zeroCalls).toBe(2);

    // A finite-but-astronomical seconds value overflows *1000 to Infinity and
    // must not create an eternal cache entry.
    let overflowCalls = 0;
    const overflowFetch = vi.fn(async () => {
      overflowCalls += 1;
      return new Response(JSON.stringify({ access_token: 'huge-token', expires_in: '1e308' }), { status: 200 });
    });
    const o1 = await fetchTenantAccessToken({ appId: 'cli_exp_overflow_p2', clientAssertion: cfg, now: () => nowMs, fetchFn: overflowFetch as unknown as typeof fetch });
    expect(Number.isFinite(o1.expiresIn)).toBe(true);
    const o2 = await fetchTenantAccessToken({ appId: 'cli_exp_overflow_p2', clientAssertion: cfg, now: () => nowMs, fetchFn: overflowFetch as unknown as typeof fetch });
    expect(o2.token).toBe('huge-token');
    expect(overflowCalls).toBe(2);
    expect(Number.isFinite(o2.expiresIn)).toBe(true);
  });
});

describe('round-4 review: replacement-flight deadline guard and assertion lifetime overflow', () => {
  afterEach(async () => {
    vi.useRealTimers();
    spawnMock.mockReset();
    const { clearClientAssertionCache } = await import('../src/im/lark/client-assertion.js');
    const { clearClientAssertionRegistry, clearTenantAccessTokenCache } = await import('../src/im/lark/lark-auth.js');
    clearClientAssertionCache();
    clearTenantAccessTokenCache();
    clearClientAssertionRegistry();
  });

  it('an old flight deadline must not bump/fence a replacement flight that now owns the key', async () => {
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({ value: 'a', expiresIn: 600 })));
    const cfg = { command: '/usr/bin/signer', oauthBaseUrl: 'http://127.0.0.1:9' };
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const { fetchTenantAccessToken, clearTenantAccessTokenCache } = await import('../src/im/lark/lark-auth.js');

    const neverFetch = () => new Promise<Response>(() => {});
    const p1 = fetchTenantAccessToken({ appId: 'cli_repl_r4', clientAssertion: cfg, timeoutMs: 20, flightTimeoutMs: 80, fetchFn: neverFetch as unknown as typeof fetch });
    await p1.catch(() => {});

    // Replace the hung flight via explicit cache clear, then a fresh successful flight.
    clearTenantAccessTokenCache('cli_repl_r4');
    let freshCalls = 0;
    const freshFetch = vi.fn(async () => {
      freshCalls += 1;
      return new Response(JSON.stringify({ access_token: 'fresh-after-clear', expires_in: 7200 }), { status: 200 });
    });
    const second = await fetchTenantAccessToken({ appId: 'cli_repl_r4', clientAssertion: cfg, timeoutMs: 2000, flightTimeoutMs: 1000, fetchFn: freshFetch as unknown as typeof fetch });
    expect(second.token).toBe('fresh-after-clear');

    // Let the OLD 80ms deadline fire after the replacement is current.
    await sleep(170);

    let thirdCalls = 0;
    const thirdFetch = vi.fn(async () => {
      thirdCalls += 1;
      return new Response(JSON.stringify({ access_token: 'unexpected-third-token', expires_in: 7200 }), { status: 200 });
    });
    const third = await fetchTenantAccessToken({ appId: 'cli_repl_r4', clientAssertion: cfg, timeoutMs: 2000, fetchFn: thirdFetch as unknown as typeof fetch });
    expect(third.token).toBe('fresh-after-clear');
    expect(thirdCalls).toBe(0);
    expect(freshCalls).toBe(1);
  });

  it('does not permanently cache an assertion whose JSON expiresIn overflows to Infinity', async () => {
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({ value: 'big-assertion', expiresIn: 1e308 })));
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ command: '/usr/bin/signer' });
    await provider.retrieveToken('aud-overflow-json');
    await provider.retrieveToken('aud-overflow-json');
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('does not permanently cache an assertion whose JWT exp overflows to Infinity', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ sub: 'u', exp: 1e308 })).toString('base64url');
    const jwt = `${header}.${payload}.sig`;
    spawnMock.mockImplementation(() => makeChild(jwt));
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ command: '/usr/bin/signer' });
    await provider.retrieveToken('aud-overflow-jwt');
    await provider.retrieveToken('aud-overflow-jwt');
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('still caches a normal finite assertion lifetime', async () => {
    spawnMock.mockImplementation(() => makeChild(JSON.stringify({ value: 'ok-assertion', expiresIn: 600 })));
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ command: '/usr/bin/signer' });
    await provider.retrieveToken('aud-normal');
    await provider.retrieveToken('aud-normal');
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});
