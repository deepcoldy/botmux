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
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

let tempDir: string;

vi.mock('../src/config.js', () => ({
  config: { session: { get dataDir() { return tempDir; } } },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { init, listSessions, getSession, __testOnly_setBeforeUnownedRowBegin } from '../src/services/session-store.js';
import {
  enableProtectedTopic,
  rollbackProtectedTopic,
  type ProtectedTopicBotFacts,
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

function enable(opts: { bot?: () => ProtectedTopicBotFacts | undefined; probe?: () => 'missing' | 'exists' | 'unknown' } = {}) {
  return enableProtectedTopic({
    appId: APP, sessionId: SID, dataDir: tempDir,
    loadBot: opts.bot ?? (() => protectedBot()),
    probe: opts.probe ?? gone,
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

describe('mutual exclusion with daemon start', () => {
  it('refuses when a queued start completes (daemon load claims the lease) between the pre-check and BEGIN IMMEDIATE', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    __testOnly_setBeforeUnownedRowBegin(() => {
      // The real daemon load path: init as store owner with an occupancy holder,
      // then load() — which claims the lease inside its own BEGIN IMMEDIATE.
      init(APP, { occupancy: { bootId: 'boot-new', pid: process.pid } });
      listSessions();
    });
    const result = enable();
    expect(result).toEqual({ outcome: 'owned', heldBy: 'lease' });
    expect(rows()[SID].protectedResults).toBeUndefined();
    expect(ledger()).toEqual([]);
  });

  it('refuses when a live lease exists before the command runs', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    seedOccupancyLease(tempDir, APP, { ownerPid: process.pid, bootId: 'b', leaseUntil: Date.now() + 60_000 });
    expect(enable()).toEqual({ outcome: 'owned', heldBy: 'lease' });
    expect(ledger()).toEqual([]);
  });

  it('a daemon that loads after commit sees the migrated row', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable();
    expect(r.outcome).toBe('applied');
    init(APP, { occupancy: { bootId: 'boot-after', pid: process.pid } });
    expect(getSession(SID)?.protectedResults).toBe(true);
  });

  it('rollback is refused the same way when a start completes in the window', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    __testOnly_setBeforeUnownedRowBegin(() => {
      init(APP, { occupancy: { bootId: 'boot-new', pid: process.pid } });
      listSessions();
    });
    expect(rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: r.migrationId, dataDir: tempDir, probe: gone }))
      .toEqual({ outcome: 'owned', heldBy: 'lease' });
    expect(rows()[SID].protectedResults).toBe(true);
    expect(ledger()[0].state).toBe('applied');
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
    expect(enableProtectedTopic({ appId: APP, sessionId: 'nope', dataDir: tempDir, loadBot: () => protectedBot(), probe: gone }))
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
    const back = rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: r.migrationId, dataDir: tempDir, probe: gone });
    expect(back).toMatchObject({ outcome: 'rolled_back', restored: 'absent' });
    expect('protectedResults' in rows()[SID]).toBe(false);
    expect(ledger()[0].state).toBe('rolled_back');
    // Second rollback of the same id is refused.
    expect(rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: r.migrationId, dataDir: tempDir, probe: gone }))
      .toMatchObject({ outcome: 'refused', reasons: ['migration_rolled_back'] });
  });

  it('restores an explicit false', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ protectedResults: false }) });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: r.migrationId, dataDir: tempDir, probe: gone });
    expect(rows()[SID].protectedResults).toBe(false);
  });

  it('refuses unknown ids, ids of another topic, and rollback while the executor exists', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    expect(rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: 'pm-x', dataDir: tempDir, probe: gone }))
      .toMatchObject({ reasons: ['migration_unknown'] });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    const other = '99999999-2222-4333-8444-555555555555';
    seedPersistedSessionRows(tempDir, APP, { [other]: oldTopic({ sessionId: other }) });
    expect(rollbackProtectedTopic({ appId: APP, sessionId: other, migrationId: r.migrationId, dataDir: tempDir, probe: gone }))
      .toMatchObject({ reasons: ['migration_session_mismatch'] });
    expect(rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: r.migrationId, dataDir: tempDir, probe: () => 'exists' }))
      .toMatchObject({ reasons: ['row_executor_alive'] });
    expect(rows()[SID].protectedResults).toBe(true);
  });

  it('refuses rollback when the field changed after the migration', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    const cur = rows()[SID];
    seedPersistedSessionRows(tempDir, APP, { [SID]: { ...cur, protectedResults: false } });
    expect(rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: r.migrationId, dataDir: tempDir, probe: gone }))
      .toMatchObject({ reasons: ['row_changed_since_migration'] });
  });

  it('refuses rolling back a superseded migration', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const a = enable();
    if (a.outcome !== 'applied') throw new Error(JSON.stringify(a));
    rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: a.migrationId, dataDir: tempDir, probe: gone });
    const b = enable();
    if (b.outcome !== 'applied') throw new Error(JSON.stringify(b));
    expect(rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: a.migrationId, dataDir: tempDir, probe: gone }))
      .toMatchObject({ reasons: ['migration_rolled_back'] });
    expect(rollbackProtectedTopic({ appId: APP, sessionId: SID, migrationId: b.migrationId, dataDir: tempDir, probe: gone }).outcome)
      .toBe('rolled_back');
  });
});
