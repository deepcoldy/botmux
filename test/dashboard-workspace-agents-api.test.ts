import { afterEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcess } from 'node:child_process';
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

async function start() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-workspace-api-'));
  roots.push(root);
  const home = join(root, 'home'), configDir = join(home, '.botmux'), data = join(configDir, 'data');
  const workspace = join(root, 'workspace');
  mkdirSync(data, { recursive: true });
  mkdirSync(workspace);
  const botsFile = join(configDir, 'bots.json');
  const bot = { larkAppId: 'cli_workspace_test', larkAppSecret: 'fixture-secret', cliId: 'codex', defaultWorkingDir: workspace };
  writeFileSync(botsFile, JSON.stringify([bot]));
  writeFileSync(join(configDir, '.env'), '');
  writeFileSync(join(configDir, '.dashboard-secret'), 'workspace-api-secret', { mode: 0o600 });
  const token = loadOrCreatePersistedToken(join(configDir, '.dashboard-token'));
  const index = join(root, 'index.html');
  writeFileSync(index, '<html><head></head><body>Workspace API fixture</body></html>');
  const child = spawnTsScript(resolve('test/helpers/dashboard-with-fixture-index.ts'), [], {
    cwd: resolve('.'), env: { ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data,
      BOTS_CONFIG: botsFile, BOTMUX_ONBOARDING_TEST_INDEX: index, BOTMUX_DASHBOARD_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PORT: String(await reserveWecomCorePort()), BOTMUX_DASHBOARD_PUBLIC_READONLY: 'true' },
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
      const base = `http://127.0.0.1:${port}`;
      if (port && (await fetch(base + '/api/settings', { headers: { cookie } })).ok) {
        writeFileSync(join(configDir, 'platform.json'), JSON.stringify({ platformUrl: 'http://127.0.0.1:1', machineId: 'fixture-machine', machineToken: 'fixture-token' }), { mode: 0o600 });
        return { base, cookie, bot, botsFile, workspace };
      }
    } catch { /* startup */ }
    await new Promise(done => setTimeout(done, 30));
  }
  throw new Error(`Dashboard failed to start: ${logs}`);
}

describe('workspace AGENTS.md behind real Dashboard auth and routing', () => {
  it('requires host authority and CSRF, reads offline bots, prevents path injection and detects edits/config changes', async () => {
    const { base, cookie, workspace, botsFile, bot } = await start();
    const path = '/api/bots/cli_workspace_test/workspace-agents';
    const coManager = { cookie, 'x-botmux-role': 'owner', 'x-botmux-actor': 'on_fixture_manager', 'x-botmux-scopes': 'dashboard:manage' };
    expect((await fetch(base + path)).status).toBe(401);
    expect((await fetch(base + path, { headers: coManager })).status).toBe(403);
    const shell = await (await fetch(base + '/', { headers: { cookie } })).text();
    const csrf = /<meta name="botmux-csrf" content="([^"]+)">/.exec(shell)?.[1];
    expect(csrf).toBeTruthy();
    const initialResponse = await fetch(base + path, { headers: { cookie } });
    expect(initialResponse.headers.get('cache-control')).toBe('no-store');
    const initial = await initialResponse.json();
    expect(initial).toMatchObject({ ok: true, exists: false, content: '' });
    const edit = { content: '# rules\n', expectedContent: '# rules\n', revision: initial.revision, directoryRevision: initial.directoryRevision };
    const put = (body: unknown, extra: Record<string, string> = {}) => fetch(base + path, { method: 'PUT',
      headers: { cookie, origin: base, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });
    expect((await put(edit)).status).toBe(403);
    expect((await put(edit, { 'x-botmux-csrf': csrf!, origin: 'http://foreign.test' })).status).toBe(403);
    expect((await put({ ...edit, path: '/tmp/unrelated-file' }, { 'x-botmux-csrf': csrf! })).status).toBe(400);
    const saved = await put(edit, { 'x-botmux-csrf': csrf! });
    expect(saved.status).toBe(200);
    const snapshot = await saved.json();
    const file = join(workspace, 'AGENTS.md');
    expect(readFileSync(file, 'utf8')).toBe('# rules\n');
    const versioned = { content: 'stale', revision: snapshot.revision, directoryRevision: snapshot.directoryRevision };
    writeFileSync(file, 'external');
    const conflict = await put(versioned, { 'x-botmux-csrf': csrf! });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: 'agents_changed' });
    expect(readFileSync(file, 'utf8')).toBe('external');
    const other = join(workspace, 'other');
    mkdirSync(other);
    writeFileSync(botsFile, JSON.stringify([{ ...bot, defaultWorkingDir: other }]));
    const changed = await put(versioned, { 'x-botmux-csrf': csrf! });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: 'workspace_changed' });
    expect((await fetch(base + '/api/bots/missing/workspace-agents', { headers: { cookie } })).status).toBe(404);
  }, 60_000);
});
