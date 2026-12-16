import type { WecomInboundMessage } from '../protocol/types.js';

export interface WecomSessionMode {
  p2pMode: 'chat';
  regularGroupReplyMode: 'user' | 'chat';
  regularGroupMentionMode: 'never';
}

export const DEFAULT_WECOM_SESSION_MODE: WecomSessionMode = {
  p2pMode: 'chat',
  regularGroupReplyMode: 'user',
  regularGroupMentionMode: 'never',
};

export function validateWecomSessionMode(raw: unknown): WecomSessionMode {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('wecom_invalid_session_mode');
  }
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => !['p2pMode', 'regularGroupReplyMode', 'regularGroupMentionMode'].includes(key))
    || input.p2pMode !== 'chat'
    || !['user', 'chat'].includes(String(input.regularGroupReplyMode))
    || input.regularGroupMentionMode !== 'never') {
    throw new Error('wecom_invalid_session_mode');
  }
  return {
    p2pMode: 'chat',
    regularGroupReplyMode: input.regularGroupReplyMode as 'user' | 'chat',
    regularGroupMentionMode: 'never',
  };
}

/** Native routing identity, disjoint from Lark app/chat identifiers. Epochs
 * prevent a later mode switch from resurrecting a stale conversation route.
 *
 * 频道（topic）按帖子分会话：`[topic, topicId, postId]`，一个帖子一个任务，
 * 帖子下的回复与 @ 都归入同一个会话。群和私聊维持原有键。 */
export function wecomRouteForMessage(
  message: Pick<WecomInboundMessage, 'chatType' | 'conversationId' | 'userId' | 'topicPostId'>,
  policy: { sessionMode?: WecomSessionMode; sessionModeEpoch?: string },
): string {
  if (message.chatType === 'topic') {
    const route: unknown[] = ['topic', message.conversationId, message.topicPostId ?? ''];
    if (policy.sessionModeEpoch) {
      route.push(policy.sessionModeEpoch);
    }
    return JSON.stringify(route);
  }
  const shared = message.chatType === 'group' && policy.sessionMode?.regularGroupReplyMode === 'chat';
  const route: unknown[] = [message.chatType, message.conversationId, shared ? { scope: 'shared' } : message.userId];
  if (policy.sessionModeEpoch) {
    route.push(policy.sessionModeEpoch);
  }
  return JSON.stringify(route);
}

export function isSharedWecomRoute(route: string): boolean {
  try {
    return JSON.parse(route)?.[2]?.scope === 'shared';
  } catch {
    return false;
  }
}
