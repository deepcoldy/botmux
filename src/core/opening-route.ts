/**
 * Route ownership for the opening turn of an HTTP trigger, a scheduled task
 * or an ordinary inbound message.
 *
 * While such an opening is being prepared it holds the route with
 * `initialStartPending`, and messages that arrive meanwhile are parked in
 * `queuedActivationTail`. A tokened opening releases them from its adapter ACK;
 * otherwise whoever forks the opening must hand them over. A tail
 * nobody hands over also keeps `hasQueuedActivationAdmissionGate` closed, which
 * parks every later message behind it.
 */
import type { DaemonSession } from './types.js';
import { hasQueuedActivationAdmissionGate, type ForkWorkerOptions, type WorkerForkAdmission } from './worker-pool.js';
import { observeForkAdmission } from './refork-turn-start.js';
import { hasPendingSessionTurns } from './session-turn-queue.js';

let handOverFollowers: ((ds: DaemonSession) => void) | undefined;

/** The daemon owns the FIFO release and its retry; it registers it here. */
export function setOpeningFollowerHandOver(handOver: (ds: DaemonSession) => void): void {
  handOverFollowers = handOver;
}

export interface OpeningRoute {
  /** Fork the opening: `start` calls `forkWorker` with the options it is given. */
  fork(start: (options: ForkWorkerOptions) => boolean, options?: ForkWorkerOptions): boolean;
  /** The fork call has returned or thrown: stop holding the route for it. */
  release(): void;
  /** Resolve a synchronous fork exception. A failure before the fork (e.g.
   * a refused write-ahead) must leave the retry owner untouched. */
  failFork(terminal?: boolean): void;
  readonly forkThrew: boolean;
}

export interface FailedOpeningRelease {
  /** The replacement reached a worker or a durable admission queue. */
  commit(): void;
  /** The replacement is still preparing asynchronously; its final callback owns the outcome. */
  defer(): void;
  /** The replacement failed before admission: restore the captured failed opening. */
  rollback(): void;
  /** Settle a synchronous return without an asynchronous owner. */
  settle(): void;
}

// A second start on the same row supersedes any outstanding async observer.
interface OpeningOwner {
  releaseOnNextInput?: () => (() => void) | undefined;
  hasOnlyInFlightAdmission?: () => boolean;
}
const openingOwners = new WeakMap<DaemonSession, OpeningOwner>();

interface PendingFailedOpeningRelease {
  active: number;
  committed: boolean;
  rolledBack: boolean;
  restore: () => void;
}
const failedOpeningReleases = new WeakMap<DaemonSession, PendingFailedOpeningRelease>();

function acquireFailedOpeningRelease(
  ds: DaemonSession,
  shared: PendingFailedOpeningRelease,
): FailedOpeningRelease {
  shared.active++;
  let settled = false;
  let deferred = false;
  const settleFailedAttempt = (): void => {
    if (settled || shared.committed || shared.rolledBack) return;
    settled = true;
    shared.active--;
    if (shared.active > 0) return;
    shared.rolledBack = true;
    if (failedOpeningReleases.get(ds) === shared) failedOpeningReleases.delete(ds);
    shared.restore();
  };
  return {
    commit() {
      if (shared.committed || shared.rolledBack) return;
      shared.committed = true;
      if (failedOpeningReleases.get(ds) === shared) failedOpeningReleases.delete(ds);
    },
    defer() { if (!settled) deferred = true; },
    rollback: settleFailedAttempt,
    settle() { if (!deferred) settleFailedAttempt(); },
  };
}

/** True only while an already-forked opening is awaiting its own final admission
 * and no activation head or follower also owns the route. HTTP existing-turn
 * dispatch keeps its independent-sibling contract for this exact state; ordinary
 * inbound followers still queue behind `initialStartPending` itself. */
export function hasOnlyInFlightOpeningAdmission(ds: DaemonSession): boolean {
  return openingOwners.get(ds)?.hasOnlyInFlightAdmission?.() === true;
}

/** Preserve an uncontested pre-accept reservation until a replacement is admitted.
 * A later, independent input cannot be parked behind a nonexistent worker, but
 * its preparation failure must not erase the opening it was meant to replace. */
export function releaseFailedOpeningOnInput(ds: DaemonSession): FailedOpeningRelease | undefined {
  const pending = failedOpeningReleases.get(ds);
  if (pending && !pending.committed && !pending.rolledBack) return acquireFailedOpeningRelease(ds, pending);
  if (ds.initialStartPending && !ds.pendingRepo && !ds.initialStartClaimToken
    && !ds.session.queued && !ds.session.queuedActivationPending && !ds.pendingRawInput
    && (!ds.worker || ds.worker.killed)) {
    const restore = openingOwners.get(ds)?.releaseOnNextInput?.();
    if (!restore) return undefined;
    const shared: PendingFailedOpeningRelease = { active: 0, committed: false, rolledBack: false, restore };
    failedOpeningReleases.set(ds, shared);
    return acquireFailedOpeningRelease(ds, shared);
  }
  return undefined;
}

export function trackOpeningRoute(ds: DaemonSession): OpeningRoute {
  const session = ds.session;
  const owner: OpeningOwner = {};
  openingOwners.set(ds, owner);
  const ownsRoute = () => ds.session === session && session.status === 'active'
    && openingOwners.get(ds) === owner;
  let admission: WorkerForkAdmission | undefined;
  let forked = false;
  let forkThrew = false;
  let released = false;

  /** `forkWorker` also returns true for a start that has not happened yet. It
   *  reports `deferred` for one it put off, and nothing at all while it is
   *  still preparing one (protected egress DNS). The final admission follows. */
  const starting = (): boolean =>
    admission === 'deferred' || (forked && admission === undefined);

  /** Including one still being built: its admission runs on the session queue. */
  const hasFollowers = (): boolean =>
    (session.queuedActivationTail?.length ?? 0) > 0 || hasPendingSessionTurns(session.sessionId);

  owner.hasOnlyInFlightAdmission = () => ownsRoute() && released && forked && starting()
    && !hasQueuedActivationAdmissionGate(ds);

  const settle = (): void => {
    // A tokened head keeps the route until its own ACK, which also releases the
    // followers.
    const waitsForAck = session.queuedActivationPending === true;
    // Even with an empty tail the first follower can arrive between the
    // return from forkWorker and its final callback. There is no live worker
    // for that follower to use and no later ACK to wake it up.
    const pending = starting();
    ds.initialStartPending = waitsForAck || pending || hasFollowers();
    if (pending) return;
    openingOwners.delete(ds);
    // A follower promoted before the opening starts would lend its activation
    // token to the opening, and the opening's ACK would settle a message the
    // CLI never received. Keep the route held until the final admission.
    if (ds.initialStartPending && !waitsForAck) handOverFollowers?.(ds);
  };

  const release = () => {
    if (released || !ownsRoute()) return;
    released = true;
    settle();
  };

  return {
    fork(start, options = {}) {
      observeForkAdmission(options, value => {
        const wasStarting = starting();
        admission = value;
        if (released && wasStarting && ownsRoute()) settle();
      });
      try {
        forked = start(options);
      } catch (error) {
        forkThrew = true;
        admission = 'rejected';
        throw error;
      }
      return forked;
    },
    get forkThrew() { return forkThrew; },
    failFork(terminal = false) {
      if (!forkThrew || released || !ownsRoute()) return;
      const prompt = ds.pendingPrompt;
      const enqueuedAt = ds.pendingPromptEnqueuedAt;
      const codexAppText = ds.pendingCodexAppText;
      const codexAppApplicationContext = ds.pendingCodexAppApplicationContext;
      const codexAppMessageContext = ds.pendingCodexAppMessageContext;
      const scheduledStagedInput = ds.scheduledStagedInput;
      const initialStartPending = ds.initialStartPending;
      const finish = (): (() => void) | undefined => {
        if (!ownsRoute() || released || ds.pendingPrompt !== prompt || ds.pendingPromptEnqueuedAt !== enqueuedAt) return undefined;
        ds.pendingPrompt = undefined;
        ds.pendingPromptEnqueuedAt = undefined;
        ds.pendingCodexAppText = undefined;
        ds.pendingCodexAppApplicationContext = undefined;
        ds.pendingCodexAppMessageContext = undefined;
        ds.scheduledStagedInput = undefined;
        release();
        return () => {
          if (ds.session !== session || session.status !== 'active') return;
          ds.pendingPrompt = prompt;
          ds.pendingPromptEnqueuedAt = enqueuedAt;
          ds.pendingCodexAppText = codexAppText;
          ds.pendingCodexAppApplicationContext = codexAppApplicationContext;
          ds.pendingCodexAppMessageContext = codexAppMessageContext;
          ds.scheduledStagedInput = scheduledStagedInput;
          ds.initialStartPending = initialStartPending;
          released = false;
          openingOwners.set(ds, owner);
        };
      };
      if (terminal || hasFollowers() || session.queuedActivationPending || (ds.worker && !ds.worker.killed)) finish();
      else owner.releaseOnNextInput = finish;
    },
    release,
  };
}
