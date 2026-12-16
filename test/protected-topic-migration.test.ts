/**
 * 单话题迁移到受保护结果交付（protectedResults）。
 *
 * 关键：从宿主复核「没有守护进程持有会话库」到事务提交，迁移必须与守护进程启动
 * 互斥。排队的启动恰好在这段时间完成（守护进程加载会话库、抢到占用租约）时，迁移
 * 必须拒绝写入。
 *
 * Run:  bunx vitest run test/protected-topic-migration.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

let tempDir: string;

vi.mock('../src/config.js', () => ({
  config: { session: { get dataDir() { return tempDir; } } },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { init, listSessions, getSession, updateSession, readSessionRowSnapshot, __testOnly_setBeforeUnownedRowBegin } from '../src/services/session-store.js';
import { withFileLockSync } from '../src/utils/file-lock.js';
import {
  enableProtectedTopic,
  rollbackProtectedTopic,
  fleetStopWindow,
  stopWindowRefusals,
  workerProtectedProfileAvailable,
  type FleetCommandLike,
  type FleetStatusLike,
  type ProtectedTopicBotFacts,
  type StopWindow,
} from '../src/services/protected-topic-migration.js';
import {
  seedPersistedSessionRows,
  seedOccupancyLease,
  readPersistedSessionRows,
  sessionStorePath,
} from './helpers/session-store-disk.js';

const APP = 'appA';
const SID = '11111111-2222-4333-8444-555555555555';

function oldTopic(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: SID, larkAppId: APP, chatId: 'oc_chat', rootMessageId: 'om_root', title: 't',
    status: 'active', createdAt: '2026-01-01T00:00:00.000Z',
    backendType: 'tmux', sandbox: 'oncall', sandboxWithholdBotSecret: true, ...extra,
  };
}

function protectedBot(extra: Partial<ProtectedTopicBotFacts> = {}): ProtectedTopicBotFacts {
  return {
    larkAppId: APP, sandbox: 'oncall', sandboxWithholdBotSecret: true, protectedResults: true,
    plugins: ['data-mcp'],
    pluginRuntime: { 'data-mcp': { env: { DATA_MCP_MODEL_MODE: 'dual', DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' } } },
    ...extra,
  };
}

const gone = () => 'missing' as const;
const AT_REST: FleetStatusLike = { supervisorAlive: true, rows: [{ name: 'bot-a', appId: APP, status: 'stopped', alive: false }] };

function fleetLock(): string { return join(tempDir, 'pm2-fleet-mutation'); }

function window(status: FleetStatusLike = AT_REST, commands: FleetCommandLike[] = []): StopWindow {
  return fleetStopWindow({
    fleetLockTarget: fleetLock(),
    configLockTargets: [join(tempDir, 'bots.json'), join(tempDir, 'config.json')],
    member: { appId: APP, name: 'bot-a' },
    readStatus: () => status,
    readCommands: () => commands,
  });
}

/** What a queued `start-bot` does: take the fleet mutation lock, then the new
 *  daemon loads the store. `lease: false` models a daemon whose occupancy
 *  lease write failed — it runs without a lease, from its in-memory rows. */
function queuedStart(opts: { lease: boolean }): 'started' | 'blocked' {
  try {
    withFileLockSync(fleetLock(), () => {
      init(APP, opts.lease ? { occupancy: { bootId: 'boot-new', pid: process.pid } } : {});
      listSessions();
    }, { maxWaitMs: 200 });
    return 'started';
  } catch { return 'blocked'; }
}

/** The started daemon later persists an unrelated change from its memory. */
function daemonRenamesTopic(): void {
  const s = getSession(SID)!;
  updateSession({ ...s, title: 'renamed-by-daemon' });
}

function enable(opts: {
  bot?: () => ProtectedTopicBotFacts | undefined;
  probe?: () => 'missing' | 'exists' | 'unknown';
  window?: StopWindow;
} = {}) {
  return enableProtectedTopic({
    appId: APP, sessionId: SID, dataDir: tempDir,
    window: opts.window ?? window(),
    loadConfig: () => ({ bot: (opts.bot ?? (() => protectedBot()))() }),
    probe: opts.probe ?? gone,
    platform: 'darwin',
  });
}

function rollback(migrationId: string, opts: { probe?: () => 'missing' | 'exists' | 'unknown'; window?: StopWindow; sessionId?: string } = {}) {
  return rollbackProtectedTopic({
    appId: APP, sessionId: opts.sessionId ?? SID, migrationId, dataDir: tempDir,
    window: opts.window ?? window(), probe: opts.probe ?? gone,
  });
}

function rows() { return readPersistedSessionRows(tempDir, APP); }

function ledger(): Array<Record<string, unknown>> {
  const db = new DatabaseSync(sessionStorePath(tempDir, APP));
  try {
    const t = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ops_protected_migrations'").get();
    return t ? db.prepare('SELECT * FROM ops_protected_migrations ORDER BY rowid').all() as Array<Record<string, unknown>> : [];
  } finally { db.close(); }
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'protected-topic-'));
  init('test-app');
});

afterEach(() => {
  __testOnly_setBeforeUnownedRowBegin(undefined);
  init('test-app');
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('stop window: mutual exclusion with daemon start', () => {
  it('enable: a queued start during the window is blocked; even a lease-less daemon then loads the committed row', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    let attempt: string | undefined;
    __testOnly_setBeforeUnownedRowBegin(() => { attempt = queuedStart({ lease: false }); });
    const r = enable();
    expect(r.outcome).toBe('applied');
    // The blocked start goes ahead once the window is released.
    if (attempt === 'blocked') expect(queuedStart({ lease: false })).toBe('started');
    daemonRenamesTopic();
    expect(rows()[SID]).toMatchObject({ title: 'renamed-by-daemon', protectedResults: true });
    expect(ledger()).toMatchObject([{ state: 'applied' }]);
    expect(attempt).toBe('blocked');
  });

  it('rollback: same timing, the restored value survives a lease-less daemon', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    init('test-app');
    let attempt: string | undefined;
    __testOnly_setBeforeUnownedRowBegin(() => { attempt = queuedStart({ lease: false }); });
    expect(rollback(r.migrationId).outcome).toBe('rolled_back');
    if (attempt === 'blocked') expect(queuedStart({ lease: false })).toBe('started');
    daemonRenamesTopic();
    expect('protectedResults' in rows()[SID]).toBe(false);
    expect(ledger()).toMatchObject([{ state: 'rolled_back' }]);
    expect(attempt).toBe('blocked');
  });

  it('a daemon whose lease is recorded is still refused by the in-transaction lease check', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    seedOccupancyLease(tempDir, APP, { ownerPid: process.pid, bootId: 'b', leaseUntil: Date.now() + 60_000 });
    expect(enable()).toEqual({ outcome: 'owned', heldBy: 'lease' });
    expect(ledger()).toEqual([]);
  });

  it('refuses unless the bot is at rest with nothing queued for it', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    for (const status of ['online', 'launching']) {
      const w = window({ supervisorAlive: true, rows: [{ name: 'bot-a', appId: APP, status, alive: false }] });
      expect(enable({ window: w })).toEqual({ outcome: 'refused', reasons: [`bot_not_stopped:${status}`] });
    }
    expect(enable({ window: window(AT_REST, [{ op: 'start-bot', name: 'bot-a', appId: APP }]) }))
      .toEqual({ outcome: 'refused', reasons: ['bot_command_pending'] });
    expect(enable({ window: window({ supervisorAlive: false, rows: [{ name: 'bot-a', appId: APP, status: 'online', alive: true }] }) }))
      .toEqual({ outcome: 'refused', reasons: ['bot_process_alive'] });
    expect(ledger()).toEqual([]);
    expect(rows()[SID].protectedResults).toBeUndefined();
  });

  it('at-rest rules', () => {
    const m = { appId: APP, name: 'bot-a' };
    expect(stopWindowRefusals(m, AT_REST, [])).toEqual([]);
    expect(stopWindowRefusals(m, { supervisorAlive: true, rows: [{ name: 'bot-a', status: 'errored' }] }, [])).toEqual([]);
    expect(stopWindowRefusals(m, { supervisorAlive: false, rows: [{ name: 'bot-a', status: 'online', alive: false }] }, [])).toEqual([]);
    expect(stopWindowRefusals(m, { supervisorAlive: false, supervisorVerification: 'unverifiable', rows: [] }, []))
      .toEqual(['fleet_supervisor_unverifiable']);
    expect(stopWindowRefusals(m, AT_REST, [{ op: 'stop-bot', name: 'other', appId: 'appB' }])).toEqual([]);
  });

  it('holds the bot config locks while it reads config and commits', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    let configWrite: string | undefined;
    __testOnly_setBeforeUnownedRowBegin(() => {
      try { withFileLockSync(join(tempDir, 'bots.json'), () => undefined, { maxWaitMs: 200 }); configWrite = 'written'; }
      catch { configWrite = 'blocked'; }
    });
    expect(enable().outcome).toBe('applied');
    expect(configWrite).toBe('blocked');
  });
});

describe('check stays read-only', () => {
  it('does not create tables in an old store', () => {
    const path = sessionStorePath(tempDir, APP);
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY, status TEXT, row TEXT)');
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(SID, 'active', JSON.stringify(oldTopic()));
    db.close();
    expect(readSessionRowSnapshot({ sessionId: SID, larkAppId: APP }, tempDir)).toMatchObject({ outcome: 'ok' });
    const after = new DatabaseSync(path);
    const tables = (after.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(t => t.name);
    after.close();
    expect(tables).toEqual(['sessions']);
  });
});

describe('eligibility', () => {
  it('refuses a topic that did not freeze sandboxWithholdBotSecret', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ sandboxWithholdBotSecret: undefined }) });
    const r = enable();
    expect(r).toMatchObject({ outcome: 'refused', reasons: expect.arrayContaining(['row_secret_not_withheld']) });
    expect(rows()[SID].protectedResults).toBeUndefined();
  });

  it('refuses a topic whose frozen sandbox is not oncall', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ sandbox: false }) });
    expect(enable()).toMatchObject({ outcome: 'refused', reasons: expect.arrayContaining(['row_sandbox_not_oncall']) });
  });

  it('refuses while the executor still exists or cannot be probed', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    expect(enable({ probe: () => 'exists' })).toMatchObject({ reasons: ['row_executor_alive'] });
    expect(enable({ probe: () => 'unknown' })).toMatchObject({ reasons: ['row_executor_probe_failed'] });
    expect(ledger()).toEqual([]);
  });

  it('refuses a non-persistent executor (no target to prove gone)', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ backendType: 'pty' }) });
    expect(enable()).toMatchObject({ reasons: expect.arrayContaining(['row_executor_not_locatable']) });
  });

  it('probes the recorded tmux target including socketRoot', () => {
    const target = { backendType: 'tmux', sessionName: 'bmx-x', socketName: 'sock', socketRoot: '/tmp/r' };
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ persistentBackendTarget: target }) });
    const seen: unknown[] = [];
    enable({ probe: ((t: unknown) => { seen.push(t); return 'missing'; }) as never });
    expect(seen).toEqual([target]);
  });

  it('refuses closed and already-protected topics', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ status: 'closed', protectedResults: true }) });
    expect(enable()).toMatchObject({ reasons: expect.arrayContaining(['row_closed', 'row_already_protected']) });
  });

  it('reads bot config inside the transaction and refuses after a switch back to single', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    let calls = 0;
    const r = enable({
      bot: () => {
        calls += 1;
        return protectedBot({ pluginRuntime: { 'data-mcp': { env: { DATA_MCP_MODEL_MODE: 'single' } } } });
      },
    });
    expect(calls).toBe(1);
    expect(r).toMatchObject({ reasons: expect.arrayContaining(['bot_data_mcp_not_dual', 'bot_data_mcp_not_receipt_only']) });
  });

  it('refuses a bot that does not withhold its secret', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    expect(enable({ bot: () => protectedBot({ sandboxWithholdBotSecret: false }) }))
      .toMatchObject({ reasons: ['bot_does_not_withhold_secret'] });
  });

  it('only touches the named topic', () => {
    const other = '99999999-2222-4333-8444-555555555555';
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic(), [other]: oldTopic({ sessionId: other }) });
    expect(enable().outcome).toBe('applied');
    expect(rows()[SID].protectedResults).toBe(true);
    expect(rows()[other].protectedResults).toBeUndefined();
  });

  it('reports missing for an unknown topic', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    expect(enableProtectedTopic({ appId: APP, sessionId: 'nope', dataDir: tempDir, window: window(), loadConfig: () => ({ bot: protectedBot() }), probe: gone, platform: 'darwin' }))
      .toEqual({ outcome: 'missing' });
  });
});

describe('ledger and rollback', () => {
  it('commits the field and the ledger row together; a failing ledger write leaves both unchanged', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    // Make the ledger insert fail inside the transaction.
    const db = new DatabaseSync(sessionStorePath(tempDir, APP));
    db.exec('CREATE TABLE ops_protected_migrations(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, original_present INTEGER NOT NULL, original_value TEXT, state TEXT NOT NULL CHECK(state = \'never\'), applied_at TEXT NOT NULL, rolled_back_at TEXT)');
    db.close();
    expect(() => enable()).toThrow();
    expect(rows()[SID].protectedResults).toBeUndefined();
    expect(ledger()).toEqual([]);
  });

  it('rolls back exactly one migration by id, restoring an absent field', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    expect(ledger()).toMatchObject([{ id: r.migrationId, session_id: SID, original_present: 0, state: 'applied' }]);
    const back = rollback(r.migrationId);
    expect(back).toMatchObject({ outcome: 'rolled_back', restored: 'absent' });
    expect('protectedResults' in rows()[SID]).toBe(false);
    expect(ledger()[0].state).toBe('rolled_back');
    // Second rollback of the same id is refused.
    expect(rollback(r.migrationId))
      .toMatchObject({ outcome: 'refused', reasons: ['migration_rolled_back'] });
  });

  it('restores an explicit false', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ protectedResults: false }) });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    rollback(r.migrationId);
    expect(rows()[SID].protectedResults).toBe(false);
  });

  it('refuses unknown ids, ids of another topic, and rollback while the executor exists', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    expect(rollback('pm-x'))
      .toMatchObject({ reasons: ['migration_unknown'] });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    const other = '99999999-2222-4333-8444-555555555555';
    seedPersistedSessionRows(tempDir, APP, { [other]: oldTopic({ sessionId: other }) });
    expect(rollback(r.migrationId, { sessionId: other }))
      .toMatchObject({ reasons: ['migration_session_mismatch'] });
    expect(rollback(r.migrationId, { probe: () => 'exists' }))
      .toMatchObject({ reasons: ['row_executor_alive'] });
    expect(rows()[SID].protectedResults).toBe(true);
  });

  it('refuses rollback when the field changed after the migration', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    const cur = rows()[SID];
    seedPersistedSessionRows(tempDir, APP, { [SID]: { ...cur, protectedResults: false } });
    expect(rollback(r.migrationId))
      .toMatchObject({ reasons: ['row_changed_since_migration'] });
  });

  it('refuses rolling back a superseded migration', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const a = enable();
    if (a.outcome !== 'applied') throw new Error(JSON.stringify(a));
    rollback(a.migrationId);
    const b = enable();
    if (b.outcome !== 'applied') throw new Error(JSON.stringify(b));
    expect(rollback(a.migrationId))
      .toMatchObject({ reasons: ['migration_rolled_back'] });
    expect(rollback(b.migrationId).outcome)
      .toBe('rolled_back');
  });
});

describe('worker profile gate and clock', () => {
  it('refuses topics whose worker would not run the managed binding', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ existingAppServerEndpoint: 'ws://127.0.0.1:9' }) });
    expect(enable()).toMatchObject({ outcome: 'refused', reasons: ['row_worker_profile_unavailable'] });
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    expect(enable({ bot: () => protectedBot({ apiOnly: true }) }))
      .toMatchObject({ outcome: 'refused', reasons: ['row_worker_profile_unavailable'] });
    expect(enable({ bot: () => protectedBot({ larkToolBinding: false }) }))
      .toMatchObject({ outcome: 'refused', reasons: ['row_worker_profile_unavailable'] });
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ workflowNode: { id: 'n' } }) });
    expect(enable()).toMatchObject({ outcome: 'refused', reasons: ['row_worker_profile_unavailable'] });
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ adoptedFrom: { kind: 'tmux' } }) });
    expect(enable()).toMatchObject({ outcome: 'refused', reasons: expect.arrayContaining(['row_worker_profile_unavailable']) });
    expect(ledger()).toEqual([]);
  });

  it('mirrors the worker gate for an ordinary oncall topic', () => {
    expect(workerProtectedProfileAvailable(oldTopic() as never, protectedBot(), 'darwin')).toBe(true);
    expect(workerProtectedProfileAvailable(oldTopic() as never, protectedBot(), 'win32')).toBe(false);
  });

  it('decides the latest migration by commit order even if the clock went back', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const at = (iso: string) => () => new Date(iso);
    const base = { appId: APP, sessionId: SID, dataDir: tempDir, loadConfig: () => ({ bot: protectedBot() }), probe: gone, platform: 'darwin' as const };
    const a = enableProtectedTopic({ ...base, window: window(), now: at('2026-12-16T12:00:00Z') });
    if (a.outcome !== 'applied') throw new Error(JSON.stringify(a));
    expect(rollback(a.migrationId).outcome).toBe('rolled_back');
    const b = enableProtectedTopic({ ...base, window: window(), now: at('2026-12-16T11:00:00Z') });
    if (b.outcome !== 'applied') throw new Error(JSON.stringify(b));
    expect(rollback(b.migrationId).outcome).toBe('rolled_back');
  });
});

