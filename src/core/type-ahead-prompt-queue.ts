import type { DaemonSession } from './types.js';
import type { TypeAheadDeliveryReceipt } from './session-wait-state.js';
import { deliveryAttemptCurrent } from './message-delivery.js';

function normalizedTurnIds(turnIds: readonly string[]): string[] {
  // Every live queued turn may fire a hook. Never silently evict a live
  // candidate: admission is fail-open only for ambiguity, not for capacity.
  return [...new Set(turnIds.filter(turnId => typeof turnId === 'string' && turnId.length > 0))];
}

function forgetTypeAheadDelivery(ds: DaemonSession, turnId: string): void {
  ds.typeAheadDeliveryByTurnId?.delete(turnId);
  if (ds.typeAheadDeliveryByTurnId?.size === 0) ds.typeAheadDeliveryByTurnId = undefined;
}

function forgetTypeAheadWrite(ds: DaemonSession, turnId: string): void {
  forgetTypeAheadDelivery(ds, turnId);
  ds.typeAheadWriteIdByTurnId?.delete(turnId);
  if (ds.typeAheadWriteIdByTurnId?.size === 0) ds.typeAheadWriteIdByTurnId = undefined;
}

function forgetClaimedTypeAheadTurn(ds: DaemonSession, turnId: string): void {
  ds.typeAheadClaimedTurnIds?.delete(turnId);
  if (ds.typeAheadClaimedTurnIds?.size === 0) ds.typeAheadClaimedTurnIds = undefined;
}

function isLiveTypeAheadTurn(
  ds: Pick<DaemonSession, 'typeAheadPromptTurnIds' | 'typeAheadClaimedTurnIds'>,
  turnId: string,
): boolean {
  return ds.typeAheadPromptTurnIds?.includes(turnId) === true
    || ds.typeAheadClaimedTurnIds?.has(turnId) === true;
}

/** All live type-ahead turn IDs still owned by the worker's queue, including
 * turns whose prompt-context sidecar was already claimed by UserPromptSubmit. */
export function liveTypeAheadTurnIds(
  ds: Pick<DaemonSession, 'typeAheadPromptTurnIds' | 'typeAheadClaimedTurnIds'>,
): readonly string[] | undefined {
  const claimed = ds.typeAheadClaimedTurnIds;
  if (!claimed?.size) return ds.typeAheadPromptTurnIds;
  return normalizedTurnIds([...(ds.typeAheadPromptTurnIds ?? []), ...claimed]);
}

/** Consume a queued turn's prompt-context claim candidate without retiring its
 * live type-ahead queue membership. Claude Code's UserPromptSubmit hook claims
 * the sidecar as soon as Enter reaches the CLI — typically before the worker's
 * JSONL submit confirmation emits `type_ahead_delivered`. Retaining live queue
 * membership lets that completed-write receipt land and keeps the card's
 * previous_turn dispatch projection on Steer/Queued instead of reverting to
 * Pending until the active turn ends. */
export function markTypeAheadPromptClaimed(ds: DaemonSession, turnId: string): void {
  if (!turnId || !ds.typeAheadPromptTurnIds?.includes(turnId)) return;
  ds.typeAheadPromptTurnIds = ds.typeAheadPromptTurnIds.filter(id => id !== turnId);
  (ds.typeAheadClaimedTurnIds ??= new Set()).add(turnId);
}

/** Record a live worker's queue observation without changing its original order.
 * Each physical write has an opaque id. Only a duplicate observation for the
 * same live queue entry and id preserves an existing delivery receipt. */
export function noteTypeAheadPromptTurn(ds: DaemonSession, turnId: string, writeId?: string): void {
  const turnIds = ds.typeAheadPromptTurnIds ?? [];
  const alreadyQueued = turnIds.includes(turnId);
  const alreadyClaimed = ds.typeAheadClaimedTurnIds?.has(turnId) === true;
  const normalizedWriteId = typeof writeId === 'string' && writeId.length > 0 ? writeId : undefined;
  const sameWrite = !!normalizedWriteId && ds.typeAheadWriteIdByTurnId?.get(turnId) === normalizedWriteId;
  if (alreadyClaimed && sameWrite) {
    // Duplicate observation for the same physical write whose sidecar was
    // already claimed: keep it claimed and preserve any delivery receipt.
    return;
  }
  if (!alreadyQueued || !sameWrite) {
    // A new physical write (or a legacy observation with no identity) must
    // never inherit a receipt or claimed state from an earlier write of turnId.
    forgetTypeAheadDelivery(ds, turnId);
    forgetClaimedTypeAheadTurn(ds, turnId);
  }
  if (normalizedWriteId) {
    (ds.typeAheadWriteIdByTurnId ??= new Map()).set(turnId, normalizedWriteId);
  } else {
    ds.typeAheadWriteIdByTurnId?.delete(turnId);
    if (ds.typeAheadWriteIdByTurnId?.size === 0) ds.typeAheadWriteIdByTurnId = undefined;
  }
  if (!alreadyQueued) ds.typeAheadPromptTurnIds = normalizedTurnIds([...turnIds, turnId]);
}

/** Record actual completed-write evidence, never the pre-write queue observation.
 * The receipt must match the current queue entry's physical write id. This
 * rejects late receipts from retries, dropped turns and replacement workers. */
export function noteTypeAheadDelivery(
  ds: DaemonSession,
  turnId: string,
  writeId: string,
  receipt: TypeAheadDeliveryReceipt,
): void {
  if (!turnId || !writeId || !isLiveTypeAheadTurn(ds, turnId)
    || ds.typeAheadWriteIdByTurnId?.get(turnId) !== writeId) return;
  if (!receipt || typeof receipt !== 'object') return;
  let normalized: TypeAheadDeliveryReceipt;
  if (receipt.channel === 'adapter-write') normalized = { channel: 'adapter-write' };
  else if ((receipt.channel === 'runner' || receipt.channel === 'rpc') && typeof receipt.steer === 'boolean') {
    normalized = { channel: receipt.channel, steer: receipt.steer };
  } else return;
  (ds.typeAheadDeliveryByTurnId ??= new Map()).set(turnId, normalized);
}

/** A promoted turn leaves the queue but keeps its sidecar for delayed current-turn claim. */
export function promoteTypeAheadPromptTurn(ds: DaemonSession, turnId: string): void {
  ds.typeAheadPromptTurnIds = (ds.typeAheadPromptTurnIds ?? []).filter(id => id !== turnId);
  forgetClaimedTypeAheadTurn(ds, turnId);
  forgetTypeAheadWrite(ds, turnId);
}

/**
 * A dropped/folded/terminal queued turn immediately stops being a claim
 * candidate. Never unlink its current sidecar here: this drop may be delayed
 * behind a retry admission that the worker had not observed yet. The next
 * admission atomically replaces the old envelope; TTL/cap handles disk cleanup.
 * If it has already become the managed origin, the ordinary current-turn claim
 * path remains available throughout.
 */
export function dropTypeAheadPromptTurn(ds: DaemonSession, turnId: string): void {
  ds.typeAheadPromptTurnIds = (ds.typeAheadPromptTurnIds ?? []).filter(id => id !== turnId);
  forgetClaimedTypeAheadTurn(ds, turnId);
  forgetTypeAheadWrite(ds, turnId);
}

/**
 * Reconcile after a local CLI PID-marker bind. The snapshot is the worker's
 * complete live queue, including records restored by a replacement worker.
 * Entries absent from it are stale; live records keep their existing sidecars
 * and delivery evidence until a new physical write observation replaces it.
 *
 * Never unlink sidecars here: a delayed snapshot can predate a retry admission
 * that the worker had not observed yet. Absent turns simply stop being claim
 * candidates; their next admission atomically replaces the old sidecar, while
 * the store's TTL/cap bound handles eventual disk cleanup.
 */
export function reconcileTypeAheadPromptTurns(
  ds: DaemonSession,
  turnIds: readonly string[],
  dispatchAttempts?: Readonly<Record<string, number | null>>,
  removedAttempts?: Readonly<Record<string, number>>,
): void {
  const next = normalizedTurnIds(turnIds);
  const live = new Set(next);
  // A snapshot from an older attempt must not delete the newer attempt's queue
  // membership, claimed state or write receipt. Unknown/aged-out rows retain the
  // legacy behavior because there is no newer attempt to protect. An explicit
  // removedAttempts entry positively identifies this emission's retired attempt,
  // so that exact turn/attempt is reconciled away even though it is absent from
  // the survivor-only dispatchAttempts map.
  const preserveUnmatchedTurn = (turnId: string): boolean => {
    const removedAttempt = removedAttempts?.[turnId];
    if (removedAttempt !== undefined) {
      // Honor the removal only for the attempt the daemon currently tracks; a
      // stale removedAttempts entry for an older attempt must not clear a newer
      // attempt's sidecar. Untracked turns resolve current (legacy removal).
      return !deliveryAttemptCurrent(ds, turnId, removedAttempt);
    }
    return !deliveryAttemptCurrent(ds, turnId, dispatchAttempts?.[turnId] ?? undefined);
  };
  if (ds.typeAheadClaimedTurnIds) {
    for (const turnId of [...ds.typeAheadClaimedTurnIds]) {
      if (!live.has(turnId) && !preserveUnmatchedTurn(turnId)) forgetClaimedTypeAheadTurn(ds, turnId);
    }
  }
  const candidates = new Set([
    ...ds.typeAheadPromptTurnIds ?? [],
    ...ds.typeAheadClaimedTurnIds ?? [],
    ...ds.typeAheadWriteIdByTurnId?.keys() ?? [],
  ]);
  const preserved = [...candidates].filter(preserveUnmatchedTurn);
  const reconciled = normalizedTurnIds([...next, ...preserved]);
  ds.typeAheadPromptTurnIds = ds.typeAheadClaimedTurnIds?.size
    ? reconciled.filter(turnId => !ds.typeAheadClaimedTurnIds!.has(turnId))
    : reconciled;
  const evidenced = new Set([
    ...ds.typeAheadDeliveryByTurnId?.keys() ?? [],
    ...ds.typeAheadWriteIdByTurnId?.keys() ?? [],
  ]);
  for (const turnId of evidenced) {
    if (!live.has(turnId) && !preserveUnmatchedTurn(turnId)) forgetTypeAheadWrite(ds, turnId);
  }
}
