import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { openTopicIndex, syncTopicIndex, topicIndexPath } from '../src/services/topic-search/index-store.js';
import { resolveTagAnchors, searchTopics, showTopic } from '../src/services/topic-search/query.js';
import * as sourceReaders from '../src/services/topic-search/sources.js';
import * as sqliteCompat from '../src/services/sqlite-compat.js';
import { createSession, init, updateSession, updateSessionTag } from '../src/services/session-store.js';
import { _resetGroupContextStoreForTest, upsertGroupContextMessage } from '../src/services/group-context-store.js';
import { OutputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import type { SessionTagState } from '../src/services/session-tag-config.js';

let dataDir: string;
let journal: OutputDeliveryJournal | undefined;

const bots = [
  { larkAppId: 'cli_perf_a', name: 'perf-a', brand: 'lark' as const },
  { larkAppId: 'cli_perf_b', name: 'perf-b', brand: 'feishu' as const },
];

beforeEach(() => {
  dataDir = mkdtempSync(join(homedir(), 'topic-perf-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
});

afterEach(() => {
  journal?.close();
  journal = undefined;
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

function writeQueue(anchor: string, rows: Array<{ id: string; text: string; time?: number; rootId?: string }>): void {
  mkdirSync(join(dataDir, 'queues'), { recursive: true });
  writeFileSync(
    join(dataDir, 'queues', `${anchor}.jsonl`),
    rows.map(row => JSON.stringify({
      messageId: row.id,
      content: row.text,
      createTime: row.time ?? 1000,
      senderType: 'user',
      senderId: 'ou_sender',
      ...(row.rootId ? { rootId: row.rootId } : {}),
    }) + '\n').join(''),
  );
}

function writeTurnSends(sessionId: string, rows: Array<{
  sessionId: string; messageId: string; previewText: string; sentAtMs: number; targetRootMessageId?: string;
}>): void {
  mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
  writeFileSync(
    join(dataDir, 'turn-sends', `${sessionId}.jsonl`),
    rows.map(row => JSON.stringify(row) + '\n').join(''),
  );
}

function createTopic(anchor: string, options: {
  app?: string; title?: string; closed?: boolean; activeAt?: number; tag?: string[];
} = {}) {
  const app = options.app ?? 'cli_perf_a';
  init(app);
  const session = createSession('oc_chat', anchor, options.title ?? `title ${anchor}`, 'group', 'thread');
  session.lastMessageAt = new Date(options.activeAt ?? 2000).toISOString();
  if (options.closed) session.status = 'closed';
  updateSession(session);
  if (options.tag) updateSessionTag(session.sessionId, () => tagState(options.tag));
  init('cli_detached', { owner: false });
  return session;
}

function explainDetails(db: sqliteCompat.DatabaseSyncLike, sql: string, params: unknown[] = []): string[] {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
    .map(row => z.object({ detail: z.string() }).parse(row).detail);
}

describe('topic-search schema v8 indexes, WAL NORMAL mode, and v7 migration', () => {
  it('configures WAL with synchronous=NORMAL and creates all v8 indexes on fresh open', () => {
    const db = openTopicIndex(dataDir);
    try {
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 8 });
      expect(db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
      // SQLite PRAGMA synchronous: 0=OFF, 1=NORMAL, 2=FULL, 3=EXTRA
      expect(db.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 1 });
      const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all()
        .map(row => z.object({ name: z.string() }).parse(row).name);
      for (const expectedIndex of [
        'ix_docs_message_id',
        'ix_docs_time_ms',
        'ix_docs_anchor_kind_time',
        'ix_entries_group_chat_id',
        'ix_entries_reanchor',
      ]) {
        expect(indexes, `missing index ${expectedIndex}`).toContain(expectedIndex);
      }
    } finally {
      db.close();
    }
  });

  it('migrates a v7 database in place to v8 idempotently without re-reading sources or losing data', async () => {
    createTopic('om_v7', { title: 'V7 标题', tag: ['proj', 'sub'] });
    writeQueue('om_v7', [{ id: 'om_v7_msg', text: '风险 AI 历史数据', time: 1500 }]);
    await syncTopicIndex(dataDir);

    // Downgrade to exact v7 state: drop v8 indexes and reset user_version=7.
    const downgraded = openTopicIndex(dataDir);
    try {
      downgraded.exec(`
        DROP INDEX IF EXISTS ix_docs_message_id;
        DROP INDEX IF EXISTS ix_docs_time_ms;
        DROP INDEX IF EXISTS ix_docs_anchor_kind_time;
        DROP INDEX IF EXISTS ix_entries_group_chat_id;
        DROP INDEX IF EXISTS ix_entries_reanchor;
        PRAGMA user_version=7;
      `);
    } finally {
      downgraded.close();
    }

    const enumSpy = vi.spyOn(sourceReaders, 'enumerateSources');
    const migrated = openTopicIndex(dataDir);
    try {
      expect(migrated.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 8 });
      expect(enumSpy).not.toHaveBeenCalled();
      expect(migrated.prepare('SELECT COUNT(*) AS n FROM docs').get()).toMatchObject({ n: 2 });
      expect(migrated.prepare('SELECT rowid FROM docs_short WHERE docs_short MATCH ?').all('wai')).toHaveLength(1);
      const indexes = migrated.prepare("SELECT name FROM sqlite_master WHERE type='index'").all()
        .map(row => z.object({ name: z.string() }).parse(row).name);
      expect(indexes).toContain('ix_docs_message_id');
      expect(indexes).toContain('ix_docs_time_ms');
      expect(indexes).toContain('ix_docs_anchor_kind_time');
      expect(indexes).toContain('ix_entries_group_chat_id');
      expect(indexes).toContain('ix_entries_reanchor');
    } finally {
      migrated.close();
    }

    // Reopening is idempotent.
    const reopened = openTopicIndex(dataDir);
    try {
      expect(reopened.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 8 });
    } finally {
      reopened.close();
    }

    // Queries immediately work via the migrated v8 index.
    expect(searchTopics(dataDir, { query: '风险 AI' }, bots).results.map(r => r.anchor)).toEqual(['om_v7']);
    expect(showTopic(dataDir, 'om_v7_msg', 50, bots)?.topic.anchor).toBe('om_v7');
  });
});

describe('EXPLAIN QUERY PLAN verification for v8 indexes and query rewrites', () => {
  it('uses the new covering and partial indexes across showTopic, time range, group chat lookup, reanchor, and exactTag', async () => {
    const sess = createTopic('om_plan_a', { tag: ['proj', 'sub'] });
    writeQueue('om_plan_a', [{ id: 'om_msg_plan', text: 'plan needle', time: 2000 }]);
    writeTurnSends(sess.sessionId, [{
      sessionId: sess.sessionId,
      messageId: 'om_reply_plan',
      previewText: 'reply needle',
      sentAtMs: 2500,
    }]);
    upsertGroupContextMessage('cli_perf_a', {
      messageId: 'om_gc_plan',
      chatId: 'oc_chat',
      rootId: 'om_plan_a',
      threadId: 'omt_plan',
      conversationScope: 'thread',
      senderId: 'ou_bot',
      senderType: 'bot',
      msgType: 'text',
      text: 'group bot needle',
      createTime: 3000,
      resourceRefs: [],
      sourceAppId: 'cli_perf_a',
    });
    await syncTopicIndex(dataDir);

    // 1. Intercept showTopic() and verify message_id lookup hits ix_docs_message_id.
    const originalOpen = sqliteCompat.openDatabaseSyncOrThrow;
    const executedPlans: Array<{ sql: string; details: string[] }> = [];
    const spy = vi.spyOn(sqliteCompat, 'openDatabaseSyncOrThrow').mockImplementation((path, options) => {
      const db = originalOpen(path, options);
      if (path !== topicIndexPath(dataDir) || !options?.readOnly) return db;
      return {
        exec: sql => db.exec(sql),
        close: () => db.close(),
        prepare: sql => {
          const stmt = db.prepare(sql);
          return {
            get: (...args: unknown[]) => {
              if (/WHERE message_id=/i.test(sql)) {
                executedPlans.push({ sql, details: explainDetails(db, sql, args) });
              }
              return stmt.get(...args);
            },
            all: (...args: unknown[]) => {
              if (/FROM topic_tags/i.test(sql)) {
                executedPlans.push({ sql, details: explainDetails(db, sql, args) });
              }
              return stmt.all(...args);
            },
            run: (...args: unknown[]) => stmt.run(...args),
          };
        },
      };
    });
    try {
      expect(showTopic(dataDir, 'om_msg_plan', 50, bots)?.topic.anchor).toBe('om_plan_a');
      expect(searchTopics(dataDir, { tag: 'proj/sub', exactTag: true }, bots).results.map(r => r.anchor)).toEqual(['om_plan_a']);
    } finally {
      spy.mockRestore();
    }

    const msgPlan = executedPlans.find(p => /WHERE message_id=/i.test(p.sql));
    expect(msgPlan).toBeDefined();
    expect(msgPlan!.details.some(d => d.includes('ix_docs_message_id'))).toBe(true);
    expect(msgPlan!.details.some(d => /SCAN docs\b/.test(d))).toBe(false);

    const exactTagPlan = executedPlans.find(p => /FROM topic_tags/i.test(p.sql));
    expect(exactTagPlan).toBeDefined();
    expect(exactTagPlan!.details.some(d => d.includes('ix_topic_tags_prefix'))).toBe(true);
    expect(exactTagPlan!.details.some(d => /SCAN topic_tags\b/.test(d))).toBe(false);

    // 2. Verify remaining index plans directly against the populated database.
    const db = openTopicIndex(dataDir, { readOnly: true });
    try {
      const timePlan = explainDetails(db, 'SELECT id FROM docs WHERE time_ms>=? AND time_ms<=? ORDER BY time_ms DESC,id', [1000, 4000]);
      expect(timePlan.some(d => d.includes('ix_docs_time_ms'))).toBe(true);

      const groupChatPlan = explainDetails(
        db,
        "SELECT id,source_key,message_id FROM entries WHERE source_path=? AND kind='group' AND json_extract(source_key,'$[0]')=? AND id>? ORDER BY id LIMIT 2000",
        ['group-context/cli_perf_a/group-context.db', 'oc_chat', 0],
      );
      expect(groupChatPlan.some(d => d.includes('ix_entries_group_chat_id'))).toBe(true);

      const reanchorSelectPlan = explainDetails(
        db,
        "SELECT DISTINCT session_id,anchor FROM entries WHERE kind IN ('reply','final') AND session_id IS NOT NULL AND anchor_explicit=0",
      );
      expect(reanchorSelectPlan.some(d => d.includes('ix_entries_reanchor'))).toBe(true);

      const reanchorUpdatePlan = explainDetails(
        db,
        "UPDATE entries SET anchor=? WHERE session_id=? AND kind IN ('reply','final') AND session_id IS NOT NULL AND anchor_explicit=0 AND anchor<>? RETURNING dedup_key",
        ['om_reanchored', sess.sessionId, 'om_reanchored'],
      );
      expect(reanchorUpdatePlan.some(d => d.includes('ix_entries_reanchor'))).toBe(true);

      const inboundAppsPlan = explainDetails(
        db,
        "SELECT DISTINCT source_path,lark_app_id FROM entries INDEXED BY ix_entries_inbound_app WHERE kind='inbound'",
      );
      expect(inboundAppsPlan.some(d => d.includes('COVERING INDEX ix_entries_inbound_app'))).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('batched summary() N+1 elimination and exact equivalence', () => {
  it('batches earliest-inbound and closed-reply probes into at most 2 queries for many topics with exact titles and notes', async () => {
    // 6 open topics with sessions (need 0 probes)
    for (let i = 0; i < 6; i++) {
      createTopic(`om_open_${i}`, { title: `open title ${i}`, activeAt: 10_000 + i });
      writeQueue(`om_open_${i}`, [{ id: `m_open_${i}`, text: `batchneedle open ${i}`, time: 1000 + i }]);
    }

    // 6 closed topics WITHOUT any replies -> must get replies_removed_on_close
    for (let i = 0; i < 6; i++) {
      createTopic(`om_closed_norep_${i}`, { title: `closed no reply ${i}`, closed: true, activeAt: 9_000 + i });
      writeQueue(`om_closed_norep_${i}`, [{ id: `m_cnr_${i}`, text: `batchneedle closed no reply ${i}`, time: 2000 + i }]);
    }

    // Closed topic with turn-sends reply -> must NOT get replies_removed_on_close
    const closedWithReply = createTopic('om_closed_reply', { title: 'closed with reply', closed: true, activeAt: 8_500 });
    writeQueue('om_closed_reply', [{ id: 'm_cr_in', text: 'batchneedle closed reply', time: 2500 }]);
    writeTurnSends(closedWithReply.sessionId, [{
      sessionId: closedWithReply.sessionId,
      messageId: 'm_cr_rep',
      previewText: 'bot reply text',
      sentAtMs: 2600,
    }]);

    // Closed topic with output-journal final -> must NOT get replies_removed_on_close
    const closedWithFinal = createTopic('om_closed_final', { title: 'closed with final', closed: true, activeAt: 8_400 });
    writeQueue('om_closed_final', [{ id: 'm_cf_in', text: 'batchneedle closed final', time: 2550 }]);
    journal = new OutputDeliveryJournal(dataDir, 'cli_perf_a');
    const snap = outputSnapshot('cli_perf_a', {
      type: 'final_output',
      sessionId: closedWithFinal.sessionId,
      turnId: 'turn_cf',
      lastUuid: 'uuid_cf',
      content: 'final delivered answer',
    }, 2650);
    journal.accept(snap, { kind: 'im', context: { target: { mode: 'thread', rootMessageId: 'om_closed_final' } }, chatId: 'oc_chat', chatType: 'group' });
    journal.claim(snap.id, 'owner');
    journal.complete(snap.id, 'owner', { status: 'delivered', messageId: 'm_cf_fin' });

    // Closed topic with group bot message -> must NOT get replies_removed_on_close
    createTopic('om_closed_group_bot', { title: 'closed group bot', closed: true, activeAt: 8_300 });
    writeQueue('om_closed_group_bot', [{ id: 'm_cgb_in', text: 'batchneedle closed group bot', time: 2560 }]);
    upsertGroupContextMessage('cli_perf_a', {
      messageId: 'm_cgb_bot',
      chatId: 'oc_chat',
      rootId: 'om_closed_group_bot',
      threadId: 'omt_cgb',
      conversationScope: 'thread',
      senderId: 'ou_bot',
      senderType: 'bot',
      msgType: 'text',
      text: 'bot group reply',
      createTime: 2660,
      resourceRefs: [],
      sourceAppId: 'cli_perf_a',
    });

    // Closed topic with ONLY group user message -> MUST get replies_removed_on_close
    createTopic('om_closed_group_user', { title: 'closed group user', closed: true, activeAt: 8_200 });
    writeQueue('om_closed_group_user', [{ id: 'm_cgu_in', text: 'batchneedle closed group user', time: 2570 }]);
    upsertGroupContextMessage('cli_perf_a', {
      messageId: 'm_cgu_user',
      chatId: 'oc_chat',
      rootId: 'om_closed_group_user',
      threadId: 'omt_cgu',
      conversationScope: 'thread',
      senderId: 'ou_user',
      senderType: 'user',
      msgType: 'text',
      text: 'user group follow-up',
      createTime: 2670,
      resourceRefs: [],
      sourceAppId: 'cli_perf_a',
    });

    // 4 orphan topics without sessions (earliest inbound text becomes title; meta_missing set)
    for (let i = 0; i < 4; i++) {
      writeQueue(`om_orphan_${i}`, [
        { id: `m_orph_${i}_late`, text: `later batchneedle ${i}`, time: 5000 + i },
        { id: `m_orph_${i}_early`, text: `earliest title ${i}`, time: 100 + i },
      ]);
    }
    // 1 orphan topic with ONLY a reply (no inbound doc) -> title falls back to anchor
    writeTurnSends('ghost_sess', [{
      sessionId: 'ghost_sess',
      messageId: 'm_ghost_rep',
      previewText: 'batchneedle ghost only reply',
      sentAtMs: 4000,
      targetRootMessageId: 'om_orphan_no_inbound',
    }]);

    await syncTopicIndex(dataDir);

    // Instrument read-only queries during searchTopics.
    const originalOpen = sqliteCompat.openDatabaseSyncOrThrow;
    const summaryProbeQueries: Array<{ sql: string; details: string[] }> = [];
    const spy = vi.spyOn(sqliteCompat, 'openDatabaseSyncOrThrow').mockImplementation((path, options) => {
      const db = originalOpen(path, options);
      if (path !== topicIndexPath(dataDir) || !options?.readOnly) return db;
      return {
        exec: sql => db.exec(sql),
        close: () => db.close(),
        prepare: sql => {
          const stmt = db.prepare(sql);
          const recordIfProbe = (args: unknown[]) => {
            if (!/FROM\s+topic_matches\b/i.test(sql)
              && (/kind='inbound'\s+ORDER BY/i.test(sql) || /kind IN \('reply','final'\)/i.test(sql))) {
              summaryProbeQueries.push({ sql, details: explainDetails(db, sql, args) });
            }
          };
          return {
            get: (...args: unknown[]) => { recordIfProbe(args); return stmt.get(...args); },
            all: (...args: unknown[]) => { recordIfProbe(args); return stmt.all(...args); },
            run: (...args: unknown[]) => stmt.run(...args),
          };
        },
      };
    });

    let res: ReturnType<typeof searchTopics>;
    try {
      res = searchTopics(dataDir, { query: 'batchneedle', limit: 30 }, bots);
    } finally {
      spy.mockRestore();
    }

    // 21 topics total: 6 open + 6 closed_norep + 4 special closed + 5 orphans.
    expect(res.results).toHaveLength(21);
    // Must execute AT MOST 2 summary probe SQL queries total (1 earliest + 1 closed-reply), NOT 15+ N+1 queries!
    expect(summaryProbeQueries).toHaveLength(2);
    for (const probe of summaryProbeQueries) {
      expect(probe.details.some(d => d.includes('ix_docs_anchor_kind_time'))).toBe(true);
    }

    const byAnchor = new Map(res.results.map(r => [r.anchor, r]));
    for (let i = 0; i < 6; i++) {
      expect(byAnchor.get(`om_open_${i}`)?.status).toBe('open');
      expect(byAnchor.get(`om_open_${i}`)?.notes).toEqual([]);
      expect(byAnchor.get(`om_closed_norep_${i}`)?.status).toBe('closed');
      expect(byAnchor.get(`om_closed_norep_${i}`)?.notes).toContain('replies_removed_on_close');
    }
    expect(byAnchor.get('om_closed_reply')?.notes).not.toContain('replies_removed_on_close');
    expect(byAnchor.get('om_closed_final')?.notes).not.toContain('replies_removed_on_close');
    expect(byAnchor.get('om_closed_group_bot')?.notes).not.toContain('replies_removed_on_close');
    expect(byAnchor.get('om_closed_group_user')?.notes).toContain('replies_removed_on_close');

    for (let i = 0; i < 4; i++) {
      const orphan = byAnchor.get(`om_orphan_${i}`);
      expect(orphan?.title).toBe(`earliest title ${i}`);
      expect(orphan?.notes).toContain('meta_missing');
    }
    expect(byAnchor.get('om_orphan_no_inbound')?.title).toBe('om_orphan_no_inbound');
    expect(byAnchor.get('om_orphan_no_inbound')?.notes).toContain('meta_missing');

    // When all matched topics are open with sessions, 0 summary probes run.
    summaryProbeQueries.length = 0;
    const spyOpenOnly = vi.spyOn(sqliteCompat, 'openDatabaseSyncOrThrow').mockImplementation((path, options) => {
      const db = originalOpen(path, options);
      if (path !== topicIndexPath(dataDir) || !options?.readOnly) return db;
      return {
        exec: sql => db.exec(sql),
        close: () => db.close(),
        prepare: sql => {
          const stmt = db.prepare(sql);
          const recordIfProbe = () => {
            if (!/FROM\s+topic_matches\b/i.test(sql)
              && (/kind='inbound'\s+ORDER BY/i.test(sql) || /kind IN \('reply','final'\)/i.test(sql))) {
              summaryProbeQueries.push({ sql, details: [] });
            }
          };
          return {
            get: (...args: unknown[]) => { recordIfProbe(); return stmt.get(...args); },
            all: (...args: unknown[]) => { recordIfProbe(); return stmt.all(...args); },
            run: (...args: unknown[]) => stmt.run(...args),
          };
        },
      };
    });
    try {
      const openOnly = searchTopics(dataDir, { query: 'open 0' }, bots);
      expect(openOnly.results.map(r => r.anchor)).toEqual(['om_open_0']);
      expect(summaryProbeQueries).toHaveLength(0);
    } finally {
      spyOpenOnly.mockRestore();
    }
  });
});

describe('resolveTagAnchors exactTag prefix index usage and correctness', () => {
  it('matches exact tags accurately across hierarchies, visibility filters, and live sessions without scanning topic_tags', async () => {
    const sRoot = createTopic('om_tag_root', { tag: ['proj'] });
    const sChild = createTopic('om_tag_child', { tag: ['proj', 'sub'] });
    const sLeaf = createTopic('om_tag_leaf', { tag: ['proj', 'sub', 'deep'] });
    const sOther = createTopic('om_tag_other', { tag: ['proj', 'other'] });
    await syncTopicIndex(dataDir);

    const db = openTopicIndex(dataDir, { readOnly: true });
    try {
      expect([...resolveTagAnchors(db, 'proj', false)].sort()).toEqual([
        'om_tag_child', 'om_tag_leaf', 'om_tag_other', 'om_tag_root',
      ]);
      expect([...resolveTagAnchors(db, 'proj', true)]).toEqual(['om_tag_root']);
      expect([...resolveTagAnchors(db, 'proj/sub', true)]).toEqual(['om_tag_child']);
      expect([...resolveTagAnchors(db, 'proj/sub/deep', true)]).toEqual(['om_tag_leaf']);
      expect([...resolveTagAnchors(db, 'proj/sub', false)].sort()).toEqual(['om_tag_child', 'om_tag_leaf']);

      // Visibility filter intersects correctly on exactTag.
      expect([...resolveTagAnchors(db, 'proj/sub', true, new Set([sRoot.sessionId, sLeaf.sessionId]))]).toEqual([]);
      expect([...resolveTagAnchors(db, 'proj/sub', true, new Set([sChild.sessionId]))]).toEqual(['om_tag_child']);

      // Live session overrides persisted tag (moves om_tag_other into exact proj/sub, clears om_tag_child).
      const liveMoved = { ...sOther, sessionTag: tagState(['proj', 'sub'], 2) };
      const liveCleared = { ...sChild, sessionTag: undefined };
      expect([...resolveTagAnchors(db, 'proj/sub', true, undefined, [liveMoved, liveCleared])]).toEqual(['om_tag_other']);
    } finally {
      db.close();
    }
  });
});

describe('refreshInboundRelations bulk refresh and reanchorEntries incremental correctness', () => {
  it('loads source_sessions in bulk and only updates queues whose relations or app ownership changed', async () => {
    const queueCount = 15;
    const sessionsByQueue = new Map<number, ReturnType<typeof createTopic>>();
    for (let i = 0; i < queueCount; i++) {
      const anchor = `om_q_${i}`;
      sessionsByQueue.set(i, createTopic(anchor, { app: 'cli_perf_a', title: `queue topic ${i}` }));
      writeQueue(anchor, [{ id: `m_q_${i}`, text: `relneedle queue ${i}`, time: 1000 + i }]);
    }
    await syncTopicIndex(dataDir);

    // Mutate only 3 things:
    // 1. Add a second session (app B) to queue 0
    const extraS0 = createTopic('om_q_0', { app: 'cli_perf_b', title: '' });
    // 2. Move queue 1's session to a different anchor (so queue 1 loses its session and app becomes null)
    const s1 = sessionsByQueue.get(1)!;
    init('cli_perf_a');
    s1.rootMessageId = 'om_q_1_moved';
    updateSession(s1);
    init('cli_detached', { owner: false });
    // 3. Delete queue 2 file completely (orphan source_sessions cleanup)
    rmSync(join(dataDir, 'queues', 'om_q_2.jsonl'));

    // Instrument SQL calls during incremental sync.
    const originalOpen = sqliteCompat.openDatabaseSyncOrThrow;
    let sourceSessionsSelectCount = 0;
    let sourceSessionsInsertCount = 0;
    let sourceSessionsDeleteCount = 0;
    let inboundAppUpdateCount = 0;
    const spy = vi.spyOn(sqliteCompat, 'openDatabaseSyncOrThrow').mockImplementation((path, options) => {
      const db = originalOpen(path, options);
      if (path !== topicIndexPath(dataDir) || options?.readOnly) return db;
      return {
        get isTransaction() { return db.isTransaction; },
        get inTransaction() { return db.inTransaction; },
        exec: sql => db.exec(sql),
        close: () => db.close(),
        prepare: sql => {
          const stmt = db.prepare(sql);
          return {
            get: (...args: unknown[]) => stmt.get(...args),
            all: (...args: unknown[]) => {
              if (/FROM\s+source_sessions\b/i.test(sql)) sourceSessionsSelectCount++;
              if (/UPDATE\s+entries\s+SET\s+lark_app_id=/i.test(sql)) inboundAppUpdateCount++;
              return stmt.all(...args);
            },
            run: (...args: unknown[]) => {
              if (/INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+source_sessions\b/i.test(sql)) sourceSessionsInsertCount++;
              if (/DELETE\s+FROM\s+source_sessions\b/i.test(sql)) sourceSessionsDeleteCount++;
              return stmt.run(...args);
            },
          };
        },
      };
    });

    try {
      await syncTopicIndex(dataDir);
    } finally {
      spy.mockRestore();
    }

    // Bulk load: only 1 SELECT from source_sessions instead of 15 per-queue SELECTs!
    expect(sourceSessionsSelectCount).toBe(1);
    // Only queue 0 gained 1 session; queue 1 lost 1 session; queue 2 was removed via removeSource.
    expect(sourceSessionsInsertCount).toBe(1);
    expect(sourceSessionsDeleteCount).toBeGreaterThanOrEqual(1);
    // Only queue 1's inbound lark_app_id changed (cli_perf_a -> null); the other 13 queues skipped UPDATE!
    expect(inboundAppUpdateCount).toBe(1);

    // Verify visibility and persisted state are 100% accurate.
    const visibleForExtra = searchTopics(dataDir, { query: 'relneedle queue 0' }, bots, {
      visibleSessionIds: new Set([extraS0.sessionId]),
    });
    expect(visibleForExtra.results.map(r => r.anchor)).toEqual(['om_q_0']);

    const db = openTopicIndex(dataDir, { readOnly: true });
    try {
      expect(db.prepare('SELECT lark_app_id FROM docs WHERE message_id=?').get('m_q_1'))
        .toMatchObject({ lark_app_id: null });
      expect(db.prepare('SELECT lark_app_id FROM docs WHERE message_id=?').get('m_q_5'))
        .toMatchObject({ lark_app_id: 'cli_perf_a' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_sessions WHERE source_path=?').get('queues/om_q_2.jsonl'))
        .toMatchObject({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('reanchors non-explicit reply entries while preserving explicit-anchor replies when a session anchor moves', async () => {
    const sess = createTopic('om_before_move', { title: 'movable topic' });
    writeTurnSends(sess.sessionId, [
      { sessionId: sess.sessionId, messageId: 'm_implicit', previewText: 'reanchor implicit needle', sentAtMs: 1000 },
      {
        sessionId: sess.sessionId,
        messageId: 'm_explicit',
        previewText: 'reanchor explicit needle',
        sentAtMs: 1100,
        targetRootMessageId: 'om_pinned_other',
      },
    ]);
    await syncTopicIndex(dataDir);

    expect(searchTopics(dataDir, { query: 'reanchor implicit' }, bots).results.map(r => r.anchor)).toEqual(['om_before_move']);
    expect(searchTopics(dataDir, { query: 'reanchor explicit' }, bots).results.map(r => r.anchor)).toEqual(['om_pinned_other']);

    // Move session anchor.
    init('cli_perf_a');
    sess.rootMessageId = 'om_after_move';
    updateSession(sess);
    init('cli_detached', { owner: false });

    await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir, { query: 'reanchor implicit' }, bots).results.map(r => r.anchor)).toEqual(['om_after_move']);
    expect(searchTopics(dataDir, { query: 'reanchor explicit' }, bots).results.map(r => r.anchor)).toEqual(['om_pinned_other']);
  });
});
