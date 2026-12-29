/** Best-effort scratch reclamation for a session already durably closed. */
import { config } from '../config.js';
import { getSessionFresh, readSessionRowCopiesAcrossStores } from '../services/session-store.js';
import { findActiveBySessionId, retiringWorkersForSession } from './worker-pool.js';
import { cleanupSessionTempDir } from './session-temp.js';
import { removeSessionMcpGatewayDir } from './plugins/mcp/socket-dir.js';

/**
 * Clean a closed session without closing or otherwise mutating its lifecycle.
 * Returns false when an active/resumed session, any retiring worker, a duplicate
 * cross-Bot identity, an unreadable peer store, or the latest durable row proves
 * that cleanup is not currently safe. Scratch/Gateway paths predate app scoping,
 * so even a same-id ACTIVE row in an unrelated chat must retain every path.
 *
 * Callers normally hold the owning Bot's mutation gate. The predicate is still
 * repeated inside every scratch path's claim lock and synchronously before the
 * Gateway removal: a close ACK alone is not proof that no replacement owns the
 * session's scratch by the time asynchronous fan-out reaches a later root.
 */
export async function cleanupClosedSessionTemp(
  sessionId: string,
  dataDir: string = config.session.dataDir,
): Promise<boolean> {
  const closedOwner = () => {
    if (findActiveBySessionId(sessionId)) return undefined;
    if (retiringWorkersForSession(sessionId).length > 0) return undefined;
    // The path identity is only (dataDir, sessionId), not (appId, sessionId).
    // Never let this daemon delete another Bot's same-id active generation;
    // an unreadable peer store is likewise not proof of unique ownership.
    const copies = readSessionRowCopiesAcrossStores(sessionId, dataDir);
    if (copies.unreadableStores > 0 || copies.matches.length !== 1) return undefined;
    const row = getSessionFresh(sessionId);
    return row?.status === 'closed' ? row : undefined;
  };
  const initial = closedOwner();
  if (!initial) return false;
  await cleanupSessionTempDir(dataDir, sessionId, initial.sessionTmpRoot, {
    beforeRetire: () => closedOwner() !== undefined,
  });
  if (!closedOwner()) return false;
  removeSessionMcpGatewayDir(sessionId, dataDir);
  return true;
}
