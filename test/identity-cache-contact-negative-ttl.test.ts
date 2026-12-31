import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { structuredLarkCode } from '../src/im/lark/lark-errors.js';

vi.mock('../src/bot-registry.js', () => ({ getBotClient: () => ({}) }));
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '' } } }));
vi.mock('../src/im/lark/client.js', () => ({
  larkGet: vi.fn(),
  getMessageDetail: vi.fn(),
  // Keep the production response-first, numeric-only extraction. A zero-arg
  // factory also works on the Bun leg; do not add an importOriginal parameter.
  getLarkErrorCode: structuredLarkCode,
}));

import { config } from '../src/config.js';
import { getMessageDetail, larkGet } from '../src/im/lark/client.js';
import {
  flushIdentityCacheSync,
  getIdentity,
  resolveSender,
  resolveVerifiedUserIdentity,
  resolveVerifiedUserIdentityByUnionId,
} from '../src/im/lark/identity-cache.js';

function axiosError(status: number, code: number) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    code: 'ERR_BAD_REQUEST',
    response: { status, data: { code, msg: 'Access denied' } },
  });
}

describe('identity-cache contact API negative TTL cache', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-identity-neg-ttl-'));
    config.session.dataDir = dataDir;
    vi.useFakeTimers();
    vi.mocked(larkGet).mockReset();
    vi.mocked(getMessageDetail).mockReset();
  });

  afterEach(() => {
    flushIdentityCacheSync();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('negative-caches thrown 41050 (no user authority) within TTL and retries after expiry', async () => {
    vi.mocked(larkGet).mockRejectedValue(axiosError(400, 41050));
    vi.mocked(getMessageDetail).mockResolvedValue({
      items: [{ sender: { sender_name: 'External User' } }],
    });

    const first = await resolveSender('cli_neg_41050', 'ou_out_of_scope', 'user', { messageId: 'om_1' });
    expect(first).toMatchObject({ openId: 'ou_out_of_scope', name: 'External User' });
    expect(larkGet).toHaveBeenCalledTimes(1);

    // Repeat messages within the 10-minute TTL must NOT re-query contact/v3/users.
    const second = await resolveSender('cli_neg_41050', 'ou_out_of_scope', 'user', { messageId: 'om_2' });
    expect(second).toMatchObject({ openId: 'ou_out_of_scope', name: 'External User' });
    expect(larkGet).toHaveBeenCalledTimes(1);

    // After TTL expires, an expanded visibility scope can succeed and clear the negative cache.
    vi.mocked(larkGet).mockResolvedValueOnce({
      code: 0,
      data: { user: { name: 'External User', email: 'ext@example.com' } },
    });
    vi.advanceTimersByTime(10 * 60_000 + 1);
    const third = await resolveSender('cli_neg_41050', 'ou_out_of_scope', 'user', { messageId: 'om_3' });
    expect(third).toMatchObject({ name: 'External User', email: 'ext@example.com' });
    expect(larkGet).toHaveBeenCalledTimes(2);
  });

  it('negative-caches resolved body error codes (41012 / 40001 / 41050) without affecting strict verification', async () => {
    vi.mocked(larkGet).mockResolvedValueOnce({ code: 41050, msg: 'no user authority error' });

    await resolveSender('cli_neg_body', 'ou_body_41050', 'user');
    await resolveSender('cli_neg_body', 'ou_body_41050', 'user');
    expect(larkGet).toHaveBeenCalledTimes(1);

    // Security-sensitive strict verification must still bypass the display negative cache.
    vi.mocked(larkGet).mockResolvedValueOnce({
      code: 0,
      data: { user: { name: 'Verified User', email: 'verified@example.com' } },
    });
    const verified = await resolveVerifiedUserIdentity('cli_neg_body', 'ou_body_41050');
    expect(verified).toMatchObject({ name: 'Verified User', email: 'verified@example.com' });
    expect(larkGet).toHaveBeenCalledTimes(2);
  });

  it('does NOT negative-cache transient network or rate-limit errors', async () => {
    vi.mocked(larkGet).mockRejectedValueOnce(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
    await resolveSender('cli_neg_transient', 'ou_transient', 'user');
    expect(larkGet).toHaveBeenCalledTimes(1);

    // Immediate next turn must retry because ECONNRESET is transient.
    vi.mocked(larkGet).mockResolvedValueOnce({
      code: 0,
      data: { user: { name: 'Recovered User', email: 'ok@example.com' } },
    });
    const recovered = await resolveSender('cli_neg_transient', 'ou_transient', 'user');
    expect(recovered).toMatchObject({ name: 'Recovered User', email: 'ok@example.com' });
    expect(larkGet).toHaveBeenCalledTimes(2);
  });

  it('trips per-app scope breaker when 99991672 arrives as a thrown HTTP 400 AxiosError', async () => {
    vi.mocked(larkGet).mockRejectedValue(axiosError(400, 99991672));

    await resolveSender('cli_scope_thrown', 'ou_user_a', 'user');
    expect(larkGet).toHaveBeenCalledTimes(1);

    // A DIFFERENT user on the same app must immediately skip Contact API once the scope breaker tripped.
    await resolveSender('cli_scope_thrown', 'ou_user_b', 'user');
    expect(larkGet).toHaveBeenCalledTimes(1);
  });

  it('keeps a late definitive body verdict when the newer attempt only fails transiently', async () => {
    vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
    let resolveOld!: (value: unknown) => void;
    let rejectNewer!: (err: unknown) => void;
    vi.mocked(larkGet)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectNewer = reject; }));

    const old = resolveSender('cli_neg_late_definitive', 'ou_slow', 'user');
    await vi.advanceTimersByTimeAsync(60);
    await old;
    const newer = resolveSender('cli_neg_late_definitive', 'ou_slow', 'user');
    await vi.advanceTimersByTimeAsync(0);
    expect(larkGet).toHaveBeenCalledTimes(2);

    // Starting the retry must not invalidate the older deterministic answer.
    // No attempt succeeds: the newer one fails transiently, so the old 41050
    // remains the only definitive verdict and must suppress the next request.
    resolveOld({ code: 41050, msg: 'no user authority error' });
    await vi.advanceTimersByTimeAsync(0);
    rejectNewer(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
    await newer;

    await resolveSender('cli_neg_late_definitive', 'ou_slow', 'user');
    expect(larkGet).toHaveBeenCalledTimes(2);
  });

  it('does not let a stale thrown 99991672 from an evicted attempt trip the app-wide breaker', async () => {
    vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
    let rejectStale!: (err: unknown) => void;
    vi.mocked(larkGet).mockImplementationOnce(
      () => new Promise((_, reject) => { rejectStale = reject; }),
    );

    const first = resolveSender('cli_neg_stale_scope', 'ou_stale_scope_user', 'user');
    await vi.advanceTimersByTimeAsync(60);
    await first;

    // A newer attempt for the same user succeeds (the scope is available).
    vi.mocked(larkGet).mockResolvedValueOnce({
      code: 0,
      data: { user: { name: 'Recovered User', email: 'recovered@example.com' } },
    });
    await resolveSender('cli_neg_stale_scope', 'ou_stale_scope_user', 'user');

    // The zombie first attempt finally rejects with a thrown scope-missing code.
    rejectStale(axiosError(400, 99991672));
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    // The app-wide breaker must NOT be tripped by the stale verdict: a
    // different user on the same app still reaches the Contact API.
    vi.mocked(larkGet).mockResolvedValueOnce({
      code: 0,
      data: { user: { name: 'Other User' } },
    });
    await resolveSender('cli_neg_stale_scope', 'ou_other_scope_user', 'user');
    expect(larkGet).toHaveBeenCalledTimes(3);
  });

  it("does not let a stale thrown scope error override another user's newer success", async () => {
    vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
    let rejectOld!: (err: unknown) => void;
    vi.mocked(larkGet).mockImplementationOnce(
      () => new Promise((_, reject) => { rejectOld = reject; }),
    );

    const old = resolveSender('cli_scope_cross_user', 'ou_old', 'user');
    await vi.advanceTimersByTimeAsync(60);
    await old;

    vi.mocked(larkGet).mockResolvedValueOnce({
      code: 0,
      data: { user: { name: 'Newer User' } },
    });
    await resolveSender('cli_scope_cross_user', 'ou_newer', 'user');
    expect(larkGet).toHaveBeenCalledTimes(2);

    // The breaker is app-wide, so a newer success for ANY user on this app
    // supersedes the older request's late scope error.
    rejectOld(axiosError(400, 99991672));
    await vi.advanceTimersByTimeAsync(0);

    vi.mocked(larkGet).mockResolvedValueOnce({
      code: 0,
      data: { user: { name: 'Third User' } },
    });
    await resolveSender('cli_scope_cross_user', 'ou_third', 'user');
    expect(larkGet).toHaveBeenCalledTimes(3);
  });

  it('lets a newer in-flight code0 success clear an older scope breaker', async () => {
    vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
    let rejectOld!: (err: unknown) => void;
    let resolveNewer!: (value: unknown) => void;
    vi.mocked(larkGet)
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNewer = resolve; }));

    const old = resolveSender('cli_scope_recovers', 'ou_old', 'user');
    await vi.advanceTimersByTimeAsync(60);
    await old;
    const newer = resolveSender('cli_scope_recovers', 'ou_newer', 'user');
    await vi.advanceTimersByTimeAsync(0);
    expect(larkGet).toHaveBeenCalledTimes(2);

    // The older error arrives first and trips the breaker. The newer request
    // was already in flight, and its later code0 proves the app has recovered.
    rejectOld(axiosError(400, 99991672));
    await vi.advanceTimersByTimeAsync(0);
    resolveNewer({ code: 0, data: { user: { name: 'Recovered User' } } });
    await newer;

    vi.mocked(larkGet).mockResolvedValueOnce({
      code: 0,
      data: { user: { name: 'Third User' } },
    });
    await resolveSender('cli_scope_recovers', 'ou_third', 'user');
    expect(larkGet).toHaveBeenCalledTimes(3);
  });

  it.each(['legacy strict', 'request-owned'] as const)(
    'a newer %s code0 success supersedes an older sender scope error',
    async mode => {
      vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
      const appId = mode === 'legacy strict' ? 'cli_scope_strict_success' : 'cli_scope_owned_success';
      let rejectOld!: (err: unknown) => void;
      vi.mocked(larkGet).mockImplementationOnce(
        () => new Promise((_, reject) => { rejectOld = reject; }),
      );

      const old = resolveSender(appId, 'ou_old', 'user');
      await vi.advanceTimersByTimeAsync(60);
      await old;

      vi.mocked(larkGet).mockResolvedValueOnce({
        code: 0,
        data: { user: { open_id: 'ou_newer', name: 'Strict User', email: 'strict@example.com' } },
      });
      const verified = mode === 'legacy strict'
        ? await resolveVerifiedUserIdentity(appId, 'ou_newer')
        : await resolveVerifiedUserIdentity(appId, 'ou_newer', { signal: new AbortController().signal });
      expect(verified).toMatchObject({ openId: 'ou_newer' });

      rejectOld(axiosError(400, 99991672));
      await vi.advanceTimersByTimeAsync(0);

      vi.mocked(larkGet).mockResolvedValueOnce({
        code: 0,
        data: { user: { name: 'Third User' } },
      });
      await resolveSender(appId, 'ou_third', 'user');
      expect(larkGet).toHaveBeenCalledTimes(3);
    },
  );

  it('joins the newer in-flight retry instead of serving an older late negative', async () => {
    vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
    let resolveOld!: (value: unknown) => void;
    let resolveNewer!: (value: unknown) => void;
    vi.mocked(larkGet)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNewer = resolve; }));

    const old = resolveSender('cli_neg_join_inflight', 'ou_same', 'user');
    await vi.advanceTimersByTimeAsync(60);
    await old;
    const newer = resolveSender('cli_neg_join_inflight', 'ou_same', 'user');
    await vi.advanceTimersByTimeAsync(0);

    resolveOld({ code: 41050, msg: 'no user authority error' });
    await vi.advanceTimersByTimeAsync(0);
    let settled = false;
    const joined = resolveSender('cli_neg_join_inflight', 'ou_same', 'user')
      .then(sender => { settled = true; return sender; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(larkGet).toHaveBeenCalledTimes(2);

    resolveNewer({ code: 0, data: { user: { name: 'Newer User' } } });
    await expect(newer).resolves.toMatchObject({ name: 'Newer User' });
    await expect(joined).resolves.toMatchObject({ name: 'Newer User' });
  });

  it.each([
    ['sender', 'cli_profile_newer_sender'],
    ['legacy strict', 'cli_profile_newer_strict'],
    ['request-owned', 'cli_profile_newer_owned'],
    ['owner union', 'cli_profile_newer_union'],
  ] as const)('an older sender code0 cannot overwrite a newer %s profile', async (mode, appId) => {
    vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
    let resolveOld!: (value: unknown) => void;
    vi.mocked(larkGet).mockImplementationOnce(
      () => new Promise(resolve => { resolveOld = resolve; }),
    );

    const old = resolveSender(appId, 'ou_same', 'user');
    await vi.advanceTimersByTimeAsync(60);
    await old;

    vi.mocked(larkGet).mockResolvedValueOnce({
      code: 0,
      data: {
        user: {
          open_id: 'ou_same',
          union_id: 'on_same',
          name: 'NEW',
          email: 'new@example.com',
          enterprise_email: 'new@example.com',
        },
      },
    });
    if (mode === 'sender') {
      await resolveSender(appId, 'ou_same', 'user');
    } else if (mode === 'legacy strict') {
      await resolveVerifiedUserIdentity(appId, 'ou_same');
    } else if (mode === 'request-owned') {
      await resolveVerifiedUserIdentity(appId, 'ou_same', { signal: new AbortController().signal });
    } else {
      await resolveVerifiedUserIdentityByUnionId(appId, 'on_same');
    }
    expect(getIdentity(appId, 'ou_same')).toMatchObject({ name: 'NEW', email: 'new@example.com' });

    resolveOld({ code: 0, data: { user: { name: 'OLD', email: 'old@example.com' } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(getIdentity(appId, 'ou_same')).toMatchObject({ name: 'NEW', email: 'new@example.com' });
  });

  it.each(['body', 'thrown'] as const)(
    'an older sender code0 cannot override a newer %s definitive negative',
    async shape => {
      vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
      const appId = `cli_profile_newer_negative_${shape}`;
      let resolveOld!: (value: unknown) => void;
      vi.mocked(larkGet).mockImplementationOnce(
        () => new Promise(resolve => { resolveOld = resolve; }),
      );

      const old = resolveSender(appId, 'ou_same', 'user');
      await vi.advanceTimersByTimeAsync(60);
      await old;
      if (shape === 'body') {
        vi.mocked(larkGet).mockResolvedValueOnce({ code: 41050, msg: 'no user authority error' });
      } else {
        vi.mocked(larkGet).mockRejectedValueOnce(axiosError(400, 41050));
      }
      await resolveSender(appId, 'ou_same', 'user');

      resolveOld({ code: 0, data: { user: { name: 'STALE', email: 'stale@example.com' } } });
      await vi.advanceTimersByTimeAsync(0);
      expect(getIdentity(appId, 'ou_same')).not.toMatchObject({
        name: 'STALE',
        email: 'stale@example.com',
      });
      expect(getIdentity(appId, 'ou_same')?.contactResolvedAt).toBeUndefined();

      await resolveSender(appId, 'ou_same', 'user');
      expect(larkGet).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['body', 'thrown'] as const)(
    'a newer %s negative invalidates an older success so TTL recovery can fetch fresh data',
    async shape => {
      vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
      const appId = `cli_negative_invalidates_success_${shape}`;
      let resolveOld!: (value: unknown) => void;
      let settleNewer!: (value: unknown) => void;
      let failNewer!: (err: unknown) => void;
      vi.mocked(larkGet)
        .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve, reject) => {
          settleNewer = resolve;
          failNewer = reject;
        }));

      const old = resolveSender(appId, 'ou_same', 'user');
      await vi.advanceTimersByTimeAsync(60);
      await old;
      const newer = resolveSender(appId, 'ou_same', 'user');
      await vi.advanceTimersByTimeAsync(0);

      resolveOld({ code: 0, data: { user: { name: 'OLD', email: 'old@example.com' } } });
      await vi.advanceTimersByTimeAsync(0);
      expect(getIdentity(appId, 'ou_same')?.contactResolvedAt).toBeDefined();
      if (shape === 'body') settleNewer({ code: 41050, msg: 'no user authority error' });
      else failNewer(axiosError(400, 41050));
      await newer;
      expect(getIdentity(appId, 'ou_same')).toMatchObject({ name: 'OLD', contactResolvedAt: undefined });

      vi.mocked(larkGet).mockResolvedValueOnce({
        code: 0,
        data: { user: { name: 'NEW', email: 'new@example.com' } },
      });
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
      await resolveSender(appId, 'ou_same', 'user');
      expect(larkGet).toHaveBeenCalledTimes(3);
      expect(getIdentity(appId, 'ou_same')).toMatchObject({
        name: 'NEW',
        email: 'new@example.com',
      });
      await expect(resolveSender(appId, 'ou_same', 'user')).resolves.toMatchObject({
        name: 'NEW',
        email: 'new@example.com',
      });
      expect(larkGet).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['body', 'thrown'] as const)(
    'sender callers join the current retry despite an older %s scope error',
    async shape => {
      vi.stubEnv('BOTMUX_SENDER_RESOLVE_TIMEOUT_MS', '50');
      const appId = `cli_scope_join_inflight_${shape}`;
      let settleOld!: (value: unknown) => void;
      let failOld!: (err: unknown) => void;
      let resolveNewer!: (value: unknown) => void;
      vi.mocked(larkGet)
        .mockImplementationOnce(() => new Promise((resolve, reject) => {
          settleOld = resolve;
          failOld = reject;
        }))
        .mockImplementationOnce(() => new Promise(resolve => { resolveNewer = resolve; }));

      const old = resolveSender(appId, 'ou_same', 'user');
      await vi.advanceTimersByTimeAsync(60);
      await old;
      const newer = resolveSender(appId, 'ou_same', 'user');
      await vi.advanceTimersByTimeAsync(0);

      if (shape === 'body') settleOld({ code: 99991672, msg: 'Access denied' });
      else failOld(axiosError(400, 99991672));
      await vi.advanceTimersByTimeAsync(0);
      let settled = false;
      const joined = resolveSender(appId, 'ou_same', 'user')
        .then(sender => { settled = true; return sender; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      expect(larkGet).toHaveBeenCalledTimes(2);

      resolveNewer({ code: 0, data: { user: { name: 'Newer User' } } });
      await expect(newer).resolves.toMatchObject({ name: 'Newer User' });
      await expect(joined).resolves.toMatchObject({ name: 'Newer User' });
    },
  );
});
