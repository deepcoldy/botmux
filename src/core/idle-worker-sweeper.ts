import { isDeepStrictEqual } from 'node:util';
import type { PersistentBackendTarget } from '../adapters/backend/types.js';
import { terminalViewerHoldsWorker } from './terminal-viewer-presence.js';
import { isHttpVirtualSession, type DaemonSession } from './types.js';
import {
  cliReportsTurnTerminals,
  hasPendingOrdinaryImInput,
  hasUnacceptedCliInput,
  hasUnsettledAcceptedInput,
  isSessionEffortChangeInFlight,
  isSessionTransferring,
  isWorkerReadyForSuspend,
  latestUnsettledAcceptedInput,
  protectedMcpCallHoldUntil,
  suspendWorker,
  suspendWorkerAsync,
} from './worker-pool.js';
import { DEFAULT_MAX_LIVE_WORKERS } from './live-worker-cap.js';
import { oldestFinalOutputDeliveryStartedAt } from './final-output-delivery-drain.js';
import {
  getSessionPersistentBackendType,
  isSuspendableBackendType,
  persistentBackendTargetForSession,
  persistentBackendTargetKey,
} from './persistent-backend.js';
import { tryWithBotTurnMutation } from './bot-turn-mutation-gate.js';
import { controllerForSession } from './session-controller.js';
import { hasProtectedSessionMutationOwnership } from './session-mutation-guard.js';
import { logger } from '../utils/logger.js';
import { hasDurableIngressWaiting } from './durable-ingress-wait.js';
import { authorizationContinuationHolds } from './external-authorization-lifecycle.js';
import { hasPendingSessionTurns } from './session-turn-queue.js';
import { isSharedAdoptSession } from './shared-adopt.js';
import { lookupLatestSettledResultStrict } from '../services/async-trigger-store.js';
import { CODEX_RATE_LIMIT_ERROR_CODE } from '../services/codex-transcript.js';
import { hasBackgroundActivity } from './background-activity.js';

export { DEFAULT_MAX_LIVE_WORKERS };
export const IDLE_WORKER_SWEEP_MUTATION_ACQUIRE_TIMEOUT_MS = 1_000;
const RATE_LIMITED_CAP_EFFECT_TIMEOUT_MS = 1_000;
/** Maximum confirmed idle suspends in one bot's marginal admission reclaim. */
export const ADMISSION_RECLAIM_MAX_SUSPEND = 4;
/** Bound the extra durable confirmation wait ahead of the existing retry delay. */
const ADMISSION_RECLAIM_EFFECT_TIMEOUT_MS = 250;
/** Bound durable primary confirmation when reclaiming idle slots for a live cap check. */
const LIVE_CAP_RECLAIM_EFFECT_TIMEOUT_MS = 1_000;
export const ADMISSION_RECLAIM_REASON = 'admission_memory';
export const IDLE_TTL_REASON = 'idle_ttl';
/**
 * How long the automatic reclaims (count cap, idle TTL, admission rescue) wait
 * for an idle session's last accepted turn to report its terminal. The worker
 * reports it once the transcript bridge has handed the answer over (or decided
 * none is due); normally within 1–2 s of the idle edge. A turn whose terminal
 * never comes (the bridge lost it, the CLI died mid-turn) must not keep the
 * session live, and 2 min is far beyond any terminal that is still coming.
 * Clocked from the later of the idle edge and the turn's acceptance.
 */
export const UNSETTLED_TURN_RECLAIM_GRACE_MS = 120_000;
/**
 * How long the automatic reclaims wait for an answer the daemon is still
 * delivering to Lark, clocked from the start of that delivery. A delivery is up
 * to three attempts (immediate, +5 s, +15 s) of a few Lark calls each (reply,
 * card patch, overflow or image uploads), and every call may wait out three
 * rate-limit retries of up to 32 s (api-gate). The requests themselves carry no
 * timeout, so a stuck one needs this bound; 10 min covers six calls each
 * spending the whole retry budget.
 */
export const FINAL_DELIVERY_RECLAIM_GRACE_MS = 600_000;

export interface IdleWorkerSweepOptions {
  /**
   * Explicit per-bot cap for THIS bot (one daemon = one bot, so the whole
   * `activeSessions` map belongs to a single bot). `undefined` (bot unset) →
   * fall back to {@link DEFAULT_MAX_LIVE_WORKERS}. `≤0` → no cap (escape hatch:
   * never count-suspend).
   */
  maxLiveWorkers?: number;
  /**
   * Per-bot idle time-to-live: a session whose status has been continuously
   * `idle` for this long is suspended regardless of the count cap.
   * `undefined` → TTL sweep disabled (the default).
   */
  idleTtlMs?: number;
  /** Injected clock for tests; production uses Date.now(). */
  now?: number;
  /**
   * Bound how long a detached sweep may wait for already-admitted turns.
   * A wedged admission must not hold the bot-wide mutation gate forever.
   */
  mutationAcquireTimeoutMs?: number;
}

export interface ReclaimIdleWorkersOptions {
  /** Defaults to {@link ADMISSION_RECLAIM_MAX_SUSPEND}. */
  maxSuspend?: number;
  /**
   * Session that requested the rescue — never a reclaim candidate. Today the
   * requester has no live worker at admission time so this is unreachable, but
   * forkWorker also supports live-worker kill-refork; this keeps a future idle
   * live-worker caller from suspending itself.
   */
  excludeSessionId?: string;
  mutationAcquireTimeoutMs?: number;
}

interface AsyncReclaimIdleWorkersOptions extends ReclaimIdleWorkersOptions {
  /** Live exclusion set for all sessions waiting on a shared reclaim. */
  excludedSessionIds?: ReadonlySet<string>;
  /** The scoped wrapper always replaces this with the mutation gate's bot. */
  larkAppId?: string;
  /** Stop if the reclaim episode no longer has any valid waiters. */
  shouldAbort?: () => boolean;
  mutationEffectTimeoutMs?: number;
}

export interface LiveWorkerCapacityCheckOptions {
  /**
   * Per-bot live worker cap. `undefined` → {@link DEFAULT_MAX_LIVE_WORKERS}.
   * `<= 0` → unlimited (always available).
   */
  maxLiveWorkers?: number;
  /**
   * Other in-flight launch reservations that have not yet spawned a live
   * worker. Counted on top of current live workers to prevent concurrent
   * `prepare` calls from over-committing the same reclaimable idle slot.
   */
  reservedSlots?: number;
  /**
   * Session ids belonging to other in-flight `starting` launches whose worker
   * may or may not have forked yet. Each id adds a reserved slot only if it
   * does not already own a live worker in `activeSessions`.
   */
  reservedSessionIds?: ReadonlyArray<string>;
  /** Optional bot scope filter. */
  larkAppId?: string;
  /**
   * Session id excluded from reclaim candidates. If this session already owns
   * a live worker, no additional live slot is required.
   */
  excludeSessionId?: string;
  /** Injected clock for tests; production uses Date.now(). */
  now?: number;
}

export interface ReclaimForLiveCapOptions {
  /**
   * Per-bot live worker cap. `undefined` → {@link DEFAULT_MAX_LIVE_WORKERS}.
   * `<= 0` → unlimited (never suspends). May be supplied as a getter so live
   * config edits take effect between yields.
   */
  maxLiveWorkers?: number;
  /** Optional bot scope filter. */
  larkAppId?: string;
  /**
   * Session id excluded from reclaim candidates. If this session already owns
   * a live worker, no additional live slot is required.
   */
  excludeSessionId?: string;
  /** Suspend reason recorded on suspended sessions (default `'live_worker_cap'`). */
  reason?: string;
  /** Injected clock for tests; production uses Date.now(). */
  now?: number;
  /** Bound wait for durable primary suspend confirmation. */
  mutationEffectTimeoutMs?: number;
  /** Bound wait for bot turn mutation gate acquisition. */
  mutationAcquireTimeoutMs?: number;
}

export interface ReclaimForLiveCapResult {
  /** True when capacity is available (`cap <= 0 || liveCount < cap`, or `excludeSessionId` is already live). */
  available: boolean;
  /** Idle sessions safely suspended to free launch capacity. */
  suspended: IdleWorkerSweepResult[];
}

export interface IdleWorkerSweepResult {
  sessionId: string;
  reason: string;
  /**
   * Worker generation of the suspended worker at suspension time. Consumers
   * that key per-session teardown (e.g. the auto-compact coordinator) match
   * it against the arming generation so a replacement that took over during
   * the sweep's post-await window is not torn down by the stale result.
   */
  workerGeneration?: number;
}

export interface IdleSuspendCandidate {
  sessionId: string;
  larkAppId: string;
  title: string;
  lastActivityAt: number;
  idleForMs: number;
  workerPid?: number;
  backendType: string;
  backendTarget?: string;
  processTypes: string[];
  backingReleased?: boolean;
  workerRetirementRequested?: boolean;
}

export interface IdleAgeSweepOptions {
  olderThanMs: number;
  now?: number;
  mutationAcquireTimeoutMs?: number;
  /**
   * Suspend reason recorded on the session (default `idle_timeout`). Automatic
   * policies pass their own (`idle_spin`, `host_pressure`) so logs and the
   * persisted cold-resume state name the policy that parked the worker.
   */
  reason?: string;
  /**
   * Hard cap on candidates acted on in this pass. `undefined` = no cap (the
   * operator command). Automatic policies bound a pass so one sweep cannot
   * monopolize the event loop across dozens of teardowns.
   */
  maxCandidates?: number;
  /** Checked before each candidate (daemon shutdown fence). */
  shouldAbort?: () => boolean;
  /** Policy-specific live proof checked after the last yield and immediately before suspension. */
  recheckBeforeSuspend?: (ds: DaemonSession) => boolean;
  /** Collect newly scheduled primary suspensions. A timeout waits outside the bot gate. */
  primaryConfirmation?: {
    timeoutMs?: number;
  };
}

export interface IdleAgeSweepFailure {
  candidate: IdleSuspendCandidate;
  error: 'session_changed' | 'suspend_refused' | 'suspend_failed';
}

export interface IdleAgeSweepResult {
  candidates: IdleSuspendCandidate[];
  suspended: IdleSuspendCandidate[];
  failures: IdleAgeSweepFailure[];
}

function liveWorkers(activeSessions: Map<string, DaemonSession>): DaemonSession[] {
  return [...activeSessions.values()].filter(ds => !!ds.worker && !ds.worker.killed);
}

function uniqueLiveWorkers(activeSessions: Map<string, DaemonSession>): DaemonSession[] {
  const seen = new Set<string>();
  return liveWorkers(activeSessions).filter(ds => {
    const sessionId = ds.session.sessionId;
    if (seen.has(sessionId)) return false;
    seen.add(sessionId);
    return true;
  });
}

interface LiveWorkerTarget {
  registryKey: string;
  ds: DaemonSession;
  sessionId: string;
  worker: NonNullable<DaemonSession['worker']>;
  generation: DaemonSession['workerGeneration'];
}

function liveWorkerTarget(registryKey: string, ds: DaemonSession): LiveWorkerTarget | undefined {
  const worker = ds.worker;
  if (!worker || worker.killed) return undefined;
  return { registryKey, ds, sessionId: ds.session.sessionId, worker, generation: ds.workerGeneration };
}

function stillOwnsLiveWorker(activeSessions: Map<string, DaemonSession>, target: LiveWorkerTarget): boolean {
  // The registry is keyed by route, not durable session id. Revalidation must
  // also distinguish in-place worker replacement on the same DaemonSession.
  return activeSessions.get(target.registryKey) === target.ds
    && target.ds.session.sessionId === target.sessionId
    && target.ds.worker === target.worker && !target.worker.killed
    && target.ds.workerGeneration === target.generation;
}

function isUniqueLiveWorkerRepresentative(
  activeSessions: Map<string, DaemonSession>,
  target: LiveWorkerTarget,
): boolean {
  // Strict selection de-duplicates live rows by session id BEFORE checking
  // eligibility. Preserve that ownership rule across a yield: a previously
  // worker-less earlier route may have become live, and suspending the later
  // snapshot could release the backing shared by that newer generation.
  for (const ds of activeSessions.values()) {
    if (ds.session.sessionId !== target.sessionId) continue;
    if (!ds.worker || ds.worker.killed) continue;
    return ds === target.ds;
  }
  return false;
}

function conservativeIdleActivityAt(ds: DaemonSession): number | undefined {
  const persisted = Date.parse(ds.session.lastMessageAt ?? '');
  // idleSinceAt and spawnedAt are conservative safety clocks: an old message
  // must not make a newly-idle or newly-restored worker look seven days idle.
  const values = [persisted, ds.lastMessageAt, ds.idleSinceAt, ds.spawnedAt]
    .filter((value): value is number => typeof value === 'number'
      && Number.isFinite(value) && value > 0);
  return values.length > 0 ? Math.max(...values) : undefined;
}

/**
 * Strict "this generation owns no unsettled work" predicate shared by the
 * operator age sweep and the CPU-driven idle-spin / host-pressure reclaims.
 *
 * An idle screen can coexist with a turn the worker has accepted
 * but not submitted, a scheduled run whose settlement is pending, a dashboard
 * activation tail, or a prompt-cache keep-alive / idle auto-compact turn. Any
 * of those would be destroyed by a suspend, so unknown or pending state fails
 * closed here. The rate-limited cap path shares the work guards and separately
 * verifies the limit and terminal receipt.
 */
export function hasUnsettledIdleSuspendState(ds: DaemonSession, now: number = Date.now()): boolean {
  return !!ds.usageLimit || hasUnsettledSuspendWork(ds, now);
}

function hasUnsettledSuspendWork(ds: DaemonSession, now: number): boolean {
  return hasProtectedSessionMutationOwnership(ds)
    || authorizationContinuationHolds(ds, now)
    || isSessionTransferring(ds)
    || !!ds.pendingRepo
    || !!ds.pendingRepoCommitInFlight
    || !!ds.worktreeCreating
    || !!ds.pendingRawInput
    || !!ds.pendingFollowUpInput
    || (ds.pendingFollowUps?.length ?? 0) > 0
    || !!ds.cascadeInFlight
    || (ds.cascadeDeferred?.length ?? 0) > 0
    || !!ds.tuiPromptCardId
    || (ds.tuiPromptOptions?.length ?? 0) > 0
    || !!ds.tuiPromptProcessing
    || !!ds.agentAttention
    // A turn the worker accepted is not the same as a turn the CLI started;
    // the screen can still show a cached idle.
    || hasPendingOrdinaryImInput(ds)
    || hasUnsettledAcceptedInput(ds)
    // Dashboard backlog activation journal / FIFO: input has not reached the
    // CLI yet, so the generation still owns it.
    || !!ds.session.queued
    || ds.session.queuedActivationPending === true
    || (ds.session.queuedActivationTail?.length ?? 0) > 0
    || ds.initialStartPending === true
    || ds.pendingPrompt !== undefined
    || ds.pendingTurnId !== undefined
    // Scheduled runs must keep the existing deferred/held contract: never
    // suspend while a hidden run is in flight or its settlement is pending.
    || ds.session.deferredScheduleRun !== undefined
    || ds.deferredScheduleUndeliveredTurnId !== undefined
    || ds.deferredScheduleUnconfirmedTurnId !== undefined
    // Claude Code idle keep-alive deliberately wakes an idle CLI; suspending
    // it would defeat the cache-keepalive feature. Idle auto-compact is a
    // botmux-authored turn for the same reason.
    || ds.promptCacheKeepalive !== undefined
    || ds.idleAutoCompactArm !== undefined
    // `idleAutoCompactWarmSince` is tracked even while the feature is OFF
    // (the CLI's idle edge is a useful clock). Only an enabled auto-compact
    // can dispatch a turn from that stretch, so only then is it a blocker.
    || (ds.session.idleAutoCompact?.enabled === true && ds.idleAutoCompactWarmSince !== undefined)
    || ds.idleAutoCompactPendingNotice !== undefined
    || ds.idleAutoCompactDispatchedTurnId !== undefined
    // Background tasks still running die with the CLI (same guard as the
    // cap / TTL / admission candidates in suspendableIdleCandidates). The
    // zero-count cotHold channel covers a bounded Monitor / suppressed wake.
    || hasBackgroundActivity(ds)
    || (ds.finalOutputDeliveriesInFlight?.size ?? 0) > 0
    || hasUnacceptedCliInput(ds)
    || !!ds.pendingSuspendReason
    || ds.pendingSuspendGeneration !== undefined
    || ds.remoteCloseState !== undefined
    || ds.remoteShutdownState !== undefined;
}

/**
 * Rolling release in durable primary handoff mode: a remote session nobody has
 * talked to for `idleMs` should not be handed to the successor, which would
 * relaunch its worker and runner only for them to sit idle. Activity is the
 * persisted `session.lastMessageAt` only: the in-memory `ds.lastMessageAt`
 * restarts at every restore or takeover, so a worker relaunched by the
 * previous release would look fresh. The runner still refuses to detach a busy
 * session, so this only has to be conservative about Host-side state.
 */
export function isIdleForReleaseDetach(ds: DaemonSession, nowMs: number, idleMs: number): boolean {
  if (idleMs <= 0 || hasUnsettledIdleSuspendState(ds, nowMs)) return false;
  if (ds.activeInteractiveTurn || ds.preparingInteractiveTurn) return false;
  if (hasDurableIngressWaiting(ds, nowMs)) return false;
  const lastActivity = Date.parse(ds.session.lastMessageAt ?? '');
  return Number.isFinite(lastActivity) && nowMs - lastActivity >= idleMs;
}

/** Durable primary idle TTL for remote sessions. A bot's `idleSuspendMinutes`
 * wins; otherwise this env, 0 disables. 60 minutes stays clear of a runner's
 * shorter idle pause so retirement does not land in the middle of one. */
export const REMOTE_IDLE_TTL_ENV = 'BOTMUX_REMOTE_IDLE_TTL_MINUTES';
export const DEFAULT_REMOTE_IDLE_TTL_MINUTES = 60;
/** Each retirement is one detach round trip with the runner under the bot-wide
 * turn gate; a backlog drains a few per sweep instead of stalling admissions. */
export const REMOTE_IDLE_RETIRE_MAX_PER_SWEEP = 4;
/** An idle session's runner has nothing to drain; a longer wait would only
 * hold the turn gate on a session that is not idle after all. */
export const REMOTE_IDLE_RETIRE_DRAIN_TIMEOUT_MS = 5_000;
export const REMOTE_IDLE_RETIRE_REFUSED_BACKOFF_MS = 10 * 60_000;

export function parseRemoteIdleTtlMs(value: string | undefined): number {
  if (value === undefined) return DEFAULT_REMOTE_IDLE_TTL_MINUTES * 60_000;
  if (!/^(0|[1-9]\d*)$/.test(value) || Number(value) > 7 * 24 * 60) {
    throw new Error(`${REMOTE_IDLE_TTL_ENV} must be an integer between 0 and 10080`);
  }
  return Number(value) * 60_000;
}

export const REMOTE_IDLE_TTL_MS = parseRemoteIdleTtlMs(process.env[REMOTE_IDLE_TTL_ENV]);

export function remoteIdleTtlMs(idleSuspendMinutes: number | undefined): number {
  return typeof idleSuspendMinutes === 'number' && idleSuspendMinutes > 0
    ? idleSuspendMinutes * 60_000
    : REMOTE_IDLE_TTL_MS;
}

/**
 * Live remote-runner workers whose session nobody has talked to for `idleMs`,
 * least recently used first. Same activity clock as the release-time detach
 * (persisted `lastMessageAt`), and a worker must have finished starting so
 * retiring it mid-start never races its own reattach.
 */
export function selectIdleRemoteRetirementCandidates(
  activeSessions: Map<string, DaemonSession>,
  nowMs: number,
  idleMs: number,
  limit: number = REMOTE_IDLE_RETIRE_MAX_PER_SWEEP,
): DaemonSession[] {
  if (idleMs <= 0 || limit <= 0) return [];
  return uniqueLiveWorkers(activeSessions)
    .filter(ds => ds.session.status === 'active')
    .filter(ds => (ds.initConfig?.backendType ?? ds.session.backendType) === 'remote-runner')
    .filter(ds => !ds.adoptedFrom && !ds.session.adoptedFrom)
    .filter(ds => ds.workerReady === true)
    .filter(ds => (ds.scheduledRunTurnIds?.size ?? 0) === 0 && !ds.principalLaneRunningTurn)
    .filter(ds => isIdleForReleaseDetach(ds, nowMs, idleMs))
    .sort((a, b) => Date.parse(a.session.lastMessageAt!) - Date.parse(b.session.lastMessageAt!))
    .slice(0, limit);
}

function expectedReleasedProcessTypes(ds: DaemonSession, backendType: string): string[] {
  const cliId = ds.session.cliId ?? ds.initConfig?.cliId ?? 'cli';
  const processTypes = ['botmux __worker', `${backendType} session`, cliId];
  if (cliId === 'traex') processTypes.push('traex-code-mode-host');
  return processTypes;
}

/**
 * Read-only candidate selection for the operator maintenance command. This is
 * intentionally stricter than memory-pressure reclaim: unknown readiness or
 * activity fails closed, and manually locked / user-attention sessions are
 * never proposed. Selection uses daemon-owned runtime state, not `botmux list`
 * process guesses.
 */
function strictIdleCandidateState(ds: DaemonSession, olderThanMs: number, now: number, workerReady = ds.workerReady === true) {
  if (!Number.isFinite(olderThanMs) || olderThanMs <= 0 || !Number.isFinite(now) || now <= 0) return;
  if (ds.session.status !== 'active' || ds.adoptedFrom || ds.session.adoptedFrom
    || ds.initConfig?.adoptMode || ds.session.locked === true
    || getSessionPersistentBackendType(ds) === undefined
    || !workerReady || ds.lastScreenStatus !== 'idle'
    || hasUnsettledIdleSuspendState(ds, now)) return;
  const lastActivityAt = conservativeIdleActivityAt(ds);
  if (lastActivityAt === undefined || lastActivityAt > now || now - lastActivityAt < olderThanMs) return;
  const backend = persistentBackendTargetForSession(ds);
  if (!backend) return;
  return { lastActivityAt, backend };
}

interface StrictIdleWorkerTarget extends LiveWorkerTarget {
  candidate: IdleSuspendCandidate;
  backing: PersistentBackendTarget;
}

function strictIdleWorkerTargets(
  activeSessions: Map<string, DaemonSession>,
  opts: IdleAgeSweepOptions,
): StrictIdleWorkerTarget[] {
  const now = opts.now ?? Date.now();
  const seen = new Set<string>();
  const targets: StrictIdleWorkerTarget[] = [];
  for (const [key, ds] of activeSessions) {
    const target = liveWorkerTarget(key, ds);
    if (!target || seen.has(target.sessionId)) continue;
    seen.add(target.sessionId);
    const state = strictIdleCandidateState(ds, opts.olderThanMs, now);
    if (!state) continue;
    const { lastActivityAt, backend } = state;
    const backendTarget = 'agentName' in backend && backend.agentName
      ? `${backend.sessionName}:${backend.agentName}`
      : backend.sessionName;
    targets.push({
      ...target,
      backing: { ...backend },
      candidate: {
        sessionId: target.sessionId,
        larkAppId: ds.larkAppId,
        title: ds.session.title ?? '',
        lastActivityAt,
        idleForMs: now - lastActivityAt,
        ...(target.worker.pid !== undefined ? { workerPid: target.worker.pid } : {}),
        backendType: backend.backendType,
        backendTarget,
        processTypes: expectedReleasedProcessTypes(ds, backend.backendType),
      },
    });
  }
  return targets.sort((a, b) => a.candidate.lastActivityAt - b.candidate.lastActivityAt);
}

export function selectIdleSuspendCandidates(
  activeSessions: Map<string, DaemonSession>,
  opts: IdleAgeSweepOptions,
): IdleSuspendCandidate[] {
  return strictIdleWorkerTargets(activeSessions, opts).map(target => target.candidate);
}

export function sweepIdleWorkersByAge(
  activeSessions: Map<string, DaemonSession>,
  opts: IdleAgeSweepOptions,
): IdleAgeSweepResult {
  const candidates = selectIdleSuspendCandidates(activeSessions, opts);
  const bySessionId = new Map(
    uniqueLiveWorkers(activeSessions).map(ds => [ds.session.sessionId, ds] as const),
  );
  const suspended: IdleSuspendCandidate[] = [];
  const failures: IdleAgeSweepFailure[] = [];
  for (const candidate of candidates) {
    const ds = bySessionId.get(candidate.sessionId);
    if (!ds) {
      failures.push({ candidate, error: 'session_changed' });
      continue;
    }
    try {
      if (suspendWorker(ds, 'idle_timeout')) {
        suspended.push({
          ...candidate,
          backingReleased: true,
          workerRetirementRequested: true,
        });
      }
      else failures.push({ candidate, error: 'suspend_refused' });
    } catch (error) {
      failures.push({ candidate, error: 'suspend_failed' });
      logger.error(
        `[idle-suspend] failed session=${candidate.sessionId} bot=${candidate.larkAppId}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { candidates, suspended, failures };
}

/**
 * Batch variant for the operator route. The verifier's kill/probe are
 * synchronous spawns (tmux/herdr/zellij CLI calls with multi-second deadlines,
 * up to two attempts each), so back-to-back candidates block the daemon event
 * loop for the sum of their worst-case durations. Yielding between candidates
 * (setImmediate, which runs after pending I/O) keeps Lark events, other
 * sessions and dashboard IPC flowing and bounds any single stall to one
 * candidate's teardown.
 *
 * Every candidate is re-checked against live state immediately before acting:
 * the previous candidate's kill/probe yielded the loop, so a worker screen can
 * have flipped idle→working (a scheduled turn) or an attention/prompt marker
 * can have arrived without a new admitted turn — the mutation gate blocks
 * admissions, not worker IPC observations.
 */
export async function sweepIdleWorkersByAgeAsync(
  activeSessions: Map<string, DaemonSession>,
  opts: IdleAgeSweepOptions,
  yieldBetweenCandidates: () => Promise<void> = () => new Promise<void>(resolve => setImmediate(resolve)),
): Promise<IdleAgeSweepResult> {
  return suspendSelectedIdleCandidatesAsync(
    activeSessions,
    undefined,
    opts,
    yieldBetweenCandidates,
  );
}

/**
 * Shared action loop for every strict idle policy (operator age sweep,
 * CPU-driven idle-spin, host-pressure reclaim).
 *
 * `selectIds` narrows the strict candidate set (the CPU policy only acts on
 * sessions whose sampled CPU crossed its threshold); `undefined` means "all
 * strict candidates". Initial selection and per-worker revalidation share the
 * same eligibility predicate. Only the initial snapshot needs an LRU sort.
 */
export async function suspendSelectedIdleCandidatesAsync(
  activeSessions: Map<string, DaemonSession>,
  selectIds: ReadonlySet<string> | undefined,
  opts: IdleAgeSweepOptions,
  yieldBetweenCandidates: () => Promise<void> = () => new Promise<void>(resolve => setImmediate(resolve)),
  observePrimary?: (candidate: IdleSuspendCandidate, confirmation: Promise<boolean>) => void,
): Promise<IdleAgeSweepResult> {
  const reason = opts.reason ?? 'idle_timeout';
  const maxCandidates = opts.maxCandidates !== undefined && Number.isFinite(opts.maxCandidates)
    ? Math.max(0, Math.floor(opts.maxCandidates))
    : undefined;
  if (maxCandidates === 0) return { candidates: [], suspended: [], failures: [] };

  let targets = strictIdleWorkerTargets(activeSessions, opts);
  if (selectIds !== undefined) {
    targets = targets.filter(target => selectIds.has(target.sessionId));
  }
  if (maxCandidates !== undefined) targets = targets.slice(0, maxCandidates);

  const suspended: IdleSuspendCandidate[] = [];
  const failures: IdleAgeSweepFailure[] = [];
  for (const target of targets) {
    await yieldBetweenCandidates();
    if (opts.shouldAbort?.()) break;
    const { candidate, ds } = target;
    const stillEligible = (workerReady?: boolean) => {
      const current = stillOwnsLiveWorker(activeSessions, target)
        && isUniqueLiveWorkerRepresentative(activeSessions, target)
        && (selectIds === undefined || selectIds.has(target.sessionId))
        && strictIdleCandidateState(ds, opts.olderThanMs, opts.now ?? Date.now(), workerReady);
      return !!current && isDeepStrictEqual(current.backend, target.backing);
    };
    // The same worker can publish a new backing address over IPC. Leave it
    // for the next sweep rather than suspend that target with the old preview.
    if (!stillEligible()) {
      failures.push({ candidate, error: 'session_changed' });
      continue;
    }
    const recheck = opts.recheckBeforeSuspend;
    const ownsAtEffect = recheck && ((operationId?: string) => {
      if (operationId) {
        // A primary intent can outlive the turn-drain callback. Its own
        // operation masks workerReady while the same Worker is still online.
        const controller = controllerForSession(ds);
        const state = controller?.store.read(controller.ref);
        const workerOnline = state?.activeOperationId === operationId && state.workerOnline;
        if (opts.shouldAbort?.() || !stillEligible(workerOnline)) return false;
      }
      return recheck(ds);
    });
    try {
      let observing = false;
      const onPrimary = (observePrimary || opts.primaryConfirmation) && ((confirmation: Promise<boolean>) => {
        observing = true;
        observePrimary?.(candidate, confirmation);
      });
      if (suspendWorker(ds, reason, ownsAtEffect, undefined, onPrimary)) {
        suspended.push({
          ...candidate,
          backingReleased: true,
          workerRetirementRequested: true,
        });
      }
      else if (!observing) failures.push({ candidate, error: 'suspend_refused' });
    } catch (error) {
      failures.push({ candidate, error: 'suspend_failed' });
      logger.error(
        `[idle-suspend] failed session=${candidate.sessionId} bot=${candidate.larkAppId}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { candidates: targets.map(target => target.candidate), suspended, failures };
}

export function sweepIdleWorkersByAgeAfterTurnDrain(
  larkAppId: string,
  activeSessions: Map<string, DaemonSession>,
  opts: IdleAgeSweepOptions,
): Promise<IdleAgeSweepResult | null> {
  return tryWithBotTurnMutation(
    larkAppId,
    opts.mutationAcquireTimeoutMs ?? IDLE_WORKER_SWEEP_MUTATION_ACQUIRE_TIMEOUT_MS,
    () => sweepIdleWorkersByAgeAsync(activeSessions, opts),
  ).then(result => result.acquired ? result.value : null);
}

/** Mutation-gated variant for CPU / host-pressure policies that act on a
 *  subset of the strict candidates. Returns null when the bot gate or deferred
 *  confirmation is unavailable, so the caller can retry on the next sample. */
export async function suspendSelectedIdleCandidatesAfterTurnDrain(
  larkAppId: string,
  activeSessions: Map<string, DaemonSession>,
  selectIds: ReadonlySet<string> | undefined,
  opts: IdleAgeSweepOptions,
): Promise<IdleAgeSweepResult | null> {
  const acquireTimeoutMs = opts.mutationAcquireTimeoutMs ?? IDLE_WORKER_SWEEP_MUTATION_ACQUIRE_TIMEOUT_MS;
  const confirmationTimeoutMs = opts.primaryConfirmation?.timeoutMs;
  if (confirmationTimeoutMs === undefined) {
    const result = await tryWithBotTurnMutation(larkAppId, acquireTimeoutMs,
      () => suspendSelectedIdleCandidatesAsync(activeSessions, selectIds, opts));
    return result.acquired ? result.value : null;
  }

  const pending: Array<{ candidate: IdleSuspendCandidate; confirmed?: boolean }> = [];
  const confirmations: Promise<void>[] = [];
  const initial = await tryWithBotTurnMutation(larkAppId, acquireTimeoutMs,
    () => suspendSelectedIdleCandidatesAsync(activeSessions, selectIds, opts, undefined, (candidate, confirmation) => {
      const entry: typeof pending[number] = { candidate };
      pending.push(entry);
      confirmations.push(confirmation.then(confirmed => { entry.confirmed = confirmed; }, () => {}));
    }));
  if (!initial.acquired) return null;
  if (pending.length === 0) return initial.value;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.all(confirmations),
      new Promise<void>(resolve => { timer = setTimeout(resolve, confirmationTimeoutMs); timer.unref?.(); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const { suspended, failures } = initial.value;
  for (const { confirmed, candidate } of pending) {
    if (confirmed === true) suspended.push({ ...candidate, backingReleased: true, workerRetirementRequested: true });
    else if (confirmed === false) failures.push({ candidate, error: 'suspend_refused' });
  }
  // An unconfirmed pass may still have freed memory. Retry on the next sample
  // instead of treating uncertainty as a zero-result pass and starting cooldown.
  return suspended.length === 0 && pending.some(entry => entry.confirmed === undefined) ? null : initial.value;
}

interface UnsettledTurnHold {
  /** What is still outstanding. */
  waitingOn: 'final_delivery' | 'turn_terminal' | 'protected_mcp_call';
  /** Existing waits have a start; protected calls already carry an absolute bound. */
  since?: number;
  until: number;
}

/**
 * Why reclaiming this session now could lose the reply to its last turn:
 *  - an admitted protected MCP call is still running, up to its original
 *    absolute deadline; or
 *  - the daemon is still delivering a final answer: a suspend makes the
 *    delivery's ownership re-check fail before its next Lark write, and the
 *    answer is dropped; or
 *  - the worker accepted the latest input and its turn has no terminal yet,
 *    while the session already looks idle: the transcript bridge may not have
 *    handed the answer over, and a suspend stops it. Only for a CLI this
 *    daemon has seen report a turn terminal; for others none ever comes.
 * Once neither holds, the answer is out or known not to be needed (the worker
 * reports a terminal only after handing the answer over or suppressing it,
 * e.g. after an explicit `botmux send`). Each wait is bounded, so a stuck
 * delivery or bridge cannot keep the session live.
 */
function unsettledTurnHold(ds: DaemonSession, now: number): UnsettledTurnHold | undefined {
  const deadlineMs = protectedMcpCallHoldUntil(ds, now);
  if (deadlineMs !== undefined) {
    // Use the admitted call's absolute deadline, never a renewed grace period.
    return { waitingOn: 'protected_mcp_call', until: deadlineMs };
  }
  const deliverySince = oldestFinalOutputDeliveryStartedAt(ds);
  if (deliverySince !== undefined) {
    return { waitingOn: 'final_delivery', since: deliverySince, until: deliverySince + FINAL_DELIVERY_RECLAIM_GRACE_MS };
  }
  if (!cliReportsTurnTerminals(ds)) return undefined;
  const latest = latestUnsettledAcceptedInput(ds);
  if (!latest) return undefined;
  // A turn that never showed as working keeps an old idle edge.
  const since = Math.max(ds.idleSinceAt ?? 0, latest.at);
  return { waitingOn: 'turn_terminal', since, until: since + UNSETTLED_TURN_RECLAIM_GRACE_MS };
}

/** Holds already logged, so repeated sweeps log a hold and its expiry once. */
const loggedUnsettledHold = new WeakMap<DaemonSession, string>();

/**
 * When an automatic reclaim or a queued suspend of this session may go ahead
 * as far as its last reply is concerned: `undefined` when nothing holds it,
 * else the time the current hold ends (its bound; it ends sooner when the
 * reply settles).
 */
export function unsettledReplyHoldUntil(ds: DaemonSession, now: number = Date.now()): number | undefined {
  const hold = unsettledTurnHold(ds, now);
  if (!hold) return undefined;
  return now < hold.until ? hold.until : undefined;
}

function holdsReclaimForUnsettledTurn(ds: DaemonSession, now: number): boolean {
  const hold = unsettledTurnHold(ds, now);
  if (!hold) return false;
  const expired = now >= hold.until;
  const logKey = `${hold.waitingOn}:${hold.until}:${expired}`;
  if (loggedUnsettledHold.get(ds) !== logKey) {
    loggedUnsettledHold.set(ds, logKey);
    if (expired) {
      logger.warn(
        `[idle-worker-sweeper] session=${ds.session.sessionId} still waiting on ${hold.waitingOn} `
        + `after ${Math.round((now - (hold.since ?? hold.until)) / 1000)}s; no longer holding reclaim`,
      );
    } else {
      logger.info(`[idle-worker-sweeper] holding reclaim of session=${ds.session.sessionId}: waiting on ${hold.waitingOn}`);
    }
  }
  return !expired;
}

// A sweep can retry a teardown it could not verify, using the same worker and
// exact control operation. A different control still owns its own recovery.
const rateLimitedSuspends = new WeakMap<DaemonSession, { worker: LiveWorkerTarget['worker']; operationId: string }>();

function canReclaimRateLimitedWorker(ds: DaemonSession, now: number, suspendOperationId?: string): boolean {
  const limit = ds.usageLimit;
  // The persisted retry-ready display may lag the in-memory clock. The
  // teardown separately requires a durable trigger result.
  return ds.lastScreenStatus === 'limited'
    && ds.session.status === 'active'
    && ds.session.locked !== true
    && !isSharedAdoptSession(ds)
    && isSuspendableBackendType(ds.initConfig?.backendType)
    && (ds.initConfig?.cliId ?? ds.session.cliId) === 'codex'
    && !!ds.session.cliSessionId
    && isHttpVirtualSession(ds.chatId)
    && isWorkerReadyForSuspend(ds, suspendOperationId)
    && limit?.kind === 'rate'
    && limit.retryReady === true
    && limit.retryAtMs <= now
    && !ds.activeInteractiveTurn
    && !ds.preparingInteractiveTurn
    && !ds.quotaFallbackChainSwitching
    && !ds.quotaFallbackChainRetries?.timer
    && !ds.quotaFallbackChainRetries?.inFlight
    && !ds.pendingWaitPromises?.size
    && !ds.idempotentAsyncTurns?.size
    && ![...(ds.asyncTriggerResults?.values() ?? [])].some(result => result.status === 'pending')
    && !isSessionEffortChangeInFlight(ds)
    && !hasPendingSessionTurns(ds.session.sessionId)
    && !hasDurableIngressWaiting(ds, now)
    && !hasUnsettledSuspendWork(ds, now)
    && !hasUnacceptedCliInput(ds)
    && !holdsReclaimForUnsettledTurn(ds, now);
}

function rateLimitedSuspendOperationId(ds: DaemonSession): string | undefined {
  const claim = rateLimitedSuspends.get(ds);
  return claim && claim.worker === ds.worker && ds.lastScreenStatus === 'limited' && !ds.workerReady
    ? claim.operationId : undefined;
}

function hasSettledRateLimitedTrigger(ds: DaemonSession): boolean {
  // A live failure projection can exist even when its durable write failed.
  // Require the disk receipt so the caller can still retrieve it after suspend.
  try {
    const hit = lookupLatestSettledResultStrict(ds.session.sessionId, ds.larkAppId);
    const lastInputTurn = ds.lastCliInputTurnId ?? ds.session.lastCliInputTurnId;
    return hit?.result.status === 'failed'
      && hit.result.terminalErrorCode === CODEX_RATE_LIMIT_ERROR_CODE
      && hit.result.failedAt !== undefined
      && hit.triggerId === lastInputTurn
      && (ds.latestAsyncTriggerId === undefined || hit.triggerId === ds.latestAsyncTriggerId)
      && (ds.currentTurnId === undefined || hit.triggerId === ds.currentTurnId)
      && (ds.lastDirectTerminalInputAt ?? 0) <= hit.result.failedAt
      && ds.lastMessageAt <= hit.result.failedAt;
  } catch (error) {
    logger.debug(`[idle-worker-sweeper] rate-limited trigger receipt unavailable for ${ds.session.sessionId}: ${String(error)}`);
    return false;
  }
}

/**
 * Shared candidate guards for every reclaim policy (count cap, idle TTL,
 * admission rescue). A live worker is eligible only when:
 *  - it is NOT an adopted session (suspending it would silently turn an
 *    observe/bridge session into a normal botmux session on resume), and
 *  - its backend survives a kill + cold resume (tmux/herdr/zellij/zmx only;
 *    pty/riff/mojo are skipped), and
 *  - it is currently idle, or eligible for the count cap's rate-limit path, and
 *  - no background task it launched is still running, and
 *  - no input delivered to it is still waiting for its CLI to take it, and
 *  - no answer of its last turn is still on its way to the group (bounded,
 *    see {@link unsettledTurnHold}).
 * Order by the last activity, including the idle edge: a long-running turn
 * can have the oldest message and still have just finished work.
 */
function canReclaimIdleWorker(ds: DaemonSession, now: number): boolean {
  // The normal worker-null resume path does not reattach adopted panes.
  // Check both the runtime mirror and the persisted adoption marker.
  return !ds.adoptedFrom && !ds.session.adoptedFrom
    && !ds.initConfig?.adoptMode
    && isSuspendableBackendType(ds.initConfig?.backendType)
    && ds.lastScreenStatus === 'idle'
    // Background work dies with the CLI. An idle screen can also precede
    // input acceptance or the terminal and delivery of an accepted turn.
    && !hasBackgroundActivity(ds)
    && !authorizationContinuationHolds(ds, now)
    && !hasUnacceptedCliInput(ds)
    && !holdsReclaimForUnsettledTurn(ds, now);
}

/**
 * Strict safety predicate for on-demand live-cap reclaim (dispatch-launch).
 * Reuses `hasUnsettledIdleSuspendState` so freshly accepted inputs (even before
 * a CLI reports its first turn terminal), long-running final output deliveries,
 * auto-compact/keepalive state, and pending turns are never dropped, while
 * keeping the legacy periodic sweeper's grace timers untouched.
 */
function canReclaimIdleWorkerForLiveCap(
  ds: DaemonSession,
  worker: LiveWorkerTarget['worker'],
  now: number,
  suspendOperationId?: string,
): boolean {
  return ds.session.status === 'active'
    && ds.session.locked !== true
    && !ds.adoptedFrom
    && !ds.session.adoptedFrom
    && !ds.initConfig?.adoptMode
    && isSuspendableBackendType(ds.initConfig?.backendType)
    && ds.lastScreenStatus === 'idle'
    && isWorkerReadyForSuspend(ds, suspendOperationId)
    && !isSessionEffortChangeInFlight(ds)
    && !terminalViewerHoldsWorker(worker, now)
    && !hasUnsettledIdleSuspendState(ds, now)
    && protectedMcpCallHoldUntil(ds, now) === undefined
    && !ds.activeInteractiveTurn
    && !ds.preparingInteractiveTurn
    && !hasPendingSessionTurns(ds.session.sessionId)
    && !hasDurableIngressWaiting(ds, now);
}

function countScopedUniqueLiveWorkers(
  activeSessions: Map<string, DaemonSession>,
  larkAppId?: string,
  excludeSessionId?: string,
): { liveCount: number; excludedHasLiveWorker: boolean; liveSessionIds: Set<string> } {
  const seen = new Set<string>();
  let liveCount = 0;
  let excludedHasLiveWorker = false;
  for (const ds of activeSessions.values()) {
    if (!ds.worker || ds.worker.killed) continue;
    if (larkAppId !== undefined && ds.larkAppId !== larkAppId) continue;
    const sessionId = ds.session.sessionId;
    if (seen.has(sessionId)) continue;
    seen.add(sessionId);
    liveCount++;
    if (excludeSessionId !== undefined && sessionId === excludeSessionId) {
      excludedHasLiveWorker = true;
    }
  }
  return { liveCount, excludedHasLiveWorker, liveSessionIds: seen };
}

function liveCapReclaimCandidates(
  activeSessions: Map<string, DaemonSession>,
  now: number,
  opts: { larkAppId?: string; excludeSessionId?: string },
): Array<{ target: LiveWorkerTarget; ds: DaemonSession; sessionId: string; backendKey: string }> {
  const seen = new Set<string>();
  const ranked: Array<{ target: LiveWorkerTarget; ds: DaemonSession; sessionId: string; backendKey: string; activity: number; lastMessage: number }> = [];
  for (const [key, ds] of activeSessions) {
    const target = liveWorkerTarget(key, ds);
    if (!target) continue;
    if (opts.larkAppId !== undefined && ds.larkAppId !== opts.larkAppId) continue;
    if (seen.has(target.sessionId)) continue;
    seen.add(target.sessionId);
    if (opts.excludeSessionId !== undefined && target.sessionId === opts.excludeSessionId) continue;
    if (!canReclaimIdleWorkerForLiveCap(ds, target.worker, now)) continue;
    const backendKey = admissionReclaimBackendKey(ds);
    if (backendKey === undefined) continue;
    ranked.push({
      target,
      ds,
      sessionId: target.sessionId,
      backendKey,
      activity: conservativeIdleActivityAt(ds) ?? 0,
      lastMessage: ds.lastMessageAt || 0,
    });
  }
  return ranked.sort((a, b) => a.activity - b.activity || a.lastMessage - b.lastMessage)
    .map(({ target, ds, sessionId, backendKey }) => ({ target, ds, sessionId, backendKey }));
}

function suspendableIdleCandidates(
  activeSessions: Map<string, DaemonSession>,
  now: number = Date.now(),
  includeRateLimited = false,
): LiveWorkerTarget[] {
  const ranked: Array<{ target: LiveWorkerTarget; activity: number; lastMessage: number }> = [];
  for (const [key, ds] of activeSessions) {
    const target = liveWorkerTarget(key, ds);
    if (!target || !(canReclaimIdleWorker(ds, now)
      || (includeRateLimited && canReclaimRateLimitedWorker(ds, now, rateLimitedSuspendOperationId(ds))))) continue;
    ranked.push({ target, activity: conservativeIdleActivityAt(ds) ?? 0, lastMessage: ds.lastMessageAt || 0 });
  }
  return ranked.sort((a, b) => a.activity - b.activity || a.lastMessage - b.lastMessage)
    .map(entry => entry.target);
}

function exceedsLiveWorkerCap(activeSessions: Map<string, DaemonSession>, cap: number): boolean {
  let count = 0;
  for (const ds of activeSessions.values()) {
    if (ds.worker && !ds.worker.killed && ++count > cap) return true;
  }
  return false;
}

function ownsRateLimitedCapCandidate(
  activeSessions: Map<string, DaemonSession>,
  target: LiveWorkerTarget,
  cap: number,
  now: number,
  suspendOperationId?: string,
): boolean {
  const { ds, worker } = target;
  const claim = rateLimitedSuspends.get(ds);
  const retryingOwnTeardown = claim?.worker === worker && claim.operationId === suspendOperationId;
  // A positive cap lets an already-claimed teardown converge even if the live
  // count has since returned to the cap (the operation was authorized while
  // over cap). cap <= 0 is the documented "never count-suspend" escape hatch:
  // it revokes even a pending retry's permission, leaving an undetermined
  // operation as 'uncertain' rather than fabricating a failed result.
  const capAllows = cap > 0 && (retryingOwnTeardown || exceedsLiveWorkerCap(activeSessions, cap));
  const owns = stillOwnsLiveWorker(activeSessions, target)
    && capAllows
    && !terminalViewerHoldsWorker(worker, now)
    && canReclaimRateLimitedWorker(ds, now, suspendOperationId)
    && hasSettledRateLimitedTrigger(ds);
  if (owns && suspendOperationId !== undefined) {
    rateLimitedSuspends.set(ds, { worker, operationId: suspendOperationId });
  }
  return owns;
}

function idleTtlExpiredNow(ds: DaemonSession, opts: IdleWorkerSweepOptions): boolean {
  return ds.lastScreenStatus === 'idle'
    && opts.idleTtlMs !== undefined
    && ds.idleSinceAt !== undefined
    && ds.idleSinceAt + opts.idleTtlMs <= (opts.now ?? Date.now());
}

const yieldToEventLoop = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));

function suspendAutomaticCandidate(
  ds: DaemonSession,
  reason: string,
  policy: 'cap_ttl' | 'admission',
): boolean {
  try {
    const suspended = suspendWorker(ds, reason);
    if (!suspended) {
      logger.warn(
        `[idle-worker-sweeper] candidate refused session=${ds.session.sessionId} `
        + `policy=${policy} reason=${reason}`,
      );
    }
    return suspended;
  } catch (error) {
    logger.error(
      `[idle-worker-sweeper] candidate failed session=${ds.session.sessionId} `
      + `policy=${policy} reason=${reason}: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/**
 * Count-based live-worker cap plus optional idle TTL. When this bot has more
 * live workers than its configured `maxLiveWorkers`, its least recently
 * active eligible sessions are suspended down to the cap
 * ('live_worker_cap'). Independently, when `idleTtlMs` is set, every eligible
 * session that has stayed idle past the TTL is suspended ('idle_ttl'), even
 * while under the cap. The two policies take the UNION of the same ordered,
 * guarded candidate list in one pass and reuse the same suspendWorker path.
 *
 * The count policy has no idle-time threshold and can also suspend Codex HTTP
 * sessions with a settled rate-limit failure after the retry window. Busy
 * sessions stay live and the next sweep rechecks eligibility.
 */
export function sweepIdleWorkers(
  activeSessions: Map<string, DaemonSession>,
  opts: IdleWorkerSweepOptions = {},
): IdleWorkerSweepResult[] {
  const cap = opts.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
  const running = liveWorkers(activeSessions);
  const overCap = cap > 0 && running.length > cap;
  const now = opts.now ?? Date.now();
  const sweepOpts = { ...opts, now };
  const retryingTeardown = running.some(ds => rateLimitedSuspendOperationId(ds) !== undefined);
  if (!overCap && !retryingTeardown && !running.some(ds => idleTtlExpiredNow(ds, sweepOpts))) return [];

  const suspended: IdleWorkerSweepResult[] = [];
  let liveCount = running.length;
  for (const target of suspendableIdleCandidates(activeSessions, now, overCap || retryingTeardown)) {
    const { ds } = target;
    const isTtl = idleTtlExpiredNow(ds, sweepOpts);
    // TTL victims suspend regardless of the cap; a non-TTL candidate only
    // fills the count backfill while still over cap (TTL suspensions lower
    // liveCount too, so the cap may be reached early). `continue` (not break):
    // later TTL-due entries must still be visited.
    const retryOperationId = rateLimitedSuspendOperationId(ds);
    if (!isTtl && (terminalViewerHoldsWorker(ds.worker, now)
      || ((cap <= 0 || liveCount <= cap) && retryOperationId === undefined))) continue;
    const reason = isTtl ? IDLE_TTL_REASON : 'live_worker_cap';
    if (ds.lastScreenStatus === 'limited') {
      if (!suspendWorker(ds, reason, operationId =>
        ownsRateLimitedCapCandidate(activeSessions, target, cap, opts.now ?? Date.now(), operationId),
      retryOperationId)) continue;
      rateLimitedSuspends.delete(ds);
    } else if (!suspendWorker(ds, reason)) {
      continue;
    }
    suspended.push({ sessionId: ds.session.sessionId, reason });
    liveCount--;
  }
  return suspended;
}

/**
 * Event-loop-friendly automatic cap/TTL sweep. The synchronous API above stays
 * available for explicit callers and legacy tests; daemon automatic paths use
 * this variant so each candidate gets an I/O turn and a fresh generation/state
 * check immediately before its synchronous kill + post-probe.
 */
export async function sweepIdleWorkersAsync(
  activeSessions: Map<string, DaemonSession>,
  opts: IdleWorkerSweepOptions = {},
  yieldBetweenCandidates: () => Promise<void> = yieldToEventLoop,
): Promise<IdleWorkerSweepResult[]> {
  const initialCap = opts.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
  const initialRunning = liveWorkers(activeSessions);
  const initiallyOverCap = initialCap > 0 && initialRunning.length > initialCap;
  const initiallyTtlDue = initialRunning.some(ds => idleTtlExpiredNow(ds, opts));
  const retryingTeardown = initialRunning.some(ds => rateLimitedSuspendOperationId(ds) !== undefined);
  if (!initiallyOverCap && !initiallyTtlDue && !retryingTeardown) return [];

  const candidates = suspendableIdleCandidates(activeSessions, opts.now ?? Date.now(), initiallyOverCap || retryingTeardown);
  const suspended: IdleWorkerSweepResult[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = Infinity;
  let open = true;
  let timedOut: Promise<false> | undefined;
  const hasTime = () => open && performance.now() < deadline;
  try {
    for (const target of candidates) {
      await yieldBetweenCandidates();
      const candidate = target.ds;
      if (!stillOwnsLiveWorker(activeSessions, target)) continue;

      const now = opts.now ?? Date.now();
      const cap = opts.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
      const isTtl = idleTtlExpiredNow(candidate, { ...opts, now });
      const retryOperationId = rateLimitedSuspendOperationId(candidate);
      if (!isTtl && (terminalViewerHoldsWorker(target.worker, now)
        || (retryOperationId === undefined && (cap <= 0 || !exceedsLiveWorkerCap(activeSessions, cap))))) continue;

      const reason = isTtl ? IDLE_TTL_REASON : 'live_worker_cap';
      if (candidate.lastScreenStatus === 'limited') {
        if (!hasTime() || !canReclaimRateLimitedWorker(candidate, now, retryOperationId)) continue;
        // A slow primary checkpoint must not hold this bot's admission gate
        // or let a late callback destroy a worker after the sweep has returned.
        if (!timedOut) {
          deadline = performance.now() + RATE_LIMITED_CAP_EFFECT_TIMEOUT_MS;
          timedOut = new Promise<false>(resolve => {
            timer = setTimeout(() => { open = false; resolve(false); }, RATE_LIMITED_CAP_EFFECT_TIMEOUT_MS);
            timer.unref?.();
          });
        }
        try {
          const result = suspendWorkerAsync(candidate, reason, operationId =>
            hasTime() && ownsRateLimitedCapCandidate(activeSessions, target,
              opts.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS, opts.now ?? Date.now(), operationId)
            && hasTime(), retryOperationId);
          if (!await Promise.race([result, timedOut])) continue;
        } catch (error) {
          logger.error(`[idle-worker-sweeper] rate-limited suspend failed for ${target.sessionId}: ${String(error)}`);
          continue;
        } finally {
          if (candidate.worker !== target.worker) rateLimitedSuspends.delete(candidate);
        }
      } else if (!canReclaimIdleWorker(candidate, now) || !suspendAutomaticCandidate(candidate, reason, 'cap_ttl')) {
        continue;
      }
      suspended.push({ sessionId: target.sessionId, reason, workerGeneration: target.generation });
    }
  } finally {
    open = false;
    if (timer) clearTimeout(timer);
  }
  return suspended;
}

/**
 * Reclaim idle workers to rescue a fork that was rejected in the marginal
 * memory band (available memory below reserve by ≤10%). Admission rescue
 * selects idle sessions independently of the count cap. Returns up to
 * `maxSuspend` sessions actually suspended ('admission_memory'), least recently
 * used first.
 */
export function reclaimIdleWorkersForAdmission(
  activeSessions: Map<string, DaemonSession>,
  opts: ReclaimIdleWorkersOptions = {},
): IdleWorkerSweepResult[] {
  const maxSuspend = opts.maxSuspend ?? ADMISSION_RECLAIM_MAX_SUSPEND;
  if (maxSuspend <= 0) return [];
  const suspended: IdleWorkerSweepResult[] = [];
  for (const { ds } of suspendableIdleCandidates(activeSessions)) {
    if (suspended.length >= maxSuspend) break;
    if (opts.excludeSessionId !== undefined && ds.session.sessionId === opts.excludeSessionId) continue;
    if (!suspendWorker(ds, ADMISSION_RECLAIM_REASON)) continue;
    suspended.push({ sessionId: ds.session.sessionId, reason: ADMISSION_RECLAIM_REASON });
  }
  return suspended;
}

function isInAdmissionReclaimScope(ds: DaemonSession, opts: AsyncReclaimIdleWorkersOptions): boolean {
  return (opts.larkAppId === undefined || ds.larkAppId === opts.larkAppId)
    && ds.session.sessionId !== opts.excludeSessionId
    && !opts.excludedSessionIds?.has(ds.session.sessionId);
}

function admissionReclaimBackendKey(ds: DaemonSession): string | undefined {
  try {
    const backend = persistentBackendTargetForSession(ds);
    if (!backend) return undefined;
    const key = persistentBackendTargetKey(backend);
    // The tmux batch key appends only present arguments; distinguish
    // root-only from name-only targets before a destructive operation.
    return backend.backendType === 'tmux' && backend.socketRoot !== undefined ? `tmux-root:${key}` : key;
  } catch (error) {
    logger.warn(`[idle-worker-sweeper] admission target unreadable session=${ds.session.sessionId}: ${String(error)}`);
    return undefined;
  }
}

/** Async automatic admission reclaim with per-candidate revalidation/isolation. */
export async function reclaimIdleWorkersForAdmissionAsync(
  activeSessions: Map<string, DaemonSession>,
  opts: AsyncReclaimIdleWorkersOptions = {},
  yieldBetweenCandidates: () => Promise<void> = yieldToEventLoop,
): Promise<IdleWorkerSweepResult[]> {
  const maxSuspend = opts.maxSuspend ?? ADMISSION_RECLAIM_MAX_SUSPEND;
  const effectTimeoutMs = opts.mutationEffectTimeoutMs ?? ADMISSION_RECLAIM_EFFECT_TIMEOUT_MS;
  if (maxSuspend <= 0 || effectTimeoutMs <= 0 || opts.shouldAbort?.()) return [];
  const candidates = suspendableIdleCandidates(activeSessions).flatMap(target => {
    const { ds } = target;
    if (!isInAdmissionReclaimScope(ds, opts)) return [];
    const backendKey = admissionReclaimBackendKey(ds);
    return backendKey === undefined ? [] : [{ target, ds, sessionId: target.sessionId, backendKey }];
  });
  if (candidates.length === 0) return [];
  const suspended: IdleWorkerSweepResult[] = [];
  let open = true;
  const deadline = performance.now() + effectTimeoutMs;
  const hasTime = () => open && performance.now() < deadline;
  let timer!: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<false>(resolve => {
    timer = setTimeout(() => {
      open = false;
      resolve(false);
    }, effectTimeoutMs);
    timer.unref?.();
  });
  try {
    for (const { target, ds, sessionId, backendKey } of candidates) {
      if (suspended.length >= maxSuspend || !hasTime() || opts.shouldAbort?.()) break;
      await yieldBetweenCandidates();
      if (!hasTime() || opts.shouldAbort?.()) break;
      // The primary controller can await its durable intent before applying it.
      // Its effect must stay within this bot's lease and the bounded rescue.
      const stillOwned = () => hasTime() && !opts.shouldAbort?.() && isInAdmissionReclaimScope(ds, opts)
        && stillOwnsLiveWorker(activeSessions, target)
        && admissionReclaimBackendKey(ds) === backendKey
        && canReclaimIdleWorker(ds, Date.now()) && hasTime();
      try {
        if (!await Promise.race([suspendWorkerAsync(ds, ADMISSION_RECLAIM_REASON, stillOwned), timedOut])) continue;
      } catch (error) {
        logger.error(
          `[idle-worker-sweeper] candidate failed session=${sessionId} policy=admission reason=${ADMISSION_RECLAIM_REASON}: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      suspended.push({ sessionId, reason: ADMISSION_RECLAIM_REASON });
    }
    return suspended;
  } finally {
    open = false;
    clearTimeout(timer);
  }
}

/**
 * Coalesce sweep triggers (spawn and idle edges, settled turns, the periodic
 * timer): while one sweep runs, further triggers collapse into a single rerun
 * after it. A trigger cannot simply be dropped: it may come after the running
 * sweep took its candidate list (a held session whose turn just settled), and
 * that session would otherwise wait for the next periodic tick. `run` must
 * not reject.
 */
export function coalesceSweepTriggers<S>(run: (source: S) => Promise<void>): (source: S) => void {
  let running = false;
  let rerun: { source: S } | undefined;
  const trigger = (source: S): void => {
    if (running) {
      rerun ??= { source };
      return;
    }
    running = true;
    void run(source).finally(() => {
      running = false;
      const next = rerun;
      rerun = undefined;
      if (next) trigger(next.source);
    });
  };
  return trigger;
}

/**
 * Run a cap/TTL sweep only after every already-admitted inbound turn has either
 * durably accepted its input or finished.  A worker spawn can put the bot over
 * cap while another handler is paused in sender/reaction setup, before that
 * handler has changed its screen status or dispatch ledger.  A synchronous
 * sweep could otherwise mistake that handler's worker for idle, suspend it,
 * and make the subsequent send fail before acceptance.
 *
 * Spawn/idle callbacks commonly run inside an admission, so the mutation gate
 * upgrades the current lease when possible. Otherwise acquisition is bounded:
 * a wedged admission skips this sweep instead of freezing every later turn for
 * the bot. The next idle/spawn callback retries.
 */
export function sweepIdleWorkersAfterTurnDrain(
  larkAppId: string,
  activeSessions: Map<string, DaemonSession>,
  opts: IdleWorkerSweepOptions = {},
): Promise<IdleWorkerSweepResult[]> {
  return tryWithBotTurnMutation(
    larkAppId,
    opts.mutationAcquireTimeoutMs ?? IDLE_WORKER_SWEEP_MUTATION_ACQUIRE_TIMEOUT_MS,
    () => sweepIdleWorkersAsync(activeSessions, opts),
  ).then(result => result.acquired ? result.value : []);
}

/**
 * Synchronous pre-fork capacity fence: returns true only when spawning one
 * worker for `excludeSessionId` stays within `maxLiveWorkers` right now
 * without relying on any further eviction (`cap <= 0`, session already owns a
 * live worker, or `liveCount < cap`).
 */
export function hasImmediateLiveWorkerSlot(
  activeSessions: Map<string, DaemonSession>,
  opts: Pick<LiveWorkerCapacityCheckOptions, 'maxLiveWorkers' | 'larkAppId' | 'excludeSessionId'> = {},
): boolean {
  const cap = opts.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
  if (cap <= 0) return true;
  const { liveCount, excludedHasLiveWorker } = countScopedUniqueLiveWorkers(
    activeSessions,
    opts.larkAppId,
    opts.excludeSessionId,
  );
  return excludedHasLiveWorker || liveCount < cap;
}

/**
 * Read-only capacity check for pre-launch admission (e.g. dispatch-launch
 * `prepare` and `reserve-root`). Returns true when one additional live worker
 * (on top of `reservedSlots` already promised to other in-flight launches) can
 * fit under `maxLiveWorkers` either directly or by safely suspending eligible
 * idle workers. Never suspends any session.
 */
export function hasCapacityForLiveWorker(
  activeSessions: Map<string, DaemonSession>,
  opts: LiveWorkerCapacityCheckOptions = {},
): boolean {
  const cap = opts.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
  if (cap <= 0) return true;
  const { liveCount, excludedHasLiveWorker, liveSessionIds } = countScopedUniqueLiveWorkers(
    activeSessions,
    opts.larkAppId,
    opts.excludeSessionId,
  );
  if (excludedHasLiveWorker) return true;
  let reservedSlots = Math.max(0, Math.floor(opts.reservedSlots ?? 0));
  if (opts.reservedSessionIds && opts.reservedSessionIds.length > 0) {
    const countedReserved = new Set<string>();
    for (const sid of opts.reservedSessionIds) {
      if (!sid || sid === opts.excludeSessionId || liveSessionIds.has(sid) || countedReserved.has(sid)) continue;
      countedReserved.add(sid);
      reservedSlots++;
    }
  }
  const needed = liveCount + reservedSlots + 1 - cap;
  if (needed <= 0) return true;
  const now = opts.now ?? Date.now();
  const candidates = liveCapReclaimCandidates(activeSessions, now, {
    larkAppId: opts.larkAppId,
    excludeSessionId: opts.excludeSessionId,
  });
  return candidates.length >= needed;
}

/**
 * Reclaim the oldest safely suspendable idle workers until live worker count
 * drops strictly below `maxLiveWorkers` (leaving at least one slot for an
 * imminent launch). Reuses the shared idle-sweeper safety guards and never
 * suspends any session if even suspending every eligible candidate could not
 * free enough slots to reach `< maxLiveWorkers`.
 */
export async function reclaimIdleWorkersForLiveCapAsync(
  activeSessions: Map<string, DaemonSession>,
  opts: ReclaimForLiveCapOptions = {},
  yieldBetweenCandidates: () => Promise<void> = yieldToEventLoop,
): Promise<ReclaimForLiveCapResult> {
  const readCap = () => opts.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
  const initialCap = readCap();
  if (initialCap <= 0) return { available: true, suspended: [] };

  const initialCount = countScopedUniqueLiveWorkers(activeSessions, opts.larkAppId, opts.excludeSessionId);
  if (initialCount.excludedHasLiveWorker || initialCount.liveCount < initialCap) {
    return { available: true, suspended: [] };
  }

  const initialNeeded = initialCount.liveCount - initialCap + 1;
  const initialNow = opts.now ?? Date.now();
  const candidates = liveCapReclaimCandidates(activeSessions, initialNow, {
    larkAppId: opts.larkAppId,
    excludeSessionId: opts.excludeSessionId,
  });

  if (candidates.length < initialNeeded) {
    return { available: false, suspended: [] };
  }

  const reason = opts.reason ?? 'live_worker_cap';
  const effectTimeoutMs = opts.mutationEffectTimeoutMs ?? LIVE_CAP_RECLAIM_EFFECT_TIMEOUT_MS;
  if (effectTimeoutMs <= 0) return { available: false, suspended: [] };

  const suspended: IdleWorkerSweepResult[] = [];
  let open = true;
  const deadline = performance.now() + effectTimeoutMs;
  const hasTime = () => open && performance.now() < deadline;
  let timer!: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<false>(resolve => {
    timer = setTimeout(() => {
      open = false;
      resolve(false);
    }, effectTimeoutMs);
    timer.unref?.();
  });

  try {
    for (let i = 0; i < candidates.length; i++) {
      const cap = readCap();
      if (cap <= 0) return { available: true, suspended };
      const currentCount = countScopedUniqueLiveWorkers(activeSessions, opts.larkAppId, opts.excludeSessionId);
      if (currentCount.excludedHasLiveWorker || currentCount.liveCount < cap) {
        return { available: true, suspended };
      }
      const remainingNeeded = currentCount.liveCount - cap + 1;
      if (candidates.length - i < remainingNeeded || !hasTime()) {
        return { available: false, suspended };
      }

      await yieldBetweenCandidates();
      if (!hasTime()) break;

      const capAfterYield = readCap();
      if (capAfterYield <= 0) return { available: true, suspended };
      const afterYieldCount = countScopedUniqueLiveWorkers(activeSessions, opts.larkAppId, opts.excludeSessionId);
      if (afterYieldCount.excludedHasLiveWorker || afterYieldCount.liveCount < capAfterYield) {
        return { available: true, suspended };
      }
      const remainingNeededAfterYield = afterYieldCount.liveCount - capAfterYield + 1;
      if (candidates.length - i < remainingNeededAfterYield) {
        return { available: false, suspended };
      }
      if (remainingNeededAfterYield > 1) {
        const recheckNow = opts.now ?? Date.now();
        let stillEligibleCount = 0;
        for (let j = i; j < candidates.length; j++) {
          const entry = candidates[j];
          if ((opts.larkAppId === undefined || entry.ds.larkAppId === opts.larkAppId)
            && (opts.excludeSessionId === undefined || entry.ds.session.sessionId !== opts.excludeSessionId)
            && stillOwnsLiveWorker(activeSessions, entry.target)
            && isUniqueLiveWorkerRepresentative(activeSessions, entry.target)
            && admissionReclaimBackendKey(entry.ds) === entry.backendKey
            && canReclaimIdleWorkerForLiveCap(entry.ds, entry.target.worker, recheckNow)) {
            stillEligibleCount++;
            if (stillEligibleCount >= remainingNeededAfterYield) break;
          }
        }
        if (stillEligibleCount < remainingNeededAfterYield) {
          return { available: false, suspended };
        }
      }

      const { target, ds, sessionId, backendKey } = candidates[i];
      let ownedAtEffect = false;
      const stillOwned = (operationId?: string) => {
        if (!hasTime()) return false;
        const liveCap = readCap();
        if (liveCap <= 0) return false;
        const liveNow = countScopedUniqueLiveWorkers(activeSessions, opts.larkAppId, opts.excludeSessionId);
        if (liveNow.excludedHasLiveWorker || liveNow.liveCount < liveCap) return false;
        const ok = (opts.larkAppId === undefined || ds.larkAppId === opts.larkAppId)
          && (opts.excludeSessionId === undefined || ds.session.sessionId !== opts.excludeSessionId)
          && stillOwnsLiveWorker(activeSessions, target)
          && isUniqueLiveWorkerRepresentative(activeSessions, target)
          && admissionReclaimBackendKey(ds) === backendKey
          && canReclaimIdleWorkerForLiveCap(ds, target.worker, opts.now ?? Date.now(), operationId)
          && hasTime();
        if (ok) ownedAtEffect = true;
        return ok;
      };

      try {
        const confirmed = await Promise.race([suspendWorkerAsync(ds, reason, stillOwned), timedOut]);
        if (!confirmed) {
          // Under durable primary mode, local teardown may have completed just
          // before the post-teardown flush timed out. Record it so callers can
          // still log and cancel generation-scoped arms.
          if (ownedAtEffect && ds.worker === null && ds.workerGeneration === target.generation) {
            suspended.push({ sessionId, reason, workerGeneration: target.generation });
          }
          continue;
        }
      } catch (error) {
        logger.error(
          `[idle-worker-sweeper] live-cap reclaim failed session=${sessionId} reason=${reason}: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      suspended.push({ sessionId, reason, workerGeneration: target.generation });
    }
  } finally {
    open = false;
    clearTimeout(timer);
  }

  const finalCap = readCap();
  if (finalCap <= 0) return { available: true, suspended };
  const finalCount = countScopedUniqueLiveWorkers(activeSessions, opts.larkAppId, opts.excludeSessionId);
  return {
    available: finalCount.excludedHasLiveWorker || finalCount.liveCount < finalCap,
    suspended,
  };
}

/**
 * Mutation-gated live-cap reclaim wrapper. Reentrant when already executing
 * inside `withBotTurnMutation(larkAppId)` (e.g. dispatch-launch `start`), and
 * safely drains active inbound admissions before reclaiming when called from
 * outside the mutation gate.
 */
export function reclaimIdleWorkersForLiveCapAfterTurnDrain(
  larkAppId: string,
  activeSessions: Map<string, DaemonSession>,
  opts: ReclaimForLiveCapOptions = {},
): Promise<ReclaimForLiveCapResult> {
  return tryWithBotTurnMutation(
    larkAppId,
    opts.mutationAcquireTimeoutMs ?? IDLE_WORKER_SWEEP_MUTATION_ACQUIRE_TIMEOUT_MS,
    () => reclaimIdleWorkersForLiveCapAsync(activeSessions, {
      get maxLiveWorkers() { return opts.maxLiveWorkers; },
      larkAppId,
      excludeSessionId: opts.excludeSessionId,
      reason: opts.reason,
      now: opts.now,
      mutationEffectTimeoutMs: opts.mutationEffectTimeoutMs,
      mutationAcquireTimeoutMs: opts.mutationAcquireTimeoutMs,
    }),
  ).then(result => result.acquired ? result.value : { available: false, suspended: [] });
}

/**
 * Admission-rescue counterpart of {@link sweepIdleWorkersAfterTurnDrain}: same
 * bounded mutation gate (forkWorker usually runs inside an admission, whose
 * lease is upgraded), reclaiming idle workers is skipped instead of blocking
 * when the gate cannot be acquired in time.
 */
export function reclaimIdleWorkersForAdmissionAfterTurnDrain(
  larkAppId: string,
  activeSessions: Map<string, DaemonSession>,
  opts: AsyncReclaimIdleWorkersOptions = {},
): Promise<IdleWorkerSweepResult[]> {
  return tryWithBotTurnMutation(
    larkAppId,
    opts.mutationAcquireTimeoutMs ?? IDLE_WORKER_SWEEP_MUTATION_ACQUIRE_TIMEOUT_MS,
    () => reclaimIdleWorkersForAdmissionAsync(activeSessions, { ...opts, larkAppId }),
  ).then(result => result.acquired ? result.value : []);
}
