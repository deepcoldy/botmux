/**
 * Doc-comment Lark client tests:
 *  - poller circuit breaker classification on real doc-comment error surfaces
 *  - subscribeDocFile user/tenant identity fallback
 *  - addCommentReaction / removeCommentReaction / driveApiCall identity & checkpoint boundaries
 *  - getDocComment / listDocComments paginated reply hydration and sorting
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = {
  fetch: vi.fn(),
  tenantRequest: vi.fn(),
  getTenantAccessToken: vi.fn(),
  resolveUserToken: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
};

vi.mock('../src/bot-registry.js', () => ({
  formatLarkError: vi.fn(),
  getAllBots: vi.fn(() => []),
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app-test', larkAppSecret: 'secret-test', brand: 'feishu' },
  })),
  getBotClient: vi.fn(() => ({
    tokenManager: { getTenantAccessToken: (...args: any[]) => mocks.getTenantAccessToken(...args) },
    request: async (payload: unknown, options?: { lark?: Record<PropertyKey, unknown> }) => {
      const hasPresetSdkToken = options?.lark
        && Reflect.ownKeys(options.lark).some(key => typeof key === 'symbol' && !!options.lark?.[key]);
      if (!hasPresetSdkToken) await mocks.getTenantAccessToken();
      return mocks.tenantRequest(payload, options);
    },
  })),
  loadBotConfigs: vi.fn(() => []),
}));

vi.mock('../src/utils/user-token.js', () => ({
  resolveUserToken: (...args: any[]) => mocks.resolveUserToken(...args),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: (...args: any[]) => mocks.info(...args),
    warn: (...args: any[]) => mocks.warn(...args),
  },
}));

import {
  __testOnly_driveApiCall,
  addCommentReaction,
  addCommentReactionChecked,
  DocSubscriptionPermissionError,
  getDocComment,
  listDocComments,
  MAX_COMMENT_PAGES,
  MAX_REPLY_PAGES,
  removeCommentReaction,
  subscribeDocFile,
} from '../src/im/lark/doc-comment.js';
import { UserTokenMissingError } from '../src/im/lark/client.js';
import { classifyLarkError } from '../src/im/lark/error-classify.js';
import { docCommentRepliesAfterCursor, latestDocCommentPollCursor } from '../src/core/doc-comment-poller.js';
import { ListenerCircuitBreaker } from '../src/services/listener-circuit-breaker.js';

const FILE = { fileToken: 'DocToken1234567890123456', fileType: 'docx' };
const COMMENT_ID = '7681622822925421500';
const REPLY_ID = '7681633934731430857';

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: vi.fn(async () => body),
  } as unknown as Response;
}

function bodyHangingResponse(init?: RequestInit): Response {
  const signal = init?.signal;
  return {
    status: 200,
    ok: true,
    json: () => new Promise((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('aborted'));
        return;
      }
      signal?.addEventListener('abort', () => {
        reject(signal.reason ?? new Error('aborted'));
      }, { once: true });
    }),
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('listDocComments real error surfaces open the circuit', () => {
  async function recordReadAttempt(cb: ListenerCircuitBreaker): Promise<'permanent' | 'transient'> {
    try {
      await listDocComments('app-test', FILE);
      cb.recordSuccess('f');
      return 'transient';
    } catch (err) {
      const classified = classifyLarkError(err);
      if (classified.classification === 'permanent') cb.recordPermanent('f');
      return classified.classification;
    }
  }

  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.resolveUserToken.mockReset().mockResolvedValue('user-token');
    mocks.getTenantAccessToken.mockReset().mockResolvedValue('tenant-token-live');
    mocks.tenantRequest.mockReset();
    vi.stubGlobal('fetch', mocks.fetch);
  });

  it('deleted document: DocProviderRejectedError (custom httpStatus field) is permanent and opens after 3 reads', async () => {
    mocks.tenantRequest.mockRejectedValue({ response: { status: 404, data: { code: 1254404 } } });
    mocks.fetch.mockResolvedValue(jsonResponse(404, { code: 1254404, msg: 'not found' }));
    const cb = new ListenerCircuitBreaker({ permanentThreshold: 3, probeIntervalMs: 1_000_000 });

    let caught: unknown;
    try { await listDocComments('app-test', FILE); } catch (e) { caught = e; }
    expect((caught as Error).name).toBe('DocProviderRejectedError');
    expect(classifyLarkError(caught).classification).toBe('permanent');

    expect(await recordReadAttempt(cb)).toBe('permanent');
    expect(await recordReadAttempt(cb)).toBe('permanent');
    expect(cb.stateFor('f')!.suspended).toBe(false);
    expect(await recordReadAttempt(cb)).toBe('permanent');
    expect(cb.stateFor('f')!.suspended).toBe(true);
  });

  it('revoked permission: UserTokenForbiddenError (larkCode 1069603 + httpStatus 403) is permanent', async () => {
    mocks.tenantRequest.mockResolvedValue({ code: 1069603, msg: 'forbidden' });
    mocks.fetch.mockResolvedValue(jsonResponse(403, { code: 1069603, msg: 'forbidden' }));

    let caught: unknown;
    try { await listDocComments('app-test', FILE); } catch (e) { caught = e; }
    expect(classifyLarkError(caught).classification).toBe('permanent');
  });

  it('rate limit on the same read path stays transient and never opens the circuit', async () => {
    mocks.tenantRequest.mockResolvedValue({ code: 99991400, msg: 'frequency limited' });
    mocks.fetch.mockResolvedValue(jsonResponse(429, { code: 99991400, msg: 'rate limited' }));
    const cb = new ListenerCircuitBreaker({ permanentThreshold: 3 });
    for (let i = 0; i < 5; i += 1) {
      expect(await recordReadAttempt(cb)).toBe('transient');
    }
    expect(cb.stateFor('f')).toBeUndefined();
  });
});

describe('subscribeDocFile identity fallback', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.resolveUserToken.mockReset().mockResolvedValue('user-token');
    mocks.getTenantAccessToken.mockReset().mockResolvedValue('tenant-token-live');
    mocks.tenantRequest.mockReset();
    vi.stubGlobal('fetch', mocks.fetch);
  });

  it('preserves user code 1069603 when tenant fallback also throws a generic 403', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse(403, { code: 1069603, msg: 'forbidden' }));
    mocks.tenantRequest.mockRejectedValue({
      response: { status: 403, data: null },
      message: 'Request failed with status code 403',
    });

    let caught: unknown;
    try {
      await subscribeDocFile('app-test', FILE);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DocSubscriptionPermissionError);
    expect(caught).toMatchObject({
      larkCode: 1069603,
      source: 'user',
      details: {
        source: 'user',
        userLarkMessage: 'forbidden',
        tenantHttpStatus: 403,
      },
    });
    expect(caught).not.toBeInstanceOf(UserTokenMissingError);
    expect(mocks.tenantRequest).toHaveBeenCalledOnce();
  });

  it.each([401, 429, 500])(
    'preserves tenant HTTP %s instead of replacing it with user code 1069603',
    async (status) => {
      const tenantError = {
        response: { status, data: null },
        message: `Request failed with status code ${status}`,
      };
      mocks.fetch.mockResolvedValue(jsonResponse(403, { code: 1069603, msg: 'forbidden' }));
      mocks.tenantRequest.mockRejectedValue(tenantError);

      await expect(subscribeDocFile('app-test', FILE)).rejects.toBe(tenantError);
    },
  );

  it('preserves a different tenant business error instead of replacing it with user code 1069603', async () => {
    const tenantError = {
      response: { status: 403, data: { code: 99991672, msg: 'tenant credential rejected' } },
      message: 'Request failed with status code 403',
    };
    mocks.fetch.mockResolvedValue(jsonResponse(403, { code: 1069603, msg: 'forbidden' }));
    mocks.tenantRequest.mockRejectedValue(tenantError);

    await expect(subscribeDocFile('app-test', FILE)).rejects.toBe(tenantError);
  });

  it('keeps tenant fallback success when user lacks document management permission', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse(403, { code: 1069603, msg: 'forbidden' }));
    mocks.tenantRequest.mockResolvedValue({ code: 0, msg: 'success', data: {} });

    await expect(subscribeDocFile('app-test', FILE)).resolves.toBeUndefined();
    expect(mocks.tenantRequest).toHaveBeenCalledOnce();
  });

  it('normalizes a tenant response body with code 1069603', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse(403, { code: 99991672, msg: 'user credential rejected' }));
    mocks.tenantRequest.mockResolvedValue({ code: 1069603, msg: 'tenant forbidden' });

    await expect(subscribeDocFile('app-test', FILE)).rejects.toMatchObject({
      name: 'DocSubscriptionPermissionError',
      larkCode: 1069603,
      source: 'tenant',
      details: {
        source: 'tenant',
        userLarkMessage: 'user credential rejected',
        tenantLarkMessage: 'tenant forbidden',
      },
    });
  });

  it('preserves a different tenant response body when user returned code 1069603', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse(403, { code: 1069603, msg: 'forbidden' }));
    mocks.tenantRequest.mockResolvedValue({ code: 99991672, msg: 'tenant credential rejected' });

    await expect(subscribeDocFile('app-test', FILE)).rejects.toThrow(
      'tenant credential rejected (code: 99991672)',
    );
  });

  it('normalizes an Axios-shaped tenant error with code 1069603', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse(403, { msg: 'user forbidden' }));
    mocks.tenantRequest.mockRejectedValue({
      response: { status: 403, data: { code: 1069603, msg: 'tenant forbidden' } },
    });

    await expect(subscribeDocFile('app-test', FILE)).rejects.toMatchObject({
      name: 'DocSubscriptionPermissionError',
      larkCode: 1069603,
      source: 'tenant',
      details: {
        source: 'tenant',
        userLarkMessage: 'user forbidden',
        tenantLarkMessage: 'tenant forbidden',
        tenantHttpStatus: 403,
      },
    });
  });

  it('records both identities when user and tenant each return code 1069603', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse(403, { code: 1069603, msg: 'user forbidden' }));
    mocks.tenantRequest.mockRejectedValue({
      response: { status: 403, data: { code: 1069603, msg: 'tenant forbidden' } },
    });

    await expect(subscribeDocFile('app-test', FILE)).rejects.toMatchObject({
      name: 'DocSubscriptionPermissionError',
      larkCode: 1069603,
      source: 'both',
      details: {
        source: 'both',
        userLarkMessage: 'user forbidden',
        tenantLarkMessage: 'tenant forbidden',
        tenantHttpStatus: 403,
      },
    });
  });

  it('falls back to tenant when user returns code 1069603 in a successful HTTP body', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse(200, { code: 1069603, msg: 'user forbidden' }));
    mocks.tenantRequest.mockResolvedValue({ code: 0, msg: 'success', data: {} });

    await expect(subscribeDocFile('app-test', FILE)).resolves.toBeUndefined();
    expect(mocks.tenantRequest).toHaveBeenCalledOnce();
  });

  it('does not hide user network or server failures behind tenant fallback', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse(500, { code: 999, msg: 'server error' }));

    await expect(subscribeDocFile('app-test', FILE)).rejects.toThrow('HTTP 500');
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
  });
});

describe('addCommentReaction / removeCommentReaction / driveApiCall identity boundaries', () => {
  beforeEach(() => {
    mocks.tenantRequest.mockReset();
    mocks.getTenantAccessToken.mockReset().mockResolvedValue('tenant-token-live');
    mocks.resolveUserToken.mockReset().mockResolvedValue('u-token-live');
  });

  it('tenantOnly: tenant 失败时不回退 user —— 一次 user 请求都不能发', async () => {
    mocks.tenantRequest.mockRejectedValue(new Error('bot 对该文档无权限'));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const id = await addCommentReaction('app-test', FILE, COMMENT_ID, REPLY_ID, 'ERROR', { tenantOnly: true });
    expect(id).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('tenantOnly: tenant 返回 code!=0 同样不回退 user', async () => {
    mocks.tenantRequest.mockResolvedValue({ code: 1069307, msg: 'no permission' });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const id = await addCommentReaction('app-test', FILE, COMMENT_ID, REPLY_ID, 'ERROR', { tenantOnly: true });
    expect(id).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('tenantOnly: tenant 成功时正常返回 reaction_id', async () => {
    mocks.tenantRequest.mockResolvedValue({ code: 0, data: { reaction_id: 'r-1' } });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const id = await addCommentReaction('app-test', FILE, COMMENT_ID, REPLY_ID, 'ERROR', { tenantOnly: true });
    expect(id).toBe('r-1');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.tenantRequest).toHaveBeenCalledTimes(1);
  });

  it('默认（Typing 路径）：tenant 失败仍回退 user，行为不变', async () => {
    mocks.tenantRequest.mockRejectedValue(new Error('bot 对该文档无权限'));
    const fetchSpy = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      json: async () => ({ code: 0, data: { reaction_id: 'r-user' } }),
    });
    vi.stubGlobal('fetch', fetchSpy);

    const id = await addCommentReaction('app-test', FILE, COMMENT_ID, REPLY_ID, 'Typing');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(id).toBe('r-user');
  });

  it('tenant 5xx 结果未知后 user 回退成功：标记身份不确定，清理需覆盖双身份', async () => {
    mocks.tenantRequest.mockRejectedValue({ response: { status: 500 } });
    const fetchSpy = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      json: async () => ({ code: 0, data: { reaction_id: 'r-user' } }),
    });
    vi.stubGlobal('fetch', fetchSpy);

    const result = await addCommentReactionChecked('app-test', FILE, COMMENT_ID, REPLY_ID, 'Typing');
    expect(result).toEqual({
      ok: true,
      reactionId: 'r-user',
      identity: 'user',
      identityUncertain: true,
    });
  });

  it('tenant 4xx 明确拒绝后 user 回退成功：不标记身份不确定', async () => {
    mocks.tenantRequest.mockRejectedValue({ response: { status: 403 } });
    const fetchSpy = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      json: async () => ({ code: 0, data: { reaction_id: 'r-user' } }),
    });
    vi.stubGlobal('fetch', fetchSpy);

    const result = await addCommentReactionChecked('app-test', FILE, COMMENT_ID, REPLY_ID, 'Typing');
    expect(result).toEqual({
      ok: true,
      reactionId: 'r-user',
      identity: 'user',
    });
  });

  it('driveApiCall 同时指定 userOnly 与 tenantOnly 时抛错，绝不静默降级', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: '/open-apis/drive/v1/whatever',
      userOnly: true,
      tenantOnly: true,
    })).rejects.toThrow(/互斥/);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
  });

  it('tenant token 获取失败发生在请求 checkpoint 之前', async () => {
    mocks.resolveUserToken.mockResolvedValue(null);
    const started = vi.fn();
    const notDelivered = vi.fn();
    mocks.getTenantAccessToken.mockRejectedValue(new Error('tenant token unavailable'));

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: '/open-apis/drive/v1/files/doc/comments/comment/replies',
      preferTenant: true,
      providerRequestStarted: started,
      providerRequestNotDelivered: notDelivered,
    })).rejects.toThrow('tenant token unavailable');

    expect(started).not.toHaveBeenCalled();
    expect(notDelivered).not.toHaveBeenCalled();
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
  });

  it('预取 tenant token 后 SDK request 不再二次获取 token', async () => {
    mocks.resolveUserToken.mockResolvedValue(null);
    const started = vi.fn();
    mocks.getTenantAccessToken
      .mockResolvedValueOnce('tenant-token-prefetched')
      .mockRejectedValueOnce(new Error('unexpected second token lookup'));
    mocks.tenantRequest.mockResolvedValue({ code: 0, data: {} });

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: '/open-apis/drive/v1/files/doc/comments/comment/replies',
      preferTenant: true,
      providerRequestStarted: started,
    })).resolves.toMatchObject({ code: 0 });

    expect(mocks.getTenantAccessToken).toHaveBeenCalledTimes(1);
    expect(started).toHaveBeenCalledTimes(1);
    expect(mocks.tenantRequest).toHaveBeenCalledTimes(1);
  });

  it('provider HTTP 5xx 不能证明请求未落地，保留未知 checkpoint', async () => {
    mocks.resolveUserToken.mockResolvedValue(null);
    const started = vi.fn();
    const notDelivered = vi.fn();
    mocks.tenantRequest.mockRejectedValue({ response: { status: 500 } });

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: '/open-apis/drive/v1/files/doc/comments/comment/replies',
      tenantOnly: true,
      providerRequestStarted: started,
      providerRequestNotDelivered: notDelivered,
    })).rejects.toMatchObject({ response: { status: 500 } });

    expect(started).toHaveBeenCalledTimes(1);
    expect(notDelivered).not.toHaveBeenCalled();
  });

  it('tenant-first 的 provider HTTP 5xx 不回退 user 发送', async () => {
    const started = vi.fn();
    const notDelivered = vi.fn();
    mocks.resolveUserToken.mockResolvedValue('user-token-live');
    mocks.tenantRequest.mockRejectedValue({ response: { status: 500 } });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: '/open-apis/drive/v1/files/doc/comments/comment/replies',
      preferTenant: true,
      providerRequestStarted: started,
      providerRequestNotDelivered: notDelivered,
    })).rejects.toMatchObject({ response: { status: 500 } });

    expect(started).toHaveBeenCalledTimes(1);
    expect(notDelivered).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('user provider HTTP 4xx 明确拒绝时清除 checkpoint', async () => {
    const started = vi.fn();
    const notDelivered = vi.fn();
    mocks.resolveUserToken.mockResolvedValue('user-token-live');
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 422,
      ok: false,
      json: async () => ({ code: 123, msg: 'invalid request' }),
    })));

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: '/open-apis/drive/v1/files/doc/comments/comment/replies',
      userOnly: true,
      providerRequestStarted: started,
      providerRequestNotDelivered: notDelivered,
    })).rejects.toThrow('HTTP 422');

    expect(started).toHaveBeenCalledTimes(1);
    expect(notDelivered).toHaveBeenCalledTimes(1);
  });

  it('addCommentReactionChecked: code=0 但响应体不带 reaction_id ⇒ ok=true', async () => {
    mocks.resolveUserToken.mockResolvedValue(null);
    mocks.tenantRequest.mockResolvedValue({ code: 0, data: {} });
    const res = await addCommentReactionChecked('app-test', FILE, COMMENT_ID, REPLY_ID, 'ERROR', { tenantOnly: true });
    expect(res).toEqual({ ok: true, reactionId: undefined, identity: 'tenant' });
  });

  it('addCommentReactionChecked: code=0 且带 reaction_id ⇒ ok=true 并透出 id', async () => {
    mocks.resolveUserToken.mockResolvedValue(null);
    mocks.tenantRequest.mockResolvedValue({ code: 0, data: { reaction_id: 'r-9' } });
    const res = await addCommentReactionChecked('app-test', FILE, COMMENT_ID, REPLY_ID, 'ERROR', { tenantOnly: true });
    expect(res).toEqual({ ok: true, reactionId: 'r-9', identity: 'tenant' });
  });

  it('addCommentReactionChecked: 请求抛错 ⇒ ok=false', async () => {
    mocks.resolveUserToken.mockResolvedValue(null);
    mocks.tenantRequest.mockRejectedValue(new Error('boom'));
    const res = await addCommentReactionChecked('app-test', FILE, COMMENT_ID, REPLY_ID, 'ERROR', { tenantOnly: true });
    expect(res.ok).toBe(false);
  });

  it('旧签名 addCommentReaction 行为不变（仍返回 reactionId | undefined）', async () => {
    mocks.resolveUserToken.mockResolvedValue(null);
    mocks.tenantRequest.mockResolvedValue({ code: 0, data: { reaction_id: 'r-legacy' } });
    await expect(addCommentReaction('app-test', FILE, COMMENT_ID, REPLY_ID, 'Typing')).resolves.toBe('r-legacy');
  });

  it('removeCommentReaction: tenant 创建的 Typing 用同一身份和 reaction_type 撤回', async () => {
    mocks.tenantRequest.mockResolvedValue({ code: 0, data: {} });
    await removeCommentReaction('app-test', FILE, COMMENT_ID, REPLY_ID, 'Typing', { identity: 'tenant' });
    expect(mocks.tenantRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: `/open-apis/drive/v2/files/${FILE.fileToken}/comments/reaction`,
        params: { file_type: FILE.fileType },
        data: { action: 'delete', reply_id: REPLY_ID, reaction_type: 'Typing' },
      }),
      undefined,
    );
  });

  it('removeCommentReaction: user fallback 创建的 Typing 用 user 身份撤回', async () => {
    mocks.tenantRequest.mockResolvedValue({ code: 0, data: {} });
    const fetchSpy = vi.fn().mockResolvedValue({ status: 200, ok: true, json: async () => ({ code: 0, data: {} }) });
    vi.stubGlobal('fetch', fetchSpy);

    await removeCommentReaction('app-test', FILE, COMMENT_ID, REPLY_ID, 'Typing', { identity: 'user' });
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(`/open-apis/drive/v2/files/${FILE.fileToken}/comments/reaction?file_type=docx`),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ action: 'delete', reply_id: REPLY_ID, reaction_type: 'Typing' }),
      }),
    );
  });

  it('removeCommentReaction: 旧持久化目标没有身份时同时清理 tenant 和 user', async () => {
    mocks.tenantRequest.mockResolvedValue({ code: 0, data: {} });
    const fetchSpy = vi.fn().mockResolvedValue({ status: 200, ok: true, json: async () => ({ code: 0, data: {} }) });
    vi.stubGlobal('fetch', fetchSpy);

    await removeCommentReaction('app-test', FILE, COMMENT_ID, REPLY_ID, 'Typing');
    expect(mocks.tenantRequest).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('getDocComment & listDocComments reply pagination and ordering', () => {
  function reply(id: string, text: string, createTime: number) {
    return {
      reply_id: id,
      user_id: 'ou_author',
      create_time: String(createTime),
      content: { elements: [{ text_run: { text } }] },
    };
  }

  function truncatedBatchQuery(replies: unknown[]) {
    return {
      code: 0,
      data: {
        items: [{
          comment_id: COMMENT_ID,
          is_whole: false,
          is_solved: false,
          quote: '  "grain": "product_id",',
          has_more: true,
          page_token: '7681631714111704022',
          reply_list: { replies },
        }],
      },
    };
  }

  function listResponse(items: unknown[]) {
    return { code: 0, data: { items, has_more: false } };
  }

  beforeEach(() => {
    mocks.tenantRequest.mockReset();
    mocks.getTenantAccessToken.mockReset().mockResolvedValue('tenant-token-live');
    mocks.resolveUserToken.mockReset().mockResolvedValue(null);
    mocks.warn.mockReset();
    mocks.info.mockReset();
  });

  it('has_more=true 时改用 /replies 端点拉全量，返回完整 thread', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    const all11 = Array.from({ length: 11 }, (_, i) => reply(`reply-${i + 1}`, `msg ${i + 1}`, 1788500000 + i + 1));
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments/batch_query')) return truncatedBatchQuery(first5);
      if (opts.url.includes(`/comments/${COMMENT_ID}/replies`)) return { code: 0, data: { items: all11, has_more: false } };
      throw new Error(`unexpected call ${opts.url}`);
    });

    const comment = await getDocComment('app-test', FILE, COMMENT_ID);
    expect(comment).not.toBeNull();
    expect(comment!.replies).toHaveLength(11);
    expect(comment!.replies.at(-1)!.replyId).toBe('reply-11');
    expect(comment!.hasMoreReplies).toBe(false);
    expect(comment!.quote).toBe('"grain": "product_id",');
    expect(comment!.isWhole).toBe(false);
  });

  it('/replies 自身分页时继续翻页直到 has_more=false', async () => {
    const page1 = [1, 2].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    const page2 = [3, 4].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments/batch_query')) return truncatedBatchQuery(page1);
      if (opts.url.includes('/replies')) {
        return opts.params?.page_token
          ? { code: 0, data: { items: page2, has_more: false } }
          : { code: 0, data: { items: page1, has_more: true, page_token: 'cursor-2' } };
      }
      throw new Error(`unexpected call ${opts.url}`);
    });

    const comment = await getDocComment('app-test', FILE, COMMENT_ID);
    expect(comment!.replies.map(r => r.replyId)).toEqual(['reply-1', 'reply-2', 'reply-3', 'reply-4']);
  });

  it('has_more=false 时不额外打 /replies', async () => {
    const replies = [reply('reply-1', 'only one', 1788500001)];
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments/batch_query')) {
        return { code: 0, data: { items: [{ comment_id: COMMENT_ID, has_more: false, reply_list: { replies } }] } };
      }
      throw new Error(`should not fetch replies: ${opts.url}`);
    });

    const comment = await getDocComment('app-test', FILE, COMMENT_ID);
    expect(comment!.replies).toHaveLength(1);
    expect(mocks.tenantRequest).toHaveBeenCalledTimes(1);
  });

  it('补全失败时退回截断结果并保留 hasMoreReplies 标记', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments/batch_query')) return truncatedBatchQuery(first5);
      throw new Error('replies endpoint down');
    });

    const comment = await getDocComment('app-test', FILE, COMMENT_ID);
    expect(comment!.replies).toHaveLength(5);
    expect(comment!.hasMoreReplies).toBe(true);
  });

  it('listDocComments 补全成功时把截断的评论补齐', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    const all11 = Array.from({ length: 11 }, (_, i) => reply(`reply-${i + 1}`, `msg ${i + 1}`, 1788500000 + i + 1));
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments')) return listResponse([{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: first5 } }]);
      if (opts.url.includes('/replies')) return { code: 0, data: { items: all11, has_more: false } };
      throw new Error(`unexpected ${opts.url}`);
    });

    const comments = await listDocComments('app-test', FILE);
    expect(comments).toHaveLength(1);
    expect(comments[0].replies).toHaveLength(11);
    expect(comments[0].hasMoreReplies).toBe(false);
  });

  it('listDocComments 补全失败时抛错，不返回截断结果', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments')) return listResponse([{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: first5 } }]);
      throw new Error('replies endpoint down');
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow();
  });

  it('回归：补全失败必须让整轮 poll 失败，而不是让游标基于 5 条回复推进', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    const all11 = Array.from({ length: 11 }, (_, i) => reply(`reply-${i + 1}`, `msg ${i + 1}`, 1788500000 + i + 1));

    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments')) return listResponse([{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: first5 } }]);
      if (opts.url.includes('/replies')) return { code: 0, data: { items: all11, has_more: false } };
      throw new Error(`unexpected ${opts.url}`);
    });
    const round1 = await listDocComments('app-test', FILE);
    const cursor = latestDocCommentPollCursor(round1)!;
    expect(cursor.replyId).toBe('reply-11');

    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments')) return listResponse([{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: first5 } }]);
      throw new Error('replies endpoint down');
    });
    await expect(listDocComments('app-test', FILE)).rejects.toThrow();

    const degraded = [{ ...round1[0], replies: round1[0].replies.slice(0, 5) }];
    expect(docCommentRepliesAfterCursor(degraded, cursor)).toHaveLength(0);
  });

  it('分页游标不推进时立即 fail-fast 抛错，不空打到页上限', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    let calls = 0;
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments')) return listResponse([{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: first5 } }]);
      calls++;
      return { code: 0, data: { items: [reply('reply-x', 'x', 1788500099)], has_more: true, page_token: 'stuck' } };
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/重复游标|游标未推进/);
    expect(calls).toBe(2);
  });

  it('回复分页返回环状 page_token (A -> B -> A) 时在第 3 页立即 fail-fast', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    let calls = 0;
    const tokens = ['cursor-a', 'cursor-b', 'cursor-a'];
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments')) return listResponse([{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: first5 } }]);
      const nextToken = tokens[calls] ?? 'cursor-a';
      calls++;
      return { code: 0, data: { items: [reply(`reply-${calls}`, `m${calls}`, 1788500000 + calls)], has_more: true, page_token: nextToken } };
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/重复游标|游标未推进/);
    expect(calls).toBe(3);
  });

  it('回复分页持续返回不同游标超过 MAX_REPLY_PAGES 时报错终止', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    let calls = 0;
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments')) return listResponse([{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: first5 } }]);
      calls++;
      return {
        code: 0,
        data: {
          items: [reply(`reply-${calls}`, `m${calls}`, 1788500000 + calls)],
          has_more: true,
          page_token: `unique-reply-cursor-${calls}`,
        },
      };
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/页上限/);
    expect(calls).toBe(MAX_REPLY_PAGES);
  });

  it('事件链路 getDocComment 遇到回复重复游标时同样 fail-fast 并降级保留截断结果', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    let calls = 0;
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments/batch_query')) return truncatedBatchQuery(first5);
      calls++;
      return { code: 0, data: { items: [reply('reply-x', 'x', 1788500099)], has_more: true, page_token: 'stuck' } };
    });

    const comment = await getDocComment('app-test', FILE, COMMENT_ID);
    expect(calls).toBe(2);
    expect(comment!.replies).toHaveLength(5);
    expect(comment!.hasMoreReplies).toBe(true);
  });

  it('listDocComments 外层分页遇到恒定 page_token 时立即 fail-fast', async () => {
    let calls = 0;
    mocks.tenantRequest.mockImplementation(async () => {
      calls++;
      return {
        code: 0,
        data: {
          items: [{ comment_id: `c-${calls}`, has_more: false, reply_list: { replies: [] } }],
          has_more: true,
          page_token: 'stuck-list-cursor',
        },
      };
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/重复游标|游标未推进/);
    expect(calls).toBe(2);
  });

  it('listDocComments 外层分页遇到环状 page_token (A -> B -> A) 时立即 fail-fast', async () => {
    let calls = 0;
    const tokens = ['list-a', 'list-b', 'list-a'];
    mocks.tenantRequest.mockImplementation(async () => {
      const nextToken = tokens[calls] ?? 'list-a';
      calls++;
      return {
        code: 0,
        data: {
          items: [{ comment_id: `c-${calls}`, has_more: false, reply_list: { replies: [] } }],
          has_more: true,
          page_token: nextToken,
        },
      };
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/重复游标|游标未推进/);
    expect(calls).toBe(3);
  });

  it('listDocComments 外层分页超过 MAX_COMMENT_PAGES 页上限时抛错停止', async () => {
    let calls = 0;
    mocks.tenantRequest.mockImplementation(async () => {
      calls++;
      return {
        code: 0,
        data: {
          items: [{ comment_id: `c-${calls}`, has_more: false, reply_list: { replies: [] } }],
          has_more: true,
          page_token: `list-cursor-${calls}`,
        },
      };
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/页上限/);
    expect(calls).toBe(MAX_COMMENT_PAGES);
  });

  it('listDocComments 恰好拉满 MAX_COMMENT_PAGES 页且末页 has_more=false 时正常返回', async () => {
    let calls = 0;
    mocks.tenantRequest.mockImplementation(async () => {
      calls++;
      const last = calls === MAX_COMMENT_PAGES;
      return {
        code: 0,
        data: {
          items: [{ comment_id: `c-${calls}`, has_more: false, reply_list: { replies: [] } }],
          has_more: !last,
          page_token: last ? undefined : `list-cursor-${calls}`,
        },
      };
    });

    const comments = await listDocComments('app-test', FILE);
    expect(calls).toBe(MAX_COMMENT_PAGES);
    expect(comments).toHaveLength(MAX_COMMENT_PAGES);
  });

  it('回归：/replies 返回空数组时轮询链路同样抛错，不走边路降级', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments')) return listResponse([{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: first5 } }]);
      if (opts.url.includes('/replies')) return { code: 0, data: { items: [], has_more: false } };
      throw new Error(`unexpected ${opts.url}`);
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/0 replies/);
  });

  it('事件链路对同样的空数组仍降级', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments/batch_query')) return truncatedBatchQuery(first5);
      if (opts.url.includes('/replies')) return { code: 0, data: { items: [], has_more: false } };
      throw new Error(`unexpected ${opts.url}`);
    });

    const comment = await getDocComment('app-test', FILE, COMMENT_ID);
    expect(comment!.replies).toHaveLength(5);
    expect(comment!.hasMoreReplies).toBe(true);
  });

  function hydrateWith(items: unknown[]) {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments/batch_query')) return truncatedBatchQuery(first5);
      if (opts.url.includes('/replies')) return { code: 0, data: { items, has_more: false } };
      throw new Error(`unexpected ${opts.url}`);
    });
    return getDocComment('app-test', FILE, COMMENT_ID);
  }

  it('端点若返回降序，补全结果仍是升序', async () => {
    const descending = [5, 4, 3, 2, 1].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    const comment = await hydrateWith(descending);
    expect(comment!.replies.map(r => r.replyId)).toEqual(['reply-1', 'reply-2', 'reply-3', 'reply-4', 'reply-5']);
  });

  it('create_time 同秒并列时按 replyId 数值序稳定排', async () => {
    const sameSecond = [
      { ...reply('7681633934731430857', 'c', 1788500001) },
      { ...reply('999', 'a', 1788500001) },
      { ...reply('7681622822946343898', 'b', 1788500001) },
    ];
    const comment = await hydrateWith(sameSecond);
    expect(comment!.replies.map(r => r.replyId)).toEqual([
      '999',
      '7681622822946343898',
      '7681633934731430857',
    ]);
  });

  it('正常拉完最后一页不会被误判成分页死循环', async () => {
    const first5 = [1, 2, 3, 4, 5].map(i => reply(`reply-${i}`, `msg ${i}`, 1788500000 + i));
    let page = 0;
    mocks.tenantRequest.mockImplementation(async (opts: any) => {
      if (opts.url.endsWith('/comments/batch_query')) return truncatedBatchQuery(first5);
      page++;
      const last = page >= 3;
      return {
        code: 0,
        data: {
          items: [reply(`reply-${page}`, `msg ${page}`, 1788500000 + page)],
          has_more: !last,
          page_token: last ? undefined : `cursor-${page}`,
        },
      };
    });
    const comment = await getDocComment('app-test', FILE, COMMENT_ID);
    expect(comment!.replies).toHaveLength(3);
    expect(comment!.hasMoreReplies).toBe(false);
  });
});

describe('fetchWithUserToken redirect & timeout guards', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.tenantRequest.mockReset();
    mocks.getTenantAccessToken.mockReset().mockResolvedValue('tenant-token-live');
    mocks.resolveUserToken.mockReset().mockResolvedValue('user-token-secret');
    vi.stubGlobal('fetch', mocks.fetch);
  });

  it('显式传 redirect: "error" 与 AbortSignal，禁止 3xx 跨站重定向泄露 Bearer Token', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse(200, { code: 0, data: { ok: true } }));

    const res = await __testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: '/open-apis/drive/v1/files/doc-1/comments',
      userOnly: true,
    });

    expect(res).toEqual({ code: 0, data: { ok: true } });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
  });

  it('网络挂起超过 timeoutMs 时通过 signal 中止请求，不锁死调用方', async () => {
    mocks.fetch.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      const sig = init?.signal;
      if (!sig) return;
      if (sig.aborted) {
        reject(sig.reason ?? new Error('aborted'));
        return;
      }
      sig.addEventListener('abort', () => {
        reject(sig.reason ?? new Error('aborted'));
      }, { once: true });
    }));

    const err = await __testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: '/open-apis/drive/v1/files/doc-1/comments',
      userOnly: true,
      timeoutMs: 25,
    }).catch(e => e);

    expect(err).toBeDefined();
    expect((err as { name?: string }).name).toBe('TimeoutError');
  });

  it('合并外部 AbortSignal：外部提前取消时立即中止请求', async () => {
    const controller = new AbortController();
    mocks.fetch.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      const sig = init?.signal;
      if (!sig) return;
      if (sig.aborted) {
        reject(sig.reason ?? new Error('aborted'));
        return;
      }
      sig.addEventListener('abort', () => {
        reject(sig.reason ?? new Error('aborted'));
      }, { once: true });
    }));

    const pending = __testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: '/open-apis/drive/v1/files/doc-1/comments',
      userOnly: true,
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    controller.abort(new Error('caller-cancelled'));

    await expect(pending).rejects.toThrow('caller-cancelled');
  });

  it('headers 已到达后 body 读取超时必须重抛，不能吞成空响应', async () => {
    mocks.fetch.mockImplementation(async (_url: string, init?: RequestInit) => bodyHangingResponse(init));

    const err = await __testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: '/open-apis/drive/v1/files/doc-1/comments',
      userOnly: true,
      timeoutMs: 25,
    }).catch(e => e);

    expect(err).toBeDefined();
    expect((err as { name?: string }).name).toBe('TimeoutError');
  });

  it('headers 已到达后外部取消 body 读取也必须传播取消原因', async () => {
    const controller = new AbortController();
    mocks.fetch.mockImplementation(async (_url: string, init?: RequestInit) => bodyHangingResponse(init));

    const pending = __testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: '/open-apis/drive/v1/files/doc-1/comments',
      userOnly: true,
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    controller.abort(new Error('body-read-cancelled'));

    await expect(pending).rejects.toThrow('body-read-cancelled');
  });

  it('reaction 接口在 body 读取中止后不能把空响应当成成功', async () => {
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) =>
      originalTimeout(ms === 30_000 ? 25 : ms));
    try {
      mocks.fetch.mockImplementation(async (_url: string, init?: RequestInit) => bodyHangingResponse(init));

      const result = await addCommentReactionChecked(
        'app-test',
        FILE,
        'comment-1',
        'reply-1',
        'Typing',
      );

      expect(result.ok).toBe(false);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('普通非 JSON 响应仍保留旧的空对象兼容行为', async () => {
    mocks.fetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    } as unknown as Response);

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: '/open-apis/drive/v1/files/doc-1/comments',
      userOnly: true,
    })).resolves.toEqual({});
  });

  it('遇到 3xx 重定向错误时不静默回退 tenant，直接抛错', async () => {
    mocks.fetch.mockRejectedValue(new TypeError('redirect mode is set to error'));

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: '/open-apis/drive/v1/files/doc-1/comments',
    })).rejects.toThrow('redirect mode is set to error');
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
  });

  it.each([0, -10, Number.NaN, Number.POSITIVE_INFINITY])(
    '非法 timeoutMs=%s 显式抛 RangeError',
    async (badTimeout) => {
      await expect(__testOnly_driveApiCall('app-test', {
        method: 'GET',
        path: '/open-apis/drive/v1/files/doc-1/comments',
        userOnly: true,
        timeoutMs: badTimeout,
      })).rejects.toThrow(RangeError);
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );
});
