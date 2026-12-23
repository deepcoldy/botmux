import type { DaemonSession } from './types.js';

/**
 * A Session that a durable primary message is waiting on must not be retired
 * as idle. The idle clock is the persisted `lastMessageAt`, which a takeover
 * does not refresh and a requeued message does not touch, so a Session taken
 * over for a message looks as idle as before until that message is admitted.
 *
 * Every requeue renews the mark, so it only has to outlast one Inbox
 * redelivery, not the whole wait.
 */
export const DURABLE_INGRESS_WAIT_GUARD_MS = 2 * 60_000;

export function noteDurableIngressWaiting(
  ds: Pick<DaemonSession, 'durableIngressWaitingUntil'>,
  nowMs: number = Date.now(),
): void {
  ds.durableIngressWaitingUntil = Math.max(ds.durableIngressWaitingUntil ?? 0, nowMs + DURABLE_INGRESS_WAIT_GUARD_MS);
}

export function hasDurableIngressWaiting(
  ds: Pick<DaemonSession, 'durableIngressWaitingUntil'>,
  nowMs: number,
): boolean {
  return (ds.durableIngressWaitingUntil ?? 0) > nowMs;
}
