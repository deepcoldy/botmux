import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CONTACT_NO_AUTHORITY_DEFAULT_MAX_ENTRIES,
  CONTACT_NO_AUTHORITY_DEFAULT_TTL_MS,
  ContactAuthorityNegativeCache,
  getContactAuthorityNegativeCacheSize,
  isContactNoAuthorityCode,
  isContactNoAuthorityError,
  resetContactAuthorityNegativeCache,
} from '../src/im/lark/contact-authority-cache.js';
import { structuredLarkCode } from '../src/im/lark/lark-errors.js';

const larkGet = vi.fn();
const getMessageDetail = vi.fn();
const loggerDebug = vi.fn();
const loggerWarn = vi.fn();
const loggerInfo = vi.fn();

vi.mock('../src/bot-registry.js', () => ({
  getBotClient: () => ({}),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: {
    debug: (...args: unknown[]) => loggerDebug(...args),
    warn: (...args: unknown[]) => loggerWarn(...args),
    info: (...args: unknown[]) => loggerInfo(...args),
  },
}));

vi.mock('../src/im/lark/client.js', () => ({
  larkGet: (...args: unknown[]) => larkGet(...args),
  getMessageDetail: (...args: unknown[]) => getMessageDetail(...args),
  getLarkErrorCode: structuredLarkCode,
}));

import {
  flushIdentityCacheSync,
  learnFromMentions,
  recordIdentity,
  resolveName,
  resolveSender,
  resolveVerifiedUserIdentity,
} from '../src/im/lark/identity-cache.js';

function axiosError(httpStatus: number, code?: number, msg = 'error'): Error {
  const err = new Error(`Request failed with status code ${httpStatus}`) as any;
  err.response = {
    status: httpStatus,
    data: code === undefined ? { msg } : { code, msg },
  };
  return err;
}

describe('ContactAuthorityNegativeCache', () => {
  it('enforces TTL expiry and treats clock rollback (now < expiresAt - ttl) as expired', () => {
    const cache = new ContactAuthorityNegativeCache({ ttlMs: 10_000, maxEntries: 16 });
    const t0 = 1_000_000;

    expect(cache.record('cli_a', 'open_id', 'ou_1', undefined, t0)).toBe(true);
    // Recording again while still valid refreshes LRU without claiming first-hit.
    expect(cache.record('cli_a', 'open_id', 'ou_1', undefined, t0 + 100)).toBe(false);
    expect(cache.has('cli_a', 'open_id', 'ou_1', t0 + 100)).toBe(true);
    expect(cache.has('cli_a', 'open_id', 'ou_1', t0 + 10_099)).toBe(true);

    // Clock rollback prior to the recording timestamp must expire the entry.
    expect(cache.has('cli_a', 'open_id', 'ou_1', t0 + 99)).toBe(false);
    expect(cache.size).toBe(0);

    // Re-record and verify exact upper-bound expiry.
    expect(cache.record('cli_a', 'open_id', 'ou_1', undefined, t0)).toBe(true);
    expect(cache.has('cli_a', 'open_id', 'ou_1', t0 + 9_999)).toBe(true);
    expect(cache.has('cli_a', 'open_id', 'ou_1', t0 + 10_000)).toBe(false);
    expect(cache.size).toBe(0);
  });

  it('evicts least-recently-used entries when capacity cap is reached', () => {
    const cache = new ContactAuthorityNegativeCache({ ttlMs: 60_000, maxEntries: 3 });
    const t0 = 5_000_000;

    cache.record('cli_cap', 'open_id', 'ou_1', undefined, t0);
    cache.record('cli_cap', 'open_id', 'ou_2', undefined, t0);
    cache.record('cli_cap', 'open_id', 'ou_3', undefined, t0);
    expect(cache.size).toBe(3);

    // Touch ou_1 so ou_2 becomes least-recently-used.
    expect(cache.has('cli_cap', 'open_id', 'ou_1', t0 + 1)).toBe(true);

    cache.record('cli_cap', 'open_id', 'ou_4', undefined, t0 + 2);
    expect(cache.size).toBe(3);
    expect(cache.has('cli_cap', 'open_id', 'ou_2', t0 + 3)).toBe(false);
    expect(cache.has('cli_cap', 'open_id', 'ou_1', t0 + 3)).toBe(true);
    expect(cache.has('cli_cap', 'open_id', 'ou_3', t0 + 3)).toBe(true);
    expect(cache.has('cli_cap', 'open_id', 'ou_4', t0 + 3)).toBe(true);
  });

  it('isolates entries across larkAppId, idType, and id', () => {
    const cache = new ContactAuthorityNegativeCache({ ttlMs: 60_000, maxEntries: 16 });
    const t0 = 2_000_000;

    cache.record('cli_app_1', 'open_id', 'ou_same', undefined, t0);
    expect(cache.has('cli_app_1', 'open_id', 'ou_same', t0 + 1)).toBe(true);
    expect(cache.has('cli_app_2', 'open_id', 'ou_same', t0 + 1)).toBe(false);
    expect(cache.has('cli_app_1', 'union_id', 'ou_same', t0 + 1)).toBe(false);
    expect(cache.has('cli_app_1', 'open_id', 'ou_other', t0 + 1)).toBe(false);
  });

  it('strictly classifies only code 41050 as no-authority', () => {
    expect(isContactNoAuthorityCode(41050)).toBe(true);
    expect(isContactNoAuthorityCode('41050')).toBe(false);
    expect(isContactNoAuthorityCode(99991672)).toBe(false);
    expect(isContactNoAuthorityCode(99991400)).toBe(false);
    expect(isContactNoAuthorityCode(41012)).toBe(false);
    expect(isContactNoAuthorityCode(40003)).toBe(false);
    expect(isContactNoAuthorityCode(undefined)).toBe(false);

    expect(isContactNoAuthorityError(axiosError(400, 41050, 'no user authority error'))).toBe(true);
    expect(isContactNoAuthorityError(Object.assign(new Error('denied'), { code: 41050 }))).toBe(true);
    expect(isContactNoAuthorityError(axiosError(500, 40003))).toBe(false);
    expect(isContactNoAuthorityError(axiosError(429, 99991400))).toBe(false);
    expect(isContactNoAuthorityError(axiosError(429))).toBe(false);
    expect(isContactNoAuthorityError(new Error('socket hang up'))).toBe(false);
  });

  it('bounds the default singleton cache at its configured cap', () => {
    const cache = new ContactAuthorityNegativeCache();
    const t0 = 9_000_000;
    for (let i = 0; i < CONTACT_NO_AUTHORITY_DEFAULT_MAX_ENTRIES + 25; i++) {
      cache.record('cli_bound', 'open_id', `ou_${i}`, undefined, t0 + i);
    }
    expect(cache.size).toBe(CONTACT_NO_AUTHORITY_DEFAULT_MAX_ENTRIES);
    expect(cache.has('cli_bound', 'open_id', 'ou_0', t0 + 5000)).toBe(false);
    expect(
      cache.has('cli_bound', 'open_id', `ou_${CONTACT_NO_AUTHORITY_DEFAULT_MAX_ENTRIES + 24}`, t0 + 5000),
    ).toBe(true);
  });
});

describe('identity-cache 41050 negative cache behavior', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-identity-neg-'));
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    larkGet.mockReset();
    getMessageDetail.mockReset();
    loggerDebug.mockReset();
    loggerWarn.mockReset();
    loggerInfo.mockReset();
    resetContactAuthorityNegativeCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    flushIdentityCacheSync();
    resetContactAuthorityNegativeCache();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('caches 41050 from response body and skips repeat contact API calls while falling back to message.get', async () => {
    larkGet.mockResolvedValue({ code: 41050, msg: 'no user authority error' });
    getMessageDetail.mockResolvedValue({
      items: [{ sender: { sender_name: 'Fallback User' } }],
    });

    const first = await resolveSender('cli_neg_body', 'ou_hidden_body', 'user', { messageId: 'om_1' });
    expect(first).toMatchObject({ openId: 'ou_hidden_body', type: 'user', name: 'Fallback User', email: undefined });
    expect(larkGet).toHaveBeenCalledTimes(1);
    expect(getMessageDetail).toHaveBeenCalledTimes(1);

    // Subsequent turns for the same user still lack contactResolvedAt, but must
    // skip contact/v3/users completely and keep returning the cached display name.
    const second = await resolveSender('cli_neg_body', 'ou_hidden_body', 'user', { messageId: 'om_2' });
    const third = await resolveSender('cli_neg_body', 'ou_hidden_body', 'user', { messageId: 'om_3' });
    expect(second).toMatchObject({ openId: 'ou_hidden_body', type: 'user', name: 'Fallback User' });
    expect(third).toMatchObject({ openId: 'ou_hidden_body', type: 'user', name: 'Fallback User' });
    expect(larkGet).toHaveBeenCalledTimes(1);
    expect(getMessageDetail).toHaveBeenCalledTimes(1);
    // Only logged once when first cached, never spammed on subsequent hits.
    const negLogs = loggerDebug.mock.calls.filter(args => String(args[0]).includes('41050'));
    expect(negLogs).toHaveLength(1);
  });

  it('caches 41050 thrown as AxiosError (HTTP 400 + err.response.data.code=41050) and top-level err.code=41050', async () => {
    larkGet.mockRejectedValue(axiosError(400, 41050, 'no user authority error'));

    expect(await resolveName('cli_neg_throw', 'ou_hidden_axios')).toBeUndefined();
    expect(await resolveName('cli_neg_throw', 'ou_hidden_axios')).toBeUndefined();
    expect(await resolveSender('cli_neg_throw', 'ou_hidden_axios', 'user')).toMatchObject({
      openId: 'ou_hidden_axios',
      type: 'user',
      name: undefined,
    });
    expect(larkGet).toHaveBeenCalledTimes(1);
    expect(getContactAuthorityNegativeCacheSize()).toBe(1);

    // Also handle SDK/custom errors with top-level numeric code=41050.
    larkGet.mockRejectedValue(Object.assign(new Error('no user authority error'), { code: 41050 }));
    expect(await resolveName('cli_neg_throw', 'ou_hidden_topcode')).toBeUndefined();
    expect(await resolveName('cli_neg_throw', 'ou_hidden_topcode')).toBeUndefined();
    expect(larkGet).toHaveBeenCalledTimes(2);
  });

  it('re-queries contact API after TTL expires and recovers automatically when permission is granted', async () => {
    const t0 = 10_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    larkGet
      .mockRejectedValueOnce(axiosError(400, 41050, 'no user authority error'))
      .mockResolvedValueOnce({
        code: 0,
        data: { user: { name: 'Recovered User', email: 'recovered@example.com' } },
      });

    expect(await resolveName('cli_neg_ttl', 'ou_recover')).toBeUndefined();
    expect(larkGet).toHaveBeenCalledTimes(1);

    // Still inside 1h TTL → suppressed, zero API calls.
    nowSpy.mockReturnValue(t0 + CONTACT_NO_AUTHORITY_DEFAULT_TTL_MS - 1);
    expect(await resolveName('cli_neg_ttl', 'ou_recover')).toBeUndefined();
    expect(larkGet).toHaveBeenCalledTimes(1);

    // Past 1h TTL → re-queries API and caches the recovered profile.
    nowSpy.mockReturnValue(t0 + CONTACT_NO_AUTHORITY_DEFAULT_TTL_MS + 1);
    const recovered = await resolveSender('cli_neg_ttl', 'ou_recover', 'user');
    expect(recovered).toMatchObject({
      openId: 'ou_recover',
      type: 'user',
      name: 'Recovered User',
      email: 'recovered@example.com',
    });
    expect(larkGet).toHaveBeenCalledTimes(2);
    expect(getContactAuthorityNegativeCacheSize()).toBe(0);
  });

  it('treats wall-clock rollback as expired and re-queries contact API', async () => {
    const t0 = 20_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    larkGet
      .mockRejectedValueOnce(axiosError(400, 41050, 'no user authority error'))
      .mockResolvedValueOnce({
        code: 0,
        data: { user: { name: 'After Rollback' } },
      });

    expect(await resolveName('cli_neg_rollback', 'ou_rollback')).toBeUndefined();
    expect(larkGet).toHaveBeenCalledTimes(1);

    // Wall clock steps backwards before t0.
    nowSpy.mockReturnValue(t0 - 5_000);
    expect(await resolveName('cli_neg_rollback', 'ou_rollback')).toBe('After Rollback');
    expect(larkGet).toHaveBeenCalledTimes(2);
  });

  it('never negative-caches transient network, 5xx, or 429 errors so subsequent calls retry', async () => {
    larkGet
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockRejectedValueOnce(axiosError(500, 40003, 'internal error'))
      .mockRejectedValueOnce(axiosError(429, 99991400, 'frequency limited'))
      .mockRejectedValueOnce(axiosError(429, undefined, 'too many requests'))
      .mockResolvedValueOnce({ code: 500, msg: 'server error' })
      .mockResolvedValueOnce({ code: 99991400, msg: 'rate limited' })
      .mockResolvedValueOnce({ code: 0, data: { user: { name: 'Retry Success', email: 'retry@example.com' } } });

    for (let i = 0; i < 6; i++) {
      expect(await resolveName('cli_neg_transient', 'ou_transient')).toBeUndefined();
    }
    expect(getContactAuthorityNegativeCacheSize()).toBe(0);

    const recovered = await resolveSender('cli_neg_transient', 'ou_transient', 'user');
    expect(recovered).toMatchObject({ name: 'Retry Success', email: 'retry@example.com' });
    expect(larkGet).toHaveBeenCalledTimes(7);
  });

  it('isolates 41050 negative cache across different larkAppId and openId values', async () => {
    larkGet.mockImplementation(async (_client: unknown, url: string) => {
      if (url.includes('ou_hidden_iso')) {
        throw axiosError(400, 41050, 'no user authority error');
      }
      return { code: 0, data: { user: { name: 'Visible Peer' } } };
    });

    expect(await resolveName('cli_iso_a', 'ou_hidden_iso')).toBeUndefined();
    expect(await resolveName('cli_iso_a', 'ou_hidden_iso')).toBeUndefined();
    expect(larkGet).toHaveBeenCalledTimes(1);

    // Different openId in same app still queries API.
    expect(await resolveName('cli_iso_a', 'ou_visible_iso')).toBe('Visible Peer');
    expect(larkGet).toHaveBeenCalledTimes(2);

    // Same openId in different app still queries API.
    larkGet.mockResolvedValueOnce({ code: 0, data: { user: { name: 'Visible In App B' } } });
    expect(await resolveName('cli_iso_b', 'ou_hidden_iso')).toBe('Visible In App B');
    expect(larkGet).toHaveBeenCalledTimes(3);
  });

  it('preserves name/email populated by recordIdentity or mentions even while 41050 is cached', async () => {
    larkGet.mockRejectedValue(axiosError(400, 41050, 'no user authority error'));

    expect(await resolveName('cli_neg_mention', 'ou_mentioned')).toBeUndefined();
    expect(larkGet).toHaveBeenCalledTimes(1);

    learnFromMentions('cli_neg_mention', [{ openId: 'ou_mentioned', name: 'Mention Name' }]);
    recordIdentity('cli_neg_mention', {
      openId: 'ou_mentioned',
      email: 'mention@example.com',
      source: 'mention',
    });

    const sender = await resolveSender('cli_neg_mention', 'ou_mentioned', 'user');
    expect(sender).toMatchObject({
      openId: 'ou_mentioned',
      type: 'user',
      name: 'Mention Name',
      email: 'mention@example.com',
    });
    expect(await resolveName('cli_neg_mention', 'ou_mentioned')).toBe('Mention Name');
    expect(larkGet).toHaveBeenCalledTimes(1);
  });

  it('keeps strict resolveVerifiedUserIdentity live and clears negative cache when it succeeds', async () => {
    larkGet.mockRejectedValueOnce(axiosError(400, 41050, 'no user authority error'));
    expect(await resolveName('cli_neg_strict', 'ou_strict_live')).toBeUndefined();
    expect(larkGet).toHaveBeenCalledTimes(1);
    expect(getContactAuthorityNegativeCacheSize()).toBe(1);

    // Strict check must still hit the contact API directly (never short-circuited).
    larkGet.mockResolvedValueOnce({
      code: 0,
      data: { user: { name: 'Strict User', enterprise_email: 'strict@example.com' } },
    });
    const verified = await resolveVerifiedUserIdentity('cli_neg_strict', 'ou_strict_live');
    expect(verified).toEqual({
      openId: 'ou_strict_live',
      type: 'user',
      name: 'Strict User',
      email: 'strict@example.com',
    });
    expect(larkGet).toHaveBeenCalledTimes(2);
    expect(getContactAuthorityNegativeCacheSize()).toBe(0);
  });

  it('trips per-app scopeUnavailable breaker when 99991672 is thrown as AxiosError', async () => {
    larkGet.mockRejectedValue(axiosError(403, 99991672, 'Access denied'));

    expect(await resolveName('cli_scope_throw', 'ou_u1')).toBeUndefined();
    expect(await resolveName('cli_scope_throw', 'ou_u2')).toBeUndefined();
    expect(larkGet).toHaveBeenCalledTimes(1);
    expect(getContactAuthorityNegativeCacheSize()).toBe(0);
  });
});
