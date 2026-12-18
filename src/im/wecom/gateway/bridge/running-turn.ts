/**
 * A running turn's part of a tick (tick.ts): its CLI asks, its progress, the
 * quota-limit hand-over to a peer, and the long-task and no-progress reminders.
 *
 * Functions here take the bridge as their first argument and run on its lane,
 * inside the tick.
 */
import { createHash } from 'node:crypto';
import { dispatchWecomAsks, type NativeAskCore } from '../native-ask.js';
import type { TriggerResponse } from '../../../../services/trigger-types.js';
import { type WecomProgress, renderWecomProgress } from '../presentation.js';
import { wecomProgressEnabled } from '../../config/message-config.js';
import { splitWecomText, clipWecomStream } from '../text-chunks.js';
import { deliverLatchedNotice } from './outbox.js';
import { composeStreamFrame, dispatchModelSends } from './model-sends.js';
import type { WecomBridge } from '../bridge.js';
import type { Task, WecomBridgePolicy } from './types.js';

/** Ask dispatches of one tick: whether one succeeded, whether one failed. */
export interface AskDispatches {
  dispatched: boolean;
  failed: boolean;
}

/**
 * Interrupt the task's turn, through its peer once handed over. A failure is
 * ignored: a revoked task never resumes either way, and a turn that completed
 * meanwhile can reject the interrupt (its result is kept).
 */
export async function interruptTurn(bridge: WecomBridge, task: Task): Promise<void> {
  try {
    if (task.peer) {
      await bridge.peerCall(task, 'interrupt');
    } else {
      await bridge.options.core.interrupt(task.sessionId!, task.triggerId!);
    }
  } catch { /* see above */ }
}

/** A turn still running: its asks, its progress, the quota hand-over, the reminders. */
export async function whileRunning(bridge: WecomBridge, task: Task, asks: AskDispatches): Promise<void> {
  if (!task.peer
    && bridge.options.core.asks
    && bridge.options.core.answerAsk
    && bridge.options.transport.sendCard) {
    await dispatchAsks(bridge, task, asks);
  }
  // Fetch the turn's execution progress first. The policy snapshot is read
  // ONLY after the await resolves: a Dashboard/config change landing while the
  // progress API is in flight (the privacy/cot hot-switch timing test) must
  // apply to the frame rendered this tick, not to a stale pre-await snapshot.
  let progress: WecomProgress | undefined;
  try {
    if (!task.peer) {
      progress = await bridge.options.core.progress?.(task.sessionId!, task.triggerId!);
    }
  } catch { /* external cores can lack this optional authenticated endpoint */ }
  const policy = bridge.policy();
  // Prepare the progress text BEFORE model sends compose their card frames, so
  // a model frame written this tick already carries the freshest progress and
  // the two writers do not emit two frames within the card interval in one tick.
  const progressValid = !!progress
    && progress.turnId === task.triggerId
    && (!task.progressGeneration || progress.workerGeneration >= task.progressGeneration);
  let prepared: { presentation: string; changed: boolean; hadPrevious: boolean; previous: string } | undefined;
  if (progressValid && progress) {
    prepared = prepareProgressText(bridge, task, progress, policy);
  }
  let modelCardFrameWritten = false;
  let modelSendDeferred = false;
  try {
    const dispatched = await dispatchModelSends(bridge, task);
    modelCardFrameWritten = dispatched.cardFrameWritten;
    modelSendDeferred = dispatched.deferred;
  } catch (error) {
    // One failed poll skips this tick's model messages only; they are listed again next tick.
    if (bridge.poisoned) {
      throw error;
    }
  }
  if (task.revoked || task.delivered || !bridge.taskAllowed(task)) {
    if (!task.revoked) {
      bridge.revoke(task);
    }
    await interruptTurn(bridge, task);
    return;
  }
  const fallback = policy.quotaFallbackBot;
  // A target that does not accept this connection (peer trust), or whose
  // gateway is not running, is not asked: the turn is not interrupted,
  // and its limit result reaches the user as usual.
  if (!task.peer
    && !task.stopRequested
    && progress?.limit
    && fallback?.enabled
    && fallback.peerId
    && fallback.kinds.includes(progress.limit.kind)
    && !task.fallbackIntent
    && bridge.peerAccepted(fallback.peerId, 'fallback')
    && bridge.peerOnline(fallback.peerId)) {
    await handOverToPeer(bridge, task, fallback, progress.limit.key);
    return;
  }
  // A deferred model send blocks BOTH automatic-progress transports: neither a
  // unified frame nor a legacy standalone message may overtake its unsent suffix.
  // If no model frame already carried this presentation, roll its cursor back so
  // the next identical poll retries after the model queue has resumed.
  if (modelSendDeferred && !modelCardFrameWritten && progressValid && prepared?.changed) {
    task.progressText = prepared.previous;
  }
  if (!modelSendDeferred && progressValid && prepared?.changed && (prepared.presentation || prepared.hadPrevious)) {
    try {
      await emitProgressFrame(bridge, task, prepared.presentation, policy, {
        // The model dispatch already wrote this tick's card frame (composed with
        // the same fresh progress presentation): do not write a second frame.
        suppressCardFrame: modelCardFrameWritten,
      });
    } catch (error) {
      // Emission failed transiently (platform reject/timeout). prepare() already
      // advanced task.progressText to the new presentation; roll it back so the
      // next identical poll sees changed=true and retries the frame instead of
      // permanently skipping this progress update. The error still propagates to
      // the tick boundary's existing non-poisoned swallow.
      task.progressText = prepared.previous;
      throw error;
    }
  }
  if (progress) {
    await bridge.reminders.longTask(task, progress);
  } else {
    bridge.reminders.clearLongTask(task);
  }
  if (noProgressNoticeDue(bridge, task)) {
    await sendNoProgressNotice(bridge, task);
  }
  bridge.save();
}

/** The CLI asks of a running turn, as ask cards (native-ask.ts). */
async function dispatchAsks(bridge: WecomBridge, task: Task, asks: AskDispatches): Promise<void> {
  // A failure here skips this tick's asks only: progress, the quota
  // fallback and the reminders still run (an external core may reject
  // the asks endpoints on every tick).
  try {
    await dispatchWecomAsks({
      state: bridge.state,
      core: bridge.options.core as NativeAskCore,
      sessionId: task.sessionId!,
      triggerId: task.triggerId!,
      message: task.message,
      save: () => bridge.save(),
      allowed: () => !bridge.halted && !task.revoked && !task.stopRequested && bridge.taskAllowed(task),
      // An ask card is a message of its own, not a template card attached to
      // the reply stream (stream_with_template_card): attached mid-turn, the
      // stream stopped rendering at its last frame in the client and the card
      // never showed, with no error from the platform (live, 2026-12-09).
      sendCard: (recipient, card) => bridge.sendCard(recipient, card),
      // 频道没有可投递到频道 ID 的模板卡入口：把提问以文本发到任务帖子下，
      // 并与普通出站内容一样过 hideLocalAddresses 脱敏。
      sendText: text => bridge.sendToTask(task, bridge.sanitize(text)),
    });
    asks.dispatched = true;
  } catch (error) {
    if (bridge.poisoned) {
      throw error;
    }
    asks.failed = true;
    if (!bridge.asksFailureLogged) {
      bridge.asksFailureLogged = true;
      const reason = error instanceof Error && !/secret|token|https?:/i.test(error.message)
        ? `：${error.message.slice(0, 200)}`
        : '';
      (bridge.options.log ?? (line => console.error(line)))(
        `[wecom] CLI 提问暂不可读取或回报，跳过提问卡片，进度与提醒照常${reason}`,
      );
    }
  }
}

/**
 * Hand a turn that hit a quota limit over to the configured peer, at most once:
 * the intent is saved, the turn interrupted, the peer asked, and only then the
 * user told. Any failure leaves the intent uncertain; nothing is retried.
 */
async function handOverToPeer(
  bridge: WecomBridge,
  task: Task,
  fallback: NonNullable<WecomBridgePolicy['quotaFallbackBot']>,
  limitKey: string,
): Promise<void> {
  const id = `handoff_${task.streamId.slice(0, 48)}`;
  task.fallbackIntent = { id, peerId: fallback.peerId!, status: 'pending', limitKey };
  bridge.save();
  try {
    await bridge.options.core.interrupt(task.sessionId!, task.triggerId!);
    // A speculative pending /stop must not permanently cancel the at-most-once
    // quota hand-over; only a lane-confirmed/host stop (or revocation/loss of
    // access) is authoritative. A later denied /stop then leaves the hand-over intact.
    if (task.revoked || !bridge.taskAllowed(task) || bridge.isTaskStopAuthoritative(task)) {
      task.fallbackIntent.status = 'cancelled';
      bridge.save();
      return;
    }
    const accepted = await bridge.sendPeer(fallback.peerId!, {
      ...bridge.peerBody(fallback.peerId!, task.message, 'fallback', id),
      request: task.request,
    }) as unknown as TriggerResponse;
    if (!accepted.ok || !accepted.target?.sessionId || !accepted.triggerId) {
      throw new Error();
    }
    task.peer = {
      id: fallback.peerId!,
      requestId: id,
      sessionId: accepted.target.sessionId,
      triggerId: accepted.triggerId,
    };
    task.fallbackIntent.status = 'accepted';
    bridge.save();
    if (task.revoked || !bridge.taskAllowed(task) || bridge.isTaskStopAuthoritative(task)) {
      await bridge.peerCall(task, 'interrupt');
      return;
    }
    // 通知是 best-effort：peer 已 accepted，通知发送失败不能把 accepted 降级成
    // uncertain（否则会误导重放/状态）。频道任务回到帖子下，而非按频道 ID 直发。
    try {
      await bridge.sendToTask(
        task,
        fallback.message || '当前任务已由已授权的本机备用 Bot 接纳；结果仍由本 Bot 返回。',
      );
    } catch { /* 接受事实已落盘，通知可由后续提醒/结果覆盖 */ }
  } catch {
    task.fallbackIntent.status = 'uncertain';
    bridge.save();
  }
}

/**
 * Bookkeeping for one core progress poll and render its PRESENTATION under the
 * tick's current policy (cot/goal gating in render + address redaction). The
 * sanitized presentation is published into `task.progressText` BEFORE model
 * sends compose their card frames this tick, so a model frame written this
 * tick already carries the freshest progress. Change detection compares the
 * current presentation with the last stored one: identical core progress with
 * only a presentation-policy change (e.g. hideLocalAddresses toggled) still
 * produces a new frame, while an unchanged presentation does not resend.
 */
function prepareProgressText(
  bridge: WecomBridge,
  task: Task,
  progress: WecomProgress,
  policy: WecomBridgePolicy,
): { presentation: string; changed: boolean; hadPrevious: boolean; previous: string } {
  task.progressGeneration = progress.workerGeneration;
  if (progress.model) {
    task.model = progress.model;
  }
  const rendered = renderWecomProgress(progress, policy);
  const presentation = bridge.sanitize(rendered, policy);
  const signature = createHash('sha256')
    .update(JSON.stringify([
      progress.workerGeneration,
      progress.dispatchAttempt,
      progress.entries,
      progress.goal && { objective: progress.goal.objective, status: progress.goal.status },
    ]))
    .digest('hex');
  task.lastProgressAtMs = progress.lastProgressAtMs
    ?? (signature !== task.observedProgressSignature ? Date.now() : task.lastProgressAtMs);
  task.observedProgressSignature = signature;
  const previous = task.progressText ?? '';
  const hadPrevious = Boolean(task.progressText);
  const changed = presentation !== task.progressText;
  if (wecomProgressEnabled(policy)) {
    // Committed before emission so model card frames composed later this tick
    // carry it; if emission fails the caller rolls this back to `previous`.
    task.progressText = presentation;
  }
  return { presentation, changed, hadPrevious, previous };
}

/**
 * Emit the progress frame for this tick. In legacy mode progress goes out as
 * separate messages; in card mode it updates the shared stream card. When the
 * model dispatch already wrote this tick's card frame (`suppressCardFrame`),
 * that frame was composed with the same fresh text, so no second frame is
 * written — the 2s card budget is a per-tick writer coordination, not a
 * cross-tick throttle (each tick's changed progress must still appear).
 */
async function emitProgressFrame(
  bridge: WecomBridge,
  task: Task,
  presentation: string,
  policy: WecomBridgePolicy,
  opts: { suppressCardFrame: boolean },
): Promise<void> {
  const cardClosed = task.modelSends?.finalInCard === true || task.modelSends?.cardClosed === true;
  // A channel has no stream to update in place: each progress frame would be a
  // reply of its own under the post. Progress stays off for channel tasks.
  if (!wecomProgressEnabled(policy) || cardClosed || task.message.replyContext.topic) {
    return;
  }
  // A proactive task (a same-host peer's hand-over, or one whose card was
  // closed) has no platform callback to stream on: only legacy progress,
  // sent as messages of its own, reaches the chat.
  if (task.proactive && policy.replyCardMode !== 'legacy') {
    return;
  }
  // `presentation` was already rendered and sanitized with this tick's policy;
  // re-running sanitize is idempotent and covers the legacy per-part path.
  const safeText = bridge.sanitize(presentation, policy);
  // The model dispatch already wrote this tick's card frame, composed with the
  // same fresh progress text (the preparation published it before dispatch).
  // That merged frame is the single presentation of this tick's progress: do
  // not emit it again through the legacy separate-message channel either (a
  // unified→legacy policy switch within the tick must not double-deliver AUTO).
  if (opts.suppressCardFrame) {
    return;
  }
  if (policy.replyCardMode === 'legacy') {
    for (const part of splitWecomText(clipWecomStream(safeText || '正在处理…'))) {
      if (task.revoked || !bridge.taskAllowed(task)) {
        break;
      }
      await bridge.sendToTask(task, bridge.sanitize(part));
    }
    return;
  }
  // The card also carries the progress the model sent itself (model-sends.ts);
  // composition re-sanitizes with the current policy and tail-clips.
  await bridge.replyTask(task, composeStreamFrame(bridge, { ...task, progressText: safeText }), {
    streamId: task.streamId,
    finish: false,
  });
  task.modelSends ??= { settled: {}, card: [], separate: [] };
  task.modelSends.lastCardAt = Date.now();
  // An acknowledged frame on the task's stream: the card exists
  // and the end of the turn must close it (confirmedAdmissionNotice).
  if (!task.streamFrameAcknowledged) {
    task.streamFrameAcknowledged = true;
    bridge.save();
  }
}

/** Whether a running task is due the no-progress notice (Codex CLIs; the policy is read again here). */
function noProgressNoticeDue(bridge: WecomBridge, task: Task): boolean {
  const noticePolicy = bridge.policy();
  const notice = noticePolicy.noProgressNotify;
  const enabled = noticePolicy.cli === 'codex'
    ? notice?.cliEnabled === true
    : noticePolicy.cli === 'codex-app' && notice?.enabled !== false;
  return !!(enabled
    && notice
    && !task.noProgressNotified
    && Date.now() >= (task.noProgressRetryAt ?? 0)
    && Date.now() - (task.lastProgressAtMs ?? task.createdAt ?? Date.now())
      >= (notice.timeoutMs ?? (noticePolicy.cli === 'codex' ? 300000 : 90000)));
}

/** The no-progress notice: a latched notice (outbox.ts) whose latch is `noProgressNotified`. */
function sendNoProgressNotice(bridge: WecomBridge, task: Task): Promise<void> {
  return deliverLatchedNotice({
    intend: () => {
      task.noProgressNotified = true;
    },
    stillWanted: () => bridge.allowed(task.message.userId) && !task.revoked,
    send: () => bridge.sendToTask(task, '任务仍在运行，暂未观察到新进展；可使用 /status 查看或 /stop 停止。'),
    failed: retryAt => {
      task.noProgressNotified = false;
      task.noProgressRetryAt = retryAt;
    },
  }, { save: () => bridge.save(), now: () => Date.now() });
}
