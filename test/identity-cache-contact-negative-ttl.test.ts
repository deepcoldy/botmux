import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/bot-registry.js', () => ({ getBotClient: () => ({}) }));
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '' } } }));
vi.mock('../src/im/lark/client.js', () => ({
  larkGet: vi.fn(),
  getMessageDetail: vi.fn(),
  getLarkErrorCode: vi.fn((err: any) => err?.code ?? err?.response?.data?.code),
}));

import { config } from '../src/config.js';
import { getLarkErrorCode, getMessageDetail, larkGet } from '../src/im/lark/client.js';
import {
  __testOnly_contactNegativeCacheSize,
  flushIdentityCacheSync,
  resolveSender,
  resolveVerifiedUserIdentity,
} from '../src/im/lark/identity-cache.js';

describe('identity-cache contact API negative TTL cache', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-identity-neg-ttl-'));
    config.session.dataDir = dataDir;
    vi.useFakeTimers();
    vi.mocked(larkGet).mockReset();
    vi.mocked(getMessageDetail).mockReset();
    vi.mocked(getLarkErrorCode).mockReset();
    vi.mocked(getLarkErrorCode).mockImplementation((err: any) => err?.code ?? err?.response?.data?.code);
  });

  afterEach(() => {
    flushIdentityCacheSync();
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('negative-caches thrown 41050 (no user authority) within TTL and retries after expiry', async () => {
    const err41050 = Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400, data: { code: 41050, msg: 'no user authority error' } },
    });
    vi.mocked(larkGet).mockRejectedValue(err41050);
    vi.mocked(getMessageDetail).mockResolvedValue({
      items: [{ sender: { sender_name: 'External User' } }],
    });

    const first = await resolveSender('cli_neg_41050', 'ou_out_of_scope', 'user', { messageId: 'om_1' });
    expect(first).toMatchObject({ openId: 'ou_out_of_scope', name: 'External User' });
    expect(larkGet).toHaveBeenCalledTimes(1);
    expect(__testOnly_contactNegativeCacheSize()).toBeGreaterThanOrEqual(1);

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
    const errScope = Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400, data: { code: 99991672, msg: 'Access denied' } },
    });
    vi.mocked(larkGet).mockRejectedValue(errScope);

    await resolveSender('cli_scope_thrown', 'ou_user_a', 'user');
    expect(larkGet).toHaveBeenCalledTimes(1);

    // A DIFFERENT user on the same app must immediately skip Contact API once the scope breaker tripped.
    await resolveSender('cli_scope_thrown', 'ou_user_b', 'user');
    expect(larkGet).toHaveBeenCalledTimes(1);
  });
});
