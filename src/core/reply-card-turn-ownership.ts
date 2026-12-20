/**
 * Runtime ownership of the session's reply-card turn. This is deliberately
 * separate from ds.currentTurnId: recovery and retry entries can take over the
 * reply card without replacing the daemon's IM message cursor.
 */
import type { DaemonSession } from './types.js';
import { normalizeLastTurn } from './session-task-status.js';
import { isSilentScheduledTurn } from './silent-schedule-turns.js';
import { isTurnBlocked, isTurnDisplacedByInput, revokeScheduledNextStep, turnStartedAt } from './turn-outcome.js';

interface ReplyCardTurnOwner {
  turnId: string;
  epoch: number;
  startedAt: number;
}

const owners = new WeakMap<DaemonSession, ReplyCardTurnOwner>();

// A quiet fire can replace lastTurn. Keep the original reply's boundary:
// a submit between that reply and the first fire still supersedes it.
export function nextStepReplyStartedAt(ds: DaemonSession, reply: string): number | undefined {
  const { silentScheduleNextStep: held, lastTurn } = ds.session;
  const owner = owners.get(ds);
  return (held?.replyTurnId === reply ? held.replyStartedAt : undefined)
    ?? turnStartedAt(ds, reply)
    ?? (lastTurn?.turnId === reply ? lastTurn.startedAt : undefined)
    ?? (owner?.turnId === reply ? owner.startedAt : undefined);
}

export function noteNextStepDirectSubmit(ds: DaemonSession, at?: number): void {
  const reply = ds.session.silentScheduleNextStep?.replyTurnId ?? currentReplyCardTurnId(ds) ?? ds.session.lastTurn?.turnId;
  if (!reply) return;
  // Settlement cannot prove when ownership began. A submit during the
  // reply (including the same millisecond) must still revoke it.
  const startedAt = nextStepReplyStartedAt(ds, reply);
  if (at !== undefined && startedAt !== undefined && at < startedAt) return;
  revokeScheduledNextStep(ds, undefined, reply);
}

export function noteReplyCardTurnOwner(ds: DaemonSession, turnId: string): void {
  if (ds.session.silentScheduleNextStep && ds.session.silentScheduleNextStep.replyTurnId !== turnId) {
    revokeScheduledNextStep(ds);
  }
  const previous = owners.get(ds);
  if (previous?.turnId === turnId) return;
  owners.set(ds, { turnId, epoch: (previous?.epoch ?? 0) + 1, startedAt: Date.now() });
}

/** Fall back to the IM cursor after a restart, before any in-memory turn start. */
export function currentReplyCardTurnId(ds: DaemonSession): string | undefined {
  return owners.get(ds)?.turnId ?? ds.currentTurnId;
}

/** Which completed reply can still accept its signed editable suggestion? */
export function currentNextStepTurnId(ds: DaemonSession): string | undefined {
  const current = currentReplyCardTurnId(ds);
  const last = normalizeLastTurn(ds.session.lastTurn);
  const inputs = [ds.lastCliInputTurnId, ds.session.lastCliInputTurnId];
  const routes = [ds.currentReplyTarget?.turnId, ds.session.currentReplyTarget?.turnId];
  const lineage = [...inputs, ...routes];
  const terminalKnown = ds.lastTurnTerminalTurnId !== undefined || ds.lastTurnTerminalStatus !== undefined;
  const humanActivity = Math.max(ds.lastHumanMessageAt ?? 0, ds.lastDirectTerminalInputAt ?? 0);
  const held = ds.session.silentScheduleNextStep;
  if (held && inputs.includes(held.scheduledTurnId)) {
    if (ds.session.nextStepRevocations?.replyIds.includes(held.replyTurnId)) return;
    // A schedule can overwrite both replay and routing. Never infer a previous
    // owner from silence alone: a newer ordinary input may have intervened.
    if (ds.lastMessageAt !== held.at || humanActivity > held.at || !isSilentScheduledTurn(ds, held.scheduledTurnId)
      || isTurnBlocked(ds, held.replyTurnId) || isTurnBlocked(ds, held.scheduledTurnId)
      || (current !== undefined && current !== held.replyTurnId)
      || lineage.some(id => id !== undefined && id !== held.scheduledTurnId && id !== held.replyTurnId)) return;
    if (terminalKnown && (ds.lastTurnTerminalStatus !== 'completed'
      || (ds.lastTurnTerminalTurnId !== held.replyTurnId && !isSilentScheduledTurn(ds, ds.lastTurnTerminalTurnId)))) return;
    if (last && last.turnId !== held.replyTurnId
      && (last.outcome !== 'no_output' || last.errorCode || !isSilentScheduledTurn(ds, last.turnId))) return;
    return held.replyTurnId;
  }

  const turnId = current ?? last?.turnId;
  if (!turnId || ds.session.nextStepRevocations?.replyIds.includes(turnId) || isTurnDisplacedByInput(ds, turnId)
    || isTurnBlocked(ds, turnId) || lineage.some(id => id !== undefined && id !== turnId)) return;
  // A human input can be admitted before its attachments and CLI payload are ready.
  if (last?.turnId === turnId && humanActivity > last.at) return;
  // Exact input/routing lineage wins over the turn's own slightly later activity stamp.
  if (last?.turnId === turnId && last.startedAt !== undefined && !lineage.includes(turnId)
    && ds.lastMessageAt > Math.max(last.startedAt, last.heldThrough ?? 0)) return;
  if (terminalKnown) {
    if (ds.lastTurnTerminalTurnId !== turnId || ds.lastTurnTerminalStatus !== 'completed') return;
    if (current === turnId) return turnId;
  }
  // After restart a matching late terminal alone cannot prove delivery.
  if (last?.turnId === turnId && last.outcome === 'delivered' && last.startedAt !== undefined) return turnId;
}

export function replyCardTurnOwnership(ds: DaemonSession): { turnId: string | undefined; epoch: number } {
  const owner = owners.get(ds);
  return { turnId: owner?.turnId ?? ds.currentTurnId, epoch: owner?.epoch ?? 0 };
}
