import { expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { oncallAuthorizationDiagnostics } from '../src/services/oncall-improvement/authorization-diagnostics.js';
import { normalizeOncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';

const bot = { larkAppId: 'cli_fixture', larkAppSecret: 'secret' } as BotConfig;
const noConsole = async () => undefined;
const draft = normalizeOncallSelfImprovementConfig({ enabled: true, time: '18:00', timezone: 'UTC', teamRole: true, skillPaths: [] })!;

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
  { scope_name: 'im:message:readonly', scope_type: 'user', grant_status: 1 },
  { scope_name: 'im:message.group_msg:get_as_user', scope_type: 'tenant', grant_status: 1 },
  { scope_name: 'offline_access', scope_type: 'user', grant_status: 1 },
] } };

it('reports missing user scopes separately from tenant grants and gives console links', async () => {
  const executor = executorStub(grantedRows);
  const result = await oncallAuthorizationDiagnostics(bot, draft, 'local', { ...executor, readConsole: noConsole });
  expect(result.appPermissions.status).toBe('missing');
  expect(result.appPermissions.scopes.map(s => [s.scope, s.status])).toEqual([
    ['im:message:readonly', 'granted'], ['im:message.group_msg:get_as_user', 'missing'], ['offline_access', 'granted'],
  ]);
  expect(result.appPermissions.scopes[1]?.url).toContain('token_type=user');
  expect(result.redirect.status).toBe('unknown');
  expect(result.publication.status).toBe('unknown');
  expect(executor.requestJson).toHaveBeenCalledWith(expect.objectContaining({ path: '/open-apis/application/v6/scopes' }));
  expect(JSON.stringify(result)).not.toContain('secret');
});

it.each([
  ['direct', bot],
  ['client assertion', { ...bot, clientAssertion: { command: 'fixture-assertion' } } as BotConfig],
  ['hosted', { ...bot, larkAppSecret: '', larkTransport: {
    mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef: '/private/hosted.json',
  } } as BotConfig],
])('uses the credential-aware request executor for %s identities', async (_kind, identity) => {
  const executor = executorStub(grantedRows);
  const result = await oncallAuthorizationDiagnostics(identity, draft, 'local', { ...executor, readConsole: noConsole });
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
});

it('does not claim missing permissions when the readback fails or lacks identity type', async () => {
  const failed = executorStub(grantedRows, new Error('offline'));
  expect((await oncallAuthorizationDiagnostics(bot, draft, 'local', { ...failed, readConsole: noConsole })).appPermissions.status).toBe('unknown');
  const ambiguous = executorStub({ code: 0, data: { scopes: [
    { scope_name: 'im:message:readonly', grant_status: 1 },
  ] } });
  const result = await oncallAuthorizationDiagnostics(bot, draft, 'local', { ...ambiguous, readConsole: noConsole });
  expect(result.appPermissions.scopes[0]?.status).toBe('unknown');
  const platform = await oncallAuthorizationDiagnostics(bot, draft, 'platform', { ...failed, readConsole: noConsole });
  expect(platform.redirect.url).toBeNull();
  expect(platform.appPermissions.scopes.every(s => s.status === 'unknown' && s.url === null)).toBe(true);
});

it('distinguishes a drafted user permission from a missing redirect in console readback', async () => {
  const result = await oncallAuthorizationDiagnostics(bot, draft, 'local', {
    ...executorStub(grantedRows, new Error('tenant API unavailable')),
    readConsole: async () => ({
      redirects: [], publication: 'in_review', scopes: [
        { id: 'scope-1', name: 'im:message:readonly', userStatus: 5, tenantStatus: 0 },
        { id: 'scope-2', name: 'im:message.group_msg:get_as_user', userStatus: 3, tenantStatus: 5 },
        { id: 'scope-3', name: 'offline_access', userStatus: 5 },
      ],
    }),
  });
  expect(result.appPermissions.status).toBe('pending_publication');
  expect(result.appPermissions.scopes[1]?.status).toBe('pending_publication');
  expect(result.redirect.status).toBe('missing');
  expect(result.publication.status).toBe('in_review');
});

it('accepts the user im:chat grant as satisfying im:chat:read', async () => {
  const expanded = { ...draft, expansion: { kind: 'all' as const } };
  const executor = executorStub({ code: 0, data: { scopes: [
    { scope_name: 'im:chat:read', scope_type: 'tenant', grant_status: 1 },
    { scope_name: 'im:chat', scope_type: 'user', grant_status: 2 },
  ] } });
  const result = await oncallAuthorizationDiagnostics(bot, expanded, 'local', { ...executor, readConsole: noConsole });
  expect(result.appPermissions.scopes.find(s => s.scope === 'im:chat:read')?.status).toBe('granted');
  const fromConsole = await oncallAuthorizationDiagnostics(bot, expanded, 'local', {
    ...executorStub(grantedRows, new Error('unavailable')),
    readConsole: async () => ({ redirects: null, publication: 'published',
      scopes: [{ id: 'full-chat', name: 'im:chat', bucket: 'user', userStatus: 5 }] }),
  });
  expect(fromConsole.appPermissions.scopes.find(s => s.scope === 'im:chat:read')?.status).toBe('granted');
});

it('distinguishes permissions needed only by follow from the active review scope', async () => {
  const follow = { ...bot, ownerGroupFollow: { enabled: true } };
  const options = { readConsole: noConsole, ...executorStub({ code: 0, data: { scopes: [] } }) };
  const bound = await oncallAuthorizationDiagnostics(follow, draft, 'local', options);
  expect(bound.appPermissions.scopes.filter(s => s.followOnly && s.status === 'missing').map(s => s.scope))
    .toEqual(['im:chat:read', 'im:chat.members:write_only']);
  const expanded = await oncallAuthorizationDiagnostics(follow, { ...draft, expansion: { kind: 'all' } }, 'local', options);
  expect(expanded.appPermissions.scopes.filter(s => s.followOnly).map(s => s.scope)).toEqual(['im:chat.members:write_only']);
});
