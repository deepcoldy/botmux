/**
 * Access decisions: per-message capability, whether an admitted task may still run,
 * user allow checks, task revocation, and the Dashboard terminal-link authorisation.
 *
 * Functions here are WecomBridge methods: they run with `this` bound to the bridge
 * (the class in ../bridge.ts forwards to them), so they share its state and lane.
 */
import { createHash } from 'node:crypto';
import { nativePolicyRevision, nativeCapability, nativeTaskAllowed } from '../native-core.js';
import type { WecomInboundMessage } from '../../protocol/types.js';
import type { WecomTerminalAuthorization } from '../../contract/gateway-control.js';
import type { Task } from './types.js';
import type { WecomBridge } from '../bridge.js';

export function terminalAuthorization(
  this: WecomBridge,
  input: {
    identity: { provider: string; connectionId: string; botId: string; userId: string };
    sessionId: string;
    triggerId: string;
    permission: 'read' | 'write';
  },
): WecomTerminalAuthorization {
  const actor = input.identity;
  const p = this.policy();
  // 多 turn 并存于同一 session（连续消息/steer）时，必须按 session+triggerId
  // 精确定位被授权的那一轮；不能取最后一个任务再比较 trigger，否则较早 turn 的
  // 终端链接授权会错误地落到 t2 上。
  const task = Object.values(this.state.tasks)
    .find(t => t.sessionId === input.sessionId && t.triggerId === input.triggerId);
  const exact = actor.provider === 'wecom'
    && actor.connectionId === (this.options.connectionId ?? this.options.botId)
    && actor.botId === this.options.botId
    && !!task
    && task.triggerId === input.triggerId
    && !task.revoked
    && !task.stopRequested
    && this.state.routes[task.route] === input.sessionId
    && !this.state.sessionLocks?.[input.sessionId]
    && this.taskAllowed(task);
  // A group may talk to the bot, but this link does not prove group membership
  // and can expose the whole terminal. Require the clicker's own access.
  const capability = task
    ? nativeCapability(this.state.native!, p, { ...task.message, userId: actor.userId }, Date.now(), false, 'individual')
    : 'denied';
  const allowed = exact
    && capability !== 'denied'
    && (input.permission === 'read'
      ? !p.hiddenStreamingCardButtons?.includes('terminal')
      : capability === 'operate'
        && p.writableTerminalLinkInCard === true
        && !p.hiddenStreamingCardButtons?.includes('writeLink'));
  return {
    allowed,
    epoch: createHash('sha256')
      .update(JSON.stringify([
        this.state.native!.epoch,
        nativePolicyRevision(p),
        task?.triggerId,
        task?.revoked,
        task?.stopRequested,
        p.writableTerminalLinkInCard,
        p.hiddenStreamingCardButtons,
      ]))
      .digest('hex'),
  };
}

export function capability(
  this: WecomBridge,
  message: Pick<WecomInboundMessage, 'userId' | 'chatType' | 'conversationId'>,
  quota = true,
) {
  try {
    return nativeCapability(this.state.native!, this.policy(), message, Date.now(), quota);
  } catch {
    return 'denied' as const;
  }
}

export function taskAllowed(this: WecomBridge, task: Task): boolean {
  try {
    return nativeTaskAllowed(this.state.native!, this.policy(), task.message, task.streamId, Date.now());
  } catch {
    return false;
  }
}

export function allowed(this: WecomBridge, userId: string, chat?: WecomInboundMessage): boolean {
  // A removed or unreadable policy fails closed even during an awaited poll.
  try {
    const policy = this.policy();
    return !policy.blockedUsers?.includes(userId)
      && (policy.allowedUsers.includes(userId)
        || Object.values(this.state.tasks).some(task => task.message.userId === userId
          // An active task elsewhere cannot authorise reminders for a closed group.
          && (!chat || (task.message.chatType === chat.chatType && task.message.conversationId === chat.conversationId))
          && nativeTaskAllowed(this.state.native!, policy, task.message, task.streamId, Date.now())));
  } catch {
    return false;
  }
}

export function revoke(this: WecomBridge, task: Task): void {
  task.revoked = true;
  task.delivered = true;
  // 撤销是终态：补一个完成时间，供同工单多任务按终态时间聚合（已有时不覆盖）。
  task.completedAt ??= Date.now();
  // 撤销是最晚的终态事件，盖新的单调序号，确保它在同毫秒决胜中最新。
  this.stampTerminalSeq(task);
  // The conversation is freed for the next message — unless another requester
  // still has a task in it (a channel post holds everyone's replies, and busy
  // messages are queued rather than refused): dropping the route under them
  // would let the next message open a second session beside the one they run in.
  const shared = Object.values(this.state.tasks).some(other => other !== task
    && other.route === task.route && !other.delivered);
  if (!shared) {
    delete this.state.routes[task.route];
  }
  this.save();
}
