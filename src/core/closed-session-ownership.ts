/** Shared ownership proof for paths keyed only by (dataDir, sessionId). */
import type { Session } from '../types.js';
import { getSessionFresh, readSessionRowCopiesAcrossStores } from '../services/session-store.js';

/** Return the unique durable row only when this daemon owns a closed identity.
 * A same-id row in any other Bot store, an unreadable peer, or a fresh active
 * own row all fail closed: scratch and Gateway paths predate app scoping. */
export function readUniqueClosedSessionRow(sessionId: string, dataDir: string): Session | undefined {
  const copies = readSessionRowCopiesAcrossStores(sessionId, dataDir);
  if (copies.unreadableStores > 0 || copies.matches.length !== 1) return undefined;
  const row = getSessionFresh(sessionId);
  return row?.status === 'closed' ? row : undefined;
}
