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
