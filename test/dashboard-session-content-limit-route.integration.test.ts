// Real dashboard process + topic index: Top-N limit must keep session rows and
// their content-search snippets in the same selected set and order.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { createSession, init } from '../src/services/session-store.js';
import { syncTopicIndex } from '../src/services/topic-search/index-store.js';

const distDashboard = resolve('dist/index-dashboard.js');
const distQuery = resolve('dist/index-topic-search-query.js');
const describeWithDist = existsSync(distDashboard) && existsSync(distQuery) ? describe : describe.skip;

describeWithDist('Dashboard content search limit', () => {
  let root = '';
  let child: ChildProcess | undefined;
  const daemons: Server[] = [];

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      timer.unref();
      try { await closed; } finally { clearTimeout(timer); }
    }
    for (const daemon of daemons.splice(0)) {
      daemon.closeAllConnections();
      if (daemon.listening) await new Promise<void>(done => daemon.close(() => done()));
    }
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
  });

  it('filters contentMatches to the selected sessions and preserves their order', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-content-limit-'));
    const home = join(root, 'home');
    const botmuxDir = join(home, '.botmux');
    const dataDir = join(botmuxDir, 'data');
    mkdirSync(join(dataDir, 'dashboard-daemons'), { recursive: true });
    mkdirSync(join(dataDir, 'queues'), { recursive: true });

    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    init('cli-content-limit');
    const first = createSession('oc_content', 'om_content_a', 'Content A', 'group', 'thread');
    const second = createSession('oc_content', 'om_content_b', 'Content B', 'group', 'thread');
    init('cli_detached', { owner: false });
    vi.unstubAllEnvs();

    const marker = 'zzcontentlimitneedle';
    for (const anchor of ['om_content_a', 'om_content_b']) {
      writeFileSync(join(dataDir, 'queues', `${anchor}.jsonl`), JSON.stringify({
        messageId: `${anchor}-msg`,
        content: `${marker} ${anchor}`,
        createTime: Date.now(),
        senderType: 'user',
      }) + '\n');
    }
    await syncTopicIndex(dataDir);

    const botsPath = join(botmuxDir, 'bots.json');
    writeFileSync(botsPath, JSON.stringify([{
      larkAppId: 'cli-content-limit', larkAppSecret: 'fixture-only', botName: 'Content Bot', cliId: 'codex',
    }]));
    writeFileSync(join(botmuxDir, '.dashboard-secret'), 'isolated-content-limit-secret', { mode: 0o600 });
    writeFileSync(join(botmuxDir, '.data-dir'), `${dataDir}\n`, { mode: 0o600 });
    writeFileSync(join(botmuxDir, '.env'), '', { mode: 0o600 });
    const token = loadOrCreatePersistedToken(join(botmuxDir, '.dashboard-token'));

    const rows = [
      {
        sessionId: second.sessionId, status: 'working', title: 'Second',
        larkAppId: 'cli-content-limit', cliId: 'codex', chatId: 'oc_content',
        rootMessageId: 'om_content_b', threadId: 'omt_content_b',
        lastMessageAt: Date.now() + 2_000, spawnedAt: Date.now() - 10_000,
      },
      {
        sessionId: first.sessionId, status: 'working', title: 'First',
        larkAppId: 'cli-content-limit', cliId: 'codex', chatId: 'oc_content',
        rootMessageId: 'om_content_a', threadId: 'omt_content_a',
        lastMessageAt: Date.now() + 1_000, spawnedAt: Date.now() - 10_000,
      },
    ];

    const daemon = createServer((req, res) => {
      if (req.url === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': fixture\n\n');
        return;
      }
      if (req.url === '/api/sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ sessions: rows }));
        return;
      }
      if (req.url === '/api/schedules') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ schedules: [] }));
        return;
      }
      res.writeHead(404); res.end();
    });
    daemon.listen(0, '127.0.0.1');
    await once(daemon, 'listening');
    daemons.push(daemon);
    const port = (daemon.address() as import('node:net').AddressInfo).port;
    writeFileSync(join(dataDir, 'dashboard-daemons', 'cli-content-limit.json'), JSON.stringify({
      larkAppId: 'cli-content-limit', botName: 'Content Bot', botIndex: 0,
      ipcPort: port, pid: process.pid, startedAt: Date.now(), lastHeartbeat: Date.now(),
    }));

    const provider = tsRunnerPrefix();
    child = spawnTsScript(distDashboard, [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: botsPath,
        BOTMUX_DASHBOARD_HOST: '127.0.0.1',
        BOTMUX_DASHBOARD_PORT: String(30_000 + (process.pid % 10_000)),
        BOTMUX_COORDINATION_MODE: 'disabled',
        BOTMUX_COORDINATION_PROVIDER_BIN: provider.command,
        BOTMUX_COORDINATION_PROVIDER_ARGS_JSON: JSON.stringify([...provider.prefixArgs, resolve('test/fixtures/durable-coordination-provider.ts')]),
        BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout?.on('data', chunk => { logs += String(chunk); });
    child.stderr?.on('data', chunk => { logs += String(chunk); });

    const origin = await new Promise<string>((resolveOrigin, reject) => {
      const deadline = Date.now() + 15_000;
      const timer = setInterval(() => {
        if (child?.exitCode !== null) {
          clearInterval(timer);
          reject(new Error(`Dashboard exited early\n${logs}`));
          return;
        }
        try {
          const candidate = `http://127.0.0.1:${readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8').trim()}`;
          void loopbackFetch(`${candidate}/api/sessions`, {
            headers: { cookie: `botmux_dashboard_token=${token}` },
            signal: AbortSignal.timeout(500),
          }).then(response => response.json()).then(body => {
            if (body?.sessions?.length === 2) {
              clearInterval(timer);
              resolveOrigin(candidate);
            }
          }).catch(() => {});
        } catch { /* port file not ready */ }
        if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Dashboard did not become ready\n${logs}`));
        }
      }, 100);
    });

    const auth = { cookie: `botmux_dashboard_token=${token}` };
    const content = await loopbackFetch(
      `${origin}/api/sessions?view=content&q=${marker}`,
      { headers: auth, signal: AbortSignal.timeout(10_000) },
    ).then(async response => ({ status: response.status, body: await response.json() }));
    expect(content.status, JSON.stringify(content.body)).toBe(200);
    expect(content.body.contentSearch, `${JSON.stringify(content.body)}\n${logs}`).toBe('ok');
    expect(content.body.sessions).toHaveLength(2);
    expect(content.body.contentMatches).toHaveLength(2);

    const limited = await loopbackFetch(
      `${origin}/api/sessions?view=content&q=${marker}&limit=1`,
      { headers: auth, signal: AbortSignal.timeout(10_000) },
    ).then(async response => ({ status: response.status, body: await response.json() }));
    expect(limited.status, JSON.stringify(limited.body)).toBe(200);
    expect(limited.body.sessions).toHaveLength(1);
    expect(limited.body.contentMatches).toHaveLength(1);
    expect(limited.body.contentMatches.map((match: { sessionId: string }) => match.sessionId))
      .toEqual(limited.body.sessions.map((session: { sessionId: string }) => session.sessionId));
  }, 60_000);
});
