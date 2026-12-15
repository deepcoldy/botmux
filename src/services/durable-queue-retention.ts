import { randomBytes } from 'node:crypto';
import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  DurableJson,
  PruneTerminalCoordinationRecordsResult,
  SessionLease,
} from './durable-coordination.js';

export const DURABLE_QUEUE_RETENTION_LEASE_KEY = 'auxiliary::queue-gc::lease' as const;
export const DURABLE_QUEUE_RETENTION_TELEMETRY_KEY = DURABLE_QUEUE_RETENTION_LEASE_KEY;
export const DURABLE_QUEUE_RETENTION_TELEMETRY_TYPE = 'botmux.queue-retention-telemetry' as const;

const DAY_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;

export const DURABLE_QUEUE_INBOX_RETENTION_MIN_DAYS = 7;
export const DURABLE_QUEUE_INBOX_RETENTION_DEFAULT_DAYS = 30;
export const DURABLE_QUEUE_OUTBOX_RETENTION_MIN_DAYS = 1;
export const DURABLE_QUEUE_OUTBOX_RETENTION_DEFAULT_DAYS = 30;
export const DURABLE_QUEUE_CONTROL_RETENTION_MIN_DAYS = 7;
export const DURABLE_QUEUE_CONTROL_RETENTION_DEFAULT_DAYS = 30;
export const DURABLE_QUEUE_RETENTION_MAX_DAYS = 3_650;

export const DURABLE_QUEUE_INBOX_RETENTION_DEFAULT_MS =
  DURABLE_QUEUE_INBOX_RETENTION_DEFAULT_DAYS * DAY_MS;
export const DURABLE_QUEUE_OUTBOX_RETENTION_DEFAULT_MS =
  DURABLE_QUEUE_OUTBOX_RETENTION_DEFAULT_DAYS * DAY_MS;
export const DURABLE_QUEUE_CONTROL_RETENTION_DEFAULT_MS =
  DURABLE_QUEUE_CONTROL_RETENTION_DEFAULT_DAYS * DAY_MS;

export const DURABLE_QUEUE_RETENTION_INTERVAL_DEFAULT_MS = 15 * MINUTE_MS;
export const DURABLE_QUEUE_RETENTION_INITIAL_DELAY_DEFAULT_MS = 90_000;
export const DURABLE_QUEUE_RETENTION_LEASE_DURATION_DEFAULT_MS = 30_000;
export const DURABLE_QUEUE_RETENTION_BATCH_LIMIT_DEFAULT = 256;
export const DURABLE_QUEUE_RETENTION_MAX_BATCHES_DEFAULT = 8;
export const DURABLE_QUEUE_RETENTION_STOP_DRAIN_MS = 5_000;

export interface DurableQueueRetentionConfig {
  enabled: boolean;
  inboxRetentionMs: number;
  outboxRetentionMs: number;
  controlRetentionMs: number;
  intervalMs: number;
  batchLimit: number;
  warnings: string[];
}

export interface DurableQueueRetentionTelemetry {
  lastSweepAt?: number;
  lastInboxDeleted?: number;
  lastOutboxDeleted?: number;
  lastControlOperationsDeleted?: number;
  lastHasMore?: boolean;
  lastErrors?: number;
}

export interface DurableQueueRetentionStatus extends DurableQueueRetentionTelemetry {
  supported: boolean;
}

export interface DurableQueueRetentionSweepResult {
  supported: boolean;
  skippedReason?: 'unsupported' | 'occupied' | 'clock_unavailable' | 'lease_lost';
  batchesRun: number;
  inboxDeleted: number;
  outboxDeleted: number;
  controlOperationsDeleted: number;
  hasMore: boolean;
  errors: number;
}

export interface DurableQueueRetentionRuntime {
  runNow(): Promise<DurableQueueRetentionSweepResult>;
  stop(): Promise<void>;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function safeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function boundedOwnerId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) {
    throw new Error('ownerId must be bounded non-empty text');
  }
  return trimmed;
}

/**
 * Mints a boot-unique cluster GC owner identity so overlapping container
 * restarts sharing replicaId and PID 1 never reuse a live fencing epoch.
 */
export function createDurableQueueRetentionOwnerId(replicaId: string): string {
  const safeReplica = replicaId.trim().slice(0, 128) || 'unknown';
  return boundedOwnerId(
    `queue-retention-dashboard:${safeReplica}:${process.pid}:${randomBytes(12).toString('hex')}`,
  );
}

function parseBoolEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  defaultValue: boolean,
  warnings: string[],
): boolean {
  const raw = env[key];
  if (raw === undefined || !raw.trim()) return defaultValue;
  const norm = raw.trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true;
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  warnings.push(`invalid ${key}=${raw}; using default ${defaultValue}`);
  return defaultValue;
}

function parseIntRangeEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  min: number,
  max: number,
  defaultValue: number,
  warnings: string[],
): number {
  const raw = env[key];
  if (raw === undefined || !raw.trim()) return defaultValue;
  if (!/^\d+$/.test(raw.trim())) {
    warnings.push(`invalid ${key}=${raw}; expected integer in [${min}, ${max}], using default ${defaultValue}`);
    return defaultValue;
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    warnings.push(`out-of-range ${key}=${raw}; expected integer in [${min}, ${max}], using default ${defaultValue}`);
    return defaultValue;
  }
  return parsed;
}

/**
 * Resolves terminal coordination queue retention GC configuration from process
 * environment variables. Inbox and control-operation retention enforce a 7-day
 * floor so auxiliary TTL GC (`inbox-admission-evidence` and
 * `session-control-effect`) always observe terminal rows before compaction.
 */
export function resolveDurableQueueRetentionConfig(
  env: Readonly<Record<string, string | undefined>>,
): DurableQueueRetentionConfig {
  const warnings: string[] = [];
  const enabled = parseBoolEnv(env, 'BOTMUX_DURABLE_QUEUE_GC_ENABLED', true, warnings);
  const inboxDays = parseIntRangeEnv(
    env,
    'BOTMUX_DURABLE_INBOX_RETENTION_DAYS',
    DURABLE_QUEUE_INBOX_RETENTION_MIN_DAYS,
    DURABLE_QUEUE_RETENTION_MAX_DAYS,
    DURABLE_QUEUE_INBOX_RETENTION_DEFAULT_DAYS,
    warnings,
  );
  const outboxDays = parseIntRangeEnv(
    env,
    'BOTMUX_DURABLE_OUTBOX_RETENTION_DAYS',
    DURABLE_QUEUE_OUTBOX_RETENTION_MIN_DAYS,
    DURABLE_QUEUE_RETENTION_MAX_DAYS,
    DURABLE_QUEUE_OUTBOX_RETENTION_DEFAULT_DAYS,
    warnings,
  );
  const controlDays = parseIntRangeEnv(
    env,
    'BOTMUX_DURABLE_CONTROL_RETENTION_DAYS',
    DURABLE_QUEUE_CONTROL_RETENTION_MIN_DAYS,
    DURABLE_QUEUE_RETENTION_MAX_DAYS,
    DURABLE_QUEUE_CONTROL_RETENTION_DEFAULT_DAYS,
    warnings,
  );
  const intervalMinutes = parseIntRangeEnv(
    env,
    'BOTMUX_DURABLE_QUEUE_GC_INTERVAL_MINUTES',
    1,
    1_440,
    15,
    warnings,
  );
  const batchLimit = parseIntRangeEnv(
    env,
    'BOTMUX_DURABLE_QUEUE_GC_BATCH_LIMIT',
    1,
    5_000,
    DURABLE_QUEUE_RETENTION_BATCH_LIMIT_DEFAULT,
    warnings,
  );
  return {
    enabled,
    inboxRetentionMs: inboxDays * DAY_MS,
    outboxRetentionMs: outboxDays * DAY_MS,
    controlRetentionMs: controlDays * DAY_MS,
    intervalMs: intervalMinutes * MINUTE_MS,
    batchLimit,
    warnings,
  };
}

function parseTelemetryRecord(
  record: DurableAuxiliaryStateRecord | undefined,
): DurableQueueRetentionTelemetry {
  const raw = asObject(record?.value);
  if (!raw || raw.version !== 1 || raw.type !== DURABLE_QUEUE_RETENTION_TELEMETRY_TYPE) return {};
  const lastSweepAt = safeNonNegativeInt(raw.lastSweepAt);
  const lastInboxDeleted = safeNonNegativeInt(raw.lastInboxDeleted);
  const lastOutboxDeleted = safeNonNegativeInt(raw.lastOutboxDeleted);
  const lastControlOperationsDeleted = safeNonNegativeInt(raw.lastControlOperationsDeleted);
  const lastErrors = safeNonNegativeInt(raw.lastErrors);
  const lastHasMore = typeof raw.lastHasMore === 'boolean' ? raw.lastHasMore : undefined;
  return {
    ...(lastSweepAt !== undefined ? { lastSweepAt } : {}),
    ...(lastInboxDeleted !== undefined ? { lastInboxDeleted } : {}),
    ...(lastOutboxDeleted !== undefined ? { lastOutboxDeleted } : {}),
    ...(lastControlOperationsDeleted !== undefined ? { lastControlOperationsDeleted } : {}),
    ...(lastHasMore !== undefined ? { lastHasMore } : {}),
    ...(lastErrors !== undefined ? { lastErrors } : {}),
  };
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && (error.name === 'AbortError' || /aborted/i.test(error.message));
}

/**
 * Read-only cluster telemetry reader for `/api/cluster/overview` and Prometheus.
 * Propagates abort signals so timeout/disconnect surfaces as degraded rather
 * than a falsely empty healthy telemetry snapshot.
 */
export async function readDurableQueueRetentionStatus(
  store: Pick<
    DurableCoordinationStore,
    'readAuxiliaryState' | 'pruneTerminalCoordinationRecords' | 'readStoreTime'
  >,
  options?: { signal?: AbortSignal },
): Promise<DurableQueueRetentionStatus> {
  const supported =
    typeof store.pruneTerminalCoordinationRecords === 'function'
    && typeof store.readStoreTime === 'function';
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('queue retention status read aborted');
  }
  try {
    const rec = await store.readAuxiliaryState(DURABLE_QUEUE_RETENTION_TELEMETRY_KEY);
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('queue retention status read aborted');
    }
    return {
      supported,
      ...parseTelemetryRecord(rec),
    };
  } catch (error) {
    if (isAbortLikeError(error, options?.signal)) throw error;
    return { supported };
  }
}

function assertRetentionMs(value: number, name: string, minMs: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minMs) {
    throw new Error(`${name} must be a safe integer >= ${minMs}`);
  }
  return value;
}

/**
 * Cluster-wide retention compaction GC for terminal coordination records
 * (`durable_inbox` completed, `durable_outbox` delivered, and
 * `durable_control_operations` completed).
 *
 * Safety invariants:
 * 1. Single-leader mutual exclusion via `auxiliary::queue-gc::lease`.
 * 2. Authoritative store clock (`store.readStoreTime()`); fails closed with
 *    zero deletions when the store clock is absent or unreadable.
 * 3. Every prune batch is lease-fenced inside the provider transaction.
 * 4. Retention floors (default 30d; min 7d for inbox/control, 1d for outbox)
 *    guarantee auxiliary evidence GC and platform dedup windows always finish
 *    long before terminal queue rows are compacted.
 */
export function createDurableQueueRetentionGc(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  inboxRetentionMs?: number;
  outboxRetentionMs?: number;
  controlRetentionMs?: number;
  leaseDurationMs?: number;
  batchLimit?: number;
  maxBatchesPerPass?: number;
  onWarn?: (message: string) => void;
}) {
  const ownerId = boundedOwnerId(input.ownerId);
  const inboxRetentionMs = assertRetentionMs(
    input.inboxRetentionMs ?? DURABLE_QUEUE_INBOX_RETENTION_DEFAULT_MS,
    'inboxRetentionMs',
    DURABLE_QUEUE_INBOX_RETENTION_MIN_DAYS * DAY_MS,
  );
  const outboxRetentionMs = assertRetentionMs(
    input.outboxRetentionMs ?? DURABLE_QUEUE_OUTBOX_RETENTION_DEFAULT_MS,
    'outboxRetentionMs',
    DURABLE_QUEUE_OUTBOX_RETENTION_MIN_DAYS * DAY_MS,
  );
  const controlRetentionMs = assertRetentionMs(
    input.controlRetentionMs ?? DURABLE_QUEUE_CONTROL_RETENTION_DEFAULT_MS,
    'controlRetentionMs',
    DURABLE_QUEUE_CONTROL_RETENTION_MIN_DAYS * DAY_MS,
  );
  const leaseDurationMs = input.leaseDurationMs ?? DURABLE_QUEUE_RETENTION_LEASE_DURATION_DEFAULT_MS;
  const defaultBatchLimit = input.batchLimit ?? DURABLE_QUEUE_RETENTION_BATCH_LIMIT_DEFAULT;
  const defaultMaxBatches = input.maxBatchesPerPass ?? DURABLE_QUEUE_RETENTION_MAX_BATCHES_DEFAULT;

  async function sweepOnce(options?: {
    batchLimit?: number;
    maxBatchesPerPass?: number;
  }): Promise<DurableQueueRetentionSweepResult> {
    const pruneFn = input.store.pruneTerminalCoordinationRecords?.bind(input.store);
    const readStoreTime = input.store.readStoreTime?.bind(input.store);
    if (!pruneFn || !readStoreTime) {
      return {
        supported: false,
        skippedReason: 'unsupported',
        batchesRun: 0,
        inboxDeleted: 0,
        outboxDeleted: 0,
        controlOperationsDeleted: 0,
        hasMore: false,
        errors: 0,
      };
    }

    const acquired = await input.store.acquireSessionLease({
      sessionKey: DURABLE_QUEUE_RETENTION_LEASE_KEY,
      ownerId,
      leaseDurationMs,
    });
    if (acquired.kind !== 'acquired') {
      return {
        supported: true,
        skippedReason: 'occupied',
        batchesRun: 0,
        inboxDeleted: 0,
        outboxDeleted: 0,
        controlOperationsDeleted: 0,
        hasMore: false,
        errors: 0,
      };
    }

    let activeLease: SessionLease = acquired.lease;
    let leaseLost = false;

    async function readClock(): Promise<number | undefined> {
      try {
        const ts = await readStoreTime!();
        return Number.isSafeInteger(ts) && ts >= 0 ? ts : undefined;
      } catch (error) {
        input.onWarn?.(
          `queue retention GC readStoreTime failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      }
    }

    async function ensureLease(): Promise<boolean> {
      const storeNow = await readClock();
      const renewAt = activeLease.leaseUntil - Math.max(1, Math.floor(leaseDurationMs / 2));
      if (storeNow !== undefined && storeNow < renewAt) return true;
      const renewed = await input.store.renewSessionLease({
        lease: activeLease,
        leaseDurationMs,
      });
      if (renewed.kind !== 'applied') {
        leaseLost = true;
        return false;
      }
      activeLease = renewed.lease;
      return true;
    }

    try {
      const sweepNow = await readClock();
      if (sweepNow === undefined) {
        return {
          supported: true,
          skippedReason: 'clock_unavailable',
          batchesRun: 0,
          inboxDeleted: 0,
          outboxDeleted: 0,
          controlOperationsDeleted: 0,
          hasMore: false,
          errors: 0,
        };
      }

      const limitPerTable = Math.max(1, Math.min(5_000, options?.batchLimit ?? defaultBatchLimit));
      const maxBatches = Math.max(1, options?.maxBatchesPerPass ?? defaultMaxBatches);
      const inboxCompletedBefore = Math.max(0, sweepNow - inboxRetentionMs);
      const outboxDeliveredBefore = Math.max(0, sweepNow - outboxRetentionMs);
      const controlCompletedBefore = Math.max(0, sweepNow - controlRetentionMs);

      let batchesRun = 0;
      let inboxDeleted = 0;
      let outboxDeleted = 0;
      let controlOperationsDeleted = 0;
      let hasMore = false;
      let errors = 0;

      for (let batch = 0; batch < maxBatches && !leaseLost; batch += 1) {
        if (!(await ensureLease())) break;
        let res: PruneTerminalCoordinationRecordsResult;
        try {
          res = await pruneFn({
            lease: activeLease,
            inboxCompletedBefore,
            outboxDeliveredBefore,
            controlCompletedBefore,
            limitPerTable,
          });
        } catch (error) {
          errors += 1;
          input.onWarn?.(
            `queue retention GC prune batch failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          break;
        }
        if (res.kind === 'stale_lease') {
          leaseLost = true;
          break;
        }
        batchesRun += 1;
        inboxDeleted += res.inboxDeleted;
        outboxDeleted += res.outboxDeleted;
        controlOperationsDeleted += res.controlOperationsDeleted;
        hasMore = res.hasMore;
        if (!hasMore) break;
      }

      if (!leaseLost && (await ensureLease())) {
        try {
          const existing = await input.store.readAuxiliaryState(DURABLE_QUEUE_RETENTION_TELEMETRY_KEY);
          const written = await input.store.writeAuxiliaryState({
            lease: activeLease,
            expectedRevision: existing?.revision ?? null,
            value: {
              version: 1,
              type: DURABLE_QUEUE_RETENTION_TELEMETRY_TYPE,
              lastSweepAt: sweepNow,
              lastInboxDeleted: inboxDeleted,
              lastOutboxDeleted: outboxDeleted,
              lastControlOperationsDeleted: controlOperationsDeleted,
              lastHasMore: hasMore,
              lastErrors: errors,
            } as unknown as DurableJson,
          });
          if (written.kind === 'stale_lease' || written.kind === 'fenced') {
            leaseLost = true;
          }
        } catch (error) {
          input.onWarn?.(
            `queue retention GC telemetry write failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      return {
        supported: true,
        ...(leaseLost ? { skippedReason: 'lease_lost' as const } : {}),
        batchesRun,
        inboxDeleted,
        outboxDeleted,
        controlOperationsDeleted,
        hasMore,
        errors,
      };
    } finally {
      await input.store.releaseSessionLease(activeLease).catch(() => undefined);
    }
  }

  return { sweepOnce };
}

/**
 * Periodic background runner for terminal coordination queue retention GC.
 * Serializes overlapping ticks and stops cleanly during graceful shutdown.
 */
export function startDurableQueueRetentionRuntime(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  inboxRetentionMs?: number;
  outboxRetentionMs?: number;
  controlRetentionMs?: number;
  intervalMs?: number;
  initialDelayMs?: number;
  batchLimit?: number;
  maxBatchesPerPass?: number;
  stopDrainMs?: number;
  onWarn?: (message: string) => void;
}): DurableQueueRetentionRuntime {
  const intervalMs = Math.max(1_000, input.intervalMs ?? DURABLE_QUEUE_RETENTION_INTERVAL_DEFAULT_MS);
  const initialDelayMs = Math.max(0, input.initialDelayMs ?? DURABLE_QUEUE_RETENTION_INITIAL_DELAY_DEFAULT_MS);
  const stopDrainMs = Math.max(0, input.stopDrainMs ?? DURABLE_QUEUE_RETENTION_STOP_DRAIN_MS);
  const gc = createDurableQueueRetentionGc({
    store: input.store,
    ownerId: input.ownerId,
    ...(input.inboxRetentionMs !== undefined ? { inboxRetentionMs: input.inboxRetentionMs } : {}),
    ...(input.outboxRetentionMs !== undefined ? { outboxRetentionMs: input.outboxRetentionMs } : {}),
    ...(input.controlRetentionMs !== undefined ? { controlRetentionMs: input.controlRetentionMs } : {}),
    ...(input.batchLimit !== undefined ? { batchLimit: input.batchLimit } : {}),
    ...(input.maxBatchesPerPass !== undefined ? { maxBatchesPerPass: input.maxBatchesPerPass } : {}),
    ...(input.onWarn ? { onWarn: input.onWarn } : {}),
  });

  let stopped = false;
  let inFlight: Promise<DurableQueueRetentionSweepResult> | undefined;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let periodicTimer: ReturnType<typeof setInterval> | undefined;

  const runNow = (): Promise<DurableQueueRetentionSweepResult> => {
    if (inFlight) return inFlight;
    inFlight = gc.sweepOnce().catch(error => {
      input.onWarn?.(`queue retention GC sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      return {
        supported: true,
        batchesRun: 0,
        inboxDeleted: 0,
        outboxDeleted: 0,
        controlOperationsDeleted: 0,
        hasMore: false,
        errors: 1,
      };
    }).finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  initialTimer = setTimeout(() => {
    initialTimer = undefined;
    if (stopped) return;
    void runNow();
    periodicTimer = setInterval(() => {
      if (stopped) return;
      void runNow();
    }, intervalMs);
    periodicTimer.unref?.();
  }, initialDelayMs);
  initialTimer.unref?.();

  const stop = async (): Promise<void> => {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = undefined;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = undefined;
    }
    const pending = inFlight;
    if (!pending) return;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<void>(resolve => {
          drainTimer = setTimeout(resolve, stopDrainMs);
          drainTimer.unref?.();
        }),
      ]);
    } finally {
      if (drainTimer) clearTimeout(drainTimer);
    }
  };

  return { runNow, stop };
}
