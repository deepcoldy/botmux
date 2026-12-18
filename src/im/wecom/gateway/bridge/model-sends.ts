/**
 * The messages the model of a running turn sends itself with `botmux send`
 * (cli/native-gateway-send.ts → core/native-gateway-sends.ts), delivered the
 * way Feishu delivers them:
 *
 *  - while the turn's stream card is open, progress is added to the card (in
 *    order, all of it) and the final answer closes the card;
 *  - otherwise every message is one of its own (an auxiliary one always is).
 *
 * Separate messages go straight to the platform. Card frames are written at
 * most every WECOM_MODEL_SEND_CARD_INTERVAL_MS; what arrives in between goes
 * into the next frame.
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
import { renderWecomFinal } from '../presentation.js';
import { wecomGroupAnswerHead } from '../mention-relay.js';
import { clipWecomStreamTail, splitWecomText, WECOM_PROACTIVE_MESSAGE_MAX_BYTES } from '../text-chunks.js';
import { confirmedAdmissionNotice } from './answer-delivery.js';
import { admitCreatedTopicWorker, createTopicTicket, ticketOfMessage, topicWorkerScopeAllows } from './topic-agent.js';
import type { NativeGatewaySendOutcome, NativeGatewaySendSnapshot } from '../../../../core/native-gateway-contract.js';
import type { WecomBridge } from '../bridge.js';
import type { ModelSends, Task } from './types.js';

/** The least time between two card frames written for model progress. */
export const WECOM_MODEL_SEND_CARD_INTERVAL_MS = 2_000;
/** The stream card's per-frame UTF-8 byte bound (the platform limit). */
export const WECOM_CARD_FRAME_MAX_BYTES = 20_000;
/** Bound one task's separate platform calls in one tick; the rest stays pending
 *  for the next tick. This is not a per-turn cap or a cooldown. */
const WECOM_MODEL_SEND_SEPARATE_PER_TICK_MAX = 20;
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

interface SeparateTickBudget {
  remaining: number;
}

interface SeparateContinuation {
  head: string;
  parts: string[];
  nextPart: number;
}

/**
 * Process-only progress of a partially sent message held between ticks by a
 * speculative stop or the per-tick send budget. The durable record stays
 * `attempted`: a restart drops this continuation and reports the message
 * uncertain rather than risking a duplicate part.
 */
const separateContinuations = new WeakMap<Task, Map<string, SeparateContinuation>>();

function separateContinuation(task: Task, id: string): SeparateContinuation | undefined {
  return separateContinuations.get(task)?.get(id);
}

function holdSeparateContinuation(task: Task, id: string, continuation: SeparateContinuation): void {
  let continuations = separateContinuations.get(task);
  if (!continuations) {
    continuations = new Map();
    separateContinuations.set(task, continuations);
  }
  continuations.set(id, continuation);
}

function dropSeparateContinuation(task: Task, id: string): void {
  const continuations = separateContinuations.get(task);
  continuations?.delete(id);
  if (continuations?.size === 0) separateContinuations.delete(task);
}

/** A pending /stop can still be denied. Leave unsent messages in the queue
 *  until the stop is confirmed or rolled back. */
function sendAccess(bridge: WecomBridge, task: Task): 'allow' | 'defer' | 'deny' {
  if (bridge.halted) return 'defer';
  if (task.revoked || !bridge.taskAllowed(task) || bridge.isTaskStopAuthoritative(task)) return 'deny';
  return bridge.isTaskStopPending(task) ? 'defer' : 'allow';
}

/**
 * One message of its own, in platform-sized parts. A failure before the first
 * part reached the platform is a plain failure; one after it, or an
 * unconfirmed part, is uncertain. The chunk budget already accounts for the
 * group final attribution head and the `[i/n]` marker, so every actual
 * transport message stays within the proactive byte budget.
 */
async function sendSeparate(
  bridge: WecomBridge,
  task: Task,
  send: NativeGatewaySendSnapshot,
  budget: SeparateTickBudget,
): Promise<Entry['state'] | 'defer'> {
  const continuation = separateContinuation(task, send.id);
  let head: string;
  let parts: string[];
  if (continuation) {
    // Resume the exact rendering already partly delivered. Re-rendering could
    // change the footer, privacy policy or chunk boundaries between parts.
    head = continuation.head;
    parts = continuation.parts;
  } else {
    const text = send.kind === 'final' ? renderFinal(bridge, task, send.text) : bridge.sanitize(send.text, bridge.policy());
    // The final answer keeps the head a proactive answer has in a group (a
    // handed-over task's names the peer it answers); progress has none.
    head = send.kind === 'final' && task.message.chatType === 'group'
      ? `${wecomGroupAnswerHead(task)}\n`
      : '';
    const chunkBudget = Math.max(
      200,
      WECOM_PROACTIVE_MESSAGE_MAX_BYTES - Buffer.byteLength(head, 'utf8') - PART_MARKER_RESERVE_BYTES,
    );
    parts = splitWecomText(text, chunkBudget);
  }
  for (let index = continuation?.nextPart ?? 0; index < parts.length; index++) {
    if (index > 0) {
      const access = sendAccess(bridge, task);
      if (access === 'defer') {
        // The stop may still be denied. Keep the core entry pending and resume
        // this exact suffix on a later tick; a restart intentionally loses it.
        holdSeparateContinuation(task, send.id, { head, parts, nextPart: index });
        return 'defer';
      }
      // A partial delivery cannot safely be retried as a whole.
      if (access === 'deny') {
        dropSeparateContinuation(task, send.id);
        return 'uncertain';
      }
    }
    if (budget.remaining === 0) {
      // Leave this message and everything after it for the next tick. If a
      // prefix is already out, retain the exact suffix just as for a stop defer.
      holdSeparateContinuation(task, send.id, { head, parts, nextPart: index });
      return 'defer';
    }
    budget.remaining--;
    try {
      await bridge.sendToTask(task, `${head}${parts[index]}`);
    } catch (error) {
      dropSeparateContinuation(task, send.id);
      return index === 0 && !(error instanceof WecomDeliveryUncertainError) ? 'rejected' : 'uncertain';
    }
  }
  dropSeparateContinuation(task, send.id);
  return 'delivered';
}

/** Persist the attempt before sending so a restart cannot duplicate it. */
async function deliverSeparate(
  bridge: WecomBridge,
  task: Task,
  send: NativeGatewaySendSnapshot,
  budget: SeparateTickBudget,
): Promise<'done' | 'defer'> {
  // A card request or the previous fallback message may have been in flight
  // when the task stopped or lost access. Check each message before recording it.
  const continuation = separateContinuation(task, send.id);
  const access = sendAccess(bridge, task);
  if (access === 'defer') return 'defer';
  // With no continuation this message never reached the platform and can be
  // refused outright. A held continuation already delivered a prefix, so an
  // authoritative stop must preserve the partial-delivery outcome instead.
  if (access === 'deny' && !continuation) {
    await refuse(bridge, task, send, 'not_allowed');
    return 'done';
  }
  if (access !== 'deny' && budget.remaining === 0) return 'defer';
  const sends = record(task);
  if (!continuation) {
    sends.settled[send.id] = { kind: send.kind, state: 'attempted', via: 'message' };
    bridge.save();
  }
  let state: Entry['state'] | 'defer';
  if (access === 'deny') {
    dropSeparateContinuation(task, send.id);
    state = 'uncertain';
  } else {
    state = await sendSeparate(bridge, task, send, budget);
  }
  // Stop/budget deferral leaves the durable attempt and the core send unsettled.
  if (state === 'defer') return 'defer';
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
  return 'done';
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
  budget: SeparateTickBudget,
): Promise<'done' | 'defer'> {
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
  return deliverSeparate(bridge, task, send, budget);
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
export async function dispatchModelSends(
  bridge: WecomBridge,
  task: Task,
): Promise<{ cardFrameWritten: boolean; deferred: boolean }> {
  const core = bridge.options.core;
  if (!core.sends || !core.settleSend || task.peer || !task.sessionId || !task.triggerId) {
    return { cardFrameWritten: false, deferred: false };
  }
  const budget: SeparateTickBudget = { remaining: WECOM_MODEL_SEND_SEPARATE_PER_TICK_MAX };
  const pending = await core.sends(task.sessionId, task.triggerId);
  let batch: NativeGatewaySendSnapshot[] = [];
  // Whether a card frame was successfully written this tick; the gateway
  // progress writer suppresses its own frame in the same tick when true, since
  // the model frame already composes the freshest progress text.
  let cardFrameWritten = false;
  // A stop/budget deferral also blocks this tick's automatic progress: it must
  // not overtake an earlier model message that has only partly been delivered.
  let deferred = false;
  const result = () => ({ cardFrameWritten, deferred });
  /** Write the waiting card progress; false when it must stay queued. */
  const flush = async (): Promise<boolean> => {
    if (!batch.length) {
      return true;
    }
    const access = sendAccess(bridge, task);
    if (access === 'defer') {
      deferred = true;
      return false;
    }
    if (access === 'deny') {
      for (const send of batch) await refuse(bridge, task, send, 'not_allowed');
      batch = [];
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
        if (await deliverSeparate(bridge, task, send, budget) === 'defer') {
          deferred = true;
          return false;
        }
      }
    }
    return true;
  };
  for (const send of pending) {
    if (bridge.halted) {
      deferred = true;
      return result();
    }
    const prior = task.modelSends?.settled[send.id];
    if (prior) {
      if (prior.state === 'attempted' && prior.via === 'message' && separateContinuation(task, send.id)) {
        // This process holds the exact unsent suffix of a stop/budget deferral.
        // All other prior attempts keep the at-most-once behavior.
        if (await deliverSeparate(bridge, task, send, budget) === 'defer') {
          deferred = true;
          return result();
        }
      } else {
        await report(bridge, task, send.id, outcomeOf(prior));
      }
      continue;
    }
    if (send.kind === 'progress' && modelStreamCardOpen(task)) {
      batch.push(send);
      continue;
    }
    if (batch.length && !await flush()) {
      // Order holds: nothing goes out before the progress waiting for the card.
      return result();
    }
    const finalInCard = send.kind === 'final' && modelStreamCardOpen(task);
    if (send.kind === 'topic_post' || finalInCard) {
      const access = sendAccess(bridge, task);
      if (access === 'defer') {
        deferred = true;
        return result();
      }
      if (access === 'deny') {
        await refuse(bridge, task, send, 'not_allowed');
        continue;
      }
    }
    // 频道发新帖：不是发给本会话的消息，而是新建一个任务容器。
    if (send.kind === 'topic_post') {
      await deliverTopicPost(bridge, task, send);
      continue;
    }
    if (finalInCard) {
      if (!modelCardFrameDue(task)) {
        return result();
      }
      // A final whose rendered form exceeds the card frame budget must not be
      // clipped into a "delivered" card frame: close the card on progress and
      // send the full answer as chunked separate messages.
      if (Buffer.byteLength(renderFinal(bridge, task, send.text), 'utf8') > WECOM_CARD_FRAME_MAX_BYTES) {
        const overflow = await deliverFinalOverflow(bridge, task, send, budget);
        cardFrameWritten = true;
        if (overflow === 'defer') {
          deferred = true;
          return result();
        }
        continue;
      }
      if (await writeCard(bridge, task, [], send)) {
        cardFrameWritten = true;
        continue;
      }
    }
    if (await deliverSeparate(bridge, task, send, budget) === 'defer') {
      deferred = true;
      return result();
    }
  }
  await flush();
  return result();
}
