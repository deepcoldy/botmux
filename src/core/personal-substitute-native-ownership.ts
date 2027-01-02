import { hasNativeP2pAdmission } from '../services/session-store.js';
import type { DaemonSession } from './types.js';
import type { Session } from '../types.js';

type StoredSession = Pick<Session, 'larkAppId' | 'chatType' | 'chatId' | 'replyTargets' | 'substitutePersonalBridge'>;

type NativeGroupSession = Pick<Session, 'nativeGroupSubstitute' | 'replyTargets'>;

function turnSources(session: Pick<Session, 'replyTargets'>) {
  return Object.values(session.replyTargets ?? {})
    .map(entry => entry.substituteOwnerPolicy?.personalBridge?.source);
}

/** Whether a session belongs to a group its Bot is not in. A live opening can
 * carry its evidence before the stored boolean is filled; older/adopted native
 * sessions may have only their admitted turn. */
export function isNativeGroupSubstituteSession(
  session: NativeGroupSession,
  pendingSubstituteTrigger?: DaemonSession['pendingSubstituteTrigger'],
): boolean {
  return session.nativeGroupSubstitute === true
    || pendingSubstituteTrigger?.personalEvidence?.bridge?.nativeGroup === true
    || turnSources(session).some(source => source?.nativeGroup === true);
}

/** Chats the Bot's own outage backfill must leave to the user-token pollers:
 * the private chats between two people, which the Bot can never join. The
 * backfill takes its P2P list from every stored session, closed ones included.
 *
 * Groups are never left out. The backfill only lists groups the Bot is in, and
 * those are exactly the ones native polling skips, so leaving one out because of
 * an old native session would mean that nobody reads it. What native polling
 * already handled there is recognized message by message. */
export function nativeSubstituteIngressGapChatIds(
  larkAppId: string,
  stored: Iterable<StoredSession>,
): ReadonlySet<string> {
  const native = new Set<string>();
  for (const session of stored) {
    if (session.larkAppId === larkAppId && session.chatType === 'p2p' && session.chatId.startsWith('oc_')
        && (session.substitutePersonalBridge === true
          || turnSources(session).some(source => source?.nativeP2p === true))) native.add(session.chatId);
  }
  return native;
}

/** What the Bot's outage backfill needs to know about native polling. Only
 * messages it took on count as answered: it also reads the ones addressed to the
 * Bot while the Bot is joining a group, and leaves those alone. */
export function nativeSubstituteIngressGapHandlers(larkAppId: string, listSessions: () => Iterable<StoredSession>) {
  return {
    excludedIngressGapChatIds: () => nativeSubstituteIngressGapChatIds(larkAppId, listSessions()),
    isAnsweredByNativeIntake: (chatId: string, messageId: string) => hasNativeP2pAdmission(larkAppId, chatId, messageId),
  };
}
