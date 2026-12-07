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

export interface VisibleThreadSessionSeed {
  scope?: string;
  rootMessageId?: string;
  quoteTargetId?: string;
  currentReplyTarget?: { rootMessageId?: string; turnId?: string };
  replyTargets?: Record<string, {
    rootMessageId?: string;
    turnId?: string;
    sourceMessageId?: string;
    inThread?: boolean;
  }>;
}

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
    for (const entry of Object.values(session.replyTargets)) {
      const rootId = entry.rootMessageId ?? (isThreadScope ? session.rootMessageId : undefined);
      if (!rootId) continue;
      if (entry.inThread === true || (isThreadScope && rootId === session.rootMessageId)) {
        rememberVisibleThreadMessage(larkAppId, rootId, entry.sourceMessageId ?? entry.turnId);
      }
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
