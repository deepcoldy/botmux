import { parseEventMessage, stripLeadingMentions, type MessageResource } from '../im/lark/message-parser.js';
import type { CrossChatFollowedThreadMatch } from './cross-chat-thread-binding.js';
import type { TakeoverInput } from './takeover-admission.js';
import type { TakeoverResource } from './takeover-attachments.js';

export interface TakeoverRouting {
  larkAppId: string;
  chatId: string;
  messageId: string;
  anchor: string;
  runtimeRoutingAnchor?: string;
  scope: string;
  crossChatThreadFollowUp?: CrossChatFollowedThreadMatch;
  forwardSeedData?: any;
}

/** Capture the event, not a model-authored summary or current Session prompt.
 * Never serialize RoutingContext: it contains live capabilities and callbacks. */
export function takeoverLarkInput(data: any, ctx: TakeoverRouting, receivedAtMs: number): TakeoverInput {
  const crossChat = ctx.crossChatThreadFollowUp;
  const chatMatches = data?.message?.chat_id === ctx.chatId
    || (crossChat?.sourceChatId === ctx.chatId && crossChat.followedChatId === data?.message?.chat_id);
  if (data?.message?.message_id !== ctx.messageId || !chatMatches
    || typeof data?.sender?.sender_id?.open_id !== 'string') throw new Error('Invalid takeover ingress identity');
  const { resources } = parseEventMessage(data);
  const seed = ctx.forwardSeedData ? parseEventMessage(ctx.forwardSeedData) : undefined;
  const seedResources = (seed?.resources ?? []).map(r => ({ ...r,
    messageId: r.messageId ?? ctx.forwardSeedData.message.message_id }));
  const capturedResources: TakeoverResource[] = [...seedResources, ...resources].map((r: MessageResource) => ({
    type: r.type, key: r.key, name: r.name,
    ...(r.messageId ? { messageId: r.messageId } : {}),
    ...(r.fallbackMessageIds ? { fallbackMessageIds: [...r.fallbackMessageIds] } : {}),
  }));
  // Only the literal message is a query. Forwarded requests or attachments
  // accompanying /status still need durable capture, not a status-only reply.
  let text = '';
  if (!seed && !capturedResources.length && data.message.message_type === 'text') {
    const raw: unknown = JSON.parse(data.message.content).text;
    if (typeof raw === 'string') {
      const mentions = (data.message.mentions ?? []).filter((m: any) => typeof m.key === 'string' && m.key.startsWith('@'));
      text = mentions.length ? stripLeadingMentions(raw, mentions.map((m: any) => ({ name: m.key.slice(1) }))) : raw;
    }
  }
  return {
    appId: ctx.larkAppId,
    sessionKey: JSON.stringify([ctx.scope, ctx.runtimeRoutingAnchor ?? ctx.anchor]),
    messageId: ctx.messageId,
    chatId: ctx.chatId,
    senderId: data.sender.sender_id.open_id,
    replyInThread: ctx.scope === 'thread',
    receivedAtMs,
    text,
    original: {
      message: structuredClone(data.message), sender: structuredClone(data.sender),
      routing: { scope: ctx.scope, anchor: ctx.anchor, runtimeRoutingAnchor: ctx.runtimeRoutingAnchor },
      ...(ctx.forwardSeedData ? { forwardSeed: {
        message: structuredClone(ctx.forwardSeedData.message), sender: structuredClone(ctx.forwardSeedData.sender),
      } } : {}),
    },
    resources: capturedResources,
  };
}
