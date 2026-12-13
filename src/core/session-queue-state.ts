import type { ChildProcess } from 'node:child_process';
import type { DaemonSession } from './types.js';
import { isValidEnqueuedAt } from '../utils/pending-input-queue.js';

export interface WorkerQueueStateReport {
  pendingCount: number;
  oldestEnqueuedAt: number | null;
}

/**
 * Per-session pending input queue state.
 * - `known`: `pendingCount` counts queued entries (not raw coalesced messages)
 *   and `oldestEnqueuedAt` is the earliest `enqueuedAt` (epoch ms) among
 *   pending entries (`null` when empty or no entry carries a valid timestamp).
 * - `unknown`: queue telemetry is unavailable (never synthesized as `0`).
 */
export type SessionQueueState =
  | {
      status: 'known';
      pendingCount: number;
      oldestEnqueuedAt: number | null;
    }
  | {
      status: 'unknown';
      pendingCount: 'unknown';
      oldestEnqueuedAt: 'unknown';
    };

export const UNKNOWN_SESSION_QUEUE_STATE: SessionQueueState = {
  status: 'unknown',
  pendingCount: 'unknown',
  oldestEnqueuedAt: 'unknown',
};

function isValidPendingCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeWorkerQueueReport(raw: unknown): WorkerQueueStateReport | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!isValidPendingCount(r.pendingCount)) return undefined;
  if (r.pendingCount === 0) {
    if (r.oldestEnqueuedAt !== null) return undefined;
    return { pendingCount: 0, oldestEnqueuedAt: null };
  }
  if (r.oldestEnqueuedAt === null) {
    return { pendingCount: r.pendingCount, oldestEnqueuedAt: null };
  }
  if (!isValidEnqueuedAt(r.oldestEnqueuedAt)) return undefined;
  return { pendingCount: r.pendingCount, oldestEnqueuedAt: r.oldestEnqueuedAt };
}

/** Latest queue-state report from each live worker process. A replacement
 *  worker starts without inherited telemetry; exit handling clears the retired
 *  process's entry so stale state is never reported as `0`. */
const workerQueueStates = new WeakMap<ChildProcess, WorkerQueueStateReport>();

export function recordWorkerQueueState(worker: ChildProcess, report: WorkerQueueStateReport): boolean {
  const normalized = normalizeWorkerQueueReport(report);
  if (!normalized) {
    workerQueueStates.delete(worker);
    return false;
  }
  workerQueueStates.set(worker, normalized);
  return true;
}

export function clearWorkerQueueState(worker: ChildProcess): void {
  workerQueueStates.delete(worker);
}

export function getReportedWorkerQueueState(
  ds: Pick<DaemonSession, 'worker'>,
): WorkerQueueStateReport | undefined {
  if (!ds.worker || ds.worker.killed) return undefined;
  return workerQueueStates.get(ds.worker);
}

/** Compose the daemon's authoritative per-session queue state for an active
 *  session row. Returns `undefined` when live worker queue telemetry is not
 *  available so consumers project `unknown` instead of synthesizing `0`. */
export function composeSessionQueueState(
  ds: Pick<DaemonSession, 'worker' | 'session'>,
): SessionQueueState | undefined {
  const workerState = getReportedWorkerQueueState(ds);
  if (!workerState) return undefined;

  // Mirror promoteQueuedActivationTail's cancellation filter: a write-ahead
  // cancel tombstone can be persisted while the physical tail entry is still
  // being pruned (or after a crash before the cleanup write). Counting it would
  // over-report and could let a cancelled entry's timestamp win oldest.
  const cancelledTurnIds = new Set(ds.session.cancelledActivationTurnIds ?? []);
  const tail = (ds.session.queuedActivationTail ?? [])
    .filter(entry => !cancelledTurnIds.has(entry.turnId));
  const pendingCount = workerState.pendingCount + tail.length;
  let oldestEnqueuedAt: number | null = workerState.oldestEnqueuedAt;
  for (const entry of tail) {
    if (!isValidEnqueuedAt(entry.enqueuedAt)) continue;
    if (oldestEnqueuedAt === null || entry.enqueuedAt < oldestEnqueuedAt) {
      oldestEnqueuedAt = entry.enqueuedAt;
    }
  }
  if (pendingCount === 0) oldestEnqueuedAt = null;
  return {
    status: 'known',
    pendingCount,
    oldestEnqueuedAt,
  };
}

/** Validate an untrusted IPC `queueState` payload and normalize it into the
 *  canonical `SessionQueueState`. Missing, unknown, or malformed payloads
 *  always degrade to `unknown` rather than `0`. */
export function normalizeSessionQueueState(raw: unknown): SessionQueueState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return UNKNOWN_SESSION_QUEUE_STATE;
  const value = raw as Record<string, unknown>;
  if (value.status !== 'known') return UNKNOWN_SESSION_QUEUE_STATE;
  const normalized = normalizeWorkerQueueReport(value);
  if (!normalized) return UNKNOWN_SESSION_QUEUE_STATE;
  return {
    status: 'known',
    pendingCount: normalized.pendingCount,
    oldestEnqueuedAt: normalized.oldestEnqueuedAt,
  };
}
