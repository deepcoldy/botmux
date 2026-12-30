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
  settled: boolean;
}

export function hasManagedTurnOriginPending(ds: DaemonSession | undefined): boolean {
  return (ds?.managedTurnOriginPending ?? 0) > 0;
}

/** Mark an authenticated origin event before the primary flush. The pending
 * count blocks ownerless admission even if the caller arrives after the new
 * epoch was installed. */
export function beginManagedTurnOriginPending(
  ds: DaemonSession,
  origin: { turnId?: string; identityTurnId?: string; dispatchAttempt?: number },
): ManagedTurnPending {
  ds.managedTurnOriginPending = (ds.managedTurnOriginPending ?? 0) + 1;
  noteManagedTurnPublication(ds, origin);
  return { settled: false };
}

/** Clear one authenticated event. Epochs never roll back: an abort cannot make
 * a later request inherit the rejected execution, because its new baseline is
 * the latest epoch. Once legacy was entered (or its outcome is uncertain), the
 * same monotonic fence also covers any actual or possible side effect. */
export function settleManagedTurnOriginPending(
  ds: DaemonSession,
  pending: ManagedTurnPending,
): void {
  if (pending.settled) return;
  pending.settled = true;
  ds.managedTurnOriginPending = Math.max(0, (ds.managedTurnOriginPending ?? 0) - 1);
  if (ds.managedTurnOriginPending === 0) delete ds.managedTurnOriginPending;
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
