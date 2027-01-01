import type { DaemonSession } from './types.js';
import type { Session } from '../types.js';

type LiveSession = Pick<DaemonSession, 'larkAppId' | 'chatType' | 'chatId' | 'pendingSubstituteTrigger'> & {
  session: Pick<Session, 'sessionId' | 'nativeGroupSubstitute'>;
};
type StoredSession = Pick<Session, 'sessionId' | 'larkAppId' | 'chatType' | 'chatId' | 'status' | 'replyTargets'
  | 'nativeGroupSubstitute' | 'substitutePersonalBridge'>;

function turnSources(session: Pick<Session, 'replyTargets'>) {
  return Object.values(session.replyTargets ?? {})
    .map(entry => entry.substituteOwnerPolicy?.personalBridge?.source);
}

/** Groups where ordinary Botmux work is in progress, so native polling must not
 * read them too. Bot membership is a separate, live exclusion.
 *
 * A closed session owns nothing: its row outlives the Bot's stay in the group,
 * and counting it would keep the group out of native polling forever. */
export function nativeGroupManagedChatIds(
  larkAppId: string,
  live: Iterable<LiveSession>,
  stored: Iterable<StoredSession>,
): ReadonlySet<string> {
  const managed = new Set<string>();
  // A session still opening may be known as native only in memory. That excuses
  // its own stored row, never another session in the same group.
  const nativeSessionIds = new Set<string>();
  for (const ds of live) {
    if (ds.larkAppId !== larkAppId || ds.chatType === 'p2p') continue;
    const pendingNative = ds.pendingSubstituteTrigger?.personalEvidence?.bridge?.nativeGroup === true;
    if (ds.session.nativeGroupSubstitute || pendingNative) nativeSessionIds.add(ds.session.sessionId);
    else managed.add(ds.chatId);
  }
  for (const session of stored) {
    if (session.status === 'closed') continue;
    if ((session.larkAppId && session.larkAppId !== larkAppId) || session.chatType === 'p2p') continue;
    const hasNativeTurn = turnSources(session).some(source => source?.nativeGroup === true);
    if (!session.nativeGroupSubstitute && !hasNativeTurn && !nativeSessionIds.has(session.sessionId)) {
      managed.add(session.chatId);
    }
  }
  return managed;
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
        && (session.nativeGroupSubstitute === true
          || turnSources(session).some(source => source?.nativeGroup === true))) {
      native.add(session.chatId);
    }
  }
  return native;
}
