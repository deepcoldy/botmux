import { compatibleAuthorityPrincipal } from './active-turn-authority.js';
import { replyTargetKey, type SessionReplyTarget } from './reply-target.js';
import type { AncestorSessionContext, QueuedTypeAheadTurn } from './session-marker.js';

/** Reply addressing only. Never use this selection as execution/actor authority. */
export function selectReplyMessageId(
  session: { sessionId: string; turnReplyContexts?: Record<string, { target?: unknown }> },
  executionTurnId: string | undefined,
  marker: AncestorSessionContext | null | undefined,
  explicitMessageId?: string,
): string | undefined {
  if (explicitMessageId !== undefined) {
    if (!explicitMessageId.startsWith('om_') || !parseReplyMessageTarget(session.turnReplyContexts?.[explicitMessageId]?.target)) {
      throw new Error('--reply-to requires a retained incoming message from this session');
    }
    return explicitMessageId;
  }
  if (marker?.sessionId === session.sessionId && marker.turnId === executionTurnId) {
    const consumed = marker.queuedTurns?.filter(turn =>
      turn.inputConsumed === true
      && (turn.absorbedIntoTurnId === undefined
        || (turn.absorbedIntoTurnId === executionTurnId
          && turn.absorbedIntoDispatchAttempt === marker.dispatchAttempt)))
      .at(-1);
    if (consumed && parseReplyMessageTarget(session.turnReplyContexts?.[consumed.turnId]?.target)) return consumed.turnId;
    const settled = marker.settledAbsorbedTurns
      ?.filter(turn => turn.hostTurnId === executionTurnId && turn.hostDispatchAttempt === marker.dispatchAttempt)
      .at(-1);
    if (settled && parseReplyMessageTarget(session.turnReplyContexts?.[settled.turnId]?.target)) return settled.turnId;
  }
  return executionTurnId;
}

export interface AbsorbedTurnSettlementContext {
  session: {
    sessionId: string;
    scope?: 'chat' | 'thread';
    turnReplyContexts?: Record<string, {
      target?: unknown;
      replyTargetSenderOpenId?: string;
      crossChatOrigin?: InboundMessageLocation['crossChatOrigin'];
    }>;
    replyTargets?: Record<string, {
      senderOpenId?: string;
      crossChatOrigin?: InboundMessageLocation['crossChatOrigin'];
    }>;
  };
  originSessionId: string | undefined;
  originDispatchAttempt: number | undefined;
  /** Absorbed turn IDs already observed on the PID marker BEFORE this send
   *  invoked Lark HTTP. Prevents a TOCTOU swallow of messages absorbed while
   *  the final send was in flight. */
  preSendAbsorbedTurnIds: ReadonlySet<string>;
  actualDeliveredTarget: SessionReplyTarget | undefined;
  privateReply: boolean;
  replyTargetSenderOpenId: string | undefined;
  explicitReplyTo: string | undefined;
  routingOverride: boolean;
  excludedSendKind: boolean;
  crossPrincipalInterruption: boolean;
}

/** Fail-closed send/session gate for settling a Claude mid-turn absorbed
 *  queued turn alongside its host turn's final send. Relies purely on
 *  structural transcript/destination/principal evidence (never message content). */
export function buildAbsorbedTurnSettlementGate(
  ctx: AbsorbedTurnSettlementContext,
): (turn: QueuedTypeAheadTurn, marker: AncestorSessionContext) => boolean {
  const sendEligible = ctx.originSessionId === ctx.session.sessionId
    && ctx.originDispatchAttempt === undefined
    && !ctx.routingOverride
    && !ctx.excludedSendKind
    && ctx.preSendAbsorbedTurnIds.size > 0;
  return (turn, marker) => {
    if (!sendEligible) return false;
    if (!ctx.preSendAbsorbedTurnIds.has(turn.turnId)) return false;
    if (ctx.explicitReplyTo !== undefined && turn.turnId !== ctx.explicitReplyTo) return false;
    const turnCtx = ctx.session.turnReplyContexts?.[turn.turnId];
    const turnTarget = ctx.session.replyTargets?.[turn.turnId];
    if (turnCtx?.crossChatOrigin || turnTarget?.crossChatOrigin) return false;
    if (ctx.privateReply) {
      const bSender = turnTarget?.senderOpenId
        ?? turnCtx?.replyTargetSenderOpenId
        ?? turn.trustedCaller?.requestUserOpenId;
      if (!bSender || !ctx.replyTargetSenderOpenId || bSender !== ctx.replyTargetSenderOpenId) {
        return false;
      }
    }
    if (ctx.session.scope !== 'thread') {
      const bTarget = parseReplyMessageTarget(turnCtx?.target);
      if (!ctx.actualDeliveredTarget || !bTarget) return false;
      if (replyTargetKey(bTarget) !== replyTargetKey(ctx.actualDeliveredTarget)) return false;
    }
    if (ctx.crossPrincipalInterruption
      && !compatibleAuthorityPrincipal(marker.trustedCaller, turn.trustedCaller)) {
      return false;
    }
    return true;
  };
}

/** Preserve completion guidance when a worker recovered a final-marker crash
 *  window and conservatively promoted a snapshotted absorbed turn before the
 *  original sender resumed. The fresh marker must prove that exact promotion;
 *  an unrelated active turn never inherits the steer instruction. */
export function resolvePromotedAbsorbedTurnForCompletion(
  advance: { advanced: boolean; turnId?: string },
  preSendAbsorbedTurnIds: ReadonlySet<string>,
  freshMarker: Pick<AncestorSessionContext, 'turnId' | 'steerPromotedTurn'> | null | undefined,
): string | undefined {
  if (advance.advanced) return advance.turnId;
  const turnId = advance.turnId;
  if (!turnId || !preSendAbsorbedTurnIds.has(turnId)) return undefined;
  return freshMarker?.turnId === turnId && freshMarker.steerPromotedTurn === true
    ? turnId
    : undefined;
}

export interface InboundMessageLocation {
  messageId?: string;
  /** Botmux's dispatch anchor, when distinct from the original message ID. */
  dispatchTurnId?: string;
  rootMessageId?: string;
  /** When the message arrived from a cross-chat followed thread in another group. */
  crossChatOrigin?: {
    sourceChatId: string;
    followedChatId: string;
    followedRootMessageId: string;
  };
}

export function crossChatOriginForSend(input: {
  replyContext?: { crossChatOrigin?: InboundMessageLocation['crossChatOrigin'] };
  replyTarget?: { crossChatOrigin?: InboundMessageLocation['crossChatOrigin'] };
  frozenTurnDispatch?: { crossChatOrigin?: InboundMessageLocation['crossChatOrigin'] };
}): InboundMessageLocation['crossChatOrigin'] | undefined {
  return input.replyContext?.crossChatOrigin
    ?? input.replyTarget?.crossChatOrigin
    ?? input.frozenTurnDispatch?.crossChatOrigin;
}

/** A followed-chat sender is never the origin session's implicit addressee.
 * Only an explicit send back into the followed chat may retain that sender. */
export function crossChatSenderForSend(input: {
  crossChatOrigin?: InboundMessageLocation['crossChatOrigin'];
  sendingToOriginSessionChat: boolean;
  frozenTurnSender?: string;
  perTurnSender?: string;
  legacySender?: string;
  originQuoteSender?: string;
  originLastCaller?: string;
  originOwner?: string;
}): string | undefined {
  if (!input.crossChatOrigin || !input.sendingToOriginSessionChat) {
    return input.frozenTurnSender ?? input.perTurnSender ?? input.legacySender;
  }
  return input.originQuoteSender ?? input.originLastCaller ?? input.originOwner;
}

export function renderCrossChatReplyHint(cross: NonNullable<InboundMessageLocation['crossChatOrigin']>): string {
  const escape = (value: string) => value.replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[c]!);
  const followedChatId = escape(cross.followedChatId);
  const rootId = escape(cross.followedRootMessageId);
  const sourceChatId = escape(cross.sourceChatId);
  if (cross.followedChatId === cross.sourceChatId) {
    return `<cross_chat_reply_hint chat_id="${followedChatId}" root_message_id="${rootId}" default_reply_chat_id="${sourceChatId}">`
      + `本条消息来自同群（${followedChatId}）的另一话题（${rootId}），是对本会话此前追踪发送消息的回复。`
      + `本轮发送须显式指定目标（裸执行 \`botmux send\` 会被拦截）：`
      + `回复这条消息可用 \`botmux send --reply-origin\`（等价于 \`botmux send --into ${rootId} --mention-back\`），会 @ 本轮发消息的人；只发进度且无需提醒时，加 \`--no-mention\`。`
      + `若要发回原会话话题，请显式加 \`--to-session\`。`
      + `</cross_chat_reply_hint>`;
  }
  return `<cross_chat_reply_hint chat_id="${followedChatId}" root_message_id="${rootId}" default_reply_chat_id="${sourceChatId}">`
    + `本条消息来自跨群（${followedChatId}）的话题（${rootId}），是对本会话此前跨群发送消息的回复。`
    + `本轮发送须显式指定目标（裸执行 \`botmux send\` 会被拦截）：`
    + `回复这条消息可用 \`botmux send --reply-origin\`（等价于 \`botmux send --chat-id ${followedChatId} --into ${rootId} --mention-back\`），会 @ 本轮发消息的人；只发进度且无需提醒时，加 \`--no-mention\`。`
    + `若要发回主会话群（${sourceChatId}），请显式加 \`--to-session\`。`
    + `</cross_chat_reply_hint>`;
}

/** Where an inbound turn sits in Lark, for `<message_location>`.
 *
 *  The message's own topic (`threadReply`, from `larkThreadReply` — the same
 *  rule routing and cross-chat follow use) always wins. A message without one
 *  is on the main timeline even when Lark gave it a root_id (a quote reply);
 *  it is only labelled as a topic message when it opens a native topic itself
 *  (thread_id without root_id) or when the receiving thread-scope session
 *  replies under its own topic root. A cross-chat follow-up is admitted only
 *  for real topic replies, so its followed root is just a fallback. */
export function buildInboundMessageLocation(input: {
  messageId?: string;
  dispatchTurnId?: string;
  threadReply?: { rootMessageId: string };
  /** The message carries thread_id but no root_id: it is a native topic root. */
  opensTopic?: boolean;
  /** Topic root a thread-scope receiving session replies under. */
  sessionTopicRootId?: string;
  crossChatOrigin?: InboundMessageLocation['crossChatOrigin'];
}): InboundMessageLocation {
  const rootMessageId = input.threadReply?.rootMessageId
    ?? input.crossChatOrigin?.followedRootMessageId
    ?? (input.opensTopic ? input.messageId : undefined)
    ?? input.sessionTopicRootId;
  return {
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(input.dispatchTurnId ? { dispatchTurnId: input.dispatchTurnId } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(input.crossChatOrigin ? { crossChatOrigin: input.crossChatOrigin } : {}),
  };
}

/** Host-authored metadata; kept outside the user's message in both input modes. */
export function renderInboundMessageLocation(location: InboundMessageLocation | undefined): string {
  if (!location) return '';
  const escape = (value: string) => value.replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[c]!);
  const cross = location.crossChatOrigin;
  // placement follows the location's topic root alone, for same-chat and
  // cross-chat turns alike.
  const rootId = location.rootMessageId;
  const attrs = (location.messageId ? ` message_id="${escape(location.messageId)}"` : '')
    + (location.messageId && location.dispatchTurnId && location.dispatchTurnId !== location.messageId
      ? ` dispatch_turn_id="${escape(location.dispatchTurnId)}"` : '')
    + ` placement="${rootId ? 'thread' : 'chat'}"`
    + (cross ? ` chat_id="${escape(cross.followedChatId)}"` : '')
    + (rootId ? ` root_message_id="${escape(rootId)}"` : '')
    + (cross ? ` default_reply_chat_id="${escape(cross.sourceChatId)}"` : '');
  const tag = `<message_location${attrs} />`;
  return cross ? `${tag}\n${renderCrossChatReplyHint(cross)}` : tag;
}

export function parseReplyMessageTarget(value: unknown): SessionReplyTarget | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const target = value as { mode?: unknown; chatId?: unknown; rootMessageId?: unknown };
  if (target.mode === 'plain' && typeof target.chatId === 'string' && target.chatId) {
    return { mode: 'plain', chatId: target.chatId };
  }
  if ((target.mode === 'thread' || target.mode === 'quote')
    && typeof target.rootMessageId === 'string' && target.rootMessageId.startsWith('om_')) {
    return { mode: target.mode, rootMessageId: target.rootMessageId };
  }
  return undefined;
}
