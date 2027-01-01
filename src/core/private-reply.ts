import type { Session } from '../types.js';
import { replyMessage, sendUserMessage } from '../im/lark/client.js';
import { isLarkOutboundCancelledError, isLarkTransportDisabledError } from '../im/lark/outbound-cancel.js';
import { readRoleReplyPrivately, readRolePrivateReplyNotice } from './role-resolver.js';
import { pickTurnReplyTarget } from './reply-target.js';
import { classifyStreamingCardPostError } from './streaming-card-post-slot.js';
import { logger } from '../utils/logger.js';
import type { TurnSendKind } from '../services/turn-send-ledger.js';
import { scheduledResultDeliveryForTurn, sendScheduledResult } from './schedule-result-delivery.js';
import { replyFooterShortSessionId, stripReplyFooterSessionName } from '../services/reply-card-render.js';

// Reuse the group session and its existing per-turn sender record.
type ReplySession = Pick<Session, 'sessionId' | 'larkAppId' | 'chatId' | 'chatType' | 'scope'
  | 'rootMessageId' | 'replyTargets' | 'currentReplyTarget' | 'quoteTargetId'
  | 'quoteTargetSenderOpenId' | 'quoteTargetSenderIsBot' | 'scheduledRun' | 'scheduledRuns' | 'scheduledResultRouting'> & {
  turnReplyContexts?: Record<string, { replyTargetSenderIsBot?: boolean }>;
};

export function privateReplyEnabled(s: Pick<ReplySession, 'larkAppId' | 'chatId' | 'chatType' | 'scope'>
  & Partial<Pick<ReplySession, 'sessionId' | 'scheduledRun' | 'scheduledRuns' | 'scheduledResultRouting'>>, turnId?: string): boolean {
  if (scheduledResultDeliveryForTurn(s as ReplySession, turnId)) return true;
  return s.chatType === 'group' && s.scope !== 'chat' && !!s.larkAppId
    && readRoleReplyPrivately(s.larkAppId, s.chatId);
}

/** Undefined resumes the existing group reply path, including when private delivery fails. */
export async function sendPrivateReply(
  s: ReplySession, turnId: string | undefined, content: string, msgType = 'text', uuid?: string,
  options?: { senderOpenId?: string; senderIsBot?: boolean; failClosed?: boolean;
    beforeWrite?: () => void | Promise<void>; onPossibleCommit?: () => void; responseKind?: TurnSendKind },
): Promise<string | undefined> {
  // 出口兜底：这里只往定时结果目标或提问人私聊发，卡片页脚的会话名换回短 ID。
  content = msgType === 'interactive' ? stripReplyFooterSessionName(content, replyFooterShortSessionId(s.sessionId)) : content;
  const scheduled = await sendScheduledResult(s, turnId, content, msgType, uuid,
    options?.beforeWrite, options?.responseKind ?? 'final');
  if (scheduled !== undefined) return scheduled;
  if (!privateReplyEnabled(s) || !turnId) return undefined;
  const sender = options?.senderOpenId ?? pickTurnReplyTarget(s, turnId)?.senderOpenId;
  const senderIsBot = options?.senderIsBot ?? s.turnReplyContexts?.[turnId]?.replyTargetSenderIsBot
    ?? (s.quoteTargetId === turnId && s.quoteTargetSenderIsBot);
  if (!sender?.startsWith('ou_') || senderIsBot) return undefined;
  let messageId: string;
  try {
    const args = [s.larkAppId!, sender, content, msgType, uuid] as const;
    const dmOptions = options?.beforeWrite || options?.onPossibleCommit
      ? {
          ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
          ...(options.onPossibleCommit ? { onPossibleCommit: options.onPossibleCommit } : {}),
        }
      : undefined;
    messageId = dmOptions
      ? await sendUserMessage(...args, undefined, dmOptions)
      : await sendUserMessage(...args);
  } catch (err) {
    if (isLarkOutboundCancelledError(err) || isLarkTransportDisabledError(err)) throw err;
    // When the caller passed an explicit idempotency UUID and DM delivery ended
    // in a commit-unknown error (e.g. HTTP 500 code=2200 or timeout), never fall
    // open to the public group — the DM may already have landed under that UUID.
    if (options?.failClosed || (uuid && classifyStreamingCardPostError(err).mayHaveCommitted)) throw err;
    logger.warn(`[private-reply] delivery failed for turn ${turnId}; using group reply: ${String(err)}`);
    return undefined;
  }
  const notice = readRolePrivateReplyNotice(s.larkAppId!, s.chatId);
  if (notice) {
    try {
      // A notice failure must not retry or publicly resend an already delivered answer.
      await replyMessage(s.larkAppId!, s.rootMessageId, notice, 'text', true,
        undefined, undefined, { suppressHook: true,
          ...(options?.beforeWrite ? { beforeWrite: options.beforeWrite } : {}) });
    } catch (err) {
      logger.warn(`[private-reply] notice failed after delivery ${messageId}: ${String(err)}`);
    }
  }
  return messageId;
}
