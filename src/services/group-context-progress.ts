import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';

interface ProgressKey {
  appId: string;
  chatId: string;
  scope: string;
}

export interface ProgressCursor {
  id: string;
  time: number;
}

export interface ProgressSnapshot {
  generation: string;
  advance: boolean;
  verifiedEmpty?: true;
  scope: string;
  base: ProgressCursor | null;
  time: number;
}

/** Strict runtime check for the verifiedEmpty marker. Rows come from JSON, so a
 *  malformed/legacy value may be the string "false" or another truthy value; only
 *  the boolean true denotes a legitimate verified-empty interval. */
export function isVerifiedEmptyMarker(progress: unknown): boolean {
  return !!progress && typeof progress === 'object'
    && (progress as { verifiedEmpty?: unknown }).verifiedEmpty === true;
}

interface ProgressRow {
  generation: string;
  gen_seq: number;
  prepared_through: number;
  retired_through: number;
  confirmed_id: string | null;
  confirmed_time: number | null;
  counted_id: string | null;
  counted_time: number | null;
  total: number | null;
  earliest: number | null;
  verified: number;
}

function withProgress<Result>(dataDir: string, operation: (db: DatabaseSyncLike) => Result): Result {
  const directory = join(dataDir, 'group-context-progress');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'progress.db');
  const db = openDatabaseSyncOrThrow(path);
  try {
    chmodSync(path, 0o600);
    db.exec(`PRAGMA busy_timeout = 1500;
      CREATE TABLE IF NOT EXISTS progress (
        app TEXT NOT NULL, chat TEXT NOT NULL, scope TEXT NOT NULL, generation TEXT NOT NULL,
        gen_seq INTEGER NOT NULL DEFAULT 0, prepared_through INTEGER NOT NULL DEFAULT 0, retired_through INTEGER NOT NULL DEFAULT 0,
        confirmed_id TEXT, confirmed_time INTEGER, counted_id TEXT, counted_time INTEGER,
        total INTEGER, earliest INTEGER, verified INTEGER NOT NULL,
        PRIMARY KEY (app, chat, scope)
      ) WITHOUT ROWID`);
    const columns = db.prepare('PRAGMA table_info(progress)').all() as Array<{ name: string }>;
    for (const name of ['gen_seq', 'prepared_through', 'retired_through']) {
      if (!columns.some(column => column.name === name)) {
        db.exec(`ALTER TABLE progress ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
      }
    }
    return operation(db);
  } finally { db.close(); }
}

export function readGroupProgress(dataDir: string, key: ProgressKey): ProgressRow | undefined {
  return withProgress(dataDir, db => db.prepare('SELECT * FROM progress WHERE app=? AND chat=? AND scope=?')
    .get(key.appId, key.chatId, key.scope) as ProgressRow | undefined);
}

export function saveGroupCount(dataDir: string, key: ProgressKey, generation: string, genSeq: number,
  base: ProgressCursor | null, upper: ProgressCursor, count?: { total: number; earliest: number | null }): boolean {
  return withProgress(dataDir, db => {
    const params = [key.appId, key.chatId, key.scope];
    db.exec('BEGIN IMMEDIATE');
    try {
      const before = db.prepare('SELECT gen_seq FROM progress WHERE app=? AND chat=? AND scope=?')
        .get(...params) as { gen_seq: number } | undefined;
      // Atomic stale-generation fence: a write carrying an older monotonic
      // generation (a scan that was in flight across a toggle) must never reset
      // a newer baseline. Returns false without touching the row.
      if (before && Number.isInteger(before.gen_seq) && genSeq < before.gen_seq) {
        db.exec('COMMIT');
        return false;
      }
      db.prepare(`INSERT INTO progress (app, chat, scope, generation, gen_seq, verified) VALUES (?, ?, ?, ?, ?, 0)
        ON CONFLICT(app,chat,scope) DO UPDATE SET generation=excluded.generation, gen_seq=excluded.gen_seq,
        retired_through=MAX(retired_through,prepared_through,COALESCE(confirmed_time,0),COALESCE(counted_time,0)),
        confirmed_id=NULL, confirmed_time=NULL, counted_id=NULL, counted_time=NULL, total=NULL, earliest=NULL, verified=0
        WHERE excluded.gen_seq > progress.gen_seq OR
          (excluded.gen_seq = progress.gen_seq AND excluded.generation = ('upgrade:' || progress.generation))`)
        .run(...params, generation, genSeq);
      const row = db.prepare('SELECT * FROM progress WHERE app=? AND chat=? AND scope=?').get(...params) as ProgressRow;
      if (genSeq !== row.gen_seq || generation !== row.generation || upper.time <= row.retired_through) {
        db.exec('COMMIT');
        return false;
      }
      const matches = row.confirmed_id === (base?.id ?? null) && row.confirmed_time === (base?.time ?? null);
      if (matches && upper.time > row.prepared_through) {
        db.prepare('UPDATE progress SET prepared_through=? WHERE app=? AND chat=? AND scope=?').run(upper.time, ...params);
      }
      if (matches && (row.counted_time === null || row.counted_time <= upper.time)) {
        if (count) {
          db.prepare(`UPDATE progress SET counted_id=?, counted_time=?, total=?, earliest=?, verified=1
            WHERE app=? AND chat=? AND scope=?`).run(upper.id, upper.time, count.total, count.earliest, ...params);
        } else {
          db.prepare('UPDATE progress SET verified=0 WHERE app=? AND chat=? AND scope=?').run(...params);
        }
      }
      db.exec('COMMIT');
      return matches;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
}

export function confirmGroupProgress(dataDir: string, input: { appId: string; chatId: string; turnId: string }, snapshot: ProgressSnapshot): void {
  if (!snapshot.advance) return;
  withProgress(dataDir, db => {
    const baseId = snapshot.base?.id ?? null;
    const baseTime = snapshot.base?.time ?? null;
    // Monotonic advance. Receipts for two turns built from the same null
    // baseline (first enable / generation reset) can arrive in either order:
    // a newer snapshot time wins, an older receipt never rolls the cursor back.
    // For a non-null base, advancement stays within [base.time, snapshot.time).
    db.prepare(`UPDATE progress SET confirmed_id=?, confirmed_time=?, counted_id=?, counted_time=?,
      total=0, earliest=NULL, verified=1 WHERE app=? AND chat=? AND scope=?
      AND generation=? AND (
        (confirmed_id IS ? AND confirmed_time IS ?)
        OR (confirmed_time IS NOT NULL AND confirmed_time < ? AND (? IS NULL OR confirmed_time >= ?))
      )`)
      .run(input.turnId, snapshot.time, input.turnId, snapshot.time, input.appId, input.chatId, snapshot.scope,
        snapshot.generation, baseId, baseTime, snapshot.time, baseTime, baseTime);
  });
}
