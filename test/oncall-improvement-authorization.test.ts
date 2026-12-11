import { expect, it, vi } from 'vitest';
import { checkOncallImprovementCredential } from '../src/services/oncall-improvement/runtime.js';
import { normalizeOncallSelfImprovementConfig, requiredScopes } from '../src/services/oncall-improvement/policy.js';
import type { BotConfig } from '../src/bot-registry.js';
import type { BoundLarkUserCredential } from '../src/core/lark-tool-platform-credential.js';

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
  const fetch = vi.fn(async (_url: unknown) => Response.json({ code: 99991679 }));
  const denied = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 10, { local, resolve, fetch });
  expect(denied.readiness.state).toBe('app_permissions_required');
  fetch.mockResolvedValue(Response.json({ code: 0, data: { items: [], has_more: false } }));
  const allowed = await checkOncallImprovementCredential(bot, owner, ['oc_fixture'], cfg, signal, 11, { local, resolve, fetch });
  expect(allowed.readiness.state).toBe('ready');
  const probe = new URL(String(fetch.mock.lastCall?.[0]));
  expect(probe.searchParams.get('page_size')).toBe('1');
  expect(probe.searchParams.get('container_id')).toBe('oc_fixture');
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
