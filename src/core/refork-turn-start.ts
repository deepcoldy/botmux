/**
 * Turn-start bookkeeping for turns that start their worker outside the
 * daemon's beginNewTurn: a turn that wakes its session by re-forking the
 * worker (an idle-suspended or exited session; the Lark-message and
 * doc-comment re-fork branches in daemon.ts), and a new session's opening
 * turn (forkReservedInitialSession, dispatch launch). Turns delivered to an
 * existing session by triggerSessionTurn (a sub-session's report, a webhook, a
 * dispatched follow-up) share the idle auto-compact step as well.
 *
 * Those branches cannot run the daemon's beginNewTurn (it freezes the live
 * card of a running worker), so they share this subset of it instead. Keep it
 * in step with beginNewTurn: a step that applies whether or not the worker is
 * live belongs here too. Missing the idle auto-compact step meant a session
 * woken by a message never opened an idle stretch and was never compacted.
 */
import type { DaemonSession } from './types.js';
import type { ForkWorkerOptions, WorkerForkAdmission } from './worker-pool.js';
import { noteReplyCardTurnStarted } from './reply-card-turn-start.js';
import { noteIdleAutoCompactTurnStarted } from './idle-auto-compact.js';

export interface ReforkTurnStart {
  /** worker-pool's boolean only says the input was handled; this callback is
   *  the authoritative accepted/deferred/rejected decision. */
  onForkAdmission(admission: WorkerForkAdmission): void;
  /** Record the fork return value. True without a synchronous admission can
   *  still be preparing asynchronously (for example protected-egress DNS). */
  markForkReturned(forkAccepted: boolean): void;
  /** Adoption has a separate result enum and no WorkerForkAdmission callback. */
  markAccepted(): void;
  /** Explicit local failure path: drop this turn's arm if it is still current. */
  releaseIdleCompactArm(): void;
  /** Outer early-return/finally fence. A deferred fork still owns its arm until
   *  the terminal admission arrives, and an accepted turn keeps it. */
  releaseIdleCompactArmIfUnadmitted(): void;
}

/** Add idle-compact observation without replacing an existing admission owner.
 *  When the only callback is ours, tell forkWorker to keep its usual resume
 *  import settlement instead of treating observation as ownership. */
export function observeForkAdmission(
  options: ForkWorkerOptions,
  observer: (admission: WorkerForkAdmission) => void,
): void {
  const previousOnAdmission = options.onAdmission;
  if (!previousOnAdmission) options.preserveResumeImportSettlement = true;
  options.onAdmission = admission => {
    observer(admission);
    previousOnAdmission?.(admission);
  };
}

function trackIdleCompactArm(
  ds: DaemonSession,
  arm: DaemonSession['idleAutoCompactArm'],
): ReforkTurnStart {
  let forkReturned = false;
  let forkAccepted = false;
  let accepted = false;
  let deferred = false;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    // The arm object is this turn's identity. A newer turn always replaces it,
    // so a late rejection from an older deferred replay cannot clear the new
    // turn's arm. Do NOT fence this by workerGeneration: one logical fork can
    // reserve several generations, and capacity/quarantine replay may drop the
    // reservation observer. If this exact arm is still current, the rejection
    // is the only terminal decision it will get.
    if (arm && ds.idleAutoCompactArm === arm) ds.idleAutoCompactArm = undefined;
  };
  return {
    onForkAdmission(admission) {
      if (admission === 'accepted') {
        accepted = true;
        return;
      }
      if (admission === 'deferred') {
        deferred = true;
        return;
      }
      if (accepted) return;
      release();
    },
    markForkReturned(acceptedByBoolean) {
      forkAccepted = acceptedByBoolean;
      forkReturned = true;
    },
    markAccepted() {
      accepted = true;
    },
    releaseIdleCompactArm: release,
    releaseIdleCompactArmIfUnadmitted() {
      if (accepted || deferred) return;
      // true + no admission is an asynchronous preparation, not a refusal.
      // Its terminal callback still owns this arm; false/throw and an early
      // return before the fork have no such pending launch.
      if (forkReturned && forkAccepted) return;
      release();
    },
  };
}

function noteAndTrackIdleCompactArm(
  ds: DaemonSession,
  turnId: string,
  persist: () => void,
  now: number,
): ReforkTurnStart {
  const armed = noteIdleAutoCompactTurnStarted(ds, turnId, now);
  const arm = ds.idleAutoCompactArm;
  try {
    if (armed) persist();
  } catch (error) {
    if (arm && ds.idleAutoCompactArm === arm) ds.idleAutoCompactArm = undefined;
    throw error;
  }
  return trackIdleCompactArm(ds, arm);
}

export function noteReforkTurnStarted(
  ds: DaemonSession,
  turnId: string,
  /** Save the session row now (a retry invalidation must not wait for the busy edge). */
  persist: () => void,
  now = Date.now(),
): ReforkTurnStart {
  // Without clearing, a previous turn's deliberate-silence marker survives the
  // re-fork and mislabels THIS turn's idle card 「已处理 · 判定无需回复」.
  ds.messageListenerCompletedTurnId = undefined;
  ds.silentIdleTurnId = undefined;
  ds.completedIdleTurnId = undefined;
  ds.failedIdleTurnId = undefined;
  // The owner-DM terminal delivery is turn-scoped too; it was baked into the
  // frozen card by parkStreamCard before this bookkeeping ran. Leaving it would
  // let a stale turnId drive the new live card's render status.
  ds.personalOwnerDmDelivery = undefined;
  ds.currentTurnId = turnId;
  // The previous turn's「下一步」row stops being the last card's; otherwise it
  // stays clickable and this turn's own row is refused as an older turn's.
  noteReplyCardTurnStarted(ds, turnId);
  ds.currentImageKey = undefined;
  // This is a botmux turn: the idle edge after it opens a warm stretch. Last,
  // so a failed save cannot skip the steps above.
  return noteAndTrackIdleCompactArm(ds, turnId, persist, now);
}

/**
 * A new session's opening turn. A fresh session has no earlier card, silence
 * marker or image to clear, so only the idle auto-compact registration applies: without it a session that ran a single
 * long turn was never compacted until its second turn.
 */
export function noteOpeningTurnStarted(
  ds: DaemonSession,
  turnId: string,
  persist: () => void,
  now = Date.now(),
): ReforkTurnStart {
  return noteAndTrackIdleCompactArm(ds, turnId, persist, now);
}

/** A turn delivered by triggerSessionTurn that has to fork the session's worker. */
export function noteTriggerForkTurnStarted(
  ds: DaemonSession,
  turnId: string,
  persist: () => void,
  now = Date.now(),
): ReforkTurnStart {
  return noteAndTrackIdleCompactArm(ds, turnId, persist, now);
}
