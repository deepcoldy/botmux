import { describe, expect, it, vi } from 'vitest';
import { StewardHostService, StewardRequestError, type StewardHostBot } from '../src/core/steward/service.js';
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

function fixture(signature = '-- signed') {
  let bot: StewardHostBot = {
    larkAppId: 'cli_steward', larkAppSecret: 'not-used',
    steward: { enabled: true, chatId: 'oc_steward', ...(signature ? { ownerSendSignature: signature } : {}) },
  };
  let owner: { openId: string; unionId: string } = { openId: 'ou_owner', unionId: 'on_owner' };
  const requestGrant = vi.fn(async () => GRANT);
  const resolveUnionId = vi.fn(async (_appId: string, openId: string) => openId === 'ou_target' ? 'on_target' : null);
  const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_owner_sent' } } }));
  const service = new StewardHostService({
    bot: () => bot,
    owner: () => owner,
    localMachineId: () => 'machine_local',
    listLocalSessions: async () => [],
    readLocalSessionMessages: async () => ({ status: 404, body: { ok: false, error: 'session_not_found' } }),
    platformCredentialsUrl: () => 'https://platform.example/credentials',
    sendOverrides: { requestGrant, resolveUnionId, post },
    sendTimeoutMs: 5,
  });
  return {
    service, requestGrant, resolveUnionId, post,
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

  it('rejects ambiguous or incorrectly namespaced mention identities at the IPC boundary', async () => {
    const f = fixture();
    for (const mentions of [
      [{ name: 'Target' }],
      [{ openId: 'ou_target', unionId: 'on_target', name: 'Target' }],
      [{ userId: 'on_not_a_user_id', name: 'Target' }],
      [{ openId: 'ou_bad id', name: 'Target' }],
    ]) {
      await expect(f.service.handle(sendBody({ mentions }), f.ctx))
        .rejects.toMatchObject({ code: 'invalid_mentions', status: 400 });
    }
    expect(f.requestGrant).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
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
