import { isInsideDir } from './helpers/require-fenced-data-dir.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { cliAuthBind, signCliAuth } from '../src/dashboard/auth.js';
import { mergeSafeInsightOverviews } from '../src/services/insight/report.js';

const botmuxDir = join(homedir(), '.botmux');
if (!isInsideDir(botmuxDir, process.env.__TEST_DATA_DIR_FENCE)) {
  throw new Error(`refusing to run: ${botmuxDir} is not inside the test fence`);
}
const dataDir = join(botmuxDir, 'data');
const registryDir = join(dataDir, 'dashboard-daemons');
const botsPath = join(botmuxDir, 'bots.json');
const fakeBin = join(botmuxDir, 'fake-bin');
const larkStarted = join(botmuxDir, 'lark-started');
const larkRelease = join(botmuxDir, 'lark-release');
const token = 'first-screen-test-token';
const servers: Server[] = [];
const roleCalls = new Map<string, number>();
const roleDelays = new Map<string, number>();
const roleHangs = new Map<string, boolean>();
const oncallCalls = new Map<string, number>();
const oncallHangs = new Map<string, boolean>();
const insightCalls = new Map<string, number>();
let insightGate: Promise<void> | null = null;
let child: ChildProcess;
let logs = '';
let origin = '';

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

async function fakeDaemon(appId: string, botIndex: number, hangOncall = false): Promise<void> {
  let model = 'before-write';
  oncallHangs.set(appId, hangOncall);
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://daemon').pathname;
    let body: any;
    if (path === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\n\n');
      return;
    }
    if (path === '/api/bot-default-oncall') {
      oncallCalls.set(appId, (oncallCalls.get(appId) ?? 0) + 1);
      if (oncallHangs.get(appId)) return;
      body = { larkAppId: appId, botName: appId, cliId: 'codex', model, defaultOncall: { enabled: false, workingDir: '', since: 0 } };
    } else if (path === '/api/bot-agent' && req.method === 'PUT') {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const parsed = JSON.parse(raw || '{}');
      model = String(parsed.model ?? '');
      body = { ok: true, cliId: 'codex', model };
    } else if (path === '/api/role-profiles') {
      roleCalls.set(appId, (roleCalls.get(appId) ?? 0) + 1);
      if (roleHangs.get(appId)) return;
      const delay = roleDelays.get(appId) ?? 0;
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      body = { larkAppId: appId, profiles: [{ profileId: `role-${appId}`, entryCount: 1, updatedAt: 1, hasCurrentBotEntry: true }] };
    } else if (path === '/api/insights/summary') {
      insightCalls.set(appId, (insightCalls.get(appId) ?? 0) + 1);
      if (insightGate) await insightGate;
      const limit = Number(new URL(req.url ?? '/', 'http://daemon').searchParams.get('limit') ?? 200);
      const overview = mergeSafeInsightOverviews([], { limit });
      overview.meta.totalSessions = insightCalls.get(appId)!;
      body = { overview };
    } else if (path === '/api/sessions') body = { sessions: [] };
    else if (path === '/api/schedules') body = { schedules: [] };
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  writeFileSync(join(registryDir, `${appId}.json`), JSON.stringify({
    larkAppId: appId, botName: appId, botIndex, cliId: 'codex',
    ipcPort: (server.address() as AddressInfo).port, pid: process.pid,
    startedAt: Date.now(), lastHeartbeat: Date.now(),
  }));
}

async function request(path: string, timeoutMs = 5_000): Promise<{ status: number; body: any }> {
  const response = await loopbackFetch(origin + path, {
    headers: { cookie: `botmux_dashboard_token=${token}` }, signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status, body: await response.json() };
}

async function writeJson(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await loopbackFetch(origin + path, {
    method: 'PUT', headers: { cookie: `botmux_dashboard_token=${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  });
  return { status: response.status, body: await response.json() };
}

async function cliCurrent(secret: string): Promise<{ status: number; body: any }> {
  const port = Number(new URL(origin).port);
  const attempt = signCliAuth(secret, cliAuthBind('POST', '/__cli/current', port));
  const response = await loopbackFetch(`${origin}/__cli/current`, {
    method: 'POST',
    headers: {
      'x-botmux-cli-ts': attempt.ts,
      'x-botmux-cli-nonce': attempt.nonce,
      'x-botmux-cli-auth': attempt.sig,
    },
    signal: AbortSignal.timeout(5_000),
  });
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  mkdirSync(registryDir, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(botsPath, JSON.stringify([
    { larkAppId: 'cli_first_a', larkAppSecret: 'test-secret', cliId: 'codex', brand: 'feishu' },
    { larkAppId: 'cli_first_b', larkAppSecret: 'test-secret', cliId: 'codex', brand: 'feishu' },
  ]));
  writeFileSync(join(botmuxDir, '.dashboard-token'), token, { mode: 0o600 });
  writeFileSync(join(botmuxDir, '.dashboard-secret'), 'A'.repeat(43), { mode: 0o600 });
  const fakeLark = join(fakeBin, 'lark-cli');
  writeFileSync(fakeLark, `#!/bin/sh\nprintf started > ${JSON.stringify(larkStarted)}\nwhile [ ! -f ${JSON.stringify(larkRelease)} ]; do sleep 0.05; done\nprintf 'lark-cli 1.2.3\\n'\n`);
  chmodSync(fakeLark, 0o755);
  await fakeDaemon('cli_first_a', 0);
  await fakeDaemon('cli_first_b', 1, true);

  child = spawnTsEvalWithRepoImports(`await import('./src/index-dashboard.js');`, {
    cwd: resolve('.'),
    env: {
      ...process.env,
      SESSION_DATA_DIR: dataDir,
      BOTS_CONFIG: botsPath,
      BOTMUX_BOTS_CONFIG: botsPath,
      BOTMUX_GLOBAL_CONFIG_FILE: join(botmuxDir, 'config.json'),
      BOTMUX_DASHBOARD_PORT: String(await freePort()),
      BOTMUX_DASHBOARD_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      PATH: fakeBin + delimiter + (process.env.PATH ?? ''),
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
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
      const health = await loopbackFetch(`http://127.0.0.1:${port}/__health`, { signal: AbortSignal.timeout(1_000) });
      if (health.ok) { origin = `http://127.0.0.1:${port}`; return; }
    } catch { /* wait for isolated dashboard */ }
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Dashboard startup timeout: ${logs}`);
}, 30_000);

afterAll(async () => {
  writeFileSync(larkRelease, 'release');
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'close');
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try { await closed; } finally { clearTimeout(force); }
  }
  rmSync(larkStarted, { force: true });
  rmSync(larkRelease, { force: true });
});

describe('Dashboard first-screen routes', () => {
  it('serves insights from the authenticated aggregate cache and deduplicates forced refreshes', async () => {
    insightCalls.clear();
    const totalCalls = () => [...insightCalls.values()].reduce((sum, count) => sum + count, 0);
    const first = await request('/api/insights/summary?limit=200');
    expect(first.status).toBe(200);
    expect(first.body.overview.meta.totalSessions).toBe(2);
    expect(totalCalls()).toBe(2);

    const cached = await request('/api/insights/summary?limit=200');
    expect(cached.body.overview.meta.totalSessions).toBe(2);
    expect(totalCalls()).toBe(2);

    const anonymous = await loopbackFetch(`${origin}/api/insights/summary?limit=200`, {
      signal: AbortSignal.timeout(2_000),
    });
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain('totalSessions');
    expect(totalCalls()).toBe(2);

    let release!: () => void;
    insightGate = new Promise<void>(resolve => { release = resolve; });
    try {
      const left = request('/api/insights/summary?limit=200&refresh=1');
      const right = request('/api/insights/summary?limit=200&refresh=1');
      await vi.waitFor(() => expect(totalCalls()).toBe(4), { timeout: 2_000 });
      release();
      const [forcedLeft, forcedRight] = await Promise.all([left, right]);
      expect(forcedLeft.body.overview.meta.totalSessions).toBe(4);
      expect(forcedRight.body.overview.meta.totalSessions).toBe(4);
      expect(totalCalls()).toBe(4);
    } finally {
      release();
      insightGate = null;
    }
  });

  it('targets role discovery to one daemon and keeps the unscoped aggregate contract', async () => {
    roleCalls.clear();
    const scoped = await request('/api/role-profiles?bot=cli_first_a');
    expect(scoped.status).toBe(200);
    expect(scoped.body.profiles).toHaveLength(1);
    expect(scoped.body.profiles[0].botEntries).toEqual([{ larkAppId: 'cli_first_a', hasEntry: true }]);
    expect(Object.fromEntries(roleCalls)).toEqual({ cli_first_a: 1 });

    roleCalls.clear();
    const all = await request('/api/role-profiles');
    expect(all.body.profiles.map((profile: any) => profile.profileId).sort()).toEqual(['role-cli_first_a', 'role-cli_first_b']);
    expect(Object.fromEntries(roleCalls)).toEqual({ cli_first_a: 1, cli_first_b: 1 });

    roleCalls.clear();
    expect((await request('/api/role-profiles?bot=cli_missing')).body).toEqual({ profiles: [] });
    expect(roleCalls.size).toBe(0);
  });

  it('keeps delayed healthy role profiles in scoped and full-fleet aggregates', async () => {
    roleDelays.set('cli_first_b', 2_200);
    try {
      const scoped = await request('/api/role-profiles?bot=cli_first_b');
      expect(scoped.status).toBe(200);
      expect(scoped.body.profiles.map((profile: any) => profile.profileId)).toEqual(['role-cli_first_b']);

      const all = await request('/api/role-profiles');
      expect(all.status).toBe(200);
      expect(all.body.profiles.map((profile: any) => profile.profileId).sort()).toEqual(['role-cli_first_a', 'role-cli_first_b']);
      expect(all.body.profiles.find((profile: any) => profile.profileId === 'role-cli_first_b')?.botEntries)
        .toEqual([{ larkAppId: 'cli_first_b', hasEntry: true }]);
    } finally {
      roleDelays.set('cli_first_b', 0);
    }
  }, 12_000);

  it('bounds a fully hung role daemon while preserving healthy profiles', async () => {
    roleHangs.set('cli_first_b', true);
    try {
      const started = performance.now();
      const result = await request('/api/role-profiles', 8_000);
      expect(performance.now() - started).toBeLessThan(8_000);
      expect(result.status).toBe(200);
      expect(result.body.profiles.map((profile: any) => profile.profileId)).toEqual(['role-cli_first_a']);
    } finally {
      roleHangs.set('cli_first_b', false);
    }
  }, 12_000);

  it('re-reads the dashboard secret for CLI HMAC after an equal-length rewrite', async () => {
    const secretPath = join(botmuxDir, '.dashboard-secret');
    const oldSecret = 'A'.repeat(43);
    const newSecret = 'C'.repeat(43);
    try {
      expect((await cliCurrent(oldSecret)).status).toBe(200);
      writeFileSync(secretPath, newSecret, { mode: 0o600 });
      const oldAfter = await cliCurrent(oldSecret);
      expect(oldAfter.status).toBe(401);
      expect(oldAfter.body.reason).toBe('sig_mismatch');
      expect((await cliCurrent(newSecret)).status).toBe(200);
    } finally {
      writeFileSync(secretPath, oldSecret, { mode: 0o600 });
    }
  });

  it('answers settings before lark-cli returns, then publishes the async result', async () => {
    rmSync(larkStarted, { force: true });
    rmSync(larkRelease, { force: true });
    const cold = await request('/api/settings', 2_000);
    expect(cold.status).toBe(200);
    expect(cold.body.settings.vcMeetingAgent.larkCliVersion).toBeNull();
    expect(cold.body.settings.vcMeetingAgent.larkCliProbePending).toBe(true);
    const startedDeadline = Date.now() + 2_000;
    while (!existsSync(larkStarted) && Date.now() < startedDeadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    expect(existsSync(larkStarted)).toBe(true);

    writeFileSync(larkRelease, 'release');
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const current = await request('/api/settings');
      if (current.body.settings.vcMeetingAgent.larkCliVersion === '1.2.3') {
        expect(current.body.settings.vcMeetingAgent.larkCliMeetsRequirement).toBe(true);
        expect(current.body.settings.vcMeetingAgent.larkCliProbePending).toBe(false);
        return;
      }
      await new Promise(r => setTimeout(r, 30));
    }
    throw new Error(`async lark-cli result was not published: ${logs}`);
  });

  it('coalesces concurrent roster reads into one oncall request per healthy daemon', async () => {
    oncallHangs.set('cli_first_b', true);
    oncallCalls.clear();
    const [left, right] = await Promise.all([request('/api/bots', 4_000), request('/api/bots', 4_000)]);
    expect(left.status).toBe(200);
    expect(right.status).toBe(200);
    expect(oncallCalls.get('cli_first_a')).toBe(1);
  });


  it('bounds a hung oncall daemon without losing healthy rows', async () => {
    oncallHangs.set('cli_first_b', true);
    const started = performance.now();
    const result = await request('/api/bots', 4_000);
    oncallHangs.set('cli_first_b', false);
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(result.status).toBe(200);
    const rows = result.body.bots as any[];
    expect(rows.find(row => row.larkAppId === 'cli_first_a')?.error).toBeUndefined();
    expect(rows.find(row => row.larkAppId === 'cli_first_b')?.error).toBeTruthy();
  });

  it('immediately sees a daemon write and a bots.json rewrite', async () => {
    oncallHangs.set('cli_first_b', false);
    const before = await request('/api/bots', 4_000);
    expect(before.body.bots.find((row: any) => row.larkAppId === 'cli_first_a')?.model).toBe('before-write');

    const saved = await writeJson('/api/bots/cli_first_a/agent', { cliId: 'codex', model: 'after-write' });
    expect(saved.status).toBe(200);

    const rewritten = [
      { larkAppId: 'cli_first_a', larkAppSecret: 'test-secret', cliId: 'codex', brand: 'lark' },
      { larkAppId: 'cli_first_b', larkAppSecret: 'test-secret', cliId: 'codex', brand: 'lark' },
    ];
    writeFileSync(botsPath, JSON.stringify(rewritten));
    // A proxied mutation invalidates oncall immediately, while bots.json is also
    // read afresh for the external brand rewrite below.
    const next = await request('/api/bots', 4_000);
    expect(next.body.bots.find((row: any) => row.larkAppId === 'cli_first_a')?.model).toBe('after-write');
    expect(next.body.bots.find((row: any) => row.larkAppId === 'cli_first_a')?.brand).toBe('lark');
  }, 12_000);
});
