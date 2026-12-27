import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { ExecutionCapacitySqlMeter } from './helpers/execution-capacity-sql-meter.js';
import { readIndependentCapacityLedger } from './helpers/execution-capacity-sql-reader.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { registerBot } from '../src/bot-registry.js';
import * as sqlite from '../src/services/sqlite-compat.js';
import * as store from '../src/services/session-store.js';
import type { ExecutionCapacityRecord } from '../src/services/execution-capacity.js';

const APP = 'session_store_cap_perf';
const originalOpen = sqlite.openDatabaseSyncOrThrow;
const originalParse = JSON.parse;

let dataDir: string;
let previousDataDir: string | undefined;
let meter: ExecutionCapacitySqlMeter;
let observer: sqlite.DatabaseSyncLike;
let seq = 0;

function makeSession(label: string, status: 'active' | 'closed' = 'active'): Session {
  const n = ++seq;
  const row = store.createSession(`oc_cap_perf_${n}`, `om_cap_perf_${n}`, label, 'group', 'thread');
  row.larkAppId = APP;
  row.creatorOpenId = 'ou_cap_perf_owner';
  if (status === 'closed') {
    row.status = 'closed';
    row.closedAt = new Date().toISOString();
  }
  store.updateSession(row);
  return row;
}

function seedHistoricalSessions(count: number): Session[] {
  const db = originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
  try {
    const insert = db.prepare('INSERT INTO sessions (session_id, status, row) VALUES (?, ?, ?)');
    const created: Session[] = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < count; i++) {
        const n = ++seq;
        const sessionId = `hist-session-${n}`;
        const row: Session = {
          sessionId,
          larkAppId: APP,
          chatId: `oc_hist_${n}`,
          chatType: 'group',
          rootMessageId: `om_hist_${n}`,
          scope: 'thread',
          title: `historical-${i}`,
          status: 'closed',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastMessageAt: '2026-01-01T00:00:00.000Z',
          closedAt: '2026-01-01T01:00:00.000Z',
          creatorOpenId: 'ou_hist_owner',
        } as Session;
        insert.run(sessionId, 'closed', JSON.stringify(row));
        created.push(row);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return created;
  } finally {
    db.close();
  }
}

function makeRecord(sessionId: string, order: number, overrides: Partial<ExecutionCapacityRecord> = {}): ExecutionCapacityRecord {
  return {
    sessionId,
    initiator: JSON.stringify([APP, 'ou_cap_perf_owner']),
    creatorOpenId: 'ou_cap_perf_owner',
    phase: 'waiting_for_capacity',
    order,
    pending: [{
      id: `req-${order}`,
      turnId: `turn-${order}`,
      kind: 'input',
      payload: { content: `payload-${order}` },
      state: 'prepared',
      admittedAt: Date.now(),
    }],
    inFlight: [],
    history: [],
    queuedAt: Date.now(),
    ...overrides,
  };
}

function readDurableSession(sessionId: string): Session | undefined {
  const hit = observer.prepare('SELECT row FROM sessions WHERE session_id = ?').get(sessionId) as { row: string } | undefined;
  return hit ? originalParse(hit.row) as Session : undefined;
}

function countSessionSelectGets(frame: ReturnType<ExecutionCapacitySqlMeter['end']>): number {
  return frame.trace.filter(
    e => e.type === 'sql' && e.method === 'get' && /\bFROM\s+sessions\b/i.test(String(e.sql)),
  ).length;
}

beforeEach(() => {
  previousDataDir = process.env.SESSION_DATA_DIR;
  dataDir = mkdtempSync(join(process.env.__TEST_DATA_DIR_FENCE ?? tmpdir(), 'session-store-cap-perf-'));
  process.env.SESSION_DATA_DIR = dataDir;
  seq = 0;
  meter = new ExecutionCapacitySqlMeter();
  vi.spyOn(sqlite, 'openDatabaseSyncOrThrow').mockImplementation((...args) => {
    const db = originalOpen(...args);
    return basename(args[0]) === 'sessions.db' ? meter.wrap(db) : db;
  });
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' });
  store.init(APP, { occupancy: { bootId: 'cap-perf-boot', pid: process.pid } });
  // Ensure the SQLite database file is materialized before opening the observer.
  makeSession('bootstrap', 'closed');
  observer = originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'), { readOnly: true });
});

afterEach(() => {
  meter.current = undefined;
  observer?.close();
  meter.closeRemaining();
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDir;
});

describe('mutateExecutionCapacity lazy session map', () => {
  it('avoids full-table session scans and deserializes only accessed keys when many unrelated historical sessions exist', () => {
    const historical = seedHistoricalSessions(200);
    const target = makeSession('target-hot');
    const untouchedActive = makeSession('untouched-active');

    const parsedSessionIds: string[] = [];
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation(((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      const value = originalParse(text, reviver);
      if (value && typeof value === 'object' && typeof (value as Session).sessionId === 'string' && typeof (value as Session).chatId === 'string') {
        parsedSessionIds.push((value as Session).sessionId);
      }
      return value;
    }) as typeof JSON.parse);

    meter.begin('point-lookup-update');
    const outcome = store.mutateExecutionCapacity(APP, (state, rows) => {
      expect(rows).toBeInstanceOf(Map);
      expect(rows.has(target.sessionId)).toBe(true);
      // Repeated get/has on the same key must hit the lazy cache without re-querying SQLite.
      const row1 = rows.get(target.sessionId)!;
      const row2 = rows.get(target.sessionId)!;
      expect(row1).toBe(row2);
      expect(rows.has('non-existent-session')).toBe(false);
      expect(rows.get('non-existent-session')).toBeUndefined();
      // Repeated miss lookup must also be cached.
      expect(rows.get('non-existent-session')).toBeUndefined();

      const rec = makeRecord(target.sessionId, state.nextOrder++);
      state.records[target.sessionId] = rec;
      row1.executionCapacity = {
        phase: rec.phase,
        initiator: rec.initiator,
        queuedAt: rec.queuedAt,
        pendingInputs: rec.pending.length,
      };
      return 'updated';
    });
    const frame = meter.end();
    parseSpy.mockRestore();

    expect(outcome).toBe('updated');
    expect(frame.counts.fullSessionScans).toBe(0);
    expect(frame.counts.fullSessionRows).toBe(0);
    expect(frame.counts.sessionUpdates).toBe(1);
    // Point lookup for target (1) + cached miss for non-existent (1) + persistRowInner CAS read for target (1) = 3.
    expect(countSessionSelectGets(frame)).toBe(3);
    // Only the accessed target session was deserialized (once on lazy get, once inside persistRowInner CAS merge),
    // never any of the 200 historical sessions or the untouched active session.
    expect(new Set(parsedSessionIds)).toEqual(new Set([target.sessionId]));
    expect(parsedSessionIds).not.toContain(untouchedActive.sessionId);
    expect(parsedSessionIds).not.toContain(historical[0]!.sessionId);

    const durableTarget = readDurableSession(target.sessionId);
    expect(durableTarget?.executionCapacity?.phase).toBe('waiting_for_capacity');
    expect(store.getOwnedSession(target.sessionId)?.executionCapacity?.phase).toBe('waiting_for_capacity');
    expect(readDurableSession(untouchedActive.sessionId)?.executionCapacity).toBeUndefined();
    expect(readDurableSession(historical[0]!.sessionId)?.executionCapacity).toBeUndefined();
  });

  it('performs zero session queries when callback does not access the sessions map', () => {
    seedHistoricalSessions(120);
    const target = makeSession('ledger-only');
    store.mutateExecutionCapacity(APP, state => {
      state.records[target.sessionId] = makeRecord(target.sessionId, state.nextOrder++);
    });

    meter.begin('ledger-only-mutation');
    store.mutateExecutionCapacity(APP, state => {
      state.records[target.sessionId]!.reason = 'ledger_only_note';
    });
    const frame = meter.end();

    expect(frame.counts.fullSessionScans).toBe(0);
    expect(frame.counts.sessionUpdates).toBe(0);
    expect(countSessionSelectGets(frame)).toBe(0);
    expect(readIndependentCapacityLedger(observer)?.records[target.sessionId]?.reason).toBe('ledger_only_note');
  });

  it('reuses the row fetched by the unchanged predicate on mismatch without an extra selectRow or full scan', () => {
    seedHistoricalSessions(80);
    const target = makeSession('unchanged-fallthrough');

    meter.begin('unchanged-fallthrough');
    const result = store.mutateExecutionCapacity(
      APP,
      (state, rows) => {
        const row = rows.get(target.sessionId)!;
        const rec = makeRecord(target.sessionId, state.nextOrder++);
        state.records[target.sessionId] = rec;
        row.executionCapacity = {
          phase: rec.phase,
          initiator: rec.initiator,
          queuedAt: rec.queuedAt,
          pendingInputs: 1,
        };
        return 'repaired';
      },
      {
        sessionId: target.sessionId,
        result: 'skipped',
        matches: () => false,
      },
    );
    const frame = meter.end();

    expect(result).toBe('repaired');
    expect(frame.counts.fullSessionScans).toBe(0);
    expect(frame.counts.sessionUpdates).toBe(1);
    // 1 GET for unchanged check (reused by rows.get) + 1 GET inside persistRowInner CAS = 2.
    expect(countSessionSelectGets(frame)).toBe(2);
  });

  it('supports set(), delete(), and clear() without triggering full-table scan and commits only modified rows', () => {
    seedHistoricalSessions(100);
    const s1 = makeSession('set-without-get');
    const s2 = makeSession('delete-target');
    const s3 = makeSession('delete-then-set');

    // Seed initial projection on s1 and s3 so clearing/replacing executionCapacity is observable.
    store.mutateExecutionCapacity(APP, (state, rows) => {
      for (const s of [s1, s3]) {
        const rec = makeRecord(s.sessionId, state.nextOrder++);
        state.records[s.sessionId] = rec;
        const row = rows.get(s.sessionId)!;
        row.executionCapacity = { phase: 'waiting_for_capacity', initiator: rec.initiator, pendingInputs: 1 };
      }
    });

    meter.begin('set-and-delete-point-ops');
    store.mutateExecutionCapacity(APP, (_state, rows) => {
      // set() without prior get() must still detect executionCapacity change against persisted DB row.
      const replacement1: Session = { ...s1, executionCapacity: undefined };
      rows.set(s1.sessionId, replacement1);
      expect(rows.get(s1.sessionId)).toBe(replacement1);

      // delete() on existing returns true, on already-deleted / missing returns false.
      expect(rows.delete(s2.sessionId)).toBe(true);
      expect(rows.delete(s2.sessionId)).toBe(false);
      expect(rows.has(s2.sessionId)).toBe(false);
      expect(rows.get(s2.sessionId)).toBeUndefined();
      expect(rows.delete('never-existed')).toBe(false);

      // delete() followed by set() must still compare against original DB before-snapshot.
      expect(rows.delete(s3.sessionId)).toBe(true);
      rows.set(s3.sessionId, {
        ...s3,
        executionCapacity: { phase: 'idle', initiator: 'reassigned', pendingInputs: 0 },
      });
    });
    const frame = meter.end();

    expect(frame.counts.fullSessionScans).toBe(0);
    expect(frame.counts.sessionUpdates).toBe(2);
    expect(readDurableSession(s1.sessionId)?.executionCapacity).toBeUndefined();
    expect(readDurableSession(s2.sessionId)?.executionCapacity).toBeUndefined();
    expect(readDurableSession(s3.sessionId)?.executionCapacity?.phase).toBe('idle');

    // clear() followed by set() must not trigger full scan and still persists change against DB.
    meter.begin('clear-then-set');
    store.mutateExecutionCapacity(APP, (_state, rows) => {
      rows.clear();
      expect(rows.size).toBe(0);
      expect(rows.has(s3.sessionId)).toBe(false);
      rows.set(s3.sessionId, { ...s3, executionCapacity: undefined });
    });
    const clearFrame = meter.end();

    expect(clearFrame.counts.fullSessionScans).toBe(0);
    expect(clearFrame.counts.sessionUpdates).toBe(1);
    expect(readDurableSession(s3.sessionId)?.executionCapacity).toBeUndefined();
  });

  it.each([
    ['keys', (rows: Map<string, Session>) => [...rows.keys()]],
    ['values', (rows: Map<string, Session>) => [...rows.values()].map(r => r.sessionId)],
    ['entries', (rows: Map<string, Session>) => [...rows.entries()].map(([k]) => k)],
    ['Symbol.iterator', (rows: Map<string, Session>) => [...rows].map(([k]) => k)],
    ['forEach', (rows: Map<string, Session>) => {
      const seen: string[] = [];
      rows.forEach((_v, k) => seen.push(k));
      return seen;
    }],
    ['size', (rows: Map<string, Session>) => rows.size],
  ])('hydrates all rows at most once when %s is invoked, preserving prior point mutations and deletions', (mode, inspect) => {
    const historical = seedHistoricalSessions(25);
    const modified = makeSession('pre-mutated');
    const deleted = makeSession('pre-deleted');
    // Total in DB: 1 bootstrap + 25 historical + 2 created = 28.
    const expectedTotal = 1 + historical.length + 2;

    meter.begin(`hydrate-${mode}`);
    const observed = store.mutateExecutionCapacity(APP, (state, rows) => {
      const rec = makeRecord(modified.sessionId, state.nextOrder++);
      state.records[modified.sessionId] = rec;

      const row = rows.get(modified.sessionId)!;
      row.executionCapacity = { phase: 'waiting_for_capacity', initiator: rec.initiator, pendingInputs: 1 };
      expect(rows.delete(deleted.sessionId)).toBe(true);

      const first = inspect(rows);
      // Calling iteration a second time in the same transaction must NOT scan again.
      const secondSize = rows.size;
      const allKeys = [...rows.keys()];
      const refreshedModified = rows.get(modified.sessionId);
      return { first, secondSize, allKeys, refreshedModified };
    });
    const frame = meter.end();

    expect(frame.counts.fullSessionScans).toBe(1);
    expect(observed.secondSize).toBe(expectedTotal - 1);
    expect(observed.allKeys).toHaveLength(expectedTotal - 1);
    expect(observed.allKeys).toContain(modified.sessionId);
    expect(observed.allKeys).toContain(historical[0]!.sessionId);
    expect(observed.allKeys).not.toContain(deleted.sessionId);
    expect(observed.refreshedModified?.executionCapacity?.phase).toBe('waiting_for_capacity');
    if (mode === 'size') {
      expect(observed.first).toBe(expectedTotal - 1);
    } else {
      expect((observed.first as string[]).sort()).toEqual([...observed.allKeys].sort());
    }
    // Only the actually modified row is persisted despite hydrating all rows.
    expect(frame.counts.sessionUpdates).toBe(1);
    expect(readDurableSession(modified.sessionId)?.executionCapacity?.phase).toBe('waiting_for_capacity');
  });

  it('housekeeping batch avoids full-table session scan when many unrelated historical sessions exist', () => {
    seedHistoricalSessions(150);
    const activeA = makeSession('hk-active-a');
    const activeB = makeSession('hk-active-b');
    const extraNonCapacity = makeSession('hk-extra');

    store.mutateExecutionCapacity(APP, (state, rows) => {
      for (const s of [activeA, activeB]) {
        const rec = makeRecord(s.sessionId, state.nextOrder++);
        state.records[s.sessionId] = rec;
        rows.get(s.sessionId)!.executionCapacity = { phase: rec.phase, initiator: rec.initiator, pendingInputs: 1 };
      }
    });

    meter.begin('housekeeping-with-historical');
    store.runExecutionCapacityHousekeeping(APP, () => {
      store.mutateExecutionCapacity(APP, (state, rows) => {
        expect(rows.get(activeA.sessionId)?.sessionId).toBe(activeA.sessionId);
        expect(rows.get(activeB.sessionId)?.sessionId).toBe(activeB.sessionId);
        // Untouched capacity records were preloaded in one join query; accessing an
        // outside session still falls back lazily to a single point query.
        expect(rows.get(extraNonCapacity.sessionId)?.sessionId).toBe(extraNonCapacity.sessionId);
        state.records[activeA.sessionId]!.reason = 'hk_touched';
      });
    });
    const frame = meter.end();

    expect(frame.counts.fullSessionScans).toBe(0);
    expect(frame.counts.fullSessionRows).toBe(0);
    // Only the single non-capacity fallback key required a point SELECT FROM sessions.
    expect(countSessionSelectGets(frame)).toBe(1);
    expect(frame.counts.sessionUpdates).toBe(0);
    expect(readIndependentCapacityLedger(observer)?.records[activeA.sessionId]?.reason).toBe('hk_touched');
  });

  it('rolls back SQLite and leaves in-memory cache untouched when the callback throws', () => {
    seedHistoricalSessions(50);
    const target = makeSession('rollback-target');
    const beforeCache = structuredClone(store.getOwnedSession(target.sessionId)?.executionCapacity);
    const beforeDisk = readDurableSession(target.sessionId);

    meter.begin('rollback-on-throw');
    expect(() => store.mutateExecutionCapacity(APP, (state, rows) => {
      const rec = makeRecord(target.sessionId, state.nextOrder++);
      state.records[target.sessionId] = rec;
      const row = rows.get(target.sessionId)!;
      row.executionCapacity = { phase: 'executing', initiator: rec.initiator, token: 'tok-uncommitted', pendingInputs: 0 };
      throw new Error('intentional-capacity-abort');
    })).toThrow(/intentional-capacity-abort/);
    const frame = meter.end();

    expect(frame.counts.rollbacks).toBe(1);
    expect(frame.counts.commits).toBe(0);
    expect(frame.counts.fullSessionScans).toBe(0);
    expect(readDurableSession(target.sessionId)).toEqual(beforeDisk);
    expect(store.getOwnedSession(target.sessionId)?.executionCapacity).toEqual(beforeCache);
    expect(readIndependentCapacityLedger(observer)?.records?.[target.sessionId]).toBeUndefined();
  });

  it('fails closed on corrupt row payload when that row is accessed via point lookup or hydrateAll', () => {
    const healthy = makeSession('healthy-row');
    const corrupt = makeSession('corrupt-row');
    const rawDb = originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    try {
      // Valid JSON scalar (`null`) passes SQLite's virtual json_extract columns,
      // while deserializing it as a Session row must fail closed.
      rawDb.prepare('UPDATE sessions SET row = ? WHERE session_id = ?').run('null', corrupt.sessionId);
    } finally {
      rawDb.close();
    }

    // Point lookup of a healthy row succeeds without touching the corrupt unrelated row.
    store.mutateExecutionCapacity(APP, (state, rows) => {
      const row = rows.get(healthy.sessionId)!;
      const rec = makeRecord(healthy.sessionId, state.nextOrder++);
      state.records[healthy.sessionId] = rec;
      row.executionCapacity = { phase: rec.phase, initiator: rec.initiator, pendingInputs: 1 };
    });
    expect(readDurableSession(healthy.sessionId)?.executionCapacity?.phase).toBe('waiting_for_capacity');

    // Point lookup of the corrupt row must fail closed and roll back.
    expect(() => store.mutateExecutionCapacity(APP, (state, rows) => {
      state.nextOrder++;
      rows.get(corrupt.sessionId);
    })).toThrow();

    // Full iteration (hydrateAll) must also fail closed when encountering the corrupt row.
    expect(() => store.mutateExecutionCapacity(APP, (state, rows) => {
      state.nextOrder++;
      return rows.size;
    })).toThrow();
    expect(readIndependentCapacityLedger(observer)?.nextOrder).toBe(2);
  });

  it('preserves serialized concurrent capacity updates across processes without lost writes', async () => {
    const sA = makeSession('concurrent-a');
    const sB = makeSession('concurrent-b');
    const dbPath = join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db');

    // Spawn a second process that holds an immediate SQLite write lock briefly,
    // updates sB's capacity record + projection, and commits while the parent
    // concurrently runs mutateExecutionCapacity for sA against the same store.
    const child = spawnTsEvalWithRepoImports(`
      import { openDatabaseSyncOrThrow } from './src/services/sqlite-compat.js';
      const db = openDatabaseSyncOrThrow(${JSON.stringify(dbPath)});
      db.exec('PRAGMA busy_timeout = 3000;');
      db.exec('BEGIN IMMEDIATE');
      process.send?.({ locked: true });
      const until = Date.now() + 120;
      while (Date.now() < until) { /* hold write lock briefly */ }
      const hit = db.prepare('SELECT row FROM sessions WHERE session_id = ?').get(${JSON.stringify(sB.sessionId)});
      const parsed = JSON.parse(hit.row);
      parsed.executionCapacity = { phase: 'waiting_for_capacity', initiator: 'child-writer', pendingInputs: 1 };
      db.prepare('UPDATE sessions SET row = ? WHERE session_id = ?').run(JSON.stringify(parsed), ${JSON.stringify(sB.sessionId)});
      db.exec('COMMIT');
      db.close();
      process.send?.({ committed: true });
    `, {
      cwd: process.cwd(),
      env: { ...process.env, SESSION_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child lock timeout')), 10_000);
      child.once('error', reject);
      child.on('message', (msg: { locked?: boolean }) => {
        if (msg?.locked) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    // Parent enters mutateExecutionCapacity while child holds BEGIN IMMEDIATE;
    // SQLite busy_timeout serializes the write lock and neither update is lost.
    store.mutateExecutionCapacity(APP, (state, rows) => {
      const rec = makeRecord(sA.sessionId, state.nextOrder++);
      state.records[sA.sessionId] = rec;
      const row = rows.get(sA.sessionId)!;
      row.executionCapacity = { phase: rec.phase, initiator: rec.initiator, pendingInputs: 1 };
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code));
    });
    expect(exitCode).toBe(0);

    // Both sA (parent) and sB (child) persisted cleanly with zero lost writes.
    expect(readDurableSession(sA.sessionId)?.executionCapacity?.phase).toBe('waiting_for_capacity');
    expect(readDurableSession(sB.sessionId)?.executionCapacity?.initiator).toBe('child-writer');
    expect(readIndependentCapacityLedger(observer)?.records[sA.sessionId]?.phase).toBe('waiting_for_capacity');
  });
});
