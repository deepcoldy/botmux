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

const cardMarkdownParser = new MarkdownIt({ html: true });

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
  /** 发起路由时所处的原话题根消息 ID（话题群 / 线程入口），用于 relay 回传到原发起话题。 */
  originRootMessageId?: string;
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
  /** 已确认属于话题群话题根的锚点；普通群引用 root 不写入此字段。 */
  originRootMessageId?: string;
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

/** 非人工终结（closed）的有效工单状态均可在原线程无缝续接（done 态追问自动重开为 running）；非法状态 fail-closed。 */
export function isTicketReusableStatus(status: SuperAgentTicketStatus): boolean {
  return status === 'open' || status === 'running' || status === 'waiting' || status === 'done';
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isTicketBoundToWorker(
  ticket: Pick<SuperAgentTicket, 'workerChatId' | 'workerThreadRoot' | 'workerSessionId'>,
): boolean {
  if (!ticket || typeof ticket !== 'object') return false;
  return hasNonEmptyString(ticket.workerChatId)
    && (hasNonEmptyString(ticket.workerThreadRoot) || hasNonEmptyString(ticket.workerSessionId));
}

const MAX_SAFE_TICKET_SEQ_DIGITS = 16;
/** 建单/寻址共享的工单序号安全上限（SQLite INTEGER 经 JS Number 读取）。 */
export const MAX_SAFE_TICKET_SEQ = Number.MAX_SAFE_INTEGER;

function parseSafeTicketSeq(digits: string | undefined): string | null {
  if (typeof digits !== 'string' || digits.length === 0 || digits.length > MAX_SAFE_TICKET_SEQ_DIGITS) {
    return null;
  }
  if (!/^[1-9][0-9]*$/.test(digits)) return null;
  const n = Number(digits);
  if (!Number.isSafeInteger(n) || n < 1 || String(n) !== digits) return null;
  return digits;
}

/** 归一化 Ticket ID：`t-12` / `#T12` / `T-12` → `T-12`；非法或超出 JS 安全整数上限返回 null。 */
export function normalizeTicketId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^#/, '');
  const m = /^t-?([1-9][0-9]*)$/i.exec(trimmed);
  if (!m) return null;
  const seq = parseSafeTicketSeq(m[1]);
  return seq ? `T-${seq}` : null;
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
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('```') || trimmed.startsWith('/')) return null;
  const match = /^(?:(?:#[tT]-?([1-9][0-9]*)|\[[tT]-?([1-9][0-9]*)\])\s+|[tT]-([1-9][0-9]*)[:：]\s*)([\s\S]+)$/.exec(trimmed);
  if (!match) return null;
  const seq = parseSafeTicketSeq(match[1] ?? match[2] ?? match[3]);
  const rest = (match[4] ?? '').trim();
  if (!seq || !rest) return null;
  return { ticketId: `T-${seq}`, strippedText: rest };
}

function normalizeLookupId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function hasChatId(list: readonly unknown[] | undefined, target: string): boolean {
  if (!Array.isArray(list)) return false;
  for (const item of list) {
    if (typeof item === 'string' && item.trim() === target) return true;
  }
  return false;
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
  if (chatType !== 'p2p' && chatType !== 'group') return false;
  const normalizedChatId = normalizeLookupId(chatId);
  if (isExcludedChatId(config, chatId)) {
    return false;
  }
  if (chatType === 'p2p') {
    if (!normalizedChatId) return false;
    if (config.includeDm === false) return false;
    // 默认白名单 bot 的私聊只可能来自 allowedUsers/授权者；一旦私聊对所有人开放
    // （p2pOpen / 无白名单 open），就必须确认是已认证 Owner/管理员。
    if (opts?.dmOpen === true) return opts?.isOwner === true;
    return true;
  }
  if (!normalizedChatId) return false;
  if (hasChatId(config.globalChatIds, normalizedChatId)) {
    return true;
  }
  if (config.globalScope === 'all_chats') {
    return opts?.isOwner === true;
  }
  return false;
}

/** 当前来源会话是否启用「只交付最终结果」：抑制路由回执/relay 卡片并走内部完成事件。 */
export function isFinalOnlyOrigin(config: SuperAgentConfig | undefined, chatId: string | undefined): boolean {
  if (config?.enabled !== true) return false;
  const normalizedChatId = normalizeLookupId(chatId);
  if (!normalizedChatId) return false;
  return hasChatId(config.finalOnlyOriginChats, normalizedChatId);
}

/** 当前会话是否命中 excludedChatIds（入参与配置元素统一 trim 后精确匹配，避免空白差异绕过黑名单）。 */
export function isExcludedChatId(config: SuperAgentConfig | undefined, chatId: string | undefined): boolean {
  if (config?.enabled !== true) return false;
  const normalizedChatId = normalizeLookupId(chatId);
  return normalizedChatId !== null && hasChatId(config.excludedChatIds, normalizedChatId);
}

/** 当前群是否属于 `all_chats` 泛化覆盖到的外部群（不在显式 `globalChatIds` 中且非私聊）。 */
export function isExternalAllChatsGroup(
  config: SuperAgentConfig | undefined,
  chatId: string | undefined,
  chatType: 'group' | 'p2p' | undefined,
): boolean {
  if (config?.enabled !== true || config.globalScope !== 'all_chats') return false;
  if (chatType !== 'group') return false;
  const normalizedChatId = normalizeLookupId(chatId);
  if (!normalizedChatId) return false;
  if (isExcludedChatId(config, chatId)) return false;
  return !hasChatId(config.globalChatIds, normalizedChatId);
}

export type NormalizeSuperAgentConfigResult =
  | { ok: true; value: SuperAgentConfig | null }
  | { ok: false; reason: string };

const FORBIDDEN_CONFIG_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwnKey(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function own(obj: Record<string, unknown>, key: string): unknown {
  return hasOwnKey(obj, key) ? obj[key] : undefined;
}

/**
 * 严格校验并归一化 `superAgent` 配置；缺省或 `enabled: false` 返回 `{ ok: true, value: null }`，
 * 任何非法字段 fail-closed 返回 `{ ok: false, reason }`。
 */
export function normalizeSuperAgentConfig(raw: unknown): NormalizeSuperAgentConfigResult {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'superAgent 必须是 JSON 对象' };
  }
  const obj = raw;
  for (const key of FORBIDDEN_CONFIG_KEYS) {
    if (hasOwnKey(obj, key)) {
      return { ok: false, reason: `superAgent 包含非法保留键：${key}` };
    }
  }
  const rawEnabled = own(obj, 'enabled');
  if (rawEnabled !== undefined && typeof rawEnabled !== 'boolean') {
    return { ok: false, reason: 'enabled 必须是布尔值' };
  }
  if (rawEnabled !== true) return { ok: true, value: null };

  let routerSessionMode: SuperAgentRouterSessionMode = 'unified';
  const rawRouterSessionMode = own(obj, 'routerSessionMode');
  if (rawRouterSessionMode !== undefined) {
    if (rawRouterSessionMode !== 'unified' && rawRouterSessionMode !== 'per_chat') {
      return { ok: false, reason: 'routerSessionMode 必须是 unified 或 per_chat' };
    }
    routerSessionMode = rawRouterSessionMode;
  }

  let routerHomeChatId: string | undefined;
  const rawRouterHomeChatId = own(obj, 'routerHomeChatId');
  if (rawRouterHomeChatId !== undefined && rawRouterHomeChatId !== null && rawRouterHomeChatId !== '') {
    if (!isValidChatId(rawRouterHomeChatId)) {
      return { ok: false, reason: 'routerHomeChatId 必须是合法群/会话 ID（oc_...）' };
    }
    routerHomeChatId = rawRouterHomeChatId.trim();
  }

  let globalScope: SuperAgentGlobalScope = 'allowlist';
  const rawGlobalScope = own(obj, 'globalScope');
  if (rawGlobalScope !== undefined) {
    if (rawGlobalScope !== 'allowlist' && rawGlobalScope !== 'all_chats') {
      return { ok: false, reason: 'globalScope 必须是 allowlist 或 all_chats' };
    }
    globalScope = rawGlobalScope;
  }

  let globalChatIds: string[] | undefined;
  const rawGlobalChatIds = own(obj, 'globalChatIds');
  if (rawGlobalChatIds !== undefined) {
    if (!Array.isArray(rawGlobalChatIds)) {
      return { ok: false, reason: 'globalChatIds 必须是群 ID 数组' };
    }
    const dedup = new Set<string>();
    for (const item of rawGlobalChatIds) {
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
  const rawExcludedChatIds = own(obj, 'excludedChatIds');
  if (rawExcludedChatIds !== undefined) {
    if (!Array.isArray(rawExcludedChatIds)) {
      return { ok: false, reason: 'excludedChatIds 必须是群 ID 数组' };
    }
    const dedup = new Set<string>();
    for (const item of rawExcludedChatIds) {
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
  const rawFinalOnlyOriginChats = own(obj, 'finalOnlyOriginChats');
  if (rawFinalOnlyOriginChats !== undefined) {
    if (!Array.isArray(rawFinalOnlyOriginChats)) {
      return { ok: false, reason: 'finalOnlyOriginChats 必须是群 ID 数组' };
    }
    const dedup = new Set<string>();
    for (const item of rawFinalOnlyOriginChats) {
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
  const rawIncludeDm = own(obj, 'includeDm');
  if (rawIncludeDm !== undefined) {
    if (typeof rawIncludeDm !== 'boolean') {
      return { ok: false, reason: 'includeDm 必须是布尔值' };
    }
    includeDm = rawIncludeDm;
  }

  const excludedSet = new Set(excludedChatIds ?? []);
  const effectiveGlobalChatIds = (globalChatIds ?? []).filter(id => !excludedSet.has(id));
  if (globalScope === 'allowlist' && !includeDm && effectiveGlobalChatIds.length === 0) {
    return { ok: false, reason: 'includeDm 为 false 且 globalScope=allowlist 时必须至少配置一个未被 excludedChatIds 排除的 globalChatIds' };
  }

  let defaultWorkerChatId: string | undefined;
  const rawDefaultWorkerChatId = own(obj, 'defaultWorkerChatId');
  if (rawDefaultWorkerChatId !== undefined && rawDefaultWorkerChatId !== null && rawDefaultWorkerChatId !== '') {
    if (!isValidChatId(rawDefaultWorkerChatId)) {
      return { ok: false, reason: `defaultWorkerChatId 必须是合法群 ID（oc_...）` };
    }
    defaultWorkerChatId = rawDefaultWorkerChatId.trim();
  }

  let defaultWorkerAppId: string | undefined;
  const rawDefaultWorkerAppId = own(obj, 'defaultWorkerAppId');
  if (rawDefaultWorkerAppId !== undefined && rawDefaultWorkerAppId !== null && rawDefaultWorkerAppId !== '') {
    if (!isValidAppId(rawDefaultWorkerAppId)) {
      return { ok: false, reason: `defaultWorkerAppId 必须是合法 Bot App ID（cli_...）` };
    }
    defaultWorkerAppId = rawDefaultWorkerAppId.trim();
  }

  let routerPrompt: string | undefined;
  const rawRouterPrompt = own(obj, 'routerPrompt');
  if (rawRouterPrompt !== undefined && rawRouterPrompt !== null && rawRouterPrompt !== '') {
    if (typeof rawRouterPrompt !== 'string') {
      return { ok: false, reason: 'routerPrompt 必须是字符串' };
    }
    const trimmed = rawRouterPrompt.trim();
    if (trimmed.length > SUPERAGENT_LIMITS.maxRouterPromptChars) {
      return { ok: false, reason: `routerPrompt 不能超过 ${SUPERAGENT_LIMITS.maxRouterPromptChars} 字符` };
    }
    if (trimmed) routerPrompt = trimmed;
  }

  let routerPromptMode: SuperAgentRouterPromptMode = 'append';
  const rawRouterPromptMode = own(obj, 'routerPromptMode');
  if (rawRouterPromptMode !== undefined) {
    if (
      typeof rawRouterPromptMode !== 'string'
      || !(SUPERAGENT_ROUTER_PROMPT_MODES as readonly string[]).includes(rawRouterPromptMode)
    ) {
      return { ok: false, reason: `routerPromptMode 必须是 ${SUPERAGENT_ROUTER_PROMPT_MODES.join(' | ')}` };
    }
    routerPromptMode = rawRouterPromptMode as SuperAgentRouterPromptMode;
  }
  if (routerPromptMode === 'replace' && !routerPrompt) {
    return { ok: false, reason: 'routerPromptMode=replace 时必须配置 routerPrompt' };
  }

  let maxInlineTickets: number = SUPERAGENT_LIMITS.defaultInlineTickets;
  const rawMaxInlineTickets = own(obj, 'maxInlineTickets');
  if (rawMaxInlineTickets !== undefined) {
    if (
      typeof rawMaxInlineTickets !== 'number'
      || !Number.isInteger(rawMaxInlineTickets)
      || rawMaxInlineTickets < SUPERAGENT_LIMITS.minInlineTickets
      || rawMaxInlineTickets > SUPERAGENT_LIMITS.maxInlineTickets
    ) {
      return {
        ok: false,
        reason: `maxInlineTickets 必须是 ${SUPERAGENT_LIMITS.minInlineTickets}..${SUPERAGENT_LIMITS.maxInlineTickets} 的整数`,
      };
    }
    maxInlineTickets = rawMaxInlineTickets;
  }

  let maxHandbacksPerMessage: number = SUPERAGENT_LIMITS.defaultHandbacksPerMessage;
  const rawMaxHandbacksPerMessage = own(obj, 'maxHandbacksPerMessage');
  if (rawMaxHandbacksPerMessage !== undefined) {
    if (
      typeof rawMaxHandbacksPerMessage !== 'number'
      || !Number.isInteger(rawMaxHandbacksPerMessage)
      || rawMaxHandbacksPerMessage < SUPERAGENT_LIMITS.minHandbacksPerMessage
      || rawMaxHandbacksPerMessage > SUPERAGENT_LIMITS.maxHandbacksPerMessage
    ) {
      return {
        ok: false,
        reason: `maxHandbacksPerMessage 必须是 ${SUPERAGENT_LIMITS.minHandbacksPerMessage}..${SUPERAGENT_LIMITS.maxHandbacksPerMessage} 的整数`,
      };
    }
    maxHandbacksPerMessage = rawMaxHandbacksPerMessage;
  }

  let stickySingleActiveWindowMs = 0;
  const rawStickySingleActiveWindowMs = own(obj, 'stickySingleActiveWindowMs');
  if (rawStickySingleActiveWindowMs !== undefined) {
    if (
      typeof rawStickySingleActiveWindowMs !== 'number'
      || !Number.isInteger(rawStickySingleActiveWindowMs)
      || rawStickySingleActiveWindowMs < 0
      || rawStickySingleActiveWindowMs > SUPERAGENT_LIMITS.maxStickyWindowMs
    ) {
      return {
        ok: false,
        reason: `stickySingleActiveWindowMs 必须是 0..${SUPERAGENT_LIMITS.maxStickyWindowMs} 的整数毫秒`,
      };
    }
    stickySingleActiveWindowMs = rawStickySingleActiveWindowMs;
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

function normalizeMaxLength(max: number): number {
  if (typeof max !== 'number' || Number.isNaN(max) || max <= 0) return 0;
  if (max === Infinity) return Infinity;
  return Math.floor(max);
}

export function truncateField(text: string | undefined, max: number): string {
  const limit = normalizeMaxLength(max);
  if (limit <= 0) return '';
  const clean = (typeof text === 'string' ? text : '').replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  if (limit === 1) return TRUNCATE_MARK;
  return `${safePrefix(clean, limit - 1)}${TRUNCATE_MARK}`;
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
  if (typeof text !== 'string') return '';
  return trimOuterBlankLines(text.replace(/\r\n?/g, '\n'));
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

const CONTAINER_CLOSE_TOKENS = new Set([
  'blockquote_close',
  'list_item_close',
  'bullet_list_close',
  'ordered_list_close',
]);

const SWALLOWING_BLOCK_TOKENS = new Set(['fence', 'html_block']);

function lastBlockTokenIndex(tokens: ReturnType<MarkdownIt['parse']>): number {
  let ti = tokens.length - 1;
  while (ti >= 0 && CONTAINER_CLOSE_TOKENS.has(tokens[ti]!.type)) {
    ti -= 1;
  }
  return ti;
}

/**
 * 若 src 末尾的真实块（跳过尾部容器 *_close token）是会吞噬后缀的 fence 或 html_block，
 * 返回该块开行（map[0]）的起始偏移，以便一次大跳回退。
 */
function trailingSwallowingBlockOpenOffset(src: string): number | undefined {
  const lineIndex = buildLineIndex(src);
  const tokens = cardMarkdownParser.parse(src, {});
  const ti = lastBlockTokenIndex(tokens);
  if (ti < 0) return undefined;
  const last = tokens[ti]!;
  if (SWALLOWING_BLOCK_TOKENS.has(last.type) && last.map) {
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
 * 解析开围栏行，提取围栏标记与可直接用于闭合行的前导缩进/容器前缀：
 * - 支持顶层缩进（`   ```ts`）
 * - 支持引用前缀（`> ```ts`）与列表项首行（`- ```ts`、`1. ```ts`，含 Tab 分隔）
 * - 列表标记被等宽空格替换；Tab 按 CommonMark 四列 Tab stop 展开为空格；
 *   引用前缀先剥离再按引用内容列计算，避免 `> -\t` 这类结构算错缩进导致闭合不被承认。
 */
function parseFenceOpenLine(line: string): { closePrefix: string; marker: string } | null {
  // 第一阶段：消费前导空白与引用前缀（`>` 链），quotePrefix 用空格/`>` 原样重建。
  let pos = 0;
  let col = 0;
  let quotePrefix = '';
  const advanceAbsolute = (ch: string): void => {
    pos += 1;
    col = ch === '\t' ? (Math.floor(col / 4) + 1) * 4 : col + 1;
  };
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) {
    const startCol = col;
    advanceAbsolute(line[pos]!);
    quotePrefix += ' '.repeat(col - startCol);
  }
  while (line[pos] === '>') {
    quotePrefix += '>';
    pos += 1;
    col += 1;
    // CommonMark 引用标记后最多跟一个空格；保留为单个空格前缀。
    if (line[pos] === ' ') {
      quotePrefix += ' ';
      pos += 1;
      col += 1;
    }
  }

  // 第二阶段：引用内容列从 0 重新计算（Tab stop 相对剥离引用前缀后的内容）。
  let contentCol = 0;
  const advanceContent = (ch: string): void => {
    pos += 1;
    contentCol = ch === '\t' ? (Math.floor(contentCol / 4) + 1) * 4 : contentCol + 1;
  };
  let indentPrefix = '';
  while (pos < line.length) {
    const wsStartCol = contentCol;
    while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) {
      advanceContent(line[pos]!);
    }
    indentPrefix += ' '.repeat(contentCol - wsStartCol);

    if (line[pos] === '`' || line[pos] === '~') {
      const ch = line[pos]!;
      let end = pos;
      while (end < line.length && line[end] === ch) end += 1;
      if (end - pos >= 3) {
        return { closePrefix: quotePrefix + indentPrefix, marker: line.slice(pos, end) };
      }
      return null;
    }

    const markerStartCol = contentCol;
    if ((line[pos] === '-' || line[pos] === '+' || line[pos] === '*')
      && (line[pos + 1] === ' ' || line[pos + 1] === '\t')) {
      advanceContent(line[pos]!); // 列表标记字符
      advanceContent(line[pos]!); // 分隔空白（空格/Tab），Tab 按列展开
      indentPrefix += ' '.repeat(contentCol - markerStartCol);
      continue;
    }

    const olMatch = /^([0-9]{1,9}[.)])([ \t])/.exec(line.slice(pos));
    if (olMatch) {
      const consumed = olMatch[0]!;
      for (const ch of consumed) advanceContent(ch);
      indentPrefix += ' '.repeat(contentCol - markerStartCol);
      continue;
    }

    return null;
  }
  return null;
}

/** 校验候选闭合行：剥离前导空白及可选引用前缀后，仅含与开围栏同字符且长度 >= 开围栏的标记。 */
function isValidFenceCloseLine(line: string, fenceChar: string, minLen: number): boolean {
  let pos = 0;
  while (pos < line.length) {
    while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos += 1;
    if (line[pos] === '>') {
      pos += 1;
      continue;
    }
    break;
  }
  let count = 0;
  while (pos < line.length && line[pos] === fenceChar) {
    pos += 1;
    count += 1;
  }
  if (count < minLen) return false;
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos += 1;
  return pos === line.length;
}

function countTokenContentLines(content: string): number {
  if (content === '') return 0;
  let lines = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '\n') lines += 1;
  }
  return content.endsWith('\n') ? lines : lines + 1;
}

/**
 * 若 prefix 结尾停在一个未闭合围栏里，返回开围栏位置与一个候选闭合串。
 * 仅检查跳过尾部容器 *_close token 后的最后一个真实块，绝不误回溯更早的块。
 *
 * 闭合判定采用双重校验：
 * 1) 关闭行严格晚于开围栏行，且满足同字符 + 长度 >= 开围栏标记；
 * 2) token.map 跨度比 token.content 行数至少多 2（开行 + 关行），排除 4 空格/深缩进伪关闭。
 */
function openFenceAtEnd(prefix: string): OpenFenceInfo | undefined {
  const lineIndex = buildLineIndex(prefix);
  const tokens = cardMarkdownParser.parse(prefix, {});
  const ti = lastBlockTokenIndex(tokens);
  if (ti < 0) return undefined;
  const token = tokens[ti]!;
  if (token.type !== 'fence' || !token.map) return undefined;

  const [openLine, exclusiveEndLine] = token.map;
  const openStart = lineIndex.starts[openLine] ?? 0;
  const openEnd = lineEndOffset(prefix, lineIndex, openLine);
  const openLineSrc = prefix.slice(openStart, openEnd);
  const openInfo = parseFenceOpenLine(openLineSrc);
  if (!openInfo) return undefined;

  const fenceChar = openInfo.marker[0]!;
  const marker = token.markup && token.markup.length >= openInfo.marker.length && token.markup[0] === fenceChar
    ? token.markup
    : openInfo.marker;

  const lastLine = exclusiveEndLine - 1;
  const lastLineStart = lineIndex.starts[lastLine] ?? 0;
  const lastLineEnd = lineEndOffset(prefix, lineIndex, lastLine);
  const lastLineSrc = prefix.slice(lastLineStart, lastLineEnd);
  const mapSpan = exclusiveEndLine - openLine;
  const contentLines = countTokenContentLines(token.content);
  const closed = lastLine > openLine
    && mapSpan - contentLines >= 2
    && isValidFenceCloseLine(lastLineSrc, fenceChar, marker.length);
  if (closed) return undefined;

  if (marker.length > MAX_SANE_FENCE_MARKER) {
    return { openOffset: openStart, closeSuffix: '', oversized: true };
  }
  return { openOffset: openStart, closeSuffix: `\n${openInfo.closePrefix}${marker}` };
}

/**
 * 卡片 Markdown 截断：保留换行、段落、列表层级、缩进和代码块；超长时优先在段落/换行边界截断。
 *
 * 结构安全策略（不再逐例补内联标记）：
 * - 后缀是独立段落（`\n\n…`），因此上一段未闭合的 `**`/反引号无法跨过空行影响省略号；
 *   切在块中间时，源文未配对的行内标记按 CommonMark 作为字面量保留，不追加可能错位的闭合符。
 * - 唯一会吞掉后缀的是未闭合围栏或未闭合 HTML 块：用 markdown-it 权威判定，优先复制开围栏缩进补闭合符；
 *   若补闭合后解析器仍认为省略号被吞噬，一步跳回该吞噬块开行首；极端结构走按行/折半回退保证对数收敛。
 * - 长度（含后缀与闭合符）一定 ≤ max，且不含孤立代理项；cut 每轮严格减小，必然收敛。
 */
export function truncateMarkdown(text: string | undefined, max: number): string {
  const limit = normalizeMaxLength(max);
  if (limit <= 0) return '';
  const normalized = normalizeCardMarkdown(text);
  if (normalized.length <= limit) return normalized;
  if (limit <= CARD_TRUNCATE_SUFFIX.length) return safePrefix(normalized, limit);

  const headBudget = limit - CARD_TRUNCATE_SUFFIX.length;
  let cut = surrogateAwareCut(normalized, chooseMarkdownBoundaryCut(normalized, headBudget));
  let fallbackSteps = 0;

  for (let iter = 0; iter < 256; iter += 1) {
    const head = normalized.slice(0, cut).replace(/[ \t\n]+$/, '');
    const openFence = openFenceAtEnd(head);

    // 病态超长标记：不构造等长闭合串，直接回退到开围栏行之前。
    if (openFence?.oversized) {
      const nextCut = Math.min(openFence.openOffset, Math.max(0, cut - 1));
      cut = surrogateAwareCut(normalized, nextCut);
      fallbackSteps = 0;
      continue;
    }

    // 最佳努力：若末尾是未闭合围栏，复制其缩进/标记补一个闭合符以保留代码正文。
    const base = openFence ? head + openFence.closeSuffix : head;
    const result = `${base}${CARD_TRUNCATE_SUFFIX}`;

    if (result.length > limit) {
      const overflow = result.length - limit;
      // cut 每轮严格减小，并一步跳过末尾已被剥离的空白。
      const target = Math.max(0, Math.min(cut - 1, head.length - overflow));
      cut = surrogateAwareCut(normalized, target);
      continue;
    }
    if (appendedSuffixIsSeparateParagraph(result)) return result;

    // 后缀仍被吞在代码块/HTML 块里（包括嵌套列表/引用容器中的未闭合块）：
    // 直接把切点跳到末尾吞噬块的开行首，整段丢弃，保证一次大跳而非逐字符收缩。
    const blockOffset = trailingSwallowingBlockOpenOffset(result);
    if (blockOffset !== undefined && blockOffset < cut) {
      cut = surrogateAwareCut(normalized, blockOffset);
      fallbackSteps = 0;
      continue;
    }
    if (openFence && openFence.openOffset < cut) {
      cut = surrogateAwareCut(normalized, openFence.openOffset);
      fallbackSteps = 0;
      continue;
    }

    if (cut === 0) break;
    // 兜底保护：先尝试回退到当前行首，再走折半收敛，彻底杜绝 20k 级逐字符重解析 DoS。
    fallbackSteps += 1;
    if (fallbackSteps === 1) {
      const prevNl = normalized.lastIndexOf('\n', cut - 1);
      if (prevNl >= 0 && prevNl < cut) {
        cut = surrogateAwareCut(normalized, prevNl);
        continue;
      }
    }
    cut = surrogateAwareCut(normalized, Math.floor(cut / 2));
  }
  return safePrefix(normalized, limit);
}
