/**
 * group-context-store.ts — 群聊旁听消息的共享记录层。
 *
 * 用途：让「没被 @ 的 bot」在下次被唤醒前，能拿到群里期间发生的对话。daemon 收到每条
 * 群消息事件后（见 group-context-ingest.ts）把解析后的正文按 app + chat 写进这里；
 * turn 前补齐层按 seq 游标读走。本模块只管存取，不做唤醒、不做权限判断。
 *
 * 设计要点：
 *  - **seq 是唯一的前进游标**。messageId / createTime 都不单调（重推、编辑、乱序到达），
 *    所以每次「新增或正文更正」都分配一个本地递增 seq；同 messageId 同正文的重复写入
 *    （飞书 at-least-once 重推、history 回填与实时事件重叠）**不**分配新 seq。
 *  - 编辑 / 撤回以新 revision 追加，不原地改写：读方按 seq 往前走就自然看到更正，
 *    `isLatest` 标出哪条是当前版本，`deleted` 是 tombstone。
 *  - 淘汰有界（默认 30 天 / 10000 条每群），**按消息的有效时间**（创建/编辑/撤回里最晚的）
 *    删最旧，不按 seq：history 回填是新→旧返回的，迟到的老消息会拿到大 seq。被淘汰记录的
 *    最大 seq 记在 chat_meta，list 在游标落在该区间时显式返回 `retentionGap`，绝不默默当作
 *    完整记录。
 *  - SQLite（sqlite-compat，Node/Bun 双引擎）+ busy_timeout + WAL：多个 daemon 进程
 *    （一个 app 一个进程）各写各的 app 文件；`botmux send` 一类子进程若回填自己的
 *    发送回执，与 daemon 并发写同一文件也靠 SQLite 串行化，不走 JSON 多进程覆盖。
 *  - ID 保留身份域：senderId 是观察方 app 视角下的 open_id/app_id，sourceAppId 记录
 *    观察视角；不把 open_id 当跨 app 的全局身份。
 */

import { createHash } from 'node:crypto';
import { groupContextRepresentationsMatch, sameGroupContextPlatformVersion, groupContextMentionIdentities, type GroupContextMentionRef } from './group-context-content.js';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';

export type GroupContextConversationScope = 'main' | 'thread';

export type GroupContextSenderType = 'user' | 'bot' | 'app' | 'unknown';

export interface GroupContextResourceRef {
  type: string;
  key: string;
  name?: string;
}

/** 写入形态：解析后的一条群消息。 */
export interface GroupContextMessageInput {
  messageId: string;
  chatId: string;
  rootId?: string;
  threadId?: string;
  parentId?: string;
  /** Proven original conversation; rootId alone can also be a lobby quote. */
  conversationScope?: GroupContextConversationScope;
  /** 观察方 app 视角下的发送者 id（open_id 或 bot 的 app_id）。 */
  senderId: string;
  senderType: GroupContextSenderType;
  senderName?: string;
  msgType: string;
  /** 解析后的纯文本 / 卡片摘要（含 [图片 N] 占位）。 */
  text: string;
  /** 毫秒时间戳。 */
  createTime: number;
  /**
   * 平台给出的最后编辑时间（ms）。只在平台真有这个值时填，没有就留空、**不伪造**。
   * 双方都带版本时，store 用它拒绝更旧的正文（乱序编辑 / 过期回填）；任一方没有则无法
   * 消歧，按到达顺序追加。
   */
  updateTime?: number;
  /** 已完成对话正文投影的版本；1 = 已剥离运行状态 / 过程 / 控件。缺省表示旧版未验证正文。 */
  cardContentVersion?: number;
  /** 同一投影正文首次被本地观察到的时间（ms），仅供可见时间边界使用，绝不是平台编辑版本。 */
  cardObservedAt?: number;
  /** 附件只存引用，不存内容。 */
  resourceRefs: GroupContextResourceRef[];
  /** 事件 / history 携带的结构化 @ 提及（key/name/id）。实时事件把 `@_user_N`
   *  解析成「@名字」，无 mentions 的 history 回读则整个丢掉；有了这份证据，
   *  同一平台版本的两种表示才能被判定为同一内容，而不是靠通配去掉任意 @token。 */
  mentions?: GroupContextMentionRef[];
  /** 平台原文（text 消息保留 `@_user_N` 占位符）。有占位符的原文才是正文身份：
   *  实时事件与 history 回读不管有没有 mentions 列表，这一份都相同；正文里字面的
   *  `@名字` 不会被当成 mention 抹掉。 */
  rawText?: string;
  /** 观察视角：是哪个 app 看到的这条消息。 */
  sourceAppId: string;
  /** 已撤回 / 删除。 */
  deleted?: boolean;
  deletedAt?: number;
}

/** 读出形态：每条 revision 一行。 */
export interface GroupContextMessageRecord extends GroupContextMessageInput {
  seq: number;
  revision: number;
  deleted: boolean;
  /** 该 messageId 的最新 revision 是否就是本行。 */
  isLatest: boolean;
  /** 本进程观察到这条 revision 的时间（ms）。 */
  observedAt: number;
}

export interface UpsertResult {
  seq: number;
  revision: number;
  /** false = 同 messageId 同正文重复，未分配新 seq。 */
  inserted: boolean;
}

export interface ListOptions {
  /** 只返回 seq > afterSeq 的记录。 */
  afterSeq?: number;
  /** 只返回 seq <= throughSeq 的记录。 */
  throughSeq?: number;
  /** 只返回 createTime < beforeCreateTime 的记录。 */
  beforeCreateTime?: number;
  /** 只返回该话题根下的记录（rootId 精确匹配）。 */
  rootId?: string;
  /** 默认 200，上限 2000。 */
  limit?: number;
}

export interface RetentionGap {
  /** 被淘汰记录里最大的 seq = 有缺口的最大序号：<= 它的区间可能不完整，不表示更小的序号全没了。 */
  prunedThroughSeq: number;
  /** 累计淘汰条数。 */
  prunedCount: number;
}

export interface ListResult {
  messages: GroupContextMessageRecord[];
  hasMore: boolean;
  /** 本页最后一条 seq；空页时等于 afterSeq（或 0），可直接作为下一页游标。 */
  throughSeq: number;
  /** 游标（afterSeq）落在有缺口的序号区间内时给出，告知读方记录可能不完整。 */
  retentionGap?: RetentionGap;
}

export interface GroupContextHead {
  headSeq: number;
  count: number;
  oldestSeq: number;
  newestCreateTime: number | undefined;
  prunedThroughSeq: number;
  prunedCount: number;
}

export interface RetentionOptions {
  /** 默认 30 天。 */
  maxAgeMs?: number;
  /** 默认 10000 条 / 群。 */
  maxRows?: number;
  now?: number;
}

export interface PruneResult {
  prunedCount: number;
  prunedThroughSeq: number;
}

export const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
export const DEFAULT_MAX_ROWS = 10_000;
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 2000;
/** 每多少次插入做一次自动淘汰检查（淘汰本身也会按阈值判断，这里只是省掉每次都 COUNT）。 */
const AUTO_PRUNE_EVERY = 64;
const SCHEMA_VERSION = 6;
/** 进程内最多同时保活的 SQLite 句柄数（LRU 淘汰关闭旧句柄，防多 app 场景 FD 泄漏）。 */
const MAX_OPEN_HANDLES = 32;
/** 单句柄按群追踪自动淘汰计数的有界 LRU 容量。 */
const MAX_AUTO_PRUNE_CHATS = 512;
/** 单条记录写入上限（fail-closed，防磁盘膨胀与翻页 OOM）。 */
const MAX_TEXT_LENGTH = 256 * 1024;
const MAX_ID_LENGTH = 512;
const MAX_RESOURCE_REFS = 256;
const MAX_MENTIONS = 256;

interface AppHandle {
  db: DatabaseSyncLike;
  path: string;
  insertsSinceAutoPruneByChat: Map<string, number>;
}

const handles = new Map<string, AppHandle>();

export function groupContextDbPath(larkAppId: string): string {
  return join(config.session.dataDir, 'group-context', `${fileTokenFor(larkAppId)}.sqlite`);
}

/**
 * app 文件名：合法的飞书 app id（`cli_` + 字母数字）原样用；其它任何形态（含路径分隔符、
 * `..`、空串）一律取 sha256 前 32 位，**不做有损替换**——有损替换会让 `turn/a` 与 `turn?a`
 * 撞成同一个文件。
 */
function fileTokenFor(larkAppId: string): string {
  if (/^[A-Za-z0-9_-]{1,96}$/.test(larkAppId) && larkAppId !== '-' && larkAppId !== '_') return larkAppId;
  return createHash('sha256').update(larkAppId).digest('hex').slice(0, 32);
}

/**
 * 写锁争用的最长同步等待（ms）。这里的写入都在 daemon 事件循环上同步执行，不能像
 * feedback store 那样等 5s：争不到就抛 SQLITE_BUSY，由 ingest 记一次 error、本条丢弃
 * （history 回填层会把缺口补回），绝不卡住消息事件分发。
 */
const BUSY_TIMEOUT_MS = 250;

function lstatIfExists(targetPath: string): Stats | undefined {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw err;
  }
}

function isStrictSubpath(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function assertSafeRegularFileIfExists(filePath: string, expectedDirReal: string, label: string): boolean {
  const stat = lstatIfExists(filePath);
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`group-context: unsafe ${label} path (must be a regular file, not a symlink): ${filePath}`);
  }
  const realFile = realpathSync(filePath);
  if (!isStrictSubpath(expectedDirReal, realFile)) {
    throw new Error(`group-context: ${label} path escapes store directory: ${filePath}`);
  }
  return true;
}

function assertSafeStorePaths(dataDir: string, dir: string, dbPath: string): string {
  const dirStat = lstatIfExists(dir);
  if (dirStat) {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`group-context: unsafe store directory (must be a real directory, not a symlink): ${dir}`);
    }
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const createdStat = lstatSync(dir);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      throw new Error(`group-context: unsafe store directory after creation: ${dir}`);
    }
  }
  const realDataDir = realpathSync(dataDir);
  const realDir = realpathSync(dir);
  if (!isStrictSubpath(realDataDir, realDir)) {
    throw new Error(`group-context: store directory escapes dataDir: ${dir}`);
  }
  if (process.platform !== 'win32') {
    chmodSync(dir, 0o700);
  }
  assertSafeRegularFileIfExists(dbPath, realDir, 'database');
  assertSafeRegularFileIfExists(`${dbPath}-wal`, realDir, 'database WAL');
  assertSafeRegularFileIfExists(`${dbPath}-shm`, realDir, 'database SHM');
  return realDir;
}

function tightenFileModeIfPresent(filePath: string, realDir: string, label: string): void {
  const exists = assertSafeRegularFileIfExists(filePath, realDir, label);
  if (exists && process.platform !== 'win32') {
    chmodSync(filePath, 0o600);
  }
}

function open(larkAppId: string): AppHandle {
  const dataDir = config.session.dataDir;
  const dir = join(dataDir, 'group-context');
  const path = join(dir, `${fileTokenFor(larkAppId)}.sqlite`);
  const existing = handles.get(larkAppId);
  if (existing) {
    if (existing.path === path) {
      // 刷新 LRU 位置
      handles.delete(larkAppId);
      handles.set(larkAppId, existing);
      return existing;
    }
    handles.delete(larkAppId);
    try { existing.db.close(); } catch { /* ignore */ }
  }
  // 群正文是私密数据：打开前校验目录、主库及 -wal/-shm 副文件均非软链且不逃逸 dataDir，
  // 目录强制 0700、主文件与副文件 0600，绝不跟随软链覆写或修改外部文件权限。
  const realDir = assertSafeStorePaths(dataDir, dir, path);
  const db = openDatabaseSyncOrThrow(path);
  try {
    tightenFileModeIfPresent(path, realDir, 'database');
    // busy_timeout 先于一切（含 WAL 切换的写锁）。
    db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS};`);
    try { db.exec('PRAGMA journal_mode=WAL;'); } catch (err) {
      logger.warn(`[group-context-store] WAL unavailable for ${path}: ${err}`);
    }
    migrate(db);
    tightenFileModeIfPresent(`${path}-wal`, realDir, 'database WAL');
    tightenFileModeIfPresent(`${path}-shm`, realDir, 'database SHM');
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
  while (handles.size >= MAX_OPEN_HANDLES) {
    const oldestKey = handles.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = handles.get(oldestKey);
    handles.delete(oldestKey);
    if (evicted) {
      try { evicted.db.close(); } catch { /* ignore */ }
    }
  }
  const handle: AppHandle = { db, path, insertsSinceAutoPruneByChat: new Map() };
  handles.set(larkAppId, handle);
  return handle;
}

function migrate(db: DatabaseSyncLike): void {
  const version = Number((db.prepare('PRAGMA user_version').get() as any)?.user_version ?? 0);
  if (version > SCHEMA_VERSION) throw new Error(`group_context_schema_newer:${version}`);
  const hasCardObservedAt = () => (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>)
    .some(column => column.name === 'card_observed_at');
  if (version === SCHEMA_VERSION && hasCardObservedAt()) return;
  db.exec('BEGIN IMMEDIATE;');
  try {
    // 多进程并发冷启动：拿到写锁后再读一次版本，输家直接退出。
    const again = Number((db.prepare('PRAGMA user_version').get() as any)?.user_version ?? 0);
    if (again < 1) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0,
          root_id TEXT,
          thread_id TEXT,
          parent_id TEXT,
          sender_id TEXT NOT NULL,
          sender_type TEXT NOT NULL,
          sender_name TEXT,
          msg_type TEXT NOT NULL,
          text TEXT NOT NULL,
          create_time INTEGER NOT NULL,
          resource_refs TEXT NOT NULL DEFAULT '[]',
          mentions TEXT,
          raw_text TEXT,
          source_app_id TEXT NOT NULL,
          deleted INTEGER NOT NULL DEFAULT 0,
          deleted_at INTEGER,
          content_hash TEXT NOT NULL,
          observed_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_chat_msg_rev ON messages(chat_id, message_id, revision);
        CREATE INDEX IF NOT EXISTS ix_messages_message_id ON messages(message_id);
        CREATE INDEX IF NOT EXISTS ix_messages_chat_seq ON messages(chat_id, seq);
        CREATE INDEX IF NOT EXISTS ix_messages_chat_root_seq ON messages(chat_id, root_id, seq);
        CREATE INDEX IF NOT EXISTS ix_messages_chat_ctime ON messages(chat_id, create_time);
        CREATE TABLE IF NOT EXISTS chat_meta (
          chat_id TEXT PRIMARY KEY,
          pruned_through_seq INTEGER NOT NULL DEFAULT 0,
          pruned_count INTEGER NOT NULL DEFAULT 0
        );
        PRAGMA user_version=1;
      `);
    }
    const afterV1 = Number((db.prepare('PRAGMA user_version').get() as any)?.user_version ?? 0);
    if (afterV1 < 2) {
      // v2：平台编辑时间，用于拒绝更旧版本的正文。旧库补列，历史行保持 NULL（= 未知版本）。
      db.exec(`
        ALTER TABLE messages ADD COLUMN update_time INTEGER;
        PRAGMA user_version=2;
      `);
    }
    const afterV2 = Number((db.prepare('PRAGMA user_version').get() as any)?.user_version ?? 0);
    if (afterV2 < 3) {
      // 不推断旧行已经投影；NULL 让读方等待可信 history 回填后再展示运行卡正文。
      db.exec(`
        ALTER TABLE messages ADD COLUMN card_content_version INTEGER;
        PRAGMA user_version=3;
      `);
    }
    // Early v3 development databases may already have provenance but no local
    // body observation bound. Recheck under the write lock for concurrent opens.
    if (!hasCardObservedAt()) db.exec('ALTER TABLE messages ADD COLUMN card_observed_at INTEGER;');
    const afterV3 = Number((db.prepare('PRAGMA user_version').get() as any)?.user_version ?? 0);
    if (afterV3 < 4) {
      // Unknown legacy rows stay NULL: a reply root cannot prove topic membership.
      db.exec(`
        ALTER TABLE messages ADD COLUMN conversation_scope TEXT;
        PRAGMA user_version=4;
      `);
    }
    const afterV4 = Number((db.prepare('PRAGMA user_version').get() as any)?.user_version ?? 0);
    if (afterV4 < 5) {
      // v5: structured mention identities and the platform body with
      // placeholders. Legacy rows stay NULL (name-stripping fallback applies).
      // Development databases may already carry the columns from before the
      // version bump; the ALTERs are guarded so the bump is still recorded.
      const columns = (db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map(c => c.name);
      if (!columns.includes('mentions')) db.exec('ALTER TABLE messages ADD COLUMN mentions TEXT;');
      if (!columns.includes('raw_text')) db.exec('ALTER TABLE messages ADD COLUMN raw_text TEXT;');
      db.exec('PRAGMA user_version=5;');
    }
    const afterV5 = Number((db.prepare('PRAGMA user_version').get() as any)?.user_version ?? 0);
    if (afterV5 < 6) {
      // v6：无 chat_id 的撤回编辑只能先按 messageId 找唯一群归属；独立索引避免 ACK 路径全表扫描。
      db.exec(`
        CREATE INDEX IF NOT EXISTS ix_messages_message_id ON messages(message_id);
        PRAGMA user_version=6;
      `);
    }
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  }
}

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

function contentHash(input: {
  text?: string;
  rawText?: string;
  mentions?: readonly GroupContextMentionRef[];
  msgType?: string;
  resourceRefs?: readonly GroupContextResourceRef[];
  deleted?: boolean;
}): string {
  const msgType = typeof input.msgType === 'string' ? input.msgType : 'unknown';
  const body = typeof input.rawText === 'string'
    ? input.rawText
    : (typeof input.text === 'string' ? input.text : '');
  const resourceRefs = Array.isArray(input.resourceRefs) ? input.resourceRefs : [];
  const h = createHash('sha1');
  h.update(msgType);
  h.update('\u0000');
  // The platform body with placeholders is the identity; the resolved display
  // text is a rendering of it. Mention identities are part of the content: the
  // same body addressed to a different target is a different message.
  h.update(body);
  h.update('\u0000');
  h.update(JSON.stringify(resourceRefs));
  h.update('\u0000');
  h.update(JSON.stringify(groupContextMentionIdentities(input.mentions, input.rawText, msgType)));
  h.update('\u0000');
  h.update(input.deleted ? '1' : '0');
  return h.digest('hex');
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`group-context: ${field} is required`);
  if (value.length > MAX_ID_LENGTH) {
    throw new RangeError(`group-context: ${field} exceeds max length (${MAX_ID_LENGTH})`);
  }
  return value;
}

function assertBoundedString(value: unknown, field: string, maxLen: number): void {
  if (value === undefined) return;
  if (typeof value !== 'string') {
    throw new TypeError(`group-context: ${field} must be a string`);
  }
  if (value.length > maxLen) {
    throw new RangeError(`group-context: ${field} exceeds max length (${maxLen})`);
  }
}

function assertAppIdBounded(larkAppId: string): void {
  if (typeof larkAppId !== 'string') {
    throw new TypeError('group-context: larkAppId must be a string');
  }
  if (larkAppId.length > MAX_ID_LENGTH) {
    throw new RangeError(`group-context: larkAppId exceeds max length (${MAX_ID_LENGTH})`);
  }
}

/** 白名单重建 resourceRefs 纯对象数组，彻底剥离 __proto__/constructor/prototype 等非白名单键。 */
function sanitizeResourceRefs(value: unknown, strict = false): GroupContextResourceRef[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    if (strict) throw new TypeError('group-context: resourceRefs must be an array');
    return [];
  }
  if (strict && value.length > MAX_RESOURCE_REFS) {
    throw new RangeError(`group-context: resourceRefs exceeds max count (${MAX_RESOURCE_REFS})`);
  }
  const limit = strict ? value.length : Math.min(value.length, MAX_RESOURCE_REFS);
  const out: GroupContextResourceRef[] = [];
  for (let i = 0; i < limit; i++) {
    const item = value[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!hasOwn(rec, 'type') || !hasOwn(rec, 'key')) continue;
    const type = rec.type;
    const key = rec.key;
    if (typeof type !== 'string' || typeof key !== 'string') continue;
    if (strict && (type.length > MAX_ID_LENGTH || key.length > MAX_ID_LENGTH)) {
      throw new RangeError(`group-context: resourceRef field exceeds max length (${MAX_ID_LENGTH})`);
    }
    const clean: GroupContextResourceRef = { type, key };
    if (hasOwn(rec, 'name') && typeof rec.name === 'string') {
      if (strict && rec.name.length > MAX_ID_LENGTH) {
        throw new RangeError(`group-context: resourceRef.name exceeds max length (${MAX_ID_LENGTH})`);
      }
      clean.name = rec.name;
    }
    out.push(clean);
  }
  return out;
}

/** 白名单重建 mentions 纯对象数组，彻底剥离 __proto__/constructor/prototype 等非白名单键。 */
function sanitizeMentions(value: unknown, strict = false): GroupContextMentionRef[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    if (strict) throw new TypeError('group-context: mentions must be an array');
    return undefined;
  }
  if (strict && value.length > MAX_MENTIONS) {
    throw new RangeError(`group-context: mentions exceeds max count (${MAX_MENTIONS})`);
  }
  const limit = strict ? value.length : Math.min(value.length, MAX_MENTIONS);
  const out: GroupContextMentionRef[] = [];
  for (let i = 0; i < limit; i++) {
    const item = value[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!hasOwn(rec, 'key') || !hasOwn(rec, 'name')) continue;
    const key = rec.key;
    const name = rec.name;
    if (typeof key !== 'string' || typeof name !== 'string') continue;
    if (strict && (key.length > MAX_ID_LENGTH || name.length > MAX_ID_LENGTH)) {
      throw new RangeError(`group-context: mention field exceeds max length (${MAX_ID_LENGTH})`);
    }
    const clean: GroupContextMentionRef = { key, name };
    for (const field of ['openId', 'appId', 'userId', 'unionId'] as const) {
      if (hasOwn(rec, field) && typeof rec[field] === 'string' && rec[field].length > 0) {
        const str = rec[field] as string;
        if (strict && str.length > MAX_ID_LENGTH) {
          throw new RangeError(`group-context: mention.${field} exceeds max length (${MAX_ID_LENGTH})`);
        }
        clean[field] = str;
      }
    }
    out.push(clean);
  }
  return out.length > 0 ? out : undefined;
}

function parseResourceRefs(value: unknown): GroupContextResourceRef[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    return sanitizeResourceRefs(JSON.parse(value), false);
  } catch {
    return [];
  }
}

function parseMentions(value: unknown): GroupContextMentionRef[] | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    return sanitizeMentions(JSON.parse(value), false);
  } catch {
    return undefined;
  }
}

function serializeMentions(mentions: readonly GroupContextMentionRef[] | undefined): string | null {
  const clean = sanitizeMentions(mentions, false);
  if (!clean?.length) return null;
  return JSON.stringify(clean);
}

function rowToRecord(row: any, latestRevision: number): GroupContextMessageRecord {
  const resourceRefs = parseResourceRefs(row.resource_refs);
  const mentions = parseMentions(row.mentions);
  const cardContentVersion = normalizeCardContentVersion(row.card_content_version);
  return {
    seq: Number(row.seq),
    revision: Number(row.revision),
    messageId: row.message_id,
    chatId: row.chat_id,
    rootId: row.root_id ?? undefined,
    threadId: row.thread_id ?? undefined,
    parentId: row.parent_id ?? undefined,
    conversationScope: normalizeConversationScope(row.conversation_scope),
    senderId: row.sender_id,
    senderType: row.sender_type,
    senderName: row.sender_name ?? undefined,
    msgType: row.msg_type,
    text: row.text,
    createTime: normalizeNonNegativeInt(row.create_time, 0),
    updateTime: row.update_time == null ? undefined : normalizeVersion(row.update_time),
    cardContentVersion,
    cardObservedAt: cardContentVersion === 1 ? normalizeVersion(row.card_observed_at) : undefined,
    resourceRefs,
    ...(mentions ? { mentions } : {}),
    ...(typeof row.raw_text === 'string' ? { rawText: row.raw_text } : {}),
    sourceAppId: row.source_app_id,
    deleted: Number(row.deleted) === 1,
    deletedAt: normalizeOptionalNonNegativeInt(row.deleted_at),
    isLatest: Number(row.revision) === latestRevision,
    observedAt: normalizeNonNegativeInt(row.observed_at, 0),
  };
}

/** 仅接受有限安全整数。 */
function normalizeFiniteInt(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const t = Math.trunc(n);
  return Number.isSafeInteger(t) ? t : undefined;
}

/** 仅接受有限非负安全整数；非法值回退 fallback。 */
function normalizeNonNegativeInt(value: unknown, fallback: number): number {
  const n = normalizeFiniteInt(value);
  return n !== undefined && n >= 0 ? n : fallback;
}

/** 可选时间戳：仅接受有限非负安全整数，其余一律视为空。 */
function normalizeOptionalNonNegativeInt(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = normalizeFiniteInt(value);
  return n !== undefined && n >= 0 ? n : undefined;
}

function normalizeNow(value: unknown): number {
  return normalizeNonNegativeInt(value, Date.now());
}

/** 平台版本号：只接受正数有限安全毫秒时间戳，其它一律当「未知」。 */
function normalizeVersion(value: unknown): number | undefined {
  const n = normalizeFiniteInt(value);
  return n !== undefined && n > 0 ? n : undefined;
}

function normalizeConversationScope(value: unknown): GroupContextConversationScope | undefined {
  return value === 'main' || value === 'thread' ? value : undefined;
}

function normalizeCardContentVersion(value: unknown): number | undefined {
  return value === 1 ? value : undefined;
}

/** 只补元数据，不改正文、不改 seq；正文投影标记与版本号推进只能来自同正文且未删除、未过期的观察。 */
function enrichLatestRow(db: DatabaseSyncLike, prev: any, incoming: GroupContextMessageInput, sameCurrentContent: boolean): void {
  const sets: string[] = [];
  const params: unknown[] = [];
  const prevDeleted = Number(prev.deleted) === 1;
  const fill = (col: string, current: unknown, next: unknown) => {
    if ((current == null || current === '') && typeof next === 'string' && next.length > 0) {
      sets.push(`${col} = ?`);
      params.push(next);
    }
  };
  fill('sender_name', prev.sender_name, incoming.senderName);
  if (sameCurrentContent && !prevDeleted) {
    fill('root_id', prev.root_id, incoming.rootId);
    fill('thread_id', prev.thread_id, incoming.threadId);
    fill('parent_id', prev.parent_id, incoming.parentId);
    fill('conversation_scope', prev.conversation_scope, normalizeConversationScope(incoming.conversationScope));
  }
  // 版本号只补空缺或往前推，绝不回退，且绝不向 tombstone 写入 update_time。
  const incomingVersion = normalizeVersion(incoming.updateTime);
  const prevVersion = normalizeVersion(prev.update_time);
  if (sameCurrentContent && !prevDeleted && incomingVersion !== undefined && (prevVersion === undefined || incomingVersion > prevVersion)) {
    sets.push('update_time = ?');
    params.push(incomingVersion);
  }
  const cardContentVersion = normalizeCardContentVersion(incoming.cardContentVersion);
  if (sameCurrentContent && !prevDeleted && normalizeCardContentVersion(prev.card_content_version) === undefined && cardContentVersion !== undefined) {
    sets.push('card_content_version = ?');
    params.push(cardContentVersion);
  }
  const cardObservedAt = cardContentVersion === 1 ? normalizeVersion(incoming.cardObservedAt) : undefined;
  const previousCardObservedAt = normalizeVersion(prev.card_observed_at);
  if (sameCurrentContent && !prevDeleted && cardObservedAt !== undefined
      && (previousCardObservedAt === undefined || cardObservedAt < previousCardObservedAt)) {
    sets.push('card_observed_at = ?');
    params.push(cardObservedAt);
  }
  if (sets.length === 0) return;
  params.push(Number(prev.seq));
  db.prepare(`UPDATE messages SET ${sets.join(', ')} WHERE seq = ?`).run(...params);
}

function latestRow(db: DatabaseSyncLike, chatId: string, messageId: string): any | undefined {
  return db.prepare(
    'SELECT * FROM messages WHERE chat_id = ? AND message_id = ? ORDER BY revision DESC LIMIT 1',
  ).get(chatId, messageId) as any | undefined;
}

/** Older journals could drop routing when an edit omitted it. Recover that
 * retained evidence before writing another revision; do not guess from root. */
function knownConversationMetadata(db: DatabaseSyncLike, prev: any | undefined): Pick<GroupContextMessageInput,
  'conversationScope' | 'rootId' | 'threadId' | 'parentId'> {
  const known = {
    conversationScope: normalizeConversationScope(prev?.conversation_scope) ?? (prev?.thread_id ? 'thread' as const : undefined),
    rootId: prev?.root_id || undefined,
    threadId: prev?.thread_id || undefined,
    parentId: prev?.parent_id || undefined,
  };
  if (!prev || Number(prev.revision) === 0) return known;
  const earlier = db.prepare(`
    SELECT conversation_scope, root_id, thread_id, parent_id FROM messages
    WHERE chat_id = ? AND message_id = ? AND revision < ? ORDER BY revision DESC
  `).all(prev.chat_id, prev.message_id, Number(prev.revision)) as any[];
  for (const row of earlier) {
    // First proven origin wins, including a lobby starter that becomes a topic.
    known.conversationScope = normalizeConversationScope(row.conversation_scope)
      ?? (row.thread_id ? 'thread' : undefined) ?? known.conversationScope;
    known.rootId ||= row.root_id || undefined;
    known.threadId ||= row.thread_id || undefined;
    known.parentId ||= row.parent_id || undefined;
  }
  return known;
}

function recordInsertAndMaybeAutoPrune(
  handle: AppHandle,
  larkAppId: string,
  chatId: string,
  retention: RetentionOptions,
  now: number,
): void {
  const prevCount = handle.insertsSinceAutoPruneByChat.get(chatId) ?? 0;
  const nextCount = prevCount + 1;
  handle.insertsSinceAutoPruneByChat.delete(chatId);
  handle.insertsSinceAutoPruneByChat.set(chatId, nextCount);
  while (handle.insertsSinceAutoPruneByChat.size > MAX_AUTO_PRUNE_CHATS) {
    const oldestChat = handle.insertsSinceAutoPruneByChat.keys().next().value;
    if (oldestChat === undefined) break;
    handle.insertsSinceAutoPruneByChat.delete(oldestChat);
  }
  const hasExplicitMaxRows = typeof retention.maxRows === 'number'
    && Number.isFinite(retention.maxRows)
    && Math.trunc(retention.maxRows) >= 1;
  if (nextCount >= AUTO_PRUNE_EVERY || hasExplicitMaxRows) {
    try {
      pruneGroupContext(larkAppId, chatId, { ...retention, now });
      handle.insertsSinceAutoPruneByChat.set(chatId, 0);
    } catch (err) {
      logger.warn(`[group-context-store] auto prune failed app=${larkAppId} chat=${chatId}: ${err}`);
    }
  }
}

/**
 * 写入一条观察到的消息。同 messageId 同正文 → 不分配新 seq（inserted=false）；
 * 正文/附件/删除状态变化 → 新 revision + 新 seq。
 */
export function upsertGroupContextMessage(
  larkAppId: string,
  message: GroupContextMessageInput,
  retention: RetentionOptions = {},
): UpsertResult {
  assertAppIdBounded(larkAppId);
  const messageId = requireNonEmpty(message.messageId, 'messageId');
  const chatId = requireNonEmpty(message.chatId, 'chatId');
  assertBoundedString(message.rootId, 'rootId', MAX_ID_LENGTH);
  assertBoundedString(message.threadId, 'threadId', MAX_ID_LENGTH);
  assertBoundedString(message.parentId, 'parentId', MAX_ID_LENGTH);
  assertBoundedString(message.senderId, 'senderId', MAX_ID_LENGTH);
  assertBoundedString(message.senderName, 'senderName', MAX_ID_LENGTH);
  assertBoundedString(message.msgType, 'msgType', MAX_ID_LENGTH);
  assertBoundedString(message.sourceAppId, 'sourceAppId', MAX_ID_LENGTH);
  assertBoundedString(message.text, 'text', MAX_TEXT_LENGTH);
  assertBoundedString(message.rawText, 'rawText', MAX_TEXT_LENGTH);

  const sanitizedResourceRefs = sanitizeResourceRefs(message.resourceRefs, true);
  const sanitizedMentions = sanitizeMentions(message.mentions, true);
  const msgType = typeof message.msgType === 'string' && message.msgType.length > 0 ? message.msgType : 'unknown';
  const text = typeof message.text === 'string' ? message.text : '';
  const rawText = typeof message.rawText === 'string' ? message.rawText : undefined;
  const createTime = normalizeNonNegativeInt(message.createTime, 0);
  const deletedAt = normalizeOptionalNonNegativeInt(message.deletedAt);
  const now = normalizeNow(retention.now);
  const serializedResourceRefs = JSON.stringify(sanitizedResourceRefs);

  const handle = open(larkAppId);
  const { db } = handle;
  const hash = contentHash({
    msgType,
    text,
    rawText,
    mentions: sanitizedMentions,
    resourceRefs: sanitizedResourceRefs,
    deleted: message.deleted,
  });

  db.exec('BEGIN IMMEDIATE;');
  try {
    const prev = latestRow(db, chatId, messageId);
    const prevDeleted = !!prev && Number(prev.deleted) === 1;
    const knownConversation = knownConversationMetadata(db, prev);
    const incomingVersion = normalizeVersion(message.updateTime);
    const prevVersion = prev ? normalizeVersion(prev.update_time) : undefined;
    // 版本新旧只约束「正文」。撤回（deleted=true）压过任何正文版本：撤回事件本身不带编辑时间，
    // 若此时另一 writer 刚写入更新的正文，按版本拒绝就会把撤回弄丢。真实 tombstone 一旦写入即终态；
    // 未见原消息的空占位仅允许后续 deleted 历史追加一次真实内容。
    const staleVersion = !message.deleted
      && incomingVersion !== undefined && prevVersion !== undefined && incomingVersion < prevVersion;
    // 同一平台版本（create_time 与 update_time 都相同）、附件与删除状态相同，正文只差
    // `@名字` 的呈现形式（实时事件把 @_user_N 解析成 @名字，history 回读则整个丢掉）——
    // 这是同一条消息的两种表示，不是用户编辑；真实编辑必然带新的 update_time。
    const prevMentions = parseMentions(prev?.mentions);
    const prevResourceRefs = prev ? parseResourceRefs(prev.resource_refs) : [];
    const prevResourceRefsJson = JSON.stringify(prevResourceRefs);
    // 空占位只证明「撤回曾到达」，不证明正文为空。senderName 的单独补全不改变占位身份；
    // 仅 rev0 可能是未见原消息的占位：真实空内容活消息 recall 后的 rev1 仍是终态。
    // deleted 历史只要携带 senderId/text/refs/mentions 任一项真实内容，就走正常 insert 追加一次。
    // 必须绕过整个去重分支：仅 senderId 有内容时 content_hash 可能与空占位完全相同。
    const backfillPlaceholderTombstone = !!prev && prevDeleted
      && Number(prev.revision) === 0
      && String(prev.sender_id ?? '') === ''
      && String(prev.text ?? '') === ''
      && prevResourceRefs.length === 0
      && !prevMentions?.length
      && message.deleted === true
      && (Boolean(message.senderId) || text.length > 0 || sanitizedResourceRefs.length > 0 || Boolean(sanitizedMentions?.length));
    const representationalDuplicate = !!prev && !message.deleted && !prevDeleted
      && prev.content_hash !== hash
      && prev.msg_type === msgType
      && normalizeNonNegativeInt(prev.create_time, 0) === createTime
      && sameGroupContextPlatformVersion(createTime, prevVersion, incomingVersion)
      && serializedResourceRefs === prevResourceRefsJson
      && groupContextRepresentationsMatch(
        { msgType: String(prev.msg_type), text: String(prev.text ?? ''), mentions: prevMentions, ...(typeof prev.raw_text === 'string' ? { rawText: prev.raw_text } : {}) },
        { msgType, text, mentions: sanitizedMentions, ...(rawText !== undefined ? { rawText } : {}) });
    if (prev && !backfillPlaceholderTombstone && (prev.content_hash === hash || representationalDuplicate || prevDeleted || staleVersion)) {
      // 三种情况都不分配新 seq：
      //  a) 同正文重复（飞书重推 / history 回填与实时事件重叠）；
      //  b) 已有 tombstone（空占位收到带真实内容的 deleted 历史时除外），撤回终态不被复活或派生冗余 revision；
      //  c) 双方都带平台 update_time 且来的这条更旧（乱序编辑 / 过期回填）——拒绝回退正文。
      //     任一方没有版本号就无法消歧，不走这里，按到达顺序追加（不伪造版本）。
      // 但 history 回填可能带来实时事件缺的元数据（senderName、root/thread/parent），
      // 原地补全到最新 revision 上，不制造无意义 revision。
      const sameCurrentContent = !prevDeleted && (prev.content_hash === hash || representationalDuplicate) && !staleVersion;
      enrichLatestRow(db, prev, {
        ...message,
        conversationScope: knownConversation.conversationScope ?? message.conversationScope,
        rootId: message.rootId || knownConversation.rootId,
        threadId: message.threadId || knownConversation.threadId,
        parentId: message.parentId || knownConversation.parentId,
      }, sameCurrentContent);
      // 保留带结构化 mentions 的那份表示（信息更完整），原地替换，不分配新 seq / revision；
      // 同身份只是显示名变了（@Alice → @Alice Example）也只刷新显示文本。原文与身份
      // 一起进 content_hash，所以不会把不同目标的同名 @ 当成同一条。
      if (!staleVersion && !prevDeleted && representationalDuplicate && sanitizedMentions?.length) {
        db.prepare('UPDATE messages SET text = ?, content_hash = ?, mentions = ?, raw_text = COALESCE(?, raw_text) WHERE chat_id = ? AND message_id = ? AND revision = ?')
          .run(text, hash, serializeMentions(sanitizedMentions), rawText ?? null, chatId, messageId, Number(prev.revision));
      } else if (!staleVersion && !prevDeleted && representationalDuplicate && rawText !== undefined && typeof prev.raw_text !== 'string') {
        db.prepare('UPDATE messages SET raw_text = ? WHERE chat_id = ? AND message_id = ? AND revision = ?')
          .run(rawText, chatId, messageId, Number(prev.revision));
      } else if (!staleVersion && !prevDeleted && prev.content_hash === hash && sanitizedMentions?.length && (text !== String(prev.text ?? '') || !prevMentions)) {
        // Same body and identities (the hash covers both): only the rendering of
        // the display names differs, so refresh the rendering in place.
        db.prepare('UPDATE messages SET text = ?, mentions = ? WHERE chat_id = ? AND message_id = ? AND revision = ?')
          .run(text, serializeMentions(sanitizedMentions), chatId, messageId, Number(prev.revision));
      }
      db.exec('COMMIT;');
      return { seq: Number(prev.seq), revision: Number(prev.revision), inserted: false };
    }
    const revision = prev ? Number(prev.revision) + 1 : 0;
    // history 通常不带 recallTime。占位回填必须继承已观察到的撤回时间，否则较旧 createTime 会让
    // 容量淘汰先删真实 tombstone、独留可再次回填的空占位；相同有效时间下 seq 顺序会先淘汰旧占位。
    const persistedDeletedAt = deletedAt ?? (backfillPlaceholderTombstone
      ? normalizeOptionalNonNegativeInt(prev?.deleted_at)
      : undefined);
    const res = db.prepare(`
      INSERT INTO messages (
        chat_id, message_id, revision, root_id, thread_id, parent_id, conversation_scope,
        sender_id, sender_type, sender_name, msg_type, text, create_time, update_time, card_content_version, card_observed_at,
        resource_refs, mentions, raw_text, source_app_id, deleted, deleted_at, content_hash, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      chatId, messageId, revision,
      message.rootId || knownConversation.rootId || null, message.threadId || knownConversation.threadId || null, message.parentId || knownConversation.parentId || null,
      knownConversation.conversationScope ?? normalizeConversationScope(message.conversationScope) ?? null,
      message.senderId ?? '', message.senderType ?? 'unknown', message.senderName ?? null,
      msgType, text, createTime,
      incomingVersion ?? null,
      normalizeCardContentVersion(message.cardContentVersion) ?? null,
      message.cardContentVersion === 1 ? normalizeVersion(message.cardObservedAt) ?? null : null,
      serializedResourceRefs, serializeMentions(sanitizedMentions), rawText ?? null, message.sourceAppId ?? larkAppId,
      message.deleted ? 1 : 0, persistedDeletedAt ?? null, hash, now,
    );
    db.exec('COMMIT;');
    const seq = Number(res.lastInsertRowid);
    recordInsertAndMaybeAutoPrune(handle, larkAppId, chatId, retention, now);
    return { seq, revision, inserted: true };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  }
}

/** 撤回 / 删除：在单个 BEGIN IMMEDIATE 事务内原子读取最新 revision 并追加 tombstone revision。从未观察到的消息写入占位 tombstone。 */
export function markGroupContextMessageDeleted(
  larkAppId: string,
  chatId: string,
  messageId: string,
  opts: { deletedAt?: number; sourceAppId?: string } = {},
): UpsertResult {
  assertAppIdBounded(larkAppId);
  requireNonEmpty(messageId, 'messageId');
  requireNonEmpty(chatId, 'chatId');
  assertBoundedString(opts.sourceAppId, 'sourceAppId', MAX_ID_LENGTH);

  const handle = open(larkAppId);
  const { db } = handle;
  const now = Date.now();

  db.exec('BEGIN IMMEDIATE;');
  try {
    const prev = latestRow(db, chatId, messageId);
    if (prev && Number(prev.deleted) === 1) {
      db.exec('COMMIT;');
      return { seq: Number(prev.seq), revision: Number(prev.revision), inserted: false };
    }
    const knownConversation = knownConversationMetadata(db, prev);
    const prevDeletedAt = prev ? normalizeOptionalNonNegativeInt(prev.deleted_at) : undefined;
    const deletedAt = normalizeOptionalNonNegativeInt(opts.deletedAt) ?? prevDeletedAt ?? now;
    const resourceRefs = prev ? parseResourceRefs(prev.resource_refs) : [];
    const mentions = prev ? parseMentions(prev.mentions) : undefined;
    const rawText = prev && typeof prev.raw_text === 'string' ? prev.raw_text : undefined;
    const text = prev ? String(prev.text ?? '') : '';
    const msgType = prev ? String(prev.msg_type ?? 'unknown') : 'unknown';
    const senderId = prev ? String(prev.sender_id ?? '') : '';
    const senderType = prev ? String(prev.sender_type ?? 'unknown') : 'unknown';
    const senderName = prev?.sender_name ?? null;
    const createTime = prev ? normalizeNonNegativeInt(prev.create_time, 0) : deletedAt;
    const cardContentVersion = prev ? normalizeCardContentVersion(prev.card_content_version) : undefined;
    const cardObservedAt = cardContentVersion === 1 ? normalizeVersion(prev?.card_observed_at) : undefined;
    const sourceAppId = prev ? String(prev.source_app_id ?? larkAppId) : (opts.sourceAppId ?? larkAppId);
    const hash = contentHash({ msgType, text, rawText, mentions, resourceRefs, deleted: true });
    const revision = prev ? Number(prev.revision) + 1 : 0;

    // 不带上读到的 updateTime：撤回没有自己的编辑版本，tombstone 行的 update_time 保持 NULL。
    const res = db.prepare(`
      INSERT INTO messages (
        chat_id, message_id, revision, root_id, thread_id, parent_id, conversation_scope,
        sender_id, sender_type, sender_name, msg_type, text, create_time, update_time, card_content_version, card_observed_at,
        resource_refs, mentions, raw_text, source_app_id, deleted, deleted_at, content_hash, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      chatId, messageId, revision,
      knownConversation.rootId ?? null, knownConversation.threadId ?? null, knownConversation.parentId ?? null,
      knownConversation.conversationScope ?? null,
      senderId, senderType, senderName,
      msgType, text, createTime,
      null,
      cardContentVersion ?? null,
      cardObservedAt ?? null,
      JSON.stringify(resourceRefs), serializeMentions(mentions), rawText ?? null, sourceAppId,
      1, deletedAt, hash, now,
    );
    db.exec('COMMIT;');
    const seq = Number(res.lastInsertRowid);
    recordInsertAndMaybeAutoPrune(handle, larkAppId, chatId, {}, now);
    return { seq, revision, inserted: true };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  }
}

function chatMeta(db: DatabaseSyncLike, chatId: string): { prunedThroughSeq: number; prunedCount: number } {
  const row = db.prepare('SELECT pruned_through_seq, pruned_count FROM chat_meta WHERE chat_id = ?').get(chatId) as any;
  return {
    prunedThroughSeq: Number(row?.pruned_through_seq ?? 0),
    prunedCount: Number(row?.pruned_count ?? 0),
  };
}

function withReadTransaction<T>(db: DatabaseSyncLike, fn: () => T): T {
  db.exec('BEGIN DEFERRED;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  }
}

export function listGroupContextMessages(larkAppId: string, chatId: string, opts: ListOptions = {}): ListResult {
  assertAppIdBounded(larkAppId);
  requireNonEmpty(chatId, 'chatId');
  const { db } = open(larkAppId);
  const parsedAfterSeq = normalizeFiniteInt(opts.afterSeq);
  const afterSeq = parsedAfterSeq !== undefined && parsedAfterSeq > 0 ? parsedAfterSeq : 0;
  const parsedLimit = normalizeFiniteInt(opts.limit);
  let limit = parsedLimit !== undefined && parsedLimit > 0 ? parsedLimit : DEFAULT_LIST_LIMIT;
  if (limit > MAX_LIST_LIMIT) limit = MAX_LIST_LIMIT;

  const where: string[] = ['m.chat_id = ?', 'm.seq > ?'];
  const params: unknown[] = [chatId, afterSeq];
  const throughSeqFilter = normalizeFiniteInt(opts.throughSeq);
  if (throughSeqFilter !== undefined) { where.push('m.seq <= ?'); params.push(throughSeqFilter); }
  const beforeCreateTimeFilter = normalizeFiniteInt(opts.beforeCreateTime);
  if (beforeCreateTimeFilter !== undefined) { where.push('m.create_time < ?'); params.push(beforeCreateTimeFilter); }
  if (opts.rootId !== undefined) { where.push('m.root_id = ?'); params.push(opts.rootId); }

  const { rows, meta } = withReadTransaction(db, () => {
    const selectedRows = db.prepare(`
      SELECT m.*, (
        SELECT MAX(revision) FROM messages x WHERE x.chat_id = m.chat_id AND x.message_id = m.message_id
      ) AS latest_revision
      FROM messages m
      WHERE ${where.join(' AND ')}
      ORDER BY m.seq ASC
      LIMIT ?
    `).all(...params, limit + 1) as any[];
    const snapshotMeta = chatMeta(db, chatId);
    return { rows: selectedRows, meta: snapshotMeta };
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const messages = page.map(r => rowToRecord(r, Number(r.latest_revision)));
  const throughSeq = messages.length > 0 ? messages[messages.length - 1].seq : afterSeq;

  const retentionGap = meta.prunedCount > 0 && afterSeq < meta.prunedThroughSeq
    ? { prunedThroughSeq: meta.prunedThroughSeq, prunedCount: meta.prunedCount }
    : undefined;

  return { messages, hasMore, throughSeq, ...(retentionGap ? { retentionGap } : {}) };
}

export function getGroupContextHead(larkAppId: string, chatId: string): GroupContextHead {
  assertAppIdBounded(larkAppId);
  requireNonEmpty(chatId, 'chatId');
  const { db } = open(larkAppId);
  const { row, meta } = withReadTransaction(db, () => {
    const summaryRow = db.prepare(
      'SELECT MAX(seq) AS head_seq, MIN(seq) AS oldest_seq, COUNT(*) AS cnt, MAX(create_time) AS newest_ctime FROM messages WHERE chat_id = ?',
    ).get(chatId) as any;
    const snapshotMeta = chatMeta(db, chatId);
    return { row: summaryRow, meta: snapshotMeta };
  });
  const count = Number(row?.cnt ?? 0);
  const newestCtime = row?.newest_ctime != null ? normalizeOptionalNonNegativeInt(row.newest_ctime) : undefined;
  return {
    headSeq: Number(row?.head_seq ?? 0),
    count,
    oldestSeq: Number(row?.oldest_seq ?? 0),
    newestCreateTime: count > 0 ? newestCtime : undefined,
    prunedThroughSeq: meta.prunedThroughSeq,
    prunedCount: meta.prunedCount,
  };
}

/** 最新 revision；没有记录返回 undefined。 */
export function getGroupContextMessage(larkAppId: string, chatId: string, messageId: string): GroupContextMessageRecord | undefined {
  assertAppIdBounded(larkAppId);
  requireNonEmpty(chatId, 'chatId');
  requireNonEmpty(messageId, 'messageId');
  const { db } = open(larkAppId);
  const row = latestRow(db, chatId, messageId);
  return row ? rowToRecord(row, Number(row.revision)) : undefined;
}

export type GroupContextChatIdLookup =
  | { kind: 'missing' }
  | { kind: 'unique'; chatId: string }
  | { kind: 'ambiguous' };

/**
 * 无 chat_id 的撤回事件必须区分“没有本地记录”和“本地归属有歧义”。
 * 跨群重复返回 ambiguous，调用方不得退回 receive partition 后照常写入。
 */
export function lookupGroupContextChatId(larkAppId: string, messageId: string): GroupContextChatIdLookup {
  assertAppIdBounded(larkAppId);
  requireNonEmpty(messageId, 'messageId');
  // A chatless recall is also possible when group context is disabled. Do not
  // create a fresh per-app database merely to discover that there is no row.
  if (!handles.has(larkAppId) && !existsSync(groupContextDbPath(larkAppId))) return { kind: 'missing' };
  const { db } = open(larkAppId);
  const rows = db.prepare(
    'SELECT DISTINCT chat_id FROM messages WHERE message_id = ? ORDER BY chat_id LIMIT 2',
  ).all(messageId) as Array<{ chat_id?: unknown }>;
  if (rows.length === 0) return { kind: 'missing' };
  const chatId = rows.length === 1 ? rows[0]?.chat_id : undefined;
  return typeof chatId === 'string' && chatId ? { kind: 'unique', chatId } : { kind: 'ambiguous' };
}

/** 消息的「有效时间」：创建、已知编辑、撤回里最晚的一个。淘汰只按它排序，不按 seq。 */
const EFFECTIVE_TIME_SQL = 'MAX(create_time, COALESCE(update_time, 0), COALESCE(deleted_at, 0))';

/**
 * 按 maxAgeMs / maxRows 淘汰**聊天时间最旧**的记录，并把淘汰区间记入 chat_meta。
 *
 * seq 只表示接收 / 修订顺序：history 回填是新→旧返回的，迟到的老消息会拿到更大的 seq，
 * 所以 seq 既不能当聊天新旧用，也不能当容量淘汰的依据。这里按有效时间
 * （max(createTime, updateTime, deletedAt)）升序删，seq 只作同时间的稳定 tie-break。
 * prunedThroughSeq 记录的是「被淘汰记录里最大的 seq」= 有缺口的最大序号：
 * <= 它的区间**可能**不完整，不表示更小的序号全没了。
 */
export function pruneGroupContext(larkAppId: string, chatId: string, opts: RetentionOptions = {}): PruneResult {
  assertAppIdBounded(larkAppId);
  requireNonEmpty(chatId, 'chatId');
  const { db } = open(larkAppId);
  const now = normalizeNow(opts.now);
  const rawMaxAgeMs = opts.maxAgeMs;
  const maxAgeMs = typeof rawMaxAgeMs === 'number' && Number.isFinite(rawMaxAgeMs) && rawMaxAgeMs >= 0
    ? Math.trunc(rawMaxAgeMs)
    : DEFAULT_MAX_AGE_MS;
  const rawMaxRows = opts.maxRows;
  const maxRows = typeof rawMaxRows === 'number' && Number.isFinite(rawMaxRows) && Math.trunc(rawMaxRows) >= 1
    ? Math.trunc(rawMaxRows)
    : DEFAULT_MAX_ROWS;
  const cutoffTime = maxAgeMs >= now ? 0 : now - maxAgeMs;

  db.exec('BEGIN IMMEDIATE;');
  try {
    let prunedThroughSeq = 0;
    let prunedCount = 0;
    // 1) 按年龄：有效时间早于 cutoff 的全部淘汰
    const aged = db.prepare(
      `SELECT MAX(seq) AS s, COUNT(*) AS c FROM messages WHERE chat_id = ? AND ${EFFECTIVE_TIME_SQL} < ?`,
    ).get(chatId, cutoffTime) as any;
    if (Number(aged?.c ?? 0) > 0) {
      db.prepare(`DELETE FROM messages WHERE chat_id = ? AND ${EFFECTIVE_TIME_SQL} < ?`).run(chatId, cutoffTime);
      prunedThroughSeq = Math.max(prunedThroughSeq, Number(aged.s));
      prunedCount += Number(aged.c);
    }
    // 2) 按条数：超出 maxRows 的部分按有效时间最旧淘汰（seq 作 tie-break）
    const total = Number((db.prepare('SELECT COUNT(*) AS c FROM messages WHERE chat_id = ?').get(chatId) as any)?.c ?? 0);
    if (total > maxRows) {
      const excess = total - maxRows;
      const victims = `SELECT seq FROM messages WHERE chat_id = ? ORDER BY ${EFFECTIVE_TIME_SQL} ASC, seq ASC LIMIT ?`;
      const stat = db.prepare(`SELECT MAX(seq) AS s, COUNT(*) AS c FROM (${victims})`).get(chatId, excess) as any;
      if (Number(stat?.c ?? 0) > 0) {
        db.prepare(`DELETE FROM messages WHERE chat_id = ? AND seq IN (${victims})`).run(chatId, chatId, excess);
        prunedThroughSeq = Math.max(prunedThroughSeq, Number(stat.s));
        prunedCount += Number(stat.c);
      }
    }
    if (prunedCount > 0) {
      const meta = chatMeta(db, chatId);
      db.prepare(`
        INSERT INTO chat_meta (chat_id, pruned_through_seq, pruned_count) VALUES (?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET pruned_through_seq = excluded.pruned_through_seq, pruned_count = excluded.pruned_count
      `).run(chatId, Math.max(meta.prunedThroughSeq, prunedThroughSeq), meta.prunedCount + prunedCount);
      prunedThroughSeq = Math.max(meta.prunedThroughSeq, prunedThroughSeq);
    } else {
      prunedThroughSeq = chatMeta(db, chatId).prunedThroughSeq;
    }
    db.exec('COMMIT;');
    return { prunedCount, prunedThroughSeq };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  }
}

/** 关闭并清空进程内句柄（测试 / 模拟重启用）。 */
export function _resetGroupContextStoreForTest(): void {
  for (const h of handles.values()) {
    try { h.db.close(); } catch { /* ignore */ }
  }
  handles.clear();
}
