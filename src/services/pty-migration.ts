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
import { promises as fsp } from 'node:fs';
import { dirname, basename, join } from 'node:path';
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

/** Strict existence check: ENOENT → false; any other stat error (EACCES/…) is
 *  rethrown rather than folded into "absent" (which would skip hardening and
 *  then replace a backup we could not even stat). */
async function backupExists(file: string): Promise<boolean> {
  try {
    await fsp.stat(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
    throw err;
  }
}

/** Classify an EXISTING canonical backup. A successful read that is not a JSON
 *  array is `corrupt` (safe to replace). A read/IO failure (EACCES/EIO/…) is
 *  rethrown: it must never be folded into "corrupt", or an unreadable-but-valid
 *  first-version backup would be atomically overwritten and its rollback content
 *  lost. ENOENT (vanished under the lock) is treated as corrupt/missing. */
async function classifyExistingBackup(file: string): Promise<'valid' | 'corrupt'> {
  let text: string;
  try {
    text = await fsp.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return 'corrupt';
    throw err;
  }
  try {
    return Array.isArray(JSON.parse(text)) ? 'valid' : 'corrupt';
  } catch {
    return 'corrupt';
  }
}

/** Remove `${bak}.tmp-*` fragments left by a process killed mid-backup. These
 *  are incomplete copies of a secret-bearing bots.json; we hold the bots.json
 *  lock, so no other migrator can own one of these temp names concurrently.
 *  If unlink fails, lock it down to 0o600; a failure there must surface rather
 *  than leave a world-readable credential fragment behind. */
async function sweepStaleTempBackups(bak: string): Promise<void> {
  const dir = dirname(bak);
  const prefix = `${basename(bak)}.tmp-`;
  // Enumeration failure propagates (fail-closed): a directory that is
  // list-denied but writable could otherwise let us migrate while a broad stale
  // credential fragment stays behind.
  const entries = await fsp.readdir(dir);
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = join(dir, name);
    try {
      await fsp.unlink(full);
    } catch {
      await fsp.chmod(full, 0o600);
      logger.warn(`[pty-migration] removed stale backup temp failed; locked down ${full} to 0600`);
    }
  }
}

/**
 * Publish the one-time rollback backup at `bak` with mode 0o600.
 *
 * Two independent hardening phases run EVEN IF the other fails, so one fault
 * can't skip the cleanup of the other artifact:
 *   Phase A — known canonical backup: strict chmod 0600, then classify. A read
 *             error preserves the file (never overwrite a valid first backup).
 *   Phase B — sweep stale `${bak}.tmp-*` fragments (readdir/unlink).
 * Errors are aggregated: the canonical error stays primary; a sweep failure is
 * logged as secondary. Only when both phases succeed do we either keep a valid
 * canonical backup (first-wins) or publish a fresh 0600 temp + atomic rename.
 *
 * The new temp is created with mode 0o600 from the first byte (`wx`), so a
 * crash before its explicit chmod still leaves a 0600 file. The pre-migration
 * `path` is untouched here, so the published copy is the correct rollback gen.
 */
async function ensurePtyBackup(path: string, bak: string): Promise<void> {
  // Phase A: secure + classify the KNOWN canonical backup first.
  let canonicalExists = false;
  let canonicalValid = false;
  let primaryError: unknown;
  try {
    canonicalExists = await backupExists(bak);
    if (canonicalExists) {
      await fsp.chmod(bak, 0o600); // strict
      canonicalValid = (await classifyExistingBackup(bak)) === 'valid';
    }
  } catch (err) {
    primaryError = err;
  }

  // Phase B: always attempt stale-temp cleanup, even if Phase A failed.
  let sweepError: unknown;
  try {
    await sweepStaleTempBackups(bak);
  } catch (err) {
    sweepError = err;
    if (primaryError === undefined) primaryError = err;
  }

  // Fail closed: any hardening error aborts before replacement / config write.
  if (primaryError !== undefined) {
    if (sweepError !== undefined && sweepError !== primaryError) {
      logger.warn(`[pty-migration] stale temp sweep also failed after backup error: ${sweepError instanceof Error ? sweepError.message : String(sweepError)}`);
    }
    throw primaryError;
  }

  if (canonicalExists && canonicalValid) return; // first-version backup preserved

  const tmp = `${bak}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const bytes = await fsp.readFile(path);
    // mode 0o600 is applied at creation; 0600 has no group/other bits, so umask
    // cannot broaden it. flag 'wx' fails on a pre-existing/symlink path.
    await fsp.writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
    await fsp.chmod(tmp, 0o600);
    if (!await isJsonArrayFile(tmp)) throw new Error('pty backup failed JSON-array validation');
    await fsp.rename(tmp, bak); // same directory → atomic replace of any corrupt bak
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
