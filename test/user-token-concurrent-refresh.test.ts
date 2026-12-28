import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LarkClientAssertionConfig } from '../src/im/lark/client-assertion.js';
import { postOAuthWithClientAuth } from '../src/im/lark/lark-auth.js';
import {
  __testOnly_resetHostedOAuthTransports,
  setHostedOAuthTransport,
  type HostedOAuthResult,
  type HostedOAuthTokenPayload,
  type HostedOAuthTransport,
} from '../src/utils/hosted-oauth-transport.js';
import * as userToken from '../src/utils/user-token.js';
import type { TokenStore } from '../src/utils/user-token.js';
import { logger } from '../src/utils/logger.js';

vi.mock('../src/im/lark/lark-auth.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/im/lark/lark-auth.js')>();
  return { ...actual, postOAuthWithClientAuth: vi.fn() };
});

const USER = 'ou_concurrent_refresh_user';
const OTHER_USER = 'ou_concurrent_refresh_other';
let root: string;
let sequence = 0;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function appId(label: string): string {
  sequence += 1;
  return `cli_refresh_${label}_${sequence}`;
}

function tokenPath(app: string, openId = USER): string {
  return join(root, '.botmux', 'data', `user-token-${app}-${openId}.json`);
}

function credential(app: string, values: Partial<TokenStore> = {}, openId = USER): TokenStore {
  return {
    access_token: 'expired-access',
    refresh_token: 'old-refresh',
    token_type: 'Bearer',
    expires_at: '2020-01-01T00:00:00.000Z',
    refresh_expires_at: '2099-01-01T00:00:00.000Z',
    scope: 'im:message offline_access',
    appId: app,
    brand: 'feishu',
    openId,
    ...values,
  };
}

function writeCredential(app: string, value: TokenStore, openId = USER): string {
  const path = tokenPath(app, openId);
  mkdirSync(join(root, '.botmux', 'data'), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  return path;
}

function winningCredential(app: string, openId = USER): TokenStore {
  return credential(app, {
    access_token: 'winner-access',
    refresh_token: 'winner-refresh',
    expires_at: '2098-01-01T00:00:00.000Z',
    scope: 'im:message im:resource offline_access',
  }, openId);
}

function refreshResponse(values: Record<string, unknown> = {}, status = 200): Response {
  return new Response(JSON.stringify({
    access_token: 'fresh-access',
    refresh_token: 'fresh-refresh',
    token_type: 'Bearer',
    expires_in: 7200,
    refresh_token_expires_in: 2_592_000,
    scope: 'im:message im:resource offline_access',
    ...values,
  }), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-concurrent-user-token-'));
  userToken.__testOnly_setUserTokenHome(root);
  vi.mocked(postOAuthWithClientAuth).mockReset();
});

afterEach(() => {
  userToken.__testOnly_setUserTokenHome(null);
  __testOnly_resetHostedOAuthTransports();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('concurrent user token refresh', () => {
  it('coalesces concurrent snapshot callers into one refresh with identical scopes', async () => {
    const app = appId('singleflight');
    writeCredential(app, credential(app));
    const gate = deferred<Response>();
    const fetcher = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetcher);

    const pending = Array.from({ length: 8 }, () =>
      userToken.resolveUserTokenWithScopes(app, 'app-secret', 'feishu', USER));
    expect(fetcher).toHaveBeenCalledOnce();
    gate.resolve(refreshResponse());

    const snapshots = await Promise.all(pending);
    expect(snapshots).toEqual(Array.from({ length: 8 }, () => ({
      accessToken: 'fresh-access',
      scopes: ['im:message', 'im:resource', 'offline_access'],
    })));
    expect(JSON.parse(readFileSync(tokenPath(app), 'utf8'))).toMatchObject({
      access_token: 'fresh-access',
      refresh_token: 'fresh-refresh',
      scope: 'im:message im:resource offline_access',
    });
  });

  it('cancels only the aborting waiter while the shared refresh serves another caller', async () => {
    const app = appId('abort');
    writeCredential(app, credential(app));
    const gate = deferred<Response>();
    const fetcher = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController();

    const cancelled = userToken.resolveUserToken(app, 'app-secret', 'feishu', USER, controller.signal);
    const survivor = userToken.resolveUserToken(app, 'app-secret', 'feishu', USER);
    const cancelledExpectation = expect(cancelled).rejects.toThrow('caller-cancelled');
    expect(fetcher).toHaveBeenCalledOnce();
    controller.abort(new Error('caller-cancelled'));
    await cancelledExpectation;

    const sharedSignal = fetcher.mock.calls[0]?.[1]?.signal as AbortSignal;
    expect(sharedSignal.aborted).toBe(false);
    gate.resolve(refreshResponse());
    await expect(survivor).resolves.toBe('fresh-access');
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('starts a fresh flight for a caller arriving synchronously after final-waiter abort', async () => {
    const app = appId('abort_handoff');
    writeCredential(app, credential(app));
    const firstRequest = deferred<Response>();
    const fetcher = vi.fn((_url: unknown, init: RequestInit) => {
      if (fetcher.mock.calls.length === 1) {
        init.signal?.addEventListener('abort', () => firstRequest.reject(init.signal?.reason), { once: true });
        return firstRequest.promise;
      }
      return Promise.resolve(refreshResponse({ access_token: 'newcomer-access' }));
    });
    vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController();
    const cancelled = userToken.resolveUserToken(app, 'app-secret', 'feishu', USER, controller.signal);
    const cancelledExpectation = expect(cancelled).rejects.toThrow('final-waiter-left');
    expect(fetcher).toHaveBeenCalledOnce();

    controller.abort(new Error('final-waiter-left'));
    const newcomer = userToken.resolveUserToken(app, 'app-secret', 'feishu', USER);
    await cancelledExpectation;
    await expect(newcomer).resolves.toBe('newcomer-access');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('recovers a losing independent refresher from the winner\'s on-disk credential', async () => {
    const app = appId('cross_process');
    writeCredential(app, credential(app));
    vi.resetModules();
    const first = await import('../src/utils/user-token.js');
    first.__testOnly_setUserTokenHome(root);
    vi.resetModules();
    const second = await import('../src/utils/user-token.js');
    second.__testOnly_setUserTokenHome(root);

    // Disjoint module instances model two processes: their single-flight maps
    // cannot see each other, while both still use the same real token file.
    const firstResponse = deferred<Response>();
    const secondResponse = deferred<Response>();
    const fetcher = vi.fn()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockImplementationOnce(() => secondResponse.promise);
    vi.stubGlobal('fetch', fetcher);

    const winner = first.resolveUserToken(app, 'app-secret', 'feishu', USER);
    const loser = second.resolveUserTokenWithScopes(app, 'app-secret', 'feishu', USER);
    expect(fetcher).toHaveBeenCalledTimes(2);

    firstResponse.resolve(refreshResponse());
    await expect(winner).resolves.toBe('fresh-access');
    secondResponse.resolve(refreshResponse({
      access_token: '', refresh_token: '', error: 'invalid_grant',
    }, 400));

    await expect(loser).resolves.toEqual({
      accessToken: 'fresh-access',
      scopes: ['im:message', 'im:resource', 'offline_access'],
    });
    expect(JSON.parse(readFileSync(tokenPath(app), 'utf8')).access_token).toBe('fresh-access');
    second.__testOnly_setUserTokenHome(null);
    first.__testOnly_setUserTokenHome(null);
  });

  it('fails closed for every refresher when logout advances the epoch and deletes the file', async () => {
    const app = appId('revoke');
    const path = writeCredential(app, credential(app));
    vi.resetModules();
    const first = await import('../src/utils/user-token.js');
    first.__testOnly_setUserTokenHome(root);
    vi.resetModules();
    const second = await import('../src/utils/user-token.js');
    second.__testOnly_setUserTokenHome(root);

    // Disjoint module instances model two processes: their single-flight maps
    // cannot see each other, while both still use the same real token file.
    const firstResponse = deferred<Response>();
    const secondResponse = deferred<Response>();
    const fetcher = vi.fn()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockImplementationOnce(() => secondResponse.promise);
    vi.stubGlobal('fetch', fetcher);
    const one = first.resolveUserToken(app, 'app-secret', 'feishu', USER);
    const two = second.resolveUserToken(app, 'app-secret', 'feishu', USER);
    expect(fetcher).toHaveBeenCalledTimes(2);

    expect(first.clearUserToken(app, 'feishu', USER)).toBe(true);
    firstResponse.resolve(refreshResponse());
    secondResponse.resolve(refreshResponse({
      access_token: '', refresh_token: '', error: 'invalid_grant',
    }, 400));
    await expect(one).resolves.toBeNull();
    await expect(two).resolves.toBeNull();
    expect(existsSync(path)).toBe(false);
    second.__testOnly_setUserTokenHome(null);
    first.__testOnly_setUserTokenHome(null);
  });

  it('refuses a valid-looking disk credential when the authorization epoch advanced', async () => {
    const app = appId('epoch_fence');
    writeCredential(app, credential(app));
    const gate = deferred<Response>();
    const fetcher = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetcher);
    const pending = userToken.resolveUserToken(app, 'app-secret', 'feishu', USER);
    expect(fetcher).toHaveBeenCalledOnce();

    expect(userToken.clearUserToken(app, 'feishu', USER)).toBe(true);
    // A late writer can recreate the file, but it cannot rewind the epoch. This
    // separates the epoch fence from the simpler missing-file fence.
    writeCredential(app, winningCredential(app));
    gate.resolve(refreshResponse({ access_token: '', refresh_token: '', error: 'invalid_grant' }, 400));

    await expect(pending).resolves.toBeNull();
    expect(readFileSync(tokenPath(app), 'utf8')).toContain('winner-access');
  });

  it('keeps refresh requests and credentials isolated between people', async () => {
    const app = appId('people');
    writeCredential(app, credential(app, { refresh_token: 'refresh-a' }), USER);
    writeCredential(app, credential(app, { refresh_token: 'refresh-b' }, OTHER_USER), OTHER_USER);
    const responseA = deferred<Response>();
    const responseB = deferred<Response>();
    const requestedRefreshTokens: string[] = [];
    const fetcher = vi.fn((_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { refresh_token: string };
      requestedRefreshTokens.push(body.refresh_token);
      return body.refresh_token === 'refresh-a' ? responseA.promise : responseB.promise;
    });
    vi.stubGlobal('fetch', fetcher);

    const a = userToken.resolveUserToken(app, 'app-secret', 'feishu', USER);
    let bSettled = false;
    const b = userToken.resolveUserToken(app, 'app-secret', 'feishu', OTHER_USER);
    void b.then(() => { bSettled = true; });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(new Set(requestedRefreshTokens)).toEqual(new Set(['refresh-a', 'refresh-b']));

    responseA.resolve(refreshResponse({ access_token: 'access-a', refresh_token: 'rotated-a' }));
    await expect(a).resolves.toBe('access-a');
    expect(bSettled).toBe(false);
    responseB.resolve(refreshResponse({ access_token: 'access-b', refresh_token: 'rotated-b' }));
    await expect(b).resolves.toBe('access-b');
    expect(JSON.parse(readFileSync(tokenPath(app, USER), 'utf8')).access_token).toBe('access-a');
    expect(JSON.parse(readFileSync(tokenPath(app, OTHER_USER), 'utf8')).access_token).toBe('access-b');
  });

  it('does not coalesce the same person across different applications', async () => {
    const appA = appId('app_isolation_a');
    const appB = appId('app_isolation_b');
    writeCredential(appA, credential(appA, { refresh_token: 'refresh-app-a' }));
    writeCredential(appB, credential(appB, { refresh_token: 'refresh-app-b' }));
    const responseA = deferred<Response>();
    const responseB = deferred<Response>();
    const fetcher = vi.fn()
      .mockImplementationOnce(() => responseA.promise)
      .mockImplementationOnce(() => responseB.promise);
    vi.stubGlobal('fetch', fetcher);

    const a = userToken.resolveUserToken(appA, 'app-secret', 'feishu', USER);
    const b = userToken.resolveUserToken(appB, 'app-secret', 'feishu', USER);
    expect(fetcher).toHaveBeenCalledTimes(2);
    responseA.resolve(refreshResponse({ access_token: 'access-app-a' }));
    responseB.resolve(refreshResponse({ access_token: 'access-app-b' }));
    await expect(a).resolves.toBe('access-app-a');
    await expect(b).resolves.toBe('access-app-b');
  });

  it('does not coalesce the same app and person across brands', async () => {
    const app = appId('brand_isolation');
    writeCredential(app, credential(app, { refresh_token: 'refresh-feishu' }));
    const feishuResponse = deferred<Response>();
    const larkResponse = deferred<Response>();
    const fetcher = vi.fn()
      .mockImplementationOnce(() => feishuResponse.promise)
      .mockImplementationOnce(() => larkResponse.promise);
    vi.stubGlobal('fetch', fetcher);
    const feishu = userToken.resolveUserToken(app, 'app-secret', 'feishu', USER);
    // The legacy filename has no brand dimension. Replacing it between the two
    // unlocked reads makes a missing brand key incorrectly share the first flight.
    writeCredential(app, credential(app, {
      brand: 'lark', refresh_token: 'refresh-lark',
    }));

    const lark = userToken.resolveUserToken(app, 'app-secret', 'lark', USER);
    expect(fetcher).toHaveBeenCalledTimes(2);
    feishuResponse.resolve(refreshResponse({ access_token: '', refresh_token: '', error: 'invalid_grant' }, 400));
    await expect(feishu).resolves.toBeNull();
    larkResponse.resolve(refreshResponse({ access_token: 'access-lark' }));
    await expect(lark).resolves.toBe('access-lark');
  });

  it.each([
    {
      name: 'an OAuth error in an HTTP 200 body',
      settle: (gate: ReturnType<typeof deferred<Response>>) => gate.resolve(refreshResponse({
        access_token: '', refresh_token: '', error: 'invalid_grant',
      })),
    },
    {
      name: 'a missing access token',
      settle: (gate: ReturnType<typeof deferred<Response>>) => gate.resolve(refreshResponse({
        access_token: '', refresh_token: '',
      })),
    },
    {
      name: 'a network exception',
      settle: (gate: ReturnType<typeof deferred<Response>>) => {
        const error = new Error('transport message must not be logged');
        Object.assign(error, { code: 'ECONNRESET' });
        gate.reject(error);
      },
    },
  ])('recovers a disk winner after $name', async ({ settle }) => {
    const app = appId('failure_recovery');
    writeCredential(app, credential(app));
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const gate = deferred<Response>();
    const fetcher = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetcher);
    const pending = userToken.resolveUserTokenWithScopes(app, 'app-secret', 'feishu', USER);
    writeCredential(app, winningCredential(app));
    settle(gate);

    await expect(pending).resolves.toEqual({
      accessToken: 'winner-access',
      scopes: ['im:message', 'im:resource', 'offline_access'],
    });
    expect(JSON.parse(readFileSync(tokenPath(app), 'utf8')).refresh_token).toBe('winner-refresh');
    expect(debug.mock.calls.flat().join(' ')).not.toContain('transport message must not be logged');
  });

  it('does not accept an empty access token as a valid disk winner', async () => {
    const app = appId('empty_disk_access');
    writeCredential(app, credential(app));
    const firstResponse = deferred<Response>();
    const secondResponse = deferred<Response>();
    const fetcher = vi.fn()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockImplementationOnce(() => secondResponse.promise);
    vi.stubGlobal('fetch', fetcher);
    const pending = userToken.resolveUserTokenWithScopes(app, 'app-secret', 'feishu', USER);
    writeCredential(app, credential(app, {
      access_token: '',
      refresh_token: 'rotated-with-empty-access',
      expires_at: '2098-01-01T00:00:00.000Z',
    }));
    firstResponse.resolve(refreshResponse({ access_token: '', refresh_token: '', error: 'invalid_grant' }, 400));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).refresh_token)
      .toBe('rotated-with-empty-access');

    secondResponse.resolve(refreshResponse({ access_token: '', refresh_token: '', error: 'invalid_grant' }, 400));
    await expect(pending).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('retries one rotated refresh token, then fails closed instead of looping', async () => {
    const app = appId('bounded_retry');
    const path = writeCredential(app, credential(app));
    const firstResponse = deferred<Response>();
    const secondResponse = deferred<Response>();
    const fetcher = vi.fn()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockImplementationOnce(() => secondResponse.promise);
    vi.stubGlobal('fetch', fetcher);
    const pending = userToken.resolveUserToken(app, 'app-secret', 'feishu', USER);

    writeCredential(app, credential(app, { refresh_token: 'rotated-once' }));
    firstResponse.resolve(refreshResponse({ access_token: '', refresh_token: '', error: 'invalid_grant' }, 400));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).refresh_token).toBe('rotated-once');

    writeCredential(app, credential(app, { refresh_token: 'rotated-twice' }));
    secondResponse.resolve(refreshResponse({ access_token: '', refresh_token: '', error: 'invalid_grant' }, 400));
    await expect(pending).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(path, 'utf8')).refresh_token).toBe('rotated-twice');
  });

  it('recovers a global-legacy loser from a migrated per-app winner', async () => {
    const app = appId('legacy_migration_winner');
    const dir = join(root, '.botmux', 'data');
    const legacy = join(dir, 'user-token.json');
    const perApp = join(dir, `user-token-${app}.json`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(legacy, JSON.stringify(credential(app, {
      appId: undefined,
      brand: undefined,
      openId: undefined,
      access_token: 'expired-legacy',
      refresh_token: 'legacy-refresh',
    })), { mode: 0o600 });
    vi.resetModules();
    const first = await import('../src/utils/user-token.js');
    first.__testOnly_setUserTokenHome(root);
    vi.resetModules();
    const second = await import('../src/utils/user-token.js');
    second.__testOnly_setUserTokenHome(root);
    const firstResponse = deferred<Response>();
    const secondResponse = deferred<Response>();
    const fetcher = vi.fn()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockImplementationOnce(() => secondResponse.promise);
    vi.stubGlobal('fetch', fetcher);

    const winner = first.resolveUserToken(app, 'app-secret', 'feishu');
    const loser = second.resolveUserTokenWithScopes(app, 'app-secret', 'feishu');
    expect(fetcher).toHaveBeenCalledTimes(2);
    firstResponse.resolve(refreshResponse({ access_token: 'winner-access' }));
    await expect(winner).resolves.toBe('winner-access');
    secondResponse.resolve(refreshResponse({ access_token: '', refresh_token: '', error: 'invalid_grant' }, 400));

    await expect(loser).resolves.toEqual({
      accessToken: 'winner-access',
      scopes: ['im:message', 'im:resource', 'offline_access'],
    });
    expect(JSON.parse(readFileSync(perApp, 'utf8')).access_token).toBe('winner-access');
    expect(JSON.parse(readFileSync(legacy, 'utf8')).access_token).toBe('expired-legacy');
    second.__testOnly_setUserTokenHome(null);
    first.__testOnly_setUserTokenHome(null);
  });

  it.each(['failure', 'success'] as const)('keeps the exact deleted per-app file fenced after remote %s', async outcome => {
    const app = appId('legacy_exact_source');
    const dir = join(root, '.botmux', 'data');
    const perApp = join(dir, `user-token-${app}.json`);
    const legacy = join(dir, 'user-token.json');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(perApp, JSON.stringify(credential(app, { openId: undefined })), { mode: 0o600 });
    writeFileSync(legacy, JSON.stringify(credential(app, {
      appId: undefined,
      brand: undefined,
      openId: undefined,
      access_token: 'valid-looking-legacy',
      refresh_token: 'legacy-refresh',
      expires_at: '2098-01-01T00:00:00.000Z',
    })), { mode: 0o600 });
    const gate = deferred<Response>();
    const fetcher = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetcher);
    const pending = userToken.resolveUserToken(app, 'app-secret', 'feishu');
    expect(fetcher).toHaveBeenCalledOnce();

    unlinkSync(perApp);
    gate.resolve(outcome === 'failure'
      ? refreshResponse({ access_token: '', refresh_token: '', error: 'invalid_grant' }, 400)
      : refreshResponse({ access_token: 'must-not-be-used' }));
    await expect(pending).resolves.toBeNull();
    expect(existsSync(perApp)).toBe(false);
    expect(existsSync(legacy)).toBe(true);
  });

  it('still rejects a genuinely invalid refresh token when disk is unchanged', async () => {
    const app = appId('invalid_grant');
    const path = writeCredential(app, credential(app));
    const original = readFileSync(path, 'utf8');
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const reflectedSecret = 'fresh_refresh_DIRECT_SECRET';
    const fetcher = vi.fn(async () => refreshResponse({
      access_token: 'fresh_access_DIRECT_SECRET',
      refresh_token: reflectedSecret,
      error: reflectedSecret,
    }, 400));
    vi.stubGlobal('fetch', fetcher);

    await expect(userToken.resolveUserToken(app, 'app-secret', 'feishu', USER)).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    const logs = debug.mock.calls.flat().join(' ');
    expect(logs).not.toContain(reflectedSecret);
    expect(logs).not.toContain('fresh_access_DIRECT_SECRET');
    expect(logs).toContain('oauth_error=unrecognized');
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('applies the same safe failure recovery to hosted transport refresh', async () => {
    const app = appId('hosted');
    writeCredential(app, credential(app));
    const gate = deferred<HostedOAuthResult<HostedOAuthTokenPayload>>();
    const transport = {
      refresh: vi.fn(() => gate.promise),
      exchangeCode: vi.fn(),
      beginDevice: vi.fn(),
      pollDevice: vi.fn(),
    } satisfies HostedOAuthTransport;
    setHostedOAuthTransport(app, transport);
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const reflectedSecret = 'fresh_refresh_HOSTED_SECRET';

    const pending = userToken.resolveUserTokenWithScopes(app, '', 'feishu', USER);
    writeCredential(app, winningCredential(app));
    gate.resolve({ ok: false, status: 400, body: {
      access_token: 'fresh_access_HOSTED_SECRET', refresh_token: reflectedSecret, token_type: 'Bearer', expires_in: 0,
      refresh_token_expires_in: 0, scope: '', error: reflectedSecret,
    } });

    await expect(pending).resolves.toEqual({
      accessToken: 'winner-access',
      scopes: ['im:message', 'im:resource', 'offline_access'],
    });
    expect(transport.refresh).toHaveBeenCalledOnce();
    expect(transport.refresh.mock.calls[0]?.[0]).toMatchObject({
      appId: app, refreshToken: 'old-refresh',
    });
    expect(transport.refresh.mock.calls[0]?.[0]).not.toHaveProperty('appSecret');
    const logs = debug.mock.calls.flat().join(' ');
    expect(logs).not.toContain(reflectedSecret);
    expect(logs).not.toContain('fresh_access_HOSTED_SECRET');
    expect(logs).toContain('oauth_error=unrecognized');
  });

  it('applies the same safe failure recovery to client assertion refresh', async () => {
    const app = appId('assertion');
    writeCredential(app, credential(app));
    const gate = deferred<{ ok: boolean; status: number; body: Record<string, unknown> }>();
    vi.mocked(postOAuthWithClientAuth).mockReturnValue(gate.promise as never);
    const assertion = {} as LarkClientAssertionConfig;
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const reflectedSecret = 'fresh_refresh_ASSERTION_SECRET';

    const pending = userToken.resolveUserTokenWithScopes(
      app, '', 'feishu', USER, undefined, undefined, assertion,
    );
    writeCredential(app, winningCredential(app));
    gate.resolve({ ok: true, status: 200, body: {
      access_token: 'fresh_access_ASSERTION_SECRET', refresh_token: reflectedSecret, error: reflectedSecret,
    } });

    await expect(pending).resolves.toEqual({
      accessToken: 'winner-access',
      scopes: ['im:message', 'im:resource', 'offline_access'],
    });
    expect(postOAuthWithClientAuth).toHaveBeenCalledOnce();
    expect(vi.mocked(postOAuthWithClientAuth).mock.calls[0]?.[0].body).toMatchObject({
      grant_type: 'refresh_token', refresh_token: 'old-refresh', client_id: app,
    });
    const logs = debug.mock.calls.flat().join(' ');
    expect(logs).not.toContain(reflectedSecret);
    expect(logs).not.toContain('fresh_access_ASSERTION_SECRET');
    expect(logs).toContain('oauth_error=unrecognized');
  });
});
