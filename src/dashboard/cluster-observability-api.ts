import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DurableCoordinationStore } from '../services/durable-coordination.js';
import {
  CLUSTER_OBSERVABILITY_TIMEOUT_DEFAULT_MS,
  collectClusterOverview,
  formatClusterMetricsPrometheus,
  listClusterScheduleClaims,
  redactObservabilityDiagnostic,
  validateObservabilitySegment,
  type ClusterCoordinationMode,
  type ClusterLocalFallbackInput,
  type ClusterScheduleClaimState,
  type ReplicaReadinessProbe,
} from '../services/durable-cluster-observability.js';

export interface ReplicaReadinessProbeHttpDeps {
  probe: ReplicaReadinessProbe;
  jsonRes(res: ServerResponse, status: number, body: unknown): void;
}

export interface ClusterObservabilityApiDeps {
  coordinationMode: ClusterCoordinationMode;
  localReplicaId: string;
  store?: DurableCoordinationStore;
  localFallback: ClusterLocalFallbackInput;
  isAuthorized(req: IncomingMessage): boolean;
  jsonRes(res: ServerResponse, status: number, body: unknown): void;
  now?: () => number;
  timeoutMs?: number;
  sessionCapacityLimit?: number;
  onWarn?(message: string): void;
}

const VALID_SCHEDULE_STATES = new Set<ClusterScheduleClaimState | 'all'>([
  'all',
  'live_fence',
  'reclaimable',
  'settled_retained',
  'gc_eligible',
]);

function prefersPrometheus(req: IncomingMessage, formatParam: string | null): 'prometheus' | 'json' | 'invalid' {
  if (formatParam !== null) {
    const normalized = formatParam.trim().toLowerCase();
    if (normalized === 'prometheus') return 'prometheus';
    if (normalized === 'json') return 'json';
    return 'invalid';
  }
  const accept = typeof req.headers.accept === 'string' ? req.headers.accept.toLowerCase() : '';
  if (!accept || accept.includes('application/json')) return 'json';
  if (accept.includes('application/openmetrics-text') || accept.includes('text/plain')) {
    return 'prometheus';
  }
  return 'json';
}

function parseOptionalBoolean(raw: string | null): boolean | undefined | 'invalid' {
  if (raw === null) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return 'invalid';
}

function attachClientDisconnectAbort(
  req: IncomingMessage,
  res: ServerResponse,
): { signal: AbortSignal; detach: () => void } {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort(new Error('observability_aborted'));
  };
  const onResClose = () => {
    if (!res.writableEnded) abort();
  };
  if (typeof req.on === 'function') req.on('aborted', abort);
  if (typeof res.on === 'function') res.on('close', onResClose);
  // The request may already be gone before this handler attaches (the Dashboard
  // router awaits before reaching us, and a closed connection emits no future
  // event to a new listener). Seed the aborted state so no scan runs for it.
  if (req.aborted || res.destroyed) abort();
  return {
    signal: controller.signal,
    detach: () => {
      if (typeof req.off === 'function') req.off('aborted', abort);
      else if (typeof req.removeListener === 'function') req.removeListener('aborted', abort);
      if (typeof res.off === 'function') res.off('close', onResClose);
      else if (typeof res.removeListener === 'function') res.removeListener('close', onResClose);
    },
  };
}

/**
 * Unauthenticated drain-aware readiness probe (`GET/HEAD /__ready`) for load balancers
 * and orchestrators. Intentionally exposes only minimal readiness status (never replicaId,
 * hostnames, or internal store error messages).
 */
export async function handleReplicaReadinessProbe(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ReplicaReadinessProbeHttpDeps,
): Promise<boolean> {
  if (url.pathname !== '/__ready') return false;
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    deps.jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }
  const snapshot = await deps.probe.check();
  const status = snapshot.ready ? 200 : 503;
  if (req.method === 'HEAD') {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end();
    return true;
  }
  deps.jsonRes(res, status, {
    ok: snapshot.ready,
    ready: snapshot.ready,
    mode: snapshot.mode,
    status: snapshot.status,
  });
  return true;
}

/**
 * Authenticated read-only cluster observability endpoints:
 * - `GET /api/cluster/overview`
 * - `GET /api/cluster/metrics` (JSON or Prometheus 0.0.4 text exposition)
 * - `GET /api/cluster/schedule-claims`
 */
export async function handleClusterObservabilityApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ClusterObservabilityApiDeps,
): Promise<boolean> {
  if (
    url.pathname !== '/api/cluster/overview'
    && url.pathname !== '/api/cluster/metrics'
    && url.pathname !== '/api/cluster/schedule-claims'
  ) {
    return false;
  }
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    deps.jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }
  if (!deps.isAuthorized(req)) {
    deps.jsonRes(res, 403, { ok: false, error: 'cluster_observability_auth_required' });
    return true;
  }

  const rawAppId = url.searchParams.get('larkAppId');
  let larkAppId: string | undefined;
  if (rawAppId !== null && rawAppId.trim() !== '') {
    try {
      larkAppId = validateObservabilitySegment(rawAppId, 'larkAppId');
    } catch {
      deps.jsonRes(res, 400, { ok: false, error: 'invalid_lark_app_id' });
      return true;
    }
  }

  const timeoutMs = deps.timeoutMs ?? CLUSTER_OBSERVABILITY_TIMEOUT_DEFAULT_MS;
  const disconnect = attachClientDisconnectAbort(req, res);

  try {
    // Already disconnected before attachment: never touch the coordination store.
    if (disconnect.signal.aborted) return true;

    if (url.pathname === '/api/cluster/schedule-claims') {
      const rawTaskId = url.searchParams.get('taskId');
      let taskId: string | undefined;
      if (rawTaskId !== null && rawTaskId.trim() !== '') {
        try {
          taskId = validateObservabilitySegment(rawTaskId, 'taskId');
        } catch {
          deps.jsonRes(res, 400, { ok: false, error: 'invalid_task_id' });
          return true;
        }
      }
      if (taskId && !larkAppId) {
        deps.jsonRes(res, 400, { ok: false, error: 'task_id_requires_lark_app_id' });
        return true;
      }
      const rawState = url.searchParams.get('state');
      let stateFilter: ClusterScheduleClaimState | 'all' | undefined;
      if (rawState !== null && rawState.trim() !== '') {
        const normalized = rawState.trim().toLowerCase() as ClusterScheduleClaimState | 'all';
        if (!VALID_SCHEDULE_STATES.has(normalized)) {
          deps.jsonRes(res, 400, { ok: false, error: 'invalid_state' });
          return true;
        }
        stateFilter = normalized;
      }
      const includeSettled = parseOptionalBoolean(url.searchParams.get('includeSettled'));
      if (includeSettled === 'invalid') {
        deps.jsonRes(res, 400, { ok: false, error: 'invalid_include_settled' });
        return true;
      }
      const includeExpired = parseOptionalBoolean(url.searchParams.get('includeExpired'));
      if (includeExpired === 'invalid') {
        deps.jsonRes(res, 400, { ok: false, error: 'invalid_include_expired' });
        return true;
      }
      const rawLimit = url.searchParams.get('limit');
      let limit: number | undefined;
      if (rawLimit !== null && rawLimit.trim() !== '') {
        if (!/^\d+$/.test(rawLimit.trim())) {
          deps.jsonRes(res, 400, { ok: false, error: 'invalid_limit' });
          return true;
        }
        const parsed = Number(rawLimit.trim());
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) {
          deps.jsonRes(res, 400, { ok: false, error: 'invalid_limit' });
          return true;
        }
        limit = parsed;
      }

      if (deps.coordinationMode !== 'primary' || !deps.store) {
        deps.jsonRes(res, 200, {
          ok: true,
          coordinationMode: deps.coordinationMode,
          localReplicaId: deps.localReplicaId,
          observedAt: deps.now?.() ?? Date.now(),
          supported: false,
          claims: [],
          totalMatched: 0,
          quarantinedCount: 0,
          truncated: false,
        });
        return true;
      }

      try {
        const result = await listClusterScheduleClaims(deps.store, {
          now: deps.now?.() ?? Date.now(),
          ...(larkAppId ? { larkAppId } : {}),
          ...(taskId ? { taskId } : {}),
          ...(stateFilter ? { state: stateFilter } : {}),
          ...(includeSettled !== undefined ? { includeSettled } : {}),
          ...(includeExpired !== undefined ? { includeExpired } : {}),
          ...(limit !== undefined ? { limit } : {}),
          signal: disconnect.signal,
          timeoutMs,
        });
        if (disconnect.signal.aborted || res.destroyed || res.writableEnded) return true;
        deps.jsonRes(res, 200, {
          ok: true,
          coordinationMode: deps.coordinationMode,
          localReplicaId: deps.localReplicaId,
          ...result,
        });
        return true;
      } catch (error) {
        if (disconnect.signal.aborted || res.destroyed || res.writableEnded) return true;
        const message = error instanceof Error ? error.message : String(error);
        deps.onWarn?.(
          `listClusterScheduleClaims failed: ${redactObservabilityDiagnostic(message)}`,
        );
        deps.jsonRes(res, 503, {
          ok: false,
          error: message === 'observability_timeout'
            ? 'cluster_schedule_claims_timeout'
            : 'cluster_schedule_claims_unavailable',
        });
        return true;
      }
    }

    const format = url.pathname === '/api/cluster/metrics'
      ? prefersPrometheus(req, url.searchParams.get('format'))
      : 'json';
    if (format === 'invalid') {
      deps.jsonRes(res, 400, { ok: false, error: 'invalid_format' });
      return true;
    }

    const overview = await collectClusterOverview({
      coordinationMode: deps.coordinationMode,
      localReplicaId: deps.localReplicaId,
      ...(deps.store ? { store: deps.store } : {}),
      localFallback: deps.localFallback,
      ...(larkAppId ? { larkAppId } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.sessionCapacityLimit !== undefined ? { sessionCapacityLimit: deps.sessionCapacityLimit } : {}),
      signal: disconnect.signal,
      timeoutMs,
      onWarn: deps.onWarn,
    });

    if (disconnect.signal.aborted || res.destroyed || res.writableEnded) return true;

    const failedSections = overview.degradedSections.filter(d => d.reason !== 'truncated');
    const coreFailedSections = failedSections.filter(d => d.section !== 'queues');
    if (deps.coordinationMode === 'primary' && coreFailedSections.length >= 3) {
      if (format === 'prometheus') {
        res.writeHead(503, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end('# cluster observability unavailable\n');
        return true;
      }
      deps.jsonRes(res, 503, {
        ok: false,
        error: 'cluster_observability_unavailable',
        degradedSections: overview.degradedSections,
      });
      return true;
    }

    if (format === 'prometheus') {
      const body = formatClusterMetricsPrometheus(overview);
      res.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return true;
    }

    if (url.pathname === '/api/cluster/metrics') {
      deps.jsonRes(res, 200, {
        ok: true,
        observedAt: overview.observedAt,
        coordinationMode: overview.coordinationMode,
        localReplicaId: overview.localReplicaId,
        scope: overview.scope,
        summary: overview.replicas ? overview.replicas.summary : null,
        resources: overview.resources,
        sessions: overview.sessions,
        schedules: {
          supported: overview.schedules.supported,
          liveFenceClaims: overview.schedules.liveFenceClaims,
          settledRetainedClaims: overview.schedules.settledRetainedClaims,
          reclaimableClaims: overview.schedules.reclaimableClaims,
          gcEligibleClaims: overview.schedules.gcEligibleClaims,
          quarantined: overview.schedules.quarantined,
          byReplica: overview.schedules.byReplica,
          byApp: overview.schedules.byApp,
          truncated: overview.schedules.truncated,
        },
        ...(overview.queues ? { queues: overview.queues } : {}),
        degradedSections: overview.degradedSections,
      });
      return true;
    }

    deps.jsonRes(res, 200, {
      ok: true,
      ...overview,
    });
    return true;
  } finally {
    disconnect.detach();
  }
}
