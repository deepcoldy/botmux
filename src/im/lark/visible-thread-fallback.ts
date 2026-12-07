import type { Session } from '../../types.js';
import { BoundedMap } from '../../utils/bounded-map.js';

/**
 * Bounded per-app mapping from a Lark thread's `root_id` to the most recent
 * bot-visible `message_id` observed inside that same thread.
 *
 * When a thread's root message predates the bot joining the group, Feishu
 * returns `230050` ("The message is invisible to the operator.") for both
 * `im.v1.message.get(root_id)` and `im.v1.message.reply(root_id)`.
 * Replying with `reply_in_thread: true` to any visible message inside the
 * same thread succeeds and stays inside the original thread (`root_id` /
 * `thread_id` unchanged).
 */
const MAX_VISIBLE_THREAD_FALLBACKS = 2000;
const visibleThreadMessageFallback = new BoundedMap<string, string>(MAX_VISIBLE_THREAD_FALLBACKS);

/**
 * Persisted session fields consumed by the seed. Picked from the real
 * {@link Session} shape so a drift in `replyTargets` entry fields fails
 * typecheck instead of silently seeding nothing. Note `replyTargets` is
 * keyed by the inbound turn message_id; the entry value itself carries no
 * message-id field (chat-scope routing metadata only).
 */
export type VisibleThreadSessionSeed = Pick<
  Session,
  'scope' | 'rootMessageId' | 'quoteTargetId' | 'currentReplyTarget' | 'replyTargets'
>;

function visibleThreadKey(larkAppId: string, rootId: string): string {
  return `${larkAppId}\0${rootId}`;
}

export function rememberVisibleThreadMessage(
  larkAppId: string | undefined,
  rootId: string | undefined,
  messageId: string | undefined,
): void {
  if (!larkAppId || !rootId || !messageId) return;
  if (rootId === messageId) return;
  if (!rootId.startsWith('om_') || !messageId.startsWith('om_')) return;
  visibleThreadMessageFallback.set(visibleThreadKey(larkAppId, rootId), messageId);
}

/**
 * Restore per-thread visible fallback anchors from a persisted session record
 * (used on daemon restart and inside short-lived `botmux send` CLI processes).
 * Only registers messages that provably belong to the target thread root so an
 * unrelated explicit `--reply-to` destination can never inherit this session's
 * fallback anchor.
 */
export function seedVisibleThreadMessagesFromSession(
  larkAppId: string | undefined,
  session: VisibleThreadSessionSeed | undefined,
): void {
  if (!larkAppId || !session) return;
  const isThreadScope = session.scope === 'thread';
  if (isThreadScope && session.rootMessageId) {
    if (session.quoteTargetId) {
      rememberVisibleThreadMessage(larkAppId, session.rootMessageId, session.quoteTargetId);
    }
    const current = session.currentReplyTarget;
    if (current?.turnId && (!current.rootMessageId || current.rootMessageId === session.rootMessageId)) {
      rememberVisibleThreadMessage(larkAppId, session.rootMessageId, current.turnId);
    }
  }
  if (session.replyTargets) {
    // The map KEY is the inbound turn's message_id — a bot-visible message in
    // the thread that opened the turn. Two attribution rules:
    //  - Cross-chat follow turns (crossChatOrigin) arrived from the FOLLOWED
    //    group's thread: the key belongs to followedRootMessageId, never to
    //    this source session's root. Attaching it to session.rootMessageId
    //    would redirect a source-root fallback into another group.
    //  - Ordinary entries: chat-scope topic aliases carry their own
    //    rootMessageId; thread-scope entries route off the session root.
    //    Rootless chat-scope entries are plain top-level turns and must not
    //    seed a thread anchor.
    for (const [turnMessageId, entry] of Object.entries(session.replyTargets)) {
      const followedRootId = entry?.crossChatOrigin?.followedRootMessageId;
      if (followedRootId) {
        rememberVisibleThreadMessage(larkAppId, followedRootId, turnMessageId);
        continue;
      }
      const rootId = entry?.rootMessageId ?? (isThreadScope ? session.rootMessageId : undefined);
      if (!rootId) continue;
      rememberVisibleThreadMessage(larkAppId, rootId, turnMessageId);
    }
  }
}

export function getVisibleThreadMessage(
  larkAppId: string | undefined,
  rootId: string | undefined,
): string | undefined {
  if (!larkAppId || !rootId) return undefined;
  return visibleThreadMessageFallback.get(visibleThreadKey(larkAppId, rootId));
}

export function clearVisibleThreadMessages(): void {
  visibleThreadMessageFallback.clear();
}
