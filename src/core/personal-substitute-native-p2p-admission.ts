import type { Session } from '../types.js';

/** A native admission write covers exact native intake and every personal
 * platform GROUP owner-delivery turn that a later native poller could replay.
 * The route that happened to win first (Bot WS, auto/plugin or native) must not
 * change the durable proof. Callers still pass the option at REAL acceptance. */
export function nativeP2pAdmissionWrite(
  session: Pick<Session, 'replyTargets' | 'nativeGroupSubstitute' | 'chatType'>,
  turnId: string | undefined,
): { nativeP2pAdmission: { messageId: string } } | undefined {
  if (!turnId) return undefined;
  const entry = session.replyTargets?.[turnId];
  const policy = entry?.substituteOwnerPolicy;
  const platformGroup = policy?.personal === true && policy.transport === 'platform'
    && (session.chatType === 'group' || policy.personalBridge?.source?.chatType === 'group');
  return entry?.substituteOwnerDelivery === true
    && (platformGroup || session.nativeGroupSubstitute === true || policy?.transport === 'private-bot'
      || policy?.personalBridge?.source?.nativeP2p === true
      || policy?.personalBridge?.source?.nativeGroup === true)
    ? { nativeP2pAdmission: { messageId: turnId } }
    : undefined;
}
