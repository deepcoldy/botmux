import { type VerifiedWebhookUser } from '../platform/webhook-user.js';
import { requiresTemplateProtocol } from '../core/agent-template-selector.js';
import type { ConnectorAgent } from '../core/agent-template-selector.js';
import type { DurablePeerEndpoint, createDurablePeerEndpointRegistry } from '../services/durable-peer-endpoint.js';
import {
  forwardTriggerResultQueryToPeer,
  forwardTriggerToPeer,
  type PeerClockLike,
  type PeerTriggerForwardPayload,
} from '../services/durable-peer-forward.js';
import {
  normalizeReplicaId,
  selectTargetReplica,
  type createDurableReplicaPoolRegistry,
  type DurableReplicaClusterSnapshot,
} from '../services/durable-replica-pool.js';
import type { createDurableTerminalRouteRegistry } from '../services/durable-terminal-route.js';
import type { TriggerRequest, TriggerResponse } from '../services/trigger-types.js';
import type { TriggerDispatchLogContext } from './trigger-api.js';

export const DEFAULT_TRIGGER_PEER_SNAPSHOT_CACHE_MS = 2_000;
export const DEFAULT_TRIGGER_PEER_MAX_ATTEMPTS = 2;

export interface TriggerPeerRouterDeps {
  localReplicaId: string;
  secret: string;
  peerEndpoints: Pick<
    ReturnType<typeof createDurablePeerEndpointRegistry>,
    'resolve' | 'listLive' | 'publishTriggerSessionOwner' | 'resolveTriggerSessionOwner' | 'renewTriggerSessionOwner'
  >;
  replicaPool: Pick<ReturnType<typeof createDurableReplicaPoolRegistry>, 'listClusterSnapshot' | 'readControl'>;
  terminalRoute?: Pick<ReturnType<typeof createDurableTerminalRouteRegistry>, 'resolveSession'>;
  isShuttingDown: () => boolean;
  hasLocalBot: (larkAppId: string) => boolean;
  hasLocalLiveSession: (sessionId: string) => boolean;
  dispatchLocal: (
    request: TriggerRequest,
    logContext?: TriggerDispatchLogContext,
    webhookUser?: VerifiedWebhookUser,
    connectorAgent?: ConnectorAgent,
    webhookWorkingDir?: boolean,
  ) => Promise<{ status: number; body: TriggerResponse }>;
  snapshotCacheTtlMs?: number;
  maxForwardAttempts?: number;
  forwardTimeoutMs?: number;
  clock?: PeerClockLike;
  onWarn?: (message: string) => void;
}

export interface TriggerPeerDispatchInput {
  request: TriggerRequest;
  allowOwnerActor: boolean;
  logContext?: TriggerDispatchLogContext;
  webhookUser?: VerifiedWebhookUser;
  connectorAgent?: ConnectorAgent;
  /** `request.options.workingDir` was resolved inside the connector's root. */
  webhookWorkingDir?: boolean;
  signal?: AbortSignal;
}

export interface TriggerPeerDispatchResult {
  status: number;
  body: TriggerResponse;
  forwarded: boolean;
  executedReplicaId?: string;
}

export interface TriggerPeerResultQueryOutcome {
  status: number;
  bodyText: string;
  executedReplicaId?: string;
}

export interface TriggerPeerRouter {
  dispatch(input: TriggerPeerDispatchInput): Promise<TriggerPeerDispatchResult>;
  queryTriggerResult(input: {
    expectedBotId?: string;
    sessionId: string;
    triggerId?: string;
    signal?: AbortSignal;
  }): Promise<TriggerPeerResultQueryOutcome | undefined>;
  isLocalDraining(): Promise<boolean>;
  invalidate(): void;
}

/**
 * Drain-, load-, and session-affinity-aware trigger router for primary
 * multi-replica deployments.
 *
 * - Fast path: healthy, non-draining replicas that own the target bot and are
 *   not saturated or load-skewed execute locally with zero peer hops.
 * - Existing sessions: follow-ups targeting a `sessionId` owned by a live
 *   remote worker (`durable-terminal-route`) forward directly to that owner.
 * - New triggers on draining/shutting-down/saturated/skewed/missing-bot
 *   replicas forward via signed single-hop `POST /__peer/trigger`.
 * - Fail-closed on drain: draining or shutting-down replicas never admit new
 *   work if no healthy serving peer is reachable (`503 replica_draining_no_peer`).
 * - At-most-once safety: post-dispatch ambiguous transport failures NEVER
 *   retry locally or on another peer (`504 peer_forward_timeout` / `502 peer_forward_failed`).
 */
export function createTriggerPeerRouter(deps: TriggerPeerRouterDeps): TriggerPeerRouter {
  const localReplicaId = normalizeReplicaId(deps.localReplicaId);
  const clock: PeerClockLike = deps.clock ?? { now: () => Date.now() };
  const snapshotCacheTtlMs = Math.max(0, deps.snapshotCacheTtlMs ?? DEFAULT_TRIGGER_PEER_SNAPSHOT_CACHE_MS);
  const maxForwardAttempts = Math.max(1, Math.min(5, deps.maxForwardAttempts ?? DEFAULT_TRIGGER_PEER_MAX_ATTEMPTS));

  let cachedSnapshot: { value: DurableReplicaClusterSnapshot; expiresAt: number } | undefined;
  let cachedDrainControl: { draining: boolean; expiresAt: number } | undefined;

  const invalidate = (): void => {
    cachedSnapshot = undefined;
    cachedDrainControl = undefined;
  };

  const getClusterSnapshot = async (forceRefresh = false): Promise<DurableReplicaClusterSnapshot> => {
    const now = clock.now();
    if (!forceRefresh && snapshotCacheTtlMs > 0 && cachedSnapshot && cachedSnapshot.expiresAt > now) {
      return cachedSnapshot.value;
    }
    const snapshot = await deps.replicaPool.listClusterSnapshot();
    if (snapshotCacheTtlMs > 0) {
      cachedSnapshot = { value: snapshot, expiresAt: now + snapshotCacheTtlMs };
    }
    return snapshot;
  };

  const isLocalDraining = async (): Promise<boolean> => {
    if (deps.isShuttingDown()) return true;
    const now = clock.now();
    if (snapshotCacheTtlMs > 0 && cachedDrainControl && cachedDrainControl.expiresAt > now) {
      return cachedDrainControl.draining;
    }
    try {
      const control = await deps.replicaPool.readControl(localReplicaId);
      const draining = control?.mode === 'draining';
      if (snapshotCacheTtlMs > 0) {
        cachedDrainControl = { draining, expiresAt: now + snapshotCacheTtlMs };
      }
      return draining;
    } catch (error) {
      deps.onWarn?.(`failed to read local drain control: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  const resolvePeerForTerminalRoute = async (route: {
    ownerInstanceId: string;
    host: string;
    port: number;
  }): Promise<DurablePeerEndpoint | undefined> => {
    const direct = await deps.peerEndpoints.resolve(route.ownerInstanceId, localReplicaId);
    if (direct) return direct;
    const livePeers = await deps.peerEndpoints.listLive({ localReplicaId });
    const matches = livePeers.filter(peer => peer.host === route.host && peer.port === route.port);
    return matches.length === 1 ? matches[0] : undefined;
  };

  const buildPayload = (input: TriggerPeerDispatchInput): PeerTriggerForwardPayload => ({
    version: requiresTemplateProtocol(input.connectorAgent) ? 2 : 1,
    type: 'botmux.peer.trigger',
    request: input.request,
    allowOwnerActor: input.allowOwnerActor,
    ...(input.webhookUser ? { webhookUser: input.webhookUser } : {}),
    ...(input.connectorAgent !== undefined ? { connectorAgent: input.connectorAgent } : {}),
    ...(input.webhookWorkingDir === true ? { webhookWorkingDir: true } : {}),
    ...(input.logContext ? { logContext: input.logContext } : {}),
  });

  const executeLocal = async (input: TriggerPeerDispatchInput): Promise<TriggerPeerDispatchResult> => {
    const local = await deps.dispatchLocal(
      input.request,
      input.logContext,
      input.webhookUser,
      input.connectorAgent,
      input.webhookWorkingDir,
    );
    return {
      status: local.status,
      body: local.body,
      forwarded: false,
      executedReplicaId: localReplicaId,
    };
  };

  const drainingNoPeerResult = (): TriggerPeerDispatchResult => ({
    status: 503,
    body: {
      ok: false,
      errorCode: 'replica_draining_no_peer',
      error: 'local replica is draining and no healthy serving peer is available',
    },
    forwarded: false,
  });

  const recordForwardedSessionOwner = async (
    response: TriggerResponse,
    ownerReplicaId: string,
    botId: string | undefined,
  ): Promise<void> => {
    const sid = response.target?.sessionId?.trim() || response.async?.sessionId?.trim();
    if (!sid || !botId) return;
    try {
      await deps.peerEndpoints.publishTriggerSessionOwner({
        sessionId: sid,
        ownerReplicaId,
        larkAppId: botId,
      });
    } catch (error) {
      deps.onWarn?.(`failed to publish forwarded trigger session owner for ${sid}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return {
    invalidate,
    isLocalDraining,

    async queryTriggerResult(input: {
      expectedBotId?: string;
      sessionId: string;
      triggerId?: string;
      signal?: AbortSignal;
    }): Promise<TriggerPeerResultQueryOutcome | undefined> {
      const sid = input.sessionId.trim();
      if (!sid) return undefined;

      let ownerPeer: DurablePeerEndpoint | undefined;
      let botId: string | undefined;
      let ownerKnown = false;
      let renewalEvidence: { ownerReplicaId: string; revision: number } | undefined;

      if (deps.terminalRoute) {
        try {
          const route = await deps.terminalRoute.resolveSession(sid, localReplicaId);
          if (route && (!input.expectedBotId || route.larkAppId === input.expectedBotId)) {
            ownerKnown = true;
            botId = route.larkAppId;
            ownerPeer = await resolvePeerForTerminalRoute(route);
          }
        } catch (error) {
          deps.onWarn?.(`terminal route lookup failed during trigger-result query for ${sid}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      if (!ownerPeer) {
        try {
          const triggerOwner = await deps.peerEndpoints.resolveTriggerSessionOwner(sid, localReplicaId);
          if (triggerOwner && (!input.expectedBotId || triggerOwner.larkAppId === input.expectedBotId)) {
            ownerKnown = true;
            botId = triggerOwner.larkAppId;
            if (triggerOwner.revision !== undefined) {
              renewalEvidence = { ownerReplicaId: triggerOwner.ownerReplicaId, revision: triggerOwner.revision };
            }
            ownerPeer = await deps.peerEndpoints.resolve(triggerOwner.ownerReplicaId, localReplicaId);
          }
        } catch (error) {
          deps.onWarn?.(`trigger session owner lookup failed for ${sid}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      if (!ownerPeer) {
        if (!ownerKnown) return undefined;
        return {
          status: 503,
          bodyText: JSON.stringify({
            ok: false,
            errorCode: 'peer_forward_failed',
            error: 'session owner replica is unavailable; retry without treating the result as absent',
          }),
        };
      }

      const queried = await forwardTriggerResultQueryToPeer({
        sourceReplicaId: localReplicaId,
        target: ownerPeer,
        secret: deps.secret,
        sessionId: sid,
        ...(botId ? { botId } : {}),
        ...(input.triggerId ? { triggerId: input.triggerId } : {}),
        ...(deps.forwardTimeoutMs !== undefined ? { timeoutMs: deps.forwardTimeoutMs } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        clock,
      });
      if (queried.kind === 'responded') {
        if (queried.status >= 200 && queried.status < 300 && botId && renewalEvidence
            && renewalEvidence.ownerReplicaId === ownerPeer.replicaId) {
          try {
            // A late response may renew only the exact owner+revision it
            // revalidated. A newer dispatch's committed replacement must win.
            await deps.peerEndpoints.renewTriggerSessionOwner({
              sessionId: sid,
              ownerReplicaId: ownerPeer.replicaId,
              larkAppId: botId,
              expectedOwnerReplicaId: renewalEvidence.ownerReplicaId,
              expectedRevision: renewalEvidence.revision,
            });
          } catch (error) {
            deps.onWarn?.(`failed to renew trigger session owner for ${sid}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return {
          status: queried.status,
          bodyText: queried.bodyText,
          executedReplicaId: queried.executedReplicaId ?? ownerPeer.replicaId,
        };
      }
      if (queried.kind === 'aborted') {
        return {
          status: 499,
          bodyText: JSON.stringify({ ok: false, errorCode: 'peer_forward_failed', error: 'client aborted request' }),
        };
      }
      return {
        status: queried.kind === 'ambiguous' && queried.timedOut ? 504 : 503,
        bodyText: JSON.stringify({
          ok: false,
          errorCode: queried.kind === 'ambiguous' && queried.timedOut ? 'peer_forward_timeout' : 'peer_forward_failed',
          error: queried.error,
        }),
        executedReplicaId: ownerPeer.replicaId,
      };
    },

    async dispatch(input: TriggerPeerDispatchInput): Promise<TriggerPeerDispatchResult> {
      const botId = input.request.target.botId?.trim();
      const sessionId = input.request.target.sessionId?.trim();

      // 1. Existing-session affinity routing.
      if (sessionId) {
        if (deps.hasLocalLiveSession(sessionId)) {
          if (deps.isShuttingDown()) return drainingNoPeerResult();
          // Local replica owns the live worker for this session: always keep
          // serving follow-ups here, even while draining new sessions.
          return executeLocal(input);
        }

        if (deps.terminalRoute) {
          let route: Awaited<ReturnType<NonNullable<TriggerPeerRouterDeps['terminalRoute']>['resolveSession']>>;
          try {
            route = await deps.terminalRoute.resolveSession(sessionId, localReplicaId);
          } catch (error) {
            deps.onWarn?.(`terminal route lookup failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (route && (!botId || route.larkAppId === botId)) {
            let ownerPeer: DurablePeerEndpoint | undefined;
            try {
              ownerPeer = await resolvePeerForTerminalRoute(route);
            } catch (error) {
              deps.onWarn?.(`peer endpoint lookup failed for session owner ${route.ownerInstanceId}: ${error instanceof Error ? error.message : String(error)}`);
            }
            // Live remote owner exists: NEVER fall back to local dormant resume
            // or select a different replica (that would spawn a competing worker).
            if (!ownerPeer) {
              return {
                status: 503,
                body: {
                  ok: false,
                  errorCode: 'peer_forward_failed',
                  error: `live session owner replica ${route.ownerInstanceId} has no reachable peer endpoint`,
                },
                forwarded: false,
              };
            }
            const forwarded = await forwardTriggerToPeer({
              sourceReplicaId: localReplicaId,
              target: ownerPeer,
              secret: deps.secret,
              payload: buildPayload(input),
              ...(deps.forwardTimeoutMs !== undefined ? { timeoutMs: deps.forwardTimeoutMs } : {}),
              ...(input.signal ? { signal: input.signal } : {}),
              clock,
            });
            if (forwarded.kind === 'responded') {
              const executedId = forwarded.executedReplicaId ?? ownerPeer.replicaId;
              if (forwarded.status >= 200 && forwarded.status < 300) {
                await recordForwardedSessionOwner(forwarded.body, executedId, botId ?? route.larkAppId);
              }
              return {
                status: forwarded.status,
                body: forwarded.body,
                forwarded: true,
                executedReplicaId: executedId,
              };
            }
            if (forwarded.kind === 'ambiguous') {
              return {
                status: forwarded.timedOut ? 504 : 502,
                body: {
                  ok: false,
                  errorCode: forwarded.timedOut ? 'peer_forward_timeout' : 'peer_forward_failed',
                  error: forwarded.error,
                },
                forwarded: true,
                executedReplicaId: ownerPeer.replicaId,
              };
            }
            if (forwarded.kind === 'aborted') {
              return {
                status: 499,
                body: { ok: false, errorCode: 'peer_forward_failed', error: 'client aborted request' },
                forwarded: true,
              };
            }
            deps.onWarn?.(`session owner peer ${ownerPeer.replicaId} unreachable before dispatch: ${forwarded.error}`);
            return {
              status: 503,
              body: {
                ok: false,
                errorCode: 'peer_forward_failed',
                error: `live session owner replica ${ownerPeer.replicaId} is unreachable: ${forwarded.error}`,
              },
              forwarded: true,
              executedReplicaId: ownerPeer.replicaId,
            };
          }
        }
      }

      // 2. Evaluate local replica suitability from cluster snapshot.
      const shuttingDown = deps.isShuttingDown();
      let snapshot: DurableReplicaClusterSnapshot;
      try {
        snapshot = await getClusterSnapshot(shuttingDown);
      } catch (error) {
        deps.onWarn?.(`replica pool snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
        if (shuttingDown) return drainingNoPeerResult();
        return executeLocal(input);
      }

      const localReplica = snapshot.replicas.find(r => r.replicaId === localReplicaId);
      const localBot = botId ? localReplica?.bots.find(b => b.larkAppId === botId) : undefined;
      const localDraining = shuttingDown
        || localReplica?.desiredMode === 'draining'
        || localReplica?.effectiveStatus === 'draining'
        || localBot?.status === 'draining'
        || localBot?.claimPausedReason === 'operator_drain'
        || localBot?.claimPausedReason === 'shutdown';
      const localMissingBot = Boolean(botId && !deps.hasLocalBot(botId));
      const localCapacityFull = Boolean(
        localBot && (
          localBot.claimPausedReason === 'capacity_full'
          || (localBot.maxSessions !== undefined && localBot.activeSessions >= localBot.maxSessions)
        ),
      );
      const localLoadSkew = Boolean(localBot && localBot.claimPausedReason === 'load_skew');

      // Fast path: healthy local replica executes directly with zero peer hops.
      if (!localDraining && !localMissingBot && !localCapacityFull && !localLoadSkew) {
        return executeLocal(input);
      }

      // 3. Select least-loaded serving peer and forward (bounded pre-dispatch failover).
      const excluded = new Set<string>([localReplicaId]);
      let activeSnapshot = snapshot;
      let httpAttempts = 0;
      const maxCandidateScans = Math.max(activeSnapshot.replicas.length, maxForwardAttempts) + 2;

      for (let scan = 0; scan < maxCandidateScans && httpAttempts < maxForwardAttempts; scan += 1) {
        if (input.signal?.aborted) {
          return {
            status: 499,
            body: { ok: false, errorCode: 'peer_forward_failed', error: 'client aborted request' },
            forwarded: false,
          };
        }

        const candidate = selectTargetReplica(activeSnapshot.replicas, {
          ...(botId ? { larkAppId: botId } : {}),
          excludeReplicaIds: excluded,
        });
        if (!candidate) break;
        excluded.add(candidate.replicaId);

        let peer: DurablePeerEndpoint | undefined;
        try {
          peer = await deps.peerEndpoints.resolve(candidate.replicaId, localReplicaId);
        } catch (error) {
          deps.onWarn?.(`peer endpoint lookup failed for ${candidate.replicaId}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!peer) continue;

        httpAttempts += 1;
        const forwarded = await forwardTriggerToPeer({
          sourceReplicaId: localReplicaId,
          target: peer,
          secret: deps.secret,
          payload: buildPayload(input),
          ...(deps.forwardTimeoutMs !== undefined ? { timeoutMs: deps.forwardTimeoutMs } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          clock,
        });

        if (forwarded.kind === 'responded') {
          if (forwarded.status === 503 && forwarded.body.errorCode === 'replica_draining') {
            // Peer explicitly refused before dispatch; refresh snapshot and try another peer.
            invalidate();
            if (httpAttempts < maxForwardAttempts) {
              try {
                activeSnapshot = await getClusterSnapshot(true);
              } catch {
                // Keep existing snapshot with excluded set.
              }
            }
            continue;
          }
          const executedId = forwarded.executedReplicaId ?? peer.replicaId;
          if (forwarded.status >= 200 && forwarded.status < 300) {
            await recordForwardedSessionOwner(forwarded.body, executedId, botId);
          }
          return {
            status: forwarded.status,
            body: forwarded.body,
            forwarded: true,
            executedReplicaId: executedId,
          };
        }

        if (forwarded.kind === 'unreachable') {
          deps.onWarn?.(`peer ${peer.replicaId} unreachable before dispatch: ${forwarded.error}`);
          continue;
        }

        if (forwarded.kind === 'ambiguous') {
          // NEVER retry locally or on another peer after post-dispatch failure.
          return {
            status: forwarded.timedOut ? 504 : 502,
            body: {
              ok: false,
              errorCode: forwarded.timedOut ? 'peer_forward_timeout' : 'peer_forward_failed',
              error: forwarded.error,
            },
            forwarded: true,
            executedReplicaId: peer.replicaId,
          };
        }

        return {
          status: 499,
          body: { ok: false, errorCode: 'peer_forward_failed', error: 'client aborted request' },
          forwarded: true,
        };
      }

      // 4. No peer accepted the trigger.
      if (localDraining) {
        return drainingNoPeerResult();
      }
      return executeLocal(input);
    },
  };
}
