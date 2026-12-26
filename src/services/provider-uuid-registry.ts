/**
 * Durable, schema-version-independent provider idempotency-key lineage
 * registry (PR #4872 R22 — closes Kimi R21 review `6251740721` Option B).
 *
 * Background: `TurnSendLedger.execute` mints a final Feishu provider UUID as
 * `bts_<sha256(ledgerId:fingerprint)[:32]>` and checkpoints it in
 * `record.publication.providerUuid` BEFORE the provider effect. That
 * checkpoint lives inside the turn-send ledger record. If the whole ledger
 * record (final/publication) is deleted — e.g. receipt loss plus manual
 * cleanup — and the retry's identity serialization has moved schema
 * (identity v1 lacked the `pluginCardActionId` dimension; v2 includes it),
 * the deterministic derivation mints a different UUID and Feishu may accept
 * the same final twice (Kimi probes `bts_5c62…` vs `bts_507a…`).
 *
 * This registry is a SEPARATE durable table keyed by a lineage key that is
 * independent of the identity schema `version` tag but still contains every
 * semantic request field — crucially `pluginCardActionId`, so two plugin
 * attributions A/B that are otherwise identical never share a lineage. The
 * binding is atomically get-or-created before the provider dispatch:
 *   • a deleted ledger record or a new process still recovers the original
 *     UUID for the same logical request (no duplicate provider effect);
 *   • concurrent retries converge on the first persisted live UUID
 *     (`INSERT … ON CONFLICT DO UPDATE WHERE created_at > 0 AND created_at < cutoff`
 *     + authoritative SELECT: live rows stay first-writer-wins, while rows
 *     expired under the unified TTL policy refresh atomically);
 *   • A/B requests with different plugin dimensions get different keys and
 *     therefore different UUIDs (the R19 providerUuidCollision stays closed).
 *
 * The registry never weakens the ledger's own fences: an existing
 * `publication.providerUuid` or an explicit caller UUID (worker bridge /
 * handoff transports) keeps precedence and is merely associated with the
 * lineage. Retention matches the ledger's completed-record horizon (30 days);
 * reads enforce the TTL directly so an expired row is never served.
 *
 * Same cross-process / shared-HOME topology as the card-action provenance
 * store: the SQLite file lives in the ledger data directory and is shared by
 * CLI processes and the daemon under one HOME/data dir. A sandboxed send with
 * a disjoint private data dir has its own registry — the same documented
 * boundary as provenance; host-side outbox-relay re-execution uses the host
 * data dir.
 */
import { chmodSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  openDatabaseSyncOrThrow,
  type DatabaseSyncLike,
  type StatementLike,
} from './sqlite-compat.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import { logger } from '../utils/logger.js';
import { botmuxHome } from '../core/plugins/paths.js';
import { withFileLockSync } from '../utils/file-lock.js';

/** Keep lineage bindings as long as completed ledger records are retained. */
export const PROVIDER_UUID_REGISTRY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface ProviderUuidBinding {
  /** Schema-version-independent lineage hash (sha256 hex). */
  lineageKey: string;
  /** The authoritative Feishu provider idempotency UUID for this lineage. */
  providerUuid: string;
  /** Turn-send ledger id (`sha256([larkAppId,sessionId,turnId])[:32]`). */
  ledgerId: string;
  /** Current (identity v2) fingerprint at bind time, for diagnostics. */
  currentFingerprint?: string;
  /** Legacy (identity v1) fingerprint at bind time, for diagnostics. */
  legacyFingerprint?: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface BindProviderUuidInput {
  lineageKey: string;
  /**
   * Candidate UUID for a new lineage (or an expired lineage refreshed under
   * the unified TTL policy); ignored when a live binding already exists.
   */
  providerUuid: string;
  ledgerId?: string;
  currentFingerprint?: string;
  legacyFingerprint?: string;
  createdAt?: number;
}

export interface ProviderUuidRegistryStore {
  /**
   * Atomic first-writer-wins get-or-create for live lineages. Returns the
   * authoritative binding: the newly inserted row for a fresh lineage, a
   * refreshed row when an existing binding has expired under the unified TTL
   * policy (`createdAt > 0 && now - createdAt > PROVIDER_UUID_REGISTRY_TTL_MS`),
   * or the pre-existing live row for a concurrent/earlier bind (the caller MUST
   * dispatch with the returned `providerUuid` so retries dedupe at the provider).
   */
  bindOrGet(input: BindProviderUuidInput): ProviderUuidBinding;
  /** Read a live (non-expired) binding; undefined when absent/expired. */
  get(lineageKey: string, now?: number): ProviderUuidBinding | undefined;
  /** Delete bindings older than maxAgeMs; returns the number deleted. */
  prune(now?: number, maxAgeMs?: number): number;
  close?(): void;
}

/**
 * Hash a version-independent lineage core. The core is built by the caller
 * from ledger coordinates plus the structured request identity (or the
 * parsed semantic content of a serialized identity), NEVER from a
 * version-pinned fingerprint string.
 */
export function buildProviderLineageKey(core: unknown): string {
  return createHash('sha256')
    .update('provider-uuid-lineage:v1')
    .update(canonicalJson(core))
    .digest('hex');
}

/**
 * Derive a lineage key from a ledger execute's serialized `renderedContent`
 * when the caller did not supply the structured identity input.
 *
 * Canonical send identities serialize as `canonicalJson({ version: N, ...input })`.
 * Stripping the schema `version` tag makes the key stable across identity
 * schema versions while retaining every semantic field — including
 * `pluginCardActionId` (v2) — so plugin A/B lineages stay distinct. A
 * non-identity content string (worker bridge payloads, tests) is bound to
 * the ledger id and used verbatim.
 */
export function lineageKeyForRenderedContent(ledgerId: string, renderedContent: string): string {
  try {
    const parsed: unknown = JSON.parse(renderedContent);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'version' in parsed) {
      const record = parsed as Record<string, unknown>;
      const semantic: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        if (key !== 'version') semantic[key] = value;
      }
      return buildProviderLineageKey({ ledgerId, identity: semantic });
    }
  } catch {
    // Not JSON / not an identity envelope: use the raw content below.
  }
  return buildProviderLineageKey({ ledgerId, content: renderedContent });
}

export function isProviderUuidBindingExpired(binding: ProviderUuidBinding, now: number = Date.now()): boolean {
  return binding.createdAt > 0 && now - binding.createdAt > PROVIDER_UUID_REGISTRY_TTL_MS;
}

function normalizeBinding(row: unknown): ProviderUuidBinding | undefined {
  if (!row || typeof row !== 'object') return undefined;
  const r = row as Record<string, unknown>;
  if (typeof r.lineage_key !== 'string' || typeof r.provider_uuid !== 'string') return undefined;
  return {
    lineageKey: r.lineage_key,
    providerUuid: r.provider_uuid,
    ledgerId: typeof r.ledger_id === 'string' ? r.ledger_id : '',
    ...(typeof r.current_fingerprint === 'string' ? { currentFingerprint: r.current_fingerprint } : {}),
    ...(typeof r.legacy_fingerprint === 'string' ? { legacyFingerprint: r.legacy_fingerprint } : {}),
    createdAt: typeof r.created_at === 'number' ? r.created_at : 0,
    lastUsedAt: typeof r.last_used_at === 'number' ? r.last_used_at : (typeof r.created_at === 'number' ? r.created_at : 0),
  };
}

const BIND_INSERT_SQL = `
  INSERT INTO provider_uuid_lineage
    (lineage_key, provider_uuid, ledger_id, current_fingerprint, legacy_fingerprint, created_at, last_used_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(lineage_key) DO UPDATE SET
    provider_uuid = excluded.provider_uuid,
    ledger_id = excluded.ledger_id,
    current_fingerprint = excluded.current_fingerprint,
    legacy_fingerprint = excluded.legacy_fingerprint,
    created_at = excluded.created_at,
    last_used_at = excluded.last_used_at
  WHERE provider_uuid_lineage.created_at > 0
    AND provider_uuid_lineage.created_at < ?
`;

const BIND_SELECT_SQL = `
  SELECT lineage_key, provider_uuid, ledger_id, current_fingerprint, legacy_fingerprint,
         created_at, last_used_at
  FROM provider_uuid_lineage WHERE lineage_key = ?
`;

const TOUCH_USED_SQL = `UPDATE provider_uuid_lineage SET last_used_at = ? WHERE lineage_key = ?`;

// The `created_at > 0` guard matches `isProviderUuidBindingExpired` and the
// Memory prune: a non-positive timestamp is unknown age and must not be swept.
const HAS_EXPIRED_SQL = `SELECT 1 FROM provider_uuid_lineage WHERE created_at > 0 AND created_at < ? LIMIT 1`;

const PRUNE_SQL = `DELETE FROM provider_uuid_lineage WHERE created_at > 0 AND created_at < ?`;

const SCHEMA_READY_SQL = `
  SELECT count(*) AS count
  FROM sqlite_master
  WHERE (type = 'table' AND name = 'provider_uuid_lineage')
     OR (type = 'index' AND name = 'idx_provider_uuid_lineage_created')
`;

/** Align SQLite busy wait with the 30s cross-process quarantine lock budget. */
const SQLITE_BUSY_TIMEOUT_MS = 30_000;

/** In-memory registry for unit tests and isolated ledgers. */
export class MemoryProviderUuidRegistry implements ProviderUuidRegistryStore {
  private readonly rows = new Map<string, ProviderUuidBinding>();

  bindOrGet(input: BindProviderUuidInput): ProviderUuidBinding {
    const now = input.createdAt ?? Date.now();
    const existing = this.rows.get(input.lineageKey);
    if (existing) {
      // An expired row is not a live idempotency key: refresh it to the new
      // candidate instead of returning the stale UUID (aligns with SQLite's
      // conditional UPSERT and the `get` TTL contract; review of #5867 R3).
      if (isProviderUuidBindingExpired(existing, now)) {
        const refreshed: ProviderUuidBinding = {
          lineageKey: input.lineageKey,
          providerUuid: input.providerUuid,
          ledgerId: input.ledgerId ?? '',
          ...(input.currentFingerprint !== undefined ? { currentFingerprint: input.currentFingerprint } : {}),
          ...(input.legacyFingerprint !== undefined ? { legacyFingerprint: input.legacyFingerprint } : {}),
          createdAt: now,
          lastUsedAt: now,
        };
        this.rows.set(input.lineageKey, refreshed);
        return { ...refreshed };
      }
      existing.lastUsedAt = now;
      return { ...existing };
    }
    const binding: ProviderUuidBinding = {
      lineageKey: input.lineageKey,
      providerUuid: input.providerUuid,
      ledgerId: input.ledgerId ?? '',
      ...(input.currentFingerprint !== undefined ? { currentFingerprint: input.currentFingerprint } : {}),
      ...(input.legacyFingerprint !== undefined ? { legacyFingerprint: input.legacyFingerprint } : {}),
      createdAt: now,
      lastUsedAt: now,
    };
    this.rows.set(input.lineageKey, binding);
    return { ...binding };
  }

  get(lineageKey: string, now: number = Date.now()): ProviderUuidBinding | undefined {
    const binding = this.rows.get(lineageKey);
    if (!binding || isProviderUuidBindingExpired(binding, now)) return undefined;
    return { ...binding };
  }

  prune(now: number = Date.now(), maxAgeMs: number = PROVIDER_UUID_REGISTRY_TTL_MS): number {
    let removed = 0;
    for (const [key, binding] of this.rows) {
      if (binding.createdAt > 0 && now - binding.createdAt > maxAgeMs) {
        this.rows.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}

/**
 * Classify an open/setup failure as genuine SQLite corruption (the file is
 * not a database or the image is malformed). Only corruption may trigger
 * quarantine-and-recreate: permission (EACCES/EPERM), busy (SQLITE_BUSY),
 * I/O or "unable to open" errors must NOT rename a healthy registry, because
 * doing so splits the lineage across processes (independent adversarial
 * P2-1 on review 6252471190: an unreadable-but-healthy DB opened by another
 * uid was replaced by an empty DB and two processes then minted different
 * UUIDs for the same lineage).
 */
export function isCorruptSqliteOpenError(err: unknown): boolean {
  const message = (err as { message?: unknown } | null)?.message;
  const text = typeof message === 'string' ? message : String(err ?? '');
  return /file is not a database|SQLITE_NOTADB|database disk image is malformed|SQLITE_CORRUPT|database is malformed|not a database/i.test(text);
}

/**
 * Test-only fault injection for the corruption-recovery race.
 *  - `afterCorruptOpenCatch`: after a corruption signature is confirmed,
 *    inside the recovery lock, before quarantine/recreate. Lets a test move
 *    the file to widen the ENOENT window.
 *  - `afterMainRename`: inside quarantine, immediately after the corrupt main
 *    DB has been renamed aside but BEFORE its `-wal`/`-shm` companions are
 *    moved. Lets a deterministic two-process probe hold the recoverer at the
 *    exact window where a lock-free implicit creator could materialize a fresh
 *    DB whose active WAL/SHM the recoverer would then rename.
 */
export interface ProviderUuidRegistryTestHooks {
  afterCorruptOpenCatch?: (path: string, err: unknown) => void;
  afterMainRename?: (path: string) => void;
}
let registryTestHooks: ProviderUuidRegistryTestHooks | undefined;
export function __testOnly_setProviderUuidRegistryHooks(hooks?: ProviderUuidRegistryTestHooks): void {
  registryTestHooks = hooks;
}

/** SQLite-backed durable registry shared by CLI/daemon processes under one data dir. */
export class SqliteProviderUuidRegistry implements ProviderUuidRegistryStore {
  private readonly stmts = new Map<string, StatementLike>();

  private constructor(private readonly db: DatabaseSyncLike) {}

  static open(dbPath?: string): SqliteProviderUuidRegistry {
    const path = dbPath ?? join(botmuxHome(), 'provider-uuid-registry.sqlite');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // EVERY open/create/recovery decision shares one cross-process mutex. The
    // SQLite constructor implicitly CREATES a missing file; if the fast path
    // ran lock-free, a process could materialize a fresh DB in the window
    // where the recovery holder has renamed the corrupt main but not yet moved
    // its -wal/-shm, and the holder would then rename the new opener's active
    // WAL/SHM — splitting one lineage into two provider UUIDs (a deterministic
    // two-process probe reproduces the split). Serializing the whole decision
    // makes that interleaving impossible; the critical section is a local
    // SQLite open plus DDL, and each process opens this registry at most once.
    const lockPath = `${path}.quarantine.lock`;
    return withFileLockSync(lockPath, () => {
      try {
        return SqliteProviderUuidRegistry.openHealthy(path);
      } catch (err) {
        // Only quarantine a genuine corruption of an actual regular DB file.
        // Permission/busy/path/IO errors must be rethrown without renaming
        // anything: an unreadable-but-healthy DB opened by another uid must not
        // be replaced by an empty DB, or two processes would mint different
        // UUIDs for the same lineage. The mutex is already held, so no peer can
        // recover the file between this failed open and the quarantine below.
        if (!isCorruptSqliteOpenError(err)) throw err;
        registryTestHooks?.afterCorruptOpenCatch?.(path, err);
        return SqliteProviderUuidRegistry.quarantineAndRecreate(path, err);
      }
    }, { maxWaitMs: 30_000 });
  }

  /**
   * Rename a still-corrupt regular DB aside and create a fresh registry.
   * Called only while holding the cross-process quarantine lock after the
   * locked re-verify still reported corruption. A directory/special file fails
   * closed (never renamed); a missing path is recreated directly (external
   * removal or a peer that died between rename and recreate).
   */
  private static quarantineAndRecreate(path: string, originalErr: unknown): SqliteProviderUuidRegistry {
    let isRegularFile = false;
    let missing = false;
    try {
      isRegularFile = statSync(path).isFile();
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        missing = true;
      } else {
        throw statErr;
      }
    }
    if (!isRegularFile) {
      if (!missing) throw originalErr;
      return SqliteProviderUuidRegistry.openHealthy(path);
    }
    const message = (originalErr as Error)?.message ?? String(originalErr);
    logger.warn(`[provider-uuid-registry] corrupt registry (${message}); quarantining and recreating under lock`);
    const stamp = Date.now();
    const quarantineRename = (suffix: string): void => {
      const file = `${path}${suffix}`;
      if (!existsSync(file)) return;
      try { renameSync(file, `${file}.corrupt-${stamp}`); } catch (renameErr) {
        logger.warn(`[provider-uuid-registry] quarantine rename failed for ${file}: ${(renameErr as Error)?.message ?? String(renameErr)}`);
      }
    };
    // Main first: once it is renamed the path is absent, so the test hook
    // pauses here to expose the implicit-create window to a lock-free opener.
    quarantineRename('');
    registryTestHooks?.afterMainRename?.(path);
    quarantineRename('-wal');
    quarantineRename('-shm');
    return SqliteProviderUuidRegistry.openHealthy(path);
  }

  private static openHealthy(path: string): SqliteProviderUuidRegistry {
    const db = openDatabaseSyncOrThrow(path);
    try {
      db.exec(`PRAGMA busy_timeout=${SQLITE_BUSY_TIMEOUT_MS};`);
      // Check current journal_mode and schema with lock-free WAL reads first so
      // concurrent openers on an already-initialized registry never take
      // unnecessary write/exclusive locks against an active writer (#4949).
      const journalRow = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
      if (journalRow?.journal_mode?.toLowerCase() !== 'wal') {
        db.exec('PRAGMA journal_mode=WAL;');
      }
      db.exec('PRAGMA synchronous=FULL;');
      const schemaRow = db.prepare(SCHEMA_READY_SQL).get() as { count?: number } | undefined;
      if (Number(schemaRow?.count ?? 0) < 2) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS provider_uuid_lineage (
            lineage_key TEXT PRIMARY KEY,
            provider_uuid TEXT NOT NULL,
            ledger_id TEXT NOT NULL DEFAULT '',
            current_fingerprint TEXT,
            legacy_fingerprint TEXT,
            created_at INTEGER NOT NULL,
            last_used_at INTEGER NOT NULL
          ) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS idx_provider_uuid_lineage_created
            ON provider_uuid_lineage(created_at);
        `);
      }
      try { chmodSync(path, 0o600); } catch { /* data dir is 0700 in production; defense-in-depth only */ }
      const store = new SqliteProviderUuidRegistry(db);
      // Startup retention is best-effort and runs while this process holds the
      // cross-process quarantine lock. It must not inherit the long steady-state
      // busy budget: a blocking DELETE here would hold the lock for up to 30s and
      // make queued openers exceed their own 30s lock-acquisition budget
      // (FILE_LOCK_TIMEOUT, review of #5867 R2). Use a zero budget so a
      // contended write lock skips this cleanup immediately. This is only table
      // hygiene: an expired row that survives is still never served, because
      // both `get` and the TTL-aware `bindOrGet` enforce the TTL. A later open
      // sweeps it; restore the steady-state budget for the returned store's writes.
      try {
        db.exec('PRAGMA busy_timeout=0;');
        store.prune();
      } catch (err) {
        logger.warn(`[provider-uuid-registry] initial prune skipped: ${(err as Error)?.message ?? String(err)}`);
      } finally {
        try { db.exec(`PRAGMA busy_timeout=${SQLITE_BUSY_TIMEOUT_MS};`); } catch { /* connection-local pragma; ignore */ }
      }
      return store;
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      throw err;
    }
  }

  private stmt(key: string, sql: string): StatementLike {
    let statement = this.stmts.get(key);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.stmts.set(key, statement);
    }
    return statement;
  }

  private selectRow(lineageKey: string): ProviderUuidBinding | undefined {
    return normalizeBinding(this.stmt('select', BIND_SELECT_SQL).get(lineageKey));
  }

  bindOrGet(input: BindProviderUuidInput): ProviderUuidBinding {
    const lineageKey = input.lineageKey?.trim();
    const providerUuid = input.providerUuid?.trim();
    if (!lineageKey || !providerUuid) throw new Error('provider uuid lineage bind requires key and uuid');
    const now = input.createdAt ?? Date.now();
    // Only an expired existing row is replaced by the new candidate; a live
    // row keeps first-writer-wins (the UPSERT WHERE is false for it).
    const expiryCutoff = now - PROVIDER_UUID_REGISTRY_TTL_MS;
    this.stmt('insert', BIND_INSERT_SQL).run(
      lineageKey,
      providerUuid,
      input.ledgerId ?? '',
      input.currentFingerprint ?? null,
      input.legacyFingerprint ?? null,
      now,
      now,
      expiryCutoff,
    );
    const binding = this.selectRow(lineageKey);
    if (!binding) throw new Error('provider uuid lineage bind did not persist');
    if (binding.providerUuid !== providerUuid) {
      // First writer won (concurrent/earlier lineage): refresh last-used and
      // return the authoritative UUID so the caller dedupes.
      try {
        this.stmt('touch', TOUCH_USED_SQL).run(now, lineageKey);
      } catch { /* last-used is diagnostics only */ }
      binding.lastUsedAt = now;
    }
    return binding;
  }

  get(lineageKey: string, now: number = Date.now()): ProviderUuidBinding | undefined {
    const binding = this.selectRow(lineageKey?.trim());
    if (!binding || isProviderUuidBindingExpired(binding, now)) return undefined;
    return binding;
  }

  prune(now: number = Date.now(), maxAgeMs: number = PROVIDER_UUID_REGISTRY_TTL_MS): number {
    const cutoff = now - maxAgeMs;
    if (!this.stmt('has_expired', HAS_EXPIRED_SQL).get(cutoff)) return 0;
    const result = this.stmt('prune', PRUNE_SQL).run(cutoff);
    return Number(result.changes ?? 0);
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }
}
