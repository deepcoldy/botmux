/**
 * Startup + periodic reconciliation of per-session runtime directories that
 * outlive their session: session scratch (#1748) and MCP Gateway socket
 * directories (#1937), and Riff host-operation receipts. The normal close
 * removes scratch and Gateway state once the worker exits;
 * a daemon crash or SIGKILL, and close paths that bypass the worker pool,
 * leave them for this sweep.
 *
 * Every bot daemon runs on the same data dir, so the protection set is every
 * active row of every bot's store, plus this daemon's in-memory sessions. When
 * that set cannot be read completely the round is skipped: without the optional
 * idle policy an active session's scratch is never removed, and even with it an
 * incomplete store view cannot prove that a scratch belongs to this data dir.
 *
 * Rewind backups (#3572) — the data dir's `rewind-backups/<sessionId>/` and
 * the directories next to transcripts registered when a cut wrote there — go
 * by age and count alone (rewind-backup-retention.ts): they need no
 * protection set and are pruned even in a round skipped for want of one. A
 * cut prunes its own backup directory too; this catches sessions that never
 * rewind again.
 */
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as sessionStore from '../services/session-store.js';
import { readGlobalConfig } from '../global-config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { findLiveProcessReferences, type LiveReferenceProbe } from '../utils/dir-process-probe.js';
import { sweepOrphanSessionMcpGatewayDirs } from './plugins/mcp/socket-dir.js';
import { sweepOrphanSessionTempDirs } from './session-temp.js';
import { sweepOrphanRiffHostReceiptDirs } from './riff-host-receipt-cleanup.js';
import { sweepRewindBackups } from './rewind-backup-retention.js';

const RUNTIME_SWEEP_LOCK_DIRNAME = '.runtime-sweep.lock';
const RUNTIME_SWEEP_RECLAIM_DIRNAME = '.runtime-sweep.reclaim';
const RUNTIME_SWEEP_LAST_FILENAME = '.runtime-sweep.last';
const RUNTIME_SWEEP_OWNER_FILENAME = 'owner';
const RUNTIME_SWEEP_LOCK_STALE_MS = 10 * 60_000;
const RUNTIME_SWEEP_LOCK_HEARTBEAT_MS = 60_000;
const RUNTIME_SWEEP_LOCK_INIT_GRACE_MS = 5_000;
const RUNTIME_SWEEP_RECLAIM_STALE_MS = 30_000;
const RUNTIME_SWEEP_ERROR_RETRY_MS = 5 * 60_000;

export interface SessionRuntimeSweepDeps {
  dataDir: string;
  ownActiveSessionIds(): Iterable<string>;
  readAllActiveSessionIds?: (dataDir: string) => ReadonlySet<string>;
  liveReferences?: LiveReferenceProbe;
  /** Read once per round so a Dashboard/CLI flip affects the next sweep without
   * restarting the daemon. Missing/0 keeps active scratch fully protected. */
  readSessionTmpIdleMaxDays?: () => number | undefined;
  /** Included in the cross-daemon cooldown fingerprint so switching roots runs promptly. */
  readSessionTmpRoot?: () => string | undefined;
  /** Cross-daemon cooldown across bots sharing `dataDir` (default 0: always run when unlocked). */
  minIntervalMs?: number;
  /** Stale threshold for the cross-daemon sweep lock (default 10m). */
  lockStaleMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** PID liveness probe override for deterministic tests. */
  isPidAlive?: (pid: number) => boolean;
  sweepScratch?: typeof sweepOrphanSessionTempDirs;
  sweepGateway?: typeof sweepOrphanSessionMcpGatewayDirs;
  sweepRiffReceipts?: typeof sweepOrphanRiffHostReceiptDirs;
  log: { info(message: string): void; warn(message: string): void };
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function parseOwnerPid(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const colon = raw.indexOf(':');
  if (colon <= 0) return undefined;
  const pidPart = raw.slice(0, colon);
  if (!/^\d+$/.test(pidPart)) return undefined;
  const pid = Number.parseInt(pidPart, 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function readLockOwner(ownerFile: string): string | undefined {
  try { return readFileSync(ownerFile, 'utf8').trim(); } catch { return undefined; }
}

function releaseOwnerLockDir(lockPath: string, ownerFile: string, expectedOwner: string, expectedIno?: number): void {
  try {
    const stat = lstatSync(lockPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    if (expectedIno !== undefined && stat.ino !== expectedIno) return;
  } catch { return; }
  if (readLockOwner(ownerFile) !== expectedOwner) return;
  try { unlinkSync(ownerFile); } catch { /* already gone */ }
  try { rmdirSync(lockPath); } catch { /* non-empty: successor took over */ }
}

function isSweepLockStale(
  lockPath: string,
  ownerFile: string,
  nowMs: number,
  isPidAlive: (pid: number) => boolean,
  staleMs: number,
): boolean {
  let stat;
  try { stat = lstatSync(lockPath); } catch { return false; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  const ageMs = nowMs - stat.mtimeMs;
  // Also reclaim locks whose mtime sits beyond `staleMs` in the future (e.g. a
  // backward NTP clock step after a holder hung or had its PID recycled); a
  // healthy live holder stamps mtime back to `now()` on every heartbeat.
  if (ageMs > staleMs || ageMs < -staleMs) return true;
  const owner = readLockOwner(ownerFile);
  if (!owner) return ageMs > RUNTIME_SWEEP_LOCK_INIT_GRACE_MS || ageMs < -RUNTIME_SWEEP_LOCK_INIT_GRACE_MS;
  const pid = parseOwnerPid(owner);
  if (pid === undefined) {
    return ageMs > RUNTIME_SWEEP_LOCK_INIT_GRACE_MS || ageMs < -RUNTIME_SWEEP_LOCK_INIT_GRACE_MS;
  }
  return !isPidAlive(pid);
}

function tryAcquireOwnerLockDirOnce(lockPath: string, ownerFile: string, ownerValue: string, nowMs: number): boolean {
  try {
    mkdirSync(lockPath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  }
  try {
    writeFileSync(ownerFile, ownerValue, { mode: 0o600, flag: 'wx' });
  } catch {
    try { rmdirSync(lockPath); } catch { /* non-empty or already replaced */ }
    return false;
  }
  const t = new Date(nowMs);
  try { utimesSync(lockPath, t, t); } catch { /* best-effort */ }
  return true;
}

function tryReclaimStaleSweepLock(
  dataDir: string,
  lockPath: string,
  ownerFile: string,
  nowMs: number,
  isPidAlive: (pid: number) => boolean,
  staleMs: number,
): boolean {
  const reclaimPath = join(dataDir, RUNTIME_SWEEP_RECLAIM_DIRNAME);
  const reclaimOwnerFile = join(reclaimPath, RUNTIME_SWEEP_OWNER_FILENAME);
  const reclaimOwnerValue = `${process.pid}:${randomBytes(12).toString('hex')}`;
  let acquired = false;
  try {
    acquired = tryAcquireOwnerLockDirOnce(reclaimPath, reclaimOwnerFile, reclaimOwnerValue, nowMs);
  } catch {
    return false;
  }
  if (!acquired && isSweepLockStale(reclaimPath, reclaimOwnerFile, nowMs, isPidAlive, RUNTIME_SWEEP_RECLAIM_STALE_MS)) {
    const staleReclaimOwner = readLockOwner(reclaimOwnerFile);
    let staleReclaimIno: number | undefined;
    try {
      const stat = lstatSync(reclaimPath);
      if (stat.isDirectory() && !stat.isSymbolicLink()) staleReclaimIno = stat.ino;
    } catch { /* vanished */ }
    if (staleReclaimIno !== undefined) {
      if (staleReclaimOwner !== undefined) {
        releaseOwnerLockDir(reclaimPath, reclaimOwnerFile, staleReclaimOwner, staleReclaimIno);
      } else {
        try { rmdirSync(reclaimPath); } catch { /* raced or non-empty */ }
      }
    }
    try {
      acquired = tryAcquireOwnerLockDirOnce(reclaimPath, reclaimOwnerFile, reclaimOwnerValue, nowMs);
    } catch {
      return false;
    }
  }
  if (!acquired) return false;
  let reclaimIno: number | undefined;
  try { reclaimIno = lstatSync(reclaimPath).ino; } catch { /* vanished */ }
  try {
    if (!isSweepLockStale(lockPath, ownerFile, nowMs, isPidAlive, staleMs)) return false;
    if (readLockOwner(reclaimOwnerFile) !== reclaimOwnerValue) return false;
    try { rmSync(lockPath, { recursive: true, force: true }); } catch { return false; }
    return true;
  } finally {
    releaseOwnerLockDir(reclaimPath, reclaimOwnerFile, reclaimOwnerValue, reclaimIno);
  }
}

type SweepLockLease =
  | { status: 'busy' }
  | { status: 'no-dir' }
  | {
      status: 'acquired';
      stillOwned(): boolean;
      heartbeat(): void;
      release(): void;
    };

function tryAcquireSweepLock(
  dataDir: string,
  now: () => number,
  isPidAlive: (pid: number) => boolean,
  staleMs: number,
): SweepLockLease {
  const lockPath = join(dataDir, RUNTIME_SWEEP_LOCK_DIRNAME);
  const ownerFile = join(lockPath, RUNTIME_SWEEP_OWNER_FILENAME);
  const ownerValue = `${process.pid}:${randomBytes(12).toString('hex')}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    let acquired: boolean;
    try {
      acquired = tryAcquireOwnerLockDirOnce(lockPath, ownerFile, ownerValue, now());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'no-dir' };
      return { status: 'busy' };
    }
    if (acquired) {
      let lockIno: number | undefined;
      try { lockIno = lstatSync(lockPath).ino; } catch { /* vanished */ }
      const stillOwned = (): boolean => readLockOwner(ownerFile) === ownerValue;
      return {
        status: 'acquired',
        stillOwned,
        heartbeat: () => {
          if (!stillOwned()) return;
          const t = new Date(now());
          try { utimesSync(lockPath, t, t); } catch { /* best-effort */ }
        },
        release: () => {
          releaseOwnerLockDir(lockPath, ownerFile, ownerValue, lockIno);
        },
      };
    }
    if (attempt === 0 && isSweepLockStale(lockPath, ownerFile, now(), isPidAlive, staleMs)) {
      if (tryReclaimStaleSweepLock(dataDir, lockPath, ownerFile, now(), isPidAlive, staleMs)) continue;
    }
    return { status: 'busy' };
  }
  return { status: 'busy' };
}

function isWithinSweepCooldown(
  dataDir: string,
  minIntervalMs: number,
  configKey: string,
  nowMs: number,
): boolean {
  if (minIntervalMs <= 0) return false;
  const lastPath = join(dataDir, RUNTIME_SWEEP_LAST_FILENAME);
  try {
    const stat = lstatSync(lastPath);
    // Never follow a symlink planted at the cooldown stamp.
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
  } catch { return false; }
  let raw: string;
  try { raw = readFileSync(lastPath, 'utf8'); } catch { return false; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return false; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as { completedAt?: unknown; configKey?: unknown; cooldownMs?: unknown };
  if (typeof record.completedAt !== 'number' || !Number.isFinite(record.completedAt)) return false;
  if (record.configKey !== configKey) return false;
  const effectiveCooldown = typeof record.cooldownMs === 'number'
    && Number.isFinite(record.cooldownMs)
    && record.cooldownMs > 0
    ? Math.min(minIntervalMs, record.cooldownMs)
    : minIntervalMs;
  // Clock rollback (now < completedAt) must never suppress sweeps until time catches up.
  return nowMs >= record.completedAt && nowMs - record.completedAt < effectiveCooldown;
}

function recordSweepCompleted(
  dataDir: string,
  completedAt: number,
  configKey: string,
  cooldownMs?: number,
): void {
  try {
    const payload = cooldownMs !== undefined
      ? { completedAt, configKey, cooldownMs }
      : { completedAt, configKey };
    atomicWriteFileSync(
      join(dataDir, RUNTIME_SWEEP_LAST_FILENAME),
      `${JSON.stringify(payload)}\n`,
      { mode: 0o600, followTargetSymlink: false },
    );
  } catch { /* best-effort */ }
}

/** Single-flight both in-process and across bot daemons sharing `dataDir`. */
export function createSessionRuntimeSweeper(deps: SessionRuntimeSweepDeps): () => Promise<void> {
  const readAll = deps.readAllActiveSessionIds ?? ((dataDir: string) => sessionStore.listActiveSessionIdsAcrossStores(dataDir));
  const liveReferences: LiveReferenceProbe = deps.liveReferences ?? (needles => findLiveProcessReferences(needles));
  const readIdleMaxDays = deps.readSessionTmpIdleMaxDays ?? (() => readGlobalConfig().sessionTmpIdleMaxDays);
  const readSessionTmpRoot = deps.readSessionTmpRoot ?? (() => readGlobalConfig().sessionTmpRoot);
  const minIntervalMs = deps.minIntervalMs ?? 0;
  const lockStaleMs = deps.lockStaleMs ?? RUNTIME_SWEEP_LOCK_STALE_MS;
  const heartbeatIntervalMs = Math.max(25, Math.min(RUNTIME_SWEEP_LOCK_HEARTBEAT_MS, Math.floor(lockStaleMs / 3)));
  const now = deps.now ?? Date.now;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const sweepScratch = deps.sweepScratch ?? sweepOrphanSessionTempDirs;
  const sweepGateway = deps.sweepGateway ?? sweepOrphanSessionMcpGatewayDirs;
  const sweepRiffReceipts = deps.sweepRiffReceipts ?? sweepOrphanRiffHostReceiptDirs;
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    let lease: SweepLockLease | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    const lostOwnership = (): boolean => lease?.status === 'acquired' && !lease.stillOwned();
    try {
      const idleMaxDays = readIdleMaxDays();
      const configKey = JSON.stringify({ idleMaxDays: idleMaxDays ?? 0, root: readSessionTmpRoot() ?? '' });
      if (isWithinSweepCooldown(deps.dataDir, minIntervalMs, configKey, now())) return;
      lease = tryAcquireSweepLock(deps.dataDir, now, isPidAlive, lockStaleMs);
      if (lease.status === 'busy') return;
      if (lease.status === 'acquired') {
        const acquiredLease = lease;
        heartbeatTimer = setInterval(() => acquiredLease.heartbeat(), heartbeatIntervalMs);
        heartbeatTimer.unref?.();
      }
      if (isWithinSweepCooldown(deps.dataDir, minIntervalMs, configKey, now())) return;
      try {
        const backups = await sweepRewindBackups(deps.dataDir);
        if (backups.length > 0) deps.log.info(`[runtime-sweep] removed ${backups.length} rewind backup(s) past retention`);
      } catch (error) {
        deps.log.warn(`[runtime-sweep] rewind backup sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (lostOwnership()) return;
      let protectedIds: Set<string>;
      try {
        protectedIds = new Set([...deps.ownActiveSessionIds(), ...readAll(deps.dataDir)]);
      } catch (error) {
        deps.log.warn(`[runtime-sweep] skipped: active sessions of all bots unavailable: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      let scratch: string[] = [];
      let gateway: string[] = [];
      let riffReceipts: string[] = [];
      let hadSubSweepError = false;
      try {
        scratch = await sweepScratch(deps.dataDir, protectedIds, {
          liveReferences,
          ...(idleMaxDays && idleMaxDays > 0 ? { idleMaxDays } : {}),
        });
      } catch (error) {
        hadSubSweepError = true;
        deps.log.warn(`[runtime-sweep] scratch failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (lostOwnership()) return;
      try {
        gateway = await sweepGateway(deps.dataDir, protectedIds, { liveReferences });
      } catch (error) {
        hadSubSweepError = true;
        deps.log.warn(`[runtime-sweep] Gateway failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (lostOwnership()) return;
      try {
        riffReceipts = await sweepRiffReceipts(deps.dataDir, protectedIds, { liveReferences });
      } catch (error) {
        hadSubSweepError = true;
        deps.log.warn(`[runtime-sweep] Riff receipt failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (scratch.length > 0 || gateway.length > 0 || riffReceipts.length > 0) {
        deps.log.info(`[runtime-sweep] removed ${scratch.length} scratch dir(s), ${gateway.length} orphan Gateway dir(s), ${riffReceipts.length} orphan Riff receipt dir(s)`);
      }
      if (minIntervalMs > 0 && !lostOwnership()) {
        recordSweepCompleted(
          deps.dataDir,
          now(),
          configKey,
          hadSubSweepError ? Math.min(minIntervalMs, RUNTIME_SWEEP_ERROR_RETRY_MS) : undefined,
        );
      }
    } catch (error) {
      deps.log.warn(`[runtime-sweep] failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (lease?.status === 'acquired') lease.release();
      running = false;
    }
  };
}
