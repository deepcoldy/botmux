import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import {
  HOSTED_APP_ID, HOSTED_BOT_ID, HOSTED_GENERATION, HOSTED_HBT, HOSTED_INCARNATION,
  MACHINE_SECRET_CANARY, startMockStack, type MockStack,
} from './helpers/hosted-edge-mock.js';

const hostedAppId = HOSTED_APP_ID;
const hostedOwnerId = 'ou_hosted_feed_owner';
let hostedStack: MockStack | undefined;

const appId = 'cli_feed_owner';
const ownerId = 'ou_feed_owner';
const secondAppId = 'cli_other_feed_owner';
const secondOwnerId = 'ou_other_app_owner';
const preferredAppId = 'cli_preferred_feed_owner';
const preferredOwnerId = 'ou_preferred_owner';
const unresolvedAppId = 'cli_unresolved_feed_owner';
const fallbackOwnerId = 'ou_fallback_owner';
const assertAppId = 'cli_assert_keyless';
const assertOwnerId = 'ou_assert_owner';
const assertOauthBaseUrl = 'https://oauth-assert.example.com';
const fallbackCases = [
  { appId: 'cli_offline_feed_owner', scenario: 'the daemon descriptor is missing', allowedUsers: ['on_shared_union'] },
  { appId: 'cli_empty_feed_owner', scenario: 'the daemon could not resolve any administrators', allowedUsers: ['on_shared_union'], resolvedAllowedUsers: [] },
  { appId: 'cli_no_allowlist_feed_owner', scenario: 'no allowlist is configured', resolvedAllowedUsers: [] },
  { appId: 'cli_stale_feed_owner', scenario: 'the daemon heartbeat has expired', allowedUsers: ['on_shared_union'], resolvedAllowedUsers: ['ou_stale_owner'], lastHeartbeat: 1 },
];
const managementToken = 'feed-owner-test-management-token';
const botmuxDir = join(homedir(), '.botmux');
const dataDir = join(botmuxDir, 'data');
let child: ChildProcess;
let base = '';
let logs = '';

function writeToken(id: string, owner: string | undefined, token: string): void {
  const filename = owner ? `user-token-${id}-${owner}.json` : `user-token-${id}.json`;
  writeFileSync(join(dataDir, filename), JSON.stringify({
    appId: id, brand: 'feishu', openId: owner, access_token: token,
    refresh_token: 'test-refresh', token_type: 'Bearer',
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    scope: 'im:feed_group_v1:read im:feed_group_v1:write',
  }), { mode: 0o600 });
}

function request(path: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    headers: { cookie: `botmux_dashboard_token=${managementToken}` },
    signal: AbortSignal.timeout(5_000),
  });
}

beforeAll(async () => {
  hostedStack = await startMockStack();
  const registryDir = join(dataDir, 'dashboard-daemons');
  mkdirSync(registryDir, { recursive: true });
  const entries = [[appId, ownerId, 'first'], [secondAppId, secondOwnerId, 'second']];
  const bots = entries.map(([id], index) => ({
    larkAppId: id, larkAppSecret: 'test-secret', cliId: 'codex',
    allowedUsers: ['on_shared_union'],
    ...(index === 1 ? { ownerOpenId: 'ou_removed_owner' } : {}),
  }));
  bots.push({
    larkAppId: preferredAppId, larkAppSecret: 'test-secret', cliId: 'claude-code',
    allowedUsers: ['ou_first_candidate', preferredOwnerId], ownerOpenId: preferredOwnerId,
  }, {
    larkAppId: unresolvedAppId, larkAppSecret: 'test-secret', cliId: 'codex',
    allowedUsers: ['on_shared_union'],
  }, {
    // Keyless clientAssertion bot: the standalone Dashboard has no registerBot
    // sync, so the auth-url route must pass bot.clientAssertion explicitly.
    larkAppId: assertAppId, larkAppSecret: '', cliId: 'claude-code',
    clientAssertion: { command: '/usr/bin/signer', oauthBaseUrl: assertOauthBaseUrl },
    allowedUsers: [assertOwnerId], ownerOpenId: assertOwnerId,
  });
  const fallbackBots = fallbackCases.map(fixture => ({
    larkAppId: fixture.appId, larkAppSecret: 'test-secret', cliId: 'claude-code',
    allowedUsers: fixture.allowedUsers, ownerOpenId: fallbackOwnerId,
  }));
  const hostedCredentialRef = join(botmuxDir, 'hosted-oauth-credential.json');
  writeFileSync(hostedCredentialRef, JSON.stringify({
    hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID,
    generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION,
  }), { mode: 0o600 });
  const hostedBot = {
    larkAppId: hostedAppId, larkAppSecret: MACHINE_SECRET_CANARY, cliId: 'claude-code',
    allowedUsers: ['on_shared_union'], ownerOpenId: hostedOwnerId,
    larkTransport: {
      mode: 'hosted', platformUrl: hostedStack.edgeBase, credentialRef: hostedCredentialRef, hostedBotId: HOSTED_BOT_ID,
    },
  };
  writeFileSync(join(botmuxDir, 'bots.json'), JSON.stringify([...bots, ...fallbackBots, hostedBot]));
  writeFileSync(join(botmuxDir, '.dashboard-token'), managementToken, { mode: 0o600 });
  writeFileSync(join(botmuxDir, '.dashboard-secret'), 'feed-owner-test-secret', { mode: 0o600 });
  writeFileSync(join(botmuxDir, '.data-dir'), dataDir);
  for (const [index, [id, owner, token]] of entries.entries()) {
    writeFileSync(join(registryDir, `${id}.json`), JSON.stringify({
      larkAppId: id, botName: id, botIndex: index, ipcPort: 9, pid: process.pid,
      startedAt: Date.now(), lastHeartbeat: Date.now(), resolvedAllowedUsers: [owner],
    }));
    writeToken(id, owner, token);
  }
  writeFileSync(join(registryDir, `${preferredAppId}.json`), JSON.stringify({
    larkAppId: preferredAppId, botName: preferredAppId, botIndex: 2, ipcPort: 9, pid: process.pid,
    startedAt: Date.now(), lastHeartbeat: Date.now(), resolvedAllowedUsers: ['ou_first_candidate', preferredOwnerId],
  }));
  writeToken(preferredAppId, 'ou_first_candidate', 'first');
  writeToken(preferredAppId, preferredOwnerId, 'preferred');
  writeToken(secondAppId, 'ou_removed_owner', 'removed');
  // A valid legacy token must not let an unidentified owner bypass the guard.
  writeToken(unresolvedAppId, undefined, 'legacy');
  writeFileSync(join(registryDir, `${assertAppId}.json`), JSON.stringify({
    larkAppId: assertAppId, botName: assertAppId, botIndex: bots.length - 1, ipcPort: 9, pid: process.pid,
    startedAt: Date.now(), lastHeartbeat: Date.now(), resolvedAllowedUsers: [assertOwnerId],
  }));
  // A present owner token keeps this fixture out of the missing-token
  // user_login_required branch during whole-config aggregation tests; the
  // auth-url route itself does not need it.
  writeToken(assertAppId, assertOwnerId, 'assert-token');
  for (const [index, fixture] of fallbackCases.entries()) {
    if (fixture.resolvedAllowedUsers) {
      writeFileSync(join(registryDir, `${fixture.appId}.json`), JSON.stringify({
        larkAppId: fixture.appId, botName: fixture.appId, botIndex: index + bots.length,
        ipcPort: 9, pid: process.pid, startedAt: Date.now(),
        lastHeartbeat: fixture.lastHeartbeat ?? Date.now(), resolvedAllowedUsers: fixture.resolvedAllowedUsers,
      }));
    }
    writeToken(fixture.appId, fallbackOwnerId, 'fallback');
  }

  writeFileSync(join(registryDir, `${hostedAppId}.json`), JSON.stringify({
    larkAppId: hostedAppId, botName: hostedAppId, botIndex: bots.length + fallbackBots.length,
    ipcPort: 9, pid: process.pid, startedAt: Date.now(), lastHeartbeat: Date.now(),
    resolvedAllowedUsers: [hostedOwnerId],
  }));

  child = spawnTsEvalWithRepoImports(`
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
      if (url.hostname === 'open.feishu.cn' && url.pathname === '/open-apis/authen/v1/user_info') {
        const auth = new Headers(init?.headers).get('authorization');
        if (auth === 'Bearer hosted-exchange-access') {
          return new Response(JSON.stringify({ code: 0, data: { open_id: '${hostedOwnerId}', name: 'Hosted Owner' } }));
        }
        return new Response(JSON.stringify({ code: 99991663, msg: 'unexpected user token' }), { status: 403 });
      }
      if (url.hostname === 'open.feishu.cn' && url.pathname === '/open-apis/im/v1/groups') {
        // 测试可在隔离 HOME 的 .botmux 下写 feishu-mock-mode 选择上游失败语义：
        // user-token-expired=99991677（user token 过期）、invalid-user-token=99991668
        // （message 明确 invalid user token）、direct-401=空体 HTTP 401、
        // app-scope-denied=99991672（应用未申请 scope，不应导向用户重新授权）。
        try {
          const fs = await import('node:fs');
          const path = await import('node:path');
          const mode = fs.readFileSync(path.join(process.env.HOME ?? '', '.botmux', 'feishu-mock-mode'), 'utf8').trim();
          if (mode === 'user-token-expired') {
            return new Response(JSON.stringify({ code: 99991677, msg: 'token expire' }), { status: 200 });
          }
          if (mode === 'invalid-user-token') {
            return new Response(JSON.stringify({ code: 99991668, msg: 'Invalid user_access_token' }), { status: 200 });
          }
          if (mode === 'direct-401') {
            return new Response('', { status: 401 });
          }
          if (mode === 'app-scope-denied') {
            return new Response(JSON.stringify({
              code: 99991672,
              msg: 'Access denied. One of the following scopes is required: im:feed_group_v1:read',
            }), { status: 200 });
          }
          if (mode === 'mixed-auth') {
            // 有序混合失败：配置顺序第一的 cli_feed_owner（Bearer first）是应用
            // scope 错误 99991672（非用户授权）；第二的 cli_other_feed_owner
            // （Bearer second）是 user token 过期 99991677（真正需 OAuth 的 B）；
            // 其余 bot 也返回用户 token 失效，避免聚合被健康 bot 的成功列表提前返回。
            const authHeader = new Headers(init?.headers).get('authorization');
            if (authHeader === 'Bearer first') {
              return new Response(JSON.stringify({ code: 99991672, msg: 'app scope not granted' }), { status: 200 });
            }
            return new Response(JSON.stringify({ code: 99991677, msg: 'token expire' }), { status: 200 });
          }
          if (mode === 'upstream-401-app-scope') {
            return new Response(JSON.stringify({ code: 99991672, msg: 'app scope missing' }), { status: 401 });
          }
          if (mode === 'upstream-204') {
            // 204 是无 body 状态码：必须用 null body 构造（传 '' 会让 Response
            // 构造器抛 TypeError，并被下面的 marker catch 吞掉回落默认夹具）。
            return new Response(null, { status: 204 });
          }
        } catch { /* 无标记文件时走默认夹具 */ }
        const auth = new Headers(init?.headers).get('authorization');
        const name = {
          'Bearer first': 'first-owner-label', 'Bearer second': 'second-owner-label',
          'Bearer preferred': 'preferred-owner-label', 'Bearer fallback': 'fallback-owner-label',
          'Bearer removed': 'removed-owner-label', 'Bearer legacy': 'legacy-owner-label',
          'Bearer hosted-refresh-access': 'hosted-owner-label',
        }[auth] ?? '';
        return new Response(JSON.stringify(name
          ? { code: 0, data: { groups: [{ group_id: 'ofg_' + name, name, type: 'normal' }], has_more: false } }
          : { code: 99991663, msg: 'unexpected owner token' }), { status: name ? 200 : 403 });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
      throw new Error('External network disabled in feed-owner regression');
    };
    await import('./src/index-dashboard.js');
  `, {
    cwd: resolve('.'),
    env: {
      ...process.env,
      SESSION_DATA_DIR: dataDir,
      BOTS_CONFIG: join(botmuxDir, 'bots.json'),
      BOTMUX_DASHBOARD_PORT: '17991',
      BOTMUX_DASHBOARD_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      NODE_ENV: 'test',
      BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', chunk => { logs += String(chunk); });
  child.stderr?.on('data', chunk => { logs += String(chunk); });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(logs);
    try {
      const port = Number(readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8'));
      base = `http://127.0.0.1:${port}`;
      if ((await request('/__health')).ok) return;
    } catch { /* wait for the isolated dashboard */ }
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
  throw new Error(`Dashboard startup timeout: ${logs}`);
}, 25_000);

afterAll(async () => {
  try {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'close');
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try { await closed; } finally { clearTimeout(force); }
  } finally {
    if (hostedStack) await hostedStack.stop();
  }
});

describe('Dashboard feed groups with per-person OAuth tokens', () => {
  it('finishes a hosted pending callback without the link-issuing process or any direct app credential', async () => {
    // Simulate another Dashboard/daemon process having issued the link. This
    // Dashboard has not served auth-url or a feed-group read yet, so the callback
    // itself must load bots.json and assemble the app's HostedOAuthTransport.
    const state = 'ab'.repeat(32);
    const redirectUri = 'http://127.0.0.1:9768/callback';
    const pendingDir = join(dataDir, 'oauth-pending');
    mkdirSync(pendingDir, { recursive: true });
    const pendingPath = join(pendingDir, `${state}.json`);
    writeFileSync(pendingPath, JSON.stringify({
      state, appId: hostedAppId, appSecret: '', hosted: true, brand: 'feishu', redirectUri,
      openId: hostedOwnerId, authEpoch: 0, createdAt: Date.now(),
      scopes: ['im:message:readonly', 'offline_access', 'im:feed_group_v1:read', 'im:feed_group_v1:write'],
    }), { mode: 0o600 });
    const pendingText = readFileSync(pendingPath, 'utf8');
    expect(pendingText).not.toContain(HOSTED_HBT);
    expect(pendingText).not.toContain(MACHINE_SECRET_CANARY);

    const response = await fetch(`${base}/api/feed-groups/oauth-callback`, {
      method: 'POST',
      headers: {
        cookie: `botmux_dashboard_token=${managementToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ callbackUrl: `${redirectUri}?code=hosted-dashboard-code&state=${state}` }),
      signal: AbortSignal.timeout(5_000),
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.ok).toBe(true);
    const exchange = hostedStack!.requests.find(request => request.path.endsWith('/lark-oauth/exchange'));
    expect(exchange).toBeDefined();
    expect(JSON.parse(exchange!.bodyText!)).toEqual({ code: 'hosted-dashboard-code', redirectUri });
    expect(exchange!.bodyText).not.toContain('openApiBaseUrl');
  });

  it('refreshes a hosted owner token before reading that owner’s feed groups', async () => {
    writeFileSync(join(dataDir, `user-token-${hostedAppId}-${hostedOwnerId}.json`), JSON.stringify({
      appId: hostedAppId, brand: 'feishu', openId: hostedOwnerId,
      access_token: 'hosted-expired-access', refresh_token: 'hosted-legacy-refresh', token_type: 'Bearer',
      expires_at: '2020-01-01T00:00:00.000Z', refresh_expires_at: '2099-01-01T00:00:00.000Z',
      scope: 'im:feed_group_v1:read im:feed_group_v1:write',
    }), { mode: 0o600 });
    const response = await request(`/api/feed-groups?larkAppId=${hostedAppId}`);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({
      ok: true, larkAppId: hostedAppId, groups: [{ name: 'hosted-owner-label' }],
    });
    const refresh = hostedStack!.requests.find(request => request.path.endsWith('/lark-oauth/refresh'));
    expect(refresh).toBeDefined();
    expect(JSON.parse(refresh!.bodyText!)).toEqual({ refreshToken: 'hosted-legacy-refresh' });
  });

  it('reads labels after authorization when only the daemon has the resolved owner', async () => {
    const response = await request('/api/feed-groups');
    const body = await response.json();
    expect({ status: response.status, body }).toMatchObject({
      status: 200, body: { ok: true, larkAppId: appId, groups: [{ name: 'first-owner-label' }] },
    });
  });

  it('binds the OAuth callback to the owner resolved by that app daemon', async () => {
    const response = await request(`/api/feed-groups/auth-url?larkAppId=${appId}`);
    const body = await response.json();
    expect(response.status).toBe(200);
    const state = new URL(body.authUrl).searchParams.get('state')!;
    const pending = JSON.parse(readFileSync(join(dataDir, 'oauth-pending', `${state}.json`), 'utf8'));
    expect({ appId: pending.appId, openId: pending.openId }).toEqual({ appId, openId: ownerId });
  });

  it('keeps app-scoped owners separate and ignores a removed configured owner', async () => {
    const response = await request(`/api/feed-groups?larkAppId=${secondAppId}`);
    const body = await response.json();
    expect({ status: response.status, body }).toMatchObject({
      status: 200, body: { ok: true, larkAppId: secondAppId, groups: [{ name: 'second-owner-label' }] },
    });
  });

  it('prefers the configured owner when they are the second resolved administrator', async () => {
    const response = await request(`/api/feed-groups?larkAppId=${preferredAppId}`);
    const body = await response.json();
    expect({ status: response.status, body }).toMatchObject({
      status: 200, body: { ok: true, larkAppId: preferredAppId, groups: [{ name: 'preferred-owner-label' }] },
    });
  });

  it.each(fallbackCases)('uses the configured owner when $scenario', async fixture => {
    const response = await request(`/api/feed-groups?larkAppId=${fixture.appId}`);
    const body = await response.json();
    expect({ status: response.status, body }).toMatchObject({
      status: 200, body: { ok: true, larkAppId: fixture.appId, groups: [{ name: 'fallback-owner-label' }] },
    });
  });

  it.each([
    { appId: preferredAppId, owner: preferredOwnerId },
    { appId: fallbackCases[0].appId, owner: fallbackOwnerId },
  ])('binds OAuth to the configured owner for $appId', async fixture => {
    const response = await request(`/api/feed-groups/auth-url?larkAppId=${fixture.appId}`);
    const body = await response.json();
    expect(response.status).toBe(200);
    const state = new URL(body.authUrl).searchParams.get('state')!;
    const pending = JSON.parse(readFileSync(join(dataDir, 'oauth-pending', `${state}.json`), 'utf8'));
    expect({ appId: pending.appId, openId: pending.openId }).toEqual({ appId: fixture.appId, openId: fixture.owner });
  });

  it('passes clientAssertion through the real auth-url route for a keyless standalone bot', async () => {
    // Regression for the route-level wiring: deleting the explicit
    // bot.clientAssertion argument in src/dashboard.ts makes the fresh Dashboard
    // treat the empty secret as hosted and fail to build the OAuth URL.
    const response = await request(`/api/feed-groups/auth-url?larkAppId=${assertAppId}`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.authUrl).toContain(`${assertOauthBaseUrl}/open-apis/authen/v1/authorize`);
    const state = new URL(body.authUrl).searchParams.get('state')!;
    const pending = JSON.parse(readFileSync(join(dataDir, 'oauth-pending', `${state}.json`), 'utf8'));
    expect(pending.appId).toBe(assertAppId);
    expect(pending.clientAssertion?.oauthBaseUrl).toBe(assertOauthBaseUrl);
  });

  const markerPath = join(botmuxDir, 'feishu-mock-mode');
  async function withMockMode(mode: string, fn: () => Promise<void>): Promise<void> {
    writeFileSync(markerPath, mode);
    try {
      await fn();
    } finally {
      rmSync(markerPath, { force: true });
    }
  }

  it.each([
    ['user-token-expired', '99991677 user token expired'],
    ['invalid-user-token', '99991668 invalid user_access_token'],
    ['direct-401', 'empty HTTP 401'],
  ])('normalizes genuine user-token failure (%s) to user_login_required 401 with feishu-user scope', async mode => {
    await withMockMode(mode, async () => {
      const response = await request('/api/feed-groups');
      const body = await response.json();
      expect(response.status, `mode=${mode}`).toBe(401);
      expect(response.headers.get('x-botmux-auth-scope'), `mode=${mode}`).toBe('feishu-user');
      expect(body, `mode=${mode}`).toMatchObject({ ok: false, error: 'user_login_required' });
    });
  });

  it('does not turn an app-scope denial (99991672) into user re-authorization; preserves the raw code/message', async () => {
    await withMockMode('app-scope-denied', async () => {
      const response = await request('/api/feed-groups');
      const body = await response.json();
      // 应用未申请 scope 是应用配置问题：不归一为 user_login_required、不打
      // feishu-user scope（不触发/豁免全局遮罩的前提也不成立），原始码与
      // message 保留在 503 响应里供前端如实展示 + 重试。
      expect(response.status).toBe(503);
      expect(response.headers.get('x-botmux-auth-scope')).toBeNull();
      expect(body).toMatchObject({ ok: false, error: 'feishu_99991672' });
      expect(String(body.message)).toContain('scope');
    });
  });

  it('targets OAuth at the auth-recoverable bot when mixed per-bot failures occur in config order', async () => {
    // R4 P2-2：A=cli_feed_owner（配置第一）应用 scope 错误 99991672；
    // B=cli_other_feed_owner（第二）user token 过期 99991677。聚合 401 必须
    // 回传 B 的 loginAppId；前端据此请求 auth-url 时，OAuth 待办必须绑定 B
    // 的 owner（ou_other_app_owner），而不是默认选配置第一的 A。
    await withMockMode('mixed-auth', async () => {
      const list = await request('/api/feed-groups');
      const listBody = await list.json();
      expect(list.status).toBe(401);
      expect(list.headers.get('x-botmux-auth-scope')).toBe('feishu-user');
      expect(listBody).toMatchObject({ ok: false, error: 'user_login_required', loginAppId: secondAppId });

      const auth = await request(`/api/feed-groups/auth-url?larkAppId=${encodeURIComponent(listBody.loginAppId)}`);
      const authBody = await auth.json();
      expect(auth.status).toBe(200);
      const state = new URL(authBody.authUrl).searchParams.get('state')!;
      const pending = JSON.parse(readFileSync(join(dataDir, 'oauth-pending', `${state}.json`), 'utf8'));
      expect(pending.appId).toBe(secondAppId);
      expect(pending.openId).toBe(secondOwnerId);
    });
  });

  it('maps a non-user-auth upstream 401 on the per-app route to 502 without the Dashboard auth scope', async () => {
    await withMockMode('upstream-401-app-scope', async () => {
      const response = await request(`/api/feed-groups?larkAppId=${appId}`);
      const body = await response.json();
      expect(response.status).toBe(502);
      expect(response.headers.get('x-botmux-auth-scope')).toBeNull();
      expect(body).toMatchObject({ ok: false, error: 'feishu_99991672' });
    });
  });

  it('maps an upstream 204 empty body on the per-app route to 502 with the parse error code', async () => {
    await withMockMode('upstream-204', async () => {
      const response = await request(`/api/feed-groups?larkAppId=${appId}`);
      const body = await response.json();
      expect(response.status).toBe(502);
      expect(body).toMatchObject({ ok: false, error: 'feed_group_invalid_response' });
    });
  });

  it.each(['/api/feed-groups', '/api/feed-groups/auth-url'])('rejects %s without a descriptor or configured owner', async path => {
    const response = await request(`${path}?larkAppId=${unresolvedAppId}`);
    const body = await response.json();
    expect({ status: response.status, body }).toMatchObject({
      status: 409, body: { ok: false, error: 'feed_group_owner_unresolved' },
    });
  });
});
