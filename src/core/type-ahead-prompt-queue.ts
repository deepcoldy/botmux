import type { DaemonSession } from './types.js';
import type { TypeAheadDeliveryReceipt } from './session-wait-state.js';
import { removePromptContextForTurn } from '../services/prompt-context-store.js';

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

/** Record a live worker's queue observation without changing its original order.
 * Each physical write has an opaque id. Only a duplicate observation for the
 * same live queue entry and id preserves an existing delivery receipt. */
export function noteTypeAheadPromptTurn(ds: DaemonSession, turnId: string, writeId?: string): void {
  const turnIds = ds.typeAheadPromptTurnIds ?? [];
  const alreadyQueued = turnIds.includes(turnId);
  const normalizedWriteId = typeof writeId === 'string' && writeId.length > 0 ? writeId : undefined;
  if (!alreadyQueued || !normalizedWriteId
    || ds.typeAheadWriteIdByTurnId?.get(turnId) !== normalizedWriteId) {
    // A new physical write (or a legacy observation with no identity) must
    // never inherit a receipt from an earlier write of the same turnId.
    forgetTypeAheadDelivery(ds, turnId);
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
  if (!turnId || !writeId || !ds.typeAheadPromptTurnIds?.includes(turnId)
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
  forgetTypeAheadWrite(ds, turnId);
}

/**
 * A dropped/folded/terminal queued turn can never claim its sidecar later.
 * If it has already become the managed origin, leave the file for the ordinary
 * current-turn claim path; only the stale queue entry is removed here.
 */
export function dropTypeAheadPromptTurn(ds: DaemonSession, turnId: string): void {
  ds.typeAheadPromptTurnIds = (ds.typeAheadPromptTurnIds ?? []).filter(id => id !== turnId);
  forgetTypeAheadWrite(ds, turnId);
  if (ds.managedTurnOrigin?.turnId !== turnId) {
    removePromptContextForTurn(ds.session.sessionId, turnId);
  }
}

/**
 * Reconcile after a local CLI PID-marker bind. The snapshot is the worker's
 * complete live queue, including records restored by a replacement worker.
 * Entries absent from it are stale; live records keep their existing sidecars
 * and delivery evidence until a new physical write observation replaces it.
 */
export function reconcileTypeAheadPromptTurns(ds: DaemonSession, turnIds: readonly string[]): void {
  const previous = ds.typeAheadPromptTurnIds ?? [];
  const next = normalizedTurnIds(turnIds);
  ds.typeAheadPromptTurnIds = next;
  const live = new Set(next);
  const evidenced = new Set([
    ...ds.typeAheadDeliveryByTurnId?.keys() ?? [],
    ...ds.typeAheadWriteIdByTurnId?.keys() ?? [],
  ]);
  for (const turnId of evidenced) {
    if (!live.has(turnId)) forgetTypeAheadWrite(ds, turnId);
  }
  for (const turnId of previous) {
    if (live.has(turnId) || ds.managedTurnOrigin?.turnId === turnId) continue;
    removePromptContextForTurn(ds.session.sessionId, turnId);
  }
}
