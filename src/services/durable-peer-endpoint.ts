import { isIP } from 'node:net';
import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  DurableJson,
} from './durable-coordination.js';
import {
  DURABLE_REPLICA_HEARTBEAT_DEFAULT_MS,
  DURABLE_REPLICA_TTL_DEFAULT_MS,
  normalizeReplicaId,
} from './durable-replica-pool.js';
import { durableTerminalRoutePort } from './durable-terminal-route.js';

export const DURABLE_PEER_ENDPOINT_VERSION = 1 as const;
export const DURABLE_PEER_ENDPOINT_PREFIX = 'auxiliary::replica-pool::peer::' as const;
export const DURABLE_TRIGGER_SESSION_OWNER_PREFIX = 'auxiliary::replica-pool::trigger-session::' as const;
// Successful result queries renew this lease. Expiry marks the ownership
// evidence stale; it is not proof that the durable result no longer exists.
export const DURABLE_TRIGGER_SESSION_OWNER_TTL_MS = 30 * 24 * 60 * 60_000;
export const DURABLE_PEER_ENDPOINT_LIST_PAGE_LIMIT = 256;
export const DURABLE_PEER_ENDPOINT_LIST_MAX_PAGES = 32;
export const PEER_FORWARD_SECRET_MIN_LENGTH = 16;
export const PEER_FORWARD_SECRET_MAX_LENGTH = 512;

export type DurablePeerEndpointStatus = 'online' | 'offline';

export interface DurablePeerEndpoint {
  version: typeof DURABLE_PEER_ENDPOINT_VERSION;
  type: 'botmux.replica-pool.peer';
  replicaId: string;
  host: string;
  port: number;
  status: DurablePeerEndpointStatus;
  heartbeatAt: number;
  expiresAt: number;
}

export interface PeerForwardEnvConfig {
  enabled: boolean;
  secret?: string;
  host?: string;
  port?: number;
  warnings: string[];
}

function parsePort(value: unknown, name: string): number {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) throw new Error(`${name} must be a TCP port`);
    value = Number(trimmed);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${name} must be a TCP port`);
  }
  return value;
}

function parseLiteralIp(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`${name} must be a literal IP address`);
  const normalized = value.trim();
  if (!normalized || normalized.length > 128 || /[\r\n\0]/.test(normalized) || isIP(normalized) === 0) {
    throw new Error(`${name} must be a literal IP address`);
  }
  return normalized;
}

function boundedOwnerId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('ownerId must be text');
  const normalized = value.trim();
  if (!normalized || normalized.length > 256 || /[\r\n\0]/.test(normalized)) {
    throw new Error('ownerId must contain bounded non-empty text');
  }
  return normalized;
}

export function validatePeerForwardSecret(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('BOTMUX_PEER_FORWARD_SECRET must be a string');
  const trimmed = raw.trim();
  if (trimmed.length < PEER_FORWARD_SECRET_MIN_LENGTH || trimmed.length > PEER_FORWARD_SECRET_MAX_LENGTH) {
    throw new Error(
      `BOTMUX_PEER_FORWARD_SECRET must be ${PEER_FORWARD_SECRET_MIN_LENGTH}-${PEER_FORWARD_SECRET_MAX_LENGTH} characters`,
    );
  }
  if (/[\s\0]/.test(trimmed)) {
    throw new Error('BOTMUX_PEER_FORWARD_SECRET must not contain whitespace or NUL characters');
  }
  return trimmed;
}

export function resolvePeerForwardPort(
  env: Readonly<{
    BOTMUX_PEER_FORWARD_PORT?: string;
    BOTMUX_TERMINAL_ROUTE_PORT?: string;
    BOTMUX_DASHBOARD_PORT?: string;
  }>,
): number | undefined {
  const explicit = env.BOTMUX_PEER_FORWARD_PORT?.trim();
  if (explicit) {
    try {
      return parsePort(explicit, 'BOTMUX_PEER_FORWARD_PORT');
    } catch {
      return undefined;
    }
  }
  return durableTerminalRoutePort(env);
}

/**
 * Resolve opt-in peer forwarding configuration from process environment.
 * Fail-closed: peer forwarding is enabled ONLY when a valid shared
 * `BOTMUX_PEER_FORWARD_SECRET` is configured. Invalid secret/host/port values
 * produce warnings without crashing standalone Dashboards.
 */
export function resolvePeerForwardEnvConfig(
  env: NodeJS.ProcessEnv = process.env,
): PeerForwardEnvConfig {
  const warnings: string[] = [];
  const rawSecret = env.BOTMUX_PEER_FORWARD_SECRET;
  let secret: string | undefined;
  if (rawSecret !== undefined && rawSecret.trim().length > 0) {
    try {
      secret = validatePeerForwardSecret(rawSecret);
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
  }

  const rawHost = env.BOTMUX_PEER_FORWARD_HOST?.trim() || env.BOTMUX_TERMINAL_ROUTE_HOST?.trim();
  let host: string | undefined;
  if (rawHost) {
    try {
      host = parseLiteralIp(rawHost, 'peer forward host');
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
  }

  const port = resolvePeerForwardPort(env);
  if (env.BOTMUX_PEER_FORWARD_PORT?.trim() && port === undefined) {
    warnings.push('BOTMUX_PEER_FORWARD_PORT must be a valid TCP port (1-65535)');
  }

  return {
    enabled: Boolean(secret),
    ...(secret ? { secret } : {}),
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    warnings,
  };
}

export function durablePeerEndpointKey(replicaId: string): string {
  return `${DURABLE_PEER_ENDPOINT_PREFIX}${normalizeReplicaId(replicaId)}`;
}

export function parseDurablePeerEndpoint(
  value: unknown,
  expected?: { replicaId?: string },
): DurablePeerEndpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('peer endpoint must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_PEER_ENDPOINT_VERSION || raw.type !== 'botmux.replica-pool.peer') {
    throw new Error('peer endpoint has an incompatible envelope');
  }
  const replicaId = normalizeReplicaId(raw.replicaId);
  if (expected?.replicaId && replicaId !== normalizeReplicaId(expected.replicaId)) {
    throw new Error('peer endpoint replicaId mismatch');
  }
  const host = parseLiteralIp(raw.host, 'peer endpoint host');
  const port = parsePort(raw.port, 'peer endpoint port');
  if (raw.status !== 'online' && raw.status !== 'offline') {
    throw new Error('peer endpoint status must be online or offline');
  }
  const heartbeatAt = Number(raw.heartbeatAt);
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isSafeInteger(heartbeatAt) || heartbeatAt < 0) {
    throw new Error('peer endpoint heartbeatAt must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt < heartbeatAt) {
    throw new Error('peer endpoint expiresAt must be a safe integer >= heartbeatAt');
  }
  return {
    version: DURABLE_PEER_ENDPOINT_VERSION,
    type: 'botmux.replica-pool.peer',
    replicaId,
    host,
    port,
    status: raw.status,
    heartbeatAt,
    expiresAt,
  };
}

export function liveDurablePeerEndpoint(
  record: DurableAuxiliaryStateRecord | undefined,
  input: { replicaId?: string; now?: number; localReplicaId?: string } = {},
): DurablePeerEndpoint | undefined {
  if (!record) return undefined;
  let parsed: DurablePeerEndpoint;
  try {
    parsed = parseDurablePeerEndpoint(
      record.value,
      input.replicaId ? { replicaId: input.replicaId } : undefined,
    );
    if (record.stateKey !== durablePeerEndpointKey(parsed.replicaId)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const now = input.now ?? Date.now();
  if (parsed.status !== 'online') return undefined;
  if (parsed.expiresAt <= now) return undefined;
  if (input.localReplicaId && parsed.replicaId === input.localReplicaId) return undefined;
  return parsed;
}

export type PublishPeerEndpointResult =
  | { kind: 'published'; endpoint: DurablePeerEndpoint; record: DurableAuxiliaryStateRecord }
  | { kind: 'aborted' }
  | { kind: 'occupied' | 'conflict' | 'stale_lease' | 'fenced' };

export interface DurableTriggerSessionOwner {
  version: typeof DURABLE_PEER_ENDPOINT_VERSION;
  type: 'botmux.replica-pool.trigger-session';
  sessionId: string;
  ownerReplicaId: string;
  larkAppId: string;
  updatedAt: number;
  expiresAt: number;
  /** Coordination-record revision used only to fence query renewals. */
  revision?: number;
}

function boundedSessionSegment(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`${name} must be text`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed) || trimmed.includes('::')) {
    throw new Error(`${name} must be bounded non-empty text`);
  }
  return trimmed;
}

export function durableTriggerSessionOwnerKey(sessionId: string): string {
  return `${DURABLE_TRIGGER_SESSION_OWNER_PREFIX}${boundedSessionSegment(sessionId, 'sessionId')}`;
}

export function parseDurableTriggerSessionOwner(
  value: unknown,
  expectedSessionId?: string,
): DurableTriggerSessionOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('trigger session owner must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_PEER_ENDPOINT_VERSION || raw.type !== 'botmux.replica-pool.trigger-session') {
    throw new Error('trigger session owner has incompatible envelope');
  }
  const sessionId = boundedSessionSegment(raw.sessionId, 'sessionId');
  if (expectedSessionId && sessionId !== boundedSessionSegment(expectedSessionId, 'sessionId')) {
    throw new Error('trigger session owner sessionId mismatch');
  }
  const ownerReplicaId = normalizeReplicaId(raw.ownerReplicaId);
  const larkAppId = boundedSessionSegment(raw.larkAppId, 'larkAppId');
  const updatedAt = Number(raw.updatedAt);
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    throw new Error('trigger session owner updatedAt is invalid');
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt < updatedAt) {
    throw new Error('trigger session owner expiresAt is invalid');
  }
  return {
    version: DURABLE_PEER_ENDPOINT_VERSION,
    type: 'botmux.replica-pool.trigger-session',
    sessionId,
    ownerReplicaId,
    larkAppId,
    updatedAt,
    expiresAt,
  };
}

async function listPeerPrefix(
  store: DurableCoordinationStore,
): Promise<DurableAuxiliaryStateRecord[]> {
  if (!store.listAuxiliaryStates) return [];
  const records: DurableAuxiliaryStateRecord[] = [];
  let afterStateKey: string | undefined;
  for (let pageIndex = 0; pageIndex < DURABLE_PEER_ENDPOINT_LIST_MAX_PAGES; pageIndex += 1) {
    const page = await store.listAuxiliaryStates({
      prefix: DURABLE_PEER_ENDPOINT_PREFIX,
      limit: DURABLE_PEER_ENDPOINT_LIST_PAGE_LIMIT,
      ...(afterStateKey !== undefined ? { afterStateKey } : {}),
    });
    if (page.records.length === 0) break;
    records.push(...page.records);
    if (!page.nextStateKey || page.nextStateKey === afterStateKey) break;
    afterStateKey = page.nextStateKey;
  }
  return records;
}

export function createDurablePeerEndpointRegistry(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  now?: () => number;
  ttlMs?: number;
  leaseDurationMs?: number;
}) {
  const ownerId = boundedOwnerId(input.ownerId);
  const now = input.now ?? Date.now;
  const ttlMs = input.ttlMs ?? DURABLE_REPLICA_TTL_DEFAULT_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 5_000 || ttlMs > 300_000) {
    throw new Error('peer endpoint ttlMs must be between 5000 and 300000');
  }
  const leaseDurationMs = Math.min(input.leaseDurationMs ?? 15_000, ttlMs);

  async function writeEndpoint(
    endpoint: DurablePeerEndpoint,
    shouldAbort?: () => boolean,
  ): Promise<PublishPeerEndpointResult> {
    if (shouldAbort?.()) return { kind: 'aborted' };
    const key = durablePeerEndpointKey(endpoint.replicaId);
    const acquired = await input.store.acquireSessionLease({
      sessionKey: key,
      ownerId,
      leaseDurationMs,
    });
    if (acquired.kind !== 'acquired') return { kind: 'occupied' };
    try {
      if (shouldAbort?.()) return { kind: 'aborted' };
      const current = await input.store.readAuxiliaryState(key);
      if (shouldAbort?.()) return { kind: 'aborted' };
      const written = await input.store.writeAuxiliaryState({
        lease: acquired.lease,
        expectedRevision: current?.revision ?? null,
        value: endpoint as unknown as DurableJson,
      });
      return written.kind === 'written'
        ? { kind: 'published', endpoint, record: written.record }
        : { kind: written.kind };
    } finally {
      await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
    }
  }

  return {
    async publish(
      endpointInput: {
        replicaId: string;
        host: string;
        port: number;
      },
      options?: { shouldAbort?: () => boolean },
    ): Promise<PublishPeerEndpointResult> {
      if (options?.shouldAbort?.()) return { kind: 'aborted' };
      const ts = now();
      const endpoint = parseDurablePeerEndpoint({
        version: DURABLE_PEER_ENDPOINT_VERSION,
        type: 'botmux.replica-pool.peer',
        replicaId: endpointInput.replicaId,
        host: endpointInput.host,
        port: endpointInput.port,
        status: 'online',
        heartbeatAt: ts,
        expiresAt: ts + ttlMs,
      });
      return writeEndpoint(endpoint, options?.shouldAbort);
    },

    async retire(endpointInput: {
      replicaId: string;
      host: string;
      port: number;
    }): Promise<PublishPeerEndpointResult> {
      const ts = now();
      const endpoint = parseDurablePeerEndpoint({
        version: DURABLE_PEER_ENDPOINT_VERSION,
        type: 'botmux.replica-pool.peer',
        replicaId: endpointInput.replicaId,
        host: endpointInput.host,
        port: endpointInput.port,
        status: 'offline',
        heartbeatAt: ts,
        expiresAt: ts,
      });
      return writeEndpoint(endpoint);
    },

    async publishTriggerSessionOwner(ownerInput: {
      sessionId: string;
      ownerReplicaId: string;
      larkAppId: string;
      ttlMs?: number;
    }): Promise<boolean> {
      const ts = now();
      const sessionTtl = ownerInput.ttlMs ?? DURABLE_TRIGGER_SESSION_OWNER_TTL_MS;
      const record = parseDurableTriggerSessionOwner({
        version: DURABLE_PEER_ENDPOINT_VERSION,
        type: 'botmux.replica-pool.trigger-session',
        sessionId: ownerInput.sessionId,
        ownerReplicaId: ownerInput.ownerReplicaId,
        larkAppId: ownerInput.larkAppId,
        updatedAt: ts,
        expiresAt: ts + sessionTtl,
      });
      const key = durableTriggerSessionOwnerKey(record.sessionId);
      const acquired = await input.store.acquireSessionLease({
        sessionKey: key,
        ownerId,
        leaseDurationMs,
      });
      if (acquired.kind !== 'acquired') return false;
      try {
        const current = await input.store.readAuxiliaryState(key);
        const written = await input.store.writeAuxiliaryState({
          lease: acquired.lease,
          expectedRevision: current?.revision ?? null,
          value: record as unknown as DurableJson,
        });
        return written.kind === 'written';
      } finally {
        await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
      }
    },

    async renewTriggerSessionOwner(ownerInput: {
      sessionId: string;
      ownerReplicaId: string;
      larkAppId: string;
      expectedOwnerReplicaId: string;
      expectedRevision: number;
      ttlMs?: number;
    }): Promise<boolean> {
      if (!Number.isSafeInteger(ownerInput.expectedRevision) || ownerInput.expectedRevision < 1) return false;
      const ts = now();
      const sessionTtl = ownerInput.ttlMs ?? DURABLE_TRIGGER_SESSION_OWNER_TTL_MS;
      const expectedOwnerReplicaId = normalizeReplicaId(ownerInput.expectedOwnerReplicaId);
      const ownerReplicaId = normalizeReplicaId(ownerInput.ownerReplicaId);
      if (expectedOwnerReplicaId !== ownerReplicaId) return false;
      const record = parseDurableTriggerSessionOwner({
        version: DURABLE_PEER_ENDPOINT_VERSION,
        type: 'botmux.replica-pool.trigger-session',
        sessionId: ownerInput.sessionId,
        ownerReplicaId,
        larkAppId: ownerInput.larkAppId,
        updatedAt: ts,
        expiresAt: ts + sessionTtl,
      });
      const key = durableTriggerSessionOwnerKey(record.sessionId);
      const acquired = await input.store.acquireSessionLease({
        sessionKey: key,
        ownerId,
        leaseDurationMs,
      });
      if (acquired.kind !== 'acquired') return false;
      try {
        const current = await input.store.readAuxiliaryState(key);
        if (!current || current.revision !== ownerInput.expectedRevision) return false;
        let currentOwner: DurableTriggerSessionOwner;
        try {
          currentOwner = parseDurableTriggerSessionOwner(current.value, record.sessionId);
        } catch {
          return false;
        }
        if (currentOwner.ownerReplicaId !== expectedOwnerReplicaId) return false;
        const written = await input.store.writeAuxiliaryState({
          lease: acquired.lease,
          expectedRevision: current.revision,
          value: record as unknown as DurableJson,
        });
        return written.kind === 'written';
      } finally {
        await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
      }
    },

    async resolveTriggerSessionOwner(
      sessionId: string,
      localReplicaId?: string,
    ): Promise<DurableTriggerSessionOwner | undefined> {
      let key: string;
      try {
        key = durableTriggerSessionOwnerKey(sessionId);
      } catch {
        return undefined;
      }
      const record = await input.store.readAuxiliaryState(key);
      if (!record || record.stateKey !== key) return undefined;
      let parsed: DurableTriggerSessionOwner;
      try {
        parsed = parseDurableTriggerSessionOwner(record.value, sessionId);
      } catch {
        return undefined;
      }
      // An expired owner record is stale routing evidence, not authoritative
      // absence of the durable result. The caller may revalidate it with the
      // owner replica and renew expiresAt after a successful query.
      if (localReplicaId && parsed.ownerReplicaId === localReplicaId) return undefined;
      return { ...parsed, revision: record.revision };
    },

    async resolve(
      replicaId: string,
      localReplicaId?: string,
    ): Promise<DurablePeerEndpoint | undefined> {
      let normalizedId: string;
      try {
        normalizedId = normalizeReplicaId(replicaId);
      } catch {
        return undefined;
      }
      if (localReplicaId && normalizedId === localReplicaId) return undefined;
      const record = await input.store.readAuxiliaryState(durablePeerEndpointKey(normalizedId));
      return liveDurablePeerEndpoint(record, {
        replicaId: normalizedId,
        now: now(),
        ...(localReplicaId ? { localReplicaId } : {}),
      });
    },

    async listLive(options?: {
      localReplicaId?: string;
      onQuarantine?: (stateKey: string, error: unknown) => void;
    }): Promise<DurablePeerEndpoint[]> {
      const records = await listPeerPrefix(input.store);
      const ts = now();
      const live: DurablePeerEndpoint[] = [];
      for (const rec of records) {
        try {
          const parsed = parseDurablePeerEndpoint(rec.value);
          if (rec.stateKey !== durablePeerEndpointKey(parsed.replicaId)) {
            throw new Error('peer endpoint key does not match payload replicaId');
          }
          if (parsed.status !== 'online' || parsed.expiresAt <= ts) continue;
          if (options?.localReplicaId && parsed.replicaId === options.localReplicaId) continue;
          live.push(parsed);
        } catch (error) {
          options?.onQuarantine?.(rec.stateKey, error);
        }
      }
      return live;
    },
  };
}

export interface DurablePeerEndpointHeartbeat {
  refreshNow(): Promise<void>;
  stop(timeoutMs?: number): Promise<void>;
}

/**
 * Periodically advertises this replica's literal-IP peer endpoint and writes
 * an explicit offline tombstone on graceful shutdown.
 */
export function startDurablePeerEndpointHeartbeat(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  replicaId: string;
  host: string;
  port: number;
  heartbeatMs?: number;
  ttlMs?: number;
  now?: () => number;
  onWarn?: (message: string) => void;
}): DurablePeerEndpointHeartbeat {
  const replicaId = normalizeReplicaId(input.replicaId);
  const host = parseLiteralIp(input.host, 'peer endpoint host');
  const port = parsePort(input.port, 'peer endpoint port');
  const heartbeatMs = input.heartbeatMs ?? DURABLE_REPLICA_HEARTBEAT_DEFAULT_MS;
  const ttlMs = input.ttlMs ?? DURABLE_REPLICA_TTL_DEFAULT_MS;
  if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 1_000 || heartbeatMs > 60_000) {
    throw new Error('peer endpoint heartbeatMs must be between 1000 and 60000');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= heartbeatMs) {
    throw new Error('peer endpoint ttlMs must be greater than heartbeatMs');
  }

  const registry = createDurablePeerEndpointRegistry({
    store: input.store,
    ownerId: input.ownerId,
    ...(input.now ? { now: input.now } : {}),
    ttlMs,
  });

  let stopped = false;
  let generation = 0;
  let inFlight: Promise<void> | undefined;

  const publishOnce = async (): Promise<void> => {
    if (stopped) return;
    const myGen = generation;
    const shouldAbort = () => stopped || generation !== myGen;
    try {
      const result = await registry.publish({ replicaId, host, port }, { shouldAbort });
      if (result.kind !== 'published' && result.kind !== 'occupied' && result.kind !== 'aborted') {
        input.onWarn?.(`peer endpoint publish for ${replicaId} returned ${result.kind}`);
      }
    } catch (error) {
      input.onWarn?.(`peer endpoint publish failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const refreshNow = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inFlight) return inFlight;
    const promise = publishOnce().finally(() => {
      if (inFlight === promise) inFlight = undefined;
    });
    inFlight = promise;
    return promise;
  };

  void refreshNow();
  const timer = setInterval(() => {
    void refreshNow();
  }, heartbeatMs);
  timer.unref?.();

  return {
    refreshNow,
    async stop(timeoutMs = 1_500): Promise<void> {
      if (stopped) return;
      stopped = true;
      generation += 1;
      clearInterval(timer);

      const boundedWait = <T>(work: Promise<T>, budgetMs: number): Promise<T | undefined> => {
        if (budgetMs <= 0) return Promise.resolve(undefined);
        let timerId: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          work.catch(() => undefined),
          new Promise<undefined>(resolve => {
            timerId = setTimeout(() => resolve(undefined), budgetMs);
            timerId.unref?.();
          }),
        ]).finally(() => {
          if (timerId !== undefined) clearTimeout(timerId);
        });
      };

      const startMs = Date.now();
      if (inFlight) {
        await boundedWait(inFlight, Math.min(timeoutMs, 500));
      }
      const remaining = Math.max(0, timeoutMs - (Date.now() - startMs));
      await boundedWait(
        registry.retire({ replicaId, host, port }).then(result => {
          if (result.kind !== 'published' && result.kind !== 'occupied' && result.kind !== 'aborted') {
            input.onWarn?.(`peer endpoint retire for ${replicaId} returned ${result.kind}`);
          }
        }).catch(error => {
          input.onWarn?.(`peer endpoint retire failed: ${error instanceof Error ? error.message : String(error)}`);
        }),
        remaining,
      );
    },
  };
}
