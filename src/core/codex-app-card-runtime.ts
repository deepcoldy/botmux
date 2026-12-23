import { join } from 'node:path';
import type { DaemonSession } from './types.js';
import type { CliId } from '../adapters/cli/types.js';
import { codexHome } from '../services/codex-paths.js';
import { openDatabaseSyncNow } from '../services/sqlite-compat.js';
import { isCodexReasoningEffort } from '../services/codex-reasoning-effort.js';
import { isRemoteBackendSession } from './persistent-backend.js';
import { isSharedAdoptSession } from './shared-adopt.js';

type Reading = { id: string; home: string; until: number; model?: string; effort?: string };
const readings = new WeakMap<DaemonSession, Reading>();

// A daemon can reattach to an older runner without ever seeing thread/start.
// Only consult the trusted local default home, by exact native thread ID.
// Never infer identity from another thread, the bot default or token accounting.
export function codexAppCardRuntime(ds: DaemonSession, cli: CliId | undefined = ds.session.cliId): DaemonSession {
  const id = ds.session.cliSessionId;
  if (cli !== 'codex-app' || !id || (ds.activeModel && ds.activeReasoningEffort)
    || ds.session.existingAppServerEndpoint || ds.session.cliConfigDir || ds.session.codexProfileHome
    || ds.session.cliInstanceBinding || ds.initConfig?.cliInstanceBinding || ds.initConfig?.cliConfigDir
    || ds.session.sandbox || ds.initConfig?.sandbox || isSharedAdoptSession(ds) || isRemoteBackendSession(ds)) return ds;
  const home = codexHome();
  if (ds.initConfig?.env?.CODEX_HOME && ds.initConfig.env.CODEX_HOME !== home) return ds;
  let entry = readings.get(ds);
  if (!entry || entry.id !== id || entry.home !== home || entry.until <= Date.now()) {
    entry = { id, home, until: Date.now() + 5000 };
    readings.set(ds, entry);
    const db = openDatabaseSyncNow(join(home, 'state_5.sqlite'), { readOnly: true });
    if (!db) return ds;
    try {
      db.exec('PRAGMA busy_timeout=0');
      const row = db.prepare('SELECT model, reasoning_effort FROM threads WHERE id = ?').get(id) as
        { model?: unknown; reasoning_effort?: unknown } | undefined;
      if (typeof row?.model === 'string' && row.model.length <= 256) {
        entry.model = row.model.trim();
        if (isCodexReasoningEffort(row.reasoning_effort)) entry.effort = row.reasoning_effort;
      }
    } catch { /* Optional index absent, busy, or from an older Codex. */ }
    finally { db.close(); }
  }
  if (!entry.model || (ds.activeModel && ds.activeModel !== entry.model)) return ds;
  return { ...ds, activeModel: entry.model, activeReasoningEffort: ds.activeReasoningEffort || entry.effort };
}
