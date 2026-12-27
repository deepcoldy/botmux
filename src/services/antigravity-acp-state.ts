/** Keep each Botmux topic's Antigravity restart recovery database private.
 * ACP accepts `--app-data-dir` and the native TUI accepts `--app_data_dir`;
 * HOME and ~/.gemini/config (rules, MCP and provider configuration) stay
 * unchanged while shared auth/settings/onboarding files are linked into the
 * topic store. */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME,
  ANTIGRAVITY_SHARED_OAUTH_BASENAMES,
  ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME,
  ANTIGRAVITY_UNIFIED_SESSION_BASENAME,
  resolveAntigravityCredentialLayoutFromCliDir,
  selectAntigravityTokenPath,
} from './antigravity-credentials.js';
import {
  parseAntigravityTokenRaw,
  type ParsedAntigravityTokenFile,
} from './antigravity-accounts.js';
import { openDatabaseSyncOrThrow } from './sqlite-compat.js';
import { ensureAntigravityMcpConfigSafe } from './antigravity-mcp-config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { FileLockTimeoutError, withFileLock } from '../utils/file-lock.js';
import { readProcessStartIdentity } from '../utils/process-identity.js';
import { PROCESS_TABLE_MAX_BUFFER } from '../utils/exec-limits.js';

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** Inspect the whole owned group: an exited/zombie leader may leave live tools.
 * Unknown evidence must keep the lease closed. No signals are sent here. */
function nativeGroupHasLiveMembers(pgid: number): boolean | undefined {
  try {
    if (process.platform === 'linux') {
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
          if (fields.length < 3) return undefined;
          if (Number(fields[2]) === pgid && fields[0] !== 'Z' && fields[0] !== 'X') return true;
        } catch (error) {
          if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
        }
      }
      return false;
    }
    if (process.platform === 'darwin') {
      const table = execFileSync('/bin/ps', ['-axo', 'pid=,pgid=,stat='], {
        encoding: 'utf8', timeout: 2_000, maxBuffer: PROCESS_TABLE_MAX_BUFFER,
        stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      }).trim();
      if (!table) return undefined;
      for (const line of table.split('\n')) {
        const match = /^\s*\d+\s+(\d+)\s+(\S+)\s*$/.exec(line);
        if (!match) return undefined;
        if (Number(match[1]) === pgid && !/^[ZX]/.test(match[2]!)) return true;
      }
      return false;
    }
  } catch { /* Incomplete scans are not evidence of quiescence. */ }
  return undefined;
}

/** Only a creation started in this empty topic store may be recovered without
 * a host ID. Never select an arbitrary/latest conversation from an old store. */
function recoverNativeSession(root: string, sessionId: string, supplied?: string): string | undefined {
  const saved = join(root, 'native-session.json');
  if (existsSync(saved)) {
    const record = JSON.parse(readFileSync(saved, 'utf8')) as { sessionId?: unknown; nativeSessionId?: unknown };
    if (record.sessionId !== sessionId || typeof record.nativeSessionId !== 'string' || !SAFE_ID.test(record.nativeSessionId)
      || (supplied !== undefined && supplied !== record.nativeSessionId)) throw new Error('Antigravity saved native session identity differs');
    return record.nativeSessionId;
  }
  if (supplied !== undefined) return supplied;
  const pending = join(root, 'session-new-pending.json');
  if (!existsSync(pending)) return;
  const record = JSON.parse(readFileSync(pending, 'utf8')) as { sessionId?: unknown };
  if (record.sessionId !== sessionId) throw new Error('Invalid Antigravity pending session ownership');
  const dir = join(root, 'conversations');
  const files = existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.db')) : [];
  if (files.length === 0) return;
  if (files.length !== 1) throw new Error('Antigravity pending native session identity is ambiguous');
  const id = files[0]!.slice(0, -3);
  const path = join(dir, files[0]!);
  if (!SAFE_ID.test(id) || !lstatSync(path).isFile()) throw new Error('Invalid Antigravity pending native session');
  // Use a normal connection, as for import: a crash may leave a committed WAL
  // whose index needs initializing. The topic lease already proves no writer.
  const db = openDatabaseSyncOrThrow(path);
  let empty = false;
  try {
    const rows = db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
    if (rows.length !== 1 || Object.values(rows[0]!)[0] !== 'ok') throw new Error('Antigravity pending conversation is corrupt');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    empty = tables.length === 0;
  } finally { db.close(); }
  if (empty) {
    // session/new can be interrupted between opening SQLite and its first
    // schema transaction. Keep the complete original (including sidecars) for
    // inspection, then let the same topic retry creation from an empty store.
    const archive = join(root, `.abandoned-new-${randomUUID()}`);
    mkdirSync(archive, { mode: 0o700 });
    atomicWriteFileSync(join(archive, 'recovery.json'), JSON.stringify({
      sessionId, nativeSessionId: id, reason: 'session/new interrupted before schema initialization',
      archivedAt: new Date().toISOString(),
    }), { mode: 0o600 });
    renameSync(dir, join(archive, 'conversations'));
    return;
  }
  return id;
}

/** Native ACP expects a RELATIVE name below ~/.gemini, not an absolute path. */
export function antigravityAcpStateName(sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw new Error('Invalid Antigravity topic identity');
  return `antigravity-cli/botmux-acp/${sessionId}`;
}

export function antigravityAcpStateDir(sessionId: string, home = homedir()): string {
  return join(home, '.gemini', antigravityAcpStateName(sessionId));
}

/** Native terminal TUI accepts the same RELATIVE name via `--app_data_dir`. */
export function antigravityTerminalStateName(sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw new Error('Invalid Antigravity topic identity');
  return `antigravity-cli/botmux-terminal/${sessionId}`;
}

export function antigravityTerminalStateDir(sessionId: string, home = homedir()): string {
  return join(home, '.gemini', antigravityTerminalStateName(sessionId));
}

/** An isolated store is authoritative once created; never fall back to global
 * history on a missing/corrupt isolated file. Used by host-side readers too. */
export function antigravitySessionStateDir(sessionId: string, home = homedir(), mapPath = (path: string) => path): string {
  if (SAFE_ID.test(sessionId)) {
    for (const isolated of [antigravityAcpStateDir(sessionId, home), antigravityTerminalStateDir(sessionId, home)]) {
      if (existsSync(mapPath(join(isolated, '.store-ready')))) return isolated;
    }
  }
  return join(home, '.gemini', 'antigravity-cli');
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Exact relative link text the host-link loop writes for the unified selector
 * (`<root>` is `…/antigravity-cli/botmux-{terminal,acp}/<id>`, so two levels up
 * is the shared CLI dir). A symlink at the flag name is only considered
 * Botmux-owned when its readlink text is this exact mirror; a foreign absolute
 * or differently-targeted symlink is agy/user state and must never be removed.
 */
function botmuxUnifiedFlagMirrorTarget(): string {
  return join('..', '..', ANTIGRAVITY_UNIFIED_SESSION_BASENAME);
}

function isBotmuxUnifiedFlagMirror(flagTarget: string, st: Stats): boolean {
  if (!st.isSymbolicLink()) return false;
  try {
    return readlinkSync(flagTarget) === botmuxUnifiedFlagMirrorTarget();
  } catch {
    return false;
  }
}

/**
 * Converge the isolated unified selector flag with the host's selected slot.
 *
 * A persistent topic store is prepared/synced repeatedly as the host layout
 * changes. An earlier prepare may have synthesized an EMPTY regular flag while
 * the host was unified-only; if the host later gains a non-empty legacy token
 * (policy flips back to legacy), that stale flag would keep agy on the unified
 * identity while account switching/rotation writes legacy. Reconcile removes
 * the stale selector in that direction.
 *
 * Ownership boundary (never touch host state — every path is inside `root`):
 *  - only a symlink whose readlink is the exact Botmux mirror (`../../<flag>`)
 *    is removed/repaired; a foreign symlink (absolute path or other target) is
 *    preserved even when it dangles;
 *  - a regular file is removed only when empty, which is exactly the marker
 *    shape Botmux synthesizes; a non-empty regular marker is real marker/session
 *    state agy or the user wrote inside the isolated store and is preserved.
 */
function reconcileUnifiedSessionFlag(root: string, hostSelectsUnified: boolean): void {
  const flagTarget = join(root, ANTIGRAVITY_UNIFIED_SESSION_BASENAME);
  let st: Stats | undefined;
  try {
    st = lstatSync(flagTarget);
  } catch {
    st = undefined;
  }
  const isMirror = st ? isBotmuxUnifiedFlagMirror(flagTarget, st) : false;

  if (hostSelectsUnified) {
    if (st) {
      // A dangling BOTMUX mirror means the host flag it mirrored is gone; a
      // consumer that stats the link sees ENOENT and would not select unified
      // even with the force env. Replace only our own dangling mirror with a
      // concrete empty marker. A valid mirror and any foreign link are kept.
      if (isMirror && !existsSync(flagTarget)) {
        try { unlinkSync(flagTarget); } catch { /* raced; re-check below */ }
        if (!lstatExists(flagTarget)) {
          atomicWriteFileSync(flagTarget, '', { mode: 0o600, durable: true });
        }
      }
      return;
    }
    // Absent: synthesize an empty marker when the unified token is present (the
    // link loop above links it when the host has it).
    const tokenTarget = join(root, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME);
    if (lstatExists(tokenTarget)) {
      atomicWriteFileSync(flagTarget, '', { mode: 0o600, durable: true });
    }
    return;
  }

  if (!st) return;
  if (st.isSymbolicLink()) {
    // Remove only the canonical Botmux mirror (in this branch it is necessarily
    // dangling, since a live host flag would select unified). Foreign links stay.
    if (isMirror) unlinkSync(flagTarget);
    return;
  }
  if (st.isFile()) {
    try {
      if (statSync(flagTarget).size === 0) unlinkSync(flagTarget);
    } catch {
      // Uncertain (e.g. raced replacement): leave the marker rather than risk
      // deleting a foreign file. The next reconcile retries.
    }
  }
}

const ANTIGRAVITY_RELINKABLE_OAUTH_TOKEN_BASENAMES = new Set<string>([
  ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME,
  ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME,
]);

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null | undefined)?.code;
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Outcome of a first-create attempt. `created` means this call published the
 * symlink; `existing` means a concurrent creator won and `stat` describes the
 * path left behind; `missing` means the EEXIST racing link had already vanished
 * (the caller should retry rather than treat the path as linked).
 */
export type SymlinkCreateOutcome =
  | { status: 'created' }
  | { status: 'existing'; stat: Stats }
  | { status: 'missing' };

/**
 * Create `target` as a symlink to `linkTarget`, recovering from a concurrent
 * creator's `EEXIST` by re-lstat. The fs ops are injectable so the EEXIST
 * branch is deterministically testable.
 */
export function createSymlinkOrRecover(
  target: string,
  linkTarget: string,
  ops: { lstat: typeof lstatSync; symlink: typeof symlinkSync } = { lstat: lstatSync, symlink: symlinkSync },
): SymlinkCreateOutcome {
  try {
    ops.symlink(linkTarget, target);
    return { status: 'created' };
  } catch (err) {
    if (errnoCode(err) !== 'EEXIST') throw err;
  }
  try {
    return { status: 'existing', stat: ops.lstat(target) };
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { status: 'missing' };
    throw err;
  }
}

/**
 * Bounded first-create for an absent target. Reuses the explicit
 * created/existing/missing outcome: a vanished racing link is retried up to
 * `maxAttempts`; exhaustion is a hard failure rather than silently returning
 * as if the link existed.
 */
export function createFirstLinkBounded(
  target: string,
  linkTarget: string,
  maxAttempts = 4,
  ops?: { lstat: typeof lstatSync; symlink: typeof symlinkSync },
): { kind: 'created' } | { kind: 'existing'; stat: Stats } | { kind: 'failed' } {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const outcome = ops
      ? createSymlinkOrRecover(target, linkTarget, ops)
      : createSymlinkOrRecover(target, linkTarget);
    if (outcome.status === 'created') return { kind: 'created' };
    if (outcome.status === 'existing') return { kind: 'existing', stat: outcome.stat };
    // status 'missing': the EEXIST racer's link vanished; retry.
  }
  const finalStat = lstatOrUndefined(target);
  if (finalStat) return { kind: 'existing', stat: finalStat };
  return { kind: 'failed' };
}

export type DetachedCommitOutcome = 'committed' | 'aborted' | 'restored-detached';

interface DetachedCommitOps {
  lstat: typeof lstatSync;
  stat: typeof statSync;
  read: typeof readFileSync;
  symlink: typeof symlinkSync;
  rename: typeof renameSync;
  unlink: typeof unlinkSync;
}

const DEFAULT_COMMIT_OPS: DetachedCommitOps = {
  lstat: lstatSync,
  stat: statSync,
  read: readFileSync,
  symlink: symlinkSync,
  rename: renameSync,
  unlink: unlinkSync,
};

/** Canonical lowercase v4 UUID produced by randomUUID(). */
const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Exact owned-backup filename for a shared basename: `.file.backup-<uuid>`. */
function ownedBackupNamePattern(file: string): RegExp {
  return new RegExp(`^\\.${escapeRegExp(file)}\\.backup-${UUID_PATTERN}$`);
}

/**
 * Whether the surviving `target` after an EEXIST is a usable credential: a
 * regular file that parses as a token, or a symlink resolving to a regular
 * file. A dangling link, directory, unreadable or invalid content is not
 * usable, so the backed-up detached credential must be restored instead of
 * deleted.
 */
function survivingTargetUsable(target: string, ops: DetachedCommitOps): boolean {
  let st: Stats;
  try {
    st = ops.lstat(target);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) {
    try {
      return ops.stat(target).isFile();
    } catch {
      return false;
    }
  }
  if (!st.isFile()) return false;
  try {
    return parseAntigravityTokenRaw(ops.read(target, 'utf8')).ok;
  } catch {
    return false;
  }
}

/**
 * Replace a detached regular token `target` with a relative symlink to `source`
 * using a move-aside protocol that never unconditionally overwrites a live
 * file:
 *
 *  1. Validate `source` resolves (following symlinks) to a regular file. A host
 *     token that is itself a symlink to a regular token is supported.
 *  2. Atomically `rename(target, backup)` — the detached inode is preserved at
 *     the backup path instead of being unlinked by a symlink-over-rename.
 *  3. `symlink(linkTarget, target)`; `EEXIST` means a concurrent writer published
 *     a newer file after the move — keep it and discard our backup.
 *  4. Verify the link resolves to a regular host file; on success drop backup.
 *  5. If the link dangles, re-check the host (it may have been recreated); only
 *     when it is still unavailable atomically `rename(backup, target)` to
 *     restore the detached credential. A restore failure throws with the backup
 *     retained — never reported as success.
 *
 * Injectable ops make every interleaving deterministic.
 */
export function commitDetachedTokenLink(input: {
  source: string;
  target: string;
  backup: string;
  linkTarget: string;
  /** Identity of the target inode that was classified/read. */
  pinned?: { dev: number; ino: number };
}, ops: DetachedCommitOps = DEFAULT_COMMIT_OPS): DetachedCommitOutcome {
  // 1. Host must be a resolvable regular file (symlinked host token allowed).
  let hostStat: Stats;
  try {
    hostStat = ops.stat(input.source);
  } catch {
    return 'aborted';
  }
  if (!hostStat.isFile()) return 'aborted';

  // 2. Move the detached file aside; its inode survives at `backup`.
  try {
    ops.rename(input.target, input.backup);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return 'aborted';
    throw err;
  }

  // 2b. Generation check: if the inode now at `backup` is not the one we
  // classified, a concurrent writer published a newer file in the move window.
  // Restore that newer file to `target` and abort instead of discarding it.
  if (input.pinned) {
    let backupStat: Stats | undefined;
    try {
      backupStat = ops.stat(input.backup);
    } catch {
      backupStat = undefined;
    }
    if (!backupStat || backupStat.dev !== input.pinned.dev || backupStat.ino !== input.pinned.ino) {
      // Move the concurrently-published inode back; a failure must propagate
      // (backup retained for the next prepare's recovery sweep), never report
      // a silent abort that lets prepare mark the session ready.
      ops.rename(input.backup, input.target);
      return 'aborted';
    }
  }

  // 3. Install the link. EEXIST => a concurrent publisher owns target now.
  try {
    ops.symlink(input.linkTarget, input.target);
  } catch (err) {
    if (errnoCode(err) !== 'EEXIST') {
      // Best-effort put the detached file back before propagating.
      try { ops.rename(input.backup, input.target); } catch { /* backup retained */ }
      throw err;
    }
    // Keep the backup only when the surviving target is a usable credential.
    // If the winner is a dangling link / directory / invalid content, our
    // backup may be the sole good copy: restore it over the bad target.
    if (survivingTargetUsable(input.target, ops)) {
      try { ops.unlink(input.backup); } catch { /* cleanup */ }
      return 'aborted';
    }
    ops.rename(input.backup, input.target);
    return 'restored-detached';
  }

  // 4. Link must resolve to the host regular file.
  let resolves = false;
  try {
    resolves = ops.stat(input.target).isFile();
  } catch {
    resolves = false;
  }
  if (resolves) {
    try { ops.unlink(input.backup); } catch { /* cleanup */ }
    return 'committed';
  }

  // 5. Dangling. If the host was recreated in the window, the link is valid now.
  try {
    if (ops.stat(input.source).isFile() && ops.stat(input.target).isFile()) {
      try { ops.unlink(input.backup); } catch { /* cleanup */ }
      return 'committed';
    }
  } catch { /* host still unavailable -> restore */ }

  // Restore the moved-aside detached credential atomically over the dangling link.
  ops.rename(input.backup, input.target);
  return 'restored-detached';
}

type BackupRecoveryOps = Pick<DetachedCommitOps, 'stat' | 'rename' | 'unlink'> & {
  lstat: typeof lstatSync;
  readdir: typeof readdirSync;
};

const DEFAULT_BACKUP_RECOVERY_OPS: BackupRecoveryOps = {
  lstat: lstatSync,
  stat: statSync,
  rename: renameSync,
  unlink: unlinkSync,
  readdir: readdirSync,
};

export type BackupRecoveryOutcome = 'none' | 'restored' | 'removed-stale';

/**
 * Recover an owned `.${file}.backup-<canonical-uuid>` left by a process that
 * died inside the move-aside commit (or whose restore failed). Runs before
 * normal linking on every prepare/sync so a durable backup is never orphaned
 * while the credential is unavailable.
 *
 * Only Botmux-generated UUID names are considered; a manual
 * `.file.backup-before-*` file is left untouched. Fail-closed rules (the backup
 * may be the only copy of a credential):
 *  - more than one owned backup for the same basename -> throw (ambiguous);
 *  - an owned backup leaf is not a regular non-symlink file -> throw;
 *  - target absent or a dangling symlink -> atomically restore the backup;
 *  - target is a valid resolving link -> the commit had completed, drop backup;
 *  - target is a regular file alongside a backup -> ambiguous/concurrent writer,
 *    throw rather than overwrite a possibly-newer credential.
 */
export function recoverDetachedTokenBackup(
  root: string,
  file: string,
  ops: BackupRecoveryOps = DEFAULT_BACKUP_RECOVERY_OPS,
): BackupRecoveryOutcome {
  const owned = ownedBackupNamePattern(file);
  let names: string[];
  try {
    names = ops.readdir(root) as string[];
  } catch {
    return 'none';
  }
  const backups = names.filter(name => owned.test(name));
  if (backups.length === 0) return 'none';
  if (backups.length > 1) {
    throw new Error(`Multiple Antigravity token backups found for ${file}; refusing to choose a credential`);
  }
  const backup = join(root, backups[0]!);
  const target = join(root, file);

  // An owned backup must be a regular file we moved aside; a symlink at this
  // name is foreign/suspicious and must not be followed or deleted.
  let backupSt: Stats;
  try {
    backupSt = ops.lstat(backup);
  } catch {
    return 'none';
  }
  if (backupSt.isSymbolicLink() || !backupSt.isFile()) {
    throw new Error(`Antigravity token backup ${backups[0]} is not a regular file; refusing to touch it`);
  }

  let targetSt: Stats | undefined;
  try {
    targetSt = ops.lstat(target);
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') throw err;
    targetSt = undefined;
  }

  if (!targetSt) {
    // Crash after move-aside (or a failed restore): backup is the only credential.
    ops.rename(backup, target);
    return 'restored';
  }

  if (targetSt.isSymbolicLink()) {
    let resolves = false;
    try {
      resolves = ops.stat(target).isFile();
    } catch {
      resolves = false;
    }
    if (resolves) {
      // Commit had installed a valid host link; the backup is redundant.
      ops.unlink(backup);
      return 'removed-stale';
    }
    // Dangling link: atomically replace it with the backed-up credential.
    ops.rename(backup, target);
    return 'restored';
  }

  // A regular (or non-link) target coexisting with a backup is ambiguous: a
  // concurrent writer may have published it. Fail closed for inspection.
  throw new Error(`Antigravity token backup for ${file} exists alongside an existing file; refusing to overwrite`);
}

/**
 * Decision for a detached regular OAuth token that the link layer is about to
 * replace with the host symlink. The caller's rename destroys the detached
 * file, so only POSITIVE proof that the host copy is the authoritative same
 * generation / a different current account justifies `replace`; every
 * identity/order uncertainty is `preserve`.
 *
 * The link layer never writes the host token: locked cross-topic promotion and
 * slot normalization belong to the account service (which owns the vault lock
 * and `normalizeLiveTokenForSlot`). Keeping this path read-only removes the
 * concurrent lost-update surface.
 *
 * Inputs are raw file contents; `undefined` means the read failed (EACCES,
 * vanished, …). Returns:
 *  - `replace`  : safe to destroy the detached file and link the host copy
 *  - `preserve` : keep the detached regular file (no destruction)
 */
export type DetachedTokenConvergence = 'replace' | 'preserve';

type TokenIdentityState = 'same' | 'different' | 'unknown';

/**
 * Three-state account identity. Both normalized emails present is the only
 * definitive "different account" signal; a matching non-empty refresh token
 * proves the same generation when an email is missing on either side. Anything
 * else (email-less with no RT match, one side access-only) is `unknown`, never
 * treated as a host account switch.
 */
function tokenIdentityState(detached: ParsedAntigravityTokenFile, host: ParsedAntigravityTokenFile): TokenIdentityState {
  const detachedEmail = detached.normalizedEmail;
  const hostEmail = host.normalizedEmail;
  if (detachedEmail && hostEmail) return detachedEmail === hostEmail ? 'same' : 'different';
  if (detached.refreshToken && host.refreshToken && detached.refreshToken === host.refreshToken) return 'same';
  return 'unknown';
}

export function classifyDetachedTokenConvergence(input: {
  detachedRaw: string | undefined;
  hostRaw: string | undefined;
}): DetachedTokenConvergence {
  // Host unreadable / vanished: the symlink would dangle or be unreadable, and
  // the detached file may be the only working credential.
  if (input.hostRaw === undefined) return 'preserve';
  // Cannot even read the detached file: leave it in place rather than destroy.
  if (input.detachedRaw === undefined) return 'preserve';
  const detached = parseAntigravityTokenRaw(input.detachedRaw);
  const host = parseAntigravityTokenRaw(input.hostRaw);
  // A detached file that is not a usable token is corrupt/opaque state; the
  // original link behavior replaces it with the readable host copy.
  if (!detached.ok) return 'replace';
  // A valid detached credential but an unparseable host cannot be proven
  // authoritative: preserve the working credential.
  if (!host.ok) return 'preserve';
  const identity = tokenIdentityState(detached.token, host.token);
  // Definitive host account switch (both emails present and differ): the core
  // stale-account bug this PR fixes.
  if (identity === 'different') return 'replace';
  // Same rotation generation proven by an identical NON-EMPTY refresh token.
  // An empty RT (access-only envelope) cannot prove a generation, so it never
  // justifies destruction.
  if (
    identity === 'same'
    && detached.token.refreshToken !== ''
    && detached.token.refreshToken === host.token.refreshToken
  ) {
    return 'replace';
  }
  // Unknown identity (email missing without RT match), same-email but rotated
  // RT, or access-only matrices: preserve and let account-service reconciliation
  // / the follow-up locked promotion converge later. Access-token expiry is not
  // a durable generation number and must not drive a destructive replace.
  return 'preserve';
}

/**
 * Link a shared host Antigravity file into an isolated topic store, and
 * converge detached regular OAuth token files back to the host.
 *
 * `agy` refreshes OAuth tokens via temp-file + `rename()`, which replaces a
 * Botmux-created symlink with a standalone regular file. A later host account
 * switch updates only `~/.gemini/antigravity-cli/`, so old isolated topics can
 * stay on the stale account across `/restart`. For a detached regular token
 * while the host source exists, `classifyDetachedTokenConvergence` decides
 * whether replacing it with the host relative symlink is safe. The replace
 * uses a sibling temp symlink + `renameSync`, leaving no missing-token window.
 *
 * The link layer never writes/deletes token content: uncertain cases keep the
 * detached file, and the host source being absent is a no-op. Foreign symlinks,
 * directories and non-OAuth-token regular files are always preserved. Locked
 * cross-topic promotion of a newer rotated credential to the host/vault is a
 * separate account-service follow-up.
 */
function ensureSharedAntigravityFileLink(shared: string, root: string, file: string): void {
  const source = join(shared, file);
  const target = join(root, file);
  const isRelinkableToken = ANTIGRAVITY_RELINKABLE_OAUTH_TOKEN_BASENAMES.has(file);
  // Recover a backup left by a crashed/failed move-aside commit first, even if
  // the host source is currently absent. A failure here (ambiguous backups,
  // conflicting target) throws so prepare never reports ready without a usable
  // credential.
  if (isRelinkableToken) recoverDetachedTokenBackup(root, file);
  if (!existsSync(source)) {
    // Missing host source: never delete isolated state here. Non-token shared
    // files keep the historical no-op; detached tokens are preserved so a
    // topic-local credential and its selector stay consistent.
    return;
  }
  const linkTarget = join('..', '..', file);
  let st = lstatOrUndefined(target);
  if (!st) {
    const created = createFirstLinkBounded(target, linkTarget);
    if (created.kind === 'created') return; // this call created the symlink
    if (created.kind === 'failed') {
      throw new Error(`Antigravity shared token link could not be created after retries: ${target}`);
    }
    st = created.stat; // a concurrent creator won the race; converge below
  }
  if (!isRelinkableToken || !st.isFile()) return;
  let hostRaw: string | undefined;
  let detachedRaw: string | undefined;
  let pinnedTarget: { dev: number; ino: number } | undefined;
  try {
    hostRaw = readFileSync(source, 'utf8');
  } catch {
    hostRaw = undefined;
  }
  try {
    const detachedStat = lstatSync(target);
    pinnedTarget = { dev: detachedStat.dev, ino: detachedStat.ino };
    detachedRaw = readFileSync(target, 'utf8');
  } catch {
    detachedRaw = undefined;
  }
  if (classifyDetachedTokenConvergence({ detachedRaw, hostRaw }) === 'preserve') return;
  // Move-aside commit: the detached inode is preserved at `backup` until the
  // host link is verified; restore is an atomic rename (no content rewrite).
  const backup = join(root, `.${file}.backup-${randomUUID()}`);
  commitDetachedTokenLink({ source, target, backup, linkTarget, pinned: pinnedTarget });
}

function linkSharedAntigravityFiles(shared: string, root: string, includeTuiCache: boolean): void {
  // The CLI's file-fallback OAuth identity (legacy single file and the agy
  // >=1.5.30 unified pair), MCP OAuth tokens and user settings remain shared;
  // never link conversations, summaries, presence locks, history or the brain tree.
  // Relative targets keep links valid across symlinked homes and sandbox overlays.
  // Each basename is linked only when present, so old/new layouts and coexistence
  // are all handled without failing on a missing flavor.
  for (const file of [...ANTIGRAVITY_SHARED_OAUTH_BASENAMES, 'mcp_oauth_tokens.json', 'settings.json', 'installation_id']) {
    ensureSharedAntigravityFileLink(shared, root, file);
  }
  // Keep the isolated selector aligned with the host's selected slot across
  // repeated prepares/syncs, including migrating a stale synthesized flag away
  // when the host layout flips back to legacy. See reconcileUnifiedSessionFlag
  // for the ownership boundary. Never touch the shared host file.
  const hostLayout = resolveAntigravityCredentialLayoutFromCliDir(shared);
  const hostSelectsUnified = selectAntigravityTokenPath(hostLayout) === hostLayout.unifiedTokenPath;
  reconcileUnifiedSessionFlag(root, hostSelectsUnified);
  if (!includeTuiCache) return;
  // Native TUI checks cache/onboarding.json on startup; without it every fresh
  // isolated topic blocks on the interactive onboarding / Terms wizard.
  for (const file of ['onboarding.json', 'default_project_id.txt']) {
    const source = join(shared, 'cache', file);
    const target = join(root, 'cache', file);
    if (existsSync(source) && !lstatExists(target)) {
      mkdirSync(join(root, 'cache'), { recursive: true, mode: 0o700 });
      symlinkSync(join('..', '..', '..', 'cache', file), target);
    }
  }
}

function importExactAntigravityConversation(sourceRoot: string, root: string, id: string): void {
  const source = join(sourceRoot, 'conversations', `${id}.db`);
  if (!existsSync(source)) throw new Error('Antigravity saved conversation is unavailable; refusing to start a replacement conversation');
  const conversations = join(root, 'conversations');
  const target = join(conversations, `${id}.db`);
  const stage = join(root, `.import-${randomUUID()}`);
  mkdirSync(stage, { mode: 0o700 });
  try {
    // agy's closed WAL-format snapshots can lack their WAL index. SQLite needs
    // a normal connection to initialize those read locks (readOnly fails with
    // SQLITE_CANTOPEN); VACUUM INTO does not mutate the source conversation.
    const db = openDatabaseSyncOrThrow(source);
    try { db.exec(`VACUUM INTO '${join(stage, 'conversation.db').replace(/'/g, "''")}'`); }
    finally { db.close(); }
    const brain = join(sourceRoot, 'brain', id);
    if (existsSync(brain)) {
      cpSync(brain, join(stage, 'brain'), { recursive: true });
      mkdirSync(join(root, 'brain'), { recursive: true });
      // A brain without its published DB can only be an unfinished import.
      rmSync(join(root, 'brain', id), { recursive: true, force: true });
      renameSync(join(stage, 'brain'), join(root, 'brain', id));
    }
    mkdirSync(conversations, { recursive: true });
    renameSync(join(stage, 'conversation.db'), target);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** Called under the topic's process lease. Import only its exact saved native
 * conversation, with a SQLite snapshot that includes committed WAL data.
 * Publish the DB last so a failed/interrupted import can safely be retried. */
export function prepareAntigravityAcpState(input: {
  sessionId: string;
  nativeSessionId?: string;
  home?: string;
}): string {
  const home = input.home ?? homedir();
  ensureAntigravityMcpConfigSafe(home);
  const root = antigravityAcpStateDir(input.sessionId, home);
  const shared = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const ready = (): string => {
    if (!existsSync(join(root, '.store-ready'))) atomicWriteFileSync(join(root, '.store-ready'), '1\n');
    return root;
  };
  linkSharedAntigravityFiles(shared, root, false);
  const id = input.nativeSessionId;
  const conversations = join(root, 'conversations');
  if (!id) {
    if (existsSync(conversations) && readdirSync(conversations).some(file => file.endsWith('.db'))) {
      throw new Error('Antigravity topic already has saved conversations; its exact native session ID is required');
    }
    return ready();
  }
  if (!SAFE_ID.test(id)) throw new Error('Invalid Antigravity native session identity');
  const target = join(conversations, `${id}.db`);
  if (existsSync(target)) return ready();
  if (existsSync(join(root, '.store-ready'))) {
    throw new Error('Antigravity isolated conversation is unavailable; refusing to restore stale global history');
  }
  importExactAntigravityConversation(shared, root, id);
  return ready();
}

/** Idempotently link any newly created/restored shared auth/settings/onboarding
 * files into an already-prepared isolated terminal state store (e.g. after
 * managed multi-account reconciliation restores a missing live oauth token). */
export function syncAntigravityTerminalSharedLinks(root: string, home = homedir()): void {
  const shared = join(home, '.gemini', 'antigravity-cli');
  linkSharedAntigravityFiles(shared, root, true);
}

/** Prepare a topic-isolated state store for native terminal Antigravity TUI
 * (`agy --app_data_dir`). Keeps restart-resumption DBs, history.jsonl, brain
 * transcripts and presence locks private per topic so another topic's active
 * conversation or timer can never be resumed into this topic's BOTMUX_SESSION_ID.
 * On first cold resume of a pre-isolation topic, `/fork` from a parent topic,
 * or explicit `/adopt` resume-import (`allowSharedImport`), imports only that
 * exact conversation DB (including committed WAL) and brain. */
export function prepareAntigravityTerminalState(input: {
  sessionId: string;
  nativeSessionId?: string;
  forkSourceSessionId?: string;
  allowSharedImport?: boolean;
  home?: string;
}): string {
  const home = input.home ?? homedir();
  ensureAntigravityMcpConfigSafe(home);
  const root = antigravityTerminalStateDir(input.sessionId, home);
  const shared = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const ready = (): string => {
    if (!existsSync(join(root, '.store-ready'))) atomicWriteFileSync(join(root, '.store-ready'), '1\n');
    return root;
  };
  linkSharedAntigravityFiles(shared, root, true);
  const id = input.nativeSessionId;
  if (!id) return ready();
  if (!SAFE_ID.test(id)) throw new Error('Invalid Antigravity native session identity');
  const target = join(root, 'conversations', `${id}.db`);
  if (existsSync(target)) return ready();
  if (!input.forkSourceSessionId && !input.allowSharedImport && existsSync(join(root, '.store-ready'))) {
    throw new Error('Antigravity isolated conversation is unavailable; refusing to restore stale global history');
  }
  const sourceRoot = input.forkSourceSessionId
    ? antigravitySessionStateDir(input.forkSourceSessionId, home)
    : shared;
  importExactAntigravityConversation(sourceRoot, root, id);
  return ready();
}

/** Lease the native group, including its owner-death cleanup, before opening
 * a topic's state. A runner PID alone dies before its native child is reaped. */
export async function withAntigravityAcpState<T>(input: {
  sessionId: string;
  nativeSessionId?: string;
  home?: string;
  signal: AbortSignal;
}, run: (name: string, beforeStart: (pid: number) => void, session: {
  nativeSessionId?: string;
  onSession: (id: string) => void;
}) => Promise<T>): Promise<T> {
  input.signal.throwIfAborted();
  const root = antigravityAcpStateDir(input.sessionId, input.home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const marker = join(root, 'native-owner.json');
  const deadline = Date.now() + 5_000;
  while (true) {
    input.signal.throwIfAborted();
    let entered = false;
    try {
      return await withFileLock(join(root, 'process'), async () => {
        entered = true;
        while (existsSync(marker)) {
          input.signal.throwIfAborted();
          const owner = JSON.parse(readFileSync(marker, 'utf8')) as { pid?: unknown; start?: unknown };
          if (!Number.isSafeInteger(owner.pid) || Number(owner.pid) <= 1) throw new Error('Invalid Antigravity native process lease');
          const pid = Number(owner.pid);
          let alive = true;
          try { process.kill(pid, 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
          }
          const current = alive && typeof owner.start === 'string' ? readProcessStartIdentity(pid) : undefined;
          if (current !== undefined && current !== owner.start) break;
          // kill(pid, 0) succeeds on zombies and says nothing about descendants
          // after the leader is reaped. Release only after group-wide proof.
          if (nativeGroupHasLiveMembers(pid) === false) break;
          if (Date.now() >= deadline) throw new Error('Previous Antigravity native process is still shutting down');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        input.signal.throwIfAborted();
        const nativeSessionId = recoverNativeSession(root, input.sessionId, input.nativeSessionId);
        prepareAntigravityAcpState({ ...input, nativeSessionId });
        const pending = join(root, 'session-new-pending.json');
        if (!nativeSessionId) atomicWriteFileSync(pending, JSON.stringify({ sessionId: input.sessionId }), { mode: 0o600 });
        let ownLease = false;
        try {
          return await run(antigravityAcpStateName(input.sessionId), pid => {
            input.signal.throwIfAborted();
            const start = readProcessStartIdentity(pid);
            atomicWriteFileSync(marker, JSON.stringify({ pid, ...(start ? { start } : {}) }), { mode: 0o600 });
            ownLease = true;
          }, { nativeSessionId, onSession: id => {
            if (!SAFE_ID.test(id) || (nativeSessionId !== undefined && id !== nativeSessionId)) throw new Error('Invalid Antigravity native session identity');
            // Persist before notifying the host. A crash or callback failure
            // between the two must still restore the same native conversation.
            atomicWriteFileSync(join(root, 'native-session.json'), JSON.stringify({ sessionId: input.sessionId, nativeSessionId: id }), { mode: 0o600 });
            rmSync(pending, { force: true });
          } });
        } finally {
          // run() resolves/rejects only after the owned native group is reaped.
          if (ownLease) rmSync(marker, { force: true });
        }
      }, { maxWaitMs: 100 });
    } catch (error) {
      // Short lock waits let cancellation win while another turn owns the
      // topic. Never retry errors thrown after entering the business callback.
      if (entered) throw error;
      input.signal.throwIfAborted();
      if (!(error instanceof FileLockTimeoutError) || Date.now() >= deadline) throw error;
    }
  }
}
