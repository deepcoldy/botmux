// Real Dashboard process and HTTP routing for the browser session list (`GET /api/sessions`);
// daemon replies are isolated fixtures. No real worker, session or external service is touched.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { ChildProcess } from 'node:child_process';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { SESSIONS_PACKED_ACCEPT, unpackSessionPageResponse } from '../src/dashboard/session-list-transport.js';
import { COMPACT_SESSION_FIELDS } from '../src/dashboard/session-compact.js';

type Row = { sessionId: string; status: string; [key: string]: unknown };

async function request(url: string, headers: Record<string, string>) {
  const response = await loopbackFetch(url, { headers, signal: AbortSignal.timeout(2_000) });
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  timer.unref();
  try { await closed; } finally { clearTimeout(timer); }
}

describe('Dashboard session list route', () => {
  let root = '';
  let child: ChildProcess | undefined;
  const daemons: Server[] = [];

  afterEach(async () => {
    await stopChild(child); child = undefined;
    for (const daemon of daemons.splice(0)) {
      daemon.closeAllConnections();
      if (daemon.listening) await new Promise<void>(done => daemon.close(() => done()));
    }
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
  });

  it.each(['disabled', 'primary'])('serves the full list, board and searchable archive (%s)', async mode => {
    root = mkdtempSync(join(tmpdir(), 'botmux-session-list-route-'));
    const isolatedHome = join(root, 'home');
    const botmuxDir = join(isolatedHome, '.botmux');
    const dataDir = join(botmuxDir, 'data');
    const registryDir = join(dataDir, 'dashboard-daemons');
    const botsPath = join(botmuxDir, 'bots.json');
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(join(botmuxDir, '.dashboard-secret'), 'isolated-session-list-test-secret', { mode: 0o600 });
    writeFileSync(join(botmuxDir, '.data-dir'), `${dataDir}\n`, { mode: 0o600 });
    writeFileSync(join(botmuxDir, '.env'), '', { mode: 0o600 });
    // The second bot was renamed: its old closed row still carries the old name.
    const bots = [
      { appId: 'cli-list-plain', name: 'Plain bot' },
      { appId: 'cli-list-renamed', name: 'Night Builder' },
    ];
    writeFileSync(botsPath, JSON.stringify(bots.map(bot => ({
      larkAppId: bot.appId, larkAppSecret: 'fixture-only', botName: bot.name, cliId: 'codex',
    }))));
    const token = loadOrCreatePersistedToken(join(botmuxDir, '.dashboard-token'));
    const base = 1_700_000_000_000;
    const rowsByBot: Record<string, Row[]> = {
      'cli-list-plain': [
        { sessionId: 'live-1', status: 'active', title: 'Live work', lastMessageAt: base + 999_000,
          previewUserText: 'short user', previewUserFullText: 'full user',
          previewBotText: 'short bot', previewBotFullText: 'full bot',
          replyTargets: [{ id: 'reply-target' }], turnReplyContexts: [{ content: 'routing-context' }],
          codexAppDispatchLedger: [{ content: 'dispatch-content' }] },
        ...Array.from({ length: 59 }, (_, index) => ({
          sessionId: `closed-${String(index + 1).padStart(2, '0')}`,
          status: 'closed', title: `Routine ${index + 1}`, botName: 'Plain bot',
          lastMessageAt: base + (index + 1) * 1_000, closedAt: base + (index + 1) * 1_000,
        })),
      ],
      // Oldest closed row of all: far below the first page of 50.
      'cli-list-renamed': [{
        sessionId: 'closed-renamed', status: 'closed', title: 'Routine archive', botName: 'Old name',
        previewCliTitle: 'Billing reconciliation',
        lastMessageAt: base, closedAt: base,
      }],
    };

    const unavailable = new Set<string>();
    for (const [index, bot] of bots.entries()) {
      const daemon = createServer((req, res) => {
        const route = req.url ?? '/';
        if (req.method === 'GET' && route === '/api/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(': fixture stream\n\n');
          return;
        }
        if (req.method === 'GET' && route === '/api/sessions') {
          if (unavailable.has(bot.appId)) { res.writeHead(503); res.end(); return; }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ sessions: rowsByBot[bot.appId].map(row => ({ ...row, larkAppId: bot.appId, cliId: 'codex' })) }));
          return;
        }
        if (req.method === 'GET' && route === '/api/schedules') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"schedules":[]}');
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"ok":false,"error":"unexpected_route"}');
      });
      daemons.push(daemon);
      daemon.listen(0, '127.0.0.1'); await once(daemon, 'listening');
      const port = (daemon.address() as import('node:net').AddressInfo).port;
      writeFileSync(join(registryDir, `${bot.appId}.json`), JSON.stringify({ larkAppId: bot.appId,
        botName: bot.name, botIndex: index, ipcPort: port, pid: process.pid,
        startedAt: Date.now(), lastHeartbeat: Date.now() }));
    }

    const provider = tsRunnerPrefix();
    child = spawnTsScript(resolve('src/index-dashboard.ts'), [], {
      cwd: resolve('.'),
      env: { ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome, SESSION_DATA_DIR: dataDir,
        BOTMUX_COORDINATION_MODE: mode, BOTMUX_COORDINATION_PROVIDER_BIN: provider.command,
        BOTMUX_COORDINATION_PROVIDER_ARGS_JSON: JSON.stringify([...provider.prefixArgs, resolve('test/fixtures/durable-coordination-provider.ts')]),
        BOTS_CONFIG: botsPath, BOTMUX_DASHBOARD_PORT: '7891', BOTMUX_DASHBOARD_HOST: '127.0.0.1',
        BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout?.on('data', chunk => { logs += String(chunk); });
    child.stderr?.on('data', chunk => { logs += String(chunk); });
    const auth = { cookie: `botmux_dashboard_token=${token}` };
    let origin = '';
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) throw Error(`Dashboard exited early\n${logs}`);
      try {
        const port = Number(readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8').trim());
        const candidate = `http://127.0.0.1:${port}`;
        const snapshot = await request(`${candidate}/api/sessions`, auth);
        if (snapshot.status === 200 && snapshot.body.sessions?.length === 61) { origin = candidate; break; }
      } catch { /* Wait for the real process and both daemon snapshots. */ }
      await new Promise(done => setTimeout(done, 50));
    }
    expect(origin, logs).not.toBe('');
    const list = (search: string) => request(`${origin}/api/sessions${search}`, auth);

    // Callers without `view` (Workbench doctor, older browsers) still get every row and no paging fields.
    const legacy = await list('');
    expect(legacy.body.sessions).toHaveLength(61);
    expect(legacy.body).not.toHaveProperty('closedCursor');
    expect(legacy.body.sessions.every((row: Row) => row.snapshotStale === undefined)).toBe(true);
    expect(legacy.body.sessions.every((row: Row) => row.taskStatus === undefined)).toBe(true);
    expect(legacy.body.sessions.find((row: Row) => row.sessionId === 'live-1')).toMatchObject({
      previewUserFullText: 'full user', replyTargets: [{ id: 'reply-target' }],
    });

    // Opt-in compact projection + activity-ranked limit.
    const compactLimited = await list('?compact=1&limit=3');
    expect(compactLimited.status).toBe(200);
    expect(compactLimited.body).toMatchObject({ total: 61, truncated: true });
    expect(compactLimited.body.sessions).toHaveLength(3);
    expect(compactLimited.body.sessions.map((row: Row) => row.sessionId)).toEqual([
      'live-1', 'closed-59', 'closed-58',
    ]);
    for (const row of compactLimited.body.sessions as Row[]) {
      expect(Object.keys(row).every(key => (COMPACT_SESSION_FIELDS as readonly string[]).includes(key))).toBe(true);
      for (const key of ['replyTargets', 'turnReplyContexts', 'codexAppDispatchLedger',
        'previewUserFullText', 'previewBotFullText', 'tokenUsage']) {
        expect(row).not.toHaveProperty(key);
      }
    }

    // compact without limit keeps every row but still drops heavy fields and
    // does not invent truncation metadata.
    const compactAll = await list('?compact=1');
    expect(compactAll.body.sessions).toHaveLength(61);
    expect(compactAll.body).not.toHaveProperty('total');
    expect(compactAll.body).not.toHaveProperty('truncated');
    expect(compactAll.body.sessions.find((row: Row) => row.sessionId === 'live-1'))
      .not.toHaveProperty('replyTargets');

    // Invalid limits are ignored (legacy full response); over-cap values clamp.
    const invalidLimit = await list('?limit=abc');
    expect(invalidLimit.body.sessions).toHaveLength(61);
    expect(invalidLimit.body).not.toHaveProperty('total');
    const clampedLimit = await list('?limit=500');
    expect(clampedLimit.body).toMatchObject({ total: 61, truncated: false });
    expect(clampedLimit.body.sessions).toHaveLength(61);

    // Status / botAppId filters compose with the ranked limit.
    const closedLimited = await list('?status=closed&limit=2');
    expect(closedLimited.body).toMatchObject({ total: 60, truncated: true });
    expect(closedLimited.body.sessions.map((row: Row) => row.sessionId))
      .toEqual(['closed-59', 'closed-58']);

    // Limit mode ranks the complete closed set instead of truncating the legacy
    // 50-row keyset page, and does not emit a cursor that could skip rows.
    const closedViewLimited = await list('?view=closed&limit=2');
    expect(closedViewLimited.status).toBe(200);
    expect(closedViewLimited.body).toMatchObject({
      total: 60, truncated: true, closedTotal: 60, closedCursor: null,
    });
    expect(closedViewLimited.body.sessions.map((row: Row) => row.sessionId))
      .toEqual(['closed-59', 'closed-58']);
    const closedViewAll = await list('?view=closed&limit=500');
    expect(closedViewAll.body).toMatchObject({
      total: 60, truncated: false, closedTotal: 60, closedCursor: null,
    });
    expect(closedViewAll.body.sessions).toHaveLength(60);
    const closedPage = await list('?view=closed');
    expect(closedPage.body.closedCursor).toEqual(expect.any(String));
    const cursorWithLimit = await list(
      `?view=closed&limit=2&cursor=${encodeURIComponent(closedPage.body.closedCursor)}`,
    );
    expect(cursorWithLimit.status).toBe(400);
    expect(cursorWithLimit.body).toMatchObject({ error: 'limit_cursor_incompatible' });
    const boardViewLimited = await list('?view=board&limit=3');
    expect(boardViewLimited.body).toMatchObject({
      total: 61, truncated: true, closedTotal: 60, closedCursor: null,
    });
    expect(boardViewLimited.body.sessions.map((row: Row) => row.sessionId))
      .toEqual(['live-1', 'closed-59', 'closed-58']);

    const workingAlias = await list('?status=working');
    expect(workingAlias.body.sessions.map((row: Row) => row.sessionId)).toEqual(['live-1']);
    const inheritedStatus = await list('?status=constructor');
    expect(inheritedStatus.status).toBe(200);
    expect(inheritedStatus.body.sessions).toEqual([]);
    const oversizedStatuses = Array.from({ length: 65 }, (_, index) => `s${index}`).join(',');
    const rejectedFilter = await list(`?status=${oversizedStatuses}`);
    expect(rejectedFilter.status).toBe(400);
    expect(rejectedFilter.body).toMatchObject({ error: 'invalid_session_filter' });
    const renamedOnly = await list('?botAppId=cli-list-renamed');
    expect(renamedOnly.body.sessions).toHaveLength(1);
    expect(renamedOnly.body.sessions[0]).toMatchObject({ sessionId: 'closed-renamed' });
    const filteredCompact = await list('?status=closed&botAppId=cli-list-plain&compact=1');
    expect(filteredCompact.body.sessions).toHaveLength(59);
    expect(filteredCompact.body).not.toHaveProperty('total');
    expect(filteredCompact.body.sessions.every((row: Row) => row.status === 'closed')).toBe(true);

    const withTaskStatus = await list('?include=taskStatus');
    expect(withTaskStatus.status).toBe(200);
    expect(withTaskStatus.body.sessions.find((row: Row) => row.sessionId === 'live-1')?.taskStatus)
      .toMatchObject({ kind: 'working' });
    const compactWithTaskStatus = await list('?include=taskStatus&compact=1');
    expect(compactWithTaskStatus.status).toBe(200);
    expect(compactWithTaskStatus.body.sessions.find((row: Row) => row.sessionId === 'live-1')?.taskStatus)
      .toMatchObject({ kind: 'working' });
    const compactWithoutTaskStatus = await list('?compact=1');
    expect(compactWithoutTaskStatus.body.sessions.find((row: Row) => row.sessionId === 'live-1'))
      .not.toHaveProperty('taskStatus');

    // A new client learns the saved mode from the board without reading
    // management settings. Older list clients keep the original wire shape.
    expect(legacy.body).not.toHaveProperty('sessionTitleMode');
    const saved = await loopbackFetch(`${origin}/api/settings`, {
      method: 'PUT', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionTitleMode: 'summary' }), signal: AbortSignal.timeout(5_000),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ ok: true, settings: { sessionTitleMode: 'summary' } });
    const board = await list('?view=board');
    expect(board.status).toBe(200);
    expect(board.body.sessionTitleMode).toBe('summary');
    expect((await list('?view=closed&q=billing')).body.sessions).toMatchObject([{ sessionId: 'closed-renamed' }]);
    const boardIds = (board.body.sessions as Row[]).map(row => row.sessionId);
    expect(boardIds).toContain('live-1');
    expect(boardIds.filter(id => id !== 'live-1')).toHaveLength(50);
    expect(boardIds).not.toContain('closed-renamed');
    expect(board.body).toMatchObject({ closedTotal: 60, closedCursor: expect.any(String) });
    const boardLive = board.body.sessions.find((row: Row) => row.sessionId === 'live-1');
    for (const key of ['replyTargets', 'turnReplyContexts', 'codexAppDispatchLedger',
      'previewUserFullText', 'previewBotFullText']) {
      expect(boardLive).not.toHaveProperty(key);
    }
    // Compact capped snippets stay in the list so cards render first-paint summaries.
    expect(boardLive).toMatchObject({ previewUserText: 'short user', previewBotText: 'short bot' });
    const single = await list('?view=single&sessionId=live-1');
    expect(single.body.sessions).toHaveLength(1);
    expect(single.body.sessions[0]).toMatchObject({
      previewUserText: 'short user', previewUserFullText: 'full user',
      previewBotText: 'short bot', previewBotFullText: 'full bot',
      replyTargets: [{ id: 'reply-target' }], turnReplyContexts: [{ content: 'routing-context' }],
      codexAppDispatchLedger: [{ content: 'dispatch-content' }],
    });
    const packedResponse = await request(`${origin}/api/sessions?view=board`, {
      ...auth, accept: SESSIONS_PACKED_ACCEPT,
    });
    expect(packedResponse.status).toBe(200);
    expect(packedResponse.body.sessionFields).toEqual(expect.any(Array));
    const unpacked = unpackSessionPageResponse<{ sessions: Row[]; sessionFields?: unknown; sessionStrings?: unknown }>(packedResponse.body);
    expect(unpacked.sessions).toEqual(board.body.sessions);
    expect(unpacked.sessionFields).toBeUndefined();
    expect(unpacked.sessionStrings).toBeUndefined();

    // The renamed bot's current name finds its oldest closed row; the row is shown under that name.
    const found = await list(`?view=closed&q=${encodeURIComponent('night builder')}`);
    expect(found.status).toBe(200);
    expect(found.body).toMatchObject({ closedTotal: 1, closedCursor: null });
    expect(found.body.sessions).toEqual([expect.objectContaining({ sessionId: 'closed-renamed', botName: 'Night Builder' })]);

    expect(await list(`?view=closed&q=${'x'.repeat(201)}`)).toEqual({ status: 400, body: { ok: false, error: 'invalid_session_query' } });
    expect(await list('?view=board&q=routine')).toEqual({ status: 400, body: { ok: false, error: 'invalid_session_query' } });
    if (mode === 'primary') {
      unavailable.add('cli-list-plain');
      const partial = await list('?view=board');
      expect(partial.status).toBe(200);
      expect(partial.body.sessions.find((row: Row) => row.sessionId === 'live-1')).toMatchObject({
        title: 'Live work', snapshotStale: true,
      });
      const mixed = await list('');
      expect(mixed.body.sessions.find((row: Row) => row.sessionId === 'closed-renamed')).not.toHaveProperty('snapshotStale');
      // An empty but authoritative snapshot still makes a degraded board serviceable.
      rowsByBot['cli-list-renamed'] = [];
      const emptyPeer = await list('');
      expect(emptyPeer.status).toBe(200);
      expect(emptyPeer.body.sessions.find((row: Row) => row.sessionId === 'live-1')).toHaveProperty('snapshotStale', true);
      // The empty snapshot is authoritative for the renamed bot: its previously
      // cached row is absent from this success and must stay marked stale.
      // Bot-level freshness would clear the marker for the whole app and
      // present the ghost row as freshly confirmed.
      expect(emptyPeer.body.sessions.find((row: Row) => row.sessionId === 'closed-renamed'))
        .toMatchObject({ sessionId: 'closed-renamed', snapshotStale: true });
      // A successful PARTIAL snapshot covers only the ids it returns: omitted
      // cached rows stay stale while the returned row is fresh.
      rowsByBot['cli-list-renamed'] = [{
        sessionId: 'renamed-current', status: 'active', title: 'Renamed current', lastMessageAt: base + 5_000,
      }];
      const partialPeer = await list('');
      expect(partialPeer.status).toBe(200);
      expect(partialPeer.body.sessions.find((row: Row) => row.sessionId === 'closed-renamed'))
        .toMatchObject({ snapshotStale: true });
      expect(partialPeer.body.sessions.find((row: Row) => row.sessionId === 'renamed-current'))
        .not.toHaveProperty('snapshotStale');
      unavailable.add('cli-list-renamed');
      expect((await list('')).status).toBe(503);
      unavailable.delete('cli-list-plain');
      rowsByBot['cli-list-plain'] = [{ sessionId: 'live-1', status: 'working', title: 'Recovered' }];
      const recovered = await list('?view=board');
      const live = recovered.body.sessions.find((row: Row) => row.sessionId === 'live-1');
      expect(live).toMatchObject({ title: 'Recovered' });
      expect(live).not.toHaveProperty('snapshotStale');

      // A missed heartbeat removes the daemon from the registry even if its
      // local cached rows and its HTTP socket still exist.
      unavailable.delete('cli-list-renamed');
      const descriptorPath = join(registryDir, 'cli-list-plain.json');
      const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'));
      writeFileSync(descriptorPath, JSON.stringify({ ...descriptor, lastHeartbeat: Date.now() - 120_000 }));
      await vi.waitFor(async () => {
        const snapshot = await list('?view=board');
        const row = snapshot.body.sessions?.find((row: Row) => row.sessionId === 'live-1');
        expect(row).toMatchObject({ title: 'Recovered', snapshotStale: true });
      }, { timeout: 5_000 });

    }
  }, 60_000);
});
