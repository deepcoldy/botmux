/**
 * Enable protected result delivery on ONE existing topic of a bot that has been
 * switched to a protected (dual-model, receipt-only) Data MCP profile.
 *
 * `protectedResults` is frozen on a session at creation, so topics created
 * before the switch keep the old shape forever. This host command migrates one
 * explicitly named topic in place, or rolls one committed migration back.
 *
 * Exclusion: the write runs through {@link runSessionRowStepUnowned}, the same
 * owner-absent path as host `delete`/`prune`. A live daemon lease or fresh
 * descriptor refuses before the transaction; the lease is re-read inside
 * BEGIN IMMEDIATE, and a daemon load claims its lease inside its own BEGIN
 * IMMEDIATE. A start that completes before our transaction therefore makes the
 * step refuse; one that starts during it waits and loads the committed row.
 *
 * Everything else is host-resolved: the bot's effective config
 * ({@link loadBotConfigs}), the data dir (caller passes the CLI's resolved
 * dir), the frozen sandbox / credential-withholding shape of the row, and the
 * row's persistent execution target ({@link resolvePersistentBackendTarget} +
 * {@link probePersistentBackendTarget}).
 *
 * The migration record lives in `ops_protected_migrations` of the same
 * sessions.db and commits in the same transaction as the field change.
 */
import { randomBytes } from 'node:crypto';
import type { Session } from '../types.js';
import type { DatabaseSyncLike } from './sqlite-compat.js';
import { runSessionRowStepUnowned, type UnownedRowBlocked } from './session-store.js';
import { probeHolder } from './session-command-host.js';
import { normalizeSandboxMode, sandboxWithholdsBotSecret } from '../adapters/cli/sandbox-mode.js';
import { larkToolBindingEffective } from '../core/lark-tool-binding.js';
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
  plugins?: readonly string[];
  pluginRuntime?: Record<string, { env?: Record<string, string> } | undefined>;
}

const MIGRATION_DDL = `CREATE TABLE IF NOT EXISTS ops_protected_migrations(
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  original_present INTEGER NOT NULL,
  original_value TEXT,
  state TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  rolled_back_at TEXT)`;

/** Bot-level reasons the bot is not running a protected profile. */
export function protectedBotRefusals(bot: ProtectedTopicBotFacts | undefined): string[] {
  if (!bot) return ['bot_not_configured'];
  const reasons: string[] = [];
  if (bot.protectedResults !== true) reasons.push('bot_protected_results_off');
  if (!(bot.plugins ?? []).includes(PROTECTED_DATA_MCP_PLUGIN)) reasons.push('bot_data_mcp_not_enabled');
  const env = bot.pluginRuntime?.[PROTECTED_DATA_MCP_PLUGIN]?.env ?? {};
  if (env.DATA_MCP_MODEL_MODE !== 'dual') reasons.push('bot_data_mcp_not_dual');
  if (env.DATA_MCP_RESULT_DELIVERY_READ_POLICY !== 'receipt-only') reasons.push('bot_data_mcp_not_receipt_only');
  if (bot.larkToolBinding === false) reasons.push('bot_lark_tool_binding_off');
  let withholds = false;
  try { withholds = sandboxWithholdsBotSecret(bot as Parameters<typeof sandboxWithholdsBotSecret>[0]); } catch { withholds = false; }
  if (!withholds) reasons.push('bot_does_not_withhold_secret');
  return reasons;
}

export type ExecutorProbe = (target: PersistentBackendTarget) => SessionProbe;

/** Row-level reasons this frozen topic cannot be migrated right now. */
export function protectedRowRefusals(
  row: Session,
  probe: ExecutorProbe = probePersistentBackendTarget,
): string[] {
  const reasons: string[] = [];
  if (row.status === 'closed') reasons.push('row_closed');
  if (row.protectedResults === true) reasons.push('row_already_protected');
  let frozenMode: string;
  try { frozenMode = normalizeSandboxMode(row.sandbox); } catch { frozenMode = 'invalid'; }
  if (frozenMode !== 'oncall') reasons.push('row_sandbox_not_oncall');
  if (row.sandboxWithholdBotSecret !== true) reasons.push('row_secret_not_withheld');
  const facts = {
    chatId: row.chatId,
    apiOnly: (row as { apiOnly?: boolean }).apiOnly,
    headless: row.headless,
    adoptMode: !!(row as { adoptedFrom?: unknown }).adoptedFrom,
    backendType: row.backendType as Parameters<typeof larkToolBindingEffective>[0]['backendType'],
  };
  if (!larkToolBindingEffective(facts)) reasons.push('row_lark_tool_binding_not_managed');
  // Only executors the host can locate and probe are eligible; a PTY worker or
  // remote runner has no persistent target to prove gone.
  const backendType = row.backendType;
  if (!backendType || !isSuspendableBackendType(backendType)) {
    reasons.push('row_executor_not_locatable');
  } else {
    let state: SessionProbe;
    try {
      const target = resolvePersistentBackendTarget(backendType, row.sessionId, row.persistentBackendTarget);
      state = probe(target);
    } catch { state = 'unknown'; }
    if (state === 'exists') reasons.push('row_executor_alive');
    else if (state !== 'missing') reasons.push('row_executor_probe_failed');
  }
  return reasons;
}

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

/** Apply: one exact topic. `loadBot` is called INSIDE the transaction so a
 *  config switch that lands before commit is seen. */
export function enableProtectedTopic(input: {
  appId: string;
  sessionId: string;
  dataDir: string;
  loadBot: () => ProtectedTopicBotFacts | undefined;
  probe?: ExecutorProbe;
  now?: () => Date;
}): ProtectedMigrationResult {
  const now = input.now ?? (() => new Date());
  return runSessionRowStepUnowned<ProtectedMigrationResult>(
    { sessionId: input.sessionId, larkAppId: input.appId },
    hostOptions(input.appId, input.dataDir),
    (current: Session, db: DatabaseSyncLike) => {
      const reasons = [...protectedBotRefusals(input.loadBot()), ...protectedRowRefusals(current, input.probe)];
      if (reasons.length) return { publish: false, result: { outcome: 'refused', reasons } };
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
}

/** Roll back exactly one committed migration by id. */
export function rollbackProtectedTopic(input: {
  appId: string;
  sessionId: string;
  migrationId: string;
  dataDir: string;
  probe?: ExecutorProbe;
  now?: () => Date;
}): ProtectedMigrationResult {
  const now = input.now ?? (() => new Date());
  return runSessionRowStepUnowned<ProtectedMigrationResult>(
    { sessionId: input.sessionId, larkAppId: input.appId },
    hostOptions(input.appId, input.dataDir),
    (current: Session, db: DatabaseSyncLike) => {
      const hasTable = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='ops_protected_migrations'").get();
      if (!hasTable) return { publish: false, result: { outcome: 'refused', reasons: ['migration_unknown'] } };
      const m = db.prepare('SELECT session_id, original_present, original_value, state FROM ops_protected_migrations WHERE id = ?')
        .get(input.migrationId) as { session_id: string; original_present: number; original_value: string; state: string } | undefined;
      if (!m) return { publish: false, result: { outcome: 'refused', reasons: ['migration_unknown'] } };
      if (m.session_id !== input.sessionId) return { publish: false, result: { outcome: 'refused', reasons: ['migration_session_mismatch'] } };
      if (m.state !== 'applied') return { publish: false, result: { outcome: 'refused', reasons: [`migration_${m.state}`] } };
      const latest = db.prepare('SELECT id FROM ops_protected_migrations WHERE session_id = ? ORDER BY applied_at DESC, rowid DESC LIMIT 1')
        .get(input.sessionId) as { id: string };
      if (latest.id !== input.migrationId) return { publish: false, result: { outcome: 'refused', reasons: ['migration_superseded'] } };
      if (current.protectedResults !== true) return { publish: false, result: { outcome: 'refused', reasons: ['row_changed_since_migration'] } };
      const executor = protectedRowRefusals({ ...current, protectedResults: undefined } as Session, input.probe)
        .filter(r => r.startsWith('row_executor_'));
      if (executor.length) return { publish: false, result: { outcome: 'refused', reasons: executor } };
      const present = m.original_present === 1;
      if (present) (current as { protectedResults?: unknown }).protectedResults = JSON.parse(m.original_value);
      else delete (current as { protectedResults?: unknown }).protectedResults;
      const changed = db.prepare("UPDATE ops_protected_migrations SET state = 'rolled_back', rolled_back_at = ? WHERE id = ? AND state = 'applied'")
        .run(now().toISOString(), input.migrationId);
      if (Number(changed.changes) !== 1) return { publish: false, result: { outcome: 'refused', reasons: ['migration_state_raced'] } };
      return {
        publish: true,
        result: { outcome: 'rolled_back', migrationId: input.migrationId, sessionId: input.sessionId, restored: present ? JSON.parse(m.original_value) : 'absent' },
      };
    },
  );
}
