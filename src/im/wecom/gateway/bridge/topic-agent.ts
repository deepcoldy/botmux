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
 * 连接级单调工单号：跨频道（entry/worker 分频道）也不撞号。首次使用时从所有
 * 现存工单的最大序号恢复水位（兼容旧 state），之后自增。调用方负责随 state 保存。
 */
function nextGlobalTicketId(bridge: WecomBridge): string {
  let seq = bridge.state.topicTicketSeq ?? 0;
  if (seq === 0) {
    for (const tickets of Object.values(bridge.state.topicTickets ?? {})) {
      for (const ticket of tickets) {
        const match = /^T-([1-9][0-9]*)$/.exec(ticket.ticketId);
        if (match) seq = Math.max(seq, Number(match[1]));
      }
    }
  }
  seq += 1;
  bridge.state.topicTicketSeq = seq;
  return `T-${seq}`;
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
    ticketId: nextGlobalTicketId(this),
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
  const isCommand = message.text.trim().startsWith('/');
  // 命令永不介入、不写工单状态。
  if (isCommand) return null;

  // workerTopicId 与 entryTopicIds 可能不同（入口频道裁决、工单频道执行）；
  // 判定入口时把工单频道也算作允许，否则工单帖下的回复会被判 not_entry。
  const entryTopicIds = config.entryTopicIds && config.entryTopicIds.length > 0
    ? Array.from(new Set([...config.entryTopicIds, ...(config.workerTopicId ? [config.workerTopicId] : [])]))
    : undefined;
  const decisionConfig = entryTopicIds ? { ...config, entryTopicIds } : config;
  // 入口资格先于任何工单 mutation：非入口频道直接返回，不能把那里的 done 工单
  // 重开或写入状态。
  if (entryTopicIds && !entryTopicIds.includes(topicId)) return null;

  // synthetic Worker 是模型建帖后显式受理的任务：必须固定在它刚创建的帖子里，
  // 绝不允许 brief 文本里的 `#T-N` 走 F1 改派或 sticky 跳到旧工单（否则新帖没有
  // Worker，且 pendingWorker 一直不清）。直接按本帖工单注入 Worker 块。
  if (message.syntheticWorker) {
    const own = topicTickets(this, topicId).find(ticket => ticket.postId === message.topicPostId);
    if (own) {
      own.lastRoutedAt = Date.now();
      own.updatedAt = own.lastRoutedAt;
      putTickets(this, topicId, trimTickets(topicTickets(this, topicId)));
      return { message, contextBlock: renderWecomTopicWorkerBlock(own) };
    }
  }

  // 关键顺序：先基于「登记前」的工单状态做 F1/F2/F3/F4 判定。若先为当前新帖
  // 预登记，F3 会必然命中刚建的工单，导致新帖永远走 Worker 块、router_eval
  // 与粘性失效，并给被 #T-N 改派/粘性改投的来源帖留下永不结算的幽灵工单。
  const tickets = topicTickets(this, topicId);

  // 例外：消息在延续一个「已结束」的既有工单帖（且没有显式改派到别的工单），
  // 先把它重开，F2/F3 才会按帖内直通恢复 Worker 会话，而不是掉回 Router。
  // 这只重开已存在的工单，绝不为新帖建单（新帖留到 router_eval 分支登记）。
  const tag = parseExplicitTicketTag(unescapeTagStart(message.text));

  // F1 显式标签优先级最高：即使当前帖本身有活跃工单（F2/F3 会在 decide 内抢先），
  // `#T-N` 指向「另一个」活跃工单（同频道别的帖或独立 workerTopicId 频道）时也必须
  // 改投。全局解析 + 提前返回，避免被同帖 F3 吞掉。标签指向本帖自己时放行给常规流程。
  if (tag) {
    const tagged = findTopicTicket.call(this, tag.ticketId);
    // 显式标签只能改投到当前配置允许的目标频道：来源频道已过 entry 校验，
    // 但全局工单可能落在被 entryTopicIds 明确排除的频道。目标越界时不做任何
    // mutation/改写，落到常规 F2/F3/Router 判定。
    if (tagged && isTicketActiveStatus(tagged.status)
      && topicWorkerScopeAllows(config, tagged.topicId)
      && !(tagged.topicId === topicId && tagged.postId === message.topicPostId)) {
      tagged.lastRoutedAt = Date.now();
      tagged.updatedAt = tagged.lastRoutedAt;
      putTickets(this, tagged.topicId, trimTickets(topicTickets(this, tagged.topicId)));
      const workerBlock = renderWecomTopicWorkerBlock(tagged);
      const crossText = formatWecomTopicPassthroughPrompt({
        ticket: tagged,
        reason: 'explicit_tag',
        senderUserId: message.userId,
        sourceTopicId: topicId,
        sourceMessageId: message.messageId,
        text: tag.strippedText,
      });
      return {
        message: {
          ...message,
          conversationId: tagged.topicId,
          topicPostId: tagged.postId,
          text: crossText,
          replyContext: { requestId: '', topic: { topicId: tagged.topicId, postId: tagged.postId } },
        },
        contextBlock: workerBlock,
      };
    }
  }

  const existingForPost = tickets.find(ticket => ticket.postId === message.topicPostId);
  if (existingForPost && !isTicketActiveStatus(existingForPost.status)
    && (!tag || tag.ticketId === existingForPost.ticketId)) {
    existingForPost.status = 'open';
    existingForPost.updatedAt = Date.now();
    putTickets(this, topicId, tickets);
  }

  const decision = decideWecomTopicRoute({
    config: decisionConfig,
    topicId,
    postId: message.topicPostId,
    replyToPostId: message.topicReplyId ? message.topicPostId : undefined,
    text: message.text,
    isCommand,
    senderUserId: message.userId,
    tickets,
  });

  if (decision.kind === 'disabled' || decision.kind === 'not_entry' || decision.kind === 'bypass_command') {
    // 非入口频道不做任何状态变更。
    return null;
  }

  // F1 跨频道：显式 `#T-N` 可能指向独立 workerTopicId 频道里的工单。当前频道
  // 索引找不到时，在连接级全局工单里解析（ID 已全局唯一），改投到目标帖子。
  if (decision.kind === 'router_eval' && tag) {
    const globalTicket = findTopicTicket.call(this, tag.ticketId);
    if (globalTicket && isTicketActiveStatus(globalTicket.status) && globalTicket.topicId !== topicId
      && topicWorkerScopeAllows(config, globalTicket.topicId)) {
      globalTicket.lastRoutedAt = Date.now();
      globalTicket.updatedAt = globalTicket.lastRoutedAt;
      putTickets(this, globalTicket.topicId, trimTickets(topicTickets(this, globalTicket.topicId)));
      const workerBlock = renderWecomTopicWorkerBlock(globalTicket);
      const crossText = formatWecomTopicPassthroughPrompt({
        ticket: globalTicket,
        reason: 'explicit_tag',
        senderUserId: message.userId,
        sourceTopicId: topicId,
        sourceMessageId: message.messageId,
        text: tag.strippedText,
      });
      return {
        message: {
          ...message,
          conversationId: globalTicket.topicId,
          topicPostId: globalTicket.postId,
          text: crossText,
          replyContext: { requestId: '', topic: { topicId: globalTicket.topicId, postId: globalTicket.postId } },
        },
        contextBlock: workerBlock,
      };
    }
  }

  if (decision.kind === 'passthrough') {
    const { ticket } = decision;
    ticket.lastRoutedAt = Date.now();
    ticket.updatedAt = ticket.lastRoutedAt;
    // 只改内存：随本条任务的 admitTask/refuse 保存一起原子写入（避免 seen 先于 task 落盘）。
    putTickets(this, topicId, trimTickets(tickets));
    const workerBlock = renderWecomTopicWorkerBlock(ticket);
    // 消息本来就落在这个工单的帖子里：不改写，避免给正文套一层来源说明。
    if (ticket.topicId === topicId && ticket.postId === message.topicPostId) {
      return { message, contextBlock: workerBlock };
    }
    // 跨帖改派/粘性：来源帖不登记工单（它不是任务容器），只改写投递目标。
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

  // router_eval：当前消息不归属任何已有工单（新帖或旧帖补登记）。先登记这条
  // 帖子作为工单，供后续回复的 F2/F3 归属；但本条仍交给入口 Router 裁决，
  // 不注入 Worker 块。登记只改内存，随任务首存原子落盘。
  ensureTopicTicketForPost.call(this, message, false);
  return {
    message,
    contextBlock: renderWecomTopicRouterBlock({
      // 工单表是登记前的快照：新帖不应把自己列进待裁决的活跃工单表。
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
    /** 建帖后要执行的 Worker 简报；提供时随 ticket 持久化为可恢复 intent。 */
    workerBrief?: string;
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
    ticketId: nextGlobalTicketId(this),
    topicId: targetTopic,
    postId,
    title: clipTitle(input.title?.trim() || inferTicketTitle(input.content)),
    status: 'open',
    ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
    ...(input.sourcePostId ? { sourcePostId: input.sourcePostId } : {}),
    ...(input.workerBrief && input.ownerUserId
      ? { pendingWorker: { brief: input.workerBrief, ownerUserId: input.ownerUserId } }
      : {}),
    createdAt: now,
    updatedAt: now,
    lastRoutedAt: now,
  };
  saveTickets(this, targetTopic, trimTickets([...tickets, ticket]));
  return ticket;
}

/**
 * 当前配置是否允许某频道的工单 Worker 被受理/恢复。
 *
 * 与 routeTopicInbound 的入口资格同一套范围：entryTopicIds 缺省表示任意频道；
 * 配置了入口白名单时，workerTopicId 频道也算允许（子任务帖落在独立工单频道）。
 * 总开关关闭时一律不允许 —— 「默认关闭零介入」也覆盖重启恢复与运行中重试。
 */
export function topicWorkerScopeAllows(
  config: WecomTopicAgentConfig | undefined,
  topicId: string,
): boolean {
  if (!config?.enabled) return false;
  if (!config.entryTopicIds || config.entryTopicIds.length === 0) return true;
  return config.entryTopicIds.includes(topicId) || config.workerTopicId === topicId;
}

/** 确定性 synthetic Worker 的消息键（与 admitCreatedTopicWorker 构造一致）。 */
export function topicWorkerMessageId(ticket: WecomTopicTicket): string {
  return `topic-worker:${ticket.topicId}:${ticket.postId}`;
}

/**
 * 在 topic 路由前快照工单表。路由对新帖的预登记（persist=false）本应只随
 * Task 准入的同一次 save 落盘；若准入被拒，拒绝出口调用 rollbackTopicRoute
 * 把本轮新建/重开/改时间的 mutation 整体撤销，避免留下没有 Task 的 open 幽灵
 * 工单（随后被 sticky 错投）。lane 串行，快照只在单个作业内存活。
 */
export function snapshotTopicRoute(this: WecomBridge): void {
  this.topicRouteRollback = JSON.parse(JSON.stringify(this.state.topicTickets ?? {})) as Record<string, unknown>;
}

/** 准入拒绝前回滚本轮路由 mutation（恢复到快照）；无快照时 no-op。 */
export function rollbackTopicRoute(this: WecomBridge): void {
  if (this.topicRouteRollback !== undefined) {
    this.state.topicTickets = this.topicRouteRollback as WecomBridge['state']['topicTickets'];
    this.topicRouteRollback = undefined;
  }
}

/** Task 已 durable 受理：路由 mutation 正式随任务落盘，丢弃回滚快照。 */
export function commitTopicRoute(this: WecomBridge): void {
  this.topicRouteRollback = undefined;
}

/**
 * 模型用 `botmux send --topic-post` 建出工单帖后，显式受理一条确定性的
 * synthetic worker 任务，让新帖真正跑起来（帖子是任务容器，不能只建静态工单）。
 *
 * 不走平台自发帖事件（那会被自消息过滤，放开又会造成回环），而是用建单人的
 * userId 直接入站，仍过同一套 ACL / 路由 / 去重。messageId 由帖子坐标确定性
 * 派生：重放/重复调用命中 state.seen，不会建第二个 worker。
 *
 * 必须 fire-and-forget：调用方可能已在 lane 作业内，await receive 会把新作业
 * 排到当前作业之后而自死锁。
 *
 * `quiet` 用于运行中重试：准入被拒时不再向帖内重复发提示（首次受理已提示）。
 * 当前配置关闭或频道不在入口范围内时直接不受理（恢复/重试/直接受理同一约束）。
 */
export function admitCreatedTopicWorker(
  this: WecomBridge,
  ticket: WecomTopicTicket,
  brief: string,
  ownerUserId: string,
  options: { quiet?: boolean } = {},
): void {
  if (!brief.trim() || !ownerUserId) return;
  // 策略读取异常时 fail-closed（不启动 Worker），但不能让构造函数/扫描抛崩。
  let config: WecomTopicAgentConfig | undefined;
  try {
    config = this.policy().topicAgent;
  } catch {
    config = undefined;
  }
  if (!topicWorkerScopeAllows(config, ticket.topicId)) return;
  const messageId = topicWorkerMessageId(ticket);
  if (this.workerIntentInFlight.has(messageId)) return;
  const synthetic: WecomInboundMessage = {
    messageId,
    userId: ownerUserId,
    conversationId: ticket.topicId,
    chatType: 'topic',
    text: brief,
    topicPostId: ticket.postId,
    attachments: [],
    syntheticWorker: true,
    ...(options.quiet ? { workerQuiet: true } : {}),
    replyContext: { requestId: '', topic: { topicId: ticket.topicId, postId: ticket.postId } },
  };
  this.workerIntentInFlight.add(messageId);
  // receive 是普通函数，其同步前段（读 policy 等）可能同步抛错；必须在挂载
  // .catch/.finally 之前兜住，否则 in-flight 标记永驻、该 intent 进程内不再重试。
  let received: Promise<void>;
  try {
    received = this.receive(synthetic);
  } catch (error) {
    this.workerIntentInFlight.delete(messageId);
    this.options.log?.(`[topic-agent] 新帖 worker 受理同步失败 ${ticket.ticketId}: ${(error as Error)?.message ?? String(error)}`);
    return;
  }
  received
    .catch((error: unknown) => {
      this.options.log?.(`[topic-agent] 新帖 worker 受理失败 ${ticket.ticketId}: ${(error as Error)?.message ?? String(error)}`);
    })
    .finally(() => {
      this.workerIntentInFlight.delete(messageId);
    });
}

/**
 * 启动恢复：为持久化了 pendingWorker 但尚未受理的工单幂等补受理。
 * synthetic messageId 由帖子坐标确定性派生，若 worker 任务/seen 已存在，
 * receive 会按 duplicate 直接返回，不会建第二个。
 *
 * 受当前配置与频道范围约束：topicAgent 关闭或该频道已不在入口白名单时不启动
 * Worker（intent 保留，重新启用后由运行中重试或下次启动恢复）。
 */
export function recoverTopicWorkerIntents(this: WecomBridge): void {
  for (const tickets of Object.values(this.state.topicTickets ?? {})) {
    for (const ticket of tickets) {
      if (ticket.pendingWorker?.brief && ticket.pendingWorker.ownerUserId) {
        admitCreatedTopicWorker.call(this, ticket, ticket.pendingWorker.brief, ticket.pendingWorker.ownerUserId);
      }
    }
  }
}

/**
 * 运行中重试扫描（每个 tick 在 lane 内调用）：启动恢复后准入条件（额度/权限/
 * 仓储）可能一直不满足，pendingWorker 因而持久保留；条件恢复后无需重启即可受理。
 *
 * 与构造恢复不同，这里以 quiet 方式重试：被拒路径不再向工单帖重复发「额度已
 * 用完」之类提示。确定性 messageId + workerIntentInFlight + admitTask 的任务
 * 去重保证不会建出第二个 Worker；受理成功时 clearPendingWorkerIntent 原子清除
 * intent，下一次扫描自然跳过。
 */
export function retryPendingTopicWorkers(this: WecomBridge): void {
  // 旁路扫描绝不能因一次 policy 读取/单工单异常而中断主任务 tick。
  let config: WecomTopicAgentConfig | undefined;
  try {
    config = this.policy().topicAgent;
  } catch {
    return;
  }
  for (const tickets of Object.values(this.state.topicTickets ?? {})) {
    for (const ticket of tickets) {
      try {
        const intent = ticket.pendingWorker;
        if (!intent?.brief || !intent.ownerUserId) continue;
        if (!topicWorkerScopeAllows(config, ticket.topicId)) continue;
        const messageId = topicWorkerMessageId(ticket);
        // 已 durable 受理但 intent 因任何原因残留：以任务为准清理，避免重复扫描。
        // 任务在 state.tasks 下按 messageKey 的哈希键存储，这里按消息 id 判定。
        const alreadyAdmitted = Object.values(this.state.tasks)
          .some(task => task.message?.messageId === messageId);
        if (alreadyAdmitted) {
          delete ticket.pendingWorker;
          saveTickets(this, ticket.topicId, tickets);
          continue;
        }
        if (this.workerIntentInFlight.has(messageId)) continue;
        admitCreatedTopicWorker.call(this, ticket, intent.brief, intent.ownerUserId, { quiet: true });
      } catch (error) {
        this.options.log?.(`[topic-agent] pendingWorker 重试扫描异常 ${ticket.ticketId}: ${(error as Error)?.message ?? String(error)}`);
      }
    }
  }
}

/** Worker 合成任务在 admitTask 落盘时调用：清除持久化的待受理 intent（只改内存，
 *  由调用方同一次 save 原子落盘）。非 synthetic 消息是 no-op。 */
export function clearPendingWorkerIntent(this: WecomBridge, message: WecomInboundMessage): void {
  if (!message.messageId.startsWith('topic-worker:')) return;
  const ticket = this.state.topicTickets?.[message.conversationId]
    ?.find(item => item.postId === message.topicPostId);
  if (ticket?.pendingWorker) {
    delete ticket.pendingWorker;
  }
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
