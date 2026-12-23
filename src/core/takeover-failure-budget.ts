/**
 * Durable primary takeovers that keep dying before the runner is ready.
 *
 * An ordinary takeover forks the worker and requeues the message behind it.
 * When the runner then fails before it is ready (for example because another
 * owner holds the remote session lock), the takeover is retired and the next
 * redelivery starts the same takeover again. Those requeues do not spend the
 * Inbox failure budget, so the message would otherwise loop indefinitely.
 *
 * After a few consecutive pre-ready failures of one Session key, further
 * takeovers are refused for a while without forking, and the refusal counts
 * against the Inbox budget so the message settles with a failure notice
 * instead of looping. A takeover whose worker got ready clears the count; so
 * does a quiet window.
 */
export const TAKEOVER_PRE_READY_FAILURE_LIMIT = 3;
export const TAKEOVER_PRE_READY_FAILURE_WINDOW_MS = 15 * 60_000;

export interface TakeoverFailureBudget {
  recordFailure(sessionKey: string): void;
  recordSuccess(sessionKey: string): void;
  /** The consecutive pre-ready failures once the limit is reached; undefined
   * while a takeover may still be attempted. */
  exhausted(sessionKey: string): number | undefined;
}

export function createTakeoverFailureBudget(now: () => number = Date.now): TakeoverFailureBudget {
  const failures = new Map<string, { count: number; lastAt: number }>();
  const current = (sessionKey: string) => {
    const entry = failures.get(sessionKey);
    if (entry && now() - entry.lastAt > TAKEOVER_PRE_READY_FAILURE_WINDOW_MS) {
      failures.delete(sessionKey);
      return undefined;
    }
    return entry;
  };
  return {
    recordFailure(sessionKey) {
      const entry = current(sessionKey);
      failures.set(sessionKey, { count: (entry?.count ?? 0) + 1, lastAt: now() });
    },
    recordSuccess(sessionKey) {
      failures.delete(sessionKey);
    },
    exhausted(sessionKey) {
      const entry = current(sessionKey);
      return entry && entry.count >= TAKEOVER_PRE_READY_FAILURE_LIMIT ? entry.count : undefined;
    },
  };
}
