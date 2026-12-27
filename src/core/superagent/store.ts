/**
 * Super-Agent SQLite 持久层（`<dataDir>/superagent.sqlite`）。
 *
 * 按 `router_app_id` 分区，支持多 Bot 共用同机 dataDir 而不互相污染：
 *   - `sa_ticket_seq`：每 Bot 单调自增的工单编号（T-1, T-2, …）
 *   - `sa_tickets`：业务工单，生命周期与底层 CLI Session 解耦
 *   - `sa_subscriptions`：Ticket ↔ Thread / AnchorMsg / External 的 N:M 订阅关系
 *   - `sa_routing_events`：入站消息去重、投递状态与 Handback 计数防环账本
 *
 * 复用 `sqlite-compat.ts`（Node 22+ `node:sqlite` 与 Bun `bun:sqlite` 双引擎），
 * 仅在开启 Super-Agent 的 daemon 首次使用时懒创建文件。
 */
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../../services/sqlite-compat.js';
import {
  SUPERAGENT_LIMITS,
  isTicketActiveStatus,
  truncateField,
  type SuperAgentEventStatus,
  type SuperAgentExternalTurn,
  type SuperAgentExternalTurnStatus,
  type SuperAgentRoutingEvent,
  type SuperAgentRoutingPath,
  type SuperAgentSubscription,
  type SuperAgentSubscriptionKind,
  type SuperAgentTicket,
  type SuperAgentTicketStatus,
  type SuperAgentWorkerTurnClaim,
} from './model.js';

export const SUPERAGENT_DB_FILENAME = 'superagent.sqlite';
const SCHEMA_VERSION = 12;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const JOURNAL_SIZE_LIMIT_BYTES = 16_777_216;
const RECOVER_LOCK_STALE_MS = 30_000;
const RECOVER_LOCK_WAIT_MS = 5_000;
const RECOVER_LOCK_RETRY_MS = 25;
const MAX_SUBSCRIPTION_TICKET_LIMIT = 200;
const MAX_WORKER_BINDING_CANDIDATE_LIMIT = 200;
const SQLITE_SIDE_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export interface SuperAgentStoreOptions {
  busyTimeoutMs?: number;
}

class SuperAgentStoreNonRecoverableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SuperAgentStoreNonRecoverableError';
  }
}

class SuperAgentStoreCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SuperAgentStoreCorruptError';
  }
}

function isInMemoryDbPath(dbPath: string): boolean {
  return dbPath === ':memory:';
}

function lstatOptional(filePath: string): Stats | undefined {
  try {
    return lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined;
    throw err;
  }
}

function assertSafeDbDirectory(dbPath: string): void {
  const dir = dirname(dbPath);
  const existing = lstatOptional(dir);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new SuperAgentStoreNonRecoverableError(
        `Refusing to open SuperAgent store in symlink directory: ${dir}`,
      );
    }
    if (!existing.isDirectory()) {
      throw new SuperAgentStoreNonRecoverableError(
        `Refusing to open SuperAgent store: parent path is not a directory: ${dir}`,
      );
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const verified = lstatSync(dir);
  if (verified.isSymbolicLink() || !verified.isDirectory()) {
    throw new SuperAgentStoreNonRecoverableError(
      `Refusing to open SuperAgent store: invalid or symlink parent directory: ${dir}`,
    );
  }
}

function assertSafeSqliteFiles(dbPath: string): void {
  for (const suffix of SQLITE_SIDE_SUFFIXES) {
    const filePath = `${dbPath}${suffix}`;
    const st = lstatOptional(filePath);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      throw new SuperAgentStoreNonRecoverableError(
        `Refusing to open SuperAgent store: symlink path rejected (${filePath})`,
      );
    }
    if (!st.isFile()) {
      throw new SuperAgentStoreNonRecoverableError(
        `Refusing to open SuperAgent store: non-regular file rejected (${filePath})`,
      );
    }
  }
}

function tightenSqliteFileModes(dbPath: string): void {
  for (const suffix of SQLITE_SIDE_SUFFIXES) {
    const filePath = `${dbPath}${suffix}`;
    const st = lstatOptional(filePath);
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SuperAgentStoreNonRecoverableError(
        `Refusing to chmod symlink or non-regular SQLite file (${filePath})`,
      );
    }
    try { chmodSync(filePath, 0o600); } catch { /* Windows / 权限不可改时忽略 */ }
  }
}

function isConfirmedSqliteCorruption(err: unknown): boolean {
  if (err instanceof SuperAgentStoreCorruptError) return true;
  if (err instanceof SuperAgentStoreNonRecoverableError) return false;
  const record = (err && typeof err === 'object' ? err : {}) as {
    name?: unknown;
    code?: unknown;
    errcode?: unknown;
    errno?: unknown;
    errstr?: unknown;
    message?: unknown;
  };
  const code = typeof record.code === 'string' ? record.code : '';
  const name = typeof record.name === 'string' ? record.name : '';
  const message = typeof record.message === 'string' ? record.message : String(err ?? '');
  const errstr = typeof record.errstr === 'string' ? record.errstr : '';
  const text = `${message} ${errstr}`;

  const nonCorruptCodes = new Set([
    'EACCES',
    'EPERM',
    'EROFS',
    'ENOSPC',
    'ENOENT',
    'EISDIR',
    'ENOTDIR',
    'ELOOP',
    'EMFILE',
    'ENFILE',
    'SQLITE_BUSY',
    'SQLITE_LOCKED',
    'SQLITE_CANTOPEN',
    'SQLITE_READONLY',
    'SQLITE_PERM',
    'SQLITE_IOERR',
    'SQLITE_FULL',
  ]);
  if (nonCorruptCodes.has(code)) return false;

  const primaryErrcode = typeof record.errcode === 'number' ? record.errcode & 0xff : undefined;
  const sqliteErrno = name === 'SQLiteError' && typeof record.errno === 'number'
    ? record.errno & 0xff
    : undefined;
  const nonCorruptNumeric = new Set([3, 5, 6, 8, 10, 13, 14]);
  if (
    (primaryErrcode !== undefined && nonCorruptNumeric.has(primaryErrcode))
    || (sqliteErrno !== undefined && nonCorruptNumeric.has(sqliteErrno))
  ) {
    return false;
  }
  if (/\bSQLITE_BUSY\b|\bSQLITE_LOCKED\b|\bSQLITE_CANTOPEN\b|\bSQLITE_READONLY\b|\bSQLITE_PERM\b|\bSQLITE_IOERR\b|\bSQLITE_FULL\b|database is locked|database is busy|permission denied|unable to open database|attempt to write a readonly database/i.test(text)) {
    return false;
  }

  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') return true;
  if (primaryErrcode === 11 || primaryErrcode === 26) return true;
  if (sqliteErrno === 11 || sqliteErrno === 26) return true;
  return /\bSQLITE_CORRUPT\b|\bSQLITE_NOTADB\b|file is not a database|database disk image is malformed|database is malformed/i.test(text);
}

function isSqliteBusyError(err: unknown): boolean {
  const record = (err && typeof err === 'object' ? err : {}) as {
    name?: unknown;
    code?: unknown;
    errcode?: unknown;
    errno?: unknown;
    errstr?: unknown;
    message?: unknown;
  };
  const code = typeof record.code === 'string' ? record.code : '';
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return true;
  const primaryErrcode = typeof record.errcode === 'number' ? record.errcode & 0xff : undefined;
  if (primaryErrcode === 5 || primaryErrcode === 6) return true;
  const sqliteErrno = record.name === 'SQLiteError' && typeof record.errno === 'number'
    ? record.errno & 0xff
    : undefined;
  if (sqliteErrno === 5 || sqliteErrno === 6) return true;
  const text = `${typeof record.message === 'string' ? record.message : ''} ${typeof record.errstr === 'string' ? record.errstr : ''}`;
  return /\bSQLITE_BUSY\b|\bSQLITE_LOCKED\b|database is locked|database is busy/i.test(text);
}

function enableWalModeWithRetry(db: DatabaseSyncLike, busyTimeoutMs: number): void {
  const deadline = Date.now() + busyTimeoutMs;
  for (;;) {
    try {
      const current = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
      if (current?.journal_mode?.toLowerCase() === 'wal') return;
      db.exec('PRAGMA journal_mode = WAL;');
      return;
    } catch (err) {
      if (!isSqliteBusyError(err) || Date.now() >= deadline) throw err;
      sleepSyncMs(10 + (process.pid % 15));
    }
  }
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

function pickQuarantinePath(filePath: string, stamp: string): string {
  const base = `${filePath}.corrupt-${stamp}`;
  if (!lstatOptional(base)) return base;
  for (let i = 1; i <= 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!lstatOptional(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

function withRecoveryLock<T>(dbPath: string, fn: () => T): T {
  const lockPath = `${dbPath}.recover.lock`;
  const openFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR
    | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const deadline = Date.now() + RECOVER_LOCK_WAIT_MS;
  let lockIdentity: { dev: number; ino: number } | undefined;

  for (;;) {
    try {
      const fd = openSync(lockPath, openFlags, 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      const acquired = lstatOptional(lockPath);
      if (acquired && !acquired.isSymbolicLink() && acquired.isFile()) {
        lockIdentity = { dev: acquired.dev, ino: acquired.ino };
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ELOOP') {
        throw new SuperAgentStoreNonRecoverableError(`Refusing symlink recovery lock: ${lockPath}`);
      }
      if (code !== 'EEXIST') throw err;

      const existing = lstatOptional(lockPath);
      if (!existing) continue;
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new SuperAgentStoreNonRecoverableError(
          `Refusing non-regular or symlink recovery lock: ${lockPath}`,
        );
      }
      if (Date.now() - existing.mtimeMs >= RECOVER_LOCK_STALE_MS) {
        const recheck = lstatOptional(lockPath);
        if (
          recheck
          && !recheck.isSymbolicLink()
          && recheck.isFile()
          && recheck.dev === existing.dev
          && recheck.ino === existing.ino
        ) {
          try {
            unlinkSync(lockPath);
          } catch (unlinkErr) {
            if ((unlinkErr as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw unlinkErr;
          }
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new SuperAgentStoreNonRecoverableError(
          `Timed out waiting for SuperAgent store recovery lock: ${lockPath}`,
        );
      }
      sleepSyncMs(RECOVER_LOCK_RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    const current = lstatOptional(lockPath);
    if (
      current
      && !current.isSymbolicLink()
      && current.isFile()
      && (!lockIdentity || (current.dev === lockIdentity.dev && current.ino === lockIdentity.ino))
    ) {
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }
}

function runInTxOn<T>(
  db: DatabaseSyncLike,
  fn: () => T,
  shouldCommit: (result: T) => boolean = () => true,
): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(shouldCommit(result) ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export interface SuperAgentRouterState {
  routerAppId: string;
  homeChatId?: string;
  lastOriginChatId?: string;
  lastOriginMessageId?: string;
  updatedAt: number;
}

export interface CreateTicketInput {
  routerAppId: string;
  title: string;
  summary?: string;
  status?: SuperAgentTicketStatus;
  originChatId: string;
  originMessageId?: string;
  ownerOpenId?: string;
  workerAppId?: string;
  workerChatId?: string;
  workerThreadRoot?: string;
  workerThreadId?: string;
  workerSessionId?: string;
  workingDir?: string;
  initialSubscriptions?: Array<{ kind: SuperAgentSubscriptionKind; chatId: string; refId: string }>;
  now?: number;
}

export interface AdoptWorkerBindingInput extends CreateTicketInput {
  workerAppId: string;
  workerChatId: string;
  workerSessionId: string;
  externalRequestId?: string;
  externalChatId?: string;
  externalThreadId?: string;
  workerTurnId?: (ticketId: string) => string;
}

export type AdoptWorkerBindingResult =
  | { ok: true; ticket: SuperAgentTicket; reused: boolean }
  | { ok: false; reason: 'worker_bound_elsewhere' | 'worker_binding_conflict' | 'external_turn_not_pending'; ticketId?: string; routerAppId?: string };

export type CreateTicketWithExternalBindingResult =
  | { ok: true; ticket: SuperAgentTicket }
  | { ok: false; reason: 'external_turn_not_pending'; ticketId?: string };

export interface UpdateTicketInput {
  title?: string;
  summary?: string;
  status?: SuperAgentTicketStatus;
  workerAppId?: string;
  workerChatId?: string;
  workerThreadRoot?: string;
  workerThreadId?: string;
  workerSessionId?: string;
  originChatId?: string;
  originMessageId?: string;
  workingDir?: string;
  lastRoutedAt?: number;
  now?: number;
}

export interface ClaimRoutingEventInput {
  routerAppId: string;
  sourceChatId: string;
  sourceMessageId: string;
  sourcePreview?: string;
  parentMessageId?: string;
  rootMessageId?: string;
  path: SuperAgentRoutingPath;
  ticketId?: string;
  targetAppId?: string;
  targetChatId?: string;
  targetThreadRoot?: string;
  detail?: string;
  leaseOwner?: string;
  /** 首次认领先原子分配的逐工单回合；failed/restart 重领只读取原映射。 */
  turnClaims?: Array<{ ticketId: string; turnId: string }>;
  /** 仅供崩溃恢复使用的完整入站序列化载荷；投递交接后清除。 */
  recoveryPayload?: string;
  now?: number;
}

export type ClaimRoutingEventResult =
  | { claimed: true; reclaimed: boolean; event: SuperAgentRoutingEvent }
  | { claimed: false; existing: SuperAgentRoutingEvent };

export interface SuperAgentRoutingRecovery {
  event: SuperAgentRoutingEvent;
  recoveryPayload?: string;
}

export interface SuperAgentExternalRecovery {
  turn: SuperAgentExternalTurn;
  requestPayload?: string;
}

export interface SuperAgentRelayReceipt {
  routerAppId: string;
  sessionId: string;
  turnId: string;
  ticketId: string;
  kind: 'explicit' | 'auto';
  globalMessageId: string;
  createdAt: number;
}

/** finalOnly 入口的内部完成事件持久投递记录：注入失败时保留完整正文供后台重试。 */
export interface SuperAgentInternalCompletion {
  routerAppId: string;
  turnId: string;
  ticketId: string;
  originChatId: string;
  targetChatId: string;
  prompt: string;
  status: 'pending' | 'delivered' | 'failed' | 'cancelled';
  attempts: number;
  lastError?: string;
  stale: boolean;
  /** 恢复时把旧 staleTurn=false 提示降级为更正提示后置真；后续投递使用独立的更正 turnId，避免被旧提示的会话收据去重。 */
  corrective: boolean;
  ownerOpenId?: string;
  sessionTitle?: string;
  workerSessionId?: string;
  workerTurnId?: string;
  receiptKind?: 'explicit' | 'auto';
  notifiedAt?: number;
  nextAttemptAt: number;
  createdAt: number;
  updatedAt: number;
}

/** finalOnly 脱敏失败通知持久队列：发送失败可重试、成功后确认避免重复。 */
export interface SuperAgentFailureNotice {
  routerAppId: string;
  noticeKey: string;
  content: string;
  status: 'pending' | 'sent';
  attempts: number;
  lastError?: string;
  nextAttemptAt: number;
  claimedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type RecordHandbackResult =
  | { ok: true; event: SuperAgentRoutingEvent }
  | { ok: false; reason: 'handback_limit_exceeded'; handbackCount: number; maxHandbacks: number };

interface TicketRow {
  ticket_id: string;
  router_app_id: string;
  seq: number;
  title: string;
  summary: string;
  status: string;
  origin_chat_id: string;
  origin_message_id: string | null;
  owner_open_id: string | null;
  worker_app_id: string | null;
  worker_chat_id: string | null;
  worker_thread_root: string | null;
  worker_thread_id: string | null;
  worker_session_id: string | null;
  working_dir: string | null;
  created_at: number;
  updated_at: number;
  last_routed_at: number;
  handback_count: number;
  active_worker_generation: number;
  active_worker_turn_id: string | null;
  completed_worker_generation: number | null;
}

interface SubscriptionRow {
  sub_id: number;
  router_app_id: string;
  ticket_id: string;
  kind: string;
  chat_id: string;
  ref_id: string;
  active: number;
  created_at: number;
  unsubscribed_at: number | null;
}

interface RoutingEventRow {
  event_id: number;
  router_app_id: string;
  source_chat_id: string;
  source_message_id: string;
  source_preview: string | null;
  parent_message_id: string | null;
  root_message_id: string | null;
  path: string;
  ticket_id: string | null;
  target_app_id: string | null;
  target_chat_id: string | null;
  target_thread_root: string | null;
  status: string;
  lease_owner: string | null;
  lease_attempt: number;
  delivered_ticket_ids: string | null;
  worker_turns: string | null;
  handback_count: number;
  detail: string | null;
  recovery_payload: string | null;
  created_at: number;
  updated_at: number;
}

function rowToTicket(row: TicketRow): SuperAgentTicket {
  return {
    ticketId: row.ticket_id,
    routerAppId: row.router_app_id,
    seq: Number(row.seq),
    title: row.title,
    summary: row.summary,
    status: row.status as SuperAgentTicketStatus,
    originChatId: row.origin_chat_id,
    ...(row.origin_message_id ? { originMessageId: row.origin_message_id } : {}),
    ...(row.owner_open_id ? { ownerOpenId: row.owner_open_id } : {}),
    ...(row.worker_app_id ? { workerAppId: row.worker_app_id } : {}),
    ...(row.worker_chat_id ? { workerChatId: row.worker_chat_id } : {}),
    ...(row.worker_thread_root ? { workerThreadRoot: row.worker_thread_root } : {}),
    ...(row.worker_thread_id ? { workerThreadId: row.worker_thread_id } : {}),
    ...(row.worker_session_id ? { workerSessionId: row.worker_session_id } : {}),
    ...(row.working_dir ? { workingDir: row.working_dir } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastRoutedAt: Number(row.last_routed_at),
    handbackCount: Number(row.handback_count ?? 0),
    activeWorkerGeneration: Number(row.active_worker_generation ?? 0),
    ...(row.active_worker_turn_id ? { activeWorkerTurnId: row.active_worker_turn_id } : {}),
    ...(row.completed_worker_generation !== null && row.completed_worker_generation !== undefined
      ? { completedWorkerGeneration: Number(row.completed_worker_generation) }
      : {}),
  };
}

function rowToSubscription(row: SubscriptionRow): SuperAgentSubscription {
  return {
    subId: Number(row.sub_id),
    routerAppId: row.router_app_id,
    ticketId: row.ticket_id,
    kind: row.kind as SuperAgentSubscriptionKind,
    chatId: row.chat_id,
    refId: row.ref_id,
    active: Number(row.active) === 1,
    createdAt: Number(row.created_at),
    ...(row.unsubscribed_at !== null && row.unsubscribed_at !== undefined
      ? { unsubscribedAt: Number(row.unsubscribed_at) }
      : {}),
  };
}

function parseStoredStringArray(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.every(v => typeof v === 'string') ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseStoredWorkerTurns(raw: string | null): Record<string, SuperAgentWorkerTurnClaim> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const entries = Object.entries(parsed).filter((entry): entry is [string, SuperAgentWorkerTurnClaim] => {
      const value = entry[1] as SuperAgentWorkerTurnClaim | undefined;
      return !!value && typeof value.turnId === 'string' && Number.isFinite(value.generation);
    });
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  } catch {
    return undefined;
  }
}

function rowToRoutingEvent(row: RoutingEventRow): SuperAgentRoutingEvent {
  return {
    eventId: Number(row.event_id),
    routerAppId: row.router_app_id,
    sourceChatId: row.source_chat_id,
    sourceMessageId: row.source_message_id,
    ...(row.source_preview ? { sourcePreview: row.source_preview } : {}),
    ...(row.parent_message_id ? { parentMessageId: row.parent_message_id } : {}),
    ...(row.root_message_id ? { rootMessageId: row.root_message_id } : {}),
    path: row.path as SuperAgentRoutingPath,
    ...(row.ticket_id ? { ticketId: row.ticket_id } : {}),
    ...(row.target_app_id ? { targetAppId: row.target_app_id } : {}),
    ...(row.target_chat_id ? { targetChatId: row.target_chat_id } : {}),
    ...(row.target_thread_root ? { targetThreadRoot: row.target_thread_root } : {}),
    status: row.status as SuperAgentEventStatus,
    ...(row.lease_owner ? { leaseOwner: row.lease_owner } : {}),
    leaseAttempt: Number(row.lease_attempt ?? 0),
    ...(parseStoredStringArray(row.delivered_ticket_ids) ? { deliveredTicketIds: parseStoredStringArray(row.delivered_ticket_ids)! } : {}),
    ...(parseStoredWorkerTurns(row.worker_turns) ? { workerTurns: parseStoredWorkerTurns(row.worker_turns)! } : {}),
    handbackCount: Number(row.handback_count),
    ...(row.detail ? { detail: row.detail } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

interface ExternalTurnRow {
  request_id: string;
  client_request_id: string | null;
  router_app_id: string;
  external_chat_id: string;
  external_thread_id: string;
  external_message_id: string | null;
  ticket_id: string | null;
  path: string;
  status: string;
  delivery_state: string;
  delivery_attempts: number;
  worker_turn_id: string | null;
  worker_generation: number | null;
  request_payload: string | null;
  reply_text: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

function rowToExternalTurn(row: ExternalTurnRow): SuperAgentExternalTurn {
  return {
    requestId: row.client_request_id ?? row.request_id,
    routerAppId: row.router_app_id,
    externalChatId: row.external_chat_id,
    externalThreadId: row.external_thread_id,
    ...(row.external_message_id ? { externalMessageId: row.external_message_id } : {}),
    ...(row.ticket_id ? { ticketId: row.ticket_id } : {}),
    path: row.path as SuperAgentRoutingPath,
    status: row.status as SuperAgentExternalTurnStatus,
    deliveryState: row.delivery_state === 'dispatching' ? 'dispatching' : 'accepted',
    deliveryAttempts: Number(row.delivery_attempts ?? 1),
    ...(row.worker_turn_id ? { workerTurnId: row.worker_turn_id } : {}),
    ...(row.worker_generation !== null && row.worker_generation !== undefined
      ? { workerGeneration: Number(row.worker_generation) }
      : {}),
    ...(row.reply_text !== null && row.reply_text !== undefined ? { replyText: row.reply_text } : {}),
    ...(row.error ? { error: row.error } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function superAgentDbPath(dataDir: string): string {
  return join(dataDir, SUPERAGENT_DB_FILENAME);
}

export class SuperAgentStore {
  private readonly db: DatabaseSyncLike;
  private closed = false;

  constructor(dbPath: string, opts?: SuperAgentStoreOptions) {
    const rawBusy = opts?.busyTimeoutMs;
    const busyTimeoutMs = typeof rawBusy === 'number' && Number.isFinite(rawBusy) && rawBusy >= 0
      ? Math.floor(rawBusy)
      : DEFAULT_BUSY_TIMEOUT_MS;
    const isMemory = isInMemoryDbPath(dbPath);
    if (!isMemory) {
      assertSafeDbDirectory(dbPath);
      assertSafeSqliteFiles(dbPath);
    }
    this.db = this.openOrRecoverDatabase(dbPath, isMemory, busyTimeoutMs);
  }

  private openOrRecoverDatabase(dbPath: string, isMemory: boolean, busyTimeoutMs: number): DatabaseSyncLike {
    const preOpenStat = !isMemory ? lstatOptional(dbPath) : undefined;
    try {
      return this.openAndInitDatabase(dbPath, isMemory, busyTimeoutMs);
    } catch (err) {
      if (isMemory) {
        throw err;
      }
      if (!isConfirmedSqliteCorruption(err)) {
        // 并发恢复窗口下，对端可能在当前进程打开坏库后立刻原子 rename 隔离该 inode，
        // 导致 macOS 等平台抛出 SQLITE_IOERR_VNODE；仅当确认目标路径 inode 已变化时
        // 才在恢复锁后重开新库，绝不借此触发二次隔离，也不吞掉真实 I/O 或锁错误。
        if (
          !(err instanceof SuperAgentStoreNonRecoverableError)
          && preOpenStat
          && !preOpenStat.isSymbolicLink()
          && preOpenStat.isFile()
        ) {
          const currentStat = lstatOptional(dbPath);
          const replacedUnderfoot = !currentStat
            || currentStat.dev !== preOpenStat.dev
            || currentStat.ino !== preOpenStat.ino;
          if (replacedUnderfoot) {
            return withRecoveryLock(dbPath, () => {
              assertSafeDbDirectory(dbPath);
              assertSafeSqliteFiles(dbPath);
              return this.openAndInitDatabase(dbPath, false, busyTimeoutMs);
            });
          }
        }
        throw err;
      }
      const preLockStat = lstatOptional(dbPath);
      if (!preLockStat) {
        return withRecoveryLock(dbPath, () => {
          assertSafeDbDirectory(dbPath);
          assertSafeSqliteFiles(dbPath);
          return this.openAndInitDatabase(dbPath, false, busyTimeoutMs);
        });
      }
      if (preLockStat.isSymbolicLink() || !preLockStat.isFile()) {
        throw new SuperAgentStoreNonRecoverableError(
          `Refusing to quarantine non-regular or symlink SQLite file: ${dbPath}`,
        );
      }
      const corruptIdentity = { dev: preLockStat.dev, ino: preLockStat.ino };

      return withRecoveryLock(dbPath, () => {
        assertSafeDbDirectory(dbPath);
        assertSafeSqliteFiles(dbPath);
        const lockedStat = lstatOptional(dbPath);
        if (lockedStat) {
          if (lockedStat.isSymbolicLink() || !lockedStat.isFile()) {
            throw new SuperAgentStoreNonRecoverableError(
              `Refusing to quarantine non-regular or symlink SQLite file: ${dbPath}`,
            );
          }
          if (lockedStat.dev === corruptIdentity.dev && lockedStat.ino === corruptIdentity.ino) {
            const stamp = `${Date.now()}-${process.pid}`;
            for (const suffix of SQLITE_SIDE_SUFFIXES) {
              const file = `${dbPath}${suffix}`;
              const st = lstatOptional(file);
              if (!st) continue;
              if (st.isSymbolicLink() || !st.isFile()) {
                throw new SuperAgentStoreNonRecoverableError(
                  `Refusing to quarantine non-regular or symlink SQLite sidecar: ${file}`,
                );
              }
              renameSync(file, pickQuarantinePath(file, stamp));
            }
          }
        }
        return this.openAndInitDatabase(dbPath, false, busyTimeoutMs);
      });
    }
  }

  private openAndInitDatabase(dbPath: string, isMemory: boolean, busyTimeoutMs: number): DatabaseSyncLike {
    const db = openDatabaseSyncOrThrow(dbPath);
    try {
      this.initSchema(db, isMemory, busyTimeoutMs);
      if (!isMemory) {
        tightenSqliteFileModes(dbPath);
      }
      return db;
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      throw err;
    }
  }

  private initSchema(db: DatabaseSyncLike, isMemory: boolean, busyTimeoutMs: number): void {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    if (!isMemory) {
      const checkRows = db.prepare('PRAGMA quick_check(1)').all() as Array<Record<string, unknown>>;
      const checkVal = checkRows.length === 1 ? Object.values(checkRows[0] ?? {})[0] : undefined;
      if (checkRows.length !== 1 || checkVal !== 'ok') {
        const detail = checkRows.map(r => Object.values(r).map(String).join(' ')).join('; ') || 'empty result';
        throw new SuperAgentStoreCorruptError(`PRAGMA quick_check(1) failed: ${detail}`);
      }
    }
    enableWalModeWithRetry(db, busyTimeoutMs);
    db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES};
    `);
    runInTxOn(db, () => {
      const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      const version = Number(versionRow?.user_version ?? 0);
      if (!Number.isInteger(version) || version < 0) {
        throw new SuperAgentStoreNonRecoverableError(
          `Invalid SuperAgent store schema version: ${String(versionRow?.user_version)}`,
        );
      }
      if (version > SCHEMA_VERSION) {
        throw new SuperAgentStoreNonRecoverableError(
          `SuperAgent store schema version ${version} is newer than supported version ${SCHEMA_VERSION}; refusing downgrade open`,
        );
      }
      if (version === 0) {
        db.exec(`
        CREATE TABLE IF NOT EXISTS sa_ticket_seq (
          router_app_id TEXT PRIMARY KEY,
          next_seq INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sa_tickets (
          router_app_id TEXT NOT NULL,
          ticket_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          origin_chat_id TEXT NOT NULL,
          origin_message_id TEXT,
          owner_open_id TEXT,
          worker_app_id TEXT,
          worker_chat_id TEXT,
          worker_thread_root TEXT,
          worker_thread_id TEXT,
          worker_session_id TEXT,
          working_dir TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_routed_at INTEGER NOT NULL,
          handback_count INTEGER NOT NULL DEFAULT 0,
          active_worker_generation INTEGER NOT NULL DEFAULT 0,
          active_worker_turn_id TEXT,
          completed_worker_generation INTEGER,
          PRIMARY KEY (router_app_id, ticket_id)
        );
        CREATE INDEX IF NOT EXISTS idx_sa_tickets_status
          ON sa_tickets (router_app_id, status, last_routed_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sa_tickets_worker_thread
          ON sa_tickets (worker_app_id, worker_chat_id, worker_thread_root);
        CREATE INDEX IF NOT EXISTS idx_sa_tickets_worker_session
          ON sa_tickets (worker_app_id, worker_session_id);

        CREATE TABLE IF NOT EXISTS sa_subscriptions (
          sub_id INTEGER PRIMARY KEY AUTOINCREMENT,
          router_app_id TEXT NOT NULL,
          ticket_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          ref_id TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          unsubscribed_at INTEGER,
          UNIQUE (router_app_id, kind, chat_id, ref_id, ticket_id),
          FOREIGN KEY (router_app_id, ticket_id)
            REFERENCES sa_tickets (router_app_id, ticket_id)
            ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_sa_subs_lookup
          ON sa_subscriptions (router_app_id, kind, chat_id, ref_id, active);
        CREATE INDEX IF NOT EXISTS idx_sa_subs_ticket
          ON sa_subscriptions (router_app_id, ticket_id, active);

        CREATE TABLE IF NOT EXISTS sa_routing_events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT,
          router_app_id TEXT NOT NULL,
          source_chat_id TEXT NOT NULL,
          source_message_id TEXT NOT NULL,
          source_preview TEXT,
          parent_message_id TEXT,
          root_message_id TEXT,
          path TEXT NOT NULL,
          ticket_id TEXT,
          target_app_id TEXT,
          target_chat_id TEXT,
          target_thread_root TEXT,
          status TEXT NOT NULL,
          lease_owner TEXT,
          lease_attempt INTEGER NOT NULL DEFAULT 0,
          delivered_ticket_ids TEXT,
          worker_turns TEXT,
          handback_count INTEGER NOT NULL DEFAULT 0,
          detail TEXT,
          recovery_payload TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (router_app_id, source_message_id)
        );
        CREATE INDEX IF NOT EXISTS idx_sa_events_ticket
          ON sa_routing_events (router_app_id, ticket_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS sa_router_state (
          router_app_id TEXT PRIMARY KEY,
          home_chat_id TEXT,
          last_origin_chat_id TEXT,
          last_origin_message_id TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sa_external_turns (
          request_id TEXT PRIMARY KEY,
          client_request_id TEXT,
          router_app_id TEXT NOT NULL,
          external_chat_id TEXT NOT NULL,
          external_thread_id TEXT NOT NULL,
          external_message_id TEXT,
          ticket_id TEXT,
          path TEXT NOT NULL,
          status TEXT NOT NULL,
          delivery_state TEXT NOT NULL DEFAULT 'dispatching',
          delivery_attempts INTEGER NOT NULL DEFAULT 1,
          worker_turn_id TEXT,
          worker_generation INTEGER,
          request_payload TEXT,
          reply_text TEXT,
          error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sa_ext_turns_ticket
          ON sa_external_turns (router_app_id, ticket_id, status, created_at DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_sa_ext_turns_client_request
          ON sa_external_turns (router_app_id, client_request_id) WHERE client_request_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS sa_relay_receipts (
          router_app_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          ticket_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          global_message_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (router_app_id, session_id, turn_id)
        );
        CREATE TABLE IF NOT EXISTS sa_internal_completions (
          router_app_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          ticket_id TEXT NOT NULL,
          origin_chat_id TEXT NOT NULL,
          target_chat_id TEXT NOT NULL,
          prompt TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          stale INTEGER NOT NULL DEFAULT 0,
          corrective INTEGER NOT NULL DEFAULT 0,
          owner_open_id TEXT,
          session_title TEXT,
          worker_session_id TEXT,
          worker_turn_id TEXT,
          receipt_kind TEXT,
          notified_at INTEGER,
          next_attempt_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (router_app_id, turn_id)
        );
        CREATE TABLE IF NOT EXISTS sa_failure_notices (
          router_app_id TEXT NOT NULL,
          notice_key TEXT NOT NULL,
          content TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          next_attempt_at INTEGER NOT NULL,
          claimed_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (router_app_id, notice_key)
        );

        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
      } else if (version < SCHEMA_VERSION) {
        if (version < 2) {
          const cols = db.prepare('PRAGMA table_info(sa_tickets)').all() as Array<{ name?: string }>;
          if (!cols.some(c => c.name === 'worker_thread_id')) {
            db.exec('ALTER TABLE sa_tickets ADD COLUMN worker_thread_id TEXT;');
          }
        }
        if (version < 3) {
          db.exec(`
            CREATE TABLE IF NOT EXISTS sa_router_state (
              router_app_id TEXT PRIMARY KEY,
              home_chat_id TEXT,
              last_origin_chat_id TEXT,
              last_origin_message_id TEXT,
              updated_at INTEGER NOT NULL
            );
          `);
        }
        if (version < 4) {
          const cols = db.prepare('PRAGMA table_info(sa_routing_events)').all() as Array<{ name?: string }>;
          if (!cols.some(c => c.name === 'source_preview')) {
            db.exec('ALTER TABLE sa_routing_events ADD COLUMN source_preview TEXT;');
          }
        }
        if (version < 5) {
          db.exec(`
            CREATE TABLE IF NOT EXISTS sa_external_turns (
              request_id TEXT PRIMARY KEY,
              router_app_id TEXT NOT NULL,
              external_chat_id TEXT NOT NULL,
              external_thread_id TEXT NOT NULL,
              external_message_id TEXT,
              ticket_id TEXT,
              path TEXT NOT NULL,
              status TEXT NOT NULL,
              reply_text TEXT,
              error TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sa_ext_turns_ticket
              ON sa_external_turns (router_app_id, ticket_id, status, created_at DESC);
          `);
        }
        if (version < 6) {
          const ticketCols = db.prepare('PRAGMA table_info(sa_tickets)').all() as Array<{ name?: string }>;
          if (!ticketCols.some(c => c.name === 'handback_count')) {
            db.exec('ALTER TABLE sa_tickets ADD COLUMN handback_count INTEGER NOT NULL DEFAULT 0;');
          }
          const eventCols = db.prepare('PRAGMA table_info(sa_routing_events)').all() as Array<{ name?: string }>;
          if (!eventCols.some(c => c.name === 'recovery_payload')) {
            db.exec('ALTER TABLE sa_routing_events ADD COLUMN recovery_payload TEXT;');
          }
          if (!eventCols.some(c => c.name === 'delivered_ticket_ids')) {
            db.exec('ALTER TABLE sa_routing_events ADD COLUMN delivered_ticket_ids TEXT;');
          }
          const externalCols = db.prepare('PRAGMA table_info(sa_external_turns)').all() as Array<{ name?: string }>;
          if (!externalCols.some(c => c.name === 'delivery_state')) {
            // 升级前的 pending 无法区分是否已交接，保守按 accepted 处理，绝不自动重放旧任务。
            db.exec("ALTER TABLE sa_external_turns ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'accepted';");
          }
          if (!externalCols.some(c => c.name === 'delivery_attempts')) {
            db.exec('ALTER TABLE sa_external_turns ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 1;');
          }
          if (!externalCols.some(c => c.name === 'request_payload')) {
            db.exec('ALTER TABLE sa_external_turns ADD COLUMN request_payload TEXT;');
          }
        }
        if (version < 7) {
          const externalCols = db.prepare('PRAGMA table_info(sa_external_turns)').all() as Array<{ name?: string }>;
          if (!externalCols.some(c => c.name === 'client_request_id')) {
            db.exec('ALTER TABLE sa_external_turns ADD COLUMN client_request_id TEXT;');
          }
          if (!externalCols.some(c => c.name === 'worker_turn_id')) {
            db.exec('ALTER TABLE sa_external_turns ADD COLUMN worker_turn_id TEXT;');
          }
          db.exec(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_sa_ext_turns_client_request
            ON sa_external_turns (router_app_id, client_request_id) WHERE client_request_id IS NOT NULL;
          `);
        }
        if (version < 8) {
          const eventCols = db.prepare('PRAGMA table_info(sa_routing_events)').all() as Array<{ name?: string }>;
          if (!eventCols.some(c => c.name === 'lease_owner')) {
            db.exec('ALTER TABLE sa_routing_events ADD COLUMN lease_owner TEXT;');
          }
          if (!eventCols.some(c => c.name === 'lease_attempt')) {
            db.exec('ALTER TABLE sa_routing_events ADD COLUMN lease_attempt INTEGER NOT NULL DEFAULT 0;');
          }
          db.exec(`
            CREATE TABLE IF NOT EXISTS sa_relay_receipts (
              router_app_id TEXT NOT NULL,
              session_id TEXT NOT NULL,
              turn_id TEXT NOT NULL,
              ticket_id TEXT NOT NULL,
              kind TEXT NOT NULL,
              global_message_id TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              PRIMARY KEY (router_app_id, session_id, turn_id)
            );
          `);
        }
        if (version < 9) {
          const ticketCols = db.prepare('PRAGMA table_info(sa_tickets)').all() as Array<{ name?: string }>;
          if (!ticketCols.some(c => c.name === 'active_worker_generation')) {
            db.exec('ALTER TABLE sa_tickets ADD COLUMN active_worker_generation INTEGER NOT NULL DEFAULT 0;');
          }
          if (!ticketCols.some(c => c.name === 'active_worker_turn_id')) {
            db.exec('ALTER TABLE sa_tickets ADD COLUMN active_worker_turn_id TEXT;');
          }
          if (!ticketCols.some(c => c.name === 'completed_worker_generation')) {
            db.exec('ALTER TABLE sa_tickets ADD COLUMN completed_worker_generation INTEGER;');
          }
          const eventCols = db.prepare('PRAGMA table_info(sa_routing_events)').all() as Array<{ name?: string }>;
          if (!eventCols.some(c => c.name === 'worker_turns')) {
            db.exec('ALTER TABLE sa_routing_events ADD COLUMN worker_turns TEXT;');
          }
          const externalCols = db.prepare('PRAGMA table_info(sa_external_turns)').all() as Array<{ name?: string }>;
          if (!externalCols.some(c => c.name === 'worker_generation')) {
            db.exec('ALTER TABLE sa_external_turns ADD COLUMN worker_generation INTEGER;');
          }
        }
        if (version < 10) {
          db.exec(`
            CREATE TABLE IF NOT EXISTS sa_internal_completions (
              router_app_id TEXT NOT NULL,
              turn_id TEXT NOT NULL,
              ticket_id TEXT NOT NULL,
              origin_chat_id TEXT NOT NULL,
              target_chat_id TEXT NOT NULL,
              prompt TEXT NOT NULL,
              status TEXT NOT NULL,
              attempts INTEGER NOT NULL DEFAULT 0,
              last_error TEXT,
              stale INTEGER NOT NULL DEFAULT 0,
              owner_open_id TEXT,
              session_title TEXT,
              worker_session_id TEXT,
              worker_turn_id TEXT,
              receipt_kind TEXT,
              notified_at INTEGER,
              next_attempt_at INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (router_app_id, turn_id)
            );
          `);
        }
        if (version < 11) {
          db.exec(`
            CREATE TABLE IF NOT EXISTS sa_failure_notices (
              router_app_id TEXT NOT NULL,
              notice_key TEXT NOT NULL,
              content TEXT NOT NULL,
              status TEXT NOT NULL,
              attempts INTEGER NOT NULL DEFAULT 0,
              last_error TEXT,
              next_attempt_at INTEGER NOT NULL,
              claimed_at INTEGER,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (router_app_id, notice_key)
            );
          `);
        }
        if (version < 12) {
          const completionCols = db.prepare('PRAGMA table_info(sa_internal_completions)').all() as Array<{ name?: string }>;
          if (!completionCols.some(c => c.name === 'corrective')) {
            db.exec('ALTER TABLE sa_internal_completions ADD COLUMN corrective INTEGER NOT NULL DEFAULT 0;');
          }
        }
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_sa_tickets_worker_session
            ON sa_tickets (worker_app_id, worker_session_id);
          PRAGMA user_version = ${SCHEMA_VERSION};
        `);
      } else {
        const hasWorkerSessionIdx = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sa_tickets_worker_session'")
          .get();
        if (!hasWorkerSessionIdx) {
          db.exec(
            'CREATE INDEX IF NOT EXISTS idx_sa_tickets_worker_session ON sa_tickets (worker_app_id, worker_session_id);',
          );
        }
      }
    });
  }

  private runInTx<T>(fn: () => T, shouldCommit: (result: T) => boolean = () => true): T {
    return runInTxOn(this.db, fn, shouldCommit);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  createTicket(input: CreateTicketInput): SuperAgentTicket {
    return this.runInTx(() => this.createTicketInTx(input));
  }

  private createTicketInTx(input: CreateTicketInput): SuperAgentTicket {
    const now = input.now ?? Date.now();
    const title = truncateField(input.title, SUPERAGENT_LIMITS.maxTitleChars) || '未命名任务';
    const summary = truncateField(input.summary, SUPERAGENT_LIMITS.maxSummaryChars);
    const status: SuperAgentTicketStatus = input.status ?? 'running';

    {
      const seqRow = this.db
        .prepare('SELECT next_seq FROM sa_ticket_seq WHERE router_app_id = ?')
        .get(input.routerAppId) as { next_seq?: number } | undefined;
      const seq = seqRow ? Number(seqRow.next_seq) : 1;
      this.db
        .prepare(`
          INSERT INTO sa_ticket_seq (router_app_id, next_seq)
          VALUES (?, ?)
          ON CONFLICT(router_app_id) DO UPDATE SET next_seq = excluded.next_seq
        `)
        .run(input.routerAppId, seq + 1);

      const ticketId = `T-${seq}`;
      this.db
        .prepare(`
          INSERT INTO sa_tickets (
            router_app_id, ticket_id, seq, title, summary, status,
            origin_chat_id, origin_message_id, owner_open_id,
            worker_app_id, worker_chat_id, worker_thread_root, worker_thread_id, worker_session_id,
            working_dir, created_at, updated_at, last_routed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.routerAppId,
          ticketId,
          seq,
          title,
          summary,
          status,
          input.originChatId,
          input.originMessageId ?? null,
          input.ownerOpenId ?? null,
          input.workerAppId ?? null,
          input.workerChatId ?? null,
          input.workerThreadRoot ?? null,
          input.workerThreadId ?? null,
          input.workerSessionId ?? null,
          input.workingDir ?? null,
          now,
          now,
          now,
        );

      for (const sub of input.initialSubscriptions ?? []) {
        this.upsertSubscriptionInTx(input.routerAppId, ticketId, sub.kind, sub.chatId, sub.refId, now);
      }

      const created = this.getTicket(input.routerAppId, ticketId);
      if (!created) throw new Error(`failed to read created ticket ${ticketId}`);
      return created;
    }
  }

  getTicket(routerAppId: string, ticketId: string): SuperAgentTicket | undefined {
    const row = this.db
      .prepare('SELECT * FROM sa_tickets WHERE router_app_id = ? AND ticket_id = ?')
      .get(routerAppId, ticketId) as TicketRow | undefined;
    return row ? rowToTicket(row) : undefined;
  }

  updateTicket(routerAppId: string, ticketId: string, patch: UpdateTicketInput): SuperAgentTicket | undefined {
    return this.runInTx(() => this.updateTicketInTx(routerAppId, ticketId, patch));
  }

  private updateTicketInTx(routerAppId: string, ticketId: string, patch: UpdateTicketInput): SuperAgentTicket | undefined {
    const now = patch.now ?? Date.now();
    {
      const current = this.getTicket(routerAppId, ticketId);
      if (!current) return undefined;
      const nextTitle = patch.title !== undefined
        ? (truncateField(patch.title, SUPERAGENT_LIMITS.maxTitleChars) || current.title)
        : current.title;
      const nextSummary = patch.summary !== undefined
        ? truncateField(patch.summary, SUPERAGENT_LIMITS.maxSummaryChars)
        : current.summary;
      const nextStatus = patch.status ?? current.status;
      const nextCompletedGeneration = patch.status === 'done'
        ? current.activeWorkerGeneration
        : patch.status && isTicketActiveStatus(patch.status)
          ? null
          : current.completedWorkerGeneration;
      const nextWorkerAppId = patch.workerAppId !== undefined ? patch.workerAppId : current.workerAppId;
      const nextWorkerChatId = patch.workerChatId !== undefined ? patch.workerChatId : current.workerChatId;
      const nextWorkerThreadRoot = patch.workerThreadRoot !== undefined ? patch.workerThreadRoot : current.workerThreadRoot;
      const nextWorkerThreadId = patch.workerThreadId !== undefined ? patch.workerThreadId : current.workerThreadId;
      const nextWorkerSessionId = patch.workerSessionId !== undefined ? patch.workerSessionId : current.workerSessionId;
      const nextOriginChatId = patch.originChatId !== undefined ? patch.originChatId : current.originChatId;
      const nextOriginMessageId = patch.originMessageId !== undefined ? patch.originMessageId : current.originMessageId;
      const nextWorkingDir = patch.workingDir !== undefined ? patch.workingDir : current.workingDir;
      const nextLastRoutedAt = patch.lastRoutedAt ?? current.lastRoutedAt;

      this.db
        .prepare(`
          UPDATE sa_tickets
          SET title = ?, summary = ?, status = ?,
              worker_app_id = ?, worker_chat_id = ?, worker_thread_root = ?, worker_thread_id = ?, worker_session_id = ?,
              origin_chat_id = ?, origin_message_id = ?, working_dir = ?, updated_at = ?, last_routed_at = ?,
              completed_worker_generation = ?
          WHERE router_app_id = ? AND ticket_id = ?
        `)
        .run(
          nextTitle,
          nextSummary,
          nextStatus,
          nextWorkerAppId ?? null,
          nextWorkerChatId ?? null,
          nextWorkerThreadRoot ?? null,
          nextWorkerThreadId ?? null,
          nextWorkerSessionId ?? null,
          nextOriginChatId,
          nextOriginMessageId ?? null,
          nextWorkingDir ?? null,
          now,
          nextLastRoutedAt,
          nextCompletedGeneration ?? null,
          routerAppId,
          ticketId,
        );
      return this.getTicket(routerAppId, ticketId);
    }
  }

  /**
   * 新路由首次认领 Worker 回合。只推进 fencing token，不提前改 status/origin；
   * 因而投递失败保持原终态，同回合 relay 却能在 deliver await 期间被识别。
   */
  beginTicketTurn(routerAppId: string, ticketId: string, turnId: string): SuperAgentTicket | undefined {
    return this.runInTx(() => this.allocateTicketTurnInTx(routerAppId, ticketId, turnId));
  }

  /** Worker session 元数据同样按代际更新，旧 adopt/deliver 不得改写新回合绑定。 */
  updateWorkerSessionForTurn(
    routerAppId: string,
    ticketId: string,
    workerTurnId: string,
    workerGeneration: number,
    workerSessionId: string,
    now = Date.now(),
  ): SuperAgentTicket | undefined {
    return this.runInTx(() => {
      const result = this.db
        .prepare(`
          UPDATE sa_tickets SET worker_session_id = ?, updated_at = ?
          WHERE router_app_id = ? AND ticket_id = ?
            AND active_worker_turn_id = ? AND active_worker_generation = ?
        `)
        .run(workerSessionId, now, routerAppId, ticketId, workerTurnId, workerGeneration);
      return Number(result.changes ?? 0) > 0 ? this.getTicket(routerAppId, ticketId) : undefined;
    });
  }

  private allocateTicketTurnInTx(routerAppId: string, ticketId: string, turnId: string): SuperAgentTicket | undefined {
    const current = this.getTicket(routerAppId, ticketId);
    if (!current || current.status === 'closed') return undefined;
    if (current.activeWorkerTurnId === turnId) return current;
    const nextGeneration = current.activeWorkerGeneration + 1;
    const result = this.db
      .prepare(`
        UPDATE sa_tickets
        SET active_worker_generation = ?, active_worker_turn_id = ?
        WHERE router_app_id = ? AND ticket_id = ? AND status != 'closed'
      `)
      .run(nextGeneration, turnId, routerAppId, ticketId);
    return Number(result.changes ?? 0) > 0 ? this.getTicket(routerAppId, ticketId) : undefined;
  }

  /** v8 及更早的在途事件没有持久映射；只有仍未 token 化的 legacy 工单可补认，其余安全降级为 stale。 */
  private claimLegacyTicketTurnInTx(routerAppId: string, ticketId: string, turnId: string): SuperAgentWorkerTurnClaim | undefined {
    const current = this.getTicket(routerAppId, ticketId);
    if (!current || current.status === 'closed') return undefined;
    if (current.activeWorkerTurnId === turnId) {
      return { generation: current.activeWorkerGeneration, turnId };
    }
    if (current.activeWorkerGeneration === 0 && !current.activeWorkerTurnId) {
      const result = this.db
        .prepare(`
          UPDATE sa_tickets SET active_worker_turn_id = ?
          WHERE router_app_id = ? AND ticket_id = ? AND active_worker_generation = 0 AND active_worker_turn_id IS NULL
        `)
        .run(turnId, routerAppId, ticketId);
      if (Number(result.changes ?? 0) > 0) return { generation: 0, turnId };
    }
    // 不能证明这是当前回合，也绝不能重新分配成最新代际。
    return { generation: -1, turnId };
  }

  findWorkerBindingCandidates(input: {
    workerAppId: string;
    workerChatId?: string;
    workerThreadRoot?: string;
    workerSessionId?: string;
    limit?: number;
  }): SuperAgentTicket[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [input.workerAppId];
    if (input.workerChatId && input.workerThreadRoot) {
      clauses.push('(worker_chat_id = ? AND worker_thread_root = ?)');
      params.push(input.workerChatId, input.workerThreadRoot);
    }
    if (input.workerSessionId) {
      clauses.push('worker_session_id = ?');
      params.push(input.workerSessionId);
    }
    if (clauses.length === 0) return [];
    const limit = Math.max(1, Math.min(MAX_WORKER_BINDING_CANDIDATE_LIMIT, input.limit ?? MAX_WORKER_BINDING_CANDIDATE_LIMIT));
    params.push(limit);
    const rows = this.db
      .prepare(`
        SELECT * FROM sa_tickets
        WHERE worker_app_id = ? AND (${clauses.join(' OR ')})
        ORDER BY CASE WHEN status != 'closed' THEN 0 ELSE 1 END, updated_at DESC, seq DESC
        LIMIT ?
      `)
      .all(...params) as TicketRow[];
    return rows.map(rowToTicket);
  }

  /** 原子校验并创建/复用 Worker 绑定，防两个 Router 同时认领同一执行面。 */
  adoptWorkerBinding(input: AdoptWorkerBindingInput): AdoptWorkerBindingResult {
    return this.runInTx(() => {
      const now = input.now ?? Date.now();
      const active = this.findWorkerBindingCandidates(input)
        .filter(ticket => ticket.status !== 'closed');
      const foreign = active.find(ticket => ticket.routerAppId !== input.routerAppId);
      if (foreign) {
        return { ok: false, reason: 'worker_bound_elsewhere', ticketId: foreign.ticketId, routerAppId: foreign.routerAppId };
      }
      const distinct = new Set(active.map(ticket => ticket.ticketId));
      if (distinct.size > 1) {
        return { ok: false, reason: 'worker_binding_conflict', ticketId: [...distinct].join(',') };
      }
      const existing = active[0];
      const priorExternalTurn = input.externalRequestId
        ? this.getExternalTurn(input.routerAppId, input.externalRequestId)
        : undefined;
      const priorBoundWorkerTurnId = priorExternalTurn?.workerTurnId
        && priorExternalTurn.workerTurnId !== `sa-ext-router:${input.externalRequestId}`
        ? priorExternalTurn.workerTurnId
        : undefined;
      const priorBoundTicketId = priorBoundWorkerTurnId ? priorExternalTurn?.ticketId : undefined;
      // 已有 external Worker 绑定的 adopt 重投只能走原 ticket/turn，不能换绑或提升成新代际。
      if (priorBoundTicketId && existing?.ticketId !== priorBoundTicketId) {
        return { ok: false, reason: 'worker_binding_conflict', ticketId: priorBoundTicketId };
      }
      const externalReplay = !!existing && priorBoundTicketId === existing.ticketId;
      let ticket: SuperAgentTicket;
      let reused = false;
      if (existing) {
        reused = true;
        ticket = externalReplay ? existing : this.updateTicketInTx(input.routerAppId, existing.ticketId, {
          status: 'running',
          summary: input.summary,
          workerAppId: input.workerAppId,
          workerChatId: input.workerChatId,
          workerThreadRoot: input.workerThreadRoot,
          workerSessionId: input.workerSessionId,
          workingDir: input.workingDir,
          originChatId: input.originChatId,
          originMessageId: input.originMessageId,
          lastRoutedAt: now,
          now,
        })!;
        for (const sub of input.initialSubscriptions ?? []) {
          this.upsertSubscriptionInTx(input.routerAppId, ticket.ticketId, sub.kind, sub.chatId, sub.refId, now);
        }
      } else {
        ticket = this.createTicketInTx({ ...input, status: 'running', now });
      }
      if (input.workerTurnId && !input.externalRequestId) {
        const turnId = input.workerTurnId(ticket.ticketId);
        ticket = this.allocateTicketTurnInTx(input.routerAppId, ticket.ticketId, turnId)!;
      }
      if (input.externalRequestId) {
        const workerTurnId = input.workerTurnId?.(ticket.ticketId);
        const bound = this.bindExternalTurnTicketInTx(input.routerAppId, input.externalRequestId, ticket.ticketId, now, workerTurnId, {
          externalChatId: input.externalChatId,
          externalThreadId: input.externalThreadId,
        });
        if (!bound) return { ok: false, reason: 'external_turn_not_pending', ticketId: ticket.ticketId };
      }
      return { ok: true, ticket: this.getTicket(input.routerAppId, ticket.ticketId)!, reused };
    }, result => result.ok);
  }

  createTicketWithExternalBinding(
    input: CreateTicketInput & Pick<AdoptWorkerBindingInput, 'externalRequestId' | 'externalChatId' | 'externalThreadId' | 'workerTurnId'>,
  ): CreateTicketWithExternalBindingResult {
    return this.runInTx(() => {
      const ticket = this.createTicketInTx(input);
      if (!input.externalRequestId) return { ok: true, ticket };
      const now = input.now ?? Date.now();
      const bound = this.bindExternalTurnTicketInTx(input.routerAppId, input.externalRequestId, ticket.ticketId, now, input.workerTurnId?.(ticket.ticketId), {
        externalChatId: input.externalChatId,
        externalThreadId: input.externalThreadId,
      });
      if (!bound) return { ok: false, reason: 'external_turn_not_pending', ticketId: ticket.ticketId };
      return { ok: true, ticket: this.getTicket(input.routerAppId, ticket.ticketId)! };
    }, result => result.ok);
  }

  /**
   * 投递交接后的条件写回。新协议必须携带首次认领先持久化的 generation + turnId：
   * 旧代际不得回退 origin/status；当前代际若已被同回合 relay 置 done，则只补记账、不复活。
   * generation 0/空 token 仅用于迁移前 legacy 工单。
   */
  markRoutedIfActive(
    routerAppId: string,
    ticketId: string,
    patch: {
      workerSessionId?: string;
      originChatId?: string;
      sourceMessageId?: string;
      workerTurnId?: string;
      workerGeneration?: number;
      allowDoneReopen?: boolean;
      now?: number;
    },
  ): SuperAgentTicket | undefined {
    const now = patch.now ?? Date.now();
    return this.runInTx(() => {
      const current = this.getTicket(routerAppId, ticketId);
      if (!current) return undefined;
      const hasTurnClaim = patch.workerGeneration !== undefined || patch.workerTurnId !== undefined;
      const startsNewChain = !!patch.sourceMessageId && patch.sourceMessageId !== current.originMessageId;
      const allowFlag = patch.allowDoneReopen === true ? 1 : 0;

      if (hasTurnClaim) {
        if (patch.workerGeneration === undefined || !patch.workerTurnId) return undefined;
        if (current.activeWorkerGeneration !== patch.workerGeneration || current.activeWorkerTurnId !== patch.workerTurnId) return undefined;
        const doneAllowed = patch.allowDoneReopen === true && current.status === 'done';
        if (!isTicketActiveStatus(current.status) && !doneAllowed) return undefined;
        const result = this.db
          .prepare(`
            UPDATE sa_tickets
            SET status = CASE
                  WHEN status = 'done' AND completed_worker_generation = ? THEN 'done'
                  WHEN status IN ('open', 'done') THEN 'running'
                  ELSE status
                END,
                completed_worker_generation = CASE
                  WHEN status = 'done' AND completed_worker_generation = ? THEN completed_worker_generation
                  ELSE NULL
                END,
                worker_session_id = COALESCE(?, worker_session_id),
                origin_chat_id = COALESCE(?, origin_chat_id),
                origin_message_id = COALESCE(?, origin_message_id),
                handback_count = ?, last_routed_at = ?, updated_at = ?
            WHERE router_app_id = ? AND ticket_id = ?
              AND active_worker_generation = ? AND active_worker_turn_id = ?
              AND (status IN ('open', 'running', 'waiting') OR (? = 1 AND status = 'done'))
          `)
          .run(
            patch.workerGeneration,
            patch.workerGeneration,
            patch.workerSessionId ?? null,
            patch.originChatId ?? null,
            patch.sourceMessageId ?? null,
            startsNewChain ? 0 : current.handbackCount,
            now,
            now,
            routerAppId,
            ticketId,
            patch.workerGeneration,
            patch.workerTurnId,
            allowFlag,
          );
        return Number(result.changes ?? 0) > 0 ? this.getTicket(routerAppId, ticketId) : undefined;
      }

      // 已 token 化的工单禁止退化成无代际写回；迁移前数据保留原有活跃态语义。
      if (current.activeWorkerTurnId) return undefined;
      const doneAllowed = patch.allowDoneReopen === true && current.status === 'done';
      if (!isTicketActiveStatus(current.status) && !doneAllowed) return undefined;
      const result = this.db
        .prepare(`
          UPDATE sa_tickets
          SET status = CASE WHEN status IN ('open', 'done') THEN 'running' ELSE status END,
              completed_worker_generation = NULL,
              worker_session_id = COALESCE(?, worker_session_id),
              origin_chat_id = COALESCE(?, origin_chat_id),
              origin_message_id = COALESCE(?, origin_message_id),
              handback_count = ?, last_routed_at = ?, updated_at = ?
          WHERE router_app_id = ? AND ticket_id = ? AND active_worker_turn_id IS NULL
            AND (status IN ('open', 'running', 'waiting') OR (? = 1 AND status = 'done'))
        `)
        .run(
          patch.workerSessionId ?? null,
          patch.originChatId ?? null,
          patch.sourceMessageId ?? null,
          startsNewChain ? 0 : current.handbackCount,
          now,
          now,
          routerAppId,
          ticketId,
          allowFlag,
        );
      return Number(result.changes ?? 0) > 0 ? this.getTicket(routerAppId, ticketId) : undefined;
    });
  }

  /**
   * relay 与路由认领共用同一代际。旧回合可留痕并结算其 external request，
   * 但不能覆盖新回合的 status/summary；新协议下缺失 turnId 的活跃工单 fail closed。
   */
  applyRelayForTurn(
    routerAppId: string,
    ticketId: string,
    input: {
      workerTurnId?: string;
      status?: SuperAgentTicketStatus;
      summary: string;
      workerThreadId?: string;
      now?: number;
    },
  ): { ticket: SuperAgentTicket; stale: boolean; turnRequired: boolean } | undefined {
    const now = input.now ?? Date.now();
    return this.runInTx(() => {
      const current = this.getTicket(routerAppId, ticketId);
      if (!current) return undefined;
      const legacy = !current.activeWorkerTurnId;
      const turnMatches = legacy || current.activeWorkerTurnId === input.workerTurnId;
      if (!turnMatches && !input.workerTurnId && isTicketActiveStatus(current.status)) {
        return { ticket: current, stale: true, turnRequired: true };
      }
      if (!turnMatches) return { ticket: current, stale: true, turnRequired: false };

      const legacyUnclaimedDone = current.activeWorkerGeneration === 0
        && current.status === 'done'
        && current.completedWorkerGeneration === undefined;
      const currentGenerationDone = current.status === 'done'
        && current.completedWorkerGeneration === current.activeWorkerGeneration;
      const canApplyRelayStatus = isTicketActiveStatus(current.status)
        || (current.status === 'done' && !currentGenerationDone && !legacyUnclaimedDone);
      const nextStatus = input.status && canApplyRelayStatus ? input.status : current.status;
      const nextCompletedGeneration = input.status === 'done' && nextStatus === 'done'
        ? current.activeWorkerGeneration
        : isTicketActiveStatus(nextStatus)
          ? null
          : current.completedWorkerGeneration;
      const nextSummary = truncateField(input.summary, SUPERAGENT_LIMITS.maxSummaryChars);
      this.db
        .prepare(`
          UPDATE sa_tickets
          SET status = ?, summary = ?, worker_thread_id = COALESCE(?, worker_thread_id),
              active_worker_turn_id = COALESCE(active_worker_turn_id, ?),
              completed_worker_generation = ?, last_routed_at = ?, updated_at = ?
          WHERE router_app_id = ? AND ticket_id = ?
        `)
        .run(
          nextStatus,
          nextSummary,
          input.workerThreadId ?? null,
          input.workerTurnId ?? null,
          nextCompletedGeneration ?? null,
          now,
          now,
          routerAppId,
          ticketId,
        );
      return { ticket: this.getTicket(routerAppId, ticketId)!, stale: false, turnRequired: false };
    });
  }

  /** 首次派发失败只能结算当前仍活跃的 token；旧失败不得覆盖更新回合或终态。 */
  failTicketTurnIfCurrent(
    routerAppId: string,
    ticketId: string,
    workerTurnId: string,
    summary: string,
    now = Date.now(),
  ): SuperAgentTicket | undefined {
    return this.runInTx(() => {
      const current = this.getTicket(routerAppId, ticketId);
      if (!current || current.activeWorkerTurnId !== workerTurnId || !isTicketActiveStatus(current.status)) return current;
      const nextSummary = truncateField(summary, SUPERAGENT_LIMITS.maxSummaryChars);
      this.db
        .prepare(`
          UPDATE sa_tickets SET status = 'waiting', summary = ?, updated_at = ?
          WHERE router_app_id = ? AND ticket_id = ? AND active_worker_turn_id = ?
            AND status IN ('open', 'running', 'waiting')
        `)
        .run(nextSummary, now, routerAppId, ticketId, workerTurnId);
      return this.getTicket(routerAppId, ticketId);
    });
  }

  listTickets(
    routerAppId: string,
    opts?: { activeOnly?: boolean; limit?: number },
  ): SuperAgentTicket[] {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const rows = opts?.activeOnly
      ? this.db
          .prepare(`
            SELECT * FROM sa_tickets
            WHERE router_app_id = ? AND status IN ('open', 'running', 'waiting')
            ORDER BY last_routed_at DESC, seq DESC
            LIMIT ?
          `)
          .all(routerAppId, limit) as TicketRow[]
      : this.db
          .prepare(`
            SELECT * FROM sa_tickets
            WHERE router_app_id = ?
            ORDER BY last_routed_at DESC, seq DESC
            LIMIT ?
          `)
          .all(routerAppId, limit) as TicketRow[];
    return rows.map(rowToTicket);
  }

  listRecentDoneTickets(routerAppId: string, limit = 5): SuperAgentTicket[] {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const rows = this.db
      .prepare(`
        SELECT * FROM sa_tickets
        WHERE router_app_id = ? AND status = 'done'
        ORDER BY last_routed_at DESC, seq DESC
        LIMIT ?
      `)
      .all(routerAppId, safeLimit) as TicketRow[];
    return rows.map(rowToTicket);
  }

  /** Worker 侧反查：根据 (workerAppId, workerChatId, workerThreadRoot) 找到所属活跃 Ticket。 */
  findTicketByWorkerThread(
    workerAppId: string,
    workerChatId: string,
    workerThreadRoot: string,
    opts?: { includeClosed?: boolean },
  ): SuperAgentTicket | undefined {
    const row = opts?.includeClosed
      ? this.db
          .prepare(`
            SELECT * FROM sa_tickets
            WHERE worker_app_id = ? AND worker_chat_id = ? AND worker_thread_root = ?
            ORDER BY last_routed_at DESC, seq DESC
            LIMIT 1
          `)
          .get(workerAppId, workerChatId, workerThreadRoot) as TicketRow | undefined
      : this.db
          .prepare(`
            SELECT * FROM sa_tickets
            WHERE worker_app_id = ? AND worker_chat_id = ? AND worker_thread_root = ?
              AND status IN ('open', 'running', 'waiting')
            ORDER BY last_routed_at DESC, seq DESC
            LIMIT 1
          `)
          .get(workerAppId, workerChatId, workerThreadRoot) as TicketRow | undefined;
    return row ? rowToTicket(row) : undefined;
  }

  /** Worker 侧反查：根据 (workerAppId, workerSessionId) 找到所属活跃 Ticket（兼容独立跟进群会话）。 */
  findTicketByWorkerSession(
    workerAppId: string,
    workerSessionId: string,
    opts?: { includeClosed?: boolean },
  ): SuperAgentTicket | undefined {
    const row = opts?.includeClosed
      ? this.db
          .prepare(`
            SELECT * FROM sa_tickets
            WHERE worker_app_id = ? AND worker_session_id = ?
            ORDER BY last_routed_at DESC, seq DESC
            LIMIT 1
          `)
          .get(workerAppId, workerSessionId) as TicketRow | undefined
      : this.db
          .prepare(`
            SELECT * FROM sa_tickets
            WHERE worker_app_id = ? AND worker_session_id = ?
              AND status IN ('open', 'running', 'waiting')
            ORDER BY last_routed_at DESC, seq DESC
            LIMIT 1
          `)
          .get(workerAppId, workerSessionId) as TicketRow | undefined;
    return row ? rowToTicket(row) : undefined;
  }

  private upsertSubscriptionInTx(
    routerAppId: string,
    ticketId: string,
    kind: SuperAgentSubscriptionKind,
    chatId: string,
    refId: string,
    now: number,
  ): SuperAgentSubscription {
    this.db
      .prepare(`
        INSERT INTO sa_subscriptions (
          router_app_id, ticket_id, kind, chat_id, ref_id, active, created_at, unsubscribed_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, NULL)
        ON CONFLICT(router_app_id, kind, chat_id, ref_id, ticket_id)
        DO UPDATE SET active = 1, unsubscribed_at = NULL
      `)
      .run(routerAppId, ticketId, kind, chatId, refId, now);
    const row = this.db
      .prepare(`
        SELECT * FROM sa_subscriptions
        WHERE router_app_id = ? AND kind = ? AND chat_id = ? AND ref_id = ? AND ticket_id = ?
      `)
      .get(routerAppId, kind, chatId, refId, ticketId) as SubscriptionRow;
    return rowToSubscription(row);
  }

  subscribe(
    routerAppId: string,
    ticketId: string,
    kind: SuperAgentSubscriptionKind,
    chatId: string,
    refId: string,
    now = Date.now(),
  ): SuperAgentSubscription {
    return this.runInTx(() => {
      const ticket = this.getTicket(routerAppId, ticketId);
      if (!ticket) throw new Error(`ticket ${ticketId} not found`);
      return this.upsertSubscriptionInTx(routerAppId, ticketId, kind, chatId, refId, now);
    });
  }

  unsubscribe(
    routerAppId: string,
    ticketId: string,
    kind: SuperAgentSubscriptionKind,
    chatId: string,
    refId: string,
    now = Date.now(),
  ): boolean {
    const res = this.db
      .prepare(`
        UPDATE sa_subscriptions
        SET active = 0, unsubscribed_at = ?
        WHERE router_app_id = ? AND ticket_id = ? AND kind = ? AND chat_id = ? AND ref_id = ? AND active = 1
      `)
      .run(now, routerAppId, ticketId, kind, chatId, refId);
    return Number(res.changes) > 0;
  }

  /** 按 (kind, chatId, refId) 查询订阅了该锚点/线程的 Ticket 列表（默认仅返回活跃 Ticket；可按需包含 done 或 closed）。 */
  findTicketsBySubscription(
    routerAppId: string,
    kind: SuperAgentSubscriptionKind,
    chatId: string,
    refId: string,
    opts?: { includeClosed?: boolean; includeDone?: boolean; limit?: number },
  ): SuperAgentTicket[] {
    const limit = Math.max(1, Math.min(MAX_SUBSCRIPTION_TICKET_LIMIT, opts?.limit ?? MAX_SUBSCRIPTION_TICKET_LIMIT));
    const statusClause = opts?.includeClosed
      ? ''
      : opts?.includeDone
        ? " AND t.status != 'closed'"
        : " AND t.status IN ('open', 'running', 'waiting')";
    const rows = this.db
      .prepare(`
        SELECT t.* FROM sa_tickets t
        INNER JOIN sa_subscriptions s
          ON s.router_app_id = t.router_app_id AND s.ticket_id = t.ticket_id
        WHERE s.router_app_id = ? AND s.kind = ? AND s.chat_id = ? AND s.ref_id = ? AND s.active = 1${statusClause}
        ORDER BY t.last_routed_at DESC, t.seq DESC
        LIMIT ?
      `)
      .all(routerAppId, kind, chatId, refId, limit) as TicketRow[];
    return rows.map(rowToTicket);
  }

  listSubscriptionsForTicket(
    routerAppId: string,
    ticketId: string,
    opts?: { activeOnly?: boolean },
  ): SuperAgentSubscription[] {
    const rows = opts?.activeOnly
      ? this.db
          .prepare(`
            SELECT * FROM sa_subscriptions
            WHERE router_app_id = ? AND ticket_id = ? AND active = 1
            ORDER BY created_at DESC, sub_id DESC
          `)
          .all(routerAppId, ticketId) as SubscriptionRow[]
      : this.db
          .prepare(`
            SELECT * FROM sa_subscriptions
            WHERE router_app_id = ? AND ticket_id = ?
            ORDER BY created_at DESC, sub_id DESC
          `)
          .all(routerAppId, ticketId) as SubscriptionRow[];
    return rows.map(rowToSubscription);
  }

  getRoutingEvent(routerAppId: string, sourceMessageId: string): SuperAgentRoutingEvent | undefined {
    const row = this.db
      .prepare('SELECT * FROM sa_routing_events WHERE router_app_id = ? AND source_message_id = ?')
      .get(routerAppId, sourceMessageId) as RoutingEventRow | undefined;
    return row ? rowToRoutingEvent(row) : undefined;
  }

  listRecentRoutingEvents(routerAppId: string, opts?: { ticketId?: string; limit?: number }): SuperAgentRoutingEvent[] {
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    const rows = opts?.ticketId
      ? this.db
          .prepare(`
            SELECT * FROM sa_routing_events
            WHERE router_app_id = ? AND ticket_id = ?
            ORDER BY created_at DESC, event_id DESC
            LIMIT ?
          `)
          .all(routerAppId, opts.ticketId, limit) as RoutingEventRow[]
      : this.db
          .prepare(`
            SELECT * FROM sa_routing_events
            WHERE router_app_id = ?
            ORDER BY created_at DESC, event_id DESC
            LIMIT ?
          `)
          .all(routerAppId, limit) as RoutingEventRow[];
    return rows.map(rowToRoutingEvent);
  }

  private materializeRoutingTurnsInTx(
    routerAppId: string,
    existing: SuperAgentRoutingEvent | undefined,
    turnClaims: ReadonlyArray<{ ticketId: string; turnId: string }> | undefined,
    reclaimed: boolean,
  ): string | null {
    const claims: Record<string, SuperAgentWorkerTurnClaim> = { ...(existing?.workerTurns ?? {}) };
    for (const requested of turnClaims ?? []) {
      if (claims[requested.ticketId]) continue;
      const claimed = reclaimed
        ? this.claimLegacyTicketTurnInTx(routerAppId, requested.ticketId, requested.turnId)
        : (() => {
            const ticket = this.allocateTicketTurnInTx(routerAppId, requested.ticketId, requested.turnId);
            return ticket ? { generation: ticket.activeWorkerGeneration, turnId: requested.turnId } : undefined;
          })();
      if (claimed) claims[requested.ticketId] = claimed;
    }
    return Object.keys(claims).length > 0 ? JSON.stringify(claims) : null;
  }

  /**
   * 原子认领入站路由事件（防重复投递）：
   * - 首次出现 → 插入 `admitted`，返回 `{ claimed: true, reclaimed: false }`；
   * - 上次投递失败落盘为 `failed` → 允许重试接管并重置为 `admitted`（防止半步失败永久静默）；
   * - 已在途 / 已送达 / 已 handback → 返回 `{ claimed: false, existing }`。
   */
  claimRoutingEvent(input: ClaimRoutingEventInput): ClaimRoutingEventResult {
    const now = input.now ?? Date.now();
    return this.runInTx(() => {
      const existing = this.getRoutingEvent(input.routerAppId, input.sourceMessageId);
      if (existing) {
        if (existing.status !== 'failed') {
          return { claimed: false, existing };
        }
        const workerTurns = this.materializeRoutingTurnsInTx(input.routerAppId, existing, input.turnClaims, true);
        this.db
          .prepare(`
            UPDATE sa_routing_events
            SET path = ?, ticket_id = ?, target_app_id = ?, target_chat_id = ?, target_thread_root = ?,
                source_preview = COALESCE(?, source_preview),
                recovery_payload = COALESCE(?, recovery_payload),
                worker_turns = ?,
                lease_owner = ?, lease_attempt = lease_attempt + 1,
                status = 'admitted', detail = ?, updated_at = ?
            WHERE router_app_id = ? AND source_message_id = ?
          `)
          .run(
            input.path,
            input.ticketId ?? null,
            input.targetAppId ?? null,
            input.targetChatId ?? null,
            input.targetThreadRoot ?? null,
            input.sourcePreview ?? null,
            input.recoveryPayload ?? null,
            workerTurns,
            input.leaseOwner ?? null,
            input.detail ?? null,
            now,
            input.routerAppId,
            input.sourceMessageId,
          );
        const reclaimed = this.getRoutingEvent(input.routerAppId, input.sourceMessageId)!;
        return { claimed: true, reclaimed: true, event: reclaimed };
      }

      const workerTurns = this.materializeRoutingTurnsInTx(input.routerAppId, undefined, input.turnClaims, false);
      this.db
        .prepare(`
          INSERT INTO sa_routing_events (
            router_app_id, source_chat_id, source_message_id, source_preview, parent_message_id, root_message_id,
            path, ticket_id, target_app_id, target_chat_id, target_thread_root,
            status, lease_owner, lease_attempt, handback_count, detail, recovery_payload, worker_turns, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'admitted', ?, 1, 0, ?, ?, ?, ?, ?)
        `)
        .run(
          input.routerAppId,
          input.sourceChatId,
          input.sourceMessageId,
          input.sourcePreview ?? null,
          input.parentMessageId ?? null,
          input.rootMessageId ?? null,
          input.path,
          input.ticketId ?? null,
          input.targetAppId ?? null,
          input.targetChatId ?? null,
          input.targetThreadRoot ?? null,
          input.leaseOwner ?? null,
          input.detail ?? null,
          input.recoveryPayload ?? null,
          workerTurns,
          now,
          now,
        );
      const created = this.getRoutingEvent(input.routerAppId, input.sourceMessageId)!;
      return { claimed: true, reclaimed: false, event: created };
    });
  }

  settleRoutingEvent(
    routerAppId: string,
    sourceMessageId: string,
    status: SuperAgentEventStatus,
    opts?: { ticketId?: string; targetAppId?: string; targetChatId?: string; targetThreadRoot?: string; detail?: string; deliveredTicketIds?: string[]; expectedLeaseOwner?: string; expectedLeaseAttempt?: number; now?: number },
  ): SuperAgentRoutingEvent | undefined {
    const now = opts?.now ?? Date.now();
    return this.runInTx(() => {
      const existing = this.getRoutingEvent(routerAppId, sourceMessageId);
      if (!existing) return undefined;
      const result = this.db
        .prepare(`
          UPDATE sa_routing_events
          SET status = ?,
              ticket_id = COALESCE(?, ticket_id),
              target_app_id = COALESCE(?, target_app_id),
              target_chat_id = COALESCE(?, target_chat_id),
              target_thread_root = COALESCE(?, target_thread_root),
              detail = ?,
              delivered_ticket_ids = COALESCE(?, delivered_ticket_ids),
              recovery_payload = CASE WHEN ? IN ('delivered', 'handback') THEN NULL ELSE recovery_payload END,
              updated_at = ?
          WHERE router_app_id = ? AND source_message_id = ?
            AND (? IS NULL OR lease_owner = ?)
            AND (? IS NULL OR lease_attempt = ?)
            AND (? IS NULL OR status = 'admitted')
        `)
        .run(
          status,
          opts?.ticketId ?? null,
          opts?.targetAppId ?? null,
          opts?.targetChatId ?? null,
          opts?.targetThreadRoot ?? null,
          opts?.detail ?? null,
          opts?.deliveredTicketIds ? JSON.stringify(opts.deliveredTicketIds) : null,
          status,
          now,
          routerAppId,
          sourceMessageId,
          opts?.expectedLeaseOwner ?? null,
          opts?.expectedLeaseOwner ?? null,
          opts?.expectedLeaseAttempt ?? null,
          opts?.expectedLeaseAttempt ?? null,
          opts?.expectedLeaseAttempt ?? null,
        );
      if (Number(result.changes ?? 0) === 0) return undefined;
      return this.getRoutingEvent(routerAppId, sourceMessageId);
    });
  }

  routingEventLeaseMatches(routerAppId: string, sourceMessageId: string, owner: string, attempt: number): boolean {
    const row = this.db
      .prepare(`
        SELECT 1 AS ok FROM sa_routing_events
        WHERE router_app_id = ? AND source_message_id = ?
          AND status = 'admitted' AND lease_owner = ? AND lease_attempt = ?
      `)
      .get(routerAppId, sourceMessageId, owner, attempt) as { ok?: number } | undefined;
    return Number(row?.ok ?? 0) === 1;
  }

  listStaleRoutingRecoveries(
    routerAppId: string,
    opts: { updatedBefore: number; includeAllAdmitted?: boolean; limit?: number },
  ): SuperAgentRoutingRecovery[] {
    const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
    const rows = this.db
      .prepare(`
        SELECT * FROM sa_routing_events
        WHERE router_app_id = ? AND status = 'admitted'
          AND (? = 1 OR updated_at <= ?)
        ORDER BY updated_at ASC, event_id ASC
        LIMIT ?
      `)
      .all(routerAppId, opts.includeAllAdmitted === true ? 1 : 0, opts.updatedBefore, limit) as RoutingEventRow[];
    return rows.map(row => ({
      event: rowToRoutingEvent(row),
      ...(row.recovery_payload ? { recoveryPayload: row.recovery_payload } : {}),
    }));
  }

  /** 仅当仍是同一 admitted 租约时转为 failed；与正常投递完成竞争时不得覆盖 delivered。 */
  failRoutingEventIfAdmitted(
    routerAppId: string,
    sourceMessageId: string,
    expectedUpdatedAt: number,
    detail: string,
    now = Date.now(),
  ): SuperAgentRoutingEvent | undefined {
    return this.runInTx(() => {
      const existing = this.getRoutingEvent(routerAppId, sourceMessageId);
      const result = this.db
        .prepare(`
          UPDATE sa_routing_events
          SET status = 'failed', detail = ?,
              handback_count = CASE WHEN path = 'handback' THEN MAX(0, handback_count - 1) ELSE handback_count END,
              updated_at = ?
          WHERE router_app_id = ? AND source_message_id = ?
            AND status = 'admitted' AND updated_at = ?
        `)
        .run(detail, now, routerAppId, sourceMessageId, expectedUpdatedAt);
      if (Number(result.changes ?? 0) === 0) return undefined;
      if (existing?.path === 'handback' && existing.ticketId) {
        this.db.prepare(`
          UPDATE sa_tickets SET handback_count = MAX(0, handback_count - 1), updated_at = ?
          WHERE router_app_id = ? AND ticket_id = ?
        `).run(now, routerAppId, existing.ticketId);
      }
      return this.getRoutingEvent(routerAppId, sourceMessageId);
    });
  }

  settleHandbackIfAdmitted(
    routerAppId: string,
    sourceMessageId: string,
    expectedUpdatedAt: number,
    now = Date.now(),
  ): SuperAgentRoutingEvent | undefined {
    const result = this.db
      .prepare(`
        UPDATE sa_routing_events SET status = 'handback', recovery_payload = NULL, updated_at = ?
        WHERE router_app_id = ? AND source_message_id = ?
          AND path = 'handback' AND status = 'admitted' AND updated_at = ?
      `)
      .run(now, routerAppId, sourceMessageId, expectedUpdatedAt);
    return Number(result.changes ?? 0) > 0 ? this.getRoutingEvent(routerAppId, sourceMessageId) : undefined;
  }

  setRoutingEventPreview(routerAppId: string, sourceMessageId: string, preview: string): boolean {
    const clean = truncateField(preview, 160);
    if (!clean) return false;
    const result = this.db
      .prepare(`
        UPDATE sa_routing_events
        SET source_preview = ?
        WHERE router_app_id = ? AND source_message_id = ?
          AND (source_preview IS NULL OR source_preview = '')
      `)
      .run(clean, routerAppId, sourceMessageId);
    return Number(result.changes ?? 0) > 0;
  }

  /**
   * 原子记录一次 Worker Handback 并校验防环上限：
   * 同一个 `sourceMessageId` 超过 `maxHandbacks` 时拒绝再次退回 Router，防止死循环。
   */
  recordHandback(input: {
    routerAppId: string;
    sourceChatId: string;
    sourceMessageId: string;
    ticketId: string;
    reason: string;
    maxHandbacks: number;
    now?: number;
  }): RecordHandbackResult {
    const now = input.now ?? Date.now();
    const detail = truncateField(input.reason, SUPERAGENT_LIMITS.maxReasonChars);
    return this.runInTx(() => {
      const ticket = this.getTicket(input.routerAppId, input.ticketId);
      // 同一原始消息链路内，单个工单也有硬顶：即使 Worker 每次伪造/省略不同的
      // sourceMessageId，也不能绕过防环。新真人回合经 markRoutedIfActive 清零。
      if (ticket && ticket.handbackCount >= input.maxHandbacks) {
        return {
          ok: false,
          reason: 'handback_limit_exceeded',
          handbackCount: ticket.handbackCount,
          maxHandbacks: input.maxHandbacks,
        };
      }
      const existing = this.getRoutingEvent(input.routerAppId, input.sourceMessageId);
      if (existing) {
        if (existing.handbackCount >= input.maxHandbacks) {
          return {
            ok: false,
            reason: 'handback_limit_exceeded',
            handbackCount: existing.handbackCount,
            maxHandbacks: input.maxHandbacks,
          };
        }
        this.db
          .prepare(`
            UPDATE sa_routing_events
            SET status = 'admitted', path = 'handback',
                handback_count = handback_count + 1,
                detail = ?,
                updated_at = ?
            WHERE router_app_id = ? AND source_message_id = ?
          `)
          .run(detail, now, input.routerAppId, input.sourceMessageId);
        if (ticket) {
          this.db.prepare('UPDATE sa_tickets SET handback_count = handback_count + 1, updated_at = ? WHERE router_app_id = ? AND ticket_id = ?')
            .run(now, input.routerAppId, input.ticketId);
        }
        return { ok: true, event: this.getRoutingEvent(input.routerAppId, input.sourceMessageId)! };
      }

      if (input.maxHandbacks < 1) {
        return { ok: false, reason: 'handback_limit_exceeded', handbackCount: 0, maxHandbacks: input.maxHandbacks };
      }

      this.db
        .prepare(`
          INSERT INTO sa_routing_events (
            router_app_id, source_chat_id, source_message_id,
            path, ticket_id, status, handback_count, detail, created_at, updated_at
          ) VALUES (?, ?, ?, 'handback', ?, 'admitted', 1, ?, ?, ?)
        `)
        .run(
          input.routerAppId,
          input.sourceChatId,
          input.sourceMessageId,
          input.ticketId,
          detail,
          now,
          now,
        );
      if (ticket) {
        this.db.prepare('UPDATE sa_tickets SET handback_count = handback_count + 1, updated_at = ? WHERE router_app_id = ? AND ticket_id = ?')
          .run(now, input.routerAppId, input.ticketId);
      }
      return { ok: true, event: this.getRoutingEvent(input.routerAppId, input.sourceMessageId)! };
    });
  }

  getRouterState(routerAppId: string): SuperAgentRouterState | undefined {
    const row = this.db
      .prepare('SELECT router_app_id, home_chat_id, last_origin_chat_id, last_origin_message_id, updated_at FROM sa_router_state WHERE router_app_id = ?')
      .get(routerAppId) as {
        router_app_id: string;
        home_chat_id: string | null;
        last_origin_chat_id: string | null;
        last_origin_message_id: string | null;
        updated_at: number;
      } | undefined;
    if (!row) return undefined;
    return {
      routerAppId: row.router_app_id,
      ...(row.home_chat_id ? { homeChatId: row.home_chat_id } : {}),
      ...(row.last_origin_chat_id ? { lastOriginChatId: row.last_origin_chat_id } : {}),
      ...(row.last_origin_message_id ? { lastOriginMessageId: row.last_origin_message_id } : {}),
      updatedAt: Number(row.updated_at),
    };
  }

  upsertRouterState(
    routerAppId: string,
    patch: { homeChatId?: string; lastOriginChatId?: string; lastOriginMessageId?: string },
    now = Date.now(),
  ): SuperAgentRouterState {
    return this.runInTx(() => {
      const existing = this.getRouterState(routerAppId);
      const homeChatId = patch.homeChatId ?? existing?.homeChatId ?? null;
      const lastOriginChatId = patch.lastOriginChatId ?? existing?.lastOriginChatId ?? null;
      const lastOriginMessageId = patch.lastOriginMessageId ?? existing?.lastOriginMessageId ?? null;
      this.db
        .prepare(`
          INSERT INTO sa_router_state (
            router_app_id, home_chat_id, last_origin_chat_id, last_origin_message_id, updated_at
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(router_app_id) DO UPDATE SET
            home_chat_id = excluded.home_chat_id,
            last_origin_chat_id = excluded.last_origin_chat_id,
            last_origin_message_id = excluded.last_origin_message_id,
            updated_at = excluded.updated_at
        `)
        .run(routerAppId, homeChatId, lastOriginChatId, lastOriginMessageId, now);
      return this.getRouterState(routerAppId)!;
    });
  }

  private externalTurnStorageId(routerAppId: string, requestId: string): string {
    return `sa:${routerAppId}:${requestId}`;
  }

  private getExternalTurnRow(routerAppId: string, requestId: string): ExternalTurnRow | undefined {
    return this.db
      .prepare(`
        SELECT * FROM sa_external_turns
        WHERE request_id = ? OR (router_app_id = ? AND client_request_id IS NULL AND request_id = ?)
        LIMIT 1
      `)
      .get(this.externalTurnStorageId(routerAppId, requestId), routerAppId, requestId) as ExternalTurnRow | undefined;
  }

  getExternalTurn(routerAppId: string, requestId: string): SuperAgentExternalTurn | undefined {
    const row = this.getExternalTurnRow(routerAppId, requestId);
    return row ? rowToExternalTurn(row) : undefined;
  }

  findExternalTurnsByRequestId(requestId: string): SuperAgentExternalTurn[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM sa_external_turns
        WHERE client_request_id = ? OR (client_request_id IS NULL AND request_id = ?)
        ORDER BY created_at DESC LIMIT 5
      `)
      .all(requestId, requestId) as ExternalTurnRow[];
    return rows.map(rowToExternalTurn);
  }

  getExternalTurnRequestPayload(routerAppId: string, requestId: string): string | undefined {
    const row = this.getExternalTurnRow(routerAppId, requestId);
    return row?.request_payload ?? undefined;
  }

  createExternalTurn(input: {
    requestId: string;
    routerAppId: string;
    externalChatId: string;
    externalThreadId: string;
    externalMessageId?: string;
    ticketId?: string;
    path: SuperAgentRoutingPath;
    workerTurnId?: string;
    requestPayload?: string;
    now?: number;
  }): { created: boolean; turn: SuperAgentExternalTurn } {
    const now = input.now ?? Date.now();
    return this.runInTx(() => {
      const existing = this.getExternalTurn(input.routerAppId, input.requestId);
      if (existing) return { created: false, turn: existing };
      const claimedTicket = input.ticketId && input.workerTurnId
        ? this.allocateTicketTurnInTx(input.routerAppId, input.ticketId, input.workerTurnId)
        : undefined;
      const workerGeneration = claimedTicket?.activeWorkerGeneration ?? null;
      this.db
        .prepare(`
          INSERT INTO sa_external_turns (
            request_id, client_request_id, router_app_id, external_chat_id, external_thread_id, external_message_id,
            ticket_id, path, status, delivery_state, delivery_attempts, worker_turn_id, worker_generation, request_payload,
            reply_text, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'dispatching', 1, ?, ?, ?, NULL, NULL, ?, ?)
        `)
        .run(
          this.externalTurnStorageId(input.routerAppId, input.requestId),
          input.requestId,
          input.routerAppId,
          input.externalChatId,
          input.externalThreadId,
          input.externalMessageId ?? null,
          input.ticketId ?? null,
          input.path,
          input.workerTurnId ?? null,
          workerGeneration,
          input.requestPayload ?? null,
          now,
          now,
        );
      return { created: true, turn: this.getExternalTurn(input.routerAppId, input.requestId)! };
    });
  }

  /**
   * 同一 requestId 的显式失败重试，或启动/周期清扫对“投递中”租约的自动接管。
   * accepted 的等待结果超期只能由显式重投接管，自动清扫绝不重复执行旧任务。
   */
  claimExternalTurnRetry(
    routerAppId: string,
    requestId: string,
    opts: {
      now?: number;
      automatic?: boolean;
      includeAllDispatching?: boolean;
      expectedUpdatedAt?: number;
      expectedDeliveryAttempts?: number;
    } = {},
  ): { claimed: boolean; turn: SuperAgentExternalTurn } {
    const now = opts.now ?? Date.now();
    return this.runInTx(() => {
      const existing = this.getExternalTurn(routerAppId, requestId);
      if (!existing) throw new Error(`external turn ${requestId} not found`);
      const staleDispatch = existing.status === 'pending'
        && existing.deliveryState === 'dispatching'
        && (opts.includeAllDispatching === true
          || now - existing.updatedAt >= SUPERAGENT_LIMITS.externalDispatchTimeoutMs)
        && existing.deliveryAttempts < SUPERAGENT_LIMITS.externalMaxDeliveryAttempts;
      const explicitFailedRetry = opts.automatic !== true && existing.status === 'failed';
      if (!staleDispatch && !explicitFailedRetry) return { claimed: false, turn: existing };
      if (opts.automatic === true && !this.getExternalTurnRequestPayload(routerAppId, requestId)) {
        return { claimed: false, turn: existing };
      }
      const storageId = this.getExternalTurnRow(routerAppId, requestId)!.request_id;
      this.db
        .prepare(`
          UPDATE sa_external_turns
          SET status = 'pending', delivery_state = 'dispatching',
              delivery_attempts = delivery_attempts + 1,
              reply_text = NULL, error = NULL, updated_at = ?
          WHERE request_id = ? AND updated_at = ? AND delivery_attempts = ?
        `)
        .run(
          now,
          storageId,
          opts.expectedUpdatedAt ?? existing.updatedAt,
          opts.expectedDeliveryAttempts ?? existing.deliveryAttempts,
        );
      const changedRow = this.getExternalTurnRow(routerAppId, requestId);
      const changed = changedRow ? rowToExternalTurn(changedRow) : undefined;
      if (!changed || changed.deliveryAttempts !== existing.deliveryAttempts + 1) {
        return { claimed: false, turn: changed ?? existing };
      }
      return { claimed: true, turn: changed };
    });
  }

  prepareExternalTurnDispatch(
    routerAppId: string,
    requestId: string,
    route: { ticketId?: string; path: SuperAgentRoutingPath; workerTurnId?: string },
    now = Date.now(),
  ): SuperAgentExternalTurn | undefined {
    return this.runInTx(() => {
      const existing = this.getExternalTurn(routerAppId, requestId);
      const storageId = this.getExternalTurnRow(routerAppId, requestId)?.request_id;
      if (!storageId || !existing) return undefined;
      let workerGeneration: number | null = null;
      if (route.ticketId && route.workerTurnId) {
        if (existing.ticketId === route.ticketId && existing.workerTurnId === route.workerTurnId) {
          workerGeneration = existing.workerGeneration
            ?? this.claimLegacyTicketTurnInTx(routerAppId, route.ticketId, route.workerTurnId)?.generation
            ?? null;
        } else {
          workerGeneration = this.allocateTicketTurnInTx(routerAppId, route.ticketId, route.workerTurnId)?.activeWorkerGeneration ?? null;
        }
      }
      this.db
        .prepare(`
          UPDATE sa_external_turns
          SET ticket_id = ?, path = ?, worker_turn_id = ?, worker_generation = ?, updated_at = ?
          WHERE request_id = ? AND status = 'pending' AND delivery_state = 'dispatching'
        `)
        .run(route.ticketId ?? null, route.path, route.workerTurnId ?? null, workerGeneration, now, storageId);
      return this.getExternalTurn(routerAppId, requestId);
    });
  }

  markExternalTurnAccepted(routerAppId: string, requestId: string, now = Date.now()): SuperAgentExternalTurn | undefined {
    const storageId = this.getExternalTurnRow(routerAppId, requestId)?.request_id;
    if (!storageId) return undefined;
    this.db
      .prepare(`
        UPDATE sa_external_turns
        SET delivery_state = 'accepted', error = NULL, updated_at = ?
        WHERE request_id = ? AND status = 'pending' AND delivery_state = 'dispatching'
      `)
      .run(now, storageId);
    return this.getExternalTurn(routerAppId, requestId);
  }

  failExternalTurnIfDispatching(
    routerAppId: string,
    requestId: string,
    expectedUpdatedAt: number,
    error: string,
    now = Date.now(),
  ): SuperAgentExternalTurn | undefined {
    const storageId = this.getExternalTurnRow(routerAppId, requestId)?.request_id;
    if (!storageId) return undefined;
    const result = this.db
      .prepare(`
        UPDATE sa_external_turns
        SET status = 'failed', error = ?, updated_at = ?
        WHERE request_id = ? AND status = 'pending' AND delivery_state = 'dispatching'
          AND updated_at = ?
      `)
      .run(error, now, storageId, expectedUpdatedAt);
    return Number(result.changes ?? 0) > 0 ? this.getExternalTurn(routerAppId, requestId) : undefined;
  }

  /** 等待结果与达到自动重投上限的请求最终失败；迟到 relay 仍可结算 accepted 行。 */
  expireStaleExternalTurns(now = Date.now(), routerAppId?: string): { dispatchExpired: number; resultExpired: number } {
    const resultExpired = Number(this.db
      .prepare(`
        UPDATE sa_external_turns
        SET status = 'failed', error = 'external_result_timeout', updated_at = ?
        WHERE status = 'pending' AND delivery_state = 'accepted' AND updated_at <= ?
          AND (? IS NULL OR router_app_id = ?)
      `)
      .run(now, now - SUPERAGENT_LIMITS.externalResultTimeoutMs, routerAppId ?? null, routerAppId ?? null).changes ?? 0);
    const dispatchExpired = Number(this.db
      .prepare(`
        UPDATE sa_external_turns
        SET status = 'failed', error = 'external_dispatch_timeout', updated_at = ?
        WHERE status = 'pending' AND delivery_state = 'dispatching' AND updated_at <= ?
          AND (delivery_attempts >= ? OR request_payload IS NULL)
          AND (? IS NULL OR router_app_id = ?)
      `)
      .run(
        now,
        now - SUPERAGENT_LIMITS.externalDispatchTimeoutMs,
        SUPERAGENT_LIMITS.externalMaxDeliveryAttempts,
        routerAppId ?? null,
        routerAppId ?? null,
      ).changes ?? 0);
    return { dispatchExpired, resultExpired };
  }

  listStaleExternalRecoveries(
    routerAppId: string,
    opts: { includeAllDispatching?: boolean; now?: number; limit?: number } = {},
  ): SuperAgentExternalRecovery[] {
    const now = opts.now ?? Date.now();
    const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
    const rows = this.db
      .prepare(`
        SELECT * FROM sa_external_turns
        WHERE router_app_id = ? AND status = 'pending' AND delivery_state = 'dispatching'
          AND delivery_attempts < ?
          AND (? = 1 OR updated_at <= ?)
        ORDER BY updated_at ASC, created_at ASC
        LIMIT ?
      `)
      .all(
        routerAppId,
        SUPERAGENT_LIMITS.externalMaxDeliveryAttempts,
        opts.includeAllDispatching === true ? 1 : 0,
        now - SUPERAGENT_LIMITS.externalDispatchTimeoutMs,
        limit,
      ) as ExternalTurnRow[];
    return rows.map(row => ({
      turn: rowToExternalTurn(row),
      ...(row.request_payload ? { requestPayload: row.request_payload } : {}),
    }));
  }

  bindExternalTurnTicket(
    routerAppId: string,
    requestId: string,
    ticketId: string,
    now = Date.now(),
    workerTurnId?: string,
  ): SuperAgentExternalTurn | undefined {
    return this.runInTx(() => this.bindExternalTurnTicketInTx(routerAppId, requestId, ticketId, now, workerTurnId));
  }

  private bindExternalTurnTicketInTx(
    routerAppId: string,
    requestId: string,
    ticketId: string,
    now: number,
    workerTurnId?: string,
    coordinates?: { externalChatId?: string; externalThreadId?: string },
  ): SuperAgentExternalTurn | undefined {
    const existing = this.getExternalTurn(routerAppId, requestId);
    const storageId = this.getExternalTurnRow(routerAppId, requestId)?.request_id;
    if (!storageId || !existing) return undefined;
    let workerGeneration: number | null = null;
    if (workerTurnId) {
      if (existing.ticketId === ticketId && existing.workerTurnId === workerTurnId) {
        workerGeneration = existing.workerGeneration
          ?? this.claimLegacyTicketTurnInTx(routerAppId, ticketId, workerTurnId)?.generation
          ?? null;
      } else {
        workerGeneration = this.allocateTicketTurnInTx(routerAppId, ticketId, workerTurnId)?.activeWorkerGeneration ?? null;
      }
    }
    const result = this.db
      .prepare(`
        UPDATE sa_external_turns
        SET ticket_id = ?, worker_turn_id = COALESCE(?, worker_turn_id), worker_generation = ?, updated_at = ?
        WHERE request_id = ? AND status = 'pending'
          AND (? IS NULL OR external_chat_id = ?)
          AND (? IS NULL OR external_thread_id = ?)
      `)
      .run(
        ticketId,
        workerTurnId ?? null,
        workerGeneration,
        now,
        storageId,
        coordinates?.externalChatId ?? null,
        coordinates?.externalChatId ?? null,
        coordinates?.externalThreadId ?? null,
        coordinates?.externalThreadId ?? null,
      );
    return Number(result.changes ?? 0) > 0 ? this.getExternalTurn(routerAppId, requestId) : undefined;
  }

  settleExternalTurn(
    routerAppId: string,
    requestId: string,
    status: 'completed' | 'failed',
    opts?: { replyText?: string; error?: string; ticketId?: string; now?: number },
  ): SuperAgentExternalTurn | undefined {
    const now = opts?.now ?? Date.now();
    return this.runInTx(() => {
      const storageId = this.getExternalTurnRow(routerAppId, requestId)?.request_id;
      if (!storageId) return undefined;
      this.db
        .prepare(`
          UPDATE sa_external_turns
          SET status = ?,
              ticket_id = COALESCE(?, ticket_id),
              reply_text = COALESCE(?, reply_text),
              error = CASE WHEN ? = 'completed' THEN NULL ELSE ? END,
              delivery_state = CASE WHEN ? = 'completed' THEN 'accepted' ELSE delivery_state END,
              request_payload = CASE WHEN ? = 'completed' THEN NULL ELSE request_payload END,
              updated_at = ?
          WHERE request_id = ?
        `)
        .run(
          status,
          opts?.ticketId ?? null,
          opts?.replyText ?? null,
          status,
          opts?.error ?? null,
          status,
          status,
          now,
          storageId,
        );
      return this.getExternalTurn(routerAppId, requestId);
    });
  }

  getRelayReceipt(routerAppId: string, sessionId: string, turnId: string): SuperAgentRelayReceipt | undefined {
    const row = this.db
      .prepare('SELECT * FROM sa_relay_receipts WHERE router_app_id = ? AND session_id = ? AND turn_id = ?')
      .get(routerAppId, sessionId, turnId) as {
        router_app_id: string; session_id: string; turn_id: string; ticket_id: string;
        kind: 'explicit' | 'auto'; global_message_id: string; created_at: number;
      } | undefined;
    return row ? {
      routerAppId: row.router_app_id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      ticketId: row.ticket_id,
      kind: row.kind,
      globalMessageId: row.global_message_id,
      createdAt: Number(row.created_at),
    } : undefined;
  }

  recordRelayReceipt(input: SuperAgentRelayReceipt): { created: boolean; receipt: SuperAgentRelayReceipt } {
    return this.runInTx(() => {
      const existing = this.getRelayReceipt(input.routerAppId, input.sessionId, input.turnId);
      if (existing) return { created: false, receipt: existing };
      const result = this.db
        .prepare(`
          INSERT INTO sa_relay_receipts (
            router_app_id, session_id, turn_id, ticket_id, kind, global_message_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(router_app_id, session_id, turn_id) DO NOTHING
        `)
        .run(
          input.routerAppId,
          input.sessionId,
          input.turnId,
          input.ticketId,
          input.kind,
          input.globalMessageId,
          input.createdAt,
        );
      return {
        created: Number(result.changes ?? 0) > 0,
        receipt: this.getRelayReceipt(input.routerAppId, input.sessionId, input.turnId)!,
      };
    });
  }

  getInternalCompletion(routerAppId: string, turnId: string): SuperAgentInternalCompletion | undefined {
    const row = this.db
      .prepare('SELECT * FROM sa_internal_completions WHERE router_app_id = ? AND turn_id = ?')
      .get(routerAppId, turnId) as {
        router_app_id: string; turn_id: string; ticket_id: string; origin_chat_id: string; target_chat_id: string;
        prompt: string; status: 'pending' | 'delivered' | 'failed' | 'cancelled'; attempts: number; last_error: string | null;
        stale: number; corrective: number; owner_open_id: string | null; session_title: string | null; worker_session_id: string | null;
        worker_turn_id: string | null; receipt_kind: 'explicit' | 'auto' | null; notified_at: number | null;
        next_attempt_at: number; created_at: number; updated_at: number;
      } | undefined;
    return row ? {
      routerAppId: row.router_app_id,
      turnId: row.turn_id,
      ticketId: row.ticket_id,
      originChatId: row.origin_chat_id,
      targetChatId: row.target_chat_id,
      prompt: row.prompt,
      status: row.status,
      attempts: Number(row.attempts),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      stale: Number(row.stale) === 1,
      corrective: Number(row.corrective) === 1,
      ...(row.owner_open_id ? { ownerOpenId: row.owner_open_id } : {}),
      ...(row.session_title ? { sessionTitle: row.session_title } : {}),
      ...(row.worker_session_id ? { workerSessionId: row.worker_session_id } : {}),
      ...(row.worker_turn_id ? { workerTurnId: row.worker_turn_id } : {}),
      ...(row.receipt_kind ? { receiptKind: row.receipt_kind } : {}),
      ...(row.notified_at !== null ? { notifiedAt: Number(row.notified_at) } : {}),
      nextAttemptAt: Number(row.next_attempt_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    } : undefined;
  }

  recordInternalCompletionPending(input: {
    routerAppId: string;
    turnId: string;
    ticketId: string;
    originChatId: string;
    targetChatId: string;
    prompt: string;
    stale: boolean;
    corrective?: boolean;
    ownerOpenId?: string;
    sessionTitle?: string;
    workerSessionId?: string;
    workerTurnId?: string;
    receiptKind?: 'explicit' | 'auto';
    error: string;
    nextAttemptAt: number;
    now: number;
  }): SuperAgentInternalCompletion {
    return this.runInTx(() => {
      this.db
        .prepare(`
          INSERT INTO sa_internal_completions (
            router_app_id, turn_id, ticket_id, origin_chat_id, target_chat_id, prompt,
            status, attempts, last_error, stale, corrective, owner_open_id, session_title,
            worker_session_id, worker_turn_id, receipt_kind, next_attempt_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(router_app_id, turn_id) DO UPDATE SET
            ticket_id = excluded.ticket_id,
            origin_chat_id = excluded.origin_chat_id,
            target_chat_id = excluded.target_chat_id,
            prompt = excluded.prompt,
            stale = excluded.stale,
            corrective = CASE WHEN excluded.corrective = 1 THEN 1 ELSE sa_internal_completions.corrective END,
            owner_open_id = COALESCE(excluded.owner_open_id, sa_internal_completions.owner_open_id),
            session_title = COALESCE(excluded.session_title, sa_internal_completions.session_title),
            worker_session_id = COALESCE(excluded.worker_session_id, sa_internal_completions.worker_session_id),
            worker_turn_id = COALESCE(excluded.worker_turn_id, sa_internal_completions.worker_turn_id),
            receipt_kind = COALESCE(excluded.receipt_kind, sa_internal_completions.receipt_kind),
            status = 'pending',
            attempts = sa_internal_completions.attempts + 1,
            last_error = excluded.last_error,
            next_attempt_at = excluded.next_attempt_at,
            updated_at = excluded.updated_at
          WHERE sa_internal_completions.status != 'delivered'
        `)
        .run(
          input.routerAppId,
          input.turnId,
          input.ticketId,
          input.originChatId,
          input.targetChatId,
          input.prompt,
          input.error,
          input.stale ? 1 : 0,
          input.corrective ? 1 : 0,
          input.ownerOpenId ?? null,
          input.sessionTitle ?? null,
          input.workerSessionId ?? null,
          input.workerTurnId ?? null,
          input.receiptKind ?? null,
          input.nextAttemptAt,
          input.now,
          input.now,
        );
      return this.getInternalCompletion(input.routerAppId, input.turnId)!;
    });
  }

  listDueInternalCompletions(routerAppId: string, now: number, limit = 20): SuperAgentInternalCompletion[] {
    const capped = Math.max(1, Math.min(100, limit));
    const rows = this.db
      .prepare(`
        SELECT turn_id FROM sa_internal_completions
        WHERE router_app_id = ? AND status = 'pending' AND next_attempt_at <= ?
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT ?
      `)
      .all(routerAppId, now, capped) as Array<{ turn_id: string }>;
    return rows
      .map(row => this.getInternalCompletion(routerAppId, row.turn_id))
      .filter((record): record is SuperAgentInternalCompletion => Boolean(record));
  }

  markInternalCompletionDelivered(routerAppId: string, turnId: string, now: number): void {
    this.db
      .prepare(`
        UPDATE sa_internal_completions
        SET status = 'delivered', last_error = NULL, next_attempt_at = ?, updated_at = ?
        WHERE router_app_id = ? AND turn_id = ? AND status != 'delivered'
      `)
      .run(now, now, routerAppId, turnId);
  }

  /** 记录一次已注入 Router 的内部完成事件，供最终发送前的回合/关闭校验按 Router turnId 查询。 */
  recordInternalCompletionDelivered(input: {
    routerAppId: string;
    turnId: string;
    ticketId: string;
    originChatId: string;
    targetChatId: string;
    prompt: string;
    stale: boolean;
    corrective?: boolean;
    ownerOpenId?: string;
    sessionTitle?: string;
    workerSessionId?: string;
    workerTurnId?: string;
    receiptKind?: 'explicit' | 'auto';
    now: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO sa_internal_completions (
          router_app_id, turn_id, ticket_id, origin_chat_id, target_chat_id, prompt,
          status, attempts, last_error, stale, corrective, owner_open_id, session_title,
          worker_session_id, worker_turn_id, receipt_kind, notified_at, next_attempt_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'delivered', 1, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
        ON CONFLICT(router_app_id, turn_id) DO UPDATE SET
          ticket_id = excluded.ticket_id,
          origin_chat_id = excluded.origin_chat_id,
          target_chat_id = excluded.target_chat_id,
          prompt = excluded.prompt,
          status = 'delivered',
          last_error = NULL,
          stale = excluded.stale,
          corrective = CASE WHEN excluded.corrective = 1 THEN 1 ELSE sa_internal_completions.corrective END,
          owner_open_id = COALESCE(excluded.owner_open_id, sa_internal_completions.owner_open_id),
          session_title = COALESCE(excluded.session_title, sa_internal_completions.session_title),
          worker_session_id = COALESCE(excluded.worker_session_id, sa_internal_completions.worker_session_id),
          worker_turn_id = COALESCE(excluded.worker_turn_id, sa_internal_completions.worker_turn_id),
          receipt_kind = COALESCE(excluded.receipt_kind, sa_internal_completions.receipt_kind),
          next_attempt_at = excluded.next_attempt_at,
          updated_at = excluded.updated_at
        WHERE sa_internal_completions.status != 'delivered'
      `)
      .run(
        input.routerAppId,
        input.turnId,
        input.ticketId,
        input.originChatId,
        input.targetChatId,
        input.prompt,
        input.stale ? 1 : 0,
        input.corrective ? 1 : 0,
        input.ownerOpenId ?? null,
        input.sessionTitle ?? null,
        input.workerSessionId ?? null,
        input.workerTurnId ?? null,
        input.receiptKind ?? null,
        input.now,
        input.now,
        input.now,
      );
  }

  markInternalCompletionRetryFailure(
    routerAppId: string,
    turnId: string,
    error: string,
    nextAttemptAt: number,
    final: boolean,
    now: number,
  ): void {
    this.db
      .prepare(`
        UPDATE sa_internal_completions
        SET status = ?, attempts = attempts + 1, last_error = ?, next_attempt_at = ?, updated_at = ?
        WHERE router_app_id = ? AND turn_id = ? AND status != 'delivered'
      `)
      .run(final ? 'failed' : 'pending', error, nextAttemptAt, now, routerAppId, turnId);
  }

  /**
   * 内联 relay 已由 recordInternalCompletionPending 把 attempts 计到上限后，
   * 直接把记录终态化为 failed（不再重复 +1），使恢复清扫不再注入第四次。
   * 已 delivered 的行不回退。
   */
  markInternalCompletionExhausted(routerAppId: string, turnId: string, error: string, now: number): void {
    this.db
      .prepare(`
        UPDATE sa_internal_completions
        SET status = 'failed', last_error = ?, next_attempt_at = ?, updated_at = ?
        WHERE router_app_id = ? AND turn_id = ? AND status IN ('pending', 'failed')
      `)
      .run(error, now, now, routerAppId, turnId);
  }

  getFailureNotice(routerAppId: string, noticeKey: string): SuperAgentFailureNotice | undefined {
    const row = this.db
      .prepare('SELECT * FROM sa_failure_notices WHERE router_app_id = ? AND notice_key = ?')
      .get(routerAppId, noticeKey) as {
        router_app_id: string; notice_key: string; content: string; status: 'pending' | 'sent';
        attempts: number; last_error: string | null; next_attempt_at: number; claimed_at: number | null;
        created_at: number; updated_at: number;
      } | undefined;
    return row ? {
      routerAppId: row.router_app_id,
      noticeKey: row.notice_key,
      content: row.content,
      status: row.status,
      attempts: Number(row.attempts),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      nextAttemptAt: Number(row.next_attempt_at),
      ...(row.claimed_at !== null ? { claimedAt: Number(row.claimed_at) } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    } : undefined;
  }

  recordFailureNoticePending(input: {
    routerAppId: string;
    noticeKey: string;
    content: string;
    error?: string;
    nextAttemptAt: number;
    now: number;
  }): SuperAgentFailureNotice {
    return this.runInTx(() => {
      this.db
        .prepare(`
          INSERT INTO sa_failure_notices (
            router_app_id, notice_key, content, status, attempts, last_error,
            next_attempt_at, claimed_at, created_at, updated_at
          ) VALUES (?, ?, ?, 'pending', 1, ?, ?, NULL, ?, ?)
          ON CONFLICT(router_app_id, notice_key) DO UPDATE SET
            content = excluded.content,
            status = 'pending',
            attempts = sa_failure_notices.attempts + 1,
            last_error = excluded.last_error,
            next_attempt_at = excluded.next_attempt_at,
            -- 保留进行中的 claim：同一通知键被并发重记时，不能清空 claimed_at
            -- 让第二个发送方重复发同一封 Owner 通知；过期 claim 仍可凭租约回收。
            claimed_at = sa_failure_notices.claimed_at,
            updated_at = excluded.updated_at
          WHERE sa_failure_notices.status != 'sent'
        `)
        .run(input.routerAppId, input.noticeKey, input.content, input.error ?? null, input.nextAttemptAt, input.now, input.now);
      return this.getFailureNotice(input.routerAppId, input.noticeKey)!;
    });
  }

  listDueFailureNotices(routerAppId: string, now: number, limit = 20): SuperAgentFailureNotice[] {
    const capped = Math.max(1, Math.min(100, limit));
    const rows = this.db
      .prepare(`
        SELECT notice_key FROM sa_failure_notices
        WHERE router_app_id = ? AND status = 'pending' AND next_attempt_at <= ?
          AND (claimed_at IS NULL OR claimed_at <= ?)
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT ?
      `)
      .all(routerAppId, now, now - 60_000, capped) as Array<{ notice_key: string }>;
    return rows
      .map(row => this.getFailureNotice(routerAppId, row.notice_key))
      .filter((notice): notice is SuperAgentFailureNotice => Boolean(notice));
  }

  claimFailureNotice(routerAppId: string, noticeKey: string, now: number): boolean {
    const result = this.db
      .prepare(`
        UPDATE sa_failure_notices
        SET claimed_at = ?, updated_at = ?
        WHERE router_app_id = ? AND notice_key = ? AND status = 'pending'
          AND next_attempt_at <= ? AND (claimed_at IS NULL OR claimed_at <= ?)
      `)
      .run(now, now, routerAppId, noticeKey, now, now - 60_000);
    return Number(result.changes ?? 0) > 0;
  }

  markFailureNoticeSent(routerAppId: string, noticeKey: string, now: number): void {
    this.db
      .prepare(`
        UPDATE sa_failure_notices
        SET status = 'sent', claimed_at = NULL, last_error = NULL, updated_at = ?
        WHERE router_app_id = ? AND notice_key = ? AND status != 'sent'
      `)
      .run(now, routerAppId, noticeKey);
  }

  rescheduleFailureNotice(
    routerAppId: string,
    noticeKey: string,
    error: string,
    nextAttemptAt: number,
    now: number,
  ): void {
    this.db
      .prepare(`
        UPDATE sa_failure_notices
        SET claimed_at = NULL, attempts = attempts + 1, last_error = ?, next_attempt_at = ?, updated_at = ?
        WHERE router_app_id = ? AND notice_key = ? AND status = 'pending'
      `)
      .run(error, nextAttemptAt, now, routerAppId, noticeKey);
  }

  markInternalCompletionCancelled(routerAppId: string, turnId: string, reason: string, now: number): void {
    this.db
      .prepare(`
        UPDATE sa_internal_completions
        SET status = 'cancelled', last_error = ?, next_attempt_at = ?, updated_at = ?
        WHERE router_app_id = ? AND turn_id = ? AND status = 'pending'
      `)
      .run(reason, now, now, routerAppId, turnId);
  }

  markInternalCompletionStale(routerAppId: string, turnId: string, prompt: string, now: number): void {
    this.db
      .prepare(`
        UPDATE sa_internal_completions
        SET stale = 1, corrective = 1, prompt = ?, updated_at = ?
        WHERE router_app_id = ? AND turn_id = ? AND status = 'pending'
      `)
      .run(prompt, now, routerAppId, turnId);
  }

  listInternalCompletionNoticeRetries(routerAppId: string, now: number, limit = 20): SuperAgentInternalCompletion[] {
    const capped = Math.max(1, Math.min(100, limit));
    const rows = this.db
      .prepare(`
        SELECT turn_id FROM sa_internal_completions
        WHERE router_app_id = ? AND status = 'failed' AND notified_at IS NULL AND next_attempt_at <= ?
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT ?
      `)
      .all(routerAppId, now, capped) as Array<{ turn_id: string }>;
    return rows
      .map(row => this.getInternalCompletion(routerAppId, row.turn_id))
      .filter((record): record is SuperAgentInternalCompletion => Boolean(record));
  }

  releaseInternalCompletionNotice(routerAppId: string, turnId: string, nextAttemptAt: number, now: number): void {
    this.db
      .prepare(`
        UPDATE sa_internal_completions
        SET notified_at = NULL,
            next_attempt_at = CASE WHEN status = 'failed' THEN ? ELSE next_attempt_at END,
            updated_at = ?
        WHERE router_app_id = ? AND turn_id = ? AND notified_at IS NOT NULL
      `)
      .run(nextAttemptAt, now, routerAppId, turnId);
  }

  claimInternalCompletionNotice(routerAppId: string, turnId: string, now: number): boolean {
    const result = this.db
      .prepare(`
        UPDATE sa_internal_completions
        SET notified_at = ?, updated_at = ?
        WHERE router_app_id = ? AND turn_id = ?
          AND notified_at IS NULL AND status IN ('pending', 'failed')
      `)
      .run(now, now, routerAppId, turnId);
    return Number(result.changes ?? 0) > 0;
  }

  settlePendingExternalTurnsForTicket(
    routerAppId: string,
    ticketId: string,
    replyText: string,
    workerTurnId: string,
    now = Date.now(),
  ): number {
    const result = this.db
      .prepare(`
        UPDATE sa_external_turns
        SET status = 'completed', reply_text = ?, error = NULL,
            delivery_state = 'accepted', request_payload = NULL, updated_at = ?
        WHERE router_app_id = ? AND ticket_id = ? AND worker_turn_id = ?
          AND (status = 'pending' OR (status = 'failed' AND delivery_state = 'accepted' AND error = 'external_result_timeout'))
      `)
      .run(replyText, now, routerAppId, ticketId, workerTurnId);
    return Number(result.changes ?? 0);
  }

  failPendingExternalTurnsForTicket(
    routerAppId: string,
    ticketId: string,
    error: string,
    now = Date.now(),
  ): number {
    const result = this.db
      .prepare(`
        UPDATE sa_external_turns
        SET status = 'failed', error = ?, updated_at = ?
        WHERE router_app_id = ? AND ticket_id = ? AND status = 'pending'
      `)
      .run(error, now, routerAppId, ticketId);
    return Number(result.changes ?? 0);
  }
}
