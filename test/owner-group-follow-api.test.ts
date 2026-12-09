import { describe, expect, it, vi, afterEach } from 'vitest';
import { callOwnerFollowApi, listOwnerFollowChatItems, listOwnerFollowChats, OWNER_FOLLOW_CHAT_PAGE_LIMIT } from '../src/services/owner-group-follow-runtime.js';
import { OwnerGroupFollowError } from '../src/services/owner-group-follow.js';

afterEach(() => vi.unstubAllGlobals());

describe('owner follow OpenAPI', () => {
  it('preserves metadata across pages and only returns unique group chats', async () => {
    const page = vi.fn(async (cursor?: string) => ({ code: 0, data: cursor
      ? { items: [{ chat_id: 'oc_new', name: 42, description: 'for alerts' }, { chat_id: 'oc_old' },
        { chat_id: 'oc_private', chat_type: 'p2p' }, { chat_id: 'oc_dissolved', chat_status: 'dissolved' }], has_more: false }
      : { items: [{ chat_id: 'oc_old', name: 'Old chat', description: 'Existing' }, { chat_id: 'oc_retained', chat_status: 'dissolved_save' }], has_more: true, page_token: 'next' } }));
    expect(await listOwnerFollowChatItems(page)).toEqual([
      { chatId: 'oc_old', name: 'Old chat', description: 'Existing' },
      { chatId: 'oc_new', name: undefined, description: 'for alerts' },
    ]);
    expect(page.mock.calls).toEqual([[undefined], ['next']]);
    page.mockClear();
    expect(await listOwnerFollowChats(page)).toEqual(['oc_old', 'oc_new']);
    expect(page.mock.calls).toEqual([[undefined], ['next']]);
  });
  it('does not return partial data when later pages fail', async () => {
    const page = vi.fn().mockResolvedValueOnce({ code: 0, data: { items: [{ chat_id: 'oc_old' }], has_more: true, page_token: 'next' } })
      .mockResolvedValueOnce({ code: 99991672 });
    await expect(listOwnerFollowChats(page)).rejects.toMatchObject({ authorization: true });
  });
  it('rejects repeated cursors, malformed snapshots and pagination caps', async () => {
    const repeat = vi.fn(async () => ({ code: 0, data: { items: [], has_more: true, page_token: 'same' } }));
    await expect(listOwnerFollowChats(repeat)).rejects.toBeInstanceOf(OwnerGroupFollowError);
    await expect(listOwnerFollowChats(async () => ({ code: 0, data: { items: [], has_more: true } }))).rejects.toThrow();
    let cursor = 0;
    await expect(listOwnerFollowChats(async () => ({ code: 0, data: { items: [], has_more: true, page_token: String(++cursor) } }),
      { maxPages: 5 })).rejects.toThrow(/safety page limit of 5 pages/);
  });
  it('uses the supplied user token, keeps GET bodyless, and propagates cancellation', async () => {
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.headers).toMatchObject({ Authorization: 'Bearer owner-token' });
      expect(init.method).toBe('GET'); expect(init.body).toBeUndefined();
      return new Response(JSON.stringify({ code: 0, data: {} }));
    });
    vi.stubGlobal('fetch', request);
    const controller = new AbortController();
    await callOwnerFollowApi('https://open.feishu.cn', 'owner-token', '/open-apis/im/v1/chats', controller.signal);
    controller.abort(); expect(request.mock.calls[0][1].signal?.aborted).toBe(true);
  });
  it.each([[429, true], [503, true], [400, false], [403, true]])
    ('classifies HTTP failure %i without returning a successful JSON body', async (status, retryable) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 0 }), { status })));
      await expect(callOwnerFollowApi('https://open.feishu.cn', 'token', '/path', new AbortController().signal))
        .rejects.toMatchObject({ retryable });
    });
  it.each([[401, true], [403, true], [503, true], [400, false]])
    ('classifies HTTP failure %i with a non-JSON gateway body', async (status, retryable) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('gateway unavailable', { status })));
      await expect(callOwnerFollowApi('https://open.feishu.cn', 'token', '/path', new AbortController().signal))
        .rejects.toMatchObject({ retryable, authorization: status === 401 || status === 403 });
    });
  it('retries a documented simultaneous same-chat operation conflict', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 232019 }))));
    await expect(callOwnerFollowApi('https://open.feishu.cn', 'token', '/path', new AbortController().signal))
      .rejects.toMatchObject({ retryable: true, authorization: false });
  });
});

describe('owner follow chat pagination scale and guards', () => {
  function pagedListing(totalPages: number) {
    const calls: Array<string | undefined> = [];
    const page = vi.fn(async (cursor?: string) => {
      calls.push(cursor);
      const pageIndex = cursor === undefined ? 0 : Number(cursor.replace('tok_', ''));
      const items: any[] = [];
      // Most records are retained history that must never become candidates.
      for (let i = 0; i < 90; i += 1) {
        if (i % 3 === 0) items.push({ chat_id: `oc_dissolved_${pageIndex}_${i}`, chat_status: 'dissolved' });
        else if (i % 3 === 1) items.push({ chat_id: `oc_dissolved_save_${pageIndex}_${i}`, chat_status: 'dissolved_save' });
        else items.push({ chat_id: `oc_p2p_${pageIndex}_${i}`, chat_type: 'p2p' });
      }
      for (let i = 0; i < 10; i += 1) items.push({ chat_id: `oc_big_p${pageIndex}_g${i}`, name: `big ${pageIndex}-${i}` });
      return pageIndex + 1 < totalPages
        ? { code: 0, data: { items, has_more: true, page_token: `tok_${pageIndex + 1}` } }
        : { code: 0, data: { items, has_more: false } };
    });
    return { page, calls, validCount: totalPages * 10 };
  }

  it('traverses 150 pages beyond the former 100-page cap and keeps only live group chats', async () => {
    const { page, calls, validCount } = pagedListing(150);
    const items = await listOwnerFollowChatItems(page);
    expect(items).toHaveLength(validCount);
    expect(items[0]).toMatchObject({ chatId: 'oc_big_p0_g0', name: 'big 0-0' });
    expect(items[items.length - 1]).toMatchObject({ chatId: 'oc_big_p149_g9' });
    expect(calls).toHaveLength(150);
    expect(calls[0]).toBeUndefined();
    expect(calls[calls.length - 1]).toBe('tok_149');
    // The production safety ceiling must stay well above the reported scale.
    expect(OWNER_FOLLOW_CHAT_PAGE_LIMIT).toBeGreaterThan(150);
  });

  it.each([105, 120])('traverses %i pages with heavy dissolved history and returns every live id', async totalPages => {
    const { page, validCount } = pagedListing(totalPages);
    const ids = await listOwnerFollowChats(page);
    expect(ids).toHaveLength(validCount);
    expect(ids).toContain('oc_big_p0_g0');
    expect(ids).toContain(`oc_big_p${totalPages - 1}_g9`);
    expect(ids.some(id => /dissolved|p2p/.test(id))).toBe(false);
  });

  it('raises an explicit page-limit diagnostic with limit and record counts', async () => {
    let cursor = 0;
    const page = vi.fn(async () => ({
      code: 0,
      data: {
        items: [{ chat_id: `oc_r_${cursor}_a` }, { chat_id: `oc_r_${cursor}_b` }],
        has_more: true, page_token: `t${++cursor}`,
      },
    }));
    const error = await listOwnerFollowChats(page, { maxPages: 4 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OwnerGroupFollowError);
    const followError = error as OwnerGroupFollowError;
    expect(followError.retryable).toBe(true);
    expect(followError.message).toContain('safety page limit of 4 pages');
    expect(followError.message).toContain('after scanning 8 records');
    expect(page).toHaveBeenCalledTimes(4);
  });

  it('rejects a repeated cursor reached after several pages without looping to the cap', async () => {
    const page = vi.fn(async (cursor?: string) => {
      if (cursor === undefined) return { code: 0, data: { items: [{ chat_id: 'oc_p0' }], has_more: true, page_token: 'a' } };
      if (cursor === 'a') return { code: 0, data: { items: [{ chat_id: 'oc_p1' }], has_more: true, page_token: 'b' } };
      if (cursor === 'b') return { code: 0, data: { items: [{ chat_id: 'oc_p2' }], has_more: true, page_token: 'c' } };
      return { code: 0, data: { items: [{ chat_id: 'oc_p3' }], has_more: true, page_token: 'a' } };
    });
    const error = await listOwnerFollowChatItems(page).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OwnerGroupFollowError);
    expect((error as Error).message).toMatch(/pagination integrity failure/);
    expect(page).toHaveBeenCalledTimes(4);
  });

  it('retries a rate-limited page on the same cursor with bounded backoff and then succeeds', async () => {
    const sleep = vi.fn(async () => {});
    const page = vi.fn()
      .mockResolvedValueOnce({ code: 99991400 })
      .mockResolvedValueOnce({ code: 99991400 })
      .mockResolvedValueOnce({ code: 0, data: { items: [{ chat_id: 'oc_after' }], has_more: false } });
    const items = await listOwnerFollowChatItems(page, { sleep, rateLimitRetries: 2 });
    expect(items).toEqual([{ chatId: 'oc_after', name: undefined, description: undefined }]);
    expect(page).toHaveBeenCalledTimes(3);
    expect(page.mock.calls.every(call => call[0] === undefined)).toBe(true);
    expect(sleep.mock.calls.map(call => call[0])).toEqual([500, 1500]);
  });

  it('stops retrying after the bounded rate-limit attempts and keeps the scan failing', async () => {
    const sleep = vi.fn(async () => {});
    const page = vi.fn(async () => ({ code: 99991400 }));
    const error = await listOwnerFollowChats(page, { sleep, rateLimitRetries: 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OwnerGroupFollowError);
    expect((error as OwnerGroupFollowError).detail?.rateLimited).toBe(true);
    expect(page).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('recognizes a transport 429 in the bot SDK error shape and retries the page', async () => {
    const sleep = vi.fn(async () => {});
    const sdkError = Object.assign(new Error('Request failed with status code 429'), {
      response: { status: 429, data: { code: 0 } },
    });
    const page = vi.fn()
      .mockRejectedValueOnce(sdkError)
      .mockResolvedValueOnce({ code: 0, data: { items: [], has_more: false } });
    await expect(listOwnerFollowChats(page, { sleep })).resolves.toEqual([]);
    expect(page).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('does not retry authorization failures on a page', async () => {
    const sleep = vi.fn(async () => {});
    const page = vi.fn(async () => ({ code: 99991672 }));
    await expect(listOwnerFollowChats(page, { sleep })).rejects.toMatchObject({ authorization: true });
    expect(page).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('cancels a rate-limit backoff wait immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    const page = vi.fn(async () => {
      controller.abort();
      return { code: 99991400 };
    });
    await expect(listOwnerFollowChats(page, { signal: controller.signal })).rejects.toThrow();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-positive page limit option', async () => {
    await expect(listOwnerFollowChats(async () => ({ code: 0, data: { items: [], has_more: false } }),
      { maxPages: 0 })).rejects.toThrow(/positive safe integer/);
  });
});
