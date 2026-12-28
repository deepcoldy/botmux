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
import { createHash } from 'node:crypto';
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

/** Cross-process SQLite write-lock wait budget under heavy fsync/CI load. */
const SQLITE_BUSY_TIMEOUT_MS = 30_000;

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
    try {
      // Configure busy_timeout before any journal/schema probe so concurrent
      // daemon/CLI opens wait cleanly instead of failing with SQLITE_BUSY.
      db.exec(`PRAGMA busy_timeout=${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA synchronous=FULL;`);
      const modeRow = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
      if (String(modeRow?.journal_mode ?? '').toLowerCase() !== 'wal') {
        db.exec('PRAGMA journal_mode=WAL;');
      }
      // Read-first schema check: once the table and index exist, skip DDL so
      // opening an initialized store stays read-only and never contends on a
      // sibling process's write transaction.
      const existingObjects = db.prepare(`
        SELECT type, name FROM sqlite_master
        WHERE (type = 'table' AND name = 'card_action_provenance')
           OR (type = 'index' AND name = 'idx_card_action_provenance_created')
      `).all() as Array<{ type?: unknown; name?: unknown }>;
      const hasTable = existingObjects.some(o => o.type === 'table' && o.name === 'card_action_provenance');
      const hasIndex = existingObjects.some(o => o.type === 'index' && o.name === 'idx_card_action_provenance_created');
      if (!hasTable || !hasIndex) {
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
      }
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      throw err;
    }
    const store = new SqliteCardActionProvenanceStore(db);
    store.pruneBestEffortOnOpen();
    return store;
  }

  /**
   * Best-effort startup retention sweep with `busy_timeout=0` so expired rows
   * under an active cross-process writer skip immediately instead of stalling
   * `open()` for 30s; steady-state `busy_timeout` is restored in `finally`.
   */
  private pruneBestEffortOnOpen(): void {
    try {
      this.db.exec('PRAGMA busy_timeout=0;');
      this.prune();
    } catch (err) {
      logger.warn(`[card-provenance] initial prune failed: ${(err as Error)?.message ?? String(err)}`);
    } finally {
      try {
        this.db.exec(`PRAGMA busy_timeout=${SQLITE_BUSY_TIMEOUT_MS};`);
      } catch (restoreErr) {
        logger.warn(`[card-provenance] restore busy_timeout after initial prune failed: ${(restoreErr as Error)?.message ?? String(restoreErr)}`);
      }
    }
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
    // Read-first probe: skip DELETE (and its write lock) when no rows have
    // expired, keeping startup/steady-state opens contention-free in WAL mode.
    const expired = this.stmt('prune-probe', `
      SELECT 1 FROM card_action_provenance WHERE created_at < ? LIMIT 1
    `).get(cutoff);
    if (!expired) return 0;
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
  /**
   * Recovery evidence from the DURABLE reply-store record: this process did
   * not invoke send/patch (the store hit its `finalDelivered` early-return),
   * but the persisted record proves the same reply key's final card was
   * already created/patched (e.g. the previous process crashed after the
   * reply-store commit but before the ledger final / provenance write).
   * A recovery write establishes the missing binding with FIRST-OWNER
   * IMMUTABLE semantics and never rebinds (Kimi R21-addendum 6251917980
   * P2-1, crashRecoveryOwner=null).
   */
  persistedDelivery?: boolean;
  /** Inject a store (tests); defaults to the process singleton. */
  store?: CardActionProvenanceStore;
}

/**
 * Structural guard for the `TurnReplyCardStore.update` early-return result in
 * the `finalDelivered` crash-recovery shape: `{ messageId, delivered, card,
 * record }` where the persisted record marks the final delivered and retains
 * the delivered card body. This is the durable same-request delivery evidence
 * used to recover a provenance binding when the retry process made no
 * create/PATCH transport call.
 */
export function hasPersistedFinalDeliveryEvidence(delivered: unknown): boolean {
  if (!delivered || typeof delivered !== 'object') return false;
  const result = delivered as Record<string, unknown>;
  if (typeof result.messageId !== 'string' || !result.messageId.startsWith('om_')) return false;
  const record = result.record;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const r = record as Record<string, unknown>;
  if (r.finalDelivered !== true) return false;
  return typeof r.finalCard === 'string' || typeof r.lastCard === 'string';
}

/**
 * Extract the durable sending-plugin owner persisted alongside the
 * authoritative final card in the reply-store record. Crash-recovery
 * attribution MUST use this original owner rather than the retry invocation's
 * `--plugin-card-action` argument: a same-text/different-card retry that hits
 * the finalDelivered early-return leaves the previously visible card (and its
 * owner) unchanged (Kimi review 6252471190 P2-2). Returns undefined for
 * pre-feature records; callers then fail closed (no provenance write).
 */
export function getPersistedCardSenderPluginId(delivered: unknown): string | undefined {
  if (!delivered || typeof delivered !== 'object') return undefined;
  const record = (delivered as Record<string, unknown>).record;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const id = (record as Record<string, unknown>).senderPluginId;
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : undefined;
}

/**
 * Choose the provenance owner for a unified-branch delivery whose transport
 * callbacks fired (`unifiedContentPublished`). The reply-store delivery
 * evidence already encodes replay-vs-replacement semantics:
 *  - a successful replacement PATCH reports the current event's owner;
 *  - a pendingCreate replay reports the original create owner;
 *  - a legacy ownerless pendingCreate replay is an explicit fail-closed case
 *    (the transport only re-sends an old create; the retry plugin must not
 *    claim it — Kimi 6252876691 P2-B).
 * Falls back to the durable record owner, then the invocation flag (fresh
 * deliveries whose record predates the owner field).
 */
export function selectUnifiedTransportProvenanceOwner(
  delivered: unknown,
  invocationPluginId?: string,
): string | undefined {
  const d = delivered as {
    delivery?: { action?: string; senderPluginId?: string; legacyReplayWithoutOwner?: boolean };
  } | null | undefined;
  const delivery = d?.delivery;
  // A legacy ownerless create/patch replay has no trustworthy original owner;
  // never fall back to the retry invocation's plugin (Kimi 6252876691 P2-B
  // and 6253156567 pendingPatch legacy case).
  if (delivery?.legacyReplayWithoutOwner === true) {
    return undefined;
  }
  if (typeof delivery?.senderPluginId === 'string' && delivery.senderPluginId.trim()) {
    return delivery.senderPluginId.trim();
  }
  const recordOwner = getPersistedCardSenderPluginId(delivered);
  if (recordOwner) return recordOwner;
  return typeof invocationPluginId === 'string' && invocationPluginId.trim()
    ? invocationPluginId.trim()
    : undefined;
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
  // A write needs real publication evidence of ONE of two kinds:
  //  (a) contentPublished: this process's reply-store transport callback
  //      actually invoked Lark create/PATCH (normal delivery / final rebind);
  //  (b) persistedDelivery: the process made no transport call but the
  //      durable reply-store record proves the same final card was already
  //      delivered (crash after the reply-store commit, before the ledger
  //      final/provenance write; the finalDelivered early-return retry).
  // A missing/false flag covers progress saves and bare idempotent replays.
  const transportPublished = input.contentPublished === true;
  const persistedRecovery = input.persistedDelivery === true;
  if (!transportPublished && !persistedRecovery) return undefined;
  const store = input.store ?? getCardActionProvenanceStore();
  return store.record({
    messageId,
    larkAppId: input.larkAppId ?? '',
    pluginId,
    source: 'cli-send',
    // Only an actual (non-replayed) transport final replaces the turn card
    // content and may rebind; progress and crash-recovery writes keep
    // first-owner immutability.
    rebind: transportPublished
      && input.responseKind === 'final'
      && input.deliveryReplayed !== true,
  });
}

/**
 * Two-phase cross-plugin response rebind (Kimi P2-4, review 6252471190):
 * the gateway receives a plugin's replacement card over HTTP and validates
 * it, but the actual Lark message/token update happens later in the
 * event-dispatcher deferred lane and can fail. Committing the ownership move
 * at HTTP-ack time left "visible card still A, routing now B" after an update
 * failure. The gateway therefore STAGES the rebind (the committed store row
 * keeps the old owner and click routing is unchanged); the dispatcher commits
 * the stage only after the Lark update resolves, or rolls it back on failure.
 *
 * The stage lives in-process: gateway and dispatcher run in the same daemon
 * process and the gap is one deferred tick plus the update API call. A process
 * crash before commit simply leaves the old owner authoritative (fail-safe).
 */
export interface StagedCardRebind {
  token: string;
  messageId: string;
  larkAppId: string;
  toPluginId: string;
  previousPluginId?: string;
  /** Another plugin owns the card now, or that could not be read. */
  takesOver: boolean;
  stagedAtMs: number;
}

const stagedCardRebinds = new Map<string, StagedCardRebind>();

export function stageCardResponseRebind(input: {
  messageId: string;
  larkAppId: string;
  pluginId: string;
}): string {
  const messageId = input.messageId?.trim() ?? '';
  const pluginId = input.pluginId?.trim() ?? '';
  if (!messageId || !pluginId) throw new Error('stageCardResponseRebind requires messageId and pluginId');
  const token = `prb_${createHash('sha256')
    .update(`${messageId}:${pluginId}:${Date.now()}:${Math.random()}`)
    .digest('hex')
    .slice(0, 24)}`;
  let previousPluginId: string | undefined;
  let takesOver = true;
  try {
    previousPluginId = getCardActionProvenanceStore().get(messageId)?.pluginId;
    takesOver = previousPluginId !== undefined && previousPluginId !== pluginId;
  } catch (err) {
    logger.warn(`[card-provenance] read previous owner for staged rebind failed: ${(err as Error)?.message ?? String(err)}`);
  }
  stagedCardRebinds.set(token, {
    token,
    messageId,
    larkAppId: input.larkAppId ?? '',
    toPluginId: pluginId,
    ...(previousPluginId ? { previousPluginId } : {}),
    takesOver,
    stagedAtMs: Date.now(),
  });
  return token;
}

/** Whether committing would take the card away from another plugin. Only then does the
 *  commit have to wait for Lark to confirm the update: until it does, that plugin's
 *  card is still the visible one and its clicks must keep reaching it. */
export function stagedCardRebindTakesOver(token: string): boolean {
  return stagedCardRebinds.get(token)?.takesOver ?? true;
}

/** Commit a staged rebind after the real Lark card update succeeded, or once the
 *  card is on its way in the click's ACK when it takes over from nobody. */
export function commitStagedCardRebind(token: string | undefined): void {
  if (!token) return;
  const staged = stagedCardRebinds.get(token);
  if (!staged) return;
  // Durable commit FIRST; only drop the stage after persistence succeeds.
  // A write failure keeps the stage (still retryable) and propagates so the
  // caller stays fail-closed instead of silently losing the rebind and leaving
  // the old owner routing a card whose visible content already changed
  // (Kimi P2-4b / 管家 R31 收口).
  getCardActionProvenanceStore().record({
    messageId: staged.messageId,
    larkAppId: staged.larkAppId,
    pluginId: staged.toPluginId,
    source: 'plugin-card-response',
    rebind: true,
  });
  stagedCardRebinds.delete(token);
}

/** Discard a staged rebind after the Lark update failed; the old owner stays. */
export function rollbackStagedCardRebind(token: string | undefined): void {
  if (!token) return;
  stagedCardRebinds.delete(token);
}

/** Test seam: clear pending stages. */
export function clearStagedCardRebindsForTest(): void {
  stagedCardRebinds.clear();
}
