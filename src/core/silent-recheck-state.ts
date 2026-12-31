// Durable silent-turn recheck state and final-delivery evidence. Kept separate
// from the orchestration module so worker-pool can settle replayed terminals
// without importing another state machine.
import { config } from '../config.js';
import * as sessionStore from '../services/session-store.js';
import { ProtectedResultStore } from '../services/protected-result-store.js';
import { TurnSendLedger } from '../services/turn-send-ledger.js';
import { logger } from '../utils/logger.js';
import type { DaemonSession } from './types.js';

const RECHECK_TURN_PREFIX = 'bmx-silent-recheck:';
const SILENT_RECHECK_TURNS_MAX = 64;

export type SilentRecheckTurnState = 'pending' | 'silent' | 'answered' | 'failed' | 'cancelled';

export function silentRecheckTurnId(turnId: string): string {
  return `${RECHECK_TURN_PREFIX}${turnId}`;
}

function writeState(ds: DaemonSession, recheckTurnId: string, sourceTurnId: string, state: SilentRecheckTurnState): void {
  const previous = ds.session.silentRecheckTurns?.[recheckTurnId];
  if (previous?.state === state && previous.sourceTurnId === sourceTurnId) return;
  const entries = Object.entries({
    ...ds.session.silentRecheckTurns,
    [recheckTurnId]: { sourceTurnId, state, at: Date.now() },
  });
  entries.sort(([, left], [, right]) => left.at - right.at);
  ds.session.silentRecheckTurns = Object.fromEntries(entries.slice(-SILENT_RECHECK_TURNS_MAX));
  try { sessionStore.updateSession(ds.session); }
  catch (error) {
    logger.warn(`[silent-recheck] Could not persist ${recheckTurnId.substring(0, 32)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Accepted or commit-unknown work is unresolved until its own terminal. */
export function markSilentRecheckPending(ds: DaemonSession, recheckTurnId: string, sourceTurnId: string): void {
  writeState(ds, recheckTurnId, sourceTurnId, 'pending');
}

/** No-op when there is no accepted attempt. An unresolved provider effect keeps pending. */
export function settleSilentRecheck(ds: DaemonSession, recheckTurnId: string, state: SilentRecheckTurnState): void {
  if (!ds.session.silentRecheckTurns?.[recheckTurnId]) return;
  writeState(ds, recheckTurnId, ds.session.silentRecheckTurns[recheckTurnId]!.sourceTurnId, state);
}

/** A missing state on an old row means only that the recheck existed, not that it settled. */
export function silentRecheckSourceState(ds: DaemonSession, sourceTurnId: string): SilentRecheckTurnState | undefined {
  const recheckTurnId = silentRecheckTurnId(sourceTurnId);
  return ds.session.silentRecheckTurns?.[recheckTurnId]?.state
    ?? (ds.session.turnReplyContexts?.[recheckTurnId] ? 'pending' : undefined);
}

/** Provider acceptance is unknown, or the evidence itself cannot safely be read. */
export function unresolvedFinalDeliveryEvidence(ds: DaemonSession, turnId: string): boolean {
  try {
    const record = new TurnSendLedger(config.session.dataDir).read({
      larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId,
    });
    if (record?.publication || record?.nonIdempotentSequence) return true;
  } catch { return true; }
  try {
    if (new ProtectedResultStore(config.session.dataDir)
      .hasUncertainFinal(ds.larkAppId, ds.session.sessionId, turnId)) return true;
  } catch { return true; }
  return false;
}

/** A visible answer, or an unresolved provider effect that may already be one. */
export function finalDeliveryEvidence(ds: DaemonSession, turnId: string): boolean {
  if (ds.turnTerminalCarriers?.has(turnId)) return true;
  try {
    const record = new TurnSendLedger(config.session.dataDir).read({
      larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId,
    });
    if (record?.final) return true;
  } catch { return true; }
  return unresolvedFinalDeliveryEvidence(ds, turnId);
}
