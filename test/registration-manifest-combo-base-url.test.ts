import { afterEach, describe, expect, it, vi } from 'vitest';

// 组合回归（R12，Kimi R11 复审 6195283332 发现）：
// 同时配置 clientAssertion 与自定义 OpenAPI 基址时，assertion 换 token 的
// detached client 必须拿到同一个 openApiBaseUrl，否则 token 走官方域、
// scope 回读走私有网关，组合配置域不匹配。
const { createDetachedLarkClientMock } = vi.hoisted(() => ({
  createDetachedLarkClientMock: vi.fn(),
}));

vi.mock('../src/bot-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bot-registry.js')>();
  return { ...actual, createDetachedLarkClient: createDetachedLarkClientMock };
});

import { readRegistrationScopes } from '../src/setup/registration-manifest.js';

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('readRegistrationScopes 组合配置：clientAssertion + 自定义 OpenAPI 基址', () => {
  it('assertion detached client 与 scope 回读走同一自定义域', async () => {
    const baseUrl = 'https://open-api.example.com';
    createDetachedLarkClientMock.mockReturnValue({
      tokenManager: { getTenantAccessToken: vi.fn(async () => 'assert-token') },
    });
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/v6/scopes')) {
        return Response.json({
          code: 0,
          data: { scopes: [{ scope_name: 'scope:0', scope_type: 'tenant', grant_status: 1 }] },
        });
      }
      return Response.json({ code: 0 });
    });
    vi.stubGlobal('fetch', fetcher);

    const grants = await readRegistrationScopes(
      {
        appId: 'cli_combo',
        appSecret: 'secret',
        brand: 'feishu',
        openApiBaseUrl: baseUrl,
        clientAssertion: { command: 'printf', args: ['assertion'] },
      },
      { tenant: ['scope:0'], user: [] },
    );

    // ① assertion 换 token 的 detached client 必须收到同一个自定义基址
    expect(createDetachedLarkClientMock).toHaveBeenCalledTimes(1);
    const cfg = createDetachedLarkClientMock.mock.calls[0][0] as Record<string, unknown>;
    expect(cfg).toMatchObject({
      larkAppId: 'cli_combo',
      larkAppSecret: 'secret',
      brand: 'feishu',
      openApiBaseUrl: baseUrl,
      clientAssertion: { command: 'printf', args: ['assertion'] },
    });

    // ② scope 回读打到同一自定义域，且携带 assertion 换来的 token
    const scopeCall = fetcher.mock.calls.find(([url]) => String(url).includes('/v6/scopes'));
    expect(scopeCall).toBeDefined();
    expect(String(scopeCall![0])).toBe(`${baseUrl}/open-apis/application/v6/scopes`);
    expect(scopeCall![1]?.headers).toMatchObject({ Authorization: 'Bearer assert-token' });

    // ③ 回读结果按授权状态比对齐全
    expect(grants).toBeDefined();
    expect((grants as { missing?: { tenant: string[]; user: string[] } }).missing).toEqual({
      tenant: [],
      user: [],
    });
  });
});
