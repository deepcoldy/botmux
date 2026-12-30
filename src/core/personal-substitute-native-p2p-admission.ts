import type { Session } from '../types.js';

/** A native admission write is valid only for the exact turn carrying frozen
 * native-P2P intake evidence. Its owner delivery may be private-Bot or platform;
 * callers still must explicitly pass the returned option at the REAL acceptance
 * write, because this predicate alone is not proof of admission. */
export function nativeP2pAdmissionWrite(
  session: Pick<Session, 'replyTargets'>,
  turnId: string | undefined,
): { nativeP2pAdmission: { messageId: string } } | undefined {
  if (!turnId) return undefined;
  const entry = session.replyTargets?.[turnId];
  const policy = entry?.substituteOwnerPolicy;
  return entry?.substituteOwnerDelivery === true
    && (policy?.transport === 'private-bot' || policy?.personalBridge?.source?.nativeP2p === true
      || policy?.personalBridge?.source?.nativeGroup === true)
    ? { nativeP2pAdmission: { messageId: turnId } }
    : undefined;
}
