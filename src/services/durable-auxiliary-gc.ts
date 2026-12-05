import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  SessionLease,
} from './durable-coordination.js';

export const DURABLE_AUXILIARY_GC_LEASE_KEY = 'auxiliary::cluster-gc::lease' as const;
export const DURABLE_AUXILIARY_GC_INTERVAL_DEFAULT_MS = 15 * 60_000;
export const DURABLE_AUXILIARY_GC_INITIAL_DELAY_DEFAULT_MS = 60_000;
export const DURABLE_AUXILIARY_GC_CORRUPT_RETENTION_DEFAULT_MS = 24 * 60 * 60_000;
export const DURABLE_AUXILIARY_GC_LEASE_DURATION_DEFAULT_MS = 30_000;
export const DURABLE_AUXILIARY_GC_KEY_LEASE_DURATION_DEFAULT_MS = 10_000;
export const DURABLE_AUXILIARY_GC_MAX_DELETES_DEFAULT = 128;
export const DURABLE_AUXILIARY_GC_PAGE_LIMIT_DEFAULT = 256;
export const DURABLE_AUXILIARY_GC_MAX_PAGES_PER_NS_DEFAULT = 32;

export const TERMINAL_ROUTE_GC_PREFIX = 'auxiliary::terminal-route::session::' as const;
export const PEER_ENDPOINT_GC_PREFIX = 'auxiliary::replica-pool::peer::' as const;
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

function corruptExpired(record: DurableAuxiliaryStateRecord, now: number, corruptRetentionMs: number): boolean {
  return record.updatedAt + corruptRetentionMs <= now;
}

function isTerminalRouteExpired(
  record: DurableAuxiliaryStateRecord,
  now: number,
  policy: { retentionGraceMs: number; corruptRetentionMs: number },
): boolean {
  const raw = asObject(record.value);
  if (!raw || raw.version !== 1 || raw.type !== 'botmux.terminal-route') {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  const expiresAt = safeNonNegativeInt(raw.expiresAt);
  if (expiresAt === undefined) return corruptExpired(record, now, policy.corruptRetentionMs);
  return expiresAt + policy.retentionGraceMs <= now;
}

function isPeerEndpointExpired(
  record: DurableAuxiliaryStateRecord,
  now: number,
  policy: { retentionGraceMs: number; corruptRetentionMs: number },
): boolean {
  const raw = asObject(record.value);
  if (!raw || raw.version !== 1 || raw.type !== 'botmux.replica-pool.peer') {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  const heartbeatAt = safeNonNegativeInt(raw.heartbeatAt);
  const expiresAt = safeNonNegativeInt(raw.expiresAt);
  if (heartbeatAt === undefined || expiresAt === undefined) {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  if (raw.status === 'online' && expiresAt > now) return false;
  if (raw.status !== 'online' && raw.status !== 'offline') {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  return Math.max(heartbeatAt, expiresAt) + policy.retentionGraceMs <= now;
}

function isDashboardSessionRecordExpired(
  expectedType: 'botmux.dashboard-session' | 'botmux.dashboard-session.sid',
  record: DurableAuxiliaryStateRecord,
  now: number,
  policy: { retentionGraceMs: number; corruptRetentionMs: number },
): boolean {
  const raw = asObject(record.value);
  if (!raw || raw.version !== 1 || raw.type !== expectedType) {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  const expiresAt = safeNonNegativeInt(raw.expiresAt);
  if (expiresAt === undefined) return corruptExpired(record, now, policy.corruptRetentionMs);
  // Retain BOTH active sessions and revocation tombstones until expiresAt + grace
  // so peer replica freshness caches observe revocations reliably.
  return expiresAt + policy.retentionGraceMs <= now;
}

function isWebhookIdempotencyExpired(
  record: DurableAuxiliaryStateRecord,
  now: number,
  policy: { retentionGraceMs: number; corruptRetentionMs: number },
): boolean {
  const raw = asObject(record.value);
  if (!raw || raw.version !== 1 || raw.type !== 'botmux.webhook-idempotency') {
    return corruptExpired(record, now, policy.corruptRetentionMs);
  }
  const expiresAt = safeNonNegativeInt(raw.expiresAt);
  if (expiresAt === undefined) return corruptExpired(record, now, policy.corruptRetentionMs);
  return expiresAt + policy.retentionGraceMs <= now;
}

export function createDefaultAuxiliaryGcNamespaces(options?: {
  corruptRetentionMs?: number;
}): DurableAuxiliaryGcNamespacePolicy[] {
  const corruptRetentionMs = options?.corruptRetentionMs ?? DURABLE_AUXILIARY_GC_CORRUPT_RETENTION_DEFAULT_MS;
  return [
    {
      name: 'terminal-route',
      prefix: TERMINAL_ROUTE_GC_PREFIX,
      retentionGraceMs: 10 * 60_000,
      corruptRetentionMs,
      isExpired: isTerminalRouteExpired,
    },
    {
      name: 'peer-endpoint',
      prefix: PEER_ENDPOINT_GC_PREFIX,
      retentionGraceMs: 10 * 60_000,
      corruptRetentionMs,
      isExpired: isPeerEndpointExpired,
    },
    {
      name: 'dashboard-session-tok',
      prefix: DASHBOARD_SESSION_TOK_GC_PREFIX,
      retentionGraceMs: 15 * 60_000,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => isDashboardSessionRecordExpired('botmux.dashboard-session', rec, now, policy),
    },
    {
      name: 'dashboard-session-sid',
      prefix: DASHBOARD_SESSION_SID_GC_PREFIX,
      retentionGraceMs: 15 * 60_000,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => isDashboardSessionRecordExpired('botmux.dashboard-session.sid', rec, now, policy),
    },
    {
      name: 'webhook-idempotency',
      prefix: WEBHOOK_IDEMPOTENCY_GC_PREFIX,
      retentionGraceMs: 10 * 60_000,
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
  skippedReason?: 'occupied';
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

/**
 * Unified cluster-wide auxiliary retention GC.
 * Acquires a single coordination lease (`auxiliary::cluster-gc::lease`),
 * allocates a fair deletion budget across namespaces, and re-verifies expiry +
 * revision under a per-key lease immediately before deleting each row.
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

  async function sweepOnce(options?: {
    maxDeletesPerPass?: number;
    pageLimit?: number;
    maxPagesPerNamespace?: number;
  }): Promise<DurableAuxiliaryGcSweepResult> {
    const deleteAuxiliaryState = (input.store as DurableCoordinationStore & {
      deleteAuxiliaryState?: DeleteAuxiliaryStateFn;
    }).deleteAuxiliaryState;
    if (typeof deleteAuxiliaryState !== 'function' || typeof input.store.listAuxiliaryStates !== 'function') {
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

    const gcLease = await input.store.acquireSessionLease({
      sessionKey: DURABLE_AUXILIARY_GC_LEASE_KEY,
      ownerId,
      leaseDurationMs: gcLeaseDurationMs,
    });
    if (gcLease.kind !== 'acquired') {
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
      for (let nsIdx = 0; nsIdx < namespaces.length && remainingBudget > 0; nsIdx += 1) {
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
        let afterStateKey: string | undefined;

        for (let page = 0; page < maxPagesPerNamespace && nsAttempted < nsBudget && remainingBudget > 0; page += 1) {
          const res = await input.store.listAuxiliaryStates({
            prefix: ns.prefix,
            ...(afterStateKey !== undefined ? { afterStateKey } : {}),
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
            if (nsAttempted >= nsBudget || remainingBudget <= 0) break;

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

          if (!res.nextStateKey || (afterStateKey !== undefined && res.nextStateKey <= afterStateKey)) {
            break;
          }
          afterStateKey = res.nextStateKey;
        }
      }

      return {
        supported: true,
        scanned: totalScanned,
        deleted: totalDeleted,
        skippedLive: totalSkippedLive,
        skippedConflict: totalSkippedConflict,
        skippedOccupied: totalSkippedOccupied,
        byNamespace,
      };
    } finally {
      await input.store.releaseSessionLease(gcLease.lease).catch(() => undefined);
    }
  }

  return { sweepOnce };
}

export interface DurableAuxiliaryGcRuntime {
  runNow(): Promise<DurableAuxiliaryGcSweepResult>;
  stop(): void;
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
}): DurableAuxiliaryGcRuntime {
  const intervalMs = Math.max(1_000, input.intervalMs ?? DURABLE_AUXILIARY_GC_INTERVAL_DEFAULT_MS);
  const initialDelayMs = Math.max(0, input.initialDelayMs ?? DURABLE_AUXILIARY_GC_INITIAL_DELAY_DEFAULT_MS);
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
      return Promise.resolve({
        supported: false,
        scanned: 0,
        deleted: 0,
        skippedLive: 0,
        skippedConflict: 0,
        skippedOccupied: 0,
        byNamespace: {},
      });
    }
    if (inFlight) return inFlight;
    const work = gc.sweepOnce().catch(error => {
      input.onWarn?.(`auxiliary GC sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      return {
        supported: true,
        scanned: 0,
        deleted: 0,
        skippedLive: 0,
        skippedConflict: 0,
        skippedOccupied: 0,
        byNamespace: {},
      };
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
    stop(): void {
      stopped = true;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = undefined;
      }
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = undefined;
      }
    },
  };
}
