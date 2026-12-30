/**
 * The 「自定义」 API's WeCom scope behind the real Dashboard: real gate, real
 * identity resolution, real route wiring (dashboard.ts) and real control CSRF.
 *
 * `?scope=wecom` is a WeCom surface like `/api/wecom/*`: only the host admin
 * (the local management cookie) gets it — a platform co-manager with
 * `dashboard:manage`, who passes the general gate, is answered 403
 * `wecom_host_admin_required`, reads included (an anonymous visitor never gets
 * past the gate) — and the host admin's writes pass the control CSRF check. The scope-less (Feishu) routes answer every one
 * of them exactly as before: same gate, no new header.
 *
 * HOME is a temp dir with an empty bot registry; only the static HTML asset is
 * replaced (so the shell carries the CSRF meta), everything else is the real
 * Dashboard.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { releaseWecomCorePorts, reserveWecomCorePort } from './helpers/wecom-core-port.js';

const children: ChildProcess[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = once(child, 'close');
    child.kill('SIGTERM');
    await closed;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  await releaseWecomCorePorts();
});

async function startDashboard(sessionDaemonPort?: number, legacyOwnerReplies = false) {
  const root = mkdtempSync(join(tmpdir(), 'customization-scope-auth-'));
  roots.push(root);
  const home = join(root, 'home');
  const configDir = join(home, '.botmux');
  const data = join(configDir, 'data');
  mkdirSync(data, { recursive: true });
  const bots = join(configDir, 'bots.json');
  const appId = 'cli-test-guidance';
  writeFileSync(bots, JSON.stringify(sessionDaemonPort || legacyOwnerReplies ? [{
    larkAppId: appId, larkAppSecret: 'fixture', cliId: 'codex-app',
    ...(legacyOwnerReplies ? { substituteMode: {
      enabled: true, replyAsOwner: true, targets: [{ openId: 'ou_legacy_fixture' }], chats: ['oc_legacy_fixture'],
    } } : {}),
  }] : []));
  if (sessionDaemonPort) {
    const dir = join(data, 'dashboard-daemons');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, appId + '.json'), JSON.stringify({ larkAppId: appId, botName: 'test', botIndex: 0,
      ipcPort: sessionDaemonPort, pid: process.pid, startedAt: Date.now(), lastHeartbeat: Date.now() }));
  }
  writeFileSync(join(configDir, '.env'), '');
  writeFileSync(join(configDir, '.dashboard-secret'), 'customization-scope-auth-secret', { mode: 0o600 });
  const token = loadOrCreatePersistedToken(join(configDir, '.dashboard-token'));
  const htmlFile = join(root, 'index.html');
  writeFileSync(htmlFile, '<!doctype html><html><head></head><body>customization scope fixture</body></html>');

  const child = spawnTsScript(resolve('test/helpers/dashboard-with-fixture-index.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data, BOTS_CONFIG: bots,
      BOTMUX_ONBOARDING_TEST_INDEX: htmlFile, BOTMUX_DASHBOARD_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PORT: String(await reserveWecomCorePort()), BOTMUX_DASHBOARD_PUBLIC_READONLY: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let logs = '';
  child.stdout!.on('data', chunk => { logs += chunk; });
  child.stderr!.on('data', chunk => { logs += chunk; });

  const cookie = `botmux_dashboard_token=${token}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Dashboard exited: ${logs}`);
    try {
      const port = Number(readFileSync(join(configDir, '.dashboard-port'), 'utf8'));
      if (port) {
        const base = `http://127.0.0.1:${port}`;
        if ((await fetch(`${base}/api/settings`, { headers: { cookie } })).ok) {
          // A bound platform with an unreachable URL: identities its proxy injects are accepted.
          writeFileSync(join(configDir, 'platform.json'), JSON.stringify({ platformUrl: 'http://127.0.0.1:1', machineId: 'isolated-machine', machineToken: 'isolated-token' }), { mode: 0o600 });
          return { base, cookie, data, configDir };
        }
      }
    } catch { /* still starting */ }
    await new Promise(done => setTimeout(done, 30));
  }
  throw new Error(`Dashboard did not start: ${logs}`);
}

async function send(base: string, method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: parsed };
}

/** The control CSRF token the Dashboard injects into the shell it serves this identity. */
async function csrfFor(base: string, headers: Record<string, string>): Promise<string> {
  const html = await (await fetch(`${base}/`, { headers })).text();
  const token = /<meta name="botmux-csrf" content="([^"]+)">/.exec(html)?.[1];
  expect(token, 'CSRF meta in the shell').toBeTruthy();
  return token!;
}

describe('Dashboard: the customization API\'s WeCom scope', () => {
  it('is the host admin\'s only, CSRF-checked for writes, while the Feishu scope answers as before', async () => {
    const { base, cookie, data } = await startDashboard();
    const hostAdmin = { cookie };
    const coManager = { cookie, 'x-botmux-role': 'owner', 'x-botmux-actor': 'on_isolated_manager', 'x-botmux-scopes': 'dashboard:manage' };
    const wecomStore = join(data, 'customizations-wecom', 'state.json');
    const prompt = (value: string) => ({ locale: 'zh', key: 'wecom.task.channel_group', value });
    const preview = { stage: 'new', locale: 'zh', scenario: { cliId: 'claude-code' } };
    const denied = { ok: false, error: 'wecom_host_admin_required' };

    // A platform co-manager passes the general gate (the Feishu scope reads and writes) …
    expect((await send(base, 'GET', '/api/customization', coManager)).status).toBe(200);
    expect((await send(base, 'POST', '/api/customization/preview', { ...coManager, origin: base }, preview)).status).toBe(200);
    expect((await send(base, 'PUT', '/api/customization/prompt', { ...coManager, origin: base }, { locale: 'zh', key: 'ai.routing.intro', value: 'CO' })).status).toBe(200);
    // … but is not told the WeCom scope exists, and cannot write it even with its own CSRF token.
    const coCsrf = await csrfFor(base, coManager);
    expect(await send(base, 'GET', '/api/customization?scope=wecom', coManager)).toEqual({ status: 403, body: denied });
    expect(await send(base, 'GET', '/api/customization/export?scope=wecom', coManager)).toEqual({ status: 403, body: denied });
    expect(await send(base, 'POST', '/api/customization/preview?scope=wecom', { ...coManager, origin: base, 'x-botmux-csrf': coCsrf }, preview))
      .toEqual({ status: 403, body: denied });
    expect(await send(base, 'PUT', '/api/customization/prompt?scope=wecom', { ...coManager, origin: base, 'x-botmux-csrf': coCsrf }, prompt('FROM_CO_MANAGER')))
      .toEqual({ status: 403, body: denied });
    // An anonymous visitor (public read-only Dashboard) stays at the gate for both scopes.
    expect((await send(base, 'GET', '/api/customization', {})).status).toBe(401);
    expect((await send(base, 'POST', '/api/customization/preview', {}, preview)).status).toBe(401);
    const anonymous = await send(base, 'GET', '/api/customization?scope=wecom', {});
    expect(anonymous.status).toBe(401);
    expect(JSON.stringify(anonymous.body)).not.toContain('wecom.task');
    expect(existsSync(wecomStore)).toBe(false);

    // The host admin reads it, and writes it only with the control CSRF token.
    expect((await send(base, 'GET', '/api/customization?scope=wecom', hostAdmin)).status).toBe(200);
    expect(await send(base, 'PUT', '/api/customization/prompt?scope=wecom', { ...hostAdmin, origin: base }, prompt('NO_TOKEN')))
      .toEqual({ status: 403, body: { ok: false, error: 'control_csrf_invalid' } });
    expect(await send(base, 'PUT', '/api/customization/prompt?scope=wecom', hostAdmin, prompt('NO_ORIGIN')))
      .toEqual({ status: 403, body: { ok: false, error: 'control_origin_forbidden' } });
    expect(await send(base, 'POST', '/api/customization/preview?scope=wecom', { ...hostAdmin, origin: base }, preview))
      .toEqual({ status: 403, body: { ok: false, error: 'control_csrf_invalid' } });
    expect(existsSync(wecomStore)).toBe(false);
    const csrf = await csrfFor(base, hostAdmin);
    const readOnly = await send(base, 'POST', '/api/customization/preview?scope=wecom', { ...hostAdmin, origin: base, 'x-botmux-csrf': csrf }, {
      ...preview, draftOverrides: { 'wecom.task.channel_group': 'DRAFT_ONLY' },
    });
    expect(readOnly.status).toBe(200);
    expect(JSON.stringify(readOnly.body)).toContain('DRAFT_ONLY');
    expect(existsSync(wecomStore)).toBe(false);
    const written = await send(base, 'PUT', '/api/customization/prompt?scope=wecom', { ...hostAdmin, origin: base, 'x-botmux-csrf': csrf }, prompt('FROM_HOST_ADMIN'));
    expect(written.status).toBe(200);
    expect(JSON.parse(readFileSync(wecomStore, 'utf8')).promptOverrides).toEqual({ zh: { 'wecom.task.channel_group': 'FROM_HOST_ADMIN' } });

    // The Feishu scope needs no new header from the host admin either.
    expect((await send(base, 'PUT', '/api/customization/prompt', { ...hostAdmin, origin: base }, { locale: 'zh', key: 'ai.routing.intro', value: 'ADMIN' })).status).toBe(200);
  }, 60_000);
});

it('sends a signed-out session link through the existing platform login and returns to the original conversation', async () => {
  const { base, cookie } = await startDashboard();
  const path = '/session-history/test-guidance';
  const landing = '/#/sessions?history=test-guidance';
  const follow = (headers: Record<string, string> = {}, pathname = path) =>
    fetch(base + pathname, { headers, redirect: 'manual' });
  // The helper already bound a platform, and #5986 makes bound machines enable
  // central-platform links by default, so the signed-out link starts at login.
  await vi.waitFor(async () => {
    const response = await follow();
    expect(response.status).toBe(302);
    const login = new URL(response.headers.get('location')!);
    expect(login.origin).toBe('http://127.0.0.1:1');
    expect(login.pathname).toBe('/open/isolated-machine');
    expect([...login.searchParams]).toEqual([['next', path]]);
    expect(response.headers.get('set-cookie')).toBeNull();
  }, { timeout: 6000 });

  const platformLogin = (await follow()).headers.get('location');
  const platformVisitor = { cookie, 'x-botmux-role': 'guest' };
  expect((await follow(platformVisitor)).headers.get('location')).toBe(platformLogin);
  const knownGuest = { ...platformVisitor, 'x-botmux-actor': 'on_reader' };
  const platformOwner = { cookie, 'x-botmux-role': 'owner', 'x-botmux-actor': 'on_manager' };
  for (const headers of [{ cookie }, knownGuest, platformOwner]) {
    expect((await follow(headers)).headers.get('location')).toBe(landing);
  }
  expect((await send(base, 'GET', '/api/sessions/test-guidance/history', knownGuest)).status).toBe(401);
  expect((await send(base, 'GET', '/api/sessions/test-guidance/history', {})).status).toBe(401);

  const token = cookie.slice('botmux_dashboard_token='.length);
  const localLogin = await follow({}, `${path}?t=${encodeURIComponent(token)}`);
  expect(localLogin.headers.get('location')).toBe(path);
  expect(localLogin.headers.get('set-cookie')).toContain(cookie);
  expect((await follow({ cookie }, path)).headers.get('location')).toBe(landing);
}, 30_000);
it('accepts private chat from a Dashboard co-manager without granting owner-only actions', async () => {
  const path = '/api/sessions/test-guidance/private-guidance';
  const media = '/api/sessions/test-guidance/media/duty-image-fixture/0';
  const guidanceV2 = `${path}-v2`;
  let upgraded = false;
  const received: unknown[] = [];
  const mediaRequests: string[] = [];
  const daemon = createServer(async (request, response) => {
    if (request.url === '/api/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(': ready\n\n');
      return;
    }
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/sessions') {
      response.end(JSON.stringify({ sessions: [{ sessionId: 'test-guidance', status: 'active', cliId: 'codex-app' }] }));
    } else if (request.url === guidanceV2 && !upgraded) {
      response.writeHead(404).end('{"error":"unknown_route"}');
    } else if ((request.url === path || request.url === guidanceV2) && request.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      received.push({ route: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      response.end('{"ok":true}');
    } else if (request.url === media) {
      mediaRequests.push(request.url);
      response.end('{"ok":true}');
    } else {
      response.end('{"schedules":[]}');
    }
  });
  daemon.listen(0, '127.0.0.1');
  await once(daemon, 'listening');
  try {
    const { base, cookie } = await startDashboard((daemon.address() as AddressInfo).port);
    const manager = { cookie, 'x-botmux-actor': 'on_manager', 'x-botmux-role': 'owner', 'x-botmux-scopes': 'terminal:control' };
    const headers = { ...manager, origin: base, 'x-botmux-csrf': await csrfFor(base, manager) };
    await vi.waitFor(async () => {
      const list = await send(base, 'GET', '/api/sessions', manager);
      expect(list.body.sessions).toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: 'test-guidance' })]));
    }, { timeout: 8000 });
    const caps = '/api/workbench/capabilities';
    const history = '/api/sessions/test-guidance/history';
    expect((await send(base, 'GET', caps, manager)).body.capabilities.canAppendPrivateHistory).toBe(true);
    expect((await send(base, 'GET', history, manager)).status).toBe(200);
    expect((await send(base, 'GET', '/api/sessions/test-guidance/turns', manager)).status).toBe(401);
    const input = { op: 'append', text: 'test' };
    expect((await send(base, 'POST', path, headers, { op: 'open' })).status).toBe(200);
    expect((await send(base, 'POST', path, headers, input)).status).toBe(404);
    expect((await send(base, 'GET', media, manager)).status).toBe(200);
    upgraded = true;
    expect((await send(base, 'POST', path, headers, { ...input, coManager: { unionId: 'on_other' } })).status).toBe(200);
    expect((await send(base, 'POST', path, headers, { ...input, allowPublish: true })).status).toBe(403);
    for (const op of ['guide', 'publish-answer', 'ask', 'publish', 'inspect']) {
      expect((await send(base, 'POST', path, headers, { op })).status).toBe(403);
    }
    expect((await send(base, 'POST', path, { ...manager, origin: base }, { op: 'append' })).status).toBe(403);
    const viewer = { cookie, 'x-botmux-role': 'guest', 'x-botmux-actor': 'on_reader' };
    expect((await send(base, 'GET', caps, viewer)).body.capabilities.canAppendPrivateHistory).not.toBe(true);
    expect((await send(base, 'GET', history, viewer)).status).toBe(401);
    expect((await send(base, 'GET', media, viewer)).status).toBe(401);
    expect((await send(base, 'POST', path, { ...viewer, origin: base, 'x-botmux-csrf': await csrfFor(base, viewer) }, input)).status).toBe(403);
    expect((await send(base, 'POST', path, {}, { op: 'append' })).status).toBe(401);
    // A platform `owner` role without an actor union id is a machine grant, not
    // a person: it must not enter the self-identity append surface.
    const actorlessOwner = { cookie, 'x-botmux-role': 'owner' };
    expect((await send(base, 'GET', caps, actorlessOwner)).body.capabilities.canAppendPrivateHistory).not.toBe(true);
    expect((await send(base, 'GET', history, actorlessOwner)).status).not.toBe(200);
    expect((await send(base, 'POST', path, { ...actorlessOwner, origin: base }, input)).status).toBe(403);
    const admin = { ...manager, 'x-botmux-scopes': 'terminal:control,dashboard:manage' };
    const adminHeaders = { ...admin, origin: base, 'x-botmux-csrf': await csrfFor(base, admin) };
    expect((await send(base, 'POST', path, adminHeaders, { op: 'open' })).status).toBe(200);
    for (const op of ['guide', 'publish-answer', 'publish']) {
      expect((await send(base, 'POST', path, adminHeaders, { op })).status).toBe(403);
    }
    expect(received).toEqual([
      { route: path, body: { op: 'open', coManager: { unionId: 'on_manager' } } },
      { route: guidanceV2, body: { ...input, coManager: { unionId: 'on_manager' } } },
      { route: path, body: { op: 'open', coManager: { unionId: 'on_manager' } } },
    ]);
    expect(mediaRequests).toEqual([media]);
    // Actorless platform owner WITH dashboard:manage is authed but is not the
    // legacy machine owner: CSRF/open work, yet proxy-publish must be blocked
    // by the broad platform-owner prohibition (not the narrow coManager one).
    const actorlessAdmin = { cookie, 'x-botmux-role': 'owner', 'x-botmux-scopes': 'terminal:control,dashboard:manage' };
    const actorlessAdminHeaders = { ...actorlessAdmin, origin: base, 'x-botmux-csrf': await csrfFor(base, actorlessAdmin) };
    expect((await send(base, 'POST', path, actorlessAdminHeaders, { op: 'open' })).status).toBe(200);
    const actorlessPublish = await send(base, 'POST', path, actorlessAdminHeaders, { op: 'publish' });
    expect(actorlessPublish.status).toBe(403);
    expect(actorlessPublish.body.error).toBe('需要后台管理员身份');
    const actorlessGuide = await send(base, 'POST', path, actorlessAdminHeaders, { op: 'guide' });
    expect(actorlessGuide.status).toBe(403);
  } finally {
    daemon.closeAllConnections();
    await new Promise<void>(done => daemon.close(() => done()));
  }
}, 25_000);

it('proxies Card 2.0 hydration and mention members through the existing history authorization boundary', async () => {
  const upstreamCalls: string[] = [];
  const restoredCards = {
    ok: true,
    cardsByMessageId: {
      om_edited: {
        card: {
          schema: '2.0',
          header: { title: 'Edited answer', template: 'green' },
          elements: [
            { tag: 'markdown', content: 'Final edited text' },
            { tag: 'img', img_key: 'img_v3_edited_image' },
          ],
          source: 'merged',
        },
        content: 'Final edited text',
      },
    },
  };
  const members = {
    ok: true,
    members: [{ kind: 'user', name: 'Alice', openId: 'ou_alice' }],
    total: 1,
    hasMore: false,
  };
  const daemon = createServer((req, res) => {
    if (req.url === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ready\n\n');
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/sessions') {
      res.end(JSON.stringify({ sessions: [
        { sessionId: 'sess-card', status: 'active', cliId: 'codex-app', chatId: 'oc_platform', rootMessageId: 'om_root' },
        { sessionId: 'sess-local', status: 'active', cliId: 'codex-app', chatId: 'schedule-private:local', rootMessageId: 'local-root' },
        // The aggregator can retain a stale normal chatId while the owning
        // daemon resolves the same session as a private schedule chat.
        { sessionId: 'sess-stale-local', status: 'active', cliId: 'codex-app', chatId: 'oc_stale', rootMessageId: 'stale-root' },
      ] }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/sessions/sess-card/history/cards') {
      upstreamCalls.push(req.url!);
      expect([...url.searchParams]).toEqual([['messageIds', 'om_edited,om_cross']]);
      res.end(JSON.stringify(restoredCards));
      return;
    }
    if (url.pathname === '/api/sessions/sess-card/members') {
      upstreamCalls.push(req.url!);
      expect([...url.searchParams]).toEqual([['q', 'alice'], ['limit', '1'], ['pageToken', 'cursor']]);
      res.end(JSON.stringify(members));
      return;
    }
    if (url.pathname === '/api/sessions/sess-local/history/cards'
      || url.pathname === '/api/sessions/sess-local/members') {
      upstreamCalls.push(req.url!);
      res.end(JSON.stringify(url.pathname.endsWith('/members') ? members : restoredCards));
      return;
    }
    if (url.pathname === '/api/sessions/sess-stale-local/members'
      || url.pathname === '/api/sessions/sess-stale-local/history/cards') {
      upstreamCalls.push(req.url!);
      res.end(JSON.stringify(url.pathname.endsWith('/members')
        ? { ok: true, source: 'local', members: [], total: 0, hasMore: false }
        : { ok: true, source: 'local', cardsByMessageId: {} }));
      return;
    }
    res.end('{"schedules":[]}');
  });
  daemon.listen(0, '127.0.0.1');
  await once(daemon, 'listening');
  try {
    const { base, cookie } = await startDashboard((daemon.address() as AddressInfo).port);
    const admin = { cookie };
    const manager = { cookie, 'x-botmux-actor': 'on_manager', 'x-botmux-role': 'owner', 'x-botmux-scopes': 'terminal:control' };
    const guest = { cookie, 'x-botmux-actor': 'on_reader', 'x-botmux-role': 'guest' };
    const actorlessOwner = { cookie, 'x-botmux-role': 'owner', 'x-botmux-scopes': 'terminal:control' };
    const cardsPath = '/api/sessions/sess-card/history/cards?messageIds=om_edited,om_cross';
    const membersPath = '/api/sessions/sess-card/members?q=alice&limit=1&pageToken=cursor';
    await vi.waitFor(async () => {
      const list = await send(base, 'GET', '/api/sessions', manager);
      expect(JSON.stringify(list.body)).toContain('schedule-private:local');
    }, { timeout: 8000 });

    for (const path of [cardsPath, membersPath]) {
      expect((await send(base, 'GET', path, {})).status).toBe(401);
      expect((await send(base, 'GET', path, guest)).status).toBe(401);
      expect((await send(base, 'GET', path, actorlessOwner)).status).not.toBe(200);
    }
    expect((await send(base, 'GET', '/api/sessions/not-owned/history/cards', manager)).status).toBe(404);
    expect((await send(base, 'GET', '/api/sessions/not-owned/members', manager)).status).toBe(404);
    const localCards = await send(base, 'GET', '/api/sessions/sess-local/history/cards', manager);
    expect(localCards).toEqual({ status: 403, body: { ok: false, error: 'local_history_requires_host_auth' } });
    const localMembers = await send(base, 'GET', '/api/sessions/sess-local/members', manager);
    expect(localMembers).toEqual({ status: 403, body: { ok: false, error: 'local_history_requires_host_auth' } });
    expect(upstreamCalls).toEqual([]);

    expect(await send(base, 'GET', cardsPath, manager)).toEqual({ status: 200, body: restoredCards });
    expect((await send(base, 'GET', cardsPath, admin)).status).toBe(200);
    expect(await send(base, 'GET', membersPath, manager)).toEqual({ status: 200, body: members });
    expect(upstreamCalls).toEqual([cardsPath, cardsPath, membersPath]);

    // Only the legacy host owner may cross the private local-history boundary.
    expect((await send(base, 'GET', '/api/sessions/sess-local/history/cards', admin)).status).toBe(200);
    expect((await send(base, 'GET', '/api/sessions/sess-local/members', admin)).status).toBe(200);

    const staleLocalMembers = await send(base, 'GET', '/api/sessions/sess-stale-local/members', manager);
    expect(staleLocalMembers).toEqual({ status: 403, body: { ok: false, error: 'local_history_requires_host_auth' } });
    const staleLocalAdmin = await send(base, 'GET', '/api/sessions/sess-stale-local/members', admin);
    expect(staleLocalAdmin).toMatchObject({ status: 200, body: { source: 'local' } });

    const staleLocalCards = await send(base, 'GET', '/api/sessions/sess-stale-local/history/cards?messageIds=om_1', manager);
    expect(staleLocalCards).toEqual({ status: 403, body: { ok: false, error: 'local_history_requires_host_auth' } });
    const staleLocalCardsAdmin = await send(base, 'GET', '/api/sessions/sess-stale-local/history/cards?messageIds=om_1', admin);
    expect(staleLocalCardsAdmin).toMatchObject({ status: 200, body: { source: 'local', cardsByMessageId: {} } });
  } finally {
    daemon.closeAllConnections();
    await new Promise<void>(done => daemon.close(() => done()));
  }
}, 40_000);

it('ignores retired DM keys when only legacy per-Bot owner replies exist', async () => {
  const { base, cookie } = await startDashboard(undefined, true);
  const response = await send(base, 'GET', '/api/settings', { cookie });
  expect(response.status).toBe(200);
  expect(response.body.settings.personalSubstitute.legacyOwnerBotAppIds).toEqual(['cli-test-guidance']);
  for (const key of ['dmScope', 'ownerCommandEnabled', 'topicGroups', 'topicActiveSessionTrigger']) {
    expect(response.body.settings.personalSubstitute).not.toHaveProperty(key);
  }
}, 40_000);

it('round trips independent group and DM settings through the editor and real Dashboard routes', async () => {
  const { parseSettings } = await import('../src/dashboard/web/settings-page.js');
  const { personalSubstituteConfigForSave } = await import('../src/dashboard/web/personal-substitute-settings.js');
  const { base, cookie, configDir } = await startDashboard();
  const headers = { cookie, origin: base, 'x-botmux-csrf': await csrfFor(base, { cookie }) };
  const read = async () => {
    const response = await send(base, 'GET', '/api/settings', headers);
    expect(response.status).toBe(200);
    return parseSettings(response.body.settings).personalSubstitute;
  };
  const save = async (patch: Record<string, unknown>) => {
    const current = await read();
    const config = personalSubstituteConfigForSave({ ...current, ...patch });
    return send(base, 'PUT', '/api/settings', headers, { personalSubstitute: { ...config, revision: current.revision } });
  };
  expect((await read()).dmScope).toBeUndefined();
  const initial = await save({ enableDm: true, targets: [{ openId: 'ou_fixture' }], triggerPrefixes: ['ask'] });
  expect(initial.status, initial.body.error).toBe(200);
  expect((await read()).dmScope).toBeUndefined();
  expect((await read()).dmReplyMode).toBeUndefined();
  const options = {
    replyMode: 'thread', dmReplyMode: 'thread', enableDm: true,
    groupTriggerPrefixes: ['/assist-group'], dmTriggerPrefixes: ['/assist-dm'],
  };
  for (const patch of [
    { groupRequirePrefix: false, dmRequirePrefix: true },
    { groupTriggerPrefixes: [], dmTriggerPrefixes: [] },
  ]) {
    const saved = await save({ ...options, ...patch });
    expect(saved.status, saved.body.error).toBe(200);
    expect(saved.body.settings.personalSubstitute).toMatchObject({ ...options, ...patch });
    expect(await read()).toMatchObject({ ...options, ...patch });
  }
  expect((await save({ enableDm: false })).status).toBe(200);
  const current = await read();
  const residual = await send(base, 'PUT', '/api/settings', headers, { personalSubstitute: {
    enabled: false, revision: current.revision, dmScope: 'inherit', ownerCommandEnabled: false,
    ownerCommandChats: ['oc_retired'], ownerCommandPrefixes: ['!'], topicGroups: true,
    topicActiveSessionTrigger: true,
  } });
  expect(residual.status, residual.body.error).toBe(200);
  const persisted = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
  for (const key of [
    'dmScope', 'ownerCommandEnabled', 'ownerCommandChats', 'ownerCommandPrefixes',
    'topicGroups', 'topicActiveSessionTrigger',
  ]) {
    expect(residual.body.settings.personalSubstitute).not.toHaveProperty(key);
    expect(persisted.personalSubstitute).not.toHaveProperty(key);
  }
  expect((await send(base, 'PUT', '/api/settings', headers,
    { personalSubstitute: { dmReplyMode: 'bad' } })).status).toBe(400);
}, 40_000);
