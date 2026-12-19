import * as sessionStore from '../services/session-store.js';
import type { DaemonSession } from './types.js';

/** Records the person a turn of this session runs as, unless a newer turn won while identity resolution awaited. */
export function noteSessionPrincipal(ds: DaemonSession, openId: string | undefined, stillCurrent?: () => boolean): void {
  if (!openId?.startsWith('ou_') || ds.session.identityPrincipalOpenId === openId || stillCurrent?.() === false) return;
  ds.session.identityPrincipalOpenId = openId;
  sessionStore.updateSession(ds.session);
}
