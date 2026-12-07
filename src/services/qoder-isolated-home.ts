/**
 * Per-bot isolated Qoder home (`<BOT_HOME>/qoder` via `QODER_CONFIG_DIR`) and
 * `bwrap` binary carve-out resolution.
 *
 * Empirically verified `qodercli 1.1.103` invariants:
 * - Setting `QODER_CONFIG_DIR=<BOT_HOME>/qoder` redirects `projects/`,
 *   `settings.json`, `state.json`, `logs/`, `tmp/`, `.bin/`, and `.auth/`
 *   with zero writes to the real host `~/.qoder`.
 * - `.auth/user` is an opaque encrypted/encoded ASCII blob (`0600`) and
 *   `.auth/machine_id` is a 36-byte UUID (`0600`). Because we cannot strip a
 *   refresh token from the opaque `.auth/user` blob, `assistantMode: true`
 *   MUST NOT copy host `.auth/user` (and removes any previously synced copy),
 *   relying instead on explicit PAT environment variables.
 * - `<isolatedConfigDir>/settings.json` is seeded ONCE if absent, copying ONLY
 *   safe non-sensitive fields (`security.auth.selectedType`, `model`) plus
 *   canonicalized bot working directories under `permissions.trustDirectories`
 *   (never host `hooks`, private `mcpServers`, or unrelated `trustDirectories`).
 * - When the host `qodercli` binary lives under `<hostQoder>/bin/...` (e.g.
 *   `~/.local/bin/qodercli -> ~/.qoder/bin/qodercli/qodercli-1.1.103`),
 *   masking `~/.qoder` with `bwrap --tmpfs` breaks `execvp` unless
 *   `<canonicalHostQoder>/bin` is selectively `--ro-bind` carved back in.
 */
import { createHash, randomBytes } from 'node:crypto';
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
  writeSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { withFileLockSync } from '../utils/file-lock.js';

export const QODER_CONFIG_DIR_ENV = 'QODER_CONFIG_DIR';
export const QODER_SUBDIR = 'qoder';
export const QODER_AUTH_DIR = '.auth';
export const QODER_AUTH_USER_FILE = 'user';
export const QODER_AUTH_MACHINE_ID_FILE = 'machine_id';
export const QODER_SETTINGS_FILE = 'settings.json';

export const QODER_PAT_ENV_KEYS = [
  'QODER_PERSONAL_ACCESS_TOKEN',
  'QODER_PAT',
  'QODER_SDK_ACCESS_TOKEN',
] as const;

export type QoderPatEnvKey = (typeof QODER_PAT_ENV_KEYS)[number];
export type QoderIsolatedAuthMode = 'host-auth' | 'pat' | 'unauthenticated';

const MAX_AUTH_FILE_BYTES = 256 * 1024;
const MAX_SETTINGS_FILE_BYTES = 1024 * 1024;

// Compute open(2) flags lazily rather than at module evaluation time so test
// suites that partially mock `node:fs` without `constants` can safely import
// path helpers from this module.
function noFollowFlag(): number {
  return process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0);
}
function nonBlockFlag(): number {
  return process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0);
}
function directoryFlag(): number {
  return process.platform === 'win32' ? 0 : (constants.O_DIRECTORY ?? 0);
}

export class UnsafeQoderIsolatedHomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeQoderIsolatedHomeError';
  }
}

export interface ProvisionQoderIsolatedHomeOptions {
  /** Per-bot home directory (`<BOTMUX_HOME>/bots/<appId>` or `<BOT_HOME>/users/<openId>`). */
  botHome: string;
  /** Host Qoder config directory used to sync `.auth/` and seed `settings.json`. Defaults to `~/.qoder`. */
  sourceConfigDir?: string;
  /** Single bot working directory to include in seeded `permissions.trustDirectories`. */
  workingDir?: string;
  /** Bot working directories to include in seeded `permissions.trustDirectories` (canonicalized). */
  workingDirs?: readonly string[];
  /**
   * Assistant mode security invariant: never copy host `.auth/user` (opaque blob
   * whose refresh token cannot be stripped); remove any stale synced `.auth/user`
   * and check explicit PAT environment variables instead.
   */
  assistantMode?: boolean;
  /** Environment map checked for explicit Qoder PAT variables. Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional logger; never receives credential bytes or PAT values. */
  log?: (message: string) => void;
}

export interface ProvisionQoderIsolatedHomeResult {
  /** Canonical isolated config directory (`<BOT_HOME>/qoder`) to pass via `QODER_CONFIG_DIR`. */
  isolatedConfigDir: string;
  /** Environment override (`{ QODER_CONFIG_DIR: isolatedConfigDir }`). */
  env: Record<string, string>;
  /** Effective authentication mode after provisioning. */
  authMode: QoderIsolatedAuthMode;
  /** True iff host `.auth/user` was synced into `<isolatedConfigDir>/.auth/user`. Always `false` in `assistantMode: true`. */
  copiedAuth: boolean;
  /** Names of `.auth/` files synced from host during this provisioning call. */
  syncedAuthFiles: readonly string[];
  /** True iff a previously synced `<isolatedConfigDir>/.auth/user` was removed. */
  staleAuthRemoved: boolean;
  /** Detected explicit PAT environment variable name (never its value), or `null`. */
  patEnvKey: QoderPatEnvKey | null;
  /** True iff `<isolatedConfigDir>/settings.json` was freshly seeded in this call. */
  seededSettings: boolean;
}

interface PinnedDirectory {
  realPath: string;
  anchorPath: string;
  fd: number;
}

/** Deterministic seams for cross-process and directory-swap regression tests. */
interface QoderIsolatedHomeTestHooks {
  /** Runs after both host auth files have been read, while the provision lock is held. */
  afterHostAuthRead?: () => void;
  /** Runs immediately before an anchored unlink of the named leaf. */
  beforePinnedFileUnlink?: (leafName: string) => void;
}

let qoderIsolatedHomeTestHooks: QoderIsolatedHomeTestHooks | undefined;

export function __testOnly_setQoderIsolatedHomeHooks(
  hooks?: QoderIsolatedHomeTestHooks,
): void {
  qoderIsolatedHomeTestHooks = hooks;
}

function sameInode(left: Pick<Stats, 'dev' | 'ino'>, right: Pick<Stats, 'dev' | 'ino'>): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isParentEscape(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && !isParentEscape(rel);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stripTrailingSlashes(p: string): string {
  if (p === '/') return '/';
  const stripped = p.replace(/\/+$/, '');
  return stripped || '/';
}

/**
 * Canonicalize a working directory path. Resolves symlinks via `realpathSync`
 * when the directory exists; if it does not exist yet, canonicalizes the deepest
 * existing ancestor and appends the remaining segments.
 */
function canonicalizeWorkingDir(dir: string): string | null {
  if (!dir.trim()) return null;
  const abs = resolve(dir);
  try {
    return stripTrailingSlashes(realpathSync(abs));
  } catch {
    const tail: string[] = [];
    let current = abs;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return stripTrailingSlashes(abs);
      tail.unshift(basename(current));
      current = parent;
      try {
        const canonicalAncestor = realpathSync(current);
        return stripTrailingSlashes(join(canonicalAncestor, ...tail));
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function writeAllSync(fd: number, body: Buffer): void {
  let offset = 0;
  while (offset < body.length) {
    const written = writeSync(fd, body, offset, body.length - offset, offset);
    if (written <= 0) {
      throw new Error('Zero-byte write while writing Qoder isolated home file');
    }
    offset += written;
  }
}

/** Default host Qoder config directory (`~/.qoder`). */
export function hostQoderConfigDir(home: string = homedir()): string {
  return join(home, '.qoder');
}

/** Per-bot isolated Qoder config directory (`<BOT_HOME>/qoder`). */
export function isolatedQoderConfigDir(botHome: string): string {
  return join(botHome, QODER_SUBDIR);
}

/** Environment override that redirects Qoder into `isolatedConfigDir`. */
export function buildQoderIsolatedEnv(isolatedConfigDir: string): Record<string, string> {
  return { [QODER_CONFIG_DIR_ENV]: isolatedConfigDir };
}

/**
 * Detect whether an explicit Qoder PAT environment variable is set.
 * Returns only the variable name (never the secret value), or `null`.
 */
export function resolveQoderPatEnvKey(
  env: Readonly<Record<string, string | undefined>> = process.env,
): QoderPatEnvKey | null {
  for (const key of QODER_PAT_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw === 'string' && raw.trim().length > 0) return key;
  }
  return null;
}

interface OpenPinnedDirectoryOptions {
  realPath?: string;
  enforceMode0700?: boolean;
  allowMissing?: boolean;
}

/**
 * Pin an existing real directory via `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`.
 * On Linux with procfs, subsequent leaf and child-directory operations route
 * through `/proc/self/fd/<fd>` so a concurrent rename of any bot-writable
 * directory cannot redirect host writes outside the pinned directory inode.
 * Other platforms fail closed: Node/Bun exposes no portable unlinkat/renameat,
 * and macOS `/dev/fd` fdesc nodes do not support child lookup or rename/remove.
 */
function openPinnedDirectory(
  openPath: string,
  label: string,
  options: OpenPinnedDirectoryOptions & { allowMissing: true },
): PinnedDirectory | null;
function openPinnedDirectory(
  openPath: string,
  label: string,
  options?: OpenPinnedDirectoryOptions & { allowMissing?: false },
): PinnedDirectory;
function openPinnedDirectory(
  openPath: string,
  label: string,
  options: OpenPinnedDirectoryOptions = {},
): PinnedDirectory | null {
  const enforceMode0700 = options.enforceMode0700 !== false;

  if (process.platform === 'win32') {
    throw new UnsafeQoderIsolatedHomeError(
      `${label} requires directory-descriptor anchoring, which is unavailable on Windows`,
    );
  }

  let fd: number;
  try {
    fd = openSync(openPath, constants.O_RDONLY | directoryFlag() | noFollowFlag());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (options.allowMissing && code === 'ENOENT') {
      return null;
    }
    if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EMLINK') {
      throw new UnsafeQoderIsolatedHomeError(`${label} is not a regular directory`);
    }
    throw error;
  }

  try {
    const openedStats = fstatSync(fd);
    if (!openedStats.isDirectory()) {
      throw new UnsafeQoderIsolatedHomeError(`${label} is not a regular directory`);
    }
    if (enforceMode0700) {
      fchmodSync(fd, 0o700);
    }

    const anchorBase = process.platform === 'linux' ? '/proc/self/fd' : null;
    if (!anchorBase) {
      throw new UnsafeQoderIsolatedHomeError(
        `${label} cannot be provisioned safely without a directory-fd anchor`,
      );
    }

    const anchorPath = join(anchorBase, String(fd));
    let anchoredStats: Stats;
    let resolvedRealPath: string;
    try {
      anchoredStats = statSync(anchorPath);
      if (!sameInode(openedStats, anchoredStats)) {
        throw new UnsafeQoderIsolatedHomeError(`${label} directory descriptor inode mismatch`);
      }
      resolvedRealPath = options.realPath ?? realpathSync(anchorPath);
    } catch (error) {
      if (error instanceof UnsafeQoderIsolatedHomeError) throw error;
      throw new UnsafeQoderIsolatedHomeError(
        `${label} cannot be provisioned safely without a directory-fd anchor: ${(error as Error).message}`,
      );
    }
    return { realPath: resolvedRealPath, anchorPath, fd };
  } catch (error) {
    try { closeSync(fd); } catch { /* best effort */ }
    throw error;
  }
}

function withPinned<T>(pinned: PinnedDirectory, fn: (dir: PinnedDirectory) => T): T {
  try {
    return fn(pinned);
  } finally {
    try { closeSync(pinned.fd); } catch { /* best effort */ }
  }
}

function ensureAndOpenPinnedSubdir(
  parent: PinnedDirectory,
  name: string,
  label: string,
  enforceMode0700 = true,
): PinnedDirectory {
  const childOpenPath = join(parent.anchorPath, name);
  const childRealPath = join(parent.realPath, name);
  try {
    mkdirSync(childOpenPath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  return openPinnedDirectory(childOpenPath, label, {
    realPath: childRealPath,
    enforceMode0700,
  });
}

function openExistingPinnedSubdir(
  parent: PinnedDirectory,
  name: string,
  label: string,
  enforceMode0700 = true,
): PinnedDirectory | null {
  const childOpenPath = join(parent.anchorPath, name);
  const childRealPath = join(parent.realPath, name);
  return openPinnedDirectory(childOpenPath, label, {
    realPath: childRealPath,
    enforceMode0700,
    allowMissing: true,
  });
}

function assertLeafNotSymlinkOrNonRegular(leafPath: string, label: string): Stats | null {
  let st: Stats;
  try {
    st = lstatSync(leafPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new UnsafeQoderIsolatedHomeError(`${label} is not a regular file`);
  }
  return st;
}

const MAX_TMP_CREATE_ATTEMPTS = 4;

function writePinnedFileAtomic0600(
  dir: PinnedDirectory,
  leafName: string,
  body: Buffer,
  label: string,
): void {
  const leafPath = join(dir.anchorPath, leafName);
  let tmpPath = '';
  let fd: number | undefined;
  let createdTmp = false;

  for (let attempt = 0; attempt < MAX_TMP_CREATE_ATTEMPTS; attempt++) {
    const tmpName = `.${leafName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    tmpPath = join(dir.anchorPath, tmpName);
    try {
      fd = openSync(
        tmpPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag(),
        0o600,
      );
      createdTmp = true;
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' && attempt + 1 < MAX_TMP_CREATE_ATTEMPTS) {
        continue;
      }
      throw error;
    }
  }

  try {
    writeAllSync(fd!, body);
    if (process.platform !== 'win32') fchmodSync(fd!, 0o600);
    fsyncSync(fd!);
    const toClose = fd!;
    fd = undefined;
    closeSync(toClose);

    try {
      renameSync(tmpPath, leafPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EISDIR' || code === 'ENOTDIR') {
        throw new UnsafeQoderIsolatedHomeError(`${label} is not a regular file`);
      }
      throw error;
    }
    createdTmp = false;
    try { fsyncSync(dir.fd); } catch { /* best effort on filesystems without dir fsync */ }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    if (createdTmp) {
      try { unlinkSync(tmpPath); } catch { /* best effort */ }
    }
    throw error;
  }
}

/**
 * Sync `sourceBytes` into `leafName` inside a pinned directory:
 * - Rejects planted symlinks, directories, FIFOs, sockets, and non-regular files (fail-closed).
 * - Preserves mtime/inode when existing private regular file (`nlink === 1`) is
 *   already byte-identical, while tightening mode to `0600` via `fchmodSync`.
 * - Atomically replaces changed files, unreadable `0000` regular files, or hard
 *   links (`nlink !== 1`) via a fresh `0600` temp file + `renameSync` (never
 *   mutating shared inodes).
 */
function syncPinnedFile(
  dir: PinnedDirectory,
  leafName: string,
  sourceBytes: Buffer,
  label: string,
): 'unchanged' | 'written' {
  const leafPath = join(dir.anchorPath, leafName);
  let fd: number | undefined;
  try {
    fd = openSync(leafPath, constants.O_RDONLY | noFollowFlag() | nonBlockFlag());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      fd = undefined;
    } else if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO' || code === 'EMLINK') {
      throw new UnsafeQoderIsolatedHomeError(`${label} is not a regular file`);
    } else if (code === 'EACCES') {
      // Unreadable regular file (e.g. bot ran `chmod 000`): verify it is not a
      // symlink/non-regular file via lstatSync, then atomically replace it.
      assertLeafNotSymlinkOrNonRegular(leafPath, label);
      fd = undefined;
    } else {
      throw error;
    }
  }

  if (fd !== undefined) {
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        throw new UnsafeQoderIsolatedHomeError(`${label} is not a regular file`);
      }
      if (st.nlink === 1 && st.size === sourceBytes.length) {
        const existing = readFileSync(fd);
        if (existing.equals(sourceBytes)) {
          if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
            fchmodSync(fd, 0o600);
          }
          return 'unchanged';
        }
      }
    } finally {
      closeSync(fd);
    }
  }

  writePinnedFileAtomic0600(dir, leafName, sourceBytes, label);
  return 'written';
}

/**
 * Remove `leafName` inside a pinned directory if present.
 * Refuses to act on symlinks or non-regular files (fail-closed) so a planted
 * symlink/directory/FIFO/socket inside a bot-writable directory is always
 * surfaced as an error. Works cleanly even on `chmod 000` regular files.
 */
function removePinnedRegularFile(
  dir: PinnedDirectory,
  leafName: string,
  label: string,
): boolean {
  const leafPath = join(dir.anchorPath, leafName);
  const existing = assertLeafNotSymlinkOrNonRegular(leafPath, label);
  if (existing === null) return false;

  qoderIsolatedHomeTestHooks?.beforePinnedFileUnlink?.(leafName);
  try {
    unlinkSync(leafPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return false;
    if (code === 'EISDIR' || code === 'EPERM') {
      throw new UnsafeQoderIsolatedHomeError(`${label} is not a regular file`);
    }
    throw error;
  }

  try { fsyncSync(dir.fd); } catch { /* best effort */ }
  return true;
}

type HostFileReadResult =
  | { status: 'ok'; data: Buffer }
  | { status: 'missing' }
  | { status: 'empty' }
  | { status: 'invalid'; reason: string };

/**
 * Read a host-owned source file (following host dotfiles symlinks is allowed,
 * while `O_NONBLOCK` + `fstatSync` + bounded `readSync` guarantees a regular
 * bounded file even under concurrent growth).
 */
function readHostRegularFile(path: string, maxBytes: number): HostFileReadResult {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | nonBlockFlag());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'EISDIR') return { status: 'invalid', reason: 'is a directory' };
    return { status: 'invalid', reason: (error as Error).message };
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { status: 'invalid', reason: 'is not a regular file' };
    if (st.size === 0) return { status: 'empty' };
    if (st.size > maxBytes) return { status: 'invalid', reason: `exceeds ${maxBytes} bytes` };

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, maxBytes + 1);
    while (true) {
      const remainingBudget = maxBytes + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remainingBudget));
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { status: 'invalid', reason: `exceeds ${maxBytes} bytes` };
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    if (total === 0) return { status: 'empty' };
    return { status: 'ok', data: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total) };
  } catch (error) {
    return { status: 'invalid', reason: (error as Error).message };
  } finally {
    closeSync(fd);
  }
}

const QODER_PROVISION_LOCK_ROOT = '.qoder-provision-locks';

/**
 * Host-private lock target for one canonical bot home. The lock root is a
 * SIBLING of botHome, never inside the sandbox's read-write BOT_HOME grant or
 * QODER_CONFIG_DIR. The hash avoids exposing custom path bytes in lock names.
 * Used by tests to observe the same lock through its real path while production
 * accesses the identical inode through the pinned lock-root descriptor.
 */
export function qoderProvisionLockTarget(botHome: string): string {
  const canonicalBotHome = realpathSync(botHome);
  const key = createHash('sha256').update(canonicalBotHome).digest('hex').slice(0, 32);
  return join(dirname(canonicalBotHome), QODER_PROVISION_LOCK_ROOT, key);
}

function withSecuredQoderHome<T>(botHome: string, fn: (qoderDir: PinnedDirectory) => T): T {
  if (!botHome || !botHome.trim()) {
    throw new UnsafeQoderIsolatedHomeError('per-bot home path is empty');
  }
  // Normalize via `resolve` to strip trailing slashes and `/.`, which on POSIX
  // would otherwise cause `lstatSync` and `openSync(..., O_NOFOLLOW)` to follow
  // a symlink at `botHome`.
  const normalizedBotHome = resolve(botHome);

  let botHomeExists = false;
  try {
    const st = lstatSync(normalizedBotHome);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UnsafeQoderIsolatedHomeError('per-bot home is not a regular directory');
    }
    botHomeExists = true;
  } catch (error) {
    if (error instanceof UnsafeQoderIsolatedHomeError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (!botHomeExists) {
    mkdirSync(normalizedBotHome, { recursive: true, mode: 0o700 });
  }

  const botHomeDir = openPinnedDirectory(normalizedBotHome, 'per-bot home', {
    enforceMode0700: false,
  });
  return withPinned(botHomeDir, pinnedBotHome => {
    const lockTarget = qoderProvisionLockTarget(pinnedBotHome.anchorPath);
    const lockRoot = dirname(lockTarget);
    mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
    const lockRootDir = openPinnedDirectory(lockRoot, 'Qoder provision lock root', {
      enforceMode0700: true,
    });
    return withPinned(lockRootDir, pinnedLockRoot =>
      // The lock covers settings seeding, HOST reads, and destination sync/scrub.
      // withFileLockSync provides bounded blocking, live-holder identity checks,
      // stale crash-lock recovery, and finally-release on every exit path.
      withFileLockSync(join(pinnedLockRoot.anchorPath, basename(lockTarget)), () => {
        const qoderDir = ensureAndOpenPinnedSubdir(
          pinnedBotHome,
          QODER_SUBDIR,
          'per-bot Qoder home',
          true,
        );
        return withPinned(qoderDir, pinnedQoder => {
          if (!isStrictlyInside(pinnedBotHome.realPath, pinnedQoder.realPath)) {
            throw new UnsafeQoderIsolatedHomeError('per-bot Qoder home escapes BOT_HOME');
          }
          return fn(pinnedQoder);
        });
      }),
    );
  });
}

/**
 * Resolve and secure `<BOT_HOME>/qoder` without following bot-planted symlinks.
 * Creates missing directories with `0700` and tightens `<BOT_HOME>/qoder` to `0700`.
 */
export function secureQoderHome(botHome: string): string {
  return withSecuredQoderHome(botHome, qoderDir => qoderDir.realPath);
}

/**
 * Build a sanitized initial `settings.json` payload for an isolated Qoder home.
 * Copies ONLY safe non-sensitive fields from host `settings.json`:
 * - `security.auth.selectedType`
 * - `model`
 * And populates `permissions.trustDirectories` strictly with canonicalized,
 * deduplicated bot working directories (never copying host `hooks`, private
 * `mcpServers`, or unrelated host `trustDirectories`).
 */
export function buildSeededQoderSettings(
  hostSettings: unknown,
  workingDirs: readonly string[] = [],
): Record<string, unknown> {
  const seeded: Record<string, unknown> = {};

  if (isPlainObject(hostSettings)) {
    const security = hostSettings.security;
    if (isPlainObject(security)) {
      const auth = security.auth;
      if (isPlainObject(auth)) {
        const selectedType = auth.selectedType;
        if (typeof selectedType === 'string' && selectedType.trim().length > 0) {
          seeded.security = { auth: { selectedType } };
        }
      }
    }

    const model = hostSettings.model;
    if (typeof model === 'string' && model.trim().length > 0) {
      seeded.model = model;
    } else if (isPlainObject(model)) {
      const modelName = model.name;
      if (typeof modelName === 'string' && modelName.trim().length > 0) {
        seeded.model = { name: modelName };
      }
    }
  }

  const canonicalTrustDirs: string[] = [];
  const seen = new Set<string>();
  for (const dir of workingDirs) {
    const canonical = canonicalizeWorkingDir(dir);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    canonicalTrustDirs.push(canonical);
  }

  if (canonicalTrustDirs.length > 0) {
    seeded.permissions = { trustDirectories: canonicalTrustDirs };
  }

  return seeded;
}

function readHostQoderSettings(
  sourceConfigDir: string,
  log: (message: string) => void,
): unknown {
  const settingsPath = join(sourceConfigDir, QODER_SETTINGS_FILE);
  const res = readHostRegularFile(settingsPath, MAX_SETTINGS_FILE_BYTES);
  if (res.status === 'missing' || res.status === 'empty') return null;
  if (res.status === 'invalid') {
    log(`[qoder-home] WARN host settings.json unreadable (${res.reason}); seeding defaults only`);
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(res.data.toString('utf8'));
    if (!isPlainObject(parsed)) {
      log('[qoder-home] WARN host settings.json is not a JSON object; seeding defaults only');
      return null;
    }
    return parsed;
  } catch {
    log('[qoder-home] WARN host settings.json is invalid JSON; seeding defaults only');
    return null;
  }
}

function seedSettingsOnce(
  qoderDir: PinnedDirectory,
  sourceConfigDir: string,
  workingDirs: readonly string[],
  log: (message: string) => void,
): boolean {
  const settingsLeafPath = join(qoderDir.anchorPath, QODER_SETTINGS_FILE);
  const existing = assertLeafNotSymlinkOrNonRegular(settingsLeafPath, 'per-bot Qoder settings.json');
  if (existing !== null) {
    if (existing.nlink !== 1) {
      throw new UnsafeQoderIsolatedHomeError('per-bot Qoder settings.json must not be a hard link');
    }
    // Preserve all bot-local mutations (e.g. MCP gateway, model changes) on subsequent restarts.
    return false;
  }

  const hostSettings = readHostQoderSettings(sourceConfigDir, log);
  const seeded = buildSeededQoderSettings(hostSettings, workingDirs);
  const body = Buffer.from(`${JSON.stringify(seeded, null, 2)}\n`, 'utf8');
  writePinnedFileAtomic0600(qoderDir, QODER_SETTINGS_FILE, body, 'per-bot Qoder settings.json');
  return true;
}

/**
 * Provision a bot's isolated Qoder home (`<BOT_HOME>/qoder`) for `QODER_CONFIG_DIR`:
 * 1. Secures `<BOT_HOME>/qoder` (`0700`, rejecting symlinks/escapes).
 * 2. Seeds `<isolatedConfigDir>/settings.json` ONCE if absent with safe fields only.
 * 3. Syncs `.auth/user` + `.auth/machine_id` (`0600`, `O_NOFOLLOW` + atomic write)
 *    in standard mode (`assistantMode: false`), OR enforces the assistant-mode
 *    fail-closed invariant (removes any stale `.auth/user` and `.auth/machine_id`,
 *    never copies host `.auth/*`, and reports PAT vs unauthenticated status).
 */
export function provisionQoderIsolatedHome(
  options: ProvisionQoderIsolatedHomeOptions,
): ProvisionQoderIsolatedHomeResult {
  const log = options.log ?? (() => {});
  const sourceConfigDir = options.sourceConfigDir ?? hostQoderConfigDir();
  const assistantMode = options.assistantMode === true;
  const envMap = options.env ?? process.env;
  const patEnvKey = resolveQoderPatEnvKey(envMap);

  const workingDirs: string[] = [];
  if (options.workingDir) workingDirs.push(options.workingDir);
  if (options.workingDirs) workingDirs.push(...options.workingDirs);

  let isolatedConfigDir = '';
  let seededSettings = false;
  let copiedAuth = false;
  let staleAuthRemoved = false;
  const syncedAuthFiles: string[] = [];

  withSecuredQoderHome(options.botHome, qoderDir => {
    isolatedConfigDir = qoderDir.realPath;
    seededSettings = seedSettingsOnce(qoderDir, sourceConfigDir, workingDirs, log);

    if (assistantMode) {
      // CRITICAL SECURITY INVARIANT:
      // `.auth/user` is an opaque encrypted blob whose refresh_token cannot be stripped,
      // and `.auth/machine_id` carries host machine identity. Never copy host `.auth/*`
      // in assistant mode, and scrub any stale copies left over from a prior standard-mode run.
      const existingAuthDir = openExistingPinnedSubdir(
        qoderDir,
        QODER_AUTH_DIR,
        'per-bot Qoder .auth',
        true,
      );
      if (existingAuthDir !== null) {
        withPinned(existingAuthDir, authDir => {
          staleAuthRemoved = removePinnedRegularFile(
            authDir,
            QODER_AUTH_USER_FILE,
            'per-bot Qoder .auth/user',
          );
          removePinnedRegularFile(
            authDir,
            QODER_AUTH_MACHINE_ID_FILE,
            'per-bot Qoder .auth/machine_id',
          );
        });
      }

      log(
        `[qoder-home] mode=assistant auth=${patEnvKey ? `pat(${patEnvKey})` : 'unauthenticated'} `
        + `copiedAuth=false staleAuthRemoved=${staleAuthRemoved} seededSettings=${seededSettings}`,
      );
      return;
    }

    // Standard mode (`assistantMode: false`): sync `.auth/user` and `.auth/machine_id`
    // from host `<sourceConfigDir>/.auth/` into `<isolatedConfigDir>/.auth/` (0700 / 0600).
    const hostAuthDir = join(sourceConfigDir, QODER_AUTH_DIR);
    const hostUserRes = readHostRegularFile(join(hostAuthDir, QODER_AUTH_USER_FILE), MAX_AUTH_FILE_BYTES);
    const hostMachineIdRes = readHostRegularFile(
      join(hostAuthDir, QODER_AUTH_MACHINE_ID_FILE),
      MAX_AUTH_FILE_BYTES,
    );
    qoderIsolatedHomeTestHooks?.afterHostAuthRead?.();

    const authDirPinned = ensureAndOpenPinnedSubdir(
      qoderDir,
      QODER_AUTH_DIR,
      'per-bot Qoder .auth',
      true,
    );
    withPinned(authDirPinned, authDir => {
      if (hostUserRes.status === 'ok') {
        syncPinnedFile(authDir, QODER_AUTH_USER_FILE, hostUserRes.data, 'per-bot Qoder .auth/user');
        copiedAuth = true;
        syncedAuthFiles.push(QODER_AUTH_USER_FILE);
      } else {
        if (hostUserRes.status === 'invalid' || hostUserRes.status === 'empty') {
          log(
            `[qoder-home] WARN host .auth/user ${hostUserRes.status === 'empty' ? 'is empty' : `unreadable (${hostUserRes.reason})`}`,
          );
        }
        staleAuthRemoved = removePinnedRegularFile(
          authDir,
          QODER_AUTH_USER_FILE,
          'per-bot Qoder .auth/user',
        );
      }

      if (hostMachineIdRes.status === 'ok') {
        syncPinnedFile(
          authDir,
          QODER_AUTH_MACHINE_ID_FILE,
          hostMachineIdRes.data,
          'per-bot Qoder .auth/machine_id',
        );
        syncedAuthFiles.push(QODER_AUTH_MACHINE_ID_FILE);
      } else {
        if (hostMachineIdRes.status === 'invalid') {
          log(`[qoder-home] WARN host .auth/machine_id unreadable (${hostMachineIdRes.reason})`);
        }
        removePinnedRegularFile(
          authDir,
          QODER_AUTH_MACHINE_ID_FILE,
          'per-bot Qoder .auth/machine_id',
        );
      }
    });

    log(
      `[qoder-home] mode=standard copiedAuth=${copiedAuth} synced=${syncedAuthFiles.join(',') || 'none'} `
      + `staleAuthRemoved=${staleAuthRemoved} pat=${patEnvKey ?? 'none'} seededSettings=${seededSettings}`,
    );
  });

  const authMode: QoderIsolatedAuthMode = assistantMode
    ? (patEnvKey ? 'pat' : 'unauthenticated')
    : (patEnvKey ? 'pat' : (copiedAuth ? 'host-auth' : 'unauthenticated'));

  return {
    isolatedConfigDir,
    env: buildQoderIsolatedEnv(isolatedConfigDir),
    authMode,
    copiedAuth,
    syncedAuthFiles,
    staleAuthRemoved,
    patEnvKey,
    seededSettings,
  };
}

/**
 * Resolve the read-only `bwrap` carve-out path for a `qodercli` binary installed
 * inside the host `~/.qoder/bin/...` tree.
 *
 * When `bwrap` masks the host `~/.qoder` with `--tmpfs`, a symlink such as
 * `~/.local/bin/qodercli -> ~/.qoder/bin/qodercli/qodercli-1.1.103` fails
 * `execvp` unless `<canonicalHostQoder>/bin` is selectively `--ro-bind` mounted
 * back inside the `tmpfs` (keeping `.auth/`, `projects/`, and `settings.json`
 * completely masked).
 *
 * Returns `<canonicalHostQoder>/bin` ONLY when:
 * - both `resolvedBin` and `hostQoderDir` canonicalize via `realpathSync`,
 * - `resolvedBin` is a regular file strictly inside `<canonicalHostQoder>/bin/`, and
 * - `<canonicalHostQoder>/bin` itself is a verified real directory (non-symlink).
 *
 * Returns `null` for binaries installed outside `~/.qoder` (e.g. `/usr/local/bin/qodercli`
 * or Homebrew), missing paths, or symlinked `bin` directories.
 */
export function resolveQoderBinCarveOutPath(
  resolvedBin: string,
  hostQoderDir: string = hostQoderConfigDir(),
): string | null {
  if (!resolvedBin || !resolvedBin.trim()) return null;
  if (!hostQoderDir || !hostQoderDir.trim()) return null;

  let canonicalBin: string;
  let canonicalHostQoder: string;
  try {
    canonicalBin = realpathSync(resolvedBin);
    if (!statSync(canonicalBin).isFile()) return null;
    canonicalHostQoder = realpathSync(hostQoderDir);
  } catch {
    return null;
  }

  const binDir = join(canonicalHostQoder, 'bin');
  let binDirStat: Stats;
  try {
    binDirStat = lstatSync(binDir);
  } catch {
    return null;
  }
  if (binDirStat.isSymbolicLink() || !binDirStat.isDirectory()) return null;
  if (!isStrictlyInside(binDir, canonicalBin)) return null;

  return binDir;
}
