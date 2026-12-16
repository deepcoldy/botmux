/**
 * Enable protected result delivery on ONE existing topic of a bot that has been
 * switched to a protected (dual-model, receipt-only) Data MCP profile.
 *
 * `protectedResults` is frozen on a session at creation, so topics created
 * before the switch keep the old shape forever. This host command migrates one
 * explicitly named topic in place, or rolls one committed migration back.
 *
 * Exclusion has two layers, both held from the at-rest check to the commit:
 *
 * 1. Stop window ({@link StopWindow}). The host holds the fleet mutation lock
 *    (every supervisor launch — `start`, watchdog, `restart` — and every
 *    `start-bot` / `stop-bot` / member command enqueue takes it) and the bot
 *    config locks (every bots.json / global config writer takes them), then
 *    requires the bot to be at rest with no queued command for it. With the
 *    bot stopped and nothing able to start it or change its config, no daemon
 *    can load the store during the migration — whether or not that daemon
 *    would have managed to record its occupancy lease.
 * 2. Store ownership: the write runs through {@link runSessionRowStepUnowned}
 *    (host `delete`/`prune` path) — refused while a lease or fresh descriptor
 *    holds the store, lease re-read inside BEGIN IMMEDIATE. This catches a
 *    daemon outside supervisor control (e.g. started by hand).
 *
 * Eligibility reuses the worker's own gates: {@link usesLarkToolBinding} with
 * the same facts the worker sees (row + current bot config, workflow mode) and
 * {@link protectedResultProfileAvailable}.
 *
 * The migration record lives in `ops_protected_migrations` of the same
 * sessions.db and commits in the same transaction as the field change.
 * "Latest" is decided by the table's commit order (rowid), never by clock.
 */
import { randomBytes } from 'node:crypto';
import type { Session } from '../types.js';
import type { DatabaseSyncLike } from './sqlite-compat.js';
import { runSessionRowStepUnowned, type UnownedRowBlocked } from './session-store.js';
import { probeHolder } from './session-command-host.js';
import { normalizeSandboxMode, sandboxWithholdsBotSecret } from '../adapters/cli/sandbox-mode.js';
import { usesLarkToolBinding } from '../core/lark-tool-binding.js';
import { protectedResultProfileAvailable } from './protected-result-delivery.js';
import { resolveEffectivePluginIds } from '../core/plugins/effective.js';
import { withFileLockSync } from '../utils/file-lock.js';
import {
  isSuspendableBackendType,
  probePersistentBackendTarget,
  resolvePersistentBackendTarget,
} from '../core/persistent-backend.js';
import type { PersistentBackendTarget, SessionProbe } from '../adapters/backend/types.js';

export const PROTECTED_DATA_MCP_PLUGIN = 'data-mcp';

/** The bot-config facts this command reads (a subset of BotConfig). */
export interface ProtectedTopicBotFacts {
  larkAppId: string;
  sandbox?: unknown;
  readIsolation?: boolean;
  sandboxWithholdBotSecret?: boolean;
  assistantMode?: boolean;
  protectedResults?: boolean;
  larkToolBinding?: boolean;
  apiOnly?: boolean;
  plugins?: readonly string[];
  pluginRuntime?: Record<string, { env?: Record<string, string> } | undefined>;
}

/** Bot config + global plugin defaults, read inside the stop window. */
export interface ProtectedTopicConfig {
  bot: ProtectedTopicBotFacts | undefined;
  globalPlugins?: readonly string[];
}

const MIGRATION_DDL = `CREATE TABLE IF NOT EXISTS ops_protected_migrations(
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  original_present INTEGER NOT NULL,
  original_value TEXT,
  state TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  rolled_back_at TEXT)`;

// ─── Stop window ────────────────────────────────────────────────────────────

/** Fleet status row / command, the subset this check reads. */
export interface FleetRowLike { name: string; appId?: string; status: string; alive?: boolean }
export interface FleetStatusLike {
  supervisorAlive: boolean;
  supervisorVerification?: string;
  rows: readonly FleetRowLike[];
}
export interface FleetCommandLike { op: string; name: string; appId: string }

export interface StopWindow {
  /** Run `fn` while holding the bot's stop window (all locks), synchronously. */
  hold<T>(fn: () => T): T;
  /** Inside `hold`: why the bot is not at rest. Empty = at rest. */
  refusals(): string[];
}

/** Pure at-rest decision over one fleet snapshot and the command queue. */
export function stopWindowRefusals(
  member: { appId: string; name?: string },
  status: FleetStatusLike,
  commands: readonly FleetCommandLike[],
): string[] {
  const reasons: string[] = [];
  const matches = (r: { name: string; appId?: string }) =>
    (!!r.appId && r.appId === member.appId) || (!!member.name && r.name === member.name);
  if (status.supervisorVerification === 'unverifiable') reasons.push('fleet_supervisor_unverifiable');
  for (const row of status.rows.filter(matches)) {
    if (status.supervisorAlive) {
      // 'launching' carries a pending restart timer; only stopped/errored rest.
      if (row.status !== 'stopped' && row.status !== 'errored') reasons.push(`bot_not_stopped:${row.status}`);
    } else if (row.alive) {
      reasons.push('bot_process_alive');
    }
  }
  if (commands.some(matches)) reasons.push('bot_command_pending');
  return [...new Set(reasons)];
}

/** The real stop window: fleet mutation lock, then config locks (the same
 *  order as `botmux start`), plus the at-rest check over live fleet state. */
export function fleetStopWindow(opts: {
  fleetLockTarget: string;
  configLockTargets: readonly string[];
  member: { appId: string; name?: string };
  readStatus: () => FleetStatusLike;
  readCommands: () => readonly FleetCommandLike[];
}): StopWindow {
  return {
    hold<T>(fn: () => T): T {
      const nest = (i: number): T => i >= opts.configLockTargets.length
        ? fn()
        : withFileLockSync(opts.configLockTargets[i], () => nest(i + 1));
      return withFileLockSync(opts.fleetLockTarget, () => nest(0));
    },
    refusals: () => stopWindowRefusals(opts.member, opts.readStatus(), opts.readCommands()),
  };
}

// ─── Eligibility ────────────────────────────────────────────────────────────

/** Bot-level reasons the bot is not running a protected profile. */
export function protectedBotRefusals(cfg: ProtectedTopicConfig): string[] {
  const bot = cfg.bot;
  if (!bot) return ['bot_not_configured'];
  const reasons: string[] = [];
  if (bot.protectedResults !== true) reasons.push('bot_protected_results_off');
  const plugins = resolveEffectivePluginIds(
    { plugins: bot.plugins as string[] | undefined },
    { plugins: cfg.globalPlugins as string[] | undefined },
  );
  if (!plugins.includes(PROTECTED_DATA_MCP_PLUGIN)) reasons.push('bot_data_mcp_not_enabled');
  const env = bot.pluginRuntime?.[PROTECTED_DATA_MCP_PLUGIN]?.env ?? {};
  if (env.DATA_MCP_MODEL_MODE !== 'dual') reasons.push('bot_data_mcp_not_dual');
  if (env.DATA_MCP_RESULT_DELIVERY_READ_POLICY !== 'receipt-only') reasons.push('bot_data_mcp_not_receipt_only');
  let withholds = false;
  try { withholds = sandboxWithholdsBotSecret(bot as Parameters<typeof sandboxWithholdsBotSecret>[0]); } catch { withholds = false; }
  if (!withholds) reasons.push('bot_does_not_withhold_secret');
  return reasons;
}

export type ExecutorProbe = (target: PersistentBackendTarget) => SessionProbe;

/** Whether the worker that would run this row turns on the managed lark-cli
 *  binding and the protected result profile — the worker's own gates, fed the
 *  facts the worker will see (frozen row + current bot config). */
export function workerProtectedProfileAvailable(
  row: Session,
  bot: ProtectedTopicBotFacts | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!bot) return false;
  let sandboxMode: string;
  try { sandboxMode = normalizeSandboxMode(row.sandbox); } catch { return false; }
  const managedBinding = usesLarkToolBinding({
    sessionId: row.sessionId,
    larkAppId: bot.larkAppId,
    chatId: row.chatId,
    apiOnly: bot.apiOnly,
    headless: row.headless,
    adoptMode: !!(row as { adoptedFrom?: unknown }).adoptedFrom,
    existingAppServerEndpoint: row.existingAppServerEndpoint,
    backendType: row.backendType as Parameters<typeof usesLarkToolBinding>[0]['backendType'],
    larkToolBinding: bot.larkToolBinding,
  }, undefined, row.workflowNode ? true : false);
  return protectedResultProfileAvailable({ enabled: true, sandboxMode, managedBinding, platform });
}

/** Row-level reasons the executor is not provably gone. */
function executorRefusals(row: Session, probe: ExecutorProbe): string[] {
  // Only executors the host can locate and probe are eligible; a PTY worker or
  // remote runner has no persistent target to prove gone.
  const backendType = row.backendType;
  if (!backendType || !isSuspendableBackendType(backendType)) return ['row_executor_not_locatable'];
  let state: SessionProbe;
  try {
    state = probe(resolvePersistentBackendTarget(backendType, row.sessionId, row.persistentBackendTarget));
  } catch { state = 'unknown'; }
  if (state === 'exists') return ['row_executor_alive'];
  if (state !== 'missing') return ['row_executor_probe_failed'];
  return [];
}

/** Row-level reasons this frozen topic cannot be migrated right now. */
export function protectedRowRefusals(
  row: Session,
  bot: ProtectedTopicBotFacts | undefined,
  probe: ExecutorProbe = probePersistentBackendTarget,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const reasons: string[] = [];
  if (row.status === 'closed') reasons.push('row_closed');
  if (row.protectedResults === true) reasons.push('row_already_protected');
  let frozenMode: string;
  try { frozenMode = normalizeSandboxMode(row.sandbox); } catch { frozenMode = 'invalid'; }
  if (frozenMode !== 'oncall') reasons.push('row_sandbox_not_oncall');
  if (row.sandboxWithholdBotSecret !== true) reasons.push('row_secret_not_withheld');
  if (!workerProtectedProfileAvailable(row, bot, platform)) reasons.push('row_worker_profile_unavailable');
  reasons.push(...executorRefusals(row, probe));
  return reasons;
}

// ─── Apply / rollback ───────────────────────────────────────────────────────

export type ProtectedMigrationResult =
  | { outcome: 'applied'; migrationId: string; sessionId: string; originalPresent: boolean; originalValue: unknown }
  | { outcome: 'rolled_back'; migrationId: string; sessionId: string; restored: 'absent' | unknown }
  | { outcome: 'refused'; reasons: string[] }
  | UnownedRowBlocked;

function hostOptions(appId: string, dataDir: string) {
  return { dataDir, probeHolder: () => probeHolder(appId, dataDir) };
}

function newMigrationId(now: Date): string {
  return `pm-${now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomBytes(4).toString('hex')}`;
}

function refused(reasons: string[]): ProtectedMigrationResult {
  return { outcome: 'refused', reasons };
}

/** Apply to one exact topic, inside the bot's stop window. */
export function enableProtectedTopic(input: {
  appId: string;
  sessionId: string;
  dataDir: string;
  window: StopWindow;
  loadConfig: () => ProtectedTopicConfig;
  probe?: ExecutorProbe;
  platform?: NodeJS.Platform;
  now?: () => Date;
}): ProtectedMigrationResult {
  const now = input.now ?? (() => new Date());
  return input.window.hold(() => {
    const atRest = input.window.refusals();
    if (atRest.length) return refused(atRest);
    // Config locks are held: no writer can switch the profile until commit.
    const cfg = input.loadConfig();
    const botReasons = protectedBotRefusals(cfg);
    if (botReasons.length) return refused(botReasons);
    return runSessionRowStepUnowned<ProtectedMigrationResult>(
      { sessionId: input.sessionId, larkAppId: input.appId },
      hostOptions(input.appId, input.dataDir),
      (current: Session, db: DatabaseSyncLike) => {
        const reasons = protectedRowRefusals(current, cfg.bot, input.probe, input.platform);
        if (reasons.length) return { publish: false, result: refused(reasons) };
        const at = now();
        const id = newMigrationId(at);
        const originalPresent = Object.prototype.hasOwnProperty.call(current, 'protectedResults');
        const originalValue = (current as { protectedResults?: unknown }).protectedResults;
        db.exec(MIGRATION_DDL);
        db.prepare('INSERT INTO ops_protected_migrations(id, session_id, original_present, original_value, state, applied_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, input.sessionId, originalPresent ? 1 : 0, JSON.stringify(originalValue ?? null), 'applied', at.toISOString());
        current.protectedResults = true;
        return { publish: true, result: { outcome: 'applied', migrationId: id, sessionId: input.sessionId, originalPresent, originalValue } };
      },
    );
  });
}

/** Roll back exactly one committed migration by id, inside the stop window. */
export function rollbackProtectedTopic(input: {
  appId: string;
  sessionId: string;
  migrationId: string;
  dataDir: string;
  window: StopWindow;
  probe?: ExecutorProbe;
  now?: () => Date;
}): ProtectedMigrationResult {
  const now = input.now ?? (() => new Date());
  const probe = input.probe ?? probePersistentBackendTarget;
  return input.window.hold(() => {
    const atRest = input.window.refusals();
    if (atRest.length) return refused(atRest);
    return runSessionRowStepUnowned<ProtectedMigrationResult>(
      { sessionId: input.sessionId, larkAppId: input.appId },
      hostOptions(input.appId, input.dataDir),
      (current: Session, db: DatabaseSyncLike) => {
        const no = (r: string) => ({ publish: false, result: refused([r]) });
        const hasTable = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='ops_protected_migrations'").get();
        if (!hasTable) return no('migration_unknown');
        const m = db.prepare('SELECT session_id, original_present, original_value, state FROM ops_protected_migrations WHERE id = ?')
          .get(input.migrationId) as { session_id: string; original_present: number; original_value: string; state: string } | undefined;
        if (!m) return no('migration_unknown');
        if (m.session_id !== input.sessionId) return no('migration_session_mismatch');
        if (m.state !== 'applied') return no(`migration_${m.state}`);
        // Commit order, not wall clock: rowid only grows with each insert.
        const latest = db.prepare('SELECT id FROM ops_protected_migrations WHERE session_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(input.sessionId) as { id: string };
        if (latest.id !== input.migrationId) return no('migration_superseded');
        if (current.protectedResults !== true) return no('row_changed_since_migration');
        const executor = executorRefusals(current, probe);
        if (executor.length) return { publish: false, result: refused(executor) };
        const present = m.original_present === 1;
        if (present) (current as { protectedResults?: unknown }).protectedResults = JSON.parse(m.original_value);
        else delete (current as { protectedResults?: unknown }).protectedResults;
        const changed = db.prepare("UPDATE ops_protected_migrations SET state = 'rolled_back', rolled_back_at = ? WHERE id = ? AND state = 'applied'")
          .run(now().toISOString(), input.migrationId);
        if (Number(changed.changes) !== 1) return no('migration_state_raced');
        return {
          publish: true,
          result: { outcome: 'rolled_back', migrationId: input.migrationId, sessionId: input.sessionId, restored: present ? JSON.parse(m.original_value) : 'absent' },
        };
      },
    );
  });
}
