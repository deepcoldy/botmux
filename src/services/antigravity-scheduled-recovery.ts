/**
 * Antigravity native scheduled-turn recovery sidecar.
 *
 * The frontier advances only at a quiet boundary whose scheduled output is
 * already durable (or deliberately silent). Open fires pin their stable
 * fireId/anchor and original wake offset. A successor starts at the earliest
 * such offset, so both an in-flight fire and a fire wholly inside a detach
 * window replay from the same pre-wake frontier. V2 output handoff owns final
 * delivery dedupe; this file never marks a final delivered.
 */
import {
  clearBridgeTurnJournal,
  readBridgeTurnJournal,
  writeBridgeTurnJournal,
  type BridgeTurnJournalEntry,
} from './bridge-turn-journal.js';
import {
  isSameAntigravityConversation,
  type AntigravityTranscriptState,
} from './antigravity-transcript.js';

export type AntigravityScheduledFrontierEntry = BridgeTurnJournalEntry & {
  scheduledFrontier: NonNullable<BridgeTurnJournalEntry['scheduledFrontier']>;
  antigravityCursor: NonNullable<BridgeTurnJournalEntry['antigravityCursor']>;
};
export type AntigravityScheduledFireEntry = BridgeTurnJournalEntry & {
  scheduledFire: NonNullable<BridgeTurnJournalEntry['scheduledFire']>;
};

export interface AntigravityScheduledRecoverySnapshot {
  frontier?: AntigravityScheduledFrontierEntry;
  openFires: AntigravityScheduledFireEntry[];
}

type ScheduledFrontierState = NonNullable<BridgeTurnJournalEntry['scheduledFrontier']>;
type RestoredScheduledDriverState = Pick<AntigravityTranscriptState,
  'activeDaemonTaskIds' | 'scheduleDaemonTaskIds' | 'oneShotScheduleTaskIds'
  | 'oneShotScheduleTimers' | 'ignoredDaemonTaskIds'>;

/** Capture all durable daemon metadata at a quiet frontier. In particular,
 *  `runningStep` and `TimerCondition` are replay semantics, not display data:
 *  dropping them makes a restored timer survive a precondition that already
 *  fired while the worker was detached. */
export function antigravityScheduledFrontierFromState(
  state: AntigravityTranscriptState,
): ScheduledFrontierState {
  const oneShotIds = new Set(state.oneShotScheduleTaskIds ?? []);
  const oneShotScheduleTimers = (state.oneShotScheduleTimers ?? [])
    .filter(timer => oneShotIds.has(timer.taskId))
    .map(timer => ({
      taskId: timer.taskId,
      ...(timer.runningStep !== undefined ? { runningStep: timer.runningStep } : {}),
      ...(timer.timerCondition ? { timerCondition: { ...timer.timerCondition } } : {}),
    }));
  return {
    ...(state.activeDaemonTaskIds?.length ? { activeDaemonTaskIds: [...new Set(state.activeDaemonTaskIds)] } : {}),
    ...(state.scheduleDaemonTaskIds?.length ? { scheduleDaemonTaskIds: [...new Set(state.scheduleDaemonTaskIds)] } : {}),
    ...(oneShotIds.size ? { oneShotScheduleTaskIds: [...oneShotIds] } : {}),
    ...(oneShotScheduleTimers.length ? { oneShotScheduleTimers } : {}),
    ...(state.ignoredDaemonTaskIds?.length ? { ignoredDaemonTaskIds: [...new Set(state.ignoredDaemonTaskIds)] } : {}),
  };
}

/** Restore only the quiet frontier's daemon state; byte/cursor evidence is
 *  assembled separately by the worker. Timer metadata is filtered to live
 *  one-shot IDs so malformed or stale sidecar entries cannot retire cron work. */
export function antigravityStateFromScheduledFrontier(
  frontier: ScheduledFrontierState,
): RestoredScheduledDriverState {
  const oneShotIds = new Set(frontier.oneShotScheduleTaskIds ?? []);
  const oneShotScheduleTimers = [...new Map((frontier.oneShotScheduleTimers ?? [])
    .filter(timer => oneShotIds.has(timer.taskId))
    .map(timer => [timer.taskId, {
      taskId: timer.taskId,
      ...(timer.runningStep !== undefined ? { runningStep: timer.runningStep } : {}),
      ...(timer.timerCondition ? { timerCondition: { ...timer.timerCondition } } : {}),
    }])).values()];
  return {
    ...(frontier.activeDaemonTaskIds?.length ? { activeDaemonTaskIds: [...new Set(frontier.activeDaemonTaskIds)] } : {}),
    ...(frontier.scheduleDaemonTaskIds?.length ? { scheduleDaemonTaskIds: [...new Set(frontier.scheduleDaemonTaskIds)] } : {}),
    ...(oneShotIds.size ? { oneShotScheduleTaskIds: [...oneShotIds] } : {}),
    ...(oneShotScheduleTimers.length ? { oneShotScheduleTimers } : {}),
    ...(frontier.ignoredDaemonTaskIds?.length ? { ignoredDaemonTaskIds: [...new Set(frontier.ignoredDaemonTaskIds)] } : {}),
  };
}

/** Reapply the exact create-time routing captured with an open fire after its
 *  wake is replayed. A natural one-shot wake retires and deletes the task anchor
 *  before its reply is durable, so restoring only the task→anchor sidecar loses
 *  the very anchor that the open-fire entry preserved. */
export function reapplyAntigravityScheduledFireRouting(
  turns: readonly {
    turnId: string;
    isScheduled?: boolean;
    replyAnchorTurnId?: string;
    replyAnchorDispatchAttempt?: number;
    replyContextTurnId?: string;
  }[],
  entries: readonly BridgeTurnJournalEntry[],
): void {
  const scheduledTurns = new Map(turns.filter(turn => turn.isScheduled === true).map(turn => [turn.turnId, turn]));
  for (const entry of entries) {
    const fire = entry.scheduledFire;
    if (!fire || entry.turnId !== `scheduled-${fire.fireId}`) continue;
    const turn = scheduledTurns.get(entry.turnId);
    if (!turn) continue;
    if (fire.replyAnchorTurnId !== undefined) turn.replyAnchorTurnId = fire.replyAnchorTurnId;
    else delete turn.replyAnchorTurnId;
    if (fire.replyAnchorDispatchAttempt !== undefined) turn.replyAnchorDispatchAttempt = fire.replyAnchorDispatchAttempt;
    else delete turn.replyAnchorDispatchAttempt;
    if (fire.replyContextTurnId !== undefined) turn.replyContextTurnId = fire.replyContextTurnId;
    else delete turn.replyContextTurnId;
  }
}

export const ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID = 'scheduled-recovery-frontier';

export function readAntigravityScheduledRecovery(path: string): AntigravityScheduledRecoverySnapshot {
  const entries = readBridgeTurnJournal(path);
  const frontiers = entries.filter((entry): entry is AntigravityScheduledFrontierEntry =>
    entry.turnId === ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID
    && entry.scheduledFrontier !== undefined && entry.antigravityCursor !== undefined);
  if (frontiers.length > 1) throw new Error('scheduled_recovery_frontier_conflict');
  const openFires = entries.filter((entry): entry is AntigravityScheduledFireEntry =>
    entry.scheduledFire !== undefined
    && entry.turnId === `scheduled-${entry.scheduledFire.fireId}`);
  // Unknown ordinary entries cannot belong to this dedicated sidecar. Ignore
  // them rather than feeding them into business-turn recovery.
  return { ...(frontiers[0] ? { frontier: frontiers[0] } : {}), openFires };
}

export function writeAntigravityScheduledRecovery(
  path: string,
  snapshot: AntigravityScheduledRecoverySnapshot,
): void {
  const frontier = snapshot.frontier;
  if (!frontier && snapshot.openFires.length) throw new Error('scheduled_recovery_fire_without_frontier');
  const entries: BridgeTurnJournalEntry[] = [
    ...(frontier ? [frontier] : []),
    ...snapshot.openFires,
  ];
  const previous = readBridgeTurnJournal(path);
  if (JSON.stringify(previous) === JSON.stringify(entries)) return;
  writeBridgeTurnJournal(path, entries);
}

export function clearAntigravityScheduledRecovery(path: string): void {
  clearBridgeTurnJournal(path);
}

/** Only a cursor-complete entry from the same native conversation may set a
 *  recovery frontier. A missing frontier cannot be reconstructed from an open
 *  fire without risking a post-wake cursor that filters the wake itself. */
export function antigravityScheduledRecoveryEntries(
  snapshot: AntigravityScheduledRecoverySnapshot,
  rolloutPath: string,
): Array<AntigravityScheduledFrontierEntry | AntigravityScheduledFireEntry> {
  const frontier = snapshot.frontier;
  if (!frontier || frontier.antigravityCursor.transcriptCursorComplete !== true
    || !Number.isSafeInteger(frontier.offsetAtMark) || frontier.offsetAtMark < 0
    || !Number.isFinite(frontier.markTimeMs)) return [];
  const cursorPath = frontier.antigravityCursor.transcriptPath;
  if (!isSameAntigravityConversation(cursorPath, rolloutPath)
    || !isSameAntigravityConversation(frontier.jsonlPath, rolloutPath)) return [];
  return [frontier, ...snapshot.openFires.filter(fire =>
    Number.isSafeInteger(fire.offsetAtMark) && fire.offsetAtMark >= 0
    && Number.isFinite(fire.markTimeMs)
    && isSameAntigravityConversation(fire.jsonlPath, rolloutPath)
    && (fire.antigravityCursor === undefined
      || isSameAntigravityConversation(fire.antigravityCursor.transcriptPath, rolloutPath))
  )];
}
