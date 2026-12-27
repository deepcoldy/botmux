import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { openTopicIndex, syncTopicIndex, topicIndexPath } from '../src/services/topic-search/index-store.js';
import { searchTopics, showTopic } from '../src/services/topic-search/query.js';
import { createSession, init, updateSession, updateSessionTag } from '../src/services/session-store.js';
import { _resetGroupContextStoreForTest, upsertGroupContextMessage } from '../src/services/group-context-store.js';
import * as sqliteCompat from '../src/services/sqlite-compat.js';
import type { DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import type { SessionTagState } from '../src/services/session-tag-config.js';

const LEGACY_V5_SCHEMA = `
CREATE TABLE sync_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),last_sync_started_at INTEGER,last_sync_finished_at INTEGER,last_full_check_at INTEGER,last_skipped INTEGER,last_malformed_lines INTEGER) STRICT;
INSERT INTO sync_meta(singleton) VALUES(1);
CREATE TABLE sources(path TEXT PRIMARY KEY,kind TEXT NOT NULL,dev INTEGER,ino INTEGER,size INTEGER,mtime_ms REAL,
 wal_size INTEGER,wal_mtime_ms REAL,offset INTEGER NOT NULL DEFAULT 0,cursor_seq INTEGER,cursor_updated_at INTEGER,cursor_fingerprint TEXT) STRICT;
CREATE TABLE gc_chat_state(source_path TEXT NOT NULL,chat_id TEXT NOT NULL,pruned_count INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(source_path,chat_id)) STRICT;
CREATE TABLE gc_pending(source_path TEXT NOT NULL,seq INTEGER NOT NULL,reason TEXT NOT NULL,anchor TEXT,PRIMARY KEY(source_path,seq)) STRICT;
CREATE TABLE entries(id INTEGER PRIMARY KEY,source_path TEXT NOT NULL,source_key TEXT NOT NULL,kind TEXT NOT NULL,anchor TEXT NOT NULL,dedup_key TEXT NOT NULL,
 message_id TEXT,session_id TEXT,lark_app_id TEXT,sender_type TEXT,sender_id TEXT,sender_name TEXT,time_ms INTEGER,text TEXT NOT NULL,anchor_explicit INTEGER NOT NULL DEFAULT 0,related_session_ids TEXT,UNIQUE(source_path,source_key)) STRICT;
CREATE INDEX ix_entries_merge ON entries(anchor,dedup_key);
CREATE TABLE docs(id INTEGER PRIMARY KEY,anchor TEXT NOT NULL,dedup_key TEXT NOT NULL,kind TEXT NOT NULL,sources TEXT NOT NULL,
 message_id TEXT,session_id TEXT,lark_app_id TEXT,sender_type TEXT,sender_id TEXT,sender_name TEXT,time_ms INTEGER,text TEXT NOT NULL,related_session_ids TEXT,UNIQUE(anchor,dedup_key)) STRICT;
CREATE TABLE recalled(source_path TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(source_path,message_id)) STRICT;
CREATE TABLE session_tags(source_path TEXT NOT NULL,session_id TEXT NOT NULL,anchor TEXT NOT NULL,tag_path TEXT NOT NULL,tag_prefix TEXT NOT NULL,
 seq INTEGER NOT NULL,PRIMARY KEY(source_path,session_id,tag_prefix)) STRICT;
CREATE INDEX ix_session_tags_prefix ON session_tags(tag_prefix,anchor,session_id);
CREATE INDEX ix_session_tags_anchor ON session_tags(anchor,session_id);
CREATE TABLE topic_tags(source_path TEXT NOT NULL,session_id TEXT NOT NULL,anchor TEXT NOT NULL,tag_path TEXT NOT NULL,tag_prefix TEXT NOT NULL,
 seq INTEGER NOT NULL,PRIMARY KEY(source_path,session_id,tag_prefix)) STRICT;
CREATE INDEX ix_topic_tags_prefix ON topic_tags(tag_prefix,anchor,session_id);
CREATE INDEX ix_topic_tags_anchor ON topic_tags(anchor,session_id);
CREATE VIRTUAL TABLE docs_fts USING fts5(text,content='docs',content_rowid='id',tokenize='trigram');`;

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(homedir(), 'topic-shared-rel-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
});

afterEach(() => {
  _resetGroupContextStoreForTest();
  init('cli_detached', { owner: false });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function tagState(path: string[], seq = 1): SessionTagState {
  return {
    nonce: 'nonce',
    messageId: 'om_tag_card',
    options: { options: [], toggles: [] },
    selection: { path, toggles: {} },
    seq,
    submittedSeq: seq,
    sentAt: '2026-01-01T00:00:00.000Z',
  };
}

function writeJsonl(relative: string, rows: unknown[]): string {
  const path = join(dataDir, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, rows.map(row => JSON.stringify(row) + '\n').join(''));
  return path;
}

/** Deterministic SHA-256 digest of all SQLite FTS5 shadow tables on disk.
 *  Any FTS5 insert or delete — even deleting and re-inserting identical text
 *  at the same rowid — appends new FTS5 segments and changes this digest. */
function ftsShadowDigest(db: DatabaseSyncLike): string {
  const hash = createHash('sha256');
  for (const table of ['docs_fts_data', 'docs_fts_idx', 'docs_fts_docsize']) {
    for (const raw of db.prepare(`SELECT * FROM ${table}`).all()) {
      const row = raw as Record<string, unknown>;
      for (const key of Object.keys(row).sort()) {
        hash.update(key);
        hash.update(':');
        const value = row[key];
        hash.update(value instanceof Uint8Array ? value : String(value));
        hash.update('|');
      }
      hash.update('\n');
    }
  }
  return hash.digest('hex');
}

function readFtsSnapshot(): { digest: string } {
  const db = openTopicIndex(dataDir, { readOnly: true });
  try {
    return { digest: ftsShadowDigest(db) };
  } finally {
    db.close();
  }
}

function verifyFtsIntegrityWritable(): void {
  const db = openTopicIndex(dataDir);
  try {
    db.prepare("INSERT INTO docs_fts(docs_fts) VALUES('integrity-check')").run();
  } finally {
    db.close();
  }
}

interface SqlWriteCounts {
  ftsInserts: number;
  ftsDeletes: number;
  shortInserts: number;
  shortDeletes: number;
  docsUpdates: number;
  entriesUpdates: number;
  sourceSessionInserts: number;
  sourceSessionDeletes: number;
}

function instrumentIndexWrites(): { counts: SqlWriteCounts; restore: () => void } {
  const counts: SqlWriteCounts = {
    ftsInserts: 0,
    ftsDeletes: 0,
    shortInserts: 0,
    shortDeletes: 0,
    docsUpdates: 0,
    entriesUpdates: 0,
    sourceSessionInserts: 0,
    sourceSessionDeletes: 0,
  };
  const realOpen = sqliteCompat.openDatabaseSyncOrThrow;
  const targetPath = topicIndexPath(dataDir);
  const spy = vi.spyOn(sqliteCompat, 'openDatabaseSyncOrThrow').mockImplementation((path, opts) => {
    const db = realOpen(path, opts);
    if (path !== targetPath || opts?.readOnly) return db;
    const wrapPrepare = db.prepare.bind(db);
    const wrapExec = db.exec.bind(db);
    const trackSql = (sql: string): void => {
      if (/INSERT\s+INTO\s+docs_fts\s*\(\s*docs_fts\b/i.test(sql)) counts.ftsDeletes++;
      else if (/INSERT\s+INTO\s+docs_fts\b/i.test(sql)) counts.ftsInserts++;
      else if (/INSERT\s+INTO\s+docs_short\b/i.test(sql)) counts.shortInserts++;
      else if (/DELETE\s+FROM\s+docs_short\b/i.test(sql)) counts.shortDeletes++;
      else if (/UPDATE\s+docs\b/i.test(sql)) counts.docsUpdates++;
      else if (/UPDATE\s+entries\b/i.test(sql)) counts.entriesUpdates++;
      else if (/INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+source_sessions\b/i.test(sql)) counts.sourceSessionInserts++;
      else if (/DELETE\s+FROM\s+source_sessions\b/i.test(sql)) counts.sourceSessionDeletes++;
    };
    return {
      get isTransaction() { return db.isTransaction; },
      get inTransaction() { return db.inTransaction; },
      exec(sql: string) {
        trackSql(sql);
        return wrapExec(sql);
      },
      prepare(sql: string) {
        const stmt = wrapPrepare(sql);
        return {
          get: (...params: unknown[]) => stmt.get(...params),
          all: (...params: unknown[]) => {
            if (/^\s*UPDATE\s+entries\b/i.test(sql)) counts.entriesUpdates++;
            return stmt.all(...params);
          },
          run: (...params: unknown[]) => {
            trackSql(sql);
            return stmt.run(...params);
          },
        };
      },
      close: () => db.close(),
    };
  });
  return { counts, restore: () => spy.mockRestore() };
}

describe('topic search shared session relations and FTS skip (#4873)', () => {
  it('migrates a legacy v5 database in place while preserving search, cross-app visibility scopes, and tag filters', () => {
    const appA = 'cli_mig_a';
    const appB = 'cli_mig_b';
    init(appA);
    const sourceA = createSession('oc_source', 'om_source', 'source A', 'group', 'thread');
    const targetSession = createSession('oc_target', 'om_target', 'target topic', 'group', 'thread');
    updateSessionTag(targetSession.sessionId, () => tagState(['proj-alpha', 'sub-search']));
    init(appB);
    const sourceB = createSession('oc_source', 'om_source', 'source B', 'group', 'thread');
    const hiddenSession = createSession('oc_hidden', 'om_hidden', 'hidden topic', 'group', 'thread');
    init('cli_detached', { owner: false });

    const dir = join(dataDir, 'topic-search');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dbPath = topicIndexPath(dataDir);
    const legacy = sqliteCompat.openDatabaseSyncOrThrow(dbPath);
    let ftsDigestBeforeMigration = '';
    const relatedSorted = [sourceA.sessionId, sourceB.sessionId].sort();
    try {
      legacy.exec('BEGIN IMMEDIATE');
      legacy.exec('PRAGMA application_id=0x42545331');
      legacy.exec(LEGACY_V5_SCHEMA);
      legacy.prepare(`INSERT INTO sources(path,kind,dev,ino,size,mtime_ms,offset) VALUES(?,?,?,?,?,?,?)`)
        .run('queues/om_source.jsonl', 'queue', 1, 1, 100, 1000, 100);
      legacy.prepare(`INSERT INTO entries(source_path,source_key,kind,anchor,dedup_key,message_id,session_id,lark_app_id,sender_type,sender_id,sender_name,time_ms,text,anchor_explicit,related_session_ids)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run('queues/om_source.jsonl', '0', 'inbound', 'om_target', 'om_mig_1', 'om_mig_1', null, appA, 'user', 'ou_u', 'Alice', 1000, 'legacy cross-app migration needle', 0, JSON.stringify(relatedSorted));
      legacy.prepare(`INSERT INTO entries(source_path,source_key,kind,anchor,dedup_key,message_id,session_id,lark_app_id,sender_type,sender_id,sender_name,time_ms,text,anchor_explicit,related_session_ids)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run('queues/om_hidden.jsonl', '0', 'inbound', 'om_hidden', 'om_mig_hidden', 'om_mig_hidden', null, appB, 'user', 'ou_h', 'Bob', 2000, 'legacy cross-app migration needle', 0, JSON.stringify([hiddenSession.sessionId]));
      const inserted1 = legacy.prepare(`INSERT INTO docs(anchor,dedup_key,kind,sources,message_id,session_id,lark_app_id,sender_type,sender_id,sender_name,time_ms,text,related_session_ids)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run('om_target', 'om_mig_1', 'inbound', '["inbound"]', 'om_mig_1', null, appA, 'user', 'ou_u', 'Alice', 1000, 'legacy cross-app migration needle', JSON.stringify(relatedSorted));
      legacy.prepare('INSERT INTO docs_fts(rowid,text) VALUES(?,?)').run(inserted1.lastInsertRowid, 'legacy cross-app migration needle');
      const inserted2 = legacy.prepare(`INSERT INTO docs(anchor,dedup_key,kind,sources,message_id,session_id,lark_app_id,sender_type,sender_id,sender_name,time_ms,text,related_session_ids)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run('om_hidden', 'om_mig_hidden', 'inbound', '["inbound"]', 'om_mig_hidden', null, appB, 'user', 'ou_h', 'Bob', 2000, 'legacy cross-app migration needle', JSON.stringify([hiddenSession.sessionId]));
      legacy.prepare('INSERT INTO docs_fts(rowid,text) VALUES(?,?)').run(inserted2.lastInsertRowid, 'legacy cross-app migration needle');
      for (const prefix of ['proj-alpha', 'proj-alpha/sub-search']) {
        legacy.prepare('INSERT INTO session_tags(source_path,session_id,anchor,tag_path,tag_prefix,seq) VALUES(?,?,?,?,?,?)')
          .run(`session-stores/${appA}/sessions.db`, targetSession.sessionId, 'om_target', 'proj-alpha/sub-search', prefix, 1);
        legacy.prepare('INSERT INTO topic_tags(source_path,session_id,anchor,tag_path,tag_prefix,seq) VALUES(?,?,?,?,?,?)')
          .run(`session-stores/${appA}/sessions.db`, targetSession.sessionId, 'om_target', 'proj-alpha/sub-search', prefix, 1);
      }
      legacy.exec('PRAGMA user_version=5');
      legacy.exec('COMMIT');
      ftsDigestBeforeMigration = ftsShadowDigest(legacy);
    } finally {
      legacy.close();
    }

    // Automatic in-place migration on writable open — no syncTopicIndex required.
    const migrated = openTopicIndex(dataDir);
    try {
      expect(migrated.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 7 });
      const entryCols = migrated.prepare('PRAGMA table_info(entries)').all()
        .map(raw => z.object({ name: z.string() }).parse(raw).name);
      const docCols = migrated.prepare('PRAGMA table_info(docs)').all()
        .map(raw => z.object({ name: z.string() }).parse(raw).name);
      expect(entryCols).not.toContain('related_session_ids');
      expect(docCols).not.toContain('related_session_ids');

      const migratedRelations = migrated.prepare('SELECT session_id FROM source_sessions WHERE source_path=? ORDER BY session_id')
        .all('queues/om_source.jsonl')
        .map(raw => z.object({ session_id: z.string() }).parse(raw).session_id);
      expect(migratedRelations).toEqual(relatedSorted);
      // FTS5 shadow tables survived migration untouched without any rebuild.
      expect(ftsShadowDigest(migrated)).toBe(ftsDigestBeforeMigration);
      migrated.prepare("INSERT INTO docs_fts(docs_fts) VALUES('integrity-check')").run();
    } finally {
      migrated.close();
    }

    // Second open is idempotent.
    const reopened = openTopicIndex(dataDir);
    try {
      expect(reopened.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 7 });
    } finally {
      reopened.close();
    }

    // Cross-app visibility scopes, search results, tag filters, and showTopic all work immediately.
    const bots = [
      { larkAppId: appA, name: 'app-a', brand: 'lark' as const },
      { larkAppId: appB, name: 'app-b', brand: 'feishu' as const },
    ];
    for (const visibleSession of [sourceA, sourceB]) {
      const res = searchTopics(dataDir, { query: 'migration needle' }, bots, {
        visibleSessionIds: new Set([visibleSession.sessionId]),
      });
      expect(res.results.map(r => r.anchor)).toEqual(['om_target']);
      expect(res.results[0]?.relatedSessions?.map(s => s.sessionId).sort()).toEqual(relatedSorted);
    }
    const hiddenOnly = searchTopics(dataDir, { query: 'migration needle' }, bots, {
      visibleSessionIds: new Set([hiddenSession.sessionId]),
    });
    expect(hiddenOnly.results.map(r => r.anchor)).toEqual(['om_hidden']);

    const byPrefixTag = searchTopics(dataDir, { tag: 'proj-alpha' }, bots);
    expect(byPrefixTag.results.map(r => r.anchor)).toEqual(['om_target']);
    const byExactTag = searchTopics(dataDir, { tag: 'proj-alpha/sub-search', exactTag: true }, bots, {
      visibleSessionIds: new Set([targetSession.sessionId]),
    });
    expect(byExactTag.results.map(r => r.anchor)).toEqual(['om_target']);
    const byTagHidden = searchTopics(dataDir, { tag: 'proj-alpha' }, bots, {
      visibleSessionIds: new Set([hiddenSession.sessionId]),
    });
    expect(byTagHidden.results).toEqual([]);

    const shown = showTopic(dataDir, 'om_target', 200, bots);
    expect(shown?.documents.find(d => d.message_id === 'om_mig_1')?.related_session_ids).toEqual(relatedSorted);
  });

  it('performs zero FTS5 writes on metadata-only updates including mixed batches, while updating FTS5 when text changes', async () => {
    const app = 'cli_fts_skip';
    init(app);
    const target = createSession('oc_target', 'om_target', 'stable title', 'group', 'thread');
    const source1 = createSession('oc_source', 'om_source', 'source one', 'group', 'thread');
    init('cli_detached', { owner: false });

    writeJsonl('queues/om_source.jsonl', [
      { messageId: 'om_same_text', content: 'unchanged shared payload', rootId: 'om_target', chatId: 'oc_target', createTime: 1000, senderType: 'user' },
      { messageId: 'om_edit_text', content: 'original editable phrase', rootId: 'om_target', chatId: 'oc_target', createTime: 2000, senderType: 'user' },
    ]);
    await syncTopicIndex(dataDir);

    const dbRead = openTopicIndex(dataDir, { readOnly: true });
    let idSameBefore: number;
    let idEditBefore: number;
    try {
      idSameBefore = z.object({ id: z.number() }).parse(
        dbRead.prepare('SELECT id FROM docs WHERE message_id=?').get('om_same_text'),
      ).id;
      idEditBefore = z.object({ id: z.number() }).parse(
        dbRead.prepare('SELECT id FROM docs WHERE message_id=?').get('om_edit_text'),
      ).id;
    } finally {
      dbRead.close();
    }

    // 1. Metadata-only relation update: add a second session (empty title) to om_source -> ZERO FTS5 writes!
    const beforeRel = readFtsSnapshot();
    init(app);
    const source2 = createSession('oc_source', 'om_source', '', 'group', 'thread');
    init('cli_detached', { owner: false });

    const relSpy = instrumentIndexWrites();
    try {
      await syncTopicIndex(dataDir);
    } finally {
      relSpy.restore();
    }
    expect(relSpy.counts.ftsInserts).toBe(0);
    expect(relSpy.counts.ftsDeletes).toBe(0);
    expect(relSpy.counts.shortInserts).toBe(0);
    expect(relSpy.counts.shortDeletes).toBe(0);
    expect(relSpy.counts.docsUpdates).toBe(0);
    expect(relSpy.counts.entriesUpdates).toBe(0);
    expect(relSpy.counts.sourceSessionInserts).toBe(1);
    expect(readFtsSnapshot().digest).toBe(beforeRel.digest);

    const visibleForSource2 = searchTopics(dataDir, { query: 'unchanged shared' }, [], {
      visibleSessionIds: new Set([source2.sessionId]),
    });
    expect(visibleForSource2.results.map(r => r.anchor)).toEqual(['om_target']);
    expect(visibleForSource2.results[0]?.relatedSessions?.map(s => s.sessionId).sort())
      .toEqual([source1.sessionId, source2.sessionId].sort());

    // 2. Metadata-only title timestamp update (same title text!) -> ZERO FTS5 writes!
    const beforeTitleMeta = readFtsSnapshot();
    init(app);
    target.createdAt = new Date(5000).toISOString();
    updateSession(target);
    init('cli_detached', { owner: false });
    const titleSpy = instrumentIndexWrites();
    try {
      await syncTopicIndex(dataDir);
    } finally {
      titleSpy.restore();
    }
    expect(titleSpy.counts.ftsInserts).toBe(0);
    expect(titleSpy.counts.ftsDeletes).toBe(0);
    expect(titleSpy.counts.shortInserts).toBe(0);
    expect(titleSpy.counts.shortDeletes).toBe(0);
    expect(readFtsSnapshot().digest).toBe(beforeTitleMeta.digest);

    // 3. Mixed batch in group-context:
    //    - om_same_text: merges group source with IDENTICAL text (metadata-only -> 0 FTS writes, keeps id!)
    //    - om_edit_text: group overrides with NEW text (1 FTS delete + 1 FTS insert!)
    //    - om_brand_new: brand-new document (1 FTS insert!)
    upsertGroupContextMessage(app, {
      messageId: 'om_same_text', chatId: 'oc_target', rootId: 'om_target', threadId: 'omt_target',
      conversationScope: 'thread', senderId: 'ou_u', senderType: 'user', msgType: 'text',
      text: 'unchanged shared payload', createTime: 1000, resourceRefs: [], sourceAppId: app,
    });
    upsertGroupContextMessage(app, {
      messageId: 'om_edit_text', chatId: 'oc_target', rootId: 'om_target', threadId: 'omt_target',
      conversationScope: 'thread', senderId: 'ou_u', senderType: 'user', msgType: 'text',
      text: 'updated replacement phrase', createTime: 2000, resourceRefs: [], sourceAppId: app,
    });
    upsertGroupContextMessage(app, {
      messageId: 'om_brand_new', chatId: 'oc_target', rootId: 'om_target', threadId: 'omt_target',
      conversationScope: 'thread', senderId: 'ou_u', senderType: 'user', msgType: 'text',
      text: 'brand fresh arrival', createTime: 3000, resourceRefs: [], sourceAppId: app,
    });

    const mixedSpy = instrumentIndexWrites();
    try {
      await syncTopicIndex(dataDir);
    } finally {
      mixedSpy.restore();
    }
    // Exactly 1 FTS delete (om_edit_text) and 2 FTS inserts (om_edit_text + om_brand_new).
    // om_same_text MUST NOT trigger any FTS delete or insert despite being in the same batch!
    expect(mixedSpy.counts.ftsDeletes).toBe(1);
    expect(mixedSpy.counts.ftsInserts).toBe(2);
    expect(mixedSpy.counts.shortDeletes).toBe(1);
    expect(mixedSpy.counts.shortInserts).toBe(2);

    const dbAfter = openTopicIndex(dataDir, { readOnly: true });
    try {
      expect(dbAfter.prepare('SELECT id,kind,sources FROM docs WHERE message_id=?').get('om_same_text'))
        .toMatchObject({ id: idSameBefore, kind: 'group', sources: '["group","inbound"]' });
      expect(dbAfter.prepare('SELECT id,kind,text FROM docs WHERE message_id=?').get('om_edit_text'))
        .toMatchObject({ id: idEditBefore, kind: 'group', text: 'updated replacement phrase' });
    } finally {
      dbAfter.close();
    }
    verifyFtsIntegrityWritable();

    // Search immediately reflects text edits and brand-new doc, and old text is gone.
    expect(searchTopics(dataDir, { query: 'original editable' }).results).toEqual([]);
    expect(searchTopics(dataDir, { query: 'updated replacement' }).results.map(r => r.anchor)).toEqual(['om_target']);
    expect(searchTopics(dataDir, { query: 'brand fresh arrival' }).results.map(r => r.anchor)).toEqual(['om_target']);
    expect(searchTopics(dataDir, { query: 'unchanged shared' }).results.map(r => r.anchor)).toEqual(['om_target']);
  });

  it('scales to 10,000 inbound messages and 1,000 related sessions with compact DB size and zero-FTS O(1) incremental session add', async () => {
    const appA = 'cli_scale_a';
    const appB = 'cli_scale_b';
    const MESSAGE_COUNT = 10_000;
    const SESSIONS_PER_APP = 500; // 1,000 total related sessions across 2 apps

    // Seed real session-stores for both apps using single transactions for fast test setup.
    init(appA);
    const targetSession = createSession('oc_scale_target', 'om_scale_target', 'Scale Target Topic', 'group', 'thread');
    updateSessionTag(targetSession.sessionId, () => tagState(['proj-scale', 'sub-topic']));
    const templateA = createSession('oc_scale_source', 'om_scale_source', '', 'group', 'thread');
    init('cli_detached', { owner: false });

    init(appB);
    const templateB = createSession('oc_scale_source', 'om_scale_source', '', 'group', 'thread');
    const hiddenSession = createSession('oc_scale_hidden', 'om_scale_hidden', 'Hidden Topic', 'group', 'thread');
    init('cli_detached', { owner: false });

    const seedExtraSessions = (appId: string, template: typeof templateA, count: number): string[] => {
      const storeDb = sqliteCompat.openDatabaseSyncOrThrow(join(dataDir, 'session-stores', appId, 'sessions.db'));
      const ids: string[] = [];
      try {
        storeDb.exec('BEGIN IMMEDIATE');
        const insert = storeDb.prepare('INSERT INTO sessions(session_id,status,row) VALUES(?,?,?)');
        for (let i = 1; i < count; i++) {
          const sessionId = `${appId}_sess_${String(i).padStart(4, '0')}`;
          const row = { ...template, sessionId, title: '' };
          insert.run(sessionId, 'active', JSON.stringify(row));
          ids.push(sessionId);
        }
        storeDb.exec('COMMIT');
      } finally {
        storeDb.close();
      }
      return ids;
    };

    const extraA = seedExtraSessions(appA, templateA, SESSIONS_PER_APP);
    const extraB = seedExtraSessions(appB, templateB, SESSIONS_PER_APP);
    const sampleAppBSessionId = extraB[extraB.length - 1];
    expect(1 + extraA.length + 1 + extraB.length).toBe(1_000);

    // Seed 10,000 inbound messages in one source targeting om_scale_target.
    const queuePath = join(dataDir, 'queues', 'om_scale_source.jsonl');
    mkdirSync(join(dataDir, 'queues'), { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < MESSAGE_COUNT; i++) {
      const tagToken = i === 9_999 ? ' unique_tail_needle_10k' : '';
      lines.push(JSON.stringify({
        messageId: `om_scale_msg_${i}`,
        content: `scale benchmark message #${i} payload${tagToken}`,
        rootId: 'om_scale_target',
        chatId: 'oc_scale_target',
        senderType: 'user',
        senderId: 'ou_scale',
        createTime: 1_700_000_000_000 + i,
      }));
    }
    writeFileSync(queuePath, lines.join('\n') + '\n');

    const tInitialStart = performance.now();
    await syncTopicIndex(dataDir);
    const initialElapsedMs = Math.round(performance.now() - tInitialStart);

    // Checkpoint WAL so statSync measures full real database size on disk.
    const dbCheck = openTopicIndex(dataDir);
    let docCount = 0;
    let sourceSessionCount = 0;
    try {
      dbCheck.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      docCount = z.object({ n: z.number() }).parse(dbCheck.prepare('SELECT COUNT(*) AS n FROM docs').get()).n;
      sourceSessionCount = z.object({ n: z.number() }).parse(
        dbCheck.prepare("SELECT COUNT(*) AS n FROM source_sessions WHERE source_path='queues/om_scale_source.jsonl'").get(),
      ).n;
    } finally {
      dbCheck.close();
    }
    const dbBytesBefore = statSync(topicIndexPath(dataDir)).size;
    expect(docCount).toBe(MESSAGE_COUNT + 2); // 10,000 inbound + 2 titled sessions
    expect(sourceSessionCount).toBe(1_000);
    // Without normalization, 10,000 docs + 10,000 entries x 1,000 UUIDs would be ~700+ MiB!
    // With normalized source_sessions, DB stays tiny (< 25 MiB including trigram FTS5 index).
    expect(dbBytesBefore).toBeLessThan(25 * 1024 * 1024);

    // Now add 1 new session (#1001) to om_scale_source and measure incremental sync!
    const ftsBeforeAdd = readFtsSnapshot();
    init(appA);
    const session1001 = createSession('oc_scale_source', 'om_scale_source', '', 'group', 'thread');
    init('cli_detached', { owner: false });

    const spy = instrumentIndexWrites();
    const tIncrementalStart = performance.now();
    try {
      await syncTopicIndex(dataDir);
    } finally {
      spy.restore();
    }
    const incrementalElapsedMs = Math.round(performance.now() - tIncrementalStart);

    // Verify 0 FTS writes, 0 entries/docs updates, exactly 1 source_sessions insert!
    expect(spy.counts.ftsInserts).toBe(0);
    expect(spy.counts.ftsDeletes).toBe(0);
    expect(spy.counts.shortInserts).toBe(0);
    expect(spy.counts.shortDeletes).toBe(0);
    expect(spy.counts.docsUpdates).toBe(0);
    expect(spy.counts.entriesUpdates).toBe(0);
    expect(spy.counts.sourceSessionInserts).toBe(1);
    expect(readFtsSnapshot().digest).toBe(ftsBeforeAdd.digest);

    const dbAfter = openTopicIndex(dataDir);
    let sourceSessionCountAfter = 0;
    try {
      dbAfter.prepare("INSERT INTO docs_fts(docs_fts) VALUES('integrity-check')").run();
      dbAfter.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      sourceSessionCountAfter = z.object({ n: z.number() }).parse(
        dbAfter.prepare("SELECT COUNT(*) AS n FROM source_sessions WHERE source_path='queues/om_scale_source.jsonl'").get(),
      ).n;
    } finally {
      dbAfter.close();
    }
    const dbBytesAfter = statSync(topicIndexPath(dataDir)).size;
    expect(sourceSessionCountAfter).toBe(1_001);
    expect(dbBytesAfter).toBeLessThan(25 * 1024 * 1024);
    expect(incrementalElapsedMs).toBeLessThan(5_000);

    // Log measured benchmark numbers for verification reporting.
    console.log(
      `[topic-search 10k/1k benchmark] initialSync=${initialElapsedMs}ms incrementalAdd1Session=${incrementalElapsedMs}ms ` +
      `dbBytes=${dbBytesAfter} (${(dbBytesAfter / (1024 * 1024)).toFixed(2)} MiB) ` +
      `sourceSessions=${sourceSessionCountAfter} ftsWrites=${spy.counts.ftsInserts + spy.counts.ftsDeletes} ` +
      `entriesUpdates=${spy.counts.entriesUpdates} docsUpdates=${spy.counts.docsUpdates}`,
    );

    // Verify cross-app visibility scopes & tag filtering are 100% exact at 10k/1k scale!
    const bots = [
      { larkAppId: appA, name: 'scale-a', brand: 'lark' as const },
      { larkAppId: appB, name: 'scale-b', brand: 'feishu' as const },
    ];
    const forNewSession = searchTopics(dataDir, { query: 'unique_tail_needle_10k' }, bots, {
      visibleSessionIds: new Set([session1001.sessionId]),
    });
    expect(forNewSession.results.map(r => r.anchor)).toEqual(['om_scale_target']);
    expect(forNewSession.results[0]?.relatedSessions?.length).toBe(1_001);
    expect(forNewSession.results[0]?.relatedSessions?.some(s => s.sessionId === session1001.sessionId)).toBe(true);

    const forAppB = searchTopics(dataDir, { query: 'unique_tail_needle_10k' }, bots, {
      visibleSessionIds: new Set([sampleAppBSessionId]),
    });
    expect(forAppB.results.map(r => r.anchor)).toEqual(['om_scale_target']);

    const forHidden = searchTopics(dataDir, { query: 'unique_tail_needle_10k' }, bots, {
      visibleSessionIds: new Set([hiddenSession.sessionId]),
    });
    expect(forHidden.results).toEqual([]);

    const byTag = searchTopics(dataDir, { tag: 'proj-scale' }, bots, {
      visibleSessionIds: new Set([targetSession.sessionId]),
    });
    expect(byTag.results.map(r => r.anchor)).toEqual(['om_scale_target']);

    const byExactTag = searchTopics(dataDir, { tag: 'proj-scale/sub-topic', exactTag: true }, bots);
    expect(byExactTag.results.map(r => r.anchor)).toEqual(['om_scale_target']);

    const byTagHidden = searchTopics(dataDir, { tag: 'proj-scale' }, bots, {
      visibleSessionIds: new Set([hiddenSession.sessionId]),
    });
    expect(byTagHidden.results).toEqual([]);
  }, 60_000);
});
