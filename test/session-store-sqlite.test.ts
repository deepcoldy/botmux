/**
 * 会话库 SQLite 引擎的专项回归（引擎替换 + JSON 净删除后）：
 *  - 首启确定性自动导入（含 closed 行、legacy sessions.json、幂等/重启不重复导入）
 *  - .db.tmp 原子出现（读者绝不见半成品；残留 tmp 被清理）
 *  - JSON 导入后原地冻结，且**不再是 store**：读者不看它，身份扫描不把它算成第二份
 *  - 未导入的 store 一律 fail-closed（owner:false 不建库；离线写不静默 no-op）
 *  - SQLite 能力探测报错路径（daemon 硬门；CLI 有 .db 硬报错；
 *    损坏 .db 不得收成「引擎不可用」）
 *
 * Run:  bunx vitest run test/session-store-sqlite.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'fs';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'path';
import { tmpdir } from 'os';

let tempDir: string;

vi.mock('../src/config.js', () => ({
  config: {
    session: {
      get dataDir() { return tempDir; },
    },
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockDeleteFrozenCards = vi.fn();
vi.mock('../src/services/frozen-card-store.js', () => ({
  deleteFrozenCards: (...args: any[]) => mockDeleteFrozenCards(...args),
}));

import { chatSessionAnsweredRootAtTopLevel } from '../src/core/reply-target.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import {
  __testOnly_setSqliteUnavailable,
  assertSqliteSupported,
  init,
  createSession,
  getSession,
  getSessionFresh,
  peekLoadedSessions,
  listSessions,
  closeSession,
  updateSession,
  findActiveSessionsByRoot,
  countActiveSessionsOnDisk,
  collectBotmuxSessionIdentities,
  loadAllSessionsSnapshot,
  applySessionCommandUnowned,
  readSessionRowFromDisk,
  readSessionRowCopiesAcrossStores,
  listActiveSessionIdsAcrossStores,
  listSessionsStrict,
  readSessionsByRoots,
  findActiveSessionIdByCliSessionId,
  findActiveSessionIdsByCliSessionId,
  SessionStoreUnavailableError,
  SessionStoreSqliteUnavailableError,
  SessionStoreUnmigratedError,
} from '../src/services/session-store.js';
import {
  readPersistedSessionRows,
  mutatePersistedSessionRow,
  seedPersistedSessionRows,
} from './helpers/session-store-disk.js';

function seedJson(name: string, rows: Record<string, unknown>): string {
  mkdirSync(tempDir, { recursive: true });
  const fp = join(tempDir, name);
  writeFileSync(fp, JSON.stringify(rows, null, 2));
  return fp;
}

function row(sessionId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId, chatId: 'oc_chat', rootMessageId: `om_${sessionId}`, title: sessionId,
    status: 'active', createdAt: '2026-01-01T00:00:00.000Z', ...extra,
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'session-store-sqlite-test-'));
  __testOnly_setSqliteUnavailable(false);
  mockDeleteFrozenCards.mockReset();
  init('test-app');
});

afterEach(() => {
  __testOnly_setSqliteUnavailable(false);
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─── 首启确定性自动导入 ──────────────────────────────────────────────────────

describe('first-start JSON import', () => {
  it('imports per-bot JSON rows — closed rows included — and freezes the JSON in place', () => {
    const jsonFp = seedJson('sessions-appA.json', {
      live: row('live'),
      done: row('done', { status: 'closed', closedAt: '2026-02-01T00:00:00.000Z' }),
      legacyCard: row('legacyCard', { pendingResponseCardId: 'om_old', pendingResponseCardState: 'open' }),
      broken: { ...row('broken'), chatId: 'oc_x', rootMessageId: 'oc_x' },
    });
    const jsonBefore = readFileSync(jsonFp, 'utf-8');

    init('appA');
    expect(getSession('live')?.status).toBe('active');
    // closed 行全量导入
    expect(getSession('done')?.status).toBe('closed');
    expect(getSession('done')?.closedAt).toBe('2026-02-01T00:00:00.000Z');
    // strip legacy 字段发生在导入期
    const imported = readPersistedSessionRows(tempDir, 'appA');
    expect(imported.legacyCard).not.toHaveProperty('pendingResponseCardId');
    expect(imported.legacyCard).not.toHaveProperty('pendingResponseCardState');
    // repairMissingChatScope 发生在导入期
    expect(imported.broken.scope).toBe('chat');
    // .db 落位后可由另一连接重新读取；导入临时库不能留下 basename
    // 仍为 `.tmp` 的日志 sidecar，否则 Bun 会把已提交内容留在孤儿日志中。
    const storeDir = join(tempDir, 'session-stores', 'appA');
    expect(existsSync(join(storeDir, 'sessions.db'))).toBe(true);
    expect(existsSync(join(storeDir, 'sessions.db.tmp-journal'))).toBe(false);
    expect(existsSync(join(storeDir, 'sessions.db.tmp-wal'))).toBe(false);
    expect(existsSync(join(storeDir, 'sessions.db.tmp-shm'))).toBe(false);
    expect(imported.live.title).toBe('live');
    expect(readFileSync(jsonFp, 'utf-8')).toBe(jsonBefore);
  });

  it('rescues only this bot’s larkAppId-tagged rows from the shared flat sessions.json', () => {
    // Builds 1.8.0–1.12.x (2026-03-13…20, before the 1.13.0 per-bot split)
    // wrote every row into the flat `sessions.json` WITH a larkAppId. A
    // deployment that jumps straight from one of those builds to a SQLite
    // release still gets its own rows imported once; sibling bots' rows and
    // untagged rows are abandoned.
    const legacyFp = seedJson('sessions.json', {
      a1: row('a1', { larkAppId: 'appA' }),
      a2: row('a2', { larkAppId: 'appA' }),
      otherBot: row('otherBot', { larkAppId: 'appZ' }),
      untagged: row('untagged'),
    });
    const legacyBefore = readFileSync(legacyFp, 'utf-8');
    expect(existsSync(join(tempDir, 'sessions-appA.json'))).toBe(false);

    init('appA');

    const ids = listSessions().map(s => s.sessionId).sort();
    expect(ids).toEqual(['a1', 'a2']);
    expect(getSession('otherBot')).toBeUndefined();
    expect(getSession('untagged')).toBeUndefined();
    // The per-bot store was built from the rescued rows.
    expect(existsSync(join(tempDir, 'session-stores', 'appA', 'sessions.db'))).toBe(true);
    expect(Object.keys(readPersistedSessionRows(tempDir, 'appA')).sort()).toEqual(['a1', 'a2']);
    // The shared legacy file is never rewritten/deleted — it stays frozen.
    expect(readFileSync(legacyFp, 'utf-8')).toBe(legacyBefore);
  });

  it('does not let an unrelated malformed flat sessions.json block this bot first start', () => {
    // The flat file is a SHARED foreign artifact: when this bot has no own
    // per-bot JSON, a corrupt legacy file must degrade to "no rescued rows",
    // never fail the whole first import (master threw here and built no .db,
    // letting one bot’s broken flat file take every bot’s first start hostage).
    const legacyFp = join(tempDir, 'sessions.json');
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(legacyFp, '{broken-legacy');

    init('appA');
    // Own first start still succeeds and builds an empty, writable store.
    expect(() => listSessionsStrict()).not.toThrow();
    const created = createSession('oc_fresh', 'om_fresh', 'Fresh');
    expect(created.status).toBe('active');
    expect(existsSync(join(tempDir, 'session-stores', 'appA', 'sessions.db'))).toBe(true);
    // The corrupt foreign file is left exactly as found.
    expect(readFileSync(legacyFp, 'utf-8')).toBe('{broken-legacy');
  });

  it('is idempotent: a restart with the frozen JSON still present must not re-import', () => {
    const jsonFp = seedJson('sessions-appA.json', { s1: row('s1') });
    init('appA');
    closeSession('s1');
    expect(getSession('s1')?.status).toBe('closed');

    // daemon 重启：.db 已存在，冻结 JSON 里的旧 active 行不得覆盖回来
    init('appA');
    expect(getSession('s1')?.status).toBe('closed');
    expect(JSON.parse(readFileSync(jsonFp, 'utf-8')).s1.status).toBe('active');
  });

  it('closeSession removes the session\'s skill manifest and runtime-skills snapshot (sibling sessions untouched)', () => {
    seedJson('sessions-appA.json', { s1: row('s1'), s2: row('s2') });
    init('appA');
    for (const sid of ['s1', 's2']) {
      mkdirSync(join(tempDir, 'skill-manifests'), { recursive: true });
      writeFileSync(join(tempDir, 'skill-manifests', `${sid}.json`), '{}');
      mkdirSync(join(tempDir, 'runtime-skills', sid, 'snapshot', 'deploy'), { recursive: true });
      writeFileSync(join(tempDir, 'runtime-skills', sid, 'snapshot', 'deploy', 'SKILL.md'), '# Deploy');
    }
    closeSession('s1');
    expect(existsSync(join(tempDir, 'skill-manifests', 's1.json'))).toBe(false);
    expect(existsSync(join(tempDir, 'runtime-skills', 's1'))).toBe(false);
    expect(existsSync(join(tempDir, 'skill-manifests', 's2.json'))).toBe(true);
    expect(existsSync(join(tempDir, 'runtime-skills', 's2', 'snapshot', 'deploy', 'SKILL.md'))).toBe(true);
  });

  it('publishes the store atomically: no .db.tmp survives, and stale tmp leftovers are replaced', () => {
    // 上次导入中途崩溃的残留 tmp（垃圾内容）不得阻塞、也不得泄漏进结果
    const storeDir = join(tempDir, 'session-stores', 'appA');
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, 'sessions.db.tmp'), 'garbage from a crashed import');
    seedJson('sessions-appA.json', { s1: row('s1') });

    init('appA');
    expect(getSession('s1')?.title).toBe('s1');
    expect(existsSync(join(storeDir, 'sessions.db'))).toBe(true);
    expect(existsSync(join(storeDir, 'sessions.db.tmp'))).toBe(false);
  });

  it('does not report a committed scheduled input as unsent when a subsequent read fails', async () => {
    const turnId = 'schedule:task0001:unsent';
    const prototype = process.versions.bun
      ? (await import('bun:sqlite' as string)).Database.prototype : DatabaseSync.prototype;
    const prepare = prototype.prepare;
    const spy = vi.spyOn(prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = prepare.call(this, sql);
      const get = statement.get.bind(statement);
      statement.get = (...args: unknown[]) => {
        const result = get(...args);
        if (args[0] === 's1' && result?.row && JSON.parse(result.row).lastCliInputTurnId === turnId) {
          throw new Error('read unavailable after commit');
        }
        return result;
      };
      return statement;
    });
    try {
      seedJson('sessions-appA.json', { s1: row('s1', { lastCliInputTurnId: 'om_done' }) });
      init('appA');
      const session = getSession('s1')!;
      session.lastCliInputTurnId = turnId;
      expect(() => updateSession(session)).not.toThrow();
      expect(getSession('s1')?.lastCliInputTurnId).toBe(turnId);
    } finally {
      spy.mockRestore();
      init('appA');
    }
    expect(getSession('s1')?.lastCliInputTurnId).toBe(turnId);
  });

  it('daemon writes after import go to the .db only — the frozen JSON never changes again', () => {
    const jsonFp = seedJson('sessions-appA.json', { s1: row('s1') });
    const jsonBefore = readFileSync(jsonFp, 'utf-8');
    init('appA');

    const s1 = getSession('s1')!;
    s1.title = 'renamed';
    updateSession(s1);
    createSession('oc_new', 'om_new', 'brand new');

    expect(readFileSync(jsonFp, 'utf-8')).toBe(jsonBefore);
    const rows = readPersistedSessionRows(tempDir, 'appA');
    expect(rows.s1.title).toBe('renamed');
    expect(Object.keys(rows)).toHaveLength(2);
  });

  it('publishes a SELF-CONTAINED store: no WAL sidecar may hold imported rows', () => {
    // The staging db is renamed as ONE file, so the rows have to be inside it
    // at rename time. Staging in WAL mode leaves them in `<db>.tmp-wal`, the
    // rename publishes a 4 KB header-only shell, and every later open fails
    // with "disk I/O error" — permanently, because `existsSync(db)` then keeps
    // the import from ever re-running. Engine-dependent (bun:sqlite does not
    // fold the sidecar back on close), so this Node-run assertion pins the
    // observable invariant: nothing of the staging db survives the publish.
    seedJson('sessions-appA.json', { s1: row('s1'), s2: row('s2', { status: 'closed' }) });
    init('appA');
    expect(listSessions()).toHaveLength(2);

    const storeDir = join(tempDir, 'session-stores', 'appA');
    expect(readdirSync(storeDir).filter(n => n.includes('.tmp'))).toEqual([]);

    // Reopen from scratch: a shell db would throw instead of yielding the rows.
    init('test-app');
    init('appA');
    expect(listSessionsStrict().map(s => s.sessionId).sort()).toEqual(['s1', 's2']);
  });

  it('a non-owning process does not bootstrap a .db and treats leftover JSON as unmigrated', () => {
    seedJson('sessions-appA.json', { s1: row('s1') });

    init('appA', { owner: false });
    expect(() => getSessionFresh('s1')).toThrow(SessionStoreUnavailableError);
    expect(() => listSessionsStrict()).toThrow(/尚未迁移到 SQLite|unmigrated|unavailable/i);
    expect(existsSync(join(tempDir, 'session-stores', 'appA', 'sessions.db'))).toBe(false);
    expect(JSON.parse(readFileSync(join(tempDir, 'sessions-appA.json'), 'utf-8')).s1.title).toBe('s1');

    init('appA');
    expect(getSession('s1')?.title).toBe('s1');
    expect(existsSync(join(tempDir, 'session-stores', 'appA', 'sessions.db'))).toBe(true);
  });
});

describe('non-owning session store access', () => {
  it('reads committed rows while another connection holds the WAL write transaction', () => {
    seedJson('sessions-appA.json', { s1: row('s1', { title: 'committed' }) });
    init('appA');
    expect(listSessionsStrict()).toHaveLength(1);
    init('appA', { owner: false });

    const writer = new DatabaseSync(join(tempDir, 'session-stores', 'appA', 'sessions.db'));
    try {
      writer.exec('BEGIN IMMEDIATE');
      writer.prepare('UPDATE sessions SET row = ? WHERE session_id = ?')
        .run(JSON.stringify(row('s1', { title: 'next' })), 's1');

      expect(getSessionFresh('s1')?.title).toBe('committed');
      expect(getSession('s1')?.title).toBe('committed');
      expect(peekLoadedSessions()).toBeUndefined();
      expect(listSessionsStrict().map(session => session.title)).toEqual(['committed']);

      writer.exec('COMMIT');
      expect(getSessionFresh('s1')?.title).toBe('next');
      expect(getSession('s1')?.title).toBe('next');
    } finally {
      writer.close();
    }
  });

  it('rejects writes from a worker even after reading an existing session', () => {
    seedJson('sessions-appA.json', { s1: row('s1') });
    init('appA');
    expect(listSessionsStrict()).toHaveLength(1);
    init('appA', { owner: false });

    const session = getSessionFresh('s1')!;
    expect(() => updateSession({ ...session, title: 'worker change' })).toThrow(SessionStoreUnavailableError);
    expect(() => createSession('oc_chat', 'om_new', 'worker session')).toThrow(SessionStoreUnavailableError);
    expect(getSessionFresh('s1')?.title).toBe('s1');
  });

  it('reads a contract-only db as empty instead of fataling when the sessions table is absent', () => {
    // SessionContractStore opens the SAME sessions.db and creates only contract
    // tables. A controller-first startup can land that file before the owning
    // daemon creates the `sessions` table; a read-only worker must treat that
    // as an empty store rather than crash with "no such table: sessions".
    new SessionContractStore(tempDir, 'appA').close();
    init('appA', { owner: false });

    expect(getSessionFresh('s1')).toBeUndefined();
    expect(getSession('s1')).toBeUndefined();
    expect(listSessionsStrict()).toEqual([]);
  });

  it('fails closed when the missing sessions table is a half-finished rename migration', () => {
    // A migration that renamed sessions -> sessions_backup keeps the rows. The
    // missing table must NOT be read as an empty contract-only store.
    seedJson('sessions-appA.json', { s1: row('s1', { title: 'kept' }) });
    init('appA');
    expect(listSessionsStrict()).toHaveLength(1);
    // Re-init closes the attached owner connection before the raw rename.
    init('appA');
    const dbPath = join(tempDir, 'session-stores', 'appA', 'sessions.db');
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('PRAGMA wal_checkpoint(FULL)');
      raw.exec('ALTER TABLE sessions RENAME TO sessions_backup');
      expect((raw.prepare('SELECT count(*) AS c FROM sessions_backup').get() as { c: number }).c).toBe(1);
    } finally {
      raw.close();
    }

    init('appA', { owner: false });
    expect(() => getSessionFresh('s1')).toThrow(SessionStoreUnavailableError);
    expect(() => getSession('s1')).toThrow(SessionStoreUnavailableError);
    expect(() => listSessionsStrict()).toThrow(SessionStoreUnavailableError);
  });

  it('fails closed when a sessions-less db has an unrelated schema', () => {
    mkdirSync(join(tempDir, 'session-stores', 'appA'), { recursive: true });
    const raw = new DatabaseSync(join(tempDir, 'session-stores', 'appA', 'sessions.db'));
    try {
      raw.exec('CREATE TABLE unrelated_something(id INTEGER PRIMARY KEY)');
    } finally {
      raw.close();
    }

    init('appA', { owner: false });
    expect(() => getSessionFresh('s1')).toThrow(SessionStoreUnavailableError);
    expect(() => listSessionsStrict()).toThrow(SessionStoreUnavailableError);
  });
});

// ─── 导入之后：冻结 JSON 不再是 store ───────────────────────────────────────

describe('the frozen import source is not a store', () => {
  it('readers ignore the frozen JSON entirely, and it is not a second identity copy', () => {
    // appA 已切 SQLite（daemon 已重启），冻结 JSON 里留着一份陈旧拷贝
    const jsonFp = seedJson('sessions-appA.json', {
      s1: row('s1', { title: 'stale json copy', larkAppId: 'appA' }),
    });
    init('appA');
    const fresh = getSession('s1')!;
    fresh.title = 'live db copy';
    updateSession(fresh);
    // 冻结 JSON 又多出一行只存在于 JSON 的行（导入后读者不再看 JSON）
    writeFileSync(jsonFp, JSON.stringify({
      s1: row('s1', { title: 'stale json copy', larkAppId: 'appA' }),
      ghost: row('ghost', { larkAppId: 'appA' }),
    }, null, 2));

    expect(readSessionRowFromDisk('s1', 'appA', tempDir)?.title).toBe('live db copy');
    expect(loadAllSessionsSnapshot({ dataDir: tempDir }).get('s1')?.title).toBe('live db copy');
    // 身份扫描：同一 store 的冻结 JSON 不算第二份拷贝（exactly-once 证明不被打破）
    expect(readSessionRowCopiesAcrossStores('s1', tempDir).matches).toHaveLength(1);
    // 冻结 JSON 独有的行不可见——读者一律以 .db 为准
    expect(loadAllSessionsSnapshot({ dataDir: tempDir }).has('ghost')).toBe(false);
    expect(countActiveSessionsOnDisk(tempDir)).toBe(1);
  });

  it('an imported peer store still composes with other imported ones', () => {
    seedPersistedSessionRows(tempDir, 'appOld', { o1: row('o1', { larkAppId: 'appOld' }) });
    init('appNew');
    const n1 = createSession('oc_chat', 'om_shared_root', 'new bot session');
    n1.larkAppId = 'appNew';
    updateSession(n1);
    mutatePersistedSessionRow(tempDir, 'appNew', n1.sessionId, (r) => { r.rootMessageId = 'om_o1'; });

    const snapshot = loadAllSessionsSnapshot({ dataDir: tempDir });
    expect(snapshot.get('o1')?.larkAppId).toBe('appOld');
    expect(snapshot.get(n1.sessionId)?.larkAppId).toBe('appNew');

    init('appThird');
    expect(findActiveSessionsByRoot('om_o1').map(s => s.sessionId).sort())
      .toEqual(['o1', n1.sessionId].sort());
    expect(countActiveSessionsOnDisk(tempDir)).toBe(2);
    const ids = collectBotmuxSessionIdentities(tempDir);
    expect(ids.has('o1')).toBe(true);
    expect(ids.has(n1.sessionId)).toBe(true);
  });

  it('getSessionFresh reads the committed .db state, not the process cache', () => {
    init('appA');
    const s = createSession('oc_chat', 'om_root', 'fresh probe');
    mutatePersistedSessionRow(tempDir, 'appA', s.sessionId, (r) => { r.title = 'external change'; });
    expect(getSessionFresh(s.sessionId)?.title).toBe('external change');
    expect(getSession(s.sessionId)?.title).toBe('fresh probe'); // 缓存语义不变
  });

  it('offline mutation hands mutate the FRESH .db row, never the caller snapshot', () => {
    seedJson('sessions-appA.json', { s1: row('s1', { larkAppId: 'appA' }) });
    init('appA');
    listSessions(); // 触发导入 → .db
    mutatePersistedSessionRow(tempDir, 'appA', 's1', (r) => { r.workerGeneration = 7; });

    const published = applySessionCommandUnowned(
      { sessionId: 's1', larkAppId: 'appA' },
      { type: 'close' },
      { dataDir: tempDir },
    );
    expect(published).toMatchObject({ outcome: 'applied', row: { status: 'closed', workerGeneration: 7 } });
  });

  it('offline mutation yields on SQLITE_BUSY instead of throwing', () => {
    // Another writer already holds BEGIN IMMEDIATE past busy_timeout. That is
    // the same "do not publish" outcome as a live occupancy lease — the CLI
    // must get undefined, not a database-is-locked stack. Daemon load() still
    // throws on the same contention (retryable, must not become empty cache).
    seedJson('sessions-appA.json', { s1: row('s1', { larkAppId: 'appA' }) });
    init('appA');
    listSessions();
    init('test-app');
    const dbPath = join(tempDir, 'session-stores', 'appA', 'sessions.db');
    const before = readPersistedSessionRows(tempDir, 'appA');
    const writer = new DatabaseSync(dbPath);
    writer.exec('PRAGMA busy_timeout = 3000');
    writer.exec('BEGIN IMMEDIATE');
    try {
      const t0 = Date.now();
      expect(applySessionCommandUnowned(
        { sessionId: 's1', larkAppId: 'appA' },
        { type: 'close' },
        { dataDir: tempDir },
      )).toEqual({ outcome: 'contended' });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(2500);
      expect(readPersistedSessionRows(tempDir, 'appA')).toEqual(before);
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }
    const published = applySessionCommandUnowned(
      { sessionId: 's1', larkAppId: 'appA' },
      { type: 'close' },
      { dataDir: tempDir },
    );
    expect(published).toMatchObject({ outcome: 'applied', row: { status: 'closed' } });
  }, 20_000);
});

// ─── cutover 竞态：daemon 首次 load × 在途离线写者 ───────────────────────────

describe('first-load serialization against an in-flight offline writer', () => {
  it('load blocks on a held BEGIN IMMEDIATE and reads the post-commit row (lost-update regression)', async () => {
    // 复现评审时序：离线 CLI 已通过双 abortIf 探测、持有 BEGIN IMMEDIATE 且改了
    // 行但未 commit；daemon 此刻首次 load。纯 SELECT 不被写事务排斥——若 load
    // 不进排他事务，会把 commit 前的旧行读进终身缓存，稍后的行写回覆盖 CLI 的
    // 提交。修复后 load 的排他读必须等 CLI commit，读到新值。
    seedJson('sessions-appA.json', { s1: row('s1', { larkAppId: 'appA' }) });
    init('appA');
    listSessions(); // 触发导入 → .db
    init('test-app');         // 释放连接，模拟 daemon 尚未启动
    const dbPath = join(tempDir, 'session-stores', 'appA', 'sessions.db');

    // 握手协议保证确定性：子进程持锁改行后发 HELD；父进程落下 loading 标记后
    // 立刻进入 load；子进程看到标记再等 300ms 才 COMMIT——父进程无论多慢都
    // 一定在锁被持有期间发起排他读。
    const loadingMarker = join(tempDir, 'race-parent-loading');
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(dbPath)});
      db.exec('PRAGMA busy_timeout = 3000');
      db.exec('BEGIN IMMEDIATE');
      const current = JSON.parse(db.prepare('SELECT row FROM sessions WHERE session_id = ?').get('s1').row);
      current.title = 'offline-cli-write';
      db.prepare('UPDATE sessions SET row = ? WHERE session_id = ?').run(JSON.stringify(current), 's1');
      process.stdout.write('HELD\\n'); // 已持写锁 + 已过双探测的时刻
      const tick = () => {
        if (!fs.existsSync(${JSON.stringify(loadingMarker)})) return setTimeout(tick, 50);
        setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300);
      };
      tick();
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('offline writer never signalled HELD')), 5000);
        child.stdout!.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('HELD')) { clearTimeout(timer); resolve(); }
        });
        child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`writer exited early (${code})`)); });
      });

      init('appA');
      writeFileSync(loadingMarker, '1');
      const t0 = Date.now();
      const loaded = getSession('s1'); // 首次 load：排他读必须等 COMMIT
      expect(loaded?.title).toBe('offline-cli-write');
      expect(Date.now() - t0).toBeGreaterThanOrEqual(200); // 确实等待了，而非读旧行
    } finally {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  });

  it('load does not swallow SQLITE_BUSY into an empty cache', async () => {
    // busy_timeout 耗尽后若收成 loadFailure + 空 Map，daemon 启动会走
    // listSessions() 把「锁等待超时」当成「没有会话」并跳过 restore。
    seedJson('sessions-appA.json', { s1: row('s1', { larkAppId: 'appA', title: 'must-survive-busy' }) });
    init('appA');
    listSessions();
    init('test-app');
    const dbPath = join(tempDir, 'session-stores', 'appA', 'sessions.db');
    const releaseMarker = join(tempDir, 'busy-release');
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(dbPath)});
      db.exec('PRAGMA busy_timeout = 3000');
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('HELD\\n');
      const tick = () => {
        if (!fs.existsSync(${JSON.stringify(releaseMarker)})) return setTimeout(tick, 50);
        db.exec('COMMIT');
        db.close();
      };
      tick();
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('writer never signalled HELD')), 5000);
        child.stdout!.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('HELD')) { clearTimeout(timer); resolve(); }
        });
        child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`writer exited early (${code})`)); });
      });

      init('appA');
      const t0 = Date.now();
      expect(() => listSessions()).toThrow(/database is locked|SQLITE_BUSY|SQLITE_LOCKED/i);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(2500);

      writeFileSync(releaseMarker, '1');
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('writer did not exit after release')), 5000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });

      const loaded = listSessions();
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.title).toBe('must-survive-busy');
    } finally {
      try { writeFileSync(releaseMarker, '1'); } catch { /* already written */ }
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }, 20_000);

  it('per-turn inThread 三态(false/true/缺失)完整穿过持久层往返', () => {
    // chatSessionAnsweredRootAtTopLevel 靠 `inThread === false` 与
    // `inThread === true` / 字段缺失(老行)三者的区别来判「顶层 @ 之后才被开成
    // 话题」——三个值的 target 都是 mode='plain'。任何一环把 false 与 undefined
    // 混同（比如序列化时按 falsy 丢字段），判据就会把老行误判成顶层、或把真话题
    // 里的回复平铺出去。所以往返要读**真正落盘的行**，而不是进程内缓存。
    init('appA', { owner: true });
    const s = createSession('oc_group', 'oc_group', 'title', 'group', 'chat');
    s.larkAppId = 'appA';
    s.turnReplyContexts = {
      om_top: { target: { mode: 'plain', chatId: 'oc_group' }, inThread: false },
      om_seed: { target: { mode: 'plain', chatId: 'oc_group' }, inThread: true },
      om_legacy: { target: { mode: 'plain', chatId: 'oc_group' } },
    };
    updateSession(s);

    const persisted = readPersistedSessionRows(tempDir, 'appA')[s.sessionId];
    expect(persisted.turnReplyContexts.om_top)
      .toEqual({ target: { mode: 'plain', chatId: 'oc_group' }, inThread: false });
    expect(persisted.turnReplyContexts.om_seed.inThread).toBe(true);
    expect(persisted.turnReplyContexts.om_legacy.inThread).toBeUndefined();

    // 判据跑在真正从盘上读回来的行上。
    expect(chatSessionAnsweredRootAtTopLevel(persisted, 'om_top')).toBe(true);
    expect(chatSessionAnsweredRootAtTopLevel(persisted, 'om_seed')).toBe(false);
    expect(chatSessionAnsweredRootAtTopLevel(persisted, 'om_legacy')).toBe(false);
  });
});

// ─── Node 能力探测 ───────────────────────────────────────────────────────────

describe('SQLite capability gate', () => {
  it('daemon startup probe fails with an actionable upgrade message', () => {
    __testOnly_setSqliteUnavailable(true);
    expect(() => assertSqliteSupported()).toThrow(SessionStoreSqliteUnavailableError);
    expect(() => assertSqliteSupported()).toThrow(/22\.13/);
    expect(() => assertSqliteSupported()).toThrow(/bun:sqlite/);
  });

  it('CLI paths fail hard when a .db exists but the SQLite engine is missing', () => {
    seedJson('sessions-appA.json', { s1: row('s1', { larkAppId: 'appA' }) });
    init('appA');
    listSessions(); // 首次访问触发导入 → .db
    init('test-app'); // 释放已 attach 的连接，模拟独立 CLI 进程
    __testOnly_setSqliteUnavailable(true);

    expect(() => readSessionRowFromDisk('s1', 'appA', tempDir)).toThrow(SessionStoreSqliteUnavailableError);
    expect(() => loadAllSessionsSnapshot({ dataDir: tempDir })).toThrow(SessionStoreSqliteUnavailableError);
    expect(() => readSessionRowCopiesAcrossStores('s1', tempDir)).toThrow(SessionStoreSqliteUnavailableError);
    expect(applySessionCommandUnowned(
      { sessionId: 's1', larkAppId: 'appA' },
      { type: 'close' },
      { dataDir: tempDir },
    )).toEqual({ outcome: 'owned', heldBy: 'store_unreadable' });
  });

  it('a corrupt .db is a skippable store, not a missing-engine error', () => {
    mkdirSync(join(tempDir, 'session-stores', 'appA'), { recursive: true });
    writeFileSync(join(tempDir, 'session-stores', 'appA', 'sessions.db'), 'this is not a database');
    // 另一个 bot 的 store 是可读的那份拷贝。
    seedPersistedSessionRows(tempDir, 'appB', { s1: row('s1', { title: 'other-bot' }) });

    expect(() => assertSqliteSupported()).not.toThrow();
    const copies = readSessionRowCopiesAcrossStores('s1', tempDir);
    expect(copies.matches).toHaveLength(1);
    expect(copies.unreadableStores).toBe(1);
    expect(copies.matches[0]?.title).toBe('other-bot');
  });
});

// ─── 跨 bot 共享树清扫的保护集合 ─────────────────────────────────────────────

describe('listActiveSessionIdsAcrossStores', () => {
  const noKnownBots = () => new Set<string>();

  function contractOnlyStore(appId: string): void {
    new SessionContractStore(tempDir, appId).close();
  }

  it('ignores an unregistered contract-only database while protecting valid abandoned sessions', () => {
    contractOnlyStore('old-contract-probe');
    seedPersistedSessionRows(tempDir, 'removed-bot', { old: row('old') });
    seedPersistedSessionRows(tempDir, 'appB', { current: row('current') });
    expect([...listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: () => new Set(['appB']) })].sort())
      .toEqual(['current', 'old']);
  });

  it('still fails closed when a configured bot has only contract tables', () => {
    contractOnlyStore('appA');
    expect(() => listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: () => new Set(['appA']) })).toThrow();
  });

  it('recognizes a complete legacy contract store without the later expression index', () => {
    contractOnlyStore('legacy-contract-probe');
    const db = new DatabaseSync(join(tempDir, 'session-stores', 'legacy-contract-probe', 'sessions.db'));
    db.exec('DROP INDEX contract_execution_turns');
    db.close();
    expect([...listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: noKnownBots })]).toEqual([]);
  });

  it('does not hide a user backup table whose name resembles a SQLite internal object', () => {
    contractOnlyStore('contract-probe');
    const db = new DatabaseSync(join(tempDir, 'session-stores', 'contract-probe', 'sessions.db'));
    db.exec('CREATE TABLE sqliteX_backup (session_id TEXT)');
    db.close();
    expect(() => listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: noKnownBots })).toThrow();
  });

  it('does not mistake a half-finished session-table migration for a contract-only store', () => {
    seedPersistedSessionRows(tempDir, 'removed-bot', { active: row('active') });
    contractOnlyStore('removed-bot');
    const db = new DatabaseSync(join(tempDir, 'session-stores', 'removed-bot', 'sessions.db'));
    db.exec('ALTER TABLE sessions RENAME TO sessions_backup');
    expect(db.prepare('SELECT count(*) AS n FROM sessions_backup').get()).toMatchObject({ n: 1 });
    db.close();
    expect(() => listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: noKnownBots })).toThrow();
  });

  it('unions the active rows of every bot store and leaves closed rows out', () => {
    seedPersistedSessionRows(tempDir, 'appA', {
      a1: row('a1'),
      aClosed: row('aClosed', { status: 'closed' }),
    });
    seedPersistedSessionRows(tempDir, 'appB', {
      b1: row('b1'),
      bClosed: row('bClosed', { status: 'closed' }),
    });

    expect([...listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: noKnownBots })].sort())
      .toEqual(['a1', 'b1']);
  });

  it('is empty before any store exists', () => {
    expect(listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: noKnownBots }).size).toBe(0);
  });

  it('throws when one store cannot be read instead of returning the rest', () => {
    seedPersistedSessionRows(tempDir, 'appB', { b1: row('b1') });
    mkdirSync(join(tempDir, 'session-stores', 'appA'), { recursive: true });
    writeFileSync(join(tempDir, 'session-stores', 'appA', 'sessions.db'), 'this is not a database');

    expect(() => listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: noKnownBots })).toThrow();
  });

  it('throws while a bot that still exists has not imported its JSON store', () => {
    seedPersistedSessionRows(tempDir, 'appB', { b1: row('b1') });
    seedJson('sessions-appA.json', { a1: row('a1') });

    expect(() => listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: () => new Set(['appA']) }))
      .toThrow(SessionStoreUnmigratedError);
  });

  it('ignores the leftover JSON store of a bot removed from this machine', () => {
    seedPersistedSessionRows(tempDir, 'appB', { b1: row('b1') });
    seedJson('sessions-gone.json', { g1: row('g1') });

    expect([...listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: () => new Set(['appB']) })])
      .toEqual(['b1']);
  });

  it('propagates a missing SQLite engine', () => {
    seedPersistedSessionRows(tempDir, 'appB', { b1: row('b1') });
    __testOnly_setSqliteUnavailable(true);

    expect(() => listActiveSessionIdsAcrossStores(tempDir, { knownAppIds: noKnownBots }))
      .toThrow(SessionStoreSqliteUnavailableError);
  });
});

describe('readSessionsByRoots (dispatch task-tree narrow read)', () => {
  const PROJECTION = ['sessionId', 'larkAppId', 'rootMessageId', 'status'] as const;
  const project = (sessions: Array<Record<string, unknown>>) =>
    Object.fromEntries(sessions
      .filter(s => typeof s.sessionId === 'string')
      .map(s => [s.sessionId, Object.fromEntries(PROJECTION.map(k => [k, s[k]]))]));

  it('equals the full snapshot restricted to the roots on tree fields, including app-id backfill for column-less rows', () => {
    // Two stores: active + closed, rows written WITHOUT larkAppId (as older
    // versions did), plus rows for roots outside the query set.
    seedPersistedSessionRows(tempDir, 'appA', {
      aActive: row('aActive', { rootMessageId: 'om_r1', larkAppId: undefined }),
      aClosed: row('aClosed', { rootMessageId: 'om_r1', status: 'closed', closedAt: '2026-02-01T00:00:00.000Z', larkAppId: undefined }),
      aTwo: row('aTwo', { rootMessageId: 'om_r2', larkAppId: undefined }),
      aOther: row('aOther', { rootMessageId: 'om_other', larkAppId: undefined }),
    });
    seedPersistedSessionRows(tempDir, 'appB', {
      bClosed: row('bClosed', { rootMessageId: 'om_r3', status: 'closed', closedAt: '2026-02-02T00:00:00.000Z' }),
      bOther: row('bOther', { rootMessageId: 'om_other' }),
    });
    const roots = new Set(['om_r1', 'om_r2', 'om_r3']);
    const narrow = project(readSessionsByRoots(roots, { dataDir: tempDir }));
    const snapshotSubset = project(
      [...loadAllSessionsSnapshot({ dataDir: tempDir }).values()]
        .filter(s => typeof s.rootMessageId === 'string' && roots.has(s.rootMessageId))
        .map(s => s as unknown as Record<string, unknown>),
    );
    expect(narrow).toEqual(snapshotSubset);
    expect(narrow).toEqual({
      aActive: { sessionId: 'aActive', larkAppId: 'appA', rootMessageId: 'om_r1', status: 'active' },
      aClosed: { sessionId: 'aClosed', larkAppId: 'appA', rootMessageId: 'om_r1', status: 'closed' },
      aTwo: { sessionId: 'aTwo', larkAppId: 'appA', rootMessageId: 'om_r2', status: 'active' },
      bClosed: { sessionId: 'bClosed', larkAppId: 'appB', rootMessageId: 'om_r3', status: 'closed' },
    });
  });

  it('backfills the owning app id for a column-less row served from its own live in-memory store', () => {
    // Seed before init so the row enters the in-memory map through
    // readOwnStoreAllRows (which only JSON.parses, no backfill).
    seedPersistedSessionRows(tempDir, 'appMem', {
      memChild: row('memChild', { rootMessageId: 'om_m', larkAppId: undefined }),
    });
    init('appMem');
    const [got] = readSessionsByRoots(new Set(['om_m']), { dataDir: tempDir });
    expect(got).toMatchObject({ sessionId: 'memChild', larkAppId: 'appMem', rootMessageId: 'om_m', status: 'active' });
  });

  it('returns nothing for an empty root set or unknown roots', () => {
    seedPersistedSessionRows(tempDir, 'appA', { a1: row('a1', { rootMessageId: 'om_r1' }) });
    expect(readSessionsByRoots(new Set(), { dataDir: tempDir })).toEqual([]);
    expect(readSessionsByRoots(new Set(['om_nope']), { dataDir: tempDir })).toEqual([]);
  });
});

describe('findActiveSessionIdByCliSessionId (doubao sbox reverse lookup)', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'propagates an unsearchable peer directory instead of ignoring its duplicate owner',
    () => {
      seedPersistedSessionRows(tempDir, 'appA', {
        s1: row('s1', { cliId: 'doubao', cliSessionId: '38450000000000001' }),
      });
      seedPersistedSessionRows(tempDir, 'appB', {
        s2: row('s2', { cliId: 'doubao', cliSessionId: '38450000000000001' }),
      });
      const peer = join(tempDir, 'session-stores', 'appB');
      chmodSync(peer, 0);
      try {
        expect(() => findActiveSessionIdByCliSessionId({
          cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir,
        })).toThrow();
      } finally {
        chmodSync(peer, 0o700);
      }
    },
  );

  it.skipIf(process.platform === 'win32').each(['directory', 'database'])(
    'propagates a dangling peer %s symlink instead of returning a partial inventory',
    (kind) => {
      seedPersistedSessionRows(tempDir, 'appA', {
        s1: row('s1', { cliId: 'doubao', cliSessionId: '38450000000000001' }),
      });
      const peer = join(tempDir, 'session-stores', 'appB');
      if (kind === 'database') mkdirSync(peer);
      symlinkSync(join(tempDir, 'missing'), kind === 'database' ? join(peer, 'sessions.db') : peer);
      expect(() => findActiveSessionIdByCliSessionId({
        cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir,
      })).toThrow();
    },
  );

  it('ignores a legitimate peer directory that has not created a database yet', () => {
    seedPersistedSessionRows(tempDir, 'appA', {
      s1: row('s1', { cliId: 'doubao', cliSessionId: '38450000000000001' }),
    });
    mkdirSync(join(tempDir, 'session-stores', 'appPending'));
    expect(findActiveSessionIdByCliSessionId({
      cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir,
    })).toBe('s1');
  });

  it('ignores a stray non-directory entry (e.g. a Finder .DS_Store) in every strict inventory', () => {
    seedPersistedSessionRows(tempDir, 'appA', {
      s1: row('s1', { cliId: 'doubao', cliSessionId: '38450000000000001' }),
    });
    writeFileSync(join(tempDir, 'session-stores', '.DS_Store'), 'finder metadata');
    expect(findActiveSessionIdByCliSessionId({
      cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir,
    })).toBe('s1');
    // The same strict listing backs the pre-existing fail-closed inventories.
    expect([...listActiveSessionIdsAcrossStores(tempDir)]).toEqual(['s1']);
    const copies = readSessionRowCopiesAcrossStores('s1', tempDir);
    expect(copies.matches.map(s => s.sessionId)).toEqual(['s1']);
    expect(copies.unreadableStores).toBe(0);
  });

  it('maps a native id back to its unique active botmux session across stores', () => {
    seedPersistedSessionRows(tempDir, 'appCaptureA', {
      s1: row('s1', { cliId: 'doubao', cliSessionId: '38450000000000001' }),
    });
    seedPersistedSessionRows(tempDir, 'appCaptureB', {
      s2: row('s2', { cliId: 'doubao', cliSessionId: '38450000000000002' }),
    });
    expect(findActiveSessionIdByCliSessionId({ cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir })).toBe('s1');
    expect(findActiveSessionIdsByCliSessionId({ cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir })).toEqual(['s1']);
    expect(findActiveSessionIdByCliSessionId({ cliId: 'doubao', cliSessionId: '38450000000000002', dataDir: tempDir })).toBe('s2');
  });

  it('does not match rows of another cliId even with the same native id', () => {
    seedPersistedSessionRows(tempDir, 'appCodex', {
      c1: row('c1', { cliId: 'codex', cliSessionId: '38450000000000001' }),
    });
    expect(findActiveSessionIdByCliSessionId({ cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir })).toBeUndefined();
  });

  it('fails closed when two active doubao sessions share the native id (misbinding)', () => {
    seedPersistedSessionRows(tempDir, 'appA', {
      s1: row('s1', { cliId: 'doubao', cliSessionId: '38450000000000001' }),
    });
    seedPersistedSessionRows(tempDir, 'appB', {
      s2: row('s2', { cliId: 'doubao', cliSessionId: '38450000000000001' }),
    });
    expect(findActiveSessionIdByCliSessionId({ cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir })).toBeUndefined();
    expect(findActiveSessionIdsByCliSessionId({
      cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir,
    }).sort()).toEqual(['s1', 's2']);
  });

  it('rejects an incomplete active inventory instead of silently dropping a malformed peer', () => {
    seedPersistedSessionRows(tempDir, 'appA', {
      s1: row('s1', { cliId: 'doubao', cliSessionId: '38450000000000001' }),
    });
    seedPersistedSessionRows(tempDir, 'appB', {
      s2: row('s2', { sessionId: null, cliId: 'doubao', cliSessionId: '38450000000000001' }),
    });

    expect(() => findActiveSessionIdByCliSessionId({
      cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir,
    })).toThrow(/malformed active session row/);
  });

  it('propagates an unreadable store directory instead of treating it as an empty inventory', () => {
    const dataDir = join(tempDir, 'unreadable-inventory');
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, 'session-stores'), 'not a directory');

    expect(() => findActiveSessionIdByCliSessionId({
      cliId: 'doubao', cliSessionId: '38450000000000001', dataDir,
    })).toThrow();
  });

  it('rejects duplicate active rows even when they contain the same botmux session id', () => {
    const shared = row('s1', { cliId: 'doubao', cliSessionId: '38450000000000001' });
    seedPersistedSessionRows(tempDir, 'appA', { s1: shared });
    seedPersistedSessionRows(tempDir, 'appB', { s1: shared });

    expect(findActiveSessionIdByCliSessionId({
      cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir,
    })).toBeUndefined();
    expect(findActiveSessionIdsByCliSessionId({
      cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir,
    })).toEqual(['s1', 's1']);
  });

  it('ignores closed rows and unknown or empty ids', () => {
    seedPersistedSessionRows(tempDir, 'appA', {
      closed1: row('closed1', { cliId: 'doubao', cliSessionId: '38450000000000001', status: 'closed' }),
    });
    expect(findActiveSessionIdByCliSessionId({ cliId: 'doubao', cliSessionId: '38450000000000001', dataDir: tempDir })).toBeUndefined();
    expect(findActiveSessionIdByCliSessionId({ cliId: 'doubao', cliSessionId: '99999999999999999', dataDir: tempDir })).toBeUndefined();
    expect(findActiveSessionIdByCliSessionId({ cliId: 'doubao', cliSessionId: '  ', dataDir: tempDir })).toBeUndefined();
  });
});


it('persists a monotonic ByteCloud strict fence across stale metadata and store reopen', () => {
  const session = createSession('oc_strict', 'om_strict', 'strict');
  const stale = { ...session };
  session.bytecloudBrokerStrict = true;
  session.bytecloudBrokerColdStart = true;
  updateSession(session);
  updateSession(stale);
  init('test-app');
  expect(getSessionFresh(session.sessionId)?.bytecloudBrokerStrict).toBe(true);
  expect(getSessionFresh(session.sessionId)?.bytecloudBrokerColdStart).toBe(true);
});
