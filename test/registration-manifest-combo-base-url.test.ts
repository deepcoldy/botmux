import { afterEach, describe, expect, it, vi } from 'vitest';

// R13/R14 组合边界回归（Kimi R13 review 6195636799 闭合要求 #3）：
// clientAssertion + 非官方有效 OpenAPI 基址（含 env/用户/平台层）在 setup
// 回读入口必须抛出明确错误，不能被 registrationToken 的 token 失败
// catch 吞成 undefined。完整 oauthBaseUrl/aud 支持转 issue #4595。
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
  vi.unstubAllEnvs();
});

describe('readRegistrationScopes clientAssertion + custom base combo', () => {
  it('throws the actionable combo error for an explicit custom base instead of returning undefined', async () => {
    await expect(readRegistrationScopes(
      {
        appId: 'cli_combo',
        appSecret: 'secret',
        brand: 'feishu',
        openApiBaseUrl: 'https://open-api.example.com',
        clientAssertion: { command: 'printf', args: ['assertion'] },
      },
      { tenant: ['scope:0'], user: [] },
    )).rejects.toThrow(/clientAssertion.*自定义 OpenAPI 基址/);
    // 守卫在 token 交换/工厂之前，detached client 不应被构造。
    expect(createDetachedLarkClientMock).not.toHaveBeenCalled();
  });

  it('rejects an env-only custom origin even without a bot-level base', async () => {
    vi.stubEnv('BOTMUX_FEISHU_OPEN_API_BASE_URL', 'https://env-custom.example.com');
    await expect(readRegistrationScopes(
      {
        appId: 'cli_env_combo',
        appSecret: '',
        brand: 'feishu',
        clientAssertion: { command: 'printf', args: ['x'] },
      },
      { tenant: [], user: [] },
    )).rejects.toThrow(/clientAssertion.*自定义 OpenAPI 基址/);
    expect(createDetachedLarkClientMock).not.toHaveBeenCalled();
  });

  it('still resolves (undefined on token failure) for clientAssertion on the official domain', async () => {
    // 官方域是受支持路径：前置守卫放行，进入既有 token 交换失败 → undefined。
    const result = await readRegistrationScopes(
      {
        appId: 'cli_official_assert',
        appSecret: '',
        brand: 'feishu',
        clientAssertion: { command: 'printf', args: ['not-a-real-assertion'] },
      },
      { tenant: [], user: [] },
    );
    expect(result).toBeUndefined();
  }, 30_000);
});
