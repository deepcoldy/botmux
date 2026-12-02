// Production group aggregation and group list, with two isolated local daemon replies.
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { expect, it } from 'vitest';
import { loadOrCreatePersistedToken, loadOrCreateDashboardSecret } from '../src/dashboard/auth.js';
import { createDaemonClient } from '../src/dashboard/daemon-internal-client.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';

it('keeps known groups visible and distinguishes unread bot group lists from successful empty lists', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bmx-groups-coverage-'));
  const botDir = join(home, '.botmux');
  const dataDir = join(botDir, 'data');
  const registry = join(dataDir, 'dashboard-daemons');
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(botDir, '.data-dir'), dataDir + '\n');
  writeFileSync(join(botDir, '.env'), '');
  const botsPath = join(botDir, 'bots.json');
  writeFileSync(botsPath, '[]');
  const secret = loadOrCreateDashboardSecret(join(botDir, '.dashboard-secret'));
  const token = loadOrCreatePersistedToken(join(botDir, '.dashboard-token'));
  const members = [{ id: 'cli_alpha', name: 'Alpha' }, { id: 'cli_beta', name: 'Beta' }];
  const answers: { status: number; body: Record<string, unknown> }[] = [
    { status: 200, body: { chats: [{ chatId: 'oc_release', name: 'Release planning' }] } },
    { status: 503, body: {} },
  ];
  const daemons: Server[] = [];
  for (const [index, bot] of members.entries()) {
    const daemon = createServer((req, res) => {
      if (req.url === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return;
      }
      const reply = req.url === '/api/groups' ? answers[index]! : { status: 200, body: { sessions: [] } };
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
    daemons.push(daemon);
    daemon.listen(0, '127.0.0.1');
    await once(daemon, 'listening');
    writeFileSync(join(registry, bot.id + '.json'), JSON.stringify({ larkAppId: bot.id, botName: bot.name,
      botIndex: index, ipcPort: (daemon.address() as AddressInfo).port, pid: process.pid,
      startedAt: Date.now(), lastHeartbeat: Date.now() }));
  }
  const child = spawnTsScript(resolve('src/index-dashboard.ts'), [], { cwd: process.cwd(), env: {
    ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: botsPath,
    BOTMUX_DASHBOARD_PUBLIC_READONLY: 'true', BOTMUX_DASHBOARD_PORT: '0', BOTMUX_DASHBOARD_HOST: '127.0.0.1',
  }, stdio: 'ignore' });
  let browser: Browser | undefined;
  try {
    let origin = '';
    await expect.poll(async () => {
      try {
        origin = 'http://127.0.0.1:' + readFileSync(join(botDir, '.dashboard-port'), 'utf8').trim();
        return (await fetch(origin + '/__health')).ok;
      } catch { return false; }
    }, { timeout: 15000 }).toBe(true);
    const headers = { cookie: 'botmux_dashboard_token=' + token };
    const groups = () => fetch(origin + '/api/groups?refresh=1', { headers }).then(reply => reply.json());
    const partial = await groups();
    expect(partial.chats.map((row: { name: string }) => row.name)).toEqual(['Release planning']);
    expect(partial.unavailableBotIds).toEqual(['cli_beta']);
    for (const path of ['/api/groups', '/api/groups?view=names', '/api/groups?view=compact']) {
      const read = await fetch(origin + path, path === '/api/groups' ? {} : { headers });
      expect(read.status).toBe(200);
      expect((await read.json()).unavailableBotIds).toBeUndefined();
    }

    const internal = createDaemonClient({ dashboardUrl: origin, secret, appId: members[0]!.id, retries: 0 });
    for (const path of ['/__daemon/groups-matrix', '/__daemon/groups-matrix?scope=global']) {
      const response = await internal.request({ path });
      expect(response.status).toBe(200);
      expect(Object.keys(response.body as object).sort()).toEqual(['bots', 'chats']);
    }

    const client = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents:
      "import { renderGroupsPage } from './src/dashboard/web/groups-page.tsx'; renderGroupsPage(document.getElementById('root'));" },
      bundle: true, write: false, platform: 'browser', target: 'es2022', jsx: 'automatic', loader: { '.css': 'empty' } });
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium','/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
    const page = await browser.newPage();
    await page.context().addCookies([{ url: origin, name: 'botmux_dashboard_token', value: token }]);
    await page.route(origin + '/fixture', route => route.fulfill({ contentType: 'text/html', body: '<meta charset="utf-8"><div id="root"></div><script src="/entry.js"></script>' }));
    await page.route(origin + '/entry.js', route => route.fulfill({ contentType: 'text/javascript', body: client.outputFiles[0]!.text }));
    await page.goto(origin + '/fixture');
    await page.getByText('Release planning', { exact: true }).first().waitFor();
    const note = page.locator('.groups-page [role="status"]').filter({ hasText: 'Beta' });
    await note.waitFor({ timeout: 2500 });
    const reload = async () => {
      const response = page.waitForResponse(reply => new URL(reply.url()).pathname === '/api/groups'
        && new URL(reply.url()).searchParams.has('refresh'));
      await page.locator('#g-refresh').click();
      const result = await response;
      expect(result.status()).toBe(200);
      return result.json();
    };
    // Even a 200 with no roster is unknown; a valid empty list is authoritative.
    answers[0] = { status: 200, body: { chats: [] } };
    answers[1] = { status: 200, body: { error: 'still_unavailable' } };
    expect((await reload()).chats).toEqual([]);
    await expect.poll(() => page.getByText('Release planning', { exact: true }).count()).toBe(0);
    await note.waitFor();
    // Empty-state variant is asserted through a stable state hook (not pinned copy):
    // the partial-read empty is shown, the normal empty variant is not.
    const partialEmptyState = page.locator('#g-body[data-empty-state="partial"]');
    await partialEmptyState.waitFor({ timeout: 2500 });
    expect(await partialEmptyState.count()).toBe(1);
    expect(await page.locator('#g-body[data-empty-state="default"]').count()).toBe(0);
    answers[1] = { status: 200, body: { chats: [null, {}, { chatId: 'oc_valid', name: 'Verified sibling' }] } };
    expect((await reload()).chats.map((row: { chatId: string }) => row.chatId)).toEqual(['oc_valid']);
    await page.getByText('Verified sibling', { exact: true }).first().waitFor({timeout: 2500});
    await note.waitFor();
    const malformed = await groups();
    expect(malformed.chats.map((row: { chatId: string }) => row.chatId)).toEqual(['oc_valid']);
    answers[1] = { status: 200, body: { chats: [] } };
    expect((await reload()).unavailableBotIds).toBeUndefined();
    await page.locator('#g-body[data-empty-state="default"]').waitFor({ timeout: 5000 });
    expect(await page.locator('#g-body[data-empty-state="partial"]').count()).toBe(0);
    expect(await note.count()).toBe(0);
  } finally {
    await browser?.close();
    await killProcessTree(child);
    for (const daemon of daemons) {
      daemon.closeAllConnections();
      if (daemon.listening) await new Promise<void>(done => daemon.close(() => done()));
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 45000);
