import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { codexNotifierRoot, codexNotifierWorkerLockPath } from './paths.js';

const LOCK_INITIALIZATION_GRACE_MS = 5_000;
const RELEASE_SENTINEL_MAX_ATTEMPTS = 10;
const RELEASE_SENTINEL_RETRY_MS = 2;
const HARDLINK_FALLBACK_CODES = new Set([
  'EINVAL',
  'EMLINK',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EPERM',
  'EXDEV',
]);

interface WorkerLockRecord {
  pid: number;
  token: string;
  createdAt: string;
}

export interface CodexNotifierWorkerLease {
  acquired: boolean;
  path: string;
  isHeld(): boolean;
  release(): void;
}

export interface AcquireCodexNotifierWorkerLeaseOptions {
  now?: () => number;
  isProcessAlive?: (pid: number) => boolean;
  /** 仅用于确定性并发测试在观测死锁后、进入回收临界区前注入竞争者。 */
  onBeforeReclaimLock?: () => void;
  /** 允许覆盖硬链接原语，便于验证不支持 linkSync 的文件系统降级路径。 */
  linkFile?: (existingPath: string, newPath: string) => void;
}

interface ReclaimSentinel {
  release(): void;
}

function exclusiveCreateFlags(): number {
  return constants.O_WRONLY
    | constants.O_CREAT
    | constants.O_EXCL
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
}

function fsyncDirectory(dirPath: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dirPath, 'r');
  try {
    fsyncSync(fd);
  } catch (error: any) {
    if (error?.code !== 'EINVAL' && error?.code !== 'EBADF') throw error;
  } finally {
    closeSync(fd);
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // 极少数受限运行时禁用 SharedArrayBuffer 时退化为短忙等。
    }
  }
}

function readLock(path: string): WorkerLockRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<WorkerLockRecord>;
    if (
      !Number.isSafeInteger(value.pid)
      || (value.pid ?? 0) <= 0
      || typeof value.token !== 'string'
      || !value.token
      || typeof value.createdAt !== 'string'
    ) {
      return undefined;
    }
    return value as WorkerLockRecord;
  } catch {
    return undefined;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code !== 'ESRCH';
  }
}

function reclaimSentinelPath(lockPath: string): string {
  return `${lockPath}.reclaim`;
}

function createUnheldLease(path: string): CodexNotifierWorkerLease {
  return {
    acquired: false,
    path,
    isHeld() {
      return false;
    },
    release() {},
  };
}

function writeExclusiveFile(filePath: string, payload: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, exclusiveCreateFlags(), 0o600);
    writeFileSync(fd, payload, 'utf8');
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    fsyncDirectory(dirname(filePath));
    return true;
  } catch (error: any) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 关闭失败不影响清理与后续判断。
      }
      try {
        unlinkSync(filePath);
      } catch {
        // 清理自己刚创建的残缺文件失败时交由宽限期兜底。
      }
    }
    if (error?.code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * 先在同目录唯一临时文件写完整 JSON + fsync，再用硬链接排他发布目标锁文件，
 * 彻底消除 0 字节初始化空窗；对不支持硬链接的边缘文件系统安全降级为 O_EXCL 创建。
 */
function publishLockFile(
  lockPath: string,
  record: WorkerLockRecord,
  linkFile: (existingPath: string, newPath: string) => void,
): boolean {
  const payload = `${JSON.stringify(record)}\n`;
  const dir = dirname(lockPath);
  const tmpPath = join(dir, `.${basename(lockPath)}.${process.pid}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, exclusiveCreateFlags(), 0o600);
    writeFileSync(fd, payload, 'utf8');
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    try {
      linkFile(tmpPath, lockPath);
      fsyncDirectory(dir);
      return true;
    } catch (linkError: any) {
      if (linkError?.code === 'EEXIST') return false;
      if (HARDLINK_FALLBACK_CODES.has(linkError?.code)) {
        return writeExclusiveFile(lockPath, payload);
      }
      throw linkError;
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭错误。
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // 临时文件清理失败不影响已确定的发布结果。
    }
  }
}

/** 获取排他回收哨兵 worker.lock.reclaim，带初始化宽限期防死哨兵阻塞。 */
function tryAcquireReclaimSentinel(
  sentinelPath: string,
  pid: number,
  now: () => number,
  isProcessAlive: (pid: number) => boolean,
): ReclaimSentinel | null {
  const sentinelToken = randomUUID();
  const payload = `${JSON.stringify({
    pid,
    token: sentinelToken,
    createdAt: new Date(now()).toISOString(),
  } satisfies WorkerLockRecord)}\n`;

  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number | undefined;
    try {
      fd = openSync(sentinelPath, exclusiveCreateFlags(), 0o600);
      writeFileSync(fd, payload, 'utf8');
      if (process.platform !== 'win32') fchmodSync(fd, 0o600);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          if (readLock(sentinelPath)?.token !== sentinelToken) return;
          try {
            unlinkSync(sentinelPath);
          } catch (error: any) {
            if (error?.code !== 'ENOENT') throw error;
          }
        },
      };
    } catch (error: any) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // 忽略关闭错误。
        }
        try {
          unlinkSync(sentinelPath);
        } catch {
          // 忽略残缺哨兵清理失败。
        }
      }
      if (error?.code !== 'EEXIST') throw error;

      const existing = readLock(sentinelPath);
      if (existing && isProcessAlive(existing.pid)) {
        return null;
      }
      if (!existing) {
        try {
          if (now() - statSync(sentinelPath).mtimeMs < LOCK_INITIALIZATION_GRACE_MS) {
            return null;
          }
        } catch (statError: any) {
          if (statError?.code === 'ENOENT') continue;
          return null;
        }
      } else if (readLock(sentinelPath)?.token !== existing.token) {
        continue;
      }
      try {
        unlinkSync(sentinelPath);
      } catch (unlinkError: any) {
        if (unlinkError?.code !== 'ENOENT') return null;
      }
    }
  }

  return null;
}

function acquireReclaimSentinelForRelease(
  sentinelPath: string,
  pid: number,
  now: () => number,
  isProcessAlive: (pid: number) => boolean,
): ReclaimSentinel | null {
  for (let attempt = 0; attempt < RELEASE_SENTINEL_MAX_ATTEMPTS; attempt++) {
    const sentinel = tryAcquireReclaimSentinel(sentinelPath, pid, now, isProcessAlive);
    if (sentinel) return sentinel;
    if (attempt + 1 < RELEASE_SENTINEL_MAX_ATTEMPTS) {
      sleepSync(RELEASE_SENTINEL_RETRY_MS);
    }
  }
  return null;
}

function createHeldLease(
  path: string,
  sentinelPath: string,
  token: string,
  pid: number,
  now: () => number,
  isProcessAlive: (pid: number) => boolean,
): CodexNotifierWorkerLease {
  let released = false;
  return {
    acquired: true,
    path,
    isHeld() {
      if (released) return false;
      return readLock(path)?.token === token;
    },
    release() {
      if (released) return;
      released = true;
      if (readLock(path)?.token !== token) return;
      const sentinel = acquireReclaimSentinelForRelease(
        sentinelPath,
        pid,
        now,
        isProcessAlive,
      );
      if (!sentinel) return;
      try {
        if (readLock(path)?.token !== token) return;
        try {
          unlinkSync(path);
        } catch (error: any) {
          if (error?.code !== 'ENOENT') throw error;
        }
      } finally {
        sentinel.release();
      }
    },
  };
}

/** 跨 Dashboard 进程独占 core outbox；崩溃遗留锁在 PID 消失后通过排他哨兵安全回收。 */
export function acquireCodexNotifierWorkerLease(
  dataDir: string,
  pid = process.pid,
  options: AcquireCodexNotifierWorkerLeaseOptions = {},
): CodexNotifierWorkerLease {
  const path = codexNotifierWorkerLockPath(dataDir);
  const sentinelPath = reclaimSentinelPath(path);
  const now = options.now ?? Date.now;
  const isProcessAlive = options.isProcessAlive ?? processAlive;
  const linkFile = options.linkFile ?? linkSync;
  mkdirSync(codexNotifierRoot(dataDir), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const record: WorkerLockRecord = {
    pid,
    token,
    createdAt: new Date(now()).toISOString(),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    if (publishLockFile(path, record, linkFile)) {
      return createHeldLease(path, sentinelPath, token, pid, now, isProcessAlive);
    }

    const existing = readLock(path);
    if (existing && isProcessAlive(existing.pid)) {
      return createUnheldLease(path);
    }
    if (!existing) {
      // 兼容旧版本或降级路径在 openSync('wx') 与首条 JSON 写入之间的短窗口：
      // 新鲜但暂时不可解析的文件仍视为被占用，避免并发删锁。
      try {
        if (now() - statSync(path).mtimeMs < LOCK_INITIALIZATION_GRACE_MS) {
          return createUnheldLease(path);
        }
      } catch (statError: any) {
        if (statError?.code === 'ENOENT') continue;
        return createUnheldLease(path);
      }
    }

    options.onBeforeReclaimLock?.();

    const sentinel = tryAcquireReclaimSentinel(sentinelPath, pid, now, isProcessAlive);
    if (!sentinel) {
      return createUnheldLease(path);
    }

    try {
      // 临界区内重新读取并核对原死锁 token / 失效状态，杜绝并发回收误删对方活锁。
      const current = readLock(path);
      let shouldUnlink = true;
      if (current) {
        if (isProcessAlive(current.pid)) {
          return createUnheldLease(path);
        }
        if (existing && current.token !== existing.token) {
          continue;
        }
        if (!existing) {
          continue;
        }
      } else {
        try {
          if (now() - statSync(path).mtimeMs < LOCK_INITIALIZATION_GRACE_MS) {
            return createUnheldLease(path);
          }
        } catch (statError: any) {
          if (statError?.code === 'ENOENT') {
            shouldUnlink = false;
          } else {
            return createUnheldLease(path);
          }
        }
      }

      if (shouldUnlink) {
        try {
          unlinkSync(path);
        } catch (unlinkError: any) {
          if (unlinkError?.code !== 'ENOENT') {
            return createUnheldLease(path);
          }
        }
      }

      if (publishLockFile(path, record, linkFile)) {
        return createHeldLease(path, sentinelPath, token, pid, now, isProcessAlive);
      }
    } finally {
      sentinel.release();
    }
  }

  return createUnheldLease(path);
}
