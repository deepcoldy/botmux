import type { Session } from '../types.js';

/** A native admission write is valid only for the exact turn carrying frozen
 * private-Bot owner-delivery authority. Callers still must explicitly pass the
 * returned option at the REAL acceptance write; this predicate alone is not proof. */
export function nativeP2pAdmissionWrite(
  session: Pick<Session, 'replyTargets'>,
  turnId: string | undefined,
): { nativeP2pAdmission: { messageId: string } } | undefined {
  if (!turnId) return undefined;
  const entry = session.replyTargets?.[turnId];
  return entry?.substituteOwnerDelivery === true
    && entry.substituteOwnerPolicy?.transport === 'private-bot'
    ? { nativeP2pAdmission: { messageId: turnId } }
    : undefined;
}
