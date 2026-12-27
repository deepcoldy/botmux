import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { cjkToken, hydrateDocumentRelations, isIndexedCjkTerm, openTopicIndex, syncTopicIndex, topicIndexPath } from '../src/services/topic-search/index-store.js';
import { searchTopics, showTopic } from '../src/services/topic-search/query.js';
import { docSchema } from '../src/services/topic-search/documents.js';
import { createSession, init, updateSession } from '../src/services/session-store.js';
import * as sourceReaders from '../src/services/topic-search/sources.js';
import * as groupReader from '../src/services/topic-search/group-context.js';
import * as outputReader from '../src/services/topic-search/output-journal.js';
import { _resetGroupContextStoreForTest, groupContextDbPath, markGroupContextMessageDeleted,
  pruneGroupContext, upsertGroupContextMessage } from '../src/services/group-context-store.js';
import { OutputDeliveryJournal, type OutputDeliveryRecord } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import * as sqliteCompat from '../src/services/sqlite-compat.js';
import { spawnSyncTsEvalWithRepoImports, spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

let dataDir: string;
let journal: OutputDeliveryJournal | undefined;
const app = 'cli_topic_index';
beforeEach(() => {
  dataDir = mkdtempSync(join(homedir(),'topic-index-'));
  vi.stubEnv('SESSION_DATA_DIR',dataDir);
});
afterEach(() => {
  journal?.close(); journal = undefined;
  _resetGroupContextStoreForTest(); init('cli_detached',{ owner: false });
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  rmSync(dataDir,{ recursive: true,force: true });
});
function jsonl(relative: string, rows: unknown[]) {
  const path = join(dataDir,relative); mkdirSync(join(path,'..'),{ recursive: true });
  writeFileSync(path,rows.map(row => JSON.stringify(row)+'\n').join('')); return path;
}
function inbound(messageId = 'om_message',content = 'inbound body') {
  return { messageId,content,senderType: 'user',senderId: 'ou_sender',createTime: '1000' };
}
function session(root = 'om_root') {
  init(app); const value = createSession('oc_chat',root,'topic title','group','thread');
  init('cli_detached',{ owner: false }); return value;
}
function group(text: string,messageId = 'om_message',extra: { msgType?: string; cardContentVersion?: number } = {}) {
  return upsertGroupContextMessage(app,{ messageId,chatId: 'oc_chat',rootId: 'om_root',threadId: 'omt_thread',
    conversationScope: 'thread',senderId: 'ou_sender',senderType: 'user',msgType: 'text',text,
    createTime: Date.now(),resourceRefs: [],sourceAppId: app,...extra });
}
function documents() {
  const db = openTopicIndex(dataDir,{ readOnly: true });
  try { return hydrateDocumentRelations(db, db.prepare('SELECT * FROM docs ORDER BY id').all().map(row => docSchema.parse(row))); }
  finally { db.close(); }
}

describe('topic index synchronization and merge', () => {
  it('increments byte cursors, leaves half-lines for later, and commits bounded pages', async () => {
    const path = jsonl('queues/om_root.jsonl',Array.from({ length: 2200 },(_,i) => inbound(`om_${i}`,'正文'.repeat(100))));
    await syncTopicIndex(dataDir);
    expect(documents()).toHaveLength(2200);
    appendFileSync(path,JSON.stringify(inbound('om_partial','half')));
    await syncTopicIndex(dataDir);
    expect(documents()).toHaveLength(2200);
    appendFileSync(path,'\n{broken\n');
    const result = await syncTopicIndex(dataDir);
    expect(result.malformedLines).toBe(1);
    expect(documents()).toHaveLength(2201);
    const db = openTopicIndex(dataDir,{ readOnly: true });
    try { expect(db.prepare('SELECT offset FROM sources WHERE path=?').get('queues/om_root.jsonl')).toMatchObject({ offset: statSync(path).size }); }
    finally { db.close(); }
  });

  it('rebuilds multi-line truncated or replaced JSONL files and removes deleted sources', async () => {
    const path = jsonl('queues/om_root.jsonl',[inbound('om_old_1','old one'),inbound('om_old_2','old two'),inbound('om_old_3','old three')]);
    await syncTopicIndex(dataDir);
    writeFileSync(path,JSON.stringify(inbound('om_new','new'))+'\n');
    await syncTopicIndex(dataDir);
    expect(documents().map(doc => doc.message_id)).toEqual(['om_new']);
    const replacement = jsonl('queues/replacement.jsonl',[inbound('om_replaced','different inode')]);
    renameSync(replacement,path);
    await syncTopicIndex(dataDir);
    expect(documents().map(doc => doc.message_id)).toEqual(['om_replaced']);
    rmSync(path); await syncTopicIndex(dataDir);
    expect(documents()).toEqual([]);
  });

  it('detects same-size and regrown in-place rewrites from the consumed cursor fingerprint', async () => {
    const path = jsonl('queues/om_root.jsonl',[inbound('om_old1','aaaa'),inbound('om_old2','bbbb')]);
    await syncTopicIndex(dataDir);
    const size = statSync(path).size;
    writeFileSync(path,[inbound('om_new1','cccc'),inbound('om_new2','dddd')].map(row => JSON.stringify(row)+'\n').join(''));
    expect(statSync(path).size).toBe(size);
    utimesSync(path,new Date(),new Date(Date.now()+1000));
    await syncTopicIndex(dataDir);
    expect(documents().map(doc => doc.message_id)).toEqual(['om_new1','om_new2']);
    writeFileSync(path,[inbound('om_regrown_1','regrown '.repeat(20)),inbound('om_regrown_2','content '.repeat(20))]
      .map(row => JSON.stringify(row)+'\n').join(''));
    expect(statSync(path).size).toBeGreaterThan(size);
    utimesSync(path,new Date(),new Date(Date.now()+2000));
    await syncTopicIndex(dataDir);
    expect(documents().map(doc => doc.message_id)).toEqual(['om_regrown_1','om_regrown_2']);
  });

  it('detects an earlier-line rewrite when the final line and revision metadata are unchanged', async () => {
    const path = jsonl('queues/om_root.jsonl',[inbound('om_first','OLD_FIRST'),inbound('om_last','UNCHANGED_LAST')]);
    // Pin a whole-second mtime before the first sync so the index records it. A
    // sub-microsecond mtime does not survive the seconds-based utimesSync round-trip
    // on every filesystem (CI storage truncates to microseconds), which would make
    // the metadata-identity guard below flake. Integer seconds round-trip exactly.
    const pinnedSeconds = Math.floor(Date.now()/1000);
    utimesSync(path,pinnedSeconds,pinnedSeconds);
    await syncTopicIndex(dataDir);
    const { size,mtimeMs } = statSync(path);
    writeFileSync(path,[inbound('om_first','NEW_FIRST'),inbound('om_last','UNCHANGED_LAST')].map(row => JSON.stringify(row)+'\n').join(''));
    utimesSync(path,mtimeMs/1000,mtimeMs/1000);
    expect(statSync(path)).toMatchObject({ size,mtimeMs });
    await syncTopicIndex(dataDir);
    expect(documents().map(doc => ({ message_id: doc.message_id,text: doc.text }))).toEqual([
      { message_id: 'om_first',text: 'NEW_FIRST' },{ message_id: 'om_last',text: 'UNCHANGED_LAST' },
    ]);
    expect(searchTopics(dataDir,{ query: 'OLD_FIRST' }).results).toEqual([]);
    expect(searchTopics(dataDir,{ query: 'NEW_FIRST' }).results).toHaveLength(1);
  });

  it('a rebuild landing between two output-journal pages of another sync keeps every final answer', async () => {
    const own = session();
    for (let queue = 0; queue < 3; queue++) {
      jsonl(`queues/om_race_${queue}.jsonl`,Array.from({ length: 3 },(_,row) =>
        inbound(`om_race_${queue}_${row}`,'rebuild race queue')));
    }
    journal = new OutputDeliveryJournal(dataDir,app);
    // Seed two real pages in one transaction to avoid 6,003 durable commits before sync starts.
    const db = openDatabaseSyncOrThrow(journal.filename);
    try {
      db.exec('BEGIN');
      const insert = db.prepare("INSERT INTO outputs(id,session_id,turn_id,value,state,created_at,updated_at) VALUES(?,?,?,?,'settled',?,?)");
      for (let i = 0; i < 2001; i++) {
        const snapshot = outputSnapshot(app,{ type: 'final_output',sessionId: own.sessionId,
          turnId: `turn_race_${i}`,lastUuid: `uuid_race_${i}`,content: `final answer ${i}` });
        const record: OutputDeliveryRecord = { ...snapshot,state: 'settled',
          sink: { kind: 'im',context: { target: { mode: 'thread',rootMessageId: 'om_root' } },chatId: 'oc_chat',chatType: 'group' },
          receipt: { status: 'delivered',messageId: `om_final_race_${i}` } };
        insert.run(snapshot.id,own.sessionId,snapshot.output.turnId,JSON.stringify(record),snapshot.createdAt,snapshot.createdAt);
      }
      db.exec('COMMIT');
    } finally { db.close(); }
    const readPage = outputReader.readOutputJournalPage;
    let rebuild: ReturnType<typeof syncTopicIndex> | undefined;
    let scheduled = false;
    vi.spyOn(outputReader,'readOutputJournalPage').mockImplementation((...args) => {
      const page = readPage(...args);
      if (!scheduled && page.hasMore) {
        scheduled = true;
        setImmediate(() => { rebuild = syncTopicIndex(dataDir,{ rebuild: true }); });
      }
      return page;
    });
    await syncTopicIndex(dataDir);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(rebuild).toBeDefined();
    await rebuild;
    expect(documents().filter(doc => doc.kind === 'final')).toHaveLength(2001);
  },30_000);

  it('merges duplicate messages and falls back through remaining sources when each higher source disappears', async () => {
    const own = session();
    jsonl('queues/om_root.jsonl',[inbound()]);
    jsonl(`turn-sends/${own.sessionId}.jsonl`,[{ sessionId: own.sessionId,messageId: 'om_message',sentAtMs: 2000,previewText: 'reply body' }]);
    group('group body');
    journal = new OutputDeliveryJournal(dataDir,app);
    const snapshot = outputSnapshot(app,{ type: 'final_output',sessionId: own.sessionId,turnId: 'turn_one',lastUuid: 'uuid',content: 'final complete body' });
    journal.accept(snapshot,{ kind: 'im',context: { target: { mode: 'thread',rootMessageId: 'om_root' } },chatId: 'oc_chat',chatType: 'group' });
    journal.claim(snapshot.id,'owner'); journal.complete(snapshot.id,'owner',{ status: 'delivered',messageId: 'om_message' });
    await syncTopicIndex(dataDir);
    let merged = documents().filter(doc => doc.message_id === 'om_message');
    expect(merged).toHaveLength(1); expect(merged[0]).toMatchObject({ kind: 'final',text: 'final complete body' });
    expect(merged[0].sources).toEqual(['final','group','inbound','reply']);
    const filename = journal.filename; journal.close(); journal = undefined; rmSync(filename);
    await syncTopicIndex(dataDir); expect(showTopic(dataDir,'om_message')?.documents.find(doc => doc.message_id === 'om_message')?.kind).toBe('group');
    expect(searchTopics(dataDir,{ query: 'complete' }).results).toEqual([]);
    _resetGroupContextStoreForTest(); rmSync(groupContextDbPath(app));
    await syncTopicIndex(dataDir); expect(documents().find(doc => doc.message_id === 'om_message')?.kind).toBe('inbound');
    // Equal-priority inbound/reply ties have a deterministic winner; remove inbound to expose reply.
    rmSync(join(dataDir,'queues/om_root.jsonl'));
    await syncTopicIndex(dataDir); expect(documents().find(doc => doc.message_id === 'om_message')?.kind).toBe('reply');
  });

  it('preserves actual cross-chat anchors and every source session link through group merges and source removal', async () => {
    const sourceA = session('om_source'); const sourceB = session('om_source'); const target = session('om_target');
    init(app); target.status = 'closed'; updateSession(target); init('cli_detached',{ owner: false });
    const path = jsonl('queues/om_source.jsonl',[{ messageId: 'om_cross',content: 'cross inbound body',rootId: 'om_target',chatId: 'oc_target',createTime: 1000,senderType: 'user' }]);
    await syncTopicIndex(dataDir);
    const related = [sourceA.sessionId,sourceB.sessionId].sort();
    expect(documents().find(doc => doc.message_id === 'om_cross')).toMatchObject({ kind: 'inbound',anchor: 'om_target',related_session_ids: related });
    for (const source of [sourceA,sourceB]) {
      const result = searchTopics(dataDir,{ query: 'cross inbound' },[],{ visibleSessionIds: new Set([source.sessionId]) }).results[0];
      expect(result).toMatchObject({ anchor: 'om_target' });
      expect(result.relatedSessions?.map(session => session.sessionId).sort()).toEqual(related);
    }
    upsertGroupContextMessage(app,{ messageId: 'om_cross',chatId: 'oc_target',rootId: 'om_target',threadId: 'omt_target',conversationScope: 'thread',
      senderId: 'ou_sender',senderType: 'user',msgType: 'text',text: 'cross inbound body',createTime: 1000,resourceRefs: [],sourceAppId: app });
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_cross')).toMatchObject({ kind: 'group',anchor: 'om_target',related_session_ids: related });
    const afterGroup = searchTopics(dataDir,{ query: 'cross inbound' },[],{ visibleSessionIds: new Set([sourceA.sessionId]) }).results[0];
    expect(afterGroup.anchor).toBe('om_target');
    expect(afterGroup.relatedSessions?.map(session => session.sessionId).sort()).toEqual(related);
    // A v3 database is rebuilt as derived data, then reindexed with the new link column.
    const old = openTopicIndex(dataDir); old.exec('PRAGMA user_version=3'); old.close();
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_cross')).toMatchObject({ kind: 'group',anchor: 'om_target',related_session_ids: related });
    rmSync(path); await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_cross')).toMatchObject({ kind: 'group',related_session_ids: null });
    expect(searchTopics(dataDir,{ query: 'cross inbound' },[],{ visibleSessionIds: new Set([sourceA.sessionId]) }).results).toEqual([]);
    _resetGroupContextStoreForTest(); rmSync(groupContextDbPath(app)); await syncTopicIndex(dataDir);

    const normal = session('om_normal');
    jsonl('queues/om_normal.jsonl',[{ messageId: 'om_normal_message',content: 'ordinary body',rootId: 'om_normal',chatId: 'oc_normal',createTime: 1000 }]);
    await syncTopicIndex(dataDir);
    const ordinary = searchTopics(dataDir,{ query: 'ordinary' }).results[0];
    expect(ordinary).toMatchObject({ anchor: 'om_normal' });
    expect(ordinary.relatedSessions ?? []).toEqual([]);
    expect(ordinary.sessions.map(session => session.sessionId)).toEqual([normal.sessionId]);
  });

  it('backfills source links when session metadata arrives later and preserves them through unreadable stores', async () => {
    session('om_target');
    const path = jsonl('queues/om_source.jsonl',[{ messageId: 'om_late_1',content: 'late first',rootId: 'om_target',chatId: 'oc_target',createTime: 1000 }]);
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_late_1')).toMatchObject({ anchor: 'om_target',related_session_ids: null });
    const source = session('om_source');
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_late_1')).toMatchObject({ related_session_ids: [source.sessionId] });
    expect(searchTopics(dataDir,{ query: 'late first' },[],{ visibleSessionIds: new Set([source.sessionId]) }).results[0].anchor).toBe('om_target');
    appendFileSync(path,JSON.stringify({ messageId: 'om_late_2',content: 'late second',rootId: 'om_target',chatId: 'oc_target',createTime: 2000 })+'\n');
    await syncTopicIndex(dataDir);
    for (const id of ['om_late_1','om_late_2']) expect(documents().find(doc => doc.message_id === id)).toMatchObject({ related_session_ids: [source.sessionId] });

    renameSync(join(dataDir,'session-stores',app),join(dataDir,'saved_store'));
    mkdirSync(join(dataDir,'session-stores',app),{ recursive: true });
    writeFileSync(join(dataDir,'session-stores',app,'sessions.db'),'corrupt sqlite');
    init('cli_other'); createSession('oc_other','om_other','other','group','thread'); init('cli_detached',{ owner: false });
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_late_1')).toMatchObject({ related_session_ids: [source.sessionId] });
    rmSync(join(dataDir,'session-stores',app),{ recursive: true });
    renameSync(join(dataDir,'saved_store'),join(dataDir,'session-stores',app));
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_late_1')).toMatchObject({ related_session_ids: [source.sessionId] });
    rmSync(join(dataDir,'session-stores',app),{ recursive: true });
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_late_1')).toMatchObject({ related_session_ids: null });
  });

  it('updates relation metadata in place without rebuilding the FTS row when text is unchanged', async () => {
    session('om_target');
    jsonl('queues/om_source.jsonl',[
      { messageId: 'om_link', content: 'stable link body', rootId: 'om_target', chatId: 'oc_target', createTime: 1000, senderType: 'user' },
      { messageId: 'om_other', content: 'untouched other body', rootId: 'om_target', chatId: 'oc_target', createTime: 2000, senderType: 'user' },
    ]);
    await syncTopicIndex(dataDir);
    const beforeLink = documents().find(doc => doc.message_id === 'om_link');
    const beforeOther = documents().find(doc => doc.message_id === 'om_other');
    expect(beforeLink).toMatchObject({ anchor: 'om_target', related_session_ids: null });
    expect(beforeOther?.id).toBeGreaterThan(beforeLink!.id);
    const ftsRowidsForStableTerm = (): number[] => {
      const db = openTopicIndex(dataDir,{ readOnly: true });
      try {
        return db.prepare("SELECT rowid FROM docs_fts WHERE docs_fts MATCH 'stable' ORDER BY rowid").all()
          .map(raw => z.object({ rowid: z.number() }).parse(raw).rowid);
      } finally { db.close(); }
    };
    expect(ftsRowidsForStableTerm()).toEqual([beforeLink!.id]);

    const source = session('om_source');
    await syncTopicIndex(dataDir);

    const afterLink = documents().find(doc => doc.message_id === 'om_link');
    expect(afterLink?.id).toBe(beforeLink!.id);
    expect(afterLink).toMatchObject({ anchor: 'om_target', related_session_ids: [source.sessionId], lark_app_id: app });
    // The higher-id untouched row stays in place too; the previous delete+insert
    // rebuild would have allocated om_link a fresh id above om_other.
    expect(documents().find(doc => doc.message_id === 'om_other')?.id).toBe(beforeOther!.id);
    expect(ftsRowidsForStableTerm()).toEqual([beforeLink!.id]);
    const visible = searchTopics(dataDir,{ query: 'stable link' },[],{ visibleSessionIds: new Set([source.sessionId]) }).results[0];
    expect(visible).toMatchObject({ anchor: 'om_target' });
    expect(visible.relatedSessions?.map(item => item.sessionId)).toEqual([source.sessionId]);
  });

  it('preserves every app link when a non-first source store is unreadable', async () => {
    const appA = 'cli_multi_a'; const appB = 'cli_multi_b';
    init(appA); const sourceA = createSession('oc_source','om_source','source A','group','thread');
    init(appB); const sourceB = createSession('oc_source','om_source','source B','group','thread');
    init('cli_detached',{ owner: false });
    session('om_target');
    jsonl('queues/om_source.jsonl',[{ messageId: 'om_multi',content: 'multi app body',rootId: 'om_target',chatId: 'oc_target',createTime: 1000 }]);
    await syncTopicIndex(dataDir);
    const related = [sourceA.sessionId,sourceB.sessionId].sort();
    expect(documents().find(doc => doc.message_id === 'om_multi')).toMatchObject({ related_session_ids: related });

    renameSync(join(dataDir,'session-stores',appB),join(dataDir,'saved_b'));
    mkdirSync(join(dataDir,'session-stores',appB),{ recursive: true });
    writeFileSync(join(dataDir,'session-stores',appB,'sessions.db'),'corrupt sqlite');
    init('cli_other'); createSession('oc_other','om_other','other','group','thread'); init('cli_detached',{ owner: false });
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_multi')).toMatchObject({ related_session_ids: related });
    rmSync(join(dataDir,'session-stores',appB),{ recursive: true });
    renameSync(join(dataDir,'saved_b'),join(dataDir,'session-stores',appB));
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_multi')).toMatchObject({ related_session_ids: related });
    rmSync(join(dataDir,'session-stores',appB),{ recursive: true });
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_multi')).toMatchObject({ related_session_ids: [sourceA.sessionId] });
  });

  it('deduplicates queue copies and message-id-less replies using contentHash', async () => {
    jsonl('queues/om_root.jsonl',[inbound()]); jsonl('queues/om_copy.jsonl',[inbound()]);
    const reply = { sessionId: 's',sentAtMs: 2000,previewText: 'reply',contentHash: 'same_hash',targetChatId: 'oc_chat' };
    jsonl('turn-sends/s.jsonl',[reply,reply,{ ...reply,contentHash: 'different_hash' }]);
    await syncTopicIndex(dataDir);
    expect(documents().filter(doc => doc.message_id === 'om_message')).toHaveLength(1);
    expect(documents().filter(doc => doc.kind === 'reply')).toHaveLength(2);
    expect((await syncTopicIndex(dataDir)).processedSources).toBe(0);
  });

  it('indexes a journal row settled within the same millisecond and keeps the scan idempotent', async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date,'now').mockReturnValue(now);
    journal = new OutputDeliveryJournal(dataDir,app);
    const snapshot = outputSnapshot(app,{ type: 'final_output',sessionId: 'missing_session',turnId: 'turn_one',lastUuid: 'uuid',content: 'same millisecond answer' });
    journal.accept(snapshot,{ kind: 'im',context: { target: { mode: 'thread',rootMessageId: 'om_root' } },chatId: 'oc_chat',chatType: 'group' });
    await syncTopicIndex(dataDir); expect(documents()).toEqual([]);
    journal.claim(snapshot.id,'owner'); journal.complete(snapshot.id,'owner',{ status: 'delivered',messageId: 'om_final' });
    await syncTopicIndex(dataDir,{ paths: [`output-delivery-journals/${app}.db`] });
    expect(documents()).toMatchObject([{ kind: 'final',anchor: 'om_root',text: 'same millisecond answer' }]);
    await syncTopicIndex(dataDir);
    expect(documents()).toHaveLength(1);
    const db = openTopicIndex(dataDir,{ readOnly: true });
    try {
      expect(db.prepare('SELECT cursor_updated_at,wal_size FROM sources WHERE path=?').get(`output-delivery-journals/${app}.db`))
        .toMatchObject({ cursor_updated_at: now,wal_size: expect.any(Number) });
    } finally { db.close(); }
  });

  it('uses current session rows for implicit replies and preserves explicit targets when metadata appears', async () => {
    const own = session('om_correct');
    renameSync(join(dataDir,'session-stores',app),join(dataDir,'saved_store'));
    jsonl(`turn-sends/${own.sessionId}.jsonl`,[{ sessionId: own.sessionId,sentAtMs: 2000,previewText: 'explicit body',targetRootMessageId: 'om_explicit' }]);
    await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir,{ query: 'explicit' }).results[0]).toMatchObject({ anchor: 'om_explicit',notes: ['meta_missing'] });
    renameSync(join(dataDir,'saved_store'),join(dataDir,'session-stores',app));
    await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir,{ query: 'explicit' }).results[0].anchor).toBe('om_explicit');
    const fresh = session('om_fresh');
    jsonl(`turn-sends/${fresh.sessionId}.jsonl`,[{ sessionId: fresh.sessionId,sentAtMs: 3000,previewText: 'implicit point read' }]);
    await syncTopicIndex(dataDir,{ paths: [`turn-sends/${fresh.sessionId}.jsonl`] });
    expect(searchTopics(dataDir,{ query: 'implicit' }).results[0].anchor).toBe('om_fresh');
  });

  it('corrects implicit reply anchors in place after a metadata change without replaying sources or restarting group scans', async () => {
    const own = session('om_fallback');
    jsonl(`turn-sends/${own.sessionId}.jsonl`,[{ sessionId: own.sessionId,messageId: 'om_reply',sentAtMs: 2000,previewText: 'reply body' }]);
    const pending = group('group body');
    await syncTopicIndex(dataDir);
    const replyDocBefore = documents().find(doc => doc.message_id === 'om_reply');
    expect(replyDocBefore).toMatchObject({ anchor: 'om_fallback' });
    const db = openTopicIndex(dataDir);
    const sql = "SELECT id,kind,anchor FROM entries WHERE kind IN ('reply','final') ORDER BY kind";
    const rowSchema = z.object({ id: z.number(),kind: z.string(),anchor: z.string() });
    const before = db.prepare(sql).all().map(row => rowSchema.parse(row));
    try {
      expect(before).toEqual([expect.objectContaining({ kind: 'reply',anchor: 'om_fallback' })]);
      db.exec("CREATE TRIGGER reject_reply_rebuild BEFORE DELETE ON entries WHEN OLD.kind IN ('reply','final') BEGIN SELECT RAISE(ABORT,'entry_must_survive_metadata_change'); END");
    } finally { db.close(); }
    init(app); own.rootMessageId = 'om_root'; updateSession(own); init('cli_detached',{ owner: false });
    const snapshots = vi.spyOn(sourceReaders,'readTopicSessions');
    const points = vi.spyOn(sourceReaders,'readTopicSession');
    const jsonlReads = vi.spyOn(sourceReaders,'readJsonlPage');
    const journalReads = vi.spyOn(outputReader,'readOutputJournalPage');
    const groupReads = vi.spyOn(groupReader,'readGroupContextPage');
    await syncTopicIndex(dataDir);
    expect(snapshots).toHaveBeenCalledTimes(1); expect(points).not.toHaveBeenCalled();
    expect(jsonlReads).toHaveBeenCalledTimes(1); expect(jsonlReads.mock.results[0]?.value.rows).toEqual([]);
    expect(journalReads).not.toHaveBeenCalled();
    expect(groupReads.mock.calls.some(call => call[2]?.pendingSeqs === undefined && (call[2]?.afterSeq ?? 0) === 0)).toBe(false);
    expect(groupReads.mock.calls.some(call => call[2]?.pendingSeqs?.includes(pending.seq))).toBe(true);
    const check = openTopicIndex(dataDir,{ readOnly: true });
    try {
      expect(check.prepare(sql).all().map(row => rowSchema.parse(row)))
        .toEqual(before.map(row => ({ ...row,anchor: 'om_root' })));
    } finally { check.close(); }
    expect(documents().find(doc => doc.kind === 'group')?.anchor).toBe('om_root');
    // The metadata-only fast path moves the reply doc's anchor in place and keeps its id.
    const replyDocAfter = documents().find(doc => doc.message_id === 'om_reply');
    expect(replyDocAfter?.id).toBe(replyDocBefore?.id);
    expect(replyDocAfter).toMatchObject({ anchor: 'om_root' });
  });

  it('keeps explicit reply/final targets through merges and later source-session metadata changes', async () => {
    const own = session('om_source'); session('om_target');
    jsonl(`turn-sends/${own.sessionId}.jsonl`,[{ sessionId: own.sessionId,messageId: 'om_reply',sentAtMs: 2000,
      previewText: 'explicit reply',targetChatId: 'oc_chat',targetRootMessageId: 'om_target' }]);
    journal = new OutputDeliveryJournal(dataDir,app);
    const final = outputSnapshot(app,{ type: 'final_output',sessionId: own.sessionId,turnId: 'turn',lastUuid: 'uuid',content: 'explicit final' });
    journal.accept(final,{ kind: 'im',context: { target: { mode: 'thread',rootMessageId: 'om_target' } },chatId: 'oc_chat',chatType: 'group' });
    journal.claim(final.id,'owner'); journal.complete(final.id,'owner',{ status: 'delivered',messageId: 'om_final' });
    upsertGroupContextMessage(app,{ messageId: 'om_final',chatId: 'oc_chat',rootId: 'om_target',threadId: 'omt_thread',
      conversationScope: 'thread',senderId: app,senderType: 'bot',msgType: 'text',text: 'explicit final',createTime: 3000,resourceRefs: [],sourceAppId: app });
    await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir,{ query: 'explicit' }).results.map(result => result.anchor)).toEqual(['om_target']);
    init(app); own.rootMessageId = 'om_moved'; updateSession(own); init('cli_detached',{ owner: false });
    await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir,{ query: 'explicit' }).results.map(result => result.anchor)).toEqual(['om_target']);
    const db = openTopicIndex(dataDir,{ readOnly: true });
    try {
      expect(db.prepare("SELECT kind,anchor,anchor_explicit FROM entries WHERE kind IN ('reply','final') ORDER BY kind").all())
        .toEqual([{ kind: 'final',anchor: 'om_target',anchor_explicit: 1 },{ kind: 'reply',anchor: 'om_target',anchor_explicit: 1 }]);
    } finally { db.close(); }
  });

  it('compares titles individually, leaves unchanged titles untouched, and omits empty or deleted sessions', async () => {
    init(app);
    const stable = createSession('oc_chat','om_stable','stable title','group','thread');
    const changed = createSession('oc_chat','om_changed','before title','group','thread');
    const empty = createSession('oc_chat','om_empty','   ','group','thread');
    const removed = createSession('oc_chat','om_removed','removed title','group','thread');
    init('cli_detached',{ owner: false });
    await syncTopicIndex(dataDir);
    const db = openTopicIndex(dataDir);
    const titleRows = "SELECT id,session_id,anchor,text,time_ms FROM entries WHERE kind='title' ORDER BY session_id";
    const titleSchema = z.object({ id: z.number(),session_id: z.string(),anchor: z.string(),text: z.string(),time_ms: z.number().nullable() });
    const before = db.prepare(titleRows).all().map(row => titleSchema.parse(row));
    try {
      expect(before.some(row => row.session_id === empty.sessionId)).toBe(false);
      // Even an unchanged UPSERT would trip this trigger; a metadata-only change must not rewrite the title.
      db.exec("CREATE TRIGGER reject_stable_title BEFORE INSERT ON entries WHEN NEW.kind='title' AND NEW.text='stable title' BEGIN SELECT RAISE(ABORT,'unchanged_title_rewritten'); END");
    } finally { db.close(); }
    init(app);
    stable.lastMessageAt = new Date().toISOString(); updateSession(stable);
    changed.title = 'after title'; changed.rootMessageId = 'om_moved'; changed.createdAt = new Date(1000).toISOString(); updateSession(changed);
    init('cli_detached',{ owner: false });
    // Remove a row from a real-writer fixture to represent metadata retention.
    const store = openDatabaseSyncOrThrow(join(dataDir,'session-stores',app,'sessions.db'));
    try { store.prepare('DELETE FROM sessions WHERE session_id=?').run(removed.sessionId); } finally { store.close(); }
    await syncTopicIndex(dataDir);
    const check = openTopicIndex(dataDir,{ readOnly: true });
    try {
      const after = check.prepare(titleRows).all().map(row => titleSchema.parse(row));
      expect(after.find(row => row.session_id === stable.sessionId)).toEqual(before.find(row => row.session_id === stable.sessionId));
      expect(after.find(row => row.session_id === changed.sessionId)).toEqual({
        ...before.find(row => row.session_id === changed.sessionId),anchor: 'om_moved',text: 'after title',time_ms: 1000,
      });
      expect(after.map(row => row.session_id).sort()).toEqual([stable.sessionId,changed.sessionId].sort());
    } finally { check.close(); }
  });

  it('point-reads each distinct session only once across replies and finals in a targeted synchronization', async () => {
    const own = session();
    const replyPath = `turn-sends/${own.sessionId}.jsonl`;
    const path = jsonl(replyPath,[0,1,2,3].map(i => ({ sessionId: i < 2 ? own.sessionId : 'missing_session',
      sentAtMs: 2000+i,previewText: `reply ${i}`,messageId: `om_reply_${i}`,targetRootMessageId: 'om_fallback' })));
    journal = new OutputDeliveryJournal(dataDir,app);
    for (const turnId of ['turn_one','turn_two']) {
      const final = outputSnapshot(app,{ type: 'final_output',sessionId: own.sessionId,turnId,lastUuid: 'uuid',content: 'final body' });
      journal.accept(final,{ kind: 'im',context: { target: { mode: 'thread',rootMessageId: 'om_root' } },chatId: 'oc_chat',chatType: 'group' });
      journal.claim(final.id,'owner'); journal.complete(final.id,'owner',{ status: 'delivered',messageId: `om_${turnId}` });
    }
    const snapshots = vi.spyOn(sourceReaders,'readTopicSessions');
    const points = vi.spyOn(sourceReaders,'readTopicSession');
    await syncTopicIndex(dataDir,{ paths: [replyPath,`output-delivery-journals/${app}.db`] });
    expect(snapshots).not.toHaveBeenCalled();
    expect(points.mock.calls.map(call => call[1]).sort()).toEqual([own.sessionId,'missing_session'].sort());
    points.mockClear();
    appendFileSync(path,JSON.stringify({ sessionId: own.sessionId,sentAtMs: 3000,previewText: 'next invocation' })+'\n');
    await syncTopicIndex(dataDir,{ paths: [replyPath] });
    expect(points.mock.calls.map(call => call[1])).toEqual([own.sessionId]);
  });

  it('does not parse session snapshots during an unchanged full check', async () => {
    session(); await syncTopicIndex(dataDir);
    const snapshots = vi.spyOn(sourceReaders,'readTopicSessions');
    await syncTopicIndex(dataDir);
    expect(snapshots).not.toHaveBeenCalled();
  });

  it('skips a corrupt session store without deleting its titles or blocking healthy sources', async () => {
    session(); await syncTopicIndex(dataDir);
    const before = documents().filter(doc => doc.kind === 'title');
    // macOS persistent WAL can mask corruption of the main database file.
    rmSync(join(dataDir,'session-stores',app,'sessions.db-wal'),{ force: true });
    rmSync(join(dataDir,'session-stores',app,'sessions.db-shm'),{ force: true });
    writeFileSync(join(dataDir,'session-stores',app,'sessions.db'),'corrupt sqlite');
    jsonl('queues/om_healthy.jsonl',[inbound('om_healthy','healthy source')]);
    const result = await syncTopicIndex(dataDir);
    expect(result.skipped).toBeGreaterThan(0);
    expect(documents().filter(doc => doc.kind === 'title')).toEqual(before);
    expect(documents().some(doc => doc.message_id === 'om_healthy')).toBe(true);
  });

  it('rechecks cards on each synchronization but leaves no_session pending alone until metadata changes', async () => {
    const missing = group('waiting for local session','om_waiting');
    const card = group('card body','om_card',{ msgType: 'interactive' });
    await syncTopicIndex(dataDir);
    const db = openTopicIndex(dataDir);
    try {
      // Protect the existing no_session row while the independently pending card is reread.
      db.exec(`CREATE TRIGGER reject_pending_delete BEFORE DELETE ON gc_pending WHEN OLD.seq=${missing.seq}
        BEGIN SELECT RAISE(ABORT,'no_session_rechecked_without_metadata_change'); END`);
      db.exec(`CREATE TRIGGER reject_pending_insert BEFORE INSERT ON gc_pending WHEN NEW.seq=${missing.seq}
        BEGIN SELECT RAISE(ABORT,'no_session_reinserted_without_metadata_change'); END`);
    } finally { db.close(); }
    const reads = vi.spyOn(groupReader,'readGroupContextPage');
    await syncTopicIndex(dataDir);
    expect(reads.mock.calls.flatMap(call => call[2]?.pendingSeqs ?? [])).toEqual([card.seq]);
    group('card body','om_card',{ msgType: 'interactive',cardContentVersion: 1 });
    await syncTopicIndex(dataDir);
    reads.mockClear();
    // Both rows now wait only for a session; an unchanged group source must be skipped completely.
    await syncTopicIndex(dataDir);
    expect(reads).not.toHaveBeenCalled();
    const unlock = openTopicIndex(dataDir);
    try { unlock.exec('DROP TRIGGER reject_pending_delete; DROP TRIGGER reject_pending_insert'); } finally { unlock.close(); }
    session(); reads.mockClear(); await syncTopicIndex(dataDir);
    expect(reads.mock.calls.some(call => call[2]?.pendingSeqs === undefined && (call[2]?.afterSeq ?? 0) === 0)).toBe(false);
    expect(reads.mock.calls.flatMap(call => call[2]?.pendingSeqs ?? [])).toEqual([missing.seq,card.seq]);
    expect(documents().filter(doc => doc.kind === 'group').map(doc => doc.message_id).sort()).toEqual(['om_card','om_waiting']);
  });

  it('retries metadata backfill after a failed call even when sessions.db has not changed again', async () => {
    group('recover pending message','om_recovery');
    await syncTopicIndex(dataDir);
    session();
    const reads = vi.spyOn(groupReader,'readGroupContextPage');
    reads.mockImplementationOnce(() => { throw new Error('injected_backfill_failure'); });
    await expect(syncTopicIndex(dataDir)).rejects.toThrow('injected_backfill_failure');
    await syncTopicIndex(dataDir);
    expect(documents().find(doc => doc.message_id === 'om_recovery')?.kind).toBe('group');
  });

  it('suppresses recalled messages across sources and restores remaining sources when the recall source disappears', async () => {
    session(); jsonl('queues/om_root.jsonl',[inbound('om_message','withdrawn 风险 AI')]); group('withdrawn 风险 AI');
    await syncTopicIndex(dataDir); markGroupContextMessageDeleted(app,'oc_chat','om_message');
    await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir,{ query: 'withdrawn' }).results).toEqual([]);
    expect(searchTopics(dataDir,{ query: 'AI 风险' }).results).toEqual([]);
    _resetGroupContextStoreForTest(); rmSync(groupContextDbPath(app));
    await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir,{ query: 'withdrawn' }).results).toHaveLength(1);
    expect(searchTopics(dataDir,{ query: 'AI 风险' }).results).toHaveLength(1);
  });

  it('updates edits, verifies cards in place, admits newly created topics, and reconciles retention', async () => {
    group('initial text'); await syncTopicIndex(dataDir);
    expect(documents()).toEqual([]);
    session(); await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir,{ query: 'initial' }).results).toHaveLength(1);
    group('edited text'); await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir,{ query: 'initial' }).results).toEqual([]);
    expect(searchTopics(dataDir,{ query: 'edited' }).results).toHaveLength(1);
    const card = group('verified card','om_card',{ msgType: 'interactive' });
    await syncTopicIndex(dataDir); expect(showTopic(dataDir,'om_card')).toBeUndefined();
    const verified = group('verified card','om_card',{ msgType: 'interactive',cardContentVersion: 1 });
    expect(verified.seq).toBe(card.seq); await syncTopicIndex(dataDir);
    expect(showTopic(dataDir,'om_card')).toBeDefined();
    pruneGroupContext(app,'oc_chat',{ maxRows: 1,maxAgeMs: 100_000,now: Date.now() });
    await syncTopicIndex(dataDir);
    expect(documents().filter(doc => doc.kind === 'group').map(doc => doc.message_id)).toEqual(['om_card']);
  });

  it('rolls back entry, FTS and cursor changes together when a page fails', async () => {
    const path = jsonl('queues/om_root.jsonl',[inbound('om_old','old')]);
    await syncTopicIndex(dataDir);
    const db = openTopicIndex(dataDir);
    let offset: unknown;
    try {
      offset = db.prepare('SELECT offset FROM sources WHERE path=?').get('queues/om_root.jsonl');
      // Fault injection in the derived test DB, after creating it through the real implementation.
      db.exec("CREATE TRIGGER reject_test_entry BEFORE INSERT ON entries WHEN NEW.text='fail_this_page' BEGIN SELECT RAISE(ABORT,'injected_page_failure'); END");
    } finally { db.close(); }
    appendFileSync(path,JSON.stringify(inbound('om_new','fail_this_page'))+'\n');
    await expect(syncTopicIndex(dataDir)).rejects.toThrow('injected_page_failure');
    const check = openTopicIndex(dataDir);
    try {
      expect(check.prepare('SELECT offset FROM sources WHERE path=?').get('queues/om_root.jsonl')).toEqual(offset);
      check.exec('DROP TRIGGER reject_test_entry');
    } finally { check.close(); }
    expect(documents().map(doc => doc.message_id)).toEqual(['om_old']);
    await syncTopicIndex(dataDir); expect(documents().map(doc => doc.message_id)).toEqual(['om_old','om_new']);
  });

  it('supports rebuild without unlinking the database and stops only between committed pages', async () => {
    jsonl('queues/om_root.jsonl',Array.from({ length: 2200 },(_,i) => inbound(`om_${i}`,'large风险 AI'.repeat(50))));
    let calls = 0;
    const stopped = await syncTopicIndex(dataDir,{ shouldStop: () => ++calls > 6 });
    expect(stopped.stopped).toBe(true);
    expect(documents().length).toBeGreaterThan(0);
    expect(documents().length).toBeLessThan(2200);
    const inode = statSync(topicIndexPath(dataDir)).ino;
    await syncTopicIndex(dataDir,{ rebuild: true });
    expect(statSync(topicIndexPath(dataDir)).ino).toBe(inode);
    expect(documents()).toHaveLength(2200);
    expect(searchTopics(dataDir, { query: '风险 AI' }).results[0].hits.count).toBe(2200);
  });
});

describe('short-word index and v6 migration', () => {
  it('matches LIKE for seeded random CJK text and boundary Unicode', async () => {
    const alphabet = Array.from('风险话题搜索々漢字ｶﾅカナひらがな한글𠀀𠮷🙂，。 !Aa_9\u0000');
    let state = 0x51473;
    const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
    const texts = ['prefix\u0000风险', '风险\u0000搜索', ...Array.from({ length: 500 }, () => Array.from({ length: 40 }, () => alphabet[random() % alphabet.length]).join(''))];
    jsonl('queues/om_random.jsonl', texts.map((text, i) => inbound(`om_random_${i}`, text)));
    await syncTopicIndex(dataDir);
    const db = openTopicIndex(dataDir, { readOnly: true });
    try {
      const terms = new Set(alphabet.filter(isIndexedCjkTerm));
      for (const text of texts.slice(0, 100)) {
        const points = Array.from(text);
        for (let i = 0; i + 1 < points.length; i++) {
          const pair = points[i] + points[i + 1];
          if (isIndexedCjkTerm(pair)) terms.add(pair);
        }
      }
      const indexed = db.prepare('SELECT rowid AS id FROM docs_short WHERE docs_short MATCH ? ORDER BY rowid');
      const like = db.prepare("SELECT id FROM docs WHERE text LIKE ? ESCAPE '\\' ORDER BY id");
      for (const term of terms) {
        const match = cjkToken(term) + (Array.from(term).length === 1 ? '*' : '');
        expect(indexed.all(match), term).toEqual(like.all(`%${term}%`));
      }
    } finally { db.close(); }
  });

  it('indexes independent short ASCII words exactly at ASCII word boundaries', async () => {
    const pieces = ['AI', 'ai', 'V6', 'PR', 'A', '0', 'main', 'OpenAI', '_AI_', 'aix', '用AI做', '🙂AI🙂', 'ＡＩ'];
    let state = 911;
    const random = () => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return state; };
    const texts = Array.from({ length: 400 }, () => Array.from({ length: 12 }, () => pieces[random() % pieces.length]).join([' ', '-', '_', '中'][random() % 4]));
    jsonl('queues/om_words.jsonl', texts.map((text, i) => inbound(`om_word_${i}`, text)));
    await syncTopicIndex(dataDir);
    const db = openTopicIndex(dataDir, { readOnly: true });
    try {
      const rows = z.array(z.object({ id: z.number(), text: z.string() })).parse(db.prepare('SELECT id,text FROM docs ORDER BY id').all());
      const indexed = db.prepare('SELECT rowid AS id FROM docs_short WHERE docs_short MATCH ? ORDER BY rowid');
      for (const term of ['ai', 'v6', 'pr', 'a', '0']) {
        const pattern = new RegExp(`(^|[^A-Za-z0-9_])${term}(?![A-Za-z0-9_])`, 'i');
        expect(indexed.all('w' + term), term).toEqual(rows.filter(row => pattern.test(row.text)).map(row => ({ id: row.id })));
      }
    } finally { db.close(); }
  });

  it('does not index ASCII words after the NUL byte that stops LIKE matching', async () => {
    jsonl('queues/om_nul.jsonl', [
      inbound('om_after_nul', 'zzz\u0000AI'),
      inbound('om_before_nul', 'AI\u0000zzz'),
    ]);
    await syncTopicIndex(dataDir);
    const db = openTopicIndex(dataDir, { readOnly: true });
    try {
      const ids = z.array(z.object({ id: z.number(), message_id: z.string() }))
        .parse(db.prepare('SELECT id,message_id FROM docs ORDER BY id').all());
      const wai = db.prepare('SELECT rowid AS id FROM docs_short WHERE docs_short MATCH ? ORDER BY rowid').all('wai');
      const before = ids.find(row => row.message_id === 'om_before_nul')!;
      expect(wai.map(row => row.id)).toEqual([before.id]);
    } finally { db.close(); }
    expect(searchTopics(dataDir, { query: 'AI' }).results.flatMap(result => result.hits.items.map(hit => hit.messageId))).toEqual(['om_before_nul']);
  });

  it('removes originally indexed tokens by rowid after tokenizer changes, including edits and deletes', async () => {
    const path = jsonl('queues/om_short.jsonl', [inbound('om_short', '旧词 AI')]);
    await syncTopicIndex(dataDir);
    const seed = openTopicIndex(dataDir);
    const row = z.object({ id: z.number() }).parse(seed.prepare('SELECT id FROM docs WHERE message_id=?').get('om_short'));
    seed.prepare('DELETE FROM docs_short WHERE rowid=?').run(row.id);
    seed.prepare('INSERT INTO docs_short(rowid,tokens) VALUES(?,?)').run(row.id, 'wzz');
    seed.close();
    writeFileSync(path, JSON.stringify(inbound('om_short', '新版 V6 新词')) + '\n');
    await syncTopicIndex(dataDir);
    const check = openTopicIndex(dataDir);
    expect(check.prepare('SELECT rowid FROM docs_short WHERE docs_short MATCH ?').all('wzz')).toEqual([]);
    expect(check.prepare('SELECT rowid FROM docs_short WHERE docs_short MATCH ?').all('wv6')).toHaveLength(1);
    check.prepare('DELETE FROM docs_short WHERE rowid=?').run(row.id);
    check.prepare('INSERT INTO docs_short(rowid,tokens) VALUES(?,?)').run(row.id, 'wxy');
    check.close();
    rmSync(path);
    await syncTopicIndex(dataDir);
    const final = openTopicIndex(dataDir, { readOnly: true });
    try { expect(final.prepare('SELECT rowid FROM docs_short WHERE docs_short MATCH ?').all('wxy')).toEqual([]); }
    finally { final.close(); }
  });

  it('rolls back a failed v6 upgrade and retries without reading source files', async () => {
    jsonl('queues/om_migrate.jsonl', [inbound('om_a', '风险 AI'), inbound('om_b', '搜索 V6')]);
    await syncTopicIndex(dataDir);
    const old = openTopicIndex(dataDir);
    old.exec('DROP TRIGGER IF EXISTS topic_docs_short_insert; DROP TRIGGER IF EXISTS topic_docs_short_update; DROP TRIGGER IF EXISTS topic_docs_short_delete; DROP TABLE docs_short; PRAGMA user_version=6');
    old.close();
    const original = sqliteCompat.openDatabaseSyncOrThrow;
    const spy = vi.spyOn(sqliteCompat, 'openDatabaseSyncOrThrow').mockImplementation((path, options) => {
      const db = original(path, options);
      if (path !== topicIndexPath(dataDir) || options?.readOnly) return db;
      return { ...db, exec: sql => db.exec(sql), close: () => db.close(), prepare: sql => {
        const stmt = db.prepare(sql);
        if (!sql.startsWith('INSERT INTO docs_short(')) return stmt;
        let count = 0;
        return { get: (...args: unknown[]) => stmt.get(...args), all: (...args: unknown[]) => stmt.all(...args),
          run: (...args: unknown[]) => { if (++count === 2) throw new Error('injected_migration_failure'); return stmt.run(...args); } };
      } };
    });
    expect(() => openTopicIndex(dataDir)).toThrow('injected_migration_failure');
    spy.mockRestore();
    const failed = original(topicIndexPath(dataDir), { readOnly: true });
    try {
      expect(failed.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 6 });
      expect(failed.prepare("SELECT name FROM sqlite_master WHERE name='docs_short'").get()).toBeUndefined();
      expect(failed.prepare('SELECT COUNT(*) AS n FROM docs').get()).toMatchObject({ n: 2 });
    } finally { failed.close(); }
    const noRead = vi.spyOn(sourceReaders, 'enumerateSources');
    const upgraded = openTopicIndex(dataDir);
    try {
      expect(upgraded.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 7 });
      expect(upgraded.prepare('SELECT rowid FROM docs_short WHERE docs_short MATCH ?').all('wai')).toHaveLength(1);
      expect(noRead).not.toHaveBeenCalled();
    } finally { upgraded.close(); }
  });

  it('rejects stale v6 document writes after another connection upgrades to v7', async () => {
    jsonl('queues/om_stale.jsonl', [inbound('om_existing', '原文 风险 AI')]);
    await syncTopicIndex(dataDir);
    const old = openTopicIndex(dataDir);
    old.exec('DROP TRIGGER IF EXISTS topic_docs_short_insert; DROP TRIGGER IF EXISTS topic_docs_short_update; DROP TRIGGER IF EXISTS topic_docs_short_delete; DROP TABLE docs_short; PRAGMA user_version=6');
    old.close();
    // The old connection and prepared statements exist before the upgrade.
    const stale = openDatabaseSyncOrThrow(topicIndexPath(dataDir));
    const insert = stale.prepare("INSERT INTO docs(anchor,dedup_key,kind,sources,text) VALUES('om_stale','stale','inbound','[]','新增 风险 AI')");
    const update = stale.prepare("UPDATE docs SET text='修改 风险 AI' WHERE message_id='om_existing'");
    const remove = stale.prepare("DELETE FROM docs WHERE message_id='om_existing'");
    const upgraded = openTopicIndex(dataDir);
    upgraded.close();
    try {
      for (const statement of [insert, update, remove]) {
        stale.exec('BEGIN IMMEDIATE');
        try { expect(() => statement.run()).toThrow('topic_index_stale_writer'); }
        finally { stale.exec('ROLLBACK'); }
      }
    } finally { stale.close(); }
    expect(searchTopics(dataDir, { query: '风险' }).results).toHaveLength(1);
  });

  it('recovers v6 after a process is killed during the actual migration', async () => {
    jsonl('queues/om_crash.jsonl', [inbound('om_a', '风险 AI'), inbound('om_b', '搜索 V6')]);
    await syncTopicIndex(dataDir);
    const old = openTopicIndex(dataDir);
    old.exec('DROP TRIGGER IF EXISTS topic_docs_short_insert; DROP TRIGGER IF EXISTS topic_docs_short_update; DROP TRIGGER IF EXISTS topic_docs_short_delete; DROP TABLE docs_short; PRAGMA user_version=6');
    old.close();
    const child = spawnSyncTsEvalWithRepoImports(`
      const moduleName = typeof Bun === 'undefined' ? 'node:sqlite' : 'bun:sqlite';
      const mod = await import(moduleName);
      const DB = mod.DatabaseSync ?? mod.Database;
      const original = DB.prototype.prepare;
      DB.prototype.prepare = function(sql, ...args) {
        const stmt = original.call(this, sql, ...args);
        if (!sql.startsWith('INSERT INTO docs_short(')) return stmt;
        return new Proxy(stmt, { get(target, property) {
          if (property === 'run') return (...params) => {
            target.run(...params); process.kill(process.pid, 'SIGKILL');
          };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      };
      const { openTopicIndex } = await import('./src/services/topic-search/index-store.js');
      openTopicIndex(${JSON.stringify(dataDir)});
    `, { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir }, encoding: 'utf8', timeout: 20000 });
    expect(child.signal, String(child.stderr)).toBe('SIGKILL');
    const interrupted = openDatabaseSyncOrThrow(topicIndexPath(dataDir), { readOnly: true });
    try {
      expect(interrupted.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 6 });
      expect(interrupted.prepare("SELECT name FROM sqlite_master WHERE name='docs_short'").get()).toBeUndefined();
      expect(interrupted.prepare('SELECT COUNT(*) AS n FROM docs').get()).toMatchObject({ n: 2 });
    } finally { interrupted.close(); }
    const upgraded = openTopicIndex(dataDir);
    try { expect(upgraded.prepare('SELECT rowid FROM docs_short WHERE docs_short MATCH ?').all('wai')).toHaveLength(1); }
    finally { upgraded.close(); }
  }, 30000);
});

describe('topic index ownership and concurrent writers', () => {
  it('rejects foreign and unknown-table databases without modifying them', () => {
    const directory = join(dataDir,'topic-search'); mkdirSync(directory);
    const path = topicIndexPath(dataDir);
    const foreign = openDatabaseSyncOrThrow(path);
    foreign.exec('CREATE TABLE private_data(value TEXT)'); foreign.close();
    const before = readFileSync(path); const mtime = statSync(path).mtimeMs;
    expect(() => openTopicIndex(dataDir)).toThrow('foreign_topic_index');
    expect(readFileSync(path)).toEqual(before); expect(statSync(path).mtimeMs).toBe(mtime);
    rmSync(path); const own = openTopicIndex(dataDir); own.exec('CREATE TABLE unfamiliar(value TEXT)'); own.close();
    expect(() => openTopicIndex(dataDir)).toThrow('unknown_topic_index_table');
  });

  it('rebuilds only derived tables on a schema-version mismatch and preserves fractional file times', async () => {
    const queue = jsonl('queues/om_root.jsonl',[inbound()]);
    utimesSync(queue,1_800_000_000.123456,1_800_000_000.123456);
    await syncTopicIndex(dataDir);
    const inode = statSync(topicIndexPath(dataDir)).ino;
    expect(statSync(topicIndexPath(dataDir)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dataDir,'topic-search')).mode & 0o777).toBe(0o700);
    const db = openTopicIndex(dataDir);
    expect(db.prepare('SELECT mtime_ms FROM sources WHERE path=?').get('queues/om_root.jsonl'))
      .toMatchObject({ mtime_ms: statSync(queue).mtimeMs });
    db.exec('PRAGMA user_version=999'); db.close();
    const rebuilt = openTopicIndex(dataDir);
    try {
      expect(rebuilt.prepare('SELECT COUNT(*) AS n FROM docs').get()).toMatchObject({ n: 0 });
    } finally { rebuilt.close(); }
    expect(statSync(topicIndexPath(dataDir)).ino).toBe(inode);
  });

  it('serializes independent writer processes and leaves one entry/document per appearance', async () => {
    jsonl('queues/om_root.jsonl',Array.from({ length: 30 },(_,i) => inbound(`om_${i}`)));
    const children = [0,1].map(() => spawnTsEvalWithRepoImports(`
      import { syncTopicIndex } from './src/services/topic-search/index-store.js';
      await syncTopicIndex(process.env.SESSION_DATA_DIR);
    `,{ cwd: process.cwd(),env: { ...process.env,SESSION_DATA_DIR: dataDir },stdio: ['ignore','pipe','pipe'],timeout: 20_000 }));
    const cleanup = () => { for (const child of children) if (child.exitCode === null) child.kill('SIGKILL'); };
    try {
      const exits = await Promise.all(children.map(async child => {
        let stderr = ''; child.stderr?.on('data',chunk => { stderr += String(chunk); });
        const [code] = await once(child,'exit'); return { code,stderr };
      }));
      for (const exit of exits) expect(exit.code,exit.stderr).toBe(0);
      const db = openTopicIndex(dataDir,{ readOnly: true });
      try {
        expect(z.object({ n: z.number() }).parse(db.prepare('SELECT COUNT(*) AS n FROM entries').get()).n).toBe(30);
        expect(documents()).toHaveLength(30);
      } finally { db.close(); }
    } finally { cleanup(); }
  },30_000);

  it('releases its read snapshot on close so a live writer can checkpoint', async () => {
    jsonl('queues/om_before.jsonl',[inbound('om_before')]);
    await syncTopicIndex(dataDir);
    const reader = openTopicIndex(dataDir,{ readOnly: true });
    reader.close();
    jsonl('queues/om_after.jsonl',[inbound('om_after')]);
    await syncTopicIndex(dataDir);
    const db = openDatabaseSyncOrThrow(topicIndexPath(dataDir));
    try { expect(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()).toMatchObject({ busy: 0 }); }
    finally { db.close(); }
  });

  // Bun keeps closed connections until GC, retaining shared locks; all index access runs in children.
  it('waits for a transient index lock during queries and writer identity checks', async () => {
    jsonl('queues/om_lock.jsonl',[inbound('om_lock')]);
    const directory = JSON.stringify(dataDir);
    async function runChild(source: string, whileLocked?: () => Promise<void>): Promise<void> {
      const child = spawnTsEvalWithRepoImports(source,{ cwd: process.cwd(),
        env: { ...process.env,SESSION_DATA_DIR: dataDir },stdio: ['ignore','pipe','pipe'] });
      const exited = new Promise<number | null>(resolve => child.once('close',resolve));
      let stderr = '';
      child.stderr?.on('data',data => { stderr += String(data); });
      child.on('error',error => { stderr += error.message; });
      try {
        if (whileLocked) {
          await new Promise<void>((resolve,reject) => {
            let output = '';
            const timer = setTimeout(() => finish(new Error('lock holder did not become ready')),5000);
            const onData = (data: Buffer) => {
              output += data.toString();
              if (output.includes('locked\n')) finish();
            };
            const onClose = () => finish(new Error(`lock holder exited before ready: ${stderr}`));
            const finish = (error?: Error) => {
              clearTimeout(timer);
              child.stdout?.off('data',onData);
              child.off('error',finish);
              child.off('close',onClose);
              if (error) reject(error); else resolve();
            };
            child.stdout?.on('data',onData);
            child.once('error',finish);
            child.once('close',onClose);
          });
          await whileLocked();
        } else { child.stdout?.resume(); }
        expect(await exited,stderr).toBe(0);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      }
    }
    const indexImport = "import { openTopicIndex,syncTopicIndex } from './src/services/topic-search/index-store.js';";
    await runChild(`${indexImport} await syncTopicIndex(${directory});`);
    for (const operation of [
      `openTopicIndex(${directory},{ readOnly: true }).close();`,
      `await syncTopicIndex(${directory});`,
    ]) {
      await runChild(`
        import { openDatabaseSyncOrThrow } from './src/services/sqlite-compat.js';
        const db = openDatabaseSyncOrThrow(${JSON.stringify(topicIndexPath(dataDir))});
        db.exec('PRAGMA busy_timeout=5000; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE sync_meta SET last_sync_started_at=0 WHERE singleton=1; COMMIT');
        process.stdout.write('locked\\n');
        setTimeout(() => db.close(),3000);
      `,() => runChild(`${indexImport} ${operation}`));
    }
  },30_000);
});
