/**
 * Regression tests for the cold-start `botmux list` auto-prune race:
 *
 * When a brand-new session has just been written to `sessions.db` and its
 * worker is still spawning the CLI (so `pid`, backing pane, `cliId`, and
 * `lastCliInput` are not yet persisted), a concurrent read-only `botmux list`
 * must NOT classify it as `prune_scratch` and must NOT kill the live booting
 * session. Defense-in-depth covers:
 *   1. CLI `botmux list --plain` cold-start grace (skips `/prune` & offline close)
 *   2. Daemon `POST /api/sessions/:sessionId/prune` refusing live/booting,
 *      in-grace, or non-scratch sessions with HTTP 409 (instead of calling
 *      `closeSession`)
 *   3. Stale disposable scratches past the grace window remain prunable.
 */
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setIpcAuthSecret,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import { SCRATCH_PRUNE_GRACE_MS } from '../src/cli/session-list-liveness.js';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import {
  mutatePersistedSessionRow,
  readPersistedSessionRows,
  seedPersistedSessionRows,
} from './helpers/session-store-disk.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const APP_ID = 'cli_prune_coldstart_test';
const SECRET = 'prune-coldstart-ipc-secret';
const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');

let handle: IpcServerHandle | null = null;
const servers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function makeStoredSession(sessionId: string, overrides: Partial<Session> = {}): Session {
  return {
    sessionId,
    larkAppId: APP_ID,
    chatId: 'oc_prune_coldstart',
    rootMessageId: `om_${sessionId}`,
    title: `title-${sessionId}`,
    status: 'active',
    createdAt: new Date(Date.now() - SCRATCH_PRUNE_GRACE_MS - 120_000).toISOString(),
    ...overrides,
  } as Session;
}

function makeDaemonSession(session: Session, overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: session.larkAppId ?? APP_ID,
    chatId: session.chatId,
    lastMessageAt: Date.parse(session.createdAt),
    ...overrides,
  } as DaemonSession;
}

async function startPruneIpc(opts: {
  active?: Record<string, DaemonSession>;
  stored?: Record<string, Session>;
}): Promise<{ closeSpy: ReturnType<typeof vi.spyOn> }> {
  const active = opts.active ?? {};
  const stored = opts.stored ?? {};
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation((id: string) => active[id]);
  vi.spyOn(sessionStore, 'getSession').mockImplementation((id: string) => stored[id] ?? active[id]?.session);
  const closeSpy = vi.spyOn(workerPool, 'closeSession').mockResolvedValue({
    ok: true,
    alreadyClosed: false,
  } as never);
  setIpcAuthSecret(SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  return { closeSpy };
}

async function postPrune(sessionId: string) {
  const res = await fetchDaemonIpc(
    handle!.port,
    `/api/sessions/${encodeURIComponent(sessionId)}/prune`,
    { method: 'POST' },
    SECRET,
  );
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

describe('POST /api/sessions/:sessionId/prune defense-in-depth', () => {
  it('refuses with HTTP 409 when the daemon holds a live/booting worker (even with old createdAt and no cliId/pid)', async () => {
    const sid = 'sess-booting-worker';
    const session = makeStoredSession(sid);
    const ds = makeDaemonSession(session, {
      worker: { killed: false, exitCode: null, pid: 99999 } as never,
    });
    const { closeSpy } = await startPruneIpc({ active: { [sid]: ds } });

    const { status, body } = await postPrune(sid);
    expect(status).toBe(409);
    expect(body).toMatchObject({ ok: false, error: 'active_worker' });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('refuses with HTTP 409 when the daemon holds a booting session with initialStartPending', async () => {
    const sid = 'sess-initial-start';
    const session = makeStoredSession(sid);
    const ds = makeDaemonSession(session, { initialStartPending: true });
    const { closeSpy } = await startPruneIpc({ active: { [sid]: ds } });

    const { status, body } = await postPrune(sid);
    expect(status).toBe(409);
    expect(body).toMatchObject({
      ok: false,
      error: 'session_mutation_pending',
      blockingSessions: [expect.objectContaining({ sessionId: sid, reasons: ['initial_start'] })],
    });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('refuses with HTTP 409 when the daemon holds an in-memory pendingRepo/pendingPrompt session', async () => {
    const sid = 'sess-pending-repo';
    const session = makeStoredSession(sid);
    const ds = makeDaemonSession(session, { pendingRepo: true, pendingPrompt: 'hello' });
    const { closeSpy } = await startPruneIpc({ active: { [sid]: ds } });

    const { status, body } = await postPrune(sid);
    expect(status).toBe(409);
    expect(body).toMatchObject({ ok: false, error: 'active_in_memory_session' });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('refuses with HTTP 409 when a freshly created row is still inside the cold-start grace window', async () => {
    const sid = 'sess-fresh-grace';
    const freshSession = makeStoredSession(sid, {
      createdAt: new Date(Date.now() - 2_000).toISOString(),
    });
    // Even if `ds` has not been inserted into activeSessions yet (or worker is null).
    const { closeSpy } = await startPruneIpc({ stored: { [sid]: freshSession } });

    const { status, body } = await postPrune(sid);
    expect(status).toBe(409);
    expect(body).toMatchObject({ ok: false, error: 'cold_start_grace' });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('refuses with HTTP 409 when in-memory ds.lastMessageAt is within the grace window', async () => {
    const sid = 'sess-recent-inmem-msg';
    const session = makeStoredSession(sid);
    const ds = makeDaemonSession(session, { lastMessageAt: Date.now() - 2_000 });
    const { closeSpy } = await startPruneIpc({ active: { [sid]: ds } });

    const { status, body } = await postPrune(sid);
    expect(status).toBe(409);
    expect(body).toMatchObject({ ok: false, error: 'cold_start_grace' });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('refuses with HTTP 409 when the row is a real managed session (cliId/lastCliInput)', async () => {
    const sid = 'sess-real-managed';
    const session = makeStoredSession(sid, { cliId: 'codex' });
    const { closeSpy } = await startPruneIpc({ stored: { [sid]: session } });

    const { status, body } = await postPrune(sid);
    expect(status).toBe(409);
    expect(body).toMatchObject({ ok: false, error: 'not_prunable_scratch' });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('refuses with HTTP 409 when a pending CLI launch snapshot marks a deliberate /cli choice even past grace and without top-level cliId', async () => {
    // `/cli <id>` on a fresh topic persists only `cliLaunchSnapshot` (state
    // 'pending'); the top-level `cliId` is promoted at fork time. Past the
    // 60s grace the shared disposition would still call this a scratch, so
    // the route's explicit snapshot guard must refuse instead of closing the
    // row and silently dropping the user's CLI selection.
    const sid = 'sess-pending-launch-snapshot';
    const session = makeStoredSession(sid, {
      cliLaunchSnapshot: { state: 'pending', cliId: 'codex' } as unknown as NonNullable<Session['cliLaunchSnapshot']>,
    });
    const ds = makeDaemonSession(session);
    const { closeSpy } = await startPruneIpc({ active: { [sid]: ds } });

    const { status, body } = await postPrune(sid);
    expect(status).toBe(409);
    expect(body).toMatchObject({ ok: false, error: 'not_prunable_scratch' });
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('still closes a genuinely stale disposable scratch past the grace window', async () => {
    const sid = 'sess-old-scratch';
    const session = makeStoredSession(sid);
    const ds = makeDaemonSession(session);
    const { closeSpy } = await startPruneIpc({ active: { [sid]: ds } });

    const { status, body } = await postPrune(sid);
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true });
    expect(closeSpy).toHaveBeenCalledWith(sid);
  });
});

function createCliFixture(sessions: Record<string, Record<string, unknown>>) {
  const home = mkdtempSync(join(tmpdir(), 'botmux-list-grace-'));
  tempDirs.push(home);
  const dataDir = join(home, '.botmux', 'data');
  seedPersistedSessionRows(dataDir, APP_ID, sessions);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      !key.startsWith('BOTMUX_')
      && !['BOTMUX', 'BOTS_CONFIG', 'SESSION_DATA_DIR', 'LARK_APP_ID', 'LARK_APP_SECRET'].includes(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    SESSION_DATA_DIR: dataDir,
  };
  return { home, dataDir, env };
}

async function mountFakeDaemon(
  fixture: ReturnType<typeof createCliFixture>,
  handler: (reqUrl: string) => { status: number; body: Record<string, unknown>; closeOnDisk?: string },
): Promise<string[]> {
  const pruneRequests: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url?.endsWith('/prune')) {
      pruneRequests.push(req.url);
      const outcome = handler(req.url);
      if (outcome.closeOnDisk) {
        mutatePersistedSessionRow(fixture.dataDir, APP_ID, outcome.closeOnDisk, row => {
          row.status = 'closed';
        });
      }
      res.writeHead(outcome.status, { 'content-type': 'application/json' }).end(JSON.stringify(outcome.body));
      return;
    }
    res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const registry = join(fixture.dataDir, 'dashboard-daemons');
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(fixture.home, '.botmux', '.dashboard-secret'), 'cli-list-grace-secret', { mode: 0o600 });
  writeFileSync(join(registry, `${APP_ID}.json`), JSON.stringify({
    larkAppId: APP_ID,
    ipcPort: (server.address() as { port: number }).port,
    pid: process.pid,
    lastHeartbeat: Date.now(),
  }));
  return pruneRequests;
}

function runListPlain(env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnTsScript(CLI_PATH, ['list', '--plain'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  });
}

describe('botmux list --plain cold-start grace integration', () => {
  it('does not prune or call /prune for a brand-new booting session with no pid/cliId/lastCliInput', async () => {
    const sid = 'fresh-booting-session-1';
    const fixture = createCliFixture({
      [sid]: {
        sessionId: sid,
        larkAppId: APP_ID,
        chatId: 'oc_fresh',
        rootMessageId: 'om_fresh',
        title: 'brand-new-booting-task',
        status: 'active',
        createdAt: new Date(Date.now() - 2_000).toISOString(),
      },
    });
    const pruneRequests = await mountFakeDaemon(fixture, () => ({
      status: 200,
      body: { ok: true },
      closeOnDisk: sid,
    }));

    const result = await runListPlain(fixture.env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('brand-new-booting-task');
    expect(pruneRequests).toEqual([]);
    expect(readPersistedSessionRows(fixture.dataDir, APP_ID)[sid].status).toBe('active');
  });

  it('keeps a stale-looking row visible and does not offline-close it when the owning daemon refuses /prune with 409', async () => {
    const sid = 'daemon-refused-session-1';
    const fixture = createCliFixture({
      [sid]: {
        sessionId: sid,
        larkAppId: APP_ID,
        chatId: 'oc_refused',
        rootMessageId: 'om_refused',
        title: 'daemon-owned-booting-task',
        status: 'active',
        createdAt: '2026-07-22T00:00:00.000Z',
      },
    });
    const pruneRequests = await mountFakeDaemon(fixture, () => ({
      status: 409,
      body: { ok: false, error: 'active_worker' },
    }));

    const result = await runListPlain(fixture.env);
    expect(result.status, result.stderr).toBe(0);
    expect(pruneRequests).toEqual([`/api/sessions/${sid}/prune`]);
    expect(result.stdout).toContain('daemon-owned-booting-task');
    expect(readPersistedSessionRows(fixture.dataDir, APP_ID)[sid].status).toBe('active');
  });

  it('still prunes a genuinely stale disposable scratch past the grace window when offline', async () => {
    const sid = 'stale-scratch-session-1';
    const fixture = createCliFixture({
      [sid]: {
        sessionId: sid,
        larkAppId: APP_ID,
        chatId: 'oc_stale',
        rootMessageId: 'om_stale',
        title: 'abandoned-scratch-picker',
        status: 'active',
        createdAt: '2026-07-22T00:00:00.000Z',
      },
    });

    const result = await runListPlain(fixture.env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('abandoned-scratch-picker');
    expect(readPersistedSessionRows(fixture.dataDir, APP_ID)[sid].status).toBe('closed');
  });

  it('does not offline-close a stale row carrying a pending cliLaunchSnapshot (R2 P2 regression)', async () => {
    // Sequence from independent R2 reproduction: `/cli codex` before the first
    // business turn persists a pending snapshot (no top-level cliId/pid); past
    // the 60s grace and with no daemon answering, `botmux list --plain` must
    // keep the row instead of applying the offline prune and dropping the
    // user's CLI selection.
    const sid = 'stale-pending-snapshot-1';
    const fixture = createCliFixture({
      [sid]: {
        sessionId: sid,
        larkAppId: APP_ID,
        chatId: 'oc_snapshot_offline',
        rootMessageId: 'om_snapshot_offline',
        title: 'pending-cli-selection-task',
        status: 'active',
        createdAt: '2026-07-22T00:00:00.000Z',
        cliLaunchSnapshot: { state: 'pending', cliId: 'codex' },
      },
    });

    const result = await runListPlain(fixture.env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('pending-cli-selection-task');
    expect(readPersistedSessionRows(fixture.dataDir, APP_ID)[sid].status).toBe('active');
  });
});
