import { describe, expect, it, vi } from 'vitest';
import { StewardHostService, StewardRequestError, type StewardHostBot } from '../src/core/steward/service.js';
import { sendOwnerTextViaPlatform } from '../src/core/owner-platform-send.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';

const GRANT = {
  ok: true as const,
  value: {
    tool: 'lark-cli' as const,
    unionId: 'on_owner',
    expiresAt: Date.now() + 60_000,
    variables: { LARKSUITE_CLI_APP_ID: 'cli_steward', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'user-token-fixture' },
    grantedScopes: [...SEND_AS_USER_OAUTH_SCOPES],
  },
};

function fixture(signature = '-- signed', sendTimeoutMs = 5) {
  let bot: StewardHostBot = {
    larkAppId: 'cli_steward', larkAppSecret: 'not-used',
    steward: { enabled: true, chatId: 'oc_steward', ...(signature ? { ownerSendSignature: signature } : {}) },
  };
  let owner: { openId: string; unionId: string } = { openId: 'ou_owner', unionId: 'on_owner' };
  const requestGrant = vi.fn(async () => GRANT);
  const resolveUnionId = vi.fn(async (_appId: string, openId: string) => openId === 'ou_target' ? 'on_target' : null);
  const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_owner_sent' } } }));
  const get = vi.fn(async (_url: string, _options?: unknown): Promise<{ status: number; json: unknown }> => ({
    status: 200, json: { code: 0, data: { items: [], has_more: false } },
  }));
  const service = new StewardHostService({
    bot: () => bot,
    owner: () => owner,
    localMachineId: () => 'machine_local',
    listLocalSessions: async () => [],
    readLocalSessionMessages: async () => ({ status: 404, body: { ok: false, error: 'session_not_found' } }),
    platformCredentialsUrl: () => 'https://platform.example/credentials',
    sendOverrides: { requestGrant, resolveUnionId, post, get },
    sendTimeoutMs,
  });
  return {
    service, requestGrant, resolveUnionId, post, get,
    setBot: (next: StewardHostBot) => { bot = next; },
    setOwner: (next: { openId: string; unionId: string }) => { owner = next; },
    ctx: { sessionId: 'sess_steward', chatId: 'oc_steward', assertCurrent: vi.fn() },
  };
}

function sendBody(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'send-as-owner', text: 'body', chatId: 'oc_target', replyInThread: false,
    mentions: [], clientRequestId: 'request-stable-1', ...patch,
  };
}

function botPage(
  items: Array<{ bot_id: string; bot_name: string }>,
  pagination: { hasMore?: boolean; pageToken?: string } = {},
): { status: number; json: unknown } {
  return {
    status: 200,
    json: {
      code: 0,
      data: {
        items,
        has_more: pagination.hasMore === true,
        ...(pagination.pageToken ? { page_token: pagination.pageToken } : {}),
      },
    },
  };
}

describe('Steward platform owner send', () => {
  it('uses a rich post for mapped mentions, literal body text and one quoted configured signature', async () => {
    const f = fixture();
    const result = await f.service.handle(sendBody({
      text: 'hello <at user_id="ou_not_explicit">not-a-mention</at>',
      mentions: [{ openId: 'ou_target', name: 'A & <B> "C"' }],
    }), f.ctx);
    expect(result).toMatchObject({ messageId: 'om_owner_sent', clientRequestId: 'request-stable-1', chatId: 'oc_target' });
    expect(f.requestGrant).toHaveBeenCalledWith({
      tool: 'lark-cli', unionId: 'on_owner', appId: 'cli_steward', sessionId: 'sess_steward',
      requiredScopes: ['im:message.send_as_user'],
    }, {});
    const [url, body, options] = f.post.mock.calls[0]!;
    expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id');
    expect((body as any).msg_type).toBe('post');
    const post = JSON.parse((body as any).content).zh_cn;
    expect(post.content).toEqual([
      [
        { tag: 'at', user_id: 'on_target' },
        { tag: 'text', text: ' hello &lt;at user_id="ou_not_explicit">not-a-mention&lt;/at&gt;', un_escape: true },
      ],
      [{ tag: 'md', text: '> -- signed' }],
    ]);
    expect((body as any).content).not.toContain('ou_target');
    expect(f.resolveUnionId).toHaveBeenCalledWith('cli_steward', 'ou_target', undefined);
    expect(Buffer.byteLength((body as any).uuid)).toBe(50);
    expect(options).toMatchObject({ headers: { authorization: 'Bearer user-token-fixture' }, freshConnection: true });
    expect(f.ctx.assertCurrent.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('separates multiple explicit mention nodes in the rich-post paragraph', async () => {
    const f = fixture();
    await f.service.handle(sendBody({
      text: 'hello',
      mentions: [
        { userId: 'tenant_user_1', name: 'One' },
        { unionId: 'on_other', name: 'Two' },
      ],
    }), f.ctx);
    const body = f.post.mock.calls[0]![1] as any;
    expect(JSON.parse(body.content).zh_cn.content[0]).toEqual([
      { tag: 'at', user_id: 'tenant_user_1' },
      { tag: 'text', text: ' ', un_escape: true },
      { tag: 'at', user_id: 'on_other' },
      { tag: 'text', text: ' hello', un_escape: true },
    ]);
  });

  it('keeps the grant minimal and never reads chat bots for plain text or human-only mentions', async () => {
    for (const mentions of [[], [{ unionId: 'on_human', name: 'Human' }]]) {
      const f = fixture();
      await f.service.handle(sendBody({ mentions }), f.ctx);
      expect(f.requestGrant).toHaveBeenCalledWith(expect.objectContaining({
        requiredScopes: ['im:message.send_as_user'],
      }), {});
      expect(f.get).not.toHaveBeenCalled();
    }
  });

  it('resolves mixed human and bot mentions from one paginated platform-view bot listing', async () => {
    const f = fixture();
    f.get
      .mockResolvedValueOnce(botPage([
        { bot_id: 'ou_platform_duty', bot_name: '值班机器人' },
        { bot_id: 'ou_unrelated', bot_name: '值班机器人二号' },
      ], { hasMore: true, pageToken: 'next-page' }))
      .mockResolvedValueOnce(botPage([{ bot_id: 'ou_platform_ci', bot_name: 'CI:Alert' }]));
    await f.service.handle(sendBody({
      text: 'hello', mentions: [
        { botName: '值班机器人', name: '值班机器人' },
        { userId: 'tenant_human', name: 'Human' },
        { botName: 'CI:Alert', name: 'CI:Alert' },
      ],
    }), f.ctx);
    expect(f.requestGrant).toHaveBeenCalledWith(expect.objectContaining({
      requiredScopes: ['im:message.send_as_user', 'im:chat.members:read'],
    }), {});
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.get.mock.calls.map(call => call[0])).toEqual([
      'https://open.feishu.cn/open-apis/im/v1/chats/oc_target/members/bots',
      'https://open.feishu.cn/open-apis/im/v1/chats/oc_target/members/bots?page_token=next-page',
    ]);
    expect(f.get.mock.calls[0]![1]).toMatchObject({
      headers: { authorization: 'Bearer user-token-fixture' }, freshConnection: true,
    });
    const body = f.post.mock.calls[0]![1] as any;
    expect(JSON.parse(body.content).zh_cn.content).toEqual([
      [
        { tag: 'at', user_id: 'ou_platform_duty' },
        { tag: 'text', text: ' ', un_escape: true },
        { tag: 'at', user_id: 'tenant_human' },
        { tag: 'text', text: ' ', un_escape: true },
        { tag: 'at', user_id: 'ou_platform_ci' },
        { tag: 'text', text: ' hello', un_escape: true },
      ],
      [{ tag: 'md', text: '> -- signed' }],
    ]);
  });

  it('uses an explicitly supplied chat_id for reply bot lookup without reading the replied message', async () => {
    const f = fixture();
    f.get.mockResolvedValueOnce(botPage([{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }]));
    await f.service.handle(sendBody({
      chatId: 'oc_explicit', replyToMessageId: 'om_root',
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx);
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.get.mock.calls[0]![0]).toContain('/chats/oc_explicit/members/bots');
    expect(f.post.mock.calls[0]![0]).toBe('https://open.feishu.cn/open-apis/im/v1/messages/om_root/reply');
  });

  it('reverse-looks up a reply chat with the same platform token before resolving its bots', async () => {
    const f = fixture('');
    f.get
      .mockResolvedValueOnce({ status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_from_reply' }] } } })
      .mockResolvedValueOnce(botPage([{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }]));
    await f.service.handle(sendBody({
      chatId: undefined, replyToMessageId: 'om_root', mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx);
    expect(f.get.mock.calls.map(call => call[0])).toEqual([
      'https://open.feishu.cn/open-apis/im/v1/messages/om_root',
      'https://open.feishu.cn/open-apis/im/v1/chats/oc_from_reply/members/bots',
    ]);
    for (const call of f.get.mock.calls) {
      expect(call[1]).toMatchObject({ headers: { authorization: 'Bearer user-token-fixture' } });
    }
    expect(JSON.parse((f.post.mock.calls[0]![1] as any).content).text)
      .toBe('<at user_id="ou_platform_bot">Bot</at> body');
  });

  it('keeps the legacy text payload without a signature and accepts stable user_id/union_id mentions', async () => {
    const f = fixture('');
    await f.service.handle(sendBody({
      text: 'first\nsecond',
      mentions: [
        { userId: 'tenant_user_1', name: 'A & <B> "C"' },
        { unionId: 'on_other', name: 'Second' },
      ],
    }), f.ctx);
    const body = f.post.mock.calls[0]![1] as any;
    expect(body.msg_type).toBe('text');
    expect(JSON.parse(body.content)).toEqual({
      text: '<at user_id="tenant_user_1">A &amp; &lt;B&gt; &quot;C&quot;</at> <at user_id="on_other">Second</at> first\nsecond',
    });
    expect(f.resolveUnionId).not.toHaveBeenCalled();
  });

  it('renders every multiline signature line as a quote without duplicating an upstream suffix', async () => {
    const f = fixture('-- signed\n第二行');
    await f.service.handle(sendBody({ text: 'first\nsecond\n\n-- signed\n第二行' }), f.ctx);
    const body = f.post.mock.calls[0]![1] as any;
    expect(body.msg_type).toBe('post');
    expect(JSON.parse(body.content).zh_cn.content).toEqual([
      [{ tag: 'text', text: 'first\nsecond', un_escape: true }],
      [{ tag: 'md', text: '> -- signed\n> 第二行' }],
    ]);
  });

  it('rejects an app-scoped mention that cannot be mapped before grant or provider effects', async () => {
    const f = fixture();
    f.resolveUnionId.mockResolvedValue(null);
    await expect(f.service.handle(sendBody({ mentions: [{ openId: 'ou_unmapped', name: 'Target' }] }), f.ctx))
      .rejects.toMatchObject({ code: 'mention_identity_unavailable', status: 409 });
    expect(f.requestGrant).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'not found', response: botPage([]), code: 'mention_bot_not_found', status: 409,
    },
    {
      label: 'ambiguous',
      response: botPage([{ bot_id: 'ou_one', bot_name: 'Bot' }, { bot_id: 'ou_two', bot_name: 'Bot' }]),
      code: 'mention_bot_ambiguous', status: 409,
    },
    {
      label: 'missing scope', response: { status: 403, json: { code: 99991679, msg: 'raw-provider-secret' } },
      code: 'owner_not_authorized', status: 403,
    },
    {
      label: 'provider failure', response: { status: 500, json: { code: 500, msg: 'raw-provider-secret' } },
      code: 'mention_bot_lookup_failed', status: 502,
    },
  ])('fails closed before POST for bot lookup: $label', async ({ response, code, status }) => {
    const f = fixture();
    f.get.mockResolvedValueOnce(response);
    const error = await f.service.handle(sendBody({
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code, status, details: { providerAttempted: false } });
    expect(JSON.stringify(error)).not.toContain('raw-provider-secret');
    expect(JSON.stringify(error)).not.toContain('user-token-fixture');
    expect(f.post).not.toHaveBeenCalled();
  });

  it('fails closed when reply-only bot sending cannot derive a valid chat_id', async () => {
    const f = fixture();
    f.get.mockResolvedValueOnce({ status: 200, json: { code: 0, data: { items: [{ chat_id: 'not-a-chat' }] } } });
    await expect(f.service.handle(sendBody({
      chatId: undefined, replyToMessageId: 'om_root', mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx)).rejects.toMatchObject({ code: 'chat_id_required', status: 400 });
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.post).not.toHaveBeenCalled();
  });

  it.each(['network', 'http', 'business', 'timeout'] as const)('classifies reply-only %s failure as a lookup error without POST', async kind => {
    const f = fixture();
    if (kind === 'network') f.get.mockRejectedValueOnce(new Error('raw-provider-secret'));
    else if (kind === 'http') {
      f.get.mockResolvedValueOnce({ status: 500, json: { code: 0, msg: 'raw-provider-secret' } });
    } else if (kind === 'business') {
      f.get.mockResolvedValueOnce({ status: 200, json: { code: 500, msg: 'raw-provider-secret' } });
    } else f.get.mockImplementationOnce(() => new Promise(() => {}));
    const error = await f.service.handle(sendBody({
      chatId: undefined, replyToMessageId: 'om_root', mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx).catch((cause: unknown) => cause);
    expect(error).toMatchObject({
      code: 'mention_bot_lookup_failed', status: 502, details: { providerAttempted: false },
    });
    expect(JSON.stringify(error)).not.toContain('raw-provider-secret');
    expect(JSON.stringify(error)).not.toContain('user-token-fixture');
    expect(f.post).not.toHaveBeenCalled();
  });

  it('maps reply-only message permission failures to owner authorization without a send', async () => {
    const f = fixture();
    f.get.mockResolvedValueOnce({ status: 403, json: { code: 99991679, msg: 'raw-provider-secret' } });
    await expect(f.service.handle(sendBody({
      chatId: undefined, replyToMessageId: 'om_root', mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx)).rejects.toMatchObject({ code: 'owner_not_authorized', status: 403 });
    expect(f.post).not.toHaveBeenCalled();
  });

  it('rejects an unbounded or incomplete bot listing instead of sending from a prefix', async () => {
    const f = fixture();
    for (let page = 0; page < 20; page++) {
      f.get.mockResolvedValueOnce(botPage([], { hasMore: true, pageToken: `page-${page + 1}` }));
    }
    await expect(f.service.handle(sendBody({
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx)).rejects.toMatchObject({ code: 'mention_bot_lookup_failed', status: 502 });
    expect(f.get).toHaveBeenCalledTimes(20);
    expect(f.post).not.toHaveBeenCalled();
  });

  it('falls back to the larger text envelope when a rich-post request exceeds 30 KB', async () => {
    const f = fixture();
    await f.service.handle(sendBody({ text: 'x'.repeat(31 * 1024) }), f.ctx);
    const [, body] = f.post.mock.calls[0]!;
    expect((body as any).msg_type).toBe('text');
    const content = JSON.parse((body as any).content);
    expect(content.text.endsWith('\n\n-- signed')).toBe(true);
    expect(Buffer.byteLength((body as any).content, 'utf8')).toBeLessThan(150 * 1024);
    expect(f.requestGrant).toHaveBeenCalledTimes(1);
  });

  it('preserves the resolved platform bot_id in long-text fallback after one bot listing', async () => {
    const f = fixture();
    f.get.mockResolvedValueOnce(botPage([{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }]));
    await f.service.handle(sendBody({
      text: 'x'.repeat(31 * 1024), mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx);
    const body = f.post.mock.calls[0]![1] as any;
    expect(body.msg_type).toBe('text');
    expect(JSON.parse(body.content).text)
      .toBe(`<at user_id="ou_platform_bot">Bot</at> ${'x'.repeat(31 * 1024)}\n\n-- signed`);
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.requestGrant).toHaveBeenCalledOnce();
  });

  it('rechecks authority after mention mapping and before requesting a credential', async () => {
    const f = fixture();
    let finishLookup!: (unionId: string | null) => void;
    f.resolveUnionId.mockImplementationOnce(() => new Promise<string | null>(resolve => { finishLookup = resolve; }));
    const pending = f.service.handle(sendBody({ mentions: [{ openId: 'ou_target', name: 'Target' }] }), f.ctx);
    await vi.waitFor(() => { expect(f.resolveUnionId).toHaveBeenCalled(); });
    f.setOwner({ openId: 'ou_other', unionId: 'on_other' });
    finishLookup('on_target');
    await expect(pending).rejects.toMatchObject({ code: 'steward_authority_changed' });
    expect(f.requestGrant).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it('rechecks authority after a suspended bot listing and stops before POST', async () => {
    const f = fixture('-- signed', 1_000);
    let finishLookup!: () => void;
    f.get.mockImplementationOnce(() => new Promise(resolve => {
      finishLookup = () => resolve(botPage([{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }]));
    }));
    const pending = f.service.handle(sendBody({
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx);
    await vi.waitFor(() => { expect(f.get).toHaveBeenCalled(); });
    f.setOwner({ openId: 'ou_other', unionId: 'on_other' });
    finishLookup();
    await expect(pending).rejects.toMatchObject({ code: 'steward_authority_changed' });
    expect(f.post).not.toHaveBeenCalled();
  });

  it('rechecks authority after a suspended reply chat lookup and stops before POST', async () => {
    const f = fixture('', 1_000);
    f.get.mockResolvedValue(botPage([{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }]));
    let finishLookup!: () => void;
    f.get.mockImplementationOnce(() => new Promise(resolve => {
      finishLookup = () => resolve({
        status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_from_reply' }] } },
      });
    }));
    const pending = f.service.handle(sendBody({
      chatId: undefined, replyToMessageId: 'om_root', mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx);
    await vi.waitFor(() => { expect(f.get).toHaveBeenCalledOnce(); });
    f.setOwner({ openId: 'ou_other', unionId: 'on_other' });
    finishLookup();
    await expect(pending).rejects.toMatchObject({ code: 'steward_authority_changed' });
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.post).not.toHaveBeenCalled();
  });

  it('rejects ambiguous or incorrectly namespaced mention identities at the IPC boundary', async () => {
    const f = fixture();
    for (const mentions of [
      [{ name: 'Target' }],
      [{ openId: 'ou_target', unionId: 'on_target', name: 'Target' }],
      [{ userId: 'on_not_a_user_id', name: 'Target' }],
      [{ userId: 'cli_not_a_user_id', name: 'Target' }],
      [{ botName: 'Bot', userId: 'tenant_user', name: 'Target' }],
      [{ botName: '   ', name: 'Target' }],
      [{ botName: 'Same', name: 'One' }, { botName: 'Same', name: 'Two' }],
      [{ openId: 'ou_bad id', name: 'Target' }],
    ]) {
      await expect(f.service.handle(sendBody({ mentions }), f.ctx))
        .rejects.toMatchObject({ code: 'invalid_mentions', status: 400 });
    }
    expect(f.requestGrant).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it('enforces the cli_ boundary in the shared sender without relying on the Steward parser', async () => {
    const requestGrant = vi.fn(async () => GRANT);
    const post = vi.fn(async () => ({ status: 200, json: { code: 0 } }));
    const get = vi.fn(async () => ({ status: 200, json: { code: 0 } }));
    expect(await sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_steward', larkAppSecret: 'not-used' },
      owner: { unionId: 'on_owner' }, sessionId: 'sess_steward',
      target: { chatId: 'oc_target' }, text: 'body',
      mentions: [{ userId: 'cli_target', name: 'Bot' }], clientRequestId: 'direct-request',
    }, { requestGrant, post, get })).toEqual({ ok: false, code: 'invalid_mentions', providerAttempted: false });
    expect(requestGrant).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    { replyInThread: false, expected: false },
    { replyInThread: true, expected: true },
  ])('uses the reply endpoint with reply_in_thread=$expected', async ({ replyInThread, expected }) => {
    const f = fixture('');
    await f.service.handle(sendBody({
      chatId: undefined, replyToMessageId: 'om_root/unsafe', replyInThread,
    }), f.ctx).catch((error: unknown) => error);
    // The daemon rejects non-canonical IDs before any grant/provider effect.
    expect(f.requestGrant).not.toHaveBeenCalled();

    await f.service.handle(sendBody({
      chatId: undefined, replyToMessageId: 'om_root', replyInThread,
    }), f.ctx);
    const [url, body] = f.post.mock.calls[0]!;
    expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages/om_root/reply');
    expect(body).toMatchObject({ reply_in_thread: expected });
    expect(JSON.parse((body as any).content).text).toBe('body');
  });

  it('fails closed for non-Steward bots and non-Steward chats before grant or send', async () => {
    const f = fixture();
    await expect(f.service.handle(sendBody(), { ...f.ctx, chatId: 'oc_other' }))
      .rejects.toMatchObject({ code: 'steward_session_required', status: 403 });
    f.setBot({ larkAppId: 'cli_steward', larkAppSecret: '', steward: { enabled: false, chatId: 'oc_steward' } });
    await expect(f.service.handle(sendBody(), f.ctx))
      .rejects.toMatchObject({ code: 'steward_session_required', status: 403 });
    expect(f.requestGrant).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it.each([
    { grant: { ok: false as const, reason: 'unbound' as const }, code: 'platform_unbound', status: 503 },
    { grant: { ok: false as const, reason: 'not_deployed' as const, status: 404 }, code: 'platform_send_as_user_unsupported', status: 501 },
    { grant: { ok: false as const, reason: 'not_authorized' as const, error: 'credential_not_found', authorizeUrl: 'https://platform.example/credentials?next=%2Fowner' }, code: 'owner_not_authorized', status: 403 },
  ])('maps $code without leaking credential material', async ({ grant, code, status }) => {
    const f = fixture();
    f.requestGrant.mockResolvedValueOnce(grant as any);
    const error = await f.service.handle(sendBody(), f.ctx).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(StewardRequestError);
    expect(error).toMatchObject({ code, status });
    if (code === 'owner_not_authorized') expect(error.details.authorizeUrl).toBe(grant.authorizeUrl);
    expect(JSON.stringify(error)).not.toContain('user-token-fixture');
    expect(f.post).not.toHaveBeenCalled();
  });

  it('revalidates authority after the grant and stops before the provider effect', async () => {
    const f = fixture();
    f.requestGrant.mockImplementationOnce(async () => {
      f.setBot({ larkAppId: 'cli_steward', larkAppSecret: '', steward: { enabled: false, chatId: 'oc_steward' } });
      return GRANT;
    });
    await expect(f.service.handle(sendBody(), f.ctx))
      .rejects.toMatchObject({ code: 'steward_session_required', status: 403 });
    expect(f.post).not.toHaveBeenCalled();
  });

  it('replays a completed request and rejects reuse with a different canonical payload', async () => {
    const f = fixture();
    const first = await f.service.handle(sendBody(), f.ctx);
    const replay = await f.service.handle(sendBody(), f.ctx);
    expect(replay).toMatchObject({ messageId: first.messageId, replayed: true });
    expect(f.post).toHaveBeenCalledTimes(1);
    expect(f.requestGrant).toHaveBeenCalledTimes(1);
    await expect(f.service.handle(sendBody({ text: 'changed' }), f.ctx))
      .rejects.toMatchObject({ code: 'client_request_id_reused', status: 409 });
    expect(f.post).toHaveBeenCalledTimes(1);
  });

  it('includes bot names in replay fingerprints independently of display names', async () => {
    const f = fixture();
    f.get.mockResolvedValue(botPage([{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }]));
    const body = sendBody({ mentions: [{ botName: 'Bot', name: 'Bot' }] });
    await f.service.handle(body, f.ctx);
    expect(await f.service.handle(body, f.ctx)).toMatchObject({ replayed: true });
    await expect(f.service.handle(sendBody({ mentions: [{ botName: 'Other', name: 'Bot' }] }), f.ctx))
      .rejects.toMatchObject({ code: 'client_request_id_reused', status: 409 });
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.post).toHaveBeenCalledOnce();
  });

  it('includes bot names in canonical byte limits independently of display names', async () => {
    const oversized = fixture();
    await expect(oversized.service.handle(sendBody({
      text: 'x'.repeat(128 * 1024 - 100),
      mentions: [{ botName: 'B'.repeat(200), name: 'B' }],
    }), oversized.ctx)).rejects.toMatchObject({ code: 'text_too_large', status: 413 });
    expect(oversized.requestGrant).not.toHaveBeenCalled();
    expect(oversized.post).not.toHaveBeenCalled();
  });

  it('namespaces identical caller keys by bot, session and owner before the shared provider hash', async () => {
    const f = fixture();
    await f.service.handle(sendBody({ clientRequestId: 'shared-key', text: 'first', chatId: 'oc_first' }), {
      ...f.ctx, sessionId: 'sess_a',
    });
    await f.service.handle(sendBody({ clientRequestId: 'shared-key', text: 'second', chatId: 'oc_second' }), {
      ...f.ctx, sessionId: 'sess_b',
    });
    expect(f.post).toHaveBeenCalledTimes(2);
    const firstUuid = (f.post.mock.calls[0]![1] as any).uuid;
    const secondUuid = (f.post.mock.calls[1]![1] as any).uuid;
    expect(firstUuid).not.toBe(secondUuid);
    expect(Buffer.byteLength(firstUuid)).toBe(50);
    expect(Buffer.byteLength(secondUuid)).toBe(50);
  });

  it('marks a provider timeout as outcome-unknown and keeps the same retry uuid', async () => {
    const f = fixture();
    f.post.mockImplementation(() => new Promise(() => {}));
    const error = await f.service.handle(sendBody(), f.ctx).catch((cause: unknown) => cause);
    expect(error).toMatchObject({
      code: 'lark_send_network', status: 502,
      details: { providerAttempted: true, outcomeUnknown: true, retryHint: 'reuse_client_request_id' },
    });
    expect(JSON.stringify(error)).not.toContain('user-token-fixture');
  });
});
