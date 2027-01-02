import { guardSessionDirectoryWrites, reserveManagedDirectories } from './managed-directory-retention.js';
import { resolveCodexProfileHome } from './codex-profiles.js';
import { isContractOnlyDatabase, sessionContractStore } from './session-contract-store.js';
import { sessionContractsEnabled, type ControlKind } from './session-contract.js';
import { readFileSync, mkdirSync, existsSync, renameSync, readdirSync, unlinkSync, copyFileSync, realpathSync } from 'node:fs';
import { join, dirname, basename, resolve, relative, isAbsolute } from 'node:path';
import { createHash, createHmac, randomUUID, randomBytes } from 'node:crypto';
import { receiverRunBirthEvidence, runBirthDigest, canonicalRunBirthBinding, type ReceiverRunBirthAuthorization, type RunBirthEvidence } from './run-birth-authorization.js';
import { resolveCreatorBirth, sealCreatorBirth, verifyCreatorBirth, type CreatorBirth, type CreatorBirthFacts } from './creator-birth.js';
import { isDeepStrictEqual } from 'node:util';
import { config } from '../config.js';
import { readGlobalConfig } from '../global-config.js';
import { isAntigravityExistingAppServerConfig, isCodexExistingAppServerConfig } from '../core/existing-app-server.js';
import { resolveExecutionConcurrencyPolicy } from '../core/execution-capacity-policy.js';
import { normalizeBackendType } from '../core/backend-type.js';
import { sessionHasLegacyTMatesRetirement } from '../core/legacy-tmates.js';
import { logger } from '../utils/logger.js';
import type { EntryAgentStatsRow } from '../core/entry-agent.js';
import { pidExistsEpermAlive } from '../utils/process-alive.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import {
  withChatSessionCreationFenceSync,
  withChatSessionCreationTransactionSync,
} from './chat-deletion-guard.js';
import { DAEMON_HEARTBEAT_STALE_MS } from '../utils/daemon-heartbeat.js';
import { cleanupMaterializedDashboardImages } from '../core/dashboard-images.js';
import { getSessionTokenUsage } from '../core/cost-calculator.js';
import { deleteFrozenCards } from './frozen-card-store.js';
import { removePromptContextDir } from './prompt-context-store.js';
import { removeStatuslineDir } from './statusline-snapshot.js';
import { crossChatFollowThreadPath } from './cross-chat-follow-thread-store.js';
import { removePaneLaunchDir } from '../adapters/backend/pane-launch.js';
import { removeCodexModelLaunchReceipt } from './codex-model-selection.js';
import { removeSessionSkillRuntime } from '../core/skills/snapshot.js';
import { cleanupSessionTurns, resumeSessionTurns } from './session-turns.js';
import {
  applySessionRowCommand,
  type HostSessionCommand,
  type SessionRowRefusal,
  type SessionRowReleased,
} from './session-commands.js';
import {
  openDatabaseSyncOrThrow,
  sqliteEngineAvailable,
  sqliteTransactionIsOpen,
  type DatabaseSyncLike,
  type StatementLike,
} from './sqlite-compat.js';
import type {
  HumanLaneIdentityEvidence,
  HumanLanePrincipal,
  InboundPrincipal,
  MessageProvenance,
  NativeStatusRelayWitness,
  PrincipalLaneBinding,
  PrincipalLaneDisplayTarget,
  PrincipalLaneSourceState,
  PrincipalLaneWorktreeProof,
  Session,
  SessionEntryAgentHit,
  SubstituteTrigger,
} from '../types.js';
import {
  freezeSubstituteSessionPolicy,
  type SubstituteReadOnlyTurnPolicy,
} from '../core/substitute-mode-policy.js';
import { nativeP2pAdmissionWrite } from '../core/personal-substitute-native-p2p-admission.js';
import { botReadOnlyTurnDecision, freezeBotReadOnlySessionPolicy } from '../core/bot-read-only-admission.js';
import { isGuestRestrictingPolicy } from '../core/guest-tool-policy.js';
import { getStrictOwnerOpenId } from '../bot-registry.js';
import { effectiveReadOnlyToolOptions } from '../core/read-only-tool-options.js';
import {
  decideLegacySourceMigration,
  lanePrincipalKey,
  parsePrincipalLaneBinding,
  parsePrincipalLaneSourceState,
  sourceSessionDisplayTarget,
} from '../core/principal-lane-routing.js';
import {
  materializePrincipalLaneWorktree,
  parsePrincipalLaneWorktreeProof,
  principalLaneWorktreeMaterializationId,
  readPrincipalLaneGitIdentity,
  type PrincipalLaneWorktreeMaterialization,
} from '../core/principal-lane-worktree.js';
import {
  PRINCIPAL_WORKSPACE_GROUP_KEY_VERSION,
  parsePrincipalWorkspaceGroup,
  parsePrincipalWorkspaceMember,
  principalWorkspaceGroupIdV2,
  type PrincipalWorkspaceGroup,
  type PrincipalWorkspaceMember,
} from '../core/principal-workspace-admission.js';
import { configuredCodexInstanceBot, newSessionCodexInstanceState, legacyCodexInstanceBinding, repairLegacyCodexInstanceBinding, type SessionCreationSource } from './codex-instance-pool.js';
import { isCodexServiceTierCliId } from './codex-service-tier.js';

/** Deserialize a durable session and migrate the removed backend spelling. */
function parseSessionRow(raw: string): Session {
  const session = JSON.parse(raw) as Session;
  if (typeof session.backendType === 'string' && session.backendType.trim().toLowerCase() === 'pty') {
    session.backendTypeMigratedFrom ??= 'pty';
  }
  const backendType = normalizeBackendType(session.backendType);
  if (backendType) session.backendType = backendType;
  return session;
}

import { botHomePath } from '../adapters/cli/read-isolation.js';
import { resolveCliRuntime, snapshotCliRuntime } from '../adapters/cli/runtime.js';
import type { HolderReason } from './session-store-copy.js';
import { knownBotAppIds } from './known-bot-app-ids.js';
import { nativeStatusRelayWitnessMatchesTarget } from '../core/native-status-relay-witness.js';
import { reapplyRetainedRecoveryCancellation } from './ordinary-turn-recovery.js';
import { reapplySilentNextStepRevocation, retireSilentNextStep } from '../core/silent-schedule-turns.js';
export type { HolderReason } from './session-store-copy.js';

let sessions: Map<string, Session> = new Map();
let loaded = false;
let currentAppId: string | undefined;
let migratedCodexInstanceConfig: string | undefined;
let repairedLegacyCodexBindings = false;
let resolveGroupDefaultModels: ((chatId: string) => Session['groupDefaultModels']) | undefined;
// Only the store-owning daemon process may bootstrap or mutate the SQLite store.
// Workers spawned from a NEWER dist by a still-running OLDER daemon must not
// bootstrap a .db while that daemon keeps writing JSON — the mixed upgrade
// window would fork the two representations.
let sqliteBootstrapAllowed = true;
let loadFailure: Error | undefined;

/**
 * The compatibility reader deliberately exposes an empty projection after a
 * read/parse failure. Destructive callers must use the strict API below so an
 * unreadable store cannot be mistaken for "there are no durable sessions".
 */
export class SessionStoreUnavailableError extends Error {
  override readonly name = 'SessionStoreUnavailableError';

  constructor(readonly loadError: Error) {
    super(`session store is unavailable: ${loadError.message}`);
  }
}

/** A nonblocking owned-store mutation could not acquire SQLite's write lock.
 * Callers may retry after yielding the event loop; no transaction or cache
 * mutation was published. */
export class SessionStoreBusyError extends Error {
  override readonly name = 'SessionStoreBusyError';
  readonly code = 'session_store_busy';

  constructor(readonly storeError: unknown) {
    super(`session store is busy: ${storeError instanceof Error ? storeError.message : String(storeError)}`);
  }
}


// Legacy fields from the removed「处理中」placeholder-card PATCH delivery. They
// no longer exist on `Session`, so no code path can produce them any more —
// only rows persisted before the removal carry them. Stripping happens ONCE,
// while importing those rows; every row the SQLite engine has ever written is
// clean by construction, so the write paths do not re-check.
const LEGACY_PENDING_CARD_FIELDS = ['pendingResponseCardId', 'pendingResponseCardState', 'lastPatchedResponseCardId'] as const;
function stripLegacyPendingCardFields(session: Record<string, unknown>): void {
  for (const f of LEGACY_PENDING_CARD_FIELDS) delete session[f];
}

// ─── SQLite engine ───────────────────────────────────────────────────────────
// Per-bot session rows live in `session-stores/<appId>/sessions.db`, one table,
// whole-row JSON column. The TS `Session` type stays the schema authority; the
// generated columns below only serve hot lookups.
//
// SQLite is the only engine the OWNING DAEMON ever writes. It imports its
// pre-SQLite `sessions-<appId>.json` once at first load and never writes JSON
// again.
//
// Cross-process readers and host writers open the `.db` or nothing. A leftover
// `sessions-<appId>.json` without a `.db` means the owning daemon still runs a
// pre-SQLite build: that store is `unmigrated` (existence only, never parsed)
// and every cross-process caller fails closed with a restart hint — see
// docs/design/2026-08-12-session-restage-store-first.md §3.3.
//
// The frozen JSON is deliberately never deleted: it is also the only artifact a
// downgrade to a pre-SQLite botmux can read, and it costs a few hundred KB.

type SqliteStatementLike = StatementLike;
type SqliteDatabaseLike = DatabaseSyncLike;

const SQLITE_BUSY_TIMEOUT_MS = 3000;
const SQLITE_NODE_VERSION_HINT = 'Node ≥ 22.13.0（23.x 需 ≥ 23.4.0）';

// Recovery receipts: written in the SAME transaction as the merge, so
// "this orphan's rows are already in the main file" becomes a durable fact
// instead of something re-derived from a replay whose observations are
// timing-dependent. Keyed by the orphan WAL's content digest.
const RECOVERY_RECEIPTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS import_recovery_receipts (
  orphan_digest TEXT PRIMARY KEY,
  merged_at TEXT NOT NULL,
  merged_rows INTEGER NOT NULL
);
`;

const NATIVE_P2P_ADMISSIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS native_p2p_admissions (
  message_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

const NATIVE_P2P_SETTLEMENTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS native_p2p_settlements (
  message_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  settled_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS native_p2p_chat_watermarks (
  owner_open_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  reset_generation INTEGER NOT NULL,
  chat_id TEXT NOT NULL,
  watermark_ms INTEGER NOT NULL,
  PRIMARY KEY(owner_open_id, epoch, reset_generation, chat_id)
);
CREATE TABLE IF NOT EXISTS native_p2p_chat_topic_baselines (
  owner_open_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  reset_generation INTEGER NOT NULL,
  chat_id TEXT NOT NULL,
  topic_baseline_ms INTEGER NOT NULL,
  PRIMARY KEY(owner_open_id, epoch, reset_generation, chat_id)
);
CREATE TABLE IF NOT EXISTS native_p2p_reset_generations (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  generation INTEGER NOT NULL
);
`;

const SESSIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  row TEXT NOT NULL,
  chat_id TEXT GENERATED ALWAYS AS (json_extract(row, '$.chatId')) VIRTUAL,
  root_message_id TEXT GENERATED ALWAYS AS (json_extract(row, '$.rootMessageId')) VIRTUAL,
  scope TEXT GENERATED ALWAYS AS (json_extract(row, '$.scope')) VIRTUAL
);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_root_message_id ON sessions(root_message_id, status);
CREATE INDEX IF NOT EXISTS idx_sessions_chat_scope ON sessions(chat_id, scope, status);
`;

/** Principal-lane sidecars are intentionally separate from the whole Session
 * JSON row. They provide one durable owner for lane indexes, workspace epochs,
 * quote provenance, and migration audits before the runtime routing feature is
 * enabled. CREATE IF NOT EXISTS is the migration: legacy stores remain fully
 * readable and keep their original single-principal behavior until an owner
 * identity passes the explicit migration gate. */
export const PRINCIPAL_LANE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS principal_lane_sources (
  source_session_id TEXT PRIMARY KEY,
  source_principal_key TEXT NOT NULL,
  canonical_cwd TEXT NOT NULL,
  workspace_epoch INTEGER NOT NULL CHECK(workspace_epoch >= 1),
  workspace_group_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  row TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS principal_lanes (
  lane_id TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  principal_key TEXT NOT NULL,
  routing_anchor TEXT NOT NULL,
  workspace_epoch INTEGER NOT NULL CHECK(workspace_epoch >= 1),
  phase TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  row TEXT NOT NULL,
  PRIMARY KEY(source_session_id, lane_id),
  UNIQUE(source_session_id, principal_key),
  UNIQUE(source_session_id, routing_anchor)
);
CREATE INDEX IF NOT EXISTS idx_principal_lanes_source
  ON principal_lanes(source_session_id, phase);
CREATE INDEX IF NOT EXISTS idx_principal_lanes_routing_anchor
  ON principal_lanes(routing_anchor, phase);
CREATE UNIQUE INDEX IF NOT EXISTS idx_principal_lanes_source_routing_anchor
  ON principal_lanes(source_session_id, routing_anchor);
CREATE TABLE IF NOT EXISTS principal_lane_worktrees (
  materialization_id TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  principal_key TEXT NOT NULL,
  workspace_epoch INTEGER NOT NULL CHECK(workspace_epoch >= 1),
  source_repo_root TEXT NOT NULL,
  source_git_common_dir TEXT NOT NULL,
  worktree_root TEXT NOT NULL UNIQUE,
  worktree_git_common_dir TEXT NOT NULL,
  working_dir TEXT NOT NULL UNIQUE,
  branch TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('ready', 'quarantined')),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  row TEXT NOT NULL,
  UNIQUE(source_session_id, lane_id),
  UNIQUE(source_session_id, principal_key)
);
CREATE INDEX IF NOT EXISTS idx_principal_lane_worktrees_source
  ON principal_lane_worktrees(source_session_id, phase);
CREATE TABLE IF NOT EXISTS principal_lane_aliases (
  source_session_id TEXT NOT NULL,
  alias_key TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  canonical_principal_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(source_session_id, alias_key)
);
CREATE INDEX IF NOT EXISTS idx_principal_lane_aliases_lane
  ON principal_lane_aliases(source_session_id, lane_id);
CREATE TABLE IF NOT EXISTS principal_lane_identity_audit (
  audit_id TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  lane_id TEXT,
  event TEXT NOT NULL CHECK(event IN ('created', 'upgraded', 'conflict')),
  from_principal_key TEXT,
  to_principal_key TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_principal_lane_identity_audit_source
  ON principal_lane_identity_audit(source_session_id, created_at);
CREATE TABLE IF NOT EXISTS principal_lane_identity_conflicts (
  conflict_id TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  left_alias_key TEXT NOT NULL,
  right_alias_key TEXT NOT NULL,
  left_lane_id TEXT NOT NULL,
  right_lane_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(source_session_id, left_alias_key, right_alias_key)
);
CREATE INDEX IF NOT EXISTS idx_principal_lane_identity_conflicts_aliases
  ON principal_lane_identity_conflicts(source_session_id, left_alias_key, right_alias_key);
CREATE TABLE IF NOT EXISTS message_provenance (
  message_id TEXT PRIMARY KEY,
  lark_app_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  display_root_id TEXT,
  source_session_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  principal_key TEXT NOT NULL,
  worker_generation INTEGER NOT NULL CHECK(worker_generation >= 1),
  direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
  trust_state TEXT NOT NULL CHECK(trust_state IN ('trusted', 'untrusted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_provenance_turn
  ON message_provenance(source_session_id, turn_id, worker_generation);
CREATE INDEX IF NOT EXISTS idx_message_provenance_gc
  ON message_provenance(updated_at, trust_state);
CREATE TABLE IF NOT EXISTS message_provenance_trust_fences (
  message_id TEXT PRIMARY KEY,
  lark_app_id TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  session_id TEXT,
  turn_id TEXT,
  worker_generation INTEGER,
  attempt_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS message_provenance_conflicts (
  audit_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('identity_conflict')),
  existing_identity TEXT NOT NULL,
  incoming_identity TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_provenance_conflicts_message
  ON message_provenance_conflicts(message_id, created_at);
CREATE TABLE IF NOT EXISTS principal_lane_migration_audit (
  audit_id TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  lark_app_id TEXT NOT NULL,
  principal_key TEXT,
  outcome TEXT NOT NULL CHECK(outcome IN ('bound', 'disabled')),
  evidence TEXT CHECK(evidence IN ('owner_union_id', 'same_app_owner_open_id')),
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_principal_lane_migration_source
  ON principal_lane_migration_audit(source_session_id, created_at);
CREATE TABLE IF NOT EXISTS principal_workspace_groups (
  group_id TEXT PRIMARY KEY,
  group_key_version INTEGER NOT NULL CHECK(group_key_version = 2),
  lark_app_id TEXT NOT NULL,
  canonical_cwd TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('active', 'closing', 'closed', 'quarantined')),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  last_lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(last_lease_generation >= 0),
  row TEXT NOT NULL,
  UNIQUE(group_key_version, lark_app_id, canonical_cwd)
);
CREATE TABLE IF NOT EXISTS principal_workspace_members (
  source_session_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  group_id TEXT NOT NULL,
  workspace_epoch INTEGER NOT NULL CHECK(workspace_epoch >= 1),
  membership_phase TEXT NOT NULL CHECK(membership_phase IN ('active', 'closing', 'closed', 'quarantined')),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  row TEXT NOT NULL,
  PRIMARY KEY(source_session_id, lane_id)
);
CREATE INDEX IF NOT EXISTS idx_principal_workspace_members_group
  ON principal_workspace_members(group_id, membership_phase);
CREATE TABLE IF NOT EXISTS principal_workspace_migration_audit (
  audit_id TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('created', 'migrated', 'conflict')),
  from_group_id TEXT,
  target_group_id TEXT,
  from_revision INTEGER,
  from_epoch INTEGER,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_principal_workspace_migration_source
  ON principal_workspace_migration_audit(source_session_id, created_at);
CREATE TABLE IF NOT EXISTS principal_workspace_member_conflicts (
  conflict_id TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  existing_identity TEXT,
  incoming_identity TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_principal_workspace_member_conflicts_source
  ON principal_workspace_member_conflicts(source_session_id, created_at);
CREATE TABLE IF NOT EXISTS principal_workspace_ticket_sequences (
  group_id TEXT PRIMARY KEY,
  last_sequence INTEGER NOT NULL CHECK(last_sequence >= 0 AND last_sequence <= 9007199254740991),
  revision INTEGER NOT NULL CHECK(revision >= 1 AND revision <= 9007199254740991),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  row TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS principal_workspace_tickets (
  ticket_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence >= 1 AND sequence <= 9007199254740991),
  source_session_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  workspace_epoch INTEGER NOT NULL CHECK(workspace_epoch >= 1),
  turn_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued', 'attempting', 'completed', 'cancelled', 'unknown')),
  revision INTEGER NOT NULL CHECK(revision >= 1 AND revision <= 9007199254740991),
  namespace_version INTEGER NOT NULL CHECK(namespace_version = 1),
  namespace TEXT NOT NULL,
  record_version INTEGER NOT NULL CHECK(record_version = 1),
  record_id TEXT NOT NULL,
  payload_encoding TEXT NOT NULL CHECK(payload_encoding = 'canonical-json-utf8-base64'),
  payload_hash TEXT NOT NULL,
  exact_file_length INTEGER NOT NULL CHECK(exact_file_length >= 1 AND exact_file_length <= 2097152),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  row TEXT NOT NULL,
  UNIQUE(group_id, sequence),
  UNIQUE(source_session_id, lane_id, session_id, turn_id),
  UNIQUE(namespace_version, namespace, record_version, record_id)
);
CREATE INDEX IF NOT EXISTS idx_principal_workspace_tickets_group_fifo
  ON principal_workspace_tickets(group_id, status, sequence);
CREATE INDEX IF NOT EXISTS idx_principal_workspace_tickets_namespace
  ON principal_workspace_tickets(namespace_version, namespace, sequence);
CREATE TABLE IF NOT EXISTS principal_workspace_ticket_audit (
  audit_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  ticket_id TEXT,
  source_session_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN (
    'enqueued', 'turn_record_conflict', 'record_ticket_conflict',
    'ticket_id_collision', 'ticket_row_corruption', 'sequence_corruption',
    'counter_corruption'
  )),
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_principal_workspace_ticket_audit_ticket
  ON principal_workspace_ticket_audit(ticket_id, event, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_principal_workspace_ticket_audit_enqueued
  ON principal_workspace_ticket_audit(ticket_id) WHERE event = 'enqueued';
CREATE INDEX IF NOT EXISTS idx_principal_workspace_ticket_audit_group
  ON principal_workspace_ticket_audit(group_id, event, created_at);
`;

/** Per-bot occupancy (grain directory). v1 uses a single `bot` row; the
 *  primary key is `scope` so a later per-session grain can add
 *  `session:<id>` without a migration that excludes that shape. */
export const OCCUPANCY_SCOPE_BOT = 'bot';
/** Lease TTL. Shares the descriptor-heartbeat staleness window so the two
 *  ownership signals (lease, heartbeat fallback) lapse on one schedule. */
export const OCCUPANCY_LEASE_MS = DAEMON_HEARTBEAT_STALE_MS;

const OCCUPANCY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS occupancy (
  scope TEXT PRIMARY KEY,
  owner_pid INTEGER NOT NULL,
  boot_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL
);
`;

export type OccupancyHolder = {
  bootId: string;
  pid: number;
};

export type OccupancyLease = {
  scope: string;
  ownerPid: number;
  bootId: string;
  leaseUntil: number;
};

/** Identity used by the owning daemon to claim/renew/release occupancy.
 *  Set by `init()`; `owner: false` never claims. */
let occupancyHolder: OccupancyHolder | undefined;

let sqliteForcedUnavailable = false;
/** Simulate a runtime without a SQLite engine. The real probe lives in
 *  sqlite-compat (Node: node:sqlite / Bun: bun:sqlite); tests flip this
 *  because createRequire bypasses the vitest module graph. */
export function __testOnly_setSqliteUnavailable(unavailable: boolean): void {
  sqliteForcedUnavailable = unavailable;
}

/** SQLite engine cannot be loaded but a SQLite store exists (or must be
 *  created). Distinct class so best-effort scan loops can rethrow it instead
 *  of degrading a capability failure into "file skipped". A corrupt .db is
 *  NOT this error — that is a regular open failure the scan may skip. */
export class SessionStoreSqliteUnavailableError extends Error {
  override readonly name = 'SessionStoreSqliteUnavailableError';
}


function sqliteUnavailableMessage(context: string): string {
  return `${context}需要 SQLite 引擎（Node 的 node:sqlite 或 Bun 的 bun:sqlite），但当前运行时不可用。Node 请升级到 ${SQLITE_NODE_VERSION_HINT}；编译版请使用支持 bun:sqlite 的 Bun。当前 runtime: ${process.version}。`;
}

function requireSqliteEngine(context: string): void {
  if (sqliteForcedUnavailable || !sqliteEngineAvailable()) {
    throw new SessionStoreSqliteUnavailableError(sqliteUnavailableMessage(context));
  }
}

/** Startup capability gate for the daemon. package.json engines is only
 *  `node: >=22` (npm WARNS on mismatch; bun binaries use bun:sqlite). This
 *  probe is the real gate: fail fast with an actionable message instead of
 *  failing later on the first store touch. */
export function assertSqliteSupported(): void {
  requireSqliteEngine('botmux 会话存储（SQLite 引擎）');
}

/** Open the store the daemon owns for read-write use (WAL + NORMAL +
 *  busy_timeout, schema ensured). Durability matches the previous JSON
 *  tmp+rename (no fsync) — deliberately not upgraded in this step. */
function openDbForOwnStore(path: string): SqliteDatabaseLike {
  requireSqliteEngine(`会话存储 ${basename(path)} `);
  const db = openDatabaseSyncOrThrow(path);
  // Neither engine validates the file in the constructor. `busy_timeout` is
  // connection-level and touches no page either; the first statement that can
  // reject a corrupt file is `journal_mode` below — still inside this helper.
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(SESSIONS_SCHEMA_SQL);
  db.exec(NATIVE_P2P_ADMISSIONS_SCHEMA_SQL);
  db.exec(NATIVE_P2P_SETTLEMENTS_SCHEMA_SQL);
  db.exec(PRINCIPAL_LANE_SCHEMA_SQL);
  ensurePrincipalLaneWorktreeCommonDirColumns(db);
  ensureMessageProvenanceTrustFenceIdentityColumns(db);
  db.exec(OCCUPANCY_SCHEMA_SQL);
  return guardSessionDirectoryWrites(db);
}

/** `0d6ab50d1` could create this sidecar before the common-dir proof columns
 * existed. SQLite cannot add NOT NULL columns to a populated table without a
 * fabricated default, so upgrades add nullable columns and deliberately leave
 * old rows NULL. The parser rejects those rows; only a fresh materialization
 * can publish usable proof. */
function ensurePrincipalLaneWorktreeCommonDirColumns(db: SqliteDatabaseLike): void {
  const columns = db.prepare('PRAGMA table_info(principal_lane_worktrees)').all() as Array<{
    name: string;
  }>;
  const names = new Set(columns.map(column => column.name));
  const addIfMissing = (name: string) => {
    if (names.has(name)) return;
    try { db.exec(`ALTER TABLE principal_lane_worktrees ADD COLUMN ${name} TEXT;`); }
    catch (error) {
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) {
        throw error;
      }
    }
  };
  addIfMissing('source_git_common_dir');
  addIfMissing('worktree_git_common_dir');
}

/** Older staged stores created provenance fences before an exact dispatch
 * identity/token was part of the schema. Leave legacy rows NULL so they remain
 * permanently fail-closed; only a fresh begin attempt may create a releasable
 * fence. */
function ensureMessageProvenanceTrustFenceIdentityColumns(db: SqliteDatabaseLike): void {
  const columns = db.prepare('PRAGMA table_info(message_provenance_trust_fences)').all() as Array<{
    name: string;
  }>;
  const names = new Set(columns.map(column => column.name));
  const addIfMissing = (name: string, type: string) => {
    if (names.has(name)) return;
    try { db.exec(`ALTER TABLE message_provenance_trust_fences ADD COLUMN ${name} ${type};`); }
    catch (error) {
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) {
        throw error;
      }
    }
  };
  addIfMissing('session_id', 'TEXT');
  addIfMissing('turn_id', 'TEXT');
  addIfMissing('worker_generation', 'INTEGER');
  addIfMissing('attempt_id', 'TEXT');
}

/** Open a store for reading. Workers use a read-only handle on their daemon's
 *  store. Other readers start with a read-write handle for WAL recovery after
 *  a crash and fall back to a read-only handle for sandbox mounts. Callers
 *  must only SELECT. */
function openDbForRead(path: string, readOnly = false): SqliteDatabaseLike {
  requireSqliteEngine(`会话存储 ${basename(path)} `);
  // A read-write open CREATES a missing file. An empty store planted here
  // would make the owning daemon's `existsSync(db)` import gate skip the
  // one-shot JSON import and silently discard every pre-SQLite row, so a
  // reader must refuse an absent store outright (scan loops skip it).
  if (!existsSync(path)) throw new Error(`session store ${path} does not exist`);
  let db: SqliteDatabaseLike;
  try {
    db = openDatabaseSyncOrThrow(path, { readOnly });
  } catch (error) {
    if (readOnly) throw error;
    db = openDatabaseSyncOrThrow(path, { readOnly: true });
  }
  // NOT a validation point: `busy_timeout` is connection-level and touches no
  // page, so a corrupt file survives it — this helper RETURNS A HANDLE for one.
  // The read path's validation happens at the caller's first page-touching
  // statement (the SELECT), which the scan loops treat as a skippable store.
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
  return db;
}

interface OwnSqliteStore {
  db: SqliteDatabaseLike;
  selectRow: SqliteStatementLike;
  selectAll: SqliteStatementLike;
  selectActive: SqliteStatementLike;
  updateExact: SqliteStatementLike;
  insertNew: SqliteStatementLike;
}
type SqliteReadStore = Pick<OwnSqliteStore, 'db'>;
let ownStore: OwnSqliteStore | undefined;

/** Lock/busy contention is retryable. Swallowing it into loadFailure would let
 *  the daemon start with an empty cache while the durable store is healthy. */
function isTransientStoreContentionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY|SQLITE_LOCKED|file-lock timeout/i.test(message);
}

function isMissingSessionsTableError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /no such table: sessions\b/i.test(message);
}

/** Whether a `sessions.db` missing the `sessions` table is the recognized
 *  contract-only shape that SessionContractStore creates first (controller-first
 *  startup). A renamed/backed-up `sessions` table (half-finished migration), an
 *  extra user object, or any unknown schema is NOT contract-only: the worker
 *  must keep failing closed instead of reading a possibly non-empty store as
 *  empty. Classification failure also fails closed. */
function isRecognizedContractOnlyStore(path: string): boolean {
  let db: SqliteDatabaseLike | undefined;
  try {
    db = openDbForRead(path, true);
    return isContractOnlyDatabase(db);
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* connection already gone */ }
  }
}

/** Run one owned-row write transaction, optionally borrowing busy_timeout=0.
 *
 * BEGIN intentionally sits outside the transaction-body try/finally: when
 * BEGIN itself fails there is no transaction to roll back, so the original
 * SQLITE_BUSY error cannot be hidden by a spurious ROLLBACK failure.
 */
function runOwnedWriteTransaction<T>(
  store: OwnSqliteStore,
  nonblocking: boolean,
  operation: () => T,
): T {
  return withChatSessionCreationTransactionSync(() => {
    if (nonblocking) store.db.exec('PRAGMA busy_timeout = 0;');
    try {
      let committed = false;
      store.db.exec('BEGIN IMMEDIATE');
      try {
        const result = operation();
        store.db.exec('COMMIT');
        committed = true;
        return result;
      } finally {
        if (!committed) {
          try { store.db.exec('ROLLBACK'); } catch { /* transaction already ended */ }
        }
      }
    } catch (error) {
      if (nonblocking && isTransientStoreContentionError(error)) {
        throw new SessionStoreBusyError(error);
      }
      throw error;
    } finally {
      if (nonblocking) store.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    }
  }, nonblocking ? { maxWaitMs: 0 } : undefined);
}

function attachOwnStore(path: string): OwnSqliteStore {
  const db = openDbForOwnStore(path);
  ownStore = {
    db,
    selectRow: db.prepare('SELECT row FROM sessions WHERE session_id = ?'),
    selectAll: db.prepare('SELECT session_id, row FROM sessions'),
    selectActive: db.prepare('SELECT session_id, row FROM sessions WHERE status = ?'),
    updateExact: db.prepare('UPDATE sessions SET status = ?, row = ? WHERE session_id = ? AND row = ?'),
    insertNew: db.prepare('INSERT INTO sessions (session_id, status, row) VALUES (?, ?, ?) ON CONFLICT(session_id) DO NOTHING'),
  };
  return ownStore;
}

function readOccupancyInTxn(db: SqliteDatabaseLike): OccupancyLease | undefined {
  try {
    const hit = db.prepare(
      'SELECT scope, owner_pid, boot_id, lease_until FROM occupancy WHERE scope = ?',
    ).get(OCCUPANCY_SCOPE_BOT) as { scope: string; owner_pid: number; boot_id: string; lease_until: number } | undefined;
    if (!hit) return undefined;
    return {
      scope: hit.scope,
      ownerPid: Number(hit.owner_pid),
      bootId: String(hit.boot_id),
      leaseUntil: Number(hit.lease_until),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/no such table/i.test(message)) return undefined;
    throw err;
  }
}

/** True when a lease row is present and still inside its TTL.
 *  Daemon claim/takeover uses this (unexpired AND owner alive). Host writers
 *  use {@link hostOccupancyLeaseHeld} instead. */
export function occupancyLeaseIsActive(
  lease: OccupancyLease | undefined,
  now: number = Date.now(),
): boolean {
  return !!lease && lease.leaseUntil > now;
}

/** Host-side lease: unexpired OR the owner pid is still alive.
 *  Fail-closed — a wedged process whose TTL lapsed still blocks offline writes.
 *  PID reuse can false-positive (host cannot close until the next TTL); a
 *  start-identity column is C-13 and not in this PR. */
export function hostOccupancyLeaseHeld(
  lease: OccupancyLease | undefined,
  now: number = Date.now(),
): boolean {
  return !!lease && (lease.leaseUntil > now || processAlive(lease.ownerPid));
}

// EPERM: the process exists but is not ours to signal — still alive.
const processAlive = pidExistsEpermAlive;

export type OccupancyClaimResult =
  /** This process holds the lease (claimed, taken over, or renewed). */
  | 'held'
  /** Another live boot holds it; the row was left untouched. */
  | 'displaced'
  /** No attached own store (not the owner, or the load failed). */
  | 'unavailable';

/**
 * Take or extend the bot-scope lease for `holder` inside the caller's write
 * transaction. A foreign row is taken over only once it has expired or its
 * owner process is gone; a live foreign lease is never overwritten, so an
 * overlapping predecessor (restart before its teardown finished) keeps
 * ownership until it releases or lapses. Claim and renew are the same
 * statement: a process that lost its lease re-acquires it on the next tick
 * instead of running unowned for the rest of its life.
 */
function claimOccupancyInTxn(
  db: SqliteDatabaseLike,
  holder: OccupancyHolder,
  now: number,
): 'held' | 'displaced' {
  const current = readOccupancyInTxn(db);
  if (current
      && current.bootId !== holder.bootId
      && current.ownerPid !== holder.pid
      && occupancyLeaseIsActive(current, now)
      && processAlive(current.ownerPid)) {
    return 'displaced';
  }
  db.prepare(
    'INSERT INTO occupancy (scope, owner_pid, boot_id, lease_until) VALUES (?, ?, ?, ?) '
    + 'ON CONFLICT(scope) DO UPDATE SET owner_pid = excluded.owner_pid, '
    + 'boot_id = excluded.boot_id, lease_until = excluded.lease_until',
  ).run(OCCUPANCY_SCOPE_BOT, holder.pid, holder.bootId, now + OCCUPANCY_LEASE_MS);
  return 'held';
}

/** Runs inside load()'s snapshot transaction. A failed claim must not turn a
 *  loadable store into a boot failure (a read-only store served reads before
 *  occupancy existed): log it, let the snapshot commit, and leave the retry
 *  to the heartbeat tick's claimOccupancyLease. */
function claimOccupancyOnLoad(db: SqliteDatabaseLike, now: number): void {
  if (!sqliteBootstrapAllowed || !occupancyHolder) return;
  try {
    if (claimOccupancyInTxn(db, occupancyHolder, now) === 'displaced') {
      logger.warn(
        `Session store ${getDbPath()} occupancy is held by another live daemon boot; `
        + 'this process starts without the lease and retries on its heartbeat',
      );
    }
  } catch (err) {
    logger.error(`Failed to claim session store occupancy on load: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function holderFromLease(lease: OccupancyLease | undefined, now: number): HolderReason | undefined {
  return hostOccupancyLeaseHeld(lease, now) ? 'lease' : undefined;
}

/** Point-read the bot-scope lease. Missing .db or pre-occupancy DBs → undefined. */
export function readOccupancyLease(
  larkAppId: string,
  dataDir: string = config.session.dataDir,
): OccupancyLease | undefined {
  const dbPath = storeDbPath(larkAppId, dataDir);
  if (!existsSync(dbPath)) return undefined;
  const db = openDbForRead(dbPath);
  try {
    return readOccupancyInTxn(db);
  } finally {
    db.close();
  }
}

/** Claim or extend this process's lease (daemon heartbeat tick, and once right
 *  after the first load). Takeover rules: see claimOccupancyInTxn. */
export function claimOccupancyLease(opts: { bootId: string; pid: number; now?: number }): OccupancyClaimResult {
  if (!ownStore || loadFailure || !sqliteBootstrapAllowed) return 'unavailable';
  const db = ownStore.db;
  const now = opts.now ?? Date.now();
  let committed = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = claimOccupancyInTxn(db, { bootId: opts.bootId, pid: opts.pid }, now);
    db.exec('COMMIT');
    committed = true;
    return result;
  } finally {
    if (!committed) { try { db.exec('ROLLBACK'); } catch { /* txn already gone */ } }
  }
}

/** Drop this process's lease. Other holders are left untouched. */
export function releaseOccupancyLease(opts: { bootId: string }): boolean {
  if (!ownStore) return false;
  const result = ownStore.db.prepare(
    'DELETE FROM occupancy WHERE scope = ? AND boot_id = ?',
  ).run(OCCUPANCY_SCOPE_BOT, opts.bootId);
  return Number(result.changes) > 0;
}

function sessionStatusText(value: unknown): string {
  const status = (value as { status?: unknown } | null | undefined)?.status;
  return typeof status === 'string' ? status : '';
}

let testOnlyBeforeRowPersist: ((sessionId: string) => void) | undefined;
let testOnlyBeforeExecutionCapacityCommit: (() => void) | undefined;
let testOnlyAfterChatCreationFence: ((sessionId: string) => void) | undefined;
let testOnlyBeforePrincipalLaneCreateTransaction: (() => void) | undefined;
let testOnlyBeforePrincipalLaneWorktreeCommit: (() => void) | undefined;
let testOnlyAfterPrincipalLaneWorktreeCommit: (() => void) | undefined;
/** Failure injection for the SQLite row write (the JSON engine was injectable
 *  through a node:fs mock; the sqlite-compat handle bypasses node:fs). */
export function __testOnly_setBeforeRowPersist(hook: ((sessionId: string) => void) | undefined): void {
  testOnlyBeforeRowPersist = hook;
}

/** Failure injection after all capacity/session writes but before their shared
 * SQLite COMMIT. Production code never assigns this hook. */
export function __testOnly_setBeforeExecutionCapacityCommit(hook: (() => void) | undefined): void {
  testOnlyBeforeExecutionCapacityCommit = hook;
}

/** Runs after the fenced row write and before any outer transaction commits. */
export function __testOnly_setAfterChatCreationFence(hook: ((sessionId: string) => void) | undefined): void {
  testOnlyAfterChatCreationFence = hook;
}

/** Failure/race injection between the authority snapshot and the write
 * transaction. Production code never assigns this hook. */
export function __testOnly_setBeforePrincipalLaneCreateTransaction(
  hook: (() => void) | undefined,
): void {
  testOnlyBeforePrincipalLaneCreateTransaction = hook;
}

export function __testOnly_setBeforePrincipalLaneWorktreeCommit(
  hook: (() => void) | undefined,
): void {
  testOnlyBeforePrincipalLaneWorktreeCommit = hook;
}

export function __testOnly_setAfterPrincipalLaneWorktreeCommit(
  hook: (() => void) | undefined,
): void {
  testOnlyAfterPrincipalLaneWorktreeCommit = hook;
}

// ─── Store resolution (SQLite only for cross-process readers) ────────────────

type StoreFileRef = {
  appId: string;
  path: string;
  readOnly?: true;
};

export type StorePresence = 'ready' | 'unmigrated' | 'absent';

export class SessionStoreUnmigratedError extends Error {
  override readonly name = 'SessionStoreUnmigratedError';
}

/** Per-bot SQLite stores live in their OWN directory
 *  (`session-stores/<appId>/sessions.db`), not as flat sibling files: the CLI
 *  file sandbox must bind the store as a DIRECTORY. A single-file bwrap bind
 *  pins the inode mounted at spawn, and SQLite deletes/recreates -wal/-shm
 *  when the last connection closes — a persistent pane surviving a daemon
 *  restart would keep reading the dead WAL forever (or a corrupt hybrid once
 *  checkpoints recycle it). Directory binds resolve names live, so the pane
 *  always sees the current sidecars. */
const PER_BOT_STORE_DIRNAME = 'session-stores';

export function sessionStoreSqliteDir(appId: string, dataDir: string = config.session.dataDir): string {
  return join(dataDir, PER_BOT_STORE_DIRNAME, appId);
}

function storeDbPath(appId: string, dataDir: string): string {
  return join(sessionStoreSqliteDir(appId, dataDir), 'sessions.db');
}

/** The pre-SQLite file for a store: the daemon's one-shot import source, and
 *  the unmigrated existence probe (never parsed by cross-process readers). */
function storeJsonFileName(appId: string): string {
  return `sessions-${appId}.json`;
}

export function classifyStorePresence(appId: string, dataDir: string): StorePresence {
  if (existsSync(storeDbPath(appId, dataDir))) return 'ready';
  if (existsSync(join(dataDir, storeJsonFileName(appId)))) return 'unmigrated';
  return 'absent';
}

/** Per-store rule for every cross-process reader: the .db, or nothing. */
function resolveStoreFile(appId: string, dataDir: string): StoreFileRef | undefined {
  const dbPath = storeDbPath(appId, dataDir);
  if (existsSync(dbPath)) return { appId, path: dbPath };
  return undefined;
}

function resolveWorkerStore(appId: string): StoreFileRef | undefined {
  const dataDir = config.session.dataDir;
  const ref = resolveStoreFile(appId, dataDir);
  if (!ref) {
    if (classifyStorePresence(appId, dataDir) === 'unmigrated') {
      throw new SessionStoreUnmigratedError(
        `会话库尚未迁移到 SQLite（${storeJsonFileName(appId)} 仍在，sessions.db 不存在）`,
      );
    }
    return undefined;
  }
  const orphaned = orphanedImportSidecars(ref.path);
  if (orphaned.length > 0) {
    throw new Error(
      `session store ${ref.path} has orphaned import sidecars (${orphaned.join(', ')}); `
      + 'a non-owning process may not recover it',
    );
  }
  return { ...ref, readOnly: true };
}

/** App ids whose `sessions-<id>.json` exists and whose `.db` does not.
 *  Existence only — the JSON is never parsed. */
export function listUnmigratedAppIds(dataDir: string, opts: { strict?: boolean } = {}): string[] {
  let names: string[] = [];
  try { names = readdirSync(dataDir); } catch (error) { if (opts.strict) throw error; return []; }
  const ids: string[] = [];
  for (const name of names) {
    if (!name.startsWith('sessions-') || !name.endsWith('.json')) continue;
    const appId = name.slice('sessions-'.length, -'.json'.length);
    if (appId && classifyStorePresence(appId, dataDir) === 'unmigrated') ids.push(appId);
  }
  return ids;
}

/** One ref per SQLite store identity. `strict` lists every peer directory so
 *  unreadable directories and unresolved links cannot silently narrow the
 *  inventory. A readable peer with no database is still legitimately absent,
 *  and so is a non-directory entry (e.g. a Finder `.DS_Store`): it cannot hold
 *  a store, so it must not fail every strict inventory on the machine. */
function listStoreRefs(dataDir: string, opts: { strict?: boolean } = {}): StoreFileRef[] {
  const names = readdirSync(dataDir);
  const refs: StoreFileRef[] = [];
  if (names.includes(PER_BOT_STORE_DIRNAME)) {
    let appIds: string[] = [];
    try {
      appIds = readdirSync(join(dataDir, PER_BOT_STORE_DIRNAME));
    } catch (err) {
      if (opts.strict) throw err;
    }
    for (const appId of appIds) {
      const dbPath = storeDbPath(appId, dataDir);
      let present: boolean;
      if (opts.strict) {
        let entries: string[];
        try {
          entries = readdirSync(dirname(dbPath));
        } catch (err) {
          // ENOTDIR = the entry (or what its link resolves to) is a plain file.
          // A dangling link (ENOENT) or an unsearchable dir (EACCES) still throws.
          if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
          throw err;
        }
        present = entries.includes(basename(dbPath));
      } else {
        present = existsSync(dbPath);
      }
      if (present) refs.push({ appId, path: dbPath });
    }
  }
  return refs;
}

/** All [key, value] entries of one store. Throws on an unreadable store;
 *  callers decide skip-vs-propagate (capability errors always propagate). */
function readStoreEntries(ref: StoreFileRef, strict = false): [string, Session][] {
  const db = openDbForRead(ref.path, ref.readOnly);
  try {
    const rows = db.prepare('SELECT session_id, row FROM sessions').all() as { session_id: string; row: string }[];
    const entries: [string, Session][] = [];
    for (const r of rows) {
      try { entries.push([r.session_id, parseSessionRow(r.row)]); }
      catch (error) { if (strict) throw error; /* display readers skip unparseable rows */ }
    }
    return entries;
  } finally {
    db.close();
  }
}

/** Point-read one key from one store. Throws on an unreadable store. */
function readStoreRowByKey(ref: StoreFileRef, sessionId: string): Session | undefined {
  // The daemon's hot freshness reads hit its own store — reuse the attached
  // connection instead of opening one per call.
  if (ownStore && loaded && ref.appId === currentAppId && ref.path === getDbPath()) {
    const hit = ownStore.selectRow.get(sessionId) as { row: string } | undefined;
    return hit ? parseSessionRow(hit.row) : undefined;
  }
  const db = openDbForRead(ref.path, ref.readOnly);
  try {
    const hit = db.prepare('SELECT row FROM sessions WHERE session_id = ?').get(sessionId) as { row: string } | undefined;
    return hit ? parseSessionRow(hit.row) : undefined;
  } finally {
    db.close();
  }
}

/** Rows (active OR closed) of every store whose root_message_id is in the set,
 *  in one IN-scan per store. Unlike findActiveSessionsByRoot this keeps closed
 *  rows (the dispatch task tree renders a ⚫ closed node) and batches all roots
 *  so N roots cost one scan per store, not N — and never parses unrelated rows
 *  the way loadAllSessionsSnapshot does. Best-effort: an unreadable store is
 *  skipped, but a missing SQLite engine still throws. */
export function readSessionsByRoots(
  rootMessageIds: ReadonlySet<string>,
  options: { dataDir?: string } = {},
): Session[] {
  const roots = [...rootMessageIds].filter(id => typeof id === 'string' && id.length > 0);
  if (roots.length === 0) return [];
  const rootSet = new Set(roots);
  const dataDir = options.dataDir ?? config.session.dataDir;
  const out: Session[] = [];
  const seen = new Set<string>();
  // This app's live in-memory rows are freshest than its store (closed rows are
  // evicted from memory, so they come only from disk below).
  load();
  for (const session of sessions.values()) {
    if (session.rootMessageId && rootSet.has(session.rootMessageId) && !seen.has(session.sessionId)) {
      // readOwnStoreAllRows only JSON.parses rows (no column backfill), so a
      // live row missing the copy must inherit this process's own app id. This
      // branch wins the dedup, so without it it would mask the corrected disk
      // value. Project a copy: a read API must not mutate the live registry row.
      seen.add(session.sessionId);
      out.push(session.larkAppId ? session : { ...session, larkAppId: currentAppId });
    }
  }
  let refs: StoreFileRef[];
  try {
    refs = listStoreRefs(dataDir);
  } catch {
    return out;
  }
  const CHUNK = 400; // stay well under SQLite's bound-parameter limit
  for (const ref of refs) {
    for (let start = 0; start < roots.length; start += CHUNK) {
      const batch = roots.slice(start, start + CHUNK);
      let rows: { row: string }[];
      try {
        const db = openDbForRead(ref.path);
        try {
          const placeholders = batch.map(() => '?').join(',');
          rows = db.prepare(`SELECT row FROM sessions WHERE root_message_id IN (${placeholders})`).all(...batch) as { row: string }[];
        } finally {
          db.close();
        }
      } catch (err) {
        if (err instanceof SessionStoreSqliteUnavailableError) throw err;
        continue; /* absent/old-schema/unreadable store → skip for this view */
      }
      for (const r of rows) {
        try {
          const session = parseSessionRow(r.row);
          if (session && typeof session === 'object' && typeof session.sessionId === 'string'
            && !seen.has(session.sessionId)) {
            // Backfill the owning bot from the store directory, exactly like
            // loadAllSessionsSnapshot's readInto: rows written before the
            // column copy existed omit larkAppId, and the task tree matches
            // child sessions by it (a missing value drops a cross-bot closed
            // child back to dispatched/running). No repairMissingChatScope
            // here: it only repairs chat-scope rows (rootMessageId === chatId),
            // these are always thread rows, and the task tree never reads scope.
            if (!session.larkAppId) session.larkAppId = ref.appId;
            seen.add(session.sessionId);
            out.push(session);
          }
        } catch { /* skip malformed row */ }
      }
    }
  }
  return out;
}

/** The active rows of one store, optionally narrowed by an indexed hint. */
function readStoreActiveRows(
  ref: StoreFileRef,
  hint?: { rootMessageId?: string; chatScopeChatId?: string; threadScopeChatId?: string },
  opts: { strict?: boolean } = {},
): Session[] {
  const db = openDbForRead(ref.path);
  try {
    let sql = "SELECT row FROM sessions WHERE status = 'active'";
    const params: unknown[] = [];
    if (hint?.rootMessageId !== undefined) {
      sql += ' AND root_message_id = ?';
      params.push(hint.rootMessageId);
    }
    if (hint?.chatScopeChatId !== undefined) {
      sql += " AND chat_id = ? AND scope = 'chat'";
      params.push(hint.chatScopeChatId);
    }
    if (hint?.threadScopeChatId !== undefined) {
      sql += " AND chat_id = ? AND (scope IS NULL OR scope <> 'chat')";
      params.push(hint.threadScopeChatId);
    }
    const rows = db.prepare(sql).all(...params) as { row: string }[];
    const out: Session[] = [];
    for (const r of rows) {
      try {
        const session = parseSessionRow(r.row);
        if (!session || typeof session !== 'object' || typeof session.sessionId !== 'string') {
          throw new Error('invalid session object');
        }
        out.push(session);
      } catch (err) {
        if (opts.strict) {
          throw new Error(`malformed active session row in ${ref.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    return out;
  } finally {
    db.close();
  }
}

/** The active row no longer has the lineage/ownership sampled by the caller. */
export class RemoteLineageOwnershipError extends Error {
  override readonly name = 'RemoteLineageOwnershipError';
}

export type RemoteDurableOwner = {
  pid: number | null;
  larkAppId: string | null;
  backendType: string | null;
};

export type ActiveRemoteShutdownSnapshot = {
  sessionId: string;
  taskId: string | null;
  owner: RemoteDurableOwner;
};

export type ActiveRemoteLineageBatchUpdate = ActiveRemoteShutdownSnapshot & {
  targetTaskId: string | null;
  expectedCurrentTaskIds: readonly (string | null)[];
};

export type RemoteLineageBatchFailureStage =
  | 'prewrite_ownership'
  | 'prewrite_io'
  | 'postrename_ambiguity';

export class RemoteLineageBatchError extends Error {
  override readonly name = 'RemoteLineageBatchError';

  constructor(
    readonly stage: RemoteLineageBatchFailureStage,
    readonly sessionIds: readonly string[],
    message: string,
  ) {
    super(message);
  }
}

function remoteDurableOwner(session: Session): RemoteDurableOwner {
  return {
    pid: session.pid ?? null,
    larkAppId: session.larkAppId ?? null,
    backendType: session.backendType ?? null,
  };
}

function remoteOwnersEqual(left: RemoteDurableOwner, right: RemoteDurableOwner): boolean {
  return left.pid === right.pid
    && left.larkAppId === right.larkAppId
    && left.backendType === right.backendType;
}

/**
 * Initialise session store for a specific bot.
 * Sessions are stored in `session-stores/{appId}/sessions.db`.
 *
 * `owner: false` marks a non-owning process (worker). It reads committed rows
 * from the daemon's SQLite store. Only the owner may bootstrap or mutate it.
 */
export function init(appId: string, opts: {
  owner?: boolean;
  occupancy?: OccupancyHolder;
  groupDefaultModels?: (chatId: string) => Session['groupDefaultModels'];
} = {}): void {
  if (!appId) throw new Error('session store init(appId) requires a non-empty appId');
  migratedCodexInstanceConfig = undefined;
  repairedLegacyCodexBindings = false;
  currentAppId = appId;
  resolveGroupDefaultModels = opts.groupDefaultModels;
  sqliteBootstrapAllowed = opts.owner !== false;
  loaded = false;
  sessions = new Map();
  loadFailure = undefined;
  occupancyHolder = sqliteBootstrapAllowed ? opts.occupancy : undefined;
  if (ownStore) {
    try { ownStore.db.close(); } catch { /* already closed */ }
    ownStore = undefined;
  }
}

function requireCurrentAppId(): string {
  if (!currentAppId) {
    throw new Error('session store is not initialized; init(appId) is required');
  }
  return currentAppId;
}

/** Pre-SQLite JSON file for this store — the one-shot import source. */
function getImportJsonPath(): string {
  return join(config.session.dataDir, storeJsonFileName(requireCurrentAppId()));
}

function getDbPath(): string {
  return storeDbPath(requireCurrentAppId(), config.session.dataDir);
}

// Direct terminal submissions have no delivery marker. If SQLite rejects a
// revocation, retain the bounded reply IDs independently of SQLite readback.
function nextStepRevocationPath(sessionId: string): string {
  return join(dirname(getDbPath()), `next-step-${createHash('sha256').update(sessionId).digest('hex')}.revoked`);
}

export function saveNextStepRevocations(session: Session): void {
  if (!session.nextStepRevocations || session.status !== 'active' || !sqliteBootstrapAllowed || !currentAppId
    || (session.larkAppId && session.larkAppId !== currentAppId)) return;
  try {
    // A second failed write may carry a snapshot older than the first failure.
    // During load failure there is no in-memory store to merge it with.
    recoverNextStepRevocation(session);
    atomicWriteFileSync(nextStepRevocationPath(session.sessionId), JSON.stringify(session.nextStepRevocations),
      { durable: true, followTargetSymlink: false, mode: 0o600 });
  } catch (error) {
    logger.warn(`Failed to save next step revocation: ${String(error)}`);
  }
}

function recoverNextStepRevocation(session: Session): void {
  if (session.status !== 'active') return;
  try {
    const path = nextStepRevocationPath(session.sessionId);
    if (!existsSync(path)) return;
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (!Number.isSafeInteger(saved?.revision) || !Array.isArray(saved.replyIds)
      || !saved.replyIds.every((id: unknown) => typeof id === 'string')) throw new Error('invalid next step revocations');
    reapplySilentNextStepRevocation(session, saved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      retireSilentNextStep(session, session.silentScheduleNextStep?.replyTurnId ?? session.lastTurn?.turnId);
    }
  }
}

function ensureDir(): void {
  const dir = config.session.dataDir;
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

// A short-lived /repo bug recreated chat-scope sessions with the chat routing
// anchor (`oc_...`) copied into rootMessageId and omitted scope. That shape is
// impossible for a real thread: Lark message ids are `om_...`. Repair only this
// narrow signature so ordinary legacy records without scope keep their
// documented thread fallback. The original trace message cannot be recovered,
// but chat routing does not use rootMessageId.
export function repairMissingChatScope(session: unknown): boolean {
  if (!session || typeof session !== 'object' || Array.isArray(session)) return false;
  const record = session as Record<string, unknown>;
  if (
    record.scope === undefined
    && typeof record.chatId === 'string'
    && record.chatId.startsWith('oc_')
    && typeof record.rootMessageId === 'string'
    && record.rootMessageId === record.chatId
  ) {
    record.scope = 'chat';
    return true;
  }
  return false;
}

function parseSessionsProjectionStrict(raw: string, fp: string): Record<string, Session> {
  const value = JSON.parse(raw) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`invalid sessions projection at ${fp}`);
  }
  return value as Record<string, Session>;
}

/** Which snapshot file a recovery/import read actually resolved. `none` means no
 *  readable snapshot for THIS bot — distinct from "a readable snapshot that
 *  legitimately holds zero rows for this bot", which IS evidence. */
type FrozenSnapshotSource = 'per-bot' | 'legacy' | 'none';

function repairImportedRows(entries: [string, Session][]): void {
  for (const [, value] of entries) {
    if (value && typeof value === 'object') {
      repairMissingChatScope(value);
      stripLegacyPendingCardFields(value as unknown as Record<string, unknown>);
    }
  }
}

/** The JSON rows today's load()/migration would have produced for this store,
 *  plus WHICH file they came from. The source matters to recovery: a snapshot
 *  that was actually READ (per-bot, or a legacy file filtering to zero rows
 *  for this bot) attests the store; a missing/unreadable file proves nothing. */
function readFrozenSnapshotForImport(jsonFp: string): {
  entries: [string, Session][];
  source: FrozenSnapshotSource;
} {
  // The bot's OWN per-bot frozen JSON is the normal one-shot import source. It
  // parses STRICT: a malformed own source must fail closed, never build an
  // empty store that would silently swallow every pre-SQLite row.
  if (existsSync(jsonFp)) {
    const data = parseSessionsProjectionStrict(readFileSync(jsonFp, 'utf-8'), jsonFp);
    const entries = Object.entries(data);
    repairImportedRows(entries);
    return { entries, source: 'per-bot' };
  }

  const appId = currentAppId;
  if (!appId) return { entries: [], source: 'none' };

  // Narrowed legacy rescue (A-8): the flat `sessions.json` written by builds
  // 1.8.0–1.12.x (2026-03-13…20, before the per-bot split landed in 1.13.0)
  // carried `larkAppId` on every row. A deployment that ran ONLY those builds
  // and jumps straight to a SQLite release still gets its rows imported once;
  // rows without `larkAppId` (the pre-release first 11 days) are abandoned.
  //
  // This file is a SHARED, foreign artifact — not this bot's own import source
  // — so it must never hold this bot's first start hostage. A malformed or
  // non-object legacy file degrades to "no attested rows" instead of throwing:
  // the empty store builds and the file is left untouched. The own-file branch
  // above stays strict.
  const legacyFp = join(config.session.dataDir, 'sessions.json');
  if (!existsSync(legacyFp)) return { entries: [], source: 'none' };
  let legacy: Record<string, Session>;
  try {
    legacy = parseSessionsProjectionStrict(readFileSync(legacyFp, 'utf-8'), legacyFp);
  } catch (err) {
    logger.warn(
      `Ignoring unreadable legacy ${legacyFp} for ${appId} first import: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return { entries: [], source: 'none' };
  }
  // Parsed (even when it filters down to zero rows for this bot) = the file WAS
  // read, which attests what this store held; that is `legacy`, not `none`.
  const entries = Object.entries(legacy).filter(([, value]) => value?.larkAppId === appId);
  repairImportedRows(entries);
  return { entries, source: 'legacy' };
}

/** The JSON rows today's load()/migration would have produced for this store
 *  from `sessions-<appId>.json` (or the narrowed legacy rescue); scope repair
 *  applied, legacy card fields stripped, closed rows included. Parse failures
 *  of the OWN file throw (load() fails closed); an unreadable shared legacy
 *  file degrades to no rows. */
function readJsonEntriesForImport(jsonFp: string): [string, Session][] {
  return readFrozenSnapshotForImport(jsonFp).entries;
}

/** One-shot deterministic import: build the store at `<db>.tmp`, commit, then
 *  rename into place so readers only ever see a complete database. The caller
 *  holds the same JSON file lock daemon saves and offline CLI mutations use,
 *  so the imported snapshot cannot race a concurrent JSON writer. The source
 *  JSON is left frozen in place (the rollback path for the upgrade window). */
function importJsonStoreToSqlite(dbFp: string, jsonFp: string): number {
  requireSqliteEngine(`会话存储 ${basename(dbFp)} 首次导入`);
  const tmpFp = `${dbFp}.tmp`;
  // `-journal` is DELETE mode's sidecar (the mode this import uses below);
  // `-wal`/`-shm` cover a crash under an older WAL-based import.
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    try { unlinkSync(`${tmpFp}${suffix}`); } catch { /* no leftover from a crashed import */ }
  }
  const entries = readJsonEntriesForImport(jsonFp);
  // The rename below is the first moment every historical row becomes visible
  // in a SQLite store (the staging db is a private tmp path no scanner reads).
  // Register all rows' managed references for the staging-and-rename sequence,
  // so a collection begun during the JSON→SQLite upgrade cannot retire a
  // version a restored session is about to name.
  const releaseImport = reserveManagedDirectories(entries.map(([, value]) => value));
  let tmp: SqliteDatabaseLike | undefined;
  try {
    tmp = openDatabaseSyncOrThrow(tmpFp);
    tmp.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    // The staging database is deliberately NOT in WAL mode. `renameSync` below
    // publishes ONE file, so every imported row has to live inside it by the
    // time we rename — and closing a WAL connection does not reliably fold the
    // -wal sidecar back into the main file on both engines. Under bun:sqlite it
    // does not: the rows stay in `<db>.tmp-wal`, the rename publishes a 4 KB
    // header-only database, and every later open fails with "disk I/O error".
    // Because the import gate is `existsSync(db)`, that shell is never
    // rebuilt — the store is bricked and every pre-SQLite session is
    // unreachable. The rollback journal keeps the staging file self-contained;
    // the real store still runs WAL (see openDbForOwnStore).
    tmp.exec('PRAGMA journal_mode = DELETE;');
    tmp.exec('PRAGMA synchronous = NORMAL;');
    tmp.exec(SESSIONS_SCHEMA_SQL);
    tmp.exec('BEGIN');
    const insert = tmp.prepare('INSERT OR REPLACE INTO sessions (session_id, status, row) VALUES (?, ?, ?)');
    for (const [key, value] of entries) {
      // Import under the file's OWN key, never the row's sessionId. Re-keying
      // looks like a cleanup for the historical "key disagrees with
      // row.sessionId" corruption, but two entries can carry the SAME
      // sessionId — and then the later one silently replaces the earlier,
      // letting a stale closed ghost overwrite the live row, irreversibly
      // (the import runs once and the JSON is frozen afterwards). A
      // mis-keyed row stays inert instead: identity scans already skip rows
      // whose sessionId disagrees with the key they were found under.
      insert.run(key, sessionStatusText(value), JSON.stringify(value));
    }
    tmp.exec('COMMIT');
    tmp.close();
    for (const suffix of ['-journal', '-wal', '-shm']) {
      if (existsSync(`${tmpFp}${suffix}`)) {
        throw new Error(`temporary SQLite import left ${tmpFp}${suffix}`);
      }
    }
    renameSync(tmpFp, dbFp);
    return entries.length;
  } catch (err) {
    try { tmp?.close(); } catch { /* already closed or open failed */ }
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      try { unlinkSync(`${tmpFp}${suffix}`); } catch { /* best-effort orphan cleanup */ }
    }
    throw err;
  } finally {
    releaseImport();
  }
}

// ─── Orphaned import sidecar recovery ────────────────────────────────────────
// A pre-fix import built `<db>.tmp` in WAL mode and published only the main
// file with `renameSync`. Under Bun, `close()` skips the WAL checkpoint while a
// prepared statement is still alive, so the schema and every row stayed in
// `<db>.tmp-wal` while the published `.db` was a bare 4096-byte header. That
// import path now uses DELETE mode (it cannot produce this shape any more), but
// stores already poisoned by it stay broken forever: the import/cleanup branch
// below is gated on `!existsSync(dbFp)` and the poisoned `.db` DOES exist, so
// nothing ever looks at the orphans again.
//
// DETECTION uses the orphaned `<db>.tmp*` sidecars and nothing else. Verified
// alternatives and why they are unusable:
//   • `PRAGMA quick_check` / `integrity_check` return `ok` on a poisoned store
//     (the file is structurally fine, its content simply never merged) — zero
//     discriminating power against a legitimately empty store.
//   • "the `sessions` table is missing" self-erases: `openDbForOwnStore` runs
//     `CREATE TABLE IF NOT EXISTS`, so the very first open destroys the
//     evidence. Measured going false→true across two opens while the `.tmp*`
//     orphans persisted.
// The orphan predicate cannot fire on a healthy store: the import builds on
// `<db>.tmp` and only `renameSync`s it into place as the last step, under the
// same lock, and its branch requires `.db` to be ABSENT. So ".db exists AND
// .tmp* exists" is unreachable in a normal timeline — it is always crash
// residue. A scan of 56 live production stores found zero `.tmp*` leftovers
// (healthy stores carry only `-wal`/`-shm`), i.e. no false-positive surface.
const IMPORT_TMP_SIDECAR_SUFFIXES = ['', '-journal', '-wal', '-shm'] as const;

/** No source could attest what a poisoned store held, so recovery refused to
 *  touch it. Distinct class so the fail-closed path reads as a deliberate
 *  refusal rather than an I/O accident. */
class SessionStoreRecoveryUnattestedError extends Error {
  override readonly name = 'SessionStoreRecoveryUnattestedError';
}

/** Content digest of an orphaned WAL, used as its recovery-receipt key. The
 *  bytes are what identify it: a different crash produces different frames, and
 *  a WAL we already merged keeps the same digest until it is finally removed. */
function orphanWalDigest(walFp: string): string | undefined {
  try {
    return createHash('sha256').update(readFileSync(walFp)).digest('hex');
  } catch {
    return undefined;
  }
}

/** Whether a previous recovery pass already committed THIS orphan's rows.
 *
 *  STRICTLY read-only: SELECT and nothing else. It must not create the receipts
 *  table — a bare `CREATE TABLE IF NOT EXISTS` grows the main file (measured
 *  12288 → 20480 bytes), and this runs BEFORE the archive is taken, so writing
 *  here would leave the archived shell no longer paired with the WAL frames it
 *  is meant to preserve. A missing table simply means "no proof". */
function hasPriorReceipt(dbFp: string, walDigest: string | undefined): boolean {
  if (!walDigest) return false;
  try {
    const db = openDatabaseSyncOrThrow(dbFp, { readOnly: true });
    try {
      return db.prepare('SELECT 1 FROM import_recovery_receipts WHERE orphan_digest = ?')
        .get(walDigest) !== undefined;
    } finally {
      db.close();
    }
  } catch {
    // No table yet, or an unreadable store: either way, nothing is proven.
    return false;
  }
}

/** Every orphaned `<db>.tmp*` path a crashed pre-fix import may have left: the
 *  temporary shell itself plus any of its journals. */
function orphanedImportSidecars(dbFp: string): string[] {
  return IMPORT_TMP_SIDECAR_SUFFIXES
    .map(suffix => `${dbFp}.tmp${suffix}`)
    .filter(path => existsSync(path));
}

/**
 * Rows stranded in an orphaned import WAL, read WITHOUT touching the originals.
 *
 * ⚠️ DO NOT "recover" by renaming `<db>.tmp-wal` onto `<db>-wal` in place. A
 * `-wal` is REPLACE semantics, not merge: once anything has opened the poisoned
 * store, `CREATE TABLE IF NOT EXISTS` gives it a usable empty table and new
 * sessions accumulate in the store's OWN `-wal`. Measured on Bun 1.4.0 — the
 * in-place rename overwrites that live WAL and ALSO fails to replay (the
 * orphan's frames describe the original bare shell, which the live writes have
 * since moved past): a store holding 3 fresh sessions went to 0 rows and the 40
 * stranded ones did not come back either. Net data destruction.
 *
 * So replay happens on a private COPY, and the caller merges the result without
 * overwriting anything live. A damaged orphan never yields half-parsed rows, but
 * it does NOT reliably announce itself either: measured shapes include throwing
 * `no such table` (no usable shell at all), replaying zero rows (frames accepted
 * but the transaction never committed), and — the dangerous one — quietly echoing
 * whatever the MAIN file already holds. Damage is therefore not detectable from
 * the returned rows; see the composite warning below.
 *
 * ⚠️ THE SCRATCH VIEW IS A COMPOSITE, not a picture of the WAL. It is "current
 * main file + orphan WAL", and SQLite silently IGNORES an orphan whose header is
 * invalid. So rows coming back prove nothing about the orphan: a store whose old
 * code wrote new sessions and checkpointed them into the main file replays those
 * live rows even when the orphan is entirely unreadable. Counting rows (or
 * checking they all parse) therefore cannot answer "did the WAL replay" — it
 * measures the wrong file.
 *
 * `walReplayed` answers that question with `PRAGMA wal_checkpoint(PASSIVE)`,
 * which reports how many WAL frames the engine actually ACCEPTED. Measured on
 * Bun 1.4.0 and Node 22.21.1 alike, against a 40-row orphan beside 3 live rows
 * already checkpointed into the main file:
 *
 *   intact orphan       → `{busy:0, log:17, checkpointed:17}`, SELECT sees 40
 *   header zeroed       → `{busy:0, log:0,  checkpointed:0}`,  SELECT sees 3 (live only)
 *   truncated to 20 KiB → `{busy:0, log:3,  checkpointed:3}`,  SELECT sees 0
 *
 * `log > 0` is what rules out the dangerous blind spot — the middle row, where
 * the WAL contributed NOTHING and the rows on screen are pure live main. It is
 * still not a completeness proof (the third row accepted 3 frames yet lost every
 * row), so it is paired with "the replay produced parseable rows". Anything not
 * proven replayed is archived rather than deleted.
 *
 * A differential replay of the shell WITHOUT the orphan is layered on top, so a
 * future engine that reports frames it then discards still cannot pass. That
 * comparison uses whole rows rather than ids: a valid orphan may UPDATE a row the
 * shell already carries, which an id-only diff would miss.
 */
function readStrandedImportRows(dbFp: string): {
  entries: [string, Session][];
  walReplayed: boolean;
} {
  const walFp = `${dbFp}.tmp-wal`;
  if (!existsSync(walFp)) return { entries: [], walReplayed: false };
  const scratchFp = `${dbFp}.recover-${process.pid}-${randomUUID()}`;
  const baseFp = `${dbFp}.recoverbase-${process.pid}-${randomUUID()}`;
  const scratchPaths = ['', '-journal', '-wal', '-shm'].flatMap(suffix => [
    `${scratchFp}${suffix}`,
    `${baseFp}${suffix}`,
  ]);
  const dropScratch = (): void => {
    for (const path of scratchPaths) {
      try { unlinkSync(path); } catch { /* nothing to drop */ }
    }
  };
  /** session_id → row the shell exposes on its own (no orphan attached). Full
   *  rows, not just ids: a valid orphan may UPDATE an id the shell already has,
   *  and comparing ids alone would score that as "the WAL contributed nothing". */
  const readBaselineRows = (): Map<string, string> => {
    copyFileSync(dbFp, baseFp);
    try {
      const db = openDatabaseSyncOrThrow(baseFp);
      try {
        db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
        const rows = db.prepare('SELECT session_id, row FROM sessions').all() as { session_id: string; row: string }[];
        return new Map(rows.map(r => [r.session_id, r.row]));
      } finally {
        db.close();
      }
    } catch {
      // A bare shell with no table is the normal baseline for a poisoned store.
      return new Map();
    }
  };
  try {
    const baselineRows = readBaselineRows();
    // The published `.db` is the exact shell those WAL frames were written
    // against, so it is the shell the replay must run on.
    copyFileSync(dbFp, scratchFp);
    copyFileSync(walFp, `${scratchFp}-wal`);
    const db = openDatabaseSyncOrThrow(scratchFp);
    try {
      db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
      // Must run BEFORE the SELECT: it reports the frames the engine accepted
      // from this orphan, which is the only direct evidence the WAL was used.
      let acceptedFrames = 0;
      try {
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { log?: number | bigint } | undefined;
        acceptedFrames = Number(checkpoint?.log ?? 0);
      } catch {
        // Treat an unavailable pragma as "cannot prove the WAL replayed".
        acceptedFrames = 0;
      }
      const rows = db.prepare('SELECT session_id, row FROM sessions').all() as { session_id: string; row: string }[];
      const entries: [string, Session][] = [];
      let unparseable = 0;
      let beyondBaseline = 0;
      for (const r of rows) {
        if (baselineRows.get(r.session_id) !== r.row) beyondBaseline++;
        try { entries.push([r.session_id, parseSessionRow(r.row)]); } catch { unparseable++; }
      }
      // "The orphan demonstrably replayed": SQLite accepted frames from it AND
      // it contributed rows the shell did not already have, with nothing corrupt.
      //
      // Deliberately NOT extended to "the row sets happen to match, so a previous
      // pass must have merged it". That inference is timing-dependent — a
      // truncated orphan beside live rows can produce an identical-looking
      // observation while its real rows are unaccounted for — so the retry path
      // is answered by a durable RECEIPT instead (see recoverPoisonedSqliteStore).
      const walReplayed = acceptedFrames > 0 && unparseable === 0 && beyondBaseline > 0;
      return { entries, walReplayed };
    } finally {
      db.close();
    }
  } finally {
    dropScratch();
  }
}

/**
 * Repair a store poisoned by a crashed pre-fix import, in place, and report how
 * many rows were rescued. MUST be called with the store's JSON file lock held —
 * the same lock the import, daemon saves and offline CLI mutations use.
 *
 * TWO sources are merged, because neither alone is sufficient:
 *   • the orphaned WAL — the only copy of anything written after the JSON was
 *     frozen, and the only source at all if the JSON has since been removed;
 *   • the frozen JSON — the import read exclusively from it, so it is normally a
 *     superset of the stranded rows, and the only source that survives a DAMAGED
 *     orphan. "Normally": the file can later be trimmed or partially restored,
 *     so it is not treated as authoritative on its own.
 * A partially-written orphan is precisely why both are needed: truncating one
 * replays as "schema, zero rows" without any error, so trusting the orphan alone
 * would delete it and report a healthy EMPTY store — the very silent-loss bug
 * this function exists to end.
 *
 * Two independent decisions come out of that, and conflating them is what makes
 * this subtle:
 *
 * 1. MAY WE PROCEED AT ALL? Only with POSITIVE ATTESTATION of what the store
 *    held. Three things can supply it:
 *      • the orphan demonstrably replayed rows;
 *      • a snapshot file was actually READ — about the source, not the row
 *        count: a `sessions-<appId>.json` that parses (even to zero rows)
 *        proves the store held nothing, while a MISSING file proves nothing;
 *      • a RECEIPT for this exact orphan digest, written by an earlier pass in
 *        the same transaction as its merge — the only proof that survives a
 *        crash, and the one that lets an interrupted cleanup finish.
 *    With none of them, "zero rows" is indistinguishable from "damaged, contents
 *    unknown", so recovery refuses and keeps the orphans for manual rescue.
 *
 * 2. MAY WE DESTROY THE ORPHAN? Only when its contents are accounted for. Frame
 *    counts cannot establish that: a WAL truncated mid-transaction still gets
 *    frames ACCEPTED (its schema prefix) while contributing no data rows at all,
 *    because the missing commit frame means SQLite exposes none of that
 *    transaction. Equally, "we merged something" is not proof nothing was lost —
 *    with a trimmed snapshot beside a damaged orphan, both sources can be missing
 *    the same session and the merge silently converges on an incomplete store.
 *    When completeness cannot be proven, the
 *    pair is ARCHIVED rather than deleted — `<db>.unrecovered-<ts>.db` plus its
 *    `-wal`: the ORIGINAL bytes, kept beside the shell they belong to, for
 *    forensics or a manual salvage attempt.
 *
 *    It is deliberately NOT a promise that the couple replays. Measured: a WAL
 *    truncated mid-transaction hands back zero rows, because the missing commit
 *    frame means SQLite exposes no partial transaction at all — the damage lost
 *    those rows, not the archiving. What archiving guarantees is that nothing is
 *    thrown away: whatever a human can still extract remains extractable.
 *
 *    Archiving, rather than leaving the file in place, is also what makes the
 *    store usable again. The orphan path IS the poison predicate, so keeping
 *    `<db>.tmp-wal` there would re-enter recovery on every single start and leave
 *    every `owner:false` worker permanently fail-closed. And the shell is copied
 *    BEFORE the merge, since the merge advances the live database — a shell
 *    copied afterwards would no longer be the one those frames were written
 *    against.
 *
 * Merge policy is `INSERT OR IGNORE`: rows that exist live always win. Both
 * sources predate every live write by construction, so preferring live rows
 * cannot lose newer state. Verified: 40 stranded + 3 live → 43, both kept.
 *
 * Orphans are removed only after the merge commits, so a crash mid-recovery
 * leaves the store exactly as recoverable as it was before. The `.tmp-wal` is
 * deleted LAST, so a crash mid-cleanup always leaves the still-authoritative
 * file behind rather than a stray sidecar with the evidence already gone.
 */
function recoverPoisonedSqliteStore(dbFp: string, jsonFp: string): {
  merged: number;
  archivedEvidence?: string;
} {
  const walFp = `${dbFp}.tmp-wal`;
  const walPresent = existsSync(walFp);
  const walDigest = walPresent ? orphanWalDigest(walFp) : undefined;
  let stranded: [string, Session][] = [];
  let walReplayed = false;
  try {
    const replay = readStrandedImportRows(dbFp);
    stranded = replay.entries;
    walReplayed = replay.walReplayed;
  } catch (err) {
    logger.error(`Could not replay the orphaned import WAL for ${dbFp}: ${err}`);
  }

  let frozen: [string, Session][] = [];
  let frozenAttests = false;
  try {
    const snapshot = readFrozenSnapshotForImport(jsonFp);
    frozen = snapshot.entries;
    // A snapshot that was actually READ attests, even when it resolves to zero
    // rows for this bot — that is a positive statement about the store. Only
    // `none` (no readable file anywhere) fails to attest.
    frozenAttests = snapshot.source !== 'none';
  } catch (err) {
    logger.error(`Could not read the frozen JSON snapshot for ${dbFp}: ${err}`);
  }

  // The composite view can echo rows that live only in the MAIN file, so
  // `stranded.length` is not evidence about the orphan. Proceeding requires the
  // orphan to have demonstrably replayed, or a snapshot to have been read.
  const priorReceipt = hasPriorReceipt(dbFp, walDigest);
  if (!walReplayed && !frozenAttests && !priorReceipt) {
    throw new SessionStoreRecoveryUnattestedError(
      `cannot recover ${dbFp}: the orphaned import WAL could not be proven to have replayed and no frozen `
      + 'JSON snapshot could attest the store contents',
    );
  }

  // Archive BEFORE the merge: the shell must be the one those WAL frames were
  // written against, and the merge is about to change it. A receipt (checked in
  // the transaction below) can still spare an archive on the retry path, so this
  // decision is revisited there rather than being final here.
  let archivedEvidence: string | undefined;
  if (walPresent && !walReplayed && !priorReceipt) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archiveFp = `${dbFp}.unrecovered-${stamp}.db`;
    try {
      copyFileSync(dbFp, archiveFp);
      copyFileSync(walFp, `${archiveFp}-wal`);
      archivedEvidence = archiveFp;
    } catch (err) {
      // Could not preserve the couple — do NOT delete the original below.
      logger.error(`Could not archive the unrecovered import WAL for ${dbFp}: ${err}`);
      throw err;
    }
  }

  const db = openDbForOwnStore(dbFp);
  let merged = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Inside the transaction, so the schema write cannot advance the shell
      // before the archive above was taken.
      db.exec(RECOVERY_RECEIPTS_SCHEMA_SQL);
      const insert = db.prepare('INSERT OR IGNORE INTO sessions (session_id, status, row) VALUES (?, ?, ?)');
      for (const [key, value] of [...stranded, ...frozen]) {
        const result = insert.run(key, sessionStatusText(value), JSON.stringify(value));
        if (Number(result.changes) > 0) merged++;
      }
      // Record the receipt in the SAME transaction as the rows: either both land
      // or neither does, so a receipt can never claim a merge that did not commit.
      if (walDigest && walReplayed) {
        db.prepare('INSERT OR IGNORE INTO import_recovery_receipts (orphan_digest, merged_at, merged_rows) VALUES (?, ?, ?)')
          .run(walDigest, new Date().toISOString(), merged);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* txn already gone */ }
      throw err;
    }
  } finally {
    db.close();
  }
  // Committed, and anything unproven is archived under a name the poison
  // predicate ignores, so the originals can go.
  //
  // ORDER IS A CORRECTNESS PROPERTY, not tidiness. `<db>.tmp-wal` is the only
  // sidecar that carries rows, so it is deleted LAST and only once every other
  // sidecar is provably gone. That makes "just a lone `.tmp-shm`" unreachable —
  // neither a successful recovery nor a crash midway through cleanup can produce
  // it — which is what lets a lone `-shm` keep counting as a poisoned store
  // instead of being waved through as a healthy empty one. If any earlier unlink
  // fails, the WAL stays: the store still tests as poisoned and the next start
  // re-runs an idempotent merge.
  let sidecarsCleared = true;
  for (const path of orphanedImportSidecars(dbFp)) {
    if (path === walFp) continue;
    try {
      unlinkSync(path);
    } catch (err) {
      sidecarsCleared = false;
      logger.error(`Could not remove orphaned import sidecar ${path}: ${err}`);
    }
  }
  // The WAL may go once its contents are accounted for, which happens three ways:
  //   • this pass replayed it (its rows are now merged);
  //   • a receipt proves an earlier pass committed them (interrupted-cleanup retry);
  //   • it was ARCHIVED — the original bytes are preserved elsewhere, which is
  //     the whole point of archiving. (A failed copy throws above, so reaching
  //     here with `archivedEvidence` set means the copy succeeded.)
  const walAccountedFor = walReplayed || priorReceipt || archivedEvidence !== undefined;
  if (walPresent && sidecarsCleared && walAccountedFor) {
    try { unlinkSync(walFp); } catch (err) {
      logger.error(`Could not remove the orphaned import WAL ${walFp}: ${err}`);
    }
  } else if (walPresent && !archivedEvidence) {
    // Neither replayed nor receipted, and not archived either: leave it exactly
    // where it is. The store keeps testing as poisoned, which is the honest
    // state — its contents are unaccounted for.
    logger.warn(`Leaving ${walFp} in place: its rows are not accounted for.`);
  }
  return { merged, archivedEvidence };
}

// Sessions persisted before 2026-04-29 lack `cliId`; consumers must fall back to 'unknown' at the render boundary.
function load(): void {
  if (loaded) return;
  if (!currentAppId) {
    sessions = new Map();
    loaded = true;
    return;
  }
  if (!sqliteBootstrapAllowed) {
    // A worker only needs a read snapshot. The daemon's BEGIN IMMEDIATE below
    // also claims occupancy, and would serialize concurrent worker launches.
    let workerRef: StoreFileRef | undefined;
    try {
      workerRef = resolveWorkerStore(currentAppId);
      sessions = new Map(workerRef ? readStoreEntries(workerRef) : []);
    } catch (error) {
      if (isTransientStoreContentionError(error)) throw error;
      if (isMissingSessionsTableError(error) && workerRef && isRecognizedContractOnlyStore(workerRef.path)) {
        // Recognized contract-only db: zero session rows for now. Leave loaded
        // false so a later load retries once the owner creates the sessions table.
        sessions = new Map();
        return;
      }
      loadFailure = error instanceof Error ? error : new Error(String(error));
      logger.error(`Failed to read session store for ${currentAppId}: ${loadFailure.message}`);
      sessions = new Map();
    }
    loaded = true;
    return;
  }
  ensureDir();
  const dbFp = getDbPath();
  const jsonFp = getImportJsonPath();

  // A poisoned store must never be mistaken for an empty one. Recover it before
  // anything reads it, or fail closed so listSessionsStrict() throws instead of
  // answering "there are no durable sessions".
  if (existsSync(dbFp) && orphanedImportSidecars(dbFp).length > 0) {
    try {
      withFileLockSync(jsonFp, () => {
        // Re-check under the lock: another owning process may have just fixed it.
        if (orphanedImportSidecars(dbFp).length === 0) return;
        const { merged, archivedEvidence } = recoverPoisonedSqliteStore(dbFp, jsonFp);
        if (archivedEvidence) {
          // The merge committed, but the orphan could not be proven to have
          // replayed, so a matched shell+WAL couple was archived under a name
          // the poison predicate ignores. Say so loudly: the store is usable,
          // yet a human may still want to replay that couple by hand.
          logger.warn(
            `Recovered ${merged} session row(s) stranded by a crashed SQLite import into ${dbFp}, but the `
            + `orphaned WAL could not be proven to have replayed — archived the matching shell+WAL couple to `
            + `${archivedEvidence}(-wal) for manual inspection. Delete it once you are satisfied nothing is missing.`,
          );
        } else {
          logger.warn(
            `Recovered ${merged} session row(s) stranded by a crashed SQLite import into ${dbFp}; `
            + 'removed the orphaned .tmp sidecars',
          );
        }
      });
    } catch (err) {
      if (isTransientStoreContentionError(err)) throw err;
      // Fail closed: the rows are still on disk, but this process cannot prove
      // what the store holds, so it must not report an empty projection.
      logger.error(`Failed to recover poisoned session store ${dbFp}: ${err}`);
      loadFailure = err instanceof Error ? err : new Error(String(err));
      sessions = new Map();
      loaded = true;
      return;
    }
  }

  if (!existsSync(dbFp)) {
    // First start on the SQLite engine: import this store's pre-SQLite JSON
    // rows (or create an empty store).
    //
    // This is the ONLY file lock left in the store — the save/load/offline-write
    // orchestration it used to serialise is gone with the JSON engine. It stays
    // because the import stages through a FIXED `<db>.tmp` path, and two owning
    // processes for the same bot can briefly overlap (a restart racing a not-yet
    // reaped predecessor): both would pass `existsSync(db)`, write the same tmp
    // file, and publish a corrupt database. A per-process tmp name would trade
    // that for orphan files no one cleans up, and building straight into the
    // final `.db` would break the invariant this design rests on — "the .db
    // exists" must mean "the import completed", or a partial import silently
    // disables the import gate and drops every pre-SQLite row.
    mkdirSync(dirname(dbFp), { recursive: true });
    try {
      withFileLockSync(jsonFp, () => {
        if (existsSync(dbFp)) return; // another owning process won the import
        const imported = importJsonStoreToSqlite(dbFp, jsonFp);
        if (imported > 0) {
          logger.info(`Imported ${imported} session row(s) from JSON into ${dbFp}; JSON files stay frozen for rollback`);
        }
      });
    } catch (err) {
      if (isTransientStoreContentionError(err)) throw err;
      logger.error(`Failed to import sessions into SQLite: ${err}`);
      loadFailure = err instanceof Error ? err : new Error(String(err));
      sessions = new Map();
      loaded = true;
      return;
    }
  }

  let store: OwnSqliteStore;
  try {
    store = attachOwnStore(dbFp);
  } catch (err) {
    // Schema DDL is a real write on a store that predates a table (the
    // occupancy CREATE on first boot after upgrade) and can wait out an
    // offline writer's BEGIN IMMEDIATE — retryable, not a corrupt store.
    if (isTransientStoreContentionError(err)) throw err;
    // Unreadable/corrupt .db: fail-closed for every write gate.
    logger.error(`Failed to load sessions: ${err}`);
    loadFailure = err instanceof Error ? err : new Error(String(err));
    sessions = new Map();
    loaded = true;
    return;
  }
  sessions = new Map();
  // 排他读 + 占位：BEGIN IMMEDIATE 与离线 CLI 写者互斥后再取快照，并在同一
  // 事务写入 occupancy。纯 SELECT 不被写事务排斥——若一个已通过探测、正持有
  // IMMEDIATE 的离线 CLI 尚未 commit，普通读会把它提交前的旧行读进终身缓存，
  // 随后的行写回就会覆盖掉 CLI 的提交。descriptor 文件仍用于 IPC 发现，所有权
  // 以本事务里的租约为准。
  try {
    store.db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      for (const [key, value] of readOwnStoreAllRows(store)) sessions.set(key, value);
      claimOccupancyOnLoad(store.db, Date.now());
      // COMMIT publishes the claim. Its failure must surface (a cache marked
      // loaded over a silently rolled-back lease would run unowned), so it is
      // not swallowed the way a SELECT-only transaction's used to be.
      store.db.exec('COMMIT');
      committed = true;
    } finally {
      if (!committed) { try { store.db.exec('ROLLBACK'); } catch { /* txn already gone */ } }
    }
  } catch (err) {
    // Lock contention (SQLITE_BUSY after busy_timeout) must NOT become
    // loadFailure + empty cache: daemon startup uses listSessions(), which
    // would then restore nothing while the durable store is healthy.
    if (ownStore) {
      try { ownStore.db.close(); } catch { /* already closed */ }
      ownStore = undefined;
    }
    sessions = new Map();
    throw err;
  }
  for (const session of sessions.values()) recoverNextStepRevocation(session);
  logger.info(`Loaded ${sessions.size} sessions from ${dbFp}`);
  loaded = true;
}

/**
 * Mutations must never proceed from the compatibility reader's empty
 * projection after a load failure. In particular, serialising that empty
 * cache would replace the unreadable durable file and destroy the only copy
 * of its rows. Keep the failure sticky until init() explicitly reloads the
 * selected store, matching listSessionsStrict().
 */
function loadForWrite(): void {
  if (!sqliteBootstrapAllowed) {
    throw new SessionStoreUnavailableError(new Error('session store writes require the owning process'));
  }
  load();
  if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
  migrateCodexInstanceBindings();
}

/** Migrate all recoverable rows before first admission/restore, not just active ones. */
function logLegacyBindingSkip(session: Session, error: unknown): void {
  // Never log the path itself: it may contain control characters or user data.
  logger.warn(`Codex legacy binding migration skipped for session ${session.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
}

/** One malformed historical row must not veto repair of the whole store or
 *  block every write / startup restore. The durable row is left untouched and
 *  runtime resolution keeps failing safe via effectiveCodexInstanceBinding. */
function safeRepairLegacyCodexBinding(session: Session) {
  try {
    return repairLegacyCodexInstanceBinding(session);
  } catch (error) {
    logLegacyBindingSkip(session, error);
    return undefined;
  }
}

function safeLegacyCodexBinding(session: Session, bot: NonNullable<ReturnType<typeof configuredCodexInstanceBot>>, botHome: string) {
  try {
    return legacyCodexInstanceBinding(session, bot, botHome);
  } catch (error) {
    logLegacyBindingSkip(session, error);
    return undefined;
  }
}

function rollbackMigrationTransaction(db: OwnSqliteStore['db']): void {
  // BEGIN IMMEDIATE itself can fail with SQLITE_BUSY, in which case no
  // transaction is active; an unconditional ROLLBACK would mask the real error.
  try { db.exec('ROLLBACK'); } catch { /* no active transaction */ }
}

function migrateCodexInstanceBindings(): void {
  if (!sqliteBootstrapAllowed || !ownStore) return;
  const bot = configuredCodexInstanceBot(currentAppId);
  if (!bot?.codexInstancePool) {
    if (repairedLegacyCodexBindings) return;
    if (!readOwnStoreAllRows(ownStore).some(([, row]) => safeRepairLegacyCodexBinding(row) !== undefined)) {
      repairedLegacyCodexBindings = true;
      return;
    }
    const repairs: Session[] = [];
    ownStore.db.exec('BEGIN IMMEDIATE');
    try {
      for (const durable of readOwnStoreAllRows(ownStore).map(([, row]) => row)) {
        const binding = safeRepairLegacyCodexBinding(durable);
        if (!binding) continue;
        repairs.push({ ...durable, cliInstanceBinding: binding });
      }
      for (const next of repairs) persistRow(next, { legacyCodexInstanceBindingRepair: true });
      ownStore.db.exec('COMMIT');
    } catch (error) { rollbackMigrationTransaction(ownStore.db); throw error; }
    repairedLegacyCodexBindings = true;
    for (const next of repairs) {
      const cached = sessions.get(next.sessionId);
      if (cached) Object.assign(cached, next);
      else sessions.set(next.sessionId, next);
    }
    return;
  }
  const configKey = JSON.stringify([bot.codexInstancePool, bot.cliId, bot.cliRuntime, bot.cliPathOverride, bot.codexAuthSync]);
  if (migratedCodexInstanceConfig === configKey) return;
  const changes: Session[] = [];
  ownStore.db.exec('BEGIN IMMEDIATE');
  try {
   for (const durable of readOwnStoreAllRows(ownStore).map(([, row]) => row)) {
    const binding = safeLegacyCodexBinding(durable, bot, botHomePath(dirname(config.session.dataDir), bot.larkAppId));
    if (!binding) continue;
    const cliId = durable.cliId ?? bot.cliId;
    const next: Session = { ...durable, cliInstanceBinding: binding, cliId, agentFrozen: true,
      reasoningEffort: durable.agentFrozen ? durable.reasoningEffort : durable.reasoningEffort ?? bot.reasoningEffort,
      cliRuntime: durable.cliRuntime ?? snapshotCliRuntime(resolveCliRuntime({ cliId,
        cliRuntime: durable.agentFrozen || durable.cliPathOverride ? undefined : bot.cliRuntime,
        cliPathOverride: durable.cliPathOverride ?? (durable.agentFrozen || bot.cliRuntime ? undefined : bot.cliPathOverride),
        context: 'legacy Codex instance migration' })) };
    changes.push(next);
   }
    for (const next of changes) persistRow(next, { legacyCodexInstanceBindingRepair: true });
    ownStore.db.exec('COMMIT');
  } catch (error) { rollbackMigrationTransaction(ownStore.db); throw error; }
  migratedCodexInstanceConfig = configKey;
  repairedLegacyCodexBindings = true;
  for (const next of changes) {
    const cached = sessions.get(next.sessionId);
    if (cached) Object.assign(cached, next);
    else sessions.set(next.sessionId, next);
  }
}

function readOwnStoreAllRows(store: OwnSqliteStore): [string, Session][] {
  const rows = store.selectAll.all() as { session_id: string; row: string }[];
  const entries: [string, Session][] = [];
  for (const r of rows) {
    try { entries.push([r.session_id, parseSessionRow(r.row)]); } catch { /* skip unparseable row */ }
  }
  return entries;
}

function duplicateIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) duplicates.add(id);
    else seen.add(id);
  }
  return [...duplicates];
}

/** Reuse the owner's connection after loadForWrite() has enforced the import
 *  and ownership gates. Opening a new connection can create an empty store
 *  and bypass the import gate. */
function withOwnStoreDb<T>(fn: (db: SqliteDatabaseLike) => T): T {
  loadForWrite();
  return fn(ownStore!.db);
}

/**
 * Sample every active Riff participant from one fresh sessions projection.
 * Fleet shutdown takes this snapshot before fencing any worker.
 */
export function getActiveRemoteShutdownSnapshotsBatch(
  sessionIds: readonly string[],
): ActiveRemoteShutdownSnapshot[] {
  if (sessionIds.length === 0) return [];
  const duplicates = duplicateIds(sessionIds);
  if (duplicates.length > 0) {
    throw new RemoteLineageBatchError(
      'prewrite_ownership',
      duplicates,
      `duplicate remote shutdown session ids: ${duplicates.join(', ')}`,
    );
  }

  loadForWrite();
  try {
    return withOwnStoreDb((db): ActiveRemoteShutdownSnapshot[] => {
      db.exec('BEGIN');
      try {
        const select = db.prepare('SELECT row FROM sessions WHERE session_id = ?');
        const fresh = new Map<string, Session | undefined>();
        for (const sessionId of sessionIds) {
          const hit = select.get(sessionId) as { row: string } | undefined;
          fresh.set(sessionId, hit ? parseSessionRow(hit.row) : undefined);
        }
        const invalid = sessionIds.filter((sessionId) => {
          const session = fresh.get(sessionId);
          return !session || session.status !== 'active';
        });
        if (invalid.length > 0) {
          throw new RemoteLineageBatchError(
            'prewrite_ownership',
            invalid,
            `cannot snapshot non-active remote sessions: ${invalid.join(', ')}`,
          );
        }
        return sessionIds.map((sessionId) => {
          const session = fresh.get(sessionId)!;
          return {
            sessionId,
            taskId: session.riffParentTaskId ?? null,
            owner: remoteDurableOwner(session),
          };
        });
      } finally {
        // 读事务收尾：COMMIT 失败（事务已 abort）时必须 ROLLBACK，
        // 长驻连接绝不能滞留在事务里。
        try { db.exec('COMMIT'); } catch { try { db.exec('ROLLBACK'); } catch { /* txn already gone */ } }
      }
    });
  } catch (error) {
    if (error instanceof RemoteLineageBatchError) throw error;
    throw new RemoteLineageBatchError(
      'prewrite_io',
      [...sessionIds],
      `failed to snapshot active remote sessions: ${String(error)}`,
    );
  }
}

/**
 * Commit every prepared remote lineage as one compare-and-set transaction.
 * The published rows are read back before workers are allowed to exit.
 */
export function persistActiveRemoteLineagesExactBatch(
  updates: readonly ActiveRemoteLineageBatchUpdate[],
): ActiveRemoteShutdownSnapshot[] {
  if (updates.length === 0) return [];
  const sessionIds = updates.map(update => update.sessionId);
  const duplicates = duplicateIds(sessionIds);
  if (duplicates.length > 0) {
    throw new RemoteLineageBatchError(
      'prewrite_ownership',
      duplicates,
      `duplicate remote lineage batch session ids: ${duplicates.join(', ')}`,
    );
  }

  loadForWrite();
  let published = false;
  try {
    return withOwnStoreDb((db): ActiveRemoteShutdownSnapshot[] => {
      const select = db.prepare('SELECT row FROM sessions WHERE session_id = ?');
      const update = db.prepare("UPDATE sessions SET status = ?, row = ? WHERE session_id = ?");
      let inTxn = false;
      let changed = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        inTxn = true;
        const freshRows = new Map<string, { session: Session; raw: string } | undefined>();
        for (const sessionId of sessionIds) {
          const hit = select.get(sessionId) as { row: string } | undefined;
          freshRows.set(sessionId, hit ? { session: parseSessionRow(hit.row), raw: hit.row } : undefined);
        }
        const conflicts: string[] = [];
        for (const u of updates) {
          const durable = freshRows.get(u.sessionId)?.session;
          const durableTaskId = durable?.riffParentTaskId ?? null;
          if (!durable
              || durable.status !== 'active'
              || !u.expectedCurrentTaskIds.some(candidate => candidate === durableTaskId)
              || !remoteOwnersEqual(remoteDurableOwner(durable), u.owner)) {
            conflicts.push(u.sessionId);
          }
        }
        if (conflicts.length > 0) {
          throw new RemoteLineageBatchError(
            'prewrite_ownership',
            conflicts,
            `Remote lineage batch compare-and-set failed for: ${conflicts.join(', ')}`,
          );
        }
        for (const u of updates) {
          const fresh = freshRows.get(u.sessionId)!;
          const next: Session = {
            ...fresh.session,
            riffParentTaskId: u.targetTaskId ?? undefined,
          };
          const json = serializeOwnedSessionUpdate(next);
          if (json !== fresh.raw) {
            update.run(sessionStatusText(next), json, u.sessionId);
            changed = true;
          }
        }
        db.exec('COMMIT');
        inTxn = false;
      } catch (err) {
        if (inTxn) { try { db.exec('ROLLBACK'); } catch { /* txn already gone */ } }
        throw err;
      }
      if (changed) {
        published = true;
      }

      // Read back the committed rows before any worker may exit.
      const verifiedRows = new Map<string, Session | undefined>();
      for (const sessionId of sessionIds) {
        const hit = select.get(sessionId) as { row: string } | undefined;
        verifiedRows.set(sessionId, hit ? parseSessionRow(hit.row) : undefined);
      }
      const ambiguous = updates.filter((u) => {
        const durable = verifiedRows.get(u.sessionId);
        return !durable
          || durable.status !== 'active'
          || (durable.riffParentTaskId ?? null) !== u.targetTaskId
          || !remoteOwnersEqual(remoteDurableOwner(durable), u.owner);
      }).map(u => u.sessionId);
      if (ambiguous.length > 0) {
        throw new RemoteLineageBatchError(
          published ? 'postrename_ambiguity' : 'prewrite_ownership',
          ambiguous,
          `Remote lineage batch readback mismatch for: ${ambiguous.join(', ')}`,
        );
      }

      const verified = updates.map((u) => ({
        sessionId: u.sessionId,
        taskId: u.targetTaskId,
        owner: remoteDurableOwner(verifiedRows.get(u.sessionId)!),
      }));
      if (loaded) {
        for (const u of updates) {
          const cached = sessions.get(u.sessionId);
          if (cached) cached.riffParentTaskId = u.targetTaskId ?? undefined;
        }
      }
      return verified;
    });
  } catch (error) {
    if (error instanceof RemoteLineageBatchError) throw error;
    throw new RemoteLineageBatchError(
      published ? 'postrename_ambiguity' : 'prewrite_io',
      [...sessionIds],
      `failed to persist Remote lineage batch: ${String(error)}`,
    );
  }
}

// Exact metadata writers bypass persistRow but still rewrite the entire row.
function serializeOwnedSessionUpdate(row: Session): string {
  reapplySilentNextStepRevocation(row, sessions.get(row.sessionId)?.nextStepRevocations);
  return JSON.stringify(row);
}

export interface AntigravitySharedBindingTransition {
  expectedSharedServer: Session['sharedServer'];
  expectedCliSessionId: Session['cliSessionId'];
  expectedLastTurn: Session['lastTurn'];
  expectedLastHumanMessageAt: Session['lastHumanMessageAt'];
}

/** Fields changed together when an ordinary topic shell becomes an Antigravity
 * shared attachment. A pre-adopt whole-row writer must not resurrect any part
 * of the old launch identity while the binding itself is retained. */
const ANTIGRAVITY_SHARED_BINDING_FIELDS = [
  'sharedServer', 'cliSessionId', 'cliId', 'workingDir',
  'cliRuntime', 'cliPathOverride', 'wrapperCli', 'cliLaunchMode',
  'model', 'reasoningEffort', 'qoderEffortIntent', 'serviceTier', 'agentFrozen',
  'adoptedFrom', 'existingAppServerEndpoint',
  'projectRouteRevision', 'projectImportSource', 'projectImportPending',
] as const;

/** Return the normalized Antigravity shared conversation IDs actively occupied
 *  by a session row (either a bound `sharedServer + cliSessionId` or a
 *  Checkpoint-2 `antigravitySharedOpening.phase === 'created'` reservation). */
function activeAntigravitySharedConversationIds(
  session: Pick<Session, 'status' | 'sharedServer' | 'cliSessionId' | 'antigravitySharedOpening'>,
): string[] {
  if (session.status !== 'active') return [];
  const ids = new Set<string>();
  if (
    session.sharedServer?.transport === 'agy-connect'
    && typeof session.cliSessionId === 'string'
    && session.cliSessionId.trim()
  ) {
    ids.add(session.cliSessionId.trim().toLowerCase());
  }
  if (
    session.antigravitySharedOpening?.phase === 'created'
    && typeof session.antigravitySharedOpening.conversationId === 'string'
    && session.antigravitySharedOpening.conversationId.trim()
  ) {
    ids.add(session.antigravitySharedOpening.conversationId.trim().toLowerCase());
  }
  return [...ids];
}

function findStoreAntigravitySharedConversationConflict(
  store: NonNullable<typeof ownStore>,
  sessionId: string,
  conversationIds: readonly string[],
): { conversationId: string; conflictSessionId: string } | undefined {
  const targets = new Set(
    conversationIds.map(id => id.trim().toLowerCase()).filter(Boolean),
  );
  if (targets.size === 0) return undefined;
  // Only active rows can occupy a shared conversation; closed history is
  // filtered at the SQL level so a routine metadata write on a bound session
  // stays proportional to live sessions instead of the whole archived history.
  for (const entry of store.selectActive.all('active') as Array<{ session_id: string; row: string }>) {
    if (entry.session_id === sessionId) continue;
    const other = JSON.parse(entry.row) as Session;
    for (const occupiedId of activeAntigravitySharedConversationIds(other)) {
      if (targets.has(occupiedId)) {
        return { conversationId: occupiedId, conflictSessionId: other.sessionId };
      }
    }
  }
  return undefined;
}

function preserveAntigravitySharedBinding(session: Session, durable: Session): Session {
  const bindingFields = Object.fromEntries(
    ANTIGRAVITY_SHARED_BINDING_FIELDS.map(key => [key, durable[key]]),
  );
  return { ...session, ...bindingFields };
}

function recordNativeP2pAdmissionFromCommittedRow(
  db: SqliteDatabaseLike,
  committed: string,
  messageId: string,
): void {
  const session = JSON.parse(committed) as Session;
  if (!nativeP2pAdmissionWrite(session, messageId)) {
    throw new Error('native_p2p_admission_turn_policy_missing');
  }
  db.prepare(`INSERT OR IGNORE INTO native_p2p_admissions(message_id, chat_id, session_id, created_at)
    VALUES(?, ?, ?, ?)`).run(messageId, session.chatId, session.sessionId, Date.now());
}

/** Exact durable native-P2P admission lookup used by the poller after a pending
 * marker survives a restart. Absence permits ingress; read errors fail closed. */
export function hasNativeP2pAdmission(
  appId: string,
  chatId: string,
  messageId: string,
  dataDir = config.session.dataDir,
): boolean {
  if (classifyStorePresence(appId, dataDir) === 'absent') return false;
  let db: SqliteDatabaseLike | undefined;
  const borrowed = currentAppId === appId && ownStore && storeDbPath(appId, dataDir) === getDbPath()
    ? ownStore.db : undefined;
  try {
    db = borrowed ?? openDbForRead(storeDbPath(appId, dataDir));
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='native_p2p_admissions'").get();
    if (!table) return false;
    const row = db.prepare('SELECT chat_id FROM native_p2p_admissions WHERE message_id=?')
      .get(messageId) as { chat_id: string } | undefined;
    if (!row) return false;
    if (row.chat_id !== chatId) throw new Error('native_p2p_admission_chat_mismatch');
    return true;
  } finally {
    if (db && !borrowed) db.close();
  }
}

/** Persist every conclusive non-admission outcome before the JSON cursor can
 * settle. Unlike a per-chat tombstone, this indexed row does not make the JSON
 * state file or its whole-file rewrite cost grow with historical contacts. */
export function recordNativeP2pSettlement(
  appId: string,
  chatId: string,
  messageId: string,
  dataDir = config.session.dataDir,
): void {
  let db: SqliteDatabaseLike | undefined;
  const dbPath = storeDbPath(appId, dataDir);
  const borrowed = currentAppId === appId && ownStore && dbPath === getDbPath()
    ? ownStore.db : undefined;
  try {
    if (!borrowed) mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    db = borrowed ?? openDbForOwnStore(dbPath);
    db.prepare(`INSERT OR IGNORE INTO native_p2p_settlements(message_id, chat_id, settled_at)
      VALUES(?, ?, ?)`).run(messageId, chatId, Date.now());
    const row = db.prepare('SELECT chat_id FROM native_p2p_settlements WHERE message_id=?')
      .get(messageId) as { chat_id: string } | undefined;
    if (!row || row.chat_id !== chatId) throw new Error('native_p2p_settlement_chat_mismatch');
  } finally {
    if (db && !borrowed) db.close();
  }
}

/** Exact durable settlement lookup used after capacity eviction. Read errors
 * fail closed; an id settled for another chat is never accepted as proof. */
export function hasNativeP2pSettlement(
  appId: string,
  chatId: string,
  messageId: string,
  dataDir = config.session.dataDir,
): boolean {
  if (classifyStorePresence(appId, dataDir) === 'absent') return false;
  let db: SqliteDatabaseLike | undefined;
  const borrowed = currentAppId === appId && ownStore && storeDbPath(appId, dataDir) === getDbPath()
    ? ownStore.db : undefined;
  try {
    db = borrowed ?? openDbForRead(storeDbPath(appId, dataDir));
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='native_p2p_settlements'").get();
    if (!table) return false;
    const row = db.prepare('SELECT chat_id FROM native_p2p_settlements WHERE message_id=?')
      .get(messageId) as { chat_id: string } | undefined;
    if (!row) return false;
    if (row.chat_id !== chatId) throw new Error('native_p2p_settlement_chat_mismatch');
    return true;
  } finally {
    if (db && !borrowed) db.close();
  }
}

function currentNativeP2pResetGeneration(db: SqliteDatabaseLike): number {
  const row = db.prepare('SELECT generation FROM native_p2p_reset_generations WHERE id=1')
    .get() as { generation: number } | undefined;
  return row?.generation ?? 0;
}

/** Confirmed-disable/owner-reset authority. Called under the JSON store lock so
 * an old pruning batch cannot re-tag its archive with the new generation. */
export function advanceNativeP2pResetGeneration(appId: string, dataDir = config.session.dataDir): void {
  let db: SqliteDatabaseLike | undefined;
  const dbPath = storeDbPath(appId, dataDir);
  const borrowed = currentAppId === appId && ownStore && dbPath === getDbPath()
    ? ownStore.db : undefined;
  try {
    if (!borrowed) mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    db = borrowed ?? openDbForOwnStore(dbPath);
    db.prepare(`INSERT INTO native_p2p_reset_generations(id, generation) VALUES(1, 1)
      ON CONFLICT(id) DO UPDATE SET generation=generation+1`).run();
  } finally {
    if (db && !borrowed) db.close();
  }
}

export function readNativeP2pResetGeneration(appId: string, dataDir = config.session.dataDir): number {
  if (classifyStorePresence(appId, dataDir) === 'absent') return 0;
  let db: SqliteDatabaseLike | undefined;
  const borrowed = currentAppId === appId && ownStore && storeDbPath(appId, dataDir) === getDbPath()
    ? ownStore.db : undefined;
  try {
    db = borrowed ?? openDbForRead(storeDbPath(appId, dataDir));
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='native_p2p_reset_generations'").get();
    return table ? currentNativeP2pResetGeneration(db) : 0;
  } finally {
    if (db && !borrowed) db.close();
  }
}

export type NativeP2pEvictedChatArchive = {
  chatId: string;
  watermarkMs: number;
  /** Effective topic position; undefined means it had caught up to watermark. */
  topicBaselineMs?: number;
  settled: readonly { id: string }[];
};

/** Archive legacy/current JSON cursors BEFORE capacity deletion. Each write is
 * idempotent, so a crash halfway through a batch is retried without losing the
 * still-untouched JSON. The watermark covers settled ids that already aged out. */
export function archiveNativeP2pEvictedChats(
  appId: string,
  ownerOpenId: string,
  epoch: number,
  resetGeneration: number,
  dataDir: string,
  chats: readonly NativeP2pEvictedChatArchive[],
): void {
  if (chats.length === 0) return;
  let db: SqliteDatabaseLike | undefined;
  const dbPath = storeDbPath(appId, dataDir);
  const borrowed = currentAppId === appId && ownStore && dbPath === getDbPath()
    ? ownStore.db : undefined;
  try {
    if (!borrowed) mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    db = borrowed ?? openDbForOwnStore(dbPath);
    const upsertWatermark = db.prepare(`INSERT INTO native_p2p_chat_watermarks(
        owner_open_id, epoch, reset_generation, chat_id, watermark_ms)
      VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(owner_open_id, epoch, reset_generation, chat_id) DO UPDATE SET
        watermark_ms=MAX(watermark_ms, excluded.watermark_ms)`);
    const upsertTopicBaseline = db.prepare(`INSERT INTO native_p2p_chat_topic_baselines(
        owner_open_id, epoch, reset_generation, chat_id, topic_baseline_ms)
      VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(owner_open_id, epoch, reset_generation, chat_id) DO UPDATE SET
        topic_baseline_ms=MAX(topic_baseline_ms, excluded.topic_baseline_ms)`);
    const insertSettlement = db.prepare(`INSERT OR IGNORE INTO native_p2p_settlements(
        message_id, chat_id, settled_at) VALUES(?, ?, ?)`);
    const selectSettlement = db.prepare('SELECT chat_id FROM native_p2p_settlements WHERE message_id=?');
    const settledAt = Date.now();
    for (const chat of chats) {
      upsertWatermark.run(ownerOpenId, epoch, resetGeneration, chat.chatId, chat.watermarkMs);
      // The optional JSON field means "caught up". Archive that effective value
      // too, so a later eviction cannot resurrect an older lagging baseline.
      upsertTopicBaseline.run(
        ownerOpenId, epoch, resetGeneration, chat.chatId, chat.topicBaselineMs ?? chat.watermarkMs,
      );
      for (const message of chat.settled) {
        insertSettlement.run(message.id, chat.chatId, settledAt);
        const row = selectSettlement.get(message.id) as { chat_id: string } | undefined;
        if (!row || row.chat_id !== chat.chatId) throw new Error('native_p2p_settlement_chat_mismatch');
      }
    }
  } finally {
    if (db && !borrowed) db.close();
  }
}

/** Read only the current owner/epoch archives needed by one discovery page. */
export function readNativeP2pChatWatermarks(
  appId: string,
  ownerOpenId: string,
  epoch: number,
  resetGeneration: number,
  chatIds: readonly string[],
  dataDir = config.session.dataDir,
): Map<string, number> {
  const result = new Map<string, number>();
  if (chatIds.length === 0 || classifyStorePresence(appId, dataDir) === 'absent') return result;
  let db: SqliteDatabaseLike | undefined;
  const borrowed = currentAppId === appId && ownStore && storeDbPath(appId, dataDir) === getDbPath()
    ? ownStore.db : undefined;
  try {
    db = borrowed ?? openDbForRead(storeDbPath(appId, dataDir));
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='native_p2p_chat_watermarks'").get();
    if (!table) return result;
    const select = db.prepare(`SELECT watermark_ms FROM native_p2p_chat_watermarks
      WHERE owner_open_id=? AND epoch=? AND reset_generation=? AND chat_id=?`);
    for (const chatId of chatIds) {
      const row = select.get(ownerOpenId, epoch, resetGeneration, chatId) as { watermark_ms: number } | undefined;
      if (row) result.set(chatId, row.watermark_ms);
    }
    return result;
  } finally {
    if (db && !borrowed) db.close();
  }
}

export function readNativeP2pChatTopicBaselines(
  appId: string,
  ownerOpenId: string,
  epoch: number,
  resetGeneration: number,
  chatIds: readonly string[],
  dataDir = config.session.dataDir,
): Map<string, number> {
  const result = new Map<string, number>();
  if (chatIds.length === 0 || classifyStorePresence(appId, dataDir) === 'absent') return result;
  let db: SqliteDatabaseLike | undefined;
  const borrowed = currentAppId === appId && ownStore && storeDbPath(appId, dataDir) === getDbPath()
    ? ownStore.db : undefined;
  try {
    db = borrowed ?? openDbForRead(storeDbPath(appId, dataDir));
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='native_p2p_chat_topic_baselines'").get();
    if (!table) return result;
    const select = db.prepare(`SELECT topic_baseline_ms FROM native_p2p_chat_topic_baselines
      WHERE owner_open_id=? AND epoch=? AND reset_generation=? AND chat_id=?`);
    for (const chatId of chatIds) {
      const row = select.get(ownerOpenId, epoch, resetGeneration, chatId) as { topic_baseline_ms: number } | undefined;
      if (row) result.set(chatId, row.topic_baseline_ms);
    }
    return result;
  } finally {
    if (db && !borrowed) db.close();
  }
}

/** Persist ONE changed row: a dirty-row upsert. A redundant update that leaves
 *  the serialized row identical skips the write — the daemon fires several
 *  updateSession() calls per inbound message (activity bump, pid, stream-card
 *  state, …) and many of them change nothing. */
function persistRow(session: Session, options: {
  modelPinWrite?: true;
  nativeP2pAdmission?: { messageId: string };
  sharedThreadOpeningWrite?: true;
  sessionTagWrite?: true;
  executionCapacityWrite?: true;
  legacyTMatesRetirementWrite?: true;
  initialEntryAgentHit?: SessionEntryAgentHit;
  promptInjectionWrite?: true;
  legacyCodexInstanceBindingRepair?: true;
  antigravitySharedBindingTransition?: AntigravitySharedBindingTransition;
  /** Only the project-import settlement writer may clear the pending marker on
   *  a shared row; stale metadata writes otherwise retain the durable value. */
  projectImportPendingWrite?: true;
} = {}): string {
  if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
  if (!ownStore) {
    throw new SessionStoreUnavailableError(
      new Error(`session store ${currentAppId ? getDbPath() : '<uninitialized>'} is not attached`),
    );
  }
  // Retirement is a terminal invariant even when the durable row has no marker yet.
  if (session.workspaceRetirement && session.status !== 'closed') throw new Error('workspace_retired');
  testOnlyBeforeRowPersist?.(session.sessionId);
  const cached = sessions.get(session.sessionId);
  const mayAcquireAntigravityOccupancy =
    options.antigravitySharedBindingTransition !== undefined
    || options.sharedThreadOpeningWrite === true
    || (session.status === 'active' && (
      activeAntigravitySharedConversationIds(session).length > 0
      || cached?.status === 'closed'
    ));
  const persistCommitted = (): string => {
    const committed = persistRowInner(session, options);
    if (options.nativeP2pAdmission) {
      recordNativeP2pAdmissionFromCommittedRow(
        ownStore!.db, committed, options.nativeP2pAdmission.messageId,
      );
    }
    return committed;
  };
  if ((mayAcquireAntigravityOccupancy || options.nativeP2pAdmission !== undefined)
      && !sqliteTransactionIsOpen(ownStore.db)) {
    return runOwnedWriteTransaction(ownStore, false, persistCommitted);
  }
  return persistCommitted();
}

function persistRowInner(session: Session, options: {
  modelPinWrite?: true;
  sharedThreadOpeningWrite?: true;
  sessionTagWrite?: true;
  executionCapacityWrite?: true;
  legacyTMatesRetirementWrite?: true;
  initialEntryAgentHit?: SessionEntryAgentHit;
  promptInjectionWrite?: true;
  legacyCodexInstanceBindingRepair?: true;
  antigravitySharedBindingTransition?: AntigravitySharedBindingTransition;
  projectImportPendingWrite?: true;
} = {}): string {
  const { modelPinWrite, sharedThreadOpeningWrite, sessionTagWrite, promptInjectionWrite, executionCapacityWrite, legacyCodexInstanceBindingRepair, legacyTMatesRetirementWrite } = options;
  if (!ownStore) {
    throw new SessionStoreUnavailableError(
      new Error(`session store ${currentAppId ? getDbPath() : '<uninitialized>'} is not attached`),
    );
  }
  // A fresh transaction row can predate a failed revocation. Strip the held
  // reply before either the durable write or the post-commit cache refresh.
  reapplySilentNextStepRevocation(session, sessions.get(session.sessionId)?.nextStepRevocations);
  const existing = ownStore.selectRow.get(session.sessionId) as { row: string } | undefined;
  let durableWasActive = false;
  let durableChatId: string | undefined;
  let validAntigravityOpeningCommit = false;
  const sharedBindingTransition = options.antigravitySharedBindingTransition;
  if (existing) {
    const durable = parseSessionRow(existing.row);
    reapplySilentNextStepRevocation(session, durable.nextStepRevocations);
    durableWasActive = durable.status === 'active';
    durableChatId = durable.chatId;
    // Attribution belongs to the first insert. Keep the in-memory row canonical
    // as well: atomic mutations publish this same object after commit.
    if (durable.entryAgentHit) session.entryAgentHit = durable.entryAgentHit;
    else delete session.entryAgentHit;
    if (durable.bytecloudBrokerStrict) session = { ...session, bytecloudBrokerStrict: true };
    if (durable.bytecloudBrokerColdStart) session = { ...session, bytecloudBrokerColdStart: true };
    if (durable.triggerEnvDigest) session = { ...session, triggerEnvDigest: durable.triggerEnvDigest };
    // A metadata snapshot taken before dispatch admission cannot erase the
    // only durable proof of ownership if the binding file rename was interrupted.
    if (durable.dispatchLaunchSpec && !session.dispatchLaunchSpec) {
      session.dispatchLaunchSpec = durable.dispatchLaunchSpec;
      session.reasoningEffort = durable.reasoningEffort;
    }
    // A worker may have allocated the trace after another writer read this row.
    if (durable.oncallTraceDir) {
      session = {
        ...session,
        oncallTraceDir: durable.oncallTraceDir,
        oncallTraceRoot: durable.oncallTraceRoot
          ?? (session.oncallTraceDir === durable.oncallTraceDir ? session.oncallTraceRoot : undefined),
      };
    }
    // Late metadata must not rewind creation or erase a received identity.
    const opening = durable.sharedThreadOpening;
    if (opening?.phase && !sharedThreadOpeningWrite) {
      session = { ...session, sharedThreadOpening: opening };
    }
    if (opening?.threadId && durable.existingAppServerEndpoint && !session.existingAppServerEndpoint) {
      session = { ...session, cliSessionId: durable.cliSessionId,
        existingAppServerEndpoint: durable.existingAppServerEndpoint };
    }
    const agyOpening = durable.antigravitySharedOpening;
    // Ordinary whole-row metadata writers must unconditionally inherit the
    // durable antigravitySharedOpening (including undefined or cleared phase)
    // so stale snapshots can never resurrect a cleared 'creating' or 'created'
    // opening after an explicit failure rollback or /adopt transition.
    if (!sharedThreadOpeningWrite && !sharedBindingTransition) {
      session = { ...session, antigravitySharedOpening: agyOpening };
    }
    validAntigravityOpeningCommit = sharedThreadOpeningWrite === true
      && !durable.sharedServer
      && session.sharedServer?.transport === 'agy-connect'
      && durable.status === 'active'
      && session.status === 'active'
      && agyOpening?.phase === 'created'
      && typeof agyOpening.conversationId === 'string'
      && agyOpening.conversationId.length > 0
      && agyOpening.conversationId === session.cliSessionId
      && agyOpening.serverFile === session.sharedServer.serverFile
      && agyOpening.home === session.sharedServer.home
      && (!durable.cliSessionId || durable.cliSessionId === session.cliSessionId);
    if (sharedBindingTransition) {
      // Raw-row CAS below protects the physical write; these checks protect its
      // meaning. A late rejection must not roll back over a close, re-adopt, or
      // a different conversation that became current after our snapshot.
      if (durable.status !== 'active' || session.status !== 'active'
        || agyOpening?.phase === 'creating'
        || !isDeepStrictEqual(durable.sharedServer, sharedBindingTransition.expectedSharedServer)
        || !isDeepStrictEqual(durable.cliSessionId, sharedBindingTransition.expectedCliSessionId)
        || !isDeepStrictEqual(durable.lastTurn, sharedBindingTransition.expectedLastTurn)
        || durable.lastHumanMessageAt !== sharedBindingTransition.expectedLastHumanMessageAt) {
        throw new Error('Antigravity shared binding transition no longer matches the durable session');
      }
    } else if (!validAntigravityOpeningCommit) {
      if (!durable.sharedServer && session.sharedServer) {
        throw new Error('Antigravity shared binding requires an explicit transition write');
      }
      if (durable.sharedServer) {
        const requestedPending = session.projectImportPending;
        session = preserveAntigravitySharedBinding(session, durable);
        if (options.projectImportPendingWrite) {
          session = { ...session, projectImportPending: requestedPending };
        }
      }
    }
    // Session attribution has one dedicated transactional writer. Ordinary
    // whole-row writers may carry a stale snapshot, so they cannot create,
    // erase, or rewind either submission counter.
    if (!sessionTagWrite) session = { ...session, sessionTag: durable.sessionTag };
    // Only explicit pin writers may change intent. Late metadata copies cannot
    // resurrect a cleared pin or erase a newer choice.
    if (!modelPinWrite) session = { ...session, modelPin: durable.modelPin };
    session = { ...session, codexAppFollowUpMode: durable.codexAppFollowUpMode };
    // Capacity has a transaction-owned journal. Ordinary whole-row metadata
    // writers cannot erase a wait/reservation or resurrect a released slot.
    if (!executionCapacityWrite) session = { ...session, executionCapacity: durable.executionCapacity };
    // The legacy TMates residual/outbox has the same write-ownership rule:
    // ordinary late snapshots may neither erase a pending warning nor resurrect
    // an acknowledged one. Only the explicit close park / delivery ack writers
    // may change these fields; the permanent residual survives the latter too.
    if (!legacyTMatesRetirementWrite) {
      session = {
        ...session,
        legacyTMatesResidual: durable.legacyTMatesResidual,
        legacyTMatesRetirementNotice: durable.legacyTMatesRetirementNotice,
      };
    }
    if (durable.creatorBirth) session = { ...session, creatorBirth: durable.creatorBirth };
    if (durable.workspaceRetirement) {
      if (session.status !== 'closed') throw new Error('workspace_retired');
      // Late whole-row writers may hold a pre-close copy. Retirement cannot
      // be erased by a stale metadata write or by changing workingDir.
      session = { ...session, workspaceRetirement: durable.workspaceRetirement };
    }
    // Preserve checkpoints owned by the specific compare-and-set writers.
    session = {
      ...session, deploymentContinuation: durable.deploymentContinuation,
      nativeStatusRelayWitness: durable.nativeStatusRelayWitness,
    };
    // Pre-migration whole-row writers must not erase the frozen input policy.
    if (!promptInjectionWrite) {
      session = { ...session,
        promptInjection: durable.promptInjectionUpdate ? durable.promptInjection : session.promptInjection ?? durable.promptInjection,
        promptInjectionUpdate: durable.promptInjectionUpdate };
    }
    if (durable.codexProfile !== undefined) {
      session = { ...session, codexProfile: durable.codexProfile, codexProfileHome: durable.codexProfileHome };
    }
    if (durable.cliId === 'codex' && durable.agentFrozen
      && (session.cliId === undefined || session.cliId === 'codex')
      && !session.existingAppServerEndpoint) {
      if (session.cliConfigDir !== undefined && session.cliConfigDir !== durable.cliConfigDir) {
        throw new Error('Codex config home is immutable');
      }
      // Metadata captured before the first launch must not erase the Home or
      // unfreeze the launch identity and send a resumed CLI to another root.
      session = { ...session, cliConfigDir: durable.cliConfigDir,
        cliId: durable.cliId, cliRuntime: durable.cliRuntime ?? session.cliRuntime,
        cliPathOverride: durable.cliPathOverride ?? session.cliPathOverride,
        wrapperCli: durable.wrapperCli, cliLaunchMode: durable.cliLaunchMode, agentFrozen: true };
    }
    if (session.serviceTier === undefined && durable.serviceTier !== undefined) {
      session = { ...session, serviceTier: durable.serviceTier };
    }
    // These fields are frozen with the sandbox decision. Ordinary whole-row
    // writers may hold a pre-migration or pre-rollback snapshot: carrying the
    // latest durable values prevents them from erasing OR resurrecting the
    // protected delivery policy. The dedicated unowned migration transaction
    // bypasses this merge deliberately; an intervening commit is still caught
    // by updateExact's raw-row CAS below.
    if (durable.sandbox !== undefined) {
      session = { ...session,
        protectedResults: durable.protectedResults,
        protectedResultTools: durable.protectedResultTools,
      };
    }
    if (durable.protectedHttpEgressPolicy !== undefined) {
      if (session.protectedHttpEgressPolicy !== undefined
        && !isDeepStrictEqual(
          session.protectedHttpEgressPolicy,
          durable.protectedHttpEgressPolicy,
        )) {
        throw new Error('Protected HTTP egress policy is immutable');
      }
      // The first successful freeze owns this field permanently. Whole-row
      // metadata writers created before that freeze must carry it forward,
      // while later writers may only replay the exact durable value.
      session = {
        ...session,
        protectedHttpEgressPolicy: durable.protectedHttpEgressPolicy,
      };
    }
    if (durable.cliInstanceBinding) {
      const allowedLegacyRepair = legacyCodexInstanceBindingRepair === true
        && durable.cliInstanceBinding.source === 'legacy'
        && session.cliInstanceBinding?.source === 'legacy';
      if (!allowedLegacyRepair) {
        if (session.cliInstanceBinding && JSON.stringify(session.cliInstanceBinding) !== JSON.stringify(durable.cliInstanceBinding)) {
          throw new Error('Codex instance binding is immutable');
        }
        // Whole-row writers may hold pre-migration objects. Carry forward the
        // complete routing identity rather than letting them erase one field.
        session = { ...session, cliInstanceBinding: durable.cliInstanceBinding, creationSource: durable.creationSource,
          cliId: durable.cliId, cliRuntime: durable.cliRuntime, cliPathOverride: durable.cliPathOverride,
          wrapperCli: durable.wrapperCli, cliLaunchMode: durable.cliLaunchMode, agentFrozen: durable.agentFrozen };
      }
    }
  } else {
    if (options.initialEntryAgentHit) session.entryAgentHit = options.initialEntryAgentHit;
    else delete session.entryAgentHit;
    if (session.nativeStatusRelayWitness !== undefined) {
      // A copied row cannot introduce a local process checkpoint.
      session = { ...session, nativeStatusRelayWitness: undefined };
    }
    if (!sessionTagWrite && session.sessionTag !== undefined) {
      // updateSession also supports inserting a brand-new row; keep that path
      // from becoming a second sessionTag writer.
      session = { ...session };
      delete session.sessionTag;
    }
  }
  if (ownStore.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='contracts'").get()) {
    const hit = ownStore.db.prepare('SELECT value,revision FROM contracts WHERE session_key=?').get(JSON.stringify([currentAppId, session.sessionId])) as { value: string; revision: number } | undefined;
    if (hit) {
      const canonical = JSON.parse(hit.value);
      if ((canonical.lifecycle === 'closed' && session.status !== 'closed')
        || (session.status === 'closed' && !['closing', 'closed'].includes(canonical.lifecycle))) throw new Error('session_lifecycle_requires_control_operation');
      session = { ...session, sessionLifecycle: canonical.lifecycle, sessionContractRevision: hit.revision };
    }
  }
  const store = ownStore;
  // Single unified cross-topic uniqueness check based on the FINAL row's active
  // shared-conversation occupancy. Unconditionally checking whenever the final
  // active row occupies an Antigravity shared conversation (bound `sharedServer
  // + cliSessionId` or `antigravitySharedOpening.phase === 'created'`) covers
  // Checkpoint 2 & 3, `/adopt`, `/adopt` rollback restoring a prior `created`
  // reservation, and `reactivateClosedSession` (even when contract lifecycle
  // flips `status` earlier in the same transaction) in a single scan.
  const nextOccupiedAntigravityIds = activeAntigravitySharedConversationIds(session);
  if (nextOccupiedAntigravityIds.length > 0) {
    if (!sqliteTransactionIsOpen(store.db)) {
      return runOwnedWriteTransaction(store, false, () => persistRowInner(session, options));
    }
    const conflict = findStoreAntigravitySharedConversationConflict(
      store,
      session.sessionId,
      nextOccupiedAntigravityIds,
    );
    if (conflict) {
      throw new Error(
        `Antigravity shared conversation ${conflict.conversationId} is already bound to active session ${conflict.conflictSessionId}`,
      );
    }
  }
  const json = JSON.stringify(session);
  const writeRow = (): void => {
    if (existing?.row === json) return;
    // Compare-and-set across the read/merge/write boundary. An offline writer
    // must not install a binding between our SELECT and an unconditional UPSERT.
    const result = existing
      ? store.updateExact.run(sessionStatusText(session), json, session.sessionId, existing.row)
      : store.insertNew.run(session.sessionId, sessionStatusText(session), json);
    if (Number(result.changes) !== 1) throw new Error('Session changed concurrently; routing write refused');
  };
  if (session.status === 'active' && (!durableWasActive || durableChatId !== session.chatId)) {
    withChatSessionCreationFenceSync(
      config.session.dataDir,
      session.chatId,
      sqliteTransactionIsOpen(ownStore.db),
      writeRow,
    );
    // Test hook: after the fenced row write, but still inside any outer transaction.
    testOnlyAfterChatCreationFence?.(session.sessionId);
  } else writeRow();
  return json;
}

interface SessionCreationIntent {
  source?: SessionCreationSource;
  inherit?: Session;
  /** The session this one takes over from in place (a directory switch). It keeps
   * serving the same people, so only who it is for carries over. */
  replaces?: Session;
  messageListenerRun?: Session['messageListenerRun'];
  messageListenerExecution?: Session['messageListenerExecution'];
  cliLaunchSnapshot?: Session['cliLaunchSnapshot'];
  entryAgentModel?: string;
  webhookEntry?: { connectorId: string; groupChatId?: string };
}

function initialEntryAgentHit(
  intent: SessionCreationIntent, chatId: string, chatType?: 'group' | 'p2p',
): SessionEntryAgentHit | undefined {
  const snapshot = intent.cliLaunchSnapshot;
  if (!snapshot?.entryAgent || intent.inherit) return;
  const selection = {
    ...(snapshot.entryAlias ? { entryAlias: snapshot.entryAlias } : {}),
    agent: structuredClone(snapshot.entryAgent), cliId: snapshot.cliId,
    model: intent.entryAgentModel ?? snapshot.model,
  };
  if (intent.source === 'ordinary-feishu' && chatType === 'group') {
    return { ...selection, source: 'feishu-mention', groupChatId: chatId };
  }
  if (intent.source === 'http' && intent.webhookEntry) {
    return { ...selection, source: 'webhook', ...intent.webhookEntry };
  }
}

export interface SessionBirthIntent extends SessionCreationIntent {
  triggerEnvDigest?: string;
  /** Substitute launch/delivery authority frozen in the same transaction as the
   * initial row; a later updateSession is not part of the safety boundary. */
  substituteTrigger?: Pick<
    SubstituteTrigger,
    | 'readOnly'
    | 'replyAsOwner'
    | 'ownerPolicy'
    | 'personalSubstitute'
    | 'sessionLane'
    | 'personalEvidence'
  >;
  /** Authenticated personal-substitute lane selected before session birth. */
  personalSubstituteSessionLane?: import('../core/personal-substitute-session-lane.js').PersonalSubstituteSessionLane;
  /** Trust evidence for a bare personal-lane command without a trigger. */
  personalSubstituteTrust?: import('../core/substitute-mode-policy.js').SubstituteReadOnlyTurnPolicy;
  /** Generic Bot read-only launch authority. Missing while sandbox=readonly
   * deliberately means restricted, so an unannotated cold start cannot run unrestricted. */
  botReadOnly?: import('../core/bot-read-only-admission.js').BotReadOnlyTurnDecision;
  /** Internal receiving component only; public ingress bodies never map these fields. */
  freezeCreator?: boolean; creatorFacts?: CreatorBirthFacts; creatorBirth?: CreatorBirth; creatorBirthAlarm?: string;
}

function creatorBirthWithinTransaction(facts?: CreatorBirthFacts, declaration?: CreatorBirth, legacy = false, alarm?: string): CreatorBirth {
  const db = ownStore!.db;
  db.exec('CREATE TABLE IF NOT EXISTS creator_birth_authority (id INTEGER PRIMARY KEY CHECK(id=1), key TEXT NOT NULL); CREATE TABLE IF NOT EXISTS creator_birth_nonces (nonce TEXT PRIMARY KEY, subject_id TEXT NOT NULL)');
  let authority = db.prepare('SELECT key FROM creator_birth_authority WHERE id=1').get() as { key: string } | undefined;
  if (!authority) {
    authority = { key: randomBytes(32).toString('base64url') };
    db.prepare('INSERT INTO creator_birth_authority(id,key) VALUES(1,?)').run(authority.key);
  }
  const candidate = declaration ?? sealCreatorBirth(resolveCreatorBirth(currentAppId!, facts, Date.now(), alarm), authority.key);
  if (alarm) logger.warn(`[creator-birth] receiver=${currentAppId} alarm=${alarm}; using receiver birth`);
  const verified = verifyCreatorBirth(candidate, { receiverBot: currentAppId!, key: authority.key, consume: nonce => {
    const result = db.prepare('INSERT OR IGNORE INTO creator_birth_nonces(nonce,subject_id) VALUES(?,?)').run(nonce, candidate.provenance?.evidenceId ?? 'unknown');
    return Number(result.changes) === 1;
  } });
  if (verified.ok && !legacy) return verified.birth;
  const birth = resolveCreatorBirth(currentAppId!, undefined, Date.now(), verified.ok ? undefined : verified.alarm);
  if (legacy) birth.provenance = { source: 'legacy', evidenceId: 'inflight_birth_missing_at_rollout' };
  const fallback = sealCreatorBirth(birth, authority.key);
  db.prepare('INSERT INTO creator_birth_nonces(nonce,subject_id) VALUES(?,?)').run(fallback.nonce, fallback.provenance.evidenceId);
  if (!verified.ok) logger.warn(`[creator-birth] receiver=${currentAppId} alarm=${verified.alarm}; using unattributed`);
  return fallback;
}

/** Freeze one existing birth without changing execution token/input/worker. */
/** Freeze one existing birth without changing execution token/input/worker.
 * When invoked inside a capacity housekeeping batch, the outer mutateExecutionCapacity
 * already holds an open BEGIN IMMEDIATE on this connection; opening
 * mutateOwnedSessionsAtomically's own transaction would fail with
 * "cannot start a transaction within a transaction" and kill every drain tick.
 * Assign the legacy birth on the batch's snapshot row in-transaction instead; the
 * outer commit persists the row together with the capacity projection. */
export function freezeLegacySessionCreatorBirth(sessionId: string): CreatorBirth {
  if (executionCapacityBatch) {
    const batchRow = executionCapacityBatch.rows.get(sessionId);
    if (!batchRow) throw new Error(`legacy birth freeze: capacity batch row missing for ${sessionId}`);
    batchRow.creatorBirth ??= creatorBirthWithinTransaction(undefined, undefined, true);
    return batchRow.creatorBirth;
  }
  const result = mutateOwnedSessionsAtomically([sessionId], rows => {
    const row = rows.get(sessionId)!;
    row.creatorBirth ??= creatorBirthWithinTransaction(undefined, undefined, true);
    return row.creatorBirth;
  });
  return result.result;
}

/** Receiver-owned generic subject birth, used by the same capacity authority. */
export function createOwnedCreatorBirth(botId: string, facts?: CreatorBirthFacts, declaration?: CreatorBirth): CreatorBirth {
  loadForWrite();
  if (botId !== currentAppId || !ownStore) throw new Error('creator birth requires the receiving owned Bot store');
  return runOwnedWriteTransaction(ownStore, false, () => creatorBirthWithinTransaction(facts, declaration));
}

/** Run birth is create-once in the receiving SQLite authority. Retries and
 * attempts reference its nonce; they never mint it from owner/lastCaller. */
export function freezeOwnedExecutionCreatorBirth(botId: string, birthId: string, facts?: CreatorBirthFacts, declaration?: CreatorBirth, alarm?: string): { birth: CreatorBirth; reference: import('../workflows/v3/runtime-host-contract.js').ExecutionCreatorBirthReference } {
  loadForWrite();
  if (botId !== currentAppId || !ownStore || !birthId || birthId.length > 1024) throw new Error('execution birth requires the receiving owned Bot store');
  return runOwnedWriteTransaction(ownStore, false, () => {
    const db = ownStore!.db;
    db.exec('CREATE TABLE IF NOT EXISTS execution_creator_births (birth_id TEXT PRIMARY KEY, birth TEXT NOT NULL)');
    const prior = db.prepare('SELECT birth FROM execution_creator_births WHERE birth_id=?').get(birthId) as { birth: string } | undefined;
    if (prior && birthId.startsWith('v3_run:') && (JSON.parse(prior.birth) as CreatorBirth).kind !== 'unattributed') {
      throw new Error('run_birth_authorization_required: prior attributed birth cannot be reissued without exact receiver authorization');
    }
    const birth = prior ? JSON.parse(prior.birth) as CreatorBirth : creatorBirthWithinTransaction(facts, declaration, false, alarm);
    if (!prior) db.prepare('INSERT INTO execution_creator_births(birth_id,birth) VALUES(?,?)').run(birthId, JSON.stringify(birth));
    return { birth, reference: { receiverBot: botId, birthId, nonce: birth.nonce } };
  });
}
function runBirthAuthorizationTables(): void {
  ownStore!.db.exec('CREATE TABLE IF NOT EXISTS execution_creator_births (birth_id TEXT PRIMARY KEY, birth TEXT NOT NULL); CREATE TABLE IF NOT EXISTS execution_birth_authorizations (nonce TEXT PRIMARY KEY, birth_id TEXT NOT NULL, evidence TEXT NOT NULL, signature TEXT NOT NULL, reference TEXT NOT NULL)');
}
function signRunBirthEvidence(evidence: RunBirthEvidence, reference: import('../workflows/v3/runtime-host-contract.js').ExecutionCreatorBirthReference): string {
  const authority = ownStore!.db.prepare('SELECT key FROM creator_birth_authority WHERE id=1').get() as { key: string } | undefined;
  if (!authority) throw new Error('receiver birth signing authority unavailable');
  return createHmac('sha256', authority.key).update(JSON.stringify(['botmux-run-birth-authorization/v1', evidence, reference])).digest('base64url');
}
/** One BEGIN IMMEDIATE validates the closure-backed receiver context, consumes
 * its one-use nonce and freezes the birth/ref. No nested transaction or history issuer. */
export function consumeOwnedRunBirthAuthorization(authorization: ReceiverRunBirthAuthorization, expected: RunBirthEvidence['context']): { birth: CreatorBirth; reference: import('../workflows/v3/runtime-host-contract.js').ExecutionCreatorBirthReference } {
  loadForWrite();
  const evidence = receiverRunBirthEvidence(authorization);
  if (!evidence || evidence.context.receiverBot !== currentAppId || !ownStore
    || runBirthDigest(evidence.context) !== runBirthDigest(expected)) throw new Error('run birth authorization/context unverified');
  return runOwnedWriteTransaction(ownStore, false, () => {
    // Check again immediately before the atomic consume, including live generation/cancellation.
    if (!receiverRunBirthEvidence(authorization)) throw new Error('run birth current authorization changed');
    runBirthAuthorizationTables();
    const db = ownStore!.db;
    const birthId = `v3_run:${evidence.context.runId}`;
    const replay = db.prepare('SELECT evidence,signature,reference FROM execution_birth_authorizations WHERE nonce=?').get(evidence.authorizationNonce) as { evidence: string; signature: string; reference: string } | undefined;
    if (replay) {
      const stored = JSON.parse(replay.evidence) as RunBirthEvidence;
      const reference = JSON.parse(replay.reference) as import('../workflows/v3/runtime-host-contract.js').ExecutionCreatorBirthReference;
      if (runBirthDigest(stored) !== runBirthDigest(evidence) || replay.signature !== signRunBirthEvidence(stored, reference)) throw new Error('run birth nonce replay context mismatch');
      const birth = readOwnedExecutionCreatorBirth(reference);
      if (!birth) throw new Error('consumed run birth missing');
      return { birth, reference };
    }
    // A fresh receiver process has no WeakMap handle, but a revalidated exact
    // event/action/context may retry the already consumed durable authorization.
    const correlated = db.prepare('SELECT nonce,evidence,signature,reference FROM execution_birth_authorizations WHERE birth_id=?').all(birthId) as Array<{ nonce: string; evidence: string; signature: string; reference: string }>;
    if (correlated.length > 1) throw new Error('run birth durable authorization correlation ambiguous');
    if (correlated.length === 1) {
      const row = correlated[0];
      const stored = JSON.parse(row.evidence) as RunBirthEvidence;
      const reference = JSON.parse(row.reference) as import('../workflows/v3/runtime-host-contract.js').ExecutionCreatorBirthReference;
      if (runBirthDigest(stored.context) === runBirthDigest(evidence.context)
        && runBirthDigest({ facts: stored.facts }) === runBirthDigest({ facts: evidence.facts })
        && stored.authorizationNonce === row.nonce && reference.receiverBot === currentAppId && reference.birthId === birthId
        && row.signature === signRunBirthEvidence(stored, reference)) {
        const birth = readOwnedExecutionCreatorBirth(reference);
        if (!birth) throw new Error('consumed correlated run birth missing');
        return { birth, reference };
      }
    }
    if (evidence.expiresAt <= Date.now() || evidence.issuedAt > Date.now() + 5_000) throw new Error('run birth authorization expired');
    const prior = db.prepare('SELECT birth FROM execution_creator_births WHERE birth_id=?').get(birthId) as { birth: string } | undefined;
    // A new nonce cannot legitimize an old, uncorrelated (possibly poisoned) attributed row.
    if (prior) throw new Error('run birth immutable prior requires the original authorization nonce');
    const birth = creatorBirthWithinTransaction(evidence.facts, undefined, false,
      evidence.facts ? undefined : 'run_authorization_creator_unattributed');
    const reference = { receiverBot: currentAppId!, birthId, nonce: birth.nonce };
    db.prepare('INSERT INTO execution_creator_births(birth_id,birth) VALUES(?,?)').run(birthId, JSON.stringify(birth));
    db.prepare('INSERT INTO execution_birth_authorizations(nonce,birth_id,evidence,signature,reference) VALUES(?,?,?,?,?)')
      .run(evidence.authorizationNonce, birthId, JSON.stringify(evidence), signRunBirthEvidence(evidence, reference), JSON.stringify(reference));
    return { birth, reference };
  });
}
/** Allocation reads the actual immutable envelope's binding and scope, not prepared.snapshot.
 * Unknown legacy births remain capped; an uncorrelated attributed prior row never grants attribution. */
export function readOwnedAuthorizedRunCreatorBirth(reference: import('../workflows/v3/runtime-host-contract.js').ExecutionCreatorBirthReference, actual: { runId: string; binding?: import('../workflows/v3/grill-state.js').RunChatBinding; scopeDigest: string; action: string }): CreatorBirth | undefined {
  loadForWrite();
  if (reference.receiverBot !== currentAppId || reference.birthId !== `v3_run:${actual.runId}` || !ownStore) return undefined;
  const birth = readOwnedExecutionCreatorBirth(reference);
  if (!birth) return undefined;
  const table = ownStore.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_birth_authorizations'").get();
  if (!table) return birth.kind === 'unattributed' ? birth : undefined;
  const rows = ownStore.db.prepare('SELECT evidence,signature,reference FROM execution_birth_authorizations WHERE birth_id=?').all(reference.birthId) as Array<{ evidence: string; signature: string; reference: string }>;
  for (const row of rows) {
    const evidence = JSON.parse(row.evidence) as RunBirthEvidence;
    const storedRef = JSON.parse(row.reference) as typeof reference;
    if (runBirthDigest(storedRef) !== runBirthDigest(reference) || row.signature !== signRunBirthEvidence(evidence, storedRef)) continue;
    const context = evidence.context;
    if (context.receiverBot !== currentAppId || context.runId !== actual.runId
      || context.sessionId !== (actual.binding?.sessionId ?? null)
      || runBirthDigest(context.binding) !== runBirthDigest(canonicalRunBirthBinding(actual.binding))
      || context.scopeDigest !== actual.scopeDigest || context.action !== actual.action || context.turnId !== context.birthEventId
      || (birth.kind !== 'unattributed' && runBirthDigest(evidence.facts) !== runBirthDigest({ receiverBot: birth.receiverBot,
        kind: birth.kind, stableId: birth.stableId, source: birth.provenance.source, evidenceId: birth.provenance.evidenceId }))) continue;
    return birth;
  }
  return undefined;
}
export function readOwnedExecutionCreatorBirth(reference: import('../workflows/v3/runtime-host-contract.js').ExecutionCreatorBirthReference): CreatorBirth | undefined {
  loadForWrite();
  if (reference.receiverBot !== currentAppId || !ownStore) return undefined;
  const session = getOwnedSession(reference.birthId);
  if (session?.creatorBirth?.nonce === reference.nonce) return structuredClone(session.creatorBirth);
  const table = ownStore.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_creator_births'").get();
  if (!table) return undefined;
  const stored = ownStore.db.prepare('SELECT birth FROM execution_creator_births WHERE birth_id=?').get(reference.birthId) as { birth: string } | undefined;
  const birth = stored ? JSON.parse(stored.birth) as CreatorBirth : undefined;
  if (birth?.receiverBot !== reference.receiverBot || birth.nonce !== reference.nonce) return undefined;
  if (reference.birthId.startsWith('v3_run:') && birth.kind !== 'unattributed') {
    const correlated = ownStore.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_birth_authorizations'").get();
    if (!correlated) return undefined;
    const rows = ownStore.db.prepare('SELECT evidence,signature,reference FROM execution_birth_authorizations WHERE birth_id=?').all(reference.birthId) as Array<{ evidence: string; signature: string; reference: string }>;
    const valid = rows.some(row => {
      const evidence = JSON.parse(row.evidence) as RunBirthEvidence;
      const ref = JSON.parse(row.reference) as typeof reference;
      return runBirthDigest(ref) === runBirthDigest(reference) && row.signature === signRunBirthEvidence(evidence, ref)
        && evidence.context.receiverBot === reference.receiverBot && `v3_run:${evidence.context.runId}` === reference.birthId
        && evidence.context.turnId === evidence.context.birthEventId
        && runBirthDigest(evidence.facts) === runBirthDigest({ receiverBot: birth.receiverBot, kind: birth.kind,
          stableId: birth.stableId, source: birth.provenance.source, evidenceId: birth.provenance.evidenceId });
    });
    if (!valid) return undefined;
  }
  return birth;
}

/** Trust authority frozen alongside a Bot read-only decision at birth. The
 * im-user-bridge evidence is authenticated per inbound turn and is the only
 * proof a worker may trust for a human chat the Bot is not a member of; without
 * it the worker would re-probe via Bot OpenAPI and fail closed to unknown. */
function birthReadOnlyTurnTrust(
  intent: SessionBirthIntent,
): SubstituteReadOnlyTurnPolicy | undefined {
  const bridge = intent.substituteTrigger?.personalEvidence?.bridge;
  if (!bridge) return intent.personalSubstituteTrust;
  const provided = intent.personalSubstituteTrust;
  const bridgeExternal = bridge.external === true;
  return {
    external: provided?.external ?? bridgeExternal,
    trust: provided?.trust ?? (bridgeExternal ? 'external' : 'internal'),
    source: provided?.source ?? 'im-user-bridge',
  };
}

function buildNewSession(
  chatId: string,
  rootMessageId: string,
  title: string,
  chatType?: 'group' | 'p2p',
  scope?: 'thread' | 'chat',
  intent: SessionBirthIntent = {},
): Session {
  const bot = configuredCodexInstanceBot(currentAppId);
  const source = intent.source ?? 'other';
  const triggerEnvDigest = intent.triggerEnvDigest ?? intent.inherit?.triggerEnvDigest;
  const selected = intent.cliLaunchSnapshot;
  const effectiveCliId = selected?.cliId ?? bot?.cliId;
  const useBotCodex = bot?.cliId === 'codex' && effectiveCliId === 'codex' && !selected?.wrapperCli;
  const useBotAntigravity = bot?.cliId === 'antigravity' && effectiveCliId === 'antigravity' && !selected?.wrapperCli;
  const initial = intent.inherit ? {
    cliInstanceBinding: intent.inherit.cliInstanceBinding,
    cliId: intent.inherit.cliId, cliRuntime: intent.inherit.cliRuntime, cliPathOverride: intent.inherit.cliPathOverride,
    wrapperCli: intent.inherit.wrapperCli, cliLaunchMode: intent.inherit.cliLaunchMode, agentFrozen: intent.inherit.agentFrozen, creationSource: 'fork' as const,
    // Preserve the source name (including an empty relay tombstone) only within
    // the same chat. A cross-chat fork starts with its own explicit tombstone.
    chatDisplayName: intent.inherit.chatId === chatId ? intent.inherit.chatDisplayName : '',
  } : bot && (!selected || useBotCodex) ? newSessionCodexInstanceState(bot, source) : {};
  const session: Session = {
    sessionId: randomUUID(),
    ...(triggerEnvDigest ? { triggerEnvDigest } : {}),
    ...(intent.messageListenerRun ? { messageListenerRun: { ...intent.messageListenerRun } } : {}),
    ...(intent.messageListenerExecution ? { messageListenerExecution: { ...intent.messageListenerExecution } } : {}),
    ...(intent.messageListenerExecution ? { messageListenerExecutions: {
      [intent.messageListenerExecution.turnId]: { ...intent.messageListenerExecution },
    } } : {}),
    chatId,
    chatType,
    rootMessageId,
    scope,
    title,
    status: 'active',
    createdAt: new Date().toISOString(),
    creationSource: source,
    workingDirSource: 'pinned',
    codexProfile: intent.inherit ? intent.inherit.codexProfile ?? null : source === 'external' || selected ? null : bot?.codexProfile ?? null,
    codexProfileHome: intent.inherit ? intent.inherit.codexProfileHome : source !== 'external' && !selected && bot?.codexProfile ? resolveCodexProfileHome(bot) : undefined,
    promptInjection: intent.inherit ? intent.inherit.promptInjection ?? 'default'
      : bot?.promptInjection ?? 'default',
    ...initial,
    ...(selected ? {
      cliLaunchSnapshot: { ...selected, launchShell: bot?.launchShell ?? null, startupCommands: [...(bot?.startupCommands ?? [])] },
      cliId: selected.cliId,
      cliRuntime: selected.cliRuntime ?? undefined,
      cliPathOverride: selected.cliPathOverride ?? undefined,
      wrapperCli: selected.wrapperCli ?? undefined,
      cliLaunchMode: selected.cliLaunchMode ?? undefined,
      cliConfigDir: selected.cliConfigDir ?? undefined,
      model: selected.model ?? undefined,
      reasoningEffort: selected.reasoningEffort ?? undefined,
    } : {}),
  };
  if ((intent.freezeCreator || intent.creatorFacts || intent.creatorBirth || intent.source)
    && resolveExecutionConcurrencyPolicy(readGlobalConfig().executionConcurrency, bot?.executionConcurrency).enabled) {
    session.creatorBirth = creatorBirthWithinTransaction(intent.creatorFacts, intent.creatorBirth, false, intent.creatorBirthAlarm);
  }
  if (!intent.inherit && source === 'ordinary-feishu' && useBotCodex
    && isCodexExistingAppServerConfig(bot?.existingAppServer)
    && bot.existingAppServer.newTopics === 'create') {
    session.cliId = 'codex';
    session.sharedThreadOpening = { endpoint: bot.existingAppServer.endpoint };
  }
  if (!intent.inherit && source === 'ordinary-feishu' && useBotAntigravity
    && isAntigravityExistingAppServerConfig(bot?.existingAppServer)
    && bot.existingAppServer.newTopics === 'create') {
    session.cliId = 'antigravity';
    session.antigravitySharedOpening = { serverFile: bot.existingAppServer.serverFile };
  }
  if (source !== 'external' && isCodexServiceTierCliId(effectiveCliId)) {
    session.serviceTier = bot?.serviceTier ?? 'inherit';
  } else {
    delete session.serviceTier;
  }
  if (chatType !== 'p2p' && scope !== 'chat') {
    const models = resolveGroupDefaultModels?.(chatId);
    if (models && Object.keys(models).length) session.groupDefaultModels = structuredClone(models);
  }
  const laneSource = intent.inherit ?? intent.replaces;
  const inheritedReadOnlyLane = laneSource?.readOnlySessionLane;
  if (inheritedReadOnlyLane !== undefined || laneSource?.substituteReadOnly || laneSource?.guestGuard) {
    // Legacy personal-substitute rows can carry only the marker. Persist the
    // complete restricted policy in the FIRST row write; a later launch-config
    // copy is too late if the process crashes between the two writes.
    if (inheritedReadOnlyLane !== undefined) {
      session.readOnlySessionLane = inheritedReadOnlyLane;
    } else if (laneSource?.substituteReadOnly && !laneSource.personalSubstituteSessionLane) {
      // Marker-only legacy rows imply the Bot read-only lane. Explicit-policy
      // personal rows carry their privilege in personalSubstituteSessionLane.
      session.readOnlySessionLane = 'read-only';
    }
    session.substituteReadOnly = laneSource!.substituteReadOnly
      ? structuredClone(laneSource!.substituteReadOnly) : undefined;
    session.guestGuard = laneSource!.guestGuard ? structuredClone(laneSource!.guestGuard) : undefined;
    session.readOnlyTools = laneSource!.readOnlyTools
      ? structuredClone(laneSource!.readOnlyTools) : undefined;
    session.readOnlyExtensions = laneSource!.readOnlyExtensions
      ? structuredClone(laneSource!.readOnlyExtensions) : undefined;
    session.substituteTranscriptDelivery = laneSource!.substituteTranscriptDelivery;
  } else {
    // Personal-substitute lanes arrive on the bare-command intent field, on the
    // trigger for normal inbound /bot turns (the daemon leaves the top-level
    // field unset on that path), or on the inherit row for fork/failed-turn
    // recovery births (those intents carry only `inherit`). Read all three so
    // the Bot policy below cannot miss the lane and stamp the legacy sandbox
    // floor on an owner session the daemon admitted as unrestricted.
    const personalLane = intent.personalSubstituteSessionLane
      ?? (intent.substituteTrigger?.personalSubstitute === true
        ? intent.substituteTrigger.sessionLane
        : undefined)
      ?? laneSource?.personalSubstituteSessionLane;
    if (personalLane) session.personalSubstituteSessionLane = personalLane;
    const ordinaryGuestPolicyRestricted = !intent.substituteTrigger && !personalLane
      && isGuestRestrictingPolicy(bot?.guestToolPolicy);
    const personalReadOnly = personalLane === 'read-only';
    // Explicit Bot policy owns personal lanes: daemon.resolveDaemonBotReadOnly
    // returns no Bot decision for them, and the trigger's readOnly trust marker
    // carries the restriction. Legacy configs without guestToolPolicy keep the
    // old sandbox floor until that explicit policy exists.
    const explicitPolicyOwnsPersonalLane = bot?.guestToolPolicy !== undefined
      && (intent.substituteTrigger?.personalSubstitute === true || personalLane !== undefined);
    const legacyReadOnlyFloor = bot?.sandbox === 'readonly'
      && (!personalLane || bot?.guestToolPolicy === undefined);
    const botReadOnly = intent.botReadOnly
      ?? (explicitPolicyOwnsPersonalLane
        ? undefined
        : (personalReadOnly
          ? { active: true as const, readOnly: true, lane: 'read-only' as const }
          : ((legacyReadOnlyFloor || ordinaryGuestPolicyRestricted)
            ? botReadOnlyTurnDecision({ sandbox: bot?.sandbox, guestToolPolicy: bot?.guestToolPolicy, restricted: true })
            : undefined)));
    freezeBotReadOnlySessionPolicy(session, botReadOnly, birthReadOnlyTurnTrust(intent));
    if ((botReadOnly && botReadOnly.lane !== 'guarded') || intent.substituteTrigger?.readOnly) {
      session.readOnlyTools = effectiveReadOnlyToolOptions(bot?.readOnlyTools);
      session.readOnlyExtensions = structuredClone(bot?.readOnlyExtensions ?? []);
    }
    // Explicit guestToolPolicy suppresses the Bot lane decision, but a bare
    // personal-lane command has no substituteTrigger to carry the marker. Freeze
    // the authenticated bare-command trust (fail closed to unknown when evidence
    // is absent) so worker launch still applies the read-only grants and the
    // dequeue trust gate has an authority to check. The personal lane stays the
    // routing anchor; readOnlySessionLane is intentionally left unset. Trigger
    // births rely on the admission-frozen trigger.readOnly and deliberately do
    // not synthesize a marker here.
    if (!intent.substituteTrigger
      && explicitPolicyOwnsPersonalLane
      && personalReadOnly
      && !session.substituteReadOnly) {
      const trust = birthReadOnlyTurnTrust(intent)
        ?? { external: true, trust: 'unknown' as const };
      session.substituteReadOnly = { schemaVersion: 1, ...trust };
      session.substituteTranscriptDelivery = true;
      session.readOnlyTools = effectiveReadOnlyToolOptions(bot?.readOnlyTools);
      session.readOnlyExtensions = structuredClone(bot?.readOnlyExtensions ?? []);
    }
    if (!intent.substituteTrigger && personalLane === 'guarded' && !session.guestGuard) {
      session.guestGuard = {
        schemaVersion: 1,
        ...(birthReadOnlyTurnTrust(intent) ?? { external: true, trust: 'unknown' as const }),
      };
    }
  }
  // Fork/recovery children must keep the personal lane even when the row has no
  // Bot read-only lane/marker (explicit guestToolPolicy owns that shape).
  if (laneSource?.personalSubstituteSessionLane) {
    session.personalSubstituteSessionLane = laneSource.personalSubstituteSessionLane;
  }
  freezeSubstituteSessionPolicy(session, intent.substituteTrigger);
  return session;
}

export function createSession(
  chatId: string,
  rootMessageId: string,
  title: string,
  chatType?: 'group' | 'p2p',
  scope?: 'thread' | 'chat',
  intent: SessionBirthIntent = {},
): Session {
  loadForWrite();
  const session = runOwnedWriteTransaction(ownStore!, false, () => {
    const created = buildNewSession(chatId, rootMessageId, title, chatType, scope, intent);
    persistRow(created, { initialEntryAgentHit: initialEntryAgentHit(intent, chatId, chatType) });
    return created;
  });
  sessions.set(session.sessionId, session);
  logger.info(`Created session ${session.sessionId} (thread: ${rootMessageId})`);
  return session;
}

/** Internal execution birth never inherits a conversational owner or chat merge.
 * Only the host control ledger supplies this binding, not a model RPC body. */
export interface InternalTaskSessionBinding {
  sourceAppId: string; parentTaskId: string; taskId: string; planRevision: number; attempt: number; eventId: string;
}
export interface InternalTaskSessionMarker extends InternalTaskSessionBinding {
  phase: 'reserved' | 'dispatching' | 'submitted'; dispatchToken?: string;
  authorityMode?: 'independent' | 'original-user'; authorityBindingId?: string;
}
export type InternalTaskSession = Session & { internalTask: InternalTaskSessionMarker };
export function hasInternalTaskSessionBinding(session: Session): boolean {
  return Object.hasOwn(session, 'internalTask');
}
export function createInternalTaskSession(input: {
  sessionId: string; larkAppId: string; chatId: string; rootMessageId: string; title: string;
  workingDir: string; binding: InternalTaskSessionBinding;
}): InternalTaskSession {
  if (currentAppId !== input.larkAppId || !/^[a-f0-9-]{36}$/.test(input.sessionId)
    || !input.chatId || !input.rootMessageId || !input.workingDir || !input.binding.sourceAppId
    || !input.binding.parentTaskId || !input.binding.taskId || !input.binding.eventId
    || !Number.isSafeInteger(input.binding.planRevision) || input.binding.planRevision < 1
    || !Number.isSafeInteger(input.binding.attempt) || input.binding.attempt < 1) throw new Error('invalid_internal_session_birth');
  loadForWrite();
  const session = runOwnedWriteTransaction(ownStore!, false, () => {
    const existing = ownStore!.selectRow.get(input.sessionId) as { row: string } | undefined;
    if (existing) {
      const stored = JSON.parse(existing.row) as InternalTaskSession;
      if (stored.larkAppId !== input.larkAppId || stored.chatId !== input.chatId || stored.rootMessageId !== input.rootMessageId
        || stored.workingDir !== input.workingDir || !stored.internalTask
        || Object.entries(input.binding).some(([key, value]) => stored.internalTask[key as keyof InternalTaskSessionBinding] !== value)) throw new Error('internal_session_identity_conflict');
      return stored;
    }
    const created = buildNewSession(input.chatId, input.rootMessageId, input.title, 'group', 'thread', {
      source: 'other', freezeCreator: true,
      creatorFacts: { receiverBot: input.larkAppId, kind: 'connector/service', stableId: `internal:${input.binding.sourceAppId}`,
        source: 'service', evidenceId: input.binding.eventId },
    }) as InternalTaskSession;
    created.sessionId = input.sessionId; created.larkAppId = input.larkAppId;
    created.workingDir = input.workingDir; created.promptInjection = 'none';
    created.internalTask = { ...input.binding, phase: 'reserved' };
    persistRow(created); return created;
  });
  sessions.set(session.sessionId, session); return session;
}
/** The launch boundary is irreversible without native receipt reconciliation. */
export function claimInternalTaskSessionStart(sessionId: string, dispatchToken: string,
  authority: { mode: 'independent' | 'original-user'; bindingId?: string }): boolean {
  if (typeof dispatchToken !== 'string' || !dispatchToken || !authority || !['independent', 'original-user'].includes(authority.mode)
    || (authority.mode === 'original-user' && (typeof authority.bindingId !== 'string' || !authority.bindingId))) throw new Error('internal_session_authority_missing');
  return mutateOwnedSessionsAtomically([sessionId], rows => {
    const session = rows.get(sessionId) as InternalTaskSession;
    if (!session.internalTask || session.status !== 'active' || session.internalTask.phase !== 'reserved') return false;
    session.internalTask.phase = 'dispatching'; session.internalTask.dispatchToken = dispatchToken;
    session.internalTask.authorityMode = authority.mode;
    if (authority.bindingId) session.internalTask.authorityBindingId = authority.bindingId;
    return true;
  }).result;
}
export function markInternalTaskSessionSubmitted(sessionId: string, dispatchToken: string): void {
  mutateOwnedSessionsAtomically([sessionId], rows => {
    const session = rows.get(sessionId) as InternalTaskSession;
    if (!session.internalTask || session.internalTask.phase !== 'dispatching' || session.internalTask.dispatchToken !== dispatchToken) throw new Error('internal_session_dispatch_claim_lost');
    session.internalTask.phase = 'submitted';
  });
}

/**
 * Create one session and mutate a fixed set of existing owned sessions in the
 * same transaction. The new row is invisible to the cache until COMMIT.
 *
 * This is deliberately separate from createSession(): callers that publish a
 * child whose safety metadata lives on its parent must not leave a crash
 * window in which the child is durable but the parent-side authority is not.
 */
export function createSessionWithOwnedMutation<T>(
  args: {
    chatId: string;
    rootMessageId: string;
    title: string;
    chatType?: 'group' | 'p2p';
    scope?: 'thread' | 'chat';
    intent?: SessionBirthIntent;
    ownedSessionIds: readonly string[];
    /** Fail fast with SessionStoreBusyError instead of blocking the daemon's
     * event loop behind the connection's normal busy_timeout. */
    nonblocking?: boolean;
  },
  mutate: (fresh: Map<string, Session>, created: Session) => T,
): { session: Session; result: T; rows: Map<string, Session> } {
  loadForWrite();
  const unique = [...new Set(args.ownedSessionIds)];
  if (unique.length !== args.ownedSessionIds.length) {
    throw new Error('duplicate session id in atomic session creation');
  }
  const store = ownStore;
  if (!store) {
    throw new SessionStoreUnavailableError(new Error('owned session store is not attached'));
  }
  let created!: Session;
  const fresh = new Map<string, Session>();
  let result!: T;
  runOwnedWriteTransaction(store, args.nonblocking === true, () => {
    created = buildNewSession(args.chatId, args.rootMessageId, args.title, args.chatType, args.scope, args.intent);
    for (const sessionId of unique) {
      const hit = store.selectRow.get(sessionId) as { row: string } | undefined;
      if (!hit) throw new Error(`atomic session creation cannot find ${sessionId}`);
      fresh.set(sessionId, structuredClone(parseSessionRow(hit.row)));
    }
    result = mutate(fresh, created);
    for (const row of fresh.values()) persistRow(row);
    persistRow(created);
  });
  for (const [sessionId, row] of fresh) {
    const cached = sessions.get(sessionId);
    if (cached) {
      for (const key of Object.keys(cached)) delete (cached as unknown as Record<string, unknown>)[key];
      Object.assign(cached, structuredClone(row));
      fresh.set(sessionId, cached);
    } else {
      sessions.set(sessionId, row);
    }
  }
  sessions.set(created.sessionId, created);
  logger.info(`Created session ${created.sessionId} (thread: ${args.rootMessageId})`);
  return { session: created, result, rows: fresh };
}

/** Create the target-side dispatch session with its durable owner marker in one row write. */
export function createDispatchLaunchSession(input: {
  dispatchId: string;
  chatId: string;
  rootMessageId: string;
  title: string;
  chatType: 'group' | 'p2p';
  workingDir: string;
  larkAppId: string;
  sandbox: import('../bot-registry.js').BotConfig['sandbox'];
  promptInjection?: Session['promptInjection'];
  guestToolPolicy?: import('../core/guest-tool-policy.js').GuestToolPolicy;
  requestedOverride: import('../core/dispatch-launch-contract.js').DispatchLaunchRequestedOverride | null;
  effectiveOverride: import('../core/dispatch-launch-contract.js').DispatchLaunchEffectiveOverride | null;
  createdAt: string;
  expiresAt: string;
}): Session {
  if (input.sandbox === 'readonly' || isGuestRestrictingPolicy(input.guestToolPolicy)) {
    throw new Error('dispatch launch does not support readonly or guarded guest tool policy sessions');
  }
  loadForWrite();
  const session: Session = {
    sessionId: randomUUID(), dispatchLaunchId: input.dispatchId, chatId: input.chatId,
    chatType: input.chatType, rootMessageId: input.rootMessageId, scope: 'thread',
    title: input.title, status: 'active', createdAt: new Date().toISOString(),
    workingDir: input.workingDir, larkAppId: input.larkAppId,
    ...(input.promptInjection ? { promptInjection: input.promptInjection } : {}),
  };
  if (input.effectiveOverride && input.requestedOverride) {
    session.reasoningEffort = input.effectiveOverride.reasoningEffort;
    session.dispatchLaunchSpec = {
      version: 1, targetLarkAppId: input.larkAppId, chatId: input.chatId,
      rootMessageId: input.rootMessageId, requested: input.requestedOverride,
      effective: input.effectiveOverride, createdAt: input.createdAt, expiresAt: input.expiresAt,
    };
  }
  persistRow(session);
  sessions.set(session.sessionId, session);
  logger.info(`Created dispatch launch session ${session.sessionId} (thread: ${input.rootMessageId})`);
  return session;
}

/** Called under the dispatch binding lock. A crash after the SQLite commit but
 *  before the JSON rename leaves the session row as the only ownership proof.
 *  Include closed rows: closing the first session must not re-arm its launch. */
export function persistDispatchLaunchBinding(session: Session): boolean {
  const spec = session.dispatchLaunchSpec;
  if (!spec || currentAppId !== spec.targetLarkAppId || session.status !== 'active'
      || session.chatId !== spec.chatId || session.rootMessageId !== spec.rootMessageId) return false;
  const matches = (prior: Session['dispatchLaunchSpec']) =>
    prior?.targetLarkAppId === spec.targetLarkAppId && prior.chatId === spec.chatId
    && prior.rootMessageId === spec.rootMessageId && prior.createdAt === spec.createdAt
    && prior.expiresAt === spec.expiresAt;
  const { result, rows } = mutateOwnedSessionsAtomically([session.sessionId], fresh => {
    const row = fresh.get(session.sessionId)!;
    if (row.status !== 'active' || row.chatId !== spec.chatId || row.rootMessageId !== spec.rootMessageId) return false;
    if (row.dispatchLaunchSpec) return matches(row.dispatchLaunchSpec);
    const others = ownStore!.db.prepare(
      'SELECT row FROM sessions WHERE root_message_id = ? AND chat_id = ? AND session_id <> ?',
    ).all(spec.rootMessageId, spec.chatId, session.sessionId) as { row: string }[];
    if (others.some(other => matches(parseSessionRow(other.row).dispatchLaunchSpec))) return false;
    // The daemon has already staged the creator, scope and launch settings.
    Object.assign(row, session);
    return true;
  });
  if (result) {
    const committed = rows.get(session.sessionId)!;
    session.dispatchLaunchSpec = committed.dispatchLaunchSpec;
    session.reasoningEffort = committed.reasoningEffort;
  }
  return result;
}

export function getSession(sessionId: string): Session | undefined {
  if (!sqliteBootstrapAllowed) return getSessionFresh(sessionId) ?? findInOtherFiles(sessionId);
  load();
  if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
  return sessions.get(sessionId) ?? findInOtherFiles(sessionId);
}

const bridgeMarkerCleanupFences = new Map<string, Promise<void>>();

export function registerSessionBridgeSendMarkerCleanupFence(
  sessionId: string,
  fence: Promise<void>,
): void {
  bridgeMarkerCleanupFences.set(sessionId, fence);
  void fence.then(
    () => {
      if (bridgeMarkerCleanupFences.get(sessionId) === fence) {
        bridgeMarkerCleanupFences.delete(sessionId);
      }
    },
    () => {
      if (bridgeMarkerCleanupFences.get(sessionId) === fence) {
        bridgeMarkerCleanupFences.delete(sessionId);
      }
    },
  );
}

/**
 * Return a row only when it belongs to this process's currently-initialised
 * bot store. Mutating daemon endpoints must use this instead of getSession(),
 * whose cross-file fallback is intentionally read-only discovery.
 */
export function getOwnedSession(sessionId: string): Session | undefined {
  load();
  return sessions.get(sessionId);
}

/** Cross-process fresh read. SQLite: a point SELECT observes the last committed
 *  write. Workers read one row without attaching an owned store or populating
 *  the snapshot used by listSessions(). */
export function getSessionFresh(sessionId: string): Session | undefined {
  if (currentAppId && !sqliteBootstrapAllowed) {
    if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
    let workerRef: StoreFileRef | undefined;
    try {
      workerRef = resolveWorkerStore(currentAppId);
      return workerRef ? readStoreRowByKey(workerRef, sessionId) : undefined;
    } catch (error) {
      if (isMissingSessionsTableError(error) && workerRef && isRecognizedContractOnlyStore(workerRef.path)) {
        return undefined;
      }
      if (error instanceof SessionStoreSqliteUnavailableError || isTransientStoreContentionError(error)) throw error;
      throw new SessionStoreUnavailableError(error instanceof Error ? error : new Error(String(error)));
    }
  }
  load();
  if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
  // Same rule as load(): a process that never called init() (a workflow worker
  // whose sessions are synthetic) has no store and simply sees no row.
  if (!currentAppId) return undefined;
  ensureDir();
  const dbFp = getDbPath();
  if (!existsSync(dbFp)) return undefined;
  try {
    return readStoreRowByKey({ appId: requireCurrentAppId(), path: dbFp }, sessionId);
  } catch (err) {
    if (err instanceof SessionStoreSqliteUnavailableError) throw err;
    if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
    return undefined;
  }
}

/**
 * Search all session stores for a session not found in the current store.
 *
 * Sessions are partitioned per-bot, but agent-facing CLI subcommands
 * (`botmux send`, etc.) may be invoked in contexts where LARK_APP_ID isn't
 * set, so they can't pick the right store directly. Scanning all stores is
 * safe — these callers only read sessions.
 */
function findInOtherFiles(sessionId: string): Session | undefined {
  const dataDir = config.session.dataDir;
  let refs: StoreFileRef[];
  try {
    refs = listStoreRefs(dataDir);
  } catch { return undefined; }
  for (const ref of refs) {
    if (ref.appId === currentAppId) continue;
    try {
      const hit = readStoreRowByKey(ref, sessionId);
      if (hit) return hit;
    } catch (err) {
      if (err instanceof SessionStoreSqliteUnavailableError) throw err;
      continue;
    }
  }
  return undefined;
}

export function cleanupSessionBridgeSendMarkersNow(sessionId: string): void {
  try { unlinkSync(join(config.session.dataDir, 'turn-sends', `${sessionId}.jsonl`)); } catch { /* absent/best effort */ }
  try { unlinkSync(join(config.session.dataDir, 'antigravity-background-deliveries', `${sessionId}.json`)); } catch { /* absent/best effort */ }
  try { unlinkSync(crossChatFollowThreadPath(config.session.dataDir, sessionId)); } catch { /* absent/best effort */ }
}

export function cleanupSessionBridgeSendMarkers(sessionId: string): void {
  const fence = bridgeMarkerCleanupFences.get(sessionId);
  if (fence) {
    const expectedEpoch = getOwnedSession(sessionId)?.followThreadEpoch;
    const cleanupIfLifecycleUnchanged = () => {
      try {
        const current = getOwnedSession(sessionId);
        // A close fence belongs to the lifecycle that created it. If resume or
        // another close has moved the session forward, its cleanup must not
        // delete the new lifecycle's host binding.
        if (current?.status === 'closed' && current.followThreadEpoch === expectedEpoch) {
          cleanupSessionBridgeSendMarkersNow(sessionId);
        }
      } catch { /* an unreadable lifecycle is not proof it is safe to delete */ }
    };
    void fence.then(cleanupIfLifecycleUnchanged, cleanupIfLifecycleUnchanged);
    return;
  }
  cleanupSessionBridgeSendMarkersNow(sessionId);
}

export function isValidMojoCloseJournal(
  value: unknown,
): value is NonNullable<Session['mojoCloseJournal']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const journal = value as Record<string, unknown>;
  if (journal.phase !== 'preparing'
      && journal.phase !== 'prepared'
      && journal.phase !== 'uncertain') return false;
  if (typeof journal.requestId !== 'string' || !journal.requestId.trim()) return false;
  if (typeof journal.updatedAt !== 'string' || !journal.updatedAt.trim()) return false;
  if (journal.recovery !== undefined
      && journal.recovery !== 'retryable'
      && journal.recovery !== 'uncertain'
      && journal.recovery !== 'irreversible') return false;
  if (journal.admission !== undefined
      && journal.admission !== 'restorable'
      && journal.admission !== 'fenced') return false;
  if (journal.commitOnly !== undefined && typeof journal.commitOnly !== 'boolean') return false;
  if (journal.localResidual !== undefined
      && journal.localResidual !== 'local_subtree_unprovable_on_platform'
      && journal.localResidual !== 'local_subtree_boundary_unproven') return false;
  // A retryable verdict never proves an irreversible teardown, so it must not
  // arrive wearing the marker that suppresses further cancellation.
  if (journal.recovery === 'retryable' && journal.commitOnly === true) return false;
  // An irreversible verdict is only ever legal as a commit-only `prepared` row:
  // the remote side is gone, so nothing may cancel or abort it again.
  if (journal.recovery === 'irreversible'
      && (journal.phase !== 'prepared' || journal.commitOnly !== true)) return false;
  if (journal.commitOnly === true && journal.phase !== 'prepared') return false;
  return journal.taskId === undefined
    || (typeof journal.taskId === 'string' && !!journal.taskId.trim());
}

function mutateMojoCloseJournal(
  sessionId: string,
  mutate: (session: Session) => void,
): Session {
  loadForWrite();
  const session = sessions.get(sessionId);
  if (!session || session.status !== 'active') {
    throw new Error(`cannot mutate Mojo close journal for non-active session ${sessionId}`);
  }
  if (session.backendType !== 'mojo') {
    throw new Error(`cannot mutate Mojo close journal for non-Mojo session ${sessionId}`);
  }
  if (session.mojoCloseJournal && !isValidMojoCloseJournal(session.mojoCloseJournal)) {
    throw new Error(`cannot mutate malformed Mojo close journal for ${sessionId}`);
  }
  // Durable first: `mutate` works on a copy, and a failed persist leaves the
  // live row untouched — including when `mutate` itself rejects the transition.
  const next: Session = { ...session };
  mutate(next);
  persistRow(next);
  Object.assign(session, next);
  return session;
}

/** Persist the admission fence before any authoritative Mojo cancel begins. */
export function beginMojoCloseJournal(
  sessionId: string,
  requestId: string,
  expectedTaskId?: string,
): Session {
  return mutateMojoCloseJournal(sessionId, (session) => {
    if (session.riffParentTaskId !== expectedTaskId) {
      throw new Error(`Mojo close lineage changed before prepare for ${sessionId}`);
    }
    const existing = session.mojoCloseJournal;
    if (existing) {
      if (existing.commitOnly) {
        // The remote teardown already completed irreversibly; only the local
        // commit may be retried. Starting a second cancel here is exactly the
        // double teardown this journal exists to prevent.
        throw new Error(`cannot re-cancel commit-only Mojo close journal for ${sessionId}`);
      }
      if (existing.phase !== 'preparing' && existing.phase !== 'uncertain') {
        throw new Error(`cannot restart ${existing.phase} Mojo close journal for ${sessionId}`);
      }
      if (existing.taskId !== expectedTaskId) {
        throw new Error(`Mojo close journal lineage changed before retry for ${sessionId}`);
      }
      if (existing.requestId !== requestId) {
        if (existing.phase !== 'uncertain' && existing.recovery !== 'retryable') {
          throw new Error(`another Mojo close journal already owns ${sessionId}`);
        }
        // Two journal shapes accept a fresh attempt under a NEW requestId:
        //   * `retryable` — the failed prepare durably recorded that retrying
        //     the cancel is legitimate. Refusing every fresh requestId here is
        //     what made `retryable` dead-code and the row a permanent brick
        //     (P1-1/P1-2).
        //   * `uncertain` — an explicit close IS the manual reconciliation the
        //     fence demanded. Only a live worker's prepare/commit reaches this
        //     takeover (ownerless uncertain rows DRAIN instead — see
        //     prepareMojoExplicitClose), and re-running the cancel is the
        //     fail-safe direction: the frozen identity pins the tenant, and an
        //     already-terminal remote session is classified as gone, not as a
        //     second teardown. Without the takeover the live-worker case had no
        //     exit at all (P0-new).
        // commitOnly / `prepared` journals were rejected above and stay
        // non-restartable: those record an IRREVERSIBLE teardown. The row is
        // rebuilt from scratch so the stale recovery/admission verdict cannot
        // survive into the new attempt; lineage equality was asserted above, so
        // the retry still addresses the same remote session.
        session.mojoCloseJournal = {
          phase: 'preparing',
          requestId,
          ...(expectedTaskId ? { taskId: expectedTaskId } : {}),
          updatedAt: new Date().toISOString(),
        };
      }
      return;
    }
    session.mojoCloseJournal = {
      phase: 'preparing',
      requestId,
      ...(expectedTaskId ? { taskId: expectedTaskId } : {}),
      updatedAt: new Date().toISOString(),
    };
  });
}

/** Publish irreversible remote-cancel proof before the local close commit. */
export function markMojoClosePrepared(
  sessionId: string,
  requestId: string,
  taskId?: string,
  localResidual?: NonNullable<Session['mojoCloseJournal']>['localResidual'],
): Session {
  return mutateMojoCloseJournal(sessionId, (session) => {
    const existing = session.mojoCloseJournal;
    if (existing && existing.requestId !== requestId) {
      throw new Error(`stale Mojo close prepare for ${sessionId}`);
    }
    if (existing?.phase === 'uncertain') {
      throw new Error(`cannot promote uncertain Mojo close journal for ${sessionId}`);
    }
    if (existing?.taskId && taskId && existing.taskId !== taskId) {
      throw new Error(`Mojo close proof changed journal lineage for ${sessionId}`);
    }
    const provenTaskId = taskId ?? existing?.taskId;
    if (provenTaskId && session.riffParentTaskId
        && session.riffParentTaskId !== provenTaskId) {
      throw new Error(`Mojo close result lineage changed for ${sessionId}`);
    }
    if (provenTaskId) session.riffParentTaskId = provenTaskId;
    // The residual is part of the PROOF being published: a replay of this
    // prepared journal (runtime commit retry, or a daemon restart) must publish
    // the same residual close it describes. A repeat prepare without one keeps
    // the recorded residual — the evidence grade of the original close does not
    // improve by being replayed.
    const provenResidual = localResidual ?? existing?.localResidual;
    session.mojoCloseJournal = {
      phase: 'prepared',
      requestId,
      ...(provenTaskId ? { taskId: provenTaskId } : {}),
      ...(provenResidual ? { localResidual: provenResidual } : {}),
      updatedAt: new Date().toISOString(),
    };
  });
}

/**
 * Finish a failed prepare after worker admission restore. If restore was not
 * proven, keep a durable uncertain fence; either way retain a newly discovered
 * pre-init lineage for later reconciliation.
 */
export function finishMojoCloseAbort(
  sessionId: string,
  requestId: string,
  options: { admissionRestored: boolean; taskId?: string },
): Session {
  return mutateMojoCloseJournal(sessionId, (session) => {
    const existing = session.mojoCloseJournal;
    if (!existing || existing.requestId !== requestId) {
      throw new Error(`stale Mojo close abort for ${sessionId}`);
    }
    if (existing.commitOnly || existing.recovery === 'irreversible') {
      // Checked BEFORE the generic prepared guard so the refusal names the reason:
      // rolling this back would re-open write admission on a lineage whose remote
      // side is already gone, leaving a session that looks writable and can never
      // continue.
      throw new Error(`cannot abort irreversible Mojo close journal for ${sessionId}`);
    }
    if (existing.phase === 'prepared') {
      throw new Error(`cannot abort prepared Mojo close proof for ${sessionId}`);
    }
    if (existing.taskId && options.taskId && existing.taskId !== options.taskId) {
      throw new Error(`Mojo close abort changed journal lineage for ${sessionId}`);
    }
    const retainedTaskId = options.taskId ?? existing.taskId;
    if (retainedTaskId && session.riffParentTaskId
        && session.riffParentTaskId !== retainedTaskId) {
      throw new Error(`Mojo close abort lineage changed for ${sessionId}`);
    }
    if (retainedTaskId) session.riffParentTaskId = retainedTaskId;
    if (options.admissionRestored) {
      session.mojoCloseJournal = undefined;
      return;
    }
    session.mojoCloseJournal = {
      phase: 'uncertain',
      requestId,
      ...(retainedTaskId ? { taskId: retainedTaskId } : {}),
      recovery: 'uncertain',
      admission: 'fenced',
      updatedAt: new Date().toISOString(),
    };
  });
}

/**
 * Persist a FAILED prepare that must NOT be rolled back, with its exact verdict.
 *
 * Such a prepare previously left the journal at `preparing` carrying the
 * PRE-prepare task id: a restart could not tell "reconcile me" apart from "only
 * the local commit is left", the lineage the worker actually reported was
 * dropped, and nothing recorded that write admission was never re-opened.
 *
 * `irreversible` is stored as a commit-only `prepared` row on purpose - every
 * existing recovery path (restore, retry, abort) then treats it as
 * un-cancellable and finishes only the local close.
 */
export function markMojoCloseUnresolved(
  sessionId: string,
  requestId: string,
  options: {
    /**
     * Whether the CLOSE may be retried. `retryable` is a legitimate value here:
     * a close that keeps writes fenced is not automatically un-retryable, and
     * forcing it into `uncertain` would forbid the retry that can still succeed.
     */
    recovery: 'retryable' | 'uncertain' | 'irreversible';
    taskId?: string;
    /** Whether a new WRITE may be admitted. Recorded verbatim, never derived. */
    admission: 'restorable' | 'fenced';
  },
): Session {
  return mutateMojoCloseJournal(sessionId, (session) => {
    const existing = session.mojoCloseJournal;
    if (existing && existing.requestId !== requestId) {
      throw new Error(`stale Mojo close verdict for ${sessionId}`);
    }
    if (existing?.commitOnly && options.recovery !== 'irreversible') {
      // Never downgrade a recorded irreversible teardown into something a later
      // caller may cancel or abort again.
      throw new Error(`cannot downgrade commit-only Mojo close journal for ${sessionId}`);
    }
    if (existing?.taskId && options.taskId && existing.taskId !== options.taskId) {
      throw new Error(`Mojo close verdict changed journal lineage for ${sessionId}`);
    }
    const exactTaskId = options.taskId ?? existing?.taskId;
    if (exactTaskId && session.riffParentTaskId
        && session.riffParentTaskId !== exactTaskId) {
      throw new Error(`Mojo close verdict lineage changed for ${sessionId}`);
    }
    // The worker may have learned the lineage only DURING the prepare (the
    // pre-init window), so persist that exact id: a retry or a manual
    // reconciliation must address the real remote session, not the stale guess.
    if (exactTaskId) session.riffParentTaskId = exactTaskId;
    const irreversible = options.recovery === 'irreversible';
    // A still-retryable close keeps its `preparing` intent: a retry SHOULD re-run
    // the cancel. Promoting it to `uncertain` would demand manual reconciliation
    // for a failure the retry can clear on its own -- while `admission: 'fenced'`
    // independently keeps writes out.
    const phase = irreversible
      ? 'prepared'
      : options.recovery === 'retryable' ? 'preparing' : 'uncertain';
    session.mojoCloseJournal = {
      phase,
      requestId,
      ...(exactTaskId ? { taskId: exactTaskId } : {}),
      recovery: options.recovery,
      admission: options.admission,
      ...(irreversible ? { commitOnly: true } : {}),
      updatedAt: new Date().toISOString(),
    };
  });
}

function commitContractLifecycle(session: Session, kind: ControlKind, write: () => void): void {
  const appId = currentAppId;
  if (!sessionContractsEnabled() || !appId || !ownStore) { write(); return; }
  const contract = sessionContractStore(config.session.dataDir, appId);
  const ref = { appId, sessionId: session.sessionId };
  runOwnedWriteTransaction(ownStore, false, () => contract.usingDatabase(ownStore!.db, () => {
    contract.ensure(ref, { closed: session.status === 'closed', suspended: session.suspendedColdResume });
    if (kind === 'close' && contract.read(ref)?.lifecycle === 'closed') { write(); return; }
    const { operation } = contract.beginOperation(ref, kind);
    contract.apply(ref, { type: 'control_started', operationId: operation.operationId });
    write();
    contract.apply(ref, { type: 'control_result', operationId: operation.operationId, phase: 'confirmed' });
  }));
}

export function closeSession(
  sessionId: string,
  opts: {
    backgroundExecutionCleanup?: boolean;
    cleanupBridgeMarkers?: boolean;
    workspaceRetirement?: Session['workspaceRetirement'];
    clearRiffParentTaskId?: boolean;
    /**
     * Park an uncancellable mojo lineage as PART of this transaction.
     *
     * The caller must not pre-write this onto its own Session object: the runtime
     * object is not always the authoritative row (and when it is, a failed save
     * would leave a parked id the rollback below does not know about). Merging it
     * here — against the store's own row, snapshotted and rolled back with
     * everything else — is what makes "closed + parked" actually atomic.
     */
    parkMojoLineage?: string;
    /**
     * Park a LOCAL-subtree residual as PART of this transaction, so an idempotent
     * re-close of the already-closed row still reports `closed_with_residual`.
     * The journal (the residual's other home) is wiped on commit below, and a
     * client that lost the first response and retries would otherwise get a false
     * all-clear while the containment handle and blocker are still held.
     */
    parkLocalResidual?: 'local_subtree_unprovable_on_platform' | 'local_subtree_boundary_unproven';
    /** Atomically persist the permanent residual and pending retirement notice. */
    parkLegacyTMatesRetirement?: { remoteTaskIds?: readonly string[] };
  } = {},
): void {
  loadForWrite();
  const session = sessions.get(sessionId);
  if (session) {
    // The close-time token snapshot is sampled here, outside any store lock
    // (the transcript scan can be large), and handed to the shared apply as an
    // input. `null` = sampled, nothing found; the apply then writes `null`
    // only when the row carries no snapshot yet. An already-closed row does
    // not take a new snapshot — re-close must not pin a later `null` over a
    // live dashboard read, and must not spend the scan when apply will ignore it.
    const durableHit = ownStore?.selectRow.get(sessionId) as { row: string } | undefined;
    const durable = durableHit ? parseSessionRow(durableHit.row) : undefined;
    const basis = durable?.status === 'closed' ? { ...session, ...durable, tokenUsage: durable.tokenUsage } : session;
    let tokenUsage: NonNullable<Session['tokenUsage']> | null | undefined;
    if (basis.status !== 'closed') {
      tokenUsage = null;
      try {
        tokenUsage = getSessionTokenUsage({
          cliId: session.cliId ?? 'unknown',
          sessionId: session.sessionId,
          cliSessionId: session.cliSessionId,
          cwd: session.workingDir,
          larkAppId: session.larkAppId,
          fresh: true,
        });
      } catch (err: any) {
        logger.warn(`Failed to snapshot token usage for session ${sessionId}: ${err?.message ?? err}`);
      }
    }
    // Durable first: build the closed row, commit it, and only then merge it
    // into the live object. A failed write leaves the session exactly as it
    // was, including any prior tokenUsage snapshot. The transition itself is
    // the ONE shared apply (session-commands.ts); this is the daemon's own
    // store close, reached after its explicit prepare, so it alone names the
    // journal wipe. Persist only on `applied` — a no-op re-close must not
    // rewrite the row.
    const next: Session = { ...basis };
    const applied = applySessionRowCommand(next, {
      type: 'close',
      ...(opts.backgroundExecutionCleanup ? { backgroundExecutionCleanup: true } : {}),
      ...(tokenUsage !== undefined ? { tokenUsage } : {}),
      clearMojoCloseJournal: true,
      ...(opts.workspaceRetirement ? { workspaceRetirement: opts.workspaceRetirement } : {}),
      ...(opts.parkMojoLineage ? { parkMojoLineage: opts.parkMojoLineage } : {}),
      ...(opts.parkLocalResidual ? { parkLocalResidual: opts.parkLocalResidual } : {}),
      ...(opts.parkLegacyTMatesRetirement ? { parkLegacyTMatesRetirement: opts.parkLegacyTMatesRetirement } : {}),
      ...(opts.clearRiffParentTaskId ? { clearRiffParentTaskId: true } : {}),
    }, { now: new Date() });
    if (applied.outcome === 'applied') {
      next.followThreadEpoch = randomUUID();
      commitContractLifecycle(basis, 'close', () => {
        const latest = ownStore?.selectRow.get(sessionId) as { row: string } | undefined;
        const closed = latest ? parseSessionRow(latest.row) : undefined;
        if (closed?.status === 'closed') { next.closedAt = closed.closedAt; next.tokenUsage = closed.tokenUsage; }
        persistRow(next, opts.parkLegacyTMatesRetirement ? { legacyTMatesRetirementWrite: true } : {});
      });
      const committed = ownStore?.selectRow.get(sessionId) as { row: string } | undefined;
      const committedRow = committed ? parseSessionRow(committed.row) : undefined;
      Object.assign(session, next, committedRow ?? {});
      evictRemovedProtectedPolicy(session, committedRow);
    } else if (durable?.status === 'closed') {
      Object.assign(session, next);
      evictRemovedProtectedPolicy(session, durable);
    }
    const released = applied.outcome === 'applied' ? applied.released.dashboardAttachments : undefined;
    if (session.larkAppId && released?.length) {
      try {
        cleanupMaterializedDashboardImages(session.larkAppId, released);
      } catch (error: any) {
        logger.warn(`Failed to clean Dashboard images for session ${sessionId}: ${error?.message ?? error}`);
      }
    }
    // turn-sends was originally a transient bridge-dedup file cleaned by a
    // live worker's close handler. Message previews now make its bounded tail
    // user-visible, so workerless/forced closes must apply the same cleanup;
    // otherwise closed sessions retain private reply text indefinitely.
    if (opts.cleanupBridgeMarkers !== false) cleanupSessionBridgeSendMarkers(sessionId);
    try { unlinkSync(nextStepRevocationPath(sessionId)); } catch { /* absent/best effort */ }
    try {
      cleanupSessionTurns(config.session.dataDir, sessionId);
    } catch {
      logger.warn('Failed to clean structured session turns');
    }
    // #794: per-turn hook sidecar 与 turn-sends 同生命周期，关会话一并清掉，
    // 否则 prompt-ctx/<sid>/ 成为孤儿目录（24h TTL 兜底但 daemon 长命会累积）。
    removePromptContextDir(sessionId);
    // Claude statusline 快照目录同生命周期（best-effort，内部吞错）。
    removeStatuslineDir(config.session.dataDir, sessionId);
    // tmux 启动文件目录（pane-launch.ts）：正常情况下 pane 读完即删，这里兜住
    // 一个 shell 没来得及读的文件——它带着该 bot 注入的环境变量值。
    removePaneLaunchDir(config.session.dataDir, sessionId);
    // Codex 启动回执（codex-model-selection.ts）：每会话一份，仅服务恢复时的
    // 启动基线确认，关会话一并删除（best-effort，内部吞错）。
    removeCodexModelLaunchReceipt(config.session.dataDir, sessionId);
    // 本会话的 skill manifest 与 runtime-skills/<sid>/（skill 快照 + 原生投递副本）
    // 同生命周期：快照只服务这个会话的 CLI 进程，关会话即清（best-effort）。
    removeSessionSkillRuntime(sessionId, config.session.dataDir);
    deleteFrozenCards(sessionId);
    logger.info(`Closed session ${sessionId}`);
  }
}

/**
 * Reactivate one explicitly closed row and discard every queued/setup owner in
 * the same durable write.  The close path has cleared these fields
 * since 2026-07, but older closed rows can still contain prepared input.  A
 * generic resume is an explicit new lifecycle and must never revive that
 * abandoned FIFO.
 *
 * `previewTarget` is cleared here for the same reason: closeSession() now drops
 * it, but rows closed by an older build still carry one on disk, and resume
 * starts a new worker generation that has not registered any port.
 */
export function reactivateClosedSession(
  sessionId: string,
): { ok: true; session: Session }
| { ok: false; error: 'not_found' | 'not_closed' | 'workspace_retired' | 'legacy_tmates_retirement' } {
  loadForWrite();
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, error: 'not_found' };
  if (session.workspaceRetirement) return { ok: false, error: 'workspace_retired' };
  // Final durable fence immediately before status='active'. The caller also
  // checks before and after its anchor lock, but this write-side check closes
  // the remaining admission window for old and pending-only legacy rows.
  if (sessionHasLegacyTMatesRetirement(session)) return { ok: false, error: 'legacy_tmates_retirement' };
  if (session.status !== 'closed') return { ok: false, error: 'not_closed' };

  // Durable first (see closeSession): the reactivated row is committed before
  // it is merged into the live object, so a failed write is a no-op. Reactivate
  // starts a new lifecycle, so the previous close-time token snapshot must not
  // survive into the active row or the next close.
  const next: Session = { ...session };
  if (next.followThreadEpoch === undefined) next.followThreadEpoch = randomUUID();
  next.status = 'active';
  next.closedAt = undefined;
  next.userClosedAt = undefined;
  next.rotation = undefined;
  next.backgroundExecutionCleanupClosedAt = undefined;
  next.lastMessageAt = new Date().toISOString();
  next.codexAppDispatchLedger = undefined;
  next.codexAppGenerationCommits = undefined;
  next.codexAppCotCompletions = undefined;
  next.queued = undefined;
  next.queuedPrompt = undefined;
  next.queuedCodexAppText = undefined;
  next.queuedCodexAppMessageContext = undefined;
  next.queuedAttachmentRefusals = undefined;
  next.queuedActivationPending = undefined;
  next.queuedActivationToken = undefined;
  next.queuedActivationInput = undefined;
  next.queuedActivationRawInput = undefined;
  next.queuedActivationRawTurnId = undefined;
  next.queuedActivationTurnId = undefined;
  next.queuedActivationDispatchAttempt = undefined;
  next.queuedActivationResume = undefined;
  next.queuedActivationLocalRejection = undefined;
  next.queuedActivationTail = undefined;
  next.queuedActivationTailNextOrder = undefined;
  next.principalLaneQueuedTurns = undefined;
  next.pendingRepoSetup = undefined;
  next.previewTarget = undefined;
  next.crossPrincipalInterruptions = undefined;
  next.mojoCloseJournal = undefined;
  next.tokenUsage = undefined;

  try {
    resumeSessionTurns(config.session.dataDir, sessionId);
  } catch {
    logger.warn('Failed to reset structured session turns on reactivation');
  }
  commitContractLifecycle(session, 'resume', () => persistRow(next));
  const committed = ownStore?.selectRow.get(sessionId) as { row: string } | undefined;
  const committedRow = committed ? parseSessionRow(committed.row) : undefined;
  Object.assign(session, next, committedRow ?? {});
  evictRemovedProtectedPolicy(session, committedRow);
  return { ok: true, session };
}


export function updateSessionPid(sessionId: string, pid: number | null, procStart?: string): void {
  loadForWrite();
  const session = sessions.get(sessionId);
  if (session) {
    session.pid = pid ?? undefined;
    session.pidProcStart = pid === null ? undefined : procStart;
    persistRow(session);
  }
}

/**
 * Clear recorded worker pids in one transaction, each only if its row still
 * records exactly that pid/identity pair — a worker forked for the session
 * since the caller's snapshot keeps its fresh record. Only `pid` and
 * `pidProcStart` change. Returns the number of rows cleared.
 */
export function clearSessionPidsIfUnchanged(
  expected: ReadonlyArray<{ sessionId: string; pid: number; procStart: string | undefined }>,
): number {
  loadForWrite();
  const targets = expected.flatMap(e => {
    const session = sessions.get(e.sessionId);
    return session && session.pid === e.pid && session.pidProcStart === e.procStart ? [session] : [];
  });
  if (targets.length === 0 || !ownStore) return 0;
  // A crash after this sweep but before worker recovery must not erase
  // the only evidence of a host reboot. Commit the proof with the PID clear.
  const cleared = targets.map(session => {
    const { pid, pidProcStart, workerGeneration: generation, cliSessionId: thread } = session;
    const next = { ...session, pid: undefined, pidProcStart: undefined };
    if (session.cliId === 'codex-app' && pid && pidProcStart && generation && thread && session.codexAppDispatchLedger) {
      next.codexAppDispatchLedger = session.codexAppDispatchLedger.map(entry => entry.state === 'prepared'
        ? { ...entry, sweptWorker: { pid, pidProcStart, generation, thread } } : entry);
    }
    return next;
  });
  ownStore.db.exec('BEGIN IMMEDIATE');
  try {
    for (const session of cleared) persistRow(session);
    ownStore.db.exec('COMMIT');
  } catch (error) { ownStore.db.exec('ROLLBACK'); throw error; }
  cleared.forEach((row, index) => {
    const session = targets[index];
    session.pid = undefined;
    session.pidProcStart = undefined;
    if (row.codexAppDispatchLedger) session.codexAppDispatchLedger = row.codexAppDispatchLedger;
  });
  return targets.length;
}

/**
 * Evict security-frozen policy keys from the LIVE cache object when the
 * committed durable row no longer carries them. `Object.assign` never removes a
 * key the source row lacks, so an offline `protected-topic` rollback (which
 * deletes these fields on disk behind a lease-less daemon's back) would
 * otherwise leave the live object dispatching the stale policy on the next
 * fork/init — including across close/reactivate.
 */
function evictRemovedProtectedPolicy(session: Session, durable: Session | undefined): void {
  if (!durable) return;
  if (durable.protectedResults === undefined) delete session.protectedResults;
  if (durable.protectedResultTools === undefined) delete session.protectedResultTools;
}

export function updateSession(session: Session, options: {
  modelPinWrite?: true;
  /** Explicit exact-turn native admission at its real durable acceptance write. */
  nativeP2pAdmission?: { messageId: string };
  antigravitySharedBindingTransition?: AntigravitySharedBindingTransition;
  projectImportPendingWrite?: true;
} = {}): void {
  try { loadForWrite(); }
  catch (error) {
    saveNextStepRevocations(session);
    throw error;
  }
  let committed: string;
  try { committed = persistRow(session, options); }
  catch (error) {
    const cached = sessions.get(session.sessionId);
    reapplySilentNextStepRevocation(session, cached?.nextStepRevocations);
    saveNextStepRevocations(session);
    const row = ownStore?.selectRow.get(session.sessionId) as { row: string } | undefined;
    if (row) {
      const durable = parseSessionRow(row.row);
      reapplySilentNextStepRevocation(durable, session.nextStepRevocations);
      for (const target of new Set([session, cached].filter((s): s is Session => !!s))) {
        for (const key of Object.keys(target)) delete (target as unknown as Record<string, unknown>)[key];
        Object.assign(target, durable);
      }
    }
    throw error;
  }
  // Use the exact CAS payload. A failed SELECT after commit would report a
  // successful replay write as failed, releasing an already updated target.
  const row = parseSessionRow(committed);
  Object.assign(session, row);
  // Object.assign does not remove a key the durable row lacks.
  if (row.modelPin === undefined) delete session.modelPin;
  if (row.codexAppFollowUpMode === undefined) delete session.codexAppFollowUpMode;
  if (row.nativeStatusRelayWitness === undefined) delete session.nativeStatusRelayWitness;
  if (row.sessionTag === undefined) delete session.sessionTag;
  if (row.legacyTMatesResidual === undefined) delete session.legacyTMatesResidual;
  if (row.legacyTMatesRetirementNotice === undefined) delete session.legacyTMatesRetirementNotice;
  if (row.sharedServer) {
    // The committed JSON omits undefined fields. Remove their stale in-memory
    // counterparts too (Object.assign alone would resurrect old wrappers/etc).
    for (const key of ANTIGRAVITY_SHARED_BINDING_FIELDS) {
      if (row[key] === undefined) delete session[key];
    }
  }
  if (row.antigravitySharedOpening === undefined) delete session.antigravitySharedOpening;
  evictRemovedProtectedPolicy(session, row);
  sessions.set(session.sessionId, session);
}

/** Compare the rendered settings revision against the current owned row. */
export function setCodexAppFollowUpMode(
  session: Session,
  mode: NonNullable<Session['codexAppFollowUpMode']>['mode'],
  expectedRevision: number,
): 'saved' | 'unchanged' | 'stale' {
  loadForWrite();
  const db = ownStore;
  if (!db) throw new Error('Session store unavailable');
  const hit = db.selectRow.get(session.sessionId) as { row: string } | undefined;
  if (!hit) return 'stale';
  const durable = parseSessionRow(hit.row);
  if (durable.status !== 'active' || durable.chatId !== session.chatId
    || (durable.larkAppId !== undefined && durable.larkAppId !== currentAppId)) return 'stale';

  const current = durable.codexAppFollowUpMode;
  const revision = current?.revision ?? 0;
  const sameMode = (current?.mode ?? 'steer') === mode;
  let next = current;
  let result: 'saved' | 'unchanged' | 'stale' = 'stale';
  if (expectedRevision === revision && !sameMode) {
    next = { mode, revision: revision + 1 };
    durable.codexAppFollowUpMode = next;
    const write = db.updateExact.run(sessionStatusText(durable), serializeOwnedSessionUpdate(durable), session.sessionId, hit.row);
    if (Number(write.changes) !== 1) return 'stale';
    result = 'saved';
  } else if (sameMode && (expectedRevision === revision || expectedRevision === revision - 1)) {
    // A retry of the last successful click can refresh a card after a failed PATCH.
    result = 'unchanged';
  }
  const cached = sessions.get(session.sessionId);
  for (const target of [session, cached]) {
    if (!target) continue;
    if (next) target.codexAppFollowUpMode = { ...next };
    else delete target.codexAppFollowUpMode;
  }
  return result;
}

/** Record a private worker observation against the live durable routing row. */
export function recordNativeStatusRelayWitness(
  session: Session,
  workerGeneration: number,
  witness: NativeStatusRelayWitness,
): boolean {
  if (!sqliteBootstrapAllowed || !currentAppId || currentAppId !== witness.larkAppId) return false;
  loadForWrite();
  const db = ownStore;
  if (!db) return false;
  const hit = db.selectRow.get(session.sessionId) as { row: string } | undefined;
  if (!hit) return false;
  const durable = parseSessionRow(hit.row);
  if (durable.status !== 'active' || durable.adoptedFrom
    || durable.workerGeneration !== workerGeneration
    || durable.backendType !== 'tmux' || durable.cliId !== 'claude-code'
    || (durable.larkAppId !== undefined && durable.larkAppId !== currentAppId)
    || !nativeStatusRelayWitnessMatchesTarget(witness, {
      larkAppId: currentAppId,
      sessionId: durable.sessionId,
      target: durable.persistentBackendTarget,
    })) return false;

  if (!isDeepStrictEqual(witness, durable.nativeStatusRelayWitness)) {
    durable.nativeStatusRelayWitness = witness;
    const result = db.updateExact.run(sessionStatusText(durable), serializeOwnedSessionUpdate(durable), session.sessionId, hit.row);
    if (Number(result.changes) !== 1) return false;
  }
  session.nativeStatusRelayWitness = structuredClone(witness);
  const cached = sessions.get(session.sessionId);
  if (cached && cached !== session) cached.nativeStatusRelayWitness = structuredClone(witness);
  return true;
}

/** Change the route and retire its previous proof in one owned row write. */
export function replaceRetiredNativeStatusRelayTarget(
  session: Session,
  workerGeneration: number,
  launchNonceDigest: string,
  target: Session['persistentBackendTarget'],
): boolean {
  if (!sqliteBootstrapAllowed || !currentAppId || target?.backendType !== 'tmux') return false;
  loadForWrite();
  const db = ownStore;
  const hit = db?.selectRow.get(session.sessionId) as { row: string } | undefined;
  if (!db || !hit) return false;
  const durable = parseSessionRow(hit.row);
  const prior = durable.nativeStatusRelayWitness;
  if (durable.status !== 'active' || durable.adoptedFrom || durable.workerGeneration !== workerGeneration
    || durable.backendType !== 'tmux' || durable.cliId !== 'claude-code'
    || (durable.larkAppId !== undefined && durable.larkAppId !== currentAppId)
    || !nativeStatusRelayWitnessMatchesTarget(prior, {
      larkAppId: currentAppId, sessionId: durable.sessionId, target: durable.persistentBackendTarget,
    }) || prior.relay.launchNonceDigest !== launchNonceDigest || target.sessionName !== prior.route.sessionName) return false;

  delete durable.nativeStatusRelayWitness;
  durable.persistentBackendTarget = target;
  const result = db.updateExact.run(sessionStatusText(durable), serializeOwnedSessionUpdate(durable), session.sessionId, hit.row);
  if (Number(result.changes) !== 1) return false;
  delete session.nativeStatusRelayWitness;
  session.persistentBackendTarget = structuredClone(target);
  const cached = sessions.get(session.sessionId);
  if (cached && cached !== session) {
    delete cached.nativeStatusRelayWitness;
    cached.persistentBackendTarget = structuredClone(target);
  }
  return true;
}

/** Exact task authority mutation; ordinary metadata updates cannot write it. */
export function updateDeploymentContinuation(
  session: Session,
  expected: Session['deploymentContinuation'],
): void {
  loadForWrite();
  const db = ownStore;
  if (!db) throw new SessionStoreUnavailableError(new Error('owned session store is not attached'));
  const hit = db.selectRow.get(session.sessionId) as { row: string } | undefined;
  if (!hit) throw new Error('continuation session is missing');
  const durable = parseSessionRow(hit.row);
  if (durable.status !== 'active'
    || JSON.stringify(durable.deploymentContinuation) !== JSON.stringify(expected)) {
    throw new Error('continuation authority changed');
  }
  durable.deploymentContinuation = structuredClone(session.deploymentContinuation);
  const result = db.updateExact.run(sessionStatusText(durable), serializeOwnedSessionUpdate(durable), session.sessionId, hit.row);
  if (Number(result.changes) !== 1) throw new Error('continuation session changed concurrently');
  const cached = sessions.get(session.sessionId);
  if (cached) cached.deploymentContinuation = structuredClone(durable.deploymentContinuation);
}

/**
 * Mutate a fixed set of owned session rows inside one SQLite transaction.
 *
 * The callback receives fresh cloned rows, never the process cache. Cache and
 * caller-visible objects are updated only after COMMIT, so a failed coordinator
 * election cannot publish half of a multi-row authority transition in memory.
 */
type ExecutionCapacityState = import('./execution-capacity.js').ExecutionCapacityState;
type ExecutionCapacityRecord = import('./execution-capacity.js').ExecutionCapacityRecord;
type CapacityRequest = import('./execution-capacity.js').CapacityRequest;

const EXECUTION_CAPACITY_STORAGE_VERSION = 2;
const MIGRATION_SETTLED_PAYLOAD_MAX_BYTES = 256;
const migratedCapacityDbs = new WeakSet<DatabaseSyncLike>();

function validateExecutionCapacityRecord(id: string, record: ExecutionCapacityRecord): void {
  if (!record || record.sessionId !== id || typeof record.initiator !== 'string'
    || !Number.isSafeInteger(record.order) || record.order < 1
    || !['reserved', 'executing', 'waiting_for_capacity', 'idle', 'reconciliation_required', 'cancelled', 'rejected'].includes(record.phase)
    || !Array.isArray(record.pending) || !Array.isArray(record.inFlight) || !Array.isArray(record.history)
    || (record.token !== undefined && (typeof record.token !== 'string' || !record.token))
    || (['reserved', 'executing'].includes(record.phase) && !record.token)) {
    throw new Error('invalid executing-session capacity reservation');
  }
  for (const input of [...record.pending, ...record.inFlight, ...record.history]) {
    if (!input || typeof input.id !== 'string' || typeof input.turnId !== 'string'
      || !input.payload || typeof input.payload.content !== 'string'
      || !['prepared', 'attempted', 'submitted', 'terminal'].includes(input.state)) {
      throw new Error('invalid executing-session capacity input receipt');
    }
  }
}

function validateExecutionCapacityState(value: ExecutionCapacityState, botId: string): ExecutionCapacityState {
  if (value.version !== 1 || value.botId !== botId || !Number.isSafeInteger(value.nextOrder)
    || !value.records || typeof value.records !== 'object' || Array.isArray(value.records)) {
    throw new Error('invalid executing-session capacity journal');
  }
  for (const [id, record] of Object.entries(value.records)) {
    validateExecutionCapacityRecord(id, record);
  }
  value.records = Object.assign(Object.create(null), value.records);
  return value;
}

function parseExecutionCapacityState(raw: string, botId: string): ExecutionCapacityState {
  return validateExecutionCapacityState(JSON.parse(raw) as ExecutionCapacityState, botId);
}

function isTerminalPendingInput(record: ExecutionCapacityRecord, input: CapacityRequest): boolean {
  return record.subject?.kind !== 'v3_attempt' && input.state === 'terminal'
    && input.terminalPreDispatch === true
    && (input.outcome === 'rejected' || input.outcome === 'cancelled') && !input.terminalAcknowledged;
}

function compactHistoryInputForMigration(record: ExecutionCapacityRecord, input: CapacityRequest): CapacityRequest {
  // v3 exact input remains part of the durable lease/settlement evidence.
  if (record.subject?.kind === 'v3_attempt' || input.state !== 'terminal' || input.outcome === 'not_started' || isTerminalPendingInput(record, input)) {
    return input;
  }
  if (input.payloadSha256 !== undefined && input.payload.content === '' && Object.keys(input.payload).length === 1) {
    return input;
  }
  const serializedPayload = JSON.stringify(input.payload);
  if (Buffer.byteLength(serializedPayload, 'utf8') <= MIGRATION_SETTLED_PAYLOAD_MAX_BYTES) {
    return input;
  }
  return {
    ...input,
    payload: { content: '' },
    payloadSha256: input.payloadSha256 ?? createHash('sha256').update(serializedPayload, 'utf8').digest('hex'),
  };
}

function ensureExecutionCapacityTables(db: DatabaseSyncLike): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_capacity_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      bot_id TEXT NOT NULL,
      next_order INTEGER NOT NULL,
      last_cold_start_at INTEGER,
      cursor TEXT,
      initiators TEXT
    );
    CREATE TABLE IF NOT EXISTS execution_capacity_records (
      session_id TEXT PRIMARY KEY,
      phase TEXT NOT NULL,
      initiator TEXT NOT NULL,
      token TEXT,
      order_num INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      row TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_execution_capacity_records_phase
      ON execution_capacity_records(phase);
    CREATE INDEX IF NOT EXISTS idx_execution_capacity_records_token
      ON execution_capacity_records(token) WHERE token IS NOT NULL;
    CREATE TABLE IF NOT EXISTS execution_capacity_history (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      state TEXT NOT NULL,
      outcome TEXT,
      terminal_pending INTEGER NOT NULL DEFAULT 0,
      admitted_at INTEGER NOT NULL,
      row TEXT NOT NULL,
      PRIMARY KEY (session_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_execution_capacity_history_session_seq
      ON execution_capacity_history(session_id, seq);
    CREATE INDEX IF NOT EXISTS idx_execution_capacity_history_pending
      ON execution_capacity_history(terminal_pending) WHERE terminal_pending = 1;
  `);
}

function sqliteTableExists(db: DatabaseSyncLike, name: string): boolean {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

const LEGACY_CAPACITY_TABLE = 'executing_session_capacity';
function legacyCapacityRollbackFence(botId: string): string {
  // Legacy readers accept only version=1. Keeping an explicit v2 marker prevents
  // a rollback from recreating an empty ledger and silently losing capacity duty.
  return JSON.stringify({ version: EXECUTION_CAPACITY_STORAGE_VERSION, botId, nextOrder: 1, records: {} });
}
function readLegacyCapacityRow(db: DatabaseSyncLike): { value: string } | undefined {
  if (!sqliteTableExists(db, LEGACY_CAPACITY_TABLE)) return undefined;
  return db.prepare('SELECT value FROM executing_session_capacity WHERE id = 1').get() as { value: string } | undefined;
}
function assertLegacyCapacityRollbackFence(db: DatabaseSyncLike, botId: string): boolean {
  const hit = readLegacyCapacityRow(db);
  if (hit && hit.value !== legacyCapacityRollbackFence(botId)) {
    throw new Error('execution capacity legacy ledger reappeared after normalized migration');
  }
  return hit !== undefined;
}
function writeLegacyCapacityRollbackFenceInTxn(db: DatabaseSyncLike, botId: string): void {
  db.exec('CREATE TABLE IF NOT EXISTS executing_session_capacity (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)');
  db.prepare(`INSERT INTO executing_session_capacity (id, value) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET value = excluded.value`).run(legacyCapacityRollbackFence(botId));
}

let executionCapacityReadSavepointSeq = 0;
function withExecutionCapacityReadSnapshot<T>(db: DatabaseSyncLike, read: () => T): T {
  // SAVEPOINT also works when a caller already owns a write transaction. At the
  // outermost level it gives all schema/record/history SELECTs one WAL snapshot.
  const name = `botmux_capacity_read_${++executionCapacityReadSavepointSeq}`;
  db.exec(`SAVEPOINT ${name}`);
  try { return read(); } finally { db.exec(`RELEASE ${name}`); }
}

function serializeRecordWithoutHistory(record: ExecutionCapacityRecord): string {
  // Preserve `history` in its exact property-insertion position as `[]` so
  // JSON.stringify(record) digests stay byte-identical across save/reload.
  return JSON.stringify({ ...record, history: [] });
}

type MetaRow = { version: number; bot_id: string; next_order: number; last_cold_start_at: number | null; cursor: string | null; initiators: string | null };
type RecordRow = { session_id: string; revision: number; row: string };
type HistoryRow = { session_id: string; seq: number; request_id: string; row: string };

interface LoadedNormalizedCapacity {
  state: ExecutionCapacityState;
  hasMetaRow: boolean;
  metaKey: string;
  historySeqs: Map<string, Map<string, { seq: number; row: string }>>;
}

function assembleNormalizedCapacityState(
  meta: MetaRow,
  recordRows: RecordRow[],
  historyRows: HistoryRow[],
  botId: string,
): LoadedNormalizedCapacity {
  if (meta.version !== EXECUTION_CAPACITY_STORAGE_VERSION || meta.bot_id !== botId || !Number.isSafeInteger(meta.next_order)) {
    throw new Error('invalid executing-session capacity journal');
  }
  let initiators: string[] | undefined;
  if (meta.initiators !== null) {
    const parsed = JSON.parse(meta.initiators) as unknown;
    if (!Array.isArray(parsed)) throw new Error('invalid executing-session capacity journal');
    initiators = parsed as string[];
  }
  const historyBySession = new Map<string, CapacityRequest[]>();
  const historySeqs = new Map<string, Map<string, { seq: number; row: string }>>();
  for (const h of historyRows) {
    const input = JSON.parse(h.row) as CapacityRequest;
    let list = historyBySession.get(h.session_id);
    if (!list) historyBySession.set(h.session_id, list = []);
    list.push(input);
    let seqMap = historySeqs.get(h.session_id);
    if (!seqMap) historySeqs.set(h.session_id, seqMap = new Map());
    seqMap.set(h.request_id, { seq: h.seq, row: h.row });
  }
  const records: Record<string, ExecutionCapacityRecord> = Object.create(null);
  for (const r of recordRows) {
    const parsed = JSON.parse(r.row) as ExecutionCapacityRecord;
    parsed.revision = r.revision;
    parsed.history = historyBySession.get(r.session_id) ?? [];
    records[r.session_id] = parsed;
  }
  const state: ExecutionCapacityState = {
    version: 1,
    botId: meta.bot_id,
    nextOrder: meta.next_order,
    ...(meta.last_cold_start_at !== null ? { lastColdStartAt: meta.last_cold_start_at } : {}),
    ...(meta.cursor !== null ? { cursor: meta.cursor } : {}),
    ...(initiators !== undefined ? { initiators } : {}),
    records,
  };
  validateExecutionCapacityState(state, botId);
  return {
    state,
    hasMetaRow: true,
    metaKey: JSON.stringify([state.nextOrder, state.lastColdStartAt ?? null, state.cursor ?? null, state.initiators ?? null]),
    historySeqs,
  };
}

function upsertMetaRow(db: DatabaseSyncLike, state: ExecutionCapacityState): void {
  db.prepare(`
    INSERT INTO execution_capacity_meta (id, version, bot_id, next_order, last_cold_start_at, cursor, initiators)
    VALUES (1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      version = excluded.version,
      bot_id = excluded.bot_id,
      next_order = excluded.next_order,
      last_cold_start_at = excluded.last_cold_start_at,
      cursor = excluded.cursor,
      initiators = excluded.initiators
  `).run(
    EXECUTION_CAPACITY_STORAGE_VERSION,
    state.botId,
    state.nextOrder,
    state.lastColdStartAt ?? null,
    state.cursor ?? null,
    state.initiators !== undefined ? JSON.stringify(state.initiators) : null,
  );
}

function upsertRecordRow(db: DatabaseSyncLike, record: ExecutionCapacityRecord, serializedWithoutHistory: string): void {
  db.prepare(`
    INSERT INTO execution_capacity_records (session_id, phase, initiator, token, order_num, revision, row)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      phase = excluded.phase,
      initiator = excluded.initiator,
      token = excluded.token,
      order_num = excluded.order_num,
      revision = excluded.revision,
      row = excluded.row
  `).run(
    record.sessionId,
    record.phase,
    record.initiator,
    record.token ?? null,
    record.order,
    record.revision ?? 0,
    serializedWithoutHistory,
  );
}

function upsertHistoryRow(
  db: DatabaseSyncLike,
  record: ExecutionCapacityRecord,
  seq: number,
  input: CapacityRequest,
  serialized: string,
): void {
  db.prepare(`
    INSERT INTO execution_capacity_history (session_id, seq, request_id, turn_id, state, outcome, terminal_pending, admitted_at, row)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, request_id) DO UPDATE SET
      seq = excluded.seq,
      turn_id = excluded.turn_id,
      state = excluded.state,
      outcome = excluded.outcome,
      terminal_pending = excluded.terminal_pending,
      admitted_at = excluded.admitted_at,
      row = excluded.row
  `).run(
    record.sessionId,
    seq,
    input.id,
    input.turnId,
    input.state,
    input.outcome ?? null,
    isTerminalPendingInput(record, input) ? 1 : 0,
    input.admittedAt,
    serialized,
  );
}

/** One-time atomic cutover inside an active BEGIN IMMEDIATE transaction from the
 * legacy monolithic `executing_session_capacity` blob to the normalized 3-table
 * schema. A retained v2 marker makes any later old-build rollback fail closed. */
function migrateLegacyExecutionCapacityInTxn(db: DatabaseSyncLike, botId: string): boolean {
  if (migratedCapacityDbs.has(db)) return false;
  ensureExecutionCapacityTables(db);
  const metaExists = db.prepare('SELECT id FROM execution_capacity_meta WHERE id = 1').get();
  if (metaExists) {
    // A real legacy value after cutover may contain writes from a rollback.
    // Preserve both formats for explicit recovery instead of dropping new duty.
    if (!assertLegacyCapacityRollbackFence(db, botId)) writeLegacyCapacityRollbackFenceInTxn(db, botId);
    return false;
  }
  const hit = readLegacyCapacityRow(db);
  if (!hit) {
    // Fresh normalized stores need the same rollback fence as migrated stores.
    writeLegacyCapacityRollbackFenceInTxn(db, botId);
    return false;
  }
  const legacy = parseExecutionCapacityState(hit.value, botId);
  for (const record of Object.values(legacy.records)) {
    const revision = record.revision ?? 0;
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid execution capacity CAS revision');
  }
  upsertMetaRow(db, legacy);
  let expectedHistoryCount = 0;
  const recordEntries = Object.entries(legacy.records);
  for (const [, record] of recordEntries) {
    const compactedHistory = record.history.map(input => compactHistoryInputForMigration(record, input));
    const migratedRecord: ExecutionCapacityRecord = { ...record, history: compactedHistory };
    upsertRecordRow(db, migratedRecord, serializeRecordWithoutHistory(migratedRecord));
    for (let seq = 0; seq < compactedHistory.length; seq++) {
      const input = compactedHistory[seq]!;
      upsertHistoryRow(db, migratedRecord, seq, input, JSON.stringify(input));
      expectedHistoryCount++;
    }
  }
  const recordCount = (db.prepare('SELECT COUNT(*) AS n FROM execution_capacity_records').get() as { n: number }).n;
  const historyCount = (db.prepare('SELECT COUNT(*) AS n FROM execution_capacity_history').get() as { n: number }).n;
  if (recordCount !== recordEntries.length || historyCount !== expectedHistoryCount) {
    throw new Error('execution capacity migration row count mismatch');
  }
  writeLegacyCapacityRollbackFenceInTxn(db, botId);
  return true;
}

function loadNormalizedCapacityInTxn(db: DatabaseSyncLike, botId: string): LoadedNormalizedCapacity {
  // The migration above guarantees the legacy table exists. Join its tiny fence
  // into the meta GET already required by every mutation, so same-handle legacy
  // reappearance is checked without adding another steady-state query.
  const readMeta = () => db.prepare(`SELECT m.version, m.bot_id, m.next_order, m.last_cold_start_at, m.cursor, m.initiators,
    l.value AS legacy_rollback_fence
    FROM execution_capacity_meta m LEFT JOIN executing_session_capacity l ON l.id = 1 WHERE m.id = 1`).get() as (MetaRow & { legacy_rollback_fence: string | null }) | undefined;
  let meta;
  try { meta = readMeta(); } catch (error) {
    if (!/no such table: (?:\w+\.)?executing_session_capacity/.test(String(error))) throw error;
    writeLegacyCapacityRollbackFenceInTxn(db, botId);
    meta = readMeta();
  }
  if (!meta) {
    return {
      state: { version: 1, botId, nextOrder: 1, records: Object.create(null) },
      hasMetaRow: false,
      metaKey: '',
      historySeqs: new Map(),
    };
  }
  if (meta.legacy_rollback_fence === null) writeLegacyCapacityRollbackFenceInTxn(db, botId);
  else if (meta.legacy_rollback_fence !== legacyCapacityRollbackFence(botId)) {
    throw new Error('execution capacity legacy ledger reappeared after normalized migration');
  }
  const recordRows = db.prepare('SELECT session_id, revision, row FROM execution_capacity_records').all() as RecordRow[];
  const historyRows = db.prepare('SELECT session_id, seq, request_id, row FROM execution_capacity_history ORDER BY session_id ASC, seq ASC').all() as HistoryRow[];
  return assembleNormalizedCapacityState(meta, recordRows, historyRows, botId);
}

/** Strictly read-only capacity reader usable on any SQLite handle (including
 * cross-process/independent observers). Reads normalized v2 tables when present
 * and falls back to legacy `executing_session_capacity` without writing. */
export function readExecutionCapacityStateFromDb(db: DatabaseSyncLike, botId: string): ExecutionCapacityState | undefined {
  return withExecutionCapacityReadSnapshot(db, () => {
    if (sqliteTableExists(db, 'execution_capacity_meta')) {
      const meta = db.prepare('SELECT version, bot_id, next_order, last_cold_start_at, cursor, initiators FROM execution_capacity_meta WHERE id = 1').get() as MetaRow | undefined;
      if (meta) {
        assertLegacyCapacityRollbackFence(db, botId);
        const recordRows = db.prepare('SELECT session_id, revision, row FROM execution_capacity_records').all() as RecordRow[];
        const historyRows = db.prepare('SELECT session_id, seq, request_id, row FROM execution_capacity_history ORDER BY session_id ASC, seq ASC').all() as HistoryRow[];
        return assembleNormalizedCapacityState(meta, recordRows, historyRows, botId).state;
      }
    }
    const hit = readLegacyCapacityRow(db);
    return hit ? parseExecutionCapacityState(hit.value, botId) : undefined;
  });
}

let executionCapacityBatch: {
  botId: string; state: ExecutionCapacityState; rows: Map<string, Session>;
} | undefined;

/** One Bot tick shares one fresh ledger/session snapshot and one commit.
 * The callback must contain decisions only, never asynchronous or external I/O. */
export function runExecutionCapacityHousekeeping<T>(botId: string, decide: () => T): T {
  if (executionCapacityBatch) throw new Error('nested execution capacity housekeeping');
  return mutateExecutionCapacity(botId, (state, rows) => {
    executionCapacityBatch = { botId, state, rows };
    try { return decide(); } finally { executionCapacityBatch = undefined; }
  });
}

/** A single per-Bot durable authority; SELECT all participating rows, decision,
 * queue order and reservation publication happen under one BEGIN IMMEDIATE.
 * No process-cache count or asynchronous fork can race this reservation. */
export function mutateExecutionCapacity<T>(
  botId: string,
  mutate: (state: ExecutionCapacityState, fresh: Map<string, Session>) => T,
  unchanged?: {
    sessionId: string;
    result: T;
    /** Pure proof against the fresh ledger and exact row, inside the same
     * occupancy-checked transaction. Never use a cached screen tuple here. */
    matches(state: Readonly<ExecutionCapacityState>, row: Readonly<Session>): boolean;
  },
): T {
  if (executionCapacityBatch) {
    if (executionCapacityBatch.botId !== botId) throw new Error('execution capacity batch receiver mismatch');
    return mutate(executionCapacityBatch.state, executionCapacityBatch.rows);
  }
  loadForWrite();
  if (botId !== currentAppId || !ownStore) throw new Error('execution capacity requires the owned Bot session store');
  const store = ownStore;
  const changed = new Map<string, Session>();
  const result = runOwnedWriteTransaction(store, false, () => {
    // A copied old daemon's store handle is not current receiver ownership.
    const owner = readOccupancyInTxn(store.db);
    if ((owner && (!occupancyHolder || owner.ownerPid !== occupancyHolder.pid || owner.bootId !== occupancyHolder.bootId))
      || (occupancyHolder && !owner)) throw new Error('execution capacity receiver occupancy displaced');
    migrateLegacyExecutionCapacityInTxn(store.db, botId);
    const loadedCapacity = loadNormalizedCapacityInTxn(store.db, botId);
    const { state } = loadedCapacity;
    // A read-only observation must retain the same receiver and revision
    // fences as a mutation, even when no ledger value would change.
    for (const record of Object.values(state.records)) {
      const revision = record.revision ?? 0;
      if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid execution capacity CAS revision');
    }
    if (unchanged) {
      const entry = store.db.prepare('SELECT row FROM sessions WHERE session_id = ?').get(unchanged.sessionId) as { row: string } | undefined;
      const row = entry ? parseSessionRow(entry.row) : undefined;
      if (row?.sessionId === unchanged.sessionId && unchanged.matches(state, row)) return unchanged.result;
    }
    const recordBefore = new Map(Object.entries(state.records).map(([id, record]) => [
      id,
      {
        recordJson: serializeRecordWithoutHistory(record),
        historyJson: JSON.stringify(record.history),
        revision: record.revision ?? 0,
      },
    ] as const));
    const rows = new Map<string, Session>();
    const before = new Map<string, string>();
    for (const entry of store.selectAll.all() as { session_id: string; row: string }[]) {
      // A corrupt row must fail closed, not disappear from a capacity count.
      const row = parseSessionRow(entry.row);
      rows.set(entry.session_id, row);
      before.set(entry.session_id, JSON.stringify(row.executionCapacity));
    }
    const outcome = mutate(state, rows);
    const dirtyRecords = new Map<string, { record: ExecutionCapacityRecord; recordJson: string; historyChanged: boolean }>();
    for (const [id, record] of Object.entries(state.records)) {
      const prior = recordBefore.get(id);
      const nextRecordJson = serializeRecordWithoutHistory(record);
      const nextHistoryJson = JSON.stringify(record.history);
      const recordChanged = !prior || nextRecordJson !== prior.recordJson;
      const historyChanged = !prior || nextHistoryJson !== prior.historyJson;
      if (recordChanged || historyChanged) {
        const revision = (prior?.revision ?? 0) + 1;
        if (!Number.isSafeInteger(revision)) throw new Error('execution capacity CAS revision exhausted');
        record.revision = revision;
        dirtyRecords.set(id, { record, recordJson: serializeRecordWithoutHistory(record), historyChanged });
      }
    }
    const deletedRecordIds: string[] = [];
    for (const id of recordBefore.keys()) {
      if (!Object.prototype.hasOwnProperty.call(state.records, id)) deletedRecordIds.push(id);
    }
    // Validate the complete transaction result before either ledger or Session projections commit.
    validateExecutionCapacityState(state, botId);
    for (const [id, row] of rows) if (JSON.stringify(row.executionCapacity) !== before.get(id)) {
      persistRow(row, { executionCapacityWrite: true });
      changed.set(id, row);
    }
    const nextMetaKey = JSON.stringify([state.nextOrder, state.lastColdStartAt ?? null, state.cursor ?? null, state.initiators ?? null]);
    const metaChanged = !loadedCapacity.hasMetaRow || nextMetaKey !== loadedCapacity.metaKey;
    if (metaChanged) {
      upsertMetaRow(store.db, state);
    }
    for (const id of deletedRecordIds) {
      store.db.prepare('DELETE FROM execution_capacity_history WHERE session_id = ?').run(id);
      store.db.prepare('DELETE FROM execution_capacity_records WHERE session_id = ?').run(id);
    }
    for (const [id, dirty] of dirtyRecords) {
      upsertRecordRow(store.db, dirty.record, dirty.recordJson);
      if (!dirty.historyChanged) continue;
      const existingSeq = loadedCapacity.historySeqs.get(id) ?? new Map<string, { seq: number; row: string }>();
      const nextIds = new Set(dirty.record.history.map(item => item.id));
      for (const oldId of existingSeq.keys()) {
        if (!nextIds.has(oldId)) {
          store.db.prepare('DELETE FROM execution_capacity_history WHERE session_id = ? AND request_id = ?').run(id, oldId);
        }
      }
      let maxSeq = -1;
      for (const entry of existingSeq.values()) if (entry.seq > maxSeq) maxSeq = entry.seq;
      let prevSeq = -1;
      for (const item of dirty.record.history) {
        const serializedItem = JSON.stringify(item);
        const existing = existingSeq.get(item.id);
        if (existing && existing.seq > prevSeq) {
          prevSeq = existing.seq;
          if (existing.row !== serializedItem) {
            upsertHistoryRow(store.db, dirty.record, existing.seq, item, serializedItem);
          }
          continue;
        }
        maxSeq = Math.max(maxSeq, prevSeq) + 1;
        prevSeq = maxSeq;
        upsertHistoryRow(store.db, dirty.record, maxSeq, item, serializedItem);
      }
    }
    testOnlyBeforeExecutionCapacityCommit?.();
    return outcome;
  });
  // Transaction committed: normalized tables and the old-build rollback fence exist.
  migratedCapacityDbs.add(store.db);
  // Publish projections only after commit; other fields still belong to their
  // existing exact mutation writers and are not overwritten from this snapshot.
  for (const [id, row] of changed) {
    const cached = sessions.get(id);
    if (cached) {
      cached.executionCapacity = structuredClone(row.executionCapacity);
      // A housekeeping batch may grandfather-freeze a legacy creatorBirth on the
      // row inside the transaction; publish that durable identity to the live
      // cached session too so the next admission does not re-freeze it.
      if (row.creatorBirth && !cached.creatorBirth) cached.creatorBirth = structuredClone(row.creatorBirth);
    }
  }
  return result;
}

/** Persist one fresh Session row in the exact same transaction as its capacity
 * mutation. Runtime mirrors are updated by the caller only after this commits. */
export function mutateExecutionCapacityWithSession<T>(
  botId: string,
  sessionId: string,
  mutate: (state: ExecutionCapacityState, fresh: Map<string, Session>, row: Session) => T | undefined,
): T | undefined {
  return mutateExecutionCapacity(botId, (state, rows) => {
    const row = rows.get(sessionId);
    if (!row) throw new Error('execution capacity Session row missing');
    const result = mutate(state, rows, row);
    if (result === undefined) return undefined;
    persistRow(row, { executionCapacityWrite: true });
    return result;
  });
}

export function executionCapacityOwnedBotId(): string | undefined {
  if (!currentAppId || !sqliteBootstrapAllowed) return undefined;
  loadForWrite(); // Installation attaches the already selected receiver, never switches it.
  return ownStore ? currentAppId : undefined;
}

export function executionCapacityNeedsMigration(botId: string): boolean {
  if (executionCapacityBatch) return false;
  loadForWrite();
  if (botId !== currentAppId || !ownStore) throw new Error('execution capacity requires the owned Bot session store');
  const db = ownStore.db;
  const meta = sqliteTableExists(db, 'execution_capacity_meta')
    ? db.prepare('SELECT id FROM execution_capacity_meta WHERE id = 1').get() : undefined;
  const legacy = readLegacyCapacityRow(db);
  // No meta means only a real legacy row needs cutover. With normalized meta,
  // anything other than our exact fence (including a missing fence) needs a write.
  return meta ? legacy?.value !== legacyCapacityRollbackFence(botId) : legacy !== undefined;
}

export function readExecutionCapacityState(botId: string): ExecutionCapacityState | undefined {
  if (executionCapacityBatch) {
    if (executionCapacityBatch.botId !== botId) throw new Error('execution capacity batch receiver mismatch');
    return executionCapacityBatch.state;
  }
  loadForWrite();
  if (botId !== currentAppId || !ownStore) throw new Error('execution capacity requires the owned Bot session store');
  return readExecutionCapacityStateFromDb(ownStore.db, botId);
}

/** O(1) point lookup for a single session's execution-capacity record without
 * deserializing unrelated sessions. Strictly read-only with legacy fallback. */
export function readExecutionCapacityRecord(botId: string, sessionId: string): ExecutionCapacityRecord | undefined {
  if (executionCapacityBatch) {
    if (executionCapacityBatch.botId !== botId) throw new Error('execution capacity batch receiver mismatch');
    return executionCapacityBatch.state.records[sessionId];
  }
  loadForWrite();
  if (botId !== currentAppId || !ownStore) throw new Error('execution capacity requires the owned Bot session store');
  const store = ownStore;
  return withExecutionCapacityReadSnapshot(store.db, () => {
    if (migratedCapacityDbs.has(store.db) || sqliteTableExists(store.db, 'execution_capacity_meta')) {
      const meta = store.db.prepare('SELECT version, bot_id FROM execution_capacity_meta WHERE id = 1').get() as { version: number; bot_id: string } | undefined;
      if (meta) {
        if (meta.version !== EXECUTION_CAPACITY_STORAGE_VERSION || meta.bot_id !== botId) {
          throw new Error('invalid executing-session capacity journal');
        }
        assertLegacyCapacityRollbackFence(store.db, botId);
        const recRow = store.db.prepare('SELECT session_id, revision, row FROM execution_capacity_records WHERE session_id = ?').get(sessionId) as RecordRow | undefined;
        if (!recRow) return undefined;
        const histRows = store.db.prepare('SELECT row FROM execution_capacity_history WHERE session_id = ? ORDER BY seq ASC').all(sessionId) as Array<{ row: string }>;
        const parsed = JSON.parse(recRow.row) as ExecutionCapacityRecord;
        parsed.revision = recRow.revision;
        parsed.history = histRows.map(h => JSON.parse(h.row) as CapacityRequest);
        validateExecutionCapacityRecord(sessionId, parsed);
        return parsed;
      }
    }
    const hit = readLegacyCapacityRow(store.db);
    return hit ? parseExecutionCapacityState(hit.value, botId).records[sessionId] : undefined;
  });
}

function legacyTMatesNoticeTaskIds(notice: NonNullable<Session['legacyTMatesRetirementNotice']>): string[] {
  return [...(notice.remoteTaskIds ?? []), ...(notice.remoteTaskId ? [notice.remoteTaskId] : [])]
    .map(id => id.trim()).filter((id, index, ids) => !!id && ids.indexOf(id) === index);
}

function migrateLegacyTMatesRetirementNoticeRow(row: Session): void {
  const pending = row.legacyTMatesRetirementNotice;
  if (!pending) return;
  const noticeTaskIds = legacyTMatesNoticeTaskIds(pending);
  const residualTaskIds = [...(row.legacyTMatesResidual?.remoteTaskIds ?? [])];
  for (const id of noticeTaskIds) if (!residualTaskIds.includes(id)) residualTaskIds.push(id);
  row.legacyTMatesResidual = {
    ...(residualTaskIds.length ? { remoteTaskIds: residualTaskIds } : {}),
    retiredAt: row.legacyTMatesResidual?.retiredAt ?? pending.retiredAt,
  };
  row.legacyTMatesRetirementNotice = {
    ...(noticeTaskIds.length ? { remoteTaskIds: noticeTaskIds } : {}),
    noticePending: true,
    retiredAt: pending.retiredAt,
  };
}

/** Upgrade R2's single-id pending markers before any restore replay/delivery. */
export function migrateLegacyTMatesRetirementNotices(): void {
  const sessionIds = listSessions().flatMap(row => {
    const pending = row.legacyTMatesRetirementNotice;
    if (!pending || (row.legacyTMatesResidual && pending.remoteTaskId === undefined)) return [];
    return [row.sessionId];
  });
  if (!sessionIds.length) return;
  mutateOwnedSessionsAtomically(sessionIds, rows => {
    for (const sessionId of sessionIds) migrateLegacyTMatesRetirementNoticeRow(rows.get(sessionId)!);
  }, { legacyTMatesRetirementWrite: true });
}

/**
 * Confirm delivery of the legacy TMates retirement notice and remove its
 * durable outbox marker. The compare-and-set is bound to the exact id set that
 * was actually delivered: a concurrent close that merged another run id must
 * keep the newer pending notice instead of letting a stale ack erase it.
 */
export function clearLegacyTMatesRetirementNotice(
  sessionId: string,
  expected: { remoteTaskIds: readonly string[] },
): boolean {
  let cleared = false;
  mutateOwnedSessionsAtomically([sessionId], rows => {
    const row = rows.get(sessionId);
    if (!row) return;
    migrateLegacyTMatesRetirementNoticeRow(row);
    const pending = row.legacyTMatesRetirementNotice;
    if (!pending) return;
    const currentIds = legacyTMatesNoticeTaskIds(pending);
    const expectedIds = expected.remoteTaskIds.map(id => id.trim())
      .filter((id, index, ids) => !!id && ids.indexOf(id) === index);
    if (JSON.stringify(currentIds) !== JSON.stringify(expectedIds)) return;
    row.legacyTMatesRetirementNotice = undefined;
    cleared = true;
  }, { nonblocking: true, legacyTMatesRetirementWrite: true });
  return cleared;
}

export function mutateOwnedSessionsAtomically<T>(
  sessionIds: readonly string[],
  mutate: (fresh: Map<string, Session>) => T,
  options: {
    /** Fail fast with SessionStoreBusyError instead of blocking the daemon's
     * event loop behind the connection's normal busy_timeout. */
    nonblocking?: boolean;
    /** Explicit pin writer, never ordinary metadata. */
    modelPinWrite?: true;
    /** Creation checkpoints are changed only from fresh transactional rows. */
    sharedThreadOpeningWrite?: true;
    /** Dedicated sessionTag writer; ordinary atomic mutations stay read-only for it. */
    sessionTagWrite?: true;
    /** Dedicated injection-mode update; ordinary metadata cannot rewind it. */
    promptInjectionWrite?: true;
    /** Dedicated legacy TMates park/ack writer; ordinary mutations inherit durable. */
    legacyTMatesRetirementWrite?: true;
  } = {},
): { result: T; rows: Map<string, Session> } {
  loadForWrite();
  const unique = [...new Set(sessionIds)];
  if (unique.length !== sessionIds.length) {
    throw new Error('duplicate session id in atomic session mutation');
  }
  const store = ownStore;
  if (!store) {
    throw new SessionStoreUnavailableError(new Error('owned session store is not attached'));
  }
  const fresh = new Map<string, Session>();
  let result!: T;
  runOwnedWriteTransaction(store, options.nonblocking === true, () => {
    for (const sessionId of unique) {
      const hit = store.selectRow.get(sessionId) as { row: string } | undefined;
      if (!hit) throw new Error(`atomic session mutation cannot find ${sessionId}`);
      fresh.set(sessionId, structuredClone(parseSessionRow(hit.row)));
    }
    result = mutate(fresh);
    for (const row of fresh.values()) persistRow(row, options);
  });
  for (const [sessionId, row] of fresh) {
    const cached = sessions.get(sessionId);
    if (cached) {
      for (const key of Object.keys(cached)) delete (cached as unknown as Record<string, unknown>)[key];
      Object.assign(cached, structuredClone(row));
      fresh.set(sessionId, cached);
    } else {
      sessions.set(sessionId, row);
    }
  }
  return { result, rows: fresh };
}

/** Atomically mutate only the sessionTag projection on a fresh durable row.
 * Returning undefined deliberately clears it. Other fields are never copied
 * from a caller's stale Session object. */
export function updateSessionTag(
  sessionId: string,
  mutate: (current: Session['sessionTag']) => Session['sessionTag'],
): Session {
  const { rows } = mutateOwnedSessionsAtomically([sessionId], fresh => {
    const row = fresh.get(sessionId)!;
    const current = row.sessionTag ? structuredClone(row.sessionTag) : undefined;
    const next = mutate(current);
    if (current && next) {
      if (next.seq < current.seq || (next.submittedSeq ?? 0) < (current.submittedSeq ?? 0)) {
        throw new Error('session tag sequence regression refused');
      }
    }
    if (next && (next.submittedSeq ?? 0) > next.seq) {
      throw new Error('session tag submitted sequence exceeds current sequence');
    }
    if (next) row.sessionTag = structuredClone(next);
    else delete row.sessionTag;
  }, { sessionTagWrite: true });
  return rows.get(sessionId)!;
}

export type EnsurePrincipalLaneSourceResult =
  | { status: 'ready'; source: PrincipalLaneSourceState; lane: PrincipalLaneBinding }
  | { status: 'retry'; reason: 'canonical_cwd_unavailable' | 'workspace_migration_busy' }
  | { status: 'disabled'; reason: 'caller_identity_unproven' }
  | { status: 'quarantined'; reason: string };

interface PrincipalLaneSourceSidecarRow {
  source_principal_key: string;
  canonical_cwd: string;
  workspace_epoch: number;
  workspace_group_id: string;
  phase: string;
  revision: number;
  row: string;
}

interface PrincipalLaneSidecarRow {
  lane_id: string;
  session_id: string;
  principal_key: string;
  routing_anchor: string;
  workspace_epoch: number;
  phase: string;
  revision: number;
  row: string;
}

interface PrincipalLaneWorktreeSidecarRow {
  materialization_id: string;
  source_session_id: string;
  lane_id: string;
  session_id: string;
  principal_key: string;
  workspace_epoch: number;
  source_repo_root: string;
  source_git_common_dir: string;
  worktree_root: string;
  worktree_git_common_dir: string;
  working_dir: string;
  branch: string;
  phase: string;
  revision: number;
  row: string;
}

type ParsedPrincipalLaneSidecar = {
  binding: PrincipalLaneBinding;
  sessionId: string;
};

function parseSourceSidecar(
  hit: PrincipalLaneSourceSidecarRow | undefined,
  displayTarget: PrincipalLaneDisplayTarget,
  sourceSessionId: string,
): { ok: true; value: PrincipalLaneSourceState } | { ok: false; error: string } {
  if (!hit) return { ok: false, error: 'missing_sidecar' };
  if (hit.phase === 'quarantined') return { ok: false, error: 'stored_quarantine' };
  let raw: unknown;
  try { raw = JSON.parse(hit.row); } catch { return { ok: false, error: 'invalid_json' }; }
  const parsed = parsePrincipalLaneSourceState(raw, displayTarget, sourceSessionId);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (hit.source_principal_key !== value.sourcePrincipalKey
      || hit.canonical_cwd !== value.canonicalCwd
      || Number(hit.workspace_epoch) !== value.workspaceEpoch
      || hit.workspace_group_id !== value.workspaceGroupId
      || hit.phase !== value.phase
      || Number(hit.revision) !== value.revision) {
    return { ok: false, error: 'indexed_value_mismatch' };
  }
  return { ok: true, value };
}

function parseLaneSidecar(
  hit: PrincipalLaneSidecarRow | undefined,
  expected: { displayTarget: PrincipalLaneDisplayTarget; sourceSessionId: string },
): { ok: true; value: ParsedPrincipalLaneSidecar } | { ok: false; error: string } {
  if (!hit) return { ok: false, error: 'missing_sidecar' };
  if (hit.phase === 'quarantined') return { ok: false, error: 'stored_quarantine' };
  let raw: unknown;
  try { raw = JSON.parse(hit.row); } catch { return { ok: false, error: 'invalid_json' }; }
  const parsed = parsePrincipalLaneBinding(raw, expected);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (hit.lane_id !== value.laneId
      || hit.principal_key !== value.principalKey
      || hit.routing_anchor !== value.routingAnchor
      || Number(hit.workspace_epoch) !== value.workspaceEpoch
      || hit.phase !== value.phase
      || Number(hit.revision) !== value.revision
      || typeof hit.session_id !== 'string'
      || hit.session_id.length === 0) {
    return { ok: false, error: 'indexed_value_mismatch' };
  }
  return { ok: true, value: { binding: value, sessionId: hit.session_id } };
}

function parseWorktreeSidecar(
  hit: PrincipalLaneWorktreeSidecarRow | undefined,
  expected: {
    sourceSessionId: string;
    laneId: string;
    sessionId: string;
    principalKey: string;
    workspaceEpoch: number;
  },
): { ok: true; value: PrincipalLaneWorktreeProof } | { ok: false; error: string } {
  if (!hit) return { ok: false, error: 'missing_sidecar' };
  if (hit.phase === 'quarantined') return { ok: false, error: 'stored_quarantine' };
  let raw: unknown;
  try { raw = JSON.parse(hit.row); } catch { return { ok: false, error: 'invalid_json' }; }
  const parsed = parsePrincipalLaneWorktreeProof(raw, expected);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (hit.materialization_id !== value.materializationId
      || hit.source_session_id !== value.sourceSessionId
      || hit.lane_id !== value.laneId
      || hit.session_id !== value.sessionId
      || hit.principal_key !== value.principalKey
      || Number(hit.workspace_epoch) !== value.workspaceEpoch
      || hit.source_repo_root !== value.sourceRepoRoot
      || hit.source_git_common_dir !== value.sourceGitCommonDir
      || hit.worktree_root !== value.worktreeRoot
      || hit.worktree_git_common_dir !== value.worktreeGitCommonDir
      || hit.working_dir !== value.workingDir
      || hit.branch !== value.branch
      || hit.phase !== value.phase
      || Number(hit.revision) !== value.revision) {
    return { ok: false, error: 'indexed_value_mismatch' };
  }
  return { ok: true, value };
}

function readPrincipalLaneWorktreeRow(
  store: SqliteReadStore,
  sourceSessionId: string,
  laneId: string,
): PrincipalLaneWorktreeSidecarRow | undefined {
  return store.db.prepare(
    'SELECT materialization_id, source_session_id, lane_id, session_id, principal_key, '
    + 'workspace_epoch, source_repo_root, source_git_common_dir, worktree_root, '
    + 'worktree_git_common_dir, working_dir, branch, phase, revision, row '
    + 'FROM principal_lane_worktrees WHERE source_session_id = ? AND lane_id = ?',
  ).get(sourceSessionId, laneId) as PrincipalLaneWorktreeSidecarRow | undefined;
}

function quarantinePrincipalLaneWorktree(
  store: OwnSqliteStore,
  sourceSessionId: string,
  laneId: string,
): void {
  store.db.prepare(
    "UPDATE principal_lane_worktrees SET phase = 'quarantined' "
    + 'WHERE source_session_id = ? AND lane_id = ?',
  ).run(sourceSessionId, laneId);
}

function quarantinePrincipalLaneSource(store: OwnSqliteStore, sourceSessionId: string): void {
  store.db.prepare(
    "UPDATE principal_lane_sources SET phase = 'quarantined' WHERE source_session_id = ?",
  ).run(sourceSessionId);
}

function quarantinePrincipalLane(
  store: OwnSqliteStore,
  sourceSessionId: string,
  laneId = 'source',
): void {
  store.db.prepare(
    "UPDATE principal_lanes SET phase = 'quarantined' WHERE source_session_id = ? AND lane_id = ?",
  ).run(sourceSessionId, laneId);
}

function canonicalSessionCwd(session: Session): string {
  const cwd = resolve(session.workingDir || process.cwd());
  try { return realpathSync(cwd); } catch { return cwd; }
}

function strictCanonicalSessionCwd(session: Session): string | undefined {
  try { return realpathSync(resolve(session.workingDir || process.cwd())); }
  catch { return undefined; }
}

function sourceRoutingAnchor(target: PrincipalLaneDisplayTarget): string {
  return target.scope === 'chat' ? target.chatId : target.rootMessageId;
}

function initialPrincipalWorkspaceGroup(
  larkAppId: string,
  canonicalCwd: string,
  now: string,
): PrincipalWorkspaceGroup {
  return {
    version: 1,
    groupId: principalWorkspaceGroupIdV2(larkAppId, canonicalCwd),
    groupKeyVersion: PRINCIPAL_WORKSPACE_GROUP_KEY_VERSION,
    larkAppId,
    canonicalCwd,
    phase: 'active',
    revision: 1,
    lastLeaseGeneration: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function initialPrincipalWorkspaceMember(args: {
  sourceSessionId: string;
  laneId: string;
  sessionId: string;
  groupId: string;
  workspaceEpoch: number;
  now: string;
}): PrincipalWorkspaceMember {
  return {
    version: 1,
    sourceSessionId: args.sourceSessionId,
    laneId: args.laneId,
    sessionId: args.sessionId,
    groupId: args.groupId,
    workspaceEpoch: args.workspaceEpoch,
    membershipPhase: 'active',
    revision: 1,
    createdAt: args.now,
    updatedAt: args.now,
  };
}

function insertPrincipalWorkspaceGroup(
  store: OwnSqliteStore,
  group: PrincipalWorkspaceGroup,
): void {
  store.db.prepare(
    'INSERT INTO principal_workspace_groups '
    + '(group_id, group_key_version, lark_app_id, canonical_cwd, phase, revision, '
    + 'last_lease_generation, row) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    group.groupId, group.groupKeyVersion, group.larkAppId, group.canonicalCwd,
    group.phase, group.revision, group.lastLeaseGeneration, JSON.stringify(group),
  );
}

function insertPrincipalWorkspaceMember(
  store: OwnSqliteStore,
  member: PrincipalWorkspaceMember,
): void {
  store.db.prepare(
    'INSERT INTO principal_workspace_members '
    + '(source_session_id, lane_id, session_id, group_id, workspace_epoch, '
    + 'membership_phase, revision, row) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    member.sourceSessionId, member.laneId, member.sessionId, member.groupId,
    member.workspaceEpoch, member.membershipPhase, member.revision, JSON.stringify(member),
  );
}

interface PrincipalWorkspaceGroupRow {
  group_id: string;
  group_key_version: number;
  lark_app_id: string;
  canonical_cwd: string;
  phase: string;
  revision: number;
  last_lease_generation: number;
  row: string;
}

interface PrincipalWorkspaceMemberRow {
  source_session_id: string;
  lane_id: string;
  session_id: string;
  group_id: string;
  workspace_epoch: number;
  membership_phase: string;
  revision: number;
  row: string;
}

function parseWorkspaceGroupSidecar(hit: PrincipalWorkspaceGroupRow | undefined):
  | { ok: true; value: PrincipalWorkspaceGroup }
  | { ok: false; error: string } {
  if (!hit) return { ok: false, error: 'missing_group' };
  if (hit.phase === 'quarantined') return { ok: false, error: 'stored_quarantine' };
  let raw: unknown;
  try { raw = JSON.parse(hit.row); } catch { return { ok: false, error: 'invalid_json' }; }
  const parsed = parsePrincipalWorkspaceGroup(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (hit.group_id !== value.groupId
      || Number(hit.group_key_version) !== value.groupKeyVersion
      || hit.lark_app_id !== value.larkAppId
      || hit.canonical_cwd !== value.canonicalCwd
      || hit.phase !== value.phase
      || Number(hit.revision) !== value.revision
      || Number(hit.last_lease_generation) !== value.lastLeaseGeneration) {
    return { ok: false, error: 'indexed_value_mismatch' };
  }
  return { ok: true, value };
}

function parseWorkspaceMemberSidecar(hit: PrincipalWorkspaceMemberRow | undefined):
  | { ok: true; value: PrincipalWorkspaceMember }
  | { ok: false; error: string } {
  if (!hit) return { ok: false, error: 'missing_member' };
  if (hit.membership_phase === 'quarantined') {
    return { ok: false, error: 'stored_quarantine' };
  }
  let raw: unknown;
  try { raw = JSON.parse(hit.row); } catch { return { ok: false, error: 'invalid_json' }; }
  const parsed = parsePrincipalWorkspaceMember(raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (hit.source_session_id !== value.sourceSessionId
      || hit.lane_id !== value.laneId
      || hit.session_id !== value.sessionId
      || hit.group_id !== value.groupId
      || Number(hit.workspace_epoch) !== value.workspaceEpoch
      || hit.membership_phase !== value.membershipPhase
      || Number(hit.revision) !== value.revision) {
    return { ok: false, error: 'indexed_value_mismatch' };
  }
  return { ok: true, value };
}

function readWorkspaceGroupRow(
  store: SqliteReadStore,
  groupId: string,
): PrincipalWorkspaceGroupRow | undefined {
  return store.db.prepare(
    'SELECT group_id, group_key_version, lark_app_id, canonical_cwd, phase, revision, '
    + 'last_lease_generation, row FROM principal_workspace_groups WHERE group_id = ?',
  ).get(groupId) as PrincipalWorkspaceGroupRow | undefined;
}

function readWorkspaceMemberRow(
  store: SqliteReadStore,
  sourceSessionId: string,
  laneId: string,
): PrincipalWorkspaceMemberRow | undefined {
  return store.db.prepare(
    'SELECT source_session_id, lane_id, session_id, group_id, workspace_epoch, '
    + 'membership_phase, revision, row FROM principal_workspace_members '
    + 'WHERE source_session_id = ? AND lane_id = ?',
  ).get(sourceSessionId, laneId) as PrincipalWorkspaceMemberRow | undefined;
}

function quarantinePrincipalWorkspaceGroup(store: OwnSqliteStore, groupId: string): void {
  store.db.prepare(
    "UPDATE principal_workspace_groups SET phase = 'quarantined' WHERE group_id = ?",
  ).run(groupId);
}

function quarantinePrincipalWorkspaceMember(
  store: OwnSqliteStore,
  sourceSessionId: string,
  laneId: string,
): void {
  store.db.prepare(
    "UPDATE principal_workspace_members SET membership_phase = 'quarantined' "
    + 'WHERE source_session_id = ? AND lane_id = ?',
  ).run(sourceSessionId, laneId);
}

function principalWorkspaceMemberIdentityMatchesLane(
  member: PrincipalWorkspaceMember,
  lane: ParsedPrincipalLaneSidecar,
  source: PrincipalLaneSourceState,
): boolean {
  return member.sourceSessionId === lane.binding.sourceSessionId
    && member.laneId === lane.binding.laneId
    && member.sessionId === lane.sessionId
    && member.groupId === source.workspaceGroupId
    && member.workspaceEpoch === source.workspaceEpoch;
}

/**
 * Atomically bind a legacy source to human lane 0 and create its workspace
 * epoch/index sidecars. The authoritative display target is derived from the
 * persisted source row, never from the inbound event. An unproven caller only
 * disables principal-lane routing for this source; the legacy session remains
 * active and otherwise unchanged.
 */
export function ensurePrincipalLaneSource(args: {
  sourceSessionId: string;
  caller: InboundPrincipal;
  now?: string;
}): EnsurePrincipalLaneSourceResult {
  loadForWrite();
  if (args.caller.senderType !== 'user') {
    throw new Error('bot principal cannot initialize a human principal lane');
  }
  const store = ownStore;
  if (!store || !currentAppId) {
    throw new SessionStoreUnavailableError(new Error('owned app-scoped session store is not attached'));
  }
  const now = args.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs) || new Date(nowMs).toISOString() !== now) {
    throw new Error('invalid principal-lane migration timestamp');
  }
  let nextSession: Session | undefined;
  const result = runOwnedWriteTransaction(store, false, (): EnsurePrincipalLaneSourceResult => {
    const hit = store.selectRow.get(args.sourceSessionId) as { row: string } | undefined;
    if (!hit) throw new Error(`principal-lane source session not found: ${args.sourceSessionId}`);
    const sourceSession = parseSessionRow(hit.row);
    const cachedSource = sessions.get(args.sourceSessionId);
    reapplyRetainedRecoveryCancellation(sourceSession, cachedSource);
    reapplySilentNextStepRevocation(sourceSession, cachedSource?.nextStepRevocations);
    if (sourceSession.status !== 'active') throw new Error('principal-lane source session is not active');
    if (sourceSession.principalLaneDisabledReason) {
      return { status: 'disabled', reason: sourceSession.principalLaneDisabledReason };
    }
    if (sourceSession.principalLaneQuarantineReason) {
      return { status: 'quarantined', reason: sourceSession.principalLaneQuarantineReason };
    }
    const displayTarget = sourceSessionDisplayTarget(sourceSession, currentAppId!);
    if (!displayTarget) {
      nextSession = { ...sourceSession, principalLaneQuarantineReason: 'invalid_source_display_target' };
      const update = store.updateExact.run(
        sessionStatusText(nextSession), JSON.stringify(nextSession), nextSession.sessionId, hit.row,
      );
      if (Number(update.changes) !== 1) {
        throw new Error('source session changed during lane quarantine');
      }
      return { status: 'quarantined', reason: 'invalid_source_display_target' };
    }

    const sourceHit = store.db.prepare(
      'SELECT source_principal_key, canonical_cwd, workspace_epoch, workspace_group_id, '
      + 'phase, revision, row FROM principal_lane_sources WHERE source_session_id = ?',
    ).get(args.sourceSessionId) as PrincipalLaneSourceSidecarRow | undefined;
    const laneHit = store.db.prepare(
      'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, '
      + "phase, revision, row FROM principal_lanes WHERE source_session_id = ? AND lane_id = 'source'",
    ).get(args.sourceSessionId) as PrincipalLaneSidecarRow | undefined;
    if (sourceHit || laneHit) {
      const parsedSource = parseSourceSidecar(sourceHit, displayTarget, args.sourceSessionId);
      const parsedLane = parseLaneSidecar(laneHit, { displayTarget, sourceSessionId: args.sourceSessionId });
      if (!parsedSource.ok || !parsedLane.ok
          || parsedLane.value.binding.laneId !== 'source'
          || parsedLane.value.sessionId !== args.sourceSessionId
          || parsedSource.value.sourcePrincipalKey !== parsedLane.value.binding.principalKey
          || parsedSource.value.workspaceEpoch !== parsedLane.value.binding.workspaceEpoch) {
        const sourceLaneMismatch = parsedSource.ok && parsedLane.ok;
        const reason = !parsedSource.ok
          ? `source:${parsedSource.error}`
          : !parsedLane.ok ? `lane:${parsedLane.error}` : 'source_lane_mismatch';
        if (!parsedSource.ok) quarantinePrincipalLaneSource(store, args.sourceSessionId);
        if (!parsedLane.ok || sourceLaneMismatch) quarantinePrincipalLane(store, args.sourceSessionId);
        return { status: 'quarantined', reason };
      }
      upsertPrincipalLaneSourceOpenAlias(store, sourceSession, parsedLane.value.binding.principalKey, now);
      return { status: 'ready', source: parsedSource.value, lane: parsedLane.value.binding };
    }

    const migration = decideLegacySourceMigration({
      session: sourceSession,
      inboundLarkAppId: currentAppId!,
      caller: args.caller,
    });
    if (migration.kind === 'disable_principal_lanes') {
      nextSession = { ...sourceSession, principalLaneDisabledReason: migration.reason };
      const update = store.updateExact.run(
        sessionStatusText(nextSession), JSON.stringify(nextSession),
        nextSession.sessionId, hit.row,
      );
      if (Number(update.changes) !== 1) throw new Error('source session changed during lane migration');
      store.db.prepare(
        'INSERT INTO principal_lane_migration_audit '
        + '(audit_id, source_session_id, lark_app_id, outcome, reason, created_at) '
        + 'VALUES (?, ?, ?, ?, ?, ?)',
      ).run(randomUUID(), sourceSession.sessionId, currentAppId!, 'disabled', migration.reason, now);
      return { status: 'disabled', reason: migration.reason };
    }

    const canonicalCwd = strictCanonicalSessionCwd(sourceSession);
    if (!canonicalCwd) return { status: 'retry', reason: 'canonical_cwd_unavailable' };
    const workspaceEpoch = 1;
    const workspaceGroup = initialPrincipalWorkspaceGroup(currentAppId!, canonicalCwd, now);
    const source: PrincipalLaneSourceState = {
      version: 1,
      sourcePrincipalKey: migration.principalKey,
      displayTarget,
      canonicalCwd,
      workspaceEpoch,
      workspaceGroupId: workspaceGroup.groupId,
      workspaceGroupKeyVersion: PRINCIPAL_WORKSPACE_GROUP_KEY_VERSION,
      phase: 'active',
      revision: 1,
      updatedAt: now,
      migrationAudit: {
        evidence: migration.evidence,
        migratedAt: now,
        larkAppId: currentAppId!,
      },
    };
    const lane: PrincipalLaneBinding = {
      version: 1,
      laneId: 'source',
      sourceSessionId: sourceSession.sessionId,
      principalKey: migration.principalKey,
      principal: migration.principal,
      routingAnchor: sourceRoutingAnchor(displayTarget),
      displayTarget,
      workspaceEpoch,
      phase: 'active',
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    const groupById = readWorkspaceGroupRow(store, workspaceGroup.groupId);
    const groupByIdentity = store.db.prepare(
      'SELECT group_id, group_key_version, lark_app_id, canonical_cwd, phase, revision, '
      + 'last_lease_generation, row FROM principal_workspace_groups '
      + 'WHERE group_key_version = ? AND lark_app_id = ? AND canonical_cwd = ?',
    ).get(
      PRINCIPAL_WORKSPACE_GROUP_KEY_VERSION, currentAppId!, canonicalCwd,
    ) as PrincipalWorkspaceGroupRow | undefined;
    if (groupById && groupByIdentity && groupById.group_id !== groupByIdentity.group_id) {
      quarantinePrincipalWorkspaceGroup(store, groupById.group_id);
      quarantinePrincipalWorkspaceGroup(store, groupByIdentity.group_id);
      return { status: 'quarantined', reason: 'group:identity_collision' };
    }
    const existingGroup = groupById ?? groupByIdentity;
    if (existingGroup) {
      const parsedGroup = parseWorkspaceGroupSidecar(existingGroup);
      if (!parsedGroup.ok) {
        quarantinePrincipalWorkspaceGroup(store, existingGroup.group_id);
        return { status: 'quarantined', reason: `group:${parsedGroup.error}` };
      }
      if (parsedGroup.value.groupId !== workspaceGroup.groupId
          || parsedGroup.value.larkAppId !== workspaceGroup.larkAppId
          || parsedGroup.value.canonicalCwd !== workspaceGroup.canonicalCwd) {
        quarantinePrincipalWorkspaceGroup(store, existingGroup.group_id);
        return { status: 'quarantined', reason: 'group:identity_conflict' };
      }
      if (parsedGroup.value.phase !== 'active') {
        return { status: 'retry', reason: 'workspace_migration_busy' };
      }
    }
    store.db.prepare(
      'INSERT INTO principal_lane_sources '
      + '(source_session_id, source_principal_key, canonical_cwd, workspace_epoch, '
      + 'workspace_group_id, phase, revision, row) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      sourceSession.sessionId, source.sourcePrincipalKey, source.canonicalCwd,
      source.workspaceEpoch, source.workspaceGroupId, source.phase, source.revision,
      JSON.stringify(source),
    );
    store.db.prepare(
      'INSERT INTO principal_lanes '
      + '(lane_id, source_session_id, session_id, principal_key, routing_anchor, '
      + 'workspace_epoch, phase, revision, row) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      lane.laneId, lane.sourceSessionId, sourceSession.sessionId, lane.principalKey,
      lane.routingAnchor, lane.workspaceEpoch, lane.phase, lane.revision, JSON.stringify(lane),
    );
    if (!existingGroup) {
      insertPrincipalWorkspaceGroup(store, workspaceGroup);
    }
    insertPrincipalWorkspaceMember(store, initialPrincipalWorkspaceMember({
      sourceSessionId: sourceSession.sessionId,
      laneId: lane.laneId,
      sessionId: sourceSession.sessionId,
      groupId: workspaceGroup.groupId,
      workspaceEpoch,
      now,
    }));
    store.db.prepare(
      'INSERT INTO principal_lane_aliases '
      + '(source_session_id, alias_key, lane_id, canonical_principal_key, created_at, updated_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      sourceSession.sessionId, lane.principalKey, lane.laneId, lane.principalKey, now, now,
    );
    upsertPrincipalLaneSourceOpenAlias(store, sourceSession, lane.principalKey, now);
    nextSession = {
      ...sourceSession,
      principalLane: lane,
      principalLaneSource: source,
      principalLaneDisabledReason: undefined,
    };
    const update = store.updateExact.run(
      sessionStatusText(nextSession), JSON.stringify(nextSession), nextSession.sessionId, hit.row,
    );
    if (Number(update.changes) !== 1) throw new Error('source session changed during lane migration');
    store.db.prepare(
      'INSERT INTO principal_lane_migration_audit '
      + '(audit_id, source_session_id, lark_app_id, principal_key, outcome, evidence, created_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      randomUUID(), sourceSession.sessionId, currentAppId!, migration.principalKey,
      'bound', migration.evidence, now,
    );
    store.db.prepare(
      'INSERT INTO principal_workspace_migration_audit '
      + '(audit_id, source_session_id, event, target_group_id, from_revision, from_epoch, '
      + 'detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      randomUUID(), sourceSession.sessionId, 'created', workspaceGroup.groupId,
      0, workspaceEpoch, JSON.stringify({ laneCount: 1 }), now,
    );
    return { status: 'ready', source, lane };
  });
  if (nextSession) {
    const cached = sessions.get(args.sourceSessionId);
    if (cached) Object.assign(cached, structuredClone(nextSession));
    else sessions.set(args.sourceSessionId, nextSession);
  }
  return result;
}

/** Explicit ingress name for the only supported source bootstrap gate. The
 * persisted legacy owner remains authoritative; a B/C first message cannot
 * nominate itself as source owner. */
export type BootstrapPrincipalLaneSourceForIngressResult =
  | EnsurePrincipalLaneSourceResult
  | { status: 'retry'; reason: 'source_owner_mismatch' };

export function bootstrapPrincipalLaneSourceForIngress(args: {
  sourceSessionId: string;
  caller: InboundPrincipal;
  now?: string;
}): BootstrapPrincipalLaneSourceForIngressResult {
  loadForWrite();
  const store = ownStore;
  if (!store || !currentAppId) {
    throw new SessionStoreUnavailableError(new Error('owned app-scoped session store is not attached'));
  }
  const existing = store.db.prepare(
    'SELECT 1 AS hit FROM principal_lane_sources WHERE source_session_id = ?',
  ).get(args.sourceSessionId) as { hit: number } | undefined;
  if (!existing) {
    const hit = store.selectRow.get(args.sourceSessionId) as { row: string } | undefined;
    if (!hit) throw new Error(`principal-lane source session not found: ${args.sourceSessionId}`);
    let session: Session;
    try { session = parseSessionRow(hit.row); }
    catch { return { status: 'retry', reason: 'source_owner_mismatch' }; }
    if (decideLegacySourceMigration({
      session,
      inboundLarkAppId: currentAppId,
      caller: args.caller,
    }).kind !== 'bind') {
      return { status: 'retry', reason: 'source_owner_mismatch' };
    }
  }
  return ensurePrincipalLaneSource(args);
}

export function readPrincipalLaneSource(
  sourceSessionId: string,
): EnsurePrincipalLaneSourceResult | undefined {
  loadForWrite();
  const sourceSession = sessions.get(sourceSessionId);
  if (!sourceSession || !currentAppId || !ownStore) return undefined;
  if (sourceSession.principalLaneDisabledReason) {
    return { status: 'disabled', reason: sourceSession.principalLaneDisabledReason };
  }
  if (sourceSession.principalLaneQuarantineReason) {
    return { status: 'quarantined', reason: sourceSession.principalLaneQuarantineReason };
  }
  const displayTarget = sourceSessionDisplayTarget(sourceSession, currentAppId);
  if (!displayTarget) {
    mutateOwnedSessionsAtomically([sourceSessionId], rows => {
      const fresh = rows.get(sourceSessionId);
      if (!fresh) throw new Error(`principal-lane source session not found: ${sourceSessionId}`);
      fresh.principalLaneQuarantineReason = 'invalid_source_display_target';
    });
    return { status: 'quarantined', reason: 'invalid_source_display_target' };
  }
  const sourceHit = ownStore.db.prepare(
    'SELECT source_principal_key, canonical_cwd, workspace_epoch, workspace_group_id, '
    + 'phase, revision, row FROM principal_lane_sources WHERE source_session_id = ?',
  ).get(sourceSessionId) as PrincipalLaneSourceSidecarRow | undefined;
  const laneHit = ownStore.db.prepare(
    'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, '
    + "phase, revision, row FROM principal_lanes WHERE source_session_id = ? AND lane_id = 'source'",
  ).get(sourceSessionId) as PrincipalLaneSidecarRow | undefined;
  if (!sourceHit && !laneHit) return undefined;
  const source = parseSourceSidecar(sourceHit, displayTarget, sourceSessionId);
  const lane = parseLaneSidecar(laneHit, { displayTarget, sourceSessionId });
  if (!source.ok || !lane.ok
      || lane.value.binding.laneId !== 'source'
      || lane.value.sessionId !== sourceSessionId
      || source.value.sourcePrincipalKey !== lane.value.binding.principalKey
      || source.value.workspaceEpoch !== lane.value.binding.workspaceEpoch) {
    const sourceLaneMismatch = source.ok && lane.ok;
    runOwnedWriteTransaction(ownStore, false, () => {
      if (!source.ok) quarantinePrincipalLaneSource(ownStore!, sourceSessionId);
      if (!lane.ok || sourceLaneMismatch) quarantinePrincipalLane(ownStore!, sourceSessionId);
    });
    if (!source.ok) return { status: 'quarantined', reason: `source:${source.error}` };
    if (!lane.ok) return { status: 'quarantined', reason: `lane:${lane.error}` };
    return { status: 'quarantined', reason: 'source_lane_mismatch' };
  }
  return { status: 'ready', source: source.value, lane: lane.value.binding };
}

export type ResolvePrincipalLaneForIngressResult =
  | { status: 'ready'; laneId: string; routingAnchor: string }
  | { status: 'missing' }
  | { status: 'identity_conflict'; reason: 'identity_evidence_conflict' }
  | { status: 'retry'; reason: 'source_not_active' | 'lane_not_active' };

/** Resolve only the durable identity index. The returned lane id is not an
 * activation capability; callers must still run hydratePrincipalLaneForIngress
 * under lane admission before publishing a runtime session. */
export function resolvePrincipalLaneForIngress(args: {
  sourceSessionId: string;
  identity: HumanLaneIdentityEvidence;
}): ResolvePrincipalLaneForIngressResult {
  loadForWrite();
  if (!ownStore || !currentAppId) {
    throw new SessionStoreUnavailableError(new Error('owned app-scoped session store is not attached'));
  }
  const source = readPrincipalLaneSource(args.sourceSessionId);
  if (!source || source.status !== 'ready' || source.source.phase !== 'active') {
    return { status: 'retry', reason: 'source_not_active' };
  }
  const evidence = resolveHumanLaneEvidence(args.identity, currentAppId);
  if (!evidence) return { status: 'missing' };
  if (evidence.canonicalKey === source.source.sourcePrincipalKey) {
    return { status: 'ready', laneId: 'source', routingAnchor: source.lane.routingAnchor };
  }
  const rows = evidence.aliasKeys.map(aliasKey => ownStore!.db.prepare(
    'SELECT lane_id, canonical_principal_key FROM principal_lane_aliases '
    + 'WHERE source_session_id = ? AND alias_key = ?',
  ).get(args.sourceSessionId, aliasKey) as {
    lane_id: string; canonical_principal_key: string;
  } | undefined).filter((row): row is { lane_id: string; canonical_principal_key: string } => !!row);
  const laneIds = new Set(rows.map(row => row.lane_id));
  const canonicalKeys = new Set(rows.map(row => row.canonical_principal_key));
  if (laneIds.size > 1 || canonicalKeys.size > 1) {
    return { status: 'identity_conflict', reason: 'identity_evidence_conflict' };
  }
  const row = rows[0];
  if (!row) return { status: 'missing' };
  const lane = ownStore.db.prepare(
    'SELECT routing_anchor FROM principal_lanes WHERE source_session_id = ? AND lane_id = ?',
  ).get(args.sourceSessionId, row.lane_id) as { routing_anchor: string } | undefined;
  return lane?.routing_anchor
    ? { status: 'ready', laneId: row.lane_id, routingAnchor: lane.routing_anchor }
    : { status: 'retry', reason: 'lane_not_active' };
}

export type EnsureShadowPrincipalLaneResult =
  | {
      status: 'ready';
      created: boolean;
      lane: PrincipalLaneBinding;
      session: Session;
      worktree?: PrincipalLaneWorktreeProof;
    }
  | { status: 'retry'; reason: 'source_authority_changed' | 'source_not_active'
      | 'lane_not_active' | 'workspace_migration_required' | 'workspace_migration_busy'
      | 'worktree_not_committed' | 'store_busy' }
  | { status: 'identity_conflict'; reason: 'identity_evidence_conflict' }
  | { status: 'quarantined'; reason: string }
  | { status: 'unknown'; reason: 'worktree_publication_unknown' };

export interface ExpectedPrincipalLaneSourceAuthority {
  sourcePrincipalKey: string;
  sourceRevision: number;
  sourceLaneRevision: number;
  workspaceEpoch: number;
  canonicalCwd: string;
  workspaceGroupId: string;
  workspaceGroupKeyVersion: 2 | undefined;
  displayTarget: PrincipalLaneDisplayTarget;
}

type ValidatedPrincipalLaneWorkspace =
  | { ok: true; worktree?: PrincipalLaneWorktreeProof }
  | { ok: false; reason: string };

/** Validate the durable workspace carrier for one lane. Source and legacy
 * shadow lanes retain the canonical source cwd; D-live shadow lanes must have
 * one exact embedded+indexed worktree proof. */
function validatePrincipalLaneWorkspace(
  store: SqliteReadStore,
  source: PrincipalLaneSourceState,
  lane: ParsedPrincipalLaneSidecar,
  session: Session,
): ValidatedPrincipalLaneWorkspace {
  if (lane.binding.laneId === 'source') {
    return canonicalSessionCwd(session) === source.canonicalCwd
      ? { ok: true }
      : { ok: false, reason: 'source_session_cwd_mismatch' };
  }
  const proofHit = readPrincipalLaneWorktreeRow(
    store, lane.binding.sourceSessionId, lane.binding.laneId,
  );
  if (!proofHit && !session.principalLaneWorktree) {
    return canonicalSessionCwd(session) === source.canonicalCwd
      ? { ok: true }
      : { ok: false, reason: 'legacy_lane_session_cwd_mismatch' };
  }
  const indexed = parseWorktreeSidecar(proofHit, {
    sourceSessionId: lane.binding.sourceSessionId,
    laneId: lane.binding.laneId,
    sessionId: lane.sessionId,
    principalKey: lane.binding.principalKey,
    workspaceEpoch: lane.binding.workspaceEpoch,
  });
  const embedded = session.principalLaneWorktree
    ? parsePrincipalLaneWorktreeProof(session.principalLaneWorktree, {
      sourceSessionId: lane.binding.sourceSessionId,
      laneId: lane.binding.laneId,
      sessionId: lane.sessionId,
      principalKey: lane.binding.principalKey,
      workspaceEpoch: lane.binding.workspaceEpoch,
    })
    : { ok: false as const, error: 'missing_embedded_proof' };
  if (!indexed.ok) return { ok: false, reason: `worktree:${indexed.error}` };
  if (!embedded.ok) return { ok: false, reason: `worktree:${embedded.error}` };
  if (JSON.stringify(indexed.value) !== JSON.stringify(embedded.value)
      || indexed.value.sourceCanonicalCwd !== source.canonicalCwd
      || canonicalSessionCwd(session) !== indexed.value.workingDir) {
    return { ok: false, reason: 'worktree_session_sidecar_mismatch' };
  }
  return { ok: true, worktree: indexed.value };
}

async function principalLaneWorktreeGitCarrierIsIntact(proof: Pick<
  PrincipalLaneWorktreeProof,
  'sourceRepoRoot' | 'sourceGitCommonDir' | 'worktreeRoot' | 'worktreeGitCommonDir'
    | 'workingDir' | 'branch'
>): Promise<boolean> {
  try {
    const [sourceGit, worktreeGit] = await Promise.all([
      readPrincipalLaneGitIdentity(proof.sourceRepoRoot),
      readPrincipalLaneGitIdentity(proof.worktreeRoot),
    ]);
    return proof.sourceRepoRoot !== proof.worktreeRoot
      && proof.sourceGitCommonDir === proof.worktreeGitCommonDir
      && sourceGit.repoRoot === proof.sourceRepoRoot
      && sourceGit.gitCommonDir === proof.sourceGitCommonDir
      && worktreeGit.repoRoot === proof.worktreeRoot
      && worktreeGit.gitCommonDir === proof.worktreeGitCommonDir
      && worktreeGit.gitCommonDir === sourceGit.gitCommonDir
      && worktreeGit.branch === proof.branch
      && realpathSync(proof.sourceRepoRoot) === proof.sourceRepoRoot
      && realpathSync(proof.worktreeRoot) === proof.worktreeRoot
      && realpathSync(proof.workingDir) === proof.workingDir;
  } catch {
    return false;
  }
}

class PrincipalLaneAuthorityChangedError extends Error {}

type ResolvedHumanLaneEvidence = {
  canonicalPrincipal: HumanLanePrincipal;
  canonicalKey: string;
  aliasKeys: string[];
  unionId?: string;
  openId?: string;
};

function resolveHumanLaneEvidence(
  evidence: HumanLaneIdentityEvidence,
  expectedLarkAppId: string,
): ResolvedHumanLaneEvidence | undefined {
  if (evidence.larkAppId !== expectedLarkAppId) return undefined;
  const unionId = evidence.unionId?.trim() || undefined;
  const openId = evidence.openId?.trim() || undefined;
  if (!unionId && !openId) return undefined;
  const canonicalPrincipal: HumanLanePrincipal = unionId
    ? { senderType: 'user', kind: 'union', unionId }
    : { senderType: 'user', kind: 'app_open', larkAppId: expectedLarkAppId, openId: openId! };
  const canonicalKey = lanePrincipalKey(canonicalPrincipal);
  const aliasKeys = [canonicalKey];
  if (openId) {
    const openKey = lanePrincipalKey({
      senderType: 'user', kind: 'app_open', larkAppId: expectedLarkAppId, openId,
    });
    if (openKey !== canonicalKey) aliasKeys.push(openKey);
  }
  return { canonicalPrincipal, canonicalKey, aliasKeys, unionId, openId };
}

function samePrincipalDisplayTarget(
  left: PrincipalLaneDisplayTarget,
  right: PrincipalLaneDisplayTarget,
): boolean {
  return left.scope === right.scope
    && left.larkAppId === right.larkAppId
    && left.chatId === right.chatId
    && (left.scope !== 'thread'
      || (right.scope === 'thread' && left.rootMessageId === right.rootMessageId));
}

function shadowRoutingAnchor(sourceSessionId: string, laneId: string): string {
  return `principal-lane:${createHash('sha256')
    .update(`${sourceSessionId}\0${laneId}`)
    .digest('hex').slice(0, 32)}`;
}

const PRINCIPAL_LANE_RUNTIME_KEYS = [
  'cliId', 'promptInjection', 'cliLaunchSnapshot', 'cliInstanceBinding', 'cliRuntime', 'cliPathOverride',
  'codexProfile', 'codexProfileHome', 'cliConfigDir', 'wrapperCli', 'agentFrozen', 'model', 'modelPin', 'reasoningEffort', 'qoderEffortIntent', 'qoderMode', 'modelBackendVariant',
  'backendType', 'mojoIdentity', 'mojoIdentityHostDefault',
  'sandbox', 'guestToolPolicy', 'sandboxPaths', 'sandboxHidePaths',
  'readOnlyTools', 'readOnlyExtensions',
  'sandboxReadonlyPaths', 'sandboxNetwork', 'sandboxNetworkPolicy', 'sandboxWithholdBotSecret', 'protectedResults', 'protectedResultTools',
  'protectedHttpEgressPolicy', 'bytecloudBrokerStrict', 'bytecloudBrokerColdStart',
] as const satisfies readonly (keyof Session)[];

function copyPrincipalLaneRuntimeConfig(source: Session, target: Session): void {
  const sourceRecord = source as unknown as Record<string, unknown>;
  const targetRecord = target as unknown as Record<string, unknown>;
  for (const key of PRINCIPAL_LANE_RUNTIME_KEYS) {
    if (sourceRecord[key] !== undefined) targetRecord[key] = structuredClone(sourceRecord[key]);
  }
}

function principalLaneReadOnlyDecision(source: Session, targetOpenId: string | undefined) {
  return botReadOnlyTurnDecision({
    sandbox: source.sandbox,
    guestToolPolicy: source.guestToolPolicy,
    strictOwnerOpenId: getStrictOwnerOpenId(source.larkAppId ?? currentAppId!),
    senderOpenId: targetOpenId,
    senderType: 'user',
  });
}

type PrincipalLanePolicy = Pick<Session,
  'readOnlySessionLane' | 'substituteReadOnly' | 'guestGuard' | 'substituteTranscriptDelivery'>;

/** A shadow belongs to its target principal, not to the source owner's lane.
 * Tool snapshots may be copied, but owner exemption and bridge provenance must
 * be derived or preserved explicitly. */
function principalLanePolicy(source: Session, targetOpenId: string | undefined): PrincipalLanePolicy {
  const marker = source.substituteReadOnly ?? source.guestGuard;
  const inherited = (): PrincipalLanePolicy => source.guestGuard && !source.substituteReadOnly
    ? { readOnlySessionLane: 'guarded', guestGuard: structuredClone(source.guestGuard) }
    : {
        readOnlySessionLane: 'read-only',
        substituteReadOnly: structuredClone(source.substituteReadOnly),
        substituteTranscriptDelivery: source.substituteTranscriptDelivery,
      };
  if (marker?.external) return inherited();
  const decision = principalLaneReadOnlyDecision(source, targetOpenId);
  if (!decision) return marker ? inherited() : {};
  const policy: PrincipalLanePolicy = {};
  freezeBotReadOnlySessionPolicy(policy, decision);
  return policy;
}

function applyPrincipalLaneReadOnlyPolicy(source: Session, target: Session, targetOpenId: string | undefined): void {
  Object.assign(target, principalLanePolicy(source, targetOpenId));
  if (target.substituteReadOnly) {
    target.readOnlyTools ??= effectiveReadOnlyToolOptions(undefined);
    target.readOnlyExtensions ??= [];
  }
}

function principalLaneReadOnlyPolicyMatches(source: Session, child: Session, targetOpenId: string | undefined): boolean {
  const marker = source.substituteReadOnly ?? source.guestGuard;
  const decision = marker?.external ? undefined : principalLaneReadOnlyDecision(source, targetOpenId);
  if (!marker && !decision) {
    return (child.readOnlySessionLane ?? 'unrestricted') === 'unrestricted'
      && !child.substituteReadOnly && !child.guestGuard;
  }
  const expected = principalLanePolicy(source, targetOpenId);
  // A marker copied from the source must still be that marker. One derived from
  // the target's own lane may since have been cropped by the worker's trust check.
  const matches = (key: 'substituteReadOnly' | 'guestGuard'): boolean => decision
    ? !child[key] === !expected[key]
    : child[key]?.external === expected[key]?.external
      && child[key]?.trust === expected[key]?.trust
      && child[key]?.source === expected[key]?.source;
  return child.readOnlySessionLane === expected.readOnlySessionLane
    && matches('substituteReadOnly') && matches('guestGuard');
}

function buildShadowPrincipalSession(args: {
  source: Session;
  sourceState: PrincipalLaneSourceState;
  displayTarget: PrincipalLaneDisplayTarget;
  evidence: ResolvedHumanLaneEvidence;
  lane: PrincipalLaneBinding;
  title: string;
  now: string;
}): Session {
  const session: Session = {
    sessionId: randomUUID(),
    chatId: args.displayTarget.chatId,
    chatType: args.source.chatType,
    rootMessageId: args.displayTarget.scope === 'thread'
      ? args.displayTarget.rootMessageId
      : args.source.rootMessageId,
    scope: args.displayTarget.scope,
    title: args.title,
    nativeSessionTitle: args.title,
    nativeSessionTitleUserDefined: false,
    status: 'active',
    createdAt: args.now,
    creationSource: 'fork',
    larkAppId: args.displayTarget.larkAppId,
    workingDir: args.sourceState.canonicalCwd,
    ownerUnionId: args.evidence.unionId,
    ownerOpenId: args.evidence.openId,
    creatorOpenId: args.evidence.openId,
    lastCallerOpenId: args.evidence.openId,
    principalLane: args.lane,
  };
  copyPrincipalLaneRuntimeConfig(args.source, session);
  applyPrincipalLaneReadOnlyPolicy(args.source, session, args.evidence.openId);
  return session;
}

function buildPrincipalLaneWorktreeProof(args: {
  materialization: PrincipalLaneWorktreeMaterialization;
  lane: PrincipalLaneBinding;
  sessionId: string;
  now: string;
}): PrincipalLaneWorktreeProof {
  return {
    version: 1,
    materializationId: args.materialization.materializationId,
    sourceSessionId: args.lane.sourceSessionId,
    laneId: args.lane.laneId,
    sessionId: args.sessionId,
    principalKey: args.lane.principalKey,
    workspaceEpoch: args.lane.workspaceEpoch,
    sourceCanonicalCwd: args.materialization.sourceCanonicalCwd,
    sourceRepoRoot: args.materialization.sourceRepoRoot,
    sourceGitCommonDir: args.materialization.sourceGitCommonDir,
    sourceRelativeCwd: args.materialization.sourceRelativeCwd,
    worktreeRoot: args.materialization.worktreeRoot,
    worktreeGitCommonDir: args.materialization.worktreeGitCommonDir,
    workingDir: args.materialization.workingDir,
    branch: args.materialization.branch,
    baseRef: args.materialization.baseRef,
    phase: 'ready',
    revision: 1,
    createdAt: args.materialization.createdAt,
    updatedAt: args.now,
  };
}

function materializationMatchesSource(
  materialization: PrincipalLaneWorktreeMaterialization,
  sourceSessionId: string,
  source: PrincipalLaneSourceState,
  principalKey: string,
): boolean {
  return materialization.version === 1
    && materialization.materializationId === principalLaneWorktreeMaterializationId({
      sourceSessionId,
      principalKey,
      workspaceEpoch: source.workspaceEpoch,
      sourceCanonicalCwd: source.canonicalCwd,
    })
    && materialization.sourceSessionId === sourceSessionId
    && materialization.principalKey === principalKey
    && materialization.workspaceEpoch === source.workspaceEpoch
    && materialization.sourceCanonicalCwd === source.canonicalCwd
    && canonicalIso(materialization.createdAt)
    && typeof materialization.branch === 'string'
    && materialization.branch.length > 0
    && typeof materialization.baseRef === 'string'
    && materialization.baseRef.length > 0
    && typeof materialization.sourceRelativeCwd === 'string'
    && !isAbsolute(materialization.sourceRelativeCwd)
    && materialization.sourceRelativeCwd !== '..'
    && !materialization.sourceRelativeCwd.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    && isAbsolute(materialization.sourceRepoRoot)
    && isAbsolute(materialization.sourceGitCommonDir)
    && isAbsolute(materialization.worktreeRoot)
    && isAbsolute(materialization.worktreeGitCommonDir)
    && isAbsolute(materialization.workingDir)
    && materialization.sourceRepoRoot !== materialization.worktreeRoot
    && materialization.sourceGitCommonDir === materialization.worktreeGitCommonDir
    && materialization.sourceCanonicalCwd !== materialization.workingDir
    && resolve(materialization.sourceRepoRoot, materialization.sourceRelativeCwd)
      === materialization.sourceCanonicalCwd
    && resolve(materialization.worktreeRoot, materialization.sourceRelativeCwd)
      === materialization.workingDir;
}

function insertPrincipalLaneWorktreeProof(
  store: OwnSqliteStore,
  proof: PrincipalLaneWorktreeProof,
): void {
  store.db.prepare(
    'INSERT INTO principal_lane_worktrees '
    + '(materialization_id, source_session_id, lane_id, session_id, principal_key, '
    + 'workspace_epoch, source_repo_root, source_git_common_dir, worktree_root, '
    + 'worktree_git_common_dir, working_dir, branch, phase, revision, row) '
    + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    proof.materializationId, proof.sourceSessionId, proof.laneId, proof.sessionId,
    proof.principalKey, proof.workspaceEpoch, proof.sourceRepoRoot, proof.sourceGitCommonDir,
    proof.worktreeRoot, proof.worktreeGitCommonDir, proof.workingDir, proof.branch,
    proof.phase, proof.revision, JSON.stringify(proof),
  );
}

function proofMatchesMaterialization(
  proof: PrincipalLaneWorktreeProof,
  materialization: PrincipalLaneWorktreeMaterialization,
): boolean {
  return proof.materializationId === materialization.materializationId
    && proof.sourceSessionId === materialization.sourceSessionId
    && proof.principalKey === materialization.principalKey
    && proof.workspaceEpoch === materialization.workspaceEpoch
    && proof.sourceCanonicalCwd === materialization.sourceCanonicalCwd
    && proof.sourceRepoRoot === materialization.sourceRepoRoot
    && proof.sourceGitCommonDir === materialization.sourceGitCommonDir
    && proof.sourceRelativeCwd === materialization.sourceRelativeCwd
    && proof.worktreeRoot === materialization.worktreeRoot
    && proof.worktreeGitCommonDir === materialization.worktreeGitCommonDir
    && proof.workingDir === materialization.workingDir
    && proof.branch === materialization.branch;
}

async function recoverPrincipalLaneWorktreePublication(
  materialization: PrincipalLaneWorktreeMaterialization,
): Promise<EnsureShadowPrincipalLaneResult> {
  let db: SqliteDatabaseLike;
  try { db = openDbForRead(getDbPath()); }
  catch { return { status: 'unknown', reason: 'worktree_publication_unknown' }; }
  try {
    db.exec('BEGIN');
    const proofHit = db.prepare(
      'SELECT materialization_id, source_session_id, lane_id, session_id, principal_key, '
      + 'workspace_epoch, source_repo_root, source_git_common_dir, worktree_root, '
      + 'worktree_git_common_dir, working_dir, branch, phase, revision, row '
      + 'FROM principal_lane_worktrees WHERE materialization_id = ?',
    ).get(materialization.materializationId) as PrincipalLaneWorktreeSidecarRow | undefined;
    if (!proofHit) {
      const laneHit = db.prepare(
        'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, phase, revision, row '
        + 'FROM principal_lanes WHERE source_session_id = ? AND principal_key = ?',
      ).get(
        materialization.sourceSessionId, materialization.principalKey,
      ) as PrincipalLaneSidecarRow | undefined;
      if (!laneHit) {
        const identityTrace = db.prepare(
          'SELECT 1 AS hit FROM principal_lane_aliases '
          + 'WHERE source_session_id = ? AND (alias_key = ? OR canonical_principal_key = ?) LIMIT 1',
        ).get(
          materialization.sourceSessionId, materialization.principalKey,
          materialization.principalKey,
        ) as { hit: number } | undefined;
        db.exec('COMMIT');
        return identityTrace
          ? { status: 'unknown', reason: 'worktree_publication_unknown' }
          : { status: 'retry', reason: 'worktree_not_committed' };
      }
      const legacy = currentAppId
        ? readPrincipalLaneHydrationSnapshot(
          { db }, currentAppId, materialization.sourceSessionId, laneHit.lane_id,
        )
        : { status: 'quarantined' as const, reason: 'missing_app_identity' };
      db.exec('COMMIT');
      return legacy.status === 'retry' && legacy.reason === 'worktree_not_materialized'
        ? { status: 'retry', reason: 'worktree_not_committed' }
        : { status: 'unknown', reason: 'worktree_publication_unknown' };
    }
    const parsedProof = parseWorktreeSidecar(proofHit, {
      sourceSessionId: proofHit.source_session_id,
      laneId: proofHit.lane_id,
      sessionId: proofHit.session_id,
      principalKey: proofHit.principal_key,
      workspaceEpoch: Number(proofHit.workspace_epoch),
    });
    if (!parsedProof.ok || !proofMatchesMaterialization(parsedProof.value, materialization)) {
      db.exec('COMMIT');
      return { status: 'unknown', reason: 'worktree_publication_unknown' };
    }
    db.exec('COMMIT');
    const hydrated = currentAppId
      ? await readPrincipalLaneHydrationWithGitFence(
        { db }, currentAppId, materialization.sourceSessionId, parsedProof.value.laneId,
      )
      : { status: 'quarantined' as const, reason: 'missing_app_identity' };
    if (hydrated.status !== 'ready' || !hydrated.worktree
        || !proofMatchesMaterialization(hydrated.worktree, materialization)
        || hydrated.lane.laneId !== parsedProof.value.laneId
        || hydrated.lane.principalKey !== parsedProof.value.principalKey
        || hydrated.lane.workspaceEpoch !== parsedProof.value.workspaceEpoch
        || hydrated.session.sessionId !== parsedProof.value.sessionId
        || JSON.stringify(hydrated.worktree) !== JSON.stringify(parsedProof.value)) {
      return { status: 'unknown', reason: 'worktree_publication_unknown' };
    }
    return {
      status: 'ready',
      created: false,
      lane: hydrated.lane,
      session: hydrated.session,
      worktree: hydrated.worktree,
    };
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* read transaction already gone */ }
    return { status: 'unknown', reason: 'worktree_publication_unknown' };
  } finally {
    db.close();
  }
}

function runPrincipalLaneWorktreePublicationTransaction(
  store: OwnSqliteStore,
  materialization: PrincipalLaneWorktreeMaterialization,
  operation: () => EnsureShadowPrincipalLaneResult,
): EnsureShadowPrincipalLaneResult {
  let began = false;
  let commitAttempted = false;
  try {
    store.db.exec('BEGIN IMMEDIATE');
    began = true;
    const result = operation();
    testOnlyBeforePrincipalLaneWorktreeCommit?.();
    commitAttempted = true;
    store.db.exec('COMMIT');
    began = false;
    testOnlyAfterPrincipalLaneWorktreeCommit?.();
    return result;
  } catch (error) {
    if (!commitAttempted) {
      if (!began) {
        return isTransientStoreContentionError(error)
          ? { status: 'retry', reason: 'store_busy' }
          : { status: 'retry', reason: 'worktree_not_committed' };
      }
      try {
        store.db.exec('ROLLBACK');
        began = false;
        return { status: 'retry', reason: 'worktree_not_committed' };
      } catch {
        return { status: 'unknown', reason: 'worktree_publication_unknown' };
      }
    }
    return { status: 'unknown', reason: 'worktree_publication_unknown' };
  }
}

function principalLaneBindingsEqual(left: PrincipalLaneBinding, right: PrincipalLaneBinding): boolean {
  return left.laneId === right.laneId
    && left.sourceSessionId === right.sourceSessionId
    && left.principalKey === right.principalKey
    && left.routingAnchor === right.routingAnchor
    && left.workspaceEpoch === right.workspaceEpoch
    && left.phase === right.phase
    && left.revision === right.revision
    && left.createdAt === right.createdAt
    && left.updatedAt === right.updatedAt
    && left.quarantineReason === right.quarantineReason
    && samePrincipalDisplayTarget(left.displayTarget, right.displayTarget);
}

function principalLaneSourcesEqual(
  left: PrincipalLaneSourceState,
  right: PrincipalLaneSourceState,
): boolean {
  return left.version === right.version
    && left.sourcePrincipalKey === right.sourcePrincipalKey
    && samePrincipalDisplayTarget(left.displayTarget, right.displayTarget)
    && left.canonicalCwd === right.canonicalCwd
    && left.workspaceEpoch === right.workspaceEpoch
    && left.workspaceGroupId === right.workspaceGroupId
    && left.workspaceGroupKeyVersion === right.workspaceGroupKeyVersion
    && left.phase === right.phase
    && left.revision === right.revision
    && left.updatedAt === right.updatedAt
    && left.leaseOwner === right.leaseOwner
    && left.leaseGeneration === right.leaseGeneration
    && left.principalLaneDisabledReason === right.principalLaneDisabledReason
    && JSON.stringify(left.migrationAudit) === JSON.stringify(right.migrationAudit);
}

function upsertPrincipalLaneAlias(
  store: OwnSqliteStore,
  sourceSessionId: string,
  aliasKey: string,
  laneId: string,
  canonicalPrincipalKey: string,
  now: string,
): void {
  store.db.prepare(
    'INSERT INTO principal_lane_aliases '
    + '(source_session_id, alias_key, lane_id, canonical_principal_key, created_at, updated_at) '
    + 'VALUES (?, ?, ?, ?, ?, ?) '
    + 'ON CONFLICT(source_session_id, alias_key) DO UPDATE SET '
    + 'lane_id = excluded.lane_id, canonical_principal_key = excluded.canonical_principal_key, '
    + 'updated_at = excluded.updated_at',
  ).run(sourceSessionId, aliasKey, laneId, canonicalPrincipalKey, now, now);
}

function upsertPrincipalLaneSourceOpenAlias(
  store: OwnSqliteStore,
  sourceSession: Session,
  canonicalPrincipalKey: string,
  now: string,
): void {
  if (!sourceSession.ownerOpenId) return;
  const aliasKey = lanePrincipalKey({
    senderType: 'user', kind: 'app_open', larkAppId: sourceSession.larkAppId ?? currentAppId!, openId: sourceSession.ownerOpenId,
  });
  if (aliasKey === canonicalPrincipalKey) return;
  upsertPrincipalLaneAlias(store, sourceSession.sessionId, aliasKey, 'source', canonicalPrincipalKey, now);
}

function persistPrincipalLaneIdentityConflict(
  store: OwnSqliteStore,
  args: {
    sourceSessionId: string;
    leftAliasKey: string;
    rightAliasKey: string;
    leftLaneId: string;
    rightLaneId: string;
    now: string;
  },
): void {
  const ordered = [
    { aliasKey: args.leftAliasKey, laneId: args.leftLaneId },
    { aliasKey: args.rightAliasKey, laneId: args.rightLaneId },
  ].sort((left, right) => left.aliasKey.localeCompare(right.aliasKey)
    || left.laneId.localeCompare(right.laneId));
  const inserted = store.db.prepare(
    'INSERT OR IGNORE INTO principal_lane_identity_conflicts '
    + '(conflict_id, source_session_id, left_alias_key, right_alias_key, '
    + 'left_lane_id, right_lane_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    randomUUID(), args.sourceSessionId, ordered[0]!.aliasKey, ordered[1]!.aliasKey,
    ordered[0]!.laneId, ordered[1]!.laneId, args.now,
  );
  if (Number(inserted.changes) === 0) return;
  store.db.prepare(
    'INSERT INTO principal_lane_identity_audit '
    + '(audit_id, source_session_id, event, detail, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(randomUUID(), args.sourceSessionId, 'conflict', JSON.stringify({
    leftAlias: ordered[0]!.aliasKey,
    rightAlias: ordered[1]!.aliasKey,
    leftLaneId: ordered[0]!.laneId,
    rightLaneId: ordered[1]!.laneId,
  }), args.now);
}

/** Atomically reuses, upgrades, or creates one human principal lane. It does
 * not publish a runtime DaemonSession and never feeds routingAnchor to Lark. */
export function ensureShadowPrincipalLane(args: {
  sourceSessionId: string;
  identity: HumanLaneIdentityEvidence;
  title?: string;
  now?: string;
  expectedSource?: ExpectedPrincipalLaneSourceAuthority;
  /** D-live publication path. When present, lane/session/proof commit atomically;
   * callers must not register the returned session unless status is ready. */
  worktree?: PrincipalLaneWorktreeMaterialization;
}): EnsureShadowPrincipalLaneResult {
  loadForWrite();
  const store = ownStore;
  if (!store || !currentAppId) {
    throw new SessionStoreUnavailableError(new Error('owned app-scoped session store is not attached'));
  }
  const evidence = resolveHumanLaneEvidence(args.identity, currentAppId);
  if (!evidence) throw new Error('invalid human lane identity evidence');
  const now = args.now ?? new Date().toISOString();
  if (!canonicalIso(now)) throw new Error('invalid principal-lane creation timestamp');

  const snapshot = readPrincipalLaneSource(args.sourceSessionId);
  if (!snapshot || snapshot.status === 'disabled') {
    return { status: 'retry', reason: 'source_not_active' };
  }
  if (snapshot.status === 'retry') return { status: 'retry', reason: 'source_authority_changed' };
  if (snapshot.status === 'quarantined') return snapshot;
  if (snapshot.source.phase !== 'active') return { status: 'retry', reason: 'source_not_active' };

  testOnlyBeforePrincipalLaneCreateTransaction?.();

  let result: EnsureShadowPrincipalLaneResult;
  try {
    const operation = (): EnsureShadowPrincipalLaneResult => {
    const sourceSessionHit = store.selectRow.get(args.sourceSessionId) as { row: string } | undefined;
    if (!sourceSessionHit) return { status: 'retry', reason: 'source_authority_changed' };
    let sourceSession: Session;
    try { sourceSession = parseSessionRow(sourceSessionHit.row); }
    catch {
      quarantinePrincipalLaneSource(store, args.sourceSessionId);
      return { status: 'quarantined', reason: 'invalid_source_session_json' };
    }
    if (sourceSession.status !== 'active') return { status: 'retry', reason: 'source_not_active' };
    const displayTarget = sourceSessionDisplayTarget(sourceSession, currentAppId!);
    if (!displayTarget) {
      quarantinePrincipalLaneSource(store, args.sourceSessionId);
      return { status: 'quarantined', reason: 'invalid_source_display_target' };
    }

    const sourceHit = store.db.prepare(
      'SELECT source_principal_key, canonical_cwd, workspace_epoch, workspace_group_id, '
      + 'phase, revision, row FROM principal_lane_sources WHERE source_session_id = ?',
    ).get(args.sourceSessionId) as PrincipalLaneSourceSidecarRow | undefined;
    const sourceLaneHit = store.db.prepare(
      'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, '
      + "phase, revision, row FROM principal_lanes WHERE source_session_id = ? AND lane_id = 'source'",
    ).get(args.sourceSessionId) as PrincipalLaneSidecarRow | undefined;
    const sourceState = parseSourceSidecar(sourceHit, displayTarget, args.sourceSessionId);
    const sourceLane = parseLaneSidecar(sourceLaneHit, {
      displayTarget, sourceSessionId: args.sourceSessionId,
    });
    if (!sourceState.ok) {
      quarantinePrincipalLaneSource(store, args.sourceSessionId);
      return { status: 'quarantined', reason: `source:${sourceState.error}` };
    }
    if (!sourceLane.ok || sourceLane.value.binding.laneId !== 'source'
        || sourceLane.value.sessionId !== args.sourceSessionId
        || sourceLane.value.binding.principalKey !== sourceState.value.sourcePrincipalKey
        || sourceLane.value.binding.workspaceEpoch !== sourceState.value.workspaceEpoch) {
      quarantinePrincipalLane(store, args.sourceSessionId);
      return { status: 'quarantined', reason: !sourceLane.ok
        ? `lane:${sourceLane.error}` : 'source_lane_mismatch' };
    }
    const embeddedSourceState = sourceSession.principalLaneSource
      ? parsePrincipalLaneSourceState(
        sourceSession.principalLaneSource, displayTarget, args.sourceSessionId,
      )
      : { ok: false as const, error: 'not_object' as const };
    const embeddedSourceLane = sourceSession.principalLane
      ? parsePrincipalLaneBinding(sourceSession.principalLane, {
        displayTarget,
        sourceSessionId: args.sourceSessionId,
      })
      : { ok: false as const, error: 'not_object' as const };
    if (!embeddedSourceState.ok || !embeddedSourceLane.ok
        || !principalLaneSourcesEqual(embeddedSourceState.value, sourceState.value)
        || !principalLaneBindingsEqual(embeddedSourceLane.value, sourceLane.value.binding)) {
      quarantinePrincipalLaneSource(store, args.sourceSessionId);
      quarantinePrincipalLane(store, args.sourceSessionId);
      return { status: 'quarantined', reason: 'source_session_mismatch' };
    }
    if (sourceState.value.phase !== 'active' || sourceLane.value.binding.phase !== 'active') {
      return { status: 'retry', reason: 'source_not_active' };
    }
    if (args.worktree && !materializationMatchesSource(
      args.worktree,
      args.sourceSessionId,
      sourceState.value,
      evidence.canonicalKey,
    )) {
      return { status: 'quarantined', reason: 'worktree_materialization_mismatch' };
    }
    if (!principalLaneSourcesEqual(sourceState.value, snapshot.source)
        || !principalLaneBindingsEqual(sourceLane.value.binding, snapshot.lane)
        || canonicalSessionCwd(sourceSession) !== sourceState.value.canonicalCwd) {
      return { status: 'retry', reason: 'source_authority_changed' };
    }
    const expectedSource = args.expectedSource;
    if (expectedSource
        && (sourceState.value.sourcePrincipalKey !== expectedSource.sourcePrincipalKey
          || sourceState.value.revision !== expectedSource.sourceRevision
          || sourceLane.value.binding.revision !== expectedSource.sourceLaneRevision
          || sourceState.value.workspaceEpoch !== expectedSource.workspaceEpoch
          || sourceState.value.canonicalCwd !== expectedSource.canonicalCwd
          || sourceState.value.workspaceGroupId !== expectedSource.workspaceGroupId
          || sourceState.value.workspaceGroupKeyVersion
            !== expectedSource.workspaceGroupKeyVersion
          || !samePrincipalDisplayTarget(
            sourceState.value.displayTarget,
            expectedSource.displayTarget,
          ))) {
      return { status: 'retry', reason: 'source_authority_changed' };
    }
    if (sourceState.value.workspaceGroupKeyVersion
        !== PRINCIPAL_WORKSPACE_GROUP_KEY_VERSION) {
      return { status: 'retry', reason: 'workspace_migration_required' };
    }
    const groupHit = readWorkspaceGroupRow(store, sourceState.value.workspaceGroupId);
    const parsedGroup = parseWorkspaceGroupSidecar(groupHit);
    if (!parsedGroup.ok) {
      if (groupHit) quarantinePrincipalWorkspaceGroup(store, sourceState.value.workspaceGroupId);
      return { status: 'quarantined', reason: `group:${parsedGroup.error}` };
    }
    if (parsedGroup.value.larkAppId !== currentAppId
        || parsedGroup.value.canonicalCwd !== sourceState.value.canonicalCwd
        || parsedGroup.value.groupId !== sourceState.value.workspaceGroupId) {
      return { status: 'retry', reason: 'source_authority_changed' };
    }
    if (parsedGroup.value.phase !== 'active') {
      return { status: 'retry', reason: 'workspace_migration_busy' };
    }
    const sourceMemberHit = readWorkspaceMemberRow(store, args.sourceSessionId, 'source');
    const sourceMember = parseWorkspaceMemberSidecar(sourceMemberHit);
    if (!sourceMember.ok) {
      if (sourceMemberHit) quarantinePrincipalWorkspaceMember(store, args.sourceSessionId, 'source');
      return { status: 'quarantined', reason: `member:${sourceMember.error}` };
    }
    if (!principalWorkspaceMemberIdentityMatchesLane(
      sourceMember.value, sourceLane.value, sourceState.value,
    )) {
      quarantinePrincipalWorkspaceMember(store, args.sourceSessionId, 'source');
      return { status: 'quarantined', reason: 'member:source_membership_mismatch' };
    }
    if (sourceMember.value.membershipPhase !== 'active') {
      return { status: 'retry', reason: 'lane_not_active' };
    }

    for (const aliasKey of evidence.aliasKeys) {
      const conflict = store.db.prepare(
        'SELECT 1 AS hit FROM principal_lane_identity_conflicts '
        + 'WHERE source_session_id = ? AND (left_alias_key = ? OR right_alias_key = ?) LIMIT 1',
      ).get(args.sourceSessionId, aliasKey, aliasKey) as { hit: number } | undefined;
      if (conflict) return { status: 'identity_conflict', reason: 'identity_evidence_conflict' };
    }

    const identityMatches: Array<{
      aliasKey: string;
      laneId: string;
      via: 'alias' | 'direct';
      canonicalPrincipalKey?: string;
    }> = [];
    for (const aliasKey of evidence.aliasKeys) {
      const alias = store.db.prepare(
        'SELECT lane_id, canonical_principal_key FROM principal_lane_aliases '
        + 'WHERE source_session_id = ? AND alias_key = ?',
      ).get(args.sourceSessionId, aliasKey) as {
        lane_id: string;
        canonical_principal_key: string;
      } | undefined;
      const direct = store.db.prepare(
        'SELECT lane_id FROM principal_lanes WHERE source_session_id = ? AND principal_key = ?',
      ).get(args.sourceSessionId, aliasKey) as { lane_id: string } | undefined;
      if (alias) identityMatches.push({
        aliasKey,
        laneId: alias.lane_id,
        via: 'alias',
        canonicalPrincipalKey: alias.canonical_principal_key,
      });
      if (direct) identityMatches.push({ aliasKey, laneId: direct.lane_id, via: 'direct' });
    }
    const candidateLaneIds = [...new Set(identityMatches.map(match => match.laneId))];
    if (candidateLaneIds.length > 1) {
      const left = identityMatches.find(match => match.laneId === candidateLaneIds[0])!;
      const right = identityMatches.find(match => match.laneId !== left.laneId)!;
      persistPrincipalLaneIdentityConflict(store, {
        sourceSessionId: args.sourceSessionId,
        leftAliasKey: left.aliasKey,
        rightAliasKey: right.aliasKey,
        leftLaneId: left.laneId,
        rightLaneId: right.laneId,
        now,
      });
      return { status: 'identity_conflict', reason: 'identity_evidence_conflict' };
    }

    if (candidateLaneIds.length === 1) {
      const laneId = candidateLaneIds[0]!;
      const hit = store.db.prepare(
        'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, '
        + 'phase, revision, row FROM principal_lanes WHERE source_session_id = ? AND lane_id = ?',
      ).get(args.sourceSessionId, laneId) as PrincipalLaneSidecarRow | undefined;
      const parsed = parseLaneSidecar(hit, { displayTarget, sourceSessionId: args.sourceSessionId });
      if (!parsed.ok) {
        quarantinePrincipalLane(store, args.sourceSessionId, laneId);
        return { status: 'quarantined', reason: `lane:${parsed.error}` };
      }
      let binding = parsed.value.binding;
      const memberHit = readWorkspaceMemberRow(store, args.sourceSessionId, laneId);
      const member = parseWorkspaceMemberSidecar(memberHit);
      if (!member.ok) {
        if (memberHit) quarantinePrincipalWorkspaceMember(store, args.sourceSessionId, laneId);
        return { status: 'quarantined', reason: `member:${member.error}` };
      }
      if (!principalWorkspaceMemberIdentityMatchesLane(member.value, parsed.value, sourceState.value)) {
        quarantinePrincipalWorkspaceMember(store, args.sourceSessionId, laneId);
        return { status: 'quarantined', reason: 'member:lane_membership_mismatch' };
      }
      if (member.value.membershipPhase !== 'active') {
        return { status: 'retry', reason: 'lane_not_active' };
      }
      const mismatchedAlias = identityMatches.find(match => match.via === 'alias'
        && match.laneId === laneId
        && match.canonicalPrincipalKey !== binding.principalKey);
      if (mismatchedAlias) {
        persistPrincipalLaneIdentityConflict(store, {
          sourceSessionId: args.sourceSessionId,
          leftAliasKey: mismatchedAlias.aliasKey,
          rightAliasKey: mismatchedAlias.canonicalPrincipalKey!,
          leftLaneId: laneId,
          rightLaneId: laneId,
          now,
        });
        return { status: 'identity_conflict', reason: 'identity_evidence_conflict' };
      }
      if (binding.workspaceEpoch !== sourceState.value.workspaceEpoch) {
        return { status: 'retry', reason: 'source_authority_changed' };
      }
      if (binding.phase !== 'active' && binding.phase !== 'dormant') {
        return { status: 'retry', reason: 'lane_not_active' };
      }
      const childHit = store.selectRow.get(parsed.value.sessionId) as { row: string } | undefined;
      let child: Session | undefined;
      try { child = childHit ? parseSessionRow(childHit.row) : undefined; } catch { child = undefined; }
      const embedded = child?.principalLane
        ? parsePrincipalLaneBinding(child.principalLane, { displayTarget, sourceSessionId: args.sourceSessionId })
        : { ok: false as const, error: 'not_object' as const };
      const childDisplayTarget = child
        ? sourceSessionDisplayTarget(child, currentAppId!)
        : undefined;
      if (!child || child.status !== 'active' || !embedded.ok
          || !principalLaneBindingsEqual(embedded.value, binding)
          || child.larkAppId !== currentAppId
          || !childDisplayTarget
          || !samePrincipalDisplayTarget(childDisplayTarget, displayTarget)) {
        quarantinePrincipalLane(store, args.sourceSessionId, laneId);
        return { status: 'quarantined', reason: 'lane_session_mismatch' };
      }
      if (!principalLaneReadOnlyPolicyMatches(sourceSession, child, evidence.openId)) {
        quarantinePrincipalLane(store, args.sourceSessionId, laneId);
        return { status: 'quarantined', reason: 'lane_readonly_policy_mismatch' };
      }
      const workspace = validatePrincipalLaneWorkspace(
        store, sourceState.value, parsed.value, child,
      );
      if (!workspace.ok) {
        quarantinePrincipalLane(store, args.sourceSessionId, laneId);
        if (readPrincipalLaneWorktreeRow(store, args.sourceSessionId, laneId)) {
          quarantinePrincipalLaneWorktree(store, args.sourceSessionId, laneId);
        }
        return { status: 'quarantined', reason: workspace.reason };
      }
      if (args.worktree && workspace.worktree
          && !proofMatchesMaterialization(workspace.worktree, args.worktree)) {
        return { status: 'quarantined', reason: 'worktree_materialization_conflict' };
      }
      if (workspace.worktree && binding.principalKey !== evidence.canonicalKey) {
        return { status: 'quarantined', reason: 'worktree_identity_upgrade_requires_migration' };
      }

      if (binding.principalKey !== evidence.canonicalKey) {
        const openKey = evidence.openId ? lanePrincipalKey({
          senderType: 'user', kind: 'app_open', larkAppId: currentAppId!, openId: evidence.openId,
        }) : undefined;
        if (!evidence.unionId || !openKey || binding.principalKey !== openKey
            || binding.principal.kind !== 'app_open') {
          persistPrincipalLaneIdentityConflict(store, {
            sourceSessionId: args.sourceSessionId,
            leftAliasKey: binding.principalKey,
            rightAliasKey: evidence.canonicalKey,
            leftLaneId: laneId,
            rightLaneId: laneId,
            now,
          });
          return { status: 'identity_conflict', reason: 'identity_evidence_conflict' };
        }
        const previousKey = binding.principalKey;
        binding = {
          ...binding,
          principal: evidence.canonicalPrincipal,
          principalKey: evidence.canonicalKey,
          revision: binding.revision + 1,
          updatedAt: now,
        };
        child.principalLane = binding;
        child.ownerUnionId = evidence.unionId;
        child.ownerOpenId = evidence.openId;
        child.creatorOpenId = evidence.openId;
        child.lastCallerOpenId = evidence.openId;
        if (laneId === 'source') {
          const nextSource = {
            ...sourceState.value,
            sourcePrincipalKey: evidence.canonicalKey,
            revision: sourceState.value.revision + 1,
            updatedAt: now,
          };
          child.principalLaneSource = nextSource;
          const sourceUpdated = store.db.prepare(
            'UPDATE principal_lane_sources SET source_principal_key = ?, revision = ?, row = ? '
            + 'WHERE source_session_id = ? AND revision = ?',
          ).run(
            nextSource.sourcePrincipalKey, nextSource.revision, JSON.stringify(nextSource),
            args.sourceSessionId, sourceState.value.revision,
          );
          if (Number(sourceUpdated.changes) !== 1) throw new PrincipalLaneAuthorityChangedError();
        }
        const updated = store.db.prepare(
          'UPDATE principal_lanes SET principal_key = ?, revision = ?, row = ? '
          + 'WHERE source_session_id = ? AND lane_id = ? AND revision = ?',
        ).run(
          binding.principalKey, binding.revision, JSON.stringify(binding),
          args.sourceSessionId, laneId, parsed.value.binding.revision,
        );
        if (Number(updated.changes) !== 1) throw new PrincipalLaneAuthorityChangedError();
        persistRow(child);
        store.db.prepare(
          'INSERT INTO principal_lane_identity_audit '
          + '(audit_id, source_session_id, lane_id, event, from_principal_key, '
          + 'to_principal_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(
          randomUUID(), args.sourceSessionId, laneId, 'upgraded',
          previousKey, evidence.canonicalKey, now,
        );
      }
      let worktree = workspace.worktree;
      if (args.worktree && !worktree) {
        worktree = buildPrincipalLaneWorktreeProof({
          materialization: args.worktree,
          lane: binding,
          sessionId: child.sessionId,
          now,
        });
        child.workingDir = worktree.workingDir;
        child.principalLaneWorktree = worktree;
        persistRow(child);
        insertPrincipalLaneWorktreeProof(store, worktree);
      }
      for (const aliasKey of evidence.aliasKeys) {
        upsertPrincipalLaneAlias(store, args.sourceSessionId, aliasKey, laneId, binding.principalKey, now);
      }
      store.db.prepare(
        'UPDATE principal_lane_aliases SET canonical_principal_key = ?, updated_at = ? '
        + 'WHERE source_session_id = ? AND lane_id = ?',
      ).run(binding.principalKey, now, args.sourceSessionId, laneId);
      // Re-entering an unchanged lane also replaces its cached session.
      if (reapplySilentNextStepRevocation(child, sessions.get(child.sessionId)?.nextStepRevocations)) persistRow(child);
      return { status: 'ready', created: false, lane: binding, session: child, worktree };
    }

    const laneId = `lane_${randomUUID()}`;
    const binding: PrincipalLaneBinding = {
      version: 1,
      laneId,
      sourceSessionId: args.sourceSessionId,
      principalKey: evidence.canonicalKey,
      principal: evidence.canonicalPrincipal,
      routingAnchor: shadowRoutingAnchor(args.sourceSessionId, laneId),
      displayTarget,
      workspaceEpoch: sourceState.value.workspaceEpoch,
      phase: 'active',
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    const title = args.title?.trim().slice(0, 100) || '独立任务';
    const child = buildShadowPrincipalSession({
      source: sourceSession,
      sourceState: sourceState.value,
      displayTarget,
      evidence,
      lane: binding,
      title,
      now,
    });
    let worktree: PrincipalLaneWorktreeProof | undefined;
    if (args.worktree) {
      worktree = buildPrincipalLaneWorktreeProof({
        materialization: args.worktree,
        lane: binding,
        sessionId: child.sessionId,
        now,
      });
      child.workingDir = worktree.workingDir;
      child.principalLaneWorktree = worktree;
    }
    persistRow(child);
    store.db.prepare(
      'INSERT INTO principal_lanes '
      + '(lane_id, source_session_id, session_id, principal_key, routing_anchor, '
      + 'workspace_epoch, phase, revision, row) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      binding.laneId, binding.sourceSessionId, child.sessionId, binding.principalKey,
      binding.routingAnchor, binding.workspaceEpoch, binding.phase, binding.revision,
      JSON.stringify(binding),
    );
    if (worktree) insertPrincipalLaneWorktreeProof(store, worktree);
    insertPrincipalWorkspaceMember(store, initialPrincipalWorkspaceMember({
      sourceSessionId: args.sourceSessionId,
      laneId,
      sessionId: child.sessionId,
      groupId: sourceState.value.workspaceGroupId,
      workspaceEpoch: sourceState.value.workspaceEpoch,
      now,
    }));
    for (const aliasKey of evidence.aliasKeys) {
      upsertPrincipalLaneAlias(
        store, args.sourceSessionId, aliasKey, laneId, binding.principalKey, now,
      );
    }
    store.db.prepare(
      'INSERT INTO principal_lane_identity_audit '
      + '(audit_id, source_session_id, lane_id, event, to_principal_key, created_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?)',
    ).run(randomUUID(), args.sourceSessionId, laneId, 'created', binding.principalKey, now);
      return { status: 'ready', created: true, lane: binding, session: child, worktree };
    };
    result = args.worktree
      ? withChatSessionCreationTransactionSync(() =>
        runPrincipalLaneWorktreePublicationTransaction(store, args.worktree!, operation))
      : runOwnedWriteTransaction(store, false, operation);
  } catch (error) {
    if (error instanceof PrincipalLaneAuthorityChangedError) {
      return { status: 'retry', reason: 'source_authority_changed' };
    }
    throw error;
  }

  if (result.status === 'ready') {
    const cached = sessions.get(result.session.sessionId);
    if (cached) {
      for (const key of Object.keys(cached)) delete (cached as unknown as Record<string, unknown>)[key];
      Object.assign(cached, structuredClone(result.session));
      result.session = cached;
    } else {
      sessions.set(result.session.sessionId, result.session);
    }
  }
  return result;
}

export type HydratePrincipalLaneForIngressResult =
  | {
      status: 'ready';
      source: PrincipalLaneSourceState;
      lane: PrincipalLaneBinding;
      session: Session;
      runtimeRoutingAnchor: string;
      worktree?: PrincipalLaneWorktreeProof;
    }
  | {
      status: 'retry';
      reason: 'source_not_active' | 'lane_not_active' | 'worktree_not_materialized'
        | 'store_busy' | 'authority_changed';
    }
  | { status: 'missing'; reason: 'source_missing' | 'lane_missing' | 'session_missing' }
  | { status: 'quarantined'; reason: string };

export type PrepareShadowPrincipalLaneForIngressResult =
  | Extract<EnsureShadowPrincipalLaneResult, { status: 'ready' }>
  | {
      status: 'retry';
      reason: string;
      detail?: string;
      orphan?: PrincipalLaneWorktreeOrphan;
    }
  | {
      status: 'unknown';
      reason: 'worktree_materialization_unknown' | 'worktree_publication_unknown';
      detail?: string;
      orphan: PrincipalLaneWorktreeOrphan;
    }
  | {
      status: 'identity_conflict';
      reason: string;
      orphan: PrincipalLaneWorktreeOrphan;
    }
  | {
      status: 'quarantined';
      reason: string;
      orphan?: PrincipalLaneWorktreeOrphan;
    };

export interface PrincipalLaneWorktreeOrphan {
  worktreePath: string;
  branch: string;
  materializationId: string;
}

/** Full fail-closed D-live admission preparation, still deliberately detached
 * from event-dispatch and activeSessions. Any directory that exists without a
 * proven ready publication is reported as an orphan and never deleted or
 * reused as a capability by this API. */
export async function prepareShadowPrincipalLaneForIngress(args: {
  sourceSessionId: string;
  identity: HumanLaneIdentityEvidence;
  title?: string;
  now?: string;
}): Promise<PrepareShadowPrincipalLaneForIngressResult> {
  const source = readPrincipalLaneSource(args.sourceSessionId);
  if (!source || source.status !== 'ready') {
    return source?.status === 'quarantined'
      ? { status: 'quarantined', reason: `source:${source.reason}` }
      : { status: 'retry', reason: source?.status === 'retry'
        ? source.reason : 'source_not_active' };
  }
  const expectedSource: ExpectedPrincipalLaneSourceAuthority = {
    sourcePrincipalKey: source.source.sourcePrincipalKey,
    sourceRevision: source.source.revision,
    sourceLaneRevision: source.lane.revision,
    workspaceEpoch: source.source.workspaceEpoch,
    canonicalCwd: source.source.canonicalCwd,
    workspaceGroupId: source.source.workspaceGroupId,
    workspaceGroupKeyVersion: source.source.workspaceGroupKeyVersion,
    displayTarget: source.source.displayTarget,
  };
  const materialized = await materializePrincipalLaneWorktree({
    sourceSessionId: args.sourceSessionId,
    source: source.source,
    identity: args.identity,
    now: args.now,
    commit: worktree => ensureShadowPrincipalLane({
      sourceSessionId: args.sourceSessionId,
      identity: args.identity,
      title: args.title,
      now: args.now,
      expectedSource,
      worktree,
    }),
  });
  if (materialized.status === 'retry') {
    return { status: 'retry', reason: materialized.reason, detail: materialized.detail };
  }
  if (materialized.status === 'unknown') {
    return {
      status: 'unknown', reason: 'worktree_materialization_unknown',
      detail: materialized.detail, orphan: materialized.orphan,
    };
  }
  const orphan: PrincipalLaneWorktreeOrphan = {
    worktreePath: materialized.materialization.worktreeRoot,
    branch: materialized.materialization.branch,
    materializationId: materialized.materialization.materializationId,
  };
  if (materialized.value.status === 'unknown') {
    const recovered = await recoverPrincipalLaneWorktreePublication(materialized.materialization);
    return recovered.status === 'ready' ? recovered : { ...recovered, orphan };
  }
  if (materialized.value.status === 'ready') {
    const hydrated = await hydratePrincipalLaneForIngress(
      args.sourceSessionId, materialized.value.lane.laneId,
    );
    if (hydrated.status === 'ready' && hydrated.worktree
        && hydrated.session.sessionId === materialized.value.session.sessionId
        && JSON.stringify(hydrated.lane) === JSON.stringify(materialized.value.lane)
        && proofMatchesMaterialization(hydrated.worktree, materialized.materialization)) {
      return materialized.value;
    }
    return { status: 'unknown', reason: 'worktree_publication_unknown', orphan };
  }
  return { ...materialized.value, orphan };
}

/** Read exactly one lane from one SQLite snapshot for on-demand ingress
 * activation. This does not scan at startup, mutate rows, publish an
 * activeSessions entry, or fork a worker. Shadow lanes without durable
 * worktree proof are intentionally non-hydratable. */
function readPrincipalLaneHydrationSnapshot(
  store: SqliteReadStore,
  appId: string,
  sourceSessionId: string,
  laneId: string,
): HydratePrincipalLaneForIngressResult {
  const readSession = (sessionId: string) => store.db.prepare(
    'SELECT row FROM sessions WHERE session_id = ?',
  ).get(sessionId) as { row: string } | undefined;
  const sourceSessionHit = readSession(sourceSessionId);
  if (!sourceSessionHit) return { status: 'missing', reason: 'source_missing' };
  let sourceSession: Session;
  try { sourceSession = parseSessionRow(sourceSessionHit.row); }
  catch { return { status: 'quarantined', reason: 'invalid_source_session_json' }; }
  if (sourceSession.status !== 'active') return { status: 'retry', reason: 'source_not_active' };
  const displayTarget = sourceSessionDisplayTarget(sourceSession, appId);
  if (!displayTarget) return { status: 'quarantined', reason: 'invalid_source_display_target' };
  const sourceHit = store.db.prepare(
    'SELECT source_principal_key, canonical_cwd, workspace_epoch, workspace_group_id, '
    + 'phase, revision, row FROM principal_lane_sources WHERE source_session_id = ?',
  ).get(sourceSessionId) as PrincipalLaneSourceSidecarRow | undefined;
  const parsedSource = parseSourceSidecar(sourceHit, displayTarget, sourceSessionId);
  if (!parsedSource.ok) return { status: 'quarantined', reason: `source:${parsedSource.error}` };
  if (parsedSource.value.phase !== 'active') return { status: 'retry', reason: 'source_not_active' };
  const sourceLaneHit = store.db.prepare(
    'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, '
    + "phase, revision, row FROM principal_lanes WHERE source_session_id = ? AND lane_id = 'source'",
  ).get(sourceSessionId) as PrincipalLaneSidecarRow | undefined;
  const parsedSourceLane = parseLaneSidecar(sourceLaneHit, { displayTarget, sourceSessionId });
  const embeddedSource = sourceSession.principalLaneSource
    ? parsePrincipalLaneSourceState(sourceSession.principalLaneSource, displayTarget, sourceSessionId)
    : { ok: false as const, error: 'missing_embedded_source' };
  const embeddedSourceLane = sourceSession.principalLane
    ? parsePrincipalLaneBinding(sourceSession.principalLane, { displayTarget, sourceSessionId })
    : { ok: false as const, error: 'missing_embedded_source_lane' };
  if (!parsedSourceLane.ok || parsedSourceLane.value.binding.laneId !== 'source'
      || parsedSourceLane.value.sessionId !== sourceSessionId
      || !embeddedSource.ok || !embeddedSourceLane.ok
      || !principalLaneSourcesEqual(embeddedSource.value, parsedSource.value)
      || !principalLaneBindingsEqual(embeddedSourceLane.value, parsedSourceLane.value.binding)
      || canonicalSessionCwd(sourceSession) !== parsedSource.value.canonicalCwd) {
    return { status: 'quarantined', reason: 'source_session_sidecar_mismatch' };
  }
  const laneHit = store.db.prepare(
    'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, '
    + 'phase, revision, row FROM principal_lanes WHERE source_session_id = ? AND lane_id = ?',
  ).get(sourceSessionId, laneId) as PrincipalLaneSidecarRow | undefined;
  if (!laneHit) return { status: 'missing', reason: 'lane_missing' };
  const parsedLane = parseLaneSidecar(laneHit, { displayTarget, sourceSessionId });
  if (!parsedLane.ok
      || parsedLane.value.binding.workspaceEpoch !== parsedSource.value.workspaceEpoch) {
    return { status: 'quarantined', reason: !parsedLane.ok
      ? `lane:${parsedLane.error}` : 'lane_workspace_epoch_mismatch' };
  }
  if (parsedLane.value.binding.phase !== 'active'
      && parsedLane.value.binding.phase !== 'dormant') {
    return { status: 'retry', reason: 'lane_not_active' };
  }
  const childHit = parsedLane.value.sessionId === sourceSessionId
    ? sourceSessionHit
    : readSession(parsedLane.value.sessionId);
  if (!childHit) return { status: 'missing', reason: 'session_missing' };
  let child: Session;
  try { child = parseSessionRow(childHit.row); }
  catch { return { status: 'quarantined', reason: 'invalid_lane_session_json' }; }
  const embeddedLane = child.principalLane
    ? parsePrincipalLaneBinding(child.principalLane, { displayTarget, sourceSessionId })
    : { ok: false as const, error: 'missing_embedded_lane' };
  if (child.sessionId !== parsedLane.value.sessionId || !embeddedLane.ok
      || !principalLaneBindingsEqual(embeddedLane.value, parsedLane.value.binding)) {
    return { status: 'quarantined', reason: 'lane_session_sidecar_mismatch' };
  }
  const childDisplay = parsedLane.value.binding.laneId === 'source'
    ? sourceSessionDisplayTarget(child, appId)
    : child.larkAppId === displayTarget.larkAppId
      && child.scope === displayTarget.scope
      && child.chatId === displayTarget.chatId
      && (displayTarget.scope === 'chat' || child.rootMessageId === displayTarget.rootMessageId)
      ? displayTarget
      : undefined;
  if (!childDisplay || !samePrincipalDisplayTarget(childDisplay, displayTarget)) {
    return { status: 'quarantined', reason: 'lane_session_display_mismatch' };
  }
  let targetOpenId = parsedLane.value.binding.principal.kind === 'app_open'
    ? parsedLane.value.binding.principal.openId : undefined;
  if (!targetOpenId && child.ownerOpenId) {
    // Canonical union principals retain their app-scoped open-id as a separate
    // alias. Require that durable alias instead of trusting ownerOpenId alone.
    const aliasKey = lanePrincipalKey({
      senderType: 'user', kind: 'app_open', larkAppId: appId, openId: child.ownerOpenId,
    });
    const alias = store.db.prepare(
      'SELECT 1 AS hit FROM principal_lane_aliases '
      + 'WHERE source_session_id = ? AND lane_id = ? AND alias_key = ? AND canonical_principal_key = ? LIMIT 1',
    ).get(sourceSessionId, laneId, aliasKey, parsedLane.value.binding.principalKey) as { hit: number } | undefined;
    if (alias) targetOpenId = child.ownerOpenId;
  }
  if (!principalLaneReadOnlyPolicyMatches(sourceSession, child, targetOpenId)) {
    return { status: 'quarantined', reason: 'lane_readonly_policy_mismatch' };
  }
  if (child.status !== 'active') return { status: 'retry', reason: 'lane_not_active' };
  const workspace = validatePrincipalLaneWorkspace(store, parsedSource.value, parsedLane.value, child);
  if (!workspace.ok) return { status: 'quarantined', reason: workspace.reason };
  if (laneId !== 'source' && !workspace.worktree) {
    return { status: 'retry', reason: 'worktree_not_materialized' };
  }
  const memberHit = readWorkspaceMemberRow(store, sourceSessionId, laneId);
  const member = parseWorkspaceMemberSidecar(memberHit);
  if (!member.ok || !principalWorkspaceMemberIdentityMatchesLane(
    member.value, parsedLane.value, parsedSource.value,
  )) {
    return { status: 'quarantined', reason: !member.ok
      ? `member:${member.error}` : 'member:lane_membership_mismatch' };
  }
  if (member.value.membershipPhase !== 'active') {
    return { status: 'retry', reason: 'lane_not_active' };
  }
  const groupHit = readWorkspaceGroupRow(store, parsedSource.value.workspaceGroupId);
  const group = parseWorkspaceGroupSidecar(groupHit);
  if (!group.ok || group.value.phase !== 'active'
      || group.value.larkAppId !== appId
      || group.value.groupId !== member.value.groupId
      || group.value.canonicalCwd !== parsedSource.value.canonicalCwd) {
    return { status: 'quarantined', reason: !group.ok
      ? `group:${group.error}` : 'group_source_mismatch' };
  }
  return {
    status: 'ready',
    source: parsedSource.value,
    lane: parsedLane.value.binding,
    session: child,
    runtimeRoutingAnchor: parsedLane.value.binding.routingAnchor,
    worktree: workspace.worktree,
  };
}

function readPrincipalLaneHydrationTransaction(
  store: SqliteReadStore,
  appId: string,
  sourceSessionId: string,
  laneId: string,
): HydratePrincipalLaneForIngressResult {
  let began = false;
  try {
    store.db.exec('BEGIN');
    began = true;
    const result = readPrincipalLaneHydrationSnapshot(store, appId, sourceSessionId, laneId);
    store.db.exec('COMMIT');
    began = false;
    return result;
  } catch (error) {
    if (began) {
      try { store.db.exec('ROLLBACK'); } catch { /* read snapshot already gone */ }
    }
    throw error;
  }
}

async function readPrincipalLaneHydrationWithGitFence(
  store: SqliteReadStore,
  appId: string,
  sourceSessionId: string,
  laneId: string,
): Promise<HydratePrincipalLaneForIngressResult> {
  const before = readPrincipalLaneHydrationTransaction(store, appId, sourceSessionId, laneId);
  if (before.status !== 'ready' || !before.worktree) return before;
  const gitIdentityIsIntact = await principalLaneWorktreeGitCarrierIsIntact(before.worktree);
  const after = readPrincipalLaneHydrationTransaction(store, appId, sourceSessionId, laneId);
  if (after.status !== 'ready' || !after.worktree) {
    return { status: 'retry', reason: 'authority_changed' };
  }
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    return { status: 'retry', reason: 'authority_changed' };
  }
  return gitIdentityIsIntact
    ? after
    : { status: 'quarantined', reason: 'worktree_session_sidecar_mismatch' };
}

export async function hydratePrincipalLaneForIngress(
  sourceSessionId: string,
  laneId: string,
): Promise<HydratePrincipalLaneForIngressResult> {
  loadForWrite();
  const store = ownStore;
  if (!store || !currentAppId) {
    throw new SessionStoreUnavailableError(new Error('owned app-scoped session store is not attached'));
  }
  try {
    return await readPrincipalLaneHydrationWithGitFence(
      store, currentAppId, sourceSessionId, laneId,
    );
  } catch (error) {
    if (isTransientStoreContentionError(error)) {
      return { status: 'retry', reason: 'store_busy' };
    }
    return { status: 'quarantined', reason: 'hydrate_read_failed' };
  }
}

export type RetirePrincipalLaneResult =
  | { status: 'ready' }
  | { status: 'retired' }
  | { status: 'retry'; reason: 'store_busy' | 'session_not_closed' | 'active_workspace_ticket' }
  | { status: 'missing'; reason: 'lane_missing' }
  | { status: 'quarantined'; reason: string };

/** Remove the durable routing/materialization records for one closed shadow
 * lane. The closed Session row and ticket/audit history are intentionally kept
 * for observability; only records that could route future traffic back into the
 * retired worktree are deleted. Physical worktree removal happens afterwards,
 * under the git target lock, so a failed store transaction can never orphan a
 * live directory from its authority record. */
export function retirePrincipalLane(args: {
  sourceSessionId: string;
  laneId: string;
  sessionId: string;
  materializationId: string;
  dryRun?: boolean;
}): RetirePrincipalLaneResult {
  loadForWrite();
  const store = ownStore;
  if (!store || !currentAppId) {
    throw new SessionStoreUnavailableError(new Error('owned app-scoped session store is not attached'));
  }
  if (args.laneId === 'source') {
    return { status: 'quarantined', reason: 'source_lane_cannot_be_retired' };
  }

  let began = false;
  try {
    store.db.exec('BEGIN IMMEDIATE');
    began = true;
    const sessionHit = store.db.prepare(
      'SELECT status, row FROM sessions WHERE session_id = ?',
    ).get(args.sessionId) as { status: string; row: string } | undefined;
    const sourceSessionHit = store.db.prepare(
      'SELECT status, row FROM sessions WHERE session_id = ?',
    ).get(args.sourceSessionId) as { status: string; row: string } | undefined;
    const laneHit = store.db.prepare(
      'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, '
      + 'phase, revision, row FROM principal_lanes '
      + 'WHERE source_session_id = ? AND lane_id = ?',
    ).get(args.sourceSessionId, args.laneId) as PrincipalLaneSidecarRow | undefined;
    if (!laneHit) {
      store.db.exec('COMMIT');
      began = false;
      return { status: 'missing', reason: 'lane_missing' };
    }
    const sourceHit = store.db.prepare(
      'SELECT source_principal_key, canonical_cwd, workspace_epoch, workspace_group_id, '
      + 'phase, revision, row FROM principal_lane_sources WHERE source_session_id = ?',
    ).get(args.sourceSessionId) as PrincipalLaneSourceSidecarRow | undefined;
    const memberHit = readWorkspaceMemberRow(store, args.sourceSessionId, args.laneId);

    let sessionRow: Session | undefined;
    let sourceSessionRow: Session | undefined;
    try {
      sessionRow = sessionHit ? parseSessionRow(sessionHit.row) : undefined;
      sourceSessionRow = sourceSessionHit
        ? parseSessionRow(sourceSessionHit.row)
        : undefined;
    } catch {
      store.db.exec('ROLLBACK');
      began = false;
      return { status: 'quarantined', reason: 'invalid_lane_sidecar_json' };
    }
    const expectedSessionStatus = args.dryRun ? 'active' : 'closed';
    if (!sessionHit || !sessionRow
        || sessionHit.status !== expectedSessionStatus
        || sessionRow.status !== expectedSessionStatus) {
      store.db.exec('ROLLBACK');
      began = false;
      return { status: 'retry', reason: 'session_not_closed' };
    }
    const displayTarget = sourceSessionRow
      ? sourceSessionDisplayTarget(sourceSessionRow, currentAppId)
      : undefined;
    const source = displayTarget
      ? parseSourceSidecar(sourceHit, displayTarget, args.sourceSessionId)
      : { ok: false as const, error: 'invalid_source_display_target' };
    const lane = displayTarget
      ? parseLaneSidecar(laneHit, { displayTarget, sourceSessionId: args.sourceSessionId })
      : { ok: false as const, error: 'invalid_source_display_target' };
    const embeddedLane = sessionRow.principalLane && displayTarget
      ? parsePrincipalLaneBinding(sessionRow.principalLane, {
        displayTarget, sourceSessionId: args.sourceSessionId,
      })
      : { ok: false as const, error: 'missing_embedded_lane' };
    const workspace = source.ok && lane.ok
      ? validatePrincipalLaneWorkspace(store, source.value, lane.value, sessionRow)
      : { ok: false as const, reason: 'invalid_lane_authority' };
    const member = parseWorkspaceMemberSidecar(memberHit);
    const exactAuthority = !!sourceSessionHit
      && sourceSessionHit.status === 'active'
      && sourceSessionRow?.status === 'active'
      && source.ok
      && source.value.phase === 'active'
      && lane.ok
      && lane.value.sessionId === args.sessionId
      && lane.value.binding.phase === 'active'
      && lane.value.binding.workspaceEpoch === source.value.workspaceEpoch
      && embeddedLane.ok
      && principalLaneBindingsEqual(embeddedLane.value, lane.value.binding)
      && workspace.ok
      && !!workspace.worktree
      && workspace.worktree.materializationId === args.materializationId
      && workspace.worktree.sourceCanonicalCwd === source.value.canonicalCwd
      && member.ok
      && member.value.membershipPhase === 'active'
      && principalWorkspaceMemberIdentityMatchesLane(member.value, lane.value, source.value);
    if (!exactAuthority) {
      store.db.exec('ROLLBACK');
      began = false;
      return { status: 'quarantined', reason: 'lane_retirement_authority_mismatch' };
    }
    const activeTicket = store.db.prepare(
      "SELECT 1 AS hit FROM principal_workspace_tickets WHERE source_session_id = ? "
      + "AND lane_id = ? AND session_id = ? AND status IN ('queued', 'attempting', 'unknown') LIMIT 1",
    ).get(args.sourceSessionId, args.laneId, args.sessionId) as { hit: number } | undefined;
    if (activeTicket) {
      store.db.exec('ROLLBACK');
      began = false;
      return { status: 'retry', reason: 'active_workspace_ticket' };
    }
    if (args.dryRun) {
      store.db.exec('COMMIT');
      began = false;
      return { status: 'ready' };
    }

    store.db.prepare(
      'DELETE FROM principal_lane_aliases WHERE source_session_id = ? AND lane_id = ?',
    ).run(args.sourceSessionId, args.laneId);
    store.db.prepare(
      'DELETE FROM principal_lane_worktrees WHERE materialization_id = ? '
      + 'AND source_session_id = ? AND lane_id = ? AND session_id = ?',
    ).run(args.materializationId, args.sourceSessionId, args.laneId, args.sessionId);
    store.db.prepare(
      'DELETE FROM principal_workspace_members WHERE source_session_id = ? AND lane_id = ? AND session_id = ?',
    ).run(args.sourceSessionId, args.laneId, args.sessionId);
    store.db.prepare(
      'DELETE FROM principal_lanes WHERE source_session_id = ? AND lane_id = ? AND session_id = ?',
    ).run(args.sourceSessionId, args.laneId, args.sessionId);
    store.db.exec('COMMIT');
    began = false;
    return { status: 'retired' };
  } catch (error) {
    if (began) {
      try { store.db.exec('ROLLBACK'); } catch { /* transaction already ended */ }
    }
    if (isTransientStoreContentionError(error)) {
      return { status: 'retry', reason: 'store_busy' };
    }
    return {
      status: 'quarantined',
      reason: error instanceof Error ? `lane_retirement_failed:${error.message}` : 'lane_retirement_failed',
    };
  }
}

function provenanceMatchesDisplay(
  provenance: Pick<MessageProvenance, 'larkAppId' | 'chatId' | 'displayRootId'>,
  target: PrincipalLaneDisplayTarget,
): boolean {
  return provenance.larkAppId === target.larkAppId
    && provenance.chatId === target.chatId
    && (target.scope === 'thread'
      ? provenance.displayRootId === target.rootMessageId
      : provenance.displayRootId === undefined);
}

function canonicalIso(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function provenanceFromRow(row: Record<string, unknown>): MessageProvenance | undefined {
  const direction = row.direction;
  const trustState = row.trust_state;
  if (typeof row.message_id !== 'string' || row.message_id.length === 0
      || typeof row.lark_app_id !== 'string' || row.lark_app_id.length === 0
      || typeof row.chat_id !== 'string' || row.chat_id.length === 0
      || (row.display_root_id !== null && row.display_root_id !== undefined && typeof row.display_root_id !== 'string')
      || typeof row.source_session_id !== 'string' || row.source_session_id.length === 0
      || typeof row.lane_id !== 'string' || row.lane_id.length === 0
      || typeof row.session_id !== 'string' || row.session_id.length === 0
      || typeof row.turn_id !== 'string' || row.turn_id.length === 0
      || typeof row.principal_key !== 'string' || row.principal_key.length === 0
      || !Number.isSafeInteger(row.worker_generation) || Number(row.worker_generation) < 1
      || (direction !== 'inbound' && direction !== 'outbound')
      || (trustState !== 'trusted' && trustState !== 'untrusted')
      || !canonicalIso(row.created_at)
      || !canonicalIso(row.updated_at)
      || Date.parse(row.updated_at) < Date.parse(row.created_at)) return undefined;
  return {
    messageId: row.message_id,
    larkAppId: row.lark_app_id,
    chatId: row.chat_id,
    ...(typeof row.display_root_id === 'string' ? { displayRootId: row.display_root_id } : {}),
    sourceSessionId: row.source_session_id,
    laneId: row.lane_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    principalKey: row.principal_key,
    workerGeneration: Number(row.worker_generation),
    direction,
    trustState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sameProvenanceIdentity(a: MessageProvenance, b: MessageProvenance): boolean {
  // createdAt records when a caller observed the message, not who owns it.
  // Retries may reconstruct the same authority a few milliseconds later; the
  // persisted row keeps the first createdAt while updatedAt advances below.
  return a.messageId === b.messageId
    && a.larkAppId === b.larkAppId
    && a.chatId === b.chatId
    && a.displayRootId === b.displayRootId
    && a.sourceSessionId === b.sourceSessionId
    && a.laneId === b.laneId
    && a.sessionId === b.sessionId
    && a.turnId === b.turnId
    && a.principalKey === b.principalKey
    && a.workerGeneration === b.workerGeneration
    && a.direction === b.direction;
}

function laterIsoTimestamp(first: string, second: string): string {
  return Date.parse(first) >= Date.parse(second) ? first : second;
}

type ProvenanceCommitResult =
  | { ok: true; value: MessageProvenance }
  | { ok: false; error: 'identity_conflict' | 'trust_elevation_refused' };

type MessageProvenanceTrustFenceRow = {
  message_id: string;
  lark_app_id: string;
  source_session_id: string;
  session_id: string | null;
  turn_id: string | null;
  worker_generation: number | null;
  attempt_id: string | null;
};

export class MessageProvenanceFencedError extends Error {
  readonly code = 'trust_commit_unknown';
  constructor(readonly messageId: string) {
    super(`message provenance ${messageId} is fenced by an unresolved trust attempt`);
    this.name = 'MessageProvenanceFencedError';
  }
}

function trustFenceMatchesAttempt(
  fence: MessageProvenanceTrustFenceRow,
  provenance: MessageProvenance,
  attemptId: string | undefined,
): boolean {
  return !!attemptId
    && fence.attempt_id === attemptId
    && fence.lark_app_id === provenance.larkAppId
    && fence.source_session_id === provenance.sourceSessionId
    && fence.session_id === provenance.sessionId
    && fence.turn_id === provenance.turnId
    && fence.worker_generation === provenance.workerGeneration;
}

/** Idempotent provenance commit. Conflicting reuse of a Lark message id, or an
 * attempted untrusted→trusted elevation, fails closed. The caller may mark an
 * API-success/persist-failure message untrusted in a later explicit audit, but
 * no read path will ever treat that row as authority. */
export function recordMessageProvenance(
  provenance: MessageProvenance,
  trustAttemptId?: string,
): MessageProvenance {
  loadForWrite();
  if (!ownStore || !currentAppId) {
    throw new SessionStoreUnavailableError(new Error('owned app-scoped session store is not attached'));
  }
  const createdAtMs = Date.parse(provenance.createdAt);
  const updatedAtMs = Date.parse(provenance.updatedAt);
  if (provenance.larkAppId !== currentAppId
      || !provenance.messageId
      || !provenance.turnId
      || !Number.isSafeInteger(provenance.workerGeneration)
      || provenance.workerGeneration < 1
      || !Number.isFinite(createdAtMs)
      || !Number.isFinite(updatedAtMs)
      || new Date(createdAtMs).toISOString() !== provenance.createdAt
      || new Date(updatedAtMs).toISOString() !== provenance.updatedAt
      || updatedAtMs < createdAtMs) {
    throw new Error('invalid message provenance');
  }
  const bundle = readPrincipalLaneSource(provenance.sourceSessionId);
  if (!bundle || bundle.status !== 'ready') throw new Error('principal-lane source is not ready');
  if (!provenanceMatchesDisplay(provenance, bundle.source.displayTarget)) {
    throw new Error('message provenance display target mismatch');
  }

  // A tokenized outbound trust attempt already has a durable deny fence. Keep
  // its trusted write nonblocking so SQLITE_BUSY is classified as proven
  // pre-commit and the exact fence can be safely aborted by the caller.
  const nonblockingTrustAttempt = trustAttemptId !== undefined;
  const committed = runOwnedWriteTransaction(ownStore, nonblockingTrustAttempt, (): ProvenanceCommitResult => {
    const fence = ownStore!.db.prepare(
      'SELECT message_id, lark_app_id, source_session_id, session_id, turn_id, '
      + 'worker_generation, attempt_id FROM message_provenance_trust_fences WHERE message_id = ?',
    ).get(provenance.messageId) as MessageProvenanceTrustFenceRow | undefined;
    if (fence && !trustFenceMatchesAttempt(fence, provenance, trustAttemptId)) {
      throw new MessageProvenanceFencedError(provenance.messageId);
    }
    const laneHit = ownStore!.db.prepare(
      'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, '
      + 'phase, revision, row FROM principal_lanes WHERE source_session_id = ? AND lane_id = ?',
    ).get(provenance.sourceSessionId, provenance.laneId) as PrincipalLaneSidecarRow | undefined;
    const parsedLane = parseLaneSidecar(laneHit, {
      displayTarget: bundle.source.displayTarget,
      sourceSessionId: provenance.sourceSessionId,
    });
    if (!parsedLane.ok || parsedLane.value.binding.principalKey !== provenance.principalKey) {
      throw new Error('message provenance lane authority mismatch');
    }
    if (parsedLane.value.sessionId !== provenance.sessionId) {
      throw new Error('message provenance session authority mismatch');
    }
    if (bundle.source.phase !== 'active'
        || parsedLane.value.binding.phase !== 'active'
        || parsedLane.value.binding.workspaceEpoch !== bundle.source.workspaceEpoch) {
      throw new Error('message provenance lane is not admissible');
    }

    const existingRow = ownStore!.db.prepare(
      'SELECT * FROM message_provenance WHERE message_id = ?',
    ).get(provenance.messageId) as Record<string, unknown> | undefined;
    if (existingRow) {
      const existing = provenanceFromRow(existingRow);
      if (!existing || !sameProvenanceIdentity(existing, provenance)) {
        const durableUpdatedAt = canonicalIso(existingRow.updated_at)
          ? laterIsoTimestamp(existingRow.updated_at, provenance.updatedAt)
          : provenance.updatedAt;
        ownStore!.db.prepare(
          "UPDATE message_provenance SET trust_state = 'untrusted', updated_at = ? WHERE message_id = ?",
        ).run(durableUpdatedAt, provenance.messageId);
        ownStore!.db.prepare(
          'INSERT INTO message_provenance_conflicts '
          + '(audit_id, message_id, reason, existing_identity, incoming_identity, created_at) '
          + 'VALUES (?, ?, ?, ?, ?, ?)',
        ).run(
          randomUUID(), provenance.messageId, 'identity_conflict',
          JSON.stringify(existingRow), JSON.stringify(provenance), new Date().toISOString(),
        );
        return { ok: false, error: 'identity_conflict' };
      }
      if (existing.trustState === 'untrusted' && provenance.trustState === 'trusted') {
        return { ok: false, error: 'trust_elevation_refused' };
      }
      const durableUpdatedAt = laterIsoTimestamp(existing.updatedAt, provenance.updatedAt);
      ownStore!.db.prepare(
        'UPDATE message_provenance SET updated_at = ? WHERE message_id = ?',
      ).run(durableUpdatedAt, provenance.messageId);
      return { ok: true, value: { ...existing, updatedAt: durableUpdatedAt } };
    }
    ownStore!.db.prepare(
      'INSERT INTO message_provenance '
      + '(message_id, lark_app_id, chat_id, display_root_id, source_session_id, lane_id, '
      + 'session_id, turn_id, principal_key, worker_generation, direction, trust_state, created_at, updated_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      provenance.messageId, provenance.larkAppId, provenance.chatId,
      provenance.displayRootId ?? null, provenance.sourceSessionId, provenance.laneId,
      provenance.sessionId, provenance.turnId, provenance.principalKey,
      provenance.workerGeneration, provenance.direction, provenance.trustState,
      provenance.createdAt, provenance.updatedAt,
    );
    return { ok: true, value: provenance };
  });
  if (!committed.ok) {
    if (committed.error === 'identity_conflict') {
      throw new Error('message provenance identity conflict');
    }
    throw new Error('message provenance trust elevation refused');
  }
  return committed.value;
}

function messageProvenanceIsDurablyDenied(messageId: string): boolean {
  if (!ownStore) return true;
  const fence = ownStore.db.prepare(
    'SELECT source_session_id FROM message_provenance_trust_fences WHERE message_id = ?',
  ).get(messageId) as { source_session_id: unknown } | undefined;
  // A message id is globally unique. A fence for another source is therefore
  // an identity conflict, not permission to ignore the fence.
  return fence !== undefined;
}

export function beginMessageProvenanceTrustAttempt(provenance: MessageProvenance): string {
  loadForWrite();
  if (!ownStore) throw new SessionStoreUnavailableError(
    new Error('owned app-scoped session store is not attached'),
  );
  const attemptId = randomUUID();
  runOwnedWriteTransaction(ownStore, true, () => {
    const existing = ownStore!.db.prepare(
      'SELECT message_id FROM message_provenance_trust_fences WHERE message_id = ?',
    ).get(provenance.messageId) as { message_id: string } | undefined;
    if (existing) throw new MessageProvenanceFencedError(provenance.messageId);
    ownStore!.db.prepare(
      'INSERT INTO message_provenance_trust_fences '
      + '(message_id, lark_app_id, source_session_id, session_id, turn_id, worker_generation, '
      + 'attempt_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      provenance.messageId,
      provenance.larkAppId,
      provenance.sourceSessionId,
      provenance.sessionId,
      provenance.turnId,
      provenance.workerGeneration,
      attemptId,
      new Date().toISOString(),
    );
  });
  return attemptId;
}

export function completeMessageProvenanceTrustAttempt(
  provenance: MessageProvenance,
  attemptId: string,
): void {
  loadForWrite();
  if (!ownStore) throw new SessionStoreUnavailableError(
    new Error('owned app-scoped session store is not attached'),
  );
  runOwnedWriteTransaction(ownStore, true, () => {
    const result = ownStore!.db.prepare(
      'DELETE FROM message_provenance_trust_fences '
      + 'WHERE message_id = ? AND lark_app_id = ? AND source_session_id = ? '
      + 'AND session_id = ? AND turn_id = ? AND worker_generation = ? AND attempt_id = ?',
    ).run(
      provenance.messageId,
      provenance.larkAppId,
      provenance.sourceSessionId,
      provenance.sessionId,
      provenance.turnId,
      provenance.workerGeneration,
      attemptId,
    );
    if (Number(result.changes) !== 1) {
      throw new MessageProvenanceFencedError(provenance.messageId);
    }
  });
}

/** Releases only the exact trust-attempt fence after a proven pre-commit
 * failure (for example, a nonblocking SQLITE_BUSY before the trusted write
 * began). This must never be used for commit-unknown failures. */
export function abortMessageProvenanceTrustAttempt(
  provenance: MessageProvenance,
  attemptId: string,
): void {
  loadForWrite();
  if (!ownStore) throw new SessionStoreUnavailableError(
    new Error('owned app-scoped session store is not attached'),
  );
  runOwnedWriteTransaction(ownStore, false, () => {
    const result = ownStore!.db.prepare(
      'DELETE FROM message_provenance_trust_fences '
      + 'WHERE message_id = ? AND lark_app_id = ? AND source_session_id = ? '
      + 'AND session_id = ? AND turn_id = ? AND worker_generation = ? AND attempt_id = ?',
    ).run(
      provenance.messageId,
      provenance.larkAppId,
      provenance.sourceSessionId,
      provenance.sessionId,
      provenance.turnId,
      provenance.workerGeneration,
      attemptId,
    );
    if (Number(result.changes) !== 1) {
      throw new MessageProvenanceFencedError(provenance.messageId);
    }
  });
}

let testOnlyAfterProvenanceDenyFence: (() => void) | undefined;
export function __testOnly_setAfterProvenanceDenyFence(
  hook: (() => void) | undefined,
): void {
  testOnlyAfterProvenanceDenyFence = hook;
}

/** Permanently removes one message id from the trusted-reference surface.
 * This is used after the Lark API has already accepted an outbound message but
 * its trusted provenance commit could not be proved.  A second write may still
 * fail (for example while the store is unavailable); in that case the caller
 * must keep the transport success and fail closed when the message is later
 * referenced.  The explicit UPDATE covers the commit-unknown shape where the
 * first write actually committed a trusted row before throwing. */
export function markMessageProvenanceUntrusted(provenance: MessageProvenance): void {
  loadForWrite();
  if (!ownStore) throw new SessionStoreUnavailableError(
    new Error('owned app-scoped session store is not attached'),
  );
  // A surviving fence already makes the message unreadable and means the
  // earlier trusted commit outcome is unknown. Never convert that ambiguity
  // into a permanent downgrade of a possibly healthy trusted row.
  if (messageProvenanceIsDurablyDenied(provenance.messageId)) return;
  testOnlyAfterProvenanceDenyFence?.();
  const untrusted: MessageProvenance = { ...provenance, trustState: 'untrusted' };
  recordMessageProvenance(untrusted);
}

export function readTrustedMessageProvenance(
  messageId: string,
  sourceSessionId: string,
): MessageProvenance | undefined {
  loadForWrite();
  if (!ownStore) return undefined;
  if (messageProvenanceIsDurablyDenied(messageId)) return undefined;
  const bundle = readPrincipalLaneSource(sourceSessionId);
  if (!bundle || bundle.status !== 'ready') return undefined;
  const row = ownStore.db.prepare(
    "SELECT * FROM message_provenance WHERE message_id = ? AND trust_state = 'trusted'",
  ).get(messageId) as Record<string, unknown> | undefined;
  const provenance = row ? provenanceFromRow(row) : undefined;
  if (!provenance
      || provenance.sourceSessionId !== sourceSessionId
      || !provenanceMatchesDisplay(provenance, bundle.source.displayTarget)) return undefined;
  const laneHit = ownStore.db.prepare(
    'SELECT lane_id, session_id, principal_key, routing_anchor, workspace_epoch, '
    + 'phase, revision, row FROM principal_lanes WHERE source_session_id = ? AND lane_id = ?',
  ).get(sourceSessionId, provenance.laneId) as PrincipalLaneSidecarRow | undefined;
  const lane = parseLaneSidecar(laneHit, {
    displayTarget: bundle.source.displayTarget,
    sourceSessionId,
  });
  if (!lane.ok
      || lane.value.sessionId !== provenance.sessionId
      || lane.value.binding.principalKey !== provenance.principalKey
      || bundle.source.phase !== 'active'
      || lane.value.binding.phase !== 'active'
      || lane.value.binding.workspaceEpoch !== bundle.source.workspaceEpoch) return undefined;
  return provenance;
}

/**
 * Persist one exact remote follow-up lineage for an active durable owner.
 * The process cache changes only after the durable write succeeds.
 */
export function persistActiveRemoteLineageExact(
  sessionId: string,
  taskId: string | null,
  options: {
    expectedCurrentTaskIds?: readonly (string | null)[];
    expectedOwner?: RemoteDurableOwner;
  } = {},
): Session {
  const applyChecksAndBuildNext = (durable: Session | undefined): Session => {
    if (!durable || durable.status !== 'active') {
      throw new RemoteLineageOwnershipError(
        `cannot persist remote lineage for non-active session ${sessionId}`,
      );
    }
    const durableTaskId = durable.riffParentTaskId ?? null;
    const expected = options.expectedCurrentTaskIds;
    if (expected && !expected.some(candidate => candidate === durableTaskId)) {
      throw new RemoteLineageOwnershipError(
        `Remote lineage compare-and-set failed for ${sessionId} `
        + `(current=${durableTaskId ?? 'none'}, expected=${expected.map(id => id ?? 'none').join('|')})`,
      );
    }
    if (options.expectedOwner && !remoteOwnersEqual(remoteDurableOwner(durable), options.expectedOwner)) {
      throw new RemoteLineageOwnershipError(
        `Remote owner compare-and-set failed for ${sessionId} `
        + `(current=${JSON.stringify(remoteDurableOwner(durable))}, `
        + `expected=${JSON.stringify(options.expectedOwner)})`,
      );
    }
    const next: Session = {
      ...durable,
      riffParentTaskId: taskId ?? undefined,
    };
    return next;
  };

  const publishToCache = (next: Session): Session => {
    const cached = sessions.get(sessionId);
    if (cached) {
      cached.riffParentTaskId = taskId ?? undefined;
      return cached;
    }
    sessions.set(sessionId, next);
    return next;
  };

  return withOwnStoreDb((db): Session => {
    const select = db.prepare('SELECT row FROM sessions WHERE session_id = ?');
    let inTxn = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      inTxn = true;
      const hit = select.get(sessionId) as { row: string } | undefined;
      const next = applyChecksAndBuildNext(hit ? parseSessionRow(hit.row) : undefined);
      const json = serializeOwnedSessionUpdate(next);
      if (json !== hit!.row) {
        testOnlyBeforeRowPersist?.(sessionId);
        db.prepare('UPDATE sessions SET status = ?, row = ? WHERE session_id = ?')
          .run(sessionStatusText(next), json, sessionId);
      }
      db.exec('COMMIT');
      inTxn = false;
      return publishToCache(next);
    } catch (err) {
      if (inTxn) { try { db.exec('ROLLBACK'); } catch { /* txn already gone */ } }
      throw err;
    }
  });
}

export function listSessions(): Session[] {
  load();
  migrateCodexInstanceBindings();
  return [...sessions.values()];
}

/**
 * Return the current projection only when its backing store was loaded safely.
 * Use this for decisions that delete, retire, or reconfigure resources: the
 * legacy empty-on-error behaviour of listSessions() is unsafe at those gates.
 * A failed load remains unhealthy until init() explicitly selects/reloads a
 * store, avoiding a silent mid-transaction recovery against a different view.
 */
export function listSessionsStrict(): Session[] {
  load();
  if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
  migrateCodexInstanceBindings();
  return [...sessions.values()];
}

/**
 * Rows of the store this process already holds in memory, and nothing more.
 * Unlike the list/get readers this never loads, bootstraps, recovers or
 * migrates. Undefined when nothing was loaded here or that load failed, so a
 * caller that must not write host state fails closed instead of reading.
 */
export function peekLoadedSessions(): Session[] | undefined {
  return loaded && !loadFailure ? [...sessions.values()] : undefined;
}

/** One first-routing receipt per durable session primary key, including closed sessions. */
export function readEntryAgentStats(appId: string): EntryAgentStatsRow[] {
  if (currentAppId !== appId) throw new Error('session store is not bound to the requested bot');
  load();
  if (loadFailure || !ownStore) throw new SessionStoreUnavailableError(loadFailure ?? new Error('session store is not attached'));
  const rows = ownStore.db.prepare(`
    WITH hits AS (
      SELECT json_extract(row, '$.entryAgentHit') AS hit FROM sessions
    )
    SELECT hit, count(*) AS count FROM hits WHERE hit IS NOT NULL
    GROUP BY json_extract(hit, '$.source', '$.connectorId', '$.groupChatId',
                          '$.agent.kind', '$.agent.selectionKey', '$.agent.agentId', '$.cliId', '$.model', '$.entryAlias')
  `).all() as { hit: string; count: number }[];
  return rows.map(({ hit, count }) => ({ ...JSON.parse(hit), count }));
}
/** Read-only configuration-change guard; unlike display snapshots, malformed rows fail closed. */
export function readBotSessionsStrict(appId: string, dataDir = config.session.dataDir): Session[] {
  if (classifyStorePresence(appId, dataDir) === 'unmigrated') {
    throw new SessionStoreUnmigratedError(
      `会话库尚未迁移到 SQLite（${storeJsonFileName(appId)} 仍在，sessions.db 不存在）`,
    );
  }
  const ref = resolveStoreFile(appId, dataDir);
  if (!ref) return [];
  return readStoreEntries(ref).map(([, session]) => session);
}

/**
 * Cross-file lookup: find every active session attached to a thread, across
 * all bots. Used when a not-yet-initialized bot is mentioned in a thread that
 * another bot has already pinned to a working directory — the new bot inherits
 * the pinned dir instead of re-prompting the user for repo selection.
 *
 * Reads other bots' session stores directly (best-effort) instead of relying
 * on any in-memory state, since each daemon process only owns its own bot.
 */
export function findActiveSessionsByRoot(rootMessageId: string): Session[] {
  return findActiveSessionsMatching(
    s => s.rootMessageId === rootMessageId,
    { rootMessageId },
  );
}

/**
 * Cross-file lookup: find every active chat-scope session for a chat, across
 * all bots. Mirror of findActiveSessionsByRoot for chat-scope (普通群整群一会话):
 * lets a not-yet-initialised bot inherit the workingDir from a peer bot that
 * already has a chat-scope session in the same chat, so a `botmux send
 * --mention <other-bot>` in 普通群 can spawn the second bot without bouncing
 * through the repo-select card.
 *
 * Only returns scope='chat' sessions — thread-scope sessions in the same chat
 * are routed by rootMessageId and not eligible for chat-scope inheritance.
 */
export function findActiveChatScopeSessionsByChat(chatId: string): Session[] {
  return findActiveSessionsMatching(
    s => s.chatId === chatId && s.scope === 'chat',
    { chatScopeChatId: chatId },
  );
}

/**
 * Reverse-lookup the owning botmux session id from a CLI-native session id,
 * scanning every bot store read-only. Used by short-lived CLI subprocesses
 * (e.g. `botmux skill` inside doubao's sbox shell) that never receive
 * BOTMUX_SESSION_ID but do carry the native conversation id.
 *
 * The plural form preserves zero / one / multiple matches so shared-service
 * callers can distinguish an unknown id from an ambiguous binding. The singular
 * wrapper below keeps the original contract: exactly ONE active row returns its
 * session id; zero or several return undefined. Read errors propagate — callers
 * decide whether to fail closed rather than silently narrowing the inventory.
 */
export function findActiveSessionIdsByCliSessionId(opts: {
  cliId: string;
  cliSessionId: string;
  dataDir?: string;
  requireSharedServerTransport?: string;
}): string[] {
  const cliSessionId = opts.cliSessionId.trim();
  if (!cliSessionId) return [];
  const caseInsensitive = opts.cliId === 'antigravity';
  const expectedCliSessionId = caseInsensitive ? cliSessionId.toLowerCase() : cliSessionId;
  const dataDir = opts.dataDir ?? config.session.dataDir;
  const matches: Session[] = [];
  for (const ref of listStoreRefs(dataDir, { strict: true })) {
    for (const session of readStoreActiveRows(ref, undefined, { strict: true })) {
      if (session.cliId !== opts.cliId || typeof session.cliSessionId !== 'string') continue;
      const storedCliSessionId = caseInsensitive ? session.cliSessionId.toLowerCase() : session.cliSessionId;
      if (storedCliSessionId === expectedCliSessionId) {
        matches.push(session);
      }
    }
  }
  // Preserve duplicate evidence, including duplicate rows for the same BotMux
  // session id. Transport eligibility is applied only after uniqueness, exactly
  // as in the legacy singular wrapper below.
  if (matches.length !== 1) return matches.map(session => session.sessionId);
  const matched = matches[0]!;
  if (
    opts.requireSharedServerTransport !== undefined
    && matched.sharedServer?.transport !== opts.requireSharedServerTransport
  ) {
    return [];
  }
  return [matched.sessionId];
}

export function findActiveSessionIdByCliSessionId(opts: {
  cliId: string;
  cliSessionId: string;
  dataDir?: string;
  requireSharedServerTransport?: string;
}): string | undefined {
  const matches = findActiveSessionIdsByCliSessionId(opts);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Fail-closed cross-bot inventory before deleting a chat, including its topics.
 * Known peers must have migrated to SQLite; never parse legacy JSON or treat
 * an unreadable bot inventory as proof that an unmigrated peer was removed.
 */
export function findActiveSessionsByChatStrict(chatId: string): Session[] {
  load();
  if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
  const dataDir = config.session.dataDir;
  const pending = listUnmigratedAppIds(dataDir).filter(id => id && id !== currentAppId);
  if (pending.length > 0) {
    const known = knownBotAppIds({ dataDir, strict: true });
    const unmigrated = pending.filter(id => known.has(id));
    if (unmigrated.length > 0) {
      throw new SessionStoreUnmigratedError(
        `会话库尚未迁移到 SQLite（${unmigrated.map(id => storeJsonFileName(id)).join('、')} 仍在，对应 sessions.db 不存在）`,
      );
    }
  }
  const matches = new Map<string, Session>();
  const ownDurableIds = new Set<string>();
  const keyOf = (appId: string | undefined, sessionId: string) => `${appId ?? ''}\0${sessionId}`;
  // The process cache may predate another daemon's commit. Read the current
  // store fresh too, then let durable rows win over same-id cached projections;
  // only a genuinely unpersisted runtime row is added from the cache.
  const ownRef = currentAppId ? resolveStoreFile(currentAppId, dataDir) : undefined;
  if (ownRef) {
    for (const [sessionId, session] of readStoreEntries(ownRef, true)) {
      ownDurableIds.add(sessionId);
      if (session.chatId === chatId && session.status === 'active') {
        const stamped = { ...session, larkAppId: ownRef.appId ?? session.larkAppId };
        matches.set(keyOf(stamped.larkAppId, sessionId), stamped);
      }
    }
  }
  for (const session of sessions.values()) {
    if (session.chatId === chatId && session.status === 'active' && !ownDurableIds.has(session.sessionId)) {
      matches.set(keyOf(session.larkAppId ?? currentAppId, session.sessionId), session);
    }
  }
  for (const ref of listStoreRefs(dataDir, { strict: true })) {
    if (ref.appId === currentAppId) continue;
    for (const session of readStoreActiveRows(ref, undefined, { strict: true })) {
      // The store filename owns legacy rows that predate larkAppId persistence.
      if (session.chatId === chatId) {
        const stamped = { ...session, larkAppId: ref.appId ?? session.larkAppId };
        matches.set(keyOf(stamped.larkAppId, session.sessionId), stamped);
      }
    }
  }
  return [...matches.values()];
}

/** Durable closed rows in one chat across every local Bot store. This is a
 * destructive-cleanup inventory, so unreadable and known-unmigrated stores fail
 * closed rather than silently narrowing the candidates. Only fresh disk rows
 * count: an in-memory closed projection is not deletion authority. */
export function findClosedSessionsByChatStrict(chatId: string): Session[] {
  load();
  if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
  const dataDir = config.session.dataDir;
  const pending = listUnmigratedAppIds(dataDir).filter(id => id && id !== currentAppId);
  if (pending.length > 0) {
    const known = knownBotAppIds({ dataDir, strict: true });
    const unmigrated = pending.filter(id => known.has(id));
    if (unmigrated.length > 0) {
      throw new SessionStoreUnmigratedError(
        `会话库尚未迁移到 SQLite（${unmigrated.map(id => storeJsonFileName(id)).join('、')} 仍在，对应 sessions.db 不存在）`,
      );
    }
  }
  const matches = new Map<string, Session>();
  for (const ref of listStoreRefs(dataDir, { strict: true })) {
    for (const [, session] of readStoreEntries(ref, true)) {
      if (session.chatId !== chatId || session.status !== 'closed') continue;
      // The store directory owns rows written before larkAppId persistence.
      const stamped = { ...session, larkAppId: ref.appId ?? session.larkAppId };
      matches.set(`${stamped.larkAppId ?? ''}\0${session.sessionId}`, stamped);
    }
  }
  return [...matches.values()];
}

export function findActiveSessionsByWorkingDir(workingDir: string): Session[] {
  return findActiveSessionsMatching(s => s.workingDir === workingDir);
}

/** Destructive-worktree inventory: unlike ordinary discovery this is fail-closed.
 *  A still-unmigrated store of a bot that exists on this machine holds rows no
 *  cross-process reader may parse, so it fails closed too. Which bots exist is
 *  decided conclusively — `knownAppIds`, else `services/known-bot-app-ids.ts`
 *  in strict mode: an unreadable bots.json or daemon registry throws rather
 *  than quietly reclassifying a pending migration as abandoned data. */
export function findActiveSessionsByWorkingDirStrict(
  workingDir: string,
  opts: { knownAppIds?: ReadonlySet<string> } = {},
): Session[] {
  load();
  if (loadFailure) throw new SessionStoreUnavailableError(loadFailure);
  const dataDir = config.session.dataDir;
  const pending = listUnmigratedAppIds(dataDir).filter(id => id && id !== currentAppId);
  if (pending.length > 0) {
    const known = opts.knownAppIds ?? knownBotAppIds({ dataDir, strict: true });
    const unmigrated = pending.filter(id => known.has(id));
    if (unmigrated.length > 0) {
      throw new SessionStoreUnmigratedError(
        `会话库尚未迁移到 SQLite（${unmigrated.map(id => storeJsonFileName(id)).join('、')} 仍在，对应 sessions.db 不存在）`,
      );
    }
  }
  const target = resolve(workingDir);
  const matches: Session[] = [];
  const targetReal = realpathSync(target);
  const matchesDir = (session: Session) => {
    if (session.status !== 'active' || !session.workingDir) return false;
    let candidate: string;
    try { candidate = realpathSync(resolve(session.workingDir)); }
    catch { candidate = resolve(session.workingDir); }
    const rel = relative(targetReal, candidate);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };
  for (const session of sessions.values()) if (matchesDir(session)) matches.push(session);
  for (const ref of listStoreRefs(dataDir, { strict: true })) {
    if (ref.appId === currentAppId) continue;
    for (const session of readStoreActiveRows(ref, undefined, { strict: true })) {
      if (matchesDir(session)) matches.push(session);
    }
  }
  return matches;
}

/**
 * Cross-store lookup: every active thread-scope session in `chatId`, across
 * all bots. Backs `schedule add --follow-active`: at fire time the scheduler
 * needs "the topic in this chat where a human most recently spoke", and that
 * person may have been talking to a different bot — the bot boundary is a
 * property of the daemon layout, not of the human, so the lookup must not
 * stop at the current store.
 *
 * Chat-scope sessions are excluded (they have no topic to land in), as are
 * rows whose rootMessageId is missing or equals the chat id.
 */
export function findActiveThreadSessionsByChat(chatId: string): Session[] {
  return findActiveSessionsMatching(
    s => s.chatId === chatId
      && s.scope !== 'chat'
      && typeof s.rootMessageId === 'string'
      && s.rootMessageId.length > 0
      && s.rootMessageId !== chatId,
    { threadScopeChatId: chatId },
  );
}

/**
 * Count active sessions across every bot's on-disk session store. A pure disk
 * read (no in-memory state) so it's correct at daemon startup regardless of
 * which bot owns this process — used by the restart-report DM after a restart.
 */
export function countActiveSessionsOnDisk(dataDir: string = config.session.dataDir): number {
  let refs: StoreFileRef[];
  try {
    refs = listStoreRefs(dataDir);
  } catch { return 0; /* missing dir → 0 */ }
  let n = 0;
  for (const ref of refs) {
    try {
      const db = openDbForRead(ref.path);
      try {
        const hit = db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE status = 'active'").get() as { n: number };
        n += hit.n;
      } finally {
        db.close();
      }
    } catch (err) {
      if (err instanceof SessionStoreSqliteUnavailableError) throw err;
      continue;
    }
  }
  return n;
}

/**
 * Collect every CLI session identity botmux has ever recorded — across ALL bot
 * stores, ANY status (active or closed). Returns both each session's botmux
 * `sessionId` (which, for claude-family, IS the on-disk jsonl filename since
 * botmux spawns with `--session-id <id>`) and its `cliSessionId` (the
 * CLI-native id after any resume/rotation, e.g. a codex/traex rollout id).
 *
 * Used by `/adopt`'s resume-import discovery to hide sessions botmux already
 * manages — live OR closed — so the picker surfaces only genuinely external
 * sessions (a CLI the user ran standalone). Closed botmux sessions remain
 * resumable via their own session-closed cards.
 */
export function collectBotmuxSessionIdentities(dataDir: string = config.session.dataDir): Set<string> {
  const ids = new Set<string>();
  const add = (s: Session | undefined) => {
    if (!s) return;
    if (s.sessionId) ids.add(s.sessionId);
    if (s.cliSessionId) ids.add(s.cliSessionId);
  };
  // In-memory first (freshest — covers ids not yet flushed to disk).
  load();
  for (const s of sessions.values()) add(s);
  // Then every bot's persisted store (other daemons own their own stores).
  let refs: StoreFileRef[];
  try {
    refs = listStoreRefs(dataDir);
  } catch { return ids; /* missing dir → in-memory only */ }
  for (const ref of refs) {
    try {
      for (const [, s] of readStoreEntries(ref)) add(s);
    } catch (err) {
      if (err instanceof SessionStoreSqliteUnavailableError) throw err;
      continue;
    }
  }
  return ids;
}

// ─── Cross-process offline access ───────────────────────────────────────────
// The only sanctioned ways to touch session rows from OUTSIDE the owning
// daemon process (agent-facing CLI subcommands, caller-identity proofs).
// Cross-process readers only open SQLite stores. A leftover
// `sessions-<appId>.json` without a `.db` is `unmigrated` (existence only).

export type SessionsSnapshot = Map<string, Session> & { unmigratedAppIds: string[] };

function emptySnapshot(unmigratedAppIds: string[]): SessionsSnapshot {
  const out = new Map<string, Session>() as SessionsSnapshot;
  out.unmigratedAppIds = unmigratedAppIds;
  return out;
}

/**
 * Read-only snapshot of every session row across all per-bot SQLite stores.
 * A row missing `larkAppId` gets it stamped from its store's directory name so
 * a later offline mutation resolves the owning store. The same sessionId in
 * two stores has no defined winner here — cross-store duplicates are the job
 * of `readSessionRowCopiesAcrossStores`. Deliberately lock-free: WAL
 * transactions keep each store self-consistent.
 */
export function loadAllSessionsSnapshot(options: {
  dataDir?: string;
  /** Per-bot fallback when the data dir cannot be enumerated (the CLI file
   *  sandbox exposes this bot's own store but NOT a listing of data/). */
  fallbackAppId?: string;
  /** When given, only these app ids (plus `fallbackAppId`) can be reported as
   *  `unmigrated`. A leftover JSON of a bot that no longer exists is abandoned
   *  data, not a pending migration — see `services/known-bot-app-ids.ts`. */
  knownAppIds?: ReadonlySet<string>;
} = {}): SessionsSnapshot {
  const dataDir = options.dataDir ?? config.session.dataDir;
  const out = emptySnapshot([]);
  const onlyKnown = (ids: string[]): string[] => options.knownAppIds
    ? ids.filter(id => options.knownAppIds!.has(id) || id === options.fallbackAppId)
    : ids;
  const readInto = (ref: StoreFileRef | undefined): void => {
    if (!ref) return;
    let entries: [string, Session][];
    try {
      entries = readStoreEntries(ref);
    } catch (err) {
      if (err instanceof SessionStoreSqliteUnavailableError) throw err;
      return; /* absent or corrupt store → skip */
    }
    for (const [, value] of entries) {
      const session = value as Session;
      if (!session || typeof session !== 'object' || !session.sessionId) continue;
      repairMissingChatScope(session);
      if (!session.larkAppId) session.larkAppId = ref.appId;
      out.set(session.sessionId, session);
    }
  };
  let refs: StoreFileRef[];
  try {
    refs = listStoreRefs(dataDir);
    out.unmigratedAppIds = onlyKnown(listUnmigratedAppIds(dataDir));
  } catch {
    if (options.fallbackAppId) {
      readInto(resolveStoreFile(options.fallbackAppId, dataDir));
      out.unmigratedAppIds =
        classifyStorePresence(options.fallbackAppId, dataDir) === 'unmigrated'
          ? [options.fallbackAppId]
          : [];
    }
    return out;
  }
  for (const ref of refs) readInto(ref);
  return out;
}

/** Destructive lifecycle discovery must account for every store, including
 * corrupt stores and duplicate owners. Unlike the display snapshot this does
 * not skip errors or collapse two copies of the same session id. Pure reader. */
export function loadAllSessionsStrict(dataDir = config.session.dataDir): Session[] {
  // Display readers may omit unmigrated stores; destructive discovery cannot.
  // Probe existence only, preserving the SQLite-only cross-process contract.
  const refs = listStoreRefs(dataDir, { strict: true });
  const unmigrated = listUnmigratedAppIds(dataDir, { strict: true });
  if (unmigrated.length) {
    throw new SessionStoreUnmigratedError(`Unmigrated session stores: ${unmigrated.join(', ')}`);
  }
  // The shared legacy projection has no authoritative owner index. Require
  // explicit migration/removal before claiming complete discovery coverage.
  if (existsSync(join(dataDir, 'sessions.json'))) {
    throw new SessionStoreUnmigratedError('Legacy session store prevents complete workspace discovery');
  }
  const result: Session[] = [];
  for (const ref of refs) {
    for (const [key, raw] of readStoreEntries(ref, true)) {
      const session = raw as Session;
      if (!session || typeof session !== 'object' || Array.isArray(session)
          || session.sessionId !== key || !['active', 'closed'].includes(session.status)) {
        throw new Error(`Invalid session identity in ${ref.path}`);
      }
      if (ref.appId && session.larkAppId && session.larkAppId !== ref.appId) {
        throw new Error(`Session owner mismatch in ${ref.path}`);
      }
      result.push({ ...session, larkAppId: ref.appId ?? session.larkAppId });
    }
  }
  return result;
}

/**
 * Session ids of every ACTIVE row in every per-bot SQLite store under
 * `dataDir`, closed rows excluded. This is the protection set for sweeps over
 * trees that every bot on the machine shares (sandbox trees, session scratch):
 * all daemons run on one dataDir, so a suspended session of ANOTHER bot is as
 * live as one of ours. Reads only the indexed `status` column.
 *
 * Fail-closed for destructive callers: an unlistable store dir, any unreadable
 * store, or a not-yet-imported `sessions-<appId>.json` of a bot that still
 * exists THROWS — the caller must skip its round rather than treat a partial
 * set as complete. A leftover JSON of a bot removed from this machine is
 * abandoned data (no daemon will ever import or serve it), see
 * `services/known-bot-app-ids.ts`; the shared pre-1.13 `sessions.json` is only a
 * first-import rescue source and never held rows a daemon serves.
 */
export function listActiveSessionIdsAcrossStores(
  dataDir: string = config.session.dataDir,
  opts: { knownAppIds?: () => ReadonlySet<string> } = {},
): Set<string> {
  const refs = listStoreRefs(dataDir, { strict: true });
  const unmigrated = listUnmigratedAppIds(dataDir, { strict: true });
  if (unmigrated.length > 0) {
    const known = (opts.knownAppIds ?? (() => knownBotAppIds({ dataDir, strict: true })))();
    const pending = unmigrated.filter(appId => known.has(appId));
    if (pending.length > 0) {
      throw new SessionStoreUnmigratedError(`Unmigrated session stores: ${pending.join(', ')}`);
    }
  }
  const ids = new Set<string>();
  for (const ref of refs) {
    const db = openDbForRead(ref.path);
    try {
      const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
        .map(table => table.name));
      if (!tables.has('sessions') && isContractOnlyDatabase(db)) {
        const known = (opts.knownAppIds ?? (() => knownBotAppIds({ dataDir, strict: true })))();
        // Contract-store probes can leave their namespace under session-stores.
        // Only an unregistered, positively recognized non-session store is
        // absent from the inventory. A configured bot's missing table still
        // fails closed, as do corrupt or unknown database formats.
        if (!known.has(ref.appId)) continue;
      }
      const rows = db.prepare("SELECT session_id FROM sessions WHERE status = 'active'").all() as { session_id: string }[];
      for (const r of rows) ids.add(r.session_id);
    } finally {
      db.close();
    }
  }
  return ids;
}

/**
 * Unlocked point-read of one row straight from disk, bypassing this process's
 * in-memory cache. Atomic publication keeps each store self-consistent, so
 * this never blocks on (or throws from) the store lock — safe on hot paths
 * that only need a freshness hint.
 */
export function readSessionRowFromDisk(
  sessionId: string,
  larkAppId: string,
  dataDir: string = config.session.dataDir,
): Session | undefined {
  const ref = resolveStoreFile(larkAppId, dataDir);
  if (!ref) return undefined;
  try {
    return readStoreRowByKey(ref, sessionId);
  } catch (err) {
    if (err instanceof SessionStoreSqliteUnavailableError) throw err;
    return undefined;
  }
}

/**
 * Fail-closed identity scan: every SQLite store's copy of one session row.
 * An unlistable data dir THROWS. A corrupt individual store increments
 * `unreadableStores` and is skipped so an unrelated bot's bad file can
 * neither block nor impersonate a valid record.
 */
export function readSessionRowCopiesAcrossStores(
  sessionId: string,
  dataDir: string = config.session.dataDir,
): { matches: Session[]; unreadableStores: number } {
  const refs = listStoreRefs(dataDir, { strict: true });
  const matches: Session[] = [];
  let unreadableStores = 0;
  for (const ref of refs) {
    let session: Session | undefined;
    try {
      session = readStoreRowByKey(ref, sessionId);
    } catch (err) {
      if (err instanceof SessionStoreSqliteUnavailableError) throw err;
      unreadableStores++;
      continue;
    }
    if (!session || typeof session !== 'object' || Array.isArray(session)) continue;
    if (session.sessionId !== sessionId) continue;
    matches.push(session);
  }
  return { matches, unreadableStores };
}

// ─── Temporary host activation (daemon absent) ──────────────────────────────
//
// A process that owns no store may still act on one exact row while no daemon
// holds it. The activation is ONE exclusive SQLite `BEGIN IMMEDIATE` inside
// which ownership is judged, the FRESH row is read, the shared command apply
// runs, and the row is published.
//
// Ownership: a live lease (TTL or live ownerPid) yields `owned{lease}`.
// Without one, `probeHolder` (fresh descriptor) still refuses — it never
// permits a write. Probe once, before `openDbForOwnStore`, so a v3.18.x
// store is not given an occupancy table just to be rejected. Inside the
// write transaction the lease is re-read (race); the probe is not repeated.
//
// No lease row is written by the temporary host.

/** Why the activation yielded without touching the row. */
export type UnownedRowBlocked =
  | { outcome: 'owned'; heldBy: HolderReason }
  | { outcome: 'missing' }
  | { outcome: 'unmigrated' }
  | { outcome: 'contended' };

export type UnownedRowRead =
  | { outcome: 'ok'; row: Session }
  | UnownedRowBlocked;

export type UnownedRowApply =
  | { outcome: 'applied'; row: Session; released: SessionRowReleased }
  | { outcome: 'noop'; row: Session }
  | { outcome: 'refused'; reason: SessionRowRefusal | 'row_changed'; row: Session }
  | UnownedRowBlocked;

type UnownedRowOptions = {
  dataDir?: string;
  probeHolder?: () => HolderReason | undefined;
};

/** One step over the fresh row: whether to publish it, and what to report. */
/** `db` is the open BEGIN IMMEDIATE handle: a step may read or write other
 *  tables of the same store, and those writes commit or roll back with the row. */
type UnownedRowStep<T> = (current: Session, db: SqliteDatabaseLike) => { publish: boolean; result: T };

function owned(heldBy: HolderReason): UnownedRowBlocked {
  return { outcome: 'owned', heldBy };
}

function runUnownedRowTxn<T>(
  target: { sessionId: string; larkAppId: string },
  options: UnownedRowOptions,
  step: UnownedRowStep<T>,
): T | UnownedRowBlocked {
  return withChatSessionCreationTransactionSync(() => runUnownedRowTxnWithFence(target, options, step));
}

function runUnownedRowTxnWithFence<T>(
  target: { sessionId: string; larkAppId: string },
  options: UnownedRowOptions,
  step: UnownedRowStep<T>,
): T | UnownedRowBlocked {
  const dataDir = options.dataDir ?? config.session.dataDir;
  const presence = classifyStorePresence(target.larkAppId, dataDir);
  if (presence === 'unmigrated') return { outcome: 'unmigrated' };
  if (presence === 'absent') return { outcome: 'missing' };

  const dbPath = storeDbPath(target.larkAppId, dataDir);
  let lease: OccupancyLease | undefined;
  let hasContract = false;
  try {
    const readDb = openDbForRead(dbPath);
    try { lease = readOccupancyInTxn(readDb); hasContract = !!readDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='contracts'").get(); }
    finally { readDb.close(); }
  } catch (err) {
    if (isTransientStoreContentionError(err)) return { outcome: 'contended' };
    return owned('store_unreadable');
  }

  const held = holderFromLease(lease, Date.now()) ?? options.probeHolder?.();
  if (held) return owned(held);

  let db: SqliteDatabaseLike | undefined;
  let inTxn = false;
  const contract = hasContract ? sessionContractStore(dataDir, target.larkAppId) : undefined;
  try {
    testOnlyBeforeUnownedRowBegin?.(target);
    db = openDbForOwnStore(dbPath);
    db.exec('BEGIN IMMEDIATE');
    inTxn = true;
    const leaseInTxn = readOccupancyInTxn(db);
    const raced = holderFromLease(leaseInTxn, Date.now());
    if (raced) return owned(raced);
    const hit = db.prepare('SELECT row FROM sessions WHERE session_id = ?')
      .get(target.sessionId) as { row: string } | undefined;
    if (!hit) return { outcome: 'missing' };
    const current = parseSessionRow(hit.row);
    const previousStatus = current.status;
    const previousChatId = current.chatId;
    const { publish, result } = step(current, db);
    if (!publish) return result;
    const write = () => {
      const persist = () => db!.prepare('UPDATE sessions SET status = ?, row = ? WHERE session_id = ?')
        .run(sessionStatusText(current), JSON.stringify(current), target.sessionId);
      if (current.status === 'active' && (previousStatus !== 'active' || previousChatId !== current.chatId)) {
        withChatSessionCreationFenceSync(dataDir, current.chatId, sqliteTransactionIsOpen(db!), persist);
        return;
      }
      persist();
    };
    if (contract && current.status !== previousStatus) contract.usingDatabase(db, () => {
      const ref = { appId: target.larkAppId, sessionId: target.sessionId };
      contract.ensure(ref, { closed: previousStatus === 'closed' });
      const { operation } = contract.beginOperation(ref, current.status === 'closed' ? 'close' : 'resume');
      contract.apply(ref, { type: 'control_started', operationId: operation.operationId });
      write();
      contract.apply(ref, { type: 'control_result', operationId: operation.operationId, phase: 'confirmed' });
      const updated = db!.prepare('SELECT row FROM sessions WHERE session_id=?').get(target.sessionId) as { row: string };
      Object.assign(current, JSON.parse(updated.row));
    });
    else write();
    db.exec('COMMIT');
    inTxn = false;
    return result;
  } catch (err) {
    if (isTransientStoreContentionError(err)) return { outcome: 'contended' };
    if (err instanceof SessionStoreSqliteUnavailableError) return owned('store_unreadable');
    throw err;
  } finally {
    if (inTxn) { try { db?.exec('ROLLBACK'); } catch { /* txn already gone */ } }
    try { db?.close(); } catch { /* already closed */ }
  }
}

function sessionRowIsAdopted(row: Session): boolean {
  return !!row.adoptedFrom && typeof row.adoptedFrom === 'object';
}

/**
 * Exclusion-ordered fresh read of one exact row while no daemon holds its
 * store. This is an ownership check that happens not to write, not a plain
 * point-read: it yields `owned` under exactly the rules of the apply below,
 * so a multi-step host command (abandon: stop the worker, destroy the
 * backing, close) can re-judge ownership before each irreversible step.
 */
/**
 * Run a host-defined step over the FRESH row of its owning per-bot store with
 * the same exclusion as {@link applySessionCommandUnowned}: refused while a
 * daemon lease or fresh descriptor holds the store, and the lease re-read
 * inside BEGIN IMMEDIATE, so a daemon load (which claims its lease in its own
 * BEGIN IMMEDIATE) either commits before this step and makes it refuse, or
 * waits until this step commits and then loads the published row.
 */
export function runSessionRowStepUnowned<T>(
  target: { sessionId: string; larkAppId: string },
  options: UnownedRowOptions,
  step: UnownedRowStep<T>,
): T | UnownedRowBlocked {
  return runUnownedRowTxn<T>(target, options, step);
}

/**
 * Read one row without bootstrapping or writing anything: no schema creation,
 * no lease claim, no transaction. For read-only host inspections (`check`),
 * which must leave an old store exactly as found.
 */
export function readSessionRowSnapshot(
  target: { sessionId: string; larkAppId: string },
  dataDir: string,
): { outcome: 'ok'; row: Session } | { outcome: 'missing' | 'unmigrated' } {
  const presence = classifyStorePresence(target.larkAppId, dataDir);
  if (presence === 'unmigrated') return { outcome: 'unmigrated' };
  if (presence === 'absent') return { outcome: 'missing' };
  const db = openDbForRead(storeDbPath(target.larkAppId, dataDir));
  try {
    const hit = db.prepare('SELECT row FROM sessions WHERE session_id = ?').get(target.sessionId) as { row: string } | undefined;
    return hit ? { outcome: 'ok', row: parseSessionRow(hit.row) } : { outcome: 'missing' };
  } catch (err) {
    if (/no such table/i.test(err instanceof Error ? err.message : String(err))) return { outcome: 'missing' };
    throw err;
  } finally {
    db.close();
  }
}

let testOnlyBeforeUnownedRowBegin: ((target: { sessionId: string; larkAppId: string }) => void) | undefined;
/** Runs after the pre-transaction holder probe and before BEGIN IMMEDIATE. */
export function __testOnly_setBeforeUnownedRowBegin(
  hook: ((target: { sessionId: string; larkAppId: string }) => void) | undefined,
): void {
  testOnlyBeforeUnownedRowBegin = hook;
}

export function readSessionRowUnowned(
  target: { sessionId: string; larkAppId: string },
  options: UnownedRowOptions = {},
): UnownedRowRead {
  return runUnownedRowTxn(target, options, current => ({
    publish: false,
    result: { outcome: 'ok' as const, row: current },
  }));
}

/**
 * Apply one host command to the FRESH row of its owning per-bot store while
 * no daemon holds it, and publish the result. The caller's snapshot is never
 * written back. The target names the owning store (`larkAppId` is required);
 * a caller-observed row without one is rejected by the caller, not here.
 *
 * `expectAdopted` is a fail-closed precondition for multi-step host commands:
 * the row must still be (non-)adopted exactly as the caller last read it,
 * otherwise the step is `refused` with `row_changed`.
 */
export function applySessionCommandUnowned(
  target: { sessionId: string; larkAppId: string },
  command: HostSessionCommand,
  options: UnownedRowOptions & { expectAdopted?: boolean } = {},
): UnownedRowApply {
  return runUnownedRowTxn<UnownedRowApply>(target, options, current => {
    if (options.expectAdopted !== undefined && sessionRowIsAdopted(current) !== options.expectAdopted) {
      return { publish: false, result: { outcome: 'refused', reason: 'row_changed', row: current } };
    }
    const applied = applySessionRowCommand(current, command, { now: new Date() });
    if (applied.outcome === 'applied') {
      // A host-side close only ever comes from a human `botmux delete` while the
      // owning daemon is unreachable (session-command-host boundary). Record that
      // human intent exactly like the daemon IPC close route's userClosed stamp,
      // so topic continuity starts a fresh session instead of auto-resuming this
      // row. Host `prune` is ledger cleanup, not a human close, and stays out.
      if (command.type === 'close' && !current.userClosedAt) {
        current.userClosedAt = new Date().toISOString();
      }
      return { publish: true, result: { outcome: 'applied', row: current, released: applied.released } };
    }
    return { publish: false, result: { ...applied, row: current } };
  });
}

function findActiveSessionsMatching(
  predicate: (s: Session) => boolean,
  hint?: { rootMessageId?: string; chatScopeChatId?: string; threadScopeChatId?: string },
): Session[] {
  load();
  const matches: Session[] = [];
  for (const s of sessions.values()) {
    if (predicate(s) && s.status === 'active') matches.push(s);
  }
  const dataDir = config.session.dataDir;
  let refs: StoreFileRef[];
  try {
    refs = listStoreRefs(dataDir);
  } catch { return matches; }
  for (const ref of refs) {
    if (ref.appId === currentAppId) continue;
    try {
      for (const s of readStoreActiveRows(ref, hint)) {
        if (predicate(s) && s.status === 'active') matches.push(s);
      }
    } catch (err) {
      if (err instanceof SessionStoreSqliteUnavailableError) throw err;
      continue;
    }
  }
  return matches;
}
