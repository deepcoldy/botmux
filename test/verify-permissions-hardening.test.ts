/**
 * Behavioral security hardening tests for src/setup/verify-permissions.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  const requestMock = vi.fn();
  const scopeApplyMock = vi.fn();
  const clientCtor = vi.fn();
  (globalThis as {
    __botmuxVerifyPermHardeningMocks?: {
      requestMock: ReturnType<typeof vi.fn>;
      scopeApplyMock: ReturnType<typeof vi.fn>;
      clientCtor: ReturnType<typeof vi.fn>;
    };
  }).__botmuxVerifyPermHardeningMocks = {
    requestMock,
    scopeApplyMock,
    clientCtor,
  };

  class FakeClient {
    application = { scope: { list: requestMock, apply: scopeApplyMock } };
    request = (...args: unknown[]) => requestMock(...args);
    constructor(options: unknown) { clientCtor(options); }
  }

  class FakeCache {}

  return {
    Client: FakeClient,
    DefaultCache: FakeCache,
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { error: 0, fatal: 0 },
  };
});

import {
  applyScopesUnverified,
  buildAppHomeDeepLink,
  buildEventSubDeepLink,
  buildRemainingSteps,
  buildScopeDeepLink,
  checkRequiredScopes,
  CONTACT_USER_ID_LOOKUP_SCOPE,
  identityEntryNeedsUserIdLookup,
  readCriticalScopesFromApplicationInfo,
  registerBotmuxRedirectUrlCollector,
  requiredScopesForBotConfig,
  validateCredentials,
} from '../src/setup/verify-permissions.js';

const { requestMock, scopeApplyMock, clientCtor } = (globalThis as {
  __botmuxVerifyPermHardeningMocks: {
    requestMock: ReturnType<typeof vi.fn>;
    scopeApplyMock: ReturnType<typeof vi.fn>;
    clientCtor: ReturnType<typeof vi.fn>;
  };
}).__botmuxVerifyPermHardeningMocks;

const fetchMock = vi.fn();

const HOSTED_OPTS = {
  larkTransport: {
    mode: 'hosted' as const,
    platformUrl: 'https://platform.example.com',
    hostedBotId: 'hb_test',
  },
  hostedTransport: {
    credentialProvider: async () => ({ hbt: 'hbt_test_token', hostedBotId: 'hb_test' }),
  },
};

beforeEach(() => {
  requestMock.mockReset();
  scopeApplyMock.mockReset();
  clientCtor.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('tenant scope readback isolation', () => {
  it('readCriticalScopesFromApplicationInfo rejects user-only, empty-bucket, blank, and non-string scope entries', async () => {
    fetchMock
      .mockResolvedValueOnce({
        status: 200,
        json: async () => ({ code: 0, tenant_access_token: 't-token' }),
      })
      .mockResolvedValueOnce({
        status: 200,
        json: async () => ({
          code: 0,
          data: {
            app: {
              scopes: [
                { scope: 'im:message', token_types: ['user'] },
                { scope: 'im:resource', token_types: [] },
                { scope: 'im:chat:read', token_types: null },
                { scope: 'im:chat.members:read', token_types: 'tenant' },
                { scope: '   ', token_types: ['tenant'] },
                { scope: 123, token_types: ['tenant'] },
                true,
                42,
                '   ',
                // Valid tenant entries: explicit tenant bucket, dual bucket, legacy omitted token_types, bare string
                { scope: 'im:chat.members:write_only', token_types: ['tenant'] },
                { scope: 'contact:user.base:readonly', token_types: ['user', 'tenant'] },
                { scope: 'im:message.group_msg' },
                'im:message.group_at_msg:readonly',
                { scope: 'im:message.group_msg', token_types: ['tenant'] }, // duplicate
              ],
            },
          },
        }),
      });

    const result = await readCriticalScopesFromApplicationInfo('cli_valid', 'secret');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.granted).toEqual([
      'im:chat.members:write_only',
      'contact:user.base:readonly',
      'im:message.group_msg',
      'im:message.group_at_msg:readonly',
    ]);
    const missingNames = result.missingCritical.map(s => s.name);
    expect(missingNames).toContain('im:message');
    expect(missingNames).toContain('im:resource');
    expect(missingNames).toContain('im:chat:read');
    expect(missingNames).toContain('im:chat.members:read');
    expect(missingNames).not.toContain('im:chat.members:write_only');
    expect(missingNames).not.toContain('contact:user.base:readonly');
    expect(missingNames).not.toContain('im:message.group_msg');
    expect(missingNames).not.toContain('im:message.group_at_msg:readonly');
  });

  it('checkRequiredScopes filters non-tenant scope_type, rejects blank names, and deduplicates granted scopes', async () => {
    requestMock.mockResolvedValueOnce({
      code: 0,
      data: {
        scopes: [
          { scope_name: 'im:message', grant_status: 2, scope_type: 'user' },
          { scope_name: 'im:resource', grant_status: 1, scope_type: null },
          { scope_name: '   ', grant_status: 2, scope_type: 'tenant' },
          { scope_name: 999, grant_status: 2, scope_type: 'tenant' },
          { scope_name: 'im:chat:read', grant_status: 0, scope_type: 'tenant' },
          { scope_name: 'im:chat.members:read', grant_status: 2, scope_type: 'tenant' },
          { scope_name: 'im:chat.members:read', grant_status: 1, scope_type: 'tenant' },
          { scope_name: 'contact:user.base:readonly', grant_status: 1 }, // legacy omitted scope_type
        ],
      },
    });

    const result = await checkRequiredScopes('cli_valid', 'secret', 'feishu');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.granted).toEqual(['im:chat.members:read', 'contact:user.base:readonly']);
    const missingNames = result.missingCritical.map(s => s.name);
    expect(missingNames).toContain('im:message');
    expect(missingNames).toContain('im:resource');
    expect(missingNames).toContain('im:chat:read');
    expect(missingNames).not.toContain('im:chat.members:read');
    expect(missingNames).not.toContain('contact:user.base:readonly');
  });

  it('accepts user-bucket feed-group scopes as granted instead of missingOptional', async () => {
    requestMock.mockResolvedValueOnce({
      code: 0,
      data: {
        scopes: [
          { scope_name: 'im:feed_group_v1:read', grant_status: 2, scope_type: 'user' },
          { scope_name: 'im:feed_group_v1:write', grant_status: 1, scope_type: 'user' },
          // A user-typed grant must NOT satisfy a tenant-critical bot scope.
          { scope_name: 'im:message', grant_status: 2, scope_type: 'user' },
        ],
      },
    });

    const result = await checkRequiredScopes('cli_valid', 'secret', 'feishu');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.granted).toContain('im:feed_group_v1:read');
    expect(result.granted).toContain('im:feed_group_v1:write');
    const optionalNames = result.missingOptional.map(s => s.name);
    expect(optionalNames).not.toContain('im:feed_group_v1:read');
    expect(optionalNames).not.toContain('im:feed_group_v1:write');
    expect(result.missingCritical.map(s => s.name)).toContain('im:message');
  });

  it('trims whitespace around scope names in both readback shapes', async () => {
    fetchMock
      .mockResolvedValueOnce({ status: 200, json: async () => ({ code: 0, tenant_access_token: 't' }) })
      .mockResolvedValueOnce({
        status: 200,
        json: async () => ({
          code: 0,
          data: { app: { scopes: [{ scope: ' im:chat.members:read ', token_types: ['tenant'] }] } },
        }),
      });
    const appInfo = await readCriticalScopesFromApplicationInfo('cli_x', 'sec');
    expect(appInfo.ok).toBe(true);
    if (appInfo.ok) {
      expect(appInfo.granted).toContain('im:chat.members:read');
      expect(appInfo.granted).not.toContain(' im:chat.members:read ');
    }

    requestMock.mockResolvedValueOnce({
      code: 0,
      data: { scopes: [{ scope_name: ' im:chat.members:read ', grant_status: 1, scope_type: 'tenant' }] },
    });
    const scopeList = await checkRequiredScopes('cli_x', 'sec');
    expect(scopeList.ok).toBe(true);
    if (scopeList.ok) {
      expect(scopeList.granted).toContain('im:chat.members:read');
    }
  });
});

describe('appId path and URL boundary hardening', () => {
  it('encodes traversal, query, and hash payloads in console deep links', () => {
    const malicious = '../evil?x=1#frag';
    const scopeLink = buildScopeDeepLink(malicious, 'im:message', 'feishu');
    const parsedScope = new URL(scopeLink);
    expect(parsedScope.origin).toBe('https://open.feishu.cn');
    expect(parsedScope.pathname).toBe('/app/..%2Fevil%3Fx%3D1%23frag/auth');
    expect(parsedScope.searchParams.get('x')).toBeNull();
    expect(parsedScope.searchParams.get('q')).toBe('im:message');
    expect(parsedScope.hash).toBe('');

    const eventLink = buildEventSubDeepLink(malicious, 'lark');
    const parsedEvent = new URL(eventLink);
    expect(parsedEvent.origin).toBe('https://open.larksuite.com');
    expect(parsedEvent.pathname).toBe('/app/..%2Fevil%3Fx%3D1%23frag/dev-config/event-sub');
    expect(parsedEvent.search).toBe('');
    expect(parsedEvent.hash).toBe('');

    const homeLink = buildAppHomeDeepLink(malicious, 'feishu');
    const parsedHome = new URL(homeLink);
    expect(parsedHome.pathname).toBe('/app/..%2Fevil%3Fx%3D1%23frag');
    expect(parsedHome.search).toBe('');
    expect(parsedHome.hash).toBe('');

    // Literal dot segments must not survive URL dot-segment normalization:
    // a single-layer %2E is decoded back to '.' by new URL() and escapes /app/.
    const dotCases: Array<[string, string]> = [
      ['.', '/app/%252E'],
      ['..', '/app/%252E%252E'],
    ];
    for (const [appId, homePath] of dotCases) {
      const home = new URL(buildAppHomeDeepLink(appId, 'feishu'));
      expect(home.pathname).toBe(homePath);

      const scope = new URL(buildScopeDeepLink(appId, 'im:message', 'feishu'));
      expect(scope.pathname).toBe(`${homePath}/auth`);
      expect(scope.searchParams.get('q')).toBe('im:message');

      const event = new URL(buildEventSubDeepLink(appId, 'feishu'));
      expect(event.pathname).toBe(`${homePath}/dev-config/event-sub`);
    }
    expect(new URL(buildAppHomeDeepLink('..')).pathname).not.toBe('/');
    expect(new URL(buildScopeDeepLink('..', 'im:message')).pathname).not.toBe('/auth');
    expect(new URL(buildEventSubDeepLink('..')).pathname).not.toBe('/dev-config/event-sub');
  });

  it('keeps every malicious segment inside /app after URL parsing', () => {
    const payloads = [
      '../evil?x=1#frag',
      '..',
      '.',
      'cli_x/other',
      'cli_x\\other',
      'cli_x?lang=en',
      'cli_x#frag',
      'cli_x%2Fother',
      'cli_x\r\n',
      'cli_x\x00',
    ];
    for (const appId of payloads) {
      for (const link of [
        buildAppHomeDeepLink(appId),
        buildScopeDeepLink(appId, 'im:message'),
        buildEventSubDeepLink(appId),
      ]) {
        const url = new URL(link);
        expect(url.pathname.startsWith('/app/')).toBe(true);
        expect(url.hash).toBe('');
      }
    }
  });

  it('does not throw on ill-formed Unicode appId and still stays inside /app', () => {
    const bad = '\uD800';
    for (const link of [
      buildAppHomeDeepLink(bad),
      buildScopeDeepLink(bad, 'im:message'),
      buildEventSubDeepLink(bad),
    ]) {
      const url = new URL(link);
      expect(url.pathname.startsWith('/app/')).toBe(true);
    }
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['leading space', ' cli_x'],
    ['single dot', '.'],
    ['double dot', '..'],
    ['encoded dot', '%2e'],
    ['encoded double dot', '%2E%2e'],
    ['path slash', 'cli_x/other'],
    ['traversal path', '../applications'],
    ['backslash', 'cli_x\\other'],
    ['query injection', 'cli_x?lang=en'],
    ['fragment injection', 'cli_x#frag'],
    ['encoded slash', 'cli_x%2Fother'],
    ['encoded backslash', 'cli_x%5cother'],
    ['CRLF control chars', 'cli_x\r\n'],
    ['NUL control char', 'cli_x\x00'],
  ])('readCriticalScopesFromApplicationInfo fails closed without network I/O on invalid appId (%s)', async (_label, badAppId) => {
    const result = await readCriticalScopesFromApplicationInfo(badAppId, 'secret');
    expect(result).toEqual({
      ok: false,
      error: 'invalid_credentials',
      message: 'invalid appId',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe('appSecret redaction across all error paths', () => {
  const rawSecret = 's3cr3t/val+with=special&chars';
  const encodedSecret = encodeURIComponent(rawSecret);
  const encodedLowerSecret = encodedSecret.replace(/%[0-9A-F]{2}/g, hex => hex.toLowerCase());

  it('redacts raw and URL-encoded secrets from validateCredentials error messages', async () => {
    fetchMock.mockRejectedValueOnce(new Error(`gateway echo raw=${rawSecret} enc=${encodedSecret} low=${encodedLowerSecret}`));
    const netRes = await validateCredentials('cli_x', rawSecret, 'feishu');
    expect(netRes.ok).toBe(false);
    if (!netRes.ok) {
      expect(netRes.message).not.toContain(rawSecret);
      expect(netRes.message).not.toContain(encodedSecret);
      expect(netRes.message).not.toContain(encodedLowerSecret);
      expect(netRes.message).toContain('[REDACTED]');
    }

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ code: 10003, msg: `invalid secret=${rawSecret} (${encodedSecret})` }),
    });
    const invalidRes = await validateCredentials('cli_x', rawSecret, 'feishu');
    expect(invalidRes.ok).toBe(false);
    if (!invalidRes.ok) {
      expect(invalidRes.error).toBe('invalid_credentials');
      expect(invalidRes.message).not.toContain(rawSecret);
      expect(invalidRes.message).not.toContain(encodedSecret);
      expect(invalidRes.message).toContain('[REDACTED]');
    }

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ code: 50000, msg: `upstream dump ${rawSecret}` }),
    });
    const unknownRes = await validateCredentials('cli_x', rawSecret, 'feishu');
    expect(unknownRes.ok).toBe(false);
    if (!unknownRes.ok) {
      expect(unknownRes.error).toBe('unknown');
      expect(unknownRes.message).not.toContain(rawSecret);
      expect(unknownRes.message).toContain('[REDACTED]');
    }
  });

  it('redacts raw and URL-encoded secrets from readCriticalScopesFromApplicationInfo error messages', async () => {
    fetchMock.mockResolvedValueOnce({
      status: 401,
      json: async () => ({ code: 99991663, msg: `bad ${rawSecret} ${encodedSecret}` }),
    });
    const credFail = await readCriticalScopesFromApplicationInfo('cli_x', rawSecret);
    expect(credFail.ok).toBe(false);
    if (!credFail.ok) {
      expect(credFail.message).not.toContain(rawSecret);
      expect(credFail.message).not.toContain(encodedSecret);
      expect(credFail.message).toContain('[REDACTED]');
    }

    fetchMock
      .mockResolvedValueOnce({ status: 200, json: async () => ({ code: 0, tenant_access_token: 'tok' }) })
      .mockResolvedValueOnce({ status: 200, json: async () => ({ code: 50001, msg: `app info error ${rawSecret}` }) });
    const infoFail = await readCriticalScopesFromApplicationInfo('cli_x', rawSecret);
    expect(infoFail.ok).toBe(false);
    if (!infoFail.ok) {
      expect(infoFail.message).not.toContain(rawSecret);
      expect(infoFail.message).toContain('[REDACTED]');
    }

    fetchMock.mockRejectedValueOnce(new Error(`transport blew up with ${encodedSecret}`));
    const catchFail = await readCriticalScopesFromApplicationInfo('cli_x', rawSecret);
    expect(catchFail.ok).toBe(false);
    if (!catchFail.ok) {
      expect(catchFail.message).not.toContain(encodedSecret);
      expect(catchFail.message).toContain('[REDACTED]');
    }
  });

  it('redacts raw and URL-encoded secrets from checkRequiredScopes and applyScopesUnverified', async () => {
    requestMock.mockRejectedValueOnce(new Error(`sdk err ${rawSecret} ${encodedSecret}`));
    const scopeErr = await checkRequiredScopes('cli_x', rawSecret);
    expect(scopeErr.ok).toBe(false);
    if (!scopeErr.ok) {
      expect(scopeErr.message).not.toContain(rawSecret);
      expect(scopeErr.message).not.toContain(encodedSecret);
      expect(scopeErr.message).toContain('[REDACTED]');
    }

    requestMock.mockResolvedValueOnce({ code: 50002, msg: `upstream ${rawSecret}` });
    const scopeCodeErr = await checkRequiredScopes('cli_x', rawSecret);
    expect(scopeCodeErr.ok).toBe(false);
    if (!scopeCodeErr.ok) {
      expect(scopeCodeErr.message).not.toContain(rawSecret);
      expect(scopeCodeErr.message).toContain('[REDACTED]');
    }

    scopeApplyMock.mockRejectedValueOnce(new Error(`apply err ${rawSecret} ${encodedSecret}`));
    const applyThrow = await applyScopesUnverified('cli_x', rawSecret);
    expect(applyThrow.status).toBe('error');
    expect(applyThrow.msg).not.toContain(rawSecret);
    expect(applyThrow.msg).not.toContain(encodedSecret);
    expect(applyThrow.msg).toContain('[REDACTED]');

    scopeApplyMock.mockResolvedValueOnce({ code: 99999, msg: `rejected ${rawSecret}` });
    const applyCode = await applyScopesUnverified('cli_x', rawSecret);
    expect(applyCode.status).toBe('error');
    expect(applyCode.msg).not.toContain(rawSecret);
    expect(applyCode.msg).toContain('[REDACTED]');
  });

  it('redacts mixed-case percent-encoded secrets across multiple escapes', async () => {
    const mixedCaseEncoded = 's3cr3t%2fval%2Bwith%3dspecial%26chars';
    expect(decodeURIComponent(mixedCaseEncoded)).toBe(rawSecret);
    fetchMock.mockRejectedValueOnce(new Error(`upstream echo: ${mixedCaseEncoded}`));
    const res = await validateCredentials('cli_x', rawSecret);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).not.toContain(mixedCaseEncoded);
      expect(res.message).not.toContain(rawSecret);
      expect(res.message).toContain('[REDACTED]');
    }
  });

  it('does not throw redaction itself when secret contains an unpaired surrogate', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    const res = await validateCredentials('cli_x', '\uD800');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(typeof res.message).toBe('string');
  });
});

describe('error classification and malformed payload boundaries', () => {
  it('classifies direct token failures accurately in readCriticalScopesFromApplicationInfo', async () => {
    // code=0 with missing/empty token is malformed success -> unknown, not invalid_credentials
    fetchMock.mockResolvedValueOnce({
      status: 200,
      json: async () => ({ code: 0, msg: 'ok' }),
    });
    const emptyTok = await readCriticalScopesFromApplicationInfo('cli_x', 'sec');
    expect(emptyTok.ok).toBe(false);
    if (!emptyTok.ok) expect(emptyTok.error).toBe('unknown');

    // Rate-limit / transient error code -> unknown, not invalid_credentials
    fetchMock.mockResolvedValueOnce({
      status: 429,
      json: async () => ({ code: 99991400, msg: 'rate limited' }),
    });
    const rateLimited = await readCriticalScopesFromApplicationInfo('cli_x', 'sec');
    expect(rateLimited.ok).toBe(false);
    if (!rateLimited.ok) expect(rateLimited.error).toBe('unknown');

    // Genuine invalid secret code -> invalid_credentials
    fetchMock.mockResolvedValueOnce({
      status: 401,
      json: async () => ({ code: 10012, msg: 'invalid secret' }),
    });
    const invalidSecret = await readCriticalScopesFromApplicationInfo('cli_x', 'sec');
    expect(invalidSecret.ok).toBe(false);
    if (!invalidSecret.ok) expect(invalidSecret.error).toBe('invalid_credentials');

    // Non-JSON response throws SyntaxError -> unknown, not network
    fetchMock.mockResolvedValueOnce({
      status: 502,
      json: async () => { throw new SyntaxError('Unexpected token <'); },
    });
    const badJson = await readCriticalScopesFromApplicationInfo('cli_x', 'sec');
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.error).toBe('unknown');
      expect(badJson.message).toContain('502');
    }
  });

  it('classifies hosted HTTP 401/403 as invalid_credentials and preserves proxyError in readCriticalScopesFromApplicationInfo', async () => {
    requestMock.mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 401'), {
      response: { status: 401, headers: { 'x-botmux-proxy-error': 'hbt_revoked' } },
    }));
    const res401 = await readCriticalScopesFromApplicationInfo('cli_x', 'sec', 'feishu', HOSTED_OPTS);
    expect(res401).toEqual({
      ok: false,
      error: 'invalid_credentials',
      message: 'hosted proxy error: hbt_revoked',
    });

    requestMock.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), {
      response: { status: 403, headers: {} },
    }));
    const res403 = await readCriticalScopesFromApplicationInfo('cli_x', 'sec', 'feishu', HOSTED_OPTS);
    expect(res403.ok).toBe(false);
    if (!res403.ok) expect(res403.error).toBe('invalid_credentials');

    requestMock.mockRejectedValueOnce(Object.assign(new Error('Unavailable'), {
      response: { status: 503, headers: { 'x-botmux-proxy-error': 'upstream_unavailable' } },
    }));
    const res503 = await readCriticalScopesFromApplicationInfo('cli_x', 'sec', 'feishu', HOSTED_OPTS);
    expect(res503).toEqual({
      ok: false,
      error: 'network',
      message: 'hosted proxy error: upstream_unavailable',
    });
  });

  it('fails closed with error=unknown instead of throwing or reporting network on malformed scopes payload', async () => {
    fetchMock
      .mockResolvedValueOnce({ status: 200, json: async () => ({ code: 0, tenant_access_token: 'tok' }) })
      .mockResolvedValueOnce({ status: 200, json: async () => ({ code: 0, data: { app: { scopes: { bad: true } } } }) });
    const appInfoMalformed = await readCriticalScopesFromApplicationInfo('cli_x', 'sec');
    expect(appInfoMalformed).toEqual({
      ok: false,
      error: 'unknown',
      message: 'malformed scopes payload',
    });

    requestMock.mockResolvedValueOnce({
      code: 0,
      data: { scopes: { bad: true } },
    });
    const scopeListMalformed = await checkRequiredScopes('cli_x', 'sec');
    expect(scopeListMalformed).toEqual({
      ok: false,
      error: 'unknown',
      message: 'malformed scopes payload',
    });
  });
});

describe('timeout, abort, and resource cleanup lifecycle', () => {
  it('applyScopesUnverified short-circuits on already-aborted signal without calling scope.apply', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const result = await applyScopesUnverified('cli_x', 'sec', { signal: ctrl.signal, budgetMs: 15_000 });
    expect(result).toEqual({ status: 'timeout', msg: 'aborted' });
    expect(scopeApplyMock).not.toHaveBeenCalled();
  });

  it('applyScopesUnverified clears its timeout timer and removes external abort listener on fast completion', async () => {
    scopeApplyMock.mockResolvedValueOnce({ code: 0, msg: 'ok' });
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const ctrl = new AbortController();
    const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');

    const result = await applyScopesUnverified('cli_x', 'sec', { budgetMs: 15_000, signal: ctrl.signal });
    expect(result).toEqual({ status: 'submitted', code: 0, msg: 'ok' });
    expect(clearSpy).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('checkRequiredScopes bounds hung requests with budgetMs and honors pre-aborted / mid-flight signals', async () => {
    // Pre-aborted signal never invokes SDK request
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await checkRequiredScopes('cli_x', 'sec', 'feishu', undefined, { signal: preAborted.signal });
    expect(preRes.ok).toBe(false);
    if (!preRes.ok) expect(preRes.error).toBe('network');
    expect(requestMock).not.toHaveBeenCalled();

    // Hung SDK request times out within budgetMs
    requestMock.mockReturnValueOnce(new Promise(() => {}));
    const started = Date.now();
    const timeoutRes = await checkRequiredScopes('cli_x', 'sec', 'feishu', undefined, { budgetMs: 30 });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) {
      expect(timeoutRes.error).toBe('network');
      expect(timeoutRes.message).toContain('超时');
    }

    // Mid-flight external abort resolves promptly
    requestMock.mockReturnValueOnce(new Promise(() => {}));
    const ctrl = new AbortController();
    const p = checkRequiredScopes('cli_x', 'sec', 'feishu', undefined, { budgetMs: 10_000, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 15);
    const abortRes = await p;
    expect(abortRes.ok).toBe(false);
    if (!abortRes.ok) expect(abortRes.error).toBe('network');
  });

  it('normalizes overflow and invalid budgetMs values without 1ms premature abort', async () => {
    for (const budgetMs of [3_000_000_000, Number.NaN, 0, -50, Number.POSITIVE_INFINITY]) {
      fetchMock.mockImplementationOnce(
        (_url: string, init?: { signal?: AbortSignal }) =>
          new Promise((resolve, reject) => {
            const t = setTimeout(() => {
              resolve({
                ok: true,
                status: 200,
                json: async () => ({ code: 0, tenant_access_token: 'tok-ok', expire: 7200 }),
              });
            }, 20);
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              const err = new Error('aborted') as Error & { name: string };
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          }),
      );
      const res = await validateCredentials('cli_x', 'sec', 'feishu', { budgetMs });
      expect(res).toEqual({ ok: true, tenantAccessToken: 'tok-ok', tokenExpiresIn: 7200 });
    }
  });

  it('removes external abort listener on validateCredentials and readCriticalScopesFromApplicationInfo completion', async () => {
    const ctrl = new AbortController();
    const addSpy = vi.spyOn(ctrl.signal, 'addEventListener');
    const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, tenant_access_token: 'tok-1', expire: 7200 }),
    });
    const v = await validateCredentials('cli_x', 'sec', 'feishu', { signal: ctrl.signal });
    expect(v.ok).toBe(true);

    fetchMock
      .mockResolvedValueOnce({ status: 200, json: async () => ({ code: 0, tenant_access_token: 'tok-2' }) })
      .mockResolvedValueOnce({ status: 200, json: async () => ({ code: 0, data: { app: { scopes: [] } } }) });
    const r = await readCriticalScopesFromApplicationInfo('cli_x', 'sec', 'feishu', { signal: ctrl.signal });
    expect(r.ok).toBe(true);

    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(removeSpy).toHaveBeenCalledTimes(2);

    // Pre-aborted signal on readCriticalScopesFromApplicationInfo skips fetch
    ctrl.abort();
    fetchMock.mockClear();
    const abortedRead = await readCriticalScopesFromApplicationInfo('cli_x', 'sec', 'feishu', { signal: ctrl.signal });
    expect(abortedRead.ok).toBe(false);
    if (!abortedRead.ok) expect(abortedRead.error).toBe('network');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('identity lookup trimming and redirect URL sanitization', () => {
  afterEach(() => {
    registerBotmuxRedirectUrlCollector(() => ['http://127.0.0.1:9768/callback']);
  });

  it('trims identity entries before checking ou_/on_ prefixes', () => {
    expect(identityEntryNeedsUserIdLookup(' ou_owner ')).toBe(false);
    expect(identityEntryNeedsUserIdLookup('\ton_member\n')).toBe(false);
    expect(identityEntryNeedsUserIdLookup('   ')).toBe(false);
    expect(identityEntryNeedsUserIdLookup(' owner@example.com ')).toBe(true);

    const scopes = requiredScopesForBotConfig({
      allowedUsers: [' ou_owner ', '\ton_teammate'],
      blockedUsers: ['  ou_blocked  '],
    });
    expect(scopes.map(s => s.name)).not.toContain(CONTACT_USER_ID_LOOKUP_SCOPE.name);
  });

  it('sanitizes malformed, non-array, non-http(s), and control-char redirect URLs with safe fallback', () => {
    registerBotmuxRedirectUrlCollector((() => 'https://not-an-array.example/cb') as unknown as () => string[]);
    expect(() => buildRemainingSteps('cli_x')).not.toThrow();
    expect(buildRemainingSteps('cli_x')[1].title).toContain('http://127.0.0.1:9768/callback');

    registerBotmuxRedirectUrlCollector(() => [
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'https://ok.example/cb\r\ninjected',
      'https://ok.example/cb\x00null',
      'not a valid url',
    ]);
    const fallbackTitle = buildRemainingSteps('cli_x')[1].title;
    expect(fallbackTitle).toContain('http://127.0.0.1:9768/callback');
    expect(fallbackTitle).not.toContain('javascript:');
    expect(fallbackTitle).not.toContain('injected');

    registerBotmuxRedirectUrlCollector(() => [
      'javascript:alert(1)',
      ' https://good.example/oauth/callback ',
      'https://good.example/oauth/callback',
      'http://127.0.0.1:9768/callback',
    ]);
    const validTitle = buildRemainingSteps('cli_x')[1].title;
    expect(validTitle).toContain('https://good.example/oauth/callback 和 http://127.0.0.1:9768/callback');
    expect(validTitle).not.toContain('javascript:');
  });
});
