import type { DaemonSession } from './types.js';

/** A live deadline is a lifecycle hold, not an authorization decision. Expired
 * holds deliberately stop blocking reclamation and automatic settlement. */
export function authorizationContinuationHolds(
  ds: Pick<DaemonSession, 'authorizationContinuationUntil' | 'authorizationIngressContinuationUntil'>,
  now = Date.now(),
): boolean {
  return (ds.authorizationContinuationUntil !== undefined && ds.authorizationContinuationUntil > now)
    || (ds.authorizationIngressContinuationUntil !== undefined && ds.authorizationIngressContinuationUntil > now);
}
