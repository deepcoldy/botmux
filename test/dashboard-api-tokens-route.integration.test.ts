// Real Dashboard process + fake daemon IPC. The online row carries private Bot
// Defaults sentinels and the offline recovery row carries private CLI paths;
// no real bot, worker, external service, or host credential is touched.
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { createApiToken, revokeApiToken } from '../src/dashboard/api-tokens.js';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import { callDashboard } from '../src/cli/dashboard-endpoint.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';

async function request(base: string, path: string, headers: Record<string, string>, method = 'GET') {
  const response = await loopbackFetch(base + path, {
    method,
    headers,
    signal: AbortSignal.timeout(5_000),
  });
  const text = await response.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-JSON auth response */ }
  return { status: response.status, body, contentType: response.headers.get('content-type') };
}

it('projects online and offline /api/bots rows for status tokens and keeps them out of anonymous summary throttling', async () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-api-token-route-'));
  const home = join(root, 'home');
  const configDir = join(home, '.botmux');
  const dataDir = join(configDir, 'data');
  const registryDir = join(dataDir, 'dashboard-daemons');
  const botsPath = join(configDir, 'bots.json');
  let dashboard: ChildProcess | undefined;
  const daemon = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': isolated fixture\n\n');
      return;
    }
    if (req.method === 'GET' && req.url === '/api/sessions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"sessions":[]}');
      return;
    }
    if (req.method === 'GET' && req.url === '/api/schedules') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"schedules":[]}');
      return;
    }
    if (req.method === 'GET' && req.url === '/api/bot-default-oncall') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        larkAppId: 'cli-scoped-online',
        cliId: 'codex',
        autoStartOnGroupJoinPrompt: 'PRIVATE_BUSINESS_INSTRUCTION_SENTINEL',
        autoStartOnGroupJoinSeed: 'PRIVATE_TOPIC_SEED_SENTINEL',
        startupCommands: '/private-command PRIVATE_STARTUP_SENTINEL',
        customPassthroughCommands: '/private-passthrough',
        defaultWorkingDir: '/private/customer-project-sentinel',
        schedulePreconditionFileRoot: '/private/host-authority-sentinel',
        sandboxNetworkPolicy: { mode: 'custom', sentinel: 'PRIVATE_NETWORK_SENTINEL' },
        sandboxPaths: { readOnly: ['/private/sandbox-sentinel'] },
        envKeys: ['PRIVATE_ENV_KEY_SENTINEL'],
        logicalSessionCount: 2,
        residentSessionCount: 1,
        dormantSessionCount: 0,
        defaultOncall: { enabled: false, workingDir: '', since: 0 },
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"ok":false,"error":"unexpected_route"}');
  });

  try {
    mkdirSync(registryDir, { recursive: true, mode: 0o700 });
    chmodSync(configDir, 0o700);
    writeFileSync(join(configDir, '.dashboard-secret'), 'scoped-route-isolated-secret', { mode: 0o600 });
    writeFileSync(join(configDir, '.data-dir'), `${dataDir}\n`, { mode: 0o600 });
    writeFileSync(join(configDir, '.env'), '', { mode: 0o600 });
    writeFileSync(botsPath, JSON.stringify([
      {
        larkAppId: 'cli-scoped-online', larkAppSecret: 'ONLINE_APP_SECRET_NEVER_RETURN',
        name: 'Scoped online fixture', cliId: 'codex',
      },
      {
        larkAppId: 'cli-scoped-offline', larkAppSecret: 'OFFLINE_APP_SECRET_NEVER_RETURN',
        name: 'Scoped offline fixture', cliId: 'claude-code',
        cliPathOverride: '/private/offline-cli-sentinel', cliConfigDir: '/private/offline-config-sentinel',
      },
    ]));
    const scoped = createApiToken({
      name: 'status-monitor', scopes: ['status:read'], ttl: '1h',
      tokensPath: join(configDir, '.api-tokens.json'),
    });
    const legacyToken = loadOrCreatePersistedToken(join(configDir, '.dashboard-token'));

    daemon.listen(0, '127.0.0.1');
    await once(daemon, 'listening');
    const address = daemon.address();
    if (!address || typeof address === 'string') throw new Error('missing fake daemon port');
    writeFileSync(join(registryDir, 'cli-scoped-online.json'), JSON.stringify({
      larkAppId: 'cli-scoped-online', botName: 'Scoped online fixture', botIndex: 0,
      ipcPort: address.port, pid: process.pid, startedAt: Date.now(), lastHeartbeat: Date.now(),
    }));

    dashboard = spawnTsScript(resolve('src/index-dashboard.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: botsPath,
        BOTMUX_BOTS_CONFIG: botsPath,
        BOTMUX_DASHBOARD_PORT: '0',
        BOTMUX_DASHBOARD_HOST: '127.0.0.1',
        BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    dashboard.stdout?.on('data', chunk => { logs += String(chunk); });
    dashboard.stderr?.on('data', chunk => { logs += String(chunk); });
    const bearer = { authorization: `Bearer ${scoped.token}` };
    let base = '';
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (dashboard.exitCode !== null || dashboard.signalCode !== null) throw new Error(`Dashboard exited: ${logs}`);
      try {
        const port = Number(readFileSync(join(configDir, '.dashboard-port'), 'utf8').trim());
        if (port) {
          const candidate = `http://127.0.0.1:${port}`;
          if ((await request(candidate, '/api/bots', bearer)).status === 200) {
            base = candidate;
            break;
          }
        }
      } catch { /* dashboard is still starting */ }
      await new Promise(done => setTimeout(done, 40));
    }
    expect(base, logs).not.toBe('');

    const owner = await request(base, '/api/bots', { cookie: `botmux_dashboard_token=${legacyToken}` });
    expect(owner.status).toBe(200);
    const ownerOnline = owner.body.bots.find((row: any) => row.larkAppId === 'cli-scoped-online');
    const ownerOffline = owner.body.bots.find((row: any) => row.larkAppId === 'cli-scoped-offline');
    expect(ownerOnline).toMatchObject({
      autoStartOnGroupJoinPrompt: 'PRIVATE_BUSINESS_INSTRUCTION_SENTINEL',
      startupCommands: '/private-command PRIVATE_STARTUP_SENTINEL',
      defaultWorkingDir: '/private/customer-project-sentinel',
    });
    expect(ownerOffline).toMatchObject({
      cliPathOverride: '/private/offline-cli-sentinel', cliConfigDir: '/private/offline-config-sentinel',
    });

    const status = await request(base, '/api/bots', bearer);
    expect(status.status).toBe(200);
    expect(status.body.bots).toHaveLength(2);
    expect(status.body.bots.find((row: any) => row.larkAppId === 'cli-scoped-online')).toEqual({
      larkAppId: 'cli-scoped-online', botName: 'Scoped online fixture', cliId: 'codex',
      apiOnly: false, online: true, botIndex: 0,
      logicalSessionCount: 2, residentSessionCount: 1, dormantSessionCount: 0,
    });
    expect(status.body.bots.find((row: any) => row.larkAppId === 'cli-scoped-offline')).toEqual({
      larkAppId: 'cli-scoped-offline', botName: 'Scoped offline fixture', cliId: 'claude-code',
      apiOnly: false, online: false, botIndex: 1,
      logicalSessionCount: 0, residentSessionCount: 0, dormantSessionCount: 0,
    });
    const scopedRaw = JSON.stringify(status.body);
    for (const sentinel of [
      'PRIVATE_BUSINESS_INSTRUCTION_SENTINEL', 'PRIVATE_STARTUP_SENTINEL', 'PRIVATE_NETWORK_SENTINEL',
      'PRIVATE_ENV_KEY_SENTINEL', '/private/customer-project-sentinel', '/private/host-authority-sentinel',
      '/private/offline-cli-sentinel', '/private/offline-config-sentinel',
      'ONLINE_APP_SECRET_NEVER_RETURN', 'OFFLINE_APP_SECRET_NEVER_RETURN',
    ]) {
      expect(scopedRaw).not.toContain(sentinel);
    }

    // Eight authenticated polls must not enter the five-per-ten-seconds anonymous bucket.
    for (let i = 0; i < 8; i++) {
      expect((await request(base, '/api/dashboard/v1/summary', bearer)).status).toBe(200);
    }

    const malformed = await request(base, '/api/bots', { authorization: 'Bearer' });
    expect(malformed).toMatchObject({
      status: 401, body: { ok: false, error: 'api_token_invalid' },
    });
    expect(malformed.contentType).toContain('application/json');
    expect((await request(base, '/api/bots', bearer, 'HEAD')).status).toBe(403);

    // Route-level HMAC loopback check on POST /__cli/sync-api-tokens:
    // 1) Unsigned request is rejected with 400 missing_headers.
    expect((await request(base, '/__cli/sync-api-tokens', {}, 'POST')).status).toBe(400);
    // 2) Tampered HMAC headers are rejected with 401 unauthorized.
    expect((await request(base, '/__cli/sync-api-tokens', {
      'x-botmux-cli-ts': String(Date.now()),
      'x-botmux-cli-nonce': 'bad-nonce',
      'x-botmux-cli-auth': 'deadbeef',
    }, 'POST')).status).toBe(401);
    // 3) Valid signed loopback call tears down an active /events SSE connection for a revoked API token.
    const sseToken = createApiToken({
      name: 'sse-watcher',
      scopes: ['sessions:read'],
      ttl: '1h',
      tokensPath: join(configDir, '.api-tokens.json'),
    });
    const sseController = new AbortController();
    const sseRes = await loopbackFetch(`${base}/events`, {
      method: 'GET',
      headers: { authorization: `Bearer ${sseToken.token}` },
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();
    // Wait until the SSE stream sends its initial frame so authSessionConnections has registered it.
    const firstChunk = await Promise.race([
      reader!.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('sse initial frame timeout')), 5_000)),
    ]);
    expect(firstChunk.done).toBe(false);

    revokeApiToken({ id: sseToken.record.id, tokensPath: join(configDir, '.api-tokens.json') });
    const dashboardPort = Number(readFileSync(join(configDir, '.dashboard-port'), 'utf8').trim());
    const syncRes = await callDashboard({
      configDir,
      defaultPort: dashboardPort,
      path: '/__cli/sync-api-tokens',
      requestTimeoutMs: 5_000,
    });
    expect(syncRes.ok).toBe(true);

    // The revoked token's live SSE stream must close promptly after /__cli/sync-api-tokens.
    const streamClosed = await Promise.race([
      (async () => {
        try {
          for (;;) {
            const next = await reader!.read();
            if (next.done) return true;
          }
        } catch {
          return true;
        }
      })(),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5_000)),
    ]);
    sseController.abort();
    expect(streamClosed).toBe(true);
  } finally {
    if (dashboard && dashboard.exitCode === null && dashboard.signalCode === null) {
      const closed = once(dashboard, 'close');
      dashboard.kill('SIGTERM');
      const killer = setTimeout(() => dashboard?.kill('SIGKILL'), 5_000);
      try { await closed; } finally { clearTimeout(killer); }
    }
    daemon.closeAllConnections();
    if (daemon.listening) await new Promise<void>(done => daemon.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
