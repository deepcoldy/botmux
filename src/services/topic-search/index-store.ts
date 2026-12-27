import { chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike, type StatementLike } from '../sqlite-compat.js';
import type { Session } from '../../types.js';
import { enumerateSources, readJsonlPage, readTopicSession, readTopicSessions, sessionQueueAnchor,
  sourceRevision, type SourceFile, type SourceKind, type SourceRevision, type SourceStatus } from './sources.js';
import { readOutputJournalPage, type OutputPagePosition } from './output-journal.js';
import { beginPinnedRead } from './readonly-sqlite.js';
import { readGroupContextPage, readGroupContextExistingIds, type GroupChange } from './group-context.js';
import { entrySchema, docSchema, finalEntry, groupEntry, inboundEntry, kindPriority, replyEntry, titleEntry,
  type Entry, type TopicDocument, type AnchorLookup } from './documents.js';

const APPLICATION_ID = 0x42545331;
const SCHEMA_VERSION = 8;
const TABLES = ['sync_meta', 'sources', 'gc_chat_state', 'gc_pending', 'entries', 'source_sessions', 'docs', 'recalled',
  'session_tags', 'topic_tags',
  'docs_fts', 'docs_fts_data', 'docs_fts_idx', 'docs_fts_docsize', 'docs_fts_config',
  'docs_short', 'docs_short_data', 'docs_short_idx', 'docs_short_docsize', 'docs_short_config'];

// Hex tokens keep SQLite's tokenizer from folding, splitting, or normalizing
// CJK characters. Prefix queries on one encoded point match every bigram
// starting with it as well as the last single point of each run.
const CJK_POINT = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]$/u;
export function isIndexedCjkTerm(term: string): boolean {
  const points = Array.from(term);
  return points.length >= 1 && points.length <= 2 && points.every(point => CJK_POINT.test(point));
}
export function cjkToken(term: string): string {
  return 'x' + Array.from(term, point => point.codePointAt(0)!.toString(16).padStart(6, '0')).join('');
}
function shortTokens(text: string): string {
  // SQLite LIKE stops at NUL, even when Bun exposes subsequent text; every
  // token family must follow the same visible prefix as the LIKE predicates.
  const visible = text.split('\u0000')[0];
  const tokens: string[] = [];
  let previous = '';
  for (const point of visible) {
    if (CJK_POINT.test(point)) {
      if (previous) tokens.push(cjkToken(previous + point));
      previous = point;
    } else {
      if (previous) tokens.push(cjkToken(previous));
      previous = '';
    }
  }
  if (previous) tokens.push(cjkToken(previous));
  const words = new Set<string>();
  for (const match of visible.matchAll(/[A-Za-z0-9_]+/g)) {
    if (/^[A-Za-z0-9]{1,2}$/.test(match[0])) words.add('w' + match[0].toLowerCase());
  }
  return [...tokens, ...words].join(' ');
}
const SHORT_SCHEMA = `CREATE VIRTUAL TABLE docs_short USING fts5(tokens,content='',contentless_delete=1,detail=none)`;
// A connection opened by a v6 process before migration can otherwise continue
// writing docs after the schema changes. Require every text mutation to follow
// the v7 short-index protocol; stale writers fail in the same transaction.
const SHORT_WRITE_GUARDS = `
CREATE TRIGGER IF NOT EXISTS topic_docs_short_insert AFTER INSERT ON docs
WHEN NOT EXISTS (SELECT 1 FROM docs_short WHERE rowid=NEW.id)
BEGIN SELECT RAISE(ABORT, 'topic_index_stale_writer'); END;
CREATE TRIGGER IF NOT EXISTS topic_docs_short_update BEFORE UPDATE OF text ON docs
WHEN NEW.text IS NOT OLD.text AND EXISTS (SELECT 1 FROM docs_short WHERE rowid=OLD.id)
BEGIN SELECT RAISE(ABORT, 'topic_index_stale_writer'); END;
CREATE TRIGGER IF NOT EXISTS topic_docs_short_delete BEFORE DELETE ON docs
WHEN EXISTS (SELECT 1 FROM docs_short WHERE rowid=OLD.id)
BEGIN SELECT RAISE(ABORT, 'topic_index_stale_writer'); END;`;
const DROP_SHORT_WRITE_GUARDS = `
DROP TRIGGER IF EXISTS topic_docs_short_insert;
DROP TRIGGER IF EXISTS topic_docs_short_update;
DROP TRIGGER IF EXISTS topic_docs_short_delete;`;

function migrateV6ToV7(db: DatabaseSyncLike): void {
  db.exec(SHORT_SCHEMA);
  const insert = db.prepare('INSERT INTO docs_short(rowid,tokens) VALUES(?,?)');
  let cursor = 0;
  for (;;) {
    const rows = db.prepare('SELECT id,CAST(text AS BLOB) AS text_bytes FROM docs WHERE id>? ORDER BY id LIMIT 500').all(cursor);
    if (!rows.length) break;
    for (const raw of rows) {
      const row = z.object({ id: z.number(), text_bytes: z.instanceof(Uint8Array) }).parse(raw);
      insert.run(row.id, shortTokens(Buffer.from(row.text_bytes).toString('utf8')));
      cursor = row.id;
    }
  }
  db.exec('PRAGMA user_version=7');
}

const V8_INDEXES = `
CREATE INDEX IF NOT EXISTS ix_docs_message_id ON docs(message_id,anchor) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_docs_time_ms ON docs(time_ms DESC,id);
CREATE INDEX IF NOT EXISTS ix_docs_anchor_kind_time ON docs(anchor,kind,sender_type,time_ms,id);
CREATE INDEX IF NOT EXISTS ix_entries_group_chat_id ON entries(source_path,json_extract(source_key,'$[0]'),id) WHERE kind='group';
CREATE INDEX IF NOT EXISTS ix_entries_reanchor ON entries(anchor_explicit,kind,session_id,anchor) WHERE kind IN ('reply','final') AND session_id IS NOT NULL AND anchor_explicit=0;`;

function migrateV7ToV8(db: DatabaseSyncLike): void {
  db.exec(V8_INDEXES);
  db.exec('PRAGMA user_version=8');
}

const preparedStatementCache = new WeakMap<DatabaseSyncLike, Map<string, StatementLike>>();
function prepareCached(db: DatabaseSyncLike, sql: string): StatementLike {
  let cache = preparedStatementCache.get(db);
  if (!cache) {
    cache = new Map();
    preparedStatementCache.set(db, cache);
  }
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

/** Canonical tag paths use trimmed, whitespace-normalized segments. Invalid
 * persisted values are ignored rather than broadening a visibility query. */
export function normalizeTopicTagPath(path: unknown): string | undefined {
  const raw = typeof path === 'string' ? path.split('/') : Array.isArray(path) ? path : undefined;
  if (!raw?.length || raw.some(part => typeof part !== 'string')) return undefined;
  const parts = (raw as string[]).map(part => part.trim().replace(/\s+/g, ' '));
  if (parts.some(part => !part || /[\/\u0000-\u001f\u007f-\u009f]/.test(part))) return undefined;
  const normalized = parts.join('/');
  return normalized.length <= 200 ? normalized : undefined;
}

export function topicTagPrefixes(path: string): string[] {
  const parts = path.split('/');
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}
const SCHEMA = `
CREATE TABLE sync_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),last_sync_started_at INTEGER,last_sync_finished_at INTEGER,last_full_check_at INTEGER,last_skipped INTEGER,last_malformed_lines INTEGER) STRICT;
INSERT INTO sync_meta(singleton) VALUES(1);
CREATE TABLE sources(path TEXT PRIMARY KEY,kind TEXT NOT NULL,dev INTEGER,ino INTEGER,size INTEGER,mtime_ms REAL,
 wal_size INTEGER,wal_mtime_ms REAL,offset INTEGER NOT NULL DEFAULT 0,cursor_seq INTEGER,cursor_updated_at INTEGER,cursor_fingerprint TEXT) STRICT;
CREATE TABLE gc_chat_state(source_path TEXT NOT NULL,chat_id TEXT NOT NULL,pruned_count INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(source_path,chat_id)) STRICT;
CREATE TABLE gc_pending(source_path TEXT NOT NULL,seq INTEGER NOT NULL,reason TEXT NOT NULL,anchor TEXT,PRIMARY KEY(source_path,seq)) STRICT;
CREATE TABLE entries(id INTEGER PRIMARY KEY,source_path TEXT NOT NULL,source_key TEXT NOT NULL,kind TEXT NOT NULL,anchor TEXT NOT NULL,dedup_key TEXT NOT NULL,
 message_id TEXT,session_id TEXT,lark_app_id TEXT,sender_type TEXT,sender_id TEXT,sender_name TEXT,time_ms INTEGER,text TEXT NOT NULL,anchor_explicit INTEGER NOT NULL DEFAULT 0,UNIQUE(source_path,source_key)) STRICT;
CREATE INDEX ix_entries_merge ON entries(anchor,dedup_key);
CREATE INDEX ix_entries_dedup ON entries(dedup_key);
CREATE INDEX ix_entries_session_anchor ON entries(session_id,anchor) WHERE session_id IS NOT NULL;
CREATE INDEX ix_entries_kind_source_anchor ON entries(kind,source_path,anchor);
CREATE INDEX ix_entries_inbound_app ON entries(source_path,lark_app_id) WHERE kind='inbound';
CREATE TABLE source_sessions(source_path TEXT NOT NULL,session_id TEXT NOT NULL,PRIMARY KEY(source_path,session_id)) STRICT;
CREATE INDEX ix_source_sessions_session ON source_sessions(session_id,source_path);
CREATE TABLE docs(id INTEGER PRIMARY KEY,anchor TEXT NOT NULL,dedup_key TEXT NOT NULL,kind TEXT NOT NULL,sources TEXT NOT NULL,
 message_id TEXT,session_id TEXT,lark_app_id TEXT,sender_type TEXT,sender_id TEXT,sender_name TEXT,time_ms INTEGER,text TEXT NOT NULL,UNIQUE(anchor,dedup_key)) STRICT;
CREATE INDEX ix_docs_dedup ON docs(dedup_key);
${V8_INDEXES}
CREATE TABLE recalled(source_path TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(source_path,message_id)) STRICT;
CREATE INDEX ix_recalled_message ON recalled(message_id);
CREATE TABLE session_tags(source_path TEXT NOT NULL,session_id TEXT NOT NULL,anchor TEXT NOT NULL,tag_path TEXT NOT NULL,tag_prefix TEXT NOT NULL,
 seq INTEGER NOT NULL,PRIMARY KEY(source_path,session_id,tag_prefix)) STRICT;
CREATE INDEX ix_session_tags_prefix ON session_tags(tag_prefix,anchor,session_id);
CREATE INDEX ix_session_tags_anchor ON session_tags(anchor,session_id);
CREATE TABLE topic_tags(source_path TEXT NOT NULL,session_id TEXT NOT NULL,anchor TEXT NOT NULL,tag_path TEXT NOT NULL,tag_prefix TEXT NOT NULL,
 seq INTEGER NOT NULL,PRIMARY KEY(source_path,session_id,tag_prefix)) STRICT;
CREATE INDEX ix_topic_tags_prefix ON topic_tags(tag_prefix,anchor,session_id);
CREATE INDEX ix_topic_tags_anchor ON topic_tags(anchor,session_id);
CREATE VIRTUAL TABLE docs_fts USING fts5(text,content='docs',content_rowid='id',tokenize='trigram');
${SHORT_SCHEMA};
${SHORT_WRITE_GUARDS}`;
export const sourceSchema = z.object({ path: z.string(), kind: z.enum(['queue','turn_sends','session_store','group_context','output_journal']),
  dev: z.number().nullable(), ino: z.number().nullable(), size: z.number().nullable(), mtime_ms: z.number().nullable(),
  wal_size: z.number().nullable(), wal_mtime_ms: z.number().nullable(), offset: z.number(),
  cursor_seq: z.number().nullable(), cursor_updated_at: z.number().nullable(), cursor_fingerprint: z.string().nullable() });
type StoredSource = z.infer<typeof sourceSchema>;
export class TopicIndexError extends Error {
  constructor(message: string, readonly exitCode: 4 | 5 = 4) { super(message); this.name = 'TopicIndexError'; }
}
export function topicIndexPath(dataDir: string): string { return join(dataDir, 'topic-search', 'index.sqlite'); }
export function assertTopicIndexEngine(): void {
  const db = openDatabaseSyncOrThrow(':memory:');
  try { db.exec("CREATE VIRTUAL TABLE capability USING fts5(text,tokenize='trigram')"); }
  finally { db.close(); }
}
function version(db: DatabaseSyncLike): number {
  return z.object({ user_version: z.number() }).parse(db.prepare('PRAGMA user_version').get()).user_version;
}
function hasColumn(db: DatabaseSyncLike, table: string, column: string): boolean {
  return db.prepare(`PRAGMA table_info(${table})`).all()
    .some(row => z.object({ name: z.string() }).parse(row).name === column);
}
function migrateV5ToV6(db: DatabaseSyncLike): boolean {
  db.exec(`
    CREATE TABLE IF NOT EXISTS source_sessions(source_path TEXT NOT NULL,session_id TEXT NOT NULL,PRIMARY KEY(source_path,session_id)) STRICT;
    CREATE INDEX IF NOT EXISTS ix_source_sessions_session ON source_sessions(session_id,source_path);
    CREATE INDEX IF NOT EXISTS ix_entries_dedup ON entries(dedup_key);
    CREATE INDEX IF NOT EXISTS ix_entries_session_anchor ON entries(session_id,anchor) WHERE session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_entries_kind_source_anchor ON entries(kind,source_path,anchor);
    CREATE INDEX IF NOT EXISTS ix_entries_inbound_app ON entries(source_path,lark_app_id) WHERE kind='inbound';
    CREATE INDEX IF NOT EXISTS ix_docs_dedup ON docs(dedup_key);
    CREATE INDEX IF NOT EXISTS ix_recalled_message ON recalled(message_id);
  `);
  let droppedLegacy = false;
  if (hasColumn(db, 'entries', 'related_session_ids')) {
    db.exec(`
      INSERT OR IGNORE INTO source_sessions(source_path,session_id)
      SELECT DISTINCT src.source_path, j.value
      FROM (
        SELECT source_path, related_session_ids
        FROM entries
        WHERE kind='inbound'
          AND source_path LIKE 'queues/%.jsonl'
          AND related_session_ids IS NOT NULL
        GROUP BY source_path, related_session_ids
      ) src, json_each(src.related_session_ids) j
      WHERE typeof(j.value)='text'
    `);
    db.exec('ALTER TABLE entries DROP COLUMN related_session_ids');
    droppedLegacy = true;
  }
  if (hasColumn(db, 'docs', 'related_session_ids')) {
    db.exec('ALTER TABLE docs DROP COLUMN related_session_ids');
    droppedLegacy = true;
  }
  db.exec(`PRAGMA user_version=6`);
  return droppedLegacy;
}
function validateIdentity(db: DatabaseSyncLike): void {
  const id = z.object({ application_id: z.number() }).parse(db.prepare('PRAGMA application_id').get()).application_id;
  if (id !== APPLICATION_ID) throw new TopicIndexError('foreign_topic_index');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
    .map(row => z.object({ name: z.string() }).parse(row).name);
  if (tables.some(name => !TABLES.includes(name))) throw new TopicIndexError('unknown_topic_index_table');
}
export function indexTransaction<T>(db: DatabaseSyncLike, run: () => T): T {
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (error) {
    if (/busy|locked/i.test(String(error))) throw new TopicIndexError('topic_index_lock_timeout', 5);
    throw error;
  }
  try { const result = run(); db.exec('COMMIT'); return result; }
  catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back on an I/O error. */ }
    throw error;
  }
}

/** Read-only handles own a pinned read transaction, released by close(). */
export function openTopicIndex(dataDir: string, options: { readOnly?: boolean; busyTimeoutMs?: number } = {}): DatabaseSyncLike {
  const path = topicIndexPath(dataDir);
  const directory = join(dataDir, 'topic-search');
  if (existsSync(directory) && !lstatSync(directory).isDirectory()) throw new TopicIndexError('unsafe_topic_index_directory');
  if (!options.readOnly) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!existsSync(path)) {
      // Publish a complete database. Another first-time writer must never see
      // our empty file and misclassify it as a foreign database.
      const temporary = `${path}.${randomUUID()}.tmp`;
      closeSync(openSync(temporary,'wx',0o600));
      try {
        const fresh = openDatabaseSyncOrThrow(temporary);
        try {
          indexTransaction(fresh, () => {
            fresh.exec(`PRAGMA application_id=${APPLICATION_ID}`);
            fresh.exec(SCHEMA); fresh.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
          });
        } finally { fresh.close(); }
        try { linkSync(temporary,path); }
        catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
      } finally { rmSync(temporary,{ force: true }); }
    }
  }
  if (!existsSync(path) || !lstatSync(path).isFile()) throw new TopicIndexError('topic_index_unavailable');
  if (options.readOnly) {
    const reader = beginPinnedRead(openDatabaseSyncOrThrow(path, { readOnly: true }), options.busyTimeoutMs);
    try {
      validateIdentity(reader);
      if (version(reader) !== SCHEMA_VERSION) throw new TopicIndexError('topic_index_schema_mismatch');
      return reader;
    } catch (error) { reader.close(); throw error; }
  }
  // Validate an existing file before any writable PRAGMA or permission change.
  const reader = openDatabaseSyncOrThrow(path, { readOnly: true });
  try { reader.exec('PRAGMA busy_timeout=5000'); validateIdentity(reader); }
  finally { reader.close(); }
  const db = openDatabaseSyncOrThrow(path);
  try {
    db.exec('PRAGMA busy_timeout=30000');
    let migratedLegacyRelations = false;
    indexTransaction(db, () => {
      validateIdentity(db);
      const currentVersion = version(db);
      if (currentVersion >= 5 && currentVersion < SCHEMA_VERSION) {
        if (currentVersion === 5) {
          migratedLegacyRelations = migrateV5ToV6(db);
        }
        if (currentVersion <= 6) {
          migrateV6ToV7(db);
        }
        if (currentVersion <= 7) {
          migrateV7ToV8(db);
        }
      } else if (currentVersion !== SCHEMA_VERSION) {
        db.exec(DROP_SHORT_WRITE_GUARDS);
        db.exec('DROP TABLE IF EXISTS docs_fts');
        db.exec('DROP TABLE IF EXISTS docs_short');
        for (const name of ['topic_tags','session_tags','recalled','docs','source_sessions','entries','gc_pending','gc_chat_state','sources','sync_meta']) db.exec(`DROP TABLE IF EXISTS ${name}`);
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      }
      db.exec(SHORT_WRITE_GUARDS);
    });
    if (migratedLegacyRelations) {
      try { db.exec('VACUUM'); } catch { /* Best-effort compaction after dropping legacy per-row relation payloads. */ }
    }
    chmodSync(directory, 0o700); chmodSync(path, 0o600);
    // Changing journal mode can report SQLITE_BUSY immediately despite
    // busy_timeout when another opener owns the write lock. Retry only this
    // idempotent switch; all other initialization errors retain their behavior.
    for (let attempt = 1; ; attempt++) {
      try { db.exec('PRAGMA journal_mode=WAL'); break; }
      catch (error) {
        if (!/busy|locked/i.test(String(error)) || attempt === 10) throw error;
        const delay = Math.min(20 * attempt, 120) + Number(process.hrtime.bigint() % 17n);
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay); } catch { /* Retry even if synchronous sleep is unavailable. */ }
      }
    }
    // Derived search index in WAL mode: NORMAL stays corruption-safe without per-transaction fsync amplification.
    db.exec('PRAGMA synchronous=NORMAL');
    return db;
  } catch (error) { db.close(); throw error; }
}

function storedSource(db: DatabaseSyncLike, path: string): StoredSource | undefined {
  const row = prepareCached(db, 'SELECT * FROM sources WHERE path=?').get(path);
  return row ? sourceSchema.parse(row) : undefined;
}
export function sameRevision(stored: StoredSource | undefined, current: SourceRevision): boolean {
  return !!stored && stored.dev === current.dev && stored.ino === current.ino && stored.size === current.size
    && stored.mtime_ms === current.mtimeMs && stored.wal_size === (current.wal?.size ?? null)
    && stored.wal_mtime_ms === (current.wal?.mtimeMs ?? null);
}
function replaced(stored: StoredSource | undefined, current: SourceRevision): boolean {
  return !!stored && (stored.dev !== current.dev || stored.ino !== current.ino);
}
function saveSource(db: DatabaseSyncLike, source: SourceFile, revision: SourceRevision, progress: {
  offset?: number; seq?: number; updatedAt?: number; fingerprint?: string | null; complete: boolean;
}): void {
  prepareCached(db, `INSERT INTO sources(path,kind,dev,ino,size,mtime_ms,wal_size,wal_mtime_ms,offset,cursor_seq,cursor_updated_at,cursor_fingerprint)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET kind=excluded.kind,dev=excluded.dev,ino=excluded.ino,
    size=excluded.size,mtime_ms=excluded.mtime_ms,wal_size=excluded.wal_size,wal_mtime_ms=excluded.wal_mtime_ms,
    offset=excluded.offset,cursor_seq=excluded.cursor_seq,cursor_updated_at=excluded.cursor_updated_at,cursor_fingerprint=excluded.cursor_fingerprint`)
    .run(source.relativePath, source.kind, revision.dev, revision.ino, revision.size, progress.complete ? revision.mtimeMs : null,
      revision.wal?.size ?? null, revision.wal?.mtimeMs ?? null, progress.offset ?? 0, progress.seq ?? null, progress.updatedAt ?? null,
      progress.fingerprint ?? null);
}

function touchEntry(db: DatabaseSyncLike, sourcePath: string, sourceKey: string, touched: Set<string>): void {
  const old = prepareCached(db, 'SELECT dedup_key FROM entries WHERE source_path=? AND source_key=?').get(sourcePath, sourceKey);
  if (old) touched.add(z.object({ dedup_key: z.string() }).parse(old).dedup_key);
}
function removeEntry(db: DatabaseSyncLike, sourcePath: string, sourceKey: string, touched: Set<string>): void {
  touchEntry(db, sourcePath, sourceKey, touched);
  prepareCached(db, 'DELETE FROM entries WHERE source_path=? AND source_key=?').run(sourcePath, sourceKey);
}
function putEntry(db: DatabaseSyncLike, entry: Entry, touched: Set<string>): void {
  touchEntry(db, entry.source_path, entry.source_key, touched);
  touched.add(entry.dedup_key);
  prepareCached(db, `INSERT INTO entries(source_path,source_key,kind,anchor,dedup_key,message_id,session_id,lark_app_id,sender_type,sender_id,sender_name,time_ms,text,anchor_explicit)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_path,source_key) DO UPDATE SET kind=excluded.kind,anchor=excluded.anchor,
    dedup_key=excluded.dedup_key,message_id=excluded.message_id,session_id=excluded.session_id,lark_app_id=excluded.lark_app_id,
    sender_type=excluded.sender_type,sender_id=excluded.sender_id,sender_name=excluded.sender_name,time_ms=excluded.time_ms,text=excluded.text,
    anchor_explicit=excluded.anchor_explicit`)
    .run(entry.source_path,entry.source_key,entry.kind,entry.anchor,entry.dedup_key,entry.message_id,entry.session_id,
      entry.lark_app_id,entry.sender_type,entry.sender_id,entry.sender_name,entry.time_ms,entry.text,entry.anchor_explicit);
}
function removeSource(db: DatabaseSyncLike, path: string, touched: Set<string>): void {
  for (const raw of prepareCached(db, 'SELECT dedup_key FROM entries WHERE source_path=? UNION SELECT message_id AS dedup_key FROM recalled WHERE source_path=?').all(path,path)) {
    touched.add(z.object({ dedup_key: z.string() }).parse(raw).dedup_key);
  }
  for (const table of ['entries','source_sessions','gc_chat_state','gc_pending','recalled','session_tags','topic_tags']) prepareCached(db, `DELETE FROM ${table} WHERE source_path=?`).run(path);
  prepareCached(db, 'DELETE FROM sources WHERE path=?').run(path);
}
function mergeDocuments(db: DatabaseSyncLike, touched: ReadonlySet<string>): void {
  if (!touched.size) return;
  const keys = JSON.stringify([...touched]);
  const existing = new Map<string, TopicDocument[]>();
  for (const raw of prepareCached(db, 'SELECT * FROM docs WHERE dedup_key IN (SELECT value FROM json_each(?))').all(keys)) {
    const doc = docSchema.parse(raw);
    const group = existing.get(doc.dedup_key);
    if (group) group.push(doc); else existing.set(doc.dedup_key,[doc]);
  }
  const groups = new Map<string,Entry[]>();
  for (const raw of prepareCached(db, 'SELECT * FROM entries WHERE dedup_key IN (SELECT value FROM json_each(?)) ORDER BY source_path,source_key').all(keys)) {
    const entry = entrySchema.parse(raw);
    const group = groups.get(entry.dedup_key);
    if (group) group.push(entry); else groups.set(entry.dedup_key,[entry]);
  }
  const isRecalled = prepareCached(db, 'SELECT 1 FROM recalled WHERE message_id=? LIMIT 1');
  const deleteFts = prepareCached(db, "INSERT INTO docs_fts(docs_fts,rowid,text) VALUES('delete',?,?)");
  const deleteShort = prepareCached(db, "DELETE FROM docs_short WHERE rowid=?");
  const insertShort = prepareCached(db, 'INSERT INTO docs_short(rowid,tokens) VALUES(?,?)');
  const deleteDoc = prepareCached(db, 'DELETE FROM docs WHERE id=?');
  const updateDoc = prepareCached(db, `UPDATE docs SET anchor=?,kind=?,sources=?,message_id=?,session_id=?,lark_app_id=?,
    sender_type=?,sender_id=?,sender_name=?,time_ms=? WHERE id=?`);
  const updateDocWithText = prepareCached(db, `UPDATE docs SET anchor=?,kind=?,sources=?,message_id=?,session_id=?,lark_app_id=?,
    sender_type=?,sender_id=?,sender_name=?,time_ms=?,text=? WHERE id=?`);
  const nextDocId = prepareCached(db, 'SELECT COALESCE(MAX(id),0)+1 AS id FROM docs');
  const insertDoc = prepareCached(db, `INSERT INTO docs(id,anchor,dedup_key,kind,sources,message_id,session_id,lark_app_id,sender_type,sender_id,sender_name,time_ms,text)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertFts = prepareCached(db, 'INSERT INTO docs_fts(rowid,text) VALUES(?,?)');
  const deleteDocument = (doc: TopicDocument): void => {
    deleteFts.run(doc.id,doc.text);
    deleteShort.run(doc.id);
    deleteDoc.run(doc.id);
  };
  for (const key of touched) {
    const oldDocs = existing.get(key) ?? [];
    const entries = groups.get(key) ?? [];
    entries.sort((a,b) => kindPriority(a.kind)-kindPriority(b.kind) || a.source_path.localeCompare(b.source_path) || a.source_key.localeCompare(b.source_key));
    const winner = entries[0];
    const recalled = !winner || (!!winner.message_id && !!isRecalled.get(winner.message_id));
    if (recalled || !winner) {
      for (const doc of oldDocs) deleteDocument(doc);
      continue;
    }
    const sources = [...new Set(entries.map(entry => entry.kind))].sort((a,b) => kindPriority(a)-kindPriority(b));
    const sourcesJson = JSON.stringify(sources);
    if (oldDocs.length === 1) {
      const oldDoc = oldDocs[0];
      if (oldDoc.text === winner.text) {
        // docs_fts is an external-content FTS5 table over docs.text only.
        // When indexed text is unchanged, update metadata in place (when any
        // metadata actually changed) and preserve the existing rowid with zero
        // FTS5 writes — even inside mixed batches alongside inserts/edits/recalls.
        const metadataChanged = oldDoc.anchor !== winner.anchor
          || oldDoc.kind !== winner.kind
          || JSON.stringify(oldDoc.sources) !== sourcesJson
          || oldDoc.message_id !== winner.message_id
          || oldDoc.session_id !== winner.session_id
          || oldDoc.lark_app_id !== winner.lark_app_id
          || oldDoc.sender_type !== winner.sender_type
          || oldDoc.sender_id !== winner.sender_id
          || oldDoc.sender_name !== winner.sender_name
          || oldDoc.time_ms !== winner.time_ms;
        if (metadataChanged) {
          updateDoc.run(winner.anchor,winner.kind,sourcesJson,winner.message_id,winner.session_id,
            winner.lark_app_id,winner.sender_type,winner.sender_id,winner.sender_name,winner.time_ms,oldDoc.id);
        }
        continue;
      }
      // Indexed text changed: remove old FTS entry, update docs in place to
      // keep rowid ordering stable, then insert the new FTS entry.
      deleteFts.run(oldDoc.id,oldDoc.text);
      deleteShort.run(oldDoc.id);
      updateDocWithText.run(winner.anchor,winner.kind,sourcesJson,winner.message_id,winner.session_id,
        winner.lark_app_id,winner.sender_type,winner.sender_id,winner.sender_name,winner.time_ms,winner.text,oldDoc.id);
      insertFts.run(oldDoc.id,winner.text);
      insertShort.run(oldDoc.id,shortTokens(winner.text));
      continue;
    }
    for (const doc of oldDocs) deleteDocument(doc);
    // The surrounding IMMEDIATE transaction serializes rowid allocation.
    const id = z.object({ id: z.number().int() }).parse(nextDocId.get()).id;
    insertShort.run(id,shortTokens(winner.text));
    insertDoc.run(id,winner.anchor,key,winner.kind,sourcesJson,winner.message_id,winner.session_id,
      winner.lark_app_id,winner.sender_type,winner.sender_id,winner.sender_name,winner.time_ms,winner.text);
    insertFts.run(id,winner.text);
  }
}

function loadEntryRelationLinks(db: DatabaseSyncLike, dedupKeys: readonly string[]): {
  directByKey: Map<string, Set<string>>;
  sourcePathsByKey: Map<string, Set<string>>;
  sessionsBySourcePath: Map<string, string[]>;
} {
  const directByKey = new Map<string, Set<string>>();
  const sourcePathsByKey = new Map<string, Set<string>>();
  const allSourcePaths = new Set<string>();
  const linkRowSchema = z.object({
    dedup_key: z.string(),
    kind: z.string(),
    source_path: z.string(),
    session_id: z.string().nullable(),
  });
  for (const raw of db.prepare(`SELECT dedup_key,kind,source_path,session_id FROM entries
    WHERE dedup_key IN (SELECT value FROM json_each(?))
      AND (session_id IS NOT NULL OR kind='inbound')`).all(JSON.stringify(dedupKeys))) {
    const row = linkRowSchema.parse(raw);
    if (row.session_id) {
      let set = directByKey.get(row.dedup_key);
      if (!set) { set = new Set(); directByKey.set(row.dedup_key, set); }
      set.add(row.session_id);
    }
    if (row.kind === 'inbound') {
      let set = sourcePathsByKey.get(row.dedup_key);
      if (!set) { set = new Set(); sourcePathsByKey.set(row.dedup_key, set); }
      set.add(row.source_path);
      allSourcePaths.add(row.source_path);
    }
  }
  const sessionsBySourcePath = new Map<string, string[]>();
  if (allSourcePaths.size) {
    const relRowSchema = z.object({ source_path: z.string(), session_id: z.string() });
    for (const raw of db.prepare(`SELECT source_path,session_id FROM source_sessions
      WHERE source_path IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...allSourcePaths]))) {
      const row = relRowSchema.parse(raw);
      let list = sessionsBySourcePath.get(row.source_path);
      if (!list) { list = []; sessionsBySourcePath.set(row.source_path, list); }
      list.push(row.session_id);
    }
    for (const list of sessionsBySourcePath.values()) list.sort();
  }
  return { directByKey, sourcePathsByKey, sessionsBySourcePath };
}

/** Collect related session IDs grouped by topic anchor from normalized source_sessions and direct entry ownership. */
export function collectDocumentRelatedSessionIds(
  db: DatabaseSyncLike,
  docs: readonly Pick<TopicDocument, 'anchor' | 'dedup_key' | 'related_session_ids'>[],
): Map<string, Set<string>> {
  const byAnchor = new Map<string, Set<string>>();
  if (!docs.length) return byAnchor;
  const dedupKeys = [...new Set(docs.map(doc => doc.dedup_key))];
  const { directByKey, sourcePathsByKey, sessionsBySourcePath } = loadEntryRelationLinks(db, dedupKeys);
  for (const doc of docs) {
    let target = byAnchor.get(doc.anchor);
    const ensureTarget = (): Set<string> => {
      if (!target) { target = new Set(); byAnchor.set(doc.anchor, target); }
      return target;
    };
    if (doc.related_session_ids?.length) {
      const set = ensureTarget();
      for (const id of doc.related_session_ids) set.add(id);
    }
    const direct = directByKey.get(doc.dedup_key);
    if (direct?.size) {
      const set = ensureTarget();
      for (const id of direct) set.add(id);
    }
    const sourcePaths = sourcePathsByKey.get(doc.dedup_key);
    if (sourcePaths?.size) {
      for (const sourcePath of sourcePaths) {
        const ids = sessionsBySourcePath.get(sourcePath);
        if (!ids?.length) continue;
        const set = ensureTarget();
        for (const id of ids) set.add(id);
      }
    }
  }
  return byAnchor;
}

/** Hydrate TopicDocument.related_session_ids from normalized source_sessions and direct entry session ownership. */
export function hydrateDocumentRelations(db: DatabaseSyncLike, docs: readonly TopicDocument[]): TopicDocument[] {
  if (!docs.length) return [];
  const dedupKeys = [...new Set(docs.map(doc => doc.dedup_key))];
  const { directByKey, sourcePathsByKey, sessionsBySourcePath } = loadEntryRelationLinks(db, dedupKeys);
  return docs.map(doc => {
    const direct = directByKey.get(doc.dedup_key);
    const sourcePaths = sourcePathsByKey.get(doc.dedup_key);
    if (!doc.related_session_ids?.length && !direct?.size && sourcePaths?.size === 1) {
      const onlyPath = sourcePaths.values().next().value as string;
      const shared = sessionsBySourcePath.get(onlyPath);
      return { ...doc, related_session_ids: shared?.length ? shared.slice() : null };
    }
    const ids = new Set<string>(doc.related_session_ids ?? []);
    if (direct) for (const id of direct) ids.add(id);
    if (sourcePaths) {
      for (const sourcePath of sourcePaths) {
        for (const id of sessionsBySourcePath.get(sourcePath) ?? []) ids.add(id);
      }
    }
    return { ...doc, related_session_ids: ids.size ? [...ids].sort() : null };
  });
}

export interface SyncResult {
  processedSources: number; skipped: number; malformedLines: number; stopped: boolean;
  optionalSources: Record<string, SourceStatus>;
}

function applyGroupChanges(db: DatabaseSyncLike, source: SourceFile, changes: readonly GroupChange[], touched: Set<string>): void {
  const upsertPending = prepareCached(db, `INSERT INTO gc_pending(source_path,seq,reason,anchor) VALUES(?,?,?,?)
    ON CONFLICT(source_path,seq) DO UPDATE SET reason=excluded.reason,anchor=excluded.anchor
    WHERE gc_pending.reason<>excluded.reason OR gc_pending.anchor IS NOT excluded.anchor`);
  const deletePending = prepareCached(db, 'DELETE FROM gc_pending WHERE source_path=? AND seq=?');
  const insertRecalled = prepareCached(db, 'INSERT OR IGNORE INTO recalled(source_path,message_id) VALUES(?,?)');
  for (const change of changes) {
    const value = change.value;
    const key = JSON.stringify([value.chatId,value.messageId]);
    if (change.kind === 'pending') {
      removeEntry(db,source.relativePath,key,touched);
      upsertPending.run(source.relativePath,value.seq,change.reason,value.anchor);
    } else {
      deletePending.run(source.relativePath,value.seq);
      if (change.kind === 'recall') {
        insertRecalled.run(source.relativePath,value.messageId);
        touched.add(value.messageId);
        removeEntry(db,source.relativePath,key,touched);
      } else putEntry(db,groupEntry(source,value),touched);
    }
  }
}

function syncTitles(db: DatabaseSyncLike, source: SourceFile, sessions: readonly Session[], touched: Set<string>): void {
  const previous = new Map(prepareCached(db, "SELECT * FROM entries WHERE source_path=? AND kind='title'").all(source.relativePath)
    .map(raw => { const entry = entrySchema.parse(raw); return [entry.source_key,entry] as const; }));
  for (const session of sessions) {
    if (!session.title?.trim()) continue;
    const entry = titleEntry(source,session);
    const old = previous.get(entry.source_key);
    if (!old || old.anchor !== entry.anchor || old.text !== entry.text || old.time_ms !== entry.time_ms) putEntry(db,entry,touched);
    previous.delete(entry.source_key);
  }
  for (const key of previous.keys()) removeEntry(db,source.relativePath,key,touched);
}

function syncSessionTags(db: DatabaseSyncLike, source: SourceFile, sessions: readonly Session[]): void {
  const previous = new Map(prepareCached(db, "SELECT session_id,anchor,tag_path,seq FROM session_tags WHERE source_path=? AND tag_path=tag_prefix")
    .all(source.relativePath).map(raw => {
      const row = z.object({ session_id: z.string(), anchor: z.string(), tag_path: z.string(), seq: z.number() }).parse(raw);
      return [row.session_id, row] as const;
    }));
  const deleteSessionTag = prepareCached(db, 'DELETE FROM session_tags WHERE source_path=? AND session_id=?');
  const deleteTopicTag = prepareCached(db, 'DELETE FROM topic_tags WHERE source_path=? AND session_id=?');
  const remove = (sessionId: string): void => {
    deleteSessionTag.run(source.relativePath, sessionId);
    deleteTopicTag.run(source.relativePath, sessionId);
  };
  const insert = prepareCached(db, `INSERT INTO session_tags(source_path,session_id,anchor,tag_path,tag_prefix,seq) VALUES(?,?,?,?,?,?)
    ON CONFLICT(source_path,session_id,tag_prefix) DO UPDATE SET anchor=excluded.anchor,tag_path=excluded.tag_path,seq=excluded.seq`);
  const project = prepareCached(db, `INSERT INTO topic_tags(source_path,session_id,anchor,tag_path,tag_prefix,seq) VALUES(?,?,?,?,?,?)
    ON CONFLICT(source_path,session_id,tag_prefix) DO UPDATE SET anchor=excluded.anchor,tag_path=excluded.tag_path,seq=excluded.seq`);
  for (const session of sessions) {
    const tagPath = normalizeTopicTagPath(session.sessionTag?.selection?.path);
    if (!tagPath) continue;
    const anchor = sessionQueueAnchor(session);
    const seq = session.sessionTag?.seq ?? 0;
    const old = previous.get(session.sessionId);
    if (!old || old.anchor !== anchor || old.tag_path !== tagPath || old.seq !== seq) {
      remove(session.sessionId);
      for (const prefix of topicTagPrefixes(tagPath)) {
        insert.run(source.relativePath, session.sessionId, anchor, tagPath, prefix, seq);
        project.run(source.relativePath, session.sessionId, anchor, tagPath, prefix, seq);
      }
    }
    previous.delete(session.sessionId);
  }
  for (const sessionId of previous.keys()) remove(sessionId);
}

function reanchorEntries(db: DatabaseSyncLike, sessions: ReadonlyMap<string,Session | undefined>): void {
  const touched = new Set<string>();
  const changes = new Map<string,string>();
  for (const raw of prepareCached(db, "SELECT DISTINCT session_id,anchor FROM entries WHERE kind IN ('reply','final') AND session_id IS NOT NULL AND anchor_explicit=0").all()) {
    const { session_id: id,anchor: previous } = z.object({ session_id: z.string(),anchor: z.string() }).parse(raw);
    const session = sessions.get(id);
    if (!session) continue;
    const anchor = sessionQueueAnchor(session);
    if (anchor !== previous) changes.set(id,anchor);
  }
  if (!changes.size) return;
  const updateAnchor = prepareCached(db, `UPDATE entries SET anchor=? WHERE session_id=? AND kind IN ('reply','final')
    AND session_id IS NOT NULL AND anchor_explicit=0 AND anchor<>? RETURNING dedup_key`);
  for (const [id,anchor] of changes) {
    for (const row of updateAnchor.all(anchor,id,anchor)) touched.add(z.object({ dedup_key: z.string() }).parse(row).dedup_key);
  }
  mergeDocuments(db,touched);
}
function syncSourceSessionsForPath(
  db: DatabaseSyncLike,
  sourcePath: string,
  sessions: readonly Session[],
  allowDelete: boolean,
): void {
  const desired = new Set(sessions.map(session => session.sessionId));
  const existing = new Set(
    prepareCached(db, 'SELECT session_id FROM source_sessions WHERE source_path=?')
      .all(sourcePath)
      .map(raw => z.object({ session_id: z.string() }).parse(raw).session_id),
  );
  const insert = prepareCached(db, 'INSERT OR IGNORE INTO source_sessions(source_path,session_id) VALUES(?,?)');
  for (const id of desired) {
    if (!existing.has(id)) insert.run(sourcePath, id);
  }
  if (allowDelete) {
    const remove = prepareCached(db, 'DELETE FROM source_sessions WHERE source_path=? AND session_id=?');
    for (const id of existing) {
      if (!desired.has(id)) remove.run(sourcePath, id);
    }
  }
}
function refreshInboundRelations(db: DatabaseSyncLike, lookupAnchor: AnchorLookup, unreadableAppIds: readonly string[]): void {
  // source_sessions may span apps. Freeze the whole refresh whenever any
  // store is unreadable so a healthy app cannot erase an unreadable app's IDs.
  if (unreadableAppIds.length) return;
  const queuePaths = prepareCached(db, "SELECT path FROM sources WHERE kind='queue'").all()
    .map(raw => z.object({ path: z.string() }).parse(raw).path);
  const queuePathSet = new Set(queuePaths);

  const existingSessionsByPath = new Map<string, Set<string>>();
  const sourceSessionRowSchema = z.object({ source_path: z.string(), session_id: z.string() });
  for (const raw of prepareCached(db, 'SELECT source_path,session_id FROM source_sessions').all()) {
    const row = sourceSessionRowSchema.parse(raw);
    let set = existingSessionsByPath.get(row.source_path);
    if (!set) { set = new Set(); existingSessionsByPath.set(row.source_path, set); }
    set.add(row.session_id);
  }
  const deleteSourcePath = prepareCached(db, 'DELETE FROM source_sessions WHERE source_path=?');
  for (const sourcePath of existingSessionsByPath.keys()) {
    if (!queuePathSet.has(sourcePath)) deleteSourcePath.run(sourcePath);
  }

  const inboundAppsByPath = new Map<string, Set<string | null>>();
  const inboundAppRowSchema = z.object({ source_path: z.string(), lark_app_id: z.string().nullable() });
  for (const raw of prepareCached(db,
    "SELECT DISTINCT source_path,lark_app_id FROM entries INDEXED BY ix_entries_inbound_app WHERE kind='inbound'").all()) {
    const row = inboundAppRowSchema.parse(raw);
    let set = inboundAppsByPath.get(row.source_path);
    if (!set) { set = new Set(); inboundAppsByPath.set(row.source_path, set); }
    set.add(row.lark_app_id);
  }

  const touched = new Set<string>();
  const insertSession = prepareCached(db, 'INSERT OR IGNORE INTO source_sessions(source_path,session_id) VALUES(?,?)');
  const deleteSession = prepareCached(db, 'DELETE FROM source_sessions WHERE source_path=? AND session_id=?');
  const updateApp = prepareCached(db, "UPDATE entries SET lark_app_id=? WHERE kind='inbound' AND source_path=? AND lark_app_id IS NOT ? RETURNING dedup_key");
  const dedupKeySchema = z.object({ dedup_key: z.string() });
  for (const sourcePath of queuePaths) {
    if (!sourcePath.startsWith('queues/') || !sourcePath.endsWith('.jsonl')) continue;
    const anchor = sourcePath.slice('queues/'.length,-'.jsonl'.length);
    const sessions = lookupAnchor(anchor);
    const existing = existingSessionsByPath.get(sourcePath);
    const desired = new Set(sessions.map(session => session.sessionId));
    for (const id of desired) {
      if (!existing?.has(id)) insertSession.run(sourcePath, id);
    }
    if (existing) {
      for (const id of existing) {
        if (!desired.has(id)) deleteSession.run(sourcePath, id);
      }
    }
    const appId = sessions[0]?.larkAppId ?? null;
    const existingApps = inboundAppsByPath.get(sourcePath);
    if (!existingApps || (existingApps.size === 1 && existingApps.has(appId))) continue;
    for (const raw of updateApp.all(appId, sourcePath, appId)) {
      touched.add(dedupKeySchema.parse(raw).dedup_key);
    }
  }
  mergeDocuments(db,touched);
}

function requireReadable(status: SourceStatus): void {
  if (status !== 'ready' && status !== 'empty') throw new Error(`topic_source_${status}`);
}

/** Each call owns its connection; all progress survives only in the specified tables. */
export async function syncTopicIndex(dataDir: string, options: {
  paths?: readonly string[]; rebuild?: boolean; shouldStop?: () => boolean;
} = {}): Promise<SyncResult> {
  const db = openTopicIndex(dataDir);
  const result: SyncResult = { processedSources: 0, skipped: 0, malformedLines: 0, stopped: false, optionalSources: {} };
  const full = options.paths === undefined;
  const selected = options.paths ? new Set(options.paths) : undefined;
  const stop = (): boolean => { result.stopped = options.shouldStop?.() ?? false; return result.stopped; };
  try {
    if (stop()) return result;
    indexTransaction(db, () => {
      if (options.rebuild) {
        db.exec("INSERT INTO docs_fts(docs_fts) VALUES('delete-all')");
        db.exec("INSERT INTO docs_short(docs_short) VALUES('delete-all')");
        for (const table of ['entries','source_sessions','docs','recalled','gc_pending','gc_chat_state','sources','session_tags','topic_tags']) db.exec(`DELETE FROM ${table}`);
      }
      db.prepare('UPDATE sync_meta SET last_sync_started_at=? WHERE singleton=1').run(Date.now());
    });
    // This view lives only for this invocation. Watch-driven reply/final scans
    // point-read each distinct session once; group scans need the anchor set.
    const includesSessionStores = full || [...(selected ?? [])].some(path => path.startsWith('session-stores/'));
    const sessionListing = includesSessionStores ? enumerateSources(dataDir,'session_store') : undefined;
    // Stamp before reading: a daemon write during the snapshot must remain
    // visible as a revision change on the next synchronization.
    const sessionRevisions = new Map<string,SourceRevision | null>();
    const skippedSessionPaths = new Set<string>();
    const countedBadApps = new Set(sessionListing?.unreadableKeys);
    for (const source of sessionListing?.files ?? []) {
      try { sessionRevisions.set(source.relativePath,sourceRevision(source.path)); }
      catch { skippedSessionPaths.add(source.relativePath); countedBadApps.add(source.key); result.skipped++; }
    }
    let snapshot: ReturnType<typeof readTopicSessions> | undefined;
    const sessionsById = new Map<string,Session | undefined>();
    const sessionsByApp = new Map<string,Session[]>();
    const sessionsByAnchor = new Map<string,Session[]>();
    const anchors = new Set<string>();
    const loadSnapshot = (): ReturnType<typeof readTopicSessions> => {
      if (snapshot) return snapshot;
      snapshot = readTopicSessions(dataDir);
      for (const appId of snapshot.unreadableAppIds) if (!countedBadApps.has(appId)) { countedBadApps.add(appId); result.skipped++; }
      for (const session of snapshot.sessions) {
        if (countedBadApps.has(session.larkAppId ?? '')) continue;
        sessionsById.set(session.sessionId,session); anchors.add(sessionQueueAnchor(session));
        const anchor = sessionQueueAnchor(session);
        const anchorSessions = sessionsByAnchor.get(anchor);
        if (anchorSessions) anchorSessions.push(session); else sessionsByAnchor.set(anchor,[session]);
        const appId = session.larkAppId ?? '';
        const appSessions = sessionsByApp.get(appId);
        if (appSessions) appSessions.push(session); else sessionsByApp.set(appId,[session]);
      }
      return snapshot;
    };
    const getAnchors = (): ReadonlySet<string> => { loadSnapshot(); return anchors; };
    const lookupSession = (id: string): Session | undefined => {
      if (full) loadSnapshot();
      if (!snapshot && !sessionsById.has(id)) sessionsById.set(id,readTopicSession(dataDir,id));
      return sessionsById.get(id);
    };
    const lookupAnchor = (anchor: string): readonly Session[] => {
      loadSnapshot();
      return sessionsByAnchor.get(anchor) ?? [];
    };
    const kinds: SourceKind[] = includesSessionStores ? ['session_store','queue','turn_sends','group_context','output_journal']
      : ['queue','turn_sends','group_context','output_journal'];
    let sessionsChanged = false;
    for (const kind of kinds) {
      if (stop()) break;
      const listed = kind === 'session_store' && sessionListing ? sessionListing : enumerateSources(dataDir,kind);
      result.skipped += listed.skipped;
      const files = listed.files.filter(source => !selected || selected.has(source.relativePath));
      const present = new Set(listed.files.map(source => source.relativePath));
      // An unsafe replacement is treated like deletion; never follow it to keep entries alive.
      for (const raw of db.prepare('SELECT * FROM sources WHERE kind=? ORDER BY path').all(kind)) {
        const old = sourceSchema.parse(raw);
        if ((!selected || selected.has(old.path)) && !present.has(old.path)) {
          if (kind === 'session_store' && listed.unreadableKeys.includes(old.path.split('/')[1])) continue;
          indexTransaction(db, () => { const touched = new Set<string>(); removeSource(db,old.path,touched); mergeDocuments(db,touched); });
          if (kind === 'session_store') sessionsChanged = true;
        }
      }
      for (const source of files) {
        if (stop()) break;
        let pageAfter: OutputPagePosition | undefined;
        let savedCursorUpdatedAt: number | null | undefined;
        let firstPage = true;
        let hasMore = true;
        let changed = false;
        let groupRevision: SourceRevision | undefined;
        while (hasMore && !stop()) {
          const pageResult = indexTransaction(db, () => {
            if (kind === 'session_store' && skippedSessionPaths.has(source.relativePath)) return { more: false,changed: false };
            const touched = new Set<string>();
            let revision: SourceRevision | null;
            try { revision = kind === 'session_store' ? sessionRevisions.get(source.relativePath) ?? null : sourceRevision(source.path); }
            catch (error) {
              if (kind !== 'group_context' && kind !== 'output_journal') throw error;
              result.optionalSources[source.relativePath] = 'unreadable';
              removeSource(db,source.relativePath,touched); mergeDocuments(db,touched);
              return { more: false, changed: true };
            }
            if (!revision) { removeSource(db,source.relativePath,touched); mergeDocuments(db,touched); return { more: false, changed: true }; }
            let old = storedSource(db,source.relativePath);
            const reset = (kind !== 'session_store' && replaced(old,revision))
              || ((kind === 'queue' || kind === 'turn_sends') && old?.size !== null && old?.size !== undefined && revision.size < old.size);
            if (reset) { removeSource(db,source.relativePath,touched); old = undefined; pageAfter = undefined; }
            const pending = kind === 'group_context' && !!db.prepare(`SELECT 1 FROM gc_pending WHERE source_path=?
              AND (reason='unverified_card' OR (? AND reason='no_session')) LIMIT 1`).get(source.relativePath,sessionsChanged ? 1 : 0);
            const unchangedRevision = !reset && firstPage && sameRevision(old,revision) && !pending;
            if (unchangedRevision && kind !== 'queue' && kind !== 'turn_sends') return { more: false, changed: false };
            if (kind === 'session_store') {
              if (loadSnapshot().unreadableAppIds.includes(source.key)) return { more: false,changed: false };
              syncTitles(db,source,sessionsByApp.get(source.key) ?? [],touched);
              syncSessionTags(db,source,sessionsByApp.get(source.key) ?? []);
              // A stopped/failed call must retry reanchoring and no_session
              // backfill even if the daemon has not changed metadata again.
              saveSource(db,source,revision,{ complete: false });
            } else if (kind === 'queue' || kind === 'turn_sends') {
              const previous = old && old.dev !== null && old.ino !== null && old.size !== null && old.mtime_ms !== null
                ? { revision: { dev: old.dev, ino: old.ino, size: old.size, mtimeMs: old.mtime_ms }, offset: old.offset,
                  fingerprint: old.cursor_fingerprint } : undefined;
              // A partially processed page has a NULL mtime; the other revision fields still own its offset.
              const cursor = previous ?? (old && old.dev !== null && old.ino !== null && old.size !== null
                ? { revision: { dev: old.dev, ino: old.ino, size: old.size, mtimeMs: 0 }, offset: old.offset,
                  fingerprint: old.cursor_fingerprint } : undefined);
              const page = readJsonlPage(source,cursor);
              requireReadable(page.status);
              if (unchangedRevision && !page.reset) return { more: false, changed: false };
              if (!page.cursor) throw new Error('topic_jsonl_cursor_missing');
              // The reader can detect an in-place rewrite only after opening the
              // file. Drop every old offset before replaying from byte zero.
              if (page.reset && old) { removeSource(db,source.relativePath,touched); old = undefined; }
              result.malformedLines += page.malformedLines;
              if (kind === 'queue' && (firstPage || page.reset)) {
                const related = lookupAnchor(source.key);
                syncSourceSessionsForPath(db, source.relativePath, related, !(snapshot?.unreadableAppIds.length));
              }
              for (const row of page.rows) {
                const entry = row.row.kind === 'inbound' ? inboundEntry(source,row.offset,row.row.value,lookupAnchor)
                  : replyEntry(source,row.offset,row.row.value,lookupSession);
                if (entry) putEntry(db,entry,touched);
              }
              saveSource(db,source,{ ...page.cursor.revision, wal: null },{ offset: page.cursor.offset,
                fingerprint: page.cursor.fingerprint, complete: !page.hasMore });
              mergeDocuments(db,touched);
              return { more: page.hasMore, changed: true };
            } else if (kind === 'output_journal') {
              if (pageAfter && (old?.cursor_updated_at ?? null) !== savedCursorUpdatedAt) pageAfter = undefined;
              const page = readOutputJournalPage(source.path,old?.cursor_updated_at === null || old?.cursor_updated_at === undefined
                ? undefined : { updatedAt: old.cursor_updated_at },pageAfter);
              result.optionalSources[source.relativePath] = page.status;
              if (page.status !== 'ready' && page.status !== 'empty') {
                removeSource(db,source.relativePath,touched); mergeDocuments(db,touched); return { more: false, changed: true };
              }
              if (page.status === 'empty') removeSource(db,source.relativePath,touched);
              result.malformedLines += page.malformedLines;
              for (const change of page.changes) {
                if (change.kind === 'remove') removeEntry(db,source.relativePath,change.id,touched);
                else {
                  const entry = finalEntry(source,change.value,lookupSession);
                  if (entry) putEntry(db,entry,touched); else removeEntry(db,source.relativePath,change.value.id,touched);
                }
              }
              pageAfter = page.nextPage;
              saveSource(db,source,revision,{ updatedAt: page.cursor?.updatedAt, complete: !page.hasMore });
              savedCursorUpdatedAt = page.cursor?.updatedAt ?? null;
              mergeDocuments(db,touched);
              return { more: page.hasMore, changed: true };
            } else {
              groupRevision = revision;
              const page = readGroupContextPage(source.path,getAnchors,{ afterSeq: old?.cursor_seq ?? 0 });
              result.optionalSources[source.relativePath] = page.status;
              if (page.status !== 'ready' && page.status !== 'empty') {
                groupRevision = undefined;
                removeSource(db,source.relativePath,touched); mergeDocuments(db,touched); return { more: false, changed: true };
              }
              if (page.status === 'empty') removeSource(db,source.relativePath,touched);
              result.malformedLines += page.malformedLines;
              applyGroupChanges(db,source,page.changes,touched);
              // Leave the revision incomplete until pending checks and retention reconciliation finish.
              saveSource(db,source,revision,{ seq: page.cursorSeq, complete: false });
              mergeDocuments(db,touched);
              return { more: page.hasMore, changed: true };
            }
            mergeDocuments(db,touched);
            return { more: false, changed: true };
          });
          hasMore = pageResult.more; changed ||= pageResult.changed; firstPage = false;
          await setImmediate();
        }
        if (changed) { result.processedSources++; if (kind === 'session_store') sessionsChanged = true; }
        if (kind === 'group_context' && changed && groupRevision && !stop()) {
          await finishGroupSync(db,source,groupRevision,getAnchors,sessionsChanged,stop,result);
        }
      }
      if (kind === 'session_store' && sessionsChanged && !stop()) {
        loadSnapshot();
        indexTransaction(db, () => {
          reanchorEntries(db,sessionsById);
          refreshInboundRelations(db,lookupAnchor,snapshot?.unreadableAppIds ?? []);
        });
      }
    }
    if (!stop()) indexTransaction(db, () => {
      for (const [path,revision] of sessionRevisions) {
        if (!revision || !snapshot || snapshot.unreadableAppIds.includes(path.split('/')[1])) continue;
        db.prepare(`UPDATE sources SET mtime_ms=? WHERE path=? AND kind='session_store' AND mtime_ms IS NULL
          AND dev=? AND ino=? AND size=? AND wal_size IS ? AND wal_mtime_ms IS ?`)
          .run(revision.mtimeMs,path,revision.dev,revision.ino,revision.size,revision.wal?.size ?? null,revision.wal?.mtimeMs ?? null);
      }
      db.prepare(`UPDATE sync_meta SET last_sync_finished_at=?,last_full_check_at=CASE WHEN ? THEN ? ELSE last_full_check_at END WHERE singleton=1`)
        .run(Date.now(),full ? 1 : 0,Date.now());
      if (full) db.prepare('UPDATE sync_meta SET last_skipped=?,last_malformed_lines=? WHERE singleton=1').run(result.skipped,result.malformedLines);
    });
    return result;
  } finally { db.close(); }
}

async function finishGroupSync(db: DatabaseSyncLike, source: SourceFile, revision: SourceRevision, anchors: () => ReadonlySet<string>, sessionsChanged: boolean, stop: () => boolean, result: SyncResult): Promise<void> {
  let unavailable = false;
  const discardUnavailable = (status: SourceStatus): void => {
    unavailable = true; result.optionalSources[source.relativePath] = status;
    const touched = new Set<string>(); removeSource(db,source.relativePath,touched); mergeDocuments(db,touched);
  };
  let afterPending = -1;
  while (!stop()) {
    const count = indexTransaction(db, () => {
      const rows = prepareCached(db, `SELECT seq FROM gc_pending WHERE source_path=? AND seq>?
        AND (reason='unverified_card' OR (? AND reason='no_session')) ORDER BY seq LIMIT 2000`).all(source.relativePath,afterPending,sessionsChanged ? 1 : 0)
        .map(raw => z.object({ seq: z.number() }).parse(raw).seq);
      if (!rows.length) return 0;
      const page = readGroupContextPage(source.path,anchors,{ pendingSeqs: rows });
      if (page.status !== 'ready' && page.status !== 'empty') { discardUnavailable(page.status); return 0; }
      const touched = new Set<string>();
      const returned = new Set(page.changes.map(change => change.value.seq));
      const deletePending = prepareCached(db, 'DELETE FROM gc_pending WHERE source_path=? AND seq=?');
      for (const seq of rows) if (!returned.has(seq)) deletePending.run(source.relativePath,seq);
      applyGroupChanges(db,source,page.changes,touched); mergeDocuments(db,touched);
      result.malformedLines += page.malformedLines;
      afterPending = rows[rows.length-1];
      return rows.length;
    });
    if (!count) break;
    await setImmediate();
  }
  if (stop() || unavailable) return;
  const heads = readGroupContextPage(source.path,anchors,{ pendingSeqs: [] });
  if (heads.status !== 'ready' && heads.status !== 'empty') {
    indexTransaction(db, () => discardUnavailable(heads.status)); return;
  }
  for (const chat of heads.chats) {
    const old = prepareCached(db, 'SELECT pruned_count FROM gc_chat_state WHERE source_path=? AND chat_id=?').get(source.relativePath,chat.chatId);
    if (old && z.object({ pruned_count: z.number() }).parse(old).pruned_count === chat.prunedCount) continue;
    let afterId = 0;
    while (!stop()) {
      const count = indexTransaction(db, () => {
        const rows = prepareCached(db, `SELECT id,source_key,message_id FROM entries WHERE source_path=? AND kind='group'
          AND json_extract(source_key,'$[0]')=? AND id>? ORDER BY id LIMIT 2000`).all(source.relativePath,chat.chatId,afterId)
          .map(raw => z.object({ id: z.number(), source_key: z.string(), message_id: z.string() }).parse(raw));
        if (!rows.length) return 0;
        const live = readGroupContextExistingIds(source.path,chat.chatId,rows.map(row => row.message_id));
        if (live.status !== 'ready' && live.status !== 'empty') { discardUnavailable(live.status); return 0; }
        const touched = new Set<string>();
        for (const row of rows) if (!live.messageIds.has(row.message_id)) removeEntry(db,source.relativePath,row.source_key,touched);
        mergeDocuments(db,touched); afterId = rows[rows.length-1].id;
        return rows.length;
      });
      if (!count) break;
      await setImmediate();
    }
    if (stop() || unavailable) return;
    indexTransaction(db, () => prepareCached(db, `INSERT INTO gc_chat_state(source_path,chat_id,pruned_count) VALUES(?,?,?)
      ON CONFLICT(source_path,chat_id) DO UPDATE SET pruned_count=excluded.pruned_count`).run(source.relativePath,chat.chatId,chat.prunedCount));
  }
  indexTransaction(db, () => {
    const current = storedSource(db,source.relativePath);
    // Use the revision captured before reading. Concurrent source changes remain detectable.
    if (current && !replaced(current,revision)) saveSource(db,source,revision,{ seq: current.cursor_seq ?? 0, complete: true });
  });
}
