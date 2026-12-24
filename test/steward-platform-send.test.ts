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
  const requestGrant = vi.fn(async () => GRANT);
  const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_owner_sent' } } }));
  const service = new StewardHostService({
    bot: () => bot,
    owner: () => ({ openId: 'ou_owner', unionId: 'on_owner' }),
    localMachineId: () => 'machine_local',
    listLocalSessions: async () => [],
    readLocalSessionMessages: async () => ({ status: 404, body: { ok: false, error: 'session_not_found' } }),
    platformCredentialsUrl: () => 'https://platform.example/credentials',
    sendOverrides: { requestGrant, post },
    sendTimeoutMs: 5,
  });
  return {
    service, requestGrant, post,
    setBot: (next: StewardHostBot) => { bot = next; },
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
  it('uses the shared grant/OpenAPI path for top-level text, explicit mentions and one configured signature', async () => {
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
    const text = JSON.parse((body as any).content).text as string;
    expect(text).toContain('<at user_id="ou_target">A &amp; &lt;B&gt; &quot;C&quot;</at> hello');
    expect(text).toContain('&lt;at user_id="ou_not_explicit">not-a-mention&lt;/at&gt;');
    expect(text.endsWith('\n\n-- signed')).toBe(true);
    expect(text.split('-- signed')).toHaveLength(2);
    expect(Buffer.byteLength((body as any).uuid)).toBe(50);
    expect(options).toMatchObject({ headers: { authorization: 'Bearer user-token-fixture' }, freshConnection: true });
    expect(f.ctx.assertCurrent.mock.calls.length).toBeGreaterThanOrEqual(3);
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
