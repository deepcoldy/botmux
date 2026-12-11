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
import { isSameAntigravityConversation } from './antigravity-transcript.js';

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
