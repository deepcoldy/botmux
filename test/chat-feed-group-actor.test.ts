/** Real OAuth store regression: a command sender must never inherit a legacy owner's token. */
import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { loadBotConfigs, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import {
  HOSTED_APP_ID, HOSTED_BOT_ID, HOSTED_GENERATION, HOSTED_HBT, HOSTED_INCARNATION,
  startMockStack, type MockStack,
} from './helpers/hosted-edge-mock.js';
import { setChatFeedGroup } from '../src/services/chat-feed-groups.js';
import { join } from 'node:path';

let root: string | undefined;
let stack: MockStack | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  __testOnly_resetBotRegistry();
  if (stack) await stack.stop();
  stack = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
});

it('refuses a sender without personal authorization even when an old per-app token exists', async () => {
  root = mkdtempSync(join(tmpdir(), 'chat-label-actor-'));
  const data = join(homedir(), '.botmux', 'data');
  mkdirSync(data, { recursive: true });
  const bots = join(root, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', bots);
  writeFileSync(bots, JSON.stringify([{ larkAppId: 'cli_actor', larkAppSecret: 'test-only', cliId: 'antigravity' }]));
  writeFileSync(join(data, 'user-token-cli_actor.json'), JSON.stringify({
    access_token: 'legacy-owner-test-token', token_type: 'Bearer',
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    scope: 'im:feed_group_v1:read im:feed_group_v1:write', appId: 'cli_actor', brand: 'feishu',
  }));
  loadBotConfigs().forEach(registerBot);
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  await expect(setChatFeedGroup('cli_actor', 'oc_current', 'ou_operator', null))
    .resolves.toEqual({ ok: false, error: 'user_login_required' });
  await expect(setChatFeedGroup('cli_actor', 'oc_current', 'ou_operator', 'P0', undefined, ['P0']))
    .resolves.toEqual({ ok: false, error: 'user_login_required' });
  expect(fetchMock).not.toHaveBeenCalled();
});

it('rejects a sender outside the bot allowlist and malformed open ids before any token lookup', async () => {
  root = mkdtempSync(join(tmpdir(), 'chat-label-deny-'));
  const bots = join(root, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', bots);
  writeFileSync(bots, JSON.stringify([{
    larkAppId: 'cli_deny', larkAppSecret: 'test-only', cliId: 'antigravity',
    allowedUsers: ['ou_owner'],
  }]));
  loadBotConfigs().forEach(registerBot);
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  await expect(setChatFeedGroup('cli_deny', 'oc_current', 'ou_operator', 'p0'))
    .resolves.toEqual({ ok: false, error: 'permission_denied' });
  await expect(setChatFeedGroup('cli_deny', 'oc_current', 'not-an-open-id', 'p0'))
    .resolves.toEqual({ ok: false, error: 'permission_denied' });
  await expect(setChatFeedGroup('cli_deny', 'oc_current', 'ou_operator', 'P0', undefined, ['P0']))
    .resolves.toEqual({ ok: false, error: 'permission_denied' });
  expect(fetchMock).not.toHaveBeenCalled();
});

it('uses the sender token and sends page_token on the first directory page, as the live API requires', async () => {
  root = mkdtempSync(join(tmpdir(), 'chat-label-live-'));
  const data = join(homedir(), '.botmux', 'data');
  mkdirSync(data, { recursive: true });
  const bots = join(root, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', bots);
  writeFileSync(bots, JSON.stringify([{
    larkAppId: 'cli_live', larkAppSecret: 'test-only', cliId: 'antigravity', allowedUsers: ['ou_operator'],
  }]));
  writeFileSync(join(data, 'user-token-cli_live-ou_operator.json'), JSON.stringify({
    access_token: 'operator-test-token', token_type: 'Bearer',
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    scope: 'im:feed_group_v1:read im:feed_group_v1:write', appId: 'cli_live', brand: 'feishu', openId: 'ou_operator',
  }));
  loadBotConfigs().forEach(registerBot);
  const calls: Array<{ method: string; path: string; query: URLSearchParams; authorization: string | null }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call = { method: init?.method ?? 'GET', path: url.pathname, query: url.searchParams, authorization: new Headers(init?.headers).get('authorization') };
    calls.push(call);
    if (call.method === 'GET') {
      // Live behavior (docs/plans/2026-09-29-session-close-tag.md): the first page still needs an empty page_token.
      if (!call.query.has('page_token')) return Response.json({ code: 9499, msg: 'Missing required parameter: PageToken' }, { status: 400 });
      return Response.json({ code: 0, data: { groups: [{ group_id: 'ofg_old', name: 'pending', type: 'normal' }], has_more: false } });
    }
    if (call.path === '/open-apis/im/v1/groups') return Response.json({ code: 0, data: { group_id: 'ofg_p1' } });
    return Response.json({ code: 0, data: {} });
  }));
  await expect(setChatFeedGroup('cli_live', 'oc_current', 'ou_operator', 'p1'))
    .resolves.toEqual({ ok: true, chatId: 'oc_current', label: 'p1' });
  expect(calls.map(call => `${call.method} ${call.path}`)).toEqual([
    'GET /open-apis/im/v1/groups',
    'POST /open-apis/im/v1/groups',
    'POST /open-apis/im/v1/groups/ofg_p1/batch_add_item',
    'POST /open-apis/im/v1/groups/ofg_old/batch_remove_item',
  ]);
  expect(calls[0]!.query.get('page_token')).toBe('');
  expect(calls.every(call => call.authorization === 'Bearer operator-test-token')).toBe(true);
});

it('forwards the explicit scope on the sender path: switch and close never touch unrelated personal groups', async () => {
  root = mkdtempSync(join(tmpdir(), 'chat-label-scope-'));
  const data = join(homedir(), '.botmux', 'data');
  mkdirSync(data, { recursive: true });
  const bots = join(root, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', bots);
  writeFileSync(bots, JSON.stringify([{
    larkAppId: 'cli_scope', larkAppSecret: 'test-only', cliId: 'antigravity', allowedUsers: ['ou_operator'],
  }]));
  writeFileSync(join(data, 'user-token-cli_scope-ou_operator.json'), JSON.stringify({
    access_token: 'operator-test-token', token_type: 'Bearer',
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    scope: 'im:feed_group_v1:read im:feed_group_v1:write', appId: 'cli_scope', brand: 'feishu', openId: 'ou_operator',
  }));
  loadBotConfigs().forEach(registerBot);
  const writes: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if ((init?.method ?? 'GET') === 'GET') {
      return Response.json({ code: 0, data: { has_more: false, groups: [
        { group_id: 'ofg_work', name: '工作', type: 'normal' },
        { group_id: 'ofg_p0', name: 'P0', type: 'normal' },
        { group_id: 'ofg_backlog', name: 'Backlog', type: 'normal' },
      ] } });
    }
    writes.push(url.pathname);
    return Response.json({ code: 0, data: {} });
  }));
  const scope = ['P0', 'Backlog'];
  await expect(setChatFeedGroup('cli_scope', 'oc_current', 'ou_operator', 'Backlog', undefined, scope))
    .resolves.toEqual({ ok: true, chatId: 'oc_current', label: 'Backlog' });
  expect(writes).toEqual([
    '/open-apis/im/v1/groups/ofg_backlog/batch_add_item',
    '/open-apis/im/v1/groups/ofg_p0/batch_remove_item',
  ]);
  writes.length = 0;
  await expect(setChatFeedGroup('cli_scope', 'oc_current', 'ou_operator', null, undefined, scope))
    .resolves.toEqual({ ok: true, chatId: 'oc_current', label: null });
  expect(writes).toEqual([
    '/open-apis/im/v1/groups/ofg_p0/batch_remove_item',
    '/open-apis/im/v1/groups/ofg_backlog/batch_remove_item',
  ]);
});


it('refreshes a hosted sender token before applying a scoped session feed-group tag', async () => {
  root = mkdtempSync(join(tmpdir(), 'chat-label-hosted-'));
  stack = await startMockStack();
  const data = join(homedir(), '.botmux', 'data');
  mkdirSync(data, { recursive: true });
  const credentialRef = join(root, 'hosted.json');
  writeFileSync(credentialRef, JSON.stringify({
    hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID,
    generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION,
  }), { mode: 0o600 });
  const bots = join(root, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', bots);
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP', '1');
  writeFileSync(bots, JSON.stringify([{
    larkAppId: HOSTED_APP_ID, cliId: 'antigravity', allowedUsers: ['ou_operator'],
    larkTransport: { mode: 'hosted', platformUrl: stack.edgeBase, credentialRef, hostedBotId: HOSTED_BOT_ID },
  }]));
  writeFileSync(join(data, `user-token-${HOSTED_APP_ID}-ou_operator.json`), JSON.stringify({
    access_token: 'expired-operator-token', refresh_token: 'legacy-refresh-token', token_type: 'Bearer',
    expires_at: '2020-01-01T00:00:00.000Z', refresh_expires_at: '2099-01-01T00:00:00.000Z',
    scope: 'im:feed_group_v1:read im:feed_group_v1:write',
    appId: HOSTED_APP_ID, brand: 'feishu', openId: 'ou_operator',
  }), { mode: 0o600 });
  stack.controls.oauthResponder = () => ({ body: {
    access_token: 'hosted-session-tag-access', refresh_token: 'next-refresh-token', token_type: 'Bearer',
    expires_in: 3600, refresh_token_expires_in: 7200,
    scope: 'im:feed_group_v1:read im:feed_group_v1:write',
  } });
  loadBotConfigs().forEach(registerBot);

  const directAuthorizations: Array<string | null> = [];
  vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    directAuthorizations.push(new Headers(init?.headers).get('authorization'));
    if ((init?.method ?? 'GET') === 'GET') {
      return Response.json({ code: 0, data: { groups: [
        { group_id: 'ofg_p0', name: 'P0', type: 'normal' },
      ], has_more: false } });
    }
    return Response.json({ code: 0, data: {} });
  }));
  await expect(setChatFeedGroup(HOSTED_APP_ID, 'oc_current', 'ou_operator', 'P0', undefined, ['P0']))
    .resolves.toEqual({ ok: true, chatId: 'oc_current', label: 'P0' });

  const refresh = stack.requests.find(request => request.path.endsWith('/lark-oauth/refresh'));
  expect(refresh).toBeDefined();
  expect(JSON.parse(refresh!.bodyText!)).toEqual({ refreshToken: 'legacy-refresh-token' });
  expect(directAuthorizations).toEqual(['Bearer hosted-session-tag-access', 'Bearer hosted-session-tag-access']);
});
