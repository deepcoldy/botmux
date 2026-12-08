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
 * Persistence is a small SQLite table under `~/.botmux` (WAL, busy timeout) so
 * the CLI process and the long-lived daemon share records across restarts;
 * writes are keyed by Feishu `open_message_id` and bounded by a TTL prune.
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

export interface CardActionProvenanceStore {
  record(input: {
    messageId: string;
    larkAppId: string;
    pluginId: string;
    source: CardActionProvenanceSource;
    createdAt?: number;
  }): void;
  get(messageId: string): CardActionProvenance | undefined;
  /** Delete records older than maxAgeMs; returns the number deleted. */
  prune(now?: number, maxAgeMs?: number): number;
  close?(): void;
}

/** Card clicks can happen weeks after send; keep provenance for 90 days. */
export const CARD_ACTION_PROVENANCE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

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

  record(input: {
    messageId: string; larkAppId: string; pluginId: string;
    source: CardActionProvenanceSource; createdAt?: number;
  }): void {
    const messageId = input.messageId?.trim();
    const pluginId = input.pluginId?.trim();
    if (!messageId || !pluginId) return;
    const createdAt = input.createdAt ?? Date.now();
    this.stmt('upsert', `
      INSERT INTO card_action_provenance (message_id, lark_app_id, plugin_id, source, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        lark_app_id = excluded.lark_app_id,
        plugin_id = excluded.plugin_id,
        source = excluded.source,
        created_at = excluded.created_at
    `).run(messageId, input.larkAppId ?? '', pluginId, input.source, createdAt);
    // At most one prune per day per process; the table is small and writes are rare.
    if (Date.now() - this.lastPruneAt > 24 * 60 * 60 * 1000) {
      this.lastPruneAt = Date.now();
      try { this.prune(); } catch { /* retention is best-effort */ }
    }
  }

  get(messageId: string): CardActionProvenance | undefined {
    const id = messageId?.trim();
    if (!id) return undefined;
    const row = this.stmt('get', `
      SELECT message_id, lark_app_id, plugin_id, source, created_at
      FROM card_action_provenance WHERE message_id = ?
    `).get(id);
    return normalizeRecord(row);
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
 *  without a durable record, name-only events use the built-in fallback). */
export class MemoryCardActionProvenanceStore implements CardActionProvenanceStore {
  private readonly records = new Map<string, CardActionProvenance>();

  record(input: {
    messageId: string; larkAppId: string; pluginId: string;
    source: CardActionProvenanceSource; createdAt?: number;
  }): void {
    const messageId = input.messageId?.trim();
    const pluginId = input.pluginId?.trim();
    if (!messageId || !pluginId) return;
    this.records.set(messageId, {
      messageId,
      larkAppId: input.larkAppId ?? '',
      pluginId,
      source: input.source,
      createdAt: input.createdAt ?? Date.now(),
    });
  }

  get(messageId: string): CardActionProvenance | undefined {
    return this.records.get(messageId?.trim() ?? '');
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
