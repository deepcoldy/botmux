import type { ChildProcess } from 'node:child_process';
import type { DaemonSession } from './types.js';
import { isValidEnqueuedAt } from '../utils/pending-input-queue.js';

export interface WorkerQueueStateReport {
  pendingCount: number;
  oldestEnqueuedAt: number | null;
  /** Internal daemon↔worker correlation; never projected onto observe. */
  queueHandoffId?: string;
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
  if (r.queueHandoffId !== undefined
    && (typeof r.queueHandoffId !== 'string' || r.queueHandoffId.length === 0)) return undefined;
  const handoff = typeof r.queueHandoffId === 'string' ? { queueHandoffId: r.queueHandoffId } : {};
  if (r.pendingCount === 0) {
    if (r.oldestEnqueuedAt !== null) return undefined;
    return { pendingCount: 0, oldestEnqueuedAt: null, ...handoff };
  }
  if (r.oldestEnqueuedAt === null) {
    return { pendingCount: r.pendingCount, oldestEnqueuedAt: null, ...handoff };
  }
  if (!isValidEnqueuedAt(r.oldestEnqueuedAt)) return undefined;
  return { pendingCount: r.pendingCount, oldestEnqueuedAt: r.oldestEnqueuedAt, ...handoff };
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

type DaemonQueueFields = Pick<DaemonSession,
  | 'worker' | 'session' | 'queueHandoff'
  | 'pendingPrompt' | 'pendingPromptEnqueuedAt'
  | 'pendingRawInput' | 'pendingRawInputEnqueuedAt' | 'pendingFollowUpInput'
  | 'pendingAttachments' | 'pendingAttachmentRefusals' | 'pendingFollowUps' | 'pendingCodexAppText'
  | 'pendingCodexAppFollowUps' | 'pendingChatContext' | 'pendingGroupJoinContext'
>;

function hasDaemonPendingOpening(ds: DaemonQueueFields): boolean {
  return (ds.pendingPrompt?.trim().length ?? 0) > 0
    || (ds.pendingAttachments?.length ?? 0) > 0
    || (ds.pendingAttachmentRefusals?.length ?? 0) > 0
    || (ds.pendingFollowUps?.length ?? 0) > 0
    || ds.pendingCodexAppText !== undefined
    || (ds.pendingCodexAppFollowUps?.length ?? 0) > 0
    || ds.pendingChatContext !== undefined
    || ds.pendingGroupJoinContext !== undefined;
}

/** Entries still owned by daemon-side opening/raw buffers. A live promoted
 * activation leaves pendingPrompt as a journal mirror until ACK; the worker owns
 * that entry, so counting the mirror too would double-count the head. */
function summarizeDaemonOwnedQueue(
  ds: DaemonQueueFields,
  promptMirrorsLiveWorker: boolean,
): WorkerQueueStateReport | undefined {
  // A new, not-yet-folded follow-up batch behind that live head is independent
  // of the mirror. It has no entry in any summarized queue yet, so fail closed
  // rather than report a false known-empty interval.
  if (promptMirrorsLiveWorker
    && ((ds.pendingFollowUps?.length ?? 0) > 0 || (ds.pendingCodexAppFollowUps?.length ?? 0) > 0)) {
    return undefined;
  }

  let pendingCount = 0;
  let oldestEnqueuedAt: number | null = null;
  const add = (enqueuedAt: unknown): void => {
    pendingCount += 1;
    if (!isValidEnqueuedAt(enqueuedAt)) return;
    if (oldestEnqueuedAt === null || enqueuedAt < oldestEnqueuedAt) oldestEnqueuedAt = enqueuedAt;
  };
  if (!promptMirrorsLiveWorker && hasDaemonPendingOpening(ds)) add(ds.pendingPromptEnqueuedAt);
  if (ds.pendingRawInput !== undefined) add(ds.pendingRawInputEnqueuedAt);
  if (ds.pendingFollowUpInput !== undefined) add(ds.pendingFollowUpInput.enqueuedAt);
  return { pendingCount, oldestEnqueuedAt };
}

/** Compose the daemon's authoritative per-session queue state for an active
 *  session row. Returns `undefined` when live worker queue telemetry is not
 *  available so consumers project `unknown` instead of synthesizing `0`. */
export function composeSessionQueueState(
  ds: DaemonQueueFields,
): SessionQueueState | undefined {
  const liveWorker = !!ds.worker && !ds.worker.killed;
  const workerState = getReportedWorkerQueueState(ds);
  if (liveWorker && !workerState) return undefined;

  const handoff = liveWorker && ds.queueHandoff?.worker === ds.worker
    ? ds.queueHandoff
    : undefined;
  // ChildProcess.send() and the raw prompt_ready fence only start a transfer.
  // Until the worker reports completion of this exact id, its cached state is
  // still the pre-handoff queue and cannot authorize mirror suppression or zero.
  if (handoff && workerState?.queueHandoffId !== handoff.id) return undefined;

  const promptMirrorsLiveWorker = liveWorker && ds.session.queuedActivationPending === true;
  const daemonState = summarizeDaemonOwnedQueue(ds, promptMirrorsLiveWorker);
  if (!daemonState) return undefined;

  // With no live worker, only concrete daemon buffers can form a known result;
  // the historical dormant/tail-only projection remains unknown.
  if (!workerState && daemonState.pendingCount === 0) return undefined;

  // Mirror promoteQueuedActivationTail's cancellation filter: a write-ahead
  // cancel tombstone can be persisted while the physical tail entry is still
  // being pruned (or after a crash before the cleanup write). Counting it would
  // over-report and could let a cancelled entry's timestamp win oldest.
  const cancelledTurnIds = new Set(ds.session.cancelledActivationTurnIds ?? []);
  const tail = (ds.session.queuedActivationTail ?? [])
    .filter(entry => !cancelledTurnIds.has(entry.turnId));
  const pendingCount = (workerState?.pendingCount ?? 0) + daemonState.pendingCount + tail.length;
  let oldestEnqueuedAt: number | null = null;
  for (const timestamp of [workerState?.oldestEnqueuedAt, daemonState.oldestEnqueuedAt]) {
    if (!isValidEnqueuedAt(timestamp)) continue;
    if (oldestEnqueuedAt === null || timestamp < oldestEnqueuedAt) oldestEnqueuedAt = timestamp;
  }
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
