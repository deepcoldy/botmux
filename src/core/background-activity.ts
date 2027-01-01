import type { DaemonSession } from './types.js';

/**
 * Whether the live worker still owns background work that a session close,
 * suspend/reclaim or CLI reload would kill and discard.
 *
 * Two independent worker-reported channels feed this predicate:
 *  1. `backgroundTaskCount` — the numeric aggregate of background wait tasks
 *     (Bash tasks, background agents, persistent Monitors, …), mirrored from
 *     `screen_update.backgroundTasks`.
 *  2. `lastScreenCotHoldForBackground` — the raw frame flag sent when the
 *     numeric aggregate is zero but a bounded (non-persistent) Monitor or an
 *     active suppressed monitor wake is still alive
 *     (`computeBackgroundCotHold()` in `src/worker.ts`). That channel carries
 *     no count, so a count-only check would miss it.
 *
 * The flag is last-frame evidence, not a durable counter: every accepted
 * `screen_update` overwrites it with `msg.cotHoldForBackground === true`, and
 * the worker sends the releasing frame as soon as the Monitor/wake ends (the
 * hold value itself is part of the frame-change gate). CLI loss / worker
 * retirement and suspend reset it alongside `backgroundTaskCount`, so a dead
 * worker never leaves a residual `true` behind.
 *
 * Callers that gate on a live worker should invoke this only in that branch;
 * a dead worker owns no live background work, and the reset paths clear both
 * signals.
 */
export function hasBackgroundActivity(ds: DaemonSession): boolean {
  return (ds.backgroundTaskCount ?? 0) > 0
    || ds.lastScreenCotHoldForBackground === true;
}
