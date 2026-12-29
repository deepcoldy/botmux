import { describe, expect, it, vi } from 'vitest';
import { StewardHostService, StewardRequestError, freshExpectedWorktreeBindingMatches, type StewardHostBot } from '../src/core/steward/service.js';
import { sendOwnerTextViaPlatform } from '../src/core/owner-platform-send.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';
import { buildOwnerSignedPayload } from '../src/core/owner-send-payload.js';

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

function fixture(signature = '-- signed', sendTimeoutMs = 5, sendTotalTimeoutMs?: number) {
  let bot: StewardHostBot = {
    larkAppId: 'cli_steward', larkAppSecret: 'not-used',
    steward: { enabled: true, chatId: 'oc_steward', ...(signature ? { ownerSendSignature: signature } : {}) },
  };
  let owner: { openId: string; unionId: string } = { openId: 'ou_owner', unionId: 'on_owner' };
  let expectedBindingMatches = true;
  const checkExpectedWorktreeBinding = vi.fn(() => expectedBindingMatches);
  const requestGrant = vi.fn(async () => GRANT);
  const resolveUnionId = vi.fn(async (_appId: string, openId: string) => openId === 'ou_target' ? 'on_target' : null);
  const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_owner_sent' } } }));
  const send = vi.fn(sendOwnerTextViaPlatform);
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
    send,
    sendOverrides: { requestGrant, resolveUnionId, post, get },
    checkExpectedWorktreeBinding,
    sendTimeoutMs,
    ...(sendTotalTimeoutMs !== undefined ? { sendTotalTimeoutMs } : {}),
  });
  return {
    service, requestGrant, resolveUnionId, post, get, send, checkExpectedWorktreeBinding,
    setBot: (next: StewardHostBot) => { bot = next; },
    setOwner: (next: { openId: string; unionId: string }) => { owner = next; },
    setExpectedBindingMatches: (next: boolean) => { expectedBindingMatches = next; },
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
  it('preflight requests the exact owner grant without sending or reserving a replay key', async () => {
    const f = fixture();
    await expect(f.service.handle({
      action: 'check-send-as-owner', text: 'body', mentions: [],
    }, f.ctx)).resolves.toEqual({ authorized: true, ownerUnionId: 'on_owner' });
    expect(f.requestGrant).toHaveBeenCalledWith({
      tool: 'lark-cli', unionId: 'on_owner', appId: 'cli_steward', sessionId: 'sess_steward',
      requiredScopes: ['im:message.send_as_user'],
    }, {});
    expect(f.post).not.toHaveBeenCalled();
    // Preflight did not reserve the send key used by a later real request.
    await f.service.handle(sendBody({ clientRequestId: 'preflight' }), f.ctx);
    expect(f.post).toHaveBeenCalledOnce();
  });

  it('preflight includes bot-roster read scope whenever a bot mention is possible', async () => {
    const f = fixture();
    await f.service.handle({
      action: 'check-send-as-owner', text: 'body',
      mentions: [{ botName: 'Worker', name: 'Worker' }],
    }, f.ctx);
    expect(f.requestGrant).toHaveBeenCalledWith(expect.objectContaining({
      requiredScopes: ['im:message.send_as_user', 'im:chat.members:read'],
    }), {});
    expect(f.post).not.toHaveBeenCalled();
  });

  it('fails preflight closed on grant denial/errors and non-Steward sessions', async () => {
    for (const behavior of ['deny', 'throw'] as const) {
      const f = fixture();
      if (behavior === 'deny') {
        f.requestGrant.mockResolvedValueOnce({
          ok: false, reason: 'not_authorized', error: 'required_scopes_not_granted',
          authorizeUrl: 'https://platform.example/credentials',
        } as any);
      } else {
        f.requestGrant.mockRejectedValueOnce(new Error('network'));
      }
      await expect(f.service.handle({ action: 'check-send-as-owner', text: 'body', mentions: [] }, f.ctx))
        .rejects.toMatchObject(behavior === 'deny'
          ? { code: 'owner_not_authorized', status: 403, details: expect.objectContaining({ authorizeUrl: 'https://platform.example/credentials' }) }
          : { code: 'credential_grant_unavailable', status: 503 });
      expect(f.requestGrant).toHaveBeenCalledOnce();
      expect(f.post).not.toHaveBeenCalled();
    }
    const nonSteward = fixture();
    await expect(nonSteward.service.handle(
      { action: 'check-send-as-owner', text: 'body', mentions: [] },
      { ...nonSteward.ctx, chatId: 'oc_other' },
    )).rejects.toMatchObject({ code: 'steward_session_required' });
    expect(nonSteward.requestGrant).not.toHaveBeenCalled();
  });

  it('preflight applies canonical and nested provider JSON byte limits before grant', async () => {
    for (const { text, mentions } of [
      { text: 'x'.repeat(128 * 1024 - 100), mentions: [{ botName: 'B'.repeat(200), name: 'B' }] },
      { text: '"'.repeat(122_880), mentions: [] },
      { text: '\\'.repeat(122_880), mentions: [] },
      { text: '\u0001'.repeat(30_000), mentions: [] },
    ]) {
      const f = fixture();
      await expect(f.service.handle({ action: 'check-send-as-owner', text, mentions }, f.ctx))
        .rejects.toMatchObject({ code: 'text_too_large', status: 413 });
      expect(f.requestGrant).not.toHaveBeenCalled();
      expect(f.post).not.toHaveBeenCalled();
    }
  });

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
        { tag: 'text', text: ' hello &lt;at user_id="ou_not_explicit"&gt;not-a-mention&lt;/at&gt;', un_escape: true },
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
    }), { signal: expect.any(AbortSignal) });
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.get.mock.calls.map(call => call[0])).toEqual([
      'https://open.feishu.cn/open-apis/im/v1/chats/oc_target/members/bots',
      'https://open.feishu.cn/open-apis/im/v1/chats/oc_target/members/bots?page_token=next-page',
    ]);
    expect(f.get.mock.calls[0]![1]).toMatchObject({
      headers: { authorization: 'Bearer user-token-fixture' }, freshConnection: true,
      maxResponseBytes: expect.any(Number),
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

  it('rejects bot mentions with a reply target at IPC before grant or provider effects', async () => {
    const f = fixture();
    await expect(f.service.handle(sendBody({
      chatId: 'oc_explicit', replyToMessageId: 'om_root',
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx)).rejects.toMatchObject({ code: 'bot_mention_reply_unsupported', status: 400 });
    expect(f.send).not.toHaveBeenCalled();
    expect(f.requestGrant).not.toHaveBeenCalled();
    expect(f.get).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it('defaults an unsigned Steward send to Markdown post with structured leading mentions', async () => {
    const f = fixture('');
    await f.service.handle(sendBody({
      text: '# 结论\n\n**正文**',
      mentions: [{ unionId: 'on_other', name: 'Target' }],
    }), f.ctx);
    const body = f.post.mock.calls[0]![1] as any;
    expect(body.msg_type).toBe('post');
    expect(JSON.parse(body.content).zh_cn.content).toEqual([
      [
        { tag: 'at', user_id: 'on_other' },
        { tag: 'text', text: ' ', un_escape: true },
        { tag: 'text', text: '结论', style: ['bold'], un_escape: true },
      ],
      [{ tag: 'md', text: '**正文**' }],
    ]);
    expect(f.resolveUnionId).not.toHaveBeenCalled();
  });

  it('keeps signed --plain bodies literal while retaining structured mentions and the signature', async () => {
    const f = fixture();
    await f.service.handle(sendBody({
      plain: true, text: '**literal**',
      mentions: [{ unionId: 'on_other', name: 'Target' }],
    }), f.ctx);
    const body = f.post.mock.calls[0]![1] as any;
    expect(JSON.parse(body.content).zh_cn.content).toEqual([
      [
        { tag: 'at', user_id: 'on_other' },
        { tag: 'text', text: ' **literal**', un_escape: true },
      ],
      [{ tag: 'md', text: '> -- signed' }],
    ]);
  });

  it('resolves inline mentions outside code for the shared unsigned sender', async () => {
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_inline' } } }));
    const resolveUnionId = vi.fn(async () => 'on_target');
    await sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_steward', larkAppSecret: 'not-used' },
      owner: { unionId: 'on_owner' }, sessionId: 'sess_steward',
      target: { chatId: 'oc_target' },
      text: '**前** <at user_id="ou_target">Target</at> **后**\n\n`<at user_id="ou_code">literal</at>`',
      clientRequestId: 'inline-without-signature',
    }, { requestGrant: vi.fn(async () => GRANT), resolveUnionId, post });
    expect(resolveUnionId).toHaveBeenCalledOnce();
    expect(resolveUnionId).toHaveBeenCalledWith('cli_steward', 'ou_target', undefined);
    const content = JSON.parse((post.mock.calls[0]![1] as any).content).zh_cn.content;
    expect(content[0]).toEqual([
      { tag: 'text', text: '前', style: ['bold'], un_escape: true },
      { tag: 'text', text: ' ', un_escape: true },
      { tag: 'at', user_id: 'on_target' },
      { tag: 'text', text: ' ', un_escape: true },
      { tag: 'text', text: '后', style: ['bold'], un_escape: true },
    ]);
    expect(content[1][0].tag).toBe('md');
    expect(content[1][0].text).toContain('&lt;at user_id="ou_code"&gt;');
  });

  it.each([false, true])('rebuilds byte-identical URL, body, uuid and beforeSend identity with plain=%s', async plain => {
    const requests: Array<{ url: string; body: unknown; identity: unknown }> = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      let identity: unknown;
      const post = vi.fn(async (url: string, body: unknown) => {
        requests.push({ url, body, identity });
        return { status: 200, json: { code: 0, data: { message_id: 'om_replay' } } };
      });
      await sendOwnerTextViaPlatform({
        bot: { larkAppId: 'cli_steward', larkAppSecret: 'not-used' },
        owner: { unionId: 'on_owner' }, sessionId: 'sess_steward',
        target: { chatId: 'oc_target' }, text: '# 标题\n\n**正文**',
        ownerSendSignature: '-- signed', plain,
        mentions: [{ unionId: 'on_target', name: 'Target' }],
        clientRequestId: 'deterministic-owner-request',
        beforeSend: value => { identity = value; },
      }, { requestGrant: vi.fn(async () => GRANT), post });
    }
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toBe(requests[1]!.url);
    expect(JSON.stringify(requests[0]!.body)).toBe(JSON.stringify(requests[1]!.body));
    expect((requests[0]!.body as any).uuid).toBe((requests[1]!.body as any).uuid);
    expect(requests[0]!.identity).toEqual(requests[1]!.identity);
    expect(requests[0]!.identity).toMatchObject({ provider: 'lark-send-as-user' });
  });

  it('keeps the --plain text payload without a signature and accepts stable user_id/union_id mentions', async () => {
    const f = fixture('');
    await f.service.handle(sendBody({
      plain: true,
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
      [{ tag: 'md', text: 'first\nsecond' }],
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

  it.each([undefined, false])('rejects a nonempty page_token without affirmative has_more=%s', async hasMore => {
    const f = fixture();
    f.get.mockResolvedValueOnce({
      status: 200,
      json: { code: 0, data: {
        items: [{ bot_id: 'ou_prefix_bot', bot_name: 'Bot' }],
        ...(hasMore !== undefined ? { has_more: hasMore } : {}),
        page_token: 'next-page',
      } },
    });
    await expect(f.service.handle(sendBody({
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx)).rejects.toMatchObject({ code: 'mention_bot_lookup_failed', status: 502 });
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.post).not.toHaveBeenCalled();
  });

  it.each([7, true, { token: 'next' }, ['next']])('rejects non-string final page_token=%j without POST', async pageToken => {
    for (const hasMore of [undefined, false]) {
      const f = fixture();
      f.get.mockResolvedValueOnce({
        status: 200,
        json: { code: 0, data: {
          items: [{ bot_id: 'ou_prefix_bot', bot_name: 'Bot' }],
          ...(hasMore !== undefined ? { has_more: hasMore } : {}),
          page_token: pageToken,
        } },
      });
      await expect(f.service.handle(sendBody({
        mentions: [{ botName: 'Bot', name: 'Bot' }],
      }), f.ctx)).rejects.toMatchObject({ code: 'mention_bot_lookup_failed', status: 502 });
      expect(f.get).toHaveBeenCalledOnce();
      expect(f.post).not.toHaveBeenCalled();
    }
  });

  it.each([null, ''])('accepts a protocol-empty final page_token=%s', async pageToken => {
    const f = fixture();
    f.get.mockResolvedValueOnce({
      status: 200,
      json: { code: 0, data: {
        items: [{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }],
        has_more: false, page_token: pageToken,
      } },
    });
    await f.service.handle(sendBody({
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx);
    expect(f.post).toHaveBeenCalledOnce();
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

  it('falls back when nested JSON escaping pushes only the complete request above 30 KB', async () => {
    const f = fixture();
    const text = '"'.repeat(10_000);
    const rich = buildOwnerSignedPayload({ body: text, signature: '-- signed' });
    expect(Buffer.byteLength(rich.content, 'utf8')).toBeLessThan(30 * 1024);
    const richRequest = {
      receive_id: 'oc_target', ...rich, uuid: 'u'.repeat(50),
    };
    expect(Buffer.byteLength(JSON.stringify(richRequest), 'utf8')).toBeGreaterThan(30 * 1024);

    await f.service.handle(sendBody({ text }), f.ctx);
    const body = f.post.mock.calls[0]![1] as any;
    expect(body.msg_type).toBe('text');
    expect(JSON.parse(body.content).text).toBe(`${text}\n\n-- signed`);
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

  it('rechecks request cancellation after the last bot listing and stops before POST', async () => {
    const f = fixture('', 1_000);
    const controller = new AbortController();
    let finishLookup!: () => void;
    f.get.mockImplementationOnce(() => new Promise(resolve => {
      finishLookup = () => resolve(botPage([{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }]));
    }));
    const pending = f.service.handle(sendBody({
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), { ...f.ctx, signal: controller.signal } as any);
    await vi.waitFor(() => { expect(f.get).toHaveBeenCalled(); });
    controller.abort();
    finishLookup();
    await expect(pending).rejects.toMatchObject({ code: 'steward_request_cancelled' });
    expect(f.post).not.toHaveBeenCalled();
  });

  it('marks the overall deadline as outcome-unknown once POST has started', async () => {
    vi.useFakeTimers();
    const f = fixture('', 1_000, 20);
    f.get.mockResolvedValue(botPage([{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }]));
    f.post.mockImplementation((_url: string, _body: unknown, options: any) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    let outcome: any;
    const pending = f.service.handle(sendBody({
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx).catch((error: unknown) => { outcome = error; });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.post).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(20);
      expect(outcome).toMatchObject({
        code: 'steward_send_timeout', status: 502,
        details: { providerAttempted: true, outcomeUnknown: true, retryHint: 'reuse_client_request_id' },
      });
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;
      vi.useRealTimers();
    }
  });

  it('bounds the whole bot lookup below the per-request timeout', async () => {
    vi.useFakeTimers();
    const f = fixture('', 1_000, 20);
    f.get.mockImplementation((_url: string, options: any) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    let outcome: any;
    const pending = f.service.handle(sendBody({
      mentions: [{ botName: 'Bot', name: 'Bot' }],
    }), f.ctx).catch((error: unknown) => { outcome = error; });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.get).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(20);
      expect(outcome).toMatchObject({ code: 'steward_send_timeout', status: 502 });
      expect(f.post).not.toHaveBeenCalled();
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;
      vi.useRealTimers();
    }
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

  it('rejects a non-boolean plain flag before grant or provider effects', async () => {
    const f = fixture();
    await expect(f.service.handle(sendBody({ plain: 'yes' }), f.ctx))
      .rejects.toMatchObject({ code: 'invalid_plain_flag', status: 400 });
    expect(f.requestGrant).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it('propagates parent cancellation through the shared sender immediately before POST', async () => {
    const controller = new AbortController();
    const get = vi.fn(async () => botPage([{ bot_id: 'ou_platform_bot', bot_name: 'Bot' }]));
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_late' } } }));
    const pending = sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_steward', larkAppSecret: 'not-used' },
      owner: { unionId: 'on_owner' }, sessionId: 'sess_steward',
      target: { chatId: 'oc_target' }, text: 'body', signal: controller.signal,
      mentions: [{ botName: 'Bot', name: 'Bot' }], clientRequestId: 'shared-cancel',
      beforeSend: () => { controller.abort(); },
    }, { requestGrant: vi.fn(async () => GRANT), post, get });
    expect(await pending).toEqual({ ok: false, code: 'steward_request_cancelled', providerAttempted: false });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(post).not.toHaveBeenCalled();
  });

  it('enforces the reply boundary in the shared sender without relying on IPC parsing', async () => {
    const requestGrant = vi.fn(async () => GRANT);
    const post = vi.fn(async () => ({ status: 200, json: { code: 0 } }));
    const get = vi.fn(async () => ({ status: 200, json: { code: 0 } }));
    expect(await sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_steward', larkAppSecret: 'not-used' },
      owner: { unionId: 'on_owner' }, sessionId: 'sess_steward',
      target: { chatId: 'oc_target', replyToMessageId: 'om_root' }, text: 'body',
      mentions: [{ botName: 'Bot', name: 'Bot' }], clientRequestId: 'direct-reply-request',
    }, { requestGrant, post, get })).toEqual({
      ok: false, code: 'bot_mention_reply_unsupported', providerAttempted: false,
    });
    expect(requestGrant).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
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
    expect(JSON.parse((body as any).content).zh_cn.content).toEqual([
      [{ tag: 'md', text: 'body' }],
    ]);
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

  it('revalidates the expected worktree binding after grant and before provider POST', async () => {
    const f = fixture();
    f.requestGrant.mockImplementationOnce(async () => {
      f.setExpectedBindingMatches(false);
      return GRANT;
    });
    await expect(f.service.handle(sendBody({
      expectedBinding: { larkAppId: 'cli_worker', workingDir: '/tmp/task-worktree' },
    }), f.ctx)).rejects.toMatchObject({ code: 'worktree_binding_changed', status: 409 });
    expect(f.checkExpectedWorktreeBinding).toHaveBeenLastCalledWith({
      larkAppId: 'cli_worker', chatId: 'oc_target', workingDir: '/tmp/task-worktree',
    });
    expect(f.post).not.toHaveBeenCalled();
  });

  it('checks the real bots.json binding again after a real unbind', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'steward-expected-binding-'));
    const botsPath = join(root, 'bots.json');
    const worktree = join(root, 'repo-wt-task');
    vi.stubEnv('BOTS_CONFIG', botsPath);
    try {
      writeFileSync(botsPath, JSON.stringify([{
        larkAppId: 'cli_binding_probe', larkAppSecret: 'unused', cliId: 'codex', workingDir: root, allowedUsers: [],
      }]));
      const registry = await import('../src/bot-registry.js');
      for (const cfg of registry.loadBotConfigs()) registry.registerBot(cfg);
      const oncall = await import('../src/services/oncall-store.js');
      await oncall.bindOncall('cli_binding_probe', 'oc_task', worktree);
      expect(freshExpectedWorktreeBindingMatches({
        larkAppId: 'cli_binding_probe', chatId: 'oc_task', workingDir: worktree,
      })).toBe(true);
      await oncall.unbindOncall('cli_binding_probe', 'oc_task');
      expect(freshExpectedWorktreeBindingMatches({
        larkAppId: 'cli_binding_probe', chatId: 'oc_task', workingDir: worktree,
      })).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      vi.unstubAllEnvs();
    }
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
    await expect(f.service.handle(sendBody({ plain: true }), f.ctx))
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

  it('rejects markup-like bot names that make different structured mentions share canonical text', async () => {
    const f = fixture();
    f.get.mockResolvedValue(botPage([{ bot_id: 'ou_platform_bot', bot_name: 'X' }]));
    await f.service.handle(sendBody({
      clientRequestId: 'structured-mentions',
      mentions: [{ botName: 'X', name: 'N' }, { userId: 'H', name: 'M' }],
    }), f.ctx);
    await expect(f.service.handle(sendBody({
      clientRequestId: 'structured-mentions',
      mentions: [{ botName: 'X">N</at> <at user_id="H', name: 'M' }],
    }), f.ctx)).rejects.toMatchObject({ code: 'client_request_id_reused', status: 409 });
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
