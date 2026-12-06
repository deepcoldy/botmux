/**
 * Turn-start bookkeeping for turns that start their worker outside the
 * daemon's beginNewTurn: a turn that wakes its session by re-forking the
 * worker (an idle-suspended or exited session; the Lark-message and
 * doc-comment re-fork branches in daemon.ts), and a new session's opening
 * turn (forkReservedInitialSession, dispatch launch).
 *
 * Those branches cannot run the daemon's beginNewTurn (it freezes the live
 * card of a running worker), so they share this subset of it instead. Keep it
 * in step with beginNewTurn: a step that applies whether or not the worker is
 * live belongs here too. Missing the idle auto-compact step meant a session
 * woken by a message never opened an idle stretch and was never compacted.
 */
import type { DaemonSession } from './types.js';
import { noteReplyCardTurnStarted } from './reply-card-turn-start.js';
import { noteIdleAutoCompactTurnStarted } from './idle-auto-compact.js';

export interface ReforkTurnStart {
  /** The fork was not accepted: drop this turn's idle auto-compact arm, so a
   *  later message-less cold start does not time its boot as this turn. */
  releaseIdleCompactArm(): void;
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
  ds.currentTurnId = turnId;
  // The previous turn's「下一步」row stops being the last card's; otherwise it
  // stays clickable and this turn's own row is refused as an older turn's.
  noteReplyCardTurnStarted(ds, turnId);
  ds.currentImageKey = undefined;
  // This is a botmux turn: the idle edge after it opens a warm stretch. Last,
  // so a failed save cannot skip the steps above.
  if (noteIdleAutoCompactTurnStarted(ds, turnId, now)) persist();
  const arm = ds.idleAutoCompactArm;
  return {
    releaseIdleCompactArm: () => {
      if (arm && ds.idleAutoCompactArm === arm) ds.idleAutoCompactArm = undefined;
    },
  };
}

/**
 * A new session's opening turn, once its fork was accepted. A fresh session
 * has no earlier card, silence marker or image to clear, so only the idle
 * auto-compact registration applies: without it a session that ran a single
 * long turn was never compacted until its second turn.
 */
export function noteOpeningTurnStarted(
  ds: DaemonSession,
  turnId: string,
  persist: () => void,
  now = Date.now(),
): void {
  if (noteIdleAutoCompactTurnStarted(ds, turnId, now)) persist();
}
