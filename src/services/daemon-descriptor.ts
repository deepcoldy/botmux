import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { DAEMON_HEARTBEAT_STALE_MS } from '../utils/daemon-heartbeat.js';
import { withFileLockSync } from '../utils/file-lock.js';

export interface DaemonDescriptorGeneration {
  bootInstanceId?: string;
  processStartIdentity?: string;
  startedAt?: number;
  lastHeartbeat?: number;
}

export function isDaemonDescriptorFresh(descriptor: DaemonDescriptorGeneration, now: number): boolean {
  return typeof descriptor.lastHeartbeat === 'number'
    && Number.isFinite(descriptor.lastHeartbeat)
    // A future heartbeat is valid only within the same bounded clock-skew
    // window. Far-future/corrupt timestamps must not pin an obsolete generation.
    && Math.abs(now - descriptor.lastHeartbeat) <= DAEMON_HEARTBEAT_STALE_MS;
}

function numericIdentity(value: string | undefined): bigint | undefined {
  return value && /^\d+$/u.test(value) ? BigInt(value) : undefined;
}

/** Return true only when two different boots have positive generation evidence
 * that candidate predates current. Legacy/malformed shapes retain last-write-wins. */
export function isDaemonDescriptorOlder(
  candidate: DaemonDescriptorGeneration,
  current: DaemonDescriptorGeneration,
): boolean {
  if (!candidate.bootInstanceId || !current.bootInstanceId
    || candidate.bootInstanceId === current.bootInstanceId) return false;

  // Linux proc start jiffies and Windows creation ticks are monotonic process
  // birth evidence and do not depend on wall-clock adjustments.
  const candidateStart = numericIdentity(candidate.processStartIdentity);
  const currentStart = numericIdentity(current.processStartIdentity);
  if (candidateStart !== undefined && currentStart !== undefined && candidateStart !== currentStart) {
    return candidateStart < currentStart;
  }
  if (typeof candidate.startedAt === 'number' && Number.isFinite(candidate.startedAt)
    && typeof current.startedAt === 'number' && Number.isFinite(current.startedAt)
    && candidate.startedAt !== current.startedAt) {
    return candidate.startedAt < current.startedAt;
  }
  return false;
}

function readDescriptor(path: string): DaemonDescriptorGeneration | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as DaemonDescriptorGeneration
      : undefined;
  } catch {
    return undefined;
  }
}

/** Serialize the compare-and-write transaction with every participating daemon.
 * A fresh newer boot fences late writes; an expired one must not block failover. */
export function writeDaemonDescriptorIfCurrent(
  path: string,
  descriptor: DaemonDescriptorGeneration,
  now = Date.now(),
): boolean {
  mkdirSync(dirname(path), { recursive: true });
  return withFileLockSync(path, () => {
    const current = readDescriptor(path);
    if (current && isDaemonDescriptorFresh(current, now)
      && isDaemonDescriptorOlder(descriptor, current)) return false;
    atomicWriteFileSync(path, JSON.stringify(descriptor), { mode: 0o600 });
    return true;
  });
}

/** The boot check and unlink share the writer lock, so a successor cannot publish
 * between an older process's ownership check and its cleanup unlink. */
export function removeDaemonDescriptorForBoot(path: string, ownBootInstanceId: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return withFileLockSync(path, () => {
      if (!existsSync(path)) return false;
      const current = readDescriptor(path);
      if (typeof current?.bootInstanceId === 'string' && current.bootInstanceId !== ownBootInstanceId) {
        return false;
      }
      try { unlinkSync(path); return true; } catch { return false; }
    });
  } catch {
    // Descriptor cleanup remains best-effort, including during process exit.
    return false;
  }
}
