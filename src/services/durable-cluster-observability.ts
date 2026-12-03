import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
} from './durable-coordination.js';
import {
  aggregateReplicaCluster,
  createDurableReplicaPoolRegistry,
  durableReplicaControlKey,
  normalizeReplicaId,
  parseDurableReplicaControlState,
  type AggregatedReplicaSnapshot,
  type DurableReplicaClusterSnapshot,
  type DurableReplicaNodeState,
} from './durable-replica-pool.js';
import { listDurableSessionPages } from './durable-session-list.js';
import {
  DURABLE_SCHEDULE_FIRE_GC_LEASE_KEY,
  DURABLE_SCHEDULE_FIRE_PREFIX,
  durableScheduleFireKey,
  parseDurableScheduleFireRecord,
  type DurableScheduleFireRecord,
} from './durable-schedule-coordinator.js';

export const CLUSTER_READINESS_CACHE_TTL_DEFAULT_MS = 2_000;
export const CLUSTER_READINESS_ERROR_CACHE_TTL_MAX_MS = 1_000;
export const CLUSTER_READINESS_PROBE_TIMEOUT_DEFAULT_MS = 1_500;
export const CLUSTER_SESSIONS_PAGE_LIMIT_DEFAULT = 250;
export const CLUSTER_SESSIONS_MAX_PAGES_DEFAULT = 64;
export const CLUSTER_SCHEDULES_PAGE_LIMIT_DEFAULT = 250;
export const CLUSTER_SCHEDULES_MAX_PAGES_DEFAULT = 32;
export const CLUSTER_RECENT_SCHEDULE_CLAIMS_DEFAULT = 20;
export const CLUSTER_PROMETHEUS_MAX_SERIES_PER_FAMILY = 200;

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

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
}

export interface ClusterScheduleClaimView {
  larkAppId: string;
  taskId: string;
  occurrenceKey: string;
  ownerReplicaId: string;
  runId: string;
  claimedAt: number;
  expiresAt: number;
  expired: boolean;
  plannedNextRunAt?: string;
  admittedAt?: number;
  settlementOutcome?: 'ok' | 'error' | 'skipped';
  settledAt?: number;
}

export interface ClusterScheduleReplicaSummary {
  replicaId: string;
  activeClaims: number;
  lastClaimedAt: number;
}

export interface ClusterScheduleAppSummary {
  larkAppId: string;
  activeClaims: number;
}

export interface ClusterScheduleClaimsSummary {
  supported: boolean;
  activeClaims: number;
  expiredClaims: number;
  quarantined: number;
  byReplica: ClusterScheduleReplicaSummary[];
  byApp: ClusterScheduleAppSummary[];
  recentClaims: ClusterScheduleClaimView[];
  truncated: boolean;
}

export interface ClusterDegradedSection {
  section: 'replicas' | 'sessions' | 'schedules';
  error: string;
}

export interface ClusterObservabilityOverview {
  observedAt: number;
  coordinationMode: ClusterCoordinationMode;
  localReplicaId: string;
  replicas: DurableReplicaClusterSnapshot;
  resources: ClusterAggregateResources;
  sessions: ClusterDurableSessionsSummary;
  schedules: ClusterScheduleClaimsSummary;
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
  versionTag?: string;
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
  const trimmed = value.trim();
  if (!trimmed || !SAFE_SEGMENT_RE.test(trimmed) || trimmed.includes('::')) {
    throw new Error(`invalid_${name}`);
  }
  return trimmed;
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

function sanitizeSectionError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  if (/^[a-z0-9_:-]{1,96}$/i.test(raw)) return raw;
  return fallback;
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
  if (!Number.isSafeInteger(probeTimeoutMs) || probeTimeoutMs < 1) {
    throw new Error('probeTimeoutMs must be a positive safe integer');
  }

  let cached: { snapshot: ReplicaReadinessSnapshot; expiresAt: number } | undefined;
  let inFlight: Promise<ReplicaReadinessSnapshot> | undefined;

  async function probeStore(): Promise<ReplicaReadinessSnapshot> {
    if (!input.store) {
      return { ready: false, mode: 'primary', status: 'unavailable' };
    }
    try {
      const raced = await raceWithTimeout(input.store.readAuxiliaryState(controlKey), probeTimeoutMs);
      if (raced.kind === 'timed_out') {
        input.onWarn?.(`readiness probe timed out after ${probeTimeoutMs}ms for ${normalizedReplicaId}`);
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
        `readiness probe failed for ${normalizedReplicaId}: `
        + `${error instanceof Error ? error.message : String(error)}`,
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
      if (cached && ts < cached.expiresAt) {
        return cached.snapshot;
      }
      if (!inFlight) {
        const task = probeStore().then(snapshot => {
          const ttl = snapshot.status === 'unavailable'
            ? Math.min(cacheTtlMs, CLUSTER_READINESS_ERROR_CACHE_TTL_MAX_MS)
            : cacheTtlMs;
          if (ttl > 0) {
            cached = { snapshot, expiresAt: now() + ttl };
          }
          return snapshot;
        }).finally(() => {
          if (inFlight === task) inFlight = undefined;
        });
        inFlight = task;
      }
      const result = await inFlight;
      if (input.isShuttingDown()) {
        return { ready: false, mode: input.coordinationMode, status: 'shutting_down' };
      }
      return result;
    },
    invalidate(): void {
      cached = undefined;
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

function buildLocalReplicaSnapshot(
  localFallback: ClusterLocalFallbackInput,
  now: number,
  botAppIdFilter?: string,
): DurableReplicaClusterSnapshot {
  const host = localFallback.sampleHostMetrics?.();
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
    ...(localFallback.versionTag ? { versionTag: localFallback.versionTag } : {}),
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
    ...(localFallback.versionTag ? { versionTag: localFallback.versionTag } : {}),
    startedAt: localFallback.startedAt,
    heartbeatAt: now,
    expiresAt: now + 60_000,
    appliedControlGeneration: 0,
  });
  return aggregateReplicaCluster({
    nodes,
    controls: [],
    now,
    ...(botAppIdFilter ? { botAppIdFilter } : {}),
  });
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
  store: Pick<DurableCoordinationStore, 'listSessions'>,
  options?: {
    larkAppId?: string;
    pageLimit?: number;
    maxPages?: number;
  },
): Promise<ClusterDurableSessionsSummary> {
  if (!store.listSessions) {
    return { supported: false, total: 0, active: 0, closed: 0, quarantined: 0, byApp: [], truncated: false };
  }
  const pageLimit = options?.pageLimit ?? CLUSTER_SESSIONS_PAGE_LIMIT_DEFAULT;
  const maxPages = options?.maxPages ?? CLUSTER_SESSIONS_MAX_PAGES_DEFAULT;
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000) {
    throw new Error('pageLimit must be an integer between 1 and 1000');
  }
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new Error('maxPages must be a positive safe integer');
  }
  const appFilter = options?.larkAppId ? validateObservabilitySegment(options.larkAppId, 'larkAppId') : undefined;

  let total = 0;
  let active = 0;
  let closed = 0;
  let quarantined = 0;
  let pagesRead = 0;
  let truncated = false;
  const byApp = new Map<string, ClusterAppSessionCount>();

  for await (const page of listDurableSessionPages(store, {
    limit: pageLimit,
    omitHistory: true,
    ...(appFilter ? { larkAppId: appFilter } : {}),
  })) {
    pagesRead += 1;
    if (pagesRead > maxPages) {
      truncated = true;
      break;
    }
    for (const rec of page) {
      const value = rec.value;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        quarantined += 1;
        continue;
      }
      const session = (value as Record<string, unknown>).session;
      if (!session || typeof session !== 'object' || Array.isArray(session)) {
        quarantined += 1;
        continue;
      }
      const rawSession = session as Record<string, unknown>;
      const status = rawSession.status;
      const larkAppId = typeof rawSession.larkAppId === 'string' ? rawSession.larkAppId.trim() : '';
      if ((status !== 'active' && status !== 'closed') || !larkAppId) {
        quarantined += 1;
        continue;
      }
      // Always re-apply filter client-side per DurableSessionListHints contract.
      if (appFilter && larkAppId !== appFilter) continue;

      total += 1;
      if (status === 'closed') closed += 1;
      else active += 1;
      let bucket = byApp.get(larkAppId);
      if (!bucket) {
        bucket = { larkAppId, total: 0, active: 0, closed: 0 };
        byApp.set(larkAppId, bucket);
      }
      bucket.total += 1;
      if (status === 'closed') bucket.closed += 1;
      else bucket.active += 1;
    }
  }

  return {
    supported: true,
    total,
    active,
    closed,
    quarantined,
    byApp: [...byApp.values()].sort((a, b) => a.larkAppId.localeCompare(b.larkAppId)),
    truncated,
  };
}

function toScheduleClaimView(record: DurableScheduleFireRecord, now: number): ClusterScheduleClaimView {
  return {
    larkAppId: record.larkAppId,
    taskId: record.taskId,
    occurrenceKey: record.occurrenceKey,
    ownerReplicaId: record.ownerReplicaId,
    runId: record.runId,
    claimedAt: record.claimedAt,
    expiresAt: record.expiresAt,
    expired: record.expiresAt <= now,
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

async function scanScheduleFirePrefix(
  store: Pick<DurableCoordinationStore, 'listAuxiliaryStates'>,
  input: {
    prefix: string;
    pageLimit: number;
    maxPages: number;
    onRecord: (record: DurableScheduleFireRecord) => void;
    onQuarantine: () => void;
  },
): Promise<{ supported: boolean; truncated: boolean }> {
  if (!store.listAuxiliaryStates) {
    return { supported: false, truncated: false };
  }
  let afterStateKey: string | undefined;
  for (let page = 0; page < input.maxPages; page += 1) {
    const res = await store.listAuxiliaryStates({
      prefix: input.prefix,
      ...(afterStateKey ? { afterStateKey } : {}),
      limit: input.pageLimit,
    });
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
    if (afterStateKey !== undefined && res.nextStateKey <= afterStateKey) {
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
  },
): Promise<ClusterScheduleClaimsSummary> {
  const ts = options?.now ?? Date.now();
  const pageLimit = options?.pageLimit ?? CLUSTER_SCHEDULES_PAGE_LIMIT_DEFAULT;
  const maxPages = options?.maxPages ?? CLUSTER_SCHEDULES_MAX_PAGES_DEFAULT;
  const recentLimit = options?.recentLimit ?? CLUSTER_RECENT_SCHEDULE_CLAIMS_DEFAULT;
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000) {
    throw new Error('pageLimit must be an integer between 1 and 1000');
  }
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new Error('maxPages must be a positive safe integer');
  }
  if (!Number.isSafeInteger(recentLimit) || recentLimit < 0 || recentLimit > 200) {
    throw new Error('recentLimit must be an integer between 0 and 200');
  }
  const appFilter = options?.larkAppId ? validateObservabilitySegment(options.larkAppId, 'larkAppId') : undefined;
  const prefix = appFilter
    ? `${DURABLE_SCHEDULE_FIRE_PREFIX}${appFilter}::`
    : DURABLE_SCHEDULE_FIRE_PREFIX;

  let activeClaims = 0;
  let expiredClaims = 0;
  let quarantined = 0;
  const byReplica = new Map<string, ClusterScheduleReplicaSummary>();
  const byApp = new Map<string, ClusterScheduleAppSummary>();
  const activeViews: ClusterScheduleClaimView[] = [];

  const scan = await scanScheduleFirePrefix(store, {
    prefix,
    pageLimit,
    maxPages,
    onQuarantine: () => { quarantined += 1; },
    onRecord: parsed => {
      if (appFilter && parsed.larkAppId !== appFilter) return;
      if (parsed.expiresAt <= ts) {
        expiredClaims += 1;
        return;
      }
      activeClaims += 1;
      let rep = byReplica.get(parsed.ownerReplicaId);
      if (!rep) {
        rep = { replicaId: parsed.ownerReplicaId, activeClaims: 0, lastClaimedAt: parsed.claimedAt };
        byReplica.set(parsed.ownerReplicaId, rep);
      }
      rep.activeClaims += 1;
      if (parsed.claimedAt > rep.lastClaimedAt) rep.lastClaimedAt = parsed.claimedAt;

      let app = byApp.get(parsed.larkAppId);
      if (!app) {
        app = { larkAppId: parsed.larkAppId, activeClaims: 0 };
        byApp.set(parsed.larkAppId, app);
      }
      app.activeClaims += 1;

      if (recentLimit > 0) {
        activeViews.push(toScheduleClaimView(parsed, ts));
      }
    },
  });

  if (!scan.supported) {
    return {
      supported: false,
      activeClaims: 0,
      expiredClaims: 0,
      quarantined: 0,
      byReplica: [],
      byApp: [],
      recentClaims: [],
      truncated: false,
    };
  }

  activeViews.sort(compareClaimsNewestFirst);
  return {
    supported: true,
    activeClaims,
    expiredClaims,
    quarantined,
    byReplica: [...byReplica.values()].sort((a, b) => a.replicaId.localeCompare(b.replicaId)),
    byApp: [...byApp.values()].sort((a, b) => a.larkAppId.localeCompare(b.larkAppId)),
    recentClaims: activeViews.slice(0, recentLimit),
    truncated: scan.truncated,
  };
}

export async function listClusterScheduleClaims(
  store: Pick<DurableCoordinationStore, 'listAuxiliaryStates'>,
  options?: {
    now?: number;
    larkAppId?: string;
    taskId?: string;
    includeExpired?: boolean;
    limit?: number;
    pageLimit?: number;
    maxPages?: number;
  },
): Promise<ClusterScheduleClaimsListResult> {
  const ts = options?.now ?? Date.now();
  const limit = options?.limit ?? 50;
  const pageLimit = options?.pageLimit ?? CLUSTER_SCHEDULES_PAGE_LIMIT_DEFAULT;
  const maxPages = options?.maxPages ?? CLUSTER_SCHEDULES_MAX_PAGES_DEFAULT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new Error('invalid_limit');
  }
  const appFilter = options?.larkAppId ? validateObservabilitySegment(options.larkAppId, 'larkAppId') : undefined;
  const taskFilter = options?.taskId ? validateObservabilitySegment(options.taskId, 'taskId') : undefined;
  if (taskFilter && !appFilter) {
    throw new Error('task_id_requires_lark_app_id');
  }
  const includeExpired = options?.includeExpired === true;
  const prefix = appFilter
    ? taskFilter
      ? `${DURABLE_SCHEDULE_FIRE_PREFIX}${appFilter}::${taskFilter}::`
      : `${DURABLE_SCHEDULE_FIRE_PREFIX}${appFilter}::`
    : DURABLE_SCHEDULE_FIRE_PREFIX;

  const matched: ClusterScheduleClaimView[] = [];
  let quarantinedCount = 0;

  const scan = await scanScheduleFirePrefix(store, {
    prefix,
    pageLimit,
    maxPages,
    onQuarantine: () => { quarantinedCount += 1; },
    onRecord: parsed => {
      if (appFilter && parsed.larkAppId !== appFilter) return;
      if (taskFilter && parsed.taskId !== taskFilter) return;
      if (!includeExpired && parsed.expiresAt <= ts) return;
      matched.push(toScheduleClaimView(parsed, ts));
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

  matched.sort(compareClaimsNewestFirst);
  return {
    observedAt: ts,
    supported: true,
    claims: matched.slice(0, limit),
    totalMatched: matched.length,
    quarantinedCount,
    truncated: scan.truncated,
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
  schedulePageLimit?: number;
  scheduleMaxPages?: number;
  onWarn?(message: string): void;
}): Promise<ClusterObservabilityOverview> {
  const nowFn = input.now ?? Date.now;
  const ts = nowFn();
  const appFilter = input.larkAppId ? validateObservabilitySegment(input.larkAppId, 'larkAppId') : undefined;

  if (input.coordinationMode !== 'primary' || !input.store) {
    const replicas = buildLocalReplicaSnapshot(input.localFallback, ts, appFilter);
    return {
      observedAt: ts,
      coordinationMode: input.coordinationMode,
      localReplicaId: input.localReplicaId,
      replicas,
      resources: aggregateClusterResources(replicas.replicas),
      sessions: summarizeLocalSessions(input.localFallback.listLocalSessions?.(), appFilter),
      schedules: {
        supported: false,
        activeClaims: 0,
        expiredClaims: 0,
        quarantined: 0,
        byReplica: [],
        byApp: [],
        recentClaims: [],
        truncated: false,
      },
      degradedSections: [],
    };
  }

  const store = input.store;
  const degradedSections: ClusterDegradedSection[] = [];
  const registry = createDurableReplicaPoolRegistry({
    store,
    ownerId: `cluster-observability:${input.localReplicaId}`,
    now: () => ts,
  });

  const [replicasRes, sessionsRes, schedulesRes] = await Promise.all([
    registry.listClusterSnapshot({
      ...(appFilter ? { botAppIdFilter: appFilter } : {}),
      onQuarantine: (stateKey, error) => {
        input.onWarn?.(
          `quarantined replica record ${stateKey}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    ),
    summarizeDurableSessions(store, {
      ...(appFilter ? { larkAppId: appFilter } : {}),
      ...(input.sessionPageLimit !== undefined ? { pageLimit: input.sessionPageLimit } : {}),
      ...(input.sessionMaxPages !== undefined ? { maxPages: input.sessionMaxPages } : {}),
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
    }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    ),
  ]);

  let replicas: DurableReplicaClusterSnapshot;
  if (replicasRes.ok) {
    replicas = replicasRes.value;
  } else {
    degradedSections.push({
      section: 'replicas',
      error: sanitizeSectionError(replicasRes.error, 'replica_pool_unavailable'),
    });
    replicas = aggregateReplicaCluster({ nodes: [], controls: [], now: ts, quarantinedCount: 0 });
  }

  let sessions: ClusterDurableSessionsSummary;
  if (sessionsRes.ok) {
    sessions = sessionsRes.value;
  } else {
    degradedSections.push({
      section: 'sessions',
      error: sanitizeSectionError(sessionsRes.error, 'durable_sessions_unavailable'),
    });
    sessions = { supported: false, total: 0, active: 0, closed: 0, quarantined: 0, byApp: [], truncated: false };
  }

  let schedules: ClusterScheduleClaimsSummary;
  if (schedulesRes.ok) {
    schedules = schedulesRes.value;
  } else {
    degradedSections.push({
      section: 'schedules',
      error: sanitizeSectionError(schedulesRes.error, 'durable_schedules_unavailable'),
    });
    schedules = {
      supported: false,
      activeClaims: 0,
      expiredClaims: 0,
      quarantined: 0,
      byReplica: [],
      byApp: [],
      recentClaims: [],
      truncated: false,
    };
  }

  return {
    observedAt: ts,
    coordinationMode: input.coordinationMode,
    localReplicaId: input.localReplicaId,
    replicas,
    resources: aggregateClusterResources(replicas.replicas),
    sessions,
    schedules,
    degradedSections,
  };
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
 */
export function formatClusterMetricsPrometheus(
  overview: ClusterObservabilityOverview,
  options?: { maxSeriesPerFamily?: number },
): string {
  const maxSeries = options?.maxSeriesPerFamily ?? CLUSTER_PROMETHEUS_MAX_SERIES_PER_FAMILY;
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

  pushMetric('botmux_cluster_info', 'BotMux cluster coordination metadata.', 'gauge', [
    {
      labels: {
        coordination_mode: overview.coordinationMode,
        local_replica_id: overview.localReplicaId,
      },
      value: 1,
    },
  ]);

  const s = overview.replicas.summary;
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

  pushMetric('botmux_cluster_quarantined_records', 'Malformed coordination records quarantined during read.', 'gauge', [
    { labels: { source: 'replicas' }, value: overview.replicas.quarantinedCount },
    { labels: { source: 'sessions' }, value: overview.sessions.quarantined },
    { labels: { source: 'schedules' }, value: overview.schedules.quarantined },
  ]);

  pushMetric('botmux_cluster_degraded_sections', 'Number of observability sections currently degraded.', 'gauge', [
    { value: overview.degradedSections.length },
  ]);

  const reps = overview.replicas.replicas.slice(0, maxSeries);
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

  if (overview.sessions.supported) {
    pushMetric('botmux_cluster_durable_sessions', 'Canonical session counts in shared coordination store.', 'gauge', [
      { labels: { status: 'active' }, value: overview.sessions.active },
      { labels: { status: 'closed' }, value: overview.sessions.closed },
    ]);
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

  if (overview.schedules.supported) {
    pushMetric('botmux_cluster_schedule_claims', 'Cross-replica schedule fire claims by expiry state.', 'gauge', [
      { labels: { state: 'active' }, value: overview.schedules.activeClaims },
      { labels: { state: 'expired' }, value: overview.schedules.expiredClaims },
    ]);
    pushMetric(
      'botmux_cluster_schedule_claims_by_replica',
      'Active cross-replica schedule fire claims grouped by owning replica.',
      'gauge',
      overview.schedules.byReplica.map(r => ({
        labels: { replica_id: r.replicaId },
        value: r.activeClaims,
      })),
    );
  }

  return `${lines.join('\n')}\n`;
}
