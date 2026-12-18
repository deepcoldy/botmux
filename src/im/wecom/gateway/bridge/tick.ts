/**
 * The periodic tick: dispatch, running card, result polling, asks, progress, quota
 * fallback handoff, reminders and final delivery for every task, then owner
 * reminders, the feedback outbox and, when due, a prune of the state (prune.ts).
 * A running turn's part is running-turn.ts, the delivery of an answer
 * answer-delivery.ts.
 *
 * `tick` is a WecomBridge method: it runs with `this` bound to the bridge (the
 * class in ../bridge.ts forwards to it), on its lane; the functions it calls
 * take the bridge as their first argument.
 */
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { cleanupFallbacks, WecomPeerAuthorityChangedError } from './peer.js';
import { enqueueWecomFeedbackEvent, dispatchWecomFeedbackOutbox } from '../native-feedback.js';
import type { TriggerResponse } from '../../../../services/trigger-types.js';
import { buildWecomTaskCard } from '../presentation.js';
import { CoreRejectedError, isTurnSessionGone } from '../core-client.js';
import { turnRepository, wecomTurnRequest } from './turn-request.js';
import { hasUserVisibleText } from '../../../../services/bridge-fallback-gate.js';
import { pruneWhenDue } from './prune.js';
import { recordThenSend } from './outbox.js';
import { interruptTurn, whileRunning, type AskDispatches } from './running-turn.js';
import { confirmedAdmissionNotice, deliverAnswer, findAbsorbedHostTask } from './answer-delivery.js';
import { planMentions, relayMentions } from './mention-delivery.js';
import { wecomMentionAck } from '../mention-relay.js';
import { retryPendingTopicWorkers } from './topic-agent.js';
import type { WecomBridge } from '../bridge.js';
import type { Task } from './types.js';

export { WECOM_SILENT_TURN_CLOSE } from './answer-delivery.js';

/** Put on the task's open stream card when its conversation moves to a new session. */
const WECOM_SESSION_RENEWED = '原会话已结束，正在新会话中处理（之前的对话上下文不延续）…';

const TURN_REJECTED = '任务请求被拒绝，请检查 core 配置后使用 /restart 重试。';

/**
 * What a task ends with when the images or files it saved are gone before its
 * turn is sent: the dedicated core's startup prune removes attachment
 * directories older than 14 days, and it cannot see gateway tasks that are
 * still waiting (e.g. while the core was down). A turn naming paths that no
 * longer exist is not sent.
 */
const ATTACHMENTS_EXPIRED = '这条消息的图片或文件已过期被清理，请重新发送。';

/** Whether any image or file the task saved at admission is missing now. */
function attachmentsGone(task: Task): boolean {
  return !!task.attachments?.some(item => !existsSync(item.path));
}

/**
 * The task was admitted for a session the core no longer has (closed when the
 * agent was switched, by a core restart, or for any other reason): its
 * conversation moves to a new session, as if the user had sent `/restart`.
 * The stale route is dropped, and the frozen request becomes the one admission
 * builds for a new session (turn-request.ts) — the user's text kept, the quota
 * it took at admission kept, the same task key now as the new session's
 * idempotency key — and is saved before it is sent. When another task of the
 * route already moved it to a new session, the task joins that session
 * instead. Each move drops the route's stale session, so a task moves at most
 * once per session the route has had. False when the task ended instead: the
 * route's repository selection no longer holds.
 */
async function renewSession(bridge: WecomBridge, task: Task): Promise<boolean> {
  const policy = bridge.policy();
  if (bridge.state.routes[task.route] === task.request.target.sessionId) {
    delete bridge.state.routes[task.route];
  }
  // Another task of this route already moved it to a new session (a busy
  // conversation queues several tasks): join that one instead of opening
  // a second session beside it.
  const live = bridge.state.routes[task.route];
  if (live) {
    retargetTo(bridge, task, live);
    return true;
  }
  if (attachmentsGone(task)) {
    bridge.settleLocalTerminal(task, ATTACHMENTS_EXPIRED, 'failed');
    bridge.save();
    return false;
  }
  const repository = await turnRepository.call(bridge, {
    route: task.route,
    message: task.message,
    key: task.streamId,
    policy,
  });
  if ('refusal' in repository) {
    bridge.settleLocalTerminal(task, repository.refusal, 'failed');
    bridge.save();
    return false;
  }
  const turn = wecomTurnRequest.call(bridge, {
    message: task.message,
    key: task.streamId,
    envelope: task.request.envelope,
    policy,
    selected: repository.selected,
    ...(task.relay ? { relay: { sourceName: task.relay.sourceName, kind: task.relay.kind, noReturn: task.relay.noReturn } } : {}),
    attachments: task.attachments,
    ...(task.topicContext ? { topicContext: task.topicContext } : {}),
  });
  task.request = turn.request;
  task.workingDirectory = turn.workingDirectory;
  task.model = turn.model;
  bridge.save();
  // The context of the earlier conversation does not carry over: say so on the
  // card the requester is looking at. Once, best effort.
  if (confirmedAdmissionNotice(task) === 'stream' && bridge.taskAllowed(task)) {
    try {
      await bridge.replyTask(task, WECOM_SESSION_RENEWED, { streamId: task.streamId, finish: false });
    } catch { /* not retried */ }
  }
  return true;
}

/** Send the task's turn; undefined when the core refused it and the task ended. */
async function dispatchTurn(bridge: WecomBridge, task: Task): Promise<TriggerResponse | undefined> {
  for (;;) {
    try {
      return await bridge.options.core.trigger(task.request);
    } catch (error) {
      if (!(error instanceof CoreRejectedError)) {
        throw error;
      }
      if (task.request.target.sessionId && isTurnSessionGone(error)) {
        if (await renewSession(bridge, task)) {
          // renewSession 的目录/通知等待窗里任务可能已被 Dashboard close /
          // 撤销结束：不再对一个已交付/撤销的任务发起新 turn。
          if (task.revoked || task.delivered) return undefined;
          // A grant can also expire while the old session or its replacement
          // is being looked up. Check before sending the fresh request.
          if (!bridge.taskAllowed(task)) {
            bridge.revoke(task);
            return undefined;
          }
          continue;
        }
        return undefined;
      }
      bridge.settleLocalTerminal(task, TURN_REJECTED, 'failed');
      bridge.save();
      return undefined;
    }
  }
}

/**
 * The result of a task handed over to a peer, or of its own turn. A hand-over
 * whose authority changed (peer trust no longer holds, or a record of an
 * earlier version) ends here: the task is revoked like any task whose access
 * changed, so its conversation is free again; nothing more is asked of the peer.
 */
async function pollResult(bridge: WecomBridge, task: Task): Promise<TriggerResponse | undefined> {
  if (!task.peer) {
    return bridge.options.core.result(task.sessionId!, task.triggerId!);
  }
  try {
    return await bridge.peerCall(task, 'result');
  } catch (error) {
    if (error instanceof WecomPeerAuthorityChangedError) {
      bridge.revoke(task);
      return undefined;
    }
    throw error;
  }
}

/**
 * What is left of one task's tick after a step: go on with the task, go on
 * with the next task, or end the whole tick (the bridge was halted).
 */
export type TaskStep = 'proceed' | 'nextTask' | 'endTick';

export function tick(this: WecomBridge): Promise<void> {
  return this.enqueue(async () => {
    // A failed ask dispatch is logged once; a tick whose every dispatch
    // succeeded ends that run of failures, so the next failure is logged again.
    const asks: AskDispatches = { dispatched: false, failed: false };
    // 运行中重试持久化的 pendingWorker：额度/权限等准入条件恢复后无需重启。
    // 只 fire-and-forget 排队受理（不能 await：新 lane 作业排在当前作业之后）。
    retryPendingTopicWorkers.call(this);
    for (const task of Object.values(this.state.tasks)) {
      if (this.halted) {
        return;
      }
      if (task.delivered) {
        await this.auxiliaryCards(task);
        await relayDelivered(this, task);
        continue;
      }
      if (!this.taskAllowed(task)) {
        this.revoke(task);
        if (task.sessionId && task.triggerId) {
          await interruptTurn(this, task);
        }
        continue;
      }
      try {
        if (await advanceTask(this, task, asks) === 'endTick') {
          return;
        }
      } catch (error) {
        if (this.poisoned) {
          throw error;
        }
        // One unavailable session or conversation must not starve other users.
      }
      // Just delivered: its mentions go to their peers now, not a tick later.
      if (task.delivered && !this.halted) {
        await relayDelivered(this, task);
      }
    }
    if (asks.dispatched && !asks.failed) {
      this.asksFailureLogged = false;
    }
    if (!this.halted) {
      await cleanupFallbacks(this);
      await this.reminders.owners();
      await dispatchWecomFeedbackOutbox({
        state: this.state,
        save: () => this.save(),
        secretDir: dirname(this.options.stateFile),
        allow: () => !this.halted,
      });
      // Last, on the lane: no task of this tick is still being worked on.
      pruneWhenDue.call(this);
    }
  });
}

/** The group mentions of a delivered task (mention-delivery.ts); one peer's failure does not stop the tick. */
async function relayDelivered(bridge: WecomBridge, task: Task): Promise<void> {
  if (!task.mentions?.some(intent => intent.status === 'pending' || ((intent.status === 'rejected' || intent.status === 'failed') && !intent.noticeSent))) {
    return;
  }
  try {
    await relayMentions(bridge, task);
  } catch (error) {
    if (bridge.poisoned) {
      throw error;
    }
  }
}

/** A task that may run and is not delivered yet: dispatch its turn, follow it, deliver its answer. */
async function advanceTask(bridge: WecomBridge, task: Task, asks: AskDispatches): Promise<Exclude<TaskStep, 'proceed'>> {
  const pendingStop = bridge.pendingTaskStops.get(task.streamId);
  if (pendingStop?.locallySettled) {
    // The off-lane /stop speculatively settled this undispatched task, but the
    // lane has not committed or rejected it yet. Do not deliver the stop copy
    // (an irreversible message) until the pending entry is removed: commit lets
    // delivery proceed, rollback unsets the settlement and the task dispatches.
    return 'nextTask';
  }
  if (task.result === undefined && (!task.sessionId || !task.triggerId)) {
    if (await dispatchTask(bridge, task) === 'nextTask') {
      return 'nextTask';
    }
  }
  if (bridge.halted) {
    return 'endTick';
  }
  if (task.relay && !task.relayAckSent && task.result === undefined && task.sessionId) {
    await sendRelayAck(bridge, task);
  }
  if (task.result === undefined && !task.runningCardAttempted && bridge.options.transport.sendCard) {
    await sendRunningCard(bridge, task);
  }
  if (task.result === undefined && await followTurn(bridge, task, asks) === 'nextTask') {
    return 'nextTask';
  }
  if (bridge.halted) {
    return 'endTick';
  }
  if (task.revoked || task.delivered) {
    return 'nextTask';
  }
  if (!bridge.taskAllowed(task)) {
    bridge.revoke(task);
    return 'nextTask';
  }
  if (bridge.isTaskStopPending(task)) {
    // A speculative off-lane /stop is still awaiting the lane decision. Publishing
    // the terminal answer is an irreversible message, so defer until the pending
    // entry is removed: commit lets the authoritative stop path (and this task's
    // next tick) finish, rollback leaves the real result for delivery.
    return 'nextTask';
  }
  return deliverAnswer(bridge, task);
}

/**
 * The 「正在处理…」 line of a task a peer handed over, once its turn is under
 * way: the platform streams only into replies to a person's message, so this
 * is what shows the bot at work. Attempted once (outbox.ts); a lost send is
 * not repeated.
 */
async function sendRelayAck(bridge: WecomBridge, task: Task): Promise<void> {
  if (bridge.isTaskStopEffective(task) || task.revoked || !bridge.taskAllowed(task)) {
    return;
  }
  await recordThenSend(bridge, {
    record: () => {
      task.relayAckSent = true;
    },
    send: () => bridge.sendToTask(task, wecomMentionAck(task.relay!.sourceName, task.relay!.kind)),
    onFailure: 'ignore',
  });
}

/**
 * 同一 route 上的后续消息派发前，先加入这条 route 的会话。
 *
 * 忙碌时后续消息照常受理（inbound.ts），所以同一 route 上可能同时有几条还没
 * 派发的任务。受理时冻结的请求只认当时的会话：一个刚开的帖子 / 私聊里快速
 * 连发两条，两条受理时都还没有会话，各自派发就会建出两个 CLI 会话，后一个
 * 覆盖 `routes`，前一个成了没人管的孤儿。
 *
 * - 前面还有同 route 的任务没拿到会话（还没派发、或派发失败等重放）：本条
 *   先不派发（`wait`），等它拿到或结束。
 * - 这条 route 已有会话，而本条冻结的目标不是它：把请求重建成续在那个会话
 *   上（与 renewSession 同一个构造），存盘后再发。
 *
 * 只动从未尝试派发过的任务：已经尝试过的，按原请求同一幂等键重放，不改目标。
 * 前序任务已转交 peer 且未结束时，本条同样 wait，避免派回被中断的旧本地会话。
 */
function joinRouteSession(bridge: WecomBridge, task: Task): 'ready' | 'wait' {
  if (task.peer || task.dispatchAttempted) {
    return 'ready';
  }
  for (const other of Object.values(bridge.state.tasks)) {
    if (other === task) {
      break;
    }
    if (other.route !== task.route || other.delivered) {
      continue;
    }
    // 前序任务已 quota-fallback 转交 peer 且仍在执行：route 还指向被中断的旧
    // 本地 SID，此时派发会在本地会话上与 peer 并行。排队等它终结（同一 tick
    // 仍会轮询 peer，不会死锁），而不是加入旧本地 turn。
    // A peer's request must return its own answer. Steering a later human
    // input into it can swallow the return or forward that person's text.
    if (other.peer || (other.relay && other.result === undefined)) {
      return 'wait';
    }
    if (!other.sessionId) {
      return 'wait';
    }
  }
  const sessionId = bridge.state.routes[task.route];
  // 锁检查先于「目标已相等」短路：冻结目标正是被锁会话的存量任务也不能
  // 直接派发（现有写锁路径在提交点已保证不构造该共存态，这里是纵深防御）。
  if (sessionId && bridge.state.sessionLocks?.[sessionId]) {
    bridge.settleLocalTerminal(task, '会话已暂停或管理操作尚未确认，请先在Dashboard恢复或检查会话。', 'failed');
    bridge.save();
    return 'wait';
  }
  if (!sessionId || sessionId === task.request.target.sessionId) {
    return 'ready';
  }
  retargetTo(bridge, task, sessionId);
  return 'ready';
}

/**
 * Rebuild a not-yet-sent task's request to continue in `sessionId` (the same
 * construction admission uses for a known session), saved before it is sent.
 * The working directory follows the session: it is the one the task holding
 * that session ran in, so `/summary` memory lands in the right repository.
 */
function retargetTo(bridge: WecomBridge, task: Task, sessionId: string): void {
  const turn = wecomTurnRequest.call(bridge, {
    message: task.message,
    key: task.streamId,
    envelope: task.request.envelope,
    policy: bridge.policy(),
    sessionId,
    ...(task.relay ? { relay: { sourceName: task.relay.sourceName, kind: task.relay.kind, noReturn: task.relay.noReturn } } : {}),
    attachments: task.attachments,
    ...(task.topicContext ? { topicContext: task.topicContext } : {}),
  });
  task.request = turn.request;
  const holder = Object.values(bridge.state.tasks)
    .find(other => other !== task && other.sessionId === sessionId && other.workingDirectory);
  if (holder) {
    task.workingDirectory = holder.workingDirectory;
  }
  bridge.save();
}

/**
 * Send the turn of a task that has none yet, the attempt saved first (a replay
 * sends the same request under the same idempotency key), and take its
 * session and trigger ids.
 */
async function dispatchTask(bridge: WecomBridge, task: Task): Promise<Exclude<TaskStep, 'endTick'>> {
  if (attachmentsGone(task)) {
    bridge.settleLocalTerminal(task, ATTACHMENTS_EXPIRED, 'failed');
    bridge.save();
    return 'nextTask';
  }
  // Dashboard/session-control interrupt flags `stopRequested` (and interrupts
  // already-running turns) without setting `result`. For a task that has NEVER
  // attempted dispatch, settle it locally before any trigger.
  //
  // NOTE: a task with dispatchAttempted=true but no triggerId must NOT be settled
  // here: its first trigger response may have been lost while the turn actually
  // reached core. The idempotent replay (same turnIdempotencyKey) recovers the
  // authoritative trigger id, after which followTurn interrupts it — this is the
  // master "lost response then stop" K3 invariant (wecom-bridge durable tests).
  if (bridge.isTaskStopEffective(task) && !task.dispatchAttempted) {
    bridge.settleLocalTerminal(task, '任务已停止。', 'interrupted');
    bridge.save();
    return 'nextTask';
  }
  // Synchronous from the caller's `task.result` check to `dispatchAttempted`:
  // an off-lane /stop (stopBesideTheLane) that lands in between would settle a
  // task as stopped that is then sent anyway, its turn never interrupted.
  if (joinRouteSession(bridge, task) === 'wait' || task.result !== undefined) {
    return 'nextTask';
  }
  task.dispatchAttempted = true;
  bridge.save();
  const response = await dispatchTurn(bridge, task);
  if (!response) {
    return 'nextTask';
  }
  if (!response.ok || !response.target?.sessionId || !response.triggerId) {
    if (!response.ok) {
      bridge.settleLocalTerminal(task, TURN_REJECTED, 'failed');
      bridge.save();
      return 'nextTask';
    }
    throw new Error('企微任务派发响应缺少任务标识');
  }
  if (task.revoked || task.delivered) {
    // 派发在途时任务已被撤销/结束：响应里的新 turn 不会再被 follow，
    // 直接中断，避免留下无人轮询的孤儿 turn 继续耗资源。
    try {
      await bridge.options.core.interrupt(response.target.sessionId, response.triggerId);
    } catch { /* 终态以 core 为准 */ }
    return 'nextTask';
  }
  task.sessionId = response.target.sessionId;
  task.triggerId = response.triggerId;
  if (!bridge.taskAllowed(task)) {
    bridge.revoke(task);
    await interruptTurn(bridge, task);
    return 'nextTask';
  }
  bridge.reminders.rememberOwner(task, !task.request.target.sessionId);
  bridge.state.routes[task.route] = task.sessionId;
  bridge.save();
  return 'proceed';
}

/**
 * The 任务处理中 card of a dispatched task, attempted once (outbox.ts). A failed
 * send is not ignored: it ends this task's tick.
 */
async function sendRunningCard(bridge: WecomBridge, task: Task): Promise<void> {
  // Template cards are a conversation message; a channel takes only replies.
  const card = task.message.replyContext.topic
    ? undefined
    : buildWecomTaskCard({ taskId: `${task.streamId}-run`, running: true, policy: bridge.policy() });
  if (card) {
    await recordThenSend(bridge, {
      record: () => {
        task.runningCardAttempted = true;
      },
      send: () => bridge.sendCard(bridge.recipient(task), card),
      onFailure: 'throw',
    });
  }
}

/**
 * Poll the turn of a dispatched task. A turn still running gets its asks,
 * progress, hand-over and reminders, and the task waits for the next tick; a
 * settled one is recorded and the task goes on to delivery.
 */
async function followTurn(bridge: WecomBridge, task: Task, asks: AskDispatches): Promise<Exclude<TaskStep, 'endTick'>> {
  // Only a lane-confirmed/authoritative stop may issue the irreversible
  // core.interrupt. A speculative pending stop waits for the lane /stop to
  // commit (stopCommand interrupts then); a denied one is rolled back.
  if (bridge.isTaskStopAuthoritative(task)) {
    await interruptTurn(bridge, task);
  }
  const response = await pollResult(bridge, task);
  if (!response || task.revoked || task.delivered) {
    return 'nextTask';
  }
  if (!bridge.taskAllowed(task)) {
    bridge.revoke(task);
    await interruptTurn(bridge, task);
    return 'nextTask';
  }
  // A stop may arrive during result polling, after the pre-poll check.
  if (bridge.isTaskStopAuthoritative(task)) {
    await interruptTurn(bridge, task);
  }
  if (!response.ok || !response.state) {
    throw new Error('企微任务结果查询失败');
  }
  if (response.state === 'running') {
    await whileRunning(bridge, task, asks);
    return 'nextTask';
  }
  // 这一轮被 CLI 折进了另一轮（Claude type-ahead / codex turn/steer）并且已经
  // 完成：它的输出与宿主轮是同一份，宿主会自己投递。照飞书
  // `shouldFoldAbsorbedTurnReplyCard` 的做法不重复发答复；结果与吸收标记一次
  // 落盘，收尾（关掉受理时打开的流式卡片、贴 DONE）交给 deliverAnswer。
  // 没有完成（被停止、失败）的不折叠：发这条消息的人要看到它的终态，哪怕
  // 宿主轮是别人发起的。
  // A folded input can already have posted its own explicit final. Keep that
  // answer (including any hand-over) without posting the merged text again.
  if (response.state === 'completed' && response.absorbedIntoTurnId
    && !(task.modelSends?.final === 'delivered' && task.modelSends.finalText)
    && response.absorbedIntoTurnId !== task.triggerId) {
    task.absorbedIntoTurnId = response.absorbedIntoTurnId;
    // 保留宿主合并答复：正常由宿主轮投递；宿主随后被撤销/失权/消失时，
    // deliverAnswer 用它回退投递给本被吸收者；被吸收的 /summary 也据此写
    // 真实摘要。response.output 与宿主是同一份输出；个别形态下 core 未回填时
    // 再从宿主任务已结算结果取。
    const hostTask = findAbsorbedHostTask(bridge, task, response.absorbedIntoTurnId);
    const mergedRaw = response.output?.content
      || (hostTask && hostTask.result !== undefined ? hostTask.result : '')
      || '';
    const merged = mergedRaw ? bridge.sanitize(mergedRaw, bridge.policy()) : '';
    task.absorbedOutput = merged;
    task.result = merged;
    if (!merged.trim()) task.silent = true;
    // 抑制重复投递不等于跳过终态簿记：仍记录完成时间/usage/终态与 turn.completed
    // 反馈，否则被吸收任务在 Dashboard/统计里永远停在未完成。
    task.turnTerminalState = 'completed';
    task.completedAt = Date.now();
    bridge.stampTerminalSeq(task);
    task.usage = response.usage;
    bridge.reminders.clearLongTask(task);
    enqueueWecomFeedbackEvent(bridge.state, bridge.policy(), {
      type: 'turn.completed',
      botId: bridge.options.botId,
      taskId: task.streamId,
      sessionId: task.sessionId!,
      triggerId: task.triggerId!,
      conversationId: task.message.conversationId,
    });
    bridge.save();
    return 'proceed';
  }
  recordSettled(bridge, task, response);
  return 'proceed';
}

/** A settled turn: its result, usage and turn.completed feedback event, in one save. */
function recordSettled(bridge: WecomBridge, task: Task, response: TriggerResponse): void {
  // A completed turn with no visible text: the core settles a turn the
  // model ended with BOTMUX_NOTHING_TO_SEND as empty output, and a
  // non-deliberate empty never arrives as completed (it stays running,
  // fails, or carries the worker's empty-final notice). Post nothing for it.
  const content = response.output?.content ?? '';
  const visible = hasUserVisibleText(content);
  const silent = response.state === 'completed' && !visible;
  task.turnTerminalState = response.state;
  task.result = response.state === 'completed'
    ? (visible ? bridge.sanitize(content) : '')
    : response.state === 'interrupted' ? '任务已停止。' : '任务失败或会话已失效，请使用 /restart 后重试。';
  if (silent) {
    task.silent = true;
  }
  // The model delivered its final answer itself with `botmux send --response-kind
  // final`. That delivered text is the turn's observable answer for summary /
  // /summary / Dashboard history / the output-summary card: adopt it on a
  // completed turn even when the core output also carried text (that output is
  // suppressed by deliverAnswer because the model already sent the final), and
  // never overwrite the interrupted/failed state messages. Sanitize with the
  // current policy, exactly like the normal output path.
  if (response.state === 'completed'
    && task.modelSends?.final === 'delivered'
    && task.modelSends.finalText) {
    task.result = bridge.sanitize(task.modelSends.finalText, bridge.policy());
    task.silent = false;
  }
  if (response.state === 'completed' && !task.silent) {
    // The mentions are read from the answer the group sees — the model's own
    // delivered final (`send`, adopted just above) or the turn's output — and
    // saved with the result below: a restart hands over exactly what it mentioned.
    planMentions(bridge, task);
  }
  bridge.reminders.clearLongTask(task);
  task.completedAt = Date.now();
  bridge.stampTerminalSeq(task);
  task.usage = response.usage;
  enqueueWecomFeedbackEvent(bridge.state, bridge.policy(), {
    type: 'turn.completed',
    botId: bridge.options.botId,
    taskId: task.streamId,
    sessionId: task.sessionId!,
    triggerId: task.triggerId!,
    conversationId: task.message.conversationId,
  });
  bridge.save();
}
