import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const STRICT_GIT_SHA_RE = /^[0-9a-f]{7,40}$/;
export const SAFE_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
export const SAFE_FILENAME_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const MULTILINE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const MAX_TOKEN_FILE_BYTES = 4096;
const MAX_JSON_DEPTH = 64;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

export class SecurityError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'SecurityError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class CompileBusyError extends SecurityError {
  constructor(wikiId: string) {
    super('compile_in_progress', `A write operation is already active for wiki "${wikiId}"`, 409);
    this.name = 'CompileBusyError';
  }
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const activeProcessLocks = new Set<string>();

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback */ }
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

export interface FileLockOptions {
  staleMs?: number;
  corruptGraceMs?: number;
  waitMs?: number;
  onBusy?: () => Error;
  trustedRoot?: string;
  onConflict?: (conflictPath: string, reason: string) => void;
  onBeforeReclaimRename?: () => void;
  onBeforeReclaimRestore?: () => void;
}

export function acquireFileLock(lockPath: string, opts: FileLockOptions = {}): () => void {
  const staleMs = opts.staleMs ?? 10 * 60_000;
  const corruptGraceMs = opts.corruptGraceMs ?? 10_000;
  const waitMs = Math.max(0, opts.waitMs ?? 0);
  const absLock = resolve(lockPath);
  const parent = opts.trustedRoot
    ? ensureParentUnderTrustedRoot(opts.trustedRoot, absLock, 0o700)
    : (() => {
        const p = dirname(absLock);
        mkdirSync(p, { recursive: true, mode: 0o700 });
        return p;
      })();
  const parentStat = tryLstat(parent);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new SecurityError('unsafe_lock_dir', 'Lock directory is missing or unsafe', 400);
  }
  const canonicalLock = join(realpathSync(parent), basename(absLock));

  const token = randomUUID();
  const payload = Buffer.from(
    `${JSON.stringify({ token, pid: process.pid, startedAt: new Date().toISOString() })}\n`,
    'utf8',
  );
  const createFlags =
    constants.O_CREAT
    | constants.O_EXCL
    | constants.O_WRONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);

  const tryCreate = (): Stats | null => {
    if (activeProcessLocks.has(canonicalLock)) return null;
    const tmpPath = join(dirname(canonicalLock), `.lock-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    let fd: number | undefined;
    try {
      fd = openSync(tmpPath, createFlags, 0o600);
      let offset = 0;
      while (offset < payload.length) {
        offset += writeSync(fd, payload, offset, payload.length - offset);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      linkSync(tmpPath, canonicalLock);
      const st = tryLstat(canonicalLock);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        throw new SecurityError('unsafe_lock_file', 'Lock path is not a regular file', 400);
      }
      activeProcessLocks.add(canonicalLock);
      return st;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return null;
      throw err;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  };

  const inspectLockStaleness = (
    targetPath: string,
    targetStaleMs: number,
    targetGraceMs: number,
  ): { status: 'missing' | 'live' | 'stale'; st?: Stats; token?: string } => {
    const st = tryLstat(targetPath);
    if (!st) return { status: 'missing' };
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SecurityError('unsafe_lock_file', 'Lock path is a symlink or directory', 400);
    }
    const ageMs = Date.now() - st.mtimeMs;
    let parsedToken: string | undefined;
    let shouldReclaim = false;
    try {
      const rawText = readBoundedFileNoFollow(targetPath, 4096).toString('utf8').trim();
      if (!rawText) {
        shouldReclaim = ageMs >= targetGraceMs;
      } else {
        const parsed = safeJsonParse<unknown>(rawText);
        if (!isPlainRecord(parsed) || typeof parsed.pid !== 'number' || typeof parsed.token !== 'string') {
          shouldReclaim = ageMs >= targetGraceMs;
        } else {
          parsedToken = parsed.token;
          if (parsed.pid !== process.pid && !isProcessAlive(parsed.pid) && ageMs >= Math.min(targetStaleMs, targetGraceMs)) {
            shouldReclaim = true;
          } else if (ageMs >= targetStaleMs && !isProcessAlive(parsed.pid)) {
            shouldReclaim = true;
          }
        }
      }
    } catch (err) {
      if (err instanceof SecurityError && err.code === 'not_found') return { status: 'missing' };
      if (err instanceof SecurityError && err.code === 'symlink_rejected') throw err;
      shouldReclaim = ageMs >= targetGraceMs;
    }
    return shouldReclaim ? { status: 'stale', st, token: parsedToken } : { status: 'live', st, token: parsedToken };
  };

  const preserveDisplacedLock = (reclaimPath: string, reason: string): string => {
    const conflictPath = join(dirname(canonicalLock), `.lock-conflict-${process.pid}-${randomBytes(6).toString('hex')}`);
    let preservedPath = reclaimPath;
    try {
      renameSync(reclaimPath, conflictPath);
      preservedPath = conflictPath;
    } catch {
      // Keep reclaimPath intact if renaming to conflictPath fails.
    }
    opts.onConflict?.(preservedPath, reason);
    console.warn(
      `[cognition-compiler] lock reclaim restore failed for ${canonicalLock}; preserved displaced lock at ${preservedPath}: ${reason}`,
    );
    return preservedPath;
  };

  const acquireReclaimArbiter = (arbPath: string): (() => void) | null => {
    const arbToken = randomUUID();
    const arbPayload = Buffer.from(
      `${JSON.stringify({ token: arbToken, pid: process.pid, startedAt: new Date().toISOString() })}\n`,
      'utf8',
    );
    const arbStaleMs = Math.min(Math.max(corruptGraceMs, 100), 10_000);

    const tryOpenArb = (): Stats | null => {
      let fd: number | undefined;
      try {
        fd = openSync(arbPath, createFlags, 0o600);
        let offset = 0;
        while (offset < arbPayload.length) {
          offset += writeSync(fd, arbPayload, offset, arbPayload.length - offset);
        }
        fsyncSync(fd);
        const arbStat = fstatSync(fd);
        closeSync(fd);
        fd = undefined;
        return arbStat;
      } catch (err) {
        if (fd !== undefined) {
          try { closeSync(fd); } catch { /* ignore */ }
          try { unlinkSync(arbPath); } catch { /* ignore */ }
        }
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return null;
        throw err;
      }
    };

    let arbStat = tryOpenArb();
    if (!arbStat) {
      const existingArb = inspectLockStaleness(arbPath, arbStaleMs, arbStaleMs);
      if (existingArb.status === 'live') return null;
      if (existingArb.status === 'stale' && existingArb.st) {
        const arbMovedPath = join(dirname(canonicalLock), `.lock-reclaim-arb-${process.pid}-${randomBytes(6).toString('hex')}`);
        try {
          renameSync(arbPath, arbMovedPath);
          let matched = false;
          try {
            const moved = tryLstat(arbMovedPath);
            if (moved && !moved.isSymbolicLink() && moved.ino === existingArb.st.ino && moved.dev === existingArb.st.dev) {
              if (existingArb.token !== undefined) {
                const movedRaw = safeJsonParse<unknown>(readBoundedFileNoFollow(arbMovedPath, 4096).toString('utf8'));
                matched = isPlainRecord(movedRaw) && movedRaw.token === existingArb.token;
              } else {
                matched = true;
              }
            }
          } catch {
            matched = false;
          }
          if (matched) {
            try { unlinkSync(arbMovedPath); } catch { /* ignore */ }
          } else {
            try {
              linkSync(arbMovedPath, arbPath);
              try { unlinkSync(arbMovedPath); } catch { /* ignore */ }
            } catch (restoreErr) {
              preserveDisplacedLock(arbMovedPath, restoreErr instanceof Error ? restoreErr.message : String(restoreErr));
              return null;
            }
          }
        } catch {
          // Another reclaimer won the arbiter or removed it.
        }
      }
      arbStat = tryOpenArb();
      if (!arbStat) return null;
    }

    const heldArbStat = arbStat;
    return () => {
      try {
        const cur = tryLstat(arbPath);
        if (cur && !cur.isSymbolicLink() && cur.ino === heldArbStat.ino && cur.dev === heldArbStat.dev) {
          const curRaw = safeJsonParse<unknown>(readBoundedFileNoFollow(arbPath, 4096).toString('utf8'));
          if (isPlainRecord(curRaw) && curRaw.token === arbToken) {
            unlinkSync(arbPath);
          }
        }
      } catch {
        // Never remove a reclaim arbiter owned by another process.
      }
    };
  };

  const tryReclaimStale = (): boolean => {
    if (activeProcessLocks.has(canonicalLock)) return false;
    const preCheck = inspectLockStaleness(canonicalLock, staleMs, corruptGraceMs);
    if (preCheck.status === 'missing') return true;
    if (preCheck.status === 'live') return false;

    // Serialize concurrent stale-lock reclaimers with a short-lived atomic arbiter (<lockPath>.reclaim)
    // to prevent the standard A/B/C three-way race where a lagging reclaimer moves a newer holder's lock.
    const releaseArbiter = acquireReclaimArbiter(`${canonicalLock}.reclaim`);
    if (!releaseArbiter) return false;

    try {
      if (activeProcessLocks.has(canonicalLock)) return false;
      const rechecked = inspectLockStaleness(canonicalLock, staleMs, corruptGraceMs);
      if (rechecked.status === 'missing') return true;
      if (rechecked.status === 'live' || !rechecked.st) return false;
      const st = rechecked.st;
      const parsedToken = rechecked.token;

      // Move the stale lock aside to a unique per-process reclaim path before unlinking,
      // then verify inode/dev (and owner token) and restore via linkSync if a newer lock was moved.
      const reclaimPath = join(dirname(canonicalLock), `.lock-reclaim-${process.pid}-${randomBytes(6).toString('hex')}`);
      let movedLock = false;
      try {
        const cur = tryLstat(canonicalLock);
        if (!cur) return true;
        if (cur.isSymbolicLink() || cur.ino !== st.ino || cur.dev !== st.dev) return false;
        if (parsedToken !== undefined) {
          const curRaw = safeJsonParse<unknown>(readBoundedFileNoFollow(canonicalLock, 4096).toString('utf8'));
          if (!isPlainRecord(curRaw) || curRaw.token !== parsedToken) return false;
        }
        opts.onBeforeReclaimRename?.();
        try {
          renameSync(canonicalLock, reclaimPath);
          movedLock = true;
        } catch (renErr) {
          if ((renErr as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
          return false;
        }
        let matchesStale = false;
        try {
          const moved = tryLstat(reclaimPath);
          if (moved && !moved.isSymbolicLink() && moved.ino === st.ino && moved.dev === st.dev) {
            if (parsedToken !== undefined) {
              const movedRaw = safeJsonParse<unknown>(readBoundedFileNoFollow(reclaimPath, 4096).toString('utf8'));
              matchesStale = isPlainRecord(movedRaw) && movedRaw.token === parsedToken;
            } else {
              matchesStale = true;
            }
          }
        } catch {
          matchesStale = false;
        }
        if (matchesStale) {
          try { unlinkSync(reclaimPath); } catch { /* ignore */ }
          movedLock = false;
          return true;
        }
        // A different holder's lock was swapped in right before renameSync; restore without overwriting a newer link.
        opts.onBeforeReclaimRestore?.();
        try {
          linkSync(reclaimPath, canonicalLock);
          try { unlinkSync(reclaimPath); } catch { /* ignore */ }
          movedLock = false;
          return false;
        } catch (restoreErr) {
          const detail = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
          const preservedPath = preserveDisplacedLock(reclaimPath, detail);
          movedLock = false;
          throw new SecurityError(
            'lock_reclaim_conflict',
            `Lock reclaim displaced a newer lock and failed to restore it; conflict evidence preserved at ${preservedPath}`,
            409,
          );
        }
      } catch (err) {
        if (movedLock) {
          const detail = err instanceof Error ? err.message : String(err);
          const preservedPath = preserveDisplacedLock(reclaimPath, detail);
          throw new SecurityError(
            'lock_reclaim_conflict',
            `Lock reclaim aborted after moving lock; conflict evidence preserved at ${preservedPath}`,
            409,
          );
        }
        if (err instanceof SecurityError) throw err;
        return false;
      }
    } finally {
      releaseArbiter();
    }
  };

  const deadline = Date.now() + waitMs;
  let heldStat = tryCreate();
  while (!heldStat) {
    if (tryReclaimStale()) {
      heldStat = tryCreate();
      if (heldStat) break;
    }
    if (Date.now() >= deadline) {
      throw opts.onBusy ? opts.onBusy() : new SecurityError('lock_busy', 'Resource lock is currently held', 409);
    }
    sleepSyncMs(Math.min(15, Math.max(1, deadline - Date.now())));
    heldStat = tryCreate();
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const cur = tryLstat(canonicalLock);
      if (cur && !cur.isSymbolicLink() && cur.ino === heldStat.ino && cur.dev === heldStat.dev) {
        const curRaw = safeJsonParse<unknown>(readBoundedFileNoFollow(canonicalLock, 4096).toString('utf8'));
        if (isPlainRecord(curRaw) && curRaw.token === token) {
          unlinkSync(canonicalLock);
        }
      }
    } catch {
      // Never delete a lock owned by another holder if verification fails.
    } finally {
      activeProcessLocks.delete(canonicalLock);
    }
  };
}

const STRIPPED_GIT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_OBJECT_DIRECTORY',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
  'GIT_ASKPASS',
  'GIT_EDITOR',
]);

export function buildCleanGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (STRIPPED_GIT_ENV_KEYS.has(k) || k.startsWith('GIT_CONFIG')) continue;
    cleanEnv[k] = v;
  }
  cleanEnv.GIT_TERMINAL_PROMPT = '0';
  cleanEnv.GIT_CONFIG_NOSYSTEM = '1';
  cleanEnv.GIT_CONFIG_GLOBAL = nullDev;
  if (extra) {
    Object.assign(cleanEnv, extra);
  }
  return cleanEnv;
}

export function resolveGitCommonDir(canonicalRoot: string): string | undefined {
  const absRoot = resolve(canonicalRoot);
  const rootStat = tryLstat(absRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return undefined;
  let realRoot: string;
  try {
    realRoot = realpathSync(absRoot);
  } catch {
    return undefined;
  }
  const gitEntry = tryLstat(join(realRoot, '.git'));
  if (!gitEntry || gitEntry.isSymbolicLink() || (!gitEntry.isDirectory() && !gitEntry.isFile())) {
    return undefined;
  }
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const res = spawnSync(
    'git',
    ['-C', realRoot, '-c', `core.hooksPath=${nullDev}`, 'rev-parse', '--git-common-dir'],
    {
      shell: false,
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      env: buildCleanGitEnv(),
    },
  );
  if (res.error || res.status !== 0) return undefined;
  const rawCommon = (res.stdout ?? '').trim();
  if (!rawCommon || CONTROL_CHAR_RE.test(rawCommon)) return undefined;
  const candidate = resolve(realRoot, rawCommon);
  const commonStat = tryLstat(candidate);
  if (!commonStat || commonStat.isSymbolicLink() || !commonStat.isDirectory()) return undefined;
  try {
    return realpathSync(candidate);
  } catch {
    return undefined;
  }
}

export function resolveWikiLockPath(canonicalRoot: string, locksDir?: string): string {
  const absRoot = resolve(canonicalRoot);
  const commonDir = resolveGitCommonDir(absRoot);
  if (commonDir) {
    return join(commonDir, 'cognition-compiler.lock');
  }
  let realRoot = absRoot;
  try {
    realRoot = realpathSync(absRoot);
  } catch {
    // Keep resolved path when root does not yet exist.
  }
  const base = locksDir ? resolve(locksDir) : join(tmpdir(), 'botmux-cognition-locks');
  return join(base, `compile-${sha256Hex(realRoot).slice(0, 16)}.lock`);
}

export function acquireWikiLock(
  canonicalRoot: string,
  wikiId: string,
  opts: { locksDir?: string; staleMs?: number; corruptGraceMs?: number } = {},
): () => void {
  const lockPath = resolveWikiLockPath(canonicalRoot, opts.locksDir);
  return acquireFileLock(lockPath, {
    staleMs: opts.staleMs ?? 10 * 60_000,
    corruptGraceMs: opts.corruptGraceMs ?? 10_000,
    waitMs: 0,
    onBusy: () => new CompileBusyError(wikiId),
  });
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function assertLoopbackBindHost(host: string): '127.0.0.1' {
  if (typeof host !== 'string' || host.trim() !== '127.0.0.1') {
    throw new SecurityError(
      'non_loopback_host',
      'Server must strictly bind to 127.0.0.1',
      400,
    );
  }
  return '127.0.0.1';
}

export function isAllowedLoopbackHostHeader(
  hostHeader: string | string[] | undefined,
  expectedPort?: number,
): boolean {
  if (typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('@') || trimmed.includes('/')) {
    return false;
  }
  const match = /^(127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?$/i.exec(trimmed);
  if (!match) return false;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (expectedPort !== undefined && expectedPort > 0 && port !== expectedPort) return false;
    return true;
  }
  if (expectedPort !== undefined && expectedPort > 0 && expectedPort !== 80) {
    return false;
  }
  return true;
}

export function isAllowedLoopbackOrigin(
  originHeader: string | string[] | undefined,
  expectedPort: number,
  requestHost?: string | string[],
): boolean {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string') return false;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed === 'null' || CONTROL_CHAR_RE.test(trimmed)) return false;
  const match = /^http:\/\/(127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?$/i.exec(trimmed);
  if (!match) return false;
  const originHostname = match[1]!.toLowerCase();
  let originPort: number;
  if (match[2] !== undefined) {
    originPort = Number(match[2]);
    if (!Number.isInteger(originPort) || originPort < 1 || originPort > 65535) return false;
    if (originPort !== expectedPort) return false;
  } else {
    if (expectedPort !== 80) return false;
    originPort = 80;
  }
  if (requestHost !== undefined) {
    if (typeof requestHost !== 'string' || !isAllowedLoopbackHostHeader(requestHost, expectedPort)) {
      return false;
    }
    const hostMatch = /^(127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?$/i.exec(requestHost.trim());
    if (!hostMatch) return false;
    const reqHostname = hostMatch[1]!.toLowerCase();
    const reqPort = hostMatch[2] !== undefined ? Number(hostMatch[2]) : 80;
    if (reqHostname !== originHostname || reqPort !== originPort) return false;
  }
  return true;
}

export function timingSafeTokenEqual(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  // Compare fixed-length SHA-256 digests so token length cannot leak via timing.
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

export function extractBearerToken(authHeader: string | string[] | undefined): string | undefined {
  if (typeof authHeader !== 'string') return undefined;
  const match = /^Bearer\s+([^\s\x00-\x1f\x7f]{1,512})$/i.exec(authHeader.trim());
  return match ? match[1] : undefined;
}

export function readTokenFileStrict(filePath: string): string {
  if (typeof filePath !== 'string' || !filePath.trim() || CONTROL_CHAR_RE.test(filePath)) {
    throw new SecurityError('invalid_token_path', 'Token file path is invalid', 400);
  }
  const abs = resolve(filePath.trim());
  const flags =
    constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
    | (constants.O_NONBLOCK ?? 0);

  let fd: number | undefined;
  try {
    fd = openSync(abs, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new SecurityError('token_file_not_regular', 'Token path must be a regular file', 400);
    }
    if (process.platform !== 'win32') {
      if ((stat.mode & 0o077) !== 0) {
        throw new SecurityError(
          'token_file_permissions_too_open',
          'Token file must not be accessible by group or others (expected mode 0600)',
          400,
        );
      }
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        throw new SecurityError(
          'token_file_owner_mismatch',
          'Token file must be owned by the current process user',
          400,
        );
      }
    }
    if (stat.size > MAX_TOKEN_FILE_BYTES) {
      throw new SecurityError('token_file_too_large', 'Token file exceeds maximum size', 400);
    }
    const buf = readBoundedFd(fd, MAX_TOKEN_FILE_BYTES);
    const token = buf.toString('utf8').trim();
    if (!token || /[\s\x00-\x1f\x7f]/.test(token)) {
      throw new SecurityError('token_file_empty_or_invalid', 'Token file contains empty or invalid token', 400);
    }
    return token;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new SecurityError('token_file_symlink', 'Token file must not be a symbolic link', 400);
    }
    if (code === 'ENOENT') {
      throw new SecurityError('token_file_missing', 'Token file does not exist', 400);
    }
    throw new SecurityError('token_file_read_error', 'Failed to read token file safely', 400);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function readBoundedFd(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  const step = Math.min(65536, maxBytes + 1);
  const scratch = Buffer.allocUnsafe(step);
  while (true) {
    const remaining = maxBytes - total + 1;
    const toRead = Math.min(step, remaining);
    const n = readSync(fd, scratch, 0, toRead, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) {
      throw new SecurityError('file_too_large', `File exceeds ${maxBytes} byte limit`, 413);
    }
    chunks.push(Buffer.from(scratch.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}

export function readBoundedFileNoFollow(filePath: string, maxBytes: number): Buffer {
  if (typeof filePath !== 'string' || !filePath || CONTROL_CHAR_RE.test(filePath)) {
    throw new SecurityError('invalid_path', 'Invalid file path', 400);
  }
  const flags =
    constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
    | (constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new SecurityError('not_regular_file', 'Expected a regular file', 400);
    }
    if (stat.size > maxBytes) {
      throw new SecurityError('file_too_large', `File exceeds ${maxBytes} byte limit`, 413);
    }
    return readBoundedFd(fd, maxBytes);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new SecurityError('symlink_rejected', 'Symbolic links are not allowed', 403);
    }
    if (code === 'ENOENT') {
      throw new SecurityError('not_found', 'File not found', 404);
    }
    throw new SecurityError('read_failed', 'Failed to read file', 500);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function assertNoForbiddenKeys(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new SecurityError('json_too_deep', 'JSON nesting depth limit exceeded', 400);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenKeys(value[i], depth + 1);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new SecurityError('forbidden_json_key', `Forbidden property name: ${key}`, 400);
      }
      assertNoForbiddenKeys((value as Record<string, unknown>)[key], depth + 1);
    }
  }
}

export function safeJsonParse<T = unknown>(raw: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, (key, value) => {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new SecurityError('forbidden_json_key', `Forbidden property name: ${key}`, 400);
      }
      return value;
    });
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    throw new SecurityError('invalid_json', 'Malformed JSON payload', 400);
  }
  assertNoForbiddenKeys(parsed, 0);
  return parsed as T;
}

export function tryLstat(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw err;
  }
}

export function isPathInsideRoot(candidateAbs: string, canonicalRoot: string): boolean {
  const rel = relative(canonicalRoot, candidateAbs);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false;
  return !isAbsolute(rel);
}

export function resolveCanonicalWithAncestor(rawPath: string): string {
  const abs = resolve(rawPath);
  const missing: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = realpathSync(cursor);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return abs;
      }
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      missing.push(basename(cursor));
      cursor = parent;
    }
  }
}

export interface ResolveSafePathOptions {
  allowLeadingSlash?: boolean;
  allowRoot?: boolean;
  mustExist?: boolean;
  allowedDotfiles?: ReadonlySet<string>;
}

export function resolveSafePath(
  rootDir: string,
  relInput: string,
  opts: ResolveSafePathOptions = {},
): { absPath: string; relPath: string; canonicalRoot: string } {
  if (typeof relInput !== 'string' || CONTROL_CHAR_RE.test(relInput) || relInput.includes('\0')) {
    throw new SecurityError('invalid_path', 'Path contains invalid characters', 400);
  }
  if (relInput.includes('\\') || WINDOWS_DRIVE_RE.test(relInput)) {
    throw new SecurityError('invalid_path', 'Path must use forward-slash relative segments', 400);
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolve(rootDir));
  } catch {
    throw new SecurityError('root_not_found', 'Root directory does not exist', 404);
  }

  let normalizedInput = relInput;
  if (opts.allowLeadingSlash && normalizedInput.startsWith('/')) {
    normalizedInput = normalizedInput.slice(1);
  } else if (normalizedInput.startsWith('/')) {
    throw new SecurityError('invalid_path', 'Absolute path is not allowed', 400);
  }

  if (normalizedInput === '' || normalizedInput === '/') {
    if (opts.allowRoot) {
      return { absPath: canonicalRoot, relPath: '', canonicalRoot };
    }
    throw new SecurityError('invalid_path', 'Path must not be empty', 400);
  }

  const rawSegments = normalizedInput.split('/');
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') {
      throw new SecurityError('invalid_path', 'Path contains empty or dot segment', 400);
    }
    if (seg === '..') {
      throw new SecurityError('path_traversal', 'Path traversal segment is forbidden', 403);
    }
    if (seg.startsWith('.') && !opts.allowedDotfiles?.has(seg)) {
      throw new SecurityError('dotfile_forbidden', 'Access to dotfiles is forbidden', 403);
    }
    segments.push(seg);
  }

  const candidate = resolve(canonicalRoot, ...segments);
  if (!isPathInsideRoot(candidate, canonicalRoot)) {
    throw new SecurityError('path_traversal', 'Path escapes root directory', 403);
  }
  if (!opts.allowRoot && candidate === canonicalRoot) {
    throw new SecurityError('invalid_path', 'Path must reference an entry inside root', 400);
  }

  // Verify every existing segment is not a symlink and stays strictly inside canonicalRoot.
  let current = canonicalRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const st = tryLstat(current);
    if (!st) {
      if (opts.mustExist) {
        throw new SecurityError('not_found', 'Requested path does not exist', 404);
      }
      break;
    }
    if (st.isSymbolicLink()) {
      throw new SecurityError('symlink_rejected', 'Symbolic links are not allowed', 403);
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new SecurityError('unsafe_dir', 'Parent path segment is not a directory', 400);
    }
    let realCurrent: string;
    try {
      realCurrent = realpathSync(current);
    } catch {
      throw new SecurityError('not_found', 'Requested path cannot be resolved', 404);
    }
    if (!isPathInsideRoot(realCurrent, canonicalRoot)) {
      throw new SecurityError('symlink_escape', 'Path resolves outside root directory', 403);
    }
  }

  return {
    absPath: candidate,
    relPath: segments.join('/'),
    canonicalRoot,
  };
}

export function ensureSafeSubdir(
  trustedRoot: string,
  relSegments: readonly string[],
  mode = 0o700,
): string {
  const absRoot = resolve(trustedRoot);
  const rootStat = tryLstat(absRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SecurityError('unsafe_root_dir', 'Trusted root directory is missing or unsafe', 403);
  }
  const canonicalRoot = realpathSync(absRoot);
  let current = canonicalRoot;
  for (const seg of relSegments) {
    if (
      typeof seg !== 'string'
      || seg.length === 0
      || seg === '.'
      || seg === '..'
      || seg.includes('/')
      || seg.includes('\\')
      || CONTROL_CHAR_RE.test(seg)
    ) {
      throw new SecurityError('invalid_path', `Invalid subdirectory segment: ${String(seg)}`, 400);
    }
    current = join(current, seg);
    let st = tryLstat(current);
    if (!st) {
      try {
        mkdirSync(current, { mode });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      }
      st = tryLstat(current);
    }
    if (!st) {
      throw new SecurityError('unsafe_dir', 'Failed to verify subdirectory', 500);
    }
    if (st.isSymbolicLink()) {
      throw new SecurityError('symlink_rejected', `Symbolic link directory is forbidden: ${seg}`, 403);
    }
    if (!st.isDirectory()) {
      throw new SecurityError('unsafe_dir', `Expected directory at segment: ${seg}`, 400);
    }
    const realCurrent = realpathSync(current);
    if (!isPathInsideRoot(realCurrent, canonicalRoot)) {
      throw new SecurityError('symlink_escape', 'Subdirectory resolves outside trusted root', 403);
    }
    current = realCurrent;
  }
  return current;
}

function ensureParentUnderTrustedRoot(trustedRoot: string, targetPath: string, dirMode: number): string {
  const absRoot = resolve(trustedRoot);
  const rootStat = tryLstat(absRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SecurityError('unsafe_root_dir', 'Trusted root directory is missing or unsafe', 403);
  }
  const canonicalRoot = realpathSync(absRoot);
  const absTarget = resolve(targetPath);
  let rel: string;
  if (isPathInsideRoot(absTarget, canonicalRoot)) {
    rel = relative(canonicalRoot, absTarget);
  } else if (isPathInsideRoot(absTarget, absRoot)) {
    rel = relative(absRoot, absTarget);
  } else {
    throw new SecurityError('path_traversal', 'Target path escapes trusted root directory', 403);
  }
  if (!rel || rel === '.') {
    throw new SecurityError('invalid_path', 'Target path must reference a file inside trusted root', 400);
  }
  const segments = rel.split(sep);
  if (segments.some((s) => !s || s === '.' || s === '..')) {
    throw new SecurityError('path_traversal', 'Target path contains invalid traversal segment', 403);
  }
  return ensureSafeSubdir(canonicalRoot, segments.slice(0, -1), dirMode);
}

export type AtomicWriteModePolicy = boolean | 'ensure-owner-exec';

function applyAtomicWriteModePolicy(fd: number, mode: number, exactMode: AtomicWriteModePolicy): void {
  if (!exactMode || process.platform === 'win32') return;
  const cur = fstatSync(fd).mode & 0o777;
  if (exactMode === true) {
    const desired = mode & 0o777;
    if (cur !== desired) {
      fchmodSync(fd, desired);
    }
    return;
  }
  if ((mode & 0o100) !== 0 && (cur & 0o100) === 0) {
    fchmodSync(fd, cur | 0o100);
  } else if ((mode & 0o100) === 0 && (cur & 0o111) !== 0) {
    fchmodSync(fd, cur & 0o666);
  }
}

export function atomicWriteFile(
  targetPath: string,
  content: string | Buffer,
  mode = 0o600,
  trustedRoot?: string,
  exactMode: AtomicWriteModePolicy = false,
): void {
  const rawAbs = resolve(targetPath);
  const dirMode = (mode & 0o044) !== 0 ? 0o755 : 0o700;
  let parent: string;
  let abs: string;
  let canonicalRoot: string | undefined;
  if (trustedRoot !== undefined) {
    parent = ensureParentUnderTrustedRoot(trustedRoot, rawAbs, dirMode);
    canonicalRoot = realpathSync(resolve(trustedRoot));
    abs = join(parent, basename(rawAbs));
  } else {
    abs = rawAbs;
    parent = dirname(abs);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }

  const parentStat = tryLstat(parent);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new SecurityError('unsafe_parent_dir', 'Parent directory is missing or unsafe', 400);
  }

  const existing = tryLstat(abs);
  if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
    throw new SecurityError('unsafe_target_file', 'Target file is a symlink or directory', 400);
  }

  const tmpPath = join(parent, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const flags =
    constants.O_CREAT
    | constants.O_EXCL
    | constants.O_WRONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);

  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const fd = openSync(tmpPath, flags, mode);
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    applyAtomicWriteModePolicy(fd, mode, exactMode);
    fsyncSync(fd);
  } catch (err) {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  closeSync(fd);

  try {
    if (canonicalRoot !== undefined && !isPathInsideRoot(realpathSync(parent), canonicalRoot)) {
      throw new SecurityError('symlink_escape', 'Parent directory escaped trusted root before rename', 403);
    }
    const preRename = tryLstat(abs);
    if (preRename && (preRename.isSymbolicLink() || preRename.isDirectory())) {
      throw new SecurityError('unsafe_target_file', 'Target file became unsafe before rename', 400);
    }
    renameSync(tmpPath, abs);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function writeFileExclusiveAtomic(
  targetPath: string,
  content: string | Buffer,
  mode = 0o600,
  trustedRoot?: string,
  exactMode: AtomicWriteModePolicy = false,
): boolean {
  const rawAbs = resolve(targetPath);
  const dirMode = (mode & 0o044) !== 0 ? 0o755 : 0o700;
  let parent: string;
  let abs: string;
  if (trustedRoot !== undefined) {
    parent = ensureParentUnderTrustedRoot(trustedRoot, rawAbs, dirMode);
    abs = join(parent, basename(rawAbs));
  } else {
    abs = rawAbs;
    parent = dirname(abs);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const parentStat = tryLstat(parent);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new SecurityError('unsafe_parent_dir', 'Parent directory is missing or unsafe', 400);
  }
  const existing = tryLstat(abs);
  if (existing) {
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      throw new SecurityError('unsafe_target_file', 'Target file is a symlink or directory', 400);
    }
    return false;
  }
  const tmpPath = join(parent, `.tmp-excl-${process.pid}-${randomBytes(6).toString('hex')}`);
  const flags =
    constants.O_CREAT
    | constants.O_EXCL
    | constants.O_WRONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, flags, mode);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    applyAtomicWriteModePolicy(fd, mode, exactMode);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    linkSync(tmpPath, abs);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
    throw err;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

export function appendLineDurable(
  targetPath: string,
  line: string,
  mode = 0o600,
  trustedRoot?: string,
): void {
  const rawAbs = resolve(targetPath);
  let abs: string;
  if (trustedRoot !== undefined) {
    const parent = ensureParentUnderTrustedRoot(trustedRoot, rawAbs, 0o700);
    abs = join(parent, basename(rawAbs));
  } else {
    abs = rawAbs;
    const parent = dirname(abs);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const existing = tryLstat(abs);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new SecurityError('unsafe_target_file', 'Append target is unsafe', 400);
  }
  const flags =
    constants.O_CREAT
    | constants.O_APPEND
    | constants.O_WRONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
  const payload = Buffer.from(line.endsWith('\n') ? line : `${line}\n`, 'utf8');
  const fd = openSync(abs, flags, mode);
  try {
    let offset = 0;
    while (offset < payload.length) {
      offset += writeSync(fd, payload, offset, payload.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function validateGitSha(sha: unknown): string {
  if (typeof sha !== 'string' || !STRICT_GIT_SHA_RE.test(sha)) {
    throw new SecurityError('invalid_sha', 'Commit SHA must be 7-40 lowercase hex characters', 400);
  }
  return sha;
}

export function validateSafeId(id: unknown, field = 'id'): string {
  if (
    typeof id !== 'string'
    || !SAFE_ID_RE.test(id)
    || id.includes('..')
    || id === '.'
    || CONTROL_CHAR_RE.test(id)
  ) {
    throw new SecurityError(`invalid_${field}`, `Invalid ${field}`, 400);
  }
  return id;
}

export function validateSafeFilenameId(id: unknown, field = 'id'): string {
  if (
    typeof id !== 'string'
    || !SAFE_FILENAME_ID_RE.test(id)
    || id.includes('..')
    || id.startsWith('.')
    || CONTROL_CHAR_RE.test(id)
  ) {
    throw new SecurityError(`invalid_${field}`, `Invalid ${field}`, 400);
  }
  return id;
}

export function sanitizeSingleLine(value: unknown, maxLen = 512): string {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHAR_GLOBAL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function sanitizeMultiline(value: unknown, maxLen = 65536): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(MULTILINE_CONTROL_RE, '')
    .trim()
    .slice(0, maxLen);
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (normalized.length === 0) return 1;
  return normalized.split(/\r?\n/).length;
}

export function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item)));
    return `[${items.join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs: string[] = [];
  for (const key of keys) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    const item = record[key];
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
  }
  return `{${pairs.join(',')}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function toSlug(raw: string, maxLen = 40, fallbackPrefix = 'topic-'): string {
  const nfc = raw.normalize('NFC');
  const ascii = nfc
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  if (ascii.length === 0) {
    const prefix = fallbackPrefix || 'topic-';
    return `${prefix}${sha256Hex(nfc).slice(0, 12)}`;
  }

  const hasDroppedNonAsciiWord =
    /[^\x00-\x7f]/.test(nfc)
    && /[\p{L}\p{N}]/u.test(nfc.replace(/[\x00-\x7f]+/g, ''));
  if (!hasDroppedNonAsciiWord) {
    return ascii;
  }

  const normalized = nfc.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  const hash = sha256Hex(normalized).slice(0, 8);
  const prefixBudget = maxLen - hash.length - 1;
  if (prefixBudget <= 0) {
    return hash.slice(0, Math.max(1, maxLen));
  }
  const prefix = ascii.slice(0, prefixBudget).replace(/-+$/g, '');
  return prefix.length > 0 ? `${prefix}-${hash}` : hash.slice(0, maxLen);
}

// Secret patterns aligned with src/core/wiki/linter.ts (Gate 4) plus extra credential forms.
const SECRET_REPLACE_RULES: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    pattern: /(?<![A-Za-z0-9_])(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
    replacement: '[REDACTED_GH_TOKEN]',
  },
  {
    pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  {
    pattern: /(?<![A-Za-z0-9])AKLT[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED_CLOUD_KEY]',
  },
  {
    pattern: /(?<![A-Za-z0-9-])xox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: '[REDACTED_SLACK_TOKEN]',
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
    replacement: 'Bearer [REDACTED]',
  },
  {
    pattern: /\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|sqlserver|https?):\/\/([^\s:@/]*):([^\s@/]+)@([^\s/]+)/gi,
    replacement: '$1://[REDACTED]:[REDACTED]@$4',
  },
  {
    pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|private[_-]?key|password|passwd|pwd|token|secret)(\s*[:=]\s*)(['"`])(?![\s*]*\3)[^'"`\r\n]{6,}\3/gi,
    replacement: '$1$2$3[REDACTED]$3',
  },
  {
    pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|private[_-]?key|password|passwd|pwd|secret|token)(\s*[:=]\s*)(?!\s|[*]{2,}|<|\[|\{|your[_-]|example|placeholder|changeme|REDACTED)[A-Za-z0-9_./+=-]{12,}\b/gi,
    replacement: '$1$2[REDACTED]',
  },
  {
    pattern: /(https?:\/\/[^\s"'<>)]+[?&](?:X-Amz-Signature|X-Tos-Signature|X-Goog-Signature|Signature|token|viewToken|cardViewToken)=)[^&\s"'<>)]+/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /\b(set-cookie|cookie)(\s*:\s*)[^\s;][^\r\n]{6,}/gi,
    replacement: '$1$2[REDACTED]',
  },
  {
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
];

// Matches all 6 raw Feishu/IM ID families (1+ suffix) while keeping common snake_case code identifiers intact.
export const RAW_IM_ID_RE = /(?<![A-Za-z0-9_])(cli|ou|oc|on|omt|om)_([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?![A-Za-z0-9_-])/g;
export const RAW_IM_ID_EXACT_RE = /^(cli|ou|oc|on|omt|om)_[A-Za-z0-9_-]{1,128}$/;

export const SAFE_CODE_IM_IDENTIFIERS = new Set([
  'on_error', 'on_click', 'on_close', 'on_exit', 'on_start', 'on_stop', 'on_change',
  'on_load', 'on_open', 'on_message', 'on_ready', 'on_call', 'on_disk', 'on_demand',
  'on_prem', 'on_premise', 'on_host', 'on_timeout', 'on_retry', 'on_success', 'on_failure',
  'on_update', 'on_delete', 'on_create', 'on_init', 'on_end', 'on_data', 'on_line',
  'on_drain', 'on_finish', 'on_connect', 'on_disconnect', 'on_reconnect', 'on_tick',
  'on_event', 'on_select', 'on_submit', 'on_focus', 'on_blur', 'on_key', 'on_press',
  'cli_session', 'cli_version', 'cli_args', 'cli_flags', 'cli_mode', 'cli_tool',
  'cli_path', 'cli_id', 'cli_bin', 'cli_config', 'cli_output', 'cli_command',
  'cli_name', 'cli_type', 'cli_help', 'cli_test', 'cli_run', 'cli_err', 'cli_log',
]);

// Strip personal home directories and temporary folders without mangling normal app/ops paths or API routes.
const HOST_PATH_RES: readonly RegExp[] = [
  /\/Users\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>),;]*)?/g,
  /\/home\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>),;]*)?/g,
  /\/private\/(?:var\/folders|tmp)\/[^\s"'`<>),;]+/g,
  /\/root\/[^\s"'`<>),;]+/g,
  /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\[^\s"'`<>),;]*)?/g,
];

export const IDENTITY_NAME_KEYS = new Set([
  'sendername', 'sender_name',
  'chatname', 'chat_name',
  'displayname', 'display_name',
  'username', 'user_name',
  'authorname', 'author_name',
  'realname', 'real_name',
  'fullname', 'full_name',
  'givenname', 'given_name',
  'firstname', 'first_name',
  'familyname', 'family_name',
  'lastname', 'last_name',
  'middlename', 'middle_name',
  'preferredname', 'preferred_name',
  'nickname', 'nick_name',
]);

export const PERSON_CONTAINER_KEYS = new Set([
  'sender', 'author', 'operator', 'user', 'actor', 'member', 'owner', 'from', 'assignee', 'creator', 'reporter',
  'profile', 'person', 'contact', 'participant', 'participants', 'members', 'recipient', 'attendee',
  'fromuser', 'from_user',
]);

const KNOWN_ID_VALUE_KEYS = new Set([
  'chatid', 'chat_id', 'larkappid', 'lark_app_id', 'openid', 'open_id',
  'unionid', 'union_id', 'messageid', 'message_id', 'open_message_id',
  'rootmessageid', 'root_message_id', 'threadid', 'thread_id', 'root_id',
  'chatref', 'chat_ref',
]);

const NON_SECRET_NUMERIC_TOKEN_KEYS = new Set([
  'tokens',
  'maxtoken', 'maxtokens',
  'inputtoken', 'inputtokens',
  'outputtoken', 'outputtokens',
  'prompttoken', 'prompttokens',
  'completiontoken', 'completiontokens',
  'totaltoken', 'totaltokens',
  'tokencount', 'tokencounts', 'tokenlimit', 'tokenlimits',
  'tokenusage', 'tokenused', 'tokenbudget',
  'remainingtoken', 'remainingtokens', 'usedtoken', 'usedtokens',
]);

function isSensitiveValueKey(rawKey: string, value: unknown): boolean {
  const lowerKey = rawKey.toLowerCase();
  if (
    lowerKey === 'authorization'
    || lowerKey === 'cookie'
    || lowerKey === 'set-cookie'
    || lowerKey.endsWith('secret')
    || lowerKey.endsWith('password')
    || lowerKey === 'apikey'
    || lowerKey === 'api_key'
  ) {
    return true;
  }

  const parts = rawKey
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([A-Za-z])([0-9])/g, '$1_$2')
    .replace(/([0-9])([A-Za-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[-_]+/)
    .filter(Boolean);
  if (!parts.some((part) => part === 'token' || part === 'tokens')) return false;

  const canonicalKey = parts.join('');
  const isNumericCounter = typeof value === 'number'
    && Number.isFinite(value)
    && NON_SECRET_NUMERIC_TOKEN_KEYS.has(canonicalKey);
  return !isNumericCounter;
}

function hasTraceProtectionFlag(obj: Record<string, unknown>): boolean {
  return obj.protectedResults === true
    || obj.protected === true
    || obj.restricted === true
    || obj.unverifiable === true
    || obj.eventsUnverifiable === true
    || obj.protectedGap === true
    || (obj.protectedGap !== undefined && obj.protectedGap !== null && obj.protectedGap !== false && obj.protectedGap !== 0 && obj.protectedGap !== '');
}

function isTurnRedactedMarker(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'turn_redacted';
}

/**
 * Apply the same protection boundary to parsed records and bundles that the
 * streaming events.jsonl scanner applies to raw event objects. Depth overflow
 * is protected because an uninspected subtree must not become a fail-open gap.
 */
export function isProtectedTraceRecord(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  if (hasTraceProtectionFlag(raw)) return true;
  if (isPlainRecord(raw.meta) && hasTraceProtectionFlag(raw.meta)) return true;
  if (Array.isArray(raw.events)) {
    for (const event of raw.events) {
      if (isPlainRecord(event) && hasTraceProtectionFlag(event)) return true;
    }
  }

  const seen = new WeakSet<object>();
  const pending: Array<{ value: object; depth: number }> = [{ value: raw, depth: 0 }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.depth > MAX_JSON_DEPTH) return true;
    if (seen.has(current.value)) continue;
    seen.add(current.value);

    if (Array.isArray(current.value)) {
      for (const item of current.value) {
        if (item && typeof item === 'object') pending.push({ value: item, depth: current.depth + 1 });
      }
      continue;
    }

    const record = current.value as Record<string, unknown>;
    if (isTurnRedactedMarker(record.type) || isTurnRedactedMarker(record.kind)) return true;
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') pending.push({ value, depth: current.depth + 1 });
    }
  }
  return false;
}

const MAX_NESTED_JSON_SCRUB_BYTES = 16_384;
const MAX_NESTED_JSON_SCRUB_DEPTH = 6;

export function pseudonymizeImId(rawId: string, salt: string): string {
  const digest = createHmac('sha256', salt).update(rawId, 'utf8').digest('hex').slice(0, 12);
  if (rawId.startsWith('oc_')) return `c_${digest}`;
  if (rawId.startsWith('cli_')) return `app_${digest}`;
  if (rawId.startsWith('omt_')) return `t_${digest}`;
  if (rawId.startsWith('om_')) return `m_${digest}`;
  return `u_${digest}`;
}

export interface ScrubOptions {
  salt?: string;
  redactImIds?: boolean;
  stripHostPaths?: boolean;
  extraHostPaths?: readonly string[];
  redactIdentityFields?: boolean;
  redactNestedJson?: boolean;
  keepNames?: boolean;
  identityNames?: ReadonlyArray<{ raw: string; replacement: string }>;
}

export function scrubText(input: string, opts: ScrubOptions = {}): string {
  if (!input) return '';
  let out = input;
  for (const rule of SECRET_REPLACE_RULES) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  if (opts.redactImIds !== false) {
    const salt = opts.salt ?? 'cognition-compiler-default-redaction';
    out = out.replace(RAW_IM_ID_RE, (match) => {
      if (SAFE_CODE_IM_IDENTIFIERS.has(match.toLowerCase())) return match;
      return pseudonymizeImId(match, salt);
    });
  }
  if (opts.stripHostPaths) {
    const extras = opts.extraHostPaths ?? [];
    for (const hostPath of extras) {
      if (hostPath && hostPath.length >= 2) {
        out = out.split(hostPath).join('<workspace>');
      }
    }
    const home = homedir();
    if (home && home.length >= 2 && !extras.includes(home)) {
      out = out.split(home).join('<workspace>');
    }
    for (const re of HOST_PATH_RES) {
      out = out.replace(re, '<workspace>');
    }
  }
  if (opts.identityNames && opts.identityNames.length > 0 && !opts.keepNames) {
    for (const item of opts.identityNames) {
      if (item.raw.length >= 2 && out.includes(item.raw)) {
        out = out.split(item.raw).join(item.replacement);
      }
    }
  }
  return out;
}

function scrubNestedJsonString(raw: string, opts: ScrubOptions, depth: number, jsonDepth: number): string {
  if (
    !opts.redactNestedJson
    || jsonDepth >= MAX_NESTED_JSON_SCRUB_DEPTH
    || raw.length < 2
    || raw.length > MAX_NESTED_JSON_SCRUB_BYTES
  ) {
    return scrubText(raw, opts);
  }
  const trimmed = raw.trim();
  if (!((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
    return scrubText(raw, opts);
  }
  try {
    const parsed = safeJsonParse<unknown>(trimmed);
    if (parsed && typeof parsed === 'object') {
      const scrubbed = scrubValue(parsed, opts, depth + 1, '', jsonDepth + 1);
      const before = JSON.stringify(parsed);
      const after = JSON.stringify(scrubbed);
      if (before !== after) {
        return after;
      }
    }
  } catch {
    // Fall through to plain text scrubbing if not valid bounded JSON.
  }
  return scrubText(raw, opts);
}

export function scrubValue(
  value: unknown,
  opts: ScrubOptions = {},
  depth = 0,
  parentKeyLower = '',
  jsonDepth = 0,
): unknown {
  if (depth > MAX_JSON_DEPTH) return '[TRUNCATED]';
  if (typeof value === 'string') return scrubNestedJsonString(value, opts, depth, jsonDepth);
  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item, opts, depth + 1, parentKeyLower, jsonDepth));
  }
  if (value && typeof value === 'object') {
    const salt = opts.salt ?? 'cognition-compiler-default-redaction';
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const scrubbedKey = scrubText(k, { salt, redactImIds: opts.redactImIds, stripHostPaths: opts.stripHostPaths });
      if (!scrubbedKey || FORBIDDEN_OBJECT_KEYS.has(scrubbedKey)) continue;
      const lowerKey = k.toLowerCase();
      if (opts.stripHostPaths && (k === 'transcriptPath' || k === 'workingDir' || k === 'cwd' || k === 'oncallTraceDir' || k === 'oncallTraceRoot')) {
        if (typeof v === 'string' && v.length > 0) {
          out[scrubbedKey] = '<workspace>';
          continue;
        }
      }
      if (isSensitiveValueKey(k, v)) {
        out[scrubbedKey] = '[REDACTED]';
        continue;
      }
      if (opts.redactIdentityFields && !opts.keepNames && typeof v === 'string') {
        if (IDENTITY_NAME_KEYS.has(lowerKey) || (lowerKey === 'name' && PERSON_CONTAINER_KEYS.has(parentKeyLower))) {
          out[scrubbedKey] = '[REDACTED_NAME]';
          continue;
        }
      }
      if (opts.redactImIds !== false && typeof v === 'string' && KNOWN_ID_VALUE_KEYS.has(lowerKey)) {
        const trimmed = v.trim();
        if (RAW_IM_ID_EXACT_RE.test(trimmed)) {
          out[scrubbedKey] = pseudonymizeImId(trimmed, salt);
          continue;
        }
      }
      out[scrubbedKey] = scrubValue(v, opts, depth + 1, lowerKey, jsonDepth);
    }
    return out;
  }
  return value;
}

export function hasSecretOrRawImId(text: string, strictPrivacy = true): boolean {
  for (const rule of SECRET_REPLACE_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(text)) return true;
  }
  if (strictPrivacy) {
    RAW_IM_ID_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = RAW_IM_ID_RE.exec(text)) !== null) {
      if (!SAFE_CODE_IM_IDENTIFIERS.has(m[0]!.toLowerCase())) return true;
    }
  }
  return false;
}

export function neutralizeMarkdownLinks(text: string): string {
  // Prevent untrusted prose from forming relative markdown links that break lint Gate 3.
  return text.replace(/\]\s*\(/g, '] (');
}

export function loadOrCreateRedactionSalt(stateDir: string): string {
  const saltPath = join(resolve(stateDir), 'redaction-salt');
  const existing = tryLstat(saltPath);
  if (existing && existing.isFile() && !existing.isSymbolicLink()) {
    try {
      return readTokenFileStrict(saltPath);
    } catch {
      // Regenerate if unreadable/corrupt; prefer failing closed over weak salt.
    }
  }
  const salt = randomBytes(32).toString('hex');
  atomicWriteFile(saltPath, `${salt}\n`, 0o600, stateDir);
  return salt;
}
