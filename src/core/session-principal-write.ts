import * as sessionStore from '../services/session-store.js';
import { logger } from '../utils/logger.js';
import type { DaemonSession } from './types.js';

/** Prepared turn results, including "no session principal", kept after the first report: a worker
 *  that takes back a live CLI can name its opening message before the turn still running, and that
 *  message again later. The empty result keeps a callerless turn from being prepared on every
 *  capability rotation. */
const preparedPrincipals = new WeakMap<DaemonSession, Map<string, string | undefined>>();
const MAX_PREPARED_PRINCIPALS = 256;

/** Records the person a turn of this session runs as, unless a newer turn won while identity
 *  resolution awaited. With `turnId`, a turn that has to wait is recorded once the worker reports it. */
export function noteSessionPrincipal(ds: DaemonSession, openId: string | undefined, stillCurrent?: () => boolean, turnId?: string): void {
  if (turnId) {
    let prepared = preparedPrincipals.get(ds);
    if (!prepared) preparedPrincipals.set(ds, prepared = new Map());
    prepared.set(turnId, openId);
    if (prepared.size > MAX_PREPARED_PRINCIPALS) prepared.delete(prepared.keys().next().value!);
  }
  if (!openId?.startsWith('ou_')) return;
  if (ds.session.identityPrincipalOpenId === openId || stillCurrent?.() === false) return;
  ds.session.identityPrincipalOpenId = openId;
  sessionStore.updateSession(ds.session);
}

/** The worker reports which turn its CLI is on, one at a time, so that order decides who came last,
 *  however long preparing each of them took. Returns whether this turn already has a prepared result;
 *  a miss lets a restarted daemon reconstruct it even after another turn published an identity model. */
export function startSessionPrincipal(ds: DaemonSession, turnId: string): boolean {
  const prepared = preparedPrincipals.get(ds);
  if (!prepared?.has(turnId)) return false;
  try { noteSessionPrincipal(ds, prepared.get(turnId)); }
  catch (error) { logger.warn(`[identity] session principal save failed for ${ds.session.sessionId}: ${String(error)}`); }
  return true;
}
