import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { SUPERAGENT_LIMITS } from '../src/core/superagent/model.js';
import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const IS_POSIX = process.platform !== 'win32';
const IS_ROOT = IS_POSIX && typeof process.getuid === 'function' && process.getuid() === 0;

const tempDirs: string[] = [];

function createTempDir(prefix = 'botmux-sa-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedV8Database(dbPath: string): void {
  const legacy = openDatabaseSyncOrThrow(dbPath);
  try {
    legacy.exec(`
      PRAGMA user_version = 8;
      CREATE TABLE sa_ticket_seq (
        router_app_id TEXT PRIMARY KEY,
        next_seq INTEGER NOT NULL
      );
      CREATE TABLE sa_tickets (
        router_app_id TEXT NOT NULL, ticket_id TEXT NOT NULL, seq INTEGER NOT NULL,
        title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
        origin_chat_id TEXT NOT NULL, origin_message_id TEXT, owner_open_id TEXT,
        worker_app_id TEXT, worker_chat_id TEXT, worker_thread_root TEXT, worker_thread_id TEXT,
        worker_session_id TEXT, working_dir TEXT, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, last_routed_at INTEGER NOT NULL,
        handback_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (router_app_id, ticket_id)
      );
      CREATE TABLE sa_subscriptions (
        sub_id INTEGER PRIMARY KEY AUTOINCREMENT,
        router_app_id TEXT NOT NULL, ticket_id TEXT NOT NULL, kind TEXT NOT NULL,
        chat_id TEXT NOT NULL, ref_id TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, unsubscribed_at INTEGER,
        UNIQUE (router_app_id, kind, chat_id, ref_id, ticket_id)
      );
      CREATE TABLE sa_routing_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT, router_app_id TEXT NOT NULL,
        source_chat_id TEXT NOT NULL, source_message_id TEXT NOT NULL, source_preview TEXT,
        parent_message_id TEXT, root_message_id TEXT, path TEXT NOT NULL, ticket_id TEXT,
        target_app_id TEXT, target_chat_id TEXT, target_thread_root TEXT, status TEXT NOT NULL,
        lease_owner TEXT, lease_attempt INTEGER NOT NULL DEFAULT 0, delivered_ticket_ids TEXT,
        handback_count INTEGER NOT NULL DEFAULT 0, detail TEXT, recovery_payload TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE (router_app_id, source_message_id)
      );
      CREATE TABLE sa_router_state (
        router_app_id TEXT PRIMARY KEY,
        home_chat_id TEXT, last_origin_chat_id TEXT, last_origin_message_id TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE sa_external_turns (
        request_id TEXT PRIMARY KEY, client_request_id TEXT, router_app_id TEXT NOT NULL,
        external_chat_id TEXT NOT NULL, external_thread_id TEXT NOT NULL, external_message_id TEXT,
        ticket_id TEXT, path TEXT NOT NULL, status TEXT NOT NULL,
        delivery_state TEXT NOT NULL DEFAULT 'accepted', delivery_attempts INTEGER NOT NULL DEFAULT 1,
        worker_turn_id TEXT, request_payload TEXT, reply_text TEXT, error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE sa_relay_receipts (
        router_app_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL, kind TEXT NOT NULL, global_message_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (router_app_id, session_id, turn_id)
      );
      INSERT INTO sa_ticket_seq (router_app_id, next_seq) VALUES ('cli_v8', 2);
      INSERT INTO sa_tickets (
        router_app_id, ticket_id, seq, title, status, origin_chat_id,
        worker_app_id, worker_session_id, created_at, updated_at, last_routed_at
      ) VALUES ('cli_v8', 'T-1', 1, '并发迁移旧工单', 'running', 'oc_g', 'cli_w', 'sess_v8', 10, 10, 10);
    `);
  } finally {
    legacy.close();
  }
}

function waitForChild(
  child: ReturnType<typeof spawnTsEvalWithRepoImports>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });
}

function waitForStdoutLine(
  child: ReturnType<typeof spawnTsEvalWithRepoImports>,
  marker: string,
  timeoutMs = 10_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for child marker "${marker}". stdout=${buf} stderr=${errBuf}`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk);
      if (buf.includes(marker)) {
        clearTimeout(timer);
        child.stdout?.off('data', onData);
        resolve();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', chunk => { errBuf += String(chunk); });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Child exited (${code}) before marker "${marker}". stdout=${buf} stderr=${errBuf}`));
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    // Ensure chmod 0o000 fixtures are removable during cleanup without stripping +x on directories.
    try {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink()) continue;
          chmodSync(full, st.isDirectory() ? 0o700 : 0o600);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SuperAgentStore 安全加固：路径、软链与伴生文件权限', () => {
  it('支持 :memory: 内存库正常初始化与读写', () => {
    const store = new SuperAgentStore(':memory:');
    try {
      const created = store.createTicket({
        routerAppId: 'cli_mem',
        title: '内存工单',
        originChatId: 'oc_mem',
        now: 1000,
      });
      expect(created.ticketId).toBe('T-1');
      expect(store.getTicket('cli_mem', 'T-1')?.title).toBe('内存工单');
    } finally {
      store.close();
    }
  });

  it('父目录为软链时 fail-closed 拒绝打开，不触碰目标目录', () => {
    if (!IS_POSIX) return;
    const root = createTempDir();
    const realTargetDir = join(root, 'real-target');
    mkdirSync(realTargetDir, { mode: 0o700 });
    const symlinkDir = join(root, 'symlink-data');
    symlinkSync(realTargetDir, symlinkDir);

    const dbPath = superAgentDbPath(symlinkDir);
    expect(() => new SuperAgentStore(dbPath)).toThrow(/symlink/i);
    expect(readdirSync(realTargetDir)).toEqual([]);
  });

  it('新建缺失父目录时收紧为 0700，且 db/-wal/-shm 均为 0600', () => {
    if (!IS_POSIX) return;
    const root = createTempDir();
    const nestedDir = join(root, 'private-data');
    const dbPath = superAgentDbPath(nestedDir);

    const store = new SuperAgentStore(dbPath);
    try {
      store.createTicket({
        routerAppId: 'cli_perm',
        title: '权限测试',
        originChatId: 'oc_perm',
        now: 1000,
      });
      expect(statSync(nestedDir).mode & 0o777).toBe(0o700);
      expect(lstatSync(dbPath).mode & 0o777).toBe(0o600);
      for (const suffix of ['-wal', '-shm']) {
        const companion = `${dbPath}${suffix}`;
        expect(existsSync(companion)).toBe(true);
        expect(lstatSync(companion).mode & 0o777).toBe(0o600);
      }
    } finally {
      store.close();
    }
  });

  it('重开已存在且权限过宽(0644)的 db/-wal/-shm 时全部收紧至 0600', () => {
    if (!IS_POSIX) return;
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);

    const holder = new SuperAgentStore(dbPath);
    try {
      holder.createTicket({
        routerAppId: 'cli_perm',
        title: '保活 WAL',
        originChatId: 'oc_perm',
        now: 1000,
      });
      chmodSync(dbPath, 0o644);
      chmodSync(`${dbPath}-wal`, 0o644);
      chmodSync(`${dbPath}-shm`, 0o644);
      expect(lstatSync(`${dbPath}-wal`).mode & 0o777).toBe(0o644);

      const second = new SuperAgentStore(dbPath);
      try {
        expect(lstatSync(dbPath).mode & 0o777).toBe(0o600);
        expect(lstatSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600);
        expect(lstatSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600);
      } finally {
        second.close();
      }
    } finally {
      holder.close();
    }
  });

  it.each(['', '-wal', '-shm', '-journal'] as const)(
    '拒绝打开软链路径（后缀 %s），既不打开也不穿透改写目标权限或内容',
    (suffix) => {
      if (!IS_POSIX) return;
      const dir = createTempDir();
      const victim = join(dir, 'victim.txt');
      writeFileSync(victim, 'sensitive-sentinel', 'utf8');
      chmodSync(victim, 0o644);

      const dbPath = superAgentDbPath(dir);
      symlinkSync(victim, `${dbPath}${suffix}`);

      expect(() => new SuperAgentStore(dbPath)).toThrow(/symlink/i);
      expect(readFileSync(victim, 'utf8')).toBe('sensitive-sentinel');
      expect(statSync(victim).mode & 0o777).toBe(0o644);
      expect(readdirSync(dir).filter(f => f.includes('.corrupt-'))).toEqual([]);
    },
  );

  it.each(['', '-wal', '-shm', '-journal'] as const)(
    '拒绝打开非普通文件目录（后缀 %s）且不误触发隔离',
    (suffix) => {
      const dir = createTempDir();
      const dbPath = superAgentDbPath(dir);
      mkdirSync(`${dbPath}${suffix}`);

      expect(() => new SuperAgentStore(dbPath)).toThrow(/non-regular/i);
      expect(readdirSync(dir).filter(f => f.includes('.corrupt-'))).toEqual([]);
    },
  );
});

describe('SuperAgentStore 安全加固：PRAGMA 锁顺序、原子迁移与版本回滚保护', () => {
  it('设置 WAL / journal_size_limit / foreign_keys 并补齐 idx_sa_tickets_worker_session', () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    const store = new SuperAgentStore(dbPath);
    try {
      store.createTicket({
        routerAppId: 'cli_idx',
        title: '索引测试',
        originChatId: 'oc_idx',
        workerAppId: 'cli_w',
        workerSessionId: 'sess_idx',
        now: 1000,
      });
    } finally {
      store.close();
    }

    const raw = openDatabaseSyncOrThrow(dbPath);
    try {
      const jm = raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      expect(jm.journal_mode.toLowerCase()).toBe('wal');

      const idx = raw
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_sa_tickets_worker_session'")
        .get() as { sql?: string } | undefined;
      expect(idx?.sql).toContain('worker_app_id');
      expect(idx?.sql).toContain('worker_session_id');

      const plan = raw
        .prepare('EXPLAIN QUERY PLAN SELECT * FROM sa_tickets WHERE worker_app_id = ? AND worker_session_id = ?')
        .all('cli_w', 'sess_idx') as Array<{ detail?: string }>;
      expect(plan.some(row => String(row.detail ?? '').includes('idx_sa_tickets_worker_session'))).toBe(true);
    } finally {
      raw.close();
    }
  });

  it('既有 v12 历史库缺失 idx_sa_tickets_worker_session 时打开后自动补齐索引', () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    const store = new SuperAgentStore(dbPath);
    store.close();

    const raw = openDatabaseSyncOrThrow(dbPath);
    try {
      raw.exec('DROP INDEX IF EXISTS idx_sa_tickets_worker_session;');
      const dropped = raw
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sa_tickets_worker_session'")
        .get();
      expect(dropped).toBeUndefined();
    } finally {
      raw.close();
    }

    const reopened = new SuperAgentStore(dbPath);
    reopened.close();

    const verify = openDatabaseSyncOrThrow(dbPath);
    try {
      const restored = verify
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sa_tickets_worker_session'")
        .get();
      expect(restored).toBeDefined();
    } finally {
      verify.close();
    }
  });

  it('拒绝打开 user_version > SCHEMA_VERSION 的高版本库，不隔离不降级且不泄漏句柄', () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    const future = openDatabaseSyncOrThrow(dbPath);
    try {
      future.exec(`
        CREATE TABLE sentinel (id INTEGER PRIMARY KEY, val TEXT);
        INSERT INTO sentinel (id, val) VALUES (1, 'keep-future-data');
        PRAGMA user_version = 99;
      `);
    } finally {
      future.close();
    }

    expect(() => new SuperAgentStore(dbPath)).toThrow(/version 99|newer than supported/i);
    expect(readdirSync(dir).filter(f => f.includes('.corrupt-'))).toEqual([]);

    // 验证失败构造已关闭句柄（可立即独占加锁）且原数据与版本号完整保留
    const check = openDatabaseSyncOrThrow(dbPath);
    try {
      check.exec('BEGIN EXCLUSIVE');
      const ver = check.prepare('PRAGMA user_version').get() as { user_version: number };
      const row = check.prepare('SELECT val FROM sentinel WHERE id = 1').get() as { val: string };
      check.exec('COMMIT');
      expect(ver.user_version).toBe(99);
      expect(row.val).toBe('keep-future-data');
    } finally {
      check.close();
    }
  });

  it('busy_timeout 前置于 quick_check 与 WAL 切换：短暂独占锁释放后可平滑打开', async () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    // 先创建一个回滚日志模式库，让构造流程真正执行 WAL 切换与建表
    const seed = openDatabaseSyncOrThrow(dbPath);
    try {
      seed.exec('PRAGMA journal_mode = DELETE; CREATE TABLE warm (id INTEGER);');
    } finally {
      seed.close();
    }

    const holderScript = `
      import { openDatabaseSyncOrThrow } from './src/services/sqlite-compat.js';
      const db = openDatabaseSyncOrThrow(${JSON.stringify(dbPath)});
      db.exec('BEGIN EXCLUSIVE');
      process.stdout.write('LOCKED\\n');
      await new Promise(r => setTimeout(r, 350));
      db.exec('COMMIT');
      db.close();
    `;
    const child = spawnTsEvalWithRepoImports(holderScript, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForStdoutLine(child, 'LOCKED');

    const store = new SuperAgentStore(dbPath);
    try {
      const t = store.createTicket({
        routerAppId: 'cli_busy_ok',
        title: '锁释放后成功建单',
        originChatId: 'oc_busy',
        now: 1000,
      });
      expect(t.ticketId).toBe('T-1');
    } finally {
      store.close();
    }
    const exit = await waitForChild(child);
    expect(exit.code).toBe(0);
  }, 20_000);

  it('多进程并发迁移 v8 历史库至 v12：全部成功且无 duplicate column name 冲突', async () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    seedV8Database(dbPath);

    const workerScript = `
      import { SuperAgentStore } from './src/core/superagent/store.js';
      const store = new SuperAgentStore(${JSON.stringify(dbPath)});
      try {
        const legacy = store.getTicket('cli_v8', 'T-1');
        if (!legacy || legacy.title !== '并发迁移旧工单') {
          throw new Error('missing legacy ticket');
        }
        const created = store.createTicket({
          routerAppId: 'cli_v8',
          title: 'worker-' + process.pid,
          originChatId: 'oc_g',
        });
        process.stdout.write(created.ticketId + '\\n');
      } finally {
        store.close();
      }
    `;

    const children = Array.from({ length: 4 }, () =>
      spawnTsEvalWithRepoImports(workerScript, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] }),
    );
    const results = await Promise.all(children.map(waitForChild));
    for (const res of results) {
      expect(res.code, `stderr=${res.stderr}`).toBe(0);
    }

    const verify = new SuperAgentStore(dbPath);
    try {
      expect(verify.getTicket('cli_v8', 'T-1')?.title).toBe('并发迁移旧工单');
      expect(verify.listTickets('cli_v8', { activeOnly: false, limit: 20 })).toHaveLength(5);
      expect(verify.findTicketByWorkerSession('cli_w', 'sess_v8')?.ticketId).toBe('T-1');
    } finally {
      verify.close();
    }
  }, 30_000);
});

describe('SuperAgentStore 安全加固：损坏检测与原子锁隔离自愈', () => {
  it('SQLITE_NOTADB 损坏库连同非软链伴生文件原子隔离为 .corrupt-<ts>-<pid> 并重建 0600 干净库', () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    const corruptPayload = 'this-is-definitely-not-a-sqlite-database-file';
    writeFileSync(dbPath, corruptPayload, 'utf8');
    writeFileSync(`${dbPath}-wal`, 'stale-wal-bytes', 'utf8');
    writeFileSync(`${dbPath}-shm`, 'stale-shm-bytes', 'utf8');
    writeFileSync(`${dbPath}-journal`, 'stale-journal-bytes', 'utf8');

    const store = new SuperAgentStore(dbPath);
    try {
      const created = store.createTicket({
        routerAppId: 'cli_rec',
        title: '自愈后首单',
        originChatId: 'oc_rec',
        now: 1000,
      });
      expect(created.ticketId).toBe('T-1');
      if (IS_POSIX) {
        expect(lstatSync(dbPath).mode & 0o777).toBe(0o600);
        expect(lstatSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600);
        expect(lstatSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600);
      }
      // 伴生旧内容绝不能残留在重建后的活跃路径上
      expect(existsSync(`${dbPath}-journal`)).toBe(false);
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).not.toBe('stale-wal-bytes');
    } finally {
      store.close();
    }

    const entries = readdirSync(dir);
    const corruptMain = entries.find(name => /^superagent\.sqlite\.corrupt-\d+-\d+$/.test(name));
    expect(corruptMain).toBeDefined();
    expect(readFileSync(join(dir, corruptMain!), 'utf8')).toBe(corruptPayload);
    // bun:sqlite 在 NOTADB 失败后不自动清理 -wal/-shm，验证隔离逻辑将其一并归档（node:sqlite 在 close 时由引擎自行清理）
    if (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
      expect(entries.some(name => /^superagent\.sqlite-wal\.corrupt-\d+-\d+$/.test(name))).toBe(true);
      expect(entries.some(name => /^superagent\.sqlite-shm\.corrupt-\d+-\d+$/.test(name))).toBe(true);
    }
    expect(existsSync(`${dbPath}.recover.lock`)).toBe(false);
  });

  it('SQLite B-Tree 页内损坏（quick_check 失败）触发隔离并恢复可用库', () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);

    const healthy = new SuperAgentStore(dbPath);
    for (let i = 0; i < 30; i += 1) {
      healthy.createTicket({
        routerAppId: 'cli_corrupt',
        title: `工单 ${i} ${'x'.repeat(80)}`,
        summary: 'y'.repeat(200),
        originChatId: 'oc_c',
        now: 1000 + i,
      });
    }
    healthy.close();

    // 保留合法的 100 字节 WAL 模式 SQLite 头，破坏后续 B-Tree 数据页触发 quick_check(1) 非 ok / SQLITE_CORRUPT
    const bytes = readFileSync(dbPath);
    expect(bytes.length).toBeGreaterThan(8192);
    const corrupted = Buffer.from(bytes);
    corrupted.fill(0xff, 4096, 8192);
    writeFileSync(dbPath, corrupted);

    const recovered = new SuperAgentStore(dbPath);
    try {
      const fresh = recovered.createTicket({
        routerAppId: 'cli_corrupt',
        title: '页损坏自愈',
        originChatId: 'oc_c',
        now: 5000,
      });
      expect(fresh.ticketId).toBe('T-1');
      if (IS_POSIX) {
        expect(lstatSync(dbPath).mode & 0o777).toBe(0o600);
        expect(lstatSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600);
        expect(lstatSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600);
      }
    } finally {
      recovered.close();
    }

    const entries = readdirSync(dir);
    expect(entries.some(name => /^superagent\.sqlite\.corrupt-\d+-\d+$/.test(name))).toBe(true);
    expect(existsSync(`${dbPath}.recover.lock`)).toBe(false);
  });

  it('过期 .recover.lock 被自动清理后可正常自愈并移除锁文件', () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    writeFileSync(dbPath, 'corrupt-db-payload', 'utf8');

    const lockPath = `${dbPath}.recover.lock`;
    writeFileSync(lockPath, '999999\n', 'utf8');
    const past = new Date(Date.now() - 120_000);
    utimesSync(lockPath, past, past);

    const store = new SuperAgentStore(dbPath);
    try {
      expect(store.createTicket({
        routerAppId: 'cli_stale_lock',
        title: '过期锁自愈',
        originChatId: 'oc_sl',
        now: 1000,
      }).ticketId).toBe('T-1');
    } finally {
      store.close();
    }
    expect(existsSync(lockPath)).toBe(false);
    expect(readdirSync(dir).some(name => /^superagent\.sqlite\.corrupt-\d+-\d+$/.test(name))).toBe(true);
  });

  it('.recover.lock 为软链时拒绝跟随与删除，不破坏目标文件', () => {
    if (!IS_POSIX) return;
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    writeFileSync(dbPath, 'corrupt-db-payload', 'utf8');

    const victim = join(dir, 'lock-victim.txt');
    writeFileSync(victim, 'do-not-touch', 'utf8');
    const lockPath = `${dbPath}.recover.lock`;
    symlinkSync(victim, lockPath);

    expect(() => new SuperAgentStore(dbPath)).toThrow(/symlink|recovery lock/i);
    expect(existsSync(victim)).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('do-not-touch');
    expect(lstatSync(lockPath).isSymbolicLink()).toBe(true);
    expect(readdirSync(dir).filter(f => f.includes('.corrupt-'))).toEqual([]);
  });

  it('SQLITE_BUSY 锁超时直接抛出且绝不误隔离健康库', async () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    const seed = new SuperAgentStore(dbPath);
    seed.createTicket({
      routerAppId: 'cli_keep',
      title: '绝不能被误隔离',
      originChatId: 'oc_keep',
      now: 1000,
    });
    seed.close();

    const blockerScript = `
      import { openDatabaseSyncOrThrow } from './src/services/sqlite-compat.js';
      const db = openDatabaseSyncOrThrow(${JSON.stringify(dbPath)});
      db.exec('BEGIN EXCLUSIVE');
      process.stdout.write('BLOCKED\\n');
      await new Promise(r => setTimeout(r, 900));
      db.exec('COMMIT');
      db.close();
    `;
    const child = spawnTsEvalWithRepoImports(blockerScript, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForStdoutLine(child, 'BLOCKED');

    expect(() => new SuperAgentStore(dbPath, { busyTimeoutMs: 120 })).toThrow(/locked|busy|SQLITE_BUSY/i);
    expect(readdirSync(dir).filter(f => f.includes('.corrupt-'))).toEqual([]);

    const exit = await waitForChild(child);
    expect(exit.code).toBe(0);

    const verify = new SuperAgentStore(dbPath);
    try {
      expect(verify.getTicket('cli_keep', 'T-1')?.title).toBe('绝不能被误隔离');
    } finally {
      verify.close();
    }
  }, 20_000);

  it('EACCES 无权限文件直接抛出且绝不误隔离或擅改原权限', () => {
    if (!IS_POSIX || IS_ROOT) return;
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    const seed = new SuperAgentStore(dbPath);
    seed.createTicket({
      routerAppId: 'cli_perm_err',
      title: '无权限保护',
      originChatId: 'oc_pe',
      now: 1000,
    });
    seed.close();

    chmodSync(dbPath, 0o000);
    expect(() => new SuperAgentStore(dbPath)).toThrow();
    expect(readdirSync(dir).filter(f => f.includes('.corrupt-'))).toEqual([]);
    expect(lstatSync(dbPath).mode & 0o777).toBe(0o000);

    chmodSync(dbPath, 0o600);
    const verify = new SuperAgentStore(dbPath);
    try {
      expect(verify.getTicket('cli_perm_err', 'T-1')?.title).toBe('无权限保护');
    } finally {
      verify.close();
    }
  });

  it('多进程并发打开同一损坏库时仅隔离一次，不发生并发二次隔离', async () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    writeFileSync(dbPath, 'shared-corrupt-sqlite-bytes', 'utf8');

    const workerScript = `
      import { SuperAgentStore } from './src/core/superagent/store.js';
      const store = new SuperAgentStore(${JSON.stringify(dbPath)});
      try {
        const ticket = store.createTicket({
          routerAppId: 'cli_race',
          title: 'pid-' + process.pid,
          originChatId: 'oc_race',
        });
        process.stdout.write(ticket.ticketId + '\\n');
      } finally {
        store.close();
      }
    `;

    const children = Array.from({ length: 3 }, () =>
      spawnTsEvalWithRepoImports(workerScript, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] }),
    );
    const results = await Promise.all(children.map(waitForChild));
    for (const res of results) {
      expect(res.code, `stderr=${res.stderr}`).toBe(0);
    }

    const corruptMainFiles = readdirSync(dir).filter(name => /^superagent\.sqlite\.corrupt-\d+-\d+/.test(name));
    expect(corruptMainFiles).toHaveLength(1);
    expect(existsSync(`${dbPath}.recover.lock`)).toBe(false);

    const verify = new SuperAgentStore(dbPath);
    try {
      // 3 个进程写入的工单必须全部保留在同一份新库内，证明没有二次隔离覆盖首进程的新库
      expect(verify.listTickets('cli_race', { activeOnly: false, limit: 10 })).toHaveLength(3);
    } finally {
      verify.close();
    }
  }, 30_000);
});

describe('SuperAgentStore 安全加固：磁盘与内存边界收敛', () => {
  it('settleExternalTurn(completed) 与 settlePendingExternalTurnsForTicket 清空 request_payload', () => {
    const dir = createTempDir();
    const store = new SuperAgentStore(superAgentDbPath(dir));
    try {
      const ticket = store.createTicket({
        routerAppId: 'cli_r',
        title: '外部回合清理',
        originChatId: 'oc_r',
        now: 1000,
      });

      // 1) settleExternalTurn: failed 保留 payload，completed 置 NULL
      store.createExternalTurn({
        requestId: 'req_1',
        routerAppId: 'cli_r',
        externalChatId: 'ec',
        externalThreadId: 'et1',
        path: 'router_eval',
        requestPayload: '{"secret":"payload-1"}',
        now: 1100,
      });
      store.settleExternalTurn('cli_r', 'req_1', 'failed', { error: 'temp', now: 1200 });
      expect(store.getExternalTurnRequestPayload('cli_r', 'req_1')).toBe('{"secret":"payload-1"}');

      store.settleExternalTurn('cli_r', 'req_1', 'completed', { replyText: 'ok', now: 1300 });
      expect(store.getExternalTurnRequestPayload('cli_r', 'req_1')).toBeUndefined();

      // 2) settlePendingExternalTurnsForTicket: 批量结算同时置 request_payload = NULL
      store.createExternalTurn({
        requestId: 'req_2',
        routerAppId: 'cli_r',
        externalChatId: 'ec',
        externalThreadId: 'et2',
        ticketId: ticket.ticketId,
        path: 'passthrough_tag',
        workerTurnId: 'wt_clean',
        requestPayload: '{"secret":"payload-2"}',
        now: 1400,
      });
      expect(store.getExternalTurnRequestPayload('cli_r', 'req_2')).toBe('{"secret":"payload-2"}');
      const settledCount = store.settlePendingExternalTurnsForTicket('cli_r', ticket.ticketId, 'done', 'wt_clean', 1500);
      expect(settledCount).toBe(1);
      expect(store.getExternalTurnRequestPayload('cli_r', 'req_2')).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('settleRoutingEvent(delivered/handback) 与 settleHandbackIfAdmitted 清空 recovery_payload', () => {
    const dir = createTempDir();
    const dbPath = superAgentDbPath(dir);
    const store = new SuperAgentStore(dbPath);
    try {
      for (const msgId of ['om_delivered', 'om_handback', 'om_failed', 'om_handback_admitted']) {
        store.claimRoutingEvent({
          routerAppId: 'cli_r',
          sourceChatId: 'oc_r',
          sourceMessageId: msgId,
          path: msgId === 'om_handback_admitted' ? 'handback' : 'router_eval',
          recoveryPayload: `{"msg":"${msgId}"}`,
          now: 1000,
        });
      }

      store.settleRoutingEvent('cli_r', 'om_delivered', 'delivered', { now: 1100 });
      store.settleRoutingEvent('cli_r', 'om_handback', 'handback', { now: 1200 });
      store.settleRoutingEvent('cli_r', 'om_failed', 'failed', { detail: 'retryable', now: 1300 });
      store.settleHandbackIfAdmitted('cli_r', 'om_handback_admitted', 1000, 1400);
    } finally {
      store.close();
    }

    const raw = openDatabaseSyncOrThrow(dbPath);
    try {
      const readPayload = (msgId: string) =>
        (raw.prepare('SELECT recovery_payload FROM sa_routing_events WHERE router_app_id = ? AND source_message_id = ?')
          .get('cli_r', msgId) as { recovery_payload: string | null } | undefined)?.recovery_payload;
      expect(readPayload('om_delivered')).toBeNull();
      expect(readPayload('om_handback')).toBeNull();
      expect(readPayload('om_handback_admitted')).toBeNull();
      expect(readPayload('om_failed')).toBe('{"msg":"om_failed"}');
    } finally {
      raw.close();
    }
  });

  it('applyRelayForTurn 与 failTicketTurnIfCurrent 写入 summary 前强制截断至 maxSummaryChars', () => {
    const store = new SuperAgentStore(':memory:');
    try {
      const ticket = store.createTicket({
        routerAppId: 'cli_r',
        title: '摘要截断',
        originChatId: 'oc_r',
        now: 1000,
      });
      const turn1 = store.beginTicketTurn('cli_r', ticket.ticketId, 'wt_1')!;
      const hugeSummary = 'A'.repeat(SUPERAGENT_LIMITS.maxSummaryChars + 500);

      const relayed = store.applyRelayForTurn('cli_r', ticket.ticketId, {
        workerTurnId: turn1.activeWorkerTurnId,
        status: 'running',
        summary: hugeSummary,
        now: 1100,
      });
      expect(relayed?.stale).toBe(false);
      expect(relayed?.ticket.summary.length).toBe(SUPERAGENT_LIMITS.maxSummaryChars);
      expect(relayed?.ticket.summary.endsWith('…')).toBe(true);

      const failed = store.failTicketTurnIfCurrent(
        'cli_r',
        ticket.ticketId,
        turn1.activeWorkerTurnId!,
        'B'.repeat(SUPERAGENT_LIMITS.maxSummaryChars + 500),
        1200,
      );
      expect(failed?.summary.length).toBe(SUPERAGENT_LIMITS.maxSummaryChars);
      expect(failed?.summary.endsWith('…')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('findTicketsBySubscription 将状态过滤下推至 SQL WHERE 并应用安全上限 200', () => {
    const store = new SuperAgentStore(':memory:');
    try {
      // 先建 2 条较早的活跃工单，再建 210 条更新的 closed 工单订阅同一 thread
      const active1 = store.createTicket({
        routerAppId: 'cli_r',
        title: '活跃1',
        status: 'running',
        originChatId: 'oc_r',
        initialSubscriptions: [{ kind: 'thread', chatId: 'oc_g', refId: 'om_shared' }],
        now: 1000,
      });
      const active2 = store.createTicket({
        routerAppId: 'cli_r',
        title: '活跃2',
        status: 'waiting',
        originChatId: 'oc_r',
        initialSubscriptions: [{ kind: 'thread', chatId: 'oc_g', refId: 'om_shared' }],
        now: 1001,
      });
      for (let i = 0; i < 210; i += 1) {
        store.createTicket({
          routerAppId: 'cli_r',
          title: `已关单 ${i}`,
          status: 'closed',
          originChatId: 'oc_r',
          initialSubscriptions: [{ kind: 'thread', chatId: 'oc_g', refId: 'om_shared' }],
          now: 2000 + i,
        });
      }

      // 状态过滤下推至 SQL WHERE：即使 210 条 closed 更新更晚，仍必须完整命中 2 条活跃工单
      const activeHits = store.findTicketsBySubscription('cli_r', 'thread', 'oc_g', 'om_shared');
      expect(activeHits.map(t => t.ticketId)).toEqual([active2.ticketId, active1.ticketId]);

      // includeClosed 受安全上限 200 约束
      const allHits = store.findTicketsBySubscription('cli_r', 'thread', 'oc_g', 'om_shared', { includeClosed: true });
      expect(allHits).toHaveLength(200);

      // 超过 200 条活跃工单同样受安全上限 200 约束
      for (let i = 0; i < 210; i += 1) {
        store.createTicket({
          routerAppId: 'cli_r',
          title: `活跃溢出 ${i}`,
          status: 'running',
          originChatId: 'oc_r',
          initialSubscriptions: [{ kind: 'thread', chatId: 'oc_g', refId: 'om_overflow' }],
          now: 5000 + i,
        });
      }
      expect(store.findTicketsBySubscription('cli_r', 'thread', 'oc_g', 'om_overflow')).toHaveLength(200);
    } finally {
      store.close();
    }
  });

  it('findWorkerBindingCandidates 应用安全上限 200 且活跃工单不被大量已关工单挤出', () => {
    const store = new SuperAgentStore(':memory:');
    try {
      const active = store.createTicket({
        routerAppId: 'cli_r',
        title: '唯一活跃绑定',
        status: 'running',
        originChatId: 'oc_r',
        workerAppId: 'cli_w',
        workerChatId: 'oc_w',
        workerThreadRoot: 'om_w',
        workerSessionId: 'sess_shared',
        now: 1000,
      });
      for (let i = 0; i < 220; i += 1) {
        store.createTicket({
          routerAppId: 'cli_r',
          title: `历史已关绑定 ${i}`,
          status: 'closed',
          originChatId: 'oc_r',
          workerAppId: 'cli_w',
          workerChatId: 'oc_w',
          workerThreadRoot: 'om_w',
          workerSessionId: 'sess_shared',
          now: 2000 + i,
        });
      }

      const candidates = store.findWorkerBindingCandidates({
        workerAppId: 'cli_w',
        workerChatId: 'oc_w',
        workerThreadRoot: 'om_w',
        workerSessionId: 'sess_shared',
      });
      expect(candidates).toHaveLength(200);
      expect(candidates[0]?.ticketId).toBe(active.ticketId);
    } finally {
      store.close();
    }
  });
});
