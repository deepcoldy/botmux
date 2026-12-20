/**
 * Types of the WeCom bridge: its transport and core ports, the persisted task and
 * state document (state.json; the Dashboard reads the same shape), host control
 * results and the live policy snapshot.
 */
import type { WecomLocalAttachment } from '../media.js';
import type { NativeAskState } from '../native-ask.js';
import type {
  NativeGatewayAskSnapshot,
  NativeGatewayAskCallback,
  NativeGatewayScheduleRegistration,
  NativeGatewaySendKind,
  NativeGatewaySendSettlement,
  NativeGatewaySendSnapshot,
} from '../../../../core/native-gateway-contract.js';
import type { NativeFeedbackState } from '../native-feedback.js';
import type { WecomPlatformState } from '../native-platform.js';
import type { WecomNativePlatformConfig } from '../../config/native-platform-config.js';
import type { NativeCoreState } from '../native-core.js';
import type { WecomNativeCoreConfig } from '../../config/native-core-config.js';
import type { WecomSessionMode } from '../../config/session-mode.js';
import type { CommandTriggerConfig } from '../../../../bot-registry.js';
import type { TriggerRequest, TriggerResponse } from '../../../../services/trigger-types.js';
import type { WecomProgress } from '../presentation.js';
import type { LongReminderCycle, WecomReminderState } from '../reminders.js';
import type { CoreOnlyReminderState } from '../../../../core/core-only-reminder-state.js';
import type { WecomMessageConfig } from '../../config/message-config.js';
import type { FeedbackPolicy } from '../../../../services/feedback-policy.js';
import type { WecomInboundMessage, WecomTemplateCard, WecomCardEvent } from '../../protocol/types.js';
import type { WecomSessionOperation } from '../../contract/gateway-control.js';
import type { WecomMentionKind, WecomMentionRejection } from '../mention-relay.js';
import type { WecomTopicTicket, WecomTopicAgentConfig } from '../topic-agent/router.js';

// Session control operations and their result are wire types of the gateway
// control server; the contract owns them.
export type { WecomSessionOperation, WecomControlResult } from '../../contract/gateway-control.js';

export interface BridgeTransport {
  reply(message: WecomInboundMessage, text: string, options?: { streamId?: string; finish?: boolean }): Promise<void>;
  send(conversationId: string, text: string): Promise<void>;
  sendCard?(conversationId: string, card: WecomTemplateCard): Promise<void>;
  updateCard?(event: WecomCardEvent, card: WecomTemplateCard, options?: { everyone?: boolean }): Promise<void>;
  /** 频道贴表情：1 贴、0 取消（`aibot/topic/post_emoji`）。 */
  postEmoji?(context: {topicId: string; postId: string; replyId?: string}, emojiType: number, action: 0 | 1): Promise<void>;
  /** 频道发新帖（`aibot/topic/send_post`），返回新帖子 ID。 */
  sendTopicPost?(topicId: string, content: string): Promise<string>;
  /** 频道回复（`aibot/topic/send_reply`）。 */
  replyToTopic?(context: {topicId: string; postId: string; replyId?: string}, text: string): Promise<void>;
}

/** The guard invokes dispatch in the same turn as its last authorization check. */
export type WecomTriggerGuard = (dispatch: (signal?: AbortSignal) => Promise<TriggerResponse>) => Promise<TriggerResponse>;

export interface WecomCore {
  asks?(sessionId: string, triggerId: string): Promise<NativeGatewayAskSnapshot[]>;
  answerAsk?(sessionId: string, body: NativeGatewayAskCallback): Promise<{ outcome: string; answers?: string[][] }>;
  trigger(request: TriggerRequest, guard?: WecomTriggerGuard): Promise<TriggerResponse>;
  scheduleRegistration?(key: string): Promise<NativeGatewayScheduleRegistration>;
  result(sessionId: string, triggerId: string): Promise<TriggerResponse>;
  interrupt(sessionId: string, triggerId: string): Promise<void>;
  slash?(sessionId: string, command: string): Promise<void>;
  progress?(sessionId: string, triggerId: string): Promise<WecomProgress | undefined>;
  /** The model's `botmux send` messages of a live turn (bridge/model-sends.ts). */
  sends?(sessionId: string, triggerId: string): Promise<NativeGatewaySendSnapshot[]>;
  settleSend?(sessionId: string, settlement: NativeGatewaySendSettlement): Promise<boolean>;
  reminderState?(sessionId: string, triggerId: string): Promise<CoreOnlyReminderState | undefined>;
  close?(sessionId: string): Promise<{ ok: boolean }>;
}

export interface Task {
  message: WecomInboundMessage;
  route: string;
  streamId: string;
  sessionId?: string;
  triggerId?: string;
  /** Frozen before dispatch: retries must never change fresh/continuation semantics. */
  request: TriggerRequest;
  /** The message's images and files, downloaded at admission (gateway/media.ts).
   *  Kept so a new-session rebuild (bridge/tick.ts) lists the same files. */
  attachments?: WecomLocalAttachment[];
  /**
   * The quota-limit hand-over this task was moved to: the peer connection and
   * the turn it runs there. Peer trust is judged again at every step; a record
   * of an earlier version also carries `epoch` / `targetEpoch` and is treated
   * as authority changed (bridge/peer.ts).
   */
  peer?: { id: string; requestId: string; sessionId: string; triggerId: string; epoch?: unknown; targetEpoch?: unknown };
  fallbackIntent?: {
    id: string;
    peerId: string;
    status: 'pending' | 'accepted' | 'cancelled' | 'uncertain';
    limitKey: string;
  };
  dispatchAttempted?: boolean;
  stopRequested?: boolean;
  result?: string;
  /** The turn completed with no visible reply: the model decided nothing needed
   *  saying (the BOTMUX_NOTHING_TO_SEND sentinel settles as empty output). Set
   *  together with `result: ''` in one save; nothing is posted for it. */
  silent?: boolean;
  /** 频道任务已完成并贴过「DONE」表情（只贴一次）。 */
  topicDoneEmoji?: boolean;
  /** 频道任务结束时已把工单状态回写过（只写一次）。 */
  topicTicketSettled?: boolean;
  /** 这一轮的输出已由另一轮代答（CLI 把它折进了那一轮）：不再单独投递。 */
  absorbedIntoTurnId?: string;
  /**
   * 被吸收轮自己拿到的宿主合并答复原文（已脱敏）。正常情况下由宿主轮投递；
   * 宿主缺失/撤销/不可交付时，用它向被吸收者回退投递，也供 /summary 记忆
   * 写入真实摘要（不能像旧实现那样把 result 清空后写出空摘要）。
   */
  absorbedOutput?: string;
  /** core 终态（completed/interrupted/failed），用于频道工单状态与 DONE 表情判定。 */
  turnTerminalState?: string;
  /**
   * 终态记录的单调序号（连接内持久）。同一毫秒结束的多个任务据此决胜
   * 「谁更晚终态」，避免稳定排序在 completedAt 相等时回退到插入顺序（旧任务赢）。
   */
  terminalSeq?: number;
  /** 频道 Super-Agent 注入的上下文块（Worker 协议 / Router 工单表）。
   *  随任务保存，派发前重建请求（改投会话、会话失效重开）时原样带上。 */
  topicContext?: string;
  /** Attempts to close this task's open stream card without an answer (a
   *  silent turn). Bounded: stream
   *  frames update one message in place, so a repeat after a restart cannot add
   *  a second message, but a failing close is never retried for ever. */
  streamCloseAttempts?: number;
  /** What admission put in front of the requester before the answer
   *  (bridge/inbound.ts): a "正在处理…" stream card the answer finishes, or
   *  nothing. `private` (a separate private "正在处理…") was written by earlier
   *  versions only. Saved with the task in its admission save. Absent on tasks
   *  admitted by an earlier build. */
  admissionNotice?: 'stream' | 'private' | 'none';
  /** The platform acknowledged that admission notice. Saved right after it;
   *  only a confirmed notice is ever followed by a close. */
  admissionNoticeSent?: boolean;
  /** The platform acknowledged a progress frame on this task's stream (a frame
   *  that opens the stream card even when admission did not). Saved right
   *  after the acknowledgement. */
  streamFrameAcknowledged?: boolean;
  delivered?: boolean;
  /**
   * The turn's answer was actually committed to the platform (normal stream /
   * proactive send succeeded or the model sent its final itself). Distinct from
   * `delivered`, which `revoke()` also sets to mean "no more processing": an
   * absorbed member uses this to tell "host posted the merged answer" apart
   * from "host was revoked before posting".
   */
  answerDelivered?: boolean;
  revoked?: boolean;
  proactive?: boolean;
  nextPart?: number;
  createdAt?: number;
  completedAt?: number;
  usage?: TriggerResponse['usage'];
  model?: string;
  renderedResult?: string;
  renderedPrivacyKey?: string;
  progressText?: string;
  observedProgressSignature?: string;
  lastProgressAtMs?: number;
  progressGeneration?: number;
  noProgressNotified?: boolean;
  noProgressRetryAt?: number;
  runningCardAttempted?: boolean;
  finalCardAttempted?: boolean;
  controlsCardAttempted?: boolean;
  workingDirectory?: string;
  feedbackPolicy?: FeedbackPolicy;
  feedback?: Record<string, {
    key: string;
    semantic: string;
    reason?: string;
    comment?: string;
    at: number;
    revision: number;
    pending: boolean;
  }>;
  /** Card callbacks (by messageId) already acted on: a redelivered copy is ignored. */
  cardEvents?: Record<string, true>;
  /** Terminal-link callbacks (by messageId) whose mint the Dashboard rejected and
   *  whose clicker was told so; a redelivered copy that fails again stays quiet. */
  terminalMintRejections?: Record<string, true>;
  longReminder?: LongReminderCycle;
  /**
   * The same-host peers this task's group reply mentioned, saved with its
   * result (bridge/mention-delivery.ts). Handed over only after the answer is
   * delivered; each by its own fixed request id, so a resend after a lost
   * answer or a restart is taken once.
   */
  mentions?: WecomMentionIntent[];
  /**
   * A task a same-host peer handed over by mentioning this bot in a group
   * (bridge/peer.ts `mention`): who mentioned it, and what is left of the
   * chain's budget for this task's own mentions.
   */
  relay?: {
    sourceId: string;
    sourceName: string;
    requestId: string;
    chainId: string;
    budget: number;
    /** Absent: `mention` (written before replies went back). */
    kind?: WecomMentionKind;
    /**
     * The answer to this mention does not go back to the peer: when it was
     * taken, this bot could not hand over to it (trust one way only, or no
     * unique display name). Absent: it goes back.
     */
    noReturn?: true;
  };
  /** A handed-over task's 「正在处理…」 line was attempted (once; mention-relay.ts wecomMentionAck). */
  relayAckSent?: boolean;
  /** That line was followed by the silent-turn close (once): the turn ended with nothing to post. */
  relayCloseSent?: boolean;
  /**
   * What the model sent itself this turn with `botmux send`
   * (bridge/model-sends.ts): every message by its core id and how it was
   * settled, the progress written into the stream card, and whether the
   * turn's final answer is out — the end of the turn reads it (answer-delivery.ts).
   */
  modelSends?: ModelSends;
}

/** One peer a task's reply mentioned, and where its hand-over stands. */
export interface WecomMentionIntent {
  /** Configuration id of the peer connection. */
  peerId: string;
  /** The name the reply mentioned it by (its display name). */
  name: string;
  requestId: string;
  chainId: string;
  /** The budget the peer's task carries on. */
  budget: number;
  /** Absent: `mention`. */
  kind?: WecomMentionKind;
  /** Times a `reply` found the peer busy and waited (WECOM_MENTION_BUSY_RETRY_DELAYS_MS). */
  busyWaits?: number;
  status: 'pending' | 'accepted' | 'rejected' | 'failed';
  reason?: WecomMentionRejection;
  /** Requests sent so far. */
  attempts: number;
  /** No request before this time (epoch ms) after one that failed. */
  nextAttemptAt?: number;
  /** Set at the first request: no request after it (WECOM_MENTION_DEADLINE_MS). */
  deadline?: number;
  /** A request may have reached the peer without an answer coming back. */
  uncertain?: boolean;
  /** The group was told (or need not be) why the peer did not take it. */
  noticeSent?: boolean;
}

/** A task's own record of the messages its model sent (Task.modelSends). */
export interface ModelSends {
  /**
   * By core message id. `attempted` is saved before the platform is asked and
   * never asked again: after a restart it is reported as uncertain.
   */
  settled: Record<string, {
    kind: NativeGatewaySendKind;
    state: 'attempted' | 'delivered' | 'rejected' | 'uncertain';
    via?: 'card' | 'message' | 'topic_post';
    reason?: 'rate_limited' | 'send_failed' | 'not_allowed' | 'topic_unavailable';
    /** `topic_post` 成功时新建的帖子 ID。 */
    postId?: string;
  }>;
  /** The progress written into the stream card, in order. */
  card: string[];
  /** Legacy timestamps, ignored here. Keep an empty array on new records
   *  so older gateways can still read them after a rollback. */
  separate: number[];
  /** When the last stream frame of a model message was written (epoch ms). */
  lastCardAt?: number;
  /** The turn's final answer is out (`delivered`) or may be (`uncertain`). */
  final?: 'delivered' | 'uncertain';
  /** The final answer closed the stream card itself (a finish frame). */
  finalInCard?: boolean;
  /** The final answer was too long for one card frame and went out as separate
   *  messages after the card was closed on its progress frame. */
  cardClosed?: boolean;
  /** The model's raw final-answer text when the final was confirmed delivered
   *  (not the rendered card/message form). Adopted into `task.result` at turn
   *  settlement so summary / history / output-summary see the answer. */
  finalText?: string;
}

/**
 * What the core action of one host control reports (command.ts
 * requestWecomCoreSessionAction). `sessionGone`: the core answered definitely
 * that the session is no longer active, so the action did nothing; only
 * restart / resume / suspend report it.
 */
export interface WecomSessionActionResult {
  ok: boolean;
  sessionGone?: boolean;
}

export interface ControlIntent {
  sessionId: string;
  operation: WecomSessionOperation;
  /** `rejected`: the core definitely refused (the session is no longer active); see controlSession. */
  status: 'completed' | 'uncertain' | 'pending' | 'rejected';
  /** When the intent was recorded (epoch ms). Absent on intents of earlier
   *  versions until a prune stamps them (bridge/prune.ts). */
  at?: number;
}

export interface State  extends WecomReminderState, WecomPlatformState, NativeFeedbackState, NativeAskState {
  native?: NativeCoreState;
  /** Authenticated group input from allowed users, by group scope. A new
   *  revision fences schedules created before a group was revoked. */
  scheduleGroups?: Record<string, { revision: string; users: Record<string, number> }>;
  sessionLocks?: Record<string, 'pending' | 'suspended' | 'uncertain'>;
  controls?: Record<string, ControlIntent>;
  version: 1;
  botId: string;
  connectionId?: string;
  coreIdentity?: string;
  routes: Record<string, string>;
  /** Inbound messages already handled, by the task key of their msgid: when
   *  (epoch ms). Earlier versions wrote `true`; a prune stamps those with its
   *  own time (bridge/prune.ts). Readers only test for presence. */
  seen: Record<string, true | number>;
  tasks: Record<string, Task>;
  /**
   * 频道工单（Super-Agent：Ticket = 帖子），按频道 ID 分组。
   * 缺省表示从未启用过 topicAgent，读写都按空处理。
   */
  topicTickets?: Record<string, WecomTopicTicket[]>;
  /** 连接级单调工单号水位，保证跨频道（entry/worker 分频道）Ticket ID 无歧义。 */
  topicTicketSeq?: number;
  /** 连接级单调终态序号水位，给同一毫秒结束的任务一个明确的终态先后。 */
  terminalSeq?: number;
}

export interface WecomBridgePolicy  extends WecomMessageConfig, WecomNativeCoreConfig, WecomNativePlatformConfig {
  allowedUsers: string[];
  blockedUsers?: string[];
  role?: { content: string; injectMode: 'every' | 'once' };
  commandTriggers?: CommandTriggerConfig;
  sessionMode?: WecomSessionMode;
  sessionModeEpoch?: string;
  /** 频道 Super-Agent（Ticket = 帖子）；缺省关闭，关闭时频道行为与之前一致。 */
  topicAgent?: WecomTopicAgentConfig;
  senderTag?: boolean;
  hideLocalAddresses?: boolean;
  workingDirectory?: string;
  customPassthroughCommands?: string[];
  model?: string;
  cli?: string;
}
