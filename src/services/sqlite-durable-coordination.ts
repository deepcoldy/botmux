import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import type {
  AbandonAmbiguousOutboxInput,
  AcquireSessionLeaseInput,
  BeginControlOperationAttemptInput,
  BeginControlOperationAttemptResult,
  BeginOutboxAttemptInput,
  BeginOutboxAttemptResult,
  ClaimInboxInput,
  CommitControlOperationCanonicalInput,
  CommitControlOperationCanonicalResult,
  CompleteControlOperationAttemptInput,
  CompleteOutboxAttemptInput,
  ControlOperationAttempt,
  ControlOperationMutationResult,
  DeleteAuxiliaryStateInput,
  DeleteAuxiliaryStateResult,
  DeleteSessionInput,
  DeleteSessionResult,
  DurableAuxiliaryStateRecord,
  DurableCoordinationQueueStats,
  DurableCoordinationStore,
  DurableControlOperationRecord,
  DurableInboxEvent,
  DurableInboxState,
  DurableInboxStatus,
  DurableInsertResult,
  DurableJson,
  DurableOutboxRecord,
  DurableSessionListHints,
  DurableSessionRecord,
  EnqueueControlOperationInput,
  EnqueueOutboxInput,
  InboxClaim,
  InboxClaimMutationResult,
  LeaseMutationResult,
  MarkControlOperationAmbiguousInput,
  MarkOutboxAmbiguousInput,
  OutboxAttempt,
  OutboxMutationResult,
  OutboxReservation,
  PruneTerminalCoordinationRecordsInput,
  PruneTerminalCoordinationRecordsResult,
  ReconcileControlOperationInput,
  ReconcileControlOperationResult,
  RenewInboxClaimInput,
  RenewSessionLeaseInput,
  RequeueAmbiguousOutboxInput,
  ReserveAmbiguousOutboxInput,
  ReserveOutboxInput,
  RetryControlOperationAttemptInput,
  RetryInboxClaimInput,
  RetryOutboxAttemptInput,
  SessionLease,
  SessionLeaseAcquisition,
  WriteSessionInput,
  WriteSessionResult,
  WriteAuxiliaryStateInput,
  WriteAuxiliaryStateResult,
} from './durable-coordination.js';
import {
  DURABLE_INBOX_LANE_LARK_MESSAGE,
  DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND,
} from './durable-coordination.js';
import { durableInboxPayloadsAreEquivalent } from './durable-inbox-idempotency.js';

export const SQLITE_DURABLE_COORDINATION_SCHEMA_VERSION = 6;

export interface SqliteDurableCoordinationOptions {
  /** 测试 seam；生产默认使用当前进程时钟。 */
  now?: () => number;
}

export const SQLITE_DURABLE_COORDINATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS durable_coordination_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  schema_version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_session_leases (
  session_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch >= 1),
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_sessions (
  session_key TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_session_revision_floor (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  min_create_revision INTEGER NOT NULL DEFAULT 0 CHECK(min_create_revision >= 0)
);
INSERT OR IGNORE INTO durable_session_revision_floor(singleton, min_create_revision)
  VALUES(1, 0);

CREATE TABLE IF NOT EXISTS durable_auxiliary_state (
  state_key TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_auxiliary_revision_floor (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  min_create_revision INTEGER NOT NULL DEFAULT 0 CHECK(min_create_revision >= 0)
);
INSERT OR IGNORE INTO durable_auxiliary_revision_floor(singleton, min_create_revision)
  VALUES(1, 0);

CREATE TABLE IF NOT EXISTS durable_inbox (
  event_id TEXT PRIMARY KEY,
  lane TEXT NOT NULL DEFAULT 'lark-message',
  partition_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued', 'claimed', 'completed')),
  visible_at INTEGER NOT NULL,
  claim_owner TEXT,
  claim_epoch INTEGER NOT NULL DEFAULT 0 CHECK(claim_epoch >= 0),
  claim_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS durable_inbox_claim_idx
  ON durable_inbox(state, visible_at, created_at, event_id);
CREATE INDEX IF NOT EXISTS durable_inbox_partition_claim_idx
  ON durable_inbox(partition_key, state, claim_until);
CREATE TABLE IF NOT EXISTS durable_inbox_order (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE
);
INSERT OR IGNORE INTO durable_inbox_order(event_id)
  SELECT event_id FROM durable_inbox ORDER BY created_at, event_id;

-- Permanent compact idempotency evidence left when retention GC removes the
-- completed payload row. Stable event IDs must never become executable again.
CREATE TABLE IF NOT EXISTS durable_inbox_retention_tombstone (
  event_id TEXT PRIMARY KEY,
  lane TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_outbox (
  message_id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  fifo_lane TEXT NOT NULL DEFAULT 'main' CHECK(fifo_lane IN ('main', 'lark-close-command')),
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  origin_epoch INTEGER NOT NULL CHECK(origin_epoch >= 1),
  state TEXT NOT NULL CHECK(state IN (
    'pending', 'reserved', 'attempting', 'ambiguous', 'delivered'
  )),
  visible_at INTEGER NOT NULL,
  claim_owner TEXT,
  claim_epoch INTEGER NOT NULL DEFAULT 0 CHECK(claim_epoch >= 0),
  claim_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  receipt_json TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS durable_outbox_claim_idx
  ON durable_outbox(state, visible_at, created_at, message_id);
CREATE TABLE IF NOT EXISTS durable_outbox_order (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE
);
INSERT OR IGNORE INTO durable_outbox_order(message_id)
  SELECT message_id FROM durable_outbox ORDER BY created_at, message_id;

CREATE TABLE IF NOT EXISTS durable_control_operations (
  operation_id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  origin_epoch INTEGER NOT NULL CHECK(origin_epoch >= 1),
  state TEXT NOT NULL CHECK(state IN ('pending', 'attempting', 'ambiguous', 'completed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  attempt_owner TEXT,
  attempt_epoch INTEGER CHECK(attempt_epoch IS NULL OR attempt_epoch >= 1),
  result_json TEXT,
  reconciliation_json TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS durable_control_session_state_idx
  ON durable_control_operations(session_key, state, created_at, operation_id);
`;

type LeaseRow = {
  session_key: string;
  owner_id: string;
  epoch: number;
  lease_until: number;
};

type SessionRow = {
  session_key: string;
  revision: number;
  value_json: string;
  updated_at: number;
};

type AuxiliaryStateRow = {
  state_key: string;
  revision: number;
  value_json: string;
  updated_at: number;
};

type InboxRow = {
  event_id: string;
  lane: string;
  partition_key: string;
  payload_json: string;
  visible_at: number;
  claim_owner: string | null;
  claim_epoch: number;
  claim_until: number | null;
  attempts: number;
  created_at: number;
};

type OutboxRow = {
  message_id: string;
  session_key: string;
  payload_json: string;
  origin_epoch: number;
  state: DurableOutboxRecord['state'];
  visible_at: number;
  claim_owner: string | null;
  claim_epoch: number;
  claim_until: number | null;
  attempts: number;
  receipt_json: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

type ControlOperationRow = {
  operation_id: string;
  session_key: string;
  payload_json: string;
  origin_epoch: number;
  state: DurableControlOperationRecord['state'];
  attempts: number;
  attempt_owner: string | null;
  attempt_epoch: number | null;
  result_json: string | null;
  reconciliation_json: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

function nonempty(value: string, field: string): string {
  if (!value.trim()) throw new Error(`${field} must be non-empty`);
  return value;
}

function outboxAppFilter(larkAppId: string | undefined): { sql: string; args: string[] } {
  if (larkAppId === undefined) return { sql: '', args: [] };
  return {
    sql: `\n            AND json_extract(o.payload_json, '$.larkAppId') = ?`,
    args: [nonempty(larkAppId, 'larkAppId')],
  };
}

function timestamp(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${field} must be a non-negative safe integer`);
  return value;
}

function duration(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('leaseDurationMs must be a positive safe integer');
  return value;
}

function leaseUntil(now: number, leaseDurationMs: number): number {
  timestamp(now, 'now');
  duration(leaseDurationMs);
  const result = now + leaseDurationMs;
  if (!Number.isSafeInteger(result)) throw new Error('lease deadline exceeds the safe integer range');
  return result;
}

function encoded(value: DurableJson): { json: string; hash: string } {
  const json = canonicalJson(value);
  return {
    json,
    hash: `sha256:${createHash('sha256').update(json, 'utf8').digest('hex')}`,
  };
}

function parseJson(value: string): DurableJson {
  return JSON.parse(value) as DurableJson;
}

function migrateLarkCloseCommandFeedbackLanes(db: DatabaseSyncLike): void {
  const operations = db.prepare(
    `SELECT operation_id, payload_json, state, result_json FROM durable_control_operations
       WHERE operation_id LIKE 'lark-command.session-control:%'`,
  ).all() as {
    operation_id: string; payload_json: string; state: string; result_json: string | null;
  }[];
  for (const operation of operations) {
    const payload = parseJson(operation.payload_json);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.action !== 'close') continue;
    if (operation.state !== 'completed' || operation.result_json === null) continue;
    const result = parseJson(operation.result_json);
    if (!result || typeof result !== 'object' || Array.isArray(result)
        || result.type !== 'botmux.lark.session-control-result'
        || result.action !== 'close' || result.status !== 'closed') continue;
    const digest = createHash('sha256').update(operation.operation_id, 'utf8').digest('hex');
    db.prepare('UPDATE durable_outbox SET fifo_lane = ? WHERE message_id = ?').run(
      DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND,
      `control_notice_${digest}`,
    );
  }
}

function sessionLease(row: LeaseRow): SessionLease {
  return {
    sessionKey: row.session_key,
    ownerId: row.owner_id,
    epoch: Number(row.epoch),
    leaseUntil: Number(row.lease_until),
  };
}

function sessionRecord(row: SessionRow): DurableSessionRecord {
  return {
    sessionKey: row.session_key,
    revision: Number(row.revision),
    value: parseJson(row.value_json),
    updatedAt: Number(row.updated_at),
  };
}

function auxiliaryStateRecord(row: AuxiliaryStateRow): DurableAuxiliaryStateRecord {
  return {
    stateKey: row.state_key,
    revision: Number(row.revision),
    value: parseJson(row.value_json),
    updatedAt: Number(row.updated_at),
  };
}

function inboxClaim(row: InboxRow): InboxClaim {
  if (!row.claim_owner || row.claim_until === null) throw new Error(`claimed inbox row ${row.event_id} has no owner/deadline`);
  return {
    event: {
      eventId: row.event_id,
      lane: row.lane,
      partitionKey: row.partition_key,
      payload: parseJson(row.payload_json),
      visibleAt: Number(row.visible_at),
      createdAt: Number(row.created_at),
    },
    workerId: row.claim_owner,
    claimEpoch: Number(row.claim_epoch),
    claimUntil: Number(row.claim_until),
    attempts: Number(row.attempts),
  };
}

function outboxRecord(row: OutboxRow): DurableOutboxRecord {
  return {
    messageId: row.message_id,
    sessionKey: row.session_key,
    payload: parseJson(row.payload_json),
    visibleAt: Number(row.visible_at),
    createdAt: Number(row.created_at),
    state: row.state,
    originEpoch: Number(row.origin_epoch),
    attempts: Number(row.attempts),
    ...(row.receipt_json !== null ? { receipt: parseJson(row.receipt_json) } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    updatedAt: Number(row.updated_at),
  };
}

function controlOperationRecord(row: ControlOperationRow): DurableControlOperationRecord {
  return {
    operationId: row.operation_id,
    sessionKey: row.session_key,
    payload: parseJson(row.payload_json),
    createdAt: Number(row.created_at),
    state: row.state,
    originEpoch: Number(row.origin_epoch),
    attempts: Number(row.attempts),
    ...(row.attempt_owner ? { attemptOwnerId: String(row.attempt_owner) } : {}),
    ...(Number.isSafeInteger(Number(row.attempt_epoch)) && Number(row.attempt_epoch) >= 1
      ? { attemptEpoch: Number(row.attempt_epoch) }
      : {}),
    ...(row.result_json !== null ? { result: parseJson(row.result_json) } : {}),
    ...(row.reconciliation_json !== null
      ? { reconciliation: parseJson(row.reconciliation_json) }
      : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * 本地参考实现。它使用异步合同包裹同步 SQLite 事务，从而让调用方与远程数据库实现
 * 共用同一套接口；现有 BotMux 单机路径在显式接线前不会改变。
 */
/** Two rows of one partition must keep their order unless both carry a
 * different ordering key. A row without a key (chat-scope traffic, group-level
 * commands, rows written by an older replica) is a barrier for every row
 * around it, which is the original whole-partition FIFO. */
function inboxOrderingConflictSql(left: string, right: string): string {
  const key = (alias: string) => `NULLIF(json_extract(${alias}.payload_json, '$.orderingKey'), '')`;
  return `(${key(left)} IS NULL OR ${key(right)} IS NULL OR ${key(left)} = ${key(right)})`;
}

export class SqliteDurableCoordinationStore implements DurableCoordinationStore {
  private readonly db: DatabaseSyncLike;
  private readonly clock: () => number;
  private closed = false;

  constructor(path: string, options: SqliteDurableCoordinationOptions = {}) {
    nonempty(path, 'path');
    this.clock = options.now ?? Date.now;
    mkdirSync(dirname(path), { recursive: true });
    this.db = openDatabaseSyncOrThrow(path);
    try {
      this.db.exec('PRAGMA busy_timeout = 3000;');
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.transaction(() => {
        // Check persisted schema_version BEFORE running any DDL so opening a
        // database created by an incompatible/newer version fails closed with
        // zero DDL/DML side effects.
        const metaExists = this.db.prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' "
          + "AND name COLLATE NOCASE = 'durable_coordination_meta'",
        ).get();
        let schemaVersion: number | undefined;
        if (metaExists) {
          const existing = this.db.prepare(
            'SELECT schema_version FROM durable_coordination_meta WHERE singleton = 1',
          ).get() as { schema_version: number } | undefined;
          if (existing) {
            schemaVersion = Number(existing.schema_version);
            if (
              !Number.isSafeInteger(schemaVersion)
              || schemaVersion < 1
              || schemaVersion > SQLITE_DURABLE_COORDINATION_SCHEMA_VERSION
            ) {
              throw new Error(`unsupported durable coordination schema version ${schemaVersion}`);
            }
          }
        }

        this.db.exec(SQLITE_DURABLE_COORDINATION_SCHEMA_SQL);

        if (schemaVersion === 1) {
          const inboxColumns = this.db.prepare('PRAGMA table_info(durable_inbox)').all() as { name: string }[];
          if (!inboxColumns.some(column => column.name === 'lane')) {
            this.db.exec(
              "ALTER TABLE durable_inbox ADD COLUMN lane TEXT NOT NULL DEFAULT 'lark-message';",
            );
          }
          this.db.prepare(
            'UPDATE durable_coordination_meta SET schema_version = ? WHERE singleton = 1',
          ).run(2);
          schemaVersion = 2;
        }
        if (schemaVersion === 2) {
          // v3 只新增独立 control operation 表；上面的 idempotent schema DDL
          // 已创建它，这里只在同一连接内推进持久版本号。
          this.db.prepare(
            'UPDATE durable_coordination_meta SET schema_version = ? WHERE singleton = 1',
          ).run(3);
          schemaVersion = 3;
        }
        if (schemaVersion === 3) {
          // v4 把非 Session 的共享状态移出 durable_sessions；幂等 DDL 已建表。
          this.db.prepare(
            'UPDATE durable_coordination_meta SET schema_version = ? WHERE singleton = 1',
          ).run(4);
          schemaVersion = 4;
        }
        if (schemaVersion === 4) {
          const outboxColumns = this.db.prepare('PRAGMA table_info(durable_outbox)').all() as { name: string }[];
          if (!outboxColumns.some(column => column.name === 'fifo_lane')) {
            this.db.exec(
              "ALTER TABLE durable_outbox ADD COLUMN fifo_lane TEXT NOT NULL DEFAULT 'main' "
              + "CHECK(fifo_lane IN ('main', 'lark-close-command'));",
            );
          }
          migrateLarkCloseCommandFeedbackLanes(this.db);
          this.db.prepare(
            'UPDATE durable_coordination_meta SET schema_version = ? WHERE singleton = 1',
          ).run(5);
          schemaVersion = 5;
        }
        if (schemaVersion === 5) {
          // v6 adds the permanent compact inbox idempotency tombstone. The
          // idempotent schema DDL above already created it before this version bump.
          this.db.prepare(
            'UPDATE durable_coordination_meta SET schema_version = ? WHERE singleton = 1',
          ).run(6);
          schemaVersion = 6;
        }

        this.db.prepare(
          'INSERT INTO durable_coordination_meta(singleton, schema_version) VALUES(1, ?) '
          + 'ON CONFLICT(singleton) DO NOTHING',
        ).run(SQLITE_DURABLE_COORDINATION_SCHEMA_VERSION);
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS durable_inbox_lane_claim_idx '
          + 'ON durable_inbox(lane, state, visible_at, created_at, event_id);',
        );
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS durable_inbox_lane_partition_claim_idx '
          + 'ON durable_inbox(lane, partition_key, state, claim_until);',
        );
      });
    } catch (err) {
      this.closed = true;
      try { this.db.close(); } catch { /* preserve the original error */ }
      throw err;
    }
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const result = operation();
      this.db.exec('COMMIT');
      committed = true;
      return result;
    } finally {
      if (!committed) {
        try { this.db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
      }
    }
  }

  private readLease(sessionKey: string): SessionLease | undefined {
    const row = this.db.prepare(
      'SELECT session_key, owner_id, epoch, lease_until FROM durable_session_leases WHERE session_key = ?',
    ).get(sessionKey) as LeaseRow | undefined;
    return row ? sessionLease(row) : undefined;
  }

  private leaseIsCurrent(lease: SessionLease, now: number): boolean {
    const current = this.readLease(lease.sessionKey);
    return !!current
      && current.ownerId === lease.ownerId
      && current.epoch === lease.epoch
      && current.leaseUntil > now;
  }

  private now(): number {
    return timestamp(this.clock(), 'store clock');
  }

  async readStoreTime(): Promise<number> {
    return this.now();
  }

  async readSessionLease(sessionKey: string): Promise<SessionLease | undefined> {
    const lease = this.readLease(nonempty(sessionKey, 'sessionKey'));
    return lease && lease.leaseUntil > this.now() ? lease : undefined;
  }

  async acquireSessionLease(input: AcquireSessionLeaseInput): Promise<SessionLeaseAcquisition> {
    const sessionKey = nonempty(input.sessionKey, 'sessionKey');
    const ownerId = nonempty(input.ownerId, 'ownerId');
    const leaseDurationMs = duration(input.leaseDurationMs);
    return this.transaction(() => {
      const now = this.now();
      const until = leaseUntil(now, leaseDurationMs);
      const current = this.readLease(sessionKey);
      if (current && current.leaseUntil > now && current.ownerId !== ownerId) {
        return {
          kind: 'occupied' as const,
          ownerId: current.ownerId,
          epoch: current.epoch,
          leaseUntil: current.leaseUntil,
        };
      }
      const epoch = current && current.ownerId === ownerId && current.leaseUntil > now
        ? current.epoch
        : (current?.epoch ?? 0) + 1;
      this.db.prepare(
        'INSERT INTO durable_session_leases(session_key, owner_id, epoch, lease_until, updated_at) '
        + 'VALUES(?, ?, ?, ?, ?) ON CONFLICT(session_key) DO UPDATE SET '
        + 'owner_id = excluded.owner_id, epoch = excluded.epoch, '
        + 'lease_until = excluded.lease_until, updated_at = excluded.updated_at',
      ).run(sessionKey, ownerId, epoch, until, now);
      return { kind: 'acquired' as const, lease: { sessionKey, ownerId, epoch, leaseUntil: until } };
    });
  }

  async renewSessionLease(input: RenewSessionLeaseInput): Promise<LeaseMutationResult> {
    const leaseDurationMs = duration(input.leaseDurationMs);
    return this.transaction(() => {
      const now = this.now();
      const until = leaseUntil(now, leaseDurationMs);
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale' as const };
      const result = this.db.prepare(
        'UPDATE durable_session_leases SET lease_until = ?, updated_at = ? '
        + 'WHERE session_key = ? AND owner_id = ? AND epoch = ?',
      ).run(until, now, input.lease.sessionKey, input.lease.ownerId, input.lease.epoch);
      if (Number(result.changes) !== 1) return { kind: 'stale' as const };
      return { kind: 'applied' as const, lease: { ...input.lease, leaseUntil: until } };
    });
  }

  async releaseSessionLease(lease: SessionLease): Promise<LeaseMutationResult> {
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(lease, now)) {
        return { kind: 'stale' as const };
      }
      const result = this.db.prepare(
        'UPDATE durable_session_leases SET lease_until = ?, updated_at = ? '
        + 'WHERE session_key = ? AND owner_id = ? AND epoch = ? AND lease_until > ?',
      ).run(now, now, lease.sessionKey, lease.ownerId, lease.epoch, now);
      if (Number(result.changes) !== 1) return { kind: 'stale' as const };
      return { kind: 'applied' as const, lease: { ...lease, leaseUntil: now } };
    });
  }

  async readSession(sessionKey: string): Promise<DurableSessionRecord | undefined> {
    const row = this.db.prepare(
      'SELECT session_key, revision, value_json, updated_at FROM durable_sessions WHERE session_key = ?',
    ).get(nonempty(sessionKey, 'sessionKey')) as SessionRow | undefined;
    return row ? sessionRecord(row) : undefined;
  }

  async listSessions(input: {
    afterSessionKey?: string;
    limit: number;
  } & DurableSessionListHints): Promise<{ records: DurableSessionRecord[]; nextSessionKey?: string }> {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1_000) {
      throw new Error('limit must be an integer between 1 and 1000');
    }
    const afterSessionKey = input.afterSessionKey === undefined
      ? undefined
      : nonempty(input.afterSessionKey, 'afterSessionKey');
    const rows = (afterSessionKey
      ? this.db.prepare(
          'SELECT session_key, revision, value_json, updated_at FROM durable_sessions '
          + 'WHERE session_key > ? ORDER BY session_key LIMIT ?',
        ).all(afterSessionKey, input.limit + 1)
      : this.db.prepare(
          'SELECT session_key, revision, value_json, updated_at FROM durable_sessions '
          + 'ORDER BY session_key LIMIT ?',
        ).all(input.limit + 1)) as SessionRow[];
    const hasMore = rows.length > input.limit;
    const page = rows.slice(0, input.limit).map(sessionRecord);
    return {
      records: page,
      ...(hasMore && page.length > 0 ? { nextSessionKey: page.at(-1)!.sessionKey } : {}),
    };
  }

  async writeSession(input: WriteSessionInput): Promise<WriteSessionResult> {
    if (input.expectedRevision !== null
        && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)) {
      throw new Error('expectedRevision must be null or a positive safe integer');
    }
    const valueJson = canonicalJson(input.value);
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      const row = this.db.prepare(
        'SELECT session_key, revision, value_json, updated_at FROM durable_sessions WHERE session_key = ?',
      ).get(input.lease.sessionKey) as SessionRow | undefined;
      if (input.expectedRevision === null ? !!row : !row || Number(row.revision) !== input.expectedRevision) {
        return { kind: 'conflict' as const, ...(row ? { current: sessionRecord(row) } : {}) };
      }
      const revision = row
        ? Number(row.revision) + 1
        : (() => {
          const floorRow = this.db.prepare(
            'SELECT min_create_revision FROM durable_session_revision_floor WHERE singleton = 1',
          ).get() as { min_create_revision: number } | undefined;
          return (floorRow ? Number(floorRow.min_create_revision) : 0) + 1;
        })();
      this.db.prepare(
        'INSERT INTO durable_sessions(session_key, revision, value_json, updated_at) VALUES(?, ?, ?, ?) '
        + 'ON CONFLICT(session_key) DO UPDATE SET revision = excluded.revision, '
        + 'value_json = excluded.value_json, updated_at = excluded.updated_at',
      ).run(input.lease.sessionKey, revision, valueJson, now);
      return {
        kind: 'written' as const,
        record: { sessionKey: input.lease.sessionKey, revision, value: input.value, updatedAt: now },
      };
    });
  }

  async deleteSession(input: DeleteSessionInput): Promise<DeleteSessionResult> {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive safe integer');
    }
    return this.transaction(() => {
      // Sample the clock AFTER BEGIN IMMEDIATE acquired the write lock: a busy
      // wait can consume wall-clock time and a lease may expire during it, so a
      // timestamp captured before the transaction would be stale.
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      const row = this.db.prepare(
        'SELECT session_key, revision, value_json, updated_at FROM durable_sessions WHERE session_key = ?',
      ).get(input.lease.sessionKey) as SessionRow | undefined;
      if (!row) return { kind: 'not_found' as const };
      if (Number(row.revision) !== input.expectedRevision) {
        return { kind: 'conflict' as const, current: sessionRecord(row) };
      }
      this.db.prepare(
        'INSERT INTO durable_session_revision_floor(singleton, min_create_revision) VALUES(1, ?) '
        + 'ON CONFLICT(singleton) DO UPDATE SET min_create_revision = MAX(min_create_revision, excluded.min_create_revision)',
      ).run(Number(row.revision));
      this.db.prepare('DELETE FROM durable_sessions WHERE session_key = ?').run(input.lease.sessionKey);
      return { kind: 'deleted' as const };
    });
  }

  async readAuxiliaryState(stateKey: string): Promise<DurableAuxiliaryStateRecord | undefined> {
    const row = this.db.prepare(
      'SELECT state_key, revision, value_json, updated_at FROM durable_auxiliary_state WHERE state_key = ?',
    ).get(nonempty(stateKey, 'stateKey')) as AuxiliaryStateRow | undefined;
    return row ? auxiliaryStateRecord(row) : undefined;
  }

  async listAuxiliaryStates(input: {
    prefix: string;
    afterStateKey?: string;
    limit: number;
  }): Promise<{ records: DurableAuxiliaryStateRecord[]; nextStateKey?: string }> {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1_000) {
      throw new Error('limit must be an integer between 1 and 1000');
    }
    const prefix = nonempty(input.prefix, 'prefix');
    const afterStateKey = input.afterStateKey === undefined
      ? undefined
      : nonempty(input.afterStateKey, 'afterStateKey');
    const rows = (afterStateKey
      ? this.db.prepare(
          'SELECT state_key, revision, value_json, updated_at FROM durable_auxiliary_state '
          + 'WHERE substr(state_key, 1, length(?)) = ? AND state_key > ? ORDER BY state_key LIMIT ?',
        ).all(prefix, prefix, afterStateKey, input.limit + 1)
      : this.db.prepare(
          'SELECT state_key, revision, value_json, updated_at FROM durable_auxiliary_state '
          + 'WHERE substr(state_key, 1, length(?)) = ? ORDER BY state_key LIMIT ?',
        ).all(prefix, prefix, input.limit + 1)) as AuxiliaryStateRow[];
    const hasMore = rows.length > input.limit;
    const page = rows.slice(0, input.limit).map(auxiliaryStateRecord);
    return {
      records: page,
      ...(hasMore && page.length > 0 ? { nextStateKey: page.at(-1)!.stateKey } : {}),
    };
  }

  async writeAuxiliaryState(input: WriteAuxiliaryStateInput): Promise<WriteAuxiliaryStateResult> {
    if (input.expectedRevision !== null
        && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)) {
      throw new Error('expectedRevision must be null or a positive safe integer');
    }
    if (input.guardKey !== undefined || input.guardRunToken !== undefined) {
      nonempty(input.guardKey ?? '', 'guardKey');
      nonempty(input.guardRunToken ?? '', 'guardRunToken');
    }
    const valueJson = canonicalJson(input.value);
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      if (input.guardKey !== undefined) {
        const guardRow = this.db.prepare(
          'SELECT value_json FROM durable_auxiliary_state WHERE state_key = ?',
        ).get(input.guardKey) as { value_json: string } | undefined;
        let guardVal: Record<string, unknown> | undefined;
        if (guardRow) {
          try {
            const parsed = JSON.parse(guardRow.value_json);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              guardVal = parsed as Record<string, unknown>;
            }
          } catch { /* treat corrupt guard state as fenced */ }
        }
        if (!guardVal || guardVal.status !== 'PROCESSING' || guardVal.runToken !== input.guardRunToken) {
          return { kind: 'fenced' as const };
        }
      }
      const row = this.db.prepare(
        'SELECT state_key, revision, value_json, updated_at FROM durable_auxiliary_state WHERE state_key = ?',
      ).get(input.lease.sessionKey) as AuxiliaryStateRow | undefined;
      if (input.expectedRevision === null ? !!row : !row || Number(row.revision) !== input.expectedRevision) {
        return { kind: 'conflict' as const, ...(row ? { current: auxiliaryStateRecord(row) } : {}) };
      }
      const revision = row
        ? Number(row.revision) + 1
        : (() => {
          const floorRow = this.db.prepare(
            'SELECT min_create_revision FROM durable_auxiliary_revision_floor WHERE singleton = 1',
          ).get() as { min_create_revision: number } | undefined;
          return (floorRow ? Number(floorRow.min_create_revision) : 0) + 1;
        })();
      this.db.prepare(
        'INSERT INTO durable_auxiliary_state(state_key, revision, value_json, updated_at) VALUES(?, ?, ?, ?) '
        + 'ON CONFLICT(state_key) DO UPDATE SET revision = excluded.revision, '
        + 'value_json = excluded.value_json, updated_at = excluded.updated_at',
      ).run(input.lease.sessionKey, revision, valueJson, now);
      return {
        kind: 'written' as const,
        record: { stateKey: input.lease.sessionKey, revision, value: input.value, updatedAt: now },
      };
    });
  }

  async writeAuxiliaryStateConditionalOnLease(input: {
    lease: SessionLease;
    stateKey: string;
    expectedRevision: number | null;
    value: DurableJson;
  }): Promise<WriteAuxiliaryStateResult> {
    if (input.expectedRevision !== null
        && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)) {
      throw new Error('expectedRevision must be null or a positive safe integer');
    }
    const valueJson = canonicalJson(input.value);
    const stateKey = nonempty(input.stateKey, 'stateKey');
    return this.transaction(() => {
      // Atomically validate the real Session lease in the same transaction that
      // upserts the fence row, closing the read-check-write TOCTOU.
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      const row = this.db.prepare(
        'SELECT state_key, revision, value_json, updated_at FROM durable_auxiliary_state WHERE state_key = ?',
      ).get(stateKey) as AuxiliaryStateRow | undefined;
      if (input.expectedRevision === null ? !!row : !row || Number(row.revision) !== input.expectedRevision) {
        return { kind: 'conflict' as const, ...(row ? { current: auxiliaryStateRecord(row) } : {}) };
      }
      const revision = row
        ? Number(row.revision) + 1
        : (() => {
          const floorRow = this.db.prepare(
            'SELECT min_create_revision FROM durable_auxiliary_revision_floor WHERE singleton = 1',
          ).get() as { min_create_revision: number } | undefined;
          return (floorRow ? Number(floorRow.min_create_revision) : 0) + 1;
        })();
      this.db.prepare(
        'INSERT INTO durable_auxiliary_state(state_key, revision, value_json, updated_at) VALUES(?, ?, ?, ?) '
        + 'ON CONFLICT(state_key) DO UPDATE SET revision = excluded.revision, '
        + 'value_json = excluded.value_json, updated_at = excluded.updated_at',
      ).run(stateKey, revision, valueJson, now);
      return {
        kind: 'written' as const,
        record: { stateKey, revision, value: input.value, updatedAt: now },
      };
    });
  }

  async deleteAuxiliaryState(input: DeleteAuxiliaryStateInput): Promise<DeleteAuxiliaryStateResult> {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive safe integer');
    }
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      const row = this.db.prepare(
        'SELECT state_key, revision, value_json, updated_at FROM durable_auxiliary_state WHERE state_key = ?',
      ).get(input.lease.sessionKey) as AuxiliaryStateRow | undefined;
      if (!row) return { kind: 'not_found' as const };
      if (Number(row.revision) !== input.expectedRevision) {
        return { kind: 'conflict' as const, current: auxiliaryStateRecord(row) };
      }
      this.db.prepare(
        'INSERT INTO durable_auxiliary_revision_floor(singleton, min_create_revision) VALUES(1, ?) '
        + 'ON CONFLICT(singleton) DO UPDATE SET min_create_revision = MAX(min_create_revision, excluded.min_create_revision)',
      ).run(Number(row.revision));
      this.db.prepare('DELETE FROM durable_auxiliary_state WHERE state_key = ?').run(input.lease.sessionKey);
      return { kind: 'deleted' as const };
    });
  }

  async enqueueInbox(event: DurableInboxEvent): Promise<DurableInsertResult> {
    return this.transaction(() => this.enqueueInboxUnlocked(event));
  }

  async enqueueInboxWithLease(input: {
    lease: SessionLease;
    event: DurableInboxEvent;
  }): Promise<DurableInsertResult | { kind: 'stale_lease' }> {
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      return this.enqueueInboxUnlocked(input.event);
    });
  }

  private enqueueInboxUnlocked(event: DurableInboxEvent): DurableInsertResult {
    nonempty(event.eventId, 'eventId');
    const lane = nonempty(event.lane ?? DURABLE_INBOX_LANE_LARK_MESSAGE, 'lane');
    nonempty(event.partitionKey, 'partitionKey');
    timestamp(event.visibleAt, 'visibleAt');
    timestamp(event.createdAt, 'createdAt');
    const payload = encoded(event.payload);
    const compacted = this.db.prepare(
      `SELECT lane, partition_key FROM durable_inbox_retention_tombstone
         WHERE event_id = ?`,
    ).get(event.eventId) as { lane: string; partition_key: string } | undefined;
    if (compacted) {
      // The payload was compacted, so byte/semantic payload comparison is no
      // longer possible. Fail closed for the same stable identity: a late
      // realtime/history replay is duplicate even if its optional payload shape
      // differs. A reused event ID across lane/partition remains a conflict.
      return compacted.lane === lane && compacted.partition_key === event.partitionKey
        ? { kind: 'duplicate' as const }
        : { kind: 'conflict' as const };
    }
    const inserted = this.db.prepare(
      'INSERT INTO durable_inbox(event_id, lane, partition_key, payload_json, payload_hash, state, '
      + 'visible_at, created_at, updated_at) VALUES(?, ?, ?, ?, ?, \'queued\', ?, ?, ?) '
      + 'ON CONFLICT(event_id) DO NOTHING',
    ).run(
      event.eventId,
      lane,
      event.partitionKey,
      payload.json,
      payload.hash,
      event.visibleAt,
      event.createdAt,
      event.createdAt,
    );
    if (Number(inserted.changes) === 1) {
      this.db.prepare(
        'INSERT INTO durable_inbox_order(event_id) VALUES(?)',
      ).run(event.eventId);
      return { kind: 'inserted' as const };
    }
    const current = this.db.prepare(
      'SELECT lane, partition_key, payload_json, payload_hash FROM durable_inbox WHERE event_id = ?',
    ).get(event.eventId) as {
      lane: string;
      partition_key: string;
      payload_json: string;
      payload_hash: string;
    };
    return current.lane === lane
      && current.partition_key === event.partitionKey
      && (current.payload_hash === payload.hash || durableInboxPayloadsAreEquivalent({
        eventId: event.eventId,
        lane: current.lane,
        partitionKey: current.partition_key,
        payload: parseJson(current.payload_json),
      }, event))
      ? { kind: 'duplicate' as const }
      : { kind: 'conflict' as const };
  }

  async claimNextInbox(input: ClaimInboxInput): Promise<InboxClaim | undefined> {
    const workerId = nonempty(input.workerId, 'workerId');
    const lane = nonempty(input.lane ?? DURABLE_INBOX_LANE_LARK_MESSAGE, 'lane');
    if (input.partitionKeys !== undefined && !Array.isArray(input.partitionKeys)) {
      throw new Error('partitionKeys must be an array');
    }
    if (input.partitionKeys !== undefined && input.partitionKeyPrefix !== undefined) {
      throw new Error('partitionKeys and partitionKeyPrefix are mutually exclusive');
    }
    const partitionKeys = input.partitionKeys === undefined
      ? undefined
      : [...new Set(input.partitionKeys.map(key => {
        if (typeof key !== 'string') throw new Error('partitionKey must be text');
        return nonempty(key, 'partitionKey');
      }))];
    const partitionKeyPrefix = input.partitionKeyPrefix === undefined
      ? undefined
      : nonempty(input.partitionKeyPrefix, 'partitionKeyPrefix');
    if (partitionKeys && partitionKeys.length > 256) {
      throw new Error('partitionKeys must contain at most 256 unique values');
    }
    if (partitionKeys?.length === 0) return undefined;
    const leaseDurationMs = duration(input.leaseDurationMs);
    return this.transaction(() => {
      const now = this.now();
      const until = leaseUntil(now, leaseDurationMs);
      const partitionFilter = partitionKeys
        ? `AND i.partition_key IN (${partitionKeys.map(() => '?').join(', ')})`
        : partitionKeyPrefix
          ? 'AND substr(i.partition_key, 1, length(?)) = ?'
          : '';
      const partitionArgs = partitionKeys ?? (partitionKeyPrefix
        ? [partitionKeyPrefix, partitionKeyPrefix]
        : []);
      const candidate = this.db.prepare(
        `SELECT i.event_id
           FROM durable_inbox i
           JOIN durable_inbox_order io ON io.event_id = i.event_id
          WHERE i.lane = ?
            ${partitionFilter}
            AND i.visible_at <= ?
            AND (i.state = 'queued' OR (i.state = 'claimed' AND i.claim_until <= ?))
            AND NOT EXISTS (
              SELECT 1 FROM durable_inbox active
               WHERE active.lane = i.lane
                 AND active.partition_key = i.partition_key
                 AND active.state = 'claimed'
                 AND active.claim_until > ?
                 AND ${inboxOrderingConflictSql('active', 'i')}
            )
            AND NOT EXISTS (
              SELECT 1 FROM durable_inbox earlier
              JOIN durable_inbox_order earlier_order ON earlier_order.event_id = earlier.event_id
               WHERE earlier.lane = i.lane
                 AND earlier.partition_key = i.partition_key
                 AND earlier.state != 'completed'
                 AND earlier_order.sequence < io.sequence
                 AND ${inboxOrderingConflictSql('earlier', 'i')}
            )
          ORDER BY i.visible_at, io.sequence
          LIMIT 1`,
      ).get(lane, ...partitionArgs, now, now, now) as { event_id: string } | undefined;
      if (!candidate) return undefined;
      this.db.prepare(
        `UPDATE durable_inbox
            SET state = 'claimed', claim_owner = ?, claim_epoch = claim_epoch + 1,
                claim_until = ?, attempts = attempts + 1, updated_at = ?
          WHERE event_id = ?`,
      ).run(workerId, until, now, candidate.event_id);
      const row = this.db.prepare(
        `SELECT event_id, lane, partition_key, payload_json, visible_at, claim_owner,
                claim_epoch, claim_until, attempts, created_at
           FROM durable_inbox WHERE event_id = ?`,
      ).get(candidate.event_id) as InboxRow;
      return inboxClaim(row);
    });
  }

  async renewInboxClaim(input: RenewInboxClaimInput): Promise<InboxClaimMutationResult> {
    const leaseDurationMs = duration(input.leaseDurationMs);
    return this.transaction(() => {
      const now = this.now();
      const until = leaseUntil(now, leaseDurationMs);
      const result = this.db.prepare(
        `UPDATE durable_inbox SET claim_until = ?, updated_at = ?
          WHERE event_id = ? AND state = 'claimed' AND claim_owner = ?
            AND claim_epoch = ? AND claim_until > ?`,
      ).run(
        until,
        now,
        input.claim.event.eventId,
        input.claim.workerId,
        input.claim.claimEpoch,
        now,
      );
      if (Number(result.changes) !== 1) return { kind: 'stale' as const };
      return { kind: 'applied' as const, claim: { ...input.claim, claimUntil: until } };
    });
  }

  async completeInboxClaim(claim: InboxClaim): Promise<InboxClaimMutationResult> {
    return this.transaction(() => {
      const now = this.now();
      const result = this.db.prepare(
        `UPDATE durable_inbox
            SET state = 'completed', claim_owner = NULL, claim_until = NULL,
                completed_at = ?, updated_at = ?
          WHERE event_id = ? AND state = 'claimed' AND claim_owner = ?
            AND claim_epoch = ? AND claim_until > ?`,
      ).run(now, now, claim.event.eventId, claim.workerId, claim.claimEpoch, now);
      return Number(result.changes) === 1 ? { kind: 'applied' as const } : { kind: 'stale' as const };
    });
  }

  async retryInboxClaim(input: RetryInboxClaimInput): Promise<InboxClaimMutationResult> {
    timestamp(input.visibleAt, 'visibleAt');
    return this.transaction(() => {
      const now = this.now();
      const result = this.db.prepare(
        `UPDATE durable_inbox
            SET state = 'queued', visible_at = ?, claim_owner = NULL, claim_until = NULL,
                updated_at = ?
          WHERE event_id = ? AND state = 'claimed' AND claim_owner = ?
            AND claim_epoch = ? AND claim_until > ?`,
      ).run(
        input.visibleAt,
        now,
        input.claim.event.eventId,
        input.claim.workerId,
        input.claim.claimEpoch,
        now,
      );
      return Number(result.changes) === 1 ? { kind: 'applied' as const } : { kind: 'stale' as const };
    });
  }

  async readInboxOrderingKey(eventId: string): Promise<{ orderingKey: string | null } | undefined> {
    nonempty(eventId, 'eventId');
    const row = this.db.prepare(
      `SELECT NULLIF(json_extract(payload_json, '$.orderingKey'), '') AS ordering_key
         FROM durable_inbox WHERE event_id = ?`,
    ).get(eventId) as { ordering_key: string | null } | undefined;
    return row ? { orderingKey: typeof row.ordering_key === 'string' ? row.ordering_key : null } : undefined;
  }

  async readInboxStatus(eventId: string): Promise<DurableInboxStatus | undefined> {
    nonempty(eventId, 'eventId');
    const row = this.db.prepare(
      `SELECT event_id, state, updated_at, completed_at
         FROM durable_inbox WHERE event_id = ?`,
    ).get(eventId) as {
      event_id: string;
      state: DurableInboxState;
      updated_at: number;
      completed_at: number | null;
    } | undefined;
    if (!row) {
      const compacted = this.db.prepare(
        `SELECT event_id, updated_at, completed_at
           FROM durable_inbox_retention_tombstone WHERE event_id = ?`,
      ).get(eventId) as { event_id: string; updated_at: number; completed_at: number } | undefined;
      return compacted ? {
        eventId: compacted.event_id,
        state: 'completed' as const,
        updatedAt: compacted.updated_at,
        completedAt: compacted.completed_at,
      } : undefined;
    }
    return {
      eventId: row.event_id,
      state: row.state,
      updatedAt: row.updated_at,
      ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    };
  }

  async enqueueOutbox(
    input: EnqueueOutboxInput,
  ): Promise<DurableInsertResult | { kind: 'stale_lease' }> {
    if (input.message.sessionKey !== input.lease.sessionKey) {
      throw new Error('outbox message sessionKey must match the fencing lease');
    }
    nonempty(input.message.messageId, 'messageId');
    timestamp(input.message.visibleAt, 'visibleAt');
    timestamp(input.message.createdAt, 'createdAt');
    const payload = encoded(input.message.payload);
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      const inserted = this.db.prepare(
        `INSERT INTO durable_outbox(
           message_id, session_key, fifo_lane, payload_json, payload_hash, origin_epoch, state,
           visible_at, created_at, updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
         ON CONFLICT(message_id) DO NOTHING`,
      ).run(
        input.message.messageId,
        input.message.sessionKey,
        input.message.fifoLane ?? 'main',
        payload.json,
        payload.hash,
        input.lease.epoch,
        input.message.visibleAt,
        input.message.createdAt,
        now,
      );
      if (Number(inserted.changes) === 1) {
        this.db.prepare(
          'INSERT INTO durable_outbox_order(message_id) VALUES(?)',
        ).run(input.message.messageId);
        return { kind: 'inserted' as const };
      }
      const current = this.db.prepare(
        'SELECT session_key, fifo_lane, payload_hash FROM durable_outbox WHERE message_id = ?',
      ).get(input.message.messageId) as { session_key: string; fifo_lane: string; payload_hash: string };
      const sameLane = input.message.fifoLane === undefined || current.fifo_lane === input.message.fifoLane;
      return current.session_key === input.message.sessionKey && current.payload_hash === payload.hash && sameLane
        ? { kind: 'duplicate' as const }
        : { kind: 'conflict' as const };
    });
  }

  private selectOutbox(messageId: string): OutboxRow | undefined {
    return this.db.prepare(
      `SELECT message_id, session_key, payload_json, origin_epoch, state, visible_at,
              claim_owner, claim_epoch, claim_until, attempts, receipt_json, last_error,
              created_at, updated_at
         FROM durable_outbox WHERE message_id = ?`,
    ).get(messageId) as OutboxRow | undefined;
  }

  async reserveNextOutbox(input: ReserveOutboxInput): Promise<OutboxReservation | undefined> {
    const workerId = nonempty(input.workerId, 'workerId');
    const app = outboxAppFilter(input.larkAppId);
    const leaseDurationMs = duration(input.leaseDurationMs);
    return this.transaction(() => {
      const now = this.now();
      const until = leaseUntil(now, leaseDurationMs);
      // `attempting` 已越过副作用边界，租约丢失后结果不明，不能自动重放。
      this.db.prepare(
        `UPDATE durable_outbox
            SET state = 'ambiguous',
                last_error = COALESCE(last_error, 'delivery attempt lease expired before receipt'),
                updated_at = ?
          WHERE state = 'attempting' AND claim_until <= ?`,
      ).run(now, now);
      const candidate = this.db.prepare(
        `SELECT o.message_id FROM durable_outbox o
          JOIN durable_outbox_order current_order ON current_order.message_id = o.message_id
          WHERE o.visible_at <= ?
            AND (o.state = 'pending' OR (o.state = 'reserved' AND o.claim_until <= ?))${app.sql}
            AND NOT EXISTS (
              SELECT 1 FROM durable_outbox earlier
               JOIN durable_outbox_order earlier_order ON earlier_order.message_id = earlier.message_id
               WHERE earlier.session_key = o.session_key
                 AND earlier.fifo_lane = o.fifo_lane
                 AND earlier.state != 'delivered'
                 AND earlier_order.sequence < current_order.sequence
            )
          ORDER BY o.visible_at, current_order.sequence
          LIMIT 1`,
      ).get(now, now, ...app.args) as { message_id: string } | undefined;
      if (!candidate) return undefined;
      this.db.prepare(
        `UPDATE durable_outbox
            SET state = 'reserved', claim_owner = ?, claim_epoch = claim_epoch + 1,
                claim_until = ?, updated_at = ?
          WHERE message_id = ?`,
      ).run(workerId, until, now, candidate.message_id);
      const row = this.selectOutbox(candidate.message_id);
      if (!row) throw new Error(`reserved outbox row ${candidate.message_id} disappeared`);
      return {
        record: outboxRecord(row),
        workerId,
        claimEpoch: Number(row.claim_epoch),
        claimUntil: until,
      };
    });
  }

  async beginOutboxAttempt(input: BeginOutboxAttemptInput): Promise<BeginOutboxAttemptResult> {
    return this.transaction(() => {
      const now = this.now();
      const reservation = input.reservation;
      const result = this.db.prepare(
        `UPDATE durable_outbox SET state = 'attempting', attempts = attempts + 1, updated_at = ?
          WHERE message_id = ? AND state = 'reserved' AND claim_owner = ?
            AND claim_epoch = ? AND claim_until > ?`,
      ).run(
        now,
        reservation.record.messageId,
        reservation.workerId,
        reservation.claimEpoch,
        now,
      );
      if (Number(result.changes) !== 1) return { kind: 'stale' as const };
      const row = this.selectOutbox(reservation.record.messageId);
      if (!row) throw new Error(`attempting outbox row ${reservation.record.messageId} disappeared`);
      const record = outboxRecord(row);
      const attempt: OutboxAttempt = { ...reservation, record, attempt: record.attempts };
      return { kind: 'applied' as const, record, attempt };
    });
  }

  private settleOutboxAttempt(
    attempt: OutboxAttempt,
    now: number,
    state: 'pending' | 'ambiguous' | 'delivered',
    options: { visibleAt?: number; receiptJson?: string; error?: string },
  ): OutboxMutationResult {
    // An ambiguous attempt may only accept the exact delayed delivered receipt.
    // Retry and repeated ambiguity must never reopen or mutate result-unknown work.
    const eligibleState = state === 'delivered'
      ? "state IN ('attempting', 'ambiguous')"
      : "state = 'attempting'";
    const result = this.db.prepare(
      `UPDATE durable_outbox
          SET state = ?, visible_at = COALESCE(?, visible_at),
              receipt_json = COALESCE(?, receipt_json), last_error = ?,
              claim_owner = CASE WHEN ? = 1 THEN claim_owner ELSE NULL END,
              claim_until = CASE WHEN ? = 1 THEN claim_until ELSE NULL END,
              updated_at = ?
        WHERE message_id = ? AND ${eligibleState}
          AND claim_owner = ? AND claim_epoch = ? AND attempts = ?`,
    ).run(
      state,
      options.visibleAt ?? null,
      options.receiptJson ?? null,
      options.error ?? null,
      state === 'ambiguous' ? 1 : 0,
      state === 'ambiguous' ? 1 : 0,
      now,
      attempt.record.messageId,
      attempt.workerId,
      attempt.claimEpoch,
      attempt.attempt,
    );
    if (Number(result.changes) !== 1) return { kind: 'stale' };
    const row = this.selectOutbox(attempt.record.messageId);
    if (!row) throw new Error(`settled outbox row ${attempt.record.messageId} disappeared`);
    return { kind: 'applied', record: outboxRecord(row) };
  }

  async completeOutboxAttempt(input: CompleteOutboxAttemptInput): Promise<OutboxMutationResult> {
    const receiptJson = canonicalJson(input.receipt);
    return this.transaction(() => this.settleOutboxAttempt(
      input.attempt,
      this.now(),
      'delivered',
      { receiptJson },
    ));
  }

  async retryOutboxAttempt(input: RetryOutboxAttemptInput): Promise<OutboxMutationResult> {
    timestamp(input.visibleAt, 'visibleAt');
    nonempty(input.error, 'error');
    return this.transaction(() => this.settleOutboxAttempt(
      input.attempt,
      this.now(),
      'pending',
      { visibleAt: input.visibleAt, error: input.error },
    ));
  }

  async markOutboxAmbiguous(input: MarkOutboxAmbiguousInput): Promise<OutboxMutationResult> {
    nonempty(input.error, 'error');
    return this.transaction(() => this.settleOutboxAttempt(
      input.attempt,
      this.now(),
      'ambiguous',
      { error: input.error },
    ));
  }

  async reserveAmbiguousOutbox(input: ReserveAmbiguousOutboxInput): Promise<OutboxReservation | undefined> {
    const workerId = nonempty(input.workerId, 'workerId');
    if (!Number.isSafeInteger(input.minAmbiguousAgeMs) || input.minAmbiguousAgeMs < 0) {
      throw new Error('minAmbiguousAgeMs must be a non-negative integer');
    }
    const app = outboxAppFilter(input.larkAppId);
    const leaseDurationMs = duration(input.leaseDurationMs);
    return this.transaction(() => {
      const now = this.now();
      const until = leaseUntil(now, leaseDurationMs);
      // Only the head of a Session's FIFO: an earlier unsettled row still owns
      // the ordering fence and must be resolved first. The claim is taken in
      // place: the row stays ambiguous, so a reconciler that dies before its
      // decision leaves it reclaimable here instead of blindly resent as pending.
      const candidate = this.db.prepare(
        `SELECT o.message_id FROM durable_outbox o
          JOIN durable_outbox_order current_order ON current_order.message_id = o.message_id
          WHERE o.state = 'ambiguous' AND o.updated_at <= ?
            AND (o.claim_until IS NULL OR o.claim_until <= ?)${app.sql}
            AND NOT EXISTS (
              SELECT 1 FROM durable_outbox earlier
               JOIN durable_outbox_order earlier_order ON earlier_order.message_id = earlier.message_id
               WHERE earlier.session_key = o.session_key
                 AND earlier.fifo_lane = o.fifo_lane
                 AND earlier.state != 'delivered'
                 AND earlier_order.sequence < current_order.sequence
            )
          ORDER BY current_order.sequence
          LIMIT 1`,
      ).get(now - input.minAmbiguousAgeMs, now, ...app.args) as { message_id: string } | undefined;
      if (!candidate) return undefined;
      this.db.prepare(
        `UPDATE durable_outbox
            SET claim_owner = ?, claim_epoch = claim_epoch + 1, claim_until = ?
          WHERE message_id = ? AND state = 'ambiguous'`,
      ).run(workerId, until, candidate.message_id);
      const row = this.selectOutbox(candidate.message_id);
      if (!row) throw new Error(`reserved outbox row ${candidate.message_id} disappeared`);
      return {
        record: outboxRecord(row),
        workerId,
        claimEpoch: Number(row.claim_epoch),
        claimUntil: until,
      };
    });
  }

  async requeueAmbiguousOutbox(input: RequeueAmbiguousOutboxInput): Promise<OutboxMutationResult> {
    const error = nonempty(input.error, 'error');
    return this.settleAmbiguousClaim(input.reservation, {
      state: 'pending',
      useNowAsVisibleAt: true,
      receiptJson: null,
      error,
    });
  }

  async abandonAmbiguousOutbox(input: AbandonAmbiguousOutboxInput): Promise<OutboxMutationResult> {
    const error = nonempty(input.error, 'error');
    const receiptJson = encoded(input.receipt).json;
    return this.settleAmbiguousClaim(input.reservation, {
      state: 'delivered',
      useNowAsVisibleAt: false,
      receiptJson,
      error,
    });
  }

  private settleAmbiguousClaim(
    reservation: OutboxReservation,
    next: { state: 'pending' | 'delivered'; useNowAsVisibleAt: boolean; receiptJson: string | null; error: string },
  ): OutboxMutationResult {
    return this.transaction(() => {
      const now = this.now();
      const result = this.db.prepare(
        `UPDATE durable_outbox
            SET state = ?, visible_at = COALESCE(?, visible_at),
                receipt_json = COALESCE(?, receipt_json), last_error = ?,
                claim_owner = NULL, claim_until = NULL, updated_at = ?
          WHERE message_id = ? AND state = 'ambiguous' AND claim_owner = ?
            AND claim_epoch = ? AND claim_until > ?`,
      ).run(
        next.state,
        next.useNowAsVisibleAt ? now : null,
        next.receiptJson,
        next.error,
        now,
        reservation.record.messageId,
        reservation.workerId,
        reservation.claimEpoch,
        now,
      );
      if (Number(result.changes) !== 1) return { kind: 'stale' as const };
      const row = this.selectOutbox(reservation.record.messageId);
      if (!row) throw new Error(`settled ambiguous outbox row ${reservation.record.messageId} disappeared`);
      return { kind: 'applied' as const, record: outboxRecord(row) };
    });
  }

  async readOutbox(messageId: string): Promise<DurableOutboxRecord | undefined> {
    const row = this.selectOutbox(nonempty(messageId, 'messageId'));
    return row ? outboxRecord(row) : undefined;
  }

  private selectControlOperation(operationId: string): ControlOperationRow | undefined {
    return this.db.prepare(
      `SELECT operation_id, session_key, payload_json, origin_epoch, state, attempts,
              attempt_owner, attempt_epoch, result_json, reconciliation_json,
              last_error, created_at, updated_at
         FROM durable_control_operations WHERE operation_id = ?`,
    ).get(operationId) as ControlOperationRow | undefined;
  }

  async enqueueControlOperation(
    input: EnqueueControlOperationInput,
  ): Promise<DurableInsertResult | { kind: 'stale_lease' }> {
    if (input.operation.sessionKey !== input.lease.sessionKey) {
      throw new Error('control operation sessionKey must match the fencing lease');
    }
    const operationId = nonempty(input.operation.operationId, 'operationId');
    timestamp(input.operation.createdAt, 'createdAt');
    const payload = encoded(input.operation.payload);
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      const inserted = this.db.prepare(
        `INSERT INTO durable_control_operations(
           operation_id, session_key, payload_json, payload_hash, origin_epoch,
           state, created_at, updated_at
         ) VALUES(?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(operation_id) DO NOTHING`,
      ).run(
        operationId,
        input.operation.sessionKey,
        payload.json,
        payload.hash,
        input.lease.epoch,
        input.operation.createdAt,
        now,
      );
      if (Number(inserted.changes) === 1) return { kind: 'inserted' as const };
      const current = this.db.prepare(
        `SELECT session_key, payload_hash
           FROM durable_control_operations WHERE operation_id = ?`,
      ).get(operationId) as { session_key: string; payload_hash: string };
      return current.session_key === input.operation.sessionKey && current.payload_hash === payload.hash
        ? { kind: 'duplicate' as const }
        : { kind: 'conflict' as const };
    });
  }

  async beginControlOperationAttempt(
    input: BeginControlOperationAttemptInput,
  ): Promise<BeginControlOperationAttemptResult> {
    const operationId = nonempty(input.operationId, 'operationId');
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      let row = this.selectControlOperation(operationId);
      if (!row) return { kind: 'not_found' as const };
      if (row.session_key !== input.lease.sessionKey) {
        throw new Error('control operation sessionKey must match the fencing lease');
      }

      // A different current Session lease proves the previous attempting owner
      // lost fencing. The provider may already have applied its request, so the
      // new owner freezes the operation as result-unknown instead of replaying.
      if (
        row.state === 'attempting'
        && (row.attempt_owner !== input.lease.ownerId || row.attempt_epoch !== input.lease.epoch)
      ) {
        this.db.prepare(
          `UPDATE durable_control_operations
              SET state = 'ambiguous',
                  last_error = COALESCE(last_error, 'control attempt lost its session lease before result'),
                  updated_at = ?
            WHERE operation_id = ? AND state = 'attempting'`,
        ).run(now, operationId);
        row = this.selectControlOperation(operationId);
        if (!row) throw new Error(`control operation ${operationId} disappeared`);
      }

      if (row.state !== 'pending') {
        return { kind: 'not_pending' as const, record: controlOperationRecord(row) };
      }
      const begun = this.db.prepare(
        `UPDATE durable_control_operations
            SET state = 'attempting', attempts = attempts + 1,
                attempt_owner = ?, attempt_epoch = ?, last_error = NULL, updated_at = ?
          WHERE operation_id = ? AND state = 'pending'`,
      ).run(input.lease.ownerId, input.lease.epoch, now, operationId);
      if (Number(begun.changes) !== 1) {
        row = this.selectControlOperation(operationId);
        if (!row) return { kind: 'not_found' as const };
        return { kind: 'not_pending' as const, record: controlOperationRecord(row) };
      }
      row = this.selectControlOperation(operationId);
      if (!row) throw new Error(`attempting control operation ${operationId} disappeared`);
      const record = controlOperationRecord(row);
      const attempt: ControlOperationAttempt = {
        operationId,
        sessionKey: row.session_key,
        ownerId: input.lease.ownerId,
        leaseEpoch: input.lease.epoch,
        attempt: record.attempts,
      };
      return { kind: 'applied' as const, record, attempt };
    });
  }

  private settleControlOperationAttempt(
    attempt: ControlOperationAttempt,
    now: number,
    state: 'pending' | 'ambiguous' | 'completed',
    options: { resultJson?: string; error?: string },
  ): ControlOperationMutationResult {
    nonempty(attempt.operationId, 'operationId');
    nonempty(attempt.sessionKey, 'sessionKey');
    nonempty(attempt.ownerId, 'ownerId');
    if (!Number.isSafeInteger(attempt.leaseEpoch) || attempt.leaseEpoch < 1) {
      throw new Error('leaseEpoch must be a positive safe integer');
    }
    if (!Number.isSafeInteger(attempt.attempt) || attempt.attempt < 1) {
      throw new Error('attempt must be a positive safe integer');
    }
    // Exact late success may settle ambiguous. Safe retry and explicit
    // ambiguity are only legal while the same attempt is still attempting.
    const eligibleState = state === 'completed'
      ? "state IN ('attempting', 'ambiguous')"
      : "state = 'attempting'";
    const result = this.db.prepare(
      `UPDATE durable_control_operations
          SET state = ?, result_json = COALESCE(?, result_json),
              last_error = ?, updated_at = ?
        WHERE operation_id = ? AND session_key = ? AND ${eligibleState}
          AND attempt_owner = ? AND attempt_epoch = ? AND attempts = ?`,
    ).run(
      state,
      options.resultJson ?? null,
      options.error ?? null,
      now,
      attempt.operationId,
      attempt.sessionKey,
      attempt.ownerId,
      attempt.leaseEpoch,
      attempt.attempt,
    );
    if (Number(result.changes) !== 1) return { kind: 'stale' };
    const row = this.selectControlOperation(attempt.operationId);
    if (!row) throw new Error(`settled control operation ${attempt.operationId} disappeared`);
    return { kind: 'applied', record: controlOperationRecord(row) };
  }

  async completeControlOperationAttempt(
    input: CompleteControlOperationAttemptInput,
  ): Promise<ControlOperationMutationResult> {
    const resultJson = canonicalJson(input.result);
    return this.transaction(() => this.settleControlOperationAttempt(
      input.attempt,
      this.now(),
      'completed',
      { resultJson },
    ));
  }

  async retryControlOperationAttempt(
    input: RetryControlOperationAttemptInput,
  ): Promise<ControlOperationMutationResult> {
    nonempty(input.error, 'error');
    return this.transaction(() => this.settleControlOperationAttempt(
      input.attempt,
      this.now(),
      'pending',
      { error: input.error },
    ));
  }

  async markControlOperationAmbiguous(
    input: MarkControlOperationAmbiguousInput,
  ): Promise<ControlOperationMutationResult> {
    nonempty(input.error, 'error');
    return this.transaction(() => this.settleControlOperationAttempt(
      input.attempt,
      this.now(),
      'ambiguous',
      { error: input.error },
    ));
  }

  async reconcileControlOperation(
    input: ReconcileControlOperationInput,
  ): Promise<ReconcileControlOperationResult> {
    const operationId = nonempty(input.operationId, 'operationId');
    if (!Number.isSafeInteger(input.expectedAttempt) || input.expectedAttempt < 1) {
      throw new Error('expectedAttempt must be a positive safe integer');
    }
    if (input.outcome.evidence === null) {
      throw new Error('control reconciliation evidence must be non-null');
    }
    const reconciliationJson = canonicalJson({
      kind: input.outcome.kind,
      attempt: input.expectedAttempt,
      evidence: input.outcome.evidence,
    });
    const resultJson = input.outcome.kind === 'completed'
      ? canonicalJson(input.outcome.result)
      : undefined;
    const error = input.outcome.kind === 'not_applied'
      ? nonempty(input.outcome.error, 'error')
      : undefined;
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      const row = this.selectControlOperation(operationId);
      if (!row) return { kind: 'stale' as const };
      if (row.session_key !== input.lease.sessionKey) {
        throw new Error('control operation sessionKey must match the fencing lease');
      }
      const state = input.outcome.kind === 'completed' ? 'completed' : 'pending';
      const settled = this.db.prepare(
        `UPDATE durable_control_operations
            SET state = ?, result_json = ?, reconciliation_json = ?,
                last_error = ?, updated_at = ?
          WHERE operation_id = ? AND state = 'ambiguous' AND attempts = ?`,
      ).run(
        state,
        resultJson ?? null,
        reconciliationJson,
        error ?? null,
        now,
        operationId,
        input.expectedAttempt,
      );
      if (Number(settled.changes) !== 1) return { kind: 'stale' as const };
      const updated = this.selectControlOperation(operationId);
      if (!updated) throw new Error(`reconciled control operation ${operationId} disappeared`);
      return { kind: 'applied' as const, record: controlOperationRecord(updated) };
    });
  }

  async readControlOperation(
    operationId: string,
  ): Promise<DurableControlOperationRecord | undefined> {
    const row = this.selectControlOperation(nonempty(operationId, 'operationId'));
    return row ? controlOperationRecord(row) : undefined;
  }

  async commitControlOperationCanonical(
    input: CommitControlOperationCanonicalInput,
  ): Promise<CommitControlOperationCanonicalResult> {
    const operationId = nonempty(input.operationId, 'operationId');
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive safe integer');
    }
    if (!Array.isArray(input.outbox) || input.outbox.length > 16) {
      throw new Error('canonical control outbox must contain at most 16 messages');
    }
    const valueJson = canonicalJson(input.value);
    const prepared: Array<{ message: CommitControlOperationCanonicalInput['outbox'][number]; payload: ReturnType<typeof encoded> }> = [];
    const seen = new Map<string, { payloadHash: string; sessionKey: string; fifoLane: string }>();
    for (const message of input.outbox) {
      if (message.sessionKey !== input.lease.sessionKey) {
        throw new Error('outbox message sessionKey must match the fencing lease');
      }
      nonempty(message.messageId, 'messageId');
      timestamp(message.visibleAt, 'visibleAt');
      timestamp(message.createdAt, 'createdAt');
      const payload = encoded(message.payload);
      const identity = {
        payloadHash: payload.hash,
        sessionKey: message.sessionKey,
        fifoLane: message.fifoLane ?? 'main',
      };
      const previous = seen.get(message.messageId);
      if (previous && (previous.payloadHash !== identity.payloadHash
          || previous.sessionKey !== identity.sessionKey || previous.fifoLane !== identity.fifoLane)) {
        return { kind: 'outbox_conflict', messageId: message.messageId };
      }
      if (!previous) {
        seen.set(message.messageId, identity);
        prepared.push({ message, payload });
      }
    }
    return this.transaction(() => {
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) return { kind: 'stale_lease' as const };
      const row = this.db.prepare(
        'SELECT session_key, revision, value_json, updated_at FROM durable_sessions WHERE session_key = ?',
      ).get(input.lease.sessionKey) as SessionRow | undefined;
      if (!row || Number(row.revision) !== input.expectedRevision) {
        return { kind: 'conflict' as const, ...(row ? { current: sessionRecord(row) } : {}) };
      }
      const operation = this.selectControlOperation(operationId);
      if (!operation || operation.session_key !== input.lease.sessionKey || operation.state !== 'completed') {
        throw new Error('canonical control commit requires its completed control operation');
      }
      // Validate every output before any write so a payload conflict cannot leave
      // half of the canonical/operation/outbox transaction behind.
      for (const { message, payload } of prepared) {
        const current = this.db.prepare(
          'SELECT session_key, fifo_lane, payload_hash FROM durable_outbox WHERE message_id = ?',
        ).get(message.messageId) as { session_key: string; fifo_lane: string; payload_hash: string } | undefined;
        if (!current) continue;
        const sameLane = message.fifoLane === undefined || current.fifo_lane === message.fifoLane;
        if (current.session_key !== message.sessionKey || current.payload_hash !== payload.hash || !sameLane) {
          return { kind: 'outbox_conflict' as const, messageId: message.messageId };
        }
      }

      const writeOutbox = (): void => {
        for (const { message, payload } of prepared) {
          const inserted = this.db.prepare(
            `INSERT INTO durable_outbox(
               message_id, session_key, fifo_lane, payload_json, payload_hash, origin_epoch, state,
               visible_at, created_at, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
             ON CONFLICT(message_id) DO NOTHING`,
          ).run(
            message.messageId,
            message.sessionKey,
            message.fifoLane ?? 'main',
            payload.json,
            payload.hash,
            input.lease.epoch,
            message.visibleAt,
            message.createdAt,
            now,
          );
          if (Number(inserted.changes) === 1) {
            this.db.prepare('INSERT INTO durable_outbox_order(message_id) VALUES(?)').run(message.messageId);
          }
        }
      };
      const priorProof = operation.reconciliation_json === null
        ? undefined
        : parseJson(operation.reconciliation_json) as Record<string, unknown> | undefined;
      if (priorProof?.kind === 'canonical_commit'
          && Number.isSafeInteger(priorProof.canonicalRevision)
          && Number(priorProof.canonicalRevision) >= 1) {
        // A completed replay owes only missing output. Keep the exact canonical
        // record, bounded controls and permanent proof byte-for-byte stable.
        writeOutbox();
        return { kind: 'written' as const, record: sessionRecord(row) };
      }

      const revision = Number(row.revision) + 1;
      this.db.prepare(
        'INSERT INTO durable_sessions(session_key, revision, value_json, updated_at) VALUES(?, ?, ?, ?) '
        + 'ON CONFLICT(session_key) DO UPDATE SET revision = excluded.revision, '
        + 'value_json = excluded.value_json, updated_at = excluded.updated_at',
      ).run(input.lease.sessionKey, revision, valueJson, now);
      const reconciliation = canonicalJson({
        kind: 'canonical_commit',
        canonicalRevision: revision,
        ...(operation.reconciliation_json !== null
          ? { previous: parseJson(operation.reconciliation_json) }
          : {}),
      });
      this.db.prepare(
        `UPDATE durable_control_operations
            SET reconciliation_json = ?, updated_at = ?
          WHERE operation_id = ? AND state = 'completed'`,
      ).run(reconciliation, now, operationId);
      writeOutbox();
      return {
        kind: 'written' as const,
        record: { sessionKey: input.lease.sessionKey, revision, value: input.value, updatedAt: now },
      };
    });
  }

  async readCoordinationQueueStats(): Promise<DurableCoordinationQueueStats> {
    const now = this.now();
    const inboxRow = this.db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
         COALESCE(SUM(CASE WHEN state = 'claimed' AND claim_until > ? THEN 1 ELSE 0 END), 0) AS claimed,
         COALESCE(SUM(CASE WHEN state = 'claimed' AND (claim_until IS NULL OR claim_until <= ?) THEN 1 ELSE 0 END), 0) AS expired_claims,
         COALESCE(SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
         MIN(CASE
           WHEN (state = 'queued' AND visible_at <= ?)
             OR (state = 'claimed' AND (claim_until IS NULL OR claim_until <= ?))
           THEN visible_at
         END) AS oldest_queued_at
       FROM durable_inbox`,
    ).get(now, now, now, now) as {
      queued: number;
      claimed: number;
      expired_claims: number;
      completed: number;
      oldest_queued_at: number | null;
    };

    const outboxRow = this.db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE WHEN state = 'reserved' THEN 1 ELSE 0 END), 0) AS reserved,
         COALESCE(SUM(CASE WHEN state = 'attempting' THEN 1 ELSE 0 END), 0) AS attempting,
         COALESCE(SUM(CASE WHEN state = 'ambiguous' THEN 1 ELSE 0 END), 0) AS ambiguous,
         COALESCE(SUM(CASE WHEN state = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered,
         COALESCE(SUM(CASE WHEN state = 'reserved' AND claim_until <= ? THEN 1 ELSE 0 END), 0) AS expired_reserved,
         COALESCE(SUM(CASE WHEN state = 'attempting' AND claim_until <= ? THEN 1 ELSE 0 END), 0) AS expired_attempting,
         MIN(CASE
           WHEN (state = 'pending' AND visible_at <= ?)
             OR (state = 'reserved' AND visible_at <= ? AND claim_until <= ?)
           THEN visible_at
         END) AS oldest_pending_at,
         MIN(CASE WHEN state = 'ambiguous' THEN updated_at END) AS oldest_ambiguous_at,
         MIN(CASE WHEN state = 'attempting' AND claim_until <= ? THEN updated_at END) AS oldest_expired_attempting_at
       FROM durable_outbox`,
    ).get(now, now, now, now, now, now) as {
      pending: number;
      reserved: number;
      attempting: number;
      ambiguous: number;
      delivered: number;
      expired_reserved: number;
      expired_attempting: number;
      oldest_pending_at: number | null;
      oldest_ambiguous_at: number | null;
      oldest_expired_attempting_at: number | null;
    };

    const controlRow = this.db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE WHEN state = 'attempting' THEN 1 ELSE 0 END), 0) AS attempting,
         COALESCE(SUM(CASE WHEN state = 'ambiguous' THEN 1 ELSE 0 END), 0) AS ambiguous,
         COALESCE(SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
         MIN(CASE WHEN state = 'ambiguous' THEN updated_at END) AS oldest_ambiguous_at
       FROM durable_control_operations`,
    ).get() as {
      pending: number;
      attempting: number;
      ambiguous: number;
      completed: number;
      oldest_ambiguous_at: number | null;
    };

    return {
      sampledAt: now,
      inbox: {
        queued: Number(inboxRow.queued),
        claimed: Number(inboxRow.claimed),
        expiredClaims: Number(inboxRow.expired_claims),
        completed: Number(inboxRow.completed),
        ...(inboxRow.oldest_queued_at !== null ? { oldestQueuedAt: Number(inboxRow.oldest_queued_at) } : {}),
      },
      outbox: {
        pending: Number(outboxRow.pending),
        reserved: Number(outboxRow.reserved),
        attempting: Number(outboxRow.attempting),
        ambiguous: Number(outboxRow.ambiguous),
        delivered: Number(outboxRow.delivered),
        expiredReserved: Number(outboxRow.expired_reserved),
        expiredAttempting: Number(outboxRow.expired_attempting),
        ...(outboxRow.oldest_pending_at !== null ? { oldestPendingAt: Number(outboxRow.oldest_pending_at) } : {}),
        ...(outboxRow.oldest_ambiguous_at !== null ? { oldestAmbiguousAt: Number(outboxRow.oldest_ambiguous_at) } : {}),
        ...(outboxRow.oldest_expired_attempting_at !== null
          ? { oldestExpiredAttemptingAt: Number(outboxRow.oldest_expired_attempting_at) }
          : {}),
      },
      controlOperations: {
        pending: Number(controlRow.pending),
        attempting: Number(controlRow.attempting),
        ambiguous: Number(controlRow.ambiguous),
        completed: Number(controlRow.completed),
        ...(controlRow.oldest_ambiguous_at !== null ? { oldestAmbiguousAt: Number(controlRow.oldest_ambiguous_at) } : {}),
      },
    };
  }

  async pruneTerminalCoordinationRecords(
    input: PruneTerminalCoordinationRecordsInput,
  ): Promise<PruneTerminalCoordinationRecordsResult> {
    if (!Number.isSafeInteger(input.limitPerTable) || input.limitPerTable < 1 || input.limitPerTable > 5_000) {
      throw new Error('limitPerTable must be a safe integer between 1 and 5000');
    }
    if (input.inboxCompletedBefore !== undefined) {
      timestamp(input.inboxCompletedBefore, 'inboxCompletedBefore');
    }
    const probeLimit = input.limitPerTable + 1;
    return this.transaction(() => {
      // Sample clock inside BEGIN IMMEDIATE so lock-wait cannot extend an expired lease.
      const now = this.now();
      if (!this.leaseIsCurrent(input.lease, now)) {
        return { kind: 'stale_lease' as const };
      }
      let inboxDeleted = 0;
      let hasMore = false;

      if (input.inboxCompletedBefore !== undefined) {
        const candidates = this.db.prepare(
          `SELECT event_id, lane, partition_key, updated_at, completed_at
             FROM durable_inbox
             WHERE state = 'completed'
               AND completed_at IS NOT NULL
               AND completed_at <= ?
               AND updated_at <= ?
             ORDER BY completed_at, event_id
             LIMIT ?`,
        ).all(input.inboxCompletedBefore, input.inboxCompletedBefore, probeLimit) as {
          event_id: string;
          lane: string;
          partition_key: string;
          updated_at: number;
          completed_at: number;
        }[];
        if (candidates.length > input.limitPerTable) hasMore = true;
        const batch = candidates.slice(0, input.limitPerTable);
        const delInbox = this.db.prepare("DELETE FROM durable_inbox WHERE event_id = ? AND state = 'completed'");
        const delOrder = this.db.prepare('DELETE FROM durable_inbox_order WHERE event_id = ?');
        const insertTombstone = this.db.prepare(
          `INSERT INTO durable_inbox_retention_tombstone(
             event_id, lane, partition_key, updated_at, completed_at
           ) VALUES(?, ?, ?, ?, ?)`,
        );
        for (const row of batch) {
          // Tombstone first, main/order second, all in this same transaction.
          // Any conflict or later failure rolls back the whole batch.
          insertTombstone.run(
            row.event_id,
            row.lane,
            row.partition_key,
            row.updated_at,
            row.completed_at,
          );
          const res = delInbox.run(row.event_id);
          if (Number(res.changes) !== 1) {
            throw new Error(`completed inbox row ${row.event_id} changed during retention prune`);
          }
          delOrder.run(row.event_id);
          inboxDeleted += 1;
        }
      }

      return {
        kind: 'pruned' as const,
        inboxDeleted,
        hasMore,
      };
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
