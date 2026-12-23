/**
 * Where replies go: the delivery recipient of a task, callback vs proactive replies,
 * and the logical route (session key) of an inbound message.
 *
 * Functions here are WecomBridge methods: they run with `this` bound to the bridge
 * (the class in ../bridge.ts forwards to them), so they share its state and lane.
 */
import { wecomRouteForMessage, isSharedWecomRoute } from '../../config/session-mode.js';
import type { WecomInboundMessage } from '../../protocol/types.js';
import type { Task } from './types.js';
import type { WecomBridge } from '../bridge.js';

/**
 * A task's replies go back to the conversation it came from: the group for a
 * group message, the requester for a private one. A task an earlier version
 * admitted for private delivery (`deliveryPrivate`) is answered the same way.
 */
export function recipient(this: WecomBridge, task: Task): string {
  return task.message.conversationId;
}

export async function replyTask(
  this: WecomBridge,
  task: Task,
  text: string,
  options?: { streamId?: string; finish?: boolean },
): Promise<void> {
  await this.options.transport.reply(task.message, text, options);
}

/**
 * A message of its own to the task's conversation (not on its reply stream).
 * A channel has no conversation-level send: `conversationId` is the channel,
 * and a message there is a reply under the task's post.
 */
export async function sendToTask(this: WecomBridge, task: Task, text: string): Promise<void> {
  if (task.message.replyContext.topic) {
    await this.options.transport.reply(task.message, text);
    return;
  }
  await this.options.transport.send(this.recipient(task), text);
}

export function routeForMessage(this: WecomBridge, message: WecomInboundMessage): string {
  const route = wecomRouteForMessage(message, this.policy());
  // A setting change cannot create a second conversation while its old
  // logical route still owns a turn. Wait for that admitted turn to settle.
  //
  // The carry-over is scoped by container, not by conversation: in a channel
  // (`chatType: 'topic'`) the container is the POST, while `conversationId` is
  // the whole channel — one running post must not swallow a freshly started
  // one, or every second post would be answered with "当前任务仍在处理".
  const sameContainer = (task: Task): boolean => !task.delivered
    && task.message.chatType === message.chatType
    && task.message.conversationId === message.conversationId
    && (message.chatType !== 'topic' || task.message.topicPostId === message.topicPostId);
  const activeTasks = Object.values(this.state.tasks).filter(sameContainer);
  // 频道帖子是多人共享容器（route 不含 userId）：同帖任何未结束任务都代表这个
  // 容器的当前会话，跨用户回复/epoch 切换都应沿用它，不能另开第二个 CLI 会话。
  // 群/私聊仍按「同发送者 → 共享群路由」的既有优先级。
  const active = message.chatType === 'topic'
    ? activeTasks[0]
    : activeTasks.find(task => task.message.userId === message.userId)
      ?? activeTasks.find(task => isSharedWecomRoute(route) || isSharedWecomRoute(task.route));
  return active?.route ?? route;
}
