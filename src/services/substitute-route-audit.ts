import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { SubstituteIntentReason } from '../core/plugins/substitute-intent/gateway.js';
import { logger } from '../utils/logger.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';

type LegacySubstituteIntentReason = 'seed_ignore' | 'seed_handle' | 'seed_uncertain'
  | 'seed_timeout' | 'seed_unavailable' | 'seed_invalid';
export type SubstituteRouteReason = SubstituteIntentReason | LegacySubstituteIntentReason
  | 'direct_mention' | 'quoted_message'
  | 'non_text' | 'existing_session' | 'other_route' | 'excluded_chat' | 'chat_disabled'
  | 'keyword_miss' | 'topic_disabled';

export type SubstituteRouteStatus = 'ignored' | 'passed' | 'opened' | 'answered';

export interface SubstituteRouteRecord {
  chatId: string;
  messageId: string;
  reason: SubstituteRouteReason;
  routedAt: number;
  status: SubstituteRouteStatus;
  sessionId: string | null;
  replyMessageId: string | null;
}

interface RoutePageOptions { status?: SubstituteRouteStatus; cursor?: number | null; limit?: number }
export interface SubstituteRoutePage {
  rows: SubstituteRouteRecord[];
  counts: Record<SubstituteRouteStatus | 'total', number>;
  nextCursor: number | null;
}

// Preserve the per-app path and schema used by earlier builds.
const schema = `CREATE TABLE IF NOT EXISTS routes (
  message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, reason TEXT NOT NULL, routed_at INTEGER NOT NULL,
  status TEXT NOT NULL, session_id TEXT, turn_id TEXT, reply_message_id TEXT
);
CREATE INDEX IF NOT EXISTS substitute_routes_turn ON routes(chat_id,session_id,turn_id);
CREATE INDEX IF NOT EXISTS substitute_routes_status ON routes(status);`;

const projection = `message_id AS messageId, chat_id AS chatId, reason, routed_at AS routedAt,
  status, session_id AS sessionId, reply_message_id AS replyMessageId`;

type AuditWrite = { mode: 'create' | 'update'; run: (db: DatabaseSyncLike) => void };
const pendingWrites = new Map<string, AuditWrite[]>();
const writeRetryDelaysMs = [25, 50, 100, 200, 400, 800, 1_600];
const maxPendingWrites = 128;

function withAuditDb<T>(dataDir: string, appId: string, mode: 'create' | 'update' | 'read', run: (db: DatabaseSyncLike) => T): T | undefined {
  if (!/^cli_[a-z0-9_]{1,120}$/i.test(appId)) return undefined;
  const directory = join(dataDir, 'substitute-routes');
  const filename = join(directory, `${appId}.db`);
  if (mode === 'create') mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    if (!lstatSync(directory).isDirectory() || !lstatSync(filename).isFile()) throw new Error('unsafe_substitute_routes_store');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (mode !== 'create') return undefined;
    try { closeSync(openSync(filename, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600)); }
    catch (openError) {
      if ((openError as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(filename).isFile()) throw openError;
    }
  }
  const db = openDatabaseSyncOrThrow(filename, { readOnly: mode === 'read' });
  try {
    db.exec(mode === 'read' ? 'PRAGMA busy_timeout=150' : 'PRAGMA busy_timeout=0');
    if (mode === 'create') {
      chmodSync(filename, 0o600);
      db.exec(schema);
    } else if (mode === 'read' && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='routes'").get()) {
      // A Dashboard read can arrive after the private file is created but before its first write.
      return undefined;
    }
    return run(db);
  } finally {
    db.close();
  }
}

function tryAuditWrite(dataDir: string, appId: string, write: AuditWrite): boolean {
  try {
    withAuditDb(dataDir, appId, write.mode, write.run);
  } catch (error) {
    // Bun exposes SQLite's symbolic code. Node uses a generic code with a numeric SQLite errcode.
    const { code, errcode } = error as { code?: string; errcode?: number };
    const baseCode = typeof errcode === 'number' ? errcode & 0xff : undefined;
    if (baseCode === 5 || baseCode === 6 || /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(code ?? '')) return false;
    logger.warn(`[substitute-routes:${appId}] could not update audit store`);
  }
  return true;
}

function observe(dataDir: string, appId: string, mode: AuditWrite['mode'], run: AuditWrite['run']): void {
  const key = join(dataDir, appId);
  const write = { mode, run };
  const pending = pendingWrites.get(key);
  if (pending) {
    if (pending.length < maxPendingWrites) pending.push(write);
    else logger.warn(`[substitute-routes:${appId}] audit write queue is full`);
    return;
  }
  if (tryAuditWrite(dataDir, appId, write)) return;

  // Preserve decision → admission → reply order across a transient lock without making
  // the caller wait for it. Limit both the retry window and the queued work per bot.
  const queue = [write];
  pendingWrites.set(key, queue);
  let retryIndex = 0;
  const flush = () => {
    while (queue.length && tryAuditWrite(dataDir, appId, queue[0]!)) {
      queue.shift();
      retryIndex = 0;
    }
    const delay = writeRetryDelaysMs[retryIndex++];
    if (queue.length && delay !== undefined) {
      setTimeout(flush, delay).unref();
      return;
    }
    if (queue.length) logger.warn(`[substitute-routes:${appId}] audit store remained locked, dropping ${queue.length} writes`);
    pendingWrites.delete(key);
  };
  setTimeout(flush, writeRetryDelaysMs[retryIndex++]!).unref();
}

export function recordSubstituteRoute(dataDir: string, appId: string, value: {
  messageId: string; chatId: string; reason: SubstituteRouteReason; ignored: boolean; existingOnly?: true;
}): void {
  const routedAt = Date.now();
  const status = value.ignored ? 'ignored' : 'passed';
  if (value.existingOnly) {
    observe(dataDir, appId, 'update', db => {
      db.prepare(`UPDATE routes SET reason=?,status=? WHERE chat_id=? AND message_id=? AND status IN ('ignored','passed')`)
        .run(value.reason, status, value.chatId, value.messageId);
    });
    return;
  }
  observe(dataDir, appId, 'create', db => {
    db.prepare(`INSERT INTO routes(message_id,chat_id,reason,routed_at,status) VALUES (?,?,?,?,?)
      ON CONFLICT(message_id) DO UPDATE SET reason=excluded.reason,status=excluded.status
      WHERE routes.chat_id=excluded.chat_id AND routes.status IN ('ignored','passed')`)
      .run(value.messageId, value.chatId, value.reason, routedAt, status);
  });
}

export function admitSubstituteRoute(dataDir: string, appId: string, chatId: string, messageId: string, sessionId: string, turnId: string): void {
  observe(dataDir, appId, 'update', db => {
    db.prepare(`UPDATE routes SET status='opened',session_id=?,turn_id=? WHERE chat_id=? AND message_id=? AND status='passed'`)
      .run(sessionId, turnId, chatId, messageId);
  });
}

export function recordSubstituteRouteReply(dataDir: string, appId: string, chatId: string, sessionId: string, turnId: string, replyMessageId: string): void {
  if (!replyMessageId) return;
  observe(dataDir, appId, 'update', db => {
    db.prepare(`UPDATE routes SET status='answered',reply_message_id=? WHERE chat_id=? AND session_id=? AND turn_id=? AND status='opened'`)
      .run(replyMessageId, chatId, sessionId, turnId);
  });
}

export function getSubstituteRoute(dataDir: string, appId: string, messageId: string): SubstituteRouteRecord | undefined {
  return withAuditDb(dataDir, appId, 'read', db => {
    const row = db.prepare(`SELECT ${projection} FROM routes WHERE message_id=?`).get(messageId);
    return (row ?? undefined) as SubstituteRouteRecord | undefined;
  });
}

export function listSubstituteRoutes(dataDir: string, appId: string, options: RoutePageOptions = {}): SubstituteRoutePage {
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const counts = { total: 0, ignored: 0, passed: 0, opened: 0, answered: 0 };
  return withAuditDb(dataDir, appId, 'read', db => {
    // Read counts and rows from the same snapshot while the daemon updates routes.
    db.exec('BEGIN');
    try {
      for (const { status, count } of db.prepare('SELECT status,COUNT(*) AS count FROM routes GROUP BY status').all() as Array<{ status: SubstituteRouteStatus; count: number }>) {
        counts[status] = count;
        counts.total += count;
      }
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (options.status) { where.push('status=?'); params.push(options.status); }
      if (options.cursor) { where.push('rowid<?'); params.push(options.cursor); }
      const rows = db.prepare(`SELECT rowid,${projection} FROM routes ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY rowid DESC LIMIT ?`)
        .all(...params, limit + 1) as Array<SubstituteRouteRecord & { rowid: number }>;
      const page = rows.slice(0, limit);
      return { rows: page.map(({ rowid: _cursor, ...row }) => row), counts, nextCursor: rows.length > limit ? page.at(-1)!.rowid : null };
    } finally {
      db.exec('ROLLBACK');
    }
  }) ?? { rows: [], counts, nextCursor: null };
}
