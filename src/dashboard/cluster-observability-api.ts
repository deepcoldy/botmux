import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DurableCoordinationStore } from '../services/durable-coordination.js';
import {
  collectClusterOverview,
  formatClusterMetricsPrometheus,
  listClusterScheduleClaims,
  validateObservabilitySegment,
  type ClusterCoordinationMode,
  type ClusterLocalFallbackInput,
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
  onWarn?(message: string): void;
}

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
        ...(includeExpired !== undefined ? { includeExpired } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      deps.jsonRes(res, 200, {
        ok: true,
        coordinationMode: deps.coordinationMode,
        localReplicaId: deps.localReplicaId,
        ...result,
      });
      return true;
    } catch (error) {
      deps.onWarn?.(
        `listClusterScheduleClaims failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      deps.jsonRes(res, 503, { ok: false, error: 'cluster_schedule_claims_unavailable' });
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
    onWarn: deps.onWarn,
  });

  if (deps.coordinationMode === 'primary' && overview.degradedSections.length >= 3) {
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
      summary: overview.replicas.summary,
      resources: overview.resources,
      sessions: overview.sessions,
      schedules: {
        supported: overview.schedules.supported,
        activeClaims: overview.schedules.activeClaims,
        expiredClaims: overview.schedules.expiredClaims,
        quarantined: overview.schedules.quarantined,
        byReplica: overview.schedules.byReplica,
        byApp: overview.schedules.byApp,
        truncated: overview.schedules.truncated,
      },
      degradedSections: overview.degradedSections,
    });
    return true;
  }

  deps.jsonRes(res, 200, {
    ok: true,
    ...overview,
  });
  return true;
}
