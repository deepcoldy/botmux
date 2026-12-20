/**
 * Platform credential-request client: request shape and the classification of
 * every platform answer, with the platform faked at the http seam.
 *
 * Run:  npx vitest run --project unit test/credential-request-client.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  requestCredentialAuthorization,
  getCredentialRequestStatus,
  credentialRequestAuthorizeUrl,
  CREDENTIAL_REQUEST_PATH,
  CREDENTIAL_REQUEST_STATUS_PATH,
  type CredentialRequestClientOptions,
} from '../src/platform/credential-request-client.js';

const BINDING = { platformUrl: 'https://platform.example.test/', machineToken: 'mt-secret', machineId: 'm-1' };
const REQ = { unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli', 'bytedcli'] as const };

function fakeHttp(responses: Array<{ status: number; json: unknown } | Error>) {
  const calls: Array<{ url: string; body: unknown; opts: any }> = [];
  const http: NonNullable<CredentialRequestClientOptions['http']> = {
    post: async (url, body, opts) => {
      calls.push({ url, body, opts });
      const next = responses.shift();
      if (!next) throw new Error('no scripted response');
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { calls, http };
}

describe('requestCredentialAuthorization', () => {
  it('is unbound without a platform binding and never calls out', async () => {
    const { calls, http } = fakeHttp([]);
    expect(await requestCredentialAuthorization(REQ, { binding: null, http })).toEqual({ ok: false, reason: 'unbound' });
    expect(calls).toHaveLength(0);
  });

  it('posts the person, bot, tools and machine with the machine token', async () => {
    const { calls, http } = fakeHttp([{ status: 200, json: { ok: true, status: 'ready' } }]);
    await requestCredentialAuthorization({ ...REQ, scopes: ['docx:document:readonly'] }, { binding: BINDING, http });
    expect(calls[0]!.url).toBe(`https://platform.example.test${CREDENTIAL_REQUEST_PATH}`);
    expect(calls[0]!.opts.headers.authorization).toBe('Bearer mt-secret');
    expect(calls[0]!.body).toEqual({
      unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli', 'bytedcli'], scopes: ['docx:document:readonly'], machineId: 'm-1',
    });
  });

  it.each([true, false])('forwards an explicit skipDm=%s delivery choice', async skipDm => {
    const { calls, http } = fakeHttp([{ status: 200, json: { ok: true, status: 'sent', requestId: 'cr_skip' } }]);
    await requestCredentialAuthorization({ ...REQ, skipDm }, { binding: BINDING, http });
    expect(calls[0]!.body).toMatchObject({ skipDm });
  });

  it('canonicalizes a same-origin authorizeUrl and drops every extra query value', async () => {
    const { http } = fakeHttp([{ status: 200, json: {
      ok: true, status: 'sent', requestId: 'cr_safe',
      authorizeUrl: 'https://platform.example.test/credentials?request=cr_safe&token=must-not-propagate',
    } }]);
    const result = await requestCredentialAuthorization(REQ, { binding: BINDING, http });
    expect(result).toEqual({
      ok: true, status: 'sent', deduped: false, requestId: 'cr_safe',
      authorizeUrl: 'https://platform.example.test/credentials?request=cr_safe',
    });
    expect(JSON.stringify(result)).not.toContain('must-not-propagate');
  });

  it.each([
    'https://evil.example.test/credentials?request=cr_safe',
    'https://platform.example.test/other?request=cr_safe',
    'https://platform.example.test/credentials?request=another',
    'https://user:secret@platform.example.test/credentials?request=cr_safe',
  ])('rejects an unsafe authorizeUrl: %s', async authorizeUrl => {
    const { http } = fakeHttp([{ status: 200, json: {
      ok: true, status: 'sent', requestId: 'cr_safe', authorizeUrl,
    } }]);
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http }))
      .toMatchObject({ ok: false, reason: 'failed', detail: 'invalid response metadata' });
  });

  it('derives the legacy fallback from the verified binding origin only', () => {
    expect(credentialRequestAuthorizeUrl('cr legacy', 'https://platform.example.test/root/ignored'))
      .toBe('https://platform.example.test/credentials?request=cr+legacy');
  });

  it('preserves hostedTurn, requestId and expiry metadata', async () => {
    const hostedTurn = {
      turnGrantId: 'grant-hosted-0001',
      authorizeUrl: 'https://platform.example.test/credentials?hostedTurn=grant-hosted-0001',
      expiresAt: 2_000_000,
    };
    const { calls, http } = fakeHttp([{ status: 200, json: {
      ok: true, status: 'sent', requestId: 'cr_hosted', expiresAt: 1_999_000,
      turnGrantId: hostedTurn.turnGrantId, hostedTurn,
    } }]);
    const result = await requestCredentialAuthorization({
      ...REQ,
      sessionId: 'sess-hosted',
      turnId: 'om_hosted',
      replyAnchor: { replyToMessageId: 'om_hosted', rootMessageId: 'om_topic_root', replyInThread: true },
    }, { binding: BINDING, http });
    expect(calls[0]!.body).toEqual({
      unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli', 'bytedcli'], machineId: 'm-1',
      sessionId: 'sess-hosted', turnId: 'om_hosted',
      replyToMessageId: 'om_hosted', rootMessageId: 'om_topic_root', replyInThread: true,
    });
    expect(result).toEqual({
      ok: true, status: 'sent', deduped: false, requestId: 'cr_hosted', expiresAt: 1_999_000,
      turnGrantId: hostedTurn.turnGrantId, hostedTurn,
    });
  });

  it('rejects mismatched hosted metadata', async () => {
    const hostedTurn = {
      turnGrantId: 'grant-hosted-0001',
      authorizeUrl: 'https://platform.example.test/credentials?hostedTurn=grant-hosted-0001',
      expiresAt: 2_000_000,
    };
    const { http } = fakeHttp([
      { status: 200, json: { ok: true, status: 'ready', hostedTurn } },
      { status: 200, json: { ok: true, status: 'ready', turnGrantId: 'grant-other', hostedTurn } },
    ]);
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http }))
      .toMatchObject({ ok: true, status: 'ready', hostedTurn });
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http }))
      .toMatchObject({ ok: false, reason: 'failed', detail: 'invalid response metadata' });
  });

  it('drops malformed auxiliary anchors instead of forwarding arbitrary values', async () => {
    const { calls, http } = fakeHttp([{ status: 200, json: { ok: true, status: 'ready' } }]);
    await requestCredentialAuthorization({
      ...REQ,
      replyAnchor: { replyToMessageId: '/private/path', rootMessageId: 'secret', replyInThread: true },
    }, { binding: BINDING, http });
    expect(calls[0]!.body).toEqual({ unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli', 'bytedcli'], machineId: 'm-1' });
  });

  it('omits scopes when none are given', async () => {
    const { calls, http } = fakeHttp([{ status: 200, json: { ok: true, status: 'ready' } }]);
    await requestCredentialAuthorization({ unionId: 'on_alice', appId: 'cli_bot', tools: ['bytedcli'] }, { binding: BINDING, http });
    expect(calls[0]!.body).toEqual({ unionId: 'on_alice', appId: 'cli_bot', tools: ['bytedcli'], machineId: 'm-1' });
  });

  it.each([
    ['ready', { ok: true, status: 'ready' }, { ok: true, status: 'ready' }],
    ['sent', { ok: true, status: 'sent', requestId: 'cr_1', expiresAt: 1 }, { ok: true, status: 'sent', deduped: false, requestId: 'cr_1', expiresAt: 1 }],
    ['deduped sent', { ok: true, status: 'sent', requestId: 'cr_1', deduped: true }, { ok: true, status: 'sent', deduped: true, requestId: 'cr_1' }],
    ['undeliverable', { ok: true, status: 'undeliverable', requestId: 'cr_1', detail: 'no user authority' }, { ok: true, status: 'undeliverable', detail: 'no user authority', requestId: 'cr_1' }],
  ])('classifies a 200 %s answer as success', async (_label, json, expected) => {
    const { http } = fakeHttp([{ status: 200, json }]);
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http })).toEqual(expected);
  });

  it.each([
    ['ok flag missing', { status: 'ready' }],
    ['unknown status', { ok: true, status: 'weird' }],
    ['non-object body', 'text'],
  ])('fails a 200 answer with %s', async (_label, json) => {
    const { http } = fakeHttp([{ status: 200, json }]);
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http })).toMatchObject({ ok: false, reason: 'failed' });
  });

  it.each([
    ['any 404', 404, {}, { reason: 'not_deployed' }],
    ['a 404 that names an error', 404, { error: 'credential_not_found' }, { reason: 'not_deployed' }],
    ['429 request_cap', 429, { error: 'request_cap' }, { reason: 'request_cap' }],
    ['429 rate_limited', 429, { error: 'rate_limited' }, { reason: 'failed', detail: 'http 429 rate_limited' }],
    ['429 with a scope-like error', 429, { error: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] }, { reason: 'failed', detail: 'http 429 scope_not_enabled' }],
    ['another 409 error', 409, { error: 'scope_unavailable', notEnabledScopes: ['docx:document:readonly'] }, { reason: 'failed', detail: 'http 409 scope_unavailable' }],
    ['403', 403, { error: 'machine_mismatch' }, { reason: 'failed', detail: 'http 403 machine_mismatch' }],
    ['503 with a scope-like error', 503, { error: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'] }, { reason: 'failed', detail: 'http 503 scope_not_enabled',writeOutcomeUnknown:true }],
    ['503', 503, { error: 'store_unavailable' }, { reason: 'failed', detail: 'http 503 store_unavailable',writeOutcomeUnknown:true }],
  ])('classifies %s', async (_label, status, json, expected) => {
    const { http } = fakeHttp([{ status, json }]);
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http })).toEqual({ ok: false, ...expected });
  });

  it('parses only a definite 409 scope_not_enabled answer and deduplicates its public scope list', async () => {
    const { http } = fakeHttp([
      { status: 409, json: {
        error: 'scope_not_enabled',
        notEnabledScopes: ['im:message.group_msg:get_as_user', 'im:message.group_msg:get_as_user'],
        scopes: ['docx:document:readonly'],
      } },
      { status: 409, json: {
        error: 'scope_not_enabled',
        notEnabledScopes: ['im:message.group_msg:get_as_user', 42],
      } },
    ]);
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http })).toEqual({
      ok: false,
      reason: 'scope_not_enabled',
      notEnabledScopes: ['im:message.group_msg:get_as_user'],
    });
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http })).toEqual({
      ok: false, reason: 'failed', detail: 'http 409 scope_not_enabled',
    });
  });

  it('accepts the legacy scopes field only when notEnabledScopes is absent', async () => {
    const { http } = fakeHttp([
      { status: 409, json: { error: 'scope_not_enabled', scopes: ['docx:document:readonly'] } },
      { status: 409, json: { error: 'scope_not_enabled', notEnabledScopes: [], scopes: ['docx:document:readonly'] } },
      { status: 409, json: { error: 'scope_not_enabled', notEnabledScopes: null, scopes: ['docx:document:readonly'] } },
      { status: 409, json: { error: 'scope_not_enabled', notEnabledScopes: ['invalid'] } },
    ]);
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http })).toEqual({
      ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['docx:document:readonly'],
    });
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http })).toEqual({
      ok: false, reason: 'failed', detail: 'http 409 scope_not_enabled',
    });
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http })).toEqual({
      ok: false, reason: 'failed', detail: 'http 409 scope_not_enabled',
    });
    expect(await requestCredentialAuthorization(REQ, { binding: BINDING, http })).toEqual({
      ok: false, reason: 'failed', detail: 'http 409 scope_not_enabled',
    });
  });

  it('sends one request only after a network error and never throws', async () => {
    const { calls, http } = fakeHttp([new Error('socket hang up'), { status: 200, json: { ok: true, status: 'sent' } }]);
    const r = await requestCredentialAuthorization(REQ, { binding: BINDING, http });
    expect(r).toEqual({ ok: false, reason: 'failed', detail: 'socket hang up',writeOutcomeUnknown:true });
    expect(calls).toHaveLength(1);
  });

  it('turns a throwing transport (malformed binding) into a failure', async () => {
    const r = await requestCredentialAuthorization(REQ, { binding: { ...BINDING, platformUrl: 'not a url' } });
    expect(r).toMatchObject({ ok: false, reason: 'failed' });
  });
});

describe('getCredentialRequestStatus', () => {
  function fakeGet(responses: Array<{ status: number; json: unknown } | Error>) {
    const calls: Array<{ url: string; opts: any }> = [];
    const http: NonNullable<CredentialRequestClientOptions['http']> = {
      post: async () => { throw new Error('unexpected POST'); },
      get: async (url, opts) => {
        calls.push({ url, opts });
        const next = responses.shift();
        if (!next) throw new Error('no scripted response');
        if (next instanceof Error) throw next;
        return next;
      },
    };
    return { calls, http };
  }

  it.each(['pending', 'ready', 'expired', 'cancelled'] as const)('authenticates and parses %s', async status => {
    const { calls, http } = fakeGet([{ status: 200, json: {
      ok: true, requestId: 'cr:1', status, expiresAt: 2_000_000,
    } }]);
    expect(await getCredentialRequestStatus('cr:1', { binding: BINDING, http })).toEqual({
      ok: true, requestId: 'cr:1', status, expiresAt: 2_000_000,
    });
    expect(calls[0]!.url).toBe(`https://platform.example.test${CREDENTIAL_REQUEST_STATUS_PATH('cr:1')}`);
    expect(calls[0]!.url).toContain('cr%3A1');
    expect(calls[0]!.opts.headers.authorization).toBe('Bearer mt-secret');
  });

  it('classifies 404 as not_deployed so polling can stop without breaking legacy platforms', async () => {
    const { http } = fakeGet([{ status: 404, json: { error: 'not_found' } }]);
    expect(await getCredentialRequestStatus('cr_1', { binding: BINDING, http }))
      .toEqual({ ok: false, reason: 'not_deployed' });
  });

  it('never calls out when unbound or given an invalid id', async () => {
    const { calls, http } = fakeGet([]);
    expect(await getCredentialRequestStatus('cr_1', { binding: null, http })).toEqual({ ok: false, reason: 'unbound' });
    expect(await getCredentialRequestStatus('../secret', { binding: BINDING, http }))
      .toMatchObject({ ok: false, reason: 'failed' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    [{ status: 503, json: { error: 'down' } }, 'http 503 down'],
    [{ status: 200, json: { ok: true, requestId: 'cr_other', status: 'ready', expiresAt: 1 } }, 'invalid status response'],
    [{ status: 200, json: { ok: true, requestId: 'cr_1', status: 'unknown', expiresAt: 1 } }, 'invalid status response'],
    [new Error('socket closed'), 'socket closed'],
  ])('fails closed on an indeterminate answer', async (response, detail) => {
    const { http } = fakeGet([response as any]);
    expect(await getCredentialRequestStatus('cr_1', { binding: BINDING, http }))
      .toEqual({ ok: false, reason: 'failed', detail });
  });
});
