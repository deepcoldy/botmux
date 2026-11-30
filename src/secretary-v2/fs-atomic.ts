/**
 * Atomic durable JSON I/O, directory locking, Beijing ISO time/week helpers,
 * and fail-closed parsing for Secretary v2.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { SecretaryV2Error } from './types.js';

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;

/** Validate an identifier used as a directory/file path segment. */
export function assertSafePathSegment(value: string, label: string): string {
  if (!value || !/^[A-Za-z0-9_.-]{1,128}$/.test(value) || value === '.' || value === '..') {
    throw new SecretaryV2Error('secretary_invalid_path_segment', `invalid ${label}: ${value}`);
  }
  return value;
}

/** Format a Date/epoch as Beijing (+08:00) ISO-8601 string. */
export function formatBeijingIso(input: Date | number | string = new Date()): string {
  const ms = typeof input === 'number'
    ? input
    : typeof input === 'string'
      ? Date.parse(input)
      : input.getTime();
  if (!Number.isFinite(ms)) {
    throw new SecretaryV2Error('secretary_state_corrupt', `invalid timestamp: ${String(input)}`);
  }
  const shifted = new Date(ms + BEIJING_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  const millis = String(shifted.getUTCMilliseconds()).padStart(3, '0');
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}.${millis}+08:00`;
}

/** Compute Beijing-time ISO week key (YYYY-Www). */
export function beijingIsoWeek(input: Date | number | string = new Date()): string {
  const ms = typeof input === 'number'
    ? input
    : typeof input === 'string'
      ? Date.parse(input)
      : input.getTime();
  if (!Number.isFinite(ms)) {
    throw new SecretaryV2Error('secretary_state_corrupt', `invalid timestamp for ISO week: ${String(input)}`);
  }
  const bj = new Date(ms + BEIJING_OFFSET_MS);
  // Shift to Thursday of the same ISO week (UTC fields represent Beijing wall clock)
  const day = bj.getUTCDay() || 7; // Mon=1 .. Sun=7
  const thursday = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() + 4 - day));
  const isoYear = thursday.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((thursday.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Stable JSON serialization with sorted object keys for deterministic hashing. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(v => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function ensureDirPrivate(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    // Some virtual filesystems do not support fsync on directories; best effort after file fsync.
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Atomic durable write: temp file in same directory -> fsync(file) -> rename -> optional fsync(dir).
 */
export function writeTextAtomic(
  filePath: string,
  content: string,
  opts: { mode?: number; fsyncParentDir?: boolean; beforeRename?: () => void } = {},
): void {
  const dir = dirname(filePath);
  ensureDirPrivate(dir);
  const tmpPath = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  const mode = opts.mode ?? 0o600;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'wx', mode);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    opts.beforeRename?.();
    renameSync(tmpPath, filePath);
    if (opts.fsyncParentDir !== false) {
      fsyncDir(dir);
    }
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  opts: { mode?: number; fsyncParentDir?: boolean; beforeRename?: () => void } = {},
): void {
  writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, opts);
}

/**
 * Fail-closed JSON reader: returns null ONLY on ENOENT; throws `secretary_state_corrupt` on any parse/IO error.
 * 文件存在但内容是 JSON 字面量 `null` 也按损坏处理——`null` 返回值专属「文件不存在」，
 * 否则调用方会把损坏的绑定/总账当成空文件重新初始化。
 */
export function readJsonStrict<T>(filePath: string): T | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw new SecretaryV2Error(
      'secretary_state_corrupt',
      `failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SecretaryV2Error(
      'secretary_state_corrupt',
      `corrupt JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsed === null) {
    throw new SecretaryV2Error('secretary_state_corrupt', `corrupt JSON in ${filePath}: literal null`);
  }
  return parsed as T;
}

interface LockOwner { pid: number; token: string }

function readLockOwner(ownerFile: string): LockOwner | null {
  try {
    const [pid, token] = readFileSync(ownerFile, 'utf8').trim().split(':');
    const n = Number(pid);
    return Number.isInteger(n) && n > 0 && token ? { pid: n, token } : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/**
 * Synchronous exclusive directory lock using atomic mkdir (.lock dir).
 * 锁目录里写 `pid:token`：只有持有者进程已不在、且锁超过 LOCK_STALE_MS 才视为遗留锁接管；
 * 释放时只删 token 仍是自己的锁，避免旧持有者的 finally 删掉别人已接管的锁。
 */
export function withDirLock<T>(dir: string, fn: () => T, timeoutMs = LOCK_TIMEOUT_MS): T {
  ensureDirPrivate(dir);
  const lockDir = join(dir, '.lock');
  const ownerFile = join(lockDir, 'owner');
  const deadline = Date.now() + timeoutMs;
  const token = randomBytes(8).toString('hex');

  while (true) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      try {
        writeFileSync(ownerFile, `${process.pid}:${token}:${Date.now()}\n`, { mode: 0o600, flag: 'wx' });
      } catch (err) {
        try { rmdirSync(lockDir); } catch { /* ignore */ }
        throw err;
      }
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      // Check stale lock: old AND its holder process is gone (or never recorded an owner).
      try {
        const st = statSync(lockDir);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          const owner = readLockOwner(ownerFile);
          if (!owner || !isPidAlive(owner.pid)) {
            // 接管前再核一次：仍是刚才判定为遗留的那把锁才删。
            let removed = false;
            if (readLockOwner(ownerFile)?.token === owner?.token) {
              try { if (existsSync(ownerFile)) unlinkSync(ownerFile); } catch { /* ignore */ }
              try { rmdirSync(lockDir); removed = true; } catch { /* ignore */ }
            }
            if (removed) continue;
          }
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new SecretaryV2Error('secretary_lock_timeout', `lock timeout on ${dir}`);
      }
      // Short synchronous sleep via Atomics.wait on a private buffer (zero CPU spin)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }

  try {
    return fn();
  } finally {
    if (readLockOwner(ownerFile)?.token === token) {
      try { unlinkSync(ownerFile); } catch { /* ignore */ }
      try { rmdirSync(lockDir); } catch { /* ignore */ }
    }
  }
}

/** Node ID helper: DM/group = chatId, topic = `${chatId}/${topicId}`. */
export function nodeIdFor(chatId: string, topicId?: string | null): string {
  return topicId ? `${chatId}/${topicId}` : chatId;
}
