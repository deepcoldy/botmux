import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  DurableJson,
} from './durable-coordination.js';
import type { ScheduledTask, ScheduleUntilDone } from '../types.js';
import { normalizeUntilDone } from './schedule-until-done.js';

export const DURABLE_SCHEDULE_FIRE_VERSION = 1 as const;
export const DURABLE_SCHEDULE_FIRE_PREFIX = 'auxiliary::schedule-fire::' as const;
export const DURABLE_SCHEDULE_FIRE_GC_LEASE_KEY = 'auxiliary::schedule-fire::gc-lease' as const;
export const DURABLE_SCHEDULE_UNTIL_DONE_TERMINAL_PREFIX = 'auxiliary::schedule-until-done-terminal::' as const;
export const DURABLE_SCHEDULE_REPEAT_STATE_PREFIX = 'auxiliary::schedule-repeat-state::' as const;
export const DURABLE_SCHEDULE_FIRE_RETENTION_DEFAULT_MS = 7 * 24 * 60 * 60 * 1_000;
export const DURABLE_SCHEDULE_FIRE_GC_INTERVAL_DEFAULT_MS = 60 * 60 * 1_000;
export const DURABLE_SCHEDULE_FIRE_LEASE_MS = 15_000;
export const DURABLE_SCHEDULE_UNADMITTED_TIMEOUT_DEFAULT_MS = 60_000;

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

export interface DurableScheduleSettlement {
  outcome: 'ok' | 'error' | 'skipped';
  settledAt: number;
  repeat?: { completed: number; exhausted: boolean };
  /** Remote closing-run state without the run-local finalRunId latch. */
  untilDone?: ScheduleUntilDone;
}

export interface DurableScheduleFireRecord {
  version: typeof DURABLE_SCHEDULE_FIRE_VERSION;
  type: 'botmux.schedule-fire';
  larkAppId: string;
  taskId: string;
  occurrenceKey: string;
  ownerReplicaId: string;
  runId: string;
  claimedAt: number;
  expiresAt: number;
  /** Exact ISO nextRunAt computed and persisted by the winning replica so losing replicas align byte-for-byte. */
  plannedNextRunAt?: string;
  lifecycle?: 'repeat' | 'until_done';
  occurrenceRunAt?: string;
  /** The second UTC claim cannot run before its first-fold fence is durable. */
  foldPairPending?: true;
  /** Local cron date and time encoded as UTC milliseconds (not an instant). */
  cronWallTime?: number;
  admittedAt?: number;
  settlement?: DurableScheduleSettlement;
}

export type DurableScheduleSettlementResult =
  | { kind: 'settled'; record: DurableScheduleFireRecord }
  | { kind: 'unavailable'; reason: string };

export type DurableScheduleAdmissionResult =
  | { kind: 'admitted'; record: DurableScheduleFireRecord }
  | { kind: 'unavailable'; reason: string };

export type DurableScheduleInspectionResult =
  | { kind: 'found' | 'superseded'; record: DurableScheduleFireRecord }
  | { kind: 'terminated'; untilDone: ScheduleUntilDone & { status: 'done' | 'expired' } }
  | { kind: 'not_found' }
  | { kind: 'unavailable'; reason: string };

export interface DurableUntilDoneTerminalRecord {
  version: typeof DURABLE_SCHEDULE_FIRE_VERSION;
  type: 'botmux.schedule-until-done-terminal';
  larkAppId: string;
  taskId: string;
  terminatedAt: number;
  untilDone: ScheduleUntilDone & { status: 'done' | 'expired' };
}

export interface DurableScheduleRepeatStateRecord {
  version: typeof DURABLE_SCHEDULE_FIRE_VERSION;
  type: 'botmux.schedule-repeat-state';
  larkAppId: string;
  taskId: string;
  completed: number;
  exhausted: boolean;
  settledAt: number;
  plannedNextRunAt?: string;
}

export type DurableScheduleClaimResult =
  | { kind: 'claimed'; record: DurableScheduleFireRecord }
  | { kind: 'already_claimed'; record: DurableScheduleFireRecord }
  | { kind: 'fold_claimed' }
  | { kind: 'terminated'; untilDone: ScheduleUntilDone & { status: 'done' | 'expired' } }
  | { kind: 'repeat_state'; state: DurableScheduleRepeatStateRecord }
  | { kind: 'stale'; reason: 'stale_unclaimed' }
  | { kind: 'yielded'; reason: string }
  | { kind: 'unavailable'; reason: string };

export interface DurableScheduleGate {
  claimOccurrence(input: {
    task: ScheduledTask;
    larkAppId: string;
    deadlineDue: boolean;
    nextRunAt?: string;
    plannedNextRunAt?: string;
    /** Earlier UTC instant for this same repeated local cron time, if any. */
    firstFoldAt?: string;
    cronWallTime?: number;
    /** A stale finite-repeat occurrence may be observed, but never newly claimed. */
    stale?: boolean;
    runId: string;
  }): Promise<DurableScheduleClaimResult>;
  settleOccurrence(input: {
    task: ScheduledTask;
    larkAppId: string;
    runId: string;
    /** Exact locator retained by the winner; restart recovery may discover by runId. */
    occurrenceKey?: string;
    settlement: DurableScheduleSettlement;
  }): Promise<DurableScheduleSettlementResult>;
  admitOccurrence?(input: {
    task: ScheduledTask;
    larkAppId: string;
    runId: string;
    occurrenceKey: string;
  }): Promise<DurableScheduleAdmissionResult>;
  inspectOccurrence?(input: {
    task: ScheduledTask;
    larkAppId: string;
    runId: string;
    plannedNextRunAt?: string;
  }): Promise<DurableScheduleInspectionResult>;
  publishUntilDoneTerminal?(input: {
    task: ScheduledTask;
    larkAppId: string;
    untilDone: ScheduleUntilDone & { status: 'done' | 'expired' };
  }): Promise<{ kind: 'published' } | { kind: 'unavailable'; reason: string }>;
}

function safeSegment(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`${name} must be text`);
  const trimmed = value.trim();
  if (!trimmed || !SAFE_SEGMENT_RE.test(trimmed) || trimmed.includes('::')) {
    throw new Error(`${name} must match safe schedule key segment format`);
  }
  return trimmed;
}

function nonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

function classifyExistingSettlement(
  existing: DurableScheduleSettlement,
  incoming: DurableScheduleSettlement,
): 'idempotent' | 'conflict' {
  if (incoming.outcome !== existing.outcome) return 'conflict';
  if (existing.untilDone) {
    if (!incoming.untilDone || incoming.untilDone.status !== existing.untilDone.status) {
      return 'conflict';
    }
  } else if (incoming.untilDone) {
    return 'conflict';
  }
  if (existing.repeat) {
    if (!incoming.repeat
      || incoming.repeat.completed !== existing.repeat.completed
      || incoming.repeat.exhausted !== existing.repeat.exhausted) {
      return 'conflict';
    }
  } else if (incoming.repeat) {
    return 'conflict';
  }
  return 'idempotent';
}

function toEpochMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  return ms;
}

function toEpochSeconds(iso: string | undefined): number | undefined {
  const ms = toEpochMs(iso);
  return ms !== undefined ? Math.floor(ms / 1_000) : undefined;
}

function optionalIsoTimestamp(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${name} must be an ISO timestamp string`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || toEpochMs(trimmed) === undefined) {
    throw new Error(`${name} must be a valid non-negative ISO timestamp`);
  }
  return trimmed;
}

function optionalScheduleSettlement(value: unknown): DurableScheduleSettlement | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('schedule settlement must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.outcome !== 'ok' && raw.outcome !== 'error' && raw.outcome !== 'skipped') {
    throw new Error('schedule settlement outcome is invalid');
  }
  const settledAt = nonNegativeInt(raw.settledAt, 'settlement.settledAt');
  let repeat: DurableScheduleSettlement['repeat'];
  if (raw.repeat !== undefined) {
    const repeatRaw = raw.repeat as Record<string, unknown> | null;
    if (!repeatRaw || typeof repeatRaw !== 'object' || Array.isArray(repeatRaw)) {
      throw new Error('schedule repeat settlement must be an object');
    }
    if (typeof repeatRaw.exhausted !== 'boolean') {
      throw new Error('schedule repeat settlement exhausted must be boolean');
    }
    repeat = {
      completed: nonNegativeInt(repeatRaw.completed, 'settlement.repeat.completed'),
      exhausted: repeatRaw.exhausted,
    };
  }
  let untilDone: ScheduleUntilDone | undefined;
  if (raw.untilDone !== undefined) {
    const untilDoneRaw = raw.untilDone as Record<string, unknown> | null;
    if (!untilDoneRaw || typeof untilDoneRaw !== 'object' || Array.isArray(untilDoneRaw)
      || (untilDoneRaw.status !== 'open' && untilDoneRaw.status !== 'done' && untilDoneRaw.status !== 'expired')
      || untilDoneRaw.finalRunId !== undefined) {
      throw new Error('schedule until-done settlement is invalid');
    }
    nonNegativeInt(untilDoneRaw.attempts, 'settlement.untilDone.attempts');
    for (const key of ['deadline', 'finalRetryAt', 'doneAt', 'expiredAt'] as const) {
      if (untilDoneRaw[key] !== undefined) optionalIsoTimestamp(untilDoneRaw[key], `settlement.untilDone.${key}`);
    }
    if (untilDoneRaw.finalFailures !== undefined) {
      nonNegativeInt(untilDoneRaw.finalFailures, 'settlement.untilDone.finalFailures');
    }
    untilDone = normalizeUntilDone(untilDoneRaw);
    if (!untilDone) throw new Error('schedule until-done settlement is invalid');
  }
  if (!repeat && !untilDone) throw new Error('schedule settlement has no lifecycle payload');
  return {
    outcome: raw.outcome,
    settledAt,
    ...(repeat ? { repeat } : {}),
    ...(untilDone ? { untilDone } : {}),
  };
}

/**
 * Derive a deterministic occurrence key shared by every replica evaluating the
 * same scheduled task occurrence, independent of local tick millisecond jitter
 * or interval phase drift.
 */
export function scheduleOccurrenceKey(input: {
  task: Pick<ScheduledTask, 'parsed' | 'nextRunAt' | 'untilDone'> & { createdAt?: string };
  deadlineDue: boolean;
  nextRunAt?: string;
  now?: number;
}): string {
  if (input.deadlineDue) {
    const deadlineSec = toEpochSeconds(input.task.untilDone?.deadline);
    const base = deadlineSec !== undefined ? `deadline:${deadlineSec}` : 'deadline:final';
    const retryCount = input.task.untilDone?.finalFailures ?? 0;
    return retryCount > 0 ? `${base}:retry:${retryCount}` : base;
  }
  const effectiveNext = input.nextRunAt ?? input.task.nextRunAt;
  if (input.task.parsed.kind === 'once') {
    const onceSec = toEpochSeconds(effectiveNext ?? input.task.parsed.runAt);
    return onceSec !== undefined ? `once:${onceSec}` : 'once:single';
  }
  if (input.task.parsed.kind === 'interval' && input.task.parsed.minutes && input.task.parsed.minutes >= 1) {
    const periodMs = input.task.parsed.minutes * 60_000;
    const refMs = toEpochMs(effectiveNext) ?? (input.now ?? Date.now());
    const anchorMs = toEpochMs(input.task.createdAt);
    const slot = anchorMs !== undefined && refMs >= anchorMs
      ? Math.floor((refMs - anchorMs) / periodMs)
      : Math.floor(refMs / periodMs);
    return `interval:${input.task.parsed.minutes}:${slot}`;
  }
  const dueSec = toEpochSeconds(effectiveNext);
  if (dueSec !== undefined) return `due:${dueSec}`;
  const fallbackSec = Math.floor((input.now ?? Date.now()) / 60_000) * 60;
  return `due:${fallbackSec}`;
}

export function durableScheduleFireKey(
  larkAppId: string,
  taskId: string,
  occurrenceKey: string,
): string {
  return `${DURABLE_SCHEDULE_FIRE_PREFIX}${safeSegment(larkAppId, 'larkAppId')}::`
    + `${safeSegment(taskId, 'taskId')}::${safeSegment(occurrenceKey, 'occurrenceKey')}`;
}

export function parseDurableScheduleFireRecord(
  value: unknown,
  expected?: { larkAppId?: string; taskId?: string; occurrenceKey?: string },
): DurableScheduleFireRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('schedule fire record must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_SCHEDULE_FIRE_VERSION || raw.type !== 'botmux.schedule-fire') {
    throw new Error('schedule fire record has an incompatible envelope');
  }
  const larkAppId = safeSegment(raw.larkAppId, 'larkAppId');
  const taskId = safeSegment(raw.taskId, 'taskId');
  const occurrenceKey = safeSegment(raw.occurrenceKey, 'occurrenceKey');
  const ownerReplicaId = safeSegment(raw.ownerReplicaId, 'ownerReplicaId');
  const runId = safeSegment(raw.runId, 'runId');
  const claimedAt = nonNegativeInt(raw.claimedAt, 'claimedAt');
  const expiresAt = nonNegativeInt(raw.expiresAt, 'expiresAt');
  const plannedNextRunAt = optionalIsoTimestamp(raw.plannedNextRunAt, 'plannedNextRunAt');
  const settlement = optionalScheduleSettlement(raw.settlement);
  if (raw.lifecycle !== undefined && raw.lifecycle !== 'repeat' && raw.lifecycle !== 'until_done') {
    throw new Error('schedule fire lifecycle is invalid');
  }
  const lifecycle = raw.lifecycle as DurableScheduleFireRecord['lifecycle'];
  const occurrenceRunAt = optionalIsoTimestamp(raw.occurrenceRunAt, 'occurrenceRunAt');
  const cronWallTime = raw.cronWallTime;
  if (cronWallTime !== undefined && (typeof cronWallTime !== 'number' || !Number.isSafeInteger(cronWallTime))) {
    throw new Error('schedule fire wall time is invalid');
  }
  if (raw.foldPairPending !== undefined && raw.foldPairPending !== true) {
    throw new Error('schedule fire fold pair marker is invalid');
  }
  const foldPairPending = raw.foldPairPending === true;
  if (raw.admittedAt !== undefined) nonNegativeInt(raw.admittedAt, 'admittedAt');
  const admittedAt = raw.admittedAt as number | undefined;
  if (expected?.larkAppId && larkAppId !== expected.larkAppId) {
    throw new Error('schedule fire larkAppId mismatch');
  }
  if (expected?.taskId && taskId !== expected.taskId) {
    throw new Error('schedule fire taskId mismatch');
  }
  if (expected?.occurrenceKey && occurrenceKey !== expected.occurrenceKey) {
    throw new Error('schedule fire occurrenceKey mismatch');
  }
  return {
    version: DURABLE_SCHEDULE_FIRE_VERSION,
    type: 'botmux.schedule-fire',
    larkAppId,
    taskId,
    occurrenceKey,
    ownerReplicaId,
    runId,
    claimedAt,
    expiresAt,
    ...(plannedNextRunAt !== undefined ? { plannedNextRunAt } : {}),
    ...(lifecycle !== undefined ? { lifecycle } : {}),
    ...(occurrenceRunAt !== undefined ? { occurrenceRunAt } : {}),
    ...(cronWallTime !== undefined ? { cronWallTime } : {}),
    ...(foldPairPending ? { foldPairPending: true as const } : {}),
    ...(admittedAt !== undefined ? { admittedAt } : {}),
    ...(settlement !== undefined ? { settlement } : {}),
  };
}

export function durableUntilDoneTerminalKey(larkAppId: string, taskId: string): string {
  return `${DURABLE_SCHEDULE_UNTIL_DONE_TERMINAL_PREFIX}${safeSegment(larkAppId, 'larkAppId')}::${safeSegment(taskId, 'taskId')}`;
}

function parseUntilDoneTerminalRecord(value: unknown): DurableUntilDoneTerminalRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('until-done terminal record must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_SCHEDULE_FIRE_VERSION || raw.type !== 'botmux.schedule-until-done-terminal') {
    throw new Error('until-done terminal envelope is incompatible');
  }
  const larkAppId = safeSegment(raw.larkAppId, 'larkAppId');
  const taskId = safeSegment(raw.taskId, 'taskId');
  const terminatedAt = nonNegativeInt(raw.terminatedAt, 'terminatedAt');
  const settlement = optionalScheduleSettlement({ outcome: 'ok', settledAt: terminatedAt, untilDone: raw.untilDone });
  const untilDone = settlement?.untilDone;
  if (!untilDone || untilDone.status === 'open') throw new Error('until-done terminal state is not terminal');
  return {
    version: DURABLE_SCHEDULE_FIRE_VERSION,
    type: 'botmux.schedule-until-done-terminal',
    larkAppId,
    taskId,
    terminatedAt,
    untilDone: untilDone as DurableUntilDoneTerminalRecord['untilDone'],
  };
}

export function durableScheduleRepeatStateKey(larkAppId: string, taskId: string): string {
  return `${DURABLE_SCHEDULE_REPEAT_STATE_PREFIX}${safeSegment(larkAppId, 'larkAppId')}::${safeSegment(taskId, 'taskId')}`;
}

function parseRepeatStateRecord(value: unknown): DurableScheduleRepeatStateRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('repeat state must be an object');
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_SCHEDULE_FIRE_VERSION || raw.type !== 'botmux.schedule-repeat-state'
    || typeof raw.exhausted !== 'boolean') throw new Error('repeat state envelope is invalid');
  const plannedNextRunAt = optionalIsoTimestamp(raw.plannedNextRunAt, 'repeatState.plannedNextRunAt');
  return {
    version: DURABLE_SCHEDULE_FIRE_VERSION,
    type: 'botmux.schedule-repeat-state',
    larkAppId: safeSegment(raw.larkAppId, 'larkAppId'),
    taskId: safeSegment(raw.taskId, 'taskId'),
    completed: nonNegativeInt(raw.completed, 'repeatState.completed'),
    exhausted: raw.exhausted,
    settledAt: nonNegativeInt(raw.settledAt, 'repeatState.settledAt'),
    ...(plannedNextRunAt ? { plannedNextRunAt } : {}),
  };
}

export interface PruneExpiredScheduleClaimsResult {
  supported: boolean;
  skippedReason?: 'occupied';
  scanned: number;
  deleted: number;
  skippedConflict: number;
  skippedOccupied: number;
}

export function createDurableScheduleCoordinator(input: {
  store: DurableCoordinationStore;
  replicaId: string;
  ownerId: string;
  now?: () => number;
  retentionMs?: number;
  gcIntervalMs?: number;
  leaseDurationMs?: number;
  unadmittedTimeoutMs?: number;
  shouldYield?: () => { yield: boolean; reason?: string } | boolean;
  onWarn?(message: string): void;
}) {
  const replicaId = safeSegment(input.replicaId, 'replicaId');
  const ownerId = input.ownerId.trim();
  if (!ownerId || ownerId.length > 256) throw new Error('ownerId must be non-empty bounded text');
  const now = input.now ?? Date.now;
  const retentionMs = input.retentionMs ?? DURABLE_SCHEDULE_FIRE_RETENTION_DEFAULT_MS;
  if (!Number.isSafeInteger(retentionMs) || retentionMs < 1_000) {
    throw new Error('retentionMs must be an integer >= 1000');
  }
  const gcIntervalMs = input.gcIntervalMs ?? DURABLE_SCHEDULE_FIRE_GC_INTERVAL_DEFAULT_MS;
  if (!Number.isSafeInteger(gcIntervalMs) || gcIntervalMs < 1_000) {
    throw new Error('gcIntervalMs must be an integer >= 1000');
  }
  const leaseDurationMs = input.leaseDurationMs ?? DURABLE_SCHEDULE_FIRE_LEASE_MS;
  if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 1_000) {
    throw new Error('leaseDurationMs must be an integer >= 1000');
  }
  const unadmittedTimeoutMs = input.unadmittedTimeoutMs ?? DURABLE_SCHEDULE_UNADMITTED_TIMEOUT_DEFAULT_MS;
  if (!Number.isSafeInteger(unadmittedTimeoutMs) || unadmittedTimeoutMs < 1_000) {
    throw new Error('unadmittedTimeoutMs must be an integer >= 1000');
  }
  let lastGcAttemptAt = now();
  let gcInFlight: Promise<PruneExpiredScheduleClaimsResult> | undefined;

  function maybeTriggerBackgroundPrune(): void {
    const hasDelete = typeof (input.store as DurableCoordinationStore & {
      deleteAuxiliaryState?: unknown;
    }).deleteAuxiliaryState === 'function';
    if (!hasDelete || !input.store.listAuxiliaryStates || gcInFlight) return;
    const currentNow = now();
    if (currentNow - lastGcAttemptAt < gcIntervalMs) return;
    lastGcAttemptAt = currentNow;
    const task = pruneExpiredClaims().catch(error => {
      input.onWarn?.(
        `pruneExpiredClaims(${replicaId}) failed: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
      return { supported: true, scanned: 0, deleted: 0, skippedConflict: 0, skippedOccupied: 0 };
    }).finally(() => {
      if (gcInFlight === task) gcInFlight = undefined;
    });
    gcInFlight = task;
  }

  function checkYield(): { yield: boolean; reason: string } {
    if (!input.shouldYield) return { yield: false, reason: 'none' };
    const result = input.shouldYield();
    if (typeof result === 'boolean') {
      return { yield: result, reason: result ? 'replica_paused' : 'none' };
    }
    return { yield: result.yield, reason: result.reason ?? (result.yield ? 'replica_paused' : 'none') };
  }

  function lifecycleFor(task: ScheduledTask, deadlineDue: boolean): DurableScheduleFireRecord['lifecycle'] {
    if (deadlineDue) return 'until_done';
    const times = task.repeat?.times;
    return typeof times === 'number' && Number.isSafeInteger(times) && times > 0 ? 'repeat' : undefined;
  }

  async function writeUntilDoneTerminal(writeInput: {
    task: ScheduledTask;
    larkAppId: string;
    untilDone: ScheduleUntilDone & { status: 'done' | 'expired' };
  }): Promise<
    | { kind: 'published'; untilDone: ScheduleUntilDone & { status: 'done' | 'expired' } }
    | { kind: 'unavailable'; reason: string }
  > {
    const larkAppId = safeSegment(writeInput.larkAppId, 'larkAppId');
    const taskId = safeSegment(writeInput.task.id, 'taskId');
    const key = durableUntilDoneTerminalKey(larkAppId, taskId);
    try {
      const acquired = await input.store.acquireSessionLease({ sessionKey: key, ownerId, leaseDurationMs });
      if (acquired.kind !== 'acquired') return { kind: 'unavailable', reason: 'lease_occupied' };
      try {
        const existing = await input.store.readAuxiliaryState(key);
        if (existing) {
          const current = parseUntilDoneTerminalRecord(existing.value);
          if (current.larkAppId !== larkAppId || current.taskId !== taskId) {
            return { kind: 'unavailable', reason: 'terminal_mismatch' };
          }
          // Human completion is authoritative over an automatic expiry race.
          if (current.untilDone.status === 'done' && writeInput.untilDone.status === 'expired') {
            return { kind: 'published', untilDone: current.untilDone };
          }
        }
        const record = parseUntilDoneTerminalRecord({
          version: DURABLE_SCHEDULE_FIRE_VERSION,
          type: 'botmux.schedule-until-done-terminal',
          larkAppId,
          taskId,
          terminatedAt: now(),
          untilDone: writeInput.untilDone,
        });
        const written = await input.store.writeAuxiliaryState({
          lease: acquired.lease,
          expectedRevision: existing?.revision ?? null,
          value: record as unknown as DurableJson,
        });
        return written.kind === 'written'
          ? { kind: 'published', untilDone: record.untilDone }
          : { kind: 'unavailable', reason: written.kind };
      } finally {
        await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
      }
    } catch (error) {
      input.onWarn?.(`publishUntilDoneTerminal(${taskId}) failed: ${error instanceof Error ? error.message : String(error)}`);
      return { kind: 'unavailable', reason: 'store_error' };
    }
  }

  async function writeRepeatState(writeInput: {
    task: ScheduledTask;
    larkAppId: string;
    repeat: { completed: number; exhausted: boolean };
    plannedNextRunAt?: string;
    settledAt: number;
  }): Promise<{ kind: 'published' } | { kind: 'unavailable'; reason: string }> {
    const larkAppId = safeSegment(writeInput.larkAppId, 'larkAppId');
    const taskId = safeSegment(writeInput.task.id, 'taskId');
    const key = durableScheduleRepeatStateKey(larkAppId, taskId);
    try {
      const acquired = await input.store.acquireSessionLease({ sessionKey: key, ownerId, leaseDurationMs });
      if (acquired.kind !== 'acquired') return { kind: 'unavailable', reason: 'lease_occupied' };
      try {
        const existing = await input.store.readAuxiliaryState(key);
        let effectiveSettledAt = writeInput.settledAt;
        let effectiveExhausted = writeInput.repeat.exhausted;
        if (existing) {
          const current = parseRepeatStateRecord(existing.value);
          if (current.larkAppId !== larkAppId || current.taskId !== taskId) {
            return { kind: 'unavailable', reason: 'repeat_state_mismatch' };
          }
          // Order strictly by monotonic logical progress (completed, then exhausted)
          // so cross-replica wall-clock skew cannot suppress a higher-progress settlement.
          if (writeInput.repeat.completed < current.completed) {
            return { kind: 'published' };
          }
          if (writeInput.repeat.completed === current.completed) {
            if (current.exhausted && !writeInput.repeat.exhausted) {
              return { kind: 'published' };
            }
            if (current.exhausted === writeInput.repeat.exhausted && writeInput.settledAt < current.settledAt) {
              return { kind: 'published' };
            }
          }
          effectiveSettledAt = Math.max(current.settledAt, writeInput.settledAt);
          effectiveExhausted = current.exhausted || writeInput.repeat.exhausted;
        }
        const record = parseRepeatStateRecord({
          version: DURABLE_SCHEDULE_FIRE_VERSION,
          type: 'botmux.schedule-repeat-state',
          larkAppId,
          taskId,
          completed: writeInput.repeat.completed,
          exhausted: effectiveExhausted,
          settledAt: effectiveSettledAt,
          ...(writeInput.plannedNextRunAt ? { plannedNextRunAt: writeInput.plannedNextRunAt } : {}),
        });
        const written = await input.store.writeAuxiliaryState({
          lease: acquired.lease,
          expectedRevision: existing?.revision ?? null,
          value: record as unknown as DurableJson,
        });
        return written.kind === 'written' ? { kind: 'published' } : { kind: 'unavailable', reason: written.kind };
      } finally {
        await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
      }
    } catch (error) {
      input.onWarn?.(`writeRepeatState(${taskId}) failed: ${error instanceof Error ? error.message : String(error)}`);
      return { kind: 'unavailable', reason: 'store_error' };
    }
  }

  const gate: DurableScheduleGate = {
    async claimOccurrence(claimInput): Promise<DurableScheduleClaimResult> {
      const yieldDecision = checkYield();
      if (yieldDecision.yield) {
        return { kind: 'yielded', reason: yieldDecision.reason };
      }

      const ts = now();
      const larkAppId = safeSegment(claimInput.larkAppId, 'larkAppId');
      const taskId = safeSegment(claimInput.task.id, 'taskId');
      const occurrenceKey = scheduleOccurrenceKey({
        task: claimInput.task,
        deadlineDue: claimInput.deadlineDue,
        nextRunAt: claimInput.nextRunAt,
        now: ts,
      });
      const key = durableScheduleFireKey(larkAppId, taskId, occurrenceKey);
      const lifecycle = lifecycleFor(claimInput.task, claimInput.deadlineDue);
      let foldPair: { firstKey: string; firstOccurrenceKey: string } | undefined;
      let recoverPendingFoldPair = false;
      type AcquiredLease = Extract<
        Awaited<ReturnType<DurableCoordinationStore['acquireSessionLease']>>,
        { kind: 'acquired' }
      >['lease'];
      const finalizePendingFoldPair = async (
        firstKey: string,
        firstOccurrenceKey: string,
        initialPeer: DurableScheduleFireRecord,
        existingFirst?: { lease: AcquiredLease; raw: DurableAuxiliaryStateRecord },
      ): Promise<DurableScheduleClaimResult> => {
        let ownedFirstLease: AcquiredLease | undefined;
        let firstLease: AcquiredLease;
        if (existingFirst) {
          firstLease = existingFirst.lease;
        } else {
          const acquiredFirst = await input.store.acquireSessionLease({
            sessionKey: firstKey, ownerId, leaseDurationMs,
          });
          if (acquiredFirst.kind !== 'acquired') return { kind: 'unavailable', reason: 'lease_occupied' };
          ownedFirstLease = acquiredFirst.lease;
          firstLease = acquiredFirst.lease;
        }
        try {
          let firstRaw: DurableAuxiliaryStateRecord;
          let peer: DurableScheduleFireRecord;
          if (existingFirst) {
            firstRaw = existingFirst.raw;
            peer = initialPeer;
          } else {
            const refreshedFirst = await input.store.readAuxiliaryState(firstKey);
            if (!refreshedFirst) {
              return { kind: 'unavailable', reason: 'claim_not_found' };
            }
            firstRaw = refreshedFirst;
            peer = parseDurableScheduleFireRecord(firstRaw.value, {
              larkAppId, taskId, occurrenceKey: firstOccurrenceKey,
            });
            const stillRepeated = peer.cronWallTime !== undefined
              ? peer.cronWallTime === claimInput.cronWallTime
              : peer.plannedNextRunAt !== claimInput.nextRunAt;
            if (!stillRepeated) {
              return { kind: 'unavailable', reason: 'fold_peer_changed' };
            }
          }
          const acquiredSecond = await input.store.acquireSessionLease({
            sessionKey: key, ownerId, leaseDurationMs,
          });
          if (acquiredSecond.kind !== 'acquired') return { kind: 'unavailable', reason: 'lease_occupied' };
          try {
            const currentRaw = await input.store.readAuxiliaryState(key);
            if (!currentRaw) return { kind: 'fold_claimed' };
            const current = parseDurableScheduleFireRecord(currentRaw.value, {
              larkAppId, taskId, occurrenceKey,
            });
            // Only the exact unfinished pair may finalize. Any other record is an
            // observation, never permission to execute this wall time again.
            if (current.foldPairPending !== true || current.runId !== peer.runId
              || current.cronWallTime !== peer.cronWallTime) {
              return { kind: 'already_claimed', record: current };
            }
            if (claimInput.stale) {
              return { kind: 'stale', reason: 'stale_unclaimed' };
            }
            // Transfer ownership and refresh claim timestamps to the adopting replica
            // so downstream admit/settle/inspect calls with claimInput.runId match.
            const finalized = parseDurableScheduleFireRecord({
              ...current,
              ownerReplicaId: replicaId,
              runId: claimInput.runId,
              claimedAt: ts,
              expiresAt: ts + retentionMs,
              plannedNextRunAt: current.plannedNextRunAt ?? claimInput.plannedNextRunAt,
              occurrenceRunAt: current.occurrenceRunAt ?? claimInput.nextRunAt,
              foldPairPending: undefined,
            });
            const written = await input.store.writeAuxiliaryState({
              lease: acquiredSecond.lease, expectedRevision: currentRaw.revision,
              value: finalized as unknown as DurableJson,
            });
            if (written.kind === 'written') {
              const syncedFirst = parseDurableScheduleFireRecord({
                ...peer,
                ownerReplicaId: replicaId,
                runId: claimInput.runId,
                claimedAt: ts,
                expiresAt: ts + retentionMs,
                plannedNextRunAt: peer.plannedNextRunAt ?? finalized.plannedNextRunAt,
                occurrenceRunAt: peer.occurrenceRunAt ?? finalized.occurrenceRunAt,
              });
              await input.store.writeAuxiliaryState({
                lease: firstLease,
                expectedRevision: firstRaw.revision,
                value: syncedFirst as unknown as DurableJson,
              }).catch(error => {
                input.onWarn?.(
                  `finalizePendingFoldPair(${taskId}) first-fold metadata sync failed: `
                  + `${error instanceof Error ? error.message : String(error)}`,
                );
              });
              maybeTriggerBackgroundPrune();
              return { kind: 'claimed', record: finalized };
            }
            if (written.kind === 'conflict' && written.current) {
              const winner = parseDurableScheduleFireRecord(written.current.value, {
                larkAppId, taskId, occurrenceKey,
              });
              return { kind: 'already_claimed', record: winner };
            }
            return { kind: 'unavailable', reason: written.kind };
          } finally {
            await input.store.releaseSessionLease(acquiredSecond.lease).catch(() => undefined);
          }
        } finally {
          if (ownedFirstLease) {
            await input.store.releaseSessionLease(ownedFirstLease).catch(() => undefined);
          }
        }
      };

      try {
        // A replica may have been offline during the first pass. Observe its
        // exact key read-only: claimOccurrence can replace expired admissions.
        if (claimInput.firstFoldAt && !lifecycle && claimInput.task.parsed.kind === 'cron') {
          const firstOccurrenceKey = scheduleOccurrenceKey({
            task: claimInput.task, deadlineDue: false, nextRunAt: claimInput.firstFoldAt,
          });
          const firstKey = durableScheduleFireKey(larkAppId, taskId, firstOccurrenceKey);
          // Guard against same-second firstFoldAt collapsing onto key and self-locking.
          if (firstKey !== key) {
            const first = await input.store.readAuxiliaryState(firstKey);
            if (first) {
              const peer = parseDurableScheduleFireRecord(first.value, {
                larkAppId, taskId, occurrenceKey: firstOccurrenceKey,
              });
              // The same instant can be 00:30 in the old zone and 01:30 in
              // the new one. Older peers only recorded their next occurrence.
              const repeated = peer.cronWallTime !== undefined
                ? peer.cronWallTime === claimInput.cronWallTime
                : peer.plannedNextRunAt !== claimInput.nextRunAt;
              if (repeated) return await finalizePendingFoldPair(firstKey, firstOccurrenceKey, peer);
              // A different wall time is a valid occurrence, not a fold replay.
              // If an earlier paired write stopped halfway, its current-key marker
              // is recoverable below; no first-fold alias was committed for it.
              recoverPendingFoldPair = true;
            } else {
              foldPair = { firstKey, firstOccurrenceKey };
            }
          }
        }
        if (lifecycle === 'repeat') {
          const stateRaw = await input.store.readAuxiliaryState(durableScheduleRepeatStateKey(larkAppId, taskId));
          if (stateRaw) {
            const state = parseRepeatStateRecord(stateRaw.value);
            if (state.larkAppId !== larkAppId || state.taskId !== taskId) {
              return { kind: 'unavailable', reason: 'repeat_state_mismatch' };
            }
            const localCompleted = claimInput.task.repeat?.completed ?? 0;
            const effectiveNext = claimInput.nextRunAt ?? claimInput.task.nextRunAt;
            const behindPlan = !!effectiveNext && !!state.plannedNextRunAt
              && Date.parse(effectiveNext) < Date.parse(state.plannedNextRunAt);
            if (state.exhausted || localCompleted < state.completed || behindPlan) {
              return { kind: 'repeat_state', state };
            }
          }
        }
        if (claimInput.task.untilDone) {
          const terminalRaw = await input.store.readAuxiliaryState(durableUntilDoneTerminalKey(larkAppId, taskId));
          if (terminalRaw) {
            const terminal = parseUntilDoneTerminalRecord(terminalRaw.value);
            if (terminal.larkAppId !== larkAppId || terminal.taskId !== taskId) {
              return { kind: 'unavailable', reason: 'terminal_mismatch' };
            }
            return { kind: 'terminated', untilDone: terminal.untilDone };
          }
        }
        if (foldPair) {
          // Recheck both UTC keys while holding both leases. The first lease fences
          // a late first pass; the second lease also fences an OLD replica whose
          // in-flight second-pass claim does not know this new protocol.
          const firstAcquired = await input.store.acquireSessionLease({
            sessionKey: foldPair.firstKey, ownerId, leaseDurationMs,
          });
          if (firstAcquired.kind !== 'acquired') return { kind: 'unavailable', reason: 'lease_occupied' };
          try {
            const firstExisting = await input.store.readAuxiliaryState(foldPair.firstKey);
            if (firstExisting) {
              const peer = parseDurableScheduleFireRecord(firstExisting.value, {
                larkAppId, taskId, occurrenceKey: foldPair.firstOccurrenceKey,
              });
              const repeated = peer.cronWallTime !== undefined
                ? peer.cronWallTime === claimInput.cronWallTime
                : peer.plannedNextRunAt !== claimInput.nextRunAt;
              if (repeated) {
                return await finalizePendingFoldPair(
                  foldPair.firstKey,
                  foldPair.firstOccurrenceKey,
                  peer,
                  { lease: firstAcquired.lease, raw: firstExisting },
                );
              }
              recoverPendingFoldPair = true;
            } else {
              const secondAcquired = await input.store.acquireSessionLease({
                sessionKey: key, ownerId, leaseDurationMs,
              });
              if (secondAcquired.kind !== 'acquired') return { kind: 'unavailable', reason: 'lease_occupied' };
              try {
                const secondExisting = await input.store.readAuxiliaryState(key);
                if (secondExisting) {
                  const previous = parseDurableScheduleFireRecord(secondExisting.value, {
                    larkAppId, taskId, occurrenceKey,
                  });
                  // An old second-pass record has no pending marker and is always
                  // authoritative. A marked record cannot have run while its first
                  // fence is absent, so only that case is safe to retry with a new id.
                  if (previous.foldPairPending !== true
                    || previous.cronWallTime !== claimInput.cronWallTime) {
                    return { kind: 'already_claimed', record: previous };
                  }
                }
                if (claimInput.stale) {
                  return { kind: 'stale', reason: 'stale_unclaimed' };
                }
                const secondRecord = parseDurableScheduleFireRecord({
                  version: DURABLE_SCHEDULE_FIRE_VERSION, type: 'botmux.schedule-fire',
                  larkAppId, taskId, occurrenceKey, ownerReplicaId: replicaId, runId: claimInput.runId,
                  claimedAt: ts, expiresAt: ts + retentionMs, foldPairPending: true,
                  ...(claimInput.nextRunAt ? { occurrenceRunAt: claimInput.nextRunAt } : {}),
                  ...(claimInput.cronWallTime !== undefined ? { cronWallTime: claimInput.cronWallTime } : {}),
                  ...(claimInput.plannedNextRunAt !== undefined
                    ? { plannedNextRunAt: claimInput.plannedNextRunAt } : {}),
                });
                const secondWritten = await input.store.writeAuxiliaryState({
                  lease: secondAcquired.lease,
                  expectedRevision: secondExisting?.revision ?? null,
                  value: secondRecord as unknown as DurableJson,
                });
                if (secondWritten.kind !== 'written') {
                  if (secondWritten.kind === 'conflict' && secondWritten.current) {
                    const current = parseDurableScheduleFireRecord(secondWritten.current.value, {
                      larkAppId, taskId, occurrenceKey,
                    });
                    return { kind: 'already_claimed', record: current };
                  }
                  return { kind: 'unavailable', reason: secondWritten.kind };
                }
                const firstRecord = parseDurableScheduleFireRecord({
                  version: DURABLE_SCHEDULE_FIRE_VERSION, type: 'botmux.schedule-fire',
                  larkAppId, taskId, occurrenceKey: foldPair.firstOccurrenceKey,
                  ownerReplicaId: replicaId, runId: claimInput.runId,
                  claimedAt: ts, expiresAt: ts + retentionMs,
                  ...(claimInput.nextRunAt ? { occurrenceRunAt: claimInput.nextRunAt } : {}),
                  ...(claimInput.cronWallTime !== undefined ? { cronWallTime: claimInput.cronWallTime } : {}),
                  ...(claimInput.plannedNextRunAt !== undefined
                    ? { plannedNextRunAt: claimInput.plannedNextRunAt } : {}),
                });
                const firstWritten = await input.store.writeAuxiliaryState({
                  lease: firstAcquired.lease, expectedRevision: null,
                  value: firstRecord as unknown as DurableJson,
                });
                if (firstWritten.kind !== 'written') {
                  if (firstWritten.kind === 'conflict' && firstWritten.current) {
                    const current = parseDurableScheduleFireRecord(firstWritten.current.value, {
                      larkAppId, taskId, occurrenceKey: foldPair.firstOccurrenceKey,
                    });
                    const repeated = current.cronWallTime !== undefined
                      ? current.cronWallTime === claimInput.cronWallTime
                      : current.plannedNextRunAt !== claimInput.nextRunAt;
                    if (!repeated) {
                      const finalizedSecond = parseDurableScheduleFireRecord({
                        ...secondRecord, foldPairPending: undefined,
                      });
                      const finalizedWrite = await input.store.writeAuxiliaryState({
                        lease: secondAcquired.lease, expectedRevision: secondWritten.record.revision,
                        value: finalizedSecond as unknown as DurableJson,
                      });
                      if (finalizedWrite.kind === 'written') {
                        maybeTriggerBackgroundPrune();
                        return { kind: 'claimed', record: finalizedSecond };
                      }
                      if (finalizedWrite.kind === 'conflict' && finalizedWrite.current) {
                        const winner = parseDurableScheduleFireRecord(finalizedWrite.current.value, {
                          larkAppId, taskId, occurrenceKey,
                        });
                        return { kind: 'already_claimed', record: winner };
                      }
                      return { kind: 'unavailable', reason: finalizedWrite.kind };
                    }
                    return { kind: 'already_claimed', record: current };
                  }
                  return { kind: 'unavailable', reason: firstWritten.kind };
                }
                // First fence is durable, but pending still proves execution was
                // not authorized. Clear it under the second lease before returning.
                // If this write faults, the next tick can finalize the exact pair.
                const finalizedSecond = parseDurableScheduleFireRecord({
                  ...secondRecord, foldPairPending: undefined,
                });
                const finalizedWrite = await input.store.writeAuxiliaryState({
                  lease: secondAcquired.lease, expectedRevision: secondWritten.record.revision,
                  value: finalizedSecond as unknown as DurableJson,
                });
                if (finalizedWrite.kind !== 'written') {
                  if (finalizedWrite.kind === 'conflict' && finalizedWrite.current) {
                    const current = parseDurableScheduleFireRecord(finalizedWrite.current.value, {
                      larkAppId, taskId, occurrenceKey,
                    });
                    return { kind: 'already_claimed', record: current };
                  }
                  return { kind: 'unavailable', reason: finalizedWrite.kind };
                }
                maybeTriggerBackgroundPrune();
                return { kind: 'claimed', record: finalizedSecond };
              } finally {
                await input.store.releaseSessionLease(secondAcquired.lease).catch(() => undefined);
              }
            }
          } finally {
            await input.store.releaseSessionLease(firstAcquired.lease).catch(() => undefined);
          }
        }
        const acquired = await input.store.acquireSessionLease({
          sessionKey: key,
          ownerId,
          leaseDurationMs,
        });
        if (acquired.kind !== 'acquired') {
          return { kind: 'unavailable', reason: 'lease_occupied' };
        }
        try {
          const existing = await input.store.readAuxiliaryState(key);
          if (existing) {
            try {
              const parsed = parseDurableScheduleFireRecord(existing.value, {
                larkAppId,
                taskId,
                occurrenceKey,
              });
              if (recoverPendingFoldPair && parsed.foldPairPending === true
                && parsed.cronWallTime === claimInput.cronWallTime) {
                if (claimInput.stale) {
                  return { kind: 'stale', reason: 'stale_unclaimed' };
                }
                // A different first wall time cannot conflict with this occurrence.
                // The pending marker proves its writer never got a first-fold fence,
                // hence never reached execution; replace only that recoverable claim.
                const recovered = parseDurableScheduleFireRecord({
                  ...parsed, ownerReplicaId: replicaId, runId: claimInput.runId,
                  claimedAt: ts, expiresAt: ts + retentionMs, foldPairPending: undefined,
                });
                const rewritten = await input.store.writeAuxiliaryState({
                  lease: acquired.lease, expectedRevision: existing.revision,
                  value: recovered as unknown as DurableJson,
                });
                if (rewritten.kind === 'written') {
                  maybeTriggerBackgroundPrune();
                  return { kind: 'claimed', record: recovered };
                }
                if (rewritten.kind === 'conflict' && rewritten.current) {
                  const current = parseDurableScheduleFireRecord(rewritten.current.value, {
                    larkAppId, taskId, occurrenceKey,
                  });
                  return { kind: 'already_claimed', record: current };
                }
                return { kind: 'unavailable', reason: rewritten.kind };
              }
              const releasedUntilDone = parsed.settlement?.untilDone?.status === 'open'
                && !parsed.settlement.untilDone.finalRetryAt;
              const unadmittedExpired = !!parsed.lifecycle && !parsed.settlement
                && parsed.admittedAt === undefined
                && ts - parsed.claimedAt >= unadmittedTimeoutMs;
              if (releasedUntilDone || unadmittedExpired) {
                if (claimInput.stale) {
                  return { kind: 'stale', reason: 'stale_unclaimed' };
                }
                // Operator cancellation releases the closing run without
                // incrementing finalFailures. Re-open that same key by CAS so
                // any healthy replica can retry instead of waiting forever.
                const replacement = parseDurableScheduleFireRecord({
                  version: DURABLE_SCHEDULE_FIRE_VERSION,
                  type: 'botmux.schedule-fire',
                  larkAppId,
                  taskId,
                  occurrenceKey,
                  ownerReplicaId: replicaId,
                  runId: claimInput.runId,
                  claimedAt: ts,
                  expiresAt: ts + retentionMs,
                  ...(parsed.lifecycle ?? lifecycle ? { lifecycle: parsed.lifecycle ?? lifecycle } : {}),
                  ...(claimInput.nextRunAt ?? parsed.occurrenceRunAt
                    ? { occurrenceRunAt: claimInput.nextRunAt ?? parsed.occurrenceRunAt }
                    : {}),
                  ...(claimInput.plannedNextRunAt !== undefined
                    ? { plannedNextRunAt: claimInput.plannedNextRunAt }
                    : {}),
                });
                const rewritten = await input.store.writeAuxiliaryState({
                  lease: acquired.lease,
                  expectedRevision: existing.revision,
                  value: replacement as unknown as DurableJson,
                });
                if (rewritten.kind === 'written') {
                  maybeTriggerBackgroundPrune();
                  return { kind: 'claimed', record: replacement };
                }
                if (rewritten.kind === 'conflict' && rewritten.current) {
                  const current = parseDurableScheduleFireRecord(rewritten.current.value, {
                    larkAppId, taskId, occurrenceKey,
                  });
                  return { kind: 'already_claimed', record: current };
                }
                return { kind: 'unavailable', reason: rewritten.kind };
              }
              maybeTriggerBackgroundPrune();
              return { kind: 'already_claimed', record: parsed };
            } catch (error) {
              input.onWarn?.(
                `invalid existing schedule fire record ${key}: `
                + `${error instanceof Error ? error.message : String(error)}`,
              );
              return { kind: 'unavailable', reason: 'corrupt_existing_claim' };
            }
          }

          if (claimInput.stale) {
            // A missed finite-repeat occurrence must only replay another replica's
            // settlement. Never turn an unclaimed stale occurrence into a late run.
            return { kind: 'stale', reason: 'stale_unclaimed' };
          }

          const record = parseDurableScheduleFireRecord({
            version: DURABLE_SCHEDULE_FIRE_VERSION,
            type: 'botmux.schedule-fire',
            larkAppId,
            taskId,
            occurrenceKey,
            ownerReplicaId: replicaId,
            runId: claimInput.runId,
            claimedAt: ts,
            expiresAt: ts + retentionMs,
            ...(lifecycle ? { lifecycle } : {}),
            ...(claimInput.nextRunAt ? { occurrenceRunAt: claimInput.nextRunAt } : {}),
            ...(claimInput.cronWallTime !== undefined ? { cronWallTime: claimInput.cronWallTime } : {}),
            ...(claimInput.plannedNextRunAt !== undefined
              ? { plannedNextRunAt: claimInput.plannedNextRunAt }
              : {}),
          });
          const written = await input.store.writeAuxiliaryState({
            lease: acquired.lease,
            expectedRevision: null,
            value: record as unknown as DurableJson,
          });
          if (written.kind === 'written') {
            maybeTriggerBackgroundPrune();
            return { kind: 'claimed', record };
          }
          if (written.kind === 'conflict' && written.current) {
            try {
              const parsed = parseDurableScheduleFireRecord(written.current.value, {
                larkAppId,
                taskId,
                occurrenceKey,
              });
              maybeTriggerBackgroundPrune();
              return { kind: 'already_claimed', record: parsed };
            } catch {
              return { kind: 'unavailable', reason: 'claim_conflict' };
            }
          }
          return { kind: 'unavailable', reason: written.kind };
        } finally {
          await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
        }
      } catch (error) {
        input.onWarn?.(
          `claimOccurrence(${taskId}, ${occurrenceKey}) failed: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
        return { kind: 'unavailable', reason: 'store_error' };
      }
    },
    async settleOccurrence(settleInput): Promise<DurableScheduleSettlementResult> {
      const larkAppId = safeSegment(settleInput.larkAppId, 'larkAppId');
      const taskId = safeSegment(settleInput.task.id, 'taskId');
      const runId = safeSegment(settleInput.runId, 'runId');
      const expectedOccurrenceKey = settleInput.occurrenceKey !== undefined
        ? safeSegment(settleInput.occurrenceKey, 'occurrenceKey')
        : undefined;
      let key: string | undefined;
      try {
        if (expectedOccurrenceKey) {
          key = durableScheduleFireKey(larkAppId, taskId, expectedOccurrenceKey);
        } else {
          // Normal settlements retain the exact occurrence key in memory. The
          // runId scan is the bounded restart-recovery path after that locator is
          // lost; providers used by primary coordination implement pagination.
          if (!input.store.listAuxiliaryStates) return { kind: 'unavailable', reason: 'claim_lookup_unsupported' };
          const prefix = `${DURABLE_SCHEDULE_FIRE_PREFIX}${larkAppId}::${taskId}::`;
          let afterStateKey: string | undefined;
          for (let page = 0; page < 64 && !key; page += 1) {
            const res = await input.store.listAuxiliaryStates({ prefix, ...(afterStateKey ? { afterStateKey } : {}), limit: 256 });
            for (const rec of res.records) {
              try {
                const parsed = parseDurableScheduleFireRecord(rec.value, { larkAppId, taskId });
                if (parsed.runId === runId) {
                  key = rec.stateKey;
                  break;
                }
              } catch { /* unrelated corrupt rows cannot be settled by this run */ }
            }
            if (!res.nextStateKey) break;
            if (afterStateKey !== undefined && res.nextStateKey <= afterStateKey) break;
            afterStateKey = res.nextStateKey;
          }
        }
        if (!key) return { kind: 'unavailable', reason: 'claim_not_found' };

        const acquired = await input.store.acquireSessionLease({ sessionKey: key, ownerId, leaseDurationMs });
        if (acquired.kind !== 'acquired') return { kind: 'unavailable', reason: 'lease_occupied' };
        try {
          const existing = await input.store.readAuxiliaryState(key);
          if (!existing) return { kind: 'unavailable', reason: 'claim_not_found' };
          const parsed = parseDurableScheduleFireRecord(existing.value, {
            larkAppId,
            taskId,
            ...(expectedOccurrenceKey ? { occurrenceKey: expectedOccurrenceKey } : {}),
          });
          if (parsed.runId !== runId) return { kind: 'unavailable', reason: 'run_mismatch' };
          if (parsed.foldPairPending === true) return { kind: 'unavailable', reason: 'fold_pair_pending' };
          const settlement = optionalScheduleSettlement(settleInput.settlement)!;
          if (parsed.settlement) {
            return classifyExistingSettlement(parsed.settlement, settlement) === 'idempotent'
              ? { kind: 'settled', record: parsed }
              : { kind: 'unavailable', reason: 'already_settled' };
          }
          if (settlement.repeat) {
            const state = await writeRepeatState({
              task: settleInput.task,
              larkAppId,
              repeat: settlement.repeat,
              ...(parsed.plannedNextRunAt ? { plannedNextRunAt: parsed.plannedNextRunAt } : {}),
              settledAt: settlement.settledAt,
            });
            if (state.kind !== 'published') return state;
          }
          let effectiveSettlement = settlement;
          if (settlement.untilDone && settlement.untilDone.status !== 'open') {
            const terminal = await writeUntilDoneTerminal({
              task: settleInput.task,
              larkAppId,
              untilDone: settlement.untilDone as ScheduleUntilDone & { status: 'done' | 'expired' },
            });
            if (terminal.kind !== 'published') return terminal;
            effectiveSettlement = { ...settlement, untilDone: terminal.untilDone };
          }
          const updated = parseDurableScheduleFireRecord({
            ...parsed,
            // Retain the settlement for a full observation window even when the
            // original claim was already close to its retention deadline.
            expiresAt: now() + retentionMs,
            settlement: effectiveSettlement,
          });
          const written = await input.store.writeAuxiliaryState({
            lease: acquired.lease,
            expectedRevision: existing.revision,
            value: updated as unknown as DurableJson,
          });
          if (written.kind === 'written') return { kind: 'settled', record: updated };
          return { kind: 'unavailable', reason: written.kind };
        } finally {
          await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
        }
      } catch (error) {
        input.onWarn?.(
          `settleOccurrence(${taskId}, ${runId}) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { kind: 'unavailable', reason: 'store_error' };
      }
    },
    async admitOccurrence(admitInput): Promise<DurableScheduleAdmissionResult> {
      const larkAppId = safeSegment(admitInput.larkAppId, 'larkAppId');
      const taskId = safeSegment(admitInput.task.id, 'taskId');
      const runId = safeSegment(admitInput.runId, 'runId');
      const occurrenceKey = safeSegment(admitInput.occurrenceKey, 'occurrenceKey');
      const key = durableScheduleFireKey(larkAppId, taskId, occurrenceKey);
      const checkUntilDoneTerminal = async (): Promise<DurableScheduleAdmissionResult | undefined> => {
        if (!admitInput.task.untilDone) return undefined;
        const terminalRaw = await input.store.readAuxiliaryState(durableUntilDoneTerminalKey(larkAppId, taskId));
        if (!terminalRaw) return undefined;
        const terminal = parseUntilDoneTerminalRecord(terminalRaw.value);
        if (terminal.larkAppId !== larkAppId || terminal.taskId !== taskId) {
          return { kind: 'unavailable', reason: 'terminal_mismatch' };
        }
        return { kind: 'unavailable', reason: 'already_terminated' };
      };
      try {
        const preCheck = await checkUntilDoneTerminal();
        if (preCheck) return preCheck;
        const acquired = await input.store.acquireSessionLease({ sessionKey: key, ownerId, leaseDurationMs });
        if (acquired.kind !== 'acquired') return { kind: 'unavailable', reason: 'lease_occupied' };
        try {
          const lockedCheck = await checkUntilDoneTerminal();
          if (lockedCheck) return lockedCheck;
          const existing = await input.store.readAuxiliaryState(key);
          if (!existing) return { kind: 'unavailable', reason: 'claim_not_found' };
          const parsed = parseDurableScheduleFireRecord(existing.value, { larkAppId, taskId, occurrenceKey });
          if (parsed.runId !== runId) return { kind: 'unavailable', reason: 'run_mismatch' };
          if (parsed.foldPairPending === true) return { kind: 'unavailable', reason: 'fold_pair_pending' };
          if (parsed.settlement) return { kind: 'unavailable', reason: 'already_settled' };
          if (parsed.admittedAt !== undefined) return { kind: 'admitted', record: parsed };
          const updated = parseDurableScheduleFireRecord({ ...parsed, admittedAt: now() });
          const written = await input.store.writeAuxiliaryState({
            lease: acquired.lease,
            expectedRevision: existing.revision,
            value: updated as unknown as DurableJson,
          });
          return written.kind === 'written'
            ? { kind: 'admitted', record: updated }
            : { kind: 'unavailable', reason: written.kind };
        } finally {
          await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
        }
      } catch (error) {
        input.onWarn?.(`admitOccurrence(${taskId}, ${runId}) failed: ${error instanceof Error ? error.message : String(error)}`);
        return { kind: 'unavailable', reason: 'store_error' };
      }
    },
    async inspectOccurrence(inspectInput): Promise<DurableScheduleInspectionResult> {
      const larkAppId = safeSegment(inspectInput.larkAppId, 'larkAppId');
      const taskId = safeSegment(inspectInput.task.id, 'taskId');
      try {
        if (inspectInput.task.untilDone) {
          const terminalRaw = await input.store.readAuxiliaryState(durableUntilDoneTerminalKey(larkAppId, taskId));
          if (terminalRaw) {
            const terminal = parseUntilDoneTerminalRecord(terminalRaw.value);
            if (terminal.larkAppId !== larkAppId || terminal.taskId !== taskId) {
              return { kind: 'unavailable', reason: 'terminal_mismatch' };
            }
            return { kind: 'terminated', untilDone: terminal.untilDone };
          }
        }
        if (inspectInput.task.untilDone?.finalRunId === inspectInput.runId) {
          const occurrenceKey = scheduleOccurrenceKey({ task: inspectInput.task, deadlineDue: true });
          const raw = await input.store.readAuxiliaryState(durableScheduleFireKey(larkAppId, taskId, occurrenceKey));
          if (raw) {
            const record = parseDurableScheduleFireRecord(raw.value, { larkAppId, taskId, occurrenceKey });
            return { kind: record.runId === inspectInput.runId ? 'found' : 'superseded', record };
          }
        }
        if (!input.store.listAuxiliaryStates) return { kind: 'unavailable', reason: 'claim_lookup_unsupported' };
        const prefix = `${DURABLE_SCHEDULE_FIRE_PREFIX}${larkAppId}::${taskId}::`;
        let afterStateKey: string | undefined;
        let successor: { key: string; record: DurableScheduleFireRecord; updatedAt: number } | undefined;
        for (let page = 0; page < 64; page += 1) {
          const res = await input.store.listAuxiliaryStates({ prefix, ...(afterStateKey ? { afterStateKey } : {}), limit: 256 });
          for (const rec of res.records) {
            try {
              const parsed = parseDurableScheduleFireRecord(rec.value, { larkAppId, taskId });
              if (parsed.runId === inspectInput.runId) return { kind: 'found', record: parsed };
              if (inspectInput.plannedNextRunAt && parsed.plannedNextRunAt === inspectInput.plannedNextRunAt
                && (!successor || rec.updatedAt > successor.updatedAt)) {
                successor = { key: rec.stateKey, record: parsed, updatedAt: rec.updatedAt };
              }
            } catch { /* ignore unrelated corrupt rows during recovery */ }
          }
          if (!res.nextStateKey) break;
          if (afterStateKey !== undefined && res.nextStateKey <= afterStateKey) break;
          afterStateKey = res.nextStateKey;
        }
        return successor ? { kind: 'superseded', record: successor.record } : { kind: 'not_found' };
      } catch (error) {
        input.onWarn?.(`inspectOccurrence(${taskId}) failed: ${error instanceof Error ? error.message : String(error)}`);
        return { kind: 'unavailable', reason: 'store_error' };
      }
    },
    async publishUntilDoneTerminal(publishInput) {
      const result = await writeUntilDoneTerminal(publishInput);
      return result.kind === 'published' ? { kind: 'published' } : result;
    },
  };

  async function pruneExpiredClaims(options?: {
    maxDeletesPerPass?: number;
    pageLimit?: number;
    maxPages?: number;
  }): Promise<PruneExpiredScheduleClaimsResult> {
    const maxDeletesPerPass = positiveInt(options?.maxDeletesPerPass ?? 64, 'maxDeletesPerPass');
    const pageLimit = positiveInt(options?.pageLimit ?? 256, 'pageLimit');
    const maxPages = positiveInt(options?.maxPages ?? 64, 'maxPages');
    const deleteAuxiliaryState = (input.store as DurableCoordinationStore & {
      deleteAuxiliaryState?: (arg: {
        lease: { sessionKey: string; ownerId: string; epoch: number; leaseUntil: number };
        expectedRevision: number;
      }) => Promise<{ kind: string }>;
    }).deleteAuxiliaryState;
    if (!deleteAuxiliaryState || !input.store.listAuxiliaryStates) {
      return { supported: false, scanned: 0, deleted: 0, skippedConflict: 0, skippedOccupied: 0 };
    }

    const gcLease = await input.store.acquireSessionLease({
      sessionKey: DURABLE_SCHEDULE_FIRE_GC_LEASE_KEY,
      ownerId,
      leaseDurationMs: Math.max(leaseDurationMs, 30_000),
    });
    if (gcLease.kind !== 'acquired') {
      return {
        supported: true,
        skippedReason: 'occupied',
        scanned: 0,
        deleted: 0,
        skippedConflict: 0,
        skippedOccupied: 0,
      };
    }

    try {
      let scanned = 0;
      let deleted = 0;
      let skippedConflict = 0;
      let skippedOccupied = 0;
      let attempted = 0;
      let afterStateKey: string | undefined;
      let gcLeaseExpired = false;

      const isRecordExpired = (rec: DurableAuxiliaryStateRecord, checkNow: number): boolean => {
        try {
          const parsed = parseDurableScheduleFireRecord(rec.value);
          // A lifecycle claim is a live coordination fence, not retention junk.
          // Only an explicit admission failure/settlement may make it removable.
          if (parsed.lifecycle && !parsed.settlement) return false;
          return parsed.expiresAt <= checkNow;
        } catch {
          return rec.updatedAt + retentionMs <= checkNow;
        }
      };

      for (let page = 0; page < maxPages && attempted < maxDeletesPerPass && !gcLeaseExpired; page += 1) {
        if (now() >= gcLease.lease.leaseUntil) break;
        const res = await input.store.listAuxiliaryStates({
          prefix: DURABLE_SCHEDULE_FIRE_PREFIX,
          ...(afterStateKey ? { afterStateKey } : {}),
          limit: pageLimit,
        });
        const ts = now();
        for (const rec of res.records as DurableAuxiliaryStateRecord[]) {
          if (now() >= gcLease.lease.leaseUntil) {
            gcLeaseExpired = true;
            break;
          }
          if (!rec.stateKey.startsWith(DURABLE_SCHEDULE_FIRE_PREFIX)) continue;
          if (rec.stateKey === DURABLE_SCHEDULE_FIRE_GC_LEASE_KEY) continue;
          scanned += 1;
          if (!isRecordExpired(rec, ts)) continue;
          if (attempted >= maxDeletesPerPass) break;
          attempted += 1;
          const keyLease = await input.store.acquireSessionLease({
            sessionKey: rec.stateKey,
            ownerId,
            leaseDurationMs,
          });
          if (keyLease.kind !== 'acquired') {
            skippedOccupied += 1;
            continue;
          }
          try {
            if (now() >= gcLease.lease.leaseUntil) {
              gcLeaseExpired = true;
              break;
            }
            const latest = await input.store.readAuxiliaryState(rec.stateKey);
            if (!latest) continue;
            if (latest.revision !== rec.revision || !isRecordExpired(latest, now())) {
              skippedConflict += 1;
              continue;
            }
            const delRes = await deleteAuxiliaryState.call(input.store, {
              lease: keyLease.lease,
              expectedRevision: latest.revision,
            });
            if (delRes.kind === 'deleted') deleted += 1;
            else if (delRes.kind === 'conflict' || delRes.kind === 'stale_lease') skippedConflict += 1;
          } finally {
            await input.store.releaseSessionLease(keyLease.lease).catch(() => undefined);
          }
        }
        if (gcLeaseExpired) break;
        if (!res.nextStateKey) break;
        if (afterStateKey !== undefined && res.nextStateKey <= afterStateKey) break;
        afterStateKey = res.nextStateKey;
      }
      return { supported: true, scanned, deleted, skippedConflict, skippedOccupied };
    } finally {
      await input.store.releaseSessionLease(gcLease.lease).catch(() => undefined);
    }
  }

  return {
    gate,
    claimOccurrence: gate.claimOccurrence,
    settleOccurrence: gate.settleOccurrence,
    admitOccurrence: gate.admitOccurrence!,
    inspectOccurrence: gate.inspectOccurrence!,
    publishUntilDoneTerminal: gate.publishUntilDoneTerminal!,
    pruneExpiredClaims,
  };
}
