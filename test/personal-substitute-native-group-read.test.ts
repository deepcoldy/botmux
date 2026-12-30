import { describe, expect, it, vi } from 'vitest';
import type { PostJsonOptions, PostJsonResult } from '../src/platform/platform-http.js';
import {
  executeSubstituteSessionReadTool,
  type SubstituteSessionReadContext,
  type SubstituteSessionReadDeps,
} from '../src/core/substitute-session-read.js';
import type { HostSessionReadToolName } from '../src/core/plugins/mcp/session-read-tools.js';
import {
  HOST_CHAT_INFO_TOOL,
  HOST_HISTORY_TOOL,
  HOST_QUOTED_TOOL,
} from '../src/core/plugins/mcp/session-read-tools.js';

const APP = 'cli_native_group';
const CHAT = 'oc_current';
const THREAD = 'omt_current';
const OWNER = 'ou_owner';
const USER_TOKEN = 'fixture-owner-user-token';
const GROUP_SCOPE = 'im:message.group_msg:get_as_user';
const CHAT_SCOPE = 'im:chat:read';
const ORIGIN = 'https://open.feishu.cn';
const botConfig = {
  larkAppId: APP,
  larkAppSecret: 'fixture-app-secret',
  brand: 'feishu' as const,
  openApiBaseUrl: ORIGIN,
};
const nativeContext: SubstituteSessionReadContext = {
  sessionId: 'session-native', chatId: CHAT, larkAppId: APP, dataDir: '/unused',
  nativeGroup: { ownerOpenId: OWNER, threadId: THREAD },
};

function ok(data: unknown): PostJsonResult {
  return { status: 200, json: { code: 0, data } };
}

function message(id: string, text = 'visible text', patch: Record<string, unknown> = {}) {
  return {
    message_id: id,
    chat_id: CHAT,
    thread_id: THREAD,
    msg_type: 'text',
    create_time: '1787500000000',
    sender: { id: 'ou_sender', id_type: 'open_id', sender_type: 'user', sender_name: 'Sender' },
    body: { content: JSON.stringify({ text }) },
    ...patch,
  };
}

function harness(
  handler: (url: string, options?: PostJsonOptions) => Promise<PostJsonResult> = async () => ok({ items: [], has_more: false }),
  token: { accessToken: string; scopes?: string[] } | null = { accessToken: USER_TOKEN, scopes: [GROUP_SCOPE, CHAT_SCOPE] },
) {
  const get = vi.fn(handler);
  const resolveToken = vi.fn(async () => token);
  const bot = vi.fn(() => botConfig);
  const runSessionTool = vi.fn();
  const readChatInfo = vi.fn();
  const deps: SubstituteSessionReadDeps = {
    assertCurrent: vi.fn(),
    runSessionTool,
    readChatInfo,
    nativeGroup: { bot, resolveToken, get, timeoutMs: 1_234 },
  };
  return { deps, get, resolveToken, bot, runSessionTool, readChatInfo };
}

function call(
  h: ReturnType<typeof harness>,
  tool: HostSessionReadToolName,
  args: unknown,
  context: SubstituteSessionReadContext = nativeContext,
) {
  return executeSubstituteSessionReadTool({ tool, arguments: args, context, deps: h.deps });
}

function parsed(result: { text: string }): any {
  return JSON.parse(result.text);
}

function expectNoBotReads(h: ReturnType<typeof harness>): void {
  expect(h.runSessionTool).not.toHaveBeenCalled();
  expect(h.readChatInfo).not.toHaveBeenCalled();
}

describe('personal substitute native-group user-token reads', () => {
  it('uses the owner token and exact frozen thread container, returning the bounded tail chronologically', async () => {
    const h = harness(async () => ok({
      items: [
        message('om_new', 'new', { create_time: '1787500002000' }),
        message('om_old', 'old', { create_time: '1787500001000' }),
      ],
      has_more: false,
    }));
    const result = await call(h, HOST_HISTORY_TOOL, { limit: 2, view: 'full' });
    expect(result.isError).not.toBe(true);
    expect(parsed(result).messages.map((item: any) => item.messageId)).toEqual(['om_old', 'om_new']);
    expect(parsed(result)).toMatchObject({ chatId: CHAT, threadId: THREAD, scope: 'thread', sessionScope: 'thread' });

    expect(h.resolveToken).toHaveBeenCalledWith(
      APP, 'fixture-app-secret', 'feishu', OWNER, expect.any(AbortSignal), ORIGIN, undefined,
    );
    expect(h.get).toHaveBeenCalledTimes(1);
    const [url, options] = h.get.mock.calls[0]!;
    const parsedUrl = new URL(url);
    expect(parsedUrl.origin).toBe(ORIGIN);
    expect(parsedUrl.pathname).toBe('/open-apis/im/v1/messages');
    expect(Object.fromEntries(parsedUrl.searchParams)).toMatchObject({
      container_id_type: 'thread', container_id: THREAD, page_size: '2', sort_type: 'ByCreateTimeDesc',
    });
    expect(options).toMatchObject({
      headers: { authorization: `Bearer ${USER_TOKEN}` },
      timeoutMs: 1_234,
      freshConnection: true,
    });
    expect(options?.maxResponseBytes).toBeGreaterThan(0);
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expectNoBotReads(h);
  });

  it('rejects a scope transition out of the frozen thread before token or provider access', async () => {
    const h = harness();
    const result = await call(h, HOST_HISTORY_TOOL, { scope: 'chat' });
    expect(result.isError).toBe(true);
    expect(parsed(result).error.code).toBe('native_group_scope_forbidden');
    expect(h.resolveToken).not.toHaveBeenCalled();
    expect(h.get).not.toHaveBeenCalled();
    expectNoBotReads(h);
  });

  it('supports a chat container and rejects a provider row from another chat without releasing its content', async () => {
    const context: SubstituteSessionReadContext = {
      ...nativeContext, nativeGroup: { ownerOpenId: OWNER },
    };
    const h = harness(async () => ok({ items: [message('om_chat', 'chat body', { thread_id: 'omt_other' })], has_more: false }));
    const result = await call(h, HOST_HISTORY_TOOL, { limit: 500 }, context);
    expect(result.isError).not.toBe(true);
    expect(parsed(result)).toMatchObject({ scope: 'chat', sessionScope: 'chat' });
    expect(parsed(result).retrieval.requestedLimit).toBe(100);
    const url = new URL(h.get.mock.calls[0]![0]);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      container_id_type: 'chat', container_id: CHAT, page_size: '50',
    });

    const crossed = harness(async () => ok({ items: [message('om_secret', 'OTHER_CHAT_SECRET', { chat_id: 'oc_other' })], has_more: false }));
    const refused = await call(crossed, HOST_HISTORY_TOOL, {}, context);
    expect(refused.isError).toBe(true);
    expect(parsed(refused).error.code).toBe('native_group_boundary_violation');
    expect(refused.text).not.toContain('OTHER_CHAT_SECRET');
    expectNoBotReads(crossed);
  });

  it('withholds an entire thread history when any row crosses the frozen thread', async () => {
    const h = harness(async () => ok({
      items: [message('om_good', 'ordinary'), message('om_bad', 'OTHER_THREAD_SECRET', { thread_id: 'omt_other' })],
      has_more: false,
    }));
    const result = await call(h, HOST_HISTORY_TOOL, {});
    expect(result.isError).toBe(true);
    expect(parsed(result).error.code).toBe('native_group_boundary_violation');
    expect(result.text).not.toContain('OTHER_THREAD_SECRET');
    expect(result.text).not.toContain('ordinary');
    expectNoBotReads(h);
  });

  it('GETs the exact quoted message as the user and explicitly degrades downloads instead of calling resource/Bot APIs', async () => {
    const rawContent = JSON.stringify({ image_key: 'img_fixture' });
    const h = harness(async () => ok({
      items: [message('om_exact', '', { msg_type: 'image', body: { content: rawContent } })],
    }));
    const result = await call(h, HOST_QUOTED_TOOL, { messageIds: 'om_exact', download: true, raw: true });
    expect(result.isError).not.toBe(true);
    const value = parsed(result);
    expect(value).toMatchObject({
      messageId: 'om_exact', chatId: CHAT, rawContent,
      attachmentDownloadSkipped: true,
      attachmentError: { code: 'native_group_attachment_download_unsupported' },
    });
    expect(value.resources).toEqual([{ type: 'image', key: 'img_fixture', name: 'img_fixture.jpg' }]);
    expect(h.get).toHaveBeenCalledTimes(1);
    const url = new URL(h.get.mock.calls[0]![0]);
    expect(url.pathname).toBe('/open-apis/im/v1/messages/om_exact');
    expect(url.searchParams.get('with_sender_name')).toBe('true');
    expect(h.get.mock.calls[0]![1]?.headers?.authorization).toBe(`Bearer ${USER_TOKEN}`);
    expectNoBotReads(h);
  });

  it.each([
    { name: 'cross-chat', id: 'om_requested', chatId: 'oc_other' },
    { name: 'wrong-anchor', id: 'om_other', chatId: CHAT },
  ])('fails closed for a quoted $name response', async ({ id, chatId }) => {
    const h = harness(async () => ok({ items: [message(id, 'MUST_NOT_LEAK', { chat_id: chatId })] }));
    const result = await call(h, HOST_QUOTED_TOOL, { messageIds: 'om_requested' });
    expect(result.isError).toBe(true);
    expect(parsed(result)).toMatchObject({ messageId: 'om_requested', error: { code: 'native_group_boundary_violation' } });
    expect(result.text).not.toContain('MUST_NOT_LEAK');
    expectNoBotReads(h);
  });

  it('withholds a quoted message from another topic in the same chat', async () => {
    const h = harness(async () => ok({
      items: [message('om_requested', 'OTHER_THREAD_SECRET', { thread_id: 'omt_other' })],
    }));
    const result = await call(h, HOST_QUOTED_TOOL, { messageIds: 'om_requested' });
    expect(result.isError).toBe(true);
    expect(parsed(result)).toMatchObject({
      messageId: 'om_requested', error: { code: 'native_group_boundary_violation' },
    });
    expect(result.text).not.toContain('OTHER_THREAD_SECRET');
    expectNoBotReads(h);
  });

  it.each([
    { label: 'deleted', patch: { deleted: true } },
    { label: 'recalled', patch: { recalled: true } },
    { label: 'private', patch: { is_private: true } },
    { label: 'ephemeral', patch: { is_ephemeral: true } },
    { label: 'visible_to_user_id', patch: { visible_to_user_id: OWNER } },
  ])('withholds $label messages from both quoted reads and thread history without leaking content', async ({ patch }) => {
    const quotedHarness = harness(async () => ok({
      items: [message('om_restricted', 'PRIVATE_OR_RECALLED_SECRET', patch)],
    }));
    const quotedResult = await call(quotedHarness, HOST_QUOTED_TOOL, { messageIds: 'om_restricted' });
    expect(quotedResult.isError).toBe(true);
    expect(parsed(quotedResult)).toMatchObject({
      messageId: 'om_restricted',
      error: { code: 'native_group_message_unavailable' },
      botFallback: false,
    });
    expect(quotedResult.text).not.toContain('PRIVATE_OR_RECALLED_SECRET');
    expectNoBotReads(quotedHarness);

    const historyHarness = harness(async () => ok({
      items: [
        message('om_public', 'visible public line', { create_time: '1787500002000' }),
        message('om_hidden', 'PRIVATE_OR_RECALLED_SECRET', { create_time: '1787500001000', ...patch }),
      ],
      has_more: false,
    }));
    const historyResult = await call(historyHarness, HOST_HISTORY_TOOL, { view: 'full' });
    expect(historyResult.isError).not.toBe(true);
    expect(parsed(historyResult).messages.map((item: any) => item.messageId)).toEqual(['om_public']);
    expect(historyResult.text).not.toContain('PRIVATE_OR_RECALLED_SECRET');
    expectNoBotReads(historyHarness);
  });

  it('reads metadata and one member page as the user with an app/chat/owner-bound cursor', async () => {
    const h = harness(async url => {
      const requestUrl = new URL(url);
      if (requestUrl.pathname.endsWith('/members')) {
        const hasMore = !requestUrl.searchParams.has('page_token');
        return ok({
          items: [{ member_id: 'ou_member', name: 'Member' }], has_more: hasMore,
          ...(hasMore ? { page_token: 'provider_next' } : {}),
        });
      }
      return ok({ chat_id: CHAT, name: 'Native group', description: '', chat_mode: 'topic', external: true, user_count: '2', bot_count: 0 });
    });
    const first = await call(h, HOST_CHAT_INFO_TOOL, { memberLimit: 500 });
    expect(first.isError).not.toBe(true);
    const value = parsed(first);
    expect(value).toMatchObject({
      sessionId: 'session-native', chatId: CHAT, chatMode: 'topic', external: true,
      members: [{ openId: 'ou_member', name: 'Member' }],
    });
    expect(value.nextPageToken).toMatch(/^bng1\./);
    expect(h.get).toHaveBeenCalledTimes(2);
    for (const [url, options] of h.get.mock.calls) {
      expect(new URL(url).pathname).toContain('/open-apis/im/v1/chats/oc_current');
      expect(options?.headers?.authorization).toBe(`Bearer ${USER_TOKEN}`);
    }
    const memberUrl = h.get.mock.calls.map(([url]) => new URL(url)).find(url => url.pathname.endsWith('/members'))!;
    expect(memberUrl.searchParams.get('page_size')).toBe('100');

    const second = await call(h, HOST_CHAT_INFO_TOOL, { memberLimit: 1, pageToken: value.nextPageToken });
    expect(second.isError).not.toBe(true);
    const secondMemberUrl = h.get.mock.calls.slice(2).map(([url]) => new URL(url)).find(url => url.pathname.endsWith('/members'))!;
    expect(secondMemberUrl.searchParams.get('page_token')).toBe('provider_next');

    const callsBeforeReject = h.get.mock.calls.length;
    const rejected = await call(h, HOST_CHAT_INFO_TOOL, { pageToken: value.nextPageToken }, {
      ...nativeContext, chatId: 'oc_other',
    });
    expect(rejected.isError).toBe(true);
    expect(parsed(rejected).error.code).toBe('invalid_arguments');
    expect(h.get).toHaveBeenCalledTimes(callsBeforeReject);
    expectNoBotReads(h);
  });

  it.each([
    { tool: HOST_HISTORY_TOOL, args: {}, scopes: [CHAT_SCOPE], missing: GROUP_SCOPE },
    { tool: HOST_QUOTED_TOOL, args: { messageIds: 'om_one' }, scopes: [CHAT_SCOPE], missing: GROUP_SCOPE },
    { tool: HOST_CHAT_INFO_TOOL, args: {}, scopes: [GROUP_SCOPE], missing: CHAT_SCOPE },
  ] as const)('returns actionable missing-grant guidance for $tool without provider or Bot reads', async ({ tool, args, scopes, missing }) => {
    const h = harness(undefined, { accessToken: USER_TOKEN, scopes: [...scopes] });
    const result = await call(h, tool, args);
    expect(result.isError).toBe(true);
    expect(parsed(result)).toMatchObject({ error: { code: 'user_authorization_required' }, missingScopes: [missing], botFallback: false });
    expect(parsed(result).error.message).toContain(missing);
    expect(h.get).not.toHaveBeenCalled();
    expectNoBotReads(h);
  });

  it('classifies provider authorization failures without exposing provider response details', async () => {
    const h = harness(async () => ({
      status: 403,
      json: { code: 99991679, msg: 'SENSITIVE_PROVIDER_DETAIL', data: { secret: 'MUST_NOT_LEAK' } },
    }));
    const result = await call(h, HOST_HISTORY_TOOL, {});
    expect(result.isError).toBe(true);
    expect(parsed(result)).toMatchObject({
      error: { code: 'user_authorization_required' }, providerCode: 99991679, providerStatus: 403,
    });
    expect(result.text).not.toContain('SENSITIVE_PROVIDER_DETAIL');
    expect(result.text).not.toContain('MUST_NOT_LEAK');
    expectNoBotReads(h);
  });

  it('turns transport/token resolution failures into bounded structured errors without token echoes', async () => {
    const transport = harness(async () => { throw new Error(`socket failed with ${USER_TOKEN}`); });
    const failed = await call(transport, HOST_QUOTED_TOOL, { messageIds: 'om_one' });
    expect(failed.isError).toBe(true);
    expect(parsed(failed).error.code).toBe('native_group_provider_unavailable');
    expect(failed.text).not.toContain(USER_TOKEN);

    const unavailable = harness(undefined, null);
    const noToken = await call(unavailable, HOST_HISTORY_TOOL, {});
    expect(noToken.isError).toBe(true);
    expect(parsed(noToken).error.code).toBe('user_token_unavailable');
    expect(unavailable.get).not.toHaveBeenCalled();
    expectNoBotReads(unavailable);

    const throwing = harness();
    throwing.resolveToken.mockRejectedValue(new Error(`resolver exposed ${USER_TOKEN}`));
    const resolutionFailed = await call(throwing, HOST_CHAT_INFO_TOOL, {});
    expect(resolutionFailed.isError).toBe(true);
    expect(parsed(resolutionFailed).error.code).toBe('user_token_unavailable');
    expect(resolutionFailed.text).not.toContain(USER_TOKEN);
    expect(throwing.get).not.toHaveBeenCalled();
    expectNoBotReads(throwing);
  });

  it.each(['chatId', 'threadId', 'ownerOpenId', 'container_id'])('rejects model-supplied %s before token resolution', async selector => {
    const h = harness();
    const result = await call(h, HOST_HISTORY_TOOL, { [selector]: 'attacker-selected' });
    expect(result.isError).toBe(true);
    expect(parsed(result).error.code).toBe('session_context_forbidden');
    expect(h.resolveToken).not.toHaveBeenCalled();
    expect(h.get).not.toHaveBeenCalled();
    expectNoBotReads(h);
  });

  it('marks requested full-card history as explicitly deferred with no hydration request', async () => {
    const h = harness(async () => ok({
      items: [message('om_card', '', { msg_type: 'interactive', body: { content: '{}' } })], has_more: false,
    }));
    const result = await call(h, HOST_HISTORY_TOOL, { view: 'full', withCardJson: true });
    expect(result.isError).not.toBe(true);
    expect(parsed(result)).toMatchObject({ incomplete: true, retrieval: { detailFailures: ['om_card'] } });
    expect(parsed(result).messages[0].detailError.code).toBe('native_group_detail_hydration_unsupported');
    expect(h.get).toHaveBeenCalledTimes(1);
    expectNoBotReads(h);
  });

  it('keeps the legacy Bot-backed route byte-for-byte opt-in when nativeGroup is absent', async () => {
    const h = harness();
    h.runSessionTool.mockResolvedValue({
      outcome: 'completed', exitCode: 0, stderr: '',
      stdout: JSON.stringify({ sessionId: 'session-native', chatId: CHAT, messages: [] }),
    });
    const context: SubstituteSessionReadContext = {
      sessionId: 'session-native', chatId: CHAT, larkAppId: APP, dataDir: '/unused',
    };
    const result = await call(h, HOST_HISTORY_TOOL, {}, context);
    expect(result.isError).not.toBe(true);
    expect(h.runSessionTool).toHaveBeenCalledWith({ tool: 'history' });
    expect(h.resolveToken).not.toHaveBeenCalled();
    expect(h.get).not.toHaveBeenCalled();
  });
});
