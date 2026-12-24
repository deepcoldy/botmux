import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockLarkGet = vi.fn();

vi.mock('../src/im/lark/lark-get.js', () => ({
  larkGet: (...args: any[]) => mockLarkGet(...args),
  larkRequestDeadline: () => undefined,
  LarkCallTimeoutError: class extends Error {},
  withLarkCallTimeout: <T>(p: Promise<T>) => p,
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/bot-registry.js', () => ({
  getBotClient: vi.fn(() => ({})),
  getBotUploadClient: vi.fn(() => ({})),
  createDetachedLarkClient: vi.fn(() => ({})),
  getBot: vi.fn(() => undefined),
  getAllBots: vi.fn(() => []),
}));

describe('resolveUnionIdFromOpenIdStrict 频控分类', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('裸 HTTP 429（响应体无业务 code）也归为频控码，保留结构化 code', async () => {
    mockLarkGet.mockRejectedValue(Object.assign(new Error('Request failed with status code 429'), {
      response: { status: 429, data: {} },
    }));
    const { resolveUnionIdFromOpenIdStrict } = await import('../src/im/lark/client.js');
    const result = await resolveUnionIdFromOpenIdStrict('cli_x', 'ou_user');
    expect(result.status).toBe('retryable');
    if (result.status !== 'retryable') throw new Error('expected retryable');
    expect(result.code).toBe(99991400);
  });

  it('HTTP 429 暴露在 error.status 而不是 response.status 时同样归类', async () => {
    mockLarkGet.mockRejectedValue(Object.assign(new Error('429'), { status: 429 }));
    const { resolveUnionIdFromOpenIdStrict } = await import('../src/im/lark/client.js');
    const result = await resolveUnionIdFromOpenIdStrict('cli_x', 'ou_user');
    expect(result).toMatchObject({ status: 'retryable', code: 99991400 });
  });

  it('业务码 99991400 仍原样保留', async () => {
    mockLarkGet.mockRejectedValue(Object.assign(new Error('rate'), { code: 99991400 }));
    const { resolveUnionIdFromOpenIdStrict } = await import('../src/im/lark/client.js');
    const result = await resolveUnionIdFromOpenIdStrict('cli_x', 'ou_user');
    expect(result).toMatchObject({ status: 'retryable', code: 99991400 });
  });

  it('普通网络错误不带 code / 429，保持无 code 的 retryable', async () => {
    mockLarkGet.mockRejectedValue(new Error('socket hang up'));
    const { resolveUnionIdFromOpenIdStrict } = await import('../src/im/lark/client.js');
    const result = await resolveUnionIdFromOpenIdStrict('cli_x', 'ou_user');
    expect(result.status).toBe('retryable');
    if (result.status === 'retryable') expect(result.code).toBeUndefined();
  });
});
