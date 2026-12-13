import { expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { oncallAuthorizationDiagnostics } from '../src/services/oncall-improvement/authorization-diagnostics.js';
import { normalizeOncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';

const bot = { larkAppId: 'cli_fixture', larkAppSecret: 'secret' } as BotConfig;
const noConsole = async () => undefined;
const draft = normalizeOncallSelfImprovementConfig({ enabled: true, time: '18:00', timezone: 'UTC', teamRole: true, skillPaths: [] })!;

it('reports missing user scopes separately from tenant grants and gives console links', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: 'secret-token' }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { scopes: [
      { scope_name: 'im:message:readonly', scope_type: 'user', grant_status: 1 },
      { scope_name: 'im:message.group_msg:get_as_user', scope_type: 'tenant', grant_status: 1 },
      { scope_name: 'offline_access', scope_type: 'user', grant_status: 1 },
    ] } }));
  const result = await oncallAuthorizationDiagnostics(bot, draft, 'local', { fetcher, readConsole: noConsole });
  expect(result.appPermissions.status).toBe('missing');
  expect(result.appPermissions.scopes.map(s => [s.scope, s.status])).toEqual([
    ['im:message:readonly', 'granted'], ['im:message.group_msg:get_as_user', 'missing'], ['offline_access', 'granted'],
  ]);
  expect(result.appPermissions.scopes[1]?.url).toContain('token_type=user');
  expect(result.redirect.status).toBe('unknown');
  expect(result.publication.status).toBe('unknown');
  expect(JSON.stringify(result)).not.toContain('secret');
});

it('does not claim missing permissions when the readback fails or lacks identity type', async () => {
  const failed = vi.fn().mockRejectedValue(new Error('offline'));
  expect((await oncallAuthorizationDiagnostics(bot, draft, 'local', { fetcher: failed, readConsole: noConsole })).appPermissions.status).toBe('unknown');
  const ambiguous = vi.fn().mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: 'token' }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { scopes: [
      { scope_name: 'im:message:readonly', grant_status: 1 },
    ] } }));
  const result = await oncallAuthorizationDiagnostics(bot, draft, 'local', { fetcher: ambiguous, readConsole: noConsole });
  expect(result.appPermissions.scopes[0]?.status).toBe('unknown');
  const platform = await oncallAuthorizationDiagnostics(bot, draft, 'platform', { fetcher: failed, readConsole: noConsole });
  expect(platform.redirect.url).toBeNull();
  expect(platform.appPermissions.scopes.every(s => s.status === 'unknown' && s.url === null)).toBe(true);
});

it('distinguishes a drafted user permission from a missing redirect in console readback', async () => {
  const result = await oncallAuthorizationDiagnostics(bot, draft, 'local', {
    fetcher: vi.fn().mockRejectedValue(new Error('tenant API unavailable')),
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
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: 'token' }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { scopes: [
      { scope_name: 'im:chat:read', scope_type: 'tenant', grant_status: 1 },
      { scope_name: 'im:chat', scope_type: 'user', grant_status: 2 },
    ] } }));
  const result = await oncallAuthorizationDiagnostics(bot, expanded, 'local', { fetcher, readConsole: noConsole });
  expect(result.appPermissions.scopes.find(s => s.scope === 'im:chat:read')?.status).toBe('granted');
  const fromConsole = await oncallAuthorizationDiagnostics(bot, expanded, 'local', {
    fetcher: vi.fn().mockRejectedValue(new Error('unavailable')),
    readConsole: async () => ({ redirects: null, publication: 'published',
      scopes: [{ id: 'full-chat', name: 'im:chat', bucket: 'user', userStatus: 5 }] }),
  });
  expect(fromConsole.appPermissions.scopes.find(s => s.scope === 'im:chat:read')?.status).toBe('granted');
});

it('distinguishes permissions needed only by follow from the active review scope', async () => {
  const follow = { ...bot, ownerGroupFollow: { enabled: true } };
  const options = { readConsole: noConsole, fetcher: vi.fn(async (url: string | URL | Request) =>
    String(url).endsWith('/internal') ? Response.json({ code: 0, tenant_access_token: 'fixture' })
      : Response.json({ code: 0, data: { scopes: [] } })) };
  const bound = await oncallAuthorizationDiagnostics(follow, draft, 'local', options);
  expect(bound.appPermissions.scopes.filter(s => s.followOnly && s.status === 'missing').map(s => s.scope))
    .toEqual(['im:chat:read', 'im:chat.members:write_only']);
  const expanded = await oncallAuthorizationDiagnostics(follow, { ...draft, expansion: { kind: 'all' } }, 'local', options);
  expect(expanded.appPermissions.scopes.filter(s => s.followOnly).map(s => s.scope)).toEqual(['im:chat.members:write_only']);
});
