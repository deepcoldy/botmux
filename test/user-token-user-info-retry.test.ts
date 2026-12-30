/**
 * user_info 瞬态网络故障的有界重试 + fail-closed 归属防线。
 *
 * 背景：授权码兑换成功后，必须回读 /open-apis/authen/v1/user_info 才能确认是谁
 * 完成了授权。该请求是纯只读幂等调用，偶发 ECONNRESET（Bun 新建连接时实测）时
 * 旧实现直接放弃并丢弃已换到的 token。重试只发生在这一步；code 兑换 / refresh
 * 等有状态 POST 不在重试范围内。
 *
 * 运行：
 *   vitest run --project unit test/user-token-user-info-retry.test.ts
 *   bun test test/user-token-user-info-retry.test.ts（经 scripts/run-bun-tests.mjs）
 */
// Must stay the first import: real filesystem writes happen under the data fence.
import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as UserTokenModule from '../src/utils/user-token.js';

const APP = 'cli_user_info_retry';
const SECRET = 'secret';
const PENDING_OWNER = 'ou_pending_owner';
const VERIFIED_OWNER = 'ou_verified_clicker';
const DEFAULT_SCOPES = ['im:message:readonly', 'offline_access'];

let root: string;
let mod: typeof UserTokenModule;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function resetError(): Error {
  // Bun shape observed on a connection reset: code on the top-level TypeError.
  const error = new Error(
    'The socket connection was closed unexpectedly. For more information, pass '
      + '`verbose: true` in the second argument to fetch()',
  );
  (error as Error & { code?: string }).code = 'ECONNRESET';
  return error;
}

function undiciSocketError(): TypeError {
  // Node/undici shape: outer "fetch failed", real code on the cause chain.
  const cause = new Error('other side closed');
  (cause as Error & { name: string; code: string }).name = 'SocketError';
  (cause as Error & { code: string }).code = 'UND_ERR_SOCKET';
  const error = new TypeError('fetch failed');
  (error as TypeError & { cause?: unknown }).cause = cause;
  return error;
}

async function createPendingState(openId?: string): Promise<{ state: string; scope: string }> {
  const { authUrl, state } = mod.generateAuthUrl(APP, SECRET, 'feishu', DEFAULT_SCOPES, openId);
  const scope = new URL(authUrl).searchParams.get('scope') ?? DEFAULT_SCOPES.join(' ');
  return { state, scope };
}

interface FetchScript {
  exchangeCalls: number;
  userInfoCalls: number;
  fetchMock: ReturnType<typeof vi.fn>;
}

function stubFetch(
  scope: string,
  userInfo: (callIndex: number) => Promise<Response> | Response | Error,
): FetchScript {
  const script: FetchScript = { exchangeCalls: 0, userInfoCalls: 0, fetchMock: vi.fn() };
  script.fetchMock.mockImplementation(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/oauth/token')) {
      script.exchangeCalls += 1;
      return jsonResponse({
        access_token: 'exchanged-access-token',
        refresh_token: 'exchanged-refresh-token',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token_expires_in: 7200,
        scope,
      });
    }
    if (url.endsWith('/user_info')) {
      script.userInfoCalls += 1;
      const outcome = await userInfo(script.userInfoCalls);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal('fetch', script.fetchMock);
  return script;
}

function tokenFile(openId: string): string {
  return join(root, '.botmux', 'data', `user-token-${APP}-${openId}.json`);
}

function tokenFiles(): string[] {
  const dir = join(root, '.botmux', 'data');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => name.startsWith('user-token-') && name.endsWith('.json'));
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'user-info-retry-'));
  mod = await import('../src/utils/user-token.js');
  mod.__testOnly_setUserTokenHome(root);
  // Callback entry points cannot take per-call options; skip real backoff waits
  // in end-to-end tests. The schedule itself is pinned in a direct unit test.
  mod.__setUserInfoRetryOptionsForTest({ sleep: async () => {} });
});

afterEach(() => {
  mod.__testOnly_setUserTokenHome(null);
  mod.__setUserInfoRetryOptionsForTest(null);
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe('isTransientUserInfoError classification', () => {
  it.each([
    ['Bun top-level ECONNRESET', resetError()],
    ['Node undici cause UND_ERR_SOCKET', undiciSocketError()],
    ['ECONNREFUSED', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
    ['ETIMEDOUT', Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })],
    ['EPIPE', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })],
    ['ENOTFOUND', Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })],
    ['UND_ERR_CONNECT_TIMEOUT', Object.assign(new Error('timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' })],
    ['message-only socket phrase', new Error('The socket connection was closed unexpectedly')],
    ['bare fetch failed text', new Error('fetch failed')],
    ['timeout name', Object.assign(new Error('timed out'), { name: 'TimeoutError' })],
  ])('treats %s as transient', (_label, error) => {
    expect(mod.isTransientUserInfoError(error)).toBe(true);
  });

  it.each([
    ['AbortError', Object.assign(new Error('The operation was aborted.'), { name: 'AbortError', code: 20 })],
    ['numeric DOMException code 20', Object.assign(new Error('aborted'), { code: 20 })],
    ['generic error', new Error('something else')],
    ['401 status', Object.assign(new Error('unauthorized'), { status: 401 })],
    ['403 status in response shape', Object.assign(new Error('forbidden'), { response: { status: 403 } })],
    ['404 status', Object.assign(new Error('not found'), { status: 404 })],
    ['HTTP 500 (not in retry list)', Object.assign(new Error('server error'), { status: 500 })],
  ])('does not retry %s', (_label, error) => {
    expect(mod.isTransientUserInfoError(error)).toBe(false);
  });

  it.each([429, 502, 503, 504])('treats HTTP %s as retryable', status => {
    expect(mod.isRetryableUserInfoHttpStatus(status)).toBe(true);
  });

  it.each([400, 401, 403, 404, 500])('does not treat HTTP %s as retryable', status => {
    expect(mod.isRetryableUserInfoHttpStatus(status)).toBe(false);
  });
});

describe('fetchAuthorizedUser retry loop', () => {
  it('retries ECONNRESET twice and returns the verified open_id', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      if (calls <= 2) throw resetError();
      return jsonResponse({ code: 0, data: { open_id: VERIFIED_OWNER, name: 'Verified' } });
    }) as typeof fetch);

    const result = await mod.fetchAuthorizedUser('access-token', 'feishu');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected success: ${result.reason}`);
    expect(result.openId).toBe(VERIFIED_OWNER);
    expect(result.userName).toBe('Verified');
    expect(calls).toBe(3);
  });

  it('retries on HTTP gateway/rate-limit statuses and succeeds', async () => {
    for (const status of [429, 502, 503, 504]) {
      let calls = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        calls += 1;
        if (calls === 1) return new Response('gateway hiccup', { status });
        return jsonResponse({ code: 0, data: { open_id: VERIFIED_OWNER } });
      }) as typeof fetch);

      const result = await mod.fetchAuthorizedUser('access-token', 'feishu');
      expect(result.ok, `status ${status} should eventually succeed`).toBe(true);
      expect(calls).toBe(2);
    }
  });

  it('stops immediately on HTTP 401/403 without retrying', async () => {
    for (const status of [401, 403]) {
      let calls = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        calls += 1;
        return new Response('denied', { status });
      }) as typeof fetch);

      const result = await mod.fetchAuthorizedUser('access-token', 'feishu');
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.reason).toContain(`HTTP ${status}`);
      expect(calls).toBe(1);
    }
  });

  it('does not retry a non-zero business code or missing open_id', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      return jsonResponse({ code: 99991663, msg: 'invalid token' });
    }) as typeof fetch);
    const business = await mod.fetchAuthorizedUser('access-token', 'feishu');
    expect(business.ok).toBe(false);
    if (business.ok) throw new Error('expected failure');
    expect(business.reason).toContain('code 99991663');
    expect(calls).toBe(1);

    calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      return jsonResponse({ code: 0, data: {} });
    }) as typeof fetch);
    const missing = await mod.fetchAuthorizedUser('access-token', 'feishu');
    expect(missing.ok).toBe(false);
    expect(calls).toBe(1);
  });

  it('exhausts bounded attempts and reports the last failure', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      throw undiciSocketError();
    }) as typeof fetch);
    const sleeps: number[] = [];
    mod.__setUserInfoRetryOptionsForTest({ sleep: async ms => { sleeps.push(ms); } });

    const result = await mod.fetchAuthorizedUser('access-token', 'feishu');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.reason).toContain('fetch failed');
    expect(calls).toBe(3);
    expect(sleeps).toEqual([300, 800]);
  });

  it('does not call fetch when the signal is already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();

    const result = await mod.fetchAuthorizedUser('access-token', 'feishu', controller.signal);
    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not retry when fetch rejects with AbortError mid-request', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError', code: 20 });
    }) as typeof fetch);
    const controller = new AbortController();

    const result = await mod.fetchAuthorizedUser('access-token', 'feishu', controller.signal);
    expect(result.ok).toBe(false);
    expect(calls).toBe(1);
  });

  it('stops waiting and retries promptly when aborted during backoff', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      throw resetError();
    }) as typeof fetch);
    mod.__setUserInfoRetryOptionsForTest({ delaysMs: [1_000] });

    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 30);
    const startedAt = Date.now();
    const result = await mod.fetchAuthorizedUser('access-token', 'feishu', controller.signal);
    clearTimeout(abortTimer);

    expect(result.ok).toBe(false);
    expect(calls).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

describe('callback persistence after user_info retries', () => {
  it('keeps the exchanged token and saves it under the verified open_id', async () => {
    const { state, scope } = await createPendingState(PENDING_OWNER);
    const script = stubFetch(scope, (callIndex) => {
      if (callIndex <= 2) throw resetError();
      return jsonResponse({ code: 0, data: { open_id: VERIFIED_OWNER, name: '实际授权人' } });
    });

    const result = await mod.handleCallbackUrlDetailed(
      `http://127.0.0.1:9768/callback?code=consumed-code&state=${state}`,
      { expectedAppId: APP },
    );

    expect(result?.message).toContain('✅');
    expect(script.exchangeCalls).toBe(1);
    expect(script.userInfoCalls).toBe(3);
    expect(existsSync(tokenFile(VERIFIED_OWNER))).toBe(true);
    expect(existsSync(tokenFile(PENDING_OWNER))).toBe(false);

    const stored = JSON.parse(readFileSync(tokenFile(VERIFIED_OWNER), 'utf8'));
    expect(stored).toMatchObject({
      access_token: 'exchanged-access-token',
      refresh_token: 'exchanged-refresh-token',
      openId: VERIFIED_OWNER,
      appId: APP,
    });
  });

  it.each([502, 503, 504, 429])('saves after HTTP %s retried to success', async status => {
    const { state, scope } = await createPendingState(PENDING_OWNER);
    const script = stubFetch(scope, (callIndex) => {
      if (callIndex === 1) return new Response('temporary gateway failure', { status });
      return jsonResponse({ code: 0, data: { open_id: VERIFIED_OWNER } });
    });

    const result = await mod.handleCallbackUrlDetailed(
      `http://127.0.0.1:9768/callback?code=consumed-code&state=${state}`,
      { expectedAppId: APP },
    );

    expect(result?.message).toContain('✅');
    expect(script.userInfoCalls).toBe(2);
    expect(existsSync(tokenFile(VERIFIED_OWNER))).toBe(true);
  });

  it('fails closed after retries exhausted without writing or guessing pending.openId', async () => {
    const { state, scope } = await createPendingState(PENDING_OWNER);
    const script = stubFetch(scope, () => {
      throw undiciSocketError();
    });

    const result = await mod.handleCallbackUrlDetailed(
      `http://127.0.0.1:9768/callback?code=consumed-code&state=${state}`,
      { expectedAppId: APP },
    );

    expect(result?.message.startsWith('❌')).toBe(true);
    expect(result?.message).toContain('无法确认是谁完成的授权');
    expect(result?.message).toContain('请重新发起授权');
    expect(result?.message).not.toContain('请重新 /login');
    expect(script.exchangeCalls).toBe(1);
    expect(script.userInfoCalls).toBe(3);
    expect(tokenFiles()).toEqual([]);
    expect(existsSync(tokenFile(PENDING_OWNER))).toBe(false);
    expect(existsSync(tokenFile(VERIFIED_OWNER))).toBe(false);
  });

  it('does not retry 403 and reports the failure without saving', async () => {
    const { state, scope } = await createPendingState(PENDING_OWNER);
    const script = stubFetch(scope, () => new Response('forbidden', { status: 403 }));

    const result = await mod.handleCallbackUrlDetailed(
      `http://127.0.0.1:9768/callback?code=consumed-code&state=${state}`,
      { expectedAppId: APP },
    );

    expect(result?.message).toContain('user_info HTTP 403');
    expect(result?.message).toContain('请重新发起授权');
    expect(script.userInfoCalls).toBe(1);
    expect(tokenFiles()).toEqual([]);
  });

  it('does not retry a business code rejection and keeps the code exchange single-use', async () => {
    const { state, scope } = await createPendingState(PENDING_OWNER);
    const script = stubFetch(scope, () => jsonResponse({ code: 99991663, msg: 'invalid access token' }));

    const result = await mod.handleCallbackUrlDetailed(
      `http://127.0.0.1:9768/callback?code=consumed-code&state=${state}`,
      { expectedAppId: APP },
    );

    expect(result?.message).toContain('user_info code 99991663');
    expect(script.exchangeCalls).toBe(1);
    expect(script.userInfoCalls).toBe(1);
    expect(tokenFiles()).toEqual([]);
  });
});
