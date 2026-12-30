import type { DaemonSession } from './types.js';

/** Daemon-local, monotonic identity of the latest distinct turn-bearing
 * execution published by a worker. Anonymous capability rotations and revokes
 * deliberately do not advance this epoch. It is in-memory only: native wake
 * attempts do not survive a daemon restart either. */
export interface ManagedTurnEpoch {
  value: number;
  identityTurnId: string;
  dispatchAttempt?: number;
}

export function managedTurnEpochValue(ds: DaemonSession | undefined): number {
  return ds?.managedTurnEpoch?.value ?? 0;
}

export interface ManagedTurnPending {
  key: unknown;
  generation?: number;
  settled: boolean;
}

function pruneManagedTurnOriginPending(ds: DaemonSession): void {
  const all = ds.managedTurnOriginPending;
  if (!all) return;
  for (const pending of [...all.values()]) {
    if (pending.generation !== ds.workerGeneration) settleManagedTurnOriginPending(ds, pending);
  }
}

export function hasManagedTurnOriginPending(ds: DaemonSession | undefined): boolean {
  if (!ds) return false;
  pruneManagedTurnOriginPending(ds);
  return (ds.managedTurnOriginPending?.size ?? 0) > 0;
}

/** Mark an authenticated origin event before the primary flush. Deferred events
 * keep the same key through replay, so waiting cannot accumulate duplicate
 * fences or let an HTTP retry observe a false completion. */
export function beginManagedTurnOriginPending(
  ds: DaemonSession,
  origin: { turnId?: string; identityTurnId?: string; dispatchAttempt?: number; type?: string },
  eventId?: string,
): ManagedTurnPending {
  const key = eventId ?? origin;
  pruneManagedTurnOriginPending(ds);
  const pending = ds.managedTurnOriginPending?.get(key);
  if (pending) return pending;
  // Admission outcome is still unknown here. Do not advance the successor epoch
  // until the caller has accepted or deferred this publication.
  const next: ManagedTurnPending = { key, generation: ds.workerGeneration, settled: false };
  (ds.managedTurnOriginPending ??= new Map()).set(key, next);
  return next;
}

/** Clear one completed/rejected event. A defer does not call this until its
 * actual deferred delivery. Epochs never roll back: later requests use the
 * latest baseline, while an older attempt remains fail closed. */
export function settleManagedTurnOriginPending(
  ds: DaemonSession,
  pending: ManagedTurnPending,
): void {
  if (pending.settled) return;
  pending.settled = true;
  const all = ds.managedTurnOriginPending;
  if (all?.get(pending.key) === pending) all.delete(pending.key);
  if (all?.size === 0) delete ds.managedTurnOriginPending;
}

/** Record only a newly published logical execution. Same-execution capability
 * republication (including an envelope change that retains identityTurnId) is
 * not a successor and must not invalidate an ownerless background wake. */
export function noteManagedTurnPublication(
  ds: DaemonSession,
  origin: { turnId?: string; identityTurnId?: string; dispatchAttempt?: number },
): void {
  if (!origin.turnId) return;
  const identityTurnId = origin.identityTurnId ?? origin.turnId;
  const previous = ds.managedTurnEpoch;
  if (previous?.identityTurnId === identityTurnId
    && previous.dispatchAttempt === origin.dispatchAttempt) return;
  ds.managedTurnEpoch = {
    value: (previous?.value ?? 0) + 1,
    identityTurnId,
    ...(origin.dispatchAttempt !== undefined ? { dispatchAttempt: origin.dispatchAttempt } : {}),
  };
}
