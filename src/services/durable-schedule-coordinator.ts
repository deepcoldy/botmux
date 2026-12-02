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
export const DURABLE_SCHEDULE_FIRE_RETENTION_DEFAULT_MS = 7 * 24 * 60 * 60 * 1_000;
export const DURABLE_SCHEDULE_FIRE_GC_INTERVAL_DEFAULT_MS = 60 * 60 * 1_000;
export const DURABLE_SCHEDULE_FIRE_LEASE_MS = 15_000;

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
  settlement?: DurableScheduleSettlement;
}

export type DurableScheduleSettlementResult =
  | { kind: 'settled'; record: DurableScheduleFireRecord }
  | { kind: 'unavailable'; reason: string };

export type DurableScheduleClaimResult =
  | { kind: 'claimed'; record: DurableScheduleFireRecord }
  | { kind: 'already_claimed'; record: DurableScheduleFireRecord }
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
    ...(settlement !== undefined ? { settlement } : {}),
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

      try {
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
              if (parsed.settlement?.untilDone?.status === 'open'
                && !parsed.settlement.untilDone.finalRetryAt) {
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
      let key: string | undefined;
      try {
        if (settleInput.occurrenceKey) {
          key = durableScheduleFireKey(larkAppId, taskId, settleInput.occurrenceKey);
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
          const parsed = parseDurableScheduleFireRecord(existing.value, { larkAppId, taskId });
          if (parsed.runId !== runId) return { kind: 'unavailable', reason: 'run_mismatch' };
          const settlement = optionalScheduleSettlement(settleInput.settlement)!;
          const updated = parseDurableScheduleFireRecord({
            ...parsed,
            // Retain the settlement for a full observation window even when the
            // original claim was already close to its retention deadline.
            expiresAt: now() + retentionMs,
            settlement,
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
  };

  async function pruneExpiredClaims(options?: {
    maxDeletesPerPass?: number;
    pageLimit?: number;
    maxPages?: number;
  }): Promise<PruneExpiredScheduleClaimsResult> {
    const deleteAuxiliaryState = (input.store as DurableCoordinationStore & {
      deleteAuxiliaryState?: (arg: {
        lease: { sessionKey: string; ownerId: string; epoch: number; leaseUntil: number };
        expectedRevision: number;
      }) => Promise<{ kind: string }>;
    }).deleteAuxiliaryState;
    if (!deleteAuxiliaryState || !input.store.listAuxiliaryStates) {
      return { supported: false, scanned: 0, deleted: 0, skippedConflict: 0, skippedOccupied: 0 };
    }
    const maxDeletesPerPass = options?.maxDeletesPerPass ?? 64;
    const pageLimit = options?.pageLimit ?? 256;
    const maxPages = options?.maxPages ?? 64;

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

      const isRecordExpired = (rec: DurableAuxiliaryStateRecord, checkNow: number): boolean => {
        try {
          const parsed = parseDurableScheduleFireRecord(rec.value);
          return parsed.expiresAt <= checkNow;
        } catch {
          return rec.updatedAt + retentionMs <= checkNow;
        }
      };

      for (let page = 0; page < maxPages && attempted < maxDeletesPerPass; page += 1) {
        const res = await input.store.listAuxiliaryStates({
          prefix: DURABLE_SCHEDULE_FIRE_PREFIX,
          ...(afterStateKey ? { afterStateKey } : {}),
          limit: pageLimit,
        });
        const ts = now();
        for (const rec of res.records as DurableAuxiliaryStateRecord[]) {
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
    pruneExpiredClaims,
  };
}
