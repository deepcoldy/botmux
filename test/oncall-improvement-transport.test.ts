import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import { handleOncallImprovementProxy } from '../src/dashboard/daemon-proxy-routes.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';
import { buildOncallImprovementCard, ONCALL_IMPROVEMENT_ACTION } from '../src/im/lark/oncall-improvement-card.js';
import type { ImprovementProposal } from '../src/services/oncall-improvement/store.js';

let server: Server;
let base: string;
let csrf: string;
let identity: DashboardRequestIdentity;
let proxy: ReturnType<typeof vi.fn>;
let personalAppId: string | undefined;

beforeEach(async () => {
  personalAppId = undefined;
  identity = { kind: 'legacy-dashboard', authSessionId: 'test-browser-session', canManageHost: true } as DashboardRequestIdentity;
  const tokens = new ControlCsrfTokens();
  csrf = tokens.mint(identity.authSessionId);
  proxy = vi.fn(async () => Response.json({ ok: true }));
  server = createServer(async (req, res) => {
    const handled = await handleOncallImprovementProxy(req, res, new URL(req.url!, base), {
      proxyToDaemon: (appId, route, init) => proxy(appId, route, init),
      readJsonBody: async req => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        return JSON.parse(Buffer.concat(chunks).toString());
      },
      isBodyTooLarge: () => false,
    }, identity, tokens, personalAppId);
    if (!handled) res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

it('attributes only opted-in direct local management requests to the personal bot', async () => {
  const url = (id: string) => base + '/api/bots/' + id + '/oncall-self-improvement';
  const marker = 'x-botmux-oncall-personal-app';
  const headers = { 'x-botmux-oncall-browser': '1'.repeat(32), [marker]: 'cli_test' };
  const forwarded = () => new Headers(proxy.mock.calls.at(-1)?.[2].headers).get(marker);
  await fetch(url('cli_test'), { headers });
  expect(forwarded()).toBeNull();
  personalAppId = 'cli_test';
  await fetch(url('cli_test'), { headers });
  expect(forwarded()).toBe('cli_test');
  await fetch(url('cli_other'), { headers });
  expect(forwarded()).toBeNull();
  await fetch(url('cli_test'), { headers: { ...headers, 'x-forwarded-for': '192.0.2.1' } });
  expect(forwarded()).toBeNull();
  const run = url('cli_test') + '/run';
  expect((await fetch(run, { method: 'POST', headers, body: '{}' })).status).toBe(403);
  await fetch(run, { method: 'POST', headers: { ...headers, origin: base, 'x-botmux-csrf': csrf }, body: '{}' });
  expect(forwarded()).toBe('cli_test');
  identity = { ...identity, kind: 'platform-dashboard', principalUnionId: 'on_verified' };
  await fetch(url('cli_test'), { headers });
  expect(forwarded()).toBeNull();
  identity = { ...identity, canManageHost: false };
  expect((await fetch(url('cli_test'), { headers })).status).toBe(403);
});

it('ignores browser-supplied actor headers and requires a management session plus CSRF', async () => {
  const endpoint = `${base}/api/bots/cli_test/oncall-self-improvement/approve`;
  const headers = { origin: base, 'x-botmux-csrf': csrf, 'x-botmux-oncall-owner-union': 'on_forged' };
  const denied = await fetch(endpoint, { method: 'POST', headers, body: '{}' });
  expect(denied.status).toBe(403);
  expect(proxy).not.toHaveBeenCalled();
  const validBrowser = { ...headers, 'x-botmux-oncall-browser': '1'.repeat(32) };
  const crossSite = await fetch(endpoint, { method: 'POST', headers: { ...validBrowser, origin: 'https://example.test' }, body: '{}' });
  expect(crossSite.status).toBe(403);
  const response = await fetch(endpoint, { method: 'POST', headers: validBrowser, body: '{}' });
  expect(response.status).toBe(200);
  const forwarded = new Headers(proxy.mock.calls[0]?.[2].headers);
  expect(forwarded.has('x-botmux-oncall-owner-union')).toBe(false);
  expect(forwarded.get('x-botmux-oncall-browser-proof')).toMatch(/^[a-f0-9]{64}$/);

  const callbackEndpoint = `${base}/api/bots/cli_test/oncall-self-improvement/oauth-callback`;
  const callbackRes = await fetch(callbackEndpoint, {
    method: 'POST', headers: validBrowser, body: JSON.stringify({ callbackUrl: 'http://127.0.0.1:9768/callback?code=a&state=b' }),
  });
  expect(callbackRes.status).toBe(200);
  expect(proxy.mock.calls[1]?.[1]).toBe('/api/oncall-self-improvement/oauth-callback');
});

it('routes retry delivery through the same CSRF and trusted owner attribution as approval', async () => {
  identity = { ...identity, kind: 'platform-dashboard', principalUnionId: 'on_verified' };
  const endpoint = `${base}/api/bots/cli_test/oncall-self-improvement/retry-result-delivery`;
  const denied = await fetch(endpoint, { method: 'POST', headers: { origin: 'https://example.test', 'x-botmux-csrf': csrf }, body: '{}' });
  expect(denied.status).toBe(403);
  expect(proxy).not.toHaveBeenCalled();
  const retried = await fetch(endpoint, {
    method: 'POST', headers: { origin: base, 'x-botmux-csrf': csrf, 'x-botmux-oncall-owner-union': 'on_forged' }, body: '{}',
  });
  expect(retried.status).toBe(200);
  expect(proxy).toHaveBeenCalledWith('cli_test', '/api/oncall-self-improvement/retry-result-delivery', expect.objectContaining({
    method: 'POST', headers: expect.objectContaining({ 'x-botmux-oncall-owner-union': 'on_verified' }),
  }));
});

it('forwards a platform-attributed read without trusting actor identity in the request', async () => {
  identity = { ...identity, kind: 'platform-dashboard', principalUnionId: 'on_verified' };
  const result = await fetch(`${base}/api/bots/cli_test/oncall-self-improvement`, {
    headers: { 'x-botmux-oncall-owner-union': 'on_forged' },
  });
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(proxy.mock.calls[0]?.[2].headers['x-botmux-oncall-owner-union']).toBe('on_verified');
});

it('does not turn model text into markup and freezes a decided card', () => {
  const proposal = {
    id: 'proposal', version: 'version', nonce: 'nonce', state: 'pending',
    coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 1, sessionsSkipped: 0, truncated: false },
    evidence: [{ id: 'ref', chatId: 'oc_fixture', messageId: 'om_fixture' }],
    edits: [{ target: { kind: 'role' }, rationale: '<at id=all></at> [Example](https://example.test)', evidenceIds: ['ref'], diff: '+New context' }],
  } as unknown as ImprovementProposal;
  const card = JSON.parse(buildOncallImprovementCard(proposal, true));
  const note = card.elements[1].content;
  expect(note).not.toContain('<at');
  expect(note).toContain('&lt;at');
  expect(note).not.toContain('[Example]');
  const actions = card.elements.find((element: any) => element.tag === 'action').actions;
  expect(actions.map((button: any) => button.value.action)).toEqual([ONCALL_IMPROVEMENT_ACTION, ONCALL_IMPROVEMENT_ACTION]);
  expect(actions[0].value).toMatchObject({ proposalId: proposal.id, nonce: proposal.nonce, version: proposal.version });
  const closed = JSON.parse(buildOncallImprovementCard({ ...proposal, state: 'applied' }, true));
  expect(closed.elements.some((element: any) => element.tag === 'action')).toBe(false);
});

it('limits trace reads to owner sessions, forwards only the selector and guards preference writes', async () => {
  const endpoint = base + '/api/bots/cli_test/oncall-self-improvement/traces';
  const headers = { 'x-botmux-oncall-browser': '1'.repeat(32) };
  expect((await fetch(endpoint)).status).toBe(403);
  expect((await fetch(endpoint + '?session=../secret&index=1', { headers })).status).toBe(400);
  expect(proxy).not.toHaveBeenCalled();
  const res = await fetch(endpoint + '?session=s1&index=1&path=bad', { headers });
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(proxy.mock.calls[0][1]).toBe('/api/oncall-self-improvement/traces?session=s1');
  expect((await fetch(endpoint + '?prompts=1')).status).toBe(403);
  await fetch(endpoint + '?prompts=1&path=bad', { headers });
  expect(proxy.mock.calls[1][1]).toBe('/api/oncall-self-improvement/traces?prompts=1');
  expect((await fetch(endpoint, { method: 'PUT', headers, body: '{}' })).status).toBe(403);
  expect((await fetch(endpoint, { method: 'PUT', headers: { ...headers, origin: base, 'x-botmux-csrf': csrf }, body: '{}' })).status).toBe(200);
});

it('renews a stale local ticket only for an opted-in same-origin owner and never dispatches the rejected write', async () => {
  personalAppId = 'cli_test';
  const url = base + '/api/bots/cli_test/oncall-self-improvement/run';
  const submit = (extra: Record<string,string> = {}) => fetch(url, { method: 'POST', body: '{}',
    headers: { origin: base, 'x-botmux-oncall-browser': 'a'.repeat(32), 'x-botmux-csrf': 'expired', ...extra } });
  for (const extra of [{ origin: 'https://example.test' }, { 'x-forwarded-for': '192.0.2.1' }, { 'x-botmux-oncall-browser': '' }]) {
    const response = await submit(extra);
    expect(response.status).toBe(403);
    expect(await response.json()).not.toHaveProperty('renewedCsrf');
  }
  personalAppId = 'cli_other';
  expect(await (await submit()).json()).not.toHaveProperty('renewedCsrf');
  personalAppId = 'cli_test';
  const denied = await submit();
  expect(denied.status).toBe(403);
  expect(denied.headers.get('cache-control')).toBe('no-store');
  const { renewedCsrf } = await denied.json();
  expect(proxy).not.toHaveBeenCalled();
  const original = identity;
  identity = { ...identity, authSessionId: 'another-session' };
  expect((await submit({ 'x-botmux-csrf': renewedCsrf })).status).toBe(403);
  identity = original;
  expect((await submit({ 'x-botmux-csrf': renewedCsrf })).status).toBe(200);
  expect(proxy).toHaveBeenCalledTimes(1);
});
