import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { openDatabaseSyncOrThrow, sqliteTransactionIsOpen, type DatabaseSyncLike, type StatementLike } from './sqlite-compat.js';

const RETENTION_MS = 72 * 60 * 60 * 1000;
const MAX_PENDING = 50;
const BATCH_SIZE = 256;

export interface TakeoverQueueKey {
  appId: string;
  sessionKey: string;
  messageId: string;
}

export interface TakeoverQueueInput extends TakeoverQueueKey {
  chatId: string;
  /** Notification target supplied by authenticated inbound handling, never inferred from a quote/forward. */
  senderId: string;
  replyInThread: boolean;
  /** Host receipt time, not the provider's message creation timestamp. */
  receivedAtMs: number;
  /** Minimal original message/sender plus any already-captured forward seed. Stored byte-for-byte. */
  rawEventJson: string;
  /** Original resource references/metadata only; the store never downloads or invents local files. */
  attachments: Record<string, unknown>[];
}

export interface TakeoverQueueRecord extends TakeoverQueueInput {
  sequence: number;
  expiresAtMs: number;
}

export interface TakeoverExpiryNotice extends TakeoverQueueKey {
  chatId: string;
  senderId: string;
  replyInThread: boolean;
  noticeId: string;
}

export interface TakeoverQueueReceipt extends Omit<TakeoverExpiryNotice, 'noticeId'> {
  receiptId: string;
  /** The original admission result; expiry obligations are tracked separately. */
  kind: 'queued' | 'full' | 'expired';
  sequence?: number;
  receivedAtMs: number;
  expiresAtMs: number;
}

export type TakeoverQueueCursor = Pick<TakeoverQueueRecord, 'sessionKey' | 'sequence'>;
/** The retained tombstone supplies the immutable time component of this keyset. */
export type TakeoverOutboxCursor = Pick<TakeoverQueueKey, 'sessionKey' | 'messageId'>;

export interface TakeoverQueueOutcome {
  kind: 'queued' | 'duplicate' | 'full' | 'expired';
  sequence?: number;
  expiresAtMs?: number;
}

interface QueueRow {
  app_id: string;
  session_key: string;
  message_id: string;
  chat_id: string;
  sender_id: string;
  reply_in_thread: number;
  received_at_ms: number;
  expires_at_ms: number;
  sequence: number;
  raw_event_json: string;
  attachments_json: string;
}

function original(row: QueueRow): TakeoverQueueRecord {
  return {
    appId: row.app_id, sessionKey: row.session_key, messageId: row.message_id,
    chatId: row.chat_id, senderId: row.sender_id, replyInThread: row.reply_in_thread === 1,
    receivedAtMs: row.received_at_ms, sequence: row.sequence, expiresAtMs: row.expires_at_ms,
    rawEventJson: row.raw_event_json, attachments: JSON.parse(row.attachments_json) as Record<string, unknown>[],
  };
}

function validateKey(key: TakeoverQueueKey): void {
  for (const value of [key.appId, key.sessionKey, key.messageId]) {
    if (typeof value !== 'string' || value.length === 0) throw new Error('invalid_takeover_queue_key');
  }
}

function timestamp(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid_takeover_queue_time');
  return value;
}

/**
 * Per-host SQLite storage, NOT distributed admission or an execution queue.
 * There is deliberately no dequeue/dispatch API.
 *
 * Construction is inert. Only enqueue creates a missing database; the caller
 * gates new admission on its enabled flag. Reads/expiry can reopen an existing
 * database independently of that flag to finish previously accepted duties.
 * Give the database a dedicated parent directory (enforced mode 0700).
 */
export class TakeoverQueueStore {
  private readonly path: string;
  private db: DatabaseSyncLike | undefined;
  private readonly statements = new Map<string, StatementLike>();
  private closed = false;

  constructor(path: string, private readonly now: () => number = Date.now) {
    if (!path || path === ':memory:') throw new Error('takeover_queue_requires_file');
    this.path = resolve(path);
  }

  close(): void {
    if (this.closed) return;
    this.db?.close();
    this.db = undefined;
    this.statements.clear();
    this.closed = true;
  }

  private open(create: boolean): boolean {
    if (this.closed) throw new Error('takeover_queue_closed');
    if (this.db) return true;
    const file = lstatSync(this.path, { throwIfNoEntry: false });
    if (!file && !create) return false;
    if (file && !file.isFile()) throw new Error('unsafe_takeover_queue_file');
    const directory = dirname(this.path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error('unsafe_takeover_queue_directory');
    chmodSync(directory, 0o700);
    // Set the file mode BEFORE SQLite creates journals or writes original data.
    if (!file) {
      try { closeSync(openSync(this.path, 'wx', 0o600)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!lstatSync(this.path).isFile()) throw new Error('unsafe_takeover_queue_file');
      }
    }
    chmodSync(this.path, 0o600);
    const db = openDatabaseSyncOrThrow(this.path);
    try {
      // DELETE avoids retaining old originals in a WAL after expiry. FULL keeps
      // acknowledged commits durable; secure_delete clears obsolete page bytes.
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
      db.exec('BEGIN IMMEDIATE');
      db.exec(`CREATE TABLE IF NOT EXISTS takeover_queue (
        app_id TEXT NOT NULL, session_key TEXT NOT NULL, message_id TEXT NOT NULL,
        chat_id TEXT NOT NULL, sender_id TEXT NOT NULL, reply_in_thread INTEGER NOT NULL CHECK(reply_in_thread IN (0,1)),
        received_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
        sequence INTEGER, status TEXT NOT NULL CHECK(status IN ('pending','full','expired')),
        raw_event_json TEXT, attachments_json TEXT,
        notice_id TEXT, expiry_notified_at_ms INTEGER,
        receipt_id TEXT NOT NULL, receipt_kind TEXT NOT NULL CHECK(receipt_kind IN ('queued','full','expired')),
        receipt_status TEXT NOT NULL DEFAULT 'pending' CHECK(receipt_status IN ('pending','sent')),
        receipt_message_id TEXT,
        CHECK((receipt_status='pending' AND receipt_message_id IS NULL) OR (receipt_status='sent' AND receipt_message_id IS NOT NULL)),
        PRIMARY KEY(app_id,session_key,message_id),
        CHECK((status='pending' AND sequence IS NOT NULL AND raw_event_json IS NOT NULL AND attachments_json IS NOT NULL)
          OR (status<>'pending' AND raw_event_json IS NULL AND attachments_json IS NULL)),
        CHECK((status='full' AND notice_id IS NULL) OR (status<>'full' AND notice_id IS NOT NULL))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS takeover_queue_sequence ON takeover_queue(app_id,session_key,sequence);
      CREATE INDEX IF NOT EXISTS takeover_queue_session_pending ON takeover_queue(app_id,session_key,sequence) WHERE status='pending';
      CREATE INDEX IF NOT EXISTS takeover_queue_expiry ON takeover_queue(expires_at_ms) WHERE status='pending';
      CREATE INDEX IF NOT EXISTS takeover_queue_app_expiry ON takeover_queue(app_id,expires_at_ms) WHERE status='pending';
      CREATE INDEX IF NOT EXISTS takeover_queue_notices ON takeover_queue(app_id,expires_at_ms,session_key,message_id)
        WHERE status='expired' AND expiry_notified_at_ms IS NULL;
      CREATE INDEX IF NOT EXISTS takeover_queue_receipts ON takeover_queue(app_id,received_at_ms,session_key,message_id) WHERE receipt_status='pending';`);
      db.exec('COMMIT');
      this.db = db;
      return true;
    } catch (error) {
      try { if (sqliteTransactionIsOpen(db)) db.exec('ROLLBACK'); } finally { db.close(); }
      throw error;
    }
  }

  private statement(sql: string): StatementLike {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db!.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private transaction<T>(run: () => T): T {
    this.db!.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db!.exec('COMMIT');
      return result;
    } catch (error) {
      if (sqliteTransactionIsOpen(this.db!)) this.db!.exec('ROLLBACK');
      throw error;
    }
  }

  /** At most 50 rows: called under the same write lock as session admission/read. */
  private expireSession(appId: string, sessionKey: string, now: number): void {
    this.statement(`UPDATE takeover_queue SET status='expired',raw_event_json=NULL,attachments_json=NULL
      WHERE app_id=? AND session_key=? AND status='pending' AND expires_at_ms<=?`).run(appId, sessionKey, now);
  }

  enqueue(input: TakeoverQueueInput): TakeoverQueueOutcome {
    validateKey(input);
    this.open(true);
    return this.transaction(() => {
      const now = timestamp(this.now());
      this.expireSession(input.appId, input.sessionKey, now);
      const prior = this.statement('SELECT sequence,expires_at_ms FROM takeover_queue WHERE app_id=? AND session_key=? AND message_id=?')
        .get(input.appId, input.sessionKey, input.messageId) as { sequence: number | null; expires_at_ms: number } | undefined;
      // All terminal keys are permanent tombstones; retries cannot readdress,
      // extend TTL, rewrite originals or become newly accepted after a full queue.
      if (prior) return { kind: 'duplicate', ...(prior.sequence === null ? {} : { sequence: prior.sequence }), expiresAtMs: prior.expires_at_ms };
      const expiresAtMs = timestamp(timestamp(input.receivedAtMs) + RETENTION_MS);
      if (typeof input.chatId !== 'string' || !input.chatId || typeof input.senderId !== 'string' || !input.senderId || typeof input.replyInThread !== 'boolean') {
        throw new Error('invalid_takeover_queue_target');
      }
      const { depth } = this.statement("SELECT COUNT(*) AS depth FROM takeover_queue WHERE app_id=? AND session_key=? AND status='pending'")
        .get(input.appId, input.sessionKey) as { depth: number };
      const kind = expiresAtMs <= now ? 'expired' : depth >= MAX_PENDING ? 'full' : 'queued';
      let sequence: number | null = null;
      let rawEventJson: string | null = null;
      let attachmentsJson: string | null = null;
      if (kind === 'queued') {
        if (typeof input.rawEventJson !== 'string' || !Array.isArray(input.attachments)) throw new Error('invalid_takeover_queue_original');
        const event = JSON.parse(input.rawEventJson) as unknown;
        if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('invalid_takeover_queue_original');
        rawEventJson = input.rawEventJson;
        attachmentsJson = JSON.stringify(input.attachments);
        const row = this.statement('SELECT COALESCE(MAX(sequence),0) AS last FROM takeover_queue WHERE app_id=? AND session_key=?')
          .get(input.appId, input.sessionKey) as { last: number };
        sequence = timestamp(row.last + 1);
      }
      this.statement(`INSERT INTO takeover_queue(app_id,session_key,message_id,chat_id,sender_id,reply_in_thread,
        received_at_ms,expires_at_ms,sequence,status,raw_event_json,attachments_json,notice_id,receipt_id,receipt_kind)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.appId, input.sessionKey, input.messageId, input.chatId, input.senderId,
        input.replyInThread ? 1 : 0, input.receivedAtMs, expiresAtMs, sequence, kind === 'queued' ? 'pending' : kind,
        rawEventJson, attachmentsJson, kind === 'full' ? null : randomUUID(), randomUUID(), kind);
      return { kind, ...(sequence === null ? {} : { sequence }), expiresAtMs };
    });
  }

  /** Returns copies of the originals in arrival/commit order, never expired payloads. */
  pending(appId: string, sessionKey: string): TakeoverQueueRecord[] {
    if (!this.open(false)) return [];
    return this.transaction(() => {
      this.expireSession(appId, sessionKey, timestamp(this.now()));
      const rows = this.statement(`SELECT * FROM takeover_queue WHERE app_id=? AND session_key=? AND status='pending' ORDER BY sequence LIMIT ?`)
        .all(appId, sessionKey, MAX_PENDING) as QueueRow[];
      return rows.map(original);
    });
  }

  /**
   * Original references for attachment maintenance, ordered by (sessionKey,sequence).
   * Max 256 per call; pass the last returned record as `after` to continue a scan.
   * New arrivals behind that cursor are picked up on the next complete scan.
   */
  appPending(appId: string, limit = 50, after?: TakeoverQueueCursor): TakeoverQueueRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid_takeover_queue_limit');
    if (after && (typeof after.sessionKey !== 'string' || !Number.isSafeInteger(after.sequence) || after.sequence < 1)) throw new Error('invalid_takeover_queue_cursor');
    if (!this.open(false)) return [];
    return this.transaction(() => {
      const now = timestamp(this.now());
      this.statement(`UPDATE takeover_queue SET status='expired',raw_event_json=NULL,attachments_json=NULL
        WHERE rowid IN (SELECT rowid FROM takeover_queue WHERE app_id=? AND status='pending' AND expires_at_ms<=? ORDER BY expires_at_ms LIMIT ?)`)
        .run(appId, now, BATCH_SIZE);
      const rows = this.statement(`SELECT * FROM takeover_queue WHERE app_id=? AND status='pending' AND expires_at_ms>?
        AND (session_key,sequence)>(?,?) ORDER BY session_key,sequence LIMIT ?`)
        .all(appId, now, after?.sessionKey ?? '', after?.sequence ?? 0, Math.min(limit, BATCH_SIZE)) as QueueRow[];
      return rows.map(original);
    });
  }

  /** Includes expired/full tombstones: disabling admission must not replay old input. */
  has(key: TakeoverQueueKey): boolean {
    validateKey(key);
    if (!this.open(false)) return false;
    return this.statement('SELECT 1 FROM takeover_queue WHERE app_id=? AND session_key=? AND message_id=?')
      .get(key.appId, key.sessionKey, key.messageId) != null; // Node: undefined; Bun: null.
  }

  /** Exact-key lookup is independent of the bounded maintenance page. */
  pendingReceipt(key: TakeoverQueueKey): TakeoverQueueReceipt | undefined {
    validateKey(key);
    if (!this.open(false)) return undefined;
    const row = this.statement(`SELECT app_id,session_key,message_id,chat_id,sender_id,reply_in_thread,
      receipt_id,receipt_kind,sequence,received_at_ms,expires_at_ms FROM takeover_queue
      WHERE app_id=? AND session_key=? AND message_id=? AND receipt_status='pending'`)
      .get(key.appId, key.sessionKey, key.messageId) as (Omit<QueueRow, 'sequence'> & {
        sequence: number | null; receipt_id: string; receipt_kind: TakeoverQueueReceipt['kind'];
      }) | undefined;
    return row ? { appId: row.app_id, sessionKey: row.session_key, messageId: row.message_id,
      chatId: row.chat_id, senderId: row.sender_id, replyInThread: row.reply_in_thread === 1,
      receiptId: row.receipt_id, kind: row.receipt_kind, ...(row.sequence === null ? {} : { sequence: row.sequence }),
      receivedAtMs: row.received_at_ms, expiresAtMs: row.expires_at_ms } : undefined;
  }

  /** Stable admission-result receipts, up to 256. Continue after the last returned
   * key, even if it has since been ACKed. New rows behind it wait for the next scan.
   * Retrying is notification-only, never execution. */
  pendingReceipts(appId: string, limit = BATCH_SIZE, after?: TakeoverOutboxCursor): TakeoverQueueReceipt[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid_takeover_queue_limit');
    if (after) validateKey({ ...after, appId });
    if (!this.open(false)) return [];
    const rows = this.statement(`SELECT app_id,session_key,message_id,chat_id,sender_id,reply_in_thread,
      receipt_id,receipt_kind,sequence,received_at_ms,expires_at_ms FROM takeover_queue
      WHERE app_id=? AND receipt_status='pending'
      ${after ? `AND (received_at_ms,session_key,message_id)>(SELECT received_at_ms,session_key,message_id
        FROM takeover_queue WHERE app_id=? AND session_key=? AND message_id=?)` : ''}
      ORDER BY received_at_ms,session_key,message_id LIMIT ?`)
      .all(appId, ...(after ? [appId, after.sessionKey, after.messageId] : []), Math.min(limit, BATCH_SIZE)) as Array<Omit<QueueRow, 'sequence'> & { sequence: number | null; receipt_id: string; receipt_kind: TakeoverQueueReceipt['kind'] }>;
    return rows.map(row => ({ appId: row.app_id, sessionKey: row.session_key, messageId: row.message_id,
      chatId: row.chat_id, senderId: row.sender_id, replyInThread: row.reply_in_thread === 1,
      receiptId: row.receipt_id, kind: row.receipt_kind, ...(row.sequence === null ? {} : { sequence: row.sequence }),
      receivedAtMs: row.received_at_ms, expiresAtMs: row.expires_at_ms }));
  }

  /** Confirmed provider success only. Preserve pending on duplicate/unknown results. */
  markReceiptSent(key: TakeoverQueueKey, messageId: string): boolean {
    validateKey(key);
    if (typeof messageId !== 'string' || !messageId) throw new Error('invalid_takeover_queue_receipt_message');
    if (!this.open(false)) return false;
    return this.transaction(() => Number(this.statement(`UPDATE takeover_queue SET receipt_status='sent',receipt_message_id=?
      WHERE app_id=? AND session_key=? AND message_id=? AND receipt_status='pending'`)
      .run(messageId, key.appId, key.sessionKey, key.messageId).changes) === 1);
  }

  snapshot(appId: string, sessionKey: string): { depth: number; oldestReceivedAtMs: number | null } {
    if (!this.open(false)) return { depth: 0, oldestReceivedAtMs: null };
    return this.transaction(() => {
      this.expireSession(appId, sessionKey, timestamp(this.now()));
      const row = this.statement(`SELECT COUNT(*) AS depth,MIN(received_at_ms) AS oldest FROM takeover_queue
        WHERE app_id=? AND session_key=? AND status='pending'`).get(appId, sessionKey) as { depth: number; oldest: number | null };
      return { depth: row.depth, oldestReceivedAtMs: row.oldest };
    });
  }

  /** Atomically expires one bounded batch (up to 256). Schedule again for backlog. No publication. */
  expire(): number {
    if (!this.open(false)) return 0;
    return this.transaction(() => Number(this.statement(`UPDATE takeover_queue SET status='expired',raw_event_json=NULL,attachments_json=NULL
      WHERE rowid IN (SELECT rowid FROM takeover_queue WHERE status='pending' AND expires_at_ms<=? ORDER BY expires_at_ms LIMIT ?)`)
      .run(timestamp(this.now()), BATCH_SIZE).changes));
  }

  /** Keyset-paged outstanding duties (max 256), including across ACKed cursors.
   * No claiming/implicit ACK; unknown API outcomes must retry the same noticeId. */
  pendingExpiryNotices(appId: string, limit = BATCH_SIZE, after?: TakeoverOutboxCursor): TakeoverExpiryNotice[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid_takeover_queue_limit');
    if (after) validateKey({ ...after, appId });
    if (!this.open(false)) return [];
    const rows = this.statement(`SELECT app_id,session_key,message_id,chat_id,sender_id,reply_in_thread,notice_id FROM takeover_queue
      WHERE app_id=? AND status='expired' AND expiry_notified_at_ms IS NULL
      ${after ? `AND (expires_at_ms,session_key,message_id)>(SELECT expires_at_ms,session_key,message_id
        FROM takeover_queue WHERE app_id=? AND session_key=? AND message_id=?)` : ''}
      ORDER BY expires_at_ms,session_key,message_id LIMIT ?`)
      .all(appId, ...(after ? [appId, after.sessionKey, after.messageId] : []), Math.min(limit, BATCH_SIZE)) as Array<Pick<QueueRow, 'app_id' | 'session_key' | 'message_id' | 'chat_id' | 'sender_id' | 'reply_in_thread'> & { notice_id: string }>;
    return rows.map(row => ({ appId: row.app_id, sessionKey: row.session_key, messageId: row.message_id,
      chatId: row.chat_id, senderId: row.sender_id, replyInThread: row.reply_in_thread === 1, noticeId: row.notice_id }));
  }

  /** Call ONLY after confirmed notification success; a duplicate/unknown response is not an ACK. */
  markExpiryNotified(key: TakeoverQueueKey): boolean {
    validateKey(key);
    if (!this.open(false)) return false;
    return this.transaction(() => Number(this.statement(`UPDATE takeover_queue SET expiry_notified_at_ms=?
      WHERE app_id=? AND session_key=? AND message_id=? AND status='expired' AND expiry_notified_at_ms IS NULL`)
      .run(timestamp(this.now()), key.appId, key.sessionKey, key.messageId).changes) === 1);
  }
}