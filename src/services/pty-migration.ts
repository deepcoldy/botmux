/**
 * bots.json legacy backendType ("pty" → "hc") auto-migration.
 *
 * Runs at daemon startup inside the shared cross-process file lock (multiple
 * per-bot daemons boot concurrently against the same bots.json). Rewrites
 * `backendType: "pty"` (case/space tolerant) to `"hc"` and preserves
 * `backendTypeMigratedFrom: "pty"` so OSC-CLI bots keep their tmux redirect
 * behavior until an operator explicitly updates `backendType`. The original
 * file is backed up once to `bots.json.bak-pty-v1` (0o600) before the first
 * rewrite.
 *
 * Idempotent: entries whose `backendType` is not the retired `"pty"` spelling
 * are skipped, so every subsequent boot is a no-op.
 */
import { promises as fsp, existsSync } from 'node:fs';
import { FileLockTimeoutError, withFileLock, type FileLockOptions } from '../utils/file-lock.js';
import { writeRawConfigAtomic } from './config-store.js';
import { isLegacyPtyBackend } from '../core/backend-type.js';
import { resolveBotsConfigPath } from './sandbox-migration.js';
import { logger } from '../utils/logger.js';

/** True only when `file` is a readable JSON array — the shape a bots.json
 *  backup must have to be a usable rollback copy. */
async function isJsonArrayFile(file: string): Promise<boolean> {
  try {
    return Array.isArray(JSON.parse(await fsp.readFile(file, 'utf-8')));
  } catch {
    return false;
  }
}

/**
 * Publish the one-time rollback backup at `bak` atomically with 0o600.
 *
 * A valid existing backup is kept (first-wins). A missing or corrupt canonical
 * backup (an interrupted copy / ENOSPC may have left a truncated file under the
 * final name on older runs) is replaced: bytes are copied to a same-directory
 * temp file, chmod'ed to 0o600 and validated as a JSON array BEFORE the atomic
 * rename, so a crash can never leave a half-written file at `bak` that later
 * boots mistake for a valid backup. The pre-migration `path` is still untouched
 * at this point, so the new copy is the correct rollback generation.
 */
async function ensurePtyBackup(path: string, bak: string): Promise<void> {
  if (existsSync(bak) && await isJsonArrayFile(bak)) {
    // A valid backup is kept first-wins, but an earlier interrupted chmod may
    // have left it group/world-readable; re-harden it (best effort).
    try { await fsp.chmod(bak, 0o600); } catch { /* read-only FS etc.; content is valid */ }
    return;
  }
  if (existsSync(bak)) {
    // Preserve the corrupt artifact for forensics; best-effort — the atomic
    // rename below replaces it even if this quarantine rename fails.
    const quarantined = `${bak}.corrupt-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    try { await fsp.rename(bak, quarantined); } catch { /* fall through to atomic replace */ }
  }
  const tmp = `${bak}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.copyFile(path, tmp);
    await fsp.chmod(tmp, 0o600);
    if (!await isJsonArrayFile(tmp)) throw new Error('pty backup failed JSON-array validation');
    await fsp.rename(tmp, bak); // same directory → atomic
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => { /* tmp may already be renamed */ });
  }
}

/**
 * Migrate every entry with legacy `backendType: "pty"` in `path` to `"hc"`.
 * Returns the appIds that were migrated (empty = file untouched). Never throws
 * on a malformed/missing file — migration must not brick daemon startup;
 * `loadBotConfigs` surfaces parse errors with better context right after.
 */
export async function migrateLegacyPtyConfigOnDisk(
  path: string,
  lockOpts?: FileLockOptions,
): Promise<{ migrated: string[]; lockBusy?: true }> {
  try {
    return await withFileLock(path, async () => {
      let raw: unknown;
      try { raw = JSON.parse(await fsp.readFile(path, 'utf-8')); } catch { return { migrated: [] }; }
      if (!Array.isArray(raw)) return { migrated: [] };
      const migrated: string[] = [];
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object') continue;
        if (!isLegacyPtyBackend((entry as Record<string, unknown>).backendType)) continue;
        const record = entry as Record<string, unknown>;
        record.backendType = 'hc';
        record.backendTypeMigratedFrom = 'pty';
        migrated.push(typeof record.larkAppId === 'string' ? record.larkAppId : '<unknown>');
      }
      if (!migrated.length) return { migrated };
      const bak = `${path}.bak-pty-v1`;
      await ensurePtyBackup(path, bak);
      await writeRawConfigAtomic(path, raw);
      logger.info(`[pty-migration] migrated legacy backendType=pty → hc for ${migrated.length} bot(s): ${migrated.join(', ')} (backup: ${bak})`);
      return { migrated };
    }, lockOpts);
  } catch (err) {
    logger.warn(`[pty-migration] skipped (${err instanceof Error ? err.message : String(err)})`);
    return err instanceof FileLockTimeoutError ? { migrated: [], lockBusy: true } : { migrated: [] };
  }
}

/** Delays of the background retries after the startup attempt found the
 *  bots.json lock busy (matching sandbox-migration). */
export const PTY_MIGRATION_RETRY_DELAYS_MS = [15_000, 60_000, 300_000] as const;

/**
 * Startup convenience: resolve the config path and migrate if present. A busy
 * lock is retried in the background instead of being skipped until the next
 * restart; the migration is idempotent, so whichever daemon gets the lock first
 * writes and the rest find nothing to do.
 */
export async function migrateLegacyPtyConfigAtStartup(
  opts: {
    retryDelaysMs?: readonly number[];
    schedule?: (fn: () => void, ms: number) => void;
    lockOpts?: FileLockOptions;
  } = {},
): Promise<void> {
  const path = resolveBotsConfigPath();
  if (!path) return;
  const delays = opts.retryDelaysMs ?? PTY_MIGRATION_RETRY_DELAYS_MS;
  const schedule = opts.schedule ?? ((fn, ms) => { setTimeout(fn, ms).unref?.(); });
  const attempt = async (retry: number): Promise<void> => {
    const result = await migrateLegacyPtyConfigOnDisk(path, opts.lockOpts);
    if (!result.lockBusy) return;
    const delay = delays[retry];
    if (delay === undefined) {
      logger.warn(`[pty-migration] bots.json lock still busy after ${retry} background retr${retry === 1 ? 'y' : 'ies'}; will try again on the next daemon start`);
      return;
    }
    logger.info(`[pty-migration] bots.json lock busy; retrying in ${Math.round(delay / 1000)}s`);
    schedule(() => { void attempt(retry + 1); }, delay);
  };
  await attempt(0);
}
