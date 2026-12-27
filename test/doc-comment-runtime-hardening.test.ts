/**
 * Runtime hardening behavioral tests for src/im/lark/doc-comment.ts:
 *  - Revocation fence isolation across preferTenant and default user-first paths
 *  - Checkpointed tenant/user delivery state machine (pre-request token failure vs unknown delivery)
 *  - Fail-closed replyToDocComment fallback (structured 1069302 / 4xx only, never 5xx/timeout/circular)
 *  - Bounded pagination and cyclic cursor detection for listDocComments and reply hydration
 *  - fetchWithUserToken timeout signal propagation and HTTP 200 non-JSON fail-closed guard
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = {
  fetch: vi.fn(),
  tenantRequest: vi.fn(),
  getTenantAccessToken: vi.fn(),
  resolveUserToken: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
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
    debug: (...args: any[]) => mocks.debug(...args),
    error: vi.fn(),
    info: (...args: any[]) => mocks.info(...args),
    warn: (...args: any[]) => mocks.warn(...args),
  },
}));

import {
  __testOnly_driveApiCall,
  addCommentReactionChecked,
  getDocComment,
  listDocComments,
  MAX_COMMENT_PAGES,
  replyToDocComment,
} from '../src/im/lark/doc-comment.js';
import { UserTokenMissingError } from '../src/im/lark/client.js';

const FILE = { fileToken: 'DocTokenHardening12345678', fileType: 'docx' };
const COMMENT_ID = '7681622822925421500';
const REPLY_ID = '7681633934731430857';

function textJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.tenantRequest.mockReset();
  mocks.getTenantAccessToken.mockReset().mockResolvedValue('tenant-token-live');
  mocks.resolveUserToken.mockReset().mockResolvedValue('user-token-live');
  mocks.warn.mockReset();
  mocks.info.mockReset();
  mocks.debug.mockReset();
  vi.stubGlobal('fetch', mocks.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('driveApiCall revocation fence isolation', () => {
  it('preferTenant without providerRequestStarted: aborts immediately when beforeProviderEffect throws without user fallback or unknown attempt', async () => {
    const attemptOutcomes: string[] = [];
    const identities: string[] = [];
    const fenceErr = new Error('origin-revoked-fence');

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v1/files/${FILE.fileToken}/comments/${COMMENT_ID}/replies`,
      preferTenant: true,
      beforeProviderEffect: () => { throw fenceErr; },
      providerTenantAttempt: outcome => { attemptOutcomes.push(outcome); },
      providerIdentityUsed: id => { identities.push(id); },
    })).rejects.toBe(fenceErr);

    expect(attemptOutcomes).toEqual([]);
    expect(identities).toEqual([]);
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
    expect(mocks.resolveUserToken).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('addCommentReactionChecked: revoked beforeProviderEffect aborts cleanly without user fallback or identityUncertain', async () => {
    const result = await addCommentReactionChecked(
      'app-test',
      FILE,
      COMMENT_ID,
      REPLY_ID,
      'Typing',
      {
        beforeProviderEffect: async () => {
          throw new Error('origin-revoked-reaction');
        },
      },
    );

    expect(result).toEqual({ ok: false, identityUncertain: undefined });
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
    expect(mocks.resolveUserToken).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('non-ledger replyToDocComment: revoked beforeProviderEffect aborts without user fallback or createDocComment fallback', async () => {
    const fenceErr = new Error('origin-revoked: 1069302 不允许回复');

    await expect(replyToDocComment(
      'app-test',
      FILE,
      COMMENT_ID,
      'test reply',
      undefined,
      { beforeProviderEffect: () => { throw fenceErr; } },
    )).rejects.toBe(fenceErr);

    expect(mocks.tenantRequest).not.toHaveBeenCalled();
    expect(mocks.resolveUserToken).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('preferTenant with providerRequestStarted: fence throwing after tenant token prefetch aborts before checkpoint and user fallback', async () => {
    let fenceCalls = 0;
    const started = vi.fn();
    const notDelivered = vi.fn();
    const attempt = vi.fn();
    const fenceErr = new Error('revoked-after-token-prefetch');

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v1/files/${FILE.fileToken}/comments/${COMMENT_ID}/replies`,
      preferTenant: true,
      beforeProviderEffect: () => {
        fenceCalls += 1;
        if (fenceCalls === 2) throw fenceErr;
      },
      providerRequestStarted: started,
      providerRequestNotDelivered: notDelivered,
      providerTenantAttempt: attempt,
    })).rejects.toBe(fenceErr);

    expect(fenceCalls).toBe(2);
    expect(mocks.getTenantAccessToken).toHaveBeenCalledTimes(1);
    expect(started).not.toHaveBeenCalled();
    expect(notDelivered).not.toHaveBeenCalled();
    expect(attempt).not.toHaveBeenCalled();
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('preferTenant with providerRequestStarted: authority error thrown by providerRequestStarted aborts without user fallback', async () => {
    const authorityErr = new Error('output_effect_authority_changed');
    const attempt = vi.fn();

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v1/files/${FILE.fileToken}/comments/${COMMENT_ID}/replies`,
      preferTenant: true,
      providerRequestStarted: () => { throw authorityErr; },
      providerTenantAttempt: attempt,
    })).rejects.toBe(authorityErr);

    expect(attempt).not.toHaveBeenCalled();
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('default user-first path: fence error thrown before user fetch aborts even if error resembles UserTokenMissingError', async () => {
    let fenceCalls = 0;
    const notDelivered = vi.fn();
    const fenceErr = new UserTokenMissingError('revoked-during-user-refresh');

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: `/open-apis/drive/v1/files/${FILE.fileToken}/comments`,
      beforeProviderEffect: () => {
        fenceCalls += 1;
        if (fenceCalls === 2) throw fenceErr;
      },
      providerRequestNotDelivered: notDelivered,
    })).rejects.toBe(fenceErr);

    expect(fenceCalls).toBe(2);
    expect(notDelivered).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
  });
});

describe('preferTenant checkpoint delivery state machine', () => {
  it('allows user fallback when getTenantAccessToken fails before providerRequestStarted', async () => {
    const started = vi.fn();
    const notDelivered = vi.fn();
    const attempts: string[] = [];
    const identities: string[] = [];

    mocks.getTenantAccessToken.mockRejectedValue(new Error('tenant token service down'));
    mocks.fetch.mockResolvedValue(textJsonResponse(200, { code: 0, data: { reply_id: 'r-user-1' } }));

    const res = await __testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v1/files/${FILE.fileToken}/comments/${COMMENT_ID}/replies`,
      preferTenant: true,
      providerRequestStarted: started,
      providerRequestNotDelivered: notDelivered,
      providerTenantAttempt: outcome => { attempts.push(outcome); },
      providerIdentityUsed: id => { identities.push(id); },
    });

    expect(res).toEqual({ code: 0, data: { reply_id: 'r-user-1' } });
    expect(attempts).toEqual(['rejected']);
    expect(identities).toEqual(['user']);
    expect(started).toHaveBeenCalledTimes(1);
    expect(notDelivered).not.toHaveBeenCalled();
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('allows user fallback when getTenantAccessToken returns empty token before providerRequestStarted', async () => {
    const started = vi.fn();
    const attempts: string[] = [];
    mocks.getTenantAccessToken.mockResolvedValue('');
    mocks.fetch.mockResolvedValue(textJsonResponse(200, { code: 0, data: { reply_id: 'r-user-2' } }));

    const res = await __testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v1/files/${FILE.fileToken}/comments/${COMMENT_ID}/replies`,
      preferTenant: true,
      providerRequestStarted: started,
      providerTenantAttempt: outcome => { attempts.push(outcome); },
    });

    expect(res).toEqual({ code: 0, data: { reply_id: 'r-user-2' } });
    expect(attempts).toEqual(['rejected']);
    expect(started).toHaveBeenCalledTimes(1);
    expect(mocks.tenantRequest).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('fails closed without calling user when tenant returns missing-code response after providerRequestStarted', async () => {
    for (const malformedResponse of [{}, undefined]) {
      mocks.fetch.mockReset();
      mocks.tenantRequest.mockReset().mockResolvedValue(malformedResponse);
      const started = vi.fn();
      const notDelivered = vi.fn();
      const attempts: string[] = [];

      await expect(__testOnly_driveApiCall('app-test', {
        method: 'POST',
        path: `/open-apis/drive/v1/files/${FILE.fileToken}/comments/${COMMENT_ID}/replies`,
        preferTenant: true,
        providerRequestStarted: started,
        providerRequestNotDelivered: notDelivered,
        providerTenantAttempt: outcome => { attempts.push(outcome); },
      })).rejects.toThrow(/缺少业务码/);

      expect(started).toHaveBeenCalledTimes(1);
      expect(notDelivered).not.toHaveBeenCalled();
      expect(attempts).toEqual(['unknown']);
      expect(mocks.fetch).not.toHaveBeenCalled();
    }
  });

  it('marks identityUncertain=true when uncheckpointed reaction tenant call returns missing-code object before user fallback', async () => {
    mocks.tenantRequest.mockResolvedValue({});
    mocks.fetch.mockResolvedValue(textJsonResponse(200, { code: 0, data: { reaction_id: 'r-u' } }));

    const res = await addCommentReactionChecked('app-test', FILE, COMMENT_ID, REPLY_ID, 'Typing');
    expect(res).toEqual({
      ok: true,
      reactionId: 'r-u',
      identity: 'user',
      identityUncertain: true,
    });
  });
});

describe('replyToDocComment fail-closed fallback and isReplyNotAllowed precision', () => {
  it('falls back to createDocComment on structured HTTP 200 code 1069302 response', async () => {
    const started = vi.fn();
    const notDelivered = vi.fn();

    mocks.tenantRequest.mockImplementation(async (payload: any) => {
      if (payload.url.endsWith('/replies')) return { code: 1069302, msg: 'comment cannot be replied' };
      if (payload.url.endsWith('/comments')) {
        return { code: 0, data: { comment_id: 'c-new-1', reply_list: { replies: [{ reply_id: 'r-new-1' }] } } };
      }
      throw new Error(`unexpected tenant call ${payload.url}`);
    });
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes('/replies')) return textJsonResponse(200, { code: 1069302, msg: 'comment cannot be replied' });
      throw new Error(`unexpected fetch call ${url}`);
    });

    const out = await replyToDocComment('app-test', FILE, COMMENT_ID, 'fallback answer', undefined, {
      providerRequestStarted: started,
      providerRequestNotDelivered: notDelivered,
    });

    expect(out).toEqual({ commentId: 'c-new-1', replyId: 'r-new-1' });
    // tenant /replies + user /replies both rejected (2 starts, 2 notDelivered), then tenant /comments succeeded (+1 start)
    expect(started).toHaveBeenCalledTimes(3);
    expect(notDelivered).toHaveBeenCalledTimes(2);
  });

  it('falls back to createDocComment on Node SDK AxiosError 4xx with response.data.code=1069302', async () => {
    const started = vi.fn();
    const notDelivered = vi.fn();

    mocks.tenantRequest.mockImplementation(async (payload: any) => {
      if (payload.url.endsWith('/replies')) {
        const axiosErr = Object.assign(new Error('Request failed with status code 400'), {
          response: { status: 400, data: { code: 1069302, msg: 'reply restricted' } },
        });
        throw axiosErr;
      }
      if (payload.url.endsWith('/comments')) {
        return { code: 0, data: { comment_id: 'c-axios', reply_list: { replies: [{ reply_id: 'r-axios' }] } } };
      }
      throw new Error(`unexpected tenant call ${payload.url}`);
    });
    mocks.fetch.mockResolvedValue(textJsonResponse(400, { code: 1069302, msg: 'reply restricted' }));

    const out = await replyToDocComment('app-test', FILE, COMMENT_ID, 'axios fallback', undefined, {
      providerRequestStarted: started,
      providerRequestNotDelivered: notDelivered,
    });

    expect(out).toEqual({ commentId: 'c-axios', replyId: 'r-axios' });
    expect(notDelivered).toHaveBeenCalledTimes(2);
    expect(started).toHaveBeenCalledTimes(3);
  });

  it('falls back to createDocComment on 4xx DocProviderRejectedError with structured larkMessage', async () => {
    mocks.tenantRequest.mockImplementation(async (payload: any) => {
      if (payload.url.endsWith('/replies')) {
        throw Object.assign(new Error('Request failed with status code 400'), {
          response: { status: 400, data: { code: 1069399, msg: 'this comment does not allow replies' } },
        });
      }
      if (payload.url.endsWith('/comments')) {
        return { code: 0, data: { comment_id: 'c-msg', reply_list: { replies: [{ reply_id: 'r-msg' }] } } };
      }
      throw new Error(`unexpected tenant call ${payload.url}`);
    });
    mocks.fetch.mockResolvedValue(textJsonResponse(400, { code: 1069399, msg: 'this comment does not allow replies' }));

    const out = await replyToDocComment('app-test', FILE, COMMENT_ID, 'msg fallback');
    expect(out).toEqual({ commentId: 'c-msg', replyId: 'r-msg' });
  });

  it('fails closed on HTTP 5xx error even when message and body contain 1069302 and restricted phrases', async () => {
    const started = vi.fn();
    const notDelivered = vi.fn();
    const serverErr = Object.assign(new Error('HTTP 502 log_id=1069302 不允许回复 does not allow replies'), {
      response: { status: 502, data: { code: 1069302, msg: '不允许回复 does not allow replies' } },
    });

    mocks.tenantRequest.mockImplementation(async (payload: any) => {
      if (payload.url.endsWith('/replies')) throw serverErr;
      throw new Error(`must not call ${payload.url}`);
    });

    await expect(replyToDocComment('app-test', FILE, COMMENT_ID, 'no duplicate', undefined, {
      providerRequestStarted: started,
      providerRequestNotDelivered: notDelivered,
    })).rejects.toBe(serverErr);

    expect(started).toHaveBeenCalledTimes(1);
    expect(notDelivered).not.toHaveBeenCalled();
    expect(mocks.tenantRequest).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('fails closed on timeout / network Error whose message echoes 1069302 or 不允许回复', async () => {
    const netErr = new Error('ETIMEDOUT trace=1069302 comment="此条评论不允许回复"');
    mocks.tenantRequest.mockImplementation(async (payload: any) => {
      if (payload.url.endsWith('/replies')) throw netErr;
      throw new Error(`must not call ${payload.url}`);
    });
    mocks.fetch.mockRejectedValue(netErr);

    await expect(replyToDocComment('app-test', FILE, COMMENT_ID, 'no duplicate')).rejects.toBe(netErr);
    expect(mocks.tenantRequest).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not fallback on 4xx error when only generic Error.message contains 1069302 or 不允许回复', async () => {
    const badParamErr = Object.assign(
      new Error('Request failed: log_id=1069302 echo="不允许回复"'),
      { response: { status: 400, data: { code: 99992402, msg: 'field validation failed' } } },
    );
    mocks.tenantRequest.mockImplementation(async (payload: any) => {
      if (payload.url.endsWith('/replies')) throw badParamErr;
      throw new Error(`must not call ${payload.url}`);
    });
    mocks.fetch.mockResolvedValue(textJsonResponse(400, { code: 99992402, msg: 'field validation failed' }));

    await expect(replyToDocComment('app-test', FILE, COMMENT_ID, 'no fallback')).rejects.toThrow('HTTP 400');
    expect(mocks.tenantRequest).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('handles circular error/response objects safely without crashing JSON.stringify or falling back', async () => {
    const circularErr: Record<string, unknown> = { status: 500, msg: '1069302 不允许回复' };
    circularErr.self = circularErr;
    mocks.tenantRequest.mockRejectedValue(circularErr);
    mocks.fetch.mockRejectedValue(circularErr);

    await expect(replyToDocComment('app-test', FILE, COMMENT_ID, 'circular safe')).rejects.toBe(circularErr);
    expect(mocks.tenantRequest).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('fails closed when HTTP 200 response lacks numeric code even if msg mentions 1069302', async () => {
    mocks.tenantRequest.mockResolvedValue({ code: 1069307, msg: 'no perm' });
    mocks.fetch.mockResolvedValue(textJsonResponse(200, { msg: '1069302 不允许回复' }));

    await expect(replyToDocComment('app-test', FILE, COMMENT_ID, 'missing code')).rejects.toThrow(/回复评论 失败/);
    expect(mocks.tenantRequest).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('bounded pagination and cursor cycle guards', () => {
  it('listDocComments fails fast on cyclic outer page_token and stops further requests', async () => {
    let calls = 0;
    const cursors = ['tok-1', 'tok-2', 'tok-1'];
    mocks.tenantRequest.mockImplementation(async () => {
      const next = cursors[calls] ?? 'tok-1';
      calls += 1;
      return {
        code: 0,
        data: {
          items: [{ comment_id: `c-${calls}`, has_more: false, reply_list: { replies: [] } }],
          has_more: true,
          page_token: next,
        },
      };
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/重复游标|游标未推进/);
    expect(calls).toBe(3);
  });

  it('listDocComments rejects once outer pagination exceeds MAX_COMMENT_PAGES', async () => {
    let calls = 0;
    mocks.tenantRequest.mockImplementation(async () => {
      calls += 1;
      return {
        code: 0,
        data: {
          items: [{ comment_id: `c-${calls}`, has_more: false, reply_list: { replies: [] } }],
          has_more: true,
          page_token: `outer-${calls}`,
        },
      };
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/页上限/);
    expect(calls).toBe(MAX_COMMENT_PAGES);
  });

  it('hydrateTruncatedReplies fails fast on constant page_token in both listDocComments and getDocComment', async () => {
    const truncatedReply = {
      reply_id: 'r-1',
      user_id: 'ou_u',
      create_time: '1788500001',
      content: { elements: [{ text_run: { text: 'hello' } }] },
    };

    let pollReplyCalls = 0;
    mocks.tenantRequest.mockImplementation(async (payload: any) => {
      if (payload.url.endsWith('/comments')) {
        return {
          code: 0,
          data: {
            items: [{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: [truncatedReply] } }],
            has_more: false,
          },
        };
      }
      pollReplyCalls += 1;
      return {
        code: 0,
        data: { items: [truncatedReply], has_more: true, page_token: 'repeat-token' },
      };
    });

    await expect(listDocComments('app-test', FILE)).rejects.toThrow(/重复游标|游标未推进/);
    expect(pollReplyCalls).toBe(2);

    let eventReplyCalls = 0;
    mocks.resolveUserToken.mockResolvedValue(null);
    mocks.tenantRequest.mockImplementation(async (payload: any) => {
      if (payload.url.endsWith('/comments/batch_query')) {
        return {
          code: 0,
          data: {
            items: [{ comment_id: COMMENT_ID, has_more: true, reply_list: { replies: [truncatedReply] } }],
          },
        };
      }
      eventReplyCalls += 1;
      return {
        code: 0,
        data: { items: [truncatedReply], has_more: true, page_token: 'repeat-token' },
      };
    });

    const degraded = await getDocComment('app-test', FILE, COMMENT_ID);
    expect(eventReplyCalls).toBe(2);
    expect(degraded?.hasMoreReplies).toBe(true);
    expect(degraded?.replies).toHaveLength(1);
  });
});

describe('fetchWithUserToken timeout and non-JSON 200 fail-closed guard', () => {
  it('passes AbortSignal timeout and rejects when user fetch hangs past timeoutMs', async () => {
    mocks.fetch.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      const sig = init?.signal;
      if (!sig) return;
      if (sig.aborted) {
        reject(sig.reason ?? new Error('aborted'));
        return;
      }
      sig.addEventListener('abort', () => reject(sig.reason ?? new Error('aborted')), { once: true });
    }));

    const err = await __testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: `/open-apis/drive/v1/files/${FILE.fileToken}/comments`,
      userOnly: true,
      timeoutMs: 25,
    }).catch(e => e);

    expect((err as { name?: string })?.name).toBe('TimeoutError');
    const [, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects HTTP 200 HTML error page instead of silently returning {}', async () => {
    mocks.fetch.mockResolvedValue(new Response('<html><body>502 Bad Gateway</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }));

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v2/files/${FILE.fileToken}/comments/reaction`,
      userOnly: true,
    })).rejects.toThrow(/非 JSON 响应/);
  });

  it('rejects HTTP 200 truncated JSON and non-object JSON payloads', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response('{"code":0,"data":', { status: 200 }));
    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v2/files/${FILE.fileToken}/comments/reaction`,
      userOnly: true,
    })).rejects.toThrow(/非 JSON 响应/);

    mocks.fetch.mockResolvedValueOnce(new Response('"plain-string"', { status: 200 }));
    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v2/files/${FILE.fileToken}/comments/reaction`,
      userOnly: true,
    })).rejects.toThrow(/非对象 JSON 响应/);
  });

  it('addCommentReactionChecked reports ok=false when user fallback receives HTTP 200 HTML error page', async () => {
    mocks.tenantRequest.mockResolvedValue({ code: 1069307, msg: 'no permission' });
    mocks.fetch.mockResolvedValue(new Response('<html>Gateway Error</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }));

    const result = await addCommentReactionChecked('app-test', FILE, COMMENT_ID, REPLY_ID, 'Typing');
    expect(result.ok).toBe(false);
  });

  it('still accepts genuinely empty HTTP 200 / 204 bodies as {}', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response('', { status: 200 }));
    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v2/files/${FILE.fileToken}/comments/reaction`,
      userOnly: true,
    })).resolves.toEqual({});

    mocks.fetch.mockResolvedValueOnce(new Response('   \n  ', { status: 200 }));
    await expect(__testOnly_driveApiCall('app-test', {
      method: 'POST',
      path: `/open-apis/drive/v2/files/${FILE.fileToken}/comments/reaction`,
      userOnly: true,
    })).resolves.toEqual({});
  });

  it('preserves HTTP 502 status classification when error response body is HTML', async () => {
    mocks.fetch.mockResolvedValue(new Response('<html>502 Bad Gateway</html>', {
      status: 502,
      headers: { 'content-type': 'text/html' },
    }));

    await expect(__testOnly_driveApiCall('app-test', {
      method: 'GET',
      path: `/open-apis/drive/v1/files/${FILE.fileToken}/comments`,
      userOnly: true,
    })).rejects.toMatchObject({
      name: 'DocProviderRejectedError',
      httpStatus: 502,
    });
  });
});
