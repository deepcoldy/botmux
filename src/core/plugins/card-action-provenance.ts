/**
 * Card-sender provenance for the legacy `action.name` routing channel.
 *
 * Card 2.0 form buttons require a globally unique `name` (submit and reset
 * alike), and that same `name` was historically used as a plugin action
 * selector by the card-action gateway (`action.name` fallback, #1203). The
 * name channel is ambiguous: a name may be a legacy plugin selector, a schema
 * field/button label, or a selector that a plugin enabled *after* the card
 * was sent happens to declare. Send-time classification cannot bind the
 * click-time owner (the gateway re-reads the registry on every click).
 *
 * This store records, for every card message sent through a plugin-attributed
 * entry point (CLI `botmux send --plugin-card-action`, plugin slash-command
 * reply card, plugin card-action response card), which plugin sent the message.
 * At click time the gateway uses the record to route a name-only event back to
 * the card's sender plugin only; messages without a record (cards from before
 * this feature or from uninstrumented paths) take the built-in fallback. The
 * explicit `action.value.action` / Card 2.0 `behaviors` channel does not use
 * this store.
 *
 * Ownership is bound to the FIRST writer for a message id and is immutable:
 * a later record claiming a different `(larkAppId, pluginId)` for the same
 * `open_message_id` is rejected (the authoritative first owner is preserved).
 * This closes the replay-takeover shape where a second plugin's send reuses a
 * ledger-replayed message id and would otherwise upsert the binding.
 *
 * Persistence is a small SQLite table under `~/.botmux` (WAL, busy timeout) so
 * the CLI process and the long-lived daemon share records across restarts;
 * writes are keyed by Feishu `open_message_id` and bounded by a TTL prune.
 * Reads also enforce the TTL directly so an expired row is never served even
 * before the next prune runs.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike, type StatementLike } from '../../services/sqlite-compat.js';
import { botmuxHome } from './paths.js';
import { logger } from '../../utils/logger.js';

export type CardActionProvenanceSource = 'cli-send' | 'plugin-command' | 'plugin-card-response';

export interface CardActionProvenance {
  /** Feishu `open_message_id` of the card message the click came from. */
  messageId: string;
  larkAppId: string;
  /** Plugin that sent (or last responded to) the card message. */
  pluginId: string;
  source: CardActionProvenanceSource;
  /** Epoch milliseconds when the record was written. */
  createdAt: number;
}

/** Result of a provenance write. `conflict` means the message is already bound
 *  to a different owner and this write did not change the binding. */
export interface CardActionProvenanceRecordResult {
  /** The authoritative binding after the write (first owner wins). */
  record: CardActionProvenance;
  /** True when an existing row with the same owner was refreshed. */
  refreshed: boolean;
  /** True when this call's owner differs from the authoritative binding. */
  conflict: boolean;
}

export interface CardActionProvenanceStore {
  record(input: {
    messageId: string;
    larkAppId: string;
    pluginId: string;
    source: CardActionProvenanceSource;
    createdAt?: number;
    /** Allow replacing the first owner. Used ONLY after a verified successful
     *  plugin card-action response returned a replacement card (the message's
     *  content is now the responding plugin's). Send/replay writes omit this
     *  and stay first-owner-immutable. */
    rebind?: boolean;
  }): CardActionProvenanceRecordResult | undefined;
  get(messageId: string): CardActionProvenance | undefined;
  /** Delete records older than maxAgeMs; returns the number deleted. */
  prune(now?: number, maxAgeMs?: number): number;
  close?(): void;
}

/** Card clicks can happen weeks after send; keep provenance for 90 days. */
export const CARD_ACTION_PROVENANCE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** Write-time retention sweep throttle (per process). */
const PROVENANCE_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Read-side expiry: a record older than the TTL is treated as absent even if
 *  the physical row has not been pruned yet. */
export function isCardActionProvenanceExpired(
  record: CardActionProvenance,
  now: number = Date.now(),
): boolean {
  return record.createdAt > 0 && now - record.createdAt > CARD_ACTION_PROVENANCE_TTL_MS;
}

function normalizeRecord(row: unknown): CardActionProvenance | undefined {
  if (!row || typeof row !== 'object') return undefined;
  const r = row as Record<string, unknown>;
  if (typeof r.message_id !== 'string' || typeof r.plugin_id !== 'string') return undefined;
  return {
    messageId: r.message_id,
    larkAppId: typeof r.lark_app_id === 'string' ? r.lark_app_id : '',
    pluginId: r.plugin_id,
    source: (typeof r.source === 'string' ? r.source : 'plugin-command') as CardActionProvenanceSource,
    createdAt: typeof r.created_at === 'number' ? r.created_at : 0,
  };
}

const UPSERT_SQL = `
  INSERT INTO card_action_provenance (message_id, lark_app_id, plugin_id, source, created_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(message_id) DO UPDATE SET
    lark_app_id = CASE WHEN lark_app_id = excluded.lark_app_id
                        AND plugin_id = excluded.plugin_id
                       THEN excluded.lark_app_id ELSE lark_app_id END,
    plugin_id = CASE WHEN lark_app_id = excluded.lark_app_id
                      AND plugin_id = excluded.plugin_id
                     THEN excluded.plugin_id ELSE plugin_id END,
    source = CASE WHEN lark_app_id = excluded.lark_app_id
                   AND plugin_id = excluded.plugin_id
                  THEN excluded.source ELSE source END,
    created_at = CASE WHEN lark_app_id = excluded.lark_app_id
                       AND plugin_id = excluded.plugin_id
                      THEN excluded.created_at ELSE created_at END
`;

/** Unconditional overwrite for a verified card-replacement rebind. */
const UPSERT_REBIND_SQL = `
  INSERT INTO card_action_provenance (message_id, lark_app_id, plugin_id, source, created_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(message_id) DO UPDATE SET
    lark_app_id = excluded.lark_app_id,
    plugin_id = excluded.plugin_id,
    source = excluded.source,
    created_at = excluded.created_at
`;

export class SqliteCardActionProvenanceStore implements CardActionProvenanceStore {
  private readonly stmts = new Map<string, StatementLike>();
  // Start the daily write-time prune throttle at construction; startup pruning
  // already ran in `open()`. This also keeps controlled-timestamp unit tests
  // from having their just-written rows swept by the default TTL.
  private lastPruneAt = Date.now();

  private constructor(private readonly db: DatabaseSyncLike) {}

  static open(dbPath?: string): SqliteCardActionProvenanceStore {
    const path = dbPath ?? join(botmuxHome(), 'card-action-provenance.sqlite');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = openDatabaseSyncOrThrow(path);
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS card_action_provenance (
        message_id TEXT PRIMARY KEY,
        lark_app_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_card_action_provenance_created
        ON card_action_provenance(created_at);
    `);
    const store = new SqliteCardActionProvenanceStore(db);
    try { store.prune(); } catch (err) {
      logger.warn(`[card-provenance] initial prune failed: ${(err as Error)?.message ?? String(err)}`);
    }
    return store;
  }

  private stmt(key: string, sql: string): StatementLike {
    let s = this.stmts.get(key);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(key, s);
    }
    return s;
  }

  private readRow(messageId: string): CardActionProvenance | undefined {
    const id = messageId?.trim();
    if (!id) return undefined;
    const row = this.stmt('get', `
      SELECT message_id, lark_app_id, plugin_id, source, created_at
      FROM card_action_provenance WHERE message_id = ?
    `).get(id);
    return normalizeRecord(row);
  }

  record(input: {
    messageId: string; larkAppId: string; pluginId: string;
    source: CardActionProvenanceSource; createdAt?: number; rebind?: boolean;
  }): CardActionProvenanceRecordResult | undefined {
    const messageId = input.messageId?.trim();
    const pluginId = input.pluginId?.trim();
    if (!messageId || !pluginId) return undefined;
    const larkAppId = input.larkAppId ?? '';
    const createdAt = input.createdAt ?? Date.now();
    const before = this.readRow(messageId);
    if (input.rebind === true) {
      // Verified card-replacement response: the responding plugin now owns the
      // message's card content, so the binding is explicitly replaced.
      this.stmt('upsert-rebind', UPSERT_REBIND_SQL).run(messageId, larkAppId, pluginId, input.source, createdAt);
    } else {
      // The conditional conflict update keeps the first owner immutable; the
      // write lock serializes concurrent processes so the read-back below is
      // the authoritative binding even under a racing first-writer.
      this.stmt('upsert', UPSERT_SQL).run(messageId, larkAppId, pluginId, input.source, createdAt);
    }
    const current = this.readRow(messageId);
    if (!current) throw new Error('card_action_provenance_write_missing_row');
    const owns = current.pluginId === pluginId && current.larkAppId === larkAppId;
    if (Date.now() - this.lastPruneAt > PROVENANCE_PRUNE_INTERVAL_MS) {
      this.lastPruneAt = Date.now();
      try { this.prune(); } catch { /* retention is best-effort */ }
    }
    return {
      record: current,
      refreshed: before !== undefined && (input.rebind === true || owns),
      conflict: input.rebind !== true && !owns,
    };
  }

  get(messageId: string): CardActionProvenance | undefined {
    const record = this.readRow(messageId);
    if (record && isCardActionProvenanceExpired(record)) return undefined;
    return record;
  }

  prune(now: number = Date.now(), maxAgeMs: number = CARD_ACTION_PROVENANCE_TTL_MS): number {
    const cutoff = now - maxAgeMs;
    const result = this.stmt('prune', `DELETE FROM card_action_provenance WHERE created_at < ?`).run(cutoff);
    return Number(result.changes ?? 0);
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }
}

/** In-memory implementation for tests and as a last-resort fallback if the
 *  SQLite store cannot be opened (the security posture stays fail-closed:
 *  without a durable record, name-only events use the built-in fallback).
 *  Ownership is first-writer-wins just like the SQLite store, and reads
 *  enforce the TTL; write-time throttled prune bounds the Map. */
export class MemoryCardActionProvenanceStore implements CardActionProvenanceStore {
  private readonly records = new Map<string, CardActionProvenance>();
  private lastPruneAt = Date.now();

  record(input: {
    messageId: string; larkAppId: string; pluginId: string;
    source: CardActionProvenanceSource; createdAt?: number; rebind?: boolean;
  }): CardActionProvenanceRecordResult | undefined {
    const messageId = input.messageId?.trim();
    const pluginId = input.pluginId?.trim();
    if (!messageId || !pluginId) return undefined;
    const larkAppId = input.larkAppId ?? '';
    const createdAt = input.createdAt ?? Date.now();
    const before = this.records.get(messageId);
    if (before && input.rebind !== true
        && (before.pluginId !== pluginId || before.larkAppId !== larkAppId)) {
      // First owner is immutable for send/replay writes; refuse the takeover.
      return { record: before, refreshed: false, conflict: true };
    }
    const record: CardActionProvenance = {
      messageId,
      larkAppId,
      pluginId,
      source: input.source,
      createdAt,
    };
    this.records.set(messageId, record);
    if (Date.now() - this.lastPruneAt > PROVENANCE_PRUNE_INTERVAL_MS) {
      this.lastPruneAt = Date.now();
      try { this.prune(); } catch { /* retention is best-effort */ }
    }
    return { record, refreshed: before !== undefined, conflict: false };
  }

  get(messageId: string): CardActionProvenance | undefined {
    const record = this.records.get(messageId?.trim() ?? '');
    if (!record || isCardActionProvenanceExpired(record)) return undefined;
    return record;
  }

  prune(now: number = Date.now(), maxAgeMs: number = CARD_ACTION_PROVENANCE_TTL_MS): number {
    const cutoff = now - maxAgeMs;
    let deleted = 0;
    for (const [id, record] of this.records) {
      if (record.createdAt < cutoff) { this.records.delete(id); deleted += 1; }
    }
    return deleted;
  }
}

let singleton: CardActionProvenanceStore | undefined;

/** Process-wide store for the daemon and CLI entry points. Opens the shared
 *  `~/.botmux` SQLite database; falls back to an in-memory store only if the
 *  engine/path is unavailable. */
export function getCardActionProvenanceStore(): CardActionProvenanceStore {
  if (!singleton) {
    try {
      singleton = SqliteCardActionProvenanceStore.open();
    } catch (err) {
      logger.warn(`[card-provenance] SQLite store unavailable, using memory store: ${(err as Error)?.message ?? String(err)}`);
      singleton = new MemoryCardActionProvenanceStore();
    }
  }
  return singleton;
}

/** Test seam: inject an explicit store (or reset to the lazy singleton). */
export function setCardActionProvenanceStoreForTest(store: CardActionProvenanceStore | undefined): void {
  singleton = store;
}

export interface RecordUnifiedReplyCardProvenanceInput {
  /** Delivered turn-card message id (create or PATCH target). */
  messageId: string;
  /** Attributed sending plugin (`--plugin-card-action`); absent for plain sends. */
  pluginId?: string;
  larkAppId?: string;
  /**
   * The send response kind. Only a `final` unified delivery replaces the turn
   * card's content with the plugin card, so it uses rebind semantics (a later
   * plugin's final PATCH moves ownership to the new content). Progress
   * deliveries keep first-owner immutability.
   */
  responseKind?: string;
  /** A legacy identity-schema replay: suppress the owner write entirely. */
  legacyBridge?: boolean;
  /**
   * Ledger replay marker for this delivery. When true the turn ledger served
   * an existing final record and the reply-store effect did not run; even when
   * publication evidence is present, the write must stay first-owner
   * immutable and must NOT rebind. The cli passes `replyDelivery.replayed`.
   */
  deliveryReplayed?: boolean;
  /**
   * Explicit evidence that the reply-store actually invoked the Lark
   * create/patch transport for THIS delivery (a real card content
   * publication). Mandatory: progress text saves, the `finalDelivered`
   * idempotent early-return and ledger replays perform no create/PATCH and
   * must not establish or move ownership (Kimi R20-addendum 6251478789 P2-1).
   */
  contentPublished?: boolean;
  /** Inject a store (tests); defaults to the process singleton. */
  store?: CardActionProvenanceStore;
}

/**
 * Record card-sender provenance for the unified reply-card lifecycle
 * (`replyStore` create/PATCH branch in cli.ts). This is the tested seam for
 * the wiring that previously lived as an inline
 * `recordCliCardProvenance(..., { rebind: ... })` call. Best-effort at the
 * call site; the click path fails closed to the built-in fallback when no
 * host-visible record exists.
 */
export function recordUnifiedReplyCardProvenance(
  input: RecordUnifiedReplyCardProvenanceInput,
): CardActionProvenanceRecordResult | undefined {
  const messageId = input.messageId?.trim() ?? '';
  const pluginId = input.pluginId?.trim() ?? '';
  if (!pluginId || !messageId.startsWith('om_')) return undefined;
  if (input.legacyBridge === true) return undefined;
  // Explicit transport evidence is mandatory: only a delivery whose reply-store
  // actually invoked the Lark create/PATCH callback publishes card content and
  // may establish or move ownership. A missing/false flag covers progress saves
  // and the `finalDelivered` idempotent early-return (Kimi R20-addendum P2-1).
  if (input.contentPublished !== true) return undefined;
  const store = input.store ?? getCardActionProvenanceStore();
  return store.record({
    messageId,
    larkAppId: input.larkAppId ?? '',
    pluginId,
    source: 'cli-send',
    // Only an actual (non-replayed) final delivery replaces the turn card
    // content and may rebind; progress keeps first-owner immutability.
    rebind: input.responseKind === 'final' && input.deliveryReplayed !== true,
  });
}
