import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { checkOncallImprovementCredential, createOncallImprovementRuntime } from '../src/services/oncall-improvement/runtime.js';
import { normalizeOncallSelfImprovementConfig, requiredScopes } from '../src/services/oncall-improvement/policy.js';
import type { BotConfig } from '../src/bot-registry.js';
import type { BoundLarkUserCredential } from '../src/core/lark-tool-platform-credential.js';
import * as platformAuthorization from '../src/core/platform-authorization-request.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';

const appId = 'cli_fixture';
const owner = 'ou_fixture';
const bot = { larkAppId: appId, larkAppSecret: 'fixture' } as BotConfig;
const cfg = normalizeOncallSelfImprovementConfig({
  enabled: true, time: '09:00', timezone: 'UTC', teamRole: true, skillPaths: [],
})!;
const signal = new AbortController().signal;
const readyScopes = requiredScopes(cfg);

it('fails closed when a local token lacks a scope even though it is valid for other APIs', async () => {
  const local = vi.fn(async () => ({ accessToken: 'fixture', scopes: readyScopes.filter(s => s !== 'im:message.group_msg:get_as_user') }));
  const resolve: NonNullable<Parameters<typeof checkOncallImprovementCredential>[6]>['resolve'] = async input => {
    expect(await input.botAppToken(input.openId)).toBeNull();
    return { ok: false, reason: 'bot_app_missing' };
  };
  const fetch = vi.fn();
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10, { local, resolve, fetch });
  expect(local).toHaveBeenCalledWith(appId, bot.larkAppSecret, 'feishu', owner, signal);
  expect(result.readiness).toMatchObject({ source: 'local', state: 'user_authorization_required', missingScopes: ['im:message.group_msg:get_as_user'] });
  expect(result.read).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('does not throw when a stored scope is an inherited property name like __proto__', async () => {
  // The shared scope predicate used to index a plain alias object; a corrupt
  // scope row containing __proto__ read Object.prototype and threw before the
  // credential resolver ran. The read-only check must fail closed, not crash.
  const local = vi.fn(async () => ({ accessToken: 'fixture', scopes: ['__proto__', 'constructor', 'toString'] }));
  const resolve: NonNullable<Parameters<typeof checkOncallImprovementCredential>[6]>['resolve'] = async () => ({ ok: false, reason: 'bot_app_missing' });
  const fetch = vi.fn();
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 12, { local, resolve, fetch });
  expect(result.readiness.state).toBe('user_authorization_required');
  // No required scope is satisfied by the inherited-key garbage, and the call
  // reached the normal missing-scope result instead of throwing.
  expect(result.readiness.missingScopes).toEqual(readyScopes);
  expect(fetch).not.toHaveBeenCalled();
});

it('distinguishes local app permissions from an OAuth grant and verifies a one-message read', async () => {
  const local = vi.fn(async () => ({ accessToken: 'fixture', scopes: readyScopes }));
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = vi.fn(async (_url: unknown) => Response.json({ code: 99991672 }));
  const denied = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10, { local, resolve, fetch });
  expect(denied.readiness.state).toBe('app_permissions_required');
  fetch.mockResolvedValue(Response.json({ code: 0, data: { items: [], has_more: false } }));
  const allowed = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 11, { local, resolve, fetch });
  expect(allowed.readiness.state).toBe('ready');
  const probe = new URL(String(fetch.mock.lastCall?.[0]));
  expect(probe.searchParams.get('page_size')).toBe('1');
  expect(probe.searchParams.get('container_id')).toBe('oc_fixture');
});

it('reports no Oncall groups after checking the base grant and makes no Feishu IM request', async () => {
  const local = async () => ({ accessToken: 'fixture', scopes: readyScopes });
  const resolve: NonNullable<Parameters<typeof checkOncallImprovementCredential>[6]>['resolve'] = async input => {
    const credential = await input.botAppToken(input.openId);
    return credential ? { ok: true, appId, credential } : { ok: false, reason: 'bot_app_missing' };
  };
  const fetch = vi.fn();
  const result = await checkOncallImprovementCredential(bot, owner, [], cfg, signal, 10, { local, resolve, fetch });
  expect(result.readiness).toMatchObject({ state: 'no_oncall_groups', source: 'local' });
  expect(result.read).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('lets the owner explicitly reauthorize without an Oncall group after app checks pass', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-draft-reauthorize-'));
  let appStatus: 'granted' | 'missing' = 'missing';
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => ({ ...bot, defaultOncall: { enabled: true, workingDir: dir } }),
    owner: () => owner, groups: () => [], sessions: () => [], now: () => 10,
    credential: async () => ({ readiness: { state: 'no_oncall_groups', source: 'local', checkedAt: 10 } }),
    diagnostics: async () => ({
      appPermissions: { status: appStatus, scopes: [] },
      redirect: { status: 'configured', url: 'http://127.0.0.1:9768/callback', settingsUrl: null },
      publication: { status: 'published' },
    }),
    collect: async () => ({ coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [] }),
    analyzer: () => ({ analyze: async () => '[]' }), notify: async () => 'om_fixture',
  });
  try {
    const blocked = await runtime.authorizeDraft(cfg);
    expect(blocked.canAuthorize).toBe(false);
    expect(blocked).not.toHaveProperty('authUrl');

    appStatus = 'granted';
    const reauthorization = await runtime.authorizeDraft(cfg);
    expect(reauthorization).toMatchObject({ readiness: { state: 'no_oncall_groups' }, canAuthorize: true });
    expect(reauthorization).toHaveProperty('authUrl');
    if (!('authUrl' in reauthorization) || !reauthorization.authUrl) throw new Error('Expected an authorization URL');
    const url = new URL(reauthorization.authUrl);
    expect(url.searchParams.get('client_id')).toBe(appId);
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(expect.arrayContaining(readyScopes));
    expect(url.searchParams.get('scope')?.split(' ')).not.toContain('im:chat:read');
  } finally {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('falls back to the Bot app for an auto draft when the platform rejects a required scope', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-draft-scope-fallback-'));
  const ask = vi.spyOn(platformAuthorization, 'askPlatformToAuthorize').mockResolvedValue({
    kind: 'scope_not_enabled', notEnabledScopes: ['im:message.group_msg:get_as_user'],
  });
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => ({ ...bot, defaultOncall: { enabled: true, workingDir: dir },
      triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, capabilities: ['lark-user'], credentialSource: 'auto' }) }),
    owner: () => owner, groups: () => [], sessions: () => [], now: () => 10,
    credential: async () => ({ readiness: { state: 'no_oncall_groups', source: 'platform', checkedAt: 10,
      authorizeUrl: 'https://platform.example.test/credentials' } }),
    diagnostics: async () => ({
      appPermissions: { status: 'granted', scopes: [] },
      redirect: { status: 'configured', url: 'http://127.0.0.1:9768/callback', settingsUrl: null },
      publication: { status: 'published' },
    }),
    collect: async () => ({ coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [] }),
    analyzer: () => ({ analyze: async () => '[]' }), notify: async () => 'om_fixture',
  });
  try {
    const result = await runtime.authorizeDraft(cfg);
    if (!('authUrl' in result) || !result.authUrl) throw new Error('Expected local Bot OAuth');
    const url = new URL(result.authUrl);
    expect(url.searchParams.get('client_id')).toBe(appId);
    expect(url.searchParams.get('scope')?.split(' ')).toContain('im:message.group_msg:get_as_user');
    expect(ask).toHaveBeenCalledOnce();
    expect(result).not.toHaveProperty('delivery');
  } finally {
    runtime.stop();
    ask.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('requires a group-list grant when the draft switches to all groups', async () => {
  const settings = normalizeOncallSelfImprovementConfig({ ...cfg, expansion: { kind: 'all' } })!;
  const local = async () => ({ accessToken: 'fixture', scopes: readyScopes });
  const resolve: NonNullable<Parameters<typeof checkOncallImprovementCredential>[6]>['resolve'] = async input => {
    const credential = await input.botAppToken(input.openId);
    return credential ? { ok: true, appId, credential } : { ok: false, reason: 'bot_app_missing' };
  };
  const fetch = vi.fn();
  const result = await checkOncallImprovementCredential(bot, owner, [], settings, signal, 10, { local, resolve, fetch });
  expect(result.readiness).toMatchObject({ state: 'user_authorization_required', missingScopes: ['im:chat:read'] });
  expect(fetch).not.toHaveBeenCalled();
});

it('distinguishes an empty owner group list from unreadable history', async () => {
  const settings = normalizeOncallSelfImprovementConfig({ ...cfg, expansion: { kind: 'all' } })!;
  const local = async () => ({ accessToken: 'fixture', scopes: requiredScopes(settings) });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = vi.fn(async (url: string | URL | Request) => {
    expect(new URL(String(url)).pathname).toBe('/open-apis/im/v1/chats');
    return Response.json({ code: 0, data: { items: [], has_more: false } });
  });
  const result = await checkOncallImprovementCredential(bot, owner, [], settings, signal, 10, { local, resolve, fetch });
  expect(result.readiness.state).toBe('no_expansion_groups');
  expect(result.read).toBeUndefined();
  expect(fetch).toHaveBeenCalledOnce();
});

it.each([99991668, 99991676, 99991677, 99991679, 230027])('offers owner reauthorization when the history API rejects the grant with code %s', async code => {
  const local = async () => ({ accessToken: 'fixture', scopes: readyScopes });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = async () => Response.json({ code }, { status: 400 });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10, { local, resolve, fetch });
  expect(result.readiness).toMatchObject({ state: 'user_authorization_required', larkCode: code });
  expect(result.read).toBeUndefined();
});

it('treats an inaccessible chat as a history failure after a real probe', async () => {
  const local = async () => ({ accessToken: 'fixture', scopes: readyScopes });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = async () => Response.json({ code: 230002 }, { status: 400 });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10, { local, resolve, fetch });
  expect(result.readiness).toMatchObject({ state: 'group_history_unavailable', larkCode: 230002 });
  expect(result.read).toBeUndefined();
});

it.each([99991661, 99991663])('treats history probe response %s as transient instead of requesting authorization', async code => {
  const local = async () => ({ accessToken: 'fixture', scopes: readyScopes });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = async () => Response.json({ code });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10, { local, resolve, fetch });
  expect(result.readiness).toMatchObject({ state: 'temporarily_unavailable', source: 'local' });
  expect(result.readiness.missingScopes).toBeUndefined();
});

it('uses the platform issuer and marks a read denial as a scope requirement', async () => {
  const settings = { ...cfg, expansion: { kind: 'rules' as const, rules: {
    includeRules: [{ field: 'name' as const, op: 'contains' as const, pattern: 'Duty' }],
  } } };
  const local = async () => null;
  const resolve = async (): Promise<BoundLarkUserCredential> =>
    ({ ok: true, appId: 'cli_platform_fixture', credential: 'platform-fixture', issuer: 'platform' });
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer platform-fixture');
    return Response.json({ code: 99991679 });
  });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], settings, signal, 10, { local, resolve, fetch });
  expect(result.readiness).toMatchObject({ source: 'platform', state: 'user_authorization_required' });
  expect(result.readiness.missingScopes).toContain('im:chat:read');
  expect(fetch.mock.calls.some(([url]) => /\/im\/v1\/chats\?/.test(String(url)))).toBe(true);
  expect(result.read).toBeUndefined();
});

it('reaches a readable Oncall chat after three history denials and skips duplicate candidates', async () => {
  const groups = ['oc_denied1', 'oc_denied2', 'oc_denied3', 'oc_readable'];
  const local = async () => ({ accessToken: 'fixture', scopes: readyScopes });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = vi.fn(async (url: string | URL | Request) => {
    const chat = new URL(String(url)).searchParams.get('container_id');
    return Response.json(chat === groups[3] ? { code: 0, data: { items: [] } } : { code: 230002 });
  });
  const result = await checkOncallImprovementCredential(bot, owner, [groups[0]!, ...groups], cfg, signal, 10, { local, resolve, fetch });
  expect(result.readiness.state).toBe('ready');
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('container_id'))).toEqual(groups);
});

it('matches and probes owner expansion chats on later listing pages', async () => {
  const settings = normalizeOncallSelfImprovementConfig({ ...cfg, expansion: { kind: 'rules', rules: {
    includeRules: [{ field: 'name', op: 'contains', pattern: 'Duty' }],
  } } })!;
  const local = async () => ({ accessToken: 'fixture', scopes: requiredScopes(settings) });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = vi.fn(async (requested: string | URL | Request) => {
    const url = new URL(String(requested));
    const container = url.searchParams.get('container_id');
    if (container) return Response.json(container === 'oc_later' ? { code: 0, data: { items: [] } } : { code: 230002 });
    return Response.json({ code: 0, data: url.searchParams.get('page_token') === 'more'
      ? { items: [{ chat_id: 'oc_later', name: 'Second duty chat' }], has_more: false }
      : { items: [{ chat_id: 'oc_first', name: 'First duty chat' }], has_more: true, page_token: 'more' } });
  });
  const result = await checkOncallImprovementCredential(bot, owner, [], settings, signal, 10, { local, resolve, fetch });
  expect(result.readiness.state).toBe('ready');
  expect(fetch.mock.calls.map(([url]) => {
    const query = new URL(String(url)).searchParams;
    return query.get('container_id') ?? query.get('page_token');
  })).toEqual([null, 'more', 'oc_first', 'oc_later']);
});

it('bounds readiness history probes even when expansion lists many candidates', async () => {
  const settings = normalizeOncallSelfImprovementConfig({ ...cfg, expansion: { kind: 'all' } })!;
  const local = async () => ({ accessToken: 'fixture', scopes: requiredScopes(settings) });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const candidates = Array.from({ length: 40 }, (_, index) => `oc_candidate_${index}`);
  const fetch = vi.fn(async (requested: string | URL | Request) => {
    const url = new URL(String(requested));
    if (url.searchParams.get('container_id')) return Response.json({ code: 230002 });
    return Response.json({ code: 0, data: { items: candidates.map(chat_id => ({ chat_id })), has_more: false } });
  });
  const result = await checkOncallImprovementCredential(bot, owner, [], settings, signal, 10, { local, resolve, fetch });
  expect(result.readiness.state).toBe('group_history_unavailable');
  const probes = fetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('container_id')).filter(Boolean);
  expect(probes).toEqual(candidates.slice(0, 24));
});

it('checks explicit platform scopes before reporting an empty group list', async () => {
  const fetch = vi.fn();
  const result = await checkOncallImprovementCredential(bot, owner, [], cfg, signal, 10, {
    local: async () => null, fetch,
    resolve: async () => ({ ok: true, appId, credential: 'fixture', issuer: 'platform', grantedScopes: ['offline_access'] }),
  });
  expect(result.readiness.state).toBe('user_authorization_required');
  expect(result.readiness.missingScopes).toContain('im:message:readonly');
  expect(fetch).not.toHaveBeenCalled();
});

function scheduledFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-draft-schedule-'));
  const due = Date.parse('2026-07-14T09:00:00Z');
  const state = { now: due - 60_000, groups: [] as string[], hold: undefined as Promise<void> | undefined };
  const current = { ...bot, defaultOncall: { enabled: true, workingDir: dir, since: state.now },
    oncallSelfImprovement: cfg, ownerGroupFollow: { enabled: true } };
  const fetch = vi.fn(async () => Response.json({ code: 0, data: { items: [], has_more: false } }));
  const local = vi.fn(async () => {
    await state.hold;
    return { accessToken: 'fixture', scopes: [...readyScopes, 'im:chat:read'] };
  });
  const collect = vi.fn(async () => ({
    coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [],
  }));
  const runtime = createOncallImprovementRuntime(appId, dir, {
    bot: () => current, owner: () => owner, groups: () => state.groups, sessions: () => [], now: () => state.now,
    credential: (b, o, groups, settings, signal, at, _, mode) => checkOncallImprovementCredential(b, o, groups, settings, signal, at, {
      local, resolve: async () => ({ ok: true, appId, credential: 'fixture' }), fetch,
    }, mode),
    diagnostics: async () => ({
      appPermissions: { status: 'granted', scopes: [] },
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

it('requests both grants without listing groups or reading history, only while follow is enabled', async () => {
  const f = scheduledFixture();
  try {
    f.state.groups = ['oc_fixture'];
    const expanded = { ...cfg, expansion: { kind: 'all' as const } };
    for (const result of [await f.runtime.authorizeDraft(expanded), await f.runtime.requestAuthorization()]) {
      if (!('authUrl' in result) || !result.authUrl) throw new Error('Expected consent');
      const scopes = new URL(result.authUrl).searchParams.get('scope')!.split(' ');
      expect(scopes).toEqual(expect.arrayContaining([...readyScopes, 'im:chat:read', 'im:chat.members:write_only']));
      expect(scopes.filter(scope => scope === 'im:chat:read')).toHaveLength(1);
    }
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await f.runtime.check()).toMatchObject({ state: 'ready', missingFollowScopes: ['im:chat.members:write_only'] });
    f.current.ownerGroupFollow.enabled = false;
    const result = await f.runtime.authorizeDraft(expanded);
    if (!('authUrl' in result) || !result.authUrl) throw new Error('Expected consent');
    expect(new URL(result.authUrl).searchParams.get('scope')!.split(' ')).not.toContain('im:chat.members:write_only');
  } finally { f.dispose(); }
});

it('keeps the daily slot open with no groups and runs once after binding', async () => {
  const f = scheduledFixture();
  try {
    await f.runtime.tick();
    f.state.now = f.due;
    await f.runtime.tick();
    await vi.waitFor(() => expect(f.runtime.status(owner).readiness?.checkedAt).toBe(f.due));
    expect(f.runtime.status(owner).run).toBeNull();
    await f.runtime.tick();
    expect(f.local).toHaveBeenCalledTimes(2);
    f.state.groups = ['oc_fixture'];
    f.state.now += 5000;
    await Promise.all(Array.from({ length: 10 }, () => f.runtime.tick()));
    await vi.waitFor(() => expect(f.runtime.status(owner).run?.state).toBe('done'));
    await f.runtime.tick();
    expect(f.collect).toHaveBeenCalledOnce();
  } finally { f.dispose(); }
});

it.each(['unbind', 'replace and restore'])('discards an obsolete admission probe on %s', async change => {
  const f = scheduledFixture();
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
    await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(change === 'unbind' ? 1 : 2));
    await vi.waitFor(async () => expect((await f.runtime.run('observer', 'ou_else')).status).toBe('paused'));
    expect(f.runtime.status(owner).run).toBeNull();
    expect(f.collect).not.toHaveBeenCalled();
  } finally { f.dispose(); }
});

it('does not mistake a resource-level 403 business code for a missing user grant', async () => {
  const local = async () => ({ accessToken: 'fixture', scopes: readyScopes });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = async () => Response.json({ code: 230002, msg: 'bot not in chat' }, { status: 403 });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10, { local, resolve, fetch });
  expect(result.readiness).toMatchObject({ state: 'group_history_unavailable', larkCode: 230002 });
  expect(result.read).toBeUndefined();
});

it('fails closed to user reauthorization on a bare 403 with no business code', async () => {
  const local = async () => ({ accessToken: 'fixture', scopes: readyScopes });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = async () => new Response('', { status: 403 });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10, { local, resolve, fetch });
  expect(result.readiness.state).toBe('user_authorization_required');
});

it('keeps HTTP 401 as a dead user credential even when a resource code is present', async () => {
  const local = async () => ({ accessToken: 'fixture', scopes: readyScopes });
  const resolve = async (): Promise<BoundLarkUserCredential> => ({ ok: true, appId, credential: 'fixture' });
  const fetch = async () => Response.json({ code: 230002 }, { status: 401 });
  const result = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10, { local, resolve, fetch });
  expect(result.readiness.state).toBe('user_authorization_required');
});

it('gives an automatic launch its own long-lived probe instead of joining an aborting check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-f1-'));
  const due = Date.parse('2026-07-14T09:00:00Z');
  const state = { now: due - 60_000 };
  let rejectShort!: (error: unknown) => void;
  const shortProbe = new Promise<unknown>((_resolve, reject) => { rejectShort = reject; });
  const readyCheck = {
    readiness: { state: 'ready', source: 'local', checkedAt: due },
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
      appPermissions: { status: 'granted', scopes: [] },
      redirect: { status: 'configured', url: null, settingsUrl: null }, publication: { status: 'published' },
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
