/**
 * Host-only authority store for scheduled tasks.
 *
 * `schedules.json` remains a user-facing projection.  Once an app has been
 * enrolled here, this SQLite database is the only source of runnable task
 * definitions and mutable run state.  This prevents a sandbox that can update
 * its own projection from manufacturing, re-enabling or replaying authority.
 */
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { ScheduledTask } from '../types.js';
import type { TriggerUserAuthTool } from './trigger-user-auth.js';
import { computeInputHash } from '../utils/canonical-input-hash.js';
import { canonicalScheduleInput } from './schedule-store.js';
import { normalizeScheduleResultDelivery } from '../core/schedule-result-targets.js';
import { absorbLegacyFailureStats } from './schedule-until-done.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import { backgroundAuthorityKey, backgroundPeerBelongsToJob, type BackgroundExecutionRegistration } from '../core/background-execution-policy.js';
import { isManualScheduledTurn } from '../core/scheduled-turn-provenance.js';
import { cleanupBackgroundJobHome } from './bytedcli-home.js';
import { isAutoCompletedSchedule } from './schedule-until-done.js';
import { scheduledTaskRunAs } from '../core/schedule-run-as.js';
import { isTalkerScheduledTask } from '../core/schedule-talker.js';
import { isSchedulePersonalRunAuthorizationRevision, schedulePersonalRunAuthorizationTaskKey, type SchedulePersonalRunAuthorizationSnapshot,
  type SchedulePersonalRunAuthorizationUpdate, type SchedulePersonalRunActor } from '../core/schedule-personal-run-authorization.js';
import { reserveManagedDirectories } from './managed-directory-retention.js';
import { assertScheduleTaskGeneration } from '../core/schedule-task-generation.js';

export type ScheduleAuthorityKind = 'legacy' | 'direct' | 'delegated';
export type ScheduleAuthorityState = 'active' | 'paused' | 'completed' | 'revoked';
export type ScheduleRuntimeRootRepairProvenance = 'authority' | 'json-import';
export type ScheduleRuntimeRootTransitionReason = 'task-materialize' | 'follow-active';

export interface ScheduleRuntimeRootTransition {
  reason: ScheduleRuntimeRootTransitionReason;
  state: 'pending' | 'awaiting-session';
  awaitSession: boolean;
  beforeRootMessageId?: string;
  afterRootMessageId: string;
  beforeCanonicalInputHash: string;
  afterCanonicalInputHash: string;
  taskCreatedAt: string;
  preconditionRef?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PendingScheduleRuntimeRootTransition {
  transition: ScheduleRuntimeRootTransition;
  beforeTask: ScheduledTask;
  afterTask: ScheduledTask;
}

export interface DelegatedScheduleControl {
  openId: string;
  unionId: string;
  credentialOpenId?: string;
  runScopes?: readonly TriggerUserAuthTool[];
  selfManage?: boolean;
}

export interface ScheduleAuthorityRecord {
  kind: ScheduleAuthorityKind;
  state: ScheduleAuthorityState;
  task: ScheduledTask;
  controlOpenId?: string;
  controlUnionId?: string;
  credentialOpenId?: string;
  /** A new consent generation cannot revive an older in-flight request. */
  personalRunAuthorizationRevision?: string;
  /** Raw persisted grant state, kept separate from the derived runnable scopes
   * so legacy ineligible rows still expose a revocation path. */
  personalRunAuthorizationStoredEnabled?: boolean;
  runScopes: readonly TriggerUserAuthTool[];
  selfManage: boolean;
  grantId?: string;
  requestHash?: string;
  sourceMessageId?: string;
  sourceSessionId?: string;
  targetTurnId?: string;
  targetGeneration?: number;
  /** Durable origin of the authority row. Optional only for structural test
   * fixtures; real SQLite reads always populate it. JSON imports must never
   * acquire the legacy-authoritative root-repair privilege on a later boot. */
  runtimeRootRepairProvenance?: ScheduleRuntimeRootRepairProvenance;
}

/** Why a scheduled run found no usable identity (claim card wording). */
export type ScheduleIdentityGapReason = 'no_creator' | 'creator_revoked' | 'claimant_revoked' | 'hosted_unregistered';

/** The single claim card kept per task (see core/schedule-identity-claim). */
export interface ScheduleClaimCardRecord {
  appId: string;
  taskId: string;
  messageId: string;
  chatId: string;
  /** `pending` = still asking for a claimant; `claimed` = last rendered with a
   *  claimant; `resolved` = the creator regained access before anyone claimed.
   *  Only a pending card is refreshed in place on later fires. */
  status: 'pending' | 'claimed' | 'resolved';
  reason?: ScheduleIdentityGapReason;
  /** Scheduled turn that last refreshed the card: a re-publication of the same
   *  turn (restore, identity-model replay) must not count as another fire. */
  lastTurnId?: string;
  lastFiredAt?: string;
  createdAt: string;
  updatedAt: string;
}

const CLAIM_CARD_REASONS: readonly ScheduleIdentityGapReason[] = ['no_creator', 'creator_revoked', 'claimant_revoked', 'hosted_unregistered'];

export type CommitDelegatedScheduleResult =
  | { ok: true; task: ScheduledTask; replay: boolean }
  | { ok: false; error: 'grant_conflict' | 'grant_task_limit' | 'task_id_conflict' };

export const scheduleAuthorityDbPath = (dataDir: string): string =>
  join(dataDir, 'schedule-authority.sqlite');

let beforeCommitTestHook: (() => void) | undefined;
export function __setScheduleAuthorityBeforeCommitTestHook(hook?: () => void): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('schedule authority hook is test-only');
  beforeCommitTestHook = hook;
}

function taskHash(task: ScheduledTask): string {
  return computeInputHash(canonicalScheduleInput(task));
}

function stateFor(task: ScheduledTask): ScheduleAuthorityState {
  if (!task.enabled) return task.disabledReason === 'once_completed' ? 'completed' : 'paused';
  return 'active';
}

function parseTask(raw: unknown, expectedAppId?: string): ScheduledTask {
  if (typeof raw !== 'string') throw new Error('schedule_authority_corrupt_task');
  let task: ScheduledTask;
  try { task = JSON.parse(raw) as ScheduledTask; }
  catch { throw new Error('schedule_authority_corrupt_task'); }
  if (!task || typeof task !== 'object' || typeof task.id !== 'string'
    || typeof task.chatId !== 'string'
    || (task.larkAppId !== undefined && typeof task.larkAppId !== 'string')) {
    throw new Error('schedule_authority_corrupt_task');
  }
  if (expectedAppId && task.larkAppId !== undefined && task.larkAppId !== expectedAppId) {
    throw new Error('schedule_authority_app_mismatch');
  }
  // #2334 persisted the failure counter top-level in task_json; the ledger is
  // the only counter now. Absorb on read (max wins, idempotent) so an upgrade
  // never resets an in-flight streak; the next settlement persists the folded
  // ledger back. `failureAlertSent` stays top-level (still the admin watermark).
  const legacyRaw = task as ScheduledTask & { consecutiveFailures?: unknown };
  const runStats = absorbLegacyFailureStats(task.runStats, legacyRaw.consecutiveFailures);
  if (runStats) {
    delete legacyRaw.consecutiveFailures;
    task = { ...task, runStats };
  }
  return task;
}

const AUTHORITY_TASK_COLUMNS = [
  'schema_version', 'app_id', 'task_id', 'kind', 'state', 'task_json', 'canonical_hash',
  'root_repair_provenance', 'control_open_id', 'control_union_id', 'credential_open_id', 'run_scopes_json',
  'self_manage', 'grant_id', 'request_hash', 'source_message_id', 'source_session_id',
  'target_turn_id', 'target_generation', 'created_at', 'updated_at',
] as const;

function createAuthorityTasksTableSql(tableName: string, ifNotExists = false): string {
  return `
    CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName} (
      schema_version INTEGER NOT NULL CHECK(schema_version = 1),
      app_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('legacy','direct','delegated')),
      state TEXT NOT NULL CHECK(state IN ('active','paused','completed','revoked')),
      task_json TEXT NOT NULL,
      canonical_hash TEXT NOT NULL,
      root_repair_provenance TEXT NOT NULL DEFAULT 'authority'
        CHECK(root_repair_provenance IN ('authority','json-import')),
      control_open_id TEXT,
      control_union_id TEXT,
      credential_open_id TEXT,
      run_scopes_json TEXT NOT NULL DEFAULT '[]',
      self_manage INTEGER NOT NULL DEFAULT 0 CHECK(self_manage IN (0,1)),
      grant_id TEXT,
      request_hash TEXT,
      source_message_id TEXT,
      source_session_id TEXT,
      target_turn_id TEXT,
      target_generation INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, task_id),
      UNIQUE (grant_id, request_hash)
    );
  `;
}

function authorityTasksTableSql(db: DatabaseSyncLike): string {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedule_authority_tasks'
  `).get() as { sql?: unknown } | undefined;
  if (typeof row?.sql !== 'string') throw new Error('schedule_authority_schema_missing');
  return row.sql;
}

function hasLegacySingleGrantUnique(db: DatabaseSyncLike): boolean {
  const normalized = authorityTasksTableSql(db).replace(/\s+/g, ' ').toLowerCase();
  return /unique\s*\(\s*grant_id\s*\)/.test(normalized);
}

/** SQLite cannot ALTER a table-level UNIQUE constraint. Early builds used
 * UNIQUE(grant_id), which makes a live turn's second distinct request fail.
 * Called inside the schema transaction, after additive columns are backfilled. */
function migrateLegacyGrantUnique(db: DatabaseSyncLike): void {
  if (!hasLegacySingleGrantUnique(db)) return;
  const replacement = 'schedule_authority_tasks_grant_v2';
  const columns = AUTHORITY_TASK_COLUMNS.join(', ');
  const occupied = db.prepare(`
    SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?
  `).get(replacement);
  if (occupied) throw new Error('schedule_authority_migration_table_conflict');
  db.exec(createAuthorityTasksTableSql(replacement));
  db.exec(`INSERT INTO ${replacement} (${columns}) SELECT ${columns} FROM schedule_authority_tasks;`);
  db.exec('DROP TABLE schedule_authority_tasks;');
  db.exec(`ALTER TABLE ${replacement} RENAME TO schedule_authority_tasks;`);
}

function createRuntimeRootTransitionsTableSql(tableName: string, ifNotExists = false): string {
  return `
    CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName} (
      app_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('task-materialize','follow-active')),
      state TEXT NOT NULL CHECK(state IN ('pending','awaiting-session')),
      await_session INTEGER NOT NULL DEFAULT 0 CHECK(await_session IN (0,1)),
      before_root TEXT,
      after_root TEXT NOT NULL,
      before_canonical_hash TEXT NOT NULL,
      after_canonical_hash TEXT NOT NULL,
      task_created_at TEXT NOT NULL,
      precondition_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, task_id)
    );
  `;
}

/** Rebuild the pending-only v1 transition table. ADD COLUMN alone cannot relax
 * its CHECK(state='pending'), and every gate reads await_session. Old rows are
 * deliberately replayed from pending with no session-wait privilege. */
function migrateRuntimeRootTransitions(db: DatabaseSyncLike): void {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedule_runtime_root_transitions'
  `).get() as { sql?: unknown } | undefined;
  if (!row) {
    db.exec(createRuntimeRootTransitionsTableSql('schedule_runtime_root_transitions', true));
    return;
  }
  if (typeof row.sql !== 'string') throw new Error('schedule_runtime_root_transition_schema_missing');
  const columns = new Set((db.prepare('PRAGMA table_info(schedule_runtime_root_transitions)').all() as Array<{
    name?: unknown;
  }>).flatMap(column => typeof column.name === 'string' ? [column.name] : []));
  if (columns.has('await_session') && row.sql.includes("'awaiting-session'")) return;

  const replacement = 'schedule_runtime_root_transitions_v2';
  const occupied = db.prepare(`
    SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?
  `).get(replacement);
  if (occupied) throw new Error('schedule_runtime_root_transition_migration_conflict');
  db.exec(createRuntimeRootTransitionsTableSql(replacement));
  db.exec(`
    INSERT INTO ${replacement}
      (app_id, task_id, reason, state, await_session, before_root, after_root,
       before_canonical_hash, after_canonical_hash, task_created_at,
       precondition_ref, created_at, updated_at)
    SELECT app_id, task_id, reason, 'pending', 0, before_root, after_root,
           before_canonical_hash, after_canonical_hash, task_created_at,
           precondition_ref, created_at, updated_at
    FROM schedule_runtime_root_transitions;
  `);
  db.exec('DROP TABLE schedule_runtime_root_transitions;');
  db.exec(`ALTER TABLE ${replacement} RENAME TO schedule_runtime_root_transitions;`);
}


const SQLITE_COMPANION_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;

function lstatIfExists(targetPath: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

function assertNotSymlinkFile(filePath: string): ReturnType<typeof lstatSync> | undefined {
  const stat = lstatIfExists(filePath);
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) throw new Error('schedule_authority_symlink_forbidden');
  if (!stat.isFile()) throw new Error('schedule_authority_invalid_path');
  return stat;
}

function prepareAuthorityDirectoryAndPaths(dbPath: string): void {
  const dir = dirname(dbPath);
  const existingDir = lstatIfExists(dir);
  if (existingDir) {
    if (existingDir.isSymbolicLink()) throw new Error('schedule_authority_symlink_forbidden');
    if (!existingDir.isDirectory()) throw new Error('schedule_authority_invalid_path');
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const verifiedDir = lstatSync(dir);
  if (verifiedDir.isSymbolicLink()) throw new Error('schedule_authority_symlink_forbidden');
  if (!verifiedDir.isDirectory()) throw new Error('schedule_authority_invalid_path');
  chmodSync(dir, 0o700);
  for (const suffix of SQLITE_COMPANION_SUFFIXES) {
    assertNotSymlinkFile(`${dbPath}${suffix}`);
  }
}

function tightenAuthorityDatabasePermissions(dbPath: string): void {
  for (const suffix of SQLITE_COMPANION_SUFFIXES) {
    const candidate = `${dbPath}${suffix}`;
    if (assertNotSymlinkFile(candidate)) {
      chmodSync(candidate, 0o600);
    }
  }
}

function validateRunScopes(runScopes: unknown): TriggerUserAuthTool[] {
  if (!Array.isArray(runScopes)
    || runScopes.some(scope => scope !== 'bytedcli')
    || new Set(runScopes).size !== runScopes.length) {
    throw new Error('schedule_authority_run_scopes_unsupported');
  }
  return runScopes as TriggerUserAuthTool[];
}

function parseBackgroundExecution(raw: unknown): BackgroundExecutionRegistration {
  if (typeof raw !== 'string') throw new Error('background_registration_corrupt');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error('background_registration_corrupt'); }
  const job = parsed as Partial<BackgroundExecutionRegistration> | null;
  if (!job || typeof job !== 'object'
    || typeof job.id !== 'string' || !job.id
    || typeof job.appId !== 'string' || !job.appId
    || typeof job.sessionId !== 'string' || !job.sessionId
    || typeof job.taskId !== 'string' || !job.taskId
    || typeof job.bootId !== 'string' || !job.bootId
    || !job.root || typeof job.root !== 'object'
    || !Number.isSafeInteger(job.root.pid) || job.root.pid <= 1
    || typeof job.root.procStart !== 'string' || !job.root.procStart
    || typeof job.expiresAt !== 'number' || !Number.isFinite(job.expiresAt)) {
    throw new Error('background_registration_corrupt');
  }
  return job as BackgroundExecutionRegistration;
}

function cleanupBackgroundJobHomes(ids: readonly string[]): void {
  for (const id of ids) {
    try {
      cleanupBackgroundJobHome(id);
    } catch {
      // Best-effort cleanup after durable DB commit; never abort remaining homes or mask the commit.
    }
  }
}

export class ScheduleAuthorityStore {
  private constructor(private readonly db: DatabaseSyncLike) {}

  static open(dataDir: string): ScheduleAuthorityStore {
    if (typeof dataDir !== 'string' || !dataDir.trim()) {
      throw new Error('schedule_authority_invalid_path');
    }
    const path = scheduleAuthorityDbPath(dataDir);
    prepareAuthorityDirectoryAndPaths(path);
    const db = openDatabaseSyncOrThrow(path);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      // Inspect and migrate under the same write lock. Otherwise parallel
      // openers can both observe a missing column and attempt the same ALTER.
      db.exec('BEGIN IMMEDIATE;');
      db.exec(`CREATE TABLE IF NOT EXISTS schedule_background_executions (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, session_id TEXT NOT NULL,
        task_id TEXT NOT NULL, registration_json TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS background_execution_session
        ON schedule_background_executions(app_id, session_id);`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_authority_apps (
          app_id TEXT PRIMARY KEY,
          initialized_at TEXT NOT NULL
        );
      ` + createAuthorityTasksTableSql('schedule_authority_tasks', true));
      db.exec(`CREATE TABLE IF NOT EXISTS schedule_personal_run_authorizations (
        app_id TEXT NOT NULL, task_id TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision TEXT NOT NULL,
        actor_open_id TEXT NOT NULL, actor_union_id TEXT NOT NULL,
        task_key TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (app_id, task_id)
      );
      CREATE TABLE IF NOT EXISTS schedule_personal_run_authorization_audit (
        revision TEXT PRIMARY KEY, app_id TEXT NOT NULL, task_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('grant','revoke','invalidate')),
        operator_union_id TEXT, task_key TEXT NOT NULL, created_at TEXT NOT NULL
      );`);
      const columns = new Set((db.prepare('PRAGMA table_info(schedule_authority_tasks)').all() as Array<{
        name?: unknown;
      }>).flatMap(row => typeof row.name === 'string' ? [row.name] : []));
      if (!columns.has('credential_open_id')) {
        db.exec('ALTER TABLE schedule_authority_tasks ADD COLUMN credential_open_id TEXT;');
      }
      if (!columns.has('self_manage')) {
        db.exec('ALTER TABLE schedule_authority_tasks ADD COLUMN self_manage INTEGER NOT NULL DEFAULT 0;');
      }
      if (!columns.has('root_repair_provenance')) {
        // The additive default only describes NEW direct/delegated rows. Every
        // pre-existing legacy row originally crossed the JSON trust boundary,
        // including one imported by an older build, so it must not inherit the
        // forward-repair privilege merely because this column was absent.
        db.exec(`ALTER TABLE schedule_authority_tasks ADD COLUMN root_repair_provenance
          TEXT NOT NULL DEFAULT 'authority'
          CHECK(root_repair_provenance IN ('authority','json-import'));`);
      }
      db.exec(`UPDATE schedule_authority_tasks
        SET root_repair_provenance = 'json-import' WHERE kind = 'legacy';`);
      migrateLegacyGrantUnique(db);
      migrateRuntimeRootTransitions(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_identity_claim_cards (
          app_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending','claimed','resolved')),
          reason TEXT,
          last_turn_id TEXT,
          last_fired_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (app_id, task_id)
        );
      `);
      db.exec('COMMIT;');
      tightenAuthorityDatabasePermissions(path);
      return new ScheduleAuthorityStore(db);
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* no transaction or already rolled back */ }
      try { db.close(); } catch { /* preserve the initialization error */ }
      throw error;
    }
  }

  close(): void { this.db.close(); }

  /** One-time trusted migration. Unknown JSON rows after this marker exists are
   * never auto-classified as legacy. */
  initializeApp(appId: string, existing: readonly ScheduledTask[]): void {
    if (this.isInitialized(appId)) return;
    // Validate the complete migration inventory before opening the transaction.
    // In particular, a marker must never be committed for rows that the
    // authoritative read path cannot subsequently parse. Legacy ownerless rows
    // are valid for the primary daemon, but an explicit different app id is not.
    const validated = existing.map(task => parseTask(JSON.stringify(task), appId));
    // Bulk publication of tasks that previously existed only in the JSON
    // projection: register their managed references for the whole commit so a
    // collection begun during startup cannot retire a backfilled version.
    const releaseInit = reserveManagedDirectories(validated);
    try {
      this.db.exec('BEGIN IMMEDIATE;');
      const initialized = this.db.prepare(
        'SELECT 1 AS present FROM schedule_authority_apps WHERE app_id = ?',
      ).get(appId) as { present?: number } | undefined;
      if (!initialized) {
        const now = new Date().toISOString();
        const insert = this.db.prepare(`
          INSERT INTO schedule_authority_tasks
            (schema_version, app_id, task_id, kind, state, task_json, canonical_hash,
             root_repair_provenance, control_open_id, control_union_id, run_scopes_json, created_at, updated_at)
          VALUES (1, ?, ?, 'legacy', ?, ?, ?, 'json-import', ?, ?, '[]', ?, ?)
        `);
        for (const task of validated) {
          insert.run(
            appId, task.id, stateFor(task), JSON.stringify(task), taskHash(task),
            task.ownerOpenId ?? null, task.ownerUnionId ?? null, now, now,
          );
        }
        this.db.prepare(
          'INSERT INTO schedule_authority_apps (app_id, initialized_at) VALUES (?, ?)',
        ).run(appId, now);
      }
      this.db.exec('COMMIT;');
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    } finally {
      releaseInit();
    }
  }

  isInitialized(appId: string): boolean {
    return !!this.db.prepare(
      'SELECT 1 AS present FROM schedule_authority_apps WHERE app_id = ?',
    ).get(appId);
  }

  listTasks(appId: string): ScheduledTask[] {
    return this.listRecords(appId).map(record => record.task);
  }

  listRecords(appId: string): ScheduleAuthorityRecord[] {
    return this.db.prepare(`
      SELECT task_id FROM schedule_authority_tasks
      WHERE app_id = ? AND state != 'revoked' ORDER BY created_at ASC, task_id ASC
    `).all(appId).map(row => this.getRecord(appId, String((row as { task_id: unknown }).task_id))!)
      .filter(Boolean);
  }

  getRecord(appId: string, taskId: string): ScheduleAuthorityRecord | undefined {
    const row = this.db.prepare(`
      SELECT schema_version, kind, state, task_json, canonical_hash, root_repair_provenance,
             control_open_id, control_union_id,
             credential_open_id, run_scopes_json, self_manage, grant_id, request_hash, source_message_id,
             source_session_id, target_turn_id, target_generation
      FROM schedule_authority_tasks WHERE app_id = ? AND task_id = ?
    `).get(appId, taskId) as Record<string, unknown> | undefined;
    if (!row) return;
    if (row.schema_version !== 1) throw new Error('schedule_authority_schema_mismatch');
    let parsedRunScopes: unknown;
    try { parsedRunScopes = JSON.parse(String(row.run_scopes_json)); }
    catch { throw new Error('schedule_authority_run_scopes_corrupt'); }
    const runScopes = validateRunScopes(parsedRunScopes);
    if (row.self_manage !== 0 && row.self_manage !== 1) {
      throw new Error('schedule_authority_self_manage_corrupt');
    }
    if (row.root_repair_provenance !== 'authority' && row.root_repair_provenance !== 'json-import') {
      throw new Error('schedule_authority_root_repair_provenance_corrupt');
    }
    const task = parseTask(row.task_json, appId);
    if (String(row.canonical_hash) !== taskHash(task)) {
      throw new Error('schedule_authority_canonical_mismatch');
    }
    const record: ScheduleAuthorityRecord = {
      kind: row.kind as ScheduleAuthorityKind,
      state: row.state as ScheduleAuthorityState,
      task,
      ...(typeof row.control_open_id === 'string' ? { controlOpenId: row.control_open_id } : {}),
      ...(typeof row.control_union_id === 'string' ? { controlUnionId: row.control_union_id } : {}),
      ...(typeof row.credential_open_id === 'string' ? { credentialOpenId: row.credential_open_id } : {}),
      runScopes: runScopes as TriggerUserAuthTool[],
      selfManage: row.self_manage === 1,
      runtimeRootRepairProvenance: row.root_repair_provenance,
      ...(typeof row.grant_id === 'string' ? { grantId: row.grant_id } : {}),
      ...(typeof row.request_hash === 'string' ? { requestHash: row.request_hash } : {}),
      ...(typeof row.source_message_id === 'string' ? { sourceMessageId: row.source_message_id } : {}),
      ...(typeof row.source_session_id === 'string' ? { sourceSessionId: row.source_session_id } : {}),
      ...(typeof row.target_turn_id === 'string' ? { targetTurnId: row.target_turn_id } : {}),
      ...(typeof row.target_generation === 'number' ? { targetGeneration: row.target_generation } : {}),
    };
    if (record.kind !== 'delegated') {
      const grant = this.readPersonalRunAuthorization(appId, taskId);
      // Direct/legacy authority cannot be manufactured through the JSON
      // projection or the delegated-task scope columns.
      record.runScopes = [];
      delete record.credentialOpenId;
      if (grant) {
        record.personalRunAuthorizationRevision = grant.revision;
        record.personalRunAuthorizationStoredEnabled = grant.enabled;
        const runAs = scheduledTaskRunAs(task, appId);
        if (grant.enabled && record.state !== 'revoked' && !isTalkerScheduledTask(task)
          && grant.taskKey === schedulePersonalRunAuthorizationTaskKey(task)
          && runAs?.larkAppId === appId && runAs.unionId === grant.unionId
          && runAs.openId === grant.openId) {
          record.runScopes = ['bytedcli'];
          record.credentialOpenId = grant.openId;
        }
      }
    }
    return record;
  }

  private readPersonalRunAuthorization(appId: string, taskId: string): {
    enabled: boolean; revision: string; openId: string; unionId: string; taskKey: string;
  } | undefined {
    const row = this.db.prepare(`SELECT enabled, revision, actor_open_id, actor_union_id, task_key
      FROM schedule_personal_run_authorizations WHERE app_id=? AND task_id=?`).get(appId, taskId) as Record<string, unknown> | undefined;
    if (!row) return;
    if ((row.enabled !== 0 && row.enabled !== 1)
      || typeof row.revision !== 'string' || !isSchedulePersonalRunAuthorizationRevision(row.revision)
      || typeof row.actor_open_id !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(row.actor_open_id)
      || typeof row.actor_union_id !== 'string' || !/^on_[A-Za-z0-9_-]+$/.test(row.actor_union_id)
      || typeof row.task_key !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(row.task_key)) {
      throw new Error('schedule_personal_auth_corrupt');
    }
    return { enabled: row.enabled === 1, revision: row.revision, openId: row.actor_open_id,
      unionId: row.actor_union_id, taskKey: row.task_key };
  }

  personalRunAuthorization(appId: string, taskId: string): SchedulePersonalRunAuthorizationSnapshot | undefined {
    const record = this.getRecord(appId, taskId);
    if (!record || record.state === 'revoked') return;
    return { enabled: record.kind !== 'delegated' && record.runScopes.includes('bytedcli'),
      revision: record.personalRunAuthorizationRevision ?? null,
      taskKey: schedulePersonalRunAuthorizationTaskKey(record.task) };
  }

  setPersonalRunAuthorization(appId: string, taskId: string, input: SchedulePersonalRunAuthorizationUpdate):
    SchedulePersonalRunAuthorizationSnapshot {
    if (!input || typeof input.enabled !== 'boolean' || typeof input.taskKey !== 'string'
      || !/^sha256:[a-f0-9]{64}$/.test(input.taskKey)
      || !isSchedulePersonalRunAuthorizationRevision(input.expectedRevision)) throw new Error('schedule_personal_auth_invalid');
    this.db.exec('BEGIN IMMEDIATE;');
    let retired: string[] = [];
    try {
      const record = this.getRecord(appId, taskId);
      if (!record || record.state === 'revoked') throw new Error('unknown_schedule');
      if (record.kind === 'delegated') throw new Error('schedule_personal_auth_delegated');
      if (input.taskKey !== schedulePersonalRunAuthorizationTaskKey(record.task)
        || input.expectedRevision !== (record.personalRunAuthorizationRevision ?? null)) {
        throw new Error('schedule_personal_auth_stale');
      }
      const actor = input.actor;
      if (input.enabled) {
        if (isTalkerScheduledTask(record.task)) throw new Error('schedule_personal_auth_talker');
        const runAs = scheduledTaskRunAs(record.task, appId);
        if (!actor || actor.larkAppId !== appId || !/^ou_[A-Za-z0-9_-]+$/.test(actor.openId)
          || !/^on_[A-Za-z0-9_-]+$/.test(actor.unionId) || runAs?.larkAppId !== appId
          || actor.unionId !== runAs.unionId || !runAs.openId) {
          throw new Error(runAs?.larkAppId === appId && runAs.unionId && !runAs.openId
            ? 'execution_open_id_unresolved' : 'schedule_personal_auth_person_mismatch');
        }
        if (actor.openId !== runAs.openId) throw new Error('schedule_personal_auth_person_mismatch');
      }
      const old = this.readPersonalRunAuthorization(appId, taskId);
      if (input.enabled !== record.runScopes.includes('bytedcli') || (!input.enabled && old?.enabled)) {
        if (!actor && !old) throw new Error('schedule_personal_auth_person_mismatch');
        const revision = randomUUID(), now = new Date().toISOString();
        this.db.prepare(`INSERT INTO schedule_personal_run_authorizations
          (app_id, task_id, enabled, revision, actor_open_id, actor_union_id, task_key, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(app_id, task_id) DO UPDATE SET enabled=excluded.enabled, revision=excluded.revision,
            actor_open_id=excluded.actor_open_id, actor_union_id=excluded.actor_union_id,
            task_key=excluded.task_key, updated_at=excluded.updated_at`)
          .run(appId, taskId, input.enabled ? 1 : 0, revision, input.enabled ? actor!.openId : old!.openId,
            input.enabled ? actor!.unionId : old!.unionId, input.taskKey, now);
        this.db.prepare(`INSERT INTO schedule_personal_run_authorization_audit
          (revision, app_id, task_id, action, operator_union_id, task_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(revision, appId, taskId, input.enabled ? 'grant' : 'revoke', actor?.unionId ?? null, input.taskKey, now);
        this.db.prepare('UPDATE schedule_background_executions SET revoked=1 WHERE app_id=? AND task_id=?').run(appId, taskId);
        retired = this.backgroundJobIds(appId, taskId);
      }
      this.db.exec('COMMIT;');
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no transaction after commit */ }
      throw error;
    }
    cleanupBackgroundJobHomes(retired);
    return this.personalRunAuthorization(appId, taskId)!;
  }

  private invalidatePersonalRunAuthorization(appId: string, taskId: string): void {
    const grant = this.readPersonalRunAuthorization(appId, taskId);
    if (!grant?.enabled) return;
    const revision = randomUUID(), now = new Date().toISOString();
    this.db.prepare(`UPDATE schedule_personal_run_authorizations SET enabled=0, revision=?, updated_at=?
      WHERE app_id=? AND task_id=?`).run(revision, now, appId, taskId);
    this.db.prepare(`INSERT INTO schedule_personal_run_authorization_audit
      (revision, app_id, task_id, action, operator_union_id, task_key, created_at) VALUES (?, ?, ?, 'invalidate', NULL, ?, ?)`)
      .run(revision, appId, taskId, grant.taskKey, now);
  }

  /** A protected companion can change effective work without changing the task
   * row (precondition enable/disable). Retire consent and every old background
   * root atomically; callers stage their companion rollback around this write. */
  invalidatePersonalRunAuthorizationForDefinitionChange(appId: string, taskId: string): void {
    this.db.exec('BEGIN IMMEDIATE;');
    let retired: string[] = [];
    try {
      const record = this.getRecord(appId, taskId);
      if (!record || record.state === 'revoked') throw new Error('unknown_schedule');
      // Delegated tasks keep their original permission and precondition model;
      // this entry retires only ordinary-task personal grants.
      if (record.kind === 'delegated') {
        this.db.exec('COMMIT;');
        return;
      }
      this.invalidatePersonalRunAuthorization(appId, taskId);
      this.db.prepare('UPDATE schedule_background_executions SET revoked=1 WHERE app_id=? AND task_id=?').run(appId, taskId);
      retired = this.backgroundJobIds(appId, taskId);
      this.db.exec('COMMIT;');
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no transaction after commit */ }
      throw error;
    }
    cleanupBackgroundJobHomes(retired);
  }

  createDirect(task: ScheduledTask, turn?: { turnId: string; maxTasksPerTurn: number; maxLiveTasksPerOwner?: number },
    personalRunActor?: SchedulePersonalRunActor): ScheduledTask {
    const appId = task.larkAppId;
    if (typeof appId !== 'string' || !appId.trim()) {
      throw new Error('schedule_authority_app_required');
    }
    parseTask(JSON.stringify(task), appId);
    if (turn && (typeof turn.turnId !== 'string' || !turn.turnId
      || !Number.isSafeInteger(turn.maxTasksPerTurn) || turn.maxTasksPerTurn < 1)) {
      throw new Error('schedule_authority_invalid_task_limit');
    }
    const maxLiveTasksPerOwner = turn?.maxLiveTasksPerOwner;
    if (maxLiveTasksPerOwner !== undefined
      && (!Number.isSafeInteger(maxLiveTasksPerOwner) || maxLiveTasksPerOwner < 1
        || task.ownerAccess !== 'talk' || !task.ownerOpenId)) {
      throw new Error('schedule_authority_invalid_task_limit');
    }
    const now = new Date().toISOString();
    // Register before the transaction opens: the SQLite COMMIT is the first
    // durable publication of this task's references, so a collection cycle
    // scanning concurrently must already mark them. The JSON projection is
    // written only afterwards and cannot fence this commit by itself.
    const release = reserveManagedDirectories(task);
    try {
      this.db.exec('BEGIN IMMEDIATE;');
      const existing = this.getRecord(appId, task.id);
      if (existing) {
        if (existing.kind !== 'direct' || existing.state === 'revoked') throw new Error('schedule_task_id_conflict');
        if (taskHash(existing.task) !== taskHash(task)) throw new Error('schedule_task_id_conflict');
        this.db.exec('COMMIT;');
        return existing.task;
      }
      normalizeScheduleResultDelivery(task.resultDelivery);
      if (maxLiveTasksPerOwner !== undefined) {
        // Identical replay returned above before this count. BEGIN IMMEDIATE
        // serializes competing creators, so two turns cannot both pass the
        // per-owner limit against the same pre-insert snapshot.
        const committedForOwner = this.db.prepare(`
          SELECT COUNT(*) AS count FROM schedule_authority_tasks
          WHERE app_id = ? AND kind = 'direct' AND control_open_id = ?
            AND state IN ('active', 'paused')
            AND json_extract(task_json, '$.ownerAccess') = 'talk'
        `).get(appId, task.ownerOpenId!) as { count?: number | bigint } | undefined;
        if (Number(committedForOwner?.count ?? 0) >= maxLiveTasksPerOwner) {
          throw new Error('schedule_talker_task_limit');
        }
      }
      if (turn) {
        // Same shape as commitDelegated's per-grant count. Revoked rows still
        // count, so remove-then-recreate cannot refill the turn's quota; legacy
        // rows (NULL target_turn_id) never match.
        const committedForTurn = this.db.prepare(`
          SELECT COUNT(*) AS count FROM schedule_authority_tasks
          WHERE app_id = ? AND kind = 'direct' AND target_turn_id = ?
        `).get(appId, turn.turnId) as { count?: number | bigint } | undefined;
        if (Number(committedForTurn?.count ?? 0) >= turn.maxTasksPerTurn) {
          throw new Error('schedule_direct_task_limit');
        }
      }
      this.db.prepare(`
        INSERT INTO schedule_authority_tasks
          (schema_version, app_id, task_id, kind, state, task_json, canonical_hash,
           control_open_id, control_union_id, run_scopes_json, target_turn_id, created_at, updated_at)
        VALUES (1, ?, ?, 'direct', ?, ?, ?, ?, ?, '[]', ?, ?, ?)
      `).run(
        appId, task.id, stateFor(task), JSON.stringify(task), taskHash(task),
        task.ownerOpenId ?? null, task.ownerUnionId ?? null, turn?.turnId ?? null, now, now,
      );
      if (personalRunActor) {
        if (isTalkerScheduledTask(task)) throw new Error('schedule_personal_auth_talker');
        const actor = personalRunActor, runAs = scheduledTaskRunAs(task, appId);
        if (actor.larkAppId !== appId || !/^ou_[A-Za-z0-9_-]+$/.test(actor.openId)
          || !/^on_[A-Za-z0-9_-]+$/.test(actor.unionId) || runAs?.larkAppId !== appId
          || actor.unionId !== runAs.unionId || !runAs.openId) {
          throw new Error(runAs?.larkAppId === appId && runAs.unionId && !runAs.openId
            ? 'execution_open_id_unresolved' : 'schedule_personal_auth_person_mismatch');
        }
        if (actor.openId !== runAs.openId) throw new Error('schedule_personal_auth_person_mismatch');
        const revision = randomUUID(), taskKey = schedulePersonalRunAuthorizationTaskKey(task);
        this.db.prepare(`INSERT INTO schedule_personal_run_authorizations
          (app_id, task_id, enabled, revision, actor_open_id, actor_union_id, task_key, updated_at)
          VALUES (?, ?, 1, ?, ?, ?, ?, ?)`).run(appId, task.id, revision, actor.openId, actor.unionId, taskKey, now);
        this.db.prepare(`INSERT INTO schedule_personal_run_authorization_audit
          (revision, app_id, task_id, action, operator_union_id, task_key, created_at)
          VALUES (?, ?, ?, 'grant', ?, ?, ?)`).run(revision, appId, task.id, actor.unionId, taskKey, now);
      }
      this.db.exec('COMMIT;');
      return task;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    } finally {
      release();
    }
  }

  commitDelegated(input: {
    appId: string;
    grantId: string;
    requestHash: string;
    task: ScheduledTask;
    control: DelegatedScheduleControl;
    sourceMessageId: string;
    sourceSessionId: string;
    targetTurnId: string;
    targetGeneration: number;
    maxTasksPerTurn: number;
  }): CommitDelegatedScheduleResult {
    if (typeof input.appId !== 'string' || !input.appId.trim()) {
      throw new Error('schedule_authority_app_required');
    }
    if (typeof input.grantId !== 'string' || !input.grantId.trim()
      || typeof input.requestHash !== 'string' || !input.requestHash.trim()
      || !input.control || typeof input.control !== 'object'
      || typeof input.control.openId !== 'string' || !input.control.openId
      || typeof input.control.unionId !== 'string' || !input.control.unionId) {
      throw new Error('schedule_authority_invalid_delegation');
    }
    if (!Number.isSafeInteger(input.maxTasksPerTurn) || input.maxTasksPerTurn < 1) {
      throw new Error('schedule_authority_invalid_task_limit');
    }
    const validatedTask = parseTask(JSON.stringify(input.task), input.appId);
    normalizeScheduleResultDelivery(validatedTask.resultDelivery);
    const runScopes = validateRunScopes(input.control.runScopes ?? []);
    const now = new Date().toISOString();
    // Delegated tasks are published straight into the authority DB; register
    // the references for the whole transaction like createDirect.
    const releaseDelegated = reserveManagedDirectories(input.task);
    try {
      this.db.exec('BEGIN IMMEDIATE;');
      const foreignGrant = this.db.prepare(`
        SELECT 1 AS present FROM schedule_authority_tasks
        WHERE grant_id = ? AND app_id != ? LIMIT 1
      `).get(input.grantId, input.appId);
      if (foreignGrant) {
        this.db.exec('ROLLBACK;');
        return { ok: false, error: 'grant_conflict' };
      }
      const prior = this.db.prepare(`
        SELECT app_id, task_id, request_hash, task_json FROM schedule_authority_tasks
        WHERE grant_id = ? AND request_hash = ?
      `).get(input.grantId, input.requestHash) as Record<string, unknown> | undefined;
      if (prior) {
        if (prior.app_id !== input.appId || prior.request_hash !== input.requestHash) {
          this.db.exec('ROLLBACK;');
          return { ok: false, error: 'grant_conflict' };
        }
        const task = parseTask(prior.task_json, input.appId);
        this.db.exec('COMMIT;');
        return { ok: true, task, replay: true };
      }
      const committedForGrant = this.db.prepare(`
        SELECT COUNT(*) AS count FROM schedule_authority_tasks WHERE grant_id = ?
      `).get(input.grantId) as { count?: number | bigint } | undefined;
      if (Number(committedForGrant?.count ?? 0) >= input.maxTasksPerTurn) {
        this.db.exec('ROLLBACK;');
        return { ok: false, error: 'grant_task_limit' };
      }
      const occupied = this.db.prepare(
        'SELECT 1 AS present FROM schedule_authority_tasks WHERE app_id = ? AND task_id = ?',
      ).get(input.appId, input.task.id);
      if (occupied) {
        this.db.exec('ROLLBACK;');
        return { ok: false, error: 'task_id_conflict' };
      }
      this.db.prepare(`
        INSERT INTO schedule_authority_tasks
          (schema_version, app_id, task_id, kind, state, task_json, canonical_hash,
           control_open_id, control_union_id, credential_open_id, run_scopes_json, self_manage, grant_id,
           request_hash, source_message_id, source_session_id, target_turn_id,
           target_generation, created_at, updated_at)
        VALUES (1, ?, ?, 'delegated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.appId, input.task.id, stateFor(validatedTask), JSON.stringify(input.task), taskHash(input.task),
        input.control.openId, input.control.unionId,
        input.control.credentialOpenId ?? input.control.openId,
        JSON.stringify(runScopes), input.control.selfManage === true ? 1 : 0,
        input.grantId, input.requestHash,
        input.sourceMessageId, input.sourceSessionId, input.targetTurnId,
        input.targetGeneration, now, now,
      );
      beforeCommitTestHook?.();
      this.db.exec('COMMIT;');
      return { ok: true, task: input.task, replay: false };
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    } finally {
      releaseDelegated();
    }
  }

  updateTask(
    appId: string,
    taskId: string,
    mutate: (task: ScheduledTask) => ScheduledTask | undefined,
    runtimeRootTransition?: { reason: ScheduleRuntimeRootTransitionReason; afterRoot: string; awaitSession?: boolean },
    expectedFingerprint?: string,
  ): ScheduledTask | undefined {
    this.db.exec('BEGIN IMMEDIATE;');
    let retired: string[] = [];
    let releaseEdit: (() => void) | undefined;
    let updatedTask: ScheduledTask | undefined;
    try {
      const record = this.getRecord(appId, taskId);
      if (!record || record.state === 'revoked') {
        this.db.exec('COMMIT;');
        return;
      }
      // The early scheduler check is only an optimization. This comparison is
      // authoritative because BEGIN IMMEDIATE pins the row across connections.
      assertScheduleTaskGeneration(record.task, expectedFingerprint);
      const next = mutate(structuredClone(record.task));
      if (!next) {
        this.db.exec('COMMIT;');
        return record.task;
      }
      parseTask(JSON.stringify(next), appId);
      if (next.id !== taskId) {
        throw new Error('schedule_task_id_conflict');
      }
      if (JSON.stringify(next.resultDelivery) !== JSON.stringify(record.task.resultDelivery)) {
        normalizeScheduleResultDelivery(next.resultDelivery);
      }
      if (next.enabled !== record.task.enabled
        || backgroundAuthorityKey(next) !== backgroundAuthorityKey(record.task)
        || (record.kind !== 'delegated'
          && schedulePersonalRunAuthorizationTaskKey(next) !== schedulePersonalRunAuthorizationTaskKey(record.task))) {
        delete next.manualRunAuthorization;
      }

      const beforeHash = taskHash(record.task);
      const afterHash = taskHash(next);
      const preconditionRefChanged = next.preconditionRef !== record.task.preconditionRef;
      let pending: ScheduleRuntimeRootTransition | undefined;
      if (runtimeRootTransition) {
        const afterRoot = runtimeRootTransition.afterRoot.trim();
        const beforeNonRootHash = taskHash({ ...record.task, rootMessageId: undefined });
        const afterNonRootHash = taskHash({ ...next, rootMessageId: undefined });
        if (!afterRoot || next.rootMessageId !== afterRoot
          || next.preconditionRef !== record.task.preconditionRef
          || next.createdAt !== record.task.createdAt
          || beforeNonRootHash !== afterNonRootHash || beforeHash === afterHash) {
          throw new Error('schedule_runtime_root_transition_invalid');
        }
        pending = this.readRuntimeRootTransition(appId, taskId);
        if (pending && (pending.reason !== runtimeRootTransition.reason
          || pending.beforeRootMessageId !== record.task.rootMessageId
          || pending.afterRootMessageId !== afterRoot
          || pending.beforeCanonicalInputHash !== beforeHash
          || pending.afterCanonicalInputHash !== afterHash
          || pending.taskCreatedAt !== record.task.createdAt
          || pending.preconditionRef !== record.task.preconditionRef
          || pending.awaitSession !== (runtimeRootTransition.awaitSession === true))) {
          throw new Error('schedule_runtime_root_transition_conflict');
        }
      } else if (beforeHash !== afterHash || preconditionRefChanged) {
        const existing = this.readRuntimeRootTransition(appId, taskId);
        if (existing?.awaitSession) {
          // A fresh published root is not yet owned by a session. A canonical
          // or protected-ref edit may not silently delete its only reuse proof;
          // callers receive an in-flight refusal and may retry after dispatch settles.
          throw new Error('schedule_runtime_root_session_pending');
        }
      }

      // An edit (e.g. a prompt that now names a managed version) publishes new
      // references with the UPDATE; register only the delta vs the old row.
      releaseEdit = reserveManagedDirectories(next, record.task);
      const state = stateFor(next);
      if ((state !== 'active' && !(state === 'completed' && isAutoCompletedSchedule(next))
          && !next.manualRunAuthorization)
        || next.manualRunAuthorization?.runId !== record.task.manualRunAuthorization?.runId
        || backgroundAuthorityKey(next) !== backgroundAuthorityKey(record.task)
        || (record.kind !== 'delegated'
          && schedulePersonalRunAuthorizationTaskKey(next) !== schedulePersonalRunAuthorizationTaskKey(record.task))) {
        this.db.prepare('UPDATE schedule_background_executions SET revoked = 1 WHERE app_id = ? AND task_id = ?')
          .run(appId, taskId);
        retired = this.backgroundJobIds(appId, taskId);
      }
      const now = new Date().toISOString();
      if (record.kind !== 'delegated'
        && schedulePersonalRunAuthorizationTaskKey(next) !== schedulePersonalRunAuthorizationTaskKey(record.task)) {
        this.invalidatePersonalRunAuthorization(appId, taskId);
      }
      this.db.prepare(`
        UPDATE schedule_authority_tasks
        SET state = ?, task_json = ?, canonical_hash = ?, updated_at = ?
        WHERE app_id = ? AND task_id = ?
      `).run(state, JSON.stringify(next), afterHash, now, appId, taskId);
      // For a non-delegated task the control columns ARE its creator (captured
      // from the task at creation). Keep them in step when an edit records a
      // new creator. A delegated task's control is the delegation and is never
      // derived from the task row.
      if (record.kind !== 'delegated'
        && (next.ownerOpenId !== record.task.ownerOpenId || next.ownerUnionId !== record.task.ownerUnionId)) {
        this.db.prepare(`
          UPDATE schedule_authority_tasks SET control_open_id = ?, control_union_id = ?
          WHERE app_id = ? AND task_id = ?
        `).run(next.ownerOpenId ?? null, next.ownerUnionId ?? null, appId, taskId);
      }

      if (runtimeRootTransition) {
        if (pending) {
          this.db.prepare(`UPDATE schedule_runtime_root_transitions SET updated_at = ?
            WHERE app_id = ? AND task_id = ? AND state = 'pending'`).run(now, appId, taskId);
        } else {
          this.db.prepare(`
            INSERT INTO schedule_runtime_root_transitions
              (app_id, task_id, reason, state, await_session, before_root, after_root,
               before_canonical_hash, after_canonical_hash, task_created_at,
               precondition_ref, created_at, updated_at)
            VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            appId, taskId, runtimeRootTransition.reason, runtimeRootTransition.awaitSession === true ? 1 : 0,
            record.task.rootMessageId ?? null, runtimeRootTransition.afterRoot.trim(),
            beforeHash, afterHash, record.task.createdAt,
            record.task.preconditionRef ?? null, now, now,
          );
        }
      } else if (beforeHash !== afterHash || preconditionRefChanged) {
        // A different canonical edit invalidates any older root intent. Managed
        // precondition edits replay that intent before reaching this write;
        // all other canonical writers must fail closed rather than replay a
        // transition whose before/after identity no longer matches.
        this.db.prepare('DELETE FROM schedule_runtime_root_transitions WHERE app_id = ? AND task_id = ?')
          .run(appId, taskId);
      }
      this.db.exec('COMMIT;');
      updatedTask = next;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    } finally {
      releaseEdit?.();
    }
    cleanupBackgroundJobHomes(retired);
    return updatedTask;
  }

  private readRuntimeRootTransition(appId: string, taskId: string): ScheduleRuntimeRootTransition | undefined {
    const row = this.db.prepare(`
      SELECT reason, state, await_session, before_root, after_root, before_canonical_hash,
             after_canonical_hash, task_created_at, precondition_ref, created_at, updated_at
      FROM schedule_runtime_root_transitions WHERE app_id = ? AND task_id = ?
    `).get(appId, taskId) as Record<string, unknown> | undefined;
    if (!row) return;
    if ((row.reason !== 'task-materialize' && row.reason !== 'follow-active')
      || (row.state !== 'pending' && row.state !== 'awaiting-session')
      || (row.await_session !== 0 && row.await_session !== 1)
      || (row.before_root !== null && typeof row.before_root !== 'string')
      || typeof row.after_root !== 'string' || row.after_root.trim().length === 0
      || typeof row.before_canonical_hash !== 'string'
      || typeof row.after_canonical_hash !== 'string'
      || typeof row.task_created_at !== 'string'
      || (row.precondition_ref !== null && typeof row.precondition_ref !== 'string')
      || typeof row.created_at !== 'string' || typeof row.updated_at !== 'string') {
      throw new Error('schedule_runtime_root_transition_corrupt');
    }
    return {
      reason: row.reason,
      state: row.state,
      awaitSession: row.await_session === 1,
      ...(typeof row.before_root === 'string' ? { beforeRootMessageId: row.before_root } : {}),
      afterRootMessageId: row.after_root,
      beforeCanonicalInputHash: row.before_canonical_hash,
      afterCanonicalInputHash: row.after_canonical_hash,
      taskCreatedAt: row.task_created_at,
      ...(typeof row.precondition_ref === 'string' ? { preconditionRef: row.precondition_ref } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Load an exact, still-current pending transition. Any canonical drift,
   *  identity drift or root drift refuses recovery instead of choosing a
   *  heuristic prior root. */
  getPendingRuntimeRootTransition(appId: string, taskId: string): PendingScheduleRuntimeRootTransition | undefined {
    const transition = this.readRuntimeRootTransition(appId, taskId);
    if (!transition) return;
    const record = this.getRecord(appId, taskId);
    if (!record || record.state === 'revoked') {
      throw new Error('schedule_runtime_root_transition_task_missing');
    }
    const afterTask = record.task;
    if (afterTask.createdAt !== transition.taskCreatedAt
      || afterTask.rootMessageId !== transition.afterRootMessageId
      || afterTask.preconditionRef !== transition.preconditionRef
      || taskHash(afterTask) !== transition.afterCanonicalInputHash) {
      throw new Error('schedule_runtime_root_transition_after_mismatch');
    }
    const beforeTask: ScheduledTask = {
      ...afterTask,
      rootMessageId: transition.beforeRootMessageId,
    };
    if (taskHash(beforeTask) !== transition.beforeCanonicalInputHash) {
      throw new Error('schedule_runtime_root_transition_before_mismatch');
    }
    return { transition, beforeTask, afterTask };
  }

  completeRuntimeRootTransition(appId: string, taskId: string, expectedAfterHash: string): void {
    const result = this.db.prepare(`DELETE FROM schedule_runtime_root_transitions
      WHERE app_id = ? AND task_id = ? AND state = 'pending' AND after_canonical_hash = ?`)
      .run(appId, taskId, expectedAfterHash);
    if (Number(result.changes) !== 1) throw new Error('schedule_runtime_root_transition_completion_conflict');
  }

  markRuntimeRootTransitionAwaitingSession(appId: string, taskId: string, expectedAfterHash: string): void {
    const result = this.db.prepare(`UPDATE schedule_runtime_root_transitions
      SET state = 'awaiting-session', updated_at = ?
      WHERE app_id = ? AND task_id = ? AND state = 'pending' AND await_session = 1 AND after_canonical_hash = ?`)
      .run(new Date().toISOString(), appId, taskId, expectedAfterHash);
    if (Number(result.changes) === 1) return;
    const current = this.readRuntimeRootTransition(appId, taskId);
    if (current?.state === 'awaiting-session' && current.awaitSession
      && current.afterCanonicalInputHash === expectedAfterHash) return;
    throw new Error('schedule_runtime_root_transition_session_conflict');
  }

  completeRuntimeRootSession(appId: string, taskId: string, expectedAfterHash: string): void {
    const result = this.db.prepare(`DELETE FROM schedule_runtime_root_transitions
      WHERE app_id = ? AND task_id = ? AND state = 'awaiting-session'
        AND await_session = 1 AND after_canonical_hash = ?`)
      .run(appId, taskId, expectedAfterHash);
    if (Number(result.changes) !== 1) throw new Error('schedule_runtime_root_session_completion_conflict');
  }

  revoke(appId: string, taskId: string, expectedFingerprint?: string): boolean {
    // Atomically tombstone the authority row and mark its background leases
    // revoked so revoked tasks cannot continue consuming the per-session quota.
    this.db.exec('BEGIN IMMEDIATE;');
    let retired: string[] = [];
    let changed = false;
    try {
      if (expectedFingerprint !== undefined) {
        const current = this.getRecord(appId, taskId);
        if (current) assertScheduleTaskGeneration(current.task, expectedFingerprint);
      }
      const result = this.db.prepare(`
        UPDATE schedule_authority_tasks SET state = 'revoked', updated_at = ?
        WHERE app_id = ? AND task_id = ? AND state != 'revoked'
      `).run(new Date().toISOString(), appId, taskId);
      changed = Number(result.changes) > 0;
      if (changed) {
        this.invalidatePersonalRunAuthorization(appId, taskId);
        this.db.prepare('DELETE FROM schedule_runtime_root_transitions WHERE app_id = ? AND task_id = ?')
          .run(appId, taskId);
        this.db.prepare('UPDATE schedule_background_executions SET revoked = 1 WHERE app_id = ? AND task_id = ?')
          .run(appId, taskId);
        retired = this.backgroundJobIds(appId, taskId);
      }
      this.db.exec('COMMIT;');
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    }
    cleanupBackgroundJobHomes(retired);
    return changed;
  }

  private backgroundJobIds(appId: string, taskId: string): string[] {
    return (this.db.prepare('SELECT id FROM schedule_background_executions WHERE app_id = ? AND task_id = ?')
      .all(appId, taskId) as Array<{ id: string }>).map(row => row.id);
  }

  registerBackgroundExecution(job: BackgroundExecutionRegistration): void {
    this.db.exec('BEGIN IMMEDIATE;');
    const retired: string[] = [];
    try {
      const record = this.getRecord(job.appId, job.taskId);
      if (!record || record.kind !== 'direct'
        || (record.state !== 'active' && !(record.state === 'completed' && isAutoCompletedSchedule(record.task))
          && !(record.state === 'paused' && isManualScheduledTurn(record.task, job.turnId)))
        || backgroundAuthorityKey(record.task) !== job.authorityKey) throw new Error('background_authority_changed');
      // A root is registered once globally across sessions and apps; retrying
      // an uncertain registration must not extend its expiry or redirect it to
      // another session/principal.
      const rows = this.db.prepare(`SELECT id, app_id, session_id, registration_json, revoked
        FROM schedule_background_executions`).all() as Array<{
          id: string; app_id: string; session_id: string; registration_json: string; revoked: number;
        }>;
      let active = 0;
      const nowMs = Date.now();
      for (const row of rows) {
        const old = parseBackgroundExecution(row.registration_json);
        // Keep a live root's tombstone even after revoke/expiry: it may not
        // grant itself a new lease by replaying registration in any session or app.
        if (!backgroundPeerBelongsToJob({ ...old, expiresAt: Number.POSITIVE_INFINITY }, old.root)) {
          this.db.prepare('DELETE FROM schedule_background_executions WHERE id = ?').run(row.id);
          retired.push(row.id);
          continue;
        }
        if (row.id === job.id) {
          throw new Error('background_registration_conflict');
        }
        if (old.bootId === job.bootId && old.root.pid === job.root.pid && old.root.procStart === job.root.procStart) {
          throw new Error('background_registration_conflict');
        }
        if (backgroundPeerBelongsToJob({ ...old, expiresAt: Number.POSITIVE_INFINITY }, job.root)
          || backgroundPeerBelongsToJob({ ...job, expiresAt: Number.POSITIVE_INFINITY }, old.root)) {
          throw new Error('background_registration_conflict');
        }
        if (old.expiresAt <= nowMs) {
          if (!row.revoked) {
            this.db.prepare('UPDATE schedule_background_executions SET revoked = 1 WHERE id = ?').run(row.id);
            retired.push(row.id);
          }
        } else if (!row.revoked && row.app_id === job.appId && row.session_id === job.sessionId) {
          active++;
        }
      }
      if (active >= 64) throw new Error('background_registration_conflict');
      this.db.prepare(`INSERT INTO schedule_background_executions
        (id, app_id, session_id, task_id, registration_json) VALUES (?, ?, ?, ?, ?)`)
        .run(job.id, job.appId, job.sessionId, job.taskId, JSON.stringify(job));
      this.db.exec('COMMIT;');
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    }
    cleanupBackgroundJobHomes(retired);
  }

  backgroundExecutions(appId: string, sessionId: string): BackgroundExecutionRegistration[] {
    const rows = this.db.prepare(`SELECT j.id, j.registration_json, j.revoked, t.state FROM schedule_background_executions j
      LEFT JOIN schedule_authority_tasks t ON t.app_id = j.app_id AND t.task_id = j.task_id
      WHERE j.app_id = ? AND j.session_id = ?`).all(appId, sessionId) as Array<{
        id: string; registration_json: string; revoked: number; state: string | null;
      }>;
    const active: BackgroundExecutionRegistration[] = [];
    for (const row of rows) {
      if (row.revoked) continue;
      const job = parseBackgroundExecution(row.registration_json);
      if (!row.state || row.state === 'revoked'
        || !backgroundPeerBelongsToJob(job, job.root)) {
        this.revokeBackgroundExecution(row.id);
      } else active.push(job);
    }
    return active;
  }

  revokeBackgroundExecution(id: string): void {
    this.db.prepare('UPDATE schedule_background_executions SET revoked = 1 WHERE id = ?').run(id);
    cleanupBackgroundJobHomes([id]);
  }

  getClaimCard(appId: string, taskId: string): ScheduleClaimCardRecord | undefined {
    const row = this.db.prepare(`
      SELECT message_id, chat_id, status, reason, last_turn_id, last_fired_at, created_at, updated_at
      FROM schedule_identity_claim_cards WHERE app_id = ? AND task_id = ?
    `).get(appId, taskId) as Record<string, unknown> | undefined;
    if (!row) return;
    const reason = CLAIM_CARD_REASONS.find(r => r === row.reason);
    return {
      appId,
      taskId,
      messageId: String(row.message_id),
      chatId: String(row.chat_id),
      status: row.status === 'claimed' || row.status === 'resolved' ? row.status : 'pending',
      ...(reason ? { reason } : {}),
      ...(typeof row.last_turn_id === 'string' ? { lastTurnId: row.last_turn_id } : {}),
      ...(typeof row.last_fired_at === 'string' ? { lastFiredAt: row.last_fired_at } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  putClaimCard(record: Omit<ScheduleClaimCardRecord, 'createdAt' | 'updatedAt'>): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO schedule_identity_claim_cards
        (app_id, task_id, message_id, chat_id, status, reason, last_turn_id, last_fired_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(app_id, task_id) DO UPDATE SET
        created_at = CASE WHEN schedule_identity_claim_cards.message_id = excluded.message_id
          THEN schedule_identity_claim_cards.created_at ELSE excluded.created_at END,
        message_id = excluded.message_id, chat_id = excluded.chat_id, status = excluded.status,
        reason = excluded.reason, last_turn_id = excluded.last_turn_id,
        last_fired_at = excluded.last_fired_at, updated_at = excluded.updated_at
    `).run(
      record.appId, record.taskId, record.messageId, record.chatId, record.status,
      record.reason ?? null, record.lastTurnId ?? null, record.lastFiredAt ?? null, now, now,
    );
  }

  /** Compensation for a direct create whose protected companion setup failed
   * before the operation became externally successful. Delegated grants never
   * use this escape hatch: their consumed receipt/tombstone must survive. */
  rollbackUnpublishedDirectCreate(appId: string, taskId: string): boolean {
    this.db.exec('BEGIN IMMEDIATE;');
    let retired: string[] = [];
    let changed = false;
    try {
      const result = this.db.prepare(`
        DELETE FROM schedule_authority_tasks
        WHERE app_id = ? AND task_id = ? AND kind = 'direct' AND grant_id IS NULL
      `).run(appId, taskId);
      changed = Number(result.changes) > 0;
      if (changed) {
        this.db.prepare('DELETE FROM schedule_personal_run_authorizations WHERE app_id=? AND task_id=?').run(appId, taskId);
        this.db.prepare('UPDATE schedule_background_executions SET revoked=1 WHERE app_id=? AND task_id=?').run(appId, taskId);
        retired = this.backgroundJobIds(appId, taskId);
      }
      this.db.exec('COMMIT;');
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* committed */ }
      throw error;
    }
    cleanupBackgroundJobHomes(retired);
    return changed;
  }
}
