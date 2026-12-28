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

import MarkdownIt from 'markdown-it';

const cardMarkdownParser = new MarkdownIt();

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
  /** finalOnly 内部完成事件注入失败后的后台重试上限与退避间隔。 */
  internalCompletionMaxAttempts: 3,
  internalCompletionRetryDelayMs: 30_000,
} as const;

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9_-]{1,128}$/;
const MSG_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;

export const SUPERAGENT_GLOBAL_SCOPES = ['allowlist', 'all_chats'] as const;
export type SuperAgentGlobalScope = typeof SUPERAGENT_GLOBAL_SCOPES[number];

export const SUPERAGENT_ROUTER_SESSION_MODES = ['unified', 'per_chat'] as const;
export type SuperAgentRouterSessionMode = typeof SUPERAGENT_ROUTER_SESSION_MODES[number];

export const SUPERAGENT_ROUTER_PROMPT_MODES = ['append', 'replace'] as const;
export type SuperAgentRouterPromptMode = typeof SUPERAGENT_ROUTER_PROMPT_MODES[number];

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
  /**
   * 只交付最终结果的来源会话列表（oc_...）：命中时不在该会话发送路由回执卡、
   * 显式/自动/较早回合 relay 卡片或直通回执；Worker 完成结果改为向 Router 会话
   * 注入结构化内部事件，由 Router 汇总后只交付最终结果或必要阻碍说明。
   */
  finalOnlyOriginChats?: string[];
  /** 私聊（p2p）是否作为全局 Router 入口；开启 superAgent 时默认 true。 */
  includeDm?: boolean;
  /** 新建子 Agent Thread 的默认承载群（oc_...）；未配时落在当前群或全局群子话题。 */
  defaultWorkerChatId?: string;
  /** 默认执行 Worker 的 Bot App ID（cli_...）；未配时使用本 Bot 自身的隔离 thread 会话。 */
  defaultWorkerAppId?: string;
  /** 追加注入给全局 Router 会话的自定义路由偏好提示。 */
  routerPrompt?: string;
  /**
   * `routerPrompt` 的注入方式：
   *   - `'append'`（默认）：在内置路由提示之后追加「用户附加路由规则」；
   *   - `'replace'`：用 `routerPrompt` 替换内置静态路由提示（动态上下文与 finalOnly 提醒仍保留）。
   */
  routerPromptMode?: SuperAgentRouterPromptMode;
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
  /** route --owner-edit-doc <docId>：Owner 在当前回合明确授权编辑的目标文档 token。 */
  ownerEditDocumentId?: string;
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

/** 当前来源会话是否启用「只交付最终结果」：抑制路由回执/relay 卡片并走内部完成事件。 */
export function isFinalOnlyOrigin(config: SuperAgentConfig | undefined, chatId: string | undefined): boolean {
  return config?.enabled === true
    && typeof chatId === 'string'
    && Array.isArray(config.finalOnlyOriginChats)
    && config.finalOnlyOriginChats.includes(chatId);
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

  let finalOnlyOriginChats: string[] | undefined;
  if (obj.finalOnlyOriginChats !== undefined) {
    if (!Array.isArray(obj.finalOnlyOriginChats)) {
      return { ok: false, reason: 'finalOnlyOriginChats 必须是群 ID 数组' };
    }
    const dedup = new Set<string>();
    for (const item of obj.finalOnlyOriginChats) {
      if (!isValidChatId(item)) {
        return { ok: false, reason: `finalOnlyOriginChats 包含非法群 ID：${String(item)}` };
      }
      dedup.add(item.trim());
    }
    if (dedup.size > SUPERAGENT_LIMITS.maxGlobalChats) {
      return { ok: false, reason: `finalOnlyOriginChats 最多配置 ${SUPERAGENT_LIMITS.maxGlobalChats} 个群` };
    }
    if (dedup.size > 0) finalOnlyOriginChats = [...dedup];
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

  let routerPromptMode: SuperAgentRouterPromptMode = 'append';
  if (obj.routerPromptMode !== undefined) {
    if (
      typeof obj.routerPromptMode !== 'string'
      || !(SUPERAGENT_ROUTER_PROMPT_MODES as readonly string[]).includes(obj.routerPromptMode)
    ) {
      return { ok: false, reason: `routerPromptMode 必须是 ${SUPERAGENT_ROUTER_PROMPT_MODES.join(' | ')}` };
    }
    routerPromptMode = obj.routerPromptMode as SuperAgentRouterPromptMode;
  }
  if (routerPromptMode === 'replace' && !routerPrompt) {
    return { ok: false, reason: 'routerPromptMode=replace 时必须配置 routerPrompt' };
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
      ...(finalOnlyOriginChats ? { finalOnlyOriginChats } : {}),
      includeDm,
      ...(defaultWorkerChatId ? { defaultWorkerChatId } : {}),
      ...(defaultWorkerAppId ? { defaultWorkerAppId } : {}),
      ...(routerPrompt ? { routerPrompt } : {}),
      routerPromptMode,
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

interface LineIndex {
  starts: number[];
}

function buildLineIndex(text: string): LineIndex {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return { starts };
}

function lineEndOffset(text: string, index: LineIndex, line: number): number {
  const nextStart = index.starts[line + 1];
  // 不含行尾的 \n
  return nextStart === undefined ? text.length : nextStart - 1;
}

/** 本次追加的省略号标记（后缀 `\n\n…` 的最后一个码元）。 */
const TRUNCATE_MARK = '…';

/**
 * 本次追加的后缀是否已是「最终块」的独立段落。
 *
 * 必须命中 token 流末尾的 `paragraph_open / inline('…') / paragraph_close`
 * 序列：只向前找最近的 inline `…` 会误用源文更早的同名段落（例如开头就有一个
 * `…` 段落、而本次后缀其实被吞进了未闭合代码块）。
 */
function appendedSuffixIsSeparateParagraph(src: string): boolean {
  const tokens = cardMarkdownParser.parse(src, {});
  const n = tokens.length;
  if (n < 3) return false;
  return tokens[n - 1]!.type === 'paragraph_close'
    && tokens[n - 2]!.type === 'inline'
    && tokens[n - 2]!.content === TRUNCATE_MARK
    && tokens[n - 3]!.type === 'paragraph_open';
}

/** 若 src 的最后一个 token 是 fence（说明新增后缀被吞进未闭合代码块），返回该 fence 开围栏行起始偏移。 */
function trailingFenceOpenOffset(src: string): number | undefined {
  const lineIndex = buildLineIndex(src);
  const tokens = cardMarkdownParser.parse(src, {});
  const last = tokens[tokens.length - 1];
  if (last?.type === 'fence' && last.map) {
    return lineIndex.starts[last.map[0]!] ?? 0;
  }
  return undefined;
}

interface OpenFenceInfo {
  /** 开围栏行在 prefix 中的起始偏移（用于保守回退）。 */
  openOffset: number;
  /** 可直接追加的闭合围栏（复制开围栏缩进与标记长度）。 */
  closeSuffix: string;
  /** 标记长度极端（远超合法围栏），不构造巨大闭合串，直接保守丢弃该围栏。 */
  oversized?: boolean;
}

/** 合法围栏标记通常只有 3~几十个反引号；超过此值视为病态输入，避免同步路径上的高成本处理。 */
const MAX_SANE_FENCE_MARKER = 10_000;

/**
 * 若 prefix 结尾停在一个未闭合围栏里，返回开围栏位置与一个候选闭合串。
 * 用 markdown-it 的 block token + 行映射判定，容器（列表/引用）缩进规则交给解析器。
 *
 * 注意 token.map = [开围栏行, 独占端行]：闭合 fence 的 map[1] 是关闭行的下一行，
 * 因此实际最后一行下标是 map[1] - 1；单行未闭合围栏的最后一行就是开围栏行本身
 * （其内容恰为一串标记，不能据此误判成关闭），故还要求关闭行严格晚于开围栏行。
 */
function openFenceAtEnd(prefix: string): OpenFenceInfo | undefined {
  const lineIndex = buildLineIndex(prefix);
  const tokens = cardMarkdownParser.parse(prefix, {});
  for (let ti = tokens.length - 1; ti >= 0; ti -= 1) {
    const token = tokens[ti]!;
    if (token.type !== 'fence' || !token.map) continue;
    const [openLine, exclusiveEndLine] = token.map;
    const lastLine = exclusiveEndLine - 1;
    const lastLineStart = lineIndex.starts[lastLine] ?? 0;
    const lastLineEnd = lineEndOffset(prefix, lineIndex, lastLine);
    const lastLineSrc = prefix.slice(lastLineStart, lastLineEnd);
    const closeMarkerRe = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
    const closed = lastLine > openLine && closeMarkerRe.test(lastLineSrc);
    if (closed) return undefined;
    const openStart = lineIndex.starts[openLine] ?? 0;
    const openEnd = lineEndOffset(prefix, lineIndex, openLine);
    const openLineSrc = prefix.slice(openStart, openEnd);
    const openMatch = /^([ \t]*)(`{3,}|~{3,})/.exec(openLineSrc);
    if (!openMatch) return undefined;
    const indent = openMatch[1]!;
    const marker = token.markup && token.markup.length >= openMatch[2]!.length ? token.markup : openMatch[2]!;
    if (marker.length > MAX_SANE_FENCE_MARKER) {
      return { openOffset: openStart, closeSuffix: '', oversized: true };
    }
    return { openOffset: openStart, closeSuffix: `\n${indent}${marker}` };
  }
  return undefined;
}

/**
 * 卡片 Markdown 截断：保留换行、段落、列表层级、缩进和代码块；超长时优先在段落/换行边界截断。
 *
 * 结构安全策略（不再逐例补内联标记）：
 * - 后缀是独立段落（`\n\n…`），因此上一段未闭合的 `**`/反引号无法跨过空行影响省略号；
 *   切在块中间时，源文未配对的行内标记按 CommonMark 作为字面量保留，不追加可能错位的闭合符。
 * - 唯一会吞掉后缀的是未闭合围栏：用 markdown-it 权威判定，优先复制开围栏缩进补闭合符；
 *   若补闭合后解析器仍认为省略号在代码块内（复杂列表容器等），保守把切点回退到开围栏行首。
 * - 长度（含后缀与闭合符）一定 ≤ max，且不含孤立代理项；cut 每轮严格减小，必然收敛。
 */
export function truncateMarkdown(text: string | undefined, max: number): string {
  const normalized = normalizeCardMarkdown(text);
  if (max <= 0) return '';
  if (normalized.length <= max) return normalized;
  if (max <= CARD_TRUNCATE_SUFFIX.length) return safePrefix(normalized, max);

  const headBudget = max - CARD_TRUNCATE_SUFFIX.length;
  let cut = surrogateAwareCut(normalized, chooseMarkdownBoundaryCut(normalized, headBudget));

  for (let iter = 0; iter < 100_000; iter += 1) {
    const head = normalized.slice(0, cut).replace(/[ \t\n]+$/, '');
    const openFence = openFenceAtEnd(head);

    // 病态超长标记：不构造等长闭合串，直接回退到开围栏行之前。
    if (openFence?.oversized) {
      cut = surrogateAwareCut(normalized, openFence.openOffset);
      continue;
    }

    // 最佳努力：若末尾是未闭合围栏，复制其缩进/标记补一个闭合符以保留代码正文。
    const base = openFence ? head + openFence.closeSuffix : head;
    const result = `${base}${CARD_TRUNCATE_SUFFIX}`;

    if (result.length > max) {
      const overflow = result.length - max;
      // cut 每轮严格减小；长围栏闭合符也会随 cut 回退而消失，不存在不动点。
      cut = surrogateAwareCut(normalized, Math.max(0, cut - overflow));
      continue;
    }
    if (appendedSuffixIsSeparateParagraph(result)) return result;

    // 后缀仍被吞在代码块里（常见于列表容器缩进导致补的闭合符不被承认）：
    // 直接把切点跳到末尾 fence 的开围栏行首，整段丢弃，保证一次大跳而非逐字符收缩。
    const fenceOffset = trailingFenceOpenOffset(result);
    if (fenceOffset !== undefined && fenceOffset < cut) {
      cut = surrogateAwareCut(normalized, fenceOffset);
      continue;
    }
    cut = surrogateAwareCut(normalized, Math.max(0, cut - 1));
  }
  return safePrefix(normalized, max);
}
