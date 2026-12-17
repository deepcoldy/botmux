/**
 * The messages the model of a running turn sends itself with `botmux send`
 * (cli/native-gateway-send.ts → core/native-gateway-sends.ts), delivered the
 * way Feishu delivers them:
 *
 *  - while the turn's stream card is open, progress is added to the card (in
 *    order, all of it) and the final answer closes the card;
 *  - otherwise every message is one of its own (an auxiliary one always is).
 *
 * Messages of their own are rate limited — never the final answer: at most
 * the connection's progressMessageLimit per turn (default WECOM_MODEL_SEND_SEPARATE_MAX), at least
 * WECOM_MODEL_SEND_SEPARATE_INTERVAL_MS apart. Card frames are written at most
 * every WECOM_MODEL_SEND_CARD_INTERVAL_MS; what arrives in between goes into
 * the next frame.
 *
 * Every message is recorded (`attempted`) before the platform is asked and is
 * never asked twice: a message whose send may have reached the platform is
 * reported uncertain, and the model is told not to send it again. The end of
 * the turn reads the record (answer-delivery.ts).
 *
 * Functions here take the bridge as their first argument and run on its lane,
 * inside the tick.
 */
import { WecomDeliveryUncertainError } from '../../protocol/types.js';
import { DEFAULT_PROGRESS_MESSAGE_LIMIT as WECOM_MODEL_SEND_SEPARATE_MAX } from '../../../../core/native-gateway-progress-limit.js';
import { renderWecomFinal } from '../presentation.js';
import { wecomGroupAnswerHead } from '../mention-relay.js';
import { clipWecomStreamTail, splitWecomText, WECOM_PROACTIVE_MESSAGE_MAX_BYTES } from '../text-chunks.js';
import { confirmedAdmissionNotice } from './answer-delivery.js';
import { admitCreatedTopicWorker, createTopicTicket, ticketOfMessage, topicWorkerScopeAllows } from './topic-agent.js';
import type { NativeGatewaySendOutcome, NativeGatewaySendSnapshot } from '../../../../core/native-gateway-contract.js';
import type { WecomBridge } from '../bridge.js';
import type { ModelSends, Task } from './types.js';

/** Default budget for standalone progress and auxiliary messages in one turn. */
export { WECOM_MODEL_SEND_SEPARATE_MAX };
/** The least time between two of them. */
export const WECOM_MODEL_SEND_SEPARATE_INTERVAL_MS = 10_000;
/** The least time between two card frames written for model progress. */
export const WECOM_MODEL_SEND_CARD_INTERVAL_MS = 2_000;
/** The stream card's per-frame UTF-8 byte bound (the platform limit). */
export const WECOM_CARD_FRAME_MAX_BYTES = 20_000;
/** Keep the persisted model-card cache within this many bytes of newest text
 *  (room left for the gateway progress line inside one 20KB frame). */
const MODEL_CARD_CACHE_MAX_BYTES = 16_000;

type Entry = ModelSends['settled'][string];

function record(task: Task): ModelSends {
  return task.modelSends ??= { settled: {}, card: [], separate: [] };
}

/** Whether the turn's stream card still takes model messages now. */
export function modelStreamCardOpen(task: Task): boolean {
  return !task.proactive
    && !task.modelSends?.finalInCard
    && !task.modelSends?.cardClosed
    && confirmedAdmissionNotice(task) === 'stream';
}

/** Whether the shared card frame interval has elapsed since the last frame
 *  written by either the model sender or the gateway progress writer. */
export function modelCardFrameDue(task: Task, now: number = Date.now()): boolean {
  return now - (task.modelSends?.lastCardAt ?? 0) >= WECOM_MODEL_SEND_CARD_INTERVAL_MS;
}

/** Drop oldest cached card texts until the newest entries fit the cache budget.
 *  A single oversized newest entry keeps its deliverable tail instead of being
 *  dropped wholesale (the frame itself is tail-clipped per frame anyway). */
function trimModelCardCache(card: string[]): string[] {
  let bytes = 0;
  const kept: string[] = [];
  for (let index = card.length - 1; index >= 0; index--) {
    const entry = card[index] ?? '';
    const size = Buffer.byteLength(entry, 'utf8');
    if (bytes + size <= MODEL_CARD_CACHE_MAX_BYTES) {
      kept.push(entry);
      bytes += size;
      continue;
    }
    const remaining = MODEL_CARD_CACHE_MAX_BYTES - bytes;
    if (remaining > 0) {
      kept.push(clipWecomStreamTail(entry, remaining));
    }
    break;
  }
  return kept.reverse();
}

/**
 * The stream card's text: the model's accumulated progress, then what the
 * gateway shows of the turn's execution (running-turn.ts recordProgress) —
 * neither frame writer may wipe the other's part. The combined frame is
 * re-sanitized with the CURRENT policy (a privacy switch mid-turn must redact
 * text cached under the old policy) and tail-clipped to the byte budget so the
 * newest content survives.
 */
export function composeStreamFrame(bridge: WecomBridge, task: Task): string {
  const raw = [
    ...(task.modelSends?.card ?? []),
    task.progressText ?? '',
  ].filter(Boolean).join('\n\n') || '正在处理…';
  return clipWecomStreamTail(bridge.sanitize(raw, bridge.policy()), WECOM_CARD_FRAME_MAX_BYTES);
}

/**
 * The stream card's raw composition (no policy sanitize), tail-clipped. Kept
 * for callers that compose before sanitizing; production frame emission goes
 * through {@link composeStreamFrame}.
 */
export function wecomStreamFrame(task: Task): string {
  return clipWecomStreamTail(
    [...task.modelSends?.card ?? [], task.progressText ?? ''].filter(Boolean).join('\n\n') || '正在处理…',
    WECOM_CARD_FRAME_MAX_BYTES,
  );
}

/** What the core is told for a recorded message. An `attempted` one may have reached the platform. */
function outcomeOf(entry: Entry): NativeGatewaySendOutcome {
  if (entry.state === 'delivered') {
    if (entry.via === 'topic_post') {
      return { status: 'delivered', via: 'topic_post', postId: entry.postId ?? '' };
    }
    return { status: 'delivered', via: entry.via ?? 'message' };
  }
  if (entry.state === 'rejected') {
    return { status: 'rejected', reason: entry.reason ?? 'send_failed' };
  }
  return { status: 'uncertain' };
}

async function report(bridge: WecomBridge, task: Task, id: string, outcome: NativeGatewaySendOutcome): Promise<void> {
  try {
    await bridge.options.core.settleSend!(task.sessionId!, { triggerId: task.triggerId!, id, outcome });
  } catch { /* the core lists it again next tick, and it is reported again from the record */ }
}

/** Settle one message without asking the platform. */
async function refuse(
  bridge: WecomBridge,
  task: Task,
  send: NativeGatewaySendSnapshot,
  reason: NonNullable<Entry['reason']>,
): Promise<void> {
  record(task).settled[send.id] = { kind: send.kind, state: 'rejected', reason };
  bridge.save();
  await report(bridge, task, send.id, { status: 'rejected', reason });
}

/** The final answer as the group sees it: rendered like the gateway's own final answer. */
function renderFinal(bridge: WecomBridge, task: Task, text: string): string {
  const policy = bridge.policy();
  return bridge.sanitize(renderWecomFinal(bridge.sanitize(text, policy), policy, {
    elapsedMs: task.createdAt ? Date.now() - task.createdAt : undefined,
    model: task.model,
    recipient: task.message.userId,
  }), policy);
}

/** Reserve for the `[i/n]\n` part marker added by splitWecomText on multi-part messages. */
const PART_MARKER_RESERVE_BYTES = 16;

/**
 * One message of its own, in platform-sized parts. A failure before the first
 * part reached the platform is a plain failure; one after it, or an
 * unconfirmed part, is uncertain. The chunk budget already accounts for the
 * group final attribution head and the `[i/n]` marker, so every actual
 * transport message stays within the proactive byte budget.
 */
async function sendSeparate(bridge: WecomBridge, task: Task, send: NativeGatewaySendSnapshot): Promise<Entry['state']> {
  const text = send.kind === 'final' ? renderFinal(bridge, task, send.text) : bridge.sanitize(send.text, bridge.policy());
  // The final answer keeps the head a proactive answer has in a group (a
  // handed-over task's names the peer it answers); progress has none.
  const head = send.kind === 'final' && task.message.chatType === 'group'
    ? `${wecomGroupAnswerHead(task)}\n`
    : '';
  const chunkBudget = Math.max(
    200,
    WECOM_PROACTIVE_MESSAGE_MAX_BYTES - Buffer.byteLength(head, 'utf8') - PART_MARKER_RESERVE_BYTES,
  );
  const parts = splitWecomText(text, chunkBudget);
  for (let index = 0; index < parts.length; index++) {
    try {
      await bridge.sendToTask(task, `${head}${parts[index]}`);
    } catch (error) {
      return index === 0 && !(error instanceof WecomDeliveryUncertainError) ? 'rejected' : 'uncertain';
    }
  }
  return 'delivered';
}

/** Deliver one message as one of its own, rate limited unless it is the final answer. */
async function deliverSeparate(bridge: WecomBridge, task: Task, send: NativeGatewaySendSnapshot): Promise<void> {
  const sends = record(task);
  const now = Date.now();
  if (send.kind !== 'final') {
    const last = sends.separate.at(-1);
    const limit = bridge.policy().progressMessageLimit ?? WECOM_MODEL_SEND_SEPARATE_MAX;
    if (sends.separate.length >= limit
      || (last !== undefined && now - last < WECOM_MODEL_SEND_SEPARATE_INTERVAL_MS)) {
      await refuse(bridge, task, send, 'rate_limited');
      return;
    }
  }
  sends.settled[send.id] = { kind: send.kind, state: 'attempted', via: 'message' };
  if (send.kind !== 'final') {
    sends.separate.push(now);
  }
  bridge.save();
  const state = await sendSeparate(bridge, task, send);
  const entry = sends.settled[send.id];
  entry.state = state;
  if (state === 'rejected') {
    entry.reason = 'send_failed';
  }
  if (send.kind === 'final' && state !== 'rejected') {
    sends.final = state === 'delivered' ? 'delivered' : 'uncertain';
    if (state === 'delivered') {
      // Raw model text (the separate message carries the rendered head/footer);
      // adopted into task.result at settlement for summary/history consumers.
      sends.finalText = send.text;
    }
  }
  bridge.save();
  await report(bridge, task, send.id, outcomeOf(entry));
}

/**
 * Write the open card once for `batch` (progress) and/or close it with `final`.
 * False when the card took nothing: the platform refused the frame, so the card
 * is gone (its callback expired) and the messages go out as their own.
 */
async function writeCard(
  bridge: WecomBridge,
  task: Task,
  batch: NativeGatewaySendSnapshot[],
  final?: NativeGatewaySendSnapshot,
): Promise<boolean> {
  const sends = record(task);
  const policy = bridge.policy();
  const newSends = [...batch, ...final ? [final] : []];
  for (const send of newSends) {
    sends.settled[send.id] = { kind: send.kind, state: 'attempted', via: 'card' };
  }
  const previousCard = sends.card;
  const nextCard = [...sends.card, ...batch.map(send => bridge.sanitize(send.text, policy))];
  const text = final
    ? clipWecomStreamTail(renderFinal(bridge, task, final.text), WECOM_CARD_FRAME_MAX_BYTES)
    : composeStreamFrame(bridge, { ...task, modelSends: { ...sends, card: nextCard } });
  // Persist the candidate composition BEFORE the platform call: if the process
  // dies after the platform accepted the frame, restart keeps the composition
  // (the attempted message is reported uncertain and is never re-sent).
  sends.card = trimModelCardCache(nextCard);
  bridge.save();
  // Every new BATCH message must be fully visible in the emitted frame. Tail
  // clipping must not turn a model message into one marked delivered via card
  // while its text was actually cut away; such a batch goes out as separate
  // messages instead. (The final path is bounded by the caller's byte check.)
  const batchVisible = batch.every(send => text.includes(bridge.sanitize(send.text, policy)));
  if (!batchVisible) {
    for (const send of newSends) {
      delete sends.settled[send.id];
    }
    sends.card = previousCard;
    bridge.save();
    return false;
  }
  let state: Entry['state'];
  try {
    await bridge.replyTask(task, text, { streamId: task.streamId, finish: !!final });
    state = 'delivered';
  } catch (error) {
    state = error instanceof WecomDeliveryUncertainError ? 'uncertain' : 'rejected';
  }
  if (state === 'rejected') {
    // Nothing reached the card: forget the attempt, restore the old cache, the
    // card is gone for good and the messages go out as their own.
    for (const send of newSends) {
      delete sends.settled[send.id];
    }
    sends.card = previousCard;
    task.proactive = true;
    bridge.save();
    return false;
  }
  // delivered or uncertain: keep the persisted candidate card (an uncertain
  // frame may have reached the platform, so its composition must survive).
  sends.lastCardAt = Date.now();
  task.streamFrameAcknowledged = true;
  if (final) {
    sends.final = state === 'delivered' ? 'delivered' : 'uncertain';
    sends.finalInCard = true;
    if (state === 'delivered') {
      sends.finalText = final.text;
    }
  }
  for (const send of newSends) {
    sends.settled[send.id].state = state;
  }
  bridge.save();
  for (const send of newSends) {
    await report(bridge, task, send.id, outcomeOf(sends.settled[send.id]));
  }
  return true;
}

/**
 * A final whose rendered text exceeds one card frame's byte budget must never
 * be written to the card and confirmed delivered: the frame clip would drop
 * the tail while the turn-end fallback suppresses the whole turn output, so
 * the end of the answer would be lost. Close the card on the accumulated
 * progress frame, then deliver the full final as platform-sized separate
 * messages (splitWecomText chunks at the proactive-message budget).
 */
async function deliverFinalOverflow(
  bridge: WecomBridge,
  task: Task,
  send: NativeGatewaySendSnapshot,
): Promise<void> {
  const sends = record(task);
  try {
    await bridge.replyTask(task, composeStreamFrame(bridge, task), {
      streamId: task.streamId,
      finish: true,
    });
    sends.lastCardAt = Date.now();
    task.streamFrameAcknowledged = true;
  } catch (error) {
    // A definite refusal means the card is gone; the separate delivery is the
    // fallback anyway. An uncertain close may have landed; do not mark proactive.
    if (!(error instanceof WecomDeliveryUncertainError)) {
      task.proactive = true;
    }
  }
  sends.cardClosed = true;
  bridge.save();
  await deliverSeparate(bridge, task, send);
}

/**
 * A channel post the model asked for (`botmux topic post`): create the post,
 * bind it as a ticket, and report the post id back so the model can tell the
 * user which post/ticket continues the work.
 *
 * Only a channel task can do this: a private chat or a group has no post to
 * create. The ticket binding lives in the bridge state (bridge/topic-agent.ts).
 */
async function deliverTopicPost(
  bridge: WecomBridge,
  task: Task,
  send: NativeGatewaySendSnapshot,
): Promise<void> {
  const ticketId = ticketOfMessage.call(bridge, task.message)?.ticketId;
  const config = bridge.policy().topicAgent;
  const topic = task.message.replyContext.topic;
  // 出站建单同样受来源/目标频道范围约束：仅全局 enabled 不够，被 entryTopicIds
  // 排除的来源频道不得借模型 --topic-post 建帖/启动 Worker（不能只靠 Worker 侧兜底）。
  const targetTopicId = config?.workerTopicId ?? topic?.topicId;
  const sourceAllowed = !!topic && !!config?.enabled && topicWorkerScopeAllows(config, topic.topicId);
  const targetAllowed = !!targetTopicId && topicWorkerScopeAllows(config, targetTopicId);
  if (!topic || !config?.enabled || !bridge.options.transport.sendTopicPost || !sourceAllowed || !targetAllowed) {
    await refuse(bridge, task, send, 'not_allowed');
    return;
  }
  // 所有频道出站内容都走当前策略脱敏（hideLocalAddresses 等），与普通答复一致；
  // workerBrief 保留模型原文作为 CLI 输入，不做脱敏。
  const safeText = bridge.sanitize(send.text);
  const safeTitle = send.title ? bridge.sanitize(send.title) : undefined;
  const base = ticketId ? `**[${ticketId}]** ${safeText}` : safeText;
  const content = safeTitle ? `## ${safeTitle}\n\n${base}` : base;
  // At most once, as every model send: recorded before the platform call, so a
  // restart between the post and its record reports `uncertain` on replay
  // instead of opening a second post.
  const sends = record(task);
  sends.settled[send.id] = { kind: 'topic_post', state: 'attempted', via: 'topic_post' };
  bridge.save();
  let postId = '';
  try {
    const ticket = await createTopicTicket.call(bridge, {
      topicId: topic.topicId,
      content,
      title: safeTitle,
      ownerUserId: task.message.userId,
      sourcePostId: topic.postId,
      workerBrief: send.text,
      config,
    }, (topicId, text) => bridge.options.transport.sendTopicPost!(topicId, text));
    postId = ticket?.postId ?? '';
    if (!postId) {
      // 平台返回成功但没给 post_id：帖子是否已建不确定，按 uncertain 收口，
      // 不标 send_failed 诱导模型重试导致重复发帖。
      sends.settled[send.id] = { kind: 'topic_post', state: 'uncertain', via: 'topic_post' };
      bridge.save();
      await report(bridge, task, send.id, { status: 'uncertain' });
      return;
    }
    if (ticket) {
      // 帖子已建立：把工单号作为第一条回复贴回去，用户在原帖下就能看到。
      const notice = bridge.sanitize(
        `已开新帖跟进：**${ticket.ticketId} · ${ticket.title}**（帖子 ${postId.slice(0, 12)}…）。之后在那个帖子下继续即可。`,
      );
      await bridge.options.transport.replyToTopic?.(topic, notice).catch(() => {});
      // 闭环：为新帖显式受理一条 worker 任务，让自包含简报真正被执行。
      admitCreatedTopicWorker.call(bridge, ticket, send.text, task.message.userId);
    }
  } catch (error) {
    if (error instanceof WecomDeliveryUncertainError) {
      // 实际发送请求的结果未知（网络/超时/响应丢失）：帖子可能已建。按 uncertain
      // 收口并保留 attempted，重放只报 uncertain，绝不再发一帖。
      sends.settled[send.id] = { kind: 'topic_post', state: 'uncertain', via: 'topic_post' };
      bridge.save();
      await report(bridge, task, send.id, { status: 'uncertain' });
      return;
    }
    // 确定失败：平台明确 errcode 拒绝，或 token 获取等「零写入」预写错误。
    // 可按 send_failed 让模型修正后安全重试。
    await refuse(bridge, task, send, 'send_failed');
    return;
  }
  sends.settled[send.id] = { kind: 'topic_post', state: 'delivered', via: 'topic_post', postId };
  bridge.save();
  await report(bridge, task, send.id, { status: 'delivered', via: 'topic_post', postId });
}

/**
 * The model's messages of a running turn: those already recorded are only
 * reported again (an acknowledgement was lost, or the gateway restarted), the
 * new ones delivered in order. Progress for the open card waits, in order, for
 * the card's next frame time; nothing after it goes out before it.
 */
export async function dispatchModelSends(bridge: WecomBridge, task: Task): Promise<boolean> {
  const core = bridge.options.core;
  if (!core.sends || !core.settleSend || task.peer || !task.sessionId || !task.triggerId) {
    return false;
  }
  const pending = await core.sends(task.sessionId, task.triggerId);
  let batch: NativeGatewaySendSnapshot[] = [];
  // Whether a card frame was successfully written this tick; the gateway
  // progress writer suppresses its own frame in the same tick when true, since
  // the model frame already composes the freshest progress text.
  let cardFrameWritten = false;
  /** Write the waiting card progress; false when it must wait for the next frame time. */
  const flush = async (): Promise<boolean> => {
    if (!batch.length) {
      return true;
    }
    if (!modelCardFrameDue(task)) {
      return false;
    }
    const taken = batch;
    batch = [];
    if (await writeCard(bridge, task, taken)) {
      cardFrameWritten = true;
    } else {
      for (const send of taken) {
        await deliverSeparate(bridge, task, send);
      }
    }
    return true;
  };
  for (const send of pending) {
    if (bridge.halted) {
      return cardFrameWritten;
    }
    const prior = task.modelSends?.settled[send.id];
    if (prior) {
      await report(bridge, task, send.id, outcomeOf(prior));
      continue;
    }
    if (task.revoked || !bridge.taskAllowed(task)) {
      await refuse(bridge, task, send, 'not_allowed');
      continue;
    }
    if (bridge.isTaskStopAuthoritative(task)) {
      // A lane-confirmed/host stop: settle the send as not_allowed.
      await refuse(bridge, task, send, 'not_allowed');
      continue;
    }
    if (bridge.isTaskStopPending(task)) {
      // The off-lane /stop is still awaiting lane confirmation. Refusing here is
      // a permanent settlement that a later denial cannot undo, so leave the send
      // unsettled: a later tick delivers it after rollback, or the committed stop
      // settles it as not_allowed.
      continue;
    }
    if (send.kind === 'progress' && modelStreamCardOpen(task)) {
      batch.push(send);
      continue;
    }
    if (!await flush()) {
      // Order holds: nothing goes out before the progress waiting for the card.
      return cardFrameWritten;
    }
    // 频道发新帖：不是发给本会话的消息，而是新建一个任务容器。
    if (send.kind === 'topic_post') {
      await deliverTopicPost(bridge, task, send);
      continue;
    }
    if (send.kind === 'final' && modelStreamCardOpen(task)) {
      if (!modelCardFrameDue(task)) {
        return cardFrameWritten;
      }
      // A final whose rendered form exceeds the card frame budget must not be
      // clipped into a "delivered" card frame: close the card on progress and
      // send the full answer as chunked separate messages.
      if (Buffer.byteLength(renderFinal(bridge, task, send.text), 'utf8') > WECOM_CARD_FRAME_MAX_BYTES) {
        await deliverFinalOverflow(bridge, task, send);
        cardFrameWritten = true;
        continue;
      }
      if (await writeCard(bridge, task, [], send)) {
        cardFrameWritten = true;
        continue;
      }
    }
    await deliverSeparate(bridge, task, send);
  }
  await flush();
  return cardFrameWritten;
}
