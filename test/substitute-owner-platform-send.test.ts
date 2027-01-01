import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  sendSubstituteOwnerPlatform,
  substituteOwnerPlatformUuid,
  type SubstituteOwnerPlatformSendInput,
} from '../src/core/substitute-owner-platform-send.js';
import { sendOwnerTextViaPlatform } from '../src/core/owner-platform-send.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';
import { buildOwnerSignedPayload } from '../src/core/owner-send-payload.js';
import { logger } from '../src/utils/logger.js';
import { isPersonalSubstituteOwnerOutboundEcho } from '../src/services/personal-substitute-state-store.js';

vi.mock('../src/bot-registry.js', () => ({
  getAllBots: () => [{ config: { larkAppId: 'cli_target' }, botName: 'Demo', botOpenId: 'ou_self' }],
}));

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

  it.each(['post', 'card'] as const)('uses mixed Markdown post for personal %s with an explicit mention', async replyFormat => {
    const post = successPost();
    await sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_target', larkAppSecret: 'not-used' },
      owner: { openId: 'ou_owner', unionId: 'on_owner' }, sessionId: 'session-platform',
      target: { chatId: 'oc_group' }, text: '# 结论\n\n**正文**',
      personalPost: { replyFormat, chatIds: ['oc_group'], journaled: true },
      mentions: [{ unionId: 'on_target', name: 'Target' }],
      clientRequestId: `personal-${replyFormat}-mention`,
    }, { requestGrant: vi.fn(async () => grantResult()), post });
    const body = post.mock.calls[0]![1] as any;
    expect(body.msg_type).toBe('post');
    expect(JSON.parse(body.content).zh_cn.content).toEqual([
      [
        { tag: 'at', user_id: 'on_target' },
        { tag: 'text', text: ' ', un_escape: true },
        { tag: 'text', text: '结论', style: ['bold'], un_escape: true },
      ],
      [{ tag: 'md', text: '**正文**' }],
    ]);
  });

  it.each(['post', 'card'] as const)('retains the trusted signature bot mention for mixed %s and fingerprints the exact body', async replyFormat => {
    const post = successPost();
    const get = vi.fn();
    const beforeSend = vi.fn();
    const grant = grantResult();
    grant.value.variables.LARKSUITE_CLI_APP_ID = 'cli_target';
    await sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_target', larkAppSecret: 'not-used' },
      owner: { openId: 'ou_owner', unionId: 'on_owner' }, sessionId: 'session-platform',
      target: { chatId: 'oc_group' }, text: '**正文**',
      ownerSendSignature: '🤖 @{{bot}} 回复',
      personalPost: { replyFormat, chatIds: ['oc_group'], journaled: true },
      mentions: [{ unionId: 'on_target', name: 'Target' }],
      clientRequestId: `personal-${replyFormat}-signed-mention`, beforeSend,
    }, { requestGrant: vi.fn(async () => grant), post, get });
    expect(get).not.toHaveBeenCalled();
    const [url, body] = post.mock.calls[0]!;
    expect(JSON.parse((body as any).content).zh_cn.content).toEqual([
      [
        { tag: 'at', user_id: 'on_target' },
        { tag: 'text', text: ' ', un_escape: true },
        { tag: 'text', text: '正文', style: ['bold'], un_escape: true },
      ],
      [{ tag: 'md', text: '> 🤖 <at user_id="ou_self">Demo</at> 回复' }],
    ]);
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(beforeSend.mock.calls[0]![0].requestFingerprint).toBe(
      createHash('sha256').update(JSON.stringify([url, body])).digest('hex'),
    );
  });

  it('keeps explicit legacy as literal text with a resolved mention', async () => {
    const post = successPost();
    await sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_target', larkAppSecret: 'not-used' },
      owner: { openId: 'ou_owner', unionId: 'on_owner' }, sessionId: 'session-platform',
      target: { chatId: 'oc_group' }, text: '# 结论\n\n**正文**',
      personalPost: { replyFormat: 'legacy', chatIds: ['oc_group'], journaled: true },
      mentions: [{ unionId: 'on_target', name: 'Target' }],
      clientRequestId: 'personal-explicit-legacy',
    }, { requestGrant: vi.fn(async () => grantResult()), post });
    const body = post.mock.calls[0]![1] as any;
    expect(body.msg_type).toBe('text');
    expect(JSON.parse(body.content)).toEqual({
      text: '<at user_id="on_target">Target</at> 结论\n\n**正文**',
    });
  });

  it('sends signed platform replies as a rich post with a separate multiline quote block', async () => {
    const post = successPost();
    const result = await sendSubstituteOwnerPlatform(input({
      text: 'first\nsecond',
      ownerSendSignature: '-- signed\n第二行',
    }), { requestGrant: vi.fn(async () => grantResult()), post });
    expect(result.ok).toBe(true);
    const body = post.mock.calls[0][1];
    expect(body.msg_type).toBe('post');
    expect(JSON.parse(body.content)).toEqual({
      zh_cn: {
        content: [
          [{ tag: 'text', text: 'first\nsecond', un_escape: true }],
          [{ tag: 'md', text: '> -- signed\n> 第二行' }],
        ],
      },
    });
  });

  it('does not repeat a signature already appended by an upstream payload builder', async () => {
    const post = successPost();
    await sendSubstituteOwnerPlatform(input({
      text: 'signed answer\n\n-- signed',
      ownerSendSignature: '-- signed',
    }), { requestGrant: vi.fn(async () => grantResult()), post });
    const content = JSON.parse(post.mock.calls[0][1].content).zh_cn.content;
    expect(content).toEqual([
      [{ tag: 'text', text: 'signed answer', un_escape: true }],
      [{ tag: 'md', text: '> -- signed' }],
    ]);
    expect(JSON.stringify(content).split('-- signed')).toHaveLength(2);
  });

  it('recognizes a multiline CRLF suffix without repeating the signature', async () => {
    const post = successPost();
    await sendSubstituteOwnerPlatform(input({
      text: 'answer\r\n\r\n-- signed\r\n第二行',
      ownerSendSignature: '-- signed\n第二行',
    }), { requestGrant: vi.fn(async () => grantResult()), post });
    expect(JSON.parse(post.mock.calls[0][1].content).zh_cn.content).toEqual([
      [{ tag: 'text', text: 'answer', un_escape: true }],
      [{ tag: 'md', text: '> -- signed\n> 第二行' }],
    ]);
  });

  it('neutralizes complete inline at tags in untrusted personal model text', async () => {
    const post = successPost();
    const resolveUnionId = vi.fn(async () => 'on_target');
    await sendSubstituteOwnerPlatform(input({
      text: 'before <at user_id="ou_target">Target</at> after\n&lt;at user_id="ou_literal"&gt;literal&lt;/at&gt;',
      ownerSendSignature: '-- signed',
    }), { requestGrant: vi.fn(async () => grantResult()), resolveUnionId, post });
    expect(JSON.parse(post.mock.calls[0][1].content).zh_cn.content).toEqual([
      [{ tag: 'text', text: 'before Target after\nliteral', un_escape: true }],
      [{ tag: 'md', text: '> -- signed' }],
    ]);
    expect(resolveUnionId).not.toHaveBeenCalled();
  });

  it.each(['cli_target', 'cli_other'])('keeps native bot mentions only in the trusted signature (%s)', async appId => {
    const post = successPost();
    const grant = grantResult();
    grant.value.variables.LARKSUITE_CLI_APP_ID = appId;
    grant.value.grantedScopes.push('im:chat.members:read');
    const get = vi.fn(async () => ({ status: 200, json: { code: 0, data: { items: [
      { bot_name: 'Other', bot_id: 'ou_other' }, { bot_name: 'Demo', bot_id: 'ou_platform' },
    ] } } }));
    await sendSubstituteOwnerPlatform(input({
      ownerSendSignature: '🤖 @{{bot}} 回复 · by Model',
      text: 'Example @{{bot}} <at user_id="all">all</at>',
    }), { requestGrant: async () => grant, post, get });
    expect(get).toHaveBeenCalledTimes(appId === 'cli_target' ? 0 : 1);
    const rows = JSON.parse(post.mock.calls[0][1].content).zh_cn.content;
    expect(rows[0]).toEqual([{ tag: 'text',
      text: 'Example @{{bot}} all', un_escape: true }]);
    const expectedId = appId === 'cli_target' ? 'ou_self' : 'ou_platform';
    expect(rows.at(-1)).toEqual([{ tag: 'md',
      text: `> 🤖 <at user_id="${expectedId}">Demo</at> 回复 · by Model` }]);
  });

  it('falls back to a textual bot name when native signature resolution is unavailable', async () => {
    const post = successPost();
    const get = vi.fn();
    await sendSubstituteOwnerPlatform(input({ ownerSendSignature: '🤖 @{{bot}}' }), {
      requestGrant: async () => grantResult(), post, get,
    });
    expect(get).not.toHaveBeenCalled();
    expect(JSON.parse(post.mock.calls[0][1].content).zh_cn.content.at(-1))
      .toEqual([{ tag: 'md', text: '> 🤖 @Demo' }]);
  });

  it('neutralizes inline at markup in the unsigned legacy text payload', async () => {
    const post = successPost();
    const text = 'before <at user_id="on_target">Target</at> after';
    await sendSubstituteOwnerPlatform(input({ text }), {
      requestGrant: vi.fn(async () => grantResult()), post,
    });
    expect(post.mock.calls[0][1].msg_type).toBe('text');
    expect(JSON.parse(post.mock.calls[0][1].content)).toEqual({
      text: 'before Target after',
    });
  });

  it('falls back to text when a signed rich-post request exceeds 30 KB', async () => {
    const requestGrant = vi.fn(async () => grantResult());
    const post = successPost();
    const result = await sendSubstituteOwnerPlatform(input({
      text: 'x'.repeat(31 * 1024) + '<at user_id="on_target">Target</at>', ownerSendSignature: '-- signed',
    }), { requestGrant, post });
    expect(result.ok).toBe(true);
    const body = post.mock.calls[0]![1] as any;
    expect(body.msg_type).toBe('text');
    expect(JSON.parse(body.content).text.endsWith('\n\n-- signed')).toBe(true);
    expect(JSON.parse(body.content).text).toBe('x'.repeat(31 * 1024) + 'Target\n\n-- signed');
  });

  it.each(['post', 'card'] as const)('uses the escaped outer JSON budget for personal %s without mentions', async replyFormat => {
    const text = '"'.repeat(10_000);
    const rich = buildOwnerSignedPayload({ body: text, signature: '' });
    expect(Buffer.byteLength(rich.content, 'utf8')).toBeLessThan(30_000);
    const clientRequestId = `personal-${replyFormat}-escaped-outer`;
    const richRequest = {
      receive_id: 'oc_group', ...rich, uuid: substituteOwnerPlatformUuid(clientRequestId),
    };
    expect(Buffer.byteLength(JSON.stringify(richRequest), 'utf8')).toBeGreaterThan(30_000);

    const post = successPost();
    await sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_target', larkAppSecret: 'not-used' },
      owner: { openId: 'ou_owner', unionId: 'on_owner' }, sessionId: 'session-platform',
      target: { chatId: 'oc_group' }, text,
      personalPost: { replyFormat, chatIds: ['oc_group'], journaled: true }, clientRequestId,
    }, { requestGrant: vi.fn(async () => grantResult()), post });
    const body = post.mock.calls[0]![1] as any;
    expect(body.msg_type).toBe('text');
    expect(JSON.parse(body.content)).toEqual({ text });
  });

  it.each(['-- signed', '🤖 @{{bot}}'])('rejects a text request above 150 KB before grant or provider effects (signature=%s)', async ownerSendSignature => {
    const requestGrant = vi.fn(async () => grantResult());
    const post = successPost();
    expect(await sendSubstituteOwnerPlatform(input({
      text: 'x'.repeat(151 * 1024), ownerSendSignature,
    }), { requestGrant, post })).toEqual({ ok: false, code: 'text_too_large', providerAttempted: false });
    expect(requestGrant).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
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

  it('does not start the provider after synchronous pre-send work crosses the real total deadline', async () => {
    const post = successPost();
    const beforeSend = vi.fn(() => {
      const until = Date.now() + 35;
      while (Date.now() < until) { /* synchronous journal/storage stall */ }
    });
    const result = await sendOwnerTextViaPlatform({
      bot: { larkAppId: 'cli_target', larkAppSecret: 'not-used' },
      owner: { unionId: 'on_owner' }, sessionId: 'session-deadline',
      target: { chatId: 'oc_group' }, text: 'still working', clientRequestId: 'deadline-real-clock',
      totalTimeoutMs: 20, beforeGrant: vi.fn(), beforeSend,
    }, { requestGrant: vi.fn(async () => grantResult()), post });
    expect(result).toEqual({ ok: false, code: 'steward_send_timeout', providerAttempted: false });
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
  });

  it('logs sanitized network diagnostics without serializing the request or exception message', async () => {
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const error = Object.assign(new Error('fetch https://example.invalid/private?access_token=user-token-must-not-leak failed'), {
      name: 'TypeError',
      code: 'ECONNRESET',
      cause: { code: 'EAI_AGAIN' },
      headers: { authorization: 'Bearer user-token-must-not-leak' },
      body: 'private-body-must-not-leak',
    });
    try {
      const result = await sendSubstituteOwnerPlatform(input(), {
        requestGrant: vi.fn(async () => grantResult()), post: vi.fn(async () => { throw error; }),
      });
      expect(result).toEqual({ ok: false, code: 'lark_send_network', providerAttempted: true });
      const line = warning.mock.calls.map(call => String(call[0]))
        .find(message => message.includes('[platform-owner-send]'));
      expect(line).toContain('name=TypeError');
      expect(line).toContain('code=ECONNRESET');
      expect(line).toContain('causeCode=EAI_AGAIN');
      expect(line).toMatch(/elapsedMs=\d+/);
      expect(line).not.toContain('user-token-must-not-leak');
      expect(line).not.toContain('example.invalid');
      expect(line).not.toContain('private-body-must-not-leak');
      expect(line).not.toContain('authorization');
    } finally { warning.mockRestore(); }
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

  it.each([
    { status: 400, code: 230049 },
    { status: 400, code: 230020 },
    { status: 400, code: 99991400 },
    { status: 200, code: 230049 },
    { status: 200, code: 230020 },
    { status: 200, code: 99991400 },
  ])('classifies transient Lark code %s before HTTP status or generic rejection', async response => {
    const result = await sendSubstituteOwnerPlatform(input(), {
      requestGrant: vi.fn(async () => grantResult()),
      post: vi.fn(async () => ({ status: response.status, json: { code: response.code, msg: 'private-message' } })),
    });
    expect(result).toEqual({
      ok: false,
      code: `lark_send_transient_${response.code}`,
      providerAttempted: true,
    });
    expect(JSON.stringify(result)).not.toContain('private-message');
  });

  it.each([
    { status: 400, code: 230002, expected: 'lark_send_http_400' },
    { status: 200, code: 230002, expected: 'lark_send_rejected' },
  ])('keeps non-transient business code %s terminal under its carrier status', async response => {
    const result = await sendSubstituteOwnerPlatform(input(), {
      requestGrant: vi.fn(async () => grantResult()),
      post: vi.fn(async () => ({ status: response.status, json: { code: response.code } })),
    });
    expect(result).toEqual({ ok: false, code: response.expected, providerAttempted: true });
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

  it('quotes a native ordinary-group question as a Markdown post', async () => {
    const post = successPost();
    const source = {
      chatType: 'group' as const, chatMode: 'group' as const, chatId: 'oc_group',
      messageId: 'om_question', nativeGroup: true as const, internal: true as const,
      senderOpenId: 'ou_guest', replyTarget: { mode: 'quote' as const, rootMessageId: 'om_question' },
    };
    const result = await sendSubstituteOwnerPlatform(input({
      ownerPolicy: {
        personal: true, transport: 'platform', personalOwner: { openId: 'ou_owner', unionId: 'on_owner' },
        personalBridge: { providerChatId: 'oc_group', openChatId: 'oc_group', source },
      },
      target: { mode: 'quote', rootMessageId: 'om_question' },
    }), { requestGrant: vi.fn(async () => grantResult()), post });
    expect(result).toEqual({ ok: true, messageId: 'om_platform' });
    const [url, body] = post.mock.calls[0]!;
    expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages/om_question/reply');
    expect(body).toMatchObject({ msg_type: 'post', reply_in_thread: false });
  });

  it('keeps a native topic answer on its original root with reply_in_thread', async () => {
    const post = successPost();
    const source = {
      chatType: 'group' as const, chatMode: 'topic' as const, chatId: 'oc_group',
      messageId: 'om_topic_reply', rootMessageId: 'om_topic_root', parentMessageId: 'om_topic_parent',
      threadId: 'omt_topic', nativeGroup: true as const, internal: true as const,
      senderOpenId: 'ou_guest', replyTarget: { mode: 'thread' as const, rootMessageId: 'om_topic_root' },
    };
    const result = await sendSubstituteOwnerPlatform(input({
      ownerPolicy: {
        personal: true, transport: 'platform', personalOwner: { openId: 'ou_owner', unionId: 'on_owner' },
        personalBridge: { providerChatId: 'oc_group', openChatId: 'oc_group', source },
      },
      target: { mode: 'thread', rootMessageId: 'om_topic_root' },
    }), { requestGrant: vi.fn(async () => grantResult()), post });
    expect(result).toEqual({ ok: true, messageId: 'om_platform' });
    const [url, body] = post.mock.calls[0]!;
    expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages/om_topic_root/reply');
    expect(body).toMatchObject({ msg_type: 'post', reply_in_thread: true });
  });

  it('replays the frozen request after a mentioned bot leaves the roster', async () => {
    const firstPost = vi.fn(async () => ({ status: 503, json: null }));
    let firstPayload: { msgType: string; content: string } | undefined;
    const request = {
      bot: { larkAppId: 'cli_target', larkAppSecret: 'not-used' },
      owner: { openId: 'ou_owner', unionId: 'on_owner' }, sessionId: 'session-platform',
      target: { chatId: 'oc_group' }, text: 'answer',
      personalPost: { replyFormat: 'post' as const, chatIds: ['oc_group'], journaled: true },
      mentions: [{ botName: 'Helper', name: 'Helper' }], clientRequestId: 'roster-retry-probe',
    };
    const roster = (items: Array<{ bot_id: string; bot_name: string }>) => vi.fn(async () => ({
      status: 200, json: { code: 0, data: { items, has_more: false } },
    }));
    const first = await sendOwnerTextViaPlatform({
      ...request, beforeSend: (_identity, payload) => { firstPayload = payload; },
    }, { requestGrant: vi.fn(async () => grantResult()), post: firstPost,
      get: roster([{ bot_id: 'ou_helper', bot_name: 'Helper' }]) });
    expect(first).toMatchObject({ ok: false, code: 'lark_send_http_503', providerAttempted: true });
    expect(firstPayload).toBeDefined();
    const secondPost = successPost();
    const second = await sendOwnerTextViaPlatform({ ...request, firstPayload }, {
      requestGrant: vi.fn(async () => grantResult()), post: secondPost, get: roster([]),
    });
    expect(second).toEqual({ ok: true, messageId: 'om_platform' });
    expect(secondPost).toHaveBeenCalledOnce();
    expect(secondPost.mock.calls[0]!.slice(0, 2)).toEqual(firstPost.mock.calls[0]!.slice(0, 2));
  });

  it('retains signature echo aliases when a frozen retry follows a roster change', async () => {
    const grant = grantResult();
    grant.value.grantedScopes.push('im:chat.members:read');
    const get = vi.fn(async () => ({ status: 200, json: { code: 0, data: { items: [
      { bot_name: 'Demo', bot_id: 'ou_platform' },
    ], has_more: false } } }));
    const emptyRoster = vi.fn(async () => ({ status: 200, json: { code: 0, data: { items: [], has_more: false } } }));
    let firstPayload: SubstituteOwnerPlatformSendInput['firstPayload'];
    const request = input({
      ownerSendSignature: '🤖 @{{bot}} 回复', clientRequestId: 'pre-post-alias-retry',
      beforeSend: (_identity, payload) => { firstPayload = payload; throw new Error('stop_before_first_post'); },
    });
    const firstPost = vi.fn();
    await sendSubstituteOwnerPlatform(request, { requestGrant: async () => grant, post: firstPost, get });
    expect(firstPayload).toBeDefined();
    expect(firstPost).not.toHaveBeenCalled();

    // The receiving app projects the platform mention onto its own source Bot ID.
    // Only the persisted alias evidence can still recognize this as our echo.
    let echoMatches = false;
    const secondPost = vi.fn(async (_url: string, body: any) => {
      echoMatches = isPersonalSubstituteOwnerOutboundEcho('cli_target', {
        message_type: body.msg_type, chat_id: 'oc_group',
        content: body.content.replaceAll('ou_platform', 'ou_self'), create_time: String(Date.now()),
      }, { sender_type: 'user', sender_id: { union_id: 'on_owner' } });
      return { status: 200, json: { code: 0, data: { message_id: 'om_platform' } } };
    });
    const replay = input({
      ownerSendSignature: '🤖 @{{bot}} 回复', clientRequestId: 'pre-post-alias-retry', firstPayload,
    });
    await expect(sendSubstituteOwnerPlatform(replay, { requestGrant: async () => grant, post: secondPost, get: emptyRoster }))
      .resolves.toEqual({ ok: true, messageId: 'om_platform' });
    expect(echoMatches).toBe(true);
  });
});
