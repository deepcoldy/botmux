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
 * WECOM_MODEL_SEND_SEPARATE_MAX per turn, at least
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
import { renderWecomFinal } from '../presentation.js';
import { clipWecomStreamTail, splitWecomText } from '../text-chunks.js';
import { confirmedAdmissionNotice } from './answer-delivery.js';
import type { NativeGatewaySendOutcome, NativeGatewaySendSnapshot } from '../../../../core/native-gateway-contract.js';
import type { WecomBridge } from '../bridge.js';
import type { ModelSends, Task } from './types.js';

/** Messages of their own (progress, auxiliary) one turn may send. */
export const WECOM_MODEL_SEND_SEPARATE_MAX = 20;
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

/** Drop oldest cached card texts until the newest entries fit the cache budget. */
function trimModelCardCache(card: string[]): string[] {
  let bytes = 0;
  for (let index = card.length - 1; index >= 0; index--) {
    bytes += Buffer.byteLength(card[index], 'utf8');
    if (bytes > MODEL_CARD_CACHE_MAX_BYTES) return card.slice(index + 1);
  }
  return card;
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

/**
 * One message of its own, in platform-sized parts. A failure before the first
 * part reached the platform is a plain failure; one after it, or an
 * unconfirmed part, is uncertain.
 */
async function sendSeparate(bridge: WecomBridge, task: Task, send: NativeGatewaySendSnapshot): Promise<Entry['state']> {
  const text = send.kind === 'final' ? renderFinal(bridge, task, send.text) : bridge.sanitize(send.text, bridge.policy());
  // The final answer keeps the head a proactive answer has in a group; progress has none.
  const head = send.kind === 'final' && task.message.chatType === 'group'
    ? `用户 ${task.message.userId.slice(0, 256)} 的任务结果：\n`
    : '';
  const parts = splitWecomText(text);
  for (let index = 0; index < parts.length; index++) {
    try {
      await bridge.options.transport.send(bridge.recipient(task), `${head}${parts[index]}`);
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
    if (sends.separate.length >= WECOM_MODEL_SEND_SEPARATE_MAX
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
  for (const send of [...batch, ...final ? [final] : []]) {
    sends.settled[send.id] = { kind: send.kind, state: 'attempted', via: 'card' };
  }
  // The ordered cache gains the new progress texts; the frame is composed from
  // the candidate list so a rejected frame leaves the persisted cache untouched.
  const nextCard = [...sends.card, ...batch.map(send => bridge.sanitize(send.text, policy))];
  const text = final
    ? clipWecomStreamTail(renderFinal(bridge, task, final.text), WECOM_CARD_FRAME_MAX_BYTES)
    : composeStreamFrame(bridge, { ...task, modelSends: { ...sends, card: nextCard } });
  bridge.save();
  let state: Entry['state'];
  try {
    await bridge.replyTask(task, text, { streamId: task.streamId, finish: !!final });
    state = 'delivered';
  } catch (error) {
    state = error instanceof WecomDeliveryUncertainError ? 'uncertain' : 'rejected';
  }
  if (state === 'rejected') {
    // Nothing reached the card: forget the attempt, the card is gone for good.
    for (const send of [...batch, ...final ? [final] : []]) {
      delete sends.settled[send.id];
    }
    task.proactive = true;
    bridge.save();
    return false;
  }
  sends.card = trimModelCardCache(nextCard);
  sends.lastCardAt = Date.now();
  task.streamFrameAcknowledged = true;
  if (final) {
    sends.final = state === 'delivered' ? 'delivered' : 'uncertain';
    sends.finalInCard = true;
    if (state === 'delivered') {
      sends.finalText = final.text;
    }
  }
  for (const send of [...batch, ...final ? [final] : []]) {
    sends.settled[send.id].state = state;
  }
  bridge.save();
  for (const send of [...batch, ...final ? [final] : []]) {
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
 * The model's messages of a running turn: those already recorded are only
 * reported again (an acknowledgement was lost, or the gateway restarted), the
 * new ones delivered in order. Progress for the open card waits, in order, for
 * the card's next frame time; nothing after it goes out before it.
 */
export async function dispatchModelSends(bridge: WecomBridge, task: Task): Promise<void> {
  const core = bridge.options.core;
  if (!core.sends || !core.settleSend || task.peer || !task.sessionId || !task.triggerId) {
    return;
  }
  const pending = await core.sends(task.sessionId, task.triggerId);
  let batch: NativeGatewaySendSnapshot[] = [];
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
    if (!await writeCard(bridge, task, taken)) {
      for (const send of taken) {
        await deliverSeparate(bridge, task, send);
      }
    }
    return true;
  };
  for (const send of pending) {
    if (bridge.halted) {
      return;
    }
    const prior = task.modelSends?.settled[send.id];
    if (prior) {
      await report(bridge, task, send.id, outcomeOf(prior));
      continue;
    }
    if (task.revoked || task.stopRequested || !bridge.taskAllowed(task)) {
      await refuse(bridge, task, send, 'not_allowed');
      continue;
    }
    if (send.kind === 'progress' && modelStreamCardOpen(task)) {
      batch.push(send);
      continue;
    }
    if (!await flush()) {
      // Order holds: nothing goes out before the progress waiting for the card.
      return;
    }
    if (send.kind === 'final' && modelStreamCardOpen(task)) {
      if (!modelCardFrameDue(task)) {
        return;
      }
      // A final whose rendered form exceeds the card frame budget must not be
      // clipped into a "delivered" card frame: close the card on progress and
      // send the full answer as chunked separate messages.
      if (Buffer.byteLength(renderFinal(bridge, task, send.text), 'utf8') > WECOM_CARD_FRAME_MAX_BYTES) {
        await deliverFinalOverflow(bridge, task, send);
        continue;
      }
      if (await writeCard(bridge, task, [], send)) {
        continue;
      }
    }
    await deliverSeparate(bridge, task, send);
  }
  await flush();
}
