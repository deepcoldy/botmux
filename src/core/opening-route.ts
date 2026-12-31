/**
 * Route ownership for a session whose opening turn is forked WITHOUT a tokened
 * activation journal: an HTTP trigger or a scheduled task that creates its own
 * session.
 *
 * While such an opening is being prepared it holds the route with
 * `initialStartPending`, and messages that arrive meanwhile are parked in
 * `queuedActivationTail`. A tokened opening releases them from its adapter ACK;
 * this one never gets an ACK, so whoever forks it must hand them over. A tail
 * nobody hands over also keeps `hasQueuedActivationAdmissionGate` closed, which
 * parks every later message behind it.
 */
import type { DaemonSession } from './types.js';
import type { ForkWorkerOptions, WorkerForkAdmission } from './worker-pool.js';
import { observeForkAdmission } from './refork-turn-start.js';
import { hasPendingSessionTurns } from './session-turn-queue.js';

let handOverFollowers: ((ds: DaemonSession) => void) | undefined;
const unfollowedPreparingRoutes = new WeakMap<DaemonSession, { session: DaemonSession['session'] }>();

/** True only where this route newly holds for asynchronous preparation while
 * the previous contract would have opened it (no ACK owner and no followers).
 * HTTP-async sibling triggers use this exact distinction to retain their
 * historical race for the virtual session without bypassing any durable gate. */
export function isUnfollowedOpeningRoutePreparing(ds: DaemonSession): boolean {
  const route = unfollowedPreparingRoutes.get(ds);
  if (!route) return false;
  if (route.session !== ds.session || route.session.status !== 'active') {
    unfollowedPreparingRoutes.delete(ds);
    return false;
  }
  return true;
}

/** The daemon owns the FIFO release and its retry; it registers it here. */
export function setOpeningFollowerHandOver(handOver: (ds: DaemonSession) => void): void {
  handOverFollowers = handOver;
}

export interface OpeningRoute {
  /** Fork the opening: `start` calls `forkWorker` with the options it is given. */
  fork(start: (options: ForkWorkerOptions) => boolean, options?: ForkWorkerOptions): boolean;
  /** The fork call has returned or thrown: stop holding the route for it.
   *
   * Do not call this for a synchronous pre-accept failure whose original opening
   * is being retained for retry. A caller that terminally abandons that opening
   * must first discard its buffers, then release here: any older followers keep
   * the route closed until their FIFO hand-off completes. */
  release(): void;
}

export function trackOpeningRoute(ds: DaemonSession): OpeningRoute {
  const session = ds.session;
  let admission: WorkerForkAdmission | undefined;
  let forked = false;
  let released = false;
  let held = false;
  const routeIdentity = { session };

  /** `forkWorker` also returns true for a start that has not happened yet. It
   *  reports `deferred` for one it put off, and nothing at all while it is
   *  still preparing one (protected egress DNS). The final admission follows. */
  const starting = (): boolean =>
    admission === 'deferred' || (forked && admission === undefined);

  /** Including one still being built: its admission runs on the session queue. */
  const hasFollowers = (): boolean =>
    (session.queuedActivationTail?.length ?? 0) > 0 || hasPendingSessionTurns(session.sessionId);

  const settle = (): void => {
    // A tokened head keeps the route until its own ACK, which also releases the
    // followers. An un-tokened opening keeps it until its final admission even
    // when no follower exists yet: opening the route now would let the first
    // later message start a second, empty resume and leave the opening's real
    // input without any FIFO owner.
    const waitsForAck = session.queuedActivationPending === true;
    const isStarting = starting();
    const followers = hasFollowers();
    if (isStarting && !waitsForAck && !followers) {
      unfollowedPreparingRoutes.set(ds, routeIdentity);
    } else if (unfollowedPreparingRoutes.get(ds) === routeIdentity) {
      unfollowedPreparingRoutes.delete(ds);
    }
    held = waitsForAck || isStarting || followers;
    ds.initialStartPending = held;
    // A follower promoted before the opening starts would lend its activation
    // token to the opening, and the opening's ACK would settle a message the
    // CLI never received. Keep the route held until the final admission.
    if (held && !waitsForAck && !isStarting) handOverFollowers?.(ds);
  };

  return {
    fork(start, options = {}) {
      observeForkAdmission(options, value => {
        const wasStarting = starting();
        admission = value;
        if (!released || !wasStarting) return;
        if (ds.session !== session || session.status !== 'active') {
          if (unfollowedPreparingRoutes.get(ds) === routeIdentity) {
            unfollowedPreparingRoutes.delete(ds);
          }
          return;
        }
        // A route `release` left open may belong to another opening by now. One
        // it held is still ours to settle, even if the follower it was held for
        // never reached the tail.
        if (held) settle();
      });
      try {
        forked = start(options);
      } catch (error) {
        admission = 'rejected';
        throw error;
      }
      return forked;
    },
    release() {
      released = true;
      settle();
    },
  };
}
