import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { checkOncallImprovementCredential, createOncallImprovementRuntime } from '../src/services/oncall-improvement/runtime.js';
import { normalizeOncallSelfImprovementConfig, requiredScopes, type OncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';
import { collectImprovementEvidence } from '../src/services/oncall-improvement/collector.js';
import { ImprovementStore, type ImprovementProposal } from '../src/services/oncall-improvement/store.js';
import type { BotConfig } from '../src/bot-registry.js';
import type { BoundLarkUserCredential } from '../src/core/lark-tool-platform-credential.js';
import * as platformAuthorization from '../src/core/platform-authorization-request.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { withFileLock } from '../src/utils/file-lock.js';

const appId = 'cli_fixture';
const owner = 'ou_fixture';
const bot = { larkAppId: appId, larkAppSecret: 'fixture' } as BotConfig;
const cfg = normalizeOncallSelfImprovementConfig({
  enabled: true, time: '09:00', timezone: 'UTC', teamRole: true, skillPaths: [],
})!;
const expanded = normalizeOncallSelfImprovementConfig({ ...cfg, expansion: { kind: 'all' } })!;
const signal = new AbortController().signal;
type CheckDeps = NonNullable<Parameters<typeof checkOncallImprovementCredential>[6]>;

function botExecutor(fetch: typeof fetch) {
  const requestJson = vi.fn(async (request: { path: string; params?: Record<string, unknown> }) => {
    const url = new URL(request.path, 'https://open.feishu.cn');
    for (const [key, value] of Object.entries(request.params ?? {})) url.searchParams.set(key, String(value));
    const response = await fetch(url);
    return response.json();
  });
  const createExecutor = vi.fn(() => ({ prepare: async () => ({ ok: true as const }), requestJson })) as NonNullable<CheckDeps['createExecutor']>;
  return { createExecutor, requestJson };
}
function withBotReader(deps: Omit<CheckDeps, 'createExecutor'>): CheckDeps {
  return { ...deps, ...botExecutor(deps.fetch) };
}
const noUser = () => ({ local: vi.fn(async () => null), resolve: vi.fn(async () => ({ ok: false as const, reason: 'bot_app_missing' as const })) });

it.each([
  ['app secret', bot],
  ['client assertion', { ...bot, clientAssertion: { command: 'fixture-assertion' } } as BotConfig],
  ['hosted', { ...bot, larkAppSecret: '', larkTransport: {
    mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef: '/private/hosted.json',
  } } as BotConfig],
])('reads bound history with the Bot identity and no owner OAuth for %s', async (_kind, identity) => {
  const fetch = vi.fn() as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  // Replace the fetch-backed body with a deterministic executor response; the
  // identity and path assertions below exercise the production reader seam.
  executor.requestJson.mockResolvedValue({ code: 0, data: { items: [], has_more: false } });
  const user = noUser();
  const result = await checkOncallImprovementCredential(identity, owner, ['oc_fixture'], cfg, signal, 10,
    { ...user, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness).toMatchObject({ state: 'ready' });
  expect(result.readiness.source).toBeUndefined();
  expect(user.local).not.toHaveBeenCalled();
  expect(user.resolve).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(executor.createExecutor).toHaveBeenCalledWith({
    appId: identity.larkAppId, appSecret: identity.larkAppSecret, brand: 'feishu', openApiBaseUrl: undefined,
    clientAssertion: identity.clientAssertion, larkTransport: identity.larkTransport,
  });
  expect(executor.requestJson.mock.calls[0]?.[0]).toMatchObject({
    path: '/open-apis/im/v1/messages', params: { container_id: 'oc_fixture', page_size: '1' },
  });
  await result.read!('message', new URLSearchParams({ message_id: 'om_root' }));
  expect(executor.requestJson.mock.calls.at(-1)?.[0].path).toBe('/open-apis/im/v1/messages/om_root');
});

it('uses a real direct tenant-token exchange for the history request', async () => {
  const originalFetch = globalThis.fetch;
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/auth/v3/tenant_access_token/internal')) {
      return Response.json({ code: 0, tenant_access_token: 'tenant-fixture', expire: 7200 });
    }
    expect(url.pathname).toBe('/open-apis/im/v1/messages');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tenant-fixture');
    return Response.json({ code: 0, data: { items: [], has_more: false } });
  }) as unknown as typeof fetch;
  const user = noUser();
  globalThis.fetch = fetch;
  try {
    const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10,
      { ...user, fetch });
    expect(result.readiness.state).toBe('ready');
    expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/open-apis/auth/v3/tenant_access_token/internal', '/open-apis/im/v1/messages',
    ]);
    expect(user.local).not.toHaveBeenCalled();
    expect(user.resolve).not.toHaveBeenCalled();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it('reports a tenant history permission denial without requesting get_as_user', async () => {
  const fetch = vi.fn() as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  executor.requestJson.mockResolvedValue({ code: 99991672 });
  const user = noUser();
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10,
    { ...user, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness).toMatchObject({ state: 'app_permissions_required', larkCode: 99991672,
    missingAppScopes: ['im:message.group_msg'] });
  expect(result.readiness.missingScopes).toBeUndefined();
  expect(JSON.stringify(result.readiness)).not.toContain('get_as_user');
  expect(user.local).not.toHaveBeenCalled();
  expect(user.resolve).not.toHaveBeenCalled();
  expect(result.read).toBeUndefined();
});

it('reports Bot membership separately from owner authorization', async () => {
  const fetch = vi.fn() as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  executor.requestJson.mockResolvedValue({ code: 230002 });
  const user = noUser();
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10,
    { ...user, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness).toMatchObject({ state: 'group_history_unavailable', larkCode: 230002 });
  expect(result.readiness.source).toBeUndefined();
  expect(user.resolve).not.toHaveBeenCalled();
});

it('reports no Oncall groups without resolving a user or calling Feishu', async () => {
  const fetch = vi.fn() as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  const user = noUser();
  const result = await checkOncallImprovementCredential(bot, owner, [], cfg, signal, 10,
    { ...user, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness).toMatchObject({ state: 'no_oncall_groups' });
  expect(result.readiness.source).toBeUndefined();
  expect(executor.requestJson).not.toHaveBeenCalled();
  expect(user.local).not.toHaveBeenCalled();
  expect(user.resolve).not.toHaveBeenCalled();
});

it('does not offer owner OAuth for a bound-only draft', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-no-oauth-'));
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => ({ ...bot, defaultOncall: { enabled: true, workingDir: dir } }),
    owner: () => owner, groups: () => [], sessions: () => [], now: () => 10,
    credential: async () => ({ readiness: { state: 'no_oncall_groups', checkedAt: 10 } }),
    diagnostics: async () => ({
      appPermissions: { status: 'granted', scopes: [] }, userPermissions: { status: 'granted', scopes: [] },
      redirect: { status: 'unknown', url: null, settingsUrl: null }, publication: { status: 'published' },
    }),
    collect: async () => ({ coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [] }),
    analyzer: () => ({ analyze: async () => '[]' }), notify: async () => 'om_fixture',
  });
  try {
    const result = await runtime.authorizeDraft(cfg);
    expect(result.canAuthorize).toBe(false);
    expect(result).not.toHaveProperty('authUrl');
  } finally {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('falls back to the Bot app for an auto draft when the platform rejects a required scope', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-draft-scope-fallback-'));
  const rejectedScope = 'im:chat:read';
  const ask = vi.spyOn(platformAuthorization, 'askPlatformToAuthorize').mockResolvedValue({
    kind: 'scope_not_enabled', notEnabledScopes: [rejectedScope],
  });
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => ({ ...bot, defaultOncall: { enabled: true, workingDir: dir },
      triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, capabilities: ['lark-user'], credentialSource: 'auto' }) }),
    owner: () => owner, groups: () => [], sessions: () => [], now: () => 10,
    credential: async () => ({ readiness: { state: 'no_oncall_groups', source: 'platform', checkedAt: 10,
      authorizeUrl: 'https://platform.example.test/credentials' } }),
    diagnostics: async () => ({
      appPermissions: { status: 'granted', scopes: [] },
      userPermissions: { status: 'granted', scopes: [rejectedScope] },
      redirect: { status: 'configured', url: 'http://127.0.0.1:9768/callback', settingsUrl: null },
      publication: { status: 'published' },
    }),
    collect: async () => ({ coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [] }),
    analyzer: () => ({ analyze: async () => '[]' }), notify: async () => 'om_fixture',
  });
  try {
    // expansion draft requests im:chat:read + offline_access under the merged policy
    const result = await runtime.authorizeDraft(expanded);
    if (!('authUrl' in result) || !result.authUrl) throw new Error('Expected local Bot OAuth');
    const url = new URL(result.authUrl);
    expect(url.searchParams.get('client_id')).toBe(appId);
    const urlScopes = url.searchParams.get('scope')!.split(' ');
    expect(urlScopes).toContain(rejectedScope);
    expect(urlScopes).toContain('offline_access');
    // The oncall draft uses the minimal-scope contract (includeDefaultScopes:false);
    // the broad default message scope must not leak back into the fallback URL.
    expect(urlScopes).not.toContain('im:message:readonly');
    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0]?.[0]?.scopes).toEqual(expect.arrayContaining([rejectedScope]));
    expect(result).not.toHaveProperty('delivery');
  } finally {
    runtime.stop();
    ask.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('requires only chat listing and offline access when expansion is enabled', async () => {
  const local = vi.fn(async () => ({ accessToken: 'fixture', scopes: ['offline_access'] }));
  const resolve: CheckDeps['resolve'] = async input => {
    expect(await input.botAppToken(input.openId)).toBeNull();
    return { ok: false, reason: 'bot_app_missing' };
  };
  const fetch = vi.fn() as unknown as typeof fetch;
  const result = await checkOncallImprovementCredential(bot, owner, [], expanded, signal, 10,
    withBotReader({ local, resolve, fetch }));
  expect(result.readiness).toMatchObject({ state: 'user_authorization_required', missingScopes: ['im:chat:read'] });
  expect(requiredScopes(expanded)).toEqual(['im:chat:read', 'offline_access']);
  expect(result.readiness.missingScopes).not.toContain('im:message.group_msg:get_as_user');
  expect(fetch).not.toHaveBeenCalled();
});

it('fails closed on inherited scope names without reaching the Bot reader', async () => {
  const local = vi.fn(async () => ({ accessToken: 'fixture', scopes: ['__proto__', 'constructor', 'toString'] }));
  const resolve: CheckDeps['resolve'] = async () => ({ ok: false, reason: 'bot_app_missing' });
  const fetch = vi.fn() as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], expanded, signal, 12,
    { local, resolve, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness).toMatchObject({ state: 'user_authorization_required',
    missingScopes: ['im:chat:read', 'offline_access'] });
  expect(executor.requestJson).not.toHaveBeenCalled();
});

it('distinguishes an empty owner group list from unreadable Bot history', async () => {
  const local = async () => ({ accessToken: 'user-token', scopes: requiredScopes(expanded) });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'user-token' });
  const fetch = vi.fn(async (url: string | URL | Request) => {
    expect(new URL(String(url)).pathname).toBe('/open-apis/im/v1/chats');
    return Response.json({ code: 0, data: { items: [], has_more: false } });
  }) as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  const result = await checkOncallImprovementCredential(bot, owner, [], expanded, signal, 10,
    { local, resolve, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness.state).toBe('no_expansion_groups');
  expect(result.read).toBeUndefined();
  expect(fetch).toHaveBeenCalledOnce();
  expect(executor.requestJson).not.toHaveBeenCalled();
});

it.each([99991668, 99991676, 99991677, 99991679, 230027])('requests owner reauthorization when expansion listing rejects the user grant with %s', async code => {
  const local = async () => ({ accessToken: 'fixture', scopes: requiredScopes(expanded) });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = async () => Response.json({ code }, { status: 400 });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], expanded, signal, 10,
    withBotReader({ local, resolve, fetch: fetch as typeof fetch }));
  expect(result.readiness).toMatchObject({ state: 'user_authorization_required', larkCode: code });
  expect(result.readiness.missingScopes).toEqual(requiredScopes(expanded));
  expect(result.read).toBeUndefined();
});

it.each([99991661, 99991663])('treats Bot history probe response %s as transient instead of requesting authorization', async code => {
  const fetch = vi.fn(async () => Response.json({ code })) as unknown as typeof fetch;
  const user = noUser();
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10,
    withBotReader({ ...user, fetch }));
  expect(result.readiness).toMatchObject({ state: 'temporarily_unavailable' });
  expect(result.readiness.missingScopes).toBeUndefined();
  expect(user.resolve).not.toHaveBeenCalled();
});

it('reaches a readable bound chat after membership denials and skips duplicate candidates', async () => {
  const groups = ['oc_denied1', 'oc_denied2', 'oc_denied3', 'oc_readable'];
  const fetch = vi.fn(async (requested: string | URL | Request) => {
    const chat = new URL(String(requested)).searchParams.get('container_id');
    return Response.json(chat === groups[3] ? { code: 0, data: { items: [] } } : { code: 230002 });
  }) as unknown as typeof fetch;
  const user = noUser();
  const result = await checkOncallImprovementCredential(bot, owner, [groups[0]!, ...groups], cfg, signal, 10,
    withBotReader({ ...user, fetch }));
  expect(result.readiness.state).toBe('ready');
  expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).searchParams.get('container_id'))).toEqual(groups);
});

it('uses the owner token for expansion chats and the Bot reader for their history', async () => {
  const local = async () => ({ accessToken: 'user-token', scopes: requiredScopes(expanded) });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'user-token' });
  const fetch = vi.fn(async (requested: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(requested));
    expect(url.pathname).toBe('/open-apis/im/v1/chats');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer user-token');
    return Response.json({ code: 0, data: url.searchParams.get('page_token') === 'more'
      ? { items: [{ chat_id: 'oc_later', name: 'Second duty chat' }], has_more: false }
      : { items: [{ chat_id: 'oc_first', name: 'First duty chat' }], has_more: true, page_token: 'more' } });
  }) as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  executor.requestJson.mockImplementation(async request => ({
    code: request.params?.container_id === 'oc_later' ? 0 : 230002,
    ...(request.params?.container_id === 'oc_later' ? { data: { items: [] } } : {}),
  }));
  const result = await checkOncallImprovementCredential(bot, owner, [], expanded, signal, 10,
    { local, resolve, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness.state).toBe('ready');
  expect(result.readChats).toBeDefined();
  expect(result.readFallback).toBeUndefined();
  expect(executor.requestJson.mock.calls.map(call => call[0].params?.container_id)).toEqual(['oc_first', 'oc_later']);
});

it('bounds readiness history probes even when expansion lists many candidates', async () => {
  const local = async () => ({ accessToken: 'fixture', scopes: requiredScopes(expanded) });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const candidates = Array.from({ length: 40 }, (_, index) => `oc_candidate_${index}`);
  const fetch = vi.fn(async () => Response.json({ code: 0, data: {
    items: candidates.map(chat_id => ({ chat_id })), has_more: false,
  } })) as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  executor.requestJson.mockResolvedValue({ code: 230002 });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_bound'], expanded, signal, 10,
    { local, resolve, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness.state).toBe('group_history_unavailable');
  expect(executor.requestJson.mock.calls.map(call => call[0].params?.container_id))
    .toEqual(['oc_bound', ...candidates.slice(0, 23)]);
});

it('uses an existing get_as_user grant only to probe an unjoined expansion chat', async () => {
  const settings = expanded;
  const local = async () => ({ accessToken: 'user-token',
    scopes: [...requiredScopes(settings), 'im:message.group_msg:get_as_user'] });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'user-token' });
  const fetch = vi.fn(async (requested: string | URL | Request) => {
    const url = new URL(String(requested));
    return Response.json(url.pathname.endsWith('/chats')
      ? { code: 0, data: { items: [{ chat_id: 'oc_legacy' }], has_more: false } }
      : { code: 0, data: { items: [], has_more: false } });
  }) as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  executor.requestJson.mockResolvedValue({ code: 230002 });
  const result = await checkOncallImprovementCredential(bot, owner, [], settings, signal, 10,
    { local, resolve, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness.state).toBe('ready');
  expect(result.readFallback).toBeDefined();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => new URL(String(url)).pathname.endsWith('/messages'))).toBe(true);
});

it('never uses a legacy user fallback for a bound group during readiness', async () => {
  const local = async () => ({ accessToken: 'legacy-user-token',
    scopes: [...requiredScopes(expanded), 'im:message.group_msg:get_as_user'] });
  const resolve: CheckDeps['resolve'] = async () => ({ ok: true, appId, credential: 'legacy-user-token' });
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    return Response.json(url.pathname.endsWith('/chats')
      ? { code: 0, data: { items: [], has_more: false } }
      : { code: 0, data: { items: [], has_more: false } });
  }) as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  executor.requestJson.mockResolvedValue({ code: 230002 });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_bound'], expanded, signal, 10,
    { local, resolve, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness).toMatchObject({ state: 'group_history_unavailable', larkCode: 230002 });
  expect(vi.mocked(fetch).mock.calls.every(([url]) => new URL(String(url)).pathname.endsWith('/chats'))).toBe(true);
});

it('admits expansion-only membership gaps without get_as_user so collection can report them', async () => {
  const local = async () => ({ accessToken: 'user-token', scopes: requiredScopes(expanded) });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'user-token' });
  const fetch = vi.fn(async () => Response.json({ code: 0, data: {
    items: [{ chat_id: 'oc_outside' }], has_more: false,
  } })) as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  executor.requestJson.mockResolvedValue({ code: 230002 });
  const result = await checkOncallImprovementCredential(bot, owner, [], expanded, signal, 10,
    { local, resolve, fetch, createExecutor: executor.createExecutor });
  expect(result.readiness.state).toBe('ready');
  expect(result.read).toBeDefined();
  expect(result.readFallback).toBeUndefined();
  expect(vi.mocked(fetch).mock.calls.every(([url]) => new URL(String(url)).pathname.endsWith('/chats'))).toBe(true);
});

it('checks explicit platform expansion scopes before reporting an empty group list', async () => {
  const fetch = vi.fn() as unknown as typeof fetch;
  const result = await checkOncallImprovementCredential(bot, owner, [], expanded, signal, 10, withBotReader({
    local: async () => null, fetch,
    resolve: async () => ({ ok: true, appId, credential: 'fixture', issuer: 'platform', grantedScopes: ['offline_access'] }),
  }));
  expect(result.readiness.state).toBe('user_authorization_required');
  expect(result.readiness.missingScopes).toEqual(['im:chat:read']);
  expect(fetch).not.toHaveBeenCalled();
});

it('runs a complete bound-only review without owner OAuth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-bot-only-run-'));
  const now = Date.parse('2026-07-14T10:00:00Z');
  const fetch = vi.fn(async () => Response.json({ code: 0, data: { items: [{
    chat_id: 'oc_fixture', message_id: 'om_fixture', create_time: String(now - 1000), msg_type: 'text',
    body: { content: JSON.stringify({ text: 'Record the reproduction steps.' }) },
  }], has_more: false } })) as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  const user = noUser();
  const current = { ...bot, defaultOncall: { enabled: true, workingDir: dir, since: now - 86_400_000 },
    oncallSelfImprovement: cfg } as BotConfig;
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => current, owner: () => owner, groups: () => ['oc_fixture'], sessions: () => [], now: () => now,
    credential: (b, o, groups, settings, abort, at, _deps, mode) => checkOncallImprovementCredential(b, o, groups, settings, abort, at,
      { ...user, fetch, createExecutor: executor.createExecutor }, mode),
    collect: collectImprovementEvidence, analyzer: () => ({ analyze: async () => '{"edits":[]}' }),
    notify: async () => 'om_fixture', notifyResult: async () => undefined,
  });
  try {
    runtime.configChanged();
    expect(await runtime.run('bot-only', owner)).toMatchObject({ status: 'claimed' });
    await vi.waitFor(() => expect(runtime.status(owner).run?.state).toBe('done'));
    expect(runtime.status(owner).run?.coverage).toMatchObject({ chatsRead: 1 });
    expect(user.local).not.toHaveBeenCalled();
    expect(user.resolve).not.toHaveBeenCalled();
    expect(executor.requestJson.mock.calls.every(call => call[0].path === '/open-apis/im/v1/messages')).toBe(true);
  } finally {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([false, true])('completes expansion with membership coverage (legacy fallback: %s)', async legacyFallback => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-expansion-gap-'));
  const now = Date.parse('2026-07-14T10:00:00Z');
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/chats')) return Response.json({ code: 0, data: {
      items: [{ chat_id: 'oc_outside', name: 'Outside' }], has_more: false,
    } });
    return Response.json({ code: 0, data: { items: [{
      chat_id: 'oc_outside', message_id: 'om_legacy', create_time: String(now - 1000), msg_type: 'text',
      body: { content: JSON.stringify({ text: 'Legacy group context' }) },
    }], has_more: false } });
  }) as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  executor.requestJson.mockResolvedValue({ code: 230002 });
  const local = vi.fn(async () => ({ accessToken: 'user-token', scopes: [
    ...requiredScopes(expanded), ...(legacyFallback ? ['im:message.group_msg:get_as_user'] : []),
  ] }));
  const resolve: CheckDeps['resolve'] = async () => ({ ok: true, appId, credential: 'user-token' });
  const current = { ...bot, defaultOncall: { enabled: true, workingDir: dir, since: now - 86_400_000 },
    oncallSelfImprovement: expanded } as BotConfig;
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => current, owner: () => owner, groups: () => [], sessions: () => [], now: () => now,
    credential: (b, o, groups, settings, abort, at, _deps, mode) => checkOncallImprovementCredential(b, o, groups, settings, abort, at,
      { local, resolve, fetch, createExecutor: executor.createExecutor }, mode),
    collect: collectImprovementEvidence,
    analyzer: () => ({ analyze: async (_system, payload) => JSON.parse(payload).chats
      ? '{"chatIds":["oc_outside"]}' : '{"edits":[]}' }),
    notify: async () => 'om_fixture', notifyResult: async (_notice, beforeWrite) => { beforeWrite(); },
  });
  try {
    runtime.configChanged();
    expect(await runtime.run(`expansion-${legacyFallback}`, owner)).toMatchObject({ status: 'claimed' });
    await vi.waitFor(() => expect(runtime.status(owner).run?.state).toBe('done'));
    const coverage = runtime.status(owner).run?.coverage;
    expect(coverage).toMatchObject(legacyFallback
      ? { chatsRead: 1, chatsSkipped: [], expansionDirectory: { active: 1, selected: 1 } }
      : { chatsRead: 0, chatsSkipped: [{ chatId: 'oc_outside', name: 'Outside', reason: 'bot_not_in_chat' }] });
    expect(vi.mocked(fetch).mock.calls.some(([url]) => new URL(String(url)).pathname.endsWith('/messages'))).toBe(legacyFallback);
  } finally {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('continues a bound-only run when optional follow credential metadata fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-follow-unavailable-'));
  const now = Date.parse('2026-07-14T10:00:00Z');
  const fetch = vi.fn() as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  executor.requestJson.mockResolvedValue({ code: 0, data: { items: [], has_more: false } });
  const local = vi.fn(async () => { throw new Error('optional_follow_oauth_store_failed'); });
  const resolve = vi.fn() as unknown as CheckDeps['resolve'];
  const current = { ...bot, defaultOncall: { enabled: true, workingDir: dir, since: now - 86_400_000 },
    oncallSelfImprovement: cfg, ownerGroupFollow: { enabled: true } } as BotConfig;
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => current, owner: () => owner, groups: () => ['oc_fixture'], sessions: () => [], now: () => now,
    credential: (b, o, groups, settings, abort, at, _deps, mode) => checkOncallImprovementCredential(b, o, groups, settings, abort, at,
      { local, resolve, fetch, createExecutor: executor.createExecutor }, mode),
    collect: async () => ({ coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [] }),
    analyzer: () => ({ analyze: async () => '{"edits":[]}' }), notify: async () => 'om_fixture',
    notifyResult: async (_notice, beforeWrite) => { beforeWrite(); },
  });
  try {
    runtime.configChanged();
    expect(await runtime.run('follow-store-failure', owner)).toMatchObject({ status: 'claimed' });
    await vi.waitFor(() => expect(runtime.status(owner).run?.state).toBe('done'));
    expect(runtime.status(owner).readiness?.missingFollowScopes).toEqual(expect.arrayContaining(['im:chat.members:write_only']));
    expect(local).toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not supersede a pending proposal when only optional follow is disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-follow-source-'));
  const now = Date.parse('2026-07-14T10:00:00Z');
  const current = { ...bot, defaultOncall: { enabled: true, workingDir: dir, since: now - 86_400_000 },
    oncallSelfImprovement: cfg, ownerGroupFollow: { enabled: true } } as BotConfig;
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => current, owner: () => owner, groups: () => ['oc_fixture'], sessions: () => [], now: () => now,
    credential: async () => ({ readiness: { state: 'ready', checkedAt: now,
      ...(current.ownerGroupFollow?.enabled ? { source: 'local' as const } : {}) }, read: async () => ({ code: 0 }) }),
    collect: async () => ({ coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false },
      evidence: [{ id: 'observed', source: 'oncall', at: now, text: 'Keep the reproduction steps.' }] }),
    analyzer: () => ({ analyze: async () => JSON.stringify({ edits: [{
      targetId: 'team-role', evidenceIds: ['observed'], rationale: 'Retain the useful steps.', content: 'Record the reproduction steps.',
    }] }) }),
    notify: async (_proposal, current) => { if (!current()) throw new Error('stale'); return 'om_fixture'; },
  });
  try {
    runtime.configChanged();
    expect(await runtime.run('follow-source-stable', owner)).toMatchObject({ status: 'claimed' });
    await vi.waitFor(() => expect(runtime.status(owner).proposals[0]?.state).toBe('pending'));
    current.ownerGroupFollow!.enabled = false;
    expect((await runtime.check()).state).toBe('ready');
    expect(runtime.status(owner).proposals[0]?.state).toBe('pending');
  } finally {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

function scheduledFixture(settings = cfg) {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-draft-schedule-'));
  const due = Date.parse('2026-07-14T09:00:00Z');
  const state = { now: due - 60_000, groups: [] as string[], hold: undefined as Promise<void> | undefined };
  const current = { ...bot, defaultOncall: { enabled: true, workingDir: dir, since: state.now },
    oncallSelfImprovement: settings, ownerGroupFollow: { enabled: true } };
  const fetch = vi.fn(async () => Response.json({ code: 0, data: { items: [], has_more: false } })) as unknown as typeof fetch;
  const executor = botExecutor(fetch);
  const local = vi.fn(async () => {
    await state.hold;
    return { accessToken: 'fixture', scopes: ['im:chat:read', 'offline_access'] };
  });
  const collect = vi.fn(async () => ({
    coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [],
  }));
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => current, owner: () => owner, groups: () => state.groups, sessions: () => [], now: () => state.now,
    credential: (b, o, groups, draft, abort, at, _, mode) => checkOncallImprovementCredential(b, o, groups, draft, abort, at, {
      local, resolve: async () => ({ ok: true, appId, credential: 'fixture' }), fetch, createExecutor: executor.createExecutor,
    }, mode),
    diagnostics: async (_bot, draft) => ({
      appPermissions: { status: 'granted', scopes: [] },
      userPermissions: { status: 'granted', scopes: requiredScopes(draft).map(scope => ({
        scope, status: 'granted' as const, name: { zh: scope, en: scope }, url: null,
      })) },
      redirect: { status: 'configured', url: null, settingsUrl: null }, publication: { status: 'published' },
    }),
    collect, analyzer: () => ({ analyze: async () => '[]' }), notify: async () => 'om_fixture',
  });
  runtime.configChanged();
  return { runtime, due, state, current, fetch, local, collect, dispose() {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  } };
}

it('requests only expansion and follow grants without reading history in grant mode', async () => {
  const f = scheduledFixture(expanded);
  try {
    f.state.groups = ['oc_fixture'];
    for (const result of [await f.runtime.authorizeDraft(expanded), await f.runtime.requestAuthorization()]) {
      if (!('authUrl' in result) || !result.authUrl) throw new Error('Expected consent');
      const scopes = new URL(result.authUrl).searchParams.get('scope')!.split(' ');
      expect(new Set(scopes)).toEqual(new Set(['im:chat:read', 'offline_access', 'im:chat.members:write_only']));
      expect(scopes).toHaveLength(3);
      expect(scopes).not.toContain('im:message:readonly');
      expect(scopes).not.toContain('im:message.group_msg:get_as_user');
      expect(scopes.filter(scope => scope === 'im:chat:read')).toHaveLength(1);
    }
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await f.runtime.check()).toMatchObject({ state: 'ready', missingFollowScopes: ['im:chat.members:write_only'] });
    f.current.ownerGroupFollow.enabled = false;
    const result = await f.runtime.authorizeDraft(expanded);
    if (!('authUrl' in result) || !result.authUrl) throw new Error('Expected consent');
    expect(new Set(new URL(result.authUrl).searchParams.get('scope')!.split(' ')))
      .toEqual(new Set(['im:chat:read', 'offline_access']));
  } finally { f.dispose(); }
});

it('keeps the daily slot open with no groups and runs once after binding without owner OAuth', async () => {
  const f = scheduledFixture();
  try {
    f.current.ownerGroupFollow.enabled = false;
    f.runtime.configChanged();
    await f.runtime.tick();
    f.state.now = f.due;
    await f.runtime.tick();
    await vi.waitFor(() => expect(f.runtime.status(owner).readiness?.checkedAt).toBe(f.due));
    expect(f.runtime.status(owner).run).toBeNull();
    await f.runtime.tick();
    expect(f.local).not.toHaveBeenCalled();
    f.state.groups = ['oc_fixture'];
    f.state.now += 5000;
    await Promise.all(Array.from({ length: 10 }, () => f.runtime.tick()));
    await vi.waitFor(() => expect(f.runtime.status(owner).run?.state).toBe('done'));
    await f.runtime.tick();
    expect(f.collect).toHaveBeenCalledOnce();
    expect(f.local).not.toHaveBeenCalled();
  } finally { f.dispose(); }
});

it.each(['unbind', 'replace and restore'])('discards an obsolete expansion admission probe on %s', async change => {
  const f = scheduledFixture(expanded);
  try {
    let release!: () => void;
    f.state.hold = new Promise<void>(resolve => { release = resolve; });
    f.state.groups = ['oc_fixture'];
    f.state.now = f.due;
    await f.runtime.tick();
    await vi.waitFor(() => expect(f.local).toHaveBeenCalled());
    f.state.hold = undefined;
    f.state.groups = [];
    if (change !== 'unbind') {
      await f.runtime.check();
      f.state.groups = ['oc_fixture'];
      await f.runtime.check();
    }
    release();
    await vi.waitFor(async () => expect((await f.runtime.run('observer', 'ou_else')).status).toBe('paused'));
    expect(f.runtime.status(owner).run).toBeNull();
    expect(f.collect).not.toHaveBeenCalled();
  } finally { f.dispose(); }
});

it('gives an automatic launch its own long-lived probe instead of joining an aborting check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-f1-'));
  const due = Date.parse('2026-07-14T09:00:00Z');
  const state = { now: due - 60_000 };
  let rejectShort!: (error: unknown) => void;
  const shortProbe = new Promise<unknown>((_resolve, reject) => { rejectShort = reject; });
  const readyCheck = {
    readiness: { state: 'ready', checkedAt: due },
    read: async () => ({ code: 0, data: { items: [{}] } }),
  };
  const credential = vi.fn()
    .mockImplementationOnce(() => shortProbe)
    .mockImplementation(async () => readyCheck);
  const collect = vi.fn(async () => ({
    coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [],
  }));
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => ({ ...bot, defaultOncall: { enabled: true, workingDir: dir, since: due - 86_400_000 }, oncallSelfImprovement: cfg }),
    owner: () => owner, groups: () => ['oc_fixture'], sessions: () => [], now: () => state.now,
    credential: credential as never,
    diagnostics: async () => ({
      appPermissions: { status: 'granted', scopes: [] }, userPermissions: { status: 'granted', scopes: [] },
      redirect: { status: 'unknown', url: null, settingsUrl: null }, publication: { status: 'published' },
    }),
    collect, analyzer: () => ({ analyze: async () => '[]' }), notify: async () => 'om_fixture',
  } as never);
  try {
    runtime.configChanged();
    const checkP = runtime.check();
    await vi.waitFor(() => expect(credential).toHaveBeenCalledTimes(1));
    state.now = due;
    const runP = runtime.run();
    await vi.waitFor(() => expect(credential).toHaveBeenCalledTimes(2));
    rejectShort(new DOMException('Aborted', 'AbortError'));
    await checkP;
    const outcome = await runP;
    expect(outcome.status).toBe('claimed');
    await vi.waitFor(() => expect(runtime.status(owner).run?.state).toBe('done'));
    expect(collect).toHaveBeenCalledOnce();
  } finally {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

const persistentCoverage = { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false };
type RuntimeCredential = Parameters<typeof createOncallImprovementRuntime>[2]['credential'];
function persistentRuntime(dir: string, settings: OncallSelfImprovementConfig, credential: RuntimeCredential, now: () => number = () => 10) {
  return createOncallImprovementRuntime(appId, dir, {
    bot: () => ({ ...bot, defaultOncall: { enabled: true, workingDir: dir }, oncallSelfImprovement: settings }),
    owner: () => owner, groups: () => ['oc_fixture'], sessions: () => [], now, credential,
    collect: async () => ({ coverage: persistentCoverage, evidence: [] }),
    analyzer: () => ({ analyze: async () => '[]' }), notify: async () => 'om_fixture',
  });
}
function persistentProposal(id: string, state: ImprovementProposal['state'], epoch: number): ImprovementProposal {
  return { id, version: 'v1', nonce: `nonce-${id}`, epoch, owner, createdAt: 1, state,
    edits: [], coverage: persistentCoverage, evidence: [], notification: { state: 'sent', messageId: `om_${id}` } };
}

it('fences legacy user proposals once when bound-only history upgrades to the Bot authority', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-tenant-upgrade-'));
  const store = new ImprovementStore(dir, appId, () => 10);
  const credential: RuntimeCredential = async () => ({
    readiness: { state: 'ready', checkedAt: 10 }, read: async () => ({ code: 0 }),
  });
  const runtime = persistentRuntime(dir, cfg, credential);
  try {
    await runtime.check();
    const epoch = store.read().configEpoch;
    store.transaction(state => {
      // Released versions recorded the user issuer here for every successful read.
      state.readyEpoch = epoch;
      state.readySource = 'local';
      for (const [id, proposalState] of [['pending', 'pending'], ['approved', 'approved'], ['applied', 'applied']] as const) {
        store.addProposal(state, persistentProposal(id, proposalState, epoch));
      }
      state.run = { id: 'legacy-running', key: 'legacy-running', date: '2026-07-14', epoch, owner, state: 'running', startedAt: 1 };
      return { value: undefined };
    });

    // The Bot is a different evidence authority even for the same bound chat.
    // Preserve the released fail-closed transition instead of silently treating
    // the old user evidence and in-flight run as equivalent.
    expect((await runtime.check()).state).toBe('ready');
    const upgraded = store.read();
    expect(upgraded.configEpoch).toBe(epoch + 1);
    expect(upgraded.readySource).toBeUndefined();
    expect(upgraded.proposals.map(proposal => [proposal.id, proposal.state])).toEqual([
      ['pending', 'superseded'], ['approved', 'superseded'], ['applied', 'applied'],
    ]);
    expect(upgraded.run).toMatchObject({ id: 'legacy-running', state: 'superseded', error: 'authority_changed' });

    await runtime.check();
    expect(store.read().configEpoch).toBe(epoch + 1);
  } finally {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('retains expansion proposals while a legacy fallback exists and fences them when it disappears', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-expansion-fallback-'));
  const store = new ImprovementStore(dir, appId, () => 10);
  let legacyFallback = true;
  const credential: RuntimeCredential = async () => ({
    readiness: { state: 'ready', source: 'local', checkedAt: 10 },
    read: async () => ({ code: 0 }), readChats: async () => ({ code: 0 }),
    ...(legacyFallback ? { readFallback: async () => ({ code: 0 }) } : {}),
  });
  const runtime = persistentRuntime(dir, expanded, credential);
  try {
    await runtime.check();
    const epoch = store.read().configEpoch;
    expect(store.read().readySource).toBe('local');
    store.transaction(state => {
      store.addProposal(state, persistentProposal('pending', 'pending', epoch));
      store.addProposal(state, persistentProposal('approved', 'approved', epoch));
      return { value: undefined };
    });

    await runtime.check();
    expect(store.read()).toMatchObject({ configEpoch: epoch, readySource: 'local' });
    expect(store.read().proposals.map(proposal => proposal.state)).toEqual(['pending', 'approved']);

    legacyFallback = false;
    await runtime.check();
    expect(store.read().configEpoch).toBe(epoch + 1);
    expect(store.read().readySource).toBeUndefined();
    expect(store.read().proposals.map(proposal => proposal.state)).toEqual(['superseded', 'superseded']);
  } finally {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not apply a legacy approval before the first tenant authority check settles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-upgrade-apply-race-'));
  const store = new ImprovementStore(dir, appId, () => 10);
  const readyCheck = { readiness: { state: 'ready' as const, checkedAt: 10 }, read: async () => ({ code: 0 }) };
  const seed = persistentRuntime(dir, cfg, async () => readyCheck);
  await seed.check();
  seed.stop();
  const epoch = store.read().configEpoch;
  store.transaction(state => {
    state.readyEpoch = epoch;
    state.readySource = 'local';
    store.addProposal(state, persistentProposal('approved', 'approved', epoch));
    return { value: undefined };
  });

  let entered = false;
  let release!: (check: typeof readyCheck) => void;
  const probe = new Promise<typeof readyCheck>(resolve => { release = resolve; });
  const runtime = persistentRuntime(dir, cfg, () => { entered = true; return probe; });
  let ticking: Promise<void> | undefined;
  try {
    ticking = runtime.tick();
    await vi.waitFor(() => expect(entered).toBe(true));
    expect(store.read().proposals[0]?.state).toBe('approved');
    release(readyCheck);
    await ticking;
    expect(store.read().proposals[0]?.state).toBe('superseded');
  } finally {
    release(readyCheck);
    if (ticking) await ticking;
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('releases a legacy expansion approval only after its retained user fallback is confirmed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-expansion-apply-gate-'));
  const store = new ImprovementStore(dir, appId, () => 10);
  const readyCheck = {
    readiness: { state: 'ready' as const, source: 'local' as const, checkedAt: 10 },
    read: async () => ({ code: 0 }), readChats: async () => ({ code: 0 }), readFallback: async () => ({ code: 0 }),
  };
  const seed = persistentRuntime(dir, expanded, async () => readyCheck);
  await seed.check();
  seed.stop();
  const epoch = store.read().configEpoch;
  store.transaction(state => {
    store.addProposal(state, persistentProposal('approved', 'approved', epoch));
    return { value: undefined };
  });

  let entered = false;
  let release!: (check: typeof readyCheck) => void;
  const probe = new Promise<typeof readyCheck>(resolve => { release = resolve; });
  const runtime = persistentRuntime(dir, expanded, () => { entered = true; return probe; });
  let checking: Promise<unknown> | undefined;
  try {
    checking = runtime.check();
    await vi.waitFor(() => expect(entered).toBe(true));
    runtime.processApplies();
    expect(store.read().proposals[0]?.state).toBe('approved');
    release(readyCheck);
    await checking;
    runtime.processApplies();
    expect(store.read().proposals[0]?.state).toBe('applied');
    expect(store.read()).toMatchObject({ configEpoch: epoch, readySource: 'local' });
  } finally {
    release(readyCheck);
    if (checking) await checking;
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('constructs conservatively with a malformed store so the existing tick error path can retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-malformed-store-'));
  const store = new ImprovementStore(dir, appId, () => 10);
  store.transaction(() => ({ value: undefined }));
  writeFileSync(store.path, '{"version":2,');
  let runtime: ReturnType<typeof persistentRuntime> | undefined;
  try {
    runtime = persistentRuntime(dir, cfg, async () => ({
      readiness: { state: 'ready', checkedAt: 10 }, read: async () => ({ code: 0 }),
    }));
    await expect(runtime.tick()).rejects.toThrow(SyntaxError);
  } finally {
    runtime?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('holds an approval while a later fallback-revocation probe is in flight', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-revocation-apply-race-'));
  let now = 10;
  const store = new ImprovementStore(dir, appId, () => now);
  const readyCheck = {
    readiness: { state: 'ready' as const, source: 'local' as const, checkedAt: now },
    read: async () => ({ code: 0 }), readChats: async () => ({ code: 0 }), readFallback: async () => ({ code: 0 }),
  };
  const revokedCheck = {
    readiness: { state: 'ready' as const, source: 'local' as const, checkedAt: now },
    read: async () => ({ code: 0 }), readChats: async () => ({ code: 0 }),
  };
  let credential: RuntimeCredential = async () => readyCheck;
  const runtime = persistentRuntime(dir, expanded, (...args) => credential(...args), () => now);
  let release!: (check: typeof revokedCheck) => void;
  const probe = new Promise<typeof revokedCheck>(resolve => { release = resolve; });
  let ticking: Promise<void> | undefined;
  try {
    await runtime.check();
    const epoch = store.read().configEpoch;
    store.transaction(state => {
      store.addProposal(state, persistentProposal('approved', 'approved', epoch));
      return { value: undefined };
    });

    now += 120_001;
    let entered = false;
    credential = () => { entered = true; return probe; };
    ticking = runtime.tick();
    await vi.waitFor(() => expect(entered).toBe(true));
    runtime.processApplies();
    expect(store.read().proposals[0]?.state).toBe('approved');
    release(revokedCheck);
    await ticking;
    expect(store.read().proposals[0]?.state).toBe('superseded');
  } finally {
    release(revokedCheck);
    if (ticking) await ticking;
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('holds an approval while a manual launch is waiting for the run lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-launch-lock-gate-'));
  const store = new ImprovementStore(dir, appId, () => 10);
  store.transaction(() => ({ value: undefined }));
  const readyCheck = {
    readiness: { state: 'ready' as const, source: 'local' as const, checkedAt: 10 },
    read: async () => ({ code: 0 }), readChats: async () => ({ code: 0 }), readFallback: async () => ({ code: 0 }),
  };
  const runtime = persistentRuntime(dir, expanded, async () => readyCheck);
  let releaseLock!: () => void;
  const lockGate = new Promise<void>(resolve => { releaseLock = resolve; });
  let lockEntered = false;
  const lock = withFileLock(store.path + '.run', async () => {
    lockEntered = true;
    await lockGate;
  });
  let launching: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(lockEntered).toBe(true));
    await runtime.check();
    const epoch = store.read().configEpoch;
    store.transaction(state => {
      store.addProposal(state, persistentProposal('approved', 'approved', epoch));
      return { value: undefined };
    });

    launching = runtime.run('locked-launch', owner);
    runtime.processApplies();
    const duringLock = store.read().proposals[0]?.state;
    expect(duringLock).toBe('approved');
    releaseLock();
    const outcome = await launching as { status?: string };
    await runtime.check();
    if (outcome.status === 'claimed') await vi.waitFor(() => expect(runtime.status(owner).run?.state).toBe('done'));
    await lock;
    runtime.processApplies();
    expect(store.read().proposals[0]?.state).toBe('applied');
  } finally {
    releaseLock();
    if (launching) await launching;
    await lock;
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
