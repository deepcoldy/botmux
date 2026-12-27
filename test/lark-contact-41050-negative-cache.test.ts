import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const requestMock = vi.fn();

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    constructor(public opts: Record<string, unknown>) {}
    request = requestMock;
  }
  return { Client: FakeClient, LoggerLevel: { fatal: 0 } };
});

import { registerBot } from '../src/bot-registry.js';
import {
  getUserProfileStrict,
  isHumanOpenId,
  resolveAllowedUsersWithMap,
  resolveUnionIdFromOpenId,
  resolveUnionIdFromOpenIdStrict,
  resolveUserUnionId,
} from '../src/im/lark/client.js';
import {
  CONTACT_NO_AUTHORITY_DEFAULT_TTL_MS,
  getContactAuthorityNegativeCacheSize,
  resetContactAuthorityNegativeCache,
} from '../src/im/lark/contact-authority-cache.js';

const APP_A = 'cli_client_neg_a';
const APP_B = 'cli_client_neg_b';

function axiosError(httpStatus: number, code?: number, msg = 'error'): Error {
  const err = new Error(`Request failed with status code ${httpStatus}`) as any;
  err.response = {
    status: httpStatus,
    data: code === undefined ? { msg } : { code, msg },
  };
  return err;
}

let seq = 0;
function freshOpenId(): string {
  return `ou_client_neg_${++seq}`;
}

describe('lark client contact/v3/users 41050 negative cache', () => {
  beforeEach(() => {
    requestMock.mockReset();
    resetContactAuthorityNegativeCache();
    registerBot({ larkAppId: APP_A, larkAppSecret: 's', cliId: 'claude-code' });
    registerBot({ larkAppId: APP_B, larkAppSecret: 's', cliId: 'claude-code' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetContactAuthorityNegativeCache();
  });

  it('negative-caches 41050 (thrown and body) in resolveUnionIdFromOpenId and recovers after TTL', async () => {
    const id = freshOpenId();
    const t0 = 30_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    requestMock
      .mockRejectedValueOnce(axiosError(400, 41050, 'no user authority error'))
      .mockResolvedValueOnce({ code: 0, data: { user: { union_id: 'on_recovered' } } });

    expect(await resolveUnionIdFromOpenId(APP_A, id)).toBeNull();
    expect(await resolveUnionIdFromOpenId(APP_A, id)).toBeNull();
    expect(requestMock).toHaveBeenCalledTimes(1);

    nowSpy.mockReturnValue(t0 + CONTACT_NO_AUTHORITY_DEFAULT_TTL_MS + 1);
    expect(await resolveUnionIdFromOpenId(APP_A, id)).toBe('on_recovered');
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(getContactAuthorityNegativeCacheSize()).toBe(0);

    // Body-shaped 41050 on another id also negative-caches.
    const id2 = freshOpenId();
    requestMock.mockResolvedValue({ code: 41050, msg: 'no user authority error' });
    expect(await resolveUnionIdFromOpenId(APP_A, id2)).toBeNull();
    expect(await resolveUnionIdFromOpenId(APP_A, id2)).toBeNull();
    expect(requestMock).toHaveBeenCalledTimes(3);
  });

  it('negative-caches 41050 in isHumanOpenId and resolveUserUnionId and shares hits across helpers', async () => {
    const id = freshOpenId();
    requestMock.mockRejectedValue(axiosError(400, 41050, 'no user authority error'));

    // First call hits 41050 via resolveUnionIdFromOpenId.
    expect(await resolveUnionIdFromOpenId(APP_A, id)).toBeNull();
    expect(requestMock).toHaveBeenCalledTimes(1);

    // Other best-effort helpers for the same (app, open_id) skip HTTP completely.
    expect(await isHumanOpenId(APP_A, id)).toBe(false);
    expect(await resolveUserUnionId(APP_A, id)).toEqual({});
    expect(await getUserProfileStrict(APP_A, id)).toEqual({ status: 'not_visible' });
    expect(requestMock).toHaveBeenCalledTimes(1);

    // Different app is NOT affected.
    requestMock.mockResolvedValueOnce({ code: 0, data: { user: { union_id: 'on_app_b', name: 'Bob' } } });
    expect(await resolveUserUnionId(APP_B, id)).toEqual({ unionId: 'on_app_b', name: 'Bob' });
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('does not negative-cache transient errors in resolveUnionIdFromOpenId, isHumanOpenId, or resolveUserUnionId', async () => {
    const id = freshOpenId();
    requestMock
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockRejectedValueOnce(axiosError(500, 40003))
      .mockRejectedValueOnce(axiosError(429, 99991400))
      .mockResolvedValueOnce({ code: 0, data: { user: { union_id: 'on_ok', name: 'Ok' } } });

    expect(await resolveUnionIdFromOpenId(APP_A, id)).toBeNull();
    expect(await isHumanOpenId(APP_A, id)).toBe(false);
    expect(await resolveUserUnionId(APP_A, id)).toEqual({});
    expect(getContactAuthorityNegativeCacheSize()).toBe(0);

    expect(await resolveUserUnionId(APP_A, id)).toEqual({ unionId: 'on_ok', name: 'Ok' });
    expect(requestMock).toHaveBeenCalledTimes(4);
  });

  it('allows getUserProfileStrict({ useCache: false }) and strict/allowlist paths to probe live', async () => {
    const id = freshOpenId();
    requestMock.mockRejectedValueOnce(axiosError(400, 41050, 'no user authority error'));
    expect(await isHumanOpenId(APP_A, id)).toBe(false);
    expect(requestMock).toHaveBeenCalledTimes(1);

    // Strict durable admission path still hits API live.
    requestMock.mockResolvedValueOnce({ code: 0, data: { user: { union_id: 'on_strict' } } });
    expect(await resolveUnionIdFromOpenIdStrict(APP_A, id)).toEqual({
      status: 'resolved',
      unionId: 'on_strict',
    });
    expect(requestMock).toHaveBeenCalledTimes(2);

    // Explicit useCache: false live probe bypasses negative cache and clears it on success.
    requestMock.mockResolvedValueOnce({ code: 0, data: { user: { name: 'Live User' } } });
    expect(await getUserProfileStrict(APP_A, id, 'open_id', undefined, { useCache: false })).toEqual({
      status: 'ok',
      profile: { name: 'Live User', avatarUrl: undefined },
    });
    expect(requestMock).toHaveBeenCalledTimes(3);
    expect(getContactAuthorityNegativeCacheSize()).toBe(0);

    // Allowlist hot-apply verification for literal ou_ also probes live even when cached.
    requestMock.mockRejectedValueOnce(axiosError(400, 41050, 'no user authority error'));
    expect(await isHumanOpenId(APP_A, id)).toBe(false);
    expect(requestMock).toHaveBeenCalledTimes(4);

    requestMock.mockResolvedValueOnce({ code: 0, data: { user: { open_id: id } } });
    const allowRes = await resolveAllowedUsersWithMap(APP_A, [id]);
    expect(allowRes.resolved).toEqual([id]);
    expect(requestMock).toHaveBeenCalledTimes(5);
  });
});
