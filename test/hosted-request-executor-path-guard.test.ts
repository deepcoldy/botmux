import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLarkRequestExecutor,
  credentialPreparationError,
} from '../src/im/lark/hosted/request-executor.js';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * The executor is the single place that turns a caller-supplied path into a
 * direct fetch URL. In direct mode the token is attached as a Bearer header, so
 * a path that escapes the /open-apis/ namespace — especially an absolute
 * off-origin URL, which `new URL(path, openApi)` honors verbatim — must be
 * rejected before the credential exchange or any request is issued. The hosted
 * adapter re-checks the same boundary, but direct mode has no second gate.
 */
describe('lark request executor path boundary (direct mode)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a non-/open-apis relative path before any network call', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, tenant_access_token: 'tok', expire: 7200 }));
    vi.stubGlobal('fetch', fetchMock);
    const executor = createLarkRequestExecutor({ appId: 'cli_x', appSecret: 'secret', brand: 'feishu' });

    await expect(executor.requestJson({ path: '/not-open-apis/thing' })).rejects.toThrow(/only \/open-apis\//);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an absolute off-origin URL that merely contains /open-apis', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, tenant_access_token: 'tok', expire: 7200 }));
    vi.stubGlobal('fetch', fetchMock);
    const executor = createLarkRequestExecutor({ appId: 'cli_x', appSecret: 'secret', brand: 'feishu' });

    await expect(
      executor.requestJson({ path: 'https://evil.example/open-apis/x' }),
    ).rejects.toThrow(/only \/open-apis\//);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects dot-segment normalization that escapes /open-apis (Kimi P3)', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, tenant_access_token: 'tok', expire: 7200 }));
    vi.stubGlobal('fetch', fetchMock);
    const executor = createLarkRequestExecutor({ appId: 'cli_x', appSecret: 'secret', brand: 'feishu' });

    // The raw prefix passes, but new URL() resolves this to /oauth/v3/token —
    // outside the declared namespace — while the Bearer token would be attached.
    await expect(executor.requestJson({ path: '/open-apis/../oauth/v3/token' })).rejects.toThrow(/only \/open-apis/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects backslashes and encoded path separators', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, tenant_access_token: 'tok', expire: 7200 }));
    vi.stubGlobal('fetch', fetchMock);
    const executor = createLarkRequestExecutor({ appId: 'cli_x', appSecret: 'secret', brand: 'feishu' });

    for (const path of [
      '/open-apis/a\\..\\oauth/v3/token',
      '/open-apis/a%2fb',
      '/open-apis/a%5cb',
    ]) {
      await expect(executor.requestJson({ path })).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts a valid /open-apis path and sends it to the fixed OpenAPI origin', async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (String(input).includes('/tenant_access_token/')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok', expire: 7200 });
      }
      return jsonResponse({ code: 0, data: { ok: true } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const executor = createLarkRequestExecutor({ appId: 'cli_x', appSecret: 'secret', brand: 'feishu' });

    const result = await executor.requestJson<{ code: number; data?: { ok: boolean } }>({
      path: '/open-apis/some/thing',
      params: { a: '1' },
    });

    expect(result).toEqual({ code: 0, data: { ok: true } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(urls[1]).toBe('https://open.feishu.cn/open-apis/some/thing?a=1');
  });
});

describe('credentialPreparationError (dashboard scope wording, Kimi P3)', () => {
  it('labels a code:0 token-less envelope as unavailable for every direct source', () => {
    expect(credentialPreparationError({ ok: false, code: 0 })).toBe('tenant_access_token unavailable');
    expect(credentialPreparationError({ ok: false, code: 0, msg: '' })).toBe('tenant_access_token unavailable');
  });

  it('keeps non-zero platform codes as invalid credentials', () => {
    expect(credentialPreparationError({ ok: false, code: 99991663, msg: 'invalid app_secret' }))
      .toBe('invalid_credentials: code=99991663 msg=invalid app_secret');
  });

  it('returns undefined for a successful preparation', () => {
    expect(credentialPreparationError({ ok: true })).toBeUndefined();
  });
});
