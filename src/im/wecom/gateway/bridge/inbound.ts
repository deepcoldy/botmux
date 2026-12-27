/**
 * Inbound message handling: ACL and grant requests, de-duplication, the native
 * command set, and admission of a new task with its frozen TriggerRequest.
 *
 * Functions here are WecomBridge methods: they run with `this` bound to the bridge
 * (the class in ../bridge.ts forwards to them), so they share its state and lane.
 */
import { createHash } from 'node:crypto';
import { nativeWecomCommand } from '../native-commands.js';
import { wecomAskText, type NativeAskCore } from '../native-ask.js';
import { enqueueWecomFeedbackEvent } from '../native-feedback.js';
import {
  platformReceive,
  wecomFeedbackPolicy,
  wecomObservedSummary,
} from '../native-platform.js';
import { WECOM_DEFAULT_TALK_COMMANDS } from '../../config/native-core-config.js';
import {
  nativeRequestGrant,
  nativeApproveRequest,
  nativeCapability,
  nativeCanApprove,
  nativeScope,
  nativeGrant,
  nativeGrantKey,
  nativePolicyRevision,
  nativeReserve,
} from '../native-core.js';
import {
  scanWecomRepositories,
  wecomRepositoryListing,
  wecomRepositoryMatches,
  wecomRepositoryStillValid,
  type WecomRepository,
} from '../native-repos.js';
import {
  isCommandTriggerChat,
  reservedCommandKind,
  renderCommandTriggerPrompt,
  commandTriggerArgs,
} from '../../../../services/command-trigger.js';
import { turnRepository, wecomTurnEnvelope, wecomTurnRequest } from './turn-request.js';
import { observeScheduleGroup } from './schedules.js';
import { saveWecomAttachments, discardWecomAttachments, WecomMediaError, WECOM_MEDIA_MAX_BYTES, WECOM_MEDIA_MAX_ITEMS, type WecomLocalAttachment } from '../media.js';
import { taskCardActionsExpired } from './card-events.js';
import {
  clearPendingWorkerIntent,
  routeTopicInbound,
  topicWorkerScopeAllows,
  snapshotTopicRoute,
  rollbackTopicRoute,
  commitTopicRoute,
} from './topic-agent.js';
import { wecomRouteForMessage } from '../../config/session-mode.js';
import { isSlashSessionGone } from '../core-client.js';
import type { WecomInboundMessage, WecomTemplateCard } from '../../protocol/types.js';
import type { WecomAdmissionOutcome } from '../../contract/dashboard-dto.js';
import type { Task, WecomBridgePolicy } from './types.js';
import type { WecomBridge, WecomInflightMediaAdmission, WecomPendingStopMarks } from '../bridge.js';

export function admission(this: WecomBridge, outcome: WecomAdmissionOutcome, message: WecomInboundMessage): void {
  try {
    const observation = this.options.onAdmission?.({
      outcome,
      chatType: message.chatType === 'single' ? 'single' : 'group',
    });
    if (observation) {
      void Promise.resolve(observation).catch(() => {});
    }
  } catch { /* observability must never change admission */ }
}

/** What every step of one inbound message's handling works from. */
interface InboundContext {
  message: WecomInboundMessage;
  capability: 'operate' | 'talk';
  /** The logical route (session key) of the message. */
  route: string;
  /** The task key of the message (its msgid under this bot). */
  key: string;
  /** The route's task still in progress, if any. */
  active: Task | undefined;
  /** The message text, trimmed. */
  text: string;
  /** The shared command the gateway answers itself, when the text is exactly one. */
  command: string | undefined;
  /** The first word of the text, lower-cased. */
  slashName: string;
  /** 频道 Super-Agent 注入的上下文块（Worker 协议 / Router 工单表）。 */
  topicContext?: string;
}

/** The text a new turn carries, and what it was made from. */
interface TurnText {
  commandTrigger: NonNullable<WecomBridgePolicy['commandTriggers']>['commands'][number] | undefined;
  summary: ReturnType<typeof wecomObservedSummary> | undefined;
  promptText: string;
}

/**
 * A command the gateway answers itself. `when` decides from the message alone
 * (nothing is awaited); `handle` resolves false when the message turned out not
 * to be the command's after all, and the next one is tried.
 */
interface InboundCommand {
  when(this: WecomBridge, ctx: InboundContext): boolean;
  handle(this: WecomBridge, ctx: InboundContext): Promise<boolean>;
}

const GRANT_COMMAND = /^\/(grant|revoke|grant-approve)(?:\s+([\s\S]+))?$/;
const FEEDBACK_COMMENT = /^\/feedback ([a-f0-9]{64}-final) ([\s\S]+)$/;
const ASK_TEXT_COMMAND = /^\/ask\s+(\S+)\s+([\s\S]+)$/;

/** Admissions genuinely cancelled by a `/stop` fast path before task admission, bound to that `stopKey`. */
const stopCancelledMediaAdmissions = new WeakMap<WecomInflightMediaAdmission, string>();

function recordStopCancelledAdmission(
  bridge: WecomBridge,
  admission: WecomInflightMediaAdmission,
  stopKey: string,
): void {
  bridge.stopCancelledAdmissions.add(stopKey);
  stopCancelledMediaAdmissions.set(admission, stopKey);
}

/** Only an empty argument or the exact "all" alias targets the group.
 * A userid with an explicit right (including "all operate") stays personal. */
function targetsWholeGroup(message: WecomInboundMessage, target: string): boolean {
  return message.chatType === 'group' && !!message.conversationId && (!target || target.toLowerCase() === 'all');
}

/** The task key of a message: its msgid under this bot. A group hand-over's task (bridge/peer.ts) is keyed by its request id the same way. */
export function messageKey(bridge: WecomBridge, message: WecomInboundMessage): string {
  return createHash('sha256').update(JSON.stringify([bridge.options.botId, message.messageId])).digest('hex');
}

/** Leading `@name ` tokens of a group message. WeCom delivers a group message
 *  to the bot with the mention in its text: `@bot /stop`. Channel posts render
 *  the mention chip as `@机器人` followed by a zero-width space (U+200B) with
 *  no ordinary whitespace, so the separator class includes U+200B/U+FEFF. */
const LEADING_MENTIONS = /^(?:@[^\s@\u200b\ufeff]+[\u200b\ufeff]*\s*)+/;
/** A slash-command head: `/name` then whitespace or the end. Path-like text
 *  (`/tmp/x …`) is not a command head. */
const SLASH_COMMAND_HEAD = /^\/[A-Za-z][\w-]*(?:\s|$)/;

/**
 * The message as the command layer reads it. A group or channel message that,
 * once its leading @mentions are dropped (`@bot /stop`, or the channel's
 * `@机器人` + U+200B + `/stop`), starts with a command this
 * gateway handles is that command, as it would be in a private chat. Every
 * other message keeps its text, mentions included: ordinary turns, and slash
 * text the gateway does not own (`@bot /my-prompt`), reach the CLI unchanged.
 */
export function wecomCommandMessage(
  message: WecomInboundMessage,
  handlesCommand: (name: string) => boolean,
): WecomInboundMessage {
  if (message.chatType !== 'group' && message.chatType !== 'topic') return message;
  const text = message.text.trim();
  const rest = text.replace(LEADING_MENTIONS, '');
  if (rest === text || !SLASH_COMMAND_HEAD.test(rest)) return message;
  return handlesCommand(rest.split(/\s/, 1)[0].toLowerCase()) ? { ...message, text: rest } : message;
}

/** Whether `name` is a command this gateway answers or routes for `policy`:
 *  its own and the shared ones, configured passthrough, command triggers. */
function gatewayHandlesCommand(policy: WecomBridgePolicy, name: string): boolean {
  return !!nativeWecomCommand(name)
    || (policy.customPassthroughCommands ?? []).includes(name)
    || !!(policy.commandTriggers?.enabled && policy.commandTriggers.commands.some(entry => entry.cmd === name));
}

export function receive(this: WecomBridge, inbound: WecomInboundMessage): Promise<void> {
  const policy = this.policy();
  const message = wecomCommandMessage(inbound, name => gatewayHandlesCommand(policy, name));
  const fastStopKey = stopBesideTheLane.call(this, message);
  // Register before the lane wait: a stop must also cover a media message still
  // queued behind another user's download. The entry is removed on every settle.
  const admission: WecomInflightMediaAdmission | undefined = this.options.media
    && (message.attachments.length || message.quote?.attachments?.length)
    ? {
      userId: message.userId,
      chatType: message.chatType,
      conversationId: message.conversationId,
      controller: new AbortController(),
      message,
    }
    : undefined;
  if (admission) this.mediaAdmissions.add(admission);
  const queued = this.enqueue(async () => {
    if (this.halted) {
      this.admission('halted', message);
      return;
    }
    if (message.chatType === 'group') {
      // Someone wrote to this bot here, whoever it is: the platform now lets it
      // post in this group, which a peer's group hand-over needs (bridge/peer.ts).
      // Saved with the first save of this message's handling.
      (this.state.native!.seenGroups ??= {})[message.conversationId] = Date.now();
      // Some commands (including /help) do not emit an admission event.
      // Publish before replying so a peer needn't wait for the next heartbeat.
      this.options.onGroupInput?.();
    }
    const capability = this.capability(message, false);
    if (capability === 'denied') {
      if (admission) this.mediaAdmissions.delete(admission);
      if (fastStopKey && rollbackFastPathStop(this, fastStopKey)) {
        this.save();
      }
      this.admission('denied', message);
      // 运行中 quiet 重试的 synthetic Worker 不重复发起授权请求/提示：首次受理
      // 已告知过拒绝原因，条件恢复后由下一次扫描重试。
      if (!message.syntheticWorker || !message.workerQuiet) {
        await requestTalkGrant.call(this, message);
      }
      return;
    }
    const lanePolicy = this.policy();
    // 纵深防御：即使绕过 admitCreatedTopicWorker 的配置/范围守卫直接 receive
    // synthetic（旧状态重放、测试、其他调用方），topicAgent 关闭或频道已移出
    // 入口范围时也不得受理 Worker。
    if (message.syntheticWorker
      && !topicWorkerScopeAllows(lanePolicy.topicAgent, message.conversationId)) {
      this.options.log?.(`[topic-agent] 配置未启用或频道不在范围，跳过 synthetic worker ${message.messageId}`);
      return;
    }
    const ctx = markSeen.call(this, message, capability);
    if (!ctx) {
      return;
    }
    // The much broader seenGroups table is also refreshed by denied input.
    // Remember an allowed user's own group input only after ACL and dedupe.
    observeScheduleGroup(this, message);
    // 频道 Super-Agent：先过一遍工单路由（关闭时零行为）。命令不走路由。
    // 直通会把消息改投到工单帖的会话，并带上一段 Worker / Router 上下文块。
    if (message.chatType === 'topic') snapshotTopicRoute.call(this);
    try {
      const routed = routeTopicInbound.call(this, message, lanePolicy);
      if (!routed) {
        // 路由未产生任何工单 mutation（关闭/非入口/命令）：快照无需回滚。
        commitTopicRoute.call(this);
      }
      if (routed) {
        ctx.message = routed.message;
        ctx.text = routed.message.text.trim();
        // 改写后也要走 carry-over：纯 wecomRouteForMessage 会丢掉旧 epoch 活动
        // route，导致 topicAgent 启用时同一帖子开出第二个 CLI 会话。
        ctx.route = this.routeForMessage(routed.message);
        ctx.active = Object.values(this.state.tasks).find(task => task.route === ctx.route && !task.delivered);
        if (routed.contextBlock) ctx.topicContext = routed.contextBlock;
      }
      // synthetic Worker 的 brief 是模型生成的任务文本：完全绕过真人命令解析，
      // 否则 brief 里的 /grant、/stop 等会以 owner 身份触发管理动作（confused-deputy）。
      const isSyntheticWorker = ctx.message.syntheticWorker === true;
      // Tried in this order; the order is part of the behaviour (a text /ask
      // answer before /help, the talk-permission gate after /feedback).
      if (!isSyntheticWorker) {
        for (const command of INBOUND_COMMANDS) {
          if (command.when.call(this, ctx)) {
            if (admission) this.mediaAdmissions.delete(admission);
            if (await command.handle.call(this, ctx)) {
              return;
            }
            if (admission) this.mediaAdmissions.add(admission);
          }
        }
      }
      const passthroughPolicy = this.policy();
      const passthrough = passthroughPolicy.customPassthroughCommands ?? [];
      if (!isSyntheticWorker && ctx.text.startsWith('/') && passthrough.includes(ctx.slashName)) {
        if (admission) this.mediaAdmissions.delete(admission);
        await passthroughCommand.call(this, ctx);
        return;
      }
      // synthetic Worker 的 brief 必须原样作为任务文本：/summary、命令触发器等
      // 网关侧改写一律不应用，否则 `/summary` 会被替换成观测摘要提示词而非执行。
      const turn = isSyntheticWorker
        ? { promptText: ctx.text, summary: undefined, commandTrigger: undefined }
        : turnText.call(this, ctx, passthrough);
      // Images and files are taken only when this gateway knows where its core
      // reads them (options.media). Without it, as before media support: a message
      // that carries media is refused, and the media of a quoted message is ignored.
      const media = this.options.media
        ? [...message.attachments, ...(message.quote?.attachments ?? []).map(item => ({ ...item, quoted: true }))]
        : [];
      // Identity challenges are control-plane material, including platform replays after verification.
      if (!isSyntheticWorker
        && (/^BOTMUX-ID-[A-Fa-f0-9]{32}$/.test(ctx.text)
          || (ctx.text.startsWith('/') && !turn.commandTrigger && !turn.summary && ctx.text !== '/start')
          || (!ctx.text && !media.length)
          || (message.attachments.length && !this.options.media))) {
        if (admission) this.mediaAdmissions.delete(admission);
        await refuseTurn.call(this, ctx, 'unsupported', this.options.media
          ? '目前支持文字、图片和文件，以及 /status、/stop、/restart。话题和飞书工具暂不支持。'
          : '目前支持文字对话及 /status、/stop、/restart。图片、文件、话题和飞书工具暂不支持。');
        return;
      }
      // 同一条 route 上还有任务在跑：不再回「当前任务仍在处理」把消息丢掉。
      // 与飞书一致，后一条照常受理成任务，派发到同一个会话，由 CLI 折进当前轮
      // 或排在它后面执行（tick.ts joinRouteSession）。私聊、群、频道一致。
      //
      // 只排进这条消息「自己的」会话。会话模式切换后，routeForMessage 会把消息
      // 暂时归到旧 route 上（旧 route 还有任务时不另起会话）；私聊/群里那个 route
      // 可能是另一个人的私有会话，不能把消息排进去 —— 照旧请发送者等它结束。
      // 频道帖子是不含 userId 的多人共享容器，carry 到同帖活动任务是安全且期望的
      // （跨用户回复/epoch 切换都应并入同一帖子会话），故 topic 不在此拒绝。
      if (ctx.message.chatType !== 'topic'
        && ctx.active && ctx.route !== wecomRouteForMessage(ctx.message, passthroughPolicy)) {
        if (admission) this.mediaAdmissions.delete(admission);
        await refuseTurn.call(this, ctx, 'busy', '当前任务仍在处理，请等待结果，或使用 /stop。');
        return;
      }
      const sessionId = this.state.routes[ctx.route];
      if (sessionId && this.state.sessionLocks?.[sessionId]) {
        if (admission) this.mediaAdmissions.delete(admission);
        // quiet 的 pendingWorker 运行中重试撞会话锁：只落状态、不重复向帖内发
        // 「会话已暂停」提示（首次受理已提示过），intent 保留待锁解除后重试。
        if (message.syntheticWorker && message.workerQuiet) {
          this.admission('busy', message);
          rollbackTopicRoute.call(this);
          this.save();
          this.options.log?.(`[topic-agent] worker 重试遇会话锁，保留 intent 稍后重试 ${message.messageId}`);
          return;
        }
        await refuseTurn.call(this, ctx, 'busy', '会话已暂停或管理操作尚未确认，请先在Dashboard恢复或检查会话。');
        return;
      }
      if (media.length && this.options.media && admission) {
        try {
          let attachments: WecomLocalAttachment[];
          try {
            if (admission.stopKey) {
              // Cancelled while still queued behind another lane job: do not even
              // start the download; the queued /stop command owns the reply.
              recordStopCancelledAdmission(this, admission, admission.stopKey);
              rollbackTopicRoute.call(this);
              return;
            }
            attachments = await saveWecomAttachments(message.messageId, media, {
              ...this.options.media,
              signal: admission.controller.signal,
            });
          } catch (error) {
            if (admission.stopKey) {
              // The user stopped while the download was failing/slow: report the
              // cancellation from the queued /stop command, not a download error.
              recordStopCancelledAdmission(this, admission, admission.stopKey);
              rollbackTopicRoute.call(this);
              return;
            }
            this.mediaAdmissions.delete(admission);
            this.options.log?.(`[wecom] 消息附件未能保存：${error instanceof Error ? error.message : String(error)}`);
            await refuseTurn.call(this, ctx, 'unsupported', mediaRefusal(error));
            return;
          }
          if (admission.stopKey) {
            // /stop arrived during the download: drop the bytes and never admit.
            // The queued /stop command owns the user-facing reply.
            discardWecomAttachments(attachments);
            recordStopCancelledAdmission(this, admission, admission.stopKey);
            rollbackTopicRoute.call(this);
            return;
          }
          await admitTask.call(this, ctx, turn, sessionId, attachments, admission);
        } finally {
          this.mediaAdmissions.delete(admission);
        }
      } else {
        await admitTask.call(this, ctx, turn, sessionId);
      }
    } finally {
      rollbackTopicRoute.call(this);
    }
  });
  const settled = admission
    ? queued.finally(() => { this.mediaAdmissions.delete(admission); })
    : queued;
  // Publish the pending decision synchronously, before receive() yields.
  // ACL and deduplication still belong to the lane. A duplicate or denied
  // revoke can delay a schedule but cannot permanently cancel a one-shot.
  if (!message.syntheticWorker && message.chatType === 'group') {
    const grant = GRANT_COMMAND.exec(message.text.trim());
    if (grant?.[1] === 'revoke' && targetsWholeGroup(message, grant[2]?.trim() ?? '')) {
      const chat = message.conversationId;
      const done = new AbortController();
      this.pendingGroupRevocations.set(chat, done.signal);
      return settled.finally(() => {
        if (this.pendingGroupRevocations.get(chat) === done.signal) this.pendingGroupRevocations.delete(chat);
        done.abort();
      });
    }
  }
  // The lane's /stop command consumes these receipts for its reply; any other
  // outcome (denied, talk-permission refusal, other-member guard, halted,
  // poisoned, duplicate) must still clear them so keys never leak in memory.
  return fastStopKey
    ? settled.finally(() => {
      this.stopCancelledMentions.delete(fastStopKey);
      this.stopCancelledAdmissions.delete(fastStopKey);
      releasePendingStop(this, fastStopKey);
    })
    : settled;
}

/** Whether `message` is allowed to run `/stop` under the current policy and grants. */
function canRunStopCommand(bridge: WecomBridge, message: WecomInboundMessage): boolean {
  const capability = bridge.capability(message, false);
  return capability === 'operate'
    || (capability === 'talk'
      && (bridge.policy().canTalkDaemonCommands ?? WECOM_DEFAULT_TALK_COMMANDS).includes('/stop'));
}

/**
 * Whether `task.stopRequested` is currently backed by an authoritative or
 * still-authorized stop request. When `stopRequested` was set only by off-lane
 * `/stop` fast paths still waiting in the lane, re-check their admission-time
 * permission under current policy so a soon-to-be-denied `/stop` never triggers
 * `core.interrupt` before the lane rolls it back.
 */
export function isTaskStopEffective(this: WecomBridge, task: Task): boolean {
  if (!task.stopRequested) {
    return false;
  }
  const pending = this.pendingTaskStops.get(task.streamId);
  if (!pending) {
    return true;
  }
  for (const stopKey of pending.stopKeys) {
    const marks = this.pendingStopMarks.get(stopKey);
    if (!marks || (canRunStopCommand(this, marks.message) && this.allowed(marks.message.userId))) {
      return true;
    }
  }
  return false;
}

/**
 * Whether `task.stopRequested` is backed by a lane-confirmed or host-authoritative
 * stop rather than a speculative off-lane fast path. A pending entry exists only
 * while the `/stop` lane job has not yet committed or rolled the mark back.
 *
 * Irreversible actions (`core.interrupt`, a permanent model-send/mention
 * settlement, an external one-shot message) must key off this predicate:
 * `isTaskStopEffective` can be true for a still-permitted pending stop, but
 * permission may be revoked after that check and before the lane decides, in
 * which case the lane denies and rolls the flag back too late to undo the action.
 */
export function isTaskStopAuthoritative(this: WecomBridge, task: Task): boolean {
  return task.stopRequested === true && !this.pendingTaskStops.has(task.streamId);
}

/** Whether the task's stop is still a speculative fast-path mark awaiting the lane decision. */
export function isTaskStopPending(this: WecomBridge, task: Task): boolean {
  return task.stopRequested === true && this.pendingTaskStops.has(task.streamId);
}

/**
 * Whether `stopKey` cancelled a peer mention hand-over: either in this process
 * (`stopCancelledMentions`) or before a restart (persisted `cancelledByStopKey`
 * on the cancelled mention receipt so redelivered `/stop` keeps combined copy).
 */
function stopCancelledMention(bridge: WecomBridge, stopKey: string): boolean {
  if (bridge.stopCancelledMentions.has(stopKey)) {
    return true;
  }
  return Object.values(bridge.state.native?.peerReceipts ?? {}).some(
    receipt => receipt.operation === 'mention'
      && receipt.status === 'cancelled'
      && receipt.cancelledByStopKey === stopKey,
  );
}

/** Confirm an authorized `/stop` on the lane: its fast-path marks are now authoritative. */
function commitFastPathStop(bridge: WecomBridge, stopKey: string): void {
  const marks = bridge.pendingStopMarks.get(stopKey);
  if (!marks) {
    return;
  }
  bridge.pendingStopMarks.delete(stopKey);
  for (const taskId of marks.tasks) {
    bridge.pendingTaskStops.delete(taskId);
  }
}

/**
 * Roll back speculative fast-path mutations for a `/stop` that settled without
 * lane authorization (`halted`, `poisoned`, duplicate, or an unexpected throw
 * before lane confirmation). Never drops `pendingTaskStops` without reverting
 * `task.stopRequested` — otherwise `isTaskStopAuthoritative` would silently
 * promote an unauthorized speculative stop.
 */
function releasePendingStop(bridge: WecomBridge, stopKey: string): void {
  if (!bridge.pendingStopMarks.has(stopKey)) {
    return;
  }
  const canPersistAndReplay = !bridge.halted && !bridge.poisoned;
  const stateChanged = rollbackFastPathStop(bridge, stopKey, { reAdmitMedia: canPersistAndReplay });
  if (stateChanged && canPersistAndReplay) {
    try {
      bridge.save();
    } catch { /* save() already logged and poisoned the bridge */ }
  }
}

/**
 * Roll back fast-path mutations recorded by `stopBesideTheLane` when the lane
 * later denies `/stop` (policy changed, user blocked, or talk grant expired/revoked
 * during the queue window) or when the fast path / lane aborts before authorization.
 * Returns true if durable state changed and needs `save()`.
 */
function rollbackFastPathStop(
  bridge: WecomBridge,
  stopKey: string,
  options: { reAdmitMedia?: boolean } = {},
): boolean {
  const reAdmitMedia = options.reAdmitMedia ?? true;
  bridge.stopCancelledMentions.delete(stopKey);
  bridge.stopCancelledAdmissions.delete(stopKey);
  const marks = bridge.pendingStopMarks.get(stopKey);
  if (!marks) {
    return false;
  }
  bridge.pendingStopMarks.delete(stopKey);
  let stateChanged = false;
  for (const taskId of marks.tasks) {
    const pending = bridge.pendingTaskStops.get(taskId);
    if (!pending) {
      continue;
    }
    pending.stopKeys.delete(stopKey);
    if (pending.stopKeys.size > 0) {
      continue;
    }
    bridge.pendingTaskStops.delete(taskId);
    const task = bridge.state.tasks[taskId];
    if (!task || task.revoked) {
      continue;
    }
    const isLocalStopSettlement = !!pending.locallySettled
      && task.turnTerminalState === 'interrupted'
      && task.result === '任务已停止。'
      && task.terminalSeq === pending.locallySettled.terminalSeq;
    if (task.delivered) {
      // The turn already reached the requester. An interrupted/stop outcome is
      // visible and authoritative even if the lane now denies the /stop (the
      // stop copy was sent while permission still held), so keep that flag. A
      // normal completion/failure in the window makes the provisional flag
      // stale: clear it and force ticket re-aggregation so DONE emoji, cards
      // and the topic status recover on the next tick.
      if (task.turnTerminalState !== 'interrupted' && task.stopRequested) {
        task.stopRequested = false;
        task.topicTicketSettled = false;
        stateChanged = true;
      }
      continue;
    }
    if (task.stopRequested) {
      task.stopRequested = false;
      stateChanged = true;
    }
    if (isLocalStopSettlement) {
      delete task.result;
      delete task.turnTerminalState;
      delete task.completedAt;
      delete task.terminalSeq;
      stateChanged = true;
    }
  }
  for (const requestId of marks.mentionAdmissions) {
    const mention = bridge.mentionAdmissions.get(requestId);
    if (mention && mention.stopKey === stopKey) {
      delete mention.stopKey;
    }
  }
  const receipts = bridge.state.native?.peerReceipts;
  if (receipts) {
    for (const [requestId, prior] of marks.peerReceipts) {
      const current = receipts[requestId];
      if (current && current.status === 'cancelled' && current.cancelledByStopKey === stopKey) {
        if (prior === undefined) {
          delete receipts[requestId];
        } else {
          receipts[requestId] = prior;
        }
        stateChanged = true;
      }
    }
  }
  for (const mediaAdmission of marks.mediaAdmissions) {
    if (mediaAdmission.stopKey !== stopKey) {
      continue;
    }
    delete mediaAdmission.stopKey;
    const wasCancelledByThisStop = stopCancelledMediaAdmissions.get(mediaAdmission) === stopKey;
    if (wasCancelledByThisStop) {
      stopCancelledMediaAdmissions.delete(mediaAdmission);
    }
    if (!reAdmitMedia || !wasCancelledByThisStop) {
      continue;
    }
    // The fast path speculatively aborted a media download/admission to free
    // the serial lane. The /stop is now denied, so that abort must not destroy
    // the user's media: drop the seen marker the cancelled intake wrote and
    // re-run the message through receive once this lane job settles. Only
    // admissions actually cancelled by this stopKey (never commands/refusals
    // or already-admitted tasks) may be re-admitted.
    const mediaMessage = mediaAdmission.message;
    if (!mediaMessage) {
      continue;
    }
    // A sender who is now fully denied (blocked user / expired grant) must fail
    // closed: do not re-admit, and leave the original seen marker in place.
    if (bridge.capability(mediaMessage, false) === 'denied') {
      continue;
    }
    const mediaKey = messageKey(bridge, mediaMessage);
    if (bridge.state.tasks[mediaKey]) {
      continue;
    }
    if (bridge.state.seen[mediaKey]) {
      delete bridge.state.seen[mediaKey];
      stateChanged = true;
    }
    void bridge.receive(mediaMessage).catch((error: unknown) => {
      bridge.options.log?.(`[wecom] 权限拒绝的 /stop 媒体恢复失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return stateChanged;
}

/** What the user is told when the media of a message could not be taken. */
function mediaRefusal(error: unknown): string {
  if (error instanceof WecomMediaError && error.reason === 'too_many') {
    return `一条消息最多带 ${WECOM_MEDIA_MAX_ITEMS} 个图片或文件，请分开发送。`;
  }
  if (error instanceof WecomMediaError && error.reason === 'too_large') {
    return `图片或文件太大，单个最多 ${Math.floor(WECOM_MEDIA_MAX_BYTES / 1024 / 1024)} MB。`;
  }
  return '图片或文件下载失败，请重新发送（企业微信的下载链接 5 分钟内有效）。';
}

/**
 * The `/stop` fast path, beside the lane. The lane handles the same message
 * later as a `/stop` command. Its permission check reflects admission-time
 * policy (and grants); every task/receipt mark recorded here is tracked by
 * `eventKey` and rolled back if the lane later denies `/stop`. Returns
 * `eventKey` when this call owns fast-path state to clean up on settle.
 */
function stopBesideTheLane(this: WecomBridge, message: WecomInboundMessage): string | undefined {
  // synthetic Worker 的 brief 可能恰好是 /stop 等文本，但它是任务内容不是命令。
  if (message.syntheticWorker) return undefined;
  // Persist cancellation immediately even while the normal queue awaits network I/O.
  // JavaScript state writes are synchronous; no read-modify-write crosses this save.
  const eventKey = messageKey(this, message);
  if (this.halted
    || this.poisoned
    || this.state.seen[eventKey]
    || this.state.tasks[eventKey]
    || this.pendingStopMarks.has(eventKey)
    || message.text.trim().toLowerCase() !== '/stop') {
    return undefined;
  }
  const sameChat = (item: { userId: string; chatType: string; conversationId: string }): boolean =>
    item.userId === message.userId
    && item.chatType === message.chatType
    && item.conversationId === message.conversationId;
  const candidates = [...this.mediaAdmissions].filter(item => !item.stopKey && sameChat(item));
  const route = this.routeForMessage(message);
  // Admission-time check aligned with the lane's /stop gate; if policy or grant
  // changes before the lane job executes, rollbackFastPathStop undoes any marks
  // recorded below.
  const mayStop = canRunStopCommand(this, message);
  if (!mayStop) {
    return undefined;
  }
  const marks: WecomPendingStopMarks = {
    message,
    tasks: new Set(),
    peerReceipts: new Map(),
    mentionAdmissions: new Set(),
    mediaAdmissions: new Set(),
  };
  this.pendingStopMarks.set(eventKey, marks);
  try {
    let cancelledMention = false;
    // Covers an off-lane peer hand-over parked in repository selection before
    // its task exists. Matched on the stable chat+user tuple so a session-mode
    // switch during the wait cannot separate the stop from the admission.
    for (const [requestId, mention] of this.mentionAdmissions) {
      if (!mention.stopKey && sameChat(mention)) {
        const prior = this.state.native!.peerReceipts?.[requestId];
        marks.peerReceipts.set(requestId, prior ? { ...prior } : undefined);
        marks.mentionAdmissions.add(requestId);
        mention.stopKey = eventKey;
        cancelledMention = true;
        // Durable before anything says so: the lane answers this /stop with
        // 「已停止…」 at once, and a restart before the admission wakes must not
        // let a retry of the same request id be taken.
        (this.state.native!.peerReceipts ??= {})[requestId] = {
          ...mention.receipt,
          status: 'cancelled',
          operation: 'mention',
          at: Date.now(),
          cancelledByStopKey: eventKey,
        };
      }
    }
    if (cancelledMention) {
      this.stopCancelledMentions.add(eventKey);
      this.save();
    }
    if (candidates.length) {
      // Cancel every admission already received for this requester in this
      // conversation, whether still queued or currently downloading. Messages
      // received later are not in this snapshot and are unaffected.
      for (const admission of candidates) {
        admission.stopKey = eventKey;
        admission.controller.abort();
        marks.mediaAdmissions.add(admission);
      }
      // 不提前返回：同一发起者可能还有已在跑/排队的任务（包括 off-lane 转交刚建出的
      // 同用户活动任务），下面一并标记；lane 的 stopCommand 会合并进一条回执。
    }
    if (this.allowed(message.userId)) {
      const own = ownOpenTasks(this, route, message.userId);
      for (const task of own) {
        const existingPending = this.pendingTaskStops.get(task.streamId);
        if (!task.stopRequested) {
          const settleNow = !task.dispatchAttempted && !task.sessionId;
          const wasUnsettled = settleNow
            && task.result === undefined
            && task.turnTerminalState === undefined
            && task.terminalSeq === undefined;
          task.stopRequested = true;
          if (settleNow) {
            // 统一收口：真实 /stop 提前写 result 后 tick 会跳过 dispatchTask 收尾，
            // 必须在此写全 interrupted + completedAt + terminalSeq，否则工单误判 done。
            this.settleLocalTerminal(task, '任务已停止。', 'interrupted');
          }
          this.pendingTaskStops.set(task.streamId, {
            stopKeys: new Set([eventKey]),
            ...(wasUnsettled ? { locallySettled: { terminalSeq: task.terminalSeq } } : {}),
          });
          marks.tasks.add(task.streamId);
        } else if (existingPending) {
          existingPending.stopKeys.add(eventKey);
          marks.tasks.add(task.streamId);
        }
      }
      if (own.length) {
        this.save();
      }
    }
  } catch (error) {
    rollbackFastPathStop(this, eventKey, { reAdmitMedia: false });
    throw error;
  }
  return eventKey;
}

/** A message from someone without access: record a talk-permission request and tell who can approve it, once. */
async function requestTalkGrant(this: WecomBridge, message: WecomInboundMessage): Promise<void> {
  const p = this.policy();
  if (!p.blockedUsers?.includes(message.userId) && p.autoGrantRequestCards) {
    const request = nativeRequestGrant(this.state.native!, p, message, Date.now());
    this.save();
    if (!request.notification) {
      request.notification = 'intent';
      this.save();
      // Allowed users approve; only those who have messaged the bot privately can be reached there.
      const recipients = p.grantRequestToOwnerDm
        ? p.allowedUsers.filter(u => this.state.native!.privateUsers[u] && !p.blockedUsers?.includes(u))
        : [];
      try {
        const card: WecomTemplateCard = {
          card_type: 'button_interaction',
          task_id: `grant-${request.id}`,
          main_title: { title: '申请对话权限' },
          sub_title_text: `用户 ${message.userId} 申请当前会话对话权限；15分钟内有效。`,
          button_list: [{ text: '批准对话', key: `grant:${request.id}` }],
        };
        if (recipients.length) {
          for (const u of recipients) {
            await this.options.transport.sendCard?.(u, card);
          }
        } else {
          await this.options.transport.reply(message, `已登记权限申请 ${request.id}，请管理员使用 /grant-approve ${request.id}。`);
        }
        request.notification = 'sent';
      } catch {
        request.notification = 'uncertain';
      }
      this.save();
    }
  }
}

/**
 * Record the message as seen (in memory: the first save of the step that
 * handles it writes it) and build its context; undefined for a message
 * already seen or admitted.
 */
function markSeen(
  this: WecomBridge,
  message: WecomInboundMessage,
  capability: InboundContext['capability'],
): InboundContext | undefined {
  if (message.chatType === 'single') {
    this.state.native!.privateUsers[message.userId] = true;
  }
  const route = this.routeForMessage(message);
  const key = messageKey(this, message);
  // synthetic Worker 的幂等只认「已 durable 的任务」。若上一次被配额/仓储等
  // 准入检查拒绝（只留 seen、没有 task），恢复后必须能重试，不能被 seen 永久短路。
  const duplicate = this.state.tasks[key]
    || (!message.syntheticWorker && this.state.seen[key]);
  if (duplicate) {
    this.admission('duplicate', message);
    return undefined;
  }
  this.state.seen[key] = Date.now();
  const active = Object.values(this.state.tasks).find(task => task.route === route && !task.delivered);
  const text = message.text.trim();
  return {
    message,
    capability,
    route,
    key,
    active,
    text,
    // Gateway consumes only this subset of the shared command schema.
    command: text.startsWith('/') && !/\s/.test(text) ? nativeWecomCommand(text)?.name : undefined,
    slashName: text.split(/\s/, 1)[0].toLowerCase(),
  };
}

/** Save (the message is seen), then reply to it. */
function saveThenReply(this: WecomBridge, ctx: InboundContext, text: string): Promise<void> {
  // 准入被拒：撤销本轮路由预登记/重开，避免留下无 Task 的 open 幽灵工单。
  rollbackTopicRoute.call(this);
  this.save();
  // 后台 quiet 重试撞准入拒绝（额度/会话锁/仓储）时不向工单帖重复发提示：
  // 状态照常落盘，等待条件恢复后的下一次扫描。
  if (ctx.message.syntheticWorker && ctx.message.workerQuiet) {
    this.options.log?.(`[topic-agent] worker 重试暂未受理（${text}），保留 intent 稍后重试`);
    return Promise.resolve();
  }
  return this.options.transport.reply(ctx.message, text);
}

/** A message that does not become a turn: saved, observed as `outcome`, answered. */
function refuseTurn(this: WecomBridge, ctx: InboundContext, outcome: WecomAdmissionOutcome, text: string): Promise<void> {
  // 同 saveThenReply：拒绝即回滚本轮工单路由 mutation。
  rollbackTopicRoute.call(this);
  this.save();
  this.admission(outcome, ctx.message);
  return this.options.transport.reply(ctx.message, text);
}

const INBOUND_COMMANDS: readonly InboundCommand[] = [
  // /grant, /revoke, /grant-approve.
  {
    when(ctx) {
      return GRANT_COMMAND.test(ctx.text);
    },
    async handle(ctx) {
      const [, operation, args = ''] = GRANT_COMMAND.exec(ctx.text)!;
      await grantCommand.call(this, ctx, operation, args);
      return true;
    },
  },
  // /repo: list the repositories, or select one for the next new session.
  {
    when(ctx) {
      return ctx.text === '/repo' || ctx.text.startsWith('/repo ');
    },
    async handle(ctx) {
      await repoCommand.call(this, ctx);
      return true;
    },
  },
  // A text answer to a CLI ask (native-ask.ts).
  {
    when(ctx) {
      return !!this.options.core.asks
        && !!this.options.core.answerAsk
        && ASK_TEXT_COMMAND.test(ctx.text);
    },
    async handle(ctx) {
      const handled = await wecomAskText({
        state: this.state,
        core: this.options.core as NativeAskCore,
        message: ctx.message,
        allowed: user => this.capability({ ...ctx.message, userId: user }, false) !== 'denied',
        current: origin => Object.values(this.state.tasks).some(t => t.sessionId === origin.sessionId
          && t.triggerId === origin.turnId
          && !t.revoked
          && !this.isTaskStopAuthoritative(t)
          && this.taskAllowed(t)),
        reply: text => this.options.transport.reply(ctx.message, text),
      });
      if (handled) {
        rollbackTopicRoute.call(this);
        this.save();
      }
      return handled;
    },
  },
  // /help, /commands (native-platform.ts).
  {
    when(ctx) {
      const lower = ctx.text.toLowerCase();
      return lower === '/help' || lower === '/commands';
    },
    handle(ctx) {
      return platformReceive({
        message: ctx.message,
        transport: this.options.transport,
        save: () => this.save(),
      });
    },
  },
  // /feedback <final card task id> <comment>.
  {
    when(ctx) {
      return FEEDBACK_COMMENT.test(ctx.text);
    },
    async handle(ctx) {
      const [, cardTaskId, comment] = FEEDBACK_COMMENT.exec(ctx.text)!;
      await feedbackComment.call(this, ctx, cardTaskId, comment);
      return true;
    },
  },
  // Talk permission covers only the commands configured for it.
  {
    when(ctx) {
      return ctx.capability === 'talk'
        && ctx.text.startsWith('/')
        && !['/feedback'].includes(ctx.text.split(/\s/)[0])
        && !(this.policy().canTalkDaemonCommands ?? WECOM_DEFAULT_TALK_COMMANDS).includes(ctx.command ?? '');
    },
    async handle(ctx) {
      if (ctx.command === '/stop') {
        rollbackFastPathStop(this, ctx.key);
      }
      await saveThenReply.call(this, ctx, '此操作需要管理权限。');
      return true;
    },
  },
  {
    when(ctx) {
      return ctx.command === '/status';
    },
    async handle(ctx) {
      this.admission('command', ctx.message);
      await saveThenReply.call(this, ctx, ctx.active ? '任务处理中。' : '当前没有运行中的任务。');
      return true;
    },
  },
  // /stop of a task someone else started (the sender has none of their own here).
  {
    when(ctx) {
      return ctx.command === '/stop' && !!ctx.active && ctx.active.message.userId !== ctx.message.userId
        && !ownOpenTasks(this, ctx.route, ctx.message.userId).length
        && !this.stopCancelledAdmissions.has(ctx.key);
    },
    async handle(ctx) {
      commitFastPathStop(this, ctx.key);
      // The same /stop may also have cancelled this requester's parked hand-over;
      // the generic stopCommand never runs on this branch, so say so here too.
      const mentionStopped = stopCancelledMention(this, ctx.key);
      await saveThenReply.call(this, ctx, mentionStopped
        ? '当前任务由其他成员发起，请由发起人停止任务。已停止其他机器人转交过来的请求。'
        : '当前任务由其他成员发起，请由发起人停止任务。');
      return true;
    },
  },
  {
    when(ctx) {
      return ctx.command === '/stop';
    },
    async handle(ctx) {
      await stopCommand.call(this, ctx);
      return true;
    },
  },
  {
    when(ctx) {
      return ctx.command === '/restart';
    },
    async handle(ctx) {
      this.admission('command', ctx.message);
      if (ctx.active) {
        await saveThenReply.call(this, ctx, '请先停止当前任务，等待结束后再新建会话。');
        return true;
      }
      delete this.state.routes[ctx.route];
      await saveThenReply.call(this, ctx, '已开始新会话。下一条消息会创建新的 CLI 会话。');
      return true;
    },
  },
];

async function grantCommand(this: WecomBridge, ctx: InboundContext, operation: string, args: string): Promise<void> {
  const { message } = ctx;
  const policy = this.policy();
  const state = this.state.native!;
  if (!nativeCanApprove(policy, message.userId)) {
    return saveThenReply.call(this, ctx, '只有机器人的允许用户可以变更权限。');
  }
  if (operation === 'grant-approve') {
    const approved = nativeApproveRequest(state, policy, args.trim(), message.userId, Date.now());
    return saveThenReply.call(this, ctx, approved ? '权限变更已保存。' : '申请不存在、已处理或已过期。');
  }

  const target = args.trim();
  const scope = nativeScope(message);
  if (targetsWholeGroup(message, target)) {
    const groups = state.openGroups ??= {};
    if (operation === 'grant') {
      groups[scope] ??= state.epoch;
      return saveThenReply.call(this, ctx, [
        '✅ Botmux 已开放本群对话，不限时、不限次数。',
        '⚠️ 群成员还需在企微机器人的「可使用的成员」名单中。',
        '发送 /revoke 可关闭本群授权。',
      ].join('\n'));
    }
    if (Object.hasOwn(groups, scope)) {
      delete groups[scope];
      state.epoch++;
    }
    delete this.state.scheduleGroups?.[scope];
    for (const pending of this.pendingScheduleAdmissions.values()) {
      if (pending.chatId === message.conversationId) pending.controller.abort('revoke');
    }
    return saveThenReply.call(this, ctx, '已关闭本群对话授权，单独授予的权限不变。');
  }
  const [userId, rights = 'talk', extra] = target.split(/\s+/);
  if (!userId) {
    return saveThenReply.call(this, ctx, `仅群聊可省略成员 ID。请使用 /${operation} <userid>。`);
  }
  if (extra || (rights !== 'talk' && rights !== 'operate')) {
    return saveThenReply.call(this, ctx, '请使用 /grant <userid> [talk|operate] 或 /revoke <userid>。');
  }
  if (operation === 'grant') {
    nativeGrant(state, policy, message.userId, userId, scope, rights, Date.now());
  } else {
    const grant = state.grants[nativeGrantKey(userId, scope)];
    if (grant) {
      grant.revoked = true;
      grant.revision++;
      state.epoch++;
    }
  }
  // A failed save or reply is not a refusal. Do not send a contradictory
  // second response for a change that may already have been persisted.
  return saveThenReply.call(this, ctx, '成员权限变更已保存。');
}

async function repoCommand(this: WecomBridge, ctx: InboundContext): Promise<void> {
  const { route, text } = ctx;
  if (ctx.capability !== 'operate' || ctx.active) {
    await saveThenReply.call(this, ctx, '选仓需要管理权限及空闲会话。');
    return;
  }
  const arg = text.slice(5).trim();
  const p = this.policy();
  if (!arg) {
    const scan = scanWecomRepositories(p.workingDirectory);
    if (scan.ok && scan.repositories.length) {
      this.repoListings.set(route, scan.repositories);
    } else {
      this.repoListings.delete(route);
    }
    await saveThenReply.call(this, ctx, wecomRepositoryListing(scan));
    return;
  }
  let repo: WecomRepository | undefined;
  if (/^\d+$/.test(arg)) {
    // A number picks from this route's latest listing, like the Feishu `/repo <n>`.
    const listing = this.repoListings.get(route);
    if (!listing) {
      await saveThenReply.call(this, ctx, '请先发送 /repo 列出可选仓库，再按序号选择。');
      return;
    }
    repo = listing[Number(arg) - 1];
    if (!repo) {
      await saveThenReply.call(this, ctx, `序号超出范围，请在 1–${listing.length} 中选择。`);
      return;
    }
  } else {
    const matches = wecomRepositoryMatches(scanWecomRepositories(p.workingDirectory), p.workingDirectory, arg);
    if (matches.length > 1) {
      await saveThenReply.call(this, ctx, '有多个仓库与此名称对应，请改用序号，或以 ./ 开头的相对路径选择。');
      return;
    }
    repo = matches[0];
  }
  if (!repo || !wecomRepositoryStillValid(repo, p.workingDirectory)) {
    await saveThenReply.call(this, ctx, '仓库不在当前允许范围或目录不可用。');
    return;
  }
  this.state.native!.selectedRepos[route] = { name: repo.name, directory: repo.directory, revision: nativePolicyRevision(p) };
  delete this.state.routes[route];
  await saveThenReply.call(this, ctx, `已选择仓库 ${repo.name}（${repo.path}）；下一条消息创建新会话。`);
}

/**
 * A comment on one's negative feedback, for the delivered task whose final
 * card is `cardTaskId`, under the rules of that card's buttons
 * (card-events.ts). Anything else is saved as seen and not answered.
 */
async function feedbackComment(this: WecomBridge, ctx: InboundContext, cardTaskId: string, comment: string): Promise<void> {
  const { message } = ctx;
  const task = Object.values(this.state.tasks).find(item => `${item.streamId}-final` === cardTaskId);
  const entry = task?.feedback?.[message.userId];
  const config = task?.feedbackPolicy;
  const current = task ? wecomFeedbackPolicy(this.policy(), task.message.conversationId) : undefined;
  if (task?.delivered
    && !task.revoked
    && this.recipient(task) === message.conversationId
    && task.message.chatType === message.chatType
    && config
    && current?.enabled
    && (current.audience === 'everyone'
      || (current.audience === 'requester'
        ? message.userId === task.message.userId
        : current.reviewers.includes(message.userId)))
    && entry?.semantic === 'negative'
    && config.negativeFollowup.comment.enabled
    && comment.length <= config.negativeFollowup.comment.maxLength
    && !taskCardActionsExpired(task)) {
    entry.comment = comment;
    entry.revision++;
    entry.pending = config.negativeFollowup.reasons.length > 0 && !entry.reason;
    enqueueWecomFeedbackEvent(this.state, this.policy(), {
      type: 'feedback.revised',
      botId: this.options.botId,
      taskId: task.streamId,
      sessionId: task.sessionId!,
      triggerId: task.triggerId!,
      conversationId: message.conversationId,
      actor: message.userId,
      revision: entry.revision,
      feedback: entry,
    });
    await saveThenReply.call(this, ctx, '反馈评论已记录。');
  } else {
    this.save();
  }
}

/**
 * The requester's own tasks still open on the route, in admission order. Busy
 * messages are queued rather than refused, so a route can hold several tasks,
 * from several people in a channel post: `/stop` acts on the sender's.
 */
function ownOpenTasks(bridge: WecomBridge, route: string, userId: string): Task[] {
  return Object.values(bridge.state.tasks)
    .filter(task => task.route === route && !task.delivered && task.message.userId === userId);
}

/** `/stop` from the requester, on the lane: stop the requester's tasks of the route, interrupting the turns they have. */
async function stopCommand(this: WecomBridge, ctx: InboundContext): Promise<void> {
  const stopKey = ctx.key;
  commitFastPathStop(this, stopKey);
  const stopping = ownOpenTasks(this, ctx.route, ctx.message.userId);
  this.admission('command', ctx.message);
  this.save();
  // This very /stop cancelled a peer's hand-over still being taken
  // (stopBesideTheLane): the hand-over never becomes a task here.
  const cancelledMention = stopCancelledMention(this, stopKey);
  this.stopCancelledMentions.delete(stopKey);
  // This very /stop cancelled a media message during its download, before its
  // task existed. It is independent of stopping the sender's existing tasks:
  // a download in flight does not mean there is no running task to stop.
  const mediaCancelled = this.stopCancelledAdmissions.delete(stopKey);
  if (stopping.length) {
    // 忙碌时后续消息照常受理排队，所以停的不只是当前这条：同一发起人在这条
    // route 上排着的也一起停，否则当前这条一停，后面那条接着就跑起来了。
    // 别人的任务不动（与「由发起人停止」的规则一致）。
    for (const task of stopping) {
      task.stopRequested = true;
      if (!task.sessionId && !task.triggerId && !task.dispatchAttempted) {
        this.settleLocalTerminal(task, '任务已停止。', 'interrupted');
      }
    }
    this.save();
    for (const task of stopping) {
      if (task.sessionId && task.triggerId) {
        try {
          await this.options.core.interrupt(task.sessionId, task.triggerId);
        } catch { /* poll authoritative terminal state */ }
      }
    }
  }
  const queued = stopping.length > 1 ? `，以及排在后面的 ${stopping.length - 1} 条消息` : '';
  const mentionClause = cancelledMention ? '，也停止了其他机器人转交过来的请求' : '';
  let reply: string;
  if (mediaCancelled && stopping.length) {
    reply = `已停止该消息的处理，并已请求停止当前任务${queued}${mentionClause}。`;
  } else if (mediaCancelled) {
    reply = cancelledMention
      ? '已停止该消息的处理，也停止了其他机器人转交过来的请求。'
      : '已停止该消息的处理。';
  } else if (stopping.length) {
    reply = `已请求停止当前任务${queued}${mentionClause}。`;
  } else if (cancelledMention) {
    reply = '已停止其他机器人转交过来的请求。';
  } else {
    reply = '当前没有运行中的任务。';
  }
  await this.options.transport.reply(ctx.message, reply);
}

/** A configured CLI command, passed to the route's idle session at most once. */
async function passthroughCommand(this: WecomBridge, ctx: InboundContext): Promise<void> {
  const { message, route, text } = ctx;
  this.save();
  this.admission('command', message);
  const sessionId = this.state.routes[route];
  if (ctx.active || !sessionId || this.state.sessionLocks?.[sessionId] || !this.options.core.slash) {
    await this.options.transport.reply(message, '需要已有的空闲 CLI 会话才能执行此命令。');
    return;
  }
  // Durable seen precedes this at-most-once operation. Never replay an
  // uncertain CLI command when its response is lost.
  try {
    await this.options.core.slash(sessionId, text);
    await this.options.transport.reply(message, '已提交 CLI 命令。');
  } catch (error) {
    if (isSlashSessionGone(error)) {
      // The core no longer has this session, so nothing ran: the route is
      // stale, and the conversation has no CLI session to run it in.
      if (this.state.routes[route] === sessionId) {
        delete this.state.routes[route];
      }
      this.save();
      await this.options.transport.reply(message, '需要已有的空闲 CLI 会话才能执行此命令。');
      return;
    }
    await this.options.transport.reply(message, '命令结果未确认，请检查会话；不会自动重试。');
  }
}

/** The text of the turn: a `/summary` prompt, a command trigger's prompt, or the message text itself. */
function turnText(this: WecomBridge, ctx: InboundContext, passthrough: string[]): TurnText {
  const { message, text, slashName, route } = ctx;
  const triggerConfig = this.policy().commandTriggers;
  const commandTrigger = triggerConfig?.enabled
    && isCommandTriggerChat(triggerConfig, message.conversationId)
    && !reservedCommandKind(slashName, new Set(passthrough))
    ? triggerConfig.commands.find(entry => entry.cmd === slashName)
    : undefined;
  const summary = text === '/summary'
    ? wecomObservedSummary(message, this.policy(), this.state, Date.now(), route)
    : undefined;
  const promptText = summary?.prompt
    ?? (commandTrigger
      ? renderCommandTriggerPrompt({ ...commandTrigger, args: commandTriggerArgs(text) }) ?? text
      : text);
  return { commandTrigger, summary, promptText };
}

/**
 * Admit the message as a new task of its route, in `sessionId` or a new
 * session: the task with its frozen request is saved before anything is sent,
 * then the "正在处理…" stream card opens.
 */
async function admitTask(
  this: WecomBridge,
  ctx: InboundContext,
  turn: TurnText,
  sessionId: string | undefined,
  attachments?: WecomLocalAttachment[],
  admission?: WecomInflightMediaAdmission,
): Promise<void> {
  const { message, route, key } = ctx;
  const { summary } = turn;
  const promptText = turn.promptText || (attachments?.length ? '（这条消息只有图片或文件，没有文字）' : turn.promptText);
  const policy = this.policy();
  let admitted = false;
  let attachmentsDiscarded = false;
  const cleanupAttachments = () => {
    if (!admitted && !attachmentsDiscarded && attachments?.length) {
      attachmentsDiscarded = true;
      discardWecomAttachments(attachments);
    }
  };
  let admissionNotice: Task['admissionNotice'];
  try {
    const repository = await turnRepository.call(this, { route, message, key, policy, sessionId });
    // A /stop that arrived during the (possibly peer) repository lookup wins over
    // admission: drop the files and stay silent; the queued stop command replies.
    if (attachments?.length && admission?.stopKey) {
      cleanupAttachments();
      recordStopCancelledAdmission(this, admission, admission.stopKey);
      rollbackTopicRoute.call(this);
      return;
    }
    // Session control (suspend / management confirm) can commit its lock while the
    // media downloads or the repository is scanned; the pre-download check in
    // receive() ran before that. Re-check the captured session before creating
    // the task, otherwise a suspended session still gets a trigger.
    if (sessionId && this.state.sessionLocks?.[sessionId]) {
      cleanupAttachments();
      await saveThenReply.call(this, ctx, '会话已暂停或管理操作尚未确认，请先在Dashboard恢复或检查会话。');
      return;
    }
    // A same-host peer's mention is taken off the lane (peer.ts acceptMention):
    // it may have become this route's task while this message waited on the
    // repository lookup. 同 route 已有任务时不再拒绝：这条照常受理，派发前先
    // 加入那条任务的会话（tick.ts joinRouteSession），不会另起一个。
    if ('refusal' in repository) {
      cleanupAttachments();
      await saveThenReply.call(this, ctx, repository.refusal);
      return;
    }
    // Do not use a stale ACL, policy, topicAgent scope, or repository selection
    // after waiting for a peer directory lookup.
    const currentPolicy = this.policy();
    if (message.syntheticWorker
      && !topicWorkerScopeAllows(currentPolicy.topicAgent, message.conversationId)) {
      cleanupAttachments();
      rollbackTopicRoute.call(this);
      this.options.log?.(`[topic-agent] 配置未启用或频道不在范围，跳过 synthetic worker ${message.messageId}`);
      return;
    }
    const now = Date.now();
    const current = nativeCapability(this.state.native!, currentPolicy, message, now, false);
    if (current === 'denied' || (ctx.capability === 'operate' && current !== 'operate')) {
      cleanupAttachments();
      await saveThenReply.call(this, ctx, '对话权限已变化，请重新确认权限。');
      return;
    }
    if (repository.selected
      && (repository.selected.revision !== nativePolicyRevision(currentPolicy)
        || nativePolicyRevision(currentPolicy) !== nativePolicyRevision(policy)
        || (!sessionId && !wecomRepositoryStillValid(repository.selected, currentPolicy.workingDirectory)))) {
      delete this.state.native!.selectedRepos[route];
      cleanupAttachments();
      await saveThenReply.call(this, ctx, '选仓配置已变化，请重新使用 /repo 选择仓库。');
      return;
    }
    if (!nativeReserve(this.state.native!, currentPolicy, message, key, now)) {
      cleanupAttachments();
      await saveThenReply.call(this, ctx, '当前对话额度已用完。');
      return;
    }
    const userText = currentPolicy.senderTag === false ? promptText : `[企业微信用户 ${message.userId}]\n${promptText}`;
    const frozen = wecomTurnRequest.call(this, {
      message,
      key,
      envelope: wecomTurnEnvelope(userText),
      policy: currentPolicy,
      sessionId,
      selected: repository.selected,
      attachments,
      ...(ctx.topicContext ? { topicContext: ctx.topicContext } : {}),
    });
    // The admission notice is recorded with the task, so the end of the turn
    // closes what was actually opened, whatever the policy is by then.
    // 频道回复不是可原地更新的流：每个帧都会成一条独立回复，所以频道任务不开
    // 「正在处理…」卡片（收到与完成由帖子上的表情表示，见 gateway/topic.ts）。
    admissionNotice = !currentPolicy.disableStreamingCard
      && currentPolicy.replyCardMode !== 'final-only'
      && !message.replyContext.topic
      ? 'stream'
      : 'none';
    this.state.tasks[key] = {
      message,
      route,
      request: frozen.request,
      streamId: key,
      createdAt: Date.now(),
      model: frozen.model,
      admissionNotice,
      workingDirectory: frozen.workingDirectory,
      ...(attachments?.length ? { attachments } : {}),
      ...(ctx.topicContext ? { topicContext: ctx.topicContext } : {}),
    };
    if (summary?.cursor) {
      (this.state.summaryCursors ??= {})[route] = summary.cursor;
    }
    // synthetic worker 任务已 durable 受理：清除工单上的待恢复 intent，与任务同一次保存。
    clearPendingWorkerIntent.call(this, message);
    this.save();
    admitted = true;
    // Task 已落盘：本轮路由的工单 mutation（含新登记）随任务正式提交，不再回滚。
    commitTopicRoute.call(this);
  } finally {
    cleanupAttachments();
  }
  // The task exists now: a /stop from here on finds and stops it like any task.
  if (admission) this.mediaAdmissions.delete(admission);
  this.admission('accepted', message);
  // A failed acknowledgement must never remove durable admission.
  try {
    if (admissionNotice === 'stream') {
      await this.options.transport.reply(message, '正在处理…', { streamId: key, finish: false });
    }
    if (admissionNotice !== 'none') {
      this.state.tasks[key].admissionNoticeSent = true;
      this.save();
    }
  } catch { /* final uses proactive delivery */ }
}
