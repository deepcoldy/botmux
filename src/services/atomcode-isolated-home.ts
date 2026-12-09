/**
 * Per-bot AtomCode home (`<BOT_HOME>/atomcode`) provisioning for read-isolated
 * and personal-assistant spawns.
 *
 * Mirrors Codex's isolated home (`codex-auth-sync.ts` + `codex-isolated-config.ts`)
 * with Linux `/proc/self/fd` directory-handle pinning (like `secure-host-file.ts`):
 * - `auth.toml` is SYNCED on every cold spawn from the host source dir so
 *   re-logins self-heal automatically (in assistant mode `refresh_token` is
 *   replaced with a sentinel via real TOML parsing so a user session cannot
 *   rotate the shared OAuth refresh token).
 * - `config.toml`, `device_id`, and `codingplan_sync.json` are SEEDED ONCE
 *   when absent so per-bot customizations survive future restarts.
 * - Private/shared host state (`sessions/`, `logs/`, `telemetry/`, `mcp.json`,
 *   `integrations/`, `local/`, `plugins/`, `skills/`) is NEVER copied.
 * - On Linux, `<BOT_HOME>/atomcode` is opened with `O_DIRECTORY | O_NOFOLLOW`
 *   and all leaf stats, reads, `fchmodSync`, `O_EXCL|O_NOFOLLOW` temp writes,
 *   and renames execute through `/proc/self/fd/<fd>`, eliminating parent-swap
 *   and path-based `chmodSync` TOCTOU attacks.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { ASSISTANT_NO_REFRESH_TOKEN } from '../core/assistant-mode.js';
import { atomcodeDataDir } from './atomcode-models.js';

export const ATOMCODE_AUTH_FILE = 'auth.toml';
export const ATOMCODE_CONFIG_FILE = 'config.toml';
export const ATOMCODE_SEED_ONCE_FILES = [
  ATOMCODE_CONFIG_FILE,
  'device_id',
  'codingplan_sync.json',
] as const;

const MAX_ATOMCODE_AUTH_BYTES = 64 * 1024;
const MAX_ATOMCODE_SEED_FILE_BYTES = 1024 * 1024;

// Look up open(2) flags lazily so test suites with partial `node:fs` mocks
// never fail at module evaluation time.
function noFollowFlag(): number {
  return process.platform === 'win32' ? 0 : (constants?.O_NOFOLLOW ?? 0);
}
function nonBlockFlag(): number {
  return process.platform === 'win32' ? 0 : (constants?.O_NONBLOCK ?? 0);
}
function directoryFlag(): number {
  return process.platform === 'win32' ? 0 : (constants?.O_DIRECTORY ?? 0);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && rel !== '..' && !isAbsolute(rel));
}

function sameInode(
  left: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
  right: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function openRealDirectoryNoFollow(dirPath: string, label: string): number {
  const flags = (constants?.O_RDONLY ?? 0)
    | directoryFlag()
    | noFollowFlag();
  let fd: number;
  try {
    fd = openSync(dirPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EMLINK') {
      throw new Error(`${label} is not a regular directory`);
    }
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isDirectory()) {
      throw new Error(`${label} is not a regular directory`);
    }
    if (process.platform !== 'win32' && process.getuid && stats.uid !== process.getuid()) {
      throw new Error(`${label} is not owned by the current user`);
    }
    return fd;
  } catch (error) {
    try { closeSync(fd); } catch { /* best effort */ }
    throw error;
  }
}

interface PinnedAtomcodeHome {
  /** Canonical path on disk (for logging and child env). */
  canonicalPath: string;
  /** Pinned directory path used for all leaf I/O (`/proc/self/fd/<fd>` on Linux). */
  ioRoot: string;
  /** Open directory descriptor on POSIX (closed on release). */
  dirFd?: number;
  /** Re-validate unpinned parents on platforms without `/proc/self/fd`. */
  verifyBeforeWrite: () => void;
  release: () => void;
}

/**
 * Validate and pin `<botHome>/atomcode` without following symlinks at `botHome`
 * or `atomcode`. On Linux all subsequent leaf operations run through
 * `/proc/self/fd/<dirFd>` so a concurrent sandboxed session swapping
 * `<BOT_HOME>/atomcode` cannot redirect writes or chmods to host files.
 */
function openPinnedAtomcodeHome(botHome: string): PinnedAtomcodeHome {
  if (!botHome || !botHome.trim()) {
    throw new Error('per-bot home path is empty');
  }
  // Normalize via `resolve` to strip trailing slashes and `/.`, which on POSIX
  // would otherwise cause `lstatSync` and `openSync(..., O_NOFOLLOW)` to follow
  // a symlink at `botHome`.
  const normalizedBotHome = resolve(botHome);
  const botStat = lstatOrNull(normalizedBotHome);
  if (botStat) {
    if (botStat.isSymbolicLink() || !botStat.isDirectory()) {
      throw new Error('per-bot home is not a regular directory');
    }
  } else {
    mkdirSync(normalizedBotHome, { recursive: true, mode: 0o700 });
  }
  const botFd = openRealDirectoryNoFollow(normalizedBotHome, 'per-bot home');
  let canonicalBotHome: string;
  let botStats: import('node:fs').Stats;
  try {
    botStats = fstatSync(botFd);
    canonicalBotHome = realpathSync(normalizedBotHome);
    const canonStat = statSync(canonicalBotHome);
    if (!sameInode(botStats, canonStat)) {
      throw new Error('per-bot home changed during validation');
    }
  } finally {
    try { closeSync(botFd); } catch { /* best effort */ }
  }

  const atomcodeHome = join(canonicalBotHome, 'atomcode');
  const dirStat = lstatOrNull(atomcodeHome);
  if (dirStat) {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error('per-bot AtomCode home is not a regular directory');
    }
  } else {
    try {
      mkdirSync(atomcodeHome, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  const dirFd = openRealDirectoryNoFollow(atomcodeHome, 'per-bot AtomCode home');
  try {
    const openedStats = fstatSync(dirFd);
    const canonicalAtomcodeHome = realpathSync(atomcodeHome);
    if (!isInside(canonicalBotHome, canonicalAtomcodeHome)) {
      throw new Error('per-bot AtomCode home escapes BOT_HOME');
    }
    const canonStats = statSync(canonicalAtomcodeHome);
    if (!sameInode(openedStats, canonStats)) {
      throw new Error('per-bot AtomCode home changed during validation');
    }
    if (process.platform !== 'win32') {
      fchmodSync(dirFd, 0o700);
    }

    let ioRoot = canonicalAtomcodeHome;
    let pinnedViaProcFd = false;
    if (process.platform === 'linux') {
      const anchored = `/proc/self/fd/${dirFd}`;
      try {
        const anchoredStats = statSync(anchored);
        if (sameInode(openedStats, anchoredStats)) {
          ioRoot = anchored;
          pinnedViaProcFd = true;
        }
      } catch {
        // Minimal/chrooted Linux without procfs: fall back to re-verifying lstat before rename.
      }
    }

    const verifyBeforeWrite = (): void => {
      if (pinnedViaProcFd) return;
      const b = lstatOrNull(canonicalBotHome);
      const a = lstatOrNull(canonicalAtomcodeHome);
      if (!b || b.isSymbolicLink() || !b.isDirectory() || !sameInode(botStats, b)) {
        throw new Error('per-bot home changed during provisioning');
      }
      if (!a || a.isSymbolicLink() || !a.isDirectory() || !sameInode(openedStats, a)) {
        throw new Error('per-bot AtomCode home changed during provisioning');
      }
    };

    return {
      canonicalPath: canonicalAtomcodeHome,
      ioRoot,
      dirFd,
      verifyBeforeWrite,
      release: () => {
        try { closeSync(dirFd); } catch { /* best effort */ }
      },
    };
  } catch (error) {
    try { closeSync(dirFd); } catch { /* best effort */ }
    throw error;
  }
}

/** Resolve `<botHome>/atomcode` without following any bot-planted symlink. */
export function secureAtomcodeHome(botHome: string): string {
  const pinned = openPinnedAtomcodeHome(botHome);
  try {
    return pinned.canonicalPath;
  } finally {
    pinned.release();
  }
}

function replaceRefreshTokenDeep(value: unknown): { value: unknown; replaced: boolean } {
  if (value instanceof Date) {
    return { value, replaced: false };
  }
  if (Array.isArray(value)) {
    let replaced = false;
    const mapped = value.map((item) => {
      const next = replaceRefreshTokenDeep(item);
      if (next.replaced) replaced = true;
      return next.value;
    });
    return { value: mapped, replaced };
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    let replaced = false;
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(record)) {
      if (k === 'refresh_token') {
        out[k] = ASSISTANT_NO_REFRESH_TOKEN;
        replaced = true;
      } else {
        const next = replaceRefreshTokenDeep(v);
        if (next.replaced) replaced = true;
        out[k] = next.value;
      }
    }
    return { value: out, replaced };
  }
  return { value, replaced: false };
}

/**
 * Replace any TOML `refresh_token` entry (at top level, in quoted/dotted keys,
 * inline tables, or nested tables) with the assistant-mode sentinel using real
 * TOML parsing so a per-user sandbox cannot rotate the host account's shared
 * OAuth refresh token. Fails closed if `auth.toml` is unparseable while
 * mentioning `refresh_token`.
 */
export function stripAtomcodeRefreshToken(raw: string): string {
  const clean = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(clean) as Record<string, unknown>;
  } catch {
    // smol-toml's error message embeds the offending source lines (including
    // secret values such as refresh_token), so it must never be propagated:
    // this error reaches worker logs and the IPC error.message shown upstream.
    // Keep the message generic; the parse failure itself is the signal.
    if (/refresh_token/i.test(clean)) {
      throw new Error(
        'refusing to copy unparseable AtomCode auth.toml containing refresh_token in assistant mode (TOML parse failed)',
      );
    }
    return raw;
  }
  const { value, replaced } = replaceRefreshTokenDeep(parsed);
  if (!replaced) return raw;
  return stringifyToml(value as Record<string, unknown>);
}

type HostFileReadResult =
  | { status: 'ok'; data: Buffer }
  | { status: 'missing' }
  | { status: 'invalid'; reason: string };

/**
 * Read a trusted host source file safely. Operator-managed dotfiles symlinks are
 * resolved to their final target first; that final leaf is then opened with
 * `O_NOFOLLOW | O_NONBLOCK`, checked with `fstatSync`, and read with a hard byte
 * bound. Symlinks to FIFOs/devices, dangling links, and oversized targets still
 * fail closed, while a replaced final symlink cannot be followed by open(2).
 */
function readHostFile(path: string, maxBytes: number): HostFileReadResult {
  let readPath = resolve(path);
  try {
    if (lstatSync(readPath).isSymbolicLink()) {
      try {
        readPath = realpathSync(readPath);
      } catch {
        return { status: 'invalid', reason: 'is an unresolvable symlink' };
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    throw error;
  }

  let fd: number;
  try {
    fd = openSync(readPath, (constants?.O_RDONLY ?? 0) | noFollowFlag() | nonBlockFlag());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'ELOOP' || code === 'EMLINK') return { status: 'invalid', reason: 'is a symlink' };
    if (code === 'EISDIR') return { status: 'invalid', reason: 'is a directory' };
    if (code === 'ENXIO' || code === 'EOPNOTSUPP') return { status: 'invalid', reason: 'is not a regular file' };
    throw error;
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { status: 'invalid', reason: 'is not a regular file' };
    if (st.size > maxBytes) return { status: 'invalid', reason: `exceeds ${maxBytes} bytes` };

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, maxBytes + 1);
    while (true) {
      const remaining = maxBytes + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { status: 'invalid', reason: `exceeds ${maxBytes} bytes` };
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    return {
      status: 'ok',
      data: total === 0
        ? Buffer.alloc(0)
        : chunks.length === 1
          ? chunks[0]!
          : Buffer.concat(chunks, total),
    };
  } finally {
    try { closeSync(fd); } catch { /* best effort */ }
  }
}

function assertPinnedRegularFileOrAbsent(
  leafPath: string,
  label: string,
  options: { allowHardLinkForAtomicReplace?: boolean } = {},
): Stats | null {
  const st = lstatOrNull(leafPath);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} is not a regular file`);
  }
  if (!options.allowHardLinkForAtomicReplace && st.nlink !== 1) {
    throw new Error(`${label} must not be a hard link`);
  }
  if (process.platform !== 'win32' && process.getuid && st.uid !== process.getuid()) {
    throw new Error(`${label} is not owned by the current user`);
  }
  return st;
}

/** Atomically write a 0600 file inside the pinned directory without following symlinks. */
function writePinnedFile0600(
  pinned: PinnedAtomcodeHome,
  leafName: string,
  data: string | Buffer,
  durable: boolean,
): void {
  const target = join(pinned.ioRoot, leafName);
  const tmp = join(pinned.ioRoot, `.${leafName}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    const flags = constants.O_WRONLY
      | constants.O_CREAT
      | constants.O_EXCL
      | noFollowFlag();
    pinned.verifyBeforeWrite();
    fd = openSync(tmp, flags, 0o600);
    if (typeof data === 'string') {
      writeFileSync(fd, data, { encoding: 'utf8' });
    } else {
      writeFileSync(fd, data);
    }
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    if (durable) fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    pinned.verifyBeforeWrite();
    renameSync(tmp, target);
    if (durable && process.platform !== 'win32' && pinned.dirFd !== undefined) {
      fsyncSync(pinned.dirFd);
    }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw error;
  }
}

function syncAtomcodeAuth(
  pinned: PinnedAtomcodeHome,
  sourceDir: string,
  stripRefreshTokenInCopy: boolean,
  log: (message: string) => void,
): boolean {
  const authSrc = join(sourceDir, ATOMCODE_AUTH_FILE);
  const authDstLog = join(pinned.canonicalPath, ATOMCODE_AUTH_FILE);
  const authDstPinned = join(pinned.ioRoot, ATOMCODE_AUTH_FILE);

  // A worker may have read an older host snapshot by the time another worker
  // finishes syncing a newer login. Re-read immediately before committing and
  // restart the whole destination comparison when the source changed. The
  // worker also holds a per-home lock; this bounded retry additionally covers
  // direct callers and an operator re-login outside that lock.
  for (let attempt = 0; attempt < 4; attempt++) {
    const hostResult = readHostFile(authSrc, MAX_ATOMCODE_AUTH_BYTES);
    const sourcePresent = hostResult.status === 'ok';
    log(
      `[atomcode-auth] source=${authSrc} destination=${authDstLog} credential=${sourcePresent ? 'present' : 'missing'}`,
    );
    if (hostResult.status === 'invalid') {
      log(`[atomcode-auth] WARN host ${authSrc} skipped (${hostResult.reason}); auth.toml not synced`);
      try {
        return assertPinnedRegularFileOrAbsent(authDstPinned, 'per-bot AtomCode auth') !== null;
      } catch (error) {
        throw new Error(`unsafe per-bot AtomCode auth file: ${(error as Error).message}`);
      }
    }
    if (!sourcePresent) {
      try {
        return assertPinnedRegularFileOrAbsent(authDstPinned, 'per-bot AtomCode auth') !== null;
      } catch (error) {
        throw new Error(`unsafe per-bot AtomCode auth file: ${(error as Error).message}`);
      }
    }

    const hostBytes = hostResult.data;
    const raw = hostBytes.toString('utf8');
    const prepared = stripRefreshTokenInCopy ? stripAtomcodeRefreshToken(raw) : raw;
    const body = prepared.endsWith('\n') ? prepared : `${prepared}\n`;

    let current: string | null = null;
    let forceReplace = false;
    let fd: number | undefined;
    try {
      const flags = (constants?.O_RDONLY ?? 0)
        | noFollowFlag()
        | nonBlockFlag();
      try {
        fd = openSync(authDstPinned, flags);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          fd = undefined;
        } else if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO' || code === 'EMLINK') {
          throw new Error('per-bot AtomCode auth is not a regular file');
        } else if (code === 'EACCES') {
          // Unreadable regular file (e.g. sandboxed agent ran `chmod 000 auth.toml`):
          // verify it is not a symlink/non-regular file via lstatSync, then atomically replace it.
          assertPinnedRegularFileOrAbsent(authDstPinned, 'per-bot AtomCode auth', {
            allowHardLinkForAtomicReplace: true,
          });
          forceReplace = true;
          fd = undefined;
        } else {
          throw error;
        }
      }

      if (fd !== undefined) {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
          throw new Error('per-bot AtomCode auth is not a regular file');
        }
        if (process.platform !== 'win32' && process.getuid && stat.uid !== process.getuid()) {
          throw new Error('per-bot AtomCode auth is not owned by the current user');
        }
        if (stat.nlink !== 1 || stat.size > MAX_ATOMCODE_AUTH_BYTES) {
          forceReplace = true;
        } else {
          current = readFileSync(fd, 'utf8');
          if (current.trim() === prepared.trim() && process.platform !== 'win32') {
            if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
          }
        }
      }
    } catch (error) {
      throw new Error(`unsafe per-bot AtomCode auth file: ${(error as Error).message}`);
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* best effort */ }
      }
    }

    const needsWrite = forceReplace || current === null || current.trim() !== prepared.trim();
    // Even an equal destination only proves it matches OUR snapshot, not the
    // latest host login. Revalidate before both return and write paths.
    const latest = readHostFile(authSrc, MAX_ATOMCODE_AUTH_BYTES);
    if (latest.status !== 'ok') {
      throw new Error('host AtomCode auth changed or became unavailable during provisioning');
    }
    if (!latest.data.equals(hostBytes)) {
      if (attempt === 3) throw new Error('host AtomCode auth changed repeatedly during provisioning');
      continue;
    }
    if (!needsWrite) return true;
    writePinnedFile0600(pinned, ATOMCODE_AUTH_FILE, body, true);
    return true;
  }
  throw new Error('host AtomCode auth changed repeatedly during provisioning');
}

function seedFileOnce(
  pinned: PinnedAtomcodeHome,
  sourceDir: string,
  fileName: string,
  log: (message: string) => void,
): boolean {
  const targetPinned = join(pinned.ioRoot, fileName);
  const existing = lstatOrNull(targetPinned);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`unsafe per-bot AtomCode ${fileName}: not a regular file`);
    }
    if (existing.nlink !== 1) {
      throw new Error(`unsafe per-bot AtomCode ${fileName}: must not be a hard link`);
    }
    if (process.platform !== 'win32' && process.getuid && existing.uid !== process.getuid()) {
      throw new Error(`unsafe per-bot AtomCode ${fileName}: not owned by the current user`);
    }
    return true;
  }
  const hostPath = join(sourceDir, fileName);
  const host = readHostFile(hostPath, MAX_ATOMCODE_SEED_FILE_BYTES);
  if (host.status === 'missing') return false;
  if (host.status === 'invalid') {
    log(`[atomcode-home] WARN host ${hostPath} skipped (${host.reason}); ${fileName} not seeded`);
    return false;
  }
  writePinnedFile0600(pinned, fileName, host.data, false);
  log(`[atomcode-home] seeded ${join(pinned.canonicalPath, fileName)} from ${hostPath}`);
  return true;
}

export interface SeedIsolatedAtomcodeHomeOptions {
  botHome: string;
  /** Host AtomCode data dir to seed from (defaults to `atomcodeDataDir()`). */
  sourceDir?: string;
  /** Assistant mode: replace `refresh_token` in copied `auth.toml` with sentinel. */
  stripRefreshTokenInCopy?: boolean;
  log(message: string): void;
}

/**
 * Provision `<BOT_HOME>/atomcode` for a cold spawn:
 * - Sync `auth.toml` (0600, pinned dir fd, symlink/hardlink safe) on every cold spawn.
 * - Seed `config.toml`, `device_id`, and `codingplan_sync.json` once if absent.
 * - Never copy host `sessions/`, `logs/`, `telemetry/`, `mcp.json`,
 *   `integrations/`, `local/`, `plugins/`, or `skills/`.
 */
export function seedIsolatedAtomcodeHome(opts: SeedIsolatedAtomcodeHomeOptions): string {
  const pinned = openPinnedAtomcodeHome(opts.botHome);
  try {
    const sourceDir = opts.sourceDir?.trim() || atomcodeDataDir();

    const hasAuth = syncAtomcodeAuth(
      pinned,
      sourceDir,
      opts.stripRefreshTokenInCopy === true,
      opts.log,
    );
    let hasConfig = false;
    for (const fileName of ATOMCODE_SEED_ONCE_FILES) {
      const present = seedFileOnce(pinned, sourceDir, fileName, opts.log);
      if (fileName === ATOMCODE_CONFIG_FILE) hasConfig = present;
    }
    if (!hasAuth && !hasConfig) {
      opts.log(
        `[atomcode-home] WARN no auth.toml or config.toml found in ${sourceDir} or ${pinned.canonicalPath} — bot may require login`,
      );
    }
    return pinned.canonicalPath;
  } finally {
    pinned.release();
  }
}
