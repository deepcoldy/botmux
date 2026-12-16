/**
 * Super-Agent（全局单入口路由 + 订阅直通 + Handback）纯领域模型。
 *
 * 借鉴 DeepSeek Harness《Exploring Super-agent Design》的双层控面/执行面设计，
 * 针对「全局 Agent 单入口 → 子订阅 Agent Thread」场景抽象 5 个核心原语：
 *   - Ticket：独立于底层 CLI Session 生命周期的业务工单（T-1, T-2, …）
 *   - Subscription：Ticket ↔ Thread / 全局回执锚点 / 外部源的多对多订阅关系
 *   - RoutingEvent：入站事件幂等去重、直通审计与 Handback 防环账本
 *   - Fast Path（Pass-Through）：引用回执 / #T-N 标签 / 已订阅 Thread 零模型成本直通
 *   - Slow Path（Router Eval）：无确定性命中时交由全局 Router 语义分流或建单
 *
 * 本模块纯函数、零 I/O，daemon / CLI / 单测共用。
 */

export const SUPERAGENT_TICKET_STATUSES = ['open', 'running', 'waiting', 'done', 'closed'] as const;
export type SuperAgentTicketStatus = typeof SUPERAGENT_TICKET_STATUSES[number];

export const SUPERAGENT_SUBSCRIPTION_KINDS = ['thread', 'anchor_msg', 'external'] as const;
export type SuperAgentSubscriptionKind = typeof SUPERAGENT_SUBSCRIPTION_KINDS[number];

export const SUPERAGENT_ROUTING_PATHS = [
  'passthrough_tag',
  'passthrough_quote',
  'passthrough_thread',
  'passthrough_sticky',
  'router_eval',
  'router_converge',
  'handback',
  'worker_relay',
] as const;
export type SuperAgentRoutingPath = typeof SUPERAGENT_ROUTING_PATHS[number];

export const SUPERAGENT_EVENT_STATUSES = ['admitted', 'delivered', 'handback', 'failed'] as const;
export type SuperAgentEventStatus = typeof SUPERAGENT_EVENT_STATUSES[number];

export const SUPERAGENT_LIMITS = {
  maxGlobalChats: 50,
  maxRouterPromptChars: 4_000,
  minInlineTickets: 1,
  defaultInlineTickets: 12,
  maxInlineTickets: 50,
  minHandbacksPerMessage: 1,
  defaultHandbacksPerMessage: 2,
  maxHandbacksPerMessage: 5,
  maxStickyWindowMs: 86_400_000,
  maxTitleChars: 120,
  maxSummaryChars: 500,
  /** 回传卡片正文的字符预上限；最终还要按飞书 30KB 请求体字节预算再收紧（见 fitMarkdownToCardWire）。 */
  maxRelayContentChars: 20_000,
  maxReasonChars: 600,
  /** 入站认领只覆盖“交接给 Worker/Router”这一小段；启动时上一轮租约立即到期。 */
  routingEventLeaseMs: 120_000,
  /** 外部请求投递崩溃恢复与等待结果使用不同租约，避免重投正常执行的长任务。 */
  externalDispatchTimeoutMs: 120_000,
  externalResultTimeoutMs: 30 * 60_000,
  externalMaxDeliveryAttempts: 3,
  recoverySweepIntervalMs: 30_000,
} as const;

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9_-]{1,128}$/;
const MSG_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const TICKET_ID_RE = /^T-([1-9][0-9]*)$/;

export const SUPERAGENT_GLOBAL_SCOPES = ['allowlist', 'all_chats'] as const;
export type SuperAgentGlobalScope = typeof SUPERAGENT_GLOBAL_SCOPES[number];

export const SUPERAGENT_ROUTER_SESSION_MODES = ['unified', 'per_chat'] as const;
export type SuperAgentRouterSessionMode = typeof SUPERAGENT_ROUTER_SESSION_MODES[number];

export interface SuperAgentConfig {
  /** 总开关，缺省或非 true 彻底关闭（对现有 bot 零行为变化）。 */
  enabled: boolean;
  /**
   * 全局 Router 会话形态：
   *   - `'unified'`（默认）：所有入口（私聊 + 白名单群 + `all_chats` 外部群 Owner 消息）全部汇聚到唯一 1 个常驻
   *     全局 Router 会话，保持 100% 跨群连贯记忆，回复与回执自动按来源群原路回发；
   *   - `'per_chat'`：每个入口群维持各自的独立 Router 会话，仅共享全局工单/订阅表。
   */
  routerSessionMode?: SuperAgentRouterSessionMode;
  /** 统一全局 Router 会话的锚定聊天（oc_...）；留空时自动锚定 Owner 私聊或首个全局入口群。 */
  routerHomeChatId?: string;
  /**
   * 全局 Router 入口范围：
   *   - `'allowlist'`（默认）：仅私聊（受 `includeDm` 控制）+ `globalChatIds` 白名单群；
   *   - `'all_chats'`：任意群都可作为全局 Router 入口，但在非白名单外部群里**严格仅对 Bot Owner 生效**
   *     （非 Owner 发言既不触发直通、也不注入私有工单表、也不允许调用管理 CLI，防跨群信息串漏）。
   */
  globalScope?: SuperAgentGlobalScope;
  /** 作为全局 Router 入口的飞书群列表（oc_...）。 */
  globalChatIds?: string[];
  /** 显式排除的群列表（oc_...），即使在 `all_chats` 模式下也绝不进入全局 Router。 */
  excludedChatIds?: string[];
  /** 私聊（p2p）是否作为全局 Router 入口；开启 superAgent 时默认 true。 */
  includeDm?: boolean;
  /** 新建子 Agent Thread 的默认承载群（oc_...）；未配时落在当前群或全局群子话题。 */
  defaultWorkerChatId?: string;
  /** 默认执行 Worker 的 Bot App ID（cli_...）；未配时使用本 Bot 自身的隔离 thread 会话。 */
  defaultWorkerAppId?: string;
  /** 追加注入给全局 Router 会话的自定义路由偏好提示。 */
  routerPrompt?: string;
  /** 注入给全局 Router 的活跃 Ticket 摘要条数上限（DeepSeek Inline vs Spill）。 */
  maxInlineTickets?: number;
  /** 单条用户消息允许 Worker Handback 退回 Router 的最大次数（防 ping-pong 死循环）。 */
  maxHandbacksPerMessage?: number;
  /**
   * 可选粘性直通窗口（毫秒，默认 0 关闭）：当且仅当全局存在唯一 1 条活跃 Ticket 且
   * 最近在该窗口内有过路由时，无引用消息自动直通给它；否则走 Router 语义裁决。
   */
  stickySingleActiveWindowMs?: number;
}

export interface SuperAgentWorkerTurnClaim {
  /** 工单内单调递增的持久代际；同一路由事件恢复时沿用原值。 */
  generation: number;
  /** 投递幂等键同时作为 Worker 回合 fencing token。 */
  turnId: string;
}

export interface SuperAgentTicket {
  ticketId: string;
  routerAppId: string;
  seq: number;
  title: string;
  summary: string;
  status: SuperAgentTicketStatus;
  originChatId: string;
  originMessageId?: string;
  ownerOpenId?: string;
  workerAppId?: string;
  workerChatId?: string;
  workerThreadRoot?: string;
  /** 飞书话题 ID（omt_...），用于拼接点击直达子话题的 threadAppLink。 */
  workerThreadId?: string;
  workerSessionId?: string;
  /** 当前已认领的 Worker 回合代际与 fencing token；legacy 工单从 0/空开始。 */
  activeWorkerGeneration: number;
  activeWorkerTurnId?: string;
  /** 最近把工单推进为 done 的代际；用于区分「本回合已完成」与「新回合重开」。 */
  completedWorkerGeneration?: number;
  workingDir?: string;
  createdAt: number;
  updatedAt: number;
  lastRoutedAt: number;
  /** 当前原始消息链路内已发生的 Handback 数；新真人回合路由进来时清零。 */
  handbackCount: number;
}

export interface SuperAgentSubscription {
  subId: number;
  routerAppId: string;
  ticketId: string;
  kind: SuperAgentSubscriptionKind;
  chatId: string;
  refId: string;
  active: boolean;
  createdAt: number;
  unsubscribedAt?: number;
}

export interface SuperAgentRoutingEvent {
  eventId: number;
  routerAppId: string;
  sourceChatId: string;
  sourceMessageId: string;
  sourcePreview?: string;
  parentMessageId?: string;
  rootMessageId?: string;
  path: SuperAgentRoutingPath;
  ticketId?: string;
  targetAppId?: string;
  targetChatId?: string;
  targetThreadRoot?: string;
  status: SuperAgentEventStatus;
  /** 持久投递租约所有权；跨 daemon 恢复时旧在途者不得再产生用户可见副作用。 */
  leaseOwner?: string;
  leaseAttempt?: number;
  /** 多目标直通中已成功交接的工单；partial failed 重投只补剩余目标。 */
  deliveredTicketIds?: string[];
  /** 每个目标工单在首次认领先分配的持久回合代际；恢复重放不得重新分配。 */
  workerTurns?: Record<string, SuperAgentWorkerTurnClaim>;
  handbackCount: number;
  detail?: string;
  createdAt: number;
  updatedAt: number;
}

export type SuperAgentCliAction =
  | 'route'
  | 'relay'
  | 'handback'
  | 'external-reply'
  | 'sessions'
  | 'subscribe'
  | 'unsubscribe'
  | 'list'
  | 'show'
  | 'close'
  | 'status'
  | 'guide';

export interface SuperAgentDiscoverableSession {
  sessionId: string;
  larkAppId: string;
  botName?: string;
  chatId: string;
  chatName?: string;
  chatType?: 'p2p' | 'group';
  scope?: 'thread' | 'chat';
  rootMessageId?: string;
  title?: string;
  workingDir?: string;
  status?: string;
  lastActiveAt?: number;
  boundTicketId?: string;
}

export type SuperAgentExternalTurnStatus = 'pending' | 'completed' | 'failed';
export type SuperAgentExternalTurnDeliveryState = 'dispatching' | 'accepted';

export interface SuperAgentExternalTurn {
  requestId: string;
  routerAppId: string;
  externalChatId: string;
  externalThreadId: string;
  externalMessageId?: string;
  ticketId?: string;
  path: SuperAgentRoutingPath;
  status: SuperAgentExternalTurnStatus;
  /** dispatching 可崩溃重投；accepted 只等待结果，超时失败而不自动重复执行。 */
  deliveryState: SuperAgentExternalTurnDeliveryState;
  deliveryAttempts: number;
  /** 精确负责该请求的 Worker 回合；relay 只结算这一请求，不误结其它排队请求。 */
  workerTurnId?: string;
  /** 首次绑定 Worker 时分配的持久代际；同一 requestId 重投必须沿用。 */
  workerGeneration?: number;
  replyText?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SuperAgentCliRequest {
  action: SuperAgentCliAction;
  /** route --new */
  isNew?: boolean;
  /** route --adopt-session <sessionId>：中途认领/桥接已有非 Super-Agent 会话为工单，保留其完整上下文。 */
  adoptSessionId?: string;
  /** sessions --query <关键词>：按群名/标题/目录/Bot 名模糊筛选本机活跃会话。 */
  query?: string;
  /** route --new --new-group：按语义为该任务新建独立飞书跟进群（失败时自动回退兜底话题群）。 */
  createGroup?: boolean;
  /** 新建跟进群时的自定义群名（省略则默认使用工单标题）。 */
  groupName?: string;
  /** 新建跟进群的飞书群模式（group | topic，省略走飞书默认 group）。 */
  groupMode?: 'group' | 'topic';
  ticketId?: string;
  title?: string;
  brief?: string;
  message?: string;
  workerAppId?: string;
  workerChatId?: string;
  /** 显式指定本次路由的来源入口群（统一全局 Router 模式下原路回发回执卡与 relay）。 */
  originChatId?: string;
  /** 通用外部渠道接入字段：将外部会话/话题绑定为 `external` 订阅，并关联异步等待的外部请求 ID。 */
  externalChatId?: string;
  externalRefId?: string;
  externalRequestId?: string;
  workingDir?: string;
  /** relay / close */
  status?: SuperAgentTicketStatus | 'in_progress' | 'blocked' | 'completed' | 'failed';
  summary?: string;
  /** 内部标记：由宿主在子 Worker 回合结束且未显式调用 relay 时触发的兜底自动回传。 */
  autoRelay?: boolean;
  /** 精确 Worker 回合；external 只结算属于该回合的请求。 */
  workerTurnId?: string;
  /** handback */
  reason?: string;
  sourceMessageId?: string;
  unsubscribe?: boolean;
  /** subscribe / unsubscribe */
  kind?: SuperAgentSubscriptionKind;
  chatId?: string;
  refId?: string;
  /** list */
  all?: boolean;
  limit?: number;
}

export function isValidChatId(value: unknown): value is string {
  return typeof value === 'string' && CHAT_ID_RE.test(value.trim());
}

export function isValidAppId(value: unknown): value is string {
  return typeof value === 'string' && APP_ID_RE.test(value.trim());
}

export function isValidMessageId(value: unknown): value is string {
  return typeof value === 'string' && MSG_ID_RE.test(value.trim());
}

export function isSuperAgentTicketStatus(value: unknown): value is SuperAgentTicketStatus {
  return typeof value === 'string' && (SUPERAGENT_TICKET_STATUSES as readonly string[]).includes(value);
}

export function isSuperAgentSubscriptionKind(value: unknown): value is SuperAgentSubscriptionKind {
  return typeof value === 'string' && (SUPERAGENT_SUBSCRIPTION_KINDS as readonly string[]).includes(value);
}

export function isTicketActiveStatus(status: SuperAgentTicketStatus): boolean {
  return status === 'open' || status === 'running' || status === 'waiting';
}

/** 非人工终结（closed）的工单均可在原线程无缝续接（done 态追问自动重开为 running）。 */
export function isTicketReusableStatus(status: SuperAgentTicketStatus): boolean {
  return status !== 'closed';
}

export function isTicketBoundToWorker(
  ticket: Pick<SuperAgentTicket, 'workerChatId' | 'workerThreadRoot' | 'workerSessionId'>,
): boolean {
  return Boolean(ticket.workerChatId && (ticket.workerThreadRoot || ticket.workerSessionId));
}

/** 归一化 Ticket ID：`t-12` / `#T12` / `T-12` → `T-12`；非法返回 null。 */
export function normalizeTicketId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^#/, '');
  const m = /^t-?([1-9][0-9]*)$/i.exec(trimmed);
  if (!m) return null;
  return `T-${m[1]}`;
}

export function isCanonicalTicketId(value: unknown): value is string {
  return typeof value === 'string' && TICKET_ID_RE.test(value);
}

/**
 * 解析消息开头的显式工单标签，例如：
 *   - `#T-3 顺便补个单测` → `{ ticketId: 'T-3', strippedText: '顺便补个单测' }`
 *   - `#T3 顺便补个单测`   → `{ ticketId: 'T-3', strippedText: '顺便补个单测' }`
 *   - `[T-3] 帮我看下`     → `{ ticketId: 'T-3', strippedText: '帮我看下' }`
 *   - `T-3: 帮我看下`      → `{ ticketId: 'T-3', strippedText: '帮我看下' }`
 *
 * 规则：
 *   - 必须有后续正文（避免裸 `#T-3` 投递空 prompt）；
 *   - 不匹配代码块或正文中间的 `#T-3`。
 */
export function parseExplicitTicketTag(text: string): { ticketId: string; strippedText: string } | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('```') || trimmed.startsWith('/')) return null;
  const match = /^(?:(?:#[tT]-?([1-9][0-9]*)|\[[tT]-?([1-9][0-9]*)\])\s+|[tT]-([1-9][0-9]*)[:：]\s*)([\s\S]+)$/.exec(trimmed);
  if (!match) return null;
  const seq = match[1] ?? match[2] ?? match[3];
  const rest = (match[4] ?? '').trim();
  if (!seq || !rest) return null;
  return { ticketId: `T-${seq}`, strippedText: rest };
}

/**
 * 判定当前聊天是否为该 Bot 的全局 Router 入口面。
 *
 * 安全不变量：
 * - `excludedChatIds` 优先级最高，命中即永不进入全局 Router；
 * - `globalScope === 'all_chats'` 时，非 `globalChatIds` 白名单的外部群**必须满足 `opts.isOwner === true`**
 *   （fail-closed），防止非 Owner 在外部业务群触发直通或窥探 Owner 私有工单表。
 */
export function isSuperAgentConversationMode(config: SuperAgentConfig | undefined): boolean {
  return config?.enabled === true;
}

/** 开启 Super-Agent 对话模式且当前已认证发送者确属 Router DM 面时，才折叠为连续会话。 */
export function isSuperAgentDmConversationMode(
  config: SuperAgentConfig | undefined,
  opts?: { chatId?: string; isOwner?: boolean; dmOpen?: boolean },
): boolean {
  if (config?.enabled !== true || config.includeDm === false) return false;
  if (!opts) return true;
  return isGlobalRouterSurface(config, opts.chatId, 'p2p', opts);
}

/** 是否启用全局唯一常驻 Router 会话（默认 unified）。 */
export function isUnifiedRouterMode(config: SuperAgentConfig | undefined): boolean {
  return config?.enabled === true && config.routerSessionMode !== 'per_chat';
}

export function isGlobalRouterSurface(
  config: SuperAgentConfig | undefined,
  chatId: string | undefined,
  chatType: 'group' | 'p2p' | undefined,
  opts?: { isOwner?: boolean; /**
   * 私聊是否对任意人开放（bot 开了 p2pOpen，或未配白名单的 open 模式）。
   * 此时私聊发送者未必是 Owner，必须叠加 isOwner 闸，与 all_chats 外部群同口径。
   */ dmOpen?: boolean },
): boolean {
  if (config?.enabled !== true) return false;
  if (chatId && Array.isArray(config.excludedChatIds) && config.excludedChatIds.includes(chatId)) {
    return false;
  }
  if (chatType === 'p2p') {
    if (config.includeDm === false) return false;
    // 默认白名单 bot 的私聊只可能来自 allowedUsers/授权者；一旦私聊对所有人开放
    // （p2pOpen / 无白名单 open），就必须确认是已认证 Owner/管理员。
    if (opts?.dmOpen === true) return opts?.isOwner === true;
    return true;
  }
  if (!chatId) return false;
  if (Array.isArray(config.globalChatIds) && config.globalChatIds.includes(chatId)) {
    return true;
  }
  if (config.globalScope === 'all_chats') {
    return opts?.isOwner === true;
  }
  return false;
}

/** 当前群是否属于 `all_chats` 泛化覆盖到的外部群（不在显式 `globalChatIds` 中且非私聊）。 */
export function isExternalAllChatsGroup(
  config: SuperAgentConfig | undefined,
  chatId: string | undefined,
  chatType: 'group' | 'p2p' | undefined,
): boolean {
  if (config?.enabled !== true || config.globalScope !== 'all_chats') return false;
  if (chatType === 'p2p' || !chatId) return false;
  if (Array.isArray(config.excludedChatIds) && config.excludedChatIds.includes(chatId)) return false;
  return !(Array.isArray(config.globalChatIds) && config.globalChatIds.includes(chatId));
}

export type NormalizeSuperAgentConfigResult =
  | { ok: true; value: SuperAgentConfig | null }
  | { ok: false; reason: string };

/**
 * 严格校验并归一化 `superAgent` 配置；缺省或 `enabled: false` 返回 `{ ok: true, value: null }`，
 * 任何非法字段 fail-closed 返回 `{ ok: false, reason }`。
 */
export function normalizeSuperAgentConfig(raw: unknown): NormalizeSuperAgentConfigResult {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'superAgent 必须是 JSON 对象' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') {
    return { ok: false, reason: 'enabled 必须是布尔值' };
  }
  if (obj.enabled !== true) return { ok: true, value: null };

  let routerSessionMode: SuperAgentRouterSessionMode = 'unified';
  if (obj.routerSessionMode !== undefined) {
    if (obj.routerSessionMode !== 'unified' && obj.routerSessionMode !== 'per_chat') {
      return { ok: false, reason: 'routerSessionMode 必须是 unified 或 per_chat' };
    }
    routerSessionMode = obj.routerSessionMode;
  }

  let routerHomeChatId: string | undefined;
  if (obj.routerHomeChatId !== undefined && obj.routerHomeChatId !== null && obj.routerHomeChatId !== '') {
    if (!isValidChatId(obj.routerHomeChatId)) {
      return { ok: false, reason: 'routerHomeChatId 必须是合法群/会话 ID（oc_...）' };
    }
    routerHomeChatId = obj.routerHomeChatId.trim();
  }

  let globalScope: SuperAgentGlobalScope = 'allowlist';
  if (obj.globalScope !== undefined) {
    if (obj.globalScope !== 'allowlist' && obj.globalScope !== 'all_chats') {
      return { ok: false, reason: 'globalScope 必须是 allowlist 或 all_chats' };
    }
    globalScope = obj.globalScope;
  }

  let globalChatIds: string[] | undefined;
  if (obj.globalChatIds !== undefined) {
    if (!Array.isArray(obj.globalChatIds)) {
      return { ok: false, reason: 'globalChatIds 必须是群 ID 数组' };
    }
    const dedup = new Set<string>();
    for (const item of obj.globalChatIds) {
      if (!isValidChatId(item)) {
        return { ok: false, reason: `globalChatIds 包含非法群 ID：${String(item)}` };
      }
      dedup.add(item.trim());
    }
    if (dedup.size > SUPERAGENT_LIMITS.maxGlobalChats) {
      return { ok: false, reason: `globalChatIds 最多配置 ${SUPERAGENT_LIMITS.maxGlobalChats} 个群` };
    }
    if (dedup.size > 0) globalChatIds = [...dedup];
  }

  let excludedChatIds: string[] | undefined;
  if (obj.excludedChatIds !== undefined) {
    if (!Array.isArray(obj.excludedChatIds)) {
      return { ok: false, reason: 'excludedChatIds 必须是群 ID 数组' };
    }
    const dedup = new Set<string>();
    for (const item of obj.excludedChatIds) {
      if (!isValidChatId(item)) {
        return { ok: false, reason: `excludedChatIds 包含非法群 ID：${String(item)}` };
      }
      dedup.add(item.trim());
    }
    if (dedup.size > SUPERAGENT_LIMITS.maxGlobalChats) {
      return { ok: false, reason: `excludedChatIds 最多配置 ${SUPERAGENT_LIMITS.maxGlobalChats} 个群` };
    }
    if (dedup.size > 0) excludedChatIds = [...dedup];
  }
  if (routerHomeChatId && excludedChatIds?.includes(routerHomeChatId)) {
    return { ok: false, reason: 'routerHomeChatId 不能同时出现在 excludedChatIds 中' };
  }

  let includeDm = true;
  if (obj.includeDm !== undefined) {
    if (typeof obj.includeDm !== 'boolean') {
      return { ok: false, reason: 'includeDm 必须是布尔值' };
    }
    includeDm = obj.includeDm;
  }

  if (globalScope === 'allowlist' && !includeDm && (!globalChatIds || globalChatIds.length === 0)) {
    return { ok: false, reason: 'includeDm 为 false 且 globalScope=allowlist 时必须至少配置一个 globalChatIds' };
  }

  let defaultWorkerChatId: string | undefined;
  if (obj.defaultWorkerChatId !== undefined && obj.defaultWorkerChatId !== null && obj.defaultWorkerChatId !== '') {
    if (!isValidChatId(obj.defaultWorkerChatId)) {
      return { ok: false, reason: `defaultWorkerChatId 必须是合法群 ID（oc_...）` };
    }
    defaultWorkerChatId = obj.defaultWorkerChatId.trim();
  }

  let defaultWorkerAppId: string | undefined;
  if (obj.defaultWorkerAppId !== undefined && obj.defaultWorkerAppId !== null && obj.defaultWorkerAppId !== '') {
    if (!isValidAppId(obj.defaultWorkerAppId)) {
      return { ok: false, reason: `defaultWorkerAppId 必须是合法 Bot App ID（cli_...）` };
    }
    defaultWorkerAppId = obj.defaultWorkerAppId.trim();
  }

  let routerPrompt: string | undefined;
  if (obj.routerPrompt !== undefined && obj.routerPrompt !== null && obj.routerPrompt !== '') {
    if (typeof obj.routerPrompt !== 'string') {
      return { ok: false, reason: 'routerPrompt 必须是字符串' };
    }
    const trimmed = obj.routerPrompt.trim();
    if (trimmed.length > SUPERAGENT_LIMITS.maxRouterPromptChars) {
      return { ok: false, reason: `routerPrompt 不能超过 ${SUPERAGENT_LIMITS.maxRouterPromptChars} 字符` };
    }
    if (trimmed) routerPrompt = trimmed;
  }

  let maxInlineTickets: number = SUPERAGENT_LIMITS.defaultInlineTickets;
  if (obj.maxInlineTickets !== undefined) {
    if (
      typeof obj.maxInlineTickets !== 'number'
      || !Number.isInteger(obj.maxInlineTickets)
      || obj.maxInlineTickets < SUPERAGENT_LIMITS.minInlineTickets
      || obj.maxInlineTickets > SUPERAGENT_LIMITS.maxInlineTickets
    ) {
      return {
        ok: false,
        reason: `maxInlineTickets 必须是 ${SUPERAGENT_LIMITS.minInlineTickets}..${SUPERAGENT_LIMITS.maxInlineTickets} 的整数`,
      };
    }
    maxInlineTickets = obj.maxInlineTickets;
  }

  let maxHandbacksPerMessage: number = SUPERAGENT_LIMITS.defaultHandbacksPerMessage;
  if (obj.maxHandbacksPerMessage !== undefined) {
    if (
      typeof obj.maxHandbacksPerMessage !== 'number'
      || !Number.isInteger(obj.maxHandbacksPerMessage)
      || obj.maxHandbacksPerMessage < SUPERAGENT_LIMITS.minHandbacksPerMessage
      || obj.maxHandbacksPerMessage > SUPERAGENT_LIMITS.maxHandbacksPerMessage
    ) {
      return {
        ok: false,
        reason: `maxHandbacksPerMessage 必须是 ${SUPERAGENT_LIMITS.minHandbacksPerMessage}..${SUPERAGENT_LIMITS.maxHandbacksPerMessage} 的整数`,
      };
    }
    maxHandbacksPerMessage = obj.maxHandbacksPerMessage;
  }

  let stickySingleActiveWindowMs = 0;
  if (obj.stickySingleActiveWindowMs !== undefined) {
    if (
      typeof obj.stickySingleActiveWindowMs !== 'number'
      || !Number.isInteger(obj.stickySingleActiveWindowMs)
      || obj.stickySingleActiveWindowMs < 0
      || obj.stickySingleActiveWindowMs > SUPERAGENT_LIMITS.maxStickyWindowMs
    ) {
      return {
        ok: false,
        reason: `stickySingleActiveWindowMs 必须是 0..${SUPERAGENT_LIMITS.maxStickyWindowMs} 的整数毫秒`,
      };
    }
    stickySingleActiveWindowMs = obj.stickySingleActiveWindowMs;
  }

  return {
    ok: true,
    value: {
      enabled: true,
      routerSessionMode,
      ...(routerHomeChatId ? { routerHomeChatId } : {}),
      globalScope,
      ...(globalChatIds ? { globalChatIds } : {}),
      ...(excludedChatIds ? { excludedChatIds } : {}),
      includeDm,
      ...(defaultWorkerChatId ? { defaultWorkerChatId } : {}),
      ...(defaultWorkerAppId ? { defaultWorkerAppId } : {}),
      ...(routerPrompt ? { routerPrompt } : {}),
      maxInlineTickets,
      maxHandbacksPerMessage,
      stickySingleActiveWindowMs,
    },
  };
}

/** 将 relay / CLI 里的语义状态映射到持久化 Ticket 状态。 */
export function mapRelayStatusToTicketStatus(
  status: SuperAgentCliRequest['status'] | undefined,
): SuperAgentTicketStatus | undefined {
  if (!status) return undefined;
  switch (status) {
    case 'open':
    case 'running':
    case 'waiting':
    case 'done':
    case 'closed':
      return status;
    case 'in_progress':
      return 'running';
    case 'blocked':
      return 'waiting';
    case 'completed':
      return 'done';
    case 'failed':
      return 'waiting';
    default:
      return undefined;
  }
}

export function truncateField(text: string | undefined, max: number): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

/** 去掉首尾空行与末尾行尾空白，保留段落、缩进和代码块结构。 */
function trimOuterBlankLines(text: string): string {
  return text
    .replace(/^(?:[ \t]*\n)+/, '')
    // 末尾可能是「最后一行的空格 + 若干空白行」，一次性剥到最后一个非空白字符，保证幂等。
    .replace(/[ \t\n]+$/, '');
}

/** 归一化卡片 Markdown：统一 LF，去掉首尾空行/行尾空白，但保留段落、缩进和代码块。 */
export function normalizeCardMarkdown(text: string | undefined): string {
  return trimOuterBlankLines((text ?? '').replace(/\r\n?/g, '\n'));
}

// 任意缩进的围栏行；缩进是否构成列表容器由调用方结合 indent 判断。
const FENCE_LINE_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;

interface MarkdownFenceState {
  char: string;
  length: number;
  indent: number;
  lineStart: number;
}

/** 候选闭合围栏是否成立：同字符、长度不短于开围栏、行尾无内容，且缩进不会比开围栏深超过 3 格。
 *  最后一条是保守规则——代码体内过深的伪闭合（如开围栏缩进 4、正文缩进 8）不得被当成闭合，
 *  误判闭合会让真正未闭合的围栏吞掉省略号；宁可把仍打开的围栏交给调用方保守回退。 */
function isClosingFence(line: string, open: MarkdownFenceState): boolean {
  const parsed = parseFenceMarker(line);
  if (!parsed) return false;
  return parsed.char === open.char
    && parsed.length >= open.length
    && parsed.rest.trim() === ''
    && parsed.indent <= open.indent + 3;
}

/** 解析围栏标记行；非法 opener（反引号围栏的 info 含反引号，CommonMark 不承认）返回 undefined。 */
function parseFenceMarker(line: string): { indent: number; char: string; length: number; rest: string } | undefined {
  const match = FENCE_LINE_RE.exec(line);
  if (!match) return undefined;
  const marker = match[2]!;
  const rest = match[3] ?? '';
  if (marker[0] === '`' && rest.includes('`')) return undefined;
  return {
    indent: match[1]![0] === '\t' ? 1 : match[1]!.length,
    char: marker[0]!,
    length: marker.length,
    rest,
  };
}

/** 扫描全文，返回结尾仍未闭合的围栏（含缩进与开行行首偏移）；无则 undefined。 */
function findOpenFence(text: string): MarkdownFenceState | undefined {
  let fence: MarkdownFenceState | undefined;
  let offset = 0;
  for (const line of text.split('\n')) {
    const parsed = parseFenceMarker(line);
    if (parsed) {
      if (!fence) {
        fence = { char: parsed.char, length: parsed.length, indent: parsed.indent, lineStart: offset };
      } else if (isClosingFence(line, fence)) {
        fence = undefined;
      }
    }
    offset += line.length + 1;
  }
  return fence;
}

/** CommonMark 空行只含空格/制表符；NBSP、U+3000 等 Unicode 空白仍是文本行。 */
function isAsciiBlankLine(line: string): boolean {
  return /^[ \t]*$/.test(line);
}

function isHeadingLine(line: string): boolean {
  return /^ {0,3}#{1,6}(?:[ \t]+|$)/.test(line);
}

function isThematicBreakLine(line: string): boolean {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function isListMarkerLine(line: string): boolean {
  return /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(line);
}

function isBlockquoteLine(line: string): boolean {
  return /^ {0,3}>/.test(line);
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** 若切点把一个高/低代理对分到两侧，回退到该代理对之前，避免输出孤立代理项。 */
function surrogateAwareCut(text: string, cut: number): number {
  if (cut > 0 && cut < text.length) {
    const high = text.charCodeAt(cut - 1);
    const low = text.charCodeAt(cut);
    if (isHighSurrogate(high) && isLowSurrogate(low)) return cut - 1;
  }
  return cut;
}

/** 返回不超过 max 个 UTF-16 码元、且不切开代理对的前缀。 */
function safePrefix(text: string, max: number): string {
  const cut = surrogateAwareCut(text, Math.max(0, Math.min(max, text.length)));
  return text.slice(0, cut);
}

/**
 * 修复截断点留下的「会吞掉后续内容」的未闭合 Markdown 标记：代码块围栏、行内代码、加粗。
 * 未闭合的方括号在 Markdown 里按字面量渲染、不会吞掉后文，因此不做删除——早先实现从最早的
 * 未闭合 '[' 起整段切掉，正文开头一个孤立 '[' 就会让上万字报告塌缩成省略号。
 */
function repairOpenMarkdown(head: string): string {
  const openFence = findOpenFence(head);
  if (openFence) {
    // 只有顶层（indent 0）围栏能用列 0 闭合符安全收尾；更深的列表/容器围栏由 truncateMarkdown 保守回退。
    if (openFence.indent === 0) {
      return `${head.replace(/[ \t]+$/, '')}\n${openFence.char.repeat(openFence.length)}`;
    }
    return head;
  }

  let inlineCodeMarker: string | undefined;
  let boldOpen = false;
  let fence: MarkdownFenceState | undefined;
  let i = 0;
  let atLineStart = true;
  let clearInlineAtLineEnd = false;
  const resetInline = (): void => {
    inlineCodeMarker = undefined;
    boldOpen = false;
  };
  while (i < head.length) {
    if (atLineStart) {
      const nl = head.indexOf('\n', i);
      const line = head.slice(i, nl === -1 ? head.length : nl);
      const fenceMarker = parseFenceMarker(line);
      if (!fence && fenceMarker) {
        fence = {
          char: fenceMarker.char,
          length: fenceMarker.length,
          indent: fenceMarker.indent,
          lineStart: i,
        };
        i = nl === -1 ? head.length : nl + 1;
        atLineStart = true;
        continue;
      }
      if (fence && fenceMarker && isClosingFence(line, fence)) {
        fence = undefined;
        i = nl === -1 ? head.length : nl + 1;
        atLineStart = true;
        continue;
      }
      if (fence) {
        const fenceNl = head.indexOf('\n', i);
        i = fenceNl === -1 ? head.length : fenceNl + 1;
        atLineStart = true;
        continue;
      }
      // ASCII 空白行结束段落：行内标记不能跨段落闭合。NBSP/U+3000 等不是空白行。
      if (isAsciiBlankLine(line)) {
        resetInline();
        i = nl === -1 ? head.length : nl + 1;
        atLineStart = true;
        continue;
      }
      // 标题/分割线是单行块；列表项/引用是新块起点。进入这些行时清掉上一块残留的行内状态，
      // 避免第一段未闭合的 ** 或反引号被补到无关的末段。
      const singleLineBlock = isHeadingLine(line) || isThematicBreakLine(line);
      if (singleLineBlock || isListMarkerLine(line) || isBlockquoteLine(line)) {
        resetInline();
      }
      clearInlineAtLineEnd = singleLineBlock;
      atLineStart = false;
    }
    const ch = head[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n') {
      i += 1;
      atLineStart = true;
      if (clearInlineAtLineEnd) resetInline();
      clearInlineAtLineEnd = false;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (head[i + run] === '`') run += 1;
      const marker = '`'.repeat(run);
      if (!inlineCodeMarker) inlineCodeMarker = marker;
      else if (inlineCodeMarker === marker) inlineCodeMarker = undefined;
      i += run;
      continue;
    }
    if (!inlineCodeMarker) {
      if (ch === '*') {
        let run = 1;
        while (head[i + run] === '*') run += 1;
        if (run >= 2) boldOpen = !boldOpen;
        i += run;
        continue;
      }
      // 跳过完整链接的目标段，避免 URL 里的 ` 或 * 干扰标记计数；目标被截断时直接跳到末尾。
      if (ch === ']' && head[i + 1] === '(') {
        const closeParen = head.indexOf(')', i + 2);
        i = closeParen !== -1 ? closeParen + 1 : head.length;
        continue;
      }
    }
    i += 1;
  }

  let closing = '';
  if (inlineCodeMarker) closing += inlineCodeMarker;
  if (boldOpen) closing += '**';
  return `${head.replace(/[ \t]+$/, '')}${closing}`;
}

const CARD_TRUNCATE_SUFFIX = '\n\n…';

/** 在预算内优先选段落/换行/空格边界；都不满足时退回硬切点。 */
function chooseMarkdownBoundaryCut(text: string, budget: number): number {
  let cut = budget;
  const minCut = Math.floor(budget * 0.5);
  const paragraphBreak = text.lastIndexOf('\n\n', cut);
  if (paragraphBreak >= minCut) return paragraphBreak;
  const lineBreak = text.lastIndexOf('\n', cut);
  if (lineBreak >= minCut) return lineBreak;
  const space = text.lastIndexOf(' ', cut);
  if (space >= minCut) return space;
  return cut;
}

/**
 * 卡片 Markdown 截断：保留换行、段落、列表层级、缩进和代码块；超长时优先在段落/换行边界截断，
 * 并补齐未闭合的代码块或行内标记，避免出现半截语法或标记裸露。
 *
 * 长度保证：最终结果（含后缀与修复追加的闭合符）一定不超过 max，且不含孤立代理项。
 * 修复可能追加很长的围栏闭合符（围栏标记本身可任意长），所以超长时回退的是「源文本切点」
 * 而不是修复后的字符串——否则每次只裁掉刚追加的闭合符、源切点不动，会形成永不收敛的不动点。
 */
export function truncateMarkdown(text: string | undefined, max: number): string {
  const normalized = normalizeCardMarkdown(text);
  if (max <= 0) return '';
  if (normalized.length <= max) return normalized;
  // 连后缀都放不下时无法附省略号，直接返回不切代理对的安全前缀。
  if (max <= CARD_TRUNCATE_SUFFIX.length) return safePrefix(normalized, max);

  const headBudget = max - CARD_TRUNCATE_SUFFIX.length;
  const chooseCut = (budget: number): number => surrogateAwareCut(normalized, chooseMarkdownBoundaryCut(normalized, budget));
  // 列表/容器里的缩进围栏无法用列 0 闭合符可靠收尾（闭合符可能落进代码正文或让省略号变成新代码块），
  // 统一把切点回退到该围栏开行行首；顶层 indent=0 围栏仍由 repairOpenMarkdown 补列 0 闭合符。
  const avoidIndentedFence = (cut: number): number => {
    const open = findOpenFence(normalized.slice(0, cut));
    return open && open.indent > 0 ? surrogateAwareCut(normalized, open.lineStart) : cut;
  };
  const headOf = (cut: number): string =>
    repairOpenMarkdown(normalized.slice(0, cut).replace(/[ \t\n]+$/, ''));

  let cut = avoidIndentedFence(chooseCut(headBudget));
  let head = headOf(cut);
  while (head.length + CARD_TRUNCATE_SUFFIX.length > max) {
    const overflow = head.length + CARD_TRUNCATE_SUFFIX.length - max;
    // cut 每轮严格减小（overflow >= 1），cut=0 时修复结果为空、循环必然结束。
    cut = avoidIndentedFence(surrogateAwareCut(normalized, Math.max(0, cut - overflow)));
    head = headOf(cut);
  }
  return `${head}${CARD_TRUNCATE_SUFFIX}`;
}
