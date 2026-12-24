import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  aggregateReplicaCluster,
  normalizeReplicaId,
  type createDurableReplicaPoolRegistry,
  type DurableReplicaNodeState,
  type ReplicaControlMode,
} from '../services/durable-replica-pool.js';

export type DurableReplicaPoolRegistry = ReturnType<typeof createDurableReplicaPoolRegistry>;

export interface ReplicaPoolLocalFallbackDeps {
  localReplicaId: string;
  /**
   * Static tag or a lazy reader. The reader is invoked only when the local
   * fallback snapshot is actually built (i.e. the route matched and primary
   * registry is unavailable), so constructing deps for an unrelated request
   * never runs the synchronous version derivation.
   */
  versionTag?: string | (() => string);
  startedAt: number;
  now?: () => number;
  listLocalBots(): Array<{
    larkAppId: string;
    activeSessions: number;
    activeTurns: number;
  }>;
  sampleHostMetrics?(): {
    cpuPercent?: number;
    memoryUsedBytes?: number;
    memoryLimitBytes?: number;
  };
}

export interface ReplicaPoolApiDeps {
  coordinationMode: 'disabled' | 'shadow' | 'primary';
  localReplicaId: string;
  registry?: DurableReplicaPoolRegistry;
  localFallback: ReplicaPoolLocalFallbackDeps;
  isAdminAuthorized(req: IncomingMessage): boolean;
  enforceControlCsrf(req: IncomingMessage, res: ServerResponse): boolean;
  resolveActor?(req: IncomingMessage): string | undefined;
  readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown>;
  isBodyTooLarge(error: unknown): boolean;
  jsonRes(res: ServerResponse, status: number, body: unknown): void;
  onWarn?(message: string): void;
}

const REPLICA_ACTION_RE = /^\/api\/replicas\/([^/]+)\/(drain|resume)$/;

function decodePathSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

export async function handleReplicaPoolApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ReplicaPoolApiDeps,
): Promise<boolean> {
  if (url.pathname === '/api/replicas') {
    if (req.method !== 'GET') {
      deps.jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    }
    const botAppIdFilter = url.searchParams.get('larkAppId')?.trim() || undefined;
    if (deps.coordinationMode !== 'primary' || !deps.registry) {
      const now = deps.localFallback.now?.() ?? Date.now();
      const host = deps.localFallback.sampleHostMetrics?.();
      const versionTag = typeof deps.localFallback.versionTag === 'function'
        ? deps.localFallback.versionTag()
        : deps.localFallback.versionTag;
      const nodes: DurableReplicaNodeState[] = deps.localFallback.listLocalBots().map(bot => ({
        version: 1,
        type: 'botmux.replica-pool.node',
        replicaId: deps.localFallback.localReplicaId,
        component: 'bot',
        larkAppId: bot.larkAppId,
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: bot.activeSessions,
        activeTurns: bot.activeTurns,
        ...(versionTag ? { versionTag } : {}),
        startedAt: deps.localFallback.startedAt,
        heartbeatAt: now,
        expiresAt: now + 60_000,
        appliedControlGeneration: 0,
      }));
      nodes.push({
        version: 1,
        type: 'botmux.replica-pool.node',
        replicaId: deps.localFallback.localReplicaId,
        component: 'host',
        status: 'serving',
        claimPausedReason: 'none',
        activeSessions: 0,
        activeTurns: 0,
        ...(host?.cpuPercent !== undefined ? { cpuPercent: host.cpuPercent } : {}),
        ...(host?.memoryUsedBytes !== undefined ? { memoryUsedBytes: host.memoryUsedBytes } : {}),
        ...(host?.memoryLimitBytes !== undefined ? { memoryLimitBytes: host.memoryLimitBytes } : {}),
        ...(versionTag ? { versionTag } : {}),
        startedAt: deps.localFallback.startedAt,
        heartbeatAt: now,
        expiresAt: now + 60_000,
        appliedControlGeneration: 0,
      });
      const snapshot = aggregateReplicaCluster({
        nodes,
        controls: [],
        now,
        ...(botAppIdFilter ? { botAppIdFilter } : {}),
      });
      deps.jsonRes(res, 200, {
        ok: true,
        coordinationMode: deps.coordinationMode,
        localReplicaId: deps.localReplicaId,
        ...snapshot,
      });
      return true;
    }

    try {
      const snapshot = await deps.registry.listClusterSnapshot({
        ...(botAppIdFilter ? { botAppIdFilter } : {}),
        onQuarantine: (stateKey, error) => {
          deps.onWarn?.(
            `quarantined invalid replica pool record ${stateKey}: `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
        },
      });
      deps.jsonRes(res, 200, {
        ok: true,
        coordinationMode: deps.coordinationMode,
        localReplicaId: deps.localReplicaId,
        ...snapshot,
      });
      return true;
    } catch (error) {
      const code = error instanceof Error ? error.message : 'replica_pool_unavailable';
      deps.jsonRes(res, 503, { ok: false, error: code });
      return true;
    }
  }

  const match = REPLICA_ACTION_RE.exec(url.pathname);
  if (!match) return false;

  if (req.method !== 'POST') {
    deps.jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }
  if (!deps.isAdminAuthorized(req)) {
    deps.jsonRes(res, 403, { ok: false, error: 'replica_pool_admin_required' });
    return true;
  }
  if (!deps.enforceControlCsrf(req, res)) {
    return true;
  }
  if (deps.coordinationMode !== 'primary' || !deps.registry) {
    deps.jsonRes(res, 409, { ok: false, error: 'coordination_not_primary' });
    return true;
  }

  const decodedId = decodePathSegment(match[1]);
  let replicaId: string;
  try {
    if (!decodedId) throw new Error('invalid replicaId');
    replicaId = normalizeReplicaId(decodedId);
  } catch {
    deps.jsonRes(res, 400, { ok: false, error: 'invalid_replica_id' });
    return true;
  }

  let body: Record<string, unknown> = {};
  try {
    const parsed = await deps.readJsonBody(req, 16 * 1024);
    if (parsed !== null && parsed !== undefined) {
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        deps.jsonRes(res, 400, { ok: false, error: 'bad_json' });
        return true;
      }
      body = parsed as Record<string, unknown>;
    }
  } catch (error) {
    const isTooLarge = deps.isBodyTooLarge(error);
    deps.jsonRes(res, isTooLarge ? 413 : 400, {
      ok: false,
      error: isTooLarge ? 'body_too_large' : 'bad_json',
    });
    return true;
  }

  const reason = typeof body.reason === 'string' && body.reason.trim()
    ? body.reason.trim()
    : undefined;
  if (body.reason !== undefined && typeof body.reason !== 'string') {
    deps.jsonRes(res, 400, { ok: false, error: 'invalid_reason' });
    return true;
  }
  if (reason && (reason.length > 512 || /[\r\n\0]/.test(reason))) {
    deps.jsonRes(res, 400, { ok: false, error: 'invalid_reason' });
    return true;
  }

  const mode: ReplicaControlMode = match[2] === 'drain' ? 'draining' : 'serving';
  const requestedBy = deps.resolveActor?.(req);
  try {
    const result = await deps.registry.setControlMode({
      replicaId,
      mode,
      ...(reason !== undefined ? { reason } : {}),
      ...(requestedBy !== undefined ? { requestedBy } : {}),
    });
    if (result.kind !== 'applied') {
      const status = result.kind === 'occupied' || result.kind === 'conflict' ? 409 : 503;
      deps.jsonRes(res, status, { ok: false, error: `replica_control_${result.kind}` });
      return true;
    }
    deps.jsonRes(res, 200, {
      ok: true,
      replicaId,
      control: result.control,
    });
    return true;
  } catch (error) {
    deps.onWarn?.(
      `setControlMode(${replicaId}, ${mode}) failed: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
    deps.jsonRes(res, 503, { ok: false, error: 'replica_control_unavailable' });
    return true;
  }
}
