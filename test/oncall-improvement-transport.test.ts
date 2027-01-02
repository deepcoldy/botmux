import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import { handleOncallImprovementProxy } from '../src/dashboard/daemon-proxy-routes.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';
import { buildOncallImprovementCard, ONCALL_IMPROVEMENT_ACTION } from '../src/im/lark/oncall-improvement-card.js';
import { parseOncallImprovementDecision } from '../src/im/lark/card-handler.js';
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

it('parses the wiki-apply card action into an explicit includeWikiNotes decision', () => {
  const proposal = {
    id: 'wiki-only', version: 'v1', nonce: 'n1', state: 'pending',
    coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false },
    evidence: [], edits: [],
    wikiNotes: [{ entity: 'svc', title: 'Fact', kind: 'fact', body: 'Body', confidence: 'high', evidenceIds: [] }],
  } as unknown as ImprovementProposal;
  const card = JSON.parse(buildOncallImprovementCard(proposal, false));
  const actions = card.elements.flatMap((element: any) => element.actions ?? []);
  const approve = actions.find((action: any) => action.value?.decision === 'approve');
  expect(approve).toBeDefined();
  expect(parseOncallImprovementDecision(approve.value)).toEqual({
    proposalId: 'wiki-only', version: 'v1', decision: 'approve', includeWikiNotes: true,
  });
  expect(parseOncallImprovementDecision({ proposalId: 'wiki-only', version: 'v1', decision: 'approve' }))
    .toEqual({ proposalId: 'wiki-only', version: 'v1', decision: 'approve' });
  expect(parseOncallImprovementDecision({ ...approve.value, includeWikiNotes: 'yes' })).toBeUndefined();
  expect(parseOncallImprovementDecision({ ...approve.value, selected: [] })).toEqual({
    proposalId: 'wiki-only', version: 'v1', decision: 'approve', includeWikiNotes: true, selected: [],
  });
  expect(parseOncallImprovementDecision({ ...approve.value, selected: 'all' })).toBeUndefined();
  expect(parseOncallImprovementDecision({ ...approve.value, selected: [1] })).toBeUndefined();
});

it.each(['platform-dashboard', 'legacy-dashboard'] as const)('uses %s management access for forwarded traces only', async kind => {
  const url = base + '/api/bots/cli_test/oncall-self-improvement';
  const endpoint = url + '/traces';
  const marker = 'x-botmux-oncall-trace-app';
  const headers = { 'x-forwarded-for': '192.0.2.1', [marker]: 'forged', origin: base, 'x-botmux-csrf': csrf };
  identity = { ...identity, kind, canManageHost: false };
  expect((await fetch(endpoint, { headers })).status).toBe(403);
  expect((await fetch(endpoint, { method: 'PUT', headers, body: '{}' })).status).toBe(403);
  identity = { ...identity, canManageHost: true };
  expect((await fetch(url, { headers })).status).toBe(403);
  expect((await fetch(endpoint + '?session=../secret&index=1', { headers })).status).toBe(400);
  expect(proxy).not.toHaveBeenCalled();
  const res = await fetch(endpoint + '?session=s1&index=1&path=bad', { headers });
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(proxy.mock.calls[0][1]).toBe('/api/oncall-self-improvement/traces?session=s1');
  expect((await fetch(endpoint + '?prompts=1&path=bad', { headers })).status).toBe(200);
  expect(proxy.mock.calls[1][1]).toBe('/api/oncall-self-improvement/traces?prompts=1');
  expect((await fetch(endpoint, { method: 'PUT', headers, body: '{}' })).status).toBe(200);
  for (const [, , init] of proxy.mock.calls) expect(init.headers[marker]).toBe('cli_test');
});

it.each(['bound', 'ordinary'])('loads and updates an unpaired %s Bot archive through signed IPC with no browser proof', async kind => {
  const { loadBotConfigs, registerBot, getStrictOwnerOpenId, __testOnly_resetBotRegistry } = await import('../src/bot-registry.js');
  const { config } = await import('../src/config.js');
  const { fetchDaemonIpc } = await import('../src/core/daemon-ipc-auth.js');
  const { setIpcAuthSecret, setLarkAppId, startIpcServer } = await import('../src/core/dashboard-ipc-server.js');
  const sessionStore = await import('../src/services/session-store.js');
  const { ensureSessionOncallTraceDir } = await import('../src/services/oncall-trace.js');
  const { ProtectedResultStore } = await import('../src/services/protected-result-store.js');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-local-traces-')));
  const previousDataDir = config.session.dataDir;
  const appId = 'cli_test';
  const configPath = join(root, 'bots.json');
  const traceDir = join(root, 'traces');
  mkdirSync(traceDir);
  const secret = 'trace-ipc-test-secret';
  setIpcAuthSecret(secret);
  setLarkAppId(appId);
  const ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  try {
    config.session.dataDir = join(root, 'data');
    vi.stubEnv('BOTS_CONFIG', configPath);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: appId, larkAppSecret: 'fake', cliId: 'codex',
      ...(kind === 'bound' ? {
        defaultOncall: { enabled: true, workingDir: root, traceDir },
        oncallChats: [{ chatId: 'oc_traced', workingDir: root }],
      } : {}),
    }]));
    const [bot] = loadBotConfigs();
    registerBot(bot);
    expect(getStrictOwnerOpenId(appId)).toBeUndefined();
    sessionStore.init(appId);
    proxy.mockImplementation((_appId, route, init) => fetchDaemonIpc(ipc.port, route, init, secret));
    const endpoint = base + '/api/bots/' + appId + '/oncall-self-improvement/traces';
    if (kind === 'ordinary') {
      const put = (patch: object) => fetch(endpoint, {
        method: 'PUT', headers: { origin: base, 'x-botmux-csrf': csrf },
        body: JSON.stringify({ traceDir, days: 0, traceGroupNameRegexEnabled: true, ...patch }),
      });
      for (const invalid of [{}, { traceGroupNameRegex: 42 }, { traceGroupNameRegexEnabled: 'true' },
        { traceGroupNameRegex: ' ' }, { traceGroupNameRegex: '[' }, { traceGroupNameRegex: '(a+)+$' }]) {
        const response = await put(invalid);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: 'invalid_trace_group_regex' });
      }
      for (const badScope of ['invalid', 123, null]) {
        const response = await put({ traceScope: badScope, traceGroupNameRegex: '^incident' });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: 'invalid_trace_scope' });
      }
      const badPrivate = await put({ traceScope: 'all_chats', traceIncludePrivate: 'yes' });
      expect(badPrivate.status).toBe(400);
      expect(await badPrivate.json()).toMatchObject({ error: 'invalid_trace_include_private' });
      const conflictScope = await put({ traceScope: 'group_regex', traceGroupNameRegexEnabled: false, traceGroupNameRegex: '^incident' });
      expect(conflictScope.status).toBe(400);
      expect(await conflictScope.json()).toMatchObject({ error: 'conflicting_trace_scope' });
      const badWdMissingRegex = await fetchDaemonIpc(ipc.port, '/api/bot-working-dir-mode', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'off', workingDir: '', traceScope: 'group_regex' }),
      }, secret);
      expect(badWdMissingRegex.status).toBe(400);
      expect(await badWdMissingRegex.json()).toMatchObject({ ok: false, reason: 'invalid_trace_group_regex' });
      const mixedPrompts = await fetch(endpoint, {
        method: 'PUT', headers: { origin: base, 'x-botmux-csrf': csrf },
        body: JSON.stringify({ prompts: { initial: 'hi' }, traceScope: 'all_chats' }),
      });
      expect(mixedPrompts.status).toBe(400);
      const badWdScope = await fetchDaemonIpc(ipc.port, '/api/bot-working-dir-mode', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'off', workingDir: '', traceScope: 'bogus' }),
      }, secret);
      expect(badWdScope.status).toBe(400);
      expect(await badWdScope.json()).toMatchObject({ error: 'invalid_trace_scope' });
      expect(bot.defaultOncall).toBeUndefined();
      expect(await (await put({ traceScope: 'all_chats', traceIncludePrivate: true, traceGroupNameRegexEnabled: false })).json()).toMatchObject({
        ok: true, defaultOncall: { enabled: false, workingDir: '', traceScope: 'all_chats', traceIncludePrivate: true },
      });
      expect(await (await put({ traceScope: 'group_regex', traceIncludePrivate: false, traceGroupNameRegex: '  ^incident ' })).json()).toMatchObject({
        ok: true, defaultOncall: { enabled: false, workingDir: '', traceScope: 'group_regex', traceIncludePrivate: false, traceGroupNameRegex: '^incident', traceGroupNameRegexEnabled: true },
      });
    }
    const session = sessionStore.createSession('oc_traced', 'om_root', 'Incident', 'group', 'thread');
    if (kind === 'ordinary') session.chatDisplayName = 'Incident response';
    const path = ensureSessionOncallTraceDir({ bot, session, protection: new ProtectedResultStore(config.session.dataDir) });
    expect(path).toBeDefined();
    sessionStore.updateSession({ ...session, oncallTraceDir: path, oncallTraceRoot: traceDir });
    const marker = 'x-botmux-oncall-trace-app';
    const expectedMode = kind === 'bound' ? 'oncall' : 'general';
    const list = await fetch(endpoint, { headers: { [marker]: 'forged_target' } });
    expect(await list.json()).toMatchObject({ ok: true, rows: [{ sessionId: session.sessionId, traceMode: expectedMode }] });
    expect(new Headers(proxy.mock.calls.at(-1)![2].headers).get(marker)).toBe(appId);
    const detail = await fetch(endpoint + '?' + new URLSearchParams({ session: session.sessionId }));
    expect(await detail.json()).toMatchObject({ ok: true, row: { sessionId: session.sessionId, traceMode: expectedMode } });
    expect(await (await fetch(endpoint + '?prompts=1')).json()).toHaveProperty('prompts.initial');

    const settings = { traceDir, days: 7, confirmExpiry: true };
    const save = (headers: Record<string, string>) => fetch(endpoint, { method: 'PUT', headers, body: JSON.stringify(settings) });
    expect((await save({ origin: base })).status).toBe(403);
    expect((await save({ origin: 'https://example.test', 'x-botmux-csrf': csrf })).status).toBe(403);
    expect(await (await save({ origin: base, 'x-botmux-csrf': csrf })).json()).toMatchObject({
      ok: true, defaultOncall: { traceRetentionDays: 7 },
    });

    const wrongBot = await fetch(endpoint.replace(appId, 'cli_other'));
    expect(wrongBot.status).toBe(403);
    const unsigned = await fetch('http://127.0.0.1:' + ipc.port + '/api/oncall-self-improvement/traces', { headers: { [marker]: appId } });
    expect(unsigned.status).toBe(401);
    const otherAction = await fetch(endpoint.replace('/traces', ''), { headers: { [marker]: appId } });
    expect(otherAction.status).toBe(403);
  } finally {
    await ipc.close();
    setIpcAuthSecret(null);
    setLarkAppId('');
    sessionStore.init(appId, { owner: false });
    __testOnly_resetBotRegistry();
    config.session.dataDir = previousDataDir;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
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

it('renews a stale same-origin trace ticket for a manager but never dispatches the rejected write', async () => {
  const endpoint = base + '/api/bots/cli_test/oncall-self-improvement/traces';
  const submit = (headers: Record<string, string>) => fetch(endpoint, { method: 'PUT', body: '{}', headers });
  // Cross-origin requests fail the origin gate and must never receive a ticket.
  const crossOrigin = await submit({ origin: 'https://example.test', 'x-botmux-csrf': 'expired' });
  expect(crossOrigin.status).toBe(403);
  expect(await crossOrigin.json()).not.toHaveProperty('renewedCsrf');
  // A same-origin request that presents a stale ticket gets a fresh one, but the
  // rejected write is never forwarded.
  const denied = await submit({ origin: base, 'x-botmux-csrf': 'expired' });
  expect(denied.status).toBe(403);
  expect(denied.headers.get('cache-control')).toBe('no-store');
  const deniedBody = await denied.json();
  expect(deniedBody.error).toBe('control_csrf_invalid');
  expect(typeof deniedBody.renewedCsrf).toBe('string');
  expect(proxy).not.toHaveBeenCalled();
  // No ticket presented at all: still 403, but no renewal is minted.
  const missing = await submit({ origin: base });
  expect(missing.status).toBe(403);
  expect(await missing.json()).not.toHaveProperty('renewedCsrf');
  // The renewed ticket authorizes exactly one retry, which is forwarded with the
  // target-app marker.
  const accepted = await submit({ origin: base, 'x-botmux-csrf': deniedBody.renewedCsrf });
  expect(accepted.status).toBe(200);
  expect(proxy).toHaveBeenCalledTimes(1);
  expect(new Headers(proxy.mock.calls[0][2].headers).get('x-botmux-oncall-trace-app')).toBe('cli_test');
});
