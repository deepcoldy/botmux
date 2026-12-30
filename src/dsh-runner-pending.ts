/**
 * Bounded buffer for dsh runner notifications that arrive before the turn's
 * agent/inbox/spliced receipt. Side-effect-free so the cap is unit-testable.
 */

/** Upper bound on notifications buffered while waiting for the receipt. A
 *  normal turn produces single-digit to low-hundreds of events and the receipt
 *  arrives before them; the cap is only reachable on the protocol-drift path
 *  where the receipt never comes. With the default (no turn timeout) that path
 *  would otherwise buffer for the whole unbounded turn. */
export const MAX_PENDING_NOTIFICATIONS = 1000;

/** Append a pre-receipt notification. By default, drop the oldest entry once
 *  the buffer is full. Lossless callers (notably the shorter pre-ACK boundary)
 *  can reject the append instead: no existing receipt is silently discarded.
 *  Returns false only when a lossless append would exceed the cap. */
export function appendPendingNotification<T>(
  pending: T[],
  item: T,
  options: { dropOldest?: boolean } = {},
): boolean {
  if (pending.length >= MAX_PENDING_NOTIFICATIONS) {
    if (options.dropOldest === false) return false;
    pending.shift();
  }
  pending.push(item);
  return true;
}
