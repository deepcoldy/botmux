import { isIP } from 'node:net';
import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  DurableJson,
  SessionLease,
} from './durable-coordination.js';

export const DURABLE_AUXILIARY_GC_LEASE_KEY = 'auxiliary::cluster-gc::lease' as const;
/**
 * Per-namespace resume cursors live under their own prefix. They are never
 * matched by any data-namespace prefix scan and are not themselves GC targets.
 */
export const DURABLE_AUXILIARY_GC_CURSOR_PREFIX = 'auxiliary::cluster-gc::cursor::' as const;
export const DURABLE_AUXILIARY_GC_CURSOR_TYPE = 'botmux.auxiliary-gc-cursor' as const;
export const DURABLE_AUXILIARY_GC_INTERVAL_DEFAULT_MS = 15 * 60_000;
export const DURABLE_AUXILIARY_GC_INITIAL_DELAY_DEFAULT_MS = 60_000;
export const DURABLE_AUXILIARY_GC_CORRUPT_RETENTION_DEFAULT_MS = 24 * 60 * 60_000;
export const DURABLE_AUXILIARY_GC_LEASE_DURATION_DEFAULT_MS = 30_000;
export const DURABLE_AUXILIARY_GC_KEY_LEASE_DURATION_DEFAULT_MS = 10_000;
export const DURABLE_AUXILIARY_GC_MAX_DELETES_DEFAULT = 128;
export const DURABLE_AUXILIARY_GC_PAGE_LIMIT_DEFAULT = 256;
export const DURABLE_AUXILIARY_GC_MAX_PAGES_PER_NS_DEFAULT = 32;
/** Bounded drain for stop(): wait at most this long for an in-flight sweep. */
export const DURABLE_AUXILIARY_GC_STOP_DRAIN_MS = 5_000;

export const TERMINAL_ROUTE_RETENTION_GRACE_MS = 10 * 60_000;
export const PEER_ENDPOINT_RETENTION_GRACE_MS = 10 * 60_000;
export const DASHBOARD_SESSION_RETENTION_GRACE_MS = 15 * 60_000;
export const WEBHOOK_IDEMPOTENCY_RETENTION_GRACE_MS = 10 * 60_000;
export const TRIGGER_SESSION_RETENTION_GRACE_MS = 10 * 60_000;

export const TERMINAL_ROUTE_GC_PREFIX = 'auxiliary::terminal-route::session::' as const;
export const PEER_ENDPOINT_GC_PREFIX = 'auxiliary::replica-pool::peer::' as const;
export const TRIGGER_SESSION_GC_PREFIX = 'auxiliary::replica-pool::trigger-session::' as const;
export const DASHBOARD_SESSION_TOK_GC_PREFIX = 'auxiliary::dashboard-session::tok::' as const;
export const DASHBOARD_SESSION_SID_GC_PREFIX = 'auxiliary::dashboard-session::sid::' as const;
export const WEBHOOK_IDEMPOTENCY_GC_PREFIX = 'auxiliary::webhook-idempotency::' as const;

export type DeleteAuxiliaryStateFn = (input: {
  lease: SessionLease;
  expectedRevision: number;
}) => Promise<{ kind: string }>;

export interface DurableAuxiliaryGcNamespacePolicy {
  name: string;
  prefix: string;
  retentionGraceMs: number;
  corruptRetentionMs: number;
  isExpired(
    record: DurableAuxiliaryStateRecord,
    now: number,
    policy: { retentionGraceMs: number; corruptRetentionMs: number },
  ): boolean;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function safeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

/** Mirrors the bounded-text rules of the canonical record parsers. */
function boundedText(value: unknown, maximum = 256): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maximum && !/[\r\n\0]/.test(trimmed);
}

function validPort(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 65_535;
}

function validLiteralIp(value: unknown): boolean {
  return typeof value === 'string' && isIP(value.trim()) !== 0;
}

function corruptExpired(record: DurableAuxiliaryStateRecord, now: number, corruptRetentionMs: number): boolean {
  return record.updatedAt + corruptRetentionMs <= now;
}

/**
 * Full envelope validation for each producer contract. A record that the
 * canonical parser would reject (missing/invalid required fields, bad enum or
 * time ordering) is treated as corrupt and retained for `corruptRetentionMs`
 * from the store row's `updatedAt`, instead of being classified by an
 * attacker- or bug-controlled `expiresAt`.
 */
function isValidTerminalRoute(raw: Record<string, unknown>): boolean {
  const expiresAt = safeNonNegativeInt(raw.expiresAt);
  return raw.version === 1
    && raw.type === 'botmux.terminal-route'
    && boundedText(raw.larkAppId)
    && boundedText(raw.sessionId)
    && boundedText(raw.ownerInstanceId)
    && boundedText(raw.host, 128)
    && validLiteralIp(raw.host)
    && validPort(raw.port)
    && expiresAt !== undefined;
}

function isTerminalRouteExpired(
  record: DurableAuxiliaryStateRecord,
  now: number,
  policy: { retentionGraceMs: number; corruptRetentionMs: number },
): boolean {
  const raw = asObject(record.value);
  if (!raw || !isValidTerminalRoute(raw)) {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  return (raw.expiresAt as number) + policy.retentionGraceMs <= now;
}

function isValidPeerEndpoint(raw: Record<string, unknown>): boolean {
  const heartbeatAt = safeNonNegativeInt(raw.heartbeatAt);
  const expiresAt = safeNonNegativeInt(raw.expiresAt);
  return raw.version === 1
    && raw.type === 'botmux.replica-pool.peer'
    && boundedText(raw.replicaId, 128)
    && boundedText(raw.host, 128)
    && validLiteralIp(raw.host)
    && validPort(raw.port)
    && (raw.status === 'online' || raw.status === 'offline')
    && heartbeatAt !== undefined
    && expiresAt !== undefined
    && expiresAt >= heartbeatAt;
}

function isPeerEndpointExpired(
  record: DurableAuxiliaryStateRecord,
  now: number,
  policy: { retentionGraceMs: number; corruptRetentionMs: number },
): boolean {
  const raw = asObject(record.value);
  if (!raw || !isValidPeerEndpoint(raw)) {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  // Valid peer records satisfy expiresAt >= heartbeatAt; an online endpoint
  // with a future expiresAt therefore stays live through this same test.
  return (raw.expiresAt as number) + policy.retentionGraceMs <= now;
}

const DASHBOARD_TOKEN_HASH_RE = /^[A-Za-z0-9_-]{32,128}$/;
const DASHBOARD_AUTH_SESSION_ID_RE = /^[A-Za-z0-9_.:-]{8,256}$/;

function validAuthSessionId(value: unknown): value is string {
  return typeof value === 'string'
    && DASHBOARD_AUTH_SESSION_ID_RE.test(value)
    && !value.includes('::');
}

function isValidDashboardSessionRecord(raw: Record<string, unknown>): boolean {
  const expiresAt = safeNonNegativeInt(raw.expiresAt);
  return raw.version === 1
    && raw.type === 'botmux.dashboard-session'
    && typeof raw.tokenHash === 'string'
    && DASHBOARD_TOKEN_HASH_RE.test(raw.tokenHash)
    && validAuthSessionId(raw.authSessionId)
    && boundedText(raw.userId)
    && safeNonNegativeInt(raw.issuedAt) !== undefined
    && expiresAt !== undefined
    && (raw.status === 'active' || raw.status === 'revoked');
}

function isValidDashboardSessionIndex(raw: Record<string, unknown>): boolean {
  const expiresAt = safeNonNegativeInt(raw.expiresAt);
  return raw.version === 1
    && raw.type === 'botmux.dashboard-session.sid'
    && validAuthSessionId(raw.authSessionId)
    && (raw.status === 'active' || raw.status === 'revoked')
    && expiresAt !== undefined;
}

function isDashboardSessionRecordExpired(
  expectedType: 'botmux.dashboard-session' | 'botmux.dashboard-session.sid',
  record: DurableAuxiliaryStateRecord,
  now: number,
  policy: { retentionGraceMs: number; corruptRetentionMs: number },
): boolean {
  const raw = asObject(record.value);
  const valid = expectedType === 'botmux.dashboard-session'
    ? (!!raw && isValidDashboardSessionRecord(raw))
    : (!!raw && isValidDashboardSessionIndex(raw));
  if (!valid || !raw) {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  // Retain BOTH active sessions and revocation tombstones until expiresAt + grace
  // so peer replica freshness caches observe revocations reliably.
  return (raw.expiresAt as number) + policy.retentionGraceMs <= now;
}

function isValidWebhookIdempotency(raw: Record<string, unknown>): boolean {
  return raw.version === 1
    && raw.type === 'botmux.webhook-idempotency'
    && safeNonNegativeInt(raw.expiresAt) !== undefined;
}

function isWebhookIdempotencyExpired(
  record: DurableAuxiliaryStateRecord,
  now: number,
  policy: { retentionGraceMs: number; corruptRetentionMs: number },
): boolean {
  const raw = asObject(record.value);
  if (!raw || !isValidWebhookIdempotency(raw)) {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  return (raw.expiresAt as number) + policy.retentionGraceMs <= now;
}

function isValidTriggerSessionOwner(raw: Record<string, unknown>): boolean {
  const updatedAt = safeNonNegativeInt(raw.updatedAt);
  const expiresAt = safeNonNegativeInt(raw.expiresAt);
  return raw.version === 1
    && raw.type === 'botmux.replica-pool.trigger-session'
    && boundedText(raw.sessionId)
    && !String(raw.sessionId).includes('::')
    && boundedText(raw.ownerReplicaId, 128)
    && boundedText(raw.larkAppId)
    && updatedAt !== undefined
    && expiresAt !== undefined
    && expiresAt >= updatedAt;
}

function isTriggerSessionExpired(
  record: DurableAuxiliaryStateRecord,
  now: number,
  policy: { retentionGraceMs: number; corruptRetentionMs: number },
): boolean {
  const raw = asObject(record.value);
  if (!raw || !isValidTriggerSessionOwner(raw)) {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  return (raw.expiresAt as number) + policy.retentionGraceMs <= now;
}

export function createDefaultAuxiliaryGcNamespaces(options?: {
  corruptRetentionMs?: number;
}): DurableAuxiliaryGcNamespacePolicy[] {
  const corruptRetentionMs = options?.corruptRetentionMs ?? DURABLE_AUXILIARY_GC_CORRUPT_RETENTION_DEFAULT_MS;
  return [
    {
      name: 'terminal-route',
      prefix: TERMINAL_ROUTE_GC_PREFIX,
      retentionGraceMs: TERMINAL_ROUTE_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: isTerminalRouteExpired,
    },
    {
      name: 'peer-endpoint',
      prefix: PEER_ENDPOINT_GC_PREFIX,
      retentionGraceMs: PEER_ENDPOINT_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: isPeerEndpointExpired,
    },
    {
      name: 'trigger-session',
      prefix: TRIGGER_SESSION_GC_PREFIX,
      retentionGraceMs: TRIGGER_SESSION_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: isTriggerSessionExpired,
    },
    {
      name: 'dashboard-session-tok',
      prefix: DASHBOARD_SESSION_TOK_GC_PREFIX,
      retentionGraceMs: DASHBOARD_SESSION_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => isDashboardSessionRecordExpired('botmux.dashboard-session', rec, now, policy),
    },
    {
      name: 'dashboard-session-sid',
      prefix: DASHBOARD_SESSION_SID_GC_PREFIX,
      retentionGraceMs: DASHBOARD_SESSION_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => isDashboardSessionRecordExpired('botmux.dashboard-session.sid', rec, now, policy),
    },
    {
      name: 'webhook-idempotency',
      prefix: WEBHOOK_IDEMPOTENCY_GC_PREFIX,
      retentionGraceMs: WEBHOOK_IDEMPOTENCY_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: isWebhookIdempotencyExpired,
    },
  ];
}

export interface DurableAuxiliaryGcNamespaceStats {
  scanned: number;
  deleted: number;
  skippedLive: number;
  skippedConflict: number;
  skippedOccupied: number;
}

export interface DurableAuxiliaryGcSweepResult {
  supported: boolean;
  skippedReason?: 'occupied' | 'lease_lost';
  scanned: number;
  deleted: number;
  skippedLive: number;
  skippedConflict: number;
  skippedOccupied: number;
  byNamespace: Record<string, DurableAuxiliaryGcNamespaceStats>;
}

function boundedOwnerId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) {
    throw new Error('ownerId must be bounded non-empty text');
  }
  return trimmed;
}

function unsupportedResult(): DurableAuxiliaryGcSweepResult {
  return {
    supported: false,
    scanned: 0,
    deleted: 0,
    skippedLive: 0,
    skippedConflict: 0,
    skippedOccupied: 0,
    byNamespace: {},
  };
}

function occupiedResult(): DurableAuxiliaryGcSweepResult {
  return {
    supported: true,
    skippedReason: 'occupied',
    scanned: 0,
    deleted: 0,
    skippedLive: 0,
    skippedConflict: 0,
    skippedOccupied: 0,
    byNamespace: {},
  };
}

function emptySweepResult(): DurableAuxiliaryGcSweepResult {
  return {
    supported: true,
    scanned: 0,
    deleted: 0,
    skippedLive: 0,
    skippedConflict: 0,
    skippedOccupied: 0,
    byNamespace: {},
  };
}

/**
 * Unified cluster-wide auxiliary retention GC.
 * Acquires a single coordination lease (`auxiliary::cluster-gc::lease`),
 * pages each namespace from a persisted resume cursor, allocates a fair
 * deletion budget across namespaces, renews the cluster lease for long
 * passes, and re-verifies expiry + revision under a per-key lease immediately
 * before deleting each row.
 */
export function createDurableAuxiliaryGc(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  namespaces?: readonly DurableAuxiliaryGcNamespacePolicy[];
  now?: () => number;
  gcLeaseDurationMs?: number;
  keyLeaseDurationMs?: number;
  maxDeletesPerPass?: number;
  pageLimit?: number;
  maxPagesPerNamespace?: number;
}) {
  const ownerId = boundedOwnerId(input.ownerId);
  const now = input.now ?? Date.now;
  const namespaces = input.namespaces ?? createDefaultAuxiliaryGcNamespaces();
  const gcLeaseDurationMs = input.gcLeaseDurationMs ?? DURABLE_AUXILIARY_GC_LEASE_DURATION_DEFAULT_MS;
  const keyLeaseDurationMs = input.keyLeaseDurationMs ?? DURABLE_AUXILIARY_GC_KEY_LEASE_DURATION_DEFAULT_MS;
  const defaultMaxDeletes = input.maxDeletesPerPass ?? DURABLE_AUXILIARY_GC_MAX_DELETES_DEFAULT;
  const defaultPageLimit = input.pageLimit ?? DURABLE_AUXILIARY_GC_PAGE_LIMIT_DEFAULT;
  const defaultMaxPages = input.maxPagesPerNamespace ?? DURABLE_AUXILIARY_GC_MAX_PAGES_PER_NS_DEFAULT;

  function cursorKey(namespaceName: string): string {
    return `${DURABLE_AUXILIARY_GC_CURSOR_PREFIX}${namespaceName}`;
  }

  /** Read the persisted page-boundary resume cursor; absent/invalid => start. */
  async function readCursor(namespaceName: string): Promise<string | undefined> {
    const record = await input.store.readAuxiliaryState(cursorKey(namespaceName));
    const raw = asObject(record?.value);
    if (raw && raw.type === DURABLE_AUXILIARY_GC_CURSOR_TYPE && typeof raw.afterStateKey === 'string' && raw.afterStateKey) {
      return raw.afterStateKey;
    }
    return undefined;
  }

  /**
   * Persist the resume position for a namespace. `afterStateKey === null`
   * means the prefix was fully scanned and the next pass wraps to its start.
   * Cursor checkpoints are best-effort with respect to lease contention; a
   * store failure propagates and aborts the pass (the runtime warns and the
   * next tick retries from the last checkpoint).
   */
  async function writeCursor(namespaceName: string, afterStateKey: string | null): Promise<void> {
    const key = cursorKey(namespaceName);
    const acquired = await input.store.acquireSessionLease({
      sessionKey: key,
      ownerId,
      leaseDurationMs: keyLeaseDurationMs,
    });
    if (acquired.kind !== 'acquired') return;
    try {
      const current = await input.store.readAuxiliaryState(key);
      const written = await input.store.writeAuxiliaryState({
        lease: acquired.lease,
        expectedRevision: current?.revision ?? null,
        value: {
          version: 1,
          type: DURABLE_AUXILIARY_GC_CURSOR_TYPE,
          afterStateKey,
        } as DurableJson,
      });
      if (written.kind !== 'written') {
        // CAS/lease contention: leave the previous cursor in place.
      }
    } finally {
      await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
    }
  }

  async function sweepOnce(options?: {
    maxDeletesPerPass?: number;
    pageLimit?: number;
    maxPagesPerNamespace?: number;
  }): Promise<DurableAuxiliaryGcSweepResult> {
    const deleteAuxiliaryState = (input.store as DurableCoordinationStore & {
      deleteAuxiliaryState?: DeleteAuxiliaryStateFn;
    }).deleteAuxiliaryState;
    if (typeof deleteAuxiliaryState !== 'function' || typeof input.store.listAuxiliaryStates !== 'function') {
      return unsupportedResult();
    }

    const gcLeaseAcquisition = await input.store.acquireSessionLease({
      sessionKey: DURABLE_AUXILIARY_GC_LEASE_KEY,
      ownerId,
      leaseDurationMs: gcLeaseDurationMs,
    });
    if (gcLeaseAcquisition.kind !== 'acquired') {
      return occupiedResult();
    }
    let activeGcLease: SessionLease = gcLeaseAcquisition.lease;
    let gcLeaseLost = false;

    const maxDeletesPerPass = Math.max(1, options?.maxDeletesPerPass ?? defaultMaxDeletes);
    const pageLimit = Math.max(1, options?.pageLimit ?? defaultPageLimit);
    const maxPagesPerNamespace = Math.max(1, options?.maxPagesPerNamespace ?? defaultMaxPages);

    const byNamespace: Record<string, DurableAuxiliaryGcNamespaceStats> = {};
    let totalScanned = 0;
    let totalDeleted = 0;
    let totalSkippedLive = 0;
    let totalSkippedConflict = 0;
    let totalSkippedOccupied = 0;
    let remainingBudget = maxDeletesPerPass;

    try {
      for (let nsIdx = 0; nsIdx < namespaces.length && remainingBudget > 0 && !gcLeaseLost; nsIdx += 1) {
        const ns = namespaces[nsIdx]!;
        const remainingNamespaces = namespaces.length - nsIdx;
        // Fair share per namespace so one noisy namespace cannot starve others;
        // unused budget automatically rolls forward to subsequent namespaces.
        const nsBudget = Math.max(1, Math.ceil(remainingBudget / remainingNamespaces));
        const stats: DurableAuxiliaryGcNamespaceStats = {
          scanned: 0,
          deleted: 0,
          skippedLive: 0,
          skippedConflict: 0,
          skippedOccupied: 0,
        };
        byNamespace[ns.name] = stats;

        let nsAttempted = 0;
        // Page-boundary cursor from the previous pass (persisted in the store so
        // the resume survives process restarts and lease moving to another replica).
        let pageAfter: string | undefined = await readCursor(ns.name);
        let lastPageStartCursor: string | undefined;
        let budgetInterrupted = false;
        let reachedEnd = false;

        for (
          let page = 0;
          page < maxPagesPerNamespace && nsAttempted < nsBudget && remainingBudget > 0 && !gcLeaseLost;
          page += 1
        ) {
          // Renew the cluster lease around its half-TTL mark. A stale result
          // means another owner took over; stop starting new pages/work.
          const renewAt = activeGcLease.leaseUntil - Math.floor(gcLeaseDurationMs / 2);
          if (now() >= renewAt) {
            const renewal = await input.store.renewSessionLease({
              lease: activeGcLease,
              leaseDurationMs: gcLeaseDurationMs,
            });
            if (renewal.kind !== 'applied') {
              gcLeaseLost = true;
              break;
            }
            activeGcLease = renewal.lease;
          }

          lastPageStartCursor = pageAfter;
          const res = await input.store.listAuxiliaryStates({
            prefix: ns.prefix,
            ...(pageAfter !== undefined ? { afterStateKey: pageAfter } : {}),
            limit: pageLimit,
          });
          const checkNow = now();

          for (const rec of res.records) {
            if (!rec.stateKey.startsWith(ns.prefix)) continue;
            if (rec.stateKey === DURABLE_AUXILIARY_GC_LEASE_KEY) continue;
            stats.scanned += 1;
            totalScanned += 1;

            if (!ns.isExpired(rec, checkNow, ns)) {
              stats.skippedLive += 1;
              totalSkippedLive += 1;
              continue;
            }
            if (nsAttempted >= nsBudget || remainingBudget <= 0) {
              budgetInterrupted = true;
              break;
            }

            nsAttempted += 1;
            remainingBudget -= 1;

            const keyLease = await input.store.acquireSessionLease({
              sessionKey: rec.stateKey,
              ownerId,
              leaseDurationMs: keyLeaseDurationMs,
            });
            if (keyLease.kind !== 'acquired') {
              stats.skippedOccupied += 1;
              totalSkippedOccupied += 1;
              continue;
            }
            try {
              const latest = await input.store.readAuxiliaryState(rec.stateKey);
              if (!latest) continue;
              if (latest.revision !== rec.revision || !ns.isExpired(latest, now(), ns)) {
                stats.skippedConflict += 1;
                totalSkippedConflict += 1;
                continue;
              }
              const delRes = await deleteAuxiliaryState.call(input.store, {
                lease: keyLease.lease,
                expectedRevision: latest.revision,
              });
              if (delRes.kind === 'deleted') {
                stats.deleted += 1;
                totalDeleted += 1;
              } else if (delRes.kind === 'conflict' || delRes.kind === 'stale_lease' || delRes.kind === 'fenced') {
                stats.skippedConflict += 1;
                totalSkippedConflict += 1;
              }
            } finally {
              await input.store.releaseSessionLease(keyLease.lease).catch(() => undefined);
            }
          }

          if (gcLeaseLost || budgetInterrupted) break;

          if (!res.nextStateKey || (lastPageStartCursor !== undefined && res.nextStateKey <= lastPageStartCursor)) {
            reachedEnd = true;
            break;
          }
          pageAfter = res.nextStateKey;
        }

        // Checkpoint the resume position once per namespace. An interrupted
        // page is restarted from its own start cursor next pass: deleted rows
        // are gone, while transient occupied/conflict skips get retried.
        let exitCursor: string | null;
        if (gcLeaseLost) {
          exitCursor = pageAfter ?? null;
        } else if (reachedEnd) {
          exitCursor = null;
        } else if (budgetInterrupted) {
          exitCursor = lastPageStartCursor ?? null;
        } else {
          exitCursor = pageAfter ?? null;
        }
        await writeCursor(ns.name, exitCursor);
      }

      return {
        supported: true,
        ...(gcLeaseLost ? { skippedReason: 'lease_lost' as const } : {}),
        scanned: totalScanned,
        deleted: totalDeleted,
        skippedLive: totalSkippedLive,
        skippedConflict: totalSkippedConflict,
        skippedOccupied: totalSkippedOccupied,
        byNamespace,
      };
    } finally {
      // Release is owner+epoch scoped in the store; if the lease was lost and
      // another owner took over, this is a no-op rather than releasing theirs.
      await input.store.releaseSessionLease(activeGcLease).catch(() => undefined);
    }
  }

  return { sweepOnce };
}

export interface DurableAuxiliaryGcRuntime {
  runNow(): Promise<DurableAuxiliaryGcSweepResult>;
  /** Stops timers and bounded-waits for an in-flight sweep to settle. */
  stop(): Promise<void>;
}

/**
 * Periodic background runner for unified auxiliary retention GC.
 * Serializes overlapping ticks and stops cleanly during graceful shutdown.
 */
export function startDurableAuxiliaryGcRuntime(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  namespaces?: readonly DurableAuxiliaryGcNamespacePolicy[];
  intervalMs?: number;
  initialDelayMs?: number;
  now?: () => number;
  onWarn?: (message: string) => void;
  stopDrainMs?: number;
}): DurableAuxiliaryGcRuntime {
  const intervalMs = Math.max(1_000, input.intervalMs ?? DURABLE_AUXILIARY_GC_INTERVAL_DEFAULT_MS);
  const initialDelayMs = Math.max(0, input.initialDelayMs ?? DURABLE_AUXILIARY_GC_INITIAL_DELAY_DEFAULT_MS);
  const stopDrainMs = Math.max(0, input.stopDrainMs ?? DURABLE_AUXILIARY_GC_STOP_DRAIN_MS);
  const gc = createDurableAuxiliaryGc({
    store: input.store,
    ownerId: input.ownerId,
    ...(input.namespaces ? { namespaces: input.namespaces } : {}),
    ...(input.now ? { now: input.now } : {}),
  });

  let stopped = false;
  let inFlight: Promise<DurableAuxiliaryGcSweepResult> | undefined;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let periodicTimer: ReturnType<typeof setInterval> | undefined;

  const runNow = (): Promise<DurableAuxiliaryGcSweepResult> => {
    if (stopped) {
      return Promise.resolve(unsupportedResult());
    }
    if (inFlight) return inFlight;
    const work = gc.sweepOnce().catch(error => {
      input.onWarn?.(`auxiliary GC sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      return emptySweepResult();
    }).finally(() => {
      if (inFlight === work) inFlight = undefined;
    });
    inFlight = work;
    return work;
  };

  initialTimer = setTimeout(() => {
    initialTimer = undefined;
    if (stopped) return;
    void runNow();
    periodicTimer = setInterval(() => {
      if (!stopped) void runNow();
    }, intervalMs);
    periodicTimer.unref?.();
  }, initialDelayMs);
  initialTimer.unref?.();

  return {
    runNow,
    async stop(): Promise<void> {
      stopped = true;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = undefined;
      }
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = undefined;
      }
      if (!inFlight) return;
      // Bounded drain: let a sweep already in progress finish (its own error
      // handling never rejects), but do not block shutdown indefinitely.
      await Promise.race([
        inFlight.then(() => undefined, () => undefined),
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, stopDrainMs);
          timer.unref?.();
        }),
      ]);
    },
  };
}
