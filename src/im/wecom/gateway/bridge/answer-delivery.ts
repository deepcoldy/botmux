/**
 * The delivery of a settled task's answer (tick.ts): the /summary memory, the
 * close of a silent turn's stream card, the answer on the task's stream or,
 * when that fails, in proactive parts, then the auxiliary cards.
 *
 * Functions here take the bridge as their first argument and run on its lane,
 * inside the tick.
 */
import { rememberWecomSummary, writeWecomSummaryMemory } from '../native-platform.js';
import { splitWecomText } from '../text-chunks.js';
import { WecomDeliveryUncertainError } from '../../protocol/types.js';
import { recordThenSend } from './outbox.js';
import { wecomGroupAnswerHead } from '../mention-relay.js';
import { planMentions } from './mention-delivery.js';
import type { TaskStep } from './tick.js';
import type { WecomBridge } from '../bridge.js';
import type { Task, WecomBridgePolicy } from './types.js';

/** Closes a stream card that carries no answer (a silent turn). The platform
 *  offers no withdraw for a stream reply and an empty finish frame is not
 *  verified to be accepted, so the card ends on one neutral line. */
export const WECOM_SILENT_TURN_CLOSE = '已处理，无需回复。';

/** Closes a stream card of a turn whose model sent its messages itself and ended without more to say. */
export const WECOM_MODEL_SENT_CLOSE = '已处理。';

/** Closes a stream card of a turn the CLI folded into another one: that turn answers both. */
export const WECOM_ABSORBED_TURN_CLOSE = '已与上一条一起处理。';

/**
 * What is in front of the requester that the end of a turn without an answer
 * must close — decided from what the platform acknowledged, never from the
 * policy at completion (an admin may switch the streaming setting mid-turn):
 *
 * - `stream`: a stream card on the task's stream, confirmed by an acknowledged
 *   admission notice or by an acknowledged progress frame
 *   (`streamFrameAcknowledged`; progress may open the card when admission did
 *   not). A failed or unacknowledged frame confirms nothing.
 * - `private`: written by earlier versions only (a private "正在处理…" from a
 *   group); nothing is posted to close it.
 * - `none`: nothing confirmed; nothing new may be posted.
 *
 * Tasks admitted by an earlier build carry no admission record. For them a
 * stream card is assumed only when progress was recorded: `progressText` is
 * set only while progress streaming is explicitly enabled
 * (`disableStreamingCard: false`, not final-only), and admission opens the card
 * under that policy. In the default configuration (`disableStreamingCard`
 * unset) progress is never recorded, so an earlier-build task there that ends
 * silently keeps its "正在处理…" card — a one-time effect for tasks in flight
 * across the upgrade.
 */
export function confirmedAdmissionNotice(task: Task): 'stream' | 'private' | 'none' {
  if (task.streamFrameAcknowledged === true) {
    return 'stream';
  }
  if (task.admissionNotice !== undefined) {
    return task.admissionNoticeSent === true ? task.admissionNotice : 'none';
  }
  return task.progressText ? 'stream' : 'none';
}

/**
 * Finish the stream card admission opened, without an answer in it.
 *
 * At most two attempts across restarts: the attempt is recorded before the
 * frame is sent, a frame repeated after a crash only updates the same card,
 * and a failed or unacknowledged frame is never retried (an expired callback
 * cannot be revived; the platform ends the card).
 */
async function closeOpenStreamCard(bridge: WecomBridge, task: Task, text: string): Promise<void> {
  if (confirmedAdmissionNotice(task) !== 'stream' || (task.streamCloseAttempts ?? 0) >= 2) {
    return;
  }
  await recordThenSend(bridge, {
    record: () => {
      task.streamCloseAttempts = (task.streamCloseAttempts ?? 0) + 1;
    },
    send: () => bridge.options.transport.reply(task.message, text, { streamId: task.streamId, finish: true }),
    // Not retried; see above.
    onFailure: 'ignore',
  });
}

/**
 * A handed-over task's 「正在处理…」 is a message of its own that cannot be
 * edited: a silent end follows it with the same neutral line a stream card
 * closes on, once, so the group does not wait for an answer that never comes.
 */
async function closeRelayAck(bridge: WecomBridge, task: Task): Promise<void> {
  if (!task.relay || !task.relayAckSent || task.relayCloseSent || task.revoked) {
    return;
  }
  // Gate on the permission-aware predicate so a provisional /stop that is
  // later denied does not suppress the one-shot neutral close line.
  if (bridge.isTaskStopEffective(task)) {
    return;
  }
  await recordThenSend(bridge, {
    record: () => {
      task.relayCloseSent = true;
    },
    send: () => bridge.sendToTask(task, WECOM_SILENT_TURN_CLOSE),
    onFailure: 'ignore',
  });
}

/**
 * Find the host task a turn was folded into, by core turn id (triggerId).
 * Absorption happens inside one CLI session, so prefer the same session; fall
 * back to the turn id alone for records whose session id is missing.
 */
export function findAbsorbedHostTask(
  bridge: WecomBridge,
  task: Task,
  hostTurnId: string,
): Task | undefined {
  const same = Object.values(bridge.state.tasks).filter(other =>
    other !== task
    && other.triggerId === hostTurnId
    && (!task.sessionId || !other.sessionId || other.sessionId === task.sessionId));
  return same[0]
    ?? Object.values(bridge.state.tasks).find(other => other !== task && other.triggerId === hostTurnId);
}

/**
 * Positive proof that the host already posted the MERGED ANSWER (not a status
 * copy). `delivered` alone is not proof: `revoke()` sets it as a terminal flag,
 * a silent completed turn sets it without posting anything, and an
 * interrupted/failed turn posts only 「任务已停止。」/failure text (the generic
 * `answerDelivered` marker is set for those too). The explicit marker on a
 * completed non-silent host is conclusive even if the host was revoked
 * afterwards (revocation cannot unsend the answer); the legacy marker-less
 * `delivered` record counts only when not revoked, since a pre-delivery revoke
 * sets `delivered` without ever posting.
 */
function hostPostedMergedAnswer(host: Task | undefined): boolean {
  if (!host) return false;
  if (host.turnTerminalState === 'failed' || host.turnTerminalState === 'interrupted') return false;
  if (host.silent) return false;
  if (host.answerDelivered === true) return true;
  return host.answerDelivered === undefined && host.delivered === true && !host.revoked;
}

/**
 * Whether the host is terminal in a way that guarantees it will never post the
 * merged answer. Wait for the host's own tick to commit revocation: a temporary
 * permission change can be reversed before the host gets its turn.
 */
function absorbedHostCannotAnswer(host: Task | undefined): boolean {
  if (!host) return true;
  if (host.revoked) return true;
  if (host.turnTerminalState === 'failed' || host.turnTerminalState === 'interrupted') return true;
  if (host.turnTerminalState === 'completed' && host.silent) return true;
  return false;
}

/** Closing a task makes it eligible for relayDelivered. Preserve only
 * hand-overs already attempted when this task did not post the answer. */
function discardUnsentMentions(task: Task): void {
  if (task.mentions) {
    task.mentions = task.mentions.filter(intent =>
      intent.status === 'accepted' || intent.attempts > 0 || intent.deadline !== undefined);
  }
}

/** Every already-sent chunk (the first `count`) must still equal the new
 * rendering in order. One diverged chunk invalidates the resume point even if
 * a later chunk happens to match; resuming past it would skip a re-send. */
export function sentPrefixMatches(sent: readonly string[], current: readonly string[], count: number): boolean {
  if (count <= 0) return false;
  return sent.length >= count && sent.slice(0, count).every((part, index) => part === current[index]);
}

/** Compare the body parts already sent, excluding their per-requester heads.
 * The cached rendering precedes redaction, so use the sender's privacy setting
 * for its copy. The unsent tail may have a different recipient footer. */
function sameSentPrefix(bridge: WecomBridge, previous: Task, current: string, policy: WecomBridgePolicy): boolean {
  const count = previous.nextPart ?? 0;
  if (!previous.renderedResult || count <= 0) return false;
  const prior = { ...policy, hideLocalAddresses: true };
  if (previous.renderedPrivacyKey !== bridge.resultPrivacyKey(prior)) {
    prior.hideLocalAddresses = false;
    if (previous.renderedPrivacyKey !== bridge.resultPrivacyKey(prior)) return false;
  }
  const sent = splitWecomText(bridge.sanitize(previous.renderedResult, prior));
  const parts = splitWecomText(current);
  return sentPrefixMatches(sent, parts, count);
}

/** Deliver a settled task's answer (or close its silent turn), then its auxiliary cards. */
export async function deliverAnswer(bridge: WecomBridge, task: Task): Promise<Exclude<TaskStep, 'proceed'>> {
  const policy = bridge.policy();
  if (task.absorbedIntoTurnId) {
    const host = findAbsorbedHostTask(bridge, task, task.absorbedIntoTurnId);
    // 只有能证明宿主已把【合并答复正文】发出去时才抑制本成员；silent /
    // interrupted / failed / revoked 宿主都不算，必须进入下面的回退。
    const hostPosted = hostPostedMergedAnswer(host);
    if (!hostPosted && !absorbedHostCannotAnswer(host)) {
      // Host is still in flight or has not delivered yet. Do NOT mark this
      // member delivered: if the host is revoked/loses access before posting,
      // the next tick takes the fallback branch and this member still gets the
      // merged answer. Returning without a state change retries next tick.
      return 'nextTask';
    }
    // A host that cannot post leaves the member's captured copy as fallback.
    // If the member's own result was empty (core did not echo host output at
    // absorption time) but the completed host has since settled its real text,
    // read that as a last resort — only a completed host result is an answer;
    // failed/interrupted results are status copy, not merged content.
    const hostCompletedText = !hostPosted && host?.turnTerminalState === 'completed' ? (host.result ?? '') : '';
    const mergedText = task.absorbedOutput || task.result || hostCompletedText || '';
    const fallback = mergedText.trim();
    // 先把回退正文落到 task.result，rememberSummary 才能写到真实合并文本。
    if (fallback) {
      task.result = mergedText;
      task.silent = false;
    }
    // The shared host identifies the answer. Sanitization may change between
    // polls, and a member's own explicit final is a separate delivery.
    const members = !hostPosted && task.sessionId ? Object.values(bridge.state.tasks).filter(other =>
      other.sessionId === task.sessionId && other.route === task.route
      && (other.absorbedIntoTurnId === task.absorbedIntoTurnId || (other === host && other.revoked))
      && other.modelSends?.final !== 'delivered') : [];
    const alreadyPosted = hostPosted || members.some(other => other.answerDelivered === true && hostPostedMergedAnswer(other));
    // After the first part, only that member can resume without replaying the
    // prefix. A definite failure before part one still lets a sibling take over.
    const partial = members.find(other => !other.delivered && (other.nextPart ?? 0) > 0);
    if (!alreadyPosted && partial && partial !== task) return 'nextTask';
    rememberSummary(bridge, task, policy);
    if (!fallback || alreadyPosted) {
      if (alreadyPosted) discardUnsentMentions(task);
      await closeOpenStreamCard(bridge, task, WECOM_ABSORBED_TURN_CLOSE);
      await closeRelayAck(bridge, task);
      task.delivered = true;
      bridge.save();
      await bridge.auxiliaryCards(task);
      return 'nextTask';
    }
    // 回退投递是这条成员消息自己的答案：与 recordSettled 一样规划群 @mention，
    // 否则宿主在 poll 前就失权时合并文本里的提及不会转发（topic 为 no-op）。
    planMentions(bridge, task);
    // A stricter policy after restart can shorten part one and move some
    // unsent text into it, even if the sender has not changed.
    if (task.nextPart && task.renderedPrivacyKey !== bridge.resultPrivacyKey(policy)) {
      const previous = { ...task };
      if (!sameSentPrefix(bridge, previous, bridge.renderTaskResult(task, policy), policy)) task.nextPart = 0;
    }
    // The previous sender may have lost access mid-message.
    for (const other of members) {
      if (!other.revoked || (other.nextPart ?? 0) <= (task.nextPart ?? 0)) continue;
      if (!sameSentPrefix(bridge, other, bridge.renderTaskResult(task, policy), policy)) continue;
      task.nextPart = other.nextPart;
      if (!task.proactive) {
        task.proactive = true;
        await closeOpenStreamCard(bridge, task, WECOM_ABSORBED_TURN_CLOSE);
      }
    }
    // Continue through the ordinary delivery path below (stream/proactive).
  } else {
    rememberSummary(bridge, task, policy);
  }
  const modelSends = task.modelSends;
  if (modelSends?.final === 'delivered') {
    // The model delivered its final answer itself (model-sends.ts): the turn's
    // output is not posted again, as in Feishu. The auxiliary cards follow it.
    task.answerDelivered = true;
    task.delivered = true;
    bridge.save();
    await bridge.auxiliaryCards(task);
    return 'nextTask';
  }
  if (task.silent && modelSends && Object.values(modelSends.settled)
    .some(entry => entry.state === 'delivered' || entry.state === 'uncertain' || entry.state === 'attempted')) {
    // The model said what it had to say itself and ended without more: nothing
    // is posted; a card it did not close ends on a neutral line.
    if (!modelSends.finalInCard) {
      await closeOpenStreamCard(bridge, task, WECOM_MODEL_SENT_CLOSE);
    }
    task.answerDelivered = true;
    task.delivered = true;
    bridge.save();
    return 'nextTask';
  }
  if (task.silent) {
    // No reply, no proactive fallback, no auxiliary card. Only what
    // admission put in front of the requester is closed.
    await closeOpenStreamCard(bridge, task, WECOM_SILENT_TURN_CLOSE);
    await closeRelayAck(bridge, task);
    task.delivered = true;
    bridge.save();
    return 'nextTask';
  }
  const result = await finishStream(bridge, task, policy);
  if (result === undefined) {
    return 'nextTask';
  }
  if (task.proactive && await sendProactiveParts(bridge, task, result) === 'endTick') {
    return 'endTick';
  }
  // A revocation between parts left only a prefix, which a member may resume.
  if (task.revoked) return 'nextTask';
  // Commit answer delivery before awaiting any auxiliary card. A lost
  // card ACK must never replay an already published final answer.
  task.answerDelivered = true;
  task.delivered = true;
  bridge.save();
  await bridge.auxiliaryCards(task);
  task.delivered = true;
  bridge.save();
  return 'nextTask';
}

/** After a `/summary` turn: the answer becomes the route's summary memory, also written to the workspace. */
function rememberSummary(bridge: WecomBridge, task: Task, policy: WecomBridgePolicy): void {
  // A silent /summary turn has nothing new to remember: keep the memory as it was.
  if (task.message.text.trim() === '/summary' && policy.summaryMemory && task.workingDirectory && !task.silent) {
    const memory = rememberWecomSummary(bridge.state, task.route, task.result ?? '');
    bridge.save();
    try {
      writeWecomSummaryMemory(
        task.workingDirectory,
        policy.summaryMemoryPath ?? '.botmux/wecom-summary.md',
        memory,
      );
    } catch { /* local memory failure never blocks the admitted reply */ }
  }
}

/**
 * Finish the task's stream with the answer, unless delivery is proactive
 * already; a failed finish makes it proactive. Returns the rendered answer the
 * proactive parts are cut from; undefined when the task lost access on the
 * way (it is revoked).
 */
async function finishStream(bridge: WecomBridge, task: Task, policy: WecomBridgePolicy): Promise<string | undefined> {
  let result = bridge.renderTaskResult(task, policy);
  if (!task.proactive) {
    try {
      await bridge.replyTask(task, result, { streamId: task.streamId, finish: true });
    } catch (error) {
      // 频道 HTTP 不确定（超时/网络/响应丢失）时第一次答复可能已到达：不能再走
      // proactive 重发全文，否则用户收到重复答复。按已收口处理，最多丢这一次。
      if (error instanceof WecomDeliveryUncertainError && task.message.replyContext.topic) {
        return result;
      }
      // Freeze fallback before sending: a partial multipart retry must not replay the full stream.
      task.proactive = true;
      bridge.save();
      if (!bridge.taskAllowed(task)) {
        bridge.revoke(task);
        return undefined;
      }
      result = bridge.renderTaskResult(task, bridge.policy());
      try {
        await bridge.replyTask(task, '结果将通过独立消息发送。', { streamId: task.streamId, finish: true });
      } catch { /* callback unavailable */ }
    }
  }
  return result;
}

/**
 * Proactive delivery of the answer in parts, from the first one not sent yet
 * (`nextPart`, saved after each send). It stops for a revoked, delivered or
 * refused task, and drops the rest once the privacy of the rendering changed.
 */
async function sendProactiveParts(bridge: WecomBridge, task: Task, result: string): Promise<Exclude<TaskStep, 'nextTask'>> {
  // In a group each part says whose it is: the requester's, or — for a task a
  // peer handed over by mentioning this bot — the reply to that peer.
  const head = wecomGroupAnswerHead(task);
  const parts = splitWecomText(result).map(part => task.message.chatType === 'group' ? `${head}\n${part}` : part);
  for (let index = task.nextPart ?? 0; index < parts.length; index++) {
    if (bridge.halted) {
      return 'endTick';
    }
    if (task.revoked || task.delivered) {
      break;
    }
    if (!bridge.taskAllowed(task)) {
      bridge.revoke(task);
      break;
    }
    if (bridge.resultPrivacyKey(bridge.policy()) !== task.renderedPrivacyKey) {
      delete task.renderedResult;
      discardUnsentMentions(task);
      task.delivered = true;
      bridge.save();
      break;
    }
    // 先持久化「本分片已尝试」的意图：若 send 结果未知（超时/响应丢失，可能已
    // 送达），下一 tick 不得从同一分片重发造成重复。
    task.nextPart = index;
    bridge.save();
    try {
      await bridge.sendToTask(task, parts[index]);
    } catch (error) {
      if (error instanceof WecomDeliveryUncertainError) {
        // 可能已送达：推进到下一片并跳过本片段的重放（at-most-once），但继续
        // 投递后续分片；进度已落盘，进程/ tick 中断后也不会重发本片段。
        task.nextPart = index + 1;
        bridge.save();
        continue;
      }
      throw error;
    }
    task.nextPart = index + 1;
    bridge.save();
  }
  return 'proceed';
}
