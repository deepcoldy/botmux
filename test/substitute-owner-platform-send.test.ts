import { describe, expect, it, vi } from 'vitest';
import {
  sendSubstituteOwnerPlatform,
  substituteOwnerPlatformUuid,
  type SubstituteOwnerPlatformSendInput,
} from '../src/core/substitute-owner-platform-send.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';

const OWNER_POLICY = {
  personal: true as const,
  transport: 'platform' as const,
  personalOwner: { unionId: 'on_owner' },
};

function grantResult(expiresAt = Date.now() + 60_000) {
  return {
    ok: true as const,
    value: {
      tool: 'lark-cli' as const,
      unionId: 'on_owner',
      expiresAt,
      variables: {
        LARKSUITE_CLI_APP_ID: 'cli_platform',
        LARKSUITE_CLI_USER_ACCESS_TOKEN: 'user-token-fixture',
      },
      grantedScopes: [...SEND_AS_USER_OAUTH_SCOPES],
    },
  };
}

function input(patch: Partial<SubstituteOwnerPlatformSendInput> = {}): SubstituteOwnerPlatformSendInput {
  return {
    bot: { larkAppId: 'cli_target', larkAppSecret: 'not-used' },
    ownerPolicy: OWNER_POLICY,
    sessionId: 'session-platform',
    chatId: 'oc_group',
    target: { mode: 'plain', chatId: 'oc_group' },
    text: 'signed answer',
    clientRequestId: 'stable-turn-request',
    beforeGrant: vi.fn(),
    beforeSend: vi.fn(),
    ...patch,
  };
}

function successPost() {
  return vi.fn(async () => ({ status: 200, json: { code: 0, msg: 'ok', data: { message_id: 'om_platform' } } }));
}

describe('substitute owner platform OpenAPI transport', () => {
  it('requests only the on-demand scope and sends a deterministic 50-byte-uuid text message', async () => {
    const requestGrant = vi.fn(async () => grantResult());
    const post = successPost();
    const result = await sendSubstituteOwnerPlatform(input(), { requestGrant, post });
    expect(result).toEqual({ ok: true, messageId: 'om_platform' });
    expect(requestGrant).toHaveBeenCalledWith({
      tool: 'lark-cli', unionId: 'on_owner', appId: 'cli_target', sessionId: 'session-platform',
      requiredScopes: ['im:message.send_as_user'],
    }, {});
    expect(post).toHaveBeenCalledOnce();
    const [url, body, options] = post.mock.calls[0];
    expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id');
    expect(body).toEqual({
      receive_id: 'oc_group', msg_type: 'text', content: JSON.stringify({ text: 'signed answer' }),
      uuid: substituteOwnerPlatformUuid('stable-turn-request'),
    });
    expect(Buffer.byteLength(body.uuid)).toBe(50);
    expect(body.uuid).toBe(substituteOwnerPlatformUuid('stable-turn-request'));
    expect(body.uuid).not.toBe(substituteOwnerPlatformUuid('another-turn-request'));
    expect(options).toMatchObject({
      headers: { authorization: 'Bearer user-token-fixture' }, freshConnection: true,
    });
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    { mode: 'quote' as const, replyInThread: false, brand: undefined, origin: 'https://open.feishu.cn' },
    { mode: 'thread' as const, replyInThread: true, brand: 'lark' as const, origin: 'https://open.larksuite.com' },
  ])('uses the reply endpoint for $mode with reply_in_thread=$replyInThread', async ({ mode, replyInThread, brand, origin }) => {
    const post = successPost();
    const result = await sendSubstituteOwnerPlatform(input({
      bot: { larkAppId: 'cli_target', larkAppSecret: 'not-used', ...(brand ? { brand } : {}) },
      target: { mode, rootMessageId: 'om_root/unsafe?' },
      clientRequestId: '中文 id 也通过确定性哈希',
    }), { requestGrant: vi.fn(async () => grantResult()), post });
    expect(result.ok).toBe(true);
    const [url, body] = post.mock.calls[0];
    expect(url).toBe(`${origin}/open-apis/im/v1/messages/${encodeURIComponent('om_root/unsafe?')}/reply`);
    expect(body).toEqual({
      msg_type: 'text', content: JSON.stringify({ text: 'signed answer' }),
      reply_in_thread: replyInThread, uuid: substituteOwnerPlatformUuid('中文 id 也通过确定性哈希'),
    });
    expect(body).not.toHaveProperty('receive_id');
  });

  it('resolves a frozen open_id without allowing live config to choose another owner', async () => {
    const requestGrant = vi.fn(async () => grantResult());
    const resolveUnionId = vi.fn(async () => 'on_owner');
    await sendSubstituteOwnerPlatform(input({
      ownerPolicy: { ...OWNER_POLICY, personalOwner: { openId: 'ou_owner' } },
    }), { requestGrant, resolveUnionId, post: successPost() });
    expect(resolveUnionId).toHaveBeenCalledWith('cli_target', 'ou_owner', undefined);
    expect(requestGrant.mock.calls[0][0].unionId).toBe('on_owner');
  });

  it('fails closed for attachments and missing owner identity before credential or provider calls', async () => {
    const requestGrant = vi.fn(async () => grantResult());
    const post = successPost();
    expect(await sendSubstituteOwnerPlatform(input({ attachments: [{ name: 'reply.md' }] }), { requestGrant, post }))
      .toEqual({ ok: false, code: 'attachments_unsupported', providerAttempted: false });
    expect(await sendSubstituteOwnerPlatform(input({ ownerPolicy: { personal: true, transport: 'platform' } }), { requestGrant, post }))
      .toEqual({ ok: false, code: 'owner_union_id_required', providerAttempted: false });
    expect(requestGrant).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('never falls back to Bot delivery when the scoped grant is denied', async () => {
    const post = successPost();
    const beforeSend = vi.fn();
    const result = await sendSubstituteOwnerPlatform(input({ beforeSend }), {
      requestGrant: vi.fn(async () => ({ ok: false as const, reason: 'not_authorized' as const, error: 'credential_reauth_required' })),
      post,
    });
    expect(result).toEqual({ ok: false, code: 'owner_not_authorized', providerAttempted: false });
    expect(beforeSend).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('rechecks token expiry and both authority fences before sending', async () => {
    const beforeSend = vi.fn();
    const post = successPost();
    expect(await sendSubstituteOwnerPlatform(input({ beforeSend }), {
      requestGrant: vi.fn(async () => grantResult(Date.now() - 1)), post,
    })).toEqual({ ok: false, code: 'credential_expired', providerAttempted: false });
    expect(beforeSend).not.toHaveBeenCalled();

    const beforeGrant = vi.fn(() => { throw Object.assign(new Error('stale'), { code: 'session_not_current' }); });
    expect(await sendSubstituteOwnerPlatform(input({ beforeGrant }), { post }))
      .toEqual({ ok: false, code: 'session_not_current', providerAttempted: false });
    expect(post).not.toHaveBeenCalled();

    const blocked = vi.fn(() => { throw Object.assign(new Error('changed'), { code: 'transport_changed' }); });
    expect(await sendSubstituteOwnerPlatform(input({ beforeSend: blocked }), {
      requestGrant: vi.fn(async () => grantResult()), post,
    })).toEqual({ ok: false, code: 'transport_changed', providerAttempted: false });
    expect(post).not.toHaveBeenCalled();
  });

  it('treats a real hard timeout as an attempted provider effect', async () => {
    const beforeSend = vi.fn();
    const result = await sendSubstituteOwnerPlatform(input({ beforeSend, timeoutMs: 5 }), {
      requestGrant: vi.fn(async () => grantResult()),
      post: vi.fn(() => new Promise(() => {})),
    });
    expect(result).toEqual({ ok: false, code: 'lark_send_network', providerAttempted: true });
    expect(beforeSend).toHaveBeenCalledOnce();
  });

  it.each([
    { status: 503, json: { code: 503, msg: 'user-token-must-not-leak' } },
    { status: 200, json: { code: 999, msg: 'user-token-must-not-leak' } },
    { status: 200, json: { code: 0, data: {} } },
  ])('keeps every post-boundary outcome attempted: %j', async response => {
    const result = await sendSubstituteOwnerPlatform(input(), {
      requestGrant: vi.fn(async () => grantResult()),
      post: vi.fn(async () => response),
    });
    expect(result).toMatchObject({ ok: false, providerAttempted: true });
    expect(JSON.stringify(result)).not.toContain('user-token-must-not-leak');
  });

  it('rejects a missing reply root before the provider effect starts', async () => {
    const beforeSend = vi.fn();
    const post = successPost();
    const result = await sendSubstituteOwnerPlatform(input({
      target: { mode: 'quote', rootMessageId: '' }, beforeSend,
    }), { requestGrant: vi.fn(async () => grantResult()), post });
    expect(result).toEqual({ ok: false, code: 'reply_target_missing', providerAttempted: false });
    expect(beforeSend).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();

    expect(await sendSubstituteOwnerPlatform(input({
      target: { mode: 'quote' } as SubstituteOwnerPlatformSendInput['target'],
    }), { requestGrant: vi.fn(async () => grantResult()), post }))
      .toEqual({ ok: false, code: 'reply_target_missing', providerAttempted: false });
    expect(post).not.toHaveBeenCalled();
  });
});
