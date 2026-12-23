import { createHash } from 'node:crypto';
import type {
  DurableAuxiliaryStateRecord,
  DurableAuxiliaryStateStore,
  DurableJson,
  DurableSessionLeaseStore,
  SessionLease,
} from './durable-coordination.js';

export type DurableSessionControlEffectFenceStore =
  DurableSessionLeaseStore & DurableAuxiliaryStateStore;

export const DURABLE_SESSION_CONTROL_EFFECT_FENCE_PREFIX =
  'auxiliary::session-control-effect::' as const;
export const DURABLE_SESSION_CONTROL_EFFECT_FENCE_TYPE =
  'botmux.session-control.close-effect-fence' as const;
export const DURABLE_SESSION_CONTROL_EFFECT_FENCE_TTL_MS = 7 * 24 * 60 * 60_000;

export type CloseEffectFencePhase = 'before_effect' | 'effect_entered';

export interface ParsedDurableCloseEffectFence {
  operationId: string;
  sessionKey: string;
  action: 'close';
  attempt: number;
  phase: CloseEffectFencePhase;
  updatedAt: number;
  /** Exact attempt generation that wrote the fence. Present for fences written
   *  by the identity-binding runtime; absent on legacy/direct rows, which can
   *  never serve as a positive `not_applied` proof. */
  attemptOwnerId?: string;
  attemptEpoch?: number;
}

export type DurableCloseEffectFenceRead =
  | { kind: 'absent' }
  | { kind: 'unknown' }
  | { kind: 'present'; fence: ParsedDurableCloseEffectFence };

const FENCE_LEASE_DURATION_MS = 30_000;

export function durableSessionControlEffectFenceKey(operationId: string): string {
  return `${DURABLE_SESSION_CONTROL_EFFECT_FENCE_PREFIX}${createHash('sha256').update(operationId).digest('hex')}`;
}

/**
 * Strictly validates both the canonical payload envelope and the SHA-256 key
 * identity of a close effect-boundary fence record. Any malformed, mismatched,
 * or unknown record returns `undefined` so reconciliation and GC both fail
 * closed and never assume a side effect was skipped without positive proof.
 */
export function parseDurableCloseEffectFence(
  record: DurableAuxiliaryStateRecord,
): ParsedDurableCloseEffectFence | undefined {
  if (!record.stateKey.startsWith(DURABLE_SESSION_CONTROL_EFFECT_FENCE_PREFIX)) return undefined;
  if (typeof record.updatedAt !== 'number' || !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0) {
    return undefined;
  }
  const raw = record.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1 || value.type !== DURABLE_SESSION_CONTROL_EFFECT_FENCE_TYPE) return undefined;
  if (value.action !== 'close') return undefined;
  if (typeof value.operationId !== 'string' || !value.operationId.trim()) return undefined;
  if (typeof value.sessionKey !== 'string' || !value.sessionKey.trim()) return undefined;
  if (record.stateKey !== durableSessionControlEffectFenceKey(value.operationId)) return undefined;
  if (typeof value.attempt !== 'number' || !Number.isSafeInteger(value.attempt) || value.attempt < 1) {
    return undefined;
  }
  if (value.phase !== 'before_effect' && value.phase !== 'effect_entered') return undefined;
  if (typeof value.updatedAt !== 'number' || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0) {
    return undefined;
  }
  // Identity binding is optional for rows written before this field existed;
  // such rows parse (so GC/expiry keep working) but can never prove not_applied.
  let attemptOwnerId: string | undefined;
  let attemptEpoch: number | undefined;
  if (value.attemptOwnerId !== undefined) {
    if (typeof value.attemptOwnerId !== 'string' || !value.attemptOwnerId.trim()) return undefined;
    attemptOwnerId = value.attemptOwnerId;
  }
  if (value.attemptEpoch !== undefined) {
    if (typeof value.attemptEpoch !== 'number' || !Number.isSafeInteger(value.attemptEpoch) || value.attemptEpoch < 1) {
      return undefined;
    }
    attemptEpoch = value.attemptEpoch;
  }
  if ((attemptOwnerId === undefined) !== (attemptEpoch === undefined)) return undefined;
  return {
    operationId: value.operationId,
    sessionKey: value.sessionKey,
    action: 'close',
    attempt: value.attempt,
    phase: value.phase,
    updatedAt: value.updatedAt,
    ...(attemptOwnerId && attemptEpoch ? { attemptOwnerId, attemptEpoch } : {}),
  };
}

export async function readDurableCloseEffectFence(
  store: DurableSessionControlEffectFenceStore,
  input: { operationId: string; sessionKey: string },
): Promise<DurableCloseEffectFenceRead> {
  try {
    const record = await store.readAuxiliaryState(
      durableSessionControlEffectFenceKey(input.operationId),
    );
    if (!record) return { kind: 'absent' };
    const parsed = parseDurableCloseEffectFence(record);
    if (!parsed
        || parsed.operationId !== input.operationId
        || parsed.sessionKey !== input.sessionKey) {
      return { kind: 'unknown' };
    }
    return { kind: 'present', fence: parsed };
  } catch {
    return { kind: 'unknown' };
  }
}

async function writeCloseEffectFence(input: {
  store: DurableSessionControlEffectFenceStore;
  operationId: string;
  sessionKey: string;
  attempt: number;
  phase: CloseEffectFencePhase;
  ownerId: string;
  /**
   * Exact Session-lease epoch that owns this attempt. When supplied (the
   * production runtime always does), the write is fenced against the live
   * Session lease: a stale zombie attempt whose lease was superseded by a
   * takeover cannot upgrade the fence or cross the side-effect boundary.
   * Omitted only by direct fence-level unit tests.
   */
  leaseEpoch?: number;
  now: number;
}): Promise<void> {
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) {
    throw new Error('close effect fence attempt must be a positive safe integer');
  }
  if (!Number.isSafeInteger(input.now) || input.now < 0) {
    throw new Error('close effect fence timestamp must be a non-negative safe integer');
  }
  if (input.leaseEpoch !== undefined
      && (!Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 1)) {
    throw new Error('close effect fence lease epoch must be a positive safe integer');
  }
  const key = durableSessionControlEffectFenceKey(input.operationId);
  const supportsAtomicLeaseWrite
    = typeof input.store.writeAuxiliaryStateConditionalOnLease === 'function';
  const sessionLeaseToken: SessionLease | undefined = input.leaseEpoch !== undefined
    ? {
        sessionKey: input.sessionKey,
        ownerId: input.ownerId,
        epoch: input.leaseEpoch,
        // leaseIsCurrent re-reads the live row's TTL; this token's own TTL is unused.
        leaseUntil: 0,
      }
    : undefined;
  // Only a commit linearized with the Session-lease generation may carry
  // usable attempt identity. A non-atomic fallback (legacy provider without the
  // conditional write) is best-effort: its snapshot check has a TOCTOU window,
  // so the row must stay unproven (no identity) and reconcile can only treat it
  // as unknown/timeout — never as a safe not_applied reopen that could double
  // close.
  const atomicLeaseProof = supportsAtomicLeaseWrite && sessionLeaseToken !== undefined;
  // Stores without the atomic conditional commit can only do a best-effort
  // snapshot check. Never hard-fail when readSessionLease is absent (legacy
  // external providers): that would strand the operation in `pending` before
  // begin and never reach the ambiguity timeout. Reconcile identity/timeout
  // remains the safety net there.
  if (!supportsAtomicLeaseWrite && sessionLeaseToken
      && typeof input.store.readSessionLease === 'function') {
    const currentLease = await input.store.readSessionLease(input.sessionKey);
    if (!currentLease
        || currentLease.ownerId !== input.ownerId
        || currentLease.epoch !== input.leaseEpoch) {
      throw new Error('durable close effect fence attempt lease is no longer current');
    }
  }
  const acquired = await input.store.acquireSessionLease({
    sessionKey: key,
    ownerId: input.ownerId,
    leaseDurationMs: FENCE_LEASE_DURATION_MS,
  });
  if (acquired.kind !== 'acquired') {
    throw new Error('durable close effect fence is busy');
  }
  try {
    const current = await input.store.readAuxiliaryState(key);
    if (current) {
      const parsed = parseDurableCloseEffectFence(current);
      if (!parsed
          || parsed.operationId !== input.operationId
          || parsed.sessionKey !== input.sessionKey) {
        throw new Error('durable close effect fence identity mismatch');
      }
      // Attempt numbers are strictly monotonic; an older attempt may never
      // overwrite a newer attempt's fence.
      if (parsed.attempt > input.attempt) {
        throw new Error('durable close effect fence already advanced to a newer attempt');
      }
      if (parsed.attempt === input.attempt) {
        // Within the same attempt, `effect_entered` strictly dominates
        // `before_effect` and must never be downgraded back to `before_effect`.
        if (parsed.phase === 'effect_entered' && input.phase === 'before_effect') {
          throw new Error('durable close effect fence already crossed the side-effect boundary');
        }
        if (parsed.phase === input.phase) {
          // Idempotent only for the same generation. A takeover that re-arms the
          // same attempt number (e.g. owner A armed before begin and crashed;
          // owner B begins attempt 1) must REBIND the identity to the current
          // owner/epoch, otherwise B's later pre-effect failure loses the instant
          // not_applied proof and degrades to the bounded timeout. The atomic
          // session-lease check below authorizes the rebind to the live owner.
          const sameGeneration = parsed.attemptOwnerId === input.ownerId
            && parsed.attemptEpoch === input.leaseEpoch
            && (parsed.attemptOwnerId !== undefined || input.leaseEpoch === undefined);
          if (sameGeneration) return;
        }
      }
    }
    const value = {
      version: 1,
      type: DURABLE_SESSION_CONTROL_EFFECT_FENCE_TYPE,
      operationId: input.operationId,
      sessionKey: input.sessionKey,
      action: 'close',
      attempt: input.attempt,
      phase: input.phase,
      updatedAt: input.now,
      ...(atomicLeaseProof
        ? { attemptOwnerId: input.ownerId, attemptEpoch: input.leaseEpoch }
        : {}),
    } as unknown as DurableJson;
    const expectedRevision = current?.revision ?? null;
    if (atomicLeaseProof) {
      // Linearize the Session-generation check with the fence commit so a
      // takeover cannot land between a snapshot read and the write (TOCTOU).
      const written = await input.store.writeAuxiliaryStateConditionalOnLease!({
        lease: sessionLeaseToken,
        stateKey: key,
        expectedRevision,
        value,
      });
      if (written.kind === 'stale_lease') {
        throw new Error('durable close effect fence attempt lease is no longer current');
      }
      if (written.kind !== 'written') {
        throw new Error(`durable close effect fence write failed: ${written.kind}`);
      }
    } else {
      const written = await input.store.writeAuxiliaryState({
        lease: acquired.lease,
        expectedRevision,
        value,
      });
      if (written.kind !== 'written') {
        throw new Error(`durable close effect fence write failed: ${written.kind}`);
      }
    }
  } finally {
    await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
  }
}

/**
 * Armed while holding the Session lease immediately before
 * `beginControlOperationAttempt` transitions a `pending` close operation into
 * `attempting`. If the owner crashes before upgrading this attempt to
 * `effect_entered`, a takeover replica can prove `closeSession` never ran and
 * safely reopen the operation to `pending`.
 */
export async function armDurableCloseBeforeEffect(input: {
  store: DurableSessionControlEffectFenceStore;
  operationId: string;
  sessionKey: string;
  attempt: number;
  ownerId: string;
  leaseEpoch?: number;
  now: number;
}): Promise<void> {
  await writeCloseEffectFence({ ...input, phase: 'before_effect' });
}

/**
 * Persisted immediately before invoking `closeSession`. Once committed, the
 * attempt has crossed the side-effect boundary and can no longer be proven
 * `not_applied` via the fence marker.
 */
export async function markDurableCloseEffectEntered(input: {
  store: DurableSessionControlEffectFenceStore;
  operationId: string;
  sessionKey: string;
  attempt: number;
  ownerId: string;
  leaseEpoch?: number;
  now: number;
}): Promise<void> {
  await writeCloseEffectFence({ ...input, phase: 'effect_entered' });
}
