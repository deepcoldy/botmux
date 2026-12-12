/**
 * Final result rendering and the auxiliary cards (feedback, controls) sent after
 * the answer itself has been committed as delivered, while their buttons would
 * still be honoured.
 *
 * Functions here are WecomBridge methods: they run with `this` bound to the bridge
 * (the class in ../bridge.ts forwards to them), so they share its state and lane.
 */
import { wecomFeedbackPolicy } from '../native-platform.js';
import { renderWecomFinal, buildWecomTaskCard } from '../presentation.js';
import { taskCardActionsExpired } from './card-events.js';
import { recordThenSend } from './outbox.js';
import { WECOM_TOPIC_EMOJI_DONE } from '../topic.js';
import { ticketOfMessage, updateTopicTicket } from './topic-agent.js';
import type { FeedbackPolicy } from '../../../../services/feedback-policy.js';
import type { WecomBridgePolicy, Task } from './types.js';
import type { WecomBridge } from '../bridge.js';

/**
 * What a cached rendering depends on that may hide content. The first slot held
 * the retired final-thinking switch and is always false now, so a rendering an
 * earlier version cached without it stays valid.
 */
export function resultPrivacyKey(this: WecomBridge, policy: WecomBridgePolicy): string {
  return JSON.stringify([false, policy.hideLocalAddresses === true]);
}

export function renderTaskResult(this: WecomBridge, task: Task, policy: WecomBridgePolicy): string {
  const key = this.resultPrivacyKey(policy);
  if (task.renderedPrivacyKey !== key) {
    delete task.renderedResult;
    task.renderedPrivacyKey = key;
  }
  task.renderedResult ??= renderWecomFinal(
    task.result ?? '',
    policy,
    {
      usage: task.usage,
      elapsedMs: task.createdAt && task.completedAt ? task.completedAt - task.createdAt : undefined,
      model: task.model,
      recipient: task.message.userId,
    },
  );
  return this.sanitize(task.renderedResult, policy);
}

/** 频道任务完成：给触发它的**回复**贴一次「DONE」，并把工单标成 done。
 *
 *  帖子本身不贴 DONE —— 它只是任务的容器，完成情况体现在帖下的回复里
 *  （帖子贴的是「好的」，见 gateway/topic.ts）。表情是体验增强，
 *  失败不回滚投递。 */
async function markTopicDone(bridge: WecomBridge, task: Task): Promise<void> {
  const topic = task.message.replyContext.topic;
  if (!topic) return;
  // 工单收尾：状态与摘要回写，供下一次 Router 上下文使用（帖子级也一样）。
  // 只写一次：auxiliaryCards 对已投递任务每个 tick 都会再跑，重复回写会刷新
  // updatedAt，让 state.json 每 2 秒重写一遍。
  if (!task.topicTicketSettled) {
    const ticket = ticketOfMessage.call(bridge, task.message);
    if (ticket) {
      // 同一帖子可能有多个并存/排队/被折入的任务。
      const siblings = Object.values(bridge.state.tasks).filter(other =>
        other.message.chatType === 'topic'
        && other.message.conversationId === ticket.topicId
        && other.message.topicPostId === ticket.postId);
      // 只要还有别的任务未交付，就不能把共享工单提前写成 done。
      const siblingActive = siblings.some(other => other !== task && !other.delivered);
      if (!siblingActive) {
        // 终态聚合只写一次。终态/撤销/停止必须全部来自【同一个最近终态任务】，
        // 不能再 OR 当前收尾任务（较早任务的旧 stop/revoke 会覆盖较新成功）。
        // 排序决胜：持久单调 terminalSeq → completedAt → createdAt → 在 state.tasks
        // 中的插入顺序（同毫秒、无 seq 的本地终态也能确定性地让后受理者胜出）。
        const orderIndex = new Map<Task, number>();
        Object.values(bridge.state.tasks).forEach((t, i) => orderIndex.set(t, i));
        const rankTerminal = (a: Task, b: Task): number => {
          // 两端都有单调序号时它是权威终态次序；只有一端有（升级前旧任务或漏盖
          // 章的本地出口）时不能让序号绝对优先，回退到时间/受理次序，避免旧成功
          // 凭序号压过更晚的本地失败。
          if (a.terminalSeq != null && b.terminalSeq != null) {
            return b.terminalSeq - a.terminalSeq;
          }
          return (b.completedAt ?? 0) - (a.completedAt ?? 0)
            || (b.createdAt ?? 0) - (a.createdAt ?? 0)
            || (orderIndex.get(b) ?? 0) - (orderIndex.get(a) ?? 0);
        };
        const latestTerminal = [...siblings].sort(rankTerminal)[0] ?? task;
        // summary 取最近一条非空结果，决胜规则与终态一致（含 terminalSeq），
        // 否则同毫秒时旧失败文案会因稳定排序覆盖较新成功正文。
        const latestWithResult = [...siblings]
          .filter(other => other.result)
          .sort(rankTerminal)[0];
        const summary = latestWithResult?.result || task.result || '';
        const terminalState = latestTerminal.turnTerminalState ?? task.turnTerminalState;
        const revoked = latestTerminal.revoked === true;
        const stopped = latestTerminal.stopRequested === true;
        // 只有真正 completed 才记 done；core/本地 failed 或 ACL 撤销记 closed；
        // 被停止/中断记 waiting。
        const status = revoked || terminalState === 'failed'
          ? 'closed'
          : stopped || terminalState === 'interrupted' ? 'waiting' : 'done';
        updateTopicTicket.call(bridge, ticket.ticketId, {
          status,
          ...(summary ? { summary } : {}),
        }, ticket.topicId);
        for (const other of siblings) {
          other.topicTicketSettled = true;
        }
        bridge.save();
      }
    } else {
      task.topicTicketSettled = true;
      bridge.save();
    }
  }
  // DONE 只贴给真正成功完成、且未被停止/撤销的回复。failed/interrupted/stopped
  // 不贴（用户已看到失败或停止文案）；absorbed 折入轮没有独立终态字段，按未停止处理。
  const completedOk = task.turnTerminalState === 'completed'
    || (task.turnTerminalState === undefined && !task.stopRequested && !task.revoked);
  if (!topic.replyId || task.topicDoneEmoji || task.stopRequested || task.revoked
    || !completedOk || !bridge.options.transport.postEmoji) {
    return;
  }
  task.topicDoneEmoji = true;
  bridge.save();
  try {
    await bridge.options.transport.postEmoji(topic, WECOM_TOPIC_EMOJI_DONE, 1);
  } catch { /* 表情失败不影响已完成的投递 */ }
}

export async function auxiliaryCards(this: WecomBridge, task: Task): Promise<void> {
  await markTopicDone(this, task);
  if (this.halted
    || task.revoked
    || task.stopRequested
    || !task.delivered
    // A silent turn posted no answer: no feedback or controls card for it.
    // Exception: in the model-self-send path the turn's own output is empty
    // (the model ends with BOTMUX_NOTHING_TO_SEND) but its final answer was
    // already delivered via `botmux send` (modelSends.final === 'delivered');
    // the feedback/controls cards must still follow, as in the transcript path.
    || (task.silent && task.modelSends?.final !== 'delivered')
    // Its buttons would be refused (card-events.ts): no card, and nothing recorded.
    || taskCardActionsExpired(task)
    // 频道帖子没有可用的模板卡入口（sendCard 走普通群 aibot_send_msg(chatid=topicId)
    // 不可达）；帖下用文本答复 + DONE 表情收口，跳过 feedback/controls 卡以免每次
    // 完成都发一次注定失败的请求。
    || task.message.replyContext.topic
    || !this.options.transport.sendCard
    || !this.taskAllowed(task)) {
    return;
  }
  const policy = this.policy();
  const authorized = () => !this.halted && !task.revoked && !task.stopRequested && this.taskAllowed(task);
  if (!task.finalCardAttempted && authorized()) {
    const feedbackPolicy = wecomFeedbackPolicy(policy, task.message.conversationId);
    const card = buildWecomTaskCard({
      taskId: `${task.streamId}-final`,
      running: false,
      policy: { ...policy, replyCardActions: false, feedback: feedbackPolicy as FeedbackPolicy | undefined },
      feedback: true,
    });
    if (card) {
      // The attempt is retained on an unknown ACK.
      await recordThenSend(this, {
        record: () => {
          task.finalCardAttempted = true;
          if (feedbackPolicy?.enabled) {
            task.feedbackPolicy = structuredClone(feedbackPolicy);
          }
        },
        send: () => this.sendCard(this.recipient(task), card),
        onFailure: 'ignore',
      });
    }
  }
  if (!task.controlsCardAttempted && authorized()) {
    const controls = buildWecomTaskCard({
      taskId: `${task.streamId}-controls`,
      running: false,
      policy: { ...policy, feedback: undefined },
    });
    if (controls) {
      // Attempted controls are not repeated; other unattempted cards may resume.
      await recordThenSend(this, {
        record: () => {
          task.controlsCardAttempted = true;
        },
        send: () => this.sendCard(this.recipient(task), controls),
        onFailure: 'ignore',
      });
    }
  }
}
