/**
 * `botmux suspend --dry-run` uses the daemon's suspend plan when available
 * and retains the backend gate for daemons that only expose session rows.
 */
import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');
const APP_ID = 'cli_suspend_dry_run';
const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SESSIONS = [
  { sessionId: 'hc000001-1111-4111-8111-111111111111', backendType: 'hc' },
  { sessionId: 'zmx00001-1111-4111-8111-111111111111', backendType: 'zmx' },
  { sessionId: 'pty00001-1111-4111-8111-111111111111', backendType: 'pty' },
];

interface FakeDaemonOptions {
  listStatus?: 'idle' | 'working';
  preview?: { status: number; body?: unknown } | 'timeout' | 'truncated';
}

async function startFakeDaemon(options: FakeDaemonOptions) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    // The host health monitor probes newly-bound loopback ports. Keep those
    // probes out of the business request log; authenticated API routes below
    // are still the only suspend requests the CLI is expected to make.
    if (req.method === 'GET' && req.url === '/' && !req.headers['x-botmux-cli-auth']) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    requests.push(`${req.method} ${req.url}`);
    if (req.method === 'GET' && req.url === '/api/sessions/suspend-preview') {
      if (options.preview === 'timeout') return;
      if (options.preview === 'truncated') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '64' });
        res.write('{"ok":true,"sessions":[', () => res.destroy());
        return;
      }
      res.writeHead(options.preview?.status ?? 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(options.preview?.body ?? { error: 'not_found' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/api/sessions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ sessions: SESSIONS.map(s => ({ ...s, status: options.listStatus ?? 'idle' })) }));
      return;
    }
    res.writeHead(500);
    res.end('dry-run must not mutate');
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, requests };
}

function runCli(home: string, dataDir: string, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir };
    for (const key of ['BOTMUX_SESSION_ID', 'BOTMUX_LARK_APP_ID', 'BOTMUX_SEND_RELAY', 'BOTMUX_DAEMON_IPC_PORT', 'BOTMUX_COORDINATION_MODE']) {
      delete env[key];
    }
    const child = spawnTsScript(CLI_PATH, args, { env, stdio: ['ignore', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  });
}

async function runDryRun(options: FakeDaemonOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-suspend-dry-run-'));
  tempDirs.push(root);
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  mkdirSync(join(home, '.botmux'), { recursive: true });
  writeFileSync(join(home, '.botmux', '.dashboard-secret'), 'suspend-dry-run-secret', { mode: 0o600 });
  seedPersistedSessionRows(dataDir, APP_ID, Object.fromEntries(SESSIONS.map(s => [s.sessionId, {
    sessionId: s.sessionId,
    chatId: 'oc_dry_run',
    rootMessageId: `om_${s.backendType}`,
    title: `${s.backendType}-row`,
    status: 'active',
    createdAt: '2026-07-30T00:00:00.000Z',
    larkAppId: APP_ID,
    backendType: s.backendType,
  }])));
  const { port, requests } = await startFakeDaemon(options);
  mkdirSync(join(dataDir, 'dashboard-daemons'), { recursive: true });
  writeFileSync(join(dataDir, 'dashboard-daemons', `${APP_ID}.json`), JSON.stringify({
    larkAppId: APP_ID,
    ipcPort: port,
    lastHeartbeat: Date.now(),
  }));

  return { ...await runCli(home, dataDir, ['suspend', 'all', '--dry-run']), requests };
}

function lineFor(stdout: string, backend: string): string {
  return stdout.split('\n').find(line => line.includes(`${backend}-row`)) ?? '';
}

describe('botmux suspend --dry-run', () => {
  it('keeps the old backend prediction when the daemon has no preview route', async () => {
    const result = await runDryRun();

    expect(result.status, result.stderr).toBe(0);
    expect(lineFor(result.stdout, 'hc')).toMatch(/^· 将挂起: /);
    expect(lineFor(result.stdout, 'zmx')).toMatch(/^· 将挂起: /);
    expect(lineFor(result.stdout, 'pty')).toMatch(/^· 将拒绝/);
    expect(result.requests).toEqual(['GET /api/sessions/suspend-preview', 'GET /api/sessions']);
  });

  it('gets one authoritative preview even when the dashboard row reports working', async () => {
    const result = await runDryRun({
      listStatus: 'working',
      preview: {
        status: 200,
        body: {
          ok: true,
          sessions: [
            { sessionId: SESSIONS[0].sessionId, plan: 'suspend' },
            { sessionId: SESSIONS[1].sessionId, plan: 'defer' },
          ],
        },
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(lineFor(result.stdout, 'hc')).toMatch(/^· 将挂起: /);
    expect(lineFor(result.stdout, 'zmx')).toMatch(/^· 将排队/);
    expect(lineFor(result.stdout, 'pty')).toMatch(/^· 将失败（daemon 中会话不活跃）/);
    expect(result.requests).toEqual(['GET /api/sessions/suspend-preview']);
  });

  it.each([
    { status: 401 },
    { status: 503 },
    { status: 200, body: { ok: true, sessions: [{ sessionId: SESSIONS[0].sessionId }] } },
    'timeout',
    'truncated',
  ] as const)('marks an unusable preview as unknown without falling back (%j)', async (preview) => {
    const result = await runDryRun({ preview });

    expect(result.status, result.stderr).toBe(0);
    for (const { backendType } of SESSIONS) expect(lineFor(result.stdout, backendType)).toMatch(/^\? 未知/);
    expect(result.requests).toEqual(['GET /api/sessions/suspend-preview']);
  });
});
