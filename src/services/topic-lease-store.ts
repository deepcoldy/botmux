/**
 * Single-topic (`(app_id, chat_id, root_id)`) time-bounded mentionless lease store.
 *
 * Reuses `<dataDir>/grants.sqlite` (WAL + busy_timeout + synchronous=FULL) with an
 * additive `topic_leases` table. Intentionally does NOT bump `PRAGMA user_version`
 * owned by `SqliteGrantStateStore` so rolling restarts / downgrades keep opening
 * `grants.sqlite` cleanly.
 *
 * Security invariants:
 *   • Server-enforced hard TTL bounds (`1m..72h`) both in TypeScript validation
 *     and SQLite `CHECK` constraints — permanent / infinite / no-expiry leases
 *     are strictly forbidden.
 *   • Scoped strictly to `(app_id, chat_id, root_id)` — never writes
 *     `allowedChatGroups` or chat-wide `chatMentionModes`.
 *   • Lazy expiration (`expires_at <= now` treated as inactive immediately on
 *     read/list/revoke) paired with periodic background `sweepExpired()`.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { coordinationModeIsPrimary } from './durable-coordination-runtime.js';
import { grantStateDbPath } from './grant-state-store.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike, type StatementLike } from './sqlite-compat.js';
import { logger } from '../utils/logger.js';

export const TOPIC_LEASE_MIN_DURATION_MS = 60_000; // 1 minute
export const TOPIC_LEASE_MAX_DURATION_MS = 72 * 60 * 60 * 1000; // 72 hours
export const TOPIC_LEASE_DEFAULT_SWEEP_INTERVAL_MS = 5 * 60_000; // 5 minutes

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const ROOT_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const MAX_APP_ID_LEN = 128;
const MAX_CREATED_BY_LEN = 128;

export interface TopicLeaseRecord {
  appId: string;
  chatId: string;
  rootId: string;
  expiresAt: number;
  createdBy: string;
  createdAt: number;
}

export interface GrantTopicLeaseInput {
  appId: string;
  chatId: string;
  rootId: string;
  durationMs: number;
  createdBy: string;
  now?: number;
}

export interface GrantTopicLeaseResult {
  lease: TopicLeaseRecord;
  created: boolean;
  refreshed: boolean;
}

export type TopicLeaseOperation = 'grant' | 'revoke' | 'list';

export interface TopicLeaseRequestInput {
  operation: unknown;
  receiverLarkAppId: string;
  chatId?: unknown;
  rootId?: unknown;
  durationMs?: unknown;
  createdBy?: unknown;
}

export type TopicLeaseSuccess =
  | {
      ok: true;
      operation: 'grant';
      receiverLarkAppId: string;
      created: boolean;
      refreshed: boolean;
      lease: TopicLeaseRecord;
    }
  | {
      ok: true;
      operation: 'revoke';
      receiverLarkAppId: string;
      chatId: string;
      rootId: string;
      removed: boolean;
    }
  | {
      ok: true;
      operation: 'list';
      receiverLarkAppId: string;
      leases: TopicLeaseRecord[];
    };

export interface TopicLeaseFailure {
  ok: false;
  status: number;
  error: string;
  message: string;
  minDurationMs?: number;
  maxDurationMs?: number;
}

export type TopicLeaseResponse = TopicLeaseSuccess | TopicLeaseFailure;

export class TopicLeaseValidationError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
    this.name = 'TopicLeaseValidationError';
  }
}

export function validateTopicLeaseDurationMs(
  raw: unknown,
): { ok: true; durationMs: number } | TopicLeaseFailure {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_duration',
      message: `durationMs must be a finite integer in [${TOPIC_LEASE_MIN_DURATION_MS}, ${TOPIC_LEASE_MAX_DURATION_MS}] (permanent leases are forbidden)`,
      minDurationMs: TOPIC_LEASE_MIN_DURATION_MS,
      maxDurationMs: TOPIC_LEASE_MAX_DURATION_MS,
    };
  }
  if (raw < TOPIC_LEASE_MIN_DURATION_MS) {
    return {
      ok: false,
      status: 400,
      error: 'duration_too_short',
      message: `durationMs (${raw}) is below minimum ${TOPIC_LEASE_MIN_DURATION_MS}ms`,
      minDurationMs: TOPIC_LEASE_MIN_DURATION_MS,
      maxDurationMs: TOPIC_LEASE_MAX_DURATION_MS,
    };
  }
  if (raw > TOPIC_LEASE_MAX_DURATION_MS) {
    return {
      ok: false,
      status: 400,
      error: 'duration_too_long',
      message: `durationMs (${raw}) exceeds maximum ${TOPIC_LEASE_MAX_DURATION_MS}ms`,
      minDurationMs: TOPIC_LEASE_MIN_DURATION_MS,
      maxDurationMs: TOPIC_LEASE_MAX_DURATION_MS,
    };
  }
  return { ok: true, durationMs: raw };
}

function assertAppId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new TopicLeaseValidationError('invalid_app_id', 'appId must be a non-empty string');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_APP_ID_LEN) {
    throw new TopicLeaseValidationError('invalid_app_id', 'appId must be a non-empty string');
  }
  return trimmed;
}

function assertChatId(raw: unknown): string {
  if (typeof raw !== 'string' || !CHAT_ID_RE.test(raw)) {
    throw new TopicLeaseValidationError('invalid_chat_id', 'chatId must be a valid oc_ chat id');
  }
  return raw;
}

function assertRootId(raw: unknown): string {
  if (typeof raw !== 'string' || !ROOT_ID_RE.test(raw)) {
    throw new TopicLeaseValidationError('invalid_root_id', 'rootId must be a valid om_ message id');
  }
  return raw;
}

function assertCreatedBy(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new TopicLeaseValidationError('invalid_created_by', 'createdBy must be a non-empty string');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CREATED_BY_LEN) {
    throw new TopicLeaseValidationError(
      'invalid_created_by',
      `createdBy must be a non-empty string up to ${MAX_CREATED_BY_LEN} characters`,
    );
  }
  return trimmed;
}

function assertTimestamp(raw: number): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new TopicLeaseValidationError('invalid_timestamp', 'now must be a positive safe integer timestamp');
  }
  return raw;
}

interface TopicLeaseRow {
  app_id: unknown;
  chat_id: unknown;
  root_id: unknown;
  expires_at: unknown;
  created_by: unknown;
  created_at: unknown;
}

function rowToRecord(row: TopicLeaseRow): TopicLeaseRecord {
  return {
    appId: String(row.app_id),
    chatId: String(row.chat_id),
    rootId: String(row.root_id),
    expiresAt: Number(row.expires_at),
    createdBy: String(row.created_by),
    createdAt: Number(row.created_at),
  };
}

export class SqliteTopicLeaseStore {
  private readonly statements = new Map<string, StatementLike>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  private constructor(private readonly db: DatabaseSyncLike) {}

  static open(dataDir: string): SqliteTopicLeaseStore {
    const path = grantStateDbPath(dataDir);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = openDatabaseSyncOrThrow(path);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      db.exec('BEGIN IMMEDIATE;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS topic_leases (
          app_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          root_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          CHECK (expires_at > created_at),
          CHECK (expires_at - created_at >= ${TOPIC_LEASE_MIN_DURATION_MS}),
          CHECK (expires_at - created_at <= ${TOPIC_LEASE_MAX_DURATION_MS}),
          PRIMARY KEY (app_id, chat_id, root_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_topic_leases_expires_at
          ON topic_leases (expires_at);
      `);
      db.exec('COMMIT;');
      return new SqliteTopicLeaseStore(db);
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* no transaction or already rolled back */ }
      try { db.close(); } catch { /* preserve the initialization error */ }
      throw error;
    }
  }

  private stmt(sql: string): StatementLike {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  private withWriteTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* preserve original error */ }
      throw error;
    }
  }

  /**
   * Idempotently grant or refresh a single-topic mentionless lease.
   * Rejects any out-of-range or non-finite duration before opening a write lock.
   */
  grant(input: GrantTopicLeaseInput): GrantTopicLeaseResult {
    const appId = assertAppId(input.appId);
    const chatId = assertChatId(input.chatId);
    const rootId = assertRootId(input.rootId);
    const createdBy = assertCreatedBy(input.createdBy);
    const durationCheck = validateTopicLeaseDurationMs(input.durationMs);
    if (!durationCheck.ok) {
      throw new TopicLeaseValidationError(durationCheck.error, durationCheck.message, durationCheck.status);
    }
    const now = assertTimestamp(input.now ?? Date.now());
    const expiresAt = now + durationCheck.durationMs;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
      throw new TopicLeaseValidationError('invalid_timestamp', 'computed expiresAt overflows safe integer range');
    }

    return this.withWriteTransaction(() => {
      const existing = this.stmt(
        'SELECT expires_at FROM topic_leases WHERE app_id = ? AND chat_id = ? AND root_id = ?',
      ).get(appId, chatId, rootId) as { expires_at?: unknown } | null | undefined;
      const wasActive = existing != null && Number(existing.expires_at) > now;

      this.stmt(`
        INSERT INTO topic_leases (app_id, chat_id, root_id, expires_at, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (app_id, chat_id, root_id) DO UPDATE SET
          expires_at = excluded.expires_at,
          created_by = excluded.created_by,
          created_at = excluded.created_at
      `).run(appId, chatId, rootId, expiresAt, createdBy, now);

      return {
        lease: { appId, chatId, rootId, expiresAt, createdBy, createdAt: now },
        created: !wasActive,
        refreshed: wasActive,
      };
    });
  }

  /**
   * Revoke a single-topic lease. Always deletes any persisted row (including
   * stale unswept rows) and reports `removed: true` only when the lease was
   * still active at `now`, keeping return semantics independent of sweep timing.
   */
  revoke(appId: string, chatId: string, rootId: string, now: number = Date.now()): { removed: boolean } {
    const validAppId = assertAppId(appId);
    const validChatId = assertChatId(chatId);
    const validRootId = assertRootId(rootId);
    const validNow = assertTimestamp(now);

    return this.withWriteTransaction(() => {
      const existing = this.stmt(
        'SELECT expires_at FROM topic_leases WHERE app_id = ? AND chat_id = ? AND root_id = ?',
      ).get(validAppId, validChatId, validRootId) as { expires_at?: unknown } | null | undefined;
      const wasActive = existing != null && Number(existing.expires_at) > validNow;

      this.stmt(
        'DELETE FROM topic_leases WHERE app_id = ? AND chat_id = ? AND root_id = ?',
      ).run(validAppId, validChatId, validRootId);

      return { removed: wasActive };
    });
  }

  /**
   * List active (non-expired) topic leases for an app, optionally narrowed to
   * a single chat. Expired rows are filtered lazily even before sweep runs.
   */
  list(appId: string, options?: { chatId?: string; now?: number }): TopicLeaseRecord[] {
    const validAppId = assertAppId(appId);
    const validChatId = options?.chatId !== undefined ? assertChatId(options.chatId) : undefined;
    const validNow = assertTimestamp(options?.now ?? Date.now());

    const rows = validChatId
      ? (this.stmt(`
          SELECT app_id, chat_id, root_id, expires_at, created_by, created_at
          FROM topic_leases
          WHERE app_id = ? AND chat_id = ? AND expires_at > ?
          ORDER BY expires_at ASC, chat_id ASC, root_id ASC
        `).all(validAppId, validChatId, validNow) as TopicLeaseRow[])
      : (this.stmt(`
          SELECT app_id, chat_id, root_id, expires_at, created_by, created_at
          FROM topic_leases
          WHERE app_id = ? AND expires_at > ?
          ORDER BY expires_at ASC, chat_id ASC, root_id ASC
        `).all(validAppId, validNow) as TopicLeaseRow[]);

    return rows.map(rowToRecord);
  }

  /**
   * Pure-read lazy-expiry check for the inbound message hot path.
   * Returns true strictly when a lease row exists and `expires_at > now`.
   */
  isActive(appId: string, chatId: string, rootId: string, now: number = Date.now()): boolean {
    if (!appId || !chatId || !rootId) return false;
    if (typeof now !== 'number' || !Number.isFinite(now)) return false;
    const row = this.stmt(
      'SELECT expires_at FROM topic_leases WHERE app_id = ? AND chat_id = ? AND root_id = ?',
    ).get(appId, chatId, rootId) as { expires_at?: unknown } | null | undefined;
    if (!row) return false;
    const expiresAt = Number(row.expires_at);
    return Number.isFinite(expiresAt) && expiresAt > now;
  }

  /** Delete all expired rows (`expires_at <= now`) across apps. */
  sweepExpired(now: number = Date.now()): number {
    const validNow = assertTimestamp(now);
    return this.withWriteTransaction(() => {
      const res = this.stmt('DELETE FROM topic_leases WHERE expires_at <= ?').run(validNow);
      return Number(res.changes);
    });
  }

  /** Start a background periodic sweep timer (`unref`'d). Replaces any prior timer. */
  startSweepTimer(
    intervalMs: number = TOPIC_LEASE_DEFAULT_SWEEP_INTERVAL_MS,
    nowFn: () => number = Date.now,
  ): () => void {
    this.stopSweepTimer();
    const timer = setInterval(() => {
      if (this.closed) return;
      try {
        const removed = this.sweepExpired(nowFn());
        if (removed > 0) {
          logger.debug(`[topic-lease] swept ${removed} expired topic lease(s)`);
        }
      } catch (err) {
        logger.warn(`[topic-lease] sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, intervalMs);
    timer.unref?.();
    this.sweepTimer = timer;
    return () => {
      if (this.sweepTimer === timer) {
        clearInterval(timer);
        this.sweepTimer = null;
      }
    };
  }

  private stopSweepTimer(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopSweepTimer();
    this.statements.clear();
    this.db.close();
  }
}

// ─── Daemon lifecycle & service entry points ──────────────────────────────────

let activeStore: SqliteTopicLeaseStore | null = null;

export function initTopicLeaseStoreForDaemon(input: {
  dataDir: string;
  sweepIntervalMs?: number;
  nowFn?: () => number;
  env?: NodeJS.ProcessEnv;
}): SqliteTopicLeaseStore | null {
  closeTopicLeaseStore();
  // Mirror initGrantStateForDaemon: in BOTMUX_COORDINATION_MODE=primary, each
  // replica owns an isolated local dataDir. Opening replica-local grants.sqlite
  // would let a revoked lease resurrect after failover/failback. Fail closed
  // and refuse mutations via 501 instead.
  if (coordinationModeIsPrimary(input.env)) {
    logger.info(
      '[topic-lease] disabled in BOTMUX_COORDINATION_MODE=primary ' +
      '(replica-local grants.sqlite is not shared across replicas)',
    );
    return null;
  }
  const store = SqliteTopicLeaseStore.open(input.dataDir);
  try {
    const nowFn = input.nowFn ?? Date.now;
    store.sweepExpired(nowFn());
    store.startSweepTimer(input.sweepIntervalMs ?? TOPIC_LEASE_DEFAULT_SWEEP_INTERVAL_MS, nowFn);
    activeStore = store;
    return store;
  } catch (error) {
    try { store.close(); } catch { /* preserve original error */ }
    throw error;
  }
}

export function closeTopicLeaseStore(): void {
  if (!activeStore) return;
  const store = activeStore;
  activeStore = null;
  try {
    store.close();
  } catch (err) {
    logger.warn(`[topic-lease] close failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Inbound dispatch lookup. Fails closed (`false`) in primary multi-replica mode,
 * whenever the store is not initialized, or if a transient SQLite read error occurs.
 */
export function isTopicLeaseActive(
  appId: string,
  chatId: string,
  rootId: string,
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (coordinationModeIsPrimary(env)) return false;
  if (!activeStore) return false;
  try {
    return activeStore.isActive(appId, chatId, rootId, now);
  } catch (err) {
    logger.warn(`[topic-lease:${appId}] lookup failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export function applyTopicLeaseRequest(
  input: TopicLeaseRequestInput,
  deps?: { store?: SqliteTopicLeaseStore | null; now?: () => number; env?: NodeJS.ProcessEnv },
): TopicLeaseResponse {
  if (coordinationModeIsPrimary(deps?.env)) {
    return {
      ok: false,
      status: 501,
      error: 'unsupported_in_primary_mode',
      message: 'topic_leases are disabled in BOTMUX_COORDINATION_MODE=primary because replica-local SQLite is not shared',
    };
  }
  if (input.operation !== 'grant' && input.operation !== 'revoke' && input.operation !== 'list') {
    return {
      ok: false,
      status: 400,
      error: 'invalid_operation',
      message: 'operation must be grant, revoke, or list',
    };
  }
  const store = deps && 'store' in deps ? deps.store : activeStore;
  if (!store) {
    return {
      ok: false,
      status: 503,
      error: 'topic_lease_store_unavailable',
      message: 'Topic lease store is not initialized',
    };
  }
  const now = (deps?.now ?? Date.now)();

  try {
    if (input.operation === 'grant') {
      const chatId = assertChatId(input.chatId);
      const rootId = assertRootId(input.rootId);
      const durationCheck = validateTopicLeaseDurationMs(input.durationMs);
      if (!durationCheck.ok) return durationCheck;
      const createdBy = input.createdBy === undefined ? 'ipc' : assertCreatedBy(input.createdBy);
      const granted = store.grant({
        appId: input.receiverLarkAppId,
        chatId,
        rootId,
        durationMs: durationCheck.durationMs,
        createdBy,
        now,
      });
      logger.info(
        `[topic-lease:${input.receiverLarkAppId}] ${granted.created ? 'granted' : 'refreshed'} ` +
        `chat=${granted.lease.chatId.substring(0, 12)} root=${granted.lease.rootId.substring(0, 12)} ` +
        `expiresAt=${granted.lease.expiresAt} by=${granted.lease.createdBy}`,
      );
      return {
        ok: true,
        operation: 'grant',
        receiverLarkAppId: input.receiverLarkAppId,
        created: granted.created,
        refreshed: granted.refreshed,
        lease: granted.lease,
      };
    }

    if (input.operation === 'revoke') {
      const chatId = assertChatId(input.chatId);
      const rootId = assertRootId(input.rootId);
      const { removed } = store.revoke(input.receiverLarkAppId, chatId, rootId, now);
      if (removed) {
        logger.info(
          `[topic-lease:${input.receiverLarkAppId}] revoked ` +
          `chat=${chatId.substring(0, 12)} root=${rootId.substring(0, 12)}`,
        );
      }
      return {
        ok: true,
        operation: 'revoke',
        receiverLarkAppId: input.receiverLarkAppId,
        chatId,
        rootId,
        removed,
      };
    }

    // operation === 'list'
    const chatId = input.chatId === undefined ? undefined : assertChatId(input.chatId);
    const leases = store.list(input.receiverLarkAppId, {
      ...(chatId !== undefined ? { chatId } : {}),
      now,
    });
    return {
      ok: true,
      operation: 'list',
      receiverLarkAppId: input.receiverLarkAppId,
      leases,
    };
  } catch (error) {
    if (error instanceof TopicLeaseValidationError) {
      return {
        ok: false,
        status: error.status,
        error: error.code,
        message: error.message,
      };
    }
    logger.warn(
      `[topic-lease:${input.receiverLarkAppId}] ${input.operation} failed: ` +
      `${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      ok: false,
      status: 500,
      error: 'topic_lease_store_error',
      message: 'Failed to process topic lease request',
    };
  }
}

/** Test isolation hook: close any open topic lease store and stop its sweep timer. */
export function __resetTopicLeaseStoreForTest(): void {
  closeTopicLeaseStore();
}
