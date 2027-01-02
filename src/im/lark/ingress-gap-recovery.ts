/**
 * 单机（非 primary）长断线 / 重启后的入站补收：断点持久化、补收窗口和逐条判定。
 *
 * 取群、分页、归一化复用 primary history recovery（event-dispatcher），判定通过的消息
 * 交回原 `im.message.receive_v1` 入口，照常走持久去重、准入、路由和串行队列。这里只放
 * 不碰网络的部分，运行时与只读预演共用同一套判定。
 */
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../../config.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { extractListenerMessageText } from '../../services/message-listener.js';
import { messageMentionsBot } from './message-parser.js';

/** 运行中断线超过它才补收；进程启动后的第一遍不看它。启动补收里比它新的真人消息按实时消息处理。 */
export const INGRESS_GAP_THRESHOLD_MS = 2 * 60_000;
/** 断点左侧多扫的余量；断点右侧同宽的一段消息可能已经送达过。 */
export const INGRESS_GAP_MARGIN_MS = 2 * 60_000;
/** 一次补收最多回看这么久，更早的消息不再自动处理。 */
export const INGRESS_GAP_MAX_WINDOW_MS = 24 * 60 * 60_000;

/** 飞书没收到确认时最晚一档重推的间隔；比它新的消息还等得到重推。 */
export const LARK_LAST_REPUSH_MS = 6 * 60 * 60_000;

/** 断点写盘间隔；进程停摆时 healthyAt 最多落后这么久。 */
export const INGRESS_GAP_FLUSH_MS = 30_000;

export interface IngressGapCheckpoint {
  /** 最后一次真实收到长连接帧（事件或 pong）的时间。 */
  healthyAt?: number;
  /** 写这份断点的进程最后一次存活的时间。 */
  aliveAt?: number;
  /** 还没补齐的最早时刻：断线时记下，补收完整跑完才清掉；跨 WS 重建保留最早值。 */
  outageFrom?: number;
  /** 这次断线还没补齐期间第一次连上（或别的版本开始收）的时刻，此后的消息可能已经实时送达。 */
  liveSince?: number;
  /** 旧版证据可能已提前裁剪：只能保守跳过未知消息，绝不能把这一遍记成补齐。 */
  legacyEvidenceIncomplete?: boolean;
  lastScan?: IngressGapScanAudit;
}

export interface IngressGapWindow {
  since: number;
  until: number;
  outageFrom: number;
  liveSince?: number;
  /** 模糊旧证据覆盖范围内的未知消息必须全部扣住，不看 8h 去重下界。 */
  legacyEvidenceIncomplete?: boolean;
  /** 断点早于 24 小时上限，`since` 之前的消息没有扫。 */
  capped: boolean;
  /** 连续扫描失败后把窗口缩窄到最近一段，`since` 之前的消息主动放弃。 */
  narrowed?: true;
  /** 进程启动后的第一遍补收：停机再短也扫。 */
  startup?: true;
}

export type IngressGapDecision =
  | 'dispatch'
  | 'outside-window'
  | 'recalled'
  | 'bot-sender'
  | 'system'
  | 'not-mentioned'
  | 'substitute-expired'
  | 'substitute-elsewhere'
  | 'control-command'
  | 'already-replied'
  | 'deduped'
  | 'dedup-expired'
  | 'identity-unresolved';

/** 群里给 AI 分身的提问：可以补答；太久以前、不再以机主身份回答；或由插件回答，不在这里补。 */
export type IngressGapSubstituteQuestion = 'answerable' | 'expired' | 'elsewhere';

export interface IngressGapVerdict {
  messageId: string;
  createTime: number;
  decision: IngressGapDecision;
  /** decision 为 already-replied 时，本 bot 直接回复它的那条消息。 */
  repliedBy?: string;
}

export interface IngressGapScanAudit {
  at: number;
  since: number;
  until: number;
  outageFrom: number;
  capped: boolean;
  chats: number;
  scanned: number;
  /** 交给原入口的条数；之后仍可能被准入拒绝，或因需要外部授权而不执行。 */
  handedToEntry: number;
  skipped: Partial<Record<IngressGapDecision, number>>;
  /** 窗口内消息超过单群扫描上限，只看了最新的一段。 */
  truncatedChats: string[];
  /** 机器人已不在群或群已解散，没有读到。 */
  unavailableChats: string[];
  /** 私聊只覆盖已有会话的容器；读会话库失败时为 unavailable。 */
  p2pCoverage: 'known-sessions' | 'unavailable';
}

export type IngressGapCheckpointRead =
  | { kind: 'missing' }
  | { kind: 'corrupt' }
  | { kind: 'ok'; checkpoint: IngressGapCheckpoint };

function checkpointFile(larkAppId: string): string {
  return join(config.session.dataDir, 'dedup', `ingress-gap-${larkAppId}.json`);
}

function optionalTime(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

export function readIngressGapCheckpoint(larkAppId: string, now = Date.now()): IngressGapCheckpointRead {
  const file = checkpointFile(larkAppId);
  if (!existsSync(file)) return { kind: 'missing' };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'corrupt' };
    // 晚于现在的时间（人工改错或时钟回拨）会让窗口一直为空，和读不懂一样按损坏处理。
    const times = [parsed.healthyAt, parsed.aliveAt, parsed.outageFrom, parsed.liveSince];
    if (!times.every(optionalTime) || times.some(value => value !== undefined && value > now + INGRESS_GAP_FLUSH_MS)) {
      return { kind: 'corrupt' };
    }
    if (parsed.legacyEvidenceIncomplete !== undefined && typeof parsed.legacyEvidenceIncomplete !== 'boolean') {
      return { kind: 'corrupt' };
    }
    return { kind: 'ok', checkpoint: parsed as IngressGapCheckpoint };
  } catch {
    return { kind: 'corrupt' };
  }
}

/** 损坏的断点改名留存，再由新进程重写。 */
export function quarantineIngressGapCheckpoint(larkAppId: string, now = Date.now()): string {
  const file = checkpointFile(larkAppId);
  const kept = `${file}.corrupt-${now}`;
  renameSync(file, kept);
  return kept;
}

export function writeIngressGapCheckpoint(larkAppId: string, checkpoint: IngressGapCheckpoint): void {
  const file = checkpointFile(larkAppId);
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(checkpoint));
}

/**
 * 重启时还没补齐的起点。真实晚于我方存活边界的第一个认领才是外来覆盖起点；我方 aliveAt
 * 本身不能证明外部版本在收。旧版可能已提前裁剪认领时，只能沿用保守覆盖边界防止重复，
 * 并返回持久化的不完整标记：这一遍可以补明确安全的前段，但永远不能据此清掉断点。
 */
export function restartOutageFrom(
  checkpoint: IngressGapCheckpoint,
  evidence: {
    latestAt?: number;
    firstForeignAt?: number;
    legacyEvidenceIncomplete?: boolean;
  },
): { outageFrom?: number; liveSince?: number; legacyEvidenceIncomplete?: boolean } {
  const foreign = evidence.firstForeignAt !== undefined;
  const legacyEvidenceIncomplete = checkpoint.legacyEvidenceIncomplete === true
    || evidence.legacyEvidenceIncomplete === true;
  if (checkpoint.outageFrom !== undefined) {
    if (legacyEvidenceIncomplete) {
      const uncertainFrom = Math.min(
        checkpoint.liveSince ?? Infinity,
        checkpoint.aliveAt ?? evidence.firstForeignAt ?? 0,
      );
      return {
        outageFrom: checkpoint.outageFrom,
        ...(Number.isFinite(uncertainFrom) ? { liveSince: uncertainFrom } : {}),
        legacyEvidenceIncomplete: true,
      };
    }
    const liveSince = foreign ? evidence.firstForeignAt : checkpoint.liveSince;
    return { outageFrom: checkpoint.outageFrom, ...(liveSince !== undefined ? { liveSince } : {}) };
  }
  const recorded = checkpoint.healthyAt;
  if (recorded === undefined) return legacyEvidenceIncomplete ? { legacyEvidenceIncomplete: true } : {};
  if (legacyEvidenceIncomplete) {
    const uncertainFrom = Math.min(checkpoint.liveSince ?? Infinity, checkpoint.aliveAt ?? evidence.firstForeignAt ?? 0);
    return {
      outageFrom: recorded,
      ...(Number.isFinite(uncertainFrom) ? { liveSince: uncertainFrom } : {}),
      legacyEvidenceIncomplete: true,
    };
  }
  return { outageFrom: foreign ? Math.max(recorded, evidence.latestAt!) : recorded };
}

export function planIngressGapWindow(
  outageFrom: number | undefined,
  now: number,
  liveSince?: number,
  legacyEvidenceIncomplete?: boolean,
  startup?: boolean,
): IngressGapWindow | undefined {
  if (outageFrom === undefined || (!startup && now - outageFrom <= INGRESS_GAP_THRESHOLD_MS)) return undefined;
  const wanted = outageFrom - INGRESS_GAP_MARGIN_MS;
  const since = Math.max(wanted, now - INGRESS_GAP_MAX_WINDOW_MS);
  return {
    since,
    until: now,
    outageFrom,
    ...(liveSince !== undefined ? { liveSince } : {}),
    ...(legacyEvidenceIncomplete ? { legacyEvidenceIncomplete: true } : {}),
    capped: since > wanted,
    ...(startup ? { startup: true as const } : {}),
  };
}

/** 重试沿用同一个窗口，左端仍按当前时间封顶 24 小时。 */
export function capIngressGapWindow(window: IngressGapWindow, now: number): IngressGapWindow {
  const floor = now - INGRESS_GAP_MAX_WINDOW_MS;
  return window.since >= floor ? window : { ...window, since: floor, capped: true };
}

/** 连续因扫描上限或超时失败达到该次数后，自动缩窄补拉窗口，避免高活跃大群陷入无限重试死循环。 */
export const INGRESS_GAP_FAILURE_NARROW_THRESHOLD = 3;
/** 连续超时/超限后保留的最近热消息窗口（15 分钟）。 */
export const INGRESS_GAP_NARROW_WINDOW_MS = 15 * 60_000;

/** 整遍恢复看门狗触发时，活跃 worker 所处的实际阶段。 */
export type IngressGapRecoveryActiveStage = 'scan' | 'postprocess';

/** 给整遍看门狗附带结构化阶段，调用方不再凭错误文案猜测是否由窗口过宽导致。 */
export class IngressGapRecoveryTimeoutError extends Error {
  constructor(message: string, readonly stage: IngressGapRecoveryActiveStage) {
    super(message);
  }
}

/**
 * 只有至少一个活跃 worker 仍在历史读取、且没有任何 worker 处于后处理时，整遍超时
 * 才能作为扫描窗口过宽的证据。并发下宁可少缩窄，也不能把 union/hydrate 等停滞
 * 误判为窗口溢出并永久放弃旧消息。
 */
export function primaryIngressRecoveryWatchdogStage(
  stages: Iterable<IngressGapRecoveryActiveStage>,
): IngressGapRecoveryActiveStage {
  let scanning = false;
  for (const stage of stages) {
    if (stage === 'postprocess') return 'postprocess';
    if (stage === 'scan') scanning = true;
  }
  return scanning ? 'scan' : 'postprocess';
}

export function isIngressGapWindowOverflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/history scan limit reached/i.test(message)) return true;
  // 单群分页超时与窗口宽度直接相关；整遍看门狗还覆盖 union/hydrate/onChatRecovered，
  // 只有它携带来自活跃 worker 的结构化 scan 阶段时才计入窗口溢出。
  if (/primary ingress recovery timed out after \d+ms/i.test(message)) {
    return error instanceof IngressGapRecoveryTimeoutError && error.stage === 'scan';
  }
  return /primary ingress recover chat \S+ timed out after \d+ms/i.test(message);
}

/**
 * 当超大断线窗口连续触发超时或历史扫描页数上限时，将窗口左边界前推至 `now - 15m`，
 * 优先保证最近热消息与实时入站恢复；若窗口本身已不大于 15 分钟则返回 undefined。
 */
export function narrowIngressGapWindowOnFailure(
  window: IngressGapWindow,
  now: number,
  narrowWindowMs: number = INGRESS_GAP_NARROW_WINDOW_MS,
): IngressGapWindow | undefined {
  const floor = now - narrowWindowMs;
  if (window.since >= floor) return undefined;
  return {
    ...window,
    since: floor,
    until: Math.max(window.until, now),
    outageFrom: Math.max(window.outageFrom, floor),
    capped: true,
    narrowed: true,
  };
}

function sentByBot(event: any): boolean {
  const type = event?.sender?.sender_type;
  return type === 'app' || type === 'bot';
}

function sentByThisBot(event: any, larkAppId: string, botOpenId: string): boolean {
  const id = event?.sender?.sender_id ?? {};
  return sentByBot(event) && (id.app_id === larkAppId || id.open_id === botOpenId);
}

/**
 * 去掉开头的 @ 后，只跳过入口确实会当作控制指令消费的文本。全角斜杠不是路由器命令，
 * 但保留作者的保守口径；普通绝对路径和未知斜杠正文必须交回原入口。
 */
function isControlCommand(message: any, isExecutedSlashCommand: (text: string) => boolean): boolean {
  let text = extractListenerMessageText(message).trimStart();
  const tags = (Array.isArray(message?.mentions) ? message.mentions : [])
    .flatMap((mention: any) => [mention?.key, typeof mention?.name === 'string' ? `@${mention.name}` : undefined])
    .filter((tag: unknown): tag is string => typeof tag === 'string' && tag.length > 1)
    .sort((a: string, b: string) => b.length - a.length);
  for (;;) {
    const tag = tags.find((candidate: string) => text.startsWith(candidate)) ?? /^@\S+/.exec(text)?.[0];
    if (!tag) break;
    text = text.slice(tag.length).trimStart();
  }
  if (text.startsWith('／')) return true;
  return text.startsWith('/') && isExecutedSlashCommand(text);
}

/**
 * 判定一个会话容器在窗口内的全部消息（按时间正序、已归一成接收事件）。派发要同时满足：
 * 在窗口内、群里 @ 了本 bot 或原入口可能免 @ 接收、按 app + message_id 没有去重记录、
 * 本 bot 没有直接回复过它。只认本 bot
 * `parent_id` 指向原消息的回复，之后任意一条 bot 消息都不算答过。断点右侧余量内、以及
 * 断线期间连上过之后的消息可能已经实时送达，去重记录又过了保留期时无法确认，按未知跳过。
 */
export function classifyIngressGapMessages(input: {
  larkAppId: string;
  botOpenId: string;
  window: IngressGapWindow;
  events: readonly any[];
  isDeduped: (messageId: string) => boolean;
  /** 与原入口共用路由分类；只有会执行 daemon/topic/CLI/plugin 指令的文本才返回 true。 */
  isExecutedSlashCommand: (text: string) => boolean;
  /** 去重库从这个时刻起收到的消息一定还有记录。 */
  dedupRetainedSince: number;
  /**
   * 群里没 @ 本 bot 的消息，原入口可能免 @ 接收时返回 true（本 bot 仍持有的话题里的续聊）。
   * 只决定交不交回原入口，是否真的接收仍由原入口判定。
   */
  mayContinueWithoutMention?: (message: any) => boolean;
  /**
   * 非本 bot 发出的 Bot 消息是否可能命中实时入口的授权 @、消息监听、定时任务触发或自动开工。
   * 只决定交不交回原入口；真正的权限、卡片脚注、防环和触发结算仍由原入口执行。
   * 缺省保持历史行为：所有 Bot 消息都按 bot-sender 跳过。
   */
  mayDispatchBotMessage?: (event: any) => boolean;
  /** 恢复期只读详情增强视图；目前用于让卡片正文里的控制命令与文本同口径。
   * 不得改写交回原入口的 event/message。 */
  messageForControlCommand?: (event: any) => any;
  /** 原入口会按 AI 分身提问处理的群消息；它 @ 的通常是机主而不是本 bot。与免 @ 续聊、@ 本 bot
   * 无关，先于它们判定：在本 bot 持有的话题里问分身，也只补答近期的。 */
  substituteQuestion?: (event: any) => IngressGapSubstituteQuestion | undefined;
}): IngressGapVerdict[] {
  const repliedBy = new Map<string, string>();
  for (const event of input.events) {
    const parentId = event?.message?.parent_id;
    if (typeof parentId === 'string' && parentId && !repliedBy.has(parentId)
        && sentByThisBot(event, input.larkAppId, input.botOpenId)) {
      repliedBy.set(parentId, event.message.message_id);
    }
  }
  return input.events.map((event): IngressGapVerdict => {
    const message = event?.message ?? {};
    const messageId = typeof message.message_id === 'string' ? message.message_id : '';
    const createTime = Number(message.create_time);
    const verdict = (decision: IngressGapDecision): IngressGapVerdict => ({ messageId, createTime, decision });
    if (!Number.isFinite(createTime) || createTime < input.window.since || createTime > input.window.until) {
      return verdict('outside-window');
    }
    if (message.deleted === true) return verdict('recalled');
    const botSender = sentByBot(event);
    // 自身消息永远只是“已回复”证据；其它 Bot 也只放宽到实时入口确实可能接收的候选。
    const botCandidate = botSender && !sentByThisBot(event, input.larkAppId, input.botOpenId)
      && input.mayDispatchBotMessage?.(event) === true;
    if (botSender && !botCandidate) return verdict('bot-sender');
    if ((message.message_type ?? message.msg_type) === 'system') return verdict('system');
    if (message.chat_type !== 'p2p') {
      const question = botSender ? undefined : input.substituteQuestion?.(event);
      if (question === 'expired') return verdict('substitute-expired');
      if (question === 'elsewhere') return verdict('substitute-elsewhere');
      if (!question && !botCandidate && !messageMentionsBot(message, input.larkAppId, input.botOpenId)
          && !input.mayContinueWithoutMention?.(message)) return verdict('not-mentioned');
    }
    if (isControlCommand(input.messageForControlCommand?.(event) ?? message, input.isExecutedSlashCommand)) {
      return verdict('control-command');
    }
    const reply = repliedBy.get(messageId);
    if (reply) return { ...verdict('already-replied'), repliedBy: reply };
    if (input.isDeduped(messageId)) return verdict('deduped');
    const { outageFrom, liveSince } = input.window;
    const mayHaveArrived = createTime <= outageFrom + INGRESS_GAP_MARGIN_MS
      || (liveSince !== undefined && createTime >= liveSince - INGRESS_GAP_MARGIN_MS);
    if (mayHaveArrived && (input.window.legacyEvidenceIncomplete === true || createTime < input.dedupRetainedSince)) {
      return verdict('dedup-expired');
    }
    return verdict('dispatch');
  });
}

/** 补收进来的消息在 prompt 里注明原发送时间，提示按原问题作答。 */
export function ingressGapApplicationContext(delivery: { createdAt: number } | undefined): string {
  if (!delivery) return '';
  const sentAt = new Date(delivery.createdAt).toLocaleString('zh-CN', { hour12: false });
  return `[延迟送达] 这条消息发于 ${sentAt}，当时本机与飞书的长连接中断，现在才补收到。`
    + '请按它原来的问题作答，回答前先核对相关情况此后是否已有变化。\n';
}
