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

import { init, listSessions, getSession, updateSession, closeSession, reactivateClosedSession, readSessionRowSnapshot, __testOnly_setBeforeUnownedRowBegin } from '../src/services/session-store.js';
import { withFileLockSync } from '../src/utils/file-lock.js';
import { runSupervisorBugfixRestart } from '../src/core/supervisor-bugfix-restart.js';
import { protectedResultEgressPolicy, requiresResultIsolation } from '../src/core/plugins/mcp/result-egress-policy.js';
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
    backendType: 'tmux', sandbox: true, sandboxWithholdBotSecret: true, ...extra,
  };
}

function protectedBot(extra: Partial<ProtectedTopicBotFacts> = {}): ProtectedTopicBotFacts {
  // Generic protected-profile bot: no data-mcp plugin id or env is required;
  // plugin-specific policy is carried by `protectedResultTools`.
  return {
    larkAppId: APP, sandbox: 'oncall', sandboxWithholdBotSecret: true, protectedResults: true,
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

  it('enable: refuses when an external daemon claims the lease between the pre-check and BEGIN IMMEDIATE', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    __testOnly_setBeforeUnownedRowBegin(() => {
      init(APP, { occupancy: { bootId: 'boot-raced', pid: process.pid } });
      listSessions();
    });
    expect(enable()).toEqual({ outcome: 'owned', heldBy: 'lease' });
    expect(rows()[SID].protectedResults).toBeUndefined();
    expect(ledger()).toEqual([]);
  });

  it('rollback: refuses the same pre-BEGIN lease race and preserves the migrated row', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable();
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    init('test-app');
    __testOnly_setBeforeUnownedRowBegin(() => {
      init(APP, { occupancy: { bootId: 'boot-raced', pid: process.pid } });
      listSessions();
    });
    expect(rollback(r.migrationId)).toEqual({ outcome: 'owned', heldBy: 'lease' });
    expect(rows()[SID].protectedResults).toBe(true);
    expect(ledger()).toMatchObject([{ state: 'applied' }]);
  });

  it('enable: a lease-less daemon cannot erase migrated protection with a stale-row rename', () => {
    const bot = protectedBot({
      protectedResultTools: { 'report-plugin': ['sensitive_report'] },
    });
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    __testOnly_setBeforeUnownedRowBegin(() => {
      init(APP, {});
      listSessions();
    });
    expect(enable({ bot: () => bot }).outcome).toBe('applied');
    daemonRenamesTopic();
    expect(rows()[SID]).toMatchObject({
      title: 'renamed-by-daemon',
      protectedResults: true,
      protectedResultTools: { 'report-plugin': ['sensitive_report'] },
    });
    // The post-commit cache sync must also adopt the merged protected policy.
    expect(getSession(SID)?.protectedResults).toBe(true);
    expect(getSession(SID)?.protectedResultTools).toEqual({ 'report-plugin': ['sensitive_report'] });
    expect(ledger()).toMatchObject([{ state: 'applied' }]);
  });

  it('rollback: a lease-less daemon cannot resurrect protection with a stale-row rename', () => {
    const bot = protectedBot({ protectedResultTools: { 'report-plugin': ['sensitive_report'] } });
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable({ bot: () => bot });
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    init('test-app');
    __testOnly_setBeforeUnownedRowBegin(() => {
      init(APP, {});
      listSessions();
    });
    expect(rollback(r.migrationId).outcome).toBe('rolled_back');
    daemonRenamesTopic();
    const restored = rows()[SID];
    expect(restored.title).toBe('renamed-by-daemon');
    expect('protectedResults' in restored).toBe(false);
    expect('protectedResultTools' in restored).toBe(false);
    // The live cache must drop the rolled-back keys too, otherwise a later
    // fork/init would keep dispatching protectedResults:true.
    const live = getSession(SID)!;
    expect('protectedResults' in live).toBe(false);
    expect('protectedResultTools' in live).toBe(false);
    expect(ledger()).toMatchObject([{ state: 'rolled_back' }]);
  });

  it('rollback -> close -> reactivate keeps the live cache free of the protected policy', () => {
    const bot = protectedBot({ protectedResultTools: { 'report-plugin': ['sensitive_report'] } });
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable({ bot: () => bot });
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    // Lease-less daemon loads the migrated row into its live cache.
    init(APP, {});
    listSessions();
    expect(getSession(SID)?.protectedResults).toBe(true);

    expect(rollback(r.migrationId).outcome).toBe('rolled_back');

    closeSession(SID, {});
    const liveClosed = getSession(SID)!;
    expect(liveClosed.status).toBe('closed');
    expect('protectedResults' in liveClosed).toBe(false);
    expect('protectedResultTools' in liveClosed).toBe(false);

    const reactivated = reactivateClosedSession(SID);
    expect(reactivated.ok).toBe(true);
    const liveResumed = getSession(SID)!;
    expect(liveResumed.status).toBe('active');
    expect('protectedResults' in liveResumed).toBe(false);
    expect('protectedResultTools' in liveResumed).toBe(false);

    // Disk stays consistent through the lifecycle transitions.
    const disk = rows()[SID];
    expect('protectedResults' in disk).toBe(false);
    expect('protectedResultTools' in disk).toBe(false);
  });

  it('bugfix auto-restart waits for the fleet lock before entering the supervisor queue', async () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const steps: string[] = [];
    let restarted: Promise<void> | undefined;
    __testOnly_setBeforeUnownedRowBegin(() => {
      restarted = runSupervisorBugfixRestart({
        fleetLockTarget: fleetLock(),
        exclusive: async fn => { steps.push('exclusive'); return fn(); },
        restart: async () => {
          steps.push('lease-less-load');
          init(APP, {});
          listSessions();
        },
      });
    });
    expect(enable().outcome).toBe('applied');
    // The migration still holds the file lock here. Entering the in-process
    // exclusive queue before this point would invert the CLI lock/wait order.
    expect(steps).toEqual([]);
    await restarted;
    expect(steps).toEqual(['exclusive', 'lease-less-load']);
    daemonRenamesTopic();
    expect(rows()[SID]).toMatchObject({ title: 'renamed-by-daemon', protectedResults: true });
  });

  it('bugfix auto-restart creates a missing fleet-lock parent directory', async () => {
    const fleetLockTarget = join(tempDir, 'bugfix-new-home', 'nested', 'pm2-fleet-mutation');
    const steps: string[] = [];
    await runSupervisorBugfixRestart({
      fleetLockTarget,
      exclusive: async fn => { steps.push('exclusive'); return fn(); },
      restart: async () => { steps.push('restart'); },
    });
    expect(steps).toEqual(['exclusive', 'restart']);
  });

  it('creates missing parent directories for stop-window locks', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const root = join(tempDir, 'new-home', 'nested');
    const w = fleetStopWindow({
      fleetLockTarget: join(root, 'fleet', 'pm2-fleet-mutation'),
      configLockTargets: [join(root, 'bots', 'bots.json'), join(root, 'global', 'config.json')],
      member: { appId: APP, name: 'bot-a' },
      readStatus: () => AT_REST,
      readCommands: () => [],
    });
    expect(enable({ window: w }).outcome).toBe('applied');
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

  it('refuses string oncall rows because the current fork mapping cannot transmit them', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ sandbox: 'oncall' }) });
    expect(enable()).toMatchObject({ outcome: 'refused', reasons: expect.arrayContaining([
      'row_sandbox_init_shape_unsupported', 'row_worker_profile_unavailable',
    ]) });
    expect(rows()[SID].protectedResults).toBeUndefined();
  });

  it('refuses while the executor still exists or cannot be probed', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    expect(enable({ probe: () => 'exists' })).toMatchObject({ reasons: ['row_executor_alive'] });
    expect(enable({ probe: () => 'unknown' })).toMatchObject({ reasons: ['row_executor_probe_failed'] });
    expect(ledger()).toEqual([]);
  });

  it('refuses a non-persistent executor (no target to prove gone)', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ backendType: 'riff' }) });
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

  it('reads bot config once inside the window and refuses when protectedResults is off', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    let calls = 0;
    const r = enable({
      bot: () => {
        calls += 1;
        return protectedBot({ protectedResults: false });
      },
    });
    expect(calls).toBe(1);
    expect(r).toMatchObject({ outcome: 'refused', reasons: expect.arrayContaining(['bot_protected_results_off']) });
  });

  it('migrates a generic non-data-mcp plugin slot without any data-mcp plugin or env', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    // A custom plugin using the new object declaration, with no `data-mcp`
    // plugin id and no DATA_MCP_* environment anywhere.
    const generic = protectedBot({
      protectedResultTools: {
        'custom-report-mcp': {
          hostStatusVisible: true,
          tools: { render_report: 'delivery', inspect_catalog: 'metadata' },
        },
      },
    });
    const r = enable({ bot: () => generic });
    expect(r.outcome).toBe('applied');
    const row = rows()[SID];
    expect(row.protectedResults).toBe(true);
    expect(row.protectedResultTools).toEqual({
      'custom-report-mcp': {
        hostStatusVisible: true,
        tools: { render_report: 'delivery', inspect_catalog: 'metadata' },
      },
    });
    // The generic policy composes the custom declaration as delivery-isolated.
    const policy = protectedResultEgressPolicy(true, row.protectedResultTools)!;
    expect(requiresResultIsolation(policy, 'custom-report-mcp', 'render_report')).toBe(true);
    expect(requiresResultIsolation(policy, 'custom-report-mcp', 'inspect_catalog')).toBe(false);
  });

  it('freezes lexical array diagnostics in the migrated topic and restores the original declaration on rollback', () => {
    const originalTools = { 'old-plugin': ['old_tool'] };
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ protectedResultTools: originalTools }) });
    const tokenRules = { literalQuotes: ["'"], lineComments: ['--'],
      blockComments: [{ start: '/*', end: '*/', nested: true }] };
    const field = { type: 'string[]' as const, pattern: '[A-Za-z_][A-Za-z0-9_]*',
      maxItems: 3, maxItemLength: 257, boundToRequestArgument: 'definition', tokenRules };
    const migratedTools = { 'custom-report-mcp': { tools: {
      check_report: { mode: 'projected-status' as const, projection: {
        schemaVersion: 1 as const, issueSummaries: { invalid_definition: 'Invalid definition' },
        diagnosticFields: { names: field },
      } },
    } } };
    const expected = structuredClone(migratedTools);
    const r = enable({ bot: () => protectedBot({ protectedResultTools: migratedTools }) });
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    tokenRules.literalQuotes.splice(0);
    tokenRules.blockComments[0]!.nested = false;
    field.maxItemLength = 1;
    const frozen = rows()[SID].protectedResultTools;
    expect(frozen).toEqual(expected);
    const policy = protectedResultEgressPolicy(true, frozen)!;
    const projected = policy['custom-report-mcp']!.tools.check_report!.projection!;
    expect(projected.diagnosticFields!.names).toEqual(expected['custom-report-mcp'].tools.check_report.projection.diagnosticFields.names);
    expect(rollback(r.migrationId).outcome).toBe('rolled_back');
    expect(rows()[SID].protectedResultTools).toEqual(originalTools);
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
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ protectedResultTools: { 'old-plugin': ['old_tool'] } }) });
    // Make the ledger insert fail inside the transaction.
    const db = new DatabaseSync(sessionStorePath(tempDir, APP));
    db.exec('CREATE TABLE ops_protected_migrations(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, original_present INTEGER NOT NULL, original_value TEXT, state TEXT NOT NULL CHECK(state = \'never\'), applied_at TEXT NOT NULL, rolled_back_at TEXT)');
    db.close();
    expect(() => enable()).toThrow();
    expect(rows()[SID].protectedResults).toBeUndefined();
    expect(rows()[SID].protectedResultTools).toEqual({ 'old-plugin': ['old_tool'] });
    expect(ledger()).toEqual([]);
  });

  it('rolls back the ledger and preserves the original shape when the session update fails', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ protectedResultTools: { 'old-plugin': ['old_tool'] } }) });
    const db = new DatabaseSync(sessionStorePath(tempDir, APP));
    db.exec("CREATE TRIGGER deny_session_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'simulated session write failure'); END;");
    db.close();
    expect(() => enable()).toThrow(/simulated session write failure/);
    expect(rows()[SID].protectedResults).toBeUndefined();
    expect(rows()[SID].protectedResultTools).toEqual({ 'old-plugin': ['old_tool'] });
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

  it('freezes additional protected tools and rolls back to an absent tool table', () => {
    const bot = protectedBot({
      protectedResultTools: { 'report-plugin': ['sensitive_report'] },
    });
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic() });
    const r = enable({ bot: () => bot });
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    const migrated = rows()[SID];
    expect(migrated.protectedResultTools).toEqual({ 'report-plugin': ['sensitive_report'] });
    const policy = protectedResultEgressPolicy(true, migrated.protectedResultTools)!;
    expect(requiresResultIsolation(policy, 'report-plugin', 'sensitive_report')).toBe(true);
    expect(requiresResultIsolation(policy, 'data-mcp', 'run_query_for_user')).toBe(true);
    // Later live-config edits must not mutate the frozen session snapshot.
    bot.protectedResultTools!['report-plugin']!.push('later_live_tool');
    expect(rows()[SID].protectedResultTools).toEqual({ 'report-plugin': ['sensitive_report'] });
    expect(rollback(r.migrationId).outcome).toBe('rolled_back');
    const restored = rows()[SID];
    expect('protectedResults' in restored).toBe(false);
    expect('protectedResultTools' in restored).toBe(false);
  });

  it('restores the original tool table and refuses to overwrite tools changed after migration', () => {
    const originalTools = { 'old-plugin': ['old_tool'] };
    const migratedTools = { 'new-plugin': ['new_tool'] };
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ protectedResultTools: originalTools }) });
    const bot = protectedBot({ protectedResultTools: migratedTools });
    const r = enable({ bot: () => bot });
    if (r.outcome !== 'applied') throw new Error(JSON.stringify(r));
    expect(rows()[SID].protectedResultTools).toEqual(migratedTools);
    expect(ledger()).toMatchObject([{
      original_tools_present: 1,
      migrated_tools_present: 1,
    }]);

    const changed = rows()[SID];
    seedPersistedSessionRows(tempDir, APP, { [SID]: { ...changed, protectedResultTools: { 'new-plugin': ['changed_later'] } } });
    expect(rollback(r.migrationId)).toMatchObject({ outcome: 'refused', reasons: ['row_tools_changed_since_migration'] });

    seedPersistedSessionRows(tempDir, APP, { [SID]: { ...changed, protectedResultTools: migratedTools } });
    expect(rollback(r.migrationId).outcome).toBe('rolled_back');
    expect(rows()[SID].protectedResultTools).toEqual(originalTools);
  });

  it('fails closed when a legacy migration has no tool snapshot', () => {
    seedPersistedSessionRows(tempDir, APP, { [SID]: oldTopic({ protectedResults: true }) });
    const db = new DatabaseSync(sessionStorePath(tempDir, APP));
    db.exec('CREATE TABLE ops_protected_migrations(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, original_present INTEGER NOT NULL, original_value TEXT, state TEXT NOT NULL, applied_at TEXT NOT NULL, rolled_back_at TEXT)');
    db.prepare('INSERT INTO ops_protected_migrations(id, session_id, original_present, original_value, state, applied_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('pm-legacy', SID, 0, 'null', 'applied', new Date().toISOString());
    db.close();
    expect(rollback('pm-legacy')).toMatchObject({ outcome: 'refused', reasons: ['migration_tools_unrecorded'] });
    expect(rows()[SID].protectedResults).toBe(true);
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

