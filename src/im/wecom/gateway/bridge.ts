/**
 * The WeCom bridge: owns the persisted state document of one `botmux wecom`
 * connection and turns platform events into core turns and replies.
 *
 * The class holds the state, the constructor loads and normalises state.json, and the
 * methods forward to the modules under ./bridge/, which run with `this` bound to the
 * bridge. ./bridge/types.ts holds the transport / core ports and the state shape.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { AsyncSerialQueue } from '../../../utils/async-serial-queue.js';
import type { TerminalMintClient } from './bridge/terminal-mint.js';
import type { requestNativePeer, NativePeerRequest } from './native-peers.js';
import type { WecomPeerOperation } from '../config/peer-trust.js';
import type { WecomRepository } from './native-repos.js';
import { emptyNativeCoreState, nativeCanApprove } from './native-core.js';
import { WECOM_ONBOARDING_TIPS } from './presentation.js';
import { wecomRouteForMessage } from '../config/session-mode.js';
import type { TriggerResponse } from '../../../services/trigger-types.js';
import { WecomReminderController } from './reminders.js';
import type { WecomInboundMessage, WecomTemplateCard, WecomCardEvent } from '../protocol/types.js';
import type { WecomAdmissionEvent, WecomAdmissionOutcome } from '../contract/dashboard-dto.js';
import type { WecomMediaOptions } from './media.js';
import type { WecomTerminalAuthorization } from '../contract/gateway-control.js';
import type { WecomStateWriteFailure } from '../contract/state-write-failure.js';
import type {
  State,
  WecomBridgePolicy,
  BridgeTransport,
  WecomCore,
  Task,
  WecomSessionOperation,
  WecomSessionActionResult,
  WecomControlResult,
} from './bridge/types.js';
import * as stateStore from './bridge/state-store.js';
import * as access from './bridge/access.js';
import * as addressing from './bridge/addressing.js';
import * as outbound from './bridge/outbound.js';
import * as peer from './bridge/peer.js';
import * as cardEvents from './bridge/card-events.js';
import * as sessionControl from './bridge/session-control.js';
import * as inbound from './bridge/inbound.js';
import * as results from './bridge/results.js';
import * as tickLoop from './bridge/tick.js';
import * as schedules from './bridge/schedules.js';
import { recoverTopicWorkerIntents } from './bridge/topic-agent.js';

export type {
  BridgeTransport,
  WecomCore,
  WecomSessionOperation,
  WecomSessionActionResult,
  WecomControlResult,
  WecomBridgePolicy,
} from './bridge/types.js';

/** A media message queued or downloading before its task exists (see WecomBridge.mediaAdmissions). */
export interface WecomInflightMediaAdmission {
  userId: string;
  chatType: string;
  conversationId: string;
  /** Aborts the current download as soon as a matching `/stop` arrives. */
  controller: AbortController;
  /** Key of the `/stop` message that cancelled this admission, once one did. */
  stopKey?: string;
  /** The original inbound media message, used to re-admit it if the speculative `/stop` is later denied. */
  message?: WecomInboundMessage;
}

/** A peer's group hand-over being taken off the lane before its task exists (see WecomBridge.mentionAdmissions). */
export interface WecomInflightMentionAdmission {
  userId: string;
  chatType: string;
  conversationId: string;
  /** What the request id's durable receipt is checked against (bridge/peer.ts acceptMention). */
  receipt: { hash: string; sourceId: string; sourceUser: string };
  /** Key of the `/stop` message that cancelled this admission, once one did. */
  stopKey?: string;
}

/** One off-lane `/stop` fast path's mutations before its lane job runs (memory only; rolled back if the lane denies `/stop`). */
export interface WecomPendingStopMarks {
  message: WecomInboundMessage;
  /** Stream ids of tasks whose `stopRequested` this `/stop` marked on the fast path. */
  tasks: Set<string>;
  /** Peer mention receipts this `/stop` marked `cancelled`, mapped to their prior value (typically undefined). */
  peerReceipts: Map<string, NonNullable<NonNullable<State['native']>['peerReceipts']>[string] | undefined>;
  /** In-flight mention admissions (`requestId`) stamped with this `/stop` key. */
  mentionAdmissions: Set<string>;
  /** In-flight media admissions stamped with this `/stop` key. */
  mediaAdmissions: Set<WecomInflightMediaAdmission>;
}

/** Pending fast-path stop ownership for one task (`streamId`) until confirmed on the lane or rolled back. */
export interface WecomPendingTaskStop {
  stopKeys: Set<string>;
  /** Present only when the fast path itself locally settled this undispatched task. */
  locallySettled?: { terminalSeq: number | undefined };
}

export class WecomBridge {
  state: State;
  readonly reminders: WecomReminderController;
  /** Per route, the repositories its latest bare `/repo` listed: what `/repo <n>` picks from. Memory only. */
  readonly repoListings = new Map<string, WecomRepository[]>();
  /**
   * Group hand-overs a peer asked for that are being taken now, by request id
   * (bridge/peer.ts acceptMention). Such an admission runs off the lane and may
   * be parked in repository selection before its task exists; a `/stop` in that
   * window has no task to set `stopRequested` on, so the off-lane stop fast path
   * marks the matching admissions instead, and acceptMention cancels itself
   * when it wakes marked. Matched on the stable chat+user tuple, not the
   * mode/epoch-derived route, so a session-mode switch during the wait cannot
   * separate the two sides. An entry lives only while its admission does.
   * Memory only: the durable cancelled receipt covers replays.
   */
  readonly mentionAdmissions = new Map<string, WecomInflightMentionAdmission>();
  /** Keys of the `/stop` messages that cancelled a peer's hand-over before its
   *  task existed: the same `/stop` in the lane says so. Removed when that
   *  `/stop` settles in the lane, whichever command answered it. Memory only. */
  readonly stopCancelledMentions = new Set<string>();
  poisoned = false;
  halted = false;
  private onboardingTipsAttempted = false;
  /** The lane network-bound work runs on, one task at a time (bridge/state-store.ts enqueue). */
  readonly serial = new AsyncSerialQueue();
  /** A failed CLI-ask dispatch was logged and no tick has dispatched asks cleanly since (set in bridge/running-turn.ts, reset in bridge/tick.ts). Memory only. */
  asksFailureLogged = false;
  /** The text of the last successful write of state.json; unset until this bridge first wrote (bridge/state-store.ts). Memory only. */
  savedState: string | undefined = undefined;
  /** When this bridge last pruned its state (bridge/prune.ts); unset until the first prune. Memory only. */
  lastPruneAt: number | undefined = undefined;
  /** Every media admission received but not yet saved as a task, including ones
   * still queued behind another lane job. A matching `/stop` marks and aborts
   * all of them before a queued tick can dispatch. Entries are removed when the
   * task is saved or the receive job settles. Memory-only: a restart kills the
   * download and the message is redelivered. */
  readonly mediaAdmissions = new Set<WecomInflightMediaAdmission>();
  /** Keys of the `/stop` messages that cancelled a media admission before its
   *  task existed. Each is consumed by that same `/stop` in the lane for its
   *  reply, and always cleared when that `/stop` settles. Memory only. */
  readonly stopCancelledAdmissions = new Set<string>();
  /** Off-lane `/stop` fast-path mutations awaiting lane confirmation, keyed by stop message key. Memory only. */
  readonly pendingStopMarks = new Map<string, WecomPendingStopMarks>();
  /** Tasks (`streamId`) currently marked `stopRequested` only by pending off-lane `/stop` fast paths. Memory only. */
  readonly pendingTaskStops = new Map<string, WecomPendingTaskStop>();
  /** Last queued whole-group /revoke per chat. The serial lane decides every
   * earlier one first. Schedules run off the lane and must not overtake it. */
  readonly pendingGroupRevocations = new Map<string, AbortSignal>();
  /** Only outstanding schedule POSTs, by run id. Recovery requests stay independent. */
  readonly pendingScheduleAdmissions = new Map<string, { chatId: string; controller: AbortController }>();
  /** Deterministic synthetic Worker message ids whose `receive` admission is
   *  still queued/running. The tick retry sweep must not enqueue a second
   *  admission for the same durable `pendingWorker` intent. Memory only. */
  readonly workerIntentInFlight = new Set<string>();
  /**
   * Deep snapshot of topicTickets taken just before a lane job runs topic
   * routing. If the message is refused before a Task is durably admitted, the
   * routing-created/reopened ticket mutation is rolled back (so a rejected
   * admission leaves no `open` ghost ticket that sticky could misroute).
   * Cleared on successful admit. Memory only; never persisted itself.
   */
  topicRouteRollback?: Record<string, unknown>;

  constructor(readonly options: {
    botId: string;
    connectionId?: string;
    allowedUsers: string[];
    policy?: () => WecomBridgePolicy;
    onAdmission?: (event: WecomAdmissionEvent) => void | Promise<void>;
    onGroupInput?: () => void;
    coreIdentity?: string;
    stateFile: string;
    transport: BridgeTransport;
    core: WecomCore;
    peerRequest?: typeof requestNativePeer;
    /** Tests only: the WeCom configuration root peers are looked up in (production: wecomRoot()). */
    peerRoot?: string;
    /** Diagnostic lines of the gateway log (production: stderr). */
    log?: (line: string) => void;
    /**
     * Hears the first failed write of state.json, once, after the bridge is
     * poisoned (bridge/state-store.ts save). Observation only: a throw or a
     * rejection is ignored.
     */
    onStateWriteFailure?: (failure: WecomStateWriteFailure) => void | Promise<void>;
    /** Tests only. Production signs a new client for every terminal link, at the
     *  Dashboard port `.dashboard-port` names at that moment (bridge/terminal-mint.ts). */
    terminalMintClient?: TerminalMintClient;
    /**
     * Where inbound images and files go (gateway/media.ts): the managed core's
     * attachment bucket. Unset (an external core, whose data directory the
     * gateway does not know) keeps refusing messages that carry media.
     */
    media?: WecomMediaOptions;
  }) {
    this.state = existsSync(options.stateFile)
      ? stateStore.readWecomStateFile(options.stateFile)
      : { version: 1, botId: options.botId, routes: {}, seen: {}, tasks: {} };
    if (options.connectionId) {
      if (this.state.connectionId && this.state.connectionId !== options.connectionId) {
        throw new Error('wecom_connection_identity_mismatch');
      }
      this.state.connectionId = options.connectionId;
    }
    this.state.seen ??= {};
    this.state.native ??= emptyNativeCoreState();
    if (typeof this.state.native !== 'object' || Array.isArray(this.state.native)) {
      throw new stateStore.WecomStateFileUnreadableError();
    }
    // A record missing some of its tables gets them empty; every other key it
    // carries, known or not, is kept as it is.
    const nativeDefaults = emptyNativeCoreState();
    for (const table of ['grants', 'requests', 'receipts', 'privateUsers', 'selectedRepos', 'actions'] as const) {
      (this.state.native as unknown as Record<string, unknown>)[table] ??= nativeDefaults[table];
    }
    this.state.native.epoch ??= nativeDefaults.epoch;
    for (const receipt of Object.values(this.state.native.peerReceipts ?? {})) {
      if (receipt.status === 'pending') {
        receipt.status = 'uncertain';
      }
    }
    for (const key of Object.keys(this.state.native.actions)) {
      if (this.state.native.actions[key] === 'pending') {
        this.state.native.actions[key] = 'uncertain';
      }
    }
    this.reminders = new WecomReminderController({
      state: this.state,
      tasks: () => Object.values(this.state.tasks),
      policy: () => {
        try {
          return this.policy();
        } catch {
          return {};
        }
      },
      allowed: (user, task) => access.allowed.call(this, user, task.message),
      current: task => {
        try {
          return !!task.sessionId
            && this.state.routes[task.route] === task.sessionId
            && !['pending', 'uncertain'].includes(this.state.sessionLocks?.[task.sessionId] ?? '')
            && wecomRouteForMessage(task.message, this.policy()) === task.route;
        } catch {
          return false;
        }
      },
      reminderState: options.core.reminderState
        ? (sid, trigger) => options.core.reminderState!(sid, trigger)
        : undefined,
      send: (recipient, text, task) => {
        // 频道任务的提醒必须回到帖子下：recipient 只是频道 ID，直发 aibot_send_msg
        // 在频道里不可达。owner 私聊提醒不传 task，仍走原 recipient（用户 ID）。
        if (task?.message?.replyContext?.topic) {
          return this.sendToTask(task as Task, text);
        }
        return options.transport.send(recipient, text);
      },
      sanitize: text => this.sanitize(text),
      save: () => this.save(),
      now: Date.now,
    });
    for (const intent of Object.values(this.state.controls ?? {})) {
      if (intent.status === 'pending') {
        intent.status = 'uncertain';
        if (intent.operation !== 'interrupt') {
          (this.state.sessionLocks ??= {})[intent.sessionId] = 'uncertain';
        }
      }
    }
    if (this.state.version !== 1 || this.state.botId !== options.botId || !this.state.routes || !this.state.tasks) {
      throw new Error('企微状态文件版本或机器人身份不匹配');
    }
    if (options.coreIdentity) {
      if ((this.state.coreIdentity && this.state.coreIdentity !== options.coreIdentity)
        || (!this.state.coreIdentity && Object.keys(this.state.tasks).length > 0)) {
        throw new Error('桥接状态不属于当前专用 core，请指定独立的新 stateDir；原状态保持不变');
      }
      this.state.coreIdentity = options.coreIdentity;
    }
    // Upgrade only from durable authenticated fresh-task admission, never the
    // latest speaker of a continued/shared session. First creator remains fixed.
    for (const task of Object.values(this.state.tasks)) {
      this.reminders.rememberOwner(task, !task.request.target.sessionId);
    }
    // 恢复「已发帖落盘但 Worker 尚未受理」的 topic_post intent（崩溃半写窗）。
    recoverTopicWorkerIntents.call(this);
  }

  // Gateway API (command.ts, gateway-control.ts).
  receive(message: WecomInboundMessage): Promise<void> {
    return inbound.receive.call(this, message);
  }

  tick(): Promise<void> {
    return tickLoop.tick.call(this);
  }

  scheduleGroups(): schedules.ScheduleGroup[] {
    return schedules.scheduleGroups(this);
  }

  executeSchedule(input: schedules.ScheduleExecution): Promise<void> {
    return schedules.executeSchedule(this, input);
  }

  receiveCardEvent(event: WecomCardEvent): Promise<void> {
    return cardEvents.receiveCardEvent.call(this, event);
  }

  controlSession(
    input: {
      sessionId: string;
      operation: WecomSessionOperation;
      requestId: string;
      expectedGeneration?: string;
      authorize?: () => boolean;
    },
    action: (sessionId: string, operation: WecomSessionOperation) => Promise<WecomSessionActionResult>,
  ): Promise<WecomControlResult> {
    return sessionControl.controlSession.call(this, input, action);
  }

  receivePeer(input: NativePeerRequest): Promise<Record<string, unknown>> {
    return peer.receivePeer.call(this, input);
  }

  terminalAuthorization(
    input: {
      identity: { provider: string; connectionId: string; botId: string; userId: string };
      sessionId: string;
      triggerId: string;
      permission: 'read' | 'write';
    },
  ): WecomTerminalAuthorization {
    return access.terminalAuthorization.call(this, input);
  }

  halt(): void {
    this.halted = true;
    for (const pending of this.pendingScheduleAdmissions.values()) pending.controller.abort();
  }

  /** The signed request can confirm the paired owner, never pick a chat or supply content. */
  async sendOnboardingTips(ownerHash: string): Promise<boolean> {
    if (this.onboardingTipsAttempted || this.halted || this.poisoned) return false;
    const policy = this.policy();
    const [owner] = policy.allowedUsers;
    if (policy.allowedUsers.length !== 1 || !owner || owner === '*' || !nativeCanApprove(policy, owner)
      || createHash('sha256').update(owner).digest('hex') !== ownerHash) return false;
    // An ACK can be lost after delivery. Claim the one attempt before sending.
    this.onboardingTipsAttempted = true;
    await this.options.transport.send(owner, WECOM_ONBOARDING_TIPS);
    return true;
  }

  // Shared by the ./bridge/ modules through `this`; not used outside the gateway bridge.
  policy(): WecomBridgePolicy {
    return this.options.policy?.() ?? { allowedUsers: this.options.allowedUsers };
  }

  save(): void {
    return stateStore.save.call(this);
  }

  /**
   * 给任务盖一个连接内单调递增的终态序号。completedAt 只到毫秒，同 tick 同毫秒
   * 结束的两个任务需要它来决定「最近终态」（旧实现稳定排序会让先插入的旧任务赢）。
   * 序号随 state.json 持久，重启后继续递增。
   */
  stampTerminalSeq(task: Task): void {
    const seq = (this.state.terminalSeq ?? 0) + 1;
    this.state.terminalSeq = seq;
    task.terminalSeq = seq;
  }

  /**
   * 所有「本地直接终结」出口（真实 /stop 提前写 result、锁/仓储/trigger 拒绝、
   * 附件失效等）的统一收口：一次性写全 result + 终态 + completedAt + 单调 seq，
   * 避免某个入口只写 result 而让 tick 跳过收尾，导致工单误判 done/贴 DONE。
   * 调用方负责随后 save()。
   */
  settleLocalTerminal(task: Task, result: string, terminalState: 'failed' | 'interrupted'): void {
    // 幂等：同一条真实 /stop 会先后经过 off-lane stopBesideTheLane 与 lane
    // stopCommand 两个入口。首次收口即确定终态时刻/序号；重复调用不得刷新
    // completedAt/terminalSeq，否则较早的停止会被伪装成最晚终态、压过其后的成功。
    if (task.terminalSeq != null && task.turnTerminalState) return;
    task.result = result;
    task.turnTerminalState = terminalState;
    task.completedAt = Date.now();
    this.stampTerminalSeq(task);
  }

  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    // Instantiated explicitly so Function.prototype.call keeps the type parameter.
    return (stateStore.enqueue<T>).call(this, fn);
  }

  capability(message: Pick<WecomInboundMessage, 'userId' | 'chatType' | 'conversationId'>, quota?: boolean) {
    return access.capability.call(this, message, quota);
  }

  taskAllowed(task: Task): boolean {
    return access.taskAllowed.call(this, task);
  }

  allowed(userId: string): boolean {
    return access.allowed.call(this, userId);
  }

  revoke(task: Task): void {
    return access.revoke.call(this, task);
  }

  recipient(task: Task): string {
    return addressing.recipient.call(this, task);
  }

  sendToTask(task: Task, text: string): Promise<void> {
    return addressing.sendToTask.call(this, task, text);
  }

  replyTask(task: Task, text: string, options?: { streamId?: string; finish?: boolean }): Promise<void> {
    return addressing.replyTask.call(this, task, text, options);
  }

  routeForMessage(message: WecomInboundMessage): string {
    return addressing.routeForMessage.call(this, message);
  }

  sanitize(text: string, policy?: WecomBridgePolicy): string {
    return outbound.sanitize.call(this, text, policy);
  }

  sanitizeCard(card: WecomTemplateCard): WecomTemplateCard {
    return outbound.sanitizeCard.call(this, card);
  }

  sendCard(recipient: string, card: WecomTemplateCard): Promise<void> {
    return outbound.sendCard.call(this, recipient, card);
  }

  updateCard(event: WecomCardEvent, card: WecomTemplateCard, options?: { everyone?: boolean }): Promise<void> {
    return outbound.updateCard.call(this, event, card, options);
  }

  peerAccepted(peerId: string, operation: WecomPeerOperation): boolean {
    return peer.peerAccepted.call(this, peerId, operation);
  }

  peerOnline(peerId: string, groupId?: string): boolean {
    return peer.peerOnline.call(this, peerId, groupId);
  }

  localPeerIds(): string[] {
    return peer.localPeerIds.call(this);
  }

  selfDisplayName(): string | undefined {
    return peer.selfDisplayName.call(this);
  }

  mentionablePeers(groupId: string): Array<{ id: string; name: string }> {
    return peer.mentionablePeers.call(this, groupId);
  }

  mentionTargets(): Array<{ id: string; name: string }> {
    return peer.mentionTargets.call(this);
  }

  sendPeer(peerId: string, body: NativePeerRequest): Promise<Record<string, unknown>> {
    return peer.sendPeer.call(this, peerId, body);
  }

  peerBody(
    peerId: string,
    message: WecomInboundMessage,
    operation: NativePeerRequest['operation'],
    requestId: string,
  ): NativePeerRequest {
    return peer.peerBody.call(this, peerId, message, operation, requestId);
  }

  peerCall(task: Task, operation: 'result' | 'interrupt'): Promise<TriggerResponse> {
    return peer.peerCall.call(this, task, operation);
  }

  admission(outcome: WecomAdmissionOutcome, message: WecomInboundMessage): void {
    return inbound.admission.call(this, outcome, message);
  }

  isTaskStopEffective(task: Task): boolean {
    return inbound.isTaskStopEffective.call(this, task);
  }

  isTaskStopAuthoritative(task: Task): boolean {
    return inbound.isTaskStopAuthoritative.call(this, task);
  }

  isTaskStopPending(task: Task): boolean {
    return inbound.isTaskStopPending.call(this, task);
  }

  resultPrivacyKey(policy: WecomBridgePolicy): string {
    return results.resultPrivacyKey.call(this, policy);
  }

  renderTaskResult(task: Task, policy: WecomBridgePolicy): string {
    return results.renderTaskResult.call(this, task, policy);
  }

  auxiliaryCards(task: Task): Promise<void> {
    return results.auxiliaryCards.call(this, task);
  }
}
