import type { DaemonSession } from './types.js';
import type { Session } from '../types.js';

type StoredSession = Pick<Session, 'larkAppId' | 'chatType' | 'chatId' | 'status' | 'replyTargets'
  | 'nativeGroupSubstitute' | 'substitutePersonalBridge'>;

type NativeGroupSession = Pick<Session, 'nativeGroupSubstitute' | 'replyTargets'>;

function turnSources(session: Pick<Session, 'replyTargets'>) {
  return Object.values(session.replyTargets ?? {})
    .map(entry => entry.substituteOwnerPolicy?.personalBridge?.source);
}

/** Exact native-group evidence shared by ingress exclusion and gone-chat
 * cleanup. A live opening can carry its evidence before the stored boolean is
 * filled; older/adopted native sessions may have only their admitted turn. */
export function isNativeGroupSubstituteSession(
  session: NativeGroupSession,
  pendingSubstituteTrigger?: DaemonSession['pendingSubstituteTrigger'],
): boolean {
  return session.nativeGroupSubstitute === true
    || pendingSubstituteTrigger?.personalEvidence?.bridge?.nativeGroup === true
    || turnSources(session).some(source => source?.nativeGroup === true);
}

/** Chats the Bot's own outage backfill must leave to the user-token pollers.
 *
 * P2P keeps closed sessions: these are chats between two people that the Bot can
 * never join, and the backfill takes its P2P list from every stored session.
 * Groups do not: the backfill only lists groups the Bot is in, which native
 * polling skips, so a closed native session there would leave the group with no
 * backfill at all. */
export function nativeSubstituteIngressGapChatIds(
  larkAppId: string,
  stored: Iterable<StoredSession>,
): ReadonlySet<string> {
  const native = new Set<string>();
  for (const session of stored) {
    if (session.larkAppId !== larkAppId || !session.chatId.startsWith('oc_')) continue;
    if (session.chatType === 'p2p'
        && (session.substitutePersonalBridge === true
          || turnSources(session).some(source => source?.nativeP2p === true))) {
      native.add(session.chatId);
    } else if (session.chatType === 'group' && session.status !== 'closed'
        && isNativeGroupSubstituteSession(session)) {
      native.add(session.chatId);
    }
  }
  return native;
}
