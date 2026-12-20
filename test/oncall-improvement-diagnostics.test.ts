import { expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { oncallAuthorizationDiagnostics } from '../src/services/oncall-improvement/authorization-diagnostics.js';
import { normalizeOncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';
import { canAuthorizeDraft } from '../src/services/oncall-improvement/runtime.js';

const bot = { larkAppId: 'cli_fixture', larkAppSecret: 'secret' } as BotConfig;
const noConsole = async () => undefined;
const draft = normalizeOncallSelfImprovementConfig({ enabled: true, time: '18:00', timezone: 'UTC', teamRole: true, skillPaths: [] })!;
const expanded = { ...draft, expansion: { kind: 'all' as const } };

function executorStub(response: unknown, preparation: { ok: true } | Error = { ok: true }) {
  const prepare = vi.fn(async () => {
    if (preparation instanceof Error) throw preparation;
    return preparation;
  });
  const requestJson = vi.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  const createExecutor = vi.fn(() => ({ prepare, requestJson })) as any;
  return { createExecutor, prepare, requestJson };
}

const grantedRows = { code: 0, data: { scopes: [
  { scope_name: 'im:message.group_msg', scope_type: 'tenant', grant_status: 1 },
] } };

it('checks only the tenant history scope for a bound-only review and never displays owner scopes', async () => {
  const executor = executorStub(grantedRows);
  const result = await oncallAuthorizationDiagnostics(bot, draft, undefined, { ...executor, readConsole: noConsole });
  expect(result.appPermissions.status).toBe('granted');
  expect(result.appPermissions.scopes.map(s => [s.scope, s.status])).toEqual([['im:message.group_msg', 'granted']]);
  expect(result.appPermissions.scopes[0]?.url).toContain('token_type=tenant');
  expect(result.userPermissions).toEqual({ status: 'granted', scopes: [] });
  expect(result.redirect.url).toBeNull();
  expect(JSON.stringify(result)).not.toContain('get_as_user');
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(executor.requestJson).toHaveBeenCalledWith(expect.objectContaining({ path: '/open-apis/application/v6/scopes' }));
});

it.each([
  ['direct', bot],
  ['client assertion', { ...bot, clientAssertion: { command: 'fixture-assertion' } } as BotConfig],
  ['hosted', { ...bot, larkAppSecret: '', larkTransport: {
    mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef: '/private/hosted.json',
  } } as BotConfig],
])('uses the credential-aware request executor for %s identities', async (_kind, identity) => {
  const executor = executorStub(grantedRows);
  const readConsole = vi.fn(noConsole);
  const result = await oncallAuthorizationDiagnostics(identity, draft, 'local', { ...executor, readConsole });
  expect(result.appPermissions.scopes[0]?.status).toBe('granted');
  expect(executor.createExecutor).toHaveBeenCalledWith({
    appId: identity.larkAppId,
    appSecret: identity.larkAppSecret,
    brand: 'feishu',
    openApiBaseUrl: undefined,
    clientAssertion: identity.clientAssertion,
    larkTransport: identity.larkTransport,
  });
  expect(executor.prepare).toHaveBeenCalledOnce();
  if (identity.larkTransport?.mode === 'hosted') expect(readConsole).not.toHaveBeenCalled();
});

it('does not claim missing app permissions when readback fails or lacks identity type', async () => {
  const failed = executorStub(grantedRows, new Error('offline'));
  expect((await oncallAuthorizationDiagnostics(bot, draft, 'local', { ...failed, readConsole: noConsole })).appPermissions.status).toBe('unknown');
  const ambiguous = executorStub({ code: 0, data: { scopes: [
    { scope_name: 'im:message.group_msg', grant_status: 1 },
  ] } });
  const result = await oncallAuthorizationDiagnostics(bot, draft, 'local', { ...ambiguous, readConsole: noConsole });
  expect(result.appPermissions.scopes[0]?.status).toBe('unknown');
  const platform = await oncallAuthorizationDiagnostics(bot, expanded, 'platform', { ...failed, readConsole: noConsole });
  expect(platform.redirect.url).toBeNull();
  expect(platform.userPermissions.scopes.every(s => s.status === 'unknown' && s.url === null)).toBe(true);
});

it('keeps platform user authorization actionable instead of inferring it from the bound app user bucket', async () => {
  const executor = executorStub({ code: 0, data: { scopes: [
    { scope_name: 'im:message.group_msg', scope_type: 'tenant', grant_status: 1 },
    { scope_name: 'im:chat:read', scope_type: 'tenant', grant_status: 1 },
  ] } });
  const result = await oncallAuthorizationDiagnostics(bot, expanded, 'platform', { ...executor, readConsole: noConsole });
  expect(result.appPermissions.status).toBe('granted');
  // Platform grants belong to a different Feishu application. Bound-app rows
  // cannot prove either the presence or absence of the platform user's grant.
  expect(result.userPermissions.status).toBe('unknown');
  expect(result.userPermissions.scopes.map(scope => [scope.scope, scope.status])).toEqual([
    ['im:chat:read', 'unknown'], ['offline_access', 'unknown'],
  ]);
  expect(canAuthorizeDraft({ state: 'user_authorization_required', source: 'platform', checkedAt: 10 }, result)).toBe(true);
});

it('separates a drafted tenant permission from owner grants and a missing redirect', async () => {
  const result = await oncallAuthorizationDiagnostics(bot, expanded, 'local', {
    ...executorStub(grantedRows, new Error('tenant API unavailable')),
    readConsole: async () => ({
      redirects: [], publication: 'in_review', scopes: [
        { id: 'scope-1', name: 'im:message.group_msg', tenantStatus: 3, userStatus: 0 },
        { id: 'scope-2', name: 'im:chat:read', bucket: 'user', userStatus: 5 },
        { id: 'scope-3', name: 'offline_access', bucket: 'user', userStatus: 5 },
      ],
    }),
  });
  expect(result.appPermissions.status).toBe('pending_publication');
  expect(result.appPermissions.scopes[0]?.status).toBe('pending_publication');
  expect(result.userPermissions.status).toBe('granted');
  expect(result.redirect.status).toBe('missing');
  expect(result.publication.status).toBe('in_review');
});

it('accepts the user im:chat grant as satisfying im:chat:read without treating it as a tenant grant', async () => {
  const executor = executorStub({ code: 0, data: { scopes: [
    { scope_name: 'im:message.group_msg', scope_type: 'tenant', grant_status: 1 },
    { scope_name: 'im:chat:read', scope_type: 'tenant', grant_status: 1 },
    { scope_name: 'im:chat', scope_type: 'user', grant_status: 2 },
    { scope_name: 'offline_access', scope_type: 'user', grant_status: 1 },
  ] } });
  const result = await oncallAuthorizationDiagnostics(bot, expanded, 'local', { ...executor, readConsole: noConsole });
  expect(result.userPermissions.scopes.find(s => s.scope === 'im:chat:read')?.status).toBe('granted');
  expect(result.appPermissions.scopes.map(s => s.scope)).toEqual(['im:message.group_msg']);
  const fromConsole = await oncallAuthorizationDiagnostics(bot, expanded, 'local', {
    ...executorStub(grantedRows, new Error('unavailable')),
    readConsole: async () => ({ redirects: null, publication: 'published', scopes: [
      { id: 'full-chat', name: 'im:chat', bucket: 'user', userStatus: 5 },
      { id: 'offline', name: 'offline_access', bucket: 'user', userStatus: 5 },
    ] }),
  });
  expect(fromConsole.userPermissions.scopes.find(s => s.scope === 'im:chat:read')?.status).toBe('granted');
});

it('distinguishes permissions needed only by follow from the active review scope', async () => {
  const follow = { ...bot, ownerGroupFollow: { enabled: true } };
  const options = { readConsole: noConsole, ...executorStub(grantedRows) };
  const bound = await oncallAuthorizationDiagnostics(follow, draft, 'local', options);
  expect(bound.appPermissions.status).toBe('granted');
  expect(bound.userPermissions.scopes.filter(s => s.followOnly && s.status === 'missing').map(s => s.scope))
    .toEqual(['im:chat:read', 'im:chat.members:write_only', 'offline_access']);
  const all = await oncallAuthorizationDiagnostics(follow, expanded, 'local', options);
  expect(all.userPermissions.scopes.filter(s => s.followOnly).map(s => s.scope)).toEqual(['im:chat.members:write_only']);
  expect(all.userPermissions.scopes.filter(s => !s.followOnly).map(s => s.scope)).toEqual(['im:chat:read', 'offline_access']);
});
