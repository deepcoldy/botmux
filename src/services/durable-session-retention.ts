import { randomBytes } from 'node:crypto';
import type {
  DeleteSessionResult,
  DurableCoordinationStore,
  DurableJson,
  DurableSessionRecord,
  SessionLease,
  SessionLeaseAcquisition,
} from './durable-coordination.js';
import { parseDurablePrimarySessionRecord } from './durable-session-primary.js';

export const DURABLE_SESSION_GC_LEASE_KEY = 'auxiliary::session-gc::lease' as const;
/**
 * One checkpoint record shares the cluster lease key, outside every auxiliary GC
 * data prefix. Checkpoint writes use the active cluster lease so a stale owner
 * cannot overwrite newer cursor or sweep telemetry.
 */
export const DURABLE_SESSION_GC_STATE_KEY = DURABLE_SESSION_GC_LEASE_KEY;
export const DURABLE_SESSION_GC_STATE_TYPE = 'botmux.session-retention-gc-state' as const;
export const DURABLE_SESSION_GC_STATE_VERSION = 1 as const;

export const DURABLE_SESSION_CLOSED_RETENTION_DEFAULT_MS = 30 * 24 * 60 * 60_000;
export const DURABLE_SESSION_SHADOW_RETENTION_DEFAULT_MS = 7 * 24 * 60 * 60_000;
export const DURABLE_SESSION_CORRUPT_RETENTION_DEFAULT_MS = 7 * 24 * 60 * 60_000;
export const DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT = 10_240;
export const DURABLE_SESSION_CAPACITY_WARNING_RATIO = 0.8;
export const DURABLE_SESSION_CAPACITY_CRITICAL_RATIO = 0.9;

export const DURABLE_SESSION_GC_INTERVAL_DEFAULT_MS = 15 * 60_000;
export const DURABLE_SESSION_GC_INITIAL_DELAY_DEFAULT_MS = 90_000;
export const DURABLE_SESSION_GC_LEASE_DURATION_DEFAULT_MS = 30_000;
export const DURABLE_SESSION_GC_KEY_LEASE_DURATION_DEFAULT_MS = 10_000;
export const DURABLE_SESSION_GC_MAX_DELETES_DEFAULT = 128;
export const DURABLE_SESSION_GC_HIGH_WATER_MAX_DELETES_DEFAULT = 512;
export const DURABLE_SESSION_GC_PAGE_LIMIT_DEFAULT = 250;
export const DURABLE_SESSION_GC_MAX_PAGES_DEFAULT = 64;
export const DURABLE_SESSION_GC_STOP_DRAIN_MS = 5_000;

const MAX_CAPACITY_SAMPLES = 12;
const MIN_GROWTH_WINDOW_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_NODE_TIMER_MS = 2_147_483_647;
const MAX_SWEEP_PAGES_UPPER_BOUND = 10_000;
const MAX_SWEEP_DELETES_UPPER_BOUND = 100_000;

/**
 * Builds the cluster-lease owner identity for one Dashboard boot.
 *
 * `replicaId` + `pid` are NOT enough: on container restart the same replica id and
 * PID 1 can recur, and the lease store reuses the epoch for an identical ownerId
 * while the old lease is still valid, so two overlapping boots would share a
 * fencing epoch. A fresh random nonce per process makes every boot a distinct
 * owner; an overlapping boot then observes `occupied` until the old lease expires.
 */
export function createDurableSessionRetentionOwnerId(
  replicaId: string,
  pid: number | string = process.pid,
): string {
  return `session-retention-dashboard:${replicaId}:${pid}:${randomBytes(12).toString('hex')}`;
}

export type DurableSessionRowCategory = 'active' | 'closed' | 'residual_shadow' | 'quarantined';
export type DurableSessionCapacityAlertLevel = 'ok' | 'warning' | 'critical';

export interface DurableSessionRetentionPolicy {
  closedRetentionMs: number;
  shadowRetentionMs: number;
  corruptRetentionMs: number;
  capacityLimit: number;
  warningRatio: number;
  criticalRatio: number;
}

export interface DurableSessionRetentionEnvConfig extends DurableSessionRetentionPolicy {
  enabled: boolean;
  intervalMs: number;
  warnings: string[];
}

export interface DurableSessionClassification {
  category: DurableSessionRowCategory;
  eligible: boolean;
  anchorTimestamp: number;
  closedAt?: number;
}

export interface DurableSessionCapacitySnapshot {
  totalRows: number;
  limit: number;
  utilizationRatio: number;
  warningRatio: number;
  criticalRatio: number;
  alertLevel: DurableSessionCapacityAlertLevel;
  /**
   * True when `totalRows` is only a partial lower bound because the scan hit its
   * page budget before reaching the last row. `alertLevel` is then clamped away
   * from `ok` since the unseen tail could cross a threshold.
   */
  truncated?: boolean;
}

export interface DurableSessionCapacitySample {
  at: number;
  totalRows: number;
}

export interface DurableSessionGcLastSweepSummary {
  observedAt: number;
  completedAt: number;
  dryRun: boolean;
  scannedRows: number;
  eligibleRows: number;
  deleted: number;
  deletedByCategory: {
    closed: number;
    residualShadow: number;
    quarantined: number;
  };
  skippedOccupied: number;
  skippedRefreshed: number;
  skippedConflict: number;
  errors: number;
  wrapped: boolean;
  abortedReason?: 'lease_lost' | 'budget_exhausted' | 'max_pages';
  oldestRowUpdatedAt?: number;
  oldestClosedAt?: number;
  totalRowsObserved?: number;
  capacityLimit: number;
  alertLevel?: DurableSessionCapacityAlertLevel;
}

export interface DurableSessionGcCheckpointState {
  version: typeof DURABLE_SESSION_GC_STATE_VERSION;
  type: typeof DURABLE_SESSION_GC_STATE_TYPE;
  afterSessionKey: string | null;
  updatedAt: number;
  lastSweep?: DurableSessionGcLastSweepSummary;
  samples: DurableSessionCapacitySample[];
}

export interface DurableSessionRetentionSweepResult {
  supported: boolean;
  skippedReason?: 'occupied' | 'unsupported' | 'clock_unavailable';
  dryRun: boolean;
  observedAt: number;
  completedAt: number;
  scannedRows: number;
  eligibleRows: number;
  deleted: number;
  deletedByCategory: {
    closed: number;
    residualShadow: number;
    quarantined: number;
  };
  skippedOccupied: number;
  skippedRefreshed: number;
  skippedConflict: number;
  errors: number;
  wrapped: boolean;
  abortedReason?: 'lease_lost' | 'budget_exhausted' | 'max_pages';
  oldestRowUpdatedAt?: number;
  oldestClosedAt?: number;
  capacity?: DurableSessionCapacitySnapshot;
  growthRowsPerHour?: number;
}

export interface DurableSessionRetentionStatus {
  supported: boolean;
  lastSweep?: DurableSessionGcLastSweepSummary;
  growthRowsPerHour?: number;
  samples: DurableSessionCapacitySample[];
}

function safeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function assertFiniteNonNegative(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
  return value;
}

function assertFinitePositive(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite positive number`);
  }
  return value;
}

function assertUnitRatio(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be a finite number between 0 and 1`);
  }
  return value;
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

function isRetentionEligible(
  anchorTimestamp: number | undefined,
  retentionMs: number,
  now: number,
): boolean {
  if (anchorTimestamp === undefined) return false;
  if (!Number.isSafeInteger(anchorTimestamp) || anchorTimestamp < 0) return false;
  if (!Number.isFinite(now) || now < 0) return false;
  if (!Number.isFinite(retentionMs) || retentionMs < 0) return false;
  return now - anchorTimestamp >= retentionMs;
}

function parseBoundedIntEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
  warnings: string[],
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    warnings.push(`${name} must be an integer between ${min} and ${max}; using default ${fallback}`);
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    warnings.push(`${name} must be between ${min} and ${max}; using default ${fallback}`);
    return fallback;
  }
  return parsed;
}

export function resolveDurableSessionRetentionConfig(
  env: NodeJS.ProcessEnv = process.env,
): DurableSessionRetentionEnvConfig {
  const warnings: string[] = [];
  const rawEnabled = env.BOTMUX_DURABLE_SESSION_GC_ENABLED?.trim().toLowerCase();
  const enabled = rawEnabled !== 'false' && rawEnabled !== '0' && rawEnabled !== 'off';

  const closedDays = parseBoundedIntEnv(
    env,
    'BOTMUX_DURABLE_SESSION_CLOSED_RETENTION_DAYS',
    30,
    1,
    3650,
    warnings,
  );
  const shadowDays = parseBoundedIntEnv(
    env,
    'BOTMUX_DURABLE_SESSION_SHADOW_RETENTION_DAYS',
    7,
    1,
    365,
    warnings,
  );
  const corruptDays = parseBoundedIntEnv(
    env,
    'BOTMUX_DURABLE_SESSION_CORRUPT_RETENTION_DAYS',
    7,
    1,
    365,
    warnings,
  );
  const capacityLimit = parseBoundedIntEnv(
    env,
    'BOTMUX_DURABLE_SESSION_CAPACITY_LIMIT',
    DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT,
    100,
    10_000_000,
    warnings,
  );
  const intervalMs = parseBoundedIntEnv(
    env,
    'BOTMUX_DURABLE_SESSION_GC_INTERVAL_MS',
    DURABLE_SESSION_GC_INTERVAL_DEFAULT_MS,
    10_000,
    86_400_000,
    warnings,
  );

  return {
    enabled,
    closedRetentionMs: closedDays * DAY_MS,
    shadowRetentionMs: shadowDays * DAY_MS,
    corruptRetentionMs: corruptDays * DAY_MS,
    capacityLimit,
    warningRatio: DURABLE_SESSION_CAPACITY_WARNING_RATIO,
    criticalRatio: DURABLE_SESSION_CAPACITY_CRITICAL_RATIO,
    intervalMs,
    warnings,
  };
}

export function evaluateDurableSessionCapacity(
  totalRows: number,
  policy?: Partial<Pick<DurableSessionRetentionPolicy, 'capacityLimit' | 'warningRatio' | 'criticalRatio'>>,
): DurableSessionCapacitySnapshot {
  const rawLimit = policy?.capacityLimit;
  const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 1
    ? Math.floor(rawLimit)
    : DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT;

  const rawWarning = policy?.warningRatio;
  const rawCritical = policy?.criticalRatio;
  let warningRatio = typeof rawWarning === 'number' && Number.isFinite(rawWarning) && rawWarning >= 0 && rawWarning <= 1
    ? rawWarning
    : DURABLE_SESSION_CAPACITY_WARNING_RATIO;
  const criticalRatio = typeof rawCritical === 'number' && Number.isFinite(rawCritical) && rawCritical >= 0 && rawCritical <= 1
    ? rawCritical
    : DURABLE_SESSION_CAPACITY_CRITICAL_RATIO;
  if (warningRatio > criticalRatio) {
    warningRatio = criticalRatio;
  }

  // Fail closed on non-finite row counts (NaN / ±Infinity): we cannot prove capacity is safe.
  if (typeof totalRows !== 'number' || !Number.isFinite(totalRows)) {
    return {
      totalRows: limit,
      limit,
      utilizationRatio: 1,
      warningRatio,
      criticalRatio,
      alertLevel: 'critical',
    };
  }

  const safeRows = Math.max(0, Math.floor(totalRows));
  const rawRatio = safeRows / limit;
  const utilizationRatio = Number.isFinite(rawRatio) ? Number(rawRatio.toFixed(4)) : 1;
  const alertLevel: DurableSessionCapacityAlertLevel =
    utilizationRatio >= criticalRatio
      ? 'critical'
      : utilizationRatio >= warningRatio
        ? 'warning'
        : 'ok';
  return {
    totalRows: safeRows,
    limit,
    utilizationRatio,
    warningRatio,
    criticalRatio,
    alertLevel,
  };
}

export function computeGrowthRowsPerHour(
  samples: readonly DurableSessionCapacitySample[],
): number | undefined {
  if (samples.length < 2) return undefined;
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  if (
    !Number.isFinite(first.at) || !Number.isFinite(last.at)
    || !Number.isFinite(first.totalRows) || !Number.isFinite(last.totalRows)
  ) {
    return undefined;
  }
  const elapsedMs = last.at - first.at;
  if (!Number.isFinite(elapsedMs) || elapsedMs < MIN_GROWTH_WINDOW_MS) return undefined;
  const rate = ((last.totalRows - first.totalRows) * 3_600_000) / elapsedMs;
  return Number.isFinite(rate) ? Number(rate.toFixed(2)) : undefined;
}

/**
 * Classifies one row from `durable_sessions` for retention GC.
 *
 * Safety invariants:
 * - Active canonical primary sessions are NEVER eligible for deletion.
 * - Closed canonical primary sessions use conservative `max(closedAt, updatedAt)`
 *   so recently mutated/audited closed rows are never pruned early.
 * - Residual shadow envelopes and quarantined/corrupt rows NEVER trust payload
 *   timestamps; they rely solely on the store row's authoritative `updatedAt`.
 * - Missing or non-safe-integer `updatedAt`, non-finite/negative `now`, or
 *   invalid retention windows fail closed (`eligible: false`).
 */
export function classifyDurableSessionForRetention(
  record: DurableSessionRecord,
  now: number,
  policy: Pick<DurableSessionRetentionPolicy, 'closedRetentionMs' | 'shadowRetentionMs' | 'corruptRetentionMs'>,
): DurableSessionClassification {
  const validUpdatedAt = safeNonNegativeInt(record.updatedAt);
  const fallbackAnchor = validUpdatedAt ?? 0;
  const raw = record.value && typeof record.value === 'object' && !Array.isArray(record.value)
    ? record.value as Record<string, unknown>
    : undefined;

  if (!raw) {
    return {
      category: 'quarantined',
      eligible: isRetentionEligible(validUpdatedAt, policy.corruptRetentionMs, now),
      anchorTimestamp: fallbackAnchor,
    };
  }

  if (raw.type === 'botmux.session.shadow') {
    return {
      category: 'residual_shadow',
      eligible: isRetentionEligible(validUpdatedAt, policy.shadowRetentionMs, now),
      anchorTimestamp: fallbackAnchor,
    };
  }

  if (raw.type !== 'botmux.session.primary') {
    return {
      category: 'quarantined',
      eligible: isRetentionEligible(validUpdatedAt, policy.corruptRetentionMs, now),
      anchorTimestamp: fallbackAnchor,
    };
  }

  let session: ReturnType<typeof parseDurablePrimarySessionRecord>['session'];
  try {
    session = parseDurablePrimarySessionRecord(record).session;
  } catch {
    return {
      category: 'quarantined',
      eligible: isRetentionEligible(validUpdatedAt, policy.corruptRetentionMs, now),
      anchorTimestamp: fallbackAnchor,
    };
  }

  const larkAppId = session.larkAppId?.trim();
  if (!larkAppId || (session.status !== 'active' && session.status !== 'closed')) {
    return {
      category: 'quarantined',
      eligible: isRetentionEligible(validUpdatedAt, policy.corruptRetentionMs, now),
      anchorTimestamp: fallbackAnchor,
    };
  }

  if (session.status === 'active') {
    return {
      category: 'active',
      eligible: false,
      anchorTimestamp: fallbackAnchor,
    };
  }

  let closedAtMs: number | undefined;
  if (typeof session.closedAt === 'string' && session.closedAt.trim()) {
    const parsed = Date.parse(session.closedAt);
    if (Number.isFinite(parsed) && parsed >= 0) {
      const floored = Math.floor(parsed);
      if (Number.isSafeInteger(floored)) {
        closedAtMs = floored;
      }
    }
  }
  if (validUpdatedAt === undefined) {
    return {
      category: 'closed',
      eligible: false,
      anchorTimestamp: closedAtMs ?? 0,
      ...(closedAtMs !== undefined ? { closedAt: closedAtMs } : {}),
    };
  }
  const anchorTimestamp = closedAtMs !== undefined ? Math.max(closedAtMs, validUpdatedAt) : validUpdatedAt;
  return {
    category: 'closed',
    eligible: isRetentionEligible(anchorTimestamp, policy.closedRetentionMs, now),
    anchorTimestamp,
    ...(closedAtMs !== undefined ? { closedAt: closedAtMs } : {}),
  };
}

function parseCheckpointState(value: unknown): DurableSessionGcCheckpointState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_SESSION_GC_STATE_VERSION || raw.type !== DURABLE_SESSION_GC_STATE_TYPE) {
    return undefined;
  }
  const afterSessionKey = raw.afterSessionKey === null
    ? null
    : typeof raw.afterSessionKey === 'string' && raw.afterSessionKey.length > 0
      ? raw.afterSessionKey
      : null;
  const updatedAt = safeNonNegativeInt(raw.updatedAt) ?? 0;
  const samples: DurableSessionCapacitySample[] = [];
  if (Array.isArray(raw.samples)) {
    for (const item of raw.samples) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const at = safeNonNegativeInt(obj.at);
      const totalRows = safeNonNegativeInt(obj.totalRows);
      if (at === undefined || totalRows === undefined) continue;
      const prev = samples[samples.length - 1];
      if (prev) {
        if (at < prev.at) continue;
        if (at === prev.at) {
          samples[samples.length - 1] = { at, totalRows };
          continue;
        }
      }
      samples.push({ at, totalRows });
    }
  }
  const lastSweep = parseLastSweep(raw.lastSweep);
  return {
    version: DURABLE_SESSION_GC_STATE_VERSION,
    type: DURABLE_SESSION_GC_STATE_TYPE,
    afterSessionKey,
    updatedAt,
    ...(lastSweep ? { lastSweep } : {}),
    samples: samples.slice(-MAX_CAPACITY_SAMPLES),
  };
}

function parseLastSweep(value: unknown): DurableSessionGcLastSweepSummary | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const observedAt = safeNonNegativeInt(raw.observedAt);
  const completedAt = safeNonNegativeInt(raw.completedAt);
  const scannedRows = safeNonNegativeInt(raw.scannedRows);
  const eligibleRows = safeNonNegativeInt(raw.eligibleRows);
  const deleted = safeNonNegativeInt(raw.deleted);
  const skippedOccupied = safeNonNegativeInt(raw.skippedOccupied);
  const skippedRefreshed = safeNonNegativeInt(raw.skippedRefreshed);
  const skippedConflict = safeNonNegativeInt(raw.skippedConflict);
  const errors = safeNonNegativeInt(raw.errors);
  const capacityLimit = safeNonNegativeInt(raw.capacityLimit);
  if (
    observedAt === undefined || completedAt === undefined || scannedRows === undefined
    || eligibleRows === undefined || deleted === undefined || skippedOccupied === undefined
    || skippedRefreshed === undefined || skippedConflict === undefined || errors === undefined
    || capacityLimit === undefined
  ) {
    return undefined;
  }
  const byCat = raw.deletedByCategory && typeof raw.deletedByCategory === 'object' && !Array.isArray(raw.deletedByCategory)
    ? raw.deletedByCategory as Record<string, unknown>
    : {};
  const oldestRowUpdatedAt = safeNonNegativeInt(raw.oldestRowUpdatedAt);
  const oldestClosedAt = safeNonNegativeInt(raw.oldestClosedAt);
  const totalRowsObserved = safeNonNegativeInt(raw.totalRowsObserved);
  const alertLevel = raw.alertLevel === 'ok' || raw.alertLevel === 'warning' || raw.alertLevel === 'critical'
    ? raw.alertLevel
    : undefined;
  const abortedReason = raw.abortedReason === 'lease_lost' || raw.abortedReason === 'budget_exhausted' || raw.abortedReason === 'max_pages'
    ? raw.abortedReason
    : undefined;
  return {
    observedAt,
    completedAt,
    dryRun: raw.dryRun === true,
    scannedRows,
    eligibleRows,
    deleted,
    deletedByCategory: {
      closed: safeNonNegativeInt(byCat.closed) ?? 0,
      residualShadow: safeNonNegativeInt(byCat.residualShadow) ?? 0,
      quarantined: safeNonNegativeInt(byCat.quarantined) ?? 0,
    },
    skippedOccupied,
    skippedRefreshed,
    skippedConflict,
    errors,
    wrapped: raw.wrapped === true,
    ...(abortedReason ? { abortedReason } : {}),
    ...(oldestRowUpdatedAt !== undefined ? { oldestRowUpdatedAt } : {}),
    ...(oldestClosedAt !== undefined ? { oldestClosedAt } : {}),
    ...(totalRowsObserved !== undefined ? { totalRowsObserved } : {}),
    capacityLimit,
    ...(alertLevel ? { alertLevel } : {}),
  };
}

export async function readDurableSessionRetentionStatus(
  store: Pick<DurableCoordinationStore, 'readAuxiliaryState' | 'deleteSession' | 'listSessions' | 'readStoreTime'>,
): Promise<DurableSessionRetentionStatus> {
  // A safe GC needs all three capabilities: listing, CAS deletion, and an
  // authoritative store clock for retention timing. Missing readStoreTime is a
  // permanent capability gap (distinct from a transient clock read failure).
  const supported = typeof store.listSessions === 'function'
    && typeof store.deleteSession === 'function'
    && typeof store.readStoreTime === 'function';
  let record;
  try {
    record = await store.readAuxiliaryState(DURABLE_SESSION_GC_STATE_KEY);
  } catch {
    return { supported, samples: [] };
  }
  const state = parseCheckpointState(record?.value);
  if (!state) {
    return { supported, samples: [] };
  }
  return {
    supported,
    ...(state.lastSweep ? { lastSweep: state.lastSweep } : {}),
    growthRowsPerHour: computeGrowthRowsPerHour(state.samples),
    samples: state.samples,
  };
}

function appendCapacitySample(
  existing: readonly DurableSessionCapacitySample[],
  sample: DurableSessionCapacitySample,
): DurableSessionCapacitySample[] {
  const next = [...existing];
  const at = safeNonNegativeInt(sample.at);
  const totalRows = safeNonNegativeInt(sample.totalRows);
  if (at === undefined || totalRows === undefined) {
    return next.slice(-MAX_CAPACITY_SAMPLES);
  }
  const normalized: DurableSessionCapacitySample = { at, totalRows };
  const last = next[next.length - 1];
  if (last) {
    if (normalized.at < last.at) {
      // Never let a regressive timestamp overwrite or disorder the sample series.
      return next.slice(-MAX_CAPACITY_SAMPLES);
    }
    if (normalized.at - last.at < MIN_GROWTH_WINDOW_MS) {
      next[next.length - 1] = normalized;
      return next.slice(-MAX_CAPACITY_SAMPLES);
    }
  }
  next.push(normalized);
  return next.slice(-MAX_CAPACITY_SAMPLES);
}

export interface CreateDurableSessionRetentionGcInput {
  store: DurableCoordinationStore;
  ownerId: string;
  now?: () => number;
  closedRetentionMs?: number;
  shadowRetentionMs?: number;
  corruptRetentionMs?: number;
  capacityLimit?: number;
  warningRatio?: number;
  criticalRatio?: number;
  leaseDurationMs?: number;
  keyLeaseDurationMs?: number;
  onWarn?: (message: string) => void;
}

export interface DurableSessionRetentionSweepOptions {
  dryRun?: boolean;
  maxDeletesPerPass?: number;
  highWaterMaxDeletesPerPass?: number;
  pageLimit?: number;
  maxPages?: number;
}

export interface DurableSessionRetentionGc {
  sweepOnce(options?: DurableSessionRetentionSweepOptions): Promise<DurableSessionRetentionSweepResult>;
}

export function createDurableSessionRetentionGc(
  input: CreateDurableSessionRetentionGcInput,
): DurableSessionRetentionGc {
  const ownerId = input.ownerId.trim();
  if (!ownerId || ownerId.length > 256 || /[\r\n\0]/.test(ownerId)) {
    throw new Error('ownerId must be bounded non-empty text');
  }
  const fallbackNow = input.now ?? Date.now;
  const leaseDurationMs = assertFinitePositive(
    'leaseDurationMs',
    input.leaseDurationMs ?? DURABLE_SESSION_GC_LEASE_DURATION_DEFAULT_MS,
  );
  const keyLeaseDurationMs = assertFinitePositive(
    'keyLeaseDurationMs',
    input.keyLeaseDurationMs ?? DURABLE_SESSION_GC_KEY_LEASE_DURATION_DEFAULT_MS,
  );
  const closedRetentionMs = assertFiniteNonNegative(
    'closedRetentionMs',
    input.closedRetentionMs ?? DURABLE_SESSION_CLOSED_RETENTION_DEFAULT_MS,
  );
  const shadowRetentionMs = assertFiniteNonNegative(
    'shadowRetentionMs',
    input.shadowRetentionMs ?? DURABLE_SESSION_SHADOW_RETENTION_DEFAULT_MS,
  );
  const corruptRetentionMs = assertFiniteNonNegative(
    'corruptRetentionMs',
    input.corruptRetentionMs ?? DURABLE_SESSION_CORRUPT_RETENTION_DEFAULT_MS,
  );
  const capacityLimit = assertFinitePositive(
    'capacityLimit',
    input.capacityLimit ?? DURABLE_SESSION_CAPACITY_DEFAULT_LIMIT,
  );
  if (capacityLimit < 1) {
    throw new RangeError('capacityLimit must be at least 1');
  }
  const warningRatio = assertUnitRatio(
    'warningRatio',
    input.warningRatio ?? DURABLE_SESSION_CAPACITY_WARNING_RATIO,
  );
  const criticalRatio = assertUnitRatio(
    'criticalRatio',
    input.criticalRatio ?? DURABLE_SESSION_CAPACITY_CRITICAL_RATIO,
  );
  if (warningRatio > criticalRatio) {
    throw new RangeError('warningRatio must not exceed criticalRatio');
  }
  const policy: DurableSessionRetentionPolicy = {
    closedRetentionMs,
    shadowRetentionMs,
    corruptRetentionMs,
    capacityLimit: Math.floor(capacityLimit),
    warningRatio,
    criticalRatio,
  };

  function safeFallbackNow(): number {
    const raw = fallbackNow();
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Math.floor(raw);
    }
    return 0;
  }

  async function authoritativeNow(): Promise<number> {
    const storeTime = await readStoreClock();
    if (storeTime !== undefined) return storeTime;
    // Fall back to local/injected clock only for non-destructive timing such as
    // dry-run previews. Real sweeps gate retention eligibility and persisted
    // timestamps on the authoritative store clock.
    return safeFallbackNow();
  }

  /**
   * Returns the store-authoritative clock. Rows' `updatedAt` is written with the
   * store clock, so retention must be judged against that same clock. `undefined`
   * means the store exposes no readable time (legacy provider) or the read failed;
   * the caller treats that as "not safe to delete" rather than trusting local time.
   */
  async function readStoreClock(): Promise<number | undefined> {
    if (typeof input.store.readStoreTime !== 'function') return undefined;
    try {
      const ts = await input.store.readStoreTime();
      if (Number.isSafeInteger(ts) && ts >= 0) return ts;
    } catch {
      // Transient provider/store time failure: caller fails closed.
    }
    return undefined;
  }

  async function sweepOnce(
    options?: DurableSessionRetentionSweepOptions,
  ): Promise<DurableSessionRetentionSweepResult> {
    const dryRun = options?.dryRun === true;
    const baseMaxDeletes = clampFiniteInt(
      options?.maxDeletesPerPass,
      DURABLE_SESSION_GC_MAX_DELETES_DEFAULT,
      1,
      MAX_SWEEP_DELETES_UPPER_BOUND,
    );
    const highWaterMaxDeletes = Math.max(
      baseMaxDeletes,
      clampFiniteInt(
        options?.highWaterMaxDeletesPerPass,
        DURABLE_SESSION_GC_HIGH_WATER_MAX_DELETES_DEFAULT,
        1,
        MAX_SWEEP_DELETES_UPPER_BOUND,
      ),
    );
    const pageLimit = clampFiniteInt(
      options?.pageLimit,
      DURABLE_SESSION_GC_PAGE_LIMIT_DEFAULT,
      1,
      1_000,
    );
    const maxPages = clampFiniteInt(
      options?.maxPages,
      DURABLE_SESSION_GC_MAX_PAGES_DEFAULT,
      1,
      MAX_SWEEP_PAGES_UPPER_BOUND,
    );
    const observedStoreClock = await readStoreClock();
    const observedAt = observedStoreClock ?? safeFallbackNow();

    const listSessions = input.store.listSessions?.bind(input.store);
    const deleteSession = input.store.deleteSession?.bind(input.store);
    if (!listSessions || (!dryRun && !deleteSession)) {
      return {
        supported: false,
        skippedReason: 'unsupported',
        dryRun,
        observedAt,
        completedAt: observedAt,
        scannedRows: 0,
        eligibleRows: 0,
        deleted: 0,
        deletedByCategory: { closed: 0, residualShadow: 0, quarantined: 0 },
        skippedOccupied: 0,
        skippedRefreshed: 0,
        skippedConflict: 0,
        errors: 0,
        wrapped: false,
      };
    }

    // Retention eligibility is a destructive decision and must be judged against
    // the same store clock that stamped `updatedAt`. If that clock is unreadable
    // (legacy provider without readStoreTime, or a transient read failure), fail
    // closed for real sweeps instead of trusting a local clock that may be ahead.
    // Dry-run is non-destructive and may preview with the local/injected clock.
    const hasClockMethod = typeof input.store.readStoreTime === 'function';
    const storeClock = await readStoreClock();
    const decisionNow = storeClock ?? safeFallbackNow();
    if (!dryRun && storeClock === undefined) {
      // Permanent capability gap (no readStoreTime at all): this store cannot time
      // retention authoritatively, so report the GC as unsupported rather than as
      // a healthy sweep that silently never deletes.
      if (!hasClockMethod) {
        return {
          supported: false,
          skippedReason: 'unsupported',
          dryRun,
          observedAt: decisionNow,
          completedAt: decisionNow,
          scannedRows: 0,
          eligibleRows: 0,
          deleted: 0,
          deletedByCategory: { closed: 0, residualShadow: 0, quarantined: 0 },
          skippedOccupied: 0,
          skippedRefreshed: 0,
          skippedConflict: 0,
          errors: 0,
          wrapped: false,
        };
      }
      // Method exists but the read failed/returned invalid: transient. Fail closed
      // for this pass; capability is still advertised and a later pass can run.
      input.onWarn?.('durable session GC skipped: store clock unavailable; refusing to delete against a local clock');
      return {
        supported: true,
        skippedReason: 'clock_unavailable',
        dryRun,
        observedAt: decisionNow,
        completedAt: decisionNow,
        scannedRows: 0,
        eligibleRows: 0,
        deleted: 0,
        deletedByCategory: { closed: 0, residualShadow: 0, quarantined: 0 },
        skippedOccupied: 0,
        skippedRefreshed: 0,
        skippedConflict: 0,
        errors: 0,
        wrapped: false,
      };
    }

    const effectiveObservedAt = dryRun ? observedAt : (observedStoreClock ?? decisionNow);

    const acquired = await input.store.acquireSessionLease({
      sessionKey: DURABLE_SESSION_GC_LEASE_KEY,
      ownerId,
      leaseDurationMs,
    });
    if (acquired.kind !== 'acquired') {
      const occupiedCompletedAt = dryRun
        ? await authoritativeNow()
        : Math.max(effectiveObservedAt, decisionNow, (await readStoreClock()) ?? decisionNow);
      return {
        supported: true,
        skippedReason: 'occupied',
        dryRun,
        observedAt: effectiveObservedAt,
        completedAt: occupiedCompletedAt,
        scannedRows: 0,
        eligibleRows: 0,
        deleted: 0,
        deletedByCategory: { closed: 0, residualShadow: 0, quarantined: 0 },
        skippedOccupied: 0,
        skippedRefreshed: 0,
        skippedConflict: 0,
        errors: 0,
        wrapped: false,
      };
    }

    let clusterLease: SessionLease = acquired.lease;
    let clusterLeaseValid = true;

    async function ensureClusterLeaseValid(): Promise<boolean> {
      if (!clusterLeaseValid) return false;
      // Only trust the fast-path freshness arithmetic on the authoritative store
      // clock. If that clock is unreadable, a behind local clock could make an
      // expired/stolen lease look fresh and skip the server-side renew check; in
      // that case renew authoritatively (the store fences owner+epoch and returns
      // stale for a lease a competitor took over).
      const storeTs = await readStoreClock();
      if (
        storeTs !== undefined
        && clusterLease.leaseUntil - storeTs > Math.floor(leaseDurationMs / 2)
      ) {
        return true;
      }
      try {
        const renewed = await input.store.renewSessionLease({
          lease: clusterLease,
          leaseDurationMs,
        });
        if (renewed.kind !== 'applied') {
          clusterLeaseValid = false;
          return false;
        }
        clusterLease = renewed.lease;
        return true;
      } catch {
        clusterLeaseValid = false;
        return false;
      }
    }

    let scannedRows = 0;
    let eligibleRows = 0;
    let deleted = 0;
    const deletedByCategory = { closed: 0, residualShadow: 0, quarantined: 0 };
    let skippedOccupied = 0;
    let skippedRefreshed = 0;
    let skippedConflict = 0;
    let errors = 0;
    let wrapped = false;
    let abortedReason: 'lease_lost' | 'budget_exhausted' | 'max_pages' | undefined;
    let oldestRowUpdatedAt: number | undefined;
    let oldestClosedAt: number | undefined;

    try {
      const existingCheckpointRow = await input.store.readAuxiliaryState(DURABLE_SESSION_GC_STATE_KEY);
      const existingState = parseCheckpointState(existingCheckpointRow?.value);
      // Resume strictly after the last visited key. The cursor advances to the end
      // across passes and only resets to null on a natural full wrap, so every row
      // (including a far tail in a very large table) is eventually reached. An
      // artificial time-based wrap here would reset progress before the tail and
      // leave rows beyond the advancing window permanently unreachable.
      // Dry-run previews always start from the beginning and never consume or
      // mutate the real GC's persisted cursor.
      const startCursor = dryRun ? null : (existingState?.afterSessionKey ?? null);
      const startedFromBeginning = startCursor === null;

      // Raise delete budget when the previous full observation crossed warning
      // threshold, OR the previous pass was stopped by its delete budget: a dense
      // eligible backlog aborts before a full scan records totalRowsObserved, so
      // without the budget_exhausted signal the high-water budget would never arm.
      const prevRows = existingState?.lastSweep?.totalRowsObserved ?? 0;
      const prevCap = evaluateDurableSessionCapacity(prevRows, policy);
      const prevBudgetExhausted = existingState?.lastSweep?.abortedReason === 'budget_exhausted';
      let effectiveMaxDeletes = (prevCap.alertLevel !== 'ok' || prevBudgetExhausted)
        ? highWaterMaxDeletes
        : baseMaxDeletes;

      let cursor: string | undefined = startCursor ?? undefined;
      let lastVisitedKey: string | null = startCursor;
      let deleteAttempts = 0;

      for (let page = 0; page < maxPages; page += 1) {
        if (!(await ensureClusterLeaseValid())) {
          abortedReason = 'lease_lost';
          break;
        }
        const listed = await listSessions({
          limit: pageLimit,
          omitHistory: true,
          ...(cursor !== undefined ? { afterSessionKey: cursor } : {}),
        });
        if (
          listed.nextSessionKey !== undefined
          && (
            typeof listed.nextSessionKey !== 'string'
            || listed.nextSessionKey.length === 0
            || (cursor !== undefined && Buffer.compare(Buffer.from(listed.nextSessionKey), Buffer.from(cursor)) <= 0)
          )
        ) {
          input.onWarn?.(`durable session GC cursor stalled at "${String(listed.nextSessionKey)}"`);
          errors += 1;
          abortedReason = 'max_pages';
          break;
        }

        const rawRecords = Array.isArray(listed.records) ? listed.records : [];
        let pageTruncated = false;
        let pageRecords = rawRecords;
        if (rawRecords.length > pageLimit) {
          pageTruncated = true;
          pageRecords = rawRecords.slice(0, pageLimit);
          errors += 1;
          input.onWarn?.(
            `durable session GC page exceeded pageLimit (${rawRecords.length} > ${pageLimit}); truncating page`,
          );
        }

        for (const row of pageRecords) {
          if (!(await ensureClusterLeaseValid())) {
            abortedReason = 'lease_lost';
            break;
          }

          if (typeof row?.sessionKey !== 'string' || row.sessionKey.length === 0) {
            errors += 1;
            input.onWarn?.('durable session GC encountered record with invalid sessionKey; skipping');
            continue;
          }
          if (
            lastVisitedKey !== null
            && Buffer.compare(Buffer.from(row.sessionKey), Buffer.from(lastVisitedKey)) <= 0
          ) {
            errors += 1;
            input.onWarn?.(
              `durable session GC encountered non-monotonic sessionKey "${row.sessionKey}" after "${lastVisitedKey}"; skipping`,
            );
            continue;
          }

          // Hard isolation guard: never acquire, read, or delete the GC's own
          // cluster lease/checkpoint key as a per-session row. Acquiring and
          // releasing it with the same ownerId would release our active cluster
          // lease mid-sweep and break single-leader fencing.
          if (
            row.sessionKey === DURABLE_SESSION_GC_LEASE_KEY
            || row.sessionKey === DURABLE_SESSION_GC_STATE_KEY
          ) {
            scannedRows += 1;
            lastVisitedKey = row.sessionKey;
            errors += 1;
            input.onWarn?.(`durable session GC refusing to process reserved cluster key "${row.sessionKey}"`);
            continue;
          }

          // If scanning from the start crosses high-water capacity, expand budget dynamically.
          if (
            startedFromBeginning
            && effectiveMaxDeletes === baseMaxDeletes
            && evaluateDurableSessionCapacity(scannedRows + 1, policy).alertLevel !== 'ok'
          ) {
            effectiveMaxDeletes = highWaterMaxDeletes;
          }

          const checkTs = decisionNow;
          const initialClass = classifyDurableSessionForRetention(row, checkTs, policy);
          if (!dryRun && initialClass.eligible && deleteAttempts >= effectiveMaxDeletes) {
            abortedReason = 'budget_exhausted';
            break;
          }

          scannedRows += 1;
          lastVisitedKey = row.sessionKey;

          const validRowUpdatedAt = safeNonNegativeInt(row.updatedAt);
          if (
            validRowUpdatedAt !== undefined
            && (oldestRowUpdatedAt === undefined || validRowUpdatedAt < oldestRowUpdatedAt)
          ) {
            oldestRowUpdatedAt = validRowUpdatedAt;
          }
          if (
            initialClass.category === 'closed'
            && initialClass.closedAt !== undefined
            && (oldestClosedAt === undefined || initialClass.closedAt < oldestClosedAt)
          ) {
            oldestClosedAt = initialClass.closedAt;
          }
          if (!initialClass.eligible) {
            continue;
          }

          eligibleRows += 1;
          if (dryRun) {
            continue;
          }
          deleteAttempts += 1;

          // Acquire per-session lease before re-reading & deleting so active daemons/workers are never disturbed.
          // A failure here is contained to this row: the cursor has already advanced past it, so a
          // permanently failing row cannot reject the whole sweep and starve the rows behind it.
          let keyLeaseResult: SessionLeaseAcquisition;
          try {
            keyLeaseResult = await input.store.acquireSessionLease({
              sessionKey: row.sessionKey,
              ownerId,
              leaseDurationMs: keyLeaseDurationMs,
            });
          } catch (error) {
            errors += 1;
            input.onWarn?.(`durable session GC lease acquire failed for "${row.sessionKey}": ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
          if (keyLeaseResult.kind !== 'acquired') {
            skippedOccupied += 1;
            continue;
          }

          try {
            const fresh = await input.store.readSession(row.sessionKey);
            if (!fresh) {
              skippedRefreshed += 1;
              continue;
            }
            const verifyTs = decisionNow;
            const freshClass = classifyDurableSessionForRetention(fresh, verifyTs, policy);
            if (!freshClass.eligible) {
              skippedRefreshed += 1;
              continue;
            }
            if (!(await ensureClusterLeaseValid())) {
              abortedReason = 'lease_lost';
              break;
            }
            const delRes: DeleteSessionResult = await deleteSession!({
              lease: keyLeaseResult.lease,
              expectedRevision: fresh.revision,
            });
            if (delRes.kind === 'deleted') {
              deleted += 1;
              if (freshClass.category === 'closed') deletedByCategory.closed += 1;
              else if (freshClass.category === 'residual_shadow') deletedByCategory.residualShadow += 1;
              else if (freshClass.category === 'quarantined') deletedByCategory.quarantined += 1;
            } else if (delRes.kind === 'conflict' || delRes.kind === 'stale_lease') {
              skippedConflict += 1;
            } else if (delRes.kind === 'not_found') {
              skippedRefreshed += 1;
            }
          } catch (error) {
            errors += 1;
            input.onWarn?.(`durable session GC failed for "${row.sessionKey}": ${error instanceof Error ? error.message : String(error)}`);
          } finally {
            await input.store.releaseSessionLease(keyLeaseResult.lease).catch(() => undefined);
          }

          if (abortedReason) break;
        }

        if (abortedReason) break;
        if (pageTruncated) {
          abortedReason = 'max_pages';
          break;
        }
        if (!listed.nextSessionKey) {
          wrapped = true;
          break;
        }
        if (
          lastVisitedKey !== null
          && Buffer.compare(Buffer.from(listed.nextSessionKey), Buffer.from(lastVisitedKey)) < 0
        ) {
          input.onWarn?.(
            `durable session GC nextSessionKey "${listed.nextSessionKey}" regressed behind "${lastVisitedKey}"`,
          );
          errors += 1;
          abortedReason = 'max_pages';
          break;
        }
        if (
          lastVisitedKey === null
          || Buffer.compare(Buffer.from(listed.nextSessionKey), Buffer.from(lastVisitedKey)) > 0
        ) {
          lastVisitedKey = listed.nextSessionKey;
        }
        cursor = listed.nextSessionKey;
        if (page + 1 === maxPages) {
          abortedReason = 'max_pages';
        }
      }

      const completedAt = dryRun
        ? Math.max(effectiveObservedAt, decisionNow, await authoritativeNow())
        : Math.max(effectiveObservedAt, decisionNow, (await readStoreClock()) ?? decisionNow);
      const fullScanCompleted = startedFromBeginning && wrapped && !abortedReason;
      const remainingRowsAfterFullScan = fullScanCompleted ? Math.max(0, scannedRows - deleted) : undefined;
      const capacity = remainingRowsAfterFullScan !== undefined
        ? evaluateDurableSessionCapacity(remainingRowsAfterFullScan, policy)
        : undefined;

      if (capacity && capacity.alertLevel !== 'ok') {
        input.onWarn?.(
          `durable_sessions capacity ${capacity.alertLevel}: ${capacity.totalRows}/${capacity.limit} rows (${(capacity.utilizationRatio * 100).toFixed(1)}%)`,
        );
      }

      const updatedSamples = remainingRowsAfterFullScan !== undefined
        ? appendCapacitySample(existingState?.samples ?? [], {
            at: completedAt,
            totalRows: remainingRowsAfterFullScan,
          })
        : (existingState?.samples ?? []);
      const growthRowsPerHour = computeGrowthRowsPerHour(updatedSamples);

      // Persist checkpoint cursor & telemetry using the active cluster lease (fenced!).
      // Dry-run previews are strictly read-only and never overwrite checkpoint state.
      if (!dryRun && abortedReason !== 'lease_lost' && await ensureClusterLeaseValid()) {
        const nextCursor = wrapped ? null : lastVisitedKey;
        const lastSweep: DurableSessionGcLastSweepSummary = {
          observedAt: effectiveObservedAt,
          completedAt,
          dryRun,
          scannedRows,
          eligibleRows,
          deleted,
          deletedByCategory: { ...deletedByCategory },
          skippedOccupied,
          skippedRefreshed,
          skippedConflict,
          errors,
          wrapped,
          ...(abortedReason ? { abortedReason } : {}),
          ...(oldestRowUpdatedAt !== undefined ? { oldestRowUpdatedAt } : {}),
          ...(oldestClosedAt !== undefined ? { oldestClosedAt } : {}),
          ...(remainingRowsAfterFullScan !== undefined ? { totalRowsObserved: remainingRowsAfterFullScan } : {}),
          capacityLimit: policy.capacityLimit,
          ...(capacity ? { alertLevel: capacity.alertLevel } : {}),
        };
        const checkpoint: DurableSessionGcCheckpointState = {
          version: DURABLE_SESSION_GC_STATE_VERSION,
          type: DURABLE_SESSION_GC_STATE_TYPE,
          afterSessionKey: nextCursor,
          updatedAt: completedAt,
          lastSweep,
          samples: updatedSamples,
        };

        let expectedRev = existingCheckpointRow?.revision ?? null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const writeRes = await input.store.writeAuxiliaryState({
            lease: clusterLease,
            expectedRevision: expectedRev,
            value: checkpoint as unknown as DurableJson,
          });
          if (writeRes.kind === 'written') break;
          if (writeRes.kind === 'conflict' && attempt === 0) {
            const latest = await input.store.readAuxiliaryState(DURABLE_SESSION_GC_STATE_KEY);
            expectedRev = latest?.revision ?? null;
            continue;
          }
          break;
        }
      }

      return {
        supported: true,
        dryRun,
        observedAt: effectiveObservedAt,
        completedAt,
        scannedRows,
        eligibleRows,
        deleted,
        deletedByCategory,
        skippedOccupied,
        skippedRefreshed,
        skippedConflict,
        errors,
        wrapped,
        ...(abortedReason ? { abortedReason } : {}),
        ...(oldestRowUpdatedAt !== undefined ? { oldestRowUpdatedAt } : {}),
        ...(oldestClosedAt !== undefined ? { oldestClosedAt } : {}),
        ...(capacity ? { capacity } : {}),
        ...(growthRowsPerHour !== undefined ? { growthRowsPerHour } : {}),
      };
    } finally {
      await input.store.releaseSessionLease(clusterLease).catch(() => undefined);
    }
  }

  return { sweepOnce };
}

export interface DurableSessionRetentionRuntime {
  runNow(options?: DurableSessionRetentionSweepOptions): Promise<DurableSessionRetentionSweepResult>;
  stop(): Promise<void>;
}

export function startDurableSessionRetentionRuntime(
  input: CreateDurableSessionRetentionGcInput & {
    intervalMs?: number;
    initialDelayMs?: number;
    stopDrainMs?: number;
  },
): DurableSessionRetentionRuntime {
  const gc = createDurableSessionRetentionGc(input);
  const intervalMs = clampFiniteInt(
    input.intervalMs,
    DURABLE_SESSION_GC_INTERVAL_DEFAULT_MS,
    1_000,
    MAX_NODE_TIMER_MS,
  );
  const initialDelayMs = clampFiniteInt(
    input.initialDelayMs,
    DURABLE_SESSION_GC_INITIAL_DELAY_DEFAULT_MS,
    0,
    MAX_NODE_TIMER_MS,
  );
  const stopDrainMs = clampFiniteInt(
    input.stopDrainMs,
    DURABLE_SESSION_GC_STOP_DRAIN_MS,
    100,
    MAX_NODE_TIMER_MS,
  );

  let stopped = false;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let intervalTimer: ReturnType<typeof setInterval> | undefined;
  let inFlight: { promise: Promise<DurableSessionRetentionSweepResult>; dryRun: boolean } | undefined;

  async function runNow(
    options?: DurableSessionRetentionSweepOptions,
  ): Promise<DurableSessionRetentionSweepResult> {
    const requestedDryRun = options?.dryRun === true;
    while (true) {
      if (stopped) {
        throw new Error('durable session retention runtime is stopped');
      }
      if (inFlight) {
        if (inFlight.dryRun === requestedDryRun) {
          return inFlight.promise;
        }
        await inFlight.promise.catch(() => undefined);
        continue;
      }
      const promise = gc.sweepOnce(options).finally(() => {
        if (inFlight?.promise === promise) inFlight = undefined;
      });
      inFlight = { promise, dryRun: requestedDryRun };
      return promise;
    }
  }

  initialTimer = setTimeout(() => {
    initialTimer = undefined;
    if (stopped) return;
    void runNow().catch(error => {
      input.onWarn?.(`durable session retention sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    intervalTimer = setInterval(() => {
      if (stopped) return;
      void runNow().catch(error => {
        input.onWarn?.(`durable session retention sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, intervalMs);
    intervalTimer.unref?.();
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
      if (intervalTimer) {
        clearInterval(intervalTimer);
        intervalTimer = undefined;
      }
      if (inFlight) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          inFlight.promise.catch(() => undefined),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, stopDrainMs);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
    },
  };
}
