import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/user-token.js', () => ({
  // Feed groups are the OWNER's own inbox labels, so this layer resolves
  // credentials through the owner-scoped entry point.
  resolveOwnerUserToken: vi.fn(async () => 'u-test'),
}));

import { resolveOwnerUserToken } from '../src/utils/user-token.js';
import { addChatToFeedGroup, createFeedGroup, FeedGroupApiError, isFeedGroupUserAuthCode, isFeedGroupUserAuthError, listFeedGroups } from '../src/dashboard/feed-groups.js';

const bot = { larkAppId: 'cli_test', larkAppSecret: 'secret', brand: 'feishu' as const };

function response(data: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

describe('dashboard native Feishu feed groups', () => {
  beforeEach(() => vi.mocked(resolveOwnerUserToken).mockResolvedValue('u-test'));

  it('paginates and normalizes live labels', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response({ code: 0, data: { groups: [{ group_id: 'ofg_1', name: '工作', type: 'normal' }], has_more: true, page_token: 'next' } }))
      .mockResolvedValueOnce(response({ code: 0, data: { groups: [{ group_id: 'ofg_2', name: '学习', type: 'normal' }], has_more: false, page_token: '' } }));

    await expect(listFeedGroups(bot, fetcher)).resolves.toEqual([
      { groupId: 'ofg_1', name: '工作', type: 'normal' },
      { groupId: 'ofg_2', name: '学习', type: 'normal' },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1][0])).toContain('page_token=next');
  });

  it('creates a normal label then adds a chat', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response({ code: 0, data: { group_id: 'ofg_new' } }))
      .mockResolvedValueOnce(response({ code: 0, data: { failed_items: [] } }));

    const id = await createFeedGroup(bot, '项目', fetcher);
    await addChatToFeedGroup(bot, id, 'oc_chat', fetcher);
    expect(id).toBe('ofg_new');
    expect(String(fetcher.mock.calls[1][0])).toContain('/groups/ofg_new/batch_add_item');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ items: [{ feed_id: 'oc_chat', feed_type: 'chat' }] });
  });

  it('reports login-required without making an API request', async () => {
    vi.mocked(resolveOwnerUserToken).mockResolvedValueOnce(null);
    const fetcher = vi.fn();
    await expect(listFeedGroups(bot, fetcher)).rejects.toMatchObject<Partial<FeedGroupApiError>>({ code: 'user_login_required', status: 401 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('surfaces partial add failures', async () => {
    const fetcher = vi.fn().mockResolvedValue(response({
      code: 0,
      data: { failed_items: [{ error_code: 240001, error_message: 'feed_id is invalid' }] },
    }));
    await expect(addChatToFeedGroup(bot, 'ofg_1', 'oc_bad', fetcher)).rejects.toMatchObject({
      code: 'feed_group_add_failed',
      message: 'feed_id is invalid',
    });
  });

  it('maps a revoked owner token envelope (99991672 over HTTP 200) to feishu_99991672', async () => {
    // R2 P2-1 链路起点：飞书对被吊销的 user token 回 HTTP 200 + 业务码，
    // userApi 必须把它包成带 feishu_ 前缀和原始 status 的 FeedGroupApiError。
    const fetcher = vi.fn().mockResolvedValue(response(
      { code: 99991672, msg: 'user access token rejected' },
      200,
    ));
    await expect(listFeedGroups(bot, fetcher)).rejects.toMatchObject<Partial<FeedGroupApiError>>({
      code: 'feishu_99991672',
      status: 200,
      message: 'user access token rejected',
    });
  });

  it('recognizes only high-confidence Feishu label user-auth codes', () => {
    expect(isFeedGroupUserAuthCode('user_login_required')).toBe(true);
    expect(isFeedGroupUserAuthCode('feishu_99991672')).toBe(true);
    expect(isFeedGroupUserAuthCode('feishu_99991679')).toBe(true);
    expect(isFeedGroupUserAuthCode('feishu_20027')).toBe(true);
    expect(isFeedGroupUserAuthCode('feishu_20005')).toBe(true);
    expect(isFeedGroupUserAuthCode(99991672)).toBe(true);
    // 语境敏感/限流/应用凭据码与普通业务失败不得被误导向重新授权
    expect(isFeedGroupUserAuthCode('feishu_99991663')).toBe(false);
    expect(isFeedGroupUserAuthCode('feishu_99991400')).toBe(false);
    expect(isFeedGroupUserAuthCode('feed_group_api_unavailable')).toBe(false);
    expect(isFeedGroupUserAuthCode('feed_group_list_failed')).toBe(false);
    expect(isFeedGroupUserAuthCode(undefined)).toBe(false);
    expect(isFeedGroupUserAuthCode(null)).toBe(false);

    expect(isFeedGroupUserAuthError(new FeedGroupApiError('rejected', 'feishu_99991672', 200))).toBe(true);
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('no token', 'user_login_required', 401))).toBe(true);
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('boom', 'feed_group_list_failed', 502))).toBe(false);
    expect(isFeedGroupUserAuthError(new Error('network'))).toBe(false);
  });
});
