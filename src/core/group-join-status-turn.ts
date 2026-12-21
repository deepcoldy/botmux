import type { DaemonSession } from './types.js';

/**
 * Whether `turnId` is the daemon-owned first turn of a group-join auto-start
 * that owns a dedicated status card (live in-memory or persisted receipt).
 *
 * Kept in a dependency-free module so lightweight message/CoT modules (and the
 * source-sliced worker-pool test harness) can use it without pulling the card
 * publisher's Lark client / session-store graph.
 */
export function isGroupJoinStatusTurn(
  ds: Pick<DaemonSession, 'session' | 'groupJoinStatusCard' | 'currentTurnId' | 'pendingTurnId' | 'lastTurnTerminalTurnId'>,
  turnId = ds.currentTurnId ?? ds.pendingTurnId ?? ds.lastTurnTerminalTurnId
    ?? ds.groupJoinStatusCard?.turnId ?? ds.session.pendingGroupJoinStatusCard?.turnId,
): boolean {
  return turnId !== undefined
    && (ds.groupJoinStatusCard?.turnId ?? ds.session.pendingGroupJoinStatusCard?.turnId) === turnId;
}
