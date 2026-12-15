import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/user-token.js', () => ({
  // Feed groups are the OWNER's own inbox labels, so this layer resolves
  // credentials through the owner-scoped entry point.
  resolveOwnerUserToken: vi.fn(async () => 'u-test'),
}));

import { resolveOwnerUserToken } from '../src/utils/user-token.js';
import { addChatToFeedGroup, createFeedGroup, FEED_GROUP_INVALID_DIRECTORY, FeedGroupApiError, isFeedGroupUserAuthCode, isFeedGroupUserAuthError, listFeedGroups } from '../src/dashboard/feed-groups.js';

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

  it('threads clientAssertion through owner token resolution for keyless standalone Dashboard bots', async () => {
    // Standalone Dashboard does not run the daemon's registerBot sync, so the
    // assertion config must travel explicitly through the feed-group Pick types
    // into resolveOwnerUserToken (auth-url route passes it to generateAuthUrl).
    const clientAssertion = { command: '/usr/bin/signer', oauthBaseUrl: 'https://oauth.example.com' };
    const keylessBot = { ...bot, larkAppSecret: '', clientAssertion };
    const fetcher = vi.fn().mockResolvedValue(response({ code: 0, data: { groups: [] } }));
    await listFeedGroups(keylessBot as any, fetcher);
    expect(resolveOwnerUserToken).toHaveBeenCalledWith(
      'cli_test',
      '',
      'feishu',
      undefined,
      undefined,
      clientAssertion,
    );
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

  it('maps a non-zero Feishu envelope code (99991672 over HTTP 200) to feishu_99991672', async () => {
    // 错误映射与码语义无关：userApi 把任何非 0 业务码包成 feishu_<code>。
    // 99991672 的语义是「应用未申请 API 权限」（见下方分类矩阵），不是 user token 失效。
    const fetcher = vi.fn().mockResolvedValue(response(
      { code: 99991672, msg: 'Access denied. One of the following scopes is required' },
      200,
    ));
    await expect(listFeedGroups(bot, fetcher)).rejects.toMatchObject<Partial<FeedGroupApiError>>({
      code: 'feishu_99991672',
      status: 200,
    });
  });

  it('classifies auth failures by the remediation action (user re-OAuth vs app config)', () => {
    // 应导向「用户重新授权」：本地无 token、user token 过期/用户缺 scope/
    // access token 无效、明确 invalid user token 的 99991668、无业务码 HTTP 401。
    expect(isFeedGroupUserAuthCode('user_login_required')).toBe(true);
    expect(isFeedGroupUserAuthCode('feishu_99991677')).toBe(true); // user token 过期
    expect(isFeedGroupUserAuthCode('feishu_99991679')).toBe(true); // 用户缺 scope
    expect(isFeedGroupUserAuthCode('feishu_20005')).toBe(true);    // access token 无效
    expect(isFeedGroupUserAuthCode(99991677)).toBe(true);
    expect(isFeedGroupUserAuthCode('feishu_99991668', 'Invalid user_access_token')).toBe(true);
    expect(isFeedGroupUserAuthCode('feishu_99991668', 'user access token is invalid')).toBe(true);
    expect(isFeedGroupUserAuthCode('http_401')).toBe(true);

    // 不得导向用户重新授权：应用 scope 未开通（99991672）、授权页 scope 未开通
    // （20027）、99991668 实为接口不支持 user token、HTTP 403、限流/语境码、
    // 普通业务失败。
    expect(isFeedGroupUserAuthCode('feishu_99991672')).toBe(false);
    expect(isFeedGroupUserAuthCode(99991672)).toBe(false);
    expect(isFeedGroupUserAuthCode('feishu_20027')).toBe(false);
    expect(isFeedGroupUserAuthCode('feishu_99991668', 'user access token not support for this api')).toBe(false);
    expect(isFeedGroupUserAuthCode('feishu_99991668', '当前接口不支持使用 user_access_token 鉴权')).toBe(false);
    expect(isFeedGroupUserAuthCode('feishu_99991663')).toBe(false);
    expect(isFeedGroupUserAuthCode('feishu_99991400')).toBe(false);
    expect(isFeedGroupUserAuthCode('http_403')).toBe(false);
    expect(isFeedGroupUserAuthCode('feed_group_api_unavailable')).toBe(false);
    expect(isFeedGroupUserAuthCode('feed_group_list_failed')).toBe(false);
    expect(isFeedGroupUserAuthCode(undefined)).toBe(false);
    expect(isFeedGroupUserAuthCode(null)).toBe(false);

    // 错误对象层面：状态码不 blanket 覆盖业务码语义。
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('expired', 'feishu_99991677', 401))).toBe(true);
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('no token', 'user_login_required', 401))).toBe(true);
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('invalid?', 'feishu_99991668', 401))).toBe(false); // 无明确 message
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('app scope', 'feishu_99991672', 200))).toBe(false);
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('auth page scope', 'feishu_20027', 200))).toBe(false);
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('forbidden', 'http_403', 403))).toBe(false);
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('unauthorized', 'http_401', 401))).toBe(true);
    expect(isFeedGroupUserAuthError(new FeedGroupApiError('boom', 'feed_group_list_failed', 502))).toBe(false);
    expect(isFeedGroupUserAuthError(new Error('network'))).toBe(false);
  });

  it('does not turn a truncated upstream 200 body into an empty label list', async () => {
    // R3 复审发现的既存边界：上游在 JSON 中途断流时，旧 .catch(() => ({}))
    // 让 listFeedGroups 成功返回 []，把已有标签显示成权威空列表。
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"code":0,"data":{"groups":['));
        controller.error(new TypeError('terminated'));
      },
    });
    const fetcher = vi.fn().mockResolvedValue(new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    await expect(listFeedGroups(bot, fetcher)).rejects.toMatchObject<Partial<FeedGroupApiError>>({
      code: 'feed_group_stream_failed',
    });
  });

  it('rejects a malformed 2xx envelope instead of returning empty groups', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response('<html>bad gateway</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }));
    await expect(listFeedGroups(bot, fetcher)).rejects.toMatchObject<Partial<FeedGroupApiError>>({
      code: 'feed_group_invalid_response',
    });
  });

  it.each([
    ['empty object', {}],
    ['code only', { code: 0 }],
    ['empty data', { code: 0, data: {} }],
    ['groups not array', { code: 0, data: { groups: {} } }],
    ['null entry', { code: 0, data: { groups: [null] } }],
    ['non-object entry', { code: 0, data: { groups: ['x'] } }],
    ['numeric group_id', { code: 0, data: { groups: [{ group_id: 123, name: 'x' }] } }],
    ['missing name', { code: 0, data: { groups: [{ group_id: 'g1' }] } }],
    ['empty group_id', { code: 0, data: { groups: [{ group_id: '', name: 'x' }] } }],
  ])('rejects structurally invalid success envelope (%s) instead of an authoritative empty list', async (_label, envelope) => {
    const fetcher = vi.fn().mockResolvedValue(response(envelope, 200));
    await expect(listFeedGroups(bot, fetcher)).rejects.toMatchObject<Partial<FeedGroupApiError>>({
      code: FEED_GROUP_INVALID_DIRECTORY,
      status: 502,
    });
  });

  it('accepts a genuine empty groups array as an empty directory', async () => {
    const fetcher = vi.fn().mockResolvedValue(response({ code: 0, data: { groups: [] } }, 200));
    await expect(listFeedGroups(bot, fetcher)).resolves.toEqual([]);
  });
});
