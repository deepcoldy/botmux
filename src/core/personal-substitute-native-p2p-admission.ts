import type { Session } from '../types.js';

/** A native admission write is valid for an exact native intake turn, or for a
 * Bot-WS owner-delivery turn admitted into a durable native-group session. The
 * latter closes the WS → membership change → native replay gap. Callers still
 * must explicitly pass the returned option at the REAL acceptance write. */
export function nativeP2pAdmissionWrite(
  session: Pick<Session, 'replyTargets' | 'nativeGroupSubstitute'>,
  turnId: string | undefined,
): { nativeP2pAdmission: { messageId: string } } | undefined {
  if (!turnId) return undefined;
  const entry = session.replyTargets?.[turnId];
  const policy = entry?.substituteOwnerPolicy;
  return entry?.substituteOwnerDelivery === true
    && (session.nativeGroupSubstitute === true || policy?.transport === 'private-bot'
      || policy?.personalBridge?.source?.nativeP2p === true
      || policy?.personalBridge?.source?.nativeGroup === true)
    ? { nativeP2pAdmission: { messageId: turnId } }
    : undefined;
}
