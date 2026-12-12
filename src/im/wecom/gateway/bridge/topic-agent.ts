/**
 * 频道 Super-Agent 的桥接层：把纯路由决策落到 bridge 的持久状态与消息投递上。
 *
 * 与飞书 superagent 的差别只在容器：那边是「全局群 + 子话题」，这边是
 * 「入口频道 + 工单帖」。所有函数都跑在 bridge 的 lane 上，`this` 绑定 bridge。
 *
 * 默认关闭：`policy.topicAgent` 缺省时 `routeInbound` 直接返回 null，
 * 入站路径、状态文件、提示注入都不受影响。
 */
import {
  clipTitle,
  decideWecomTopicRoute,
  formatWecomTopicPassthroughPrompt,
  inferTicketTitle,
  nextTicketId,
  renderWecomTopicRouterBlock,
  renderWecomTopicWorkerBlock,
  toTicketId,
  unescapeTagStart,
  WECOM_TOPIC_AGENT_LIMITS,
  type WecomTopicAgentConfig,
  type WecomTopicTicket,
} from '../topic-agent/router.js';
import { isTicketActiveStatus, parseExplicitTicketTag } from '../../../../core/superagent/model.js';
import type { WecomInboundMessage } from '../../protocol/types.js';
import type { WecomBridge } from '../bridge.js';
import type { WecomBridgePolicy } from './types.js';

/** 一个频道里的全部工单。 */
export function topicTickets(bridge: WecomBridge, topicId: string): WecomTopicTicket[] {
  return bridge.state.topicTickets?.[topicId] ?? [];
}

function saveTickets(bridge: WecomBridge, topicId: string, tickets: WecomTopicTicket[]): void {
  putTickets(bridge, topicId, tickets);
  bridge.save();
}

/** 只更新内存工单表，不落盘。入站路由阶段用：此时 `seen` 已置位但任务尚未
 *  建立，单独 save 会把「seen 有、task 无」提前持久化，崩溃/半写后平台重投
 *  会被永久判重而静默丢消息。变更随该消息终态的第一次 save（admitTask/
 *  refuseTurn）原子落盘。 */
function putTickets(bridge: WecomBridge, topicId: string, tickets: WecomTopicTicket[]): void {
  (bridge.state.topicTickets ??= {})[topicId] = tickets;
}

/**
 * 超出上限时淘汰最久未活跃的**已结束**工单：活跃工单永不淘汰，
 * 帖子本身仍在频道里，只是不再被路由。
 */
function trimTickets(tickets: WecomTopicTicket[]): WecomTopicTicket[] {
  if (tickets.length <= WECOM_TOPIC_AGENT_LIMITS.maxTicketsPerTopic) return tickets;
  const overflow = tickets.length - WECOM_TOPIC_AGENT_LIMITS.maxTicketsPerTopic;
  const retired = tickets
    .filter(ticket => ticket.status === 'done' || ticket.status === 'closed')
    .sort((a, b) => a.lastRoutedAt - b.lastRoutedAt)
    .slice(0, overflow);
  const drop = new Set(retired.map(ticket => ticket.ticketId));
  return drop.size === 0 ? tickets : tickets.filter(ticket => !drop.has(ticket.ticketId));
}

export interface WecomTopicRouteOutcome {
  /** 路由把消息改投到哪条工单帖；缺省表示留在原处。 */
  message: WecomInboundMessage;
  /** 注入提示块的工单（直通时为 Worker 块，入口裁决时为 Router 块）。 */
  contextBlock?: string;
}

/**
 * 每条帖子都登记成工单（幂等）。
 *
 * 「帖子 = 任务容器」是频道的固有形状，不需要模型先显式建单才存在 ——
 * 用户发一条帖，它就是一个任务。不登记的话 `#T-N` 无从解析（工单表为空），
 * 帖下回复也没有归属可判。
 *
 * 标题取正文首行；回复落到未知帖子时（本功能上线前的旧帖），同样补登记，
 * 标题一并从这条回复推。
 */
export function ensureTopicTicketForPost(
  this: WecomBridge,
  message: WecomInboundMessage,
  /** false = 只改内存，随准入终态一起落盘（入站路由路径）。 */
  persist = true,
): WecomTopicTicket | undefined {
  const topicId = message.conversationId;
  const postId = message.topicPostId;
  if (!postId) return undefined;
  const tickets = topicTickets(this, topicId);
  const existing = tickets.find(ticket => ticket.postId === postId);
  if (existing) {
    // 有人在已结束工单的帖子下接着说：工单重新打开，这条按「帖内直通」走，
    // 而不是掉进入口裁决。点名了别的工单（`#T-N` 改派）的不算接着说。
    const tag = parseExplicitTicketTag(unescapeTagStart(message.text));
    if (!isTicketActiveStatus(existing.status) && (!tag || tag.ticketId === existing.ticketId)) {
      existing.status = 'open';
      existing.updatedAt = Date.now();
      if (persist) saveTickets(this, topicId, tickets);
    }
    return existing;
  }
  const now = Date.now();
  const ticket: WecomTopicTicket = {
    ticketId: nextTicketId(tickets),
    topicId,
    postId,
    title: clipTitle(inferTicketTitle(message.text)),
    status: 'open',
    ...(message.userId ? { ownerUserId: message.userId } : {}),
    createdAt: now,
    updatedAt: now,
    lastRoutedAt: now,
  };
  const next = trimTickets([...tickets, ticket]);
  if (persist) saveTickets(this, topicId, next);
  else putTickets(this, topicId, next);
  return ticket;
}

/**
 * 入站消息先过一遍频道路由。
 *
 * - 同帖（新帖或该帖下的回复）：不改写，只注入 Worker 协议块 —— 它本来就在
 *   正确的会话里，包装一行"程序直通"只会污染正文。
 * - 跨帖直通（`#T-N` 改派 / 粘性）：改写投递目标并附来源说明。
 * - Router 裁决：留在原会话，注入活跃工单表。
 * - 关闭 / 非入口 / 命令：返回原消息，不做任何事。
 */
export function routeTopicInbound(
  this: WecomBridge,
  message: WecomInboundMessage,
  policy: WecomBridgePolicy,
): WecomTopicRouteOutcome | null {
  const config = policy.topicAgent;
  if (!config?.enabled || message.chatType !== 'topic') return null;

  const topicId = message.conversationId;
  // 帖子即工单：先登记，后续的标签解析与归属判定才有对象。命令不建工单。
  // 只改内存：此刻任务尚未建立，提前落盘会让 seen 先于 task 持久化。
  if (!message.text.trim().startsWith('/')) {
    ensureTopicTicketForPost.call(this, message, false);
  }
  const tickets = topicTickets(this, topicId);
  const decision = decideWecomTopicRoute({
    config,
    topicId,
    postId: message.topicPostId,
    replyToPostId: message.topicReplyId ? message.topicPostId : undefined,
    text: message.text,
    isCommand: message.text.trim().startsWith('/'),
    tickets,
  });

  if (decision.kind === 'disabled' || decision.kind === 'not_entry' || decision.kind === 'bypass_command') {
    return null;
  }

  if (decision.kind === 'passthrough') {
    const { ticket } = decision;
    ticket.lastRoutedAt = Date.now();
    ticket.updatedAt = ticket.lastRoutedAt;
    // 不落盘：随本条任务的 admitTask/refuse 保存一起原子写入。
    putTickets(this, topicId, trimTickets(tickets));
    const workerBlock = renderWecomTopicWorkerBlock(ticket);
    // 消息本来就落在这个工单的帖子里：不改写，避免给正文套一层来源说明。
    if (ticket.postId === message.topicPostId) {
      return { message, contextBlock: workerBlock };
    }
    const text = formatWecomTopicPassthroughPrompt({
      ticket,
      reason: decision.reason,
      senderUserId: message.userId,
      sourceTopicId: message.conversationId,
      sourceMessageId: message.messageId,
      text: decision.strippedText,
    });
    return {
      message: {
        ...message,
        // 投到工单帖的会话：帖子就是容器。
        conversationId: ticket.topicId,
        topicPostId: ticket.postId,
        text,
        replyContext: { requestId: '', topic: { topicId: ticket.topicId, postId: ticket.postId } },
      },
      contextBlock: workerBlock,
    };
  }

  // router_eval：留在入口频道，注入工单表让模型裁决。
  return {
    message,
    contextBlock: renderWecomTopicRouterBlock({
      activeTickets: decision.activeTickets,
      config,
      topicId,
    }),
  };
}

/**
 * 新建工单：在（入口或指定）频道发一条帖子，登记 Ticket ↔ post_id 绑定。
 * 返回新工单；`sendPost` 由调用方给（transport.sendTopicPost）。
 */
export async function createTopicTicket(
  this: WecomBridge,
  input: {
    topicId: string;
    content: string;
    title?: string;
    ownerUserId?: string;
    sourcePostId?: string;
    config: WecomTopicAgentConfig;
  },
  sendPost: (topicId: string, content: string) => Promise<string>,
): Promise<WecomTopicTicket | null> {
  const targetTopic = input.config.workerTopicId ?? input.topicId;
  const postId = await sendPost(targetTopic, input.content);
  if (!postId) return null;
  const tickets = topicTickets(this, targetTopic);
  const now = Date.now();
  const ticket: WecomTopicTicket = {
    ticketId: nextTicketId(tickets),
    topicId: targetTopic,
    postId,
    title: clipTitle(input.title?.trim() || inferTicketTitle(input.content)),
    status: 'open',
    ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
    ...(input.sourcePostId ? { sourcePostId: input.sourcePostId } : {}),
    createdAt: now,
    updatedAt: now,
    lastRoutedAt: now,
  };
  saveTickets(this, targetTopic, trimTickets([...tickets, ticket]));
  return ticket;
}

/** 按工单号找工单（跨频道：Ticket 号在连接内唯一）。 */
export function findTopicTicket(this: WecomBridge, ticketId: string): WecomTopicTicket | undefined {
  const wanted = toTicketId(ticketId);
  if (!wanted) return undefined;
  for (const tickets of Object.values(this.state.topicTickets ?? {})) {
    const found = tickets.find(ticket => ticket.ticketId === wanted);
    if (found) return found;
  }
  return undefined;
}

/** 更新工单状态/摘要（`botmux send --response-kind final` 之后由网关调用）。
 *  工单号只在频道内唯一：必须带 topicId 在该频道内查找，否则两个频道的
 *  T-1 会让后完成的任务回写到先遍历到的另一个频道的工单上。 */
export function updateTopicTicket(
  this: WecomBridge,
  ticketId: string,
  patch: { status?: WecomTopicTicket['status']; summary?: string },
  topicId?: string,
): boolean {
  const ticket = topicId
    ? topicTickets(this, topicId).find(item => item.ticketId === ticketId)
    : findTopicTicket.call(this, ticketId);
  if (!ticket) return false;
  if (patch.status) ticket.status = patch.status;
  if (patch.summary !== undefined) {
    ticket.summary = patch.summary.slice(0, WECOM_TOPIC_AGENT_LIMITS.maxSummaryChars);
  }
  ticket.updatedAt = Date.now();
  const tickets = this.state.topicTickets?.[ticket.topicId];
  if (tickets) saveTickets(this, ticket.topicId, tickets);
  return true;
}

/** 从一条任务的消息里认出它属于哪个工单（工单帖 → 直接命中 post_id）。 */
export function ticketOfMessage(
  this: WecomBridge,
  message: WecomInboundMessage,
): WecomTopicTicket | undefined {
  if (message.chatType !== 'topic' || !message.topicPostId) return undefined;
  for (const tickets of Object.values(this.state.topicTickets ?? {})) {
    const found = tickets.find(ticket => ticket.postId === message.topicPostId
      && ticket.topicId === message.conversationId);
    if (found) return found;
  }
  return undefined;
}
