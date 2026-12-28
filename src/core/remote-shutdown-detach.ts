import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { DaemonToWorker } from '../types.js';
import * as sessionStore from '../services/session-store.js';
import { logger } from '../utils/logger.js';
import type { DaemonSession } from './types.js';
import { isRemoteBackendType } from './persistent-backend.js';
import {
  REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS,
  type RemoteRunnerConfig,
} from '../adapters/backend/remote-runner-config.js';
import { waitForFinalOutputDeliveryDrain } from './final-output-delivery-drain.js';
import {
  DEFAULT_REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS,
  REMOTE_ADMISSION_RESTORE_TIMEOUT_MS,
  REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS,
  REMOTE_SHUTDOWN_BATCH_PERSIST_TIMEOUT_MS,
  REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS,
  REMOTE_SHUTDOWN_FINAL_OUTPUT_DRAIN_TIMEOUT_MS,
  REMOTE_SHUTDOWN_INITIAL_SNAPSHOT_TIMEOUT_MS,
} from './shutdown-budgets.js';

type ShutdownPhase = 'prepare' | 'abort';

type ShutdownPhaseResult = {
  ok: boolean;
  taskId: string | null;
  error?: string;
};

export type PreparedRemoteShutdown = {
  ok: true;
  fence: 'prepared';
  requestId: string;
  taskId: string | null;
  /** Runtime lineage sampled before the worker fence. A workerless transaction
   * must still own this exact value at persistence time; a live transaction may
   * advance only to its drained `taskId`. */
  runtimeTaskIdAtPrepare: string | null;
  /** Fresh durable lineage sampled before installing the fence. Phase 2 uses
   * it as a lock-protected compare-and-set guard, while also accepting an
   * already-idempotent target written by the ordinary task-id callback. */
  durableTaskIdAtPrepare: string | null;
  durableOwnerAtPrepare: {
    pid: number | null;
    larkAppId: string | null;
    backendType: string | null;
  };
  /** Set only after the exact cross-process fresh read succeeds. Used when a
   * prepared worker exits before an all-or-nothing rollback can reach it. */
  lineageVerified: boolean;
  /** Exact generation fenced by `requestId`. Null means the active logical
   * session was already workerless and only its runtime lineage needs an exact
   * durable verification. */
  worker: ChildProcess | null;
};

export type RemoteShutdownFailure = {
  ok: false;
  requestId?: string;
  taskId: string | null;
  error: string;
  /** Phase-2 coordinator policy. Ownership ambiguity must stay fenced; a
   * plain atomic-write I/O failure may restore the exact prepared worker. */
  rollbackDisposition?: 'abort_safe' | 'retain_fence';
};

/** A prepare refusal that is proven to have happened before the worker/backend
 * fence. It must never be sent an abort request. */
export type UnfencedRemoteShutdownRefusal = RemoteShutdownFailure & {
  fence: 'none';
};

/** A prepare attempt whose exact worker may have installed its backend fence.
 * Preparation deliberately does not restore admission inline; the fleet
 * coordinator includes this handle in its one concurrent abort wave. */
export type PossiblyFencedRemoteShutdown = RemoteShutdownFailure & {
  fence: 'possible';
  requestId: string;
  worker: ChildProcess;
  expectedAbortTaskId?: string | null;
};

export type RemoteShutdownPrepareResult =
  | PreparedRemoteShutdown
  | UnfencedRemoteShutdownRefusal
  | PossiblyFencedRemoteShutdown;

export type RemoteShutdownPrepareOptions = {
  drainTimeoutMs?: number;
  finalOutputDrainTimeoutMs?: number;
  abortTimeoutMs?: number;
  /** Absolute transaction deadline. A worker is never asked to fence unless
   * phase-2 plus the configured admission-restore reserve remain after drain. */
  deadlineMs?: number;
  now?: () => number;
  /** One projection sampled by prepareRemoteFleetForShutdown before any fence. */
  durableSnapshot?: sessionStore.ActiveRemoteShutdownSnapshot;
};

export type RemoteFleetPrepareEntry = {
  ds: DaemonSession;
  result: RemoteShutdownPrepareResult;
};

export type FencedRemoteShutdownParticipant =
  | PreparedRemoteShutdown
  | PossiblyFencedRemoteShutdown;

export type UniqueDaemonShutdownSessions =
  | { ok: true; sessions: DaemonSession[] }
  | { ok: false; sessionId: string; error: string };

/** The active registry can retain multiple aliases to one exact runtime object
 * after transfer/restore. Process that object once, but refuse two distinct
 * objects claiming the same durable session id: there is no unique generation
 * that shutdown can safely fence or retire. */
export function collectUniqueDaemonShutdownSessions(
  candidates: Iterable<DaemonSession>,
): UniqueDaemonShutdownSessions {
  const seenObjects = new Set<DaemonSession>();
  const bySessionId = new Map<string, DaemonSession>();
  const sessions: DaemonSession[] = [];
  for (const ds of candidates) {
    if (seenObjects.has(ds)) continue;
    seenObjects.add(ds);
    const sessionId = ds.session.sessionId;
    const existing = bySessionId.get(sessionId);
    if (existing && existing !== ds) {
      return {
        ok: false,
        sessionId,
        error: `distinct daemon session generations share session id ${sessionId}`,
      };
    }
    bySessionId.set(sessionId, ds);
    sessions.push(ds);
  }
  return { ok: true, sessions };
}

export type RemoteShutdownDetachOutcome =
  | {
      ok: true;
      requestId: string;
      taskId: string | null;
      disposition: 'lineage_persisted';
      worker?: ChildProcess;
    }
  | RemoteShutdownFailure;

function label(ds: DaemonSession): string {
  return ds.session.sessionId.slice(0, 8);
}

export function __testOnly_remoteRunnerShutdownProviderTimeoutMs(
  operationTimeoutMs: number | undefined,
): number {
  const normalized = typeof operationTimeoutMs === 'number'
      && Number.isSafeInteger(operationTimeoutMs)
      && operationTimeoutMs >= 100
      && operationTimeoutMs <= REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS
    ? operationTimeoutMs
    : 30_000;
  const cap = REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS
    ?? DEFAULT_REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS;
  return Math.min(cap, normalized);
}

function shutdownProviderOperationTimeoutMs(ds: DaemonSession): number | undefined {
  const backend = ds.initConfig?.backendType ?? ds.session.backendType;
  if (backend !== 'remote-runner') return undefined;
  // Keep default (unconfigured) shutdown aligned with the 48s DAEMON_SHUTDOWN_MAX_MS
  // envelope: only reserve a separate provider-control timeout when the deployment
  // explicitly widens the budget via BOTMUX_REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS.
  if (REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS === undefined) return undefined;
  return __testOnly_remoteRunnerShutdownProviderTimeoutMs(
    (ds.initConfig?.backendConfig as RemoteRunnerConfig | undefined)?.operationTimeoutMs,
  );
}

function shutdownOperationTimeoutMs(ds: DaemonSession): number {
  const providerTimeoutMs = shutdownProviderOperationTimeoutMs(ds);
  return providerTimeoutMs === undefined ? 0 : providerTimeoutMs + 5_000;
}

function admissionRestoreTimeoutMs(ds: DaemonSession): number {
  return Math.max(REMOTE_ADMISSION_RESTORE_TIMEOUT_MS, shutdownOperationTimeoutMs(ds));
}

function workerHasExited(worker: ChildProcess): boolean {
  return (worker.exitCode !== null && worker.exitCode !== undefined)
    || (worker.signalCode !== null && worker.signalCode !== undefined);
}

const MAX_SAFE_TIMER_MS = 2_147_483_647;

function isValidOptionalDeadlineMs(deadlineMs: number | undefined): boolean {
  return deadlineMs === undefined || Number.isFinite(deadlineMs);
}

function isValidOptionalPositiveTimeoutMs(timeoutMs: number | undefined): boolean {
  return timeoutMs === undefined || (Number.isFinite(timeoutMs)
    && timeoutMs > 0
    && timeoutMs <= MAX_SAFE_TIMER_MS);
}

function isValidOptionalNonNegativeTimeoutMs(timeoutMs: number | undefined): boolean {
  return timeoutMs === undefined || (Number.isFinite(timeoutMs)
    && timeoutMs >= 0
    && timeoutMs <= MAX_SAFE_TIMER_MS);
}

function readFiniteNow(now: () => number): number | null {
  let value: number;
  try {
    value = now();
  } catch {
    return null;
  }
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clampTimerMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs)) return 1;
  return Math.min(MAX_SAFE_TIMER_MS, Math.max(1, Math.trunc(timeoutMs)));
}

function findDuplicateSessionIds(sessionIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const added = new Set<string>();
  for (const sessionId of sessionIds) {
    if (seen.has(sessionId)) {
      if (!added.has(sessionId)) {
        added.add(sessionId);
        duplicates.push(sessionId);
      }
    } else {
      seen.add(sessionId);
    }
  }
  return duplicates;
}

/** A phase request can still be queued when send() reports backpressure with
 * false. Keep its response/exit/disconnect listeners until an authoritative
 * outcome instead of inventing a pre-fence refusal or dropping a successful ACK. */
function sendPhaseRequest(worker: ChildProcess, message: DaemonToWorker): boolean {
  if (worker.connected === false) return false;
  try {
    worker.send(message);
    return true;
  } catch {
    return false;
  }
}

/** Commit has no result ACK. Retirement remains safe when a backpressured commit
 * cannot be confirmed, so preserve the direct SIGTERM fallback for this path. */
function sendCommit(worker: ChildProcess, message: DaemonToWorker): boolean {
  if (worker.connected === false) return false;
  try {
    const accepted = worker.send(message);
    return accepted !== false;
  } catch {
    return false;
  }
}

/** Attach the exact-worker response/exit listeners before publishing a phase
 * request. Results from another generation/session/request are inert. */
function requestPhase(
  ds: DaemonSession,
  worker: ChildProcess,
  requestId: string,
  phase: ShutdownPhase,
  timeoutMs: number,
  prepareDrainTimeoutMs = timeoutMs,
  backendOperationTimeoutMs?: number,
): Promise<ShutdownPhaseResult> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: ShutdownPhaseResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeListener('message', onMessage);
      worker.removeListener('exit', onExit);
      worker.removeListener('disconnect', onDisconnect);
      resolve(result);
    };
    const onMessage = (raw: unknown): void => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;
      if (msg.type !== 'remote_shutdown_result'
          || msg.requestId !== requestId
          || msg.phase !== phase) return;
      const okValid = typeof msg.ok === 'boolean';
      const taskIdValid = msg.taskId === null
        || (typeof msg.taskId === 'string' && msg.taskId.length > 0);
      const errorValid = msg.error === undefined || typeof msg.error === 'string';
      if (!okValid || !taskIdValid || !errorValid) {
        finish({
          ok: false,
          taskId: null,
          error: 'invalid_shutdown_result_payload',
        });
        return;
      }
      const taskId = msg.taskId as string | null;
      if (ds.worker !== worker) {
        finish({ ok: false, taskId, error: 'stale_worker_generation' });
        return;
      }
      const error = msg.error as string | undefined;
      finish({
        ok: msg.ok as boolean,
        taskId,
        ...(error ? { error } : {}),
      });
    };
    const onExit = (): void => finish({
      ok: false,
      taskId: null,
      error: `worker_exited_during_shutdown_${phase}`,
    });
    const onDisconnect = (): void => finish({
      ok: false,
      taskId: null,
      error: `worker_disconnected_during_shutdown_${phase}`,
    });
    const timer = setTimeout(() => finish({
      ok: false,
      taskId: null,
      error: `remote_shutdown_${phase}_timeout`,
    }), clampTimerMs(timeoutMs));
    timer.unref?.();
    worker.on('message', onMessage);
    worker.once('exit', onExit);
    worker.once('disconnect', onDisconnect);
    const message: DaemonToWorker = phase === 'prepare'
      ? {
          type: 'remote_shutdown_prepare',
          requestId,
          drainTimeoutMs: prepareDrainTimeoutMs,
          ...(backendOperationTimeoutMs !== undefined ? { operationTimeoutMs: backendOperationTimeoutMs } : {}),
        }
      : {
          type: 'remote_shutdown_abort',
          requestId,
          ...(backendOperationTimeoutMs !== undefined ? { operationTimeoutMs: backendOperationTimeoutMs } : {}),
        };
    if (!sendPhaseRequest(worker, message)) {
      finish({ ok: false, taskId: null, error: `remote_shutdown_${phase}_send_failed` });
    }
  });
}

function clearWorkerOwnership(ds: DaemonSession, worker: ChildProcess): void {
  if (ds.worker !== worker) return;
  ds.worker = null;
  ds.workerPort = null;
  ds.workerToken = null;
  ds.workerViewToken = null;
  ds.workerCardViewToken = null;
  ds.managedTurnOrigin = undefined;
  ds.remoteShutdownState = undefined;
}

function clearWorkerlessShutdownState(ds: DaemonSession, requestId: string): void {
  if (ds.remoteShutdownState?.requestId !== requestId) return;
  if (ds.worker) return;
  ds.remoteShutdownState = undefined;
}

/** Daemon-owned accepted input has not crossed worker IPC yet. The bot-wide
 * mutation lease blocks new admissions, but these older buffers must also be
 * empty before a worker can be detached. */
function daemonInputBlocker(ds: DaemonSession): string | null {
  const parts: string[] = [];
  if (ds.pendingRepoCommitInFlight || ds.worktreeCreating) parts.push('initial_start=1');
  if (ds.pendingPrompt) parts.push('prompt=1');
  if (ds.pendingRawInput) parts.push('raw=1');
  if (ds.pendingFollowUpInput) parts.push('raw_followup=1');
  if ((ds.pendingFollowUps?.length ?? 0) > 0) {
    parts.push(`followups=${ds.pendingFollowUps!.length}`);
  }
  if (ds.session.queued) parts.push('queued=1');
  return parts.length > 0 ? parts.join(',') : null;
}

async function abortWorkerPreparation(
  ds: DaemonSession,
  worker: ChildProcess,
  requestId: string,
  timeoutMs: number,
  lineageVerified = false,
  exactTask?: { taskId: string | null },
): Promise<ShutdownPhaseResult> {
  if (workerHasExited(worker)) {
    if (ds.worker && ds.worker !== worker) {
      return {
        ok: false,
        taskId: ds.remoteShutdownState?.taskId ?? ds.session.riffParentTaskId ?? null,
        error: 'new_worker_generation',
      };
    }
    if (lineageVerified) {
      if (ds.worker === worker) clearWorkerOwnership(ds, worker);
      else clearWorkerlessShutdownState(ds, requestId);
      return { ok: true, taskId: ds.session.riffParentTaskId ?? null };
    }
    // No backend remains to ACK admission restoration and the drained lineage
    // was not durably recovered. Retain a daemon-side fence instead of claiming
    // rollback success and permitting a stale-lineage replacement.
    if (!ds.remoteShutdownState || ds.remoteShutdownState.requestId === requestId) {
      ds.remoteShutdownState = {
        phase: 'prepared',
        requestId,
        taskId: ds.session.riffParentTaskId ?? null,
      };
    }
    return {
      ok: false,
      taskId: ds.session.riffParentTaskId ?? null,
      error: 'worker_exited_before_admission_restore',
    };
  }
  if (ds.worker !== worker) {
    return {
      ok: false,
      taskId: ds.remoteShutdownState?.taskId ?? ds.session.riffParentTaskId ?? null,
      error: 'new_worker_generation',
    };
  }
  const result = await requestPhase(
    ds,
    worker,
    requestId,
    'abort',
    timeoutMs,
    timeoutMs,
    shutdownProviderOperationTimeoutMs(ds),
  );
  if (result.ok) {
    if (ds.worker !== worker) {
      return {
        ok: false,
        taskId: result.taskId,
        error: 'new_worker_generation',
      };
    }
    if (workerHasExited(worker)) {
      return {
        ok: false,
        taskId: result.taskId,
        error: 'worker_exited_before_admission_restore',
      };
    }
    if (ds.remoteShutdownState?.requestId !== requestId) {
      return {
        ok: false,
        taskId: result.taskId,
        error: 'shutdown_prepare_ownership_lost',
      };
    }
    if (exactTask && result.taskId !== exactTask.taskId) {
      return {
        ok: false,
        taskId: result.taskId,
        error: `abort_task_lineage_mismatch:expected=${exactTask.taskId ?? 'none'},`
          + `actual=${result.taskId ?? 'none'}`,
      };
    }
    // remoteCloseState is an independent fence with its own rollback/commit
    // lifecycle. This exact ACK proves shutdown admission was restored, so close
    // activity must not strand the shutdown fence after the worker forgot it.
    ds.remoteShutdownState = undefined;
  }
  return result;
}

function unfencedRefusal(
  ds: DaemonSession,
  error: string,
  requestId?: string,
): UnfencedRemoteShutdownRefusal {
  return {
    ok: false,
    fence: 'none',
    ...(requestId ? { requestId } : {}),
    taskId: ds.session.riffParentTaskId ?? null,
    error,
  };
}

/** Phase 1: fence one exact remote generation and drain lineage materialization.
 * Nothing exits or restores admission here. A failure after the prepare send
 * returns an exact possibly-fenced handle so all peers can be restored in one
 * concurrent fleet wave rather than serial drain+abort chains. */
export async function prepareRemoteSessionForShutdown(
  ds: DaemonSession,
  options: RemoteShutdownPrepareOptions = {},
): Promise<RemoteShutdownPrepareResult> {
  const now = options.now ?? Date.now;
  if (!isValidOptionalDeadlineMs(options.deadlineMs)
      || !isValidOptionalPositiveTimeoutMs(options.drainTimeoutMs)
      || !isValidOptionalNonNegativeTimeoutMs(options.finalOutputDrainTimeoutMs)
      || !isValidOptionalPositiveTimeoutMs(options.abortTimeoutMs)) {
    return unfencedRefusal(ds, 'invalid_shutdown_clock_or_budget');
  }
  const nowBeforePrepare = readFiniteNow(now);
  if (nowBeforePrepare === null) {
    return unfencedRefusal(ds, 'invalid_shutdown_clock_or_budget');
  }

  const frozenBackend = ds.initConfig?.backendType ?? ds.session.backendType;
  if (!frozenBackend || !isRemoteBackendType(frozenBackend)) {
    return unfencedRefusal(ds, 'not_remote_backend');
  }
  if (ds.remoteCloseState || ds.remoteShutdownState) {
    return unfencedRefusal(
      ds,
      ds.remoteCloseState ? 'explicit_close_in_progress' : 'shutdown_detach_in_progress',
    );
  }
  const daemonBlockerBeforePrepare = daemonInputBlocker(ds);
  if (daemonBlockerBeforePrepare) {
    return unfencedRefusal(ds, `daemon_inputs_not_drained:${daemonBlockerBeforePrepare}`);
  }

  const runtimeTaskIdAtPrepare = ds.session.riffParentTaskId ?? null;
  let durableSnapshot = options.durableSnapshot;
  if (!durableSnapshot) {
    try {
      [durableSnapshot] = sessionStore.getActiveRemoteShutdownSnapshotsBatch([
        ds.session.sessionId,
      ]);
    } catch (err) {
      return unfencedRefusal(
        ds,
        `durable_session_read_failed:${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!durableSnapshot || durableSnapshot.sessionId !== ds.session.sessionId) {
    return unfencedRefusal(ds, 'durable_session_snapshot_mismatch');
  }
  const durableTaskIdAtPrepare = durableSnapshot.taskId;
  const runtimeOwner = {
    pid: ds.session.pid ?? null,
    larkAppId: ds.session.larkAppId ?? null,
    backendType: ds.session.backendType ?? null,
  };
  const durableOwnerAtPrepare = durableSnapshot.owner;
  if (durableOwnerAtPrepare.pid !== runtimeOwner.pid
      || durableOwnerAtPrepare.larkAppId !== runtimeOwner.larkAppId
      || durableOwnerAtPrepare.backendType !== runtimeOwner.backendType) {
    return unfencedRefusal(
      ds,
      `durable_session_owner_mismatch:current=${JSON.stringify(durableOwnerAtPrepare)},`
        + `runtime=${JSON.stringify(runtimeOwner)}`,
    );
  }

  const operationTimeoutMs = shutdownOperationTimeoutMs(ds);
  const providerOperationTimeoutMs = shutdownProviderOperationTimeoutMs(ds);
  const abortReserveMs = options.abortTimeoutMs ?? admissionRestoreTimeoutMs(ds);
  let drainTimeoutMs = options.drainTimeoutMs ?? REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS;
  if (options.deadlineMs !== undefined) {
    // The durable snapshot and owner checks above may consume the remaining
    // budget. Sample again at the actual pre-IPC decision instead of using the
    // function-entry clock after they complete.
    const nowBeforeFence = readFiniteNow(now);
    if (nowBeforeFence === null) {
      return unfencedRefusal(ds, 'invalid_shutdown_clock_or_budget');
    }
    const availableDrainMs = options.deadlineMs
      - nowBeforeFence
      - REMOTE_SHUTDOWN_BATCH_PERSIST_TIMEOUT_MS
      - abortReserveMs
      - operationTimeoutMs;
    if (!Number.isFinite(availableDrainMs) || availableDrainMs <= 0) {
      return unfencedRefusal(ds, 'insufficient_abort_budget_before_fence');
    }
    drainTimeoutMs = Math.min(drainTimeoutMs, availableDrainMs);
  }

  const requestId = randomUUID();
  const worker = ds.worker;
  if (!worker || workerHasExited(worker)) {
    // Retire a previously observed dead handle before installing the
    // workerless fence. Any later non-null ds.worker is then unambiguously a
    // new generation and cannot be blessed by this transaction.
    if (worker) clearWorkerOwnership(ds, worker);
    // Workerless rows can still carry a newer runtime-only lineage after a
    // failed ordinary riff_task_id save. Fence daemon admission now; phase 2
    // performs an exact owner/lineage CAS and fresh disk verification.
    ds.remoteShutdownState = {
      phase: 'prepared',
      requestId,
      taskId: ds.session.riffParentTaskId ?? null,
    };
    return {
      ok: true,
      fence: 'prepared',
      requestId,
      taskId: ds.session.riffParentTaskId ?? null,
      runtimeTaskIdAtPrepare,
      durableTaskIdAtPrepare,
      durableOwnerAtPrepare,
      lineageVerified: false,
      worker: null,
    };
  }

  ds.remoteShutdownState = { phase: 'preparing', requestId };
  const prepared = await requestPhase(
    ds,
    worker,
    requestId,
    'prepare',
    drainTimeoutMs + operationTimeoutMs,
    drainTimeoutMs,
    providerOperationTimeoutMs,
  );
  if (!prepared.ok) {
    // This exact response proves the worker refused before installing a backend
    // fence. Every other failure has ambiguous fence state and requires a
    // positive admission-restored ACK.
    const unfencedWorkerRefusal = prepared.error === 'explicit_close_in_progress'
      || prepared.error === 'not_remote_backend'
      || prepared.error === 'remote_shutdown_prepare_send_failed'
      || prepared.error?.startsWith('worker_inputs_not_drained:') === true;
    if (unfencedWorkerRefusal && ds.remoteShutdownState?.requestId === requestId) {
      ds.remoteShutdownState = undefined;
    }
    if (unfencedWorkerRefusal) {
      return {
        ok: false,
        fence: 'none',
        requestId,
        taskId: prepared.taskId,
        error: prepared.error ?? 'remote_shutdown_prepare_failed',
      };
    }
    return {
      ok: false,
      fence: 'possible',
      requestId,
      taskId: prepared.taskId,
      error: prepared.error ?? 'remote_shutdown_prepare_failed',
      worker,
    };
  }
  if (ds.worker !== worker || workerHasExited(worker)) {
    return {
      ok: false,
      fence: 'possible',
      requestId,
      taskId: prepared.taskId,
      error: workerHasExited(worker) ? 'worker_exited_during_shutdown_prepare' : 'stale_worker_generation',
      worker,
      expectedAbortTaskId: prepared.taskId,
    };
  }

  // `turnSettled` proves the provider emitted final/failure, not that the
  // daemon finished the corresponding user-visible IM reply. The worker sends
  // final_output before its prepare ACK on the same ordered IPC channel; wait
  // for that daemon-owned delivery while the exact worker generation remains
  // fenced, otherwise commit can retire it before attempt 0 even starts.
  const nowBeforeFinalDrain = readFiniteNow(now);
  if (nowBeforeFinalDrain === null) {
    return {
      ok: false,
      fence: 'possible',
      requestId,
      taskId: prepared.taskId,
      error: 'invalid_shutdown_clock_or_budget',
      worker,
      expectedAbortTaskId: prepared.taskId,
    };
  }
  const configuredFinalOutputDrainMs = options.finalOutputDrainTimeoutMs
    ?? REMOTE_SHUTDOWN_FINAL_OUTPUT_DRAIN_TIMEOUT_MS;
  const availableFinalOutputDrainMs = options.deadlineMs === undefined
    ? configuredFinalOutputDrainMs
    : Math.max(
        0,
        options.deadlineMs
          - nowBeforeFinalDrain
          - REMOTE_SHUTDOWN_BATCH_PERSIST_TIMEOUT_MS
          - abortReserveMs,
      );
  const finalOutputDrainMs = Math.min(
    configuredFinalOutputDrainMs,
    availableFinalOutputDrainMs,
  );
  const finalOutputQuiesced = await waitForFinalOutputDeliveryDrain(
    ds,
    nowBeforeFinalDrain + finalOutputDrainMs,
    now,
  );
  if (!finalOutputQuiesced) {
    return {
      ok: false,
      fence: 'possible',
      requestId,
      taskId: prepared.taskId,
      error: 'final_output_delivery_drain_timeout',
      worker,
      expectedAbortTaskId: prepared.taskId,
    };
  }
  if (ds.remoteCloseState) {
    return {
      ok: false,
      fence: 'possible',
      requestId,
      taskId: prepared.taskId,
      error: 'explicit_close_in_progress',
      worker,
      expectedAbortTaskId: prepared.taskId,
    };
  }
  if (ds.remoteShutdownState?.requestId !== requestId
      || ds.remoteShutdownState.phase !== 'preparing') {
    return {
      ok: false,
      fence: 'possible',
      requestId,
      taskId: prepared.taskId,
      error: 'shutdown_prepare_ownership_lost',
      worker,
      expectedAbortTaskId: prepared.taskId,
    };
  }
  if (ds.worker !== worker) {
    return {
      ok: false,
      fence: 'possible',
      requestId,
      taskId: prepared.taskId,
      error: 'stale_worker_generation',
      worker,
      expectedAbortTaskId: prepared.taskId,
    };
  }
  if (workerHasExited(worker)) {
    return {
      ok: false,
      fence: 'possible',
      requestId,
      taskId: prepared.taskId,
      error: 'worker_exited_during_shutdown_prepare',
      worker,
      expectedAbortTaskId: prepared.taskId,
    };
  }
  if (options.deadlineMs !== undefined) {
    const nowAfterFinalDrain = readFiniteNow(now);
    if (nowAfterFinalDrain === null) {
      return {
        ok: false,
        fence: 'possible',
        requestId,
        taskId: prepared.taskId,
        error: 'invalid_shutdown_clock_or_budget',
        worker,
        expectedAbortTaskId: prepared.taskId,
      };
    }
    if (nowAfterFinalDrain >= options.deadlineMs) {
      return {
        ok: false,
        fence: 'possible',
        requestId,
        taskId: prepared.taskId,
        error: 'shutdown_deadline_elapsed_during_prepare',
        worker,
        expectedAbortTaskId: prepared.taskId,
      };
    }
  }
  ds.remoteShutdownState = { phase: 'prepared', requestId, taskId: prepared.taskId };

  // Worker events can release a queued-activation journal/tail independently
  // of bot-turn admission. Re-sample after drain so commit cannot strand input.
  const daemonBlockerAfterPrepare = daemonInputBlocker(ds);
  if (daemonBlockerAfterPrepare) {
    return {
      ok: false,
      fence: 'possible',
      requestId,
      taskId: prepared.taskId,
      error: `daemon_inputs_not_drained:${daemonBlockerAfterPrepare}`,
      worker,
      expectedAbortTaskId: prepared.taskId,
    };
  }

  return {
    ok: true,
    fence: 'prepared',
    requestId,
    taskId: prepared.taskId,
    runtimeTaskIdAtPrepare,
    durableTaskIdAtPrepare,
    durableOwnerAtPrepare,
    lineageVerified: false,
    worker,
  };
}

export type RemoteFleetPrepareOptions = Omit<
  RemoteShutdownPrepareOptions,
  'durableSnapshot'
> & {
  snapshotTimeoutMs?: number;
};

/** Take one fresh projection for the complete candidate set, then (and only
 * then) publish prepare requests concurrently. */
export async function prepareRemoteFleetForShutdown(
  candidates: readonly DaemonSession[],
  options: RemoteFleetPrepareOptions = {},
): Promise<RemoteFleetPrepareEntry[]> {
  if (candidates.length === 0) return [];
  const duplicateSessionIds = findDuplicateSessionIds(candidates.map(ds => ds.session.sessionId));
  if (duplicateSessionIds.length > 0) {
    const error = `duplicate_session_id_in_fleet:${duplicateSessionIds.join(',')}`;
    return candidates.map(ds => ({ ds, result: unfencedRefusal(ds, error) }));
  }
  const now = options.now ?? Date.now;
  if (!isValidOptionalDeadlineMs(options.deadlineMs)
      || !isValidOptionalPositiveTimeoutMs(options.drainTimeoutMs)
      || !isValidOptionalNonNegativeTimeoutMs(options.finalOutputDrainTimeoutMs)
      || !isValidOptionalPositiveTimeoutMs(options.abortTimeoutMs)
      || !isValidOptionalPositiveTimeoutMs(options.snapshotTimeoutMs)) {
    return candidates.map(ds => ({
      ds,
      result: unfencedRefusal(ds, 'invalid_shutdown_clock_or_budget'),
    }));
  }
  const nowMs = readFiniteNow(now);
  if (nowMs === null) {
    return candidates.map(ds => ({
      ds,
      result: unfencedRefusal(ds, 'invalid_shutdown_clock_or_budget'),
    }));
  }
  const configuredSnapshotTimeout = options.snapshotTimeoutMs
    ?? REMOTE_SHUTDOWN_INITIAL_SNAPSHOT_TIMEOUT_MS;
  const remaining = options.deadlineMs === undefined
    ? configuredSnapshotTimeout
    : Math.max(0, options.deadlineMs - nowMs);
  if (remaining <= 0) {
    return candidates.map(ds => ({
      ds,
      result: unfencedRefusal(ds, 'shutdown_deadline_elapsed_before_initial_snapshot'),
    }));
  }

  let snapshots: sessionStore.ActiveRemoteShutdownSnapshot[];
  try {
    snapshots = sessionStore.getActiveRemoteShutdownSnapshotsBatch(
      candidates.map(ds => ds.session.sessionId),
    );
  } catch (error) {
    const message = `initial_riff_snapshot_failed:${error instanceof Error
      ? error.message
      : String(error)}`;
    return candidates.map(ds => ({ ds, result: unfencedRefusal(ds, message) }));
  }

  const snapshotsBySession = new Map(snapshots.map(snapshot => [snapshot.sessionId, snapshot]));
  return Promise.all(candidates.map(async ds => ({
    ds,
    result: await prepareRemoteSessionForShutdown(ds, {
      ...options,
      durableSnapshot: snapshotsBySession.get(ds.session.sessionId),
    }),
  })));
}

function validatePreparedRemoteShutdownForPersistence(
  ds: DaemonSession,
  prepared: PreparedRemoteShutdown,
): { ok: true } | RemoteShutdownFailure {
  if (ds.remoteShutdownState?.requestId !== prepared.requestId
      || ds.remoteShutdownState.phase !== 'prepared') {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: 'shutdown_prepare_ownership_lost',
      rollbackDisposition: 'retain_fence',
    };
  }
  const daemonBlocker = daemonInputBlocker(ds);
  if (daemonBlocker) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: `daemon_inputs_not_drained:${daemonBlocker}`,
      rollbackDisposition: 'abort_safe',
    };
  }

  if (prepared.worker) {
    if (ds.worker !== prepared.worker || workerHasExited(prepared.worker)) {
      return {
        ok: false,
        requestId: prepared.requestId,
        taskId: prepared.taskId,
        error: 'stale_worker_generation',
        rollbackDisposition: 'retain_fence',
      };
    }
  } else if (ds.worker) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: 'new_worker_generation',
      rollbackDisposition: 'retain_fence',
    };
  }
  const runtimeOwner = {
    pid: ds.session.pid ?? null,
    larkAppId: ds.session.larkAppId ?? null,
    backendType: ds.session.backendType ?? null,
  };
  if (runtimeOwner.pid !== prepared.durableOwnerAtPrepare.pid
      || runtimeOwner.larkAppId !== prepared.durableOwnerAtPrepare.larkAppId
      || runtimeOwner.backendType !== prepared.durableOwnerAtPrepare.backendType) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: `runtime_owner_changed:${JSON.stringify(runtimeOwner)}`,
      rollbackDisposition: 'retain_fence',
    };
  }
  const runtimeTaskId = ds.session.riffParentTaskId ?? null;
  const runtimeLineageExpected = prepared.worker
    ? runtimeTaskId === prepared.runtimeTaskIdAtPrepare || runtimeTaskId === prepared.taskId
    : runtimeTaskId === prepared.runtimeTaskIdAtPrepare;
  if (!runtimeLineageExpected) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: `runtime_lineage_changed:${runtimeTaskId ?? 'none'}`,
      rollbackDisposition: 'retain_fence',
    };
  }
  return { ok: true };
}

export type PreparedRemoteFleetEntry = {
  ds: DaemonSession;
  result: PreparedRemoteShutdown;
};

export type RemoteFleetPersistenceResult = { ok: true }
| (RemoteShutdownFailure & {
  sessionIds: readonly string[];
  retainFencedSessionIds: readonly string[];
});

/** Phase 2 fleet transaction: validate every runtime generation, then compare
 * and publish all durable lineage rows with one lock and one rename. */
export function persistPreparedRemoteShutdownFleet(
  entries: readonly PreparedRemoteFleetEntry[],
  options: {
    persistTimeoutMs?: number;
    deadlineMs?: number;
    now?: () => number;
  } = {},
): RemoteFleetPersistenceResult {
  if (entries.length === 0) return { ok: true };
  const duplicateSessionIds = findDuplicateSessionIds(entries.map(({ ds }) => ds.session.sessionId));
  if (duplicateSessionIds.length > 0) {
    return {
      ok: false,
      taskId: null,
      error: `duplicate_session_id_in_fleet:${duplicateSessionIds.join(',')}`,
      rollbackDisposition: 'retain_fence',
      sessionIds: duplicateSessionIds,
      retainFencedSessionIds: duplicateSessionIds,
    };
  }
  const now = options.now ?? Date.now;
  if (!isValidOptionalDeadlineMs(options.deadlineMs)
      || !isValidOptionalPositiveTimeoutMs(options.persistTimeoutMs)) {
    const allSessionIds = entries.map(({ ds }) => ds.session.sessionId);
    return {
      ok: false,
      taskId: null,
      error: 'invalid_shutdown_clock_or_budget',
      rollbackDisposition: 'retain_fence',
      sessionIds: allSessionIds,
      retainFencedSessionIds: allSessionIds,
    };
  }
  const nowBeforePersist = readFiniteNow(now);
  if (nowBeforePersist === null) {
    const allSessionIds = entries.map(({ ds }) => ds.session.sessionId);
    return {
      ok: false,
      taskId: null,
      error: 'invalid_shutdown_clock_or_budget',
      rollbackDisposition: 'retain_fence',
      sessionIds: allSessionIds,
      retainFencedSessionIds: allSessionIds,
    };
  }

  const validationFailures = entries
    .map(({ ds, result }) => ({
      sessionId: ds.session.sessionId,
      failure: validatePreparedRemoteShutdownForPersistence(ds, result),
    }))
    .filter((entry): entry is {
      sessionId: string;
      failure: RemoteShutdownFailure;
    } => !entry.failure.ok);
  if (validationFailures.length > 0) {
    const retainFencedSessionIds = validationFailures
      .filter(({ failure }) => failure.rollbackDisposition === 'retain_fence')
      .map(({ sessionId }) => sessionId);
    return {
      ok: false,
      taskId: null,
      error: `Remote fleet persistence preflight failed: ${validationFailures
        .map(({ sessionId, failure }) => `${sessionId}:${failure.error}`)
        .join(';')}`,
      rollbackDisposition: retainFencedSessionIds.length > 0 ? 'retain_fence' : 'abort_safe',
      sessionIds: validationFailures.map(({ sessionId }) => sessionId),
      retainFencedSessionIds,
    };
  }

  const nowBeforeWrite = readFiniteNow(now);
  if (nowBeforeWrite === null) {
    const allSessionIds = entries.map(({ ds }) => ds.session.sessionId);
    return {
      ok: false,
      taskId: null,
      error: 'invalid_shutdown_clock_or_budget',
      rollbackDisposition: 'retain_fence',
      sessionIds: allSessionIds,
      retainFencedSessionIds: allSessionIds,
    };
  }
  const configuredPersistTimeout = options.persistTimeoutMs
    ?? REMOTE_SHUTDOWN_BATCH_PERSIST_TIMEOUT_MS;
  const remaining = options.deadlineMs === undefined
    ? configuredPersistTimeout
    : Math.max(0, options.deadlineMs - nowBeforeWrite);
  if (remaining <= 0) {
    return {
      ok: false,
      taskId: null,
      error: 'Remote fleet lineage batch failed (prewrite_io): shutdown deadline elapsed',
      rollbackDisposition: 'abort_safe',
      sessionIds: entries.map(({ ds }) => ds.session.sessionId),
      retainFencedSessionIds: [],
    };
  }

  try {
    sessionStore.persistActiveRemoteLineagesExactBatch(entries.map(({ ds, result }) => ({
      sessionId: ds.session.sessionId,
      taskId: result.durableTaskIdAtPrepare,
      owner: result.durableOwnerAtPrepare,
      targetTaskId: result.taskId,
      expectedCurrentTaskIds: [result.durableTaskIdAtPrepare, result.taskId],
    })));
  } catch (error) {
    const allSessionIds = entries.map(({ ds }) => ds.session.sessionId);
    const batchError = error instanceof sessionStore.RemoteLineageBatchError ? error : undefined;
    const stage = batchError?.stage ?? 'prewrite_io';
    const entrySessionIdSet = new Set(allSessionIds);
    const matchedReportedIds = batchError
      ? [...new Set(batchError.sessionIds.filter(id => entrySessionIdSet.has(id)))]
      : [];
    let retainFencedSessionIds: string[];
    if (batchError) {
      if (batchError.stage === 'prewrite_io') {
        retainFencedSessionIds = [];
      } else if (batchError.stage === 'prewrite_ownership' && matchedReportedIds.length > 0) {
        retainFencedSessionIds = matchedReportedIds;
      } else {
        retainFencedSessionIds = allSessionIds;
      }
    } else {
      retainFencedSessionIds = [];
    }
    const reportedSessionIds = batchError && batchError.sessionIds.length > 0
      ? [...batchError.sessionIds]
      : allSessionIds;
    return {
      ok: false,
      taskId: null,
      error: `Remote fleet lineage batch failed (${stage}): ${error instanceof Error
        ? error.message
        : String(error)}`,
      rollbackDisposition: retainFencedSessionIds.length > 0 ? 'retain_fence' : 'abort_safe',
      sessionIds: reportedSessionIds,
      retainFencedSessionIds,
    };
  }

  for (const { ds, result } of entries) {
    ds.session.riffParentTaskId = result.taskId ?? undefined;
    result.lineageVerified = true;
  }
  if (options.deadlineMs !== undefined) {
    const nowAfterPersist = readFiniteNow(now);
    if (nowAfterPersist === null || nowAfterPersist >= options.deadlineMs) {
      const sessionIds = entries.map(({ ds }) => ds.session.sessionId);
      return {
        ok: false,
        taskId: null,
        error: nowAfterPersist === null
          ? 'invalid_shutdown_clock_or_budget'
          : 'shutdown_deadline_elapsed_after_batch_persist',
        rollbackDisposition: 'retain_fence',
        sessionIds,
        retainFencedSessionIds: sessionIds,
      };
    }
  }
  const lost = entries
    .filter(({ ds, result }) => !isPreparedRemoteSessionCurrent(ds, result))
    .map(({ ds }) => ds.session.sessionId);
  if (lost.length > 0) {
    return {
      ok: false,
      taskId: null,
      error: `shutdown_prepare_ownership_lost_after_batch_persist:${lost.join(',')}`,
      rollbackDisposition: 'retain_fence',
      sessionIds: lost,
      retainFencedSessionIds: lost,
    };
  }
  return { ok: true };
}

/** Single-session compatibility path. Fleet shutdown uses the batch function
 * above; this API remains for explicit focused operations and older callers. */
export function persistPreparedRemoteShutdown(
  ds: DaemonSession,
  prepared: PreparedRemoteShutdown,
  options: {
    deadlineMs?: number;
    now?: () => number;
  } = {},
): { ok: true } | RemoteShutdownFailure {
  const now = options.now ?? Date.now;
  if (!isValidOptionalDeadlineMs(options.deadlineMs)) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: 'invalid_shutdown_clock_or_budget',
      rollbackDisposition: 'retain_fence',
    };
  }
  const nowBeforePersist = readFiniteNow(now);
  if (nowBeforePersist === null) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: 'invalid_shutdown_clock_or_budget',
      rollbackDisposition: 'retain_fence',
    };
  }
  const validation = validatePreparedRemoteShutdownForPersistence(ds, prepared);
  if (!validation.ok) return validation;

  const nowBeforeWrite = readFiniteNow(now);
  if (nowBeforeWrite === null) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: 'invalid_shutdown_clock_or_budget',
      rollbackDisposition: 'retain_fence',
    };
  }
  if (options.deadlineMs !== undefined && nowBeforeWrite >= options.deadlineMs) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: 'shutdown_deadline_elapsed_before_persist',
      rollbackDisposition: 'abort_safe',
    };
  }

  try {
    sessionStore.persistActiveRemoteLineageExact(ds.session.sessionId, prepared.taskId, {
      expectedCurrentTaskIds: [prepared.durableTaskIdAtPrepare, prepared.taskId],
      expectedOwner: prepared.durableOwnerAtPrepare,
    });
  } catch (err) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: `lineage_persist_failed:${err instanceof Error ? err.message : String(err)}`,
      rollbackDisposition: err instanceof sessionStore.RemoteLineageOwnershipError
        ? 'retain_fence'
        : 'abort_safe',
    };
  }

  let fresh: ReturnType<typeof sessionStore.getSessionFresh>;
  try {
    fresh = sessionStore.getSessionFresh(ds.session.sessionId);
  } catch (err) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: `fresh_lineage_verification_failed:${err instanceof Error ? err.message : String(err)}`,
      rollbackDisposition: 'retain_fence',
    };
  }
  const freshTaskId = fresh?.riffParentTaskId ?? null;
  const freshOwner = fresh
    ? {
        pid: fresh.pid ?? null,
        larkAppId: fresh.larkAppId ?? null,
        backendType: fresh.backendType ?? null,
      }
    : null;
  const freshOwnerMatches = freshOwner !== null
    && freshOwner.pid === prepared.durableOwnerAtPrepare.pid
    && freshOwner.larkAppId === prepared.durableOwnerAtPrepare.larkAppId
    && freshOwner.backendType === prepared.durableOwnerAtPrepare.backendType;
  if (!fresh
      || fresh.status !== 'active'
      || freshTaskId !== prepared.taskId
      || !freshOwnerMatches) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: `fresh_lineage_verification_failed:status=${fresh?.status ?? 'missing'},`
        + `task=${freshTaskId ?? 'none'},expected=${prepared.taskId ?? 'none'},`
        + `owner=${JSON.stringify(freshOwner)},`
        + `expectedOwner=${JSON.stringify(prepared.durableOwnerAtPrepare)}`,
      rollbackDisposition: 'retain_fence',
    };
  }
  ds.session.riffParentTaskId = prepared.taskId ?? undefined;
  prepared.lineageVerified = true;

  if (options.deadlineMs !== undefined) {
    const nowAfterPersist = readFiniteNow(now);
    if (nowAfterPersist === null || nowAfterPersist >= options.deadlineMs) {
      return {
        ok: false,
        requestId: prepared.requestId,
        taskId: prepared.taskId,
        error: nowAfterPersist === null
          ? 'invalid_shutdown_clock_or_budget'
          : 'shutdown_deadline_elapsed_after_persist',
        rollbackDisposition: 'retain_fence',
      };
    }
  }

  if (!isPreparedRemoteSessionCurrent(ds, prepared)) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: 'shutdown_prepare_ownership_lost_after_persist',
      rollbackDisposition: 'retain_fence',
    };
  }
  return { ok: true };
}

export function isPreparedRemoteSessionCurrent(
  ds: DaemonSession,
  prepared: PreparedRemoteShutdown,
): boolean {
  if (ds.remoteShutdownState?.requestId !== prepared.requestId
      || ds.remoteShutdownState.phase !== 'prepared') return false;
  if (prepared.worker) {
    return ds.worker === prepared.worker && !workerHasExited(prepared.worker);
  }
  return ds.worker === null;
}

/** After verified lineage persistence, an exact prepared worker that exited
 * and was cleared by worker-pool can be safely rolled back locally. A new
 * worker generation or a different fence remains ownership ambiguity. */
export function canAbortVerifiedExitedRemotePreparation(
  ds: DaemonSession,
  prepared: PreparedRemoteShutdown,
): boolean {
  return prepared.lineageVerified
    && !!prepared.worker
    && workerHasExited(prepared.worker)
    && ds.worker === null
    && ds.remoteShutdownState?.requestId === prepared.requestId;
}

/** Roll back one prepared participant. A live exact worker must ACK admission
 * restoration; workerless and verified-exited ownership checks can instead roll
 * back locally. Deadline budget gates only rollback that actually needs IPC. */
export async function abortPreparedRemoteShutdown(
  ds: DaemonSession,
  prepared: PreparedRemoteShutdown,
  options: {
    abortTimeoutMs?: number;
    deadlineMs?: number;
    now?: () => number;
  } = {},
): Promise<ShutdownPhaseResult> {
  const now = options.now ?? Date.now;
  if (!isValidOptionalPositiveTimeoutMs(options.abortTimeoutMs)
      || !isValidOptionalDeadlineMs(options.deadlineMs)) {
    return { ok: false, taskId: prepared.taskId, error: 'invalid_shutdown_clock_or_budget' };
  }
  const nowMs = readFiniteNow(now);
  if (nowMs === null) {
    return { ok: false, taskId: prepared.taskId, error: 'invalid_shutdown_clock_or_budget' };
  }
  if (ds.remoteShutdownState?.requestId !== prepared.requestId) {
    return { ok: false, taskId: prepared.taskId, error: 'shutdown_prepare_ownership_lost' };
  }
  if (!prepared.worker) {
    if (ds.worker) {
      return { ok: false, taskId: prepared.taskId, error: 'new_worker_generation' };
    }
    clearWorkerlessShutdownState(ds, prepared.requestId);
    return { ok: true, taskId: prepared.taskId };
  }
  if (workerHasExited(prepared.worker)) {
    return abortWorkerPreparation(
      ds,
      prepared.worker,
      prepared.requestId,
      options.abortTimeoutMs ?? admissionRestoreTimeoutMs(ds),
      prepared.lineageVerified,
      { taskId: prepared.taskId },
    );
  }

  const configuredTimeout = options.abortTimeoutMs ?? admissionRestoreTimeoutMs(ds);
  const remaining = options.deadlineMs === undefined
    ? configuredTimeout
    : Math.max(0, options.deadlineMs - nowMs);
  const timeoutMs = Math.min(configuredTimeout, remaining);
  if (timeoutMs <= 0) {
    return {
      ok: false,
      taskId: prepared.taskId,
      error: 'shutdown_deadline_elapsed_before_abort',
    };
  }
  return abortWorkerPreparation(
    ds,
    prepared.worker,
    prepared.requestId,
    timeoutMs,
    prepared.lineageVerified,
    { taskId: prepared.taskId },
  );
}

async function abortPossiblyFencedRemoteShutdown(
  ds: DaemonSession,
  participant: PossiblyFencedRemoteShutdown,
  timeoutMs: number,
): Promise<ShutdownPhaseResult> {
  if (ds.remoteShutdownState?.requestId !== participant.requestId) {
    return {
      ok: false,
      taskId: participant.taskId,
      error: 'shutdown_prepare_ownership_lost',
    };
  }
  return abortWorkerPreparation(
    ds,
    participant.worker,
    participant.requestId,
    timeoutMs,
    false,
    Object.prototype.hasOwnProperty.call(participant, 'expectedAbortTaskId')
      ? { taskId: participant.expectedAbortTaskId ?? null }
      : undefined,
  );
}

export type RemoteFleetAbortEntry = {
  ds: DaemonSession;
  result: FencedRemoteShutdownParticipant;
};

export type RemoteFleetAbortResult = {
  ds: DaemonSession;
  participant: FencedRemoteShutdownParticipant;
  result: ShutdownPhaseResult;
};

/** Restore every exact prepared/possibly-fenced generation concurrently. No
 * participant can consume another's timeout budget. */
export async function abortRemoteShutdownFleet(
  entries: readonly RemoteFleetAbortEntry[],
  options: {
    abortTimeoutMs?: number;
    deadlineMs?: number;
    now?: () => number;
  } = {},
): Promise<RemoteFleetAbortResult[]> {
  if (entries.length === 0) return [];
  const now = options.now ?? Date.now;
  if (!isValidOptionalDeadlineMs(options.deadlineMs)
      || !isValidOptionalPositiveTimeoutMs(options.abortTimeoutMs)
      || readFiniteNow(now) === null) {
    return entries.map(({ ds, result: participant }) => ({
      ds,
      participant,
      result: {
        ok: false,
        taskId: participant.taskId,
        error: 'invalid_shutdown_clock_or_budget',
      },
    }));
  }
  const duplicateSet = new Set(findDuplicateSessionIds(entries.map(({ ds }) => ds.session.sessionId)));

  return Promise.all(entries.map(async ({ ds, result: participant }) => {
    if (duplicateSet.has(ds.session.sessionId)) {
      return {
        ds,
        participant,
        result: {
          ok: false,
          taskId: participant.taskId,
          error: `duplicate_session_id_in_abort_fleet:${ds.session.sessionId}`,
        },
      };
    }
    if (participant.ok) {
      // Delegate prepared participants to the single-session policy so local
      // workerless/verified-exited rollback is never blocked by an IPC deadline.
      const result = await abortPreparedRemoteShutdown(ds, participant, {
        abortTimeoutMs: options.abortTimeoutMs,
        deadlineMs: options.deadlineMs,
        now,
      });
      return { ds, participant, result };
    }

    const configuredTimeout = options.abortTimeoutMs ?? admissionRestoreTimeoutMs(ds);
    const nowMs = readFiniteNow(now);
    if (nowMs === null) {
      return {
        ds,
        participant,
        result: {
          ok: false,
          taskId: participant.taskId,
          error: 'invalid_shutdown_clock_or_budget',
        },
      };
    }
    const remaining = options.deadlineMs === undefined
      ? configuredTimeout
      : Math.max(0, options.deadlineMs - nowMs);
    const timeoutMs = Math.min(configuredTimeout, remaining);
    if (timeoutMs <= 0) {
      return {
        ds,
        participant,
        result: {
          ok: false,
          taskId: participant.taskId,
          error: 'shutdown_deadline_elapsed_before_abort',
        },
      };
    }
    const result = await abortPossiblyFencedRemoteShutdown(ds, participant, timeoutMs);
    return { ds, participant, result };
  }));
}

/** Phase 3: synchronous, infallible-after-validation commit. The coordinator
 * validates every participant first, then calls this without an intervening
 * await, so one session can never refuse after a peer was detached. */
export function commitPreparedRemoteShutdown(
  ds: DaemonSession,
  prepared: PreparedRemoteShutdown,
): boolean {
  if (!prepared.lineageVerified
      || ds.remoteCloseState
      || !isPreparedRemoteSessionCurrent(ds, prepared)) {
    return false;
  }
  if (!prepared.worker) {
    clearWorkerlessShutdownState(ds, prepared.requestId);
    return true;
  }
  if (!sendCommit(prepared.worker, { type: 'remote_shutdown_commit', requestId: prepared.requestId })) {
    // Lineage is already durably fresh-verified. Direct retirement is safe even
    // if the final IPC channel closed between validation and send.
    try { prepared.worker.kill('SIGTERM'); } catch { /* already exited */ }
  }
  clearWorkerOwnership(ds, prepared.worker);
  return true;
}

/** Single-session compatibility wrapper. Daemon shutdown intentionally uses
 * the explicit three-phase API above so a multi-backend remote fleet cannot
 * half-commit. */
export async function detachRemoteWorkerForShutdown(
  ds: DaemonSession,
  options: {
    drainTimeoutMs?: number;
    finalOutputDrainTimeoutMs?: number;
    abortTimeoutMs?: number;
    deadlineMs?: number;
    now?: () => number;
  } = {},
): Promise<RemoteShutdownDetachOutcome> {
  const prepared = await prepareRemoteSessionForShutdown(ds, options);
  if (!prepared.ok) {
    if (prepared.fence === 'none') return prepared;
    const [aborted] = await abortRemoteShutdownFleet([{ ds, result: prepared }], options);
    const abortSuffix = aborted.result.ok
      ? ''
      : `;admission_restore_failed:${aborted.result.error ?? 'unknown'}`;
    logger.error(
      `[${label(ds)}] Remote shutdown drain failed (${prepared.error}${abortSuffix}); `
      + (aborted.result.ok
        ? 'worker retained with admission restored'
        : 'worker retained and admission fence kept fail-closed'),
    );
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: prepared.error + abortSuffix,
      ...(!aborted.result.ok ? { rollbackDisposition: 'retain_fence' as const } : {}),
    };
  }
  const persisted = persistPreparedRemoteShutdown(ds, prepared, {
    deadlineMs: options.deadlineMs,
    now: options.now,
  });
  if (!persisted.ok) {
    if (persisted.rollbackDisposition === 'retain_fence') return persisted;
    const aborted = await abortPreparedRemoteShutdown(ds, prepared, {
      abortTimeoutMs: options.abortTimeoutMs,
      deadlineMs: options.deadlineMs,
      now: options.now,
    });
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: persisted.error
        + (aborted.ok ? '' : `;admission_restore_failed:${aborted.error ?? 'unknown'}`),
      ...(!aborted.ok ? { rollbackDisposition: 'retain_fence' as const } : {}),
    };
  }
  if (!commitPreparedRemoteShutdown(ds, prepared)) {
    return {
      ok: false,
      requestId: prepared.requestId,
      taskId: prepared.taskId,
      error: 'shutdown_prepare_ownership_lost_before_commit',
      rollbackDisposition: 'retain_fence',
    };
  }
  logger.info(
    `[${label(ds)}] Remote shutdown detach committed after durable lineage `
    + `${prepared.taskId ?? 'none'}`,
  );
  return {
    ok: true,
    requestId: prepared.requestId,
    taskId: prepared.taskId,
    disposition: 'lineage_persisted',
    ...(prepared.worker ? { worker: prepared.worker } : {}),
  };
}
