import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationQueueStats,
  DurableCoordinationStore,
  DurableSessionRecord,
} from './durable-coordination.js';
import {
  aggregateReplicaCluster,
  createDurableReplicaPoolRegistry,
  durableReplicaControlKey,
  normalizeReplicaId,
  parseDurableReplicaControlState,
  selectTargetReplica,
  type AggregatedReplicaSnapshot,
  type DurableReplicaClusterSnapshot,
  type DurableReplicaNodeState,
} from './durable-replica-pool.js';
import { parseDurablePrimarySessionRecord } from './durable-session-primary.js';
import {
  DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT,
  evaluateDurableSessionCapacity,
  readDurableSessionRetentionStatus,
  type DurableSessionCapacitySnapshot,
} from './durable-session-retention.js';
import {
  readDurableQueueRetentionStatus,
  type DurableQueueRetentionStatus,
} from './durable-queue-retention.js';
import {
  DURABLE_SCHEDULE_FIRE_GC_LEASE_KEY,
  DURABLE_SCHEDULE_FIRE_PREFIX,
  DURABLE_SCHEDULE_UNADMITTED_TIMEOUT_DEFAULT_MS,
  durableScheduleFireKey,
  parseDurableScheduleFireRecord,
  type DurableScheduleFireRecord,
} from './durable-schedule-coordinator.js';

export const CLUSTER_READINESS_CACHE_TTL_DEFAULT_MS = 2_000;
export const CLUSTER_READINESS_ERROR_CACHE_TTL_MAX_MS = 1_000;
export const CLUSTER_READINESS_PROBE_TIMEOUT_DEFAULT_MS = 1_500;
export const CLUSTER_OBSERVABILITY_TIMEOUT_DEFAULT_MS = 10_000;
export const CLUSTER_SESSIONS_PAGE_LIMIT_DEFAULT = 250;
export const CLUSTER_SESSIONS_MAX_PAGES_DEFAULT = 64;
export const CLUSTER_SCHEDULES_PAGE_LIMIT_DEFAULT = 250;
export const CLUSTER_SCHEDULES_MAX_PAGES_DEFAULT = 32;
export const CLUSTER_RECENT_SCHEDULE_CLAIMS_DEFAULT = 20;
export const CLUSTER_PROMETHEUS_MAX_SERIES_PER_FAMILY = 200;
export const CLUSTER_OBSERVABILITY_MAX_PAGES_LIMIT = 1_000;
export const CLUSTER_QUEUES_WARNING_LAG_MS = 60_000;
export const CLUSTER_QUEUES_CRITICAL_LAG_MS = 300_000;
export const CLUSTER_QUEUES_CRITICAL_OUTBOX_AMBIGUOUS = 10;
export const CLUSTER_QUEUES_CRITICAL_CONTROL_AMBIGUOUS = 5;

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const MAX_SAFE_TIMER_MS = 2_147_483_647;
const MAX_ALLOWED_PAGES = CLUSTER_OBSERVABILITY_MAX_PAGES_LIMIT;
const STRICT_LOWER_ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const STRICT_UPPER_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,31}$/;
const SENSITIVE_ERROR_CODE_RE =
  /^(?:gh[pousr]_|github_pat_|(?:sk|rk)_|bmx_tok_|glpat|xox[baprs]|akia|asia)|(?:secret|password|passwd|token|apikey|api_key|access_key|private_key|credential|cookie|bearer|authorization)|(?:^|_)(?:pwd|basic)(?:$|_)/i;

export type ClusterCoordinationMode = 'disabled' | 'shadow' | 'primary';
export type ReplicaReadinessStatus = 'serving' | 'draining' | 'shutting_down' | 'unavailable';

export interface ReplicaReadinessSnapshot {
  ready: boolean;
  mode: ClusterCoordinationMode;
  status: ReplicaReadinessStatus;
}

export interface ReplicaReadinessProbe {
  check(): Promise<ReplicaReadinessSnapshot>;
  invalidate(): void;
}

export interface ClusterAggregateResources {
  onlineReplicas: number;
  reportingCpuReplicas: number;
  avgCpuPercent?: number;
  maxCpuPercent?: number;
  reportingMemoryReplicas: number;
  totalMemoryUsedBytes?: number;
  totalMemoryLimitBytes?: number;
  memoryUtilizationRatio?: number;
}

export interface ClusterAppSessionCount {
  larkAppId: string;
  total: number;
  active: number;
  closed: number;
}

export interface ClusterDurableSessionsSummary {
  supported: boolean;
  total: number;
  active: number;
  closed: number;
  quarantined: number;
  byApp: ClusterAppSessionCount[];
  truncated: boolean;
  /** Physical row count across active + closed + residualShadow + quarantined (cluster-wide unfiltered scans). */
  totalRows?: number;
  /** Residual `botmux.session.shadow` rows still present in `durable_sessions`. */
  residualShadow?: number;
  /** Oldest row `updatedAt` (Unix ms) observed in `durable_sessions`. */
  oldestUpdatedAt?: number;
  /** Oldest closed canonical session `closedAt` (Unix ms) observed. */
  oldestClosedAt?: number;
  /** Capacity utilization and high-water alert against the provider row limit (unfiltered cluster scans). */
  capacity?: DurableSessionCapacitySnapshot;
  /** Persisted telemetry from the latest cluster-wide durable_sessions retention GC sweep. */
  retentionGc?: {
    supported: boolean;
    lastSweepAt?: number;
    lastDeleted?: number;
    lastErrors?: number;
    growthRowsPerHour?: number;
  };
}

/**
 * Lifecycle-aware state of a schedule fire record aligned with coordinator
 * admission/claim/GC semantics:
 * - `live_fence`: active deduplication fence blocking peer claims (unsettled
 *   lifecycle records remain `live_fence` even past `expiresAt`, matching GC).
 * - `reclaimable`: released-open until-done closing run or timed-out unadmitted
 *   lifecycle claim that a healthy peer may immediately overwrite via CAS.
 * - `settled_retained`: settled occurrence kept within retention window for
 *   observation/audit (not an active in-flight fence).
 * - `gc_eligible`: past retention window and eligible for GC removal.
 */
export type ClusterScheduleClaimState =
  | 'live_fence'
  | 'reclaimable'
  | 'settled_retained'
  | 'gc_eligible';

export interface ClusterScheduleClaimView {
  larkAppId: string;
  taskId: string;
  occurrenceKey: string;
  ownerReplicaId: string;
  runId: string;
  claimedAt: number;
  expiresAt: number;
  state: ClusterScheduleClaimState;
  gcEligible: boolean;
  plannedNextRunAt?: string;
  admittedAt?: number;
  settlementOutcome?: 'ok' | 'error' | 'skipped';
  settledAt?: number;
}

export interface ClusterScheduleReplicaSummary {
  replicaId: string;
  liveFenceClaims: number;
  lastClaimedAt: number;
}

export interface ClusterScheduleAppSummary {
  larkAppId: string;
  liveFenceClaims: number;
}

export interface ClusterScheduleClaimsSummary {
  supported: boolean;
  liveFenceClaims: number;
  settledRetainedClaims: number;
  reclaimableClaims: number;
  gcEligibleClaims: number;
  quarantined: number;
  byReplica: ClusterScheduleReplicaSummary[];
  byApp: ClusterScheduleAppSummary[];
  recentClaims: ClusterScheduleClaimView[];
  truncated: boolean;
}

export type ClusterQueuesAlertLevel = 'ok' | 'warning' | 'critical';

export interface ClusterDurableQueuesSummary {
  supported: boolean;
  sampledAt?: number;
  alertLevel: ClusterQueuesAlertLevel;
  inbox: {
    queued: number;
    claimed: number;
    expiredClaims: number;
    completed: number;
    oldestQueuedAt?: number;
    oldestQueuedAgeMs?: number;
  };
  outbox: {
    pending: number;
    reserved: number;
    attempting: number;
    ambiguous: number;
    delivered: number;
    oldestPendingAt?: number;
    oldestPendingAgeMs?: number;
    oldestAmbiguousAt?: number;
    oldestAmbiguousAgeMs?: number;
    expiredReserved: number;
    expiredAttempting: number;
    oldestExpiredAttemptingAt?: number;
    oldestExpiredAttemptingAgeMs?: number;
  };
  controlOperations: {
    pending: number;
    attempting: number;
    ambiguous: number;
    completed: number;
    oldestAmbiguousAt?: number;
    oldestAmbiguousAgeMs?: number;
  };
  /** Persisted telemetry from the latest cluster-wide terminal queue retention GC sweep. */
  retentionGc?: DurableQueueRetentionStatus;
}

export interface ClusterDegradedSection {
  section: 'replicas' | 'sessions' | 'schedules' | 'queues';
  error: string;
  reason?: 'failed' | 'truncated';
}

export type ClusterObservabilityScope =
  | { kind: 'cluster' }
  | { kind: 'app'; larkAppId: string };

export interface ClusterObservabilityOverview {
  observedAt: number;
  coordinationMode: ClusterCoordinationMode;
  localReplicaId: string;
  scope: ClusterObservabilityScope;
  /** Null when the replicas section failed: JSON consumers must not read synthesized zeros as an empty cluster. */
  replicas: DurableReplicaClusterSnapshot | null;
  /** Null together with `replicas` when the replicas section failed. */
  resources: ClusterAggregateResources | null;
  sessions: ClusterDurableSessionsSummary;
  schedules: ClusterScheduleClaimsSummary;
  /** Cluster-wide inbox/outbox/control-operation backlog and ambiguity summary (unfiltered cluster scans). */
  queues?: ClusterDurableQueuesSummary;
  degradedSections: ClusterDegradedSection[];
}

export interface ClusterScheduleClaimsListResult {
  observedAt: number;
  supported: boolean;
  claims: ClusterScheduleClaimView[];
  totalMatched: number;
  quarantinedCount: number;
  truncated: boolean;
}

export interface ClusterLocalFallbackInput {
  localReplicaId: string;
  /** Static tag or lazy reader; resolved only when the local snapshot is built. */
  versionTag?: string | (() => string);
  startedAt: number;
  listLocalBots(): Array<{
    larkAppId: string;
    activeSessions: number;
    activeTurns: number;
  }>;
  listLocalSessions?(): Array<{
    larkAppId?: string;
    status?: string;
  }>;
  sampleHostMetrics?(): {
    cpuPercent?: number;
    memoryUsedBytes?: number;
    memoryLimitBytes?: number;
  };
}

export function validateObservabilitySegment(value: string, name: string): string {
  if (typeof value !== 'string') {
    throw new Error(`invalid_${name}`);
  }
  const trimmed = value.trim();
  if (!trimmed || !SAFE_SEGMENT_RE.test(trimmed) || trimmed.includes('::')) {
    throw new Error(`invalid_${name}`);
  }
  return trimmed;
}

function validatePaginationBounds(pageLimit: number, maxPages: number): void {
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000) {
    throw new Error('pageLimit must be an integer between 1 and 1000');
  }
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > MAX_ALLOWED_PAGES) {
    throw new Error(`maxPages must be an integer between 1 and ${MAX_ALLOWED_PAGES}`);
  }
}

export function redactObservabilityDiagnostic(text: string, maxLen = 240): string {
  const limit = Number.isSafeInteger(maxLen) && maxLen > 0 ? maxLen : 240;
  const raw = (typeof text === 'string' ? text : String(text ?? '')).slice(0, Math.max(limit * 8, 4_096));
  let sanitized = raw
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

  // Redact URL userinfo credentials (e.g. postgres://user:pass@host/db).
  sanitized = sanitized.replace(
    /([a-z][a-z0-9+.-]{0,24}:\/\/)([^/\s?#]+)@/gi,
    '$1[REDACTED]@',
  );
  // Truncation can cut before the userinfo '@' terminator; fail closed to end.
  sanitized = sanitized.replace(
    /([a-z][a-z0-9+.-]{0,24}:\/\/)[^/\s?#]+$/gi,
    '$1[REDACTED]',
  );

  // Digest carries several credential parameters; consume the complete
  // comma/semicolon-separated parameter list instead of only the first value.
  sanitized = sanitized.replace(
    /\b(authorization\s{0,8}[:=]\s{0,8}digest\s+)(?:[A-Za-z0-9_*-]+\s*=\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*|'(?:\\.|[^'\\])*|[^\s,;]+)\s*(?:[,;]\s*[A-Za-z0-9_*-]+\s*=\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*|'(?:\\.|[^'\\])*|[^\s,;]+)\s*)*)?/gi,
    '$1[REDACTED]',
  );

  // Redact Authorization headers and standalone Bearer/Basic credentials.
  sanitized = sanitized.replace(
    /\b(authorization\s{0,8}[:=]\s{0,8})(?:(?:bearer|basic|token|digest)\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*|'(?:\\.|[^'\\])*|[^\s,;]+)/gi,
    '$1[REDACTED]',
  );
  sanitized = sanitized.replace(
    /\b(bearer|basic)\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*|'(?:\\.|[^'\\])*|[^\s,;]+)/gi,
    '$1 [REDACTED]',
  );

  // Redact common secret key-value pairs in errors, query strings, or JSON snippets.
  sanitized = sanitized.replace(
    /\b([a-z0-9_-]{0,32}(?:password|passwd|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential|cookie|auth[-_]?key|session[-_]?key|dsn|connection[-_]?string|response|nonce|cnonce|signature)[a-z0-9_-]{0,32})(["']?\s{0,8}[:=]\s{0,8})(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\&;}\]])*|'(?:\\.|[^'\\&;}\]])*|[^\s,&;}\]]+)/gi,
    '$1$2[REDACTED]',
  );

  // Redact well-known high-risk token prefixes and JWTs.
  sanitized = sanitized.replace(
    /(?<![A-Za-z0-9_])(?:(?:sk|rk)_[A-Za-z0-9_-]{3,}|sk-[A-Za-z0-9_-]{3,}|bmx_tok_[A-Za-z0-9_-]{3,}|gh[pousr]_[A-Za-z0-9_]{3,}|github_pat_[A-Za-z0-9_]{3,}|glpat-[A-Za-z0-9_-]{3,}|xox[baprs]-[A-Za-z0-9_-]{3,}|(?:AKIA|ASIA)[A-Z0-9]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g,
    '[REDACTED]',
  );

  sanitized = sanitized.trim();
  if (sanitized.length > limit) {
    return limit > 3 ? `${sanitized.slice(0, limit - 3)}...` : sanitized.slice(0, limit);
  }
  return sanitized;
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ kind: 'resolved'; value: T } | { kind: 'timed_out' }> {
  if (timeoutMs <= 0) {
    promise.catch(() => undefined);
    return Promise.resolve({ kind: 'timed_out' });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'timed_out' });
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: 'resolved', value });
      },
      error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function createAbortError(code: 'observability_aborted' | 'observability_timeout'): Error {
  return new Error(code);
}

function createBoundedAbortScope(options?: {
  signal?: AbortSignal;
  timeoutMs?: number;
}): {
  signal: AbortSignal;
  timedOut: () => boolean;
  dispose: () => void;
} {
  const timeoutMs = options?.timeoutMs;
  if (timeoutMs !== undefined) {
    if (
      typeof timeoutMs !== 'number'
      || !Number.isSafeInteger(timeoutMs)
      || timeoutMs < 0
      || timeoutMs > MAX_SAFE_TIMER_MS
    ) {
      throw new Error('invalid_timeoutMs');
    }
  }

  const controller = new AbortController();
  let didTimeout = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    if (!controller.signal.aborted) controller.abort(createAbortError('observability_aborted'));
  };

  if (options?.signal) {
    if (options.signal.aborted) {
      controller.abort(createAbortError('observability_aborted'));
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (timeoutMs !== undefined && !controller.signal.aborted) {
    if (timeoutMs === 0) {
      didTimeout = true;
      controller.abort(createAbortError('observability_timeout'));
    } else {
      timer = setTimeout(() => {
        didTimeout = true;
        if (!controller.signal.aborted) controller.abort(createAbortError('observability_timeout'));
      }, timeoutMs);
      timer.unref?.();
    }
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    dispose: () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

function abortReasonError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return createAbortError('observability_aborted');
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortReasonError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      promise.catch(() => undefined);
      reject(abortReasonError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function invokeWithSignal<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortReasonError(signal));
  let promise: Promise<T>;
  try {
    promise = Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
  return raceWithSignal(promise, signal);
}

function sanitizeSectionError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  if (
    (STRICT_LOWER_ERROR_CODE_RE.test(raw) || STRICT_UPPER_ERROR_CODE_RE.test(raw))
    && !SENSITIVE_ERROR_CODE_RE.test(raw)
  ) {
    return raw;
  }
  return fallback;
}

/**
 * Classify a parsed schedule fire record consistently with both coordinator
 * claim/reclaim rules and GC retention rules.
 */
export function classifyScheduleFireClaim(
  record: DurableScheduleFireRecord,
  now: number,
  unadmittedTimeoutMs: number = DURABLE_SCHEDULE_UNADMITTED_TIMEOUT_DEFAULT_MS,
): { state: ClusterScheduleClaimState; gcEligible: boolean } {
  if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) {
    throw new Error('now must be a non-negative finite number');
  }
  if (
    typeof unadmittedTimeoutMs !== 'number'
    || !Number.isSafeInteger(unadmittedTimeoutMs)
    || unadmittedTimeoutMs < 1
  ) {
    throw new Error('unadmittedTimeoutMs must be a positive safe integer');
  }
  if (
    typeof record.claimedAt !== 'number'
    || !Number.isFinite(record.claimedAt)
    || typeof record.expiresAt !== 'number'
    || !Number.isFinite(record.expiresAt)
  ) {
    throw new Error('schedule claim timestamps must be finite numbers');
  }

  const pastRetention = record.expiresAt <= now;

  // Unsettled lifecycle record: GC explicitly preserves it as a live coordination
  // fence even past `expiresAt` (only settlement makes it GC-eligible). However,
  // an unadmitted lifecycle claim past `unadmittedTimeoutMs` is reclaimable by a peer.
  if (record.lifecycle && !record.settlement) {
    if (!record.admittedAt && now - record.claimedAt >= unadmittedTimeoutMs) {
      return { state: 'reclaimable', gcEligible: false };
    }
    return { state: 'live_fence', gcEligible: false };
  }

  // Settled record: check released-open until-done closing run (no finalRetryAt)
  // which peers may immediately reclaim, vs normal settled retention history.
  if (record.settlement) {
    if (pastRetention) {
      return { state: 'gc_eligible', gcEligible: true };
    }
    const releasedOpenUntilDone = record.settlement.untilDone?.status === 'open'
      && !record.settlement.untilDone.finalRetryAt;
    return {
      state: releasedOpenUntilDone ? 'reclaimable' : 'settled_retained',
      gcEligible: false,
    };
  }

  // Ordinary non-lifecycle claim (cron/interval/once): active dedup fence until retention expiry.
  if (pastRetention) {
    return { state: 'gc_eligible', gcEligible: true };
  }
  return { state: 'live_fence', gcEligible: false };
}

/**
 * Drain-aware, fail-closed readiness probe suitable for unauthenticated load-balancer
 * and orchestrator readiness checks (`GET/HEAD /__ready`).
 *
 * - Immediately returns `shutting_down` when graceful shutdown has started (bypassing cache).
 * - Deduplicates concurrent probes via single-flight and caches briefly to prevent DB stampedes.
 * - Fails closed (`unavailable`, HTTP 503) on store errors, probe timeouts, or corrupt control state.
 */
export function createReplicaReadinessProbe(input: {
  coordinationMode: ClusterCoordinationMode;
  replicaId: string;
  store?: Pick<DurableCoordinationStore, 'readAuxiliaryState'>;
  isShuttingDown: () => boolean;
  cacheTtlMs?: number;
  probeTimeoutMs?: number;
  now?: () => number;
  onWarn?(message: string): void;
}): ReplicaReadinessProbe {
  const normalizedReplicaId = normalizeReplicaId(input.replicaId);
  const controlKey = durableReplicaControlKey(normalizedReplicaId);
  const now = input.now ?? Date.now;
  const cacheTtlMs = input.cacheTtlMs ?? CLUSTER_READINESS_CACHE_TTL_DEFAULT_MS;
  const probeTimeoutMs = input.probeTimeoutMs ?? CLUSTER_READINESS_PROBE_TIMEOUT_DEFAULT_MS;
  if (!Number.isSafeInteger(cacheTtlMs) || cacheTtlMs < 0) {
    throw new Error('cacheTtlMs must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(probeTimeoutMs) || probeTimeoutMs < 1 || probeTimeoutMs > MAX_SAFE_TIMER_MS) {
    throw new Error(`probeTimeoutMs must be a safe integer between 1 and ${MAX_SAFE_TIMER_MS}`);
  }

  let generation = 0;
  let cached: { snapshot: ReplicaReadinessSnapshot; cachedAt: number; expiresAt: number } | undefined;
  let inFlight: Promise<ReplicaReadinessSnapshot> | undefined;

  async function probeStore(): Promise<ReplicaReadinessSnapshot> {
    if (!input.store) {
      return { ready: false, mode: 'primary', status: 'unavailable' };
    }
    try {
      const raced = await raceWithTimeout(input.store.readAuxiliaryState(controlKey), probeTimeoutMs);
      if (raced.kind === 'timed_out') {
        input.onWarn?.(
          redactObservabilityDiagnostic(
            `readiness probe timed out after ${probeTimeoutMs}ms for ${normalizedReplicaId}`,
          ),
        );
        return { ready: false, mode: 'primary', status: 'unavailable' };
      }
      const record = raced.value;
      if (!record) {
        return { ready: true, mode: 'primary', status: 'serving' };
      }
      const control = parseDurableReplicaControlState(record.value, { replicaId: normalizedReplicaId });
      return control.mode === 'draining'
        ? { ready: false, mode: 'primary', status: 'draining' }
        : { ready: true, mode: 'primary', status: 'serving' };
    } catch (error) {
      input.onWarn?.(
        redactObservabilityDiagnostic(
          `readiness probe failed for ${normalizedReplicaId}: `
          + `${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return { ready: false, mode: 'primary', status: 'unavailable' };
    }
  }

  return {
    async check(): Promise<ReplicaReadinessSnapshot> {
      if (input.isShuttingDown()) {
        return { ready: false, mode: input.coordinationMode, status: 'shutting_down' };
      }
      if (input.coordinationMode !== 'primary') {
        return { ready: true, mode: input.coordinationMode, status: 'serving' };
      }
      const ts = now();
      if (cached && ts >= cached.cachedAt && ts < cached.expiresAt) {
        return cached.snapshot;
      }
      let task = inFlight;
      if (!task) {
        const gen = generation;
        task = probeStore().then(snapshot => {
          if (gen === generation && !input.isShuttingDown()) {
            const ttl = snapshot.status === 'unavailable'
              ? Math.min(cacheTtlMs, CLUSTER_READINESS_ERROR_CACHE_TTL_MAX_MS)
              : cacheTtlMs;
            if (ttl > 0) {
              const cachedAt = now();
              cached = { snapshot, cachedAt, expiresAt: cachedAt + ttl };
            }
          }
          return snapshot;
        }).finally(() => {
          if (inFlight === task) inFlight = undefined;
        });
        inFlight = task;
      }
      const result = await task;
      if (input.isShuttingDown()) {
        return { ready: false, mode: input.coordinationMode, status: 'shutting_down' };
      }
      return result;
    },
    invalidate(): void {
      generation += 1;
      cached = undefined;
      inFlight = undefined;
    },
  };
}

/**
 * Aggregate CPU and memory telemetry across online replicas.
 * Memory limit and utilization ratio are emitted only when every memory-reporting
 * online replica carries a positive memory limit, avoiding mixed-denominator ratios.
 */
export function aggregateClusterResources(
  replicas: readonly AggregatedReplicaSnapshot[],
): ClusterAggregateResources {
  const online = replicas.filter(r => r.liveness === 'online');
  let reportingCpuReplicas = 0;
  let cpuSum = 0;
  let maxCpu = 0;

  let reportingMemoryReplicas = 0;
  let memoryUsedSum = 0;
  let memoryLimitSum = 0;
  let allMemoryBounded = true;

  for (const r of online) {
    if (typeof r.cpuPercent === 'number' && Number.isFinite(r.cpuPercent) && r.cpuPercent >= 0) {
      reportingCpuReplicas += 1;
      cpuSum += r.cpuPercent;
      if (r.cpuPercent > maxCpu) maxCpu = r.cpuPercent;
    }
    if (typeof r.memoryUsedBytes === 'number' && Number.isFinite(r.memoryUsedBytes) && r.memoryUsedBytes >= 0) {
      reportingMemoryReplicas += 1;
      memoryUsedSum += r.memoryUsedBytes;
      if (typeof r.memoryLimitBytes === 'number' && Number.isFinite(r.memoryLimitBytes) && r.memoryLimitBytes > 0) {
        memoryLimitSum += r.memoryLimitBytes;
      } else {
        allMemoryBounded = false;
      }
    }
  }

  return {
    onlineReplicas: online.length,
    reportingCpuReplicas,
    ...(reportingCpuReplicas > 0
      ? {
          avgCpuPercent: Number((cpuSum / reportingCpuReplicas).toFixed(2)),
          maxCpuPercent: Number(maxCpu.toFixed(2)),
        }
      : {}),
    reportingMemoryReplicas,
    ...(reportingMemoryReplicas > 0 ? { totalMemoryUsedBytes: memoryUsedSum } : {}),
    ...(reportingMemoryReplicas > 0 && allMemoryBounded && memoryLimitSum > 0
      ? {
          totalMemoryLimitBytes: memoryLimitSum,
          memoryUtilizationRatio: Number((memoryUsedSum / memoryLimitSum).toFixed(4)),
        }
      : {}),
  };
}

/**
 * Narrow a cluster replica snapshot to a single `larkAppId` so that replica rows,
 * capacity/workload totals, and `recommendedTarget` all share the exact same app scope
 * as the app-filtered sessions and schedules sections.
 */
export function scopeReplicaClusterToApp(
  snapshot: DurableReplicaClusterSnapshot,
  larkAppId: string,
): DurableReplicaClusterSnapshot {
  const scopedReplicas: AggregatedReplicaSnapshot[] = [];

  for (const replica of snapshot.replicas) {
    const bot = replica.bots.find(b => b.larkAppId === larkAppId);
    if (!bot) continue;
    const online = bot.liveness === 'online';
    const liveness: 'online' | 'offline' = online ? 'online' : 'offline';
    const activeSessions = online ? bot.activeSessions : 0;
    const activeTurns = online ? bot.activeTurns : 0;
    const maxSessions = online ? bot.maxSessions : undefined;
    const utilizationRatio = maxSessions !== undefined && maxSessions > 0
      ? Number((activeSessions / maxSessions).toFixed(4))
      : undefined;
    // The aggregated snapshot's effectiveStatus folds in replica-wide signals the
    // matched bot row does not carry: the control mode and the HOST heartbeat
    // draining status (a host-only drain has no control record and no draining bot).
    // Recomputing from desiredMode + the matched bot alone would drop that signal and
    // invert recommendedTarget onto a draining replica. Treat any replica-wide drain
    // as draining for this app scope (conservative placement exclusion).
    const replicaWideDraining = replica.desiredMode === 'draining'
      || replica.effectiveStatus === 'draining';
    const effectiveStatus = !online
      ? 'offline'
      : (replicaWideDraining || bot.status === 'draining')
        ? 'draining'
        : 'serving';
    const drainConfirmed = replica.desiredMode === 'draining' && (
      !online || (bot.status === 'draining' && bot.appliedControlGeneration >= replica.controlGeneration)
    );
    const drained = replica.desiredMode === 'draining' && drainConfirmed && activeTurns === 0 && activeSessions === 0;
    const claimPausedReasons = online && bot.claimPausedReason !== 'none' ? [bot.claimPausedReason] : [];

    scopedReplicas.push({
      replicaId: replica.replicaId,
      liveness,
      effectiveStatus,
      desiredMode: replica.desiredMode,
      controlGeneration: replica.controlGeneration,
      drainConfirmed,
      drained,
      claimPausedReasons,
      activeSessions,
      activeTurns,
      ...(maxSessions !== undefined ? { maxSessions } : {}),
      ...(utilizationRatio !== undefined ? { utilizationRatio } : {}),
      ...(replica.cpuPercent !== undefined ? { cpuPercent: replica.cpuPercent } : {}),
      ...(replica.memoryUsedBytes !== undefined ? { memoryUsedBytes: replica.memoryUsedBytes } : {}),
      ...(replica.memoryLimitBytes !== undefined ? { memoryLimitBytes: replica.memoryLimitBytes } : {}),
      ...(replica.versionTag !== undefined ? { versionTag: replica.versionTag } : {}),
      ...(replica.startedAt !== undefined ? { startedAt: replica.startedAt } : {}),
      lastHeartbeatAt: bot.heartbeatAt,
      expiresAt: bot.expiresAt,
      bots: [bot],
      ...(replica.control ? { control: replica.control } : {}),
    });
  }

  let online = 0;
  let serving = 0;
  let draining = 0;
  let drainedCount = 0;
  let offline = 0;
  let totalActiveSessions = 0;
  let totalActiveTurns = 0;
  let boundedCapacityKnown = scopedReplicas.some(r => r.liveness === 'online');
  let totalMaxSessions = 0;

  for (const r of scopedReplicas) {
    if (r.liveness === 'online') {
      online += 1;
      totalActiveSessions += r.activeSessions;
      totalActiveTurns += r.activeTurns;
      if (r.maxSessions === undefined) {
        boundedCapacityKnown = false;
      } else {
        totalMaxSessions += r.maxSessions;
      }
    } else {
      offline += 1;
    }
    if (r.effectiveStatus === 'serving') serving += 1;
    else if (r.effectiveStatus === 'draining') draining += 1;
    if (r.drained) drainedCount += 1;
  }

  const target = selectTargetReplica(scopedReplicas, { larkAppId });
  return {
    observedAt: snapshot.observedAt,
    replicas: scopedReplicas,
    summary: {
      total: scopedReplicas.length,
      online,
      serving,
      draining,
      drained: drainedCount,
      offline,
      totalActiveSessions,
      totalActiveTurns,
      ...(boundedCapacityKnown && totalMaxSessions > 0 ? { totalMaxSessions } : {}),
    },
    ...(target ? { recommendedTarget: target.replicaId } : {}),
    quarantinedCount: snapshot.quarantinedCount,
  };
}

function buildLocalReplicaSnapshot(
  localFallback: ClusterLocalFallbackInput,
  now: number,
  botAppIdFilter?: string,
): DurableReplicaClusterSnapshot {
  const host = localFallback.sampleHostMetrics?.();
  const versionTag = typeof localFallback.versionTag === 'function'
    ? localFallback.versionTag()
    : localFallback.versionTag;
  const nodes: DurableReplicaNodeState[] = localFallback.listLocalBots().map(bot => ({
    version: 1,
    type: 'botmux.replica-pool.node',
    replicaId: localFallback.localReplicaId,
    component: 'bot',
    larkAppId: bot.larkAppId,
    status: 'serving',
    claimPausedReason: 'none',
    activeSessions: bot.activeSessions,
    activeTurns: bot.activeTurns,
    ...(versionTag ? { versionTag } : {}),
    startedAt: localFallback.startedAt,
    heartbeatAt: now,
    expiresAt: now + 60_000,
    appliedControlGeneration: 0,
  }));
  nodes.push({
    version: 1,
    type: 'botmux.replica-pool.node',
    replicaId: localFallback.localReplicaId,
    component: 'host',
    status: 'serving',
    claimPausedReason: 'none',
    activeSessions: 0,
    activeTurns: 0,
    ...(host?.cpuPercent !== undefined ? { cpuPercent: host.cpuPercent } : {}),
    ...(host?.memoryUsedBytes !== undefined ? { memoryUsedBytes: host.memoryUsedBytes } : {}),
    ...(host?.memoryLimitBytes !== undefined ? { memoryLimitBytes: host.memoryLimitBytes } : {}),
    ...(versionTag ? { versionTag } : {}),
    startedAt: localFallback.startedAt,
    heartbeatAt: now,
    expiresAt: now + 60_000,
    appliedControlGeneration: 0,
  });
  const base = aggregateReplicaCluster({
    nodes,
    controls: [],
    now,
    ...(botAppIdFilter ? { botAppIdFilter } : {}),
  });
  return botAppIdFilter ? scopeReplicaClusterToApp(base, botAppIdFilter) : base;
}

function summarizeLocalSessions(
  rows: ReadonlyArray<{ larkAppId?: string; status?: string }> | undefined,
  larkAppIdFilter?: string,
): ClusterDurableSessionsSummary {
  if (!rows) {
    return { supported: false, total: 0, active: 0, closed: 0, quarantined: 0, byApp: [], truncated: false };
  }
  let total = 0;
  let active = 0;
  let closed = 0;
  const byApp = new Map<string, ClusterAppSessionCount>();
  for (const row of rows) {
    const appId = typeof row.larkAppId === 'string' && row.larkAppId.trim() ? row.larkAppId.trim() : 'unknown';
    if (larkAppIdFilter && appId !== larkAppIdFilter) continue;
    const isClosed = row.status === 'closed';
    total += 1;
    if (isClosed) closed += 1;
    else active += 1;
    let bucket = byApp.get(appId);
    if (!bucket) {
      bucket = { larkAppId: appId, total: 0, active: 0, closed: 0 };
      byApp.set(appId, bucket);
    }
    bucket.total += 1;
    if (isClosed) bucket.closed += 1;
    else bucket.active += 1;
  }
  return {
    supported: true,
    total,
    active,
    closed,
    quarantined: 0,
    byApp: [...byApp.values()].sort((a, b) => a.larkAppId.localeCompare(b.larkAppId)),
    truncated: false,
  };
}

export async function summarizeDurableSessions(
  store: Pick<DurableCoordinationStore, 'listSessions'> & Partial<Pick<DurableCoordinationStore, 'readAuxiliaryState' | 'deleteSession' | 'readStoreTime'>>,
  options?: {
    larkAppId?: string;
    pageLimit?: number;
    maxPages?: number;
    capacityLimit?: number;
    signal?: AbortSignal;
  },
): Promise<ClusterDurableSessionsSummary> {
  if (!store.listSessions) {
    return { supported: false, total: 0, active: 0, closed: 0, quarantined: 0, byApp: [], truncated: false };
  }
  const pageLimit = options?.pageLimit ?? CLUSTER_SESSIONS_PAGE_LIMIT_DEFAULT;
  const maxPages = options?.maxPages ?? CLUSTER_SESSIONS_MAX_PAGES_DEFAULT;
  validatePaginationBounds(pageLimit, maxPages);
  const appFilter = options?.larkAppId ? validateObservabilitySegment(options.larkAppId, 'larkAppId') : undefined;
  const signal = options?.signal;

  let total = 0;
  let active = 0;
  let closed = 0;
  let residualShadow = 0;
  let quarantined = 0;
  let oldestUpdatedAt: number | undefined;
  let oldestClosedAt: number | undefined;
  let truncated = false;
  const byApp = new Map<string, ClusterAppSessionCount>();
  let afterSessionKey: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    if (signal?.aborted) throw abortReasonError(signal);
    const listed = await raceWithSignal(
      store.listSessions({
        limit: pageLimit,
        omitHistory: true,
        ...(appFilter ? { larkAppId: appFilter } : {}),
        ...(afterSessionKey === undefined ? {} : { afterSessionKey }),
      }),
      signal,
    );
    if (listed.nextSessionKey !== undefined && afterSessionKey !== undefined
        && Buffer.compare(Buffer.from(listed.nextSessionKey), Buffer.from(afterSessionKey)) <= 0) {
      throw new Error('durable_session_cursor_not_advancing');
    }
    for (const rec of listed.records as DurableSessionRecord[]) {
      if (
        !appFilter
        && typeof rec.updatedAt === 'number'
        && Number.isSafeInteger(rec.updatedAt)
        && rec.updatedAt >= 0
        && (oldestUpdatedAt === undefined || rec.updatedAt < oldestUpdatedAt)
      ) {
        oldestUpdatedAt = rec.updatedAt;
      }
      const rawVal = rec.value && typeof rec.value === 'object' && !Array.isArray(rec.value)
        ? rec.value as Record<string, unknown>
        : undefined;
      if (!rawVal) {
        quarantined += 1;
        continue;
      }
      // Shadow projections left at the same key before switching to primary mode
      // count as no canonical primary session per durable-session-primary contract,
      // but still occupy physical rows toward the provider row cap.
      if (rawVal.type === 'botmux.session.shadow') {
        if (!appFilter) {
          residualShadow += 1;
        }
        continue;
      }
      if (rawVal.type !== 'botmux.session.primary') {
        quarantined += 1;
        continue;
      }
      let session: ReturnType<typeof parseDurablePrimarySessionRecord>['session'];
      try {
        session = parseDurablePrimarySessionRecord(rec).session;
      } catch {
        quarantined += 1;
        continue;
      }
      const larkAppId = session.larkAppId?.trim();
      const status = session.status;
      if ((status !== 'active' && status !== 'closed') || !larkAppId) {
        quarantined += 1;
        continue;
      }
      // Always re-apply filter client-side per DurableSessionListHints contract.
      if (appFilter && larkAppId !== appFilter) continue;

      total += 1;
      if (status === 'closed') {
        closed += 1;
        if (typeof session.closedAt === 'string' && session.closedAt.trim()) {
          const parsedClosedAt = Date.parse(session.closedAt);
          if (Number.isFinite(parsedClosedAt) && parsedClosedAt >= 0) {
            const ms = Math.floor(parsedClosedAt);
            if (oldestClosedAt === undefined || ms < oldestClosedAt) {
              oldestClosedAt = ms;
            }
          }
        }
      } else {
        active += 1;
      }
      let bucket = byApp.get(larkAppId);
      if (!bucket) {
        bucket = { larkAppId, total: 0, active: 0, closed: 0 };
        byApp.set(larkAppId, bucket);
      }
      bucket.total += 1;
      if (status === 'closed') bucket.closed += 1;
      else bucket.active += 1;
    }

    if (!listed.nextSessionKey) {
      afterSessionKey = undefined;
      break;
    }
    afterSessionKey = listed.nextSessionKey;
    if (page + 1 >= maxPages) {
      truncated = true;
    }
  }

  let retentionGc: ClusterDurableSessionsSummary['retentionGc'];
  if (!appFilter && typeof store.readAuxiliaryState === 'function') {
    const status = await raceWithSignal(
      readDurableSessionRetentionStatus({
        readAuxiliaryState: store.readAuxiliaryState.bind(store),
        listSessions: store.listSessions.bind(store),
        ...(typeof store.deleteSession === 'function' ? { deleteSession: store.deleteSession.bind(store) } : {}),
        ...(typeof store.readStoreTime === 'function' ? { readStoreTime: store.readStoreTime.bind(store) } : {}),
      }),
      signal,
    ).catch((error) => {
      // Cancellation must propagate into the degraded/aborted section path; only
      // genuine status-read failures are tolerated as "no GC telemetry".
      if (signal?.aborted) throw abortReasonError(signal);
      return undefined;
    });
    if (status) {
      retentionGc = {
        supported: status.supported,
        ...(status.lastSweep ? {
          lastSweepAt: status.lastSweep.completedAt,
          lastDeleted: status.lastSweep.deleted,
          lastErrors: status.lastSweep.errors,
        } : {}),
        ...(status.growthRowsPerHour !== undefined ? { growthRowsPerHour: status.growthRowsPerHour } : {}),
      };
    }
  }

  const totalRows = !appFilter ? active + closed + residualShadow + quarantined : undefined;
  let capacity = totalRows !== undefined
    ? evaluateDurableSessionCapacity(totalRows, {
        capacityLimit: options?.capacityLimit ?? DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT,
      })
    : undefined;
  if (capacity && truncated) {
    // The scan hit its page budget, so `totalRows` is a lower bound. The true
    // utilization is >= the reported ratio; never report a healthy `ok` state
    // when the unseen tail could cross warning/critical. Clamp to at least warning.
    capacity = {
      ...capacity,
      truncated: true,
      alertLevel: capacity.alertLevel === 'ok' ? 'warning' : capacity.alertLevel,
    };
  }

  return {
    supported: true,
    total,
    active,
    closed,
    quarantined,
    byApp: [...byApp.values()].sort((a, b) => a.larkAppId.localeCompare(b.larkAppId)),
    truncated,
    ...(totalRows !== undefined ? { totalRows } : {}),
    ...(!appFilter && residualShadow > 0 ? { residualShadow } : {}),
    ...(oldestUpdatedAt !== undefined ? { oldestUpdatedAt } : {}),
    ...(oldestClosedAt !== undefined ? { oldestClosedAt } : {}),
    ...(capacity ? { capacity } : {}),
    ...(retentionGc ? { retentionGc } : {}),
  };
}

function toScheduleClaimView(
  record: DurableScheduleFireRecord,
  now: number,
  unadmittedTimeoutMs?: number,
): ClusterScheduleClaimView {
  const { state, gcEligible } = classifyScheduleFireClaim(record, now, unadmittedTimeoutMs);
  return {
    larkAppId: record.larkAppId,
    taskId: record.taskId,
    occurrenceKey: record.occurrenceKey,
    ownerReplicaId: record.ownerReplicaId,
    runId: record.runId,
    claimedAt: record.claimedAt,
    expiresAt: record.expiresAt,
    state,
    gcEligible,
    ...(record.plannedNextRunAt !== undefined ? { plannedNextRunAt: record.plannedNextRunAt } : {}),
    ...(record.admittedAt !== undefined ? { admittedAt: record.admittedAt } : {}),
    ...(record.settlement
      ? {
          settlementOutcome: record.settlement.outcome,
          settledAt: record.settlement.settledAt,
        }
      : {}),
  };
}

function compareClaimsNewestFirst(a: ClusterScheduleClaimView, b: ClusterScheduleClaimView): number {
  if (a.claimedAt !== b.claimedAt) return b.claimedAt - a.claimedAt;
  const appCmp = a.larkAppId.localeCompare(b.larkAppId);
  if (appCmp !== 0) return appCmp;
  const taskCmp = a.taskId.localeCompare(b.taskId);
  if (taskCmp !== 0) return taskCmp;
  return a.occurrenceKey.localeCompare(b.occurrenceKey);
}

function insertBoundedTopKClaim(
  top: ClusterScheduleClaimView[],
  item: ClusterScheduleClaimView,
  maxSize: number,
): void {
  if (maxSize <= 0) return;
  if (top.length >= maxSize && compareClaimsNewestFirst(item, top[top.length - 1]!) >= 0) {
    return;
  }
  let lo = 0;
  let hi = top.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareClaimsNewestFirst(item, top[mid]!) < 0) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  top.splice(lo, 0, item);
  if (top.length > maxSize) {
    top.pop();
  }
}

async function scanScheduleFirePrefix(
  store: Pick<DurableCoordinationStore, 'listAuxiliaryStates'>,
  input: {
    prefix: string;
    pageLimit: number;
    maxPages: number;
    signal?: AbortSignal;
    onRecord: (record: DurableScheduleFireRecord) => void;
    onQuarantine: () => void;
  },
): Promise<{ supported: boolean; truncated: boolean }> {
  if (!store.listAuxiliaryStates) {
    return { supported: false, truncated: false };
  }
  let afterStateKey: string | undefined;
  for (let page = 0; page < input.maxPages; page += 1) {
    if (input.signal?.aborted) throw abortReasonError(input.signal);
    const res = await raceWithSignal(
      store.listAuxiliaryStates({
        prefix: input.prefix,
        ...(afterStateKey ? { afterStateKey } : {}),
        limit: input.pageLimit,
      }),
      input.signal,
    );
    for (const rec of res.records as DurableAuxiliaryStateRecord[]) {
      if (!rec.stateKey.startsWith(input.prefix)) continue;
      if (rec.stateKey === DURABLE_SCHEDULE_FIRE_GC_LEASE_KEY) continue;
      try {
        const parsed = parseDurableScheduleFireRecord(rec.value);
        if (rec.stateKey !== durableScheduleFireKey(parsed.larkAppId, parsed.taskId, parsed.occurrenceKey)) {
          throw new Error('schedule fire key mismatch');
        }
        input.onRecord(parsed);
      } catch {
        input.onQuarantine();
      }
    }
    if (!res.nextStateKey) return { supported: true, truncated: false };
    if (
      afterStateKey !== undefined
      && Buffer.compare(Buffer.from(res.nextStateKey, 'utf8'), Buffer.from(afterStateKey, 'utf8')) <= 0
    ) {
      throw new Error('durable_cluster_schedule_cursor_not_advancing');
    }
    afterStateKey = res.nextStateKey;
  }
  return { supported: true, truncated: true };
}

export async function summarizeDurableScheduleClaims(
  store: Pick<DurableCoordinationStore, 'listAuxiliaryStates'>,
  options?: {
    now?: number;
    larkAppId?: string;
    recentLimit?: number;
    pageLimit?: number;
    maxPages?: number;
    unadmittedTimeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<ClusterScheduleClaimsSummary> {
  const ts = options?.now ?? Date.now();
  const pageLimit = options?.pageLimit ?? CLUSTER_SCHEDULES_PAGE_LIMIT_DEFAULT;
  const maxPages = options?.maxPages ?? CLUSTER_SCHEDULES_MAX_PAGES_DEFAULT;
  const recentLimit = options?.recentLimit ?? CLUSTER_RECENT_SCHEDULE_CLAIMS_DEFAULT;
  validatePaginationBounds(pageLimit, maxPages);
  if (!Number.isSafeInteger(recentLimit) || recentLimit < 0 || recentLimit > 200) {
    throw new Error('recentLimit must be an integer between 0 and 200');
  }
  const appFilter = options?.larkAppId ? validateObservabilitySegment(options.larkAppId, 'larkAppId') : undefined;
  const prefix = appFilter
    ? `${DURABLE_SCHEDULE_FIRE_PREFIX}${appFilter}::`
    : DURABLE_SCHEDULE_FIRE_PREFIX;

  let liveFenceClaims = 0;
  let settledRetainedClaims = 0;
  let reclaimableClaims = 0;
  let gcEligibleClaims = 0;
  let quarantined = 0;
  const byReplica = new Map<string, ClusterScheduleReplicaSummary>();
  const byApp = new Map<string, ClusterScheduleAppSummary>();
  const recentClaims: ClusterScheduleClaimView[] = [];

  const scan = await scanScheduleFirePrefix(store, {
    prefix,
    pageLimit,
    maxPages,
    ...(options?.signal ? { signal: options.signal } : {}),
    onQuarantine: () => { quarantined += 1; },
    onRecord: parsed => {
      if (appFilter && parsed.larkAppId !== appFilter) return;
      const view = toScheduleClaimView(parsed, ts, options?.unadmittedTimeoutMs);
      if (view.state === 'settled_retained') {
        settledRetainedClaims += 1;
        return;
      }
      if (view.state === 'reclaimable') {
        reclaimableClaims += 1;
        return;
      }
      if (view.state === 'gc_eligible') {
        gcEligibleClaims += 1;
        return;
      }
      liveFenceClaims += 1;
      let rep = byReplica.get(parsed.ownerReplicaId);
      if (!rep) {
        rep = { replicaId: parsed.ownerReplicaId, liveFenceClaims: 0, lastClaimedAt: parsed.claimedAt };
        byReplica.set(parsed.ownerReplicaId, rep);
      }
      rep.liveFenceClaims += 1;
      if (parsed.claimedAt > rep.lastClaimedAt) rep.lastClaimedAt = parsed.claimedAt;

      let app = byApp.get(parsed.larkAppId);
      if (!app) {
        app = { larkAppId: parsed.larkAppId, liveFenceClaims: 0 };
        byApp.set(parsed.larkAppId, app);
      }
      app.liveFenceClaims += 1;

      if (recentLimit > 0) {
        insertBoundedTopKClaim(recentClaims, view, recentLimit);
      }
    },
  });

  if (!scan.supported) {
    return {
      supported: false,
      liveFenceClaims: 0,
      settledRetainedClaims: 0,
      reclaimableClaims: 0,
      gcEligibleClaims: 0,
      quarantined: 0,
      byReplica: [],
      byApp: [],
      recentClaims: [],
      truncated: false,
    };
  }

  return {
    supported: true,
    liveFenceClaims,
    settledRetainedClaims,
    reclaimableClaims,
    gcEligibleClaims,
    quarantined,
    byReplica: [...byReplica.values()].sort((a, b) => a.replicaId.localeCompare(b.replicaId)),
    byApp: [...byApp.values()].sort((a, b) => a.larkAppId.localeCompare(b.larkAppId)),
    recentClaims,
    truncated: scan.truncated,
  };
}

export async function listClusterScheduleClaims(
  store: Pick<DurableCoordinationStore, 'listAuxiliaryStates'>,
  options?: {
    now?: number;
    larkAppId?: string;
    taskId?: string;
    state?: ClusterScheduleClaimState | 'all';
    includeSettled?: boolean;
    includeExpired?: boolean;
    limit?: number;
    pageLimit?: number;
    maxPages?: number;
    unadmittedTimeoutMs?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<ClusterScheduleClaimsListResult> {
  const ts = options?.now ?? Date.now();
  const limit = options?.limit ?? 50;
  const pageLimit = options?.pageLimit ?? CLUSTER_SCHEDULES_PAGE_LIMIT_DEFAULT;
  const maxPages = options?.maxPages ?? CLUSTER_SCHEDULES_MAX_PAGES_DEFAULT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new Error('invalid_limit');
  }
  validatePaginationBounds(pageLimit, maxPages);
  const appFilter = options?.larkAppId ? validateObservabilitySegment(options.larkAppId, 'larkAppId') : undefined;
  const taskFilter = options?.taskId ? validateObservabilitySegment(options.taskId, 'taskId') : undefined;
  if (taskFilter && !appFilter) {
    throw new Error('task_id_requires_lark_app_id');
  }
  const stateFilter = options?.state;
  const includeSettled = options?.includeSettled === true;
  const includeExpired = options?.includeExpired === true;
  const prefix = appFilter
    ? taskFilter
      ? `${DURABLE_SCHEDULE_FIRE_PREFIX}${appFilter}::${taskFilter}::`
      : `${DURABLE_SCHEDULE_FIRE_PREFIX}${appFilter}::`
    : DURABLE_SCHEDULE_FIRE_PREFIX;

  const scope = createBoundedAbortScope({
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  const topMatched: ClusterScheduleClaimView[] = [];
  let totalMatched = 0;
  let quarantinedCount = 0;

  try {
    const scan = await scanScheduleFirePrefix(store, {
      prefix,
      pageLimit,
      maxPages,
      signal: scope.signal,
      onQuarantine: () => { quarantinedCount += 1; },
      onRecord: parsed => {
        if (appFilter && parsed.larkAppId !== appFilter) return;
        if (taskFilter && parsed.taskId !== taskFilter) return;
        const view = toScheduleClaimView(parsed, ts, options?.unadmittedTimeoutMs);
        if (stateFilter) {
          if (stateFilter !== 'all' && view.state !== stateFilter) return;
        } else {
          if (view.state === 'settled_retained' && !includeSettled) return;
          if (view.state === 'reclaimable' && !includeSettled && !includeExpired) return;
          if (view.state === 'gc_eligible' && !includeExpired) return;
        }
        totalMatched += 1;
        insertBoundedTopKClaim(topMatched, view, limit);
      },
    });

    if (!scan.supported) {
      return {
        observedAt: ts,
        supported: false,
        claims: [],
        totalMatched: 0,
        quarantinedCount: 0,
        truncated: false,
      };
    }

    return {
      observedAt: ts,
      supported: true,
      claims: topMatched,
      totalMatched,
      quarantinedCount,
      truncated: scan.truncated,
    };
  } finally {
    scope.dispose();
  }
}

function wrapStoreWithAbort(
  store: DurableCoordinationStore,
  signal: AbortSignal,
): DurableCoordinationStore {
  return Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
    ...(typeof store.readAuxiliaryState === 'function'
      ? {
          readAuxiliaryState: (key: string) =>
            invokeWithSignal(() => store.readAuxiliaryState(key), signal),
        }
      : {}),
    ...(typeof store.listAuxiliaryStates === 'function'
      ? {
          listAuxiliaryStates: (arg: Parameters<NonNullable<DurableCoordinationStore['listAuxiliaryStates']>>[0]) =>
            invokeWithSignal(() => store.listAuxiliaryStates!(arg), signal),
        }
      : {}),
    ...(typeof store.listSessions === 'function'
      ? {
          listSessions: (arg: Parameters<NonNullable<DurableCoordinationStore['listSessions']>>[0]) =>
            invokeWithSignal(() => store.listSessions!(arg), signal),
        }
      : {}),
    ...(typeof store.readCoordinationQueueStats === 'function'
      ? {
          readCoordinationQueueStats: () =>
            invokeWithSignal(() => store.readCoordinationQueueStats!(), signal),
        }
      : {}),
    ...(typeof store.readStoreTime === 'function'
      ? {
          readStoreTime: () =>
            invokeWithSignal(() => store.readStoreTime!(), signal),
        }
      : {}),
  });
}

function emptyQueuesSummary(): ClusterDurableQueuesSummary {
  return {
    supported: false,
    alertLevel: 'ok',
    inbox: { queued: 0, claimed: 0, expiredClaims: 0, completed: 0 },
    outbox: { pending: 0, reserved: 0, attempting: 0, ambiguous: 0, delivered: 0, expiredReserved: 0, expiredAttempting: 0 },
    controlOperations: { pending: 0, attempting: 0, ambiguous: 0, completed: 0 },
  };
}

export function evaluateClusterQueuesAlertLevel(input: {
  inboxExpiredClaims: number;
  inboxOldestQueuedAgeMs?: number;
  outboxAmbiguous: number;
  outboxExpiredAttempting?: number;
  outboxExpiredReserved?: number;
  outboxOldestPendingAgeMs?: number;
  controlAmbiguous: number;
}): ClusterQueuesAlertLevel {
  const outboxExpiredAttempting = input.outboxExpiredAttempting ?? 0;
  // Expired `attempting` rows are the same unresolved delivery risk as
  // `ambiguous`; the reserve reaper only reclassifies the same row, so the
  // critical threshold must apply to their sum and not jump at reaper time.
  const outboxUnresolvedAmbiguous = input.outboxAmbiguous + outboxExpiredAttempting;
  if (
    outboxUnresolvedAmbiguous >= CLUSTER_QUEUES_CRITICAL_OUTBOX_AMBIGUOUS
    || input.controlAmbiguous >= CLUSTER_QUEUES_CRITICAL_CONTROL_AMBIGUOUS
    || (input.inboxOldestQueuedAgeMs ?? 0) >= CLUSTER_QUEUES_CRITICAL_LAG_MS
    || (input.outboxOldestPendingAgeMs ?? 0) >= CLUSTER_QUEUES_CRITICAL_LAG_MS
  ) {
    return 'critical';
  }
  if (
    outboxUnresolvedAmbiguous > 0
    || (input.outboxExpiredReserved ?? 0) > 0
    || input.controlAmbiguous > 0
    || input.inboxExpiredClaims > 0
    || (input.inboxOldestQueuedAgeMs ?? 0) >= CLUSTER_QUEUES_WARNING_LAG_MS
    || (input.outboxOldestPendingAgeMs ?? 0) >= CLUSTER_QUEUES_WARNING_LAG_MS
  ) {
    return 'warning';
  }
  return 'ok';
}

export function buildClusterQueuesSummary(
  stats: DurableCoordinationQueueStats,
): ClusterDurableQueuesSummary {
  const ageOf = (ts: number | undefined): number | undefined => (
    ts !== undefined ? Math.max(0, stats.sampledAt - ts) : undefined
  );
  const inboxOldestQueuedAgeMs = ageOf(stats.inbox.oldestQueuedAt);
  const outboxOldestPendingAgeMs = ageOf(stats.outbox.oldestPendingAt);
  const outboxOldestAmbiguousAgeMs = ageOf(stats.outbox.oldestAmbiguousAt);
  const outboxOldestExpiredAttemptingAgeMs = ageOf(stats.outbox.oldestExpiredAttemptingAt);
  const controlOldestAmbiguousAgeMs = ageOf(stats.controlOperations.oldestAmbiguousAt);
  const alertLevel = evaluateClusterQueuesAlertLevel({
    inboxExpiredClaims: stats.inbox.expiredClaims,
    ...(inboxOldestQueuedAgeMs !== undefined ? { inboxOldestQueuedAgeMs } : {}),
    outboxAmbiguous: stats.outbox.ambiguous,
    outboxExpiredAttempting: stats.outbox.expiredAttempting,
    outboxExpiredReserved: stats.outbox.expiredReserved,
    ...(outboxOldestPendingAgeMs !== undefined ? { outboxOldestPendingAgeMs } : {}),
    controlAmbiguous: stats.controlOperations.ambiguous,
  });
  return {
    supported: true,
    sampledAt: stats.sampledAt,
    alertLevel,
    inbox: {
      queued: stats.inbox.queued,
      claimed: stats.inbox.claimed,
      expiredClaims: stats.inbox.expiredClaims,
      completed: stats.inbox.completed,
      ...(stats.inbox.oldestQueuedAt !== undefined
        ? { oldestQueuedAt: stats.inbox.oldestQueuedAt, oldestQueuedAgeMs: inboxOldestQueuedAgeMs }
        : {}),
    },
    outbox: {
      pending: stats.outbox.pending,
      reserved: stats.outbox.reserved,
      attempting: stats.outbox.attempting,
      ambiguous: stats.outbox.ambiguous,
      delivered: stats.outbox.delivered,
      expiredReserved: stats.outbox.expiredReserved,
      expiredAttempting: stats.outbox.expiredAttempting,
      ...(stats.outbox.oldestPendingAt !== undefined
        ? { oldestPendingAt: stats.outbox.oldestPendingAt, oldestPendingAgeMs: outboxOldestPendingAgeMs }
        : {}),
      ...(stats.outbox.oldestAmbiguousAt !== undefined
        ? { oldestAmbiguousAt: stats.outbox.oldestAmbiguousAt, oldestAmbiguousAgeMs: outboxOldestAmbiguousAgeMs }
        : {}),
      ...(stats.outbox.oldestExpiredAttemptingAt !== undefined
        ? {
            oldestExpiredAttemptingAt: stats.outbox.oldestExpiredAttemptingAt,
            oldestExpiredAttemptingAgeMs: outboxOldestExpiredAttemptingAgeMs,
          }
        : {}),
    },
    controlOperations: {
      pending: stats.controlOperations.pending,
      attempting: stats.controlOperations.attempting,
      ambiguous: stats.controlOperations.ambiguous,
      completed: stats.controlOperations.completed,
      ...(stats.controlOperations.oldestAmbiguousAt !== undefined
        ? { oldestAmbiguousAt: stats.controlOperations.oldestAmbiguousAt, oldestAmbiguousAgeMs: controlOldestAmbiguousAgeMs }
        : {}),
    },
  };
}

export async function summarizeDurableCoordinationQueues(
  store: Pick<
    DurableCoordinationStore,
    'readCoordinationQueueStats' | 'readAuxiliaryState' | 'pruneTerminalCoordinationRecords' | 'readStoreTime'
  >,
  options?: { signal?: AbortSignal },
): Promise<ClusterDurableQueuesSummary> {
  if (typeof store.readCoordinationQueueStats !== 'function') {
    return emptyQueuesSummary();
  }
  const signal = options?.signal;
  if (signal?.aborted) throw abortReasonError(signal);
  const [stats, retentionGc] = await Promise.all([
    invokeWithSignal(() => store.readCoordinationQueueStats!(), signal),
    invokeWithSignal(() => readDurableQueueRetentionStatus(store, options), signal),
  ]);
  if (signal?.aborted) throw abortReasonError(signal);
  return {
    ...buildClusterQueuesSummary(stats),
    retentionGc,
  };
}

export async function collectClusterOverview(input: {
  coordinationMode: ClusterCoordinationMode;
  localReplicaId: string;
  store?: DurableCoordinationStore;
  localFallback: ClusterLocalFallbackInput;
  larkAppId?: string;
  now?: () => number;
  recentScheduleClaimsLimit?: number;
  sessionPageLimit?: number;
  sessionMaxPages?: number;
  sessionCapacityLimit?: number;
  schedulePageLimit?: number;
  scheduleMaxPages?: number;
  unadmittedTimeoutMs?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  onWarn?(message: string): void;
}): Promise<ClusterObservabilityOverview> {
  const nowFn = input.now ?? Date.now;
  const ts = nowFn();
  const appFilter = input.larkAppId ? validateObservabilitySegment(input.larkAppId, 'larkAppId') : undefined;
  const scope: ClusterObservabilityScope = appFilter
    ? { kind: 'app', larkAppId: appFilter }
    : { kind: 'cluster' };

  if (input.coordinationMode !== 'primary' || !input.store) {
    const replicas = buildLocalReplicaSnapshot(input.localFallback, ts, appFilter);
    return {
      observedAt: ts,
      coordinationMode: input.coordinationMode,
      localReplicaId: input.localReplicaId,
      scope,
      replicas,
      resources: aggregateClusterResources(replicas.replicas),
      sessions: summarizeLocalSessions(input.localFallback.listLocalSessions?.(), appFilter),
      schedules: {
        supported: false,
        liveFenceClaims: 0,
        settledRetainedClaims: 0,
        reclaimableClaims: 0,
        gcEligibleClaims: 0,
        quarantined: 0,
        byReplica: [],
        byApp: [],
        recentClaims: [],
        truncated: false,
      },
      queues: emptyQueuesSummary(),
      degradedSections: [],
    };
  }

  const abortScope = createBoundedAbortScope({
    ...(input.signal ? { signal: input.signal } : {}),
    timeoutMs: input.timeoutMs ?? CLUSTER_OBSERVABILITY_TIMEOUT_DEFAULT_MS,
  });

  try {
    const store = wrapStoreWithAbort(input.store, abortScope.signal);
    const degradedSections: ClusterDegradedSection[] = [];
    const registry = createDurableReplicaPoolRegistry({
      store,
      ownerId: `cluster-observability:${input.localReplicaId}`,
      now: () => ts,
    });

    const [replicasRes, sessionsRes, schedulesRes, queuesRes] = await Promise.all([
      registry.listClusterSnapshot({
        ...(appFilter ? { botAppIdFilter: appFilter } : {}),
        onQuarantine: (stateKey, error) => {
          input.onWarn?.(
            redactObservabilityDiagnostic(
              `quarantined replica record ${stateKey}: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        },
      }).then(
        value => ({ ok: true as const, value: appFilter ? scopeReplicaClusterToApp(value, appFilter) : value }),
        error => ({ ok: false as const, error }),
      ),
      summarizeDurableSessions(store, {
        ...(appFilter ? { larkAppId: appFilter } : {}),
        ...(input.sessionPageLimit !== undefined ? { pageLimit: input.sessionPageLimit } : {}),
        ...(input.sessionMaxPages !== undefined ? { maxPages: input.sessionMaxPages } : {}),
        ...(input.sessionCapacityLimit !== undefined ? { capacityLimit: input.sessionCapacityLimit } : {}),
        signal: abortScope.signal,
      }).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      ),
      summarizeDurableScheduleClaims(store, {
        now: ts,
        ...(appFilter ? { larkAppId: appFilter } : {}),
        ...(input.recentScheduleClaimsLimit !== undefined ? { recentLimit: input.recentScheduleClaimsLimit } : {}),
        ...(input.schedulePageLimit !== undefined ? { pageLimit: input.schedulePageLimit } : {}),
        ...(input.scheduleMaxPages !== undefined ? { maxPages: input.scheduleMaxPages } : {}),
        ...(input.unadmittedTimeoutMs !== undefined ? { unadmittedTimeoutMs: input.unadmittedTimeoutMs } : {}),
        signal: abortScope.signal,
      }).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      ),
      appFilter
        ? Promise.resolve({ ok: true as const, value: emptyQueuesSummary() })
        : summarizeDurableCoordinationQueues(store, { signal: abortScope.signal }).then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          ),
    ]);

    let replicas: DurableReplicaClusterSnapshot | null;
    if (replicasRes.ok) {
      replicas = replicasRes.value;
    } else {
      degradedSections.push({
        section: 'replicas',
        error: sanitizeSectionError(replicasRes.error, 'replica_pool_unavailable'),
        reason: 'failed',
      });
      // Do not synthesize an empty-cluster snapshot: the JSON/Prometheus exits
      // project the failed section as null / omit its series instead of zeros.
      replicas = null;
    }

    let sessions: ClusterDurableSessionsSummary;
    if (sessionsRes.ok) {
      sessions = sessionsRes.value;
      if (sessions.truncated) {
        degradedSections.push({
          section: 'sessions',
          error: 'pagination_truncated',
          reason: 'truncated',
        });
      }
    } else {
      degradedSections.push({
        section: 'sessions',
        error: sanitizeSectionError(sessionsRes.error, 'durable_sessions_unavailable'),
        reason: 'failed',
      });
      sessions = { supported: false, total: 0, active: 0, closed: 0, quarantined: 0, byApp: [], truncated: false };
    }

    let schedules: ClusterScheduleClaimsSummary;
    if (schedulesRes.ok) {
      schedules = schedulesRes.value;
      if (schedules.truncated) {
        degradedSections.push({
          section: 'schedules',
          error: 'pagination_truncated',
          reason: 'truncated',
        });
      }
    } else {
      degradedSections.push({
        section: 'schedules',
        error: sanitizeSectionError(schedulesRes.error, 'durable_schedules_unavailable'),
        reason: 'failed',
      });
      schedules = {
        supported: false,
        liveFenceClaims: 0,
        settledRetainedClaims: 0,
        reclaimableClaims: 0,
        gcEligibleClaims: 0,
        quarantined: 0,
        byReplica: [],
        byApp: [],
        recentClaims: [],
        truncated: false,
      };
    }

    let queues: ClusterDurableQueuesSummary;
    if (queuesRes.ok) {
      queues = queuesRes.value;
    } else {
      degradedSections.push({
        section: 'queues',
        error: sanitizeSectionError(queuesRes.error, 'durable_queues_unavailable'),
        reason: 'failed',
      });
      queues = emptyQueuesSummary();
    }

    const resources = replicas ? aggregateClusterResources(replicas.replicas) : null;
    return {
      observedAt: ts,
      coordinationMode: input.coordinationMode,
      localReplicaId: input.localReplicaId,
      scope,
      replicas,
      resources,
      sessions,
      schedules,
      queues,
      degradedSections,
    };
  } finally {
    abortScope.dispose();
  }
}

function escapePromLabel(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n');
}

function formatLabels(labels: Readonly<Record<string, string>>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  return `{${entries.map(([k, v]) => `${k}="${escapePromLabel(v)}"`).join(',')}}`;
}

/**
 * Render a cluster observability overview in Prometheus text exposition format 0.0.4.
 *
 * Integrity invariants:
 * - Never synthesizes zero-value capacity/workload gauges when a section failed.
 * - Omits incomplete aggregate totals when pagination truncated, while always
 *   exposing `botmux_cluster_section_degraded` and `botmux_cluster_section_truncated`.
 */
export function formatClusterMetricsPrometheus(
  overview: ClusterObservabilityOverview,
  options?: { maxSeriesPerFamily?: number },
): string {
  const maxSeries = options?.maxSeriesPerFamily ?? CLUSTER_PROMETHEUS_MAX_SERIES_PER_FAMILY;
  if (!Number.isSafeInteger(maxSeries) || maxSeries < 1) {
    throw new Error('maxSeriesPerFamily must be a positive safe integer');
  }
  const lines: string[] = [];

  const pushMetric = (
    name: string,
    help: string,
    type: 'gauge' | 'counter',
    samples: Array<{ labels?: Record<string, string>; value: number }>,
  ): void => {
    const valid = samples.filter(s => typeof s.value === 'number' && Number.isFinite(s.value)).slice(0, maxSeries);
    if (valid.length === 0) return;
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
    for (const s of valid) {
      const labelStr = s.labels ? formatLabels(s.labels) : '';
      lines.push(`${name}${labelStr} ${s.value}`);
    }
  };

  const degradedBySection = new Map<ClusterDegradedSection['section'], ClusterDegradedSection>();
  for (const entry of overview.degradedSections) {
    degradedBySection.set(entry.section, entry);
  }
  const replicasDegraded = degradedBySection.has('replicas');
  const sessionsDegraded = degradedBySection.has('sessions') || overview.sessions.truncated;
  const schedulesDegraded = degradedBySection.has('schedules') || overview.schedules.truncated;
  const queuesDegraded = degradedBySection.has('queues');
  const degradedSectionCount =
    Number(replicasDegraded)
    + Number(sessionsDegraded)
    + Number(schedulesDegraded)
    + Number(queuesDegraded);

  const infoLabels: Record<string, string> = {
    coordination_mode: overview.coordinationMode,
    local_replica_id: overview.localReplicaId,
    scope: overview.scope?.kind ?? 'cluster',
    ...(overview.scope?.kind === 'app' ? { lark_app_id: overview.scope.larkAppId } : {}),
  };
  pushMetric('botmux_cluster_info', 'BotMux cluster coordination metadata.', 'gauge', [
    { labels: infoLabels, value: 1 },
  ]);

  pushMetric('botmux_cluster_degraded_sections', 'Number of observability sections currently degraded.', 'gauge', [
    { value: degradedSectionCount },
  ]);
  pushMetric('botmux_cluster_section_degraded', 'Whether an observability section is currently degraded (1) or healthy (0).', 'gauge', [
    { labels: { section: 'replicas' }, value: replicasDegraded ? 1 : 0 },
    { labels: { section: 'sessions' }, value: sessionsDegraded ? 1 : 0 },
    { labels: { section: 'schedules' }, value: schedulesDegraded ? 1 : 0 },
    { labels: { section: 'queues' }, value: queuesDegraded ? 1 : 0 },
  ]);
  pushMetric('botmux_cluster_section_truncated', 'Whether an observability section hit its pagination cap (1) or completed (0).', 'gauge', [
    { labels: { section: 'sessions' }, value: overview.sessions.truncated ? 1 : 0 },
    { labels: { section: 'schedules' }, value: overview.schedules.truncated ? 1 : 0 },
  ]);

  const quarantinedSamples: Array<{ labels: Record<string, string>; value: number }> = [];
  if (!replicasDegraded && overview.replicas) {
    quarantinedSamples.push({ labels: { source: 'replicas' }, value: overview.replicas.quarantinedCount });
  }
  if (!sessionsDegraded && overview.sessions.supported) {
    quarantinedSamples.push({ labels: { source: 'sessions' }, value: overview.sessions.quarantined });
  }
  if (!schedulesDegraded && overview.schedules.supported) {
    quarantinedSamples.push({ labels: { source: 'schedules' }, value: overview.schedules.quarantined });
  }
  pushMetric('botmux_cluster_quarantined_records', 'Malformed coordination records quarantined during read.', 'gauge', quarantinedSamples);

  if (!replicasDegraded && overview.replicas) {
    const replicasSnapshot = overview.replicas;
    const s = replicasSnapshot.summary;
    pushMetric('botmux_cluster_replicas', 'Replica counts by lifecycle state.', 'gauge', [
      { labels: { state: 'total' }, value: s.total },
      { labels: { state: 'online' }, value: s.online },
      { labels: { state: 'serving' }, value: s.serving },
      { labels: { state: 'draining' }, value: s.draining },
      { labels: { state: 'drained' }, value: s.drained },
      { labels: { state: 'offline' }, value: s.offline },
    ]);

    pushMetric('botmux_cluster_active_sessions', 'Total active sessions across online replicas.', 'gauge', [
      { value: s.totalActiveSessions },
    ]);
    pushMetric('botmux_cluster_active_turns', 'Total in-flight turns across online replicas.', 'gauge', [
      { value: s.totalActiveTurns },
    ]);
    if (s.totalMaxSessions !== undefined) {
      pushMetric('botmux_cluster_max_sessions', 'Total bounded session capacity across online replicas.', 'gauge', [
        { value: s.totalMaxSessions },
      ]);
    }

    const reps = replicasSnapshot.replicas.slice(0, maxSeries);
    pushMetric('botmux_replica_up', 'Whether a replica is currently online (1) or offline (0).', 'gauge',
      reps.map(r => ({ labels: { replica_id: r.replicaId }, value: r.liveness === 'online' ? 1 : 0 })));
    pushMetric('botmux_replica_draining', 'Whether a replica is currently draining (1) or not (0).', 'gauge',
      reps.map(r => ({ labels: { replica_id: r.replicaId }, value: r.effectiveStatus === 'draining' ? 1 : 0 })));
    pushMetric('botmux_replica_drained', 'Whether a draining replica has confirmed drain with zero active work.', 'gauge',
      reps.map(r => ({ labels: { replica_id: r.replicaId }, value: r.drained ? 1 : 0 })));
    pushMetric('botmux_replica_active_sessions', 'Active sessions reported by each replica.', 'gauge',
      reps.map(r => ({ labels: { replica_id: r.replicaId }, value: r.activeSessions })));
    pushMetric('botmux_replica_active_turns', 'In-flight turns reported by each replica.', 'gauge',
      reps.map(r => ({ labels: { replica_id: r.replicaId }, value: r.activeTurns })));
    pushMetric('botmux_replica_max_sessions', 'Configured session soft limit per replica.', 'gauge',
      reps.filter(r => r.maxSessions !== undefined).map(r => ({
        labels: { replica_id: r.replicaId },
        value: r.maxSessions!,
      })));
    pushMetric('botmux_replica_cpu_percent', 'Reported host CPU utilization percent per replica.', 'gauge',
      reps.filter(r => r.cpuPercent !== undefined).map(r => ({
        labels: { replica_id: r.replicaId },
        value: r.cpuPercent!,
      })));
    pushMetric('botmux_replica_memory_used_bytes', 'Reported host memory used in bytes per replica.', 'gauge',
      reps.filter(r => r.memoryUsedBytes !== undefined).map(r => ({
        labels: { replica_id: r.replicaId },
        value: r.memoryUsedBytes!,
      })));
    pushMetric('botmux_replica_memory_limit_bytes', 'Reported host memory limit in bytes per replica.', 'gauge',
      reps.filter(r => r.memoryLimitBytes !== undefined).map(r => ({
        labels: { replica_id: r.replicaId },
        value: r.memoryLimitBytes!,
      })));
  }

  if (overview.sessions.supported && !sessionsDegraded) {
    pushMetric('botmux_cluster_durable_sessions', 'Canonical session counts in shared coordination store.', 'gauge', [
      { labels: { status: 'active' }, value: overview.sessions.active },
      { labels: { status: 'closed' }, value: overview.sessions.closed },
      ...(overview.sessions.residualShadow !== undefined
        ? [{ labels: { status: 'residual_shadow' }, value: overview.sessions.residualShadow }]
        : []),
      ...(overview.sessions.quarantined > 0
        ? [{ labels: { status: 'quarantined' }, value: overview.sessions.quarantined }]
        : []),
    ]);
    if (overview.sessions.capacity) {
      const cap = overview.sessions.capacity;
      pushMetric('botmux_cluster_durable_sessions_rows', 'Physical row count in durable_sessions table.', 'gauge', [
        { labels: {}, value: cap.totalRows },
      ]);
      pushMetric('botmux_cluster_durable_sessions_capacity_limit', 'Configured row capacity ceiling for durable_sessions.', 'gauge', [
        { labels: {}, value: cap.limit },
      ]);
      pushMetric('botmux_cluster_durable_sessions_capacity_ratio', 'Utilization ratio of durable_sessions rows against capacity limit.', 'gauge', [
        { labels: {}, value: cap.utilizationRatio },
      ]);
      pushMetric('botmux_cluster_durable_sessions_capacity_alert', 'Capacity alert level for durable_sessions (0=ok, 1=warning, 2=critical).', 'gauge', [
        { labels: {}, value: cap.alertLevel === 'critical' ? 2 : cap.alertLevel === 'warning' ? 1 : 0 },
      ]);
    }
    if (overview.sessions.oldestUpdatedAt !== undefined) {
      const ageSeconds = Math.max(0, Math.floor((overview.observedAt - overview.sessions.oldestUpdatedAt) / 1000));
      pushMetric('botmux_cluster_durable_sessions_oldest_age_seconds', 'Age in seconds of the oldest durable_sessions row.', 'gauge', [
        { labels: {}, value: ageSeconds },
      ]);
    }
    if (overview.sessions.retentionGc?.growthRowsPerHour !== undefined) {
      pushMetric('botmux_cluster_durable_sessions_growth_rows_per_hour', 'Estimated net durable_sessions row growth rate per hour.', 'gauge', [
        { labels: {}, value: overview.sessions.retentionGc.growthRowsPerHour },
      ]);
    }
    if (overview.sessions.retentionGc?.lastDeleted !== undefined) {
      pushMetric('botmux_cluster_durable_session_gc_last_deleted', 'Rows deleted in the most recent durable_sessions retention GC pass.', 'gauge', [
        { labels: {}, value: overview.sessions.retentionGc.lastDeleted },
      ]);
    }
    if (overview.sessions.retentionGc?.lastSweepAt !== undefined) {
      pushMetric(
        'botmux_cluster_durable_session_gc_last_sweep_timestamp_seconds',
        'Unix timestamp in seconds of the most recent durable_sessions retention GC pass.',
        'gauge',
        [{ labels: {}, value: Math.floor(overview.sessions.retentionGc.lastSweepAt / 1000) }],
      );
    }
    const perAppSamples: Array<{ labels: Record<string, string>; value: number }> = [];
    for (const app of overview.sessions.byApp.slice(0, Math.floor(maxSeries / 2))) {
      perAppSamples.push({ labels: { lark_app_id: app.larkAppId, status: 'active' }, value: app.active });
      perAppSamples.push({ labels: { lark_app_id: app.larkAppId, status: 'closed' }, value: app.closed });
    }
    pushMetric(
      'botmux_cluster_durable_sessions_by_app',
      'Canonical session counts grouped by Lark application and status.',
      'gauge',
      perAppSamples,
    );
  }

  if (overview.schedules.supported && !schedulesDegraded) {
    pushMetric('botmux_cluster_schedule_claims', 'Cross-replica schedule fire claims by lifecycle/retention state.', 'gauge', [
      { labels: { state: 'live_fence' }, value: overview.schedules.liveFenceClaims },
      { labels: { state: 'settled_retained' }, value: overview.schedules.settledRetainedClaims },
      { labels: { state: 'reclaimable' }, value: overview.schedules.reclaimableClaims },
      { labels: { state: 'gc_eligible' }, value: overview.schedules.gcEligibleClaims },
    ]);
    pushMetric(
      'botmux_cluster_schedule_claims_by_replica',
      'Live cross-replica schedule fire fences grouped by owning replica.',
      'gauge',
      overview.schedules.byReplica.map(r => ({
        labels: { replica_id: r.replicaId },
        value: r.liveFenceClaims,
      })),
    );
  }

  if (overview.queues?.supported && !queuesDegraded) {
    const q = overview.queues;
    pushMetric('botmux_cluster_durable_inbox_rows', 'Durable inbox row counts by lifecycle state.', 'gauge', [
      { labels: { state: 'queued' }, value: q.inbox.queued },
      { labels: { state: 'claimed' }, value: q.inbox.claimed },
      { labels: { state: 'expired_claims' }, value: q.inbox.expiredClaims },
      { labels: { state: 'completed' }, value: q.inbox.completed },
    ]);
    if (q.inbox.oldestQueuedAgeMs !== undefined) {
      pushMetric(
        'botmux_cluster_durable_inbox_oldest_queued_age_seconds',
        'Age in seconds of the oldest ready-to-claim durable inbox row.',
        'gauge',
        [{ labels: {}, value: Math.max(0, Math.floor(q.inbox.oldestQueuedAgeMs / 1000)) }],
      );
    }
    pushMetric('botmux_cluster_durable_outbox_rows', 'Durable outbox row counts by delivery state.', 'gauge', [
      { labels: { state: 'pending' }, value: q.outbox.pending },
      { labels: { state: 'reserved' }, value: q.outbox.reserved },
      { labels: { state: 'attempting' }, value: q.outbox.attempting },
      { labels: { state: 'ambiguous' }, value: q.outbox.ambiguous },
      { labels: { state: 'delivered' }, value: q.outbox.delivered },
    ]);
    if (q.outbox.oldestPendingAgeMs !== undefined) {
      pushMetric(
        'botmux_cluster_durable_outbox_oldest_pending_age_seconds',
        'Age in seconds of the oldest ready-to-deliver durable outbox row.',
        'gauge',
        [{ labels: {}, value: Math.max(0, Math.floor(q.outbox.oldestPendingAgeMs / 1000)) }],
      );
    }
    if (q.outbox.oldestAmbiguousAgeMs !== undefined) {
      pushMetric(
        'botmux_cluster_durable_outbox_oldest_ambiguous_age_seconds',
        'Age in seconds of the oldest ambiguous durable outbox row.',
        'gauge',
        [{ labels: {}, value: Math.max(0, Math.floor(q.outbox.oldestAmbiguousAgeMs / 1000)) }],
      );
    }
    pushMetric(
      'botmux_cluster_durable_outbox_expired_claims',
      'Outbox rows whose claim lease expired before settlement, classified by lifecycle state.',
      'gauge',
      [
        { labels: { kind: 'reserved' }, value: q.outbox.expiredReserved },
        { labels: { kind: 'attempting' }, value: q.outbox.expiredAttempting },
      ],
    );
    if (q.outbox.oldestExpiredAttemptingAgeMs !== undefined) {
      pushMetric(
        'botmux_cluster_durable_outbox_oldest_expired_attempting_age_seconds',
        'Age in seconds of the oldest lease-expired attempting outbox row awaiting ambiguity reconciliation.',
        'gauge',
        [{ labels: {}, value: Math.max(0, Math.floor(q.outbox.oldestExpiredAttemptingAgeMs / 1000)) }],
      );
    }
    pushMetric(
      'botmux_cluster_durable_control_operations_rows',
      'Durable session control operation row counts by state.',
      'gauge',
      [
        { labels: { state: 'pending' }, value: q.controlOperations.pending },
        { labels: { state: 'attempting' }, value: q.controlOperations.attempting },
        { labels: { state: 'ambiguous' }, value: q.controlOperations.ambiguous },
        { labels: { state: 'completed' }, value: q.controlOperations.completed },
      ],
    );
    if (q.controlOperations.oldestAmbiguousAgeMs !== undefined) {
      pushMetric(
        'botmux_cluster_durable_control_operations_oldest_ambiguous_age_seconds',
        'Age in seconds of the oldest ambiguous durable control operation.',
        'gauge',
        [{ labels: {}, value: Math.max(0, Math.floor(q.controlOperations.oldestAmbiguousAgeMs / 1000)) }],
      );
    }
    pushMetric(
      'botmux_cluster_durable_queues_alert',
      'Overall durable coordination queue health alert level (0=ok, 1=warning, 2=critical).',
      'gauge',
      [{ labels: {}, value: q.alertLevel === 'critical' ? 2 : q.alertLevel === 'warning' ? 1 : 0 }],
    );
    if (q.retentionGc?.lastInboxDeleted !== undefined) {
      pushMetric(
        'botmux_cluster_durable_queue_gc_last_deleted',
        'Completed inbox rows deleted in the most recent durable queue retention GC pass.',
        'gauge',
        [{ labels: { table: 'inbox' }, value: q.retentionGc.lastInboxDeleted }],
      );
    }
    if (q.retentionGc?.lastSweepAt !== undefined) {
      pushMetric(
        'botmux_cluster_durable_queue_gc_last_sweep_timestamp_seconds',
        'Unix timestamp in seconds of the most recent durable queue retention GC pass.',
        'gauge',
        [{ labels: {}, value: Math.floor(q.retentionGc.lastSweepAt / 1000) }],
      );
    }
  }

  return `${lines.join('\n')}\n`;
}
