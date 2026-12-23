/**
 * A new turn takes over the session's last reply card: the previous card's
 * 「下一步」row comes off and its「本轮回顾」panel stops being updated. Every
 * entry point that starts a turn calls this one function, so neither row can
 * be left behind by a path that only remembered the other.
 */
import type { DaemonSession } from './types.js';
import { noteNextStepTurnStarted } from './next-step-suggestion.js';
import { nextStepIo } from './next-step-io.js';
import { noteRecapTurnStarted } from './turn-recap-state.js';
import {
  noteReplyCardTurnOwner,
  replyCardTurnOwnership,
} from './reply-card-turn-ownership.js';

export function noteReplyCardTurnStarted(ds: DaemonSession, turnId: string): void {
  noteReplyCardTurnOwner(ds, turnId);
  noteNextStepTurnStarted(ds, turnId, nextStepIo);
  noteRecapTurnStarted(ds, turnId);
}

export interface RecoveryReplyCardHandoff {
  accepted(): void;
  deferred(): void;
  rejected(): void;
}

/** Durable activation tails do not retain the fork's onAdmission callback. Keep
 * their recovery handoff until promoteQueuedActivationTail actually sends the
 * exact turn; all other deferred admissions still settle through that callback. */
const deferredRecoveryHandoffs = new WeakMap<DaemonSession, Map<string, RecoveryReplyCardHandoff>>();

function forgetDeferredRecoveryHandoff(ds: DaemonSession, turnId: string): void {
  const byTurn = deferredRecoveryHandoffs.get(ds);
  byTurn?.delete(turnId);
  if (byTurn?.size === 0) deferredRecoveryHandoffs.delete(ds);
}

/** Delayed worker admission can arrive after another turn claimed this session. */
export function recoveryReplyCardHandoff(ds: DaemonSession, turnId: string): RecoveryReplyCardHandoff {
  const previousTurnId = ds.currentTurnId;
  const previousOwnershipEpoch = replyCardTurnOwnership(ds).epoch;
  let settled = false;
  const handoff: RecoveryReplyCardHandoff = {
    accepted() {
      if (settled) return;
      settled = true;
      forgetDeferredRecoveryHandoff(ds, turnId);
      const ownership = replyCardTurnOwnership(ds);
      if (ds.session.status === 'active' && ds.activeInteractiveTurn?.turnId === turnId
          && (ds.currentTurnId === previousTurnId || ds.currentTurnId === turnId)
          && (ownership.epoch === previousOwnershipEpoch || ownership.turnId === turnId)) {
        noteReplyCardTurnStarted(ds, turnId);
      }
    },
    deferred() {
      if (settled) return;
      let byTurn = deferredRecoveryHandoffs.get(ds);
      if (!byTurn) deferredRecoveryHandoffs.set(ds, byTurn = new Map());
      byTurn.set(turnId, handoff);
    },
    rejected() {
      if (settled) return;
      settled = true;
      forgetDeferredRecoveryHandoff(ds, turnId);
    },
  };
  return handoff;
}

/** The activation tail's real dispatch boundary, after worker.send succeeds. */
export function acceptQueuedRecoveryReplyCardHandoff(ds: DaemonSession, turnId: string): void {
  deferredRecoveryHandoffs.get(ds)?.get(turnId)?.accepted();
}
